// =============================================
// Sub-Agent UI — sidebar breadcrumb, Workers strip, sub_report rendering.
// =============================================
// The runtime lives in src/js/core/097-sub-agent-registry.js; this file
// is the rendering layer. Three surfaces:
//
//   1. sub_report messages — rendered as a styled callout inline in the
//      parent chat history (called from 250-message-render.js).
//   2. Sidebar breadcrumb — a "↳ parent: …" pill on sub-agent chat list
//      rows so the user knows the chat is a delegated worker.
//   3. Workers strip — a compact chip row above the chat input in any
//      chat that owns live sub-agents. Each chip = one sub, with state
//      pill and a click-through into the sub's chat.
//
// Listener: every render path re-derives state from SubAgents.listAll() +
// SubAgents.isQueued() (pool-queue mirror of the SW's poolSnapshot().queue_ids,
// installed by applySnapshot from the subagent-snapshot envelope). The registry calls notify on every mutation
// (spawn/report/stop/sleep/wake), and we subscribe via SubAgents.addListener.

// ---------- sub_report renderer (called from 250-message-render.js) ----------

// Whitelist of accepted statuses for class-name interpolation. Defense-in-
// depth: report.status is server-validated, but if any future code path
// pushes a sub_report row with an unsanitized status the class attribute
// stays safe.
var SUB_REPORT_STATUSES = { done: 1, error: 1, partial: 1, need_input: 1, cancelled: 1, running: 1, waiting: 1 };

// Review-state badge palette (Orchestrator §3 deliverable review flow).
// Keys = the review_state values the registry persists on a sub record:
// 'pending' (auto on every report_to_parent) → 'accepted' /
// 'revision_requested' (parent verdict via wake_sub_agent's review_state
// arg) / 'cross_checked' (independent reviewer sub aimed at it). Unknown or
// missing values render no badge. Inline styles keep the badge
// self-contained (no companion CSS edit needed).
var SUB_REVIEW_BADGES = {
    pending:            { label: N_('review pending'),     bg: 'var(--warning-bg, #5c4d10)', fg: 'var(--warning-text, #ffe289)' },
    accepted:           { label: N_('accepted'),           bg: '#1d5c2e', fg: '#a9f5c1' },
    revision_requested: { label: N_('revision requested'), bg: '#6b271d', fg: '#ffbfae' },
    cross_checked:      { label: N_('cross-checked'),      bg: '#1d3f6b', fg: '#aecdf5' }
};

// User open/collapse choices for sub-report cards, keyed by a stable
// per-card key. renderMessages rebuilds the chat
// innerHTML on every repaint (each progress append / live-state change),
// which would otherwise snap a user-collapsed live card back open and shut
// a user-opened data panel. Session-scoped on purpose — defaults win again
// after a reload.
var _subReportOpenPref = Object.create(null);

// −/+ string-collapse and ⤢ full-height choices for the input/output
// panels INSIDE a sub-report card, keyed 'str:'/'exp:' + cardKey +
// ':in'/':out'. Live cards repaint on every progress append; with the
// per-render Math.random() ids formatJsonValue mints, every repaint
// forgot the user's toggle and snapped the panel back to its default.
// Stable keys + this map make the choice survive repaints. Session-
// scoped on purpose, like _subReportOpenPref above.
var _subPanelPref = Object.create(null);

// storeRawCopy() (200-ui-interactions.js) appends a NEW _rawCopyStore
// entry on every call. A live sub card re-renders on every progress
// event and used to push two fresh entries per repaint, growing the
// store without bound for the lifetime of the page. Write under a
// STABLE per-card key and overwrite instead — one entry per panel per
// card, however often it repaints.
function _storeSubRawCopy(key, content) {
    if (typeof window !== 'undefined') {
        window._rawCopyStore = window._rawCopyStore || {};
        window._rawCopyStore[key] = content;
    }
    return key;
}

// Same −/+ long-string collapse affordance as formatJsonValue's string
// case (190-json-format.js), but with a STABLE DOM id + pref key instead
// of a random per-render id, so the toggle state survives the card's
// progress repaints. Toggling is handled by the delegated click listener
// below (data-sub-collapse) — no inline onclick, same XSS rationale as
// the chip / open-chat buttons.
function _renderSubCollapsibleText(text, prefKey, domId) {
    var escaped = escapeHtml(text);
    var lines = text.split('\n');
    var lineCount = lines.length;
    if (lineCount <= 1 && text.length <= 80) {
        return '<span class="json-str">' + escaped + '</span>';
    }
    var firstLine = lines[0];
    if (firstLine.length > 80) firstLine = firstLine.substring(0, 77) + '...';
    var preview = escapeHtml(firstLine);
    if (lineCount > 1) {
        preview += '<span class="json-preview"> ' + tn(lineCount - 1, '+{count} line', '+{count} lines') + '</span>';
    }
    var collapsed = !!_subPanelPref['str:' + prefKey];
    return '<span class="json-collapse" data-sub-collapse="' + escapeHtml(prefKey) + '" data-sub-collapse-id="' + escapeHtml(domId) + '">' + (collapsed ? '+' : '−') + '</span>' +
        '<span id="' + escapeHtml(domId) + '" class="json-collapsible json-str"' + (collapsed ? ' style="display:none"' : '') + '>' + escaped + '</span>' +
        '<span id="' + escapeHtml(domId) + '-collapsed" class="json-collapsed json-str"' + (collapsed ? '' : ' style="display:none"') + '>' + preview + '</span>';
}

// SECTION_ICON_SHORTCODES (shortcode → emoji map) and replaceEmojiShortcodes
// moved to src/js/core/055-emoji-shortcodes.js (core tier) so EVERY markdown
// render path — not just the sub-agent surfaces — can reach them.
// _SECTION_EMOJI_RE / _liftSectionIcon / _applySectionIcons below still read
// the global SECTION_ICON_SHORTCODES map from there.

// Leading-emoji matcher: a run of pictographic codepoints incl. ZWJ
// sequences, VS16, skin tones and keycap. Prefers the Unicode
// property-escape form; falls back to explicit ranges on engines without
// \p{...} support (the codebase has no other u-flag property escapes, so
// keep the fallback arm).
var _SECTION_EMOJI_RE = (function() {
    try {
        return new RegExp('^((?:\\p{Extended_Pictographic}|[\\u200D\\uFE0F\\u20E3\\u{1F3FB}-\\u{1F3FF}])+)', 'u');
    } catch (_) {
        return /^((?:[\u2190-\u2BFF\u2600-\u27BF\uFE0F\u200D\u20E3]|[\uD83C-\uDBFF][\uDC00-\uDFFF])+)/;
    }
})();

// Lift a leading :shortcode: or emoji off already-rendered (escaped)
// heading/bold inner HTML into <span class="section-icon">…</span>.
// XSS-safe by construction: the emoji comes from the curated map above or
// is a pictographic-only match from HTML that formatContent already
// escaped (emoji contain no <, >, & or quotes); the remaining inner HTML
// is re-emitted unchanged.
function _liftSectionIcon(inner) {
    var m = inner.match(/^:([a-z0-9_+-]+):\s*/);
    if (m) {
        // OWN-property guard: a bare [m[1]] lookup walks the prototype
        // chain, so :constructor: / :__proto__: / :hasOwnProperty: would
        // render Object.prototype members as "icon" text. Only curated
        // string values from the map itself count.
        var emoji = Object.prototype.hasOwnProperty.call(SECTION_ICON_SHORTCODES, m[1])
            ? SECTION_ICON_SHORTCODES[m[1]] : null;
        if (typeof emoji !== 'string' || !emoji) return inner; // unknown shortcode — leave text as-is
        return '<span class="section-icon">' + emoji + '</span>' + inner.slice(m[0].length);
    }
    var e = inner.match(_SECTION_EMOJI_RE);
    if (e && e[1]) {
        var rest = inner.slice(e[1].length).replace(/^\s+/, '');
        return '<span class="section-icon">' + e[1] + '</span>' + rest;
    }
    return inner;
}

// Post-pass over formatContent() output for the sub-agent surfaces only:
// lifts leading emoji / GitHub-style shortcodes on <h2>–<h5> headings and
// on bold-line pseudo-headings (a <strong> that OPENS an md-paragraph —
// the exact shape flushParagraph in 250-message-render.js emits for a
// line starting with **…**). Regular chat messages never pass through
// here, so global rendering is unaffected.
function _applySectionIcons(html) {
    if (!html) return html;
    html = html.replace(/<(h[2-5])>([\s\S]*?)<\/\1>/g, function(m0, tag, inner) {
        return '<' + tag + '>' + _liftSectionIcon(inner) + '</' + tag + '>';
    });
    // Bold-line pseudo-headings: a <strong> that opens a rendered LINE.
    // formatContent merges blank-line-separated text lines between block
    // elements into ONE md-paragraph joined with <br> (flushParagraph,
    // 250-message-render.js:1902), so the real anchor is EITHER the
    // paragraph opening OR a preceding <br> — anchoring on the paragraph
    // shape alone missed nearly every real bold heading.
    html = html.replace(/(<span class="md-paragraph">|<br>)(<strong>)([\s\S]*?)(<\/strong>)/g, function(m0, pre, open, inner, close) {
        return pre + open + _liftSectionIcon(inner) + close;
    });
    return html;
}

// replaceEmojiShortcodes moved to src/js/core/055-emoji-shortcodes.js — see
// the note above SECTION_ICON_SHORTCODES.

// F1 — literal-newline normaliser shared by every sub surface. CRLF → LF;
// a double-escaped text (NO real newline and at least 2 literal "\n"
// sequences) is unescaped. A lone literal "\n" in real prose or code, or
// any text that already has real newlines, is left alone. Same rule as the
// producer-side _subNormalizeNewlines (core/097-sub-agent-registry.js), kept
// separate so this render file has no core dependency (legacy rows).
function _subRenderNewlines(t) {
    var s = String(t == null ? '' : t).replace(/\r\n?/g, '\n');
    if (s.indexOf('\n') === -1 && s.split('\\n').length - 1 >= 2) {
        s = s.replace(/\\r\\n|\\n/g, '\n');
    }
    return s;
}

// F1 — the ONE markdown renderer for every sub-agent surface: collapsible
// input/output panels, progress stream, notice + lifecycle cards, the
// sub_msg callout and the progress-card output. formatContent
// (250-message-render.js) + the section-icon lift, never throws: a missing
// or throwing formatContent degrades to escaped text with <br> breaks.
function renderSubMarkdown(t) {
    var s = _subRenderNewlines(t);
    try {
        if (typeof formatContent !== 'function') throw new Error('formatContent unavailable');
        return _applySectionIcons(formatContent(s));
    } catch (_) {
        return '<span class="md-paragraph">' + escapeHtml(s).replace(/\n/g, '<br>') + '</span>';
    }
}

