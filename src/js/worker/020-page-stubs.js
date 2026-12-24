// =============================================================
// AppAgent SW runtime — page-only function stubs.
//
// The shared agent loop (030-agent-loop.js) doesn't call render
// functions directly anymore (PR1 made it event-driven), BUT
// the shared utilities it DOES call — getProviderById, isChatPaused,
// processToolResultForCache, etc. — sometimes reach into things
// that don't exist here. The page-side handlers in
// 036-agent-event-handlers-page.js are explicitly NOT loaded in the
// SW bundle (those are page-only). So no one calls renderMessages
// or touches the DOM in the SW context.
//
// This file declares stubs for any page-only globals/functions the
// shared bundle code references at script-load time or at runtime
// from outside the agent loop's event flow. Pattern: declare iff
// not already defined, so the page bundle (which DOES define them)
// is unaffected when these files are loaded there by mistake.
// =============================================================

// Spinner / messages / chat-list rendering — never called in offscreen
// because 035-agent-events.js page handlers are not loaded here. But
// some shared code paths defensively call them outside the event flow
// (e.g. fetchCredits → updateContextIndicator). Stub everything.
// Page-only helpers that shared code (agent-loop, llm-streaming, api-messages,
// system-prompt) reaches into. Stubs are no-ops for DOM-y ones; real impls
// for pure functions. These match the page-side originals' contract.
//
// getSkillsSummaryForPrompt: builds the ACTIVE SKILLS block in the system
//   prompt. Page-side lives in ui/070-dashboard-ui.js; replicated here for
//   the SW so callLLMStreaming → getSystemPromptWithContext doesn't throw.
if (typeof getSkillsSummaryForPrompt !== 'function') {
    var getSkillsSummaryForPrompt = function() {
        if (typeof skills !== 'object' || !skills) return '';
        var list = Object.values(skills);
        if (list.length === 0) return '';
        var active = list.filter(function(s) {
            if (!((typeof activeSkills === 'object') && activeSkills && activeSkills[s.id])) return false;
            // devOnly skills are hidden from the prompt outside dev mode —
            // keep in sync with the page original in ui/070-dashboard-ui.js.
            if (typeof isSkillDevHidden === 'function' && isSkillDevHidden(s.id)) return false;
            return true;
        });
        if (active.length === 0) return '';
        var out = '\n\nACTIVE SKILLS:\n';
        active.forEach(function(s) {
            var desc = s.description ? ': ' + s.description : '';
            out += '- ' + (s.name || s.id) + ' (id: ' + s.id + ')' + desc + '\n';
        });
        return out;
    };
}

// formatFileSize: pure helper used by buildAPIMessages for the file-attachment
// label. Page-side lives in ui/180-search.js.
if (typeof formatFileSize !== 'function') {
    var formatFileSize = function(bytes) {
        if (!bytes && bytes !== 0) return '';
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
        if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
        return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    };
}

// updateModelDisplayWithProvider: DOM-touching (writes the header model
// label). Stub here — the panel handles its own header from the agent-event
// stream.
if (typeof updateModelDisplayWithProvider !== 'function') var updateModelDisplayWithProvider = function() {};

// Page-only DOM helpers reachable from SW-shared code only in code paths
// the offscreen runtime never enters (page-only entry points concatenated
// into the bundle, or guarded `typeof` checks). Kept as no-op stubs so the
// post-build scanner sees them declared.
//
// PR1-event-bus migration removed several stubs from this set:
//   • updateWorkspaceHeaderStatus — replaced by `workspaceMutated` event.
//   • addVersionHistoryEntry, getRecordVersion, getRecordDisplayValue,
//     getRecordScope — replaced by `recordMutated` event + the DOM-free
//     helpers in core/150-record-helpers.js.
//   • showPauseButton / hidePauseButton / showRetryButton / hideRetryButton /
//     showContinueButton / hideContinueButton / syncPauseButtonUI /
//     refreshContinueButtonForChat — real impls now in app/020-api-messages.js
//     which IS in WORKER_SHARED_FILES, so function-declaration hoisting beats
//     the stub. The page-side event handlers call them through the bus.
if (typeof showSpinner !== 'function') var showSpinner = function() {};
if (typeof hideSpinner !== 'function') var hideSpinner = function() {};
if (typeof showSnackbar !== 'function') var showSnackbar = function() {};
if (typeof renderMessages !== 'function') var renderMessages = function() {};
if (typeof renderChatList !== 'function') var renderChatList = function() {};
if (typeof updateChatTitleHeader !== 'function') var updateChatTitleHeader = function() {};
if (typeof updateContextIndicator !== 'function') var updateContextIndicator = function() {};
if (typeof updateStreamingMessage !== 'function') var updateStreamingMessage = function() {};
if (typeof setLLMConnectionStatus !== 'function') var setLLMConnectionStatus = function() {};
if (typeof fetchCredits !== 'function') var fetchCredits = function() {};
if (typeof refreshClaudeOAuthUsage !== 'function') var refreshClaudeOAuthUsage = function() {};

