// Notification System
//
// TOAST QUEUE — there is exactly ONE #snackbar element and src/css/13-notifications.css
// styles it as a single fixed-position bar (no stacking rules, and
// `#snackbar.show ~ .approval-card.show` assumes one toast), so toasts are shown one
// at a time. Error/warning toasts are deliberately PINNED (no auto-dismiss — the user
// must click the X). Previously ANY later toast overwrote #snackbar.innerHTML and
// silently destroyed a pinned error nobody had read yet (a live "AI endpoint saturated"
// warning was lost exactly this way). Now a toast that arrives while a pinned toast is
// on screen is QUEUED and rendered once the pinned one is dismissed.
var snackbarTimeout = null;
var snackbarQueue = [];        // pending toasts: { message, type, duration, pinned, at, key }
var currentSnackbar = null;    // the toast currently on screen (null = none)
var snackbarDrainTimer = null; // set while waiting out the slide-out before the next toast
var SNACKBAR_QUEUE_MAX = 20;
var SNACKBAR_STALE_MS = 15000; // auto-dismissing toasts expire while queued (pinned ones never do)

// Errors and warnings never auto-dismiss (legacy boolean true === error).
function isPinnedSnackbar(type) {
    return type === 'error' || type === true || type === 'warning';
}

// A pinned toast that never makes it onto the screen must still leave a trace:
// silently dropping an unread error is the exact bug class this queue exists to
// fix, so mirror it to the console (which already holds the surrounding stack and
// is where the dropped error's context lives). Auto-dismissing status toasts are
// noise and are dropped quietly. Only ERROR toasts use console.warn: dropped
// warning toasts (hideSnackbar discards the queue on every chat switch by design)
// go to console.info so they stay traceable without landing in chrome://extensions.
function _warnDroppedSnackbar(entry, why) {
    if (!entry || !entry.pinned) return;
    var isError = entry.type === 'error' || entry.type === true;
    try {
        (isError ? console.warn : console.info).call(console, '[snackbar] ' + (why || 'dropped') + ' \u2014 unseen ' +
            (isError ? 'error' : entry.type) + ' toast never shown: ' + entry.message);
    } catch (e) {}
}

// opts (optional): { key, transient }
//   key       - names the context a toast belongs to (the skill editor passes
//               'skill-editor'). A newer toast with the SAME key supersedes that
//               key's queued toasts and its toast on screen, even a pinned one (A5A-01).
//   transient - instant feedback for the user's own click (copy confirmations). It
//               is shown over an unrelated pinned toast at once; the pinned toast
//               returns when it hides (A3A-01).
// Toasts without opts behave exactly as before.
function showSnackbar(message, type, duration, opts) {
    var snackbar = document.getElementById('snackbar');
    if (!snackbar) return;

    // NOTE: the tool-approval card renders into its OWN element
    // (#approval-card, see getApprovalCardEl below) — toasts here can no
    // longer displace a pending approval, so no requeue logic is needed.

    var entry = { message: message, type: type, duration: duration, pinned: isPinnedSnackbar(type), at: Date.now(), key: (opts && opts.key) || null };

    // Keyed supersede (A5A-01): the user is working in this context, so its own
    // older (possibly pinned) toast must not hide the newer result, e.g. "Skill
    // saved" queued behind "Save the skill first" and later dropped as stale.
    if (entry.key) {
        snackbarQueue = snackbarQueue.filter(function(q) { return q.key !== entry.key; });
        if (currentSnackbar && currentSnackbar.key === entry.key && !snackbarDrainTimer) { renderSnackbar(entry); return; }
    }

    // A pinned toast is on screen (or one is about to be rendered from the
    // queue): do NOT clobber it — queue this one instead.
    var pinnedShowing = !!(currentSnackbar && currentSnackbar.pinned && snackbar.classList.contains('show'));
    // Transient (A3A-01): show it now and put the pinned toast back at the FRONT of
    // the queue. Pinned entries are never stale-dropped, so the normal hide -> drain
    // re-renders it when the transient toast auto-hides; it is never lost.
    // TA-6: putting it back follows the same dedupe + MAX rules as the push below. A
    // queued copy (same message and type) is removed so it can't show twice, and a
    // full queue gives up its oldest auto-dismissing entry. If every queued entry is
    // pinned there is no room: the transient toast takes the normal path below
    // instead, and no pinned toast is evicted.
    if (opts && opts.transient === true && pinnedShowing && !snackbarDrainTimer) {
        var back = currentSnackbar;
        snackbarQueue = snackbarQueue.filter(function(q) { return q.message !== back.message || q.type !== back.type; });
        if (snackbarQueue.length >= SNACKBAR_QUEUE_MAX) {
            for (var f = 0; f < snackbarQueue.length; f++) { if (!snackbarQueue[f].pinned) { snackbarQueue.splice(f, 1); break; } }
        }
        if (snackbarQueue.length < SNACKBAR_QUEUE_MAX) {
            snackbarQueue.unshift(back);
            renderSnackbar(entry);
            return;
        }
    }
    if (pinnedShowing || snackbarDrainTimer) {
        // Collapse exact duplicates so a repeating error can't flood the queue.
        if (currentSnackbar && currentSnackbar.message === entry.message && currentSnackbar.type === entry.type) return;
        for (var i = 0; i < snackbarQueue.length; i++) {
            if (snackbarQueue[i].message === entry.message && snackbarQueue[i].type === entry.type) return;
        }
        if (snackbarQueue.length >= SNACKBAR_QUEUE_MAX) {
            // Full: sacrifice the oldest auto-dismissing entry, never a pinned one.
            var dropIdx = -1;
            for (var j = 0; j < snackbarQueue.length; j++) { if (!snackbarQueue[j].pinned) { dropIdx = j; break; } }
            if (dropIdx === -1) {
                // 20 unread pinned errors are already queued. Evicting one of THOSE to
                // make room would throw away the OLDEST failure, which in a cascade is
                // the root cause and the most diagnostic — and the screen can show
                // nothing new until the user has clicked X twenty times anyway, so
                // promoting the newcomer buys no visibility. The newcomer still loses
                // the race, but it is no longer lost SILENTLY: it goes to the console.
                _warnDroppedSnackbar(entry, 'queue full (' + SNACKBAR_QUEUE_MAX + ' pinned toasts unread)');
                return;
            }
            snackbarQueue.splice(dropIdx, 1);
        }
        snackbarQueue.push(entry);
        return;
    }

    // Nothing pinned on screen — render now. An auto-dismissing toast is still
    // replaceable, which keeps chatty status toasts snappy (unchanged behaviour).
    renderSnackbar(entry);
}

function renderSnackbar(entry) {
    var snackbar = document.getElementById('snackbar');
    if (!snackbar) return;
    currentSnackbar = entry;

    // String type ('error'/'success'/'warning'/'info') or legacy boolean isError; untyped/unknown types keep the success style
    var isError = entry.type === 'error' || entry.type === true;
    var isWarning = entry.type === 'warning';
    var typeClass = isError ? ' error' : (isWarning ? ' warning' : (entry.type === 'info' ? ' info' : ' success'));

    // Build snackbar content with close button for errors and warnings
    var closeBtn = (isError || isWarning) ? '<button class="snackbar-close" onclick="dismissSnackbar()" aria-label="' + escapeHtml(t('Dismiss')) + '">' + UI_ICONS.close + '</button>' : '';
    // OAuth "not logged in" errors carry a Log in action so the user can fix
    // the failure from the toast itself (same flows as the pill's Connect
    // button — startClaudeOAuthLogin / startChatGPTOAuthLogin in
    // ui/160-notifications.js).
    var loginProvider = isError ? _snackbarLoginProvider(entry.message) : null;
    var loginBtn = loginProvider
        ? '<button class="snackbar-action" onclick="snackbarLoginClick(\'' + loginProvider + '\')">' + t('Log in') + '</button>'
        : '';
    snackbar.innerHTML = '<span class="snackbar-message">' + escapeHtml(entry.message) + '</span>' + loginBtn + closeBtn;
    snackbar.className = 'snackbar show' + typeClass;

    if (snackbarTimeout) { clearTimeout(snackbarTimeout); snackbarTimeout = null; }

    // Don't auto-close errors or warnings - user must dismiss manually
    if (!entry.pinned) {
        snackbarTimeout = setTimeout(function() {
            snackbarTimeout = null;
            snackbar.classList.remove('show');
            currentSnackbar = null;
            drainSnackbarQueue();
        }, entry.duration || 3000);
    }
}

// Detect the OAuth auth-failure error strings emitted by background.js
// ('Not logged in to Claude. Click the login button.', 'Not logged in to
// ChatGPT. Use "Log in" in the model menu.', and the token-refresh variant
// 'Log in to ChatGPT again from the model menu.') so the error toast can
// offer the fix inline. Returns 'claude' | 'chatgpt' | null.
function _snackbarLoginProvider(message) {
    var m = String(message || '');
    if (/not logged in to claude|missing_client_attestation|interactive browser sign-in/i.test(m)) return 'claude';
    if (/not logged in to chatgpt|log in to chatgpt/i.test(m)) return 'chatgpt';
    return null;
}

// Log in action on a not-logged-in error toast — dismiss the toast (the user
// has acted on it) and start the matching OAuth login flow.
function snackbarLoginClick(provider) {
    dismissSnackbar();
    if (provider === 'claude' && typeof startClaudeOAuthLogin === 'function') startClaudeOAuthLogin();
    else if (provider === 'chatgpt' && typeof startChatGPTOAuthLogin === 'function') startChatGPTOAuthLogin();
}

// Render the next queued toast after a short beat so the outgoing toast gets to
// slide out (the .snackbar transition in 13-notifications.css is 0.3s).
function drainSnackbarQueue() {
    if (snackbarDrainTimer || !snackbarQueue.length) return;
    snackbarDrainTimer = setTimeout(function() {
        snackbarDrainTimer = null;
        var next = null;
        while (snackbarQueue.length) {
            var cand = snackbarQueue.shift();
            // Drop stale status toasts — a "Saving…" queued behind a pinned error
            // is noise once the user finally dismisses it. Pinned toasts never expire.
            if (!cand.pinned && (Date.now() - cand.at) > SNACKBAR_STALE_MS) continue;
            next = cand;
            break;
        }
        if (next) renderSnackbar(next);
    }, 320);
}

