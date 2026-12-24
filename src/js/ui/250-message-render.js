// Check if a message role is an attachment type
function isAttachmentRole(role) {
    return role === 'screenshot' || role === 'pdf' || role === 'file';
}

// Hook tools (set_chat_title / set_tldr / set_links) get special rendering
// treatment: their calls/results are hidden unless API stats are shown, and a
// hook-only tool message still counts as a final answer.
function isHookToolName(n) {
    return n === 'set_chat_title' || n === 'set_tldr' || n === 'set_links' || n === 'set_caveat' || n === 'set_followups';
}

// Did this tool call FAIL? Tool results are persisted as strings by
// recordToolResult; a failed call serialises as {"success": false, "error": …}
// (app/030-agent-loop.js:495, 660-705). Used by both tool-call summary badges
// so an errored call stops rendering the green success check.
function toolResultIsError(result) {
    if (!result) return false;
    var s = typeof result === 'string' ? result : JSON.stringify(result);
    if (!s) return false;
    // Plain-text verdict, shared by the raw payload and by a JSON-ENCODED string
    // payload. Two cases count:
    //  1. an explicit leading "Error…" (ordinary prose that merely mentions an
    //     error stays green);
    //  2. an interrupted/abandoned marker — these are recorded as REAL
    //     (non-_placeholder) tool rows for calls that never ran, so a green ✓
    //     would claim success for work that never happened. Emitted by
    //     app/030-agent-loop.js: "[Tool call interrupted by user - no result
    //     available]" (:305, :329, :684, :1260), "[Tool call abandoned — user
    //     sent a new message]" (:697, :1281), "[Tool call interrupted by user —
    //     user sent a new message]" (:1213) and "[Tool call abandoned — paused
    //     by user]" (:1282). Note the mix of hyphen and em-dash, so the test
    //     deliberately stops before the dash.
    function isErrorText(text) {
        return /^\s*\[Tool call (interrupted|abandoned)\b/i.test(text) || /^\s*error\b/i.test(text);
    }
    if (isErrorText(s)) return true;
    var parsed = null;
    try { parsed = JSON.parse(s); } catch (e) { parsed = null; }
    // A JSON-encoded STRING ("\"Error: boom\"") parses to a string, not an
    // object — test the DECODED text, otherwise the leading quote defeats the
    // ^error anchor and the failure renders green.
    if (typeof parsed === 'string') return isErrorText(parsed);
    if (parsed && typeof parsed === 'object') {
        // Arrays fall through these checks and correctly return false.
        if (parsed.success === false || parsed.ok === false || parsed.isError === true) return true;
        return !!parsed.error;
    }
    return false;
}

// Hover pencil on the hook cards below: turns off the hook that made the card.
function hookCardName(hookName) {
    if (hookName === 'autoTldr') return t('Answer TL;DR Card');
    if (hookName === 'autoLinks') return t('Answer Links Card');
    if (hookName === 'autoCaveat') return t('Caveat Warning');
    if (hookName === 'autoFollowups') return t('Follow-up Buttons');
    return '';
}

function hookOffButtonHtml(hookName) {
    if (typeof hooksEnabled === 'undefined' || !hooksEnabled) return '';
    var off = !hooksEnabled[hookName], name = hookCardName(hookName);
    var label = escapeHtml(off ? t('{name} is off. You can turn it back on in Settings.', { name: name }) : t('Turn off {name}?', { name: name }));
    return '<button type="button" class="hook-off-btn' + (off ? ' is-off' : '') + '" onclick="confirmTurnOffHook(\'' + hookName + '\')" title="' + label + '" aria-label="' + label + '">' + UI_ICONS.edit + '</button>';
}

async function confirmTurnOffHook(hookName) {
    var name = hookCardName(hookName);
    if (!name) return;
    // PR links are delivered without the links hook (worker/020 AUTOLINK-PR).
    // Caveats and follow-ups never start a hook run themselves; the TL;DR and links hooks can.
    var note = hookName === 'autoLinks' ? ' ' + t('Pull request links may still appear.') : '';
    if (hookName === 'autoTldr' || hookName === 'autoLinks') note += ' ' + t('Caveats and follow-ups may appear less often.');
    await loadHooksSettings(); // another open page may have changed it
    if (!hooksEnabled[hookName]) {
        await turnOffHook(hookName); // re-sync the worker
        await showModal(name, t('{name} is off. You can turn it back on in Settings.', { name: name }) + note, [{ label: t('OK'), value: 'ok', class: 'primary' }]);
        renderMessages();
        return;
    }
    if (!await showConfirmModal(t('Turn off {name}?', { name: name }), t('Future answers will skip it. This card stays. You can turn it back on in Settings.') + note)) return;
    await turnOffHook(hookName);
    renderMessages();
}

// TL;DR card rendered at the end of an answer (set by the autoTldr hook via
// the set_tldr tool — see executeSetTldr in tools/020-tool-execution.js).
function renderTldrCard(msg) {
    if (!msg || !msg.tldr) return '';
    return '<div class="tldr-card"><div class="tldr-card-label">' + t('TL;DR') + '</div><div class="tldr-card-text">' + formatContent(msg.tldr) + '</div>' + hookOffButtonHtml('autoTldr') + '</div>';
}

// Caveat card — a MUST-READ warning rendered ABOVE the TL;DR at the end of an
// answer (set by the autoCaveat hook via the set_caveat tool — see
// executeSetCaveat in tools/020-tool-execution.js). Amber/warning-styled so the
// user sees it first: off-plan deviations, unverified assumptions, incomplete
// work, or a trailing question/requested action the user might miss.
function renderCaveatCard(msg) {
    if (!msg || !msg.caveat) return '';
    return '<div class="caveat-card"><div class="caveat-card-label">⚠ ' + t('Caveat — read this') + '</div><div class="caveat-card-text">' + formatContent(msg.caveat) + '</div>' + hookOffButtonHtml('autoCaveat') + '</div>';
}

// Follow-up buttons belong to the latest answer only: any newer user message
// (sent or still queued) or newer answer hides them.
function isLatestFollowupAnswer(chat, index) {
    if (!chat || !Array.isArray(chat.messages)) return false;
    if (typeof pendingInjectionsByChatId !== 'undefined' && pendingInjectionsByChatId[currentChatId]) return false;
    var inHook = false;
    for (var i = index + 1; i < chat.messages.length; i++) {
        var m = chat.messages[i];
        if (!m) continue;
        if (m.role === 'user') {
            if (!m.isHookMessage) return false;
            inHook = true;
        } else if (m.role === 'assistant' && m.content && !m.isSummary && !inHook) return false;
    }
    return true;
}

// Set by the autoFollowups hook (executeSetFollowups). The handler carries only
// indexes; sendFollowup reads the prompt back from the message.
function renderFollowups(chat, index) {
    var msg = chat && Array.isArray(chat.messages) && chat.messages[index];
    if (!msg || !Array.isArray(msg.followups) || !isLatestFollowupAnswer(chat, index)) return '';
    var buttons = msg.followups.slice(0, 4).map(function(text, i) {
        if (typeof text !== 'string' || !text) return '';
        return '<button type="button" class="followup-btn" dir="auto" onclick="sendFollowup(' + index + ', ' + i + ', this)">' + escapeHtml(text) + '</button>';
    }).join('');
    return buttons ? '<div class="followups" role="group" aria-label="' + escapeHtml(t('Suggested follow-ups')) + '">' + buttons + hookOffButtonHtml('autoFollowups') + '</div>' : '';
}

var _followupSending = {};
async function sendFollowup(index, i, btn) {
    var chatId = currentChatId, chat = chats[chatId];
    var msg = chat && Array.isArray(chat.messages) && chat.messages[index];
    var text = msg && Array.isArray(msg.followups) && msg.followups[i];
    // The button must still show what will be sent (rows can shift under it).
    if (typeof text !== 'string' || !text || (btn && btn.textContent !== text) || !isLatestFollowupAnswer(chat, index)) return;
    var key = chatId + ':' + index;
    if (_followupSending[key]) return;
    _followupSending[key] = true;
    var group = btn && btn.closest && btn.closest('.followups');
    var buttons = group ? Array.from(group.querySelectorAll('button')) : [];
    buttons.forEach(function(b) { b.disabled = true; });
    try {
        await sendMessage({ text: text });
    } finally {
        // Still usable when the send was refused (e.g. cancelled dialog).
        delete _followupSending[key];
        buttons.forEach(function(b) { b.disabled = false; });
    }
}

// Links card rendered just below the TL;DR at the end of an answer (set by the
// autoLinks hook via the set_links tool — see executeSetLinks in
// tools/020-tool-execution.js). Each entry is a {title, url} the user may want
// to look into (PR, diff, ServiceNow record, doc page); opens in a new tab.
function renderLinksCard(msg) {
    if (!msg || !Array.isArray(msg.links) || !msg.links.length) return '';
    var items = msg.links.map(function(l) {
        // Defense in depth: executeSetLinks only stores http(s) urls, but old
        // or hand-edited chat data flows through here too — never emit a
        // clickable href for any other scheme (javascript:, data:, ...).
        if (!l || !l.url || !/^https?:\/\//i.test(l.url)) return '';
        var title = escapeHtml((l.title || l.url).toString());
        var href = escapeHtml(l.url.toString());
        return '<li class="links-card-item"><a class="links-card-link" href="' + href + '" target="_blank" rel="noopener noreferrer">' +
            '<span class="links-card-icon">' + UI_ICONS.externalLink + '</span>' +
            '<span class="links-card-title">' + title + '</span></a></li>';
    }).join('');
    if (!items) return '';
    return '<div class="links-card"><div class="links-card-label">' + t('LINKS') + '</div><ul class="links-card-list">' + items + '</ul>' + hookOffButtonHtml('autoLinks') + '</div>';
}

// MEMFIX-ESC (Fix D): attribute-escape for base64 data URLs. escapeHtml
// regex-replaced (scan + full copy) multi-MB screenshot data URLs on EVERY
// renderMessages pass, even though the base64 alphabet contains nothing
// HTML-escapable. Three allocation-free indexOf scans verify that; anything
// unexpected falls back to escapeHtml unchanged. Deliberately NOT a retained
// per-message HTML memo — R1/FIX2 below removed exactly that kind of cache
// because it kept a persistent multi-MB duplicate of the chat alive.
function escapeDataUrlAttr(s) {
    if (typeof s === 'string' && s.lastIndexOf('data:', 0) === 0
        && s.indexOf('"') === -1 && s.indexOf('<') === -1 && s.indexOf('&') === -1) {
        return s;
    }
    return escapeHtml(s);
}

// Render just the inner content of a single attachment (no group wrapper)
function renderAttachmentContent(msg, index) {
    if (msg.role === 'screenshot') {
        var screenshotName = msg.name || msg.description || t('Capture');
        // Resolve base64: try msg directly, fallback to chat.screenshots map
        var base64 = msg.base64;
        if (!base64 && msg.screenshot_id) {
            var ssChat = chats[currentChatId];
            if (ssChat && ssChat.screenshots && ssChat.screenshots[msg.screenshot_id]) {
                base64 = ssChat.screenshots[msg.screenshot_id].base64;
            }
        }
        var h = '<div class="message screenshot" id="msg-' + index + '">';
        h += '<div class="screenshot-container">';
        h += '<div class="screenshot-header" title="' + escapeHtml(screenshotName) + '"><span class="screenshot-icon">' + UI_ICONS.eye + '</span> ' + escapeHtml(screenshotName) + '</div>';
        if (base64) {
            h += '<img class="screenshot-thumbnail" role="button" tabindex="0" data-kbd-click src="' + escapeDataUrlAttr(base64) + '" alt="' + escapeHtml(t('Screenshot')) + '" onclick="openScreenshotModal(this.src, \'' + escapeJsString(screenshotName) + '\', ' + (msg.width || 0) + ', ' + (msg.height || 0) + ', \'' + escapeJsString(msg.url || '') + '\')" />';
        } else {
            h += '<div class="screenshot-thumbnail" style="display:flex;align-items:center;justify-content:center;height:80px;background:var(--bg-tertiary);color:var(--text-muted);font-size:var(--text-caption);border-radius:var(--radius-sm);">' + t('Screenshot unavailable') + '</div>';
        }
        h += '</div></div>';
        return h;
    } else if (msg.role === 'pdf') {
        var pdfName = msg.name || msg.description || t('Document');
        var h = '<div class="message screenshot" id="msg-' + index + '">';
        h += '<div class="screenshot-container pdf-attachment-container">';
        h += '<div class="screenshot-header"><span class="screenshot-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="width:16px;height:16px;"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg></span> ' + t('PDF: {name}', { name: escapeHtml(pdfName) }) + '</div>';
        h += '<div class="pdf-attachment-preview" role="button" tabindex="0" data-kbd-click aria-label="' + escapeHtml(t('Open {title}', { title: pdfName })) + '" onclick="openPdfFromMessage(' + index + ')">';
        h += '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round" style="width:40px;height:40px;opacity:0.5;"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>';
        h += '<span style="font-size:var(--text-caption);color:var(--text-muted);margin-top: var(--space-2);">' + t('Click to preview') + '</span>';
        h += '</div>';
        h += '</div></div>';
        return h;
    } else if (msg.role === 'file') {
        var fileName = msg.name || t('File');
        var fileExt = fileName.split('.').pop().toUpperCase();
        var fileSize = msg.size ? ' (' + formatFileSize(msg.size) + ')' : '';
        var h = '<div class="message screenshot" id="msg-' + index + '">';
        h += '<div class="screenshot-container file-attachment-container">';
        h += '<div class="screenshot-header"><span class="screenshot-icon" style="color:var(--success);"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="width:16px;height:16px;"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg></span> ' + escapeHtml(fileExt) + ': ' + escapeHtml(fileName) + fileSize + '</div>';
        h += '<div class="file-attachment-preview" role="button" tabindex="0" data-kbd-click aria-label="' + escapeHtml(t('Open {title}', { title: fileName })) + '" onclick="openFileFromMessage(' + index + ')">';
        h += '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round" style="width:40px;height:40px;opacity:0.5;color:var(--success);"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>';
        h += '<span style="font-size:var(--text-caption);color:var(--text-muted);margin-top: var(--space-2);">' + t('Click to preview') + '</span>';
        h += '</div>';
        h += '</div></div>';
        return h;
    }
    return '';
}

// Find the previous/next attachment (skip everything except user messages which break groups)
function findAdjacentForAttachmentGroup(messages, index, direction) {
    var i = index + direction;
    while (i >= 0 && i < messages.length) {
        var role = messages[i].role;
        // User messages break the group
        if (role === 'user') {
            return { role: 'user' }; // Return a non-attachment to break group
        }
        // Found another attachment - group continues
        if (isAttachmentRole(role)) {
            return messages[i];
        }
        // Skip everything else (assistant, tool, approval, etc.)
        i += direction;
    }
    return null;
}

// R1: incremental render fast-path state. FIX2: sigs[i] is a CHEAP SIGNATURE
// (length + 32-bit string hash + widget flag) of the normalized HTML the last
// completed render produced for chat.messages[i] — NOT the HTML itself.
// Retaining the full per-message HTML kept a persistent multi-MB duplicate of
// the whole chat (inline base64 screenshot data-URLs included) alive between
// renders. Normalized = the per-render rc-N copy nonces minted by
// storeRawCopy() are stripped before hashing, otherwise identical content
// would never compare equal across renders (gcRawCopyStore sweeps the
// discarded nonces afterwards — it keeps whatever the DOM still references,
// so untouched nodes keep working copy buttons). The trailing ':w' flag
// records whether the RAW part contained widget markup, replacing the old
// substring search over the retained HTML (see _sigHasWidget below).
var _lastRenderState = { chatId: null, count: 0, sigs: [] };

// MEMWIN: message-list windowing. Long-running chats accumulated an unbounded
// DOM (40k+ elements measured for a 17-message view) because renderMessages
// mapped EVERY message on every rebuild. Render only the most recent window
// (~MESSAGE_WINDOW_SIZE messages, snapped back to a turn boundary so
// compact-mode blocks and attachment groups are never cut in half) and reveal
// older turns on demand via the "Show earlier messages" notice. Out-of-window
// indices map to '' (no DOM node at all) while keeping mappedParts
// index-aligned with chat.messages, so msg-<idx> ids and the R1 incremental
// fast path keep working unchanged. The window start only ADVANCES while the
// user is stuck to the bottom (with MESSAGE_WINDOW_SLACK hysteresis so it
// does not force a full rebuild on every append), meaning a reader scrolled
// up never has content yanked out from above them. Widget iframes of pruned
// messages are torn down by the park/reclaim else-branch in the full render
// (no placeholder -> __widgetCleanup + remove) and re-mounted from the widget
// store by initializeWidgetsInView when re-shown.
var MESSAGE_WINDOW_SIZE = 50;   // target visible tail size (messages)
var MESSAGE_WINDOW_BATCH = 50;  // messages revealed per "Show earlier" click
var MESSAGE_WINDOW_SLACK = 25;  // hysteresis before the window start advances
var _msgWindowStart = {};       // chatId -> first rendered message index

// Snap a window start DOWN to the nearest visible turn boundary (a non-hook
// user message) so a compact-mode response block is never cut in half.
function _snapWindowStart(messages, idx) {
    if (idx <= 0) return 0;
    if (idx > messages.length - 1) idx = messages.length - 1;
    while (idx > 0 && !(messages[idx].role === 'user' && !messages[idx].isHookMessage)) idx--;
    return idx;
}

function _getWindowStart(chat) {
    var msgs = chat.messages;
    var cur = _msgWindowStart[currentChatId];
    if (cur === undefined || cur >= msgs.length) {
        // First render of this chat, or messages shrank below the stored
        // start (delete/branch): (re)anchor the window to the tail.
        cur = _snapWindowStart(msgs, Math.max(0, msgs.length - MESSAGE_WINDOW_SIZE));
        _msgWindowStart[currentChatId] = cur;
    } else if (stickToBottom && msgs.length - cur > MESSAGE_WINDOW_SIZE + MESSAGE_WINDOW_SLACK) {
        // Streaming/appends grew the window past the slack while the user is
        // pinned to the bottom — advance the start (prunes the oldest turns).
        // Gated on stickToBottom so a user reading older messages never has
        // them pruned out from under their scroll position.
        cur = _snapWindowStart(msgs, Math.max(0, msgs.length - MESSAGE_WINDOW_SIZE));
        _msgWindowStart[currentChatId] = cur;
    }
    return cur;
}

// Expand the window so msg-<msgIndex> exists in the DOM, re-rendering when
// needed. Called by out-of-render-path DOM lookups (version-sidebar jump,
// search jump, sidebar tool-call jump) before getElementById('msg-' + i).
function ensureMessageInWindow(msgIndex) {
    var chat = chats[currentChatId];
    if (!chat || typeof msgIndex !== 'number' || msgIndex < 0) return;
    var cur = _msgWindowStart[currentChatId];
    if (cur === undefined || msgIndex >= cur) return;
    _msgWindowStart[currentChatId] = _snapWindowStart(chat.messages, msgIndex);
    renderMessages();
}

// onclick handler for the "Show earlier messages" notice rendered above the
// windowed list. Reveals ~MESSAGE_WINDOW_BATCH more messages (snapped to a
// turn boundary) and keeps the previously-first message visually anchored.
function showEarlierMessages() {
    var chat = chats[currentChatId];
    if (!chat) return;
    var cur = _msgWindowStart[currentChatId] || 0;
    if (cur <= 0) return;
    var container = document.getElementById('messages');
    var anchorEl = document.getElementById('msg-' + cur);
    var anchorTop = anchorEl ? anchorEl.getBoundingClientRect().top : 0;
    _msgWindowStart[currentChatId] = _snapWindowStart(chat.messages, Math.max(0, cur - MESSAGE_WINDOW_BATCH));
    renderMessages();
    // Re-anchor: the render restores the absolute scrollTop, but the newly
    // revealed content above shifted the old first message down — compensate
    // so the user stays put and can scroll UP into the revealed turns.
    var el = document.getElementById('msg-' + cur);
    if (anchorEl && el && container) {
        container.scrollTop += el.getBoundingClientRect().top - anchorTop;
        // Seed the scroll tracker (see handleChatScroll, 050-streaming.js) so
        // this programmatic jump is never misread as a user scroll.
        container._agLastScrollTop = container.scrollTop;
    }
}

// USER-MSG-NAV: up/down buttons in a user bubble's .msg-actions jump to the
// previous / next user message. Pure view logic: it walks the RENDERED DOM
// (so hidden rows, sub-agent notice rows and the message window are handled
// naturally), computes neighbours at hover/focus/click time (always current
// while messages stream in, get edited or deleted) and never writes chat
// state. Edge state uses aria-disabled (not `disabled`) so a keyboard user's
// focus is never dropped when the state flips under them.
function _userMsgNavButtonsHtml() {
    var prev = escapeHtml(t('Previous message'));
    var next = escapeHtml(t('Next message'));
    return '<button type="button" class="user-msg-nav-btn" data-nav-dir="-1" onclick="jumpToUserMessage(this, -1)" onfocus="refreshUserMsgNav(this)" title="' + prev + '" aria-label="' + prev + '">' + UI_ICONS.arrowUp + '</button>' +
        '<button type="button" class="user-msg-nav-btn" data-nav-dir="1" onclick="jumpToUserMessage(this, 1)" onfocus="refreshUserMsgNav(this)" title="' + next + '" aria-label="' + next + '">' + UI_ICONS.arrowDown + '</button>';
}

// Navigable user bubbles in document order: skips sub-agent notice rows and
// the renderer's hidden / display:none placeholder rows (the only two ways
// the transcript hides a user row).
function _userMsgNavList(container) {
    var out = [];
    if (!container || typeof container.querySelectorAll !== 'function') return out;
    var all = container.querySelectorAll('.message.user');
    for (var i = 0; i < all.length; i++) {
        var el = all[i];
        if (el.hidden || (el.classList && el.classList.contains('sub-notice-msg'))) continue;
        if (el.style && el.style.display === 'none') continue;
        out.push(el);
    }
    return out;
}

function _userMsgNavTarget(bubble, dir) {
    var list = _userMsgNavList(document.getElementById('messages'));
    var i = list.indexOf(bubble);
    if (i === -1) return null;
    return list[i + dir] || null;
}

// Earlier turns exist but are windowed out of the DOM (showEarlierMessages).
function _userMsgHasEarlierWindow() {
    return !!(currentChatId && _msgWindowStart && (_msgWindowStart[currentChatId] || 0) > 0);
}

// Sync the up/down edge state of one bubble (pass the bubble or any node in it).
function refreshUserMsgNav(node) {
    var bubble = node && typeof node.closest === 'function' ? node.closest('.message.user') : null;
    if (!bubble) return;
    var btns = bubble.querySelectorAll('.user-msg-nav-btn');
    for (var i = 0; i < btns.length; i++) {
        var dir = Number(btns[i].getAttribute('data-nav-dir')) < 0 ? -1 : 1;
        var has = !!_userMsgNavTarget(bubble, dir) || (dir < 0 && _userMsgHasEarlierWindow());
        if (has) btns[i].removeAttribute('aria-disabled');
        else btns[i].setAttribute('aria-disabled', 'true');
    }
}

function jumpToUserMessage(btn, dir) {
    dir = dir < 0 ? -1 : 1;
    var bubble = btn && typeof btn.closest === 'function' ? btn.closest('.message.user') : null;
    var container = document.getElementById('messages');
    if (!bubble || !container) return;
    var target = _userMsgNavTarget(bubble, dir);
    // Up from the first rendered user message: reveal windowed-out earlier
    // turns (same path as the "show earlier" button) until one appears.
    var guard = 0;
    while (!target && dir < 0 && bubble.id && _userMsgHasEarlierWindow() && guard++ < 100) {
        var bubbleId = bubble.id;
        showEarlierMessages();
        bubble = document.getElementById(bubbleId);
        if (!bubble) return;
        target = _userMsgNavTarget(bubble, dir);
    }
    if (!target) { refreshUserMsgNav(bubble); return; }
    // Deliberate user navigation: lets handleChatScroll release follow-mode
    // even for keyboard activation (pointer clicks already mark intent).
    if (typeof _agMarkUserScrollIntent === 'function') _agMarkUserScrollIntent();
    var top = container.scrollTop + target.getBoundingClientRect().top - container.getBoundingClientRect().top - 12;
    if (typeof container.scrollTo === 'function') container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    else container.scrollTop = Math.max(0, top);
    target.classList.remove('user-msg-nav-flash');
    void target.offsetWidth; // restart the animation on repeat jumps
    target.classList.add('user-msg-nav-flash');
    setTimeout(function() { target.classList.remove('user-msg-nav-flash'); }, 1300);
    // Keep keyboard users on the same control in the new bubble.
    var twin = target.querySelector('.user-msg-nav-btn[data-nav-dir="' + dir + '"]');
    if (twin && typeof twin.focus === 'function' && document.activeElement === btn) twin.focus({ preventScroll: true });
    refreshUserMsgNav(target);
}

function _renderSig(part) {
    var s = part.replace(/ data-copy-id="rc-[0-9]+"/g, '');
    // 31x string hash (ES5-safe, no Math.imul needed). A collision would only
    // skip one tail repaint until the next content change — acceptable odds
    // for a 32-bit hash guarded by an exact length prefix.
    var h = 0;
    for (var i = 0; i < s.length; i++) {
        h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    }
    var w = (part.indexOf('widgets-container') !== -1 || part.indexOf('widget-inline') !== -1) ? ':w' : '';
    return s.length + ':' + h + w;
}

function _sigHasWidget(sig) {
    return typeof sig === 'string' && sig.slice(-2) === ':w';
}

// FOCUS-KEEP: preserve the user's focused field + caret across transcript
// rebuilds. Both render paths below (the R1 tail `outerHTML` swap and the
// full `innerHTML` rebuild) recreate message nodes from chat state, including
// a PENDING prompt_user form (renderPromptUserMessage, tools/100-prompt-user).
// promptCaptureDraft keeps the typed TEXT alive (it writes back into
// msg.fields[].value, which renderPromptField bakes into the markup), but the
// focused <input>/<textarea> node itself is destroyed, so focus fell to <body>
// and the caret was lost on EVERY render — i.e. on every sub-agent progress
// tick (messagesAppended → renderMessages) while the user was typing.
// Snapshot the focused control before the swap, then re-focus its rebuilt
// twin right after. Also used by sdocReRenderAll (tools/110-smart-documents).
//
// Identity resolution for the rebuilt twin (in order): same `id`; same
// `data-prompt-field` / `name` inside the same ancestor-id chain (form id,
// msg-N id …) scoped under `root` so duplicate ids elsewhere in the document
// (e.g. an sdoc rendered inline AND in the preview modal) can't hijack it.
function _focusCssEsc(v) {
    v = String(v == null ? '' : v);
    if (typeof CSS !== 'undefined' && CSS && typeof CSS.escape === 'function') return CSS.escape(v);
    return v.replace(/["\\]/g, '\\$&');
}

function _captureTranscriptFocus(root) {
    if (typeof document === 'undefined') return null;
    root = root || document.getElementById('messages');
    var el = document.activeElement;
    if (!root || !el || el === document.body || el === document.documentElement || !root.contains(el)) return null;
    var tag = el.tagName;
    var editable = !!el.isContentEditable;
    // Chip/pill <button>s carry a data-prompt-field identity (B7) so keyboard
    // users tabbing through a prompt_user form keep their place too.
    var keyedButton = tag === 'BUTTON' && el.hasAttribute('data-prompt-field');
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && !editable && !keyedButton) return null;
    // Ancestor ids between root (exclusive) and el (exclusive), outermost
    // first — replayed as a narrowing querySelector chain on restore.
    var ancestorIds = [];
    for (var p = el.parentNode; p && p !== root && p.nodeType === 1; p = p.parentNode) {
        if (p.id) ancestorIds.unshift(p.id);
    }
    var snap = {
        el: el,
        root: root,
        id: el.id || '',
        name: el.getAttribute('name') || '',
        fieldKey: el.getAttribute('data-prompt-field') || '',
        fieldIdx: el.getAttribute('data-prompt-idx'),
        ancestorIds: ancestorIds,
        selStart: null,
        selEnd: null,
        selDir: 'none',
        scrollTop: el.scrollTop || 0,
        isContentEditable: editable
    };
    // selectionStart is null / throws for input types without a text
    // selection (number, date, email in some browsers) — guard it.
    try {
        if (typeof el.selectionStart === 'number') {
            snap.selStart = el.selectionStart;
            snap.selEnd = el.selectionEnd;
            snap.selDir = el.selectionDirection || 'none';
        }
    } catch (e) {}
    return snap;
}

function _restoreTranscriptFocus(snap) {
    if (!snap || typeof document === 'undefined') return;
    var active = document.activeElement;
    // The original node survived the rebuild (its subtree wasn't touched)
    // and still holds focus — nothing to do.
    if (snap.el && snap.el.isConnected && active === snap.el) return;
    // Never steal focus: if the user already moved to something OUTSIDE the
    // transcript (the composer, a modal …) between capture and restore, keep
    // it there. Focus that fell to <body> (or into the rebuilt root) is ours.
    if (active && active !== document.body && active !== document.documentElement &&
        !(snap.root && snap.root.isConnected && snap.root.contains(active))) return;
    var scope = (snap.root && snap.root.isConnected) ? snap.root : document;
    for (var ai = 0; ai < snap.ancestorIds.length; ai++) {
        var narrower = null;
        try { narrower = scope.querySelector('#' + _focusCssEsc(snap.ancestorIds[ai])); } catch (e) {}
        if (narrower) scope = narrower; // missing ancestors are skipped, not fatal
    }
    var el = null;
    try {
        if (snap.id) el = scope.querySelector('#' + _focusCssEsc(snap.id));
        if (!el && snap.fieldKey) {
            var keySel = '[data-prompt-field="' + _focusCssEsc(snap.fieldKey) + '"]';
            // Per-option controls (chips, checklist boxes) need the index too;
            // a keyed control without an index must not match an indexed one.
            el = scope.querySelector(snap.fieldIdx != null
                ? keySel + '[data-prompt-idx="' + _focusCssEsc(snap.fieldIdx) + '"]'
                : keySel + ':not([data-prompt-idx])');
        }
        if (!el && snap.name) el = scope.querySelector('[name="' + _focusCssEsc(snap.name) + '"]');
    } catch (e) {}
    if (!el || !el.isConnected || el === active) return;
    try { el.focus({ preventScroll: true }); } catch (e) { try { el.focus(); } catch (e2) {} }
    if (!snap.isContentEditable && snap.selStart != null) {
        // Clamped by the browser when the rebuilt value is shorter.
        try { el.setSelectionRange(snap.selStart, snap.selEnd, snap.selDir); } catch (e) {}
    }
    if (snap.scrollTop) { try { el.scrollTop = snap.scrollTop; } catch (e) {} }
}

// FIX4c: safety net for widgets parked on document.body by the moveBefore
// preservation dance below. The park → rebuild → reclaim sequence is
// synchronous, so at the END of any render every legitimately parked widget
// has been either moved back or explicitly removed — anything still sitting
// under body (a render that threw mid-way, a container wiped by another code
// path) is an orphan whose iframe would otherwise run its bridge + resize
// machinery forever, invisible. Clean it up.
// M2 (#1130): park key for a live .widget-inline card = widget id + render
// turn (data-render-msg); cards without a render turn fall back to the id.
function _parkedWidgetKey(wi) {
    var wid = wi.getAttribute('data-widget-id') || '';
    var rm = wi.getAttribute('data-render-msg');
    return (rm === null || rm === '') ? wid : wid + '@' + rm;
}

// M2: the rebuilt placeholder for a parked card — same widget AND same render
// turn when the card carries one, so per-turn cards never swap or collide.
function _findWidgetPlaceholder(root, wi) {
    var wid = wi.getAttribute('data-widget-id') || '';
    var rm = wi.getAttribute('data-render-msg');
    var esc = (typeof CSS !== 'undefined' && CSS && typeof CSS.escape === 'function') ? CSS.escape : function(s) { return String(s).replace(/["\\]/g, '\\$&'); };
    var sel = '.widget-inline[data-widget-id="' + esc(wid) + '"]';
    if (rm !== null && rm !== '') sel += '[data-render-msg="' + esc(rm) + '"]';
    var cands = root.querySelectorAll(sel);
    for (var i = 0; i < cands.length; i++) {
        if (cands[i] !== wi && !cands[i].querySelector('iframe.widget-iframe')) return cands[i];
    }
    return null;
}

function _sweepOrphanedParkedWidgets() {
    var parked = document.querySelectorAll('body > .widget-inline[data-widget-id]');
    for (var i = 0; i < parked.length; i++) {
        var iframes = parked[i].querySelectorAll('.widget-iframe');
        for (var fi = 0; fi < iframes.length; fi++) {
            if (iframes[fi].__widgetCleanup) { try { iframes[fi].__widgetCleanup(); } catch (e) {} }
        }
        parked[i].remove();
    }
}

// Shared by the full render and the R1 fast path: end-edge fade shadow for
// horizontally scrollable attachment/widget rows. Direction-aware (i18n rule
// 10): an RTL row scrolls toward the left and Chrome reports a negative
// scrollLeft, so the scrolled distance is Math.abs(scrollLeft) and the fade
// goes on the left edge (has-left-shadow) instead of the right one.
function _updateRowShadow(row) {
    var hasOverflow = row.scrollWidth > row.clientWidth + 1;
    var notAtEnd = Math.abs(row.scrollLeft) < row.scrollWidth - row.clientWidth - 5;
    var rtl = typeof i18nDir === 'function' && i18nDir() === 'rtl';
    row.classList.toggle('has-right-shadow', !rtl && hasOverflow && notAtEnd);
    row.classList.toggle('has-left-shadow', rtl && hasOverflow && notAtEnd);
}
var _rowShadowResizeBound = false;
function _attachRowScrollShadow(row) {
    _updateRowShadow(row);
    if (row._shadowBound) return;
    row._shadowBound = true;
    row.addEventListener('scroll', function() { _updateRowShadow(row); });
    // Thumbnails are width:auto, so a row only overflows once its images decode.
    row.querySelectorAll('img').forEach(function(i) {
        if (!i.complete) i.addEventListener('load', function() { _updateRowShadow(row); }, { once: true });
    });
    // Panel resize: one lazily bound, debounced window listener recomputes every row.
    if (!_rowShadowResizeBound) {
        _rowShadowResizeBound = true;
        var resizeTimer = null;
        window.addEventListener('resize', function() {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(function() {
                document.querySelectorAll('.attachments-row, .widgets-container').forEach(_updateRowShadow);
            }, 100);
        });
    }
}

// R1: conservative incremental fast path for renderMessages(). Applies ONLY
// when we previously rendered this same chat and at most the LAST previously
// rendered message changed and/or new messages were appended. Patches just
// those nodes (outerHTML swap + append) instead of rebuilding the whole
// container, then runs the post-render side effects scoped to the touched
// subtree. Returns true when the patch was applied; false = caller must do
// the full rebuild. Every structural assumption is verified against the live
// DOM before mutating — any surprise falls back to the full render.
function _tryIncrementalRender(container, isRunning, mappedParts, newSigs, savedScrollTop) {
    var prev = _lastRenderState;
    var newCount = mappedParts.length;
    var oldCount = prev.count;

    // Same chat, nothing removed, and a previous render to diff against.
    if (prev.chatId !== currentChatId) return false;
    if (oldCount < 1 || newCount < oldCount) return false;

    // #streaming-text presence must match the current run state; a transition
    // in either direction needs the full render (it creates/removes the node).
    var streamingElNow = document.getElementById('streaming-text');
    if (!!streamingElNow !== !!isRunning) return false;

    // Locate the root holding the mapped message nodes. The full render puts
    // them in #messages-inner while streaming, directly in container otherwise.
    var root;
    if (streamingElNow) {
        root = container.querySelector('#messages-inner');
        if (!root) return false; // first streaming render hasn't built the wrapper yet
    } else {
        if (container.querySelector('#messages-inner')) return false; // stale streaming wrapper
        root = container;
    }

    // Any non-tail signature change forces the full render.
    for (var i = 0; i < oldCount - 1; i++) {
        if (newSigs[i] !== prev.sigs[i]) return false;
    }
    var tailIdx = oldCount - 1;
    var tailChanged = newSigs[tailIdx] !== prev.sigs[tailIdx];

    // Widget markup in the touched range → full render so the existing
    // moveBefore iframe-preservation logic owns it. FIX2: sigs no longer
    // retain the HTML, so the check reads the ':w' widget flag each sig
    // carries (computed from the raw part at sig time) — same semantics as
    // the old substring search over old-tail + new-tail + appended HTML.
    if (tailChanged && (_sigHasWidget(prev.sigs[tailIdx]) || _sigHasWidget(newSigs[tailIdx]))) return false;
    for (var ai = oldCount; ai < newCount; ai++) {
        if (_sigHasWidget(newSigs[ai])) return false;
    }

    // The old tail node must be an id-addressable DIRECT child of root. This
    // anchors both the patch and the append, and doubles as a DOM integrity
    // check (e.g. the widget editor swapped out #messages content earlier).
    var tailEl = document.getElementById('msg-' + tailIdx);
    if (!tailEl || tailEl.parentNode !== root) return false;

    var newTailEl = tailEl;
    if (tailChanged) {
        // The replacement must be exactly ONE element carrying the same id.
        var probe = document.createElement('div');
        probe.innerHTML = mappedParts[tailIdx];
        if (probe.children.length !== 1 || probe.childNodes.length !== 1) return false;
        if (probe.firstElementChild.id !== ('msg-' + tailIdx)) return false;
        // FOCUS-KEEP: the tail may be a pending prompt_user form the user is
        // typing into (every keystroke changes its sig via promptCaptureDraft,
        // so a mid-typing render ALWAYS lands here). Re-focus the rebuilt field.
        var tailFocusSnap = _captureTranscriptFocus(container);
        tailEl.outerHTML = mappedParts[tailIdx];
        newTailEl = document.getElementById('msg-' + tailIdx);
        if (!newTailEl) return false; // defensive — should be unreachable
        _restoreTranscriptFocus(tailFocusSnap);
    }

    // Append new messages right AFTER the tail node (not beforeend) so a
    // trailing queued-user bubble can't end up in front of them.
    var appendedNodes = [];
    if (newCount > oldCount) {
        var appendHtml = '';
        for (var ni = oldCount; ni < newCount; ni++) appendHtml += mappedParts[ni];
        if (appendHtml) {
            var stopAt = newTailEl.nextElementSibling; // first pre-existing node after tail (or null)
            newTailEl.insertAdjacentHTML('afterend', appendHtml);
            var walk = newTailEl.nextElementSibling;
            while (walk && walk !== stopAt) {
                appendedNodes.push(walk);
                walk = walk.nextElementSibling;
            }
        }
    }

    // Post-render side effects, scoped to the touched nodes.
    var touched = tailChanged ? [newTailEl].concat(appendedNodes) : appendedNodes;
    for (var ti = 0; ti < touched.length; ti++) {
        var touchedNode = touched[ti];
        if (!touchedNode.querySelectorAll) continue;
        var stickies = touchedNode.querySelectorAll('details.tool-call.expanded, details.tool-result.expanded');
        for (var si = 0; si < stickies.length; si++) setupStickyObserver(stickies[si]);
        var rows = touchedNode.querySelectorAll('.attachments-row, .widgets-container');
        for (var ri = 0; ri < rows.length; ri++) _attachRowScrollShadow(rows[ri]);
    }

    // Global side effects that are cheap and idempotent (mirrors the tail of
    // the full render path).
    renderQueuedUserBubble(container);
    updateVersionSidebarVisibility();
    renderVersionSidebar();
    initializeWidgetsInView();
    renderWidgetSidebar();
    initDisplayChecklists();

    // Scroll restore — single stick-to-bottom mechanism (see 050-streaming.js):
    // sticking users are pinned via the one choke point; everyone else keeps
    // their absolute position. CLAMP-ESCAPE: the tail swap / appends above can
    // transiently clamp container.scrollTop while the DOM is mid-mutation, so
    // sticking users ALSO get a same-task seeding pin (see the full render's
    // scroll-restore comment for the mechanism) before the rAF re-pin.
    if (stickToBottom) {
        pinToBottom(container);
        scrollToBottomIfAllowed();
    } else {
        restoreChatScrollTop(container, savedScrollTop);
    }

    // FIX6/FIX4c: the tail swap above can discard expanded tool panels —
    // disconnect their orphaned sticky observers; also clear any parked
    // widget orphans left behind by an earlier interrupted full render.
    if (typeof sweepStickyObservers === 'function') sweepStickyObservers();
    _sweepOrphanedParkedWidgets();
    if (typeof gcRawCopyStore === 'function') gcRawCopyStore();
    return true;
}

// Both streaming insertion and a full timeline rebuild own thinking state by
// the source message, not the block's shifting timeline position. Read legacy
// keys/nodes only as a fallback so an explicit collapsed state stays collapsed.
function _renderCompactThinking(msgIdx, thinking, blockIndex, tlIdx, defaultOpen) {
    var key = 'msg-' + msgIdx;
    var chatKey = (currentChatId || '_') + ':';
    var expanded = thinkingExpandedState[chatKey + key];
    if (expanded === undefined) {
        var owned = document.querySelector('.thinking[data-thinking-msg="' + msgIdx + '"]');
        if (owned && (!owned.hasAttribute('data-thinking-chat') || owned.getAttribute('data-thinking-chat') === (currentChatId || '_'))) expanded = owned.open;
    }
    if (expanded === undefined && blockIndex != null && tlIdx != null) {
        expanded = thinkingExpandedState[chatKey + blockIndex + '-' + tlIdx];
        if (expanded === undefined) {
            var legacy = document.querySelector('#msg-' + blockIndex + ' .thinking[data-tl-idx="' + tlIdx + '"]');
            // Never borrow a different message's state after timeline reordering.
            if (legacy && !legacy.hasAttribute('data-thinking-msg')) expanded = legacy.open;
        }
    }
    if (expanded === undefined) expanded = defaultOpen;
    return '<details class="thinking" data-thinking-msg="' + msgIdx + '" data-thinking-chat="' + escapeHtml(currentChatId || '_') + '"' +
        (tlIdx != null ? ' data-tl-idx="' + tlIdx + '"' : '') + (expanded ? ' open' : '') +
        ' ontoggle="toggleThinkingState(\'' + key + '\', this)">' +
        '<summary><span class="thinking-status">' + t('Thought process') + '</span></summary>' +
        '<div class="thinking-content">' + escapeHtml(thinking) + '</div></details>';
}

function renderMessages() {
    // Skip DOM rebuilds while the CURRENT chat's silent hooks run (prevents
    // flash) — per-chat gate (_isChatInSilentHook, tools/120-actions.js), so
    // another chat's hidden title/tldr/links turn never blocks re-renders of
    // the chat the user is viewing. Still only bail when the container
    // already shows the current chat: a chat SWITCH (detected by
    // _lastRenderState.chatId !== currentChatId) must always rebuild — safe
    // against hook flash, because the full render path filters hook messages
    // and their responses (isHookMessage checks below).
    if (typeof _isChatInSilentHook === 'function' && _isChatInSilentHook(currentChatId) && _lastRenderState.chatId === currentChatId) return;

    // B-B1: widget chat mode (the dashboard widget editor running inline) reuses
    // the #messages container via renderWidgetInChat. If a background agent loop
    // for the same chat (or widget chat mode opened *over* a streaming chat)
    // calls renderMessages, it would clobber the widget editor UI mid-edit.
    // Skip the rebuild while widget mode is active — closeWidgetChatMode triggers
    // a normal render when the user exits.
    if (typeof currentEditingWidget !== 'undefined' && currentEditingWidget) return;

    // Shadow the global `isRunning`: treat as streaming only if THIS chat is the
    // active streaming chat. The global flag is true whenever ANY chat is streaming,
    // including background action chats — but for rendering, we only care about the
    // chat the user is currently viewing. Without this scope, switching to a chat
    // while a background action streams would hide that chat's final assistant
    // message (because branches like `!(isRunning && block.isLastBlock)` falsely
    // assumed the visible chat was still streaming).
    // SILENT-HOOK-OPEN-FIX: additionally treat a SILENT after-response hook run
    // (auto title/tldr/links — _isChatInSilentHook, tools/120-actions.js) as NOT
    // streaming for render purposes. The hook run re-sets runningChatIds /
    // activeStreamingChatId, but its stream is invisible (suppressed by the
    // silent-hook gates), so nothing ever lands in #streaming-text. Without this,
    // opening/switching to the chat WHILE its hooks run did a full rebuild with
    // isRunning=true and the `!(isRunning && block.isLastBlock)` / `!isRunning`
    // branches below suppressed the final answer's content — the user saw their
    // last output missing until the hook run finished. From the user's point of
    // view the chat is DONE the moment the visible answer landed, so render it
    // as done. Hook rows themselves stay hidden via the isHookMessage checks.
    var isRunning = window.isRunning && activeStreamingChatId === currentChatId &&
        !(typeof _isChatInSilentHook === 'function' && _isChatInSilentHook(currentChatId));

    var container = document.getElementById('messages');
    var chat = chats[currentChatId];

    // Display eager-render index is memoized per render pass
    // (tools/090-display-templates.js): start every pass fresh.
    if (typeof getDisplayHtmlForMessage === 'function' && getDisplayHtmlForMessage.resetPass) getDisplayHtmlForMessage.resetPass();

    // Update context indicator
    updateContextIndicator();

    updateInputPosition();
    
    if (!container) return; // Guard against null container

    // C2-ui MSG-EVICT: the viewed chat can still be an evicted skeleton (no
    // `messages`, core/130) in the window between selectChat and its
    // hydration. Show a loading row instead of throwing (or showing the
    // misleading empty state), hydrate, and re-render once — only while it
    // is still the viewed chat and only if the messages actually came back
    // (ensureChatPayloads never rejects; a miss keeps the skeleton, so no loop).
    if (chat && !Array.isArray(chat.messages)) {
        var _skId = currentChatId;
        container.innerHTML = '<div class="messages-loading" role="status">' + escapeHtml(t('Loading messages…')) + '</div>';
        _lastRenderState = { chatId: _skId, count: 0, sigs: [] }; // R1: container wiped
        var _skInput = document.getElementById('input-area');
        var _skEmpty = _skInput && _skInput.querySelector('.empty-state');
        if (_skEmpty) _skEmpty.remove();
        if (chat._messagesEvicted && typeof ensureChatPayloads === 'function') {
            Promise.resolve(ensureChatPayloads(_skId)).then(function() {
                var _skNow = chats[_skId];
                if (currentChatId === _skId && _skNow && Array.isArray(_skNow.messages)) {
                    try { renderMessages(); } catch (e) {}
                } else if (currentChatId === _skId && _skNow && !Array.isArray(_skNow.messages)) {
                    // Load failed (chat stays a skeleton): replace the
                    // otherwise-permanent loading row with an error + Retry
                    // that re-enters this same path (ensureChatPayloads retries).
                    var _skBox = document.getElementById('messages');
                    if (!_skBox) return;
                    var _skErr = document.createElement('div');
                    _skErr.className = 'messages-loading';
                    _skErr.setAttribute('role', 'alert');
                    var _skMsg = document.createElement('span');
                    _skMsg.textContent = t('Storage unavailable — chat history could not be loaded. Try restarting Chrome.');
                    var _skBtn = document.createElement('button');
                    _skBtn.type = 'button';
                    _skBtn.style.marginLeft = '8px';
                    _skBtn.textContent = t('Retry');
                    _skBtn.addEventListener('click', function() {
                        if (currentChatId === _skId) { try { renderMessages(); } catch (e) {} }
                    });
                    _skErr.appendChild(_skMsg);
                    _skErr.appendChild(_skBtn);
                    _skBox.innerHTML = '';
                    _skBox.appendChild(_skErr);
                }
            }, function() {});
        }
        if (typeof updateScrollToBottomButton === 'function') updateScrollToBottomButton(); // S4
        return;
    }

    if (!chat || chat.messages.length === 0) {
        container.innerHTML = '';
        _lastRenderState = { chatId: currentChatId, count: 0, sigs: [] }; // R1: container wiped
        // Show empty state in input area
        var inputArea = document.getElementById('input-area');
        if (inputArea && !inputArea.querySelector('.empty-state')) {
            var emptyDiv = document.createElement('div');
            emptyDiv.className = 'empty-state';
            emptyDiv.textContent = t('Start a conversation');
            inputArea.insertBefore(emptyDiv, inputArea.firstChild);
        }
        if (typeof updateScrollToBottomButton === 'function') updateScrollToBottomButton(); // S4
        return;
    } else {
        // Remove empty state from input area if present
        var inputArea = document.getElementById('input-area');
        if (inputArea) {
            var existingEmpty = inputArea.querySelector('.empty-state');
            if (existingEmpty) existingEmpty.remove();
        }
    }
    
    // MEMWIN: first rendered message index for this chat. All block/index
    // math below stays ABSOLUTE (mappedParts index === message index);
    // windowing only short-circuits the per-message HTML to ''.
    var winStart = _getWindowStart(chat);

    // Find user message indices to know where to insert inline changes
    var userMsgIndices = [];
    chat.messages.forEach(function(msg, idx) {
        if (msg.role === 'user') userMsgIndices.push(idx);
    });
    
    // Block ownership — needed by BOTH render paths (hoisted out of the compact-only
    // branch below for the F15 follow-up). One forward pass computes:
    //   lastUserMsgIdx  — index of the last visible user message (the "last" response
    //                     block is the one anchored on it); -1 if none.
    //   blockOwnerIdx[i] — index of the nearest visible user message at or before
    //                     message i (-1 if none). For an assistant message this is
    //                     the user turn that owns its response block.
    // Hidden hook user messages are skipped, matching the compact grouping below.
    var lastUserMsgIdx = -1;
    var blockOwnerIdx = new Array(chat.messages.length);
    for (var oi = 0; oi < chat.messages.length; oi++) {
        var _om = chat.messages[oi];
        if (_om.role === 'user' && !(_om.isHookMessage && !hooksEnabled.showHookMessages)) {
            lastUserMsgIdx = oi;
        }
        blockOwnerIdx[oi] = lastUserMsgIdx;
    }

    // In compact mode, collect everything grouped by response block (between user messages)
    var responseBlocks = [];
    if (compactToolCalls) {
        // Group everything by response block
        var currentBlock = null;
        chat.messages.forEach(function(msg, msgIdx) {
            if (msg.role === 'user' && !(msg.isHookMessage && !hooksEnabled.showHookMessages)) {
                // Start a new block after each user message
                if (currentBlock) {
                    responseBlocks.push(currentBlock);
                }
                currentBlock = {
                    userMsgIdx: msgIdx,
                    toolCalls: [],
                    toolResults: [],
                    metrics: [],
                    assistantMsgs: [],
                    timeline: [], // Chronological list of thinking and tool calls
                    isStreaming: false,
                    lastToolName: null,
                    lastStatusMessage: null, // Human-friendly status message from last tool call
                    finalStatusMessage: null, // Same, minus hook tools and update_action_state (finished header)
                    pendingToolName: null, // Newest call while it streams without a status_message yet
                    firstAssistantIdx: -1,
                    hasFinalAnswer: false // True when agent has sent final answer (not streaming)
                };
            } else if (msg.role === 'assistant' && currentBlock) {
                // Skip assistant responses to hook messages (don't add to block)
                var isHookResponse = false;
                if (!hooksEnabled.showHookMessages) {
                    for (var pi = msgIdx - 1; pi >= 0; pi--) {
                        if (chat.messages[pi].role === 'user') { 
                            if (chat.messages[pi].isHookMessage) isHookResponse = true;
                            break; 
                        }
                    }
                }
                if (isHookResponse) return; // Skip this message entirely
                if (currentBlock.firstAssistantIdx === -1) currentBlock.firstAssistantIdx = msgIdx;
                if (msg.isStreaming) currentBlock.isStreaming = true;
                if (msg.metrics) currentBlock.metrics.push(msg.metrics);
                currentBlock.assistantMsgs.push({ msg: msg, msgIdx: msgIdx });
                // Check if this is a final answer (content without tool_calls and not streaming)
                if (msg.content && !msg.tool_calls && !msg.isStreaming) {
                    currentBlock.hasFinalAnswer = true;
                }
                // Add thinking to timeline
                if (msg.thinking) {
                    currentBlock.timeline.push({ type: 'thinking', thinking: msg.thinking, msgIdx: msgIdx });
                }
                // Add intermediate content to timeline ONLY if this message also has tool_calls
                // (meaning it's truly intermediate, not the final answer)
                if (msg.content && msg.content.trim() && msg.tool_calls) {
                    currentBlock.timeline.push({ type: 'content', content: msg.content, msgIdx: msgIdx });
                    currentBlock.lastIntermediateContent = msg.content; // Track for display outside collapsible
                }
                if (msg.tool_calls) {
                    var hasSetChatTitleCompleted = false;
                    msg.tool_calls.forEach(function(tc, tcIdx) {
                        // Check if a hook tool call (set_chat_title / set_tldr) has completed (has a result)
                        if (isHookToolName(tc.function.name)) {
                            for (var ri = msgIdx + 1; ri < chat.messages.length; ri++) {
                                var rm = chat.messages[ri];
                                if (rm.role === 'tool' && rm.tool_call_id === tc.id) {
                                    hasSetChatTitleCompleted = true;
                                    break;
                                }
                                if (rm.role === 'user') break;
                            }
                            if (!showApiStats) return; // Skip adding to timeline but still tracked completion
                        }
                        // Find the result for this tool call
                        var resultContent = '';
                        var hasResult = false;
                        var resultMsgIdx = -1;
                        for (var ri = msgIdx + 1; ri < chat.messages.length; ri++) {
                            var rm = chat.messages[ri];
                            if (rm.role === 'tool' && rm.tool_call_id === tc.id) {
                                // Atomic-placeholder seeded by seedPlaceholderToolResults before
                                // execution — NOT a real result yet. Leave hasResult=false so the
                                // spinner stays and the literal "[Tool call pending — agent runtime
                                // restarted…]" text never leaks into the UI during a healthy run.
                                // The row will get a real result via recordToolResult, which clears
                                // _placeholder, and the next render will pick it up normally.
                                if (rm._placeholder) break;
                                resultContent = typeof rm.content === 'string' ? rm.content : JSON.stringify(rm.content);
                                hasResult = true;
                                resultMsgIdx = ri;
                                break;
                            }
                            if (rm.role === 'user') break;
                        }
                        // Find pending approval for this tool call (match by toolCallId only to avoid
                        // one approval matching multiple tool calls with the same name)
                        var approval = null;
                        for (var ai = msgIdx + 1; ai < chat.messages.length; ai++) {
                            var am = chat.messages[ai];
                            if (am.role === 'approval' && am.toolCallId === tc.id) {
                                approval = { msg: am, approvalIdx: ai, tcIdx: tcIdx, msgIdx: msgIdx };
                                break;
                            }
                            if (am.role === 'user') break;
                        }
                        // Check if this is an html_widget tool
                        var isWidget = tc.function.name === 'html_widget';
                        var toolItem = { tc: tc, result: resultContent, hasResult: hasResult, msgIdx: msgIdx, resultMsgIdx: resultMsgIdx, tcIdx: tcIdx, approval: approval, isWidget: isWidget };
                        currentBlock.toolCalls.push(toolItem);
                        // Add tool call to timeline
                        currentBlock.timeline.push({ type: 'tool', item: toolItem });
                        currentBlock.lastToolName = TOOL_DISPLAY_NAMES[tc.function.name] || tc.function.name;
                        // Extract status_message for display in collapsible header (works with partial JSON during streaming)
                        var blockStatusMsg = extractStatusMessage(tc.function.arguments);
                        if (blockStatusMsg) {
                            currentBlock.lastStatusMessage = blockStatusMsg;
                            if (!isHookToolName(tc.function.name) && tc.function.name !== 'update_action_state') currentBlock.finalStatusMessage = blockStatusMsg;
                        }
                        currentBlock.pendingToolName = msg.isStreaming && !blockStatusMsg ? currentBlock.lastToolName : null;
                    });
                    // If ALL tool calls were hook tools (set_chat_title / set_tldr) and
                    // completion was tracked, mark as final answer
                    var allHookTools = msg.tool_calls.every(function(tc) { return isHookToolName(tc.function.name); });
                    if (hasSetChatTitleCompleted && msg.tool_calls.length > 0 && allHookTools) {
                        currentBlock.hasFinalAnswer = true;
                    }
                }
                // Add metrics to timeline after this message's tool calls (so it shows in correct location)
                if (msg.metrics && showApiStats) {
                    currentBlock.timeline.push({ type: 'metrics', metrics: msg.metrics, msgIdx: msgIdx });
                }
            } else if (msg.role === 'tool' && currentBlock) {
                // Skip tool results for hook responses
                if (!hooksEnabled.showHookMessages) {
                    // Find the assistant message that made this tool call
                    for (var ti = msgIdx - 1; ti >= 0; ti--) {
                        if (chat.messages[ti].role === 'assistant' && chat.messages[ti].tool_calls) {
                            // Check if this assistant message was a hook response
                            for (var pi = ti - 1; pi >= 0; pi--) {
                                if (chat.messages[pi].role === 'user') {
                                    if (chat.messages[pi].isHookMessage) return; // Skip this tool result
                                    break;
                                }
                            }
                            break;
                        }
                    }
                }
                currentBlock.toolResults.push({ msg: msg, msgIdx: msgIdx });
            }
        });
        // Push the last block
        if (currentBlock) {
            responseBlocks.push(currentBlock);
        }
    }

    // Map response blocks by their userMsgIdx for quick lookup
    var blocksByUserIdx = {};
    responseBlocks.forEach(function(block, blockIdx) {
        block.isLastBlock = (blockIdx === responseBlocks.length - 1);
        blocksByUserIdx[block.userMsgIdx] = block;
    });
    
    // SCROLL-SWITCH guard: when the DOM still shows ANOTHER chat, its
    // scrollTop belongs to that chat — restoring it into this one landed the
    // new chat at an arbitrary position "based on the last chat". A chat
    // change always opens following (lands at the bottom).
    if (_lastRenderState.chatId && _lastRenderState.chatId !== currentChatId && !stickToBottom) stickToBottom = true;
    // Save scroll position before DOM rebuild - widgets will temporarily lose height
    var savedScrollTop = container.scrollTop;

    // Save collapsed state of attachment groups so re-render doesn't re-expand them
    var closedAttachmentGroups = {};
    container.querySelectorAll('details.attachments-details').forEach(function(d) {
        if (!d.open) closedAttachmentGroups[d.dataset.groupIdx] = true;
    });
    var closedWidgetGroups = {};
    container.querySelectorAll('details.widgets-details').forEach(function(d) {
        if (!d.open) closedWidgetGroups[d.dataset.widgetGroupIdx] = true;
    });

    // Track attachments already rendered as part of a group
    var processedAttachments = {};

    var usedSubMessages = []; // One standalone callout suppresses only its paired lifecycle notice.
    var _renderOneMessagePart = function(msg, index) {
        // MEMWIN: out-of-window messages produce NO markup (not even a hidden
        // placeholder div). winStart sits on a turn boundary, so attachment
        // groups and compact-mode blocks never straddle the cut.
        if (index < winStart) return '';
        var html = '';

        // Check for attachment grouping (screenshot, pdf, file should wrap together)
        // Skip hidden messages (tool, approval, browser_context) when checking adjacency
        var isAttachment = isAttachmentRole(msg.role);

        // If this attachment was already rendered as part of a group, return hidden placeholder.
        // RG-B9 (NEW-T11-3): the visible copy in the group's .attachments-row owns
        // id="msg-N"; the placeholder keeps the slot and its `message` class (120
        // overlay nth-child / .message fallback) but must not repeat the id.
        if (isAttachment && processedAttachments[index]) {
            return '<div class="message ' + msg.role + '" data-grouped-msg="' + index + '" style="display:none;"></div>';
        }

        var prevVisibleMsg = findAdjacentForAttachmentGroup(chat.messages, index, -1);
        var prevIsAttachment = prevVisibleMsg && isAttachmentRole(prevVisibleMsg.role);

        // Render entire attachment group at the first attachment's position
        // This prevents non-attachment messages between group members from being nested inside the wrapper
        if (isAttachment && !prevIsAttachment) {
            // Collect all attachments in this group
            var groupIndices = [index];
            var j = index + 1;
            while (j < chat.messages.length) {
                if (chat.messages[j].role === 'user') break;
                if (isAttachmentRole(chat.messages[j].role)) groupIndices.push(j);
                j++;
            }
            var attachCount = groupIndices.length;
            // Label reflects what the group actually contains: roles are
            // 'screenshot' | 'pdf' | 'file' (see isAttachmentRole).
            var screenshotCount = groupIndices.filter(function(gIdx) {
                return chat.messages[gIdx].role === 'screenshot';
            }).length;
            var groupLabel;
            if (screenshotCount === attachCount) groupLabel = attachCount > 1 ? t('Screenshots ({count})', { count: attachCount }) : t('Screenshots');
            else if (screenshotCount === 0) groupLabel = attachCount > 1 ? t('Files ({count})', { count: attachCount }) : t('Files');
            else groupLabel = attachCount > 1 ? t('Attachments ({count})', { count: attachCount }) : t('Attachments');
            var groupOpen = closedAttachmentGroups[index] ? '' : ' open';
            html += '<details class="attachments-details" data-group-idx="' + index + '"' + groupOpen + '><summary class="attachments-summary"><span class="screenshot-icon">' + UI_ICONS.eye + '</span> ' + groupLabel + '</summary><div class="attachments-row">';
            // Render all attachments in the group and close the wrapper
            for (var gi = 0; gi < groupIndices.length; gi++) {
                html += renderAttachmentContent(chat.messages[groupIndices[gi]], groupIndices[gi]);
                if (gi > 0) processedAttachments[groupIndices[gi]] = true;
            }
            html += '</div></details>';
            return html;
        }

        // Check if this is the last message before a user message (or end of chat)
        // If so, render inline changes for the previous user's request
        var isLastBeforeNextUser = false;
        var prevUserMsgIdx = -1;
        for (var i = userMsgIndices.length - 1; i >= 0; i--) {
            if (userMsgIndices[i] < index) {
                prevUserMsgIdx = userMsgIndices[i];
                var nextUserIdx = userMsgIndices[i + 1] || chat.messages.length;
                if (index === nextUserIdx - 1) {
                    isLastBeforeNextUser = true;
                }
                break;
            }
        }
        
        if (msg.role === 'user') {
            // Hide hook messages unless showHookMessages is enabled
            if (msg.isHookMessage && !hooksEnabled.showHookMessages) {
                return '<div class="message user" id="msg-' + index + '" style="display:none;"></div>';
            }
            // Before rendering user message, check if we need to show changes from previous block
            // If the message was cached (long paste), show a collapsed scrollable preview with an expand toggle.
            var userBodyHtml;
            var isSubNoticeRow = false;
            // SUB-NOTICE-META (B part 2b): an injected notice row that was
            // cached before 020 stopped caching them renders as cards below.
            if (msg.cachedContentId && !(typeof _isInjectedSubNoticeRow === 'function' && _isInjectedSubNoticeRow(msg))) {
                var sizeKB = Math.round((msg.content || '').length / 1024);
                var lines = (msg.content || '').split('\n').length;
                var expanded = !!userMsgExpandedState[(currentChatId || '_') + ':' + index];
                var badge = '<div class="user-cached-badge" title="' + escapeHtml(t('This long message is cached. The agent reads it via cached_content_read/search/outline (content_id: {id}).', { id: msg.cachedContentId })) + '">' + UI_ICONS.cache + ' ' + tn(lines, 'Cached · {size}KB · {count} line', 'Cached · {size}KB · {count} lines', { size: sizeKB }) + '</div>';
                var toggleLabel = expanded ? t('Collapse') : t('Expand');
                var toggleTitle = expanded ? t('Collapse full message') : t('Expand full message');
                var toggleClass = 'user-cached-toggle' + (expanded ? ' expanded' : '');
                var toggleBtn = '<button class="' + toggleClass + '" onclick="toggleUserMsgExpanded(' + index + ')" title="' + escapeHtml(toggleTitle) + '">' + UI_ICONS.chevronDown + ' ' + toggleLabel + '</button>';
                var bodyClass = 'user-text user-text-cached' + (expanded ? ' expanded' : '');
                userBodyHtml = badge + '<div class="' + bodyClass + '">' + escapeHtml(msg.content) + '</div>' + toggleBtn;
            } else {
                // Render user messages as markdown (same pipeline as assistant
                // content). formatContent() escapes HTML before applying
                // markdown, so this is safe for arbitrary user input. Block
                // elements (headers, lists, code blocks) need a div, not a span.
                // Sub-agent task messages ("## Task") benefit directly.
                var rawUser = (typeof msg.content === 'string') ? msg.content : String(msg.content == null ? '' : msg.content);
                // Agent-communication notices — sub→parent final reports
                // (_wakeParentOnReport), mid-flight lifecycle updates
                // (_notifySubLifecycle) and parent→sub inbox drains
                // (_formatInboxDrain), all core/097 — render as designed
                // callout cards (final / progress / inbound variants) via
                // renderSubReportNotices (175-sub-agent-ui.js). Gated on
                // msg.injected so a USER quoting a notice keeps the normal
                // bubble; mixed injected rows (notice coalesced with other
                // queued text) keep non-notice segments on the normal path.
                var noticeCandidates = chat.messages.slice(winStart, index);
                // Identity matching may look forward, but only within this render window.
                noticeCandidates.deliveryRows = chat.messages.slice(winStart);
                noticeCandidates.nextRow = chat.messages[index + 1];
                var subNoticeHtml = (msg.injected && typeof renderSubReportNotices === 'function')
                    ? renderSubReportNotices(rawUser, noticeCandidates, usedSubMessages, msg.subNotices) : null;
                if (subNoticeHtml === '') return '<div id="msg-' + index + '" hidden></div>';
                if (subNoticeHtml != null) {
                    isSubNoticeRow = true;
                    userBodyHtml = subNoticeHtml;
                } else {
                    userBodyHtml = '<div class="user-text user-text-md">' + formatContent(rawUser) + '</div>';
                }
            }
            return '<div class="message user' + (isSubNoticeRow ? ' sub-notice-msg' : '') + '" id="msg-' + index + '" onmouseenter="refreshUserMsgNav(this)"><div class="msg-actions"><button class="edit-msg-btn" onclick="editMessage(' + index + ')" title="' + escapeHtml(t('Edit and branch')) + '">' + UI_ICONS.edit + '</button><button class="copy-msg-btn" onclick="copyMessageText(' + index + ')" title="' + escapeHtml(t('Copy message')) + '">' + UI_ICONS.copy + '</button>' + _userMsgNavButtonsHtml() + '</div><div class="message-content">' + userBodyHtml + '</div></div>';
        } else if (msg.role === 'assistant') {
            // Hide assistant responses to hook messages unless showHookMessages is enabled
            if (!hooksEnabled.showHookMessages) {
                var prevUserMsg = null;
                for (var pi = index - 1; pi >= 0; pi--) {
                    if (chat.messages[pi].role === 'user') { prevUserMsg = chat.messages[pi]; break; }
                }
                if (prevUserMsg && prevUserMsg.isHookMessage) {
                    return '<div class="message assistant" id="msg-' + index + '" style="display:none;"></div>';
                }
            }
            
            // Compact mode: render collapsible area with thinking + tools at the TOP on first assistant msg
            if (compactToolCalls) {
                // Find the response block for this assistant message
                var blockUserIdx = -1;
                for (var bi = index - 1; bi >= 0; bi--) {
                    if (chat.messages[bi].role === 'user' && !(chat.messages[bi].isHookMessage && !hooksEnabled.showHookMessages)) {
                        blockUserIdx = bi;
                        break;
                    }
                }
                var block = blocksByUserIdx[blockUserIdx];
                
                // Check if this is the first assistant message in the block
                var isFirstAssistant = block && block.firstAssistantIdx === index;
                
                // Check if this is the last assistant message with content (final answer)
                // First try: last assistant message with content but NO tool_calls (pure content response)
                // Fallback: last assistant message with content (even if it also has tool_calls)
                var isLastAssistant = false;
                var lastAssistantIdx = -1;
                var lastAssistantWithContentIdx = -1;
                if (block) {
                    for (var lai = block.assistantMsgs.length - 1; lai >= 0; lai--) {
                        var amsg = block.assistantMsgs[lai].msg;
                        // Track last assistant with any content
                        if ((amsg.content || amsg.isStreaming) && lastAssistantWithContentIdx === -1) {
                            lastAssistantWithContentIdx = block.assistantMsgs[lai].msgIdx;
                        }
                        // Prefer one with content but NO tool_calls (pure content response)
                        if ((amsg.content || amsg.isStreaming) && !amsg.tool_calls) {
                            lastAssistantIdx = block.assistantMsgs[lai].msgIdx;
                            break;
                        }
                    }
                    // If no pure content message found, use the last with any content
                    if (lastAssistantIdx === -1) lastAssistantIdx = lastAssistantWithContentIdx;
                    isLastAssistant = (index === lastAssistantIdx);
                }
                
                var isIntermediate = !isFirstAssistant && !isLastAssistant;
                // In compact mode, intermediate assistants never render content (tools go on first,
                // content on last). Hide them to prevent empty divs creating gaps.
                if (isIntermediate) {
                    return '<div class="message assistant" id="msg-' + index + '" style="display:none;"></div>';
                }
                // During streaming, non-first assistant content is in #streaming-text, not message divs
                if (isRunning && !isFirstAssistant && block && block.isStreaming) {
                    return '<div class="message assistant" id="msg-' + index + '" style="display:none;"></div>';
                }
                var html = '<div class="message assistant" id="msg-' + index + '">';
                
                // On FIRST assistant message, render the collapsible area with thinking + all tools
                // Also show when streaming (even if timeline is empty) so user sees immediate feedback
                // A metrics-only timeline (hook-only turn with its calls hidden,
                // or a plain text answer with API stats on) must not render a
                // pointless "0 tool calls" expander around just the API-stats row —
                // that row renders bare via the metrics fallback below (~:902).
                var hasVisibleTimeline = block && block.timeline.some(function(it) { return it.type !== 'metrics'; });
                if (isFirstAssistant && block && (hasVisibleTimeline || block.isStreaming)) {
                    // Use stored state to preserve expanded state during streaming updates
                    // Fall back to DOM check for backwards compatibility, then default to collapsed
                    // B2: read with the same chatId-scoped key the toggle handler writes.
                    var compactKey = (currentChatId || '_') + ':' + index;
                    var isExpanded = compactAreaExpandedState[compactKey];
                    if (isExpanded === undefined) {
                        var compactAreaEl = document.querySelector('#msg-' + index + ' .compact-tools-area');
                        isExpanded = compactAreaEl ? compactAreaEl.open : false;
                    }
                    // Show tool count only when agent has finished (hasFinalAnswer), otherwise show status message or tool name
                    // Non-last blocks are always done (conversation moved past them, e.g. after message injection)
                    //
                    // BUG FIX: the spinner used to spin forever on any chat whose last block ended on
                    // a tool call without a trailing assistant-text message. Two cases hit this hard:
                    //   1. Sub-agent chats end with `report_to_parent` — there is no final answer
                    //      that follows, so `hasFinalAnswer` is never set and the spinner kept
                    //      spinning every time you opened the transcript.
                    //   2. Any chat that was interrupted (browser closed mid-run, network drop)
                    //      can be persisted with no final-answer message and stale isStreaming flags.
                    // Gate on `isChatRunning` so the spinner is only ever drawn for a chat that
                    // genuinely has a live agent loop. If the chat is dormant, there is nothing
                    // to spin for — done is done.
                    var chatActuallyRunning = (typeof isChatRunning === 'function') && isChatRunning(currentChatId);
                    var agentDone = !chatActuallyRunning || !block.isLastBlock || (block.hasFinalAnswer && !block.isStreaming);
                    // Pre-tool-call placeholder: when the model is still streaming with no
                    // status_message and no tool name yet, three concurrent chats would all
                    // show the same generic 'Processing...' — looks like a leak even though
                    // each panel is reading its own block. Pick a phase-specific label so
                    // the user can tell what stage each chat is in.
                    var streamingPlaceholder;
                    if (block.timeline.some(function(it) { return it.type === 'thinking'; })) {
                        streamingPlaceholder = t('Thinking…');
                    } else {
                        streamingPlaceholder = t('Awaiting response…');
                    }
                    // Live transport-level status (429/529 backoff, concurrents
                    // park) takes precedence over the generic placeholder while
                    // the run is live — without this, a re-render during backoff
                    // reset the status line to a bare "Thinking…" and the user
                    // stared at a silent spinner for the whole retry window.
                    var liveTransport = (!agentDone && typeof _transportStatusText === 'function') ? _transportStatusText(currentChatId) : null;
                    // A call still streaming without a status shows its own title, not the previous call's status.
                    var liveStatus = (!agentDone && !block.pendingToolName && block.lastStatusMessage) || '';
                    var statusText;
                    if (agentDone) {
                        statusText = tn(block.toolCalls.length, '{count} tool call', '{count} tool calls');
                        if (block.finalStatusMessage) statusText = block.finalStatusMessage + ' · ' + statusText;
                    } else {
                        statusText = liveTransport || (block.pendingToolName && t(block.pendingToolName)) || liveStatus || (typeof _thinkingProgressText === 'function' && _thinkingProgressText(currentChatId)) || (block.lastToolName && t(block.lastToolName)) || streamingPlaceholder;
                    }
                    var spinnerClass = agentDone ? '' : ' streaming';

                    html += '<details class="compact-tools-area' + spinnerClass + '"' + (isExpanded ? ' open' : '') + ' ontoggle="toggleCompactAreaState(' + index + ', this)">';
                    html += '<summary class="compact-tools-summary">';
                    if (agentDone) {
                        html += '<span class="compact-tools-icon">' + UI_ICONS.tool + '</span>';
                    } else {
                        html += '<span class="compact-tools-spinner"></span>';
                    }
                    // data-status: app/036 keeps this text while thinking progress arrives.
                    html += '<span class="compact-tools-status" data-status="' + escapeHtml(liveStatus) + '">' + escapeHtml(statusText) + '</span>';
                    html += '<span class="compact-tools-chevron">' + UI_ICONS.chevronDown + '</span>';
                    html += '</summary>';
                    html += '<div class="compact-tools-content">';
                    
                    // Render timeline items in chronological order (thinking interleaved with tools)
                    // Use EXACT same rendering as non-compact mode
                    block.timeline.forEach(function(timelineItem, tlIdx) {
                        if (timelineItem.type === 'thinking') {
                            html += _renderCompactThinking(timelineItem.msgIdx, timelineItem.thinking, index, tlIdx, false);
                        } else if (timelineItem.type === 'content') {
                            // Show intermediate content in their chronological location
                            // Skip last assistant content (shown in its own message div after screenshots)
                            if (timelineItem.msgIdx !== lastAssistantIdx) {
                                html += '<div class="message-content">' + formatContent(timelineItem.content) + '</div>';
                            }
                        } else if (timelineItem.type === 'tool') {
                            var item = timelineItem.item;
                            var tc = item.tc;
                            var tcKey = 'tc-' + item.msgIdx + '-' + item.tcIdx;
                            var tcEl = document.getElementById(tcKey);
                            var tcOpen = tcEl ? tcEl.open : false;
                            var tcFullHeight = false;

                            // Extract status_message from tool arguments (works with partial JSON during streaming)
                            var compactStatusMessage = extractStatusMessage(tc.function.arguments);

                            html += '<details class="tool-call' + (item.hasResult ? ' has-result' : '') + '" id="' + tcKey + '"' + (tcOpen ? ' open' : '') + ' onclick="toggleToolCallExpanded(' + item.msgIdx + ', ' + item.tcIdx + ', this)">';
                            html += '<summary>';
                            if (compactStatusMessage) {
                                html += '<span class="tool-status-message">' + escapeHtml(compactStatusMessage) + '</span>';
                            }
                            html += '<span class="tool-name">' + getToolIcon(tc.function.name) + ' ' + escapeHtml(TOOL_DISPLAY_NAMES[tc.function.name] ? t(TOOL_DISPLAY_NAMES[tc.function.name]) : tc.function.name) + '</span>';
                            if (item.hasResult) {
                                // The badge used to be an unconditional green check, so a
                                // failed call read as SUCCESS and the error was only
                                // visible after expanding the panel.
                                html += toolResultIsError(item.result)
                                    ? '<span class="tool-result-badge error" style="color: var(--danger);" title="' + escapeHtml(t('Tool call failed')) + '">' + UI_ICONS.alert + '</span>'
                                    : '<span class="tool-result-badge" title="' + escapeHtml(t('Tool call succeeded')) + '">' + UI_ICONS.check + '</span>';
                            }
                            html += '</summary>';
                            var argsCopyId = storeRawCopy(maskSecretToolArgs(tc.function.arguments));
                            html += '<div class="tool-args-wrapper" data-copy-id="' + argsCopyId + '">';
                            html += '<button class="tool-expand-btn" onclick="toggleToolExpand(this, event)" title="' + escapeHtml(t('Expand')) + '">⤢</button>';
                            html += '<pre class="tool-args">' + formatJsonPretty(maskSecretToolArgs(tc.function.arguments)) + '</pre>';
                            html += '<button class="tool-copy-btn" onclick="copyCodeBlock(this, event)" title="' + escapeHtml(t('Copy')) + '">' + UI_ICONS.copy + '</button></div>';

                            // Render tool result inline within the same panel
                            if (item.hasResult) {
                                var resultContent = formatJsonPretty(item.result);
                                var resultCopyId = storeRawCopy(item.result);
                                html += '<div class="tool-result-section"><div class="tool-result-wrapper" data-copy-id="' + resultCopyId + '">';
                                html += '<button class="tool-result-expand-btn" onclick="toggleToolExpand(this, event)" title="' + escapeHtml(t('Expand')) + '">⤢</button>';
                                html += '<pre>' + resultContent + '</pre>';
                                html += '<button class="tool-copy-btn" onclick="copyCodeBlock(this, event)" title="' + escapeHtml(t('Copy')) + '">' + UI_ICONS.copy + '</button></div></div>';
                            }
                            html += '</details>';
                        } else if (timelineItem.type === 'metrics') {
                            // Render metrics in chronological location
                            html += formatMetrics(timelineItem.metrics);
                        }
                    });
                    
                    html += '</div></details>';

                    // Render widgets OUTSIDE the collapsible in a grouped container
                    var blockWidgetHtml = '';
                    var blockDisplayHtml = '';
                    block.toolCalls.forEach(function(item) {
                        if (item.hasResult && item.resultMsgIdx >= 0) {
                            blockWidgetHtml += getWidgetHtmlForMessage(item.resultMsgIdx);
                            // Eager-render displays attached to this tool's result slot: a
                            // top-level display call's own result, or the parent js_eval /
                            // skill tool for one created inside a sandbox (see executeDisplay;
                            // skipped when its placeholder is in an assistant message).
                            if (typeof getDisplayHtmlForMessage === 'function') {
                                blockDisplayHtml += getDisplayHtmlForMessage(item.resultMsgIdx);
                            }
                        }
                    });
                    if (blockWidgetHtml) {
                        var wCount = (blockWidgetHtml.match(/class="widget-inline/g) || []).length;
                        var wLabel = wCount > 1 ? t('Widgets ({count})', { count: wCount }) : t('Widgets');
                        var wGroupOpen = closedWidgetGroups[index] ? '' : ' open';
                        html += '<details class="widgets-details" data-widget-group-idx="' + index + '"' + wGroupOpen + '><summary class="widgets-summary"><span class="widget-icon">' + UI_ICONS.widget + '</span> ' + wLabel + '</summary><div class="widgets-container">' + blockWidgetHtml + '</div></details>';
                    }
                    if (blockDisplayHtml) {
                        html += '<div class="displays-container">' + blockDisplayHtml + '</div>';
                    }
                    
                    // Intermediate content is always shown inside the collapsible timeline
                    // to prevent text appearing between the tools area and screenshots
                    
                }
                
                // During streaming, content for the current block goes to #streaming-text (not message divs)
                // Old completed blocks always render their content normally
                if (msg.content && !msg.isStreaming && isLastAssistant && !(isRunning && block && block.isLastBlock)) {
                    html += '<div class="message-content">' + formatContent(msg.content) + '</div>';
                    if (msg.caveat) html += renderCaveatCard(msg);
                    if (msg.tldr) html += renderTldrCard(msg);
                    if (msg.links) html += renderLinksCard(msg);
                    if (msg.followups) html += renderFollowups(chat, index);
                }
                
                // Add metrics for non-tool messages
                if (msg.metrics && showApiStats && (!block || block.toolCalls.length === 0)) {
                    html += formatMetrics(msg.metrics);
                }
                
                // Show Copy Answer when agent is done
                // Non-last blocks are always done (conversation moved past them)
                // Bug-sweep F14: aligned with the spinner gate at ~L916 — a dormant chat
                // (no live loop per isChatRunning) is done regardless of persisted flags.
                var _copyChatRunning = (typeof isChatRunning === 'function') && isChatRunning(currentChatId);
                var agentDone = block && (!_copyChatRunning || !block.isLastBlock || (block.hasFinalAnswer && !block.isStreaming));
                if (isLastAssistant && agentDone && prevUserMsgIdx >= 0) {
                    html += renderInlineChanges(prevUserMsgIdx);
                    html += '<div class="assistant-actions visible"><button class="copy-ai-btn" onclick="copyAiMessage(' + prevUserMsgIdx + ')">' + UI_ICONS.copy + ' ' + t('Copy Answer') + '</button></div>';
                }
                
                html += '</div>';
                return html;
            }
            
            // Standard mode (non-compact)
            var html = '<div class="message assistant" id="msg-' + index + '">';
            if (msg.thinking || msg.isStreaming) {
                var isStreaming = msg.isStreaming === true;
                var hasThinking = msg.thinking && msg.thinking.length > 0;
                var isCollapsed = msg.thinkingCollapsed === true && !isStreaming;
                var openAttr = isCollapsed ? '' : 'open';
                var statusClass = isStreaming ? 'active' : (isCollapsed ? 'collapsed' : '');
                var statusText = isStreaming ? (hasThinking ? t('Thinking...') : t('Processing...')) : (isCollapsed ? t('Thought process (click to expand)') : t('Thought process'));
                if (isStreaming && typeof _thinkingProgressText === 'function') statusText = _thinkingProgressText(currentChatId) || statusText;
                var contentClass = isStreaming ? 'thinking-content streaming' : 'thinking-content';
                var thinkingContent = hasThinking ? escapeHtml(msg.thinking) : (isStreaming ? '<span class="processing-indicator">' + t('Waiting for model response...') + '</span>' : '');
                html += '<details class="thinking ' + statusClass + '" ' + openAttr + '>' +
                    '<summary><span class="thinking-status">' + statusText + '</span>' +
                    (isStreaming ? '<span class="thinking-indicator"></span>' : '') +
                    '</summary>' +
                    '<div class="' + contentClass + '">' + thinkingContent + '</div></details>';
            }
            // Bug-sweep F15 (follow-up to #873): scope the streaming gate to the LAST
            // block, like the compact path above (L~1052). The bare `!isRunning` hid EVERY
            // completed assistant message's content while this chat ran, not just the
            // block being streamed. `responseBlocks`/`blocksByUserIdx` are only populated
            // in compact mode, so the block lookup #873 added here always missed; use the
            // hoisted `blockOwnerIdx` / `lastUserMsgIdx` (computed before the map) instead.
            // A message with no owning user turn (-1) has no block to anchor on and keeps
            // the hide-while-running behaviour rather than leaking the streamed block.
            var _stdBlockUserIdx = (typeof blockOwnerIdx[index] === 'number') ? blockOwnerIdx[index] : -1;
            var _stdIsLastBlock = (_stdBlockUserIdx === lastUserMsgIdx || _stdBlockUserIdx === -1);
            if (msg.content && !msg.isStreaming && !(isRunning && _stdIsLastBlock)) {
                html += '<div class="message-content">' + formatContent(msg.content) + '</div>';
                if (msg.caveat) html += renderCaveatCard(msg);
                if (msg.tldr) html += renderTldrCard(msg);
                if (msg.links) html += renderLinksCard(msg);
                if (msg.followups) html += renderFollowups(chat, index);
            }
            if (msg.tool_calls) {
                // Standard mode: render each tool call separately
                msg.tool_calls.forEach(function(tc, tcIdx) {
                    // Hide hook tool calls (set_chat_title / set_tldr) unless showing API stats
                    if (isHookToolName(tc.function.name) && !showApiStats) {
                        return; // Skip rendering this tool call
                    }
                    var tcKey = 'tc-' + index + '-' + tcIdx;
                    // Check if user explicitly toggled this tool call
                    var hasExplicitPref = msg.toolCallsExpanded && msg.toolCallsExpanded.hasOwnProperty(tcIdx);
                    var tcOpen;
                    if (hasExplicitPref) {
                        // Respect user's explicit choice
                        tcOpen = msg.toolCallsExpanded[tcIdx];
                    } else {
                        // Default: closed (only open during streaming via updateStreamingMessage)
                        tcOpen = false;
                    }
                    
                    // Find associated approval message for this tool call
                    var approval = null;
                    var tcToolName = tc.function.name;
                    var tcDisplayName = TOOL_DISPLAY_NAMES[tcToolName] || tcToolName;
                    // For servicenow_api or iframe_tool, also get the action-specific display name
                    var tcActionDisplayName = null;
                    // Extract status_message (works with partial JSON during streaming)
                    var tcStatusMessage = extractStatusMessage(tc.function.arguments);
                    try {
                        var tcArgs = JSON.parse(tc.function.arguments);
                        if (tcToolName === 'servicenow_api' && tcArgs.method) {
                            tcActionDisplayName = TOOL_DISPLAY_NAMES['servicenow_api:' + tcArgs.method];
                        } else if (tcToolName === 'iframe_tool' && tcArgs.action) {
                            tcActionDisplayName = TOOL_DISPLAY_NAMES['iframe_tool:' + tcArgs.action];
                        }
                    } catch (e) {
                        // Ignore JSON parse errors during streaming (incomplete JSON)
                    }
                    for (var ai = index + 1; ai < chat.messages.length; ai++) {
                        var am = chat.messages[ai];
                        if (am.role === 'approval') {
                            // Match by toolCallId if available, otherwise by tool name (both original, display, and action-specific display name)
                            if (am.toolCallId === tc.id || 
                                (!am.toolCallId && (am.toolName === tcToolName || am.toolName === tcDisplayName || (tcActionDisplayName && am.toolName === tcActionDisplayName)))) {
                                approval = { msg: am, index: ai };
                                break;
                            }
                        }
                        if (am.role === 'user') break;
                    }
                    
                    // Result lookup for the summary badge — mirrors the compact
                    // path (:486-502): first role:'tool' row carrying this call's id,
                    // skipping the pre-execution placeholder row. statusClass below
                    // encodes APPROVAL only, so without this the standard-mode summary
                    // carried no success/failure signal at all.
                    var tcResult = null;
                    var tcHasResult = false;
                    for (var ri = index + 1; ri < chat.messages.length; ri++) {
                        var rm = chat.messages[ri];
                        if (rm.role === 'tool' && rm.tool_call_id === tc.id) {
                            if (rm._placeholder) break;
                            tcResult = typeof rm.content === 'string' ? rm.content : JSON.stringify(rm.content);
                            tcHasResult = true;
                            break;
                        }
                        if (rm.role === 'user') break;
                    }

                    var statusClass = approval ? (approval.msg.status === 'allowed' || approval.msg.status === 'always_allowed' || approval.msg.status === 'session_allowed' ? ' approved' : (approval.msg.status === 'denied' ? ' denied' : (approval.msg.status === 'pending' ? ' pending' : ''))) : '';
                    var needsApproval = approval && approval.msg.status === 'pending';
                    if (needsApproval) tcOpen = true;
                    
                    // Check for full-height expanded state
                    var tcFullHeight = msg.toolCallsFullHeight && msg.toolCallsFullHeight[tcIdx];
                    var expandedClass = tcFullHeight ? ' expanded' : '';
                    
                    html += '<details class="tool-call' + statusClass + expandedClass + '" id="' + tcKey + '" onclick="toggleToolCallExpanded(' + index + ', ' + tcIdx + ', this)"' + (tcOpen ? ' open' : '') + '>';
                    html += '<summary><span class="tool-name">' + getToolIcon(tc.function.name) + ' ' + escapeHtml(TOOL_DISPLAY_NAMES[tc.function.name] ? t(TOOL_DISPLAY_NAMES[tc.function.name]) : tc.function.name) + '</span>';
                    if (tcStatusMessage) {
                        html += '<span class="tool-status-message">' + escapeHtml(tcStatusMessage) + '</span>';
                    }
                    if (tcHasResult) {
                        html += toolResultIsError(tcResult)
                            ? '<span class="tool-result-badge error" style="color: var(--danger);" title="' + escapeHtml(t('Tool call failed')) + '">' + UI_ICONS.alert + '</span>'
                            : '<span class="tool-result-badge" title="' + escapeHtml(t('Tool call succeeded')) + '">' + UI_ICONS.check + '</span>';
                    }
                    if (approval) {
                        var statusLabel = approval.msg.status === 'pending' ? t('Pending') : (approval.msg.status === 'allowed' ? t('Allowed') : (approval.msg.status === 'always_allowed' ? t('Always') : (approval.msg.status === 'session_allowed' ? t('This chat') : t('Denied'))));
                        if (approval.msg.status === 'denied' && approval.msg.userIntent === 'stop') statusLabel = t('Denied & stopped');
                        html += '<span class="tool-status ' + approval.msg.status + '">' + escapeHtml(statusLabel) + '</span>';
                        var apNote = (typeof approval.msg.userMessage === 'string') ? approval.msg.userMessage.trim() : '';
                        if (apNote) {
                            var apNoteShort = apNote.length > 80 ? apNote.slice(0, 79) + '\u2026' : apNote;
                            html += '<span class="tool-status-note" title="' + escapeHtml(apNote) + '">' + escapeHtml(apNoteShort) + '</span>';
                        }
                    }
                    html += '</summary>';
                    var copyId = storeRawCopy(maskSecretToolArgs(tc.function.arguments));
                    html += '<div class="tool-args-wrapper" data-copy-id="' + copyId + '">';
                    html += '<button class="tool-expand-btn" onclick="toggleToolExpand(this, event)" title="' + escapeHtml(tcFullHeight ? t('Collapse') : t('Expand')) + '">' + (tcFullHeight ? '⤡' : '⤢') + '</button>';
                    html += '<pre class="tool-args' + (tcFullHeight ? ' expanded' : '') + '">' + formatJsonPretty(maskSecretToolArgs(tc.function.arguments)) + '</pre>';
                    html += '<button class="tool-copy-btn" onclick="copyCodeBlock(this, event)" title="' + escapeHtml(t('Copy')) + '">' + UI_ICONS.copy + '</button></div>';
                    html += '</details>';
                });
            }
            // Add metrics display if available and setting enabled
            if (msg.metrics && showApiStats) {
                html += formatMetrics(msg.metrics);
            }
            
            // Add inline changes if this is the last message before next user message or end of chat
            if (isLastBeforeNextUser && prevUserMsgIdx >= 0) {
                html += renderInlineChanges(prevUserMsgIdx);
                // Add copy button once at end of complete response
                html += '<div class="assistant-actions visible"><button class="copy-ai-btn" onclick="copyAiMessage(' + prevUserMsgIdx + ')">' + UI_ICONS.copy + ' ' + t('Copy Answer') + '</button></div>';
            }
            
            html += '</div>';
            return html;
        } else if (msg.role === 'tool') {
            // Hide tool results in compact mode (they're shown inline with tool calls)
            if (compactToolCalls) {
                return '<div class="message tool" id="msg-' + index + '" style="display:none;"></div>';
            }
            // Atomic-placeholder row (seeded before tool execution to keep the
            // persisted Anthropic shape valid across SW eviction). Not a real
            // result — hide it; the row will re-render with real content once
            // recordToolResult overwrites it and clears _placeholder.
            if (msg._placeholder) {
                return '<div class="message tool" id="msg-' + index + '" style="display:none;"></div>';
            }
            // Hide hook tool results (set_chat_title / set_tldr) unless showing API stats
            if (isHookToolName(msg.name) && !showApiStats) {
                return '<div class="message tool" id="msg-' + index + '" style="display:none;"></div>';
            }
            var content = typeof msg.content === 'string' ? formatJsonPretty(msg.content) : formatJsonValue(msg.content, 0);
            var contentHtml = content;
            if (window.currentSearchHighlight) {
                contentHtml = applySearchHighlight(contentHtml, window.currentSearchHighlight);
            }
            // Check DOM state for tool result expansion
            var toolResultEl = document.querySelector('#msg-' + index + ' .tool-result');
            var toolResultOpen = msg.expanded === true || (toolResultEl && toolResultEl.open);
            var toolResultFullHeight = msg.fullHeight === true;
            var rawContent = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content, null, 2);
            var resultCopyId = storeRawCopy(rawContent);
            var toolHtml = '<div class="message tool" id="msg-' + index + '"><details class="tool-result' + (toolResultFullHeight ? ' expanded' : '') + '" onclick="toggleToolResultExpanded(' + index + ', this)"' + (toolResultOpen ? ' open' : '') + '>' +
                '<summary><span class="tool-label">' + getToolIcon(msg.name) + ' ' + t('{name} result', { name: escapeHtml(TOOL_DISPLAY_NAMES[msg.name] ? t(TOOL_DISPLAY_NAMES[msg.name]) : msg.name) }) + '</span></summary>' +
                '<div class="tool-result-wrapper" data-copy-id="' + resultCopyId + '">' +
                '<button class="tool-result-expand-btn" onclick="toggleToolExpand(this, event)" title="' + escapeHtml(toolResultFullHeight ? t('Collapse') : t('Expand')) + '">' + (toolResultFullHeight ? '⤡' : '⤢') + '</button>' +
                '<pre' + (toolResultFullHeight ? ' class="expanded"' : '') + '>' + contentHtml + '</pre>' +
                '<button class="tool-copy-btn" onclick="copyCodeBlock(this, event)" title="' + escapeHtml(t('Copy')) + '">' + UI_ICONS.copy + '</button></div>' +
            '</details>';
            
            // Add widgets in a grouped container (matches html_widget results and tools like js_eval/skill tools that create widgets internally)
            var msgWidgetHtml = getWidgetHtmlForMessage(index);
            if (msgWidgetHtml) {
                var mwCount = (msgWidgetHtml.match(/class="widget-inline/g) || []).length;
                var mwLabel = mwCount > 1 ? t('Widgets ({count})', { count: mwCount }) : t('Widgets');
                var mwGroupOpen = closedWidgetGroups[index] ? '' : ' open';
                toolHtml += '<details class="widgets-details" data-widget-group-idx="' + index + '"' + mwGroupOpen + '><summary class="widgets-summary"><span class="widget-icon">' + UI_ICONS.widget + '</span> ' + mwLabel + '</summary><div class="widgets-container">' + msgWidgetHtml + '</div></details>';
            }
            // Eager-rendered displays for this tool result: a top-level display
            // call's own result, or the parent js_eval / skill tool for one
            // created inside a sandbox (see executeDisplay; skipped when its
            // placeholder is in an assistant message).
            if (typeof getDisplayHtmlForMessage === 'function') {
                var msgDisplayHtml = getDisplayHtmlForMessage(index);
                if (msgDisplayHtml) {
                    toolHtml += '<div class="displays-container">' + msgDisplayHtml + '</div>';
                }
            }
            
            // Add inline changes if this is the last message before next user message or end of chat
            if (isLastBeforeNextUser && prevUserMsgIdx >= 0) {
                toolHtml += renderInlineChanges(prevUserMsgIdx);
            }
            
            toolHtml += '</div>';
            return toolHtml;
        } else if (msg.role === 'approval') {
            // Approval messages have no inline rendering here — pending approvals
            // surface via the snackbar (160-notifications); standard mode shows a
            // status pill on the matching tool-call summary.
            return '<div class="message approval" id="msg-' + index + '" style="display:none;"></div>';
        } else if (msg.role === 'prompt_user') {
            return renderPromptUserMessage(msg, index);
        } else if (msg.role === 'action_button') {
            return renderInlineActionButton(msg, index);
        } else if (msg.role === 'sub_report') {
            return renderSubReport(msg, index);
        } else if (msg.role === 'sub_msg') {
            // Standalone mid-flight sub→parent message callout (UI-only row
            // pushed by agentMessage(to:'parent'), core/097). Renderer lives
            // in 175-sub-agent-ui.js next to the other .sub-notice cards.
            return renderSubAgentMessage(msg, index);
        } else if (msg.role === 'browser_context' || msg.role === 'context') {
            // Context messages are hidden from UI - they're only for API context
            // But we still need the ID for scrolling to work correctly
            return '<div class="message browser-context" id="msg-' + index + '" style="display:none;"></div>';
        } else if (msg.role === 'parked_tool') {
            // Parked-tool indicator (pushed by 036-agent-event-handlers-page.js
            // toolParked handler, after a 750ms grace window). A UI-required tool
            // is waiting because no panel is currently connected; it auto-resumes
            // when one is opened. The handler removes this row on toolUnparked,
            // so this only ever renders in the genuinely panel-less case (not
            // during a brief SW-restart reconnect flicker).
            var parkedContent = (typeof msg.content === 'string' && msg.content) ? t(msg.content) : t('📌 Tool waiting for a panel — auto-resumes when you open one.');
            return '<div class="message parked-tool" id="msg-' + index + '">' + escapeHtml(parkedContent) + '</div>';
        }
        return '';
    };
    // H1: isolate per-message render failures. One malformed row (e.g. a
    // prompt_user with bad fields, a corrupt tool_call) used to throw out of
    // this map, so EVERY later renderMessages() threw and the whole transcript
    // stayed broken. Now the bad row degrades to a small escaped error row
    // (keeps id="msg-<index>" so scroll/incremental-render alignment holds).
    var mappedParts = chat.messages.map(function(msg, index) {
        try {
            return _renderOneMessagePart(msg, index);
        } catch (e) {
            try { console.warn('[renderMessages] message ' + index + ' failed to render:', e); } catch (_) {}
            var role = (msg && typeof msg.role === 'string') ? msg.role : 'unknown';
            return '<div class="message render-error" id="msg-' + index + '"><div class="sdoc-error">⚠ ' +
                t('Could not render this {role} message: {error}', { role: escapeHtml(role), error: escapeHtml(String((e && e.message) || e).slice(0, 200)) }) + '</div></div>';
        }
    });
    // MEMWIN: "Show earlier messages" notice above the windowed tail. Kept out
    // of mappedParts so msg-index alignment is preserved; the R1 fast path
    // never touches it (it only swaps/appends msg-* tail nodes), and the count
    // it shows can only change when winStart moves — which always forces a
    // full rebuild (non-tail signature change).
    var windowNoticeHtml = '';
    if (winStart > 0) {
        var hiddenTurns = 0;
        for (var hti = 0; hti < winStart; hti++) {
            if (chat.messages[hti].role === 'user' && !chat.messages[hti].isHookMessage) hiddenTurns++;
        }
        windowNoticeHtml = '<div class="messages-window-notice" id="messages-window-notice">' +
            '<button class="show-earlier-btn" onclick="showEarlierMessages()">' + UI_ICONS.chevronDown + ' ' +
            (hiddenTurns > 0 ? tn(hiddenTurns, 'Show earlier messages ({count} turn hidden)', 'Show earlier messages ({count} turns hidden)') : t('Show earlier messages')) +
            '</button></div>';
    }
    var mappedHtml = windowNoticeHtml + mappedParts.join('');
    // "Continue in a new chat" banners (ui/170 renderLineageBanner): "Continued
    // from ←" on top of a continuation, "Continued in →" at the end of the
    // chat it continues. The banners live outside mappedParts, so their state
    // is part of the render signature (_linSig): a continuedTo/From stamped on
    // an already-rendered chat must force the full rebuild, not the R1 patch.
    var _linSig = '';
    if (typeof renderLineageBanner === 'function' && typeof chats !== 'undefined' && chats[currentChatId]) {
        try {
            var _linChat = chats[currentChatId];
            _linSig = (_linChat.continuedFrom || '') + '>' + (_linChat.continuedTo || '');
            mappedHtml = renderLineageBanner(_linChat, 'top') + mappedHtml + renderLineageBanner(_linChat, 'bottom');
        } catch (eLb) {}
    }

    // R1: compute per-message signatures and try the incremental fast path
    // before falling through to the full innerHTML rebuild below.
    var newSigs = new Array(mappedParts.length);
    for (var sgi = 0; sgi < mappedParts.length; sgi++) newSigs[sgi] = _renderSig(mappedParts[sgi]);
    if ((_lastRenderState.linSig || '') === _linSig && _tryIncrementalRender(container, isRunning, mappedParts, newSigs, savedScrollTop)) {
        _lastRenderState = { chatId: currentChatId, count: mappedParts.length, sigs: newSigs, linSig: _linSig };
        return;
    }

    // During streaming, keep #streaming-text in the DOM to preserve its scroll position.
    // All other content goes inside a #messages-inner wrapper - a single innerHTML swap.
    var existingStreamingEl = isRunning ? document.getElementById('streaming-text') : null;

    // SC-1: the preserved element must belong to THIS chat. When the user
    // switches between two RUNNING chats, selectChat sets isRunning=true and
    // activeStreamingChatId=<target chat> BEFORE calling renderMessages, so
    // the lookup above finds the PREVIOUS chat's #streaming-text and the
    // preserve branch below would rebuild #messages-inner AROUND it — keeping
    // the old chat's streamed text (and any embedded smart-document card,
    // which sdocReRenderAll keeps refreshing via a document-wide selector)
    // under the new chat's tools panel indefinitely. Its .streaming-entry
    // rows are keyed by data-msg-idx only, so the new chat's deltas merely
    // overwrite colliding indices and never clear the rest. Treat a foreign
    // (or unstamped) element as stale: drop it and take the fresh-element
    // branch, whose REG-F4 repopulation rebuilds the tail from THIS chat's
    // own messages.
    if (existingStreamingEl && existingStreamingEl.dataset.chatId !== currentChatId) {
        existingStreamingEl.remove();
        existingStreamingEl = null;
    }

    // Preserve live widget iframes across innerHTML rebuild using moveBefore().
    // moveBefore() (Chrome 124+, Firefox 131+) is the ONLY DOM API that moves
    // nodes without resetting iframe content. appendChild/replaceChild/insertBefore
    // all destroy iframe state per HTML spec.
    // We park widgets on document.body (hidden) so both container.innerHTML and
    // inner.innerHTML paths are safe, then moveBefore them back to their placeholders.
    var savedWidgets = {};
    var canMoveBefore = typeof Element.prototype.moveBefore === 'function';
    if (canMoveBefore) {
        var searchRoot = container.querySelector('#messages-inner') || container;
        var liveWidgets = searchRoot.querySelectorAll('.widget-inline[data-widget-id]');
        liveWidgets.forEach(function(wi) {
            var wid = wi.getAttribute('data-widget-id');
            // M2 (#1130): one widget can have several per-turn cards (creation
            // turn + widgetRenders refs, `<id>--r<n>`). Key the park by
            // (widget, render turn) so each card is reclaimed into ITS own
            // placeholder instead of the newest one landing in the first.
            var key = _parkedWidgetKey(wi);
            if (wid && !savedWidgets[key] && wi.querySelector('iframe.widget-iframe')) {
                wi.style.display = 'none';
                document.body.moveBefore(wi, null); // park on body — iframe stays alive
                savedWidgets[key] = wi;
            }
        });
    }

    // FOCUS-KEEP: snapshot the focused transcript field (pending prompt_user
    // input/textarea) before either innerHTML swap below destroys it; restored
    // right after the widget un-park so the rebuilt DOM is final.
    var focusSnap = _captureTranscriptFocus(container);

    if (existingStreamingEl) {
        var inner = container.querySelector('#messages-inner');
        if (!inner) {
            inner = document.createElement('div');
            inner.id = 'messages-inner';
            var child = container.firstChild;
            while (child) {
                var next = child.nextSibling;
                if (child !== existingStreamingEl) child.remove();
                child = next;
            }
            container.insertBefore(inner, existingStreamingEl);
        }
        inner.innerHTML = mappedHtml;
    } else {
        container.innerHTML = mappedHtml;
        if (isRunning) {
            container.appendChild(createStreamingTextEl());
            // REG-F4: the fresh streaming container is EMPTY and is only ever
            // filled by updateStreamingText via a streamDelta. With the R9
            // interval skip there is no guaranteed 1s repaint anymore — if the
            // user switches back to this chat during a token stall, the
            // streaming area would stay blank until the next chunk. Repopulate
            // immediately from the mirror when the tail is mid-stream.
            var _f4TailIdx = chat.messages.length - 1;
            var _f4Tail = chat.messages[_f4TailIdx];
            // SC-2: no `&& _f4Tail.content` — a tail that is mid-stream but has
            // no text yet (thinking / tool_input phase) still needs the call:
            // updateStreamingText repaints EVERY finalized .streaming-entry of
            // the current turn (earlier between-tool-call text), not just the
            // streaming tail. Requiring content here left the whole turn's
            // streamed text hidden when the user switched back during that
            // window. updateStreamingText itself skips content-less messages.
            if (_f4Tail && _f4Tail.role === 'assistant' && _f4Tail.isStreaming === true) {
                updateStreamingText(_f4Tail, _f4TailIdx, currentChatId);
            } else if (typeof _flushFinalizedStreamingText === 'function') {
                // FLUSH-TAIL companion (see 036-agent-event-handlers-page.js):
                // mid-run the tail can be a FINALIZED assistant message sitting
                // behind `[pending]` placeholder tool rows (long-blocking tool
                // call in flight). The strict tail check above misses it, so
                // switching back to the chat showed a blank/partial answer
                // until the run ended. Repopulate from the last assistant
                // message — isStreaming=false makes getDisplayContent return
                // the full text.
                _flushFinalizedStreamingText(currentChatId);
            }
        }
    }

    // Move preserved widgets back from body to their placeholder positions
    var savedWidgetIds = Object.keys(savedWidgets);
    if (savedWidgetIds.length > 0) {
        var rebuildRoot = container.querySelector('#messages-inner') || container;
        for (var swi = 0; swi < savedWidgetIds.length; swi++) {
            var swid = savedWidgetIds[swi];
            var placeholder = _findWidgetPlaceholder(rebuildRoot, savedWidgets[swid]);
            if (placeholder && canMoveBefore) {
                savedWidgets[swid].style.display = '';
                placeholder.parentNode.moveBefore(savedWidgets[swid], placeholder);
                placeholder.remove();
            } else {
                savedWidgets[swid].querySelectorAll('.widget-iframe').forEach(function(iframe) {
                    if (iframe.__widgetCleanup) iframe.__widgetCleanup();
                });
                savedWidgets[swid].remove();
            }
        }
    }

    _restoreTranscriptFocus(focusSnap);

    // Scope post-render queries to the rebuilt content area only
    var contentRoot = container.querySelector('#messages-inner') || container;

    // Set up sticky observers for any expanded tool panels
    contentRoot.querySelectorAll('details.tool-call.expanded, details.tool-result.expanded').forEach(function(details) {
        setupStickyObserver(details);
    });

    // Click-to-fullscreen for widget thumbnails inside .widgets-container
    contentRoot.querySelectorAll('.widgets-container .widget-inline').forEach(function(wi) {
        // R4: widget nodes survive re-renders via moveBefore — without this guard
        // every render stacked ANOTHER click listener on the same node.
        if (wi.dataset.fsBound) return;
        wi.dataset.fsBound = '1';
        wi.addEventListener('click', function(e) {
            if (e.target.closest('.widget-controls')) return;
            var wid = wi.getAttribute('data-widget-id');
            // Opened from this chat view: its tool calls stay with this chat.
            if (wid) openWidgetFullscreen(wid, null, (typeof currentChatId !== 'undefined' && currentChatId) || null);
        });
    });

    // Set up scroll shadow for attachments rows and widget rows (right fade when more content is hidden)
    contentRoot.querySelectorAll('.attachments-row, .widgets-container').forEach(function(row) {
        _attachRowScrollShadow(row);
    });
    
    // Render a "queued" user bubble at the very end if the user typed a message during
    // streaming. This makes their message visible immediately rather than disappearing
    // until the agent loop flushes it.
    renderQueuedUserBubble(container);

    // Update version sidebar to show user messages list
    updateVersionSidebarVisibility();
    renderVersionSidebar();
    
    // Initialize only NEW widgets (preserved ones already have iframes, so hasChildNodes() is true)
    initializeWidgetsInView();
    renderWidgetSidebar();

    // Initialize display template checklists (update summaries after innerHTML)
    initDisplayChecklists();

    // Restore scroll after the rebuild — single stick-to-bottom mechanism (see
    // 050-streaming.js): sticking users are pinned via the one choke point;
    // everyone else keeps their absolute position.
    // CLAMP-ESCAPE FIX: sticking users need a SYNCHRONOUS same-task pin here,
    // not just the rAF-deferred one. The innerHTML rebuild above runs while
    // the new DOM is momentarily SHORT (live widgets parked on document.body,
    // iframes/images not yet sized) — any forced layout in that window clamps
    // container.scrollTop toward 0, and the content then grows back leaving
    // scrollTop stranded low. Scroll events are dispatched in the rendering
    // steps BEFORE animation-frame callbacks, so with only the rAF pin the
    // coalesced scroll event fires FIRST, at the clamped-low position, with
    // _agLastScrollTop still holding the pre-rebuild value: handleChatScroll
    // misreads it as a user scroll-up (top < last, above bottom), releases
    // stickToBottom, and the rAF pin then refuses to run — the chat is left
    // at the TOP. pinToBottom is a seeding write (sets _agLastScrollTop), so
    // the clamp + pin coalesce into ONE event that lands AT the bottom and
    // keeps the stick; the rAF pin then corrects for any post-layout growth
    // (streaming maxHeight, async widget sizing). This mirrors what the
    // released branch always did synchronously via restoreChatScrollTop.
    if (stickToBottom) {
        pinToBottom(container);
        scrollToBottomIfAllowed();
    } else {
        restoreChatScrollTop(container, savedScrollTop);
    }

    // R1: record what this full render produced so the next render can diff.
    _lastRenderState = { chatId: currentChatId, count: mappedParts.length, sigs: newSigs, linSig: _linSig };

    // FIX6: the innerHTML rebuild above discarded every previous expanded
    // tool panel WITHOUT disconnecting its IntersectionObserver — disconnect
    // the orphans now (fresh ones for the new DOM were registered by the
    // setupStickyObserver calls above).
    if (typeof sweepStickyObservers === 'function') sweepStickyObservers();

    // FIX4c: any widget still parked on document.body after the reclaim loop
    // above is an orphan (this render's parks were all reclaimed or removed).
    _sweepOrphanedParkedWidgets();

    // The rebuild above minted fresh rc-N rawCopyStore entries for every
    // tool panel / code fence and orphaned the previous render's keys —
    // sweep the orphans now (see gcRawCopyStore in 200-ui-interactions.js
    // for why a sweep, not a reset).
    if (typeof gcRawCopyStore === 'function') gcRawCopyStore();
}

// R3: coalesce per-SSE-chunk streaming updates into at most one DOM update per
// animation frame. The streamDelta handler (036-agent-event-handlers-page.js)
// calls updateStreamingMessage synchronously for EVERY chunk, and the
// content path re-runs full markdown formatting + innerHTML each time — at
// high token rates that starves the main thread. We keep only the LATEST
// args; the rAF callback re-reads current state and drops the update if the
// user navigated away or the message already finalized (the finalize path is
// a full renderMessages() via the 'assistantMessage' event, which stays
// synchronous and never goes through this wrapper — grep-verified: the only
// caller of updateStreamingMessage is the streamDelta handler).
var _usmScheduled = false;
var _usmLatest = null;

function updateStreamingMessage(index, msg, streamingChatId) {
    // DRLM-B1: background-chat deltas must not claim the single latest-args
    // slot — 036's streamDelta handler calls this for ALL chats, and a fast
    // background run could overwrite an unpainted foreground delta (the frame
    // guard would then drop it, leaving the foreground stream stale until the
    // next delta). Mirrors the pre-R3 synchronous no-op for background chats.
    if (streamingChatId && currentChatId !== streamingChatId) return;
    _usmLatest = { index: index, msg: msg, streamingChatId: streamingChatId };
    if (_usmScheduled) return;
    _usmScheduled = true;
    var raf = (typeof requestAnimationFrame === 'function')
        ? requestAnimationFrame
        : function(cb) { return setTimeout(cb, 16); };
    raf(function() {
        _usmScheduled = false;
        var a = _usmLatest;
        _usmLatest = null;
        if (!a) return;
        // Re-check state at frame time: chat still current?
        if (a.streamingChatId && currentChatId !== a.streamingChatId) return;
        // REG-F1: a.msg can be a structured clone from the port bridge
        // (045-agent-port-bridge-page.js re-emits postMessage envelopes), and a
        // clone's isStreaming NEVER flips false — so gating on it missed
        // finalize/abort that landed between scheduling and this frame, letting
        // a stale streaming patch dirty the finalized DOM (or a flushed user
        // bubble recycled into the same index). Re-read the LIVE message from
        // the page mirror; fall back to the captured clone only when the
        // mirror lookup fails (same-context emitters, partial mirrors).
        var _f1Chat = (typeof chats !== 'undefined') ? chats[a.streamingChatId || currentChatId] : null;
        var _f1Live = (_f1Chat && _f1Chat.messages) ? _f1Chat.messages[a.index] : null;
        var _f1Msg = _f1Live || a.msg;
        // Still streaming? If the message finalized between scheduling and the
        // frame, the assistantMessage event already did a full render — a late
        // streaming patch would dirty the finalized DOM.
        if (!_f1Msg || _f1Msg.isStreaming !== true) return;
        _updateStreamingMessageNow(a.index, _f1Msg, a.streamingChatId);
    });
}

// Display/copy mask for password-like tool args (connect_instance). Works on
// partial streaming JSON too. Mirrors _maskSecretArgString (app/030-agent-loop.js).
function maskSecretToolArgs(s) {
    if (typeof s !== 'string' || !/pass|secret/i.test(s)) return s;
    return s.replace(/("(?:password|passwd|secret)"\s*:\s*)"(?:[^"\\]|\\.)*(?:"|\\?$)/gi, '$1"[redacted]"');
}

// Patch every existing parallel row without replacing details/scroll state.
function _patchStreamingToolRow(row, tc) {
    var argsEl = row && row.querySelector('.tool-args');
    if (!argsEl) return false;
    var argsText = maskSecretToolArgs(tc.function.arguments || '');
    if (argsText) argsEl.textContent = argsText;
    else argsEl.innerHTML = '<span class="tool-args-streaming">' + t('Generating arguments...') + '</span>';
    var wrapper = row.querySelector('.tool-args-wrapper');
    if (wrapper) {
        var copyId = wrapper.getAttribute('data-copy-id');
        if (!copyId) {
            copyId = storeRawCopy(argsText);
            wrapper.setAttribute('data-copy-id', copyId);
        } else {
            window._rawCopyStore = window._rawCopyStore || {};
            window._rawCopyStore[copyId] = argsText;
        }
    }
    var status = extractStatusMessage(argsText);
    var statusEl = row.querySelector('.tool-status-message');
    if (statusEl) statusEl.textContent = status || '';
    else if (status) {
        var summary = row.querySelector('summary');
        if (summary) {
            statusEl = document.createElement('span');
            statusEl.className = 'tool-status-message';
            statusEl.textContent = status;
            summary.appendChild(statusEl);
        }
    }
    return true;
}

function _updateStreamingMessageNow(index, msg, streamingChatId) {
    // If we navigated away from the streaming chat, skip DOM updates but let streaming continue
    if (streamingChatId && currentChatId !== streamingChatId) {
        return; // Streaming continues in background, data is saved to correct chat
    }

    // If skills view is open, skip DOM updates (elements are hidden)
    if (currentView === 'skills') {
        return; // Streaming continues in background
    }

    // Skip DOM updates while THIS chat's silent hook runs. Per-chat gate:
    // the old global flag froze the foreground stream whenever ANY
    // background chat ran its hidden hook turn. The guard above already
    // ensures streamingChatId is falsy or === currentChatId, so gating on
    // currentChatId covers the streaming chat.
    if (typeof _isChatInSilentHook === 'function' && _isChatInSilentHook(currentChatId)) return;
    if (msg.tool_calls && typeof updateProgressCardActivity === 'function') updateProgressCardActivity(currentChatId);
    
    var msgEl = document.getElementById('msg-' + index);
    if (!msgEl) {
        // Only re-render if we're still on the same chat
        if (!streamingChatId || currentChatId === streamingChatId) {
            renderMessages();
        }
        return;
    }

    // REG-F2: defense-in-depth — only assistant message nodes may receive
    // streaming markup. After an abort flushes a queued user message into the
    // recycled index, a stale delta would otherwise clobber the user's bubble
    // with thinking/tool-call HTML (and the R1 signature fast path would never
    // repair it, since the message DATA at that index is unchanged).
    if (msgEl.classList && !msgEl.classList.contains('assistant')) return;

    // Args, thinking and text are independent lanes; an args patch must not
    // starve the other two. Missing rows deliberately keep the insertion path.
    var allToolRowsPatched = !!(msg.tool_calls && msg.tool_calls.length);
    if (msg.isStreaming && msg.tool_calls) {
        msg.tool_calls.forEach(function(tc, tcIdx) {
            if (!_patchStreamingToolRow(document.getElementById('tc-' + index + '-' + tcIdx), tc)) allToolRowsPatched = false;
        });
    }
    if (!compactToolCalls && msg.isStreaming && allToolRowsPatched) {
        var standardThinking = msgEl.querySelector('.thinking-content');
        if (standardThinking) {
            standardThinking.textContent = msg.thinking || '';
            var standardStatus = msgEl.querySelector('.thinking-status');
            if (standardStatus) standardStatus.textContent = msg.thinking ? t('Thinking...') : t('Preparing tool call...');
            if (msg.content) updateStreamingText(msg, index);
            scrollToBottomIfAllowed();
            return;
        }
    }

    var html = '';
    var isStreaming = msg.isStreaming === true;
    var hasThinking = msg.thinking && msg.thinking.length > 0;
    var hasContent = msg.content && msg.content.length > 0;
    var hasToolCalls = msg.tool_calls && msg.tool_calls.length > 0;
    
    // In compact mode, do incremental content update to prevent flashing
    if (compactToolCalls) {
        // During streaming in compact mode, try incremental updates to avoid spinner freeze
        if (isStreaming) {
            var compactArea = msgEl.querySelector('.compact-tools-area');
            if (!compactArea) {
                var areas = document.querySelectorAll('.compact-tools-area.streaming');
                compactArea = areas.length ? areas[areas.length - 1] : null;
            }
            if (!compactArea) {
                renderMessages();
                return;
            }
            var compactContent = compactArea.querySelector('.compact-tools-content');
            if (hasThinking && compactContent) {
                var thinkingEl = compactContent.querySelector('[data-thinking-msg="' + index + '"] .thinking-content');
                if (thinkingEl) thinkingEl.textContent = msg.thinking;
                else {
                    compactContent.insertAdjacentHTML('beforeend', _renderCompactThinking(index, msg.thinking, null, null, true));
                }
            }
            if (hasContent) updateStreamingText(msg, index);
            var lastTc = hasToolCalls ? msg.tool_calls[msg.tool_calls.length - 1] : null;
            var statusEl = compactArea.querySelector('.compact-tools-status');
            if (statusEl) {
                if (lastTc) {
                    var lastTcStatus = extractStatusMessage(lastTc.function.arguments);
                    statusEl.setAttribute('data-status', lastTcStatus || '');
                    statusEl.textContent = lastTcStatus || (TOOL_DISPLAY_NAMES[lastTc.function.name] ? t(TOOL_DISPLAY_NAMES[lastTc.function.name]) : lastTc.function.name) || t('Processing...');
                } else {
                    // Text-only streaming (no tool call yet on THIS message): keep
                    // the block's last status_message / tool name that the full
                    // render put here (B9) instead of forcing a bare 'Thinking...'
                    // — only fill in when the line is empty or a generic placeholder.
                    var _cur = (statusEl.textContent || '').trim();
                    if (!_cur || _cur === t('Awaiting response…') || _cur === t('Processing...')) statusEl.textContent = t('Thinking...');
                }
            }
            if (hasToolCalls && compactContent) {
                msg.tool_calls.forEach(function(tc, tcIdx) {
                    var tcKey = 'tc-' + index + '-' + tcIdx;
                    if (document.getElementById(tcKey)) return;
                    var tcStatusMsg = extractStatusMessage(tc.function.arguments);
                    var statusMsgHtml = tcStatusMsg ? '<span class="tool-status-message">' + escapeHtml(tcStatusMsg) + '</span>' : '';
                    var newTcHtml = '<details class="tool-call" id="' + tcKey + '" open onclick="toggleToolCallExpanded(' + index + ', ' + tcIdx + ', this)">';
                    newTcHtml += '<summary><span class="tool-name">' + getToolIcon(tc.function.name) + ' ' + escapeHtml(TOOL_DISPLAY_NAMES[tc.function.name] ? t(TOOL_DISPLAY_NAMES[tc.function.name]) : tc.function.name) + '</span>' + statusMsgHtml + '</summary>';
                    newTcHtml += '<div class="tool-args-wrapper">';
                    newTcHtml += '<button class="tool-expand-btn" onclick="toggleToolExpand(this, event)" title="' + escapeHtml(t('Expand')) + '">⤢</button>';
                    var argsText = maskSecretToolArgs(tc.function.arguments || '');
                    if (argsText.length === 0) {
                        newTcHtml += '<pre class="tool-args"><span class="tool-args-streaming">' + t('Generating arguments...') + '</span></pre>';
                    } else {
                        newTcHtml += '<pre class="tool-args">' + escapeHtml(argsText) + '</pre>';
                    }
                    newTcHtml += '<button class="tool-copy-btn" onclick="copyCodeBlock(this, event)" title="' + escapeHtml(t('Copy')) + '">' + UI_ICONS.copy + '</button></div>';
                    newTcHtml += '</details>';

                    // Insert the new tool call at the end of the content
                    compactContent.insertAdjacentHTML('beforeend', newTcHtml);
                    _patchStreamingToolRow(document.getElementById(tcKey), tc);
                });
            }
            scrollToBottomIfAllowed();
            return;
        }
        // Try incremental update for content (non-streaming)
        // During streaming (isRunning), content goes to #streaming-text, not message divs
        if (hasContent && !isRunning) {
            var existingContent = msgEl.querySelector('.message-content');
            if (existingContent) {
                existingContent.innerHTML = formatContent(msg.content);
                scrollToBottomIfAllowed();
                return;
            }
            html += '<div class="message-content">' + formatContent(msg.content) + '</div>';
        }
    } else {
        // Standard mode (non-compact)
        if (msg.thinking || msg.isStreaming) {
            var isCollapsed = msg.thinkingCollapsed === true && !isStreaming;
            var openAttr = isCollapsed ? '' : 'open';
            var statusClass = isStreaming ? 'active' : (isCollapsed ? 'collapsed' : '');
            var statusText;
            if (isStreaming) {
                if (hasThinking) statusText = t('Thinking...');
                else if (hasToolCalls) statusText = t('Preparing tool call...');
                else statusText = t('Waiting for response...');
            } else {
                statusText = isCollapsed ? t('Thought process (click to expand)') : t('Thought process');
            }
            if (isStreaming && typeof _thinkingProgressText === 'function') statusText = _thinkingProgressText(currentChatId) || statusText;
            var contentClass = isStreaming ? 'thinking-content streaming' : 'thinking-content';
            var thinkingContent = hasThinking ? escapeHtml(msg.thinking) : (isStreaming && !hasToolCalls ? '<span class="processing-indicator"><span class="spinner" style="width:14px;height:14px;display:inline-block;vertical-align:middle;margin-inline-end: var(--space-4);"></span>' + t('Model is processing...') + '</span>' : '');
            var showThinkingIndicator = isStreaming && !hasToolCalls;
            html += '<details class="thinking ' + statusClass + '" ' + openAttr + '>' +
                '<summary><span class="thinking-status">' + statusText + '</span>' +
                (showThinkingIndicator ? '<span class="thinking-indicator"></span>' : '') +
                '</summary>' +
                '<div class="' + contentClass + '">' + thinkingContent + '</div></details>';
        }
        if (msg.content && !msg.isStreaming && !isRunning) {
            html += '<div class="message-content">' + formatContent(msg.content) + '</div>';
        }
        if (msg.content && msg.isStreaming) {
            updateStreamingText(msg, index);
        }
        if (msg.tool_calls) {
            // Standard mode: render each tool call separately
            msg.tool_calls.forEach(function(tc, tcIdx) {
                var tcKey = 'tc-' + index + '-' + tcIdx;
                var tcEl = document.getElementById(tcKey);
                // Check if user explicitly toggled this tool call
                var hasExplicitPref = msg.toolCallsExpanded && msg.toolCallsExpanded.hasOwnProperty(tcIdx);
                var tcOpen;
                if (hasExplicitPref) {
                    // Respect user's explicit choice
                    tcOpen = msg.toolCallsExpanded[tcIdx];
                } else if (tcEl) {
                    // Use current DOM state
                    tcOpen = tcEl.open;
                } else {
                    // Default: open during streaming, closed otherwise
                    tcOpen = msg.isStreaming;
                }
                // Check for full-height expanded state
                var tcFullHeight = msg.toolCallsFullHeight && msg.toolCallsFullHeight[tcIdx];
                var expandedClass = tcFullHeight ? ' expanded' : '';
                
                // Add streaming class to tool call if it's the last one and we're streaming
                var isLastToolCall = tcIdx === msg.tool_calls.length - 1;
                var streamingClass = (msg.isStreaming && isLastToolCall) ? ' streaming' : '';
                html += '<details class="tool-call' + expandedClass + streamingClass + '" id="' + tcKey + '" onclick="toggleToolCallExpanded(' + index + ', ' + tcIdx + ', this)"' + (tcOpen ? ' open' : '') + '>';
                // Extract status message from tool arguments (works with partial JSON during streaming)
                var streamingTcStatusMsg = extractStatusMessage(tc.function.arguments);
                // Add spinner to summary if this tool call is streaming
                var toolSpinner = (msg.isStreaming && isLastToolCall) ? '<span class="tool-streaming-indicator"></span>' : '';
                var statusMsgHtml = streamingTcStatusMsg ? '<span class="tool-status-message">' + escapeHtml(streamingTcStatusMsg) + '</span>' : '';
                html += '<summary><span class="tool-name">' + getToolIcon(tc.function.name) + ' ' + escapeHtml(TOOL_DISPLAY_NAMES[tc.function.name] ? t(TOOL_DISPLAY_NAMES[tc.function.name]) : tc.function.name) + '</span>' + statusMsgHtml + toolSpinner + '</summary>';
                var argsCopyId = storeRawCopy(maskSecretToolArgs(tc.function.arguments));
                html += '<div class="tool-args-wrapper" data-copy-id="' + argsCopyId + '">';
                html += '<button class="tool-expand-btn" onclick="toggleToolExpand(this, event)" title="' + escapeHtml(tcFullHeight ? t('Collapse') : t('Expand')) + '">' + (tcFullHeight ? '⤡' : '⤢') + '</button>';
                var argsHtml = formatJsonPretty(maskSecretToolArgs(tc.function.arguments));
                if (window.currentSearchHighlight) {
                    argsHtml = applySearchHighlight(argsHtml, window.currentSearchHighlight);
                }
                html += '<pre class="tool-args' + (tcFullHeight ? ' expanded' : '') + '">' + argsHtml + '</pre>';
                html += '<button class="tool-copy-btn" onclick="copyCodeBlock(this, event)" title="' + escapeHtml(t('Copy')) + '">' + UI_ICONS.copy + '</button></div></details>';
            });
        }
    }

    // Preserve scroll position if user has scrolled away - browser may auto-scroll when details elements expand
    var container = document.getElementById('messages');
    var savedScrollTop = (!stickToBottom && container) ? container.scrollTop : null;
    
    msgEl.innerHTML = html;
    
    // Restore scroll position if user had scrolled away (prevents browser auto-scroll on details expansion)
    if (savedScrollTop !== null && container) {
        restoreChatScrollTop(container, savedScrollTop);
    } else if (container && stickToBottom) {
        // CLAMP-ESCAPE: same-task seeding pin for sticking users — the
        // innerHTML swap above can clamp container.scrollTop if the row
        // transiently shrinks; without a seeding write the clamp's scroll
        // event (dispatched before rAF callbacks) is misread as a user
        // scroll-up and releases the stick (see renderMessages' restore).
        pinToBottom(container);
    }
    
    // Set up sticky observers for any expanded tool panels
    msgEl.querySelectorAll('details.tool-call.expanded').forEach(function(details) {
        setupStickyObserver(details);
    });

    // FIX6/FIX1: the msgEl.innerHTML swap above runs on EVERY streaming tick —
    // it discards the row's previous expanded panels (orphaning their sticky
    // observers) and re-mints rc-N copy entries for every tool-args panel
    // (storeRawCopy above). Disconnect the orphaned observers and sweep the
    // orphaned copy entries on a throttle.
    if (typeof sweepStickyObservers === 'function') sweepStickyObservers();
    if (typeof gcRawCopyStoreThrottled === 'function') gcRawCopyStoreThrottled();

    scrollToBottomIfAllowed();
}

function highlightJS(code) {
    var esc = function(s) {
        return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    };
    var tokens = [];
    var i = 0;
    while (i < code.length) {
        // Single-line comment
        if (code[i] === '/' && code[i+1] === '/') {
            var end = code.indexOf('\n', i);
            if (end === -1) end = code.length;
            tokens.push('<span class="sh-comment">' + esc(code.slice(i, end)) + '</span>');
            i = end;
        }
        // Multi-line comment
        else if (code[i] === '/' && code[i+1] === '*') {
            var end = code.indexOf('*/', i + 2);
            if (end === -1) end = code.length; else end += 2;
            tokens.push('<span class="sh-comment">' + esc(code.slice(i, end)) + '</span>');
            i = end;
        }
        // String (double quote)
        else if (code[i] === '"') {
            var j = i + 1;
            while (j < code.length && code[j] !== '"') { if (code[j] === '\\') j++; j++; }
            tokens.push('<span class="sh-string">' + esc(code.slice(i, j + 1)) + '</span>');
            i = j + 1;
        }
        // String (single quote)
        else if (code[i] === "'") {
            var j = i + 1;
            while (j < code.length && code[j] !== "'") { if (code[j] === '\\') j++; j++; }
            tokens.push('<span class="sh-string">' + esc(code.slice(i, j + 1)) + '</span>');
            i = j + 1;
        }
        // Template literal
        else if (code[i] === '`') {
            var j = i + 1;
            while (j < code.length && code[j] !== '`') { if (code[j] === '\\') j++; j++; }
            tokens.push('<span class="sh-string">' + esc(code.slice(i, j + 1)) + '</span>');
            i = j + 1;
        }
        // Number
        else if (/[0-9]/.test(code[i]) && (i === 0 || !/[a-zA-Z_$]/.test(code[i-1]))) {
            var j = i;
            while (j < code.length && /[0-9.xXa-fA-F]/.test(code[j])) j++;
            tokens.push('<span class="sh-number">' + esc(code.slice(i, j)) + '</span>');
            i = j;
        }
        // Word (keyword, identifier, etc)
        else if (/[a-zA-Z_$]/.test(code[i])) {
            var j = i;
            while (j < code.length && /[a-zA-Z0-9_$]/.test(code[j])) j++;
            var word = code.slice(i, j);
            var keywords = ['var','let','const','function','return','if','else','for','while','do','switch','case','break','continue','new','this','class','extends','import','export','default','try','catch','finally','throw','async','await','yield','typeof','instanceof','in','of','delete','void','null','undefined','true','false'];
            if (keywords.indexOf(word) !== -1) {
                tokens.push('<span class="sh-keyword">' + word + '</span>');
            } else {
                tokens.push(word);
            }
            i = j;
        }
        // Other characters (preserve whitespace and special chars)
        else {
            tokens.push(esc(code[i]));
            i++;
        }
    }
    return tokens.join('');
}

function formatContent(content) {
    // Bug-sweep F13: callers (assistant / tldr / caveat render paths) don't all
    // coerce — a non-string content (null, number, object) used to throw on .replace.
    if (typeof content !== 'string') content = content == null ? '' : String(content);
    var html = content;

    // Extract code blocks BEFORE escaping
    var codeBlocks = [];
    // `text` / `plaintext` / `txt` / `plain` fences are prose (email drafts,
    // quoted output): never syntax-highlighted, and styled by
    // `.code-block-text` (pre-wrap, prose font) in 07-markdown.css.
    var PLAIN_FENCE_LANGS = /^(text|plaintext|plain|txt)$/;
    function stashCodeBlock(lang, code) {
        lang = String(lang || '').trim().split(/\s+/)[0].toLowerCase();
        var codeCopyId = storeRawCopy(code);
        var isPlain = PLAIN_FENCE_LANGS.test(lang);
        var isJS = !isPlain && (!lang || lang === 'js' || lang === 'javascript');
        var highlightedCode = isJS ? highlightJS(code) : escapeHtml(code);
        var textCls = isPlain ? ' code-block-text' : '';
        var blockHtml = '<div class="code-block-wrapper' + textCls + '" data-copy-id="' + codeCopyId + '">' +
            '<button class="code-block-expand-btn" onclick="toggleCodeBlockExpand(this, event)" title="' + escapeHtml(t('Expand')) + '">⤢</button>' +
            '<pre class="code-block' + textCls + ' collapsed"><code>' + highlightedCode + '</code></pre>' +
            '<button type="button" class="code-copy-btn" onclick="copyCodeBlock(this, event)" title="' + escapeHtml(t('Copy')) + '" aria-label="' + escapeHtml(t('Copy code')) + '">' + UI_ICONS.copy + '</button></div>';
        codeBlocks.push(blockHtml);
        return '%%CODEBLOCK' + (codeBlocks.length - 1) + '%%';
    }
    // Fences are matched LINE BY LINE (CommonMark): an opener is a line of 3+
    // backticks or tildes (optionally inside `>` quote markers / indentation;
    // a backtick info string may not contain a backtick); the closer is a line
    // holding ONLY a run of the SAME character at least as long as the opener,
    // indented at most 3 columns more than the opener. So a ```` fence may
    // contain ``` lines, and a ``` in the middle of a prose line never opens
    // or closes a block. Inside a quote the block ends with the quote, and the
    // `>` markers are stripped from its lines. An UNTERMINATED fence runs to
    // the end of the content, so a block still being streamed already renders
    // as a code block with its copy button.
    // Each prefix repetition must consume a `>` (no optional-space overlap),
    // so deep `> > > …` lines can't trigger catastrophic backtracking.
    var FENCE_OPEN_RE = /^((?:[ \t]*>)*)([ \t]*)(`{3,}|~{3,})([^\n]*)$/;
    function fenceCols(ws) { return ws.replace(/\t/g, '    ').length; }
    function stripQuoteMarkers(line, depth) {
        for (var q = 0; q < depth; q++) {
            var qm = /^[ \t]*>[ \t]?/.exec(line);
            if (!qm) return null;
            line = line.slice(qm[0].length);
        }
        return line;
    }
    var srcLines = html.split('\n');
    var fencedLines = [];
    for (var fi = 0; fi < srcLines.length; fi++) {
        var fm = FENCE_OPEN_RE.exec(srcLines[fi]);
        if (!fm || (fm[3].charAt(0) === '`' && fm[4].indexOf('`') !== -1)) { fencedLines.push(srcLines[fi]); continue; }
        var fQuoteDepth = (fm[1].match(/>/g) || []).length;
        // The one optional space after the last `>` belongs to the marker.
        var fIndent = Math.max(0, fenceCols(fm[2]) - (fQuoteDepth && /^[ \t]/.test(fm[2]) ? 1 : 0));
        var fChar = fm[3].charAt(0), fLen = fm[3].length;
        var fBody = [], fClosed = false, fk = fi + 1;
        for (; fk < srcLines.length; fk++) {
            var fInner = stripQuoteMarkers(srcLines[fk], fQuoteDepth);
            if (fInner === null) break; // the enclosing quote ended: so does the block
            var cm = /^([ \t]*)(`{3,}|~{3,})[ \t\r]*$/.exec(fInner);
            if (cm && cm[2].charAt(0) === fChar && cm[2].length >= fLen && fenceCols(cm[1]) <= fIndent + 3) { fClosed = true; break; }
            fBody.push(fIndent ? fInner.replace(new RegExp('^ {0,' + fIndent + '}'), '') : fInner);
        }
        var fCode = fClosed ? (fBody.length ? fBody.join('\n') + '\n' : '') : fBody.join('\n');
        fencedLines.push(fm[1] + fm[2] + stashCodeBlock(fm[4], fCode));
        fi = fClosed ? fk : fk - 1;
    }
    html = fencedLines.join('\n');
    
    // Stash inline code before EVERY markdown/placeholder transform. Restore
    // last, after line/table processing and whitespace cleanup, just like fences.
    // Choose a marker absent from input so literal user text cannot impersonate it.
    var inlineCode = [];
    var inlinePrefix = '\u0000INLINE';
    while (content.indexOf(inlinePrefix) !== -1) inlinePrefix += 'I';
    // Code spans follow CommonMark: a backtick run is closed only by a run of
    // EQUAL length, and an unmatched run is literal text (so a stray ``` in
    // prose stays visible instead of opening a span). A span may continue over
    // a soft line break inside one paragraph, but never past a blank line or
    // into a line that starts a block (list item, `>` quote line, heading,
    // table row), so it can't swallow following quote lines, list items or
    // paragraphs. One leading+trailing space is stripped (`` `x` `` -> `x`).
    var SPAN_BLOCK_START = /^[ \t]*(?:$|>|#{1,6}[ \t]|\||[-*+][ \t]|\d+[.)][ \t])/;
    var spanGroups = [];
    html.split('\n').forEach(function(line, idx) {
        if (idx === 0 || SPAN_BLOCK_START.test(line) || /^[ \t]*$/.test(spanGroups[spanGroups.length - 1])) spanGroups.push(line);
        else spanGroups[spanGroups.length - 1] += '\n' + line;
    });
    html = spanGroups.map(function(line) {
        if (line.indexOf('`') === -1) return line;
        var outLine = '', pos = 0, runRe = /`+/g, om;
        while ((om = runRe.exec(line)) !== null) {
            var closeRe = /`+/g, cmm, closeAt = -1;
            closeRe.lastIndex = runRe.lastIndex;
            while ((cmm = closeRe.exec(line)) !== null) {
                if (cmm[0].length === om[0].length) { closeAt = cmm.index; break; }
            }
            if (closeAt < 0) continue; // unmatched run: literal backticks
            var code = line.slice(runRe.lastIndex, closeAt);
            if (code.length > 2 && code.charAt(0) === ' ' && code.charAt(code.length - 1) === ' ' && /[^ ]/.test(code)) code = code.slice(1, -1);
            if (!code) continue; // `` is not a span
            inlineCode.push('<code class="inline-code">' + escapeHtml(code) + '</code>');
            outLine += line.slice(pos, om.index) + inlinePrefix + (inlineCode.length - 1) + '\u0000';
            pos = closeAt + om[0].length;
            runRe.lastIndex = pos;
        }
        return outLine + line.slice(pos);
    }).join('\n');

    // Images ![alt](url) — on RAW text (alt/src escaped here), stashed in the
    // inline-code list so no later pass (links, autolinker, emoji, bold) can
    // touch the markup; a stashed image inside [..](link) still becomes a
    // linked image. Only http(s):// and data:image/ sources are accepted, so
    // javascript:/vbscript:/data:text/html stay literal text. \u0000 is
    // excluded so an inline-code placeholder can't end up inside an attribute.
    html = html.replace(/!\[([^\]\n\u0000]*)\]\(\s*((?:https?:\/\/|data:image\/)[^)\s\u0000]+)\s*\)/g, function(match, alt, src) {
        inlineCode.push('<img class="md-img" alt="' + escapeHtml(alt) + '" src="' + escapeHtml(src) + '">');
        return inlinePrefix + (inlineCode.length - 1) + '\u0000';
    });

    // Extract document placeholders BEFORE escaping
    var documentBlocks = [];
    // Accept BOTH legacy ids (doc_<epoch>_<rand>) and human-readable slug ids
    // ([a-z0-9_]) — the class below covers both; hyphen kept for safety.
    // H14: renderDocumentPlaceholder → sdocRender → sdocRenderContent →
    // formatContent(doc.currentContent) re-enters here, so a doc embedding
    // itself (or A→B→A) recursed until stack overflow. Track the docs being
    // rendered + cap nesting depth (3). The stack lives ON the function
    // (formatContent._docStack) so it is shared across re-entrant calls and
    // survives tests that slice formatContent out of this file on its own.
    var _docStack = formatContent._docStack || (formatContent._docStack = []);
    html = html.replace(/<!--document:([A-Za-z0-9_-]+)-->/g, function(match, docId) {
        var rendered;
        if (_docStack.indexOf(docId) !== -1 || _docStack.length >= 3) {
            var why = _docStack.indexOf(docId) !== -1
                ? t('recursive document reference: {id}', {id: escapeHtml(docId)})
                : t('document nesting too deep: {id}', {id: escapeHtml(docId)});
            rendered = '<span class="sdoc-error sdoc-recursive-ref" data-doc-ref="' + escapeHtml(docId) + '">↻ ' + why + '</span>';
        } else if (typeof renderDocumentPlaceholder === 'function') {
            _docStack.push(docId);
            try { rendered = renderDocumentPlaceholder(docId); }
            finally { _docStack.pop(); }
        } else {
            rendered = '<div class="sdoc-error">' + t('Document: {id}', {id: escapeHtml(docId)}) + '</div>';
        }
        documentBlocks.push(rendered);
        return '%%DOCUMENT' + (documentBlocks.length - 1) + '%%';
    });

    // Extract display template placeholders BEFORE escaping
    var displayBlocks = [];
    html = html.replace(/<!--display:(dsp_\w+)-->/g, function(match, displayId) {
        var rendered = renderDisplayPlaceholder(displayId);
        displayBlocks.push(rendered);
        // Placed via placeholder: drop any eager copy already on screen (e.g.
        // the placeholder just streamed in; the finalize render skips the
        // eager copy, but until then it would show twice).
        if (typeof document !== 'undefined' && document && typeof document.querySelectorAll === 'function') {
            try {
                var eagerCopies = document.querySelectorAll('.displays-container > .display-inline[data-display-id="' + displayId + '"]');
                for (var ec = 0; ec < eagerCopies.length; ec++) {
                    var eagerBox = eagerCopies[ec].parentNode;
                    eagerBox.removeChild(eagerCopies[ec]);
                    if (!eagerBox.querySelector('.display-inline') && eagerBox.parentNode) eagerBox.parentNode.removeChild(eagerBox);
                }
            } catch (_e) { /* rendering must never fail on DOM cleanup */ }
        }
        return '%%DISPLAY' + (displayBlocks.length - 1) + '%%';
    });

    // Now escape the rest of the HTML
    html = escapeHtml(html);
    
    // Bold. MUST NOT span a newline: this pass runs before block splitting,
    // so a cross-line match put <strong> in one block and </strong> in another
    // (e.g. `src/**/x.js` ... `| lib/** |`). A </strong> landing in a table
    // cell is a parser no-op (cell formatting marker), leaving <strong> in the
    // active-formatting list, so it re-opened in every later chat turn of the
    // joined transcript innerHTML (bold bleeding across the whole chat UI).
    html = html.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');

    // Strikethrough ~~text~~ (no inner-edge spaces; code is still stashed).
    html = html.replace(/~~(?=\S)([^~\n]*?\S)~~/g, '<del>$1</del>');

    // Markdown links [text](url) — supports http(s), chrome-extension:// and
    // mailto: URLs (mailto: e.g. from a rich-text paste that kept its links).
    html = html.replace(/\[([^\]]+)\]\(((?:https?|chrome-extension):\/\/[^)]+|mailto:[^)\s"]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

    // Auto-linkify BARE URLs (http/https) so links are clickable even when the
    // agent did not use markdown link syntax. We first stash any already-formed
    // anchors (from the markdown-link pass above) so the autolinker cannot
    // nest a link inside an existing <a>. Inline code is still stashed as tokens
    // until the final restore; the code-span alternative also protects supplied spans.
    var _protectedSpans = [];
    html = html.replace(/<a\b[^>]*>[\s\S]*?<\/a>|<code\b[^>]*>[\s\S]*?<\/code>/g, function(m) {
        _protectedSpans.push(m);
        return '\u0000P' + (_protectedSpans.length - 1) + '\u0000';
    });
    html = html.replace(/\bhttps?:\/\/[^\s<\u0000]+/g, function(url) {
        // Don't swallow trailing sentence punctuation (e.g. "see https://x.com.").
        var trail = '';
        var tm = url.match(/[.,;:!?)\]]+$/);
        if (tm) { trail = tm[0]; url = url.slice(0, url.length - trail.length); }
        return '<a href="' + url + '" target="_blank" rel="noopener">' + url + '</a>' + trail;
    });
    for (var _pi = 0; _pi < _protectedSpans.length; _pi++) {
        (function(span, idx) {
            html = html.replace('\u0000P' + idx + '\u0000', function() { return span; });
        })(_protectedSpans[_pi], _pi);
    }

    // Clickable widget_/doc_ ID chips. MUST run here — after the markdown-link and
    // bare-URL passes and BEFORE the emoji/header/line passes. At this point the
    // text is already HTML-escaped and fenced code, <!--display:--> and
    // <!--document:--> blocks are still %%CODEBLOCK/%%DISPLAY/%%DOCUMENT
    // placeholders, so IDs inside a code fence or inside already-rendered
    // widget/document markup are immune by construction.
    html = decorateIdMentions(html);

    // Emoji shortcodes: convert :name: (e.g. :rocket:, :bug:) to real emoji.
    // Runs after markdown links and bare-URL autolinking while inline/fenced
    // code is still stashed as placeholders, so a ':' belonging to code or a
    // URL is never rewritten. Helper + curated map live
    // in core/055-emoji-shortcodes.js (replaceEmojiShortcodes /
    // SECTION_ICON_SHORTCODES) — CORE tier, so it is defined before every
    // renderer in the page bundle and shipped to the SW via
    // WORKER_SHARED_FILES. Called UNCONDITIONALLY: the old typeof guard could
    // silently skip the pass, hiding a wiring bug instead of surfacing it.
    html = replaceEmojiShortcodes(html);

    // Block structure (headings, hr, tables, lists, blockquotes, paragraphs)
    // is rendered by renderBlocks(); a blockquote's lines (minus `&gt; `) and
    // a quote nested under a list item are rendered by a recursive call, so
    // lists/headings/quotes nest inside quotes and quotes inside list items.
    html = renderBlocks(html.split('\n'), 0);

    // Top-level quotes (depth 0) get the same top-right copy button as code
    // blocks; copyCodeBlock() copies the quote as rich HTML + formatted plain
    // text (no `>` markers on the outer level). Nested quotes are copied as
    // part of their outer quote.
    function quoteHtml(inner, depth) {
        var bqHtml = '<blockquote class="md-blockquote">' + inner + '</blockquote>';
        if (depth > 0) return bqHtml;
        return '<div class="md-quote-wrapper">' + bqHtml +
            '<button type="button" class="code-copy-btn quote-copy-btn" onclick="copyCodeBlock(this, event)" title="' + escapeHtml(t('Copy')) + '" aria-label="' + escapeHtml(t('Copy quote')) + '">' + UI_ICONS.copy + '</button></div>';
    }

    function renderBlocks(lines, depth) {
    var html; // local: recursive calls must not clobber the caller's html
    var out = [];
    var inTable = false;
    var tableClose = '</table></div>'; // '</tbody></table></div>' once a <thead> was emitted
    var tableAligns = [];
    var QUOTE_RE = /^&gt;(\s|$)/;
    var canNest = depth < 16; // bound recursion on pathological > > > … input
    var HR_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
    var HEADING_RE = /^(#{1,6}) (.+)$/;
    function alignAttr(idx) {
        var a = tableAligns[idx];
        return a ? ' class="md-align-' + a + '"' : '';
    }
    // Nested lists. A list item is `-`, `*`, `+` or `N.` / `N)` followed by
    // whitespace; its leading indentation (tab = 4 columns) decides nesting.
    // The whole list (all levels) is accumulated in listHtml and pushed to
    // `out` as ONE line on close, so the paragraph pass below treats it as a
    // single block. listStack holds one {tag, indent} per open level; the
    // innermost <li> of every level stays open until a sibling/parent item
    // (or the end of the list) closes it, so a sub-list lands INSIDE its
    // parent <li> and an ordered parent keeps counting (1. 2. - sub 3.).
    var LIST_ITEM_RE = /^([ \t]*)([-*+]|\d+[.)])[ \t]+(\S.*)$/;
    var listStack = [];
    var listHtml = '';
    var listBlankPending = false;
    function listIndentOf(ws) { return ws.replace(/\t/g, '    ').length; }
    function openListLevel(tag, num, indent) {
        var startNum = (tag === 'ol' && num && num.length <= 9) ? parseInt(num, 10) : 1;
        listHtml += (tag === 'ol' && startNum !== 1) ? '<ol start="' + startNum + '">' : '<' + tag + '>';
        listStack.push({ tag: tag, indent: indent });
    }
    function closeList() {
        if (!listStack.length) return;
        while (listStack.length) listHtml += '</li></' + listStack.pop().tag + '>';
        out.push(listHtml);
        listHtml = '';
        listBlankPending = false;
    }
    function addListItem(m) {
        var indent = listIndentOf(m[1]);
        var numM = /^(\d+)[.)]$/.exec(m[2]);
        var tag = numM ? 'ol' : 'ul';
        var num = numM ? numM[1] : null;
        listBlankPending = false;
        if (!listStack.length) { openListLevel(tag, num, indent); listHtml += openItem(m[3]); return; }
        // Dedent: close deeper levels (1 column of jitter tolerated).
        while (listStack.length > 1 && indent < listStack[listStack.length - 1].indent - 1) {
            listHtml += '</li></' + listStack.pop().tag + '>';
        }
        var top = listStack[listStack.length - 1];
        if (indent >= top.indent + 2) {
            // Deeper by 2+ columns: a sub-list inside the still-open <li>.
            openListLevel(tag, num, indent);
        } else if (top.tag !== tag) {
            // Same level, different kind (- vs 1.): close this list, start a new one.
            listHtml += '</li></' + listStack.pop().tag + '>';
            openListLevel(tag, num, top.indent);
        } else {
            listHtml += '</li>';
        }
        listHtml += openItem(m[3]);
    }
    // Inside a quote, a text line keeps its tabs, leading indentation and
    // runs of spaces: they become character references (&#9; / &#32;) so the
    // paragraph pass's trim() and the `>\s+<` cleanup can't eat them, and
    // `.md-blockquote .md-paragraph { white-space: pre-wrap }` shows them.
    function keepQuoteWhitespace(line) {
        if (/^\s*%%(CODEBLOCK|DISPLAY|DOCUMENT)\d+%%\s*$/.test(line)) return line;
        return line.replace(/[ \t]+$/, '')
            .replace(/^[ \t]+/, function(ws) { return ws.replace(/\t/g, '&#9;').replace(/ /g, '&#32;'); })
            .replace(/\t/g, '&#9;')
            .replace(/ {2,}/g, function(ws) { return ws.replace(/ /g, '&#32;'); });
    }
    // `[ ] text` / `[x] text` items become GFM task items with a disabled
    // checkbox. No space after the <input>: the `>\s+<` cleanup would eat it.
    function openItem(text) {
        var task = /^\[([ xX])\](?:\s+(.*))?$/.exec(text);
        if (!task) return '<li>' + text;
        return '<li class="md-task"><input type="checkbox" class="md-task-box" disabled' +
            (task[1] === ' ' ? '' : ' checked') + '>' + (task[2] || '');
    }

    for (var i = 0; i < lines.length; i++) {
        var ln = lines[i];
        var trimmedLn = ln.trim();

        // Check if this is a list item (-, *, + or number. / number) marker)
        var listMatch = LIST_ITEM_RE.exec(ln);
        var isListItem = !!listMatch;
        // An INDENTED non-item line right under an open list continues the
        // current item (multi-line item / continuation paragraph).
        var isListContinuation = !isListItem && listStack.length > 0 && trimmedLn !== '' &&
            /^[ \t]+\S/.test(ln) && !/^\|.+\|$/.test(ln);
        // Check if this is a blockquote line. NOTE: > has already been escaped to &gt; above.
        // Match `&gt;` followed by either whitespace or end-of-line (so a bare `>` line is
        // treated as an empty blockquote paragraph separator).
        var isBlockquote = canNest && QUOTE_RE.test(trimmedLn);
        // An INDENTED `&gt;` line under an open list is a quote inside the item.
        var isListQuote = canNest && listStack.length > 0 && /^[ \t]+&gt;(\s|$)/.test(ln);
        var headingMatch = HEADING_RE.exec(ln);
        // Check next non-empty line for list continuation.
        var nextIsListItem = false;
        var nextIsListContinuation = false;
        for (var j = i + 1; j < lines.length; j++) {
            var nextTrimmed = lines[j].trim();
            if (nextTrimmed === '') continue;
            nextIsListItem = LIST_ITEM_RE.test(lines[j]);
            nextIsListContinuation = !nextIsListItem && /^[ \t]+\S/.test(lines[j]) && !/^\|.+\|$/.test(lines[j]);
            break;
        }

        if (HR_RE.test(ln)) {
            // Thematic break: checked before the list test so `- - -` / `* * *`
            // aren't list items, and `---` under text is an hr (no setext).
            if (inTable) { out.push(tableClose); inTable = false; }
            closeList();
            out.push('<hr class="md-hr">');
        } else if (headingMatch) {
            // # .. ###### -> h2 .. h6 (h1 is reserved for the page chrome).
            if (inTable) { out.push(tableClose); inTable = false; }
            closeList();
            var hLevel = Math.min(headingMatch[1].length + 1, 6);
            out.push('<h' + hLevel + '>' + headingMatch[2] + '</h' + hLevel + '>');
        } else if (ln.match(/^\|.+\|$/)) {
            closeList();
            var tableOpened = false;
            if (!inTable) {
                while (out.length > 0 && out[out.length - 1].trim() === '') out.pop();
                inTable = true;
                tableOpened = true;
                tableClose = '</table></div>';
                tableAligns = [];
                // Wrapper scrolls wide tables horizontally inside the bubble.
                out.push('<div class="md-table-wrap"><table class="md-table">');
            }
            if (ln.match(/^\|[\s\-:|]+\|$/)) continue;
            var cells = ln.split('|').slice(1, -1);
            if (tableOpened && i + 1 < lines.length && /^\|[\s\-:|]+\|$/.test(lines[i + 1])) {
                // GFM header: the table's FIRST row followed by a delimiter row
                // (| --- | :-: |) becomes <thead>/<th>; the body goes in <tbody>.
                // Tables without that delimiter keep the plain <tr><td> rows.
                // :--- / :---: / ---: set per-column alignment CLASSES (no
                // inline style: CSP).
                tableAligns = lines[i + 1].split('|').slice(1, -1).map(function(d) {
                    d = d.trim();
                    var l = d.charAt(0) === ':', r = d.charAt(d.length - 1) === ':';
                    return l && r && d.length > 1 ? 'center' : l ? 'left' : r ? 'right' : '';
                });
                out.push('<thead><tr>' + cells.map(function(c, ci) { return '<th' + alignAttr(ci) + '>' + c.trim() + '</th>'; }).join('') + '</tr></thead><tbody>');
                tableClose = '</tbody></table></div>';
            } else {
                out.push('<tr>' + cells.map(function(c, ci) { return '<td' + alignAttr(ci) + '>' + c.trim() + '</td>'; }).join('') + '</tr>');
            }
        } else if (isListQuote) {
            // Gather the item's consecutive indented `&gt;` lines and render
            // them (recursively) as a blockquote INSIDE the open <li>.
            var liq = [];
            while (i < lines.length && /^[ \t]+&gt;(\s|$)/.test(lines[i])) {
                liq.push(lines[i].replace(/^[ \t]+&gt;\s?/, ''));
                i++;
            }
            i--;
            listHtml += quoteHtml(renderBlocks(liq, depth + 1), depth);
            listBlankPending = false;
        } else if (isBlockquote) {
            if (inTable) { out.push(tableClose); inTable = false; }
            closeList();
            // Gather the whole quote (a blank line followed by another `&gt;`
            // line keeps it open as a paragraph break), strip the leading
            // `&gt;` plus one optional space, and render the inner lines
            // recursively: lists, headings, tables and nested quotes work.
            var bq = [];
            while (i < lines.length) {
                var bqT = lines[i].trim();
                if (QUOTE_RE.test(bqT)) { bq.push(bqT.replace(/^&gt;\s?/, '')); i++; continue; }
                if (bqT === '') {
                    var bqN = i + 1;
                    while (bqN < lines.length && lines[bqN].trim() === '') bqN++;
                    if (bqN < lines.length && QUOTE_RE.test(lines[bqN].trim())) { bq.push(''); i = bqN; continue; }
                }
                break;
            }
            i--;
            out.push(quoteHtml(renderBlocks(bq, depth + 1), depth));
        } else if (isListItem) {
            if (inTable) { out.push(tableClose); inTable = false; }
            // "1. " items render in an <ol>, "- "/"* "/"+ " items in a <ul>;
            // deeper indentation nests, a change of kind at the same level
            // starts a new list. An <ol> whose first number isn't 1 keeps it
            // via start= (e.g. steps split by a code block continue at 2.).
            // Numbers over 9 digits are ignored.
            addListItem(listMatch);
        } else if (isListContinuation) {
            // After a blank line it is a new paragraph inside the item;
            // otherwise a soft line break within the item's text.
            listHtml += /^%%(CODEBLOCK|DISPLAY|DOCUMENT)\d+%%$/.test(trimmedLn)
                ? trimmedLn // indented fence/display: block content, no <br>
                : listBlankPending
                ? '<span class="md-paragraph md-li-paragraph">' + trimmedLn + '</span>'
                : '<br>' + trimmedLn;
            listBlankPending = false;
        } else if (trimmedLn === '' && listStack.length && (nextIsListItem || nextIsListContinuation)) {
            // Empty line between list items / before an indented continuation
            // paragraph - keep the list open (rendered tight, no stray <br>).
            listBlankPending = true;
            continue;
        } else if (trimmedLn === '') {
            // Preserve the blank line as a PARAGRAPH SEPARATOR. The paragraph
            // pass below flushes its buffer on an empty line, so blank-line-
            // separated text becomes separate block-level .md-paragraph spans
            // (visible spacing via 07-markdown.css) instead of being <br>-
            // joined into one flowing paragraph and then collapsed by the
            // (<br>){2,} cleanup. Blank lines inside lists/blockquotes are
            // handled by the branches above; stray blanks around block
            // elements are swallowed by the cleanup regexes further down.
            // A list still open here ends at this blank line - flush it
            // first so its HTML precedes the separator.
            closeList();
            out.push('');
        } else {
            if (inTable) { out.push(tableClose); inTable = false; }
            closeList();
            out.push(depth > 0 ? keepQuoteWhitespace(ln) : ln);
        }
    }
    if (inTable) out.push(tableClose);
    closeList();
    
    // Join and clean up - remove newlines between list items
    html = out.join('\n');
    html = html.replace(/<\/li>\s*\n\s*<li>/g, '</li><li>');
    html = html.replace(/<ul>\s*\n\s*<li>/g, '<ul><li>');
    html = html.replace(/<\/li>\s*\n\s*<\/ul>/g, '</li></ul>');
    
    // Process remaining content - group consecutive non-block lines into paragraphs
    var finalLines = html.split('\n');
    var result = [];
    var paragraphBuffer = [];
    
    function flushParagraph() {
        if (paragraphBuffer.length > 0) {
            var content = paragraphBuffer.join('<br>').trim();
            if (content && content !== '<br>') {
                result.push('<span class="md-paragraph">' + content + '</span>');
            }
            paragraphBuffer = [];
        }
    }
    
    for (var i = 0; i < finalLines.length; i++) {
        var line = finalLines[i];
        var trimmed = line.trim();
        
        // Check if this is a block element (including table parts, list items, blockquotes)
        if (trimmed.match(/^<(h[2-6]|hr|pre|table|tbody|tr|td|th|ul|ol|li|div|blockquote|\/)/) || trimmed.match(/^%%(DOCUMENT|DISPLAY|CODEBLOCK)\d+%%$/)) {
            flushParagraph();
            result.push(trimmed);
        } else if (trimmed === '') {
            // Empty line - flush paragraph if we have content
            if (paragraphBuffer.length > 0) {
                flushParagraph();
            }
        } else {
            paragraphBuffer.push(trimmed);
        }
    }
    flushParagraph();

    return result.join('');
    } // end renderBlocks
    
    // Aggressive cleanup of spacing issues (BEFORE restoring code blocks)
    html = html.replace(/>\s+</g, '><');
    // Remove empty paragraphs (with optional whitespace/br inside)
    html = html.replace(/<span class="md-paragraph">(\s|<br>)*<\/span>/g, '');
    // Remove multiple consecutive br tags (keep just one if needed)
    html = html.replace(/(<br>\s*){2,}/g, '<br>');
    // Remove anything between closing header and opening table/list/blockquote
    html = html.replace(/(<\/h[2-6]>)(\s|<br>|<span[^>]*>(\s|<br>)*<\/span>)*(<table|<ul|<ol|<blockquote)/g, '$1$4');
    // Remove br/empty content right before any block element
    html = html.replace(/(\s|<br>|<span class="md-paragraph">(\s|<br>)*<\/span>)+(<table|<ul|<ol|<h[2-6]|<hr|<div|<pre|<blockquote)/g, '$3');
    // Remove br tags right after block elements
    html = html.replace(/(<\/table>|<\/ul>|<\/ol>|<\/h[2-6]>|<hr class="md-hr">|<\/div>|<\/pre>|<\/blockquote>)(\s|<br>)+/g, '$1');
    
    // Restore code blocks AFTER cleanup to preserve their whitespace.
    // Function replacement (not a string) so $-patterns ($$, $&, $`, $') in
    // the restored HTML are NOT interpreted by String.replace — same rationale
    // as the protected-span restore above. Safe with `var i` because replace
    // runs synchronously within the same iteration.
    for (var i = 0; i < codeBlocks.length; i++) {
        html = html.replace('%%CODEBLOCK' + i + '%%', function() { return codeBlocks[i]; });
    }

    // Restore display template blocks
    for (var i = 0; i < displayBlocks.length; i++) {
        html = html.replace('%%DISPLAY' + i + '%%', function() { return displayBlocks[i]; });
    }

    // Restore document blocks
    for (var i = 0; i < documentBlocks.length; i++) {
        html = html.replace('%%DOCUMENT' + i + '%%', function() { return documentBlocks[i]; });
    }
    
    for (var i = 0; i < inlineCode.length; i++) {
        html = html.replace(inlinePrefix + i + '\u0000', function() { return inlineCode[i]; });
    }

    // Defence in depth: re-serialise output carrying inline formatting tags
    // through an inert <template> so every element is closed INSIDE this
    // fragment. Callers join many messages' HTML into ONE innerHTML /
    // insertAdjacentHTML (renderMessages, _tryIncrementalRender); a mis-nested
    // <strong>/<del>/<a> there is reconstructed by the HTML parser in every
    // following message. Inlined (not a helper) because tests and the worker
    // slice formatContent on its own. A cheap tag-stack scan runs first: only
    // output that is actually mis-nested/unclosed is re-parsed, so well-formed
    // output stays byte-identical and plain messages pay no parse cost.
    var _balNeeded = false;
    if (/<(strong|del|a)\b/.test(html)) {
        var _balStack = [], _balM, _balRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*?(\/?)>/g;
        var _balVoid = /^(br|hr|img|input|wbr|meta|link|col|source|area|base|embed|param|track)$/i;
        while ((_balM = _balRe.exec(html)) !== null) {
            var _balTag = _balM[2].toLowerCase();
            if (_balM[3] || _balVoid.test(_balTag)) continue;
            if (!_balM[1]) { _balStack.push(_balTag); continue; }
            if (_balStack.length && _balStack[_balStack.length - 1] === _balTag) { _balStack.pop(); continue; }
            _balNeeded = true; break;
        }
        if (_balStack.length) _balNeeded = true;
    }
    if (_balNeeded && typeof document !== 'undefined' && document &&
        typeof document.createElement === 'function') {
        try {
            var _balTpl = document.createElement('template');
            if ('content' in _balTpl) { _balTpl.innerHTML = html; html = _balTpl.innerHTML; }
        } catch (_balErr) { /* keep the unbalanced-but-rendered html */ }
    }

    // Apply search highlighting if active
    if (window.currentSearchHighlight) {
        html = applySearchHighlight(html, window.currentSearchHighlight);
    }
    
    return html;
}

// Decorate bare widget_/doc IDs written in chat text — by the agent OR by the
// user (user bubbles run through this same formatContent pipeline, see the
// user-text-md branch above) — as clickable chips with a hover tooltip.
// ID formats are anchored on the real generators:
//   widget_<Date.now()>_<Math.random().toString(36).substr(2,9)>  tools/080-widget-tools.js:68
//   document ids: human-readable title slugs ([a-z0-9_], e.g. 'q3_report',
//   'q3_report_2' on collision)                tools/110-smart-documents.js (_sdocNewId)
//   LEGACY document ids: doc_<Date.now()>_<Math.random().toString(36).substr(2,7)>
// Legacy widget/doc ids are matched by pattern (the \d{10,} epoch requirement
// is what keeps prose like "doc_id" / "widget_id" and a bare "doc_1234" from
// being decorated). Slug doc ids carry no marker, so they are decorated ONLY
// on an exact word-token match against the KNOWN document ids in the
// smartDocuments registry (memoised alternation regex below) — never by
// shape, so arbitrary prose words are safe. All id alphabets are [a-z0-9_],
// safe verbatim inside the single-quoted onclick argument and the title
// attribute — no quote can ever appear in them.

// Memoised \b(id1|id2|…)\b matcher over the KNOWN slug document ids.
// Rebuilt only when the id set changes (formatContent re-runs on every
// streaming repaint, so this must be cheap in steady state). Legacy-format
// ids are excluded — the legacy pattern pass already covers them. Ids are
// filtered to [a-z0-9_] so no regex escaping is needed.
var _docIdChipRegex = null;
var _docIdChipKey = '';
function _knownDocIdRegex() {
    try {
        if (typeof smartDocuments === 'undefined' || !smartDocuments) return null;
        var ids = [];
        for (var k in smartDocuments) {
            if (/^[a-z0-9_]+$/.test(k) && !/^doc_\d{10,}_[a-z0-9]{1,9}$/.test(k)) ids.push(k);
        }
        if (!ids.length) return null;
        ids.sort();
        var key = ids.join('|');
        if (key !== _docIdChipKey || !_docIdChipRegex) {
            _docIdChipKey = key;
            _docIdChipRegex = new RegExp('\\b(?:' + key + ')\\b', 'g');
        }
        return _docIdChipRegex;
    } catch (e) { return null; }
}

function decorateIdMentions(html) {
    // Fast path first: formatContent re-runs on EVERY streaming repaint (rAF tick,
    // core/050-streaming.js:268), so the common case must stay cheap: two indexOf
    // scans, plus ONE memoised-regex test for slug doc ids (they carry no 'doc_'
    // marker an indexOf could find).
    if (html.indexOf('widget_') === -1 && html.indexOf('doc_') === -1) {
        var _kre = _knownDocIdRegex();
        if (!_kre) return html;
        _kre.lastIndex = 0;
        if (!_kre.test(html)) return html;
    }

    // Stash-then-restore, same trick as the bare-URL autolinker in formatContent.
    // Two passes, in this order:
    //  1. <a>/<code> spans — never rewrite an ID that is already a link or that the
    //     author deliberately showed as inline code.
    //  2. ANY-SCHEME URL-ish runs. The autolinker above only handles http/https, so
    //     without this an ID inside a chrome-extension:// , file:// or ftp:// URL
    //     would get a chip spliced into the middle of the URL. The [^\s<\u0000]
    //     class keeps the run from swallowing markup or a marker minted by pass 1.
    // Every chip this function EMITS is stashed the same way (see the two passes
    // below): the doc pass scans the widget pass's output, so a widget whose title
    // contains a doc_ id would otherwise get a <span> spliced inside that chip's
    // own title="…" attribute. Markers are inert text, so a stashed chip is
    // invisible to every later pass and comes back verbatim in the restore loop.
    var idSpans = [];
    function stash(m) {
        idSpans.push(m);
        return '\u0000M' + (idSpans.length - 1) + '\u0000';
    }
    html = html.replace(/<a\b[^>]*>[\s\S]*?<\/a>|<code\b[^>]*>[\s\S]*?<\/code>/g, stash);
    html = html.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<\u0000]+/gi, stash);

    // A6B2-01: BOTH widget-id formats — generateWidgetId's legacy
    // widget_<ms>_<rand> and the current widget_<64-hex SHA-256 digest>
    // (lowercase; the trailing \b rejects a 65+ hex run).
    html = html.replace(/\bwidget_(?:\d{10,}_[a-z0-9]{1,9}|[0-9a-f]{64})\b/g, function(id) {
        // Resolve a friendly name when we can. getWidgetById lives in the TOOLS tier
        // (loaded after this ui file) and walks the `chats` map, so it is both
        // typeof-guarded and try/catch-wrapped: a rendering pass must never throw
        // because a widget store is missing (e.g. headless/SW contexts). NOTE the
        // lookup is deterministic but NOT allocation-free and NOT side-effect-free:
        // it builds Object.values(chatWidgets).flat() and repopulates the
        // chatWidgets cache (080-widget-tools.js:187,199-202) on every repaint that
        // paints a chip. Cheap in practice (0-2 chips per message), never memoised.
        var name = '';
        try {
            if (typeof getWidgetById === 'function') {
                var w = getWidgetById(id);
                if (w && w.title) name = String(w.title);
            }
        } catch (e) {}
        var tip = name ? t('Open widget: {name}', {name: name}) : t('Click to open widget {id}', {id: id});
        // stash(), NOT a direct return: the doc pass below scans this pass's output,
        // and a widget title can legitimately contain a doc_ id ("Summary of
        // doc_1784927648803_a1b2c3d") — returning the chip inline let that pass
        // splice a <span> into this chip's own title attribute.
        return stash('<span class="id-mention id-mention-widget" role="button" tabindex="0" data-kbd-click onclick="openWidgetMention(\'' + id + '\', event)" title="' + escapeAttr(tip) + '">' + id + '</span>');
    });

    html = html.replace(/\bdoc_\d{10,}_[a-z0-9]{1,9}\b/g, function(id) {
        // smartDocuments (tools/110-smart-documents.js:7) is hydrated lazily, so an
        // unresolved doc just gets the generic tooltip — openDocumentMention loads
        // it from IndexedDB on click.
        var name = '';
        try {
            if (typeof smartDocuments !== 'undefined' && smartDocuments && smartDocuments[id] && smartDocuments[id].title) {
                name = String(smartDocuments[id].title);
            }
        } catch (e) {}
        var tip = name ? t('Open document: {name}', {name: name}) : t('Click to open document {id}', {id: id});
        // Stashed for symmetry — a doc titled with a widget_ id is only safe today
        // because the widget pass happens to run first. Stashing makes both passes
        // order-independent instead of relying on that accident.
        return stash('<span class="id-mention id-mention-doc" role="button" tabindex="0" data-kbd-click onclick="openDocumentMention(\'' + id + '\', event)" title="' + escapeAttr(tip) + '">' + id + '</span>');
    });

    // Slug document ids (human-readable, no prefix): decorate ONLY exact word
    // tokens matching a KNOWN document id (see _knownDocIdRegex above). Runs
    // after the legacy passes, whose chips are stashed and therefore invisible
    // here. Case-sensitive: ids are lowercase, so prose like "Roadmap" never
    // matches a doc id 'roadmap'.
    var _slugRe = _knownDocIdRegex();
    if (_slugRe) {
        _slugRe.lastIndex = 0;
        html = html.replace(_slugRe, function(id) {
            var name = '';
            try {
                if (typeof smartDocuments !== 'undefined' && smartDocuments && smartDocuments[id] && smartDocuments[id].title) {
                    name = String(smartDocuments[id].title);
                }
            } catch (e) {}
            var tip = name ? t('Open document: {name}', {name: name}) : t('Click to open document {id}', {id: id});
            return stash('<span class="id-mention id-mention-doc" role="button" tabindex="0" data-kbd-click onclick="openDocumentMention(\'' + id + '\', event)" title="' + escapeAttr(tip) + '">' + id + '</span>');
        });
    }

    // Function replacements (not strings) so $-patterns in the restored markup are
    // never interpreted by String.replace — same rationale as the restores above.
    for (var _mi = 0; _mi < idSpans.length; _mi++) {
        (function(span, idx) {
            html = html.replace('\u0000M' + idx + '\u0000', function() { return span; });
        })(idSpans[_mi], _mi);
    }
    return html;
}

// Render a transient "queued" user bubble at the bottom of the chat for the message
// the user typed during streaming. The bubble is purely visual — the actual message
// lives in pendingInjectionsByChatId until flushPendingInjection moves it into the
// real chat history. This avoids the previous "message disappears" UX.
function renderQueuedUserBubble(container) {
    if (!container) return;
    // Always remove any previous queued bubble first — idempotent.
    var existing = container.querySelector('.message.user.queued');
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

    if (!currentChatId) return;
    var entry = pendingInjectionsByChatId[currentChatId];
    if (!entry) return;
    // QUEUE-SYNC-FIX: self-healing retirement of a stale mirror entry. This map
    // entry is page-side optimistic UI; the authoritative copy lives in the SW
    // and is consumed by flushPendingInjection, which broadcasts 'userInjected'
    // so we delete our mirror. If that ONE broadcast is lost or races (SW
    // restart, port blip), nothing else retires the entry and the "Queued"
    // badge re-paints forever. Detect the flush directly instead: if the LAST
    // user message in the mirrored transcript equals the queued text, the
    // injection has landed — retire the bubble. Likewise if the run has ended
    // un-paused (the SW drops un-flushed injections at loop exit), the entry
    // can never flush — it's stale.
    var _qChat = chats[currentChatId];
    if (_qChat && _qChat.messages && entry.text) {
        for (var _qi = _qChat.messages.length - 1; _qi >= 0; _qi--) {
            var _qm = _qChat.messages[_qi];
            if (_qm && _qm.role === 'user' && typeof _qm.content === 'string') {
                if (_qm.content === entry.text) {
                    delete pendingInjectionsByChatId[currentChatId];
                    return;
                }
                break; // only the LAST user message can be the flushed injection
            }
        }
    }
    if (!runningChatIds[currentChatId] && !(typeof pausedChats !== 'undefined' && pausedChats[currentChatId])) {
        // Not running and not paused: a paused chat keeps its SW-side injection
        // (flushed on resume), so its bubble stays. Anything else is a leftover.
        delete pendingInjectionsByChatId[currentChatId];
        return;
    }
    var text = entry.text || '';
    var images = entry.images || [];
    if (!text && (!images || images.length === 0)) return;

    var bubble = document.createElement('div');
    // Styled as a NORMAL user bubble (no "Queued" badge) — the send is
    // effectively instant (interrupt + flush), so the optimistic bubble must
    // be visually indistinguishable from the real message that replaces it.
    // The 'queued' class is kept purely as the selector for the idempotent
    // removal above; it no longer carries any special styling.
    // A queued injection can BE a sub-agent report notice (mid-run notices
    // ride pendingInjectionsByChatId) — give the optimistic bubble the same
    // designed-callout treatment as the flushed row so it doesn't flash
    // plain-blob first (renderSubReportNotices, 175-sub-agent-ui.js).
    // SUB-NOTICE-META (B part 2b): the entry's subNotices + the chat rows
    // (sub_msg dedupe), same as the flushed row. '' = every notice is
    // already shown as a standalone callout — no text bubble.
    var _qNoticeHtml = (text && typeof renderSubReportNotices === 'function')
        ? renderSubReportNotices(text, (_qChat && _qChat.messages) || [], [], entry.subNotices) : null;
    if (_qNoticeHtml === '' && images.length === 0) return;
    bubble.className = 'message user queued' + (_qNoticeHtml != null ? ' sub-notice-msg' : '');
    var inner = '<div class="message-content">';
    if (text) {
        inner += (_qNoticeHtml != null) ? _qNoticeHtml
            : '<div class="user-text user-text-md">' + (typeof formatContent === 'function' ? formatContent(text) : escapeHtml(text)) + '</div>';
    }
    if (images && images.length > 0) {
        inner += '<div class="queued-attachments">' + tn(images.length, '{count} attachment', '{count} attachments') + '</div>';
    }
    inner += '</div>';
    bubble.innerHTML = inner;

    // Append at the very end of the messages container. INT-B2: during
    // streaming the container is [#messages-inner][#streaming-text] and the
    // old target (#messages-inner) put the optimistic bubble ABOVE the live
    // streaming text — so for the whole Enter→userInjected window the
    // pre-interrupt stream appeared visually AFTER the user's new message.
    // Place the bubble AFTER a same-chat #streaming-text instead (true end).
    // Removal stays idempotent — the selector at the top of this function
    // finds it regardless of parent. A foreign-chat streaming el is already
    // dropped by SC-1 before we get here; the dataset check is just defense.
    var _qStreamEl = document.getElementById('streaming-text');
    if (_qStreamEl && _qStreamEl.parentNode === container && _qStreamEl.dataset.chatId === currentChatId) {
        container.insertBefore(bubble, _qStreamEl.nextSibling);
    } else {
        var inner2 = container.querySelector('#messages-inner') || container;
        inner2.appendChild(bubble);
    }
}
