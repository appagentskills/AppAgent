// PREFIX-STABILITY: restore the runtime_inspect dev-mode flag persisted by
// the 'dev-mode' handler below (chrome.storage.session) at SW boot, so the
// first request after a SW restart builds the same tools / ACTIVE SKILLS
// as before it (gates: worker/025 getEnabledTools, core/140
// _devModeActiveSync). A value already pushed by the page wins. runAgent
// (app/030) awaits self._swDevModeRestored before its first request.
function _restoreSwDevMode() {
    try {
        if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.session) return Promise.resolve();
        var p = chrome.storage.session.get('swDevModeActive');
        if (!p || typeof p.then !== 'function') return Promise.resolve();
        return p.then(function(r) {
            if (typeof self._swDevModeActive === 'undefined' && r && typeof r.swDevModeActive === 'boolean') self._swDevModeActive = r.swDevModeActive;
        }, function() {});
    } catch (e) { return Promise.resolve(); }
}
if (typeof self !== 'undefined' && self && !self._swDevModeRestored) self._swDevModeRestored = _restoreSwDevMode();

// =============================================================
// AppAgent SW runtime — direct panel ↔ SW port bridge.
//
// In the SW-hosted architecture there is NO relay: panels open a
// long-lived 'agent-bus' port directly to the SW. The SW IS the
// runtime, so it acts on incoming messages immediately and broadcasts
// AgentEvents to every subscribed panel without an extra hop.
//
// Outbound (SW → panel) message types:
//   • { type: 'agent-event', eventType, detail }  — bus broadcast
//   • { type: 'hello', chatsSnapshot, runningChatIds } — on connect
//   • { type: 'chat-snapshot', chatId, chat }     — pull response
//   • { type: 'exec-tool', toolCallId, ... }      — UI tool routing
//   • { type: 'exec-approval-prompt', ... }       — approval request
//
// Inbound (panel → SW) message types:
//   • 'run-agent'           — start a chat run
//   • 'send-message'        — queue user injection mid-run + interrupt
//   • 'interrupt'           — user interrupt without a new message
//   • 'toggle-pause'        — pause / resume
//   • 'pull-chat'           — request a fresh chat snapshot
//   • 'update-chat'         — panel-side delete tombstone (sole page sender:
//                             _notifyWorkerChatDeleted, ui/170 — title renames
//                             travel the 'chat-meta-update' lane instead)
//   • 'exec-tool-result'    — UI tool result coming back from panel
//   • 'exec-approval-prompt-result' — approval decision from panel
// =============================================================

// Set of currently-connected panel ports. Each entry serves as both
// an event subscriber (via _agentSubscribers) and a UI-tool executor.
// We keep them deduplicated against _agentSubscribers so a single
// panel = one subscription = one executor candidate.
var _swPanelPorts = new Set();

// REG-AUDIT-2: resume-scan settle signal. The page's hello-grace reconcile
// (app/045-agent-port-bridge-page.js) settles orphaned pending runAgents after
// a fixed grace window, but resumeRunningCheckpoints' gate chain
// (_swBootReady → _swResumeGate → Platform.ready → loadApiProviders) is
// unbounded — on a slow cold boot the page timer could win and finalize a
// still-resuming run. Once the SW knows the resume scan is decided (no
// checkpoints, or all checkpoints re-armed, or the gate chain failed), it
// flips this flag and notifies every connected panel so the page can stop
// extending its grace window.
var _swResumeScanSettled = false;
function _settleResumeScan() {
    if (_swResumeScanSettled) return;
    _swResumeScanSettled = true;
    _swPanelPorts.forEach(function(p) { try { p.postMessage({ type: 'resume-scan-done' }); } catch (e) {} });
}
self._settleResumeScan = _settleResumeScan;

// ZR1-R1 (follow-up): registry-side orphan sweep for boot-claimed,
// never-resumed subs. The boot decision in 097 claims a pool slot for every
// checkpoint-resumable sub BEFORE the resume scan runs; any settle path that
// fires without runAgent having started those loops (gate-chain failure,
// listRunningAgentCheckpoints rejecting or returning a PARTIAL list in
// 190-entry.js) must orphan them, or the records stay fake-'running' with a
// claimed slot + pending rehydrated handle for the whole SW session (no
// sweeper covers 'running'; two leaks block the 2-slot pool). Registry-side
// (not checkpoint-side) so it also works when the checkpoint list itself is
// what failed. Selection: state 'running' + pool slot CLAIMED + loop not in
// runningChatIds — exactly the boot-claimed-unresumed shape. Subs started
// this session are excluded by the runningChatIds guard (a drain's
// claim→runAgent pair is atomic w.r.t. other tasks' microtasks, so the
// claimed-but-not-yet-running window cannot interleave with this sweep);
// queued subs and throttle-backoff retries hold no slot and are skipped.
// Failure path — guard every step.
function _orphanUnresumedSubs(reason) {
    try {
        if (typeof SubAgents === 'undefined' || !SubAgents.listAll || !SubAgents.markOrphaned) return;
        if (typeof _subPool === 'undefined' || !_subPool.running) return;
        SubAgents.listAll().forEach(function(rec) {
            try {
                if (!rec || rec.state !== 'running') return;
                if (!_subPool.running[rec.agent_id]) return;
                if (typeof runningChatIds !== 'undefined' && runningChatIds[rec.chat_id]) return;
                SubAgents.markOrphaned(rec.agent_id, reason);
            } catch (e2) { /* per-record best-effort */ }
        });
    } catch (e3) { /* never block the caller's settle */ }
}
self._orphanUnresumedSubs = _orphanUnresumedSubs;

// Lazy id stamping for routing UI-tool replies back to the right
// panel.
var _swPanelIds = new WeakMap();
var _swPanelIdSeq = 0;
function _panelId(port) {
    if (_swPanelIds.has(port)) return _swPanelIds.get(port);
    var id = 'panel_' + (++_swPanelIdSeq);
    _swPanelIds.set(port, id);
    return id;
}

function _serializeChatsSnapshot() {
    var out = {};
    Object.keys(chats).forEach(function(cid) {
        // TOMBSTONE: never ship a `_deleted` entry to the panel — the page
        // merges snapshot chats into its list (app/045-agent-port-bridge-page.js)
        // and would re-add the just-deleted chat as an empty ghost row.
        if (chats[cid] && chats[cid]._deleted) return;
        if (runningChatIds[cid] || (parkedToolCallsByChatId[cid] && parkedToolCallsByChatId[cid].length)) {
            out[cid] = chats[cid];
        }
    });
    return out;
}

// ── FLUX-4C (narrow pull-forward): SW-owned chat-meta lane ──────────────
// The seven chat-meta fields (CHAT_META_TS_FIELDS / CHAT_META_FLAG_FIELDS,
// worker/115-storage.js) are SW-canonical: panels dispatch 'chat-meta-update'
// (app/045 dispatchChatMeta) instead of writing chats[id].<field> + page-
// saving. Apply rules: timestamps are MONOTONIC max-wins (any-panel-latest
// semantics — RFC open Q2 resolved: viewed in ANY panel wins); flags (incl.
// defined-null / explicit-false clears) are last-dispatch-wins.
function _swApplyChatMetaFields(target, fields) {
    if (!target || !fields) return;
    // FLUX-T1 (title lane): `title` is a VALUE+stamp PAIR — adopt the
    // dispatched title only when its paired titleUpdatedAt is STRICTLY newer
    // than the target's (arrival order at this single arbiter breaks ties
    // deterministically: first dispatch wins, the canonical rebroadcast
    // below converges every panel). `titleProvisional` rides the winning
    // pair: true → set, absent → cleared (renames / model titles clear it;
    // only the provisional first-message snippet sends true). Runs BEFORE
    // the TS loop so the compare reads the pre-merge stamp.
    if (typeof fields.titleUpdatedAt === 'number' && isFinite(fields.titleUpdatedAt)
        && typeof fields.title === 'string' && fields.title
        && fields.titleUpdatedAt > (target.titleUpdatedAt || 0)) {
        target.title = fields.title;
        if (fields.titleProvisional === true) target.titleProvisional = true;
        else delete target.titleProvisional;
    }
    CHAT_META_TS_FIELDS.forEach(function(f) {
        // FLUX-6 (#799 review, defensive): pair atomicity — reject a bare
        // titleUpdatedAt stamp arriving WITHOUT its title value (it would
        // advance the stamp and make every later legit rename with an older
        // stamp lose the pair compare forever). Legit dispatches and pending-
        // bag folds only ever carry the stamp WITH the title.
        if (f === 'titleUpdatedAt' && !(typeof fields.title === 'string' && fields.title)) return;
        if (typeof fields[f] === 'number' && isFinite(fields[f]) && fields[f] > (target[f] || 0)) target[f] = fields[f];
    });
    CHAT_META_FLAG_FIELDS.forEach(function(f) {
        if (fields[f] !== undefined) target[f] = fields[f];
    });
}
// FLUX-4C review fix A: overlay the SW-canonical chat-meta fields from the
// SW's OWN pre-existing state (`prev`) onto a PANEL SNAPSHOT (`incoming`)
// that is about to become canonical state. EVERY path where a page-side
// snapshot replaces chats[id] must run this, or a replica carrying a stale
// DEFINED flag (e.g. pinned:false from before another panel's pin) is
// laundered into SW memory — and since worker/115-storage.js flips the flags
// to record-defined-wins, that laundered value now beats disk (F3).
// Rules, identical to the lane's own apply (_swApplyChatMetaFields):
//   • timestamps: max-wins, with the isFinite guard its siblings already had
//     (an Infinity from a corrupted replica would otherwise become the
//     canonical stamp and freeze every later max-wins compare);
//   • flags: the SW copy wins whenever it has an opinion (defined-wins,
//     including deliberate defined-null / explicit-false clears);
//   • a tombstoned `prev` is skipped entirely — the delete lanes own that
//     record and its meta must never travel onto a resurrected row.
// `prev` may be a full chat record OR a bag of pending lane fields
// (_swChatMetaPendingByChatId) — both are read field-wise only. Mutates and
// returns `incoming`; never throws on null input.
function _swOverlayChatMeta(prev, incoming) {
    if (!prev || !incoming || prev._deleted) return incoming;
    // FLUX-T1 (title lane): the SW's title pair wins on >= (ties included) —
    // an equal-stamp different-title snapshot is a panel's LOSING concurrent
    // rename being laundered back; the arbiter's pick must survive the adopt.
    // A prev with no pair (legacy state) expresses no title opinion and the
    // snapshot's title passes through untouched. Sets the stamp explicitly
    // (the TS loop's strict > would skip the equal case).
    if (typeof prev.titleUpdatedAt === 'number' && isFinite(prev.titleUpdatedAt)
        && typeof prev.title === 'string' && prev.title
        && prev.titleUpdatedAt >= (incoming.titleUpdatedAt || 0)) {
        incoming.title = prev.title;
        incoming.titleUpdatedAt = prev.titleUpdatedAt;
        if (prev.titleProvisional === true) incoming.titleProvisional = true;
        else delete incoming.titleProvisional;
    }
    CHAT_META_TS_FIELDS.forEach(function(f) {
        // FLUX-6: same bare-stamp pair-atomicity guard as _swApplyChatMetaFields.
        if (f === 'titleUpdatedAt' && !(typeof prev.title === 'string' && prev.title)) return;
        if (typeof prev[f] === 'number' && isFinite(prev[f]) && prev[f] > (incoming[f] || 0)) incoming[f] = prev[f];
    });
    CHAT_META_FLAG_FIELDS.forEach(function(f) {
        if (prev[f] !== undefined) incoming[f] = prev[f];
    });
    return incoming;
}
// PREFIX-STABILITY (#1109 follow-up): request-time stamps the SW writes on
// rows while a run is going (app/020: ledgerBlock, sentApiContent +
// sentApiSrcLen/sentApiSrcHash) and on the chat (core/110: promptDate). A
// PAGE snapshot that replaces chats[id] (run-agent adopt, update-chat) may
// predate them; without this carry the next rebuild re-synthesizes those
// bytes, which invalidates Anthropic thinking signatures and the prompt
// cache. Only fills a field the incoming row LACKS, and only on the same
// row (_swSamePrefixRow). promptDate: SW wins when the snapshot has none.
var PREFIX_STAMP_ROW_FIELDS = ['ledgerBlock', 'sentApiContent', 'sentApiSrcLen', 'sentApiSrcHash'];
// Same row at the same index: same role, and same id when both rows carry
// one, else the same content (=== for strings, JSON equality for block
// arrays — only reached for the few rows that carry a stamp to give).
function _swSamePrefixRow(a, b) {
    if (!a || !b || a.role !== b.role) return false;
    if (a.id != null && b.id != null) return a.id === b.id;
    if (a.content === b.content) return true;
    if (typeof a.content !== 'object' || typeof b.content !== 'object' || !a.content || !b.content) return false;
    try { return JSON.stringify(a.content) === JSON.stringify(b.content); } catch (e) { return false; }
}
// Mutates and returns `incoming`; never throws on null input. `prev` is the
// SW's own pre-replace chat record (a tombstone is skipped).
function _swCarryPrefixStamps(prev, incoming) {
    if (!prev || !incoming || prev === incoming || prev._deleted) return incoming;
    if (typeof prev.promptDate === 'string' && prev.promptDate
        && !(typeof incoming.promptDate === 'string' && incoming.promptDate)) incoming.promptDate = prev.promptDate;
    // Thinking reset (core/030-config.js): a stale panel copy must not undo it.
    if ((prev.reasoningEpoch || 0) > (incoming.reasoningEpoch || 0)) incoming.reasoningEpoch = prev.reasoningEpoch;
    var pm = prev.messages, im = incoming.messages;
    if (!Array.isArray(pm) || !Array.isArray(im) || pm === im) return incoming;
    var n = Math.min(pm.length, im.length);
    for (var i = 0; i < n; i++) {
        var p = pm[i], r = im[i];
        if (!p || !r || p === r || typeof p !== 'object' || typeof r !== 'object') continue;
        var missing = PREFIX_STAMP_ROW_FIELDS.filter(function(f) { return p[f] !== undefined && r[f] === undefined; });
        if (!missing.length || !_swSamePrefixRow(p, r)) continue;
        missing.forEach(function(f) { r[f] = p[f]; });
    }
    return incoming;
}
// Lane state for chats this SW does NOT hold in memory (created page-side
// after SW boot, never run): dispatched fields accumulate here (they overlay
// a later run-agent adopt) and are read-merge-written onto the stored record,
// serialized on one promise chain so a burst of dispatches can't interleave.
var _swChatMetaPendingByChatId = {};
var _swChatMetaOpChain = Promise.resolve();
function _swChatMetaRMW(chatId) {
    var fields = _swChatMetaPendingByChatId[chatId];
    if (!fields || typeof withStore !== 'function') return Promise.resolve();
    return withStore([chatStoreName], 'readwrite', function(tx) {
        return new Promise(function(resolve) {
            var st = tx.objectStore(chatStoreName);
            var g = st.get(chatId);
            g.onsuccess = function() {
                var stored = g.result;
                // No stored row (never persisted / 0-message chat) or a
                // tombstone: drop the disk write — never create or resurrect
                // a record here. The pending map keeps the fields for a later
                // run-agent adopt overlay.
                if (!stored || stored._deleted) { resolve(); return; }
                _swApplyChatMetaFields(stored, fields);
                // TRANSIENT-FLAG STRIP (core/130-indexeddb.js): the base here
                // is the stored row, so no NEW in-memory transient can leak —
                // but rows written before the strip existed may still carry
                // legacy '_'-prefixed working flags; shed them on this RMW so
                // the schema converges. Allowlisted fields (incl. the lane's
                // own _jobsHidden/_lastApiError) pass through untouched.
                var p = st.put(stripTransientChatFieldsForPut(stored));
                p.onsuccess = function() { resolve(); };
                p.onerror = function() { resolve(); };
            };
            g.onerror = function() { resolve(); };
        });
    });
}
// Buffer one lane dispatch: accumulate into the pending map (lane merge —
// ts max-wins, flags last-wins) and chain a serialized read-merge-write of
// the STORED row. Used by the not-held path AND by the held path during the
// boot window (FLUX-H2/H3): pre-hydration the record save is wipe-guarded
// (_chatsHydrated false) and the boot getAll overlays disk meta onto the
// held record, so the dispatch must ALSO live in the pending map (re-folded
// after hydration) and on disk (RMW survives SW death mid-boot).
function _swBufferChatMetaDispatch(chatId, fields) {
    var pend = _swChatMetaPendingByChatId[chatId] || (_swChatMetaPendingByChatId[chatId] = {});
    _swApplyChatMetaFields(pend, fields);
    _swChatMetaOpChain = _swChatMetaOpChain
        .then(function() { return _swChatMetaRMW(chatId); })
        .catch(function(e) { console.warn('[sw-runtime] chat-meta RMW failed', chatId, e); });
}
// FLUX-H4 (reconnect anti-entropy): compact authoritative chat-meta map —
// per held chat the 7 lane fields (ts only when finite; flags ALWAYS, with
// null standing in for "no opinion recorded" so a phantom page flag the
// store never accepted converges back instead of surviving forever), plus
// the buffered pending bags for chats this SW never held (defined fields
// only — padding those with nulls would clear legit optimistic values on
// chats the SW simply hasn't adopted yet). Tombstones are skipped: the
// delete lanes own them.
function _serializeChatMetaSnapshot() {
    var out = {};
    try {
        Object.keys(chats).forEach(function(cid) {
            var c = chats[cid];
            if (!c || c._deleted) return;
            var bag = {};
            CHAT_META_TS_FIELDS.forEach(function(f) {
                if (typeof c[f] === 'number' && isFinite(c[f])) bag[f] = c[f];
            });
            CHAT_META_FLAG_FIELDS.forEach(function(f) {
                bag[f] = (c[f] === undefined) ? null : c[f];
            });
            // FLUX-T1: the title pair travels ONLY when the SW holds a lane
            // opinion (finite stamp + string title). Unlike flags there is NO
            // null=no-opinion encoding — title is a VALUE and a null would
            // clobber a panel's legitimate optimistic rename; a phantom
            // panel-side pair the SW never persisted is instead repaired by
            // the page's retransmit (app/045 'chat-meta-snapshot' handler).
            if (typeof c.titleUpdatedAt === 'number' && isFinite(c.titleUpdatedAt)
                && typeof c.title === 'string' && c.title) {
                bag.title = c.title;
                if (c.titleProvisional === true) bag.titleProvisional = true;
            } else if (bag.titleUpdatedAt !== undefined) {
                // Pair atomicity: never ship a bare stamp without its value.
                delete bag.titleUpdatedAt;
            }
            out[cid] = bag;
        });
        Object.keys(_swChatMetaPendingByChatId).forEach(function(cid) {
            if (chats[cid]) return; // held: folded at hydration / consumed at adopt
            var pf = _swChatMetaPendingByChatId[cid];
            var bag = null;
            // FLUX-T1: pending bags carry the title pair too (defined-only —
            // the fold in _swApplyChatMetaFields only ever writes it as a pair).
            CHAT_META_TS_FIELDS.concat(CHAT_META_FLAG_FIELDS, ['title', 'titleProvisional']).forEach(function(f) {
                if (pf && pf[f] !== undefined) (bag = bag || {})[f] = pf[f];
            });
            if (bag) out[cid] = bag;
        });
    } catch (e) { /* snapshot is best-effort */ }
    return out;
}

// FLUX-4/3 (late-hydration resync): when the 20s boot deadline
// (worker/190-entry.js safe()) resolves _swBootReady BEFORE the chats getAll
// lands, panels that connected in that window received an adopts-only
// 'chat-meta-snapshot' (the map reflected only pre-boot adopts + pending
// bags). When the late hydration finally completes, push a FRESH snapshot to
// every connected panel — same payload, same idempotent page-side apply
// (app/045 'chat-meta-snapshot'), per-port targeted, fired ONCE per late
// hydration (a single .then armed in 190-entry), so there is no storm.
// Panels that connect AFTER the late hydration already get the correct map
// from _registerPanel's own _swBootReady.then sender above.
function _swLateHydrationResync() {
    var n = 0;
    var snap = _serializeChatMetaSnapshot();
    _swPanelPorts.forEach(function(p) {
        try { p.postMessage({ type: 'chat-meta-snapshot', chatMeta: snap }); n++; }
        catch (e) { /* dead port — disconnect handler cleans up */ }
    });
}
self._swLateHydrationResync = _swLateHydrationResync;

// FLUX-T1 (title lane): SW-REALM lane entry for internal title writers —
// set_chat_title executing in the SW (tools/020-tool-execution.js) and the
// auto-title hook's retry-cap finalize (worker/020-page-stubs.js). Reuses the
// REAL 'chat-meta-update' case in _handlePanelMessage (apply/buffer with the
// lane merge, rehydrate-first persist, canonical rebroadcast) so an in-SW
// writer cannot fork the lane semantics. The case reads only msg.* and
// globals — never the port — so a null port is safe.
function _swHandleChatMetaUpdate(chatId, fields) {
    try { _handlePanelMessage(null, { type: 'chat-meta-update', chatId: chatId, fields: fields }); }
    catch (e) { console.warn('[sw-runtime] internal chat-meta dispatch failed', chatId, e); }
}