// =============================================================
// Intentional SW-bundle gaps — declared as no-ops to satisfy the
// post-build identifier scanner (build/build.js::scanSwBundleGaps).
//
// Each of the symbols below is page-only (DOM, modals, view nav,
// version-XML fetch helpers) and is referenced from SW-shared
// files only in code paths that the offscreen routing layer
// (worker/120-tool-routing.js) never enters:
//
//   • UI tool exec functions (executeIframeTool, executeDisplay,
//     etc.) are reachable only via `else if (name === 'iframe_tool')`
//     in tools/020-tool-execution.js — but those tools are headless:false,
//     so executeTool is wrapped to dispatch them to a panel BEFORE the
//     switch is reached.
//   • smart-documents has page-only render helpers (sdocSaveEdit,
//     sdocStartChat, exportAllDocuments, importDocuments, sdocDelete-
//     FromPage, sdocCreateFromPage) co-located with the headless
//     tool dispatcher in the same file. The SW concatenates the
//     whole file, but the page-only paths are only triggered by
//     button clicks in the panel.
//   • core/130-indexeddb.js calls _parseFrontmatter from a skill-
//     backfill path that page-side `loadSkillsFromStorage` triggers;
//     the SW also runs it during boot, so this stub is a fallback
//     for the rare case where the skill-engine helper hasn't been
//     pulled into WORKER_SHARED_FILES.
// =============================================================
if (typeof executeIframeTool !== 'function') var executeIframeTool = async function() { return { success: false, error: 'iframe_tool unavailable in SW context' }; };
if (typeof executeDisplay !== 'function') var executeDisplay = function() { return { success: false, error: 'display unavailable in SW context' }; };
if (typeof executeHtmlWidget !== 'function') var executeHtmlWidget = function() { return { success: false, error: 'html_widget unavailable in SW context' }; };
if (typeof executeWidgetEval !== 'function') var executeWidgetEval = async function() { return { success: false, error: 'widget_eval requires the exact foreground widget render; unavailable in SW context' }; };
if (typeof executeSplitView !== 'function') var executeSplitView = async function() { return { success: false, error: 'split_view unavailable in SW context' }; };
if (typeof executePinWidget !== 'function') var executePinWidget = async function() { return { success: false, error: 'pin_widget unavailable in SW context' }; };
if (typeof executeStartChat !== 'function') var executeStartChat = async function() { return { success: false, error: 'start_chat unavailable in SW context' }; };
if (typeof executePromptUser !== 'function') var executePromptUser = async function() { return { success: false, error: 'prompt_user unavailable in SW context' }; };
if (typeof executeTakeScreenshot !== 'function') var executeTakeScreenshot = async function() { return { success: false, error: 'take_screenshot unavailable in SW context' }; };
if (typeof executeUpdateActionState !== 'function') var executeUpdateActionState = async function() { return { success: false, error: 'update_action_state unavailable in SW context' }; };
if (typeof executeShowActionButton !== 'function') var executeShowActionButton = function() { return { success: false, error: 'show_action_button unavailable in SW context' }; };
if (typeof executeGitHubSetup !== 'function') var executeGitHubSetup = async function() { return { success: false, error: 'github_setup unavailable in SW context' }; };
if (typeof executeGetSkill !== 'function') var executeGetSkill = async function() { return { success: false, error: 'get_skill unavailable in SW context' }; };
if (typeof executeManageSkill !== 'function') var executeManageSkill = async function() { return { success: false, error: 'manage_skill unavailable in SW context' }; };

// Smart-documents page-only helpers — referenced from the page-side
// editor/import/export paths in tools/110-smart-documents.js. The SW
// never reaches these (they're triggered by panel button clicks).
if (typeof escDisplay !== 'function') var escDisplay = function(s) { return String(s == null ? '' : s); };
// displayFileBody (tools/090, page-only): sdocPreviewFile calls it only for chat file cards.
if (typeof displayFileBody !== 'function') var displayFileBody = async function() { return ''; };
if (typeof showNotification !== 'function') var showNotification = function() {};
if (typeof showConfirmModal !== 'function') var showConfirmModal = async function() { return false; };
if (typeof showModal !== 'function') var showModal = async function() { return 'cancel'; };
if (typeof hideAllPanels !== 'function') var hideAllPanels = function() {};
if (typeof showChatView !== 'function') var showChatView = function() {};
if (typeof newChat !== 'function') var newChat = function() {};
if (typeof pushHistoryState !== 'function') var pushHistoryState = function() {};
if (typeof updateAllButtonStates !== 'function') var updateAllButtonStates = function() {};
if (typeof renderSkillsList !== 'function') var renderSkillsList = function() {};
// renderVersionSidebar: page-side sidebar refresh (DOM-only). Referenced from
// the page-only branches of tools/110-smart-documents.js (sdocSaveEdit,
// sdocSubmitPrompt, sdocDeleteFromPage, sdocCreateFromPage, importDocuments).
// In the SW, the documentChanged event handler in
// app/036-agent-event-handlers-page.js is the real entry point — this stub
// only satisfies the scanner for code paths the SW never executes.
if (typeof renderVersionSidebar !== 'function') var renderVersionSidebar = function() {};

// Page-side version-XML fetch helpers used by smart-documents revert path
// (DOM-only — fetches via window.sessionToken). Stubbed; the SW does not
// run revert/redo workflows directly.
if (typeof getVersionXml !== 'function') var getVersionXml = async function() { return null; };
if (typeof uploadXml !== 'function') var uploadXml = async function() { return { success: false, error: 'uploadXml unavailable in SW context' }; };

// Skill frontmatter parser lives in ui/010-skills-ui.js (page tier). The
// SW's skill-engine path calls it during importEmbeddedSkills backfill;
// the page tier provides the real impl. SW gets a minimal YAML-ish parser
// so embedded skills still backfill correctly when only the SW runs.
if (typeof _parseFrontmatter !== 'function') {
    var _parseFrontmatter = function(fm) {
        var out = {};
        if (!fm || typeof fm !== 'string') return out;
        fm.split('\n').forEach(function(line) {
            var idx = line.indexOf(':');
            if (idx < 0) return;
            var k = line.substring(0, idx).trim();
            var v = line.substring(idx + 1).trim();
            if (k) out[k] = v;
        });
        return out;
    };
}

// `isNearBottom` reads window.scrollY — DOM-only. In offscreen there is
// no scrollable chat container, so always report "false" (don't follow).
if (typeof isNearBottom !== 'function') var isNearBottom = function() { return false; };

// `getWidgetsForChat` returns the per-chat widget registry which only
// lives in the page bundle (widget DOM elements). In offscreen we have
// no widgets — return an empty array so the agent loop's widget-msgIndex
// fixup is a no-op (the panel handles widget bookkeeping on its side
// when the tool result arrives via port).
if (typeof getWidgetsForChat !== 'function') var getWidgetsForChat = function() { return []; };

// Tool display label — page bundle has the full mapping. In offscreen
// we don't need pretty labels (events carry both name + displayName,
// the panel adds the display label via its own getToolDisplayName).
// Use the raw tool name as the fallback display.
if (typeof getToolDisplayName !== 'function') var getToolDisplayName = function(name) { return name; };

// Chat pause flag. The togglePause UI lives on the panel side; pause
// state is propagated to offscreen via SW message and recorded in
// pausedChatIds. Loop code calls isChatPaused() to gate progress.
if (typeof isChatPaused !== 'function') {
    var isChatPaused = function(chatId) { return !!pausedChatIds[chatId]; };
}

// Hooks engine. The page bundle's core/040-hooks-history.js is
// excluded from the worker bundle because it's DOM-heavy (popstate
// listener, document.title, settings panel handles, ...). We provide
// a stripped-down auto-title hook here so background runs still get
// a meaningful title without a panel ever opening.
//
// `hooksEnabled` defaults match the page-side defaults in
// core/040-hooks-history.js. The actual user-saved value is hydrated
// from IDB by `loadHooksSettings` (called from entry.js during boot)
// so the SW respects the user's auto-title / showHookMessages toggles.
var hooksEnabled = (typeof hooksEnabled === 'object' && hooksEnabled) || {
    autoTitle: true,
    autoTldr: true,
    autoLinks: false,
    autoCaveat: true,
    autoFollowups: true,
    autoProgress: true,
    showHookMessages: false
};
var _silentHookRunningByChat = (typeof _silentHookRunningByChat !== 'undefined') ? _silentHookRunningByChat : {};

