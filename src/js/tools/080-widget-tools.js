// HTML WIDGET TOOL - Display interactive widgets inline
// =============================================

// html_widget action=patch: replace the innerHTML of every [data-slot=name]
// in the stored HTML. Fragments go through <template> (keeps <style>/<script>
// in place); full documents through DOMParser. Unknown slot names fail closed.
function widgetSlotNames(html) {
    var names = [], re = /data-slot\s*=\s*["']([^"']+)["']/g, m;
    while ((m = re.exec(String(html || '')))) if (names.indexOf(m[1]) === -1) names.push(m[1]);
    return names;
}
function widgetApplySlotsToHtml(html, slots) {
    var full = /<!doctype|<html[\s>]/i.test(html);
    var root, serialize;
    if (full) {
        var doc = new DOMParser().parseFromString(html, 'text/html');
        root = doc;
        serialize = function() { return (/<!doctype/i.test(html) ? '<!DOCTYPE html>\n' : '') + doc.documentElement.outerHTML; };
    } else {
        var tpl = document.createElement('template');
        tpl.innerHTML = html;
        root = tpl.content;
        serialize = function() { return tpl.innerHTML; };
    }
    // Order-independent (nested slots): resolve EVERY name against the BASE
    // html first, then write only the outermost targets. An element nested
    // inside another targeted slot is replaced by that outer slot's content,
    // so it is skipped and its name reported in overridden_slots (never a
    // false SLOT_NOT_FOUND, never a silent overwrite, whatever the key order).
    var names = Object.keys(slots), missing = [], targets = [];
    names.forEach(function(name) {
        var els = root.querySelectorAll('[data-slot="' + String(name).replace(/["\\]/g, '\\$&') + '"]');
        if (!els.length) { missing.push(name); return; }
        for (var i = 0; i < els.length; i++) targets.push({ name: name, el: els[i] });
    });
    if (missing.length) return { success: false, code: 'SLOT_NOT_FOUND', error: 'No [data-slot] element for: ' + missing.join(', '), available_slots: widgetSlotNames(html) };
    // Decide nesting on the untouched base tree BEFORE any write (a write
    // detaches the outer slot's old descendants).
    targets.forEach(function(t) { t.nested = targets.some(function(o) { return o.el !== t.el && o.el.contains(t.el); }); });
    var appliedNames = {};
    targets.forEach(function(t) {
        if (t.nested) return;
        t.el.innerHTML = String(slots[t.name] == null ? '' : slots[t.name]);
        appliedNames[t.name] = true;
    });
    var applied = {}, overridden = [];
    names.forEach(function(name) { if (appliedNames[name]) applied[name] = slots[name]; else overridden.push(name); });
    var out = { success: true, html: serialize(), applied_slots: applied };
    if (overridden.length) out.overridden_slots = overridden;
    return out;
}

async function executeHtmlWidget(args, messageIndex, options) {
    options = options || {};
    // Which chat a widget save / split auto-open belongs to. An explicit
    // options.chatId always wins. A NESTED call (js_eval / skill sandbox, widget
    // bridge, or an internal tool such as get_file's download card — anything
    // carrying fromSandbox / fromWidget / parentToolCallId) must never guess from
    // the activeStreamingChatId / currentChatId globals: with a sub-agent running
    // alongside a foreground chat those name the WRONG chat, so the widget and the
    // split pane landed in that other chat. Unresolved -> fail closed below.
    // Plain top-level foreground calls keep the legacy fallback.
    var _nestedWidgetCall = !!(options.fromSandbox || options.fromWidget || options.parentToolCallId);
    var widgetChatId = options.chatId || (_nestedWidgetCall ? null
        : ((typeof activeStreamingChatId !== 'undefined' && activeStreamingChatId)
            || (typeof currentChatId !== 'undefined' ? currentChatId : null))) || null;
    if (!widgetChatId && args.action !== 'list' && args.action !== 'read' && args.action !== 'export') {
        return { success: false, code: 'CHAT_UNRESOLVED', error: 'html_widget: the calling chat could not be identified (nested call without chatId); the widget was not saved or opened to avoid attaching it to another chat.' };
    }
    var chat = widgetChatId ? chats[widgetChatId] : null;
    try { await WidgetStore.init(); } catch (e) { return { success: false, code: 'STORAGE_ERROR', error: e.message }; }
    if (args.action === 'list') return { success: true, widgets: WidgetStore.list() };
    if (args.create_new && args.widget_id) return { success: false, error: 'Choose widget_id OR create_new, not both' };
    // MSG-EVICT: a cold skeleton has no messages array. Hydrate it before
    // widgetEditTarget / the msgIndex scan (both read messages); fail closed
    // on a miss rather than treating the chat as empty.
    if (chat && chat._messagesEvicted && !Array.isArray(chat.messages)) {
        if (typeof ensureChatPayloads === 'function') await ensureChatPayloads(widgetChatId);
        chat = chats[widgetChatId] || chat;
        if (!Array.isArray(chat.messages)) return { success: false, code: 'CHAT_UNAVAILABLE', error: 'Chat history could not be loaded from storage; retry.' };
    }
    var targetId = args.widget_id || (!args.create_new && widgetEditTarget(chat));
    if (args.action === 'read') {
        if (!targetId) return { success: false, error: 'widget_id is required' };
        await WidgetStore.read(targetId);
        var selected = WidgetStore.view(targetId, args.version);
        return selected ? { success: true, widget: selected, versions: WidgetStore.versions(targetId), latest_version: selected.latestVersion }
            : { success: false, code: 'WIDGET_NOT_FOUND', error: 'Widget/version not found: ' + targetId };
    }
    if (args.action === 'export') {
        // Shared exporter: tools/082-widget-export.js (same path as the header button).
        if (!targetId) return { success: false, error: 'widget_id is required' };
        try {
            var exp = await exportWidgetHtml(targetId, { version: args.version });
            var expName = widgetExportSlug(exp.stats.title) + '.html';
            var expFileId = await registerFileAsync({ blob: new Blob([exp.html], { type: 'text/html' }), name: expName, mime: 'text/html' });
            return { success: true, file_id: expFileId, file_name: expName, size_bytes: exp.stats.size_bytes, mime: 'text/html', images_embedded: exp.stats.images_embedded, source: exp.stats.source, warnings: exp.warnings };
        } catch (e) {
            return { success: false, code: 'EXPORT_FAILED', error: e.message };
        }
    }
    var livePatch = null;
    if (args.action === 'patch') {
        // Live patch: slot-level (or whole-html) edit of an EXISTING widget that
        // commits a normal new version; the split pane applies slots in place.
        if (!targetId) return { success: false, error: 'widget_id is required for patch' };
        if (!Number.isInteger(args.expected_version)) return { success: false, code: 'VERSION_REQUIRED', error: 'patch requires expected_version (read the widget first).' };
        var hasSlots = args.slots && typeof args.slots === 'object' && !Array.isArray(args.slots) && Object.keys(args.slots).length > 0;
        if (!hasSlots && (typeof args.html !== 'string' || !args.html)) return { success: false, error: 'patch needs html or slots:{name: html}' };
        await WidgetStore.read(targetId);
        var base = WidgetStore.view(targetId, args.expected_version);
        if (!base || typeof base.html !== 'string') return { success: false, code: 'WIDGET_NOT_FOUND', error: 'Widget/version not found: ' + targetId + ' v' + args.expected_version };
        if (hasSlots) {
            var patched = widgetApplySlotsToHtml(base.html, args.slots);
            if (!patched.success) return Object.assign(patched, { widget_id: targetId });
            args = Object.assign({}, args, { html: patched.html });
            // Only the slots that actually landed (outer wins over nested):
            // the pane's in-place apply then matches the stored html exactly.
            livePatch = { slots: patched.applied_slots, baseContentVersion: base.contentVersion, overridden: patched.overridden_slots };
        }
        args = Object.assign({}, args, { action: 'save' });
    }
    if (args.action && args.action !== 'save') return { success: false, error: 'Unknown widget action' };
    if (!args.html || typeof args.html !== 'string') return { success: false, error: 'html content is required' };
    if (!chat) return { success: false, error: 'No active chat' };
    var previous = targetId ? WidgetStore.view(targetId) : null;
    if (targetId && !previous) {
        await WidgetStore.read(targetId);
        previous = WidgetStore.view(targetId);
        if (!previous) return { success: false, code: 'WIDGET_NOT_FOUND', error: 'Widget not found: ' + targetId };
    }
    if (targetId && !Number.isInteger(args.expected_version)) return { success: false, code: 'VERSION_REQUIRED', error: 'Read this widget then supply expected_version to avoid overwriting concurrent edits.', widget_id: targetId, latest_version: previous.latestVersion };
    previous = targetId ? (WidgetStore.view(targetId, args.expected_version) || previous) : previous;
    var title = args.title || previous && previous.title || 'Widget';
    var html = args.html;
    var height = args.height || previous && previous.height || '400px';
    var width = args.width || previous && previous.width || '400px';
    var toolResultMsgIndex = -1;
    var widgetToolCallId = options && options.toolCallId;
    // Eager-render path: when html_widget is invoked via executeTool from INSIDE a
    // sandbox (js_eval / skill tool / widget bridge), html_widget has no
    // placeholder of its own — the OUTER js_eval owns the tool_result slot, and
    // `options.toolCallId` is either absent (page DOM sandbox path) or a synthetic
    // exec-tool id with no message (SW/offscreen path). Resolve to the PARENT
    // tool's result slot so the renderer mounts the widget alongside that result —
    // the exact same contract executeDisplay uses. Without this the widget's
    // msgIndex falls through to chat.messages.length, getWidgetHtmlForMessage
    // filters it to zero, and the call returns success+widgetId but the widget
    // never mounts (a follow-up take_screenshot fails with "Widget not found").
    // Top-level html_widget calls (no fromSandbox) keep their own-result behavior.
    var fromSandbox = !!(options && options.fromSandbox);
    var parentToolCallId = options && options.parentToolCallId;
    var resolveToolCallId = (fromSandbox && parentToolCallId)
        ? parentToolCallId
        : widgetToolCallId;
    if (chat && chat.messages && resolveToolCallId) {
        for (var ti = chat.messages.length - 1; ti >= 0; ti--) {
            var tim = chat.messages[ti];
            if (tim.role === 'tool' && tim.tool_call_id === resolveToolCallId) {
                toolResultMsgIndex = ti;
                break;
            }
        }
    }
    // Fallback for callers without a toolCallId or in code paths where the
    // placeholder hasn't been seeded yet — matches the pre-atomic-placeholder
    // behavior (push at end-of-array).
    if (toolResultMsgIndex === -1) {
        toolResultMsgIndex = chat ? chat.messages.length : -1;
    }
    
    var operationId = await widgetOperationId(args, options, { targetId: targetId, data: { title: title, html: html, height: height, width: width } });
    var widgetId = targetId || await widgetIdForOperation(operationId);
    var committed;
    // Note the slot patch BEFORE commit: commit -> project() ->
    // refreshWidgetVersionViews -> splitViewApplyUpdate runs synchronously
    // inside commit, so the pane must already know the patch (keyed to the
    // expected new version AND bound to the exact html this commit stores, so a
    // concurrent writer's same-numbered version never gets our slots) to apply
    // it in place instead of reloading.
    var livePatchVersion = livePatch ? args.expected_version + 1 : null;
    var settlePatch = function(ok) { if (livePatch && typeof splitViewSettleSlotPatch === 'function') splitViewSettleSlotPatch(widgetId, livePatchVersion, ok); };
    if (livePatch && typeof splitViewNoteSlotPatch === 'function') splitViewNoteSlotPatch(widgetId, livePatch.baseContentVersion, livePatchVersion, livePatch.slots, html);
    try {
        committed = await WidgetStore.commit(widgetId, { title: title, html: html, height: height, width: width },
            targetId ? args.expected_version : 0, operationId,
            { createdAt: Date.now(), msgIndex: toolResultMsgIndex, chatId: widgetChatId });
    } catch (e) { settlePatch(false); return { success: false, code: 'STORAGE_ERROR', error: e.message }; }
    settlePatch(!!(committed && committed.success && !committed.deduplicated && committed.version === livePatchVersion));
    if (!committed.success) return committed.code === 'VERSION_CONFLICT' ? widgetConflictRebasePayload(widgetId, committed) : committed;
    // The eviction sweep copies on evict: re-read the live chat after the await.
    chat = chats[widgetChatId] || chat;
    var widget = WidgetStore.view(widgetId);
    // A revision never relocates the original card or inserts a foreign one.
    if (!targetId) {
        if (!chat.widgets) chat.widgets = [];
        if (!chat.widgets.some(function(w) { return w.id === widgetId; })) chat.widgets.push(widget);
        chatWidgets[widgetChatId] = chat.widgets;
        delete chat.isTemporary;
        // A NEW widget ALWAYS auto-opens in the split pane unless the chat
        // family already shows a widget there (never replace it). A previous
        // user close does not suppress this.
        if (widgetChatId && typeof openSplitViewForWidget === 'function' && !widgetSplitPaneBusy(widgetChatId)) {
            try { openSplitViewForWidget(widgetId, widgetChatId, { openedBy: 'agent' }); } catch (e) {}
        }
    }
    // PER-TURN RENDER: create AND edit render at THIS turn of the ISSUING chat
    // (cross-chat edits included), pinned to the committed version. A replayed
    // (deduplicated) operation already rendered on its first run.
    var widgetRender = committed.deduplicated ? null
        : recordWidgetRender(widgetChatId, widgetId, committed.version, Object.assign({}, options, { msgIndex: toolResultMsgIndex }));
    WidgetStore.project(widgetId);
    // Compatibility mirrors are not the durable authority.
    if ((chat._payloadsEvicted || chat._messagesEvicted) && typeof ensureChatPayloads === 'function') await ensureChatPayloads(widgetChatId);
    await saveChatsToStorage();
    // Update sidebar widget list
    renderWidgetSidebar();

    // Optional pin-at-creation: pin === 'main' (dashboard page) or 'home' (home page).
    var pinnedTo = null;
    var pinError = null;
    if (args.pin === 'main' || args.pin === 'home') {
        try {
            // addWidgetToDashboard returns the dashboard record on success and
            // undefined on its soft-fail paths (widget lookup / no-content guards).
            var pinResult = await addWidgetToDashboard(widgetId, null, args.pin);
            pinnedTo = pinResult ? args.pin : null;
            if (!pinResult) pinError = 'Pin failed: widget could not be added to the dashboard';
        } catch (e) {
            pinError = e.message;
        }
    }

    return {
        success: true,
        message: 'Widget "' + title + '" saved as version ' + committed.version + (pinnedTo ? ' and pinned to the ' + (pinnedTo === 'home' ? 'home dashboard' : 'dashboard page') : ''),
        pinned: pinnedTo,
        pin_error: pinError || undefined,
        // Normalized: `id` matches display / take_screenshot conventions.
        // `widgetId` kept for any caller still relying on it.
        id: widgetId,
        widgetId: widgetId,
        widget_id: widgetId,
        version: committed.version,
        latest_version: committed.latest_version,
        deduplicated: !!committed.deduplicated,
        // patch: nested slot names whose element was replaced by an outer slot.
        overridden_slots: livePatch && livePatch.overridden || undefined,
        _debug_hint: 'To debug this widget, use iframe_tool with widget_id="' + widgetId + '". Actions: get_visible_text (extract text), get_dom (get HTML), click (click elements), fill (fill inputs). For visual analysis, use take_screenshot tool.',
        // SW-side wrapper reads this to persist chat.widgets on its own chat
        // object. Without it, the SW's chat snapshot wipes the page-side
        // mutation on the next save and the widget is lost on reload.
        _widget_persist: widget,
        // SW mirrors this ref onto the ISSUING chat's widgetRenders.
        _widget_render: widgetRender ? Object.assign({ chatId: widgetChatId }, widgetRender) : undefined
    };
}

// VERSION_CONFLICT → rebase payload: the latest html (truncated above ~20KB),
// its slot names and a retry hint, so a concurrent editor (e.g. a sub-agent
// patching the same widget) can rebase without an extra read.
var WIDGET_CONFLICT_HTML_MAX = 20000;
function widgetConflictRebasePayload(widgetId, committed) {
    var out = Object.assign({}, committed, { widget_id: widgetId });
    var latest = null;
    try { latest = WidgetStore.view(widgetId); } catch (e) {}
    if (latest && typeof latest.html === 'string') {
        out.latest_version = latest.latestVersion || latest.version || out.latest_version;
        out.slots = typeof widgetSlotNames === 'function' ? widgetSlotNames(latest.html) : [];
        if (latest.html.length > WIDGET_CONFLICT_HTML_MAX) {
            out.html = latest.html.slice(0, WIDGET_CONFLICT_HTML_MAX);
            out.html_truncated = true;
            out.html_length = latest.html.length;
        } else {
            out.html = latest.html;
        }
    }
    out.hint = 'Another editor saved v' + out.latest_version + ' first. Rebase your change onto this html (prefer patch+slots for your section'
        + (out.html_truncated ? '; html is truncated, call html_widget action=read for the full text' : '')
        + ') and retry with expected_version=' + out.latest_version + '.';
    return out;
}

// True when the split pane of this chat family already shows a widget.
function widgetSplitPaneBusy(chatId) {
    var rec = typeof getSplitViewRecord === 'function' ? getSplitViewRecord(chatId) : null;
    return !!(rec && !rec.closed && rec.widgetId);
}

// pin_widget tool — pin/move/unpin an EXISTING widget. dashboard: 'main' | 'home' | 'none'.
// Page-side only (HEADLESS_TOOLS.pin_widget = false): dashboardWidgets + renderers live here.
async function executePinWidget(args) {
    var widgetId = args && args.widget_id;
    var target = args && args.dashboard;
    if (!widgetId) return { success: false, error: 'widget_id is required' };
    if (['main', 'home', 'none'].indexOf(target) === -1) {
        return { success: false, error: "dashboard must be 'main', 'home' or 'none'" };
    }
    var wasPinned = !!dashboardWidgets[widgetId];
    if (target === 'none') {
        if (!wasPinned) return { success: true, message: 'Widget was not pinned', pinned: null };
        await removeWidgetFromDashboard(widgetId);
        return { success: true, message: 'Widget unpinned', pinned: null };
    }
    if (!wasPinned && !getWidgetById(widgetId)) {
        return { success: false, error: 'Widget not found: ' + widgetId };
    }
    await pinWidgetTo(widgetId, target);
    if (!dashboardWidgets[widgetId]) {
        return { success: false, error: 'Failed to pin widget ' + widgetId };
    }
    return { success: true, message: 'Widget pinned to ' + (target === 'home' ? 'the home dashboard' : 'the dashboard page'), pinned: target };
}

function getWidgetsForChat(chatId) {
    var seen = new Set();
    // Lineage: a continued chat also lists the widgets of the chats it
    // continues (lineageAncestorIds, ui/120) — earlier chats first, each widget
    // keeps its own chatId (no copies, no id conflicts with the dashboard).
    var ids = (typeof lineageAncestorIds === 'function') ? lineageAncestorIds(chatId) : [chatId];
    if (ids.indexOf(chatId) < 0) ids.push(chatId);
    var all = [];
    ids.forEach(function(id) {
        ((chats[id] && chats[id].widgets) || chatWidgets[id] || []).forEach(function(w) {
            all.push(id === chatId || !w || w.chatId ? w : Object.assign({}, w, { chatId: id }));
        });
    });
    var idSet = {}; ids.forEach(function(id) { idSet[id] = true; });
    WidgetStore.list().forEach(function(w) { var saved = WidgetStore.view(w.id); if (chats[chatId] && saved && idSet[saved.chatId] && !all.some(function(old) { return old && old.id === w.id; })) all.push(saved); });
    return all.filter(function(w) {
        if (!w || seen.has(w.id)) return false;
        seen.add(w.id); return true;
    }).map(function(w) { return Object.assign({}, w, WidgetStore.view(w.id) || {}, { msgIndex: w.msgIndex, chatId: w.chatId || chatId }); });
}

function getWidgetById(widgetId) {
    var canonical = WidgetStore.view(widgetId);
    // First check in-memory cache
    var allCachedWidgets = Object.values(chatWidgets).flat();
    var found = allCachedWidgets.find(function(w) { return w.id === widgetId; });
    if (found) return Object.assign(found, canonical || {});
    
    // Fall back to searching persisted widgets in all chats
    var chatIds = Object.keys(chats);
    for (var i = 0; i < chatIds.length; i++) {
        var chat = chats[chatIds[i]];
        if (chat.widgets) {
            var widget = chat.widgets.find(function(w) { return w.id === widgetId; });
            if (widget) {
                // Populate cache
                if (!chatWidgets[chatIds[i]]) chatWidgets[chatIds[i]] = [];
                if (!chatWidgets[chatIds[i]].find(function(w) { return w.id === widgetId; })) {
                    chatWidgets[chatIds[i]] = chat.widgets;
                }
                return Object.assign(widget, canonical || {});
            }
        }
    }
    // Dashboard records live in their OWN store (dashboardWidgets, seeded by
    // loadDashboardWidgets / addWidgetToDashboard) and are a SEPARATE object from
    // the chat copy. A widget whose source chat was deleted exists ONLY here, so
    // without this fallback every getWidgetById caller (editWidgetCode:535,
    // saveWidgetCodeEdit:585, screenshotWidget:482, printWidgetFullscreen:466...)
    // reported 'Widget not found' for it. Checked LAST on purpose: while the chat
    // copy still exists its placement metadata is retained; canonical saved
    // content always overrides compatibility projections on every surface.
    if (typeof dashboardWidgets !== 'undefined' && dashboardWidgets[widgetId]) {
        return canonical ? Object.assign({}, dashboardWidgets[widgetId], canonical) : dashboardWidgets[widgetId];
    }
    return canonical;
}

// A6A3-01: the dashboard record (dashboardWidgets[id]) is a SEPARATE object from
// the chat copy, and getWidgetById returns a merged COPY for dashboard-only
// widgets, so the deactivated flag is honoured when EITHER one carries it.
function isWidgetDeactivated(widgetId) {
    var w = getWidgetById(widgetId);
    var dw = (typeof dashboardWidgets !== 'undefined') ? dashboardWidgets[widgetId] : null;
    return !!((w && w.deactivated) || (dw && dw.deactivated));
}

function toggleWidgetRunning(widgetId, event) {
    if (event) event.stopPropagation();
    // Find the widget object and check persisted deactivated state
    var widget = getWidgetById(widgetId);
    if (!widget && dashboardWidgets[widgetId]) widget = dashboardWidgets[widgetId];
    if (!widget) return;

    // A6A3-01: read + write the flag on the chat copy AND the dashboard record,
    // and persist the dashboard record too (it was never written before).
    var dw = (typeof dashboardWidgets !== 'undefined') ? dashboardWidgets[widgetId] : null;
    var isDeactivated = !!(widget.deactivated || (dw && dw.deactivated));

    // TA-11: update EVERY present widget container (inline chat card AND
    // dashboard card). Picking only the first one let a hidden inline card (the
    // chat view stays mounted while the dashboard page is shown) shadow the
    // dashboard card, which then never re-rendered or tore down on toggle.
    var containers = [document.getElementById('widget-content-' + widgetId),
        document.getElementById('dashboard-widget-content-' + widgetId)].filter(Boolean);
    // m9: older per-turn cards of the same widget are keyed '<id>--r<n>'
    // (getWidgetPlacements domKey) - toggle those too.
    if (typeof document.querySelectorAll === 'function') {
        document.querySelectorAll('.widget-inline[data-widget-id="' + widgetId + '"] .widget-content').forEach(function(c) {
            if (containers.indexOf(c) < 0) containers.push(c);
        });
    }
    function _cardVersion(container) {
        var card = typeof container.closest === 'function' ? container.closest('.widget-inline') : null;
        var v = card && card.getAttribute('data-render-version');
        return v ? Number(v) : null;
    }

    if (isDeactivated) {
        // Activate: clear deactivated flag and re-render each card
        widget.deactivated = false;
        if (dw) dw.deactivated = false;
        containers.forEach(function(container) {
            container.innerHTML = '';
            // The dashboard grid mounts via renderWidgetContent (.widget-shadow-host);
            // renderWidgetInContainer is the inline-chat renderer.
            if (String(container.id).indexOf('dashboard-widget-content-') === 0) { renderWidgetContent(dw || widget); return; }
            // m9: a version-pinned per-turn card keeps its pinned version.
            var pv = _cardVersion(container);
            if (!pv) { renderWidgetInContainer(widget, container); return; }
            var pinned = WidgetStore.view(widgetId, pv);
            var hasHtml = !!(pinned && typeof pinned.html === 'string');
            var pIframe = renderWidgetInContainer(widget, container, { version: hasHtml ? pv : undefined, pinnedVersion: pv });
            if (!hasHtml && pIframe && typeof selectWidgetRenderVersion === 'function') selectWidgetRenderVersion(pIframe, String(pv));
        });
    } else {
        // Deactivate: kill iframe and persist
        widget.deactivated = true;
        if (dw) dw.deactivated = true;
        containers.forEach(function(container) {
            // M7: the dashboard card mounts inside a .widget-shadow-host and
            // keeps a lazy IntersectionObserver - fully unmount it, or the
            // observer re-mounts the widget on the next intersect.
            if (String(container.id).indexOf('dashboard-widget-content-') === 0 && typeof unmountWidgetContainer === 'function') {
                try { unmountWidgetContainer(container); } catch (eUm) { /* fall through to the iframe teardown */ }
            }
            var iframe = container.querySelector('iframe');
            if (iframe) {
                // Release the onWidgetResize 'message' listener registered by
                // renderWidgetInContainer — every other teardown path calls
                // this; skipping it here leaked a listener per deactivation.
                if (iframe.__widgetCleanup) { try { iframe.__widgetCleanup(); } catch (e) {} }
                iframe.srcdoc = '';
                iframe.remove();
            }
            container.innerHTML = '<div style="padding: var(--space-9);color:var(--text-secondary);text-align:center;font-size:var(--text-body);">' + escapeHtml(t('Widget deactivated.')) + '</div>';
        });
    }

    // Persist deactivated state
    saveChatsToStorage();
    if (dw && typeof saveDashboardWidget === 'function') {
        Promise.resolve(saveDashboardWidget(dw, true)).catch(function() {}); // skipHistory: no revision
    }

    // Update all toggle buttons for this widget
    var buttons = document.querySelectorAll('.widget-stop-btn[data-widget-id="' + widgetId + '"]');
    buttons.forEach(function(btn) {
        btn.innerHTML = isDeactivated ? UI_ICONS.stop : UI_ICONS.play;
        btn.title = isDeactivated ? t('Deactivate Widget') : t('Activate Widget');
    });
}

// FIX4b helper: append an injected script before </body> (or at the end when
// the widget HTML has no body close tag) — shared by the thumbnail style
// shim and the full height-reporter injection below.
function _appendWidgetScript(widgetHtml, script) {
    if (widgetHtml.match(/<\/body>/i)) {
        return widgetHtml.replace(/<\/body>/i, script + '</body>');
    }
    return widgetHtml + script;
}

function renderWidgetInContainer(widget, container, options) {
    options = options || {};
    widget = WidgetStore.view(widget.id, options.version) || widget;
    var isFullscreen = options.fullscreen || false;
    // Create iframe for complete CSS and script isolation
    var iframe = document.createElement('iframe');
    iframe.className = 'widget-iframe';
    iframe.style.cssText = 'width:100%; border:none; display:block;';
    iframe.setAttribute('scrolling', 'no');

    // Chat sidebar strip (.widgets-container) and the dashboard-page Widget
    // Library (.widget-library-thumb, ui/065-widget-library.js) both want the
    // scaled, non-interactive preview.
    var isThumbnail = container.closest('.widgets-container, .widget-library-thumb') !== null;

    // Build widget HTML with bridge
    var widgetHtml = injectWidgetBridge(widget.html, widget.title, widget.id);

    if (isThumbnail) {
        // FIX4b: thumbnails are fixed-size, CSS-scaled previews — the height
        // reporter below (2 MutationObservers + a 2s interval) used to be
        // injected into them anyway and ran forever per thumbnail, for zero
        // benefit: the early thumbnail return below never attaches
        // onWidgetResize, so every report was ignored. Inject only the body
        // style normalization the reporter script used to apply.
        widgetHtml = _appendWidgetScript(widgetHtml,
            '<script>document.addEventListener("DOMContentLoaded",function(){' +
            'if(document.body){document.body.style.margin="0";document.body.style.overflow="auto";}});<\/script>');
    } else {
    // Inject a height reporter for cross-origin auto-resize via postMessage
    // (widget-sandbox.html has a unique origin, so direct DOM access won't work).
    // FIX4a: the 2s reporter interval pauses while the document is hidden
    // (panel in a background tab / minimized) and resumes — with one catch-up
    // report — on visibilitychange; _rh itself also no-ops while hidden so
    // MutationObserver-driven calls cost nothing off-screen.
    // MEMFIX-IO: additionally pauses while the iframe itself is scrolled out
    // of the top-level viewport (IntersectionObserver on documentElement —
    // see the injected observer below), so N chats x M widgets no longer keep
    // permanent 2s timers alive for off-screen iframes.
    var heightScript = '<script>(function(){' +
        'var _iv=null;var _vis=true;' +
        'function _rh(){if(document.hidden||!_vis)return;var h=document.body?document.body.scrollHeight:0;if(h>0)window.parent.postMessage({type:"widgetResize",height:h},"*");}' +
        'function _start(){if(!_iv&&_vis&&!document.hidden)_iv=setInterval(_rh,2000);}' +
        'function _stop(){if(_iv){clearInterval(_iv);_iv=null;}}' +
        'window.addEventListener("load",_rh);' +
        'if(document.body){try{new MutationObserver(_rh).observe(document.body,{childList:true,subtree:true});' +
        '}catch(e){}}document.addEventListener("DOMContentLoaded",function(){' +
        // overflow "auto" (NOT "hidden"): hidden made widget content unscrollable in any
        // fixed-height context (fullscreen/panel view, or inline when the auto-resize
        // height reporter lags/fails). With auto, no scrollbar shows when the iframe is
        // auto-resized to fit, but taller content can still scroll inside the iframe.
        'if(document.body){document.body.style.margin="0";document.body.style.overflow="auto";' +
        'try{new MutationObserver(_rh).observe(document.body,{childList:true,subtree:true});}catch(e){}_rh();}});' +
        'document.addEventListener("visibilitychange",function(){if(document.hidden){_stop();}else{_start();_rh();}});' +
        // MEMFIX-IO: pause the 2s reporter while the iframe is scrolled out of
        // view. Inside an iframe, an IntersectionObserver with root:null tracks
        // the iframe's own intersection with the TOP-LEVEL viewport (the
        // spec's cross-origin ad-visibility case), so no parent<->iframe
        // protocol is needed. display:none (collapsed widget group / node
        // parked on body during a rebuild) also reports non-intersecting.
        // 200px rootMargin resumes the reporter just before the widget scrolls
        // back in, and the resume _rh() catch-up re-syncs any height change
        // that happened while paused. try/catch guarded: if IO is unavailable
        // _vis stays true and behavior is exactly the old always-on interval.
        'try{new IntersectionObserver(function(es){var en=es[es.length-1];_vis=!!(en&&en.isIntersecting);if(_vis){_start();_rh();}else{_stop();}},{rootMargin:"200px"}).observe(document.documentElement);}catch(e){}' +
        'if(!document.hidden)_start();' +
    '})();<\/script>';
    widgetHtml = _appendWidgetScript(widgetHtml, heightScript);
    }

    container.appendChild(iframe);
    // Per-turn pinned render (getWidgetPlacements): mark BEFORE writeWidgetHtml
    // attaches the picker so the badge and picker reflect the pinned version.
    if (options.pinnedVersion) {
        iframe.dataset.pinnedWidgetVersion = String(options.pinnedVersion);
        if (options.version) iframe.dataset.selectedWidgetVersion = String(options.version);
    }
    iframe.__versionSuffix = heightScript || '';
    // Thumbnails are previews, not live renders: keep them out of the
    // widget_eval instance registry (ui/070-dashboard-ui.js writeWidgetHtml).
    writeWidgetHtml(iframe, widgetHtml, widget.id, { preview: isThumbnail });

    // Thumbnail mode: pure CSS scaled preview, no auto-resize
    if (isThumbnail) {
        iframe.style.cssText = 'position:absolute;top:0;left:0;border:none;transform:scale(0.4);transform-origin:top left;width:250%;height:250%;';
        return iframe;
    }

    // Non-thumbnail views (inline, modal, fullscreen/panel): allow the iframe
    // viewport to scroll. scrolling="no" force-hides the viewport scrollbar at the
    // HTML-attribute level, which (combined with the injected body overflow style)
    // made content taller than the iframe impossible to scroll in the panel view —
    // it only worked when the widget was opened in a new tab (raw HTML, no wrapper).
    iframe.removeAttribute('scrolling');

    // Set initial height from last known value to prevent layout shift on re-render
    if (!isFullscreen && widget.lastHeight > 0) {
        iframe.style.height = (widget.lastHeight + 2) + 'px';
    }

    bindWidgetVersionResize(iframe, widget, isFullscreen);

    // For fullscreen, fill the container
    if (isFullscreen) {
        iframe.style.height = '100%';
        iframe.style.flex = '1';
    }
    
    return iframe;
}

function bindWidgetVersionResize(iframe, widget, isFullscreen) {
    iframe.__versionFullscreen = isFullscreen;
    // Listen for height updates from the in-widget height reporter (cross-origin)
    function onWidgetResize(e) {
        if (e.source !== iframe.contentWindow) return;
        if (isFullscreen) return;
        if (e.data && e.data.type === 'widgetResize' && e.data.height > 0) {
            // Skip reports within the +2px slack of the last applied height:
            // viewport-tracking content (100vh / height:100% bodies) reports
            // back the applied iframe height on every 2s reporter tick, so an
            // unconditional re-apply would grow the iframe +2px per report
            // forever (unbounded feedback loop).
            if (widget.lastHeight > 0 && Math.abs(e.data.height - widget.lastHeight) <= 2) return;
            // +2px slack: body.scrollHeight is an integer that can round BELOW
            // the real layout height (fractional zoom), and with body
            // overflow:auto a >=1px mismatch shows a scrollbar.
            iframe.style.height = (e.data.height + 2) + 'px';
            widget.lastHeight = e.data.height;
        }
    }
    window.addEventListener('message', onWidgetResize);

    // Store cleanup function on iframe for proper resource cleanup when removed
    var _mountCleanup = iframe.__widgetCleanup;
    iframe.__widgetCleanup = function() {
        if (typeof _mountCleanup === 'function') _mountCleanup();
        window.removeEventListener('message', onWidgetResize);
    };
    
}

// Header shared by the chat fullscreen overlay (openWidgetFullscreen) and the
// split pane (renderSplitViewPane, core/082-split-view.js): icon, title, the
// controls group (the version picker mounts there via widgetVersionSlot) and
// the action buttons. surface: 'fullscreen' (default) | 'split'.
function buildWidgetViewHeaderHtml(widget, surface) {
    var split = surface === 'split';
    var isOnDash = dashboardWidgets[widget.id] ? true : false;
    var dashBtn = '<button class="widget-ctrl-btn widget-dashboard-btn' + (isOnDash ? ' on-dashboard' : '') + '" data-widget-id="' + widget.id + '" onclick="showWidgetPinMenu(\'' + widget.id + '\', event)" title="' + escapeHtml(isOnDash ? t('Pinned \u2014 click to change') : t('Pin to dashboard\u2026')) + '">' + (isOnDash ? UI_ICONS.pinFilled : UI_ICONS.pin) + '</button>';
    return '<span class="widget-icon">' + UI_ICONS.widget + '</span>' +
        '<span class="widget-title">' + escapeHtml(widget.title) + '</span>' +
        '<div class="widget-modal-controls">' +
            // data-widget-id is the hook toggleWidgetRunning's refresh loop matches
            // on ('.widget-stop-btn[data-widget-id="..."]', :276). Without it this chat
            // fullscreen twin was the only .widget-stop-btn in the app the loop could
            // not find - the dashboard expand-modal twin (ui/070-dashboard-ui.js:97)
            // has always carried it.
            '<button class="widget-ctrl-btn widget-stop-btn" data-widget-id="' + widget.id + '" onclick="toggleWidgetRunning(\'' + widget.id + '\', event);' + (split ? 'refreshSplitViewPane()' : 'closeWidgetFullscreen()') + '" title="' + escapeHtml(isWidgetDeactivated(widget.id) ? t('Activate Widget') : t('Deactivate Widget')) + '">' + (isWidgetDeactivated(widget.id) ? UI_ICONS.play : UI_ICONS.stop) + '</button>' +
            dashBtn +
            '<button class="widget-ctrl-btn" onclick="printWidgetFullscreen(\'' + widget.id + '\')" title="' + escapeHtml(t('Print')) + '">' + UI_ICONS.printer + '</button>' +
            '<button class="widget-ctrl-btn" onclick="screenshotWidget(\'' + widget.id + '\')" title="' + escapeHtml(t('Screenshot')) + '">' + UI_ICONS.camera + '</button>' +
            '<button class="widget-ctrl-btn widget-export-btn" onclick="exportWidgetHtmlDownload(\'' + widget.id + '\')" title="' + escapeHtml(t('Export HTML')) + '" aria-label="' + escapeHtml(t('Export HTML')) + '">' + UI_ICONS.download + '</button>' +
            '<button class="widget-ctrl-btn" onclick="openWidgetLink(\'' + widget.id + '\')" title="' + escapeHtml(t('Open in new tab')) + '" aria-label="' + escapeHtml(t('Open in new tab')) + '">' + UI_ICONS.externalLink + '</button>' +
            '<button class="widget-ctrl-btn widget-edit-btn" onclick="editWidgetWithAgent(\'' + widget.id + '\', event)" title="' + escapeHtml(t('Edit')) + '">' + UI_ICONS.edit + '</button>' +
            // Manual code editor (editWidgetCode -> saveWidgetCodeEdit), alongside the
            // agent-edit button. closeWidgetFullscreen() FIRST is load-bearing, not
            // cosmetic: the editor overlay is a .widget-modal-overlay at
            // --z-widget-modal (10002) while this one sits at --z-fullscreen (10003)
            // (css/00-tokens.css:174-175), so leaving it open would bury the editor
            // behind this backdrop and desync the Escape order (core/120-init.js:209-211).
            '<button class="widget-ctrl-btn widget-code-btn" onclick="closeWidgetFullscreen();editWidgetCode(\'' + widget.id + '\')" title="' + escapeHtml(t('Edit code')) + '">' + UI_ICONS.code + '</button>' +
            // Surface swap: fullscreen offers Split view; the split pane offers
            // Fullscreen instead, and its × closes the pane (closeSplitView).
            (split
                ? '<button class="widget-ctrl-btn widget-fullscreen-btn" onclick="openWidgetFullscreen(\'' + widget.id + '\', event)" title="' + escapeHtml(t('Fullscreen')) + '" aria-label="' + escapeHtml(t('Fullscreen')) + '">' + UI_ICONS.maximize + '</button>'
                : (typeof splitViewButtonHtml === 'function' ? splitViewButtonHtml(widget.id) : '')) +
            (split
                ? '<button class="widget-close-btn split-widget-close" onclick="closeSplitView()" title="' + escapeHtml(t('Close split view')) + '" aria-label="' + escapeHtml(t('Close split view')) + '">' + UI_ICONS.close + '</button>'
                : '<button class="widget-close-btn" onclick="closeWidgetFullscreen()" title="' + escapeHtml(t('Close')) + '" aria-label="' + escapeHtml(t('Close')) + '">' + UI_ICONS.close + '</button>') +
        '</div>';
}

function openWidgetFullscreen(widgetId, event, originChatId) {
    // The chat VIEW this overlay was opened from (split pane or inline in
    // #messages), read BEFORE anything closes: the widget bridge
    // (ui/070-dashboard-ui.js _widgetOwnerChatId) attributes the fullscreen
    // render's tool calls to it. Unknown (sidebar, library, programmatic) →
    // unset, so the bridge falls back to the widget record's origin chat.
    var _fsChat = originChatId || null;
    var _fsT = event && event.target;
    if (!_fsChat && _fsT && typeof _fsT.closest === 'function') {
        var _fsPane = _fsT.closest('#split-widget-pane');
        if (_fsPane) _fsChat = (_fsPane.dataset && _fsPane.dataset.chatId) || null;
        else if (_fsT.closest('#messages') && (typeof currentView === 'undefined' || currentView === 'chat')
            && typeof currentChatId !== 'undefined' && currentChatId) _fsChat = currentChatId;
    }
    if (event) {
        event.stopPropagation();
        event.preventDefault();
    }
    var widget = getWidgetById(widgetId);
    if (!widget) return;
    
    // Remove any existing fullscreen overlay first
    closeWidgetFullscreen();
    expandedWidgetId = widgetId;

    // Create fullscreen overlay
    var overlay = document.createElement('div');
    overlay.className = 'widget-fullscreen-overlay';
    overlay.id = 'widget-fullscreen-overlay';
    if (_fsChat) overlay.dataset.chatId = _fsChat;
    
    var modal = document.createElement('div');
    modal.className = 'widget-fullscreen-modal';
    
    // Header with all control icons (shared builder, also used by the split pane)
    var header = document.createElement('div');
    header.className = 'widget-fullscreen-header';
    header.innerHTML = buildWidgetViewHeaderHtml(widget, 'fullscreen');
    
    // Content
    var content = document.createElement('div');
    content.className = 'widget-fullscreen-content';
    
    modal.appendChild(header);
    modal.appendChild(content);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    
    // Render widget
    if (isWidgetDeactivated(widget.id)) {
        // NEW-T23-1: a deactivated widget (chat copy OR dashboard record - the
        // merged flag) must not mount or run its iframe in fullscreen either; show
        // the same placeholder toggleWidgetRunning (:253) and the chat re-render use.
        content.innerHTML = '<div style="padding: var(--space-9);color:var(--text-secondary);text-align:center;font-size:var(--text-body);">' + escapeHtml(t('Widget deactivated.')) + '</div>';
    } else {
        renderWidgetInContainer(widget, content, { fullscreen: true });
    }
    
    // Close on backdrop click
    overlay.addEventListener('click', function(e) {
        if (e.target === overlay) closeWidgetFullscreen();
    });
    
}

function closeWidgetFullscreen() {
    var overlay = document.getElementById('widget-fullscreen-overlay');
    if (overlay) {
        var iframe = overlay.querySelector('iframe');
        if (iframe && iframe.__widgetCleanup) { try { iframe.__widgetCleanup(); } catch (e) {} }
        overlay.remove();
    }
    expandedWidgetId = null;
}

function openWidgetLink(widgetId) {
    chrome.tabs.create({ url: chrome.runtime.getURL('app.html') + '?widget=' + encodeURIComponent(widgetId) });
}

function printWidgetFullscreen(widgetId) {
    widgetId = widgetId || expandedWidgetId;
    var widget = widgetId ? getWidgetById(widgetId) : null;
    if (!widget || !widget.html) return;
    // S0C2-02: print through the persistent app.html?widget= deep link (same API
    // as openWidgetLink). It renders in the real widget sandbox with the polyfill,
    // so widget JS/handlers run; an about:blank popup inherits the MV3 CSP and
    // only static markup printed. 120-init calls window.print() once rendered.
    chrome.tabs.create({ url: chrome.runtime.getURL('app.html') + '?widget=' + encodeURIComponent(widget.id || widgetId) + '&print=1' });
}

async function screenshotWidget(widgetId) {
    var widget = getWidgetById(widgetId);
    if (!widget || !widget.html) { showSnackbar(t('Widget not found'), 'error'); return; }
    var iframe = getWidgetIframe(widgetId);
    if (!iframe) { showSnackbar(t('Widget not visible'), 'error'); return; }

    var base64Data;
    var canAccessDOM = false;
    try { canAccessDOM = !!iframe.contentDocument; } catch(e) {}

    if (canAccessDOM) {
        var doc = iframe.contentDocument;
        var el = doc.body || doc.documentElement;
        var w = iframe.clientWidth || el.scrollWidth;
        var h = el.scrollHeight || iframe.clientHeight;
        var ratio = window.devicePixelRatio || 1;
        var opts = { width: w, height: h, pixelRatio: ratio, filter: screenshotFilter };
        if (_htiFontCache != null) opts.fontEmbedCSS = _htiFontCache;
        var svgUrl = await _htiToSvg(el, opts);
        base64Data = await svgToPng(sanitizeSvgDataUrl(svgUrl), w, h, ratio);
    } else {
        var url = chrome.runtime.getURL('app.html') + '?widget=' + encodeURIComponent(widgetId);
        // A6A2-01: a failed tab open surfaces as 'Screenshot failed', not an
        // unhandled rejection from the inline onclick.
        var tab = null;
        try { tab = await chrome.tabs.create({ url: url, active: false }); } catch (eCreate) { tab = null; }
        if (!tab) { showSnackbar(t('Screenshot failed'), 'error'); return; }
        await new Promise(function(resolve) {
            function onUpdated(tabId, info) {
                if (tabId === tab.id && info.status === 'complete') {
                    chrome.tabs.onUpdated.removeListener(onUpdated);
                    clearTimeout(fb);
                    setTimeout(resolve, 200);
                }
            }
            chrome.tabs.onUpdated.addListener(onUpdated);
            var fb = setTimeout(function() { chrome.tabs.onUpdated.removeListener(onUpdated); resolve(); }, 5000);
        });
        // A6A2-01: target the temp tab explicitly via message.targetTabId —
        // the SW requires an explicit tab for every browser action (no chat pin,
        // no active-tab fallback); the temp tab is closed on every path.
        var result;
        try {
            result = await new Promise(function(res) {
                chrome.runtime.sendMessage({ type: 'browser-action', action: 'take_screenshot', args: {}, targetTabId: tab.id },
                    function(r) { res(r || { error: (chrome.runtime.lastError && chrome.runtime.lastError.message) || 'No response' }); });
            });
        } catch (e) { result = { error: (e && e.message) || String(e) }; }
        finally { try { chrome.tabs.remove(tab.id); } catch (e2) {} }
        if (result.error) { showSnackbar(t('Screenshot failed'), 'error'); return; }
        base64Data = result.base64;
    }

    var link = document.createElement('a');
    link.href = base64Data;
    link.download = (widget.title || 'widget').replace(/[^a-zA-Z0-9_-]/g, '_') + '.png';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
}

// Edit widget code manually
function editWidgetCode(widgetId) {
    var widget = getWidgetById(widgetId);
    if (!widget) { showSnackbar(t('Widget not found'), 'error'); return; }
    
    // Create modal for editing
    var overlay = document.createElement('div');
    overlay.className = 'widget-modal-overlay';
    overlay.id = 'widget-edit-overlay';
    
    var modal = document.createElement('div');
    modal.className = 'widget-modal';
    modal.style.width = '80vw';
    modal.style.height = '80vh';
    
    var header = document.createElement('div');
    header.className = 'widget-modal-header';
    header.innerHTML = '<span class="widget-icon">' + UI_ICONS.edit + '</span>' +
        '<span class="widget-title">' + escapeHtml(t('Edit Widget: {title}', { title: widget.title })) + '</span>' +
        '<div class="widget-modal-controls">' +
            '<button class="widget-ctrl-btn primary" onclick="saveWidgetCodeEdit(\'' + widget.id + '\')" title="' + escapeHtml(t('Save')) + '">' + UI_ICONS.save + '</button>' +
            '<button class="widget-close-btn" onclick="closeWidgetCodeEdit()" title="' + escapeHtml(t('Close')) + '" aria-label="' + escapeHtml(t('Close')) + '">' + UI_ICONS.close + '</button>' +
        '</div>';
    
    var content = document.createElement('div');
    content.className = 'widget-modal-content';
    content.style.height = 'calc(100% - 50px)';
    content.innerHTML = '<textarea id="widget-code-editor" style="width:100%;height:100%;font-family:var(--font-mono);font-size:var(--text-body);padding: var(--space-6);border:none;resize:none;box-sizing:border-box;">' + escapeHtml(widget.html || '') + '</textarea>';
    
    modal.appendChild(header);
    modal.appendChild(content);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    
    var versionEditor = content.querySelector('textarea');
    versionEditor.dataset.widgetBaseVersion = String(widget.contentVersion);
    versionEditor.dataset.widgetOperationId = 'manual:' + crypto.randomUUID();
    // Focus editor
    setTimeout(function() {
        var editor = document.getElementById('widget-code-editor');
        if (editor) editor.focus();
    }, 100);
    
    // Close on backdrop click
    overlay.addEventListener('click', function(e) {
        if (e.target === overlay) closeWidgetCodeEdit();
    });
}

function closeWidgetCodeEdit() {
    var overlay = document.getElementById('widget-edit-overlay');
    if (overlay) overlay.remove();
}

async function saveWidgetCodeEdit(widgetId) {
    var editor = document.getElementById('widget-code-editor');
    if (!editor) return;
    
    var widget = getWidgetById(widgetId);
    if (!widget) { showSnackbar(t('Widget not found'), 'error'); return; }
    
    var result;
    try { result = await saveWidgetRevision(widget, editor.value, Number(editor.dataset.widgetBaseVersion), editor.dataset.widgetOperationId); }
    catch (e) { showSnackbar(t('Widget save failed: {error}', { error: e.message }), 'error'); return; }
    if (!result.success) { showSnackbar(typeof widgetSaveErrorText === 'function' ? widgetSaveErrorText(result) : result.error, 'error'); return; }
    closeWidgetCodeEdit();
    renderMessages();
    refreshVisibleDashboards();
    showSnackbar(t('Widget saved as version {version}', { version: result.version }), 'success');
}

function openWidgetModal(widgetId) {
    var widget = getWidgetById(widgetId);
    if (!widget) return;
    
    // Create modal overlay
    var overlay = document.createElement('div');
    overlay.className = 'widget-modal-overlay';
    overlay.id = 'widget-modal-overlay';
    
    var modal = document.createElement('div');
    modal.className = 'widget-modal';
    modal.style.width = widget.width === '100%' ? '80%' : widget.width;
    
    // Header
    var header = document.createElement('div');
    header.className = 'widget-modal-header';
    header.innerHTML = '<span class="widget-icon">' + UI_ICONS.widget + '</span>' +
        '<span class="widget-title">' + escapeHtml(widget.title) + '</span>' +
        '<div class="widget-modal-controls">' +
            '<button class="widget-ctrl-btn" onclick="screenshotWidget(\'' + widget.id + '\')" title="' + escapeHtml(t('Screenshot')) + '">' + UI_ICONS.camera + '</button>' +
            '<button class="widget-ctrl-btn widget-export-btn" onclick="exportWidgetHtmlDownload(\'' + widget.id + '\')" title="' + escapeHtml(t('Export HTML')) + '" aria-label="' + escapeHtml(t('Export HTML')) + '">' + UI_ICONS.download + '</button>' +
            '<button class="widget-ctrl-btn" onclick="closeWidgetModal();openWidgetFullscreen(\'' + widget.id + '\')" title="' + escapeHtml(t('Fullscreen')) + '">' + UI_ICONS.maximize + '</button>' +
            '<button class="widget-close-btn" onclick="closeWidgetModal()" title="' + escapeHtml(t('Close')) + '" aria-label="' + escapeHtml(t('Close')) + '">' + UI_ICONS.close + '</button>' +
        '</div>';
    
    // Content
    var content = document.createElement('div');
    content.className = 'widget-modal-content';
    content.style.height = widget.height || '300px';
    
    modal.appendChild(header);
    modal.appendChild(content);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    
    // Render widget
    renderWidgetInContainer(widget, content);
    
    // Close on backdrop click
    overlay.addEventListener('click', function(e) {
        if (e.target === overlay) closeWidgetModal();
    });
}

function closeWidgetModal() {
    var overlay = document.getElementById('widget-modal-overlay');
    if (overlay) {
        var iframe = overlay.querySelector('iframe');
        if (iframe && iframe.__widgetCleanup) { try { iframe.__widgetCleanup(); } catch (e) {} }
        overlay.remove();
    }
}

function renderWidgetSidebar() {
    var widgets = getSidebarWidgets();
    var container = document.getElementById('widget-sidebar-list');
    if (!container) return;
    
    if (widgets.length === 0) {
        container.innerHTML = '<div class="widget-sidebar-empty">' + escapeHtml(t('No widgets yet')) + '</div>';
        return;
    }
    
    var html = '';
    widgets.forEach(function(widget) {
        // Split view toggle (core/082-split-view.js) replaces the former
        // pin-to-dashboard button; keep in sync with renderVersionSidebar
        // (ui/120-ui-utils.js).
        var splitBtnHtml = typeof splitViewButtonHtml === 'function' ? splitViewButtonHtml(widget.id, 'widget-sidebar-btn') : '';
        html += '<div class="widget-sidebar-item" role="button" tabindex="0" data-kbd-click onclick="scrollToWidget(\'' + widget.id + '\')">' +
            '<span class="widget-sidebar-icon">' + UI_ICONS.widget + '</span>' +
            '<span class="widget-sidebar-title">' + escapeHtml(widget.title) + '</span>' +
            '<div class="widget-sidebar-actions">' +
            '<button class="widget-sidebar-btn" onclick="event.stopPropagation();showWidgetInPanel(\'' + widget.id + '\')" title="' + t('Open in new tab') + '">' + UI_ICONS.externalLink + '</button>' +
            splitBtnHtml +
            '<button class="widget-sidebar-btn" onclick="event.stopPropagation();openWidgetFullscreen(\'' + widget.id + '\')" title="' + t('Fullscreen') + '">' + UI_ICONS.maximize + '</button>' +
            '</div>' +
        '</div>';
    });
    
    container.innerHTML = html;
}

// NEW-V15-1: is this inline widget card actually shown on screen? False when
// it is missing or detached; inside a closed <details> (e.g. a collapsed
// "Widgets" group, ui/250-message-render.js:1194-1195), unless the path enters
// through that details' own <summary>, which stays visible; not rendered (no
// client rects, e.g. under a display:none view); or zero-size.
function _isWidgetCardShown(el) {
    if (!el || !el.isConnected) return false;
    for (var child = el, p = el.parentElement; p; child = p, p = p.parentElement) {
        if (p.tagName === 'DETAILS' && !p.open && p.querySelector(':scope > summary') !== child) return false;
    }
    if (!el.getClientRects().length) return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
}

function scrollToWidget(widgetId) {
    var widgetEl = document.getElementById('widget-' + widgetId);
    // NEW-V15-1: scroll/highlight only a card that is on screen; a hidden or
    // collapsed card used to be scrolled to + highlighted invisibly (a silent
    // no-op), so it falls back to the modal like an absent card.
    if (widgetEl && _isWidgetCardShown(widgetEl)) {
        if (typeof releaseChatFollow === 'function') releaseChatFollow(widgetEl);
        widgetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        // Briefly highlight the widget
        widgetEl.classList.add('highlight');
        setTimeout(function() {
            widgetEl.classList.remove('highlight');
        }, 1500);
    } else {
        // Widget not on screen (absent, hidden or collapsed), open modal instead
        openWidgetModal(widgetId);
    }
}

// Open a widget from a clickable ID chip in chat text (.id-mention-widget,
// emitted by decorateIdMentions in ui/250-message-render.js). scrollToWidget is
// the right default: it scrolls+highlights the inline card when that widget is
// rendered in the message list on screen, and falls back to openWidgetModal
// (:642) otherwise — e.g. an ID the user pasted from another chat, or a card
// that is hidden or inside a collapsed "Widgets" group (NEW-V15-1).
function openWidgetMention(widgetId, event) {
    if (event) {
        event.stopPropagation();
        event.preventDefault();
    }
    if (!widgetId) return;
    // Resolve FIRST: scrollToWidget -> openWidgetModal silently returns on an
    // unknown id, which would look like a dead chip. Toast instead.
    var widget = getWidgetById(widgetId);
    if (!widget) {
        if (typeof showSnackbar === 'function') showSnackbar(t('Widget {id} not found', { id: widgetId }), 'error');
        else console.warn('[openWidgetMention] widget not found: ' + widgetId);
        return;
    }
    scrollToWidget(widgetId);
}

// Edit a widget with the agent: opens a FRESH chat with the composer prefilled
// with the widget id, so the user only has to type what they want changed.
// Shared by the inline chat widget (card + fullscreen modal) and the dashboard
// widget (card + fullscreen modal).
function editWidgetWithAgent(widgetId, event) {
    if (event) {
        event.stopPropagation();
        event.preventDefault();
    }
    if (!widgetId) return;

    // The click can come from inside a modal — close any widget overlay first so
    // the chat composer is actually visible. The inline fullscreen
    // (closeWidgetFullscreen) and the dashboard fullscreen (closeExpandedWidget)
    // share #widget-fullscreen-overlay; both calls are no-ops when it is absent.
    if (typeof closeWidgetFullscreen === 'function') closeWidgetFullscreen();
    if (typeof closeExpandedWidget === 'function') closeExpandedWidget();
    if (typeof closeWidgetModal === 'function') closeWidgetModal();

    // newChat() switches away from the dashboard/home/skills/settings view
    // (closeDashboardView/closeHomeView call showChatView()) and clears
    // #message-input at the end — so the prefill MUST happen after it.
    newChat();

    var input = document.getElementById('message-input');
    if (input) {
        // Newline (not a trailing space) after the colon: the user's edit request
        // starts on line 2. autoResizeTextarea below runs AFTER the value is set so
        // the textarea grows to 2 rows, and setSelectionRange puts the caret there.
        input.value = 'Edit widget ' + widgetId + ':\n';
        input.dataset.widgetEditTarget = widgetId;
        if (typeof autoResizeTextarea === 'function') autoResizeTextarea(input);
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
    }
}

// Every inline placement of a widget in a chat: the creation entry
// (chat.widgets, msgIndex = creation turn) plus one per per-turn render ref
// (chat.widgetRenders, recorded by recordWidgetRender). A ref at the creation
// turn pins that card instead of adding a second one. version: the pinned
// version, or null = follow latest (legacy chats with no refs keep exactly
// today's behavior; a version pruned by MAX_WIDGET_VERSIONS falls back to
// latest). The NEWEST placement per widget owns the canonical DOM ids
// (widget-<id> / widget-content-<id>) so screenshot / iframe_tool /
// widget_eval target it; older ones get the `<id>--r<msgIndex>` suffix.
function getWidgetPlacements(chatId) {
    var chat = chats[chatId];
    var byKey = {}, list = [];
    function add(widget, msgIndex, version) {
        if (!widget || !Number.isInteger(msgIndex)) return;
        var key = widget.id + '@' + msgIndex, prev = byKey[key];
        if (prev) { if (version && (!prev.version || version > prev.version)) prev.version = version; return; }
        byKey[key] = { id: widget.id, widget: widget, msgIndex: msgIndex, version: version || null };
        list.push(byKey[key]);
    }
    getWidgetsForChat(chatId).forEach(function(w) { add(w, w.msgIndex, null); });
    var renders = (chat && chat.widgetRenders) || {};
    var messages = (chat && Array.isArray(chat.messages)) ? chat.messages : null;
    Object.keys(renders).forEach(function(k) {
        var ref = renders[k];
        if (!ref || !ref.id) return;
        var latest = WidgetStore.view(ref.id);
        if (!latest) return; // deleted widget: no card
        var idx = ref.msgIndex;
        // Indices can shift (approval rows); the tool_call_id is authoritative.
        // A ref whose tool row is gone (turn rewound/regenerated) renders nowhere.
        if (messages && ref.toolCallId && !(messages[idx] && messages[idx].tool_call_id === ref.toolCallId)) {
            idx = -1;
            for (var i = messages.length - 1; i >= 0; i--) {
                if (messages[i] && messages[i].role === 'tool' && messages[i].tool_call_id === ref.toolCallId) { idx = i; break; }
            }
            if (idx === -1) return;
        }
        var version = WidgetStore.view(ref.id, ref.version) ? Number(ref.version) : null;
        var own = list.find(function(p) { return p.id === ref.id; });
        add(own ? own.widget : Object.assign({}, latest, { msgIndex: idx }), idx, version);
    });
    var newest = {};
    list.forEach(function(p) { if (!newest[p.id] || p.msgIndex > newest[p.id].msgIndex) newest[p.id] = p; });
    list.forEach(function(p) { p.canonical = newest[p.id] === p; p.domKey = p.canonical ? p.id : p.id + '--r' + p.msgIndex; });
    return list;
}

function getWidgetHtmlForMessage(msgIndex) {
    var msgWidgets = getWidgetPlacements(currentChatId).filter(function(p) { return p.msgIndex === msgIndex; });
    
    if (msgWidgets.length === 0) return '';
    
    var html = '';
    msgWidgets.forEach(function(p) {
        var widget = Object.assign({}, p.widget, { title: (p.version && (WidgetStore.view(p.id, p.version) || {}).title) || p.widget.title });
        html += '<div class="widget-inline" id="widget-' + p.domKey + '" data-widget-id="' + widget.id + '" data-render-msg="' + p.msgIndex + '"' + (p.version ? ' data-render-version="' + p.version + '"' : '') + '>' +
            '<div class="widget-header">' +
                '<span class="widget-icon">' + UI_ICONS.widget + '</span>' +
                '<span class="widget-title">' + escapeHtml(widget.title) + '</span>' +
                '<div class="widget-controls">' +
                    (typeof splitViewButtonHtml === 'function' ? splitViewButtonHtml(widget.id) : '') +
                    '<button class="widget-ctrl-btn widget-fullscreen-btn" onclick="openWidgetFullscreen(\'' + widget.id + '\', event)" title="' + escapeHtml(t('Expand')) + '">' +
                        UI_ICONS.maximize +
                    '</button>' +
                    '<button class="widget-ctrl-btn widget-export-btn" onclick="exportWidgetHtmlDownload(\'' + widget.id + '\')" title="' + escapeHtml(t('Export HTML')) + '" aria-label="' + escapeHtml(t('Export HTML')) + '">' + UI_ICONS.download + '</button>' +
                '</div>' +
            '</div>' +
            '<div class="widget-content" id="widget-content-' + p.domKey + '"></div>' +
        '</div>';
    });
    
    return html;
}

function initializeWidgetsInView() {
    var placements = getWidgetPlacements(currentChatId);
    // Incremental renders can leave an older card holding the canonical ids
    // after a newer turn rendered the same widget: re-key mounted cards by
    // (widget, turn) so the canonical 'widget-<id>' element id is always the newest.
    var keyOf = {};
    placements.forEach(function(p) { keyOf[p.id + '@' + p.msgIndex] = p.domKey; });
    if (document.querySelectorAll) document.querySelectorAll('.widget-inline[data-render-msg]').forEach(function(el) {
        var domKey = keyOf[el.getAttribute('data-widget-id') + '@' + el.getAttribute('data-render-msg')];
        if (!domKey || el.id === 'widget-' + domKey) return;
        var content = el.querySelector('.widget-content');
        el.id = 'widget-' + domKey;
        if (content) content.id = 'widget-content-' + domKey;
    });
    placements.forEach(function(p) {
        var widget = p.widget;
        var container = document.getElementById('widget-content-' + p.domKey);
        if (container && !container.hasChildNodes()) {
            if (widget.deactivated) {
                container.innerHTML = '<div style="padding: var(--space-9);color:var(--text-secondary);text-align:center;font-size:var(--text-body);">' + escapeHtml(t('Widget deactivated.')) + '</div>';
            } else if (!p.version) {
                renderWidgetInContainer(widget, container);
            } else {
                var pinned = WidgetStore.view(p.id, p.version);
                var hasHtml = pinned && typeof pinned.html === 'string';
                var iframe = renderWidgetInContainer(widget, container, { version: hasHtml ? p.version : undefined, pinnedVersion: p.version });
                // Boot cache evicts non-latest HTML: hydrate, then swap this view.
                if (!hasHtml && iframe && typeof selectWidgetRenderVersion === 'function') selectWidgetRenderVersion(iframe, String(p.version));
            }
        }
    });
}

async function executeGetSkill(args) {
    var skillId = args.skill_id;
    var action = args.action || 'get';
    
    if (!skillId) return { success: false, error: 'skill_id is required' };
    if (typeof skillId !== 'string') return { success: false, error: 'Invalid skill ID' };
    if (!Object.prototype.hasOwnProperty.call(skills, skillId) && typeof readAgentSkill === 'function') return readAgentSkill(args);
    var skill = Object.prototype.hasOwnProperty.call(skills, skillId) && skills[skillId];
    if (!skill) return { success: false, error: 'Skill not found: ' + skillId };
    
    if (action === 'read_file') {
        var filename = args.filename;
        if (!filename) return { success: false, error: 'filename is required for read_file action' };
        var asset = await getSkillAsset(skillId, filename);
        if (!asset) return { success: false, error: 'File not found: ' + filename };
        return { success: true, filename: asset.filename, type: asset.type, content: asset.content };
    }
    
    // Default action: get skill with file list
    var assets = await getSkillAssets(skillId);
    var fileList = assets.map(function(a) { return { filename: a.filename, type: a.type }; });
    
    return { 
        success: true, 
        skill: { 
            id: skill.id, 
            title: skill.title, 
            content: skill.body, 
            tags: skill.tags || [],
            is_active: !!activeSkills[skillId]
        },
        files: fileList,
        hint: fileList.length > 0 ? 'Use get_skill with action="read_file" and filename to read specific files' : null
    };
}

// True when a Reload would rebuild + redeploy the extension from the workspace — the
// EXACT same gate _rebuildBeforeReload() (270-iframe-panel.js) checks, so this matches
// precisely the condition under which a manage_skill write to the ephemeral runtime copy
// gets silently overwritten on the next Reload. BOTH must hold: the extension-dev build
// tool is loaded (extension_build) AND a deploy folder is connected. Gating on the build
// tool first also avoids a spurious File System permission prompt for users who merely
// have a deploy folder persisted but aren't currently doing extension development. Fails
// open (returns false) on any error so a permission hiccup never hard-blocks a live edit.
async function _reloadRebuildsFromWorkspace() {
    // No in-browser build tool (extension-dev skill inactive) → a Reload never rebuilds.
    if (typeof isSkillTool !== 'function' || !isSkillTool('extension_build')) return false;
    // No connected deploy folder → nothing on disk for a rebuild to overwrite.
    if (typeof getDeployDirHandle !== 'function') return false;
    try { return !!(await getDeployDirHandle()); } catch (e) { return false; }
}

async function executeManageSkill(args) {
    var action = args.action;
    var skillId = args.skill_id;
    
    if (action === 'create') {
        // Extension-dev guard: with the deploy folder connected a created skill lives
        // only in the ephemeral runtime and is discarded on the next Reload — create it
        // in the cloned repo so the build embeds it.
        if (await _reloadRebuildsFromWorkspace()) {
            var _newId = (args.name || 'untitled-skill').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'new-skill';
            return {
                success: false,
                blocked_reason: 'extension_dev_mode',
                source_path: 'skills/' + _newId + '/',
                error: 'Blocked: the extension deploy folder is connected (extension-dev mode), so manage_skill would only create an ephemeral runtime skill that the next Reload discards. Create it in the cloned repo instead: add skills/' + _newId + '/SKILL.md (with frontmatter name + description, plus any tool *.js / *.md files) via the workspace tool (workspace write), then ask the user to click Reload. See the extension-dev skill.'
            };
        }
        var name = args.name || 'untitled-skill';
        var description = args.description || '';
        var body = args.body || '';
        var sanitizedActions = Array.isArray(args.actions)
            ? args.actions.map(sanitizeAction).filter(function(a){ return a; })
            : [];

        // Generate ID from name
        var id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        if (!id) id = 'skill-' + Date.now();
        if (skills[id]) id = id + '-' + Date.now();

        await saveSkill({
            id: id,
            name: name,
            description: description,
            body: body,
            actions: sanitizedActions,
            createdAt: Date.now(),
            updatedAt: Date.now()
        });

        // Activate the freshly created skill by default so its knowledge (and any
        // tools added afterwards) is immediately available to the agent without a
        // separate activate call.
        var activated = false;
        var activateDisabled = (typeof getDisabledTools === 'function') && getDisabledTools().indexOf('manage_skill:activate') !== -1;
        if (!activateDisabled) {
            try {
                if (typeof activateSkill === 'function') {
                    var activation = await activateSkill(id);
                    activated = !!(activation && activation.success);
                }
            } catch (e) {
                console.warn('Auto-activation of created skill failed:', e);
            }
        }

        renderSkillsList();
        if (sanitizedActions.length && typeof renderAllActionPlacements === 'function') {
            renderAllActionPlacements();
        }
        return {
            success: true,
            skill_id: id,
            activated: activated,
            message: (activateDisabled
                ? 'Skill created (left inactive — Activate Skill capability is disabled): ' + name
                : 'Skill created' + (activated ? ' and activated' : '') + ': ' + name) + (sanitizedActions.length ? ' (' + sanitizedActions.length + ' action' + (sanitizedActions.length === 1 ? '' : 's') + ')' : ''),
            actions: sanitizedActions
        };
    }
    
    if (!skillId) return { success: false, error: 'skill_id is required for action: ' + action };
    var skill = skills[skillId];
    if (!skill && action !== 'create') return { success: false, error: 'Skill not found: ' + skillId };

    // Extension-dev guard (out-of-box skills): OOB skills carry an embeddedHash and their
    // canonical source lives at skills/<id>/ in the cloned extension repo. When the deploy
    // folder is connected, a manage_skill write only mutates the ephemeral runtime copy,
    // which the next Reload rebuilds over from the workspace — so block the source-mutating
    // actions and point the agent at the workspace tool. User-created live-instance skills
    // (no embeddedHash) are unaffected; activate/deactivate stay allowed (they don't touch source).
    var SKILL_SOURCE_MUTATING_ACTIONS = ['update', 'edit', 'add_file', 'update_file', 'delete_file', 'delete'];
    if (skill && skill.embeddedHash && SKILL_SOURCE_MUTATING_ACTIONS.indexOf(action) !== -1 && await _reloadRebuildsFromWorkspace()) {
        return {
            success: false,
            blocked_reason: 'oob_skill_extension_dev',
            skill_id: skillId,
            source_path: 'skills/' + skillId + '/',
            error: 'Blocked: "' + (skill.name || skillId) + '" is a built-in (out-of-box) skill and the extension deploy folder is connected (extension-dev mode). manage_skill writes only the ephemeral runtime copy, which the next Reload rebuilds over from the workspace. Edit the source instead: skills/' + skillId + '/SKILL.md (and any *.md / tool *.js files) with the workspace tool (workspace edit / write), then ask the user to click Reload. See the extension-dev skill.'
        };
    }
    
    if (action === 'update') {
        if (args.name) skill.name = args.name;
        if (args.description !== undefined) skill.description = args.description;
        if (args.body !== undefined) skill.body = args.body;
        var actionsChanged = false;
        if (Array.isArray(args.actions)) {
            var sanitized = args.actions.map(sanitizeAction).filter(function(a){ return a; });
            skill.actions = (typeof dedupeActionsByActionId === 'function')
                ? dedupeActionsByActionId(skill.name || skill.id, sanitized)
                : sanitized;
            actionsChanged = true;
        }
        skill.updatedAt = Date.now();
        skill.userModified = true;
        await saveSkill(skill);
        renderSkillsList();
        if (actionsChanged && typeof renderAllActionPlacements === 'function') {
            renderAllActionPlacements();
        }
        return {
            success: true,
            message: 'Skill updated: ' + (skill.name || skill.id),
            actions: Array.isArray(skill.actions) ? skill.actions : []
        };
    }
    
    if (action === 'edit') {
        // Search-and-replace edits on skill body or a skill file (same shape as
        // servicenow_diff_edit / workspace edit / document edit). Each edit's `find`
        // must occur exactly once in the target content; otherwise we fail safely
        // before mutating anything so the caller can disambiguate.
        var edits = args.edits;
        if (!Array.isArray(edits) || edits.length === 0) {
            return { success: false, error: 'edits array is required and must be non-empty' };
        }
        var editFilename = args.filename;
        var content;
        var assetType = null;
        if (editFilename) {
            var existingAsset = await getSkillAsset(skillId, editFilename);
            if (!existingAsset) return { success: false, error: 'File not found: ' + editFilename };
            content = existingAsset.content;
            assetType = existingAsset.type;
        } else {
            content = skill.body || '';
        }

        for (var ei = 0; ei < edits.length; ei++) {
            var edit = edits[ei];
            if (typeof edit !== 'object' || edit === null) {
                return { success: false, error: 'Edit ' + ei + ': must be an object' };
            }
            if (typeof edit.find !== 'string' || edit.find === '') {
                return { success: false, error: 'Edit ' + ei + ': find is required and must be a non-empty string' };
            }
            if (typeof edit.replace !== 'string') {
                return { success: false, error: 'Edit ' + ei + ': replace is required and must be a string' };
            }
            var idx = content.indexOf(edit.find);
            if (idx === -1) {
                return { success: false, error: 'Edit ' + ei + ': text not found: "' + edit.find.substring(0, 80) + (edit.find.length > 80 ? '…' : '') + '"' };
            }
            if (content.indexOf(edit.find, idx + 1) !== -1) {
                return { success: false, error: 'Edit ' + ei + ': text is not unique (found multiple occurrences) — add more surrounding context to disambiguate' };
            }
            content = content.substring(0, idx) + edit.replace + content.substring(idx + edit.find.length);
        }

        // Mark embedded skills as user-modified so future imports don't overwrite.
        var wasEmbedded = !!(skill.embeddedHash && !skill.userModified);

        if (editFilename) {
            await saveSkillAsset(skillId, editFilename, assetType, content);
            if (wasEmbedded) { skill.userModified = true; await saveSkill(skill); }
            // Re-parse SKILL.md frontmatter when editing it, same as add_file/update_file.
            var skillMdParsed = false;
            if (assetType === 'md' && /^skill\.md$/i.test(editFilename) && typeof parseSkillMarkdown === 'function') {
                try {
                    var parsed = parseSkillMarkdown(content, editFilename);
                    if (parsed) {
                        if (parsed.name) skill.name = parsed.name;
                        if (parsed.description) skill.description = parsed.description;
                        if (typeof parsed.body === 'string') skill.body = parsed.body;
                        if (Array.isArray(parsed.actions)) {
                            skill.actions = (typeof dedupeActionsByActionId === 'function')
                                ? dedupeActionsByActionId(skill.name || skill.id, parsed.actions)
                                : parsed.actions;
                        }
                        skill.updatedAt = Date.now();
                        skill.userModified = true;
                        await saveSkill(skill);
                        skillMdParsed = true;
                        if (typeof renderAllActionPlacements === 'function') renderAllActionPlacements();
                    }
                } catch (e) {
                    console.warn('SKILL.md frontmatter parse failed:', e);
                }
            }
            // Reload tools immediately if the edited file is a JS file on an active skill.
            if (activeSkills[skillId] && assetType === 'js') {
                await loadSkillTools(skillId);
                // H20: the SW keeps its own skillTools copy — refresh it too.
                if (typeof notifySkillToolsChanged === 'function') notifySkillToolsChanged();
            }
            renderSkillsList();
            var fileMsg = 'File edited: ' + editFilename + '. ' + edits.length + ' edit(s) applied.';
            if (activeSkills[skillId] && assetType === 'xml') {
                fileMsg += ' Deactivate and reactivate the skill to upload XML to instance.';
            }
            if (skillMdParsed) {
                fileMsg += ' SKILL.md frontmatter applied to skill record.';
            }
            return { success: true, message: fileMsg, edits_applied: edits.length, skill_md_parsed: skillMdParsed };
        } else {
            skill.body = content;
            skill.updatedAt = Date.now();
            skill.userModified = true;
            await saveSkill(skill);
            renderSkillsList();
            return {
                success: true,
                message: 'Skill edited: ' + (skill.name || skill.id) + '. ' + edits.length + ' edit(s) applied.',
                edits_applied: edits.length
            };
        }
    }

    if (action === 'add_file' || action === 'update_file') {
        var filename = args.filename;
        var content = args.file_content;
        if (!filename) return { success: false, error: 'filename is required' };
        if (content === undefined) return { success: false, error: 'file_content is required' };

        var ext = filename.split('.').pop().toLowerCase();
        if (!['xml', 'md', 'js'].includes(ext)) {
            return { success: false, error: 'File type must be .xml, .md, or .js' };
        }

        await saveSkillAsset(skillId, filename, ext, content);

        // Mark as user-modified so embedded import doesn't overwrite
        if (skill.embeddedHash && !skill.userModified) { skill.userModified = true; await saveSkill(skill); }

        // If the writer is updating SKILL.md, re-parse its frontmatter so any
        // declared actions / name / description propagate to the live skill record.
        var skillMdParsed = false;
        if (ext === 'md' && /^skill\.md$/i.test(filename) && typeof parseSkillMarkdown === 'function') {
            try {
                var parsed = parseSkillMarkdown(content, filename);
                if (parsed) {
                    if (parsed.name) skill.name = parsed.name;
                    if (parsed.description) skill.description = parsed.description;
                    if (typeof parsed.body === 'string') skill.body = parsed.body;
                    if (Array.isArray(parsed.actions)) {
                        skill.actions = (typeof dedupeActionsByActionId === 'function')
                            ? dedupeActionsByActionId(skill.name || skill.id, parsed.actions)
                            : parsed.actions;
                    }
                    skill.updatedAt = Date.now();
                    skill.userModified = true;
                    await saveSkill(skill);
                    skillMdParsed = true;
                    if (typeof renderAllActionPlacements === 'function') renderAllActionPlacements();
                    if (typeof renderSkillsList === 'function') renderSkillsList();
                }
            } catch (e) {
                // Frontmatter parse failures shouldn't block the file write
                console.warn('SKILL.md frontmatter parse failed:', e);
            }
        }

        // If skill is active and it's a JS file, reload tools immediately
        // XML files require reactivation to upload to instance
        if (activeSkills[skillId] && ext === 'js') {
            await loadSkillTools(skillId);
            // H20: the SW keeps its own skillTools copy — refresh it too.
            if (typeof notifySkillToolsChanged === 'function') notifySkillToolsChanged();
        }

        var msg = 'File ' + (action === 'add_file' ? 'added' : 'updated') + ': ' + filename;
        if (activeSkills[skillId] && ext === 'xml') {
            msg += '. Deactivate and reactivate the skill to upload XML to instance.';
        }
        if (skillMdParsed) {
            msg += '. SKILL.md frontmatter applied to skill record.';
        }

        return { success: true, message: msg, skill_md_parsed: skillMdParsed };
    }

    if (action === 'delete_file') {
        var filename = args.filename;
        if (!filename) return { success: false, error: 'filename is required' };
        var delExt = filename.split('.').pop().toLowerCase();
        await deleteSkillAsset(skillId, filename);

        // Mark as user-modified so embedded import doesn't overwrite
        if (skill.embeddedHash && !skill.userModified) { skill.userModified = true; await saveSkill(skill); }

        // Reload tools if skill is active and it was a JS file
        if (activeSkills[skillId] && delExt === 'js') {
            await loadSkillTools(skillId);
            // H20: the SW keeps its own skillTools copy — refresh it too.
            if (typeof notifySkillToolsChanged === 'function') notifySkillToolsChanged();
        }

        var msg = 'File deleted: ' + filename;
        if (activeSkills[skillId] && delExt === 'xml') {
            msg += '. Deactivate and reactivate the skill to revert XML changes.';
        }

        return { success: true, message: msg };
    }
    
    if (action === 'activate') {
        var result = await activateSkill(skillId);
        return result;
    }
    
    if (action === 'deactivate') {
        var result = await deactivateSkill(skillId);
        return result;
    }

    if (action === 'delete') {
        if (activeSkills[skillId]) { try { await deactivateSkill(skillId); } catch (e) {} }
        await deleteSkill(skillId);
        if (skills[skillId]) delete skills[skillId];
        if (typeof renderSkillsList === 'function') renderSkillsList();
        if (typeof renderAllActionPlacements === 'function') renderAllActionPlacements();
        return { success: true, message: 'Skill deleted: ' + skillId };
    }
    
    return { success: false, error: 'Unknown action: ' + action };
}