function _registerPanel(port) {
    if (_swPanelPorts.has(port)) return;
    _swPanelPorts.add(port);
    // Decorate the port so the routing code in 120-tool-routing.js can
    // identify it. _agentSubscribers stores port-like handles; the real
    // port works directly because it already has .postMessage.
    port._panelId = _panelId(port);
    _agentSubscribers.add(port);
    // FLUX-H4 (reconnect anti-entropy): push the authoritative chat-meta
    // snapshot AFTER the boot hydration gate. A port connect is what wakes a
    // dead SW, so the sync hello below races hydration and would ship an
    // empty map — the .then here always runs after the sync hello post (FIFO
    // per sender), and after _swBootReady the map reflects hydrated + pending-
    // folded truth. The page applies it through the same idempotent
    // 'chat-meta-changed' apply (max-wins ts / overwrite flags) and never
    // re-dispatches, so there is no echo loop; a phantom optimistic value
    // whose SW died pre-persist converges back to store truth here.
    if (self._swBootReady && typeof self._swBootReady.then === 'function') {
        self._swBootReady.then(function() {
            try { port.postMessage({ type: 'chat-meta-snapshot', chatMeta: _serializeChatMetaSnapshot() }); }
            catch (e) { /* port died before boot settled — disconnect handler cleans up */ }
        });
    }
    // Greet with running-chats snapshot + replay parked tool calls.
    try {
        port.postMessage({
            type: 'hello',
            chatsSnapshot: _serializeChatsSnapshot(),
            runningChatIds: Object.keys(runningChatIds).filter(function(c) { return runningChatIds[c]; }),
            // REG-AUDIT-2: tell the panel whether the boot resume scan has
            // already settled, so the hello-grace reconcile doesn't wait for a
            // 'resume-scan-done' that was posted before this panel connected.
            resumeScanSettled: _swResumeScanSettled,
            // F6: ship the SW's authoritative in-memory session permission
            // map so a connecting panel converges — a new panel learns
            // existing "Allow for this chat" grants (rehydrated from
            // chrome.storage.session after SW eviction). Replaces the
            // panels' old hello-time UPWARD mirror push (the QW9 boot-wipe
            // bug: a fresh panel pushed `{}` and revoked grants everywhere).
            sessionPermissions: (sessionPermissions && typeof sessionPermissions === 'object') ? sessionPermissions : {},
            // Initial sub-agent snapshot. The page's own loadAllSubAgents
            // (which skips the orphan-rewrite per PR #244) populated the
            // page mirror from IDB at panel boot — the SW is authoritative
            // and overwrites that view here via SubAgents.applySnapshot in
            // the page-side hello handler. After this, live updates flow
            // via the `subagent-snapshot` envelope from
            // src/js/worker/105-subagent-broadcast.js.
            // GATED on SubAgents.isLoaded(): right after an MV3 SW restart
            // this hello can fire BEFORE the boot's async SubAgents.loadAll
            // (190-entry.js) has drained IDB — the registry is empty, and
            // shipping [] here made the page's full-replace
            // applySubAgentSnapshot WIPE its correctly IDB-loaded mirror.
            // Send null instead (the page handler skips falsy); once loadAll
            // completes it fires _notifyListeners and the broadcast bridge
            // (105) pushes the real snapshot to every connected panel.
            subAgentRecords: (typeof SubAgents !== 'undefined' && SubAgents.listAll
                && (typeof SubAgents.isLoaded !== 'function' || SubAgents.isLoaded()))
                ? SubAgents.listAll() : null
        });
        replayParkedToolCalls(port);
        // AB: re-deliver still-pending approval prompts to this late-connecting
        // panel (card-only copy — primary:false keeps OS-notify and give-up
        // duties on the original executor). Parked approvals were replayed
        // above (this port became their primary); this covers LIVE entries
        // already dispatched to panels that connected before this one.
        Object.keys(_pendingUIToolCalls).forEach(function(id) {
            var e2 = _pendingUIToolCalls[id];
            if (!e2 || !e2.isApproval || !e2.envelope || e2.port === port) return;
            try { port.postMessage(Object.assign({}, e2.envelope, { primary: false, osNotify: false })); } catch (e3) {}
        });
    } catch (e) {
        console.error('[port-bridge] hello/replay failed', e);
    }
}

function _unregisterPanel(port) {
    if (!_swPanelPorts.has(port)) return;
    _swPanelPorts.delete(port);
    _agentSubscribers.delete(port);
    // SWM-3: if the executing panel disconnects before posting its
    // exec-tool-result, the SW loop's awaited promise would hang forever.
    // Re-park any in-flight UI tool calls that were dispatched to THIS port so
    // a freshly-connected panel replays them (replayParkedToolCalls). Both
    // _pendingUIToolCalls and parkUIToolCall are globals in the worker bundle
    // (worker/120-tool-routing.js). The key of _pendingUIToolCalls is the
    // toolCallId; PART A stored .port/.chatId/.name/.input/.sandboxCtx on each.
    try {
        Object.keys(_pendingUIToolCalls).forEach(function(id) {
            var entry = _pendingUIToolCalls[id];
            if (!entry || entry.port !== port) return;
            // Defensive: clear any redispatch backstop on the entry being torn down so
            // its timer can't later fire against a re-registered entry for the same id.
            // (Backstop entries are normally port-less and not matched here, but this
            // keeps the invariant safe if that ever changes.) (bug #3)
            if (entry._backstopTimer) { clearTimeout(entry._backstopTimer); entry._backstopTimer = null; }
            // Re-park only entries that carry enough metadata to be REPLAYED to a
            // fresh panel (a real UI tool call: name + input). Approval-prompt
            // entries record .port for disconnect-visibility but intentionally
            // omit .name: replayParkedToolCalls re-dispatches via
            // dispatchUIToolToPort as an `exec-tool`, so a parked approval would
            // be sent as a bogus exec-tool '__approval_prompt__' the panel can't
            // run. For those, honour the documented "clean rejection if re-park
            // is not possible" contract so `await approvalPromise` settles
            // instead of hanging.
            if (entry.isApproval) {
                // AB: approval prompts are broadcast to EVERY panel — losing
                // the PRIMARY port must not abort the prompt while other panels
                // still show a live card. Rebind the entry to a surviving
                // subscriber and re-post the envelope primary:true so exactly
                // one panel keeps the give-up-deny duty (panel-side dedup makes
                // the re-post idempotent; osNotify:false — the original OS
                // notification already fired, never duplicate it). With NO
                // survivors, re-park as '__approval_prompt__' (the SWM3F-3
                // shape) so the next panel connect replays it — the old
                // clean-reject aborted a tool the user never even saw.
                var _survivor = null;
                try { _survivor = pickExecutorPort(); } catch (eS) {}
                if (_survivor && entry.envelope) {
                    entry.port = _survivor;
                    try {
                        _survivor.postMessage(Object.assign({}, entry.envelope, { primary: true, osNotify: false }));
                        return; // rebound — keep the pending entry alive
                    } catch (eP) { /* survivor died too — fall through to park */ }
                }
                var _apIn = entry.envelope || {};
                try {
                    parkUIToolCall(entry.chatId, id, '__approval_prompt__', {
                        displayName: _apIn.displayName,
                        args: _apIn.args,
                        permissionKey: _apIn.permissionKey,
                        permissionHost: _apIn.permissionHost,
                        toolCallId: _apIn.toolCallId || entry.toolCallId,
                        toolName: _apIn.toolName,
                        widgetName: _apIn.widgetName || null
                    }, entry.resolve, entry.reject);
                } catch (eK) {
                    // Fallback: never leave the loop hanging.
                    try { entry.reject(new Error('panel disconnected before returning tool result')); } catch (e2) {}
                }
            } else if (entry._remoteResult) {
                // Sweep 753-773 (F772-1 void-post race): another panel's submission
                // was already FORWARDED to this now-dead executor (the
                // prompt-user-remote-result post succeeded silently before the
                // disconnect fired). The result is known — settle the loop's
                // promise directly instead of re-parking, which would re-ask the
                // user and discard the first submission's values.
                try { entry.resolve(entry._remoteResult); } catch (e2) {}
            } else if (entry.name) {
                try {
                    // B1: pass alreadyDispatched=true — this tool was already sent to
                    // the now-disconnected panel and may have executed, so replay must
                    // reconcile rather than blindly re-dispatch (double side effect).
                    parkUIToolCall(entry.chatId, id, entry.name, entry.input, entry.resolve, entry.reject, entry.sandboxCtx, true);
                } catch (e) {
                    // Fallback: never leave the loop hanging.
                    try { entry.reject(new Error('panel disconnected before returning tool result')); } catch (e2) {}
                }
            } else {
                try { entry.reject(new Error('panel disconnected before returning tool result')); } catch (e2) {}
            }
            delete _pendingUIToolCalls[id];
        });
    } catch (e) {}
    // SWM3-F-HANG: re-parked already-dispatched entries only reconcile on a NEW connect; if the
    // executor panel dies while another panel is still connected (multi-panel) the SW loop's awaited
    // promise stalls until the 24h TTL. Drive an immediate reconcile against a surviving port.
    try { if (_swPanelPorts.size > 0) { var _altPort = pickExecutorPort(); if (_altPort) replayParkedToolCalls(_altPort); } } catch (e) {}
    // B3: also purge any post-SW-restart ADOPTION marker stamped with this dead
    // port. panel-hello sets _panelAdoptedTools[id].port BEFORE the resumed loop's
    // executeTool creates the matching _pendingUIToolCalls entry; if the adopting
    // panel disconnects in that window the pending scan above finds nothing, the
    // dead-port marker lingers, and executeTool later registers a pending entry on
    // that dead port that no future disconnect re-scans — hanging the await forever.
    try {
        Object.keys(_panelAdoptedTools).forEach(function(id) {
            if (_panelAdoptedTools[id] && _panelAdoptedTools[id].port === port) {
                // SWM3-N2: do NOT fully delete the marker. If the resumed loop later
                // reaches executeTool(id) it would otherwise find no marker and BLIND
                // RE-DISPATCH a tool this now-dead panel already ran (double side
                // effect). Downgrade to a port-less tombstone so the adoption arm
                // reconciles (registers a waiting pending entry + backstop, never
                // re-dispatches). scheduleAdoptedEviction bounds the tombstone's
                // lifetime so it can't grow unbounded.
                // F1: do NOT destroy a genuine buffered exec-tool-result. The earlier
                // version unconditionally `delete _adoptedResults[id]`; when the adopting
                // panel disconnected holding a real buffered result this wiped it, so the
                // resumed loop found no buffer, the 30s redispatch backstop REJECTED a
                // tool that already succeeded, and the model retried -> duplicate side
                // effect. Preserve a present buffer (mirroring the SWM3-T3 live-port path
                // in 120-tool-routing.js which deliberately keeps it) and rely on the
                // bounded ADOPTED_RESULT_TTL eviction below to reclaim it if it is never
                // consumed. Only drop when there's nothing valuable to keep.
                var _prevAdopt = _panelAdoptedTools[id];
                _panelAdoptedTools[id] = { dispatched: true, chatId: _prevAdopt && _prevAdopt.chatId };
                if (typeof scheduleAdoptedEviction === 'function') scheduleAdoptedEviction(id);
            }
        });
    } catch (e) {}
    // SWM2-F2: drop this panel's focus entry so a disconnected panel stops pinning
    // the chat it was viewing. The sub-agent GC guard skips a chat focused by ANY
    // LIVE panel; a dead panel's entry must be cleared or it would pin forever.
    try {
        if (typeof SubAgents !== 'undefined' && SubAgents.clearFocusedChatForPort) {
            SubAgents.clearFocusedChatForPort(_panelId(port));
        }
    } catch (e) {}
}

chrome.runtime.onConnect.addListener(function(port) {
    if (port.name !== 'agent-bus') return;
    // Ensure the offscreen helper is available — agent runs may need
    // js_eval / image processing. Best-effort: don't block on it.
    if (typeof ensureOffscreenDocument === 'function') {
        try { ensureOffscreenDocument(); } catch (e) {}
    }
    _registerPanel(port);
    port.onMessage.addListener(function(msg) {
        try { _handlePanelMessage(port, msg); }
        catch (e) { console.error('[port-bridge] handler error', msg && msg.type, e); }
    });
    port.onDisconnect.addListener(function() {
        _unregisterPanel(port);
        // Abort + revoke run_tests requested by this port (no one can receive the verdict).
        try { if (typeof rtWorkerHostPortClosed === 'function') rtWorkerHostPortClosed(port); } catch (eRt) {}
    });
});

function _swRemoveWidgets(ids) {
    if (!Array.isArray(ids)) return Promise.resolve(false);
    ids = ids.filter(function(id) { return typeof id === 'string' && id; });
    if (!ids.length) return Promise.resolve(false);
    function hit(w) { return w && ids.indexOf(w.id) !== -1; }
    return (self._swBootReady || Promise.resolve()).then(function() {
        var cids = Object.keys(chats).filter(function(cid) {
            var c = chats[cid];
            return c && Array.isArray(c.widgets) && c.widgets.some(hit);
        });
        if (!cids.length) return false;
        return Promise.all(cids.map(function(cid) {
            var c0 = chats[cid];
            return (c0 && c0._payloadsEvicted && typeof ensureChatPayloads === 'function') ? ensureChatPayloads(cid) : null;
        })).then(function() {
            var touched = false;
            cids.forEach(function(cid) {
                var c = chats[cid];
                if (!c || !Array.isArray(c.widgets) || !c.widgets.some(hit)) return;
                c.widgets = c.widgets.filter(function(w) { return !hit(w); });
                // F5: ensureChatPayloads never rejects, so a failed rehydrate
                // shows up as a chat that is STILL evicted — the save below
                // skips evicted chats, dropping this removal silently. Stamp
                // the SAVE-DROP RESCUE flag (worker/115-storage.js) so the
                // put-loop queues _rescueDirtyEvictedChat and persists it.
                if (c._payloadsEvicted) c._dirtyWhileEvicted = true;
                touched = true;
            });
            if (touched && typeof saveChatsToStorage === 'function') saveChatsToStorage();
            return touched;
        });
    }).catch(function(e) { console.error('[port-bridge] widget-remove failed', ids, e); return false; });
}

// B2c-1 (SW boot-time permission-map wipe): 'permissions-update' messages are
// applied through a SERIAL chain gated on the boot-time permission load
// (self._swPermsLoadP = the safe()-bounded loadToolPermissionsInWorker
// promise, worker/190-entry.js — it never rejects and settles within the 20s
// SW_LOADER_DEADLINE_MS). Until that load settles, every update is queued in
// arrival order and applied on top of the HYDRATED maps, so a per-key delta
// merges with the stored map instead of replacing it. Once the load has been
// observed settled and the queue is drained, updates apply synchronously
// again (the pre-fix behaviour). A rejected/throwing step is caught so the
// chain never stays rejected and later edits still land.
// Degraded path: safe() resolves null when the load timed out (or threw) —
// that is a FAILED load, not a hydrated one. Per-slot hydration comes from
// self._swPermsLoaded (worker/020 loadToolPermissionsInWorker); when it was
// never published, a null/rejected load marks every slot unhydrated
// (_swPermsLoadFailed). _swApplyPermissionsUpdate then keeps a delta for an
// unhydrated slot in memory only (no setSetting) until the late read merges.
var _swPermsQ = null;          // tail of the serial apply chain (null = idle)
var _swPermsQDepth = 0;        // queued-but-not-yet-applied updates
var _swPermsLoadSeen = false;  // boot permission load observed settled
var _swPermsLoadFailed = false; // boot load settled null (timeout/failure) or rejected
function _swPermsSlotHydrated(slot) {
    if (typeof _swPermsDirty !== 'undefined' && _swPermsDirty && _swPermsDirty[slot]) return true; // full map replaced → memory authoritative
    var st = (typeof self !== 'undefined' && self) ? self._swPermsLoaded : null;
    if (st && typeof st === 'object') return st[slot] === true;
    return !_swPermsLoadFailed;
}
function _swQueuePermissionsUpdate(msg) {
    var loadP = (typeof self !== 'undefined' && self) ? self._swPermsLoadP : null;
    if (_swPermsQDepth === 0 && (_swPermsLoadSeen || !loadP)) {
        _swApplyPermissionsUpdate(msg);
        return;
    }
    _swPermsQDepth++;
    _swPermsQ = (_swPermsQ || Promise.resolve())
        .then(function() { return loadP; })
        .then(function(v) {
            _swPermsLoadSeen = true;
            if (v === null) _swPermsLoadFailed = true;   // safe() timeout / failure
        }, function() { _swPermsLoadSeen = true; _swPermsLoadFailed = true; })
        .then(function() { _swApplyPermissionsUpdate(msg); })
        .catch(function(e) { console.error('[sw-runtime] permissions-update apply failed', e); })
        .then(function() {
            _swPermsQDepth--;
            if (_swPermsQDepth <= 0) { _swPermsQDepth = 0; _swPermsQ = null; }
        });
}

// Body of the 'permissions-update' case (moved verbatim from
// _handlePanelMessage so the B2c-1 queue above can defer it).
function _swApplyPermissionsUpdate(msg) {
    var _permChanged = {};
    // SEC-1: slots touched ONLY by a delta (never a full map in this
    // message) must raise a delta-specific boot-race flag below, not the
    // full-replace one — the replace flag makes
    // loadSessionPermissionsInWorker (worker/025) SKIP the stored map,
    // dropping every other chat's persisted grant when e.g. a
    // deleteChat prune lands during the SW boot window.
    var _permDeltaOnly = {};
    // FLUX-4/1 (per-key merge): panels with a synced baseline dispatch
    // DELTAS ({set:{k:v}, del:[k]}, app/045 pushPermissionsToOffscreen)
    // instead of whole maps, so two panels editing DIFFERENT keys
    // concurrently both survive — the whole-map replace below made the
    // later dispatch clobber the earlier edit. Explicit deletions ride
    // the delta (a pure per-key merge never deletes). Full maps are
    // still accepted below: initial sync from a panel with no baseline
    // yet. Delta application still flows into _permChanged, so the F6
    // persist + full-map rebroadcast below are unchanged.
    // B2c-1 degraded path: slots whose boot read has not succeeded yet.
    // A delta to such a slot is applied in memory only — persisting (or
    // rebroadcasting) it would write a partial map over the stored one.
    var _permUnhydrated = {};
    var _applyPermDelta = function(slot, cur) {
        var d = msg[slot + 'Delta'];
        if (!d || typeof d !== 'object') return cur;
        var map = (cur && typeof cur === 'object') ? cur : {};
        var trackDel = slot === 'sessionPermissions';
        if (slot !== 'sessionPermissions' && !_swPermsSlotHydrated(slot)) {
            _permUnhydrated[slot] = true;
            trackDel = true;
        }
        if (d.set && typeof d.set === 'object') {
            Object.keys(d.set).forEach(function(k) { map[k] = d.set[k]; });
        }
        if (Array.isArray(d.del)) {
            d.del.forEach(function(k) {
                delete map[k];
                if (trackDel && typeof _swPermsDirty !== 'undefined') {
                    // Remembered so the boot merge never resurrects it.
                    _swPermsDirty[slot + 'Deleted'] = _swPermsDirty[slot + 'Deleted'] || {};
                    _swPermsDirty[slot + 'Deleted'][k] = true;
                }
            });
        }
        _permChanged[slot] = map;
        _permDeltaOnly[slot] = true;
        return map;
    };
    toolPermissions = _applyPermDelta('toolPermissions', toolPermissions);
    instancePermissions = _applyPermDelta('instancePermissions', instancePermissions);
    sessionPermissions = _applyPermDelta('sessionPermissions', sessionPermissions);
    if (msg.toolPermissions && typeof msg.toolPermissions === 'object') {
        toolPermissions = msg.toolPermissions;
        _permChanged.toolPermissions = toolPermissions;
        delete _permUnhydrated.toolPermissions;   // full map → replace + persist as before
    }
    if (msg.instancePermissions && typeof msg.instancePermissions === 'object') {
        instancePermissions = msg.instancePermissions;
        _permChanged.instancePermissions = instancePermissions;
        delete _permUnhydrated.instancePermissions;
    }
    ['toolPermissions', 'instancePermissions'].forEach(function(slot) {
        if (!_permUnhydrated[slot]) return;
        // In memory only: flag the slot so its late read MERGES the stored
        // map under it and persists + rebroadcasts the union (worker/020
        // _swPermsHydrateApply); make sure such a read is pending (re-read
        // after a rejected getSetting — deduped against an in-flight one).
        delete _permChanged[slot];
        _swPermsDirty[slot + 'Delta'] = true;
        if (typeof _swPermsHydrateSlot === 'function') {
            try { _swPermsHydrateSlot(slot); } catch (e) { console.warn('[sw-runtime] ' + slot + ' re-read threw', e); }
        }
    });
    if (msg.sessionPermissions && typeof msg.sessionPermissions === 'object') {
        sessionPermissions = msg.sessionPermissions;
        _permChanged.sessionPermissions = sessionPermissions;
        _permDeltaOnly.sessionPermissions = false;
    }
    // F6 (single IDB writer): the SW persists the durable slots
    // itself — panels no longer write permission maps to IDB at all
    // (ui/080-scope.js dispatches here instead of setSetting).
    // sessionPermissions ("Allow for this chat" grants) is mirrored to
    // chrome.storage.session (persistSessionPermissionsInWorker,
    // worker/025) so it survives SW eviction / Reload within the
    // browser session. The dirty flags stop a boot-time
    // loadToolPermissionsInWorker / loadSessionPermissionsInWorker
    // whose read resolves AFTER this dispatch from clobbering the
    // fresher edit (worker/020-page-stubs.js).
    if (_permChanged.toolPermissions) {
        _swPermsDirty.toolPermissions = true;
        if (typeof setSetting === 'function') {
            try { Promise.resolve(setSetting('toolPermissions', toolPermissions)).catch(function(e) { console.warn('[sw-runtime] toolPermissions persist failed', e); }); } catch (e) { console.warn('[sw-runtime] toolPermissions persist threw', e); }
        }
    }
    if (_permChanged.instancePermissions) {
        _swPermsDirty.instancePermissions = true;
        if (typeof setSetting === 'function') {
            try { Promise.resolve(setSetting('instancePermissions', instancePermissions)).catch(function(e) { console.warn('[sw-runtime] instancePermissions persist threw', e); }); } catch (e) { console.warn('[sw-runtime] instancePermissions persist threw (sync)', e); }
        }
    }
    if (_permChanged.sessionPermissions) {
        // Delta-only edit → additive-style merge flag (stored grants of
        // other chats survive the boot race; explicit deletions are
        // tracked in _swPermsDirty.sessionPermissionsDeleted). A full
        // map / reset-all keeps the replace flag.
        if (_permDeltaOnly.sessionPermissions) _swPermsDirty.sessionPermissionsDelta = true;
        else _swPermsDirty.sessionPermissions = true;
        if (typeof persistSessionPermissionsInWorker === 'function') persistSessionPermissionsInWorker();
    }
    // QW9 (flux single-writer, step 1): after applying, REBROADCAST
    // the changed slots to every connected panel as
    // 'permissions-changed'. Before this, a permission edited in
    // panel A never reached panel B's replicas until B reloaded —
    // and B's next push (settings save, session allow) could then
    // clobber the SW with stale maps (RFC F6). Echoing to the
    // sender too is intentional and safe: the page handler only
    // overwrites its replicas with the applied values and never
    // re-pushes or persists on receive, so no loop.
    if (typeof _swPanelPorts !== 'undefined' && (_permChanged.toolPermissions || _permChanged.instancePermissions || _permChanged.sessionPermissions)) {
        _permChanged.type = 'permissions-changed';
        _swPanelPorts.forEach(function(p) {
            try { p.postMessage(_permChanged); } catch (e) { /* dead port — disconnect handler cleans up */ }
        });
    }
}