// Hydrate hooksEnabled from IDB. Matches the page-side `loadHooksSettings`
// in core/040-hooks-history.js. Without this the SW always sees the defaults
// and the user's disabled-autoTitle preference is ignored — `set_chat_title`
// stays in the enabled-tool list and `executeAfterResponseHooks` keeps firing.
async function loadHooksSettings() {
    if (typeof getSetting !== 'function') return;
    var saved = await getSetting('hooksEnabled', null);
    if (saved !== null) {
        hooksEnabled = saved;
        // Migration: autoTldr was added after users may have saved settings.
        if (hooksEnabled.autoTldr === undefined) hooksEnabled.autoTldr = true;
        // Migration: autoLinks now defaults OFF — users without the key get the
        // new default (an explicit saved `true` is preserved; only undefined→false).
        if (hooksEnabled.autoLinks === undefined) hooksEnabled.autoLinks = false;
        // Migration: autoCaveat was added later — default ON for existing users.
        if (hooksEnabled.autoCaveat === undefined) hooksEnabled.autoCaveat = true;
        // Migration: autoFollowups was added later — default ON for existing users.
        if (hooksEnabled.autoFollowups === undefined) hooksEnabled.autoFollowups = true;
        // Migration: autoProgress was added later — default ON for existing users.
        if (hooksEnabled.autoProgress === undefined) hooksEnabled.autoProgress = true;
    }
}

// Hydrate tool / instance permissions from IDB. Matches the page-side
// `loadToolPermissions` in ui/070-dashboard-ui.js. Without this the SW's
// `getToolPermission` reads the empty defaults declared in core/030-config.js
// and returns 'ask' for every tool the user previously approved with "Always
// allow" — so the approval prompt keeps firing. Session approvals (which the
// page records into `sessionPermissions`) are mirrored separately via the
// 'permissions-update' port message; this loader only covers the persisted
// IDB state.
// F6 boot-race guard: set (per slot) by the 'permissions-update' handler in
// worker/130-port-bridge.js when a panel edit is applied. If that dispatch
// lands while the boot-time IDB reads below are still in flight, the earlier
// read must NOT clobber the fresher edit when it finally resolves.
// Slots: toolPermissions / instancePermissions / sessionPermissions (full-map
// replace, already persisted by the handler — the stale read is SKIPPED),
// toolPermissionsDelta / instancePermissionsDelta (a delta landed on an
// UNHYDRATED slot and was kept in memory only — the read is MERGED under it,
// then persisted; see below) and sessionPermissionsAdditive /
// sessionPermissionsDelta (chat grants — the read is MERGED under them;
// worker/025).
// B2c-1: panel 'permissions-update' messages are queued behind this load
// (self._swPermsLoadP, worker/190-entry.js → _swQueuePermissionsUpdate in
// worker/130-port-bridge.js), so a delta normally merges onto the HYDRATED
// map. The loader publishes per-slot hydration in self._swPermsLoaded
// ({toolPermissions, instancePermissions}: true only once that slot's read
// SUCCEEDED). Degraded path — the load outlives the 20s safe() deadline, or
// a getSetting read rejects: the queue then applies a delta-only edit to an
// UNHYDRATED slot in memory only (no setSetting, no rebroadcast of the partial
// map) and raises _swPermsDirty.<slot>Delta (+ <slot>Deleted for explicit
// deletions). When that slot's read finally lands (the late loader read, or
// the re-read _swPermsHydrateSlot kicks off after a failure) the stored map is
// merged UNDER memory (memory wins, deletions honoured), then persisted and
// rebroadcast — mirroring sessionPermissionsDelta (worker/025). A full-map
// edit raises the plain <slot> flag: memory is authoritative, the late read
// is SKIPPED, and the edit is persisted immediately as before.
var _swPermsDirty = {};
var _swPermsSlotReads = {};   // slot → in-flight getSetting read (dedupe)
function _swPermsLoadState() {
    var root = (typeof self !== 'undefined' && self) ? self : null;
    if (!root) return {};
    if (!root._swPermsLoaded || typeof root._swPermsLoaded !== 'object') {
        root._swPermsLoaded = { toolPermissions: false, instancePermissions: false };
    }
    return root._swPermsLoaded;
}
function _swPermsHydrateApply(slot, saved) {
    var hasSaved = !!(saved && typeof saved === 'object');
    if (_swPermsDirty[slot]) return;   // full-map replace landed first → stored map is stale
    if (!_swPermsDirty[slot + 'Delta']) {
        if (hasSaved) {
            if (slot === 'toolPermissions') toolPermissions = saved;
            else instancePermissions = saved;
        }
        return;
    }
    // A delta landed on this slot while it was unhydrated (in memory only,
    // never persisted): merge the stored map UNDER it.
    var mem = (slot === 'toolPermissions') ? toolPermissions : instancePermissions;
    if (!mem || typeof mem !== 'object') mem = {};
    var deleted = (_swPermsDirty[slot + 'Deleted'] && typeof _swPermsDirty[slot + 'Deleted'] === 'object') ? _swPermsDirty[slot + 'Deleted'] : {};
    if (hasSaved) {
        Object.keys(saved).forEach(function(k) {
            if (deleted[k]) return;
            if (!Object.prototype.hasOwnProperty.call(mem, k)) mem[k] = saved[k];
        });
    }
    if (slot === 'toolPermissions') toolPermissions = mem; else instancePermissions = mem;
    delete _swPermsDirty[slot + 'Delta'];
    delete _swPermsDirty[slot + 'Deleted'];
    if (typeof setSetting === 'function') {
        try { Promise.resolve(setSetting(slot, mem)).catch(function(e) { console.warn('[sw-runtime] ' + slot + ' merge persist failed', e); }); } catch (e) { console.warn('[sw-runtime] ' + slot + ' merge persist threw', e); }
    }
    if (typeof _swPanelPorts !== 'undefined' && _swPanelPorts && typeof _swPanelPorts.forEach === 'function') {
        var _pc = { type: 'permissions-changed' };
        _pc[slot] = mem;
        _swPanelPorts.forEach(function(p) { try { p.postMessage(_pc); } catch (e) { /* dead port */ } });
    }
}
// Read one slot from IDB and hydrate it. Deduped per slot; resolves true on
// success, false on a rejected read (the slot stays unhydrated so a later
// delta can retry). Never rejects.
function _swPermsHydrateSlot(slot) {
    var st = _swPermsLoadState();
    if (st[slot] === true) return Promise.resolve(true);
    if (typeof getSetting !== 'function') { st[slot] = true; return Promise.resolve(true); }
    if (_swPermsSlotReads[slot]) return _swPermsSlotReads[slot];
    var readP;
    try { readP = Promise.resolve(getSetting(slot, null)); } catch (e) { readP = Promise.reject(e); }
    var p = readP.then(function(saved) {
        _swPermsSlotReads[slot] = null;
        _swPermsHydrateApply(slot, saved);
        st[slot] = true;
        return true;
    }, function(e) {
        _swPermsSlotReads[slot] = null;
        console.warn('[sw-runtime] ' + slot + ' load failed — slot stays unhydrated (deltas kept in memory)', e);
        return false;
    });
    _swPermsSlotReads[slot] = p;
    return p;
}
async function loadToolPermissionsInWorker() {
    var st = _swPermsLoadState();
    await _swPermsHydrateSlot('toolPermissions');
    await _swPermsHydrateSlot('instancePermissions');
    return st;
}

