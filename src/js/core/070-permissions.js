// Instance-touching permission keys (stored per-instance)
// Read: default 'allow' — always allowed unless user overrides
var INSTANCE_READ_KEYS = [
    'sn:read',           // servicenow_api GET
    'browser:read'       // iframe_tool: navigate, get_visible_text, get_dom, get_console_logs,
                         //   get_network_requests, scroll, resize, get_properties, set_style,
                         //   get_page_info, open_widget, close, edit_html, wait_for
];

// iframe_tool actions that map to browser:read
var BROWSER_READ_ACTIONS = [
    'navigate', 'get_visible_text', 'get_dom', 'get_console_logs', 'get_network_requests',
    'scroll', 'resize', 'get_properties', 'set_style', 'get_page_info', 'open_widget', 'close', 'edit_html',
    'wait_for'
];

// Write: default 'ask' in Manual tier, 'auto' in Auto tier
var INSTANCE_WRITE_KEYS = [
    'sn:create',         // servicenow_api POST + attachments
    'sn:update',         // servicenow_api PUT/PATCH + servicenow_diff_edit
    'sn:delete',         // servicenow_api DELETE
    'sn:run_script',     // servicenow_run_script — server-side script execution via sys.scripts.do
    'browser:click',
    'browser:fill',
    'browser:type',      // iframe_tool per-character typing — writes into instance forms like fill
    'browser:impersonate',
    'browser:dispatch_event',
    'browser:select_option'
];

var INSTANCE_PERMISSION_KEYS = INSTANCE_READ_KEYS.concat(INSTANCE_WRITE_KEYS);

// Global (non-instance) permission keys
// Read/Display: default 'allow'
var GLOBAL_READ_KEYS = [
    'cached_content_outline',
    'cached_content_search',
    'cached_content_read',
    'get_skill',
    'widget_eval:list',
    'get_tool_schema',
    'display',
    'prompt_user',
    // split_view only changes panel layout (shows/closes a widget pane).
    'split_view',
    // continue_in_new_chat only validates + acknowledges (the page creates the
    // new chat); refused outside a "Continue in a new chat" handoff turn.
    'continue_in_new_chat',
    'take_screenshot',
    'screenshot_by_id',
    'get_file',
    'read_attached_file',
    'workspace:ls',
    'workspace:list',
    'workspace:read',
    'workspace:grep',
    'workspace:status',
    'workspace:diff',
    'document:read',
    'document:list',
    'document:list_versions',
    'document:read_version',
    'list_instances',
    'local_folder:list',
    'local_folder:ls',
    'local_folder:read',
    'local_folder:grep',
    'local_folder:share',
    'local_folder:request'
];

// Modifying: default 'auto'
// (except web_fetch → 'ask', get_cookie → 'allow', workspace:push → 'allow')
var GLOBAL_WRITE_KEYS = [
    'js_eval',
    // run_js_file / run_tests execute workspace code inside the js_eval sandbox — same tier as js_eval.
    'run_js_file',
    'run_tests',
    'widget_eval',
    'html_widget',
    'pin_widget',
    'web_fetch',
    // get_cookie is ALLOWED by default (runs silently, no prompt) — same
    // treatment as workspace:push below. Membership here is only so it shows up
    // in Settings > Tool permissions and can be lowered to 'ask'/'Off'; the
    // generic write default 'auto' is overridden by an explicit 'allow' special
    // case in every place the default is computed:
    // worker/025-permissions-helpers.js getToolPermission, ui/140-dropdowns.js
    // getToolPermission + renderToolPermissions, and ui/070-dashboard-ui.js
    // initDefaultToolPermissions / _getGlobalDefault /
    // resetAllPermissionsToDefaults. Note the values it returns ARE session
    // credentials.
    'get_cookie',
    'set_chat_title',
    'set_tldr',
    'set_links',
    'set_caveat',
    'set_followups',
    'manage_skill:create',
    'manage_skill:update',
    'manage_skill:edit',
    'manage_skill:add_file',
    'manage_skill:update_file',
    'manage_skill:delete_file',
    'manage_skill:activate',
    'manage_skill:deactivate',
    'manage_skill:delete',
    'workspace:clone',
    'workspace:write',
    'workspace:edit',
    'workspace:delete',
    'workspace:copy',
    'workspace:discard',
    'workspace:push',
    'workspace:deploy',
    'document:create',
    'document:update',
    'document:edit',
    'document:delete',
    'local_folder:write',
    'local_folder:mkdir',
    'local_folder:delete',
    'local_folder:write_local',
    'update_action_state',
    'show_action_button',
    'github_setup',
    'runtime_inspect',
    'start_chat',
    // chat_history: read-only past-chat transcripts (tools/165-chat-history.js).
    // Listed as a write key so it shows in Settings; default 'ask' (below) —
    // past chats may hold sensitive content, so reads prompt by default.
    // Exception: a chat reading its own history (isOwnChatHistoryRead below).
    'chat_history'
];

var GLOBAL_PERMISSION_KEYS = GLOBAL_READ_KEYS.concat(GLOBAL_WRITE_KEYS);