function _handlePanelMessage(port, msg) {
    if (!msg || !msg.type) return;
    switch (msg.type) {
        case 'run-agent':
            // Panel sent a fresh chat snapshot + currentProvider. Adopt
            // them, refresh providers from IDB so a key change made in
            // the panel takes effect, and kick off the loop.
            //
            // CRITICAL: never replace chats[chatId] while a run is in flight
            // for that chat. The SW is the authoritative writer during a run
            // (it pushes the assistantMsg, seeds placeholder tool_results,
            // updates them as tools complete). The panel's snapshot lags
            // behind every save inside the loop. The replace race is the
            // root cause of orphan `tool_use` blocks: a hook re-fires the
            // next iteration synchronously on the SW (clearing/re-setting
            // runningChatIds in a tight window), but the panel briefly
            // observes the chat as "not running" between its runFinished
            // and runStarted notifications, posts run-agent with a stale
            // chat that's missing every in-flight tool_result placeholder,
            // and the SW used to clobber its in-memory chat with that copy.
            // The next save then persisted the stale shape to IDB.
            if (msg.chatId) {
                // Treat the brief finish→hook-rerun cleanup window as "running"
                // too. During it runningChatIds is transiently cleared, but the
                // SW is still the authoritative writer (about to push the hook's
                // assistant + tool_result). A panel run-agent that lands here
                // carries a stale snapshot — honoring _runCleanupGuard stops it
                // from clobbering chats[id] AND from starting a parallel loop.
                var isRunning = !!runningChatIds[msg.chatId]
                    || !!(typeof _runCleanupGuard !== 'undefined' && _runCleanupGuard[msg.chatId]);
                // PR383-R4 (loss window 2): _notifySubLifecycle's idle branch
                // pushes injected user rows (lifecycle notices) straight into
                // the SW's chats copy. A panel's run-agent for an idle chat
                // adopts the incoming snapshot wholesale below — a stale panel
                // snapshot taken BEFORE the notice broadcast would silently
                // clobber those rows. Carry over injected:true user rows that
                // exist in the SW copy but not in the incoming snapshot
                // (append at the end when their original index is gone — the
                // run starts on a user turn either way). Content-equality
                // dedup keeps rows the panel already has from duplicating.
                var _raAdoptP = null;
                if (msg.chat && !isRunning) {
                    if (_swIsMsgSkeleton(chats[msg.chatId]) && typeof ensureChatPayloads === 'function') _raAdoptP = _swRunAgentAdoptDeferred(msg);
                    else _swRunAgentAdopt(msg);
                }
                // SWM-S1 (flap message loss): a run-agent for a chat the SW is STILL
                // running means the page took its IDLE send path during a port-flap
                // window (the bus onDisconnect cleared the page's runningChatIds), so
                // the user's freshly-typed message lives ONLY in this discarded
                // snapshot — the guard below skips the run and the next agent-event
                // broadcast overwrites the page mirror, silently dropping it. Recover:
                // extract trailing user-role messages (and their attachment rows)
                // present in msg.chat but absent from the SW's own copy, and route
                // them through the existing mid-run injection path exactly as if the
                // page had posted send-message to a running chat.
                if (msg.chat && isRunning) _swRunAgentFlapRecover(msg);
                // A run that is live now, or starts during the setup below, has
                // this post's message and owns it. A deferred adopt starts its own
                // watch: a run that ended before the adopt never saw the message.
                var _raWatch = (!_raAdoptP && typeof _swWatchRunEnd === 'function') ? _swWatchRunEnd(msg.chatId) : null;
                _swAdoptProvider(msg.currentProvider);
                // SWM1F-1: a run-agent means the user intends this chat to run
                // now, so clear any stale SW-side pause flag. Post-SW-move the
                // loop's `while (!isChatPaused)` gate reads the SW's pausedChats
                // copy; the page only clears its OWN pausedChats copy on send, so
                // without this a chat that was paused then re-run trips the gate
                // immediately and the just-sent run is silently dropped
                // (runFinished{reason:'paused'}). SWM1F-2 resolved by FLUX-P1:
                // pausedChatIds is now a DERIVED cache — the facade routes this
                // clear through the lane ingress, which syncs both caches (and
                // its no-op guard keeps never-paused sends off the lane).
                if (!isRunning) setChatPausedPersistent(msg.chatId, false);
                // Same gate order as resumeRunningCheckpoints: chats/providers
                // loaded, Platform session/instance ready, providers refreshed.
                // The panel inlines the chat snapshot above so chats[chatId]
                // is populated even pre-_swBootReady, but Platform.instanceUrl
                // and the session token aren't — without these gates a panel
                // posting run-agent during a cold-boot race could fire the
                // loop before ServiceNow tools have an authenticated session.
                (_raAdoptP ? _raAdoptP.then(function(watch) { _raWatch = watch || null; return self._swBootReady; }) : (self._swBootReady || Promise.resolve()))
                    .then(function() { return Platform.ready; })
                    .then(function() { return loadApiProviders(); })
                    // Orchestrator §1: refresh the sub-agent tier-alias map
                    // (small|medium|large → provider name) so a spawn_sub_agent
                    // with `tier` during this run resolves against the user's
                    // latest settings. Non-fatal — resolveTierAlias falls back
                    // to DEFAULT_TIER_ALIASES until hydrated.
                    .then(function() { return (typeof loadTierAliases === 'function') ? loadTierAliases() : null; })
                    // Refresh the assumed-context-window setting the same way,
                    // so a Settings change reaches an already-booted SW before
                    // the next run's context warnings / saturation gauges.
                    .then(function() { return (typeof loadAssumedContextTokens === 'function') ? loadAssumedContextTokens() : null; })
                    // i18n: re-read the UI-language preference (IDB 'uiLanguage') + catalog so this run's
                    // system prompt resolves {{RESPONSE_LANGUAGE}} from the latest Settings > Language.
                    // A failed load never blocks the run (English fallback).
                    .then(function() { return (typeof i18nInit === 'function') ? Promise.resolve(i18nInit()).catch(function() {}) : null; })
                    // MEMFIX: the SW loader evicts inline base64 payloads from
                    // every chat (worker/115-storage.js) and a panel snapshot
                    // adopted above may itself be payload-evicted (the page
                    // strips non-recent chats too). Rehydrate BEFORE runAgent so
                    // (a) buildApiMessages can inline vision blocks and (b) the
                    // loop's saves aren't skipped by the evicted-put guard — a
                    // skipped put here would lose the run's new messages on SW
                    // death. ensureChatPayloads never rejects.
                    .then(function() { return (typeof ensureChatPayloads === 'function') ? ensureChatPayloads(msg.chatId) : null; })
                    .then(function() { return _raWatch ? _swRunAgentAfterWatch(msg.chatId, _raWatch) : _swRunAgentAfterGate(msg.chatId); })
                    .catch(function(e) {
                        // A gate failure (IDB/provider load) must surface — without
                        // this the user's run is silently dropped with no diagnostic.
                        console.error('[port-bridge] run-agent gate chain failed', msg.chatId, e);
                        // Emit the terminal event too: the panel showed a spinner and
                        // parked an _pendingRunAgents promise the moment it posted
                        // run-agent. A console line alone leaves that spinner live and
                        // every `await runAgent()` caller hanging until the 15s
                        // no-hello fallback (or forever on a healthy port) — the exact
                        // hang class the runCrashed settle in 045 closes. runCrashed
                        // is safe for a run that never started: the 036 handler's
                        // cleanup is no-op-tolerant and 045's settle just resolves.
                        // RES-2: this gate chain ALSO runs for run-agent posts on
                        // chats that are already live (port-flap re-post, SWM-S1
                        // above) — the .then deliberately skips runAgent for them.
                        // A transient gate rejection must not crash that healthy
                        // run: only emit runCrashed when the chat is NOT live
                        // (same liveness check as `isRunning` above).
                        try {
                            if (msg.chatId && typeof AgentEvents !== 'undefined' && AgentEvents.emit
                                && !runningChatIds[msg.chatId]
                                && !(typeof _runCleanupGuard !== 'undefined' && _runCleanupGuard && _runCleanupGuard[msg.chatId])) {
                                AgentEvents.emit('runCrashed', { chatId: msg.chatId });
                            }
                        } catch (e2) {}
                    });
            }
            return;

        case 'provider-change':
            // Foreground-only control transition. Update the worker selection first,
            // then abort the named active run/backoff/tool without setting
            // userInterruptedChats. Pinned sub-agents still resolve chat.provider.
            // chatId is OPTIONAL: changeProvider (ui/160-notifications.js) now
            // posts on EVERY switch — with no chatId this is a pure adopt (safe
            // with no run active); the abort block below only fires for a
            // named, currently-running chat.
            _swSelectProvider(msg.providerId, msg.chatId);
            return;

        case 'send-message':
            // SWM14-T7: gate the send-message dispatch on the SW boot (and the same
            // Platform.ready + providers chain run-agent uses @:218). Without the boot
            // gate, a send arriving during the SW cold-boot window runs
            // _handlePanelSendMessage while `chats` is still {} — its idle branch then
            // pushes the user message onto a skeleton chat and saveChatsToStorage()'s
            // store.clear()+rewrite WIPES every other chat from IDB. Gating until
            // _swBootReady guarantees `chats` is hydrated first (the page now also
            // inlines a chat snapshot — app/040-send-message.js — so a brand-new chat
            // not yet persisted to IDB still seeds correctly without clobbering siblings).
            // QUEUE-SYNC-FIX: a send to a RUNNING chat must be handled SYNCHRONOUSLY.
            // The running branch only touches in-memory maps (pendingInjectionsByChatId /
            // userInterruptedChats / interrupt resolver / stream abort) — it needs neither
            // chats hydration nor providers. Deferring it behind the async boot chain broke
            // the single-port FIFO ordering the interrupt path depends on (SWM-SW-NOGEN-NOTE):
            // the abort must land while the stream/tool it targets is still the current step,
            // otherwise the resolver/abort fire as no-ops in the between-steps gap and the
            // queued message only flushes at the end of the run. The SWM14-T7 wipe risk only
            // applies to the IDLE branch (which writes chats + IDB); during the cold-boot
            // window runningChatIds is empty, so this fast path can never take that branch.
            // STALE-PROVIDER: adopt the panel's current model FIRST (same as
            // run-agent). The page's changeProvider only wrote localStorage,
            // which the SW cannot read — a model switched while idle stayed
            // stale here and the next send-message-started run used the old
            // one. Synchronous so the running fast path below also benefits
            // (the next LLM step of an un-pinned chat reads currentProvider).
            if (msg.chatId && runningChatIds[msg.chatId]) {
                // No provider reload on this path: a just-added model needs one first.
                _swSelectProvider(msg.currentProvider, null);
                _swDispatchPanelSendMessage(msg);
                return;
            }
            _swAdoptProvider(msg.currentProvider);
            (self._swBootReady || Promise.resolve())
                .then(function() { return Platform.ready; })
                .then(function() { return loadApiProviders(); })
                // Same tier-alias refresh as the run-agent gate: this lane also
                // starts runs, and spawn_sub_agent({tier}) inside them must see
                // the user's latest small|medium|large mapping (not the
                // DEFAULT_TIER_ALIASES fallback of an unhydrated SW).
                .then(function() { return (typeof loadTierAliases === 'function') ? loadTierAliases() : null; })
                .then(function() {
                    _swDispatchPanelSendMessage(msg);
                })
                .catch(function(e) {
                    // A gate failure (IDB/provider load) must surface — without
                    // this the user's message is silently dropped with no diagnostic.
                    console.error('[port-bridge] send-message gate chain failed', msg.chatId, e);
                    // Same rationale as the run-agent catch above: unstick the
                    // panel's spinner/streaming UI and settle any pending runAgent
                    // promise for this chat instead of leaving them hanging.
                    try {
                        // PR384-FIX-3: guard the emit with the SAME liveness check
                        // as the run-agent gate catch above. FIX-1's handler now
                        // routes runCrashed into a terminal sub settle, so an
                        // unguarded emit here (this gate chain also runs for sends
                        // on chats that are already live) could error a HEALTHY sub.
                        if (msg.chatId && typeof AgentEvents !== 'undefined' && AgentEvents.emit
                            && !runningChatIds[msg.chatId]
                            && !(typeof _runCleanupGuard !== 'undefined' && _runCleanupGuard && _runCleanupGuard[msg.chatId])) {
                            AgentEvents.emit('runCrashed', { chatId: msg.chatId });
                        }
                    } catch (e2) {}
                });
            return;

        // SWM-SW-NOGEN-NOTE: the 'interrupt' and 'toggle-pause' handlers below apply
        // msg.paused / msg.fromUserMessage with NO generation / run-id guard. This is
        // correct ONLY because of single-port FIFO message ordering plus page-side
        // latest-wins reconciliation: messages from a given panel arrive in send order,
        // and the page resolves any stale paused/interrupt state on the next snapshot.
        // If multi-port or out-of-order delivery is ever introduced, these handlers will
        // need an explicit generation guard. Documentation only -- no logic change.
        case 'interrupt':
            var icid = msg.chatId;
            if (icid) {
                if (msg.fromUserMessage) userInterruptedChats[icid] = true;
                // A bare interrupt (panel's stop button, not a send-message) means
                // the user is cancelling, not deferring. Drop any pending injection
                // queued by an earlier send-message — otherwise the next runAgent
                // would silently flush stale text the user thought they aborted.
                // send-message takes the running branch with its own assignment, so
                // this delete won't race with that path.
                //
                // SWM14-F4 (DELIBERATE — documented, not a bug): Pause, Stop and
                // Dismiss all push fromUserMessage=false (pushInterruptToOffscreen(
                // chatId, false) from togglePause / stopAction / dismissAction), so
                // they take THIS branch and discard any un-flushed queued injection.
                // This is intentional: a non-user-message interrupt drops the queued
                // message to keep interrupt semantics simple. For PAUSE specifically
                // it means a not-yet-sent queued message is discarded by design (the
                // user must re-send after Resume). If a future change wants Pause to
                // PRESERVE the queued injection, gate this delete on the interrupt
                // kind rather than the fromUserMessage flag.
                if (!msg.fromUserMessage && pendingInjectionsByChatId[icid]) {
                    delete pendingInjectionsByChatId[icid];
                }
                // Interrupts must also release an in-loop throttle retry sleep.
                if (providerChangeBackoffResolversByChatId[icid]) {
                    try { providerChangeBackoffResolversByChatId[icid](); } catch (e) {}
                    delete providerChangeBackoffResolversByChatId[icid];
                }
                if (interruptResolversByChatId[icid]) {
                    try { interruptResolversByChatId[icid](); } catch (e) {}
                }
                if (currentStreamAbortControllers[icid]) {
                    try { currentStreamAbortControllers[icid].abort(); } catch (e) {}
                }
            }
            return;

        case 'toggle-pause':
            // Set the flag FIRST. Main never emitted 'paused' here — the snackbar
            // fires either from the loop's pending-tool early-return emit, or
            // from the runFinished handler's isPaused branch after the stream
            // aborts. Emitting here would double-fire the snackbar.
            // FLUX-P1: route the flag through the pause facade → the SW lane
            // ingress (_swHandleChatMetaUpdate → the 'chat-meta-update' case
            // above): ONE arbiter applies pausedByUser (last-dispatch-wins),
            // SYNCHRONOUSLY syncs the derived pausedChats/pausedChatIds caches
            // (the SW agent loop's isChatPaused() resolves to core/030-config.js's
            // pausedChats-reading implementation — hoisted over the
            // worker/020-page-stubs.js fallback — and the `while (!isChatPaused)`
            // gate must trip before the abort below fires, or the loop would
            // catch the AbortError and `continue` into a fresh LLM call),
            // rehydrate-first persists chat.pausedByUser, and rebroadcasts
            // 'chat-meta-changed' to every panel. When the page's own
            // dispatchChatMeta already landed this value (FIFO: togglePause
            // dispatches before posting toggle-pause), the facade's no-op
            // guard makes this a free idempotent re-send.
            setChatPausedPersistent(msg.chatId, !!msg.paused);
            // POST-SW-RELOCATION FIX: the in-flight LLM stream's AbortController and
            // the tool interrupt resolver live HERE in the SW now, not on the panel.
            // The panel-side togglePause still calls abort()/resolver() but its copies
            // of those maps are empty no-ops after the loop moved to the SW — so
            // without the lines below, Pause never aborts the current call. It would
            // only take effect at the next loop-iteration boundary (after the whole
            // streaming turn AND its tool batch finish), which reads to the user as
            // "Pause does nothing". Mirror the `interrupt` handler so Pause aborts the
            // in-flight stream / running tool immediately, as documented.
            //
            // We do this only when PAUSING (not on resume), and we must NOT set
            // userInterruptedChats: that flag makes the loop label abandoned tools as
            // "user sent a new message". Leaving it false makes the loop record the
            // correct "abandoned — paused by user" placeholder (030-agent-loop.js:879).
            // The stream catch sees an AbortError, drops the partial assistant msg,
            // and `continue`s — the while-gate then exits because the flag is set.
            if (msg.paused && msg.chatId) {
                // PR-PAUSE (R3): the in-loop throttle backoff
                // (app/030-agent-loop.js) parks on a timer that only the
                // provider-change resolver could cancel — a pause during a
                // 30s backoff sat out the whole sleep before standing down.
                if (providerChangeBackoffResolversByChatId[msg.chatId]) {
                    try { providerChangeBackoffResolversByChatId[msg.chatId](); } catch (e) {}
                    delete providerChangeBackoffResolversByChatId[msg.chatId];
                }
                if (interruptResolversByChatId[msg.chatId]) {
                    try { interruptResolversByChatId[msg.chatId](); } catch (e) {}
                }
                if (currentStreamAbortControllers[msg.chatId]) {
                    try { currentStreamAbortControllers[msg.chatId].abort(); } catch (e) {}
                }
                // PR-PAUSE (R1): propagate to the live sub-agent subtree. The
                // registry owns the walk (it holds _subAgents / the pool) and
                // applies the same pause lane + abort trio per sub, skipping
                // parked/sleeping/terminal subs.
                // B2: ONLY when the sender asked for it (msg.propagate === true,
                // set by every USER-initiated pause/resume: app/020 togglePause,
                // tools/120 pauseAction/resumeAction, app/040 send-message
                // unpause, ui/170 summary runs → pushPauseToggleToOffscreen). stopAction /
                // dismissAction (tools/120-actions.js) reuse toggle-pause as a
                // loop-halt signal and must NOT record the subs into
                // _pausedByParentChat (Stop would leave them paused with
                // pending handles forever; dismiss's deferred unpause would
                // restart the dismissed action's subs headless). Pre-#874
                // behaviour for those callers is preserved: subs untouched.
                if (msg.propagate === true && typeof SubAgents !== 'undefined' && SubAgents.pauseDescendantsOfChat) {
                    try { SubAgents.pauseDescendantsOfChat(msg.chatId); }
                    catch (e) { console.warn('[port-bridge] pauseDescendantsOfChat threw', e); }
                }
            } else if (!msg.paused && msg.chatId) {
                // PR-PAUSE (R4): resume propagates too — subs FIRST (their
                // runs are re-entered through the sub-agent pool, keeping
                // every stream event on the sub's own chatId), then the panel
                // kicks runAgent for the parent.
                if (msg.propagate === true && typeof SubAgents !== 'undefined' && SubAgents.resumeDescendantsOfChat) {
                    try { SubAgents.resumeDescendantsOfChat(msg.chatId); }
                    catch (e) { console.warn('[port-bridge] resumeDescendantsOfChat threw', e); }
                }
            }
            return;

        case 'pull-chat':
            // Sweep 753-773 (F1-pullchat-tombstone): never reply with a soft-
            // deleted chat — the page assigns the snapshot WHOLESALE (app/045
            // 'chat-snapshot') with no _deleted guard, resurrecting a ghost row.
            // Mirrors _serializeChatsSnapshot and broadcastAgentEvent filters.
            if (!msg.chatId) return;
            _swPullChatReply(port, msg.chatId, false);
            return;

        case 'query-running':
            // F1: liveness probe for a page runAgent JOIN waiter (app/045
            // runAgent shim). Read-only: reports whether THIS SW is running
            // the chat (or is in the finish→hook-rerun cleanup window).
            if (!msg.chatId) return;
            try {
                port.postMessage({
                    type: 'running-state',
                    requestId: msg.requestId,
                    chatId: msg.chatId,
                    running: !!runningChatIds[msg.chatId]
                        || !!(typeof _runCleanupGuard !== 'undefined' && _runCleanupGuard && _runCleanupGuard[msg.chatId])
                });
            } catch (e) { /* port died — the page probe times out */ }
            return;

        case 'registerLineageLink':
            // Cheap, synchronous link registration posted by the page BEFORE
            // it awaits anything in completeSummaryAndCreateNewChat, so a
            // wake/report addressed to the old chat in that window already
            // resolves to the head (resolveLineageHead). Port order puts it
            // ahead of the skeleton pushes and 'continueChatLineage'.
            if (!msg.from || !msg.to) return;
            try { if (typeof registerLineageLink === 'function') registerLineageLink(msg.from, msg.to, { stamp: true }); } catch (e) {}
            return;

        case 'continueChatLineage':
            // "Continue in a new chat": move the old chat's carried-over state
            // to the new lineage head (_swContinueChatLineage). Request/reply
            // like 'query-running'; the page awaits it via
            // migrateChatLineageOnSW (app/045). Idempotent.
            if (!msg.from || !msg.to) return;
            Promise.resolve().then(function() { return _swContinueChatLineage(msg.from, msg.to); }).then(function(res) {
                try { port.postMessage({ type: 'lineage-migrated', requestId: msg.requestId, from: msg.from, to: msg.to, result: res }); } catch (e) { /* port died — page times out */ }
            }, function(err) {
                try { port.postMessage({ type: 'lineage-migrated', requestId: msg.requestId, from: msg.from, to: msg.to, result: { ok: false, errors: [String((err && err.message) || err)] } }); } catch (e) {}
            });
            return;

        case 'dev-mode':
            // runtime_inspect dev-mode flag. Pushed by the page's
            // _pushDevModeToSW (tools/140-runtime-inspect.js) on bus connect
            // and whenever updateReloadBtnVisibility recomputes the gate.
            // Consumed by getEnabledTools (worker/025-permissions-helpers.js)
            // and the devOnly skill gate (_devModeActiveSync).
            self._swDevModeActive = !!msg.active;
            // PREFIX-STABILITY: persist for the SW's lifetime-spanning
            // session so a restarted SW builds the same tools / skills list
            // before the page re-pushes (_restoreSwDevMode).
            try {
                if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
                    var _dmP = chrome.storage.session.set({ swDevModeActive: self._swDevModeActive });
                    if (_dmP && typeof _dmP.catch === 'function') _dmP.catch(function() {});
                }
            } catch (eDm) {}
            return;

        case 'run-tests-exec':
            // Page-path run_tests (Reload pre-check) delegated here so its sandbox
            // frames run in the offscreen document, not throttled panel iframes.
            if (typeof rtServeWorkerRequest === 'function') rtServeWorkerRequest(port, msg);
            else { try { port.postMessage({ type: 'run-tests-result', requestId: msg.requestId, result: null }); } catch (eRt) {} }
            return;

        case 'run-tests-cancel':
            if (typeof rtCancelWorkerRequest === 'function') rtCancelWorkerRequest(port, msg);
            return;

        case 'pull-debug-state':
            // runtime_inspect action:'sw_state' — reply with a summary of the
            // SW's live run/tool state. Every global is typeof-guarded: this
            // handler must never throw on a partially-initialized SW.
            try {
                var _dbgParked = {};
                if (typeof parkedToolCallsByChatId !== 'undefined') {
                    Object.keys(parkedToolCallsByChatId).forEach(function(cid) {
                        var _pArr = parkedToolCallsByChatId[cid];
                        if (_pArr && _pArr.length) _dbgParked[cid] = _pArr.length;
                    });
                }
                var _dbgPending = [];
                if (typeof _pendingUIToolCalls !== 'undefined') {
                    Object.keys(_pendingUIToolCalls).forEach(function(tcid) {
                        var _pe = _pendingUIToolCalls[tcid];
                        _dbgPending.push({ toolCallId: tcid, startedAt: (_pe && _pe.startedAt) || null });
                    });
                }
                // #17 sandbox_registry: js_eval sandbox bookkeeping (tools/020-tool-execution.js
                // globals, SW bundle) + offscreen-document state (background.js
                // self._swOffscreenDebug). All typeof-guarded — additive, read-only.
                var _dbgSandboxes = {
                    evalCount: (typeof _sandboxEvalCount !== 'undefined') ? _sandboxEvalCount : null,
                    pending: (typeof _sandboxPending !== 'undefined') ? _sandboxPending : null,
                    activity: (typeof _sandboxActivity !== 'undefined') ? _sandboxActivity : null,
                    gen: (typeof _sandboxGen !== 'undefined') ? _sandboxGen : null
                };
                var _dbgOffscreen = null;
                try { if (typeof self._swOffscreenDebug === 'function') _dbgOffscreen = self._swOffscreenDebug(); } catch (e1) { _dbgOffscreen = null; }
                var _dbgState = {
                    runningChatIds: (typeof runningChatIds !== 'undefined') ? Object.keys(runningChatIds).filter(function(c) { return runningChatIds[c]; }) : [],
                    pendingUIToolCalls: _dbgPending,
                    parkedToolCalls: _dbgParked,
                    connectedPorts: (typeof _swPanelPorts !== 'undefined') ? _swPanelPorts.size : null,
                    privateHooks: self._swDevModeActive && typeof _privateHookStats !== 'undefined' ? Object.assign({}, _privateHookStats) : undefined,
                    resumeScanSettled: (typeof _swResumeScanSettled !== 'undefined') ? !!_swResumeScanSettled : null,
                    devMode: !!self._swDevModeActive,
                    sandboxes: _dbgSandboxes,
                    offscreen: null
                };
                // chrome.offscreen.hasDocument() is async — resolve it, then post.
                // A rejection or missing API yields hasDocument:null; a dead port
                // is swallowed by the inner try (the page side times out after 5s).
                var _hasDocP;
                try {
                    _hasDocP = (typeof chrome !== 'undefined' && chrome.offscreen && typeof chrome.offscreen.hasDocument === 'function') ? chrome.offscreen.hasDocument() : null;
                } catch (e2) { _hasDocP = null; }
                Promise.resolve(_hasDocP).catch(function() { return null; }).then(function(hasDoc) {
                    _dbgState.offscreen = Object.assign({ hasDocument: (hasDoc === null || hasDoc === undefined) ? null : !!hasDoc }, _dbgOffscreen || {});
                    try {
                        port.postMessage({ type: 'debug-state', requestId: msg.requestId, state: _dbgState });
                    } catch (e3) { /* port died — the page side times out after 5s */ }
                });
            } catch (e) { /* port died — the page side times out after 5s */ }
            return;

        case 'update-chat':
            // Panel-side mutations OUTSIDE a run (title rename, manual edit).
            // Same authoritative-writer rule as `run-agent`: never replace
            // chats[chatId] while a run is in flight for it, otherwise we
            // clobber the SW's in-flight tool_result placeholders / partial
            // assistant message and the next save persists an orphan shape.
            // EXPLICIT-DELETE (tombstone lane) — checked BEFORE the guard
            // below. A `_deleted` payload is not a stale panel snapshot, it is
            // the user's delete command: deleteChat (ui/170-chat-management.js)
            // posts { messages: [], _deleted: true } over this same
            // 'update-chat' type. Dropping it because the chat is still
            // registered as running is exactly how a deleted RUNNING chat
            // resurrected — the page aborts the run and posts the tombstone in
            // the same tick, this guard dropped it, and the next tool-boundary
            // save re-put the row. A tombstone must never be silently dropped,
            // so it is accepted unconditionally. That cannot clobber in-flight
            // state: the loop captured its OWN reference to the record at run
            // entry (`chat = chats[streamingChatId]`, app/030-agent-loop.js:538)
            // and never re-reads the map, so an aborting run keeps writing to
            // its detached object — which is never persisted again, because
            // only entries still IN this map are saved. The tombstone itself
            // can never be re-put (the save's desired filter keeps only
            // messages.length > 0, worker/115-storage.js). PR 3: saves are
            // upsert-only — the row is removed NOW by scheduleChatRowDelete
            // (worker/115-storage.js): a targeted deleteChatRow('user-delete')
            // with a bounded in-SW retry (_pendingDeletes, 3 tries + backoff).
            // The tombstone stays parked HERE until that lane verifies the row
            // gone, then it is dropped (RFC addendum §2.4/§4.1). It carries no
            // payload ids, so the delete touches the chat ROW only and never
            // chat_payloads blobs (the page-side delete owns those; it has the
            // full pre-delete record AND a hydration gate).
            if (msg.chatId && msg.chat && msg.chat._deleted === true) {
                if (typeof dropKeptToolRunsForChat === 'function') dropKeptToolRunsForChat(msg.chatId);
                // H11: deleting a chat must also stop its sub-agents (the page's
                // deleteChat only interrupts the chat's OWN run). Cascade-stop
                // BEFORE swapping in the tombstone so the stop path's parent-
                // card finalize writes into the old (discarded) record, never
                // into the tombstone (which must stay messages:[]).
                // Lineage guard: a chat that was continued (continuedTo) hands
                // its workers/grants to the head FIRST (idempotent re-run of the
                // migration; its reparent + grant copy run synchronously before
                // the first await), so the exact-match cascade stop below
                // matches nothing that moved.
                try {
                    var _delHead = (typeof resolveLineageHead === 'function') ? resolveLineageHead(msg.chatId) : null;
                    if (_delHead && _delHead !== msg.chatId) {
                        Promise.resolve(_swContinueChatLineage(msg.chatId, _delHead, { skipLink: true })).catch(function(eLm) { console.warn('[port-bridge] tombstone: lineage migration failed for chat ' + msg.chatId, eLm); });
                    }
                } catch (eL) { console.warn('[port-bridge] tombstone: lineage migration threw for chat ' + msg.chatId, eL); }
                // Chain repair: join the neighbours (A→B→C minus B = A→C) or
                // clear the dangling link (head deleted), then persist them.
                try {
                    if (typeof unlinkLineageChat === 'function') {
                        var _ul = unlinkLineageChat(msg.chatId);
                        if (_ul.touched.length && typeof saveChatsToStorage === 'function') {
                            Promise.resolve(saveChatsToStorage()).catch(function(eUs) { console.warn('[port-bridge] tombstone: lineage chain save failed', eUs); });
                        }
                        // m3: an injection still parked on the deleted chat
                        // (the migration skips it while that chat runs) goes
                        // to the surviving head — the old head, or the joined
                        // chain's new head when the head itself was deleted.
                        var _injTo = (_delHead && _delHead !== msg.chatId) ? _delHead
                            : (_ul.prev && typeof resolveLineageHead === 'function' ? resolveLineageHead(_ul.prev) : null);
                        if (_injTo && _injTo !== msg.chatId && typeof forwardLineageInjection === 'function') forwardLineageInjection(msg.chatId, _injTo);
                    }
                } catch (eUl) { console.warn('[port-bridge] tombstone: lineage chain repair failed for chat ' + msg.chatId, eUl); }
                if (typeof SubAgents !== 'undefined' && SubAgents && typeof SubAgents.stopDescendantsOfChat === 'function') {
                    try { SubAgents.stopDescendantsOfChat(msg.chatId, 'parent chat deleted'); }
                    catch (eS) { console.warn('[port-bridge] tombstone: sub-agent cascade stop failed for chat ' + msg.chatId, eS); }
                }
                chats[msg.chatId] = msg.chat;
                if (typeof scheduleChatRowDelete === 'function') {
                    try {
                        Promise.resolve(scheduleChatRowDelete(msg.chatId, msg.chat)).then(function(ok) {
                            if (!ok) console.warn('[port-bridge] tombstone: targeted delete of chat ' + msg.chatId + ' did not complete on the first attempt — the _pendingDeletes lane (worker/115-storage.js) is retrying it');
                        }, function(eD) {
                            console.error('[port-bridge] tombstone: targeted delete threw for chat ' + msg.chatId, eD);
                        });
                    } catch (eD2) { console.error('[port-bridge] tombstone: targeted delete threw for chat ' + msg.chatId, eD2); }
                } else if (typeof deleteChatFromDB === 'function') {
                    // Belt-and-braces fallback — same bundle, so this arm should
                    // be unreachable; a single unretried attempt is still better
                    // than parking the tombstone with no delete at all.
                    try { Promise.resolve(deleteChatFromDB(msg.chatId, msg.chat)).catch(function() {}); } catch (eD3) {}
                }
                return;
            }
            if (msg.chatId && msg.chat && !runningChatIds[msg.chatId]
                && !(typeof _runCleanupGuard !== 'undefined' && _runCleanupGuard[msg.chatId])) {
                // FLUX-4C review fix A: this blind put is the OTHER path where a
                // panel snapshot becomes canonical SW state, so it needs the same
                // chat-meta overlay the run-agent adopt does. Without it a stale
                // DEFINED flag in the panel replica overwrote the SW's canonical
                // value here and then won over disk (record-defined-wins in
                // worker/115-storage.js) — worse than pre-lane behaviour.
                try { _swGraftSkeletonAdopt(chats[msg.chatId], msg.chat); } catch (e) {}
                try {
                    var _patchPrev = chats[msg.chatId] && chats[msg.chatId].messages;
                    var _patchIncoming = msg.chat.messages;
                    if (Array.isArray(_patchPrev) && Array.isArray(_patchIncoming) && _patchPrev !== _patchIncoming) {
                        for (var _pi = 0; _pi < _patchPrev.length; _pi++) _swCarryIdleSendRow(_patchPrev, _patchIncoming, _pi);
                    }
                } catch (e) { console.warn('[port-bridge] idle-send update-chat carry failed', msg.chatId, e); }
                try { _swCarryPrefixStamps(chats[msg.chatId], msg.chat); }
                catch (e) { console.warn('[port-bridge] prefix-stamp update-chat carry failed', msg.chatId, e); }
                try {
                    _swOverlayChatMeta(chats[msg.chatId] || _swChatMetaPendingByChatId[msg.chatId], msg.chat);
                    delete _swChatMetaPendingByChatId[msg.chatId];
                } catch (e) { console.warn('[port-bridge] chat-meta update-chat overlay failed', msg.chatId, e); }
                chats[msg.chatId] = msg.chat;
            }
            return;

        case 'record-mutation':
            // A PAGE-TIER tool execution (widget executeTool in
            // ui/070-dashboard-ui.js runs servicenow_api / servicenow_diff_edit
            // in the panel) appended a versionHistory entry to the page's
            // NON-authoritative chats mirror only (trackRecordMutation in
            // tools/020-tool-execution.js). The SW owns chats[chatId], so
            // without this append the next chat-inlined snapshot broadcast /
            // SW saveChatsToStorage drops the entry and the record vanishes
            // from the sidebar Artifacts list. Append it to the authoritative
            // copy — deduped by entry.id, because the page may also round-trip
            // the same entry back inside a run-agent / update-chat snapshot —
            // and persist. Gated on the boot promise so a cold-boot arrival
            // doesn't touch an un-hydrated `chats` (same rationale as the
            // 'send-message' gate above; a missing chat after boot means the
            // SW never saw it — the page's own IDB save already carries the
            // entry in that case).
            (self._swBootReady || Promise.resolve()).then(function() {
                // Sweep 753-773 (771-2): the K=0 post-commit sweep leaves cold
                // chats _payloadsEvicted as steady state, and BOTH realms' put-
                // loops skip evicted chats (worker/115-storage.js) — so this
                // append was held only in SW memory and silently lost on the
                // next SW restart. Rehydrate first (same pattern as 'pull-chat'
                // above); ensureChatPayloads never rejects and is a fast no-op
                // for hydrated chats.
                var _rmAppend = function() {
                try {
                    var rmEntry = msg.entry;
                    var rmChat = msg.chatId ? chats[msg.chatId] : null;
                    if (!rmChat || !rmEntry || !rmEntry.id) return;
                    if (!Array.isArray(rmChat.versionHistory)) rmChat.versionHistory = [];
                    var rmDup = rmChat.versionHistory.some(function(v) { return v && v.id === rmEntry.id; });
                    if (rmDup) return;
                    rmChat.versionHistory.push(rmEntry);
                    // MEMFIX: same cap as the other append sites (VERSION_HISTORY_CAP
                    // in core/030-config.js, shared into this bundle) — this is the
                    // SW-authoritative append for widget-tier mutations, so without
                    // it those chats' histories grew unbounded and snapshot
                    // broadcasts overwrote the page's capped mirror.
                    if (typeof VERSION_HISTORY_CAP !== 'undefined' && rmChat.versionHistory.length > VERSION_HISTORY_CAP) {
                        rmChat.versionHistory.splice(0, rmChat.versionHistory.length - VERSION_HISTORY_CAP);
                    }
                    if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
                } catch (e) { console.error('[port-bridge] record-mutation append failed', msg.chatId, e); }
                };
                var _rmChat0 = msg.chatId ? chats[msg.chatId] : null;
                if (_rmChat0 && _rmChat0._payloadsEvicted && typeof ensureChatPayloads === 'function') {
                    ensureChatPayloads(msg.chatId).then(_rmAppend);
                } else {
                    _rmAppend();
                }
            });
            return;

        case 'widget-persist':
            // Manual "edit widget code" save (saveWidgetCodeEdit in
            // tools/080-widget-tools.js). The page already wrote its own chats
            // mirror + IDB, but the SW is the authoritative writer: it keeps its
            // own copy of every adopted chat and its saveChatsToStorage re-puts
            // them all after every tool result (worker/115-storage.js), which
            // used to silently revert the manual edit. Upsert by widget id — the
            // SAME merge the agent path's result._widget_persist gets in
            // worker/120-tool-routing.js — then persist. Boot-gated like
            // 'record-mutation'; a missing chat after boot means the SW never
            // adopted it, so there is no stale SW snapshot to clobber the page's
            // own IDB save (skip loudly, mirroring the tool-routing warn).
            (self._swBootReady || Promise.resolve()).then(function() {
                // FLUX-4/2 (evicted no-op): the upsert below mutates the SW
                // record, but a cold chat is _payloadsEvicted in steady state
                // and BOTH realms' put-loops SKIP evicted chats
                // (worker/115-storage.js) — so the save was a silent no-op and
                // the manual widget edit reverted on the next SW restart /
                // snapshot broadcast. Rehydrate FIRST, then upsert + save —
                // the same rehydrate-first pattern as 'chat-meta-update' and
                // 'record-mutation'; ensureChatPayloads never rejects and is
                // a fast no-op for hydrated chats.
                var _wpApply = function() {
                try {
                    var wpW = msg.widget;
                    var wpChat = msg.chatId ? chats[msg.chatId] : null;
                    if (!wpW || !wpW.id) return;
                    if (!wpChat) {
                        console.warn('[port-bridge] widget-persist skipped: no SW record for chat '
                            + msg.chatId + ' (widget ' + wpW.id + ')');
                        return;
                    }
                    if (!Array.isArray(wpChat.widgets)) wpChat.widgets = [];
                    var wpIdx = wpChat.widgets.findIndex(function(w) { return w && w.id === wpW.id; });
                    if (wpIdx !== -1) {
                        if ((wpW.contentVersion || 0) > (wpChat.widgets[wpIdx].contentVersion || 0))
                            wpChat.widgets[wpIdx] = Object.assign({}, wpW, { msgIndex: wpChat.widgets[wpIdx].msgIndex });
                    }
                    else wpChat.widgets.push(wpW);
                    if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
                } catch (e) { console.error('[port-bridge] widget-persist upsert failed', msg.chatId, e); }
                };
                var _wpChat0 = msg.chatId ? chats[msg.chatId] : null;
                if (_wpChat0 && _wpChat0._payloadsEvicted && typeof ensureChatPayloads === 'function') {
                    ensureChatPayloads(msg.chatId).then(_wpApply);
                } else {
                    _wpApply();
                }
            });
            return;

        case 'widget-remove':
            // Permanent delete from the Widget Library (WidgetStore.remove in
            // core/135-widget-store.js; re-sent for every tombstone on
            // panel-hello). The SW's chats[*].widgets is authoritative for the
            // widget LIST (app/045 snapshot merge) and saveChatsToStorage
            // re-puts whole chats, so without this the deleted widget came
            // back and WidgetStore.load() re-migrated it on the next boot.
            // Strip the ids from every SW chat (rehydrating evicted chats
            // first — the put loop skips evicted rows), then persist once.
            // Idempotent: absent ids touch nothing and skip the save.
            _swRemoveWidgets(msg.widgetIds);
            return;

        case 'exec-tool-result':
            resolvePendingUIToolCall(msg.toolCallId, msg.result, msg.error, port);
            return;

        case 'exec-approval-prompt-result':
            // AB-2: first-verdict-wins — the pending entry exists only until
            // the first result deletes it (resolvePendingUIToolCall), so a
            // late verdict from another panel resolves nothing AND skips the
            // settle broadcast below (clean no-op, like exec-tool dups).
            var _abEntry = _pendingUIToolCalls[msg.approvalRequestId];
            // Option D: optional user note / intent attached to the verdict.
            var _abExtra = null;
            if (typeof msg.userMessage === 'string' && msg.userMessage) {
                _abExtra = { userMessage: msg.userMessage.slice(0, 4000) };
            }
            if (msg.userIntent === 'stop' && !msg.allowed) {
                _abExtra = _abExtra || {};
                _abExtra.userIntent = 'stop';
            }
            var _abVerdict = { allowed: !!msg.allowed };
            if (_abExtra) {
                if (_abExtra.userMessage) _abVerdict.userMessage = _abExtra.userMessage;
                if (_abExtra.userIntent) _abVerdict.userIntent = _abExtra.userIntent;
            }
            resolvePendingUIToolCall(msg.approvalRequestId,
                _abVerdict, msg.error || null);
            if (_abEntry && _abEntry.isApproval && typeof _swSettleApprovalRow === 'function') {
                _swSettleApprovalRow(
                    msg.chatId || _abEntry.chatId,
                    msg.toolCallId || _abEntry.toolCallId,
                    msg.status || null,
                    !!msg.allowed,
                    undefined,
                    _abExtra);
                // "Allow for this chat": self-apply the grant from the verdict
                // (root chat + permission key), persist, rebroadcast, and
                // auto-resolve same-root/same-key sibling prompts — see
                // swGrantChatPermission (worker/120-tool-routing.js). The
                // panel's own permissions-update push is now redundant.
                if (msg.allowed && msg.status === 'session_allowed' && typeof swGrantChatPermission === 'function') {
                    var _abEnv = _abEntry.envelope || {};
                    var _abPermKey = _abEnv.permissionKey || msg.permissionKey || null;
                    if (_abPermKey) swGrantChatPermission(_abEntry.chatId || msg.chatId, _abPermKey, msg.approvalRequestId);
                }
            }
            return;

        case 'prompt-user-pending':
            // MP-1: the executing panel just pushed a pending prompt_user row
            // into its page mirror. Seed it into the SW's authoritative copy
            // NOW (not after resolve) so every panel's snapshot renders the
            // live form. Implementation lives in worker/120-tool-routing.js.
            if (typeof _swSeedPromptRow === 'function') _swSeedPromptRow(msg.chatId, msg.row);
            return;

        case 'prompt-user-result':
            // MP-2: a panel WITHOUT the armed resolver collected submit/cancel
            // values. Reconcile the row (first-submit-wins) and route the
            // result to the executing panel's resolver — or settle the
            // pending/parked call directly when that panel is gone.
            if (typeof _swSettleRemotePrompt === 'function') _swSettleRemotePrompt(msg, port);
            return;

        case 'hooks-settings':
            // Panel toggled a hook (auto-title / showHookMessages). Mirror the
            // new value so the SW's executeAfterResponseHooks + getEnabledTools
            // observe it immediately, without waiting for SW restart.
            if (msg.hooksEnabled && typeof msg.hooksEnabled === 'object') {
                hooksEnabled = msg.hooksEnabled;
            }
            return;

        case 'deferred-tools-setting':
            // Panel toggled deferred tool loading (Settings). Mirror so the
            // SW's getEnabledTools / getToolCatalogForPrompt observe it
            // immediately, without waiting for SW restart — same pattern as
            // 'hooks-settings'. The global lives in core/030-config.js
            // (WORKER_SHARED_FILES); pushed by
            // pushDeferredToolsSettingToOffscreen (045-agent-port-bridge-page.js).
            deferredToolsEnabled = !!msg.enabled;
            return;

        case 'ui-language':
            // Posted by ui/245 setAppLanguage AFTER its IDB write (setSetting('uiLanguage', pref)):
            // re-run i18nInit so SW-side t() and the next run's {{RESPONSE_LANGUAGE}} follow the switch.
            // The message carries the preference, so no IDB re-read can race the page's write.
            if (typeof i18nInit === 'function') {
                var uiLangOpts = (typeof msg.uiLanguage === 'string' && msg.uiLanguage) ? { language: msg.uiLanguage } : undefined;
                try { Promise.resolve(i18nInit(uiLangOpts)).catch(function() {}); } catch (e) {}
            }
            return;

        case 'skills-refresh':
            // Panel finished importEmbeddedSkills() (or activated/deactivated/
            // edited a skill). First reload the skill DEFINITIONS from IDB
            // (loadSkillsFromStorage rebuilds the SW's in-memory `skills` map,
            // e.g. skills[id].devOnly read by core/140-skills-engine.js), THEN
            // re-run loadActiveSkills so the SW's `skillTools` registry picks up
            // skills that did not exist in IDB when the SW booted. Without this,
            // stale definitions and a freshly shipped embedded skill's tools stay
            // invisible to isSkillTool() / getActiveSkillTools() in the SW until
            // the next service-worker restart.
            // Definitions and tool assets must come from the same refreshed store.
            var refreshSkillDefs = (typeof loadSkillsFromStorage === 'function') ? loadSkillsFromStorage : null;
            var refreshActiveSkills = (typeof loadActiveSkills === 'function') ? loadActiveSkills : null;
            if (refreshSkillDefs || refreshActiveSkills) {
                Promise.resolve().then(function() { return refreshSkillDefs ? refreshSkillDefs() : undefined; })
                    .then(function() { return refreshActiveSkills ? refreshActiveSkills() : undefined; })
                    .catch(function(e) { console.warn('[sw-runtime] skills-refresh failed', e); });
            }
            return;

        case 'permissions-update':
            // Panel mutated a permission source. Three independent slots:
            //   • toolPermissions   — "Always allow" + settings-page edits
            //   • instancePermissions — per-host overrides
            //   • sessionPermissions — "Allow for this chat" (root-chat-scoped,
            //     mirrored to chrome.storage.session)
            // Each is sent individually (null when unchanged) so the panel can
            // push just the slot that moved. Without this, the SW's
            // getToolPermission keeps returning 'ask' after the user picks
            // "Allow for this chat" / "Always allow", and the approval prompt
            // keeps firing on every tool call.
            // B2c-1 (boot race): the apply is SERIALIZED behind the boot-time
            // permission load (self._swPermsLoadP, worker/190-entry.js) — see
            // _swQueuePermissionsUpdate. Applying a delta onto the still-empty
            // boot maps used to persist + rebroadcast a 1-key map and, via the
            // dirty flag, make the late load skip the stored map: every stored
            // Always-allow / disabled entry and per-host override was lost.
            _swQueuePermissionsUpdate(msg);
            return;

        case 'chat-meta-update':
            // FLUX-4C: a panel dispatched a chat-meta edit (pin, jobs-hide,
            // error set/clear, view/activity/finish stamps). The SW is the
            // single owner: whitelist-validate, apply (timestamps max-wins,
            // flags last-dispatch-wins), persist, and rebroadcast the applied
            // fields to EVERY panel ('chat-meta-changed', echo included —
            // the page apply is idempotent and never re-dispatches, so no
            // loop; mirrors the permissions-update lane above).
            if (!msg.chatId || !msg.fields || typeof msg.fields !== 'object') return;
            var _cmFields = null;
            CHAT_META_TS_FIELDS.forEach(function(f) {
                if (typeof msg.fields[f] === 'number' && isFinite(msg.fields[f])) { (_cmFields = _cmFields || {})[f] = msg.fields[f]; }
            });
            CHAT_META_FLAG_FIELDS.forEach(function(f) {
                if (msg.fields[f] !== undefined) { (_cmFields = _cmFields || {})[f] = msg.fields[f]; }
            });
            // FLUX-T1: the title VALUE (+ its titleProvisional rider) passes
            // the whitelist ONLY as a complete pair — the TS loop above
            // admitted titleUpdatedAt; attach the value or drop the bare
            // stamp (pair atomicity: a stamp without a value would advance
            // the compare and block the real pair forever).
            if (_cmFields && _cmFields.titleUpdatedAt !== undefined) {
                if (typeof msg.fields.title === 'string' && msg.fields.title) {
                    _cmFields.title = msg.fields.title;
                    if (msg.fields.titleProvisional === true) _cmFields.titleProvisional = true;
                } else {
                    delete _cmFields.titleUpdatedAt;
                    if (Object.keys(_cmFields).length === 0) _cmFields = null;
                }
            }
            if (!_cmFields) return;
            var _cmChat = chats[msg.chatId];
            // Tombstoned chat: drop — the meta lane must never resurrect a
            // deleted chat (matches the update-chat delete lane semantics).
            if (_cmChat && _cmChat._deleted) return;
            // FLUX-P1: pausedChats / pausedChatIds are DERIVED caches of the
            // lane's pausedByUser flag — this ingress is their single SW-realm
            // writer (plus the boot fold in worker/115-storage.js). Synced
            // BEFORE the held/buffer branches so the agent loop's
            // `while (!isChatPaused)` gate sees a pause the same tick it
            // arrives, even in the pre-hydration boot window.
            if (_cmFields.pausedByUser !== undefined) {
                var _cmPv = _cmFields.pausedByUser === true;
                pausedChatIds[msg.chatId] = _cmPv;
                if (typeof pausedChats !== 'undefined') pausedChats[msg.chatId] = _cmPv;
            }
            if (_cmChat) {
                _swApplyChatMetaFields(_cmChat, _cmFields);
                if (typeof _chatsHydrated !== 'undefined' && !_chatsHydrated) {
                    // FLUX-H2/H3 (boot window): the record was adopted pre-
                    // hydration — saveChatsToStorage is wipe-guarded right now,
                    // and the boot getAll will overlay DISK meta over this
                    // record (loadChatsFromStorage). Route the dispatch through
                    // the buffer lane too: the pending entry is re-folded after
                    // the disk overlay (last-dispatch-wins preserved) and the
                    // chained RMW makes it durable even if the SW dies mid-boot.
                    _swBufferChatMetaDispatch(msg.chatId, _cmFields);
                } else {
                    // FLUX-H1: a held chat is _payloadsEvicted in steady state
                    // (the SW boot marks EVERY hydrated chat evicted and the
                    // K=0 sweep re-evicts cold ones) and BOTH realms' put-loops
                    // SKIP evicted chats — so the old bare save was a silent
                    // no-op for idle chats: pin / jobs-hide / stamps reverted on
                    // the next SW restart. Rehydrate FIRST, then save — the
                    // same pattern as the 'record-mutation' handler below and
                    // 'pull-chat' above; ensureChatPayloads never rejects and
                    // is a fast no-op for hydrated chats.
                    var _cmHydrate = (_cmChat._payloadsEvicted && typeof ensureChatPayloads === 'function')
                        ? ensureChatPayloads(msg.chatId)
                        : Promise.resolve();
                    if (typeof saveChatsToStorage === 'function') {
                        try { _cmHydrate.then(function() { return saveChatsToStorage(); }).catch(function(e) { console.warn('[sw-runtime] chat-meta persist failed', e); }); } catch (e) { console.warn('[sw-runtime] chat-meta persist threw', e); }
                    }
                }
            } else {
                _swBufferChatMetaDispatch(msg.chatId, _cmFields);
            }
            // FLUX-T1 (canonical rebroadcast): for the title pair the
            // rebroadcast must carry the ARBITER'S decision, not the raw
            // dispatch — a losing rename (older/tied stamp) rebroadcast
            // verbatim would fan a stale pair out to panels that never saw
            // the winner. Read the merged pair back off the applied target
            // (held record, or the pending bag for a not-held chat).
            if (_cmFields.titleUpdatedAt !== undefined) {
                var _cmCanon = _cmChat || _swChatMetaPendingByChatId[msg.chatId];
                if (_cmCanon && typeof _cmCanon.titleUpdatedAt === 'number' && isFinite(_cmCanon.titleUpdatedAt)
                    && typeof _cmCanon.title === 'string' && _cmCanon.title) {
                    _cmFields.title = _cmCanon.title;
                    _cmFields.titleUpdatedAt = _cmCanon.titleUpdatedAt;
                    if (_cmCanon.titleProvisional === true) _cmFields.titleProvisional = true;
                    else delete _cmFields.titleProvisional;
                }
            }
            if (typeof _swPanelPorts !== 'undefined') {
                var _cmBcast = { type: 'chat-meta-changed', chatId: msg.chatId, fields: _cmFields };
                _swPanelPorts.forEach(function(p) {
                    try { p.postMessage(_cmBcast); } catch (e) { /* dead port — disconnect handler cleans up */ }
                });
            }
            return;

        case 'focus-chat':
            // SAGF-1: the page tells us which chat the user is now viewing so
            // the sub-agent GC paths (_idleSweepTick / loadAllSubAgents) don't
            // reclaim a tombstone/abandoned-sleep transcript mid-read. In the SW
            // currentChatId is permanently null, so this is the only focus signal.
            if (typeof SubAgents !== 'undefined' && SubAgents.setFocusedChat) {
                // SWM2-F2: pass a stable per-panel key so multiple panels each viewing
                // a different chat don't clobber each other's focus (last-writer-wins
                // would GC the other panel's viewed transcript). One panel → one key →
                // identical to the pre-F2 single-focus behavior. A null msg.chatId
                // (user left the chat view) clears just THIS port's entry.
                SubAgents.setFocusedChat(msg.chatId, _panelId(port));
            }
            return;

        case 'panel-hello':
            // Adopt the panel's current model BEFORE the in-flight adoption
            // below opens _swResumeGate — resumeRunningCheckpoints waits on
            // that gate, so a resumed un-pinned chat then runs on the user's
            // selection instead of this SW's default/stale currentProvider.
            _swAdoptProvider(msg.currentProvider);
            // Panel declares which tool executions it's still running AND
            // which it finished but whose result may not have been
            // persisted (in case the previous SW died right after the
            // dispatch). tool-routing.js marks both as adopted so the
            // executeTool wrapper short-circuits to the buffered result
            // instead of dispatching a duplicate exec-tool.
            if (typeof self._swAdoptPanelInflight === 'function') {
                // SWM3F-1: pass the connecting port so adopted in-flight tools
                // record the adopting panel's port — lets _unregisterPanel see
                // (and clean-reject) them if that panel later disconnects.
                self._swAdoptPanelInflight({
                    inflightToolCalls: msg.inflightToolCalls || [],
                    completedToolResults: msg.completedToolResults || []
                }, port);
            }
            // Belt-and-braces skill-tool re-hydration: the explicit
            // 'skills-refresh' push from core/120-init.js is skipped when the
            // agent bus port isn't open yet at import time, so also refresh
            // whenever a panel (re)connects — but ONLY when the SW's registry
            // is actually empty.
            //   WHY THE GATE: loadActiveSkills() (core/140-skills-engine.js)
            //   reassigns the global `activeSkills` and then does an IDB
            //   getSkillAssets read + TOOL_DEFINITION regex parse for EVERY
            //   active skill (~20+). Running that on every panel open/close
            //   and every SW wake is pure waste, and swapping `activeSkills`
            //   out mid-flight can race an agent run that is reading it.
            //   When `skillTools` already has entries the SW is hydrated (the
            //   boot path in worker/190-entry.js did it), so there is nothing
            //   to re-read. A genuine activate/deactivate still arrives via
            //   the explicit 'skills-refresh' message handled above, and a
            //   fresh install (empty registry) still self-heals here.
            var _swSkillsHydrated = false;
            try {
                _swSkillsHydrated = (typeof skillTools !== 'undefined' && skillTools
                    && Object.keys(skillTools).length > 0);
            } catch (e) { _swSkillsHydrated = false; }
            if (!_swSkillsHydrated && typeof loadActiveSkills === 'function') {
                Promise.resolve(loadActiveSkills()).catch(function(e) {
                    console.warn('[sw-runtime] panel-hello skills refresh failed', e);
                });
            }
            return;

        case 'relay-agent-event':
            // WSM-RELAY: a panel relays a PAGE-LOCAL emit here so it reaches
            // the other panels — re-emitting on the SW bus hands it to the
            // worker/100 broadcast patch, which forwards it to every connected
            // panel (including the origin; its handlers are idempotent
            // renders). The _relayed stamp stops the origin's relay hook from
            // bouncing it back. Whitelisted event types only — this is a
            // broadcast amplifier, keep it to workspace-level events.
            if (msg.eventType === 'workspaceMutated' && msg.detail &&
                typeof AgentEvents !== 'undefined' && AgentEvents.emit) {
                try {
                    AgentEvents.emit('workspaceMutated', Object.assign({}, msg.detail, { _relayed: true }));
                } catch (e) {}
            }
            return;

        case 'prepare-reload':
            // RELOAD-DB: the panel is about to call chrome.runtime.reload(). Close
            // THIS service worker's cached IDB connection cleanly before the abrupt
            // context teardown -- an abandoned open connection can make Chrome
            // force-close the origin's IndexedDB backing store, wedging the DB
            // (open() hangs / UnknownError) until a full browser restart. Also close
            // the offscreen doc (best-effort) so it isn't torn down mid-flight.
            try { if (typeof closeDatabase === 'function') closeDatabase(); } catch (e) {}
            try {
                if (typeof chrome !== 'undefined' && chrome.offscreen && chrome.offscreen.closeDocument) {
                    Promise.resolve(
                        chrome.offscreen.hasDocument ? chrome.offscreen.hasDocument() : true
                    ).then(function(has) {
                        if (has) { try { chrome.offscreen.closeDocument(); } catch (e) {} }
                    }).catch(function() {});
                }
            } catch (e) {}
            return;
    }
}

