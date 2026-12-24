// =============================================================
// AppAgent offscreen runtime — tool routing.
//
// Loaded AFTER the shared bundle so `executeTool` (from
// tools/020-tool-execution.js) and `isHeadlessTool` (from
// core/080-tools.js) are defined.
//
// What this module does:
//
//   1. Wraps the global `executeTool` so the dispatcher decides at
//      call time whether to run the tool locally (headless) or
//      route it to a connected panel (UI-required).
//
//   2. Provides worker-side stubs for the approval-prompt functions
//      that the shared dispatcher references (originally in
//      src/js/ui/160-notifications.js, page-only). Offscreen routes
//      the prompt to a panel; if no panel is connected, the prompt
//      is parked alongside the tool call.
//
//   3. Implements parking: a UI tool that cannot be run right now
//      because no panel is connected gets persisted to IDB and the
//      promise stays unresolved. When a panel connects, parked
//      tools replay in order. Max lifetime: bounded (see
//      PARKED_TOOL_MAX_LIFETIME_MS) — not 24h.
//
// The page bundle never loads this file (it lives in src/js/worker/
// which is excluded from the page tier list). Panels run UI tools
// directly via the unwrapped executeTool.
// =============================================================

// PARK-LIFETIME (empty-chat-list root fix): a UI tool call parked with no panel
// used to live for 24h. That kept the SW warm (heartbeat) for a full day
// holding an IDB connection that an abrupt kill / OS sleep could abandon and
// wedge (the empty-chat-list bug), and let a run hang for a day. Bounded to a
// short max lifetime: on expiry we checkpoint the errored state, fail the call
// so the run surfaces an error instead of hanging, then release the SW DB
// connection. A genuine panel reconnect within the window still replays
// normally.
var PARKED_TOOL_MAX_LIFETIME_MS = 12 * 60 * 1000; // 12 min
var PARKED_TOOL_TTL_MS = PARKED_TOOL_MAX_LIFETIME_MS; // back-compat alias

// Pending tool-call requests sent over port to a panel executor.
// Key: toolCallId → { resolve, reject, startedAt, executorPortId }
var _pendingUIToolCalls = {};

// SW-restart reconciliation. When a panel reconnects after the SW
// died mid-tool, it sends panel-hello with the toolCallIds it's still
// executing. The SW marks those as ADOPTED — the executeTool wrapper
// must NOT redispatch them (would cause double execution). Instead it
// just registers resolvers and waits for the panel's exec-tool-result.
// If the result arrives before executeTool has wired up its resolvers
// (panel finished the tool right as it reconnected), it lands in the
// buffer below and is consumed when executeTool eventually runs.
var _panelAdoptedTools = {};  // toolCallId -> { chatId, name }
var _adoptedResults = {};      // toolCallId -> { result, error }

// B2: the adopted-reconcile maps above are seeded on panel-hello (SW-restart) and
// consumed by the executeTool adoption arm. If the resumed loop never re-dispatches
// that toolCallId (injectInterruptedToolResults back-fills a placeholder instead),
// the entry would leak until SW teardown. Evict after a TTL so the maps stay bounded.
// 60s matches the page's completed-tool-results window — the only interval in which
// adoption is relevant.
var ADOPTED_RESULT_TTL_MS = 60 * 1000;
// B1: backstop for a re-parked (already-dispatched) tool whose result never arrives
// after a panel reconnect — reject rather than hang the loop forever. Generous so a
// legitimately still-running tool finishing post-reconnect settles first.
var REDISPATCH_RECONCILE_TTL_MS = 30 * 1000;
var _adoptedEvictTimers = {};
function scheduleAdoptedEviction(toolCallId) {
    // SWM3-N1(a): re-stamping on every panel-hello must EXTEND the TTL, not stack
    // timers — an OLD timer firing later would clobber a freshly re-stamped live
    // marker (downgrading a still-running tool to a tombstone). Clear any pending
    // timer for this id first so a tool that keeps re-declaring inflight never
    // expires, and so exactly one eviction is ever in flight per id.
    if (_adoptedEvictTimers[toolCallId]) clearTimeout(_adoptedEvictTimers[toolCallId]);
    _adoptedEvictTimers[toolCallId] = setTimeout(function() {
        delete _adoptedEvictTimers[toolCallId];
        var m = _panelAdoptedTools[toolCallId];
        // SWM3-T3 fix: the buffered-result drop is deferred to AFTER the live-port
        // re-arm guard below. Dropping it here (top of TTL) stripped the buffer on
        // every re-arm of a STILL-LIVE marker, so a tool that finished post-reconnect
        // lost its buffered result. Its only consumer is the executeTool adoption arm;
        // for the !m / pending-entry / dead-port tombstone paths we still drop it here
        // (identical behavior) — only the live-port re-arm path now retains it.
        if (!m) { delete _adoptedResults[toolCallId]; return; }
        // Orphaned re-stamp: executeTool ALREADY ran for this id (a pending entry
        // exists, which owns reconciliation). The marker is stray — delete it (the
        // original always deleted; keeping it would leak). No tombstone needed.
        if (_pendingUIToolCalls[toolCallId]) { delete _adoptedResults[toolCallId]; delete _panelAdoptedTools[toolCallId]; return; }
        // SWM3-T3: don't downgrade a marker whose adopting panel is STILL connected.
        // The first-level TTL bounds a marker the resumed loop never consumed, but a
        // live adopting port means the tool may still be executing (or about to be
        // adopted) — downgrading to a port-less tombstone here strips the live port, so
        // a later panel disconnect's _unregisterPanel scan (filters on entry.port)
        // can't match it and the awaited promise hangs. Re-arm the TTL and bail; the
        // pending-entry check above already handled the loop-already-ran case.
        if (m.port && typeof _swPanelPorts !== 'undefined' && _swPanelPorts.has(m.port)) {
            // F3: bound the live-port re-arm with an ABSOLUTE deadline. Without it, a
            // never-consumed live marker + buffer re-arms forever while the adopting
            // panel stays connected, leaking for the entire connection lifetime. Stamp
            // the first time eviction was scheduled for this marker; while we're within
            // a generous cap (10x the TTL) keep re-arming (a genuinely slow tool still
            // settles), but once the cap is exceeded STOP re-arming and fall through to
            // the dead-port terminal cleanup path below so the buffer + marker are
            // reclaimed instead of leaking.
            if (!m.firstScheduledAt) m.firstScheduledAt = Date.now();
            if ((Date.now() - m.firstScheduledAt) <= (10 * ADOPTED_RESULT_TTL_MS)) {
                scheduleAdoptedEviction(toolCallId);
                return;
            }
            // Past the absolute deadline — fall through to the dead-port terminal path.
        }
        // Dead-port terminal path: drop the buffered result (identical to the original
        // top-of-TTL delete; deferred here only so the live-port re-arm above keeps it).
        delete _adoptedResults[toolCallId];
        // SWM3-N1(b): the loop has NOT reached executeTool(toolCallId) yet. Do NOT
        // fully delete the marker — a late executeTool would then find nothing and
        // BLIND RE-DISPATCH a tool the panel already ran (double side effect).
        // Downgrade to a port-less tombstone so the adoption arm reconciles instead
        // (registers a waiting pending entry, never re-dispatches).
        _panelAdoptedTools[toolCallId] = { dispatched: true, chatId: m.chatId };
        // Bound growth: if the loop never reaches executeTool(toolCallId) to consume
        // the tombstone, drop it after a second TTL (unless a pending entry adopted
        // it in the meantime).
        _adoptedEvictTimers[toolCallId] = setTimeout(function() {
            delete _adoptedEvictTimers[toolCallId];
            var t = _panelAdoptedTools[toolCallId];
            if (t && t.dispatched && !t.port && !_pendingUIToolCalls[toolCallId]) delete _panelAdoptedTools[toolCallId];
            if (!_pendingUIToolCalls[toolCallId]) delete _adoptedResults[toolCallId]; // SWM3-L1: don't orphan a late-written buffer
        }, ADOPTED_RESULT_TTL_MS);
    }, ADOPTED_RESULT_TTL_MS);
}

// SWM3-N3: arm the 30s redispatch backstop for an already-dispatched/adopted tool
// whose live panel is gone (a port-less tombstone, or a _unregisterPanel re-park).
// Stores the timer id ON the pending entry so a later panel-hello that re-declares
// the id still-inflight can CANCEL it — otherwise the backstop kills a tool the
// panel is legitimately still executing (slow iframe wait_for / take_screenshot).
// prompt_user is exempt ENTIRELY: it can wait on the user far longer than 30s and a
// reconnecting panel keeps re-declaring it inflight.
function armRedispatchBackstop(toolCallId, name) {
    if (name === 'prompt_user') return;
    var pe = _pendingUIToolCalls[toolCallId];
    if (!pe) return;
    // Clear any prior backstop on this entry before overwriting so a stale timer
    // can't survive and later fire against a re-armed entry.
    if (pe._backstopTimer) clearTimeout(pe._backstopTimer);
    var _bt = setTimeout(function() {
        var p = _pendingUIToolCalls[toolCallId];
        // Identity guard: only fire if THIS timer is still the entry's active
        // backstop. A settle (resolvePendingUIToolCall) or a re-arm that replaced/
        // cleared the timer leaves _bt orphaned — it must NOT reject the (possibly
        // freshly re-registered) entry it no longer owns.
        if (p && p._backstopTimer === _bt) {
            delete _pendingUIToolCalls[toolCallId];
            try { p.reject(new Error('panel closed mid-tool; result unrecoverable — not re-executed to avoid duplicate side effects')); } catch (e) {}
        }
    }, REDISPATCH_RECONCILE_TTL_MS);
    pe._backstopTimer = _bt;
}

// SWM3-N3: a reconnecting panel re-declared this tool still-inflight, so it's alive
// and executing — cancel any pending backstop so it doesn't kill a legitimately-slow
// tool. (The caller also refreshes the pending entry's port for clean-reject on the
// new panel's disconnect.)
function clearRedispatchBackstop(toolCallId) {
    var pe = _pendingUIToolCalls[toolCallId];
    if (pe && pe._backstopTimer) {
        clearTimeout(pe._backstopTimer);
        pe._backstopTimer = null;
    }
}

// Resolve when the SW has heard from at least one panel (so the resume
// path can see _panelAdoptedTools) or after a 1.5s fallback (no panel
// is open — proceed with redispatch).
var _swResumeGateResolve = null;
self._swResumeGate = new Promise(function(resolve) { _swResumeGateResolve = resolve; });
self._swOpenResumeGate = function() {
    if (_swResumeGateResolve) {
        var r = _swResumeGateResolve;
        _swResumeGateResolve = null;
        r();
    }
};
setTimeout(self._swOpenResumeGate, 1500);

// Called by 130-port-bridge.js on panel-hello.
self._swAdoptPanelInflight = function(payload, port) {
    payload = payload || {};
    var inflight = payload.inflightToolCalls;
    var completed = payload.completedToolResults;
    if (inflight && inflight.length) {
        inflight.forEach(function(it) {
            if (it && it.toolCallId) {
                // SWM3-N3: if the loop ALREADY reached executeTool(id) and is awaiting
                // (a pending entry exists), the marker below won't be re-consumed —
                // instead the panel re-declaring this tool still-inflight proves it's
                // alive and executing, so refresh the pending entry's port (for
                // clean-reject on the NEW panel's disconnect) and CANCEL any pending
                // redispatch backstop, which would otherwise kill a legitimately-slow
                // tool (prompt_user on the user, iframe wait_for / take_screenshot).
                var _pe = _pendingUIToolCalls[it.toolCallId];
                if (_pe) {
                    _pe.port = port;
                    clearRedispatchBackstop(it.toolCallId);
                }
                // SWM3F-1: carry the adopting panel's port so the executeTool
                // adoption arm can stamp it onto the pending entry. Otherwise
                // _unregisterPanel's disconnect scan (filters on entry.port)
                // skips the adopted entry and the awaited promise hangs forever.
                // SWM3-N1(a): re-stamping on every hello (with a fresh eviction)
                // keeps a still-running tool's marker alive across reconnects.
                _panelAdoptedTools[it.toolCallId] = { chatId: it.chatId, name: it.name, port: port };
                scheduleAdoptedEviction(it.toolCallId); // B2: bound the map if never adopted
            }
        });
    }
    if (completed && completed.length) {
        // Tools the panel finished but whose results may not have been
        // persisted by the previous SW (it could have died between
        // receiving exec-tool-result and saving). Pre-seed both the
        // adoption marker AND the buffered result so the agent loop's
        // executeTool wrapper short-circuits without re-dispatching.
        //
        // BUG FIX (live-SW reconnect): if THIS SW (no restart, just a
        // transient port disconnect on the panel side) is still holding
        // a `_pendingUIToolCalls[toolCallId]` entry from the original
        // dispatch, the result coming back via panel-hello needs to
        // resolve that promise. Without this, the agent loop's await on
        // executeTool hangs forever — the result sits in _adoptedResults
        // but nothing ever consumes it (executeTool already returned the
        // promise to the loop and would only consult _adoptedResults on
        // a fresh dispatch). Symptom matches the user-reported "tool
        // output appears 2 seconds late after a worker-restart-looking
        // status" — the result IS there, it just never settled the
        // existing promise. resolvePendingUIToolCall is the same path
        // exec-tool-result takes, so the dispatch already-pending arm
        // and the panel-hello arm now end up in the same state.
        completed.forEach(function(c) {
            if (!c || !c.toolCallId) return;
            if (_pendingUIToolCalls[c.toolCallId]) {
                // Live promise exists — settle it. Do NOT also stash in
                // _adoptedResults OR _panelAdoptedTools; the executeTool
                // wrapper has already returned (resolve/reject below is
                // consumed by the awaiter), so a buffered entry would just
                // leak. The only consumer of _panelAdoptedTools is the
                // SW-restart reconcile arm — which a live-pending case
                // never reaches.
                resolvePendingUIToolCall(c.toolCallId, c.result, c.error || null);
            } else {
                // No live awaiter — this is the SW-restart case. Buffer so
                // the agent loop's re-dispatch finds the result via the
                // adoption short-circuit in the executeTool wrapper.
                // Stamp the adopting port so scheduleAdoptedEviction's live-panel
                // re-arm protects this buffered result while the panel stays connected
                // (matches the inflight arm above). Without it the marker is port-less
                // and the 60s eviction drops a still-valid completed result. (bug #2)
                _panelAdoptedTools[c.toolCallId] = { chatId: c.chatId, name: c.name, port: port };
                _adoptedResults[c.toolCallId] = { result: c.result, error: c.error || null };
                scheduleAdoptedEviction(c.toolCallId); // B2: bound the map if never adopted
            }
        });
    }
    self._swOpenResumeGate();
};