// Global write keys whose DEFAULT is 'ask' (prompt every time) instead of the
// generic write default 'auto'. Single source of truth for every place that
// hardcodes defaults: worker/025-permissions-helpers.js getToolPermission,
// ui/140-dropdowns.js (render + getToolPermission), ui/070-dashboard-ui.js
// (seed, _getGlobalDefault, reset) and ui/040-tools-settings.js (render).
// local_folder:delete / local_folder:write_local touch the user's REAL disk.
var GLOBAL_ASK_DEFAULT_KEYS = [
    'web_fetch',
    'local_folder:delete',
    'local_folder:write_local',
    // chat_history exposes past chat transcripts — prompt by default (a chat's
    // own history is exempted in the gates, see isOwnChatHistoryRead).
    'chat_history'
];

// Default permission of a GLOBAL key when the user has stored nothing.
function getGlobalDefaultPermission(permKey) {
    if (isReadPermissionKey(permKey)) return 'allow';
    if (permKey === 'manage_skill:activate') return 'disabled';
    if (GLOBAL_ASK_DEFAULT_KEYS.indexOf(permKey) !== -1) return 'ask';
    // workspace:push / get_cookie run silently unless the user lowers them.
    if (permKey === 'workspace:push' || permKey === 'get_cookie') return 'allow';
    return 'auto';
}

// local_folder permission action: write/mkdir on a REAL (non-virtual) folder
// resolve to the stricter 'write_local' key (default 'ask'); the virtual
// "Agent Files" folder (folder null/''/'virtual'/'Agent Files') keeps the
// plain action key. Shared by both approval gates (ui/150-tool-approval.js,
// worker/120-tool-routing.js).
function localFolderPermissionAction(args) {
    if (!args || !args.action) return null;
    var action = args.action;
    if (action !== 'write' && action !== 'mkdir') return action;
    var f = args.folder;
    var isVirtual = f === undefined || f === null || f === '' || f === 'virtual' || f === 'Agent Files';
    return isVirtual ? action : 'write_local';
}

// Map tool name + method/action to permission key
function resolvePermissionKey(toolName, methodOrAction) {
    // ServiceNow API CRUD mapping
    if (toolName === 'servicenow_api') {
        var m = (methodOrAction || '').toUpperCase();
        if (m === 'GET') return 'sn:read';
        if (m === 'POST') return 'sn:create';
        if (m === 'PUT' || m === 'PATCH') return 'sn:update';
        if (m === 'DELETE') return 'sn:delete';
        return 'sn:read'; // fallback
    }
    // servicenow_run_script → sn:run_script
    if (toolName === 'servicenow_run_script') return 'sn:run_script';
    // servicenow_diff_edit → sn:update
    if (toolName === 'servicenow_diff_edit') return 'sn:update';
    // iframe_tool → browser:read (read actions) or browser:<action> (write actions)
    if (toolName === 'iframe_tool' && methodOrAction) {
        if (BROWSER_READ_ACTIONS.indexOf(methodOrAction) !== -1) return 'browser:read';
        return 'browser:' + methodOrAction;
    }
    // manage_skill, workspace, document → toolName:action
    if ((toolName === 'manage_skill' || toolName === 'workspace' || toolName === 'document' || toolName === 'local_folder') && methodOrAction) {
        return toolName + ':' + methodOrAction;
    }
    if (toolName === 'widget_eval' && methodOrAction === 'list') return 'widget_eval:list';
    // Direct match for global tools
    return toolName;
}