// Copy "Allow for this chat" grants (sessionPermissions keys '<chat>::<perm>')
// from every earlier chat of the lineage onto the head, so they survive the
// page's _pruneChatPermissionGrants(old) on delete. Never overwrites a head
// grant. Persist + rebroadcast like swGrantChatPermission (worker/120).
// Returns the number of keys copied.
function _swCopyLineageGrants(fromChatId, toChatId) {
    if (typeof sessionPermissions === 'undefined' || !sessionPermissions || typeof sessionPermissions !== 'object') return 0;
    var ids = [];
    try { ids = (typeof getLineageChatIds === 'function') ? getLineageChatIds(toChatId) : []; } catch (e) { ids = []; }
    if (ids.indexOf(fromChatId) === -1) ids.push(fromChatId);
    var tPfx = String(toChatId) + '::';
    var n = 0;
    Object.keys(sessionPermissions).forEach(function(k) {
        for (var i = 0; i < ids.length; i++) {
            if (ids[i] === toChatId) continue;
            var pfx = String(ids[i]) + '::';
            if (k.indexOf(pfx) !== 0) continue;
            var nk = tPfx + k.slice(pfx.length);
            if (!Object.prototype.hasOwnProperty.call(sessionPermissions, nk)) { sessionPermissions[nk] = sessionPermissions[k]; n++; }
            return;
        }
    });
    if (!n) return 0;
    if (typeof _swPermsDirty !== 'undefined' && _swPermsDirty) _swPermsDirty.sessionPermissionsAdditive = true;
    if (typeof persistSessionPermissionsInWorker === 'function') persistSessionPermissionsInWorker();
    if (typeof _swPanelPorts !== 'undefined' && _swPanelPorts && typeof _swPanelPorts.forEach === 'function') {
        var _pc = { type: 'permissions-changed', sessionPermissions: sessionPermissions };
        _swPanelPorts.forEach(function(p) { try { p.postMessage(_pc); } catch (e) { /* dead port */ } });
    }
    return n;
}

