// =============================================================
// Sub-Agent Registry — Phase 2 of the Sub-Agent Architecture spec.
//
// A sub-agent is a background chat (chat.isSubAgent = true) running its own
// agent loop in service of a parent chat. The parent spawns it with
// `spawn_sub_agent`, gets a handle back, and either awaits the result
// (`await_handle`) or fires-and-forgets. The sub does its work in isolation
// (its own context window) and pushes a distilled summary back via
// `report_to_parent`, which resolves the spawn handle.
//
// What lives in this file:
//   • SubAgents.spawn / get / list / stop / sleep / wake / message
//   • report_to_parent dispatch (sub → parent inbox + handle resolution)
//   • Worker pool — a shared 2-slot scheduler that caps concurrent sub
//     `runAgent` invocations. Excess spawns are queued.
//   • Inbox semantics — pending messages drain into the sub's next user
//     turn when it wakes.
//   • IndexedDB persistence — every state mutation re-puts the record so
//     crash/reload recovery is possible.
//
// What lives elsewhere:
//   • The 7 sub-agent tool definitions: src/js/core/080-tools.js
//   • Tool dispatch arms (server-side): src/js/tools/020-tool-execution.js
//   • System-prompt preamble appending: src/js/core/110-system-prompt.js
//     (preamble lives here as SUB_AGENT_PREAMBLE; the prompt module reads it.)
//   • Spawn-handle settlement on natural runAgent end: src/js/app/030-agent-loop.js
//   • Sidebar breadcrumb / Workers strip: src/js/ui/170-chat-management.js
//
// Pool behavior:
//   • Pool limits are PER CONNECTION GROUP (Orchestrator §5) and ADAPTIVE:
//     each group starts at its static limit (SUBAGENT_POOL_SIZE, or
//     SUBAGENT_POOL_SIZE_RELAXED for pinned endpoints) and moves by AIMD on
//     LLM signals (poolReportLLMOutcome); quota exhaustion pauses the group
//     instead. SUBAGENT_POOL_GLOBAL_MAX still caps the total.
//   • spawn_sub_agent always creates the record + chat immediately. If
//     there is a free slot, it kicks runAgent(chatId) now; otherwise the
//     sub stays in `running` state but its loop has not been started — it
//     is in the pool's pending queue, waiting for a slot.
//   • When a slot frees (sub goes sleeping/stopped/errored), the next
//     queued sub's runAgent fires.
//   • The pool is shared across all parent chats (round-robin parent
//     selection) so one chatty parent can't monopolize.
//
// Inbox semantics:
//   • Messages sent to a *running* sub are appended to chat.messages as a
//     synthetic user message immediately — the live runAgent loop picks
//     them up on its next turn.
//   • Messages sent to a *sleeping* sub queue in `inbox` and are drained
//     into a single combined user message on wake.
//   • Reports sent to a parent are NOT queued — they land directly in the
//     parent chat's messages as a `sub_report` row (a new message role,
//     rendered as a styled callout). Parent reads them as transcript
//     history; the spawn handle carries the structured payload.
// =============================================================

// ---------- Constants ----------

var SUBAGENT_POOL_SIZE          = 2;
// ───── Per-provider pool sizing (Orchestrator §5) ─────────────────
// SUBAGENT_POOL_SIZE=2 exists because PARALLEL FRONTIER LOOPS on the same
// Anthropic-OAuth connection trip the account-level concurrent-request cap
// (429s) — but small OpenRouter-routed models don't share that ceiling.
// The effective limit is therefore PER CONNECTION GROUP (_poolGroupFor):
//   • Anthropic-OAuth-backed subs (provider.isClaudeOAuth / apiKey 'oauth')
//     share one group capped at SUBAGENT_POOL_SIZE (the empirical safe 2).
//   • Every other provider groups by its resolved endpoint URL, capped at
//     SUBAGENT_POOL_SIZE_RELAXED per endpoint.
//   • Unknown/unresolvable provider → the conservative OAuth group (2).
// A hard global ceiling (SUBAGENT_POOL_GLOBAL_MAX) bounds total parallelism
// regardless of how many distinct groups are active.
var SUBAGENT_POOL_SIZE_RELAXED  = 4;
var SUBAGENT_POOL_GLOBAL_MAX    = 6;
// Adaptive (AIMD) bounds: per-group ceiling, success streak for +1, and the
// rate-limit-free window required before growing.
var SUBAGENT_POOL_CEILING       = 8;
var SUBAGENT_POOL_AIMD_STREAK   = 5;
var SUBAGENT_POOL_AIMD_QUIET_MS = 60000;
var SUBAGENT_POOL_AIMD_DECREASE_GAP_MS = 5000;
// Quota pause with no known reset: re-probe after this long (one sub starts,
// re-pauses on another quota error) so a group can never stay stuck forever.
var SUBAGENT_POOL_QUOTA_FALLBACK_MS = 15 * 60 * 1000;
// Worker-saturation policy (system prompt "WORKER SATURATION" rule): context
// occupancy is measured against the SAME assumed window for EVERY sub,
// REGARDLESS of the actual model behind its tier. Deliberate: the agent
// never sees model/provider names (so it can't reason about real windows)
// and the threshold stays stable across tier escalations. The window is the
// user-editable global setting (default 200k) resolved via
// getAssumedContextTokens in core/030-config.js — 030 loads before this
// file in BOTH bundles, and _subAssumedContextTokens() reads it at call
// time with a hard 200k fallback.
function _subAssumedContextTokens(chatId) {
    return typeof chatContextLimit === 'function' ? chatContextLimit(typeof chats !== 'undefined' && chats[chatId]) : ((typeof getAssumedContextTokens === 'function') ? getAssumedContextTokens() : 200000);
}
var SUBAGENT_SATURATION_RATIO       = 0.5;
// #3 (Phase 4, flag P4_SUB_SATURATION_HARDSTOP): a sub at >= HARDSTOP_PCT of
// its assumed window gets ONE mandatory `_saturationHardStop` context row;
// if it still has not reported after GRACE_TURNS further assistant turns the
// app auto-reports need_input on its behalf (app/030-agent-loop.js
// maybeSubSaturationHardStop). One turn only: little context is left at 90%. Read with typeof guards in the loop.
var SUBAGENT_HARDSTOP_PCT           = 90;
var SUBAGENT_HARDSTOP_GRACE_TURNS   = 1;
var SUBAGENT_DEFAULT_SUMMARY_KB = 4;
// #15: spawn arg `summary_cap_kb` overrides the per-sub report summary cap.
// Item 6: literal-newline normaliser for sub → parent text (report_to_parent
// summary, agent_message content, update_action_state output). CRLF → LF;
// a double-escaped text (NO real newline and at least 2 literal "\n") is
// unescaped. Same rule as the render-side _subRenderNewlines in
// ui/175-sub-agent-ui.js (this file also runs in the SW, where 175 is absent).
function _subNormalizeNewlines(t) {
    var s = String(t == null ? '' : t).replace(/\r\n?/g, '\n');
    if (s.indexOf('\n') === -1 && s.split('\\n').length - 1 >= 2) {
        s = s.replace(/\\r\\n|\\n/g, '\n');
    }
    return s;
}

// F5: cap `s` at `capBytes` REAL UTF-8 bytes (TextEncoder), marker included.
// Cuts on a code-point boundary (never a lone surrogate) and closes an open
// ``` fence before appending `marker`. Unchanged when it already fits.
function _subUtf8Len(x) {
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(x).length;
    var n = 0;
    for (var i = 0; i < x.length; i++) {
        var c = x.charCodeAt(i);
        if (c < 0x80) n += 1;
        else if (c < 0x800) n += 2;
        else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < x.length && (x.charCodeAt(i + 1) & 0xFC00) === 0xDC00) { n += 4; i++; }
        else n += 3;
    }
    return n;
}
function _subCapUtf8(s, capBytes, marker) {
    s = String(s == null ? '' : s);
    marker = String(marker || '');
    // 1b: a missing / non-numeric cap means NO cap (a NaN budget used to
    // copy the whole text and still append the marker).
    if (!Number.isFinite(capBytes) || _subUtf8Len(s) <= capBytes) return s;
    var budget = Math.max(0, capBytes - _subUtf8Len(marker) - 4); // 4 = '\n```'
    var out = '', used = 0;
    for (var i = 0; i < s.length; ) {
        var cp = s.codePointAt(i);
        var w = (cp < 0x80) ? 1 : (cp < 0x800) ? 2 : (cp < 0x10000) ? 3 : 4;
        if (used + w > budget) break;
        var ch = String.fromCodePoint(cp);
        out += ch; used += w; i += ch.length;
    }
    if (((out.match(/^[ \t]*```/gm) || []).length % 2) === 1) out += '\n```';
    return out + marker;
}

// Item 8: spawn names are free text but they are interpolated into the
// model-visible notices (`Sub-agent "NAME" (ID) …`, `[sub-agent lifecycle]
// NAME (ID): …`) that the renderers parse back — strip quotes, parentheses,
// newlines and control characters, cap at 80 code points, fall back to the id.
function _subSanitizeName(name, fallback) {
    var s = String(name == null ? '' : name)
        .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029"()]/g, ' ')
        .replace(/\s+/g, ' ').trim();
    var cps = Array.from(s);
    if (cps.length > 80) s = cps.slice(0, 80).join('').trim();
    return s || String(fallback || '');
}

// Integer KB, clamped to [1, 16]; anything non-numeric falls back to the
// default. Exposed on the registry for tests / agent_status.
function _subSummaryCapBytes(kb) {
    if (kb == null || kb === '') return SUBAGENT_DEFAULT_SUMMARY_KB * 1024; // omitted (Number(null) would be 0 → 1 KB)
    var n = Number(kb);
    if (!Number.isFinite(n)) return SUBAGENT_DEFAULT_SUMMARY_KB * 1024;
    n = Math.floor(n);
    if (n < 1) n = 1;
    if (n > 16) n = 16;
    return n * 1024;
}
var SUBAGENT_MAX_ARTIFACTS      = 32;
// Soft cap on the inbox queue (sleeping sub). Older messages are dropped
// with a synthetic marker so a noisy parent/sibling can't grow the inbox
// without bound (every push persists to IDB).
var SUBAGENT_INBOX_CAP          = 50;
// Sweep frequency for the tombstone-GC pass (stopped/errored subs are
// kept SUBAGENT_TOMBSTONE_TTL_MS so the UI can show last_report, then
// deleted).
var SUBAGENT_IDLE_SWEEP_MS      = 60 * 1000;        // sweep frequency
// Settled-sub records GC: stopped/errored subs are kept around for this
// long so the UI can show "last_report" and the user can inspect the
// chat. After the grace period the record is deleted from IDB.
var SUBAGENT_TOMBSTONE_TTL_MS   = 60 * 60 * 1000; // 1h
// Sleeping (parked) subs that reported a result and were never woken again are
// abandoned: every sub that completes parks as state='sleeping' (so the parent
// CAN re-wake it), but the tombstone sweep above only reclaims stopped/errored
// records — so without an idle window the happy-path 'done' sub leaks its record
// + background chat row forever. Reclaim sleeping subs idle longer than this.
// Re-waking resets last_activity_at, so an actively-managed sub is never hit.
var SUBAGENT_SLEEP_TTL_MS       = 24 * 60 * 60 * 1000; // 24h idle (was 1h — a settled sub's registry record is cheap; transcripts are retired, never destroyed: see _retireOrDeleteSubChatRow)
// ACTIVE-CLASSIFY-F6b: age-out for records STUCK at state:'running'. The sweep
// below only reclaimed stopped/errored (tombstone TTL) and sleeping (sleep TTL)
// records — 'running' had NO expiry at all, so a record whose loop died without
// ever emitting a terminal event (SW killed mid-run, an exception on a path that
// never reaches _markErrored) stayed 'running' forever. That pins the OWNING
// chat into "Active Chats" indefinitely: chatHasRunningSubAgents (tools/120-
// actions.js, `_sr.state !== 'running'` → continue) → isChatBusy → the jobs
// dropdown's Active-vs-Done classification.
// TTL CHOICE (2h): a genuinely live sub refreshes last_activity_at on a ~1s-
// throttled heartbeat at EVERY tool call (onToolCallInSubAgent, called from
// tools/020-tool-execution.js and worker/120-tool-routing.js) and again on every
// report / wake / inbox message, so the longest legitimate gap for a live sub is
// one LLM turn plus one tool execution — minutes, not hours. 2h is therefore ~an
// order of magnitude above the real ceiling (deliberately conservative: a false
// age-out settles a parent's handle with an error, which is worse than a slow
// self-heal) while still being 2x the sleep/tombstone TTLs so a wedged record
// self-heals inside one browsing session instead of never. Fix 6a is the FAST
// path for the common case (page trusting stale IDB records); this is the
// backstop for a record genuinely stuck in the authoritative context.
var SUBAGENT_RUNNING_TTL_MS      = 2 * 60 * 60 * 1000; // 2h with no activity

// Default-denied nested-delegation tools. Sub-agents cannot spawn /
// stop / wake other subs unless the caller passes `allow_nested:true`
// at spawn time. Spec §8.4 "fork-bomb prevention" + Phase 5 ACL hardening.
var SUBAGENT_NESTED_DELEGATION_TOOLS = ['spawn_sub_agent', 'stop_sub_agent', 'wake_sub_agent'];
// Maximum allowed nesting depth. Hard ceiling on tree depth. Default 5
// levels (root → 5 descendants).
var SUBAGENT_MAX_DEPTH = 5;
// SPAWN FUSE (runaway-spawn incident): max ACTIVE same-name subs per parent
// chat — the last-resort cap that stops a replay loop at 3 instead of 92.
var SUBAGENT_SAME_NAME_FUSE = 3;

// ───── Standard worker-report template (Orchestrator §3) ─────────
// Default shape for report_to_parent's `data` when the parent did not pass
// an explicit output_schema at spawn. Documented in SUB_AGENT_PREAMBLE below
// so every worker structures its findings the same way; parents that need a
// custom shape still pass `output_schema` (which wins — the spawn-time
// injection in spawnSubAgent tells the sub to conform to it EXACTLY).
// Exposed as SubAgents.REPORT_SCHEMA for parents that want to pass it
// explicitly (e.g. to make it `required` in their own eyes).
var SUBAGENT_REPORT_SCHEMA = {
    type: 'object',
    properties: {
        task: { type: 'string', description: 'One-line restatement of the task as understood.' },
        findings: { type: 'string', description: 'The distilled result / answer, in markdown.' },
        evidence: { type: 'array', items: { type: 'string' }, description: 'Concrete pointers backing each claim: sys_ids, file paths + line numbers, URLs, record numbers.' },
        confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
        open_questions: { type: 'array', items: { type: 'string' } }
    },
    required: ['task', 'findings', 'confidence']
};

// ---------- Sub-agent preamble (appended to parent system prompt) ----------
// Used by src/js/core/110-system-prompt.js when the active chat is a sub-agent.
// Keep this short — every sub spends tokens on it.
var SUB_AGENT_PREAMBLE = [
    '',
    '------',
    '',
    'You are a sub-agent.',
    '',
    'A parent agent spawned you for focused, context-heavy work in your own context window, keeping its own lean. Your task is in the first user message.',
    '',
    'Your role: you are the worker — do the substantive work yourself, inline, and report; do not orchestrate or delegate. Any orchestration/delegation policy above (e.g. in a custom system prompt) is your parent\'s job, not yours. spawn_sub_agent / stop_sub_agent / wake_sub_agent are denied unless the parent passed `allow_nested:true`; you may only stop/wake/message your own descendants (enforced server-side).',
    '',
    'Rules:',
    '- Verify directly — you are the executor: confirm the end state yourself (read the record back, re-run the query, screenshot if browser tools are in your roster) and include that evidence in your report.',
    '- Keep a progress card with `update_action_state` (state + `tasks`); it is mirrored live onto your card in the parent chat and exposed via `agent_status`.',
    '- Need parent input mid-task? `report_to_parent({status:"need_input", ...})` settles the parent\'s handle and parks you until it wakes you with instructions.',
    '- Plan-approval gate: a report proposing further work beyond your task goes out as `status:"need_input"`; wait for approval — never self-approve and continue.',
    '- Idle and waiting? Call `sleep_self` to free your worker pool slot.',
    '- Visual results: if your task names the parent\'s widget (widget_id), patch that widget (html_widget action=patch) as results arrive instead of creating a new one; list the widget_id in `artifacts`. Structured content (tables, code, diffs, charts) goes through `display`; keep `summary` itself plain markdown so the parent can re-render it — never put `<!--display:…-->` placeholders in report_to_parent (they do not resolve in the parent chat); return the data/markdown instead.',
    '',
    'Reporting (`report_to_parent` — the parent sees only this, never your transcript):',
    '- Summarize; never echo raw tool output. `summary` is concise markdown (rendered to the user in the parent chat), ≤ 4 KB by default — the parent may set another cap via spawn `summary_cap_kb` (1–16 KB); longer summaries are truncated by the registry.',
    '- `data`: unless your task declares an "Expected output schema" (which wins), use {task, findings, evidence: [...], confidence: "high"|"medium"|"low", open_questions: [...]} — task = one-line restatement of what you understood, findings = the distilled result, evidence = concrete pointers per claim (sys_ids, file paths + line numbers, URLs), open_questions = what you could not resolve.',
    '- Put larger payloads in `artifacts` (doc_ids, file_ids), never long lists/dumps in `summary`; only if a result is too long for `summary`/`data`, stage it in a `chat`-scoped smart doc (`document` scope:"chat" — your parent can read it) and list its doc_id in `artifacts`. Never create `shared` documents unless the user or your task explicitly asks for one.',
    '- Handoffs: never write a handoff/handover document. If you stop early (context limit, blocked), the handover — what is done, what is left, exact next steps — goes in the report itself; the parent seeds any successor from it.',
    '- Context limits: the app sends context-limit messages as separate messages in this chat, never inside tool results. When one arrives, follow it: stop and call `report_to_parent`.',
    '- The parent is blocked on your report: stay focused and brief, and return `status:"done"` as soon as the task is genuinely complete.'
].join('\n');

// ---------- Module state ----------

// In-memory mirror of the IDB store. Keyed by agent_id. Single source of
// truth during a session; persisted to IDB on every mutation.
var _subAgents = Object.create(null);

// SAGF-1: the chat id the user is currently viewing, threaded page→SW via a
// `focus-chat` envelope (SubAgents.setFocusedChat). In the SW `currentChatId`
// is permanently null, so the GC paths consult THIS instead to avoid deleting
// a tombstone / abandoned-sleep transcript the user is actively reading.
var _focusedChatId = null;
// SWM2-F2: focus keyed by panel/port. Multiple panels can each view a different
// chat; a single scalar is last-writer-wins, so a 2nd panel's focus would clobber
// the 1st's and the 1st's viewed transcript would be GC'd. Track per-port focus so
// the GC guards skip a chat focused by ANY live panel. _focusedChatId remains the
// backward-compatible single/default focus (used when setFocusedChat is called
// without a portKey) so single-panel behavior is unchanged.
var _focusedChatByPort = Object.create(null);
var _focusSignalReceived = false; // SWM2-T2: true once ANY focus-chat (set OR clear) arrives from a live panel — distinguishes boot/restart-unknown (defer GC) from deliberately-cleared focus on a non-chat view (GC may run). Resets on SW restart (module re-eval).
// SWM2-F1(A): true when ANY focus signal is known (default scalar set, or some port
// reported a focused chat). When NOTHING is known — at SW boot / right after a
// restart, before the page re-posts focus-chat — the GC paths DEFER rather than risk
// reclaiming the transcript the user is actually viewing (the SW's currentChatId is
// permanently null, so it is no signal). Mirrors loadAllSubAgents' B7 deferral.
function _isFocusEstablished() {
    if (_focusedChatId) return true;
    for (var _pk in _focusedChatByPort) { if (_focusedChatByPort[_pk]) return true; }
    return _focusSignalReceived; // SWM2-T2: once a panel has reported focus (even a clear), trust it instead of forever deferring GC
}
// SWM2-F2: true when chatId is the focused chat of the default scalar OR of any live
// panel. The GC guards use this so no panel's viewed transcript is reclaimed.
function _isChatFocusedByAnyPanel(chatId) {
    if (!chatId) return false;
    if (_focusedChatId && _focusedChatId === chatId) return true;
    for (var _pk2 in _focusedChatByPort) { if (_focusedChatByPort[_pk2] === chatId) return true; }
    return false;
}
// F2: number of connected panels (i.e. live transcript viewers). The SW port
// bridge (src/js/worker/130-port-bridge.js) tracks every connected panel port in
// the shared-scope global _swPanelPorts (a Set); other worker-bundle files such as
// src/js/worker/120-tool-routing.js already reference it the same bare, typeof-
// guarded way, confirming it is reachable from here at runtime in the SW bundle.
// Returns -1 when NOT reachable (e.g. the page bundle, where the GC paths are
// gated off anyway) so callers fall back to the pre-F2 focus-only behavior.
// Why this matters: #309's clearFocusedChatForPort latch reset makes
// _isFocusEstablished() return false once the last panel disconnects, which froze
// ALL tombstone / abandoned-sleep GC during headless background runs (panel
// closed). GC is in fact SAFE when zero panels are connected — no transcript is
// being viewed — so the gates below only DEFER when a panel IS connected but its
// focus is still unknown (a transient reconnect gap).
function _connectedPanelCount() {
    try {
        if (typeof _swPanelPorts !== 'undefined' && _swPanelPorts && typeof _swPanelPorts.size === 'number') {
            return _swPanelPorts.size;
        }
    } catch (e) { /* not reachable from this bundle */ }
    return -1;
}

// Worker pool: { running: Set<agent_id>, queue: agent_id[] }. running tracks
// which subs currently have an active runAgent loop. queue holds subs whose
// records were created but who haven't been started yet because the pool was
// full at spawn time.
var _subPool = { running: Object.create(null), queue: [] };
// Adaptive per-group pool state (in-memory; see poolReportLLMOutcome).
var _subPoolDyn = Object.create(null);
var _subPoolDrainTimer = null;
var _subPoolDrainAt = 0;

// Listeners notified on any sub-agent state change. UI components register
// here to re-render the Workers strip / sidebar breadcrumb.
var _subAgentListeners = [];

// True once loadAllSubAgents has successfully drained the IDB store into
// the in-memory map. SYMPTOM this fixes: an MV3 SW restart re-evaluates the
// bundle with an EMPTY `_subAgents`; the port bridge's hello envelope then
// shipped `SubAgents.listAll()` (= []) as the "authoritative" snapshot and
// the page's full-replace applySubAgentSnapshot WIPED its own correctly
// IDB-loaded mirror. The bridge (src/js/worker/130-port-bridge.js) now
// consults SubAgents.isLoaded() and sends null until hydration completes.
var _subAgentsLoaded = false;

// ---------- Persistence ----------

// N1: this realm's registry boot time (bundle evaluation = SW / page boot).
// A record whose last_report.at / last_activity_at is at or after it was
// touched in THIS session (see _isLiveThisSession).
var _subRegistryBootAt = Date.now();
// A2: agent_ids whose persisted _retry_delayed_until stamp loadAll cleared
// (the retry timer died with the SW) — the boot scan re-queues them.
var _subBootRetryDelayed = Object.create(null);

// N1: live in THIS session = spawn deferred, pool slot or queue position, OR
// touched/reported after this realm booted. A sub that reported this session
// has consumed its deferred and released its slot, yet its in-memory record
// is the newest truth — the boot scan must never rewrite (and persist) it.
function _isLiveThisSession(r) {
    if (!r) return false;
    if ((r.spawn_handle_id && _spawnDeferreds[r.spawn_handle_id])
        || _subPool.running[r.agent_id] || _subPool.queue.indexOf(r.agent_id) >= 0) return true;
    var lr = r.last_report;
    if (lr && typeof lr.at === 'number' && lr.at >= _subRegistryBootAt) return true;
    return typeof r.last_activity_at === 'number' && r.last_activity_at >= _subRegistryBootAt;
}

function _subPersistRetryable(e) {
    if (e && e.name === 'TransactionInactiveError') return true;
    if (typeof _isDbConnectionError === 'function') return _isDbConnectionError(e);
    return !!(e && (e.name === 'InvalidStateError' || e.name === 'AbortError' || e.name === 'UnknownError'));
}

// One put, resolved on tx.oncomplete (COMMITTED), rejected on a sync throw,
// onerror or onabort.
function _subAgentsPersistOnce(record) {
    return openDatabase().then(function(database) {
        return new Promise(function(resolve, reject) {
            var tx;
            try {
                tx = database.transaction(['sub_agents'], 'readwrite');
                tx.objectStore('sub_agents').put(record);
            } catch (e) { reject(e); return; }
            var _abortErr = function() {
                if (tx.error) return tx.error;
                var e = new Error('sub_agents transaction aborted'); e.name = 'AbortError'; return e;
            };
            tx.oncomplete = function() { resolve(true); };
            tx.onabort = function() { reject(_abortErr()); };
            tx.onerror = function() { reject(_abortErr()); };
        });
    });
}

// N1: resolves true once the row COMMITTED, false on failure — never rejects,
// so the ~40 fire-and-forget callers stay safe. PREVIOUSLY this resolved
// before commit, had no oncomplete/onabort, never retried and swallowed every
// error, so post-report writes could vanish silently on the churned SW
// connection. A dead/closing connection or aborted transaction drops the
// cached connection and retries ONCE with the CURRENT in-memory record (never
// an older snapshot; a record removed meanwhile is not resurrected). Other
// failures and a failed retry are logged.
function _subAgentsPersist(record) {
    if (typeof openDatabase !== 'function' || !record) return Promise.resolve(false);
    var aid = record.agent_id;
    return _subAgentsPersistOnce(record).catch(function(e) {
        if (!_subPersistRetryable(e)) {
            console.warn('[sub-agents] persist failed for ' + aid + ' (not retryable) — record not saved', e);
            return false;
        }
        var cur = aid ? _subAgents[aid] : record;
        if (!cur) {
            console.warn('[sub-agents] persist failed for ' + aid + ' and the record is gone — not retried', e);
            return false;
        }
        console.warn('[sub-agents] persist hit a dead connection for ' + aid + ' — reopening and retrying once', e);
        try { if (typeof releaseIdleDbConnection === 'function') releaseIdleDbConnection(); } catch (_) { /* best-effort */ }
        return _subAgentsPersistOnce(cur).catch(function(e2) {
            console.warn('[sub-agents] persist retry failed for ' + aid + ' — record not saved', e2);
            return false;
        });
    });
}

function _subAgentsDeleteFromDB(agentId) {
    if (typeof openDatabase !== 'function') return Promise.resolve();
    return openDatabase().then(function(database) {
        try {
            var tx = database.transaction(['sub_agents'], 'readwrite');
            tx.objectStore('sub_agents').delete(agentId);
        } catch (e) { /* non-fatal */ }
    }).catch(function() { /* non-fatal */ });
}

async function loadAllSubAgents() {
    // Called at boot from src/js/core/120-init.js. Drains the IDB store
    // into the in-memory map AND restarts the pool for any sub that was
    // `running` at crash time.
    if (typeof openDatabase !== 'function') return;
    try {
        var database = await openDatabase();
        var tx = database.transaction(['sub_agents'], 'readonly');
        var req = tx.objectStore('sub_agents').getAll();
        await new Promise(function(resolve) {
            req.onsuccess = function() {
                var list = req.result || [];
                var now = Date.now();
                list.forEach(function(rec) {
                    // N1: in-memory wins (same rule as
                    // _rehydrateSubAgentRecordById). A record already in the map
                    // was created/touched in THIS session (spawned before the drain
                    // finished, reported, racing rehydrate, repeated loadAll) and
                    // is newer than this row — replacing it let the boot scan
                    // persist a stale pre-report snapshot over the post-report row.
                    if (!rec || !rec.agent_id || _subAgents[rec.agent_id]) return;
                    // GC tombstoned records past TTL.
                    // LEGACY-LEAK FIX: records from old builds have
                    // settled_at:null (only last_report was stamped), which made
                    // them immortal — this arm REQUIRED settled_at. Fall back to
                    // last_activity_at/created_at so terminal records always age
                    // out (registry record only; transcripts are retired, not
                    // deleted — see _retireOrDeleteSubChatRow).
                    var _tombTs = rec.settled_at || rec.last_activity_at || rec.created_at;
                    if ((rec.state === 'stopped' || rec.state === 'errored')
                        && _tombTs && (now - _tombTs) > SUBAGENT_TOMBSTONE_TTL_MS) {
                        // Only the authoritative (SW/headless) context may reclaim
                        // tombstones from IDB. The page bundle ALSO runs
                        // loadAllSubAgents() at boot; letting it delete the sub_agents
                        // record + background chat row races the SW's own persistence —
                        // the exact bug the runtime _idleSweepTick gating fixed but never
                        // applied here. The page just skips mirroring the expired
                        // tombstone (the SW GCs it and rebroadcasts the snapshot).
                        if (typeof Platform !== 'undefined' && Platform.isWorker !== true) return;
                        // SAGF-1: never GC a tombstone whose transcript the user is
                        // actively viewing. In the SW currentChatId is always null, so
                        // consult the page→SW-threaded _focusedChatId instead; defer
                        // reclamation to a later sweep once the user navigates away.
                        // SAGF-1 + B7: never GC a tombstone whose transcript the user
                        // is actively viewing. In the SW currentChatId is always null,
                        // so consult the page→SW-threaded _focusedChatId. At SW BOOT it
                        // may not be threaded yet (the page's focus-chat races this
                        // synchronous load), so only reclaim when focus is KNOWN and
                        // points at a DIFFERENT chat. When focus is unknown (null) or
                        // matches this record, do NOT delete — fall through to load the
                        // record so a later _idleSweepTick (after focus is established)
                        // reclaims it. Early-returning here instead would skip the load
                        // below, hide the tombstone from the sweep, and leak the IDB
                        // record + chat row forever.
                        // SWM2-F2: reclaim only when focus is ESTABLISHED and no live
                        // panel is viewing THIS record's transcript. (Pre-F2 this was a
                        // single-scalar check; the port-keyed map generalises it so a
                        // 2nd panel's focus can't be clobbered.) When focus is unknown
                        // (boot race) it falls through to load the record and defer to
                        // a later _idleSweepTick — same B7 deferral as before.
                        // F2: GC is also SAFE when ZERO panels are connected (no
                        // transcript is being viewed), even if focus is "unknown" —
                        // #309's latch reset on the last disconnect made focus look
                        // unknown forever during headless runs and froze this boot GC.
                        // Allow GC when (no panel connected) OR (focus established);
                        // _connectedPanelCount() returns -1 when unreachable, so the
                        // === 0 branch is false there and behavior matches pre-F2.
                        if ((_connectedPanelCount() === 0 || _isFocusEstablished()) && !_isChatFocusedByAnyPanel(rec.chat_id)) {
                            // Permanent-spinner guard: if the parent card is
                            // somehow still non-terminal, finalize it BEFORE the
                            // record vanishes — after GC the UI can no longer
                            // resolve a live state and would spin forever.
                            _finalizeSubAgentCard(rec, rec.last_report || { status: 'error', summary: '(sub-agent record expired before completing)', from: rec.agent_id, from_name: rec.name, at: now });
                            _subAgentsDeleteFromDB(rec.agent_id);
                            // Also reclaim the sub's background chat row, mirroring the
                            // idle sweep's cleanup (best-effort, guarded).
                            // RFC addendum §2.5.3 — AUTHORITY: the sub_agents record being
                            // reclaimed on the line above; its `agent_id` is the evidence
                            // (passed as evidence.agentId — here `rec.agent_id`; the idle
                            // sweep passes `aid`, which is the SAME value because
                            // _subAgents is keyed by agent_id, so the two sites are
                            // equivalent). Absence of rec.chat_id from THIS realm's
                            // `chats` map is NOT authority for anything: the SW map is
                            // adopt-only, so a sub's row this realm never adopted was
                            // never in it — those are exactly the rows the save-time
                            // absence-diff used to reap by inference. So the EXPLICIT
                            // delete is issued for rec.chat_id unconditionally, and the
                            // in-memory entry is dropped separately (only when present, so
                            // the map can't keep a stale entry). No saveChatsToStorage()
                            // dependency: the primitive re-reads the row inside its own
                            // transaction and checks isBackground/not-running on disk.
                            // TRANSCRIPT-PRESERVE (GC policy): garbage collection
                            // must never destroy user-visible history. Rows that
                            // still hold messages are RETIRED into plain history
                            // chats; only genuinely empty rows are deleted. Shared
                            // helper — same rule as the idle sweep and the orphan
                            // retry lane; 'failed' outcomes are remembered there.
                            if (rec.chat_id) _retireOrDeleteSubChatRow(rec.chat_id, rec.agent_id, 'boot GC');
                            return;
                        }
                        // else: focus unknown (boot race) or user is viewing this
                        // transcript — defer reclamation to the idle sweep.
                    }
                    // Backfill Phase-5 fields for records persisted before this
                    // upgrade. A legacy record has no `depth` / `root_chat_id`.
                    // Conservatively assume depth=1 (top-level) and root = parent
                    // chat — there were no nested subs in pre-Phase-5 builds, so
                    // this is correct for every legacy record.
                    if (rec.depth == null)         rec.depth = 1;
                    if (rec.root_chat_id == null)  rec.root_chat_id = rec.parent_chat_id;
                    // PR383-R2: _pending_approvals is persisted verbatim, but
                    // its only decrements are the live approval callbacks in
                    // worker/120-tool-routing.js. A SW kill mid-approval
                    // strands the counter >= 1 forever, leaving agent_status /
                    // the sub-card badge claiming a phantom approval. No
                    // approval modal survives a reboot — zero it at load.
                    rec._pending_approvals = 0;
                    rec.awaiting_approval = null;
                    // PR383-R5: a persisted retry-delay stamp can't survive a
                    // reboot either (its setTimeout died with the SW) — clear.
                    if (rec._retry_delayed_until) _subBootRetryDelayed[rec.agent_id] = true; // A2: re-queue at boot
                    delete rec._retry_delayed_until;
                    _subAgents[rec.agent_id] = rec;
                });
                resolve();
            };
            req.onerror = function() { resolve(); };
        });
        // Pre-offscreen architecture: any sub with state:'running' at reload was
        // orphaned because the handle map was in-memory and wiped. We marked them
        // errored so the parent's await_handle didn't hang on a vanished handle.
        //
        // Offscreen-host architecture (current): the agent loop runs in the SW
        // (sw-bundle.js, imported by background.js), which survives page reload.
        // Subs marked 'running' in IDB really ARE still running there, and their
        // spawn handles are still pending. The PAGE bundle running loadAll() must
        // NOT rewrite them — that lies about sub state in the workers strip and
        // races IDB writes with the SW's own persistence. Only the worker-runtime
        // copy of loadAll() is authorized to perform the orphan-rewrite (and only
        // on a true cold start, which it can detect via its own pool state).
        //
        // Gate: Platform.isWorker is set to true exclusively in
        // src/js/worker/000-runtime-globals.js (the first file of sw-bundle.js)
        // and is never defined in the page bundle. Same flag used by
        // 010-llm-streaming.js / 020-tool-execution.js / 140-skills-engine.js.
        var _isWorkerCtx = (typeof Platform !== 'undefined' && Platform.isWorker === true);
        if (_isWorkerCtx) {
            var _bootDecisions = [];
            for (var aid in _subAgents) {
                var r = _subAgents[aid];
                // Liveness guard: loadAll runs ASYNC at SW boot, so a sub spawned
                // in THIS session (panel reconnected fast, parent spawned before
                // the IDB drain finished) is also state:'running' in the freshly
                // read records — but it has a live spawn deferred / pool presence
                // and must NOT be rewritten as orphaned.
                // N1: a sub touched/reported this session also counts as live.
                // #1038 self-heal: un-park a sub a pre-fix boot parked on the
                // parent card's 'running' placeholder (it never reported) and
                // run it through the normal decision (→ re-queued when its
                // episode never started).
                if (_subBootIsPlaceholderPark(r) && !_isLiveThisSession(r)) {
                    r.state = 'running';
                    delete r.last_report;
                    delete r.report_collected;
                    if (typeof pausedChats !== 'undefined' && r.chat_id) delete pausedChats[r.chat_id];
                    _subAgentsPersist(r);
                }
                if (r.state === 'running' && !_isLiveThisSession(r)) {
                    _bootDecisions.push(_resumeOrOrphanSubAtBoot(r));
                }
            }
            // ZR-1: the resume-or-orphan decisions are async (they consult
            // the agent_runs checkpoint store) but MUST settle before the
            // handle rehydration below (_rehydrateSpawnHandle branches on
            // rec.state: 'running' → pending handle, terminal → pre-settled)
            // and before loadAll's promise resolves — 190-entry.js fires
            // resumeRunningCheckpoints only after the boot Promise.all that
            // includes loadAll, so awaiting here preserves the strict
            // decide-before-resume ordering the port bridge relies on.
            await Promise.all(_bootDecisions);
            // A2: start re-queued subs (never started / retry-delayed) once the
            // boot gate opens — runAgent needs the sub chat rows, which
            // loadChatsFromStorage hydrates concurrently with this loadAll.
            if (_subPool.queue.length) _subAfterBootReady(_drainPool);
        }
        // Handle rehydration (runs AFTER the resume-or-orphan decisions, so
        // every record is terminal/parked — pre-settled snapshot from
        // last_report — or live in THIS session (skipped by the
        // deferred/Handles guards inside _rehydrateSpawnHandle), or ZR-1
        // checkpoint-resumable ('running', pool slot claimed above): those
        // get a PENDING handle re-armed with a fresh deferred, settled by the
        // normal push paths once the resumed loop reports. SYMPTOM: handles are in-memory by
        // design (095-handle-registry.js), so after an MV3 SW restart the
        // parent's await_handle on a persisted spawn_handle_id
        // returned `unknown handle` and an already-produced report became
        // unreachable. spawn_handle_id + last_report ARE persisted — enough
        // to rebuild the handle under the SAME id. Gated to the
        // authoritative (SW/headless) context like the sweep above: the page
        // mirror must keep its _spawnDeferreds empty (see _idleSweepTick).
        if (_isWorkerCtx || typeof Platform === 'undefined') {
            for (var raid in _subAgents) {
                _rehydrateSpawnHandle(_subAgents[raid]);
            }
        }
        // Hydration succeeded — the hello snapshot gate may open (see
        // _subAgentsLoaded above), and panels connected during the drain
        // need a fresh snapshot broadcast (105-subagent-broadcast.js
        // listens on _notifyListeners).
        _subAgentsLoaded = true;
        _notifyListeners();
    } catch (e) {
        // ACTIVE-CLASSIFY-F6a: DEGRADED-BUT-SETTLED. This catch used to leave
        // _subAgentsLoaded === false for the ENTIRE SW session, and both
        // consumers are gated on it: the hello envelope
        // (src/js/worker/130-port-bridge.js, `SubAgents.isLoaded()` → sends
        // null) and the snapshot broadcast (src/js/worker/105-subagent-
        // broadcast.js, `if (!SubAgents.isLoaded()) return;`). With both gates
        // shut the page never got ANY snapshot, so it kept trusting its own
        // IDB-hydrated mirror — including records still marked state:'running'
        // from a previous session — and chatHasRunningSubAgents → isChatBusy
        // pinned the parent chat into "Active Chats" forever. Mark hydration
        // settled so the gates open: the SW then ships whatever it does have
        // (the drain loop may well have completed and thrown later, in the
        // boot-decision await or handle rehydration), and the page replaces
        // stale local state with the authoritative view instead of guessing.
        // TRADE-OFF (accepted): if the throw happened BEFORE the drain, the
        // snapshot is empty and the page mirror is cleared. That is the point —
        // an empty authoritative snapshot beats phantom 'running' records. The
        // records themselves are still safe in IDB and recoverable per-id via
        // _rehydrateSubAgentRecordById (see below) / resurrectSubAgent.
        console.error('[sub-agents] loadAllSubAgents failed — hydration marked SETTLED (degraded); serving/broadcasting the partial registry so the isLoaded() gates open', e);
        _subAgentsLoaded = true;
        try { _notifyListeners(); } catch (_) { /* listeners handle their own errors */ }
    }
    // Kick off the idle/tombstone sweeper now that the registry is loaded.
    _startIdleSweep();
}

// ZR-1: boot-time resume-or-orphan decision for a sub that was state
// 'running' when the SW died. PREVIOUS BEHAVIOR: unconditionally orphan-error
// the record — yet the sub's agent_runs checkpoint (written at every tool
// boundary by src/js/worker/110-agent-checkpoint.js, sub chats included) was
// still 'running', so the boot resume scan (resumeRunningCheckpoints,
// src/js/worker/130-port-bridge.js) restarted the loop anyway as a ZOMBIE:
// it burned tokens outside the _subPool cap and its eventual
// report_to_parent was rejected against the already-terminal record +
// pre-settled (errored) spawn handle. NEW BEHAVIOR: when a live
// ('running'/'parked') checkpoint exists, keep the record 'running' and
// claim a soft pool slot (mirrors resurrectSubAgent's over-cap-on-resume —
// by design) so the resume scan restarts the loop LEGITIMATELY:
// _rehydrateSpawnHandle then re-arms the parent's spawn handle as PENDING
// and the sub's eventual report settles it through the normal push paths.
// PAUSED-BY-PARENT (B1): a sub the user paused THROUGH its parent's Pause
// button (pauseDescendantsOfChat stamped rec.paused_by_parent_chat) has a
// 'paused' checkpoint and a persisted pausedByUser flag — it is neither live
// nor orphaned. Leave it paused: rebuild the in-memory _pausedByParentChat
// entry (the map itself does not survive the restart), keep the record
// 'running' so _rehydrateSpawnHandle re-arms the parent's handle as PENDING,
// and claim NO pool slot — the parent's eventual Resume re-queues it through
// resumeDescendantsOfChat exactly like a live-session resume.
// Only when no live checkpoint exists (sub was still QUEUED — never started,
// so runStarted never wrote one — or the checkpoint was already reaped) do we
// fall back to the orphan-error.
// readAgentCheckpoint is declared in the worker tier — present in the SW
// bundle (the only context that reaches this code; see the _isWorkerCtx
// gate at the call site) but guarded anyway for safety.
function _resumeOrOrphanSubAtBoot(rec) {
    var canRead = (typeof readAgentCheckpoint === 'function');
    var read = canRead
        ? Promise.resolve().then(function() { return readAgentCheckpoint(rec.chat_id); }).catch(function() { return null; })
        : Promise.resolve(null);
    return read.then(function(cp) {
        // NOTE: deliberately NO chats[rec.chat_id] check here — loadAll runs
        // inside the boot Promise.all CONCURRENTLY with loadChatsFromStorage,
        // so the chats map may not be hydrated yet and a presence check would
        // racily orphan a perfectly resumable sub. The chat-row check happens
        // in resumeRunningCheckpoints (130-port-bridge.js), which only runs
        // AFTER the whole boot Promise.all settles; its fallback for a
        // running record with a vanished chat row is SubAgents.markOrphaned.
        // ZR1-R2: rec.state was sampled in the loadAll loop BEFORE the async
        // checkpoint read. If a concurrent path settled the record during the
        // read (user stop via a fast panel reconnect, _markErrored), claiming
        // a slot now would leak it permanently (every release path already
        // ran) — and a record that went terminal must not be orphan-rewritten
        // either. A slot already claimed (e.g. a wake started the loop) means
        // the new owner manages it — stand down in both branches.
        if (rec.state !== 'running' || _subPool.running[rec.agent_id]) return;
        if (rec.paused_by_parent_chat && rec.chat_id) {
            if (!_pausedByParentChat[rec.chat_id]) {
                _pausedByParentChat[rec.chat_id] = { parentChatId: rec.paused_by_parent_chat, resumePending: false };
            }
            // The sub's own pausedByUser flag was persisted by
            // pauseDescendantsOfChat (chat-meta lane), so the boot resume scan
            // (resumeRunningCheckpoints) sees a paused chat and leaves the loop
            // alone. Deliberately NO lane write here: loadAll runs concurrently
            // with loadChatsFromStorage and the chats map may not be hydrated.
            return;
        }
        var resumable = !!(cp && (cp.status === 'running' || cp.status === 'parked'));
        if (resumable) {
            // Orchestrator §5: stamp the connection-group key (not `true`) so
            // per-group counting stays accurate across the soft over-cap.
            _subPool.running[rec.agent_id] = _poolGroupFor(rec).key; // soft over-cap on resume — by design
            rec.last_activity_at = Date.now();
            _subAgentsPersist(rec);
            return;
        }
        // A1/A2 read the sub transcript and the parent card, but loadAll runs
        // CONCURRENTLY with loadChatsFromStorage (worker/190-entry.js) — wait
        // (bounded) for the chats map, then re-check the ZR1-R2 stand-down.
        return _subBootWaitForChats().then(function() {
            if (rec.state !== 'running' || _subPool.running[rec.agent_id] || _subAgents[rec.agent_id] !== rec) return;
            // C2: a cold (skeleton) sub/parent chat reads as an empty
            // transcript / missing card — hydrate both first, then re-check.
            var _bh = _subBootHydrateChats(rec);
            if (!_bh) { _subBootDecideNonResumable(rec, cp); return; }
            return _bh.then(function() {
                if (rec.state !== 'running' || _subPool.running[rec.agent_id] || _subAgents[rec.agent_id] !== rec) return;
                _subBootDecideNonResumable(rec, cp);
            });
        });
    });
}

// Bounded wait for the SW chats hydration (_chatsHydrated, set by
// loadChatsFromStorage). Polls a flag — never awaits _swBootReady, which
// itself waits for loadAll (deadlock). Resolves true when hydrated (or no
// such flag in this realm), false on timeout. Never rejects.
var SUB_BOOT_CHATS_WAIT_MS = 8000;
function _subBootWaitForChats(maxMs) {
    var ready = function() { return typeof _chatsHydrated === 'undefined' || !!_chatsHydrated; };
    if (ready()) return Promise.resolve(true);
    var deadline = Date.now() + ((typeof maxMs === 'number') ? maxMs : SUB_BOOT_CHATS_WAIT_MS);
    return new Promise(function(resolve) {
        (function tick() {
            if (ready()) { resolve(true); return; }
            if (Date.now() >= deadline) { resolve(false); return; }
            setTimeout(tick, 50);
        })();
    });
}

// C2 cold-chat eviction: hydrate the sub + parent chats a boot decision
// reads (_subBootTranscriptEpisode, _subRecoverReportFromTranscript, the
// parent card in _subBootRecoverableReport). Returns null — NO extra hop,
// flag-off byte-identical — when neither is a skeleton, else
// Promise<void> (never rejects). A hydrate miss is logged; the caller's
// decision then sees the same empty transcript it did before C2.
function _subBootHydrateChats(rec) {
    var ids = [rec && rec.chat_id, rec && rec.parent_chat_id].filter(function(id) {
        return id && typeof chats !== 'undefined' && _subIsSkeleton(chats[id]);
    });
    if (!ids.length) return null;
    return Promise.all(ids.map(function(id) {
        return _subHydrateChat(id).then(function(live) {
            if (_subIsSkeleton(live)) console.warn('[sub-agents] boot: chat still evicted after hydrate', id, rec.agent_id);
        });
    })).then(function() {});
}

// Boot decision for a 'running' sub WITHOUT a live checkpoint.
// Returns 'parked' | 'requeued' | 'paused' | 'errored'.
function _subBootDecideNonResumable(rec, cp) {
    // A1: a sub that actually reported (persisted report, or one recoverable
    // from its transcript / terminal card) parks with it — checked BEFORE
    // the paused branch, since report_to_parent's own park leaves a
    // 'paused' checkpoint behind.
    var _bootRep = _subBootRecoverableReport(rec);
    if (_bootRep) { _subBootParkWithReport(rec, _bootRep); return 'parked'; }
    // A2: the current episode never ran (transcript ends on its user/wake
    // row — still QUEUED when the SW died; a queued wake keeps the previous
    // episode's stale checkpoint) or it was waiting out a transient-retry
    // delay (timer died with the SW) → re-queue; loadAll drains after the
    // boot gate. No transcript / an episode that already ran is NOT
    // re-run blindly (a lost post-finish persist must not replay the work).
    var _retryDelayed = !!_subBootRetryDelayed[rec.agent_id];
    delete _subBootRetryDelayed[rec.agent_id];
    if (_retryDelayed || _subBootTranscriptEpisode(rec).started === false) {
        if (_subPool.queue.indexOf(rec.agent_id) === -1) _subPool.queue.push(rec.agent_id);
        return 'requeued';
    }
    // A2: a 'paused' checkpoint (loop exited on a pause, e.g. the user
    // paused the sub chat) is neither live nor orphaned — same as the
    // paused_by_parent_chat branch: stay 'running', claim NO slot.
    if (cp && cp.status === 'paused') return 'paused';
    _orphanErrorSubAtBoot(rec);
    return 'errored';
}

// A1 + NEW-Z. PREVIOUSLY this errored every caller's sub unconditionally and
// told nobody: a sub whose report landed (but whose post-report persist was
// lost) settled the parent's handle with an orphan error, and a true orphan
// left the parent blind until it polled. NOW: a usable report → park as
// sleeping with it (handle pre-settles 'done'); otherwise error it AND tell
// the parent — durable pending wake (drainPendingWakes delivers it once chats
// load; the live wake helpers bail on !chats[pcid] at boot), or the passive
// notice for wake_parent:false. opts.silent (rehydrate-by-id path) skips the
// notice. Returns 'parked' | 'errored'.
function _orphanErrorSubAtBoot(rec, opts) {
    opts = opts || {};
    var _rep = _subBootRecoverableReport(rec);
    if (_rep) { _subBootParkWithReport(rec, _rep); return 'parked'; }
    rec.state = 'errored';
    rec.settled_at = Date.now();
    _subReleaseWorkspaceOwnership(rec);
    rec.last_report = rec.last_report || {
        status: 'error',
        summary: 'sub-agent orphaned by offscreen restart before completion',
        from: rec.agent_id,
        from_name: rec.name,
        at: rec.settled_at,
        _orphaned: true
    };
    _subAgentsPersist(rec);
    // Also finalize the parent-chat card (if the chats map is
    // already hydrated) so the orphaned sub doesn't keep a
    // spinner alive forever in the parent transcript.
    _finalizeSubAgentCard(rec, rec.last_report);
    if (!opts.silent) _subNotifyParentOfBootOrphan(rec);
    return 'errored';
}

// A1: the report a boot-orphaned 'running' sub already produced, or null.
// Sources, newest-truth first: (1) rec.last_report — unless registry-made
// (_orphaned/_synthesized), an error, or older than the current episode
// (rec.woken_at); (2) a successful report_to_parent in the sub transcript
// after its last user/wake row (the lost-report case); (3) the parent card's
// .report (saved by the hardened chats lane).
function _subBootRecoverableReport(rec) {
    if (!rec) return null;
    var since = rec.woken_at || 0;
    // Pre-upgrade guard: records saved before woken_at existed. When the
    // transcript shows a successful report BEFORE its last user/wake row and
    // none after it, this 'running' episode began with a wake after that
    // report — a persisted last_report / card report is the previous one.
    var staleEpisode = !rec.woken_at && _subBootTranscriptEpisode(rec).reportBeforeLastUser;
    var lr = rec.last_report;
    if (!staleEpisode && _subBootIsRealReport(lr) && (lr.at || 0) >= since) return lr;
    var tr = _subRecoverReportFromTranscript(rec);
    if (tr) return tr;
    if (staleEpisode) return null;
    var card = null;
    try { card = rec.parent_chat_id ? _findSubAgentCard(rec.parent_chat_id, rec.agent_id) : null; } catch (_) { card = null; }
    var cr = card && card.report;
    if (_subBootIsRealReport(cr) && (cr.at || 0) >= since) {
        var out = {};
        for (var k in cr) out[k] = cr[k];
        out.from = rec.agent_id; out.from_name = rec.name; out._recovered = true; out._recovered_from = 'card';
        return out;
    }
    return null;
}

// #1038: a report A1 may park with. report_to_parent only produces
// done|error|need_input (validated in reportToParent); 'error' never parks.
// Every spawn / wake seeds the parent card with a placeholder
// {status:'running', summary:''} — accepting it parked still-QUEUED subs as
// 'sleeping' at boot and pre-settled their handle 'done' with an empty summary.
function _subBootIsRealReport(r) {
    return !!(r && typeof r === 'object' && (r.status === 'done' || r.status === 'need_input')
        && !r._orphaned && !r._synthesized);
}

// #1038 self-heal: a record a pre-fix boot parked on the card placeholder
// (state 'sleeping', last_report.status 'running' recovered from the card).
// No real report ever has status 'running', so this cannot match a sub that
// actually reported. A record woken AFTER the placeholder (woken_at >
// placeholder at) ran a later episode and is legitimately sleeping — not
// healed. A queued wake that was bug-parked still heals: wake stamps
// woken_at BEFORE re-arming the card placeholder, so its at >= woken_at.
function _subBootIsPlaceholderPark(r) {
    var lr = r && r.last_report;
    return !!(r && r.state === 'sleeping' && lr && lr.status === 'running' && lr._recovered_from === 'card'
        && !((r.woken_at || 0) > (lr.at || 0)));
}

// Tool rows are {role:'tool', tool_call_id, name, content} (030
// recordToolResult); content is the serialized result — reportToParent
// returns {success:true, ok:true}; rejections carry success:false.
function _subToolResultOk(content) {
    var c = content;
    if (Array.isArray(c)) c = c.map(function(b) { return (b && typeof b.text === 'string') ? b.text : ''; }).join('');
    if (typeof c === 'string') {
        var s = c;
        try { c = JSON.parse(s); } catch (_) {
            // processed content may carry trailing text after the JSON body
            return /^\s*\{\s*"success"\s*:\s*true\b/.test(s) && !/"already_settled"\s*:\s*true/.test(s);
        }
    }
    return !!(c && typeof c === 'object' && c.success !== false && (c.success === true || c.ok === true) && !c.already_settled);
}

// A1/A2: shape of the sub transcript's CURRENT episode (rows after its last
// user/wake row). started: that episode produced assistant/tool rows (null =
// no transcript in this realm); reportBeforeLastUser: a successful
// report_to_parent exists BEFORE that user row (an earlier episode's).
function _subBootTranscriptEpisode(rec) {
    var out = { started: null, reportBeforeLastUser: false };
    var chat = (typeof chats !== 'undefined' && rec && rec.chat_id) ? chats[rec.chat_id] : null;
    var msgs = (chat && Array.isArray(chat.messages)) ? chat.messages : null;
    if (!msgs) return out;
    out.started = false;
    var i = msgs.length - 1;
    for (; i >= 0; i--) {
        var m = msgs[i];
        if (!m) continue;
        if (m.role === 'user') break;
        if (m.role === 'assistant' || m.role === 'tool') out.started = true;
    }
    for (var j = i - 1; j >= 0; j--) {
        var p = msgs[j];
        if (p && p.role === 'tool' && p.name === 'report_to_parent' && _subToolResultOk(p.content)) {
            out.reportBeforeLastUser = true;
            break;
        }
    }
    return out;
}

// Args of the assistant tool_call `callId` (report_to_parent) at or before idx.
function _subFindToolCallArgs(msgs, idx, callId) {
    for (var j = idx - 1; j >= 0; j--) {
        var a = msgs[j];
        if (!a || a.role !== 'assistant' || !Array.isArray(a.tool_calls)) continue;
        for (var k = 0; k < a.tool_calls.length; k++) {
            var tc = a.tool_calls[k];
            if (!tc || (callId && tc.id !== callId)) continue;
            var fn = tc.function || {};
            if ((fn.name || tc.name) && (fn.name || tc.name) !== 'report_to_parent') continue;
            var raw = (fn.arguments != null) ? fn.arguments : (tc.arguments != null ? tc.arguments : (tc.input != null ? tc.input : tc.args));
            if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch (_) { raw = null; } }
            return (raw && typeof raw === 'object') ? raw : null;
        }
    }
    return null;
}

// A1 lost-report recovery: scan the sub transcript from the end; a user row
// first means any older report belongs to an earlier (finished) episode.
function _subRecoverReportFromTranscript(rec) {
    var chat = (typeof chats !== 'undefined' && rec && rec.chat_id) ? chats[rec.chat_id] : null;
    var msgs = (chat && Array.isArray(chat.messages)) ? chat.messages : null;
    if (!msgs) return null;
    for (var i = msgs.length - 1; i >= 0; i--) {
        var m = msgs[i];
        if (!m) continue;
        if (m.role === 'user') return null;
        if (m.role !== 'tool' || m.name !== 'report_to_parent' || !_subToolResultOk(m.content)) continue;
        var args = _subFindToolCallArgs(msgs, i, m.tool_call_id);
        if (!args) return null;
        var capB = rec.summary_cap_bytes || _subSummaryCapBytes();
        return {
            status: (args.status === 'error' || args.status === 'need_input') ? args.status : 'done',
            summary: _subCapUtf8(_subNormalizeNewlines(String(args.summary || '')), capB,
                '\n…[truncated by registry: summary exceeded ' + capB + ' bytes]'),
            data: (args.data && typeof args.data === 'object') ? args.data : null,
            artifacts: Array.isArray(args.artifacts) ? args.artifacts.slice(0, SUBAGENT_MAX_ARTIFACTS) : [],
            from: rec.agent_id,
            from_name: rec.name,
            at: (typeof m.timestamp === 'number') ? m.timestamp : ((typeof m.createdAt === 'number') ? m.createdAt : Date.now()),
            _recovered: true,
            _recovered_from: 'transcript'
        };
    }
    return null;
}

// A1: boot-time park (mirrors _parkSubAgent minus the pool release — no slot
// is held at boot, and _releasePoolSlot would drain the pool before chats load).
function _subBootParkWithReport(rec, rep) {
    if (rep._recovered) rec.report_collected = false; // the parent never saw it
    rec.last_report = rep;
    rec.state = 'sleeping';
    rec.last_activity_at = Date.now();
    _subReleaseWorkspaceOwnership(rec);
    if (typeof pausedChats !== 'undefined' && rec.chat_id) pausedChats[rec.chat_id] = true;
    _subAgentsPersist(rec);
    _finalizeSubAgentCard(rec, rep);
}

// Run fn after the SW boot gate (chats + registry hydrated); immediate when
// there is no gate (page realm / tests). Never rejects.
function _subAfterBootReady(fn) {
    var gate = (typeof self !== 'undefined' && self && self._swBootReady && typeof self._swBootReady.then === 'function')
        ? self._swBootReady : Promise.resolve();
    return gate.then(function() { return fn(); }).catch(function(e) {
        console.warn('[sub-agents] post-boot step failed', e);
    });
}

// NEW-Z: tell the parent a boot orphan errored.
function _subNotifyParentOfBootOrphan(rec) {
    try {
        var pcid = rec && rec.parent_chat_id;
        if (!pcid) return false;
        if (rec.wake_parent === false) {
            _subAfterBootReady(function() { _postPassiveReportNotice(rec, rec.last_report, {}); });
            return 'passive';
        }
        if (typeof persistPendingWake !== 'function') return false;
        var headline = 'errored — orphaned by a service-worker restart before it reported (wake or resurrect it to retry)';
        // B2: the persisted wake row is model-visible -> same C1 reminder as _notifySubLifecycle.
        var text = _withWakeFinalReminder('[sub-agent lifecycle] ' + (rec.name || rec.agent_id) + ' (' + rec.agent_id + '): ' + headline, pcid);
        var meta = _subNoticeMeta('lifecycle', rec.agent_id, rec.name, rec.state, headline, text);
        persistPendingWake(pcid, text, rec.agent_id, { subNotices: [meta] });
        return 'pending_wake';
    } catch (e) {
        console.warn('[sub-agents] boot-orphan parent notice failed for', rec && rec.agent_id, e);
        return false;
    }
}

// REG-MISS-1: targeted single-record rehydration from the sub_agents IDB
// store — fallback when a lookup misses the in-memory map in the
// AUTHORITATIVE context (SW/headless). SYMPTOM this fixes: after an MV3 SW
// restart whose boot-time SubAgents.loadAll() was degraded (the 20s
// SW_LOADER_DEADLINE_MS race in worker/190-entry.js resolved null on a slow/
// wedged IDB open, or loadAll's own catch swallowed an openDatabase failure),
// `_subAgents` stays empty for the whole SW session while the records are
// still safely persisted in IDB — so wake_sub_agent returned "unknown
// agent_id" for a sub the Workers strip (page mirror, correctly hydrated
// from ITS OWN IDB read) still visibly renders as ERRORED/resurrectable.
// NOTE (ACTIVE-CLASSIFY-F6a): loadAll's catch no longer leaves isLoaded()
// false, so the page mirror is NO LONGER shielded from a degraded (possibly
// empty) snapshot — deliberately, because phantom 'running' records pinned the
// parent chat into "Active Chats" forever. This per-id rehydration is the
// recovery path for records the degraded snapshot dropped.
// Returns a Promise<record|null>:
//   • null — not persisted (genuinely unknown), past the tombstone TTL
//     (honor the GC contract: expired tombstones are NOT resurrectable),
//     non-authoritative context (page mirror is read-only), or IDB failure.
//   • record — normalized (same backfills as loadAllSubAgents), inserted
//     into `_subAgents`, spawn handle rehydrated, listeners notified.
function _rehydrateSubAgentRecordById(agentId) {
    var _authoritative = (typeof Platform === 'undefined') || (Platform.isWorker === true);
    if (!_authoritative || !agentId || typeof openDatabase !== 'function') return Promise.resolve(null);
    return openDatabase().then(function(database) {
        return new Promise(function(resolve) {
            try {
                var tx = database.transaction(['sub_agents'], 'readonly');
                var req = tx.objectStore('sub_agents').get(agentId);
                req.onsuccess = function() { resolve(req.result || null); };
                req.onerror = function() { resolve(null); };
            } catch (e) { resolve(null); }
        });
    }).then(function(rec) {
        // C2: the orphan branch below reads the sub transcript + parent card.
        var _bh = (rec && rec.state === 'running') ? _subBootHydrateChats(rec) : null;
        return _bh ? _bh.then(function() { return rec; }) : rec;
    }).then(function(rec) {
        if (!rec) return null;
        // Raced with a concurrent loadAll()/rehydrate — in-memory record wins
        // (it may carry newer live state than the persisted row we just read).
        if (_subAgents[agentId]) return _subAgents[agentId];
        var now = Date.now();
        // Honor the GC contract: an expired tombstone would have been reaped
        // at boot had loadAll succeeded — do not resurrect past the TTL.
        if ((rec.state === 'stopped' || rec.state === 'errored')
            && rec.settled_at && (now - rec.settled_at) > SUBAGENT_TOMBSTONE_TTL_MS) {
            return null;
        }
        // Same normalizations as loadAllSubAgents (legacy backfill + fields
        // that cannot survive a SW reboot).
        if (rec.depth == null)        rec.depth = 1;
        if (rec.root_chat_id == null) rec.root_chat_id = rec.parent_chat_id;
        rec._pending_approvals = 0;
        rec.awaiting_approval = null;
        delete rec._retry_delayed_until;
        // A persisted 'running' record reached ONLY via this fallback is a
        // pre-restart orphan: its loop died with the old SW, the boot resume
        // scan is long decided, and nothing holds a pool slot or deferred for
        // it. Mirror the boot orphan-rewrite (mark errored, resurrectable)
        // BEFORE handle rehydration so _rehydrateSpawnHandle pre-settles the
        // parent's handle from the terminal snapshot instead of re-arming a
        // pending handle nothing will ever settle.
        if (rec.state === 'running'
            && !_spawnDeferreds[rec.spawn_handle_id]
            && !_subPool.running[agentId] && _subPool.queue.indexOf(agentId) === -1) {
            _orphanErrorSubAtBoot(rec, { silent: true }); // NEW-Z: the lookup's caller handles it — no parent notice
        }
        _subAgents[agentId] = rec;
        _subAgentsPersist(rec);
        try { _rehydrateSpawnHandle(rec); } catch (_) { /* non-fatal — wake can still resurrect */ }
        _notifyListeners();
        return rec;
    }).catch(function() { return null; });
}

// Rebuild the Handles-registry entry for a persisted sub-agent record after
// an MV3 SW restart wiped the in-memory handle map. See the loadAllSubAgents
// call site for the symptom. Mapping (mirrors _resolveSpawnHandle's live
// settlement semantics):
//   stopped                     → status 'cancelled' (stop_sub_agent settle)
//   errored / last_report error → status 'error' (error = headline summary,
//                                  result = full payload, like Handles.errorWith)
//   sleeping (done/need_input)  → status 'done', result = payload (the
//                                  report's own status field disambiguates)
//   running                     → PENDING entry re-armed with a fresh deferred;
//                                  settled later by the registry's normal push
//                                  paths (in the worker ctx the boot orphan-
//                                  rewrite has already errored true orphans
//                                  before this runs, so a still-'running'
//                                  record here belongs to a live loop).
function _rehydrateSpawnHandle(rec) {
    if (!rec || !rec.spawn_handle_id) return;
    if (typeof Handles === 'undefined' || !Handles.restore) return;
    // Live in this session — never clobber.
    if (_spawnDeferreds[rec.spawn_handle_id]) return;
    if (Handles.get && Handles.get(rec.parent_chat_id, rec.spawn_handle_id)) return;
    var displayName = 'spawn_sub_agent: ' + (rec.name || rec.agent_id) + ' (rehydrated)';
    if (rec.state === 'running') {
        var d = _makeDeferred();
        Handles.restore(rec.parent_chat_id, rec.spawn_handle_id, {
            name: 'spawn_sub_agent',
            displayName: displayName,
            args: rec.spawn_args || null,
            createdAt: rec.created_at,
            status: 'pending',
            runFn: function() { return d.promise; }
        });
        _spawnDeferreds[rec.spawn_handle_id] = d;
        return;
    }
    // Terminal / parked: pre-settle from last_report so the parent can still
    // collect an undelivered report (report_collected tracks delivery).
    var report = rec.last_report || {
        status: (rec.state === 'errored') ? 'error' : 'need_input',
        summary: '(no report was recorded before the service-worker restart)',
        from: rec.agent_id,
        from_name: rec.name,
        at: rec.settled_at || rec.last_activity_at || Date.now(),
        _synthesized: true
    };
    var payload = {
        status: report.status,
        summary: report.summary,
        data: (report.data != null) ? report.data : null,
        artifacts: report.artifacts || [],
        from: rec.agent_id,
        _rehydrated: true
    };
    var settledAt = rec.settled_at || report.at || Date.now();
    var opts;
    if (rec.state === 'stopped') {
        opts = { status: 'cancelled', error: report.summary || 'sub-agent stopped', result: payload };
    } else if (rec.state === 'errored' || report.status === 'error') {
        opts = { status: 'error', error: report.summary || 'sub-agent reported error', result: payload };
    } else {
        opts = { status: 'done', result: payload };
    }
    opts.name = 'spawn_sub_agent';
    opts.displayName = displayName;
    opts.args = rec.spawn_args || null;
    opts.createdAt = rec.created_at;
    opts.settledAt = settledAt;
    Handles.restore(rec.parent_chat_id, rec.spawn_handle_id, opts);
    // The handle is settled — keep pending_handles consistent with
    // _resolveSpawnHandle's pruning so agent_status doesn't report a
    // phantom pending handle on a settled sub after the restart.
    if (Array.isArray(rec.pending_handles)) {
        var _rpIdx = rec.pending_handles.indexOf(rec.spawn_handle_id);
        if (_rpIdx >= 0) { rec.pending_handles.splice(_rpIdx, 1); _subAgentsPersist(rec); }
    }
}

// ---------- Pool ----------

function _poolTotalRunning() {
    var n = 0;
    for (var _k in _subPool.running) n++;
    return n;
}

// Global-ceiling headroom (Orchestrator §5). Per-group caps are enforced
// separately in _drainPool via _poolGroupFor/_poolGroupRunningCount.
function _poolSlotsFree() {
    return SUBAGENT_POOL_GLOBAL_MAX - _poolTotalRunning();
}

// Orchestrator §5: resolve the connection GROUP a sub's LLM traffic lands on,
// with that group's concurrency limit. Derived from the sub's pinned provider
// (record.provider, else the global currentProvider) through the provider
// config: Claude-OAuth providers (isClaudeOAuth / apiKey 'oauth' — see
// DEFAULT_API_PROVIDERS in core/030-config.js) all share the SAME Anthropic
// account-level concurrency cap, so they pool into one conservative group.
// ChatGPT-OAuth providers (isChatGPTOAuth) also carry apiKey 'oauth' but hit a
// DIFFERENT account (chatgpt.com/backend-api/codex), so they get their OWN
// conservative group instead of contending with the Anthropic one.
// Everything else groups by its inline provider endpoint URL.
// Unknown provider → conservative OAuth-sized group (safe default).
function _poolGroupFor(rec) {
    try {
        // Provider-less subs (no explicit pin) inherit the GLOBAL default
        // provider at run time — and the user can switch that default
        // mid-flight. They still GROUP with whatever endpoint the default
        // resolves to (so total per-endpoint traffic is counted correctly),
        // but the relaxed per-endpoint cap (SUBAGENT_POOL_SIZE_RELAXED)
        // applies ONLY to subs EXPLICITLY pinned to a non-OAuth provider —
        // plain spawns keep the conservative pre-Orchestrator limit.
        var pinned = !!(rec && rec.provider);
        // tier:'same' subs pin no provider — resolve the endpoint they actually
        // follow (their spawner's current model) so per-endpoint concurrency is
        // grouped correctly. They stay 'unpinned' (conservative cap) via `pinned`.
        var provName = (rec && rec.provider)
            || (rec && rec.same_as && typeof resolveChatProviderName === 'function'
                ? resolveChatProviderName(rec.same_as)
                : (typeof currentProvider !== 'undefined' ? currentProvider : null));
        var prov = (provName && typeof getProviderById === 'function') ? getProviderById(provName) : null;
        if (!prov) return { key: 'unknown', limit: SUBAGENT_POOL_SIZE };
        if (prov.isChatGPTOAuth) return { key: 'openai-oauth', limit: SUBAGENT_POOL_SIZE };
        var isOAuth = !!(prov.isClaudeOAuth || prov.apiKey === 'oauth');
        if (isOAuth) return { key: 'anthropic-oauth', limit: SUBAGENT_POOL_SIZE };
        var endpoint = prov.endpoint || prov.name || 'unknown-endpoint';
        return { key: 'ep:' + endpoint, limit: pinned ? SUBAGENT_POOL_SIZE_RELAXED : SUBAGENT_POOL_SIZE };
    } catch (_) {
        return { key: 'unknown', limit: SUBAGENT_POOL_SIZE };
    }
}

// Running count for one group. _subPool.running maps agent_id → group key
// (a non-empty string, so every legacy truthiness check still holds).
function _poolGroupRunningCount(key) {
    var n = 0;
    for (var aid in _subPool.running) {
        if (_subPool.running[aid] === key) n++;
    }
    return n;
}

// Per-group running breakdown for pool snapshots (agent_status / broadcast).
function _poolGroupsSnapshot() {
    var groups = {};
    for (var aid in _subPool.running) {
        var k = (typeof _subPool.running[aid] === 'string') ? _subPool.running[aid] : 'unknown';
        groups[k] = (groups[k] || 0) + 1;
    }
    return groups;
}

// ---------- Adaptive per-group limits (AIMD) ----------
// In-memory state keyed by _poolGroupFor(rec).key. `limit` stays null until
// the first signal moves it (effective limit = the static start value).
// Signals arrive from the streaming layer via poolReportLLMOutcome:
//   rate_limited    → halve (floor 1) + hold new starts until retry-after.
//   ok              → success streak; every SUBAGENT_POOL_AIMD_STREAK calls
//                     with the group at its limit and no rate-limit for
//                     SUBAGENT_POOL_AIMD_QUIET_MS → +1 (≤ ceiling). An ok also
//                     clears a quota pause (the account works again).
//   overloaded      → 529/5xx global overload: limit untouched.
//   quota_exhausted → NOT a concurrency signal: limit untouched, the group is
//                     paused until resetAt (unknown reset → re-probe after
//                     SUBAGENT_POOL_QUOTA_FALLBACK_MS), the next ok, or a
//                     manual SubAgents.resumePoolGroup.
function _poolDyn(key) {
    var s = _subPoolDyn[key];
    if (!s) s = _subPoolDyn[key] = { limit: null, streak: 0, last_rl_at: 0, hold_until: 0, paused_until: 0, pause_reason: null, last_signal: null };
    return s;
}

function _poolEffectiveLimit(grp) {
    var s = _subPoolDyn[grp.key];
    return (s && s.limit != null) ? s.limit : grp.limit;
}

// F2: a quota pause whose paused_until has passed WITHOUT an ok is over
// (_poolGroupBlockedMs already treats it as open) — clear its stale
// pause_reason/paused_until so agent_status.pool.group_limits stops reporting
// a past pause. A pause with no known reset (paused_until 0) is untouched.
function _poolClearExpiredPause(s, now) {
    if (s && s.pause_reason && s.paused_until && s.paused_until <= now) {
        s.pause_reason = null; s.paused_until = 0;
    }
}

// ms until the group may start subs again (0 = open). Infinity = paused
// with no known reset (manual resume / next ok).
function _poolGroupBlockedMs(key, now) {
    var s = _subPoolDyn[key];
    if (!s) return 0;
    now = now || Date.now();
    _poolClearExpiredPause(s, now);
    var until = Math.max(s.hold_until || 0, s.paused_until || 0);
    if (s.pause_reason && !s.paused_until) return Infinity;
    return until > now ? until - now : 0;
}

// ONE timer, armed for the EARLIEST pending unblock. A later/longer request
// never replaces an earlier one; when the timer fires it drains and re-arms
// for whatever group is still blocked (so a short hold on group B can never
// cancel group A's longer quota-reset wake-up).
function _poolScheduleDrain(ms) {
    if (!(ms > 0) || !isFinite(ms) || typeof setTimeout !== 'function') return;
    var at = Date.now() + ms;
    if (_subPoolDrainTimer && _subPoolDrainAt && _subPoolDrainAt <= at) return;
    if (_subPoolDrainTimer) clearTimeout(_subPoolDrainTimer);
    _subPoolDrainAt = at;
    _subPoolDrainTimer = setTimeout(function() {
        _subPoolDrainTimer = null; _subPoolDrainAt = 0;
        try { _drainPool(); } finally { _poolRearmDrain(); }
    }, Math.min(ms + 50, 2147483647));
}

function _poolRearmDrain() {
    var now = Date.now(), min = Infinity;
    for (var k in _subPoolDyn) {
        var b = _poolGroupBlockedMs(k, now);
        if (b > 0 && b < min) min = b;
    }
    if (min !== Infinity) _poolScheduleDrain(min);
}

function _poolResolveGroup(target) {
    if (!target) return null;
    if (typeof target === 'object' && target.key) return target;
    var rec = _subRecByChatId(target);
    if (rec) return _poolGroupFor(rec);
    if (/^(anthropic-oauth|openai-oauth|unknown|ep:)/.test(String(target))) return { key: String(target), limit: SUBAGENT_POOL_SIZE };
    // Top-level chat: same connection group as a sub pinned to its provider.
    var pn = (typeof resolveChatProviderName === 'function') ? resolveChatProviderName(target) : null;
    return pn ? _poolGroupFor({ provider: pn }) : null;
}

// Drain from a signal/resume path. Guarded: a throw inside _drainPool must not
// break the caller (the streaming layer), and re-entry while a drain is
// already on the stack is a no-op (that drain's loop picks up the new room).
var _poolDrainingNow = false;
function _poolDrainSafe() {
    if (_poolDrainingNow) return;
    _poolDrainingNow = true;
    try { _drainPool(); } catch (_) { /* best-effort */ } finally { _poolDrainingNow = false; }
}

function poolReportLLMOutcome(target, outcome) {
    try {
        var grp = _poolResolveGroup(target);
        if (!grp || !outcome || !outcome.kind) return null;
        var s = _poolDyn(grp.key), now = Date.now();
        var cur = _poolEffectiveLimit(grp);
        s.last_signal = { kind: outcome.kind, at: now };
        if (outcome.detail) s.last_signal.detail = String(outcome.detail).slice(0, 160);
        if (outcome.kind === 'rate_limited') {
            // One decrease per burst: parks/retries of the same congestion
            // event within SUBAGENT_POOL_AIMD_DECREASE_GAP_MS only extend the hold.
            if (now - (s.last_rl_at || 0) >= SUBAGENT_POOL_AIMD_DECREASE_GAP_MS) s.limit = Math.max(1, Math.floor(cur / 2));
            s.streak = 0; s.last_rl_at = now;
            var hold = outcome.retryAfterMs > 0 ? outcome.retryAfterMs : 0;
            if (!hold && outcome.resetAt > now) hold = outcome.resetAt - now;
            if (hold > 0) { s.hold_until = Math.max(s.hold_until || 0, now + hold); _poolScheduleDrain(hold); }
        } else if (outcome.kind === 'quota_exhausted') {
            s.streak = 0;
            var until = (outcome.resetAt > now) ? outcome.resetAt : now + SUBAGENT_POOL_QUOTA_FALLBACK_MS;
            // Never shorten a still-active pause with a later, vaguer signal.
            s.paused_until = (s.pause_reason && s.paused_until > until) ? s.paused_until : until;
            s.pause_reason = String(outcome.detail || 'quota exhausted').slice(0, 160);
            _poolScheduleDrain(s.paused_until - now);
        } else if (outcome.kind === 'ok') {
            var wasPaused = !!s.pause_reason;
            if (wasPaused) { s.pause_reason = null; s.paused_until = 0; }
            var raised = false;
            s.streak++;
            if (s.streak >= SUBAGENT_POOL_AIMD_STREAK && now - (s.last_rl_at || 0) >= SUBAGENT_POOL_AIMD_QUIET_MS) {
                s.streak = 0;
                // Grow only when the limit is actually binding (cwnd validation).
                if (cur < SUBAGENT_POOL_CEILING && _poolGroupRunningCount(grp.key) >= cur) { s.limit = cur + 1; raised = true; }
            }
            // A raised limit or a cleared pause frees capacity NOW: start
            // queued subs immediately instead of waiting for a running sub to
            // finish (observed: limit 3, running 2, queued 2 until a release).
            if ((wasPaused || raised) && _subPool.queue.length) _poolDrainSafe();
        }
        // 'overloaded' (529/5xx): recorded as last_signal only.
        return { group: grp.key, limit: _poolEffectiveLimit(grp), paused_until: s.paused_until || null, pause_reason: s.pause_reason };
    } catch (e) {
        return null;
    }
}

function poolResumeGroup(key) {
    var s = _subPoolDyn[key];
    if (!s) return false;
    s.pause_reason = null; s.paused_until = 0; s.hold_until = 0;
    _poolDrainSafe();
    return true;
}

// agent_status / broadcast: per-group {running, limit, paused_until?, ...}.
function _poolGroupLimitsSnapshot() {
    var out = {}, counts = _poolGroupsSnapshot(), k;
    for (k in counts) out[k] = { running: counts[k] };
    for (k in _subPoolDyn) if (!out[k]) out[k] = { running: 0 };
    var now = Date.now();
    for (k in out) {
        var s = _subPoolDyn[k];
        out[k].limit = (s && s.limit != null) ? s.limit : null;
        if (out[k].limit == null) {
            // Static start value: the running subs' group limit (max), else the default.
            var lim = null;
            for (var aid in _subPool.running) {
                if (_subPool.running[aid] === k && _subAgents[aid]) lim = Math.max(lim || 0, _poolGroupFor(_subAgents[aid]).limit);
            }
            out[k].limit = lim || SUBAGENT_POOL_SIZE;
        }
        if (!s) continue;
        _poolClearExpiredPause(s, now);
        if (s.pause_reason) {
            out[k].paused_until = s.paused_until ? new Date(s.paused_until).toISOString() : 'manual resume';
            out[k].pause_reason = s.pause_reason;
        } else if (s.hold_until > now) {
            out[k].paused_until = new Date(s.hold_until).toISOString();
            out[k].pause_reason = 'rate-limited (retry-after)';
        }
        if (s.last_signal) out[k].last_signal = s.last_signal;
    }
    return out;
}

function _drainPool() {
    // Pull subs off the queue until either the queue is empty or no slots
    // remain. Each started sub kicks runAgent on its chat. runAgent is
    // expected to be a globally-available function from the agent-loop
    // module — guard the call so this file can be loaded in a context
    // where runAgent hasn't been defined yet (e.g. early boot, tests).
    //
    // Iterate with an index (not shift()) so we can SKIP subs whose
    // runAgent loop is still in flight on the same chat (wake-during-finish
    // race) without losing them. Without this, _drainPool claims a pool
    // slot, calls runAgent, runAgent early-returns because runningChatIds
    // is set, and the slot is leaked until the OLD loop finally yields.
    var i = 0;
    while (i < _subPool.queue.length && _poolSlotsFree() > 0) {
        var aid = _subPool.queue[i];
        var rec = _subAgents[aid];
        if (!rec) { _subPool.queue.splice(i, 1); continue; }
        if (rec.state !== 'running') { _subPool.queue.splice(i, 1); continue; }
        // A previous runAgent for this chat is still wrapping up (e.g.
        // sleep_self just yielded but the loop hasn't reached its finish
        // hook yet). Leave the sub in the queue — when the old loop calls
        // onSubAgentRunFinished → _releasePoolSlot → _drainPool, we'll
        // retry.
        if (typeof runningChatIds !== 'undefined' && runningChatIds[rec.chat_id]) {
            i++;
            continue;
        }
        // DIRECT-PAUSE: the user paused this sub. Keep its entry (a message or
        // wake queued it) and let later subs start. Resume removes the entry
        // (claimSlotForDirectRun). Starting it here would only end as paused
        // again and send the parent another notice.
        if (typeof pausedChats !== 'undefined' && pausedChats[rec.chat_id]
                && chats[rec.chat_id] && chats[rec.chat_id].pausedByUser === true) {
            i++;
            continue;
        }
        // Orchestrator §5: per-group cap. A sub whose connection group is at
        // capacity is SKIPPED (keeps its queue position — fairness preserved,
        // FIFO across parents), letting later subs on OTHER groups start.
        // It is retried on the next drain (slot release / new spawn / wake).
        // Adaptive: dynamic AIMD limit + quota pause / retry-after hold.
        var _grp = _poolGroupFor(rec);
        if (_poolGroupBlockedMs(_grp.key) > 0 || _poolGroupRunningCount(_grp.key) >= _poolEffectiveLimit(_grp)) {
            i++;
            continue;
        }
        _subPool.queue.splice(i, 1);
        _subPool.running[aid] = _grp.key;
        try {
            if (typeof runAgent === 'function') {
                // Fire-and-forget. The agent loop is its own driver; we just
                // need to make sure it starts. Slot release happens when
                // the sub goes sleeping/stopped/errored (see _releasePoolSlot).
                // CRITICAL: runAgent is async — wrap in Promise.resolve so an
                // async rejection also marks the sub errored and frees the slot.
                // Without this, an async throw inside the loop leaks the pool
                // slot AND leaves the spawn handle pending forever.
                // IIFE captures aid + chat_id PER ITERATION (same pattern as
                // _awaitAny in 095-handle-registry.js): `var` is function-scoped,
                // so when one drain call starts two subs the deferred .then/.catch
                // callbacks would otherwise read the LAST iterated rec/aid —
                // starting the wrong chat twice, leaking the first sub's slot and
                // mis-attributing crash errors.
                (function(capturedAid, capturedChatId) {
                    Promise.resolve()
                        // MEMFIX-FU (M2): pool starts (spawn / wake / resurrect /
                        // inbox auto-wake) bypass the port-bridge run-agent
                        // hydration gate (worker/130-port-bridge.js). On a
                        // payload-evicted chat (the SW loader strips ALL chats —
                        // worker/115-storage.js) the resumed transcript's
                        // screenshot/pdf rows have no base64, so buildAPIMessages
                        // would emit image blocks with an empty payload →
                        // provider 400 (Anthropic: "Only HTTPS URLs are
                        // supported") and the loop's saves would be skipped by
                        // the evicted-put guard. Hydrate FIRST, then run.
                        // ensureChatPayloads never rejects by contract
                        // (core/130-indexeddb.js) — the catch arm is purely
                        // defensive and still starts the run.
                        // C2 (core-097 C): a deferred skeleton op queued for
                        // this chat (e.g. a wake's inbox-drain row) must land
                        // before runAgent reads the transcript. The tail never
                        // rejects; with no queue the tick count is unchanged.
                        .then(function() {
                            var _poolHydrate = function() {
                                var _dpChat = (typeof chats !== 'undefined') ? chats[capturedChatId] : null;
                                if (_dpChat && _dpChat._payloadsEvicted && typeof ensureChatPayloads === 'function') {
                                    return ensureChatPayloads(capturedChatId).catch(function(e) {
                                        console.warn('[sub-agents] pool-start hydration failed for', capturedChatId, e);
                                    });
                                }
                                return null;
                            };
                            var _poolQ = (typeof _subChatOpQueue !== 'undefined') ? _subChatOpQueue[capturedChatId] : null;
                            return _poolQ ? _poolQ.then(_poolHydrate) : _poolHydrate();
                        })
                        .then(function() {
                            // A wake whose inbox delivery missed (skeleton
                            // chat could not be hydrated — _wDeliver put the
                            // inbox back) must NOT start a run: the transcript
                            // has no trailing user row, so the finish hook
                            // would auto-report with the message unread.
                            if (typeof _subWakeDeliverFailed !== 'undefined' && _subWakeDeliverFailed
                                    && _subWakeDeliverFailed[capturedAid]) {
                                delete _subWakeDeliverFailed[capturedAid];
                                _subAbortUndeliveredWakeRun(capturedAid);
                                return null;
                            }
                            return runAgent(capturedChatId);
                        })
                        .catch(function(err) {
                            _markErrored(capturedAid, 'agent loop crashed: ' + (err && err.message || err));
                        });
                })(aid, rec.chat_id);
            } else {
                // F3: runAgent unavailable (early boot / headless / missing
                // bundle). We already claimed the pool slot above — release it
                // and settle the sub as errored, otherwise the slot leaks and
                // the parent's spawn handle hangs forever.
                delete _subPool.running[aid];
                _markErrored(aid, 'pool-start failed: runAgent unavailable in this context');
            }
        } catch (e) {
            // Loop failed to start synchronously — release the slot and mark errored.
            delete _subPool.running[aid];
            _markErrored(aid, 'pool-start failed: ' + (e && e.message || e));
        }
        // Note: do NOT increment `i` after a successful claim — splice(i, 1)
        // already shifted the next item into position i.
    }
    _notifyListeners();
}

function _releasePoolSlot(agentId) {
    if (_subPool.running[agentId]) {
        delete _subPool.running[agentId];
        _drainPool();
    }
}

// DIRECT-PAUSE: the panel's Resume starts the run itself (worker/130), not
// through _drainPool. Count that run against the pool: soft over-cap like the
// boot resume, and drop any queue entry so the pool cannot start it twice.
// Returns the agent id when a slot was claimed here, else null.
function claimSlotForDirectRun(chatId) {
    var rec = _subRecByChatId(chatId);
    if (!rec || rec.state !== 'running') return null;
    var qi = _subPool.queue.indexOf(rec.agent_id);
    if (qi >= 0) _subPool.queue.splice(qi, 1);
    if (_subPool.running[rec.agent_id]) return null;
    _subPool.running[rec.agent_id] = _poolGroupFor(rec).key;
    _notifyListeners();
    return rec.agent_id;
}

// Fix 4: a wake's inbox delivery failed (hydrate miss — _wDeliver in
// _wakeSubAgentImpl restored rec.inbox). Instead of starting a run on a
// transcript without the parent's message, park the sub back to sleeping with
// the inbox intact (the next wake retries delivery) and settle the freshly
// minted wake handle with a synthetic need_input (mirrors sleepSelf) so the
// parent's await_handle does not hang.
function _subAbortUndeliveredWakeRun(aid) {
    var rec = _subAgents[aid];
    console.warn('[sub-agents] wake delivery failed (chat could not be hydrated) — run not started, inbox kept for the next wake', aid);
    try {
        if (rec && rec.state === 'running') {
            rec.state = 'sleeping';
            rec.last_activity_at = Date.now();
            if (typeof pausedChats !== 'undefined') pausedChats[rec.chat_id] = true;
            if (_spawnDeferreds[rec.spawn_handle_id]) {
                var _uwSummary = 'wake not delivered: the sub-agent\'s chat could not be loaded from storage. Its inbox is kept — wake it again to retry.';
                rec.last_report = { status: 'need_input', summary: _uwSummary, from: rec.agent_id, from_name: rec.name, at: Date.now(), _synthesized: true };
                rec.report_collected = false;
                var _uwHadAwaiters = _spawnHandleHasAwaiters(rec);
                _resolveSpawnHandle(rec.agent_id, { status: 'need_input', summary: _uwSummary, from: rec.agent_id, _synthesized: true });
                _wakeParentOnReport(rec, rec.last_report, { hadAwaiters: _uwHadAwaiters });
            }
            _reconcileSubActionState(rec, 'need_input');
            _subAgentsPersist(rec);
        }
    } catch (e) {
        console.warn('[sub-agents] undelivered-wake park failed for', aid, e);
    }
    _releasePoolSlot(aid);
    _notifyListeners();
}

// ---------- Tombstone GC sweep ----------
// Runs every SUBAGENT_IDLE_SWEEP_MS while the registry is loaded. Tombstoned
// (stopped/errored) subs past SUBAGENT_TOMBSTONE_TTL_MS are deleted (record
// + background chat row). Previously this only ran at boot, so a long-lived
// tab leaked records indefinitely.

// ---------- P2: orphan chat-row retry list ----------
// A 'subagent-gc' chat-row delete can be REFUSED on disk (the row is not
// isBackground, or the chat is running — core/130-indexeddb.js:1240-1241) or its
// transaction can abort. Both GC sites reclaim the sub_agents record in the same
// tick, and that record IS the authority for this reason (core/130:1239), so
// without this list the chat row survives with nobody left to ever retry it —
// and once RFC PR 3 removes the save-time absence-diff delete pass, permanently.
// Remember chatId -> the agent_id that authorised the delete, and re-issue it on
// the next sweep tick. Attempts are capped so a row that will never pass its
// precondition (e.g. a hand-edited non-background row) cannot retry forever.
var GC_ORPHAN_RETRY_MAX_ATTEMPTS = 5;
var _gcOrphanChatRows = Object.create(null); // chatId -> { agentId, attempts }

function _rememberOrphanGcChatRow(chatId, agentId) {
    // agentId is mandatory: the 'subagent-gc' precondition refuses without it.
    if (!chatId || !agentId) return;
    var _e = _gcOrphanChatRows[chatId];
    if (_e) { _e.agentId = agentId; return; }
    _gcOrphanChatRows[chatId] = { agentId: agentId, attempts: 0 };
}

// ---------- TRANSCRIPT-PRESERVE: retire-or-delete for sub chat rows ----------
// GC policy: garbage collection must NEVER destroy user-visible history (the
// abandoned-sleep arm used to delete full transcripts after 1h idle — observed
// data loss). When a reclaimed sub's chat row still holds messages, the row is
// RETIRED instead of deleted: isBackground is cleared plus a persisted
// `retiredSubAgent` marker — deliberately NOT `_`-prefixed, so the persist
// allowlist strip (PR #838) keeps it on disk — which surfaces the transcript
// as a plain history chat (ui/050-history-view.js + ui/070-dashboard-ui.js
// filter only on `isBackground && !_revealed`; home-view recents and search
// still skip it via isSubAgent, so it does not spam primary surfaces). Only a
// genuinely EMPTY row (0 messages) is handed to deleteChatRow('subagent-gc'),
// whose precondition now also refuses rows with messages
// (core/130-indexeddb.js — belt and braces, mirrors 'empty-row').
// Resolves 'retired' | 'deleted' | 'absent' | 'failed'. Unless isRetry, a
// 'failed' outcome is remembered in the orphan retry list above (the
// authorising sub_agents record is reclaimed by the caller in the same tick,
// so that list is the only retry owner). Callers run only in the
// authoritative (SW) realm — both GC arms are gated on Platform.isWorker.
function _retireOrDeleteSubChatRow(chatId, agentId, source, isRetry) {
    if (!chatId || !agentId) return Promise.resolve('failed');
    if (typeof openDatabase !== 'function') return Promise.resolve('failed');
    var _chatsStore = (typeof chatStoreName !== 'undefined') ? chatStoreName : 'chats';
    return openDatabase().then(function(database) {
        return new Promise(function(resolve) {
            var tx = database.transaction([_chatsStore], 'readwrite');
            var outcome = 'failed';
            var settled = false;
            function settle(v) { if (!settled) { settled = true; resolve(v); } }
            // Settle on COMMIT (a put that never commits must not report
            // 'retired') — abort = failure, mirrors deleteChatRow's contract.
            tx.oncomplete = function() { settle(outcome); };
            tx.onabort = function() { settle('failed'); };
            var store = tx.objectStore(_chatsStore);
            var getReq = store.get(chatId);
            getReq.onerror = function() { /* aborts the tx → onabort settles */ };
            getReq.onsuccess = function() {
                var row = getReq.result;
                if (!row) { outcome = 'absent'; return; }
                if (row.messages && row.messages.length > 0) {
                    // RETIRE: same row, same store — now a plain history chat.
                    // Read-modify-write INSIDE one transaction, so a concurrent
                    // save cannot interleave between the get and the put.
                    row.isBackground = false;
                    row.retiredSubAgent = true;
                    row.retiredAt = Date.now();
                    store.put(row);
                    outcome = 'retired';
                    return;
                }
                outcome = 'empty';
            };
        });
    }).then(function(res) {
        if (res === 'empty') {
            // Genuinely empty row → the explicit, ledgered delete primitive
            // (precondition re-reads the row inside its own transaction, so a
            // message that landed between our read and this call refuses there).
            if (typeof deleteChatRow !== 'function') {
                console.error('[sub-agents] GC (' + source + '): deleteChatRow (core/130-indexeddb.js) unavailable — empty chat row ' + chatId + ' NOT deleted');
                return 'failed';
            }
            return Promise.resolve(deleteChatRow(chatId, 'subagent-gc', { agentId: agentId, source: source }))
                .then(function(ok) { return ok ? 'deleted' : 'failed'; });
        }
        return res;
    }).then(function(res) {
        // Keep THIS realm's in-memory map consistent: flip the flags in place
        // on retire (so a later upsert save cannot resurrect isBackground:true
        // from a stale map copy), drop the entry when the row left the store.
        try {
            if (typeof chats !== 'undefined' && chats[chatId]) {
                if (res === 'retired') {
                    var _mem = chats[chatId];
                    _mem.isBackground = false;
                    _mem.retiredSubAgent = true;
                    _mem.retiredAt = Date.now();
                } else if (res === 'deleted' || res === 'absent') {
                    delete chats[chatId];
                }
            }
        } catch (eMem) { /* map sync is best-effort */ }
        if (res === 'retired') {
            console.log('[sub-agents] GC (' + source + '): retired sub chat ' + chatId + ' to plain history — transcript preserved, registry record reclaimed');
        } else if (res === 'failed' && !isRetry) {
            console.warn('[sub-agents] GC (' + source + '): chat row ' + chatId + ' neither retired nor deleted — remembering it for the sweep retry lane');
            _rememberOrphanGcChatRow(chatId, agentId);
        }
        return res;
    }).catch(function(e) {
        // NEVER-THROW: both GC arms call this fire-and-forget from loops.
        console.warn('[sub-agents] GC (' + source + '): retire-or-delete threw for chat ' + chatId, e);
        if (!isRetry) _rememberOrphanGcChatRow(chatId, agentId);
        return 'failed';
    });
}

function _retryOrphanGcChatRows() {
    if (typeof deleteChatRow !== 'function') return;
    for (var _cid in _gcOrphanChatRows) {
        var _ent = _gcOrphanChatRows[_cid];
        if (!_ent) { delete _gcOrphanChatRows[_cid]; continue; }
        _ent.attempts++;
        if (_ent.attempts > GC_ORPHAN_RETRY_MAX_ATTEMPTS) {
            console.warn('[sub-agents] GC: giving up on orphan chat row ' + _cid + ' after '
                + GC_ORPHAN_RETRY_MAX_ATTEMPTS + ' retries — its precondition keeps refusing; inspect'
                + ' the decisions with dumpChatDeleteLedger() (core/130-indexeddb.js)');
            delete _gcOrphanChatRows[_cid];
            continue;
        }
        // No `record`: the in-memory chat entry was dropped when the original GC
        // ran, so blob reaping is left to the orphan payload sweep. `source` is
        // whitelisted by _chatDeleteEvidenceDigest (core/130:1195) so the retry is
        // distinguishable in the ledger.
        (function(_rcid, _raid, _n) {
            // isRetry:true — THIS lane owns the attempt counter; the helper must
            // not re-remember a 'failed' row (that would defeat the attempt cap).
            // A row that grew messages since the original GC gets RETIRED here
            // instead of being refused forever.
            _retireOrDeleteSubChatRow(_rcid, _raid, 'gc-orphan-retry', true).then(function(res) {
                var ok = (res !== 'failed');
                if (ok) { delete _gcOrphanChatRows[_rcid]; return; }
                console.warn('[sub-agents] GC: orphan retry ' + _n + '/' + GC_ORPHAN_RETRY_MAX_ATTEMPTS
                    + ' for chat row ' + _rcid + ' still refused — will retry on the next sweep tick');
            }, function(eDel) {
                console.error('[sub-agents] GC: orphan retry deleteChatRow threw for chat ' + _rcid, eDel);
            });
        })(_cid, _ent.agentId, _ent.attempts);
    }
}

var _idleSweepInterval = null;

// ---------- Stuck-worker signal (PR #971 part 2) ----------
// ONE pure verdict shared by agent_status (snap / snapCompact), the idle
// sweep's one-shot parent notice and the Workers UI (ui/175 _subActivityInfo),
// so the model and the user always see the same reason. Derived only from
// data the record already carries. First match wins:
//   awaiting_approval         - a tool approval is pending (_pending_approvals /
//                               awaiting_approval) for > SUB_STUCK_GRACE_MS since
//                               awaiting_approval.since (no since = not yet).
//   reported_but_running      - still running with a last_report newer than the
//                               last wake (rec.woken_at) for > SUB_STUCK_GRACE_MS.
//   terminal_card_but_running - progress card (rec.action_state) terminal, set this
//                               episode, for > SUB_STUCK_GRACE_MS while still running.
// A notice only - never a kill; await defaults are unchanged.
var SUB_STUCK_GRACE_MS = 2 * 60 * 1000;
var SUB_STUCK_TERMINAL_CARD_STATES = { done: 1, error: 1, finished: 1, pr_opened: 1, finished_with_caveat: 1 };
function _subEpisodeStart(rec) { return (rec && (rec.woken_at || rec.created_at)) || 0; }
function _subStuckSignal(rec, now) {
    if (!rec || rec.state !== 'running') return null;
    now = now || Date.now();
    if ((rec._pending_approvals || 0) > 0 || rec.awaiting_approval) {
        var ap = rec.awaiting_approval || {};
        var apSince = ap.since || now;
        // M1: same grace as the other arms (RES-6: a fresh approval is the
        // user's modal, never a parent wake); within it the later arms apply.
        if ((now - apSince) > SUB_STUCK_GRACE_MS) {
            return { reason: 'awaiting_approval', since: apSince, since_ms: Math.max(0, now - apSince), tool: ap.tool || null };
        }
    }
    var lr = rec.last_report;
    if (lr && !lr._orphaned && lr.at && lr.at > (rec.woken_at || 0) && (now - lr.at) > SUB_STUCK_GRACE_MS) {
        return { reason: 'reported_but_running', since: lr.at, since_ms: now - lr.at, status: lr.status || null };
    }
    var as = rec.action_state;
    if (as && SUB_STUCK_TERMINAL_CARD_STATES[as.state] && as.at && as.at >= _subEpisodeStart(rec)
        && (now - as.at) > SUB_STUCK_GRACE_MS) {
        return { reason: 'terminal_card_but_running', since: as.at, since_ms: now - as.at, card_state: as.state };
    }
    return null;
}
function _subStuckHeadline(sig) {
    var mins = Math.max(1, Math.round((sig.since_ms || 0) / 60000));
    if (sig.reason === 'awaiting_approval') {
        return 'appears STUCK (awaiting_approval) - waiting for the user to approve "' + (sig.tool || 'a tool call') + '"';
    }
    if (sig.reason === 'reported_but_running') {
        return 'appears STUCK (reported_but_running) - reported ' + mins + ' min ago but is still running (agent_message or stop_sub_agent it)';
    }
    return 'appears STUCK (terminal_card_but_running) - its progress card has said "' + sig.card_state + '" for ' + mins + ' min but it is still running (agent_message or stop_sub_agent it)';
}
// Delivery: wake_parent:false gets a passive display row (no wake, no
// durable pending wake); otherwise the RES-6 lifecycle notice + a wake.
function _notifySubStuck(rec, sig) {
    var headline = _subStuckHeadline(sig);
    if (rec.wake_parent === false) {
        return _postPassiveReportNotice(rec, { status: 'need_input', summary: headline }, {});
    }
    _notifySubLifecycle(rec, headline);
    _wakeParentOnReport(rec, { status: 'need_input', summary: headline, from: rec.agent_id, from_name: rec.name, at: Date.now(), stuck: sig.reason }, { noticeDelivered: true });
    return true;
}
// Sweep arm (authoritative context only). rec.stuck is the persisted/mirrored
// stamp; rec._stuck_notified = {episode, reasons:{reason: at}} is the latch -
// each reason notifies at most ONCE per episode (episode = woken_at, else
// created_at; a wake/resurrect also deletes the latch), even if the signal
// clears and re-appears in between.
function _sweepStuckSignal(rec, now) {
    var sig = _subStuckSignal(rec, now);
    var prev = rec.stuck || null;
    if (!sig) {
        if (prev) { delete rec.stuck; _subAgentsPersist(rec); _notifyListeners(); }
        return null;
    }
    var changed = !prev || prev.reason !== sig.reason || prev.since !== sig.since;
    rec.stuck = { reason: sig.reason, since: sig.since };
    var ep = _subEpisodeStart(rec);
    var latch = rec._stuck_notified;
    if (!latch || latch.episode !== ep || !latch.reasons) latch = rec._stuck_notified = { episode: ep, reasons: {} };
    if (!latch.reasons[sig.reason]) {
        latch.reasons[sig.reason] = now;
        changed = true;
        _notifySubStuck(rec, sig);
    }
    if (changed) { _subAgentsPersist(rec); _notifyListeners(); }
    return sig;
}

function _idleSweepTick() {
    var now = Date.now();
    // P2: re-attempt chat rows a previous GC could not delete (the authorising
    // sub_agents record is already gone, so this list is the only retry owner).
    try { _retryOrphanGcChatRows(); } catch (e) { /* never break the sweep */ }
    for (var aid in _subAgents) {
        var r = _subAgents[aid];
        if (!r) continue;
        // Two reclamation cases:
        //  • Terminal (stopped/errored) past the tombstone TTL — kept briefly so
        //    the UI can show last_report, then collected.
        //  • Sleeping past the sleep-idle TTL — a sub that reported done/need_input
        //    (or was auto-reported) and was never woken again is abandoned. Without
        //    this, every completed sub parks as 'sleeping' forever and its record +
        //    background chat row leak indefinitely (the very slowdown this sweep
        //    exists to prevent). Gated to the authoritative context AND a settled
        //    spawn handle: the page mirror has an empty _spawnDeferreds map and must
        //    NOT judge "handle settled" (it would treat every sleeping sub as
        //    collectable and race the SW); a still-pending handle means a parent is
        //    mid-await and must never be collected.
        var _authoritativeCtx = (typeof Platform === 'undefined') || (Platform.isWorker === true);
        // Gate BOTH reclamation paths to the authoritative (SW/headless) context.
        // The page is a read-only mirror (empty _spawnDeferreds); letting it delete
        // the sub_agents IDB record + background chat row races the SW's persistence
        // and breaks the sub_report "open transcript" link. _isAbandonedSleep was
        // already gated; _isTombstone was not.
        // ACTIVE-CLASSIFY-F6b: stale 'running' age-out (see
        // SUBAGENT_RUNNING_TTL_MS). Runs BEFORE the reclaim arms below: this one
        // does not DELETE anything (so it needs none of the focus guards — the
        // record + chat row survive and only become collectable via the normal
        // tombstone TTL, 1h after the settle stamped here), it only transitions
        // the record to terminal. Reuses _markErrored — the full error helper —
        // rather than _orphanErrorSubAtBoot, because a stuck 'running' record
        // also holds a POOL SLOT and an UNSETTLED spawn handle: _markErrored
        // cascade-stops descendants, sets state/settled_at/crash_cause/
        // last_error/last_report, persists, finalizes the parent card, resolves
        // the spawn handle (so a parent blocked in await_handle unblocks with an
        // error instead of hanging forever) and releases the pool slot.
        // _orphanErrorSubAtBoot does none of the last three.
        // The reason string deliberately avoids the words matched by
        // _isTransientSubError (/timeout|timed out|.../) — a "transient" verdict
        // would send _markErrored down its auto-retry arm and re-queue the dead
        // sub instead of settling it.
        // Queued-but-not-yet-started subs are skipped: they are legitimately
        // waiting for a pool slot, their start refreshes last_activity_at, and
        // erroring one would leave a stale id in _subPool.queue for a later
        // _drainPool to start.
        // H15: a sub parked by a PAUSE (parent-chat pause propagated by
        // pauseDescendantsOfChat keeps state 'running' — see the paused-exit
        // arm of onSubAgentRunFinished — or the user's own pause) is idle by
        // design, not dead: never age it out, or a >2h pause silently errors
        // the sub and settles the parent's spawn handle.
        var _sweepPaused = false;
        try {
            _sweepPaused = !!(r.paused_by_parent_chat
                || (r.chat_id && _pausedByParentChat[r.chat_id])
                || (r.chat_id && typeof isChatPaused === 'function' && isChatPaused(r.chat_id))
                || (r.chat_id && typeof chats !== 'undefined' && chats[r.chat_id] && chats[r.chat_id].pausedByUser === true));
        } catch (_) { _sweepPaused = false; }
        // N4 + N2: a sub blocked in await_handle on its own descendants
        // (_parked_for_await) or waiting on a human approval is idle BY DESIGN
        // as well - its last_activity_at does not advance while it waits.
        var _sweepWaiting = !!(r._parked_for_await || r.awaiting_approval || (r._pending_approvals || 0) > 0);
        if (_authoritativeCtx && r.state === 'running' && !_sweepPaused && !_sweepWaiting
            && r.last_activity_at && (now - r.last_activity_at) > SUBAGENT_RUNNING_TTL_MS
            && _subPool.queue.indexOf(aid) === -1) {
            var _staleMins = Math.round(SUBAGENT_RUNNING_TTL_MS / 60000);
            console.warn('[sub-agents] stale running record reclaimed by the idle sweep', aid, 'idle for', Math.round((now - r.last_activity_at) / 60000), 'min');
            // Overwrite (not ||) any older last_report so the UI shows THIS
            // reason — _markErrored keeps a pre-existing report verbatim, and a
            // record that was woken after reporting would otherwise re-surface a
            // stale success.
            r.last_report = {
                status: 'error',
                summary: 'stale run reclaimed by the idle sweep: no sub-agent activity for over ' + _staleMins + ' min (the service worker most likely died mid-run)',
                from: r.agent_id,
                from_name: r.name,
                at: now,
                _stale_running: true
            };
            try {
                _markErrored(aid, 'stale run reclaimed by the idle sweep: no sub-agent activity for over ' + _staleMins + ' min');
            } catch (e) { console.warn('subAgent GC: stale-running age-out failed', aid, e); }
            continue;
        }
        if (_authoritativeCtx) {
            try { _sweepStuckSignal(r, now); } catch (e) { console.warn('[sub-agents] stuck-signal sweep failed', aid, e); }
        }
        // LEGACY-LEAK FIX: settled_at fallback — see the boot GC twin in
        // loadAllSubAgents (records from old builds have settled_at:null and
        // were immortal here).
        var _tombSettledTs = r.settled_at || r.last_activity_at || r.created_at;
        var _isTombstone = _authoritativeCtx
            && (r.state === 'stopped' || r.state === 'errored')
            && _tombSettledTs && (now - _tombSettledTs) > SUBAGENT_TOMBSTONE_TTL_MS;
        var _isAbandonedSleep = _authoritativeCtx
            && r.state === 'sleeping'
            && r.last_activity_at && (now - r.last_activity_at) > SUBAGENT_SLEEP_TTL_MS
            && !_spawnDeferreds[r.spawn_handle_id];
        if (_isTombstone || _isAbandonedSleep) {
            // SWM2-F1(A): if focus is COMPLETELY unknown (SW boot / just after a
            // restart, before the page re-posts focus-chat) DEFER reclamation to a
            // later sweep — reclaiming now could rip out the transcript the user is
            // actively viewing (the SW's currentChatId is permanently null, so it is
            // no signal). Mirrors loadAllSubAgents' B7 deferral.
            // F2: only DEFER when a panel IS connected but its focus is still
            // unknown (transient reconnect gap). When ZERO panels are connected
            // (_connectedPanelCount() === 0) no transcript is being viewed, so GC
            // is safe — don't defer. _connectedPanelCount() returns -1 when the
            // signal is unreachable, so the !== 0 branch is true there and the
            // pre-F2 focus-only deferral is preserved.
            if (_connectedPanelCount() !== 0 && !_isFocusEstablished()) continue;
            // Skip GC if the user is currently viewing this sub's transcript —
            // otherwise the chat row gets ripped out from under them and the
            // message list goes blank. Defer to the next sweep.
            // B8: the `currentChatId === r.chat_id` clause is effectively dead here —
            // _isTombstone/_isAbandonedSleep both require _authoritativeCtx (the SW),
            // where currentChatId is permanently null. The live guard is the page→SW-
            // threaded focus; the currentChatId clause is kept only as a harmless
            // defensive fallback should this sweep ever run page-side.
            // SWM2-F2: skip if ANY live panel is viewing this transcript (focus is now
            // keyed per panel — a single scalar would let a 2nd panel clobber the 1st).
            if ((typeof currentChatId !== 'undefined' && currentChatId === r.chat_id)
                || _isChatFocusedByAnyPanel(r.chat_id)) {
                continue;
            }
            // Also delete the sub's chat record. Previously only the sub-agent
            // record was GC'd, leaving the background chat row in `chats` and
            // IDB. On long-lived tabs / restored profiles these accumulated
            // indefinitely (hidden because isBackground=true) and slowed every
            // chat-list enumeration.
            // RFC addendum §2.5.3 — AUTHORITY: the sub_agents record `r` being
            // reclaimed just below; its agent_id is the evidence (passed as
            // evidence.agentId — here the loop key `aid`, which IS r.agent_id
            // because _subAgents is keyed by agent_id, so this matches the boot
            // GC's rec.agent_id). NOT absence from any chats map. This used to
            // `delete chats[id]` and let saveChatsToStorage()'s absence-diff
            // delete-pass infer the removal
            // (budget-capped, so backlogs drained over successive saves). Now the
            // delete is EXPLICIT and issued in this tick for r.chat_id even when
            // this realm's map never held the row — the SW map is adopt-only, and
            // those unadopted rows are precisely the ones the absence-diff reaped.
            // The in-memory entry is dropped separately, only when present.
            // TRANSCRIPT-PRESERVE (GC policy): retire rows with messages into
            // plain history chats; delete only genuinely empty rows. The helper
            // captures its own copies of the loop-rebound `r`/`aid` values (plain
            // function arguments), so no IIFE is needed here anymore, and it
            // remembers 'failed' outcomes in the orphan retry lane itself.
            if (r.chat_id) _retireOrDeleteSubChatRow(r.chat_id, aid, 'idle sweep');
            // A reclaimed ABANDONED-SLEEP parent may still own live descendants:
            // 'sleeping' is non-terminal, so no cascade ran when it parked. If we
            // delete its record + chat row now without cascading, a still-running
            // descendant orphans — it holds its pool slot until it finishes on its
            // own and its report/handle targets a deleted parent chat. Tombstones
            // (stopped/errored) were already cascaded at termination, so gate the
            // cascade on the abandoned-sleep case only. _cascadeStopDescendants
            // merely MARKS descendants terminal (no _subAgents key deletion), so
            // the enclosing for..in over _subAgents stays valid.
            if (_isAbandonedSleep) {
                try { _cascadeStopDescendants(r, 'parent sub-agent reclaimed (abandoned sleep): ' + (r.name || aid)); }
                catch (e) { console.warn('subAgent GC: cascade-stop on reclaim failed', aid, e); }
            }
            delete _subAgents[aid];
            try { _subAgentsDeleteFromDB(aid); } catch (e) { console.warn('subAgent GC: failed to delete record', aid, e); }
        }
    }
    _notifyListeners();
}

function _startIdleSweep() {
    if (_idleSweepInterval) return;
    if (typeof setInterval !== 'function') return; // headless / build context
    _idleSweepInterval = setInterval(function() {
        try { _idleSweepTick(); } catch (_) { /* never crash the sweep */ }
    }, SUBAGENT_IDLE_SWEEP_MS);
}

// ---------- Listeners (UI hookpoint) ----------

function _notifyListeners() {
    for (var i = 0; i < _subAgentListeners.length; i++) {
        try { _subAgentListeners[i](); } catch (_) { /* ignore */ }
    }
}

function addSubAgentListener(fn) {
    if (typeof fn !== 'function') return;
    _subAgentListeners.push(fn);
    // Late-binding safety: if the UI module loaded after a sub-agent had
    // already been spawned (file-ordering accident, or the registry was
    // restored from IDB before the UI rendered), `_notifyListeners` will
    // have fired into an empty listener set and the new listener would
    // miss every existing record. Fire once on attach so the freshly
    // attached listener gets to do its initial paint against current
    // state. Wrap in try so a buggy listener can't poison the rest of
    // the registry boot.
    try { fn(); } catch (_) { /* listener handles its own errors */ }
}

function removeSubAgentListener(fn) {
    _subAgentListeners = _subAgentListeners.filter(function(f) { return f !== fn; });
}

// Full-replace mirror update for the page bundle. The SW is the authority
// for sub-agent state; the page is a pure read-only mirror used by the
// workers strip + chat list. The SW broadcasts a `subagent-snapshot`
// envelope (see src/js/worker/105-subagent-broadcast.js) on every notify,
// and the page bridge (src/js/app/045-agent-port-bridge-page.js) routes it
// here. Full-replace is correct because no page-side mutation paths exist.
// `pool` (B1) is the envelope's poolSnapshot(); its queue_ids is mirrored so
// the page can tell a pool-QUEUED sub (state 'running', no loop yet) from a
// running one. Replaced on every snapshot — null/absent clears the mirror so
// a stale queue never sticks (falls back to the plain running look).
var _subPoolMirror = null;
function applySubAgentSnapshot(records, pool) {
    _subPoolMirror = (pool && Array.isArray(pool.queue_ids)) ? { queue_ids: pool.queue_ids.slice() } : null;
    var next = Object.create(null);
    if (records && records.length) {
        for (var i = 0; i < records.length; i++) {
            var rec = records[i];
            if (rec && rec.agent_id) next[rec.agent_id] = rec;
        }
    }
    _subAgents = next;
    _notifyListeners();
}

// B1: true while `agentId` waits in the pool queue. The local _subPool.queue
// is authoritative in the SW (the page never enqueues: boot requeue is
// worker-gated); the page falls back to the snapshot mirror above.
function isSubAgentQueued(agentId) {
    if (!agentId) return false;
    if (_subPool.queue.indexOf(agentId) >= 0) return true;
    return !!(_subPoolMirror && _subPoolMirror.queue_ids.indexOf(agentId) >= 0);
}

// ---------- ID helpers ----------

// True when `id` is already used by a known sub-agent. loadAllSubAgents()
// drains the ENTIRE sub_agents IDB store into _subAgents at boot in the
// authoritative (SW) context where spawns run, so the in-memory map IS the
// full known-id set. The chats-map probe is belt-and-braces for the
// pathological case where a registry record was GC'd but its chat row
// lingers — the derived chat id would collide even though the agent id
// looks free.
function _agentIdTaken(id) {
    if (_subAgents[id]) return true;
    if (typeof chats !== 'undefined' && chats && chats['chat_sub_' + id]) return true;
    return false;
}

// Human-readable agent id: slug of the spawn `name` (fallback 'worker'),
// e.g. name:"ID discovery" → 'id_discovery', made unique against every
// known agent id by appending _2, _3, … (slugifyIdBase lives in
// core/095-handle-registry.js, loaded before this file in both bundles).
// RESERVED words: 'parent' is the special agent_message recipient literal
// (to:'parent', see agentMessage below); 'all' is reserved defensively for
// future broadcast semantics. Neither may ever be emitted as an agent id.
// Legacy ids ('sub_<ts36>_<rand36>') persist in IDB and old transcripts;
// every lookup is exact-key based (_subAgents[id] / getAll), so old and new
// formats coexist with no migration.
function _newAgentId(nameHint) {
    var base = slugifyIdBase(nameHint, 'worker');
    if (base === 'parent' || base === 'all') base = base + '_agent';
    var id = base;
    var n = 2;
    while (_agentIdTaken(id)) { id = base + '_' + n; n++; }
    return id;
}

// Sub chat ids KEEP the functional 'chat_sub_' prefix (prefix-checked by
// ui/120-ui-utils.js:365 and worker/130-port-bridge.js:1830) and derive
// 1:1 from the agent id — agent-id uniqueness covers chat-id uniqueness
// (plus the explicit chats-map probe in _agentIdTaken).
function _newSubChatId(agentId) {
    return 'chat_sub_' + agentId;
}

// ---------- Tool roster computation ----------
// Apply allow/deny on top of the parent's allowed tools. Sub-only tools
// (`report_to_parent`, `sleep_self`, `agent_message`) are always injected.

var SUB_ONLY_TOOLS = ['report_to_parent', 'sleep_self', 'agent_message'];

// ───── Spawn-time provider/tier resolution (Orchestrator §1) ─────────
// Precedence: explicit provider > explicit tier > null (inherit the
// global currentProvider at run time).
// Returns { ok:true, provider, tier } or { ok:false, error }.
function _resolveSpawnProvider(args, toolLabel, callerChatId) {
    var providerNames = [];
    if (typeof apiProviders !== 'undefined' && Array.isArray(apiProviders)) {
        for (var i = 0; i < apiProviders.length; i++) providerNames.push(apiProviders[i].name);
    }
    function checkProvider(name, origin) {
        if (typeof getProviderById === 'function' && getProviderById(name)) {
            return { ok: true, provider: name, tier: null };
        }
        return { ok: false, error: toolLabel + ': unknown provider "' + name + '"' + origin + '. Available providers: ' + (providerNames.join(', ') || '(none loaded)') + '.' };
    }
    function checkTier(tier, origin) {
        var key = String(tier).toLowerCase();
        // tier:'same' — the sub does NOT pin a provider of its own; it
        // DYNAMICALLY follows the spawning/waking agent's current model,
        // resolved at EACH LLM call. We return provider:null plus a `same_as`
        // pointer to the caller's chat id; the caller stamps that on the sub's
        // chat row (chats[chatId].same_as) and resolveChatProviderName follows
        // it per call (core/030-config.js). So if the spawner later switches
        // models the 'same' sub follows, and a nested 'same' sub chains up to
        // its own spawner (cycle-guarded, currentProvider fallback).
        if (key === 'same') {
            return { ok: true, provider: null, tier: 'same', same_as: callerChatId || null };
        }
        if (typeof resolveTierAlias !== 'function' || SUBAGENT_TIER_NAMES.indexOf(key) === -1) {
            return { ok: false, error: toolLabel + ': unknown tier "' + tier + '"' + origin + '. Valid tiers: small, medium, large, same.' };
        }
        var mapped = resolveTierAlias(key);
        // Tier mapped to the special "Same" option (Settings → Sub-Agent
        // Model Tiers, TIER_ALIAS_SAME in core/030-config.js): behave
        // EXACTLY like an explicit tier:'same' spawn — pin no provider,
        // stamp same_as so the sub dynamically follows the spawner's current
        // model at each LLM call (see the 'same' branch above; this reuses
        // that path's shape verbatim). record.tier becomes 'same' so
        // wake/resurrect re-stamping (_applyChatModelStamp) and the Workers
        // UI display behave identically to an explicit same-tier sub.
        if (typeof TIER_ALIAS_SAME !== 'undefined' && mapped === TIER_ALIAS_SAME) {
            return { ok: true, provider: null, tier: 'same', same_as: callerChatId || null };
        }
        var res = checkProvider(mapped, ' (tier "' + key + '" maps to it — fix the tier aliases in Settings)');
        if (res.ok) res.tier = key;
        return res;
    }
    if (args.provider != null) return checkProvider(String(args.provider), '');
    if (args.tier != null) return checkTier(args.tier, '');
    return { ok: true, provider: null, tier: null };
}

// Stamp a chat row's model routing from a resolved {provider, tier, same_as}.
// Concrete tier/provider → pin chats[chatId].provider (and clear any stale
// same_as follow). tier:'same' → clear the provider pin and set same_as so
// resolveChatProviderName (core/030-config.js) dynamically follows the spawner
// per LLM call. tier omitted (provider null, tier null) → no-op: the chat keeps
// inheriting the global currentProvider. Safe no-op if the chat row is absent.
function _applyChatModelStamp(chatId, resolved) {
    if (typeof chats === 'undefined' || !chatId || !chats[chatId]) return;
    var ch = chats[chatId];
    if (resolved && resolved.tier === 'same') {
        ch.same_as = resolved.same_as || null;
        delete ch.provider;
    } else if (resolved && resolved.provider) {
        ch.provider = resolved.provider;
        delete ch.same_as;
    }
}

// ───── provider→tier sanitization (agent-facing results) ─────────────────────────
// Model/provider NAMES must never reach the agent (only the three tiers).
// These helpers convert internal provider bookkeeping into tier language
// for agent-facing tool RESULTS. User-facing UI (175-sub-agent-ui.js,
// Settings) keeps real names — only executeTool results are sanitized.
function _providerToTier(prov) {
    if (!prov) return null;
    var aliasMap = (typeof getTierAliasMap === 'function') ? getTierAliasMap() : {};
    for (var t in aliasMap) { if (aliasMap[t] === prov) return t; }
    return null;
}
// `rec` (optional) supplies the authoritative tier fallback: by_provider is
// keyed on the raw MODEL id from the stream (reqMetrics.actualModel, e.g.
// 'claude-fable-5'), which can NEVER equal a tier-alias VALUE (provider
// display names like 'Fable 5') — so the reverse map alone always fell
// through to 'default'. Resolution order per slot: alias reverse-map →
// per-slot tier stamped by recordSubLLMUsage → rec.tier / rec.provider →
// 'default' (legacy records only).
// COST HONESTY: only endpoints whose cost is KNOWN mark cost_reported —
// OpenRouter (usage.cost) or Hugging Face (computed from the live /v1/models
// price of the serving provider, 010-llm-streaming.js); otherwise cost is
// null (unknown), never a misleading 0 — no static dollar pricing table.
function _sanitizeUsageForAgent(usage, rec) {
    if (!usage) return null;
    var aliasMap = (typeof getTierAliasMap === 'function') ? getTierAliasMap() : {};
    var provToTier = {};
    for (var t in aliasMap) provToTier[aliasMap[t]] = t;
    var recTier = rec ? (rec.tier || _providerToTier(rec.provider)) : null;
    var byTier = {};
    var bp = usage.by_provider || {};
    for (var k in bp) {
        var tier = provToTier[k] || bp[k].tier || recTier || 'default';
        var slot = byTier[tier];
        if (!slot) slot = byTier[tier] = { calls: 0, input_tokens: 0, output_tokens: 0, cost: null };
        slot.calls += bp[k].calls || 0;
        slot.input_tokens += bp[k].input_tokens || 0;
        slot.output_tokens += bp[k].output_tokens || 0;
        if (bp[k].cost_reported) slot.cost = (slot.cost || 0) + (bp[k].cost || 0);
    }
    return {
        calls: usage.calls || 0,
        input_tokens: usage.input_tokens || 0,
        output_tokens: usage.output_tokens || 0,
        cost: usage.cost_reported ? (usage.cost || 0) : null,
        by_tier: byTier
    };
}

function _computeToolRoster(allowNested, profiles) {
    // The sub's roster = the parent's full tool list (registry + active-skill
    // tools), optionally NARROWED by tool `profiles` (core/078-tool-profiles.js),
    // minus the nested-delegation tools (spawn/stop/wake_sub_agent) unless the
    // caller passed `allow_nested:true` at spawn time. The roster is enforced
    // both on the model-visible tool list (getEnabledTools twins) and at
    // dispatch (tools/020-tool-execution.js roster gate — covers the js_eval
    // executeTool bridge). Deterministic for a given (profiles, allow_nested)
    // pair, so Anthropic's prompt cache reuses it across same-shaped spawns.
    var allNames = [];
    if (typeof TOOLS !== 'undefined' && Array.isArray(TOOLS)) {
        for (var i = 0; i < TOOLS.length; i++) {
            if (TOOLS[i] && TOOLS[i].function && TOOLS[i].function.name) {
                allNames.push(TOOLS[i].function.name);
            }
        }
    }
    // Include any active-skill tools so a sub spawned from a chat that has
    // a skill loaded can still use those tools. Defensive guard if the
    // skill subsystem hasn't loaded.
    try {
        if (typeof getActiveSkillTools === 'function') {
            var skillTools = getActiveSkillTools() || [];
            for (var si = 0; si < skillTools.length; si++) {
                var sName = skillTools[si] && skillTools[si].function && skillTools[si].function.name;
                if (sName && allNames.indexOf(sName) === -1) allNames.push(sName);
            }
        }
    } catch (_) { /* skill subsystem unavailable — fall through */ }

    // Tool Profiles (spawn_sub_agent `profiles` param — see
    // core/078-tool-profiles.js): when the parent picked profiles, keep
    // only tools in union(core, sub-agent, chosen profiles) — plus
    // skill-provided tools listed in NO profile, which keep their legacy
    // always-on behavior. Registry tools absent from every profile
    // (e.g. github_setup) are dropped. `profiles` null/omitted ⇒ legacy
    // full roster (backward compatible).
    if (Array.isArray(profiles) && typeof getToolNamesForProfiles === 'function') {
        var unionSet = Object.create(null);
        var unionNames = getToolNamesForProfiles(['sub-agent'].concat(profiles));
        for (var ui = 0; ui < unionNames.length; ui++) unionSet[unionNames[ui]] = true;
        var registrySet = Object.create(null);
        if (typeof TOOLS !== 'undefined' && Array.isArray(TOOLS)) {
            for (var ti = 0; ti < TOOLS.length; ti++) {
                var tn = TOOLS[ti] && TOOLS[ti].function && TOOLS[ti].function.name;
                if (tn) registrySet[tn] = true;
            }
        }
        var profiledSet = getProfiledToolNameSet();
        allNames = allNames.filter(function(n) {
            if (unionSet[n]) return true;
            // Unlisted SKILL tool → legacy always-on. Registry tools and
            // profile-listed skill tools outside the union are dropped.
            return !registrySet[n] && !profiledSet[n];
        });
    }

    var denySet = Object.create(null);
    if (!allowNested) {
        for (var di = 0; di < SUBAGENT_NESTED_DELEGATION_TOOLS.length; di++) {
            denySet[SUBAGENT_NESTED_DELEGATION_TOOLS[di]] = true;
        }
    }

    var out = [];
    for (var j = 0; j < allNames.length; j++) {
        var n = allNames[j];
        if (denySet[n]) continue;
        out.push(n);
    }
    // Always inject sub-only tools (how the sub talks back to the parent
    // and parks itself). Position-stable: append at end — they're not in
    // the parent's TOOLS list so adding them here doesn't perturb order.
    for (var k = 0; k < SUB_ONLY_TOOLS.length; k++) {
        if (out.indexOf(SUB_ONLY_TOOLS[k]) === -1) out.push(SUB_ONLY_TOOLS[k]);
    }
    return out;
}

// ───── Structured-brief heuristic (Orchestrator §3) ─────────────
// Cheap check that spawn `instructions` read like a structured brief: an
// objective, an expected output, and boundaries/scope. Deliberately loose
// (keyword presence + length) — it must never reject a spawn. Callers append
// a gentle directive to the sub's first message and surface a `brief_warning`
// in the spawn result so the parent can tighten its next brief.
function _spawnBriefGaps(instructions) {
    var text = String(instructions || '');
    var gaps = [];
    if (!/(objective|goal|task|purpose|implement|investigate|analy[sz]e|find|fix|build|audit|review|scan|create|write)/i.test(text)) gaps.push('objective');
    if (!/(return|report|output|expected|deliverable|result|summar|respond)/i.test(text)) gaps.push('expected output');
    if (!/(only|scope|boundar|do not|don't|avoid|limit|must not|never|stay|except)/i.test(text)) gaps.push('boundaries');
    if (gaps.length === 0 && text.length < 80) gaps.push('detail (very short brief)');
    return gaps;
}

// ---------- Core API: spawn ----------

function spawnSubAgent(args, ctx) {
    // ctx provides the parent chatId. Falls back to the streaming chat
    // (so a sub-agent calling spawn_sub_agent, if allowed, gets correct
    // parentage even when js_eval is the immediate caller).
    args = args || {};
    var parentChatId = ((ctx && ctx.chatId)
        || ((ctx && ctx.noFallback) ? null   // nested caller: never the foreground chat
            : ((typeof activeStreamingChatId !== 'undefined' ? activeStreamingChatId : null)
                || (typeof currentChatId !== 'undefined' ? currentChatId : null))));
    if (!parentChatId) {
        return { success: false, error: 'spawn_sub_agent: no parent chat context' };
    }
    var instructions = args.instructions;
    if (!instructions || typeof instructions !== 'string') {
        return { success: false, error: 'spawn_sub_agent: `instructions` is required (string).' };
    }

    var agent_id = _newAgentId(args.name);
    var chat_id  = _newSubChatId(agent_id);

    // Determine if the *spawner* is itself a sub-agent — used for
    // breadcrumbing and to enforce the no-nested-spawn default.
    var parentAgentId = null;
    if (typeof chats !== 'undefined' && chats[parentChatId] && chats[parentChatId].isSubAgent) {
        parentAgentId = chats[parentChatId].subAgentId || null;
    }

    // Compute tree-position metadata (Phase 5). For a top-level sub spawned by
    // a regular chat: depth=1, root_chat_id = parent_chat_id. For a nested sub:
    // inherit depth+1 and root_chat_id from the spawning sub's record.
    var depth = 1;
    var rootChatId = parentChatId;
    if (parentAgentId) {
        var parentRec = _subAgents[parentAgentId];
        if (parentRec) {
            depth = (parentRec.depth || 1) + 1;
            rootChatId = parentRec.root_chat_id || parentRec.parent_chat_id;
        }
    }
    if (depth > SUBAGENT_MAX_DEPTH) {
        return { success: false, error: 'spawn_sub_agent: nesting depth ' + depth + ' exceeds SUBAGENT_MAX_DEPTH (' + SUBAGENT_MAX_DEPTH + '). Refusing to spawn — if you genuinely need deeper trees, raise the constant.' };
    }

    // SPAWN FUSE (runaway-spawn incident, fix 5): refuse to create ANOTHER sub
    // when the same parent chat already has SUBAGENT_SAME_NAME_FUSE or more
    // ACTIVE (running / sleeping / queued — non-terminal) subs with the SAME
    // name. A restart/replay loop re-issuing an identical spawn (identical
    // args ⇒ identical name) hits this wall at the cap instead of 92.
    // Unnamed spawns get a unique default name below and are not fused. Loud
    // error — the parent agent must check agent_status and reuse/wake/stop
    // the existing subs instead of spawning more.
    // Item 8: ONE sanitized name for the fuse, its error, the handle label
    // and the record — the fuse compares against STORED (sanitized) names.
    var _safeName = _subSanitizeName(args.name, '');
    if (_safeName) {
        var _fuseCount = 0;
        for (var _fid in _subAgents) {
            var _fr = _subAgents[_fid];
            if (_fr && _fr.parent_chat_id === parentChatId && _fr.name === _safeName
                && (_fr.state === 'running' || _fr.state === 'sleeping' || _fr.state === 'queued')) {
                _fuseCount++;
            }
        }
        if (_fuseCount >= SUBAGENT_SAME_NAME_FUSE) {
            return { success: false, error: 'spawn_sub_agent: SPAWN FUSE — ' + _fuseCount
                + ' active sub-agents named "' + _safeName + '" already exist for this chat (cap '
                + SUBAGENT_SAME_NAME_FUSE + '). This usually means a restart/replay loop is re-issuing the same'
                + ' spawn. Check agent_status: reuse or wake an existing sub, stop stale ones, or pick a'
                + ' distinct name if you truly need another.' };
        }
    }

    // ── Per-spawn model selection (Orchestrator §1) ──
    // Provider/tier resolution — fail fast with a clear error BEFORE any
    // handle/record allocation. resolved.provider === null means "inherit
    // the global currentProvider at run time" (behavior unchanged).
    var resolved = _resolveSpawnProvider(args, 'spawn_sub_agent', parentChatId);
    if (!resolved.ok) {
        return { success: false, error: resolved.error };
    }

    // ── Tool Profiles (context slimming) ──
    // Optional `profiles` array narrows the sub's roster to
    // core + sub-agent + these profiles (core/078-tool-profiles.js).
    // Omitted ⇒ legacy full roster.
    var profiles = null;
    if (args.profiles !== undefined && args.profiles !== null) {
        if (!Array.isArray(args.profiles)) {
            return { success: false, error: 'spawn_sub_agent: `profiles` must be an array of profile names.' };
        }
        if (typeof TOOL_PROFILES === 'undefined') {
            return { success: false, error: 'spawn_sub_agent: profiles table unavailable in this runtime.' };
        }
        var _badProfiles = args.profiles.filter(function(p) { return !TOOL_PROFILES[p]; });
        if (_badProfiles.length) {
            return { success: false, error: 'spawn_sub_agent: unknown profile(s): ' + _badProfiles.join(', ') + '. Valid profiles: ' + Object.keys(TOOL_PROFILES).join(', ') + '.' };
        }
        profiles = args.profiles;
    }

    var toolRoster = _computeToolRoster(args.allow_nested === true, profiles);

    // Allocate the spawn handle now. The agent loop / report_to_parent will
    // settle it later. The handle is owned by the PARENT chat (so the
    // parent's await_handle finds it in its own bucket).
    if (typeof Handles === 'undefined') {
        return { success: false, error: 'spawn_sub_agent: Handle registry unavailable.' };
    }
    // Verify the chats map is available BEFORE allocating the spawn handle and
    // persisting the record below. This guard previously lived ~40 lines down
    // (after handle + record allocation); if it ever fired, the freshly-created
    // spawn deferred never resolved (the parent's await_handle hung forever)
    // and an orphan state:'running' record leaked into _subAgents. Fail fast
    // here, before anything has been allocated.
    if (typeof chats === 'undefined') {
        return { success: false, error: 'spawn_sub_agent: chats map unavailable.' };
    }
    var displayName = 'spawn_sub_agent: ' + (_safeName || (instructions.slice(0, 40) + '…'));
    // We use Handles.start with a runFn that simply waits for a deferred
    // promise the registry exposes — i.e. the handle resolves out-of-band
    // from report_to_parent / stop_sub_agent. The "runFn" never throws on
    // its own; settlement is push-driven via _resolveSpawnHandle.
    var _spawnDeferred = _makeDeferred();
    var started = Handles.start(parentChatId, 'spawn_sub_agent', args, displayName, function() {
        return _spawnDeferred.promise;
    });
    var spawn_handle_id = started.handleId;

    var now = Date.now();
    var record = {
        agent_id: agent_id,
        chat_id: chat_id,
        parent_chat_id: parentChatId,
        parent_agent_id: parentAgentId,
        depth: depth,
        root_chat_id: rootChatId,
        // Unnamed spawns fall back to the agent id itself — it is a readable
        // slug now ('worker', 'worker_2', …), not an opaque suffix.
        name: _safeName || agent_id,
        state: 'running',
        spawn_args: args,
        spawn_handle_id: spawn_handle_id,
        // Per-spawn model selection (Orchestrator §1): resolved provider NAME
        // (from apiProviders) this sub is pinned to, and the tier it was
        // requested through (if any). provider=null ⇒ the sub inherits the
        // global currentProvider like any other chat. wakeSubAgent re-stamps
        // chat.provider from record.provider so the pin survives
        // wake/resurrect.
        provider: resolved.provider,
        tier: resolved.tier,
        // tier:'same' dynamic-follow pointer: the spawner chat this sub tracks
        // for its model at each LLM call (null for all other tiers). Mirrored
        // onto chats[chat_id].same_as below; kept on the record so wake/resurrect
        // can re-stamp the chat row.
        same_as: resolved.same_as || null,
        tool_roster: toolRoster,
        // Tool-profile names this sub was spawned with (null = legacy full
        // roster). Informational — the roster above already encodes the
        // filter; kept for agent_status / diagnostics.
        profiles: profiles,
        auto_report: (args.auto_report === false) ? false : true,
        // Wake the parent when this sub reports (default ON, opt-out via
        // wake_parent:false). SYMPTOM this fixes: a sub's report_to_parent
        // landed in the parent transcript but, when the parent chat was idle,
        // no run started — the report was invisible to the parent AGENT until
        // the user's next message. See _wakeParentOnReport.
        wake_parent: (args.wake_parent === false) ? false : true,
        // Flipped true when the parent actually collects the report via
        // await_handle / await_any / await_all (see
        // markReportCollected). Persisted, so an undelivered report can be
        // identified — and replayed/queried — after an MV3 SW restart.
        report_collected: false,
        summary_cap_bytes: _subSummaryCapBytes(args.summary_cap_kb), // #15: spawn arg, clamped 1–16 KB, default 4
        created_at: now,
        last_activity_at: now,
        // DISPLAY-ONLY tool-call counter — there is no cap and no enforcement.
        // Surfaced by agent_status, the persisted sub_report card metrics and
        // the Workers sidebar. BACK-COMPAT: a legacy `max_tool_calls` spawn
        // argument is accepted and silently ignored (never stored).
        tool_calls_used: 0,
        // Orchestrator §5: per-sub LLM usage rollup. Updated on EVERY LLM call
        // by the agent loop's metrics-capture block (030-agent-loop.js →
        // SubAgents.recordLLMUsage). by_provider keys on the actual model /
        // provider the call landed on. Read back via agent_status + shown on
        // the Workers-strip card (175-sub-agent-ui.js).
        usage: { calls: 0, input_tokens: 0, output_tokens: 0, cost: 0, by_provider: {} },
        // Orchestrator §5: count of parent 'revision_requested' verdicts
        // (wake_sub_agent review_state). At SUBAGENT_ESCALATE_AFTER_REVISIONS
        // agent_status / wake results carry an escalation_suggestion —
        // suggestion ONLY, never auto-applied.
        revisions_requested: 0,
        last_report: null,
        // Orchestrator §3 — deliverable review flow: null until the first
        // report, then 'pending' (auto, on every report_to_parent) →
        // 'accepted' | 'revision_requested' (parent verdict via
        // wake_sub_agent's `review_state` arg) | 'cross_checked' (auto, when
        // an independent reviewer sub is aimed at it). Read back via agent_status.
        review_state: null,
        inbox: [],
        pending_handles: [spawn_handle_id],
        settled_at: null
    };
    _subAgents[agent_id] = record;
    // Store deferred outside the persisted record (functions aren't IDB-safe).
    _spawnDeferreds[spawn_handle_id] = _spawnDeferred;
    _subAgentsPersist(record);

    // Create the sub's chat. The agent loop reads `chats[chatId]` so this
    // must exist before runAgent fires. We mark it isBackground so it
    // doesn't pop into the foreground UI, AND isSubAgent so the system
    // prompt module appends the preamble. (chats availability was verified at
    // the top of spawnSubAgent, before any handle/record allocation.)
    chats[chat_id] = {
        id: chat_id,
        title: record.name,
        messages: [],
        createdAt: now,
        updatedAt: now,
        isBackground: true,
        isSubAgent: true,
        subAgentId: agent_id,
        parentChatId: parentChatId,
        // sub-agents don't inherit the parent's pause state; they manage
        // their own lifecycle via sleep_self / wake_sub_agent / stop_sub_agent.
    };
    // Route the sub to its model (Orchestrator §1). resolveChatProviderName
    // (core/030-config.js) reads these per LLM call: a concrete tier
    // (small/medium/large) pins chats[chatId].provider; tier:'same' pins NO
    // provider and instead stamps `same_as` (the spawner chat id) so the sub
    // DYNAMICALLY follows the spawner's current model at each call.
    _applyChatModelStamp(chat_id, resolved);

    // First user message = the task + optional context seed, as plain
    // markdown (no XML wrapper — the sub's transcript should read naturally).
    var firstMsg = '## Task\n\n' + instructions;
    if (args.context_seed != null) {
        var seedStr;
        try { seedStr = (typeof args.context_seed === 'string') ? args.context_seed : JSON.stringify(args.context_seed, null, 2); }
        catch (e) { seedStr = String(args.context_seed); }
        firstMsg += '\n\n## Context\n\n```json\n' + seedStr + '\n```';
    }
    // Optional output_schema: declare the exact shape the parent expects back.
    // The parent typically parses report.data programmatically (e.g. spawned +
    // awaited inside a single js_eval), so conformance matters.
    if (args.output_schema != null) {
        var schemaStr;
        try { schemaStr = (typeof args.output_schema === 'string') ? args.output_schema : JSON.stringify(args.output_schema, null, 2); }
        catch (e) { schemaStr = String(args.output_schema); }
        firstMsg += '\n\n## Expected output schema\n\n```json\n' + schemaStr + '\n```'
            + '\nWhen you call report_to_parent, the `data` field must be a JSON object that conforms exactly to the schema above — same keys, same types, no extra keys, no prose inside data. Put any human-readable narration in `summary`; put the schema-conformant structured result in `data`. The parent parses `data` programmatically, so a mismatched shape will break it.';
    }
    // Structured-brief nudge (Orchestrator §3): a thin brief is NOT rejected —
    // the sub gets a gentle directive to reconstruct the missing pieces, and
    // the spawn result carries `brief_warning` so the parent can do better
    // next time. Kept after the output-schema block so the schema directive
    // (when present) stays adjacent to the task text.
    var _briefGaps = _spawnBriefGaps(instructions);
    if (_briefGaps.length > 0) {
        firstMsg += '\n\n## Note on this brief\n\nYour brief may be missing: ' + _briefGaps.join(', ')
            + '. Before diving in, state briefly the objective, the expected output shape, and the boundaries you infer from the task. If the task is genuinely ambiguous, call report_to_parent({status:"need_input"}) and ask — do not guess on high-impact decisions.';
    }
    chats[chat_id].messages.push({ role: 'user', content: firstMsg });
    if (typeof saveChatsToStorage === 'function') saveChatsToStorage();

    // Push the live sub-agent card into the PARENT transcript right now, so the
    // delegation is visible inline from the moment it starts (spinner + live
    // status), its inputs are available (collapsed), and progress streams in
    // below. The SAME row is updated in place by agent_message(to:'parent') and
    // finalized by report_to_parent / onSubAgentRunFinished / stop_sub_agent.
    // sub_report rows are UI-only (stripped from the API payload in
    // 020-api-messages.js), so pushing one into a mid-turn parent chat is safe.
    // C2: an idle parent may be a cold skeleton — _subWithChat hydrates it
    // first (sync, unchanged, for a resident parent).
    _subWithChat(parentChatId, function(_spc) {
    if (_spc && Array.isArray(_spc.messages)) {
        var _cardInstr = String(instructions || '');
        // Store the FULL instructions on the card: the input panel in
        // 175-sub-agent-ui.js already has collapse (−/+ preview) and expand (⤢)
        // affordances designed for long text, and the chats store is IndexedDB
        // (store.put of the whole chat object — no per-field limit), so a tiny
        // display cap only corrupted the record the user wants to read. Keep a
        // generous 64KB safety cap purely as a runaway-payload guard (a
        // megabyte instruction would bloat every saveChatsToStorage cycle).
        if (_cardInstr.length > 65536) _cardInstr = _cardInstr.slice(0, 65536) + '\n…[truncated]';
        _spc.messages.push({
            role: 'sub_report',
            subAgentId: agent_id,
            subAgentName: record.name,
            subChatId: chat_id,
            subDepth: record.depth || 1,
            spawnArgs: {
                instructions: _cardInstr,
                context_seed: (args.context_seed != null) ? args.context_seed : null,
                output_schema: (args.output_schema != null) ? args.output_schema : null
            },
            progress: [],
            report: { status: 'running', summary: '', from: agent_id, from_name: record.name, at: now },
            createdAt: now
        });
        _repaintParent(parentChatId);
    } else if (_subIsSkeleton(_spc)) {
        console.warn('[sub-agents] spawn: parent chat still evicted — live card skipped', parentChatId, agent_id);
    }
    });

    // Queue for the pool. If there's a slot free, runAgent fires immediately.
    _subPool.queue.push(agent_id);
    _drainPool();

    return {
        success: true,
        agent_id: agent_id,
        chat_id: chat_id,
        handle: spawn_handle_id,
        tier: (resolved.tier || _providerToTier(resolved.provider)) || undefined,
        // Orchestrator §3: non-blocking heads-up when the instructions don't
        // look like a structured brief (objective / expected output /
        // boundaries). The sub was still spawned — and was told to fill the
        // gaps itself — this just tells the parent what was missing.
        brief_warning: (_briefGaps.length > 0)
            ? ('instructions look unstructured — missing: ' + _briefGaps.join(', ') + '. A good brief states the objective, the expected output, and the boundaries.')
            : undefined,
        note: 'Sub-agent spawned. Use `await_handle("' + spawn_handle_id + '")` to collect the result, or `agent_status` for live state.'
    };
}

// ---------- Spawn-handle settlement ----------
// The spawn handle resolves when the sub reports done/error or is stopped.
// We use a per-handle deferred (in-memory
// only — handles themselves are in-memory per spec §8.3) so the resolution
// is push-driven.

var _spawnDeferreds = Object.create(null);

// ---------- Tree-walk helpers (Phase 5 — nested delegation) ----------

// Walk the parent_agent_id chain from `agentId` upward. Returns an array of
// agent_ids (oldest → self). Cycle-safe (max SUBAGENT_MAX_DEPTH iterations).
function _ancestorChain(agentId) {
    var out = [];
    var seen = Object.create(null);
    var cur = agentId;
    for (var i = 0; i < SUBAGENT_MAX_DEPTH + 2 && cur; i++) {
        if (seen[cur]) break; // cycle guard
        seen[cur] = true;
        out.unshift(cur);
        var rec = _subAgents[cur];
        cur = rec && rec.parent_agent_id;
    }
    return out;
}

// Direct children of `agentId`.
function _children(agentId) {
    var out = [];
    for (var aid in _subAgents) {
        if (_subAgents[aid].parent_agent_id === agentId) out.push(aid);
    }
    return out;
}

// PR-PAUSE (R1/R4): user-pause propagation across a chat's sub-agent subtree.
// A user pausing a PARENT chat expects the whole live subtree to stand down —
// nothing walked the registry on pause before, so subs kept streaming, kept
// burning tokens and kept reporting into a paused parent. Keyed by the SUB's
// chat_id so resume can find exactly the subs THIS parent paused (a sub that
// was already parked/sleeping is never touched: its pausedChats flag is the
// park signal and clearing it on resume would restart a sub the model
// deliberately put to sleep).
// Entry shape: { parentChatId, resumePending }. `resumePending` is set by
// resumeDescendantsOfChat when the sub's OLD loop is still unwinding from the
// pause abort (_subPool.running still holds it): the entry must stay visible to
// onSubAgentRunFinished's guard so the paused-exit is not mistaken for a
// natural finish; the guard then re-queues the sub and clears the entry.
// PERSISTENCE: this map is in-memory, but the relation is ALSO stamped on the
// sub's registry record as rec.paused_by_parent_chat (persisted with the record
// in the sub_agents IDB store) so a SW restart while paused can rebuild the
// entry in _resumeOrOrphanSubAtBoot instead of orphan-erroring the sub.
var _pausedByParentChat = Object.create(null); // sub chat_id -> { parentChatId, resumePending }

// Registry record for a sub chat id (linear scan — same as SubAgents.getByChatId).
// Used instead of chats[subChatId].subAgentId so an evicted / not-yet-hydrated
// chat row cannot strand the sub.
function _subRecByChatId(subChatId) {
    if (!subChatId) return null;
    for (var aid in _subAgents) {
        if (_subAgents[aid].chat_id === subChatId) return _subAgents[aid];
    }
    return null;
}

// Every sub-agent record whose chat descends from `parentChatId` (DFS).
// Depth-1 subs are matched on rec.parent_chat_id; deeper levels via _children.
function _descendantsOfChat(parentChatId) {
    var out = [];
    if (!parentChatId) return out;
    var stack = [];
    for (var aid in _subAgents) {
        if (_subAgents[aid].parent_chat_id === parentChatId) stack.push(aid);
    }
    var seen = Object.create(null);
    while (stack.length) {
        var cur = stack.pop();
        if (seen[cur]) continue;
        seen[cur] = true;
        out.push(cur);
        var kids = _children(cur);
        for (var i = 0; i < kids.length; i++) stack.push(kids[i]);
    }
    return out;
}

// Pause every RUNNING descendant of `parentChatId`. Returns the sub chat ids
// actually paused. Unlike the lifecycle halts elsewhere in this file, this one
// DOES route through setChatPausedPersistent (core/030-config.js): it is a USER
// pause propagated down, so the subs must render as amber Paused rows on every
// panel (the chat-meta lane rebroadcasts 'chat-meta-changed') and must survive
// a reload exactly like the parent's own pause.
function pauseDescendantsOfChat(parentChatId) {
    var paused = [];
    var aids = _descendantsOfChat(parentChatId);
    for (var i = 0; i < aids.length; i++) {
        var rec = _subAgents[aids[i]];
        // Only live subs. sleeping/stopped/errored subs own their own
        // pausedChats flag (park signal) — never co-opt it.
        if (!rec || rec.state !== 'running' || !rec.chat_id) continue;
        if (_pausedByParentChat[rec.chat_id]) continue;
        // A sub the user paused DIRECTLY (its own Pause button) is not ours to
        // resume either: recording it here would make the parent's Resume
        // restart a sub the user explicitly halted. Leave it alone.
        if (typeof isChatPaused === 'function' ? isChatPaused(rec.chat_id)
            : (typeof pausedChats !== 'undefined' && pausedChats[rec.chat_id] === true)) continue;
        _pausedByParentChat[rec.chat_id] = { parentChatId: parentChatId, resumePending: false };
        rec.paused_by_parent_chat = parentChatId; // persisted below via _subAgentsPersist (B1: survives SW restart)
        if (typeof setChatPausedPersistent === 'function') setChatPausedPersistent(rec.chat_id, true);
        else if (typeof pausedChats !== 'undefined') pausedChats[rec.chat_id] = true;
        // Same immediate-abort trio the SW toggle-pause handler applies to the
        // parent (worker/130-port-bridge.js) — without these the sub only
        // notices at its next loop boundary, i.e. after a whole streaming turn.
        if (typeof providerChangeBackoffResolversByChatId !== 'undefined' && providerChangeBackoffResolversByChatId[rec.chat_id]) {
            try { providerChangeBackoffResolversByChatId[rec.chat_id](); } catch (e) {}
            delete providerChangeBackoffResolversByChatId[rec.chat_id];
        }
        if (typeof interruptResolversByChatId !== 'undefined' && interruptResolversByChatId[rec.chat_id]) {
            try { interruptResolversByChatId[rec.chat_id](); } catch (e) {}
        }
        if (typeof currentStreamAbortControllers !== 'undefined' && currentStreamAbortControllers[rec.chat_id]) {
            try { currentStreamAbortControllers[rec.chat_id].abort(); } catch (e) {}
        }
        rec.last_activity_at = Date.now();
        _subAgentsPersist(rec);
        paused.push(rec.chat_id);
    }
    if (paused.length) _notifyListeners();
    return paused;
}

// H11: cascade-STOP every sub-agent that descends from `chatId` (depth-1 subs
// via parent_chat_id + deeper levels via _children, plus any record whose
// root_chat_id is the chat). Called by the SW tombstone lane
// (worker/130-port-bridge.js 'update-chat' _deleted branch) BEFORE the
// tombstone replaces the chat row, so a deleted chat no longer leaves its
// subs running, holding pool slots and reporting into a dead chat. Uses the
// internal-cascade stop path (ACL bypass — the actor is the user's delete).
// Already-terminal subs are no-ops inside _stopSubAgentImpl. Returns the
// agent ids a stop was issued for.
function stopDescendantsOfChat(chatId, reason) {
    var stopped = [];
    if (!chatId) return stopped;
    // C5: the chat is being deleted — drop its pending debounced
    // agent_message wake (the timer would otherwise fire into a tombstone).
    _cancelAgentMessageWake(chatId);
    var ids = _descendantsOfChat(chatId);
    for (var aid in _subAgents) {
        if (_subAgents[aid] && _subAgents[aid].root_chat_id === chatId && ids.indexOf(aid) === -1) ids.push(aid);
    }
    for (var i = 0; i < ids.length; i++) {
        var rec = _subAgents[ids[i]];
        if (!rec || rec.state === 'stopped' || rec.state === 'errored') continue;
        try {
            var res = _stopSubAgentImpl({ agent_id: ids[i], reason: reason || 'parent chat deleted' }, null, true);
            if (res && res.success !== false) stopped.push(ids[i]);
        } catch (e) { console.warn('[sub-agents] stopDescendantsOfChat: stop failed for', ids[i], e); }
    }
    return stopped;
}

// Resume every sub this parent chat paused, and re-enter each sub's run
// through the SAME pool entry a wake uses (_subPool.queue + _drainPool →
// runAgent(sub.chat_id)), so the sub resumes with its own pending tool
// results / replay list intact and every stream event stays keyed to the
// sub's own chatId. Returns the resumed sub chat ids.
// Only subs recorded in _pausedByParentChat for THIS parent are touched — a sub
// the user paused directly is never in the map (see pauseDescendantsOfChat).
function resumeDescendantsOfChat(parentChatId) {
    var resumed = [];
    if (!parentChatId) return resumed;
    for (var subChatId in _pausedByParentChat) {
        var entry = _pausedByParentChat[subChatId];
        if (!entry || entry.parentChatId !== parentChatId) continue;
        // Registry lookup by chat id (not chats[subChatId].subAgentId): the SW's
        // chat row may be payload-evicted while the record is intact.
        var rec = _subRecByChatId(subChatId);
        var _clearPause = function() {
            if (typeof setChatPausedPersistent === 'function') setChatPausedPersistent(subChatId, false);
            else if (typeof pausedChats !== 'undefined') delete pausedChats[subChatId];
        };
        // Record gone (GC'd — the record itself survives an SW restart, see
        // _resumeOrOrphanSubAtBoot): clear the pause flag so the chat is no
        // longer stuck, but there is no pool entry to re-queue.
        if (!rec) { _clearPause(); delete _pausedByParentChat[subChatId]; continue; }
        // A sub that went terminal or PARKED itself while parent-paused (e.g.
        // report_to_parent landed right as the parent paused: the spawn handle
        // settled, so onSubAgentRunFinished's !_spawnDeferreds early-return
        // left this entry behind) keeps its own state AND its own pausedChats
        // flag — for a sleeping sub that flag is the park signal the boot
        // resume scan relies on; clearing it would let a later SW restart
        // re-arm the parked loop as a zombie. Only a still-'running' sub is
        // un-paused (below) and re-entered.
        if (rec.state !== 'running') {
            delete _pausedByParentChat[subChatId];
            delete rec.paused_by_parent_chat;
            _subAgentsPersist(rec);
            continue;
        }
        _clearPause();
        // B3 (quick Pause→Resume race): the sub's OLD loop is still unwinding
        // from the pause abort — it still owns the pool slot and will reach
        // onSubAgentRunFinished shortly. Deleting the map entry now would let
        // that finish look natural and auto_report a bogus 'done'. Keep the
        // entry, flag it resumePending: the guard in onSubAgentRunFinished
        // releases the slot, re-queues the sub and clears the entry there.
        // (If the resume landed BEFORE the loop's pause gate, the old loop
        // simply carries on — the guard clears the entry on its natural
        // finish using finishCtx.paused === false.)
        if (rec.state === 'running' && _subPool.running[rec.agent_id]) {
            entry.resumePending = true;
            rec.last_activity_at = Date.now();
            _subAgentsPersist(rec);
            resumed.push(rec.chat_id);
            continue;
        }
        delete _pausedByParentChat[subChatId];
        delete rec.paused_by_parent_chat;
        rec.last_activity_at = Date.now();
        _subAgentsPersist(rec);
        if (_subPool.queue.indexOf(rec.agent_id) === -1) {
            _subPool.queue.push(rec.agent_id);
        }
        resumed.push(rec.chat_id);
    }
    if (resumed.length) { _drainPool(); _notifyListeners(); }
    // NEW-W: deliver the durable wakes that queued up while this parent was
    // paused now, instead of waiting for the next heartbeat drain. Only the
    // user-initiated resume reaches here (stop/dismiss reuse toggle-pause
    // without propagate and must not restart the chat).
    try { _drainPendingWakesForChat(parentChatId); } catch (e) { console.warn('[sub-agents] resume drain failed', parentChatId, e); }
    return resumed;
}

// All descendants of `agentId` (DFS, deepest first — useful for cascade-stop
// so we settle leaves before their parents). Cycle-safe via depth cap.
function _descendants(agentId) {
    var out = [];
    var stack = _children(agentId).slice();
    var seen = Object.create(null);
    while (stack.length) {
        var cur = stack.pop();
        if (seen[cur]) continue;
        seen[cur] = true;
        out.push(cur);
        var kids = _children(cur);
        for (var i = 0; i < kids.length; i++) stack.push(kids[i]);
    }
    // Deepest first (leaves before internal nodes). _children does breadth
    // order; we want depth ordering for cascade-stop. Sort by depth desc.
    out.sort(function(a, b) {
        var da = (_subAgents[a] && _subAgents[a].depth) || 0;
        var db = (_subAgents[b] && _subAgents[b].depth) || 0;
        return db - da;
    });
    return out;
}

// ACL: is `callerAgentId` an ancestor of `targetAgentId`? Used to gate
// stop / wake / message so a sub can only touch its own subtree.
// `callerAgentId = null` (i.e. caller is the human parent chat) is allowed
// iff target's root_chat_id === callerChatId.
function _callerOwnsTarget(callerChatId, callerAgentId, targetRec) {
    if (!targetRec) return false;
    if (callerAgentId) {
        // Sub caller: target must be a strict descendant of caller.
        var chain = _ancestorChain(targetRec.agent_id);
        // chain includes targetRec.agent_id at the end — caller must appear
        // strictly before it.
        for (var i = 0; i < chain.length - 1; i++) {
            if (chain[i] === callerAgentId) return true;
        }
        return false;
    }
    // Top-level (non-sub) caller: must own the root chat — or sit on the same
    // "Continue in a new chat" lineage as it (core/070 resolveLineageHead), so
    // a continuation can stop/wake/message the workers its predecessor spawned.
    return _subSameLineage(targetRec.root_chat_id, callerChatId)
        || _subSameLineage(targetRec.parent_chat_id, callerChatId);
}

// ---------- Chat lineage ("Continue in a new chat") ----------
// The old chat gets continuedTo:newId; its workers move to the lineage head.
// reparentChat is the eager migration; _subLazyReparent is the safety net
// for a report/message/wake that arrives for a sub whose record still points
// at a continued (old) chat. stopDescendantsOfChat/_descendantsOfChat stay
// EXACT-match on purpose: deleting the old chat must not kill moved workers.
function _subLineageHead(chatId) {
    if (!chatId) return chatId;
    try {
        return (typeof resolveLineageHead === 'function') ? (resolveLineageHead(chatId) || chatId) : chatId;
    } catch (e) { return chatId; }
}

function _subSameLineage(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    return _subLineageHead(a) === _subLineageHead(b);
}

// Move a parent chat's durable wake record (IDB pending_wakes, keyed by
// parent chat id) onto the continuation, merging notices into any record the
// target already has. Best-effort; resolves true when a record moved.
function _movePendingWake(fromChatId, toChatId) {
    if (!fromChatId || !toChatId || fromChatId === toChatId) return Promise.resolve(false);
    if (typeof openDatabase !== 'function' || typeof pendingWakesStoreName === 'undefined') return Promise.resolve(false);
    return _pendingWakesStore('readwrite').then(function(store) {
        return new Promise(function(resolve) {
            var getFrom = store.get(fromChatId);
            getFrom.onsuccess = function() {
                var src = getFrom.result;
                if (!src) { resolve(false); return; }
                var getTo = store.get(toChatId);
                getTo.onsuccess = function() {
                    var dst = getTo.result || { parentChatId: toChatId, notices: [], attempts: 0 };
                    if (!Array.isArray(dst.notices)) dst.notices = [];
                    var srcNotices = Array.isArray(src.notices) ? src.notices : [];
                    for (var i = 0; i < srcNotices.length; i++) {
                        var n = srcNotices[i];
                        if (!n) continue;
                        // Dedupe by agent id + text: two workers sending the
                        // same text ("done") are distinct notices.
                        var dup = dst.notices.some(function(d) {
                            return d && ((d.sub_id || null) === (n.sub_id || null))
                                && ((d.text || null) === (n.text || null));
                        });
                        if (!dup) dst.notices.push(n);
                    }
                    dst.parentChatId = toChatId;
                    dst.lastEventAt = Date.now();
                    var put = store.put(dst);
                    put.onsuccess = function() { resolve(true); };
                    put.onerror = function() { resolve(false); };
                };
                getTo.onerror = function() { resolve(false); };
            };
            getFrom.onerror = function() { resolve(false); };
        });
    }).then(function(moved) {
        // Drop the old row only once the merged row landed (reuses the
        // existing delete site — see build/write-site-ratchet.json).
        if (!moved) return false;
        return clearPendingWake(fromChatId).then(function() {
            // The merged notices now live under the head: deliver them now
            // instead of waiting for the next heartbeat drain (SW-only; the
            // drain no-ops on the page and shares the in-flight latch).
            if (typeof _drainPendingWakesForChat === 'function') {
                try {
                    Promise.resolve(_drainPendingWakesForChat(toChatId)).catch(function() {});
                } catch (_dErr) { /* best-effort */ }
            }
            return true;
        });
    }).catch(function(e) {
        console.warn('[sub-agents] _movePendingWake failed', fromChatId, '->', toChatId, e);
        return false;
    });
}

// Eager migration for "Continue in a new chat": every depth-1 sub whose
// parent_chat_id === fromChatId moves to toChatId, every record whose
// root_chat_id === fromChatId (all depths) gets root toChatId; the sub
// chats' parentChatId / same_as / paused-by-parent stamps follow; records
// are persisted; spawn handles are rekeyed (Handles.rekey) and the durable
// pending wake is moved. Idempotent (a second call finds nothing to move).
// Returns { reparented:[agent_id], rerooted:[agent_id], handlesMoved, pendingWake:Promise }.
function reparentChat(fromChatId, toChatId) {
    var out = { reparented: [], rerooted: [], handlesMoved: 0, pendingWake: Promise.resolve(false) };
    if (!fromChatId || !toChatId || fromChatId === toChatId) return out;
    var from = String(fromChatId), to = String(toChatId);
    for (var aid in _subAgents) {
        var rec = _subAgents[aid];
        if (!rec) continue;
        var changed = false;
        if (rec.parent_chat_id === from && !rec.parent_agent_id) {
            rec.parent_chat_id = to;
            out.reparented.push(aid);
            changed = true;
        }
        if (rec.root_chat_id === from) {
            rec.root_chat_id = to;
            if (out.reparented.indexOf(aid) === -1) out.rerooted.push(aid);
            changed = true;
        }
        if (rec.paused_by_parent_chat === from) { rec.paused_by_parent_chat = to; changed = true; }
        if (rec.chat_id && typeof _pausedByParentChat !== 'undefined' && _pausedByParentChat[rec.chat_id]
            && _pausedByParentChat[rec.chat_id].parentChatId === from) {
            _pausedByParentChat[rec.chat_id].parentChatId = to;
        }
        try {
            var sc = (rec.chat_id && typeof chats !== 'undefined' && chats) ? chats[rec.chat_id] : null;
            if (sc) {
                if (sc.parentChatId === from) { sc.parentChatId = to; changed = true; }
                if (sc.same_as === from) { sc.same_as = to; changed = true; }
            }
        } catch (e) { /* chats map best-effort */ }
        if (changed) _subAgentsPersist(rec);
    }
    try {
        if (typeof Handles !== 'undefined' && Handles && typeof Handles.rekey === 'function') {
            out.handlesMoved = Handles.rekey(from, to) || 0;
        }
    } catch (e) { console.warn('[sub-agents] reparentChat: Handles.rekey failed', e); }
    out.pendingWake = _movePendingWake(from, to);
    if (out.reparented.length || out.rerooted.length) {
        try { _notifyListeners(); } catch (e) { /* listeners best-effort */ }
    }
    return out;
}

// Lazy safety net: a sub whose parent (depth 1) or root chat was continued
// after the eager migration ran (or whose migration was lost to an SW death)
// is reparented on the next report / message / wake / handle settle.
// SW-authoritative; the page mirror never mutates. Returns true on a move.
function _subLazyReparent(rec) {
    if (!rec) return false;
    var _authoritative = (typeof Platform === 'undefined') || (Platform.isWorker === true);
    if (!_authoritative) return false;
    try {
        var moved = false;
        if (rec.parent_chat_id && !rec.parent_agent_id) {
            var ph = _subLineageHead(rec.parent_chat_id);
            if (ph && ph !== rec.parent_chat_id) { reparentChat(rec.parent_chat_id, ph); moved = true; }
        }
        if (rec.root_chat_id) {
            var rh = _subLineageHead(rec.root_chat_id);
            if (rh && rh !== rec.root_chat_id) { reparentChat(rec.root_chat_id, rh); moved = true; }
        }
        return moved;
    } catch (e) {
        console.warn('[sub-agents] _subLazyReparent failed for', rec && rec.agent_id, e);
        return false;
    }
}

function _makeDeferred() {
    var resolve, reject;
    var p = new Promise(function(res, rej) { resolve = res; reject = rej; });
    return { promise: p, resolve: resolve, reject: reject };
}

// True while at least one caller is genuinely blocked inside
// Handles.await on this sub's spawn handle. MUST be sampled BEFORE
// _resolveSpawnHandle: error/cancel settlements (_settleError/_cancel)
// drain the awaiters synchronously, so an after-the-fact check always
// sees an empty array. Used by _wakeParentOnReport to skip the wake when
// the parent is parked in await_handle — the settle itself already
// delivers the report into that turn (no double notification).
function _spawnHandleHasAwaiters(rec) {
    try {
        if (!rec || typeof Handles === 'undefined' || !Handles.get) return false;
        var e = Handles.get(rec.parent_chat_id, rec.spawn_handle_id);
        return !!(e && e.status === 'pending' && e.awaiters && e.awaiters.length > 0);
    } catch (_) { return false; }
}

// Mark a sub's report as collected by the parent. Called from the
// await_handle / await_any / await_all dispatch arms
// (src/js/tools/020-tool-execution.js) when a TERMINAL snapshot for a
// spawn handle is handed to the caller. Persisted so that, after an MV3
// SW restart, `report_collected:false` identifies reports the parent
// never saw (the rehydrated handle — see _rehydrateSpawnHandle — can then
// replay them on a fresh await/poll).
function markReportCollected(callerChatId, handleId) {
    if (!handleId) return false;
    for (var aid in _subAgents) {
        var r = _subAgents[aid];
        if (r && r.spawn_handle_id === handleId
            && (!callerChatId || _subSameLineage(r.parent_chat_id, callerChatId))) {
            if (!r.report_collected) {
                r.report_collected = true;
                _subAgentsPersist(r);
                _notifyListeners();
            }
            return true;
        }
    }
    return false;
}

// ---------- Durable pending parent wakes (WAKE-DUR) ----------
// SYMPTOM this fixes: a sub's report_to_parent wake of the parent chat was
// held ONLY in volatile SW memory (pendingInjectionsByChatId) or in an
// async runAgent start — both die with the MV3 service worker (~30s after
// maybeCloseOffscreenIfIdle drops the offscreen keepalive). Parents
// waiting on subs then stalled for many minutes and only resumed when the
// user typed or reloaded the panel (panel-hello sync). Three loss modes:
//   A. live-parent branch of _wakeParentOnReport only queued the notice in
//      memory; SW death wiped it.
//   B. the end-of-run drain (REG391-2, app/030-agent-loop.js) skipped when
//      the run ended in an API error or paused — the queued report sat
//      until the user's next message.
//   C. the idle-arm persisted the notice row then started runAgent async;
//      SW death between row-persist and run-start (or a rejection) lost
//      the run, and the 30s heartbeat only resumes 'running' checkpoints
//      — a parent waiting on subs has none, so nothing self-healed.
// Fix: every deferred wake is ALSO persisted in the pending_wakes IDB
// store (core/130-indexeddb.js), and drainPendingWakes below — called
// from the agent-heartbeat alarm in background.js after _swResumeIfNeeded
// — delivers survivors user-independently: it dedupes each notice against
// chats[pcid].messages, injects missing rows, starts runAgent, and clears
// a record only once an assistant reply FOLLOWS the notice row (so a run
// that dies/errors before the model saw the row is retried, capped by an
// attempts counter). Normal-path delivery clears its record via
// clearDeliveredPendingWakes in flushPendingInjection (targeted by text
// containment — a full clear there would wipe notices persisted after an
// SW death that this flush never carried).
var PENDING_WAKE_MAX_ATTEMPTS = 5;
var _drainPendingWakesInFlight = false;
// M2: a resume drain refused by the in-flight latch sets this; the latch
// holder's release consumes it and re-runs ONE full drain (else the resumed
// parent's wake waits for the 30 s heartbeat).
var _drainPendingWakesRedrain = false;
function _releaseDrainPendingWakes() {
    _drainPendingWakesInFlight = false;
    if (!_drainPendingWakesRedrain) return;
    _drainPendingWakesRedrain = false;
    return drainPendingWakes();
}

function _pendingWakesStore(mode) {
    // Direct store-access helper (openDatabase → transaction → objectStore);
    // the checkpoint layer's writes moved to withStore — see _ckptPutNow in
    // worker/110-agent-checkpoint.js.
    return openDatabase().then(function(idb) {
        var tx = idb.transaction([pendingWakesStoreName], mode || 'readonly');
        return tx.objectStore(pendingWakesStoreName);
    });
}

// Append a notice to the parent's durable wake record. noticeText null =
// run-only wake (row already in the transcript — only the run needs
// retrying). Containment dedupe: the end-of-run drain persists the whole
// COALESCED injection text ('A\n\nB'), which supersedes an individually
// persisted part; an already-stored superset covers the new text.
function persistPendingWake(parentChatId, noticeText, subAgentId, rowMeta) {
    if (!parentChatId) return Promise.resolve(false);
    return _pendingWakesStore('readwrite').then(function(store) {
        return new Promise(function(resolve) {
            var getReq = store.get(parentChatId);
            getReq.onsuccess = function() {
                var rec = getReq.result || { parentChatId: parentChatId, notices: [], attempts: 0 };
                if (!Array.isArray(rec.notices)) rec.notices = [];
                var t = (noticeText == null) ? null : String(noticeText);
                var dup;
                if (t === null) {
                    dup = rec.notices.some(function(n) { return n && !n.text; });
                } else {
                    dup = rec.notices.some(function(n) { return n && n.text && n.text.indexOf(t) !== -1; });
                    if (!dup) rec.notices = rec.notices.filter(function(n) { return !(n && n.text && t.indexOf(n.text) !== -1); });
                }
                if (!dup) {
                    var _pwNotice = { text: t, sub_id: subAgentId || null, at: Date.now() };
                    // SUB-NOTICE-META: keep the row metadata so the heartbeat
                    // drain re-pushes a structured row (_pushPendingWakeRows).
                    if (t !== null && rowMeta) {
                        var _pwSn = _subNoticeList(null, rowMeta.subNotices);
                        if (_pwSn.length) _pwNotice.subNotices = _pwSn;
                        if (rowMeta.hasUserText === true) _pwNotice.hasUserText = true;
                    }
                    rec.notices.push(_pwNotice);
                }
                rec.lastEventAt = Date.now();
                var putReq = store.put(rec);
                putReq.onsuccess = function() { resolve(true); };
                putReq.onerror = function() {
                    console.error('[sub-agents] persistPendingWake put failed for', parentChatId, putReq.error);
                    resolve(false);
                };
            };
            getReq.onerror = function() {
                console.error('[sub-agents] persistPendingWake get failed for', parentChatId, getReq.error);
                resolve(false);
            };
        });
    }).catch(function(e) {
        console.warn('[sub-agents] persistPendingWake failed for', parentChatId, e);
        return false;
    });
}

// RUNAWAY-SPAWN fix (attempts carry-forward): when the delivery cap fired we
// used to clearPendingWake — but each NEW sub settle re-created the record via
// persistPendingWake with attempts: 0 (→L rec default), so a self-refueling
// loop (every failed run spawns a sub whose settle persists a fresh wake)
// reset its own cap forever. Keep an EXHAUSTED marker instead: the record
// survives with its spent attempts, so re-persisted notices inherit the burnt
// budget (persistPendingWake reuses an existing record) and the drain keeps
// delivering ROWS (cap path) without ever starting runs. Recovery paths:
// a real answered cycle ('delivered AND consumed') still clears the record
// outright, and a bare marker expires after PENDING_WAKE_EXHAUST_TTL_MS so
// one bad episode doesn't permanently disable auto-wakes for the chat.
var PENDING_WAKE_EXHAUST_TTL_MS = 24 * 60 * 60 * 1000;
function _markPendingWakeExhausted(parentChatId, attempts) {
    if (!parentChatId) return Promise.resolve();
    return _pendingWakesStore('readwrite').then(function(store) {
        return new Promise(function(resolve) {
            var putReq = store.put({
                parentChatId: parentChatId,
                notices: [],
                attempts: Math.max(attempts || 0, PENDING_WAKE_MAX_ATTEMPTS),
                exhaustedAt: Date.now(),
                lastEventAt: Date.now()
            });
            putReq.onsuccess = function() { resolve(); };
            putReq.onerror = function() { resolve(); };
        });
    }).catch(function() { /* best-effort */ });
}

// N3: every drain skips a PAUSED parent's record (see _drainOnePendingWake),
// so it never reached the exhaust TTL and lived forever. Stamp pausedSince
// once (persisted) and drop the record after PENDING_WAKE_PAUSED_TTL_MS of
// continuous pause; the next delivery attempt clears the stamp.
var PENDING_WAKE_PAUSED_TTL_MS = 24 * 60 * 60 * 1000;
function _notePendingWakePaused(pcid, rec) {
    var now = Date.now();
    if (rec && rec.pausedSince) {
        if ((now - rec.pausedSince) > PENDING_WAKE_PAUSED_TTL_MS) {
            console.warn('[sub-agents] pending wake for paused parent', pcid, 'expired after', Math.round((now - rec.pausedSince) / 3600000), 'h paused - notice rows stay in the transcript');
            return clearPendingWake(pcid);
        }
        return Promise.resolve();
    }
    return _pendingWakesStore('readwrite').then(function(store) {
        return new Promise(function(resolve) {
            var getReq = store.get(pcid);
            getReq.onsuccess = function() {
                var cur = getReq.result;
                if (!cur || cur.pausedSince) { resolve(); return; }
                cur.pausedSince = now;
                var putReq = store.put(cur);
                putReq.onsuccess = function() { resolve(); };
                putReq.onerror = function() { resolve(); };
            };
            getReq.onerror = function() { resolve(); };
        });
    }).catch(function() { /* best-effort */ });
}
// NEW-W: drain ONE parent's durable wake (resumeDescendantsOfChat). SW only;
// shares the full drain's in-flight latch so the two never race on a record.
function _drainPendingWakesForChat(pcid) {
    if (!pcid) return Promise.resolve();
    if (typeof Platform !== 'undefined' && Platform.isWorker !== true) return Promise.resolve();
    if (_drainPendingWakesInFlight) { _drainPendingWakesRedrain = true; return Promise.resolve(); }
    if (typeof _chatsHydrated !== 'undefined' && !_chatsHydrated) return Promise.resolve();
    _drainPendingWakesInFlight = true;
    return _pendingWakesStore('readonly').then(function(store) {
        return new Promise(function(resolve) {
            var req = store.get(pcid);
            req.onsuccess = function() { resolve(req.result || null); };
            req.onerror = function() { resolve(null); };
        });
    }).then(function(pw) {
        if (pw) return _drainOnePendingWake(pw);
    }).then(function() { return _releaseDrainPendingWakes(); }, function(e) {
        console.warn('[sub-agents] resume drain failed for', pcid, e);
        return _releaseDrainPendingWakes();
    });
}

function clearPendingWake(parentChatId) {
    if (!parentChatId) return Promise.resolve();
    return _pendingWakesStore('readwrite').then(function(store) {
        return new Promise(function(resolve) {
            var req = store.delete(parentChatId);
            req.onsuccess = function() { resolve(); };
            req.onerror = function() { resolve(); };
        });
    }).catch(function() { /* best-effort */ });
}

// Targeted clear for the normal delivery path (flushPendingInjection,
// app/030-agent-loop.js): drop only notices CONTAINED in the text that was
// actually flushed into chat.messages. Notices persisted after an SW death
// wiped the in-memory queue are NOT in this flush and must survive for the
// heartbeat drain. Run-only (null-text) entries are dropped too — a live
// flush means the run they were guarding happened.
function clearDeliveredPendingWakes(parentChatId, flushedText) {
    if (!parentChatId) return Promise.resolve();
    var ft = String(flushedText || '');
    return _pendingWakesStore('readwrite').then(function(store) {
        return new Promise(function(resolve) {
            var getReq = store.get(parentChatId);
            getReq.onsuccess = function() {
                var rec = getReq.result;
                if (!rec) { resolve(); return; }
                var kept = (Array.isArray(rec.notices) ? rec.notices : []).filter(function(n) {
                    if (!n || !n.text) return false;
                    return ft.indexOf(n.text) === -1;
                });
                var req2;
                if (!kept.length) {
                    req2 = store.delete(parentChatId);
                } else {
                    rec.notices = kept;
                    rec.lastEventAt = Date.now();
                    req2 = store.put(rec);
                }
                req2.onsuccess = function() { resolve(); };
                req2.onerror = function() { resolve(); };
            };
            getReq.onerror = function() { resolve(); };
        });
    }).catch(function() { /* best-effort */ });
}

function listPendingWakes() {
    return _pendingWakesStore('readonly').then(function(store) {
        return new Promise(function(resolve) {
            var req = store.getAll();
            req.onsuccess = function() { resolve(req.result || []); };
            req.onerror = function() { resolve([]); };
        });
    }).catch(function() { return []; });
}

function _bumpPendingWakeAttempts(parentChatId) {
    return _pendingWakesStore('readwrite').then(function(store) {
        return new Promise(function(resolve) {
            var getReq = store.get(parentChatId);
            getReq.onsuccess = function() {
                var rec = getReq.result;
                if (!rec) { resolve(); return; }
                rec.attempts = (rec.attempts || 0) + 1;
                rec.lastEventAt = Date.now();
                delete rec.pausedSince; // N3: a delivery attempt means the parent is no longer paused
                var putReq = store.put(rec);
                putReq.onsuccess = function() { resolve(); };
                putReq.onerror = function() { resolve(); };
            };
            getReq.onerror = function() { resolve(); };
        });
    }).catch(function() { /* best-effort */ });
}

// SUB-NOTICE-META (B part 2a): structured per-notice metadata for the
// renderer, carried on pending-injection entries and injected rows under
// `subNotices` (NOT `notices` — persistPendingWake's durable record already
// uses that key for {text, sub_id, at}). One entry per APPENDED notice:
// {kind:'final'|'mid'|'message'|'lifecycle', agentId, name, status, summary,
// text} — text is the EXACT string appended to the row/entry content.
// UI-only: buildAPIMessages (app/020-api-messages.js) sends user rows as
// role+content, so the model payload is unchanged.
function _subNoticeMeta(kind, agentId, name, status, summary, text) {
    return {
        kind: kind, agentId: agentId || null, name: name || agentId || null,
        status: status || null,
        summary: String(summary == null ? '' : summary),
        text: String(text == null ? '' : text)
    };
}
// C1 CUMULATIVE FINAL: one-line reminder appended to EVERY model-visible
// parent wake notice (_wakeParentOnReport, _notifySubLifecycle, agentMessage
// to:'parent'). It is appended to the notice string BEFORE its meta is
// built, so meta.text covers it: the UI renders the card from meta and
// hides the whole meta.text span (reminder included) while the model sees
// it. Own line AFTER the notice body, so SUB_NOTICE_RE's summary capture
// (terminated by the await_handle line) and the single-line lifecycle
// headline are unchanged.
// (Literal kept inside the function so it is self-contained.) ONE wording
// covers both the interim (subs still running, core/110 FAN-OUT) and the
// final case, so app/020 _wakeFinalReminderLine dedupe stays exact.
// C-REVIEW Fix 1: TOP-LEVEL parents only. Pass the recipient parent chat
// id: a sub-agent parent (nested) gets NO CUMULATIVE FINAL policy (core/110)
// and has no user, so its text comes back UNCHANGED. Nested = chats[id]
// .isSubAgent, else (chat not loaded / flag absent) a registry record whose
// chat_id === id. No id -> reminder (top-level default; app/020
// _wakeFinalReminderLine derives the line that way). Callers build meta.text
// from the RETURNED string, so meta.text === row/entry text in both cases.
// The check stays inline (typeof-guarded) so the helper is self-contained.
function _withWakeFinalReminder(text, parentChatId) {
    var s = String(text == null ? '' : text);
    if (parentChatId) {
        try {
            var _pc = (typeof chats !== 'undefined' && chats) ? chats[parentChatId] : null;
            if (_pc && _pc.isSubAgent) return s;
            if (typeof _subAgents !== 'undefined' && _subAgents) {
                for (var _aid in _subAgents) {
                    if (_subAgents[_aid] && _subAgents[_aid].chat_id === parentChatId) return s;
                }
            }
        } catch (_) { /* unreadable -> top-level default */ }
    }
    return s + '\nReminder: while other sub-agents are still running, reply with a 1-3 line interim update; after the last report, your final message must be a brief cumulative digest of everything since the user\'s last message.';
}
function _subNoticeList(prior, add) {
    var out = Array.isArray(prior) ? prior.slice() : [];
    (Array.isArray(add) ? add : (add ? [add] : [])).forEach(function(m) { if (m) out.push(m); });
    return out;
}
// Coalesce a notice into chatId's pending-injection entry. KEEPS every
// existing field (images, subNotices, hasUserText, …) and appends this
// notice's meta; text/images semantics are unchanged ('\n\n' join).
function _queueNoticeInjection(chatId, text, metas) {
    var ex = pendingInjectionsByChatId[chatId];
    var next = {};
    if (ex && typeof ex === 'object') Object.keys(ex).forEach(function(k) { next[k] = ex[k]; });
    next.text = ((ex && ex.text) ? ex.text + '\n\n' : '') + text;
    next.images = (ex && ex.images) ? ex.images : [];
    var list = _subNoticeList(ex && ex.subNotices, metas);
    if (list.length) next.subNotices = list;
    pendingInjectionsByChatId[chatId] = next;
    return next;
}
// Idle-path injected notice row — same shape flushPendingInjection builds.
function _noticeRow(text, metas, hasUserText) {
    var row = { role: 'user', content: text, injected: true };
    var list = _subNoticeList(null, metas);
    if (list.length) row.subNotices = list;
    if (hasUserText === true) row.hasUserText = true;
    return row;
}
// One meta per inbox drain (the drain is ONE appended string). A single
// drained item that carries a structured notice (a child report/message
// routed through a sub-parent's inbox or wake instruction) keeps that
// identity; anything else is an inbound 'message' from its sender.
function _inboxDrainMeta(items, combined) {
    var one = (items && items.length === 1) ? items[0] : null;
    if (one && one.subNotice) {
        var m = {};
        Object.keys(one.subNotice).forEach(function(k) { m[k] = one.subNotice[k]; });
        m.text = String(combined);
        return m;
    }
    var from = (one && one.from) || 'parent';
    var fromRec = (from !== 'parent' && typeof _subAgents !== 'undefined') ? _subAgents[from] : null;
    return _subNoticeMeta('message', from, fromRec ? (fromRec.name || from) : from, null,
        (items || []).map(function(it) { return String((it && it.content) || ''); }).join('\n\n'), combined);
}

// C2 cold-chat eviction: a SKELETON is a chat whose messages were evicted to
// IDB (core/130 evictChatMessagesInPlace) — `messages` is absent and
// `_messagesEvicted` is set. Writing `messages = []` onto one makes
// ensureChatPayloads skip the restore and the next put overwrites the stored
// transcript, so every write site below refuses a skeleton (fail closed).
function _subIsSkeleton(c) {
    return !!(c && !Array.isArray(c.messages) && c._messagesEvicted);
}

// Promise<liveChat|null>: hydrates a skeleton through ensureChatPayloads,
// otherwise resolves the current chat. Never rejects. Re-reads chats[id]
// after the await (the cold sweep can swap / re-evict across the gap); on a
// hydrate miss the resolved chat is STILL a skeleton — callers re-check.
function _subHydrateChat(id) {
    var c = (typeof chats !== 'undefined') ? chats[id] : null;
    if (!_subIsSkeleton(c) || typeof ensureChatPayloads !== 'function') return Promise.resolve(c || null);
    var p;
    try { p = ensureChatPayloads(id); } catch (e) { p = Promise.reject(e); }
    return Promise.resolve(p).catch(function(e) {
        console.warn('[sub-agents] chat hydration failed for', id, e);
    }).then(function() {
        return ((typeof chats !== 'undefined') && chats[id]) || null;
    });
}

// Per-chat FIFO for chat mutations. SYNC (returns fn's value, exceptions
// propagate) when the chat is not a skeleton and nothing is queued for id —
// byte-identical to a direct call while eviction is off. Otherwise chains
// behind the queued ops, hydrates, and calls fn(liveChat) (possibly still a
// skeleton on a hydrate miss, or null); returns a Promise, catches + warns.
var _subChatOpQueue = {};
// agent_id -> true while a wake's deferred inbox delivery missed; consumed by
// the pool start in _drainPool (Fix 4). In-memory only.
var _subWakeDeliverFailed = {};
function _subWithChat(id, fn) {
    var c = (typeof chats !== 'undefined') ? chats[id] : null;
    if (!_subChatOpQueue[id] && !_subIsSkeleton(c)) return fn(c || null);
    var prev = _subChatOpQueue[id] || Promise.resolve();
    var run = prev.then(function() { return _subHydrateChat(id); })
        .then(function(live) { return fn(live); })
        .catch(function(e) { console.warn('[sub-agents] deferred chat op failed for', id, e); });
    var tail = run.then(function() { if (_subChatOpQueue[id] === tail) delete _subChatOpQueue[id]; });
    _subChatOpQueue[id] = tail;
    return run;
}

// Append rows to a chat transcript. Never creates `messages` on a skeleton:
// returns false (caller keeps its durable copy / skips the save), else true.
function _subAppendRows(chat, rows) {
    if (!chat || _subIsSkeleton(chat)) return false;
    if (!Array.isArray(chat.messages)) chat.messages = [];
    (rows || []).forEach(function(r) { chat.messages.push(r); });
    return true;
}

// Push undelivered notice rows into the parent transcript and persist.
// Same row shape as _wakeParentOnReport's idle arm / flushPendingInjection.
// items: strings (legacy) or {text, subNotices?, hasUserText?}.
// C2: resolves false (no push, no save, onPushed NOT called) when pchat is a
// skeleton; onPushed runs synchronously once the rows are in the transcript.
function _pushPendingWakeRows(pchat, texts, onPushed) {
    if (_subIsSkeleton(pchat)) return Promise.resolve(false);
    if (!pchat || !texts || !texts.length) {
        if (pchat && typeof onPushed === 'function') onPushed();
        return Promise.resolve();
    }
    var rows = [];
    texts.forEach(function(t) {
        if (typeof t === 'string') rows.push(_noticeRow(t));
        else if (t && t.text) rows.push(_noticeRow(t.text, t.subNotices, t.hasUserText));
    });
    _subAppendRows(pchat, rows);
    if (typeof onPushed === 'function') onPushed();
    var saved = (typeof saveChatsToStorage === 'function') ? saveChatsToStorage() : null;
    return Promise.resolve(saved).catch(function(e) {
        console.warn('[sub-agents] pending-wake row persist failed', e);
    });
}

// Deliver one durable wake record. Resolves quickly — runAgent is started
// fire-and-forget (mirrors _wakeParentOnReport's idle arm); the record is
// cleared by a LATER tick's answered-check, or by clearDeliveredPendingWakes
// when a live run flushes the same notice.
function _drainOnePendingWake(rec) {
    var pcid = rec && rec.parentChatId;
    if (!pcid) return Promise.resolve();
    var pchat = (typeof chats !== 'undefined') ? chats[pcid] : null;
    // Chat deleted — nothing to deliver to. A `_deleted` TOMBSTONE entry (the
    // explicit-delete lane parks one in `chats`, worker/130-port-bridge.js) is
    // TRUTHY but equally dead — pushing rows into it would give the tombstone
    // messages.length > 0 and resurrect the deleted chat through the storage
    // delete-pass (worker/115-storage.js), and runAgent refuses tombstones
    // anyway, so the record would retry forever. Clear both cases.
    if (!pchat || pchat._deleted === true) { _cancelAgentMessageWake(pcid); return clearPendingWake(pcid); }
    // C5: a debounced agent_message wake is pending for this parent — its
    // timer (_fireAgentMessageWake) owns the run start; draining now would
    // start the run early and defeat the debounce. After an SW restart the
    // in-memory timer map is empty, so this drain delivers the record.
    if (_amDebounceTimers[pcid]) return Promise.resolve();
    // A live run consumes the in-memory queue itself, or — after an SW death
    // wiped it — finishes and lets the next tick deliver. Never inject here.
    if (typeof runningChatIds !== 'undefined' && runningChatIds[pcid]) return Promise.resolve();
    // HANDOFF-HOLD (tools/020): keep the record until the new chat is linked.
    if (typeof isHandoffHold === 'function' && isHandoffHold(pchat)) return Promise.resolve();
    // Nested parent that is itself a running sub (pool-tracked, may not be in
    // runningChatIds yet while queued).
    if (pchat.isSubAgent && pchat.subAgentId && _subPool.running[pchat.subAgentId]) return Promise.resolve();
    // REG391-1: respect an explicit user pause — keep the record parked; the
    // manual resume answers the rows and the answered-check clears it then.
    try {
        if (typeof isChatPaused === 'function' && isChatPaused(pcid)) return _notePendingWakePaused(pcid, rec);
    } catch (_) { /* unreadable pause state — proceed */ }
    // C2: a skeleton reads as an empty transcript — scanning it would re-push
    // delivered notices and never clear an answered record. Hydrate first and
    // re-enter; a hydrate miss keeps the record for the next tick.
    if (_subIsSkeleton(pchat)) {
        return _subHydrateChat(pcid).then(function(live) {
            return _subIsSkeleton(live) ? undefined : _drainOnePendingWake(rec);
        });
    }
    var msgs = Array.isArray(pchat.messages) ? pchat.messages : [];
    var notices = Array.isArray(rec.notices) ? rec.notices : [];
    var toPush = [];
    var anchor = -1;
    var hasRunOnly = false;
    notices.forEach(function(n) {
        if (!n) return;
        if (!n.text) { hasRunOnly = true; return; }
        var idx = -1;
        for (var i = msgs.length - 1; i >= 0; i--) {
            var m = msgs[i];
            if (m && m.role === 'user' && typeof m.content === 'string' && m.content.indexOf(n.text) !== -1) { idx = i; break; }
        }
        if (idx === -1) toPush.push({ text: n.text, subNotices: n.subNotices, hasUserText: n.hasUserText });
        else if (idx > anchor) anchor = idx;
    });
    if (!toPush.length) {
        // Every texted notice is already a transcript row. Anchor the
        // answered-check on the last of them (or, for a run-only wake, on the
        // last user row the pending run was meant to consume).
        if (anchor < 0 && hasRunOnly) {
            for (var j = msgs.length - 1; j >= 0; j--) {
                if (msgs[j] && msgs[j].role === 'user') { anchor = j; break; }
            }
        }
        if (anchor < 0) {
            // EXHAUSTED marker (bare, notices already delivered): keep it — it
            // preserves the spent attempts budget across re-persists (see
            // _markPendingWakeExhausted) until the TTL forgives it. Everything
            // else with no anchor is truly stale.
            if (rec.exhaustedAt) {
                if ((Date.now() - rec.exhaustedAt) > PENDING_WAKE_EXHAUST_TTL_MS) return clearPendingWake(pcid);
                return Promise.resolve();
            }
            return clearPendingWake(pcid); // nothing actionable
        }
        for (var k = anchor + 1; k < msgs.length; k++) {
            if (msgs[k] && msgs[k].role === 'assistant') {
                return clearPendingWake(pcid); // delivered AND consumed
            }
        }
        // Rows present but unanswered — the run was lost (Mode C); fall through.
    }
    // Linked to a new chat: leave the record for the migration; if that never comes, move it.
    var head = (typeof _subLineageHead === 'function' && _subLineageHead(pcid)) || pcid;
    if (toPush.length && head !== pcid) {
        var holdMs = (typeof HANDOFF_HOLD_MS !== 'undefined') ? HANDOFF_HOLD_MS : 30000;
        if (Date.now() - (pchat.continuedAt || 0) < holdMs) return Promise.resolve();
        if (chats[head] && !chats[head]._deleted) {
            if (typeof forwardLineageInjection === 'function') forwardLineageInjection(pcid);
            return _movePendingWake(pcid, head);
        }
    }
    var attempts = rec.attempts || 0;
    // PR626-FU (M1): consume the in-memory injection entry (if any) into the
    // rows about to be pushed. After an errored/paused run end (WAKE-DUR
    // Mode B, app/030-agent-loop.js) the report text sits in BOTH
    // pendingInjectionsByChatId AND this durable record — pushing the durable
    // copy while leaving the in-memory one queued would double-inject once
    // the run started below reaches flushPendingInjection. Called at PUSH
    // time only (after the L1 race re-check), so a run that slipped in keeps
    // its own queue intact. Entry text already sitting in a transcript row is
    // a stale duplicate — drop it instead of pushing a second copy. Images (a
    // queued user message coalesced into the entry) can't ride a bare text
    // row — re-queue them alone for flushPendingInjection to deliver.
    // C2: two-phase — returns { texts, commit }; the in-memory entry is only
    // consumed by commit(), which _pushPendingWakeRows calls once the rows
    // are actually in the transcript (never on a refused skeleton push).
    function _consumeMemEntry(texts) {
        var entry = (typeof pendingInjectionsByChatId !== 'undefined') ? pendingInjectionsByChatId[pcid] : null;
        if (!entry) return { texts: texts, commit: null };
        if (entry.text) {
            var c = chats[pcid];
            var ms = (c && Array.isArray(c.messages)) ? c.messages : [];
            var covered = false;
            for (var i = ms.length - 1; i >= 0; i--) {
                var m = ms[i];
                if (m && m.role === 'user' && typeof m.content === 'string' && m.content.indexOf(entry.text) !== -1) { covered = true; break; }
            }
            if (!covered) {
                // The coalesced entry text supersedes any durable notice it
                // contains (Mode B persists the whole coalesced injection).
                texts = texts.filter(function(t) { return entry.text.indexOf(t.text) === -1; });
                texts.push({ text: entry.text, subNotices: entry.subNotices, hasUserText: entry.hasUserText });
            }
        }
        var commit = function() {
            if (pendingInjectionsByChatId[pcid] !== entry) return; // replaced meanwhile
            if (entry.images && entry.images.length) {
                // Keep every other field; the text-bound metadata rode the row.
                var rest = {};
                Object.keys(entry).forEach(function(k) { if (k !== 'subNotices' && k !== 'hasUserText') rest[k] = entry[k]; });
                rest.text = null;
                rest.images = entry.images;
                pendingInjectionsByChatId[pcid] = rest;
            } else {
                delete pendingInjectionsByChatId[pcid];
            }
        };
        return { texts: texts, commit: commit };
    }
    function _pushConsumed() {
        var plan = _consumeMemEntry(toPush);
        return _pushPendingWakeRows(chats[pcid], plan.texts, plan.commit);
    }
    if (attempts >= PENDING_WAKE_MAX_ATTEMPTS) {
        console.error('[sub-agents] pending wake for', pcid, 'dropped after', attempts, 'delivery attempts — notice rows stay in the transcript for the next manual run');
        return Promise.resolve().then(function() {
            // PR626-FU (L2): hydrate an evicted chat before the final push,
            // same as the normal path below — saveChatsToStorage's
            // evicted-put guard would silently skip the persist and the rows
            // would vanish on the next SW/panel reload.
            if (pchat._payloadsEvicted && typeof ensureChatPayloads === 'function') {
                return ensureChatPayloads(pcid).catch(function(e) {
                    console.warn('[sub-agents] pending-wake cap-path hydration failed for', pcid, e);
                });
            }
        }).then(function() {
            // Chat deleted during the async hydrate — nothing to deliver to.
            if (typeof chats === 'undefined' || !chats[pcid] || chats[pcid]._deleted === true) return clearPendingWake(pcid);
            // PR626-FU (L1): a run may have started during the async hydrate
            // above — keep the record and retry on the next tick instead of
            // injecting a bare user row mid-stream. Same nested-sub guard as
            // the normal path below (a pool-tracked parent sub may not be in
            // runningChatIds yet while queued).
            if (typeof runningChatIds !== 'undefined' && runningChatIds[pcid]) return;
            if (pchat.isSubAgent && pchat.subAgentId && _subPool.running[pchat.subAgentId]) return;
            return _pushConsumed().then(function(pushed) {
                if (pushed === false) return; // C2: re-evicted skeleton — keep record + entry
                return _markPendingWakeExhausted(pcid, attempts);
            });
        });
    }
    // Bump BEFORE attempting so a crash mid-delivery still counts toward the cap.
    return _bumpPendingWakeAttempts(pcid).then(function() {
        // MEMFIX-FU (M1): hydrate an evicted chat before pushing rows — the
        // evicted-put guard in saveChatsToStorage would silently skip the
        // persist otherwise. Same handling as _wakeParentOnReport's idle arm.
        if (pchat._payloadsEvicted && typeof ensureChatPayloads === 'function') {
            return ensureChatPayloads(pcid).catch(function(e) {
                console.warn('[sub-agents] pending-wake hydration failed for', pcid, e);
            });
        }
    }).then(function() {
        // PR626-FU (L1): re-check the live-run guards from the top of this
        // function — a run can start during the async attempt-bump/hydrate
        // above, and a row pushed now would land mid-stream (bare user row
        // breaking safe alternation). Abort and KEEP the durable record: the
        // live run's flushPendingInjection clears delivered notices itself,
        // or the next heartbeat tick retries once the chat is idle again.
        // Chat deleted during the async attempt-bump/hydrate — abort: the
        // post-push tail would otherwise runAgent() a dead chat id / read the
        // stale pchat reference. Clear the record; nothing to deliver to.
        if (typeof chats === 'undefined' || !chats[pcid] || chats[pcid]._deleted === true) { clearPendingWake(pcid); return true; }
        if (typeof runningChatIds !== 'undefined' && runningChatIds[pcid]) return true;
        if (pchat.isSubAgent && pchat.subAgentId && _subPool.running[pchat.subAgentId]) return true;
        // C2: a refused push (re-evicted skeleton) aborts — record kept, no run.
        return _pushConsumed().then(function(pushed) { return pushed === false; });
    }).then(function(aborted) {
        if (aborted) return;
        if (pchat.isSubAgent) {
            // Parent is itself a sub — wake through the cascade entry point so
            // pool-slot accounting stays correct (mirrors _wakeParentOnReport's
            // nested arm). Bare wake: the sub resumes on the rows just pushed.
            if (pchat.subAgentId && typeof _wakeSubAgentImpl === 'function') {
                var wres = _wakeSubAgentImpl({ agent_id: pchat.subAgentId }, null, true);
                if (wres && wres.success === false) {
                    console.warn('[sub-agents] pending-wake nested wake refused for', pchat.subAgentId, wres.error);
                }
            }
            return;
        }
        if (typeof runAgent !== 'function') return;
        // Fire-and-forget (record kept; answered-check on a later tick clears
        // it, so a run that errors before the model saw the row is retried).
        Promise.resolve().then(function() { return runAgent(pcid); })
            .catch(function(err) {
                console.warn('[sub-agents] pending-wake run failed for', pcid, err, '— durable record kept for the next heartbeat tick');
            });
    });
}

// Entry point for the 30s agent-heartbeat alarm (background.js, after
// _swResumeIfNeeded). Safe to call any time in the SW; single-flight.
function drainPendingWakes() {
    if (_drainPendingWakesInFlight) return Promise.resolve();
    _drainPendingWakesInFlight = true;
    var boot = (typeof self !== 'undefined' && self._swBootReady) ? self._swBootReady : Promise.resolve();
    return boot.then(function() {
        return listPendingWakes();
    }).then(function(recs) {
        if (!recs || !recs.length) return;
        // WIPE-GUARD parity (worker/115-storage.js): never act on an
        // unhydrated chats global — retry on the next tick instead.
        if (typeof _chatsHydrated !== 'undefined' && !_chatsHydrated) return;
        return Promise.all(recs.map(function(rec) {
            return _drainOnePendingWake(rec).catch(function(e) {
                console.warn('[sub-agents] pending-wake drain failed for', rec && rec.parentChatId, e);
            });
        }));
    }).then(function() {
        return _releaseDrainPendingWakes();
    }, function(e) {
        console.warn('[sub-agents] drainPendingWakes failed', e);
        return _releaseDrainPendingWakes();
    });
}

// ---------- C5: debounced idle-parent agent_message wakes ----------
// SYMPTOM: a chatty sub sending several agent_message(to:'parent') updates
// to an IDLE parent started one parent run per message. Fix: agentMessage's
// idle arm still pushes the model row and persists the durable pending wake
// IMMEDIATELY (an SW death loses nothing — drainPendingWakes delivers the
// record after a restart, when this in-memory map is empty); only the RUN
// START is debounced: one timer per parent chat id, a FIXED window of
// AGENT_MESSAGE_WAKE_DEBOUNCE_MS from the first idle message (later messages
// join without extending it — worst-case latency = the window). On fire →
// ONE runAgent that consumes every notice row pushed meanwhile. Immediate
// wakes cancel it: _wakeParentOnReport's idle arm, and every run start
// (runAgent claiming the chat, app/030-agent-loop.js — a user message, a
// resume, the heartbeat drain), since that run answers the same rows. A
// parent running at fire time gets no second run. setTimeout/clearTimeout
// are looked up at call time (test seam).
var AGENT_MESSAGE_WAKE_DEBOUNCE_MS = 20000;
var _amDebounceTimers = {};

function _scheduleAgentMessageWake(pcid) {
    if (!pcid) return false;
    if (_amDebounceTimers[pcid]) return false; // join the open window
    var entry = { firstAt: Date.now(), timer: null };
    _amDebounceTimers[pcid] = entry;
    entry.timer = setTimeout(function() { _fireAgentMessageWake(pcid, entry); }, AGENT_MESSAGE_WAKE_DEBOUNCE_MS);
    return true;
}

function _cancelAgentMessageWake(pcid) {
    var entry = pcid ? _amDebounceTimers[pcid] : null;
    if (!entry) return false;
    delete _amDebounceTimers[pcid];
    try { clearTimeout(entry.timer); } catch (_) { /* best-effort */ }
    return true;
}

function _fireAgentMessageWake(pcid, entry) {
    if (!entry || _amDebounceTimers[pcid] !== entry) return false; // cancelled / superseded
    delete _amDebounceTimers[pcid];
    try {
        var pchat = (typeof chats !== 'undefined') ? chats[pcid] : null;
        if (!pchat || pchat._deleted === true) return false;
        if (pchat.isSubAgent) return false; // never a raw runAgent for a sub chat
        // Running: that run already holds the rows (pushed before it claimed
        // the chat) — no second run.
        if (typeof runningChatIds !== 'undefined' && runningChatIds[pcid]) return false;
        // HANDOFF-HOLD: the durable record keeps the notice.
        if (typeof isHandoffHold === 'function' && isHandoffHold(pchat)) return false;
        // REG391-1 pause respect (same flags as the idle arm): rows stay
        // parked; the durable record waits for the manual resume.
        try {
            if (typeof isChatPaused === 'function' && isChatPaused(pcid)) return false;
            if (typeof pausedChats !== 'undefined' && pausedChats[pcid] === true) return false;
            if (typeof pausedChatIds !== 'undefined' && pausedChatIds[pcid] === true) return false;
        } catch (_) { /* unreadable pause state — treat as not paused */ }
        if (typeof runAgent !== 'function') return false;
        Promise.resolve()
            .then(function() { return runAgent(pcid); })
            .catch(function(err) {
                console.warn('[sub-agents] agent_message(parent): debounced wake run failed for', pcid, err, '— durable pending wake kept for heartbeat retry');
            });
        return true;
    } catch (e) {
        console.warn('[sub-agents] debounced agent_message wake failed for', pcid, e);
        return false;
    }
}

// ---------- Wake-the-parent on report (P2) ----------
// SYMPTOM this fixes: when a sub reported (explicit report_to_parent,
// auto-report, crash, bare sleep_self), the report row
// landed in the parent TRANSCRIPT but the parent AGENT only learned about
// it on the user's next message — an idle parent never started a run, so
// fire-and-forget delegation silently stalled.
//
// Delivery matrix (mirrors _notifySubLifecycle's live-vs-idle split and
// _handlePanelSendMessage's idle arm in src/js/worker/130-port-bridge.js):
//   • spawn handle has live awaiters AND parent loop is live → SKIP
//     entirely — the parent is blocked in await_handle and the settle
//     already delivers the report into that very turn.
//   • parent loop live (runningChatIds / pool) → coalesce the notice into
//     pendingInjectionsByChatId; flushPendingInjection (030-agent-loop.js)
//     consumes it at a safe alternation point mid-run. Multiple reporters
//     merge into one injection (text concat), same as agent_message.
//   • parent idle + parent is itself a SUB (nested) → wake through
//     _wakeSubAgentImpl(…, isInternalCascade=true) so pool-slot accounting
//     stays correct — never a raw runAgent for a sub chat.
//   • parent idle top-level chat → push a notice user row, persist, and
//     START a run (the _handlePanelSendMessage idle arm, minus the
//     user-attachment handling). REG391-1: if the USER explicitly paused
//     the chat, the notice row is still pushed (consumed on manual
//     resume) but the pause is respected — no flag clearing, no run.
//
// opts.hadAwaiters: sampled by the caller BEFORE _resolveSpawnHandle (see
// _spawnHandleHasAwaiters). opts.noticeDelivered: the caller already pushed
// a model-visible notice via _notifySubLifecycle (error paths) — only the
// run-start half is still needed; pushing a second row would duplicate.
// PASSIVE-NOTICE: one-line headline for the passive report row — the first
// non-empty summary line, leading markdown heading/list/quote markers
// stripped, clamped to ~200 chars.
function _passiveReportHeadline(summary) {
    var lines = String(summary || '').split('\n');
    for (var i = 0; i < lines.length; i++) {
        var l = lines[i].replace(/^\s*(?:#{1,6}\s+|[-*>]\s+)/, '').trim();
        if (!l) continue;
        if (l.length > 200) l = l.slice(0, 199).replace(/\s+\S*$/, '') + '\u2026';
        return l;
    }
    return '';
}

// PASSIVE-NOTICE: the wake_parent:false arm of _wakeParentOnReport. Appends
// a UI-only role:'sub_msg' row (kind:'passive_report') at the CURRENT end of
// the parent transcript: sub name, status, one-line headline and a "View
// agent" button (renderSubAgentMessage, ui/175-sub-agent-ui.js). Like every
// sub_msg row it is dropped from API payloads (unknown roles map to null in
// buildAPIMessages, app/020-api-messages.js), so the parent MODEL's context
// is unchanged, no run is started and no durable pending wake is persisted —
// the opt-out stays an opt-out. Skipped when:
//   • opts.noticeDelivered — _notifySubLifecycle already pushed a visible row;
//   • the parent is live AND blocked in await_handle / await_any / await_all
//     on this handle (opts.hadAwaiters, sampled before the settle) — the
//     settle itself delivers the report into that turn.
// Returns true when a row was (or, for a payload-evicted parent, will be)
// appended.
function _postPassiveReportNotice(rec, report, opts) {
    opts = opts || {};
    try {
        if (!rec || opts.noticeDelivered) return false;
        var pcid = rec.parent_chat_id;
        if (!pcid || typeof chats === 'undefined' || !chats[pcid]) return false;
        // Live check — same shape as _wakeParentOnReport / _notifySubLifecycle.
        var live = !!(typeof runningChatIds !== 'undefined' && runningChatIds[pcid]);
        if (!live && chats[pcid].isSubAgent && chats[pcid].subAgentId) {
            var _ppSub = _subAgents[chats[pcid].subAgentId];
            live = !!(_ppSub && _subPool.running[_ppSub.agent_id]);
        }
        if (opts.hadAwaiters && live) return false;
        var row = {
            role: 'sub_msg',
            kind: 'passive_report',
            subAgentId: rec.agent_id,
            subAgentName: rec.name,
            subChatId: rec.chat_id,
            status: (report && report.status) || 'done',
            text: _passiveReportHeadline(report && report.summary),
            // Full (already summary_cap-bounded) report text for the card's
            // chevron expander — `text` stays the one-line headline. UI-only
            // row: sub_msg rows never reach the model payload.
            fullText: String((report && report.summary) || '').trim(),
            handle: rec.spawn_handle_id || null,
            createdAt: Date.now()
        };
        // Hydrate a payload-evicted parent FIRST (same ordering as
        // _wakeParentOnReport's _wpDeliver): the evicted-put guard
        // (worker/115-storage.js) would otherwise silently skip the save.
        var _ppDeliver = function() {
            var pchat = chats[pcid];
            if (!pchat) return;
            // C2: never seed a 1-row array over an un-hydrated skeleton.
            if (!_subAppendRows(pchat, [row])) {
                console.warn('[sub-agents] passive report notice skipped — parent still evicted', pcid);
                return;
            }
            _repaintParent(pcid); // persists + repaints/broadcasts
        };
        if (chats[pcid]._payloadsEvicted && typeof ensureChatPayloads === 'function') {
            ensureChatPayloads(pcid).then(_ppDeliver, _ppDeliver);
        } else {
            _ppDeliver();
        }
        return true;
    } catch (e) {
        console.warn('[sub-agents] _postPassiveReportNotice failed for', rec && rec.agent_id, e);
        return false;
    }
}

function _wakeParentOnReport(rec, report, opts) {
    opts = opts || {};
    try {
        if (!rec) return false;
        _subLazyReparent(rec); // chat lineage: route to the continuation
        // wake_parent:false opt-out (spawn-time, or a wake_sub_agent
        // override): never wake / inject into the parent MODEL — but still
        // surface the report to the USER with a passive UI-only row
        // (PASSIVE-NOTICE, _postPassiveReportNotice). Before this, a
        // fire-and-forget sub the parent never awaited reported into the
        // void: the only trace was the spawn-position card far up the
        // transcript.
        if (rec.wake_parent === false) {
            _postPassiveReportNotice(rec, report, opts);
            return false; // no wake
        }
        var pcid = rec.parent_chat_id;
        if (!pcid || typeof chats === 'undefined' || !chats[pcid]) return false;
        // Live check — same shape as _notifySubLifecycle.
        var live = !!(typeof runningChatIds !== 'undefined' && runningChatIds[pcid]);
        var parentSubRec = null;
        if (chats[pcid].isSubAgent && chats[pcid].subAgentId) {
            parentSubRec = _subAgents[chats[pcid].subAgentId] || null;
            if (!live && parentSubRec) live = !!_subPool.running[parentSubRec.agent_id];
        }
        // (1) Parent blocked in await_handle — the settle delivers; skip.
        if (opts.hadAwaiters && live) return false;
        // HANDOFF-HOLD: queue like a live parent. After the awaiter check: no
        // run is left to receive the settle, so skipping would drop the report.
        if (!live && typeof isHandoffHold === 'function' && isHandoffHold(chats[pcid])) live = true;
        // NL-FIX: keep the summary's LINE STRUCTURE in the notice. The old
        // first-line-only cut (split('\n')[0]) silently dropped every line
        // after the first from multi-line report summaries, which read as
        // "newlines not rendered" in the parent-chat notice bubble.
        // NOTICE-MD: the parent-chat renderer (renderSubReportNotices,
        // ui/175-sub-agent-ui.js) parses this EXACT shape into a designed
        // callout — header row (icon + name + id + status pill), the summary
        // through formatContent (the same markdown pipeline assistant
        // messages use), and the await_handle boilerplate as a muted footer.
        // FULL-SUMMARY (no clamp): the parent receives the ENTIRE trimmed
        // summary inline — the old ~300-char snippet forced an
        // await_handle/agent_status round-trip to read what the sub already
        // said. Size is still bounded upstream: reportToParent soft-caps the
        // STORED summary at rec.summary_cap_bytes (4KB default) BEFORE this
        // notice is built, so that cap is the effective notice bound; and a
        // genuinely oversized user row would be cached by
        // processUserMessageForCache (core/100-cached-results.js →
        // maybeCacheUserContent in app/020-api-messages.js) like any long
        // pasted user message.
        // The summary and the boilerplate stay on their OWN LINES (single
        // '\n', NOT '\n\n' — the notice must stay compact and the renderer
        // regex eats the line breaks).
        // The trailing '— full report via await_handle(…)' line is KEPT
        // deliberately: it is the STRUCTURAL TERMINATOR that SUB_NOTICE_RE
        // (renderSubReportNotices, ui/175-sub-agent-ui.js) anchors the end of
        // the summary capture on. A footerless notice body has no intrinsic
        // end, so any text coalesced AFTER it into the same injected row
        // (e.g. user text typed mid-run — app/040-send-message.js appends
        // '\n\n' + newText AFTER the queued notice) would be swallowed into
        // the sub's card body. The card hides the line visually, and it stays
        // truthful: await_handle returns the full STRUCTURED report (data +
        // artifacts), not just this summary.
        var _sum = String((report && report.summary) || '').trim();
        var notice = _withWakeFinalReminder('Sub-agent "' + (rec.name || rec.agent_id) + '" (' + rec.agent_id + ') reported ('
            + ((report && report.status) || 'done') + ')' + (_sum ? ':\n' + _sum : '')
            + '\n— full report via await_handle("' + rec.spawn_handle_id + '") or agent_status.', pcid);
        var _rStatus = (report && report.status) || 'done';
        var _meta = _subNoticeMeta(_rStatus === 'need_input' ? 'mid' : 'final', rec.agent_id, rec.name, _rStatus, _sum, notice);
        if (live) {
            // (3) Mid-run: queue for flushPendingInjection; coalesce with any
            // earlier reporter / lifecycle notice already waiting.
            if (opts.noticeDelivered) {
                // WAKE-DUR (Mode A): _notifySubLifecycle already queued its
                // lifecycle notice AND persisted that EXACT text durably (its
                // live arm). Do NOT persist THIS report's differently-worded
                // notice here: the text actually flushed to the transcript is
                // the lifecycle text, so clearDeliveredPendingWakes'
                // containment check would never match this report notice —
                // the durable record would survive every normal flush and the
                // heartbeat drain would inject a DUPLICATE row + spurious run
                // once the parent went idle.
                return false; // _notifySubLifecycle already queued + persisted one
            }
            if (typeof pendingInjectionsByChatId !== 'undefined') {
                _queueNoticeInjection(pcid, notice, [_meta]);
                // WAKE-DUR (Mode A): the in-memory queue above dies with the
                // MV3 SW. Mirror it durably; flushPendingInjection's targeted
                // clear (clearDeliveredPendingWakes) drops it on normal
                // delivery, the heartbeat drain delivers it after an SW death.
                persistPendingWake(pcid, notice, rec.agent_id, { subNotices: [_meta] });
                return true;
            }
            return false;
        }
        // Idle parent.
        if (parentSubRec) {
            // (2) Nested: the parent is itself a sub — wake via the cascade
            // entry point for pool-slot accounting. The instruction carries
            // the notice (skipped when _notifySubLifecycle already pushed a
            // user row into the sleeping parent's transcript — the bare wake
            // still resumes on that row, keeping safe alternation).
            // M11: respect a PAUSE of the sub-parent. _wakeSubAgentImpl
            // deletes pausedChats[chat_id] and re-queues the loop, which
            // silently overrode a user pause / a parent-chat pause cascade.
            // (pausedChats alone is NOT a pause signal here — report_to_parent
            // / sleep_self set it as the sleeping sub's park flag.) Deliver the
            // notice durably instead and let the resume consume it:
            //   • running (parent-paused, loop exited) → direct transcript row
            //     (no live loop — same as agent_message's idle arm), consumed
            //     when resumeDescendantsOfChat re-queues the sub;
            //   • sleeping (user-paused) → rec.inbox, drained by the next wake.
            var _npPaused = false;
            try {
                _npPaused = !!(parentSubRec.paused_by_parent_chat
                    || _pausedByParentChat[pcid]
                    || (chats[pcid] && chats[pcid].pausedByUser === true));
            } catch (_) { _npPaused = false; }
            if (_npPaused) {
                if (!opts.noticeDelivered) {
                    if (parentSubRec.state === 'running' && (Array.isArray(chats[pcid].messages) || _subIsSkeleton(chats[pcid]))) {
                        // Sanctioned push + persist (_pushPendingWakeRows — same
                        // row shape as the idle arm below). The evicted-put guard
                        // (worker/115-storage.js) skips a payload-evicted chat, so
                        // hydrate FIRST, then push + persist — the same ordering
                        // as _wpDeliver below (ensureChatPayloads never rejects by
                        // contract; the rejection arm still delivers). A hydrated
                        // chat stays fully synchronous. (Write-site ratchet, RFC
                        // Flux Phase 1: no ad-hoc save / chat-field poke here.)
                        var _npDeliver = function() {
                            var _npChat = chats[pcid];
                            if (!_npChat) return;
                            _pushPendingWakeRows(_npChat, [{ text: notice, subNotices: [_meta] }]).then(function(pushed) {
                                // C2: hydrate miss — park the notice durably (heartbeat drain)
                                // instead of losing it.
                                if (pushed === false) persistPendingWake(pcid, notice, rec.agent_id, { subNotices: [_meta] });
                            });
                        };
                        if (chats[pcid]._payloadsEvicted && typeof ensureChatPayloads === 'function') {
                            ensureChatPayloads(pcid).then(_npDeliver, _npDeliver);
                        } else {
                            _npDeliver();
                        }
                    } else {
                        parentSubRec.inbox = parentSubRec.inbox || [];
                        parentSubRec.inbox.push({ kind: 'report', from: rec.agent_id, content: notice, at: Date.now(), subNotice: _meta });
                    }
                }
                parentSubRec.last_activity_at = Date.now();
                _subAgentsPersist(parentSubRec);
                return false;
            }
            var wargs = { agent_id: parentSubRec.agent_id };
            if (!opts.noticeDelivered) { wargs.instruction = notice; wargs._subNotices = [_meta]; }
            // PR390-FU-2: a refused wake here is currently structurally
            // unreachable (this arm requires !live, the resurrect guard
            // requires runningChatIds) — but if _wakeSubAgentImpl ever gains a
            // new failure mode, a silently-lost parent wake is the worst
            // possible outcome. Log loudly instead of ignoring the result.
            var _npWakeRes = _wakeSubAgentImpl(wargs, null, true);
            if (_npWakeRes && _npWakeRes.success === false) {
                console.warn('[sub-agents] _wakeParentOnReport: nested parent wake refused for', parentSubRec.agent_id, _npWakeRes.error);
                return false;
            }
            return true;
        }
        // Top-level idle chat — mirror _handlePanelSendMessage's idle arm:
        // push the row, persist, start the loop.
        // REG391-1: respect an explicit user pause. The old arm cleared the
        // pause flags like _handlePanelSendMessage does — but THERE the actor
        // is the user (a genuine send implies resume); HERE the actor is an
        // autonomous sub report/crash/budget-stop (wake_parent defaults ON),
        // so clearing silently overrode explicit user intent and force-started
        // a paused chat. Leave the notice row parked in the transcript — the
        // model consumes it when the user resumes.
        var _wpPaused = false;
        try {
            if (typeof isChatPaused === 'function' && isChatPaused(pcid)) _wpPaused = true;
            if (typeof pausedChats !== 'undefined' && pausedChats[pcid] === true) _wpPaused = true;
            if (typeof pausedChatIds !== 'undefined' && pausedChatIds[pcid] === true) _wpPaused = true;
        } catch (_) { /* unreadable pause state — treat as not paused */ }
        // C5: an immediate wake — cancel a pending debounced agent_message
        // wake NOW (before any async hydration, so its timer can't start a
        // competing run meanwhile); the run below consumes those
        // already-pushed notice rows too. Paused: nothing starts here and
        // the timer's own fire re-checks the pause.
        if (!_wpPaused) _cancelAgentMessageWake(pcid);
        // MEMFIX-FU (M1): the parent chat may be payload-evicted (the SW
        // loader strips ALL chats at load — worker/115-storage.js) and this
        // arm bypasses the port-bridge run-agent hydration gate. On an
        // evicted chat the saveChatsToStorage put is silently SKIPPED by the
        // evicted-put guard (the notice row + the whole following turn would
        // be lost on the next SW restart) and buildApiMessages would emit
        // image_url:{url: undefined} vision blocks for evicted screenshots
        // (provider 400). Hydrate FIRST, then push + persist + run. When the
        // chat is already hydrated this path stays fully synchronous —
        // identical ordering to the pre-fix behavior. ensureChatPayloads
        // never rejects by contract (core/130-indexeddb.js — a failed
        // hydration logs, keeps the flags and resolves); the rejection arm
        // below is purely defensive and still delivers the wake rather than
        // silently dropping a parent report.
        var _wpDeliver = function() {
            var pchat = chats[pcid];
            if (!pchat) return;
            if (!opts.noticeDelivered && Array.isArray(pchat.messages)) {
                pchat.messages.push(_noticeRow(notice, [_meta]));
            }
            if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
            // WAKE-DUR (Mode C): the async runAgent start below can be lost
            // (SW death between the row-persist above and the run start, or a
            // rejection). Persist the wake durably BEFORE starting the run —
            // the heartbeat drain retries it and clears the record once an
            // assistant reply follows the notice row. noticeDelivered: the
            // row came from _notifySubLifecycle (text unknown here), so
            // persist a run-only wake (text null — only the run is retried).
            persistPendingWake(pcid, opts.noticeDelivered ? null : notice, rec.agent_id, opts.noticeDelivered ? null : { subNotices: [_meta] });
            // Paused: leave the notice row parked (see REG391-1 above).
            if (_wpPaused) return;
            if (typeof runAgent === 'function') {
                // Same async-rejection guard as _drainPool: runAgent is async and
                // its own driver; an early-return on runningChatIds (two subs
                // reporting in the same tick) is harmless.
                Promise.resolve()
                    .then(function() { return runAgent(pcid); })
                    .catch(function(err) {
                        // WAKE-DUR (Mode C): the durable record persisted above
                        // is deliberately KEPT — the heartbeat drain retries.
                        console.warn('[sub-agents] wake-parent run failed for', pcid, err, '— durable pending wake kept for heartbeat retry');
                    });
            }
        };
        if (chats[pcid] && chats[pcid]._payloadsEvicted && typeof ensureChatPayloads === 'function') {
            ensureChatPayloads(pcid).then(_wpDeliver, function(err) {
                console.warn('[sub-agents] wake-parent hydration failed for', pcid, err);
                _wpDeliver();
            });
        } else {
            _wpDeliver();
        }
        if (_wpPaused) return false;
        return true;
    } catch (e) {
        console.warn('[sub-agents] _wakeParentOnReport failed for', rec && rec.agent_id, e);
        return false;
    }
}

function _resolveSpawnHandle(agentId, payload) {
    var rec = _subAgents[agentId];
    if (!rec) return;
    _subLazyReparent(rec); // chat lineage: settle into the continuation's bucket
    var hid = rec.spawn_handle_id;
    var d = _spawnDeferreds[hid];
    if (!d) return; // already resolved
    delete _spawnDeferreds[hid];
    // Prune the spawn handle from rec.pending_handles. Subs are initialized
    // with pending_handles:[spawn_handle_id] and that entry was never being
    // cleared on settlement — so agent_status() kept returning
    // pending_handles:1 forever on settled subs, which looked like a leak
    // ("sub is sleeping but still has 1 pending handle?"). The handle IS
    // settled at this point (we just resolved the deferred), so the rec
    // should reflect that.
    if (Array.isArray(rec.pending_handles)) {
        var _phIdx = rec.pending_handles.indexOf(hid);
        if (_phIdx >= 0) rec.pending_handles.splice(_phIdx, 1);
    }
    // Map the report's logical status onto the outer handle's lifecycle
    // status so the parent's `await_handle` snapshot is self-describing.
    // Without these branches the handle would always settle as `done`
    // (success) even when the embedded report was a crash, which was easy
    // for callers to miss — `if (snap.status==='done') useResult` would
    // happily consume an error report.
    //
    //   cancelled  → Handles.cancel — snapshot.status='cancelled', error=reason
    //   error      → Handles.errorWith — snapshot.status='error',
    //                  error=summary, result=full payload
    //   done/need_input → plain d.resolve — snapshot.status='done',
    //                  result=payload (status field carries done|need_input)
    //
    // The .then guard in Handles._startHandle (status !== 'pending' check)
    // preserves the pre-settled state when the deferred eventually resolves.
    if (payload && payload.status === 'cancelled') {
        if (typeof Handles !== 'undefined' && Handles.cancel) {
            try {
                Handles.cancel(rec.parent_chat_id, hid,
                    (payload.summary || payload.error || 'sub-agent stopped'));
            } catch (_) { /* ignore — best effort */ }
        }
    } else if (payload && payload.status === 'error') {
        if (typeof Handles !== 'undefined' && Handles.errorWith) {
            try {
                Handles.errorWith(rec.parent_chat_id, hid,
                    (payload.summary || payload.error || 'sub-agent reported error'),
                    payload);
            } catch (_) { /* ignore — best effort */ }
        }
    }
    d.resolve(payload);
}

// ---------- report_to_parent ----------

// ---------- Live sub-agent card (parent transcript) ----------
// A sub-agent is represented by ONE evolving `sub_report` row in the parent
// chat, pushed at spawn time (status:'running', spinner) and updated in place
// as the sub makes progress (agent_message -> parent), then finalized on
// report_to_parent / auto-report / stop. _findSubAgentCard locates that row;
// _repaintParent persists + notifies via ONE path: the 'messagesAppended'
// emit. Page-side, the handler in app/036-agent-event-handlers-page.js
// renders iff the parent chat is on screen; SW-side, the broadcast bridge
// (worker/100-agent-event-broadcast.js) inlines the parent-chat snapshot and
// relays to every panel, whose own handler applies the same gate.
function _findSubAgentCard(parentChatId, agentId) {
    var pc = (typeof chats !== 'undefined') ? chats[parentChatId] : null;
    if (!pc || !pc.messages || !agentId) return null;
    for (var i = pc.messages.length - 1; i >= 0; i--) {
        var m = pc.messages[i];
        if (m && m.role === 'sub_report' && m.subAgentId === agentId) return m;
    }
    return null;
}
// C2: a same-length IN-PLACE card edit passes core/130's ref+len durable
// proof, so the cold sweep could evict the chat before the save commits and
// drop the edit. Clear the proof before saving (no-op without the helper).
function _subCardEdited(parentChatId) {
    try {
        var pc = (typeof chats !== 'undefined' && chats) ? chats[parentChatId] : null;
        if (pc && typeof unmarkChatMessagesDurable === 'function') unmarkChatMessagesDurable(pc);
    } catch (_) { /* ignore */ }
}
function _repaintParent(parentChatId) {
    // SW-EVICT (PR #1093 review): every caller mutated the parent's sub_report
    // card IN PLACE. An evicted parent (_payloadsEvicted — now the norm for an
    // idle parent after the SW post-save sweep) is skipped by the save's
    // put-loop, so the mutation was silently dropped. Stamp it dirty so the
    // save routes it through _rescueDirtyEvictedChat (hydrate -> save).
    try {
        var _rpc = (typeof chats !== 'undefined' && chats) ? chats[parentChatId] : null;
        if (_rpc && _rpc._payloadsEvicted) _rpc._dirtyWhileEvicted = true;
    } catch (_) { /* ignore */ }
    if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
    // Single render path (flux QW5): no direct renderMessages() here. The
    // emit below reaches app/036's 'messagesAppended' handler synchronously
    // when this runs page-side (the old direct call rendered a second time
    // right after it), and via the port broadcast when this runs SW-side
    // (where renderMessages doesn't exist anyway). No force flag: panels
    // viewing OTHER chats used to full-rebuild their own transcript for
    // every sub-card progress tick; the inlined snapshot merge in app/045
    // keeps their replica fresh without a repaint.
    try {
        if (typeof AgentEvents !== 'undefined' && AgentEvents.emit) {
            AgentEvents.emit('messagesAppended', { chatId: parentChatId, reason: 'sub-agent-card' });
        }
    } catch (_) { /* ignore */ }
}
// Finalize the live parent card for `rec` with `report` — but only if the
// card is still non-terminal (running/partial). Terminal cards are
// authoritative (an explicit report_to_parent already landed) and are left
// alone. Used by every "the sub is over" path that doesn't push its own
// report row: auto-report / crash (onSubAgentRunFinished), stop_sub_agent,
// _markErrored, the boot orphan-rewrite, and the tombstone GC (so a card
// can never outlive its record as a permanent spinner).
function _finalizeSubAgentCard(rec, report) {
    if (!rec || !report) return false;
    // Stale-card fix: settling implies the progress card must stop spinning,
    // even when the sub never issued a final update_action_state.
    _reconcileSubActionState(rec, report.status);
    try {
        // C2: a skeleton parent is hydrated first (deferred → Promise; no
        // caller reads the result). A hydrate miss finds no card → no write.
        return _subWithChat(rec.parent_chat_id, function() {
        var card = _findSubAgentCard(rec.parent_chat_id, rec.agent_id);
        if (!card) return false;
        var st = card.report && card.report.status;
        if (st === 'done' || st === 'error' || st === 'need_input' || st === 'cancelled') return false;
        card.report = report;
        if (rec.chat_id) card.subChatId = rec.chat_id;
        if (rec.name) card.subAgentName = rec.name;
        _subCardEdited(rec.parent_chat_id);
        _repaintParent(rec.parent_chat_id);
        return true;
        });
    } catch (_) { return false; }
}

// Stale progress card fix: a sub that settles (report_to_parent / auto-report
// / stop / crash / sleep_self) WITHOUT issuing a final update_action_state
// leaves rec.action_state.state at 'running' (or 'waiting'), so the UI keeps
// showing a RUNNING badge + spinner for an agent that is actually settled.
// Flip a NON-terminal action_state to the terminal state implied by the
// report status. Terminal action_states (done/error/finished/pr_opened/
// finished_with_caveat) were set explicitly by the sub and are authoritative
// — NEVER overwritten. label/tasks/output are kept as-is.
var _AS_TERMINAL = { done: 1, error: 1, finished: 1, pr_opened: 1, finished_with_caveat: 1 };
function _reconcileSubActionState(rec, reportStatus) {
    try {
        if (!rec || !rec.action_state || _AS_TERMINAL[rec.action_state.state]) return false;
        var next = (reportStatus === 'error' || reportStatus === 'cancelled') ? 'error'
                 : (reportStatus === 'need_input') ? 'stuck'
                 : 'done';
        rec.action_state.state = next;
        rec.action_state.at = Date.now();
        _subAgentsPersist(rec);
        var _asAt = rec.action_state.at;
        // C2: card part via _subWithChat (sync for a resident parent).
        _subWithChat(rec.parent_chat_id, function() {
        var card = _findSubAgentCard(rec.parent_chat_id, rec.agent_id);
        if (card && card.actionState && !_AS_TERMINAL[card.actionState.state]) {
            card.actionState.state = next;
            card.actionState.at = _asAt;
            _subCardEdited(rec.parent_chat_id);
            _repaintParent(rec.parent_chat_id);
        }
        });
        return true;
    } catch (_) { return false; }
}

// ---------- RES-6: lifecycle resilience helpers ----------

// Transient-error classifier for the crash auto-retry path. No shared
// classification exists elsewhere (lastApiError carries an opaque message
// string), so match the common network / timeout / throttling shapes the
// streaming layer surfaces. Conservative on purpose: unknown errors are NOT
// transient (no retry) — a wrong 'transient' verdict would burn the single
// retry on a deterministic failure.
function _isTransientSubError(msg) {
    // Its "messages.429.content.0" path is not a status code.
    if (!msg || /block is bound to a different conversation/i.test(String(msg))) return false;
    return /failed to fetch|networkerror|network error|fetch failed|load failed|timeout|timed out|econnreset|econnrefused|enotfound|enetunreach|etimedout|socket hang up|connection[ ](reset|refused|closed|aborted)|temporarily unavailable|overloaded|rate.?limit|too many requests|\b(429|502|503|504|529)\b/i.test(String(msg));
}

// PR383-R5: throttle-class subset of the transient errors above. These mean
// the provider is actively shedding load — an IMMEDIATE synchronous replay is
// near-guaranteed to fail again and burns the single per-crash auto-retry.
// The auto-retry path delays this class before re-queueing (escalating
// schedule below, up to SUBAGENT_THROTTLE_MAX_RETRIES attempts);
// connection/fetch/timeout-class errors keep the single immediate retry.
function _isThrottleSubError(msg) {
    if (!msg || /block is bound to a different conversation/i.test(String(msg))) return false;
    return /rate.?limit|too many requests|overloaded|temporarily unavailable|\b(429|529)\b/i.test(String(msg));
}

// Human-facing error headline. Belt-and-braces companion to the streaming
// layer's conciseApiErrorBody (background.js): strip any inline raw JSON
// payload (provider bodies used to be appended verbatim, flooding the
// parent's notice card, the lifecycle retry row and agent_status) and
// hard-cap the length. Generic: ANY long error is shortened, short errors
// pass through untouched. The full raw message is logged to the console
// whenever shortening occurred, so nothing is lost for debugging.
function _shortSubErrorHeadline(msg, cap) {
    var raw = String(msg == null ? '' : msg);
    var t = raw.replace(/\s+/g, ' ').trim();
    // Drop a trailing parenthesized JSON blob: 'Headline. ({"type":"error",…)'
    t = t.replace(/\s*\(\s*[\[{][\s\S]*$/, '');
    // Inline JSON without parens: cut at the first brace when what follows
    // looks like a JSON object ('"key":'), keeping the prose prefix.
    var br = t.search(/[\[{]/);
    if (br > 20 && /"[\w-]+"\s*:/.test(t.slice(br))) t = t.slice(0, br).trim();
    // Tidy dangling separators left by a strip ('…failed:', '…reached —').
    t = t.replace(/[\s:;,\u2014\u2013-]+$/, '');
    cap = cap || 240;
    if (t.length > cap) t = t.slice(0, cap).trim() + '\u2026';
    if (!t) t = 'unknown error';
    if (t !== raw.trim()) {
        try { console.warn('[SubAgents] error headline shortened; full error:', raw); } catch (_) {}
    }
    return t;
}

// Throttle-class crashes get a DEEPER retry budget than the single generic
// transient retry — the provider is shedding load (429/529), so patience
// wins where a lone replay burns out. Delays escalate per attempt; the
// budget resets alongside _retry_used on the next successful turn (tool
// call dispatched, clean finish, or report_to_parent).
var SUBAGENT_THROTTLE_MAX_RETRIES = 3;
var SUBAGENT_THROTTLE_RETRY_DELAYS_MS = [8000, 20000, 45000];

// ───── Auto-escalation policy (Orchestrator §5) ────────────────────
// After this many 'revision_requested' verdicts on a sub's deliverables,
// agent_status snapshots and wake_sub_agent results include an
// escalation_suggestion. SUGGESTION ONLY — nothing is ever auto-respawned
// or auto-escalated; the parent decides.
var SUBAGENT_ESCALATE_AFTER_REVISIONS = 2;

// Compute the escalation suggestion for a repeatedly-revised sub, or null
// below the threshold. Ladder: next tier up from the sub's current tier
// (explicit rec.tier, else the provider reverse-mapped through the tier
// alias map). Already at 'large' — or on a provider outside the ladder —
// → suggest an independent fresh-context reviewer sub instead.
function _escalationSuggestion(rec) {
    if (!rec || (rec.revisions_requested || 0) < SUBAGENT_ESCALATE_AFTER_REVISIONS) return null;
    var aliasMap = (typeof getTierAliasMap === 'function') ? getTierAliasMap() : {};
    var curProv = rec.provider || (typeof currentProvider !== 'undefined' ? currentProvider : null);
    var curTier = rec.tier || null;
    if (!curTier && curProv) {
        for (var _t in aliasMap) { if (aliasMap[_t] === curProv) { curTier = _t; break; } }
    }
    var out = {
        reason: (rec.revisions_requested || 0) + ' revision_requested verdict(s) on this sub\'s deliverables',
        current_tier: curTier || null
    };
    var ladder = ['small', 'medium', 'large'];
    var idx = curTier ? ladder.indexOf(curTier) : -1;
    if (idx >= 0 && idx < ladder.length - 1) {
        var nextTier = ladder[idx + 1];
        out.action = 'escalate_tier';
        out.suggested_tier = nextTier;
        out.note = 'Suggestion only (never auto-applied): wake_sub_agent({agent_id, tier: "' + nextTier + '", instruction: …}) re-runs the sub one tier up.';
    } else {
        out.action = 'cross_check';
        out.note = 'Suggestion only (never auto-applied): the sub already runs at the top tier'
            + (idx === -1 ? ' (or an unmapped tier)' : '')
            + ' — instead of escalating, spawn a fresh single-turn reviewer sub (spawn_sub_agent, a different or higher tier) given only the task + deliverable + rubric, never the transcript, to cross-check its deliverable.';
    }
    return out;
}

// RES-6: push a short structured lifecycle notice to the PARENT so it is
// never blind to unsolicited sub events (crash, stuck, approval park, user
// interference). Two delivery surfaces, both reusing existing mechanics:
//   1. The live sub_report card's progress stream (the same row that
//      agent_message(to:'parent') appends to) — the inline callout in the
//      parent transcript.
//   2. The parent MODEL's context: pendingInjectionsByChatId when a loop is
//      live for the parent (consumed at a safe alternation point by
//      flushPendingInjection, so an in-flight turn is never corrupted), or
//      a direct injected user row when the parent is idle — the exact
//      live-vs-idle split agent_message already uses for recipients.
// Parent-driven operations must NOT call this (no self-notification): every
// call site below fires only for events the parent did not itself initiate.
function _notifySubLifecycle(rec, headline) {
    if (!rec || !headline) return false;
    try {
        var pcid = rec.parent_chat_id;
        if (!pcid || typeof chats === 'undefined' || !chats[pcid]) return false;
        var text = '[sub-agent lifecycle] ' + (rec.name || rec.agent_id) + ' (' + rec.agent_id + '): ' + headline;
        // C1: the MODEL-visible notice carries the cumulative-final reminder
        // (top-level parents only — C-REVIEW Fix 1); the card's progress
        // stream (UI-only) keeps the bare line.
        var _lcNotice = _withWakeFinalReminder(text, pcid);
        var _lcMeta = _subNoticeMeta('lifecycle', rec.agent_id, rec.name, rec.state, headline, _lcNotice);
        // C2: a cold (skeleton) parent is hydrated first — sync and unchanged
        // for a resident parent; deferred (Promise) otherwise.
        var _lcRes = _subWithChat(pcid, function() {
        if (!chats[pcid]) return false;
        // (1) inline callout on the live card (bounded like agentMessage's stream).
        var card = _findSubAgentCard(pcid, rec.agent_id);
        if (card) {
            if (!Array.isArray(card.progress)) card.progress = [];
            card.progress.push({ text: text, at: Date.now(), lifecycle: true });
            while (card.progress.length > 50) {
                card.progress.shift();
                card.progressDropped = (card.progressDropped || 0) + 1;
            }
            _subCardEdited(pcid);
        }
        // (2) model-visible delivery. 'Live' mirrors agentMessage's check:
        // runningChatIds for any chat, plus the pool flag when the parent is
        // itself a sub.
        var live = !!(typeof runningChatIds !== 'undefined' && runningChatIds[pcid]);
        if (!live && chats[pcid].isSubAgent && chats[pcid].subAgentId) {
            var prec = _subAgents[chats[pcid].subAgentId];
            live = !!(prec && _subPool.running[prec.agent_id]);
        }
        if (!live && typeof isHandoffHold === 'function' && isHandoffHold(chats[pcid])) live = true; // HANDOFF-HOLD
        if (live && typeof pendingInjectionsByChatId !== 'undefined') {
            _queueNoticeInjection(pcid, _lcNotice, [_lcMeta]);
            // WAKE-DUR (Mode A): the in-memory queue above dies with the MV3
            // SW. Mirror the EXACT queued text durably — on normal delivery
            // the flushed injection contains this text, so
            // clearDeliveredPendingWakes' containment check drops it; after
            // an SW death the heartbeat drain (drainPendingWakes) delivers
            // it. Persisting the exact queued text (not _wakeParentOnReport's
            // differently-worded report notice) is what keeps the targeted
            // clear matching.
            if (typeof persistPendingWake === 'function') persistPendingWake(pcid, _lcNotice, rec.agent_id, { subNotices: [_lcMeta] });
        } else if (Array.isArray(chats[pcid].messages)) {
            chats[pcid].messages.push(_noticeRow(_lcNotice, [_lcMeta]));
        } else if (_subIsSkeleton(chats[pcid])) {
            // Hydrate miss: never create messages=[] on a skeleton. Keep the
            // notice DURABLE (same fallback as agentMessage's _amDeliver) so
            // the heartbeat drain (drainPendingWakes) delivers it once the
            // parent can be hydrated — instead of dropping it.
            console.warn('[sub-agents] lifecycle notice deferred to pending-wake — parent chat still evicted', pcid, rec.agent_id);
            if (typeof persistPendingWake === 'function') persistPendingWake(pcid, _lcNotice, rec.agent_id, { subNotices: [_lcMeta] });
            return false;
        }
        _repaintParent(pcid); // persists (saveChatsToStorage) + repaints/broadcasts
        return true;
        });
        return _lcRes !== false;
    } catch (e) {
        console.warn('[sub-agents] lifecycle notify failed for', rec && rec.agent_id, e);
        return false;
    }
}

// RES-6: the user typed directly into a sub's chat (detected by the SW port
// bridge's _handlePanelSendMessage). Stamp user_interactions and tell the
// parent — the sub may now go off-script under user direction. State is
// deliberately NOT mutated: the port bridge starts/feeds the loop directly
// (outside the pool), exactly as it did before this hook existed.
function onUserMessageToSubChat(subChatId) {
    try {
        if (typeof chats === 'undefined' || !chats[subChatId] || !chats[subChatId].isSubAgent) return false;
        var rec = _subAgents[chats[subChatId].subAgentId];
        if (!rec) return false;
        rec.user_interactions = rec.user_interactions || {};
        rec.user_interactions.last_user_message_at = Date.now();
        rec.last_activity_at = Date.now();
        // WAKE-FIX (Arm A): a direct user message into a SLEEPING sub starts
        // the loop via the port bridge while rec.state stayed 'sleeping' and
        // the spawn deferred stayed consumed (the park settled it). The sub's
        // later report_to_parent then hit the FIX#6 idempotency guard
        // (state==='sleeping' || no live deferred → already_settled) and was
        // REFUSED — _wakeParentOnReport never fired, so the parent got no
        // notice and an idle parent never started a run. Mirror the errored
        // self-revive bookkeeping in reportToParent: mark the sub running,
        // clear the settle stamp, and re-arm a fresh spawn deferred so THIS
        // resumed turn's report settles a live handle. Deliberately NOT gated
        // inside reportToParent on runningChatIds — that would break FIX#6's
        // same-batch double-settle protection.
        var _prevState = rec.state;
        if (rec.state === 'sleeping') {
            rec.state = 'running';
            rec.settled_at = null;
            // B1: a new episode, exactly like a wake (_wakeSubAgentImpl): the
            // previous report is not this episode's (stuck verdict, boot park).
            rec.woken_at = Date.now();
            delete rec.stuck; delete rec._stuck_notified; delete rec._halt_at;
            _mintNewSpawnHandle(rec); // re-arms _spawnDeferreds + pending_handles (persists)
        }
        _subAgentsPersist(rec);
        _notifySubLifecycle(rec, 'the user sent a message directly into this sub-agent\'s chat (state: ' + _prevState + (_prevState === 'sleeping' ? ' \u2192 running; spawn handle re-armed' : '') + ')');
        _notifyListeners();
        return true;
    } catch (e) { console.warn('[sub-agents] onUserMessageToSubChat failed', e); return false; }
}

// RES-6: approval lifecycle for a sub's tool call (driven by the SW approval
// stub in worker/120-tool-routing.js). phase: 'requested' | 'approved' |
// 'denied' | 'aborted'. A park ('requested') deliberately does NOT notify
// the parent — the user already sees the approval modal, and the parent can
// poll it passively via agent_status (pending_approvals / awaiting_approval)
// and the sub-card badge. Denials always notify (the sub was told to STOP an
// operation); plain approvals just unblock the sub — its own progress stream
// shows life — so they only stamp the interaction.
function onSubApprovalEvent(subChatId, phase, info) {
    try {
        if (typeof chats === 'undefined' || !chats[subChatId] || !chats[subChatId].isSubAgent) return false;
        var rec = _subAgents[chats[subChatId].subAgentId];
        if (!rec) return false;
        var tool = (info && info.displayName) || 'a tool call';
        if (phase === 'requested') {
            rec._pending_approvals = (rec._pending_approvals || 0) + 1;
            // Orchestrator §5: persistent "awaiting approval" marker — read by
            // agent_status snapshots and the sub card / Workers-strip badge in
            // 175-sub-agent-ui.js. `since` sticks to the episode start when
            // several asks stack. Cleared when the pending counter drains (or
            // is reset at wake / run finish / boot).
            rec.awaiting_approval = {
                tool: tool,
                since: (rec.awaiting_approval && rec.awaiting_approval.since) || Date.now()
            };
        } else {
            rec._pending_approvals = Math.max(0, (rec._pending_approvals || 0) - 1);
            if (rec._pending_approvals === 0) rec.awaiting_approval = null;
            if (phase === 'approved' || phase === 'denied') {
                rec.user_interactions = rec.user_interactions || {};
                rec.user_interactions.last_user_approval_at = Date.now();
            }
            if (phase === 'denied') {
                _notifySubLifecycle(rec, 'the user DENIED "' + tool + '" — the sub was instructed to stop that operation');
            }
        }
        rec.last_activity_at = Date.now();
        _subAgentsPersist(rec);
        _notifyListeners();
        return true;
    } catch (e) { console.warn('[sub-agents] onSubApprovalEvent failed', e); return false; }
}

// ---------- sub progress card (update_action_state mirrored from the sub) ----------
// Called by the SW tool-routing layer (worker/120-tool-routing.js) when a
// SUB-AGENT chat calls update_action_state. The tool itself executes on the
// page (non-headless), where chats / SubAgents are read-only mirrors — so the
// page attaches the normalized snapshot to its RESULT and this function, run
// in the authoritative SW context, persists it twice over:
//   1. rec.action_state — exposed to the parent agent via agent_status
//      (the parent's "check progress / get the task list" path), and carried
//      to the page mirror for free by the subagent-snapshot broadcast.
//   2. The parent chat's live sub_report card (msg.actionState) — rendered
//      by renderSubReport (175-sub-agent-ui.js) as a state pill + label +
//      tasks checklist, right where the sub's input/output already show.
// Merge semantics mirror the Action-button branch of executeUpdateActionState:
// tasks only replace when provided; output sets on string, clears on
// clearOutput, otherwise keeps the previous value.
function recordSubActionState(subChatId, snap) {
    if (!subChatId || !snap) return false;
    var ch = (typeof chats !== 'undefined') ? chats[subChatId] : null;
    var rec = (ch && ch.subAgentId) ? _subAgents[ch.subAgentId] : null;
    if (!rec) return false;
    var prev = rec.action_state || {};
    var next = {
        state: snap.state || 'running',
        icon: snap.icon || 'spinner',
        label: snap.label || '',
        tasks: Array.isArray(snap.tasks) ? snap.tasks : (prev.tasks || null),
        output: (typeof snap.output === 'string') ? _subNormalizeNewlines(snap.output)
              : (snap.clearOutput ? null : (prev.output != null ? prev.output : null)),
        at: snap.at || Date.now()
    };
    rec.action_state = next;
    rec.last_activity_at = Date.now();
    _subAgentsPersist(rec);
    // RES-6: a sub flipping its progress card to 'stuck' is blocked and needs
    // attention — notify the parent once per stuck episode (the prev-state
    // comparison is the latch; repeated stuck updates don't re-notify).
    if (next.state === 'stuck' && prev.state !== 'stuck') {
        _notifySubLifecycle(rec, 'reported STUCK — ' + (next.label || 'needs attention') + ' (wake_sub_agent or agent_message can unblock it)');
    }
    // C2: card update via _subWithChat (sync for a resident parent).
    _subWithChat(rec.parent_chat_id, function() {
    var card = _findSubAgentCard(rec.parent_chat_id, rec.agent_id);
    if (card) {
        card.actionState = next;
        _subCardEdited(rec.parent_chat_id);
        _repaintParent(rec.parent_chat_id);
    }
    });
    _notifyListeners();
    return true;
}

// AUTOLINK-PR (sub→parent PR-link propagation): queue every PR URL a sub
// produced onto the nearest non-sub ancestor chat's answer LINKS card, so a
// PR opened by a sub-agent surfaces on the parent even when the sub never
// called report_to_parent (auto_report / stop / crash synthesized reports)
// or its report text lacked the full URL ("opened PR #712"). Two sources,
// unioned:
//   1. extractPrUrls(text) over the report-derived text (summary + data);
//   2. a deterministic O(messages) scan of the SUB's OWN transcript:
//      - workspace `push` tool results with r.success && r.pr_url and NOT
//        r.auto_deleted (mirrors getPushedPRsForChat, ui/120-ui-utils.js —
//        that helper lives in the ui tier which the SW bundle does not
//        ship, so the scan is inlined here);
//      - update_action_state calls with state:'pr_opened' (extractPrUrls
//        over output + label, same as mergeChatAutoLinks in
//        tools/020-tool-execution.js).
// queueChatAutoLinks already dedupes, caps the queue at 12 and walks nested
// subs to the nearest non-sub ancestor. Wrapped in try/catch: link
// extraction must NEVER break handle settlement or report delivery.
function _queuePrLinksToParent(rec, text) {
    try {
        if (!rec || typeof queueChatAutoLinks !== 'function' || typeof extractPrUrls !== 'function') return;
        if (typeof chats === 'undefined' || !chats[rec.parent_chat_id]) return;
        // C2: a cold (skeleton) sub transcript is hydrated before the scan
        // (sync and unchanged for a resident sub).
        _subWithChat(rec.chat_id, function() {
        if (!chats[rec.parent_chat_id]) return;
        var urls = extractPrUrls(String(text || ''));
        var seen = {};
        for (var s = 0; s < urls.length; s++) seen[urls[s]] = true;
        var sub = chats[rec.chat_id];
        var msgs = (sub && sub.messages) || [];
        var pushIds = {}; // tool_call_id -> true for workspace push calls
        for (var i = 0; i < msgs.length; i++) {
            var m = msgs[i];
            if (!m) continue;
            if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
                for (var j = 0; j < m.tool_calls.length; j++) {
                    var tc = m.tool_calls[j];
                    if (!tc || !tc.function) continue;
                    if (tc.function.name === 'workspace') {
                        try {
                            var a = JSON.parse(tc.function.arguments || '{}');
                            if (a && a.action === 'push') pushIds[tc.id] = true;
                        } catch (e) { /* malformed args — skip */ }
                    } else if (tc.function.name === 'update_action_state') {
                        var ua = null;
                        try { ua = JSON.parse(tc.function.arguments || '{}'); } catch (e) { ua = null; }
                        if (ua && ua.state === 'pr_opened') {
                            var uu = extractPrUrls(String(ua.output || '') + ' ' + String(ua.label || ''));
                            for (var k = 0; k < uu.length; k++) {
                                if (!seen[uu[k]]) { seen[uu[k]] = true; urls.push(uu[k]); }
                            }
                        }
                    }
                }
            } else if (m.role === 'tool' && m.tool_call_id && pushIds[m.tool_call_id] && m.content) {
                var r = null;
                try { r = (typeof m.content === 'string') ? JSON.parse(m.content) : m.content; } catch (e) { r = null; }
                if (r && r.success && r.pr_url && !r.auto_deleted && !seen[r.pr_url]) {
                    seen[r.pr_url] = true;
                    urls.push(r.pr_url);
                }
            }
        }
        if (urls.length) queueChatAutoLinks(chats[rec.parent_chat_id], urls);
        });
    } catch (e) { /* non-fatal — settlement must never fail on link extraction */ }
}

function reportToParent(args, ctx) {
    args = args || {};
    var subChatId = ((ctx && ctx.chatId)
        || ((ctx && ctx.noFallback) ? null   // nested caller: never the foreground chat
            : ((typeof activeStreamingChatId !== 'undefined' ? activeStreamingChatId : null)
                || (typeof currentChatId !== 'undefined' ? currentChatId : null))));
    if (!subChatId || typeof chats === 'undefined' || !chats[subChatId] || !chats[subChatId].isSubAgent) {
        return { success: false, error: 'report_to_parent can only be called from inside a sub-agent chat.' };
    }
    var rec = _subAgents[chats[subChatId].subAgentId];
    if (!rec) {
        return { success: false, error: 'report_to_parent: sub-agent record missing.' };
    }
    _subLazyReparent(rec); // chat lineage: the parent may have been continued

    var status = args.status;
    // `status` is informational only — every call settles the handle and parks
    // the sub. We still validate the enum so the UI badge has a known value.
    // `partial` is no longer accepted (use agent_message(to:"parent") for
    // mid-flight updates that should NOT settle the handle).
    if (['done', 'error', 'need_input'].indexOf(status) === -1) {
        return { success: false, error: 'report_to_parent: `status` must be one of done|error|need_input. For mid-flight updates that should not settle the handle, use agent_message(to:"parent").' };
    }
    if (rec.state === 'stopped' || rec.state === 'errored') {
        // REVIVE-ON-REPORT: a report can only originate from a LIVE loop on the
        // sub's chat — if the record says 'errored', the terminal state is
        // STALE. This happens when a crashed run (e.g. a 429 whose single
        // auto-retry was already burned) is resumed OUTSIDE the registry:
        // toolbar Retry / Continue and per-chat jobs-dropdown Retry call
        // runAgent(chatId) directly, and a user message typed into the sub's
        // chat does the same — none of them perform wake_sub_agent's
        // resurrection bookkeeping, so rec.state stays 'errored' while the
        // loop recovers and finishes the task. Refusing here strands the
        // recovered run's report ("sub is already terminal; cannot report
        // again") and the parent never learns the work actually succeeded.
        // Self-revive instead: mirror _wakeSubAgentImpl's resurrect
        // bookkeeping, re-arm the spawn deferred, and accept the report.
        // 'stopped' is ALWAYS refused, whoever set it: an explicit
        // stop_sub_agent / user cancellation (_stoppedByUser) and an internal
        // parent cascade-stop (_cascadeStopDescendants) are both deliberate
        // kills, not stale crash records.
        if (rec.state === 'errored') {
            rec.settled_at = null;
            delete rec._retry_used;
            delete rec._throttle_retries;
            // Archive the recovered crash's diagnostics (PR383-R3 pattern) so
            // agent_status history stays readable without corrupting the NEXT
            // terminal event's fresh fields.
            if (rec.last_error)  { rec.prev_error = rec.last_error; rec.last_error = null; }
            if (rec.crash_cause) { rec.prev_crash_cause = rec.crash_cause; rec.crash_cause = null; }
            rec.state = 'running';
            // Re-arm the spawn deferred (the errored settlement consumed it)
            // so THIS report settles a live handle and _wakeParentOnReport
            // delivers the recovery to the parent.
            _mintNewSpawnHandle(rec);
            _subAgentsPersist(rec);
        } else {
            return { success: false, error: 'report_to_parent: sub is already terminal (' + rec.state + '); cannot report again.', already_settled: true };
        }
    }
    // FIX #6 (idempotency): the FIRST settling call in this turn parks the sub
    // (_parkSubAgent -> state='sleeping') and consumes the spawn deferred
    // (_resolveSpawnHandle deletes _spawnDeferreds[spawn_handle_id]). A SECOND
    // settling call in the same tool batch (two reports, or sleep_self+report)
    // would otherwise pass the terminal guard above ('sleeping' is not
    // stopped/errored) and re-run side effects: _wakeParentOnReport fires a
    // duplicate parent notice and rec.last_report is overwritten so it diverges
    // from the already-settled handle. Refuse once the handle is settled. A
    // legitimate re-report after wake_sub_agent is fine: _wakeSubAgentImpl sets
    // state back to 'running' and _mintNewSpawnHandle re-arms the deferred, so
    // neither condition holds on that path.
    if (rec.state === 'sleeping' || !_spawnDeferreds[rec.spawn_handle_id]) {
        return { success: false, already_settled: true, error: 'report_to_parent: this turn already settled the spawn handle (state=' + rec.state + '); the sub is parked. It can report again only after being woken.' };
    }
    // Item 6 + F5: normalise a double-escaped summary, then soft-truncate in
    // REAL bytes with a marker so the parent still sees a usable report.
    // 1b: a record persisted before #15 has no summary_cap_bytes — default cap.
    var _capB = rec.summary_cap_bytes || _subSummaryCapBytes();
    var summary = _subCapUtf8(_subNormalizeNewlines(args.summary || ''), _capB,
        '\n…[truncated by registry: summary exceeded ' + _capB + ' bytes]');
    var artifacts = Array.isArray(args.artifacts) ? args.artifacts.slice(0, SUBAGENT_MAX_ARTIFACTS) : [];
    var data = (args.data && typeof args.data === 'object') ? args.data : null;

    var report = {
        status: status,
        summary: summary,
        data: data,
        artifacts: artifacts,
        from: rec.agent_id,
        from_name: rec.name,
        at: Date.now()
    };
    rec.last_report = report;
    rec.last_activity_at = Date.now();
    // Stale-card fix: this report settles the sub — reconcile a still-running
    // progress card so the parent UI doesn't keep a spinner on a settled sub.
    _reconcileSubActionState(rec, status);
    // Orchestrator §3: every fresh report is an unreviewed deliverable. The
    // parent moves it on via wake_sub_agent({review_state:'accepted'|
    // 'revision_requested'}) or an independent reviewer sub (→ 'cross_checked').
    rec.review_state = 'pending';
    // Fresh report — not yet collected by the parent (see markReportCollected).
    rec.report_collected = false;
    // RES-6: a successful report completes the turn — reset the per-crash
    // auto-retry latch so a future transient crash gets its own retry.
    if (rec._retry_used || rec._throttle_retries) { delete rec._retry_used; delete rec._throttle_retries; rec.last_error = null; } // PR383-R3: drop the recovered error too
    _subAgentsPersist(rec);

    // AUTOLINK-PR: a report that carries a pull-request URL surfaces it on
    // the parent's answer LINKS card even when the parent model never calls
    // set_links. The helper also scans the sub's own transcript so a pushed
    // PR propagates even when the report text lacks the full URL.
    // executeAfterResponseHooks merges the queue into the parent chat's
    // final answer at the end of its run.
    _queuePrLinksToParent(rec, summary + ' ' + (data ? JSON.stringify(data) : ''));

    // Push a styled callout row into the parent chat so the human reading
    // the parent transcript can see the report inline.
    // C2: a cold (skeleton) parent is hydrated first (sync for a resident one).
    _subWithChat(rec.parent_chat_id, function(_rpc) {
    if (_rpc && chats[rec.parent_chat_id]) {
        // subChatId is persisted on the message so the UI "open transcript →"
        // link keeps working even after the registry GCs the settled
        // sub-agent record (SUBAGENT_TOMBSTONE_TTL_MS, ~1h). Without it the
        // link silently disappears from every historical sub_report row.
        // Finalize the live card pushed at spawn (update in place). Fall back
        // to appending a fresh row for legacy spawns that predate the card.
        var _rcard = _findSubAgentCard(rec.parent_chat_id, rec.agent_id);
        if (_rcard) {
            _rcard.report = report;
            _rcard.subChatId = rec.chat_id;
            _rcard.subAgentName = rec.name;
            // Stamp the final metrics onto the persisted card so the sidebar
            // Workers panel can reconstruct an accurate card (tool counts,
            // depth) after the registry GCs this sub's live record (~1h).
            _rcard.toolCallsUsed = rec.tool_calls_used || 0;
            _rcard.subDepth = rec.depth || 1;
            _subCardEdited(rec.parent_chat_id);
        } else if (!_subAppendRows(chats[rec.parent_chat_id], [{
                role: 'sub_report',
                subAgentId: rec.agent_id,
                subAgentName: rec.name,
                subChatId: rec.chat_id,
                report: report,
                toolCallsUsed: rec.tool_calls_used || 0,
                subDepth: rec.depth || 1,
                createdAt: report.at
            }])) {
            // Hydrate miss: never create `messages` on a skeleton (fail closed).
            console.warn('[sub-agents] report card skipped — parent chat still evicted', rec.parent_chat_id, rec.agent_id);
            return;
        }
        _repaintParent(rec.parent_chat_id);
    }
    });

    // Every report settles the spawn handle (if still pending) and parks the
    // sub. _resolveSpawnHandle is a no-op on subsequent calls after a wake
    // (the deferred is consumed on first resolution). The status field is
    // carried in the payload so the parent's await_handle snapshot reflects
    // what the sub said.
    // P2: sample awaiter state BEFORE the settle drains them — see
    // _spawnHandleHasAwaiters.
    var _rtpHadAwaiters = _spawnHandleHasAwaiters(rec);
    _resolveSpawnHandle(rec.agent_id, {
        status: status,
        summary: summary,
        data: data,
        artifacts: artifacts,
        from: rec.agent_id
    });
    _parkSubAgent(rec);
    // P2: make the report actionable for an idle/mid-run parent agent — not
    // just visible in the transcript (see _wakeParentOnReport).
    _wakeParentOnReport(rec, report, { hadAwaiters: _rtpHadAwaiters });
    _notifyListeners();
    return { success: true, ok: true };
}

// After any report_to_parent (or a bare sleep_self), a sub becomes dormant:
// state=sleeping, pool slot released, loop paused. Terminating a sub is a
// separate operation (stop_sub_agent) — there is no "stop" idle policy.
// No-ops on already-terminal subs (stopped/errored) so we don't clobber a
// crashed sub's state with 'sleeping' on the auto_report tail.
// #7: hand the sub's dirty workspace files to its ROOT chat when the sub
// parks / stops / errors (see tools/020-tool-execution.js _wsTransferOwnership).
// Fire-and-forget: ownership metadata must never block a state transition.
// Rows the sub force-took from a FOREIGN chat (force_taken_from) are NOT
// handed to the root: they stay owned by the sub, are logged, recorded on
// rec.workspace_force_taken (agent_status) and appended to last_report.summary.
function _subReleaseWorkspaceOwnership(rec) {
    if (!rec || !rec.chat_id) return;
    if (typeof _wsTransferOwnership === 'function') {
        try {
            var out = {};
            var p = _wsTransferOwnership(rec.chat_id, rec.root_chat_id || rec.parent_chat_id || null, out);
            if (p && typeof p.then === 'function') p.then(function() { _subNoteForceTaken(rec, out.skipped_force_taken); }).catch(function() {});
        } catch (e) { /* best-effort */ }
    }
}
function _subNoteForceTaken(rec, paths) {
    if (!rec || !Array.isArray(paths) || !paths.length) return;
    var note = '\u26A0 Workspace files force-taken from another chat stay owned by this sub (not handed to the root chat): ' + paths.join(', ') + '. Push them (releases ownership) or discard.';
    try { console.warn('[SubAgents] ' + rec.agent_id + ' ' + note); } catch (e0) {}
    rec.workspace_force_taken = paths.slice();
    if (rec.last_report && typeof rec.last_report.summary === 'string' && rec.last_report.summary.indexOf('force-taken from another chat') < 0) {
        rec.last_report.summary += '\n\n' + note;
    }
    try { _subAgentsPersist(rec); } catch (e1) {}
}

function _parkSubAgent(rec) {
    _subReleaseWorkspaceOwnership(rec);
    if (rec.state === 'stopped' || rec.state === 'errored') {
        if (typeof pausedChats !== 'undefined') pausedChats[rec.chat_id] = true;
        _releasePoolSlot(rec.agent_id);
        _subAgentsPersist(rec);
        return;
    }
    rec.state = 'sleeping';
    if (typeof pausedChats !== 'undefined') pausedChats[rec.chat_id] = true;
    _releasePoolSlot(rec.agent_id);
    _subAgentsPersist(rec);
}

// ---------- sleep_self / wake_sub_agent ----------

function sleepSelf(args, ctx) {
    args = args || {};
    var subChatId = ((ctx && ctx.chatId)
        || ((ctx && ctx.noFallback) ? null   // nested caller: never the foreground chat
            : ((typeof activeStreamingChatId !== 'undefined' ? activeStreamingChatId : null)
                || (typeof currentChatId !== 'undefined' ? currentChatId : null))));
    if (!subChatId || typeof chats === 'undefined' || !chats[subChatId] || !chats[subChatId].isSubAgent) {
        return { success: false, error: 'sleep_self can only be called from inside a sub-agent chat.' };
    }
    var rec = _subAgents[chats[subChatId].subAgentId];
    if (!rec) return { success: false, error: 'sleep_self: record missing.' };
    if (rec.state === 'stopped' || rec.state === 'errored') {
        return { success: false, error: 'sleep_self: sub is already terminal (' + rec.state + ').' };
    }
    // FIX #6 (idempotency): mirror reportToParent. If a prior settling call in
    // this same tool batch already parked the sub (state='sleeping') or consumed
    // the spawn deferred, a second sleep_self must be a no-op -- otherwise it
    // re-fires the synthetic need_input settle / _wakeParentOnReport below. A
    // woken sub is 'running' again with a freshly minted deferred, so a legit
    // later sleep passes.
    if (rec.state === 'sleeping' || !_spawnDeferreds[rec.spawn_handle_id]) {
        return { success: false, already_settled: true, error: 'sleep_self: this turn already settled the spawn handle (state=' + rec.state + '); the sub is already parked.' };
    }
    rec.state = 'sleeping';
    rec.last_activity_at = Date.now();
    if (args.reason) rec.last_sleep_reason = String(args.reason).slice(0, 200);
    // Signal the in-flight agent loop to stop after the current turn by
    // mirroring the action-engine's pause pattern: set pausedChats so
    // the loop yields at its next pause check. Without this, the loop
    // would just keep running until naturally done.
    if (typeof pausedChats !== 'undefined') pausedChats[rec.chat_id] = true;
    // If the spawn handle is still pending (sub called sleep_self WITHOUT
    // first calling report_to_parent), settle it now with a synthetic
    // need_input status. Without this, the parent's await_handle hangs
    // indefinitely while the sub sits dormant.
    if (_spawnDeferreds[rec.spawn_handle_id]) {
        var _reason = (args.reason ? String(args.reason).slice(0, 200) : 'sub-agent parked via sleep_self without report_to_parent');
        // #1038: never keep a pre-fix boot's card placeholder ('running') as
        // this settle's report — replace it with the synthetic sleep report.
        // M8: wake paths only stamp woken_at (they keep the prior episode's
        // last_report), so also reject a report older than this episode —
        // otherwise the parent would receive the STALE previous report.
        var _ssLr = rec.last_report;
        var _ssKeep = !!(_ssLr && _ssLr.status !== 'running' && (_ssLr.at || 0) >= (rec.woken_at || 0));
        rec.last_report = _ssKeep ? _ssLr : {
            status: 'need_input',
            summary: _reason,
            from: rec.agent_id,
            from_name: rec.name,
            at: Date.now(),
            _synthesized: true
        };
        // P2: this synthetic need_input settle IS a report from the parent's
        // perspective — deliver/wake like one. Sample awaiters pre-settle.
        rec.report_collected = false;
        var _ssHadAwaiters = _spawnHandleHasAwaiters(rec);
        _resolveSpawnHandle(rec.agent_id, {
            status: rec.last_report.status,
            summary: rec.last_report.summary,
            from: rec.agent_id,
            _synthesized: true
        });
        // AUTOLINK-PR: a sub that parked without reporting may still have
        // pushed a PR — propagate it from its transcript to the parent
        // BEFORE the wake below persists the parent chat.
        _queuePrLinksToParent(rec, rec.last_report.summary || '');
        _wakeParentOnReport(rec, rec.last_report, { hadAwaiters: _ssHadAwaiters });
    }
    // Stale-card fix: parking settles this turn — stop a still-running card.
    // Always reconcile as need_input→'stuck' here: reaching this line means the
    // sub is parking WITHOUT a fresh report this turn (a report_to_parent in the
    // same batch would have early-returned above), so rec.last_report may be a
    // STALE prior report from before a wake — its status (e.g. 'done') must not
    // leak onto the card of a sub that is now dormant awaiting wake.
    _reconcileSubActionState(rec, 'need_input');
    _subAgentsPersist(rec);
    _releasePoolSlot(rec.agent_id);
    _notifyListeners();
    return { success: true, ok: true, state: 'sleeping' };
}

function wakeSubAgent(args, ctx) {
    var res = _wakeSubAgentImpl(args, ctx, false);
    // REG-MISS-1: in-memory registry miss != "the sub never existed". After an
    // MV3 SW restart whose boot loadAll() was degraded (20s loader deadline in
    // worker/190-entry.js timed out, or openDatabase failed — e.g. the
    // post-sleep IDB wedge), the SW's `_subAgents` map is EMPTY while the
    // record still sits in IDB and the page mirror still renders it in the
    // Workers strip (the isLoaded() broadcast gate deliberately preserves the
    // mirror). A resurrectable errored/stopped/sleeping sub then failed
    // wake_sub_agent with `unknown agent_id` — resurrection impossible even
    // though the design keeps tombstones revivable until the ~1h GC. Fall
    // back to a TARGETED IDB read and retry the wake once.
    if (res && !res.success && res._registry_miss) {
        return _rehydrateSubAgentRecordById(args && args.agent_id).then(function(rec) {
            if (!rec) { delete res._registry_miss; return res; }
            var retry = _wakeSubAgentImpl(args, ctx, false);
            if (retry && retry._registry_miss) delete retry._registry_miss;
            return retry;
        });
    }
    if (res && res._registry_miss) delete res._registry_miss;
    return res;
}

// Internal cascade entry point — used by agentMessage's auto-wake. The third
// arg (`isInternalCascade`) is a positional flag the model cannot reach: it
// is NEVER read from the user-facing tool args. The previous design read a
// `_internal_cascade` flag off `args`, but `args` comes verbatim from the
// model's tool call — so a hostile sub could pass `_internal_cascade: true`
// and bypass the subtree-ownership ACL entirely. Routing the flag through a
// distinct positional parameter closes that escalation.
function _wakeSubAgentImpl(args, ctx, isInternalCascade) {
    args = args || {};
    var rec = _subAgents[args.agent_id];
    if (!rec) return { success: false, error: 'wake_sub_agent: unknown agent_id ' + args.agent_id, _registry_miss: true };
    // RES-6 (resurrect): errored/stopped subs are now revivable — their chat
    // transcript (full prior context) survives until the tombstone GC reaps
    // the record, so a crashed sub can be woken and continue where it left
    // off instead of redoing everything from scratch. Refuse only when the
    // transcript itself is gone (nothing left to resume into).
    var _wakeWasRunning = rec.state === 'running';
    var _resurrectedFrom = (rec.state === 'stopped' || rec.state === 'errored') ? rec.state : null;
    if (_resurrectedFrom && (typeof chats === 'undefined' || !chats[rec.chat_id])) {
        return { success: false, error: 'wake_sub_agent: sub is ' + _resurrectedFrom + ' and its chat transcript is no longer available — cannot resurrect. Spawn a fresh sub instead.' };
    }
    // ACL gate (Phase 5). Non-internal callers must own the subtree. The
    // gate is unconditional unless the caller is the registry itself.
    if (!isInternalCascade) {
        // F1: resolve the caller chat-id via the same fallback chain as
        // agent_message, and enforce the ACL UNCONDITIONALLY (fail closed).
        // Previously this only checked when ctx.chatId was truthy and had no
        // fallback — a call with an unresolved chat-id bypassed the subtree
        // ownership check entirely (fail open). _callerOwnsTarget(null,…)
        // returns false, so an unresolvable caller is now correctly denied.
        var _wakeCallerChatId = ((ctx && ctx.chatId)
        || ((ctx && ctx.noFallback) ? null   // nested caller: never the foreground chat
            : ((typeof activeStreamingChatId !== 'undefined' ? activeStreamingChatId : null)
                || (typeof currentChatId !== 'undefined' ? currentChatId : null))));
        var _wakeCallerAgentId = (_wakeCallerChatId && typeof chats !== 'undefined'
            && chats[_wakeCallerChatId] && chats[_wakeCallerChatId].isSubAgent)
            ? chats[_wakeCallerChatId].subAgentId : null;
        if (!_callerOwnsTarget(_wakeCallerChatId, _wakeCallerAgentId, rec)) {
            return { success: false, error: 'wake_sub_agent: ACL denied — caller does not own this sub-agent\'s subtree.', _acl_denied: true };
        }
    }
    // ── Optional provider/tier escalation (Orchestrator §1) ──
    // wake_sub_agent may carry provider/tier to move the sub to a different
    // model for the next phase (e.g. escalate small → large after a failure).
    // Validated HERE — before any resurrect bookkeeping mutates the record —
    // so an invalid escalation is a clean no-op error. Applied below, after
    // the no-op-if-running gate.
    var _wakeEscalation = null;
    if (args.provider != null || args.tier != null) {
        // tier:'same' inherits the WAKING agent's own current model, so resolve
        // the caller chat id (same fallback chain as the ACL gate) and pass it
        // to _resolveSpawnProvider.
        var _wkCallerChatId = ((ctx && ctx.chatId)
        || ((ctx && ctx.noFallback) ? null   // nested caller: never the foreground chat
            : ((typeof activeStreamingChatId !== 'undefined' ? activeStreamingChatId : null)
                || (typeof currentChatId !== 'undefined' ? currentChatId : null))));
        var _wkResolved = _resolveSpawnProvider(args, 'wake_sub_agent', _wkCallerChatId);
        if (!_wkResolved.ok) return { success: false, error: _wkResolved.error };
        // 'same' escalation carries provider:null (dynamic follow) but must
        // still apply, so accept it explicitly alongside concrete providers.
        if (_wkResolved.provider || _wkResolved.tier === 'same') _wakeEscalation = _wkResolved;
    }
    // ── Optional wake_parent override (PASSIVE-NOTICE) ──
    // A revived sub KEEPS its spawn-time wake_parent unless the caller
    // overrides it here — e.g. a fire-and-forget sub (wake_parent:false)
    // revived for a follow-up whose report the parent now wants to be woken
    // by. Validated before any other mutation below; applied immediately so
    // it sticks even when the wake turns out to be a no-op (already running).
    if (args.wake_parent != null) {
        if (typeof args.wake_parent !== 'boolean') {
            return { success: false, error: 'wake_sub_agent: `wake_parent` must be a boolean (true = wake the parent on the next report, false = passive notice row only).' };
        }
        rec.wake_parent = args.wake_parent;
        _subAgentsPersist(rec);
    }
    // ── Optional deliverable review verdict (Orchestrator §3) ──
    // Explicit parent judgment on the sub's LAST report: accepted /
    // revision_requested. ('pending' is stamped automatically on every
    // report_to_parent; 'cross_checked' automatically when an independent
    // reviewer sub is aimed at it — neither is settable here.) Applied immediately —
    // the verdict concerns the already-delivered report, so it sticks even
    // when the wake itself turns out to be a no-op (sub already running).
    if (args.review_state != null) {
        var _rvArg = String(args.review_state);
        if (_rvArg !== 'accepted' && _rvArg !== 'revision_requested') {
            return { success: false, error: 'wake_sub_agent: `review_state` must be "accepted" or "revision_requested" ("pending" and "cross_checked" are set automatically).' };
        }
        rec.review_state = _rvArg;
        // Orchestrator §5: cascade-on-failed-review counter. Each parent
        // 'revision_requested' verdict increments; at
        // SUBAGENT_ESCALATE_AFTER_REVISIONS the wake result + agent_status
        // carry an escalation_suggestion (see _escalationSuggestion).
        if (_rvArg === 'revision_requested') {
            rec.revisions_requested = (rec.revisions_requested || 0) + 1;
        }
        _subAgentsPersist(rec);
        _notifyListeners();
    }
    // RES-6 (resurrect, post-ACL so unauthorized callers can't mutate): revive
    // bookkeeping for a terminal sub.
    //   • settled_at → null: un-tombstone, or the GC sweep would reap a live sub.
    //   • _stoppedByUser cleared: onSubAgentRunFinished's terminal guard would
    //     otherwise cancel-settle the revived run's natural finish.
    //   • _retry_used cleared: the revived run gets a fresh crash-retry budget.
    // last_error / crash_cause move to prev_error / prev_crash_cause (PR383-R3):
    // history stays readable via agent_status without corrupting the NEXT
    // terminal event's fresh diagnostics.
    if (_resurrectedFrom) {
        // PR384-FIX-2: stop_sub_agent halts a live loop only ASYNCHRONOUSLY — it
        // sets pausedChats[chat_id]=true and the loop only stands down at its
        // next pause check, so runningChatIds[chat_id] may still be true here.
        // If we clear pausedChats / re-queue now, we revoke the stop signal: the
        // OLD loop never halts, finishes naturally, and its finish hook re-drains
        // → a SECOND run replays the transcript (duplicate side-effectful tool
        // calls). Refuse the resurrect (retryable) until the old loop is gone;
        // do NOT mutate bookkeeping / pausedChats / the queue while it is live.
        if (typeof runningChatIds !== 'undefined' && runningChatIds[rec.chat_id]) {
            return { success: false, error: 'wake_sub_agent: sub still winding down after stop — retry in a moment.', retryable: true };
        }
        rec.settled_at = null;
        delete rec._stoppedByUser;
        delete rec._retry_used;
        delete rec._throttle_retries;
        // tool_calls_used is a display-only lifetime counter — it deliberately
        // survives a resurrection so the Workers card keeps showing the total
        // work this sub has done. Nothing is capped, so there is nothing to
        // rebase here.
        // PR383-R3: archive, then clear, the previous run's terminal
        // diagnostics so a NEW crash after resurrection records its own
        // cause/error instead of inheriting the old ones.
        if (rec.last_error)  { rec.prev_error = rec.last_error; rec.last_error = null; }
        if (rec.crash_cause) { rec.prev_crash_cause = rec.crash_cause; rec.crash_cause = null; }
    }
    // Honor the documented no-op-if-already-running contract. Without this,
    // calling wake on a live sub would clear pausedChats (potentially fighting
    // a legitimate user-pause), re-queue the loop, and drain the inbox into
    // an extra user message even though the live loop is already consuming it.
    if (rec.state === 'running' && !args.instruction && !(rec.inbox && rec.inbox.length)) {
        // A validated escalation still applies to a live sub (Orchestrator §1):
        // per-call provider resolution reads chats[chatId].provider, so the
        // NEXT LLM call of the in-flight loop picks up the new model.
        if (_wakeEscalation) {
            rec.provider = _wakeEscalation.provider;
            rec.tier = _wakeEscalation.tier;
            rec.same_as = _wakeEscalation.same_as || null;
            _applyChatModelStamp(rec.chat_id, _wakeEscalation);
            _subAgentsPersist(rec);
            if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
        }
        // Even on a no-op, hand back an awaitable handle for the in-flight run
        // so the caller can await the sub's eventual report. The documented
        // contract is "always returns {handle}". _mintNewSpawnHandle reuses the
        // still-pending spawn handle (or mints a fresh one if it had settled).
        // WORKER SATURATION: even a no-op wake means the caller intends to
        // keep using this sub — surface the warning so it re-tasks a fresh
        // successor instead. Non-blocking (undefined when not saturated).
        return { success: true, ok: true, state: 'running', note: 'already running', handle: _mintNewSpawnHandle(rec), tier: (rec.tier || _providerToTier(rec.provider)) || undefined, escalation_suggestion: _escalationSuggestion(rec) || undefined, saturation_warning: _saturationWarning(rec) || undefined };
    }

    // If the wake carries an instruction, deliver it. Otherwise drain the
    // inbox into a single combined message.
    var pendingMsgs = (rec.inbox || []).slice();
    // FIX #7: do NOT clear rec.inbox here. Clearing is deferred into the
    // delivery block below so the drained messages are discarded only once
    // delivery into chats[rec.chat_id] is guaranteed. Previously this cleared
    // unconditionally while delivery was gated on the chat row being present,
    // so a missing/GC'd chat transcript silently dropped the inbox forever.
    if (args.instruction) {
        var _instItem = { kind: 'instruction', from: 'parent', content: String(args.instruction), at: Date.now() };
        // SUB-NOTICE-META: an internal cascade wake carrying a child notice
        // (_wakeParentOnReport / agent_message nested arms) keeps its meta.
        if (isInternalCascade === true && Array.isArray(args._subNotices) && args._subNotices[0]) _instItem.subNotice = args._subNotices[0];
        pendingMsgs.push(_instItem);
    }
    // RES-6: a bare resurrection (no instruction, empty inbox) must still tell
    // the revived model WHY it is running again — and guarantees the resumed
    // transcript ends on a user turn (safe alternation after a mid-turn crash).
    if (_resurrectedFrom && pendingMsgs.length === 0) {
        pendingMsgs.push({
            kind: 'instruction', from: 'parent',
            content: '(resurrected via wake_sub_agent after state \'' + _resurrectedFrom + '\''
                + (rec.prev_error && rec.prev_error.message ? ' — previous run ended with: ' + rec.prev_error.message : '') // PR383-R3: last_error was archived to prev_error above
                + '. Continue the task from where you left off; do not redo completed work.)',
            at: Date.now()
        });
    }
    if (typeof _subWakeDeliverFailed !== 'undefined' && _subWakeDeliverFailed) delete _subWakeDeliverFailed[rec.agent_id]; // a fresh wake re-evaluates delivery
    if (pendingMsgs.length > 0 && chats[rec.chat_id]) {
        // FIX #7: delivery is guaranteed here (chat row present), so it is now
        // safe to clear the inbox we snapshotted into pendingMsgs above. This
        // function runs synchronously, so no new inbox entries can have arrived
        // between the snapshot and this point. When the chat is missing this
        // block is skipped and rec.inbox is left intact for a later wake.
        rec.inbox = [];
        var combined = _formatInboxDrain(pendingMsgs);
        // F2: if a loop is already live for this sub (wake-with-instruction on
        // a still-running sub), a direct chat.messages push lands mid-turn and
        // breaks Anthropic's assistant→tool_result alternation (request 400s).
        // Mirror agent_message's live branch: stash into pendingInjectionsByChatId
        // (coalescing) so the running loop's flushPendingInjection consumes it
        // at a safe point. Only push directly when no loop is live.
        var _wakeLive = !!(_subPool.running[rec.agent_id]
            || (typeof runningChatIds !== 'undefined' && runningChatIds[rec.chat_id]));
        // C2 (core-097 C): a sleeping sub's chat may be a SKELETON (messages
        // evicted to IDB). _subWithChat runs this SYNC for a hot chat (flag-
        // OFF behavior unchanged); for a skeleton it hydrates first and the
        // pool start (_drainPool) waits on _subChatOpQueue, so the delivery
        // row lands in the restored transcript before runAgent reads it.
        // _wakeLive is captured NOW — the pool claims the slot below, which
        // would otherwise misroute a deferred delivery to the injection arm.
        var _wDeliver = function(sc) {
            if (!sc || _subIsSkeleton(sc)) {
                // Hydrate miss: never create messages=[] on a skeleton. Put
                // the drained items back (ahead of anything newer) so a later
                // wake delivers them — the inbox is not lost.
                rec.inbox = pendingMsgs.concat(rec.inbox || []);
                _subAgentsPersist(rec);
                // Fix 4: the pool start (_drainPool) waits on this op — flag it
                // so it parks the sub instead of running without the message.
                // A live loop (_wakeLive) was not started by this wake: no flag.
                if (!_wakeLive && typeof _subWakeDeliverFailed !== 'undefined' && _subWakeDeliverFailed) _subWakeDeliverFailed[rec.agent_id] = true;
                console.warn('[sub-agents] wake inbox delivery failed — chat still evicted', rec.chat_id, rec.agent_id);
                return false;
            }
            if (!Array.isArray(sc.messages)) sc.messages = [];
            if (_wakeLive && typeof pendingInjectionsByChatId !== 'undefined') {
                var _wHistoryStart = sc.messages.length;
                _queueNoticeInjection(rec.chat_id, combined, [_inboxDrainMeta(pendingMsgs, combined)]);
                if (_wakeWasRunning) _recordSubParentMessage(rec, pendingMsgs, combined, 'pending', _wHistoryStart);
            } else {
                // injected:true is a RENDER gate (250-message-render.js) — it lets
                // renderSubReportNotices upgrade this parent→sub row to the
                // .sub-notice-inbound card. Content is unchanged; the live-loop
                // branch above gets the same flag from flushPendingInjection.
                var _wDirectStart = sc.messages.length;
                sc.messages.push(_noticeRow(combined, [_inboxDrainMeta(pendingMsgs, combined)]));
                if (_wakeWasRunning) _recordSubParentMessage(rec, pendingMsgs, combined, 'injected', _wDirectStart);
            }
            if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
            return true;
        };
        _subWithChat(rec.chat_id, _wDeliver);
    }

    // PR383-R2: a SW killed mid-approval strands the persisted
    // _pending_approvals counter >= 1 (its only decrements are the live
    // approved/denied/aborted callbacks in worker/120-tool-routing.js),
    // leaving agent_status / the sub-card badge claiming a phantom approval.
    // A wake (normal or resurrect — this point is common to both) starts a
    // fresh run, so no approval episode can carry across it: reset.
    rec._pending_approvals = 0;
    rec.awaiting_approval = null;
    // ── Provider stickiness + escalation (Orchestrator §1) ──
    // Apply a validated escalation to the record, then ALWAYS re-stamp the
    // sub's chat from the record — the chat row may have been reloaded from
    // IDB or the wake may be a resurrect, and the per-call provider
    // resolution reads chats[chatId].provider. Without a record provider the
    // sub keeps inheriting the global currentProvider (unchanged behavior).
    if (_wakeEscalation) {
        rec.provider = _wakeEscalation.provider;
        rec.tier = _wakeEscalation.tier;
        rec.same_as = _wakeEscalation.same_as || null;
    }
    // Restore/refresh the chat row's model routing from the record — covers an
    // escalation just applied above AND a plain wake/resurrect whose chat row
    // lost its pin. tier:'same' restores the dynamic-follow pointer; a concrete
    // tier/provider restores the pin.
    _applyChatModelStamp(rec.chat_id, rec);
    // Review fix: persist the chat-row pin unconditionally. A provider/tier
    // escalation wake with NO pending messages skips the inbox-drain block
    // above (the only other saveChatsToStorage on this path), so the
    // re-stamped chats[chat_id].provider would only live in memory until
    // some other write happened to flush it.
    try { if (typeof saveChatsToStorage === 'function') saveChatsToStorage(); } catch (_) { /* best-effort persist */ }
    rec.state = 'running';
    rec.woken_at = Date.now(); // A1: new episode — an older last_report is not this episode's report
    delete rec.stuck; delete rec._stuck_notified; delete rec._halt_at; // new episode: fresh stuck latch
    rec.last_activity_at = Date.now();
    if (typeof pausedChats !== 'undefined') delete pausedChats[rec.chat_id];
    _subAgentsPersist(rec);

    // Re-arm the live parent card: a woken sub is RUNNING again, but its card
    // was finalized terminal by the previous report. Without this the card
    // keeps saying "done" while the sub is visibly working again (the stored
    // terminal status is authoritative in _subReportLiveStatus). Archive the
    // completed phase as a clean input/report/progress triple on msg.phases
    // so the renderer (renderSubReport, 175-sub-agent-ui.js) can show per-
    // phase input→output pairs, then flip the card back to running (spinner
    // resumes) with the wake instruction as the new current input.
    // C2 (core-097 C): the parent may be an idle skeleton (wake from a widget
    // / js_eval) — _subWithChat hydrates it first; SYNC for a hot parent.
    _subWithChat(rec.parent_chat_id, function() {
    try {
        var _wkCard = _findSubAgentCard(rec.parent_chat_id, rec.agent_id);
        if (_wkCard && _wkCard.report && _wkCard.report.status !== 'running') {
            // Input shown for the phase being closed: the previous wake's
            // instruction if there was one, else the original spawn
            // instructions (first phase).
            var _wkPrevInput = _wkCard.currentInput
                || (_wkCard.spawnArgs && _wkCard.spawnArgs.instructions) || '';
            _wkCard.phases = Array.isArray(_wkCard.phases) ? _wkCard.phases : [];
            // REG374-2: stable per-phase id so the renderer's expand/collapse
            // pref keys (175-sub-agent-ui.js) survive the 10-phase cap's
            // shift() — index-derived keys migrated to the wrong phase. Reuse
            // report.at when present; bump on collision (two wakes in one ms).
            var _wkPhId = (_wkCard.report && _wkCard.report.at) || Date.now();
            while (_wkCard.phases.some(function(p) { return p && p.id === _wkPhId; })) _wkPhId++;
            _wkCard.phases.push({
                id: _wkPhId,
                input: _wkPrevInput,
                // REG374-1: archive a SLIM report copy — the phase renderer
                // (175-sub-agent-ui.js) only reads status + summary (and `at`
                // feeds the REG374-2 phase id). Archiving the full report
                // object persisted uncapped data/artifacts payloads into
                // every card via saveChatsToStorage (up to 10 phases each).
                report: _wkCard.report ? { status: _wkCard.report.status, summary: _wkCard.report.summary, at: _wkCard.report.at } : null,
                progress: Array.isArray(_wkCard.progress) ? _wkCard.progress : [],
                // The 50-entry trim counter belongs to the phase whose
                // stream was trimmed — archive it and reset below so the
                // new phase doesn't show a phantom '[N truncated]' stub.
                progressDropped: _wkCard.progressDropped | 0,
                parentMessages: Array.isArray(_wkCard.parentMessages) ? _wkCard.parentMessages : [],
                parentMessagesDropped: _wkCard.parentMessagesDropped | 0,
                // The sub's last update_action_state card belongs to the
                // phase it was posted in — archive it and reset below so the
                // new phase doesn't open showing the previous run's stale
                // task list.
                actionState: _wkCard.actionState || null
            });
            // Bound storage like the 50-entry progress cap in agentMessage:
            // keep at most 10 archived phases, drop the oldest, and count
            // the trimmed ones so the renderer can show a stub line.
            while (_wkCard.phases.length > 10) {
                _wkCard.phases.shift();
                _wkCard.phasesDropped = (_wkCard.phasesDropped || 0) + 1;
            }
            // New current input: what the sub actually receives, else a
            // '(resumed)' marker (pure re-queue wake).
            // Same generous 64KB safety cap as the spawn-time card
            // instructions — full text is shown (the panel collapses/expands),
            // the cap only guards against runaway megabyte payloads.
            // REG374-3: when a wake carries an instruction AND the inbox had
            // pending messages, the sub receives the COMBINED drain text
            // (args.instruction was pushed into pendingMsgs above) — record
            // that, not just the bare instruction. The bare instruction is
            // shown only when it is the sole message.
            var _wkInput = pendingMsgs.length
                ? (pendingMsgs.length === 1 && args.instruction ? String(args.instruction) : _formatInboxDrain(pendingMsgs))
                : '(resumed)';
            if (_wkInput.length > 65536) _wkInput = _wkInput.slice(0, 65536) + '\n…[truncated]';
            _wkCard.currentInput = _wkInput;
            _wkCard.progress = [];
            _wkCard.progressDropped = 0;
            _wkCard.parentMessages = [];
            _wkCard.parentMessagesDropped = 0;
            _wkCard.actionState = null;
            _wkCard.report = { status: 'running', summary: '', from: rec.agent_id, from_name: rec.name, at: Date.now() };
            _repaintParent(rec.parent_chat_id);
        }
    } catch (_) { /* ignore */ }
    });
    // Registry-side counterpart of the card reset above: a woken sub starts a
    // fresh phase, so agent_status must not keep reporting the previous run's
    // progress card. Unconditional (the card may be missing/GC'd) and
    // persisted immediately so a reload can't resurrect the stale snapshot.
    if (rec.action_state) {
        rec.action_state = null;
        _subAgentsPersist(rec);
    }

    // Re-queue. The pool will start runAgent if there's a slot.
    // Dedupe against the queue too — without this, repeated wakes (e.g. on
    // every inbox auto-wake from agent_message) would stack duplicates and
    // the pool drain could fire two loops on the same chat.
    if (!_subPool.running[rec.agent_id] && _subPool.queue.indexOf(rec.agent_id) === -1) {
        _subPool.queue.push(rec.agent_id);
    }
    _drainPool();

    // Mint a fresh spawn handle if the previous one already settled, so the
    // caller can `await_handle` the next report. For internal cascades (the
    // agentMessage auto-wake path) we still mint — the sub→parent agent_message
    // arm reads the new handle off the record and returns it on the parent's
    // call. Either way the parent ends up with an awaitable handle for the
    // resumed run, fixing the "wake_sub_agent returns no handle, must poll"
    // limitation.
    var newHandleId = _mintNewSpawnHandle(rec);
    // RES-6: an UNSOLICITED wake — a caller other than the sub's own parent
    // chat (e.g. the root chat reviving a grandchild) — is invisible to the
    // direct parent without a notice. Parent-driven wakes (the common case)
    // and internal cascades are deliberately silent (no self-notification).
    if (!isInternalCascade && _wakeCallerChatId && _wakeCallerChatId !== rec.parent_chat_id) {
        _notifySubLifecycle(rec, (_resurrectedFrom ? 'resurrected from \'' + _resurrectedFrom + '\'' : 'woken') + ' by a caller outside its parent chat (' + _wakeCallerChatId + ')');
    }
    _notifyListeners();
    // Orchestrator §5: after repeated revision_requested verdicts the wake
    // result surfaces the escalation suggestion (suggestion only — the
    // caller decides whether to escalate or cross-check).
    // WORKER SATURATION: when this wake delivered new work (an instruction
    // and/or a drained inbox re-tasks the sub), warn — non-blocking — if the
    // sub is past 50% of the assumed 200k context window, so the caller
    // spawns a FRESH successor instead of piling on.
    var _satWarn = (args.instruction || pendingMsgs.length) ? _saturationWarning(rec) : null;
    return { success: true, ok: true, state: 'running', handle: newHandleId, wake_parent: rec.wake_parent !== false, resurrected_from: _resurrectedFrom || undefined, escalation_suggestion: _escalationSuggestion(rec) || undefined, saturation_warning: _satWarn || undefined };
}

// Mint a fresh spawn handle for a sub that has already settled its previous
// handle (typical case: sub called report_to_parent, parent collected the
// result, parent now wakes the sub with a follow-up). Without this, the parent
// has no handle to `await_handle` on the next report — it would have to poll
// `agent_status` for `last_report` to change. Returns the new handle id, or
// the existing one if it's still pending (no need to mint a second one).
//
// Idempotent and side-effect-light: persists the updated record so a crash
// before the next report doesn't orphan the handle.
function _mintNewSpawnHandle(rec) {
    if (!rec) return null;
    // Existing handle still pending? Reuse it.
    if (_spawnDeferreds[rec.spawn_handle_id]) return rec.spawn_handle_id;
    if (typeof Handles === 'undefined' || !Handles.start) return rec.spawn_handle_id;
    var newDeferred = _makeDeferred();
    var displayName = 'spawn_sub_agent: ' + (rec.name || rec.agent_id) + ' (resumed)';
    var started = Handles.start(
        rec.parent_chat_id,
        'spawn_sub_agent',
        rec.spawn_args || {},
        displayName,
        function() { return newDeferred.promise; }
    );
    var newHid = started.handleId;
    _spawnDeferreds[newHid] = newDeferred;
    rec.spawn_handle_id = newHid;
    // F7: re-register the fresh handle as pending so agent_status reflects it.
    // _resolveSpawnHandle prunes the settled id from pending_handles, so a woken
    // sub would otherwise report pending_handles:0 despite having a live handle.
    if (!Array.isArray(rec.pending_handles)) rec.pending_handles = [];
    if (rec.pending_handles.indexOf(newHid) === -1) rec.pending_handles.push(newHid);
    _subAgentsPersist(rec);
    return newHid;
}

function _formatInboxDrain(items) {
    var lines = ['[' + items.length + ' message(s) from parent / inbox]'];
    for (var i = 0; i < items.length; i++) {
        var it = items[i];
        var label = it.kind === 'instruction' ? 'instruction' : (it.kind || 'message');
        lines.push('- (' + label + ') ' + (it.content || ''));
    }
    return lines.join('\n');
}

// UI-only directional history. Transport remains the existing safe-point queue.
// A pending row is NOT an acknowledgement: the renderer requires transcript
// evidence before labelling it injected. Caps match the progress stream.
function _recordSubParentMessage(rec, items, combined, state, startIndex) {
    var card = _findSubAgentCard(rec.parent_chat_id, rec.agent_id);
    if (!card) return;
    if (!Array.isArray(card.parentMessages)) card.parentMessages = [];
    var deliveryText = combined.length <= 65536 ? combined : null;
    var ambiguousDelivery = false;
    var phases = (Array.isArray(card.phases) ? card.phases : []).concat([card]);
    phases.forEach(function(phase) {
        if (phase.parentMessagesDropped > 0) ambiguousDelivery = true;
        (Array.isArray(phase.parentMessages) ? phase.parentMessages : []).forEach(function(previous) {
            if (deliveryText && previous.deliveryText === deliveryText) {
                // No transport token distinguishes identical pending attempts.
                // Persist ambiguity so pruning/archival cannot later turn one
                // transcript occurrence into a false individual acknowledgement.
                previous.ambiguousDelivery = true;
                ambiguousDelivery = true;
            }
        });
    });
    items.forEach(function(item) {
        var text = String(item.content || '');
        card.parentMessages.push({
            from: item.from, kind: item.kind, text: text.slice(0, 4096), at: item.at,
            state: state, startIndex: startIndex,
            // Oversized payloads stay unconfirmed rather than matching a prefix.
            deliveryText: deliveryText, ambiguousDelivery: ambiguousDelivery
        });
    });
    while (card.parentMessages.length > 50) {
        card.parentMessages.shift();
        card.parentMessagesDropped = (card.parentMessagesDropped || 0) + 1;
    }
    _repaintParent(rec.parent_chat_id);
}

// ---------- agent_message ----------

function agentMessage(args, ctx, _regMissRetried) {
    args = args || {};
    var to = args.to;
    var content = String(args.content || '');
    if (!to || !content) {
        return { success: false, error: 'agent_message: `to` and `content` are required.' };
    }
    var fromChatId = ((ctx && ctx.chatId)
        || ((ctx && ctx.noFallback) ? null   // nested caller: never the foreground chat
            : ((typeof activeStreamingChatId !== 'undefined' ? activeStreamingChatId : null)
                || (typeof currentChatId !== 'undefined' ? currentChatId : null))));
    var fromIsSub = !!(typeof chats !== 'undefined' && chats[fromChatId] && chats[fromChatId].isSubAgent);

    // Resolve recipient. 'parent' from a sub means push to that sub's parent chat
    // (as a sub_report-lite — kind=status update, not terminal). Otherwise `to`
    // is an agent_id.
    if (to === 'parent') {
        if (!fromIsSub) return { success: false, error: 'agent_message: only sub-agents can send to "parent".' };
        var rec = _subAgents[chats[fromChatId].subAgentId];
        if (!rec) return { success: false, error: 'agent_message: sub record missing.' };
        _subLazyReparent(rec); // chat lineage: the parent may have been continued
        if (chats[rec.parent_chat_id]) {
            // See terminal-report path above: subChatId is persisted on the
            // row so the "open transcript" link survives registry GC.
            // Append to the live card's progress stream (created at spawn) so
            // mid-flight updates accumulate in ONE evolving row instead of
            // spawning a fresh callout per message. Legacy fallback: append a row.
            // Bound the persisted progress stream: each entry is capped at 4KB
            // and the array at 50 entries. A chatty sub pushing huge updates
            // used to grow the parent chat's storage without bound AND make
            // every renderSubReport repaint re-render the full backlog. When
            // the cap trims old entries, progressDropped counts them so the
            // renderer (175-sub-agent-ui.js) can show a single
            // '[N earlier updates truncated]' stub instead.
            var _ptext = _subNormalizeNewlines(content); // item 6
            if (_ptext.length > 4096) _ptext = _ptext.slice(0, 4096) + '… [truncated]';
            var _entry = { text: _ptext, at: Date.now() };
            // C2 (core-097 C): the parent may be an idle SKELETON — hydrate
            // before touching the card / transcript (SYNC for a hot parent).
            // A hydrate miss drops only these UI-only rows; the model-visible
            // notice below still goes out through the durable wake path.
            var _amDeliveryId = rec.agent_id + ':' + Date.now() + ':' + Math.random().toString(36).slice(2);
            var _amUiDelivery = _subWithChat(rec.parent_chat_id, function(_amPc) {
            if (!_amPc || _subIsSkeleton(_amPc)) return;
            var _pcard = _findSubAgentCard(rec.parent_chat_id, rec.agent_id);
            if (_pcard) {
                if (!Array.isArray(_pcard.progress)) _pcard.progress = [];
                _pcard.progress.push(_entry);
                while (_pcard.progress.length > 50) {
                    _pcard.progress.shift();
                    _pcard.progressDropped = (_pcard.progressDropped || 0) + 1;
                }
            } else {
                chats[rec.parent_chat_id].messages.push({
                    role: 'sub_report',
                    subAgentId: rec.agent_id,
                    subAgentName: rec.name,
                    subChatId: rec.chat_id,
                    progress: [_entry],
                    report: { status: 'running', summary: '', from: rec.agent_id, from_name: rec.name, at: Date.now() },
                    toolCallsUsed: rec.tool_calls_used || 0,
                    subDepth: rec.depth || 1,
                    createdAt: Date.now()
                });
            }
            // Standalone transcript callout: the progress-stream entry above
            // lives INSIDE the (often collapsed) sub_report card, so a
            // mid-flight message used to be invisible unless the card was
            // expanded — breaking the tool contract ("renders as an inline
            // callout in the parent chat"). Push a dedicated UI-only row at
            // the current transcript position. role:'sub_msg' is rendered by
            // renderSubAgentMessage (ui/175-sub-agent-ui.js) and, like
            // sub_report, is dropped from API payloads (unknown roles map to
            // null in buildAPIMessages, app/020-api-messages.js) so the
            // parent MODEL's context is unchanged.
            chats[rec.parent_chat_id].messages.push({
                role: 'sub_msg',
                subAgentId: rec.agent_id,
                subAgentName: rec.name,
                subChatId: rec.chat_id,
                text: _ptext,
                deliveryId: _amDeliveryId,
                createdAt: Date.now()
            });
            _repaintParent(rec.parent_chat_id);
            });
            // WAKE-FIX (Arm B): everything above is UI-only — role:'sub_msg'
            // rows are dropped from API payloads and the progress entry lives
            // inside the (often collapsed) card, so the parent MODEL never saw
            // mid-flight messages and an IDLE parent never started a run to
            // read them. Deliver a model-visible notice with
            // _wakeParentOnReport's live/idle split (same wake_parent opt-out
            // + REG391-1 pause respect). The notice reuses the lifecycle
            // format so renderSubReportNotices (SUB_LIFECYCLE_RE,
            // ui/175-sub-agent-ui.js) renders it as a designed card, not a
            // plain bubble; newlines are flattened because that regex is
            // single-line ([^\n]) — the full text stays in the card's
            // progress stream above.
            var _amWakeDelivery = function() {
            try {
                if (rec.wake_parent !== false) {
                    var _amPcid = rec.parent_chat_id;
                    var _amNotice = _withWakeFinalReminder('[sub-agent lifecycle] ' + (rec.name || rec.agent_id) + ' (' + rec.agent_id + '): sent a message: '
                        + _ptext.replace(/\s*\n+\s*/g, ' ').slice(0, 3800), _amPcid);
                    // kind:'message' summary = the FULL multi-line _ptext (the
                    // model text above stays flattened).
                    var _amMeta = _subNoticeMeta('message', rec.agent_id, rec.name, rec.state, _ptext, _amNotice);
                    _amMeta.deliveryId = _amDeliveryId;
                    var _amLive = !!(typeof runningChatIds !== 'undefined' && runningChatIds[_amPcid]);
                    var _amParentSub = null;
                    if (chats[_amPcid].isSubAgent && chats[_amPcid].subAgentId) {
                        _amParentSub = _subAgents[chats[_amPcid].subAgentId] || null;
                        if (!_amLive && _amParentSub) _amLive = !!_subPool.running[_amParentSub.agent_id];
                    }
                    if (!_amLive && typeof isHandoffHold === 'function' && isHandoffHold(chats[_amPcid])) _amLive = true; // HANDOFF-HOLD
                    if (_amLive) {
                        // Live parent: coalesce into the mid-run injection
                        // queue + durable mirror (WAKE-DUR Mode A), exactly
                        // like _notifySubLifecycle's live arm.
                        if (typeof pendingInjectionsByChatId !== 'undefined') {
                            _queueNoticeInjection(_amPcid, _amNotice, [_amMeta]);
                            if (typeof persistPendingWake === 'function') persistPendingWake(_amPcid, _amNotice, rec.agent_id, { subNotices: [_amMeta] });
                        }
                    } else if (_amParentSub) {
                        // Idle NESTED parent: cascade wake (pool-accounted —
                        // never a raw runAgent for a sub chat); the
                        // instruction carries the notice.
                        var _amWakeRes = _wakeSubAgentImpl({ agent_id: _amParentSub.agent_id, instruction: _amNotice, _subNotices: [_amMeta] }, null, true);
                        if (_amWakeRes && _amWakeRes.success === false) {
                            console.warn('[sub-agents] agent_message(parent): nested parent wake refused for', _amParentSub.agent_id, _amWakeRes.error);
                        }
                    } else {
                        // Idle TOP-LEVEL parent: push the model-visible row,
                        // persist durably, start a run. REG391-1: respect an
                        // explicit user pause — the row stays parked and is
                        // consumed on manual resume. MEMFIX-FU: hydrate an
                        // evicted chat first (same guard as
                        // _wakeParentOnReport) so the row-persist isn't
                        // silently skipped.
                        var _amPaused = false;
                        try {
                            if (typeof isChatPaused === 'function' && isChatPaused(_amPcid)) _amPaused = true;
                            if (typeof pausedChats !== 'undefined' && pausedChats[_amPcid] === true) _amPaused = true;
                            if (typeof pausedChatIds !== 'undefined' && pausedChatIds[_amPcid] === true) _amPaused = true;
                        } catch (_) { /* unreadable pause state — treat as not paused */ }
                        var _amDeliver = function() {
                            var _amChat = chats[_amPcid];
                            // C2: a skeleton after a hydrate miss must not
                            // silently drop the notice — keep it durable so
                            // the heartbeat drain delivers it once hydrated.
                            if (_subIsSkeleton(_amChat)) {
                                if (typeof persistPendingWake === 'function') persistPendingWake(_amPcid, _amNotice, rec.agent_id, { subNotices: [_amMeta] });
                                return;
                            }
                            if (!_amChat || !Array.isArray(_amChat.messages)) return;
                            _amChat.messages.push(_noticeRow(_amNotice, [_amMeta]));
                            if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
                            // WAKE-DUR (Mode C): persist BEFORE the async run
                            // start — the heartbeat drain retries a lost run.
                            if (typeof persistPendingWake === 'function') persistPendingWake(_amPcid, _amNotice, rec.agent_id, { subNotices: [_amMeta] });
                            if (_amPaused) return;
                            // C5: DEBOUNCE only the run start (row + durable
                            // record above are immediate): one timer per
                            // parent; messages inside the window join it and
                            // its ONE run consumes every row pushed meanwhile.
                            _scheduleAgentMessageWake(_amPcid);
                        };
                        if (chats[_amPcid]._payloadsEvicted && typeof ensureChatPayloads === 'function') {
                            ensureChatPayloads(_amPcid).then(_amDeliver, function(err) {
                                console.warn('[sub-agents] agent_message(parent): hydration failed for', _amPcid, err);
                                _amDeliver();
                            });
                        } else {
                            _amDeliver();
                        }
                    }
                }
            } catch (_amErr) {
                console.warn('[sub-agents] agent_message(parent): wake delivery failed', _amErr);
            }
            };
            // Preserve hot-chat synchronous delivery; queued/hydrated UI rows
            // finish first. A hydrate miss still reaches the durable wake arm.
            if (_amUiDelivery && typeof _amUiDelivery.then === 'function') {
                _amUiDelivery.then(_amWakeDelivery, _amWakeDelivery);
            } else {
                _amWakeDelivery();
            }
        }
        rec.last_activity_at = Date.now();
        _subAgentsPersist(rec);
        _notifyListeners();
        return { success: true, ok: true };
    }

    // Recipient is a specific agent_id (parent → sub OR sibling → sibling
    // via the parent's authority).
    var dst = _subAgents[to];
    if (!dst) {
        // REG-MISS-1: same degraded-boot registry-miss fallback as wakeSubAgent
        // — targeted IDB rehydration, then ONE retry (positional guard, not
        // model-reachable via args). A rehydrated errored/stopped recipient
        // then gets the correct "use wake_sub_agent to resurrect" guidance
        // below instead of a false "unknown recipient".
        if (!_regMissRetried) {
            return _rehydrateSubAgentRecordById(to).then(function(r) {
                if (!r) return { success: false, error: 'agent_message: unknown recipient agent_id ' + to };
                return agentMessage(args, ctx, true);
            });
        }
        return { success: false, error: 'agent_message: unknown recipient agent_id ' + to };
    }
    if (dst.state === 'stopped' || dst.state === 'errored') {
        // RES-6: point callers at the resurrection path instead of a dead end.
        return { success: false, error: 'agent_message: recipient is ' + dst.state + '. Use wake_sub_agent to resurrect it with its full prior context (optionally passing your message as `instruction`).' };
    }
    // ACL gate (Phase 5). Caller may only message subs in its own subtree.
    var _msgCallerAgentId = fromIsSub ? chats[fromChatId].subAgentId : null;
    if (!_callerOwnsTarget(fromChatId, _msgCallerAgentId, dst)) {
        return { success: false, error: 'agent_message: ACL denied — caller does not own recipient\'s subtree.', _acl_denied: true };
    }

    var wake = (args.wake === false) ? false : true;
    var item = { kind: 'message', from: fromIsSub ? chats[fromChatId].subAgentId : 'parent', content: content, at: Date.now() };

    // Cap the inbox so a runaway parent/sibling can't OOM the registry.
    // Applies on the sleeping-recipient branch below. (For 'running'
    // recipients we push directly to chat.messages and the model context
    // window is the natural backstop.)
    if (dst.state === 'running') {
        // Sub is in `running` state, but the agent loop may or may not be
        // alive: it could be (a) actively running mid-turn (in _subPool.running
        // or with runningChatIds set), or (b) queued waiting for a pool slot.
        //
        // BUG FIX (Anthropic 400s): a naive push to chat.messages mid-turn
        // (when the last assistant emitted `tool_calls` and tool_result
        // placeholders are mid-execution) breaks Anthropic’s strict
        // assistant→tool_result alternation — the request 400s before the
        // sub can finish. Route through pendingInjectionsByChatId so the
        // running loop’s flushPendingInjection picks it up at a SAFE point
        // (post tool_result batch, pre next API call). For the queued /
        // queued/idle cases the loop isn’t running yet, so a direct
        // chat.messages push is fine.
        var live = !!(_subPool.running[dst.agent_id]
            || (typeof runningChatIds !== 'undefined' && runningChatIds[dst.chat_id]));
        var combined = _formatInboxDrain([item]);
        var historyStart = chats[dst.chat_id] && chats[dst.chat_id].messages ? chats[dst.chat_id].messages.length : 0;
        if (live) {
            // Merge with existing pending text if any (multiple agent_messages
            // arriving back-to-back coalesce into a single user turn).
            try {
                if (typeof pendingInjectionsByChatId !== 'undefined') {
                    _queueNoticeInjection(dst.chat_id, combined, [_inboxDrainMeta([item], combined)]);
                    _recordSubParentMessage(dst, [item], combined, 'pending', historyStart);
                }
            } catch (_) { /* fall through to direct push */ }
        } else {
            // No live loop — queued or idle. Direct push is safe. injected:true
            // is the render gate that upgrades the row to the inbound notice
            // card (renderSubReportNotices, ui/175) — content is unchanged.
            // C2 (core-097 C): a queued recipient's chat may be a SKELETON.
            // _subWithChat hydrates first (SYNC for a hot chat) and the pool
            // start waits on the op queue, so the row lands before runAgent.
            // Hydrate miss: fall back to the injection queue (never lost,
            // never messages=[] on a skeleton).
            if (chats[dst.chat_id]) {
                _subWithChat(dst.chat_id, function(_dc) {
                    if (!_dc) return;
                    if (_subIsSkeleton(_dc)) {
                        if (typeof pendingInjectionsByChatId !== 'undefined') {
                            _queueNoticeInjection(dst.chat_id, combined, [_inboxDrainMeta([item], combined)]);
                        }
                        return;
                    }
                    var _dcStart = Array.isArray(_dc.messages) ? _dc.messages.length : historyStart;
                    if (!Array.isArray(_dc.messages)) _dc.messages = [];
                    _dc.messages.push(_noticeRow(combined, [_inboxDrainMeta([item], combined)]));
                    _recordSubParentMessage(dst, [item], combined, 'injected', _dcStart);
                    if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
                });
            }
        }
        // Always queue (dedup) so the pool starts a loop if none is running.
        // BUG FIX (message-drop race): previously the alreadyLive branch did NOT
        // queue. If the live loop happened to exit naturally between the
        // push and our queue check, onSubAgentRunFinished would auto_report
        // the old assistant text and the parent’s message would silently
        // disappear. Queuing here is harmless when alreadyLive (_drainPool
        // skips subs whose runningChatIds is set); when the loop later
        // releases the slot, drain picks up our entry and a fresh runAgent
        // sees the pendingInjection / unconsumed user message.
        if (!_subPool.running[dst.agent_id] && _subPool.queue.indexOf(dst.agent_id) === -1) {
            _subPool.queue.push(dst.agent_id);
        }
    } else {
        // Sleeping — enqueue. wake_sub_agent (or auto-wake below) drains it.
        dst.inbox = dst.inbox || [];
        dst.inbox.push(item);
        // Cap with oldest-dropped marker so the wake-drain stays bounded.
        if (dst.inbox.length > SUBAGENT_INBOX_CAP) {
            var dropCount = dst.inbox.length - SUBAGENT_INBOX_CAP + 1;
            dst.inbox = dst.inbox.slice(dropCount);
            dst.inbox.unshift({
                kind: 'dropped',
                from: 'registry',
                content: '[' + dropCount + ' earlier message(s) dropped — inbox cap (' + SUBAGENT_INBOX_CAP + ') reached]',
                at: Date.now()
            });
        }
    }
    dst.last_activity_at = Date.now();
    _subAgentsPersist(dst);

    // RES-6: an UNSOLICITED message — a caller other than the recipient's own
    // parent chat (e.g. the root chat messaging a grandchild) — is invisible
    // to the direct parent without a notice. Parent-driven messages (the
    // common case) are deliberately silent.
    if (fromChatId && fromChatId !== dst.parent_chat_id) {
        _notifySubLifecycle(dst, 'received a message from a caller outside its parent chat (' + fromChatId + ')');
    }

    var _newHandle = null;
    if (dst.state === 'sleeping' && wake) {
        // Auto-wake. Drain the inbox into a combined user message and
        // re-queue. We reuse wakeSubAgent so the bookkeeping is identical.
        // Internal auto-wake on inbox push — bypass ACL since we already
        // verified the caller owns the target above.
        var _wakeRes = _wakeSubAgentImpl({ agent_id: dst.agent_id }, ctx, true);
        // PR390-FU-2: don't lie about a failed wake. The message IS queued in
        // the inbox either way (pushed above), but if the wake refused — e.g.
        // the FIX-2 winding-down guard, or any future failure mode — returning
        // success:true with a (possibly settled) handle hid the stall from the
        // caller. Surface the failure + retryable flag so the model retries
        // the wake; keep success:true because the queueing itself succeeded.
        if (_wakeRes && _wakeRes.success === false) {
            console.warn('[sub-agents] agent_message auto-wake refused for', dst.agent_id, _wakeRes.error);
            _notifyListeners();
            var _failOut = { success: true, ok: true, queued: true, wake_failed: _wakeRes.error || 'wake refused' };
            if (_wakeRes.retryable) _failOut.retryable = true;
            return _failOut;
        }
        // _wakeSubAgentImpl mints a fresh spawn handle if the previous one
        // had settled. Surface it so the parent's agent_message call returns
        // an awaitable handle for the resumed run — same convenience as
        // calling wake_sub_agent directly. If the previous handle is still
        // pending, we surface its id too so the caller has a single field
        // to await regardless of state.
        _newHandle = (_wakeRes && _wakeRes.handle) || dst.spawn_handle_id || null;
    } else if (dst.state === 'running') {
        _drainPool();
        // Surface an awaitable handle for the in-flight run, matching the
        // sleeping-recipient branch and the documented "response includes a
        // handle the parent can await_handle" contract. Reuses the pending
        // spawn handle (or mints a fresh one if the previous already settled).
        _newHandle = _mintNewSpawnHandle(dst);
    }
    _notifyListeners();
    var out = { success: true, ok: true };
    if (_newHandle) out.handle = _newHandle;
    // WORKER SATURATION: messaging a saturated recipient gets the same
    // non-blocking warning as wake_sub_agent (identical _saturationInfo
    // math) — the message is still delivered/queued either way.
    var _msgSatWarn = _saturationWarning(dst);
    if (_msgSatWarn) out.saturation_warning = _msgSatWarn;
    return out;
}

// ---------- stop_sub_agent ----------

// Cascade-terminate every descendant of `rec` (deepest first, via
// _descendants ordering). Shared by stop_sub_agent and _markErrored so that
// a parent sub going terminal for ANY reason (explicit stop, crash) never
// orphans its grandchildren.
// Orphaned descendants would otherwise keep burning pool slots, report into a
// now-dead chat, and leave their spawn handles hanging. Runs as an internal
// cascade (ACL bypassed; ctx is unused by the internal path).
function _cascadeStopDescendants(rec, reason) {
    if (!rec) return;
    var kids = _descendants(rec.agent_id);
    for (var i = 0; i < kids.length; i++) {
        var kidRec = _subAgents[kids[i]];
        if (!kidRec || kidRec.state === 'stopped' || kidRec.state === 'errored') continue;
        try {
            _stopSubAgentImpl({ agent_id: kids[i], reason: reason }, null, true);
        } catch (e) { console.warn('cascade-stop: failed for', kids[i], e); }
    }
}

function stopSubAgent(args, ctx) {
    var res = _stopSubAgentImpl(args, ctx, false);
    // REG-MISS-1: same degraded-boot registry-miss fallback as wakeSubAgent —
    // a targeted IDB rehydration, then ONE retry. A rehydrated terminal record
    // correctly returns the 'already terminal' no-op instead of a false
    // "unknown agent_id".
    if (res && !res.success && res._registry_miss) {
        return _rehydrateSubAgentRecordById(args && args.agent_id).then(function(rec) {
            if (!rec) { delete res._registry_miss; return res; }
            var retry = _stopSubAgentImpl(args, ctx, false);
            if (retry && retry._registry_miss) delete retry._registry_miss;
            return retry;
        });
    }
    if (res && res._registry_miss) delete res._registry_miss;
    return res;
}

// Internal cascade entry point — see _wakeSubAgentImpl above for the
// rationale. The positional `isInternalCascade` flag replaces the previous
// `args._internal_cascade` mechanism, which was reachable by the model.
function _stopSubAgentImpl(args, ctx, isInternalCascade) {
    args = args || {};
    var rec = _subAgents[args.agent_id];
    if (!rec) return { success: false, error: 'stop_sub_agent: unknown agent_id ' + args.agent_id, _registry_miss: true };
    if (rec.state === 'stopped' || rec.state === 'errored') {
        return { success: true, ok: true, status: rec.state, note: 'already terminal' };
    }
    // ACL gate (Phase 5). A sub can only stop its own descendants; a regular
    // chat can only stop subs whose root_chat_id is itself.
    if (!isInternalCascade) {
        // F1: fail closed (see wake_sub_agent). Resolve caller chat-id via the
        // standard fallback chain and enforce the ACL unconditionally — an
        // unresolved caller no longer bypasses the subtree-ownership check.
        var _callerChatId = ((ctx && ctx.chatId)
        || ((ctx && ctx.noFallback) ? null   // nested caller: never the foreground chat
            : ((typeof activeStreamingChatId !== 'undefined' ? activeStreamingChatId : null)
                || (typeof currentChatId !== 'undefined' ? currentChatId : null))));
        var _callerAgentId = (_callerChatId && typeof chats !== 'undefined'
            && chats[_callerChatId] && chats[_callerChatId].isSubAgent)
            ? chats[_callerChatId].subAgentId : null;
        if (!_callerOwnsTarget(_callerChatId, _callerAgentId, rec)) {
            return { success: false, error: 'stop_sub_agent: ACL denied — caller does not own this sub-agent\'s subtree.', _acl_denied: true };
        }
    }
    // Cascade-stop descendants first (leaves before internal nodes via
    // _descendants ordering). Without this, grandchildren orphan when their
    // parent sub is stopped: they keep burning pool slots, their reports go
    // to a dead chat, and their handles never settle.
    _cascadeStopDescendants(rec, 'parent sub-agent stopped: ' + (args.reason || rec.name));
    var reason = args.reason || 'stopped by parent';
    rec.state = 'stopped';
    _subReleaseWorkspaceOwnership(rec);
    // SA-STOP-CANCEL (BUGFIX): mark this as an intentional, user-initiated stop
    // BEFORE the abort/handle settlement below. The aborted run loop will still
    // reach onSubAgentRunFinished; without this flag its auto_report branch can
    // synthesize a 'done' report and overwrite the 'cancelled' settlement made
    // here (notably when a prior wake re-armed the spawn deferred, defeating the
    // !_spawnDeferreds guard). onSubAgentRunFinished early-returns on this flag.
    rec._stoppedByUser = true;
    rec.settled_at = Date.now();
    rec.last_activity_at = rec.settled_at;
    if (!rec.last_report) {
        rec.last_report = { status: 'error', summary: reason, from: rec.agent_id, from_name: rec.name, at: rec.settled_at };
    }
    _subAgentsPersist(rec);

    // Cancel every pending handle owned by the sub's chat. Previously this
    // iterated `rec.pending_handles`, which is initialized to [spawn_handle_id]
    // and never appended to — so the loop body's `continue` skipped the only
    // entry and no handle was ever cancelled. Background fetches / iframe
    // calls would survive stop_sub_agent and their results would still land
    // in the registry. The correct source of truth is the Handles registry
    // itself, scoped to the sub's chat id.
    // A3: _haltSubLoop also sets pausedChats and aborts the live loop.
    _haltSubLoop(rec, reason);
    // Resolve the spawn handle with `cancelled`.
    _resolveSpawnHandle(rec.agent_id, { status: 'cancelled', summary: reason, from: rec.agent_id });

    // AUTOLINK-PR: a PR pushed before the stop is still real — queue it on
    // the parent BEFORE the card finalize below persists chats.
    _queuePrLinksToParent(rec, (rec.last_report && rec.last_report.summary) || '');

    // Finalize the live parent card so its spinner stops and it reads cancelled.
    _finalizeSubAgentCard(rec, { status: 'cancelled', summary: reason, from: rec.agent_id, from_name: rec.name, at: Date.now() });

    // Signal the live runAgent loop to halt at its next pause check.
    if (typeof pausedChats !== 'undefined') pausedChats[rec.chat_id] = true;
    _releasePoolSlot(rec.agent_id);
    _notifyListeners();
    return { success: true, ok: true, status: 'stopped', reason: reason };
}

// ---------- Pool-deadlock prevention (Phase 5) ----------
//
// A sub-agent that calls `await_handle` on a spawn handle for one of its
// own descendants will block its own runAgent loop while still occupying a
// pool slot. With pool size = 2, two concurrent nested awaits = global
// deadlock (no slot free for the grandchildren to actually start).
//
// The dispatch arm in tools/020-tool-execution.js calls `parkForAwait`
// before `Handles.await` and `unparkAfterAwait` after. Park releases the
// pool slot (kicking the drain so a queued sub can start) without changing
// the sub's state — from the UI's perspective the sub is still 'running',
// just temporarily blocked on I/O. Unpark re-admits to the pool, even if
// at-cap (soft over-cap), so the awaiting sub can immediately resume
// processing its tool result.
function parkForAwait(agentId) {
    var rec = _subAgents[agentId];
    if (!rec) return false;
    if (!_subPool.running[agentId]) return false; // not in pool, nothing to park
    delete _subPool.running[agentId];
    rec._parked_for_await = (rec._parked_for_await || 0) + 1;
    // Drain so any queued sub can take our slot. _drainPool already calls
    // _notifyListeners on its own — but explicitly fire too so the
    // `in_pool_running` / `parked_for_await` snapshots flip in the UI
    // even if _drainPool finds nothing queued and short-circuits.
    _drainPool();
    _notifyListeners();
    return true;
}

function unparkAfterAwait(agentId) {
    var rec = _subAgents[agentId];
    if (!rec) return false;
    if (!rec._parked_for_await) return false;
    rec._parked_for_await -= 1;
    if (rec._parked_for_await <= 0) delete rec._parked_for_await;
    // Only re-admit if the sub is still in `running`. A 'sleeping' sub
    // shouldn't be parked in the first place (its loop is blocked on
    // Handles.await, which by definition keeps state='running') — but if
    // some future edge path lands here with state='sleeping' we must NOT
    // re-occupy a pool slot for it, because the loop isn't actually
    // executing. Terminal states (stopped/errored) are also ignored.
    if (rec.state === 'running') {
        // Orchestrator §5: stamp the connection-group key (not `true`) so
        // per-group counting stays accurate across the soft over-cap.
        _subPool.running[agentId] = _poolGroupFor(rec).key; // soft over-cap on resume — by design
    }
    _notifyListeners();
    return true;
}

// REG391-3 (shared single-retry arm): a TRANSIENT crash (network/fetch/
// timeout) gets ONE automatic retry before the sub is declared errored. The
// partial assistant turn was already popped by the loop's catch, so
// re-queueing simply replays the failed turn with the same context. The
// _retry_used latch caps generic transient errors at ONE retry per crash;
// throttle-class errors (429/529) get up to SUBAGENT_THROTTLE_MAX_RETRIES
// attempts with escalating delays before the latch engages. Both budgets
// reset on the next successful turn (onToolCallInSubAgent / clean finish /
// report_to_parent).
// The retry is logged visibly in the sub's transcript via an injected user
// row, which also guarantees the resumed run starts on a user turn.
// Extracted from onSubAgentRunFinished so _markErrored (the COMMON crash
// path: _drainPool → runAgent .catch) can take it too — previously it
// settled terminal unconditionally, making agent_status's promised
// auto-retry unreachable for pool-driven crashes.
function _queueTransientRetry(rec, errMsg) {
    // Shorten ONCE up front — everything downstream (last_error, the
    // injected lifecycle retry row, agent_status) gets the concise headline;
    // the raw payload is console-logged by the shortener.
    errMsg = _shortSubErrorHeadline(errMsg);
    var throttled = _isThrottleSubError(errMsg);
    var attemptNo = 1, attemptMax = 1;
    if (throttled) {
        rec._throttle_retries = (rec._throttle_retries || 0) + 1;
        attemptNo = rec._throttle_retries;
        attemptMax = SUBAGENT_THROTTLE_MAX_RETRIES;
        // Latch _retry_used only once the throttle budget is SPENT, so the
        // !rec._retry_used gates in _markErrored / onSubAgentRunFinished
        // admit attempts 2..N back into this function.
        if (rec._throttle_retries >= SUBAGENT_THROTTLE_MAX_RETRIES) rec._retry_used = true;
    } else {
        rec._retry_used = true;
    }
    rec.retries_used = (rec.retries_used || 0) + 1;
    rec.last_error = { message: errMsg || 'transient run error', at: Date.now(), transient: true, retried: true };
    // C2 (core-097 C): _subWithChat hydrates a SKELETON sub chat first (SYNC
    // for a hot chat); the pool start waits on the op queue so the retry row
    // lands before the re-run. A hydrate miss skips the row (best-effort).
    try {
        _subWithChat(rec.chat_id, function(_trc) {
        if (_trc && Array.isArray(_trc.messages)) {
            _trc.messages.push({
                role: 'user', injected: true,
                content: '[sub-agent lifecycle] The previous turn crashed with a transient error ("' + (errMsg || 'network error') + '"). Automatic retry ' + attemptNo + '/' + attemptMax + ' — resume the task from where you left off; do not redo completed work.'
            });
            if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
        }
        });
    } catch (_) { /* best-effort log — the re-queue below still retries */ }
    rec.state = 'running';
    rec.woken_at = Date.now(); // A1: new episode — an older last_report is not this episode's report
    delete rec.stuck; delete rec._stuck_notified; delete rec._halt_at; // new episode: fresh stuck latch
    if (typeof pausedChats !== 'undefined') delete pausedChats[rec.chat_id];
    rec.last_activity_at = Date.now();
    _subAgentsPersist(rec);
    _releasePoolSlot(rec.agent_id);
    // PR383-R5: throttle-class errors (429/529/rate-limit/overloaded) get an
    // escalating back-off (8s → 20s → 45s per attempt) before the re-queue —
    // replaying immediately against a provider that is shedding load burns
    // the retry for nothing.
    // KNOWN LIMITATION (accepted, low severity): an MV3 SW can be killed
    // before the timer fires, leaving state 'running' with nothing queued.
    // Recovery: (a) _retry_delayed_until is stamped on the record and
    // exposed via agent_status so the wait is observable; (b) the existing
    // cold-boot orphan-rewrite in loadAllSubAgents (worker ctx marks
    // 'running' records errored + resurrectable) reclaims exactly that
    // state on the next SW start.
    if (throttled) {
        var throttleDelayMs = SUBAGENT_THROTTLE_RETRY_DELAYS_MS[Math.min(attemptNo - 1, SUBAGENT_THROTTLE_RETRY_DELAYS_MS.length - 1)];
        rec._retry_delayed_until = Date.now() + throttleDelayMs;
        _subAgentsPersist(rec);
        (function(capturedAid) {
            setTimeout(function() {
                var r2 = _subAgents[capturedAid];
                if (!r2) return;
                delete r2._retry_delayed_until;
                // Re-queue only if the sub is still waiting on this retry
                // (not stopped/restarted by a wake or user meanwhile).
                if (r2.state === 'running' && !_subPool.running[capturedAid]
                    && _subPool.queue.indexOf(capturedAid) === -1) {
                    _subPool.queue.push(capturedAid);
                    _drainPool();
                }
                _subAgentsPersist(r2);
                _notifyListeners();
            }, throttleDelayMs);
        })(rec.agent_id);
    } else {
        if (_subPool.queue.indexOf(rec.agent_id) === -1) _subPool.queue.push(rec.agent_id);
        _drainPool();
    }
    _notifyListeners();
}

// A3: stop_sub_agent / _markErrored must HALT a live loop, not just flip the
// state. pausedChats makes the loop stand down at its next pause check; the
// Pause trio (worker/130 toggle-pause: backoff resolver, tool-interrupt
// resolver, stream abort) plus cancelling the chat's pending handles (except
// the spawn handle, which the caller settles) make that check come NOW, so
// the loop's own finally clears runningChatIds and wake/resurrect is no
// longer refused. runningChatIds is NOT deleted synchronously (an early
// delete lets resurrect start a SECOND loop over the same transcript); a
// watchdog force-clears it after SUB_HALT_WATCHDOG_MS only if the SAME halt
// still stands (record still terminal, loop never unwound).
var SUB_HALT_WATCHDOG_MS = 15 * 1000;
function _haltSubLoop(rec, reason) {
    if (!rec || !rec.chat_id) return;
    var cid = rec.chat_id;
    if (typeof pausedChats !== 'undefined') pausedChats[cid] = true;
    try {
        if (typeof providerChangeBackoffResolversByChatId !== 'undefined' && providerChangeBackoffResolversByChatId[cid]) {
            providerChangeBackoffResolversByChatId[cid]();
            delete providerChangeBackoffResolversByChatId[cid];
        }
    } catch (e) {}
    try { if (typeof interruptResolversByChatId !== 'undefined' && interruptResolversByChatId[cid]) interruptResolversByChatId[cid](); } catch (e) {}
    try { if (typeof currentStreamAbortControllers !== 'undefined' && currentStreamAbortControllers[cid]) currentStreamAbortControllers[cid].abort(); } catch (e) {}
    if (typeof Handles !== 'undefined' && typeof Handles.list === 'function') {
        try {
            var live = Handles.list(cid) || [];
            for (var i = 0; i < live.length; i++) {
                var h = live[i];
                if (!h || h.status !== 'pending') continue;
                if (h.handle === rec.spawn_handle_id) continue; // settled by the caller
                try { Handles.cancel(cid, h.handle, reason); } catch (e) { console.warn('[sub-agents] halt: cancel failed for', h.handle, e); }
            }
        } catch (e) { console.warn('[sub-agents] halt: Handles.list failed', e); }
    }
    if (typeof runningChatIds !== 'undefined' && runningChatIds[cid]) {
        var haltAt = Date.now();
        rec._halt_at = haltAt;
        setTimeout(function() {
            try {
                var cur = _subAgents[rec.agent_id];
                if (!cur || cur._halt_at !== haltAt) return; // woken/resurrected or re-halted since
                if (cur.state !== 'stopped' && cur.state !== 'errored') return;
                if (typeof runningChatIds !== 'undefined' && runningChatIds[cid]) {
                    console.warn('[sub-agents] halted loop did not unwind within', SUB_HALT_WATCHDOG_MS, 'ms - clearing runningChatIds so wake/resurrect is not refused:', rec.agent_id);
                    delete runningChatIds[cid];
                    _notifyListeners();
                }
            } catch (e) {}
        }, SUB_HALT_WATCHDOG_MS);
    }
}

function _markErrored(agentId, errMsg) {
    var rec = _subAgents[agentId];
    if (!rec) return;
    if (rec.state === 'stopped' || rec.state === 'errored') return;
    // REG391-3: consult the transient single-retry latch BEFORE settling
    // terminal (and before cascade-stopping descendants — a retrying parent
    // keeps its children). _drainPool's .catch routes ALL pool-driven loop
    // crashes here, so without this arm the auto-retry in
    // onSubAgentRunFinished was unreachable for the common crash path.
    // state==='running' only: never restart a sleeping/parked record.
    if (rec.state === 'running' && _isTransientSubError(errMsg) && !rec._retry_used) {
        _queueTransientRetry(rec, errMsg);
        return;
    }
    // A crashing parent sub must cascade-stop its descendants, mirroring
    // stop_sub_agent. Without this, grandchildren of a
    // crashed sub keep running, hold pool slots, and report into a dead chat.
    _cascadeStopDescendants(rec, 'parent sub-agent errored: ' + rec.name);
    rec.state = 'errored';
    rec.settled_at = Date.now();
    _subReleaseWorkspaceOwnership(rec);
    // RES-6: structured error diagnostics for agent_status / the parent.
    var _meTransient = _isTransientSubError(errMsg);
    // Concise headline for every surface below (last_error, last_report,
    // spawn-handle settle, parent notice) — raw payload goes to the console.
    errMsg = _shortSubErrorHeadline(errMsg);
    // PR383-R3: unconditional — the old `crash_cause || 'run_error'` guard let
    // a stale pre-resurrect cause (e.g. 'run_error') survive a NEW
    // crash and corrupt diagnostics. Each terminal event owns these fields.
    rec.crash_cause = 'run_error';
    rec.last_error = { message: String(errMsg || 'sub-agent errored'), at: rec.settled_at, transient: _meTransient, retried: !!rec._retry_used };
    rec.last_report = rec.last_report || {
        status: 'error', summary: errMsg, from: rec.agent_id, from_name: rec.name, at: rec.settled_at,
        error: { message: rec.last_error.message, transient: _meTransient, retried: rec.last_error.retried, retryable: true, hint: 'resurrectable via wake_sub_agent (full prior context preserved)' }
    };
    _subAgentsPersist(rec);
    // A3: a live loop must actually stop (no-op when the loop already died,
    // e.g. the _drainPool .catch path).
    _haltSubLoop(rec, 'sub-agent errored: ' + errMsg);
    // AUTOLINK-PR: a PR pushed before the crash is still real — queue it on
    // the parent BEFORE _finalizeSubAgentCard so _repaintParent's
    // saveChatsToStorage persists the autoLinkQueue.
    _queuePrLinksToParent(rec, (rec.last_report && rec.last_report.summary) || '');
    _finalizeSubAgentCard(rec, rec.last_report);
    var _meHadAwaiters = _spawnHandleHasAwaiters(rec); // P2: pre-settle sample
    _resolveSpawnHandle(agentId, { status: 'error', error: errMsg, summary: errMsg, from: rec.agent_id, error_info: { message: rec.last_error.message, transient: _meTransient, retried: rec.last_error.retried, retryable: true } });
    _releasePoolSlot(agentId);
    // RES-6: proactive parent notice — a crash is never parent-initiated.
    _notifySubLifecycle(rec, 'errored — ' + rec.last_error.message + ' (resurrectable via wake_sub_agent)');
    // P2: an idle parent must also be STARTED, not just notified — the notice
    // row above is invisible to the parent agent until a run consumes it.
    _wakeParentOnReport(rec, rec.last_report, { hadAwaiters: _meHadAwaiters, noticeDelivered: true });
    _notifyListeners();
}

// ---------- Worker saturation (system prompt "WORKER SATURATION" rule) ----------

// Shared by agentStatus.snap(), _wakeSubAgentImpl and agentMessage so all
// three surfaces report IDENTICAL saturation math. Context occupancy is the
// last LLM call's input tokens (rec.last_input_tokens, recorded by
// recordSubLLMUsage) measured against the assumed context window
// (_subAssumedContextTokens — user-editable setting, model-independent).
function _saturationInfo(rec) {
    var contextTokens = (rec && rec.last_input_tokens) || 0;
    var assumedCtx = _subAssumedContextTokens(rec && rec.chat_id);
    return {
        context_tokens: contextTokens,
        context_pct: Math.round(100 * contextTokens / assumedCtx),
        saturated: contextTokens >= assumedCtx * SUBAGENT_SATURATION_RATIO
    };
}

// Non-blocking warning string attached by _wakeSubAgentImpl / agentMessage
// when the caller delivers work to a saturated sub. Null when not saturated.
// Warn, NEVER block — the caller decides whether to spawn a successor.
function _saturationWarning(rec) {
    var s = _saturationInfo(rec);
    if (!s.saturated) return null;
    return 'Recipient sub is at ~' + s.context_pct + '% of its context window ('
        + Math.round(s.context_tokens / 1000) + 'k tokens) — per the WORKER SATURATION rule,'
        + ' spawn a fresh sub seeded (in its spawn instructions) with a handover instead of piling on.';
}

// ---------- agent_status ----------

function agentStatus(args, ctx) {
    args = args || {};
    function snap(rec, full) {
        var sat = _saturationInfo(rec);
        var o = {
            agent_id: rec.agent_id,
            chat_id: rec.chat_id,
            parent_chat_id: rec.parent_chat_id,
            parent_agent_id: rec.parent_agent_id,
            depth: rec.depth || 1,
            root_chat_id: rec.root_chat_id || rec.parent_chat_id,
            name: rec.name,
            state: rec.state,
            // PAUSE-SUBS: 'running' but stood down by the parent chat's Pause
            // (context kept; the parent's Resume re-queues it).
            paused_by_parent: !!rec.paused_by_parent_chat,
            created_at: rec.created_at,
            last_activity_at: rec.last_activity_at,
            settled_at: rec.settled_at || null,
            // Display-only lifetime counter — no cap exists.
            tool_calls_used: rec.tool_calls_used || 0,
            // P1d: whether the parent has collected the latest report via
            // await/poll — false after a restart means "undelivered report,
            // re-await the spawn handle (rehydrated) or read last_report here".
            report_collected: !!rec.report_collected,
            wake_parent: rec.wake_parent !== false,
            pending_handles: (rec.pending_handles || []).length,
            inbox_size: (rec.inbox || []).length,
            in_pool_running: !!_subPool.running[rec.agent_id],
            in_pool_queue: _subPool.queue.indexOf(rec.agent_id) >= 0,
            parked_for_await: !!rec._parked_for_await,
            last_report: rec.last_report || null,
            // The sub's most recent assistant CHAT message ({text, at} | null)
            // — what the sub last said in its own chat, visible while it is
            // still running / before any report. Maintained by
            // recordSubAssistantMessage (agent-loop hook); list view clips to
            // ~600 chars, single-agent view to ~2000 ('… [truncated]').
            last_assistant_message: _lastAssistantSnap(rec, full),
            // Orchestrator §3 — deliverable review flow: null | 'pending'
            // (auto on report) | 'accepted' / 'revision_requested' (parent
            // verdict via wake_sub_agent) | 'cross_checked' (an independent reviewer sub).
            review_state: rec.review_state || null,
            // Orchestrator §6: per-spawn model provenance — the tier alias the
            // sub is pinned to (rec.tier, else the tier its pinned provider
            // reverse-maps to, else null = inherits the global default).
            // Provider/model NAMES are never exposed to the agent. Null on
            // legacy records.
            tier: rec.tier || _providerToTier(rec.provider) || null,
            // Orchestrator §5: per-sub LLM usage rollup ({calls, input_tokens,
            // output_tokens, cost, by_tier}) — internal by_provider (keyed by
            // model) is folded to by_tier for the agent; rec supplies the
            // authoritative tier fallback. cost is null when no endpoint ever
            // reported one (only OpenRouter does). null on legacy records.
            usage: _sanitizeUsageForAgent(rec.usage, rec),
            // WORKER SATURATION instrumentation: context occupancy proxy (last
            // LLM call's input tokens) against the FIXED assumed 200k window,
            // plus the 50% `saturated` flag. Same math as the wake/message
            // saturation_warning (_saturationInfo).
            context_tokens: sat.context_tokens,
            context_pct: sat.context_pct,
            saturated: sat.saturated,
            // Orchestrator §5: parent revision verdicts + the resulting
            // suggestion (null below SUBAGENT_ESCALATE_AFTER_REVISIONS).
            revisions_requested: rec.revisions_requested || 0,
            escalation_suggestion: _escalationSuggestion(rec),
            // Orchestrator §5: live approval-park state ({tool, since} while a
            // permission modal blocks the sub, else null).
            pending_approvals: rec._pending_approvals || 0,
            awaiting_approval: rec.awaiting_approval || null,
            // The sub's live update_action_state progress card (state, label,
            // tasks checklist, output), mirrored by recordSubActionState.
            // Null until the sub posts its first update / after a wake reset.
            action_state: rec.action_state || null,
            // RES-6: lifecycle diagnostics. All fields tolerate legacy records
            // (missing → null/0/false) — backward-compatible with stored subs.
            last_error: rec.last_error || null,
            crash_cause: rec.crash_cause || null,
            // PR383-R3: pre-resurrect diagnostics history (archived by
            // _wakeSubAgentImpl when reviving a terminal sub).
            prev_error: rec.prev_error || null,
            prev_crash_cause: rec.prev_crash_cause || null,
            // PR383-R5: set while a throttle-class auto-retry is deliberately
            // delayed (~8s) before re-queueing; null once the timer fires.
            retry_delayed_until: rec._retry_delayed_until || null,
            throttle_retries_used: rec._throttle_retries || 0,
            retries_used: rec.retries_used || 0,
            // True when wake_sub_agent can REVIVE this sub with its full prior
            // chat context (terminal state + transcript still present).
            resurrectable: !!((rec.state === 'errored' || rec.state === 'stopped')
                && typeof chats !== 'undefined' && chats[rec.chat_id]),
            user_interactions: rec.user_interactions || null
        };
        // Stuck-worker signal, only when set (same verdict as the sweep + UI).
        var _stSig = _subStuckSignal(rec, Date.now());
        if (_stSig) o.stuck = { reason: _stSig.reason, since_ms: _stSig.since_ms };
        return o;
    }
    // Compact list entry (DEFAULT list shape — pass verbose:true for the full
    // snap). Keeps only the orchestration essentials; diagnostic fields are
    // included ONLY when meaningful (non-null / non-zero), so a healthy sub
    // costs a handful of lines instead of ~30 mostly-null fields.
    function snapCompact(rec) {
        var sat = _saturationInfo(rec);
        var tier = rec.tier || _providerToTier(rec.provider) || null;
        var e = {
            agent_id: rec.agent_id,
            chat_id: rec.chat_id,
            parent_chat_id: rec.parent_chat_id,
            name: rec.name,
            state: rec.state,
            paused_by_parent: !!rec.paused_by_parent_chat,
            tier: tier,
            created_at: rec.created_at,
            last_activity_at: rec.last_activity_at,
            tool_calls_used: rec.tool_calls_used || 0,
            context_pct: sat.context_pct,
            saturated: sat.saturated,
            review_state: rec.review_state || null,
            report_collected: !!rec.report_collected,
            last_report: null
        };
        if (rec.parent_agent_id) e.parent_agent_id = rec.parent_agent_id;
        if (rec.last_report) {
            var s = String(rec.last_report.summary || '');
            if (s.length > 200) s = s.slice(0, 200) + '\u2026 [truncated — agent_status({agent_id}) or verbose:true for full]';
            e.last_report = { status: rec.last_report.status, summary: s, at: rec.last_report.at };
        }
        // Live progress card: label + state only (no tasks array / output).
        if (rec.action_state) e.action_state = { state: rec.action_state.state, label: rec.action_state.label };
        // Compact usage: totals + the sub's tier (full by_tier breakdown in
        // verbose / single-agent mode). cost null = unknown (never reported).
        var su = _sanitizeUsageForAgent(rec.usage, rec);
        e.usage = su ? { calls: su.calls, input_tokens: su.input_tokens, output_tokens: su.output_tokens, cost: su.cost, tier: tier } : null;
        // Only-when-meaningful diagnostics / flow state.
        if (rec._pending_approvals) e.pending_approvals = rec._pending_approvals;
        if (rec.awaiting_approval) e.awaiting_approval = rec.awaiting_approval;
        var _stSigC = _subStuckSignal(rec, Date.now());
        if (_stSigC) e.stuck = { reason: _stSigC.reason, since_ms: _stSigC.since_ms };
        if ((rec.pending_handles || []).length) e.pending_handles = rec.pending_handles.length;
        if ((rec.inbox || []).length) e.inbox_size = rec.inbox.length;
        if (rec.last_error) e.last_error = rec.last_error;
        if (rec.crash_cause) e.crash_cause = rec.crash_cause;
        if ((rec.workspace_force_taken || []).length) e.workspace_force_taken = rec.workspace_force_taken;
        if (rec.revisions_requested) e.revisions_requested = rec.revisions_requested;
        // B2: waiting for a pool slot (state is already 'running') — same
        // truth as the verbose in_pool_queue, only emitted when true.
        if (_subPool.queue.indexOf(rec.agent_id) >= 0) e.in_pool_queue = true;
        var esc = _escalationSuggestion(rec);
        if (esc) e.escalation_suggestion = esc;
        if ((rec.state === 'errored' || rec.state === 'stopped')
            && typeof chats !== 'undefined' && chats[rec.chat_id]) e.resurrectable = true;
        return e;
    }
    if (args.agent_id) {
        var rec = _subAgents[args.agent_id];
        if (!rec) return { success: false, error: 'unknown agent_id: ' + args.agent_id };
        // Single-agent lookups stay FULL by default — the caller asked about
        // this one sub specifically, so detail is the point.
        return { success: true, agent: snap(rec, true) };
    }
    // List — optionally filter by parent_chat_id so the parent sees its own subs.
    // Explicit '*' returns every sub on the instance. Otherwise default to the
    // caller's own chat — if we can't resolve one and no explicit value was
    // given, return an empty list rather than leaking every sub.
    // Prefer the dispatcher-supplied ctx.chatId so worker / js_eval / nested
    // contexts (where activeStreamingChatId may diverge from the caller's
    // actual chat) get correctly scoped. Fall back to streaming / current.
    var parentChatId = args.parent_chat_id
        || ((ctx && ctx.chatId)
        || ((ctx && ctx.noFallback) ? null   // nested caller: never the foreground chat
            : ((typeof activeStreamingChatId !== 'undefined' ? activeStreamingChatId : null)
                || (typeof currentChatId !== 'undefined' ? currentChatId : null))));
    if (args.parent_chat_id !== '*' && !parentChatId) {
        return { success: true, agents: [], pool: { running: Object.keys(_subPool.running).length, queued: _subPool.queue.length, size: SUBAGENT_POOL_SIZE, global_max: SUBAGENT_POOL_GLOBAL_MAX, groups: _poolGroupsSnapshot(), group_limits: _poolGroupLimitsSnapshot() }, note: 'no parent chat context resolvable; pass parent_chat_id explicitly or "*" for all' };
    }
    var out = [];
    for (var aid in _subAgents) {
        var r = _subAgents[aid];
        // Phase 5 follow-up: return the FULL subtree (every descendant whose
        // root chat is the caller), not just direct children. Without this,
        // `agent_status({include_tree:true})` from a root chat hides every
        // grandchild — the documented "cross-level tree" the system prompt
        // advertises was empty in practice. Pass `parent_chat_id:'*'` for
        // the everything-on-the-instance escape hatch (unchanged).
        if (args.parent_chat_id !== '*') {
            var rRoot = r.root_chat_id || r.parent_chat_id;
            // Lineage: a continued chat also sees the workers of its
            // "Continue in a new chat" predecessors (and vice versa).
            if (rRoot !== parentChatId && r.parent_chat_id !== parentChatId &&
                !(typeof _subSameLineage === 'function' && (_subSameLineage(rRoot, parentChatId) || _subSameLineage(r.parent_chat_id, parentChatId)))) continue;
        }
        out.push(args.verbose ? snap(r) : snapCompact(r));
    }
    // Sort: running first, then sleeping, then terminal; newest within group.
    var rank = { running: 0, sleeping: 1, stopped: 2, errored: 3 };
    out.sort(function(a, b) {
        var ra = rank[a.state] != null ? rank[a.state] : 4;
        var rb = rank[b.state] != null ? rank[b.state] : 4;
        if (ra !== rb) return ra - rb;
        return b.last_activity_at - a.last_activity_at;
    });
    var resp = { success: true, agents: out, pool: { running: Object.keys(_subPool.running).length, queued: _subPool.queue.length, size: SUBAGENT_POOL_SIZE, global_max: SUBAGENT_POOL_GLOBAL_MAX, groups: _poolGroupsSnapshot(), group_limits: _poolGroupLimitsSnapshot() } };
    if (!args.verbose && out.length) resp.note = 'compact list — pass verbose:true (or agent_id for one sub) for the full per-agent detail';
    // Optional tree assembly (Phase 5). When `include_tree:true`, attach a
    // parent_agent_id-keyed map of children agent_ids so callers can render
    // a hierarchy without re-walking the flat list. Top-level roots are
    // keyed under their `parent_chat_id` (no parent_agent_id).
    if (args.include_tree) {
        var tree = Object.create(null);
        for (var ti = 0; ti < out.length; ti++) {
            var key = out[ti].parent_agent_id || out[ti].parent_chat_id;
            if (!tree[key]) tree[key] = [];
            tree[key].push(out[ti].agent_id);
        }
        resp.tree = tree;
    }
    return resp;
}

// ---------- Hooks called by the agent loop ----------

// Orchestrator §5: per-sub token/cost accounting. Called by the agent loop's
// metrics-capture block (030-agent-loop.js, right after each LLM call's
// reqMetrics is finalized) for sub-agent chats — the simplest reliable
// hookpoint: every call is counted exactly once, including calls in runs
// that later crash before reporting. Aggregates onto record.usage and keys
// by_provider on the ACTUAL model the call landed on (reqMetrics.actualModel,
// stamped by the stream parser) falling back to the configured provider name.
// Persists per call (cheap — the record is already re-put on every tool
// call); page mirrors pick it up with the next registry broadcast tick.
function recordSubLLMUsage(chatId, m) {
    try {
        if (!chatId || !m) return false;
        if (typeof chats === 'undefined' || !chats[chatId] || !chats[chatId].isSubAgent) return false;
        var rec = _subAgents[chats[chatId].subAgentId];
        if (!rec) return false;
        var u = rec.usage;
        if (!u) u = rec.usage = { calls: 0, input_tokens: 0, output_tokens: 0, cost: 0, by_provider: {} };
        u.calls++;
        u.input_tokens += m.input_tokens || 0;
        u.output_tokens += m.output_tokens || 0;
        // Cost honesty: OpenRouter streams report usage.cost and Hugging Face
        // cost is computed from live provider pricing — every other endpoint
        // leaves reqMetrics.cost undefined. Track WHETHER a
        // cost was ever endpoint-reported so _sanitizeUsageForAgent can
        // return null (unknown) instead of a misleading 0.
        if (typeof m.cost === 'number') {
            u.cost += m.cost;
            u.cost_reported = true;
        }
        // Live context proxy: the MOST RECENT call's input tokens ≈ the sub's
        // current context occupancy (every request re-sends the whole
        // transcript). Overwritten on each call; read by _saturationInfo
        // (agent_status snap + wake/message saturation warnings).
        rec.last_input_tokens = m.input_tokens || 0;
        var pkey = m.actualModel || m.providerName || 'unknown';
        if (!u.by_provider) u.by_provider = {};
        var bp = u.by_provider[pkey];
        if (!bp) bp = u.by_provider[pkey] = { calls: 0, input_tokens: 0, output_tokens: 0, cost: 0 };
        bp.calls++;
        bp.input_tokens += m.input_tokens || 0;
        bp.output_tokens += m.output_tokens || 0;
        if (typeof m.cost === 'number') {
            bp.cost += m.cost;
            bp.cost_reported = true;
        }
        // Tier attribution: pkey is a raw MODEL id, which never matches the
        // tier alias map's provider display names — stamp the authoritative
        // tier from the sub record at record time so the agent-facing
        // by_tier fold (_sanitizeUsageForAgent) doesn't fall to 'default'.
        // Survives the all-tiers→'__same__' alias config (rec.tier='same').
        bp.tier = rec.tier || _providerToTier(rec.provider) || _providerToTier(m.providerName) || bp.tier || null;
        _subAgentsPersist(rec);
        return true;
    } catch (e) {
        console.warn('[sub-agents] recordSubLLMUsage failed', e);
        return false;
    }
}

// agent_status live-output pointer: the sub's most recent ASSISTANT chat
// message. Called by the agent loop (030-agent-loop.js, right after each
// assistant message in a sub-agent chat is finalized) so the parent's
// agent_status can show what the sub last SAID while it runs / before it
// reports — last_report only carries the distilled report_to_parent summary.
// A cheap pointer on the record (capped at SUBAGENT_LAST_MSG_SINGLE_MAX at
// write time) — agent_status never loads the sub's transcript. Persisted
// with the record; page mirrors pick it up via the registry broadcast
// (worker/105-subagent-broadcast.js ships full records).
// Tool-call-only turns (empty content) keep the previous text.
var SUBAGENT_LAST_MSG_SINGLE_MAX = 2000; // stored + single-agent view cap
var SUBAGENT_LAST_MSG_LIST_MAX = 600;    // list-view cap (keeps list results small)
function recordSubAssistantMessage(chatId, text) {
    try {
        if (!chatId || typeof text !== 'string') return false;
        var t = text.trim();
        if (!t) return false; // tool-call-only turn — keep previous text
        if (typeof chats === 'undefined' || !chats[chatId] || !chats[chatId].isSubAgent) return false;
        var rec = _subAgents[chats[chatId].subAgentId];
        if (!rec) return false;
        rec.last_assistant_text = t.length > SUBAGENT_LAST_MSG_SINGLE_MAX
            ? t.slice(0, SUBAGENT_LAST_MSG_SINGLE_MAX) + '… [truncated]'
            : t;
        rec.last_assistant_at = Date.now();
        _subAgentsPersist(rec);
        return true;
    } catch (e) {
        console.warn('[sub-agents] recordSubAssistantMessage failed', e);
        return false;
    }
}

// Snapshot shape for snap(): {text, at} or null before the sub's first
// non-empty assistant turn (and on legacy records). List view re-clips to
// SUBAGENT_LAST_MSG_LIST_MAX (with an explicit '… [truncated]' marker) so a
// many-sub agent_status result stays under the cached-outline threshold;
// the single-agent view (agent_id given) returns the stored text as-is
// (already capped at SUBAGENT_LAST_MSG_SINGLE_MAX at write time).
function _lastAssistantSnap(rec, full) {
    var t = rec.last_assistant_text;
    if (!t) return null;
    if (!full && t.length > SUBAGENT_LAST_MSG_LIST_MAX) {
        t = t.slice(0, SUBAGENT_LAST_MSG_LIST_MAX) + '… [truncated]';
    }
    return { text: t, at: rec.last_assistant_at || null };
}

// Called by the two dispatch gates (tools/020-tool-execution.js for headless
// tools, worker/120-tool-routing.js for UI tools) whenever a tool call is
// dispatched inside a sub-agent chat. PURELY BOOKKEEPING: it bumps a
// DISPLAY-ONLY lifetime counter (tool_calls_used), refreshes last_activity_at
// and clears the per-crash retry latch. There is no cap, no warning notice and
// no termination path — sub-agents are bounded by CONTEXT saturation
// (_saturationInfo / the WORKER SATURATION rule), not by a tool-call ceiling.
// Returns nothing; callers must NOT gate dispatch on the result.
function onToolCallInSubAgent(chatId) {
    if (typeof chats === 'undefined' || !chats[chatId] || !chats[chatId].isSubAgent) return;
    var rec = _subAgents[chats[chatId].subAgentId];
    if (!rec) return;
    rec.tool_calls_used = (rec.tool_calls_used || 0) + 1;
    var now = Date.now();
    rec.last_activity_at = now;
    // RES-6: a dispatched tool call means the previous model turn completed
    // successfully — reset the per-crash auto-retry latch so a later
    // transient crash gets its own single retry (one retry max PER crash,
    // not per sub lifetime).
    // PR383-R3: also drop the recovered crash's last_error — leaving it set
    // let a later no_report / auto-report-disabled finish reuse the OLD
    // (already recovered) error in error_info and the parent notice.
    if (rec._retry_used || rec._throttle_retries) { delete rec._retry_used; delete rec._throttle_retries; rec.last_error = null; }
    _subAgentsPersist(rec);
    // Throttled UI heartbeat (<=1 Hz) so the live tool-call counter in the
    // sub-agent panel ticks during a run (state transitions notify
    // unconditionally elsewhere; without this the counter only refreshed on
    // transitions).
    if (!rec._lastHeartbeatNotifyAt || now - rec._lastHeartbeatNotifyAt > 1000) {
        rec._lastHeartbeatNotifyAt = now;
        _notifyListeners();
    }
}

// ---------- Live activity (thinking vs tool) ----------
// EPHEMERAL display state: which phase a RUNNING sub is in right now —
// 'thinking' (LLM streaming/reasoning) or 'tool' (a tool call executing).
// Driven SW-side from AgentEvents in worker/105-subagent-broadcast.js and
// mirrored to the page for free by the subagent-snapshot broadcast.
// DELIBERATELY NOT persisted here (no _subAgentsPersist): streamDelta fires
// many times per second and per-change IDB writes would be pure write
// amplification for a value that is meaningless across an SW restart.
// (Other persist sites may incidentally write a snapshot of rec.activity —
// harmless: renderers gate on state==='running' and a resumed run re-stamps
// it on its first event.) No-ops when phase+tool are unchanged, so the
// streamDelta flood costs two map lookups and never notifies.
function noteSubActivity(chatId, phase, toolName, toolLabel) {
    if (typeof chats === 'undefined' || !chats[chatId] || !chats[chatId].isSubAgent) return;
    var rec = _subAgents[chats[chatId].subAgentId];
    if (!rec) return;
    if (!phase) { // clear (runFinished / runCrashed)
        if (!rec.activity) return;
        rec.activity = null;
        _notifyListeners();
        return;
    }
    var prev = rec.activity;
    if (prev && prev.phase === phase && (prev.tool || null) === (toolName || null)) return;
    rec.activity = { phase: phase, tool: toolName || null, tool_label: toolLabel || null, at: Date.now() };
    _notifyListeners();
}

// Called by 030-agent-loop.js when runAgent finishes naturally (the model
// produced a final assistant message with no further tool calls). If the
// sub never called report_to_parent + auto_report is on, synthesize a
// fallback report from the last assistant message so the parent's handle
// always settles.
function onSubAgentRunFinished(chatId, finishCtx) {
    if (typeof chats === 'undefined' || !chats[chatId] || !chats[chatId].isSubAgent) return;
    var rec = _subAgents[chats[chatId].subAgentId];
    if (!rec) return;
    // PR383-R2: run completion ends every approval episode for this run —
    // reset the counter so a stranded value (SW killed mid-approval,
    // decrement callbacks never fired) can't leave agent_status / the
    // sub-card badge claiming a phantom approval forever.
    // PR384-FIX-6: but a sub can park via report_to_parent while a handle-
    // wrapped tool call is STILL awaiting approval — that approval belongs to the HANDLE,
    // not the loop. Zeroing the counter here would clear awaiting_approval
    // while the modal is genuinely still up, making agent_status lie to the
    // parent. Only reset when no handle for this chat is genuinely awaiting
    // approval.
    var _approvalParked = false;
    if (typeof Handles !== 'undefined' && typeof Handles.list === 'function') {
        try {
            var _hlist = Handles.list(chatId) || [];
            for (var _hi = 0; _hi < _hlist.length; _hi++) {
                if (_hlist[_hi] && _hlist[_hi].status === 'pending' && _hlist[_hi].awaitingApproval) {
                    _approvalParked = true; break;
                }
            }
        } catch (_e6) { /* unreachable Handles — fall back to resetting */ }
    }
    if (!_approvalParked) { rec._pending_approvals = 0; rec.awaiting_approval = null; }
    // finishCtx (optional, supplied by agent-loop) signals whether the run
    // ended in an API/loop error. If so, the auto_report fallback below
    // synthesizes status:'error' instead of status:'done' to avoid lying
    // to the parent.
    var _runErrored = !!(finishCtx && finishCtx.reason === 'errored');
    var _runErrorMsg = (finishCtx && finishCtx.error && (finishCtx.error.message || String(finishCtx.error))) || '';
    // RES-6: classify the crash for the auto-retry path + structured report.
    var _runErrTransient = _runErrored ? _isTransientSubError(_runErrorMsg) : false;
    // Concise headline for every downstream surface (synth report, last_error,
    // lifecycle notice) — the raw payload is console-logged by the shortener.
    // Classify BEFORE shortening (above) so status-code words stripped with a
    // JSON blob can never flip the transient verdict.
    if (_runErrorMsg) _runErrorMsg = _shortSubErrorHeadline(_runErrorMsg);
    // A clean (non-errored) finish completes the turn — reset the per-crash
    // retry latch (belt-and-braces with the onToolCallInSubAgent reset).
    if (!_runErrored && (rec._retry_used || rec._throttle_retries)) { delete rec._retry_used; delete rec._throttle_retries; rec.last_error = null; } // PR383-R3: drop the recovered error too
    // CRITICAL: do NOT release the pool slot up-front. The wake-during-
    // finish race can install a NEW runAgent loop for the same agent_id
    // in the window between runningChatIds being cleared by the agent
    // loop (030-agent-loop.js:928) and this hook running (line 952).
    // In that case _subPool.running[aid] is true, owned by the new loop;
    // releasing it here would leak the slot (over-release decrements to
    // zero while the new loop is still running). Instead, gate every
    // exit branch on (a) deferred still present, (b) no replacement
    // loop already claimed, and release the slot only where appropriate.
    if (!_spawnDeferreds[rec.spawn_handle_id]) {
        // Already settled (report_to_parent done/error or stop). Release
        // our slot — a non-racy case because state is terminal.
        _releasePoolSlot(rec.agent_id);
        return;
    }
    if (_subPool.running[rec.agent_id] && (typeof runningChatIds !== 'undefined' && runningChatIds[chatId])) {
        // A replacement loop is actively running for this same sub. We
        // are the OLD loop's finish hook — stand down silently. Don't
        // touch the slot, don't synthesize a report.
        return;
    }
    // NOTE: Previously had a second guard here on `_subPool.running[aid]` alone
    // that bailed if the slot was claimed but runningChatIds was not yet set.
    // That guard was unreachable for a real race — drain claims the slot AND
    // schedules runAgent via Promise.resolve().then(), and microtasks cannot
    // run during this hook's synchronous execution. The only path that hit it
    // was the natural-finish path (slot still owned by us, the just-exited
    // loop), where it caused auto_report to never run and the parent's
    // spawn handle to hang forever. The line-1063 queue check below covers
    // the genuine wake-during-finish-pre-drain case.

    // sleep_self path: the sub explicitly paused itself. Don't synthesize
    // a `done` over a sleeping sub — the parent is expected to either
    // wake it (new instructions) or stop it. Without this guard the
    // parent's spawn handle resolves with a misleading auto-`done` even
    // though the sub never produced a terminal report.
    // SA-STOP-CANCEL (BUGFIX): a user-initiated stop_sub_agent already set
    // rec.state='stopped' / rec._stoppedByUser and settled the spawn handle as
    // 'cancelled'. The !_spawnDeferreds guard above covers the common case, but
    // if a prior wake re-armed the spawn deferred (re-await), it no longer
    // fires — so without this branch the auto_report path below would
    // synthesize a 'done' report and overwrite the 'cancelled' settlement.
    // Never auto-report over a sub that was stopped by the user or is terminal.
    if (rec.state === 'stopped' || rec.state === 'errored' || rec._stoppedByUser) {
        _subAgentsPersist(rec);
        _releasePoolSlot(rec.agent_id);
        // BUG1-NIT: narrow re-arm race — if a prior stop already resolved the
        // previous spawn deferred, then a wake re-armed a NEW deferred which is
        // STILL present here, returning now would leave it unsettled and a parent
        // await would hang. Settle it as 'cancelled' (mirrors the user-stop
        // settlement) before standing down.
        if (_spawnDeferreds[rec.spawn_handle_id]) {
            _resolveSpawnHandle(rec.agent_id, { status: 'cancelled', summary: rec.last_report && rec.last_report.summary, from: rec.agent_id });
        }
        _notifyListeners();
        return;
    }

    // PR-PAUSE (R1): the run ended because the USER paused the parent chat and
    // pauseDescendantsOfChat propagated it here — that is not a natural finish.
    // Without this guard the auto_report tail below would synthesize a bogus
    // 'done' and settle the parent's spawn handle while the sub still has work
    // left. Stand down quietly; resumeDescendantsOfChat re-queues the sub.
    // finishCtx.paused (app/030-agent-loop.js, sampled right at the while-gate
    // exit) tells a paused-exit apart from a natural finish that merely
    // coincided with the parent's pause.
    var _ppEntry = _pausedByParentChat[chatId];
    if (_ppEntry) {
        var _pausedExit = !!(finishCtx && finishCtx.paused);
        if (_ppEntry.resumePending) {
            // B3: the parent already resumed while this (old) loop was still
            // unwinding. Clear the relation; if this really was the pause-exit,
            // re-enter the sub through the pool now. Otherwise the resume
            // landed before the pause gate, the old loop carried on and this
            // is its natural finish — fall through to the normal tail.
            delete _pausedByParentChat[chatId];
            delete rec.paused_by_parent_chat;
            if (_pausedExit) {
                rec.last_activity_at = Date.now();
                _subAgentsPersist(rec);
                _releasePoolSlot(rec.agent_id);
                if (rec.state === 'running' && _subPool.queue.indexOf(rec.agent_id) === -1) {
                    _subPool.queue.push(rec.agent_id);
                }
                _drainPool();
                _notifyListeners();
                return;
            }
        } else if (_pausedExit || !finishCtx) {
            rec.last_activity_at = Date.now();
            _subAgentsPersist(rec);
            _releasePoolSlot(rec.agent_id);
            _notifyListeners();
            return;
        } else {
            // Natural finish (completed/errored) that coincided with the
            // parent's pause: the sub has no work left, so let it report
            // normally instead of holding the parent's handle until resume.
            delete _pausedByParentChat[chatId];
            delete rec.paused_by_parent_chat;
        }
    }

    if (rec.state === 'sleeping') {
        _subAgentsPersist(rec);
        _releasePoolSlot(rec.agent_id);
        _notifyListeners();
        return;
    }

    // Wake-during-finish (queued, not yet claimed): a parent/sibling called
    // wake_sub_agent while the old loop was wrapping up, the wake re-
    // queued the sub with state='running', and _drainPool hasn't picked
    // it up yet (could be a microtask away). Stand down and re-drain so
    // the new loop actually fires.
    if (rec.state === 'running' && _subPool.queue.indexOf(rec.agent_id) >= 0) {
        _subAgentsPersist(rec);
        _releasePoolSlot(rec.agent_id);
        _drainPool();
        _notifyListeners();
        return;
    }

    // DIRECT-PAUSE: the USER paused this sub-agent itself (not its parent
    // chat — that is _pausedByParentChat above). The run is unfinished: free
    // the slot, keep the handle pending and tell the parent once. Must precede
    // the trailing-user check below, which would clear the pause and re-queue.
    // Parking also sets pausedChats, so the persisted user flag is required.
    // Neither flag set any more = Resume landed while this old loop was still
    // ending. No start was posted for a live chat, so re-queue it here.
    var _directPaused = !!(chats[chatId] && chats[chatId].pausedByUser === true);
    var _directResumed = !_directPaused && !(typeof pausedChats !== 'undefined' && pausedChats[chatId]);
    if (finishCtx && finishCtx.paused && !_runErrored && rec.state === 'running'
            && (_directPaused || _directResumed)) {
        rec.last_activity_at = Date.now();
        _subAgentsPersist(rec);
        _releasePoolSlot(rec.agent_id);
        if (_directResumed) {
            if (_subPool.queue.indexOf(rec.agent_id) === -1) _subPool.queue.push(rec.agent_id);
            _drainPool();
        } else _notifySubLifecycle(rec, 'paused by the user — not finished; it continues, and its report arrives, when the user presses Resume');
        _notifyListeners();
        return;
    }

    // BUG FIX (message-drop race): an agent_message arriving while the
    // loop was on its final no-tool-call turn would push a user message
    // (or stash pendingInjection) AFTER the loop had already decided to
    // exit. Without this guard the auto_report below would synthesize a
    // `done` from the stale last assistant turn and the parent’s message
    // would never be consumed. Detect both cases (unconsumed trailing
    // user message OR a non-empty pendingInjection) and re-queue the
    // sub instead of settling, so the pool starts a fresh turn that
    // actually reads the new input.
    // C2 (core-097 C): a SKELETON (re-evicted across the finish) reads as an
    // empty transcript, and a deferred op queued for this chat (e.g. an
    // agent_message row awaiting hydration) is not visible yet — both would
    // mis-settle the trailing-user / auto_report checks below. Hydrate +
    // drain the op queue, then re-enter ONCE (_c2Deferred latch). Never
    // taken while eviction is off (no skeletons, no queue).
    if (!(finishCtx && finishCtx._c2Deferred)
            && (_subIsSkeleton(chats[chatId]) || _subChatOpQueue[chatId])) {
        var _c2Fc = {};
        if (finishCtx) Object.keys(finishCtx).forEach(function(k) { _c2Fc[k] = finishCtx[k]; });
        _c2Fc._c2Deferred = true;
        _subWithChat(chatId, function() { onSubAgentRunFinished(chatId, _c2Fc); });
        return;
    }
    var _msgs = (chats[chatId] && chats[chatId].messages) || [];
    var _lastMsg = _msgs.length ? _msgs[_msgs.length - 1] : null;
    var _hasTrailingUser = !!(_lastMsg && _lastMsg.role === 'user');
    var _hasPendingInj = false;
    try {
        if (typeof pendingInjectionsByChatId !== 'undefined') {
            var _pi = pendingInjectionsByChatId[chatId];
            _hasPendingInj = !!(_pi && (_pi.text || (_pi.images && _pi.images.length)));
        }
    } catch (_) { /* ignore */ }
    if ((_hasTrailingUser || _hasPendingInj) && !_runErrored) {
        rec.state = 'running';
        if (typeof pausedChats !== 'undefined') delete pausedChats[rec.chat_id];
        rec.last_activity_at = Date.now();
        _subAgentsPersist(rec);
        _releasePoolSlot(rec.agent_id);
        if (_subPool.queue.indexOf(rec.agent_id) === -1) _subPool.queue.push(rec.agent_id);
        _drainPool();
        _notifyListeners();
        return;
    }

    // RES-6 (auto-retry): a TRANSIENT crash (network/fetch/timeout) gets ONE
    // automatic retry before the sub is declared errored — the partial
    // assistant turn was already popped by the loop's catch, so re-queueing
    // simply replays the failed turn with the same context. The _retry_used
    // latch caps it at one retry per crash; it resets on the next successful
    // turn (onToolCallInSubAgent / clean finish / report_to_parent). The
    // retry is logged visibly in the sub's transcript via an injected user
    // row, which also guarantees the resumed run starts on a user turn.
    if (_runErrored && _runErrTransient && !rec._retry_used) {
        // REG391-3: body extracted to _queueTransientRetry (shared with
        // _markErrored's pool-crash path). Behavior here is unchanged.
        _queueTransientRetry(rec, _runErrorMsg);
        return;
    }

    // Hard stop: a sub that answered the mandatory context-limit row in plain
    // text would otherwise be reported below as 'done'. No-op unless it was told
    // to stop (app/030-agent-loop.js).
    if (!_runErrored && typeof maybeSubSaturationHardStop === 'function'
            && maybeSubSaturationHardStop(chats[chatId], chatId, true) === 'reported') return;

    if (rec.auto_report) {
        // Pull the last assistant text as a fallback summary.
        var fallback = '';
        var msgs = chats[chatId].messages || [];
        for (var i = msgs.length - 1; i >= 0; i--) {
            if (msgs[i].role === 'assistant' && msgs[i].content) {
                fallback = (typeof msgs[i].content === 'string')
                    ? msgs[i].content
                    : JSON.stringify(msgs[i].content);
                break;
            }
        }
        fallback = _subCapUtf8(fallback, rec.summary_cap_bytes || _subSummaryCapBytes(), '\n…[truncated]'); // F5: real bytes; 1b: legacy rec → default cap
        // Synthesize error vs done based on the agent-loop's finish reason.
        // Without this, a crashed sub still reports back as success.
        var _synthStatus = _runErrored ? 'error' : 'done';
        var _synthSummary = fallback
            || (_runErrored
                ? ('(sub-agent crashed without an explicit report_to_parent call' + (_runErrorMsg ? ': ' + _runErrorMsg : '') + ')')
                : '(sub-agent finished without an explicit report_to_parent call)');
        // RES-6: the synthesized crash report carries the STRUCTURED error
        // (message + transient flag + retry hint), not just the last status
        // message — the parent can decide to wake_sub_agent programmatically.
        var _synthErrInfo = _runErrored ? {
            message: _runErrorMsg || 'sub-agent run errored',
            transient: _runErrTransient,
            retried: !!rec._retry_used,
            retryable: true,
            hint: 'resurrectable via wake_sub_agent (full prior context preserved)'
        } : undefined;
        rec.last_report = {
            status: _synthStatus,
            summary: _synthSummary,
            error: _synthErrInfo,
            from: rec.agent_id,
            from_name: rec.name,
            at: Date.now(),
            _synthesized: true
        };
        rec.report_collected = false; // P2/P1d: fresh, not yet collected
        if (_runErrored) {
            _cascadeStopDescendants(rec, 'parent sub-agent crashed: ' + rec.name);
            rec.state = 'errored';
            rec.settled_at = rec.settled_at || Date.now();
            // RES-6: diagnostics for agent_status (resurrectable, last_error…).
            rec.crash_cause = 'run_error';
            rec.last_error = { message: _synthErrInfo.message, at: Date.now(), transient: _runErrTransient, retried: !!rec._retry_used };
        }
        _subAgentsPersist(rec);
        _releasePoolSlot(rec.agent_id);
        var _arHadAwaiters = _spawnHandleHasAwaiters(rec); // P2: pre-settle sample
        _resolveSpawnHandle(rec.agent_id, {
            status: _synthStatus,
            summary: rec.last_report.summary,
            from: rec.agent_id,
            _synthesized: true,
            error: _runErrored ? (_runErrorMsg || 'sub-agent run errored') : undefined,
            error_info: _synthErrInfo
        });
        // RES-6: proactive parent notice on terminal crash (after the failed
        // retry, if it was transient) — a crash is never parent-initiated.
        if (_runErrored) {
            _notifySubLifecycle(rec, 'errored — ' + (_runErrorMsg || 'run crashed')
                + (_runErrTransient ? ' (transient' + (rec._retry_used ? '; auto-retry budget exhausted' : '') + ')' : '')
                + ' — resurrectable via wake_sub_agent');
        }
        // P2: auto-reports wake too — a fire-and-forget parent would otherwise
        // never act on the synthesized report until the user's next message.
        // The crash arm already delivered its notice via _notifySubLifecycle.
        _wakeParentOnReport(rec, rec.last_report, { hadAwaiters: _arHadAwaiters, noticeDelivered: _runErrored });
    } else {
        // auto_report:false means the caller opted into manual settlement.
        // The sub finished without calling report_to_parent — the parent's
        // await_handle would hang forever. Settle with an explicit `error`
        // so the parent unblocks with a clear diagnostic instead.
        var errMsg = 'sub-agent finished without calling report_to_parent (auto_report disabled).';
        rec.last_report = rec.last_report || {
            status: 'error',
            summary: errMsg,
            from: rec.agent_id,
            from_name: rec.name,
            at: Date.now(),
            _no_report: true
        };
        // F4: settle as terminal `errored` so the tombstone sweep can GC this
        // record + its background chat row. Without setting state here, the
        // trailing _parkSubAgent() downgrades the run to `sleeping`, which the
        // GC never collects → permanent record + chat-row leak. settled_at is
        // required for the tombstone TTL check to ever fire.
        // SA-CASCADE-GAP: this terminal-errored branch must also cascade-stop any
        // descendants the sub spawned, mirroring _stopSubAgentImpl's cascade —
        // otherwise a no-report crash orphans the whole sub-tree (leaked pool
        // slots + chat rows that never GC).
        _cascadeStopDescendants(rec, 'parent sub-agent errored: ' + rec.name);
        rec.state = 'errored';
        rec.settled_at = rec.settled_at || Date.now();
        // RES-6: diagnostics + structured error for the manual-settlement path.
        // PR383-R3: unconditional — the old || guards reused a stale recovered
        // last_error / old crash_cause for THIS new terminal event.
        rec.crash_cause = _runErrored ? 'run_error' : 'no_report';
        rec.last_error = { message: _runErrored ? (_runErrorMsg || 'sub-agent run errored') : errMsg, at: Date.now(), transient: _runErrTransient, retried: !!rec._retry_used };
        rec.report_collected = false; // P2/P1d: fresh, not yet collected
        _subAgentsPersist(rec);
        _releasePoolSlot(rec.agent_id);
        var _nrHadAwaiters = _spawnHandleHasAwaiters(rec); // P2: pre-settle sample
        _resolveSpawnHandle(rec.agent_id, {
            status: 'error',
            error: 'no_report',
            summary: errMsg,
            from: rec.agent_id,
            error_info: { message: rec.last_error.message, transient: rec.last_error.transient, retried: rec.last_error.retried, retryable: true }
        });
        // RES-6: proactive parent notice — never parent-initiated.
        _notifySubLifecycle(rec, 'errored — ' + rec.last_error.message + ' (auto_report disabled, no report produced) — resurrectable via wake_sub_agent');
        // P2: error report — wake an idle parent (notice already delivered above).
        _wakeParentOnReport(rec, rec.last_report, { hadAwaiters: _nrHadAwaiters, noticeDelivered: true });
    }
    // AUTOLINK-PR: a PR pushed by the sub is real even when the run ended
    // without report_to_parent — the auto_report synthesis above (done AND
    // errored: a PR pushed before a crash still exists) and the no_report
    // branch both land here. Queue BEFORE _finalizeSubAgentCard so
    // _repaintParent's saveChatsToStorage persists the autoLinkQueue.
    _queuePrLinksToParent(rec, (rec.last_report && rec.last_report.summary) || '');
    // Finalize the live parent card if it's still showing a non-terminal status
    // (auto-report, crash, and no-report terminal paths don't push their own
    // row) so its spinner stops and the terminal status/summary is shown.
    _finalizeSubAgentCard(rec, rec.last_report);
    _parkSubAgent(rec);
    _notifyListeners();
}

// ---------- Exported API ----------

// Generic chat notice (background tool results — tools/020 _sfNotifyCompletion).
// Same delivery as _wakeParentOnReport: live run -> queued injection flushed
// at the next safe point (+ durable pending wake); idle top-level chat ->
// notice row + new run (respects user pause); idle sub-agent -> inbox
// (drained on its next wake; never auto-wakes a sleeping/reported sub).
function notifyChatOfBackgroundResult(chatId, text, sourceId) {
    chatId = _subLineageHead(chatId) || chatId; // a continued chat's result belongs to the new chat
    try {
        if (!chatId || typeof chats === 'undefined' || !chats[chatId] || chats[chatId]._deleted) return false;
        var chat = chats[chatId];
        var notice = _withWakeFinalReminder(String(text == null ? '' : text), chatId);
        var live = !!(typeof runningChatIds !== 'undefined' && runningChatIds[chatId]);
        var subRec = (chat.isSubAgent && chat.subAgentId) ? (_subAgents[chat.subAgentId] || null) : null;
        if (!live && subRec) live = !!_subPool.running[subRec.agent_id];
        if (!live && typeof isHandoffHold === 'function' && isHandoffHold(chat)) live = true; // HANDOFF-HOLD
        if (live) {
            if (typeof pendingInjectionsByChatId === 'undefined') return false;
            _queueNoticeInjection(chatId, notice, []);
            persistPendingWake(chatId, notice, null, null);
            return true;
        }
        if (subRec) {
            subRec.inbox = subRec.inbox || [];
            subRec.inbox.push({ kind: 'message', from: 'system', content: notice, at: Date.now(), source: sourceId || null });
            _subAgentsPersist(subRec);
            return true;
        }
        var paused = false;
        try {
            if (typeof isChatPaused === 'function' && isChatPaused(chatId)) paused = true;
            if (typeof pausedChats !== 'undefined' && pausedChats[chatId] === true) paused = true;
            if (typeof pausedChatIds !== 'undefined' && pausedChatIds[chatId] === true) paused = true;
        } catch (_) {}
        if (!paused) _cancelAgentMessageWake(chatId);
        var deliver = function(_ncAttempt) {
            var c = chats[chatId];
            if (!c) return;
            // C2 (core-097 C): _pushPendingWakeRows refuses a SKELETON (hydrate
            // miss, or re-evicted across the gap). Re-hydrate ONCE and retry;
            // if it is still a skeleton keep the notice durable (heartbeat
            // drain delivers it) and do NOT start a run on a skeleton.
            if (_subIsSkeleton(c)) {
                if (!_ncAttempt) { _subHydrateChat(chatId).then(function() { deliver(1); }); return; }
                persistPendingWake(chatId, notice, null, null);
                return;
            }
            // Sanctioned push + persist (write-site ratchet).
            _pushPendingWakeRows(c, [notice]);
            persistPendingWake(chatId, notice, null, null);
            if (paused || typeof runAgent !== 'function') return;
            Promise.resolve().then(function() { return runAgent(chatId); }).catch(function(err) {
                console.warn('[sub-agents] notifyChat run failed for', chatId, err);
            });
        };
        if (chat._payloadsEvicted && typeof ensureChatPayloads === 'function') ensureChatPayloads(chatId).then(function() { deliver(0); }, function() { deliver(0); });
        else deliver(0);
        return !paused;
    } catch (e) {
        console.warn('[sub-agents] notifyChatOfBackgroundResult failed for', chatId, e);
        return false;
    }
}

var SubAgents = {
    // Background tool-result notice (tools/020 slow-fetch handles)
    notifyChat: notifyChatOfBackgroundResult,
    // Tool implementations (called from tools/020-tool-execution.js dispatch arms)
    spawn:   spawnSubAgent,
    report:  reportToParent,
    sleep:   sleepSelf,
    wake:    wakeSubAgent,
    stop:    stopSubAgent,
    message: agentMessage,
    status:  agentStatus,
    // Orchestrator §3: the standard worker-report template ({task, findings,
    // evidence[], confidence, open_questions[]}), for parents that want to
    // pass it as an explicit output_schema.
    REPORT_SCHEMA: SUBAGENT_REPORT_SCHEMA,
    // SW tool-routing hook — persists a sub's update_action_state snapshot
    // (see recordSubActionState above; the page-side tool can't write it).
    recordActionState: recordSubActionState,
    // Agent-loop hooks
    onToolCallInSubAgent: onToolCallInSubAgent,
    // Orchestrator §5: per-sub LLM usage rollup (called from the loop's
    // metrics-capture block after every LLM call in a sub-agent chat).
    recordLLMUsage: recordSubLLMUsage,
    // agent_status live-output pointer — the sub's most recent assistant
    // chat message (called by the loop after each finalized assistant
    // message in a sub-agent chat; see recordSubAssistantMessage).
    recordAssistantMessage: recordSubAssistantMessage,
    onSubAgentRunFinished: onSubAgentRunFinished,
    claimSlotForDirectRun: claimSlotForDirectRun,
    releaseSlot: _releasePoolSlot,
    // PR-PAUSE (R1/R4): parent-pause propagation, called by the SW
    // toggle-pause handler (worker/130-port-bridge.js).
    pauseDescendantsOfChat: pauseDescendantsOfChat,
    stopDescendantsOfChat: stopDescendantsOfChat,
    // Chat lineage ("Continue in a new chat"): eager migration of a chat's
    // workers/handles/pending wakes to its continuation (see reparentChat).
    reparentChat: reparentChat,
    lazyReparent: _subLazyReparent,
    resumeDescendantsOfChat: resumeDescendantsOfChat,
    stuckSignal: _subStuckSignal,
    drainPendingWakesForChat: _drainPendingWakesForChat,
    // RES-6: unsolicited-event hooks — called by the SW port bridge when the
    // user sends a message into a sub's chat (worker/130-port-bridge.js) and
    // by the SW approval stub around a sub's permission prompts
    // (worker/120-tool-routing.js). Both push lifecycle notices to the parent.
    onUserMessageToSubChat: onUserMessageToSubChat,
    onSubApprovalEvent: onSubApprovalEvent,
    // UI hooks
    addListener:    addSubAgentListener,
    removeListener: removeSubAgentListener,
    // Boot
    loadAll: loadAllSubAgents,
    // True once loadAll drained IDB — the SW port bridge gates the hello
    // subAgentRecords snapshot on this so an unhydrated SW (MV3 restart,
    // hello racing the async boot load) never full-replace-wipes the
    // page's correctly IDB-loaded mirror.
    isLoaded: function() { return _subAgentsLoaded; },
    // P1d: await/poll dispatch arms stamp report delivery (see
    // markReportCollected).
    markCollected: markReportCollected,
    // Page-mirror sync — install a full snapshot from the authoritative
    // SW registry. Called by the page-side port bridge on `hello` and on
    // every `subagent-snapshot` envelope.
    applySnapshot: applySubAgentSnapshot,
    // B1: pool-queue membership (local queue, then the page's mirror).
    isQueued: isSubAgentQueued,
    // SAGF-1: page→SW focus tracking. The page posts a `focus-chat` envelope
    // whenever the user selects/opens a chat; the SW port bridge calls this so
    // the GC paths (_idleSweepTick / loadAllSubAgents) can skip a transcript
    // the user is actively viewing (SW currentChatId is always null).
    setFocusedChat: function(id, portKey) {
        _focusSignalReceived = true; // SWM2-T2: a live panel has now reported its focus (set or clear)
        // RES-6: cheap user-interaction tracking — focusing a sub's chat means
        // the user opened/viewed its transcript. Stamp only; no notification
        // (viewing is passive, not interference).
        try {
            if (id && typeof chats !== 'undefined' && chats[id] && chats[id].isSubAgent && chats[id].subAgentId) {
                var _focRec = _subAgents[chats[id].subAgentId];
                if (_focRec) {
                    _focRec.user_interactions = _focRec.user_interactions || {};
                    _focRec.user_interactions.opened_by_user_at = Date.now();
                    _subAgentsPersist(_focRec);
                }
            }
        } catch (_) { /* ignore */ }
        // SWM2-F2: portKey-aware. With a portKey, focus is tracked per panel (so a
        // 2nd panel can't clobber the 1st's focus); a null/empty chatId clears just
        // that port's entry. Without a portKey, fall back to the single default
        // scalar — identical to the pre-F2 behavior, so single-panel is unchanged.
        if (portKey != null && portKey !== '') {
            if (id) _focusedChatByPort[portKey] = id;
            else delete _focusedChatByPort[portKey];
        } else {
            _focusedChatId = id || null;
        }
    },
    // SWM2-F2: drop a disconnected panel's focus entry (called by the SW port
    // bridge's _unregisterPanel) so a closed panel doesn't pin a transcript forever.
    clearFocusedChatForPort: function(portKey) {
        if (portKey != null && portKey !== '') delete _focusedChatByPort[portKey];
        // SWM2-T2 fix: the bare _focusSignalReceived latch stays true forever, so once
        // the LAST focus entry is cleared (only panel disconnected) _isFocusEstablished()
        // would still report "focus known" via the latch — letting GC reclaim the
        // transcript the user is viewing during the reconnect gap. Re-arm the
        // "defer GC when focus unknown" guard by resetting the latch when BOTH the
        // default scalar AND the per-port map are empty; the reconnecting panel
        // re-posts focus-chat and re-sets the latch.
        if (!_focusedChatId) {
            var _anyPortFocus = false;
            for (var _pk3 in _focusedChatByPort) { if (_focusedChatByPort[_pk3]) { _anyPortFocus = true; break; } }
            if (!_anyPortFocus) _focusSignalReceived = false;
        }
    },
    // Read-only access for UI components
    getById: function(agentId) { return _subAgents[agentId] || null; },
    // ZR-1: chat→record lookup that works even when the chats row is gone
    // (used by the SW resume scan to gate sub-chat checkpoints; the previous
    // route via chats[chatId].subAgentId fails exactly in the corruption
    // case the gate must handle). Linear scan — registry is small.
    getByChatId: function(chatId) {
        if (!chatId) return null;
        for (var aid in _subAgents) {
            if (_subAgents[aid].chat_id === chatId) return _subAgents[aid];
        }
        return null;
    },
    // ZR-1: full terminal settlement (record + spawn handle + pool slot +
    // parent notice) for a sub the resume scan cannot restart (its chat row
    // vanished from the chats store). Thin alias — _markErrored already does
    // everything atomically.
    markOrphaned: function(agentId, msg) { _markErrored(agentId, msg || 'sub-agent orphaned: chat transcript missing at resume'); },
    // Live-activity setter (SW-authoritative; wired in worker/105-subagent-
    // broadcast.js). In-memory + broadcast only — see noteSubActivity.
    noteSubActivity: noteSubActivity,
    listAll: function() {
        var out = []; for (var aid in _subAgents) out.push(_subAgents[aid]); return out;
    },
    poolSnapshot: function() {
        return {
            running: Object.keys(_subPool.running).length,
            queued:  _subPool.queue.length,
            // B1: WHICH subs wait for a slot (state 'running', no loop yet) —
            // mirrored page-side by applySubAgentSnapshot for isQueued().
            queue_ids: _subPool.queue.slice(),
            size:    SUBAGENT_POOL_SIZE,
            // Orchestrator §5: per-connection-group pool limits.
            global_max: SUBAGENT_POOL_GLOBAL_MAX,
            groups:  _poolGroupsSnapshot(),
            // Adaptive per-group {running, limit, paused_until?, pause_reason?, last_signal?}.
            group_limits: _poolGroupLimitsSnapshot()
        };
    },
    // Adaptive pool: streaming-layer signal sink + manual resume of a paused group.
    reportLLMOutcome:  poolReportLLMOutcome,
    resumePoolGroup:   poolResumeGroup,
    // Pool-deadlock prevention hooks (Phase 5). Called by the await_handle
    // dispatch arm when a sub awaits one of its own descendants' spawn handles.
    parkForAwait:      parkForAwait,
    unparkAfterAwait:  unparkAfterAwait,
    // Tree-walk helpers exposed for UI / tools that need to render hierarchy
    // or enforce ACL outside this module.
    ancestorChain:     _ancestorChain,
    children:          _children,
    descendants:       _descendants,
    // Constants the system prompt module reads
    PREAMBLE: SUB_AGENT_PREAMBLE
};

// Expose for SW context (worker bundle runs as a module/script).
if (typeof self !== 'undefined') { self.SubAgents = SubAgents; }