// Normalise an instance URL/host to the instancePermissions key shape
// ('dev1.service-now.com'): lowercase, no scheme, path, query or trailing slash.
function normalizeInstanceHost(urlOrHost) {
    if (!urlOrHost || typeof urlOrHost !== 'string') return null;
    var h = urlOrHost.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[\/?#].*$/, '');
    return h || null;
}

// The instance a call ACTUALLY targets, for the instance-tier permission
// lookup. Tools resolve args.instance via Platform.resolveInstanceUrl (both
// the page Platform in platform-bridge.js and the SW stub in
// worker/010-platform-stub.js — same short-name lookup over
// Platform.instances), so the gate must use the same host — otherwise a Dev
// mark on the ACTIVE instance would leak onto calls to another instance, and
// a Dev-marked target would prompt while a non-Dev instance is active.
// Returns the target host string, or null when args.instance is given but
// cannot be resolved (fail safe: null → no-instance defaults, writes ask;
// NEVER the active instance's tier). No args.instance → undefined, which
// getInstanceToolPermission treats as "the connected host".
// Shared by both gates (ui/150-tool-approval.js, worker/120-tool-routing.js).
function resolvePermissionTargetHost(args) {
    var inst = args && args.instance;
    if (inst === undefined || inst === null || inst === '') return undefined;
    if (typeof inst !== 'string') return null;
    var url = null;
    try {
        if (typeof Platform !== 'undefined' && Platform && typeof Platform.resolveInstanceUrl === 'function') {
            url = Platform.resolveInstanceUrl(inst.trim());
        }
    } catch (e) { url = null; }
    return normalizeInstanceHost(url);
}

// A host the instance-tier table can meaningfully key on: has a stored
// tier, is a known Platform instance, or is a *.service-now.com host.
function _permIsKnownInstanceHost(h) {
    if (!h) return false;
    if (getInstancePermissionsForHost(h)) return true;
    if (/\.service-now\.com$/.test(h)) return true;
    var list = (typeof Platform !== 'undefined' && Platform && Array.isArray(Platform.instances)) ? Platform.instances : [];
    for (var i = 0; i < list.length; i++) {
        if (list[i] && normalizeInstanceHost(list[i].url) === h) return true;
    }
    return false;
}

// One SW round trip for the facts iframe_tool routing depends on, resolved
// by background.js exactly as the tool resolves them: the tab (explicit id,
// or the ACTIVE tab via getActiveTabId — currentWindow of the SW) and the
// stored instanceUrl (sidepanel relative navigate, background.js
// handleNavigate). The offscreen worker has no chrome.tabs, so the message is
// the only path there; the page falls back to chrome.tabs/storage directly.
// Returns {tab:{url,pendingUrl}|null, instanceUrl} — null fields mean UNKNOWN.
function _permSendMessage(msg) {
    return new Promise(function(resolve) {
        try {
            chrome.runtime.sendMessage(msg, function(resp) {
                try { void chrome.runtime.lastError; } catch (e) {}
                resolve(resp || null);
            });
        } catch (e) { resolve(null); }
    });
}
async function _permTargetInfo(tabId, wantTab) {
    var hasChrome = typeof chrome !== 'undefined' && chrome;
    if (hasChrome && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
        var r = await _permSendMessage({ type: 'perm-target-info', tabId: tabId, activeTab: !!wantTab });
        if (r && r.ok) return { tab: r.tab || null, instanceUrl: r.instanceUrl || null };
    }
    var out = { tab: null, instanceUrl: null };
    if (!hasChrome) return out;
    try {
        if (chrome.storage && chrome.storage.local && typeof chrome.storage.local.get === 'function') {
            var d = await chrome.storage.local.get('instanceUrl');
            out.instanceUrl = (d && d.instanceUrl) || null;
        }
    } catch (e) { /* unknown */ }
    if (wantTab && chrome.tabs) {
        try {
            var tab = null;
            if (tabId != null) tab = await chrome.tabs.get(tabId);
            else {
                var ts = await chrome.tabs.query({ active: true, currentWindow: true });
                tab = ts && ts[0];
            }
            if (tab) out.tab = { url: tab.url || null, pendingUrl: tab.pendingUrl || null };
        } catch (e) { /* closed / unknown tab → unknown */ }
    }
    return out;
}

// Host for the tier lookup, or null (manual) when it is not a known instance.
function _permKnownHostOrNull(urlOrHost) {
    var h = normalizeInstanceHost(urlOrHost);
    return _permIsKnownInstanceHost(h) ? h : null;
}

// Which iframe_tool routing applies here: 'sidepanel' (body class, set by
// core/120-init.js), 'tab' (?mode=tab full-tab page), or null when unknown —
// e.g. the offscreen worker gate, where the call is later run by whichever
// panel/tab executes it — and then BOTH modes' candidates are considered.
function _permIframeMode() {
    try {
        if (typeof document !== 'undefined' && document && document.body && document.body.classList &&
            document.body.classList.contains('sidepanel-mode')) return 'sidepanel';
        if (typeof location !== 'undefined' && location && /[?&]mode=tab(&|$)/.test(location.search || '')) return 'tab';
    } catch (e) {}
    return null;
}

var _PERM_SN_INSTANCE_TOOLS = ['servicenow_api', 'servicenow_run_script', 'servicenow_diff_edit'];

// Candidate hosts whose tier governs this call; the STRICTEST wins
// (getTargetedToolPermission), so Dev applies only when EVERY candidate is a
// Dev instance. null = unknown host / failed lookup → manual defaults.
// servicenow_api / run_script / diff_edit route by args.instance, so that
// host alone decides. iframe_tool (every action) unions everything it might
// touch, resolved the way tools/010-iframe-tool.js + background.js route:
//  - the active instance only as a fallback or possible relative base;
//  - the tab it drives: ONLY the explicit numeric args.tab_id (both modes —
//    browser actions require it and there is no chat-pinned / active-tab
//    fallback, 010-iframe-tool.js resolveBrowserTabTarget); both tab.url and
//    tab.pendingUrl. tab_id:"new" (navigate only) opens a fresh tab, so only
//    the navigate URL's host matters. Missing tab_id → no tab candidate (the
//    tool itself rejects the call);
//  - navigate: an absolute URL's host; a relative URL's base (full-tab:
//    args.instance or the active instance; sidepanel: the STORED instanceUrl,
//    background.js handleNavigate, which ignores args.instance);
//  - args.instance when given (it can only add strictness here).
// chatId is accepted for signature compatibility; chats no longer pin a tab.
async function resolvePermissionTargetHosts(toolName, args, chatId) {
    var connected = (typeof getConnectedInstanceHost === 'function') ? getConnectedInstanceHost() : null;
    var explicit = resolvePermissionTargetHost(args); // undefined | host | null
    if (_PERM_SN_INSTANCE_TOOLS.indexOf(toolName) !== -1) return [explicit === undefined ? connected : explicit];
    if (toolName !== 'iframe_tool' || !args) return explicit === undefined ? [connected] : [connected, explicit];
    var hosts = [];
    if (explicit !== undefined) hosts.push(explicit);
    var mode = _permIframeMode();
    var isNav = args.action === 'navigate';
    var navUrl = isNav && typeof args.url === 'string' ? args.url : null;
    var relNav = !!(navUrl && navUrl.charAt(0) === '/');
    if (isNav && !relNav) hosts.push(navUrl && /^https?:\/\//i.test(navUrl) ? _permKnownHostOrNull(navUrl) : null);
    // The tab the action drives: only an explicit numeric tab_id counts.
    var tabIds = [];
    if (!args.widget_id && args.tab_id != null && args.tab_id !== 'new') {
        var _ptid = args.tab_id;
        if (typeof _ptid === 'string' && /^\d+$/.test(_ptid.trim())) _ptid = Number(_ptid.trim());
        if (typeof _ptid === 'number' && isFinite(_ptid)) tabIds.push(_ptid);
        else hosts.push(null); // invalid id → unknown host (the tool rejects it anyway)
    }
    var browserTarget = tabIds.length || (!args.widget_id && isNav && args.tab_id === 'new');
    if (!browserTarget || (relNav && mode !== 'sidepanel' && explicit === undefined)) {
        hosts.unshift(connected ? normalizeInstanceHost(connected) : null);
    }
    var needStored = relNav && mode !== 'tab';
    if (!tabIds.length && needStored) tabIds.push(undefined); // storage only
    for (var ti = 0; ti < tabIds.length; ti++) {
        var wantTab = tabIds[ti] !== undefined;
        var info = await _permTargetInfo(wantTab ? tabIds[ti] : null, wantTab);
        if (wantTab) {
            var t = info.tab;
            if (!t || (!t.url && !t.pendingUrl)) hosts.push(null);
            else {
                if (t.url) hosts.push(_permKnownHostOrNull(t.url));
                if (t.pendingUrl) hosts.push(_permKnownHostOrNull(t.pendingUrl));
            }
        }
        if (needStored && ti === 0) hosts.push(info.instanceUrl ? _permKnownHostOrNull(info.instanceUrl) : null);
    }
    return hosts;
}

var _PERM_RANK = { allow: 0, auto: 1, ask: 2, disabled: 3 };
// Gate entry point (ui/150, worker/120): {permission, host} where host is the
// concrete instance host whose tier decided (stamped on approval rows so
// "Always allow" saves there). Non-instance keys: plain getToolPermission.
async function getTargetedToolPermission(toolName, methodOrAction, chatId, args) {
    var permKey = resolvePermissionKey(toolName, methodOrAction);
    if (!isInstancePermissionKey(permKey)) {
        return { permission: getToolPermission(toolName, methodOrAction, chatId), host: undefined };
    }
    var hosts = await resolvePermissionTargetHosts(toolName, args, chatId);
    var best = null;
    for (var i = 0; i < hosts.length; i++) {
        var p = getToolPermission(toolName, methodOrAction, chatId, hosts[i]);
        var r = Object.prototype.hasOwnProperty.call(_PERM_RANK, p) ? _PERM_RANK[p] : 2;
        // Ties prefer a null host: "Always allow" can't save there (L2) and
        // saving to a sibling host would not stop the next prompt anyway.
        if (!best || r > best.rank || (r === best.rank && hosts[i] === null && best.host !== null)) best = { permission: p, host: hosts[i], rank: r };
    }
    return { permission: best.permission, host: best.host };
}

// instancePermissions entry for a host; keys are stored un-lowercased by
// setInstanceTier (getConnectedInstanceHost), so fall back to a
// case-insensitive match.
function getInstancePermissionsForHost(host) {
    if (!host || typeof instancePermissions === 'undefined' || !instancePermissions) return null;
    if (instancePermissions[host]) return instancePermissions[host];
    var lc = String(host).toLowerCase();
    for (var k in instancePermissions) {
        if (Object.prototype.hasOwnProperty.call(instancePermissions, k) && String(k).toLowerCase() === lc) return instancePermissions[k];
    }
    return null;
}

// ── "Allow for this chat" grants (sessionPermissions) ─────────────────────
// sessionPermissions is keyed by ROOT chat + permission key:
//   chatPermKey(rootChatId, permKey) === rootChatId + '::' + permKey
// A grant made in a chat covers that chat AND every sub-agent spawned under
// it (any nesting depth) — sub chats resolve to the same root via the
// sub-agent registry. A start_chat background chat is its own root (no
// inheritance). Shared by both twins (worker/025-permissions-helpers.js and
// ui/140-dropdowns.js) — this file is in WORKER_SHARED_FILES.
function chatPermKey(rootChatId, permKey) {
    return String(rootChatId) + '::' + String(permKey);
}

// ── Chat lineage ("Continue in a new chat") ───────────────────────────────
// When a chat is continued, the old chat gets `continuedTo: newId` and the new
// chat keeps `continuedFrom: oldId`. The lineage HEAD (the newest chat in the
// chain) is the canonical owner of carried-over state: workers, workspace
// ownership, smart docs, approvals. Primary source: chats[id].continuedTo /
// continuedFrom (SW keeps chat skeletons). Fallback: the in-memory link map
// below (registered by the migration so the SW can resolve lineage even when
// its chats map has not caught up yet). Cycle-guarded; no small hop cap.
var _chatLineageNext = {};
var _chatLineagePrev = {};

// opts.stamp: also write the durable link fields on the live chat records
// (chats[from].continuedTo / chats[to].continuedFrom) when present and not
// tombstoned. This is the ONE sanctioned writer of the lineage fields in both
// realms: the page (ui/170 completeSummaryAndCreateNewChat) and the SW
// migration (worker/130 _swContinueChatLineage) — the SW stamps its own
// skeleton so the link survives even when the page's 'update-chat' push was
// dropped by the running/cleanup guard. Never overwrites a different LIVE
// link; a dead one (tombstoned, or — with opts.missingIsDead — absent from
// the chats map) is replaced.
// Stamping a NEW continuedTo also stamps chats[from].continuedAt (handoff
// time; ui/165 isContinuedHandoffActivity suppresses unseen/bell activity only
// up to it). Both realms stamp it here: the page copy alone is lost when its
// 'update-chat' push is dropped by the SW running/cleanup guard and the next
// SW snapshot replaces it (app/045 adoptChatRow). An idempotent re-register
// of the same link never moves it, so a legacy link stays legacy.
// opts.missingIsDead: the caller's chats map is authoritative (the page), so
// a linked chat missing from it is dead too. NOT set by the SW: its chats map
// lags the page (see _lineageIsDead), where a missing chat may still be live.
function registerLineageLink(fromChatId, toChatId, opts) {
    if (!fromChatId || !toChatId) return false;
    var f = String(fromChatId), t = String(toChatId);
    if (f === t) return false;
    var missingIsDead = !!(opts && opts.missingIsDead);
    // Never fork the lineage: refuse when `from` already continues into a
    // different (live) chat, or `to` already continues a different one — both
    // the durable fields and the in-memory map count. Re-registering the same
    // link is idempotent (true).
    var curNext = _lineageNextOf(f), curPrev = _lineagePrevOf(t);
    if (curNext && missingIsDead && _lineageIsMissing(curNext)) curNext = null;
    if (curPrev && missingIsDead && _lineageIsMissing(curPrev)) curPrev = null;
    if ((curNext && curNext !== t) || (curPrev && curPrev !== f)) return false;
    _chatLineageNext[f] = t;
    _chatLineagePrev[t] = f;
    if (opts && opts.stamp) {
        try {
            if (typeof chats !== 'undefined' && chats) {
                // Past the fork guard any different existing field is dead.
                if (chats[f] && !chats[f]._deleted && String(chats[f].continuedTo || '') !== t) {
                    chats[f].continuedTo = t;
                    chats[f].continuedAt = Date.now();
                }
                if (chats[t] && !chats[t]._deleted && String(chats[t].continuedFrom || '') !== f) chats[t].continuedFrom = f;
            }
        } catch (e) { /* in-memory link above still resolves */ }
    }
    return true;
}

// Absent from a present chats map (page-side "missing counts as dead"; see
// registerLineageLink opts.missingIsDead / ui/170 continueChatBlockReason).
function _lineageIsMissing(id) {
    try { return !!(typeof chats !== 'undefined' && chats && !chats[id]); }
    catch (e) { return false; }
}

// A link to a tombstoned chat (`_deleted`) is dead: never follow it. A chat
// merely MISSING from the map is still followed — the SW's chats map can lag
// the page (that is what the in-memory link map is for); deleteChat repairs
// the chain itself (unlinkLineageChat) so a deleted link does not linger.
function _lineageIsDead(id) {
    try { return !!(typeof chats !== 'undefined' && chats && chats[id] && chats[id]._deleted); }
    catch (e) { return false; }
}

// Reverse index continuedFrom → newest live successor id, built from the
// chats map. The in-memory _chatLineageNext map is empty after a reload, so a
// chain persisted with only `continuedFrom` (continuedTo never stamped/lost)
// could not be followed forward without it. Cached for the current
// synchronous task only (dropped on the next microtask) so a render that
// resolves many chats scans the map once; hits are re-validated on read.
var _lineageSuccIndex = null;
function _lineageSuccessorIndex() {
    var map;
    try { map = (typeof chats !== 'undefined' && chats) ? chats : null; } catch (e) { map = null; }
    if (!map) return null;
    if (_lineageSuccIndex && _lineageSuccIndex.ref === map) return _lineageSuccIndex.idx;
    var idx = {};
    Object.keys(map).forEach(function(k) {
        var c = map[k];
        if (!c || c._deleted || !c.continuedFrom) return;
        var from = String(c.continuedFrom);
        if (from === k) return;
        var cur = idx[from];
        // Several chats claim the same predecessor: the newest wins
        // (createdAt, then id for a deterministic tie-break).
        if (!cur || (Number(c.createdAt) || 0) > (Number(map[cur].createdAt) || 0)
            || ((Number(c.createdAt) || 0) === (Number(map[cur].createdAt) || 0) && k > cur)) idx[from] = k;
    });
    _lineageSuccIndex = { ref: map, idx: idx };
    try { Promise.resolve().then(function() { _lineageSuccIndex = null; }); } catch (e) { _lineageSuccIndex = null; }
    return idx;
}

function _lineageNextOf(id) {
    var next = null;
    try {
        if (typeof chats !== 'undefined' && chats && chats[id] && chats[id].continuedTo) next = chats[id].continuedTo;
    } catch (e) { next = null; }
    if (!next && Object.prototype.hasOwnProperty.call(_chatLineageNext, id)) next = _chatLineageNext[id];
    if (!next) {
        // Fallback: a live chat whose continuedFrom points at id.
        try {
            var idx = _lineageSuccessorIndex();
            var cand = idx ? idx[String(id)] : null;
            if (cand && cand !== String(id) && chats[cand] && !chats[cand]._deleted
                && String(chats[cand].continuedFrom || '') === String(id)) next = cand;
        } catch (e2) { next = null; }
    }
    if (next && _lineageIsDead(String(next))) next = null;
    return next ? String(next) : null;
}

function _lineagePrevOf(id) {
    var prev = null;
    try {
        if (typeof chats !== 'undefined' && chats && chats[id] && chats[id].continuedFrom) prev = chats[id].continuedFrom;
    } catch (e) { prev = null; }
    if (!prev && Object.prototype.hasOwnProperty.call(_chatLineagePrev, id)) prev = _chatLineagePrev[id];
    if (prev && _lineageIsDead(String(prev))) prev = null;
    return prev ? String(prev) : null;
}

// Chain repair on delete (both realms: worker/130 tombstone lane, ui/170
// deleteChat). Call BEFORE the chat's record is removed/tombstoned. Joins the
// deleted chat's neighbours (A→B→C minus B gives A→C), or clears the dangling
// side when it was the head/root. Cleared fields are set to null (not
// deleted) so the put merge's fill-gap carry cannot restore them. Updates the
// in-memory link maps. Returns { prev, next, touched } — touched = chat ids
// whose records changed and must be persisted by the caller.
function unlinkLineageChat(chatId) {
    var out = { prev: null, next: null, touched: [] };
    if (!chatId) return out;
    var id = String(chatId);
    var prev = _lineagePrevOf(id), next = _lineageNextOf(id);
    if (prev === id) prev = null;
    if (next === id || next === prev) next = null;
    out.prev = prev; out.next = next;
    var c = null;
    try { c = (typeof chats !== 'undefined' && chats) ? chats : null; } catch (e) { c = null; }
    var live = function(x) { return (c && c[x] && !c[x]._deleted) ? c[x] : null; };
    if (prev) {
        if (next) _chatLineageNext[prev] = next; else delete _chatLineageNext[prev];
        var pr = live(prev);
        if (pr && pr.continuedTo && String(pr.continuedTo) === id) { pr.continuedTo = next || null; out.touched.push(prev); }
        else if (pr && next && !pr.continuedTo) { pr.continuedTo = next; out.touched.push(prev); }
        // Replay marker (app/045 lineageMigrationPending) aimed at the
        // deleted chat: rewrite it to the joined successor, or clear it when
        // prev is now the head (nothing left to migrate to). null, not
        // delete — the put merge's fill-gap carry would restore it.
        if (pr && pr.lineageMigrationPending && String(pr.lineageMigrationPending) === id) {
            pr.lineageMigrationPending = next || null;
            if (out.touched.indexOf(prev) < 0) out.touched.push(prev);
        }
    }
    var self = live(id);
    if (self && self.lineageMigrationPending) self.lineageMigrationPending = null;
    // Detach the deleted chat's back link: while its record is still in the
    // map, the _lineageNextOf continuedFrom fallback would otherwise resolve
    // prev's head back to the chat being deleted (callers then drop the
    // pin/grant/injection carry).
    if (self && prev && self.continuedFrom && String(self.continuedFrom) === prev) self.continuedFrom = null;
    if (next) {
        if (prev) _chatLineagePrev[next] = prev; else delete _chatLineagePrev[next];
        var nx = live(next);
        if (nx && nx.continuedFrom && String(nx.continuedFrom) === id) { nx.continuedFrom = prev || null; if (out.touched.indexOf(next) < 0) out.touched.push(next); }
        else if (nx && prev && !nx.continuedFrom) { nx.continuedFrom = prev; if (out.touched.indexOf(next) < 0) out.touched.push(next); }
    }
    delete _chatLineageNext[id];
    delete _chatLineagePrev[id];
    return out;
}

// Forward a continued chat's leftover pending injection (sub reports,
// lifecycle notices) to its lineage head — called at run end (app/030) since
// the SW migration (_swContinueChatLineage) skips the move while the old chat
// is still running. Merges into an existing head entry (never clobbers).
// Returns the head id when something moved, else null.
// toChatId (optional): explicit target — the delete paths (ui/170 deleteChat,
// worker/130 tombstone lane) pass the surviving head, since the deleted chat
// is already unlinked by then.
function forwardLineageInjection(chatId, toChatId) {
    if (!chatId || typeof pendingInjectionsByChatId === 'undefined' || !pendingInjectionsByChatId) return null;
    var entry = pendingInjectionsByChatId[chatId];
    if (!entry || !(entry.text || (entry.images && entry.images.length))) return null;
    var head = toChatId ? String(toChatId) : resolveLineageHead(chatId);
    if (!head || head === String(chatId)) return null;
    var ex = pendingInjectionsByChatId[head];
    if (ex) {
        var txt = [ex.text, entry.text].filter(function(s) { return typeof s === 'string' && s; }).join('\n\n');
        var imgs = (ex.images || []).concat(entry.images || []);
        pendingInjectionsByChatId[head] = Object.assign({}, ex, { text: txt, images: imgs }, (ex.hasUserText || entry.hasUserText) ? { hasUserText: true } : {});
    } else {
        pendingInjectionsByChatId[head] = entry;
    }
    delete pendingInjectionsByChatId[chatId];
    return head;
}

// Follow continuedTo links to the newest chat. Returns the input when the
// chat was never continued. A cycle stops at the last unseen id.
function resolveLineageHead(chatId) {
    if (!chatId) return null;
    var cur = String(chatId);
    var seen = {};
    seen[cur] = true;
    for (;;) {
        var next = _lineageNextOf(cur);
        if (!next || seen[next]) break;
        seen[next] = true;
        cur = next;
    }
    return cur;
}

// Every chat id in the lineage chain of chatId, oldest → newest (both
// directions). Always contains chatId itself. Cycle-guarded.
function getLineageChatIds(chatId) {
    if (!chatId) return [];
    var start = String(chatId);
    var seen = {};
    seen[start] = true;
    var back = [];
    var cur = start;
    for (;;) {
        var prev = _lineagePrevOf(cur);
        if (!prev || seen[prev]) break;
        seen[prev] = true;
        back.unshift(prev);
        cur = prev;
    }
    var fwd = [];
    cur = start;
    for (;;) {
        var next = _lineageNextOf(cur);
        if (!next || seen[next]) break;
        seen[next] = true;
        fwd.push(next);
        cur = next;
    }
    return back.concat([start], fwd);
}

// ── chat_history: a chat reading its own history ──────────────────────────
// Calling chat of a tool dispatch. Same rule as targetChatId in both approval
// gates (ui/150, worker/120): trusted dispatch options only, never tool args;
// nested calls never inherit the foreground/streaming chat.
function resolveChatHistoryCaller(options) {
    options = options || {};
    if (options.chatId) return options.chatId;
    if (options.fromSandbox || options.fromWidget || options.parentToolCallId) return null;
    return (typeof activeStreamingChatId !== 'undefined' && activeStreamingChatId)
        || (typeof currentChatId !== 'undefined' && currentChatId) || null;
}

// chat_id:"current" → the calling chat (the model is never told its own id).
// Returns { args } or { error }. Copies instead of mutating: approval rows are
// matched on the original args.
function resolveChatHistoryArgs(args, callerChatId) {
    if (!args || args.chat_id !== 'current') return { args: args };
    if (!callerChatId) return { error: 'chat_id "current" needs an identified calling chat, but this call has none. Pass an explicit chat_id.' };
    return { args: Object.assign({}, args, { chat_id: String(callerChatId) }) };
}

// True when a chat_history call only reads the caller's own history: get, or
// search limited to one chat, on the calling chat or its "Continue in a new
// chat" lineage. Both gates then turn 'ask' into 'auto'. A sub-agent gets its
// own chat only. Widget code keeps the prompt, also when it goes through
// js_eval: such calls carry no parent tool call id (or an 'np' one when
// nested deeper). Fails closed.
function isOwnChatHistoryRead(args, callerChatId, options) {
    try {
        options = options || {};
        if (!args || !callerChatId || options.fromWidget) return false;
        if (options.fromSandbox && (!options.parentToolCallId || /^(?:prog_)+np_/.test(String(options.parentToolCallId)))) return false;
        if (args.action !== 'get' && args.action !== 'search') return false;
        if (typeof args.chat_id !== 'string' || !args.chat_id) return false;
        var caller = String(callerChatId);
        var target = resolveChatHistoryArgs(args, caller).args.chat_id;
        if (target === caller) return true;
        var c = (typeof chats !== 'undefined' && chats) ? chats[caller] : null;
        if (c && (c.isSubAgent || c.subAgentId || c.parentChatId)) return false;
        return getLineageChatIds(caller).indexOf(target) !== -1;
    } catch (e) { return false; }
}

// ── Chat pin × lineage ────────────────────────────────────────────────────
// A pin belongs to the CONVERSATION, not to one chat of its continuation
// chain: it must always sit on the newest live chat (the lineage head) so the
// Pinned list opens the latest chat, and a "Continue in a new chat" moves it
// forward. Live = present in the chats map and not tombstoned (page realm:
// the chats map is authoritative, like registerLineageLink missingIsDead).
function _pinLiveChat(id) {
    try { return (typeof chats !== 'undefined' && chats && chats[id] && !chats[id]._deleted) ? chats[id] : null; }
    catch (e) { return null; }
}
// Newest live chat in chatId's chain (the pin target), or null.
function resolvePinTarget(chatId) {
    if (!chatId) return null;
    var ids = getLineageChatIds(chatId);
    for (var i = ids.length - 1; i >= 0; i--) if (_pinLiveChat(ids[i])) return ids[i];
    return null;
}
// UI helper for pinned-first sorts and counts: true only for the chat that
// represents a pinned chain (its pin target), so a chain is listed/counted
// once. Labels/icons use isChatPinned (true for every chain member).
function isChatPinHolder(chatId) {
    if (!chatId || !isChatPinned(chatId)) return false;
    return resolvePinTarget(chatId) === String(chatId);
}
// True when any live chat of chatId's chain is pinned (the conversation is).
function isChatPinned(chatId) {
    if (!chatId) return false;
    var ids = getLineageChatIds(chatId);
    for (var i = 0; i < ids.length; i++) { var c = _pinLiveChat(ids[i]); if (c && c.pinned) return true; }
    return false;
}
// {id: bool} over a visible/filtered id list: true for the newest VISIBLE
// chat of each pinned chain, so a chain whose real holder is filtered out
// still lists (pinned section) and counts once, via the chat that shows.
function pinHoldersAmong(ids) {
    var out = {}, vis = {};
    (ids || []).forEach(function(id) { vis[id] = true; out[id] = false; });
    (ids || []).forEach(function(id) {
        if (!isChatPinned(id)) return;
        var chain = getLineageChatIds(id), hold = id;
        for (var i = chain.length - 1; i >= 0; i--) if (vis[chain[i]]) { hold = chain[i]; break; }
        out[hold] = true;
    });
    return out;
}
// {chatId: bool} patches that make the chain's pin state `pinned` with the
// pin carried ONLY by the newest live chat. Only changed chats are listed.
function planLineagePin(chatId, pinned) {
    var out = {};
    if (!chatId) return out;
    var target = resolvePinTarget(chatId);
    getLineageChatIds(chatId).forEach(function(id) {
        var c = _pinLiveChat(id);
        if (!c) return;
        var want = !!pinned && id === target;
        if (!!c.pinned !== want) out[id] = want;
    });
    return out;
}
// Patches that move every stale pin (a pinned chat that was continued) onto
// its chain's newest live chat — heals pins stuck on old chats.
function planPinnedLineageHeal() {
    var out = {};
    try {
        if (typeof chats === 'undefined' || !chats) return out;
        Object.keys(chats).forEach(function(id) {
            var c = _pinLiveChat(id);
            if (!c || !c.pinned || out[id] !== undefined) return;
            if (resolvePinTarget(id) === id) return;
            var p = planLineagePin(id, true);
            Object.keys(p).forEach(function(k) { out[k] = p[k]; });
        });
    } catch (e) {}
    return out;
}

// Union-on-read for the capped lineage copies (ui/170 copyLineagePageState
// keeps only the newest cachedToolResults / displays on the head): the id
// of the chat in chatId's lineage whose chats[id][field] holds `key` —
// chatId itself first, then its predecessors newest → oldest, then its
// successors. null when no chat in the chain has it.
function findLineageChatWithEntry(chatId, field, key) {
    if (!chatId || !field || key == null || typeof chats === 'undefined' || !chats) return null;
    function has(id) {
        var c = chats[id];
        return !!(c && !c._deleted && c[field] && typeof c[field] === 'object' && Object.prototype.hasOwnProperty.call(c[field], key));
    }
    var start = String(chatId);
    if (has(start)) return start;
    var ids = getLineageChatIds(start);
    var at = ids.indexOf(start);
    for (var b = at - 1; b >= 0; b--) if (has(ids[b])) return ids[b];
    for (var f = at + 1; f < ids.length; f++) if (has(ids[f])) return ids[f];
    return null;
}

// Walk a (possibly sub-agent) chat id up to its top-level root chat id.
// Primary source: the sub-agent registry record for the chat
// (SubAgents.getByChatId → root_chat_id / parent_chat_id, both twins load
// core/097). Fallback: chats[id].parentChatId when the registry has no
// record. Bounded + cycle-guarded; returns the input when it is not a sub.
function resolveRootChatId(chatId) {
    if (!chatId) return null;
    var cur = String(chatId);
    var seen = {};
    for (var i = 0; i < 16; i++) {
        seen[cur] = true;
        var next = null;
        try {
            var rec = (typeof SubAgents !== 'undefined' && SubAgents && SubAgents.getByChatId)
                ? SubAgents.getByChatId(cur) : null;
            if (rec) next = rec.root_chat_id || rec.parent_chat_id || null;
            else if (typeof chats !== 'undefined' && chats && chats[cur] && chats[cur].parentChatId) next = chats[cur].parentChatId;
        } catch (e) { next = null; }
        if (!next || next === cur || seen[next]) break;
        cur = String(next);
    }
    // A continued top-level chat resolves to its lineage head so grants,
    // ownership and sub-agent trees follow the conversation forward.
    return resolveLineageHead(cur);
}

// True when the chat (or its root) holds an "Allow for this chat" grant for
// permKey. Tolerates a missing chatId (→ false) so callers that cannot
// identify the chat fall through to the tier/instance/default rules.
function hasChatPermissionGrant(permKey, chatId) {
    if (!chatId || !permKey) return false;
    if (typeof sessionPermissions === 'undefined' || !sessionPermissions) return false;
    var root = resolveRootChatId(chatId);
    if (!root) return false;
    if (sessionPermissions[chatPermKey(root, permKey)] === 'allow') return true;
    // Approvals carry over a "Continue in a new chat": a grant made in any
    // earlier chat of the lineage still applies.
    var ids = getLineageChatIds(root);
    for (var i = 0; i < ids.length; i++) {
        if (sessionPermissions[chatPermKey(ids[i], permKey)] === 'allow') return true;
    }
    return false;
}

// Check if a permission key is instance-scoped
function isInstancePermissionKey(key) {
    return INSTANCE_PERMISSION_KEYS.indexOf(key) !== -1;
}

// Check if a permission key is a read operation
function isReadPermissionKey(key) {
    return INSTANCE_READ_KEYS.indexOf(key) !== -1 || GLOBAL_READ_KEYS.indexOf(key) !== -1;
}