// "Continue in a new chat" — SW half of the lineage migration (bus
// 'continueChatLineage', and the tombstone lane before its cascade stop).
// Idempotent. Everything up to the first await runs SYNCHRONOUSLY (link,
// sub-agent reparent, grant copy) so a caller that does not await (delete
// lane) already sees the workers moved. Not handled here (page-only state,
// phase 3): activeActions[].chatId (tools/120) and dashboardWidgets[].chatId.
// Parked tool calls / approvals are keyed by the CALLING chat id: a sub's stay
// under the sub's own chat id (unchanged by reparenting — nothing rejected,
// and swGrantChatPermission's resolveRootChatId(sub) now resolves to the head);
// the old chat's own parked calls belong to its own run and are left alone.
// opts.skipLink: the delete lane re-runs the migration (old, resolved head)
// — the link step is skipped there so a non-adjacent head's
// _chatLineagePrev entry (C ← B) is not overwritten with (C ← A).
async function _swContinueChatLineage(fromChatId, toChatId, opts) {
    var from = fromChatId ? String(fromChatId) : null;
    var to = toChatId ? String(toChatId) : null;
    var out = { ok: false, from: from, to: to, linked: false, reparented: [], rerooted: [], handlesMoved: 0,
        pendingWakeMoved: false, filesMoved: 0, filesSkipped: [], splitView: 'none', grants: 0,
        parked: { subs: 0, oldChat: 0, rerouted: 0 }, injection: 'none', actions: 'page', errors: [] };
    if (!from || !to || from === to) { out.errors.push('invalid from/to'); return out; }
    // Worker chats are never continued (page gate: ui/170
    // continueChatBlockReason). reparentChat does not retarget rec.chat_id,
    // grants are keyed by the root and the workspace ownership transfer would
    // orphan the sub's files — refuse here too, before any link/state moves.
    try {
        var fc = (typeof chats !== 'undefined' && chats) ? chats[from] : null;
        var isSub = !!(fc && (fc.isSubAgent || fc.parentChatId));
        if (!isSub && typeof SubAgents !== 'undefined' && SubAgents && typeof SubAgents.getByChatId === 'function') isSub = !!SubAgents.getByChatId(from);
        if (isSub) { out.errors.push('sub-agent chat cannot be continued'); return out; }
    } catch (e) { /* best-effort gate; page already refuses */ }
    // stamp: the SW skeleton gets continuedTo/continuedFrom itself — the
    // page's 'update-chat' push is dropped while the old chat is still in
    // runningChatIds/_runCleanupGuard (summary run just finished), and the
    // delete-lane guard below must still see the link after an SW restart.
    if (!(opts && opts.skipLink)) {
        try { if (typeof registerLineageLink === 'function') out.linked = !!registerLineageLink(from, to, { stamp: true }); }
        catch (e) { out.errors.push('link: ' + ((e && e.message) || e)); }
        // registerLineageLink refuses a fork (from already continued into a
        // different chat, or to already continues another): migrating anyway
        // would split workers/grants/files across two heads.
        // A replay to the CURRENT head (app/045 retryPendingLineageMigrations,
        // A→B→C replayed as A→C) is no fork: the chain already leads there,
        // so the link step is skipped and the migration proceeds.
        if (!out.linked && typeof registerLineageLink === 'function' && !out.errors.length) {
            var _chainHead = null;
            try { _chainHead = (typeof resolveLineageHead === 'function') ? resolveLineageHead(from) : null; } catch (e) { _chainHead = null; }
            if (_chainHead === to) out.linked = 'chain';
            else {
                out.errors.push('link refused: ' + from + ' is already linked to a different chat');
                return out;
            }
        }
    }
    var wakeP = null;
    try {
        if (typeof SubAgents !== 'undefined' && SubAgents && typeof SubAgents.reparentChat === 'function') {
            var rp = SubAgents.reparentChat(from, to) || {};
            out.reparented = rp.reparented || [];
            out.rerooted = rp.rerooted || [];
            out.handlesMoved = rp.handlesMoved || 0;
            wakeP = rp.pendingWake || null;
        }
    } catch (e) { out.errors.push('reparent: ' + ((e && e.message) || e)); }
    try { out.grants = _swCopyLineageGrants(from, to); }
    catch (e) { out.errors.push('grants: ' + ((e && e.message) || e)); }
    // M2: the SW's old skeleton must not keep the background-action identity
    // (the page moved it in copyLineagePageState) — else a SW-side finish or
    // a skeleton rebroadcast double-finishes / re-hides the old chat. null,
    // not delete: the put merge's fill-gap carry would restore it.
    try {
        var _fa = (typeof chats !== 'undefined' && chats) ? chats[from] : null;
        if (_fa && _fa.actionId) {
            var _ta = chats[to];
            ['isBackground', 'actionId', 'skillId', 'actionName', 'sourceChatId'].forEach(function(k) {
                if (_ta && _ta[k] === undefined && _fa[k] !== undefined) _ta[k] = _fa[k];
                _fa[k] = null;
            });
            out.actions = 'moved';
        }
    } catch (e) { out.errors.push('actions: ' + ((e && e.message) || e)); }
    try {
        if (typeof parkedToolCallsByChatId !== 'undefined' && parkedToolCallsByChatId) {
            out.parked.oldChat = (parkedToolCallsByChatId[from] || []).length;
            Object.keys(parkedToolCallsByChatId).forEach(function(cid) {
                var arr = parkedToolCallsByChatId[cid];
                if (!arr || !arr.length || cid === from) return;
                var r = (typeof SubAgents !== 'undefined' && SubAgents && SubAgents.getByChatId) ? SubAgents.getByChatId(cid) : null;
                // Lineage-aware (nit): a root still recorded as an older chat
                // of the chain counts too.
                var _rootHead = r ? r.root_chat_id : null;
                try { if (_rootHead && typeof resolveLineageHead === 'function') _rootHead = resolveLineageHead(_rootHead); } catch (e) {}
                if (r && (r.parent_chat_id === to || r.root_chat_id === to || _rootHead === to)) out.parked.subs += arr.length;
            });
        }
    } catch (e) { /* counts only */ }
    var _injMoved = null;
    try {
        // An un-flushed injection for a chat that is NOT running would never
        // be consumed by the old chat — hand it to the head. A pure sub-agent
        // notice moves even while the old chat is still running: its saved wake
        // moves too, so leaving it would deliver it in both chats. Entries with
        // user text, sendIds or images stay with the live run. When the head
        // already has one, MERGE (text + images) — never clobber, never drop.
        var _injPend = (typeof pendingInjectionsByChatId !== 'undefined') ? pendingInjectionsByChatId[from] : null;
        var _injPure = !!(_injPend && _injPend.text && !_injPend.hasUserText && !(_injPend.sendIds && _injPend.sendIds.length) && !(_injPend.images && _injPend.images.length));
        var _injLive = typeof runningChatIds !== 'undefined' && !!runningChatIds[from];
        if (_injPend && (!_injLive || _injPure)) {
            var _injSrc = pendingInjectionsByChatId[from], _injEx = pendingInjectionsByChatId[to];
            if (!_injEx) { pendingInjectionsByChatId[to] = _injSrc; out.injection = 'moved'; }
            else {
                var _injTxt = [_injEx.text, _injSrc.text].filter(function(s) { return typeof s === 'string' && s; }).join('\n\n');
                var _injImgs = (_injEx.images || []).concat(_injSrc.images || []);
                pendingInjectionsByChatId[to] = Object.assign({}, _injEx, { text: _injTxt, images: _injImgs },
                    (_injEx.hasUserText || _injSrc.hasUserText) ? { hasUserText: true } : {});
                out.injection = 'merged';
            }
            delete pendingInjectionsByChatId[from];
            if (_injLive) _injMoved = _injSrc;
        }
    } catch (e) { out.errors.push('injection: ' + ((e && e.message) || e)); }
    if (wakeP) { try { out.pendingWakeMoved = !!(await wakeP); } catch (e) { out.errors.push('pendingWake: ' + ((e && e.message) || e)); } }
    if (_injMoved && !out.pendingWakeMoved && pendingInjectionsByChatId[to] && typeof persistPendingWake === 'function') {
        try {
            await persistPendingWake(to, _injMoved.text, null, { subNotices: _injMoved.subNotices });
            if (SubAgents.drainPendingWakesForChat) SubAgents.drainPendingWakesForChat(to);
        } catch (e) { out.errors.push('injectionWake: ' + ((e && e.message) || e)); }
    }
    try {
        if (typeof _wsTransferOwnership === 'function') {
            var wsOut = {};
            out.filesMoved = await _wsTransferOwnership(from, to, wsOut, { includeForceTaken: true });
            out.filesSkipped = wsOut.skipped_force_taken || [];
        }
    } catch (e) { out.errors.push('workspace: ' + ((e && e.message) || e)); }
    try { if (typeof rekeySplitViewChat === 'function') out.splitView = await rekeySplitViewChat(from, to); }
    catch (e) { out.errors.push('splitView: ' + ((e && e.message) || e)); }
    out.ok = out.errors.length === 0;
    return out;
}