// CLEAR the toast surface. Every caller means "the toast on screen belongs to a
// context the user just left": newChat (170:670), selectChat (170:772),
// openChatFromHistory (050:380), retryLastCall / retryChat / continueAgent
// (020-api-messages.js:270/329/353) and the transport-countdown expiry
// (036-agent-event-handlers-page.js:477). So this must leave the bar EMPTY — which
// means killing the drain already in flight (it used to survive the hide and repaint
// a toast ~320ms later, on top of the freshly cleared context, and it also made the
// drainSnackbarQueue() call below a silent no-op via its own timer guard) and
// discarding what is queued behind it rather than promoting it into the new context.
// Unread pinned entries are logged, never dropped in silence.
// The X button does NOT come here — see dismissSnackbar().
function hideSnackbar() {
    var snackbar = document.getElementById('snackbar');
    if (snackbar) snackbar.classList.remove('show');
    if (snackbarTimeout) { clearTimeout(snackbarTimeout); snackbarTimeout = null; }
    if (snackbarDrainTimer) { clearTimeout(snackbarDrainTimer); snackbarDrainTimer = null; }
    for (var i = 0; i < snackbarQueue.length; i++) _warnDroppedSnackbar(snackbarQueue[i], 'toast area cleared');
    snackbarQueue = [];
    currentSnackbar = null;
    // Note: hideSnackbar only affects toasts — the approval card lives in its
    // own #approval-card element and is only hidden by its own dismiss/approve
    // paths (dismissApprovalNotification / approveFromNotification / etc).
}

// The X on a pinned error/warning. Unlike hideSnackbar this is the user saying "I
// have read this one", so the toasts queued BEHIND it get their turn: this is the
// only release valve for a queue held up by a pinned toast. A drain already in
// flight is deliberately left alone — drainSnackbarQueue's guard makes the call a
// no-op and the pending timer renders the same next entry (re-entrant safe).
function dismissSnackbar() {
    var snackbar = document.getElementById('snackbar');
    if (snackbar) snackbar.classList.remove('show');
    if (snackbarTimeout) { clearTimeout(snackbarTimeout); snackbarTimeout = null; }
    currentSnackbar = null;
    drainSnackbarQueue();
}

// Notification queue for tool approvals
var approvalNotificationQueue = [];
var isShowingApprovalNotification = false;
var currentApprovalNotification = null; // Track which notification is currently showing
var _dismissedApprovalKeys = {}; // chatId:approvalIndex -> true when the user X-ed the card (resurface watchdog skips these; cleared on chat navigation)

// Dedicated DOM element for the approval card (#approval-card in
// src/html/body.html). Separate from #snackbar so toasts, hideSnackbar and
// pinned error toasts can NEVER displace a pending approval prompt.
// Standalone ?widget= mounts replace the body, removing the template host.
// Recreate it lazily so both new prompts and the resurface watchdog can render.
function getApprovalCardEl() {
    var card = document.getElementById('approval-card');
    if (card || !document.body) return card;
    card = document.createElement('div');
    card.id = 'approval-card';
    card.className = 'approval-card';
    card.setAttribute('role', 'alertdialog');
    card.setAttribute('aria-live', 'assertive');
    card.setAttribute('aria-label', t('Tool permission required'));
    document.body.appendChild(card);
    return card;
}