// =============================================================
// Park a UI tool call when no executor is available. Stores the
// pending promise resolvers in parkedToolCallsByChatId AND emits
// a `toolParked` event so the panel (when it eventually connects)
// can show the placeholder message. The checkpoint module also
// hooks `toolParked` to persist to IDB.
// =============================================================
function parkUIToolCall(chatId, toolCallId, name, input, resolve, reject, sandboxCtx, alreadyDispatched) {
    if (!parkedToolCallsByChatId[chatId]) parkedToolCallsByChatId[chatId] = [];
    var entry = {
        toolCallId: toolCallId,
        name: name,
        input: input,
        resolve: resolve,
        reject: reject,
        // Carry eager-render hints across the park so replay to a fresh panel
        // still lets executeDisplay attach to the parent tool_result slot.
        sandboxCtx: sandboxCtx || null,
        // B1: true when this park is a _unregisterPanel RE-park of a tool that was
        // already dispatched to (and may have executed on) the now-disconnected
        // panel. replayParkedToolCalls must NOT blindly re-dispatch such an entry —
        // a side-effecting tool would run twice. It reconciles instead.
        alreadyDispatched: !!alreadyDispatched,
        parkedAt: Date.now()
    };
    // F4: if an entry for this toolCallId is already parked (re-park), clear its stale
    // park-lifetime TTL timer first so we don't stack a second never-cleared closure.
    try {
        parkedToolCallsByChatId[chatId].forEach(function(_e) {
            if (_e.toolCallId === toolCallId && _e._ttlTimer) { clearTimeout(_e._ttlTimer); _e._ttlTimer = null; }
        });
    } catch (e) {}
    parkedToolCallsByChatId[chatId].push(entry);
    AgentEvents.emit('toolParked', { chatId: chatId, toolCallId: toolCallId, name: name, input: input });
    // Schedule TTL cancellation. F4: store the timer id ON the entry so consume/replay/
    // cancel can clearTimeout it — otherwise the 24h closure outlives the parked entry
    // and a re-park stacks a second timer.
    entry._ttlTimer = setTimeout(function() {
        // PARK-LIFETIME expiry (see PARKED_TOOL_MAX_LIFETIME_MS): the parked call
        // outlived its bound with no panel to run it. Checkpoint the errored run
        // state (so a resume scan won't keep it 'parked' forever), fail the call
        // (cancelParkedToolCall resolves it with a failure result — the loop
        // surfaces an error instead of hanging), then release the SW DB
        // connection so it is not held while idle.
        var _cpDone = Promise.resolve();
        try {
            if (typeof _buildCheckpointSnapshotFor === 'function' && typeof writeAgentCheckpoint === 'function') {
                var _expSnap = _buildCheckpointSnapshotFor(chatId) || { chatId: chatId };
                _expSnap.status = 'errored';
                _cpDone = writeAgentCheckpoint(chatId, _expSnap) || Promise.resolve();
            }
        } catch (errCp) {}
        // `expired:true` marks this as a TTL expiry (no human ever saw it) so the
        // approval stub below reports a neutral "expired" instead of "DENIED by user".
        cancelParkedToolCall(chatId, toolCallId, 'parked tool call exceeded max lifetime (' + Math.round(PARKED_TOOL_MAX_LIFETIME_MS / 60000) + ' min) with no panel connected', { expired: true });
        // Release the SW DB connection only AFTER the errored checkpoint has
        // committed. Closing it synchronously here would abort the checkpoint's
        // transaction: when `db` is cached, openDatabase() resolves on a
        // microtask, so writeAgentCheckpoint's db.transaction() runs after this
        // sync block — on a connection we'd already have closed (InvalidStateError,
        // silently swallowed by writeAgentCheckpoint's .catch). Chaining defers
        // the close past commit.
        Promise.resolve(_cpDone).then(function() {
            try { if (typeof releaseIdleDbConnection === 'function') releaseIdleDbConnection(); } catch (errRel) {}
        });
    }, PARKED_TOOL_MAX_LIFETIME_MS);
}

// Resolves the parked entry with a FAILURE result. The shape is a tool result
// ({success:false, error}) for parked exec-tools, plus `cancelled:true` (+
// `expired:true` when `extra.expired` is set by the TTL closure) so consumers
// that treat the value as an approval verdict (the requestProgrammaticToolApproval
// stub below, parked '__approval_prompt__' entries) can tell "nobody answered"
// apart from an explicit user denial. `extra` is optional.
function cancelParkedToolCall(chatId, toolCallId, reason, extra) {
    var arr = parkedToolCallsByChatId[chatId];
    if (!arr) return;
    for (var i = 0; i < arr.length; i++) {
        if (arr[i].toolCallId === toolCallId) {
            var entry = arr[i];
            arr.splice(i, 1);
            // F4: clear the stored TTL timer so the 24h closure can't fire again on an
            // id that's now cancelled.
            try { if (entry._ttlTimer) { clearTimeout(entry._ttlTimer); entry._ttlTimer = null; } } catch (eT) {}
            try {
                entry.resolve({
                    success: false,
                    error: 'Tool call cancelled: ' + (reason || 'unknown'),
                    cancelled: true,
                    expired: !!(extra && extra.expired),
                    reason: (extra && extra.expired) ? 'approval_timeout' : 'cancelled',
                    cancelReason: reason || 'unknown'
                });
            } catch (e) {}
            AgentEvents.emit('toolUnparked', { chatId: chatId, toolCallId: toolCallId, reason: reason });
            return;
        }
    }
}

// =============================================================
// Replay parked tool calls to a newly-connected panel. Called by
// 130-port-bridge.js when a panel subscribes.
// =============================================================
function replayParkedToolCalls(port) {
    Object.keys(parkedToolCallsByChatId).forEach(function(chatId) {
        var arr = parkedToolCallsByChatId[chatId];
        if (!arr || arr.length === 0) return;
        // Pop entries one at a time and dispatch to this panel. If the
        // panel disconnects mid-replay, remaining entries stay parked.
        var pending = arr.slice();
        parkedToolCallsByChatId[chatId] = []; // optimistic clear; we re-park if dispatch fails
        pending.forEach(function(entry) {
            try {
                if (entry.name === '__approval_prompt__') {
                    // SWM3F-2: a parked no-panel approval must be replayed through
                    // the REAL approval-prompt path, NOT dispatched as a generic
                    // exec-tool. The panel has no '__approval_prompt__' tool, so a
                    // dispatch returns "Unknown tool", which the approval stub maps
                    // to a fabricated "DENIED by user" — silently aborting an action
                    // the user never saw. Re-register a pending entry (port + chatId,
                    // name omitted so a disconnect clean-rejects) and post the same
                    // exec-approval-prompt message the port-exists path uses,
                    // populated from the parked entry.input.
                    var _ap = entry.input || {};
                    var _apEnv = {
                        type: 'exec-approval-prompt',
                        chatId: chatId,
                        toolCallId: _ap.toolCallId,
                        approvalRequestId: entry.toolCallId,
                        displayName: _ap.displayName,
                        args: _ap.args,
                        permissionKey: _ap.permissionKey,
                        permissionHost: _ap.permissionHost,
                        toolName: _ap.toolName,
                        widgetName: _ap.widgetName || null
                    };
                    _pendingUIToolCalls[entry.toolCallId] = {
                        resolve: entry.resolve,
                        reject: entry.reject,
                        startedAt: Date.now(),
                        port: port,
                        chatId: chatId,
                        // AB: approval marker + envelope for rebind / re-park /
                        // late-panel re-delivery (worker/130-port-bridge.js).
                        isApproval: true,
                        toolCallId: _ap.toolCallId,
                        envelope: _apEnv
                    };
                    // AB-1: (re-)seed the authoritative row — idempotent by
                    // toolCallId: already-seeded rows are kept, and a park
                    // created BEFORE any panel existed gains its row now.
                    if (typeof _swSeedApprovalRow === 'function') {
                        _swSeedApprovalRow(chatId, {
                            role: 'approval',
                            toolName: _ap.displayName,
                            actualToolName: _ap.toolName || _ap.displayName,
                            args: _ap.args,
                            permissionKey: _ap.permissionKey,
                            permissionHost: _ap.permissionHost,
                            toolCallId: _ap.toolCallId,
                            status: 'pending'
                        });
                    }
                    // AB-3: replayed approvals fan out too — the replay port
                    // becomes the new PRIMARY; other panels get card-only copies.
                    // NOTE: _broadcastApprovalPrompt swallows per-port post errors,
                    // so the surrounding catch's re-park arm is dead for approvals —
                    // a dead primary is cleaned up by the onDisconnect rebind/re-park.
                    _broadcastApprovalPrompt(_apEnv, port);
                    AgentEvents.emit('toolUnparked', { chatId: chatId, toolCallId: entry.toolCallId, reason: 'replayed-approval' });
                } else if (entry.alreadyDispatched) {
                    // B1: this tool was already dispatched to (and may have run on)
                    // the prior panel before it disconnected. Blindly re-dispatching
                    // would execute the side effect TWICE. Reconcile instead:
                    //  • If the reconnecting panel already delivered its buffered
                    //    result (via _swAdoptPanelInflight, which buffers into
                    //    _adoptedResults when no live pending entry exists), consume it
                    //    now and settle the ORIGINAL awaiter (the loop never stopped).
                    //  • Otherwise register a pending entry (name omitted) so the
                    //    panel's exec-tool-result / completedToolResults settles it, a
                    //    further disconnect clean-rejects it, and a backstop rejects if
                    //    the result is truly lost — trading one retryable error for zero
                    //    duplicate side effects (the deferred gap's intended direction).
                    var _buf = _adoptedResults[entry.toolCallId];
                    if (_buf) {
                        delete _adoptedResults[entry.toolCallId];
                        delete _panelAdoptedTools[entry.toolCallId];
                        try { if (_buf.error) entry.reject(_buf.error); else entry.resolve(_buf.result); } catch (e) {}
                        AgentEvents.emit('toolUnparked', { chatId: chatId, toolCallId: entry.toolCallId, reason: 'adopt-buffered' });
                    } else if (entry.name === 'prompt_user') {
                        // SWM3-G-HANG: prompt_user is backstop-exempt, so the generic adopt-await
                        // arm below registers a pending entry + arms a NO-OP backstop. A prompt_user
                        // whose executor died then gets reconciled to this surviving port but is never
                        // re-shown and never bounded — it hangs forever. Re-asking the user is correct
                        // (no side effect to double), so RE-DISPATCH it to the reconnecting port.
                        dispatchUIToolToPort(port, chatId, entry.toolCallId, entry.name, entry.input, entry.resolve, entry.reject, entry.sandboxCtx);
                        AgentEvents.emit('toolUnparked', { chatId: chatId, toolCallId: entry.toolCallId, reason: 'replayed-prompt-user' });
                    } else {
                        _pendingUIToolCalls[entry.toolCallId] = {
                            resolve: entry.resolve,
                            reject: entry.reject,
                            startedAt: Date.now(),
                            port: port,
                            chatId: chatId
                        };
                        // SWM3-N3: arm the backstop via the shared helper so the timer
                        // id is stored on the pending entry (a later panel-hello that
                        // re-declares this id still-inflight can cancel it) and so an
                        // interactive prompt_user is exempt from the 30s kill.
                        armRedispatchBackstop(entry.toolCallId, entry.name);
                        AgentEvents.emit('toolUnparked', { chatId: chatId, toolCallId: entry.toolCallId, reason: 'adopt-await' });
                    }
                } else {
                    dispatchUIToolToPort(port, chatId, entry.toolCallId, entry.name, entry.input, entry.resolve, entry.reject, entry.sandboxCtx);
                    AgentEvents.emit('toolUnparked', { chatId: chatId, toolCallId: entry.toolCallId, reason: 'replayed' });
                }
                // F4: this entry is leaving the parked set on a successful dispatch/
                // reconcile — clear its 24h TTL timer so a stale closure doesn't later
                // fire cancelParkedToolCall on an id that's now live (or already settled).
                try { if (entry._ttlTimer) { clearTimeout(entry._ttlTimer); entry._ttlTimer = null; } } catch (e3) {}
            } catch (e) {
                // Failed to dispatch — re-park. B4: also drop any pending entry the
                // approval branch registered (above) before its postMessage threw,
                // else a dead-port _pendingUIToolCalls entry leaks (invisible to
                // _unregisterPanel, whose disconnect for that port likely already
                // fired) until SW teardown.
                try { delete _pendingUIToolCalls[entry.toolCallId]; } catch (e2) {}
                if (!parkedToolCallsByChatId[chatId]) parkedToolCallsByChatId[chatId] = [];
                parkedToolCallsByChatId[chatId].push(entry);
            }
        });
    });
}

