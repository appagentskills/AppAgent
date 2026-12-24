// =============================================
// ACTIONS SYSTEM — Engine
// =============================================
// Actions are one-click buttons that trigger agent workflows in background
// chats. The PM clicks a button, sees live progress, and interacts via popups.
//
// Data model:
//   skills[skillId].actions = [ { name, icon, show: ['home','header',...] } ]
//   activeActions[actionId] = {
//     actionId, skillId, skillName, actionName, originalIcon, originalLabel,
//     chatId, sourceChatId,
//     state, icon, label, tasks, startedAt, updatedAt,
//     needsInputPromptId, needsApprovalMessageId
//   }

var activeActions = {};                // actionId -> live state (in-memory + IDB)
var actionStateListeners = [];         // functions to notify on state change
var ACTION_STATES = ['idle', 'running', 'waiting', 'stuck', 'needs_input', 'needs_permission', 'done', 'error', 'stopped', 'finished', 'pr_opened', 'pr_merged', 'finished_with_caveat'];
// Terminal progress states — every state that means "this run is over".
// finished / pr_opened / finished_with_caveat are SUCCESS variants of done
// (set by the agent via update_action_state, typically from the chat-progress
// after-response hook); error is the failure terminal. Treated like done
// everywhere logic branches on terminal-ness (auto-dismiss, output display,
// done-bucketing).
// pr_merged is an INTERNAL terminal display state (set by markChatPrMerged when
// a pushed PR is detected as merged — never settable via the tool). 'waiting'
// (agent idle until sub-agents report) is deliberately NOT terminal.
var TERMINAL_PROGRESS_STATES = ['done', 'error', 'finished', 'pr_opened', 'pr_merged', 'finished_with_caveat'];
function isTerminalProgressState(state) {
    return TERMINAL_PROGRESS_STATES.indexOf(state) >= 0;
}
// H19b: ONE task-list normalizer shared by executeUpdateActionState (action
// button / sub-agent mirror) and collectAllActionUpdates (sidebar card, title
// pill, popover, jobs rows — which read RAW tool args). Drops null / non-object
// entries (a `tasks:[null]` arg used to throw on `t.status` and blank the whole
// right sidebar), caps the list at 20, coerces label to a <=80-char string and
// status to the documented enum (off-list -> 'pending', so the
// .status-<x> CSS selector always matches). Non-array -> null ("no tasks").
var VALID_PROGRESS_TASK_STATUSES = ['pending', 'running', 'done', 'error'];
function normalizeProgressTasks(tasks) {
    if (!Array.isArray(tasks)) return null;
    return tasks.slice(0, 20)
        .filter(function(task) { return task && typeof task === 'object' && !Array.isArray(task); })
        .map(function(task) {
            var status = VALID_PROGRESS_TASK_STATUSES.indexOf(task.status) >= 0 ? task.status : 'pending';
            return { label: String(task.label == null ? '' : task.label).substring(0, 80), status: status };
        });
}
// H19a: did a role:'tool' result row report failure? Results are stored as
// JSON.stringify(result) strings (app/030-agent-loop.js recordToolResult), so a
// rejected update_action_state (terminal state while subs run, invalid state,
// action not found, stopped action) carries {"success":false,...}. Robust:
// non-JSON / non-object content (legacy plain-text results) counts as
// executed; multimodal arrays are checked via their first text part.
function progressToolResultFailed(content) {
    var v = content;
    if (Array.isArray(v)) {
        var txt = null;
        for (var i = 0; i < v.length; i++) {
            if (v[i] && typeof v[i].text === 'string') { txt = v[i].text; break; }
        }
        v = txt;
    }
    if (typeof v === 'string') {
        var s = v.trim();
        if (s.charAt(0) !== '{') return false;
        try { v = JSON.parse(s); } catch (e) { return false; }
    }
    return !!(v && typeof v === 'object' && v.success === false);
}
// ONE shared mapping of progress state -> {icon, label, cls} used by every
// surface that renders a progress state (sidebar timeline badge, chat-progress
// popover, header title pill in ui/170-chat-management.js, jobs rows / expand
// cards). Files are concatenated into one global-scope bundle, so this plain
// function declaration is callable cross-file (guarded by typeof at call sites
// that live in earlier tiers).
function progressStateMeta(state) {
    switch (state) {
        case 'running': return { icon: UI_ICONS.spinner, label: t('Running'), cls: 'state-running' };
        // Non-terminal sibling of running: the agent ended its turn and is idle
        // until dispatched sub-agents report back. Still "in progress".
        case 'waiting': return { icon: UI_ICONS.hourglass || UI_ICONS.clock, label: t('Waiting for sub-agents'), cls: 'state-waiting' };
        case 'stuck': return { icon: UI_ICONS.alert, label: t('Needs attention'), cls: 'state-stuck' };
        // User-paused chat (Pause button) — halted mid-run until the user resumes.
        case 'paused': return { icon: UI_ICONS.pause, label: t('Paused'), cls: 'state-paused' };
        case 'done': return { icon: UI_ICONS.check, label: t('Done'), cls: 'state-done' };
        case 'error': return { icon: UI_ICONS.close, label: t('Failed'), cls: 'state-error' };
        case 'finished': return { icon: UI_ICONS.check, label: t('Finished'), cls: 'state-finished' };
        case 'pr_opened': return { icon: UI_ICONS.rocket, label: t('PR opened'), cls: 'state-pr_opened' };
        case 'pr_merged': return { icon: UI_ICONS.gitMerge || UI_ICONS.git, label: t('PR merged'), cls: 'state-pr_merged' };
        case 'finished_with_caveat': return { icon: UI_ICONS.alert, label: t('Finished with caveat'), cls: 'state-finished_with_caveat' };
        // User-stopped run (stopAction sets state='stopped', icon='stop', label
        // 'Stopped'). Without this arm the default returned an ANIMATED SPINNER
        // plus the raw lowercase state for a run that is over — and disagreed
        // with getStateBadgeIcon('stopped') below, which returns UI_ICONS.stop.
        case 'stopped': return { icon: UI_ICONS.stop, label: t('Stopped'), cls: 'state-stopped' };
        // Not started / dismissed back to idle. getStateBadgeIcon returns ''
        // (deliberately no badge) for idle — mirror that instead of a spinner.
        case 'idle': return { icon: '', label: t('Idle'), cls: 'state-idle' };
        // Live waiting states — the chat is blocked on the USER (pending
        // prompt_user form / tool call parked on the approval modal).
        case 'needs_input': return { icon: UI_ICONS.question || UI_ICONS.bell, label: t('Waiting for input'), cls: 'state-needs_input' };
        case 'needs_permission': return { icon: UI_ICONS.lock || UI_ICONS.shield, label: t('Awaiting approval'), cls: 'state-needs_permission' };
        default: return { icon: UI_ICONS.spinner, label: state || t('Running'), cls: 'state-' + (state || 'running') };
    }
}
// Icons the agent is allowed to set via update_action_state (matches the tool def enum).
// Used to coerce unknown values down to 'spinner' instead of silently rendering an off-list icon.
var ALLOWED_ACTION_ICONS = ['search','shield','eye','play','check','close','spinner','lock','pause','stop','bell','code','database','stats','zap','alert','list','clipboard','rocket','bug'];

// ---------- ID helpers ----------