// The final-answer target search for the TL;DR / Links hook gating lives in
// findHookAnswerTarget (tools/020-tool-execution.js, part of
// WORKER_SHARED_FILES) — shared with the page bundle and the
// executeSetTldr / executeSetLinks implementations, so gating and attachment
// always agree on the same target message.

// #9: `anchorUserIdx` = the finished run's own lastUserMsgIndex (030-agent-loop.js)
// so the answer-target search is pinned to THAT turn even when a new user row
// landed after the answer. Hook runs pass a hook-row index, which
// findHookAnswerSpan rejects and falls back to the backward scan.
// #16 TLDR gating: a turn "needs" a TL;DR when it used tools (any assistant
// tool_calls inside the hook answer span, answer-card/meta calls excluded) OR
// the answer itself is long (>= HOOK_TLDR_MIN_CHARS). Short no-tool chat
// replies return false and skip the hook. Fail-OPEN (true) when the span
// cannot be computed so the hook behaves exactly as before.
var HOOK_TLDR_MIN_CHARS = 600;
var _hkTldrSkipTools = { set_chat_title: true, set_tldr: true, set_links: true, set_caveat: true, set_followups: true, update_action_state: true };
function _hkTurnNeedsTldr(chat, anchorUserIdx, target) {
    var span = (typeof findHookAnswerSpan === 'function') ? findHookAnswerSpan(chat, anchorUserIdx) : null;
    if (!span || !target) return true;
    var c = target.content;
    var len = (typeof c === 'string') ? c.length : (c ? String(JSON.stringify(c) || '').length : 0);
    if (len >= HOOK_TLDR_MIN_CHARS) return true;
    for (var i = span.lastUserIdx + 1; i <= span.endIdx; i++) {
        var m = chat.messages[i];
        if (!m || m.role !== 'assistant' || !m.tool_calls || !m.tool_calls.length) continue;
        for (var j = 0; j < m.tool_calls.length; j++) {
            var tn = m.tool_calls[j] && m.tool_calls[j].function && m.tool_calls[j].function.name;
            if (tn && !_hkTldrSkipTools[tn]) return true;
        }
    }
    return false;
}

// Continue-in-new-chat (#1374/#1377): the handoff summary turn (user row
// `isSummaryRequest`, ui/170-chat-management.js summarizeAndStartNewChat) is
// the old chat's last turn — the page links it and stamps continuedAt. Running
// TL;DR / title / links / progress hooks on it is pointless AND re-runs the
// old chat after the handoff, bumping lastResponseAt past the continued-handoff
// window so the old chat shows unread. Same turn resolution as
// findHookAnswerSpan: a valid non-hook user-row anchor, else the last non-hook
// user row (a hook run's own anchor is a hook row → falls back here too).
function _hkIsSummaryTurn(chat, anchorUserIdx) {
    var ms = chat && chat.messages;
    if (!ms) return false;
    var row = null;
    if (typeof anchorUserIdx === 'number' && anchorUserIdx >= 0 && anchorUserIdx < ms.length) {
        var a = ms[anchorUserIdx];
        if (a && a.role === 'user' && !a.isHookMessage) row = a;
    }
    if (!row) {
        for (var i = ms.length - 1; i >= 0; i--) {
            if (ms[i] && ms[i].role === 'user' && !ms[i].isHookMessage) { row = ms[i]; break; }
        }
    }
    return !!(row && row.isSummaryRequest);
}

// Per-chat cap: 2 answers in a row whose private hook (including its bounded
// recovery) failed to deliver a card stop further asks for it; success resets.
var _HK_TRY_FIELDS = { set_chat_title: '_titleHookTries', set_tldr: '_tldrHookTries', set_links: '_linksHookTries' };
function _hkCapped(chat, name) { return (chat[_HK_TRY_FIELDS[name]] || 0) >= 2; }
function _hkCountFailure(id, chat, name) {
    var field = _HK_TRY_FIELDS[name];
    chat[field] = (chat[field] || 0) + 1;
    if (name !== 'set_chat_title' || chat[field] < 2 || !chat.titleProvisional || !chat.title) return;
    // Keep the provisional snippet as the final title, through the title lane
    // so the clear persists and reaches every panel.
    if (typeof _swHandleChatMetaUpdate === 'function') {
        _swHandleChatMetaUpdate(id, { title: chat.title, titleUpdatedAt: Math.max(Date.now(), (chat.titleUpdatedAt || 0) + 1) });
    } else {
        delete chat.titleProvisional;
        if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
    }
}

// The private hook adds no rows, so its terminal progress update is stored on
// the answer row (like tldr/links): row order decides which update is latest,
// and deleting or retrying the answer drops it.
function _hkSaveProgressUpdate(id, chat, anchor, args) {
    var update = {
        state: args.state, icon: args.icon,
        label: typeof args.label === 'string' ? args.label.substring(0, 60) : undefined,
        tasks: Array.isArray(args.tasks) ? args.tasks : undefined,
        output: typeof args.output === 'string' ? args.output.substring(0, 4000) : undefined,
        status_message: args.status_message
    };
    var attached = attachAnswerCard(chat, 'progressUpdate', update, anchor);
    if (!attached.success) return;
    delete chat.progressStateOverride; // same as executeUpdateActionState
    if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
    if (typeof AgentEvents !== 'undefined' && AgentEvents.emit) {
        AgentEvents.emit('actionStateChanged', { chatId: id, actionId: null, status: update.state,
            progressUpdate: update, answerIndex: chat.messages.indexOf(attached.target), anchor: anchor });
    }
}