// Get context labels (instance, repo) for tool approval notifications
function getToolContextLabels(args) {
    if (!args) return '';
    var badges = '';
    var activeShort = Platform.instanceUrl ? Platform.instanceUrl.replace(/^https?:\/\//, '').split('.')[0] : '';

    // ServiceNow instance badge (tools with table or instance args)
    if (args.table || args.instance) {
        if (args.instance) {
            var inst = args.instance;
            var short = inst.indexOf('.') !== -1 ? inst.replace(/^https?:\/\//, '').split('.')[0] : inst;
            badges += '<span class="notification-instance-badge' + (short !== activeShort ? ' other-instance' : '') + '">' + escapeHtml(short) + '</span>';
        } else if (activeShort) {
            badges += '<span class="notification-instance-badge">' + escapeHtml(activeShort) + '</span>';
        }
    }

    // GitHub repo badge (workspace tools)
    if (args.workspace || args.repo) {
        var repoName = args.repo || (args.workspace ? args.workspace.split('::')[0] : '');
        if (repoName) {
            badges += '<span class="notification-context-badge">' + escapeHtml(repoName) + '</span>';
        }
    }

    if (!badges) return '';
    return '<span class="notification-context-labels">' + badges + '</span>';
}

// Shared OS-notification rule (approval, finish, crash): send when the user is
// away right now — tab hidden, OR window unfocused (side panels stay
// document-visible on a window switch), OR the machine is idle/locked per
// chrome.idle (no input for OS_NOTIFY_IDLE_SECONDS, Chrome's 15 s minimum).
// Keep awake no longer forces notifications. Callers keep their own skips
// (sub-agent chats, paused, silent-hook runs, osNotify === false); the
// Silent/Notify/Sound mode gate stays in background.js.
function isUserAwayFromPanel() {
    if (typeof document === 'undefined' || !document) return false;
    return !!document.hidden || (typeof document.hasFocus === 'function' && !document.hasFocus());
}
// IDLE-15S: cached chrome.idle state so the rule stays synchronous. Seeded
// with queryState and kept current by onStateChanged (interval set to 15 s).
// Without chrome.idle (tests, offscreen host, other platforms, permission
// missing, no window.chrome) it stays 'active' and the rule falls back to hidden/unfocused.
// The detection interval is extension-wide, so this is the ONE chrome.idle
// user on the page: other features (app/060 Keep awake) subscribe through
// subscribeOsIdleState() instead of calling setDetectionInterval themselves.
var OS_NOTIFY_IDLE_SECONDS = 15;
var _osNotifyIdleState = 'active';
var _osIdleSubscribers = [];
function _setOsIdleState(state) {
    if (!state || state === _osNotifyIdleState) return;
    _osNotifyIdleState = state;
    for (var i = 0; i < _osIdleSubscribers.length; i++) {
        try { _osIdleSubscribers[i](state); } catch (e) {}
    }
}
function _initOsNotifyIdleDetection() {
    try {
        // Read via window.chrome (same object as the chrome global on the
        // page) so test harnesses can inject a stub through their fake window.
        var c = (typeof window !== 'undefined' && window) ? window.chrome : null;
        if (!c || !c.idle) return false;
        var idle = c.idle;
        if (typeof idle.setDetectionInterval === 'function') idle.setDetectionInterval(OS_NOTIFY_IDLE_SECONDS);
        if (idle.onStateChanged && typeof idle.onStateChanged.addListener === 'function') {
            idle.onStateChanged.addListener(_setOsIdleState);
        }
        if (typeof idle.queryState === 'function') {
            idle.queryState(OS_NOTIFY_IDLE_SECONDS, _setOsIdleState);
        }
        return true;
    } catch (e) { return false; }
}
var _osIdleAvailable = _initOsNotifyIdleDetection();
// Shared idle-state source. Returns false (nothing registered) when chrome.idle
// is unavailable so the caller keeps its own fallback; otherwise registers fn
// for every state change ('active' | 'idle' | 'locked') and returns true.
function subscribeOsIdleState(fn) {
    if (!_osIdleAvailable || typeof fn !== 'function') return false;
    _osIdleSubscribers.push(fn);
    return true;
}
function getOsIdleState() { return _osNotifyIdleState; }
function isMachineIdleOrLocked() {
    return _osNotifyIdleState === 'idle' || _osNotifyIdleState === 'locked';
}
function shouldSendOsNotification() {
    return isUserAwayFromPanel() || isMachineIdleOrLocked();
}

// IDLE-REPLAY: the rule above runs ONCE, at arrival. An approval or finish
// that lands while the user is present (panel visible + focused, idle < 15 s)
// gets no OS notification, and if the user then walks away it never does. On
// the transition to idle/locked (the same chrome.idle moment the Keep-awake
// popup appears) replay a targeted OS notification for each item that is
// still pending/unseen and was never OS-notified. Dedup across panels: every
// OS send stamps a per-item marker in localStorage (shared by all extension
// pages of this origin) and the replay skips stamped items, so N panels
// seeing the same idle event never fire N toasts. Approvals only replay from
// the PRIMARY copy (osEligible: opts.osNotify !== false at arrival), same as
// the arrival dedup. Mode (Silent/Notify/Sound) stays gated in background.js.
var OS_NOTIFIED_STORE_KEY = 'appagentOsNotified';
var OS_NOTIFIED_TTL_MS = 24 * 60 * 60 * 1000;
var OS_NOTIFIED_FINISH_SLACK_MS = 5000; // a finish marker covers a bell stamped within this window
// IDLE-REMIND: the replay above is once-per-item, so an approval that WAS
// OS-notified (user in another window at arrival) or that this panel only got
// as a fan-out copy (osEligible false) stayed silent when the Keep-awake popup
// appeared 15 s later with the approval still waiting behind it. On every
// transition to 'idle' (the popup moment) a still-pending approval now also
// gets ONE reminder notification (Sound mode = chime, gated in background.js).
// Dedup: a 'remind:<key>' marker in the shared store; panels seeing the SAME
// idle event fall inside the gap, while two distinct idle periods are always
// >= 15 s apart (chrome.idle minimum), so each idle period reminds once.
var OS_IDLE_REMIND_GAP_MS = 10000;
var _osNotifiedMem = {};
function _readOsNotifiedStore() {
    try {
        if (typeof localStorage === 'undefined' || !localStorage) return null;
        var raw = localStorage.getItem(OS_NOTIFIED_STORE_KEY);
        var o = raw ? JSON.parse(raw) : {};
        return (o && typeof o === 'object') ? o : {};
    } catch (e) { return null; }
}
function noteOsNotified(key) {
    if (!key) return;
    var now = Date.now();
    _osNotifiedMem[key] = now;
    var store = _readOsNotifiedStore();
    if (!store) return;
    store[key] = now;
    Object.keys(store).forEach(function(k) { if (!(now - store[k] < OS_NOTIFIED_TTL_MS)) delete store[k]; });
    try { localStorage.setItem(OS_NOTIFIED_STORE_KEY, JSON.stringify(store)); } catch (e) {}
}
function _osNotifiedAt(key) {
    var at = _osNotifiedMem[key] || 0;
    var store = _readOsNotifiedStore();
    if (store && store[key] > at) at = store[key];
    return at;
}
function _approvalOsKey(n) {
    return 'approval:' + n.chatId + ':' + (n.toolCallId || n.approvalIndex);
}
function _osChatTitle(chatId) {
    var c = (typeof chats === 'object' && chats) ? chats[chatId] : null;
    if (!c || !c.title) return t('Chat');
    return c.title === 'New Chat' ? t('New Chat') : c.title;
}
function pendingPromptOsItem(promptId, chatId) {
    var key = 'prompt:' + chatId + ':' + promptId;
    if (_osNotifiedAt(key)) return null;
    return { key: key, rank: 0, chatId: chatId, title: t('Input needed'), message: _osChatTitle(chatId) };
}
function notifyPendingPrompt(promptId, chatId) {
    // Blocking input needs attention even while focused; background gates mode.
    var item = pendingPromptOsItem(promptId, chatId);
    if (item) dispatchOsItem(item);
}
var _osSending = new Set();
function dispatchOsItem(it) {
    if (_osSending.has(it.key)) return false;
    // A separate short lease covers sibling panels before Chrome replies.
    // Never use the delivery store for reservations; abandoned leases expire.
    var lease = 'appagentOsSending:' + it.key;
    var token = (Date.now() + 30000) + ':' + Math.random();
    try {
        if (parseInt(localStorage.getItem(lease), 10) > Date.now()) return false;
        localStorage.setItem(lease, token);
        if (localStorage.getItem(lease) !== token) return false;
    } catch (ignore) {} // storage unavailable: page-local guard still applies
    _osSending.add(it.key);
    function settle(reply) {
        try { return recordDelivery(reply); }
        finally {
            _osSending.delete(it.key);
            try {
                if (localStorage.getItem(lease) === token) localStorage.removeItem(lease);
            } catch (ignore) {}
        }
    }
    function recordDelivery(reply) {
        // Silent is a preference, not delivery. Recheck mode on later replay.
        if (reply && reply.status === 'silent') return false;
        if (!reply || reply.status !== 'created') return false;
        noteOsNotified(it.key);
        if (it.remindKey) noteOsNotified(it.remindKey);
        if (it.entry && it.entry.osEligible) it.entry.osNotified = true;
        return true;
    }
    try {
        var result = Platform.sendNotification({ title: it.title, message: it.message, chatId: it.chatId });
        if (!result || typeof result.then !== 'function') return settle(result);
        Promise.resolve(result).then(settle, function() { settle(null); });
        return true; // dispatch count, not delivery count
    } catch (err) { return settle(null); }
}
function replayMissedOsNotifications(opts) {
    var remind = !!(opts && opts.remind);
    var items = [];
    try {
        var pending = Array.isArray(currentApprovalNotification) ? currentApprovalNotification.slice() : [];
        pending = pending.concat(approvalNotificationQueue);
        var seenKeys = {};
        pending.forEach(function(n) {
            if (!n) return;
            if (_dismissedApprovalKeys[n.chatId + ':' + n.approvalIndex]) return;
            var key = _approvalOsKey(n);
            if (seenKeys[key]) return;
            seenKeys[key] = true;
            var missed = n.osEligible && !n.osNotified;
            if (missed && _osNotifiedAt(key)) { n.osNotified = true; missed = false; }
            if (!missed) {
                // IDLE-REMIND: already notified / fan-out copy -> reminder only.
                if (!remind) return;
                if (Date.now() - _osNotifiedAt('remind:' + key) < OS_IDLE_REMIND_GAP_MS) return;
            }
            items.push({ key: key, remindKey: 'remind:' + key, rank: 0, chatId: n.chatId, entry: n,
                title: t('Tool needs approval'),
                message: (n.statusMessage || t(n.toolName)) + ' — ' + (n.chatTitle === 'New Chat' ? t('New Chat') : n.chatTitle) });
        });
    } catch (e) {}
    try {
        if (typeof pendingPromptResolvers !== 'undefined') {
            Object.keys(pendingPromptResolvers).forEach(function(id) {
                var chatId = pendingPromptResolvers[id].osChatId;
                var item = chatId && pendingPromptOsItem(id, chatId);
                if (item) items.push(item);
            });
        }
    } catch (e) {}
    try {
        var bells = (typeof listUnseenFinishedChats === 'function') ? listUnseenFinishedChats() : [];
        bells.forEach(function(b) {
            var key = 'finish:' + b.chatId;
            if (_osNotifiedAt(key) >= (b.at || 0) - OS_NOTIFIED_FINISH_SLACK_MS) return;
            items.push({ key: key, rank: b.hasError ? 1 : 2, chatId: b.chatId,
                title: b.hasError ? t('Agent stopped — error') : t('Agent finished'),
                message: _osChatTitle(b.chatId) });
        });
    } catch (e) {}
    if (!items.length) return 0;
    items.sort(function(a, b) { return a.rank - b.rank; });
    var dispatched = 0;
    items.forEach(function(it) {
        if (dispatchOsItem(it)) dispatched++;
    });
    return dispatched;
}
subscribeOsIdleState(function(state) {
    // 'idle' = the Keep-awake popup moment: also remind about approvals still
    // waiting (IDLE-REMIND). 'locked' only replays never-notified items.
    if (state === 'idle' || state === 'locked') replayMissedOsNotifications({ remind: state === 'idle' });
});

// Blocking approvals require attention even on a focused panel.
function notifyPrimaryApproval(n) {
    if (!n.osEligible || n.osNotified) return;
    var key = _approvalOsKey(n);
    if (_osNotifiedAt(key)) { n.osNotified = true; return; }
    dispatchOsItem({ key: key, entry: n, chatId: n.chatId,
        title: t('Tool needs approval'),
        message: (n.statusMessage || t(n.toolName)) + ' — ' + (n.chatTitle === 'New Chat' ? t('New Chat') : n.chatTitle) });
}

// Show notification for tool approval with action button to go to the chat
function showApprovalNotification(chatTitle, toolName, chatId, statusMessage, approvalIndex, args, opts) {
    // Check if this approval is already in the queue or currently showing
    var alreadyQueued = approvalNotificationQueue.some(function(n) {
        return n.chatId === chatId && n.approvalIndex === approvalIndex;
    });
    var alreadyShowing = Array.isArray(currentApprovalNotification) &&
        currentApprovalNotification.some(function(n) {
            return n.chatId === chatId && n.approvalIndex === approvalIndex;
        });
    if (alreadyQueued || alreadyShowing) {
        // Only the first promotion of a secondary copy triggers delivery.
        if (!(opts && opts.osNotify === false)) {
            approvalNotificationQueue.concat(Array.isArray(currentApprovalNotification) ? currentApprovalNotification : []).forEach(function(n) {
                if (n.chatId === chatId && n.approvalIndex === approvalIndex && !n.osEligible) {
                    n.osEligible = true;
                    notifyPrimaryApproval(n);
                }
            });
        }
        return;
    }

    // PR776-FIX: stamp the approval row's toolCallId on the notification at
    // queue time. A snapshot merge can SHIFT row indexes after a card is
    // queued, so the approvalSettled purge (app/036-agent-event-handlers-
    // page.js) matches primarily by toolCallId and only falls back to
    // approvalIndex for entries without one. Derived here — the single
    // creation site of queue entries — because not every caller (ui/160,
    // ui/225) has the approval row handy.
    var toolCallId = null;
    try {
        var apChat = (typeof chats === 'object' && chats) ? chats[chatId] : null;
        var apRow = (apChat && Array.isArray(apChat.messages)) ? apChat.messages[approvalIndex] : null;
        if (apRow && apRow.role === 'approval' && apRow.toolCallId) toolCallId = apRow.toolCallId;
    } catch (eTci) { toolCallId = null; }
    var newNotification = { chatTitle: chatTitle, toolName: toolName, chatId: chatId, statusMessage: statusMessage, approvalIndex: approvalIndex, toolCallId: toolCallId, args: args,
        osEligible: !(opts && opts.osNotify === false), osNotified: false };

    notifyPrimaryApproval(newNotification);
    if (document.hidden) {
        // Flash the tab title until the approval is handled or the tab
        // becomes visible (ui/225-approval-attention.js). Hidden tabs only.
        if (typeof startApprovalTitleFlash === 'function') { try { startApprovalTitleFlash(); } catch (e) {} }
    }

    if (!isShowingApprovalNotification) {
        // No notification showing, start fresh
        approvalNotificationQueue.push(newNotification);
        showNextApprovalNotification();
    } else if (Array.isArray(currentApprovalNotification) && currentApprovalNotification.length > 0 && currentApprovalNotification[0].chatId === chatId) {
        // Current notification is for the SAME chat - add to it and re-render in batch mode
        currentApprovalNotification.push(newNotification);
        rerenderCurrentNotification();
    } else {
        // Different chat - add to queue and update badge
        approvalNotificationQueue.push(newNotification);
        updateNotificationQueueBadge();
    }
}

// Re-render the current notification (used when adding more tools from same chat)
function rerenderCurrentNotification() {
    if (!Array.isArray(currentApprovalNotification) || currentApprovalNotification.length === 0) return;

    var card = getApprovalCardEl();
    if (!card) return;

    _renderApprovalCard(card, currentApprovalNotification);
}


// ---- Approval popup (Option D): split buttons, "…with message" compose, per-row notes ----
// State survives re-renders. compose: {chatId, scope:'single'|'bulk', idx, action, text};
// notes: {'chatId:idx': text} (key present = note input open); menu: {chatId, scope, action}.
var _approvalUi = { compose: null, notes: {}, menu: null };

function _approvalNoteKey(chatId, idx) { return chatId + ':' + idx; }
function _approvalHas(obj, k) { return Object.prototype.hasOwnProperty.call(obj, k); }

// Reconcile UI state with the card about to render (single <-> grouped transitions).
function _approvalReconcile(chatId, list) {
    var ui = _approvalUi;
    var idxs = list.map(function(n) { return n.approvalIndex; });
    var c = ui.compose;
    if (c && c.chatId !== chatId) { ui.compose = c = null; }
    if (c) {
        if (list.length > 1 && c.scope === 'single') {
            if (idxs.indexOf(c.idx) !== -1 && c.text) ui.notes[_approvalNoteKey(chatId, c.idx)] = c.text;
            ui.compose = null;
        } else if (list.length === 1 && c.scope === 'bulk') {
            ui.compose = { chatId: chatId, scope: 'single', idx: idxs[0], action: c.action, text: c.text || '' };
        } else if (c.scope === 'single' && idxs.indexOf(c.idx) === -1) {
            ui.compose = null;
        }
    }
    if (list.length === 1) {
        var k = _approvalNoteKey(chatId, idxs[0]);
        if (_approvalHas(ui.notes, k)) {
            var note = String(ui.notes[k] || '');
            delete ui.notes[k];
            if (note.trim()) {
                if (ui.compose) ui.compose.text = note + (ui.compose.text ? '\n' + ui.compose.text : '');
                else ui.compose = { chatId: chatId, scope: 'single', idx: idxs[0], action: 'allow', text: note };
            }
        }
    }
    var m = ui.menu;
    if (m && (m.chatId !== chatId || (m.scope === 'single') !== (list.length === 1) || ui.compose)) ui.menu = null;
}

function _approvalSplit(scope, action, mainHtml, open) {
    var menuHtml = '';
    if (open) {
        // Built lazily: menu items only exist in the DOM while the menu is open.
        var defs = action === 'allow' ? [['compose', 'allow', t('Allow with message…')], ['auto', 'auto', t('Always allow')]]
            : action === 'session' ? [['compose', 'session', t('This Chat with message…')]]
            : [['compose', 'deny', t('Deny with reason…')], ['stop', 'deny', t('Deny & stop task')]];
        menuHtml = '<div class="approval-split-menu" role="menu">' + defs.map(function(d) {
            return '<button type="button" class="approval-menu-item ' + d[1] + '" role="menuitem" data-approval-menu-item="' + d[0] + '" data-approval-scope="' + scope + '" data-approval-action="' + action + '">' + escapeHtml(d[2]) + '</button>';
        }).join('') + '</div>';
    }
    return '<div class="approval-split' + (open ? ' open' : '') + '">' + mainHtml +
        '<button type="button" class="tool-approval-btn ' + action + ' approval-split-caret" data-approval-caret="' + action + '" data-approval-scope="' + scope + '" aria-haspopup="menu" aria-expanded="' + (open ? 'true' : 'false') + '" aria-label="' + escapeHtml(t('More options')) + '" title="' + escapeHtml(t('More options')) + '">▾</button>' +
        menuHtml + '</div>';
}

function _approvalComposeHtml(c) {
    var ph = c.action === 'deny' ? t('Reason for denying…') : t('Message to the agent…');
    return '<div class="approval-compose' + (c.scope === 'bulk' ? ' approval-compose-bulk' : '') + '">' +
        '<textarea class="approval-compose-input" data-approval-compose="1" rows="2" placeholder="' + escapeHtml(ph) + '" aria-label="' + escapeHtml(ph) + '">' + escapeHtml(c.text || '') + '</textarea>' +
        '<div class="approval-compose-hint">' + escapeHtml(t('Enter to send, Shift+Enter for a new line, Esc to cancel')) + '</div>' +
        '</div>';
}

function _approvalComposeBar(c) {
    var label = c.action === 'deny' ? t('Send & deny') : c.action === 'session' ? t('Send & allow for this chat') : t('Send & allow');
    var icon = c.action === 'deny' ? UI_ICONS.close : c.action === 'session' ? UI_ICONS.clock : UI_ICONS.check;
    return '<button type="button" class="tool-approval-btn" data-approval-compose-cancel="1">' + escapeHtml(t('Cancel')) + '</button>' +
        '<button type="button" class="tool-approval-btn ' + c.action + '" data-approval-compose-send="1">' + icon + escapeHtml(label) + '</button>';
}

function _approvalSaveFocus(card) {
    var el = document.activeElement;
    if (!el || !card.contains(el) || !el.hasAttribute) return null;
    var f = { s: null, e: null, idx: null, kind: null };
    if (el.hasAttribute('data-approval-compose')) { f.kind = 'compose'; f.idx = _approvalUi.compose ? _approvalUi.compose.idx : null; }
    else if (el.hasAttribute('data-approval-note')) { f.kind = 'note'; f.idx = el.getAttribute('data-approval-note'); }
    else return null;
    try { f.s = el.selectionStart; f.e = el.selectionEnd; } catch (_) {}
    return f;
}

function _approvalRestoreFocus(card, f) {
    if (!f) return;
    var noteSel = f.idx != null ? '[data-approval-note="' + f.idx + '"]' : null;
    var el = f.kind === 'compose' ? (card.querySelector('[data-approval-compose]') || (noteSel && card.querySelector(noteSel)))
        : ((noteSel && card.querySelector(noteSel)) || card.querySelector('[data-approval-compose]'));
    if (!el) return;
    try { el.focus(); } catch (_) {}
    try {
        var n = el.value.length;
        el.setSelectionRange(f.s != null ? Math.min(f.s, n) : n, f.e != null ? Math.min(f.e, n) : n);
    } catch (_) {}
}

// Shared renderer for rerenderCurrentNotification / showNextApprovalNotification.
function _renderApprovalCard(card, list, opts) {
    var chatNotifications = list;
    var chatId = chatNotifications[0].chatId;
    var firstNotification = chatNotifications[0];
    var isCurrentChat = chatId === currentChatId;
    var cjs = escapeJsString(chatId);

    _approvalReconcile(chatId, chatNotifications);
    var ui = _approvalUi;
    var compose = ui.compose;
    var menu = ui.menu;
    var menuOpen = false;
    var focusState = _approvalSaveFocus(card);
    var wasExpanded = !!(opts && opts.keepExpanded && card.classList && card.classList.contains('notification-expanded'));
    // UI-state re-renders rebuild innerHTML; remember each Parameters panel's
    // open / data-auto-opened state so menus, compose, notes and Esc don't collapse it.
    var paramsState = null;
    if (opts && opts.keepExpanded && card.querySelectorAll) {
        paramsState = Array.prototype.map.call(card.querySelectorAll('.notification-params'), function(d) {
            return { open: !!d.open, auto: d.hasAttribute('data-auto-opened') };
        });
    }

    // Count remaining notifications from OTHER chats
    var otherChatsCount = approvalNotificationQueue.length;
    var queueBadge = otherChatsCount > 0 ? '<span class="notification-queue-badge">' + tn(otherChatsCount, '+{count} from other chats', '+{count} from other chats') + '</span>' : '';

    var bodyHtml = '';
    var actionsHtml = '';
    var composeHtml = '';
    var goToChatHtml = isCurrentChat ? '' : '<button class="tool-approval-btn" onclick="goToApprovalChat(\'' + escapeJsString(chatId) + '\')">' + UI_ICONS.chat + t('Go to chat') + '</button>';

    if (chatNotifications.length === 1) {
        // Single notification: show full buttons with expandable params
        var notification = chatNotifications[0];
        var contextLabels = getToolContextLabels(notification.args);
        var statusLine = notification.statusMessage
            ? '<div class="notification-status">' + _approvalLinkifyText(notification.statusMessage) + '</div>'
            : '';

        var paramsHtml = '';
        if (notification.args) {
            var argsStr = typeof notification.args === 'string' ? notification.args : JSON.stringify(notification.args, null, 2);
            paramsHtml = '<details class="notification-params">' +
                '<summary class="notification-params-toggle">' + UI_ICONS.code + ' ' + t('Parameters') + '</summary>' +
                '<div class="notification-params-content"><pre>' + linkifyApprovalParamsHtml(formatJsonPretty(argsStr)) + '</pre></div>' +
                '</details>';
        }

        bodyHtml =
            contextLabels + (isCurrentChat ? '<span class="notification-message">' + t('The agent wants to run {tool}', { tool: '<strong>' + escapeHtml(t(notification.toolName)) + '</strong>' }) + '</span>' : '<span class="notification-message">' + t('{chat} wants to run {tool}', { chat: '<strong>' + escapeHtml(notification.chatTitle === 'New Chat' ? t('New Chat') : notification.chatTitle) + '</strong>', tool: '<strong>' + escapeHtml(t(notification.toolName)) + '</strong>' }) + '</span>') +
            statusLine +
            paramsHtml;

        if (compose && compose.scope === 'single') {
            composeHtml = _approvalComposeHtml(compose);
            actionsHtml = _approvalComposeBar(compose) + goToChatHtml;
        } else {
            var mOpen = function(a) { var o = !!(menu && menu.scope === 'single' && menu.action === a); if (o) menuOpen = true; return o; };
            actionsHtml =
                _approvalSplit('single', 'allow', '<button class="tool-approval-btn allow" onclick="approveFromNotification(' + notification.approvalIndex + ', \'' + escapeJsString(chatId) + '\', \'allow\')">' + UI_ICONS.check + t('Allow') + '</button>', mOpen('allow')) +
                _approvalSplit('single', 'session', '<button class="tool-approval-btn session" onclick="approveFromNotification(' + notification.approvalIndex + ', \'' + escapeJsString(chatId) + '\', \'session\')" title="' + escapeHtml(t('Allow for this chat (and its sub-agents)')) + '">' + UI_ICONS.clock + t('This Chat') + '</button>', mOpen('session')) +
                _approvalSplit('single', 'deny', '<button class="tool-approval-btn deny" onclick="approveFromNotification(' + notification.approvalIndex + ', \'' + escapeJsString(chatId) + '\', \'deny\')">' + UI_ICONS.close + t('Deny') + '</button>', mOpen('deny')) +
                goToChatHtml;
        }
    } else {
        // Multiple notifications: show grouped format with expandable params for each
        var toolsHtml = '';
        var approvalIndices = [];
        for (var j = 0; j < chatNotifications.length; j++) {
            var notif = chatNotifications[j];
            approvalIndices.push(notif.approvalIndex);
            var rowStatus = notif.statusMessage
                ? '<div class="notification-tool-status">' + _approvalLinkifyText(notif.statusMessage) + '</div>'
                : '';

            var rowParams = '';
            if (notif.args) {
                var rowArgs = typeof notif.args === 'string' ? notif.args : JSON.stringify(notif.args, null, 2);
                rowParams = '<details class="notification-params notification-params-compact">' +
                    '<summary class="notification-params-toggle">' + UI_ICONS.code + '</summary>' +
                    '<div class="notification-params-content"><pre>' + linkifyApprovalParamsHtml(formatJsonPretty(rowArgs)) + '</pre></div>' +
                    '</details>';
            }

            var noteKey = _approvalNoteKey(chatId, notif.approvalIndex);
            var hasNote = _approvalHas(ui.notes, noteKey);
            toolsHtml +=
                '<div class="notification-tool-item' + (hasNote ? ' has-note' : '') + '">' +
                    '<div class="notification-tool-info">' +
                        getToolContextLabels(notif.args) + '<strong>' + escapeHtml(t(notif.toolName)) + '</strong>' +
                        rowStatus +
                    '</div>' +
                    '<div class="notification-tool-actions">' +
                        rowParams +
                        '<button type="button" class="tool-approval-btn approval-note-toggle' + (hasNote ? ' active' : '') + '" data-approval-note-toggle="' + notif.approvalIndex + '" aria-pressed="' + (hasNote ? 'true' : 'false') + '" aria-label="' + escapeHtml(t('Add a note')) + '" title="' + escapeHtml(t('Add a note')) + '">✎</button>' +
                        '<button class="tool-approval-btn allow" onclick="approveFromNotification(' + notif.approvalIndex + ', \'' + escapeJsString(chatId) + '\', \'allow\')">' + UI_ICONS.check + '</button>' +
                        '<button class="tool-approval-btn session" onclick="approveFromNotification(' + notif.approvalIndex + ', \'' + escapeJsString(chatId) + '\', \'session\')" title="' + escapeHtml(t('Allow for this chat (and its sub-agents)')) + '">' + UI_ICONS.clock + '</button>' +
                        '<button class="tool-approval-btn deny" onclick="approveFromNotification(' + notif.approvalIndex + ', \'' + escapeJsString(chatId) + '\', \'deny\')">' + UI_ICONS.close + '</button>' +
                    '</div>' +
                    (hasNote ? '<input type="text" class="approval-note-input" data-approval-note="' + notif.approvalIndex + '" value="' + escapeHtml(ui.notes[noteKey] || '') + '" placeholder="' + escapeHtml(t('Note for this call…')) + '" aria-label="' + escapeHtml(t('Note for this call…')) + '">' : '') +
                '</div>';
        }

        var indicesJson = JSON.stringify(approvalIndices).replace(/"/g, '&quot;');
        var bulkActionsHtml;
        if (compose && compose.scope === 'bulk') {
            bulkActionsHtml = _approvalComposeHtml(compose) +
                '<div class="notification-bulk-actions">' + _approvalComposeBar(compose) + '</div>';
        } else {
            var bOpen = function(a) { var o = !!(menu && menu.scope === 'bulk' && menu.action === a); if (o) menuOpen = true; return o; };
            bulkActionsHtml =
                '<div class="notification-bulk-actions">' +
                    _approvalSplit('bulk', 'allow', '<button class="tool-approval-btn allow" onclick="approveAllFromNotification(' + indicesJson + ', \'' + escapeJsString(chatId) + '\', \'allow\')">' + UI_ICONS.check + t('Allow All ({count})', { count: chatNotifications.length }) + '</button>', bOpen('allow')) +
                    _approvalSplit('bulk', 'session', '<button class="tool-approval-btn session" onclick="approveAllFromNotification(' + indicesJson + ', \'' + escapeJsString(chatId) + '\', \'session\')" title="' + escapeHtml(t('Allow all for this chat (and its sub-agents)')) + '">' + UI_ICONS.clock + t('All This Chat') + '</button>', bOpen('session')) +
                    _approvalSplit('bulk', 'deny', '<button class="tool-approval-btn deny" onclick="approveAllFromNotification(' + indicesJson + ', \'' + escapeJsString(chatId) + '\', \'deny\')">' + UI_ICONS.close + t('Deny All') + '</button>', bOpen('deny')) +
                '</div>';
        }

        bodyHtml =
            (isCurrentChat ? '<span class="notification-message">' + t('The agent wants to run:') + '</span>' : '<span class="notification-message">' + t('{chat} wants to run:', { chat: '<strong>' + escapeHtml(firstNotification.chatTitle === 'New Chat' ? t('New Chat') : firstNotification.chatTitle) + '</strong>' }) + '</span>') +
            '<div class="notification-tools-list">' + toolsHtml + '</div>' +
            bulkActionsHtml;

        actionsHtml = goToChatHtml;
    }

    var expandBtn = '<button class="notification-expand" onclick="toggleNotificationExpand()" title="' + escapeHtml(t('Expand')) + '">' + UI_ICONS.expand + '</button>';
    card.innerHTML =
        '<div class="notification-header">' +
            '<span class="notification-icon">' + UI_ICONS.bell + '</span>' +
            '<span class="notification-title">' + t('Permission Required') + '</span>' +
            queueBadge +
            expandBtn +
            '<button class="notification-close" onclick="dismissApprovalNotification()" aria-label="' + escapeHtml(t('Dismiss')) + '">' + UI_ICONS.close + '</button>' +
        '</div>' +
        '<div class="notification-body">' + bodyHtml + '</div>' +
        composeHtml +
        (actionsHtml ? '<div class="notification-actions">' + actionsHtml + '</div>' : '');
    // A fresh card drops any notification-expanded state from a previous card;
    // UI-state re-renders (menus, compose, notes) keep it.
    card.className = 'approval-card show' + (wasExpanded ? ' notification-expanded' : '') + (menuOpen ? ' approval-menu-open' : '');
    if (paramsState && paramsState.length) {
        var newParams = card.querySelectorAll('.notification-params');
        // Only re-apply onto the same card shape (same panel count).
        if (newParams.length === paramsState.length) {
            for (var pi = 0; pi < newParams.length; pi++) {
                if (paramsState[pi].open) newParams[pi].open = true;
                if (paramsState[pi].auto) newParams[pi].setAttribute('data-auto-opened', '1');
            }
        }
    }
    _approvalRestoreFocus(card, focusState);
}

function _approvalCtx() {
    var list = Array.isArray(currentApprovalNotification) ? currentApprovalNotification : [];
    if (!list.length) return null;
    return { chatId: list[0].chatId, list: list, indices: list.map(function(n) { return n.approvalIndex; }) };
}

function _approvalRerenderUi() {
    var card = getApprovalCardEl();
    if (!card || !_approvalCtx()) return;
    _renderApprovalCard(card, currentApprovalNotification, { keepExpanded: true });
}

function _approvalFocusField(sel) {
    var card = getApprovalCardEl();
    var el = card && card.querySelector(sel);
    if (!el) return;
    try { el.focus(); } catch (_) {}
    try { var n = (el.value || '').length; el.setSelectionRange(n, n); } catch (_) {}
}

function _approvalSendCompose() {
    var ctx = _approvalCtx();
    var c = _approvalUi.compose;
    if (!ctx || !c || c.chatId !== ctx.chatId) return;
    var text = String(c.text || '').trim();
    _approvalUi.compose = null;
    _approvalUi.menu = null;
    var extra = text ? { userMessage: text } : null;
    // Bulk: extra undefined (no text) still collects open row notes.
    if (c.scope === 'bulk') return approveAllFromNotification(ctx.indices, ctx.chatId, c.action, extra || undefined);
    return approveFromNotification(c.idx, ctx.chatId, c.action, extra);
}

// ---- Clickable URLs (+ copy icon) inside the approval-card parameter preview ----
// Only http(s) is ever linkified; quotes/brackets/whitespace end a URL so a
// JSON-stringified "https://x" is detected without its quotes, and trailing
// sentence punctuation is stripped.
var _APPROVAL_URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;
var _approvalParamCopied = { url: null, until: 0 };
function _approvalCleanUrl(raw) {
    var url = String(raw || '').replace(/[),.;:!?'"\]}>]+$/, '');
    // Keep a closing paren that balances one inside the URL (e.g. wiki links).
    var tail = String(raw || '').slice(url.length);
    if (tail.charAt(0) === ')' && (url.split('(').length - 1) > (url.split(')').length - 1)) url += ')';
    try {
        var u = new URL(url);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    } catch (e) { return null; }
    return url;
}
// Plain text -> escaped HTML with http(s) URLs as anchor + copy button.
// Also used for the card's description box (notification.statusMessage).
function _approvalLinkifyText(text) {
    var s = String(text == null ? '' : text);
    var out = '', last = 0, m;
    _APPROVAL_URL_RE.lastIndex = 0;
    while ((m = _APPROVAL_URL_RE.exec(s)) !== null) {
        var url = _approvalCleanUrl(m[0]);
        if (!url) continue;
        out += escapeHtml(s.slice(last, m.index)) + _approvalLinkHtml(url);
        last = m.index + url.length;
        _APPROVAL_URL_RE.lastIndex = last;
    }
    return out + escapeHtml(s.slice(last));
}
function _approvalLinkHtml(url) {
    var e = escapeHtml(url);
    var copied = _approvalParamCopied.url === url && Date.now() < _approvalParamCopied.until;
    var label = escapeHtml(t(copied ? 'Copied' : 'Copy'));
    return '<a class="approval-param-link" href="' + e + '" target="_blank" rel="noopener noreferrer" data-approval-link="1">' + e + '</a>' +
        '<button type="button" class="approval-param-copy' + (copied ? ' copied' : '') + '" data-approval-copy="' + e + '" title="' + label + '" aria-label="' + label + '">' +
        (copied ? UI_ICONS.check : UI_ICONS.copy) + '</button>';
}
function _approvalDecodeEntities(s) {
    return s.replace(/&(amp|lt|gt|quot|#39|#039|#x27);/g, function(_, n) {
        return n === 'amp' ? '&' : n === 'lt' ? '<' : n === 'gt' ? '>' : n === 'quot' ? '"' : "'";
    });
}
// Linkify the text nodes of already-escaped params HTML (formatJsonPretty output);
// tags are left untouched, text is decoded, linkified and re-escaped.
function linkifyApprovalParamsHtml(html) {
    if (html == null) return '';
    // Text inside a hidden .json-collapsed preview is truncated at 77 chars + '...'
    // (formatJsonValue), so a link there would point at a cut-off URL: skip it.
    var skipDepth = 0;
    return String(html).split(/(<[^>]*>)/).map(function(part) {
        if (!part) return part;
        if (part.charAt(0) === '<') {
            if (skipDepth > 0) {
                if (/^<span\b/i.test(part)) skipDepth++;
                else if (/^<\/span\s*>/i.test(part)) skipDepth--;
            } else if (/^<span\b[^>]*\bclass="[^"]*\bjson-collapsed\b/i.test(part)) skipDepth = 1;
            return part;
        }
        if (skipDepth > 0 || !/https?:\/\//i.test(part)) return part;
        return _approvalLinkifyText(_approvalDecodeEntities(part));
    }).join('');
}
function _approvalCopyUrl(btn, url) {
    var done = function(ok) {
        if (!ok) { if (typeof showSnackbar === 'function') showSnackbar(t('Copy failed'), 'error'); return; }
        _approvalParamCopied = { url: url, until: Date.now() + 1500 };
        var l = t('Copied');
        btn.classList.add('copied'); btn.innerHTML = UI_ICONS.check;
        btn.setAttribute('title', l); btn.setAttribute('aria-label', l);
        // The click also closed an open ▾ menu (re-render): paint the new button.
        if (btn.isConnected === false) _approvalRerenderUi();
        setTimeout(function() {
            if (_approvalParamCopied.url === url) _approvalParamCopied = { url: null, until: 0 };
            var lc = t('Copy');
            document.querySelectorAll('.approval-param-copy.copied').forEach(function(b) {
                if (b.getAttribute('data-approval-copy') !== url) return;
                b.classList.remove('copied'); b.innerHTML = UI_ICONS.copy;
                b.setAttribute('title', lc); b.setAttribute('aria-label', lc);
            });
        }, 1500);
    };
    try {
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(function() { done(true); }, function() { done(false); });
        else done(false);
    } catch (e) { done(false); }
}
// Handle link/copy clicks inside the card; returns true when consumed (never approves/denies/closes).
function _approvalHandleParamLinkClick(e, tgt) {
    var cp = tgt.closest('[data-approval-copy]');
    if (cp) {
        e.preventDefault(); e.stopPropagation();
        _approvalCopyUrl(cp, cp.getAttribute('data-approval-copy'));
        return true;
    }
    if (tgt.closest('[data-approval-link]')) { e.stopPropagation(); return true; } // native target=_blank navigation
    return false;
}

document.addEventListener('click', function(e) {
    var tgt = e.target;
    if (!tgt || !tgt.closest) return;
    var ui = _approvalUi;
    var card = getApprovalCardEl();
    var inCard = !!(card && card.contains(tgt));
    if (inCard && _approvalHandleParamLinkClick(e, tgt)) {
        // A link/copy click is consumed, but still closes an open ▾ menu.
        if (ui.menu) { ui.menu = null; _approvalRerenderUi(); }
        return;
    }
    if (ui.menu && !tgt.closest('.approval-split')) {
        ui.menu = null;
        _approvalRerenderUi();
        if (!inCard) return;
    }
    if (!inCard) return;
    var ctx = _approvalCtx();
    if (!ctx) return;
    var el = tgt.closest('[data-approval-caret]');
    if (el) {
        var act = el.getAttribute('data-approval-caret');
        var scope = el.getAttribute('data-approval-scope');
        var same = !!(ui.menu && ui.menu.action === act && ui.menu.scope === scope);
        ui.menu = same ? null : { chatId: ctx.chatId, scope: scope, action: act };
        _approvalRerenderUi();
        // Keyboard activation (detail 0) moves focus into the menu; mouse keeps page focus.
        if (!same && e.detail === 0) _approvalFocusField('.approval-split.open .approval-menu-item');
        return;
    }
    el = tgt.closest('[data-approval-menu-item]');
    if (el) {
        var kind = el.getAttribute('data-approval-menu-item');
        var mAct = el.getAttribute('data-approval-action');
        var mScope = el.getAttribute('data-approval-scope');
        ui.menu = null;
        if (kind === 'compose') {
            ui.compose = { chatId: ctx.chatId, scope: mScope, idx: mScope === 'single' ? ctx.indices[0] : null, action: mAct, text: '' };
            _approvalRerenderUi();
            _approvalFocusField('[data-approval-compose]');
        } else if (kind === 'auto') {
            if (mScope === 'bulk') approveAllFromNotification(ctx.indices, ctx.chatId, 'auto');
            else approveFromNotification(ctx.indices[0], ctx.chatId, 'auto');
        } else if (kind === 'stop') {
            if (mScope === 'bulk') approveAllFromNotification(ctx.indices, ctx.chatId, 'deny', { userIntent: 'stop' });
            else approveFromNotification(ctx.indices[0], ctx.chatId, 'deny', { userIntent: 'stop' });
        }
        return;
    }
    if (tgt.closest('[data-approval-compose-cancel]')) { ui.compose = null; _approvalRerenderUi(); return; }
    if (tgt.closest('[data-approval-compose-send]')) { _approvalSendCompose(); return; }
    el = tgt.closest('[data-approval-note-toggle]');
    if (el) {
        var nIdx = el.getAttribute('data-approval-note-toggle');
        var nKey = _approvalNoteKey(ctx.chatId, nIdx);
        var wasOpen = _approvalHas(ui.notes, nKey);
        if (wasOpen) delete ui.notes[nKey]; else ui.notes[nKey] = '';
        _approvalRerenderUi();
        if (!wasOpen) _approvalFocusField('[data-approval-note="' + nIdx + '"]');
    }
});

document.addEventListener('input', function(e) {
    var el = e.target;
    if (!el || !el.hasAttribute) return;
    if (el.hasAttribute('data-approval-compose')) {
        if (_approvalUi.compose) _approvalUi.compose.text = el.value;
    } else if (el.hasAttribute('data-approval-note')) {
        var ctx = _approvalCtx();
        if (ctx) _approvalUi.notes[_approvalNoteKey(ctx.chatId, el.getAttribute('data-approval-note'))] = el.value;
    }
});

document.addEventListener('keydown', function(e) {
    var el = e.target;
    var ui = _approvalUi;
    var isEl = !!(el && el.hasAttribute);
    if (isEl && el.hasAttribute('data-approval-compose')) {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            if (ui.compose) ui.compose.text = el.value;
            _approvalSendCompose();
            return;
        }
        if (e.key === 'Escape') {
            e.preventDefault(); e.stopPropagation();
            ui.compose = null;
            _approvalRerenderUi();
            return;
        }
    }
    if (isEl && el.hasAttribute('data-approval-note') && e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation();
        var ctx = _approvalCtx();
        if (ctx) delete ui.notes[_approvalNoteKey(ctx.chatId, el.getAttribute('data-approval-note'))];
        _approvalRerenderUi();
        return;
    }
    if (e.key === 'Escape' && ui.menu) {
        e.preventDefault(); e.stopPropagation();
        ui.menu = null;
        _approvalRerenderUi();
    }
}, true);

function toggleNotificationExpand() {
    var card = getApprovalCardEl();
    if (!card) return;
    var expanded = card.classList.toggle('notification-expanded');
    var btn = card.querySelector('.notification-expand');
    if (btn) btn.title = expanded ? t('Collapse') : t('Expand');
    if (expanded) { // auto-open params, remembering which ones we opened
        card.querySelectorAll('.notification-params:not([open])').forEach(function(d) { d.open = true; d.setAttribute('data-auto-opened', '1'); });
    } else { // A4A2-01: collapse restores the pre-expand state: close only what expand opened
        card.querySelectorAll('.notification-params[data-auto-opened]').forEach(function(d) { d.open = false; d.removeAttribute('data-auto-opened'); });
    }
}

function updateNotificationQueueBadge() {
    var badge = document.querySelector('.notification-queue-badge');
    var queueCount = approvalNotificationQueue.length;
    if (queueCount > 0) {
        if (badge) {
            badge.textContent = tn(queueCount, '+{count} more', '+{count} more');
        } else {
            // Add badge if it doesn't exist
            var title = document.querySelector('.notification-title');
            if (title) {
                var newBadge = document.createElement('span');
                newBadge.className = 'notification-queue-badge';
                newBadge.textContent = tn(queueCount, '+{count} more', '+{count} more');
                title.insertAdjacentElement('afterend', newBadge);
            }
        }
    } else if (badge) {
        // Queue drained (e.g. other chat's approvals cleared) - drop the stale badge
        badge.remove();
    }
}

function showNextApprovalNotification() {
    // Don't advance the queue while a card is actively displayed — callers
    // that legitimately advance (dismiss/approve) clear
    // currentApprovalNotification first. Prevents a delayed chained call
    // (dismiss timeout vs watchdog) from double-advancing and orphaning the
    // currently shown group.
    var visibleEl = getApprovalCardEl();
    if (isShowingApprovalNotification &&
        Array.isArray(currentApprovalNotification) && currentApprovalNotification.length > 0 &&
        visibleEl && visibleEl.classList.contains('show')) {
        return;
    }
    if (approvalNotificationQueue.length === 0) {
        isShowingApprovalNotification = false;
        currentApprovalNotification = null;
        return;
    }

    isShowingApprovalNotification = true;
    // Get first notification and find all others from the same chat
    var firstNotification = approvalNotificationQueue.shift();
    var chatId = firstNotification.chatId;
    var chatNotifications = [firstNotification];

    // Collect all notifications from the same chat
    var remainingQueue = [];
    for (var i = 0; i < approvalNotificationQueue.length; i++) {
        if (approvalNotificationQueue[i].chatId === chatId) {
            chatNotifications.push(approvalNotificationQueue[i]);
        } else {
            remainingQueue.push(approvalNotificationQueue[i]);
        }
    }
    approvalNotificationQueue = remainingQueue;

    currentApprovalNotification = chatNotifications; // Store array of notifications
    var isCurrentChat = chatId === currentChatId;
    var card = getApprovalCardEl();
    if (!card) return;

    _renderApprovalCard(card, chatNotifications);
}

function dismissApprovalNotification() {
    // Record the dismissal so the resurface watchdog
    // (ui/225-approval-attention.js) doesn't instantly re-show what the user
    // just closed. Explicit chat navigation clears these keys.
    if (Array.isArray(currentApprovalNotification)) {
        for (var di = 0; di < currentApprovalNotification.length; di++) {
            var dn = currentApprovalNotification[di];
            _dismissedApprovalKeys[dn.chatId + ':' + dn.approvalIndex] = true;
        }
    }
    var cardEl = getApprovalCardEl();
    if (cardEl) cardEl.classList.remove('show');
    currentApprovalNotification = null;
    // Show next notification after a brief delay
    setTimeout(showNextApprovalNotification, 300);
}

// Called when an approval is handled (from chat or elsewhere) to clear related notifications
function clearApprovalNotificationsForChat(chatId) {
    // Remove any queued notifications for this chat
    approvalNotificationQueue = approvalNotificationQueue.filter(function(n) {
        return n.chatId !== chatId;
    });
    // If current notification is for this chat, dismiss and show next
    // currentApprovalNotification is now an array of notifications for the same chat
    if (Array.isArray(currentApprovalNotification) && currentApprovalNotification.length > 0 && currentApprovalNotification[0].chatId === chatId) {
        dismissApprovalNotification();
    } else {
        // Update badge count
        updateNotificationQueueBadge();
    }
}

function goToApprovalChat(chatId) {
    // Don't destroy the prompt: approval rows have NO inline rendering
    // (250-message-render.js renders them display:none), so the old
    // clear-queue + skipApprovalNotifications left a pending approval with
    // zero UI. selectChat → showPendingApprovalNotifications re-shows the
    // card in the target chat (it dedups/clears this chat's entries itself).
    selectChat(chatId);
}

// OS-notification click → open its chat in THIS page. background.js focuses
// the existing app.html tab (or the side panel) and broadcasts
// {type:'open-chat-from-notification', chatId, tabId}. Focusing an already
// loaded tab never reloads it, so this is the only path that navigates when the
// user was already on the extension tab. tabId targets one full-page tab;
// tabId null targets the side panel. Pure decision for testability.
function shouldOpenChatFromNotification(msg, isSidePanel, ownTabId) {
    if (!msg || msg.type !== 'open-chat-from-notification' || !msg.chatId) return false;
    if (msg.tabId === null || msg.tabId === undefined) return !!isSidePanel;
    return !isSidePanel && ownTabId === msg.tabId;
}
function openChatFromNotification(chatId) {
    if (!chatId || typeof chats === 'undefined' || !chats[chatId]) return false;
    if (chatId === currentChatId && typeof currentView !== 'undefined' && currentView === 'chat') return true;
    selectChat(chatId);
    return true;
}
// Runtime-message entry point; registered by platform-bridge.js (extension
// only), which passes chrome.tabs.getCurrent as getCurrentTab.
function handleOpenChatFromNotificationMessage(msg, getCurrentTab) {
    if (!msg || msg.type !== 'open-chat-from-notification') return;
    var isSide = !!(document.body && document.body.classList.contains('sidepanel-mode'));
    if (isSide || typeof getCurrentTab !== 'function') {
        if (shouldOpenChatFromNotification(msg, isSide, null)) openChatFromNotification(msg.chatId);
        return;
    }
    getCurrentTab(function(tab) {
        if (shouldOpenChatFromNotification(msg, false, tab ? tab.id : null)) openChatFromNotification(msg.chatId);
    });
}

// Handle approval directly from notification without navigating to chat
// extra: optional { userMessage, userIntent } (Option D "…with message" / "Deny & stop task").
async function approveFromNotification(approvalIndex, chatId, action, extra) {
    // Row note (grouped card ✎): onclick passes no extra, so pick up the open note.
    var _ui = typeof _approvalUi !== 'undefined' ? _approvalUi : null;
    if (_ui) {
        var _nk = chatId + ':' + approvalIndex;
        if (extra === undefined && _ui.notes[_nk] && String(_ui.notes[_nk]).trim()) {
            extra = { userMessage: String(_ui.notes[_nk]).trim() };
        }
        delete _ui.notes[_nk];
        if (_ui.compose && _ui.compose.chatId === chatId && _ui.compose.scope === 'single' && _ui.compose.idx === approvalIndex) _ui.compose = null;
        _ui.menu = null;
    }
    // Call the existing approval handler (skip notification clear - we handle it here)
    // handleApproval will skip runAgent when called from notification
    if (extra) await handleApproval(approvalIndex, action, true, chatId, extra);
    else await handleApproval(approvalIndex, action, true, chatId);

    // Check if this was a programmatic tool call (widget/js_eval bridge)
    // Programmatic calls handle their own flow via promise resolution - don't trigger runAgent
    var chat = chats[chatId];
    // C2-ui MSG-EVICT: handleApproval hydrates a skeleton; if its rows are
    // still not in memory (restore miss) the verdict was not applied, so
    // never read chat.messages and never kick runAgent (fail closed).
    var _noRows = !!chat && !Array.isArray(chat.messages);
    var approvalMsg = chat && !_noRows && chat.messages[approvalIndex];
    var isProgrammatic = _noRows || (approvalMsg && approvalMsg.toolCallId && approvalMsg.toolCallId.startsWith('prog_'));

    // Remove this notification from currentApprovalNotification array
    if (Array.isArray(currentApprovalNotification)) {
        currentApprovalNotification = currentApprovalNotification.filter(function(n) {
            return n.approvalIndex !== approvalIndex;
        });

        // If there are still notifications for this chat, just re-render
        if (currentApprovalNotification.length > 0) {
            rerenderCurrentNotification();
            // Run agent if approved and on same chat (skip for programmatic calls)
            if (action !== 'deny' && currentChatId === chatId && !isProgrammatic) {
                setTimeout(function() { runAgent(); }, 100);
            }
            return;
        }
    }

    // All notifications for this chat handled, show next from queue
    var cardEl = getApprovalCardEl();
    if (cardEl) cardEl.classList.remove('show');
    currentApprovalNotification = null;
    setTimeout(showNextApprovalNotification, 300);

    // Run agent to execute approved tool (only if on same chat, skip for programmatic calls)
    if (action !== 'deny' && currentChatId === chatId && !isProgrammatic) {
        setTimeout(function() { runAgent(); }, 100);
    }
}

// extra: optional { userMessage, userIntent } applied to every call;
// perCall: optional { [approvalIndex]: note } combined with extra.userMessage.
async function approveAllFromNotification(approvalIndices, chatId, action, extra, perCall) {
    // Parse JSON string if passed from onclick attribute
    if (typeof approvalIndices === 'string') {
        try { approvalIndices = JSON.parse(approvalIndices); } catch(e) { approvalIndices = []; }
    }
    if (!Array.isArray(approvalIndices)) approvalIndices = [];
    // Collect open row notes when the caller passed no perCall map; clear used notes.
    var _uiAll = typeof _approvalUi !== 'undefined' ? _approvalUi : null;
    if (_uiAll) {
        var _collect = perCall === undefined;
        if (_collect) perCall = {};
        for (var _n = 0; _n < approvalIndices.length; _n++) {
            var _k = chatId + ':' + approvalIndices[_n];
            var _v = _uiAll.notes[_k];
            if (_collect && _v && String(_v).trim()) perCall[approvalIndices[_n]] = String(_v).trim();
            delete _uiAll.notes[_k];
        }
        if (_uiAll.compose && _uiAll.compose.chatId === chatId) _uiAll.compose = null;
        _uiAll.menu = null;
    }
    // Handle all approvals (skip notification clear - we handle it here)
    for (var i = 0; i < approvalIndices.length; i++) {
        var _ex = extra;
        var _pc = perCall && perCall[approvalIndices[i]];
        if (_pc) {
            var _bm = extra && extra.userMessage;
            _ex = Object.assign({}, extra || {}, { userMessage: _bm ? (_pc + '\n' + _bm) : _pc });
        }
        if (_ex) await handleApproval(approvalIndices[i], action, true, chatId, _ex);
        else await handleApproval(approvalIndices[i], action, true, chatId);
    }

    // Check if any of these were programmatic tool calls
    var chat = chats[chatId];
    // C2-ui MSG-EVICT: same fail-closed rule as approveFromNotification.
    var _noRowsAll = !!chat && !Array.isArray(chat.messages);
    var hasProgrammatic = _noRowsAll || approvalIndices.some(function(idx) {
        var msg = chat && chat.messages[idx];
        return msg && msg.toolCallId && msg.toolCallId.startsWith('prog_');
    });

    // Clear and show next
    var cardEl = getApprovalCardEl();
    if (cardEl) cardEl.classList.remove('show');
    currentApprovalNotification = null;
    setTimeout(showNextApprovalNotification, 300);

    // Run agent to execute approved tools (only if on same chat, skip for programmatic calls)
    if (action !== 'deny' && currentChatId === chatId && !hasProgrammatic) {
        setTimeout(function() { runAgent(); }, 100);
    }
}

// Prevent approval buttons from stealing focus from iframe page elements
// mousedown preventDefault stops the browser from moving focus to the clicked button,
// while still allowing the click event to fire normally
document.addEventListener('mousedown', function(e) {
    if (e.target.closest('.tool-approval-btn, .approval-menu-item')) {
        e.preventDefault();
    }
}, true);

var modalResolve = null;
// Map a variant/color name to the canonical modal variant.
// 'danger' | 'alert' | 'red' -> danger (red), 'warning' | 'orange' -> warning (orange),
// anything else -> normal (default blue).
function normalizeModalVariant(variant) {
    if (variant === 'danger' || variant === 'alert' || variant === 'red' || variant === 'error') return 'danger';
    if (variant === 'warning' || variant === 'orange') return 'warning';
    return 'normal';
}
// ALLOW-list of elements a modal message may keep. Everything else is UNWRAPPED
// (element dropped, its text kept) or, for the opaque set below, dropped whole.
//
// An allow-list, not a deny-list: a deny-list only stops the tags someone thought
// of, and the previous one already missed <img src=https://evil> (MV3's default CSP
// leaves img-src open, so a record-controlled chat name became a remote beacon),
// <a href>, srcset, ping, <audio>/<video> and <input> UI-spoofing.
// Kept deliberately tight: a grep of all 34 showModal/showConfirmModal call sites
// found exactly three that pass markup, and they only use <br> and <strong>
// (ui/170-chat-management.js:1069-1071, ui/040-tools-settings.js:1104-1106,
// ui/270-iframe-panel.js:173/175). The rest are inline text formatters kept as
// headroom so a future caller degrades gracefully rather than losing its text.
var MODAL_ALLOWED_TAGS = { BR:1, STRONG:1, B:1, EM:1, I:1, CODE:1, SPAN:1, P:1, UL:1, OL:1, LI:1 };

// Not-allowed elements whose CHILDREN must go too. Everything else is unwrapped so
// no legitimate text is lost, but these hold raw source (script/CSS) or content that
// is never meant to render, and unwrapping them would paint that source as text.
// .toUpperCase() matters: SVG/MathML-namespaced elements report a lowercase tagName.
var MODAL_OPAQUE_TAGS = { SCRIPT:1, STYLE:1, NOSCRIPT:1, TEMPLATE:1, IFRAME:1, FRAME:1,
    FRAMESET:1, OBJECT:1, EMBED:1, HEAD:1, TITLE:1, XMP:1, PLAINTEXT:1 };

// ALLOW-list of attributes. Intentionally EMPTY: none of the three markup callers
// carries an attribute, and an empty list is what kills the whole attribute class at
// once — on*="…" / data-_ev-*="…" (the CSP polyfill's bound form), href/src/srcset/
// ping, and `style` (CSS exfil via background:url(), plus a position:fixed;inset:0
// overlay that click-jacks the modal's Confirm button). Add a name here ONLY if a
// caller truly needs it; the copy loop below still runs the on*/URL-scheme guards.
var MODAL_ALLOWED_ATTRS = {};
var MODAL_URL_ATTRS = { href:1, src:1, action:1, formaction:1, 'xlink:href':1, background:1, poster:1, srcset:1, ping:1, data:1, codebase:1 };
var MODAL_MAX_DEPTH = 24; // nesting cap — a modal message is one paragraph, not a document

// True when a URL-ish attribute value carries a script-capable scheme.
// The value is tested with ALL whitespace/control characters removed first: the URL
// parser strips ASCII tab/LF/CR from anywhere in a URL (and leading C0/space) before
// it reads the scheme, so href="java&#9;script:alert(1)" — which DOMParser decodes to
// "java\tscript:alert(1)" — is live in the browser even though a ^-anchored regex on
// the raw value does not match it.
function isUnsafeModalUrl(value) {
    var u = String(value == null ? '' : value).replace(/[\u0000-\u0020\u007f]+/g, '');
    return /^(javascript|data|vbscript):/i.test(u);
}

// Defence-in-depth sanitizer for the showModal message sink.
//
// The message is intentionally NOT blanket-escaped: three callers pass small
// TRUSTED markup (ui/170-chat-management.js:1069-1071 uses <br>/<strong>,
// ui/040-tools-settings.js:1104-1106 uses <strong>, ui/270-iframe-panel.js:173/175
// uses <br>), and they already escapeHtml() their untrusted interpolations. Callers
// MUST keep doing that. This pass is the safety net for the ~10 that forget: it
// parses the markup INERT via DOMParser (no script execution, no sub-resource loads)
// and REBUILDS it from an allow-list before the nodes touch the live document.
//
// Rebuild, not strip: every kept element is re-created with document.createElement
// and its children re-parented, so an attribute can only exist if it was explicitly
// copied. Nothing survives by being un-enumerated.
//
// Returning NODES rather than a string matters and MUST stay that way: assigning
// innerHTML would run the MV3 inline-handler polyfill (platform/extension/
// csp-polyfill.js:37/53/71/79, which patches innerHTML/outerHTML/insertAdjacentHTML/
// setAttribute), and it rewrites on*="…" into data-_ev-*="…" then re-binds it with
// addEventListener — the exact reason <img src=x onerror=…> executed here despite
// MV3's script-src 'self'. There is no innerHTML/outerHTML/insertAdjacentHTML in
// this function, and the only setAttribute call is gated on MODAL_ALLOWED_ATTRS
// (empty) plus an explicit on*/data-_ev-* reject, so no handler can ever be bound.
function sanitizeModalMessage(message) {
    var frag = document.createDocumentFragment();
    if (message == null) return frag;
    var doc = null;
    try { doc = new DOMParser().parseFromString(String(message), 'text/html'); } catch (e) { doc = null; }
    if (!doc || !doc.body) { frag.appendChild(document.createTextNode(String(message))); return frag; }

    // Iterative (not recursive — hostile input can nest arbitrarily deep) depth-first
    // copy. Stack items are [sourceNode, destinationParent, depth]; children are
    // pushed in reverse so they pop back in document order.
    var stack = [];
    var roots = doc.body.childNodes;
    for (var r = roots.length - 1; r >= 0; r--) stack.push([roots[r], frag, 0]);

    while (stack.length) {
        var item = stack.pop();
        var node = item[0], dest = item[1], depth = item[2];

        if (node.nodeType === 3) { dest.appendChild(document.createTextNode(node.nodeValue)); continue; } // text
        if (node.nodeType !== 1) continue; // comments, CDATA, PIs, doctypes: dropped

        var tag = String(node.tagName).toUpperCase();
        if (MODAL_OPAQUE_TAGS[tag]) continue; // drop the element AND its subtree

        var target = dest;
        if (MODAL_ALLOWED_TAGS[tag] && depth < MODAL_MAX_DEPTH) {
            // Fresh element, HTML namespace, zero attributes carried over. `tag` came
            // from the allow-list, so createElement can never be fed hostile input.
            target = document.createElement(tag.toLowerCase());
            var attrs = node.attributes;
            for (var j = 0; j < attrs.length; j++) {
                var lower = String(attrs[j].name).toLowerCase();
                if (!MODAL_ALLOWED_ATTRS[lower]) continue;
                // Belt and braces if the allow-list is ever widened: an event handler
                // in either spelling must never reach the patched setAttribute, and a
                // URL attribute must survive the scheme check first.
                if (lower.indexOf('on') === 0 || lower.indexOf('data-_ev-') === 0) continue;
                if (MODAL_URL_ATTRS[lower] && isUnsafeModalUrl(attrs[j].value)) continue;
                target.setAttribute(lower, attrs[j].value);
            }
            dest.appendChild(target);
        }
        // else: UNWRAP — the element itself is discarded but its children are copied
        // into `dest`, so an unexpected <div>/<h1>/<a> loses its markup, never its text.

        var kids = node.childNodes;
        for (var k = kids.length - 1; k >= 0; k--) stack.push([kids[k], target, depth + 1]);
    }
    return frag;
}

// Bug-sweep F1: modalResolve is a single global slot. Opening a second generic
// modal while one is still pending used to overwrite the first resolver, so the
// first caller's `await showModal(...)` hung forever. Settle the previous one as
// cancelled (null) before installing the new resolver. Shared by showModal and
// showPromptModal (ui/230-modals.js).
function settlePendingModalResolve() {
    if (!modalResolve) return;
    var prev = modalResolve;
    modalResolve = null;
    try { prev(null); } catch (e) {}
}

function showModal(title, message, buttons, variant) {
    return new Promise(function(resolve) {
        settlePendingModalResolve();
        modalResolve = resolve;
        var overlay = document.getElementById('modal-overlay');
        // S0C12-01: a dialog opened over a content viewer (screenshot/PDF/file)
        // must not inherit its mode class (its CSS hides .modal-actions).
        resetModalContentMode(overlay);
        var header = document.getElementById('modal-header');
        var body = document.getElementById('modal-body');
        var actions = document.getElementById('modal-actions');
        overlay.classList.remove('modal-variant-warning', 'modal-variant-danger');
        var v = normalizeModalVariant(variant);
        if (v !== 'normal') overlay.classList.add('modal-variant-' + v);
        header.textContent = title;
        // Sanitized nodes, never innerHTML — see sanitizeModalMessage above.
        body.textContent = '';
        body.appendChild(sanitizeModalMessage(message));
        actions.innerHTML = buttons.map(function(btn) {
            return '<button class="modal-btn ' + escapeHtml(btn.class || 'secondary') + '" onclick="resolveModal(\'' + escapeJsString(btn.value) + '\')">' + escapeHtml(btn.label) + '</button>';
        }).join('');
        overlay.classList.add('show');
    });
}

// S0C12-01: strip every content-mode class and the screenshot viewer's key
// listener + nav state. Shared by closeModal, showModal and (ui/230)
// resolveModal / showPromptModal. It never touches modalResolve: callers settle
// the pending promise themselves.
function resetModalContentMode(ov) {
    ov.classList.remove('skill-asset-modal', 'screenshot-modal', 'pdf-modal', 'file-modal', 'worker-chat-modal');
    // Detach the worker chat-view modal's live-refresh listener (guarded:
    // defined in ui/175-sub-agent-ui.js, a no-op when no such modal is open).
    if (typeof _teardownWorkerChatModal === 'function') _teardownWorkerChatModal();
    document.removeEventListener('keydown', screenshotModalKeyHandler);
    screenshotNav.list = [];
    screenshotNav.index = -1;
    // NEW-T25-1: openPdfModal (app/050-image-attachments.js) parks the PDF data
    // URL + name on the SHARED #modal-body dataset. Drop them on every reset so
    // the last PDF is not pinned in the DOM (openPdfModal never calls this reset).
    var mb = document.getElementById('modal-body');
    if (mb && mb.dataset) { delete mb.dataset.pdfSrc; delete mb.dataset.pdfName; }
}

function closeModal() {
    var modal = document.getElementById('modal-overlay');
    modal.classList.remove('show');
    modal.classList.remove('modal-variant-warning');
    modal.classList.remove('modal-variant-danger');
    resetModalContentMode(modal);
    if (modalResolve) { modalResolve(null); modalResolve = null; }
}