function getActionId(skillId, actionName) {
    return 'action_' + skillId + '__' + (actionName || '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

// Escape a value for safe embedding inside a JS string literal in an inline
// onclick="..." attribute. escapeHtml is wrong here because it converts ' to
// &#39; — which the HTML parser decodes back to ' and then breaks the JS string.
// We escape backslashes + quotes + html-special chars using JS escape sequences,
// so the result is safe in BOTH the HTML attribute parser and the JS parser.
function escapeJsString(s) {
    return String(s == null ? '' : s)
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/"/g, '\\x22')
        .replace(/</g, '\\x3c')
        .replace(/>/g, '\\x3e')
        .replace(/&/g, '\\x26')
        .replace(/\r?\n/g, '\\n');
}

// ---------- Persistence (IndexedDB) ----------

async function persistActionState(actionId) {
    try {
        var a = activeActions[actionId];
        if (!a) return;
        var database = await openDatabase();
        var tx = database.transaction([actionStateStoreName], 'readwrite');
        tx.objectStore(actionStateStoreName).put(a);
        broadcastActionChange('update', actionId, a.chatId);
    } catch (e) { /* non-fatal */ }
}

async function deleteActionStateFromDB(actionId) {
    try {
        var database = await openDatabase();
        var tx = database.transaction([actionStateStoreName], 'readwrite');
        tx.objectStore(actionStateStoreName).delete(actionId);
        broadcastActionChange('delete', actionId, null);
    } catch (e) { /* non-fatal */ }
}

async function loadAllActionStates() {
    try {
        var database = await openDatabase();
        var tx = database.transaction([actionStateStoreName], 'readonly');
        var store = tx.objectStore(actionStateStoreName);
        var req = store.getAll();
        var toResume = [];
        await new Promise(function(resolve) {
            req.onsuccess = function() {
                var list = req.result || [];
                list.forEach(function(a) {
                    // Stale setTimeout handle from a previous session — the timer is gone but
                    // the number was persisted. Clear so future logic doesn't think a timer is armed.
                    a._dismissTimer = null;
                    // Keep state, icon, label, tasks as-is. Mark as interrupted so the button
                    // shows a paused appearance and clicking offers "resume".
                    if (a.state === 'running' || a.state === 'waiting') {
                        a.reloadInterrupted = true;
                        // Don't auto-resume on page reload. The original streaming agent
                        // loop is dead, and silently re-kicking it leaves the UI showing a
                        // Pause button while no real progress happens. Instead, show the
                        // Continue button (in chat view) and the Resume affordance on the
                        // action button so the user explicitly resumes.
                        if (a._isPaused && a.chatId) {
                            // Mirror the explicit-pause flag through the FLUX-P1 lane
                            // facade so any BroadcastChannel-driven resume bails until
                            // the user clicks Resume (no-op when the boot fold already
                            // rehydrated pausedByUser into the derived cache).
                            setChatPausedPersistent(a.chatId, true);
                        }
                    }
                    activeActions[a.actionId] = a;
                });
                resolve();
            };
            req.onerror = function() { resolve(); };
        });
        // No auto-resume on page reload. The previous agent loop died with the page,
        // so silently re-kicking runAgent here was unreliable — it produced a stuck
        // "Pause" button while no real progress happened. The user resumes explicitly
        // via the Continue button (in chat view) or Resume on the action button.
        // The unused `toResume` array is kept above for clarity, but is intentionally
        // not iterated here.
        void toResume;
    } catch (e) { /* non-fatal */ }
}

// ---------- Multi-tab coordination ----------
// Two tabs hosting the extension each keep their own in-memory activeActions map.
// We bridge them with a BroadcastChannel for visual state sync. (There is no
// boot-time auto-resume — see loadAllActionStates above. The agent loop is
// per-tab and re-kicked explicitly by resumeAction when the user clicks Resume.)

var _actionsBC = null;
try { _actionsBC = new BroadcastChannel('appagent-actions'); } catch (e) {}

function broadcastActionChange(type, actionId, chatId) {
    if (!_actionsBC) return;
    try { _actionsBC.postMessage({ type: type, actionId: actionId, chatId: chatId || null }); } catch (e) {}
}

// Re-sync the chat-page Pause/Continue/Retry controls when a chat's pause state
// flipped outside of `togglePause`/`continueAgent` — e.g. via the action popover
// (pauseAction/resumeAction/stopAction/dismissAction) or via BroadcastChannel
// from another tab. Only touches UI when the affected chat is the one the user
// is currently viewing; otherwise the next navigation into that chat will sync
// it via selectChat / openChatFromHistory / popstate.
// CHAT-CONTROLS SSOT: routed through syncChatControlsUI (app/020), the one
// writer of the three buttons' visibility + the Pause/Resume label. The derive
// reads the page's pausedChats, which mirrors the action's _isPaused wherever it
// is set or cleared: pauseAction/resumeAction, the cross-tab pauseChat/resumeChat
// arms and the boot re-seed in loadAllActionStates all write it through the
// FLUX-P1 facade setChatPausedPersistent, whose page lane (dispatchChatMeta,
// app/045) applies the derived pausedChats cache synchronously. So a paused
// action chat paints Resume here AND on every later re-derive (selectChat /
// hello / runFinished), and the click (togglePause reads the same map) resumes.
// stopAction/dismissAction halt with pausedChats=true. A stopped action's paused chat
// derives no control (app/020 _isStoppedActionChat); dismiss's halt paints Resume until its 5 s clear.
// Page-only file (not in WORKER_SHARED_FILES); the typeof guards cover harnesses
// that load 120 without 020. Fallback: the label-only syncPauseButtonUI.
function _syncChatPagePauseUIForChat(chatId) {
    if (!chatId || typeof currentChatId === 'undefined' || chatId !== currentChatId) return;
    if (typeof syncChatControlsUI === 'function') syncChatControlsUI(chatId);
    else if (typeof syncPauseButtonUI === 'function') syncPauseButtonUI(chatId);
}

async function _reloadActionFromDB(actionId) {
    try {
        var database = await openDatabase();
        var tx = database.transaction([actionStateStoreName], 'readonly');
        var req = tx.objectStore(actionStateStoreName).get(actionId);
        await new Promise(function(resolve) {
            req.onsuccess = function() {
                if (req.result) activeActions[actionId] = req.result;
                else delete activeActions[actionId];
                resolve();
            };
            req.onerror = function() { resolve(); };
        });
        notifyActionStateChanged(actionId);
        // CHAT-CONTROLS SSOT: a cross-tab stop's pauseChat arm derived from the stale record;
        // re-derive against the reloaded one (no-op unless that chat is displayed).
        var _ra = activeActions[actionId];
        if (_ra && _ra.chatId) _syncChatPagePauseUIForChat(_ra.chatId);
    } catch (e) {}
}

if (_actionsBC) {
    _actionsBC.onmessage = function(ev) {
        var msg = ev.data || {};
        if (!msg.actionId && msg.type !== 'pauseChat' && msg.type !== 'resumeChat') return;
        switch (msg.type) {
            case 'update':
                // Another tab persisted a state change — re-hydrate just that record
                _reloadActionFromDB(msg.actionId);
                break;
            case 'delete':
                var existing = activeActions[msg.actionId];
                if (existing && existing.chatId) {
                    var deletedChatId = existing.chatId;
                    pausedChats[deletedChatId] = true;
                    _dismissHaltChats[deletedChatId] = true;
                    // Halt any in-flight loop on this chat — then drop the flag so
                    // pausedChats doesn't grow forever as actions are dismissed.
                    // CHAT-CONTROLS SSOT: re-derive once the transient halt clears, else the
                    // displayed chat keeps a stale Resume whose click would pause instead.
                    setTimeout(function() { delete _dismissHaltChats[deletedChatId]; delete pausedChats[deletedChatId]; _syncChatPagePauseUIForChat(deletedChatId); }, 5000);
                    // Mirror dismissAction's reveal so the orphaned background chat
                    // surfaces in this tab's chat list. Without this, the chat is
                    // hidden (isBackground && !_revealed) until the tab reloads.
                    if (chats[deletedChatId] && chats[deletedChatId].isBackground && !chats[deletedChatId]._revealed) {
                        chats[deletedChatId]._revealed = true;
                        if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
                    }
                    _syncChatPagePauseUIForChat(deletedChatId);
                }
                delete activeActions[msg.actionId];
                notifyActionStateChanged(msg.actionId);
                break;
            case 'pauseChat':
                // PM paused/stopped from another tab — halt any local agent loop on this chat
                if (msg.chatId) {
                    // FLUX-P1: user pause from another tab — through the lane facade
                    // (idempotent with the SW's 'chat-meta-changed' echo).
                    setChatPausedPersistent(msg.chatId, true);
                    delete _dismissHaltChats[msg.chatId]; // a real pause: resumable again
                    // B-A2 (cross-tab): unblock any approval the local loop is parked on,
                    // otherwise the cross-tab pause is silently a no-op for this chat.
                    if (typeof rejectPendingApprovalsForChat === 'function') {
                        rejectPendingApprovalsForChat(msg.chatId);
                    }
                    _syncChatPagePauseUIForChat(msg.chatId);
                }
                break;
            case 'resumeChat':
                if (msg.chatId) {
                    setChatPausedPersistent(msg.chatId, false); // FLUX-P1 lane facade
                    delete _dismissHaltChats[msg.chatId];
                    _syncChatPagePauseUIForChat(msg.chatId);
                }
                break;
        }
    };
}

// (Removed: claimAndResumeAction. Auto-resume on reload was disabled — see
// loadAllActionStates above and the comment around `void toResume`. Resume is
// now an explicit user action via the Resume button on the action popover,
// which calls resumeAction → runAgent.)

// ---------- State change notifications ----------

function onActionStateChange(fn) { actionStateListeners.push(fn); }
function notifyActionStateChanged(actionId) {
    actionStateListeners.forEach(function(fn) { try { fn(actionId); } catch (e) {} });
}

// ---------- Collect actions from active skills ----------

// Returns [{ skillId, skillName, action }] for everything visible on `placement`.
function collectActionsForPlacement(placement) {
    var out = [];
    if (typeof skills !== 'object' || !skills) return out;
    Object.keys(skills).forEach(function(skillId) {
        var skill = skills[skillId];
        if (!skill) return;
        // Active state is tracked in the activeSkills map, not on the skill object
        if (typeof activeSkills === 'object' && !activeSkills[skillId]) return;
        if (!Array.isArray(skill.actions)) return;
        skill.actions.forEach(function(a) {
            if (!a || !a.name) return;
            var showList = Array.isArray(a.show) ? a.show : [a.show];
            if (showList.indexOf(placement) >= 0) {
                out.push({ skillId: skillId, skillName: skill.name || skillId, action: a });
            }
        });
    });
    return out;
}

// ---------- update_action_state tool implementation ----------

async function executeUpdateActionState(args, options) {
    // Resolve the target chat. options.chatId (set by executeTool in the agent loop)
    // is authoritative per-invocation and is the only lookup that behaves correctly
    // under concurrent background actions. Fall back to activeStreamingChatId for
    // legacy callers, then currentChatId so foreground chats can also report progress.
    // Nested callers (sandbox / widget bridge / internal) never fall back to the
    // foreground/streaming chat — fail closed instead.
    var _uasNested = !!(options && (options.fromSandbox || options.fromWidget || options.parentToolCallId));
    var chatId = (options && options.chatId) ||
                 (_uasNested ? null : (activeStreamingChatId || currentChatId));
    if (!chatId && _uasNested) {
        return { success: false, code: 'CHAT_UNRESOLVED', error: 'update_action_state: the calling chat could not be identified (nested call without chatId); refusing to guess a chat.' };
    }
    var chat = chatId ? chats[chatId] : null;
    if (!chat) {
        return { success: false, error: 'No active chat to update.' };
    }

    // A new explicit update from the agent supersedes any INTERNAL display
    // override (e.g. 'pr_merged' set by markChatPrMerged on merge-detection) —
    // clear it so the freshly reported state wins again on derived surfaces.
    if (chat.progressStateOverride) {
        delete chat.progressStateOverride;
        try { if (typeof saveChatsToStorage === 'function') saveChatsToStorage(); } catch (e) {}
    }

    // Normalize args once — used for both the action button (background) and the
    // sidebar timeline (any chat). Timeline reads args directly from chat.tool_calls,
    // so we don't need to persist anything extra here for foreground chats.
    var rawState = args.state;
    var state = rawState || 'running';
    // Accept "success" / "failed" as aliases for done/error (friendlier for agents)
    if (state === 'success') state = 'done';
    if (state === 'failed') state = 'error';
    // Reject off-list states explicitly rather than silently coercing to 'running'.
    // Internal states (idle/paused/needs_input/needs_permission/stopped) are set by
    // user controls (pause button, prompt response, manual stop), not by the tool —
    // an agent passing one of those is a bug we want to surface, not hide.
    if (['running','waiting','stuck','done','error','finished','pr_opened','finished_with_caveat'].indexOf(state) < 0) {
        return { success: false, error: 'Invalid state: \'' + rawState + '\'. Must be one of: running, waiting, stuck, done, error, finished, pr_opened, finished_with_caveat (aliases: success, failed).' };
    }
    // Terminal SUCCESS states are rejected while this chat still has sub-agents
    // in flight. A sub is "in flight" when its registry record has
    // state === 'running' (spawned, pool-queued, or parked-for-await — anything
    // not yet settled). Subs that already settled — reported (state 'sleeping'),
    // 'stopped', or 'errored' — never block. `error` and the non-terminal states
    // stay unaffected so a failing parent can always report, and 'waiting' remains
    // the documented way to park while subs run. Reads the SubAgents registry
    // (on the page this is the read-only broadcast mirror of the SW's
    // authoritative state — the same data agent_status reads). Fail-OPEN when
    // the registry is unavailable: a progress card must never be lost to a
    // guard-infrastructure hiccup.
    if (['done', 'finished', 'pr_opened', 'finished_with_caveat'].indexOf(state) >= 0
        && typeof SubAgents !== 'undefined' && typeof SubAgents.listAll === 'function') {
        var _runningSubs = [];
        // Lineage: subs of a chat this one continues still count (they are
        // reparented by the migration, but a not-yet-migrated record must
        // not slip past the gate).
        var _gateLin = (typeof lineageAncestorSet === 'function') ? lineageAncestorSet(chatId) : null;
        try {
            _runningSubs = SubAgents.listAll().filter(function(r) {
                return r && (r.parent_chat_id === chatId || !!(_gateLin && _gateLin[r.parent_chat_id])) && r.state === 'running';
            });
        } catch (e) { _runningSubs = []; }
        if (_runningSubs.length) {
            var _subNames = _runningSubs.map(function(r) { return r.name || r.agent_id; }).join(', ');
            return {
                success: false,
                error: 'Cannot set terminal state \'' + state + '\': ' + _runningSubs.length
                    + ' sub-agent(s) still running (' + _subNames + '). Use state \'waiting\' (or \'running\'), or stop the sub-agents first.'
            };
        }
    }
    // #16: remember that this chat HAS a progress card. The agent loop's
    // progress nudge (app/030-agent-loop.js) consults chat._progressCardAt so
    // a card created earlier in the SAME turn (before an injected user-role
    // notice, or from inside js_eval) is never nudged for again; the loop
    // clears the stamp when a NEW user turn starts. On the page this chat is
    // a read-only mirror, so the stamp is ALSO carried on the result
    // (_progress_card_persist) for the SW tool-routing layer to apply to the
    // authoritative chat. Stamped ONLY on a successful card update — every
    // early error return below (invalid state, running subs, action not
    // found) leaves the chat unstamped so a rejected call never counts as
    // "has a card".
    var _pcAt = Date.now();
    var icon = args.icon || 'spinner';
    // Coerce off-list icons to spinner so the agent can't sneak in icons outside the tool def enum.
    if (ALLOWED_ACTION_ICONS.indexOf(icon) < 0) icon = 'spinner';
    var label = (args.label || '').substring(0, 60);
    // Normalize the task list ONCE — shared by the Action-button branch and the
    // sub-agent mirroring below. Cap the length so a runaway agent can't
    // overflow the popover / tooltip / parent card. Validate each status
    // against the documented enum and fall back to 'pending' for anything
    // off-list — otherwise the CSS selector (.task-row.status-…) silently
    // fails to match and the row renders unstyled.
    // Shared with collectAllActionUpdates (H19b) — see normalizeProgressTasks.
    var normTasks = normalizeProgressTasks(args.tasks);

    // Background chat hooked up to an Action button: drive the live button state.
    // Foreground chats just contribute to the sidebar timeline via their tool_calls.
    if (chat.isBackground && chat.actionId) {
        var actionId = chat.actionId;
        var a = activeActions[actionId];
        if (!a) {
            return { success: false, error: 'Active action not found for this chat.' };
        }
        // M4: the user pressed Stop (stopAction sets state='stopped'). An
        // in-flight update_action_state that lands after the stop must NOT
        // revive the spinner — reject non-terminal updates without mutating
        // the action (a terminal done/error report is still accepted so a run
        // that finishes its last call can record its outcome). The rejection
        // returns before the _progressCardAt stamp, and collectAllActionUpdates
        // skips {success:false} results, so the sidebar is not revived either.
        // Only while the chat is STILL paused: resumeAction / togglePause clear
        // the pause but leave state='stopped', so without the pause check a
        // resumed run could never update its card again. isChatPaused exists in
        // both realms (core/030-config.js page, worker/020-page-stubs.js SW);
        // if it is somehow absent, stay conservative and keep rejecting.
        var _stillPaused = (typeof isChatPaused === 'function') ? isChatPaused(a.chatId) : true;
        if (a.state === 'stopped' && !isTerminalProgressState(state) && _stillPaused) {
            return { success: false, error: 'Action was stopped by the user' };
        }
        var prevState = a.state;
        a.state = state;
        a.icon = icon;
        a.label = label;
        if (normTasks) a.tasks = normTasks;
        // Accept null as an explicit "clear the output" signal. Without this, an agent
        // sending output:null to clear the result panel would silently leave the previous
        // output sitting there (typeof null === 'object').
        if (typeof args.output === 'string') a.output = args.output.substring(0, 4000);
        else if (args.output === null) a.output = '';
        // auto_dismiss_ms is REMEMBERED on the action so it survives across update calls.
        // Agents commonly set it on an early `running` update and only later transition to `done`.
        if (typeof args.auto_dismiss_ms === 'number') {
            // Clamp to [500ms, 60s]: anything <=0 disables auto-dismiss, anything between
            // 1 and 499 ms would make the button blink done and vanish before it renders.
            a.autoDismissMs = args.auto_dismiss_ms > 0
                ? Math.min(Math.max(args.auto_dismiss_ms, 500), 60000)
                : 0;
        }
        // Cancel any in-flight dismiss timer when:
        //   (a) the action has moved back out of done/error (agent decided to keep working
        //       after a premature `done`) — otherwise the button would silently disappear mid-run; or
        //   (b) the action transitioned between two different terminal states (e.g. done -> error
        //       after a late verification step failed). Without this, the timer would fire on the
        //       original `done` deadline and hide the error before the user notices.
        var nowTerminal = isTerminalProgressState(state);
        var prevTerminal = isTerminalProgressState(prevState);
        if (a._dismissTimer && (!nowTerminal || (prevTerminal && state !== prevState))) {
            clearTimeout(a._dismissTimer);
            a._dismissTimer = null;
        }
        // Arm the dismiss timer whenever we're in a terminal state with a remembered delay,
        // regardless of whether auto_dismiss_ms was supplied on THIS specific call.
        if (isTerminalProgressState(state) && a.autoDismissMs > 0 && !a._dismissTimer) {
            a._dismissTimer = setTimeout(function() { dismissAction(actionId); }, a.autoDismissMs);
        }
        a.updatedAt = Date.now();
        await persistActionState(actionId);
        notifyActionStateChanged(actionId);
        chat._progressCardAt = _pcAt;
        return { success: true, _progress_card_persist: _pcAt };
    }

    // Foreground chat: nothing to mutate in activeActions — the timeline renderer
    // (renderActionUpdatesSection) reads update_action_state calls straight from
    // chat.tool_calls. Trigger a sidebar refresh and a title-bar update so the
    // new state shows up everywhere (inline pill next to chat title is always visible).
    // The sidebar refresh goes through the event bus per architecture-events.md;
    // the page subscriber calls renderVersionSidebar.
    // Sub-agent chat: build the normalized snapshot BEFORE the emit below and
    // optimistically apply it to the page's SubAgents mirror record. The
    // authoritative commit happens later, in the SW (worker/120-tool-routing.js
    // reads the _sub_action_state marker off this tool's RESULT and calls
    // SubAgents.recordActionState) — but the actionStateChanged emit below
    // synchronously repaints the version sidebar / workers strip, and without
    // this write that repaint reads the PRE-update mirror: the mirrored worker
    // progress card lagged one update_action_state behind, self-correcting only
    // on the next render. The SW's subagent-snapshot broadcast overwrites the
    // mirror with the identical committed record moments later (idempotent).
    var _subSnap = null;
    if (chat.isSubAgent) {
        _subSnap = {
            state: state,
            icon: icon,
            label: label,
            tasks: normTasks,
            output: (typeof args.output === 'string') ? args.output.substring(0, 4000) : null,
            clearOutput: args.output === null,
            at: Date.now()
        };
        try {
            var _mirrorRec = (chat.subAgentId && typeof SubAgents !== 'undefined' && SubAgents.getById)
                ? SubAgents.getById(chat.subAgentId) : null;
            if (_mirrorRec) {
                var _prevAS = _mirrorRec.action_state || {};
                // Same merge semantics as recordSubActionState (097): tasks only
                // replace when provided; output sets on string, clears on
                // clearOutput, otherwise keeps the previous value.
                _mirrorRec.action_state = {
                    state: _subSnap.state,
                    icon: _subSnap.icon,
                    label: _subSnap.label,
                    tasks: Array.isArray(_subSnap.tasks) ? _subSnap.tasks : (_prevAS.tasks || null),
                    output: (typeof _subSnap.output === 'string') ? _subSnap.output
                          : (_subSnap.clearOutput ? null : (_prevAS.output != null ? _prevAS.output : null)),
                    at: _subSnap.at
                };
                _mirrorRec.last_activity_at = _subSnap.at;
            }
        } catch (e) { /* best-effort — the SW broadcast corrects the mirror */ }
    }
    AgentEvents.emit('actionStateChanged', {
        // Same chat the card was written to (resolved above, no nested fallback).
        chatId: chatId,
        actionId: null,
        status: args && args.state || null
    });
    // Pass the in-flight tool_call_id so the pill renderer counts THIS update
    // as completed even though its role:'tool' result row hasn't been pushed
    // yet (the agent loop pushes that row only after this function returns).
    var _inFlightToolCallId = options && options.toolCallId;
    if (typeof updateChatTitleHeader === 'function') {
        try { updateChatTitleHeader(_inFlightToolCallId); } catch (e) {}
    }
    // Keep the chat-progress popover (opened via the title state pill) in sync
    // when the agent posts a new update_action_state call. Without this, the
    // popover would freeze on the snapshot it had at click-time.
    try { _refreshOpenChatProgressPopover(_inFlightToolCallId); } catch (e) {}
    // Sub-agent chat: mirror this progress card onto the parent chat's live
    // sub_report card + the registry record. This tool executes on the PAGE
    // (non-headless), where the chats / SubAgents globals are read-only
    // mirrors of the SW's authoritative state — so attach the normalized
    // snapshot to the RESULT and let the SW tool-routing layer
    // (worker/120-tool-routing.js) persist it via SubAgents.recordActionState.
    // That repaints the parent transcript (tasks checklist on the sub_report
    // card) and exposes the card to the parent agent via agent_status.
    // `tasks: null` means "not provided, keep previous"; output uses an
    // explicit clearOutput marker for the output:null "clear" signal so the
    // merge in recordSubActionState can tell clear apart from absent.
    chat._progressCardAt = _pcAt;
    var _uasResult = { success: true, _progress_card_persist: _pcAt };
    if (_subSnap) {
        _uasResult._sub_action_state = _subSnap;
    }
    return _uasResult;
}

// show_action_button tool — embed an action button inline in the current chat
function executeShowActionButton(args, messageIndex, options) {
    args = args || {};
    var skillId = args.skill;
    var actionName = args.action;
    if (!skillId || !actionName) return { success: false, error: 'Both skill and action are required.' };
    var skill = skills[skillId];
    if (!skill) return { success: false, error: 'Skill not found: ' + skillId };
    var action = (skill.actions || []).filter(function(a){ return a.name === actionName; })[0];
    if (!action) return { success: false, error: 'Action not found on skill: ' + actionName };
    // Nested callers never fall back to the foreground/streaming chat.
    var _sabNested = !!(options && (options.fromSandbox || options.fromWidget || options.parentToolCallId));
    var chatId = (options && options.chatId) || (_sabNested ? null : (activeStreamingChatId || currentChatId));
    if (!chatId && _sabNested) {
        return { success: false, code: 'CHAT_UNRESOLVED', error: 'show_action_button: the calling chat could not be identified (nested call without chatId); refusing to guess a chat.' };
    }
    var chat = chats[chatId];
    if (!chat) return { success: false, error: 'No active chat' };
    // Push a special message that renders as an inline action button
    var actionBtnMsg = {
        role: 'action_button',
        skillId: skillId,
        actionName: actionName,
        label: args.label || actionName,
        context: args.context || '',
        createdAt: Date.now()
    };
    chat.messages.push(actionBtnMsg);
    saveChatsToStorage();
    if (currentChatId === chatId && currentView === 'chat') {
        renderMessages();
        scrollToBottomIfAllowed();
    }
    // Mirror to SW so the next agent-event snapshot doesn't wipe the button
    // message from chat.messages. tool-routing.js splices it before the
    // tool_result slot for this toolCallId.
    return { success: true, _message_persist: actionBtnMsg };
}

// ---------- Lifecycle: start / stop / finish / dismiss ----------

// Start a fresh action run. Called when PM clicks an idle button.
// `extraContext` (optional): extra text the agent should see — used by show_action_button
// to pass context from the source chat to the background action chat.
async function startAction(skillId, actionName, extraContext) {
    var skill = skills[skillId];
    if (!skill) return;
    var action = (skill.actions || []).filter(function(a){ return a.name === actionName; })[0];
    if (!action) return;

    var actionId = getActionId(skillId, actionName);
    // If there's already a live run, just surface it — don't start a second.
    var existing = activeActions[actionId];
    if (existing && (existing.state === 'running' || existing.state === 'waiting' || existing.state === 'stuck' || existing.state === 'needs_input' || existing.state === 'needs_permission')) {
        notifyActionStateChanged(actionId);
        return;
    }
    // If there's a completed-but-not-dismissed action, clear it first so the new run can start
    if (existing) {
        await dismissAction(actionId);
    }

    // Create the background chat
    var sourceChatId = currentChatId;
    var bgChatId = 'chat_' + Date.now() + '_' + Math.random().toString(36).substring(2, 8);
    chats[bgChatId] = {
        id: bgChatId,
        title: (skill.name || skillId) + ' — ' + actionName,
        messages: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
        isBackground: true,
        sourceChatId: sourceChatId || null,
        actionId: actionId,
        skillId: skillId,
        actionName: actionName
    };

    // Record the active action
    activeActions[actionId] = {
        actionId: actionId,
        skillId: skillId,
        skillName: skill.name || skillId,
        actionName: actionName,
        originalIcon: action.icon || 'play',
        originalLabel: actionName,
        chatId: bgChatId,
        sourceChatId: sourceChatId || null,
        state: 'running',
        icon: 'spinner',
        label: N_('Starting…'),
        tasks: [],
        startedAt: Date.now(),
        updatedAt: Date.now()
    };
    await persistActionState(actionId);

    // Inject a synthetic user message so the agent knows what to run
    var userMsg = 'Run action: **' + actionName + '**\n\n' +
        'This is a background Action from the skill "' + (skill.name || skillId) + '". ' +
        'Look up the "Action Lifecycle: ' + actionName + '" section in the skill body and execute it. ' +
        'The PM never sees this chat — they only see the action button. Please call `update_action_state` frequently (running/stuck/done/error) with a `tasks` todo list and a final `output` summary so they can track progress and see the result.';
    if (extraContext && typeof extraContext === 'string') {
        userMsg += '\n\n**Context from the caller:**\n' + extraContext;
    }
    chats[bgChatId].messages.push({ role: 'user', content: userMsg });
    // #6b: await the IDB copy so a SW boot scan / page reload never sees an
    // action whose chat is missing its seed user message.
    try { await saveChatsToStorage(); } catch (e) {}

    notifyActionStateChanged(actionId);

    // Start the agent loop on the background chat. #6b action watchdog: the
    // page runAgent NEVER rejects (no-port deadline resolves silently without
    // ever posting run-agent), so both settle paths run the never-started
    // check — if the chat still has only its seed user row and no run is
    // live/pending, the action is flipped to an honest error instead of
    // staying 'running' forever or being finalized as a false 'Complete'.
    var _runP;
    try { _runP = runAgent(bgChatId); } catch (e) { _runP = Promise.reject(e); }
    Promise.resolve(_runP).then(function() {
        return _watchdogCheckNeverStarted(actionId);
    }, function(e) {
        return _watchdogCheckNeverStarted(actionId, e);
    }).catch(function() {});
}

// Pause / resume an action's background chat without dropping its state.
async function pauseAction(actionId) {
    var a = activeActions[actionId];
    if (!a) return;
    // FLUX-P1: user pause of an action chat — through the lane facade. Persists
    // pausedByUser, so a PM-paused action now stays paused across an SW restart
    // (the old live-map-only write silently unpaused on the next boot fold).
    setChatPausedPersistent(a.chatId, true);
    delete _dismissHaltChats[a.chatId]; // a real pause supersedes the dismiss halt
    // B9: the agent loop now runs in the service worker, which reads its OWN
    // pausedChats copy — setting only the page copy never halts it. Mirror the
    // pause + interrupt into the SW (as togglePause does) so Pause actually stops
    // the background loop instead of letting it stream to completion.
    // PR-PAUSE (B2): propagate=true — the PM paused this action, so its live
    // sub-agent subtree stands down too (SW: SubAgents.pauseDescendantsOfChat).
    // stopAction / dismissAction below deliberately do NOT propagate.
    if (typeof pushPauseToggleToOffscreen === 'function') pushPauseToggleToOffscreen(a.chatId, true, undefined, undefined, true);
    if (typeof pushInterruptToOffscreen === 'function') pushInterruptToOffscreen(a.chatId, false);
    a._isPaused = true;
    a.updatedAt = Date.now();
    await persistActionState(actionId);
    broadcastActionChange('pauseChat', actionId, a.chatId);
    // B-C1: re-hydrate other tabs so they see _isPaused/updatedAt.
    broadcastActionChange('update', actionId, a.chatId);
    // B-A2: unblock any approval the loop is parked on, otherwise pause is a no-op.
    if (typeof rejectPendingApprovalsForChat === 'function') {
        rejectPendingApprovalsForChat(a.chatId);
    }
    notifyActionStateChanged(actionId);
    // If the user is viewing this background chat, flip the chat-page Pause
    // button label to "Resume" — otherwise the label lags until the next
    // navigation into the chat re-syncs it.
    _syncChatPagePauseUIForChat(a.chatId);
}
async function resumeAction(actionId) {
    var a = activeActions[actionId];
    if (!a) return;
    setChatPausedPersistent(a.chatId, false); // FLUX-P1 lane facade
    delete _dismissHaltChats[a.chatId];
    a._isPaused = false;
    a.reloadInterrupted = false;
    a.updatedAt = Date.now();
    await persistActionState(actionId);
    broadcastActionChange('resumeChat', actionId, a.chatId);
    // B-C1: re-hydrate other tabs.
    broadcastActionChange('update', actionId, a.chatId);
    notifyActionStateChanged(actionId);
    // SWM14-F2: clear the SW-side pause copy too, mirroring togglePause
    // (020-api-messages.js:200-202). resumeAction only cleared the page's
    // pausedChats; the SW keeps its own copy (set on pause via
    // pushPauseToggleToOffscreen). Because the page runAgent early-returns while
    // runningChatIds is set, a still-running SW loop would never get un-paused —
    // its `while (!isChatPaused)` gate stays tripped. Push the cleared flag BEFORE
    // the runAgent re-kick so the loop resumes whether or not it re-enters here.
    // PR-PAUSE (B2): propagate=true — re-queue the subs pauseAction parked
    // (SW: SubAgents.resumeDescendantsOfChat) before the parent re-kicks.
    if (typeof pushPauseToggleToOffscreen === 'function') pushPauseToggleToOffscreen(a.chatId, false, undefined, undefined, true);
    // SWM-T5: bump the interrupt generation too, so a stale interrupt(false) retry
    // chain armed during a port-down window can't survive resume and abort the run.
    if (typeof _supersedeInterruptToggle === 'function') _supersedeInterruptToggle(a.chatId);
    // Re-kick the agent loop if it's not already running in THIS tab. Other
    // tabs were unpaused via the broadcast above; if any of them was already
    // running the loop, it just resumes there. Tabs that weren't running rely
    // on the user clicking Resume in their own tab to re-kick locally.
    if (!runningChatIds[a.chatId]) runAgent(a.chatId);
    // CHAT-CONTROLS SSOT: re-derive AFTER the kick. The runAgent shim marks
    // runningChatIds synchronously, so an idle paused chat goes Resume -> Pause
    // here instead of showing no control until the SW's runStarted lands.
    _syncChatPagePauseUIForChat(a.chatId);
}

// Stop a running action (PM clicks Stop). The streaming turn in flight finishes,
// then the loop halts at its next pause check.
async function stopAction(actionId) {
    var a = activeActions[actionId];
    if (!a) return;
    // Cancel any in-flight auto-dismiss timer — the user explicitly stopped this
    // action and expects the button to remain visible until they dismiss it.
    if (a._dismissTimer) { clearTimeout(a._dismissTimer); a._dismissTimer = null; }
    // Soft-stop: signal the loop to pause on next check (locally + in any other
    // tab) — FLUX-P1 lane facade. Net state matches the pre-lane behavior: the
    // B9 SW toggle push below already persisted pausedByUser for Stop; now both
    // realms converge through the one lane writer instead of two direct pokes.
    setChatPausedPersistent(a.chatId, true);
    // B9: mirror the stop into the service-worker loop (which reads the SW's own
    // pausedChats). Without this the PM sees "Stopped" while the SW keeps streaming
    // and executing tools (ServiceNow writes, sub-agent spawns) to completion — the
    // "loop halts at its next pause check" comment above was false post-SW-move.
    if (typeof pushPauseToggleToOffscreen === 'function') pushPauseToggleToOffscreen(a.chatId, true);
    if (typeof pushInterruptToOffscreen === 'function') pushInterruptToOffscreen(a.chatId, false);
    a.state = 'stopped';
    a.icon = 'stop';
    a.label = N_('Stopped');
    a._isPaused = false;
    a.updatedAt = Date.now();
    // CHAT-CONTROLS SSOT: re-derive before the persist await, so no Resume lingers.
    _syncChatPagePauseUIForChat(a.chatId);
    await persistActionState(actionId);
    broadcastActionChange('pauseChat', actionId, a.chatId);
    // B-C1: also broadcast `update` so other tabs re-hydrate the action's state
    // from IDB. Without this, the receiver only sets pausedChats[chatId]=true but
    // its local activeActions[id].state stays painted as 'running'.
    broadcastActionChange('update', actionId, a.chatId);
    // B-A2: unblock any approval the loop is parked on.
    if (typeof rejectPendingApprovalsForChat === 'function') {
        rejectPendingApprovalsForChat(a.chatId);
    }
    notifyActionStateChanged(actionId);
    _syncChatPagePauseUIForChat(a.chatId);
}

// Dismiss an action (reset to idle). Also halts any still-running loop so a
// blocked/stuck agent doesn't linger in memory waiting on a promise nobody
// will resolve.
// Chats under the transient 5s dismiss/delete halt: the derive (020 _isStoppedActionChat)
// shows no control, else an idle chat paints a Resume whose click starts a spurious turn.
var _dismissHaltChats = {};
async function dismissAction(actionId) {
    var a = activeActions[actionId];
    // B-C2: capture chatId before the local delete so we can broadcast it.
    // Previously this function never broadcast at all — the receiver's `case 'delete'`
    // arm was reachable only via a sender that didn't exist. Other tabs now drop
    // their stale activeActions entry and halt their local loop.
    var bcChatId = a && a.chatId ? a.chatId : null;
    if (a) {
        if (a._dismissTimer) { clearTimeout(a._dismissTimer); a._dismissTimer = null; }
        // Signal the agent loop to halt at its next pause check, then drop the flag
        // so pausedChats doesn't accumulate one stale entry per dismissed action.
        if (a.chatId) {
            var dchat = a.chatId;
            pausedChats[dchat] = true;
            _dismissHaltChats[dchat] = true;
            // B9: also halt the SW-side loop (its own pausedChats copy) + abort any
            // in-flight stream/tool, else a dismissed action's background loop keeps
            // running in the service worker after the button is gone.
            if (typeof pushPauseToggleToOffscreen === 'function') pushPauseToggleToOffscreen(dchat, true);
            if (typeof pushInterruptToOffscreen === 'function') pushInterruptToOffscreen(dchat, false);
            // SWM-F5: capture the pause-toggle generation we just issued (pushPauseToggleToOffscreen
            // bumps _pauseToggleGen[chatId] synchronously on a fresh call). The 5s deferred clear
            // below must NO-OP if a NEWER pause/resume toggle for this chatId is issued in the
            // meantime — otherwise, when the chatId is reused and legitimately RE-PAUSED during
            // that window, our stale deferred resume would clobber it (resume a chat the user just
            // paused). Reuses the same latest-wins generation mechanism as the toggle retry chains.
            var _dismissPauseGen = (typeof _pauseToggleGen !== 'undefined' && _pauseToggleGen) ? _pauseToggleGen[dchat] : undefined;
            setTimeout(function() {
                delete _dismissHaltChats[dchat];
                // Superseded by a newer pause/resume toggle for this chatId — leave its state alone.
                if (typeof _pauseToggleGen !== 'undefined' && _pauseToggleGen && _pauseToggleGen[dchat] !== _dismissPauseGen) { _syncChatPagePauseUIForChat(dchat); return; }
                delete pausedChats[dchat];
                // SWM14-F3: also clear the SW-side pause copy. The push above set
                // pausedChats[dchat]=true in the SW too; the page-only delete here
                // never reaches the SW, so without this the SW keeps a stale pause
                // flag for this chatId forever and a later reuse of the same chatId
                // would start up paused.
                if (typeof pushPauseToggleToOffscreen === 'function') pushPauseToggleToOffscreen(dchat, false);
                // CHAT-CONTROLS SSOT: re-derive the displayed chat now the transient halt
                // is gone, else its Resume stays painted and the click (togglePause reads
                // pausedChats) would pause instead of resume.
                _syncChatPagePauseUIForChat(dchat);
            }, 5000);
            _syncChatPagePauseUIForChat(dchat);
            // Reveal the chat in the sidebar before dismissing the action.
            // Otherwise the chat becomes orphaned: the action is gone (so it's no
            // longer in the jobs dropdown) and isBackground && !_revealed hides it
            // from the chat list, leaving no UI path to reach the transcript.
            // This matters most for auto-dismiss (autoDismissMs) where the PM may
            // never have clicked the action button.
            if (chats[dchat] && chats[dchat].isBackground && !chats[dchat]._revealed) {
                chats[dchat]._revealed = true;
                if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
            }
        }
    }
    delete activeActions[actionId];
    await deleteActionStateFromDB(actionId);
    // B-C2: broadcast deletion so other tabs converge.
    broadcastActionChange('delete', actionId, bcChatId);
    notifyActionStateChanged(actionId);
}

// pauseAction stamps a persisted action._isPaused next to the chat's pause flag, but
// sending a message or the chat view's Resume clears only the chat's. Drop the stale
// copy, or the action never finalizes and the next reload re-pauses the chat from it.
function _clearStaleActionPause(chatId) {
    if (!chatId || typeof isChatPaused !== 'function' || isChatPaused(chatId)) return;
    Object.keys(activeActions).forEach(function(id) {
        var a = activeActions[id];
        if (!a || a.chatId !== chatId || !a._isPaused) return;
        a._isPaused = false;
        Promise.resolve(persistActionState(id)).catch(function() {});
    });
}

// Called by agent-loop when the background chat finishes its turn normally.
async function finishActionIfDone(chatId) {
    var chat = chats[chatId];
    if (!chat || !chat.isBackground || !chat.actionId) return;
    var a = activeActions[chat.actionId];
    if (!a) return;
    if (typeof _clearStaleActionPause === 'function') _clearStaleActionPause(chatId); // backstop: runStarted normally did this
    // M2: "Continue in a new chat" — the summary run ending here must not
    // finalize the action that is about to move to the new chat (ui/170
    // copyLineagePageState). summarizeAndStartNewChat re-calls this once the
    // request settles, when no continuation took the action.
    if (typeof pendingSummaryRequest !== 'undefined' && pendingSummaryRequest && pendingSummaryRequest.chatId === chatId) return;
    // Only auto-finalize if the agent didn't explicitly set done/error AND the
    // action isn't paused. SWM14-F1: pausing a running background Action exits the
    // SW loop via finish-cleanup → runFinished{paused}; the page runFinished
    // handler (036-agent-event-handlers-page.js:252) and agent-loop.js:1015 both
    // call finishActionIfDone unconditionally, which would otherwise flip the
    // just-paused action to 'Complete' and destroy resumability. Guard INSIDE
    // finishActionIfDone so every caller (page handler + loop) is covered.
    if (a.state === 'running' && !a._isPaused && !(typeof isChatPaused === 'function' && isChatPaused(a.chatId))) {
        // #6b: a run that ended with the chat still at its seed user row never
        // actually started — report that honestly instead of a false 'Complete'.
        if (chat && !Array.isArray(chat.messages)) {
            // Cold-chat eviction: a skeleton has no messages array; read the
            // stored row instead of treating it as empty. Re-check after await.
            var _nsCold = await _chatNeverStartedAsync(chat);
            if (a.state !== 'running' || a._isPaused) return;
            if (_nsCold) { return _watchdogCheckNeverStarted(chat.actionId); }
        } else if (_chatNeverStarted(chat)) { return _watchdogCheckNeverStarted(chat.actionId); }
        a.state = 'done';
        a.icon = 'check';
        if (!a.label || a.label === 'Starting…') a.label = N_('Complete');
        a.updatedAt = Date.now();
        // Auto-finalize marker: copyLineagePageState reopens an action that
        // was only auto-completed (no later update) when it moves to a head.
        a._autoFinalizedAt = a.updatedAt;
        await persistActionState(chat.actionId);
        notifyActionStateChanged(chat.actionId);
    }
}

// ---------- #6b action watchdog ----------
// A background Action chat that still holds exactly its seed user message and
// no assistant row never got picked up by the agent runtime.
function _chatNeverStarted(chat) {
    var ms = (chat && Array.isArray(chat.messages)) ? chat.messages : [];
    var users = 0, assistants = 0;
    ms.forEach(function(m) {
        if (!m) return;
        if (m.role === 'user') users++;
        else if (m.role === 'assistant') assistants++;
    });
    return users === 1 && assistants === 0;
}
// Cold-chat eviction twin of _chatNeverStarted: a skeleton (messages evicted)
// is answered from the stored row (read-only, never hydrates into chats[]).
// Hydrated chats get the exact sync result. Fails closed (false) on a miss.
async function _chatNeverStartedAsync(chat) {
    if (!chat || Array.isArray(chat.messages)) return _chatNeverStarted(chat);
    var n = (typeof chatMessageCount === 'function') ? chatMessageCount(chat) : (chat._msgCount || 0);
    if (n < 1) return false;
    if (typeof loadChatRowFromDB !== 'function') return false;
    var row = null;
    try { row = await loadChatRowFromDB(chat.id); } catch (e) { row = null; }
    var live = (typeof chats !== 'undefined' && chats) ? chats[chat.id] : null;
    if (live && Array.isArray(live.messages)) return _chatNeverStarted(live);
    if (!row || !Array.isArray(row.messages)) return false;
    return _chatNeverStarted(row);
}
// Flip a still-'running', never-started action to an honest error. No-op when
// the action already left 'running', is paused, the chat progressed, or a run
// is live (runningChatIds) / pending (_pendingRunAgents) for its chat.
async function _watchdogCheckNeverStarted(actionId, err) {
    var a = activeActions[actionId];
    if (!a || a.state !== 'running' || a._isPaused) return false;
    var chat = (typeof chats !== 'undefined' && chats) ? chats[a.chatId] : null;
    if (!chat) return false;
    if (!Array.isArray(chat.messages)) {
        // Cold-chat eviction: skeleton -> stored-row check, then re-check state.
        if (!(await _chatNeverStartedAsync(chat))) return false;
        a = activeActions[actionId];
        if (!a || a.state !== 'running' || a._isPaused) return false;
        chat = chats[a.chatId] || chat;
    } else if (!_chatNeverStarted(chat)) return false;
    if (typeof runningChatIds !== 'undefined' && runningChatIds && runningChatIds[a.chatId]) return false;
    if (typeof _pendingRunAgents !== 'undefined' && _pendingRunAgents && _pendingRunAgents[a.chatId]) return false;
    a.state = 'error';
    a.icon = 'alert';
    a.reloadInterrupted = false;
    if (err) {
        // runAgent itself rejected — the runtime really never picked the chat up.
        a.label = N_('Action never started');
        a.output = 'The agent runtime never picked up this action: ' + String((err && err.message) || err).slice(0, 2000);
    } else {
        // R4 SF2: no error in hand. The chat has 1 user / 0 assistant rows, but the
        // loop also pops the streaming assistant row on API error, Stop and throttle
        // retry (030-agent-loop.js) — so this is NOT necessarily "SW unavailable".
        // Word it neutrally and surface the run's API error when the page stamped one.
        var _apiErr = chat._lastApiError && (chat._lastApiError.message || chat._lastApiError);
        a.label = N_('Action did not produce a response');
        a.output = 'The action chat has no assistant reply (the run ended before the first model response \u2014 API error, stop, or runtime restart).' +
            (_apiErr ? ' Last API error: ' + String(_apiErr).slice(0, 2000) : '') +
            ' Open the chat for details or click the action again to retry.';
    }
    a.updatedAt = Date.now();
    try { await persistActionState(actionId); } catch (e) {}
    notifyActionStateChanged(actionId);
    return true;
}
// One-shot boot scan (armed from core/120-init.js next to reconcileStaleApprovals,
// after the SW 'hello' repopulated runningChatIds). Interrupted-by-reload actions
// whose chat never started: flag P4_ACTION_WATCHDOG ON → re-kick runAgent once;
// OFF → honest error via _watchdogCheckNeverStarted. Requires the SW resume
// scan to have settled (_swResumeScanSettledSeen) so a checkpoint resume can
// never race a re-kick.
// B11 (sweep follow-up): the guard used to be a SINGLE +9 s re-arm, after
// which the sweep ran regardless — a cold boot whose resume gate chain
// (_swBootReady → _swResumeGate → Platform.ready → loadApiProviders) took
// longer than ~13 s still let a re-kick race the checkpoint resume (two loops
// on one chat) or flipped a soon-to-resume action to a false error. Now the
// sweep WAITS for the settle signal: it re-arms every
// NEVER_STARTED_SWEEP_REARM_MS while `_swResumeScanSettledSeen` is false (up
// to NEVER_STARTED_SWEEP_MAX_REARMS, ~54 s), and the page bridge fires
// _onResumeScanSettledForActions() the moment the SW reports the scan
// settled (hello payload / 'resume-scan-done', app/045) so the deferred sweep
// runs immediately instead of waiting out the timer. If the cap is exhausted
// with no settle (wedged / dead SW) the sweep still runs — a stuck spinner
// must not live forever — but with the re-kick DISABLED: without a settled
// scan runningChatIds is not authoritative, so only the honest-error branch
// (which re-checks live state per action) is safe.
var NEVER_STARTED_SWEEP_REARM_MS = 9000;
var NEVER_STARTED_SWEEP_MAX_REARMS = 6;
var _neverStartedSweepDone = false;
var _neverStartedSweepRearms = 0;
var _neverStartedSweepTimer = null;
function _neverStartedSweepClearTimer() {
    if (_neverStartedSweepTimer) { try { clearTimeout(_neverStartedSweepTimer); } catch (e) {} }
    _neverStartedSweepTimer = null;
}
function reconcileNeverStartedActions() {
    if (_neverStartedSweepDone) return;
    var settled = (typeof _swResumeScanSettledSeen === 'undefined') || !!_swResumeScanSettledSeen;
    if (!settled && _neverStartedSweepRearms < NEVER_STARTED_SWEEP_MAX_REARMS) {
        _neverStartedSweepRearms++;
        _neverStartedSweepClearTimer();
        try {
            _neverStartedSweepTimer = setTimeout(function() {
                _neverStartedSweepTimer = null;
                try { reconcileNeverStartedActions(); } catch (e) {}
            }, NEVER_STARTED_SWEEP_REARM_MS);
        } catch (e) {}
        return;
    }
    _neverStartedSweepDone = true;
    _neverStartedSweepClearTimer();
    if (!settled) console.warn('[actions] never-started sweep: SW resume scan never settled after ' + _neverStartedSweepRearms + ' re-arms — sweeping without re-kick');
    if (typeof activeActions === 'undefined' || !activeActions || typeof chats === 'undefined' || !chats) return;
    var rekick = settled && typeof getP4Flag === 'function' && getP4Flag('P4_ACTION_WATCHDOG');
    Object.keys(activeActions).forEach(function(id) {
        var a = activeActions[id];
        if (!a || a.state !== 'running' || !a.reloadInterrupted || a._isPaused) return;
        var chat = chats[a.chatId];
        if (!chat) return;
        if (!Array.isArray(chat.messages)) {
            // Cold-chat eviction: a cold action chat at boot is a skeleton.
            // Check the stored row, then re-check the action's live state.
            Promise.resolve(_chatNeverStartedAsync(chat)).then(function(ns) {
                if (!ns) return;
                var a2 = activeActions[id];
                if (!a2 || a2.state !== 'running' || !a2.reloadInterrupted || a2._isPaused) return;
                _neverStartedSweepOne(id, a2, rekick);
            }).catch(function() {});
            return;
        }
        if (!_chatNeverStarted(chat)) return;
        _neverStartedSweepOne(id, a, rekick);
    });
}
// Per-action body of reconcileNeverStartedActions (shared by the sync
// hydrated path and the async skeleton path).
function _neverStartedSweepOne(id, a, rekick) {
        if (typeof runningChatIds !== 'undefined' && runningChatIds && runningChatIds[a.chatId]) return;
        if (typeof _pendingRunAgents !== 'undefined' && _pendingRunAgents && _pendingRunAgents[a.chatId]) return;
        if (rekick) {
            a.reloadInterrupted = false;
            a.updatedAt = Date.now();
            try { persistActionState(id); } catch (e) {}
            var _p;
            try { _p = runAgent(a.chatId); } catch (e) { _p = Promise.reject(e); }
            Promise.resolve(_p).then(function() { return _watchdogCheckNeverStarted(id); }, function(e) { return _watchdogCheckNeverStarted(id, e); }).catch(function() {});
        } else {
            Promise.resolve(_watchdogCheckNeverStarted(id)).catch(function() {});
        }
}
// B11: page bridge hook (app/045-agent-port-bridge-page.js) — the SW just
// reported its resume scan settled. Run the DEFERRED sweep now (only when a
// prior call already deferred it: before init's first call there is nothing
// to run early, and after completion it is a no-op).
function _onResumeScanSettledForActions() {
    if (_neverStartedSweepDone || !_neverStartedSweepRearms) return;
    try { reconcileNeverStartedActions(); } catch (e) {}
}

// ---------- Button rendering helpers ----------

// Return the icon+label currently shown on the button for this action.
function getButtonDisplay(skillId, action) {
    var actionId = getActionId(skillId, action.name);
    var a = activeActions[actionId];
    if (!a) return { state: 'idle', icon: action.icon || 'play', label: action.name, tasks: [] };
    return {
        state: a.state,
        icon: a.icon || action.icon || 'spinner',
        label: a.label || action.name,
        tasks: a.tasks || [],
        startedAt: a.startedAt,
        actionId: actionId
    };
}

// Render a single action button.
// Design: primary icon (action's own icon) + label + status badge (state indicator).
// The status badge is a small circle containing a state-specific mini-icon. It's always
// present, but styled differently per state (idle = just the action icon, no badge).
function renderActionButton(skillId, skillName, action, extraClass) {
    var d = getButtonDisplay(skillId, action);
    var primaryIcon = UI_ICONS[action.icon || 'play'] || UI_ICONS.play;
    var stateClass = 'action-btn state-' + d.state;
    var extra = extraClass ? ' ' + extraClass : '';
    var interrupted = d.state === 'running' && activeActions[d.actionId] && activeActions[d.actionId].reloadInterrupted ? ' reload-interrupted' : '';
    var paused = activeActions[d.actionId] && activeActions[d.actionId]._isPaused ? ' is-paused' : '';
    var cls = stateClass + extra + interrupted + paused;
    var dataAttrs =
        'data-skill-id="' + escapeHtml(skillId) + '" ' +
        'data-action-name="' + escapeHtml(action.name) + '"';
    var badgeIcon = getStateBadgeIcon(d.state, paused ? 'is-paused' : '');
    var badgeHtml = badgeIcon ?
        '<span class="action-btn-badge" aria-hidden="true">' + badgeIcon + '</span>' : '';
    var label = d.state === 'idle' ? action.name : (d.label ? t(d.label) : action.name);
    // Native title → always shows the action name on hover, even when the
    // button collapses to icon-only mode in the responsive header. The richer
    // tooltip popover (label + tasks) still wins for non-idle states because
    // it shows up programmatically and we don't override the title there.
    var titleAttr = escapeHtml(action.name) + ' — ' + escapeHtml(skillName);
    return '<button type="button" class="action-btn ' + cls + '" ' + dataAttrs + ' ' +
        'title="' + titleAttr + '" ' +
        'onclick="onActionButtonClick(this)" ' +
        'onmouseenter="onActionButtonHover(this)" ' +
        'onmouseleave="onActionButtonLeave(this)" ' +
        'aria-label="' + escapeHtml(action.name) + ' — ' + escapeHtml(skillName) + ' (' + escapeHtml(d.state) + ')">' +
        '<span class="action-btn-primary" aria-hidden="true">' + primaryIcon + '</span>' +
        '<span class="action-btn-label">' + escapeHtml(label) + '</span>' +
        badgeHtml +
        '</button>';
}

// Map state → the mini-icon shown in the status badge (the "fancy" secondary icon)
function getStateBadgeIcon(state, extraFlag) {
    if (state === 'idle') return ''; // no badge when idle
    if (extraFlag === 'is-paused') return UI_ICONS.pause;
    switch (state) {
        case 'running': return UI_ICONS.spinner;
        case 'waiting': return UI_ICONS.hourglass || UI_ICONS.clock;
        case 'stuck': return UI_ICONS.alert;
        case 'needs_input': return UI_ICONS.bell;
        case 'needs_permission': return UI_ICONS.lock;
        case 'done': return UI_ICONS.check;
        case 'error': return UI_ICONS.close;
        case 'stopped': return UI_ICONS.stop;
        case 'finished': return UI_ICONS.check;
        case 'pr_opened': return UI_ICONS.rocket;
        case 'pr_merged': return UI_ICONS.gitMerge || UI_ICONS.git;
        case 'finished_with_caveat': return UI_ICONS.alert;
        default: return UI_ICONS.play;
    }
}

// Collect + render buttons for a placement. Used by home/chat/sidebar.
// NOTE: 'header' is no longer a valid configurable placement — the top bar
// is reserved for *live* (running / not-yet-dismissed) actions and is
// rendered by `renderLiveActionPills` below, driven from `activeActions`.
function renderActionsForPlacement(placement, extraClass) {
    var entries = collectActionsForPlacement(placement);
    if (!entries.length) return '';
    return entries.map(function(e) {
        return renderActionButton(e.skillId, e.skillName, e.action, extraClass);
    }).join('');
}

// =============================================
// LIVE ACTION PILLS (header + home)
// =============================================
// Renders every entry in `activeActions` (running / stuck / needs_input /
// needs_permission / done-but-not-yet-dismissed / error / stopped) as a pill.
// The same HTML is mirrored into both #header-actions (the top bar) and
// #home-header-actions (in the home view's header) so the user can
// follow live actions from anywhere.
//
// `_isOrphanActiveAction(a)` is the single source of truth for "is this
// activeActions entry actually renderable?" — used by the pill renderer
// AND by the jobs-badge counters so they agree about what's visible. An
// entry is orphaned when its skill or action name no longer exists in
// `skills` (e.g. user uninstalled the skill while a stale IDB record kept
// the live entry around). Pre-fix, the renderer skipped orphans but the
// badge counted them, producing "badge says 1, header empty" mismatches.
function _isOrphanActiveAction(a) {
    if (!a || !a.skillId || !a.actionName) return true;
    var skill = (typeof skills === 'object' && skills) ? skills[a.skillId] : null;
    if (!skill) return true;
    var action = (skill.actions || []).filter(function(x){ return x.name === a.actionName; })[0];
    return !action;
}

function renderLiveActionPillsHtml(extraClass) {
    var list = getActiveActionsList();
    if (!list.length) return '';
    var parts = [];
    list.forEach(function(a) {
        if (!a || !a.skillId || !a.actionName) return;
        var skill = (typeof skills === 'object' && skills) ? skills[a.skillId] : null;
        if (!skill) return;
        var action = (skill.actions || []).filter(function(x){ return x.name === a.actionName; })[0];
        if (!action) return;
        parts.push(renderActionButton(a.skillId, skill.name || a.skillId, action, extraClass || 'placement-live'));
    });
    return parts.join('');
}

function renderLiveActionPills() {
    // Both the chat header and the home (new chat) header get the same pills,
    // tagged with `placement-header` so existing header CSS (icon-only mode,
    // responsive collapse, More dropdown) applies unchanged.
    var hh = renderLiveActionPillsHtml('placement-header');
    // Sub-agent chats: suppress the global live-pill row in the chat header.
    // The pills are top-level / parent-agent state — e.g. "Security scan
    // complete", "222 defects found" — and showing them in a sub-agent's
    // view alongside the "Sub-agent | sleeping | ↳ parent" banner reads as
    // "the main agent and the sub-agent are mashed together" (the
    // user-reported "main agent thing showing subagent thing" screenshot).
    // The jobs-badge dropdown stays available globally, so notifications
    // are not lost. The home view's pill row is unaffected — home is by
    // definition not inside a sub-agent.
    var _curChat = (typeof currentChatId !== 'undefined' && typeof chats !== 'undefined')
        ? chats[currentChatId] : null;
    var _suppressForSub = !!(_curChat && _curChat.isSubAgent);
    var headerHtml = _suppressForSub ? '' : hh;
    var header = document.getElementById('header-actions');
    if (header) {
        header.innerHTML = headerHtml;
        header.style.display = headerHtml ? '' : 'none';
        if (typeof applyHeaderActionsResponsive === 'function') applyHeaderActionsResponsive();
    }
    var homeHeader = document.getElementById('home-header-actions');
    if (homeHeader) {
        homeHeader.innerHTML = hh;
        homeHeader.style.display = hh ? '' : 'none';
        // The home header lives inside `.home-header` (NOT `.main-header`), so
        // applyHeaderActionsResponsive doesn't reach it. Apply the lighter
        // icon-only collapse directly when the home header would overflow.
        // We don't re-implement the full "More" stash here — just label-hide.
        applyHomeHeaderActionsResponsive();
    }
}

// Toggle `icons-only` on `#home-header-actions` based on whether the parent
// `.home-header` would overflow horizontally. The `.icons-only` CSS at
// `23-actions.css:979,982,989` already handles the visual side — it hides
// `.action-btn-label` and shrinks the button to a circle. We just need to
// decide when to add/remove the class. Called from renderLiveActionPills() and
// on window resize (debounced via requestAnimationFrame).
function applyHomeHeaderActionsResponsive() {
    var actions = document.getElementById('home-header-actions');
    if (!actions) return;
    var homeHeader = actions.closest('.home-header');
    if (!homeHeader) return;
    // Reset to label-mode first so we measure honestly. If the row was already
    // icons-only and STILL fits, we want to drop back to labels.
    actions.classList.remove('icons-only');
    if (homeHeader.scrollWidth > homeHeader.clientWidth + 1) {
        actions.classList.add('icons-only');
    }
}

var _homeHeaderResponsiveScheduled = false;
function _scheduleHomeHeaderResponsive() {
    if (_homeHeaderResponsiveScheduled) return;
    _homeHeaderResponsiveScheduled = true;
    requestAnimationFrame(function() {
        _homeHeaderResponsiveScheduled = false;
        applyHomeHeaderActionsResponsive();
    });
}
window.addEventListener('resize', _scheduleHomeHeaderResponsive);

// Render an inline action button message (show_action_button tool result).
// Wraps the standard button in a subtle message row, with the optional context
// shown as a caption.
function renderInlineActionButton(msg, index) {
    var skill = skills[msg.skillId];
    if (!skill) {
        return '<div class="message inline-action-button-err" id="msg-' + index + '">' + t('Unknown skill: {id}', { id: escapeHtml(msg.skillId || '') }) + '</div>';
    }
    var action = (skill.actions || []).filter(function(a){ return a.name === msg.actionName; })[0];
    if (!action) {
        // The action no longer exists on this skill — render an explicit error
        // row instead of a fake live button. Previously we fabricated a stub
        // {name, icon:'play', show:[]} which looked clickable but did nothing
        // because startAction filters by name and silently returns.
        return '<div class="message inline-action-button-err" id="msg-' + index + '">' +
            t('Unknown action "{action}" on skill "{skill}"', { action: escapeHtml(msg.actionName || ''), skill: escapeHtml(skill.name || msg.skillId) }) +
        '</div>';
    }
    var buttonHtml = renderActionButton(msg.skillId, skill.name || msg.skillId, action, 'placement-inline');
    // Inline buttons need context passed on click. Patch onclick to carry the extra context.
    buttonHtml = buttonHtml.replace('onclick="onActionButtonClick(this)"',
        'onclick="onInlineActionButtonClick(this, \'' + escapeJsString(index) + '\')" data-msg-index="' + escapeHtml(index) + '"');
    // Truncate FIRST, then escape — reversing the order would chop a multi-char HTML
    // entity (e.g. &amp;) and leave broken text in the DOM.
    var caption = msg.context ?
        '<div class="inline-action-context">' + escapeHtml(String(msg.context).substring(0, 200)) + '</div>' : '';
    return '<div class="message inline-action-button" id="msg-' + index + '">' +
        '<div class="inline-action-wrap">' + buttonHtml + caption + '</div>' +
    '</div>';
}

// =============================================
// ACTION UPDATES PANEL (right sidebar)
// =============================================
// Scans the assistant messages that follow `userMsgIdx` (up to the next user message)
// and collects every `update_action_state` tool call. Renders a compact timeline that
// appears in the chat artifacts area, so the PM sees the state history when they reveal
// a background Action chat — or just track state changes in a normal chat.
//
// Expanded/collapsed state of the "Previous steps" history <details>, keyed by
// chat id. The whole sidebar section is rebuilt via innerHTML on every live
// update, which resets a plain <details> to collapsed — persist the user's
// choice in `actionUpdateHistoryOpen` and reapply it on re-render.
var actionUpdateHistoryOpen = {};
function onActionHistoryToggle(chatId, isOpen) {
    actionUpdateHistoryOpen[chatId] = !!isOpen;
}

// Lineage: the executed progress updates of a continued chat's predecessors
// (oldest first), so the card's history trail spans the whole chain instead
// of the single carried-over entry. Union-on-read (nothing copied); evicted
// predecessors (no messages array) are skipped. A predecessor's own
// carried-over entry only counts when nothing older was found.
// Called on every render (ui/120 → renderActionUpdatesSection), so the result
// is cached per head, keyed per predecessor by _lineageMessagesSignature (count
// + last message identity + pending-placeholder count: collectAllActionUpdates
// also changes when a seeded `_placeholder` row is replaced in place by its
// result, which keeps the length), and capped to the last
// LINEAGE_PRIOR_ACTION_UPDATES_MAX entries.
var LINEAGE_PRIOR_ACTION_UPDATES_MAX = 50;
var _lineagePriorActionUpdatesCache = {};
function _lineageMessagesSignature(msgs) {
    var ph = 0, pu = 0; // pu: hook updates attach in place, without a new row
    for (var i = 0; i < msgs.length; i++) {
        if (msgs[i] && msgs[i]._placeholder) ph++;
        if (msgs[i] && msgs[i].progressUpdate) pu++;
    }
    var last = msgs[msgs.length - 1] || {};
    var lastId = last.tool_call_id || last.timestamp || last.role || '';
    var lastCalls = Array.isArray(last.tool_calls) ? last.tool_calls.length : 0;
    return msgs.length + ':' + lastId + ':' + lastCalls + ':' + ph + ':' + pu;
}
function _lineagePriorActionUpdates(chat) {
    var out = [];
    if (!chat || !chat.continuedFrom || !chat.id || typeof getLineageChatIds !== 'function' || typeof chats === 'undefined' || !chats) return out;
    var ids;
    try { ids = getLineageChatIds(chat.id) || []; } catch (e) { return out; }
    var at = ids.indexOf(chat.id);
    var keyParts = [];
    for (var k = 0; k < at; k++) {
        var ck = chats[ids[k]];
        keyParts.push(ids[k] + ':' + ((ck && !ck._deleted && Array.isArray(ck.messages)) ? _lineageMessagesSignature(ck.messages) : '-'));
    }
    var key = keyParts.join('|');
    var cache = (typeof _lineagePriorActionUpdatesCache === 'object' && _lineagePriorActionUpdatesCache) || null;
    var max = (typeof LINEAGE_PRIOR_ACTION_UPDATES_MAX === 'number') ? LINEAGE_PRIOR_ACTION_UPDATES_MAX : 50;
    var hit = cache && cache[chat.id];
    if (hit && hit.key === key) return hit.updates.slice();
    for (var i = 0; i < at; i++) {
        var c = chats[ids[i]];
        if (!c || c._deleted || !Array.isArray(c.messages)) continue;
        collectAllActionUpdates(c).forEach(function(u) { if (!u.carriedOver || !out.length) out.push(u); });
    }
    if (out.length > max) out = out.slice(out.length - max);
    if (cache) cache[chat.id] = { key: key, updates: out };
    return out.slice();
}

// Merge the predecessors' updates with the head's own. The head's carried-over
// entry is dropped only when it really duplicates the last prior update (same
// state AND label); otherwise it is kept so no distinct step is lost.
function _mergeLineageActionUpdates(prior, own) {
    own = own || [];
    if (!prior || !prior.length) return own;
    var last = prior[prior.length - 1] || {};
    return prior.concat(own.filter(function(u) {
        if (!u || !u.carriedOver) return true;
        return !((u.state || '') === (last.state || '') && (u.label || '') === (last.label || ''));
    }));
}

// status_message of the newest real tool call in the current turn ('' = none).
// The card's own calls and the end-of-run hook tools are bookkeeping, not work.
function latestToolActivity(chat) {
    var msgs = (chat && Array.isArray(chat.messages)) ? chat.messages : [];
    for (var i = msgs.length - 1; i >= 0; i--) {
        var msg = msgs[i];
        if (!msg) continue;
        if (msg.role === 'user') break;
        var calls = (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) ? msg.tool_calls : [];
        for (var j = calls.length - 1; j >= 0; j--) {
            var fn = calls[j] && calls[j].function;
            if (!fn || fn.name === 'update_action_state' || isHookToolName(fn.name)) continue;
            var status = extractStatusMessage(fn.arguments);
            if (status) return String(status);
        }
    }
    return '';
}

// Rebuild only the Progress card of the open chat (run end, sub-agent changes).
function refreshProgressCard(chatId) {
    if (chatId !== currentChatId) return;
    document.querySelectorAll('.version-action-updates-section').forEach(function(section) {
        section.innerHTML = renderActionUpdatesSection(chats[chatId]);
    });
}

// Sub-agent registry ticks: repaint only when "waiting" vs "idle" really flipped.
function syncDormantProgressCard() {
    var card = document.querySelector('.version-action-updates-section .action-updates');
    var state = card && card.getAttribute('data-last-state');
    if ((state !== 'idle' && state !== 'waiting') || isChatRunning(currentChatId)) return;
    if ((state === 'waiting') !== chatHasRunningSubAgents(currentChatId)) refreshProgressCard(currentChatId);
}

// Streaming patch: text only, so the card is not rebuilt on every delta.
function updateProgressCardActivity(chatId) {
    if (chatId !== currentChatId) return;
    var line = document.querySelector('.action-updates .action-update-statusmsg[data-live]');
    var text = line && latestToolActivity(chats[chatId]);
    if (text && line.textContent !== text) line.textContent = text;
}

function renderActionUpdatesSection(chat) {
    var updates = collectAllActionUpdates(chat);
    // The head's carried-over entry usually duplicates the predecessor's last update.
    var _prior = _lineagePriorActionUpdates(chat);
    if (_prior.length) updates = _mergeLineageActionUpdates(_prior, updates);
    if (!updates.length) return '';

    // Render the LATEST update as a single in-place card (state badge, label,
    // tasks, output). Previous updates collapse into a compact history trail
    // below — same idea as Claude Code's todo tool: one mutating card, not a
    // log of historical snapshots.
    var current = updates[updates.length - 1];
    var history = updates.slice(0, -1);
    var lastState = current.state || 'running';
    // INTERNAL display override (e.g. 'pr_merged' set by markChatPrMerged) wins
    // over the derived latest update — same precedence as getChatProgressStateFor.
    if (chat && chat.progressStateOverride && chat.progressStateOverride.state) {
        lastState = chat.progressStateOverride.state;
    }
    // Display only: a dormant chat must not look busy. The stored state stays.
    var _cardChatId = (chat && chat.id) || currentChatId;
    // A held chat (bus dropped, resume pending) still counts as running, like Pause.
    var isLive = typeof isChatRunning !== 'function' || isChatRunning(_cardChatId)
        || (typeof isChatControlsHeld === 'function' && isChatControlsHeld(_cardChatId));
    if (!isLive && (lastState === 'running' || lastState === 'waiting')) {
        lastState = chatHasRunningSubAgents(_cardChatId) ? 'waiting' : 'idle';
    }

    var _stMeta = progressStateMeta(lastState);
    // New terminal display states use the friendly meta label ("PR OPENED");
    // legacy states keep the raw uppercased state for visual continuity.
    // Legacy states show the raw state word; N_ keeps the English word and t() translates it for display only.
    var _legacyStateWords = { running: N_('running'), stuck: N_('stuck'), done: N_('done'), error: N_('error') };
    var _legacyStateWord = Object.prototype.hasOwnProperty.call(_legacyStateWords, lastState) ? t(_legacyStateWords[lastState]) : lastState;
    var stateLabel = (['waiting', 'idle', 'finished', 'pr_opened', 'pr_merged', 'finished_with_caveat'].indexOf(lastState) >= 0 ? _stMeta.label : _legacyStateWord).toUpperCase();
    var stateIcon = _stMeta.icon;

    var tasksHtml = '';
    if (Array.isArray(current.tasks) && current.tasks.length) {
        tasksHtml = '<ul class="action-update-tasks">' +
            current.tasks.map(function(task) {
                task = task || {}; // H19b: defensive — collectAllActionUpdates already normalizes
                var taskIcon = task.status === 'done' ? UI_ICONS.check :
                               task.status === 'error' ? UI_ICONS.close :
                               task.status === 'running' && isLive ? UI_ICONS.spinner :
                               UI_ICONS.clock;
                return '<li class="action-update-task status-' + escapeHtml(task.status || 'pending') + '">' +
                    '<span class="action-update-task-icon">' + taskIcon + '</span>' +
                    '<span class="action-update-task-label">' + escapeHtml(task.label || '') + '</span>' +
                    '</li>';
            }).join('') +
            '</ul>';
    }

    // Live: what the agent is doing now. Not live: an old activity is not current,
    // so only a terminal or stuck card keeps the text the agent wrote for it.
    var showActivity = isLive && !isTerminalProgressState(lastState);
    var statusMsg = showActivity ? (latestToolActivity(chat) || current.status_message)
        : (isTerminalProgressState(lastState) || lastState === 'stuck' ? current.status_message : '');
    var statusMsgHtml = statusMsg ?
        '<div class="action-update-statusmsg"' + (showActivity ? ' data-live' : '') + '>' + escapeHtml(statusMsg) + '</div>' : '';

    var outputHtml = '';
    if (current.output && isTerminalProgressState(lastState)) {
        var normalized = String(current.output).replace(/\\n/g, '\n').replace(/\\t/g, '\t');
        var rendered = (typeof formatContent === 'function') ? formatContent(normalized) : escapeHtml(normalized);
        outputHtml = '<div class="action-update-output markdown-body">' + rendered + '</div>';
    }

    // History trail: previous updates rendered as one-liners (status_message + state).
    // Only show distinct status_messages so we don't repeat 5 "running" lines that all said the same thing.
    var historyHtml = '';
    if (history.length) {
        var seen = {};
        var trail = [];
        history.forEach(function(u) {
            var key = (u.status_message || u.label || '') + '|' + (u.state || '');
            if (seen[key]) return;
            seen[key] = true;
            trail.push(u);
        });
        if (trail.length) {
            var histKey = (chat && chat.id) || 'current';
            historyHtml = '<details class="action-update-history"' +
                (actionUpdateHistoryOpen[histKey] ? ' open' : '') +
                ' ontoggle="onActionHistoryToggle(\'' + escapeJsString(histKey) + '\', this.open)">' +
                '<summary class="action-update-history-summary">' +
                    '<span class="action-update-history-toggle">▸</span>' +
                    escapeHtml(t('Previous steps')) + ' <span class="action-update-history-count">(' + trail.length + ')</span>' +
                '</summary>' +
                '<ol class="action-update-history-list">' +
                trail.map(function(u) {
                    var s = u.state || 'running';
                    return '<li class="action-update-history-item state-' + escapeHtml(s) + '">' +
                        '<span class="action-update-history-dot" aria-hidden="true"></span>' +
                        '<span class="action-update-history-label">' +
                            escapeHtml(u.status_message || u.label || '') +
                        '</span>' +
                        '<span class="action-update-history-state">' + escapeHtml(progressStateMeta(s).label) + '</span>' +
                    '</li>';
                }).join('') +
                '</ol>' +
            '</details>';
        }
    }

    var html = '<div class="action-updates sidebar-card state-' + escapeHtml(lastState) + '" data-last-state="' + escapeHtml(lastState) + '">';
    html += '<div class="action-updates-header">' +
        '<span class="action-updates-icon">' + ((ALLOWED_ACTION_ICONS.indexOf(current.icon) >= 0 && (isLive || current.icon !== 'spinner') && UI_ICONS[current.icon]) || UI_ICONS.zap) + '</span>' +
        '<span class="action-updates-title">' + escapeHtml(t('Progress')) + '</span>' +
        '<span class="action-updates-state-badge state-' + escapeHtml(lastState) + '">' +
            '<span class="action-updates-state-icon" aria-hidden="true">' + stateIcon + '</span>' +
            escapeHtml(stateLabel) +
        '</span>' +
        '</div>';
    html += '<div class="action-update current">' +
        '<div class="action-update-body">' +
            (current.label ? '<div class="action-update-label-row">' + escapeHtml(current.label) + '</div>' : '') +
            statusMsgHtml +
            tasksHtml +
            outputHtml +
        '</div>' +
    '</div>';
    html += historyHtml;
    html += '</div>';
    return html;
}

// Get the latest progress state for the current chat (or null if no updates).
// Used by updateChatTitleHeader to render an inline state pill next to the title.
//
// `includeToolCallId` (optional): treat this tool_call_id as completed even if
// no role:'tool' result has been pushed yet. Required when called synchronously
// from inside executeUpdateActionState — the agent loop only pushes the result
// row AFTER the tool returns, so without this hint the pill would skip the
// just-issued state on the very call that triggered the refresh.
function getCurrentChatProgressState(includeToolCallId) {
    return getChatProgressStateFor(currentChatId, includeToolCallId);
}

// Per-chat variant: latest executed update_action_state of ANY chat (used by
// the Active Chats dropdown rows + their progress popovers, which must not
// depend on which chat is currently focused).
function getChatProgressStateFor(chatId, includeToolCallId) {
    var chat = (typeof chats !== 'undefined') ? chats[chatId] : null;
    if (!chat) return null;
    var latest;
    if (!Array.isArray(chat.messages)) {
        // Cold-chat eviction: skeleton -> derived cache (filled async from
        // the stored row when stale), never a hydrate of chats[].
        latest = _progressLatestForSkeleton(chat);
    } else {
    var updates = collectAllActionUpdates(chat, includeToolCallId);
    latest = updates.length ? updates[updates.length - 1] : null;
    if (!includeToolCallId) _progressLatestByChat[chatId] = { len: chat.messages.length, latest: latest };
    }
    // INTERNAL display override (chat.progressStateOverride — e.g. 'pr_merged'
    // set by markChatPrMerged when the chat's pushed PR is detected as merged).
    // Wins over the derived state; cleared by the next executeUpdateActionState.
    var ov = chat.progressStateOverride;
    if (ov && ov.state) {
        var merged = {};
        if (latest) { for (var k in latest) merged[k] = latest[k]; }
        merged.state = ov.state;
        return merged;
    }
    return latest;
}

// Cold-chat eviction: per-chat {len, latest} derived from the last hydrated
// compute; a skeleton uses it only when len matches its stamped count.
var _progressLatestByChat = {};
var _progressFillTried = {};
// A hook update changes the card without changing the message count, which is
// what the derived caches are keyed on.
function invalidateChatProgressCaches(chatId) {
    delete _progressLatestByChat[chatId];
    delete _progressFillTried[chatId];
    delete _progressStateMemo[chatId];
}
// Message count that also works on an evicted skeleton (chatMessageCount,
// core/130); identical to messages.length for hydrated chats.
function _actChatMsgN(c) {
    if (!c) return 0;
    if (Array.isArray(c.messages)) return c.messages.length;
    return (typeof chatMessageCount === 'function') ? chatMessageCount(c) : (c._msgCount || 0);
}
// Lineage: the carried-over card (chat.progressCarryOver) as an update entry,
// or null. Shared by collectAllActionUpdates and the evicted-skeleton path so
// a cold continued chat still shows the inherited card.
function _progressCarryOverEntry(chat) {
    var _co = chat && chat.progressCarryOver;
    if (!_co || typeof _co !== 'object' || !(_co.state || _co.label)) return null;
    return {
        state: _co.state, icon: _co.icon, label: _co.label,
        tasks: normalizeProgressTasks(_co.tasks), output: _co.output,
        status_message: _co.status_message, carriedOver: true
    };
}
function _progressLatestForSkeleton(chat) {
    var id = chat && chat.id;
    if (!id) return null;
    var carry = _progressCarryOverEntry(chat);
    var n = (typeof chatMessageCount === 'function') ? chatMessageCount(chat) : (chat._msgCount || 0);
    var c = _progressLatestByChat[id];
    if (c && c.len === n) return c.latest || carry;
    if (_progressFillTried[id] !== n && typeof loadChatRowFromDB === 'function') {
        _progressFillTried[id] = n;
        Promise.resolve().then(function() { return loadChatRowFromDB(id); }).then(function(row) {
            var live = chats[id];
            if (!live || Array.isArray(live.messages)) return; // hydrated meanwhile: the next compute stamps
            if (!row || !Array.isArray(row.messages)) return;
            var ups = collectAllActionUpdates(row);
            _progressLatestByChat[id] = { len: n, latest: ups.length ? ups[ups.length - 1] : _progressCarryOverEntry(live) };
            if (typeof renderJobsBadge === 'function') { try { renderJobsBadge(); } catch (e) {} }
            if (typeof renderChatList === 'function') { try { renderChatList(); } catch (e) {} }
        }).catch(function() {});
    }
    return carry;
}

// Walk the messages and collect the arguments of every update_action_state tool
// call that has actually executed. Returns an array of
// {state, icon, label, tasks, output, status_message} in chronological order.
//
// IMPORTANT: a tool_call only counts as "executed" once a matching role:'tool'
// result row exists later in the chat (the agent loop pushes that row at
// `56-agent-loop.js:691, 403`). Without this guard, the pill would jump to the
// FINAL state of any multi-call batch on the first iteration, because the
// streaming step at `:513` writes the entire tool_calls array to chat.messages
// in one shot — well before any of them runs. `includeToolCallId` is the in-
// flight call (the one currently executing) which is treated as synthetically
// completed so its own state IS visible to the pill.
function collectAllActionUpdates(chat, includeToolCallId) {
    var out = [];
    if (!chat || !Array.isArray(chat.messages)) return out;
    // Lineage: "Continue in a new chat" seeds the new chat with the old chat's
    // latest card (chat.progressCarryOver, set by completeSummaryAndCreateNewChat)
    // so the card stays the same until the new chat reports its own state.
    var _co = _progressCarryOverEntry(chat);
    if (_co) out.push(_co);

    // Pre-scan: collect every tool_call_id that has produced a SUCCESSFUL result
    // row. H19a: a {success:false} result (e.g. terminal state rejected while
    // sub-agents run — executeUpdateActionState) did not change the card, so
    // it must not render its raw args (a rejected 'done' used to show DONE on
    // the sidebar card, title pill, popover and jobs rows). Seeded
    // `_placeholder` rows (app/030-agent-loop.js seedPlaceholderToolResults)
    // are not results either — the call hasn't run yet.
    var completed = {};
    for (var i = 0; i < chat.messages.length; i++) {
        var m = chat.messages[i];
        if (m && m.role === 'tool' && m.tool_call_id && !m._placeholder
            && !progressToolResultFailed(m.content)) completed[m.tool_call_id] = true;
    }
    if (includeToolCallId) completed[includeToolCallId] = true;

    for (var i = 0; i < chat.messages.length; i++) {
        var m = chat.messages[i];
        if (!m) continue;
        if (Array.isArray(m.tool_calls)) m.tool_calls.forEach(function(tc) {
            if (!tc || !tc.function || tc.function.name !== 'update_action_state') return;
            // Skip tool_calls that haven't executed yet. tc.id may be missing on
            // very old chats (pre-tool_call_id era) — fall back to legacy behavior
            // by including them, which is no worse than what we did before this fix.
            if (tc.id && !completed[tc.id]) return;
            var args = {};
            try { args = JSON.parse(tc.function.arguments || '{}'); } catch (e) { /* partial/streaming JSON — skip */ return; }
            if (!args || typeof args !== 'object') return;
            out.push({
                state: args.state,
                icon: args.icon,
                label: args.label,
                // H19b: same normalization as the action button (drops null /
                // non-object entries) so every renderer gets well-formed rows.
                tasks: normalizeProgressTasks(args.tasks),
                output: args.output,
                status_message: args.status_message
            });
        });
        // Private after-answer hook update (worker/020 _hkSaveProgressUpdate).
        var pu = m.progressUpdate;
        if (pu && typeof pu === 'object') {
            out.push({
                state: pu.state, icon: pu.icon, label: pu.label,
                tasks: normalizeProgressTasks(pu.tasks),
                output: pu.output, status_message: pu.status_message
            });
        }
    }
    return out;
}

// =============================================
// PR-MERGED (internal display state)
// =============================================
// Flip a chat whose progress state is 'pr_opened' to the internal 'pr_merged'
// display state when its pushed PR is detected as merged. NOT settable via the
// update_action_state tool (rejected by the validator above) — only workspace
// merge-detection calls this.
//
// HOOKED via wsNotifyPrMerged (tools/020-tool-execution.js): the
// wsSyncWithRemote clean-match + sha-match paths and wsMaybeAutoDeleteMerged
// all call wsNotifyPrMerged(chatId, prRef), which delegates here in PAGE
// context and replicates this function's data behavior in the SERVICE WORKER
// (where this file is not loaded — the workspace tool is headless), relaying
// actionStateChanged so the page handler in 036-agent-event-handlers-page.js
// hydrates its mirror and repaints.
//
// Background action chats: flips the live activeActions entry (only from
// 'pr_opened') and persists/broadcasts like executeUpdateActionState.
// Foreground chats: progress state is DERIVED from chat.messages
// (collectAllActionUpdates), so we set chat.progressStateOverride — applied on
// top of the derived state by getChatProgressStateFor and cleared by the next
// executeUpdateActionState — then persist + broadcast (same pattern as
// executeSetChatTitle: mutate, saveChatsToStorage, AgentEvents.emit).
// Idempotent; returns true when anything changed.
function markChatPrMerged(chatId, prInfo) {
    if (!chatId) return false;
    prInfo = prInfo || {};
    var changed = false;
    // 1) Background action chat: flip the live action entry.
    if (typeof activeActions === 'object' && activeActions) {
        Object.keys(activeActions).forEach(function(id) {
            var a = activeActions[id];
            if (!a || a.chatId !== chatId) return;
            // Conservative: only a pr_opened card flips — done/error/stopped/
            // running cards keep their state (the merged PR may not be what
            // the card currently reports).
            if (a.state !== 'pr_opened') return;
            a.state = 'pr_merged';
            a.label = (prInfo.number ? 'PR #' + prInfo.number + ' merged' : N_('PR merged')).substring(0, 60);
            a.updatedAt = Date.now();
            try { persistActionState(id); } catch (e) {}
            try { notifyActionStateChanged(id); } catch (e) {}
            changed = true;
        });
    }
    // 2) Foreground chat: derived progress state → per-chat persisted override.
    var chat = (typeof chats !== 'undefined' && chats) ? chats[chatId] : null;
    if (chat) {
        var cur = null;
        try { cur = getChatProgressStateFor(chatId); } catch (e) {}
        var curState = cur && cur.state;
        if (curState === 'pr_opened') {
            chat.progressStateOverride = {
                state: 'pr_merged',
                at: Date.now(),
                pr_number: prInfo.number || null,
                pr_url: prInfo.url || prInfo.html_url || null
            };
            try { if (typeof saveChatsToStorage === 'function') saveChatsToStorage(); } catch (e) {}
            try {
                if (typeof AgentEvents !== 'undefined' && AgentEvents && typeof AgentEvents.emit === 'function') {
                    AgentEvents.emit('actionStateChanged', { chatId: chatId, actionId: null, status: 'pr_merged' });
                }
            } catch (e) {}
            // Repaint the always-visible surfaces immediately (title pill + any
            // open chat-progress popover) — mirrors executeUpdateActionState.
            try {
                if (typeof updateChatTitleHeader === 'function' &&
                    typeof currentChatId !== 'undefined' && chatId === currentChatId) updateChatTitleHeader();
            } catch (e) {}
            try { _refreshOpenChatProgressPopover(); } catch (e) {}
            changed = true;
        }
    }
    return changed;
}

// =============================================
// CHAT TITLE STATE PILL — click handler + popover
// =============================================
// The small pill rendered next to the chat title (see updateChatTitleHeader)
// shows the current chat's progress state. Clicking it should surface the
// same details users see when clicking an action button: tasks, label,
// status_message, and (on done/error) the output.
//
// Routing:
//   1. If the current chat is a background-action chat (an entry in
//      `activeActions` has chatId === currentChatId), route to the standard
//      action popover (running / result / approval / prompt) anchored at the
//      pill. This gives the user Pause / Stop / Resume / View chat controls
//      that an action chat already supports.
//   2. Otherwise, render a lightweight "chat progress" popover built directly
//      from the latest update_action_state call in the chat (same source
//      `getCurrentChatProgressState` already uses to render the pill).
function _findActionIdForCurrentChat() {
    if (!currentChatId || typeof activeActions !== 'object') return null;
    for (var id in activeActions) {
        var a = activeActions[id];
        if (a && a.chatId === currentChatId) return id;
    }
    return null;
}

function onChatTitleStatePillClick(pillEl, e) {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    if (!pillEl) return;
    // If a popover is already open for THIS pill (chat-progress) or the matching
    // action, treat the second click as a dismiss — same UX as the action btn.
    if (_resultPopover) {
        var popType = _resultPopover.dataset.popoverType;
        if (popType === 'chat-progress' && _resultPopover.dataset.chatId === currentChatId) {
            closeResultPopover(); return;
        }
    }
    // Action chat: route to the live action popover (full controls).
    var actionId = _findActionIdForCurrentChat();
    if (actionId && activeActions[actionId]) {
        var a = activeActions[actionId];
        switch (a.state) {
            case 'running':
            case 'waiting':
                openRunningPopover(pillEl, actionId); return;
            case 'stuck':
            case 'done':
            case 'error':
            case 'stopped':
            case 'finished':
            case 'pr_opened':
            case 'pr_merged':
            case 'finished_with_caveat':
                openResultPopover(pillEl, actionId); return;
            case 'needs_input':
                if (typeof openPendingPromptForAction === 'function') openPendingPromptForAction(actionId);
                return;
            case 'needs_permission':
                if (typeof openPendingApprovalForActionInline === 'function') openPendingApprovalForActionInline(pillEl, actionId);
                return;
        }
    }
    // Foreground / non-action chat: build a popover from the chat's progress.
    openChatProgressPopover(pillEl);
}

// Renders the latest update_action_state call as a popover anchored at `anchor`.
// Reuses the .action-result-popover styling so it visually matches the action
// button popover. State is whatever the agent passed (running/stuck/done/error).
//
// `includeToolCallId` (optional): forwarded to getCurrentChatProgressState so
// an in-flight tool call (whose result row hasn't been pushed yet) still shows
// up in the popover — keeps the popover in sync when refreshed from inside
// executeUpdateActionState.
// `chatId` (optional): show the progress of a specific chat instead of the
// current one — used by the Active Chats dropdown rows.
function openChatProgressPopover(anchor, includeToolCallId, chatId) {
    var _popChatId = chatId || currentChatId;
    var current = (typeof getChatProgressStateFor === 'function') ? getChatProgressStateFor(_popChatId, includeToolCallId) : null;
    if (!current) return;
    var anchorRect = _captureAnchorRect(anchor);
    closeResultPopover();
    if (typeof _hideTooltip === 'function') _hideTooltip();

    var s = current.state || 'running';
    var iconSvg = (current.icon && UI_ICONS[current.icon]) || progressStateMeta(s).icon;

    var tasksHtml = '';
    if (Array.isArray(current.tasks) && current.tasks.length) {
        tasksHtml = '<div class="action-result-tasks">' +
            current.tasks.map(function(task) {
                if (!task) return ''; // H19b: defensive — tasks are normalized upstream
                var icn = task.status === 'done' ? UI_ICONS.check :
                          (task.status === 'error' ? UI_ICONS.close :
                          (task.status === 'running' ? UI_ICONS.spinner : UI_ICONS.clock));
                return '<div class="action-task status-' + escapeHtml(task.status || 'pending') + '">' +
                    '<span class="action-task-icon">' + icn + '</span>' +
                    '<span class="action-task-label">' + escapeHtml(task.label || '') + '</span>' +
                    '</div>';
            }).join('') +
        '</div>';
    }

    var outputHtml = '';
    if (current.output && isTerminalProgressState(s)) {
        var normalized = String(current.output).replace(/\\n/g, '\n').replace(/\\t/g, '\t');
        var rendered = (typeof formatContent === 'function') ? formatContent(normalized) : escapeHtml(normalized);
        outputHtml = '<div class="action-result-output markdown-body">' + rendered + '</div>';
    }

    var nameLine = current.label
        ? '<div class="action-result-name">' + escapeHtml(current.label) + '</div>'
        : '<div class="action-result-name">' + t('Progress — {state}', { state: escapeHtml(progressStateMeta(s).label) }) + '</div>';
    var statusLine = current.status_message
        ? '<div class="action-result-label">' + escapeHtml(current.status_message) + '</div>'
        : '';

    var el = document.createElement('div');
    el.className = 'action-result-popover state-' + s;
    el.innerHTML =
        '<div class="action-result-header">' +
            '<span class="action-result-icon">' + iconSvg + '</span>' +
            '<div class="action-result-title">' +
                nameLine +
                statusLine +
            '</div>' +
            '<button class="action-result-close" aria-label="' + escapeHtml(t('Close')) + '" onclick="closeResultPopover()">' + UI_ICONS.close + '</button>' +
        '</div>' +
        outputHtml +
        tasksHtml;
    el.dataset.popoverType = 'chat-progress';
    el.dataset.chatId = _popChatId || '';
    document.body.appendChild(el);
    _resultPopover = el;
    _positionPopover(el, anchorRect);
    setTimeout(function() { document.addEventListener('click', _resultPopoverOutside, true); }, 0);
}

// If a chat-progress popover is open for the current chat, rebuild it in
// place when a new update_action_state call comes in. Mirrors the
// _refreshOpenActionPopover behavior so the popover never goes stale.
function _refreshOpenChatProgressPopover(includeToolCallId) {
    if (!_resultPopover) return;
    if (_resultPopover.dataset.popoverType !== 'chat-progress') return;
    if (_resultPopover.dataset.chatId !== currentChatId) return;
    var anchor = document.querySelector('#header-chat-title .chat-title-state-pill');
    if (!anchor) { closeResultPopover(); return; }
    openChatProgressPopover(anchor, includeToolCallId);
}

// Called from selectChat / newChat / deleteChat: a chat-progress popover
// belongs to a specific chatId, so when the user navigates away it must be
// dismissed — otherwise it would hover over the new chat's header showing
// stale data from the previous chat.
function closeChatProgressPopoverIfStale() {
    if (!_resultPopover || !_resultPopover.dataset) return;
    if (_resultPopover.dataset.popoverType !== 'chat-progress') return;
    if (_resultPopover.dataset.chatId === currentChatId) return;
    try { closeResultPopover(); } catch (e) {}
}

// Click handler for inline-in-chat action buttons — passes through the extra context
function onInlineActionButtonClick(btn, msgIndex) {
    var skillId = btn.getAttribute('data-skill-id');
    var actionName = btn.getAttribute('data-action-name');
    if (!skillId || !actionName) return;
    var actionId = getActionId(skillId, actionName);
    var a = activeActions[actionId];
    // If the action already has a live run, route to the normal click logic
    if (a) { onActionButtonClick(btn); return; }
    // Otherwise, start it with the context from the message
    var chat = chats[currentChatId];
    var msg = chat && chat.messages ? chat.messages[parseInt(msgIndex, 10)] : null;
    var context = msg && msg.context ? msg.context : '';
    startAction(skillId, actionName, context);
}

// =============================================
// APPROVAL POPOVER (needs_permission state)
// =============================================
function openPendingApprovalForActionInline(btn, actionId, _retried) {
    // See openRunningPopover — capture rect BEFORE any DOM mutation.
    // We do NOT close the jobs dropdown here: when this popover is opened
    // from a dropdown row, keeping the dropdown open lets the user pick
    // another active action without re-opening the menu.
    var anchorRect = _captureAnchorRect(btn);
    closeResultPopover();
    _hideTooltip();
    var a = activeActions[actionId];
    if (!a) return;
    var chat = chats[a.chatId];
    if (!chat) return;
    if (!Array.isArray(chat.messages)) {
        // Cold-chat eviction: hydrate the skeleton, then re-invoke once.
        if (_retried || typeof ensureChatPayloads !== 'function') return;
        var _apChatId = a.chatId;
        Promise.resolve().then(function() { return ensureChatPayloads(_apChatId); }).then(function() {
            var c2 = chats[_apChatId];
            if (c2 && Array.isArray(c2.messages)) openPendingApprovalForActionInline(btn, actionId, true);
        }).catch(function() {});
        return;
    }
    // Find the pending approval message in the chat
    var pendingApproval = null;
    var approvalIdx = -1;
    for (var i = chat.messages.length - 1; i >= 0; i--) {
        var m = chat.messages[i];
        if (m.role === 'approval' && m.status === 'pending') {
            pendingApproval = m;
            approvalIdx = i;
            break;
        }
    }
    if (!pendingApproval) return;
    var argSummary = '';
    try {
        var args = pendingApproval.args || {};
        var keys = Object.keys(args).filter(function(k){ return k !== 'status_message' && k !== 'confirm'; });
        if (keys.length) {
            argSummary = '<pre class="action-result-args">' +
                escapeHtml(JSON.stringify(keys.reduce(function(o,k){ o[k]=args[k]; return o; }, {}), null, 2).substring(0, 600)) +
                '</pre>';
        }
    } catch (e) {}
    var el = document.createElement('div');
    el.className = 'action-result-popover state-needs_permission';
    el.innerHTML =
        '<div class="action-result-header">' +
            '<span class="action-result-icon">' + UI_ICONS.lock + '</span>' +
            '<div class="action-result-title">' +
                '<div class="action-result-name">' + escapeHtml(a.skillName) + ' — ' + escapeHtml(a.actionName) + '</div>' +
                '<div class="action-result-label">' + t('Approval needed: {tool}', { tool: escapeHtml(pendingApproval.toolName ? t(pendingApproval.toolName) : t('tool call')) }) + '</div>' +
            '</div>' +
            '<button class="action-result-close" aria-label="' + escapeHtml(t('Close')) + '" onclick="closeResultPopover()">' + UI_ICONS.close + '</button>' +
        '</div>' +
        (pendingApproval.args && pendingApproval.args.status_message ?
            '<div class="action-result-output">' + escapeHtml(pendingApproval.args.status_message) + '</div>' : '') +
        argSummary +
        '<div class="action-result-footer">' +
            '<button class="action-result-btn danger" onclick="handleApproval(' + approvalIdx + ',\'deny\',false,\'' + escapeJsString(a.chatId) + '\');closeResultPopover()">' + escapeHtml(t('Deny')) + '</button>' +
            '<button class="action-result-btn secondary" onclick="handleApproval(' + approvalIdx + ',\'session\',false,\'' + escapeJsString(a.chatId) + '\');closeResultPopover()">' + escapeHtml(t('Allow Session')) + '</button>' +
            '<button class="action-result-btn primary" onclick="handleApproval(' + approvalIdx + ',\'allow\',false,\'' + escapeJsString(a.chatId) + '\');closeResultPopover()">' + escapeHtml(t('Allow')) + '</button>' +
        '</div>';
    el.dataset.actionId = actionId;
    el.dataset.popoverType = 'approval';
    document.body.appendChild(el);
    _resultPopover = el;
    _positionPopover(el, anchorRect);
    setTimeout(function() { document.addEventListener('click', _resultPopoverOutside, true); }, 0);
}

// Capture an element's bounding rect defensively. Returns null if the element
// is missing or has zero size (e.g. it was hidden right before we measured it).
function _captureAnchorRect(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    var r = el.getBoundingClientRect();
    if (!r || (r.width === 0 && r.height === 0 && r.top === 0 && r.left === 0)) return null;
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
}

// Position a popover anchored below `anchorRect`. Falls back to a viewport-
// centered location if the rect is null/zero so the popover never lands at (0,0)
// and looks like it's stuck on the sidebar.
function _positionPopover(el, anchorRect) {
    var popRect = el.getBoundingClientRect();
    var left, top;
    if (anchorRect) {
        left = Math.max(6, Math.min(window.innerWidth - popRect.width - 6, anchorRect.left + anchorRect.width / 2 - popRect.width / 2));
        top = anchorRect.bottom + 6;
        if (top + popRect.height > window.innerHeight - 6) top = anchorRect.top - popRect.height - 6;
        if (top < 6) top = 6;
    } else {
        // Fallback — center horizontally, anchor near the top of the viewport
        left = Math.max(6, (window.innerWidth - popRect.width) / 2);
        top = 60;
    }
    // Rule 10 (i18n): anchor the popover on its inline-start edge (left in LTR, right in RTL).
    if (typeof i18nDir === 'function' && i18nDir() === 'rtl') el.style.right = (window.innerWidth - left - popRect.width) + 'px';
    else el.style.left = left + 'px';
    el.style.top = top + 'px';
}

// ---------- Click + hover handlers ----------

function onActionButtonClick(btn) {
    var skillId = btn.getAttribute('data-skill-id');
    var actionName = btn.getAttribute('data-action-name');
    if (!skillId || !actionName) return;
    var actionId = getActionId(skillId, actionName);
    var a = activeActions[actionId];

    if (!a) {
        // Idle → start (from btn — no extra context)
        startAction(skillId, actionName);
        return;
    }
    // Route based on state
    switch (a.state) {
        case 'running':
        case 'waiting':
            if (a.reloadInterrupted || a._isPaused) {
                // Paused or interrupted → open popover with Resume / Stop / View chat
                openRunningPopover(btn, actionId);
            } else {
                // Running → popover with Pause / Stop / View chat (NOT immediate stop)
                openRunningPopover(btn, actionId);
            }
            return;
        case 'stuck':
            openResultPopover(btn, actionId);
            return;
        case 'needs_input':
            openPendingPromptForAction(actionId);
            return;
        case 'needs_permission':
            openPendingApprovalForActionInline(btn, actionId);
            return;
        case 'pr_merged':
        case 'done':
        case 'error':
        case 'stopped':
        // Terminal SUCCESS variants (finished / pr_opened / finished_with_caveat)
        // were added to update_action_state but never routed here — clicking a
        // completed pill in one of those states silently did nothing (the
        // switch fell through). Route them to the result popover exactly like
        // 'done', matching onChatTitleStatePillClick's switch.
        case 'finished':
        case 'pr_opened':
        case 'finished_with_caveat':
            openResultPopover(btn, actionId);
            return;
    }
}

// Running-state control popover: Show chat / Pause or Resume / Stop
function openRunningPopover(btn, actionId) {
    // Capture anchor rect FIRST — required even if we don't close the dropdown,
    // since the row's rect can shift between calls. We INTENTIONALLY do NOT
    // close the jobs dropdown here so the user can pick another row directly.
    var anchorRect = _captureAnchorRect(btn);
    closeResultPopover();
    _hideTooltip();
    var a = activeActions[actionId];
    if (!a) return;
    var isPaused = a._isPaused || a.reloadInterrupted;
    var iconSvg = UI_ICONS[a.icon] || UI_ICONS.spinner;
    var tasksHtml = '';
    if (Array.isArray(a.tasks) && a.tasks.length) {
        tasksHtml = '<div class="action-result-tasks">' +
            a.tasks.map(function(task) {
                if (!task) return ''; // H19b: persisted/broadcast task rows may be null
                var icn = task.status === 'done' ? UI_ICONS.check : (task.status === 'error' ? UI_ICONS.close : (task.status === 'running' ? UI_ICONS.spinner : UI_ICONS.clock));
                return '<div class="action-task status-' + escapeHtml(String(task.status)) + '">' +
                    '<span class="action-task-icon">' + icn + '</span>' +
                    '<span class="action-task-label">' + escapeHtml(task.label) + '</span>' +
                    '</div>';
            }).join('') +
        '</div>';
    }
    var elapsed = a.startedAt ? Math.max(0, Math.floor((Date.now() - a.startedAt) / 1000)) : 0;
    var el = document.createElement('div');
    el.className = 'action-result-popover state-running' + (isPaused ? ' is-paused' : '');
    el.innerHTML =
        '<div class="action-result-header">' +
            '<span class="action-result-icon">' + iconSvg + '</span>' +
            '<div class="action-result-title">' +
                '<div class="action-result-name">' + escapeHtml(a.skillName) + ' — ' + escapeHtml(a.actionName) + '</div>' +
                '<div class="action-result-label">' + t('{label} • {secs}s', { label: escapeHtml(a.label ? t(a.label) : ''), secs: elapsed }) + '</div>' +
            '</div>' +
            '<button class="action-result-close" aria-label="' + escapeHtml(t('Close')) + '" onclick="closeResultPopover()">' + UI_ICONS.close + '</button>' +
        '</div>' +
        tasksHtml +
        '<div class="action-result-footer">' +
            '<button class="action-result-btn subtle" onclick="viewActionChat(\'' + escapeJsString(actionId) + '\');closeResultPopover()" title="' + escapeHtml(t('Show the background chat transcript')) + '">' + UI_ICONS.chat + ' ' + escapeHtml(t('Show chat')) + '</button>' +
            (isPaused
                ? '<button class="action-result-btn primary" onclick="resumeAction(\'' + escapeJsString(actionId) + '\');closeResultPopover()" title="' + escapeHtml(t('Resume')) + '">' + UI_ICONS.play + ' ' + escapeHtml(t('Resume')) + '</button>'
                : '<button class="action-result-btn secondary" onclick="pauseAction(\'' + escapeJsString(actionId) + '\');closeResultPopover()" title="' + escapeHtml(t('Pause')) + '">' + UI_ICONS.pause + ' ' + escapeHtml(t('Pause')) + '</button>'
            ) +
            '<button class="action-result-btn danger" onclick="stopAction(\'' + escapeJsString(actionId) + '\');closeResultPopover()" title="' + escapeHtml(t('Stop')) + '">' + UI_ICONS.stop + ' ' + escapeHtml(t('Stop')) + '</button>' +
        '</div>';
    el.dataset.actionId = actionId;
    el.dataset.popoverType = 'running';
    document.body.appendChild(el);
    _resultPopover = el;
    _positionPopover(el, anchorRect);
    _startRunningPopoverTicker(actionId);
    setTimeout(function() { document.addEventListener('click', _resultPopoverOutside, true); }, 0);
}

// ---- Result popover ----
var _resultPopover = null;

function openResultPopover(btn, actionId) {
    // See openRunningPopover for why we capture the rect before any DOM mutation.
    // We INTENTIONALLY do NOT close the jobs dropdown here — see openRunningPopover.
    var anchorRect = _captureAnchorRect(btn);
    closeResultPopover();
    _hideTooltip();
    var a = activeActions[actionId];
    if (!a) return;
    var iconSvg = UI_ICONS[a.icon] || UI_ICONS.check;
    var tasksHtml = '';
    if (Array.isArray(a.tasks) && a.tasks.length) {
        tasksHtml = '<div class="action-result-tasks">' +
            a.tasks.map(function(task) {
                if (!task) return ''; // H19b: persisted/broadcast task rows may be null
                var icn = task.status === 'done' ? UI_ICONS.check : (task.status === 'error' ? UI_ICONS.close : (task.status === 'running' ? UI_ICONS.spinner : UI_ICONS.clock));
                return '<div class="action-task status-' + escapeHtml(String(task.status)) + '">' +
                    '<span class="action-task-icon">' + icn + '</span>' +
                    '<span class="action-task-label">' + escapeHtml(task.label) + '</span>' +
                    '</div>';
            }).join('') +
        '</div>';
    }
    var outputHtml = '';
    if (a.output && typeof a.output === 'string') {
        // Defensive: some agents accidentally send literal "\n" instead of real
        // newlines (JSON double-escape). Normalize before handing to the markdown
        // renderer so the output reads cleanly either way.
        var normalized = a.output
            .replace(/\\n/g, '\n')
            .replace(/\\t/g, '\t');
        var rendered = (typeof formatContent === 'function') ? formatContent(normalized) : escapeHtml(normalized);
        outputHtml = '<div class="action-result-output markdown-body">' + rendered + '</div>';
    }
    var durationText = '';
    if (a.startedAt && a.updatedAt) {
        var secs = Math.max(1, Math.floor((a.updatedAt - a.startedAt) / 1000));
        durationText = '<div class="action-result-duration">' + t('Took {secs}s', { secs: secs }) + '</div>';
    }
    // For stuck state, show a Resume button
    var extraBtn = '';
    if (a.state === 'stuck') {
        extraBtn = '<button class="action-result-btn primary" onclick="resumeAction(\'' + escapeJsString(actionId) + '\');closeResultPopover()" title="' + escapeHtml(t('Resume')) + '">' + UI_ICONS.play + ' ' + escapeHtml(t('Resume')) + '</button>';
    }
    var el = document.createElement('div');
    el.className = 'action-result-popover state-' + a.state;
    el.innerHTML =
        '<div class="action-result-header">' +
            '<span class="action-result-icon">' + iconSvg + '</span>' +
            '<div class="action-result-title">' +
                '<div class="action-result-name">' + escapeHtml(a.skillName) + ' — ' + escapeHtml(a.actionName) + '</div>' +
                '<div class="action-result-label">' + escapeHtml(a.label ? t(a.label) : '') + '</div>' +
            '</div>' +
            '<button class="action-result-close" aria-label="' + escapeHtml(t('Close')) + '" onclick="closeResultPopover()">' + UI_ICONS.close + '</button>' +
        '</div>' +
        outputHtml +
        tasksHtml +
        durationText +
        '<div class="action-result-footer">' +
            '<button class="action-result-btn subtle" onclick="viewActionChat(\'' + escapeJsString(actionId) + '\');closeResultPopover()" title="' + escapeHtml(t('Show the background chat transcript')) + '">' + UI_ICONS.chat + ' ' + escapeHtml(t('Show chat')) + '</button>' +
            '<button class="action-result-btn secondary" onclick="dismissAction(\'' + escapeJsString(actionId) + '\');closeResultPopover()">' + escapeHtml(t('Dismiss')) + '</button>' +
            extraBtn +
        '</div>';
    el.dataset.actionId = actionId;
    el.dataset.popoverType = 'result';
    document.body.appendChild(el);
    _resultPopover = el;
    _positionPopover(el, anchorRect);
    setTimeout(function() {
        document.addEventListener('click', _resultPopoverOutside, true);
    }, 0);
}

function _resultPopoverOutside(e) {
    if (!_resultPopover) return;
    if (_resultPopover.contains(e.target)) return;
    // Don't close the popover when the user clicks inside an open jobs dropdown
    // — they may be picking another row, which will replace the popover anyway.
    var dropdowns = document.querySelectorAll('.jobs-dropdown');
    for (var i = 0; i < dropdowns.length; i++) {
        if (dropdowns[i].style.display === 'block' && dropdowns[i].contains(e.target)) return;
    }
    closeResultPopover();
}

function closeResultPopover() {
    if (_runningPopoverTimer) { clearInterval(_runningPopoverTimer); _runningPopoverTimer = null; }
    if (_resultPopover && _resultPopover.parentNode) _resultPopover.parentNode.removeChild(_resultPopover);
    _resultPopover = null;
    document.removeEventListener('click', _resultPopoverOutside, true);
}

// ---- Live-refresh open action popover when the underlying state changes ----
// Without this, clicking a running pill would freeze the popover at its initial
// snapshot — tasks, label, elapsed time, even state transitions (running→done)
// would silently go stale until the user clicked the pill twice. We tag every
// popover with data-action-id + data-popover-type at open time so the listener
// can detect a match cheaply and rebuild in place.
var _runningPopoverTimer = null;

function _findActionAnchor(actionId) {
    // Prefer a button inside the open jobs dropdown row (matches how the popover
    // was anchored originally), else any visible action button for this action.
    var dd = (typeof _getOpenJobsDropdown === 'function') ? _getOpenJobsDropdown() : null;
    if (dd) {
        var row = dd.querySelector('.jobs-dropdown-row[data-action-id="' + actionId + '"]');
        if (row) return row;
    }
    var a = activeActions[actionId];
    if (!a) return null;
    var btns = document.querySelectorAll('.action-btn[data-skill-id="' + a.skillId + '"][data-action-name="' + a.actionName + '"]');
    for (var i = 0; i < btns.length; i++) {
        if (btns[i].offsetParent !== null) return btns[i];
    }
    return btns[0] || null;
}

function _refreshOpenActionPopover(actionId) {
    if (!_resultPopover) return;
    if (_resultPopover.dataset.actionId !== actionId) return;
    var a = activeActions[actionId];
    if (!a) { closeResultPopover(); return; }
    // Skip needs_input — it routes to a separate prompt popup, not _resultPopover.
    if (a.state === 'needs_input') { closeResultPopover(); return; }
    var anchor = _findActionAnchor(actionId);
    // Re-open via the same routing onActionButtonClick uses. Each open*
    // function calls closeResultPopover() first, so the previous popover is
    // torn down (incl. its ticker) before the new one is built.
    if (a.state === 'running' || a.state === 'waiting') { openRunningPopover(anchor, actionId); return; }
    if (a.state === 'needs_permission') { openPendingApprovalForActionInline(anchor, actionId); return; }
    // stuck / done / error / stopped
    openResultPopover(anchor, actionId);
}

// 1-second ticker — updates elapsed time on the running popover label without
// rebuilding the whole DOM (avoids flicker, preserves any text selection).
function _startRunningPopoverTicker(actionId) {
    if (_runningPopoverTimer) { clearInterval(_runningPopoverTimer); _runningPopoverTimer = null; }
    _runningPopoverTimer = setInterval(function() {
        if (!_resultPopover || _resultPopover.dataset.popoverType !== 'running' || _resultPopover.dataset.actionId !== actionId) {
            clearInterval(_runningPopoverTimer); _runningPopoverTimer = null; return;
        }
        var a = activeActions[actionId];
        if (!a) { clearInterval(_runningPopoverTimer); _runningPopoverTimer = null; return; }
        var labelEl = _resultPopover.querySelector('.action-result-label');
        if (labelEl) {
            var ela = a.startedAt ? Math.max(0, Math.floor((Date.now() - a.startedAt) / 1000)) : 0;
            labelEl.textContent = t('{label} • {secs}s', { label: a.label ? t(a.label) : '', secs: ela });
        }
    }, 1000);
}

// Always close tooltip before opening a popover — avoids stacked fixed elements on the button.

function _hideTooltip() {
    if (_actionTooltipTimer) { clearInterval(_actionTooltipTimer); _actionTooltipTimer = null; }
    if (_actionTooltipEl && _actionTooltipEl.parentNode) {
        _actionTooltipEl.parentNode.removeChild(_actionTooltipEl);
        _actionTooltipEl = null;
    }
}

// Tooltip — shows label + task list + (for running) elapsed time.
var _actionTooltipEl = null;
var _actionTooltipTimer = null;

function onActionButtonHover(btn) {
    clearInterval(_actionTooltipTimer);
    showActionTooltip(btn);
    // Update tooltip every second while hovered (to animate elapsed time)
    _actionTooltipTimer = setInterval(function() { showActionTooltip(btn); }, 1000);
}

function onActionButtonLeave() {
    clearInterval(_actionTooltipTimer);
    if (_actionTooltipEl && _actionTooltipEl.parentNode) {
        _actionTooltipEl.parentNode.removeChild(_actionTooltipEl);
    }
    _actionTooltipEl = null;
}

function showActionTooltip(btn) {
    var skillId = btn.getAttribute('data-skill-id');
    var actionName = btn.getAttribute('data-action-name');
    if (!skillId || !actionName) return;
    var actionId = getActionId(skillId, actionName);
    var a = activeActions[actionId];

    // Skip tooltip when idle — the button label is already visible on the button itself.
    if (!a) return;

    var html = '';
    if (a && Array.isArray(a.tasks) && a.tasks.length) {
        html += '<div class="action-tooltip-tasks">' +
            a.tasks.map(function(task) {
                if (!task) return ''; // H19b: persisted/broadcast task rows may be null
                var icn = task.status === 'done' ? UI_ICONS.check :
                          task.status === 'error' ? UI_ICONS.close :
                          task.status === 'running' ? UI_ICONS.spinner :
                          UI_ICONS.clock;
                return '<div class="action-task status-' + escapeHtml(String(task.status)) + '">' +
                    '<span class="action-task-icon">' + icn + '</span>' +
                    '<span class="action-task-label">' + escapeHtml(task.label) + '</span>' +
                    '</div>';
            }).join('') +
        '</div>';
    } else if (a.state === 'running') {
        var elapsed = Math.floor((Date.now() - a.startedAt) / 1000);
        html += '<div class="action-tooltip-label">' + t('{label} • {secs}s', { label: escapeHtml(a.label ? t(a.label) : t('Running…')), secs: elapsed }) + '</div>';
    } else {
        html += '<div class="action-tooltip-label">' + escapeHtml(a.label ? t(a.label) : actionName) + '</div>';
    }

    if (!_actionTooltipEl) {
        _actionTooltipEl = document.createElement('div');
        _actionTooltipEl.className = 'action-tooltip';
        document.body.appendChild(_actionTooltipEl);
    }
    _actionTooltipEl.innerHTML = html;
    // Position below the button, clamped to viewport
    var rect = btn.getBoundingClientRect();
    var ttRect = _actionTooltipEl.getBoundingClientRect();
    var left = Math.max(6, Math.min(window.innerWidth - ttRect.width - 6, rect.left + rect.width / 2 - ttRect.width / 2));
    var top = rect.bottom + 6;
    if (top + ttRect.height > window.innerHeight - 6) {
        top = rect.top - ttRect.height - 6;
    }
    // Rule 10 (i18n): anchor the tooltip on its inline-start edge (left in LTR, right in RTL).
    // The element is reused across hover ticks, so clear the other side.
    if (typeof i18nDir === 'function' && i18nDir() === 'rtl') { _actionTooltipEl.style.left = ''; _actionTooltipEl.style.right = (window.innerWidth - left - ttRect.width) + 'px'; }
    else { _actionTooltipEl.style.right = ''; _actionTooltipEl.style.left = left + 'px'; }
    _actionTooltipEl.style.top = top + 'px';
}

// ---------- "Needs input" / "Needs permission" integration ----------
// These are set by prompt_user and tool-approval when they detect a
// background chat. Clicking the button opens the pending popup.

function setActionNeedsInput(actionId, promptId) {
    var a = activeActions[actionId];
    if (!a) return;
    // Stash the agent-set label/icon so we can restore them when the user
    // submits the prompt — otherwise the running state shows a generic
    // "Running…" instead of the contextual label the agent had set.
    if (a.state !== 'needs_input') {
        a._labelBeforeBlock = a.label;
        a._iconBeforeBlock = a.icon;
    }
    a.state = 'needs_input';
    a.icon = 'bell';
    a.label = N_('Input needed');
    a.needsInputPromptId = promptId;
    a.updatedAt = Date.now();
    persistActionState(actionId);
    notifyActionStateChanged(actionId);
}

function clearActionNeedsInput(actionId) {
    var a = activeActions[actionId];
    if (!a) return;
    if (a.state === 'needs_input') {
        a.state = 'running';
        a.icon = a._iconBeforeBlock || 'spinner';
        a.label = a._labelBeforeBlock || N_('Running…');
        delete a._labelBeforeBlock;
        delete a._iconBeforeBlock;
    }
    a.needsInputPromptId = null;
    a.updatedAt = Date.now();
    persistActionState(actionId);
    notifyActionStateChanged(actionId);
}

function setActionNeedsPermission(actionId, approvalRef) {
    var a = activeActions[actionId];
    if (!a) return;
    if (a.state !== 'needs_permission') {
        a._labelBeforeBlock = a.label;
        a._iconBeforeBlock = a.icon;
    }
    a.state = 'needs_permission';
    a.icon = 'lock';
    a.label = N_('Approval needed');
    a.needsApprovalRef = approvalRef;
    a.updatedAt = Date.now();
    persistActionState(actionId);
    notifyActionStateChanged(actionId);
}

function clearActionNeedsPermission(actionId) {
    var a = activeActions[actionId];
    if (!a) return;
    if (a.state === 'needs_permission') {
        a.state = 'running';
        a.icon = a._iconBeforeBlock || 'spinner';
        a.label = a._labelBeforeBlock || N_('Running…');
        delete a._labelBeforeBlock;
        delete a._iconBeforeBlock;
    }
    a.needsApprovalRef = null;
    a.updatedAt = Date.now();
    persistActionState(actionId);
    notifyActionStateChanged(actionId);
}

function openPendingPromptForAction(actionId) {
    var a = activeActions[actionId];
    if (!a || !a.needsInputPromptId) return;
    if (typeof openBackgroundPromptPopup === 'function') {
        openBackgroundPromptPopup(a.chatId, a.needsInputPromptId);
    }
}

// ---------- Results view (completed action) ----------

function openActionResults(actionId) {
    var a = activeActions[actionId];
    if (!a) return;
    // Reveal the background chat from the list and open it. DO NOT auto-dismiss —
    // PM may want the button to stay until they explicitly dismiss it from the jobs dropdown.
    if (typeof selectChat === 'function' && chats[a.chatId]) {
        chats[a.chatId]._revealed = true;
        // Persist the reveal flag in case selectChat fails or the user navigates away
        // before saveChatsToStorage is called from inside selectChat.
        if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
        selectChat(a.chatId);
    }
    closeJobsDropdown();
}

// ---------- Jobs badge (header) ----------

function getActiveActionsList() {
    return Object.keys(activeActions).map(function(id) { return activeActions[id]; })
        .sort(function(a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
}

// Currently-running chats that are NOT already represented by an active action
// row (action chats live in the 'Active Actions' section) and are NOT the chat
// the user is already focused on. Source of truth is the in-memory runningChatIds
// map (core/030-config.js), kept live in the panel by the worker->page bridge
// (045-agent-port-bridge-page.js).
// How long a chat lingers under "Active Chats" after its run stops, so a chat
// that just finished streaming doesn't vanish from the badge instantly.
var ACTIVE_CHAT_LINGER_MS = 5 * 60 * 1000; // 5 minutes
// (REMOVED) RECENT_CHAT_WINDOW_MS -- the old "chats younger than 2 h always show
// under Active Chats, even when idle and already seen" rule. It was only ever
// half-applied: getActiveChatsList() admitted such chats, but the Active
// section's re-filter dropped every one of them again, so no card was ever
// rendered for it. This panel is a RUN MONITOR, so an idle, already-read
// 90-minute-old chat is NOT live work -- the rule is deleted rather than
// honoured. See getActiveChatsList() step 4.
// Hard age cap on the UNREAD rule (_isChatUnseen). "Active Chats" is a RUN
// MONITOR, not an inbox: an unread chat nobody has opened for a whole day is no
// longer live work, so it stops holding a slot under Active and is reached from
// Completed Today / History instead.
var UNSEEN_CHAT_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
// Age cap on FAILED / BLOCKED chats (classifier key 'error' or 'stuck'). An
// errored or stuck chat whose last activity is older than this is abandoned
// work, not something the run monitor should keep surfacing: it drops out of
// "Active chats" (header pill, jobs dropdown, home panel, expand modal) but the
// chat itself is untouched and stays reachable from History / Pinned.
// See _isStaleFailedChat().
var STALE_FAILED_CHAT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
// Max cards rendered per HISTORICAL bucket in the shared Active-chats surfaces
// (_jobsExpandBuckets -> expand modal + home panel). Active is deliberately
// UNCAPPED -- it is the run monitor, so every live/blocked run must be visible.
// Completed Today and Pinned grow without bound, so they are truncated and the
// remainder is disclosed as a muted "+N more" in the section head.
var JOBS_BUCKET_MAX = 20;
// THE ONE definition of which _homeChatFilterKey() keys put a chat in the run
// monitor's "Active" section. _homeChatFilterKey is the SINGLE classifier for
// this whole surface: _jobsExpandBuckets() buckets by it, _homeChatsFilterBarHtml()
// counts the pills from the SAME per-render key map, and _homeChatsApplyFilter()
// filters on it -- so the "Active" header and the pill counts cannot disagree.
// PRODUCT DECISION (run monitor):
//   'active' -- live work: streaming, running sub-agents, still inside the
//               ACTIVE_CHAT_LINGER_MS linger window, or finished-but-unread
//               (<= UNSEEN_CHAT_MAX_AGE_MS). Obviously in.
//   'stuck'  -- IN, deliberately: a run blocked on a tool approval, a
//               prompt_user form, an agent 'stuck'/'needs_input' card, or the
//               user's own Pause is the single most urgent thing a run monitor
//               can show -- it is the only state where the run cannot advance
//               without the user. Hiding it under "Completed Today" would make
//               the monitor silently stall. (Argument against: it is not
//               literally executing. Rejected -- "in flight" for a monitor means
//               "not finished", and a blocked run is emphatically not finished.)
//   'error'  -- IN: an unresolved failed run is open work needing triage; see
//               getActiveChatsList() step 8. Both 'error' and 'stuck' age out
//               after STALE_FAILED_CHAT_MAX_AGE_MS (7 d) idle (_isStaleFailedChat).
//   NOT in: 'done', 'pr_opened', 'pr_merged' -- finished runs. They live in
//   Completed Today / Pinned. Because those three keys are excluded here, the
//   "Done" / "PR opened" / "PR merged" pills can never count a chat that is
//   rendered under the Active header (the bug this replaced).
var HOME_ACTIVE_SECTION_KEYS = { active: true, stuck: true, error: true };
// chatId -> finishedAt (ms). Populated by markChatRecentlyFinished() from the
// runFinished / runCrashed handlers (app/036-agent-event-handlers-page.js).
var _recentlyFinishedChats = {};

// True only when the user is genuinely LOOKING at this chat: it is the focused
// chat AND the chat view is the active view. On home/history/settings/dashboard
// views currentChatId still points at the last-opened chat, but the user cannot
// see its messages — activity/finishes there must count as UNSEEN (bell + bold),
// mirroring noteChatFinishedUnseen (ui/165-finished-chat-badge.js). Before this
// check, a chat finishing while the user sat on the Home view (e.g. watching the
// expanded jobs modal) was stamped 'seen' via the bare currentChatId comparison,
// so its card/row never showed the bell in real time.
function _isChatViewFocused(chatId) {
    if (typeof currentChatId === 'undefined' || chatId !== currentChatId) return false;
    if (typeof currentView !== 'undefined' && currentView !== 'chat') return false;
    // UNREAD-MISS: being ON the chat view is not enough — the user can't see
    // the chat when the panel tab is hidden or the window lost focus (side
    // panels stay document-visible on window switch, so check hasFocus too —
    // same away-rule as isUserAwayFromPanel in
    // ui/220-notification-system.js). Without this, activity landing
    // while the user is in another tab/window re-stamped lastViewedAt via
    // markChatActivity's focused branch, so the chat NEVER read as unread
    // (no bold title in the jobs rows) even though the user never saw it.
    if (typeof document !== 'undefined') {
        if (document.hidden) return false;
        if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false;
    }
    return true;
}

// Helper for renderers: is this chat actually streaming right now (vs lingering)?
function isChatActivelyRunning(chatId) {
    return !!(typeof runningChatIds !== 'undefined' && runningChatIds && runningChatIds[chatId]);
}

// chatId -> true while that chat's AFTER-RESPONSE HOOKS (auto-title / tldr /
// links) are running as a silent hook run. Maintained by the silentHookState
// handler (app/036-agent-event-handlers-page.js). From the user's point of
// view the chat is DONE the moment its visible answer landed — the hook run
// re-sets runningChatIds for a couple of seconds, which used to keep the jobs
// rows in "Running…" (no bell) while the pill bell was already lit. Display
// predicates below subtract this so the row bell shows immediately.
var _silentHookChats = {};
function _isChatInSilentHook(chatId) {
    return !!(chatId && _silentHookChats[chatId]);
}

// Should this chat be DISPLAYED as running? Shared by the header pill and the
// row state so they cannot disagree. Pause wins: sub-agents paused with their
// parent keep rec.state 'running', and the loop flag outlives the abort window.
function _isChatShownRunning(chatId) {
    if (typeof isChatPaused === 'function' && isChatPaused(chatId)) return false;
    return (isChatActivelyRunning(chatId) && !_isChatInSilentHook(chatId)) || chatHasRunningSubAgents(chatId);
}

// True when a chat finished within the last ACTIVE_CHAT_LINGER_MS and so should
// keep showing under "Active Chats" (the running list) instead of immediately
// dropping into Completed Today the instant its run ends.
function _isChatLingering(chatId) {
    var finishedAt = _recentlyFinishedChats[chatId];
    // Fall back to the PERSISTED finish stamp (lastResponseAt) when the in-memory
    // map has no entry. That map is per-page-session, so after a panel reload — or
    // for a finish the page never received a runFinished event for (SW reconnect
    // flap) — it is empty, which is exactly why a just-finished chat sometimes
    // failed to keep showing under Active Chats. lastResponseAt is saved to storage
    // at finish time, so it survives reloads and makes the 5-minute linger reliable.
    if (!finishedAt) {
        var c = (typeof chats !== 'undefined') ? chats[chatId] : null;
        if (c && !c.isBackground && !c.isSubAgent && c.lastResponseAt) finishedAt = c.lastResponseAt;
    }
    return !!(finishedAt && (Date.now() - finishedAt) <= ACTIVE_CHAT_LINGER_MS);
}

// True when this chat has a FINISHED response the user hasn't opened yet (an
// "unread" chat). Such a chat keeps showing under "Active Chats" past the
// 5-minute linger window — but only while its last activity is younger than
// UNSEEN_CHAT_MAX_AGE_MS (24 h). This surface is a RUN MONITOR, not an inbox:
// an unread chat nobody has opened for a whole day is no longer live work, so it
// ages out of Active on its own (and stays reachable from Completed Today /
// History). Viewing it earlier (which sets lastViewedAt) clears the flag too.
// Mirrors the 'unseen' branch of _jobsChatState. Scoped to regular user chats:
// background Action chats live in their own strip and sub-agents in Workers, so
// they never qualify here (keeps them out of Active and unaffected in
// Completed Today).
function _isChatUnseen(chatId) {
    var c = (typeof chats !== 'undefined') ? chats[chatId] : null;
    if (!c || c.isBackground || c.isSubAgent) return false;
    // Running / approval-blocked chats are handled by isChatBusy; this predicate
    // is only about an idle chat with an unread response.
    if (typeof isChatBusy === 'function' && isChatBusy(chatId)) return false;
    var _lastAct = Math.max(c.lastResponseAt || 0, c.lastActivityAt || 0);
    // A chat handed off via "continue in a new chat": the SW's finished stamp
    // of the handoff-summary run can land after the handoff's lastViewedAt —
    // that run's activity is never unread; activity after any later user row
    // ("Send here anyway") is, immediately (run identity, ui/165).
    if (_isContinuedHandoffTs(c, _lastAct)) return false;
    // 24 h age cap (UNSEEN_CHAT_MAX_AGE_MS): a stale unread chat stops holding a
    // slot in the run monitor. Measured from the last ACTIVITY (not lastViewedAt),
    // so re-opening an old chat can never revive it as "unread".
    if (!_lastAct || (Date.now() - _lastAct) > UNSEEN_CHAT_MAX_AGE_MS) return false;
    return !!(_lastAct > (c.lastViewedAt || 0) && !_isChatViewFocused(chatId));
}

// True when this chat sits in an UNRESOLVED FAILED state: its last run ended
// with an API error (chats[id]._lastApiError — set by the runCrashed/apiError
// handler in app/036-agent-event-handlers-page.js, cleared on retry, on the
// next run start, and by dismissChatNotifications/dismissChatFromJobs). Such a
// chat is still open work the user needs to triage, so it must keep showing
// under "Active Chats" regardless of age or seen-state — and UNLIKE the unread
// rule, which ages out after UNSEEN_CHAT_MAX_AGE_MS, an errored chat stays
// until the error is retried, cleared, or dismissed -- or until it has been
// idle for STALE_FAILED_CHAT_MAX_AGE_MS (7 days, see _isStaleFailedChat).
// Same scoping as _isChatUnseen: background Action chats and sub-agents have
// their own surfaces and never qualify here.
function _isChatErrored(chatId) {
    var c = (typeof chats !== 'undefined') ? chats[chatId] : null;
    if (!c || c.isBackground || c.isSubAgent) return false;
    if (!c._lastApiError) return false;
    // Success outranks a stale error: a chat whose progress card reached a
    // terminal-SUCCESS state (done / finished / pr_opened / pr_merged /
    // finished_with_caveat) demonstrably recovered from whatever transient API
    // error was stamped mid-run (_lastApiError survives until the NEXT run
    // start), so it must not read as errored. This predicate is the ONE shared
    // error derivation for the card dot/left-border (_jobsChatState), the
    // header "Active chats" pill (renderJobsBadge), the Active dropdown row
    // (_cErr) and the home filter (_homeChatFilterKey) — funnel any new error
    // surface through here so they can never disagree.
    var prog = null;
    try { prog = (typeof getChatProgressStateFor === 'function') ? getChatProgressStateFor(chatId) : null; } catch (e) {}
    var st = prog && prog.state;
    if (st && st !== 'error' && isTerminalProgressState(st)) return false;
    return true;
}

// Last-activity stamp used by the stale-failed age cap: the newest of the
// persisted activity stamps (lastResponseAt / lastActivityAt / updatedAt),
// falling back to the creation time (createdAt, or the id-embedded stamp) for
// legacy chats that never recorded activity. 0 = unknown age.
function _chatLastActivityTs(c) {
    if (!c) return 0;
    var last = Math.max(c.lastResponseAt || 0, c.lastActivityAt || 0, c.updatedAt || 0);
    return last || _chatCreatedTs(c);
}

// True when this chat is ERRORED or STUCK (THE classifier _homeChatFilterKey
// says 'error' or 'stuck' -- i.e. _lastApiError / an 'error' card, or an
// approval / prompt / stuck / needs_input / needs_permission card / user Pause)
// AND its last activity is older than STALE_FAILED_CHAT_MAX_AGE_MS (7 days).
// Such a chat is kept OUT of every Active-chats surface: getActiveChatsList()
// (header pill, jobs dropdown, home panel + expand modal population) and
// _isChatInActiveSection(). A chat that is genuinely running (own loop or a
// running sub-agent) is never stale. Unknown age (no stamps) is not stale.
// `key` is an optional precomputed _homeChatFilterKey() result.
function _isStaleFailedChat(chatId, now, key) {
    var c = (typeof chats !== 'undefined') ? chats[chatId] : null;
    if (!c) return false;
    var last = _chatLastActivityTs(c);
    if (!last) return false;
    // Cheap age test first, so the O(messages) classifier only runs for old chats.
    if (((now || Date.now()) - last) <= STALE_FAILED_CHAT_MAX_AGE_MS) return false;
    if (isChatActivelyRunning(chatId) || chatHasRunningSubAgents(chatId)) return false;
    var k = key;
    if (k === undefined) { try { k = _homeChatFilterKey(chatId); } catch (e) { return false; } }
    return k === 'error' || k === 'stuck';
}

// True when the chat has ANY activity (finished response OR mid-run event —
// assistant message, tool call, error, approval request…) newer than the
// user's last view. This is the 'unread email' predicate for BOLD rows: unlike
// _isChatUnseen it deliberately ignores running/error state — a chat producing
// output while the user is away must read as unread until they open it.
function _chatHasUnseenActivity(chatId) {
    var c = (typeof chats !== 'undefined') ? chats[chatId] : null;
    if (!c || c.isBackground || c.isSubAgent) return false;
    if (_isChatViewFocused(chatId)) return false;
    var last = Math.max(c.lastResponseAt || 0, c.lastActivityAt || 0);
    if (_isContinuedHandoffTs(c, last)) return false; // handoff-summary activity: never unread
    return !!(last && last > (c.lastViewedAt || 0));
}

// Handoff guard (ui/165 isContinuedHandoffActivity): true when the old chat's
// activity is the "continue in a new chat" handoff run's own (its latest
// non-hook user row is still the handoff request); `ts` only matters for
// message-evicted skeletons (timestamp fallback).
function _isContinuedHandoffTs(c, ts) {
    if (!c || !c.continuedTo) return false;
    return (typeof isContinuedHandoffActivity === 'function') ? isContinuedHandoffActivity(c, ts) : true;
}

// Stamp user-visible activity on a chat. Called from the page-side agent event
// handlers (036-agent-event-handlers-page.js) for anything that lands on a chat:
// assistant messages, tool calls, injected user messages, errors, parked
// approvals, run starts/crashes. If the user is NOT viewing the chat, the stamp
// flips it to 'unread' (bold in the jobs lists) until they open it. The focused
// chat sees its own activity, so its lastViewedAt is refreshed instead. Silent
// after-response hooks (auto title/tldr) are invisible work, not new activity.
function markChatActivity(chatId) {
    if (!chatId) return;
    var c = (typeof chats !== 'undefined') ? chats[chatId] : null;
    if (!c || c.isBackground || c.isSubAgent) return;
    if (typeof _isChatInSilentHook === 'function' && _isChatInSilentHook(chatId)) return;
    var now = Date.now();
    if (_isChatViewFocused(chatId)) {
        // watching — seen as it happens (FLUX-4C: rides the chat-meta lane;
        // the SW persists + panels converge, any-panel-latest-wins)
        if (typeof dispatchChatMeta === 'function') dispatchChatMeta(chatId, { lastViewedAt: now });
        return;
    }
    var wasUnread = _chatHasUnseenActivity(chatId);
    // FLUX-4C: computed BEFORE the dispatch — the optimistic replica apply
    // inside dispatchChatMeta would otherwise flip the unread predicate.
    if (typeof dispatchChatMeta === 'function') dispatchChatMeta(chatId, { lastActivityAt: now });
    if (wasUnread) return; // already bold — no repaint churn per event
    try { if (typeof renderJobsBadge === 'function') renderJobsBadge(); } catch (e) {}
    try {
        var _jdAct = (typeof _getOpenJobsDropdown === 'function') ? _getOpenJobsDropdown() : null;
        if (_jdAct && typeof renderJobsDropdown === 'function') renderJobsDropdown(_jdAct);
    } catch (e) {}
}

// True when this chat (as root or direct parent) still owns a sub-agent that is
// running, even though the chat's OWN agent loop has stopped. Such a chat is not
// finished — its workers are still producing results — so it must stay under
// Active Chats and out of Recent/Done/Completed Today.
function chatHasRunningSubAgents(chatId) {
    if (!chatId || typeof _subAgents === 'undefined' || !_subAgents) return false;
    for (var _said in _subAgents) {
        var _sr = _subAgents[_said];
        if (!_sr || _sr.state !== 'running') continue;
        if (_sr.root_chat_id === chatId || _sr.parent_chat_id === chatId) return true;
    }
    return false;
}

// Broader "busy" predicate for the jobs dropdown's Active-vs-Done classification:
// a chat counts as active when its own loop is streaming, OR a sub-agent it owns
// is still running, OR it is blocked on a pending tool-approval (it needs the
// user). Used so none of those three cases is mislabelled "completed".
function isChatBusy(chatId) {
    if (isChatActivelyRunning(chatId)) return true;
    if (chatHasRunningSubAgents(chatId)) return true;
    if (typeof chatHasPendingApproval === 'function' && chatHasPendingApproval(chatId)) return true;
    return false;
}

// Called when a chat's run ends. Stamps the finish time so the chat keeps
// showing under "Active Chats" for ACTIVE_CHAT_LINGER_MS, then schedules a
// badge/dropdown refresh to drop it when the window expires.
function markChatRecentlyFinished(chatId) {
    if (!chatId) return;
    var c = (typeof chats !== 'undefined') ? chats[chatId] : null;
    // Only linger regular user chats. Action chats live under "Active Actions"
    // (with their own result popover) and sub-agent chats have the Workers
    // strip — lingering those would clutter the badge.
    if (c && (c.isBackground || c.isSubAgent)) return;
    // Stamp the response time — drives the 'unseen last response' rule in
    // getActiveChatsList(). If the user is currently looking at this chat the
    // response counts as seen immediately.
    if (c) {
        // MONOTONIC (phase-2 follow-up 2): the service worker also stamps this
        // field (worker/100-agent-event-broadcast.js _swStampChatFinished), so if
        // the two ever land out of order the later, smaller value must not move
        // the finish time backwards -- that would shorten the linger window and
        // the unread age cap.
        // FLUX-4C: the four stamps below ride the chat-meta lane in ONE
        // dispatch — the SW applies max-wins for the timestamps (monotonic
        // vs its own _swStampChatFinished twin), persists, and converges
        // every panel.
        var _mcrfFields = { lastResponseAt: Date.now() };
        // HIST-RECENCY: `updatedAt` was read by the history UI but never
        // written anywhere — stamp it beside every lastResponseAt write (the
        // SW twin is worker/100-agent-event-broadcast.js _swStampChatFinished).
        // Monotonic for the same dual-writer reason as lastResponseAt.
        _mcrfFields.updatedAt = Date.now();
        // A re-run un-hides a chat the user previously removed from the jobs list.
        // Cleared to an explicit `false`, NOT deleted (phase-2 follow-up 1,
        // re-based on FLUX-4C): dispatchChatMeta drops `undefined` fields from
        // the dispatch entirely, so a delete would be a lane no-op and the
        // stored `true` would win straight back on the next hydration. A
        // defined `false` rides the lane (flags are last-dispatch-wins in the
        // SW), and every reader tests truthiness (`if (c._jobsHidden &&
        // !c.pinned)`), so behaviour is unchanged locally while the un-hide
        // is durable SW-side.
        _mcrfFields._jobsHidden = false;
        if (_isChatViewFocused(chatId)) _mcrfFields.lastViewedAt = Date.now();
        if (typeof dispatchChatMeta === 'function') dispatchChatMeta(chatId, _mcrfFields);
    }
    _recentlyFinishedChats[chatId] = Date.now();
    setTimeout(function() {
        var finishedAt = _recentlyFinishedChats[chatId];
        if (!finishedAt) return;
        // Re-stamped by a newer finish (chat ran again) — let the newer timer win.
        if (Date.now() - finishedAt < ACTIVE_CHAT_LINGER_MS) return;
        delete _recentlyFinishedChats[chatId];
        try { if (typeof renderJobsBadge === 'function') renderJobsBadge(); } catch (e) {}
        try {
            var jd = (typeof _getOpenJobsDropdown === 'function') ? _getOpenJobsDropdown() : null;
            if (jd && typeof renderJobsDropdown === 'function') renderJobsDropdown(jd);
        } catch (e) {}
    }, ACTIVE_CHAT_LINGER_MS + 250);
}

// Newest-activity stamp for a chat: the latest of its last response, its last
// recorded activity, and its creation time. No longer drives the Active Chats
// ORDER (see _chatCreatedTs below) -- kept for the _progressStateMemo
// invalidation key, where "something happened" is exactly the right signal.
function _chatActivityTs(c) {
    if (!c) return 0;
    return Math.max(c.lastResponseAt || 0, c.lastActivityAt || 0, c.createdAt || 0);
}

// Creation stamp for a chat: drives the Active Chats ORDER (home panel, jobs
// dropdown, expand modal). Creation time is IMMUTABLE, so rows keep a stable
// position instead of re-shuffling every time a chat streams a response
// (activity-order made the list jump around under the pointer). Chats created
// before createdAt was stamped fall back to the timestamp embedded in the id
// ('chat_<Date.now()>_<rand>'), then 0 (sorts to the bottom).
function _chatCreatedTs(c) {
    if (!c) return 0;
    if (c.createdAt) return c.createdAt;
    var m = /^chat_(\d+)_/.exec(c.id || '');
    return m ? parseInt(m[1], 10) : 0;
}

// #743 PERF: memo for getActiveChatsList() pass 9. getChatProgressStateFor is a
// full O(messages) walk (collectAllActionUpdates), and pass 9 ran it over EVERY
// chat on EVERY getActiveChatsList() call — which the home panel polls ~2×/sec.
// Keyed per chat on what actually changes the derived state: a newly executed
// tool call appends a role:'tool' row (messages.length bumps), activity stamps
// move (_chatActivityTs), and markChatPrMerged flips progressStateOverride.
// Module-local and bounded: one tiny entry per live chat id; entries for
// deleted chats are dropped in the pass itself.
var _progressStateMemo = {};

function getActiveChatsList() {
    var actionChatIds = {};
    getActiveActionsList().forEach(function(a){ if (a && a.chatId) actionChatIds[a.chatId] = true; });
    var out = [];
    var seen = {};
    // NOTE: we intentionally DO NOT exclude currentChatId. The badge is a
    // truthful "active chats" indicator, so the chat you're currently viewing
    // shows here while it streams, and a previous chat still streaming after
    // you hit New Chat / switch away shows too. (The old exclusion hid the
    // current chat by design, which made the group look permanently empty for
    // users whose only concurrency is the chat they're in.)
    function consider(cid) {
        if (seen[cid]) return;
        if (actionChatIds[cid]) return;                 // already shown under Active Actions
        var c = (typeof chats !== 'undefined') ? chats[cid] : null;
        if (!c) return;
        // Mirror markChatRecentlyFinished()'s linger guard: Action chats live under
        // "Active Actions" and sub-agent chats live in the Workers strip, so neither
        // belongs in the "Active Chats" group. Without this, every running sub-agent
        // chat (mirrored into runningChatIds by the port bridge) double-counts the
        // badge and surfaces cryptic background/sub transcripts. Regular background
        // user chats are NOT flagged isBackground, so this does not hide them.
        if (c.isSubAgent || c.isBackground) return;
        // Honor an explicit 'remove from list' (dismissChatFromJobs) even while the
        // chat is running; pinned chats are never hidden.
        if (c._jobsHidden && !c.pinned) return;
        // Errored / stuck chats idle for > STALE_FAILED_CHAT_MAX_AGE_MS (7 days)
        // are abandoned work: keep them out of every Active surface.
        if (_isStaleFailedChat(cid)) return;
        seen[cid] = true;
        out.push(c);
    }
    // 1) Currently-running chats.
    if (typeof runningChatIds !== 'undefined' && runningChatIds) {
        Object.keys(runningChatIds).forEach(function(cid) {
            if (runningChatIds[cid]) consider(cid);
        });
    }
    // 2) Recently-finished chats still inside the linger window. Scan ALL chats
    //    via _isChatLingering (not just the in-memory _recentlyFinishedChats map)
    //    so a finish whose in-memory stamp was lost to a panel reload — but whose
    //    persisted lastResponseAt is still within the window — keeps lingering
    //    under Active Chats instead of intermittently disappearing.
    if (typeof chats !== 'undefined' && chats) {
        Object.keys(chats).forEach(function(cid) {
            if (_isChatLingering(cid)) consider(cid);
        });
    }
    // 3) Chats the user hasn't caught up on (a response arrived after they last
    //    viewed the chat — the chat in focus is always 'seen'). Routed through
    //    the SHARED _isChatUnseen() predicate instead of a private inline copy,
    //    so this population (header badge + jobs dropdown) and the Active
    //    *section* now age unread chats out at the same 24 h boundary
    //    (UNSEEN_CHAT_MAX_AGE_MS) rather than disagreeing by design.
    // 4) (REMOVED) "younger than RECENT_CHAT_WINDOW_MS" — see the tombstone at
    //    the constant. It admitted idle, already-read chats that the Active
    //    section then dropped, i.e. it only ever inflated the badge. A run
    //    monitor does not list read, idle work, so it is deleted, not honoured.
    if (typeof chats !== 'undefined' && chats) {
        Object.keys(chats).forEach(function(cid) {
            var c = chats[cid];
            if (!c || !_actChatMsgN(c)) return; // cold-chat eviction: skeleton count
            if (_isChatUnseen(cid)) consider(cid);
        });
    }
    // 5) Chats whose own agent loop has stopped but that still own a running
    //    sub-agent — keep them under Active Chats until their workers finish.
    if (typeof _subAgents !== 'undefined' && _subAgents) {
        Object.keys(_subAgents).forEach(function(_said) {
            var _sr = _subAgents[_said];
            if (!_sr || _sr.state !== 'running') return;
            if (_sr.root_chat_id) consider(_sr.root_chat_id);
            if (_sr.parent_chat_id) consider(_sr.parent_chat_id);
        });
    }
    // 6) Chats blocked on a pending tool-approval — they need the user, so they
    //    belong under Active Chats (orange), not Recent/Done/Completed Today.
    if (typeof chats !== 'undefined' && chats && typeof chatHasPendingApproval === 'function') {
        Object.keys(chats).forEach(function(cid) {
            if (chatHasPendingApproval(cid)) consider(cid);
        });
    }
    // 7) User-paused chats — a paused run is unfinished work waiting on the
    //    user to resume it, so it must never age out of Active Chats while
    //    paused (without this it drops off once the 5-min linger expires,
    //    since a paused chat leaves runningChatIds).
    if (typeof chats !== 'undefined' && chats) {
        Object.keys(chats).forEach(function(cid) {
            if (_isChatUserPaused(cid)) consider(cid);
        });
    }
    // 8) Errored chats (_lastApiError still set) — failed work the user hasn't
    //    retried or dismissed yet needs triage, so it belongs under Active
    //    Chats however already-seen it is -- until retried or dismissed, or
    //    until it has been idle > STALE_FAILED_CHAT_MAX_AGE_MS (consider()
    //    drops it via _isStaleFailedChat). Dismissing the card clears the flag.
    if (typeof chats !== 'undefined' && chats) {
        Object.keys(chats).forEach(function(cid) {
            if (_isChatErrored(cid)) consider(cid);
        });
    }
    // 9) Chats whose PROGRESS CARD is parked on the user (stuck / needs_input /
    //    needs_permission). THE classifier (_homeChatFilterKey step 1) already
    //    keys those 'stuck', and 'stuck' is in HOME_ACTIVE_SECTION_KEYS -- i.e.
    //    the #743 product decision is "stuck stays in Active". Without this pass
    //    that decision only held while the chat ALSO qualified through another
    //    arm (running / lingering / unseen / approval / paused / errored), so a
    //    card left on 'stuck' that the user had already read and whose linger
    //    window had expired dropped out of the population every Active surface
    //    is built from -- while the pill bar still counted it under "Stuck".
    if (typeof chats !== 'undefined' && chats && typeof getChatProgressStateFor === 'function') {
        var _liveIds = {};
        Object.keys(chats).forEach(function(cid) {
            _liveIds[cid] = true;
            var _pc = chats[cid];
            // Same scoping as consider(): background Action chats and sub-agents
            // have their own surfaces. Checked here too so the O(messages)
            // progress walk is skipped for them entirely.
            if (!_pc || _pc.isBackground || _pc.isSubAgent) return;
            // #743 PERF: reuse the memoized state while the invalidation key
            // matches (see _progressStateMemo above for why these inputs).
            var _ov = _pc.progressStateOverride;
            var _mk = _actChatMsgN(_pc) + ':'
                + _chatActivityTs(_pc) + ':' + ((_ov && _ov.state) || '')
                // Cold-chat eviction: a skeleton's state flips when its derived
                // progress cache fills; hydrated chats keep the exact old key.
                + (Array.isArray(_pc.messages) ? '' : ':sk' + ((_progressLatestByChat[cid] && _progressLatestByChat[cid].len === _actChatMsgN(_pc)) ? '1' : '0'));
            var _me = _progressStateMemo[cid];
            var _ps = null;
            if (_me && _me.key === _mk) {
                _ps = _me.state;
            } else {
                try { var _pp = getChatProgressStateFor(cid); _ps = (_pp && _pp.state) || null; } catch (e) {}
                _progressStateMemo[cid] = { key: _mk, state: _ps };
            }
            if (_ps === 'stuck' || _ps === 'needs_input' || _ps === 'needs_permission') consider(cid);
        });
        // Bound the memo: drop entries whose chat no longer exists.
        Object.keys(_progressStateMemo).forEach(function(cid) {
            if (!_liveIds[cid]) delete _progressStateMemo[cid];
        });
    }
    // Order by CREATION TIME, NEWEST FIRST (see _chatCreatedTs), so the list is
    // STABLE: a chat keeps its position while it runs/updates instead of the
    // rows re-ordering on every response (the old last-activity order).
    // _jobsExpandBuckets() re-sorts pinned-first on top of this; Array#sort is
    // stable (ES2019), so this creation order survives inside each pinned group.
    out.sort(function(a, b) { return _chatCreatedTs(b) - _chatCreatedTs(a); });
    return out;
}

// Is this action paused? Its chat's pause flag decides: the chat view's Pause
// button (togglePause) sets only that one. _isPaused is the fallback without a chat.
function _isActionPaused(a) {
    if (!a) return false;
    if (a.chatId && typeof isChatPaused === 'function') return isChatPaused(a.chatId);
    return !!a._isPaused;
}

function getRunningActionsCount() {
    var n = 0;
    Object.keys(activeActions).forEach(function(id) {
        var a = activeActions[id];
        // Paused actions are still state:'running' but no work is happening — don't
        // count them in the badge's "running" tally.
        if (_isActionPaused(a)) return;
        // Orphan entries (skill/action gone) are not rendered as pills, so they
        // mustn't be counted in the badge — otherwise the badge says "1" while
        // the header has nothing clickable.
        if (_isOrphanActiveAction(a)) return;
        var s = a.state;
        if (s === 'running' || s === 'waiting' || s === 'needs_input' || s === 'needs_permission') n++;
    });
    return n;
}

function hasActionsNeedingAttention() {
    return Object.keys(activeActions).some(function(id) {
        var a = activeActions[id];
        // Skip orphans — nothing visible to draw attention to.
        if (_isOrphanActiveAction(a)) return false;
        var s = a.state;
        // 'stuck' is documented as needing attention (spec §4 Button States) — should
        // pulse amber alongside needs_input/needs_permission.
        return s === 'needs_input' || s === 'needs_permission' || s === 'stuck';
    });
}

// Compute the aggregate state of all active actions. Drives the badge color.
// Priority (most urgent wins):
//   attention  — anything is waiting for input or permission
//   error      — at least one action errored
//   running    — at least one is in flight (with spinner)
//   done       — nothing running, at least one finished cleanly
//   idle       — fallback (stopped-only, etc.)
function _getAggregateActionState() {
    // Filter orphans so the aggregate (which drives badge color) agrees with
    // what the user actually sees in the pill row.
    var list = getActiveActionsList().filter(function(a){ return !_isOrphanActiveAction(a); });
    if (!list.length) return 'empty';
    var hasAttention = false, hasError = false, hasRunning = false, hasDone = false;
    for (var i = 0; i < list.length; i++) {
        var s = list[i].state;
        if (s === 'needs_input' || s === 'needs_permission' || s === 'stuck') hasAttention = true;
        else if (s === 'error') hasError = true;
        else if (s === 'running' || s === 'waiting') { if (!_isActionPaused(list[i])) hasRunning = true; } // waiting = still in progress; paused = no work happening
        else if (isTerminalProgressState(s)) hasDone = true; // done + finished/pr_opened/finished_with_caveat (error caught above)
    }
    if (hasAttention) return 'attention';
    if (hasError)     return 'error';
    if (hasRunning)   return 'running';
    if (hasDone)      return 'done';
    return 'idle';
}

// Tracks the previous aggregate state so we can fire a one-shot "finish pulse"
// when running actions transition to all-done.
var _prevAggregateState = 'empty';
// Chats / actions shown running on the previous render: the pulse is skipped when
// all of them are merely paused now (a pause is not a finish).
var _prevShownRunning = { chats: [], actions: [] };

// Render every visible jobs badge in the DOM (header + home etc.) so they
// stay in sync. Each .jobs-badge element shares the same data.
function renderJobsBadge() {
    var badges = document.querySelectorAll('.jobs-badge');
    if (!badges.length) return;
    // Keep the full-screen Expand modal (if open) live alongside the badge.
    if (typeof _refreshJobsExpandModal === 'function') _refreshJobsExpandModal();
    // Keep the embedded home "Active chats" panel live too. renderJobsBadge() is
    // the shared funnel called by onActionStateChange + renderAllActionPlacements
    // (and every chat start/finish), so this covers all state-change refreshes.
    // No-op (cheap) when the home view isn't visible.
    if (typeof renderHomeActiveChats === 'function') { try { renderHomeActiveChats(); } catch (e) {} }
    // Filter orphans so the badge count matches what the user actually sees in
    // the live-pill row and the dropdown. Without this, an uninstalled-skill
    // entry left in `activeActions` would show "1" in the badge with no
    // clickable pill or dropdown row.
    var list = getActiveActionsList().filter(function(a){ return !_isOrphanActiveAction(a); });
    var chatList = (typeof getActiveChatsList === 'function') ? getActiveChatsList() : [];
    // Route the population through the ONE shared section predicate
    // (_isChatInActiveSection -> _homeChatFilterKey), the same funnel
    // _jobsExpandBuckets():3423 uses for the Active bucket, so the header count
    // can never drift from the list the user opens by clicking it. This is a
    // NO-OP today -- every getActiveChatsList() admission arm classifies to an
    // HOME_ACTIVE_SECTION_KEYS key ('active' / 'stuck' / 'error') -- and is here
    // so a future arm added to one side cannot silently desynchronise them.
    if (typeof _isChatInActiveSection === 'function') {
        chatList = chatList.filter(function(_ac) { return _ac && _isChatInActiveSection(_ac.id); });
    }
    // Lingering (recently-finished) chats count toward the visible total but must
    // NOT add a spinner or force a 'running' colour — only actively-streaming
    // chats do.
    var runningChats = 0, shownChats = [];
    // Silent-hook window: rows already show the finished bell (PR #486) — the
    // badge must not keep a running spinner for the same chat.
    chatList.forEach(function(c){
        if (_isChatShownRunning(c.id) &&
            !(typeof _isChatInSilentHook === 'function' && _isChatInSilentHook(c.id))) { runningChats++; shownChats.push(c.id); }
    });
    var count = list.length + chatList.length;
    var running = getRunningActionsCount() + runningChats;
    var agg = _getAggregateActionState();
    // Chats with no actions still need a coloured badge: 'running' if any chat is
    // actively streaming, else 'done' (a lingering finished chat).
    // An actively-streaming chat must also win the colour over a *finished* action
    // that is still lingering (agg==='done'/'idle'), otherwise the badge paints a
    // green "done" with a spinner — and fires a premature finish-pulse — while a
    // chat is still running. attention/error still outrank a running chat.
    if (runningChats && agg !== 'attention' && agg !== 'error') agg = 'running';
    else if (agg === 'empty' && chatList.length) agg = runningChats ? 'running' : 'done';
    // B15: surface an unfocused chat's API error on the badge. A chat that errored
    // (chats[id]._lastApiError, set by R-1) but isn't actively streaming should
    // colour the badge 'error' so the failure isn't silent. Ranks below 'attention'
    // (a pending approval is more urgent) but above running/done.
    var erroredChats = 0;
    // Same derivation as the card dot and the dropdown row (_jobsChatState →
    // _isChatErrored): the pill may only go red when at least one chat's ROW
    // would also render red — a red pill over all-green rows is unexplainable.
    chatList.forEach(function(c){ if (_jobsChatState(c.id) === 'error') erroredChats++; });
    if (erroredChats && agg !== 'attention') agg = 'error';
    // A chat blocked on a pending tool-approval needs the user — surface it as
    // 'attention' (orange) on the badge, outranking running/done/error.
    var approvalChats = 0;
    chatList.forEach(function(c){ if (typeof chatHasPendingApproval === 'function' && chatHasPendingApproval(c.id)) approvalChats++; });
    if (approvalChats) agg = 'attention';
    // Finished-while-elsewhere bell segment (ui/165-finished-chat-badge.js):
    // chats that finished while the user was viewing another chat/view and
    // hasn't opened since. Rendered inside this same pill, after the count.
    var unseen = (typeof getUnseenFinishedChatsInfo === 'function') ? getUnseenFinishedChatsInfo() : { count: 0, hasError: false };
    var titleState = '';
    if (agg === 'attention')    titleState = t('needs attention');
    else if (agg === 'error')   titleState = t('has errors');
    else if (agg === 'running') titleState = t('running');
    else if (agg === 'done')    titleState = t('done');
    // Title segments are whole phrases; the " — " joins are templates so a locale can change them.
    var jobsTitle = running ? tn(running, '{count} active job', '{count} active jobs') : '';
    if (jobsTitle && titleState) jobsTitle = t('{jobs} — {state}', { jobs: jobsTitle, state: titleState });
    var reviewTitle = unseen.count ? tn(unseen.count, '{count} finished chat to review', '{count} finished chats to review') : '';
    var badgeTitle = (jobsTitle && reviewTitle) ? t('{jobs} — {review}', { jobs: jobsTitle, review: reviewTitle }) : (jobsTitle || reviewTitle);
    // Detect the running→done transition so we can fire a one-shot finish pulse.
    var justFinished = (_prevAggregateState === 'running' && (agg === 'done' || agg === 'idle')) &&
        (_prevShownRunning.chats.some(function(id) { return !(typeof isChatPaused === 'function' && isChatPaused(id)); }) ||
         _prevShownRunning.actions.some(function(id) { return !_isActionPaused(activeActions[id]); }));
    _prevAggregateState = agg;
    _prevShownRunning = { chats: shownChats, actions: list.filter(function(a) {
        return (a.state === 'running' || a.state === 'waiting') && !_isActionPaused(a);
    }).map(function(a) { return a.actionId; }) };
    badges.forEach(function(badge) {
        // The jobs badge is ALWAYS visible: it is the launcher for the
        // Active / Recent / Done chats popup, so it must stay reachable even
        // when nothing is running and there is nothing to review.
        badge.style.display = 'inline-flex';
        // Only genuinely running jobs (running actions + actively-running chats)
        // count as "Active". Pinned / completed-today / lingering-finished chats
        // stay visible in the dropdown but must NOT inflate the pill. Idle =
        // nothing running, nothing to review, nothing needing attention.
        if (!running && !unseen.count && agg !== 'attention' && agg !== 'error') {
            // Idle: no active jobs, nothing unseen. The pill is the launcher for
            // the Active/Recent/History chats popup, so it keeps the "Active chats"
            // label even when nothing is running, instead of collapsing to a lone
            // icon. data-agg='idle' is styled with the SAME primary pill look as
            // the running/active state (see 23-actions.css) so it never greys out.
            badge.setAttribute('data-agg', 'idle');
            badge.classList.remove('pulse', 'finish-pulse');
            badge.title = t('Active chats');
            badge.innerHTML = '<span class="jobs-badge-icon">' + (UI_ICONS.chat || UI_ICONS.history || UI_ICONS.zap) + '</span>' +
                '<span class="jobs-badge-label">' + escapeHtml(t('Active chats')) + '</span>';
            return;
        }
        badge.setAttribute('data-agg', agg);
        // "pulse" is the existing infinite attention pulse; only on attention state.
        badge.classList.toggle('pulse', agg === 'attention');
        // The pill counts only genuinely-running jobs ("Active N"). A finished
        // chat needing review shows the bell; an attention/error state with
        // nothing running shows an alert icon so the coloured pill isn't empty.
        badge.title = badgeTitle;
        badge.innerHTML =
            (running ? '<span class="jobs-badge-icon">' + UI_ICONS.chat + '</span>' +
                '<span class="jobs-badge-label">' + escapeHtml(t('Active')) + '</span>' +
                '<span class="jobs-badge-count">' + running + '</span>' +
                '<span class="jobs-badge-spinner">' + UI_ICONS.spinner + '</span>' : '') +
            (!running && (agg === 'attention' || agg === 'error') ?
                '<span class="jobs-badge-icon">' + (UI_ICONS.alert || UI_ICONS.bell || UI_ICONS.chat) + '</span>' : '') +
            (unseen.count ? '<span class="jobs-badge-bell' + (unseen.hasError ? ' err' : '') + '">' + (UI_ICONS.bell_filled || UI_ICONS.bell) +
                (unseen.count > 1 ? '<span class="jobs-badge-bell-count">' + unseen.count + '</span>' : '') + '</span>' : '') +
            // Nothing is actively running, so the pill is still the "Active chats"
            // launcher: keep the text label. The bell (or alert) rendered above
            // stands in for the icon — the bell replaces the icon, the text stays.
            (!running ? '<span class="jobs-badge-label">' + escapeHtml(t('Active chats')) + '</span>' : '');
        if (justFinished) {
            // Restart the one-shot animation by toggling the class.
            badge.classList.remove('finish-pulse');
            // Force a reflow so the animation re-triggers when re-added.
            void badge.offsetWidth;
            badge.classList.add('finish-pulse');
            setTimeout(function() { badge.classList.remove('finish-pulse'); }, 1400);
        }
    });
}

// Find the currently-visible jobs dropdown (the one inside a visible panel).
// Falls back to the first dropdown if none have a visible offsetParent.
function _getVisibleJobsDropdown() {
    var dropdowns = document.querySelectorAll('.jobs-dropdown');
    for (var i = 0; i < dropdowns.length; i++) {
        if (dropdowns[i].offsetParent !== null) return dropdowns[i];
        // Even if the dropdown itself is display:none, check if its wrapper is visible
        var wrapper = dropdowns[i].closest('.jobs-badge-wrapper');
        if (wrapper && wrapper.offsetParent !== null) return dropdowns[i];
    }
    return dropdowns[0] || null;
}

// Find an open jobs dropdown (display:block), if any.
function _getOpenJobsDropdown() {
    var dropdowns = document.querySelectorAll('.jobs-dropdown');
    for (var i = 0; i < dropdowns.length; i++) {
        if (dropdowns[i].style.display === 'block') return dropdowns[i];
    }
    return null;
}

// `badgeEl` is the .jobs-badge that was clicked. Toggle its sibling dropdown
// and close any others (only one open at a time).
function toggleJobsDropdown(badgeEl) {
    var wrapper = badgeEl ? badgeEl.closest('.jobs-badge-wrapper') : null;
    var dropdown = wrapper ? wrapper.querySelector('.jobs-dropdown') : _getVisibleJobsDropdown();
    if (!dropdown) return;
    var willShow = dropdown.style.display !== 'block';
    // Only one header dropdown open at a time (gear panel, model menu, ws dropdown)
    if (willShow && typeof closeAllHeaderMenus === 'function') closeAllHeaderMenus('jobs');
    // Close any other open dropdowns first
    document.querySelectorAll('.jobs-dropdown').forEach(function(d) {
        if (d !== dropdown) d.style.display = 'none';
    });
    dropdown.style.display = willShow ? 'block' : 'none';
    if (willShow) renderJobsDropdown(dropdown);
    if (typeof syncHeaderMenuExpanded === 'function') syncHeaderMenuExpanded();
}

function closeJobsDropdown() {
    document.querySelectorAll('.jobs-dropdown').forEach(function(d) {
        d.style.display = 'none';
    });
    if (typeof syncHeaderMenuExpanded === 'function') syncHeaderMenuExpanded();
}

// Render the rows for `dropdown` (or all dropdowns if omitted).
function renderJobsDropdown(dropdown) {
    if (!dropdown) {
        document.querySelectorAll('.jobs-dropdown').forEach(renderJobsDropdown);
        return;
    }
    // Filter orphans — dropdown rows clicking through to a missing skill/action
    // would just no-op (onJobsDropdownRowClick reads activeActions[id] but every
    // sub-action requires a real skill+action to render the popover).
    var list = getActiveActionsList().filter(function(a){ return !_isOrphanActiveAction(a); });
    var chatList = (typeof getActiveChatsList === 'function') ? getActiveChatsList() : [];
    // Tabs (Recent/Done/Pinned) source from the full chat map, not just the
    // active list, so the panel must stay reachable even when nothing is active
    // but there ARE finished/pinned chats to show. Only fall back to the empty
    // state when there is genuinely nothing anywhere.
    var _hasTabContent = (typeof getRecentChatsList === 'function' && getRecentChatsList().length) ||
        (typeof getDoneChatsList === 'function' && getDoneChatsList().length) ||
        (typeof getPinnedChatsList === 'function' && getPinnedChatsList().length);
    if (!list.length && !chatList.length && !_hasTabContent) {
        dropdown.innerHTML = '<div class="jobs-dropdown-empty">' + escapeHtml(t('No active jobs')) + '</div>';
        return;
    }
    // Per-row try/catch: one malformed action must not blank the whole list.
    var rowsHtml = list.map(function(a) { try {
        // Use the action's own configured icon (same one its button/pill shows),
        // not the transient update_action_state icon — the row identifies the action.
        // Icon names come from skill config — only accept string entries so a name
        // like 'constructor' can't pull an Object.prototype member into the HTML.
        var iconSvg = (typeof UI_ICONS[a.originalIcon] === 'string' && UI_ICONS[a.originalIcon]) ||
            (typeof UI_ICONS[a.icon] === 'string' && UI_ICONS[a.icon]) || UI_ICONS.play;
        var showViewChat = (a.state !== 'running');
        // Design A: a RUNNING action swaps its static icon for the animated
        // spinner (UI_ICONS.spinner carries class "spin"; the existing
        // .state-running .jobs-row-icon svg.spin rule animates it).
        if (a.state === 'running' && typeof UI_ICONS.spinner === 'string') iconSvg = UI_ICONS.spinner;
        // state is enum-validated on write, but persisted copies reload from
        // IndexedDB — escape as defense-in-depth for the class attribute.
        return '<div class="jobs-dropdown-row state-' + escapeHtml(a.state || '') + '" ' +
            'data-action-id="' + escapeHtml(a.actionId) + '" ' +
            'onclick="onJobsDropdownRowClick(\'' + escapeJsString(a.actionId) + '\')">' +
            '<span class="jobs-row-icon">' + iconSvg + '</span>' +
            '<div class="jobs-row-main">' +
                '<div class="jobs-row-title">' + escapeHtml(a.skillName) + ' — ' + escapeHtml(a.actionName) + '</div>' +
                '<div class="jobs-row-label">' + escapeHtml(a.label ? t(a.label) : '') + '</div>' +
            '</div>' +
            (showViewChat ?
                '<button class="jobs-row-btn" title="' + escapeHtml(t('Show chat')) + '" onclick="event.stopPropagation();viewActionChat(\'' + escapeJsString(a.actionId) + '\')">' + UI_ICONS.chat + '</button>' +
                '<button class="jobs-row-btn danger" title="' + escapeHtml(t('Dismiss')) + '" onclick="event.stopPropagation();dismissAction(\'' + escapeJsString(a.actionId) + '\')">' + UI_ICONS.close + '</button>'
                :
                '<button class="jobs-row-btn" title="' + escapeHtml(t('Show chat')) + '" onclick="event.stopPropagation();viewActionChat(\'' + escapeJsString(a.actionId) + '\')">' + UI_ICONS.chat + '</button>' +
                '<button class="jobs-row-btn danger" title="' + escapeHtml(t('Stop')) + '" onclick="event.stopPropagation();stopAction(\'' + escapeJsString(a.actionId) + '\')">' + UI_ICONS.stop + '</button>'
            ) +
            '<span class="jobs-row-chevron">' + (UI_ICONS.chevronDown || '') + '</span>' +
        '</div>';
    } catch (e) { console.warn('jobs: action row render failed', e); return ''; } }).join('');
    // Active list = chats running right now, OR still inside the post-finish
    // linger window, OR with an UNREAD finished response. A just-finished chat
    // lingers here (bold if unseen) for ACTIVE_CHAT_LINGER_MS; once that window
    // passes it KEEPS showing while the user still hasn't opened it — but only up
    // to UNSEEN_CHAT_MAX_AGE_MS (24 h) after its last activity, per _isChatUnseen.
    // It leaves Active when the user views it (clearing unread), when that 24 h
    // window expires, or when the user removes it.
    // Same single classifier as the home panel + expand modal
    // (_isChatInActiveSection -> _homeChatFilterKey), so this list can no longer
    // drift from them; it used to carry its own copy of the 5-predicate filter.
    var runningChats = chatList.filter(function(_rc) { return _isChatInActiveSection(_rc.id); });
    // Per-row try/catch: one bad chat (corrupt state, throwing helper) must not
    // blank the whole Active list.
    var chatRowsHtml = runningChats.map(function(c) { try {
        // Silent after-response hooks (auto-title/tldr) keep runningChatIds set
        // for a few seconds after the visible answer — don't show "Running…"
        // (and suppress the unseen bell) for that window; the chat is done.
        var _cRunning = (isChatActivelyRunning(c.id) && !_isChatInSilentHook(c.id)) || chatHasRunningSubAgents(c.id);
        // B15: an errored, non-running chat shows an explicit error row (icon + msg)
        // and a Retry button instead of a green "Finished".
        var _cErr = !_cRunning && _isChatErrored(c.id);
        var _cApproval = (typeof chatHasPendingApproval === 'function') && chatHasPendingApproval(c.id);
        // Canonical row state — the SAME _jobsChatState the expand cards and
        // home panel use, so the dot/label can never contradict the amber
        // Paused badge painted by _jobsProgressBadgeHtml. 'unseen' maps back
        // to the legacy done-dot + bell rendering below (there is no
        // state-unseen dot CSS; the bell icon carries that signal).
        var _cState = _jobsChatState(c.id);
        var _cPaused = (_cState === 'paused');
        if (_cState === 'unseen') _cState = 'done';
        var _cIcon = _jobsStateIndicatorHtml(_cState, c.id);
        // Show the chat's current progress task under its title (latest
        // update_action_state: the running task label, falling back to the
        // progress label / status_message). Generic 'Running…' only when the
        // chat has reported no progress at all.
        var _cProg = (typeof getChatProgressStateFor === 'function') ? getChatProgressStateFor(c.id) : null;
        var _cTask = null;
        if (_cProg && Array.isArray(_cProg.tasks)) {
            for (var _ti = 0; _ti < _cProg.tasks.length; _ti++) {
                var _t = _cProg.tasks[_ti];
                if (_t && _t.status === 'running') { _cTask = _t.label; break; }
            }
        }
        var _cProgText = _cTask || (_cProg && (_cProg.label || _cProg.status_message)) || null;
        // Unseen: the chat got a response after the user last viewed it (the
        // focused chat is always seen) — flag it so the user knows to catch up.
        var _cUnseen = !_cRunning && !_cErr && !_cPaused && c.lastResponseAt && !_isContinuedHandoffTs(c, c.lastResponseAt) &&
            c.lastResponseAt > (c.lastViewedAt || 0) && !_isChatViewFocused(c.id);
        // Design A: the unread / current / read channels come from the shared
        // _jobsRowSignals helper (it reuses _chatHasUnseenActivity, which the
        // narrower _cUnseen already implies, so the old `_cUnseen || ...` OR was
        // redundant). The current chat is never unread (viewing it = read).
        var _cLabel = _cApproval ? escapeHtml(t('Awaiting approval')) : (_cState === 'attention' && !_cApproval) ? escapeHtml(t('Awaiting input')) : (_cPaused ? escapeHtml(t('Paused')) : (_cRunning ? escapeHtml(_cProgText || t('Running\u2026')) : (_cErr ? escapeHtml(t('Error: {message}', { message: (chats[c.id]._lastApiError && chats[c.id]._lastApiError.message) || t('API error') })) : escapeHtml(_cUnseen ? t('New response') : t('Finished')))));
        var _cSig = _jobsRowSignals(c.id, _cState);
        return '<div class="jobs-dropdown-row state-' + _cState + _cSig.cls + '" ' +
            'data-chat-id="' + escapeHtml(c.id) + '" ' +
            'onclick="toggleJobsRowAccordion(\'' + escapeJsString(c.id) + '\')">' +
            '<span class="jobs-row-icon">' + _cIcon + '</span>' +
            '<div class="jobs-row-main">' +
                '<div class="jobs-row-title">' + escapeHtml(_jobsChatTitleText(c)) + '</div>' +
                '<div class="jobs-row-label">' + _cLabel + '</div>' +
                _jobsProgressBadgeHtml(c.id) +
            '</div>' +
            _jobsPinBtnHtml(c) +
            (typeof _contextCircleHtml === 'function' ? _contextCircleHtml(c.id, 'jobs-row-ctx', true) : '') +
            (_cErr ? '<button class="jobs-row-btn" title="' + escapeHtml(t('Retry')) + '" onclick="event.stopPropagation();retryChat(\'' + escapeJsString(c.id) + '\')">' + (UI_ICONS.refresh || UI_ICONS.zap) + '</button>' : '') +
            _jobsRowButtons(c, _cUnseen || _cErr) +
            _cSig.trail +
            '<span class="jobs-row-chevron">' + (UI_ICONS.chevronDown || '') + '</span>' +
        '</div>';
    } catch (e) { console.warn('jobs: chat row render failed', e); return ''; } }).join('');
    // Preserve the selected tab (Active/History) across re-render ticks — same
    // spirit as the accordion restore below: read it from the live DOM before
    // innerHTML wipes it. Defaults to Active on first render.
    var _selJobsTab = 'active';
    try {
        var _selBtn = dropdown.querySelector('.jobs-tab.active');
        if (_selBtn && _selBtn.getAttribute('data-tab') === 'done') _selJobsTab = 'done';
    } catch (e) {}
    var html = '';
    // Active actions are treated like chats: they live in the same Active tab/list
    // (carrying their own action icon) rather than a separate "Active Actions"
    // section. Render them above the running chats and count them toward Active.
    // Tabbed chat panel: Active (running now) / Recent (24h) / Done (finished).
    html += _renderJobsChatTabs(rowsHtml + chatRowsHtml, runningChats.length + list.length, _selJobsTab);
    // The badge is always-on, so it can be opened with nothing to show (no
    // actions, no chats yet) — render a friendly empty state, not a blank box.
    if (!html) html = '<div class="jobs-dropdown-empty">' + escapeHtml(t('No active or recent chats')) + '</div>';
    // Preserve any open inline progress accordions across this full re-render, so a
    // running action/chat the user expanded doesn't snap shut on every state tick
    // (and the restored body reflects the latest progress).
    var _openAccIds = [];
    try {
        dropdown.querySelectorAll('.jobs-row-accordion[data-acc-for]').forEach(function(el) {
            _openAccIds.push(el.getAttribute('data-acc-for'));
        });
    } catch (e) {}
    // Wrap in an inner flex column: the dropdown itself is toggled to inline
    // display:block when opened, which overrides the CSS flex container, so the
    // scroll panel needs its own flex parent with a bounded (100%) height.
    dropdown.innerHTML = '<div class="jobs-dd-inner">' + html + '</div>';
    _reopenJobsAccordions(dropdown, _openAccIds);
}
// Display title for a jobs/home chat row. The stored 'New Chat' marker (and a
// missing title) is shown translated; real titles are user/agent text and stay
// as-is. The marker itself stays English in storage and comparisons.
function _jobsChatTitleText(c) {
    var s = (c && c.title) || 'New Chat';
    return s === 'New Chat' ? t('New Chat') : s;
}
// Escape an id for use inside a double-quoted attribute selector. Prefers
// CSS.escape; the manual fallback escapes backslash + quote so a hostile id
// can't break out of the selector string (or make querySelector throw).
function _jobsSelEscape(id) {
    id = String(id == null ? '' : id);
    if (window.CSS && CSS.escape) { try { return CSS.escape(id); } catch (e) {} }
    return id.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
// Re-insert inline progress accordions for the given row ids after a full
// renderJobsDropdown (which wipes them via innerHTML). A chat row is keyed by
// data-chat-id, an action row by data-action-id — rebuild the matching body so
// the restored accordion also reflects the latest state.
function _reopenJobsAccordions(dropdown, ids) {
    if (!dropdown || !ids || !ids.length) return;
    ids.forEach(function(id) {
        // Per-id try/catch: a bad selector or a throwing accordion builder must
        // not stop the remaining accordions from being restored.
        try {
            var esc = _jobsSelEscape(id);
            var isAction = false;
            var row = dropdown.querySelector('.jobs-dropdown-row[data-chat-id="' + esc + '"]');
            if (!row) { row = dropdown.querySelector('.jobs-dropdown-row[data-action-id="' + esc + '"]'); isAction = !!row; }
            if (!row) return;
            if (row.nextElementSibling && row.nextElementSibling.classList.contains('jobs-row-accordion')) return;
            var acc = document.createElement('div');
            // no-anim: this is a restore after a live re-render, not a user
            // toggle — replaying the open animation every tick would pulse.
            acc.className = 'jobs-row-accordion no-anim';
            acc.setAttribute('data-acc-for', id);
            acc.innerHTML = isAction ? _jobsActionAccordionContentHtml(id) : _jobsAccordionContentHtml(id);
            row.parentNode.insertBefore(acc, row.nextSibling);
            row.classList.add('acc-open');
        } catch (e) { console.warn('jobs: accordion restore failed', e); }
    });
}

// ---- Tabbed jobs dropdown helpers (Active / Recent / Done) ----------------
// All user (non-sub-agent, non-background) chats that have at least one message.
function _jobsAllUserChats() {
    var arr = [];
    if (typeof chats === 'undefined' || !chats) return arr;
    Object.keys(chats).forEach(function(cid) {
        var c = chats[cid];
        // Sub-agent transcripts live in the Workers strip — never here. Background
        // Action chats ARE included so finished Actions show under Completed Today /
        // Recent / Done (the user's "I completed others" case). A chat the user
        // removed from the list (_jobsHidden) is skipped unless it's pinned.
        if (!c || c.isSubAgent) return;
        if (c._jobsHidden && !c.pinned) return;
        if (!_actChatMsgN(c)) return; // cold-chat eviction: skeleton count
        arr.push(c);
    });
    return arr;
}
function _jobsChatTs(c) { return (c && (c.updatedAt || c.lastResponseAt || c.createdAt)) || 0; }
// Canonical row state: orange ('attention') when a tool-call approval is pending,
// green while actively running (not paused), red on error, 'unseen' (bell) for an
// unviewed finished response, else 'done'.
// True when the USER paused this chat via the Pause button. Requires BOTH the
// live pausedChats flag AND the persisted chat.pausedByUser field (stamped by
// setChatPausedPersistent in core/030-config.js) — lifecycle pauses (sub-agent
// natural park, action dismiss) set only the former and must not read as
// user-paused.
function _isChatUserPaused(chatId) {
    var c = (typeof chats !== 'undefined') ? chats[chatId] : null;
    if (!c || c.pausedByUser !== true) return false;
    return (typeof isChatPaused === 'function') ? isChatPaused(chatId) : true;
}
function _jobsChatState(chatId) {
    var c = (typeof chats !== 'undefined') ? chats[chatId] : null;
    if (typeof chatHasPendingApproval === 'function' && chatHasPendingApproval(chatId)) return 'attention';
    // A pending prompt_user form equally needs the user — same orange dot as a
    // pending approval (both are "blocked on you" conditions).
    if (typeof chatHasPendingPrompt === 'function' && chatHasPendingPrompt(chatId)) return 'attention';
    // Card-'stuck' arm -- the SAME one THE classifier applies
    // (_homeChatFilterKey step 1): a progress card parked on stuck /
    // needs_input / needs_permission is blocked on the user, so it outranks the
    // live-run arm here exactly as it does there. Without it this function had
    // its OWN derivation that knew nothing about the card, so the home panel
    // painted a grey 'done' dot on a chat the pill bar was simultaneously
    // counting under "Stuck". 'attention' is this function's existing
    // "blocked on you" key (orange .jobs-row-dot.state-attention + the
    // "Awaiting input" row label at :2720), so no consumer needs a new state.
    var _cardProg = null;
    try { _cardProg = (typeof getChatProgressStateFor === 'function') ? getChatProgressStateFor(chatId) : null; } catch (e) {}
    var _cardSt = _cardProg && _cardProg.state;
    if (_cardSt === 'stuck' || _cardSt === 'needs_input' || _cardSt === 'needs_permission') return 'attention';
    // A run that only executes silent after-response hooks counts as finished
    // for display — the user's answer is already there (see _silentHookChats).
    if (typeof _isChatShownRunning === 'function' && _isChatShownRunning(chatId)) return 'running';
    // User-paused chat (Pause button): amber Paused state until resumed — both
    // during the abort window (running && paused) and after the loop exits
    // (!running && paused). _isChatUserPaused requires the persisted
    // chat.pausedByUser flag, so lifecycle pauses (sub-agent park, action
    // dismiss) that set only the live pausedChats map don't paint rows amber.
    if (_isChatUserPaused(chatId)) return 'paused';
    // Canonical error predicate (shared with the pill + dropdown rows): raw
    // _lastApiError is NOT read here so a terminal-success chat with a stale
    // mid-run error can't paint a red dot under a green "Done" badge.
    if (_isChatErrored(chatId)) return 'error';
    var _stLast = c ? Math.max(c.lastResponseAt || 0, c.lastActivityAt || 0) : 0;
    if (_stLast && !_isContinuedHandoffTs(c, _stLast) && _stLast > (c.lastViewedAt || 0) && !_isChatViewFocused(chatId)) return 'unseen';
    return 'done';
}
// Recent = non-empty chats touched in the last week (7 days), newest first,
// capped at 10.
function getRecentChatsList() {
    var now = Date.now(), win = 7 * 24 * 60 * 60 * 1000;
    return _jobsAllUserChats()
        .filter(function(c) { return (now - _jobsChatTs(c)) < win; })
        .sort(function(a, b) { return _jobsChatTs(b) - _jobsChatTs(a); })
        .slice(0, 10);
}
// Done = every finished (not currently running) non-empty chat, newest first.
function getDoneChatsList() {
    return _jobsAllUserChats()
        .filter(function(c) { return !isChatBusy(c.id); })
        .sort(function(a, b) { return _jobsChatTs(b) - _jobsChatTs(a); });
}
// Completion timestamp for a chat — when its last run FINISHED, not when the
// chat was created or last touched. Regular chats: lastResponseAt (stamped by
// markChatRecentlyFinished when a run ends), with lastActivityAt as a backstop.
// Background Action chats never get those stamps (markChatRecentlyFinished /
// markChatActivity skip them), so use the owning action's updatedAt once it
// reached done/error. Final fallback for either kind: the FINISH STAMP of the
// last assistant message — metrics.endTime (metrics.startTime as backstop),
// set in app/030-agent-loop.js:1037/783. Assistant messages never carry a
// top-level .timestamp, so the previous m.timestamp check was DEAD and this
// returned 0 for a reply-bearing chat whose finish hooks never stamped
// lastResponseAt (e.g. the extension was reloaded mid-finish, so no
// runFinished reached the page → markChatRecentlyFinished never ran). Last
// resort for such an orphan: a chat-level signal (updatedAt/lastViewedAt/
// createdAt). Still returns 0 when the chat has no ASSISTANT reply — a chat
// that merely STARTED today must NOT read as "completed today" (the old
// createdAt-for-started fallback caused exactly that bug), so the chat-level
// fallback is gated on having seen an assistant message.
function _jobsChatDoneTs(c) {
    if (!c) return 0;
    var t = Math.max(c.lastResponseAt || 0, c.lastActivityAt || 0);
    if (c.isBackground && c.actionId && typeof activeActions !== 'undefined' && activeActions) {
        var a = activeActions[c.actionId];
        if (a && isTerminalProgressState(a.state)) t = Math.max(t, a.updatedAt || 0);
    }
    if (!t && Array.isArray(c.messages)) {
        var _sawAssistant = false;
        for (var i = c.messages.length - 1; i >= 0; i--) {
            var m = c.messages[i];
            if (!m || m.role !== 'assistant') continue;
            _sawAssistant = true;
            // Real per-message finish stamp: metrics.endTime (startTime backstop).
            // m.timestamp is kept first only for the rare message kinds that DO
            // carry one (user attachment pdf/file/screenshot); assistant replies
            // never do, which is why the old m.timestamp-only check was dead.
            var mt = m.timestamp || (m.metrics && (m.metrics.endTime || m.metrics.startTime)) || 0;
            if (mt) { t = mt; break; }
        }
        // Reload-before-hooks / interrupted-run recovery: a chat that produced an
        // assistant reply but whose metrics never landed (or whose finish hooks
        // never stamped lastResponseAt) has no usable per-message timestamp. Fall
        // back to a chat-level signal so it resolves a real finish time and lands
        // in Completed Today instead of vanishing from BOTH Active and Completed
        // Today. Gated on an actual assistant reply so a merely-STARTED chat still
        // returns 0 (see header note).
        // FIX (P696-1): lastViewedAt tracks when the USER looked at the chat,
        // not when the run finished -- re-viewing an old finished chat bumps
        // lastViewedAt and made this fallback report a stale chat as done
        // just now. Fall back to updatedAt/createdAt only.
        if (!t && _sawAssistant) t = c.updatedAt || c.createdAt || 0;
        if (c.id) _jobsDoneTsByChat[c.id] = { len: c.messages.length, t: t };
    } else if (!t && c.id && !Array.isArray(c.messages)) {
        // Cold-chat eviction: a skeleton reuses the walk's last hydrated
        // result while its message count is unchanged (else 0, as before).
        var _dc = _jobsDoneTsByChat[c.id];
        if (_dc && _dc.len === _actChatMsgN(c)) t = _dc.t;
    }
    return t;
}
var _jobsDoneTsByChat = {};
// Completed today = finished (not-running) chats whose last run FINISHED since
// midnight (_jobsChatDoneTs). Deliberately NOT _jobsChatTs — its createdAt
// fallback put chats that only STARTED today in this list.
function getCompletedTodayChats() {
    var start = new Date(); start.setHours(0, 0, 0, 0);
    var t0 = start.getTime();
    return _jobsAllUserChats()
        // Paused runs are unfinished work parked under Active Chats (see
        // getActiveChatsList step 7 / _jobsExpandBuckets), so they must not ALSO
        // appear here -- that rendered (and counted) the same chat twice. Guarded
        // with typeof like the other _isChatUserPaused call sites.
        .filter(function(c) { return !isChatBusy(c.id) && !_isChatLingering(c.id) && !_isChatUnseen(c.id) && !_isChatErrored(c.id) && !(typeof _isChatUserPaused === 'function' && _isChatUserPaused(c.id)) && !c.pinned && _jobsChatDoneTs(c) >= t0; })
        .sort(function(a, b) { return _jobsChatDoneTs(b) - _jobsChatDoneTs(a); });
}
// Pinned = chats the user pinned (chat.pinned), newest first. They surface in
// their own section (above Completed Today) regardless of age or state.
// A pin follows "Continue in a new chat": a pinned chat that was continued is
// listed as its newest continuation (core/070 resolvePinTarget), once per chain.
function getPinnedChatsList() {
    var seen = {};
    var out = [];
    _jobsAllUserChats().forEach(function(c) {
        if (!c || !c.pinned) return;
        var tid = (typeof resolvePinTarget === 'function' && resolvePinTarget(c.id)) || c.id;
        if (seen[tid]) return;
        seen[tid] = true;
        out.push((typeof chats !== 'undefined' && chats[tid]) || c);
    });
    return out.sort(function(a, b) { return _jobsChatTs(b) - _jobsChatTs(a); });
}
// Shared trailing button cluster for a chat row: pin toggle, optional
// dismiss-notification (only when the row carries an unseen/error flag),
// open-chat, and — for non-pinned rows — remove-from-list. Buttons stop
// propagation so the row's own click (accordion) doesn't also fire.
// Pin toggle button for a chat row — rendered separately, BEFORE the context
// circle, so rows read: pin → context spinner → trailing buttons.
function _jobsPinBtnHtml(c) {
    var idJs = escapeJsString(c.id);
    // Chain-aware (core/070): an older chat of a pinned chain shows Unpin.
    var pinned = (typeof isChatPinned === 'function') ? isChatPinned(c.id) : !!c.pinned;
    return '<button class="jobs-row-btn jobs-pin-btn' + (pinned ? ' pinned' : '') + '" title="' + escapeHtml(pinned ? t('Unpin chat') : t('Pin chat')) + '" onclick="event.stopPropagation();toggleJobsPin(\'' + idJs + '\')">' + (pinned ? UI_ICONS.pinFilled : UI_ICONS.pin) + '</button>';
}
function _jobsRowButtons(c, hasNotif, noDismiss) {
    var idJs = escapeJsString(c.id);
    var pinned = (typeof isChatPinned === 'function') ? isChatPinned(c.id) : !!c.pinned;
    var h = '';
    if (hasNotif) {
        h += '<button class="jobs-row-btn" title="' + escapeHtml(t('Dismiss notification')) + '" onclick="event.stopPropagation();dismissChatNotifications(\'' + idJs + '\')">' + (UI_ICONS.check || UI_ICONS.close) + '</button>';
    }
    h += '<button class="jobs-row-btn jobs-open-btn" title="' + escapeHtml(t('Open chat')) + '" onclick="event.stopPropagation();openChatFromJobsDropdown(\'' + idJs + '\')">' + UI_ICONS.chat + '</button>';
    if (!pinned && !noDismiss) {
        h += '<button class="jobs-row-btn danger" title="' + escapeHtml(t('Remove from list')) + '" onclick="event.stopPropagation();dismissChatFromJobs(\'' + idJs + '\')">' + UI_ICONS.close + '</button>';
    }
    return h;
}
// Trailing buttons for a 'Completed Today' row: pin toggle (hover-only) +
// open-chat (always visible). No dismiss/remove icon — Today rows aren't
// individually dismissable; they roll off on their own once no longer "today".
function _jobsTodayRowButtons(c) {
    var idJs = escapeJsString(c.id);
    var h = '';
    h += '<button class="jobs-row-btn jobs-open-btn" title="' + escapeHtml(t('Open chat')) + '" onclick="event.stopPropagation();openChatFromJobsDropdown(\'' + idJs + '\')">' + UI_ICONS.chat + '</button>';
    return h;
}
// Time string for a Pinned / History / Recent row (relative time or short date).
function _jobsHistTimeStr(c) {
    var when = _jobsChatTs(c);
    return (when && typeof formatHistoryDate === 'function') ? formatHistoryDate(when) : '';
}
// Time string for a Completed-Today row ('Today, h:mm AM') — shows the time
// the run finished (_jobsChatDoneTs), matching the filter that put it here.
function _jobsTodayTimeStr(c) {
    var when = _jobsChatDoneTs(c) || _jobsChatTs(c);
    if (!when) return '';
    try { return t('Today, {time}', { time: i18nFormatTime(when, { hour: 'numeric', minute: '2-digit' }) }); }
    catch (e) { return ''; }
}
// Width (px) of the widest time string in a SECTION, so every row in that
// section shares one time-column width (no global static width) and the icons
// to the left of the time line up within the section. 0 when no times.
var _jobsTimeMeasureCtx = null;
function _jobsTimeColWidth(timeStrings) {
    var any = false, i;
    for (i = 0; i < timeStrings.length; i++) { if (timeStrings[i]) { any = true; break; } }
    if (!any) return 0;
    if (!_jobsTimeMeasureCtx) {
        try { _jobsTimeMeasureCtx = document.createElement('canvas').getContext('2d'); }
        catch (e) { _jobsTimeMeasureCtx = null; }
    }
    var ctx = _jobsTimeMeasureCtx, fam = 'sans-serif';
    try { fam = getComputedStyle(document.body).fontFamily || fam; } catch (e2) {}
    if (ctx) ctx.font = '11px ' + fam;
    var max = 0;
    for (i = 0; i < timeStrings.length; i++) {
        var s = timeStrings[i];
        if (!s) continue;
        var w = ctx ? ctx.measureText(s).width : s.length * 6.2;
        if (w > max) max = w;
    }
    // +2px guard: measureText ignores tabular-nums, which renders a hair wider.
    return max ? (Math.ceil(max) + 2) : 0;
}
// A '.jobs-row-time' span, optionally pinned to a section width (px).
function _jobsTimeSpan(timeStr, timeW) {
    if (!timeStr) return '';
    var style = (timeW && timeW > 0) ? ' style="width:' + timeW + 'px"' : '';
    return '<span class="jobs-row-time"' + style + '>' + escapeHtml(timeStr) + '</span>';
}
// Live "waiting on the user" state for a chat: 'needs_permission' when a tool
// call is parked on the approval modal, 'needs_input' when a prompt_user form
// is pending. Permission outranks input; both outrank terminal progress states
// (a chat waiting on the user is more urgent than "finished"). Shared by
// _jobsProgressBadgeHtml AND the header title pill (ui/170-chat-management.js)
// so the precedence logic lives in ONE place.
function chatWaitingStateFor(chatId) {
    try {
        if (typeof chatHasPendingApproval === 'function' && chatHasPendingApproval(chatId)) return 'needs_permission';
        if (typeof chatHasPendingPrompt === 'function' && chatHasPendingPrompt(chatId)) return 'needs_input';
    } catch (e) {}
    return null;
}
// Badge state for a chat row / expand card / title pill: live waiting state
// first, else the chat's TERMINAL progress state, else null (no badge —
// running/stuck chats keep the activity dot as their sole indicator).
function chatBadgeStateFor(chatId) {
    var waiting = chatWaitingStateFor(chatId);
    if (waiting) return waiting;
    // User-paused chat: amber "Paused" badge on rows AND expand cards (the
    // amber dot alone is easy to miss). Live waiting states outrank it — a
    // chat blocked on the user is more urgent than "paused".
    if (_isChatUserPaused(chatId)) return 'paused';
    if (typeof getChatProgressStateFor !== 'function') return null;
    var prog = null;
    try { prog = getChatProgressStateFor(chatId); } catch (e) { return null; }
    // 'waiting' (idle until sub-agents report) is non-terminal but IS worth a
    // badge — the activity dot alone reads as "nothing happening".
    if (prog && prog.state && (prog.state === 'waiting' || isTerminalProgressState(prog.state))) return prog.state;
    return null;
}
// Repaint every surface that shows the waiting/terminal badges: the jobs badge
// funnel (which also refreshes the expand modal + home panel), the OPEN jobs
// dropdown, and the header title pill when the affected chat is the current
// one. Called when a prompt_user form or tool approval appears/resolves so the
// needs_input / needs_permission badges appear and clear without a reload.
function _refreshWaitingBadges(chatId) {
    try { if (typeof renderJobsBadge === 'function') renderJobsBadge(); } catch (e) {}
    try {
        var jd = (typeof _getOpenJobsDropdown === 'function') ? _getOpenJobsDropdown() : null;
        if (jd && typeof renderJobsDropdown === 'function') renderJobsDropdown(jd);
    } catch (e) {}
    try {
        if ((!chatId || (typeof currentChatId !== 'undefined' && chatId === currentChatId)) &&
            typeof updateChatTitleHeader === 'function') updateChatTitleHeader();
    } catch (e) {}
}
// Small state badge (icon + short label, e.g. "PR opened" / "Waiting for
// input") for chat rows and expand cards. Rendered when the chat's badge state
// (via chatBadgeStateFor) is a live waiting state or terminal — running/stuck
// chats keep the existing activity dot as their sole indicator. Additive: sits
// inside .jobs-row-main / the card head without disturbing the flex row (CSS
// caps its width with ellipsis).
function _jobsProgressBadgeHtml(chatId) {
    var st = chatBadgeStateFor(chatId);
    if (!st) return '';
    var meta = progressStateMeta(st);
    var tip = (st === 'needs_input' || st === 'needs_permission') ? meta.label : t('Progress: {state}', { state: meta.label });
    return '<span class="jobs-row-state-badge ' + meta.cls + '" title="' + escapeHtml(tip) + '">' +
        '<span class="jobs-row-state-badge-icon" aria-hidden="true">' + meta.icon + '</span>' +
        '<span class="jobs-row-state-badge-label">' + escapeHtml(meta.label) + '</span>' +
    '</span>';
}
// ---- Design A (Gmail classic): one visual channel per signal ----
// Shared by ALL chat-row surfaces (Active dropdown rows, Pinned / Recent /
// Done / Completed-Today rows, and the expand-modal + home-panel cards):
//   unread  -> .jobs-unread: BOLD title + trailing blue dot (bold is used for
//              nothing else). Reuses _chatHasUnseenActivity — no new tracking.
//   current -> .is-current: a lifted white tab — the row/card renders as an
//              elevated rounded card (CSS-only, see 23-actions.css); no
//              trailing label. The chat open in the chat view is NEVER
//              unread/bold (viewing it = reading it).
//   read    -> .jobs-read: seen, finished rows dim like read emails.
// Run-state lives ONLY in the leading slot (_jobsStateIndicatorHtml below).
function _jobsRowSignals(chatId, st) {
    var isCur = (typeof currentChatId !== 'undefined' && chatId === currentChatId) &&
        (typeof currentView === 'undefined' || currentView === 'chat');
    var unread = !isCur && _chatHasUnseenActivity(chatId);
    var read = !isCur && !unread && (st === 'done' || st === 'unseen');
    return {
        cls: (isCur ? ' is-current' : '') + (unread ? ' jobs-unread' : '') + (read ? ' jobs-read' : ''),
        // The current chat renders NO trailing signal — the lifted-card
        // styling on .is-current IS the marker — but the explicit isCur branch
        // stays: it guarantees the unread dot can never appear on the current
        // row.
        trail: isCur
            ? ''
            : (unread ? '<span class="jobs-unread-dot" aria-hidden="true"></span>' : '')
    };
}
// Leading run-state indicator: animated spinner while running, muted gray check
// once finished (read or not — the trailing blue dot carries unread), colored
// status dot for the attention / paused / error states. 'unseen' is a finished
// chat, so it maps to the check — UNLESS the chat carries the finished-chat
// bell (ui/165-finished-chat-badge.js): pass chatId and a chat the header
// "Active chats" pill is counting in its bell segment renders the SAME bell
// here, from the same source of truth (getFinishedChatBell), so pill and row
// can never disagree.
function _jobsStateIndicatorHtml(st, chatId) {
    var _bell = (chatId && typeof getFinishedChatBell === 'function') ? getFinishedChatBell(chatId) : null;
    if (_bell) return '<span class="jobs-row-bell' + (_bell.hasError ? ' err' : '') + '" title="' + escapeHtml(t('Finished \u2014 not viewed yet')) + '">' + (UI_ICONS.bell_filled || UI_ICONS.bell || '') + '</span>';
    if (st === 'running') return '<span class="jobs-row-spinner">' + (UI_ICONS.spinner || '') + '</span>';
    if (st === 'done' || st === 'unseen') return '<span class="jobs-row-check">' + (UI_ICONS.check || '') + '</span>';
    return '<span class="jobs-row-dot state-' + escapeHtml(st) + '"></span>';
}
// A pinned chat row (Pinned section): pin indicator + title + time; row click
// expands the inline progress accordion (the bubble button opens the chat).
function _jobsPinnedRowHtml(c, timeW) {
    var st = _jobsChatState(c.id);
    var timeStr = _jobsHistTimeStr(c);
    // Design A: the pin glyph is the row's identity mark; unread is signaled by
    // the shared bold-title + trailing-blue-dot channel (no bell).
    var indicator = '<span class="jobs-row-pin-dot">' + UI_ICONS.pinFilled + '</span>';
    var sig = _jobsRowSignals(c.id, st);
    return '<div class="jobs-dropdown-row jobs-chat-row jobs-pinned-row' + sig.cls + '" ' +
        'data-chat-id="' + escapeHtml(c.id) + '" onclick="toggleJobsRowAccordion(\'' + escapeJsString(c.id) + '\')">' +
        indicator +
        '<div class="jobs-row-main"><div class="jobs-row-title">' + escapeHtml(_jobsChatTitleText(c)) + '</div>' + _jobsProgressBadgeHtml(c.id) + '</div>' +
        _jobsPinBtnHtml(c) +
        (typeof _contextCircleHtml === 'function' ? _contextCircleHtml(c.id, 'jobs-row-ctx', true) : '') +
        _jobsRowButtons(c, st === 'unseen' || st === 'error') +
        sig.trail +
        _jobsTimeSpan(timeStr, timeW) +
    '</div>';
}
// A single Recent/Done chat row: status indicator + title + relative time + open
// btn. Indicator is a BELL for an unseen finished response, else a status dot
// (green running, orange awaiting a tool-call approval, red error, grey done).
function _jobsChatRowHtml(c, mode, timeW) {
    var st = _jobsChatState(c.id);
    var timeStr = _jobsHistTimeStr(c);
    // Design A: the leading slot carries RUN state only (spinner / muted check /
    // colored dot); read-state is the bold + blue-dot channel from _jobsRowSignals.
    var indicator = _jobsStateIndicatorHtml(st, c.id);
    var sig = _jobsRowSignals(c.id, st);
    return '<div class="jobs-dropdown-row jobs-chat-row' + sig.cls + '" ' +
        'data-chat-id="' + escapeHtml(c.id) + '" onclick="toggleJobsRowAccordion(\'' + escapeJsString(c.id) + '\')">' +
        indicator +
        '<div class="jobs-row-main">' +
            '<div class="jobs-row-title">' + escapeHtml(_jobsChatTitleText(c)) + '</div>' +
            _jobsProgressBadgeHtml(c.id) +
        '</div>' +
        _jobsPinBtnHtml(c) +
        (typeof _contextCircleHtml === 'function' ? _contextCircleHtml(c.id, 'jobs-row-ctx', true) : '') +
        _jobsRowButtons(c, st === 'unseen' || st === 'error', true) +
        sig.trail +
        _jobsTimeSpan(timeStr, timeW) +
    '</div>';
}
// A 'Completed Today' row: check icon + title + 'Today, h:mm AM'.
function _jobsTodayRowHtml(c, timeW) {
    var timeStr = _jobsTodayTimeStr(c);
    var st = _jobsChatState(c.id);
    // Design A: completed rows show the muted check (or a status dot for edge
    // states) via _jobsStateIndicatorHtml; unread = bold title + trailing blue
    // dot, current = tinted selected row + accent bar — both from _jobsRowSignals.
    var _todayIndicator = _jobsStateIndicatorHtml(st, c.id);
    var sig = _jobsRowSignals(c.id, st);
    return '<div class="jobs-dropdown-row jobs-today-row' + sig.cls + '" ' +
        'data-chat-id="' + escapeHtml(c.id) + '" onclick="toggleJobsRowAccordion(\'' + escapeJsString(c.id) + '\')">' +
        _todayIndicator +
        '<div class="jobs-row-main">' +
            '<div class="jobs-row-title">' + escapeHtml(_jobsChatTitleText(c)) + '</div>' +
            _jobsProgressBadgeHtml(c.id) +
        '</div>' +
        _jobsPinBtnHtml(c) +
        (typeof _contextCircleHtml === 'function' ? _contextCircleHtml(c.id, 'jobs-row-ctx', true) : '') +
        _jobsTodayRowButtons(c) +
        sig.trail +
        _jobsTimeSpan(timeStr, timeW) +
    '</div>';
}
// Build the header + Active/Recent/Done tabs + panels + footer. Returns '' when
// there are no chats to show at all (keeps the dropdown clean for action-only runs).
function _renderJobsChatTabs(activeRowsHtml, activeCount, selectedTab) {
    var doneChats = getDoneChatsList();
    // #743: same Active-section dedupe as _jobsExpandBuckets' activeIds filter —
    // a chat still in the Active section (lingering / unread / paused / stuck /
    // errored) must not ALSO render under Completed Today.
    var todayChats = getCompletedTodayChats().filter(function(c) { return !_isChatInActiveSection(c.id); });
    var pinnedChats = getPinnedChatsList();
    if (!activeCount && !doneChats.length && !pinnedChats.length) return '';
    var activePanel = (activeRowsHtml && activeRowsHtml.length) ? activeRowsHtml
        : '<div class="jobs-tab-empty">' + escapeHtml(t('No chats running right now')) + '</div>';
    var pinnedHtml = '';
    // Don't duplicate a pinned chat that is ALSO in the Active list above — it
    // already shows there (with a filled pin button). #743: use THE section
    // classifier (_isChatInActiveSection, the same predicate the Active rows are
    // built from at :2710) instead of a hand-rolled 3-predicate mirror that had
    // drifted — the mirror knew nothing about errored / paused / stuck chats, so
    // a pinned chat in one of those states rendered twice.
    var pinnedToShow = pinnedChats.filter(function(c) { return !_isChatInActiveSection(c.id); });
    if (pinnedToShow.length) {
        var _pinW = _jobsTimeColWidth(pinnedToShow.map(_jobsHistTimeStr));
        pinnedHtml = '<div class="jobs-subhead menu-section-title jobs-subhead-pinned"><span class="section-icon">' + UI_ICONS.pin + '</span>' + escapeHtml(t('Pinned')) + '</div>' +
            // Per-row try/catch: one bad chat must not blank the section.
            pinnedToShow.map(function(c) { try { return _jobsPinnedRowHtml(c, _pinW); } catch (e) { console.warn('jobs: pinned row render failed', e); return ''; } }).join('');
    }
    var todayHtml = '';
    if (todayChats.length) {
        var _todayW = _jobsTimeColWidth(todayChats.map(_jobsTodayTimeStr));
        todayHtml = '<div class="jobs-subhead menu-section-title"><span class="section-icon">' + UI_ICONS.check + '</span>' + escapeHtml(t('Completed Today')) + '</div>' +
            // Per-row try/catch: one bad chat must not blank the section.
            todayChats.map(function(c) { try { return _jobsTodayRowHtml(c, _todayW); } catch (e) { console.warn('jobs: today row render failed', e); return ''; } }).join('');
    }
    var h = '';
    // Title row removed (no dropdown repeats its pill's name); the functional
    // Expand control moved into the tabs row as a compact icon button.
    // Selected tab survives background re-render ticks: renderJobsDropdown
    // reads it from the live DOM and passes it through (defaults to Active).
    var selTab = selectedTab === 'done' ? 'done' : 'active';
    h += '<div class="jobs-tabs" role="tablist">' +
            '<button class="jobs-tab' + (selTab === 'active' ? ' active' : '') + '" data-tab="active" type="button" role="tab" aria-selected="' + (selTab === 'active') + '" onclick="switchJobsTab(\'active\')">' + escapeHtml(t('Active')) + '<span class="jobs-tab-count">' + activeCount + '</span></button>' +
            '<button class="jobs-tab' + (selTab === 'done' ? ' active' : '') + '" data-tab="done" type="button" role="tab" aria-selected="' + (selTab === 'done') + '" onclick="switchJobsTab(\'done\')">' + escapeHtml(t('History')) + '<span class="jobs-tab-count">' + doneChats.length + '</span></button>' +
            '<button type="button" class="jobs-expand-btn" onclick="expandJobsDropdown()" title="' + escapeHtml(t('Expand to full screen')) + '" aria-label="' + escapeHtml(t('Expand to full screen')) + '"><svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg></button>' +
        '</div>';
    h += '<div class="jobs-tab-panel jobs-dropdown-list" data-tab-panel="active" role="tabpanel"' + (selTab === 'active' ? '' : ' style="display:none"') + '>' + activePanel + pinnedHtml + todayHtml + '</div>';
    h += '<div class="jobs-tab-panel jobs-dropdown-list" data-tab-panel="done" role="tabpanel"' + (selTab === 'done' ? '' : ' style="display:none"') + '>' +
            _renderJobsHistoryPanel(doneChats) + '</div>';
    return h;
}
// ---- History panel: quick-search + Today/This Week/This Month grouping ------
// History (formerly 'Done') panel: a quick-search box above the finished chats,
// which are grouped under Today / This Week / This Month / Older subheads. The
// search mirrors the full History view (matches title + message/tool content via
// chatMatchesSearch) but filters only these History rows.
var _jobsHistoryQuery = '';
function _renderJobsHistoryPanel(doneChats) {
    _ensureJobsHistorySearchBound();
    var searchVal = escapeHtml(_jobsHistoryQuery || '');
    var bar = '<div class="jobs-history-search">' +
        '<span class="jobs-history-search-icon">' + (UI_ICONS.search || '') + '</span>' +
        '<input type="text" id="jobs-history-search-input" class="jobs-history-search-input" ' +
            'placeholder="' + escapeHtml(t('Search history\u2026')) + '" value="' + searchVal + '" ' +
            'autocomplete="off" aria-label="' + escapeHtml(t('Search history chats')) + '" />' +
        (searchVal ? '<button type="button" class="jobs-history-search-clear" title="' + escapeHtml(t('Clear search')) + '" aria-label="' + escapeHtml(t('Clear search')) + '">\u00d7</button>' : '') +
    '</div>';
    return bar + '<div class="jobs-history-results">' + _renderJobsHistoryResults(doneChats) + '</div>';
}
// Bind (once) the History quick-search via event delegation on document. The
// search input + clear button are re-created on every dropdown render, so a
// delegated listener is more reliable than per-element inline handlers.
var _jobsHistorySearchBound = false;
function _ensureJobsHistorySearchBound() {
    if (_jobsHistorySearchBound) return;
    _jobsHistorySearchBound = true;
    document.addEventListener('input', function(e) {
        var tgt = e.target;
        if (tgt && tgt.id === 'jobs-history-search-input') onJobsHistorySearch(tgt.value);
    });
    document.addEventListener('click', function(e) {
        var tgt = e.target;
        if (tgt && tgt.closest && tgt.closest('.jobs-history-search-clear')) {
            e.stopPropagation();
            e.preventDefault();
            clearJobsHistorySearch();
        }
    });
}
// Build the grouped (Today / This Week / This Month / Older) History rows,
// honoring the current quick-search query. doneChats is optional — recomputed
// from getDoneChatsList() when omitted (e.g. on a search-only re-render).
function _renderJobsHistoryResults(doneChats) {
    var chatsArr = doneChats || (typeof getDoneChatsList === 'function' ? getDoneChatsList() : []);
    var q = (_jobsHistoryQuery || '').trim();
    if (q.length >= 2 && typeof chatMatchesSearch === 'function') {
        chatsArr = chatsArr.filter(function(c) { return chatMatchesSearch(c, q, function() { if ((_jobsHistoryQuery || '').trim() === q) onJobsHistorySearch(_jobsHistoryQuery); }); });
    }
    if (!chatsArr.length) {
        return '<div class="jobs-tab-empty">' + escapeHtml(q ? t('No matching chats') : t('No finished chats')) + '</div>';
    }
    return _renderJobsGroupedRows(chatsArr, 'history');
}
// Group chat rows under date subheads. mode 'history' => Today / This Week /
// This Month / Older; mode 'recent' => Today / This Week (everything not-today
// folds into This Week, since the Recent list is already capped to ~1 week).
// Rolling windows relative to midnight today, so "This Week" is never empty by
// construction the way a Monday-anchored calendar week would be.
function _renderJobsGroupedRows(chatsArr, mode) {
    if (!chatsArr || !chatsArr.length) return '';
    var t0 = new Date(); t0.setHours(0, 0, 0, 0); t0 = t0.getTime();
    var weekAgo = t0 - 7 * 86400000;
    var monthAgo = t0 - 30 * 86400000;
    var groups, order;
    if (mode === 'recent') {
        groups = { today: [], week: [] };
        chatsArr.forEach(function(c) {
            if (_jobsChatTs(c) >= t0) groups.today.push(c); else groups.week.push(c);
        });
        order = [['today', t('Today')], ['week', t('This Week')]];
    } else {
        groups = { today: [], week: [], month: [], older: [] };
        chatsArr.forEach(function(c) {
            var ts = _jobsChatTs(c);
            if (ts >= t0) groups.today.push(c);
            else if (ts >= weekAgo) groups.week.push(c);
            else if (ts >= monthAgo) groups.month.push(c);
            else groups.older.push(c);
        });
        order = [['today', t('Today')], ['week', t('This Week')], ['month', t('This Month')], ['older', t('Older')]];
    }
    var h = '';
    order.forEach(function(g) {
        var arr = groups[g[0]];
        if (!arr.length) return;
        var _gw = _jobsTimeColWidth(arr.map(_jobsHistTimeStr));
        h += '<div class="jobs-subhead menu-section-title"><span class="section-icon">' + UI_ICONS.clock + '</span>' + escapeHtml(g[1]) + '</div>' +
            // Per-row try/catch: one bad chat must not blank the History group.
            arr.map(function(c) { try { return _jobsChatRowHtml(c, 'list', _gw); } catch (e) { console.warn('jobs: history row render failed', e); return ''; } }).join('');
    });
    return h;
}
// Quick-search input handler: re-render ONLY the results list so the input keeps
// focus while the user types.
function onJobsHistorySearch(val) {
    _jobsHistoryQuery = val || '';
    var dd = (typeof _getOpenJobsDropdown === 'function' && _getOpenJobsDropdown()) ||
             (typeof _getVisibleJobsDropdown === 'function' && _getVisibleJobsDropdown());
    if (!dd) return;
    var results = dd.querySelector('.jobs-history-results');
    if (results) results.innerHTML = _renderJobsHistoryResults();
    var bar = dd.querySelector('.jobs-history-search');
    if (!bar) return;
    var clearBtn = bar.querySelector('.jobs-history-search-clear');
    if (_jobsHistoryQuery && !clearBtn) {
        clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'jobs-history-search-clear';
        clearBtn.title = t('Clear search');
        clearBtn.setAttribute('aria-label', t('Clear search'));
        clearBtn.textContent = '\u00d7';
        bar.appendChild(clearBtn);
    } else if (!_jobsHistoryQuery && clearBtn) {
        clearBtn.parentNode.removeChild(clearBtn);
    }
}
function clearJobsHistorySearch() {
    _jobsHistoryQuery = '';
    var dd = (typeof _getOpenJobsDropdown === 'function' && _getOpenJobsDropdown()) ||
             (typeof _getVisibleJobsDropdown === 'function' && _getVisibleJobsDropdown());
    if (!dd) return;
    var input = dd.querySelector('#jobs-history-search-input');
    if (input) { input.value = ''; input.focus(); }
    var results = dd.querySelector('.jobs-history-results');
    if (results) results.innerHTML = _renderJobsHistoryResults();
    var bar = dd.querySelector('.jobs-history-search');
    var clearBtn = bar && bar.querySelector('.jobs-history-search-clear');
    if (clearBtn) clearBtn.parentNode.removeChild(clearBtn);
}
// Switch the visible tab panel within the open jobs dropdown.
function switchJobsTab(tabName) {
    var dd = (typeof _getOpenJobsDropdown === 'function' && _getOpenJobsDropdown()) ||
             (typeof _getVisibleJobsDropdown === 'function' && _getVisibleJobsDropdown());
    if (!dd) return;
    // Unknown tab name would hide every panel (blank dropdown) — bail instead.
    var target = null;
    try { target = dd.querySelector('.jobs-tab-panel[data-tab-panel="' + _jobsSelEscape(tabName) + '"]'); } catch (e) {}
    if (!target) return;
    var tabs = dd.querySelectorAll('.jobs-tab');
    for (var i = 0; i < tabs.length; i++) {
        // NEW-T14-1: aria-selected mirrors .active (renderJobsDropdown reads .jobs-tab.active).
        var _sel = tabs[i].getAttribute('data-tab') === tabName;
        tabs[i].classList.toggle('active', _sel);
        tabs[i].setAttribute('aria-selected', String(_sel));
    }
    var panels = dd.querySelectorAll('.jobs-tab-panel');
    for (var j = 0; j < panels.length; j++) {
        panels[j].style.display = (panels[j].getAttribute('data-tab-panel') === tabName) ? '' : 'none';
    }
}
// 'View all' / footer: jump to the full History view.
function openHistoryFromJobsDropdown() {
    if (typeof closeJobsDropdown === 'function') closeJobsDropdown();
    if (typeof openHistoryView === 'function') openHistoryView();
}

// ---- Expand: centered modal of active chats as live progress cards --------
// The jobs dropdown's 'Expand' control opens a centered modal that mirrors the
// dropdown's Active view as three fixed columns — Active, Completed Today and
// Pinned — each stacking its chats as cards showing title + live progress. Kept real-time
// by a 1s polling refresh (diffed, so it only repaints on change) plus the
// renderJobsBadge -> _refreshJobsExpandModal event hook.
var _jobsExpandTimer = null;
function expandJobsDropdown() {
    // Drop the small dropdown — the modal replaces it.
    if (typeof closeJobsDropdown === 'function') { try { closeJobsDropdown(); } catch (e) {} }
    if (document.getElementById('jobs-expand-overlay')) { renderJobsExpandModal(); return; }
    var overlay = document.createElement('div');
    overlay.id = 'jobs-expand-overlay';
    overlay.className = 'jobs-expand-overlay';
    // Click on the backdrop (not the modal) closes it.
    overlay.addEventListener('click', function(e) { if (e.target === overlay) closeJobsExpandModal(); });
    document.body.appendChild(overlay);
    document.addEventListener('keydown', _jobsExpandEscHandler, true);
    renderJobsExpandModal();
    // Real-time progress: poll while the modal is open. renderJobsExpandModal
    // diffs its HTML and only repaints on change, so this stays cheap + flicker-free.
    if (_jobsExpandTimer) clearInterval(_jobsExpandTimer);
    _jobsExpandTimer = setInterval(function() {
        if (!document.getElementById('jobs-expand-overlay')) { clearInterval(_jobsExpandTimer); _jobsExpandTimer = null; return; }
        try { renderJobsExpandModal(); } catch (e) {}
    }, 1000);
}
// Sections-only now: the old columns/sections layout toggle (and its persisted
// localStorage 'jobs_expand_layout' preference) was removed. Any stored value
// is deliberately IGNORED — both the expand modal and the embedded home panel
// always render stacked sections (_jobsExpandBodyHtml).
function _jobsExpandEscHandler(e) {
    if (e && e.key === 'Escape') { e.stopPropagation(); closeJobsExpandModal(); }
}
function closeJobsExpandModal() {
    var overlay = document.getElementById('jobs-expand-overlay');
    if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
    document.removeEventListener('keydown', _jobsExpandEscHandler, true);
    if (_jobsExpandTimer) { clearInterval(_jobsExpandTimer); _jobsExpandTimer = null; }
}
// Re-render the open expand modal in place (preserving scroll) so progress
// content stays live while chats run. No-op when the modal isn't open.
function _refreshJobsExpandModal() {
    if (document.getElementById('jobs-expand-overlay')) {
        try { renderJobsExpandModal(); } catch (e) {}
    }
}
// ---- Shared builders (used by BOTH the expand modal and the home panel) -----
// The three buckets shown by the dropdown's Active view -- Active / Completed
// Today / Pinned -- deduped so a pinned-but-lingering chat only shows once
// (under Active). Returned in render order.
function _jobsExpandBuckets() {
    var chatList = (typeof getActiveChatsList === 'function') ? getActiveChatsList() : [];
    // ONE classification per chat per render. The map is built here and handed
    // back as `keys`, then reused VERBATIM by _homeChatsFilterBarHtml() (pill
    // counts) and _homeChatsApplyFilter() (pill filtering): they read the very
    // same map entry this bucketing decision was made from, so "Active" and the
    // pills cannot disagree about a chat. It also keeps _homeChatFilterKey()'s
    // O(messages) progress-card walk to once per chat instead of three times.
    var keys = {};
    function keyOf(c) {
        if (!c || !c.id) return 'done';
        var k = keys[c.id];
        if (k === undefined) {
            try { k = _homeChatFilterKey(c.id); } catch (e) { k = 'done'; }
            keys[c.id] = k;
        }
        return k;
    }
    // Active = exactly the chats whose classifier key is in
    // HOME_ACTIVE_SECTION_KEYS. This REPLACED a second, non-equivalent
    // 5-predicate re-filter (busy || lingering || unseen || errored || paused)
    // that silently dropped the young-chat rule and knew nothing about the pill
    // keys. Every one of those five conditions now lives in the classifier.
    var activeChats = chatList.filter(function(c) { return !!HOME_ACTIVE_SECTION_KEYS[keyOf(c)]; });
    // Pinned chats sort (stably) to the top of the Active bucket and stay there.
    // By pin holder (core/070 isChatPinHolder) so a pinned chain floats once.
    var _pinHold = {};
    activeChats.forEach(function(c) { _pinHold[c.id] = (typeof isChatPinHolder === 'function') ? isChatPinHolder(c.id) : !!c.pinned; });
    activeChats.sort(function(a, b) { return (_pinHold[b.id] ? 1 : 0) - (_pinHold[a.id] ? 1 : 0); });
    var activeIds = {};
    activeChats.forEach(function(c) { activeIds[c.id] = true; });
    var _pinnedAll = (typeof getPinnedChatsList === 'function' ? getPinnedChatsList() : [])
        .filter(function(c) { return !isChatBusy(c.id) && !activeIds[c.id]; });
    // Completed Today needs the SAME activeIds dedupe as Pinned: without it a chat
    // sitting in the Active bucket (lingering / unread / paused) was ALSO rendered
    // as a Completed-Today card and double-counted in `total`.
    var _todayAll = ((typeof getCompletedTodayChats === 'function') ? getCompletedTodayChats() : [])
        .filter(function(c) { return !activeIds[c.id]; });
    // Cap the two historical buckets (JOBS_BUCKET_MAX); Active stays UNCAPPED.
    // The hidden remainder is disclosed as "+N more" by _jobsExpandBodyHtml.
    var pinnedChats = _pinnedAll.slice(0, JOBS_BUCKET_MAX);
    var todayChats = _todayAll.slice(0, JOBS_BUCKET_MAX);
    // Classify the two historical buckets too, so `keys` covers every chat the
    // pill bar counts (it concats all three buckets). Only the CAPPED slices are
    // classified -- the hidden tail is never rendered or counted.
    pinnedChats.forEach(function(c) { keyOf(c); });
    todayChats.forEach(function(c) { keyOf(c); });
    return {
        active: activeChats, today: todayChats, pinned: pinnedChats,
        keys: keys,
        todayHidden: _todayAll.length - todayChats.length,
        pinnedHidden: _pinnedAll.length - pinnedChats.length,
        total: activeChats.length + pinnedChats.length + todayChats.length
    };
}
// Build the stacked-sections body markup from precomputed buckets. Shared
// verbatim by the modal and the home panel so both render identical cards.
// Callers own the empty-state (total === 0) decision. Sections-only: empty
// sections are skipped, cards flow in a three-per-row grid (see
// .jobs-expand-section-cards).
// cardSink (optional array): receives {id, html} per rendered card so the home
// panel can patch only the cards whose markup changed (_homeChatsPatch).
function _jobsExpandBodyHtml(buckets, cardSink) {
    var activeChats = buckets.active, todayChats = buckets.today, pinnedChats = buckets.pinned;
    function section(label, arr, hidden) {
        if (!arr.length) return '';
        // Truncated bucket (JOBS_BUCKET_MAX): disclose the remainder as a muted
        // "+N more" beside the count. Inline style rather than a new class -- the
        // subhead is already a flex row and no CSS file is in scope for this fix.
        var moreHtml = (hidden > 0)
            ? ' <span class="jobs-expand-more" style="color:var(--text-muted);font-weight:400;text-transform:none;letter-spacing:0;">' + escapeHtml(tn(hidden, '+{count} more', '+{count} more')) + '</span>'
            : '';
        return '<div class="jobs-expand-section">' +
            '<div class="jobs-expand-subhead">' + escapeHtml(label) +
                ' <span class="jobs-expand-col-count">' + arr.length + '</span>' + moreHtml + '</div>' +
            '<div class="jobs-expand-section-cards">' +
                arr.map(function(c) {
                    var h;
                    try { h = _jobsExpandCardHtml(c); } catch (e) { console.warn('jobs: expand card render failed', e); return ''; }
                    if (cardSink && h) cardSink.push({ id: c.id, html: h });
                    return h;
                }).join('') +
            '</div>' +
        '</div>';
    }
    return '<div class="jobs-expand-sections">' +
        section(t('Active'), activeChats, 0) +
        section(t('Completed Today'), todayChats, buckets.todayHidden || 0) +
        section(t('Pinned'), pinnedChats, buckets.pinnedHidden || 0) +
    '</div>';
}
// ---- Home panel state filter (replaces the old columns/sections toggle) ----
// Pills in the home panel head that narrow the listed chats to one progress-
// state group. Groups map the canonical update_action_state values (see
// ACTION_STATES / progressStateMeta / TERMINAL_PROGRESS_STATES):
//   active -> running, waiting (live run, incl. busy chats with no card), plus
//             the run monitor's other still-open states: inside the post-finish
//             linger window, and finished-but-unread within 24 h
//   stuck  -> stuck, needs_input, needs_permission, pending approval / prompt,
//             and USER-PAUSED (all "blocked on the user")
//   pr_opened -> pr_opened
//   pr_merged -> pr_merged (internal state set by markChatPrMerged)
//   done   -> done, finished, finished_with_caveat (+ stopped / no card)
//   error  -> error (+ chats whose last API call failed)
// Session-only (deliberately NOT persisted); 'all' is the default.
var HOME_CHATS_FILTERS = [
    { key: 'all',    label: N_('All') },
    { key: 'active', label: N_('Active') },
    { key: 'stuck',  label: N_('Stuck') },
    { key: 'pr_opened', label: N_('PR opened') },
    { key: 'pr_merged', label: N_('PR merged') },
    { key: 'done',   label: N_('Done') },
    { key: 'error',  label: N_('Errored') }
];
var _homeChatsFilter = 'all';
function setHomeChatsFilter(key) {
    var ok = HOME_CHATS_FILTERS.some(function(f) { return f.key === key; });
    _homeChatsFilter = ok ? key : 'all';
    _homeChatsPointerHeld = false; // our own repaint must not be deferred
    renderHomeActiveChats();
}
// THE classifier for this surface. Returns exactly one key per chat, and that
// key decides EVERYTHING: which section the chat is rendered under
// (HOME_ACTIVE_SECTION_KEYS / _isChatInActiveSection), which pill counts it
// (_homeChatsFilterBarHtml) and whether a selected pill keeps it
// (_homeChatsApplyFilter). It replaced three non-equivalent derivations that
// disagreed -- the old _jobsExpandBuckets()/renderJobsDropdown() 5-predicate
// re-filters chose the population while this function chose the label, which is
// how a chat ended up under the "Active" header being counted as "Done".
//
// Precedence, highest first:
//   1 blocked on the user (approval / prompt_user / stuck-ish card / Pause) -> 'stuck'
//   2 a live run                                                            -> 'active'
//   3 an unresolved failure                                                 -> 'error'
//   4 still open work for the monitor (linger window, unread <24 h)         -> 'active'
//   5 the terminal progress card                        -> 'pr_opened' / 'pr_merged' / 'done'
function _homeChatFilterKey(chatId) {
    // 1) BLOCKED ON YOU. Nothing can advance until the user acts, so this
    //    outranks everything -- including an actively "running" flag, which for
    //    an approval-blocked or user-paused chat is a lie (isChatBusy() counts a
    //    pending approval as busy, and a Pause keeps the loop in its abort
    //    window). Mirrors _jobsChatState()'s attention/paused precedence.
    if ((typeof chatHasPendingApproval === 'function' && chatHasPendingApproval(chatId)) ||
        (typeof chatHasPendingPrompt === 'function' && chatHasPendingPrompt(chatId))) return 'stuck';
    var prog = (typeof getChatProgressStateFor === 'function') ? getChatProgressStateFor(chatId) : null;
    var st = prog && prog.state;
    if (st === 'stuck' || st === 'needs_input' || st === 'needs_permission') return 'stuck';
    // A user-paused run is unfinished work waiting on the user to resume it
    // (getActiveChatsList() step 7 admits it for exactly that reason). Before
    // this arm it fell all the way through to 'done', which is why a paused chat
    // sat under "Active" while the pills counted it as "Done".
    if (typeof _isChatUserPaused === 'function' && _isChatUserPaused(chatId)) return 'stuck';
    // 2) A LIVE RUN wins over a stale non-terminal card (and over no card).
    var busy = (typeof isChatBusy === 'function') && isChatBusy(chatId);
    if (busy && !isTerminalProgressState(st)) return 'active';
    // 3) UNRESOLVED FAILURE. _isChatErrored() already lets a terminal-SUCCESS
    //    card outrank a stale mid-run API error (see its own guard), so testing
    //    it here -- before the linger/unread arms -- cannot mislabel a
    //    successful chat; it only makes sure a failed one reads red instead of
    //    being swallowed by 'active'.
    if (_isChatErrored(chatId)) return 'error';
    if (st === 'error') return 'error';
    // 4) STILL OPEN WORK for the run monitor. These three arms are what the old
    //    _jobsExpandBuckets() re-filter used to decide section membership with,
    //    while this classifier ignored them entirely -- the root of the
    //    disagreement. They now produce the key, so membership and label are one
    //    decision. 'active' (not 'done') is correct for all three: the chat is
    //    work the user has not closed out yet.
    if (busy) return 'active';                                  // busy behind a stale terminal card
    if (_isChatLingering(chatId)) return 'active';               // finished < ACTIVE_CHAT_LINGER_MS ago
    if (_isChatUnseen(chatId)) return 'active';                  // finished, unread, < UNSEEN_CHAT_MAX_AGE_MS
    // 5) FINISHED: the progress card has the last word.
    if (st === 'pr_opened') return 'pr_opened';
    if (st === 'pr_merged') return 'pr_merged';
    if (isTerminalProgressState(st)) return 'done'; // done / finished / finished_with_caveat
    // Run over without a terminal card (stale running/waiting, stopped, none).
    return 'done';
}
// Section membership, derived from THE classifier and nothing else. This is the
// only predicate any surface may use to answer "is this chat in the Active
// section?" -- renderJobsDropdown()'s Active rows and (via the per-render key
// map) _jobsExpandBuckets() both go through it. Throwing chats degrade to
// 'done' -> not Active, matching _homeChatsFilterBarHtml()'s existing fallback.
function _isChatInActiveSection(chatId) {
    var k; try { k = _homeChatFilterKey(chatId); } catch (e) { k = 'done'; }
    if (!HOME_ACTIVE_SECTION_KEYS[k]) return false;
    // Errored / stuck and idle > 7 days -> not Active (see _isStaleFailedChat).
    return !_isStaleFailedChat(chatId, Date.now(), k);
}
// Apply the current filter to _jobsExpandBuckets() output. Returns fresh
// bucket arrays (never mutates the input) with a recomputed total.
function _homeChatsApplyFilter(buckets) {
    if (_homeChatsFilter === 'all') return buckets;
    // Reads buckets.keys -- the SAME map _jobsExpandBuckets() bucketed with and
    // _homeChatsFilterBarHtml() counted, so the selected pill can never hide a
    // row it just counted (the "clicking a pill empties a visibly full list"
    // bug). _homeChatFilterKey() is only re-called for a chat the map somehow
    // misses, which cannot happen for these three arrays.
    var keys = buckets.keys || {};
    function match(c) {
        var k = keys[c.id];
        if (k === undefined) { try { k = _homeChatFilterKey(c.id); } catch (e) { k = 'done'; } }
        return k === _homeChatsFilter;
    }
    var out = {
        active: buckets.active.filter(match),
        today: buckets.today.filter(match),
        pinned: buckets.pinned.filter(match),
        keys: keys
    };
    out.total = out.active.length + out.today.length + out.pinned.length;
    return out;
}
// The pill bar (right-aligned in the panel head). Pills for empty groups are
// hidden — unless that group is the currently selected filter, which stays
// visible so the user can see why the list is empty and switch back to All.
function _homeChatsFilterBarHtml(buckets) {
    var all = buckets.active.concat(buckets.today, buckets.pinned);
    var keys = buckets.keys || {};
    var counts = {};
    all.forEach(function(c) {
        // buckets.keys is the map _jobsExpandBuckets() bucketed with. Reading it
        // (instead of re-deriving) is what makes the counts and the section
        // headers structurally identical rather than merely similar.
        var k = keys[c.id];
        if (k === undefined) { try { k = _homeChatFilterKey(c.id); } catch (e) { k = 'done'; } }
        counts[k] = (counts[k] || 0) + 1;
    });
    counts.all = all.length;
    return '<div class="home-chats-filters" role="group" aria-label="' + escapeHtml(t('Filter chats by state')) + '">' +
        HOME_CHATS_FILTERS.map(function(f) {
            var n = counts[f.key] || 0;
            if (!n && f.key !== 'all' && _homeChatsFilter !== f.key) return '';
            return '<button class="home-chats-filter-btn f-' + f.key + (_homeChatsFilter === f.key ? ' active' : '') + '"' +
                ' title="' + escapeHtml(t(f.label)) + '" onclick="setHomeChatsFilter(\'' + f.key + '\')">' +
                escapeHtml(t(f.label)) +
                (f.key === 'all' ? '' : '<span class="home-chats-filter-count">' + n + '</span>') +
            '</button>';
        }).join('') +
    '</div>';
}
// ---- Embedded "Active chats" panel on the New Chat / Home page --------------
// Same buckets + card markup as the expand modal, rendered inline UNDER the
// home Actions row (container #home-active-chats). No overlay/backdrop/fixed
// size. Renders nothing (hidden) when all three buckets are empty. Kept live by
// a lightweight self-clearing 1s poll (only while the home view is visible) plus
// the renderJobsBadge() hook. Always sections layout; the head hosts the
// state-filter pills (setHomeChatsFilter) instead of the old layout toggle.
var _homeActiveChatsTimer = null;
// A live innerHTML repaint that lands between mousedown and mouseup destroys
// the pressed element, so the browser never dispatches the click — while chats
// stream, renderJobsBadge() + the 1s poll repaint this panel near-continuously
// and the card buttons (pin / dismiss / open) read as dead. Track "pointer
// held inside the panel" and DEFER repaints until release; the poll (or the
// clicked action's own re-render, which clears the hold) repaints right after.
var _homeChatsPointerHeld = false;
// ---- Fix 7: a repaint must not destroy the user's selection or focus --------
// container.innerHTML = html throws away every node, so an in-progress TEXT
// SELECTION and keyboard focus inside the panel die with it -- up to once per
// second while a chat streams. Scroll offsets were already preserved; these two
// were not (getSelection/activeElement appeared nowhere in the repo).
// Strategy = the (b) DEFER approach, mirroring _homeChatsPointerHeld, plus an
// (a)-style focus restore for the cases we do NOT defer:
//   * defer only for things a repaint would silently ruin and that the user is
//     mid-gesture on: a NON-COLLAPSED selection inside the panel, or focus in an
//     editable field inside it;
//   * a focused BUTTON deliberately does NOT defer -- Chrome focuses a button on
//     click, so treating that as "in use" would freeze the run monitor after
//     every card click. Button focus is RESTORED after the repaint instead;
//   * deferral is capped by HOME_CHATS_DEFER_MAX_MS so it can never starve
//     updates: past the ceiling the monitor repaints regardless.
// It does NOT touch container.style.display, which stays assigned above every
// early return (Fix 3) -- the section can still never vanish.
var HOME_CHATS_DEFER_MAX_MS = 8000;
var _homeChatsDeferSince = 0;
function _homeChatsUserBusyIn(container) {
    if (!container) return false;
    try {
        var ae = document.activeElement;
        if (ae && ae !== document.body && container.contains(ae)) {
            var tag = (ae.tagName || '').toLowerCase();
            if (tag === 'input' || tag === 'textarea' || tag === 'select' || ae.isContentEditable) return true;
        }
        var sel = (typeof window !== 'undefined' && typeof window.getSelection === 'function') ? window.getSelection() : null;
        if (sel && !sel.isCollapsed && sel.rangeCount) {
            var node = sel.getRangeAt(0).commonAncestorContainer;
            if (node && node.nodeType !== 1) node = node.parentNode;
            if (node && container.contains(node)) return true;
        }
    } catch (e) {}
    return false;
}
// Snapshot just enough to find the focused control again after the replace: the
// owning card's stable data-chat-id plus the element's own class + title (the
// card buttons are distinguished by title: Pin chat / Open chat / Remove from
// list). No index is used -- indices shift, which is why the panel repainted.
function _homeChatsFocusKey(container) {
    try {
        var ae = document.activeElement;
        if (!ae || ae === document.body || !container.contains(ae)) return null;
        var card = (typeof ae.closest === 'function') ? ae.closest('.jobs-expand-card') : null;
        return {
            chatId: card ? card.getAttribute('data-chat-id') : null,
            cls: (ae.getAttribute('class') || '').trim(),
            title: ae.getAttribute('title') || ''
        };
    } catch (e) { return null; }
}
function _homeChatsRestoreFocus(container, k) {
    if (!k || (!k.cls && !k.title)) return;
    try {
        var scope = container;
        if (k.chatId) {
            scope = null;
            var cards = container.querySelectorAll('.jobs-expand-card');
            for (var ci = 0; ci < cards.length; ci++) {
                if (cards[ci].getAttribute('data-chat-id') === k.chatId) { scope = cards[ci]; break; }
            }
            if (!scope) return; // the card left the list -- nothing to focus
        }
        // Attribute matching in JS, not a CSS selector: chat ids and titles are
        // arbitrary strings and would need escaping in a selector.
        var cands = scope.querySelectorAll('button, a[href], [tabindex]');
        var el = null, loose = null;
        for (var i = 0; i < cands.length; i++) {
            var cCls = (cands[i].getAttribute('class') || '').trim();
            var cTitle = cands[i].getAttribute('title') || '';
            if (cCls === k.cls && cTitle === k.title) { el = cands[i]; break; }
            if (!loose && k.title && cTitle === k.title) loose = cands[i];
            if (!loose && !k.title && k.cls && cCls === k.cls) loose = cands[i];
        }
        el = el || loose;
        if (el && typeof el.focus === 'function' && el !== document.activeElement) el.focus();
    } catch (e) {}
}
document.addEventListener('pointerdown', function(e) {
    var el = document.getElementById('home-active-chats');
    _homeChatsPointerHeld = !!(el && e.target && el.contains(e.target));
}, true);
document.addEventListener('pointerup', function() {
    // Clear AFTER the click event dispatches (input events beat 0ms timers),
    // so a queued repaint timer can't destroy the target between mouseup and
    // click either. Click handlers that re-render clear the hold themselves.
    setTimeout(function() { _homeChatsPointerHeld = false; }, 0);
}, true);
document.addEventListener('pointercancel', function() { _homeChatsPointerHeld = false; }, true);
// ---------------------------------------------------------------------------
// Per-card scroll preservation (home panel + expand modal share these).
//
// The card body (.jobs-expand-card-body) is NOT the only scroller inside a
// card: the progress output rendered into it is .action-result-output
// (css/23-actions.css:664-672 — max-height:240px; overflow-y:auto) and
// .action-result-args (max-height:160px) — both scroll on their own. Only the
// card body was snapshotted/restored across the 1s repaint, so any scrolling
// the user did inside a NESTED scroller was thrown away every tick, which reads
// as "the card jumps back to the top each time I scroll".
//
// So: snapshot every KNOWN scroller inside each card, keyed by chat id + the
// element's ordinal among that card's matched scrollers (stable across a
// repaint of the same content, and simply a no-op miss if the content really
// changed shape). Both axes are preserved — .action-result-args is
// `white-space: pre; overflow: auto`, so it scrolls horizontally too.
//
// A FIXED selector list (not an overflow heuristic over every descendant) so
// the ordinals stay stable: a heuristic also matches clipped overflow:hidden
// nodes, shifts every ordinal when a scroller appears/disappears earlier in
// document order, and costs O(all nodes) layout reads twice a second.
var JOBS_CARD_SCROLLER_SEL = '.jobs-expand-card-body, .action-result-output, .action-result-args';
function _jobsCardScrollables(cardEl) {
    return cardEl.querySelectorAll(JOBS_CARD_SCROLLER_SEL);
}
function _jobsSnapshotCardScroll(root) {
    var map = {};
    if (!root) return map;
    root.querySelectorAll('.jobs-expand-card').forEach(function(cardEl) {
        var cid = cardEl.getAttribute('data-chat-id');
        if (!cid) return;
        var scrollables = _jobsCardScrollables(cardEl);
        var entries = [];
        for (var i = 0; i < scrollables.length; i++) {
            var el = scrollables[i];
            if (el.scrollTop || el.scrollLeft) entries.push([i, el.scrollTop, el.scrollLeft]);
        }
        if (entries.length) map[cid] = entries;
    });
    return map;
}
function _jobsRestoreCardScroll(root, map) {
    if (!root || !map) return;
    root.querySelectorAll('.jobs-expand-card').forEach(function(cardEl) {
        var cid = cardEl.getAttribute('data-chat-id');
        var entries = cid ? map[cid] : null;
        if (!entries || !entries.length) return;
        var scrollables = _jobsCardScrollables(cardEl);
        entries.forEach(function(pair) {
            var el = scrollables[pair[0]];
            if (!el) return;
            if (pair[1]) el.scrollTop = pair[1];
            if (pair[2]) el.scrollLeft = pair[2];
        });
    });
}
// The user is actively wheel/trackpad scrolling inside the panel: rebuilding the
// DOM under the cursor mid-gesture kills the in-flight scroll even when we
// restore scrollTop afterwards (the gesture is latched to the destroyed node).
// Defer the repaint for a short window after the last scroll, capped by the
// same HOME_CHATS_DEFER_MAX_MS starvation guard as the other defer paths.
var HOME_CHATS_SCROLL_QUIET_MS = 700;
var _homeChatsLastScrollAt = 0;
document.addEventListener('scroll', function(e) {
    var panel = document.getElementById('home-active-chats');
    var tgt = e.target;
    if (panel && tgt && tgt.nodeType === 1 && panel.contains(tgt)) _homeChatsLastScrollAt = Date.now();
}, true);
function renderHomeActiveChats() {
    var container = document.getElementById('home-active-chats');
    var homeContent = document.getElementById('home-content');
    // Off the home view (container absent, or home hidden) -- render nothing and
    // stop the poll so it never runs in the background.
    if (!container || !homeContent || homeContent.offsetParent === null) {
        if (_homeActiveChatsTimer) { clearInterval(_homeActiveChatsTimer); _homeActiveChatsTimer = null; }
        return;
    }
    // Home is on screen: ensure the live-refresh poll runs. It re-enters here and
    // self-clears (above) the moment the home view goes away. Diffed, so each
    // tick is cheap + flicker-free -- mirrors the modal's 1s poll.
    if (!_homeActiveChatsTimer) {
        _homeActiveChatsTimer = setInterval(function() {
            try { renderHomeActiveChats(); } catch (e) {}
        }, 1000);
    }
    // Snapshot scroll (panel body + per-column + per-card body) like the modal,
    // so a live repaint doesn't yank the user mid-scroll. The BODY is the
    // vertical scroller in sections layout and on narrow widths (side panel,
    // <=560px media query), so it must be captured too — otherwise every
    // repaint (1s poll tick or a card expand) resets the list to the top.
    var prevBodyEl = container.querySelector('.home-active-chats-body');
    var prevBodyTop = prevBodyEl ? prevBodyEl.scrollTop : 0;
    var prevBodyLeft = prevBodyEl ? prevBodyEl.scrollLeft : 0;
    var prevCardScroll = _jobsSnapshotCardScroll(container);
    var buckets = _jobsExpandBuckets();
    var rawTotal = buckets.total;
    // Filter pills reflect the UNFILTERED buckets (so per-group counts stay
    // truthful); the body renders the FILTERED set (empty sections skipped by
    // section() inside _jobsExpandBodyHtml, so headers/counts follow along).
    var filterBar = _homeChatsFilterBarHtml(buckets);
    var shown = _homeChatsApplyFilter(buckets);
    var total = shown.total;
    // No chats at all -> render nothing (no chrome) and hide the container
    // entirely. A filter that matches nothing keeps the chrome + pills visible
    // with an inline empty message instead (so the user can switch back).
    var html = '';
    var cardSink = [];
    if (rawTotal) {
        html = '<div class="home-active-chats-inner">' +
            '<div class="home-active-chats-head">' +
                '<span class="home-active-chats-title">' + escapeHtml(t('Active chats')) + '</span>' +
                '<span class="jobs-expand-count">' + total + '</span>' +
                filterBar +
            '</div>' +
            '<div class="home-active-chats-body layout-sections">' +
                (total ? _jobsExpandBodyHtml(shown, cardSink)
                       : '<div class="jobs-expand-empty">' + escapeHtml(t('No chats in this state')) + '</div>') +
            '</div>' +
        '</div>';
    }
    // VISIBILITY FIRST -- applied BEFORE both early returns below and never gated
    // on either of them. ui/030-home-view.js re-creates this container with an
    // inline style="display:none", so while this assignment sat AFTER the diff /
    // pointer guards, a single skipped repaint left the whole section invisible
    // even though it had chats to show. Only the innerHTML replace may be
    // deferred; whether the section is on screen at all must not be.
    container.style.display = rawTotal ? '' : 'none';
    // Diff (last HTML stored on the container node, like the modal) -- skip the
    // repaint + flicker when nothing changed.
    // Nothing pending -> no deferral debt (so a selection made during a quiet
    // spell still gets the full HOME_CHATS_DEFER_MAX_MS grace when a change
    // finally arrives).
    if (container._homeLastHtml === html) { _homeChatsDeferSince = 0; return; }
    // Pointer pressed inside the panel: skip this repaint WITHOUT updating
    // _homeLastHtml, so the press target stays alive and the click actually
    // fires; the deferred content lands on the next poll tick / action render.
    if (_homeChatsPointerHeld) return;
    // Fix 7: the user is selecting text / typing inside the panel -- defer the
    // innerHTML replace (same shape as the pointer guard: _homeLastHtml is NOT
    // updated, so the next tick retries). Capped so it can never starve: past
    // HOME_CHATS_DEFER_MAX_MS the run monitor repaints anyway.
    if (_homeChatsUserBusyIn(container) ||
        (Date.now() - _homeChatsLastScrollAt) < HOME_CHATS_SCROLL_QUIET_MS) {
        if (!_homeChatsDeferSince) _homeChatsDeferSince = Date.now();
        if ((Date.now() - _homeChatsDeferSince) < HOME_CHATS_DEFER_MAX_MS) return;
    }
    _homeChatsDeferSince = 0;
    // Keyboard focus survives the replace (fix 7): snapshot before, restore after.
    var _focusKey = _homeChatsFocusKey(container);
    container._homeLastHtml = html;
    _homeChatsPatch(container, html, cardSink);
    // Restore scroll positions after the repaint (body first — it's the outer
    // scroller; columns/cards scroll independently inside it).
    var newBodyEl = container.querySelector('.home-active-chats-body');
    if (newBodyEl) {
        newBodyEl.scrollTop = prevBodyTop;
        newBodyEl.scrollLeft = prevBodyLeft;
    }
    _jobsRestoreCardScroll(container, prevCardScroll);
    // Focus last: after the scroll restores, so focusing a control cannot fight
    // the scrollTop we just wrote back.
    _homeChatsRestoreFocus(container, _focusKey);
}
// Flash fix: a change to ANY card (a running chat's progress text, spinner,
// context ring, PR state) used to replace the WHOLE panel's innerHTML, so
// every card was rebuilt each 1s poll tick that saw a change -- restarting
// their CSS animations/transitions and dropping hover state, i.e. all cards
// "flashed" every couple of seconds while anything streamed. Now: when the
// panel skeleton (everything except the cards: head, pills, section headers,
// card order) is unchanged, only the cards whose own markup changed are
// swapped (outerHTML); untouched cards keep their live DOM nodes. Any
// skeleton change (membership, order, counts, filter) falls back to the full
// replace.
function _homeChatsSkeleton(html, cards) {
    var s = html;
    for (var i = 0; i < cards.length; i++) {
        var at = s.indexOf(cards[i].html);
        if (at === -1) return null;
        s = s.slice(0, at) + '\u0000' + cards[i].id + '\u0000' + s.slice(at + cards[i].html.length);
    }
    return s;
}
function _homeChatsPatch(container, html, cards) {
    cards = cards || [];
    var skel = _homeChatsSkeleton(html, cards);
    var prevMap = container._homeCardHtml || null;
    var map = {};
    cards.forEach(function(c) { map[c.id] = c.html; });
    var patched = false;
    if (skel !== null && prevMap && container._homeSkeleton === skel) {
        patched = true;
        var live = {};
        container.querySelectorAll('.jobs-expand-card').forEach(function(el) {
            live[el.getAttribute('data-chat-id')] = el;
        });
        // The live DOM must still hold EVERY card (someone may have cleared or
        // replaced the container's content since the last paint, e.g. the
        // modal closing): otherwise patch nothing and fall back to a full paint.
        for (var j = 0; j < cards.length; j++) { if (!live[cards[j].id]) { patched = false; break; } }
        for (var i = 0; i < cards.length && patched; i++) {
            var c = cards[i];
            if (prevMap[c.id] === c.html) continue;
            var el = live[c.id];
            if (!el) { patched = false; break; }
            _homeChatsPatchCard(el, prevMap[c.id], c.html);
        }
    }
    if (!patched) container.innerHTML = html;
    container._homeSkeleton = skel;
    container._homeCardHtml = map;
    return patched;
}
// Swap one changed card. Finer than outerHTML: when the old and new card have
// the same child layout (head / actions rail / body / drawer), only the
// children whose markup changed are replaced and the root's attributes are
// synced in place -- so a running chat whose progress text changed keeps its
// head spinner, context ring and PR cards (no animation restart / hover drop).
// Anything unexpected falls back to a whole-card outerHTML swap.
function _homeChatsPatchCard(el, prevHtml, html) {
    try {
        if (typeof prevHtml !== 'string' || !el.children || typeof document === 'undefined' || !document.createElement) throw 0;
        var mk = function(h) { var tp = document.createElement('template'); tp.innerHTML = h; return tp.content && tp.content.firstElementChild; };
        var a = mk(prevHtml), b = mk(html);
        if (!a || !b || a.tagName !== b.tagName || a.children.length !== b.children.length || el.children.length !== b.children.length) throw 0;
        var i, at;
        for (i = el.attributes.length - 1; i >= 0; i--) {
            at = el.attributes[i].name;
            if (!b.hasAttribute(at)) el.removeAttribute(at);
        }
        for (i = 0; i < b.attributes.length; i++) {
            at = b.attributes[i];
            if (el.getAttribute(at.name) !== at.value) el.setAttribute(at.name, at.value);
        }
        var oldKids = Array.prototype.slice.call(a.children), newKids = Array.prototype.slice.call(b.children);
        var liveKids = Array.prototype.slice.call(el.children);
        // Swap a changed child via its outerHTML setter, NEVER by moving the
        // parsed <template> node in: the MV3 CSP polyfill
        // (platform/extension/csp-polyfill.js) rewrites onclick="..." to
        // data-_ev-click and binds it only for nodes inserted through
        // innerHTML/outerHTML/insertAdjacentHTML; its innerHTML scan of the
        // <template> sees no children (they live in .content), so template
        // nodes carry unbound handlers and the rail's open/pin/dismiss
        // buttons went dead after any patch.
        for (i = 0; i < newKids.length; i++) {
            if (oldKids[i].outerHTML !== newKids[i].outerHTML) liveKids[i].outerHTML = newKids[i].outerHTML;
        }
    } catch (e) {
        el.outerHTML = html;
    }
}
function renderJobsExpandModal() {
    var overlay = document.getElementById('jobs-expand-overlay');
    if (!overlay) return;
    var prevBody = overlay.querySelector('.jobs-expand-body');
    var prevScroll = prevBody ? prevBody.scrollTop : 0;
    // Card bodies scroll too (progress content, max-height capped). Snapshot
    // their scrollTop keyed by chat id so a live repaint doesn't yank the user
    // back to the top of the card they were reading.
    // (nested scrollers included — see _jobsSnapshotCardScroll)
    var prevCardScroll = _jobsSnapshotCardScroll(overlay);
    // Buckets (Active / Completed Today / Pinned) shared with the embedded home
    // panel via _jobsExpandBuckets() so both surfaces render identical cards.
    var buckets = _jobsExpandBuckets();
    var total = buckets.total;
    var closeIcon = UI_ICONS.close || '\u00d7';
    var cardSink = [];
    var body = total
        ? _jobsExpandBodyHtml(buckets, cardSink)
        : '<div class="jobs-expand-empty">' + escapeHtml(t('No active chats right now')) + '</div>';
    var html =
        '<div class="jobs-expand-modal" role="dialog" aria-label="' + escapeHtml(t('Active chats')) + '">' +
            '<div class="jobs-expand-head">' +
                '<span class="jobs-expand-title">' + escapeHtml(t('Active Chats')) + '</span>' +
                '<span class="jobs-expand-count">' + total + '</span>' +
                '<button class="jobs-expand-close" aria-label="' + escapeHtml(t('Close')) + '" onclick="closeJobsExpandModal()">' + closeIcon + '</button>' +
            '</div>' +
            '<div class="jobs-expand-body layout-sections">' + body + '</div>' +
        '</div>';
    // Diff: skip the repaint (and its flicker) when nothing changed.
    if (overlay._jobsLastHtml === html) {
        if (prevBody) prevBody.scrollTop = prevScroll;
        return;
    }
    overlay._jobsLastHtml = html;
    // Same per-card patch as the home panel (flash fix): unchanged cards keep
    // their live nodes; any skeleton change falls back to a full replace.
    _homeChatsPatch(overlay, html, cardSink);
    var newBody = overlay.querySelector('.jobs-expand-body');
    if (newBody) newBody.scrollTop = prevScroll;
    _jobsRestoreCardScroll(overlay, prevCardScroll);
}
// One active chat as a card: status indicator + title + open button, with the
// chat's progress content (label / status / tasks / output) as the card body.
function _jobsExpandCardHtml(c) {
    var st = (typeof _jobsChatState === 'function') ? _jobsChatState(c.id) : 'done';
    // Design A: same three channels as the dropdown rows (see _jobsRowSignals).
    var indicator = _jobsStateIndicatorHtml(st, c.id);
    var sig = _jobsRowSignals(c.id, st);
    var trail = sig.trail;
    // Cards only (dropdown rows keep check + trailing dot): an unread finished
    // chat shows the blue unread dot IN PLACE of the done check, not next to
    // it. Read cards keep the check; spinner / bell / state dots untouched.
    var unreadDot = '<span class="jobs-unread-dot" aria-hidden="true"></span>';
    if (/ jobs-unread\b/.test(sig.cls) && (st === 'done' || st === 'unseen') && indicator.indexOf('jobs-row-check') !== -1) {
        indicator = unreadDot;
        trail = trail.replace(unreadDot, '');
    }
    var idJs = escapeJsString(c.id);
    // Progress only in the scrollable body — sub-agent rows live in a drawer
    // docked INSIDE the card but BELOW the body scroll, so they stay visible
    // while the progress scrolls, and expand on their own via the delegated
    // data-worker-toggle listener.
    var prog = (typeof getChatProgressStateFor === 'function') ? getChatProgressStateFor(c.id) : null;
    var workers = (typeof _jobsAccWorkersHtml === 'function') ? _jobsAccWorkersHtml(c.id) : '';
    // PR cards (chat + its sub-agents; the chat sidebar's .pr-sidebar-item
    // cards) sit at the top of the drawer, directly above the worker cards; a
    // chat with PRs but no workers still gets the drawer so its PRs stay visible.
    var prCards = _jobsCardPrCardsHtml(c.id);
    var drawer = prCards + workers;
    // Pin toggle (shared with the dropdown rows — same chat.pinned flag) +
    // dismiss (always visible; omitted on pinned cards, matching _jobsRowButtons:
    // pinned chats are never hidden, unpin first).
    var pinned = (typeof isChatPinned === 'function') ? isChatPinned(c.id) : !!c.pinned;
    var pinBtn = (typeof _jobsPinBtnHtml === 'function') ? _jobsPinBtnHtml(c) : '';
    var dismissBtn = pinned ? '' :
        '<button class="jobs-row-btn danger jobs-card-dismiss" title="' + escapeHtml(t('Remove from list')) + '" onclick="event.stopPropagation();dismissChatFromJobs(\'' + idJs + '\')">' + UI_ICONS.close + '</button>';
    return '<div class="jobs-expand-card state-' + escapeHtml(st) + sig.cls + '" data-chat-id="' + escapeHtml(c.id) + '">' +
        // Head stays ONE direct child of the card (_homeChatsPatchCard swaps
        // children 1:1). Inside it: leading indicator + title line (title +
        // trailing dot) on row 1, the status pill on its own row 2 under the
        // title (2-column grid, see .jobs-expand-card-head in 23-actions.css)
        // so neither the title nor the pill gets squeezed.
        '<div class="jobs-expand-card-head">' +
            indicator +
            '<div class="jobs-expand-card-titleline">' +
                '<div class="jobs-expand-card-title">' + escapeHtml(_jobsChatTitleText(c)) + '</div>' +
                trail +
            '</div>' +
            _jobsProgressBadgeHtml(c.id) +
        '</div>' +
        // Action icons stacked vertically in a rail on the card's right side
        // (grid area "actions", spanning the head + body rows), top to bottom:
        // open chat, context ring, pin, dismiss (close).
        '<div class="jobs-expand-card-actions">' +
            '<button class="jobs-row-btn" title="' + escapeHtml(t('Open chat')) + '" onclick="event.stopPropagation();openChatFromExpand(\'' + idJs + '\')">' + UI_ICONS.chat + '</button>' +
            (typeof _contextCircleHtml === 'function' ? _contextCircleHtml(c.id, 'jobs-row-ctx', true) : '') +
            pinBtn +
            dismissBtn +
        '</div>' +
        '<div class="jobs-expand-card-body">' + _jobsAccordionBodyHtml(prog) + '</div>' +
        (drawer ? '<div class="jobs-expand-card-workers" data-workers-for="' + escapeHtml(c.id) + '">' + drawer + '</div>' : '') +
    '</div>';
}
// PRs pushed by a chat AND its sub-agents, deduped by URL, each with a state
// ('open' | 'merged' | 'closed'). Same sources as the version sidebar's Pull
// Requests section (renderVersionSidebar, 120-ui-utils.js): the message scan
// (getPushedPRsForChat) over the chat + getSubAgentChatsForChat, then the
// durable workspace meta.prs union (_sidebarMetaPRs) for entries stamped with
// this chat / one of its subs / root_chat_id. State: live _sidebarPRState,
// else the meta stamp (state / merged_at), else 'open'.
function _jobsCardPrs(chatId) {
    var out = [];
    if (!chatId || typeof chats === 'undefined' || !chats) return out;
    var seen = {};
    var subIds = {};
    // worker: sub-agent name for the PR card's worker chip (like the sidebar).
    function add(pr, worker) {
        if (!pr || !pr.url || seen[pr.url]) return;
        seen[pr.url] = true;
        out.push({ url: pr.url, number: pr.number, title: pr.title || '', branch: pr.branch || '', base: pr.base || '', worker: worker || null });
    }
    var scan = (typeof getPushedPRsForChat === 'function') ? getPushedPRsForChat : null;
    try { if (scan && chats[chatId]) scan(chats[chatId]).forEach(add); } catch (e) { /* skip */ }
    var subs = [];
    try { subs = (typeof getSubAgentChatsForChat === 'function') ? (getSubAgentChatsForChat(chatId) || []) : []; } catch (e) { subs = []; }
    subs.forEach(function(sc) {
        if (!sc || !sc.chatId) return;
        subIds[sc.chatId] = sc.name || sc.chatId; // truthy; doubles as the worker chip label
        try { if (scan && sc.chat) scan(sc.chat).forEach(function(pr) { add(pr, sc.name); }); } catch (e) { /* skip */ }
    });
    // Home page may render before any chat sidebar warmed the meta cache.
    try { if (typeof _sidebarMetaPRs !== 'undefined' && _sidebarMetaPRs === null && typeof _refreshSidebarMetaPRs === 'function') _refreshSidebarMetaPRs(); } catch (e) { /* best effort */ }
    var meta = (typeof _sidebarMetaPRs !== 'undefined' && Array.isArray(_sidebarMetaPRs)) ? _sidebarMetaPRs : [];
    var metaByUrl = {};
    meta.forEach(function(p) {
        if (!p || !p.url) return;
        metaByUrl[p.url] = p;
        if (p.chatId === chatId || subIds[p.chatId] || p.root_chat_id === chatId) add(p, (p.chatId !== chatId && subIds[p.chatId]) || null);
    });
    var live = (typeof _sidebarPRState !== 'undefined' && _sidebarPRState) ? _sidebarPRState : {};
    out.forEach(function(pr) {
        var st = live[pr.url];
        var m = metaByUrl[pr.url];
        if (st !== 'merged' && st !== 'closed' && st !== 'open' && st !== 'merging') {
            st = (m && (m.state === 'merged' || m.merged_at)) ? 'merged' : (m && m.state === 'closed' ? 'closed' : 'open');
        }
        pr.state = st;
        if (!pr.title && m && m.title) pr.title = m.title;
    });
    return out;
}
// PR cards for an active-chat card, or '' when the chat tree has no PRs. Each
// card is the chat sidebar's PR card (renderPrSidebarItemHtml,
// ui/120-ui-utils.js): title, #N + worker chip, Merged/Closed state or the
// merge button, opening the PR in a new tab without toggling the card. Also
// nudges the shared background GitHub state refresh (throttled per URL in
// _refreshSidebarPRStates) so open PRs flip to merged/closed.
function _jobsCardPrCardsHtml(chatId) {
    var prs = _jobsCardPrs(chatId);
    if (!prs.length || typeof renderPrSidebarItemHtml !== 'function') return '';
    try { if (typeof _refreshSidebarPRStates === 'function') _refreshSidebarPRStates(prs); } catch (e) { /* best effort */ }
    return '<div class="pr-sidebar-list jobs-card-prs">' +
        prs.map(function(pr) {
            return renderPrSidebarItemHtml(pr, pr.state, { stopPropagation: true });
        }).join('') +
    '</div>';
}
// Open a chat from an expand-modal card: close the modal, then navigate (which
// also marks the chat seen, clearing its unread/bold state).
function openChatFromExpand(chatId) {
    closeJobsExpandModal();
    if (typeof openChatFromJobsDropdown === 'function') openChatFromJobsDropdown(chatId);
}
// Accordion: toggle an inline progress panel right under the clicked chat row
// (inside the dropdown) instead of a floating popover. One open at a time;
// clicking the same row again collapses it. The chat-icon button still opens
// the chat (it stops propagation so this row handler doesn't fire).
function toggleJobsRowAccordion(chatId) {
    var dd = (typeof _getOpenJobsDropdown === 'function') ? _getOpenJobsDropdown() : null;
    if (!dd) return;
    var sel = _jobsSelEscape(chatId);
    var rows;
    // A malformed id could still make the selector throw — fail soft.
    try { rows = dd.querySelectorAll('.jobs-dropdown-row[data-chat-id="' + sel + '"]'); }
    catch (e) { return; }
    var row = null;
    for (var i = 0; i < rows.length; i++) {
        if (rows[i].offsetParent !== null) { row = rows[i]; break; }
    }
    if (!row) row = rows[0];
    if (!row) return;
    // Toggle off if this row's accordion is already open.
    var nx = row.nextElementSibling;
    if (nx && nx.classList.contains('jobs-row-accordion') && nx.getAttribute('data-acc-for') === chatId) {
        nx.parentNode.removeChild(nx);
        row.classList.remove('acc-open');
        return;
    }
    // Multiple accordions may stay open at once — each row toggles only its own.
    var acc = document.createElement('div');
    acc.className = 'jobs-row-accordion';
    acc.setAttribute('data-acc-for', chatId);
    acc.innerHTML = _jobsAccordionContentHtml(chatId);
    row.parentNode.insertBefore(acc, row.nextSibling);
    row.classList.add('acc-open');
}
// Action-row variant of toggleJobsRowAccordion: toggles an inline progress
// accordion directly below the action row (keyed on data-action-id) so an action
// behaves like a chat row instead of opening a popover.
function toggleJobsActionAccordion(actionId) {
    var dd = (typeof _getOpenJobsDropdown === 'function') ? _getOpenJobsDropdown() : null;
    if (!dd) return;
    var sel = _jobsSelEscape(actionId);
    var rows;
    // A malformed id could still make the selector throw — fail soft.
    try { rows = dd.querySelectorAll('.jobs-dropdown-row[data-action-id="' + sel + '"]'); }
    catch (e) { return; }
    var row = null;
    for (var i = 0; i < rows.length; i++) {
        if (rows[i].offsetParent !== null) { row = rows[i]; break; }
    }
    if (!row) row = rows[0];
    if (!row) return;
    // Toggle off if this row's accordion is already open.
    var nx = row.nextElementSibling;
    if (nx && nx.classList.contains('jobs-row-accordion') && nx.getAttribute('data-acc-for') === actionId) {
        nx.parentNode.removeChild(nx);
        row.classList.remove('acc-open');
        return;
    }
    var acc = document.createElement('div');
    acc.className = 'jobs-row-accordion';
    acc.setAttribute('data-acc-for', actionId);
    acc.innerHTML = _jobsActionAccordionContentHtml(actionId);
    row.parentNode.insertBefore(acc, row.nextSibling);
    row.classList.add('acc-open');
}
// Build the inline progress content for a chat's accordion (label, status,
// done/error output, task checklist) — mirrors the progress popover body.
function _jobsAccordionContentHtml(chatId) {
    var current = (typeof getChatProgressStateFor === 'function') ? getChatProgressStateFor(chatId) : null;
    var html = _jobsAccordionBodyHtml(current);
    // After the chat's own progress, list its sub-agents using the SAME worker
    // card component the parent-chat sidebar Workers panel uses (robot icon,
    // live tool-call counter, context ring). Each card is click-to-expand to
    // reveal that sub's progress — the document-level delegated listener in
    // 175-sub-agent-ui.js (data-worker-toggle) drives it here too.
    var workers = _jobsAccWorkersHtml(chatId);
    if (workers) html += '<div class="jobs-acc-workers">' + workers + '</div>';
    return html;
}
// Sub-agents header + worker-card list for a chat, or '' when it has none.
// Shared by the dropdown accordion (inline, inside .jobs-acc-workers) and the
// expand modal (as a docked drawer under the card).
function _jobsAccWorkersHtml(chatId) {
    if (typeof subAgentsForChatTree !== 'function' || typeof _workerCardHtml !== 'function') return '';
    var subs = subAgentsForChatTree(chatId);
    if (!subs.length) return '';
    return '<div class="jobs-acc-workers-header">' +
            '<span class="jobs-acc-workers-title">' + escapeHtml(t('Workers')) + '</span>' +
            '<span class="jobs-acc-workers-count">' + subs.length + '</span>' +
        '</div>' +
        '<div class="jobs-acc-workers-list">' + subs.map(_workerCardHtml).join('') + '</div>';
}
// Inline progress for an action row's accordion — mirrors a chat row. Prefers the
// live update_action_state progress from the action's background chat, falling
// back to the action's own mirrored fields (a just-started action whose chat has
// not executed an update yet).
function _jobsActionAccordionContentHtml(actionId) {
    var a = (typeof activeActions !== 'undefined') ? activeActions[actionId] : null;
    if (!a) return _jobsAccEmptyHtml();
    var current = (a.chatId && typeof getChatProgressStateFor === 'function') ? getChatProgressStateFor(a.chatId) : null;
    if (!current) {
        current = { state: a.state, label: a.label, status_message: a.status_message, tasks: a.tasks, output: a.output };
    }
    return _jobsAccordionBodyHtml(current);
}
// Deliberate empty state shared by every progress surface (dropdown accordion,
// expand-modal card, home card): a muted clock icon + text instead of bare copy.
function _jobsAccEmptyHtml() {
    return '<div class="jobs-acc-empty">' +
        '<span class="jobs-acc-empty-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15.5 13.5"></polyline></svg></span>' +
        '<span class="jobs-acc-empty-text">' + escapeHtml(t('No progress reported yet')) + '</span>' +
    '</div>';
}
// Shared inline-progress body for chat-row and action-row accordions. `current`
// is a {state,label,status_message,tasks,output} snapshot or null.
function _jobsAccordionBodyHtml(current) {
    if (!current) return _jobsAccEmptyHtml();
    var s = current.state || 'running';
    var headHtml = current.label ? '<div class="jobs-acc-label">' + escapeHtml(current.label) + '</div>' : '';
    var statusHtml = current.status_message ? '<div class="jobs-acc-status">' + escapeHtml(current.status_message) + '</div>' : '';
    var tasksHtml = '';
    if (Array.isArray(current.tasks) && current.tasks.length) {
        tasksHtml = '<div class="action-result-tasks">' +
            current.tasks.map(function(task) {
                // Task entries come from tool args / persisted state — skip nulls.
                if (!task) return '';
                var icn = task.status === 'done' ? UI_ICONS.check :
                          (task.status === 'error' ? UI_ICONS.close :
                          (task.status === 'running' ? UI_ICONS.spinner : UI_ICONS.clock));
                return '<div class="action-task status-' + escapeHtml(task.status || 'pending') + '">' +
                    '<span class="action-task-icon">' + icn + '</span>' +
                    '<span class="action-task-label">' + escapeHtml(task.label || '') + '</span>' +
                '</div>';
            }).join('') +
        '</div>';
    }
    var outputHtml = '';
    if (current.output && isTerminalProgressState(s)) {
        var bs = String.fromCharCode(92);
        var normalized = String(current.output).split(bs + 'n').join('\n').split(bs + 't').join('\t');
        var rendered = (typeof formatContent === 'function') ? formatContent(normalized) : escapeHtml(normalized);
        outputHtml = '<div class="action-result-output markdown-body">' + rendered + '</div>';
    }
    if (!headHtml && !statusHtml && !tasksHtml && !outputHtml) {
        return _jobsAccEmptyHtml();
    }
    return headHtml + statusHtml + outputHtml + tasksHtml;
}

function onJobsDropdownRowClick(actionId) {
    var a = activeActions[actionId];
    if (!a) return;
    // Prompt / approval states keep their dedicated interactive popovers — an
    // inline accordion can't host the response UI.
    if (a.state === 'needs_input') { openPendingPromptForAction(actionId); return; }
    if (a.state === 'needs_permission') {
        var ddEl = (typeof _getOpenJobsDropdown === 'function') ? _getOpenJobsDropdown() : null;
        var _selA = _jobsSelEscape(actionId);
        var rowEl = ddEl
            ? ddEl.querySelector('.jobs-dropdown-row[data-action-id="' + _selA + '"]')
            : document.querySelector('.jobs-dropdown-row[data-action-id="' + _selA + '"]');
        var anchor = ddEl || rowEl;
        if (anchor) openPendingApprovalForActionInline(anchor, actionId);
        return;
    }
    // Progress states (running / stuck / done / error / stopped): toggle an inline
    // accordion below the row showing the action's progress — just like a chat row.
    toggleJobsActionAccordion(actionId);
}

// Keep the old function name for backward compat with any lingering callers
function openPendingApprovalForAction(actionId) {
    var a = activeActions[actionId];
    if (!a) return;
    // Same selector-injection hardening as the jobs rows: skill/action names are
    // config-controlled strings — escape them before building the attribute
    // selector, and fail soft if the selector is still unparseable.
    var btn = null;
    try {
        btn = document.querySelector('.action-btn[data-skill-id="' + _jobsSelEscape(a.skillId) + '"][data-action-name="' + _jobsSelEscape(a.actionName) + '"]');
    } catch (e) { btn = null; }
    if (btn) openPendingApprovalForActionInline(btn, actionId);
}

function viewActionChat(actionId) {
    var a = activeActions[actionId];
    if (!a) return;
    if (typeof selectChat === 'function' && chats[a.chatId]) {
        chats[a.chatId]._revealed = true;
        // Persist the reveal flag immediately — don't rely on selectChat to save it.
        if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
        selectChat(a.chatId);
    }
    closeJobsDropdown();
}

// Click handler for an 'Active Chats' dropdown row: show that chat's progress
// in a popover anchored to the open dropdown WITHOUT navigating away from the
// current page. If the chat has no update_action_state progress yet, show a
// 'No progress' popover instead. Only the chat-bubble button
// (openChatFromJobsDropdown) opens the chat.
function onJobsDropdownChatRowClick(chatId) {
    var dropdownEl = (typeof _getOpenJobsDropdown === 'function') ? _getOpenJobsDropdown() : null;
    var _selC = _jobsSelEscape(chatId);
    var rowEl = dropdownEl
        ? dropdownEl.querySelector('.jobs-dropdown-row[data-chat-id="' + _selC + '"]')
        : document.querySelector('.jobs-dropdown-row[data-chat-id="' + _selC + '"]');
    var anchor = dropdownEl || rowEl;
    if (!anchor) return;
    // Toggle: a second click on the same row dismisses its open popover.
    // (_resultPopoverOutside ignores clicks inside the open dropdown, so the
    // popover is still open when this onclick runs.)
    if (_resultPopover && _resultPopover.dataset.popoverType === 'chat-progress' &&
        _resultPopover.dataset.chatId === chatId) {
        closeResultPopover();
        return;
    }
    var progress = (typeof getChatProgressStateFor === 'function') ? getChatProgressStateFor(chatId) : null;
    if (progress) {
        try { openChatProgressPopover(anchor, null, chatId); }
        catch (e) { closeResultPopover(); }
    } else {
        openNoProgressPopover(anchor, chatId);
    }
}

// 'No progress' popover for an Active Chats row whose chat never called
// update_action_state. Same styling + dataset tags as the chat-progress
// popover so the row-click toggle and outside-click dismissal behave the same.
function openNoProgressPopover(anchor, chatId) {
    var anchorRect = _captureAnchorRect(anchor);
    closeResultPopover();
    if (typeof _hideTooltip === 'function') _hideTooltip();
    var c = (typeof chats !== 'undefined') ? chats[chatId] : null;
    var el = document.createElement('div');
    el.className = 'action-result-popover state-running';
    el.innerHTML =
        '<div class="action-result-header">' +
            '<span class="action-result-icon">' + (UI_ICONS.list || UI_ICONS.chat || '') + '</span>' +
            '<div class="action-result-title">' +
                '<div class="action-result-name">' + escapeHtml(_jobsChatTitleText(c)) + '</div>' +
                '<div class="action-result-label">' + escapeHtml(t('No progress reported yet')) + '</div>' +
            '</div>' +
            '<button class="action-result-close" aria-label="' + escapeHtml(t('Close')) + '" onclick="closeResultPopover()">' + UI_ICONS.close + '</button>' +
        '</div>';
    el.dataset.popoverType = 'chat-progress';
    el.dataset.chatId = chatId || '';
    document.body.appendChild(el);
    _resultPopover = el;
    _positionPopover(el, anchorRect);
    setTimeout(function() { document.addEventListener('click', _resultPopoverOutside, true); }, 0);
}

// Open (navigate to) a chat from its Active Chats dropdown row — triggered by
// the chat-bubble button only. Mirrors viewActionChat.
function openChatFromJobsDropdown(chatId) {
    if (typeof selectChat === 'function' && typeof chats !== 'undefined' && chats[chatId]) {
        if (chats[chatId].isBackground) chats[chatId]._revealed = true;
        // Opening a chat you previously removed from the list brings it back.
        // Explicit `false`, not delete -- ONE representation of "not hidden" across
        // page and service worker (see markChatRecentlyFinished).
        if (chats[chatId]._jobsHidden && typeof dispatchChatMeta === 'function') dispatchChatMeta(chatId, { _jobsHidden: false });
        // Persist the reveal flag immediately — don't rely on selectChat to
        // save it. (_revealed is page-put persisted; _jobsHidden rode the
        // chat-meta lane above — FLUX-4C.)
        if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
        selectChat(chatId);
    }
    closeJobsDropdown();
}

// ---------- Pin / dismiss / notification controls (jobs dropdown rows) -------

function _rerenderOpenJobsDropdown() {
    try {
        var dd = (typeof _getOpenJobsDropdown === 'function') ? _getOpenJobsDropdown() : null;
        if (dd && typeof renderJobsDropdown === 'function') renderJobsDropdown(dd);
    } catch (e) {}
}

// Pin/unpin a chat from a jobs row. Pinning un-hides a previously removed chat
// (pinned always wins). Reuses togglePinChat so History + sidebar stay in sync.
function toggleJobsPin(chatId) {
    _homeChatsPointerHeld = false; // our own repaint must not be deferred
    var c = (typeof chats !== 'undefined') ? chats[chatId] : null;
    if (!c) return;
    // Explicit `false`, not delete -- see markChatRecentlyFinished. FLUX-4C:
    // rides the chat-meta lane (SW persists + panels converge).
    // The pin lands on the chain's newest chat (togglePinChat), so un-hide THAT one.
    var _pinNow = (typeof isChatPinned === 'function') ? isChatPinned(chatId) : !!c.pinned;
    var _pinTid = (typeof resolvePinTarget === 'function' && resolvePinTarget(chatId)) || chatId;
    var _pinTc = chats[_pinTid] || c;
    if (!_pinNow && _pinTc._jobsHidden && typeof dispatchChatMeta === 'function') dispatchChatMeta(_pinTid, { _jobsHidden: false });
    if (typeof togglePinChat === 'function') {
        togglePinChat(chatId);
    } else if (typeof dispatchChatMeta === 'function') {
        dispatchChatMeta(chatId, { pinned: !c.pinned });
    }
    if (typeof renderJobsBadge === 'function') { try { renderJobsBadge(); } catch (e) {} }
    _rerenderOpenJobsDropdown();
    _refreshJobsExpandModal();
    if (typeof renderHomeActiveChats === 'function') { try { renderHomeActiveChats(); } catch (e) {} }
}

// Flip a chat's leftover status:'pending' tool-approval rows to a terminal
// status. Cures a 'tools-permission bell that keeps showing on a chat with
// nothing there' (a pending approval persisted from a run that no longer
// exists). Returns true if anything changed.
function _clearChatApprovalRows(c) {
    var changed = false;
    if (c && Array.isArray(c.messages)) {
        c.messages.forEach(function(m) {
            if (m && m.role === 'approval' && m.status === 'pending') {
                // 'denied' is the established terminal status the message renderer
                // and chatHasPendingApproval already understand (mirrors the
                // pause-driven deny path); the marker tags it as a user dismissal.
                m.status = 'denied';
                m.dismissedByUser = true;
                changed = true;
            }
        });
    } else if (c && c.id && !Array.isArray(c.messages)) {
        // Cold-chat eviction: the rows live only in the stored transcript.
        _coldChatApprovalFix(c.id, null, _clearChatApprovalRows);
    }
    return changed;
}

// Cold-chat eviction: apply an approval-row fix to a SKELETON chat. Reads the
// stored row first (read-only) and hydrates only when it actually holds a
// pending approval; after the hydrate it re-reads chats[cid], re-checks
// `guard` (may veto), runs `fix(chat)` and saves only if it changed. Never
// writes over a transcript it could not load.
function _coldChatApprovalFix(cid, guard, fix) {
    if (typeof loadChatRowFromDB !== 'function' || typeof ensureChatPayloads !== 'function') return;
    Promise.resolve().then(function() { return loadChatRowFromDB(cid); }).then(function(row) {
        var has = !!(row && Array.isArray(row.messages) && row.messages.some(function(m) {
            return m && m.role === 'approval' && m.status === 'pending';
        }));
        if (!has) return;
        return Promise.resolve(ensureChatPayloads(cid)).then(function() {
            var live = chats[cid];
            if (!live || !Array.isArray(live.messages)) return;
            if (guard && !guard(cid)) return;
            if (!fix(live)) return;
            if (typeof saveChatsToStorage === 'function') { try { saveChatsToStorage(); } catch (e) {} }
            if (typeof renderJobsBadge === 'function') { try { renderJobsBadge(); } catch (e) {} }
            _rerenderOpenJobsDropdown();
        });
    }).catch(function() {});
}

// Per-chat 'dismiss notification': clears the unseen bell, the error flag, and
// any leftover pending approval (rejecting a live resolver first), then saves
// and re-renders the badge + dropdown.
function dismissChatNotifications(chatId) {
    var c = (typeof chats !== 'undefined') ? chats[chatId] : null;
    if (!c) return;
    if (typeof rejectPendingApprovalsForChat === 'function') {
        try { rejectPendingApprovalsForChat(chatId); } catch (e) {}
    }
    _clearChatApprovalRows(c);
    // FLUX-4C: both fields ride the chat-meta lane in one dispatch — the SW
    // persists + panels converge. The error is cleared to an explicit `null`,
    // NOT deleted — one expressible representation of "dismissed" (readers
    // test truthiness: _isChatErrored `if (!c._lastApiError) return false;`),
    // and a defined value is what last-dispatch-wins propagates.
    if (typeof dispatchChatMeta === 'function') dispatchChatMeta(chatId, { lastViewedAt: Date.now(), _lastApiError: null });
    if (typeof clearUnseenFinishedChat === 'function') { try { clearUnseenFinishedChat(chatId); } catch (e) {} }
    if (typeof renderJobsBadge === 'function') { try { renderJobsBadge(); } catch (e) {} }
    _rerenderOpenJobsDropdown();
}

// Remove a chat from the jobs-dropdown lists (Active/Recent/Done/Today) without
// deleting it from History. Pinned chats are never hidden — unpin first.
function dismissChatFromJobs(chatId) {
    _homeChatsPointerHeld = false; // our own repaint must not be deferred
    var c = (typeof chats !== 'undefined') ? chats[chatId] : null;
    if (!c || ((typeof isChatPinned === 'function') ? isChatPinned(chatId) : c.pinned)) return;
    if (typeof rejectPendingApprovalsForChat === 'function') {
        try { rejectPendingApprovalsForChat(chatId); } catch (e) {}
    }
    _clearChatApprovalRows(c);
    // FLUX-4C: all three fields in one chat-meta dispatch (SW persists +
    // panels converge); defined-null error clear per dismissChatNotifications.
    if (typeof dispatchChatMeta === 'function') dispatchChatMeta(chatId, { _jobsHidden: true, lastViewedAt: Date.now(), _lastApiError: null });
    if (typeof clearUnseenFinishedChat === 'function') { try { clearUnseenFinishedChat(chatId); } catch (e) {} }
    if (typeof renderJobsBadge === 'function') { try { renderJobsBadge(); } catch (e) {} }
    _rerenderOpenJobsDropdown();
    _refreshJobsExpandModal();
    if (typeof renderHomeActiveChats === 'function') { try { renderHomeActiveChats(); } catch (e) {} }
}

// One-shot boot reconciliation: a status:'pending' approval row that survives a
// page reload can never be answered (the requesting run's in-memory resolver is
// gone), yet it keeps a permission bell lit on a chat with 'nothing there'.
// Flip those to 'cancelled'. We only touch chats that are NOT actively running
// AND have no live resolver in pendingToolApprovals, so an in-session parked
// approval is never disturbed.
var _staleApprovalSweepDone = false;
function _chatHasLiveApprovalEntry(cid) {
    if (typeof pendingToolApprovals !== 'object' || !pendingToolApprovals) return false;
    return Object.keys(pendingToolApprovals).some(function(k) {
        var e = pendingToolApprovals[k];
        return e && e.chatId === cid;
    });
}
function _staleApprovalGuard(cid) {
    if (typeof isChatActivelyRunning === 'function' && isChatActivelyRunning(cid)) return false;
    return !_chatHasLiveApprovalEntry(cid);
}
function _staleApprovalFlip(c) {
    var ch = false;
    c.messages.forEach(function(m) {
        if (m && m.role === 'approval' && m.status === 'pending') {
            m.status = 'denied';
            m.staleSweep = true;
            ch = true;
        }
    });
    return ch;
}
function reconcileStaleApprovals() {
    if (_staleApprovalSweepDone) return;
    _staleApprovalSweepDone = true;
    if (typeof chats === 'undefined' || !chats) return;
    var changed = false;
    Object.keys(chats).forEach(function(cid) {
        var c = chats[cid];
        if (!c) return;
        if (!Array.isArray(c.messages)) {
            // Cold-chat eviction: a skeleton at boot. Check its stored row;
            // hydrate + flip only if it holds a pending approval and is idle.
            if (!_staleApprovalGuard(cid)) return;
            _coldChatApprovalFix(cid, _staleApprovalGuard, _staleApprovalFlip);
            return;
        }
        if (typeof isChatActivelyRunning === 'function' && isChatActivelyRunning(cid)) return;
        if (_chatHasLiveApprovalEntry(cid)) return;
        c.messages.forEach(function(m) {
            if (m && m.role === 'approval' && m.status === 'pending') {
                m.status = 'denied';
                m.staleSweep = true;
                changed = true;
            }
        });
    });
    if (changed) {
        if (typeof saveChatsToStorage === 'function') { try { saveChatsToStorage(); } catch (e) {} }
        if (typeof renderJobsBadge === 'function') { try { renderJobsBadge(); } catch (e) {} }
        _rerenderOpenJobsDropdown();
    }
}

// ---------- Re-render on state change ----------

// Update every action button in the DOM that matches this action.
function refreshActionButtons(actionId) {
    var a = activeActions[actionId];
    var buttons = document.querySelectorAll('.action-btn');
    buttons.forEach(function(btn) {
        var sid = btn.getAttribute('data-skill-id');
        var an = btn.getAttribute('data-action-name');
        if (!sid || !an) return;
        var thisActionId = getActionId(sid, an);
        if (thisActionId !== actionId) return;
        var skill = skills[sid];
        var action = skill ? (skill.actions || []).filter(function(x){ return x.name === an; })[0] : null;
        if (!action) return;
        var d = a ? {
            state: a.state,
            label: a.label || action.name
        } : { state: 'idle', label: action.name };
        // Preserve placement-* + inline- classifiers
        var placementCls = ['placement-header','placement-home','placement-chat','placement-live','placement-sidebar','placement-inline']
            .filter(function(c){ return btn.classList.contains(c); }).join(' ');
        var interruptedCls = (a && a.reloadInterrupted) ? ' reload-interrupted' : '';
        var pausedCls = (a && a._isPaused) ? ' is-paused' : '';
        btn.className = 'action-btn state-' + d.state + (placementCls ? ' ' + placementCls : '') + interruptedCls + pausedCls;
        // The primary icon stays as the action's own icon — don't swap it
        var labelEl = btn.querySelector('.action-btn-label');
        // Same display rule as renderActionButton (:1082): the stored label is an
        // English N_() default or agent text; translate at display time only.
        if (labelEl) labelEl.textContent = d.state === 'idle' ? action.name : (d.label ? t(d.label) : action.name);
        // Update or insert the status badge
        var badge = btn.querySelector('.action-btn-badge');
        var badgeIcon = getStateBadgeIcon(d.state, pausedCls ? 'is-paused' : '');
        if (badgeIcon) {
            if (!badge) {
                badge = document.createElement('span');
                badge.className = 'action-btn-badge';
                badge.setAttribute('aria-hidden', 'true');
                btn.appendChild(badge);
            }
            badge.innerHTML = badgeIcon;
        } else if (badge) {
            badge.remove();
        }
    });
}

// Tracks the previous set of active action IDs so we know when to fully
// re-render the live-pill rows (membership change) vs. just refresh styles
// on the existing pills (in-place state tick).
var _prevLiveActionIdsKey = '';

// Register global state change listener
onActionStateChange(function(actionId) {
    refreshActionButtons(actionId);
    renderJobsBadge();
    // Live pills: if the SET of active actions changed (one started or was
    // dismissed), re-render the header + home live rows. State-only ticks
    // fall through to refreshActionButtons which mutates the DOM in place.
    var ids = Object.keys(activeActions).sort().join('|');
    if (ids !== _prevLiveActionIdsKey) {
        _prevLiveActionIdsKey = ids;
        renderLiveActionPills();
    }
    var openDropdown = _getOpenJobsDropdown();
    if (openDropdown) renderJobsDropdown(openDropdown);
    // If the user is staring at the popover for this action, keep its contents
    // in sync — without this, tasks/label/output frozen at the moment of click.
    _refreshOpenActionPopover(actionId);
    // Header labels may have changed length — re-evaluate overflow.
    // Use the rAF-debounced scheduler so frequent state ticks (spinner etc.)
    // don't trigger one full layout recompute per call.
    if (typeof _scheduleHeaderResponsive === 'function') _scheduleHeaderResponsive();
    else if (typeof applyHeaderActionsResponsive === 'function') applyHeaderActionsResponsive();
    // Same recompute for the home-header live row — it has its own (lighter)
    // responsive collapse that the chat-header scheduler doesn't reach.
    if (typeof _scheduleHomeHeaderResponsive === 'function') _scheduleHomeHeaderResponsive();
});

// ---------- Placement container rendering ----------
// Called on init and after skill activation changes, to populate
// home / chat / sidebar containers with buttons. The header-actions and
// home-header-actions are populated separately by renderLiveActionPills().

function renderAllActionPlacements() {
    // Sidebar (in the nav area)
    var sidebar = document.getElementById('sidebar-actions-row');
    if (sidebar) {
        var shtml = renderActionsForPlacement('sidebar', 'placement-sidebar');
        sidebar.innerHTML = shtml;
        sidebar.style.display = shtml ? '' : 'none';
    }
    // Chat (near chat input, above it)
    var chat = document.getElementById('chat-actions-row');
    if (chat) {
        var chtml = renderActionsForPlacement('chat', 'placement-chat');
        chat.innerHTML = chtml;
        chat.style.display = chtml ? '' : 'none';
    }
    // Live action pills in the header + on the home page — these are populated
    // from `activeActions` (running / not-yet-dismissed), NOT from skill
    // `show:` config. See renderLiveActionPills().
    renderLiveActionPills();
    // Home — re-rendered by renderHome() each time it's shown; if home container exists, repopulate
    var home = document.getElementById('home-actions-row');
    if (home) {
        home.innerHTML = renderActionsForPlacement('home', 'placement-home');
    }
    renderJobsBadge();
}

// =============================================
// HEADER RESPONSIVE COLLAPSE
// =============================================
// Strategy (priority-plus pattern, applied to the WHOLE header):
//   1. Render the header normally.
//   2. If the header overflows its width, collapse `.header-actions` to
//      icon-only mode (labels hidden).
//   3. If it STILL overflows, walk the children of `.header-controls` from
//      LOWEST to HIGHEST priority and stash them in a single "More" dropdown,
//      one at a time, until everything fits.
//   4. The dropdown is always positioned with position:fixed so it escapes
//      any overflow:hidden parent and is never clipped by the sidebar.
//
// Items declare their priority via getCollapsePriority() below — the lowest
// priority items collapse first. The settings button and toggle-sidebar button
// always stay visible. Action buttons collapse last (after the various status
// pills) since they're the most directly actionable.

var _headerObserver = null;
var _headerMoreOpen = false;
var _headerOriginalParents = []; // [{el, parent, nextSibling}] for restoring stashed items

// Priority table — LOWER number = collapse FIRST. Items not listed default to
// 100 so they remain visible. Selectors are matched in order; the first
// matching selector wins.
var HEADER_COLLAPSE_PRIORITY = [
    // #credits-display (usage) lives inside #model-name and collapses with it.
    { sel: '#storage-display',           priority: 10 },
    { sel: '#ws-header-status',          priority: 15 },
    { sel: '#active-tab-indicator',      priority: 20 },
    { sel: '#model-name',                priority: 25 },
    { sel: '#ext-sn-status',             priority: 30 },
    { sel: '#ext-expand-btn',            priority: 35 },
    { sel: '#ext-reload-btn',            priority: 45 },
    // Action buttons (one entry per child of #header-actions)
    { sel: '.header-actions > .action-btn', priority: 60 },
    { sel: '#jobs-badge-wrapper',        priority: 80 },
    // settings, toggle-sidebar, browser-controls input — not collapsible (no entry)
];

function _getCollapsePriority(el) {
    for (var i = 0; i < HEADER_COLLAPSE_PRIORITY.length; i++) {
        var entry = HEADER_COLLAPSE_PRIORITY[i];
        if (el.matches && el.matches(entry.sel)) return entry.priority;
    }
    return null; // null = not collapsible
}

// Public entrypoint. Recompute the responsive layout. Called on init,
// every action state change, every render, and on resize (debounced).
function applyHeaderActionsResponsive() {
    var header = document.querySelector('.main-header');
    var controls = header && header.querySelector('.header-controls');
    if (!header || !controls) return;

    // Don't tear down the dropdown while the user has it open. The next
    // recompute will run as soon as they close it (outside-click handler).
    if (controls.querySelector('.action-more-wrap.open')) return;

    // Short-circuit: header already fits and nothing is stashed.
    if (header.scrollWidth <= header.clientWidth + 1 &&
        _headerOriginalParents.length === 0 &&
        !controls.querySelector(':scope > .action-more-wrap')) {
        return;
    }

    // Suppress the MutationObserver while we move DOM ourselves — our own
    // restores/stashes would otherwise trigger another recompute and loop.
    _silenceMutations++;
    // Cleared on the next macrotask so any pending mutation microtasks see
    // the silence flag still set and skip themselves.
    setTimeout(function() { _silenceMutations--; }, 0);

    // Restore items to original positions, then re-collapse if needed.
    _restoreStashedHeaderItems();
    var actions = document.getElementById('header-actions');
    if (actions) actions.classList.remove('icons-only', 'has-overflow');

    _attachHeaderObserver(header);

    // ----- Step 1: fits with full labels? -----
    if (header.scrollWidth <= header.clientWidth + 1) return;

    // ----- Step 2: collapse action buttons to icon-only -----
    if (actions && actions.children.length) {
        actions.classList.add('icons-only');
    }
    if (header.scrollWidth <= header.clientWidth + 1) return;

    // ----- Step 3: stash items into the More dropdown by priority -----
    var moreWrap = _ensureHeaderMoreDropdown(controls);
    var panel = moreWrap.querySelector('.action-more-panel');
    panel.innerHTML = '';

    // Collect currently-visible items with a defined priority. Action buttons
    // are enumerated individually so they collapse one at a time.
    var collapsibles = [];
    Array.prototype.slice.call(controls.children).forEach(function(child) {
        if (child === moreWrap) return;
        if (child.id === 'header-actions') {
            Array.prototype.slice.call(child.children).forEach(function(btn) {
                if (!btn.classList || !btn.classList.contains('action-btn')) return;
                if (getComputedStyle(btn).display === 'none') return;
                var p = _getCollapsePriority(btn);
                if (p != null) collapsibles.push({ el: btn, priority: p, fromActions: true });
            });
            return;
        }
        if (getComputedStyle(child).display === 'none') return;
        var p = _getCollapsePriority(child);
        if (p != null) collapsibles.push({ el: child, priority: p, fromActions: false });
    });

    // Sort: lowest priority first (collapse first)
    collapsibles.sort(function(a, b) { return a.priority - b.priority; });

    var stashed = 0;
    for (var i = 0; i < collapsibles.length; i++) {
        if (header.scrollWidth <= header.clientWidth + 1) break;
        _stashItem(collapsibles[i].el, panel, collapsibles[i].fromActions);
        stashed++;
    }

    if (stashed === 0) {
        // Nothing was stashed this round — the wrap exists but has no items.
        // Remove it so the empty trigger doesn't dangle in the header.
        if (moreWrap.parentNode) moreWrap.parentNode.removeChild(moreWrap);
    } else if (actions && actions.children.length === 0) {
        actions.style.display = 'none';
    }
}

// Move a header item into the More dropdown panel, remembering where it came
// from so we can put it back on the next recompute.
function _stashItem(el, panel, fromActions) {
    _headerOriginalParents.push({
        el: el,
        parent: el.parentNode,
        nextSibling: el.nextSibling,
        prevDisplay: el.style.display || '',
        fromActions: !!fromActions
    });
    // Wrap each item in a row so the dropdown has consistent padding/hover.
    var row = document.createElement('div');
    row.className = 'header-more-row' + (fromActions ? ' from-actions' : '');
    panel.appendChild(row);
    row.appendChild(el);
    // The element may have been forcibly hidden by a media query (e.g.
    // a status pill on mobile). Inside the dropdown we always want it visible.
    el.style.display = '';
}

// Move stashed items back to their original positions but DO NOT destroy the
// More wrap itself — leave it in place so its click handlers and DOM identity
// survive across recomputes. The recompute caller is responsible for removing
// the wrap at the end if it's no longer needed.
function _restoreStashedHeaderItems() {
    var actions = document.getElementById('header-actions');
    if (actions) actions.style.display = '';

    if (!_headerOriginalParents.length) return;
    _headerOriginalParents.forEach(function(rec) {
        rec.el.style.display = rec.prevDisplay;
        if (rec.parent && rec.parent.isConnected) {
            if (rec.nextSibling && rec.nextSibling.parentNode === rec.parent) {
                rec.parent.insertBefore(rec.el, rec.nextSibling);
            } else {
                rec.parent.appendChild(rec.el);
            }
        }
    });
    _headerOriginalParents = [];
    // Clear the dropdown panel contents but keep the wrap so its click
    // handlers remain wired to the same DOM node.
    var morewrap = document.querySelector('.header-controls > .action-more-wrap');
    if (morewrap) {
        var panel = morewrap.querySelector('.action-more-panel');
        if (panel) panel.innerHTML = '';
    }
}

function _ensureHeaderMoreDropdown(controls) {
    var existing = controls.querySelector(':scope > .action-more-wrap');
    if (existing) return existing;
    var wrap = _buildHeaderMoreButton();
    // Insert just before the settings button so settings always stays visible
    // on the far right.
    var settings = controls.querySelector(':scope > .settings-btn');
    if (settings) controls.insertBefore(wrap, settings);
    else controls.appendChild(wrap);
    return wrap;
}

function _buildHeaderMoreButton() {
    var wrap = document.createElement('div');
    wrap.className = 'action-more-wrap';
    wrap.innerHTML =
        '<button type="button" class="action-btn action-more-btn" aria-label="' + escapeHtml(t('More')) + '" aria-haspopup="true" aria-expanded="false" title="' + escapeHtml(t('More')) + '">' +
            '<span class="action-btn-primary" aria-hidden="true">' +
                '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>' +
            '</span>' +
        '</button>' +
        '<div class="action-more-panel" role="menu"></div>';
    var btn = wrap.querySelector('.action-more-btn');
    btn.addEventListener('click', function(e) {
        e.stopPropagation();
        _toggleHeaderMore(wrap);
    });
    return wrap;
}

function _toggleHeaderMore(wrap) {
    var open = wrap.classList.toggle('open');
    _headerMoreOpen = open;
    var btn = wrap.querySelector('.action-more-btn');
    if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) _positionHeaderMorePanel(wrap);
}

// Position the dropdown panel right under its trigger button using fixed
// coordinates. This avoids being clipped by .main-header's overflow context
// or appearing behind sidebars/other elements.
function _positionHeaderMorePanel(wrap) {
    var btn = wrap.querySelector('.action-more-btn');
    var panel = wrap.querySelector('.action-more-panel');
    if (!btn || !panel) return;
    var rect = btn.getBoundingClientRect();
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var GAP = 6;
    var EDGE = 6;
    // Rule 10 (i18n): the panel is END-aligned under its trigger -- right-aligned
    // in LTR, mirrored to left-aligned in RTL (the header controls sit on the
    // left there). Every horizontal write below is mirrored on this flag, and
    // each branch clears the opposite side so a stale inline value never wins.
    var rtl = typeof i18nDir === 'function' && i18nDir() === 'rtl';

    // Reset before measuring — otherwise stale max-height/positions skew the
    // natural size we need for clamping below.
    panel.style.position = 'fixed';
    panel.style.top = '0px';
    panel.style.left = rtl ? '0px' : 'auto';
    panel.style.right = rtl ? 'auto' : '0px';
    panel.style.bottom = 'auto';
    panel.style.maxHeight = (vh - 2 * EDGE) + 'px';
    panel.style.maxWidth = (vw - 2 * EDGE) + 'px';

    // Force a layout flush so offsetWidth/offsetHeight are fresh.
    var panelW = panel.offsetWidth;
    var panelH = panel.offsetHeight;

    // ---- Vertical positioning ----
    // Prefer below the button. If not enough room AND there's more room above,
    // flip above. Always clamp inside [EDGE, vh-EDGE].
    var spaceBelow = vh - rect.bottom - GAP;
    var spaceAbove = rect.top - GAP;
    var top, maxH;
    if (panelH <= spaceBelow || spaceBelow >= spaceAbove) {
        top = rect.bottom + GAP;
        maxH = Math.max(80, vh - top - EDGE);
    } else {
        // Open above
        maxH = Math.max(80, spaceAbove - EDGE);
        top = Math.max(EDGE, rect.top - GAP - Math.min(panelH, maxH));
    }
    // Final clamp — should never start above the top of the viewport.
    if (top < EDGE) top = EDGE;
    if (top + Math.min(panelH, maxH) > vh - EDGE) {
        // Panel would still spill off bottom — shrink instead of moving up.
        maxH = vh - top - EDGE;
    }

    // ---- Horizontal positioning ----
    if (rtl) {
        // RTL mirror: left-align under the button; clamp so right edge >= EDGE.
        var left = Math.max(EDGE, rect.left);
        var rightIfLeft = vw - left - panelW;
        if (rightIfLeft < EDGE) {
            // Too wide to left-align cleanly — pin to the right (start) edge.
            panel.style.left = 'auto';
            panel.style.right = EDGE + 'px';
        } else {
            panel.style.right = 'auto';
            panel.style.left = left + 'px';
        }
    } else {
        // Right-align under the button by default; clamp so left edge >= EDGE.
        var right = Math.max(EDGE, vw - rect.right);
        var leftIfRight = vw - right - panelW;
        if (leftIfRight < EDGE) {
            // Panel is too wide to right-align cleanly — fall back to a left-aligned
            // position that fits inside the viewport.
            panel.style.right = 'auto';
            panel.style.left = EDGE + 'px';
        } else {
            panel.style.left = 'auto';
            panel.style.right = right + 'px';
        }
    }

    panel.style.top = top + 'px';
    panel.style.maxHeight = maxH + 'px';
}

// Close the More dropdown on outside click
document.addEventListener('click', function(e) {
    var wrap = document.querySelector('.action-more-wrap.open');
    if (!wrap) return;
    if (!wrap.contains(e.target)) {
        wrap.classList.remove('open');
        var btn = wrap.querySelector('.action-more-btn');
        if (btn) btn.setAttribute('aria-expanded', 'false');
    }
});

// Watch the header for changes. ResizeObserver catches resizes; MutationObserver
// catches async reveals (e.g. #ext-sn-status flipping from display:none to
// visible) that don't change the box size in side-panel flex layouts.
// Both go through the same rAF-debounced scheduler.
var _headerResizeRaf = null;
var _silenceMutations = 0; // bumped while we move DOM ourselves to avoid loops

function _scheduleHeaderResponsive() {
    if (_headerResizeRaf) cancelAnimationFrame(_headerResizeRaf);
    _headerResizeRaf = requestAnimationFrame(function() {
        _headerResizeRaf = null;
        applyHeaderActionsResponsive();
    });
}

function _attachHeaderObserver(headerEl) {
    if (_headerObserver) return;
    if (typeof ResizeObserver === 'function') {
        _headerObserver = new ResizeObserver(_scheduleHeaderResponsive);
        _headerObserver.observe(headerEl);
    }
    var controls = headerEl.querySelector('.header-controls');
    if (!controls) return;
    if (_headerObserver) _headerObserver.observe(controls);
    if (typeof MutationObserver === 'function') {
        new MutationObserver(function(mutations) {
            if (_silenceMutations > 0) return;
            // Ignore mutations inside the More dropdown itself (e.g. the .open
            // class flipping when the user clicks the trigger). Those are
            // internal UI state, not changes to the header layout.
            var relevant = mutations.some(function(m) {
                return !(m.target.closest && m.target.closest('.action-more-wrap'));
            });
            if (!relevant) return;
            _scheduleHeaderResponsive();
        }).observe(controls, {
            attributes: true,
            attributeFilter: ['style', 'class', 'hidden'],
            subtree: true
        });
    }
}

window.addEventListener('resize', _scheduleHeaderResponsive);

// Reposition the More dropdown panel if it's open during a scroll/resize.
window.addEventListener('scroll', function() {
    var wrap = document.querySelector('.action-more-wrap.open');
    if (wrap) _positionHeaderMorePanel(wrap);
}, true);

// Poll for the first 5 seconds after load so async reveals (SN status, model
// name, credits, etc.) trigger a recompute even in side-panel mode where the
// observers don't always fire. The function short-circuits when there's
// nothing to do, so this is essentially free.
var _headerBootPoll = setInterval(function() {
    if (typeof applyHeaderActionsResponsive === 'function') applyHeaderActionsResponsive();
}, 250);
setTimeout(function() { clearInterval(_headerBootPoll); }, 5000);

// Close jobs dropdown when clicking outside its wrapper. Multiple dropdowns
// (header + home) coexist in the DOM — only one can be open at a time.
// Clicking inside the result popover should NOT close the dropdown either,
// since the popover is anchored to the dropdown.
document.addEventListener('click', function(e) {
    var openDropdown = _getOpenJobsDropdown();
    if (!openDropdown) return;
    var wrapper = openDropdown.closest('.jobs-badge-wrapper');
    if (wrapper && wrapper.contains(e.target)) return;
    if (_resultPopover && _resultPopover.contains(e.target)) return;
    closeJobsDropdown();
});