// F3 — a long ERROR summary renders as markdown inside the <details>;
// only a raw JSON body or a stack trace (synthesized / crash headlines)
// stays escaped pre-wrap text.
function _subIsRawErrorPayload(s) {
    var t = String(s || '').trim();
    // A JSON document opens with a key / value — a markdown link or
    // checkbox ("[docs](…)", "[x] …") is prose, not a payload.
    if (/^\{\s*["}]/.test(t) || /^\[\s*[\[{"\d\]-]/.test(t)) return true;
    // V8 stack frame: "at fn (file.js:12:5)" / "at file.js:12:5" — not
    // prose such as "at 10:30 the deploy failed".
    if (/(?:^|\n)[ \t]*at\s+(?:[^\n]*\(\S+:\d+(?::\d+)?\)|\S+:\d+:\d+)/.test(t)) return true;
    if (t.indexOf('```') === -1 && /\{\s*"[^"\n]{1,64}"\s*:/.test(t)) return true;
    return false;
}

// Markdown variant of _renderSubCollapsibleText — same structure (collapse
// toggle + expanded element + collapsed preview, SAME ids/classes/data
// attributes so the delegated [data-sub-collapse] listener and _subPanelPref
// keep working), but the EXPANDED element renders the text as markdown via
// formatContent (250-message-render.js) inside a markdown-body container —
// the same pattern _subProgressHtml below already uses. The collapsed
// preview stays PLAIN TEXT (first non-empty line, markdown noise stripped —
// same regex chain as the card-header previewSrc). Falls back to the
// escaped-text variant when formatContent is unavailable.
function _renderSubCollapsibleMarkdown(text, prefKey, domId) {
    if (typeof formatContent !== 'function') {
        return _renderSubCollapsibleText(text, prefKey, domId);
    }
    text = _subRenderNewlines(text);
    // F1: shared renderer (its catch keeps the escaped md-paragraph + <br>
    // fallback shape — the surrounding pre.sub-md resets white-space).
    var rendered = renderSubMarkdown(text);
    var lines = text.split('\n');
    var lineCount = lines.length;
    if (lineCount <= 1 && text.length <= 80) {
        return '<span class="json-str sub-md-inline markdown-body">' + rendered + '</span>';
    }
    // Plain-text one-line preview: first non-empty line with leading
    // header/bullet markers, **bold** and `code` stripped (same chain as
    // previewSrc in renderSubReport).
    var firstLine = (lines.find(function(l) { return l.trim().length > 0; }) || '')
        .replace(/^#+\s*/, '')
        .replace(/^[-*]\s+/, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .trim();
    if (firstLine.length > 80) firstLine = firstLine.substring(0, 77) + '...';
    var preview = escapeHtml(firstLine);
    if (lineCount > 1) {
        preview += '<span class="json-preview"> ' + tn(lineCount - 1, '+{count} line', '+{count} lines') + '</span>';
    }
    var collapsed = !!_subPanelPref['str:' + prefKey];
    // NOTE: the expanded element renders display:block (CSS) so the markdown
    // body sits on its own line under the −/+ toggle. toggleJsonCollapse
    // re-shows with display:'inline' — the delegated listener below restores
    // '' for .sub-md elements so the stylesheet rule applies again.
    return '<span class="json-collapse" data-sub-collapse="' + escapeHtml(prefKey) + '" data-sub-collapse-id="' + escapeHtml(domId) + '">' + (collapsed ? '+' : '−') + '</span>' +
        '<span id="' + escapeHtml(domId) + '" class="json-collapsible json-str sub-md markdown-body"' + (collapsed ? ' style="display:none"' : '') + '>' + rendered + '</span>' +
        '<span id="' + escapeHtml(domId) + '-collapsed" class="json-collapsed json-str"' + (collapsed ? '' : ' style="display:none"') + '>' + preview + '</span>';
}

// onclick shim for the ⤢ expand buttons on sub-report input/output
// panels. Delegates to toggleToolExpand (190-json-format.js) for the
// actual class flips, then records the resulting state so the next
// repaint renders the panel already expanded/collapsed. toggleToolExpand
// calls event.stopPropagation(), so the document-level delegated
// listener can never observe these clicks — hence the explicit shim.
function toggleSubReportExpand(btn, event) {
    if (typeof toggleToolExpand === 'function') toggleToolExpand(btn, event);
    try {
        var wrapper = btn.closest('.tool-args-wrapper') || btn.closest('.tool-result-wrapper');
        var key = wrapper && wrapper.getAttribute('data-sub-expand-key');
        var pre = wrapper ? (wrapper.querySelector('.tool-args') || wrapper.querySelector('pre')) : null;
        if (key && pre) _subPanelPref['exp:' + key] = pre.classList.contains('expanded');
    } catch (_) { /* ignore */ }
}

// ---------- sub progress card (update_action_state mirrored from the sub) ----------
// recordSubActionState (097-sub-agent-registry.js) stamps msg.actionState /
// phase.actionState with the sub's latest update_action_state snapshot
// ({state, icon, label, tasks, output, at}). Render it as a state pill +
// label head + tasks checklist. Class names are whitelist-interpolated —
// same defense-in-depth rationale as SUB_REPORT_STATUSES above.
var SUB_ACTION_STATES = { running: 1, waiting: 1, stuck: 1, done: 1, error: 1, finished: 1, pr_opened: 1, finished_with_caveat: 1 };
var SUB_ACTION_TASK_STATUSES = { pending: 1, running: 1, done: 1, error: 1 };
function _subActionStateHtml(st) {
    if (!st) return '';
    var tasks = Array.isArray(st.tasks) ? st.tasks : [];
    // F6: update_action_state `output` (saved by recordSubActionState,
    // core/097) is rendered under the tasks — it alone keeps the card.
    var output = (typeof st.output === 'string') ? st.output.trim() : '';
    if (!st.label && !tasks.length && !output) return '';
    var stClass = Object.prototype.hasOwnProperty.call(SUB_ACTION_STATES, st.state) ? st.state : 'running';
    var head = '';
    if (st.label) {
        // Display words for the state pill (the sub-action-* class keeps the raw state).
        var stateLabels = { running: t('running'), waiting: t('waiting'), stuck: t('stuck'), done: t('done'), error: t('error'),
            finished: t('finished'), pr_opened: t('PR opened'), finished_with_caveat: t('finished with caveat') };
        head = '<div class="sub-report-action-head">' +
            '<span class="sub-report-action-pill">' + escapeHtml(stateLabels[stClass] || stClass) + '</span>' +
            '<span class="sub-report-action-label">' + escapeHtml(String(st.label)) + '</span>' +
        '</div>';
    }
    var rows = tasks.map(function(task) {
        var ts = (task && Object.prototype.hasOwnProperty.call(SUB_ACTION_TASK_STATUSES, task.status)) ? task.status : 'pending';
        var glyph = (ts === 'done') ? '\u2713'
                  : (ts === 'error') ? '\u2715'
                  : (ts === 'running') ? '<span class="sub-report-spinner sub-report-task-spinner" aria-hidden="true"></span>'
                  : '\u25cb';
        return '<div class="sub-report-task sub-task-' + ts + '">' +
            '<span class="sub-report-task-icon" aria-hidden="true">' + glyph + '</span>' +
            '<span class="sub-report-task-label">' + escapeHtml(String((task && task.label) || '')) + '</span>' +
        '</div>';
    }).join('');
    var outHtml = output ? '<div class="sub-notice-body markdown-body">' + renderSubMarkdown(output) + '</div>' : '';
    return '<div class="sub-report-action-state sub-action-' + stClass + '">' + head + rows + outHtml + '</div>';
}

// Resolve the status to SHOW for a sub_report card. Terminal stored statuses
// are authoritative; a non-terminal (running/partial) card reflects the LIVE
// registry state so the spinner/label tracks the worker in real time even
// between the discrete rows we persist (spawn -> progress -> final report).
function _subReportLiveStatus(msg) {
    var stored = (msg.report && msg.report.status) || 'partial';
    if (stored === 'done' || stored === 'error' || stored === 'need_input' || stored === 'cancelled') return stored;
    var live = null;
    if (msg.subAgentId && typeof SubAgents !== 'undefined' && SubAgents.getById) {
        var r = SubAgents.getById(msg.subAgentId);
        if (r) live = r.state;
    }
    if (live === 'running')  return 'running';
    if (live === 'sleeping') return 'waiting';
    if (live === 'stopped')  return 'cancelled';
    if (live === 'errored')  return 'error';
    // No live record (GC'd / not yet rehydrated) and not terminal: keep showing
    // running rather than inventing a terminal status.
    return 'running';
}

// ---------- Live activity (thinking vs tool) ----------
// Resolve the live-activity descriptor for a RUNNING record. rec.activity is
// stamped SW-side (core/097 noteSubActivity, wired in worker/105-subagent-
// broadcast.js) and arrives here via the subagent-snapshot mirror. Returns
// { phase, tool, icon, label } or null — callers MUST keep their existing
// spinner / bot-icon fallback for null so old snapshots, non-running states
// and cleared activity render exactly as before.
// B1: a 'running' record still waiting in the pool queue (no loop yet).
function _subIsQueued(rec) {
    return !!(rec && rec.state === 'running' && typeof SubAgents !== 'undefined'
        && typeof SubAgents.isQueued === 'function' && SubAgents.isQueued(rec.agent_id));
}

// PAUSE-SUBS: a 'running' record stood down by a user Pause (its parent
// chat's Pause stamps rec.paused_by_parent_chat; a direct pause sets the
// sub chat's pausedChats flag). Context is kept; Resume re-queues it.
function _subIsPaused(rec) {
    if (!rec || rec.state !== 'running') return false;
    if (rec.paused_by_parent_chat) return true;
    return !!(rec.chat_id && typeof pausedChats !== 'undefined' && pausedChats && pausedChats[rec.chat_id] === true);
}

// Display word for a registry state (logic and change keys keep rec.state English).
var SUB_STATE_LABELS = { running: N_('running'), sleeping: N_('sleeping'), stopped: N_('stopped'), errored: N_('errored') };
function _subStateLabel(state) {
    var k = String(state || '');
    return Object.prototype.hasOwnProperty.call(SUB_STATE_LABELS, k) ? t(SUB_STATE_LABELS[k]) : k;
}

function _subActivityInfo(rec) {
    if (!rec || rec.state !== 'running') return null;
    if (_subIsPaused(rec)) return null;
    // Queued: no loop has run yet — no activity / stuck verdict to show.
    if (_subIsQueued(rec)) return null;
    // Stuck-worker signal: the SAME pure verdict agent_status reports (core/097
    // _subStuckSignal), recomputed on the mirrored record so the label and the
    // model agree; falls back to the SW-stamped rec.stuck.
    var st = null;
    try { st = (typeof _subStuckSignal === 'function') ? _subStuckSignal(rec, Date.now()) : (rec.stuck || null); }
    catch (_) { st = rec.stuck || null; }
    if (st && st.reason) {
        var sIcon = (typeof UI_ICONS !== 'undefined' && UI_ICONS && (UI_ICONS.alert || UI_ICONS.warning || UI_ICONS.thinking)) || '';
        return { phase: 'stuck', tool: null, reason: st.reason, icon: sIcon, label: t('stuck: {reason}', { reason: st.reason }) };
    }
    if (!rec.activity || !rec.activity.phase) return null;
    var act = rec.activity;
    if (act.phase === 'tool' && act.tool) {
        var icon = (typeof getToolIcon === 'function') ? getToolIcon(act.tool) : '';
        if (!icon) return null;
        // D1: tool_label / TOOL_DISPLAY_NAMES values are English N_() markers; translate for display.
        var label = t(act.tool_label
            || ((typeof TOOL_DISPLAY_NAMES !== 'undefined' && TOOL_DISPLAY_NAMES[act.tool]) || String(act.tool)));
        return { phase: 'tool', tool: act.tool, icon: icon, label: label };
    }
    if (act.phase === 'thinking' && typeof UI_ICONS !== 'undefined' && UI_ICONS.thinking) {
        return { phase: 'thinking', tool: null, icon: UI_ICONS.thinking, label: t('thinking') };
    }
    return null;
}

// Change-key fragment for repaint gating (_subReportKey). '' when there is no
// renderable activity, so legacy keys stay byte-identical to today's.
function _subActivityKey(rec) {
    var act = _subActivityInfo(rec);
    return act ? (act.phase + ':' + (act.tool || act.reason || '')) : '';
}

// In-place patch of a worker card's activity icon + state-line label (strip
// cards AND the self card), keyed on data-activity-key so unchanged phases
// are a no-op and CSS animations never restart. Null rec → untouched.
function _patchWorkerCardActivity(card, rec) {
    if (!card || !rec) return;
    var iconEl = card.querySelector('.worker-card-icon');
    if (!iconEl) return;
    var act = _subActivityInfo(rec);
    var pausedSub = !act && _subIsPaused(rec);
    var queued = !act && !pausedSub && _subIsQueued(rec);
    var key = act ? (act.phase + ':' + act.label) : (pausedSub ? 'paused' : (queued ? 'queued' : ''));
    if (iconEl.getAttribute('data-activity-key') !== key) {
        iconEl.setAttribute('data-activity-key', key);
        iconEl.innerHTML = act ? act.icon : ((typeof UI_ICONS !== 'undefined' && UI_ICONS.bot) ? UI_ICONS.bot : '');
        iconEl.classList.toggle('worker-activity-thinking', !!act && act.phase === 'thinking');
        iconEl.classList.toggle('worker-activity-tool', !!act && act.phase === 'tool');
        var stEl = card.querySelector('[data-worker-state]');
        if (stEl) {
            var txt = act ? act.label : (pausedSub ? t('Paused') : (queued ? t('queued') : _subStateLabel(rec.state)));
            if (stEl.textContent !== txt) stEl.textContent = txt;
            stEl.title = act ? act.label : '';
        }
    }
}

// ---------- Threaded dialogue view (Orchestrator §4) ----------
// Compact chronological parent⇄worker exchange, reconstructed ONLY from
// fields the sub_report card actually persists (097-sub-agent-registry.js):
//   • msg.spawnArgs.instructions — the spawn brief (parent→, first entry)
//   • msg.phases[] — archived wake cycles: {input (parent→ wake
//     instruction), progress[] (worker→ agent_message pushes + lifecycle
//     notices), report {status, summary, at} (worker→ report_to_parent)}
//   • msg.currentInput / msg.progress / msg.report — the live phase
// plus, when the LIVE registry record still exists, its queued inbox
// (parent→ messages a sleeping sub has not consumed yet). Nothing is
// invented: a GC'd record simply contributes no inbox entries and legacy
// rows with none of these fields render no thread at all.

// hh:mm:ss for thread rows (dates would just repeat the chat's day).
function _subThreadTime(at) {
    try {
        var d = new Date(at);
        if (isNaN(d.getTime())) return '';
        return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2);
    } catch (_) { return ''; }
}

// Queue disappearance is not delivery. Text-only transcript evidence can
// confirm a unique payload, but cannot identify which identical resend arrived.
// Keep ambiguous attempts unconfirmed, including legacy and archived entries.
// 'injected' is terminal, so once the transcript scan confirms it we memoize
// per item (B9): _subParentHistoryKey is recomputed on every render tick and
// otherwise re-scans the sub chat's messages for every historical item. Keyed
// on the item OBJECT (WeakMap) rather than mutating the page's read-only
// mirror of chat state; a rehydrated item simply recomputes once. The memo
// hangs off the function itself so source-slicing tests stay self-contained.
function _subParentMessageState(item, msg) {
    if (item.state === 'injected') return 'injected';
    var memo = _subParentMessageState._memo;
    if (!memo && typeof WeakMap === 'function') memo = _subParentMessageState._memo = new WeakMap();
    var memoable = !!(memo && item && typeof item === 'object');
    if (memoable && memo.get(item)) return 'injected';
    var chat = typeof chats !== 'undefined' && chats[msg.subChatId];
    if (!item.deliveryText || item.ambiguousDelivery) return 'pending';
    var phases = (Array.isArray(msg.phases) ? msg.phases : []).concat([msg]);
    var ambiguous = phases.some(function(phase) {
        // Pruned history may hide a competing occurrence; don't guess.
        if (phase.parentMessagesDropped > 0) return true;
        return (Array.isArray(phase.parentMessages) ? phase.parentMessages : []).some(function(other) {
            return other !== item && other.deliveryText === item.deliveryText;
        });
    });
    if (ambiguous) return 'pending';
    function found(c) {
        var rows = c && Array.isArray(c.messages) ? c.messages : [];
        for (var i = item.startIndex || 0; i < rows.length; i++) {
            var row = rows[i];
            if (!row || row.role !== 'user' || !row.injected || typeof row.content !== 'string') continue;
            // Delimiters matter: a later longer message with the same prefix is
            // not evidence that this exact queue segment made it into the chat.
            if (('\n\n' + row.content + '\n\n').indexOf('\n\n' + item.deliveryText + '\n\n') !== -1) return true;
        }
        return false;
    }
    var hit;
    if (chat && !Array.isArray(chat.messages) && chat._messagesEvicted) {
        // C2-ui: an evicted (skeleton) sub chat has no `messages` — that is
        // NOT "no injection". Answer from the stored row via the ui/120
        // skeleton scan memo (pending until it lands; the next render tick
        // recomputes _subParentHistoryKey and repaints). No scan helper in
        // this realm: stay 'pending' and never memoize.
        if (typeof skeletonScanValue !== 'function') return 'pending';
        var dt = String(item.deliveryText), h = 5381;
        for (var k = 0; k < dt.length; k++) h = ((h * 33) ^ dt.charCodeAt(k)) >>> 0;
        hit = skeletonScanValue('subInj:' + (item.startIndex || 0) + ':' + dt.length + ':' + h.toString(36),
            msg.subChatId, chat, found, false, null) === true;
    } else {
        hit = found(chat);
    }
    if (hit) {
        if (memoable) memo.set(item, true);
        return 'injected';
    }
    return 'pending';
}

function _subParentHistoryKey(msg) {
    var phases = (Array.isArray(msg.phases) ? msg.phases : []).concat([msg]);
    return phases.map(function(phase) {
        var history = Array.isArray(phase.parentMessages) ? phase.parentMessages : [];
        return history.length + ':' + (phase.parentMessagesDropped | 0) + ':' + history.map(function(item) {
            return _subParentMessageState(item, msg);
        }).join(',');
    }).join('/');
}

function _subThreadEntries(msg, liveRec) {
    var entries = [];
    function push(role, kind, text, at) {
        if (text == null || String(text) === '') return;
        entries.push({ role: role, kind: kind, text: String(text), at: (typeof at === 'number' ? at : null) });
    }
    function pushProgress(progArr) {
        var arr = Array.isArray(progArr) ? progArr : [];
        for (var j = 0; j < arr.length; j++) {
            var p = arr[j];
            if (p) push('worker', p.lifecycle ? 'notice' : 'update', p.text, p.at);
        }
    }
    function pushParentHistory(phase) {
        var history = Array.isArray(phase.parentMessages) ? phase.parentMessages : [];
        if (phase.parentMessagesDropped) push('parent', 'notice', tn(phase.parentMessagesDropped, '[{count} earlier parent message truncated]', '[{count} earlier parent messages truncated]'), null);
        history.forEach(function(item) {
            push(item.from === 'parent' ? 'parent' : 'worker',
                (item.kind === 'instruction' ? 'wake · ' : 'message · ') + _subParentMessageState(item, msg), item.text, item.at);
        });
    }
    var phases = Array.isArray(msg.phases) ? msg.phases : [];
    // Wake inputs carry no timestamp of their own — a wake fires right after
    // the previous phase's report, so that report's `at` is the closest
    // honest approximation. The very first input is stamped msg.createdAt.
    var prevAt = (typeof msg.createdAt === 'number') ? msg.createdAt : null;
    for (var i = 0; i < phases.length; i++) {
        var ph = phases[i] || {};
        // phases[0].input IS the spawn brief (the wake path archives
        // currentInput || spawnArgs.instructions) — unless earlier phases
        // were trimmed by the 10-phase cap, in which case it's a wake.
        push('parent', (i === 0 && !msg.phasesDropped) ? 'spawn' : 'wake', ph.input, prevAt);
        pushProgress(ph.progress);
        pushParentHistory(ph);
        if (ph.report) {
            push('worker', 'report \u00b7 ' + (ph.report.status || 'done'), ph.report.summary || t('(no summary)'), ph.report.at);
            if (typeof ph.report.at === 'number') prevAt = ph.report.at;
        }
    }
    // Live phase: after a wake msg.currentInput carries the latest
    // instruction; before any wake the spawn brief is the input.
    var sa = msg.spawnArgs;
    var curInput = msg.currentInput || (sa && sa.instructions) || '';
    var curIsSpawn = !phases.length && !msg.phasesDropped && !msg.currentInput;
    push('parent', curIsSpawn ? 'spawn' : 'wake', curInput, prevAt);
    pushProgress(msg.progress);
    pushParentHistory(msg);
    var rep = msg.report;
    if (rep && rep.status && rep.status !== 'running' && rep.status !== 'partial') {
        push('worker', 'report \u00b7 ' + rep.status, rep.summary || t('(no summary)'), rep.at);
    }
    // Queued inbox (live record only): parent→ messages waiting for the next
    // wake/drain. Sub→sub senders keep their agent_id as the role label
    // detail via the kind pill.
    if (liveRec && Array.isArray(liveRec.inbox)) {
        for (var k = 0; k < liveRec.inbox.length; k++) {
            var it = liveRec.inbox[k];
            if (!it) continue;
            push(it.from === 'parent' ? 'parent' : 'worker',
                'queued' + (it.kind && it.kind !== 'message' ? ' \u00b7 ' + it.kind : ''),
                it.content, it.at);
        }
    }
    // Keep parent replies interleaved with progress rather than grouped by role.
    // Legacy entries with unknown timestamps stay anchored where they were
    // pushed: each inherits the last known `at` before it in insertion order,
    // and insertion index breaks ties. (The former comparator returned 0 for
    // any null `at`, which is intransitive — x<y, y~z, z~x — so the result was
    // engine-defined and could scramble even timestamped entries.)
    var lastAt = -Infinity;
    for (var n = 0; n < entries.length; n++) {
        if (entries[n].at !== null) lastAt = entries[n].at;
        entries[n]._sortAt = lastAt;
        entries[n]._sortIdx = n;
    }
    entries.sort(function(a, b) {
        if (a._sortAt !== b._sortAt) return a._sortAt < b._sortAt ? -1 : 1;
        return a._sortIdx - b._sortIdx;
    });
    entries.forEach(function(e) { delete e._sortAt; delete e._sortIdx; });
    return entries;
}

// Truncate a thread entry to one compact line (the full text already lives
// in the card's input/output panels — the thread is an overview, not a
// second copy of every payload).
function _subThreadPreview(text) {
    var s = String(text).replace(/\s+/g, ' ').trim();
    return s.length > 220 ? (s.slice(0, 220) + '\u2026') : s;
}

// Thread-row kind pill: e.kind stays the English logic value (callers and
// tests compare it); each ' \u00b7 '-separated word is translated for display.
var SUB_THREAD_KIND_WORDS = { notice: N_('notice'), update: N_('update'), spawn: N_('spawn'), wake: N_('wake'),
    message: N_('message'), report: N_('report'), queued: N_('queued'), pending: N_('pending'), injected: N_('injected'),
    instruction: N_('instruction'), done: N_('done'), error: N_('error'), cancelled: N_('cancelled') };
function _subThreadKindLabel(kind) {
    return String(kind).split(' \u00b7 ').map(function(w) {
        return Object.prototype.hasOwnProperty.call(SUB_THREAD_KIND_WORDS, w) ? t(SUB_THREAD_KIND_WORDS[w]) : w;
    }).join(' \u00b7 ');
}

function _subThreadHtml(msg, liveRec, cardKey) {
    var entries;
    try { entries = _subThreadEntries(msg, liveRec); } catch (_) { entries = []; }
    if (!entries || entries.length < 2) return ''; // spawn alone ≠ a dialogue
    var rows = '';
    for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        var isParent = (e.role === 'parent');
        var time = e.at ? _subThreadTime(e.at) : '';
        rows += '<div class="sub-thread-row sub-thread-' + (isParent ? 'parent' : 'worker') + '">' +
            '<span class="sub-thread-role">' + escapeHtml(isParent ? t('parent') : t('worker')) + ' \u2192</span>' +
            (e.kind ? '<span class="sub-thread-kind">' + escapeHtml(_subThreadKindLabel(e.kind)) + '</span>' : '') +
            '<span class="sub-thread-text">' + escapeHtml(_subThreadPreview(e.text)) + '</span>' +
            (time ? '<span class="sub-thread-time">' + escapeHtml(time) + '</span>' : '') +
        '</div>';
    }
    // Collapsed by default; the user's toggle survives repaints via the SAME
    // data-sub-report-toggle recorder the outer card uses (capture-phase
    // 'toggle' listener + _subReportOpenPref), keyed 'thread:'+cardKey.
    var prefKey = 'thread:' + cardKey;
    var pref = _subReportOpenPref[prefKey];
    var open = (pref != null) ? pref : false;
    return '<details' + (open ? ' open' : '') + ' class="sub-thread" data-sub-report-toggle="' + escapeHtml(prefKey) + '" data-rendered-open="' + (open ? '1' : '0') + '">' +
        '<summary class="sub-thread-summary">' + escapeHtml(t('dialogue ({count})', { count: entries.length })) + '</summary>' +
        '<div class="sub-thread-body">' + rows + '</div>' +
    '</details>';
}

function renderSubReport(msg, index) {
    var report = msg.report || {};
    var status = _subReportLiveStatus(msg);
    if (!SUB_REPORT_STATUSES[status]) status = 'partial';
    var statusClass = 'sub-report-' + status;
    var isRunning = (status === 'running');
    var isWaiting = (status === 'waiting');
    var isLive = isRunning || isWaiting;
    var statusLabelMap = { running: t('working'), waiting: t('waiting'), partial: t('working'),
        done: t('done'), error: t('error'), need_input: t('needs input'), cancelled: t('cancelled') };
    var statusLabel = statusLabelMap[status] || status;
    var iconChar = (status === 'done') ? '✓'
             : (status === 'error') ? '✕'
             : (status === 'need_input') ? '?'
             : (status === 'cancelled') ? '⊘'
             : (status === 'waiting') ? '\u275a\u275a'
             : '…';
    // Running: live activity glyph (tool icon while a tool executes, pulsing
    // thinking icon while the model streams) when the registry record carries
    // one; the generic spinner otherwise (old snapshots / GC'd records render
    // exactly as before). Everything else keeps its status glyph.
    var _rsAct = null;
    if (isRunning && msg.subAgentId && typeof SubAgents !== 'undefined' && SubAgents.getById) {
        _rsAct = _subActivityInfo(SubAgents.getById(msg.subAgentId));
    }
    var iconHtml = isRunning
        ? (_rsAct
            ? '<span class="sub-report-activity sub-activity-' + _rsAct.phase + '" title="' + escapeHtml(_rsAct.label) + '">' + _rsAct.icon + '</span>'
            : '<span class="sub-report-spinner" aria-hidden="true"></span>')
        : '<span class="sub-report-icon" aria-hidden="true">' + iconChar + '</span>';
    // ── Review-state badge (Orchestrator §3) ──
    // Live-record read only: a GC'd/expired record simply shows no badge
    // (review_state is a workflow hint, not part of the archived report).
    var reviewHtml = '';
    if (msg.subAgentId && typeof SubAgents !== 'undefined' && SubAgents.getById) {
        var _rvRec = SubAgents.getById(msg.subAgentId);
        var _rvBadge = (_rvRec && _rvRec.review_state) ? SUB_REVIEW_BADGES[_rvRec.review_state] : null;
        if (_rvBadge) {
            reviewHtml = '<span class="sub-report-review" title="' + escapeHtml(t('deliverable review state')) + '"'
                + ' style="margin-left:6px;padding:1px 7px;border-radius:9px;font-size:10px;font-weight:600;letter-spacing:.3px;white-space:nowrap;'
                + 'background:' + _rvBadge.bg + ';color:' + _rvBadge.fg + ';">'
                + escapeHtml(t(_rvBadge.label)) + '</span>';
        }
        // Orchestrator §6: model-provenance badge — which provider/tier
        // this worker runs on. Live-record read only (same GC
        // rationale as the review badge — provenance is shown while the
        // record exists; the archived report itself never claimed it).
        var _mdlLine = _subModelLine(_rvRec);
        if (_mdlLine) {
            reviewHtml += '<span class="sub-report-model" title="' + escapeHtml(t('model this worker runs on — provider (tier)')) + '">'
                + escapeHtml(_mdlLine) + '</span>';
        }
        // Orchestrator §5: awaiting-approval badge — a tool call in the sub's
        // chat is parked on a permission modal (rec.awaiting_approval, stamped
        // by onSubApprovalEvent). The card repaints on the same lifecycle
        // notice that announces the park, so the badge appears immediately.
        if (_subAwaitingApproval(_rvRec)) {
            var _apTool = _rvRec.awaiting_approval && _rvRec.awaiting_approval.tool;
            // One whole sentence per case (no translated fragment spliced in).
            var _apTitle = _apTool
                ? t('{tool} is awaiting user approval in the sub’s chat', { tool: String(_apTool) })
                : t('a tool call is awaiting user approval in the sub’s chat');
            reviewHtml += '<span class="sub-report-approval" title="' + escapeHtml(_apTitle) + '"'
                + ' style="margin-left:6px;padding:1px 7px;border-radius:9px;font-size:10px;font-weight:600;letter-spacing:.3px;white-space:nowrap;'
                + 'background:var(--warning-bg, #5c4d10);color:var(--warning-text, #ffe289);">' + escapeHtml(t('awaiting approval')) + '</span>';
        }
    }
    var summary = report.summary || '';
    var name = msg.subAgentName || report.from_name || msg.subAgentId || t('sub-agent');
    // Stable per-card key — drives the open/collapse pref maps and the
    // stable ids/keys for the input/output panels below. Computed up here
    // so inputsHtml/outputHtml can derive stable child keys from it.
    // Fallbacks (rare: legacy rows persisted without subAgentId) prefer
    // fields that survive history mutations — subChatId, then the row's own
    // timestamp — over the array index, which shifts whenever earlier
    // messages are inserted/removed and would silently re-key the prefs.
    var cardKey = 'card:' + (msg.subAgentId || msg.subChatId || ('t' + (msg.createdAt || msg.timestamp || index)));

    // ----- Panel builders -----
    // Same wrapper/classes/buttons as the tool-call args / inline tool result
    // panels in 250-message-render.js (tool-args-wrapper + tool-expand-btn +
    // pre.tool-args + tool-copy-btn / tool-result-section + tool-result-
    // wrapper). Content = ONLY the instructions / summary text (no JSON
    // envelope, no label) — the full spawn args are already visible on the
    // spawn_sub_agent tool call panel itself. Each panel derives a STABLE
    // pref key (cardKey + suffix) so the −/+ and ⤢ toggles survive repaints;
    // the CURRENT phase keeps the legacy ':in'/':out' suffixes so prefs
    // recorded before a wake (or persisted by older builds) still apply,
    // while archived phases get indexed suffixes (':in:0', ':out:0', …).
    function _subInputPanel(text, prefSuffix, domSuffix) {
        var taskText = String(text);
        var argsCopyId = _storeSubRawCopy('sub:' + cardKey + prefSuffix, taskText);
        // _renderSubCollapsibleMarkdown gives long/multi-line strings the
        // same −/+ collapse toggle (with one-line plain-text preview) that
        // tool arg panels have, but renders the expanded body as markdown
        // (spawn/wake instructions are written in markdown by agents).
        // Stable id/key so the toggle survives repaints. The raw markdown
        // stays in _rawCopyStore (argsCopyId above) so Copy is unaffected.
        var mdOk = (typeof formatContent === 'function');
        var taskHtml = mdOk
            ? _renderSubCollapsibleMarkdown(taskText, cardKey + prefSuffix, 'sub-str-' + index + domSuffix)
            : _renderSubCollapsibleText(taskText, cardKey + prefSuffix, 'sub-str-' + index + domSuffix);
        var inExpanded = !!_subPanelPref['exp:' + cardKey + prefSuffix];
        // KEEP the <pre> + tool-args class: toggleToolExpand queries
        // '.tool-args' and the :has(> pre.expanded) rules in 05-tools.css
        // key off them. sub-md (only when markdown rendered) resets the
        // pre's white-space/font so markdown reads naturally (24-sub-agents.css).
        return '<div class="tool-args-wrapper" data-copy-id="' + escapeHtml(argsCopyId) + '" data-sub-expand-key="' + escapeHtml(cardKey + prefSuffix) + '">' +
            '<button class="tool-expand-btn" onclick="toggleSubReportExpand(this, event)" title="' + escapeHtml(inExpanded ? t('Collapse') : t('Expand')) + '">' + (inExpanded ? '⤡' : '⤢') + '</button>' +
            '<pre class="tool-args' + (mdOk ? ' sub-md markdown-body' : '') + (inExpanded ? ' expanded' : '') + '">' + taskHtml + '</pre>' +
            '<button class="tool-copy-btn" onclick="copyCodeBlock(this, event)" title="' + escapeHtml(t('Copy')) + '">' + UI_ICONS.copy + '</button></div>';
    }
    function _subOutputPanel(text, prefSuffix, domSuffix, labelHtml) {
        var summaryText = String(text);
        var resultCopyId = _storeSubRawCopy('sub:' + cardKey + prefSuffix, summaryText);
        // Same −/+ collapse treatment as tool result panels, but the
        // expanded body renders as markdown (report_to_parent summaries are
        // written in markdown). Stable id/key so the toggle survives
        // repaints; raw markdown stays in _rawCopyStore for Copy.
        var mdOk = (typeof formatContent === 'function');
        var summaryHtml = mdOk
            ? _renderSubCollapsibleMarkdown(summaryText, cardKey + prefSuffix, 'sub-str-' + index + domSuffix)
            : _renderSubCollapsibleText(summaryText, cardKey + prefSuffix, 'sub-str-' + index + domSuffix);
        var outExpanded = !!_subPanelPref['exp:' + cardKey + prefSuffix];
        // KEEP the bare <pre>: toggleToolExpand falls back to
        // wrapper.querySelector('pre') and 05-tools.css keys off
        // :has(> pre.expanded). sub-md/markdown-body only when markdown
        // actually rendered (white-space reset would mangle plain text).
        return '<div class="tool-result-section">' + (labelHtml || '') +
            '<div class="tool-result-wrapper" data-copy-id="' + escapeHtml(resultCopyId) + '" data-sub-expand-key="' + escapeHtml(cardKey + prefSuffix) + '">' +
            '<button class="tool-result-expand-btn" onclick="toggleSubReportExpand(this, event)" title="' + escapeHtml(outExpanded ? t('Collapse') : t('Expand')) + '">' + (outExpanded ? '⤡' : '⤢') + '</button>' +
            '<pre class="' + (mdOk ? 'sub-md markdown-body' : '') + (outExpanded ? ' expanded' : '') + '">' + summaryHtml + '</pre>' +
            '<button class="tool-copy-btn" onclick="copyCodeBlock(this, event)" title="' + escapeHtml(t('Copy')) + '">' + UI_ICONS.copy + '</button></div></div>';
    }
    function _subProgressHtml(progArr, dropped) {
        if (!progArr.length && !dropped) return '';
        var items = progArr.map(function(p) {
            var ptext = (p && p.text) ? String(p.text) : '';
            // F1: shared renderer (try/catch + section icons).
            var rendered = ptext ? renderSubMarkdown(ptext) : '<span class="md-paragraph"></span>';
            return '<div class="sub-report-progress-item">' +
                '<span class="sub-report-progress-dot" aria-hidden="true"></span>' +
                '<div class="sub-report-progress-text markdown-body">' + rendered + '</div>' +
            '</div>';
        }).join('');
        // agentMessage (097-sub-agent-registry.js) caps the stream at 50
        // entries and counts trimmed ones in progressDropped — surface the
        // trim as one stub line instead of silently losing history.
        if (dropped) {
            items = '<div class="sub-report-progress-item">' +
                '<span class="sub-report-progress-dot" aria-hidden="true"></span>' +
                '<div class="sub-report-progress-text">' + escapeHtml(tn(dropped | 0, '[{count} earlier update truncated]', '[{count} earlier updates truncated]')) + '</div>' +
            '</div>' + items;
        }
        return '<div class="sub-report-progress">' + items + '</div>';
    }

    // ----- Archived phases (each wake_sub_agent closes one) -----
    // The wake path (097-sub-agent-registry.js) archives the completed
    // {input, report, progress} triple onto msg.phases. Render every phase
    // as its own input panel → progress items → output panel block, with the
    // phase's terminal status as a small inline pill above the output.
    // Legacy cards persisted by older builds have no msg.phases — their old
    // archival lines simply remain in msg.progress and render as before.
    var phases = Array.isArray(msg.phases) ? msg.phases : [];
    var phasesHtml = '';
    if (msg.phasesDropped) {
        // The wake path caps msg.phases at 10 and counts trimmed ones in
        // phasesDropped — surface the trim as one stub line (same visual
        // treatment as the progressDropped stub).
        phasesHtml += '<div class="sub-report-progress"><div class="sub-report-progress-item">' +
            '<span class="sub-report-progress-dot" aria-hidden="true"></span>' +
            '<div class="sub-report-progress-text">' + escapeHtml(tn(msg.phasesDropped | 0, '[{count} earlier phase truncated]', '[{count} earlier phases truncated]')) + '</div>' +
        '</div></div>';
    }
    for (var pi = 0; pi < phases.length; pi++) {
        var ph = phases[pi] || {};
        // REG374-2: key panel prefs (_subPanelPref / _rawCopyStore) by the
        // stable per-phase id stamped at archive time (097-sub-agent-registry
        // wake path), not the array index — the 10-phase cap shift()s the
        // array and index-keyed prefs migrated to the wrong phase. Phases
        // persisted before this fix have no id → fall back to the index.
        var phKey = (ph.id != null) ? ph.id : pi;
        var phReport = ph.report || {};
        var phStatus = String(phReport.status || 'done');
        if (!SUB_REPORT_STATUSES[phStatus]) phStatus = 'partial';
        var phLabel = '<span class="sub-report-status sub-report-phase-status">' + escapeHtml(statusLabelMap[phStatus] || phStatus) + '</span>';
        phasesHtml += '<div class="sub-report-phase">' +
            (ph.input ? _subInputPanel(ph.input, ':in:' + phKey, '-in-' + phKey) : '') +
            _subProgressHtml(Array.isArray(ph.progress) ? ph.progress : [], ph.progressDropped | 0) +
            // The phase's archived update_action_state card (wake path stamps
            // phase.actionState before resetting the live one).
            _subActionStateHtml(ph.actionState) +
            // A summary-less phase (e.g. report_to_parent with empty summary)
            // still shows its terminal-status pill — gating the pill on the
            // summary dropped it entirely and the phase read as unlabeled.
            (phReport.summary ? _subOutputPanel(phReport.summary, ':out:' + phKey, '-out-' + phKey, phLabel)
                              : '<div class="tool-result-section">' + phLabel + '</div>') +
        '</div>';
    }
    // REG376-1: the stable per-phase ids above mint NEW _rawCopyStore /
    // _subPanelPref entries on every wake; entries for phases the 10-phase
    // cap shift()ed out of msg.phases were never overwritten or pruned, so
    // both stores grew (FIX5: gcRawCopyStore now ALSO sweeps DOM-orphaned
    // 'sub:' keys, but this prune stays — it is what cleans _subPanelPref,
    // and it drops stale-phase copy keys even while the card is in the DOM)
    // without bound on long-running woken subs. Prune THIS card's
    // phase-suffixed keys (':in:<id>' / ':out:<id>') whose phase id is no
    // longer in msg.phases. The current phase's suffix-less ':in'/':out'
    // keys never match the trailing-id pattern, and other cards' keys never
    // match this card's prefix (a longer cardKey leaves residue before
    // ':in:'/':out:', failing the anchored pattern) — both stay intact.
    if (phases.length && typeof window !== 'undefined' && window._rawCopyStore) {
        var _liveIds = Object.create(null);
        for (var li = 0; li < phases.length; li++) {
            var lp = phases[li] || {};
            _liveIds[(lp.id != null) ? lp.id : li] = true;
        }
        var _phaseSuffixRe = /^:(?:in|out):(.+)$/;
        var _pruneStalePhaseKeys = function(store, prefix) {
            var ks = Object.keys(store);
            for (var ki = 0; ki < ks.length; ki++) {
                if (ks[ki].indexOf(prefix) !== 0) continue;
                var m = _phaseSuffixRe.exec(ks[ki].slice(prefix.length));
                if (m && !_liveIds[m[1]]) delete store[ks[ki]];
            }
        };
        _pruneStalePhaseKeys(window._rawCopyStore, 'sub:' + cardKey);
        _pruneStalePhaseKeys(_subPanelPref, 'exp:' + cardKey);
        _pruneStalePhaseKeys(_subPanelPref, 'str:' + cardKey);
    }

    // ----- Current phase input -----
    // After a wake, msg.currentInput carries the latest wake instruction;
    // before any wake it is unset and the spawn instructions are the input.
    var sa = msg.spawnArgs;
    var currentInput = msg.currentInput || (sa && sa.instructions) || '';
    var inputsHtml = currentInput ? _subInputPanel(currentInput, ':in', '-in') : '';

    // ----- Progress stream (agent_message -> parent, accumulated in place) -----
    // After a wake this stream is reset per phase — only the CURRENT phase's
    // updates live here (archived phases carry their own in msg.phases).
    var prog = Array.isArray(msg.progress) ? msg.progress : [];
    var progressHtml = _subProgressHtml(prog, msg.progressDropped | 0);

    // ----- Live progress card (sub's update_action_state, mirrored in place) -----
    var actionStateHtml = _subActionStateHtml(msg.actionState);

    // ----- Output — styled like a tool call's result block -----
    // Content = ONLY the report summary text — data/artifacts live on the
    // spawn handle result and in the sub's own chat. (_subOutputPanel reuses
    // the exact tool-result-section markup this section used to inline.)
    var outputHtml = summary ? _subOutputPanel(summary, ':out', '-out', '') : '';
    // Resolve the sub's chat for the "open transcript" link. Prefer the
    // live registry record (most accurate, follows chat_id changes), but
    // fall back to msg.subChatId persisted on the message itself — the
    // registry GCs settled sub-agent records after SUBAGENT_TOMBSTONE_TTL_MS
    // (~1h) and without this fallback every historical sub_report row
    // silently loses its navigation button once the record is purged.
    var openLink = '';
    var targetChatId = null;
    if (msg.subAgentId && typeof SubAgents !== 'undefined' && SubAgents.getById) {
        var rec = SubAgents.getById(msg.subAgentId);
        if (rec && rec.chat_id) targetChatId = rec.chat_id;
    }
    if (!targetChatId && msg.subChatId) targetChatId = msg.subChatId;
    // Verify the chat record actually still exists before offering the link.
    if (targetChatId && typeof chats !== 'undefined' && chats[targetChatId]) {
        // Use data-sub-chat-id + delegated listener (see _wireSubAgentUi)
        // instead of inline onclick. escapeHtml escapes both quote flavors
        // (see 180-search.js) so attribute interpolation is safe. Use
        // <button type="button"> so screen readers don't announce
        // "javascript:void link" and so it can't accidentally submit if
        // nested in a form.
        //
        // Label is "open chat" (not "open transcript") to match the rest of
        // the UI vocabulary — every other navigation in the app talks about
        // chats, not transcripts. The leading icon is an inline chat-bubble
        // SVG (currentColor so it inherits hover state) so the button reads
        // as a real action target rather than a text link. flex-shrink:0 +
        // white-space:nowrap on the button (CSS) keep it on one line even
        // when the preview text would otherwise push it to wrap.
        var chatIconSvg = '<svg class="sub-report-open-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
        openLink = '<button type="button" class="sub-report-open" data-sub-chat-id="' + escapeHtml(targetChatId) + '" title="' + escapeHtml(t('Open this sub-agent’s chat')) + '">' + chatIconSvg + '<span class="sub-report-open-label">' + escapeHtml(t('Open chat')) + '</span></button>';
    }
    var synth = report._synthesized ? '<span class="sub-report-synth" title="' + escapeHtml(t('No explicit report_to_parent — fallback summary from last assistant message')) + '">' + escapeHtml(t('auto')) + '</span>' : '';
    // Phase-5 follow-up: the sub_report panel is now COLLAPSED by default —
    // a long markdown report from a sub used to dominate the scrollback the
    // moment it landed. The <summary> row stays visible (icon + name +
    // status + one-line preview + "open transcript") so the parent agent can
    // see at a glance what came back; clicking the row expands the full
    // markdown body. Native <details> handles the toggle — no extra JS.
    //
    // The report payload renders as a tool-style JSON result block (see
    // outputHtml above). The global delegated click listener calls
    // preventDefault() on any [data-sub-chat-id] / [data-sub-agent-reveal]
    // hit, which cancels the <details> toggle as well — so clicking
    // "open chat" reveals the sub's chat without toggling the panel.
    // One-line preview for the collapsed header. While the sub is live, show
    // the latest progress line (its current activity); once terminal, show the
    // final summary. Strip markdown noise so the preview reads as plain text.
    var previewBase = '';
    if (isLive && prog.length) previewBase = (prog[prog.length - 1] && prog[prog.length - 1].text) || '';
    else previewBase = summary;
    // Live card with no agent_message stream yet: fall back to the sub's
    // update_action_state label so the collapsed header still tracks activity.
    if (isLive && !previewBase && msg.actionState && msg.actionState.label) {
        previewBase = msg.actionState.label;
    }
    var previewSrc = (String(previewBase).split('\n').find(function(l) { return l.trim().length > 0; }) || '')
        .replace(/^#+\s*/, '')
        .replace(/^[-*]\s+/, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .trim();
    var preview = previewSrc.length > 140 ? (previewSrc.slice(0, 140) + '…') : previewSrc;
    var previewHtml = preview ? '<span class="sub-report-preview">' + escapeHtml(preview) + '</span>' : '';
    // Open by default while the sub is live (so the user watches inputs +
    // progress stream) and for terminal reports that need the parent's
    // attention (error / need_input). `done`, `cancelled` collapse to the
    // header (preview line + status badge is enough at a glance).
    // The user's explicit open/collapse choice (recorded by the delegated
    // click listener below) beats the computed default — otherwise every
    // repaint (progress append, live-state change) would snap a collapsed
    // live card back open. (cardKey is computed near the top of this
    // function — the input/output panels derive their stable keys from it.)
    var cardPref = _subReportOpenPref[cardKey];
    var openNow = (cardPref != null) ? cardPref : (isLive || status === 'error' || status === 'need_input');
    var defaultOpen = openNow ? ' open' : '';
    // Orchestrator §4: compact parent⇄worker dialogue thread at the top of
    // the body (collapsed by default). Live record is optional — a GC'd sub
    // still gets a thread from the persisted card fields alone.
    var threadRec = (msg.subAgentId && typeof SubAgents !== 'undefined' && SubAgents.getById)
        ? SubAgents.getById(msg.subAgentId) : null;
    var threadHtml = _subThreadHtml(msg, threadRec, cardKey);
    var bodyHtml = threadHtml + phasesHtml + inputsHtml + progressHtml + actionStateHtml + outputHtml;
    // data-rendered-open stamps the state this render PRODUCED. Chrome fires
    // a (trusted) 'toggle' event even when a <details open> is merely inserted
    // via innerHTML, so the pref recorder below compares against this stamp to
    // tell genuine user toggles apart from render echoes — recording the echo
    // would pin the computed default as a "user" pref on every repaint.
    return '<details' + defaultOpen + ' class="message sub-report ' + statusClass + '" id="msg-' + index + '" data-sub-report-toggle="' + escapeHtml(cardKey) + '" data-rendered-open="' + (openNow ? '1' : '0') + '">' +
        '<summary class="sub-report-header">' +
            '<span class="sub-report-chevron" aria-hidden="true"></span>' +
            iconHtml +
            '<span class="sub-report-name">' + escapeHtml(name) + '</span>' +
            '<span class="sub-report-status">' + escapeHtml(statusLabel) + '</span>' +
            reviewHtml +
            synth +
            previewHtml +
            openLink +
        '</summary>' +
        '<div class="sub-report-body">' +
            bodyHtml +
        '</div>' +
    '</details>';
}

// ---------- report-notice renderer (called from 250-message-render.js) ----------
// _wakeParentOnReport (core/097-sub-agent-registry.js) pushes a model-visible
// USER row into the parent chat when a sub reports (and queues the same text
// mid-run via pendingInjectionsByChatId → flushPendingInjection). Those rows
// used to render as one plain markdown blob — header prose, summary and the
// await_handle boilerplate jammed together. renderSubReportNotices parses the
// exact notice shape the builder emits and renders each notice as a designed
// callout: header row (status icon + name + monospace id + status pill), the
// summary through formatContent (the SAME markdown pipeline assistant
// messages use), and the handle boilerplate as a muted footer. The regex
// matches BOTH the current multi-line layout (':\n' summary '\n— full
// report…') and the legacy single-line one (': summary — full report…') so
// historical transcripts upgrade too. Returns null when the text contains no
// notice — the caller falls back to the normal user-row markdown path.
var SUB_NOTICE_RE = /Sub-agent "([^"\n]{1,200})" \(([A-Za-z0-9_-]{1,80})\) reported \(([a-z_]{1,24})\)(?::\s?([\s\S]*?))?\s*\u2014 full report via await_handle\("([^"\n]{1,120})"\) or agent_status\./g;

// kind: 'final' (report_to_parent — settles the handle) vs 'mid' (lifecycle /
// progress notice while the sub keeps running). The two variants get clearly
// distinct chrome: final = solid status-colored left border + FILLED
// .sub-notice-badge ("Final report · done"), mid = dashed muted left border +
// outline badge ("Progress update"). The raw sub_… id is display-hidden
// (kept on data-sub-agent-id for tooling); the await_handle boilerplate
// footer is display-dropped too — both remain in the model-visible notice
// text, this is render-time only. The "View agent" button carries
// data-worker-modal, handled by the existing delegated click listener
// (_wireSubAgentUi) → openWorkerChatModal(agentId) — the same modal the
// Workers strip / sidebar cards open (input + progress + report).
function _subNoticeCardHtml(name, agentId, status, summary, kind, opts) {
    // Class stays whitelist-sanitized (same defense as renderSubReport);
    // the LABEL may show the raw — escaped — status so an unknown value is
    // still readable. The regex restricts status to [a-z_]{1,24} anyway.
    var st = SUB_REPORT_STATUSES[status] ? status : 'partial';
    // Display-only labels (translated here); st/status stay English in logic.
    var labelMap = { done: t('done'), error: t('error'), need_input: t('needs input'),
        cancelled: t('cancelled'), running: t('working'), waiting: t('waiting'), partial: t('partial') };
    var label = SUB_REPORT_STATUSES[status] ? labelMap[status] : status;
    var iconChar = (st === 'done') ? '✓'
             : (st === 'error') ? '✕'
             : (st === 'need_input') ? '?'
             : (st === 'cancelled') ? '⊘'
             : '…';
    var body = '';
    summary = _subRenderNewlines(summary);
    if (summary) {
        var rendered = renderSubMarkdown(summary);
        // Long ERROR payloads collapse behind a one-line preview — the
        // construction layer already shortens crash headlines, so this is
        // the defense-in-depth arm for anything that slips through (any
        // provider, not just 429). Short errors render fully; non-error
        // summaries (real reports) are never collapsed. F3: the full body is
        // markdown inside the <details> (scroll-capped by CSS); only a raw
        // JSON / stack payload (_subIsRawErrorPayload) stays escaped.
        if (st === 'error' && summary.length > 280) {
            var preview = summary.slice(0, 150).replace(/\s+\S*$/, '');
            var rawErr = _subIsRawErrorPayload(summary);
            body = '<div class="sub-notice-body markdown-body">'
                + '<details class="sub-notice-collapse">'
                + '<summary><span class="sub-notice-err-preview">' + escapeHtml(preview) + '\u2026</span>'
                + '<span class="sub-notice-collapse-more">' + escapeHtml(t('show full error')) + '</span></summary>'
                + (rawErr ? '<div class="sub-notice-collapse-full">' + escapeHtml(summary) + '</div>'
                          : '<div class="sub-notice-collapse-full markdown-body" style="white-space:normal">' + rendered + '</div>')
                + '</details></div>';
        } else if (kind === 'final' && _subNoticeIsExpandable(summary, opts && opts.headline)) {
            // REPORT-CHEVRON: a multi-line / longer-than-headline report
            // collapses behind its one-line headline + a chevron toggle
            // (instead of the old clamped/truncated text). Full markdown is
            // always in the DOM; [hidden] + .is-open drive the state.
            body = _subNoticeExpandHtml(agentId, (opts && opts.headline) || _subNoticeHeadline(summary), summary,
                '<div class="sub-notice-body markdown-body">' + rendered + '</div>');
        } else {
            body = '<div class="sub-notice-body markdown-body">' + rendered + '</div>';
        }
    }
    // Muted footer hint (e.g. 'Resurrectable via wake_sub_agent') — kept out
    // of the headline so the error card stays compact.
    var foot = (opts && opts.hint)
        ? '<div class="sub-notice-hint">' + escapeHtml(opts.hint) + '</div>'
        : '';
    var isMid = (kind === 'mid');
    // A mid-flight ERROR is not a 'progress update' — badge it honestly.
    var midLabel = (st === 'error') ? t('Errored') : t('Progress update');
    var badge = isMid
        ? '<span class="sub-notice-badge">' + escapeHtml(midLabel) + '</span>'
        : '<span class="sub-notice-badge">' + escapeHtml(t('Final report · {status}', { status: label })) + '</span>';
    var viewBtn = agentId
        ? '<button type="button" class="sub-report-open sub-notice-view" data-worker-modal="' + escapeHtml(agentId) + '" title="' + escapeHtml(t('View this sub-agent’s instructions, progress and report')) + '">' + SUB_NOTICE_VIEW_ICON + '<span class="sub-report-open-label">' + escapeHtml(t('View agent')) + '</span></button>'
        : '';
    // opts.rowIndex: rendered as a top-level transcript row (the passive
    // report sub_msg row) — same `message` class + msg-N id as
    // renderSubAgentMessage's own wrapper.
    var _rowIdx = (opts && typeof opts.rowIndex === 'number') ? opts.rowIndex : null;
    return '<div class="' + (_rowIdx != null ? 'message ' : '') + 'sub-notice sub-report-' + st + ' sub-notice-' + (isMid ? 'mid' : 'final') + '"' + (_rowIdx != null ? ' id="msg-' + _rowIdx + '"' : '') + ' data-sub-agent-id="' + escapeHtml(agentId || '') + '">' +
        '<div class="sub-notice-header">' +
            '<span class="sub-report-icon" aria-hidden="true">' + iconChar + '</span>' +
            '<span class="sub-report-name" title="' + escapeHtml(name) + '">' + escapeHtml(name) + '</span>' +
            badge + viewBtn +
        '</div>' + body + foot + '</div>';
}

// REPORT-CHEVRON helpers. Headline = first non-empty line, block markers
// and inline emphasis stripped (plain text, CSS-ellipsized to one line).
function _subNoticeHeadline(summary) {
    var lines = String(summary || '').split('\n');
    for (var i = 0; i < lines.length; i++) {
        var l = lines[i].replace(/^\s*(?:#{1,6}\s+|[-*>]\s+|\d+\.\s+)/, '').replace(/[*_`]+/g, '').trim();
        if (l) return l;
    }
    return '';
}
// Expandable when the full text says more than its headline.
function _subNoticeIsExpandable(summary, headline) {
    var s = String(summary || '').trim();
    var h = String(headline || _subNoticeHeadline(s)).trim();
    return !!(s && h && s !== h);
}
function _subNoticeHashKey(s) {
    var h = 5381; s = String(s || '');
    for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
}
// Collapsible wrapper: headline row (whole row clickable) + chevron button
// (aria-expanded / aria-controls) + the full body in a [hidden] panel. The
// open state is remembered per report in _subPanelPref so transcript
// repaints keep it. Clicks route through _handleSubAgentUiClick.
function _subNoticeExpandHtml(agentId, headline, summary, fullHtml) {
    var key = 'notice:' + String(agentId || '') + ':' + _subNoticeHashKey(summary);
    var open = !!(typeof _subPanelPref !== 'undefined' && _subPanelPref && _subPanelPref[key]);
    var panelId = 'sub-notice-full-' + key.replace(/[^A-Za-z0-9_-]/g, '_');
    var label = open ? t('Collapse report') : t('Show full report');
    var chev = (typeof UI_ICONS !== 'undefined' && UI_ICONS && UI_ICONS.chevronDown) ? UI_ICONS.chevronDown : '\u25BE';
    return '<div class="sub-notice-expand' + (open ? ' is-open' : '') + '" data-sub-notice-key="' + escapeHtml(key) + '">' +
        '<div class="sub-notice-headline-row" data-sub-notice-toggle="1">' +
            '<span class="sub-notice-headline">' + escapeHtml(headline) + '</span>' +
            '<button type="button" class="sub-notice-chevron" data-sub-notice-toggle="1" aria-expanded="' + (open ? 'true' : 'false') + '" aria-controls="' + escapeHtml(panelId) + '" title="' + escapeHtml(label) + '" aria-label="' + escapeHtml(label) + '">' +
                '<span class="sub-notice-chevron-icon" aria-hidden="true">' + chev + '</span></button>' +
        '</div>' +
        '<div class="sub-notice-full" id="' + escapeHtml(panelId) + '"' + (open ? '' : ' hidden') + '>' + fullHtml + '</div>' +
    '</div>';
}
// Toggle one expander (called from the delegated click handler).
function _toggleSubNoticeExpand(el) {
    var box = el && el.closest ? el.closest('.sub-notice-expand') : null;
    if (!box) return false;
    var open = !box.classList.contains('is-open');
    box.classList.toggle('is-open', open);
    var panel = box.querySelector('.sub-notice-full');
    if (panel) panel.hidden = !open;
    var btn = box.querySelector('.sub-notice-chevron');
    if (btn) {
        var label = open ? t('Collapse report') : t('Show full report');
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        btn.setAttribute('aria-label', label);
        btn.setAttribute('title', label);
    }
    var key = box.getAttribute('data-sub-notice-key');
    if (key && typeof _subPanelPref !== 'undefined' && _subPanelPref) {
        if (open) _subPanelPref[key] = true; else delete _subPanelPref[key];
    }
    return true;
}

// Eye icon for the notice card's "View agent" button.
var SUB_NOTICE_VIEW_ICON = '<svg class="sub-report-open-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>';

// Inbound (parent → sub) card, rendered inside the SUB's own transcript for
// the injected "[N message(s) from parent / inbox]" rows built by
// _formatInboxDrain (core/097-sub-agent-registry.js). Same .sub-notice
// family, direction-differentiated: arrow icon + accent left border +
// "From parent" header.
function _parentMsgCardHtml(count, bodyText, fmt) {
    var body = bodyText ? '<div class="sub-notice-body markdown-body">' + fmt(bodyText) + '</div>' : '';
    return '<div class="sub-notice sub-notice-inbound">' +
        '<div class="sub-notice-header">' +
            '<span class="sub-report-icon" aria-hidden="true">\u2192</span>' +
            '<span class="sub-report-name">' + escapeHtml(t('From parent')) + '</span>' +
            '<span class="sub-notice-badge">' + escapeHtml(count > 1 ? tn(count, '{count} message', '{count} messages') : t('Message')) + '</span>' +
        '</div>' + body + '</div>';
}

// Standalone mid-flight sub→parent message callout — renders the UI-only
// role:'sub_msg' rows pushed by agentMessage(to:'parent') (core/097). Same
// .sub-notice family as the other callouts, direction-differentiated from
// _parentMsgCardHtml (→ From parent) with a ← icon + the sub's name. The
// full history stays in the sub_report card's progress stream — this row is
// the at-a-glance transcript surface. Called from 250-message-render.js.
function renderSubAgentMessage(msg, index) {
    var name = msg.subAgentName || msg.subAgentId || t('sub-agent');
    // PASSIVE-NOTICE: kind:'passive_report' rows come from
    // _postPassiveReportNotice (core/097) — a wake_parent:false sub reported
    // and the parent was NOT woken. Render the same final-report card as the
    // model-visible notices (_subNoticeCardHtml: status icon + name + badge +
    // View agent), headline only, with a muted "not woken" hint.
    if (msg.kind === 'passive_report') {
        // REPORT-CHEVRON: rows carry the full report in fullText (core/097);
        // the headline (`text`) shows collapsed, the chevron reveals the
        // rest. Legacy rows (no fullText) render the headline as before.
        var _pFull = String(msg.fullText || '').trim();
        var _pHead = String(msg.text || '');
        return _subNoticeCardHtml(name, msg.subAgentId, String(msg.status || 'done'), _pFull || _pHead, 'final',
            { hint: t('Parent not woken (wake_parent:false) \u2014 open the agent for the full report'), rowIndex: index,
              headline: _pFull ? _pHead.replace(/\u2026$/, '') : '' });
    }
    var text = String(msg.text || '');
    var body = '';
    if (text) {
        // F1: shared renderer (try/catch + section icons).
        body = '<div class="sub-notice-body markdown-body">' + renderSubMarkdown(text) + '</div>';
    }
    // Same delegated-click "View agent" affordance as _subNoticeCardHtml —
    // data-worker-modal is handled by _wireSubAgentUi → openWorkerChatModal.
    var viewBtn = msg.subAgentId
        ? '<button type="button" class="sub-report-open sub-notice-view" data-worker-modal="' + escapeHtml(msg.subAgentId) + '" title="' + escapeHtml(t('View this sub-agent\u2019s instructions, progress and report')) + '">' + SUB_NOTICE_VIEW_ICON + '<span class="sub-report-open-label">' + escapeHtml(t('View agent')) + '</span></button>'
        : '';
    return '<div class="message sub-notice sub-notice-mid sub-notice-outbound" id="msg-' + index + '" data-sub-agent-id="' + escapeHtml(msg.subAgentId || '') + '">' +
        '<div class="sub-notice-header">' +
            '<span class="sub-report-icon" aria-hidden="true">\u2190</span>' +
            '<span class="sub-report-name">' + escapeHtml(name) + '</span>' +
            '<span class="sub-notice-badge">' + escapeHtml(t('Message to parent')) + '</span>' +
            viewBtn +
        '</div>' + body + '</div>';
}

// Mid-flight lifecycle notices from _notifySubLifecycle (core/097):
// '[sub-agent lifecycle] NAME (ID): HEADLINE' — single line.
// The headline capture is deliberately generous (4000): with the old 600
// cap an over-long headline (raw provider JSON in a crash message) matched
// only its first 600 chars and the TAIL leaked out of the card as plain
// page text below it. Construction now shortens headlines, and
// _subNoticeCardHtml collapses anything long — the wide cap keeps the
// whole line INSIDE the card either way.
var SUB_LIFECYCLE_RE = /\[sub-agent lifecycle\] ([^\n(]{1,200}?) \(([A-Za-z0-9_-]{1,80})\): ([^\n]{1,4000})/g;
// Parent→sub inbox-drain header from _formatInboxDrain (core/097):
// '[N message(s) from parent / inbox]' followed by '- (label) content' lines.
var PARENT_INBOX_RE = /\[(\d{1,3}) message\(s\) from parent \/ inbox\]\n?/g;

// Match the producer's exact normalization (agentMessage in core/097).
// Only the redundant lifecycle segment disappears; the standalone sub_msg
// retains full markdown and the original user row still reaches the model.
// `messages` contains the visible prefix. Its optional deliveryRows window is
// searched only with a shared delivery ID; legacy text matching stays prefix-only.
function _hasStandaloneSubMessage(messages, agentId, headline, used, deliveryId) {
    if (!Array.isArray(messages) || headline.indexOf('sent a message: ') !== 0) return false;
    var normalized = headline.slice('sent a message: '.length);
    var candidates = deliveryId ? (messages.deliveryRows || messages) : messages;
    return candidates.some(function(row) {
        if (!row || row.role !== 'sub_msg' || row.kind === 'passive_report' || row.subAgentId !== agentId || used.indexOf(row) !== -1) return false;
        if (deliveryId && row.deliveryId !== deliveryId) return false;
        if (String(row.text || '').replace(/\s*\n+\s*/g, ' ').slice(0, 3800) !== normalized) return false;
        used.push(row);
        return true;
    });
}

function renderSubReportNotices(text, messages, usedSubMessages, subNotices) {
    usedSubMessages = usedSubMessages || [];
    if (typeof text !== 'string') return null;
    // SUB-NOTICE-META (B part 2b): a row carrying structured metadata
    // renders its cards from it (_renderSubNoticesFromMeta). null = a meta
    // could not be located (drifted text) → the WHOLE row takes the legacy
    // regex path below, exactly as a row without metadata.
    if (Array.isArray(subNotices) && subNotices.length) {
        var metaHtml = _renderSubNoticesFromMeta(text, subNotices, messages, usedSubMessages);
        if (metaHtml != null) return metaHtml;
    }
    // Cheap pre-checks before the heavy regexes — almost every user row skips.
    var hasFinal = text.indexOf('Sub-agent "') !== -1 && text.indexOf('await_handle(') !== -1;
    var hasLife = text.indexOf('[sub-agent lifecycle]') !== -1;
    var hasInbox = text.indexOf('message(s) from parent / inbox]') !== -1;
    if (!hasFinal && !hasLife && !hasInbox) return null;
    var mdOk = (typeof formatContent === 'function');
    var fmt = function(seg) {
        try { return mdOk ? formatContent(seg) : escapeHtml(seg).replace(/\n/g, '<br>'); }
        catch (_) { return escapeHtml(seg).replace(/\n/g, '<br>'); }
    };
    var matches = [], m;
    if (hasFinal) {
        SUB_NOTICE_RE.lastIndex = 0;
        while ((m = SUB_NOTICE_RE.exec(text)) !== null) {
            matches.push({ start: m.index, end: m.index + m[0].length,
                html: _subNoticeCardHtml(m[1], m[2], m[3], String(m[4] || '').trim(), 'final') });
        }
    }
    if (hasLife) {
        SUB_LIFECYCLE_RE.lastIndex = 0;
        while ((m = SUB_LIFECYCLE_RE.exec(text)) !== null) {
            // Derive a status tint from the headline wording (best-effort —
            // unknown headlines fall back to the neutral 'running' accent).
            var hl = m[3];
            if (_hasStandaloneSubMessage(messages, m[2], hl, usedSubMessages)) {
                matches.push({ start: m.index, end: m.index + m[0].length, html: '' });
                continue;
            }
            var lst = /^errored|DENIED/.test(hl) ? 'error'
                : /STUCK|APPROVAL/.test(hl) ? 'need_input'
                : 'running';
            // Error notices get the compact-card treatment: the standing
            // 'resurrectable via wake_sub_agent' tail becomes a muted footer
            // hint and the redundant 'errored — ' prefix is dropped (the
            // badge + tint already say it) — what remains is the short
            // headline built by _shortSubErrorHeadline (core/097).
            var lopts = null;
            if (lst === 'error') {
                var hm = hl.match(/\s*(?:[\u2014\u2013-]\s*|\()resurrectable via wake_sub_agent[^)\n]*\)?\s*$/i);
                if (hm) {
                    lopts = { hint: t('Resurrectable via wake_sub_agent') };
                    hl = hl.slice(0, hm.index).trim();
                }
                hl = hl.replace(/^errored\s*[\u2014\u2013-]\s*/i, '');
            }
            matches.push({ start: m.index, end: m.index + m[0].length,
                html: _subNoticeCardHtml(m[1], m[2], lst, hl, 'mid', lopts) });
        }
    }
    if (hasInbox) {
        PARENT_INBOX_RE.lastIndex = 0;
        var heads = [];
        while ((m = PARENT_INBOX_RE.exec(text)) !== null) {
            heads.push({ index: m.index, len: m[0].length, count: parseInt(m[1], 10) || 1 });
        }
        // An inbox body has no terminator of its own — it runs to the next
        // recognized notice (another drain header, a report/lifecycle notice
        // coalesced after it) or the end of the text.
        var bounds = [];
        for (var bi = 0; bi < matches.length; bi++) bounds.push(matches[bi].start);
        for (var hj = 0; hj < heads.length; hj++) bounds.push(heads[hj].index);
        bounds.sort(function(a, b) { return a - b; });
        for (var hi = 0; hi < heads.length; hi++) {
            var bodyStart = heads[hi].index + heads[hi].len;
            var end = text.length;
            for (var bk = 0; bk < bounds.length; bk++) {
                if (bounds[bk] >= bodyStart) { end = bounds[bk]; break; }
            }
            matches.push({ start: heads[hi].index, end: end,
                html: _parentMsgCardHtml(heads[hi].count, text.slice(bodyStart, end).trim(), fmt) });
        }
    }
    if (!matches.length) return null;
    matches.sort(function(a, b) { return a.start - b.start; });
    // Injection coalescing joins several queued texts with '\n\n' — keep
    // any non-notice segment (other notices, context nudges) on the
    // normal markdown path between the cards.
    var out = '', last = 0;
    for (var mi = 0; mi < matches.length; mi++) {
        var mt = matches[mi];
        if (mt.start < last) continue; // overlap guard — keep the earlier card
        var before = text.slice(last, mt.start).trim();
        if (before) out += '<div class="user-text user-text-md">' + fmt(before) + '</div>';
        out += mt.html;
        last = mt.end;
    }
    var after = text.slice(last).trim();
    if (after) out += '<div class="user-text user-text-md">' + fmt(after) + '</div>';
    return out;
}

// SUB-NOTICE-META (B part 2b): cards from the row's subNotices
// ({kind, agentId, name, status, summary, text} — core/097 _subNoticeMeta).
// Each meta's EXACT text is located with indexOf (first occurrence not
// already claimed, so repeated identical notices pair one-to-one). Text
// outside the matched spans (user text, legacy notices) goes through the
// legacy regex path. Any miss / malformed meta returns null so the caller
// renders the whole row the legacy way — content is never dropped.
function _renderSubNoticesFromMeta(text, metas, messages, used) {
    var spans = [];
    for (var i = 0; i < metas.length; i++) {
        var meta = metas[i];
        var t = (meta && typeof meta.text === 'string') ? meta.text : '';
        if (!t) return null;
        var from = 0, pos;
        while ((pos = text.indexOf(t, from)) !== -1) {
            var clash = false;
            for (var s = 0; s < spans.length; s++) {
                if (pos < spans[s].end && pos + t.length > spans[s].start) { clash = true; break; }
            }
            if (!clash) break;
            from = pos + 1;
        }
        if (pos === -1) return null;
        spans.push({ start: pos, end: pos + t.length, meta: meta });
    }
    spans.sort(function(a, b) { return a.start - b.start; });
    var out = '', last = 0;
    for (var k = 0; k < spans.length; k++) {
        out += _subNoticeLeftoverHtml(text.slice(last, spans[k].start), messages, used);
        out += _subNoticeMetaCardHtml(spans[k].meta, messages, used);
        last = spans[k].end;
    }
    return out + _subNoticeLeftoverHtml(text.slice(last), messages, used);
}

// Same markdown fallback chain as renderSubReportNotices' inline fmt.
function _subNoticeFmt(seg) {
    try { return (typeof formatContent === 'function') ? formatContent(seg) : escapeHtml(seg).replace(/\n/g, '<br>'); }
    catch (_) { return escapeHtml(seg).replace(/\n/g, '<br>'); }
}

// Text outside the meta spans: legacy notice cards when it still holds
// notice-shaped text, else the normal user-text markdown bubble segment.
function _subNoticeLeftoverHtml(seg, messages, used) {
    var s = String(seg || '').trim();
    if (!s) return '';
    var html = renderSubReportNotices(s, messages, used);
    return (html != null) ? html : '<div class="user-text user-text-md">' + _subNoticeFmt(s) + '</div>';
}

function _subNoticeMetaCardHtml(meta, messages, used) {
    var agentId = meta.agentId ? String(meta.agentId) : '';
    var name = String(meta.name || agentId || t('sub-agent'));
    var summary = String(meta.summary == null ? '' : meta.summary);
    if (meta.kind === 'final' || meta.kind === 'mid') {
        var rst = String(meta.status || 'done');
        // B part 2c: a need_input REPORT is produced as kind:'mid' (core/097
        // _wakeParentOnReport; rows persisted by #968 carry it too). Render
        // it exactly like the legacy final need_input card — filled amber
        // "Final report · needs input" badge, not a muted progress update.
        var cardKind = (meta.kind === 'mid' && rst === 'need_input') ? 'final' : meta.kind;
        return _subNoticeCardHtml(name, agentId, rst, summary.trim(), cardKind);
    }
    if (meta.kind === 'lifecycle') {
        if (_hasStandaloneSubMessage(messages, agentId, summary, used)) return '';
        // Same headline-derived tint + compact error treatment as the
        // legacy lifecycle arm of renderSubReportNotices.
        var hl = summary;
        var lst = /^errored|DENIED/.test(hl) ? 'error' : /STUCK|APPROVAL/.test(hl) ? 'need_input' : 'running';
        var lopts = null;
        if (lst === 'error') {
            var hm = hl.match(/\s*(?:[\u2014\u2013-]\s*|\()resurrectable via wake_sub_agent[^)\n]*\)?\s*$/i);
            if (hm) {
                lopts = { hint: t('Resurrectable via wake_sub_agent') };
                hl = hl.slice(0, hm.index).trim();
            }
            hl = hl.replace(/^errored\s*[\u2014\u2013-]\s*/i, '');
        }
        return _subNoticeCardHtml(name, agentId, lst, hl, 'mid', lopts);
    }
    if (meta.kind === 'message') {
        // Parent→sub inbox drain (_inboxDrainMeta, core/097): the inbound
        // "From parent" card, exactly as the legacy path renders the span.
        if (/^\[\d{1,3} message\(s\) from parent \/ inbox\]/.test(meta.text)) return _subNoticeLeftoverHtml(meta.text, messages, used);
        // Sub→parent agent_message: hidden when its standalone sub_msg
        // callout is already in the transcript (same one-to-one pairing as
        // the legacy 'sent a message: ' lifecycle segment), else the FULL
        // multi-line markdown (the model notice text is flattened).
        var norm = summary.replace(/\s*\n+\s*/g, ' ').slice(0, 3800);
        if (_hasStandaloneSubMessage(messages, agentId, 'sent a message: ' + norm, used, meta.deliveryId)) return '';
        // Legacy hydration reversal: only an adjacent, structured message pair.
        // Never consume an arbitrary future same-text row or an ambiguous repeat
        // whose matching standalone already appears in the prefix.
        if (!meta.deliveryId && messages && messages.nextRow && !messages.nextRow.deliveryId &&
            String(messages.nextRow.text || '') === summary &&
            !_hasStandaloneSubMessage(messages, agentId, 'sent a message: ' + norm, [])) {
            if (_hasStandaloneSubMessage([messages.nextRow], agentId, 'sent a message: ' + norm, used)) return '';
        }
        return _subMessageNoticeCardHtml(name, agentId, summary);
    }
    // Unknown kind: the legacy path renders this span.
    return _subNoticeLeftoverHtml(meta.text, messages, used);
}

// "Message to parent" card for a kind:'message' notice inside an injected
// row — renderSubAgentMessage's markup minus the top-level row class/id.
function _subMessageNoticeCardHtml(name, agentId, text) {
    var body = text ? '<div class="sub-notice-body markdown-body">' + renderSubMarkdown(text) + '</div>' : '';
    var viewBtn = agentId
        ? '<button type="button" class="sub-report-open sub-notice-view" data-worker-modal="' + escapeHtml(agentId) + '" title="' + escapeHtml(t('View this sub-agent\u2019s instructions, progress and report')) + '">' + SUB_NOTICE_VIEW_ICON + '<span class="sub-report-open-label">' + escapeHtml(t('View agent')) + '</span></button>'
        : '';
    return '<div class="sub-notice sub-notice-mid sub-notice-outbound" data-sub-agent-id="' + escapeHtml(agentId) + '">' +
        '<div class="sub-notice-header">' +
            '<span class="sub-report-icon" aria-hidden="true">\u2190</span>' +
            '<span class="sub-report-name">' + escapeHtml(name) + '</span>' +
            '<span class="sub-notice-badge">' + escapeHtml(t('Message to parent')) + '</span>' +
            viewBtn +
        '</div>' + body + '</div>';
}

// Used by the "open transcript →" link on a sub_report callout and by the
// Workers strip chips. Reveals the sub's background chat in the sidebar
// (background chats are normally hidden) and switches into it.
// Resolves a chat id from either an agent id (preferred, follows live
// registry record) or a direct chat id (used when the registry has GC'd
// the settled sub-agent record).
function revealSubAgentChat(idOrChatId) {
    if (!idOrChatId) return;
    var chatId = null;
    if (typeof SubAgents !== 'undefined' && SubAgents.getById) {
        var rec = SubAgents.getById(idOrChatId);
        if (rec && rec.chat_id) chatId = rec.chat_id;
    }
    // Direct chat-id fallback (registry-purged case, or caller passed a
    // chat id directly via data-sub-chat-id).
    if (!chatId) chatId = idOrChatId;
    var chat = (typeof chats !== 'undefined') ? chats[chatId] : null;
    // ROOT CAUSE (intermittent "Open chat" no-op): sub chats are created in the
    // SW; the page mirror only learns of one via an agent-event delta (whose
    // first sight triggers an async 'pull-chat') or the IDB boot load. The
    // registry snapshot (and so the worker card) arrives independently, so a
    // pool-queued sub, a just-spawned sub, or one whose pull is still in flight
    // has a card but NO chats[chatId] here — the old `if (!chat) return;`
    // silently swallowed the click. Pull the row from the SW and retry once it
    // lands; tell the user if it never does (deleted / tombstoned).
    if (!chat || chat._deleted) {
        // Double-click guard: one poll per chat id at a time.
        if (_subRevealPending[chatId]) return;
        _subRevealPending[chatId] = true;
        // Remember where the user was at click time — if they navigate
        // elsewhere while we wait, the delayed reveal must not yank them.
        var originChatId = (typeof currentChatId !== 'undefined') ? currentChatId : null;
        _revealSubChatWhenMirrored(chatId, 0, originChatId);
        return;
    }
    _selectRevealedSubChat(chatId, chat);
}

var SUB_REVEAL_PULL_TIMEOUT_MS = 4000;
var SUB_REVEAL_PULL_POLL_MS = 150;
var _subRevealPending = Object.create(null);
function _revealSubChatWhenMirrored(chatId, waitedMs, originChatId) {
    var nowChatId = (typeof currentChatId !== 'undefined') ? currentChatId : null;
    if (nowChatId !== originChatId) { delete _subRevealPending[chatId]; return; }
    var chat = (typeof chats !== 'undefined') ? chats[chatId] : null;
    if (chat && !chat._deleted) { delete _subRevealPending[chatId]; _selectRevealedSubChat(chatId, chat); return; }
    if (waitedMs === 0 && typeof _requestChatPull === 'function') {
        try { _requestChatPull(chatId); } catch (_) { /* fall through to timeout */ }
    }
    if (waitedMs >= SUB_REVEAL_PULL_TIMEOUT_MS || typeof _requestChatPull !== 'function') {
        delete _subRevealPending[chatId];
        if (typeof showSnackbar === 'function') {
            try { showSnackbar(t("This sub-agent's chat isn't available right now."), 'warning', 4000); } catch (_) {}
        }
        return;
    }
    setTimeout(function() { _revealSubChatWhenMirrored(chatId, waitedMs + SUB_REVEAL_PULL_POLL_MS, originChatId); }, SUB_REVEAL_PULL_POLL_MS);
}

function _selectRevealedSubChat(chatId, chat) {
    if (chat.isBackground && !chat._revealed) {
        chat._revealed = true;
        if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
    }
    if (typeof selectChat === 'function') selectChat(chatId);
}

// ---------- Sidebar breadcrumb (called from chat list renderer) ----------
// Returns an HTML fragment to inject into a chat list row when the chat is
// a sub-agent. The chat list renderer hooks this in by name; if the hook
// is missing (older list renderer), nothing breaks.
function renderSubAgentBreadcrumb(chat) {
    if (!chat || !chat.isSubAgent) return '';
    if (typeof chats === 'undefined') return '';
    // Phase 5: walk the parentChatId chain upward to assemble the full
    // ancestor path (root → … → immediate parent). The current chat
    // itself is the tail and isn't repeated in the breadcrumb. A hard
    // depth cap guards against accidental cycles in chat data.
    var chain = []; // ordered root-first
    var cur = chat;
    var guard = 0;
    // Cycle protection: a corrupted chat record could form a parentChatId
    // cycle (e.g. file-format drift, manual IDB edit, restore-from-backup
    // mismatch). Without `seen` the loop would walk the cycle 32 times
    // and render 32 duplicate breadcrumb entries before the depth cap
    // bailed it out. `_ancestorChain` in the registry uses the same
    // belt-and-braces pattern (cap + seen set).
    var seen = Object.create(null);
    while (cur && cur.parentChatId && guard < 32) {
        if (seen[cur.parentChatId]) break;
        seen[cur.parentChatId] = true;
        var parent = chats[cur.parentChatId];
        if (!parent) {
            // Unknown / GC'd ancestor — keep a placeholder so depth still
            // reflects the real chain length.
            chain.unshift({ id: cur.parentChatId, title: t('parent'), missing: true });
            break;
        }
        chain.unshift({ id: cur.parentChatId, title: parent.title ? (parent.title === 'New Chat' ? t('New Chat') : parent.title) : t('parent') });
        cur = parent;
        guard++;
    }
    if (!chain.length) return '';
    var depth = chain.length;
    // Collapse the middle when depth > 3 so the row stays narrow:
    //   root › … › immediate-parent
    var rendered = (depth > 3)
        ? [chain[0], { ellipsis: true }, chain[chain.length - 1]]
        : chain.slice();
    var parts = rendered.map(function(node) {
        if (node.ellipsis) return '<span class="breadcrumb-ellipsis">\u2026</span>';
        return '<a class="breadcrumb-link" data-sub-agent-reveal="' + escapeHtml(node.id) + '" title="' + escapeHtml(node.title) + '">' + escapeHtml(node.title) + '</a>';
    });
    var tip = chain.map(function(n) { return n.title; }).join(' \u203a ');
    // `--depth` drives the CSS indent (attr() inside calc() is not portable
    // cross-browser, so we stamp the value as a custom property too).
    return '<div class="sub-agent-breadcrumb" data-depth="' + depth + '" style="--depth:' + depth + '" title="' + escapeHtml(t('Sub-agent of: {chain}', { chain: tip })) + '">\u21b3 ' + parts.join(' \u203a ') + '</div>';
}

// ---------- Workers panel (in the version sidebar, like artifacts) ----------
// Renders a card for every live sub owned by the active chat. Each card shows
// a robot icon, the sub's name + state, a live tool-call counter, and a
// real-time context-length circle (mirrors the main chat's context circle —
// see updateContextIndicator in 240-layout.js). Click a card to open the
// sub's transcript. Moved here from the old above-input "Workers strip".

// Context limit for any chat: the FIXED assumed window applied to every
// model (user-editable global setting, default 200k — see
// getAssumedContextTokens in core/030-config.js). Per-model windows are no
// longer tracked; every ring measures against the same assumed window,
// matching the saturation gauges in core/097-sub-agent-registry.js.
// (chatId kept for signature compatibility with callers.)
function _subContextLimit(chatId) {
    try {
        return typeof chatContextLimit === 'function' ? chatContextLimit(chats[chatId]) : ((typeof getAssumedContextTokens === 'function') ? getAssumedContextTokens() : 200000);
    } catch (_) { return 200000; }
}

// Derive a sub-agent's current context size from its chat. Sub-agent chats
// live in the same global `chats` map as the parent, so we read the last
// non-aggregate assistant message's input_tokens — exactly the value the main
// context circle uses. Returns { tokens, pct }.
// C2-ui MSG-EVICT: a cold sub chat may be an evicted skeleton (no `messages`
// array). Its scans answer from the stored row via skeletonScanValue (ui/120),
// then the Workers strip re-renders once.
function _subUiIsSkeleton(c) {
    return !!c && !Array.isArray(c.messages) && !!c._messagesEvicted && typeof skeletonScanValue === 'function';
}
function _subSkelRerender() {
    if (typeof renderWorkersStrip === 'function') renderWorkersStrip();
}
function _subLastInputTokens(c) {
    if (!c || !Array.isArray(c.messages)) return 0;
    for (var i = c.messages.length - 1; i >= 0; i--) {
        var m = c.messages[i];
        if (m && m.role === 'assistant' && m.metrics && m.metrics.input_tokens && !m.metrics.isAggregate) return m.metrics.input_tokens;
    }
    return 0;
}
// `rec` (optional): the sub's LIVE registry record. Its last_input_tokens
// (recordSubLLMUsage, SW-authoritative, mirrored to the page via the
// subagent-snapshot) is the exact value agent_status reports as context_pct,
// so it wins over the transcript scan — the page copy of a sub chat can be
// stale, evicted or not loaded at all (e.g. after "Continue in a new chat"
// moved the worker), which showed "\u2014" or an older % than agent_status.
// Reconstructed (GC'd) records carry no such field and keep the scan.
function _subContextInfo(chatId, rec) {
    var limit0 = _subContextLimit(chatId);
    if (rec && !rec._reconstructed && typeof rec.last_input_tokens === 'number' && rec.last_input_tokens > 0) {
        var t0 = rec.last_input_tokens;
        return { tokens: t0, pct: (limit0 > 0) ? Math.min(100, Math.round((t0 / limit0) * 100)) : 0 };
    }
    var tokens = 0;
    var c = (chatId && typeof chats !== 'undefined') ? chats[chatId] : null;
    if (_subUiIsSkeleton(c)) {
        tokens = skeletonScanValue('subCtxTokens', chatId, c, _subLastInputTokens, 0, _subSkelRerender) || 0;
    } else if (c && c.messages) {
        for (var i = c.messages.length - 1; i >= 0; i--) {
            var m = c.messages[i];
            if (m && m.role === 'assistant' && m.metrics && m.metrics.input_tokens && !m.metrics.isAggregate) {
                tokens = m.metrics.input_tokens;
                break;
            }
        }
    }
    var pct = (limit0 > 0) ? Math.min(100, Math.round((tokens / limit0) * 100)) : 0;
    return { tokens: tokens, pct: pct };
}

function _fmtTokens(n) {
    n = n || 0;
    return n >= 1000 ? (Math.round(n / 1000) + 'k') : String(n);
}

// Collapsed-card work counters: files edited + PRs opened by the sub's chat.
// Derived from the SAME synchronous message-scan helpers the version sidebar
// uses — getWsEditedFilesForChat (115-workspace-files-sidebar.js) and
// getPushedPRsForChat (120-ui-utils.js) — so there is no extra persistence
// and the counts survive registry GC (sub chats live in the global `chats`
// map). Memoized on messages.length: both scans JSON.parse every workspace
// tool call, too heavy to redo on every updateSidebarWorkerMetrics heartbeat.
var _subWorkStatsCache = Object.create(null);
function _subWorkStats(chatId) {
    var c = (chatId && typeof chats !== 'undefined') ? chats[chatId] : null;
    if (_subUiIsSkeleton(c)) {
        // Scanned once over the stored row (memo keyed by count:rev:updatedAt);
        // not put in _subWorkStatsCache so the post-read value replaces the
        // fallback.
        var _n = (typeof chatMessageCount === 'function') ? chatMessageCount(c) : (c._msgCount || 0);
        return skeletonScanValue('subWorkStats', chatId, c, function(like) {
            var f = 0, p = 0;
            try { if (typeof getWsEditedFilesForChat === 'function') f = getWsEditedFilesForChat(like).length; } catch (_) {}
            try { if (typeof getPushedPRsForChat === 'function') p = getPushedPRsForChat(like).length; } catch (_) {}
            return { n: _n, files: f, prs: p };
        }, { n: _n, files: 0, prs: 0 }, _subSkelRerender);
    }
    if (!c || !Array.isArray(c.messages)) return { n: 0, files: 0, prs: 0 };
    var cached = _subWorkStatsCache[chatId];
    if (cached && cached.n === c.messages.length) return cached;
    var files = 0, prs = 0;
    try { if (typeof getWsEditedFilesForChat === 'function') files = getWsEditedFilesForChat(c).length; } catch (_) { /* count stays 0 */ }
    try { if (typeof getPushedPRsForChat === 'function') prs = getPushedPRsForChat(c).length; } catch (_) { /* count stays 0 */ }
    var out = { n: c.messages.length, files: files, prs: prs };
    _subWorkStatsCache[chatId] = out;
    return out;
}

// Orchestrator §5: true while the sub is parked on a permission modal
// (mirrors rec.awaiting_approval / _pending_approvals stamped by
// onSubApprovalEvent in the registry).
function _subAwaitingApproval(rec) {
    return !!(rec && (rec.awaiting_approval || (rec._pending_approvals || 0) > 0));
}

// Orchestrator §6: per-sub model provenance line for worker cards and the
// sub-report card header — 'provider (tier)'. rec.provider is the
// resolved provider NAME pinned at spawn, rec.tier the alias it was
// requested through — EXCEPT tier:'same' (explicit, or an alias mapped to
// __same__ in 097 _resolveSpawnProvider): provider is null, tier 'same', and
// the followed model is resolved live from rec.same_as below. '' for legacy / reconstructed records that carry
// neither field (no badge rendered — GC-safe).
function _subModelLine(rec) {
    if (!rec) return '';
    var prov = rec.provider || null;
    // tier:'same' subs pin no provider — they dynamically follow their spawner.
    // Resolve the CURRENT followed model for display (best-effort; page ctx).
    if (!prov && rec.tier === 'same' && rec.same_as && typeof resolveChatProviderName === 'function') {
        try { prov = resolveChatProviderName(rec.same_as); } catch (_) { /* leave null */ }
    }
    if (!prov && !rec.tier) return '';
    var line = prov || t('inherit');
    if (rec.tier) line += ' (' + rec.tier + ')';
    return line;
}

// Lightweight per-tick refresh of the live metrics (context circle + tool-call
// counter) on already-rendered worker cards, WITHOUT rebuilding their innerHTML
// — so the running-dot pulse and the circle's stroke transition don't restart
// on every heartbeat. Full rebuilds (renderWorkersStrip) only happen when the
// worker set or a state actually changes (gated by _chipKey in _doRender).
function updateSidebarWorkerMetrics() {
    var panel = document.getElementById('sidebar-workers');
    if (!panel || panel.style.display === 'none') return;
    var cards = panel.querySelectorAll('.worker-card[data-worker-chat]');
    for (var i = 0; i < cards.length; i++) {
        var card = cards[i];
        var ctx = _subContextInfo(card.getAttribute('data-worker-chat'), _resolveSubRec(card.getAttribute('data-worker-toggle')));
        var fill = card.querySelector('[data-worker-ctx-fill]');
        if (fill) fill.setAttribute('stroke-dasharray', ctx.pct + ', 100');
        var pctEl = card.querySelector('[data-worker-ctx-pct]');
        if (pctEl) pctEl.textContent = ctx.tokens ? (ctx.pct + '%') : '\u2014';
        var ctxWrap = card.querySelector('[data-worker-ctx]');
        if (ctxWrap) {
            ctxWrap.classList.toggle('worker-ctx-danger', ctx.pct >= 90);
            ctxWrap.classList.toggle('worker-ctx-warning', ctx.pct >= 70 && ctx.pct < 90);
        }
        // Tool-call counter (display only — no cap) — authoritative live value
        // from the registry record.
        var toolsEl = card.querySelector('[data-worker-tools]');
        if (toolsEl) {
            var aid = card.getAttribute('data-worker-toggle');
            var rec = _resolveSubRec(aid);
            if (rec) {
                var used = rec.tool_calls_used || 0;
                toolsEl.textContent = tn(used, '{count} tool call', '{count} tool calls');
                // Orchestrator §5: live approval badge refresh.
                var apEl = card.querySelector('[data-worker-approval]');
                if (apEl) apEl.hidden = !_subAwaitingApproval(rec);
            }
        }
        // Work counters — files edited / PRs opened by the sub's chat
        // (memoized message scan; only repainted when the count changes).
        var work = _subWorkStats(card.getAttribute('data-worker-chat'));
        var filesEl = card.querySelector('[data-worker-files]');
        if (filesEl) {
            var filesTxt = tn(work.files, '{count} file', '{count} files');
            if (filesEl.textContent !== filesTxt) filesEl.textContent = filesTxt;
            filesEl.hidden = !work.files;
        }
        var prsEl = card.querySelector('[data-worker-prs]');
        if (prsEl) {
            var prsTxt = tn(work.prs, '{count} PR', '{count} PRs');
            if (prsEl.textContent !== prsTxt) prsEl.textContent = prsTxt;
            prsEl.hidden = !work.prs;
        }
        // ACTIVITY: live thinking/tool icon + state-line label, patched in
        // place (a full strip repaint would restart the pulse animations on
        // every phase flip — same rationale as the metric patches above).
        _patchWorkerCardActivity(card, _resolveSubRec(card.getAttribute('data-worker-toggle')));
        // Live-refresh an expanded card's progress panel when the sub's
        // action_state advances — keyed on `at` so we rebuild only on a real
        // progress change, not on every heartbeat tick.
        var wkAid = card.getAttribute('data-worker-toggle');
        if (wkAid && _workerExpanded[wkAid]) {
            var wkProg = card.nextElementSibling;
            if (wkProg && wkProg.classList && wkProg.classList.contains('worker-card-progress')) {
                var wkRec = _resolveSubRec(wkAid);
                var wkAt = String(wkRec && wkRec.action_state ? (wkRec.action_state.at || 0) : 0);
                if (wkProg.getAttribute('data-prog-at') !== wkAt) {
                    wkProg.innerHTML = _workerProgressInner(wkRec);
                    wkProg.setAttribute('data-prog-at', wkAt);
                }
            }
        }
    }
}

// Expanded-state memory for worker cards, keyed by agent_id, so the inline
// progress panel a user opens survives strip rebuilds (renderWorkersStrip
// replaces innerHTML on every state change).
var _workerExpanded = Object.create(null);

// Build the inner HTML of a worker card's expandable progress panel from the
// sub's live update_action_state snapshot (rec.action_state). Reuses the same
// .sub-report-action-state / .sub-report-task markup the parent's sub_report
// card uses, so the checklist is already themed. Always appends an "open
// transcript" link (data-sub-agent-reveal -> revealSubAgentChat).
function _workerProgressInner(rec, opts) {
    var inner = rec ? _subActionStateHtml(rec.action_state) : '';
    if (!inner) inner = '<div class="worker-progress-empty">' + escapeHtml(t('No progress reported yet.')) + '</div>';
    // Self-card variant (the sub-agent's OWN chat sidebar) skips the "Open chat"
    // affordance below ("you're already in this chat") but KEEPS "View more":
    // the self card no longer renders the input/output card inline, so "View more"
    // is how its full report/outputs are reached (opens the worker chat-view modal).
    var selfCard = !!(opts && opts.selfCard);
    // Open-chat affordance. Live records reveal by agent_id (follows chat_id
    // changes); reconstructed/purged records use the persisted chat_id and only
    // when that chat still exists (retired chats survive GC, but may be deleted).
    var openAttr = '';
    if (rec && rec._reconstructed) {
        if (rec.chat_id && typeof chats !== 'undefined' && chats[rec.chat_id]) {
            openAttr = 'data-sub-chat-id="' + escapeHtml(rec.chat_id) + '"';
        }
    } else if (rec && rec.agent_id) {
        openAttr = 'data-sub-agent-reveal="' + escapeHtml(rec.agent_id) + '"';
    }
    if (openAttr && !selfCard) {
        inner += '<button type="button" class="worker-progress-open" ' + openAttr + ' title="' + escapeHtml(t('Open chat')) + '">' +
            '<svg class="ui-icon worker-progress-open-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>' +
            '<span>' + escapeHtml(t('Open chat')) + '</span></button>';
    }
    // "Chat view" affordance — opens the sub's inline chat card (the SAME
    // renderSubReport card shown in the parent chat: inputs + progress +
    // outputs) inside the global modal overlay. Only offered when a
    // persisted sub_report card for this agent can actually be located.
    if (rec && rec.agent_id && _findSubReportMsg(rec.agent_id)) {
        inner += '<button type="button" class="worker-progress-open worker-progress-chat-view" data-worker-modal="' + escapeHtml(rec.agent_id) + '" title="' + escapeHtml(t("View this sub-agent's inputs and outputs in a modal")) + '">' +
            '<svg class="ui-icon worker-progress-open-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/></svg>' +
            '<span>' + escapeHtml(t('View more')) + '</span></button>';
    }
    return inner;
}

// Toggle a worker card's inline progress panel. Re-renders the panel from the
// live registry record on open so it shows current progress even if it changed
// while the card was collapsed.
// The panel node only exists while expanded: _workerCardHtml renders it for
// expanded cards, expand here creates it on demand, and collapse REMOVES it
// from the DOM (it used to be display-toggled via [hidden], retaining the
// whole stale subtree for every collapsed card). Repeated expand/collapse
// cycles can't duplicate nodes: expand only inserts when no panel follows
// the card, collapse always removes the one panel that does.
function toggleWorkerProgress(agentId, cardEl) {
    if (!cardEl) return;
    var panel = cardEl.nextElementSibling;
    if (panel && (!panel.classList || !panel.classList.contains('worker-card-progress'))) panel = null;
    var open = !_workerExpanded[agentId];
    _workerExpanded[agentId] = open;
    if (open) {
        var rec = _resolveSubRec(agentId);
        if (!panel) {
            cardEl.insertAdjacentHTML('afterend',
                '<div class="worker-card-progress" data-worker-progress="' + escapeHtml(agentId) + '" data-prog-at="0"></div>');
            panel = cardEl.nextElementSibling;
        }
        panel.innerHTML = _workerProgressInner(rec);
        panel.setAttribute('data-prog-at', String(rec && rec.action_state ? (rec.action_state.at || 0) : 0));
    } else if (panel && panel.parentNode) {
        panel.parentNode.removeChild(panel);
    }
    cardEl.classList.toggle('worker-card-expanded', open);
    cardEl.setAttribute('aria-expanded', open ? 'true' : 'false');
}

// ---------- Worker chat-view modal ----------
// Locate the persisted sub_report message for an agent — the SAME message
// object renderSubReport paints inline in the parent chat. Live records
// carry parent_chat_id; reconstructed records were mined from the current
// chat's messages, so currentChatId is the fallback. A last-resort scan of
// every chat covers records revealed from another chat's subtree.
function _findSubReportMsg(agentId) {
    if (!agentId || typeof chats === 'undefined') return null;
    function scan(chatId) {
        var c = chatId ? chats[chatId] : null;
        if (!c || !Array.isArray(c.messages)) return null;
        for (var i = c.messages.length - 1; i >= 0; i--) {
            var m = c.messages[i];
            if (m && m.role === 'sub_report' && m.subAgentId === agentId) return m;
        }
        return null;
    }
    var rec = _resolveSubRec(agentId);
    var msg = (rec && rec.parent_chat_id) ? scan(rec.parent_chat_id) : null;
    if (!msg && typeof currentChatId !== 'undefined') msg = scan(currentChatId);
    if (!msg) {
        for (var cid in chats) {
            msg = scan(cid);
            if (msg) break;
        }
    }
    return msg;
}

// Modal state: which agent is showing, the last-rendered content key (skip
// no-op repaints on registry heartbeat ticks), and the live listener that
// refreshes the modal body while the sub keeps running.
var _workerModalAgentId = null;
var _workerModalKey = null;
var _workerModalListener = null;
var _workerModalRefreshScheduled = false;
var _workerModalClickListener = null;
var _handleSubAgentUiClick = null;

// Cheap change-key over everything the modal body renders — mirrors the
// _subReportKey fields (status / progress / phases / live state) plus the
// action-state timestamp and live inbox length the thread view shows.
function _workerModalContentKey(msg, rec) {
    var st = (msg.report && msg.report.status) || 'partial';
    var prog = Array.isArray(msg.progress) ? msg.progress.length : 0;
    var phn = Array.isArray(msg.phases) ? msg.phases.length : 0;
    var act = (msg.actionState && msg.actionState.at) || 0;
    var live = rec ? (rec.state + ((typeof _subIsQueued === 'function' && _subIsQueued(rec)) ? '~q' : '') + ':' + ((rec.action_state && rec.action_state.at) || 0) + ':' + (Array.isArray(rec.inbox) ? rec.inbox.length : 0)) : '';
    return st + ':' + prog + ':' + (msg.progressDropped | 0) + ':' + phn + ':' + (msg.phasesDropped | 0) + ':' + act + ':' + live + ':' + _subParentHistoryKey(msg);
}

// (Re)paint the modal body via renderSubReport — the EXACT renderer the
// inline sub_report card uses. index 'wkmodal' keeps the DOM ids
// ('msg-wkmodal', 'sub-str-wkmodal…') distinct from the inline card's
// numeric ids so getElementById-driven toggles never cross-target; the
// cardKey-derived pref/copy keys are intentionally SHARED with the inline
// card (same content, same raw-copy store, same expand prefs).
function _renderWorkerChatModalBody() {
    _workerModalRefreshScheduled = false;
    var body = document.getElementById('modal-body');
    if (!body || !_workerModalAgentId) return;
    var msg = _findSubReportMsg(_workerModalAgentId);
    if (!msg) return;
    var rec = _resolveSubRec(_workerModalAgentId);
    var key = _workerModalContentKey(msg, rec);
    if (key === _workerModalKey) return;
    _workerModalKey = key;
    var html;
    try { html = renderSubReport(msg, 'wkmodal'); }
    catch (_) { html = '<div class="worker-progress-empty">' + escapeHtml(t('Failed to render chat view.')) + '</div>'; }
    body.innerHTML = html;
    // Force the card open inside the modal (a modal showing a collapsed
    // header is useless). Pre-stamp data-rendered-open='1' BEFORE flipping
    // .open so the capture-phase 'toggle' pref recorder sees a render echo
    // and does NOT record this as a user choice on the shared cardKey pref.
    var det = body.querySelector('details.sub-report');
    if (det && !det.open) {
        det.setAttribute('data-rendered-open', '1');
        det.open = true;
    }
}

// Open the modal for a worker's chat card. Reuses the global #modal-overlay
// scaffolding (backdrop click -> closeModal via the overlay's own onclick,
// Escape via the global handler in core/120-init.js). While open, a
// SubAgents listener live-refreshes the body exactly like the inline card.
function openWorkerChatModal(agentId) {
    var msg = _findSubReportMsg(agentId);
    if (!msg) {
        if (typeof showSnackbar === 'function') showSnackbar(t('No chat card found for this sub-agent'), 'error');
        return;
    }
    var overlay = document.getElementById('modal-overlay');
    var header = document.getElementById('modal-header');
    var body = document.getElementById('modal-body');
    var actions = document.getElementById('modal-actions');
    if (!overlay || !header || !body) return;
    // NEW-T15-1: remember the element focused OUTSIDE the overlay. Read it
    // before the header/body re-render below, which drops focus to <body>
    // when it came from inside; a re-open from inside keeps the opener.
    var _ae = document.activeElement;
    if (_ae && !overlay.contains(_ae)) _workerModalOpener = _ae;
    var name = msg.subAgentName || agentId;
    header.innerHTML = '<span class="modal-title-text">' + escapeHtml(name) + '</span>' +
        '<div class="modal-header-actions">' +
        '<button class="modal-close-icon" onclick="closeModal()" title="' + escapeHtml(t('Close')) + '">' + UI_ICONS.close + '</button></div>';
    if (actions) actions.innerHTML = '';
    // The shared .modal-dialog stops click bubbling before document. Route
    // report controls from the body instead, after their own target handlers.
    // Keep this listener scoped to the worker modal and remove it on teardown.
    if (!_workerModalClickListener) {
        _workerModalClickListener = function(evt) {
            if (!overlay.classList.contains('worker-chat-modal')) return;
            _handleSubAgentUiClick(evt);
            // Same boundary as the dialog; never route this click twice.
            evt.stopPropagation();
        };
        body.addEventListener('click', _workerModalClickListener);
    }
    _workerModalAgentId = agentId;
    _workerModalKey = null; // force first paint
    _renderWorkerChatModalBody();
    overlay.classList.add('show');
    overlay.classList.add('worker-chat-modal');
    // NEW-T15-1: move focus into the aria-modal dialog (its close icon).
    var _closeBtn = header.querySelector('.modal-close-icon');
    if (_closeBtn && typeof _closeBtn.focus === 'function') { try { _closeBtn.focus({ preventScroll: true }); } catch (_) {} }
    if (!_workerModalListener && typeof SubAgents !== 'undefined' && SubAgents.addListener) {
        _workerModalListener = function() {
            if (_workerModalRefreshScheduled) return;
            _workerModalRefreshScheduled = true;
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(_renderWorkerChatModalBody);
            else setTimeout(_renderWorkerChatModalBody, 16);
        };
        SubAgents.addListener(_workerModalListener);
    }
}
// NEW-T15-1: element focused before the worker modal opened; handed back once
// on a real close by _teardownWorkerChatModal.
var _workerModalOpener = null;

// Teardown hook — called by closeModal() (220-notification-system.js) on
// EVERY close path (close button, backdrop click, Escape) so the live
// listener never outlives the modal.
function _teardownWorkerChatModal() {
    var body = document.getElementById('modal-body');
    if (body && _workerModalClickListener) body.removeEventListener('click', _workerModalClickListener);
    _workerModalClickListener = null;
    if (_workerModalListener && typeof SubAgents !== 'undefined' && SubAgents.removeListener) {
        try { SubAgents.removeListener(_workerModalListener); } catch (_) {}
    }
    _workerModalListener = null;
    _workerModalAgentId = null;
    _workerModalKey = null;
    _workerModalRefreshScheduled = false;
    // NEW-T15-1: restore focus only on a REAL close (.show already dropped, as
    // closeModal does before resetModalContentMode). A showModal/showPromptModal
    // reset keeps .show, so the opener survives for that dialog's real close.
    var _ov = document.getElementById('modal-overlay');
    var _op = _workerModalOpener;
    if (_op && !(_ov && _ov.classList.contains('show'))) {
        _workerModalOpener = null;
        if (document.contains(_op) && typeof _op.focus === 'function') {
            try { _op.focus({ preventScroll: true }); } catch (_) {}
        }
    }
}

// ---------- Self card (right sidebar of a sub-agent's OWN chat) ----------
// When the open chat IS a sub-agent chat, mirror the SAME live card the
// parent chat shows for this worker — renderSubReport over the persisted
// sub_report row that lives in the PARENT chat's messages — in the right
// (version) sidebar, immediately below the Progress (action updates) card,
// with the "go to parent chat" button rendered above it (the link used to
// sit next to the chat title; see updateChatTitleHeader).
// The host div is a placeholder emitted by renderVersionSidebar()
// (120-ui-utils.js) between the progress section and the Workers panel;
// that innerHTML rebuild wipes it, so renderVersionSidebar() re-invokes
// updateSubAgentSelfCard() at the end (same pattern as renderWorkersStrip).
// Refresh paths:
//   • renderVersionSidebar (120-ui-utils.js) — every sidebar rebuild
//     recreates the host empty/hidden and repopulates it.
//   • updateChatTitleHeader (170-chat-management.js) — runs on every chat
//     switch / header refresh and calls updateSubAgentSelfCard (guarded).
//   • the registry listener (_doRender below) — live progress / state /
//     report mutations repaint the card in place, change-keyed exactly
//     like the worker chat-view modal so heartbeat ticks are no-ops.
var _selfCardKey = null;

// Locate the sub_report row (in the PARENT chat) that represents THIS chat's
// worker. Prefer the live registry record (exact agent_id → _findSubReportMsg
// scan), fall back to scanning the parent chat for a sub_report whose
// persisted subChatId is this chat (registry record GC'd).
function _findOwnSubReportMsg(chatId, chat) {
    if (!chatId || typeof chats === 'undefined') return null;
    var all = (typeof SubAgents !== 'undefined' && SubAgents.listAll) ? SubAgents.listAll() : [];
    for (var i = 0; i < all.length; i++) {
        if (all[i] && all[i].chat_id === chatId) {
            var m = _findSubReportMsg(all[i].agent_id);
            if (m) return m;
            break;
        }
    }
    var pc = (chat && chat.parentChatId) ? chats[chat.parentChatId] : null;
    if (!pc || !Array.isArray(pc.messages)) return null;
    for (var j = pc.messages.length - 1; j >= 0; j--) {
        var r = pc.messages[j];
        if (r && r.role === 'sub_report' && r.subChatId === chatId) return r;
    }
    return null;
}

function updateSubAgentSelfCard() {
    var host = document.getElementById('sub-self-card-host');
    // The "Back to parent" button lives in its OWN host pinned to the very top
    // of the sidebar (above the PR/artifact cards); the progress card stays in
    // the self-card host below. Both placeholders are emitted by
    // renderVersionSidebar (120-ui-utils.js) and repopulated here on refresh.
    var phost = document.getElementById('sub-self-parent-host');
    if (!host && !phost) return;
    var chat = (typeof chats !== 'undefined' && typeof currentChatId !== 'undefined') ? chats[currentChatId] : null;
    var msg = (chat && chat.isSubAgent) ? _findOwnSubReportMsg(currentChatId, chat) : null;
    if (!msg) {
        if (host && host.style.display !== 'none') { host.style.display = 'none'; host.innerHTML = ''; }
        if (phost && phost.style.display !== 'none') { phost.style.display = 'none'; phost.innerHTML = ''; }
        _selfCardKey = null;
        return;
    }
    var rec = msg.subAgentId ? _resolveSubRec(msg.subAgentId) : null;
    // A retired child opened directly after reload has no live/cache record:
    // the parent Workers strip has not run. Reuse its display-only history
    // reconstruction on demand, without changing the persisted run state.
    if (!rec && msg.subAgentId) {
        _mergeReconstructedSubs([], chat.parentChatId);
        rec = _resolveSubRec(msg.subAgentId);
    }
    var parentChatId = chat.parentChatId || (rec && rec.parent_chat_id) || '';
    var parentTitle = (parentChatId && chats[parentChatId] && chats[parentChatId].title) ? chats[parentChatId].title : '';
    // Change-key: same fields as the worker chat-view modal, plus chat id
    // (chat switches between sub chats must repaint) and the parent title
    // (the link label). Skipping identical keys keeps registry heartbeat
    // ticks from restarting the card's CSS animations.
    // The key also encodes whether the parent chat row EXISTS (the linkHtml
    // gate below) — parentTitle alone is '' both when the parent chat is
    // absent and when it exists with no title yet, so an absent→present flip
    // would otherwise produce an identical key and the short-circuit would
    // keep the "Back to parent" button from ever appearing.
    var key = currentChatId + '|' + parentTitle + '|' + ((parentChatId && chats[parentChatId]) ? '1' : '0') + '|' + _workerModalContentKey(msg, rec);
    // Short-circuit when the key is unchanged AND at least one host is already
    // painted. A sub-agent with a reachable parent but NO live progress card
    // keeps `host` hidden (display:none) while `phost` shows the "Back to
    // parent" button; guarding on `host` alone would miss that case and
    // re-render `phost` on every heartbeat tick (DOM churn + focus/hover reset).
    var painted = (host && host.style.display !== 'none') || (phost && phost.style.display !== 'none');
    if (key === _selfCardKey && painted) return;
    _selfCardKey = key;
    // "Go to parent chat" button — SAME chrome as the sidebar's other action
    // buttons (.version-action-btn + .action-icon, 11-version.css: Open
    // Browser / Download All / Revert All) and the SAME delegated
    // data-open-parent-chat-id click handler below (→ selectChat). A real
    // <button>, so Enter/Space activation is native — no inline onkeydown.
    var linkHtml = '';
    if (parentChatId && chats[parentChatId]) {
        var navTip = parentTitle ? t('Back to parent: {title}', { title: parentTitle === 'New Chat' ? t('New Chat') : parentTitle }) : t('Back to the chat that spawned this sub-agent');
        // Corner-up-left "return to parent" arrow (UI_ICONS.backToParent) —
        // clearer than the old plain left arrow; falls back to the generic
        // back arrow, then a literal ↰, if the constant is ever missing.
        var backIcon = (typeof UI_ICONS !== 'undefined' && (UI_ICONS.backToParent || UI_ICONS.back)) ? (UI_ICONS.backToParent || UI_ICONS.back) : '\u21B0';
        linkHtml = '<button type="button" class="version-action-btn sub-self-parent-link"'
            + ' data-open-parent-chat-id="' + escapeHtml(parentChatId) + '"'
            + ' title="' + escapeHtml(navTip) + '">'
            + '<span class="action-icon" aria-hidden="true">' + backIcon + '</span>'
            + '<span class="sub-self-parent-label">' + escapeHtml(t('Back to parent')) + '</span>'
            + '</button>';
    }
    // Input/output report card removed from this view: its full detail is now
    // reached via the "View more" link on the progress card below (opens
    // openWorkerChatModal), exactly like the parent chat's Workers card.
    // Progress card - the SAME worker-card component the parent chat's Workers
    // panel renders (_workerCardHtml), in its self-card variant (no expand caret,
    // always-open todo list). It carries a "View more" link (added in
    // _workerProgressInner) opening the full
    // input/output report in the worker chat-view modal. Reused verbatim so the
    // two surfaces stay pixel-identical; '' when no live/reconstructed record is
    // available (renderSubReport still carries an internal progress fallback).
    var progressHtml = '';
    if (rec) { try { progressHtml = _workerCardHtml(rec, { selfCard: true }); } catch (_) { progressHtml = ''; } }
    // Top host: the "Back to parent" button, pinned above the PR/artifact cards
    // so it is always the topmost control in the sidebar. Hidden (emptied) when
    // there is no reachable parent chat.
    if (phost) {
        if (linkHtml) { phost.innerHTML = linkHtml; phost.style.display = ''; }
        else { phost.innerHTML = ''; phost.style.display = 'none'; }
    }
    // Self-card host: the progress card only (the parent link moved to the top
    // host above). Hidden when no live/reconstructed record produced a card.
    if (host) {
        if (progressHtml) { host.innerHTML = progressHtml; host.style.display = ''; }
        else { host.innerHTML = ''; host.style.display = 'none'; }
    }
}

// Heartbeat metrics pass for the self card — the selfCard variant of
// _workerCardHtml is a static <div> with no data-worker-chat attribute, so
// updateSidebarWorkerMetrics (scoped to #sidebar-workers card buttons) never
// touches it, and updateSubAgentSelfCard's change-key deliberately omits
// tool_calls_used / ctx tokens so heartbeat ticks stay no-op repaints. This
// patches the live numbers (tool-call counter, context ring, files/PRs,
// approval badge) in place WITHOUT rebuilding innerHTML, mirroring
// updateSidebarWorkerMetrics, so the card's CSS animations never restart.
function _updateSelfCardMetrics() {
    var host = document.getElementById('sub-self-card-host');
    if (!host || host.style.display === 'none') return;
    var card = host.querySelector('.worker-card-self');
    if (!card) return;
    var chatId = (typeof currentChatId !== 'undefined') ? currentChatId : null;
    if (!chatId) return;
    // Resolve the live registry record for THIS chat's own worker.
    var rec = null;
    var all = (typeof SubAgents !== 'undefined' && SubAgents.listAll) ? SubAgents.listAll() : [];
    for (var i = 0; i < all.length; i++) {
        if (all[i] && all[i].chat_id === chatId) { rec = all[i]; break; }
    }
    var ctx = _subContextInfo(chatId, rec);
    var fill = card.querySelector('[data-worker-ctx-fill]');
    if (fill) fill.setAttribute('stroke-dasharray', ctx.pct + ', 100');
    var pctEl = card.querySelector('[data-worker-ctx-pct]');
    if (pctEl) pctEl.textContent = ctx.tokens ? (ctx.pct + '%') : '\u2014';
    var ctxWrap = card.querySelector('[data-worker-ctx]');
    if (ctxWrap) {
        ctxWrap.classList.toggle('worker-ctx-danger', ctx.pct >= 90);
        ctxWrap.classList.toggle('worker-ctx-warning', ctx.pct >= 70 && ctx.pct < 90);
    }
    _patchWorkerCardActivity(card, rec);
    if (rec) {
        var toolsEl = card.querySelector('[data-worker-tools]');
        if (toolsEl) toolsEl.textContent = tn(rec.tool_calls_used || 0, '{count} tool call', '{count} tool calls');
        var apEl = card.querySelector('[data-worker-approval]');
        if (apEl) apEl.hidden = !_subAwaitingApproval(rec);
    }
    var work = _subWorkStats(chatId);
    var filesEl = card.querySelector('[data-worker-files]');
    if (filesEl) {
        var filesTxt = tn(work.files, '{count} file', '{count} files');
        if (filesEl.textContent !== filesTxt) filesEl.textContent = filesTxt;
        filesEl.hidden = !work.files;
    }
    var prsEl = card.querySelector('[data-worker-prs]');
    if (prsEl) {
        var prsTxt = tn(work.prs, '{count} PR', '{count} PRs');
        if (prsEl.textContent !== prsTxt) prsEl.textContent = prsTxt;
        prsEl.hidden = !work.prs;
    }
}

// Whitelist worker state for class-name interpolation (defense-in-depth,
// same rationale as SUB_REPORT_STATUSES).
var WORKER_CARD_STATES = { running: 1, queued: 1, paused: 1, sleeping: 1, stopped: 1, errored: 1 };

// Context-length ring for a chat (sub-agent OR a normal top-level chat). Mirrors
// the main chat's .context-circle. Shared by worker cards (sidebar Workers
// panel) AND the jobs-dropdown chat rows so every surface shows the same live
// ring. `withTitle` opt-in adds a hover tooltip (worker cards keep their own
// button-level tooltip, so they pass it falsy for identical output).
function _contextCircleHtml(chatId, extraClass, withTitle, rec) {
    var ctx = _subContextInfo(chatId, rec);
    var ctxClass = ctx.pct >= 90 ? ' worker-ctx-danger' : (ctx.pct >= 70 ? ' worker-ctx-warning' : '');
    var titleAttr = '';
    if (withTitle) {
        var tip = ctx.tokens ? t('{tokens} ctx tokens \u2014 {pct}%', { tokens: _fmtTokens(ctx.tokens), pct: ctx.pct }) : t('context not started');
        titleAttr = ' title="' + escapeHtml(tip) + '"';
    }
    return '<span class="worker-ctx' + ctxClass + (extraClass ? ' ' + extraClass : '') + '" data-worker-ctx' + titleAttr + '>' +
        '<svg class="worker-ctx-circle" viewBox="0 0 36 36">' +
            '<path class="worker-ctx-bg" d="M18 2.0845 a 15.9155 15.9155 0 0 1 0 31.831 a 15.9155 15.9155 0 0 1 0 -31.831"/>' +
            '<path class="worker-ctx-fill" data-worker-ctx-fill stroke-dasharray="' + ctx.pct + ', 100" d="M18 2.0845 a 15.9155 15.9155 0 0 1 0 31.831 a 15.9155 15.9155 0 0 1 0 -31.831"/>' +
        '</svg>' +
        '<span class="worker-ctx-pct" data-worker-ctx-pct>' + (ctx.tokens ? ctx.pct + '%' : '\u2014') + '</span>' +
    '</span>';
}

// Every chat id of chatId's WHOLE lineage (both directions: the chats it
// continues AND its successors), as a set. Workers are lineage-wide: "Continue
// in a new chat" re-roots them onto the head (SubAgents.reparentChat), so an
// ancestor-only set made the old chat drop every migrated worker that never
// reported into its own transcript (e.g. a nested worker whose parent is
// another sub's chat and whose root is the new chat). One set feeds the strip
// filter, the jobs dropdown and the strip's repaint key (_chipKey).
function _subLineageSet(chatId) {
    var s = Object.create(null);
    if (!chatId) return s;
    var ids = null;
    if (typeof getLineageChatIds === 'function') {
        try { ids = getLineageChatIds(chatId); } catch (e) { ids = null; }
    }
    if (!ids || !ids.length) ids = [String(chatId)];
    ids.forEach(function(id) { s[id] = true; });
    return s;
}
// Sorted list of sub-agents in a regular chat's subtree (root match, or direct
// parent match for legacy records with no root_chat_id) across its lineage.
// Same filter/sort renderWorkersStrip uses for a non-sub chat — reused by the
// jobs dropdown to list a chat's sub-agents inline under its progress.
function subAgentsForChatTree(chatId) {
    if (!chatId) return [];
    var all = (typeof SubAgents !== 'undefined' && SubAgents.listAll) ? SubAgents.listAll() : [];
    // Lineage: a continued chat also owns the subtree of the chats it continues.
    var lin = _subLineageSet(chatId);
    var mine = all.filter(function(r) {
        var root = r.root_chat_id || r.parent_chat_id;
        return !!lin[root] || !!lin[r.parent_chat_id];
    });
    // Include GC'd subs reconstructed from persisted sub_report messages so the
    // jobs-dropdown accordion matches the sidebar Workers panel for old chats.
    Object.keys(lin).forEach(function(id) { _mergeReconstructedSubs(mine, id); });
    mine = _dedupeWorkersById(mine);
    var rank = { running: 0, sleeping: 1, stopped: 2, errored: 3 };
    mine.sort(function(a, b) {
        var ra = rank[a.state] != null ? rank[a.state] : 4;
        var rb = rank[b.state] != null ? rank[b.state] : 4;
        if (ra !== rb) return ra - rb;
        return (b.last_activity_at || 0) - (a.last_activity_at || 0);
    });
    return mine;
}

// Build a single sub-agent "worker card" (robot icon, name + state, live
// tool-call counter, context-length ring) plus its expandable inline progress
// panel. Shared by the sidebar Workers panel (renderWorkersStrip) and the jobs
// dropdown chat-row accordion so both surfaces render the identical component.
function _workerCardHtml(r, opts) {
    var selfCard = !!(opts && opts.selfCard);
    var label = r.name || r.agent_id;
    // B1: pool-queued subs are 'running' records with no loop yet — own look.
    var pausedSub = _subIsPaused(r);
    var queued = !pausedSub && _subIsQueued(r);
    var stateClass = pausedSub ? 'paused' : (queued ? 'queued' : (WORKER_CARD_STATES[r.state] ? r.state : 'unknown'));
    var stateLabel = pausedSub ? t('Paused') : (queued ? t('queued') : _subStateLabel(r.state));
    // Phase 5: legacy records may lack `depth` — default to 1 (direct child of
    // root). Cap the rendered depth at 3 to match the CSS rule ladder.
    var depth = (typeof r.depth === 'number' && r.depth > 0) ? r.depth : 1;
    var renderDepth = Math.min(depth, 3);
    var used = (r.tool_calls_used || 0);
    var ctx = _subContextInfo(r.chat_id, r);
    var tokTip = ctx.tokens ? t('{tokens} ctx tokens \u2014 {pct}%', { tokens: _fmtTokens(ctx.tokens), pct: ctx.pct }) : t('context not started');
    var botIcon = (typeof UI_ICONS !== 'undefined' && UI_ICONS.bot) ? UI_ICONS.bot : '';
    // ACTIVITY: live thinking/tool glyph replaces the static bot icon while
    // running; the tool's display name replaces the state word in the sub
    // line. Null (no activity / not running) keeps today's rendering.
    var act = _subActivityInfo(r);
    var cardIcon = (act && act.icon) ? act.icon : botIcon;
    var stateText = act ? act.label : stateLabel;
    // Inline onclick removed (escapeHtml does not escape single quotes). The
    // document-level delegated listener handles data-worker-toggle / -reveal.
    var wkExpanded = !!_workerExpanded[r.agent_id];
    var progAt = r.action_state ? (r.action_state.at || 0) : 0;
    // Orchestrator §5: awaiting-approval badge, refreshed in place by
    // updateSidebarWorkerMetrics; inline styles keep the badge self-contained
    // (matches SUB_REVIEW_BADGES).
    var awaitingAp = _subAwaitingApproval(r);
    // Collapsed-card work counters (files edited / PRs opened) — rendered
    // only when > 0, refreshed in place by updateSidebarWorkerMetrics.
    var work = _subWorkStats(r.chat_id);
    // Orchestrator §6: the model this worker actually runs on (spawn-pinned
    // provider + tier). '' on legacy/reconstructed records → hidden.
    var modelLine = _subModelLine(r);
    // Tool-profile chips (spawn_sub_agent `profiles` — stamped on the registry
    // record at spawn). null/absent on legacy full-roster + reconstructed
    // records → no row rendered at all.
    var profileTags = Array.isArray(r.profiles)
        ? r.profiles.filter(function(p) { return typeof p === 'string' && p; })
        : [];
    // Self-card variant renders as a static <div> (no toggle handler, no expand
    // caret, always expanded) so it visually matches the parent's Workers-panel
    // card while dropping the parent-only expand affordance. Inline cursor:default
    // signals non-interactivity without editing the shared .worker-card CSS.
    var wkTag = selfCard ? 'div' : 'button';
    var wkExpandedNow = selfCard || wkExpanded;
    var wkToggleAttrs = selfCard
        ? 'style="cursor:default" '
        : ('data-worker-toggle="' + escapeHtml(r.agent_id) + '" ' +
           'data-worker-chat="' + escapeHtml(r.chat_id || '') + '" ' +
           'aria-expanded="' + (wkExpanded ? 'true' : 'false') + '" ');
    return '<div class="worker-card-wrap' + (selfCard ? ' worker-card-wrap-self' : '') + '" data-depth="' + renderDepth + '"' + (selfCard ? ' style="margin-top:var(--space-3,6px)"' : '') + '>' +
        '<' + wkTag + ' class="worker-card worker-' + stateClass + (wkExpandedNow ? ' worker-card-expanded' : '') + (selfCard ? ' worker-card-self' : '') + '" ' +
        wkToggleAttrs +
        'title="' + escapeHtml(label) + ' \u2014 ' + escapeHtml(pausedSub ? t('Paused') : (queued ? t('queued (waiting for a free pool slot)') : _subStateLabel(r.state))) + (act ? ' \u2014 ' + escapeHtml(act.label) : '') + ' \u2014 ' + escapeHtml(tn(used, '{count} tool call', '{count} tool calls')) + ' \u2014 ' + escapeHtml(tokTip) + ' \u2014 ' + escapeHtml(t('depth {depth}', { depth: depth })) + '">' +
        '<span class="worker-card-icon' + (act ? ' worker-activity-' + act.phase : '') + '" data-activity-key="' + escapeHtml(act ? (act.phase + ':' + act.label) : (pausedSub ? 'paused' : (queued ? 'queued' : ''))) + '" aria-hidden="true">' + cardIcon + '</span>' +
        '<span class="worker-card-main">' +
            '<span class="worker-card-row">' +
                '<span class="worker-state-dot worker-dot-' + stateClass + '"></span>' +
                '<span class="worker-name">' + escapeHtml(label) + '</span>' +
                '<span class="worker-approval-badge" data-worker-approval title="' + escapeHtml(t('a tool call is awaiting user approval in this sub\u2019s chat')) + '"' +
                ' style="margin-left:4px;padding:0 5px;border-radius:8px;font-size:9px;font-weight:600;white-space:nowrap;background:var(--warning-bg, #5c4d10);color:var(--warning-text, #ffe289);"' +
                (awaitingAp ? '' : ' hidden') + '>' + escapeHtml(t('approval')) + '</span>' +
            '</span>' +
            '<span class="worker-card-row worker-card-sub">' +
                '<span class="worker-state" data-worker-state' + (act ? ' title="' + escapeHtml(act.label) + '"' : '') + '>' + escapeHtml(stateText) + '</span>' +
                '<span class="worker-tools" data-worker-tools>' + escapeHtml(tn(used, '{count} tool call', '{count} tool calls')) + '</span>' +
                '<span class="worker-files" data-worker-files title="' + escapeHtml(t('workspace files edited by this sub')) + '"' + (work.files ? '' : ' hidden') + '>' + escapeHtml(tn(work.files, '{count} file', '{count} files')) + '</span>' +
                '<span class="worker-prs" data-worker-prs title="' + escapeHtml(t('PRs opened by this sub')) + '"' + (work.prs ? '' : ' hidden') + '>' + escapeHtml(tn(work.prs, '{count} PR', '{count} PRs')) + '</span>' +
            '</span>' +
            // Orchestrator §6: own row — the provider/tier string is long
            // and would crush the state/tools row into ellipsis.
            (modelLine
                ? '<span class="worker-card-row worker-card-sub"><span class="worker-model" data-worker-model title="' + escapeHtml(t('model this worker runs on \u2014 provider (tier)')) + '">' + escapeHtml(modelLine) + '</span></span>'
                : '') +
            // Tool-profile chips — own row (same rationale as the model line).
            (profileTags.length
                ? '<span class="worker-card-row worker-card-sub worker-profiles" title="' + escapeHtml(t('tool profiles this worker was spawned with')) + '">' +
                    profileTags.map(function(p) { return '<span class="worker-profile-tag">' + escapeHtml(p) + '</span>'; }).join('') +
                  '</span>'
                : '') +
        '</span>' +
        _contextCircleHtml(r.chat_id, '', false, r) +
        (selfCard ? '' : '<span class="worker-card-caret" aria-hidden="true">\u203a</span>') +
    '</' + wkTag + '>' +
    // Progress panel node is only emitted while expanded — collapsed cards
    // carry NO panel in the DOM (toggleWorkerProgress creates/removes it). The
    // self-card is always expanded so its todo list is visible without a click.
    (wkExpandedNow
        ? '<div class="worker-card-progress" data-worker-progress="' + escapeHtml(r.agent_id) + '" data-prog-at="' + progAt + '">' +
              _workerProgressInner(r, opts) +
          '</div>'
        : '') +
    '</div>';
}

// Synthetic worker-card records reconstructed from a finished chat's persisted
// sub_report messages (see _reconstructSubsFromMessages). Keyed by agent_id so
// toggleWorkerProgress / updateSidebarWorkerMetrics can resolve a card whose
// live registry record has already been GC'd. Rebuilt on every renderWorkersStrip.
var _reconstructedSubs = Object.create(null);

// Resolve a sub-agent record for card interactions: prefer the live registry
// record, fall back to a reconstructed-from-message record (registry-purged).
function _resolveSubRec(agentId) {
    var rec = (agentId && typeof SubAgents !== 'undefined' && SubAgents.getById) ? SubAgents.getById(agentId) : null;
    return rec || _reconstructedSubs[agentId] || null;
}

// Map a sub_report message's report.status to a worker-card lifecycle state.
function _reportStatusToWorkerState(status) {
    if (status === 'error') return 'errored';
    if (status === 'running' || status === 'need_input') return 'sleeping';
    return 'stopped'; // done / cancelled / partial / unknown -> terminal
}

// Reconstruct synthetic worker-card records from a chat's persisted sub_report
// messages. The sidebar Workers panel is normally driven by the live SubAgents
// registry, but that registry GCs settled/sleeping sub records ~1h after they
// finish (SUBAGENT_TOMBSTONE_TTL_MS). The inline sub_report cards survive in
// chat.messages, so we mine them to keep listing a finished chat's sub-agents.
// One record per sub — iterate newest-first so the latest report wins.
function _reconstructSubsFromMessages(chatId) {
    var c = (chatId && typeof chats !== 'undefined') ? chats[chatId] : null;
    // C2-ui MSG-EVICT: a skeleton mines its stored row (see _subUiIsSkeleton).
    if (_subUiIsSkeleton(c)) {
        return skeletonScanValue('subReports', chatId, c, _reconstructSubsFromChat, [], _subSkelRerender) || [];
    }
    return _reconstructSubsFromChat(c);
}
function _reconstructSubsFromChat(c) {
    var out = [];
    if (!c || !Array.isArray(c.messages)) return out;
    var seen = Object.create(null);
    for (var i = c.messages.length - 1; i >= 0; i--) {
        var m = c.messages[i];
        if (!m || m.role !== 'sub_report' || !m.subAgentId || seen[m.subAgentId]) continue;
        seen[m.subAgentId] = true;
        var report = m.report || {};
        out.push({
            agent_id: m.subAgentId,
            name: m.subAgentName || m.subAgentId,
            chat_id: m.subChatId || '',
            state: _reportStatusToWorkerState(report.status),
            action_state: m.actionState || null,
            // Display-only counter; reconstructed cards never carry a cap
            // field (there is no tool-call limit).
            tool_calls_used: (typeof m.toolCallsUsed === 'number') ? m.toolCallsUsed : 0,
            depth: (typeof m.subDepth === 'number' && m.subDepth > 0) ? m.subDepth : 1,
            last_activity_at: report.at || m.createdAt || 0,
            _reconstructed: true
        });
    }
    return out;
}

// Merge reconstructed (message-persisted) sub records into a live list for a
// chat: for each sub in the chat's sub_report history NOT already present as a
// live record, append a synthetic record and register it in _reconstructedSubs
// so click/metrics can resolve a card whose registry record was GC'd. Live
// records always win. Mutates and returns `list`.
function _mergeReconstructedSubs(list, chatId) {
    var liveIds = Object.create(null);
    list.forEach(function(r) { if (r && r.agent_id) liveIds[r.agent_id] = true; });
    _reconstructSubsFromMessages(chatId).forEach(function(r) {
        if (liveIds[r.agent_id]) return;
        liveIds[r.agent_id] = true;
        // Lineage: a sub_report mined from a continued (older) chat may belong
        // to a worker that is still in the registry — the live record (state,
        // tier/model, profiles, context) wins over the transcript rebuild.
        var live = (typeof SubAgents !== 'undefined' && SubAgents.getById) ? SubAgents.getById(r.agent_id) : null;
        if (live) { list.push(live); return; }
        // No live record: the worker was GC'd, so it has ended whatever its
        // last sub_report said — a 'running'/'need_input' report must not
        // render as SLEEPING (with no model/gauge). Fall back to an ended state.
        // Only once the registry has hydrated (core/097 SubAgents.isLoaded):
        // before that a missing record proves nothing, so keep the report state.
        var regLoaded = typeof SubAgents === 'undefined' || typeof SubAgents.isLoaded !== 'function' || !!SubAgents.isLoaded();
        if (regLoaded && r.state !== 'stopped' && r.state !== 'errored') r.state = 'stopped';
        _reconstructedSubs[r.agent_id] = r;
        list.push(r);
    });
    return list;
}

// One card per agent_id: the first occurrence wins, except a live registry
// record always replaces a reconstructed one. Mutates nothing; returns a new
// array in the original order.
function _dedupeWorkersById(list) {
    var out = [], at = Object.create(null);
    (list || []).forEach(function(r) {
        if (!r || !r.agent_id) return;
        var i = at[r.agent_id];
        if (i === undefined) { at[r.agent_id] = out.length; out.push(r); return; }
        if (out[i]._reconstructed && !r._reconstructed) out[i] = r;
    });
    return out;
}

function renderWorkersStrip() {
    var stripEl = document.getElementById('sidebar-workers');
    if (!stripEl) return;
    if (typeof SubAgents === 'undefined' || !SubAgents.listAll) { stripEl.innerHTML = ''; stripEl.style.display = 'none'; return; }
    if (typeof currentChatId === 'undefined' || !currentChatId) { stripEl.innerHTML = ''; stripEl.style.display = 'none'; return; }
    var all = SubAgents.listAll();
    var currentChat = (typeof chats !== 'undefined') ? chats[currentChatId] : null;
    var isCurrentSub = !!(currentChat && currentChat.isSubAgent);
    // Phase 5: filter the subtree visible from currentChatId.
    //   - regular chat: every descendant in the subtree. `root_chat_id`
    //     match covers grand- and great-grand-children; `parent_chat_id`
    //     match keeps direct children visible on legacy records that
    //     pre-date Phase 5 and have no root_chat_id stamped.
    //   - sub-agent chat: only direct children + grandchildren of the
    //     sub, so drilling into a worker shows its own immediate tree
    //     rather than the entire root subtree again.
    var mine;
    // Lineage: every chat of the lineage (old and new) shows the same
    // lineage-wide workers (_subLineageSet).
    var _stripLin = _subLineageSet(currentChatId);
    if (isCurrentSub) {
        var directChildChatIds = Object.create(null);
        for (var i = 0; i < all.length; i++) {
            if (all[i].parent_chat_id === currentChatId && all[i].chat_id) {
                directChildChatIds[all[i].chat_id] = true;
            }
        }
        mine = all.filter(function(r) {
            return r.parent_chat_id === currentChatId || directChildChatIds[r.parent_chat_id];
        });
    } else {
        mine = all.filter(function(r) {
            // Legacy records (pre-Phase-5) lack root_chat_id — fall back to
            // treating parent_chat_id as the root so they're not orphaned.
            var root = r.root_chat_id || r.parent_chat_id;
            return !!_stripLin[root] || !!_stripLin[r.parent_chat_id];
        });
    }
    // Backfill from persisted sub_report messages: once the registry GCs a
    // finished chat's settled sub records (~1h), listAll() no longer returns
    // them, so a stopped chat would show an EMPTY Workers panel even though its
    // inline sub_report cards persist. Reconstruct synthetic cards for any sub
    // not already live (a sub-agent's own chat keeps the live-subtree view).
    if (!isCurrentSub) Object.keys(_stripLin).forEach(function(id) { _mergeReconstructedSubs(mine, id); });
    mine = _dedupeWorkersById(mine);
    if (!mine.length) { stripEl.innerHTML = ''; stripEl.style.display = 'none'; return; }
    // Sort: running, sleeping, then terminal (most-recent first).
    var rank = { running: 0, sleeping: 1, stopped: 2, errored: 3 };
    mine.sort(function(a, b) {
        var ra = rank[a.state] != null ? rank[a.state] : 4;
        var rb = rank[b.state] != null ? rank[b.state] : 4;
        if (ra !== rb) return ra - rb;
        return (b.last_activity_at || 0) - (a.last_activity_at || 0);
    });
    // Skip the rebuild when the cards' STRUCTURE is unchanged and they are
    // still in place. The sidebar re-invokes this on every message render
    // (renderVersionSidebar), and replacing the cards under the pointer drops
    // :hover and replays the .worker-card background transition, so a hovered
    // card flashes on every render. The key deliberately omits the volatile
    // values updateSidebarWorkerMetrics patches in place (tool-call counter,
    // context ring, activity, files/PRs, approval badge, progress panel) and
    // the expanded flag (toggleWorkerProgress already updates the DOM).
    var structKey = currentChatId + '|' + mine.map(function(r) {
        return [r.agent_id, r.chat_id || '', r.name || '', r.state,
            _subIsPaused(r) ? 'p' : '', _subIsQueued(r) ? 'q' : '', r.depth || 1,
            r._reconstructed ? 'r' : '', _subModelLine(r),
            Array.isArray(r.profiles) ? r.profiles.join(',') : ''].join(':');
    }).join('|');
    if (stripEl.__workersKey === structKey && stripEl.querySelector('.sidebar-workers-list')) {
        stripEl.style.display = '';
        try { updateSidebarWorkerMetrics(); } catch (_) {}
        return;
    }
    var chips = mine.map(_workerCardHtml).join('');
    stripEl.innerHTML = '<div class="sidebar-workers-header">' + escapeHtml(t('Workers ({count})', { count: mine.length })) + '</div>' +
        '<div class="sidebar-workers-list">' + chips + '</div>';
    stripEl.__workersKey = structKey;
    stripEl.style.display = '';
}

// ---------- Boot wiring ----------
// Subscribe to registry events so the strip + chat list re-render on any
// sub-agent state change. Guarded so this file is safe to load before the
// registry module if file ordering ever changes.
(function _wireSubAgentUi() {
    // Coalesce registry notifications: every sub-agent state mutation
    // (heartbeat tick, tool-call counter, last_activity timestamp) fires
    // a listener call. Without coalescing this re-runs renderChatList +
    // renderMessages on every tick — with 4 live subs that's many fps
    // of expensive DOM churn. requestAnimationFrame collapses bursts to
    // at most one repaint per frame. The chat-list refresh is the most
    // expensive (scans every chat), so it's also gated on whether the
    // chips actually changed shape, not just on heartbeat.
    var _renderScheduled = false;
    // Cached keys are scoped by currentChatId so chat-switches don't
    // collide (chat A with 3 sub_reports → chat B with also 3 used to
    // false-match and skip renderMessages). Include the chat id in the
    // key itself instead of resetting on every selectChat hook.
    var _lastSubReportKey = null;
    var _lastChipKey = null;
    // Track chips set + chat-id together so that the chip key for chat A
    // never matches the chip key for chat B even if their workers happen
    // to be in identical states. Same scoping rationale as above.
    function _chipKey() {
        if (typeof SubAgents === 'undefined' || !SubAgents.listAll) return '';
        if (typeof currentChatId === 'undefined' || !currentChatId) return '';
        // Phase 5: include the full subtree (depth >1) in the key so a
        // grandchild's state change triggers a strip repaint. Without this,
        // the rAF-coalesced renderer would compare only direct children and
        // miss running→stopped on a nested sub. Match the visibility filter
        // used by renderWorkersStrip (root_chat_id or direct parent_chat_id
        // for regular chats; direct + grandchildren when current is a sub).
        var isSubChat = !!(typeof chats !== 'undefined' && chats[currentChatId] && chats[currentChatId].isSubAgent);
        var _keyLin = null;
        if (!isSubChat) {
            if (typeof _subLineageSet === 'function') _keyLin = _subLineageSet(currentChatId);
            else { _keyLin = Object.create(null); _keyLin[currentChatId] = true; }
        }
        var directChildChatIds = Object.create(null);
        if (isSubChat) {
            var all0 = SubAgents.listAll();
            for (var ii = 0; ii < all0.length; ii++) {
                if (all0[ii].parent_chat_id === currentChatId) directChildChatIds[all0[ii].chat_id] = true;
            }
        }
        var rows = SubAgents.listAll()
            .filter(function(r) {
                if (isSubChat) {
                    return r.parent_chat_id === currentChatId || directChildChatIds[r.parent_chat_id];
                }
                // Same lineage-wide set as renderWorkersStrip (_subLineageSet).
                return !!_keyLin[r.root_chat_id || r.parent_chat_id] || !!_keyLin[r.parent_chat_id];
            })
            // B1: queued flag so a dequeue (state stays 'running') repaints.
            .map(function(r) { return r.agent_id + ':' + r.state + (_subIsQueued(r) ? '~q' : '') + (_subIsPaused(r) ? '~p' : '') + ':' + (r.depth || 1); });
        rows.sort();
        return currentChatId + '|' + rows.join('|');
    }
    function _subReportKey() {
        if (typeof currentChatId === 'undefined' || !currentChatId) return '';
        if (typeof chats === 'undefined' || !chats[currentChatId]) return '';
        var msgs = chats[currentChatId].messages || [];
        // Key over every sub_report card's identity + stored status + progress
        // length + (for non-terminal cards) the LIVE registry state. This makes
        // renderMessages re-run when: a card is added, progress streams in, the
        // stored status changes, or a running card's live state transitions
        // (running -> sleeping/stopped/done). tool_calls_used is deliberately
        // EXCLUDED so heartbeat ticks don't trigger a full message repaint —
        // the spinner animates via CSS, no re-render needed.
        var parts = [currentChatId];
        for (var i = 0; i < msgs.length; i++) {
            var m = msgs[i];
            if (!m || m.role !== 'sub_report') continue;
            var st = (m.report && m.report.status) || 'partial';
            var prog = Array.isArray(m.progress) ? m.progress.length : 0;
            // Include archived-phase count (+ trim counter) so a wake —
            // which moves progress into msg.phases and resets the stream —
            // changes the key and triggers a repaint even when the lengths
            // above happen to collide with the pre-wake values.
            var phn = Array.isArray(m.phases) ? m.phases.length : 0;
            var live = '';
            if ((st === 'running' || st === 'partial')
                && m.subAgentId && typeof SubAgents !== 'undefined' && SubAgents.getById) {
                var r = SubAgents.getById(m.subAgentId);
                // ACTIVITY: phase/tool changes must repaint the running card's
                // icon slot ('' suffix on legacy records keeps old keys stable).
                if (r) live = r.state + ':' + _subActivityKey(r);
            }
            parts.push((m.subAgentId || '') + ':' + st + ':' + prog + ':' + (m.progressDropped | 0) + ':' + phn + ':' + ((m.phasesDropped | 0)) + ':' + live + ':' + _subParentHistoryKey(m));
        }
        return parts.join('|');
    }
    function _doRender() {
        _renderScheduled = false;
        try { if (typeof syncDormantProgressCard === 'function') syncDormantProgressCard(); } catch (e) {}
        // Only repaint the Workers strip when chip shape/state actually
        // changed. Heartbeat ticks (tool_calls_used++, last_activity_at)
        // fire the registry listener constantly, and rebuilding the
        // <button> innerHTML on every tick restarts the `worker-pulse`
        // CSS animation on running dots, making them visibly stutter.
        // Note: the title attribute carries tool-call counters that DO
        // change between repaints; that's fine — hovering a chip mid-
        // animation is rare, and stuttering animations are the more
        // visible regression.
        try {
            var key = _chipKey();
            if (key !== _lastChipKey) {
                _lastChipKey = key;
                renderWorkersStrip();
                if (typeof renderChatList === 'function') renderChatList();
            } else {
                // Worker set + states unchanged (a heartbeat tick: tool counter
                // ticked or context grew) — refresh only the live metrics so the
                // cards' pulse/circle animations don't restart on every tick.
                updateSidebarWorkerMetrics();
            }
        } catch (_) {}
        // PAUSE-SUBS: the chat toolbar's Pause/Resume derive reads the live
        // sub set (app/020 _chatHasLiveSubAgents) — re-derive on every
        // registry change (idempotent class/label writes).
        try { if (typeof syncChatControlsUI === 'function' && typeof currentChatId !== 'undefined' && currentChatId) syncChatControlsUI(currentChatId); } catch (_) {}
        // Re-render messages only when a sub_report was actually appended
        // to the active chat — not on every registry tick. Key includes
        // chat id so chat-switches between chats with equal sub_report
        // counts still trigger a repaint.
        try {
            var sk = _subReportKey();
            if (sk !== _lastSubReportKey) {
                _lastSubReportKey = sk;
                if (typeof renderMessages === 'function') renderMessages();
            }
        } catch (_) {}
        // Self card in a sub-agent chat's right sidebar — internally
        // change-keyed (no-op on pure heartbeat ticks).
        try { updateSubAgentSelfCard(); } catch (_) {}
        // Heartbeat ticks the change-key above deliberately ignores (tool
        // counter / ctx growth) still update the self card's live numbers —
        // patched in place, no repaint (mirrors updateSidebarWorkerMetrics).
        try { _updateSelfCardMetrics(); } catch (_) {}
    }
    function onChange() {
        if (_renderScheduled) return;
        _renderScheduled = true;
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(_doRender);
        } else {
            setTimeout(_doRender, 16);
        }
    }

    // Delegated click listener for [data-sub-agent-reveal] elements
    // (Workers strip chips and sub_report "open transcript" links).
    // Replaces the prior inline onclick handlers — escapeHtml does NOT
    // escape single quotes, which made the inline form an XSS surface
    // if any agent_id ever contained one.
    if (typeof document !== 'undefined') {
        _handleSubAgentUiClick = function(evt) {
            // −/+ string-collapse toggles inside sub-report panels carry
            // data-sub-collapse (stable pref key) + data-sub-collapse-id
            // (stable DOM id). Toggle via the shared toggleJsonCollapse,
            // then record the new state so the next repaint re-renders the
            // panel exactly as the user left it.
            var colEl = (evt.target && evt.target.getAttribute) ? evt.target : null;
            var colKey = colEl ? colEl.getAttribute('data-sub-collapse') : null;
            if (colKey) {
                var colId = colEl.getAttribute('data-sub-collapse-id');
                if (colId && typeof toggleJsonCollapse === 'function') {
                    toggleJsonCollapse(colId, evt);
                    var expandedEl = document.getElementById(colId);
                    // toggleJsonCollapse re-shows with display:'inline',
                    // which pins the markdown variant (.sub-md, block
                    // content) inline next to the toggle and defeats the
                    // collapsed preview's inline-block ellipsis. Restore ''
                    // on whichever element it just re-showed so the
                    // stylesheet display rules (24-sub-agents.css) apply.
                    if (expandedEl && expandedEl.classList && expandedEl.classList.contains('sub-md')) {
                        if (expandedEl.style.display !== 'none') {
                            expandedEl.style.display = '';
                        } else {
                            var collapsedEl = document.getElementById(colId + '-collapsed');
                            if (collapsedEl && collapsedEl.style.display !== 'none') collapsedEl.style.display = '';
                        }
                    }
                    _subPanelPref['str:' + colKey] = !!(expandedEl && expandedEl.style.display === 'none');
                }
                return;
            }
            var hitEl = evt.target;
            while (hitEl && hitEl !== document) {
                if (hitEl.getAttribute) {
                    // Worker card click -> toggle its inline progress panel
                    // (update_action_state tasks). Checked before the reveal
                    // branch; the "open chat" link inside the panel carries
                    // data-sub-agent-reveal and falls through to it.
                    var wkToggle = hitEl.getAttribute('data-worker-toggle');
                    if (wkToggle) {
                        toggleWorkerProgress(wkToggle, hitEl);
                        evt.preventDefault();
                        return;
                    }
                    // "Chat view" link inside an expanded worker card —
                    // opens the sub's inline chat card in the global modal.
                    // REPORT-CHEVRON: report card expand/collapse.
                    if (hitEl.getAttribute('data-sub-notice-toggle')) {
                        // Let text selection in the headline stand.
                        var _sel = (typeof window !== 'undefined' && window.getSelection) ? window.getSelection() : null;
                        if (hitEl.tagName === 'BUTTON' || !_sel || !String(_sel).length) {
                            if (_toggleSubNoticeExpand(hitEl)) evt.preventDefault();
                        }
                        return;
                    }
                    var wkModal = hitEl.getAttribute('data-worker-modal');
                    if (wkModal) {
                        openWorkerChatModal(wkModal);
                        evt.preventDefault();
                        return;
                    }
                    // data-sub-agent-reveal carries an agent_id (resolved
                    // via registry); data-sub-chat-id carries a direct
                    // chat id (used for sub_report links so they keep
                    // working after the registry GCs the settled record).
                    var aid = hitEl.getAttribute('data-sub-agent-reveal');
                    var cid = hitEl.getAttribute('data-sub-chat-id');
                    if (aid || cid) {
                        revealSubAgentChat(aid || cid);
                        // A reveal clicked INSIDE the worker chat-view modal
                        // (the card's own "open chat" button) navigates the
                        // chat BEHIND the overlay — close the modal so the
                        // user actually sees the chat they asked for.
                        var _ovl = document.getElementById('modal-overlay');
                        if (_ovl && _ovl.classList.contains('worker-chat-modal') && _ovl.contains(hitEl) && typeof closeModal === 'function') {
                            closeModal();
                        }
                        evt.preventDefault();
                        return;
                    }
                    // "Go to parent chat" button on the sub-agent self card
                    // in the right sidebar (see updateSubAgentSelfCard above).
                    // Routes via selectChat so the chat list expands / scrolls
                    // / etc. just like a normal click on the sidebar row.
                    var openParent = hitEl.getAttribute('data-open-parent-chat-id');
                    if (openParent) {
                        if (typeof selectChat === 'function') {
                            try { selectChat(openParent); } catch (_) { /* ignore */ }
                        }
                        evt.preventDefault();
                        return;
                    }
                }
                hitEl = hitEl.parentNode;
            }
        };
        document.addEventListener('click', _handleSubAgentUiClick);
        // Record the user's open/collapse choice for sub-report cards so the
        // next repaint honors it. Listen for the native 'toggle' event in the
        // CAPTURE phase (toggle does not bubble) — it fires for EVERY way a
        // <details> can flip: mouse click on the summary AND keyboard
        // (Enter/Space on the focused summary), which the old click+setTimeout
        // recorder missed, so keyboard collapses were forgotten and the next
        // progress repaint snapped the card back open. This listener is the
        // SINGLE recorder (the click-path heuristic was removed — it had no
        // other side effects) so prefs can't be double-recorded.
        // Chrome also fires 'toggle' when a <details open> is inserted via
        // innerHTML (every repaint!), so compare against the data-rendered-open
        // stamp renderSubReport writes and ignore render echoes; only a state
        // that DIFFERS from what was rendered is a real user choice.
        document.addEventListener('toggle', function(evt) {
            var det = evt.target;
            if (!det || !det.getAttribute) return;
            var prefKey = det.getAttribute('data-sub-report-toggle');
            if (!prefKey) return;
            var isOpen = !!det.open;
            var rendered = det.getAttribute('data-rendered-open');
            if (rendered !== null && ((rendered === '1') === isOpen)) return; // render echo
            det.setAttribute('data-rendered-open', isOpen ? '1' : '0');
            _subReportOpenPref[prefKey] = isOpen;
        }, true);
    }
    if (typeof SubAgents !== 'undefined' && SubAgents.addListener) {
        SubAgents.addListener(onChange);
    } else if (typeof window !== 'undefined') {
        // Defer until SubAgents shows up. If a sub_agent record is created
        // BEFORE the listener attaches (e.g. file ordering accidentally
        // loaded the UI module after a quick agent loop has already spawned
        // a sub), we'd miss the initial state-change notify and the chip
        // would not appear until the sub's next state transition — which
        // is usually `stopped`. That precisely matches a long-standing
        // complaint that running subs are invisible. After the late
        // attach, kick a one-shot onChange() so we pick up anything that
        // already exists in the registry.
        var tries = 0;
        var iv = setInterval(function() {
            if (typeof SubAgents !== 'undefined' && SubAgents.addListener) {
                SubAgents.addListener(onChange);
                clearInterval(iv);
                try { onChange(); } catch (_) {}
            } else if (++tries > 50) {
                clearInterval(iv);
            }
        }, 100);
    }
    // Initial paint after a tick so the DOM is ready and currentChatId is set.
    if (typeof window !== 'undefined') {
        setTimeout(function() {
            try { renderWorkersStrip(); } catch (_) {}
            try { updateSubAgentSelfCard(); } catch (_) {}
        }, 0);
    }
})();