// =============================================================
// Dispatch a UI tool call to a specific panel port. Returns
// nothing — the result arrives via the port's message handler in
// 130-port-bridge.js, which calls resolvePendingUIToolCall.
// =============================================================
function dispatchUIToolToPort(port, chatId, toolCallId, name, input, resolve, reject, sandboxCtx) {
    _pendingUIToolCalls[toolCallId] = {
        resolve: resolve,
        reject: reject,
        startedAt: Date.now(),
        // Re-park metadata: post-SW-move the loop survives panel close, so if THIS
        // executing panel disconnects before posting exec-tool-result the awaited
        // promise hangs forever. _unregisterPanel(port) scans _pendingUIToolCalls
        // for entries with this .port and re-parks them so a fresh panel replays.
        port: port,
        chatId: chatId,
        name: name,
        input: input,
        sandboxCtx: sandboxCtx || null
    };
    var msg = {
        type: 'exec-tool',
        chatId: chatId,
        toolCallId: toolCallId,
        name: name,
        input: input
    };
    // Forward sandbox-context flags so display's eager-render path can attach
    // to the parent tool_result slot when called from inside a js_eval / skill.
    if (sandboxCtx) {
        if (sandboxCtx.fromSandbox) msg.fromSandbox = true;
        if (sandboxCtx.widgetEvalRecoverOnly) msg.widgetEvalRecoverOnly = true;
        if (sandboxCtx.parentToolCallId) msg.parentToolCallId = sandboxCtx.parentToolCallId;
        if (typeof sandboxCtx.messageIndex === 'number') msg.messageIndex = sandboxCtx.messageIndex;
    }
    port.postMessage(msg);
}

function resolvePendingUIToolCall(toolCallId, result, error, sourcePort) {
    var pending = _pendingUIToolCalls[toolCallId];
    if (pending && pending.widgetEvalPortRequired && sourcePort !== pending.port) return;
    if (pending) {
        // Settling — clear any redispatch backstop so its timer can't later fire
        // against a re-registered entry for the same (stable) toolCallId.
        if (pending._backstopTimer) { clearTimeout(pending._backstopTimer); pending._backstopTimer = null; }
        delete _pendingUIToolCalls[toolCallId];
        if (error) {
            try { pending.reject(error); } catch (e) {}
        } else {
            try { pending.resolve(result); } catch (e) {}
        }
        return;
    }
    // No pending entry. If this toolCallId was declared in-flight by a
    // panel-hello, buffer the result for executeTool to consume when it
    // sets up its resolvers. Otherwise drop on the floor (stale port
    // from before SW restart for a tool the SW never re-attempted).
    if (_panelAdoptedTools[toolCallId]) {
        _adoptedResults[toolCallId] = { result: result, error: error };
        if (typeof scheduleAdoptedEviction === 'function') scheduleAdoptedEviction(toolCallId); // SWM3-L1: bound a buffer created after the tombstone downgrade
    }
}

// =============================================================
// MP (multi-panel prompt_user) helpers. See tools/100-prompt-user.js
// MP-1/MP-2 and app/045-agent-port-bridge-page.js MP-4.
// =============================================================

// C2-store B: a message-evicted SKELETON (core/130 evictChatMessagesInPlace:
// `_messagesEvicted`, no `messages` key). Its history lives on disk only, so
// every `.messages` site below must hydrate first (ensureChatPayloads) and
// must NEVER seed an empty messages array onto it — a save would then put a
// 1-row history over the stored one. No-op for a chat with a messages array.
function _sw120IsMsgSkeleton(c) {
    return !!c && !Array.isArray(c.messages) && !!c._messagesEvicted;
}
// Hydrate chatId then run fn (once). ensureChatPayloads never rejects by
// contract; fn also runs on a rejection so the caller's work is never lost.
// Returns false when there is no hydrator in this realm (caller falls back).
function _sw120HydrateThen(chatId, fn) {
    if (typeof ensureChatPayloads !== 'function') return false;
    Promise.resolve().then(function() { return ensureChatPayloads(chatId); }).then(fn, fn);
    return true;
}

// MP-1: seed the pending prompt_user row into the SW's authoritative chat
// copy at DISPATCH time, splicing it before the tool placeholder — the same
// slot the resolve-time _message_persist mirror uses. Idempotent by promptId
// (panel reloads re-invoke executePromptUser with the same toolCallId, and
// the adopted-row path never re-posts anyway). Broadcasts 'messagesAppended'
// (chat-inlined — see worker/100-agent-event-broadcast.js) so every panel
// viewing the chat renders the live form immediately.
function _swSeedPromptRow(chatId, row, _hydrated) {
    var chat = chatId && chats[chatId];
    if (!chat || chat._deleted || !row || !row.promptId) return;
    if (_sw120IsMsgSkeleton(chat)) {
        if (!_hydrated && _sw120HydrateThen(chatId, function() { _swSeedPromptRow(chatId, row, true); })) return;
        console.warn('[tool-routing] prompt row seed skipped: chat ' + chatId + ' still message-evicted');
        return;
    }
    if (!Array.isArray(chat.messages)) chat.messages = [];
    for (var i = 0; i < chat.messages.length; i++) {
        var m = chat.messages[i];
        if (m && m.role === 'prompt_user' && m.promptId === row.promptId) return;
    }
    var idx = -1;
    if (row.toolCallId) {
        for (var j = chat.messages.length - 1; j >= 0; j--) {
            if (chat.messages[j].role === 'tool' && chat.messages[j].tool_call_id === row.toolCallId) { idx = j; break; }
        }
    }
    if (idx >= 0) chat.messages.splice(idx, 0, row);
    else chat.messages.push(row);
    if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
    AgentEvents.emit('messagesAppended', { chatId: chatId, reason: 'prompt-user-pending' });
}

// MP-2: a panel WITHOUT the armed resolver submitted/cancelled the form.
// First-submit-wins on the authoritative row, then route the result:
//   • executor panel still connected → forward so ITS resolver settles and
//     executePromptUser returns through the normal _message_persist path;
//   • executor gone but entry pending (dead port not yet unregistered, or
//     the submitting panel itself) → settle the SW promise directly;
//   • executor closed and the call RE-PARKED (_unregisterPanel) → consume
//     the parked entry with the submitted values instead of hanging.
function _swSettleRemotePrompt(msg, fromPort, _hydrated) {
    if (!msg || !msg.promptId) return;
    var chatId = msg.chatId;
    var result = msg.result || { success: false, cancelled: true, message: 'Prompt settled remotely' };
    var chat = chatId && chats[chatId];
    // C2-store B: a skeleton would read as "no row" and skip first-submit-wins
    // + the row flip. Hydrate, then settle; if still evicted, settle row-less.
    if (!_hydrated && _sw120IsMsgSkeleton(chat)
        && _sw120HydrateThen(chatId, function() { _swSettleRemotePrompt(msg, fromPort, true); })) return;
    chat = chatId && chats[chatId];
    var row = null;
    if (chat && Array.isArray(chat.messages)) {
        for (var i = 0; i < chat.messages.length; i++) {
            var m = chat.messages[i];
            if (m && m.role === 'prompt_user' && m.promptId === msg.promptId) { row = m; break; }
        }
    }
    if (row && row.status !== 'pending') return; // first-submit-wins: a second panel's race loses
    if (row) {
        row.status = result.success ? 'submitted' : 'cancelled';
        if (result.values) row.values = result.values;
        if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
    }
    var toolCallId = msg.toolCallId || (row && row.toolCallId) || null;
    var forwarded = false;
    if (toolCallId) {
        var pending = _pendingUIToolCalls[toolCallId];
        if (pending && pending.port && pending.port !== fromPort) {
            try {
                // Sweep 753-773 (F772-1): stash the result on the entry BEFORE the
                // forward — if the executor port is dead-but-not-yet-disconnected
                // the post is a silent void; _unregisterPanel then settles the
                // entry from _remoteResult instead of re-parking it (a re-park
                // replays the prompt and discards this first submission).
                pending._remoteResult = result;
                pending.port.postMessage({ type: 'prompt-user-remote-result', chatId: chatId, promptId: msg.promptId, result: result });
                forwarded = true;
            } catch (e) { /* dead port — fall through to direct settle */ }
        }
        if (!forwarded && pending) {
            resolvePendingUIToolCall(toolCallId, result);
        } else if (!forwarded) {
            var arr = parkedToolCallsByChatId[chatId];
            if (arr) {
                for (var pi = 0; pi < arr.length; pi++) {
                    if (arr[pi].toolCallId === toolCallId) {
                        var entry = arr[pi];
                        arr.splice(pi, 1);
                        try { if (entry._ttlTimer) { clearTimeout(entry._ttlTimer); entry._ttlTimer = null; } } catch (eT) {}
                        try { entry.resolve(result); } catch (e2) {}
                        AgentEvents.emit('toolUnparked', { chatId: chatId, toolCallId: toolCallId, reason: 'remote-prompt-result' });
                        break;
                    }
                }
            }
        }
    }
    // Broadcast the resolved row so every panel reconciles (submitted →
    // read-only values; cancelled → dismissed). The MP-4 merge rule lets a
    // non-pending snapshot copy win over a page's pending one.
    AgentEvents.emit('messagesAppended', { chatId: chatId, reason: 'prompt-user-result' });
}