// SWM-S1: extract the trailing user-input block of an incoming chat snapshot
// that the SW's own copy does NOT have. Used by the run-agent handler's
// flap-recovery path above. Walks the snapshot tail collecting user-input
// rows (user text + screenshot/pdf/file attachment rows — the shapes the
// page's idle send path pushes), then drops any row already present in the
// SW copy's tail under a CONSERVATIVE identity check (exact role + content /
// base64 + name match) — preferring a skipped recovery over a double-inject.
// REG376-1: pendInj (optional) is the chat's un-flushed pendingInjectionsByChatId
// entry — candidates already queued there are 'seen' too, or a second flap
// inside the queue→flush window re-recovered and duplicated them.
// Returns { text, images, count } or null when nothing unseen remains.
function _extractUnseenTrailingUserInput(inChat, swChat, pendInj) {
    var inMsgs = (inChat && inChat.messages) || [];
    var swMsgs = (swChat && swChat.messages) || [];
    // REG-F4: include 'context' — the page's idle send path pushes a
    // role:'context' row AFTER the user row for Smart Document references
    // (app/040-send-message.js); without it the backward walk broke at the
    // context row and recovered NOTHING for a doc-referencing send.
    var TRAIL_ROLES = { user: 1, screenshot: 1, pdf: 1, file: 1, context: 1 };
    var block = [];
    for (var i = inMsgs.length - 1; i >= 0; i--) {
        var m = inMsgs[i];
        if (!m || !TRAIL_ROLES[m.role]) break;
        block.unshift(m);
    }
    if (!block.length) return null;
    // REG-F2 (revised): scan everything the SW added BEYOND the shared
    // prefix, not the entire SW copy. The page mirror is exactly
    // <shared prefix> + <trailing block>, so the prefix occupies SW indexes
    // 0..(inMsgs.length - block.length - 1) and anything the SW appended
    // while the port was down — including the tool-heavy 20+-row tails the
    // original bounded (+20) scan missed — sits at index >= that boundary.
    // Scanning from the boundary keeps REG-F2's guarantee (an already-
    // processed message arbitrarily deep in the SW tail is still found, no
    // double-inject + interrupt of a healthy stream) WITHOUT the full-scan
    // regression: with tailStart 0, a genuinely-new re-send whose text
    // equals ANY older row in the shared history ("yes", "ok", "continue")
    // dedup-matched the OLD occurrence and the recovery was silently
    // dropped.
    var tailStart = Math.max(0, inMsgs.length - block.length);
    function _seenInSwTail(cand) {
        // REG376-1: a cand already sitting in the un-flushed pending injection
        // (a previous flap's recovery the loop hasn't consumed yet) is seen —
        // it lives in NO chat row yet, so the SW-tail scan below cannot find
        // it. Text cands match whole or as a '\n\n'-boundary segment (pendInj
        // text is itself a '\n\n' join — same anchoring as the REG-AUDIT-1 row
        // check); attachment cands match on content/base64 + name.
        if (pendInj) {
            var keyed = cand.role === 'user' && cand.sendId && Array.isArray(pendInj.sendIds) && pendInj.sendIds.length;
            if (keyed && pendInj.sendIds.indexOf(cand.sendId) !== -1) return true;
            if (!keyed && (cand.role === 'user' || cand.role === 'context') &&
                typeof cand.content === 'string' && cand.content &&
                typeof pendInj.text === 'string' && pendInj.text &&
                (pendInj.text === cand.content ||
                 ('\n\n' + pendInj.text + '\n\n').indexOf('\n\n' + cand.content + '\n\n') !== -1)) return true;
            if (cand.role !== 'user' && cand.role !== 'context' && pendInj.images && pendInj.images.length) {
                for (var k = 0; k < pendInj.images.length; k++) {
                    var pImg = pendInj.images[k];
                    if (cand.role === 'file') {
                        if (pImg.fileType === 'file' && pImg.content === cand.content && pImg.name === cand.name) return true;
                    } else if (pImg.base64 && pImg.base64 === cand.base64 && pImg.name === cand.name) return true;
                }
            }
        }
        for (var j = swMsgs.length - 1; j >= tailStart; j--) {
            var s = swMsgs[j];
            if (!s) continue;
            // REG-F4: a recovered context row is re-injected JOINED into a
            // single user row by flushPendingInjection (its content is appended
            // to the injected text), so dedup must also treat a user row
            // CONTAINING the context pointer as 'seen'. The bracketed pointer
            // carries a unique doc_id, so containment cannot false-positive
            // the way generic user text would.
            if (cand.role === 'context' && s.role === 'user' &&
                typeof s.content === 'string' && typeof cand.content === 'string' &&
                cand.content && s.content.indexOf(cand.content) !== -1) return true;
            if (s.role !== cand.role) continue;
            if (cand.role === 'user' && cand.sendId && s.sendId) {
                if (s.sendId === cand.sendId) return true;
                continue;
            }
            if (cand.role === 'user' || cand.role === 'context') {
                if (s.content === cand.content) return true;
                // REG-AUDIT-1: a recovered multi-row block (user text + context
                // rows) is re-injected by flushPendingInjection as ONE user row
                // whose content is texts.join('\n\n'). Exact equality alone
                // misses the original user cand inside that joined SW row
                // ("M2\n\nC" never === "M2") → a second port flap duplicated
                // the user's text. Treat the cand as seen when an SW user row
                // contains it as a '\n\n'-boundary-delimited segment; the
                // boundary anchoring (and multi-paragraph cands matching as a
                // whole) avoids generic substring false positives, and the
                // tailStart-bounded loop preserves #375's bounded-scan
                // guarantee.
                // REG376-2: containment applies ONLY to rows stamped
                // injected:true by flushPendingInjection (the only writer of
                // joined rows). Matching ANY user row dropped a genuinely-new
                // re-send whose text equaled a '\n\n'-paragraph of an earlier
                // organic multi-paragraph message. (Joined rows persisted
                // before the stamp existed lose containment dedup, but that
                // exposure is transient — only flap windows on already-running
                // chats are scanned.)
                if (s.role === 'user' && s.injected === true &&
                    typeof s.content === 'string' && typeof cand.content === 'string' && cand.content &&
                    s.content !== cand.content &&
                    ('\n\n' + s.content + '\n\n').indexOf('\n\n' + cand.content + '\n\n') !== -1) return true;
            } else if (cand.role === 'file') {
                if (s.content === cand.content && s.name === cand.name) return true;
            } else {
                if (s.base64 === cand.base64 && s.name === cand.name) return true;
            }
        }
        return false;
    }
    var texts = [];
    var images = [];
    // REG-F4: unseen context rows ride along inline in block order — their
    // content is already a self-describing bracketed pointer ("[User
    // referenced Smart Document ...]") so joining them into the injected text
    // preserves the doc_id for the model. They never count as recoverable user
    // input on their own: the page always pushes the user row first, so a
    // context-only unseen block means there is nothing genuinely new to
    // recover.
    var hasUserInput = false, sendIds = [];
    block.forEach(function(m) {
        if (_seenInSwTail(m)) return;
        if (m.role === 'user') {
            if (typeof m.content === 'string' && m.content) {
                if (m.sendId && sendIds.indexOf(m.sendId) !== -1) return;
                if (m.sendId) sendIds.push(m.sendId);
                texts.push(m.content);
                hasUserInput = true;
            }
        } else if (m.role === 'context') {
            if (typeof m.content === 'string' && m.content) texts.push(m.content);
        } else if (m.role === 'pdf') {
            images.push({ fileType: 'pdf', base64: m.base64, name: m.name, file_id: m.file_id });
            hasUserInput = true;
        } else if (m.role === 'file') {
            images.push({ fileType: 'file', content: m.content, name: m.name, mimeType: m.mimeType, size: m.size, file_id: m.file_id });
            hasUserInput = true;
        } else {
            images.push({ fileType: 'image', base64: m.base64, name: m.name, width: m.width, height: m.height, file_id: m.file_id });
            hasUserInput = true;
        }
    });
    // REG-F4: context-only (or empty) recovery ⇒ nothing to recover.
    if (!hasUserInput) return null;
    var result = {
        text: texts.length ? texts.join('\n\n') : null,
        images: images.length ? images : null,
        count: texts.length + images.length
    };
    if (sendIds.length) result.sendIds = sendIds;
    return result;
}

// Handle a send-message from a panel.
//
// Two modes:
//   • Running chat — stash the text/images in pendingInjectionsByChatId
//     and fire the interrupt + stream abort. The loop's flushPendingInjection
//     (called from inside its catch/continue paths) pushes the user message
//     into chat.messages on the next iteration. We do NOT push here, or the
//     loop would push a duplicate.
//   • Idle chat — push the user message + attachments now, save to IDB,
//     and start a fresh run.
// ─── SW currentProvider adoption ─────────────────────────────────────
// THE single write path for the SW's global `currentProvider` from panel
// messages (run-agent, send-message, provider-change, panel-hello). The SW
// cannot read the page's localStorage 'appagent_provider', so the panel
// carries the name on every lane that can start/steer a run. Also persists
// the adopted name (IDB settings, SW_PROVIDER_SETTING_KEY) so a panel-less
// checkpoint resume (_swHydrateProviderFallback) can recover the user's
// last selection instead of running on the bundle default.
var SW_PROVIDER_SETTING_KEY = 'swCurrentProvider';
var _swProviderAdopted = false;
function _swAdoptProvider(name) {
    if (!name || typeof name !== 'string') return;
    _swPendingProvider = ''; // the latest selection wins over a pending reload
    // Persist on the FIRST adoption of this SW lifetime even when the name
    // equals the bundle default (030-config.js seeds 'Opus 5.5'): otherwise a
    // user whose selection IS the default would never refresh the stored
    // fallback and a panel-less resume could revive an older selection.
    var _first = !_swProviderAdopted;
    _swProviderAdopted = true;
    if (!_first && name === currentProvider) return;
    currentProvider = name;
    if (typeof setSetting === 'function') {
        try { Promise.resolve(setSetting(SW_PROVIDER_SETTING_KEY, name)).catch(function() {}); }
        catch (e) { /* best-effort */ }
    }
}
// A model added in the panel is not in this worker's list yet, and a running chat's
// next step resolves the global name without reloading it ("Provider ... not found").
// So reload before adopting an unknown name; known names stay synchronous. If the
// name is still unknown after the reload, keep the working model and do not abort.
// An empty list means a cold boot: every run start reloads the list there.
var _swPendingProvider = '';
function _swProviderUnknown(name) {
    return !!name && typeof apiProviders !== 'undefined' && apiProviders.length > 0 && !getProviderById(name);
}
function _swSelectProvider(name, abortChatId) {
    if (!_swProviderUnknown(name)) {
        _swAdoptProvider(name);
        _swAbortForProviderChange(abortChatId, name);
        return;
    }
    if (_swPendingProvider === name && !abortChatId) return; // already reloading for it
    _swPendingProvider = name;
    Promise.resolve(loadApiProviders()).catch(function(e) {
        console.warn('[port-bridge] provider reload failed', e);
    }).then(function() {
        // A newer selection cleared or replaced the pending name: only the abort remains.
        if (_swPendingProvider === name) {
            _swPendingProvider = '';
            if (_swProviderUnknown(name)) {
                console.warn('[port-bridge] provider "' + name + '" not found after reload; keeping "' + currentProvider + '"');
                return;
            }
            _swAdoptProvider(name);
        }
        _swAbortForProviderChange(abortChatId, name);
    });
}
function _swAbortForProviderChange(pcid, name) {
    if (!pcid || !runningChatIds[pcid]) return;
    providerChangedChats[pcid] = name || true;
    if (providerChangeBackoffResolversByChatId[pcid]) {
        try { providerChangeBackoffResolversByChatId[pcid](); } catch (e) {}
        delete providerChangeBackoffResolversByChatId[pcid];
    }
    if (interruptResolversByChatId[pcid]) {
        try { interruptResolversByChatId[pcid](); } catch (e) {}
    }
    if (currentStreamAbortControllers[pcid]) {
        try { currentStreamAbortControllers[pcid].abort(); } catch (e) {}
    }
}
// Resume-gate fallback: only when NO panel has told this SW instance which
// provider to use. Panel-carried values always win (they set _swProviderAdopted).
async function _swHydrateProviderFallback() {
    if (_swProviderAdopted || typeof getSetting !== 'function') return;
    try {
        var stored = await getSetting(SW_PROVIDER_SETTING_KEY, null);
        // A stored RETIRED default name (e.g. 'Opus 5') follows PROVIDER_RENAMES,
        // but only when that old name no longer exists (#950 guard).
        if (stored && typeof stored === 'string' && typeof PROVIDER_RENAMES !== 'undefined'
            && PROVIDER_RENAMES[stored] && typeof getProviderById === 'function'
            && !getProviderById(stored) && getProviderById(PROVIDER_RENAMES[stored])) {
            stored = PROVIDER_RENAMES[stored];
        }
        if (stored && typeof stored === 'string' && !_swProviderAdopted) currentProvider = stored;
    } catch (e) { /* keep the bundle default */ }
}

// Dispatch wrapper for _handlePanelSendMessage. The handler is `async`, so a
// bare `try { _handlePanelSendMessage(msg) } catch` at the call sites could
// never catch anything — every throw (sync or after an await) surfaces as a
// REJECTED promise → unhandled rejection, and the user's message was lost
// silently. Catch the rejection here, log it, and (idle chats only) emit
// runCrashed so the panel's spinner/streaming UI is unstuck — same guard as
// the send-message gate-chain catch.
function _swDispatchPanelSendMessage(msg) {
    var p;
    try { p = _handlePanelSendMessage(msg); }
    catch (e) { console.error('[port-bridge] _handlePanelSendMessage threw', msg && msg.chatId, e); return; }
    if (p && typeof p.catch === 'function') {
        p.catch(function(e) {
            console.error('[port-bridge] _handlePanelSendMessage rejected', msg && msg.chatId, e);
            try {
                if (msg && msg.chatId && typeof AgentEvents !== 'undefined' && AgentEvents.emit
                    && !runningChatIds[msg.chatId]
                    && !(typeof _runCleanupGuard !== 'undefined' && _runCleanupGuard && _runCleanupGuard[msg.chatId])) {
                    AgentEvents.emit('runCrashed', { chatId: msg.chatId });
                }
            } catch (e2) {}
        });
    }
}

// C2-xctx-sw (cold-chat eviction): with CHAT_MESSAGE_EVICTION_ENABLED the SW
// loader / post-save sweep can leave a chat as a message-less SKELETON
// (`_messagesEvicted`, no `messages` array — core/130 evictChatMessagesInPlace).
// The helpers below keep every SW lane skeleton-safe: hydrate before use,
// never treat a skeleton as an empty transcript, never write `messages: []`
// over a stored one (fail closed). With no skeletons they are no-ops.
function _swIsMsgSkeleton(c) {
    return !!c && !Array.isArray(c.messages) && !!c._messagesEvicted;
}

// Restore a skeleton via ensureChatPayloads (up to 2 tries: it is
// single-flight per id, so a retry after a settled miss is a fresh read).
// Resolves true when chats[id] is no longer a skeleton. Never rejects.
function _swHydrateSkeleton(id) {
    var tries = 0;
    function step() {
        if (!_swIsMsgSkeleton(chats[id])) return true;
        if (tries >= 2 || typeof ensureChatPayloads !== 'function') return false;
        tries++;
        return Promise.resolve().then(function() { return ensureChatPayloads(id); })
            .catch(function() {}).then(step);
    }
    if (!_swIsMsgSkeleton(chats[id])) return Promise.resolve(true);
    return Promise.resolve().then(step);
}

// Same liveness guard as the run-agent gate-chain catch: settle a panel
// spinner for a run that never started, never for a live chat.
function _swEmitRunCrashedIfIdle(id) {
    try {
        if (id && typeof AgentEvents !== 'undefined' && AgentEvents.emit
            && !runningChatIds[id]
            && !(typeof _runCleanupGuard !== 'undefined' && _runCleanupGuard && _runCleanupGuard[id])) {
            AgentEvents.emit('runCrashed', { chatId: id });
        }
    } catch (e) {}
}

// A panel snapshot that is itself a skeleton (page-side eviction) must not
// replace a hydrated SW copy wholesale: graft the SW messages array (its
// durability proof travels with it) and drop the skeleton markers.
function _swGraftSkeletonAdopt(prev, inc) {
    if (!prev || !inc || prev === inc) return false;
    if (!_swIsMsgSkeleton(inc) || !Array.isArray(prev.messages)) return false;
    inc.messages = prev.messages;
    delete inc._messagesEvicted;
    delete inc._msgCount;
    delete inc._evictedPayloadRefs;
    if (prev._payloadsEvicted) inc._payloadsEvicted = true;
    if (prev._dirtyWhileEvicted) inc._dirtyWhileEvicted = true;
    return true;
}

// Worker-only rows must survive stale snapshots until a run owns them.
function _swCarryIdleSendRow(prev, incoming, index) {
    var row = prev[index];
    if (!row || !row._swIdleSend || prev === incoming) return;
    var match;
    if (row.file_id) {
        // Text files can have identical content and still be distinct attachments.
        match = incoming.find(function(im) { return im && im.file_id === row.file_id; });
    } else if (typeof row.content === 'string') {
        if (row.sendId) {
            match = incoming.find(function(im) { return im && im.role === row.role && im.sendId === row.sendId; });
        }
        // Legacy copies may lack IDs. Never consume a different keyed submission.
        var ordinal = _swRoleContentCount(prev, row.role, row.content, index + 1);
        if (!match) match = incoming.find(function(im) {
            return im && !im.file_id && im.role === row.role && im.content === row.content && --ordinal === 0 && !im.sendId;
        });
    }
    if (match) {
        match._swIdleSend = true;
        if (row.sendId) match.sendId = row.sendId;
    } else {
        // Match retained history as a subsequence: a shorter snapshot may
        // have dropped older rows. Insert before its first new suffix row.
        var pos = 0;
        for (var p = 0; p < index && pos < incoming.length; p++) {
            var old = prev[p], next = incoming[pos];
            if (old === next) { pos++; continue; }
            if (!old || !next || old.role !== next.role) continue;
            if (old.sendId || next.sendId) {
                if (old.sendId === next.sendId) pos++;
            } else if (old.file_id || next.file_id) {
                if (old.file_id === next.file_id) pos++;
            } else if (old.content === next.content) pos++;
        }
        incoming.splice(pos, 0, row);
    }
}

// 'run-agent' adopt for an idle chat (moved out of the switch): PR383-R4
// injected-row carry-over, FLUX-4C chat-meta overlay, then the adopt.
function _swRunAgentAdopt(msg) {
    try {
        var _swPrev = chats[msg.chatId];
        if (_swPrev && Array.isArray(_swPrev.messages) && Array.isArray(msg.chat.messages)) {
            var _incomingMsgs = msg.chat.messages;
            // PR384-FIX-7: COUNT-BASED dedup. The old matcher treated
            // ONE content match as full presence, so a second
            // byte-identical lifecycle notice (e.g. the same sub
            // crashing twice with the same headline) was silently
            // dropped. Consume each incoming copy at most once so
            // surplus SW copies are carried over instead of collapsed.
            var _consumed = {};
            for (var _ci = 0; _ci < _swPrev.messages.length; _ci++) {
                var _cm = _swPrev.messages[_ci];
                if (_cm && _cm._swIdleSend) {
                    _swCarryIdleSendRow(_swPrev.messages, _incomingMsgs, _ci);
                    continue;
                }
                if (!_cm || _cm.role !== 'user' || !_cm.injected || typeof _cm.content !== 'string') continue;
                var _present = false;
                for (var _cj = 0; _cj < _incomingMsgs.length; _cj++) {
                    if (_consumed[_cj]) continue; // already matched by an earlier SW row
                    var _im = _incomingMsgs[_cj];
                    if (_im && _im.role === 'user' && _im.injected && _im.content === _cm.content) { _consumed[_cj] = true; _present = true; break; }
                }
                if (!_present) _incomingMsgs.push(_cm);
            }
        }
    } catch (e) { console.warn('[port-bridge] injected-row carry-over failed', msg.chatId, e); }
    // Keep the markers through adoption: another stale snapshot can arrive
    // before the asynchronous run-agent startup gates hand rows to the run.
// C2-xctx-sw: a messages-evicted SKELETON snapshot must never replace a
// hydrated SW transcript wholesale — graft the SW array onto it first.
try { _swGraftSkeletonAdopt(chats[msg.chatId], msg.chat); } catch (e) {}
    // PREFIX-STABILITY: keep the SW-stamped row/chat stamps (see
    // _swCarryPrefixStamps) across the wholesale replace below.
    try { _swCarryPrefixStamps(chats[msg.chatId], msg.chat); }
    catch (e) { console.warn('[port-bridge] prefix-stamp adopt carry failed', msg.chatId, e); }
    // FLUX-4C (F3 close): the SW is canonical for the chat-meta
    // lane fields — overlay them from the SW's own pre-adopt
    // copy (boot-hydrated or prior adopt), falling back to lane
    // dispatches buffered for a chat this SW never held
    // (_swChatMetaPendingByChatId). Without this, a panel whose
    // replica carried a stale DEFINED flag (e.g. pinned:false
    // from before another panel's pin) laundered it wholesale
    // into SW memory here; inline snapshots then re-poisoned
    // every panel and the next page save persisted it.
    // Timestamps max-win (any-panel-latest); flags: the SW copy
    // wins whenever it has an opinion. A brand-new chat (no SW
    // copy, no pending dispatches) keeps the panel's values —
    // the page is the creator-writer exactly once.
    try {
        _swOverlayChatMeta(chats[msg.chatId] || _swChatMetaPendingByChatId[msg.chatId], msg.chat);
        delete _swChatMetaPendingByChatId[msg.chatId];
    } catch (e) { console.warn('[port-bridge] chat-meta adopt overlay failed', msg.chatId, e); }
    chats[msg.chatId] = msg.chat;
}