var _privateHookStats = { attempts:0, empty:0, retries:0, applied:0, failures:0, incomplete:0,
    settled:0, reasons:{}, lastOutcomes:[],
    // Object.assign in sw_state samples age on read, without a timer.
    get active() { return _privateHookPending.size; },
    get activeAttempts() {
        return Array.from(_privateHookPending.values()).slice(0, 12).map(function(p) {
            return {seq:p.seq, retry:p.retry, ageMs:Math.max(0, Date.now() - p.start)};
        });
    }
};
var _privateHookPending = new Map();
var _privateHookAnswers = new WeakSet();
var _privateHookRetryUsed = new WeakSet();
function executeAfterResponseHooks(chatId, anchorUserIdx) {
    var chat = chats[chatId];
    if (!chat || !chat.messages || chat.messages.length < 2) return;
    if (_hkIsSummaryTurn(chat, anchorUserIdx)) return;
    var _hkAnchor = (typeof anchorUserIdx === 'number') ? anchorUserIdx : undefined;
    // C4: a WAKE run (anchor row = an injected-only user row — a sub-agent
    // report / lifecycle / message notice) keeps lastUserMsgIndex as its
    // per-run anchor (findHookAnswerSpan / relocateAnswerCard rely on it),
    // but the TL;DR / progress wording covers everything since the user's
    // last message. Normal runs keep the exact original wording.
    var _hkAnchorRow = (typeof _hkAnchor === 'number') ? chat.messages[_hkAnchor] : null;
    var _hkWakeRun = !!(_hkAnchorRow && _hkAnchorRow.role === 'user' && _hkAnchorRow.injected && _hkAnchorRow.hasUserText !== true);

    // Auto-title hook. Provisional titles (first-message snippet set by the
    // page's updateChatTitle) still need upgrading to a model-generated title.
    var answer = findHookAnswerTarget(chat, _hkAnchor);
    if (!answer || _privateHookAnswers.has(answer)) return;
    // The per-chat failure caps (_hkCountFailure) stop asking after 2 answers.
    var needsTitle = hooksEnabled.autoTitle && !_hkCapped(chat, 'set_chat_title') && (!chat.title || chat.title === 'New Chat' || chat.titleProvisional);
    var needsTldr = false;
    if (hooksEnabled.autoTldr && !chat.isBackground) {
        var tldrTarget = findHookAnswerTarget(chat, _hkAnchor);
        // #16: plain chat answers (no tool calls this turn AND a short answer)
        // do not need a TL;DR — the extra hook LLM run was pure cost on
        // conversational turns. Tool-using turns and long answers keep it.
        if (tldrTarget && !tldrTarget.tldr && !_hkTurnNeedsTldr(chat, _hkAnchor, tldrTarget)) tldrTarget = null;
        if (tldrTarget && !tldrTarget.tldr && relocateAnswerCard(chat, 'tldr', _hkAnchor)) {
            // A spontaneous mid-run set_tldr attached the card to an earlier
            // message of this turn — relocateAnswerCard moved it onto the
            // final answer. The hook is satisfied; no extra LLM run. Re-emit
            // so the page mirror re-attaches to the same (new) target.
            if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
            if (typeof AgentEvents !== 'undefined' && AgentEvents.emit) {
                AgentEvents.emit('tldrChanged', { chatId: chatId, tldr: tldrTarget.tldr });
            }
        } else if (tldrTarget && !tldrTarget.tldr && !tldrTarget._tldrAsked && !_hkCapped(chat, 'set_tldr')) {
            needsTldr = true;
        }
    }

    // AUTOLINK-PR: deterministic delivery of pull-request links — queued by
    // sub-agent reports (reportToParent, core/097-sub-agent-registry.js) or
    // extracted from this turn's own update_action_state(pr_opened) card —
    // onto the answer links card. No LLM run involved, so it deliberately
    // runs OUTSIDE the autoLinks/isBackground gating below (background
    // action chats get the link too; their transcript is user-visible via
    // History). Runs BEFORE the links-hook gating so a delivered PR link
    // also satisfies the hook (no extra LLM run to ask for links).
    if (typeof mergeChatAutoLinks === 'function' && mergeChatAutoLinks(chat)) {
        if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
        var _alTarget = findHookAnswerTarget(chat, _hkAnchor);
        if (_alTarget && _alTarget.links && typeof AgentEvents !== 'undefined' && AgentEvents.emit) {
            AgentEvents.emit('linksChanged', { chatId: chatId, links: _alTarget.links });
        }
    }

    var needsLinks = false;
    if (hooksEnabled.autoLinks && !chat.isBackground) {
        var linksTarget = findHookAnswerTarget(chat, _hkAnchor);
        if (linksTarget && !linksTarget.links && relocateAnswerCard(chat, 'links', _hkAnchor)) {
            // Spontaneous mid-run set_links — same relocation as the TLDR
            // branch above; hook satisfied without an extra LLM run.
            if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
            if (typeof AgentEvents !== 'undefined' && AgentEvents.emit) {
                AgentEvents.emit('linksChanged', { chatId: chatId, links: linksTarget.links });
            }
        } else if (linksTarget && !linksTarget.links && !linksTarget._linksAsked && !_hkCapped(chat, 'set_links')) {
            needsLinks = true;
        }
    }

    // Caveat hook (OPTIONAL, piggyback-only): let the model flag a single
    // must-read warning on the final answer (off-plan deviation, unverified
    // assumption, incomplete work, or a trailing question/requested action the
    // user might overlook). Unlike tldr/links it NEVER triggers its own extra
    // LLM run — the caveat task is appended to the combined instruction ONLY
    // when at least one other hook (title/tldr/links) is already firing (see the
    // `caveatEligible && tasks.length > 0` gate below), so a normal answer with
    // nothing to flag costs zero extra round-trips. Skipped on background chats
    // (the card is never rendered there).
    var caveatEligible = false;
    var caveatTarget = null;
    if (hooksEnabled.autoCaveat && !chat.isBackground) {
        caveatTarget = findHookAnswerTarget(chat, _hkAnchor);
        if (caveatTarget && !caveatTarget.caveat && relocateAnswerCard(chat, 'caveat', _hkAnchor)) {
            // Spontaneous mid-run set_caveat — relocate onto the final answer,
            // same as the tldr/links branches; hook satisfied, no extra LLM run.
            if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
            if (typeof AgentEvents !== 'undefined' && AgentEvents.emit) {
                AgentEvents.emit('caveatChanged', { chatId: chatId, caveat: caveatTarget.caveat });
            }
        } else if (caveatTarget && !caveatTarget.caveat && !caveatTarget._caveatAsked) {
            caveatEligible = true;
        }
    }

    // Follow-up buttons (OPTIONAL, piggyback-only like the caveat): never forces
    // a run and is never retried when the model skips it.
    var followupsEligible = false;
    if (hooksEnabled.autoFollowups && !chat.isBackground) {
        var followupsTarget = findHookAnswerTarget(chat, _hkAnchor);
        if (followupsTarget && !followupsTarget.followups && relocateAnswerCard(chat, 'followups', _hkAnchor)) {
            if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
            if (typeof AgentEvents !== 'undefined' && AgentEvents.emit) {
                AgentEvents.emit('followupsChanged', { chatId: chatId, followups: followupsTarget.followups });
            }
        } else if (followupsTarget && !followupsTarget.followups) {
            followupsEligible = true;
        }
    }

    // Chat-progress hook (OPTIONAL): ask the model to finalize the progress
    // card by calling the EXISTING update_action_state tool with a terminal
    // display state (finished / pr_opened / finished_with_caveat / error).
    // Unlike the caveat hook above it CAN fire standalone: a non-terminal
    // progress card is user-visible dangling state worth one hook run even
    // when title/tldr/links need nothing. When other hooks fire too, the
    // finalize request shares their single combined run as before.
    // Skipped on background chats (their action buttons already carry terminal
    // state) and when the latest card already shows a terminal display state.
    // NOTE: getChatProgressStateFor (tools/120-actions.js) is NOT in the SW
    // bundle, so the latest state + tool-usage check is a cheap inline backward
    // walk over chat.messages (the SW owns the authoritative copy).
    var progressEligible = false;
    var progressTarget = null;
    if (hooksEnabled.autoProgress && !chat.isBackground) {
        progressTarget = findHookAnswerTarget(chat, _hkAnchor);
        if (progressTarget && !progressTarget._progressAsked) {
            var _progLatestState = null;   // state of the LATEST update_action_state call
            var _progHasCard = false;      // chat has ANY update_action_state call
            var _progTurnUsedTools = false;// the last turn (after the last real user msg) used tools
            var _progSeenBoundary = false;
            // H19a: tool_call_ids whose result row reports {success:false} —
            // e.g. update_action_state{state:'done'} rejected while sub-agents
            // run. Result rows FOLLOW their assistant message, so the backward
            // walk records them before reaching the call. A rejected call did
            // not change the card and must not count as its latest state (it
            // used to suppress the finalize nudge). Mirrors
            // progressToolResultFailed (tools/120-actions.js, page-only):
            // non-JSON / non-object content counts as executed.
            var _progFailedIds = {};
            for (var _pi = chat.messages.length - 1; _pi >= 0; _pi--) {
                var _pm = chat.messages[_pi];
                if (!_pm) continue;
                if (_pm.role === 'tool' && _pm.tool_call_id && typeof _pm.content === 'string') {
                    var _prc = _pm.content.trim();
                    if (_prc.charAt(0) === '{') {
                        try { var _pro = JSON.parse(_prc); if (_pro && typeof _pro === 'object' && _pro.success === false) _progFailedIds[_pm.tool_call_id] = true; } catch (e) {}
                    }
                }
                // C3: the boundary is the last REAL user row (_isRealUserRow,
                // app/020-api-messages.js) — injected-only notice rows (wake
                // runs) continue the user's turn.
                if (!_progSeenBoundary && !_pm.isHookMessage && ((typeof _isRealUserRow === 'function') ? _isRealUserRow(_pm)
                    : (_pm.role === 'user' && (!_pm.injected || _pm.hasUserText === true)))) _progSeenBoundary = true;
                // A private hook's update lives on its answer row, after that
                // row's own tool_calls (collectAllActionUpdates order).
                if (!_progHasCard && _pm.progressUpdate) {
                    _progHasCard = true;
                    _progLatestState = _pm.progressUpdate.state || null;
                }
                if (_pm.role === 'assistant' && Array.isArray(_pm.tool_calls) && _pm.tool_calls.length) {
                    if (!_progSeenBoundary) _progTurnUsedTools = true;
                    if (!_progHasCard) {
                        for (var _pj = _pm.tool_calls.length - 1; _pj >= 0; _pj--) {
                            var _ptc = _pm.tool_calls[_pj];
                            if (_ptc && _ptc.function && _ptc.function.name === 'update_action_state') {
                                if (_ptc.id && _progFailedIds[_ptc.id]) continue; // rejected — look further back
                                _progHasCard = true;
                                try { _progLatestState = (JSON.parse(_ptc.function.arguments || '{}') || {}).state || null; } catch (e) {}
                                break;
                            }
                        }
                    }
                }
                if (_progSeenBoundary && _progHasCard) break;
            }
            var _progAlreadyFinal = _progLatestState &&
                // pr_merged is an INTERNAL display state (set by workspace merge-
                // detection, never via the tool) — included defensively so the
                // finalize hook never re-fires on an already-merged card. 'done'
                // and 'error' are terminal too: without them a card that ended
                // in done/error stays "eligible" and the hook re-appends the
                // finalize request on every subsequent answer (churn).
                ['finished', 'pr_opened', 'finished_with_caveat', 'pr_merged', 'done', 'error'].indexOf(_progLatestState) >= 0;
            // Eligible when there's a progress card in any non-final state, or
            // no card at all but the run actually used tools (a pure
            // conversational answer has nothing to finalize).
            if (!_progAlreadyFinal && (_progHasCard || _progTurnUsedTools)) {
                progressEligible = true;
            }
        }
    }

    // Progress may fire STANDALONE: compute the will-push decision up front so
    // the early-return guard, the caveat piggyback gate and the actual push
    // below all agree. Mirrors the push-time conditions minus tasks.length.
    var progressWillPush = progressEligible;

    // Caveat and follow-ups are piggyback-only: they must NEVER force a run, so each is
    // deliberately excluded from this early-return guard. Progress CAN force a
    // run standalone (progressWillPush) — but it is still delivered inside the
    // same single combined hook message as any other pending hook tasks, never
    // as a second follow-up run.
    if (!needsTitle && !needsTldr && !needsLinks && !progressWillPush) return;

    // Build ONE combined instruction so title + TL;DR + links share a single
    // extra LLM run when more than one is needed.
    var tasks = [];
    if (needsTitle) tasks.push('set a concise chat title (max 50 chars) using the set_chat_title tool');
    if (needsTldr) tasks.push('provide a TL;DR of ' + (_hkWakeRun ? 'everything since the user\'s last message' : 'your answer') + ' using the set_tldr tool (1-2 short sentences, max 280 chars)');
    if (needsLinks) tasks.push('provide any relevant links using the set_links tool — call it as set_links({links: [{title, url}, ...]}) for anything the user may want to look into (PRs, diffs, ServiceNow records, docs); pass an empty links array if there is nothing worth linking');
    var caveatPushed = false;
    var caveatTaskNum = 0;
    // tasks.length > 0 covers title/tldr/links; progressWillPush lets the
    // caveat ride along on a standalone progress-finalize run too (the run is
    // already happening — the caveat still never forces one itself).
    if (caveatEligible && (tasks.length > 0 || progressWillPush)) {
        tasks.push('optionally call the set_caveat tool — set_caveat({caveat: "..."}) with a short warning (1-2 sentences) — only if your answer contains something the user must not miss — you deviated from the plan or instructions, made an assumption that needs double-checking, left the work partially incomplete, or ended with a question or requested action the user might overlook; don\'t flag routine always-visible follow-ups — e.g. "extension needs to be reloaded" or "PR not merged yet" — those are already shown to the user; only flag things the user would otherwise miss; if there is nothing like that, don\'t call set_caveat');
        caveatPushed = true;
        caveatTaskNum = tasks.length;
    }
    // The guard above already proved a run is happening for another task.
    var followupsTaskNum = 0;
    if (followupsEligible) {
        tasks.push('suggest 1 to 4 follow-up prompts using the set_followups tool — set_followups({followups: ["...", ...]}) — each a useful next step specific to your answer, written in the user\'s voice as their next message to you, short enough for a button (ideally under 60 characters, max 80); if no useful next step exists, don\'t call set_followups');
        followupsTaskNum = tasks.length;
    }
    var progressPushed = false;
    var progressTaskNum = 0;
    if (progressWillPush) {
        tasks.push('finalize the chat progress card by calling the update_action_state tool with the appropriate terminal state — `pr_opened` if a PR was opened/pushed during this task, `finished_with_caveat` if you are also flagging a caveat with set_caveat, `error` if the task failed, otherwise `finished` — passing the full tasks array (all marked done) and a short markdown `output` summary' + (_hkWakeRun ? ' of everything since the user\'s last message' : '') + '; skip this call entirely if no substantive work was done (pure conversational answer)');
        progressPushed = true;
        progressTaskNum = tasks.length;
    }
    var instruction;
    if (tasks.length === 1) {
        instruction = 'Now ' + tasks[0] + '. Don\'t say anything else.';
    } else {
        var numbered = tasks.map(function(t, i) { return (i + 1) + ') ' + t; }).join('; ');
        instruction = 'Now do the following, calling all the tools in this single response (parallel tool calls), and say nothing else: ' + numbered + '.';
        if (caveatPushed) {
            // The caveat item is OPTIONAL — the model must skip it when there is
            // nothing to flag, so soften the "calling all the tools" wording.
            // caveatTaskNum (captured at push time) — NOT tasks.length — because
            // the progress task may have been pushed after it.
            instruction += ' (Item ' + caveatTaskNum + ' — set_caveat — is optional: call it only if your answer has a genuine must-read warning; if not, skip it and just call the other tool(s).)';
        }
        if (followupsTaskNum) {
            instruction += ' (Item ' + followupsTaskNum + ' — set_followups — is optional too: skip it only if no useful next step exists.)';
        }
        if (progressPushed) {
            instruction += ' (Item ' + progressTaskNum + ' — update_action_state — is also conditional: skip it only when no substantive work was done this turn.)';
        }
    }

    _privateHookAnswers.add(answer);
    return _runPrivateAnswerHook(chatId, chat, answer, _hkAnchor, instruction, {
        set_chat_title: needsTitle, set_tldr: needsTldr, set_links: needsLinks,
        set_caveat: caveatPushed, set_followups: !!followupsTaskNum, update_action_state: progressPushed
    }).catch(function(err) { _privateHookStats.failures++; console.warn('[hooks] private request failed', err instanceof ReferenceError ? 'missing dependency' : 'request or dispatch'); });
}