// #18 prompt_user continuity — a chat message typed while the LAST prompt_user
// row of the chat is still pending is the ANSWER to that question, not an
// interrupt. Called by worker/130-port-bridge.js _handlePanelSendMessage
// (running branch) BEFORE it marks userInterruptedChats / fires the interrupt
// resolver / aborts the stream. Returns true when the prompt was settled
// (caller must then NOT interrupt — the queued injection still lands as the
// next user row via flushPendingInjection after the tool batch), false when
// the normal interrupt path must run. Deliberately conservative: only a
// pending row whose toolCallId is still tracked (pending map or parked entry)
// is answered — an untracked call falls back to the interrupt so the user's
// message is never swallowed. Pause / provider-change paths are untouched.
//
// Interrupt lane: a STOP PHRASE ("stop", "no", "cancel", …) typed against an
// open prompt is a denial, not an answer — the prompt is settled with the
// standard prompt_user cancel shape ({success:false, cancelled:true}, plus
// cancelled_via_chat + text) and this returns FALSE so the caller still marks
// userInterruptedChats / fires the interrupt resolver / aborts the stream.
// WHOLE-message match only (optional "it/that/this", "no thanks", trailing
// punctuation): "no problem, go ahead" / "wait, actually yes" are answers.
var _SW_STOP_PHRASE_RE = /^\s*(?:stop|cancel|abort|halt|wait|hold\s+on|no\s+thanks|no|nope|(?:don['\u2019]?t|do\s+not)(?:\s+do)?)(?:\s+(?:it|that|this))?\s*[.!,]*\s*$/i;
function _swIsStopPhrase(text) {
    return typeof text === 'string' && _SW_STOP_PHRASE_RE.test(text);
}
function _swAnswerPendingPromptViaChat(chatId, text) {
    if (typeof text !== 'string' || !text.trim()) return false;
    var chat = chatId && chats[chatId];
    // C2-store B: this lane is synchronous (the caller decides interrupt vs
    // answer now), so a skeleton cannot be hydrated here — return false and
    // take the interrupt lane, which never swallows the user's message.
    if (!chat || _sw120IsMsgSkeleton(chat) || !Array.isArray(chat.messages)) return false;
    var row = null;
    for (var i = chat.messages.length - 1; i >= 0; i--) {
        var m = chat.messages[i];
        if (m && m.role === 'prompt_user') { row = m; break; }
    }
    if (!row || row.status !== 'pending' || !row.promptId || !row.toolCallId) return false;
    var tracked = !!_pendingUIToolCalls[row.toolCallId];
    if (!tracked) {
        var arr = parkedToolCallsByChatId[chatId];
        if (arr) for (var pi = 0; pi < arr.length; pi++) { if (arr[pi] && arr[pi].toolCallId === row.toolCallId) { tracked = true; break; } }
    }
    if (!tracked) return false;
    var trimmed = text.trim();
    if (_swIsStopPhrase(trimmed)) {
        row.cancelled_via_chat = true;
        _swSettleRemotePrompt({
            chatId: chatId,
            promptId: row.promptId,
            toolCallId: row.toolCallId,
            result: { success: false, cancelled: true, cancelled_via_chat: true, message: 'User cancelled the form via chat: "' + trimmed.slice(0, 80) + '"', text: trimmed }
        }, null);
        return false; // caller proceeds to the interrupt lane
    }
    row.answered_via_chat = true;
    _swSettleRemotePrompt({
        chatId: chatId,
        promptId: row.promptId,
        toolCallId: row.toolCallId,
        result: { success: true, answered_via_chat: true, text: trimmed }
    }, null);
    return true;
}

// =============================================================
// AB (approval broadcast) helpers — clone of the MP prompt_user pattern
// above, for permission approvals. Consumed by the dispatch below, by
// worker/130-port-bridge.js (result / register / unregister lanes) and by
// ui/160-notifications.js + app/036-agent-event-handlers-page.js page-side.
// =============================================================

// AB-1: seed the pending approval row into the SW's authoritative chat copy
// at DISPATCH time (mirror of _swSeedPromptRow). Approval rows are appended
// at the end — the same slot the page-side showToolApprovalPrompt uses.
// Idempotent by toolCallId, so parked replays / rebind re-posts never
// duplicate it. Persisting here means the row survives SW restarts and
// late-connecting panels receive the pending approval in their hello /
// chat-inlined broadcast snapshots (the page merge keeps a non-pending
// snapshot copy over a pending page one, see _mergePagePendingRows).
// Password-like args (connect_instance) are never persisted in approval rows nor
// broadcast to panels; execution keeps using the in-memory args.
function _swRedactApprovalArgs(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
    var out = null;
    Object.keys(args).forEach(function(k) {
        if (/^(password|passwd|secret)$/i.test(k) && args[k] !== '' && args[k] != null) {
            if (!out) out = Object.assign({}, args);
            out[k] = '[redacted]';
        }
    });
    return out || args;
}

function _swSeedApprovalRow(chatId, row, _hydrated) {
    if (row && row.args) row = Object.assign({}, row, { args: _swRedactApprovalArgs(row.args) });
    var chat = chatId && chats[chatId];
    if (!chat || chat._deleted || !row || !row.toolCallId) return;
    if (_sw120IsMsgSkeleton(chat)) {
        if (!_hydrated && _sw120HydrateThen(chatId, function() { _swSeedApprovalRow(chatId, row, true); })) return;
        console.warn('[tool-routing] approval row seed skipped: chat ' + chatId + ' still message-evicted');
        return;
    }
    if (!Array.isArray(chat.messages)) chat.messages = [];
    for (var i = 0; i < chat.messages.length; i++) {
        var m = chat.messages[i];
        if (m && m.role === 'approval' && m.toolCallId === row.toolCallId) return;
    }
    chat.messages.push(row);
    if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
    AgentEvents.emit('messagesAppended', { chatId: chatId, reason: 'approval-pending' });
}

// AB-2: the FIRST verdict arrived (see 'exec-approval-prompt-result' in
// worker/130-port-bridge.js — the pending entry existed, so this verdict
// won). Flip the authoritative row and broadcast 'approvalSettled'
// (chat-inlined, see EVENTS_WITH_CHAT_INLINE) so EVERY panel dismisses its
// card, drops its local resolver and repaints the row terminal. Late
// verdicts never reach here — their pending entry is already gone.
// Option D: build the gate verdict from the user's choice. With no note and no
// intent the result is byte-identical to the historical shape/wording.
function _swApprovalVerdict(displayName, allowed, userMessage, userIntent) {
    var um = (typeof userMessage === 'string') ? userMessage.trim() : '';
    if (allowed) {
        var ok = { allowed: true };
        if (um) ok.userMessage = um;
        return ok;
    }
    var stop = userIntent === 'stop';
    var base = displayName + ' was denied by the user. Stop this operation — don\'t retry it or work around it. Acknowledge the denial and ask the user how they\'d like to proceed.';
    var err;
    if (!um && !stop) err = base;
    else if (stop) err = base + (um ? ' User\'s reason: "' + um + '"' : '') + ' The user chose to stop the task: end your turn now without further tool calls.';
    else err = displayName + ' was denied by the user for this call. User\'s reason: "' + um + '". Follow the user\'s reason: do not repeat this exact call; you may try another way that respects it, or ask the user if it is unclear.';
    var res = { allowed: false, error: err };
    if (um) res.userMessage = um;
    if (stop) res.userIntent = 'stop';
    return res;
}

// extra: optional { userMessage, userIntent } (Option D approval note),
// stamped on the row and carried in the event only when present.
function _swSettleApprovalRow(chatId, toolCallId, status, allowed, _hydrated, extra) {
    if (!chatId || !toolCallId) return;
    var chat = chats[chatId];
    // C2-store B: hydrate a skeleton first so its pending row is flipped
    // (and persisted) rather than left 'pending' on disk.
    if (!_hydrated && _sw120IsMsgSkeleton(chat)
        && _sw120HydrateThen(chatId, function() { _swSettleApprovalRow(chatId, toolCallId, status, allowed, true, extra); })) return;
    chat = chats[chatId];
    var row = null;
    if (chat && Array.isArray(chat.messages)) {
        for (var i = 0; i < chat.messages.length; i++) {
            var m = chat.messages[i];
            if (m && m.role === 'approval' && m.toolCallId === toolCallId) { row = m; break; }
        }
    }
    var _hasExtra = !!(extra && (extra.userMessage || extra.userIntent));
    if (row && row.status === 'pending') {
        row.status = status || (allowed ? 'allowed' : 'denied');
        if (_hasExtra) {
            if (extra.userMessage) row.userMessage = extra.userMessage;
            if (extra.userIntent) row.userIntent = extra.userIntent;
        }
        if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
    }
    var _evt = {
        chatId: chatId,
        toolCallId: toolCallId,
        status: (row && row.status !== 'pending' && row.status) || status || (allowed ? 'allowed' : 'denied'),
        allowed: !!allowed
    };
    if (_hasExtra) {
        if (extra.userMessage) _evt.userMessage = extra.userMessage;
        if (extra.userIntent) _evt.userIntent = extra.userIntent;
    }
    AgentEvents.emit('approvalSettled', _evt);
}

// "Allow for this chat": the SW self-applies the grant from the approval
// verdict (exec-approval-prompt-result status 'session_allowed',
// worker/130-port-bridge.js) so it no longer depends on the separate
// 'permissions-update' push surviving a flapping port. Sets
// sessionPermissions[chatPermKey(root, permKey)], persists to
// chrome.storage.session, rebroadcasts 'permissions-changed' to every panel
// (their replicas converge), then auto-resolves every OTHER pending approval
// (live _pendingUIToolCalls entry or parked '__approval_prompt__') that has
// the same root chat AND permission key — each is settled 'session_allowed'
// so panels dismiss the sibling cards via 'approvalSettled'. Returns the
// number of siblings resolved.
function swGrantChatPermission(chatId, permKey, excludeRequestId) {
    if (!chatId || !permKey || typeof resolveRootChatId !== 'function') return 0;
    var root = resolveRootChatId(chatId);
    if (!root) return 0;
    if (!sessionPermissions || typeof sessionPermissions !== 'object') sessionPermissions = {};
    sessionPermissions[chatPermKey(root, permKey)] = 'allow';
    // ADDITIVE dirty flag (not the full-map-replace one): if the boot-time
    // loadSessionPermissionsInWorker read is still in flight, it must MERGE
    // the stored grants under this one instead of discarding them (F6
    // boot race — worker/025). The replace flag stays reserved for the
    // 'permissions-update' full-map / reset-all path (worker/130).
    if (typeof _swPermsDirty !== 'undefined') _swPermsDirty.sessionPermissionsAdditive = true;
    if (typeof persistSessionPermissionsInWorker === 'function') persistSessionPermissionsInWorker();
    if (typeof _swPanelPorts !== 'undefined') {
        var _pc = { type: 'permissions-changed', sessionPermissions: sessionPermissions };
        _swPanelPorts.forEach(function(p) { try { p.postMessage(_pc); } catch (e) { /* dead port */ } });
    }
    var n = 0;
    // Live pending approvals (a panel is showing them).
    Object.keys(_pendingUIToolCalls).forEach(function(rid) {
        var ent = _pendingUIToolCalls[rid];
        if (!ent || !ent.isApproval || rid === excludeRequestId) return;
        var env = ent.envelope || {};
        if (env.permissionKey !== permKey) return;
        if (resolveRootChatId(ent.chatId) !== root) return;
        resolvePendingUIToolCall(rid, { allowed: true }, null);
        _swSettleApprovalRow(ent.chatId, ent.toolCallId, 'session_allowed', true);
        n++;
    });
    // Parked approvals (no panel was connected when they were requested).
    Object.keys(parkedToolCallsByChatId).forEach(function(cid) {
        var arr = parkedToolCallsByChatId[cid];
        if (!arr || arr.length === 0 || resolveRootChatId(cid) !== root) return;
        arr.slice().forEach(function(entry) {
            if (!entry || entry.name !== '__approval_prompt__' || !entry.input || entry.input.permissionKey !== permKey) return;
            var idx = arr.indexOf(entry);
            if (idx !== -1) arr.splice(idx, 1);
            try { if (entry._ttlTimer) { clearTimeout(entry._ttlTimer); entry._ttlTimer = null; } } catch (eT) {}
            try { entry.resolve({ allowed: true }); } catch (eR) {}
            _swSettleApprovalRow(cid, entry.input.toolCallId, 'session_allowed', true);
            AgentEvents.emit('toolUnparked', { chatId: cid, toolCallId: entry.toolCallId, reason: 'chat-grant' });
            n++;
        });
    });
    return n;
}

// AB-3: broadcast an exec-approval-prompt envelope to EVERY connected panel.
// Approvals are pure UI — unlike exec-tool, multi-dispatch has no side
// effects: each panel shows its own card, the first verdict wins in the SW
// (resolvePendingUIToolCall's delete-on-first-resolve) and late verdicts
// drop. Exactly ONE port is PRIMARY (envelope.primary === true): it keeps
// today's single-panel duties — firing the OS notification (when ITS
// document is hidden) and the missing-chat give-up denial — so the fan-out
// can neither duplicate OS notifications (N hidden panels) nor race-deny
// for everyone (see _gaveUp in app/045-agent-port-bridge-page.js).
function _broadcastApprovalPrompt(envelope, primaryPort) {
    var n = 0;
    _agentSubscribers.forEach(function(p) {
        try {
            p.postMessage(Object.assign({}, envelope, {
                primary: p === primaryPort,
                osNotify: p === primaryPort
            }));
            n++;
        } catch (e) { /* dead port — the unregister scan will reap it */ }
    });
    return n;
}

// MP-3 (abandon cleanup): the agent loop abandoned in-flight tool calls
// (user sent a new message / paused). Settle + remove the SW pending entry
// and any parked twin so neither leaks, and for prompt_user flip the
// authoritative row to its abandoned state + disarm the executing panel's
// page resolver via the same remote-result lane. The loop has ALREADY
// recorded the '[Tool call abandoned …]' placeholder — the orphan promise
// resolution below is discarded by the loop's _interrupted branch.
// S1 twin of ui/150-tool-approval.js _approvalRowMatchesCall: a recorded
// approval row authorizes only the SAME tool + permission key + args.
function _swApprovalStableJson(v) {
    if (v === undefined) return 'null';
    if (v === null || typeof v !== 'object') { var s = JSON.stringify(v); return s === undefined ? 'null' : s; }
    if (Array.isArray(v)) return '[' + v.map(_swApprovalStableJson).join(',') + ']';
    return '{' + Object.keys(v).sort().filter(function(k) { return v[k] !== undefined && typeof v[k] !== 'function'; })
        .map(function(k) { return JSON.stringify(k) + ':' + _swApprovalStableJson(v[k]); }).join(',') + '}';
}
function _swApprovalRowMatchesCall(row, toolName, displayName, permissionKey, args) {
    if (!row) return false;
    if (row.actualToolName) { if (row.actualToolName !== toolName) return false; }
    else if (row.toolName !== displayName) return false;
    if (row.permissionKey && permissionKey && row.permissionKey !== permissionKey) return false;
    return _swApprovalStableJson(row.args || {}) === _swApprovalStableJson(args || {});
}

// H2: an approval for the abandoned call is keyed by its approvalRequestId
// (live _pendingUIToolCalls entry {isApproval, toolCallId} / parked
// '__approval_prompt__' entry with input.toolCallId), NOT by the tool call
// id — so the plain lookups in abandonPendingUIToolCall miss it and a later
// click would still execute the abandoned call. Also covers sandbox calls
// of an abandoned js_eval/skill ('prog_<abandonedId>_<n>').
function _swApprovalBelongsTo(approvalToolCallId, toolCallId) {
    if (!approvalToolCallId || !toolCallId) return false;
    return approvalToolCallId === toolCallId || approvalToolCallId.indexOf('prog_' + toolCallId + '_') === 0;
}
function _swCancelApprovalsFor(chatId, toolCallId, reason) {
    var verdict = { allowed: false, cancelled: true, abandoned: true, cancelReason: reason || 'abandoned' };
    var settled = [];
    Object.keys(_pendingUIToolCalls).forEach(function(k) {
        var e = _pendingUIToolCalls[k];
        if (!e || !e.isApproval || (chatId && e.chatId && e.chatId !== chatId)) return;
        if (!_swApprovalBelongsTo(e.toolCallId, toolCallId)) return;
        if (e._backstopTimer) { clearTimeout(e._backstopTimer); e._backstopTimer = null; }
        delete _pendingUIToolCalls[k];
        try { e.resolve(verdict); } catch (e1) {}
        settled.push(e.toolCallId);
    });
    var arr = chatId && parkedToolCallsByChatId[chatId];
    if (Array.isArray(arr)) {
        for (var i = arr.length - 1; i >= 0; i--) {
            var p = arr[i];
            if (!p || p.name !== '__approval_prompt__' || !p.input || !_swApprovalBelongsTo(p.input.toolCallId, toolCallId)) continue;
            arr.splice(i, 1);
            try { if (p._ttlTimer) { clearTimeout(p._ttlTimer); p._ttlTimer = null; } } catch (eT) {}
            try { p.resolve(verdict); } catch (e2) {}
            AgentEvents.emit('toolUnparked', { chatId: chatId, toolCallId: p.toolCallId, reason: reason || 'abandoned' });
            settled.push(p.input.toolCallId);
        }
    }
    // Flip each still-pending approval row + tell every panel to drop its card.
    settled.forEach(function(tc) { _swSettleApprovalRow(chatId, tc, 'cancelled', false); });
    return settled.length;
}

function abandonPendingUIToolCall(chatId, toolCallId, reason) {
    var result = { success: false, cancelled: true, abandoned: true, message: 'Tool call abandoned — ' + (reason || 'interrupted') };
    // H2: cancel approval prompts (live + parked) for this call first.
    _swCancelApprovalsFor(chatId, toolCallId, reason);
    // Locate the seeded row FIRST — the page-side resolver map is keyed by
    // promptId, so the forward below must carry the real promptId.
    var row = null;
    var chat = chatId && chats[chatId];
    if (chat && Array.isArray(chat.messages)) {
        for (var i = 0; i < chat.messages.length; i++) {
            var m = chat.messages[i];
            if (m && m.role === 'prompt_user' && m.toolCallId === toolCallId && m.status === 'pending') { row = m; break; }
        }
    }
    // C2-store B: a skeleton hides the seeded row. Settle the call NOW (the
    // resolve must not wait on IDB), then hydrate and do the row-dependent
    // part (executor forward + row flip) below in _abandonSkeletonRow.
    var _skel = _sw120IsMsgSkeleton(chat);
    var _skelPort = null;
    var pending = _pendingUIToolCalls[toolCallId];
    if (pending) {
        if (pending._backstopTimer) { clearTimeout(pending._backstopTimer); pending._backstopTimer = null; }
        delete _pendingUIToolCalls[toolCallId];
        if (_skel && pending.name === 'prompt_user' && pending.port) _skelPort = pending.port;
        if (pending.name === 'prompt_user' && pending.port && row) {
            // Disarm the executing panel's pendingPromptResolvers entry and
            // dismiss its live form (page: _handleRemotePromptResult).
            try { pending.port.postMessage({ type: 'prompt-user-remote-result', chatId: chatId, promptId: row.promptId, result: result }); } catch (e) {}
        }
        try { pending.resolve(result); } catch (e2) {}
    }
    // Parked twin (no panel was connected, or the executor closed): resolve +
    // drop it so the 24h TTL closure isn't the only thing bounding it.
    cancelParkedToolCall(chatId, toolCallId, reason || 'abandoned');
    // Flip the authoritative row (seeded by MP-1) so every panel's form
    // dismisses and shows 'Abandoned' instead of a live Submit button.
    if (row) {
        row.status = 'cancelled';
        row.abandoned = true;
        if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
        AgentEvents.emit('messagesAppended', { chatId: chatId, reason: 'prompt-user-abandoned' });
    } else if (_skel) {
        _sw120HydrateThen(chatId, function() { _abandonSkeletonRow(chatId, toolCallId, result, _skelPort); });
    }
}
// C2-store B: deferred half of abandonPendingUIToolCall for a skeleton chat,
// run after hydration. Still evicted (hydrate failed) → nothing to flip.
function _abandonSkeletonRow(chatId, toolCallId, result, port) {
    var chat = chatId && chats[chatId];
    if (!chat || chat._deleted || !Array.isArray(chat.messages)) return;
    var row = null;
    for (var i = 0; i < chat.messages.length; i++) {
        var m = chat.messages[i];
        if (m && m.role === 'prompt_user' && m.toolCallId === toolCallId && m.status === 'pending') { row = m; break; }
    }
    if (!row) return;
    if (port) {
        try { port.postMessage({ type: 'prompt-user-remote-result', chatId: chatId, promptId: row.promptId, result: result }); } catch (e) {}
    }
    row.status = 'cancelled';
    row.abandoned = true;
    if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
    AgentEvents.emit('messagesAppended', { chatId: chatId, reason: 'prompt-user-abandoned' });
}

// =============================================================
// Pick an executor port for a UI tool. Currently FIRST-WINS (the
// first connected panel handles the call). If you want round-robin
// or affinity-by-chat in future, change this function.
// =============================================================
function pickExecutorPort() {
    var it = _agentSubscribers.values();
    var first = it.next();
    return first.done ? null : first.value;
}

// =============================================================
// Wrap executeTool. The original dispatcher (in tools/020-tool-
// execution.js) handles every tool via if-branches and is
// reassigned here. The wrapper:
//   • for headless tools → calls the original locally
//   • for UI tools → routes to a panel; parks if no panel
// =============================================================
// widget_eval cannot use first-panel-wins or parked replay: the target is a
// particular live DOM render. Probe connected foreground panels, then dispatch
// only its owner. The offscreen helper is not an _agentSubscribers member.
var _widgetEvalCalls = new Map();
var _widgetEvalRun = crypto.randomUUID();
// Per-panel `list` probe budget. Probes run in parallel, so this bounds the
// whole discovery phase rather than accumulating per panel.
var _WIDGET_EVAL_PROBE_MS = 5000;
function _widgetEvalIndeterminate() {
    return { success: false, code: 'INDETERMINATE', outcome: 'indeterminate', replay_blocked: true,
        error: 'Prior widget evaluation may have run. No automatic re-execution; verify live state before issuing a new call.' };
}

function _widgetEvalPanelCall(port, chatId, input, options, waitMs) {
    var isEval = input.action === 'eval';
    var id = isEval ? options.toolCallId : 'widget_eval_' + crypto.randomUUID();
    return new Promise(function(resolve) {
        var timer = setTimeout(function() {
            delete _pendingUIToolCalls[id];
            resolve(isEval ? _widgetEvalIndeterminate() : { success: false, code: 'PANEL_UNAVAILABLE', error: 'Live panel did not respond in time.' });
        }, waitMs);
        function finish(result) { clearTimeout(timer); resolve(result); }
        var adopted = isEval && _panelAdoptedTools[id];
        if (adopted) {
            delete _panelAdoptedTools[id];
            var buffered = _adoptedResults[id];
            if (buffered) {
                delete _adoptedResults[id];
                finish(buffered.error ? _widgetEvalIndeterminate() : buffered.result);
            } else {
                // Adopt live work or a dispatched tombstone; NEVER resend it.
                _pendingUIToolCalls[id] = { resolve: finish, reject: function() { finish(_widgetEvalIndeterminate()); },
                    startedAt: Date.now(), port: adopted.port || null, chatId: chatId, widgetEvalPortRequired: true };
            }
            return;
        }
        try {
            dispatchUIToolToPort(port, chatId, id, 'widget_eval', input, finish, function(error) {
                finish(isEval ? _widgetEvalIndeterminate() : { success: false, code: 'PANEL_UNAVAILABLE', error: String(error) });
            }, { fromSandbox: !!(options && options.fromSandbox), parentToolCallId: options && options.parentToolCallId,
                widgetEvalRecoverOnly: isEval && options.widgetEvalRecoverOnly });
            // Disconnect clean-rejects nameless pending entries; never re-park
            // an eval which might already have executed a side effect.
            var pending = _pendingUIToolCalls[id];
            if (pending) { pending.name = null; pending.widgetEvalPortRequired = true; }
        } catch (error) {
            delete _pendingUIToolCalls[id];
            finish(isEval ? _widgetEvalIndeterminate() : { success: false, code: 'PANEL_UNAVAILABLE', error: String(error) });
        }
    });
}

async function _routeLiveWidgetTool(args, options) {
    args = args || {};
    options = Object.assign({}, options);
    if (args.action !== 'eval') return _routeLiveWidgetToolOnce(args, options);
    var callerError = _widgetEvalCallerError(options);
    if (callerError) return callerError;
    // Stable logical identity is mandatory, including calls nested in js_eval.
    if (!options.toolCallId || (options.fromSandbox && !options.parentToolCallId)) return _widgetEvalIndeterminate();
    var id = options.toolCallId;
    if (_widgetEvalCalls.has(id)) return _widgetEvalCalls.get(id);
    var work = _routeLiveWidgetToolOnce(args, options);
    _widgetEvalCalls.set(id, work);
    try { return await work; } finally { _widgetEvalCalls.delete(id); }
}

// A best-effort chat save is NOT a dispatch barrier (it can resolve on request
// success or swallow aborts). RMW only the existing durable placeholder, leaving
// payload references and other realms' fields intact, and await TX COMMIT.
async function _commitWidgetEvalIntent(chatId, options) {
    var rootId = options.parentToolCallId || options.toolCallId;
    function liveRow() {
        var chat = chats[chatId];
        if (!chat || chat.id !== chatId || chat._deleted || chat._payloadsEvicted) return null;
        if (typeof _chatDeleteLedgerGranted === 'function' && _chatDeleteLedgerGranted(chatId)) return null;
        return findPlaceholderRow(chat, rootId);
    }
    if (typeof _chatsHydrated === 'undefined' || !_chatsHydrated || !liveRow()) throw new Error('Widget intent requires a hydrated unresolved chat placeholder.');
    var intent = await withStore([chatStoreName], 'readwrite', function(tx) {
        return new Promise(function(resolve, reject) {
            var committedIntent;
            function fail(error) {
                reject(error || new Error('Widget intent transaction failed.'));
                try { tx.abort(); } catch (_) { /* already aborted/completed */ }
            }
            tx.onabort = function() { reject(tx.error || new Error('Widget intent transaction aborted.')); };
            tx.onerror = function() { fail(tx.error); };
            tx.oncomplete = function() {
                if (committedIntent) resolve(committedIntent);
                else reject(new Error('Widget intent transaction committed without a placeholder.'));
            };
            try {
                var store = tx.objectStore(chatStoreName);
                var request = store.get(chatId);
                request.onerror = function() { fail(request.error); };
                request.onsuccess = function() {
                    try {
                        var stored = request.result;
                        var memory = liveRow();
                        var row = stored && stored.id === chatId && !stored._deleted && !stored._payloadsEvicted
                            ? findPlaceholderRow(stored, rootId) : null;
                        if (!memory || !row || memory.name !== row.name) throw new Error('Durable widget placeholder is missing or mismatched.');
                        if (options.fromSandbox && ((row._widgetEvalDispatched && row._widgetEvalRun !== _widgetEvalRun)
                            || (memory._widgetEvalDispatched && memory._widgetEvalRun !== _widgetEvalRun))) {
                            throw new Error('Prior widget program cannot be replayed.');
                        }
                        var ids = Array.isArray(row._widgetEvalIds) ? row._widgetEvalIds.slice() : [];
                        var recoverOnly = !!options.widgetEvalRecoverOnly || ids.indexOf(options.toolCallId) !== -1;
                        if (ids.indexOf(options.toolCallId) === -1) ids.push(options.toolCallId);
                        // Recovery never claims an earlier worker's enclosing program.
                        var run = row._widgetEvalDispatched ? row._widgetEvalRun : _widgetEvalRun;
                        row._widgetEvalDispatched = true;
                        row._widgetEvalRun = run;
                        row._widgetEvalIds = ids;
                        committedIntent = { ids: ids, run: run, recoverOnly: recoverOnly };
                        var put = store.put(stored);
                        put.onerror = function() { fail(put.error); };
                        // No put.onsuccess resolution: the transaction may still abort.
                    } catch (error) { fail(error); }
                };
            } catch (error) { fail(error); }
        });
    });
    var current = liveRow();
    if (!current) throw new Error('Widget placeholder changed before dispatch.');
    current._widgetEvalDispatched = true;
    current._widgetEvalRun = intent.run;
    current._widgetEvalIds = intent.ids;
    options.widgetEvalRecoverOnly = intent.recoverOnly;
}

async function _routeLiveWidgetToolOnce(args, options) {
    var chatId = options && options.chatId || activeStreamingChatId;
    if (args.action === 'eval') {
        var callerError = _widgetEvalCallerError(options);
        if (callerError) return callerError;
    }
    if (args.action === 'eval') {
        // Commit the dispatch intent before sending any script. For nested
        // calls mark the OUTER placeholder, so replay cannot restart the whole
        // sandbox with fresh nested IDs and repeat arbitrary earlier effects.
        try { await _commitWidgetEvalIntent(chatId, options); }
        catch (error) {
            var failure = _widgetEvalIndeterminate();
            failure.error = 'Widget intent was not confirmed durable; no script dispatched. ' + String(error && error.message || error);
            return failure;
        }
        if (_panelAdoptedTools[options.toolCallId]) return _widgetEvalPanelCall(null, chatId, args, options, 90000);
    }
    var ports = Array.from(_agentSubscribers);
    if (args.action === 'eval' && options.widgetEvalRecoverOnly && !ports.length) return _widgetEvalIndeterminate();
    if (!ports.length) return { success: false, code: 'INSTANCE_UNAVAILABLE', error: 'No foreground panel connected. Live widgets are never recreated or evaluated offscreen.' };
    if (args.action !== 'list' && args.action !== 'eval') return { success: false, code: 'INVALID_ARGUMENT', error: 'action must be list or eval.' };
    if (args.action === 'eval' && (typeof args.instance_id !== 'string' || !args.instance_id)) return { success: false, code: 'INVALID_ARGUMENT', error: 'eval requires an explicit live instance_id.' };
    var instances = [];
    var owner = null;
    // Parallel discovery (B5): every connected panel is probed at once with a
    // SHORT `list` timeout, so one unresponsive panel no longer stalls the call
    // for 60 s per panel. Fail-closed is preserved: ANY probe that is denied,
    // times out or returns a malformed result fails the whole call — no eval
    // is dispatched on a partial view of the live renders. `widget_eval:list`
    // is a read key (default allow), so probing in parallel does not fan out
    // write prompts.
    var probes = await Promise.allSettled(ports.map(function(port) {
        return _widgetEvalPanelCall(port, chatId, { action: 'list' }, options, _WIDGET_EVAL_PROBE_MS);
    }));
    for (var i = 0; i < probes.length; i++) {
        var probe = probes[i];
        var result = probe.status === 'fulfilled' ? probe.value : null;
        if (!result || !result.success) return result || { success: false, code: 'PANEL_UNAVAILABLE', error: 'Panel discovery failed.' };
        if (!Array.isArray(result.instances)) return { success: false, error: 'Invalid panel discovery result.' };
        for (var j = 0; j < result.instances.length; j++) {
            var instance = result.instances[j];
            instances.push(instance);
            if (args.action === 'eval' && instance.instance_id === args.instance_id) {
                if (owner) return { success: false, code: 'AMBIGUOUS_INSTANCE', error: 'Duplicate live instance ID; refusing execution.' };
                owner = ports[i];
            }
        }
    }
    if (args.action === 'list') return { success: true, instances: instances };
    if (!owner || !_agentSubscribers.has(owner)) return options.widgetEvalRecoverOnly ? _widgetEvalIndeterminate() : { success: false, code: 'INSTANCE_UNAVAILABLE', error: 'Exact live render not found. No saved-id fallback or parked replay.' };
    return _widgetEvalPanelCall(owner, chatId, args, options, 90000);
}

// Re-dispatch a local_folder op to the panel (args._lf_panel_fallback makes
// isHeadlessTool false, so executeTool takes the UI route). No panel open →
// a clear error instead of parking.
async function _lfRouteToPanel(name, args, messageIndex, options, swResult) {
    var hasPanel = typeof pickExecutorPort === 'function' && !!pickExecutorPort();
    if (!hasPanel) {
        return { success: false, code: swResult.code, error: swResult.error + ' Open the AppAgent side panel and retry — this operation must run there.' };
    }
    var r = await executeTool(name, Object.assign({}, args, { _lf_panel_fallback: true }), messageIndex, options);
    return (typeof lfAdoptPanelFallbackResult === 'function') ? lfAdoptPanelFallbackResult(r) : r;
}

var _executeToolLocal = executeTool;
executeTool = async function(name, args, messageIndex, options) {
    var _isHeadless = (typeof isHeadlessTool === 'function') && isHeadlessTool(name, args);

    // Headless tools run in offscreen directly. The original
    // dispatcher already does its own permission check via
    // requestProgrammaticToolApproval (see worker stub below).
    if (_isHeadless) {
        var _headlessResult = await _executeToolLocal(name, args, messageIndex, options);
        // local_folder SW fallback: a file op the SW cannot perform (local
        // handle / createWritable unavailable) is re-run in the side panel.
        if (name === 'local_folder' && _headlessResult && _headlessResult._route_to_panel) {
            return await _lfRouteToPanel(name, args, messageIndex, options, _headlessResult);
        }
        return _headlessResult;
    }

    // -------- Sub-agent tool-call counter (UI tools) --------
    // DISPLAY ONLY — there is no cap and nothing here can refuse a call.
    // Headless tools are counted inside _executeToolLocal's gate
    // (tools/020-tool-execution.js). Non-headless UI tools never reach
    // _executeToolLocal in the SW — they route straight to the panel below — so
    // without this the authoritative counter would silently ignore every
    // iframe_tool / take_screenshot / html_widget / display / prompt_user /
    // get_skill / manage_skill call a sub makes, and the Workers card would
    // under-report. The SW is the authoritative SubAgents context, so count
    // here. (The page also runs _executeToolLocal's gate when it executes the
    // routed tool, but that mutates its read-only mirror, which the next SW
    // snapshot clobbers — harmless, never the authoritative count.) All UI
    // tools are productive work; none are in the lifecycle/handle exempt set
    // (those are all headless).
    if (typeof SubAgents !== 'undefined' && SubAgents.onToolCallInSubAgent) {
        var _subChatId = (options && options.chatId)
            || (typeof activeStreamingChatId !== 'undefined' ? activeStreamingChatId : null)
            || (typeof currentChatId !== 'undefined' ? currentChatId : null);
        // NESTED-CALL EXEMPTION (mirrors _executeToolLocal's gate in
        // tools/020-tool-execution.js): a UI tool dispatched from INSIDE a
        // js_eval sandbox / skill-tool run arrives here via the offscreen
        // 'sw-exec-tool' relay with fromSandbox:true — it is part of ONE
        // already-counted top-level call, so it must not be counted twice.
        // fromWidget covers the html_widget postMessage bridge.
        var _nestedCall = !!(options && (options.fromSandbox || options.fromWidget));
        if (!_nestedCall && _subChatId && typeof chats !== 'undefined' && chats[_subChatId]
            && chats[_subChatId].isSubAgent) {
            // Bookkeeping only — onToolCallInSubAgent bumps the display counter
            // and returns nothing. Never gate dispatch on its result.
            SubAgents.onToolCallInSubAgent(_subChatId);
        }
    }

    if (name === 'widget_eval') return _routeLiveWidgetTool(args, options);

    // Chat-bound UI tools (widget save / split pane / inline display) dispatched
    // as NESTED calls (sandbox, widget bridge, internal card) must carry the
    // caller's chatId. activeStreamingChatId is just the last stream started —
    // with a sub-agent and a foreground chat running concurrently it names the
    // wrong chat, which is how a worker's widget opened in another chat.
    var _nestedUi = !!(options && (options.fromSandbox || options.fromWidget || options.parentToolCallId));
    // html_widget list/read/export are chat-independent (same exemption as
    // executeHtmlWidget in tools/080-widget-tools.js) and stay allowed.
    var _chatFreeWidgetAction = name === 'html_widget' && args
        && (args.action === 'list' || args.action === 'read' || args.action === 'export');
    // get_skill only reads skill content — genuinely chat-free. local_folder
    // (incl. action:'request' and the _lfRouteToPanel panel fallback),
    // manage_skill and pin_widget never pick a chat either, and iframe_tool
    // with an explicit tab_id targets that tab directly — exempt them so
    // nested chat-less callers (skill tools, widgets) keep working.
    // start_chat creates a NEW chat and needs no source chat: a widget whose
    // owner chat cannot be resolved still opens it, just without the origin
    // back-link (tools/150-start-chat.js sourceChatId → null).
    var _chatFreeUiTool = _chatFreeWidgetAction || name === 'get_skill' || name === 'start_chat'
        || name === 'local_folder' || name === 'manage_skill' || name === 'pin_widget'
        || (name === 'iframe_tool' && args && args.tab_id !== undefined && args.tab_id !== null && args.tab_id !== '');
    // ANY nested UI-routed tool without a chatId is refused (iframe_tool,
    // take_screenshot, prompt_user, update_action_state, …): the
    // panel side would otherwise fall back to the foreground chat.
    if (_nestedUi && !(options && options.chatId) && !_chatFreeUiTool) {
        return { success: false, code: 'CHAT_UNRESOLVED', error: name + ': the calling chat could not be identified (nested call without chatId); refusing to guess a chat.' };
    }
    // UI-required tool. Route to a panel; if none connected, park.
    var chatId = (options && options.chatId) || (_nestedUi ? null : activeStreamingChatId);
    var toolCallId = (options && options.toolCallId)
        || ('ui_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9));
    var port = pickExecutorPort();

    var sandboxCtx = (options && (options.fromSandbox || options.parentToolCallId))
        ? { fromSandbox: !!options.fromSandbox, parentToolCallId: options.parentToolCallId || null }
        : null;
    // Carry the assistant-message index to the page executor. Without it the
    // page runs the tool with messageIndex undefined and any recordMutated it
    // emits is stamped -1 — which renderInlineChanges filters out, so the
    // record never shows in the chat's Artifacts block. Piggybacks on
    // sandboxCtx so it survives parkUIToolCall → replay re-dispatch too.
    if (typeof messageIndex === 'number' && messageIndex >= 0) {
        sandboxCtx = sandboxCtx || {};
        sandboxCtx.messageIndex = messageIndex;
    }

    var result = await new Promise(function(resolve, reject) {
        // Cross-restart reconciliation: the panel is already running this
        // tool from before the SW died. Adopt the in-flight execution
        // instead of dispatching a second one.
        var adopted = _panelAdoptedTools[toolCallId];
        if (adopted) {
            delete _panelAdoptedTools[toolCallId];
            var buffered = _adoptedResults[toolCallId];
            if (buffered) {
                delete _adoptedResults[toolCallId];
                if (buffered.error) reject(buffered.error);
                else resolve(buffered.result);
                return;
            }
            // SWM3F-1 / N1 / N2: register a pending entry that a late real result
            // settles, a disconnect clean-rejects, and (for a port-less tombstone)
            // a backstop eventually rejects. NEVER re-dispatch — the tool was already
            // sent to a (possibly now-gone) panel; a second dispatch would double a
            // side effect. `adopted` is either a LIVE marker (has .port — the adopting
            // panel is connected & executing) or a port-less TOMBSTONE ({dispatched:
            // true} left by B2 eviction / _unregisterPanel's dead-port branch).
            // DELIBERATELY omit `name` for side-effecting tools so _unregisterPanel's
            // disconnect scan clean-rejects rather than blind-redispatching a tool that
            // may have already run. EXCEPTION (SWM3-T2): prompt_user carries name+input
            // (+sandboxCtx) so a live-marker adoption whose panel later disconnects is
            // RE-PARKED (entry.name truthy -> parkUIToolCall alreadyDispatched) and
            // re-SHOWN on a survivor via replay — re-asking the user has no side effect
            // to double, whereas clean-rejecting silently drops an unanswered prompt.
            _pendingUIToolCalls[toolCallId] = { resolve: resolve, reject: reject, startedAt: Date.now(), port: adopted.port || null, chatId: adopted.chatId };
            if (name === 'prompt_user') {
                _pendingUIToolCalls[toolCallId].name = 'prompt_user';
                _pendingUIToolCalls[toolCallId].input = args;
                _pendingUIToolCalls[toolCallId].sandboxCtx = sandboxCtx;
            }
            // A live-port adoption relies on _unregisterPanel's disconnect scan to
            // clean-reject (no backstop — matches the prior SWM3F-1 behavior). A
            // port-less tombstone has NO live panel for that scan to match, so arm
            // the backstop here (prompt_user exempt — see armRedispatchBackstop).
            if (!adopted.port) {
                // SWM3-G-HANG: armRedispatchBackstop is a NO-OP for prompt_user, so a
                // port-less tombstone adoption of a prompt_user whose executor died is
                // never bounded and never re-shown. Re-asking the user is correct (no
                // side effect to double), so re-dispatch to a surviving port when one is
                // connected.
                if (name === 'prompt_user') {
                    var _survPort = pickExecutorPort();
                    if (_survPort) {
                        dispatchUIToolToPort(_survPort, chatId, toolCallId, name, args, resolve, reject, sandboxCtx);
                        return;
                    }
                    // SWM3-T1: NO panel is connected. The pending entry registered just
                    // above lives in _pendingUIToolCalls, which replayParkedToolCalls does
                    // NOT iterate, and armRedispatchBackstop below is a no-op for
                    // prompt_user — so it would hang forever (never re-shown, never bounded).
                    // Convert it into a real already-dispatched PARKED call so a future
                    // panel reconnect's replayParkedToolCalls re-dispatches it (replay's
                    // alreadyDispatched + name==='prompt_user' arm re-shows the prompt).
                    // Drop the orphaned pending entry first.
                    delete _pendingUIToolCalls[toolCallId];
                    parkUIToolCall(chatId, toolCallId, name, args, resolve, reject, sandboxCtx, true);
                    return;
                }
                armRedispatchBackstop(toolCallId, name);
            }
            return;
        }
        if (!port) {
            parkUIToolCall(chatId, toolCallId, name, args, resolve, reject, sandboxCtx);
            return;
        }
        dispatchUIToolToPort(port, chatId, toolCallId, name, args, resolve, reject, sandboxCtx);
    });

    // Mirror chat-level mutations made by the page-side tool back into the
    // SW's chat object. Page-side UI tools (display, html_widget, …) set
    // chat.displays / chat.widgets on the page's chat mirror; without
    // copying them here the SW's next save (after the agent loop's
    // recordToolResult) clobbers the page's saved chat with a version
    // missing these fields, and the user sees "Display not found" /
    // missing widgets on reload.
    // TOMBSTONE: `chats[chatId]` may be a DELETE tombstone ({messages: [],
    // _deleted: true}) installed by the 'update-chat' explicit-delete lane
    // (worker/130-port-bridge.js) while this UI tool was still blocked — the
    // classic case is prompt_user / show_action_button, which set
    // result._message_persist on BOTH submit and cancel
    // (tools/100-prompt-user.js, tools/120-actions.js) and can resolve long
    // AFTER the user deleted the chat. The `_message_persist` mirror below
    // would then push a message onto the tombstone, giving it
    // messages.length === 1 — which puts it into `desired`
    // (worker/115-storage.js:116), drops it out of the unbudgeted
    // explicit-delete lane (:153) and RE-PUTS the row: the deleted chat
    // resurrects on reload. A tombstone must never gain a message, so skip
    // the whole mirror block for it (the other arms — displays, widgets,
    // targetTabId — are equally pointless on a deleted chat).
    // C2-store B: the `_message_persist` splice and the display msgIndex scan
    // below read chats[chatId].messages — on a message-evicted skeleton that
    // would silently drop the row. Hydrate first (executeTool is async;
    // ensureChatPayloads never rejects). No-op for a non-skeleton chat.
    if (result && chatId && _sw120IsMsgSkeleton(chats[chatId]) && !chats[chatId]._deleted
        && (result._message_persist || result._display_persist || result._widget_render)
        && typeof ensureChatPayloads === 'function') {
        try { await ensureChatPayloads(chatId); } catch (_eH) {}
        if (result._message_persist && _sw120IsMsgSkeleton(chats[chatId])) {
            console.warn('[tool-routing] _message_persist mirror skipped: chat ' + chatId + ' still message-evicted');
        }
    }
    if (result && chatId && chats[chatId] && !chats[chatId]._deleted) {
        if (result._display_persist) {
            var dp = result._display_persist;
            if (!chats[chatId].displays) chats[chatId].displays = {};
            var dpEntry = { template: dp.template, args: dp.args };
            // Preserve eager-render attachment: the entry carries the owning
            // tool_result slot (toolCallId, + msgIndex/eager) so the renderer
            // emits it alongside that result — the parent tool's slot for
            // sandbox calls, the display call's own slot at top level (no
            // placeholder-in-text needed; see executeDisplay).
            if (dp.toolCallId) dpEntry.toolCallId = dp.toolCallId;
            if (dp.eager) {
                dpEntry.msgIndex = dp.msgIndex;
                dpEntry.eager = true;
            } else if (dp.toolCallId && chats[chatId].messages) {
                // The page mirror had not seen the seeded slot yet; this SW
                // chat is authoritative and always has it.
                for (var _dpi = chats[chatId].messages.length - 1; _dpi >= 0; _dpi--) {
                    var _dpm = chats[chatId].messages[_dpi];
                    if (_dpm && _dpm.role === 'tool' && _dpm.tool_call_id === dp.toolCallId) {
                        dpEntry.msgIndex = _dpi;
                        dpEntry.eager = true;
                        break;
                    }
                }
            }
            chats[chatId].displays[dp.displayId] = dpEntry;
            delete result._display_persist;
        }
        if (result._widget_render) {
            // PER-TURN RENDER ref (core/135-widget-store.js recordWidgetRender):
            // mirrored onto the ISSUING chat (where the edit turn lives), never
            // the owning chat. Refs only, no HTML. The SW chat is authoritative
            // for the slot index, so re-resolve it by tool_call_id like displays.
            var _wr = result._widget_render;
            var _wrChat = chats[_wr.chatId || chatId] || chats[chatId];
            if (_wr.id && _wr.toolCallId && _wrChat && !_wrChat._deleted) {
                var _wrEntry = { id: _wr.id, version: _wr.version, msgIndex: _wr.msgIndex, toolCallId: _wr.toolCallId, _toggledAt: _wr._toggledAt || Date.now() };
                var _wrMsgs = Array.isArray(_wrChat.messages) ? _wrChat.messages : [];
                for (var _wri = _wrMsgs.length - 1; _wri >= 0; _wri--) {
                    if (_wrMsgs[_wri] && _wrMsgs[_wri].role === 'tool' && _wrMsgs[_wri].tool_call_id === _wr.toolCallId) { _wrEntry.msgIndex = _wri; break; }
                }
                if (!_wrChat.widgetRenders) _wrChat.widgetRenders = {};
                _wrChat.widgetRenders[_wr.key || (_wr.toolCallId + ':' + _wr.id)] = _wrEntry;
            }
            delete result._widget_render;
        }
        if (result._widget_persist) {
            var _wp = result._widget_persist;
            // CROSS-CHAT: mirror onto the widget's OWNING chat (_wp.chatId, stamped at
            // creation in tools/080-widget-tools.js), NOT the chat that ISSUED the tool
            // call. An agent running in chat A that edits a widget living in chat B (a
            // sub-agent editing its parent chat's widget, or edit_html against a
            // Home-pinned widget) used to upsert the post-edit widget into chat A, so
            // chat B's authoritative SW copy kept the PRE-edit html — and the SW, being
            // the authoritative writer, re-persisted/re-broadcast that stale copy and
            // clobbered the page-side save (observed: widgets[].html reverting
            // 13795 -> 11252 bytes on a chat that wasn't even running). Same owning-chat
            // rule the page-side writers already use (tools/010-iframe-tool.js edit_html,
            // tools/080-widget-tools.js saveWidgetCodeEdit "B-B3").
            var _wpChat = chats[_wp.chatId || chatId];
            // No SW record for the owning chat means the SW never saw that chat, so
            // there is no stale snapshot of it to clobber — skip the mirror, but
            // loudly (same call as the 'record-mutation' handler in
            // worker/130-port-bridge.js). Falling back to the ISSUING chat here would
            // inject a foreign widget — carrying chat B's msgIndex — into chat A.
            // NOTE: skipping the mirror is NOT proof the widget is durable. The
            // page-side saveChatsToStorage() commits it only when the owning chat is
            // not _payloadsEvicted — both realms' put-loops skip such a chat
            // (ui/070-dashboard-ui.js:2011, worker/115-storage.js:178) and the page
            // loader flags every chat outside the newest 8. That is what the MEMFIX
            // ensureChatPayloads guard in tools/010-iframe-tool.js edit_html is for;
            // without it the durable write is silently dropped for this exact case.
            // A DASHBOARD-ONLY widget (source chat deleted) also lands here by
            // design: its durable copy lives in the page-side dashboard store
            // (saveDashboardWidget in edit_html), which the SW chat rewrite never
            // touches — so the skip is correct, not a loss.
            if (!_wpChat) {
                console.warn('[tool-routing] widget mirror skipped: no SW record for owning chat '
                    + (_wp.chatId || chatId) + ' (widget ' + _wp.id + ')');
            } else {
                if (!_wpChat.widgets) _wpChat.widgets = [];
                // Upsert by id. html_widget creation sends a brand-new widget (id absent
                // -> append). edit_html now re-sends the SAME id with updated html/
                // contentVersion; pushing unconditionally would DUPLICATE the widget and
                // leave the stale copy first, so getWidgetById / the ?widget= deep-link
                // temp tab (take_screenshot) would still read the OLD html. Update in
                // place so the SW's authoritative chat — and its diff-save rewrite —
                // carries the post-edit html.
                var _wpIdx = _wpChat.widgets.findIndex(function(w) { return w && w.id === _wp.id; });
                if (_wpIdx !== -1) {
                    if ((_wp.contentVersion || 0) > (_wpChat.widgets[_wpIdx].contentVersion || 0))
                        _wpChat.widgets[_wpIdx] = Object.assign({}, _wp, { msgIndex: _wpChat.widgets[_wpIdx].msgIndex });
                }
                else _wpChat.widgets.push(_wp);
            }
            delete result._widget_persist;
        }
        // Chats no longer store a linked tab (tab_id is explicit on every browser
        // action). Defensively strip the retired marker so it never reaches the model.
        if (result._target_tab_persist !== undefined) delete result._target_tab_persist;
        // #16: update_action_state ran on the page (read-only chat mirror);
        // apply its "this chat has a progress card" stamp to the authoritative
        // chat so the agent loop's progress nudge stays quiet. Strip the
        // marker so it never reaches the model / the persisted tool row.
        if (result._progress_card_persist != null) {
            chats[chatId]._progressCardAt = result._progress_card_persist;
            delete result._progress_card_persist;
        }
        // A SUB-AGENT's update_action_state progress card. The page-side tool
        // attached the normalized snapshot to its result (its chats/SubAgents
        // globals are read-only mirrors); persist it here in the SW — the
        // authoritative writer — onto the registry record (agent_status
        // exposes it to the parent) and the parent chat's sub_report card
        // (renderSubReport draws the live tasks checklist). Strip the marker
        // so it never reaches the model / the persisted tool result row.
        if (result._sub_action_state) {
            try {
                if (typeof SubAgents !== 'undefined' && SubAgents.recordActionState) {
                    SubAgents.recordActionState(chatId, result._sub_action_state);
                }
            } catch (_) { /* never fail the tool result over a progress mirror */ }
            delete result._sub_action_state;
        }
        // Page-side tools (prompt_user, show_action_button) that push a
        // custom-role message into chat.messages need it mirrored to the SW
        // so the SW's snapshot doesn't wipe it. Splice the message in just
        // before the tool_result slot (or placeholder) for this toolCallId.
        if (result._message_persist && chats[chatId].messages) {
            var msgs = chats[chatId].messages;
            var mp = result._message_persist;
            // MP-3: prompt_user rows are now ALSO seeded at dispatch time
            // (_swSeedPromptRow), so the resolve-time mirror must update the
            // existing row IN PLACE instead of splicing a duplicate. Never
            // downgrade an already-resolved row back to pending (a stale
            // pending object can arrive when a remote settle raced the
            // executor's own resolve).
            var existingIdx = -1;
            if (mp.role === 'prompt_user' && mp.promptId) {
                for (var xi = 0; xi < msgs.length; xi++) {
                    if (msgs[xi] && msgs[xi].role === 'prompt_user' && msgs[xi].promptId === mp.promptId) { existingIdx = xi; break; }
                }
            }
            if (existingIdx >= 0) {
                if (!(mp.status === 'pending' && msgs[existingIdx].status !== 'pending')) {
                    msgs[existingIdx] = mp;
                }
            } else {
                var insertIdx = -1;
                for (var mi = msgs.length - 1; mi >= 0; mi--) {
                    if (msgs[mi].role === 'tool' && msgs[mi].tool_call_id === toolCallId) {
                        insertIdx = mi;
                        break;
                    }
                }
                if (insertIdx >= 0) {
                    msgs.splice(insertIdx, 0, result._message_persist);
                } else {
                    msgs.push(result._message_persist);
                }
            }
            delete result._message_persist;
        }
    }
    return result;
};

// =============================================================
// Worker-side approval-prompt stub.
//
// The shared dispatcher calls requestProgrammaticToolApproval which
// lives in src/js/ui/150-tool-approval.js (page-only — DOM heavy).
// In offscreen we replicate just enough of that flow: check the
// permission, auto-approve 'allow'/'auto' (no confirm), and route
// 'ask' prompts to a panel via port (or park).
//
// This duplicates logic with ui/150-tool-approval.js — accepted for
// the offscreen case because that file is page-only and we can't
// share it. Keep them in sync if either evolves.
// =============================================================
if (typeof requestProgrammaticToolApproval !== 'function') {
    // The shared dispatcher loaded BEFORE this file references
    // requestProgrammaticToolApproval but doesn't call it at load
    // time — only at executeTool time. So a function declaration here
    // patches the binding before the first call.
    requestProgrammaticToolApproval = async function(toolName, args, options) {
        options = options || {};

        var methodOrAction = null;
        if (toolName === 'servicenow_api' && args && args.method) {
            methodOrAction = args.method.toUpperCase();
        } else if (toolName === 'manage_skill' && args && args.action) {
            methodOrAction = args.action;
        } else if (toolName === 'iframe_tool' && args && args.action) {
            methodOrAction = args.action;
        } else if (toolName === 'workspace' && args && args.action) {
            methodOrAction = args.action;
        } else if (toolName === 'local_folder' && args && args.action) {
            // write/mkdir on a REAL folder → 'write_local' (core/070 helper)
            methodOrAction = localFolderPermissionAction(args);
        } else if ((toolName === 'document' || toolName === 'widget_eval') && args && args.action) {
            // widget_eval {action:'list'} resolves to the read-ish
            // 'widget_eval:list' key (core/070 resolvePermissionKey) — must
            // match the page twin (ui/150-tool-approval.js) or the SW prompts
            // for a read the page auto-allows.
            methodOrAction = args.action;
        }

        // Resolve the target chat FIRST: "Allow for this chat" grants are keyed
        // by ROOT chat (core/070-permissions.js), so the lookup needs the
        // calling chat — options.chatId is set by the agent loop (chat.id) and
        // by widget/sandbox dispatches; activeStreamingChatId is the fallback
        // for top-level calls only. Nested callers (sandbox / widget bridge /
        // internal) never inherit another chat's "Allow for this chat" grants
        // or prompt there; without a chatId an 'ask' is refused below.
        var _swApNested = !!(options.fromSandbox || options.fromWidget || options.parentToolCallId);
        var targetChatId = options.chatId || (_swApNested ? null : activeStreamingChatId);
        var permissionKey = resolvePermissionKey(toolName, methodOrAction);
        // Instance tier is looked up for the host the call TARGETS (core/070
        // getTargetedToolPermission). Fail safe if core/070 isn't loaded: an
        // explicit args.instance gets null (no-instance defaults), never the
        // active instance's tier.
        var _tp = (typeof getTargetedToolPermission === 'function')
            ? await getTargetedToolPermission(toolName, methodOrAction, targetChatId, args)
            : { permission: getToolPermission(toolName, methodOrAction, targetChatId,
                (args && args.instance != null && args.instance !== '') ? null : undefined), host: undefined };
        var permission = _tp.permission;
        // Concrete host for "Always allow" (undefined → connected at gate time).
        var permissionHost = (_tp.host === undefined && typeof getConnectedInstanceHost === 'function') ? getConnectedInstanceHost() : _tp.host;
        var displayName = getToolDisplayName(toolName, methodOrAction);

        var baseResult = { permission: permission, displayName: displayName, permissionKey: permissionKey };

        if (permission === 'disabled') {
            return Object.assign({ allowed: false, error: displayName + ' is disabled by user settings' }, baseResult);
        }
        // local_folder write/mkdir/delete on a registered READ-ONLY folder is
        // refused by the tool (READ_ONLY) — no prompt. Mirrors ui/150.
        if (toolName === 'local_folder' && (permission === 'ask' || permission === 'auto')
            && typeof lfIsReadOnlyWriteTarget === 'function'
            && (await lfIsReadOnlyWriteTarget(args))) {
            permission = 'allow';
            baseResult.permission = 'allow';
        }
        // web_fetch to the CONFIGURED GitHub REST base is agent-governed via
        // the `confirm` param (mirrors the page gate in ui/150-tool-approval.js).
        // Downgrade the DEFAULT 'ask' only; explicit user overrides aren't 'ask'.
        // NOT for tab_id (in-tab) calls: they keep the normal web_fetch approval.
        if (toolName === 'web_fetch' && permission === 'ask' && args && args.url
            && !(args.tab_id != null && args.tab_id !== '')
            && typeof isConfiguredGitHubApiUrl === 'function'
            && (await isConfiguredGitHubApiUrl(args.url))) {
            permission = 'auto';
            baseResult.permission = 'auto';
        }
        // chat_history on the caller's own chat or its continuation lineage runs
        // without a prompt (core/070 isOwnChatHistoryRead). Any 'ask' is downgraded:
        // a user-chosen 'ask' is stored exactly like the default. Mirrors ui/150.
        if (toolName === 'chat_history' && permission === 'ask'
            && typeof isOwnChatHistoryRead === 'function'
            && isOwnChatHistoryRead(args, targetChatId, options)) {
            permission = 'auto';
            baseResult.permission = 'auto';
        }
        if (permission === 'allow') {
            return Object.assign({ allowed: true }, baseResult);
        }
        if (permission === 'auto' && !(args && args.confirm === true)) {
            return Object.assign({ allowed: true }, baseResult);
        }

        if (!targetChatId && _swApNested) {
            return Object.assign({ allowed: false, code: 'CHAT_UNRESOLVED', error: displayName + ' needs approval, but the calling chat could not be identified (nested call without chatId); refusing to guess a chat.' }, baseResult);
        }
        // 'ask' (or 'auto' + confirm:true): check pre-existing approval
        // recorded in the chat by an earlier panel-side run. A row settled
        // 'session_allowed' ("Allow for this chat") for THIS toolCallId is an
        // approval of this exact call; the chat-wide grant itself was already
        // honoured above via getToolPermission(…, targetChatId).
        var toolCallId = options.toolCallId
            || ('prog_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9));
        var chat = chats[targetChatId];
        // C2-store B: a skeleton hides earlier approval rows — hydrate so a
        // recorded verdict for this toolCallId is honoured (not re-prompted).
        if (_sw120IsMsgSkeleton(chat) && typeof ensureChatPayloads === 'function') {
            try { await ensureChatPayloads(targetChatId); } catch (_eH) {}
            chat = chats[targetChatId];
        }
        if (chat && Array.isArray(chat.messages) && toolCallId) {
            for (var i = 0; i < chat.messages.length; i++) {
                var msg = chat.messages[i];
                if (msg.role === 'approval' && msg.toolCallId === toolCallId) {
                    if (!_swApprovalRowMatchesCall(msg, toolName, displayName, permissionKey, args)) {
                        // S1: id collision with a DIFFERENT call (sandbox ids
                        // are replayable) — never reuse its verdict; prompt
                        // fresh under a new id so _swSeedApprovalRow's
                        // idempotence can't swallow the new pending row.
                        toolCallId = toolCallId + '_r' + Date.now().toString(36) + Math.random().toString(36).substr(2, 5);
                        break;
                    }
                    if (msg.status === 'allowed' || msg.status === 'session_allowed' || msg.status === 'always_allowed') {
                        return Object.assign(_swApprovalVerdict(displayName, true, msg.userMessage, msg.userIntent), baseResult);
                    } else if (msg.status === 'denied') {
                        return Object.assign(_swApprovalVerdict(displayName, false, msg.userMessage, msg.userIntent), baseResult);
                    }
                    break;
                }
            }
        }

        // Need a fresh approval. Route to a connected panel; park if none.
        // The panel's approval-prompt code pushes an `approval` message
        // into the chat with status 'pending', and a follow-up message
        // resolves it once the user clicks. We poll the chat message
        // list for that resolution (same pattern the page-side uses).
        var port = pickExecutorPort();
        var approvalRequestId = 'approval_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
        var approvalPromise = new Promise(function(resolve, reject) {
            if (!port) {
                // SWM3F-3: no panel — PARK only. Do NOT register a
                // _pendingUIToolCalls entry here: a port:null entry is invisible
                // to every disconnect scan (they filter on entry.port) and would
                // leak until SW teardown. The parked entry carries resolve/reject;
                // replayParkedToolCalls re-registers a real pending entry (with a
                // live port) through the approval-prompt path once a panel connects
                // (see SWM3F-2).
                parkUIToolCall(targetChatId, approvalRequestId, '__approval_prompt__', {
                    displayName: displayName, args: _swRedactApprovalArgs(args), permissionKey: permissionKey,
                    permissionHost: permissionHost,
                    toolCallId: toolCallId, toolName: toolName,
                    widgetName: options.widgetName || null
                }, resolve, reject);
                return;
            }
            // Port exists — register the pending entry so exec-approval-prompt-result
            // resolves it, and so _unregisterPanel(port) can see it when THIS panel
            // disconnects before the user answers (without it the entry is invisible
            // to the disconnect scan and `await approvalPromise` hangs forever).
            // `name` is intentionally left UNSET so _unregisterPanel takes its
            // clean-reject branch — an approval cannot be faithfully replayed as an
            // exec-tool.
            var _abEnvelope = {
                type: 'exec-approval-prompt',
                chatId: targetChatId,
                toolCallId: toolCallId,
                approvalRequestId: approvalRequestId,
                displayName: displayName,
                args: _swRedactApprovalArgs(args),
                permissionKey: permissionKey,
                permissionHost: permissionHost,
                toolName: toolName,
                // Forward the originating widget's name so the panel-side prompt
                // labels the notification correctly (mirrors the page-side path
                // where options flow into showToolApprovalPrompt directly).
                widgetName: options.widgetName || null
            };
            _pendingUIToolCalls[approvalRequestId] = {
                resolve: function(v) { resolve(v); },
                reject: function(e) { reject(e); },
                startedAt: Date.now(),
                port: port,
                chatId: targetChatId,
                // AB: approval marker + stashed envelope so 130-port-bridge can
                // rebind/re-park on primary disconnect and re-deliver to
                // late-connecting panels. `name` stays UNSET (see comment above).
                isApproval: true,
                toolCallId: toolCallId,
                envelope: _abEnvelope
            };
            // AB-1: seed the authoritative pending row BEFORE any port post —
            // per-port FIFO delivery means every panel merges the row (via the
            // chat-inlined messagesAppended) before its exec-approval-prompt
            // arrives, so showToolApprovalPrompt takes its REUSE path instead
            // of pushing a duplicate page-local row.
            _swSeedApprovalRow(targetChatId, {
                role: 'approval',
                toolName: displayName,
                actualToolName: toolName || displayName,
                args: args,
                permissionKey: permissionKey,
                permissionHost: permissionHost,
                toolCallId: toolCallId,
                status: 'pending'
            });
            // AB-3: fan out to ALL panels (approvals are pure UI, first verdict
            // wins); `port` stays PRIMARY for OS-notify + give-up-deny duties.
            _broadcastApprovalPrompt(_abEnvelope, port);
        });

        // If this call runs inside a background handle (options._handleId —
        // legacy plumbing), mark awaitingApproval so a handle snapshot shows the tool is
        // blocked on user input rather than slow network work. Mirrors the
        // page-side wiring in ui/150-tool-approval.js.
        if (options._handleId && typeof Handles !== 'undefined' && Handles.markAwaitingApproval) {
            Handles.markAwaitingApproval(options._handleChatId, options._handleId, true);
        }
        // RES-6: surface a sub's approval lifecycle to the registry —
        // 'requested' stamps pending_approvals / awaiting_approval for
        // agent_status + the sub-card badge (deliberately NO parent notice:
        // the user already sees the modal), and the verdict unwinds it
        // (denials push a lifecycle notice to the parent).
        var _subApprovalChat = !!(targetChatId && chats[targetChatId] && chats[targetChatId].isSubAgent
            && typeof SubAgents !== 'undefined' && SubAgents.onSubApprovalEvent);
        if (_subApprovalChat) {
            try { SubAgents.onSubApprovalEvent(targetChatId, 'requested', { displayName: displayName }); } catch (eN) {}
        }
        try {
            var approved = await approvalPromise;
            // RES-6: user verdict — stamps user_interactions.last_user_approval_at
            // and notifies the parent on denial.
            // A parked prompt that was cancelled/expired (cancelParkedToolCall —
            // e.g. PARKED_TOOL_MAX_LIFETIME_MS TTL with no panel ever connected)
            // is NOT a user verdict: nobody saw the prompt. Report it as a neutral
            // expiry, not as the STOP-on-denial instruction.
            var _apCancelled = !!(approved && approved.cancelled && !approved.allowed);
            if (_subApprovalChat) {
                try { SubAgents.onSubApprovalEvent(targetChatId, (approved && approved.allowed) ? 'approved' : (_apCancelled ? 'aborted' : 'denied'), { displayName: displayName }); } catch (eN2) {}
            }
            // Option D: the verdict may carry the user's note / intent; fall
            // back to the settled row (stamped by _swSettleApprovalRow).
            var _apMsg = approved && approved.userMessage, _apIntent = approved && approved.userIntent;
            if (!_apMsg && !_apIntent && toolCallId && chats[targetChatId] && Array.isArray(chats[targetChatId].messages)) {
                var _apMsgs = chats[targetChatId].messages;
                for (var _api = _apMsgs.length - 1; _api >= 0; _api--) {
                    var _apRow = _apMsgs[_api];
                    if (_apRow && _apRow.role === 'approval' && _apRow.toolCallId === toolCallId) {
                        _apMsg = _apRow.userMessage; _apIntent = _apRow.userIntent; break;
                    }
                }
            }
            if (approved && approved.allowed) {
                return Object.assign(_swApprovalVerdict(displayName, true, _apMsg, _apIntent), baseResult);
            }
            if (_apCancelled) {
                return Object.assign({
                    allowed: false,
                    expired: !!approved.expired,
                    reason: approved.expired ? 'approval_timeout' : 'approval_cancelled',
                    error: displayName + ' approval request ' + (approved.expired ? 'expired' : 'was cancelled') + ' with no user response (' + (approved.cancelReason || 'no reason') + '). This is not a user denial — the user never saw the prompt; you may ask again / retry the call if it is still relevant.'
                }, baseResult);
            }
            return Object.assign(_swApprovalVerdict(displayName, false, _apMsg, _apIntent), baseResult);
        } catch (e) {
            // RES-6: prompt aborted (panel disconnect etc.) — not a user verdict;
            // just release the pending-approval episode counter.
            if (_subApprovalChat) {
                try { SubAgents.onSubApprovalEvent(targetChatId, 'aborted', { displayName: displayName }); } catch (eN3) {}
            }
            return Object.assign({ allowed: false, error: 'Approval prompt error: ' + (e && e.message ? e.message : String(e)) }, baseResult);
        } finally {
            if (options._handleId && typeof Handles !== 'undefined' && Handles.markAwaitingApproval) {
                Handles.markAwaitingApproval(options._handleChatId, options._handleId, false);
            }
        }
    };
}