// 'run-agent' SWM-S1 flap recovery for a live chat (moved out of the switch).
function _swRunAgentFlapRecover(msg) {
    try {
        // REG376-1: also dedup against the un-flushed pending
        // injection queue (third arg) — a second flap arriving
        // BEFORE the loop's flushPendingInjection consumed a
        // previous flap's recovery re-extracted the same block
        // (it is absent from the SW chat rows) and the merge
        // below / in _handlePanelSendMessage concatenated a
        // duplicate of the user's text.
        var _unseen = _extractUnseenTrailingUserInput(msg.chat, chats[msg.chatId], pendingInjectionsByChatId[msg.chatId]);
        if (_unseen) {
            console.warn('[port-bridge] run-agent arrived for running chat', msg.chatId,
                '— recovering', _unseen.count, 'unseen trailing user message(s) via mid-run injection');
            if (runningChatIds[msg.chatId]) {
                // Running branch of _handlePanelSendMessage: merge into
                // pendingInjectionsByChatId + interrupt/abort — the loop's
                // flushPendingInjection pushes it next iteration.
                _swDispatchPanelSendMessage({ chatId: msg.chatId, text: _unseen.text, images: _unseen.images, sendIds: _unseen.sendIds });
            } else {
                // _runCleanupGuard window (finish→hook-rerun): the loop is
                // between iterations — queue the injection WITHOUT firing an
                // interrupt (same merge semantics as _handlePanelSendMessage's
                // running branch); the re-run's flushPendingInjection flushes it.
                var _exInj = pendingInjectionsByChatId[msg.chatId];
                if (_exInj) {
                    var _mTxt;
                    if (_exInj.text && _unseen.text) _mTxt = _exInj.text + '\n\n' + _unseen.text;
                    else _mTxt = _exInj.text || _unseen.text || null;
                    var _mImgs;
                    if (_exInj.images && _unseen.images) _mImgs = _exInj.images.concat(_unseen.images);
                    else _mImgs = _exInj.images || _unseen.images || null;
                    // SUB-NOTICE-META: keep subNotices & co.
                    pendingInjectionsByChatId[msg.chatId] = Object.assign({}, _exInj, { text: _mTxt, images: _mImgs }, _unseen.text ? { hasUserText: true } : {});
                } else {
                    pendingInjectionsByChatId[msg.chatId] = Object.assign({ text: _unseen.text, images: _unseen.images }, _unseen.text ? { hasUserText: true } : {});
                }
                if (_unseen.sendIds) pendingInjectionsByChatId[msg.chatId].sendIds = ((_exInj && _exInj.sendIds) || []).concat(_unseen.sendIds);
            }
        }
    } catch (e) { console.error('[port-bridge] flap-recovery injection failed', msg.chatId, e); }
}

// The SW copy is a skeleton: the carry-over needs its messages, so hydrate
// first and adopt after. A run that went live during the read routes to
// flap recovery instead; a chat deleted meanwhile is left alone. On a miss
// the adopt runs without carry-over (pre-eviction behaviour for a bare
// prev). Never rejects.
function _swRunAgentAdoptDeferred(msg) {
    var id = msg.chatId;
    return Promise.resolve().then(function() { return ensureChatPayloads(id); })
        .catch(function() {})
        .then(function() {
            var live = !!runningChatIds[id]
                || !!(typeof _runCleanupGuard !== 'undefined' && _runCleanupGuard && _runCleanupGuard[id]);
            if (live) _swRunAgentFlapRecover(msg);
            else if (!chats[id] || chats[id]._deleted) return;
            else _swRunAgentAdopt(msg);
            return typeof _swWatchRunEnd === 'function' ? _swWatchRunEnd(id) : null;
        })
        .catch(function(e) { console.warn('[port-bridge] deferred run-agent adopt failed', id, e); });
}

// A run that is live when a run-agent post arrives, or starts during the post's
// setup, takes the post's message. Starting another run once it ended sent a
// request ending with its answer (400 "does not support assistant message
// prefill"). Watch how the first run to end from here on ends: `reason` is set
// at once, `ended` resolves with it, stop() removes the listeners.
function _swWatchRunEnd(id) {
    var watch = { reason: null };
    watch.ended = new Promise(function(resolve) {
        function done(reason) {
            watch.stop();
            watch.reason = reason;
            resolve(reason);
        }
        function onFinished(e) {
            if (e.chatId !== id) return;
            // The run owned these rows; no later start may come to clear them.
            _swClearIdleSendMarks(chats[id]);
            done(e.reason);
        }
        function onCrashed(e) { if (e.chatId === id) done('crashed'); }
        watch.stop = function() {
            AgentEvents.off('runFinished', onFinished);
            AgentEvents.off('runCrashed', onCrashed);
        };
        AgentEvents.on('runFinished', onFinished);
        AgentEvents.on('runCrashed', onCrashed);
    });
    return watch;
}

// Gate tail for a watched post. No run since it arrived: start one. Otherwise
// that run answered the message, or saved it for Retry (API error) or resume
// (Stop). Only a crash, or input still queued, needs one more run. That run is
// started as a resume (app/030): it takes the queue before its first request
// and never re-asks a saved answer. It is not watched, so a second crash does
// not restart it.
function _swRunAgentAfterWatch(id, watch) {
    if (!watch.reason && !runningChatIds[id]
        && !(typeof _runCleanupGuard !== 'undefined' && _runCleanupGuard && _runCleanupGuard[id])) {
        watch.stop();
        return _swRunAgentAfterGate(id);
    }
    return watch.ended.then(function(reason) {
        if (runningChatIds[id] || reason === 'paused') return;
        var entry = pendingInjectionsByChatId[id];
        var held = typeof _isHeldHandoffEntry === 'function' && _isHeldHandoffEntry(chats[id], entry);
        if (reason !== 'crashed' && (!entry || held)) return; // HANDOFF-HOLD: a held notice starts no run
        if (typeof markCheckpointResume === 'function') markCheckpointResume(id);
        return _swRunAgentAfterGate(id);
    });
}

// Tail of the run-agent gate chain. A chat that is still a skeleton after
// the gate hydration would start the loop on no transcript: retry once,
// then settle the panel with runCrashed instead of running.
function _swRunAgentAfterGate(id) {
    if (_swIsMsgSkeleton(chats[id])) {
        return _swHydrateSkeleton(id).then(function(ok) { _swRunAgentStart(id, ok); });
    }
    _swRunAgentStart(id, true);
}
function _swRunAgentStart(id, ok) {
    if (runningChatIds[id]) return;
    if (!ok) {
        console.warn('[port-bridge] run-agent skipped: chat ' + id + ' transcript is evicted and could not be restored');
        _swEmitRunCrashedIfIdle(id);
        return;
    }
    // A resumed sub-agent must count against the pool; the claim is undone
    // below if the run did not start.
    var claimed = (typeof SubAgents !== 'undefined' && SubAgents && SubAgents.claimSlotForDirectRun)
        ? SubAgents.claimSlotForDirectRun(id) : null;
    // Not returned into the gate chain (the panel's _pendingRunAgents
    // settles on events, not on this promise) — but the rejection must be
    // handled here: runAgent is async, so a loop crash would otherwise
    // surface as an uncaught promise rejection.
    runAgent(id).catch(function(e) {
        console.error('[port-bridge] runAgent failed', id, e);
    });
    // runAgent sets this synchronously. Only now is the idle snapshot
    // replacement path fenced off by the running flag.
    if (runningChatIds[id]) _swClearIdleSendMarks(chats[id]);
    else if (claimed) SubAgents.releaseSlot(claimed);
}

// Checkpoint resume: a skeleton whose hydration missed must not reach
// runAgent — throw into the caller's existing failure handling instead.
// The mark lets runAgent (app/030) finish a run whose answer is already saved
// instead of asking the model again; set right before each call, consumed there.
function _swResumeRunAgent(id) {
    var mark = function() { if (typeof markCheckpointResume === 'function') markCheckpointResume(id); };
    if (!_swIsMsgSkeleton(typeof chats !== 'undefined' ? chats[id] : null)) {
        mark();
        return runAgent(id);
    }
    return _swHydrateSkeleton(id).then(function(ok) {
        if (!ok) throw new Error('chat ' + id + ' transcript is evicted and could not be restored');
        mark();
        return runAgent(id);
    });
}

// 'pull-chat' reply (moved out of the switch; see the case comments).
function _swPullChatReply(port, id, hydrated) {
    if (chats[id] && chats[id]._deleted) return;
    // C2-xctx-sw: a messages-evicted skeleton is NOT an empty stub — restore
    // its transcript first, then answer from the live (hydrated) copy.
    if (!hydrated && _swIsMsgSkeleton(chats[id]) && typeof ensureChatPayloads === 'function') {
        return Promise.resolve().then(function() { return ensureChatPayloads(id); })
            .catch(function() {})
            .then(function() { return _swPullChatReply(port, id, true); });
    }
    if (chats[id] && chats[id].messages && chats[id].messages.length > 0) {
        // MEMFIX: the SW's copy may be payload-evicted (worker loader
        // strips all chats). The page assigns this snapshot WHOLESALE
        // (app/045), which would clobber a hydrated page copy with an
        // evicted one — rehydrate before replying. ensureChatPayloads
        // never rejects and is a fast no-op for hydrated chats.
        var _pcSend = function() {
            if (!chats[id] || chats[id]._deleted) return;
            // C2-xctx-sw: re-evicted meanwhile — answer via the disk path.
            if (_swIsMsgSkeleton(chats[id])) return _swPullChatReply(port, id, true);
            try {
                port.postMessage({ type: 'chat-snapshot', chatId: id, chat: chats[id] });
            } catch (e) {}
        };
        if (chats[id]._payloadsEvicted && typeof ensureChatPayloads === 'function') {
            return ensureChatPayloads(id).then(_pcSend);
        } else {
            _pcSend();
        }
        return;
    }
    // STUB-HEAL (root cause A): the SW map lacks the chat entirely
    // (MV3 restart before/without a boot row for it, or a sub-agent
    // transcript reclaimed from memory) or only holds an EMPTY stub
    // (e.g. the spawn-time chats[chat_id] seed in core/097, or an
    // empty panel snapshot adopted via FLUX-H2). Previously this lane
    // went silent (map miss) or replied with the empty stub — the
    // panel could NEVER hydrate a transcript that is sitting whole in
    // IDB. Fall back to the disk row and reply with it when it is a
    // real transcript. Rare miss/empty path only — a populated SW
    // copy takes the fast path above with zero extra reads.
    if (typeof loadChatRowFromDB === 'function') {
        return loadChatRowFromDB(id).then(function(row) {
            var live = chats[id];
            if (live && live._deleted) return; // deleted while reading
            // The SW copy gained messages while the read was in
            // flight (a run started / a snapshot was adopted) — the
            // LIVE copy is now the authority, not the disk row.
            if (live && live.messages && live.messages.length > 0) {
                try {
                    port.postMessage({ type: 'chat-snapshot', chatId: id, chat: live });
                } catch (e) {}
                return;
            }
            if (!row || row._deleted || !(row.messages && row.messages.length > 0)) return;
            // v16 rows keep heavy payloads in the chat_payloads store
            // — flag the reply so the page save put-loop skips this
            // copy (identical to disk) and selectChat's
            // ensureChatPayloads gate rehydrates images lazily.
            // C2-xctx-sw: the SW holds a skeleton (hydration missed) — overlay
            // the disk messages onto a COPY of the live row so the reply keeps
            // the SW-canonical chat-level fields (title, lane flags, rev).
            var reply = row;
            if (_swIsMsgSkeleton(live) && typeof _restoreEvictedChatMessages === 'function') {
                reply = Object.assign({}, live);
                if (!_restoreEvictedChatMessages(reply, row)) reply = row;
            }
            reply._payloadsEvicted = true;
            // Reply WITHOUT adopting the row into the SW map: the
            // sub-agent GC / boot loader own SW residency; this lane
            // only exists to feed the asking panel.
            try {
                port.postMessage({ type: 'chat-snapshot', chatId: id, chat: reply });
            } catch (e) {}
        });
    }
}

// F2: true when the send target was deleted (tombstone) or purged from the map.
function _swSendTargetDeleted(chatId) {
    var c = chats[chatId];
    return !c || !!c._deleted;
}

// PAUSE-SEND-LOST: after an await in _handlePanelSendMessage's idle branch,
// re-check liveness. Running → re-dispatch into the running branch (merge into
// pendingInjectionsByChatId + interrupt). Returns true when handled here.
// D4: the bare _runCleanupGuard window is NOT live (same rule as D3): the
// finish already deleted pendingInjectionsByChatId (app/030), so a queued
// injection is only drained if a hook re-runs or the chat is unpaused and
// error-free — the idle path records the rows and calls runAgent instead.
function _swSendRouteIfLive(msg) {
    if (!runningChatIds[msg.chatId]) return false;
    _swDispatchPanelSendMessage(Object.assign({}, msg, { _swLiveReroute: true }));
    return true;
}

// PAUSE-SEND-LOST helpers: count ID-less rows with this role+content in
// arr[0..end), and drop the idle-send marker once a run owns the rows.
function _swRoleContentCount(arr, role, content, end) {
    var n = 0;
    if (!Array.isArray(arr)) return 0;
    for (var i = 0; i < end && i < arr.length; i++) {
        var m = arr[i];
        if (m && !m.file_id && m.role === role && m.content === content) n++;
    }
    return n;
}
function _swClearIdleSendMarks(chat) {
    if (!chat || !Array.isArray(chat.messages)) return;
    for (var i = 0; i < chat.messages.length; i++) {
        if (chat.messages[i] && chat.messages[i]._swIdleSend) delete chat.messages[i]._swIdleSend;
    }
}

async function _handlePanelSendMessage(msg) {
    var chatId = msg.chatId;
    if (!chatId) return;
    // TOMBSTONE: `chats[chatId]` may be the {messages: [], _deleted: true}
    // tombstone parked by the 'update-chat' explicit-delete lane above. It is
    // TRUTHY, so the `if (!chats[chatId])` below leaves it in place and the
    // idle branch pushes the user message straight onto it — giving it
    // messages.length > 0, which re-admits it to `desired`
    // (worker/115-storage.js:116), drops it out of the unbudgeted
    // explicit-delete lane (:155) and RE-PUTS the deleted row at the
    // `await saveChatsToStorage()` below. That save runs BEFORE the runAgent
    // at the tail, so the tombstone guard in app/030-agent-loop.js does not
    // cover this path — it has to be stopped here. A send addressed to a chat
    // the user just deleted (stale panel mirror, or a queued send racing the
    // delete in the same tick) is not a chat the user wants resurrected.
    if (chats[chatId] && chats[chatId]._deleted) {
        console.warn('[port-bridge] send-message dropped: chat ' + chatId + ' is deleted (tombstone)');
        return;
    }
    if (!chats[chatId]) {
        // FLUX-4C review fix A: third path where a panel snapshot (or a bare
        // stub) becomes canonical state. Lane dispatches buffered for a chat
        // this SW never held (_swChatMetaPendingByChatId) are the only
        // canonical meta opinion that exists for it, so overlay them here too
        // and clear the entry — otherwise the snapshot's own stale values
        // become canonical and the buffered edit is applied a second time by a
        // later adopt.
        var _smChat = msg.chat || { id: chatId, messages: [] };
        // Normalize the snapshot BEFORE it becomes canonical: a panel snapshot
        // without a messages array would make the idle-branch push below throw
        // (message lost). Done here, on the not-yet-adopted object, rather than
        // as a chats[chatId].messages poke after adoption (write-site ratchet).
        if (!Array.isArray(_smChat.messages) && !_swIsMsgSkeleton(_smChat)) _smChat.messages = [];
        try {
            _swOverlayChatMeta(_swChatMetaPendingByChatId[chatId], _smChat);
            delete _swChatMetaPendingByChatId[chatId];
        } catch (e) { console.warn('[port-bridge] chat-meta send-message overlay failed', chatId, e); }
        chats[chatId] = _smChat;
    }

    // NOTE: no `await` may appear ABOVE the runningChatIds branch below. The
    // 'send-message' fast path relies on the running branch executing
    // SYNCHRONOUSLY within the port message handler (QUEUE-SYNC-FIX): the
    // interrupt resolver / stream abort must land while the targeted step is
    // still current. The MEMFIX rehydrate (ensureChatPayloads) therefore lives
    // in the idle branch only — the running branch touches in-memory maps.

    // B10: the user sending a message means they intend this chat to run now —
    // clear any stale SW-side pause flag (mirrors the run-agent handler @:172).
    // Without this, sending to a chat the SW still considers paused trips the
    // loop's `while (!isChatPaused)` gate immediately and silently drops the run
    // (runFinished{reason:'paused'}). Covers both the idle restart below and the
    // running-branch case where the loop is about to exit on a stale pause.
    // PAUSE-SEND-LOST (D2): keepPaused = the user paused AFTER this send was
    // created (page stamps it from the pause generation, app/040) — a late
    // delivery must not undo that Pause; the message is still recorded below.
    if (!msg.keepPaused) setChatPausedPersistent(chatId, false); // FLUX-P1 lane facade — also syncs the derived pausedChatIds cache

    // RES-6: a user send into a SUB-AGENT chat is an unsolicited lifecycle
    // event — stamp user_interactions.last_user_message_at on the record and
    // push a lifecycle notice to the parent (the sub may go off-script under
    // user direction). Covers both branches below (live injection AND idle
    // restart). Best-effort: a hook failure must never block the send.
    // _swLiveReroute: a re-dispatch from _swSendRouteIfLive already ran this hook.
    if (!msg._swLiveReroute && chats[chatId] && chats[chatId].isSubAgent
        && typeof SubAgents !== 'undefined' && SubAgents.onUserMessageToSubChat) {
        try { SubAgents.onUserMessageToSubChat(chatId); }
        catch (e) { console.warn('[port-bridge] onUserMessageToSubChat threw', e); }
    }

    if (runningChatIds[chatId]) {
        // SWM-INJ-DROP: concatenate rather than flat-replace. Two rapid sends inside one
        // abort/restart window previously dropped the first message at the model level,
        // because the second assignment clobbered the first un-flushed injection. Merge
        // text (separator between non-empty parts) and concat image arrays, mirroring the
        // page-side merge in app/040-send-message.js:39-51.
        var _existingInj = pendingInjectionsByChatId[chatId];
        if (_existingInj) {
            var _mergedText;
            if (_existingInj.text && msg.text) _mergedText = _existingInj.text + '\n\n' + msg.text;
            else _mergedText = _existingInj.text || msg.text || null;
            var _mergedImages;
            if (_existingInj.images && msg.images) _mergedImages = _existingInj.images.concat(msg.images);
            else _mergedImages = _existingInj.images || msg.images || null;
            // SUB-NOTICE-META: keep the entry's other fields (subNotices, …);
            // hasUserText marks real user text merged into the row.
            pendingInjectionsByChatId[chatId] = Object.assign({}, _existingInj, { text: _mergedText, images: _mergedImages }, msg.text ? { hasUserText: true } : {});
        } else {
            pendingInjectionsByChatId[chatId] = Object.assign({
                text: msg.text || null,
                images: msg.images || null
            }, msg.text ? { hasUserText: true } : {});
        }
        // Keep individual identities even when queued text is concatenated.
        var _ids = msg.sendIds || (msg.sendId ? [msg.sendId] : null);
        if (_ids) pendingInjectionsByChatId[chatId].sendIds = ((_existingInj && _existingInj.sendIds) || []).concat(_ids);
        // D2: paused after the send — queue only. The pause lane aborts the
        // run, and a paused finish preserves the entry for the next run
        // (app/030-agent-loop.js "Preserve injection data when paused").
        if (msg.keepPaused) return;
        // #18 prompt_user continuity: if the chat's LAST prompt_user row is still
        // pending (and its call is tracked), the message IS the answer — settle
        // the prompt and return WITHOUT interrupting (no userInterruptedChats,
        // no resolver, no stream abort). The injection merged above still lands
        // as the next user row after the tool batch (flushPendingInjection), so
        // the transcript keeps the user's words. Pause / provider-change lanes
        // above are unaffected. Falls through to the interrupt otherwise —
        // including when the text is a STOP PHRASE ("stop"/"no"/"cancel"): the
        // helper then settles the prompt as cancelled and returns false so the
        // interrupt lane below still runs.
        // HOOK-MERGE: during an after-response hook run the message is only
        // QUEUED — don't abort the (short) hook call or cancel its answer-card
        // tools; the loop defers the flush and the end-of-run drain delivers
        // it as a separate user turn (app/030-agent-loop.js).
        if (typeof _hookRunDeferInjectionByChat !== 'undefined' && _hookRunDeferInjectionByChat[chatId]) return;
        if (typeof _swAnswerPendingPromptViaChat === 'function' && _swAnswerPendingPromptViaChat(chatId, msg.text)) return;
        userInterruptedChats[chatId] = true;
        // Wake the retry sleep only after hook/prompt answers have opted out.
        if (providerChangeBackoffResolversByChatId[chatId]) {
            try { providerChangeBackoffResolversByChatId[chatId](); } catch (e) {}
            delete providerChangeBackoffResolversByChatId[chatId];
        }
        if (interruptResolversByChatId[chatId]) {
            try { interruptResolversByChatId[chatId](); } catch (e) {}
        }
        if (currentStreamAbortControllers[chatId]) {
            try { currentStreamAbortControllers[chatId].abort(); } catch (e) {}
        }
        return;
    }

    // Idle — push immediately and start the loop.
    // MEMFIX: rehydrate a payload-evicted chat BEFORE pushing the user's
    // message and awaiting saveChatsToStorage — the save put-loop skips
    // evicted chats, so without this the just-typed message would never
    // persist (lost on SW death). Also needed so the run that follows can
    // inline vision blocks. ensureChatPayloads never rejects (try/catch is
    // defensive). Moved here from above the running branch — see NOTE.
    if (typeof ensureChatPayloads === 'function') {
        try { await ensureChatPayloads(chatId); } catch (e) {}
    }
    // F2: the tombstone check at the top ran BEFORE the await above. A delete
    // that landed during the rehydrate (tombstone parked, or the entry purged)
    // must not get the user message appended and re-saved (resurrecting the
    // row) nor start a run — bail cleanly.
    if (_swSendTargetDeleted(chatId)) {
        console.warn('[port-bridge] send-message dropped: chat ' + chatId + ' was deleted during rehydrate');
        return;
    }
    // C2-xctx-sw: the chat may still be a messages-evicted skeleton (the read
    // above missed) — retry once, then bail WITHOUT writing: a `messages: []`
    // stand-in would win the save merge and erase the stored transcript.
    if (_swIsMsgSkeleton(chats[chatId])) {
        var _smHydrated = await _swHydrateSkeleton(chatId);
        if (_swSendTargetDeleted(chatId)) return;
        if (!_smHydrated || !Array.isArray(chats[chatId].messages)) {
            console.warn('[port-bridge] send-message dropped: chat ' + chatId + ' transcript is evicted and could not be restored');
            _swEmitRunCrashedIfIdle(chatId);
            return;
        }
    }
    // PAUSE-SEND-LOST: a run may have gone live during the awaits above (a
    // hook re-run, another panel's run-agent). Pushing a raw row now would
    // race the live loop — route through the running-branch injection lane.
    if (_swSendRouteIfLive(msg)) return;
    var _smChatObj = chats[chatId];
    var _smStart = _smChatObj.messages.length;
    var _smRows = [];
    if (msg.text || (msg.images && msg.images.length)) {
        // D1: _swIdleSend marks the row so a run-agent adopting a stale panel
        // snapshot during the awaits below carries it over (_swRunAgentAdopt).
        // buildAPIMessages rebuilds user rows as {role, content} only.
        if (msg.text) chats[chatId].messages.push({ role: 'user', content: msg.text, sendId: msg.sendId, _swIdleSend: true });
        if (msg.images && msg.images.length) {
            // Mirror flushPendingInjection (app/030-agent-loop.js, shared with
            // the SW bundle) / sendMessage (app/040-send-message.js): a
            // 'document' attachment is a Smart Document REFERENCE (context
            // row with its doc_id, no payload) — previously it fell into the
            // screenshot arm with base64:undefined; and every payload row
            // gets a file_id (generated when the panel did not supply one)
            // registered in the file index so get_file / screenshot_by_id
            // resolve it.
            msg.images.forEach(function(img) {
                if (!img) return;
                if (img.fileType === 'document') {
                    chats[chatId].messages.push({
                        role: 'context',
                        _swIdleSend: true,
                        content: '[User referenced Smart Document "' + (img.name || 'Untitled') + '" (doc_id: ' + img.sdocId + '). Use the document tool with action "read" and this doc_id to access its content.]'
                    });
                    return;
                }
                var _fid = img.file_id || (typeof newFileId === 'function' ? newFileId() : null);
                if (img.fileType === 'pdf') {
                    chats[chatId].messages.push({ role: 'pdf', base64: img.base64, name: img.name, description: 'User attached PDF', timestamp: Date.now(), file_id: _fid, _swIdleSend: true });
                } else if (img.fileType === 'file') {
                    chats[chatId].messages.push({ role: 'file', content: img.content, name: img.name, mimeType: img.mimeType, size: img.size, description: 'User attached file', timestamp: Date.now(), file_id: _fid, _swIdleSend: true });
                } else {
                    chats[chatId].messages.push({ role: 'screenshot', base64: img.base64, name: img.name, description: 'User attached image', timestamp: Date.now(), width: img.width, height: img.height, file_id: _fid, _swIdleSend: true });
                }
                if (_fid && typeof registerFile === 'function') {
                    try { registerFile(_fid, { type: 'chat', chatId: chatId, msgIndex: chats[chatId].messages.length - 1 }); } catch (eRf) {}
                }
            });
        }
        _smRows = _smChatObj.messages.slice(_smStart);
        try { await saveChatsToStorage(); } catch (e) {}
    }

    // MEMFIX-FU (M2): same hydration gate as the run-agent lane above (:463) —
    // this send-message lane also starts the loop, and the chat row may be
    // payload-evicted (the SW loader strips ALL chats — worker/115-storage.js):
    // buildAPIMessages would emit empty image payloads (provider 400) and the
    // loop's saves would be skipped by the evicted-put guard.
    // ensureChatPayloads never rejects by contract; try/catch is defensive.
    if (chats[chatId] && chats[chatId]._payloadsEvicted && typeof ensureChatPayloads === 'function') {
        try { await ensureChatPayloads(chatId); } catch (e) {}
    }
    // F2: same re-check after the save / second rehydrate awaits.
    if (_swSendTargetDeleted(chatId)) return;
    // PAUSE-SEND-LOST: a run went live during the awaits above.
    //  - chat replaced (a run-agent adopt): the carry-over put the rows in
    //    the snapshot that run starts from — nothing more to do.
    //  - same object (hook re-run / wake / resume): a raw row would sit in
    //    history without its own turn — take the rows back out and deliver
    //    the message through the injection lane instead.
    // D3: only a running loop counts as live. In the bare _runCleanupGuard
    // window an injection is never drained when no hook fires (the finish
    // already deleted pendingInjectionsByChatId) — keep the rows and fall
    // through to runAgent; its runningChatIds check (app/030) blocks a
    // parallel run if a hook re-run wins.
    var _smLive = !!runningChatIds[chatId];
    if (_smLive) {
        if (_smRows.length && chats[chatId] !== _smChatObj) { _swClearIdleSendMarks(chats[chatId]); return; }
        var _smArr = _smChatObj.messages;
        // D2: a row after the last pushed row means the live run already
        // consumed the message (built its turn / replied) — re-injecting
        // would deliver it twice and orphan the reply.
        var _smLastIdx = _smRows.length ? _smArr.lastIndexOf(_smRows[_smRows.length - 1]) : -1;
        if (_smLastIdx >= 0 && _smLastIdx < _smArr.length - 1) { _swClearIdleSendMarks(_smChatObj); return; }
        for (var _sr = _smArr.length - 1; _sr >= 0; _sr--) {
            if (_smRows.indexOf(_smArr[_sr]) >= 0) _smArr.splice(_sr, 1);
        }
        _swSendRouteIfLive(msg);
        return;
    }
    // D2: paused after the send — the rows stay recorded and the page gets the chat inline
    // (messagesAppended is in EVENTS_WITH_CHAT_INLINE); no run starts.
    if (msg.keepPaused) {
        try {
            if (typeof AgentEvents !== 'undefined' && AgentEvents.emit) {
                AgentEvents.emit('messagesAppended', { chatId: chatId, reason: 'idle-send-paused' });
            }
        } catch (e) { console.warn('[port-bridge] idle-send messagesAppended failed', chatId, e); }
        // Notification is not acknowledgement: a stale snapshot may already
        // be in flight. Leave protection until run ownership or deletion.
        return;
    }
    // Deliberately not awaited (fire-and-forget run start), but the rejection
    // must be handled — an unhandled async crash here surfaced as a raw
    // uncaught TypeError in the SW console.
    runAgent(chatId).catch(function(e) {
        console.error('[port-bridge] runAgent failed after send', chatId, e);
    });
    // runAgent set runningChatIds synchronously (app/030-agent-loop.js), so a
    // later run-agent takes flap recovery, not the adopt — drop the marker.
    _swClearIdleSendMarks(chats[chatId]);
}