// No runAgent, history swap, progress ownership or foreground abort slot.
// The prompt requests one parallel batch. Discard prose and never feed results
// back into a conversation. Restrict execution, not the cached tool schema.
// Hold the exact object through hydration, dispatch and retries, not its id.
// Overlapping answers may settle in either order; never pin a replacement.
var _privateHookPins = new WeakMap();
async function _runPrivateAnswerHook(id, chat, answer, anchor, instruction, requested) {
    _privateHookPins.set(chat, (_privateHookPins.get(chat) || 0) + 1);
    try {
        return await _dispatchPrivateAnswerHook(id, chat, answer, anchor, instruction, requested);
    } finally {
        var remaining = _privateHookPins.get(chat) - 1;
        if (remaining) _privateHookPins.set(chat, remaining);
        else _privateHookPins.delete(chat);
    }
}

async function _dispatchPrivateAnswerHook(id, chat, answer, anchor, instruction, requested) {
    var rows = chat.messages, size = rows.length, index = rows.indexOf(answer);
    if (typeof anchor !== 'number' || rows[anchor]?.role !== 'user' || rows[anchor].isHookMessage) {
        for (anchor = index - 1; anchor >= 0; anchor--) {
            if (rows[anchor].role === 'user' && !rows[anchor].isHookMessage) break;
        }
    }
    var user = rows[anchor], text = answer.content, title = chat.title, stamp = chat.titleUpdatedAt;
    var userContent = user && user.content;
    function staleReason() {
        if (chats[id] !== chat) return 'chatChanged';
        if (chat._deleted) return 'deleted';
        if (!Array.isArray(chat.messages)) return 'noRows';
        if (chat.messages[index] !== answer) return 'answerChanged';
        if (answer.content !== text) return 'contentChanged';
        if (chat.messages[anchor] !== user || (user && user.content !== userContent)) return 'userChanged';
        if (findHookAnswerTarget(chat, anchor) !== answer) return 'targetChanged';
    }
    function valid() { return !staleReason(); }
    function sameTurnTail() {
        return chat.messages.length >= size && chat.messages.slice(index + 1).every(function(row) {
            return row.role === 'assistant' && row.isSummary === true && row.content === '' && !row.tool_calls;
        });
    }
    if (chat._payloadsEvicted) await ensureChatPayloads(id);
    if (!valid() || chat.messages.length !== size) return console.warn('[hooks] snapshot: stale rows');
    var span = findHookAnswerSpan(chat, anchor);
    if (!span || span.target !== answer || span.lastUserIdx !== anchor) return console.warn('[hooks] snapshot: stale span');
    // Bound the snapshot before a later checkpoint can replace this turn.
    var history = chat.messages.slice(0, span.endIdx + 1).map(function(row) { return Object.assign({}, row); });
    async function attempt(instruction, retryName) {
        var input = checkpointMessages(history).concat({role:'user', content:instruction, isHookMessage:true});
        var reply, noop = function() {};
        var enabled = new Set(getEnabledTools(id).map(function(tool) { return tool.function.name; }));
        var stats = _privateHookStats, seq = ++stats.attempts, start = Date.now();
        var reason, applied = 0;
        _privateHookPending.set(seq, {seq:seq, start:start, retry:!!retryName});
        try {
            try {
                await callLLMStreaming(input, noop, noop, noop, function(final) { reply = final; }, noop, id,
                    {startTime: Date.now(), privateHook: true, retryNames: retryName ? [retryName] : undefined});
            } catch (err) {
                // Retain ownership; only pre-completion transient errors may fall through.
                var transient = /offline|network|failed to fetch|timeout|timed out|temporar|\b(408|429|5\d\d)\b/i.test(String(err));
                reason = err?.name === 'AbortError' ? 'aborted' : 'streamError';
                if (!transient || err?.name === 'AbortError' || reply) throw err;
                reason = 'transient';
                _privateHookStats.failures++;
            }
            var options = {chatId:id, privateAnswer:answer, anchorUserIdx:anchor};
            var rawCalls = reply?.tool_calls, calls = rawCalls || [];
            if (reply?.aborted) { reason = 'aborted'; return; }
            if (!Array.isArray(calls) || (reply?.malformedToolCalls && !calls.length)) { reason = 'malformed'; return true; }
            // Preserve empty counting and retry eligibility for falsy wire values.
            if (rawCalls != null && !rawCalls) reason = 'malformed';
            if (!reason) reason = !reply ? 'noReply' : !calls.length ? 'empty' : 'ignored';
            if (!calls.length) _privateHookStats.empty++;
            for (var i = 0; i < calls.length; i++) {
                var fn = calls[i] && calls[i].function;
                if (!fn || (retryName && fn.name !== retryName) || !enabled.has(fn.name) || !requested[fn.name]) continue;
                var stale = staleReason();
                if (stale) { reason = stale; return console.warn('[hooks] dispatch: stale target'); }
                reason = 'invalidArgs';
                var args;
                try { args = JSON.parse(fn.arguments); } catch (_) { continue; }
                if (!args || typeof args !== 'object') continue;
                reason = 'notApplied';
                var result = null;
                switch (fn.name) {
                    case 'set_chat_title':
                        if (chat.title === title && chat.titleUpdatedAt === stamp) result = executeSetChatTitle(args, options);
                        break;
                    case 'set_tldr': if (!answer.tldr) result = executeSetTldr(args, options); break;
                    case 'set_links': if (!answer.links) result = executeSetLinks(args, options); break;
                    case 'set_caveat': if (!answer.caveat) result = executeSetCaveat(args, options); break;
                    case 'set_followups': if (!answer.followups) result = executeSetFollowups(args, options); break;
                    case 'update_action_state':
                        // Reject both an existing later turn and growth during streaming.
                        if (sameTurnTail() && !runningChatIds[id] &&
                            ['finished','pr_opened','finished_with_caveat','done','error'].includes(args.state)) {
                            result = await executeTool(fn.name, args, index, {chatId:id, toolCallId:calls[i].id});
                            // The answer may have been edited or removed meanwhile.
                            if (result && result.success && valid()) _hkSaveProgressUpdate(id, chat, anchor, args);
                        }
                        break;
                }
                if (result && result.success) {
                    requested[fn.name] = false;
                    if (_HK_TRY_FIELDS[fn.name]) chat[_HK_TRY_FIELDS[fn.name]] = 0;
                    _privateHookStats.applied++;
                    applied++;
                }
            }
            if (applied) reason = 'applied';
            return true;
        } catch (error) {
            if (reason !== 'aborted' && reason !== 'streamError') reason = 'dispatchError';
            throw error;
        } finally {
            _privateHookPending.delete(seq);
            stats.settled++;
            stats.reasons[reason] = (stats.reasons[reason] || 0) + 1;
            stats.lastOutcomes.push({seq:seq, retry:!!retryName, reason:reason, applied:applied,
                durationMs:Math.max(0, Date.now() - start)});
            if (stats.lastOutcomes.length > 12) stats.lastOutcomes.shift();
        }
    }
    function stillNeeded(name) {
        if (!requested[name]) return false;
        return name === 'set_chat_title' ? hooksEnabled.autoTitle && chat.title === title &&
            chat.titleUpdatedAt === stamp && (!title || title === 'New Chat' || chat.titleProvisional) :
            !chat.isBackground && (name === 'set_tldr' ? hooksEnabled.autoTldr && !answer.tldr && !answer._tldrAsked :
                hooksEnabled.autoLinks && !answer.links && !answer._linksAsked);
    }
    // Counted once per answer. Aborts and stale targets are not failures.
    function countFailures() {
        if (!valid()) return;
        Object.keys(_HK_TRY_FIELDS).forEach(function(name) { if (stillNeeded(name)) _hkCountFailure(id, chat, name); });
    }
    async function tryAttempt(instruction, name) {
        try { return await attempt(instruction, name); }
        catch (err) { if (err?.name !== 'AbortError') countFailures(); throw err; }
    }
    if (!await tryAttempt(instruction)) return;
    // One bounded pass: required with several tools only guarantees ONE call.
    if (!_privateHookRetryUsed.has(answer)) {
        var names = ['set_chat_title','set_tldr','set_links'];
        for (var name of names) {
            if (!requested[name]) continue;
            if (!valid() || !sameTurnTail() || runningChatIds[id]) break;
            if (!stillNeeded(name) || !getEnabledTools(id).some(function(t) { return t.function.name === name; })) continue;
            _privateHookRetryUsed.add(answer);
            _privateHookStats.retries++;
            if (!await tryAttempt('For the completed answer call only ' + name + ' now. No prose.', name)) return;
        }
    }
    countFailures();
    if (requested.set_tldr || requested.set_links || requested.set_chat_title) {
        _privateHookStats.incomplete++;
        console.warn('[hooks] dispatch: required card missing', !!requested.set_tldr, !!requested.set_links, !!requested.set_chat_title);
    }
}

// Action engine bridge — finishActionIfDone updates Action button state
// in the panel. In offscreen we forward a runFinished event instead
// (the action listener on the panel side picks it up via 035-handlers).
if (typeof finishActionIfDone !== 'function') {
    var finishActionIfDone = function() {};
}

// processToolResultForCache lives in core/100-cached-results.js which
// IS loaded in the worker bundle. Defensive stub only if the file is
// missing (build misconfig). Returns content unchanged.
if (typeof processToolResultForCache !== 'function') {
    var processToolResultForCache = function(chatId, toolCallId, name, result) {
        return { content: JSON.stringify(result) };
    };
}

// Version-history record helpers removed 2026-05-26:
//   • getRecordVersion / getRecordDisplayValue / getRecordScope moved to
//     core/150-record-helpers.js (DOM-free, shared by page + SW).
//   • addVersionHistoryEntry stub removed — the modifying tools now emit
//     `recordMutated` events and the page-side handler in
//     app/036-agent-event-handlers-page.js calls the real
//     addVersionHistoryEntry (declared in ui/090-version-history.js).