// =============================================================
// Re-entry point for the alarm-driven resume scan in background.js.
// Called when the SW alarm finds running checkpoints AND the SW
// runtime is back up. Idempotent — already-running chats are
// skipped by the runningChatIds guard inside runAgent.
// =============================================================
function resumeRunningCheckpoints(checkpoints) {
    // REG-AUDIT-2: nothing to resume — the scan is decided; settle so the
    // page's hello-grace reconcile doesn't keep extending its grace window.
    if (!checkpoints || !checkpoints.length) { _settleResumeScan(); return; }
    // Three gates, in order:
    //   1. _swBootReady — `chats` and providers are loaded. background.js's
    //      onStartup/heartbeat path calls this function independently of
    //      entry.js's boot, and would otherwise see an empty `chats` global
    //      and crash on `chats[streamingChatId].messages`.
    //   2. _swResumeGate — at least one panel-hello has arrived (or 1.5s
    //      fallback). Required so the agent loop's executeTool wrapper can
    //      see panel-declared in-flight tools and adopt them instead of
    //      redispatching (would cause double execution — typing text twice).
    //   3. Platform.ready + loadApiProviders — same as before.
    (self._swBootReady || Promise.resolve())
        .then(function() { return self._swResumeGate || Promise.resolve(); })
        .then(function() { return Platform.ready; })
        .then(function() { return loadApiProviders(); })
        // Same tier-alias refresh as the run-agent / send-message gates, so
        // spawns inside a resumed run resolve against the user's mapping.
        .then(function() { return (typeof loadTierAliases === 'function') ? loadTierAliases() : null; })
        // No panel told us the current model yet (alarm-driven resume with
        // no panel open — the 1.5s fallback opened _swResumeGate): fall back
        // to the last provider this SW adopted, persisted by _swAdoptProvider.
        .then(function() { return _swHydrateProviderFallback(); })
        // MEMFIX: the SW loader evicts inline base64 payloads from every chat
        // (worker/115-storage.js). Rehydrate each checkpoint's chat BEFORE
        // runAgent so the resumed loop can inline vision blocks and its saves
        // aren't skipped by the evicted-put guard. ensureChatPayloads never
        // rejects, so this can't fail the gate chain.
        .then(function() {
            if (typeof ensureChatPayloads !== 'function') return;
            return Promise.all(checkpoints.map(function(cp) {
                return ensureChatPayloads(cp.chatId);
            }));
        })
        .then(function() {
            // #6a (Phase 4): chat ids that reach runAgent in THIS scan — the
            // stranded-placeholder sweep below must not touch them (runAgent
            // runs in a promise chain, so runningChatIds is not set yet).
            var _p4ResumedIds = {};
            checkpoints.forEach(function(cp) {
                // Do NOT repopulate parkedToolCallsByChatId here. The persisted
                // entries' resolve/reject are gone (the original agent loop died
                // with the SW). If we restored them with no-op stubs, the next
                // panel connect would dispatchUIToolToPort and execute the parked
                // tool a second time — meanwhile injectInterruptedToolResults has
                // already filled the orphan tool_use with a placeholder result, so
                // the model on resume will either accept the placeholder or issue
                // a fresh tool_use (which the panel would also execute). Either
                // way the replayed call's result is discarded. Cleaner to skip.
                // ZR-1: SUB-AGENT chats resume only when the registry still
                // says 'running' — loadAllSubAgents (awaited by 190-entry's
                // boot Promise.all BEFORE this scan runs) keeps checkpoint-
                // resumable subs 'running' and claims their pool slot, and
                // orphan-errors the rest. Resuming a terminal/missing record
                // would restart the loop as a ZOMBIE: tokens burned outside
                // the pool cap, report_to_parent rejected against an already-
                // settled record + handle. Reap the stale checkpoint so the
                // alarm-driven path (background.js → this function) can't
                // revive it later either.
                // TOMBSTONE: a `_deleted` entry is the user's delete command
                // parked in the map (see the 'update-chat' explicit-delete
                // lane above), NOT a live chat row. Left truthy it defeats
                // BOTH missing-chat reapers below (:1206 sub / :1233
                // CKPT-POISON), so a crashed run — whose checkpoint stays
                // {status:'running'} because 110-agent-checkpoint.js has no
                // runCrashed handler while app/030-agent-loop.js:1605 clears
                // runningChatIds — would reach runAgent() and start an
                // empty-transcript run on a deleted chat, re-putting the row.
                // Treat it as missing.
                var _chatRowRaw = (typeof chats !== 'undefined') ? chats[cp.chatId] : null;
                var _chatRow = (_chatRowRaw && _chatRowRaw._deleted === true) ? null : _chatRowRaw;
                var _looksSub = ((cp.chatId || '').indexOf('chat_sub_') === 0)
                    || !!(_chatRow && _chatRow.isSubAgent);
                if (_looksSub) {
                    var _subRec = (typeof SubAgents !== 'undefined' && SubAgents.getByChatId)
                        ? SubAgents.getByChatId(cp.chatId) : null;
                    if (!_subRec) {
                        // ZR1 follow-up: a missing record means EITHER the
                        // record was GC'd (stale checkpoint — reap) OR the
                        // registry never hydrated this boot (loadAll failed;
                        // 097 swallows the drain error and isLoaded() stays
                        // false). Reaping on a failed hydration irreversibly
                        // loses a resumable sub — skip (no resume, no reap)
                        // and let the alarm-driven path retry after a
                        // successful hydration.
                        if (typeof SubAgents !== 'undefined' && SubAgents.isLoaded && SubAgents.isLoaded()) {
                            try { deleteAgentCheckpoint(cp.chatId); } catch (e) {}
                        }
                        return;
                    }
                    if (_subRec.state !== 'running') {
                        // Record already terminal/sleeping — stale checkpoint,
                        // never restart. (The record EXISTS and is
                        // authoritative, so the reap is correct regardless of
                        // hydration state.)
                        try { deleteAgentCheckpoint(cp.chatId); } catch (e) {}
                        return;
                    }
                    if (!_chatRow) {
                        // Running record but the chat transcript vanished from
                        // the chats store (runAgent would crash; the boot
                        // decision in 097 deliberately skipped this check — it
                        // races loadChatsFromStorage there, but here the boot
                        // Promise.all has settled so absence is real). Settle
                        // everything (record + rehydrated pending handle +
                        // pool slot + parent notice) via markOrphaned.
                        try {
                            if (SubAgents.markOrphaned) SubAgents.markOrphaned(_subRec.agent_id);
                        } catch (e) {}
                        try { deleteAgentCheckpoint(cp.chatId); } catch (e) {}
                        return;
                    }
                }
                // CKPT-POISON reaper: a NON-sub checkpoint whose chat row is
                // gone. The sub branch above already handles its own missing-
                // chat case (markOrphaned + reap); this one previously fell
                // straight through to runAgent, which crashed on the missing
                // chat — and because the crash's runStarted emit re-wrote the
                // 'running' checkpoint, the record resurrected itself on every
                // 30s heartbeat tick forever. Reap it — but ONLY when the
                // chats store actually hydrated this boot (_chatsHydrated,
                // worker/115-storage.js). On a failed hydration absence is
                // not evidence: skip (no resume, no reap) and let a later
                // tick retry after a successful load, mirroring the ZR1
                // follow-up rule the sub branch uses.
                if (!_chatRow && !_looksSub) {
                    if (typeof _chatsHydrated !== 'undefined' && _chatsHydrated) {
                        console.warn('[port-bridge] reaping checkpoint for missing chat', cp.chatId);
                        try { deleteAgentCheckpoint(cp.chatId); } catch (e) {}
                    }
                    return;
                }
                if (!runningChatIds[cp.chatId]) {
                    // RESUME-BUDGET (runaway-spawn incident, fix 2a): cap
                    // unattended auto-resumes of the SAME checkpoint. Counted
                    // ONLY here — when we actually attempt a resume of an idle
                    // chat (an already-running chat skips this block, so a
                    // healthy long run ticking past every 30s never burns
                    // budget). The counter is persisted on the agent_runs row
                    // (carried across snapshot rewrites by writeAgentCheckpoint,
                    // worker/110-agent-checkpoint.js) so it survives SW death
                    // AND extension reloads; assistantMessage (real progress)
                    // resets it. On exhaustion the checkpoint is marked
                    // 'errored' — the scan only picks 'running'/'parked', so
                    // the zombie stays down; a user send still starts fresh.
                    var _resumeN = (cp.resume_count || 0) + 1;
                    if (_resumeN > CKPT_MAX_RESUMES) {
                        console.error('[port-bridge] checkpoint for ' + cp.chatId
                            + ' exhausted its resume budget (' + (_resumeN - 1) + '/' + CKPT_MAX_RESUMES
                            + ' resumes without progress) — marking errored, not resuming');
                        delete _ckptResumeCounts[cp.chatId];
                        try {
                            writeAgentCheckpoint(cp.chatId, {
                                chatId: cp.chatId, status: 'errored', turn: cp.turn,
                                callNumber: cp.callNumber, resume_count: _resumeN - 1,
                                lastError: 'resume budget exhausted (' + CKPT_MAX_RESUMES + ' auto-resumes without progress)',
                                parkedToolCalls: []
                            });
                        } catch (eBudget) {}
                        return;
                    }
                    _ckptResumeCounts[cp.chatId] = _resumeN;
                    _p4ResumedIds[cp.chatId] = true;
                    if (_looksSub && _subRec) {
                        // ZR1-R1: the boot decision in 097 already claimed this
                        // sub's pool slot; a runAgent failure here (sync throw OR
                        // async rejection before the loop's runFinished/runCrashed
                        // events exist) would otherwise leave the record fake-
                        // 'running' with a claimed slot + pending handle forever
                        // (no sweeper covers 'running'). Same wrapper pattern as
                        // _drainPool: settle record/slot/handle via markOrphaned,
                        // then reap the checkpoint ONLY if the record went
                        // terminal (see the conditional reap in the catch — a
                        // transient crash keeps the sub alive via the retry latch).
                        // MEMFIX-FU (M2): checkpoint resume starts the loop on a
                        // chat the SW loader just re-read in evicted form —
                        // hydrate first or the resumed transcript's image rows
                        // 400 the first LLM call ("Only HTTPS URLs are supported").
                        Promise.resolve()
                            .then(function() {
                                var _cpChat = (typeof chats !== 'undefined') ? chats[cp.chatId] : null;
                                if (_cpChat && _cpChat._payloadsEvicted && typeof ensureChatPayloads === 'function') {
                                    return ensureChatPayloads(cp.chatId).catch(function(e) {
                                        console.warn('[port-bridge] resume hydration failed for', cp.chatId, e);
                                    });
                                }
                                return null;
                            })
                            .then(function() { return _swResumeRunAgent(cp.chatId); })
                            .catch(function(err) {
                                console.error('[port-bridge] resume runAgent failed for sub chat', cp.chatId, err);
                                try {
                                    if (typeof SubAgents !== 'undefined' && SubAgents.markOrphaned) {
                                        SubAgents.markOrphaned(_subRec.agent_id, 'resume failed: ' + (err && err.message || err));
                                    }
                                } catch (e2) {}
                                // ZR1-R1 (follow-up): markOrphaned routes a
                                // TRANSIENT-class failure with an unused retry
                                // latch into _queueTransientRetry — the sub is
                                // still ALIVE (state stays 'running', re-queued
                                // or in the ~8s throttle back-off) and its next
                                // runStarted re-writes the checkpoint. Reaping
                                // unconditionally here left the live retry with
                                // no durable checkpoint until then — an SW death
                                // in that window orphaned a sub that should have
                                // resumed. Only reap when the record actually
                                // went terminal (or is gone): a still-'running'
                                // record means the retry owns the checkpoint.
                                try {
                                    var _postRec = (typeof SubAgents !== 'undefined' && SubAgents.getByChatId)
                                        ? SubAgents.getByChatId(cp.chatId) : null;
                                    if (!_postRec || _postRec.state !== 'running') {
                                        try { deleteAgentCheckpoint(cp.chatId); } catch (e2) {}
                                    }
                                } catch (e2) {}
                            });
                    } else {
                        // Promise chain (not bare try/catch): runAgent is async,
                        // so a rejection here was an UNCAUGHT promise rejection —
                        // the sync catch never fired. With the loop's entry guard
                        // this now logs one descriptive line instead of spamming
                        // a raw TypeError on every heartbeat tick.
                        // MEMFIX-FU (M2): same resume-hydration gate as the sub
                        // branch above — evicted image rows 400 the first call.
                        Promise.resolve()
                            .then(function() {
                                var _cpChat2 = (typeof chats !== 'undefined') ? chats[cp.chatId] : null;
                                if (_cpChat2 && _cpChat2._payloadsEvicted && typeof ensureChatPayloads === 'function') {
                                    return ensureChatPayloads(cp.chatId).catch(function(e) {
                                        console.warn('[port-bridge] resume hydration failed for', cp.chatId, e);
                                    });
                                }
                                return null;
                            })
                            .then(function() { return _swResumeRunAgent(cp.chatId); })
                            .catch(function(e) { console.error('[port-bridge] resume runAgent failed', cp.chatId, e); });
                    }
                }
            });
            // #6a (Phase 4, flag P4_BOOT_PLACEHOLDER_SWEEP): rewrite stranded
            // `_placeholder` tool rows in every chat that was NOT resumed above
            // (app/030-agent-loop.js sweepStrandedPlaceholders — honest
            // runtime_restarted failure, never re-executed). Strictly AFTER the
            // resume forEach and only once the SW chats map is hydrated.
            try {
                if (typeof getP4Flag === 'function' && getP4Flag('P4_BOOT_PLACEHOLDER_SWEEP')
                    && typeof sweepStrandedPlaceholders === 'function'
                    && typeof _chatsHydrated !== 'undefined' && _chatsHydrated) {
                    sweepStrandedPlaceholders(_p4ResumedIds);
                }
            } catch (eSweep) { console.warn('[port-bridge] stranded-placeholder sweep failed', eSweep); }
            // REG-AUDIT-2: every checkpoint has been re-armed (runAgent fires
            // runStarted synchronously enough for the page's grace re-check) —
            // the resume scan is settled.
            _settleResumeScan();
        })
        .catch(function(e) {
            // REG-AUDIT-2: a gate failure must still settle, or the page would
            // burn its extended grace window for nothing.
            console.error('[port-bridge] resume gate chain failed', e);
            // ZR1-R1: nothing was resumed, but the boot decision in 097 already
            // claimed pool slots for checkpoint-resumable subs. Without runAgent
            // those records stay fake-'running' (claimed slot, pending handle)
            // for the whole SW session and block the 2-slot pool. Orphan them so
            // record + slot + handle + parent card all settle — shared registry-
            // side sweep (also used by 190-entry's outer boot .catch).
            _orphanUnresumedSubs('resume aborted: boot gate chain failed: ' + (e && e.message || e));
            _settleResumeScan();
        });
}
self.resumeRunningCheckpoints = resumeRunningCheckpoints;
