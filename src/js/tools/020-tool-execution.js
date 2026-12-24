// =============================================================
// Image utilities — base64 compress / resize.
//
// In the page bundle, these use Image() + <canvas> + canvas.toDataURL.
// In the SW context (no DOM), they use OffscreenCanvas + createImageBitmap
// + canvas.convertToBlob and a manual base64 encode (no FileReader in SW).
// Same external contract: compressBase64Image / resizeImageIfNeeded
// return promises with the same shape.
// =============================================================

// Convert a base64 data URL (data:image/...;base64,XXXX) to a Blob.
function _b64DataUrlToBlob(dataUrl) {
    var commaIdx = dataUrl.indexOf(',');
    var meta = commaIdx >= 0 ? dataUrl.substring(0, commaIdx) : '';
    var b64 = commaIdx >= 0 ? dataUrl.substring(commaIdx + 1) : dataUrl;
    var mime = 'application/octet-stream';
    var m = meta.match(/^data:([^;]+);base64/i);
    if (m) mime = m[1];
    var binary = atob(b64);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
}

// Convert a Blob to a base64 data URL. Works without FileReader.
async function _blobToBase64DataUrl(blob) {
    var buf = await blob.arrayBuffer();
    var bytes = new Uint8Array(buf);
    // Chunked binary-string accumulation — large images blow the call stack
    // if we use String.fromCharCode.apply(null, bytes) directly.
    var binary = '';
    var CHUNK = 0x8000;
    for (var i = 0; i < bytes.length; i += CHUNK) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
    }
    return 'data:' + (blob.type || 'application/octet-stream') + ';base64,' + btoa(binary);
}


// Width-priority fit for model-bound images (screenshots, js_eval _images,
// file-store image reads). Shared by take_screenshot (060) and
// resizeImageIfNeeded below; defined HERE because this file is bundled into
// BOTH the page and the SW/offscreen worker, while 060 is page-only.
// Rules:
//   - never upscale (scale <= 1)
//   - cap width at maxWidth
//   - allow height up to 2*maxWidth so tall pages keep full-width text
//   - readability floor: never scale the width below
//     SCREENSHOT_MIN_READABLE_WIDTH (1024, or an explicitly smaller maxWidth)
//   - HARD CLAMP: the floor may leave the height unbounded, but providers
//     reject oversized images — the clamp WINS over the floor when they
//     conflict (a narrower image beats an API rejection).
// SCREENSHOT_MAX_LONG_EDGE = 3000 (was 7900): the CROSS-PROVIDER SAFE CAP.
// These tools are shared by every provider, so the cap is the most
// conservative value that works everywhere:
//   - Anthropic: 8000x8000px absolute max per image, but once a request holds
//     more than 20 image/document blocks (screenshots in history count) each
//     image must be <= 3000px on both dimensions — a 3000-7900px image that
//     was fine early in a chat started failing past the 20th image.
//   - OpenAI: images are downscaled server-side to fit 2048px anyway.
// Providers resample large images on their side, so extra pixels past this
// cap only cost bytes.
var SCREENSHOT_MIN_READABLE_WIDTH = 1024;
var SCREENSHOT_MAX_LONG_EDGE = 3000; // cross-provider safe long-edge cap
function fitScreenshotScale(w, h, maxWidth) {
    if (!w || !h) return 1;
    var maxHeight = maxWidth * 2;
    var scale = Math.min(1, maxWidth / w, maxHeight / h);
    // Floor never exceeds the explicit width cap: a caller passing a SMALL
    // max_width (deliberate token saving) keeps it; the floor only rescues
    // width crushed by the HEIGHT allowance.
    var floor = Math.min(1, Math.min(SCREENSHOT_MIN_READABLE_WIDTH, maxWidth) / w);
    var fitted = Math.max(scale, floor);
    // NEAR-1 RESAMPLE SKIP: a fractional downscale close to 1 (e.g. a 1710px
    // widget capture squeezed to the 1600px cap = 0.936x) smears small text —
    // glyphs land on fractional pixel positions and lose their hard edges —
    // for a negligible payload saving. Keep the image at native size instead.
    // The API hard clamp below still wins when the long edge is over the limit.
    if (fitted < 1 && fitted > 0.9) fitted = 1;
    var longEdge = Math.max(w, h) * fitted;
    if (longEdge > SCREENSHOT_MAX_LONG_EDGE) fitted = SCREENSHOT_MAX_LONG_EDGE / Math.max(w, h);
    return fitted;
}

// Compress a base64 image if its decoded size exceeds maxBytes.
// Re-encodes as JPEG with decreasing quality until under limit.
// Returns the original base64 if already under limit.
async function compressBase64Image(base64, maxBytes) {
    // 4.5MB default: a provider-neutral margin under the strictest per-image
    // byte limit we route to (5MB on some endpoints; others allow more). With the 3000px long-edge clamp
    // (SCREENSHOT_MAX_LONG_EDGE) larger images are rare.
    maxBytes = maxBytes || 4718592;
    var commaIdx = base64.indexOf(',');
    var b64Part = commaIdx >= 0 ? base64.substring(commaIdx + 1) : base64;
    var decodedSize = Math.floor(b64Part.length * 3 / 4);
    if (b64Part.endsWith('==')) decodedSize -= 2;
    else if (b64Part.endsWith('=')) decodedSize -= 1;
    if (decodedSize <= maxBytes) return base64;

    var blob = _b64DataUrlToBlob(base64);
    var bitmap = await createImageBitmap(blob);
    var canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    var ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();

    // Quality ladder floor raised 0.3 -> 0.55: heavy JPEG artifacts at q=0.3
    // destroyed small UI text. If q=0.55 is still over budget, shrink the
    // DIMENSIONS instead (0.8x steps at q=0.7, width floor 640px) — a moderate
    // downscale keeps text far more legible than blockier compression.
    var qualities = [0.85, 0.7, 0.55];
    var outBlob = null;
    for (var i = 0; i < qualities.length; i++) {
        outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: qualities[i] });
        if (outBlob.size <= maxBytes) break;
    }
    // Dimension steps resample ONCE from the decoded source each attempt
    // (createImageBitmap resizeQuality 'high' = Lanczos-class) — the old code
    // cascaded canvas→canvas 0.8x hops, so attempt N was resampled N times and
    // small text smeared progressively.
    var srcW = canvas.width, srcH = canvas.height;
    var attempts = 0;
    var shrink = 1;
    while (outBlob.size > maxBytes && attempts < 5 && Math.round(srcW * shrink) > 640) {
        shrink *= 0.8;
        var nw = Math.max(640, Math.round(srcW * shrink));
        var nh = Math.max(1, Math.round(srcH * (nw / srcW)));
        var next = new OffscreenCanvas(nw, nh);
        var nctx = next.getContext('2d');
        var smallBitmap = null;
        try {
            smallBitmap = await createImageBitmap(blob, { resizeWidth: nw, resizeHeight: nh, resizeQuality: 'high' });
        } catch (shrinkErr) { /* fall back to canvas scaler below */ }
        if (smallBitmap) {
            nctx.drawImage(smallBitmap, 0, 0); // 1:1 blit — no second resample
            smallBitmap.close();
        } else {
            nctx.imageSmoothingEnabled = true;
            nctx.imageSmoothingQuality = 'high';
            nctx.drawImage(canvas, 0, 0, nw, nh);
        }
        outBlob = await next.convertToBlob({ type: 'image/jpeg', quality: 0.7 });
        attempts++;
    }
    return await _blobToBase64DataUrl(outBlob);
}

// READBACK PASSTHROUGH: model-bound images (js_eval _images, get_file attach,
// file-store reads) go to the model at EXACTLY the pixels they were captured
// or stored at — NO default resample. The old default (1568 long-edge cap via
// fitScreenshotScale) pre-smeared small text with a client-side fractional
// downscale; the provider resamples server-side anyway, and does it better
// than a second client resample stacked on top. Objective evidence (Laplacian
// variance / mid-gray blur fraction on a text row of a 990x1970 DPR-2 widget
// capture): native 2x midFrac 0.319 vs 0.367 after a 0.796x 1568-cap resample
// vs 0.364 for freshly-rendered crisp text — the cap alone pushed the capture
// from crisper-than-reference to visibly smeared.
// Downscale ONLY when strictly unavoidable, always with a single UNIFORM
// scale (aspect ratio preserved) + high-quality smoothing:
//   - long edge > SCREENSHOT_MAX_LONG_EDGE (3000px, the cross-provider safe
//     cap — see its definition above)
//   - payload over 4.5MB -> compressBase64Image (JPEG quality
//     ladder, then moderate dimension steps) — unchanged
// An explicitly passed maxDim is still honored as a deliberate caller cap on
// the LONG edge (no caller passes one today).
// Returns Promise<{ base64, width, height }>. No-op if already within limits.
async function resizeImageIfNeeded(base64, maxDim) {
    // Correct the declared type from the magic bytes first (JPEG bytes in a
    // data:image/png URL -> Anthropic 400). fixDataUrlMime: tools/040-file-store.js.
    if (typeof fixDataUrlMime === 'function') base64 = fixDataUrlMime(base64);
    try {
        var blob = _b64DataUrlToBlob(base64);
        var bitmap = await createImageBitmap(blob);
        var w = bitmap.width;
        var h = bitmap.height;
        var longEdge = Math.max(w, h);
        var cap = Math.min(maxDim || SCREENSHOT_MAX_LONG_EDGE, SCREENSHOT_MAX_LONG_EDGE);
        var scale = longEdge > cap ? cap / longEdge : 1;
        if (scale >= 1) {
            bitmap.close();
            var compressed = await compressBase64Image(base64);
            return { base64: compressed, width: w, height: h };
        }
        var newW = Math.round(w * scale);
        var newH = Math.round(h * scale);
        // ONE resample, straight from the DECODED SOURCE to the final size.
        // createImageBitmap's resizeQuality:'high' is Chrome's Lanczos-class
        // scaler — measurably crisper on small text than canvas drawImage
        // (even with imageSmoothingQuality 'high'), and a single hop means no
        // stacked resample chains (never 3420→1710→1568).
        var resizedBitmap = null;
        try {
            resizedBitmap = await createImageBitmap(blob, { resizeWidth: newW, resizeHeight: newH, resizeQuality: 'high' });
        } catch (bitmapResizeErr) { /* fall back to canvas scaler below */ }
        var canvas = new OffscreenCanvas(newW, newH);
        var ctx = canvas.getContext('2d');
        if (resizedBitmap) {
            ctx.drawImage(resizedBitmap, 0, 0); // 1:1 blit — no second resample
            resizedBitmap.close();
        } else {
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(bitmap, 0, 0, newW, newH);
        }
        bitmap.close();
        var resizedBlob = await canvas.convertToBlob({ type: 'image/png' });
        var resizedDataUrl = await _blobToBase64DataUrl(resizedBlob);
        var compressed = await compressBase64Image(resizedDataUrl);
        return { base64: compressed, width: newW, height: newH };
    } catch (e) {
        return { base64: base64, width: 0, height: 0 };
    }
}

// Producer-side media-type gate for js_eval `_images` rows: a row whose
// payload is not png/jpeg/gif/webp (e.g. `data:,` from toDataURL on a 0x0
// canvas, an SVG data URL) is converted to PNG when decodable, otherwise
// dropped and reported on the tool result as `_images_rejected` so the model
// learns why — instead of persisting a row that 400s every later request.
// sanitizeModelImageUrl / convertImageDataUrlToPng: tools/040-file-store.js.
async function _validModelImageRows(rows, resultObj) {
    if (typeof sanitizeModelImageUrl !== 'function') return rows;
    var out = [], rejected = [];
    for (var i = 0; i < rows.length; i++) {
        var row = rows[i];
        var san = sanitizeModelImageUrl(row.base64);
        if (!san.ok && typeof convertImageDataUrlToPng === 'function') {
            var png = await convertImageDataUrlToPng(row.base64);
            if (png) { row.base64 = png; san = sanitizeModelImageUrl(png); }
        }
        if (san.ok) { row.base64 = san.url; out.push(row); }
        else rejected.push({ name: row.name || null, reason: san.reason });
    }
    if (rejected.length && resultObj && typeof resultObj === 'object') resultObj._images_rejected = rejected;
    return out;
}

// list_instances helper: the extension's own tabs + selfTabId (the full-tab
// app page hosting the agent UI). selfTabId: chrome.tabs.getCurrent() when
// this code runs inside that tab; null in the sidepanel; otherwise (SW /
// offscreen) the single plain app.html?mode=tab page if exactly one is open,
// else null. Never throws.
async function _liExtensionTabInfo() {
    var out = { selfTabId: null, extensionTabs: [] };
    try {
        if (typeof chrome === 'undefined' || !chrome || !chrome.tabs || !chrome.runtime || typeof chrome.runtime.getURL !== 'function') return out;
        var base = chrome.runtime.getURL('');
        var all = (typeof chrome.tabs.query === 'function') ? (await chrome.tabs.query({})) : [];
        var plain = [];
        (all || []).forEach(function(t) {
            var u = t && t.id != null ? String(t.url || t.pendingUrl || '') : '';
            if (!base || u.indexOf(base) !== 0) return;
            out.extensionTabs.push({ id: t.id, title: t.title || '', url: u, active: !!t.active, windowId: t.windowId });
            if (/app\.html\?(.*&)?mode=tab(&|$)/.test(u) && !/[?&](widget|doc|standalone)=|print/i.test(u)) plain.push(t.id);
        });
        var cur = null;
        if (typeof chrome.tabs.getCurrent === 'function') {
            try { cur = await chrome.tabs.getCurrent(); } catch (e) { cur = null; }
        }
        var inSidepanel = false;
        try { inSidepanel = typeof document !== 'undefined' && document && document.body && document.body.classList && document.body.classList.contains('sidepanel-mode'); } catch (e) {}
        if (cur && cur.id != null) out.selfTabId = cur.id;
        else if (!inSidepanel && plain.length === 1) out.selfTabId = plain[0];
    } catch (e) { /* unknown → defaults */ }
    return out;
}

// list_instances helper: every OTHER open tab (regular websites, not this
// extension's pages and not the ServiceNow tabs already listed under
// instances[].activeTabs) so browser tools can target any site by tab id.
// restricted:true marks browser-internal pages (chrome://, Web Store, other
// extensions) that Chrome does not let extensions script or capture — they can
// only be navigated away from or closed. Never throws.
async function _liOtherTabInfo(excludeIds) {
    var out = [];
    try {
        if (typeof chrome === 'undefined' || !chrome || !chrome.tabs || typeof chrome.tabs.query !== 'function') return out;
        var base = (chrome.runtime && typeof chrome.runtime.getURL === 'function') ? chrome.runtime.getURL('') : '';
        var skip = {};
        (excludeIds || []).forEach(function(id) { skip[id] = true; });
        var all = (await chrome.tabs.query({})) || [];
        all.forEach(function(t) {
            if (!t || t.id == null || skip[t.id]) return;
            var u = String(t.url || t.pendingUrl || '');
            if (base && u.indexOf(base) === 0) return;
            var row = { id: t.id, title: t.title || '', url: u, active: !!t.active, windowId: t.windowId };
            if (typeof _isBrowserInternalUrl === 'function' && _isBrowserInternalUrl(u)) row.restricted = true;
            out.push(row);
        });
    } catch (e) { /* unknown → empty */ }
    return out;
}

// continue_in_new_chat {title, summary}: the "Continue in a new chat" handoff
// turn's output channel (ui/170 HANDOFF_SUMMARY_PROMPT). The executor only
// validates and acknowledges — the page reads the call's arguments from the
// assistant tool_calls (ui/170 getHandoffResult) and creates the new chat
// itself, appending the user's messages in code. Valid only while the
// calling chat's latest non-hook user row is the handoff request
// (isSummaryRequest); anywhere else it is refused and does nothing. Rows
// flushed into the run mid-turn (injected && midRun) are skipped like hook
// rows; an idle-path injected row (no midRun) started a new run and ends it.
var CONTINUE_IN_NEW_CHAT_OUTSIDE_ERROR = 'continue_in_new_chat can only be called during a "Continue in a new chat" handoff';
function _isHandoffTurnChat(chat) {
    var ms = chat && chat.messages;
    if (!Array.isArray(ms)) return false;
    for (var i = ms.length - 1; i >= 0; i--) {
        var m = ms[i];
        if (m && m.role === 'user' && !m.isHookMessage && !(m.injected && m.midRun)) return !!m.isSummaryRequest;
    }
    return false;
}
// HANDOFF-HOLD: a sub-agent report arriving while a chat is being handed over
// must reach the NEW chat. It stays queued (and saved) during the handoff run
// and until the new chat is linked (continuedTo). If the handoff fails, the
// hold ends HANDOFF_HOLD_MS after the run and the heartbeat drain delivers it
// in the old chat. Memory only: after an SW restart there is no hold.
var HANDOFF_HOLD_MS = 30000;
var _handoffRunEndedAt = {}; // chatId -> end time of its last handoff run
function isHandoffHold(chat) {
    if (!chat || chat.isSubAgent || chat.parentChatId || chat.continuedTo || !_isHandoffTurnChat(chat)) return false;
    if (typeof runningChatIds !== 'undefined' && runningChatIds[chat.id]) return true;
    var endedAt = _handoffRunEndedAt[chat.id];
    return !!endedAt && Date.now() - endedAt < HANDOFF_HOLD_MS;
}
// Only pure notices are held; an entry carrying user input is delivered as usual.
function _isHeldHandoffEntry(chat, entry) {
    if (!entry || entry.hasUserText || (entry.sendIds && entry.sendIds.length) || (entry.images && entry.images.length)) return false;
    return isHandoffHold(chat);
}
function _noteHandoffRunEnd(chatId, chat) {
    if (_isHandoffTurnChat(chat)) _handoffRunEndedAt[chatId] = Date.now();
    else delete _handoffRunEndedAt[chatId];
}
function executeContinueInNewChat(args, options) {
    var chatId = options && options.chatId;
    var chat = chatId ? chats[chatId] : null;
    if (!chat || chat.isSubAgent || chat.parentChatId || chat.continuedTo || !_isHandoffTurnChat(chat)) {
        return { success: false, error: CONTINUE_IN_NEW_CHAT_OUTSIDE_ERROR };
    }
    var a = args || {};
    if (typeof a.title !== 'string' || !a.title.trim()) return { success: false, error: 'title is required (a short name for the new chat, at most 60 characters)' };
    if (typeof a.summary !== 'string' || !a.summary.trim()) return { success: false, error: 'summary is required (the full handoff summary, markdown)' };
    return { success: true, message: 'Handoff recorded. The app will create the new chat with this title and summary and append the user\'s messages itself. Do not repeat the summary as text; reply with at most one short sentence.' };
}

// Execute set_chat_title tool
// SW context: currentChatId is always null (page-only global). Threading the
// chatId through options lets the agent loop tell us which chat to title;
// activeStreamingChatId is the page-bundle fallback.
function executeSetChatTitle(args, options) {
    if (!args.title || typeof args.title !== 'string') {
        return { success: false, error: 'Title is required' };
    }

    var title = args.title.trim().substring(0, 60);
    if (title.length === 0) {
        return { success: false, error: 'Title cannot be empty' };
    }

    // Nested callers (sandbox / widget bridge / internal) never fall back to
    // the streaming/foreground chat — that would retitle another chat.
    var _sctNested = !!(options && (options.fromSandbox || options.fromWidget || options.parentToolCallId));
    if (!(options && options.chatId) && _sctNested) {
        return { success: false, code: 'CHAT_UNRESOLVED', error: 'set_chat_title: the calling chat could not be identified (nested call without chatId); refusing to guess a chat.' };
    }
    var targetChatId = (options && options.chatId) || activeStreamingChatId || currentChatId;
    var chat = chats[targetChatId];
    if (!chat) {
        return { success: false, error: 'No active chat' };
    }

    // FLUX-T1 (title lane): a model-set title routes through the lane in
    // BOTH realms — page: dispatchChatMeta (optimistic apply + SW persist);
    // SW: _swHandleChatMetaUpdate (worker/130 — the same handler the port
    // case uses: lane merge, rehydrate-first persist, canonical
    // 'chat-meta-changed' rebroadcast). No titleProvisional rider ⇒ the
    // winning pair CLEARS it (a model title is authoritative — the
    // auto-title hook stops re-firing). Direct write only as the legacy
    // fallback for a realm with neither entry.
    if (typeof dispatchChatMeta === 'function') {
        dispatchChatMeta(targetChatId, { title: title });
    } else if (typeof _swHandleChatMetaUpdate === 'function') {
        _swHandleChatMetaUpdate(targetChatId, { title: title, titleUpdatedAt: Math.max(Date.now(), (chat.titleUpdatedAt || 0) + 1) });
    } else {
        chat.title = title;
        delete chat.titleProvisional;
        saveChatsToStorage();
    }
    // set_chat_title is a HEADLESS tool — it normally runs in the SW where the
    // page-only UI fns (renderChatList/updateChatTitleHeader) don't exist and
    // the page's `chats` mirror is stale. Emit a sync event (mirrors
    // documentChanged / recordMutated / workspaceMutated) so the page hydrates
    // its mirror and refreshes the header + chat list IMMEDIATELY. The SW
    // broadcast bridge forwards the event to every connected panel; in a
    // page-only context the local bus fires the same handler. Falls back to
    // direct calls only if the event bus isn't available.
    if (typeof AgentEvents !== 'undefined' && AgentEvents.emit) {
        AgentEvents.emit('chatTitleChanged', { chatId: targetChatId, title: title });
    } else {
        if (typeof renderChatList === 'function') renderChatList();
        if (typeof updateChatTitleHeader === 'function') updateChatTitleHeader();
    }

    return { success: true, message: 'Chat title updated to: ' + title };
}

// ---- Answer-card hooks (set_tldr / set_links) -----------------------------
// Both tools attach a value to the final-answer assistant message of the last
// REAL (non-hook) turn. The shared helpers below keep the target search
// identical across the tools themselves, the hook gating in
// core/040-hooks-history.js + worker/020-page-stubs.js, and the page-side
// mirror handlers in app/036-agent-event-handlers-page.js. This file is in
// WORKER_SHARED_FILES, so the helpers exist in both the page and SW bundles.

// Find the final-answer span of the last REAL (non-hook) turn. Returns
// { target, lastUserIdx, endIdx } (target may be null when the turn has no
// usable answer message) or null when the chat has no real user turn.
// #9: `anchorUserIdx` (optional) is the run's OWN user-row index
// (lastUserMsgIndex in the agent loop). When it points at a real (non-hook)
// user row it wins over the backward scan, so a user message that landed AFTER
// the final answer does not move the anchor and orphan the answer ("No answer
// message found to attach tldr"). With an explicit anchor the span also ends
// before the next ORGANIC user row (injected mid-run rows — sub-agent notices,
// queued user text flushed by flushPendingInjection — carry `injected:true`
// and stay inside the span). Invalid anchors fall back to the old scan.
function findHookAnswerSpan(chat, anchorUserIdx) {
    if (!chat || !chat.messages) return null;
    var lastUserIdx = -1;
    var anchored = false;
    if (typeof anchorUserIdx === 'number' && anchorUserIdx >= 0 && anchorUserIdx < chat.messages.length) {
        var _am = chat.messages[anchorUserIdx];
        if (_am && _am.role === 'user' && !_am.isHookMessage) { lastUserIdx = anchorUserIdx; anchored = true; }
    }
    if (!anchored) {
        for (var i = chat.messages.length - 1; i >= 0; i--) {
            var m = chat.messages[i];
            if (m.role === 'user' && !m.isHookMessage) { lastUserIdx = i; break; }
        }
    }
    if (lastUserIdx === -1) return null;
    // Anchor the search span to the REAL turn: stop before the first hook
    // user message after the last real user message — prose replies to hook
    // runs must never become targets. (Anchored: also stop before the next
    // organic user row, see above.)
    var endIdx = chat.messages.length - 1;
    for (var h = lastUserIdx + 1; h < chat.messages.length; h++) {
        var _hm = chat.messages[h];
        if (_hm.role === 'user' && (_hm.isHookMessage || (anchored && !_hm.injected))) { endIdx = h - 1; break; }
    }
    // Prefer messages NOT carrying a set_tldr / set_links tool call — those
    // are usually "say nothing else" hook responses whose prose is filler.
    // (A spontaneous set_chat_title call alongside the answer text is fine —
    // still a valid target.) But see the final fallback below: when the ONLY
    // content-bearing message in the turn is the one carrying the call (the
    // "one response" pattern — final answer text + answer-card calls in the
    // SAME assistant message), that message IS the answer and must be usable.
    function carriesAnswerCardCall(am) {
        return !!(am.tool_calls && am.tool_calls.some(function(tc) {
            return tc.function && (tc.function.name === 'set_tldr' || tc.function.name === 'set_links');
        }));
    }
    var target = null;
    for (var j = endIdx; j > lastUserIdx; j--) {
        var am = chat.messages[j];
        if (am.role === 'assistant' && am.content && !am.isStreaming) {
            if (carriesAnswerCardCall(am)) continue;
            target = am; break;
        }
    }
    if (!target) {
        // Fall back to the last assistant message with any content (same
        // real-turn span, still skipping hook-carrying messages).
        for (var k = endIdx; k > lastUserIdx; k--) {
            if (chat.messages[k].role === 'assistant' && chat.messages[k].content && !carriesAnswerCardCall(chat.messages[k])) { target = chat.messages[k]; break; }
        }
    }
    if (!target) {
        // Final fallback: a content-bearing message that ITSELF carries the
        // answer-card call — the "one response" pattern where the model puts
        // its final answer text and set_tldr / set_links in the same assistant
        // message, with no other prose in the turn. Without this pass such
        // calls fail with "No answer message found to attach ..." even though
        // the answer is right there on the calling message.
        for (var f = endIdx; f > lastUserIdx; f--) {
            if (chat.messages[f].role === 'assistant' && chat.messages[f].content) { target = chat.messages[f]; break; }
        }
    }
    return { target: target, lastUserIdx: lastUserIdx, endIdx: endIdx };
}

// Just the target message — the afterResponse hook gating uses this.
function findHookAnswerTarget(chat, anchorUserIdx) {
    var span = findHookAnswerSpan(chat, anchorUserIdx);
    return (span && span.target) || null;
}

// Attach `value` to the final answer as msg[prop], clearing earlier copies in
// the same turn span so a spontaneous mid-run call followed by the
// afterResponse hook never leaves two cards on one answer (TLDR-3).
function attachAnswerCard(chat, prop, value, anchorUserIdx) {
    var span = findHookAnswerSpan(chat, anchorUserIdx);
    if (!span) return { success: false, error: 'No user turn found' };
    if (!span.target) return { success: false, error: 'No answer message found to attach ' + prop };
    for (var c = span.lastUserIdx + 1; c <= span.endIdx; c++) {
        if (chat.messages[c] !== span.target && chat.messages[c][prop]) delete chat.messages[c][prop];
    }
    span.target[prop] = value;
    return { success: true, target: span.target };
}

// Relocate an answer card (tldr/links) that a SPONTANEOUS mid-run call
// attached to an earlier assistant message of the current real-turn span onto
// the final answer target. Returns the card value when a card was found (and
// the target now carries it), null when no card exists anywhere in the span.
// Used by the afterResponse hook gating (core/040-hooks-history.js +
// worker/020-page-stubs.js): without this, a mid-run set_tldr/set_links call
// attaches to the then-last assistant message, the model keeps going, and the
// gating — which only checks the NEW final message — never sees the card and
// burns an extra hook LLM run re-asking for it (the "spontaneous call + hook
// duplicate" bug).
function relocateAnswerCard(chat, prop, anchorUserIdx) {
    var span = findHookAnswerSpan(chat, anchorUserIdx);
    if (!span || !span.target) return null;
    if (span.target[prop]) return span.target[prop];
    for (var i = span.endIdx; i > span.lastUserIdx; i--) {
        var m = chat.messages[i];
        if (m !== span.target && m[prop]) {
            span.target[prop] = m[prop];
            delete m[prop];
            return span.target[prop];
        }
    }
    return null;
}

// MSG-EVICT: set_tldr / set_links / set_caveat aimed at a cold (skeleton)
// chat — a widget executeTool or a non-running options.chatId — is hydrated
// first by the dispatcher (_hookToolColdChatId + _hydrateColdHookChat). A
// hydrate miss keeps the skeleton and the executor fails closed with a clear
// error (never writes onto, or saves, a message-less chat).
function _hookToolColdChatId(options) {
    // Nested caller without chatId: no fallback (the executor fails closed).
    var _htNested = !!(options && (options.fromSandbox || options.fromWidget || options.parentToolCallId));
    if (!(options && options.chatId) && _htNested) return null;
    var id = (options && options.chatId) || activeStreamingChatId || currentChatId;
    var c = (typeof chats !== 'undefined' && chats) ? chats[id] : null;
    if (!c || Array.isArray(c.messages) || !c._messagesEvicted) return null;
    return typeof ensureChatPayloads === 'function' ? id : null;
}
async function _hydrateColdHookChat(id) {
    try { await ensureChatPayloads(id); } catch (e) { /* never rejects; fail closed below */ }
}
function _hookChatMissingError(chat) {
    return (chat && chat._messagesEvicted && !Array.isArray(chat.messages))
        ? 'Chat history is not loaded (cold chat could not be hydrated) \u2014 nothing attached'
        : 'No active chat';
}

// Execute set_tldr tool (TLDR hook). Headless — runs in the SW. Attaches the
// TLDR to the final-answer assistant message of the last REAL (non-hook) turn.
function executeSetTldr(args, options) {
    if (!args.tldr || typeof args.tldr !== 'string') return { success: false, error: 'tldr is required' };
    var text = args.tldr.trim().substring(0, 300);
    if (!text) return { success: false, error: 'tldr cannot be empty' };
    var _stNested = !!(options && (options.fromSandbox || options.fromWidget || options.parentToolCallId));
    if (!(options && options.chatId) && _stNested) return { success: false, code: 'CHAT_UNRESOLVED', error: 'set_tldr: the calling chat could not be identified (nested call without chatId); refusing to guess a chat.' };
    var targetChatId = (options && options.chatId) || activeStreamingChatId || currentChatId;
    var chat = chats[targetChatId];
    if (!chat || !chat.messages) return { success: false, error: _hookChatMissingError(chat) };
    var attached = attachAnswerCard(chat, 'tldr', text, options && options.privateAnswer ? options.anchorUserIdx : undefined);
    if (!attached.success) return attached;
    // Success — reset the per-turn TLDR hook retry cap (mirrors how a
    // successful set_chat_title clears titleProvisional).
    if (!options || !options.privateAnswer) chat._tldrHookTries = 0;
    saveChatsToStorage();
    // Sync page mirror + re-render (mirrors chatTitleChanged pattern)
    if (typeof AgentEvents !== 'undefined' && AgentEvents.emit) {
        AgentEvents.emit('tldrChanged', { chatId: targetChatId, answerIndex: options && options.privateAnswer ? chat.messages.indexOf(attached.target) : undefined, anchor: options && options.anchorUserIdx, tldr: text });
    } else if (typeof renderMessages === 'function') {
        renderMessages();
    }
    return { success: true, message: 'TLDR set' };
}

// Normalize + sanitize a set_links payload: keep {title, url} items with an
// http(s) url (blocks javascript:/data:/vbscript: etc. — the card renders
// clickable <a href> elements from model output), dedupe by url, cap at 12.
function sanitizeHookLinks(rawLinks) {
    var links = [];
    var seen = {};
    for (var i = 0; i < rawLinks.length && links.length < 12; i++) {
        var item = rawLinks[i];
        if (!item || typeof item !== 'object') continue;
        var url = (item.url || item.href || '').toString().trim();
        if (!/^https?:\/\//i.test(url) || seen[url]) continue;
        seen[url] = true;
        var title = (item.title || item.text || item.label || url).toString().trim().substring(0, 200);
        links.push({ title: title, url: url });
    }
    return links;
}

// ---- Auto PR links (AUTOLINK-PR) -----------------------------------------
// Deterministically surface pull-request URLs on the answer LINKS card
// without burning an LLM run. Two sources feed it:
//   1. queueChatAutoLinks — called by the sub-agent registry (reportToParent,
//      core/097-sub-agent-registry.js) when a sub's report summary/data
//      carries a PR URL. Queued on the nearest NON-SUB ancestor chat — the
//      chat whose transcript (and links card) the user actually reads.
//   2. mergeChatAutoLinks' own scan of the current real-turn's
//      update_action_state tool calls: a `pr_opened` progress card whose
//      output/label mentions a PR URL. Args are read from chat.messages
//      (SW-owned) because update_action_state itself executes on the page
//      (HEADLESS_TOOLS.update_action_state = false) — same pattern as the
//      chat-progress hook walk in worker/020-page-stubs.js.
// Both are merged (deduped, capped at 12) into the final answer's links card
// by executeAfterResponseHooks (worker/020-page-stubs.js) — deliberately
// OUTSIDE the autoLinks/isBackground gating, since no LLM run is involved.

// Extract normalized GitHub(-Enterprise) pull-request URLs from free text.
// Matches are cut at the /pull/<n> root (deep links like /pull/7/files
// collapse to the PR) and trailing punctuation is stripped.
function extractPrUrls(text) {
    if (!text) return [];
    var out = [], seen = {}, m;
    var re = /https?:\/\/[^\s<>"'()\[\]]+\/pull\/\d+/g;
    var s = String(text);
    while ((m = re.exec(s))) {
        var url = m[0].replace(/[.,;:!?]+$/, '');
        if (!seen[url]) { seen[url] = true; out.push(url); }
    }
    return out;
}

function _prLinkTitle(url) {
    var m = url.match(/([^\/]+)\/([^\/]+)\/pull\/(\d+)$/);
    return m ? ('PR #' + m[3] + ' \u2014 ' + m[1] + '/' + m[2]) : url;
}

// Walk a sub-agent chat up to the nearest non-sub ancestor (hop cap guards
// against a corrupted parent cycle). Returns null when no such chat exists.
function _autoLinkTargetChat(chat) {
    var hops = 0;
    while (chat && chat.isSubAgent && chat.parentChatId && typeof chats !== 'undefined'
           && chats[chat.parentChatId] && hops < 10) {
        chat = chats[chat.parentChatId];
        hops++;
    }
    return (chat && !chat.isSubAgent) ? chat : null;
}

// Queue PR urls for delivery onto `chat`'s (or its nearest non-sub
// ancestor's) next answer links card. Deduped, queue capped at 12.
function queueChatAutoLinks(chat, urls) {
    chat = _autoLinkTargetChat(chat);
    if (!chat || !urls || !urls.length) return false;
    if (!Array.isArray(chat.autoLinkQueue)) chat.autoLinkQueue = [];
    var queued = false;
    for (var i = 0; i < urls.length && chat.autoLinkQueue.length < 12; i++) {
        var url = urls[i];
        if (!/^https?:\/\//i.test(url)) continue;
        var dup = chat.autoLinkQueue.some(function(l) { return l && l.url === url; });
        if (!dup) { chat.autoLinkQueue.push({ title: _prLinkTitle(url), url: url }); queued = true; }
    }
    return queued;
}

// Merge queued auto links + current-turn pr_opened URLs into the final
// answer's links card. Returns true when the card changed (caller emits
// linksChanged + persists). The queue is retained when no answer target
// exists yet — delivered at the end of the next run instead.
function mergeChatAutoLinks(chat) {
    if (!chat || !chat.messages) return false;
    var pending = Array.isArray(chat.autoLinkQueue) ? chat.autoLinkQueue.slice() : [];
    var span = findHookAnswerSpan(chat);
    if (span) {
        // Scan the whole tail from the last REAL user message (deliberately
        // past span.endIdx: the finalize-progress hook run — where pr_opened
        // is most often set — lives AFTER the hook boundary).
        for (var i = span.lastUserIdx + 1; i < chat.messages.length; i++) {
            var am = chat.messages[i];
            if (!am || am.role !== 'assistant' || !Array.isArray(am.tool_calls)) continue;
            for (var j = 0; j < am.tool_calls.length; j++) {
                var tc = am.tool_calls[j];
                if (!tc || !tc.function || tc.function.name !== 'update_action_state') continue;
                var a = null;
                try { a = JSON.parse(tc.function.arguments || '{}'); } catch (e) { a = null; }
                if (!a || a.state !== 'pr_opened') continue;
                extractPrUrls(String(a.output || '') + ' ' + String(a.label || '')).forEach(function(u) {
                    if (!pending.some(function(l) { return l && l.url === u; })) {
                        pending.push({ title: _prLinkTitle(u), url: u });
                    }
                });
            }
        }
    }
    if (!pending.length) return false;
    var target = span && span.target;
    if (!target) return false; // keep chat.autoLinkQueue for the next run
    // Pull any spontaneous mid-run set_links card onto the target FIRST so
    // appending here never strands an orphan card on an earlier message
    // (the hook gating's own relocate branch is skipped once target.links
    // is set by this merge).
    if (!target.links) relocateAnswerCard(chat, 'links');
    var links = Array.isArray(target.links) ? target.links : [];
    var seen = {};
    links.forEach(function(l) { if (l && l.url) seen[l.url] = true; });
    var added = false;
    for (var k = 0; k < pending.length && links.length < 12; k++) {
        if (pending[k] && pending[k].url && !seen[pending[k].url]) {
            seen[pending[k].url] = true;
            links.push(pending[k]);
            added = true;
        }
    }
    chat.autoLinkQueue = [];
    if (!added) return false;
    target.links = links;
    return true;
}

// Execute set_links tool (Links hook). Headless — runs in the SW. Attaches a
// list of relevant links to the final-answer assistant message of the last
// REAL (non-hook) turn via the same shared helpers as executeSetTldr.
function executeSetLinks(args, options) {
    if (!args.links || !Array.isArray(args.links)) return { success: false, error: 'links (array) is required' };
    var links = sanitizeHookLinks(args.links);
    var _slNested = !!(options && (options.fromSandbox || options.fromWidget || options.parentToolCallId));
    if (!(options && options.chatId) && _slNested) return { success: false, code: 'CHAT_UNRESOLVED', error: 'set_links: the calling chat could not be identified (nested call without chatId); refusing to guess a chat.' };
    var targetChatId = (options && options.chatId) || activeStreamingChatId || currentChatId;
    var chat = chats[targetChatId];
    if (!chat || !chat.messages) return { success: false, error: _hookChatMissingError(chat) };
    var attached = attachAnswerCard(chat, 'links', links, options && options.privateAnswer ? options.anchorUserIdx : undefined);
    if (!attached.success) return attached;
    // Success — reset the per-turn Links hook retry cap (mirrors executeSetTldr).
    if (!options || !options.privateAnswer) chat._linksHookTries = 0;
    saveChatsToStorage();
    // Sync page mirror + re-render (mirrors tldrChanged pattern)
    if (typeof AgentEvents !== 'undefined' && AgentEvents.emit) {
        AgentEvents.emit('linksChanged', { chatId: targetChatId, answerIndex: options && options.privateAnswer ? chat.messages.indexOf(attached.target) : undefined, anchor: options && options.anchorUserIdx, links: links });
    } else if (typeof renderMessages === 'function') {
        renderMessages();
    }
    return { success: true, message: 'Links set (' + links.length + ')' };
}

// Execute set_caveat tool (autoCaveat hook). Headless — runs in the SW.
// Attaches a single must-read warning to the final-answer assistant message of
// the last REAL (non-hook) turn via the same shared helpers as executeSetTldr;
// rendered as an amber warning card ABOVE the TL;DR (renderCaveatCard).
function executeSetCaveat(args, options) {
    if (!args.caveat || typeof args.caveat !== 'string') return { success: false, error: 'caveat is required' };
    var text = args.caveat.trim().substring(0, 300);
    if (!text) return { success: false, error: 'caveat cannot be empty' };
    var _scNested = !!(options && (options.fromSandbox || options.fromWidget || options.parentToolCallId));
    if (!(options && options.chatId) && _scNested) return { success: false, code: 'CHAT_UNRESOLVED', error: 'set_caveat: the calling chat could not be identified (nested call without chatId); refusing to guess a chat.' };
    var targetChatId = (options && options.chatId) || activeStreamingChatId || currentChatId;
    var chat = chats[targetChatId];
    if (!chat || !chat.messages) return { success: false, error: _hookChatMissingError(chat) };
    var attached = attachAnswerCard(chat, 'caveat', text, options && options.privateAnswer ? options.anchorUserIdx : undefined);
    if (!attached.success) return attached;
    // Success — reset the per-turn caveat hook retry cap (mirrors executeSetTldr).
    if (!options || !options.privateAnswer) chat._caveatHookTries = 0;
    saveChatsToStorage();
    // Sync page mirror + re-render (mirrors tldrChanged pattern)
    if (typeof AgentEvents !== 'undefined' && AgentEvents.emit) {
        AgentEvents.emit('caveatChanged', { chatId: targetChatId, answerIndex: options && options.privateAnswer ? chat.messages.indexOf(attached.target) : undefined, anchor: options && options.anchorUserIdx, caveat: text });
    } else if (typeof renderMessages === 'function') {
        renderMessages();
    }
    return { success: true, message: 'Caveat set' };
}

// Normalize a set_followups payload: strings only, whitespace collapsed, empties
// and duplicates dropped, max 4. Over-long prompts are dropped, never cut: the
// text is sent verbatim on click, and half a prompt could mean something else.
var FOLLOWUP_MAX_CHARS = 80;
function sanitizeFollowups(raw) {
    var out = [], seen = new Set();
    for (var i = 0; i < raw.length && out.length < 4; i++) {
        if (typeof raw[i] !== 'string') continue;
        var text = raw[i].replace(/\s+/g, ' ').trim();
        var key = text.toLowerCase();
        if (!text || seen.has(key) || Array.from(text).length > FOLLOWUP_MAX_CHARS) continue;
        seen.add(key);
        out.push(text);
    }
    return out;
}

// Execute set_followups tool (autoFollowups hook). Headless — runs in the SW.
// Attaches the prompts to the final answer; rendered by renderFollowups.
function executeSetFollowups(args, options) {
    if (!Array.isArray(args.followups)) return { success: false, error: 'followups (array of strings) is required' };
    var followups = sanitizeFollowups(args.followups);
    if (!followups.length) return { success: false, error: 'No valid follow-up: give 1-4 non-empty strings of at most ' + FOLLOWUP_MAX_CHARS + ' characters' };
    var _sfNested = !!(options && (options.fromSandbox || options.fromWidget || options.parentToolCallId));
    if (!(options && options.chatId) && _sfNested) return { success: false, code: 'CHAT_UNRESOLVED', error: 'set_followups: the calling chat could not be identified (nested call without chatId); refusing to guess a chat.' };
    var targetChatId = (options && options.chatId) || activeStreamingChatId || currentChatId;
    var chat = chats[targetChatId];
    if (!chat || !chat.messages) return { success: false, error: _hookChatMissingError(chat) };
    var attached = attachAnswerCard(chat, 'followups', followups, options && options.privateAnswer ? options.anchorUserIdx : undefined);
    if (!attached.success) return attached;
    saveChatsToStorage();
    if (typeof AgentEvents !== 'undefined' && AgentEvents.emit) {
        AgentEvents.emit('followupsChanged', { chatId: targetChatId, answerIndex: options && options.privateAnswer ? chat.messages.indexOf(attached.target) : undefined, anchor: options && options.anchorUserIdx, followups: followups });
    } else if (typeof renderMessages === 'function') {
        renderMessages();
    }
    return { success: true, message: 'Follow-ups set (' + followups.length + ')' };
}

// Apply search-and-replace edits to content (no line numbers needed)
function applySearchReplaceEdits(content, edits) {
    var errors = [];
    var modifiedContent = content;
    var appliedEdits = [];

    for (var i = 0; i < edits.length; i++) {
        var edit = edits[i];

        // Validate edit is an object
        if (!edit || typeof edit !== 'object') {
            errors.push('Edit ' + i + ': Expected object with {find, replace}, got: ' + JSON.stringify(edit));
            continue;
        }

        // Support common alternative property names (LLMs sometimes use these)
        var findText = edit.find !== undefined ? edit.find :
                       edit.old_string !== undefined ? edit.old_string :
                       edit.search !== undefined ? edit.search :
                       edit.old !== undefined ? edit.old :
                       edit.text !== undefined ? edit.text : undefined;
        var replaceText = edit.replace !== undefined ? edit.replace :
                          edit.new_string !== undefined ? edit.new_string :
                          edit.replacement !== undefined ? edit.replacement :
                          edit.new !== undefined ? edit.new : undefined;

        // Validate required fields - show what keys were actually provided
        if (findText === undefined || findText === null) {
            var receivedKeys = Object.keys(edit).join(', ') || 'none';
            errors.push('Edit ' + i + ': Missing "find" property. Received keys: [' + receivedKeys + ']. Expected: {find: "...", replace: "..."}');
            continue;
        }
        if (replaceText === undefined || replaceText === null) {
            var receivedKeys = Object.keys(edit).join(', ') || 'none';
            errors.push('Edit ' + i + ': Missing "replace" property. Received keys: [' + receivedKeys + ']. Expected: {find: "...", replace: "..."}');
            continue;
        }
        // Guard: find MUST be a non-empty string. indexOf('', pos) always
        // returns pos, so an empty find would spin the occurrence-count loop
        // below forever; a non-string would blow up on .substring/.length.
        if (typeof findText !== 'string' || findText.length === 0) {
            errors.push('Edit ' + i + ': edit[' + i + '].find must be a non-empty string (got ' + (typeof findText === 'string' ? 'empty string' : typeof findText) + ')');
            continue;
        }
        if (typeof replaceText !== 'string') {
            errors.push('Edit ' + i + ': edit[' + i + '].replace must be a string (got ' + typeof replaceText + ')');
            continue;
        }

        // Count occurrences
        var occurrences = 0;
        var searchPos = 0;
        var foundIndex = -1;
        while ((searchPos = modifiedContent.indexOf(findText, searchPos)) !== -1) {
            if (occurrences === 0) foundIndex = searchPos;
            occurrences++;
            searchPos += 1;
        }

        if (occurrences === 0) {
            errors.push('Edit ' + i + ': Text not found: "' + findText.substring(0, 80) + (findText.length > 80 ? '...' : '') + '"');
            continue;
        }

        // #14 opt-in multi-match handling: replace_all replaces every occurrence;
        // occurrence:n (1-based) targets the n-th match. Both skip the uniqueness gate.
        var _replaceAll = (edit.replace_all === true || edit.replace_all === 'true');
        var _hasOccurrence = (edit.occurrence !== undefined && edit.occurrence !== null);
        if (_replaceAll && _hasOccurrence) {
            errors.push('Edit ' + i + ': replace_all and occurrence are mutually exclusive — pass only one of them');
            continue;
        }
        if (_replaceAll) {
            // Count NON-overlapping matches (split/join semantics). The counting
            // loop above steps +1 per hit, so it counts overlapping ones too
            // ('aa' in 'aaa' = 2) while split/join replaces only 1.
            var _raParts = modifiedContent.split(findText);
            var _raCount = _raParts.length - 1;
            modifiedContent = _raParts.join(replaceText);
            appliedEdits.push({ index: i, action: 'replace_all', count: _raCount, removed: findText.length * _raCount, added: replaceText.length * _raCount });
            continue;
        }
        if (_hasOccurrence) {
            var _occ = Number(edit.occurrence);
            if (!(Number.isInteger(_occ) && _occ >= 1)) {
                errors.push('Edit ' + i + ': occurrence must be a positive integer (1-based), got ' + JSON.stringify(edit.occurrence));
                continue;
            }
            // Step NON-overlapping, matching replace_all's split/join semantics
            // ('aa' in 'aaa' has ONE occurrence, not two): the counting loop
            // above steps +1 per hit and so over-counts self-overlapping finds.
            var _nonOverlap = modifiedContent.split(findText).length - 1;
            if (_occ > _nonOverlap) {
                errors.push('Edit ' + i + ': occurrence ' + _occ + ' requested but the text was found only ' + _nonOverlap + ' time(s)');
                continue;
            }
            var _n = 0, _p = -findText.length;
            while (_n < _occ) { _p = modifiedContent.indexOf(findText, _p + findText.length); _n++; }
            foundIndex = _p;
            occurrences = 1;
        }

        if (occurrences > 1) {
            // Find all occurrence positions and show context
            var positions = [];
            var lines = modifiedContent.split('\n');
            var charCount = 0;
            for (var lineNum = 0; lineNum < lines.length; lineNum++) {
                var lineStart = charCount;
                var lineEnd = charCount + lines[lineNum].length;
                var pos = modifiedContent.indexOf(findText, lineStart);
                while (pos !== -1 && pos < lineEnd + findText.length) {
                    if (pos >= lineStart) {
                        positions.push('line ' + (lineNum + 1) + ' (char ' + pos + ')');
                    }
                    pos = modifiedContent.indexOf(findText, pos + 1);
                }
                charCount = lineEnd + 1; // +1 for newline
            }
            errors.push('Edit ' + i + ': Text found ' + occurrences + ' times at: ' + positions.join(', ') + '. Add more surrounding context to make it unique, or pass replace_all:true / occurrence:<n> on this edit. Text: "' + findText.substring(0, 50) + '..."');
            continue;
        }

        // Apply the edit
        modifiedContent = modifiedContent.substring(0, foundIndex) + replaceText + modifiedContent.substring(foundIndex + findText.length);
        appliedEdits.push({ index: i, action: 'replace', at: foundIndex, removed: findText.length, added: replaceText.length });
    }

    if (errors.length > 0) {
        // If some edits succeeded, return partial success with the modified content
        if (appliedEdits.length > 0) {
            return { error: false, partialSuccess: true, content: modifiedContent, appliedEdits: appliedEdits, failedEdits: errors };
        }
        // All edits failed - return error without any content changes
        return { error: true, messages: errors, partialEdits: [] };
    }

    return { error: false, content: modifiedContent, appliedEdits: appliedEdits };
}

// Execute diff edit tool (search-and-replace based)
// =============================================================
// Record-mutation tracking (version history / chat "Artifacts")
// The versionHistory entry MUST be written into chats[chatId] by the
// tier that EXECUTED the tool. Post-SW-move the service worker owns the
// authoritative chat object; relying on the page's recordMutated event
// handler alone is broken: recordMutated is NOT a chat-inlined
// broadcast, so the next chat-inlined event (toolCallResult fires right
// after) replaces the page's chats[chatId] mirror with the SW snapshot
// that never had the entry — wiping the artifact card moments after it
// was added (and the SW's saveChatsToStorage clobbered it in IDB too).
// This file is in WORKER_SHARED_FILES, so pushing here lands the entry
// in the authoritative chat; chat-inlined broadcasts then carry it to
// the page automatically. The page handler (app/036) dedupes by entryId.
function trackRecordMutation(evt) {
    var entry = {
        id: 'vh_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6),
        chatId: evt.chatId,
        timestamp: Date.now(),
        table: evt.table,
        sysId: evt.sysId,
        field: evt.field || undefined,
        displayName: evt.displayName,
        action: evt.action,
        statusMessage: evt.statusMessage || null,
        // ALWAYS the normalized origin — the target instance, else the
        // instance active NOW — so actions keep hitting the right instance
        // after the user switches the active one. recordInstanceKey (core/150)
        // still maps an active origin to '' for grouping.
        instanceUrl: recordStoredInstanceUrl(evt.instanceUrl),
        // NOTE: not `messageIndex || -1` — index 0 is a legitimate value.
        messageIndex: (typeof evt.messageIndex === 'number' && evt.messageIndex >= 0) ? evt.messageIndex : -1,
        beforeVersion: evt.beforeVersion || null,
        afterVersion: evt.afterVersion || null
    };
    try {
        if (evt.chatId && typeof chats !== 'undefined' && chats[evt.chatId]) {
            var trmChat = chats[evt.chatId];
            if (!Array.isArray(trmChat.versionHistory)) trmChat.versionHistory = [];
            trmChat.versionHistory.push(entry);
            // MEMFIX: cap per-chat version history (drop oldest) — unbounded
            // appends grew the chat record forever on long-lived chats.
            if (typeof VERSION_HISTORY_CAP !== 'undefined' && trmChat.versionHistory.length > VERSION_HISTORY_CAP) {
                trmChat.versionHistory.splice(0, trmChat.versionHistory.length - VERSION_HISTORY_CAP);
            }
            if (typeof saveChatsToStorage === 'function') saveChatsToStorage();
        }
    } catch (e) { /* tracking must never break the tool result */ }
    // SW-BACKED PAGE TIER (widget executeTool in ui/070-dashboard-ui.js, or
    // any other panel-side execution of servicenow_api/servicenow_diff_edit):
    // the write above only landed in the page's NON-authoritative chats
    // mirror — the SW owns chats[chatId], so the next chat-inlined snapshot
    // broadcast / SW saveChatsToStorage would drop the entry and the record
    // would vanish from the sidebar Artifacts list after reload. Forward the
    // entry over the agent bus so the SW appends it to the authoritative
    // chat too (worker/130-port-bridge.js 'record-mutation' handler, deduped
    // by entry.id). Platform.isWorker is true only in the SW bundle and
    // _agentBusPort exists only in the page bundle
    // (app/045-agent-port-bridge-page.js), so this is a no-op everywhere
    // except the SW-backed page tier. The local write above + the
    // recordMutated emit below stay for instant UI — the page handler
    // dedupes by entry id (app/036-agent-event-handlers-page.js →
    // addVersionHistoryEntryForChat in ui/090-version-history.js).
    try {
        if (evt.chatId
            && !(typeof Platform !== 'undefined' && Platform.isWorker === true)
            && typeof _agentBusPort !== 'undefined' && _agentBusPort) {
            _agentBusPort.postMessage({ type: 'record-mutation', chatId: evt.chatId, entry: entry });
        }
    } catch (e) { /* stale port — the entry still lives in the page mirror + its IDB save above */ }
    evt.entryId = entry.id;
    evt.messageIndex = entry.messageIndex;
    // Carry the stored origin so the page handler (app/036) keeps it —
    // otherwise active-instance writes lose their instance and sidebar
    // links later open on whatever instance is active.
    if (entry.instanceUrl) evt.instanceUrl = entry.instanceUrl;
    AgentEvents.emit('recordMutated', evt);
}

// The tool schema makes `instance` REQUIRED, so a resolved target URL very
// often IS the active instance. Tracking gates must only skip GENUINE
// cross-instance mutations — compare the resolved target against the active
// instance URL (normalized: scheme, case, trailing slash).
function _isActiveInstanceUrl(resolvedUrl) {
    if (!resolvedUrl) return true;
    var active = (typeof Platform.resolveInstanceUrl === 'function' ? Platform.resolveInstanceUrl(null) : null) || Platform.instanceUrl || '';
    if (!active) return false;
    var norm = function(u) {
        return String(u).toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
    };
    return norm(resolvedUrl) === norm(active);
}

async function executeDiffEdit(args, messageIndex, options) {
    if (!(/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(args.table))) {
        return { success: false, error: 'Invalid table name: must be alphanumeric/underscores only' };
    }
    if (args.sys_id && args.sys_id !== '-1' && !(/^[0-9a-fA-F]{32}$/.test(args.sys_id))) {
        return { success: false, error: 'Invalid sys_id: must be a 32-character hex string or -1' };
    }
    try {
        var currentContent;

        // Resolve target instance
        var _diffInstanceUrl = null;
        var _diffToken = null;
        if (args.instance) {
            _diffInstanceUrl = Platform.resolveInstanceUrl(args.instance);
            if (!_diffInstanceUrl) {
                return { success: false, error: 'Unknown instance "' + args.instance + '". Use list_instances to see available instances.' };
            }
            _diffToken = await _sfTokenFor(_diffInstanceUrl, options && options._sfCtx);
            if (!_diffToken) {
                return { success: false, error: 'Not connected or session expired — no token available for instance "' + args.instance + '" (' + _diffInstanceUrl + '). Log in to that instance in a browser tab (its session may have expired), or — if the user gave you (or a skill provides) credentials for it — log in with connect_instance.' };
            }
        }
        var _diffApiToken = _diffToken || Platform.getSessionToken() || '';
        // Cross-instance only when the resolved target is NOT the active
        // instance — an `instance` arg naming the active instance must still
        // be version-tracked (the tool schema makes `instance` required).
        var _diffCrossInstance = !!_diffInstanceUrl && !_isActiveInstanceUrl(_diffInstanceUrl);
        // Cross-instance edits are tracked too (helpers pointed at the target).
        var _diffRecTarget = _diffCrossInstance ? { instanceUrl: _diffInstanceUrl, token: _diffApiToken } : null;

        // Capture version before the change
        var versionBefore = await getRecordVersion(args.table, args.sys_id, _diffRecTarget, _sfRecOpts(options));
        var beforeVersion = versionBefore ? versionBefore.sys_id : null;

        // Always fetch the full content from the server to ensure we have the complete field
        var getUrl = '/api/now/table/' + args.table + '/' + args.sys_id + '?sysparm_fields=' + args.field;
        if (_diffInstanceUrl) getUrl = _diffInstanceUrl + getUrl;
        var getOpts = {
            method: 'GET',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'X-UserToken': _diffApiToken
            }
        };
        var getRes = await _toolFetch(getUrl, getOpts, options && options._sfCtx, 30000);

        if (!getRes.ok) {
            var errText = await getRes.text();
            var errData = {};
            try { errData = JSON.parse(errText); } catch(e) { /* non-JSON error response */ }
            return { success: false, error: 'Failed to fetch record: ' + (errData.error?.message || 'HTTP ' + getRes.status) };
        }

        var getData = await getRes.json();
        if (!getData.result) {
            return { success: false, error: 'Record not found or empty response for ' + args.table + '/' + args.sys_id };
        }
        // A field that does not exist on the table (or is not readable for this
        // user) is simply ABSENT from the Table API result — do not treat it as
        // an empty string, which would surface as a misleading "Text not found".
        if (getData.result[args.field] === undefined) {
            return { success: false, error: 'field "' + args.field + '" does not exist on table ' + args.table + ' (or is not readable). Check the field name (sys_dictionary element) before editing.' };
        }
        currentContent = getData.result[args.field] || '';
        if (typeof currentContent !== 'string') currentContent = String(currentContent);

        var originalLength = currentContent.length;

        // Apply search-and-replace edits
        var editResult = applySearchReplaceEdits(currentContent, args.edits);
        
        // Check for validation errors - only fail if ALL edits failed
        if (editResult.error) {
            return { 
                success: false, 
                error: 'All edits failed validation', 
                validationErrors: editResult.messages,
                hint: 'Ensure find text is unique and exists in the document. Include more context lines if needed.'
            };
        }

        var newContent = editResult.content;
        var failedEdits = editResult.failedEdits || [];
        var isPartialSuccess = editResult.partialSuccess || false;

        // PUT the updated content using record's scope
        var putUrl = '/api/now/table/' + args.table + '/' + args.sys_id;
        var recordScope = _diffCrossInstance ? null : await getRecordScope(args.table, args.sys_id);
        if (recordScope) {
            putUrl += '?sysparm_record_scope=' + encodeURIComponent(recordScope);
        }
        if (_diffInstanceUrl) putUrl = _diffInstanceUrl + putUrl;
        var putData = {};
        putData[args.field] = newContent;

        var putOpts = {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'X-UserToken': _diffApiToken
            },
            body: JSON.stringify(putData)
        };
        var putRes = await _toolFetch(putUrl, putOpts, options && options._sfCtx, 30000);

        if (!putRes.ok) {
            var errText = await putRes.text();
            var errData = {};
            try { errData = JSON.parse(errText); } catch(e) { /* non-JSON error response */ }
            return { success: false, error: 'Failed to update record: ' + (errData.error?.message || 'HTTP ' + putRes.status) };
        }

        // Capture version after the change and track it. Cross-instance edits
        // used to be skipped here, so they never reached the sidebar.
        {
            await new Promise(function(r) { setTimeout(r, 200); });
            var versionAfter = await getRecordVersion(args.table, args.sys_id, _diffRecTarget, _sfRecOpts(options));
            var afterVersion = versionAfter ? versionAfter.sys_id : null;
            var displayName = await getRecordDisplayValue(args.table, args.sys_id, _diffRecTarget);
            trackRecordMutation({
                instanceUrl: _diffCrossInstance ? _diffInstanceUrl : undefined,
                chatId: (options && options.chatId) || ((options && (options.fromSandbox || options.fromWidget || options.parentToolCallId)) ? null : (activeStreamingChatId || currentChatId)),
                table: args.table,
                sysId: args.sys_id,
                field: args.field,
                displayName: displayName,
                action: 'EDIT',
                statusMessage: args.status_message || null,
                messageIndex: messageIndex,
                beforeVersion: beforeVersion,
                afterVersion: afterVersion
            });
        }

        var result = {
            success: true,
            originalLength: originalLength,
            newLength: newContent.length,
            editsApplied: editResult.appliedEdits
        };
        if (_diffInstanceUrl) result.instance = args.instance;
        
        if (isPartialSuccess) {
            result.message = 'Partially applied ' + editResult.appliedEdits.length + ' of ' + args.edits.length + ' edit(s) to ' + args.field;
            result.partialSuccess = true;
            result.failedEdits = failedEdits;
            result.warning = 'Some edits failed validation but successful edits were saved. Review failedEdits for details.';
        } else {
            result.message = 'Successfully applied ' + args.edits.length + ' edit(s) to ' + args.field;
        }
        
        return result;
    } catch (e) {
        return { success: false, error: e.message };
    }
}

// Single entry point for all tool execution - always checks permissions
// options: { batch, toolCallId, chatId } - passed through to requestProgrammaticToolApproval
//
// Every tool call executes synchronously — the caller's await on the
// returned Promise blocks until the real result. The only producers of
// async handles are the sub-agent operations (spawn_sub_agent /
// wake_sub_agent / agent_message); the await_handle / await_any /
// await_all dispatch arms below collect them.

// ---------- Pool-deadlock prevention helpers (Phase 5) ----------
// If the caller is a sub-agent and the target handle is a spawn handle owned
// by its own chat (i.e. it's awaiting a descendant sub), release the sub's
// pool slot for the duration of the await. The unpark side of this lives at
// the `finally` clause of each await arm.
function _maybeParkForChildAwait(chatIdH, handleId) {
    try {
        if (!chatIdH || typeof chats === 'undefined' || !chats[chatIdH] || !chats[chatIdH].isSubAgent) return null;
        if (typeof SubAgents === 'undefined' || !SubAgents.parkForAwait || !SubAgents.getById) return null;
        var callerRec = SubAgents.getById(chats[chatIdH].subAgentId);
        if (!callerRec) return null;
        var entry = (typeof Handles !== 'undefined' && Handles.get) ? Handles.get(chatIdH, handleId) : null;
        if (!entry || entry.name !== 'spawn_sub_agent') return null;
        return SubAgents.parkForAwait(callerRec.agent_id) ? callerRec.agent_id : null;
    } catch (_) { return null; }
}
function _maybeParkForChildAwaitMulti(chatIdH, handleIds) {
    // For await_any / await_all: park if ANY of the handles is a spawn handle
    // in the caller chat. One park per call — unparkAfterAwait is idempotent
    // in the no-park case.
    if (!Array.isArray(handleIds)) return null;
    for (var i = 0; i < handleIds.length; i++) {
        var aid = _maybeParkForChildAwait(chatIdH, handleIds[i]);
        if (aid) return aid; // first match wins; we only ever park once per arm
    }
    return null;
}

// js_eval inactivity watchdog: chatId -> timestamp of the most recent inner
// sandbox tool call (options.fromSandbox). The js_eval timeout races below are
// INACTIVITY-based, not a hard cap: a long orchestration that keeps making
// tool calls stays alive indefinitely (pre-#379 behavior), while a sandbox
// that goes silent for 5 minutes is killed. Shared by the page path (inner
// calls re-enter executeTool directly) and the SW path (inner calls arrive
// via the offscreen 'sw-exec-tool' relay, which also calls executeTool with
// fromSandbox:true — see platform/extension/background.js).
var _sandboxActivity = {};

// RES-1: inner sandbox tool calls currently in flight, per chatId. While the
// counter is > 0 the js_eval inactivity watchdogs below SKIP the timeout — a
// single inner call legitimately running > 5 minutes (canonical: await_handle
// with timeout_ms 0) must not get the sandbox killed as "inactive" while it
// is busy awaiting that call. Cleaned up alongside _sandboxActivity.
var _sandboxPending = {};

// PR383-F1: number of js_eval invocations currently LIVE per chatId. Two
// evals can overlap in one chat (nested sandbox eval). The per-chat
// watchdog maps above must only be
// torn down when the LAST eval for the chat finishes — a per-invocation delete
// stripped a sibling sandbox's in-flight protection (the exact regression RES-1
// fixed). _sandboxGen invalidates orphaned decrements that settle after a
// wholesale cleanup (see the fromSandbox wrapper in executeTool).
var _sandboxEvalCount = {};
var _sandboxGen = {};

// PR383-F2: max time the watchdogs honor a _sandboxPending hold without any
// fresh activity. The page bridge posts a 30s EXECUTION timeout error back to
// the sandbox (armed only once the approval verdict is in — see
// _onApprovalSettled) while the underlying tool promise keeps running — a
// wedged orphan (unanswered approval, never-settling handle) must not disable
// the inactivity kill switch permanently.
var _SANDBOX_HOLD_MAX_MS = 60 * 60 * 1000;

function _sandboxEvalCleanup(chatId) {
    if (!chatId) return;
    if (_sandboxEvalCount[chatId] > 1) {
        _sandboxEvalCount[chatId] -= 1;
        return; // a sibling js_eval is still live — keep the chat's maps intact
    }
    delete _sandboxEvalCount[chatId];
    delete _sandboxActivity[chatId];
    delete _sandboxPending[chatId];
    // Invalidate decrements from inner calls counted before this cleanup
    // so a late settle can't corrupt a future eval's pending counter.
    _sandboxGen[chatId] = (_sandboxGen[chatId] || 0) + 1;
}

// --- sys.scripts.do serialization -----------------------------------------
// The background-script output channel on /sys.scripts.do is PER-SESSION, not
// per-request: two concurrent requests on the same session can receive each
// other's output (swallowed/interleaved responses were reproduced live).
// Serialize: at most ONE sys.scripts.do request in flight per instance —
// later calls queue behind the in-flight one via a promise-chain mutex.
// Keyed by target instance URL ('' = the active/attached instance).
// --- servicenow_run_script admin gate ------------------------------------
// /sys.scripts.do is admin-only; the description alone did not stop agents
// from calling it as non-admins. Hard-check EFFECTIVE admin (direct OR
// inherited/group-granted — both can run background scripts) before any POST.
// Fast path: cached list_instances roles (direct) contain admin. Otherwise a
// Table API lookup (any inherited value). Lookup failure => refuse (fail-safe).
// Positive results are cached per instance URL for the session.
var _rsAdminOk = {};
// Keyed by URL + userName + token so a pass never survives a user/session switch.
// maint (not a sys_user, no roles, more than admin) uses the shared
// snMaintEligible/snDetectMaint from core/150-record-helpers.js.
async function _rsCheckAdmin(instanceUrl, token, ctx) {
    var key = String(instanceUrl || '').replace(/\/+$/, '');
    var inst = ((typeof Platform !== 'undefined' && Platform.instances) || []).filter(function(i) {
        return i && String(i.url || '').replace(/\/+$/, '') === key;
    })[0] || null;
    // The cached roles / user name describe the session of inst.token only. For
    // any other token (signed out and back in as another user, a fresher tab
    // token) they prove nothing: no fast path, and the live check below treats
    // the identity as unknown.
    var tokMatch = !!(inst && inst.token && token && inst.token === token);
    var cRoles = (tokMatch && Array.isArray(inst.roles)) ? inst.roles : [];
    var cUser = (tokMatch && inst.userName) || '';
    var who = cUser || 'current user';
    var where = (inst && inst.shortName) || key.replace(/^https?:\/\//, '').split('.')[0] || 'this instance';
    var okKey = key + '|' + cUser + '|' + String(token || '');
    if (_rsAdminOk[okKey]) return { ok: true };
    if (cRoles.indexOf('admin') !== -1 || cRoles.indexOf('maint') !== -1) { _rsAdminOk[okKey] = true; return { ok: true }; }
    var denied = 'User ' + who + ' lacks the admin role on ' + where + '; server scripts require admin — use servicenow_api (Table API) instead.';
    try {
        var res = await _toolFetch(key + '/api/now/table/sys_user_has_role?sysparm_query=' + encodeURIComponent('user=javascript:gs.getUserID()^role.name=admin') + '&sysparm_fields=sys_id&sysparm_limit=1', {
            method: 'GET', credentials: 'include',
            headers: { 'Accept': 'application/json', 'X-UserToken': token || '' }
        }, ctx, 30000);
        if (!res.ok) return { ok: false, error: 'Admin-role check failed on ' + where + ' (HTTP ' + res.status + '); servicenow_run_script was not run. Use servicenow_api (Table API) instead.' };
        var data = await res.json();
        if (data && Array.isArray(data.result) && data.result.length) { _rsAdminOk[okKey] = true; return { ok: true }; }
        // No admin grant for gs.getUserID(): may be the `maint` login (no sys_user,
        // no roles, more access than admin) — only when no user name is known.
        // The lookup above succeeded (a roles probe) — probe maint only with no cached
        // roles and no (non-maint) user name: ONE request, cached per URL+token.
        if (typeof snMaintEligible === 'function' && snMaintEligible(cRoles, true, cUser)) {
            if (await snDetectMaint(key, token, function(u, o) { return _toolFetch(u, o, ctx, 30000); })) {
                _rsAdminOk[okKey] = true;
                return { ok: true };
            }
        }
        return { ok: false, error: denied };
    } catch (e) {
        return { ok: false, error: 'Admin-role check failed on ' + where + ' (' + (e && e.message) + '); servicenow_run_script was not run. Use servicenow_api (Table API) instead.' };
    }
}

// Fresh DIRECT (inherited=false) role names for list_instances include_roles.
async function _liFetchDirectRoles(instanceUrl, token) {
    var key = String(instanceUrl || '').replace(/\/+$/, '');
    var res = await fetch(key + '/api/now/table/sys_user_has_role?sysparm_query=' + encodeURIComponent('user=javascript:gs.getUserID()^inherited=false') + '&sysparm_fields=role.name&sysparm_limit=500', {
        method: 'GET', credentials: 'include',
        headers: { 'Accept': 'application/json', 'X-UserToken': token || '' }
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    var data = await res.json();
    var out = [];
    ((data && data.result) || []).forEach(function(r) { var n = r && r['role.name']; if (n && out.indexOf(n) === -1) out.push(n); });
    return out;
}

var _sysScriptsQueues = {};
// servicenow_run_script default hard timeout (120s) + dispatcher grace.
var SYS_SCRIPTS_SLOT_CAP_MS = 130000;
function _enqueueSysScripts(instanceKey, fn) {
    var prev = _sysScriptsQueues[instanceKey] || Promise.resolve();
    // Run fn after the previous request settles (success OR failure).
    var next = prev.then(fn, fn);
    // Store a rejection-swallowed tail so one failed run never poisons the
    // chain for subsequent callers; `next` itself still propagates the result.
    // Slot cap: a run whose fn never settles (pre-#1363 unbounded token probe
    // / shim login wait) used to block every later run_script on the instance
    // until an SW restart. The queue releases the slot after the cap; the
    // caller's own result still comes from `next` (bounded by the dispatcher's
    // whole-call deadline).
    var capMs = (typeof self !== 'undefined' && self && self.__sysScriptsSlotCapMs) || SYS_SCRIPTS_SLOT_CAP_MS;
    _sysScriptsQueues[instanceKey] = new Promise(function(release) {
        var t = setTimeout(release, capMs);
        next.then(function() { clearTimeout(t); release(); }, function() { clearTimeout(t); release(); });
    });
    return next;
}

// ---------- Tool HTTP hard timeout + 5s slow-request notice ----------
// Every agent-facing HTTP tool (below) runs through _slowFetchDispatch:
//   • each fetch goes through _toolFetch — AbortController hard timeout
//     (per fetch, covers the body read; args.timeout_ms overrides the default)
//     and registration on the call's ctx so await_handle({cancel:true}) can
//     abort it;
//   • a TOP-LEVEL call still running SLOW_FETCH_NOTICE_MS after its approval
//     settled returns early with a pending handle (Handles registry); the
//     request keeps running and settles the handle with the full normal
//     result (+ elapsed_ms). On settle the chat is notified via
//     SubAgents.notifyChat (same injection/wake path sub-agent reports use)
//     unless it was blocked awaiting that handle or cancelled it.
//   • nested calls (js_eval / widget / skill tools) never background — the
//     script needs the data — they only get the hard timeout.
var SLOW_FETCH_NOTICE_MS = 5000;
var TOOL_FETCH_DEFAULT_TIMEOUT_MS = {
    servicenow_api: 30000,
    servicenow_diff_edit: 30000,
    web_fetch: 30000,
    servicenow_run_script: 120000
};
var _sfCtxByHandle = {};
// Whole-call deadline = timeout_ms + this grace (see _slowFetchDispatch).
var SF_HARD_DEADLINE_GRACE_MS = 5000;
// Test hook: shorten the notice threshold (unit tests only).
function _sfSetNoticeMs(ms, graceMs, connMs, connMinMs) {
    SLOW_FETCH_NOTICE_MS = ms;
    if (graceMs != null) SF_HARD_DEADLINE_GRACE_MS = graceMs;
    if (connMs != null) SF_CONN_BUDGET_MS = connMs;
    if (connMinMs != null) SF_CONN_MIN_LEFT_MS = connMinMs;
}
// ONE connection/auth budget per call (maintainer: a connection or auth
// failure must error within ~5s, never become a long pending handle). It only
// bounds the token lookup + 401 re-probe/login wait — never a legit request's
// own timeout_ms. Set at dispatch, re-based in arm() (approval wait excluded).
// 4s, not 5s: the budget must run out BEFORE the 5s pending-handle notice
// (SLOW_FETCH_NOTICE_MS) so a dead session errors inline, never as a handle;
// the per-step floors (1s probe, 250ms login wait) still fit under 5s.
var SF_CONN_BUDGET_MS = 4000;
var SF_CONN_MIN_LEFT_MS = 1000;
function _sfConnLeft(ctx) {
    if (!ctx || !ctx.connDeadlineAt) return 0;
    return Math.max(SF_CONN_MIN_LEFT_MS, ctx.connDeadlineAt - Date.now());
}
// getRecordVersion shares the call's budget so it and the main request
// never stack two auth waits (the second 401 hits the shim fast path).
function _sfRecOpts(options) {
    var c = options && options._sfCtx;
    return (c && c.connDeadlineAt) ? { deadlineAt: c.connDeadlineAt } : undefined;
}
// Token lookup bounded by what is left of the call's connection budget.
function _sfTokenFor(instanceUrl, ctx) {
    if (typeof Platform === 'undefined' || !Platform || typeof Platform.getTokenForInstance !== 'function') return Promise.resolve('');
    var left = _sfConnLeft(ctx);
    return left ? Platform.getTokenForInstance(instanceUrl, { timeoutMs: left }) : Platform.getTokenForInstance(instanceUrl);
}

async function _toolFetch(url, opts, ctx, fallbackMs) {
    var ms = (ctx && typeof ctx.timeoutMs === 'number' && ctx.timeoutMs > 0) ? ctx.timeoutMs : (fallbackMs || 30000);
    if (ctx && ctx.cancelled) throw new Error('Cancelled by agent');
    // Whole-call deadline already fired (see _slowFetchDispatch): the caller has
    // been told timed_out, so never send a request now — a late write after a
    // slow token lookup would duplicate on retry.
    if (ctx && ctx.deadlineExpired) throw new Error('Timed out after ' + (ctx.timedOutMs || ms) + 'ms');
    var ac = new AbortController();
    var rec = { ac: ac, timer: null, timedOut: false };
    if (ctx) ctx.controllers.push(rec);
    rec.timer = setTimeout(function() {
        rec.timedOut = true;
        if (ctx) { ctx.timedOut = true; ctx.timedOutMs = ms; }
        try { ac.abort(); } catch (_) {}
    }, ms);
    try {
        // SW: absolute instance URLs (every args.instance call) get one 401 retry
        // with a fresh token from the instance's open tabs (session change:
        // logout/login, other user, expiry, reload). See worker/010-platform-stub.js.
        var _fo = Object.assign({}, opts || {}, { signal: ac.signal });
        if (typeof Platform !== 'undefined' && Platform && typeof Platform.fetchWithSessionRetry === 'function') {
            return await Platform.fetchWithSessionRetry(url, _fo, (ctx && ctx.connDeadlineAt) ? { deadlineAt: ctx.connDeadlineAt } : undefined);
        }
        return await fetch(url, _fo);
    } catch (e) {
        if (rec.timedOut) throw new Error('Timed out after ' + ms + 'ms');
        if (ctx && ctx.cancelled) throw new Error('Cancelled by agent');
        throw e;
    } finally {
        // With a ctx the timer stays armed until the tool finishes so a hung
        // BODY read (res.text()/json()) is also bounded; _sfClearTimers
        // disarms it. Without a ctx only the headers phase is bounded.
        if (!ctx) clearTimeout(rec.timer);
    }
}

function _sfClearTimers(ctx) {
    (ctx.controllers || []).forEach(function(r) { try { clearTimeout(r.timer); } catch (_) {} });
}

function _sfAbort(ctx) {
    ctx.cancelled = true;
    (ctx.controllers || []).forEach(function(r) {
        try { clearTimeout(r.timer); } catch (_) {}
        try { r.ac.abort(); } catch (_) {}
    });
}

function _sfTarget(name, args) {
    args = args || {};
    if (name === 'web_fetch') return String(args.url || '').slice(0, 120);
    if (name === 'servicenow_run_script') return '/sys.scripts.do';
    return String(args.table || '') + (args.sys_id ? '/' + args.sys_id : '');
}

function _sfFinalize(ctx, result) {
    var elapsed = Date.now() - ctx.startedAt;
    var failed = !result || result.success === false;
    // Only override FAILED results: a best-effort inner fetch that timed out
    // but was swallowed (display-name lookup) must not flip a success.
    if (failed && ctx.cancelled) {
        return { success: false, cancelled: true, error: 'Cancelled by agent', elapsed_ms: elapsed };
    }
    if (failed && ctx.timedOut) {
        var out = { success: false, error: 'Timed out after ' + ctx.timedOutMs + 'ms', timed_out: true, elapsed_ms: elapsed };
        if (result && result.error && result.error !== out.error) out.detail = result.error;
        return out;
    }
    // Fast calls stay byte-identical; slow ones carry elapsed_ms.
    if (result && typeof result === 'object' && !Array.isArray(result)
        && elapsed >= SLOW_FETCH_NOTICE_MS && result.elapsed_ms == null) {
        result.elapsed_ms = elapsed;
    }
    return result;
}

function _sfNotifyCompletion(ctx, handleId, result) {
    try {
        if (typeof SubAgents === 'undefined' || typeof SubAgents.notifyChat !== 'function') return false;
        var r = result || {};
        var state = r.timed_out ? ('timed out after ' + Math.round((r.elapsed_ms || 0) / 1000) + 's')
            : (r.success === false ? 'failed' : 'completed') + ' after ' + Math.round((r.elapsed_ms || (Date.now() - ctx.startedAt)) / 1000) + 's';
        var body = '';
        try { body = JSON.stringify(r); } catch (_) { body = ''; }
        var text = 'Background request ' + state + ': ' + ctx.name + ' ' + ctx.target + ' (handle "' + handleId + '").'
            + (body && body.length <= 2000 ? '\nResult: ' + body : (r.error ? '\nError: ' + r.error : ''))
            + '\nFull result via await_handle("' + handleId + '").';
        return SubAgents.notifyChat(ctx.chatId, text, handleId);
    } catch (e) { return false; }
}

function _slowFetchDispatch(name, args, messageIndex, options) {
    args = args || {};
    var chatId = (options && options.chatId)
        || (typeof activeStreamingChatId !== 'undefined' ? activeStreamingChatId : null)
        || (typeof currentChatId !== 'undefined' ? currentChatId : null);
    var ctx = {
        name: name, target: _sfTarget(name, args), chatId: chatId, controllers: [],
        startedAt: Date.now(), cancelled: false, timedOut: false, hadAwaiters: false,
        connDeadlineAt: Date.now() + SF_CONN_BUDGET_MS,
        timeoutMs: (args.timeout_ms != null && Number(args.timeout_ms) > 0) ? Number(args.timeout_ms) : TOOL_FETCH_DEFAULT_TIMEOUT_MS[name]
    };
    var nested = !!(options && (options.fromSandbox || options.fromWidget));
    var canBackground = !nested && SLOW_FETCH_NOTICE_MS > 0
        && typeof Handles !== 'undefined' && typeof Handles.start === 'function';
    var timer = null, early = false, armed = false, resolveOuter;
    var outer = new Promise(function(r) { resolveOuter = r; });
    function goBackground() {
        timer = null;
        if (early) return;
        early = true;
        var hid = null;
        var started = Handles.start(chatId, name, args, name + ' ' + ctx.target, function() {
            return inner.then(function(r) {
                // Read BEFORE the registry drains awaiters: a caller blocked in
                // await_handle/any/all gets the settle directly — no notice.
                var e = Handles.get(chatId, hid);
                ctx.hadAwaiters = !!(e && Array.isArray(e.awaiters) && e.awaiters.length);
                return r;
            });
        });
        hid = started.handleId;
        // The registry resolves a null chatId to its default bucket — keep
        // ctx in sync so the await_handle cancel ownership check matches.
        if (started.entry && started.entry.chatId) ctx.chatId = started.entry.chatId;
        _sfCtxByHandle[hid] = ctx;
        Promise.resolve(started.entry.promise).then(function() {
            delete _sfCtxByHandle[hid];
            var e = started.entry;
            if (e.cancelled || e.status === 'cancelled' || ctx.cancelled || ctx.hadAwaiters) return;
            _sfNotifyCompletion(ctx, hid, e.result);
        });
        resolveOuter({
            success: true, pending: true, handle: hid, elapsed_ms: Date.now() - ctx.startedAt,
            message: name + ' request to ' + ctx.target + ' still running after ' + Math.round(SLOW_FETCH_NOTICE_MS / 1000) + 's. It continues in the background (hard timeout ' + ctx.timeoutMs + 'ms); you will be notified when it finishes. Call await_handle({handle:"' + hid + '"}) to wait for the result, or await_handle({handle:"' + hid + '", cancel:true}) to abort it.'
        });
    }
    function arm() {
        if (armed) return;
        armed = true;
        ctx.startedAt = Date.now(); // approval wait is not request time
        ctx.connDeadlineAt = ctx.startedAt + SF_CONN_BUDGET_MS;
        if (canBackground) timer = setTimeout(goBackground, SLOW_FETCH_NOTICE_MS);
    }
    var prevHook = options && options._onApprovalSettled;
    var innerOpts = Object.assign({}, options || {}, {
        _sfCtx: ctx,
        _onApprovalSettled: function(ap) {
            if (typeof prevHook === 'function') { try { prevHook(ap); } catch (_) {} }
            if (ap && ap.allowed) arm();
        }
    });
    // Whole-call hard deadline. _toolFetch only bounds the fetch phases; the
    // pre-fetch token lookup (Platform.getTokenForInstance → tab probes) and the
    // 401 re-probe are awaited outside it, so a hung probe (expired session, tab
    // stuck on a login/SSO page) left the call — and its pending handle — open
    // forever. Armed together with the 5s notice (after approval) so approval
    // waits never count; settles with a timed_out error and aborts the fetches.
    var hardTimer = null, resolveHard;
    var hardP = new Promise(function(r) { resolveHard = r; });
    var _armNotice = arm;
    arm = function() {
        var first = !armed;
        _armNotice();
        if (!first || hardTimer) return;
        var hardMs = (ctx.timeoutMs || 30000) + SF_HARD_DEADLINE_GRACE_MS;
        hardTimer = setTimeout(function() {
            hardTimer = null;
            ctx.timedOut = true;
            ctx.deadlineExpired = true; // _toolFetch refuses any later request
            if (!ctx.timedOutMs) ctx.timedOutMs = ctx.timeoutMs || 30000;
            (ctx.controllers || []).forEach(function(rc) { try { rc.ac.abort(); } catch (_) {} });
            resolveHard({ success: false, error: 'Timed out after ' + ctx.timedOutMs + 'ms (no response; if the ServiceNow session expired, log in again in an instance tab or use connect_instance, then retry)' });
        }, hardMs);
    };
    var inner = Promise.race([Promise.resolve().then(function() {
        return _executeToolInner(name, args, messageIndex, innerOpts);
    }), hardP]).then(function(r) {
        if (timer) { clearTimeout(timer); timer = null; }
        if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
        _sfClearTimers(ctx);
        return _sfFinalize(ctx, r);
    }, function(err) {
        if (timer) { clearTimeout(timer); timer = null; }
        if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
        _sfClearTimers(ctx);
        return _sfFinalize(ctx, { success: false, error: (err && err.message) ? err.message : String(err) });
    });
    inner.then(function(r) { if (!early) { early = true; resolveOuter(r); } });
    return outer;
}

// Option D: "Allow with message…" — attach the user's note to the result the
// model sees. Only an approved verdict carrying userMessage does anything; a
// plain approval (or none) returns the result object untouched.
function _attachApprovalUserNote(result, note) {
    if (!note || !result || typeof result !== 'object' || Array.isArray(result)) return result;
    if (result.user_note === undefined) result.user_note = note;
    return result;
}

async function executeTool(name, args, messageIndex, options) {
    var _apNoteBox = { note: null };
    var _apPrevHook = options && options._onApprovalSettled;
    options = Object.assign({}, options || {}, {
        _onApprovalSettled: function(ap) {
            if (ap && ap.allowed && ap.userMessage) _apNoteBox.note = ap.userMessage;
            if (typeof _apPrevHook === 'function') _apPrevHook(ap);
        }
    });
    return _attachApprovalUserNote(await _executeToolOuter(name, args, messageIndex, options), _apNoteBox.note);
}

async function _executeToolOuter(name, args, messageIndex, options) {
    // Record inner-sandbox activity FIRST so the js_eval watchdogs see it
    // even if this call later parks on an approval or a slow network call.
    if (options && options.fromSandbox) {
        var _saChatId = options.chatId
            || (typeof activeStreamingChatId !== 'undefined' ? activeStreamingChatId : null)
            || (typeof currentChatId !== 'undefined' ? currentChatId : null);
        if (_saChatId) {
            // PR383-F1: only stamp/count while a js_eval for this chat is
            // actually live — an orphaned inner call settling after js_eval
            // cleanup must not resurrect the per-chat maps (permanent leak),
            // and its decrement must not strip a LATER eval's hold (generation
            // check below).
            var _saLive = _sandboxEvalCount[_saChatId] > 0;
            var _saGen = _sandboxGen[_saChatId] || 0;
            var _saCounted = false;
            if (_saLive) {
                _sandboxActivity[_saChatId] = Date.now();
                // RES-1: count this inner call as pending so the watchdogs hold
                // the inactivity clock while the sandbox awaits it. The finally
                // covers every return/throw path of the inner execution exactly
                // once (no double-decrement).
                _sandboxPending[_saChatId] = (_sandboxPending[_saChatId] || 0) + 1;
                _saCounted = true;
            }
            try {
                return await _executeToolInner(name, args, messageIndex, options);
            } finally {
                if (_saCounted && (_sandboxGen[_saChatId] || 0) === _saGen) {
                    if (_sandboxPending[_saChatId] > 1) _sandboxPending[_saChatId] -= 1;
                    else delete _sandboxPending[_saChatId];
                }
                if (_sandboxEvalCount[_saChatId] > 0) _sandboxActivity[_saChatId] = Date.now();
            }
        }
    }
    return _executeToolInner(name, args, messageIndex, options);
}

// Live widget code shares its existing tool bridge and asynchronous callbacks
// with the widget. V1 cannot preserve a sub-agent's narrower roster there, so
// execute is root-chat-only (list remains available). Use trusted dispatch
// options, NEVER args or focused-chat fallback; ambiguous identity fails closed.
function _widgetEvalCallerError(options) {
    var id = options && options.chatId;
    var chat = typeof id === 'string' && typeof chats !== 'undefined' && chats && chats[id];
    if (!chat || chat.id !== id || chat._deleted) {
        return { success: false, code: 'UNTRUSTED_CONTEXT', error: 'widget_eval execution requires an identified, live top-level chat.' };
    }
    if (chat.isSubAgent || chat.subAgentId || chat.parentChatId) {
        return { success: false, code: 'RESTRICTED_CONTEXT', error: 'widget_eval execution is unsupported for sub-agents, including full-roster subs. List is allowed; ask the top-level agent to review and execute.' };
    }
    try {
        if (typeof SubAgents !== 'undefined' && SubAgents.getByChatId && SubAgents.getByChatId(id)) {
            return { success: false, code: 'RESTRICTED_CONTEXT', error: 'widget_eval execution is unsupported for sub-agent contexts.' };
        }
    } catch (error) {
        return { success: false, code: 'UNTRUSTED_CONTEXT', error: 'Cannot verify widget_eval caller identity.' };
    }
    return null;
}

async function _executeToolInner(name, args, messageIndex, options) {
    // HTTP tools: hard timeout + 5s pending-handle notice (see _slowFetchDispatch).
    // The dispatcher re-enters here with options._sfCtx set, so every gate
    // below (approval, roster, counter) still runs exactly once.
    if (TOOL_FETCH_DEFAULT_TIMEOUT_MS[name] && !(options && options._sfCtx)) {
        return _slowFetchDispatch(name, args, messageIndex, options);
    }
    if (name === 'widget_eval' && args && args.action === 'eval') {
        var callerError = _widgetEvalCallerError(options);
        if (callerError) return callerError;
    }
    // Captured before the approval await: the foreground chat can change while a
    // prompt is open, and chat_id "current" must mean the chat the gate checked.
    var _chCaller = name === 'chat_history' ? resolveChatHistoryCaller(options) : null;
    var approval = await requestProgrammaticToolApproval(name, args, options);
    // Optional hook for callers that want to time EXECUTION only (the page
    // js_eval sandbox bridge below): fires once the approval verdict is in,
    // whether allowed or denied, so time the user spends on the approval
    // prompt is not counted against the nested tool's execution timeout.
    if (options && typeof options._onApprovalSettled === 'function') {
        try { options._onApprovalSettled(approval); } catch (eApprovalHook) {}
    }
    if (!approval.allowed) {
        var _deniedRes = { success: false, error: approval.error, _denied: true };
        if (approval.code) _deniedRes.code = approval.code;
        // Option D: the user's reason / "Deny & stop task" intent.
        if (approval.userMessage) _deniedRes.user_message = approval.userMessage;
        if (approval.userIntent) _deniedRes.intent = approval.userIntent;
        return _deniedRes;
    }

    // -------- Sub-agent dispatch gate (roster + call counter) --------
    // Two concerns for sub-agent chats:
    //   1. tool_roster: the deterministic per-sub roster set at spawn — the
    //      parent's full tool list, optionally narrowed by tool `profiles`
    //      (core/078-tool-profiles.js), minus the nested-delegation tools
    //      (spawn/stop/wake_sub_agent), which are denied unless the caller
    //      passed `allow_nested:true`. The model-visible list is
    //      already filtered by getEnabledTools, but the dispatch arm is the
    //      defense-in-depth boundary — if a denied tool slips through
    //      (skill tool, cache lag, js_eval bridge), this rejects it.
    //   2. tool-call COUNTER (display only): increment tool_calls_used so the
    //      Workers card / agent_status can show how much work a sub has done.
    //      There is NO cap and NO enforcement — nothing here can refuse or
    //      stop a sub. Read-only finalization tools (agent_status /
    //      report_to_parent / sleep_self), the handle helpers and nested
    //      (sandbox/widget) dispatches stay uncounted so the number reflects
    //      top-level productive model turns.
    if (typeof SubAgents !== 'undefined' && SubAgents.onToolCallInSubAgent) {
        var _subChatId = (options && options.chatId)
            || (typeof activeStreamingChatId !== 'undefined' ? activeStreamingChatId : null)
            || (typeof currentChatId !== 'undefined' ? currentChatId : null);
        // Roster gate. Sub-only tools (report_to_parent / sleep_self / agent_message)
        // are always allowed regardless of roster — the registry injects them as
        // SUB_ONLY_TOOLS at spawn, but a defensive check here means "a sub can
        // always finalize" even if the persisted record is somehow malformed.
        if (_subChatId && typeof chats !== 'undefined' && chats[_subChatId]
            && chats[_subChatId].isSubAgent && SubAgents.getById) {
            var _subRec = SubAgents.getById(chats[_subChatId].subAgentId);
            if (_subRec && Array.isArray(_subRec.tool_roster)) {
                var _alwaysAllowed = (name === 'report_to_parent'
                    || name === 'sleep_self'
                    || name === 'agent_message'
                    // get_tool_schema: pure metadata read (deferred tool
                    // loading). Persisted rosters from before the feature
                    // existed don't contain it, and a sub must always be
                    // able to fetch a cataloged tool's schema.
                    || name === 'get_tool_schema');
                // SKILL-PROVIDED TOOLS ARE NEVER ROSTER-DENIED.
                // Skill tools (run_audit, web_search, search_docs, …) are not
                // in the static TOOLS array and are not members of any entry in
                // core/078-tool-profiles.js, so a profile-narrowed spawn roster
                // never contains them — yet a sub that reads the skill doc is
                // told to call them. Denying the call is the bug: the roster is
                // a REGISTRY-tool budget, not a skill gate. `isSkillTool`
                // (core/140-skills-engine.js) only returns true for a tool that
                // is actually registered under an active skill, so unknown /
                // nonexistent tool names still fall through to the deny branch
                // below with the same clear error.
                // NOTE: prefer isVisibleSkillTool over isSkillTool — it applies
                // the same devOnly gate as getActiveSkillTools(), so a tool from
                // a devOnly skill stays uncallable outside extension dev mode
                // instead of slipping through this roster bypass.
                var _skillToolCheck = (typeof isVisibleSkillTool === 'function')
                    ? isVisibleSkillTool
                    : (typeof isSkillTool === 'function' ? isSkillTool : null);
                if (!_alwaysAllowed && _skillToolCheck) {
                    try { _alwaysAllowed = _skillToolCheck(name); } catch (_e) { /* skill subsystem unavailable */ }
                }
                if (!_alwaysAllowed && _subRec.tool_roster.indexOf(name) === -1) {
                    var _nestedTools = (typeof SUBAGENT_NESTED_DELEGATION_TOOLS !== 'undefined') ? SUBAGENT_NESTED_DELEGATION_TOOLS : ['spawn_sub_agent', 'stop_sub_agent', 'wake_sub_agent'];
                    var _rosterErr;
                    if (_nestedTools.indexOf(name) !== -1) {
                        _rosterErr = 'Tool "' + name + '" is not available to this sub-agent. Nested-delegation tools (' + _nestedTools.join(', ') + ') require `allow_nested:true` at spawn.';
                    } else {
                        _rosterErr = 'Tool "' + name + '" is not in this sub-agent\'s tool roster'
                            + (Array.isArray(_subRec.profiles) && _subRec.profiles.length ? ' (spawn profiles: ' + _subRec.profiles.join(', ') + ')' : '')
                            + '. The parent chose the roster at spawn time — work within it, or report_to_parent if the task genuinely needs this tool.';
                    }
                    return { success: false, error: _rosterErr, _roster_denied: true };
                }
            }
        }
        // Status / lifecycle / handle-management tools are not counted — a
        // sub-agent pushing a `partial` update to the parent via agent_message,
        // or polling its own handles, is bookkeeping, not productive work, and
        // the displayed number should reflect the latter.
        // NESTED-CALL EXEMPTION: the counter counts TOP-LEVEL tool calls made
        // by the model's turn — ONE js_eval that fans out into N nested
        // executeTool calls is ONE unit of model work (the outer js_eval /
        // skill-tool call already counted when the model dispatched it).
        // fromSandbox marks every nested dispatch path: the page sandbox
        // bridge (this file), the offscreen 'sw-exec-tool' relay
        // (platform/extension/background.js), skill-tool JS
        // (core/140-skills-engine.js) and the eval runner
        // (core/085-eval-runner.js). fromWidget marks the html_widget
        // postMessage bridge (ui/070-dashboard-ui.js) — user-driven widget
        // clicks are not model turns at all. The roster gate above still
        // applies to nested calls (defense-in-depth is unchanged).
        var _nestedCall = !!(options && (options.fromSandbox || options.fromWidget));
        var _exemptFromCount = _nestedCall
            || (name === 'agent_status'
            || name === 'report_to_parent'
            || name === 'sleep_self'
            || name === 'agent_message'
            || name === 'await_handle'
            || name === 'await_any'
            || name === 'await_all');
        if (!_exemptFromCount) {
            // Bookkeeping only — onToolCallInSubAgent bumps the display counter
            // and returns nothing. Never gate dispatch on its result.
            SubAgents.onToolCallInSubAgent(_subChatId);
        }
    }

    // -------- Deferred-tool argument validation --------
    // In deferred mode a cataloged tool can be called NATIVELY without its
    // schema ever having been declared in the request. Lightweight checks
    // (required params + primitive types — validateArgsAgainstToolSchema in
    // core/080-tools.js) catch schema-blind calls; the failure carries the
    // FULL schema so the model self-corrects from the tool_result without a
    // get_tool_schema round-trip. Runs AFTER the approval + roster gates
    // (no permission bypass) and only when the flag is ON — flag-OFF
    // behavior is untouched.
    if (typeof isDeferredToolsActive === 'function' && isDeferredToolsActive()
        && typeof isDeferredToolName === 'function' && isDeferredToolName(name)
        && typeof validateArgsAgainstToolSchema === 'function') {
        var _deferredArgCheck = validateArgsAgainstToolSchema(name, args, options);
        if (_deferredArgCheck) {
            return {
                success: false,
                error: 'Invalid arguments for "' + name + '": ' + _deferredArgCheck.error
                    + ' The full schema is included in this result — correct the call and retry.',
                schema: _deferredArgCheck.schema
            };
        }
    }

    // -------- Disabled-instance guard --------
    // A per-instance "disabled" flag (chrome.storage.local.disabledInstances,
    // toggled from the header instance picker \u2014 setInstanceDisabled in
    // platform-bridge.js) means the AGENT must never target that instance.
    // Two paths are covered: (1) any tool call that EXPLICITLY targets an
    // instance via args.instance; (2) instance-affecting tools (ServiceNow
    // data tools + the browser-driving iframe_tool) that act on the ACTIVE
    // instance when args.instance is absent \u2014 without this second arm the
    // agent could still drive a disabled instance through its live tab.
    // Instance-agnostic tools (js_eval, widgets, documents, sub-agent tools,
    // screenshots, \u2026) are deliberately NOT listed and never blocked. The
    // user can still switch to / browse a disabled instance manually.
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local
        && typeof Platform !== 'undefined' && typeof Platform.resolveInstanceUrl === 'function') {
        var _digUrl = null;
        if (args && args.instance) {
            _digUrl = Platform.resolveInstanceUrl(args.instance);
        } else if (name === 'servicenow_api' || name === 'servicenow_run_script'
                || name === 'servicenow_diff_edit' || name === 'eval_runner'
                || name === 'iframe_tool') {
            _digUrl = Platform.resolveInstanceUrl(null); // active instance
        }
        if (_digUrl) {
            var _digMap = await new Promise(function(r) {
                try { chrome.storage.local.get('disabledInstances', function(d) { r((d && d.disabledInstances) || {}); }); }
                catch (e) { r({}); }
            });
            if (_digMap[String(_digUrl).replace(/\/+$/, '')]) {
                return { success: false, error: 'Instance "' + ((args && args.instance) || _digUrl) + '" is disabled for agent use (toggle in the header instance picker). Target another instance or ask the user to re-enable it.' };
            }
        }
    }

    // -------- Handle helper tools (sub-agent spawn handles) --------
    if (name === 'await_handle'
        || name === 'await_any' || name === 'await_all') {
        if (typeof Handles === 'undefined') {
            return { success: false, error: 'Handle registry not loaded — handle collection unavailable.' };
        }
        // Nested callers (sandbox / widget bridge / internal) never inherit the
        // foreground/streaming chat: handles are chat-scoped, so guessing would
        // await (or cancel) another chat's handle. Fail closed instead.
        var _nestedH = !!(options && (options.fromSandbox || options.fromWidget || options.parentToolCallId));
        var chatIdH = (options && options.chatId) || (_nestedH ? null
            : ((typeof activeStreamingChatId !== 'undefined' ? activeStreamingChatId : null) || (typeof currentChatId !== 'undefined' ? currentChatId : null)));
        if (!chatIdH && _nestedH) {
            return { success: false, code: 'CHAT_UNRESOLVED', error: name + ': the calling chat could not be identified (nested call without chatId); refusing to guess a chat.' };
        }
        // P1d: when a TERMINAL snapshot for a sub-agent spawn handle is handed
        // to the caller, stamp report_collected on the sub's persisted record
        // (SubAgents.markCollected is a cheap scan; non-spawn handles simply
        // match nothing). Why: handles are in-memory, so after an MV3 SW
        // restart `report_collected:false` is the only durable signal that a
        // report was produced but never delivered — the rehydrated handle can
        // then be re-awaited/polled to replay it.
        var _stampCollected = function(snap) {
            try {
                if (snap && snap.handle && snap.status
                    && snap.status !== 'pending' && snap.status !== 'unknown'
                    && typeof SubAgents !== 'undefined' && SubAgents.markCollected) {
                    SubAgents.markCollected(chatIdH, snap.handle);
                }
            } catch (_) { /* best-effort bookkeeping */ }
        };
        if (name === 'await_handle') {
            if (!args || !args.handle) return { success: false, error: 'await_handle requires `handle`.' };
            if (args.cancel === true) {
                var _sfc = _sfCtxByHandle[args.handle];
                if (!_sfc || _sfc.chatId !== chatIdH) {
                    var _cEntry = Handles.get(chatIdH, args.handle);
                    return { success: false, error: _cEntry
                        ? 'cancel:true only applies to pending background request handles (servicenow_api / servicenow_run_script / servicenow_diff_edit / web_fetch). Use stop_sub_agent for sub-agents.'
                        : 'unknown handle: ' + args.handle, snapshot: _cEntry ? Handles.snapshot(_cEntry) : undefined };
                }
                _sfAbort(_sfc);
                var _cRes = Handles.cancel(chatIdH, args.handle, 'cancelled by agent (await_handle cancel:true)');
                return { success: !!_cRes.ok, cancelled: !!_cRes.ok, error: _cRes.ok ? undefined : _cRes.error, snapshot: Handles.poll(chatIdH, args.handle) };
            }
            var timeoutMsAH = awaitTimeoutMs(args.timeout_ms);
            // Pool-deadlock prevention (Phase 5): if the caller is a sub-agent
            // and the target handle is a spawn handle (i.e. waiting on a
            // descendant), release the parent sub's pool slot for the duration
            // of the await. Otherwise four concurrent nested awaits = global
            // deadlock (pool size = 2, nothing free to start the grandchildren).
            var _parkedAid = _maybeParkForChildAwait(chatIdH, args.handle);
            try {
                var snapAH = await Handles.await(chatIdH, args.handle, timeoutMsAH);
                _stampCollected(snapAH); // P1d: report delivered to the parent
                return { success: true, snapshot: snapAH };
            } finally {
                if (_parkedAid && typeof SubAgents !== 'undefined' && SubAgents.unparkAfterAwait) {
                    try { SubAgents.unparkAfterAwait(_parkedAid); } catch (_) {}
                }
            }
        }
        if (name === 'await_any') {
            if (!args || !Array.isArray(args.handles) || !args.handles.length) {
                return { success: false, error: 'await_any requires a non-empty `handles` array.' };
            }
            var timeoutMsAY = awaitTimeoutMs(args.timeout_ms);
            var _parkedAidAY = _maybeParkForChildAwaitMulti(chatIdH, args.handles);
            try {
                var anyRes = await Handles.awaitAny(chatIdH, args.handles, timeoutMsAY);
                // anyRes is already { handle, snapshot, timeout, pendingSnapshots? }
                if (anyRes && anyRes.snapshot) _stampCollected(anyRes.snapshot); // P1d
                return Object.assign({ success: true }, anyRes);
            } finally {
                if (_parkedAidAY && typeof SubAgents !== 'undefined' && SubAgents.unparkAfterAwait) {
                    try { SubAgents.unparkAfterAwait(_parkedAidAY); } catch (_) {}
                }
            }
        }
        if (name === 'await_all') {
            if (!args || !Array.isArray(args.handles) || !args.handles.length) {
                return { success: false, error: 'await_all requires a non-empty `handles` array.' };
            }
            var timeoutMsAA = awaitTimeoutMs(args.timeout_ms);
            var _parkedAidAA = _maybeParkForChildAwaitMulti(chatIdH, args.handles);
            try {
                var allRes = await Handles.awaitAll(chatIdH, args.handles, timeoutMsAA);
                if (allRes && Array.isArray(allRes.snapshots)) {
                    allRes.snapshots.forEach(_stampCollected); // P1d
                }
                // allRes is { snapshots: [...], timedOut }. Forward the FULL
                // uniform shape (mirrors the await_any arm's Object.assign) so
                // the agent sees `timedOut` — the top-level partial-result flag
                // the v1.1.0 changelog promised. Hand-picking only `snapshots`
                // here silently dropped it at the dispatch boundary, defeating
                // the registry-layer fix and forcing callers to re-scan every
                // snapshot for status:'pending'.
                return Object.assign({ success: true }, allRes);
            } finally {
                if (_parkedAidAA && typeof SubAgents !== 'undefined' && SubAgents.unparkAfterAwait) {
                    try { SubAgents.unparkAfterAwait(_parkedAidAA); } catch (_) {}
                }
            }
        }
    }

    // -------- Sub-agent runtime tools (Phase 2) --------
    // All seven dispatch to SubAgents.* in src/js/core/097-sub-agent-registry.js.
    // ctx carries the chatId so the registry can resolve parent/sub identity
    // (a sub calling report_to_parent / sleep_self uses ctx.chatId to look up
    // its own record).
    if (name === 'spawn_sub_agent'
        || name === 'report_to_parent'
        || name === 'agent_status'
        || name === 'wake_sub_agent'
        || name === 'stop_sub_agent'
        || name === 'sleep_self'
        || name === 'agent_message') {
        if (typeof SubAgents === 'undefined') {
            return { success: false, error: 'Sub-agent registry not loaded.' };
        }
        var subCtxChatId = (options && options.chatId)
            || (typeof activeStreamingChatId !== 'undefined' ? activeStreamingChatId : null)
            || (typeof currentChatId !== 'undefined' ? currentChatId : null);
        // Nested callers must not inherit the foreground/streaming chat as the
        // parent/sub identity; noFallback stops the registry's own fallback too.
        var _subNested = !!(options && (options.fromSandbox || options.fromWidget || options.parentToolCallId));
        if (_subNested) subCtxChatId = (options && options.chatId) || null;
        var subCtx = { chatId: subCtxChatId, noFallback: _subNested };
        if (name === 'spawn_sub_agent')  return SubAgents.spawn(args, subCtx);
        if (name === 'report_to_parent') return SubAgents.report(args, subCtx);
        if (name === 'agent_status')     return SubAgents.status(args, subCtx);
        if (name === 'wake_sub_agent')   return SubAgents.wake(args, subCtx);
        if (name === 'stop_sub_agent')   return SubAgents.stop(args, subCtx);
        if (name === 'sleep_self')       return SubAgents.sleep(args, subCtx);
        if (name === 'agent_message')    return SubAgents.message(args, subCtx);
    }

    // Execute the tool
    if (name === 'js_eval') {
        try {
            // Nested callers (sandbox / widget bridge / internal) never guess the
            // chat from the foreground globals: inner chat-bound tools must refuse.
            var _jsNested = !!(options && (options.fromSandbox || options.fromWidget || options.parentToolCallId));
            var chatId = (options && options.chatId) || (_jsNested ? null
                : ((typeof activeStreamingChatId !== 'undefined' && activeStreamingChatId)
                    || (typeof currentChatId !== 'undefined' ? currentChatId : null)));

            // Test authority is a host-only opaque key, never a js_eval argument.
            var _testKey = options && options._testRunContext;
            if (_testKey && !(typeof Platform !== 'undefined' && Platform.isWorker)) {
                return { success: true, result: await TestRunPolicy.runFrame({
                    registry: TestRunPolicy.registry, context: _testKey,
                    code: args.code, document: document, window: window,
                    signal: options._testRunSignal,
                    onProgress: options._testRunOnProgress,
                    dispatch: function(tool, toolArgs, id) {
                        if (tool === '__sandbox_sleep') return new Promise(function(resolve) { setTimeout(function() { resolve({ __sleep_ok: true }); }, toolArgs.ms); });
                        return executeTool(tool, toolArgs, messageIndex, {
                            chatId: chatId, fromSandbox: true,
                            toolCallId: 'prog_' + (options.toolCallId || 'test') + '_' + id,
                            parentToolCallId: options.toolCallId
                        });
                    }
                }) };
            }

            // SW context bridges js_eval to the offscreen helper which
            // hosts the real sandbox iframe. Page context falls through
            // to the existing DOM-based path further below.
            if (typeof Platform !== 'undefined' && Platform.isWorker) {
                // Same Unicode sanitization regex as the DOM path below, written
                // with \uXXXX escapes to keep both branches byte-identical and
                // immune to silent desync if an editor normalizes one branch.
                var sanitizedCodeSw = args.code
                    .replace(/[\u2018\u2019\u02BC\u02B9]/g, "'")
                    .replace(/[\u201C\u201D]/g, '"')
                    .replace(/[\u02CB\u0060\u2032\u02B4]/g, '`');
                // INACTIVITY timeout (not a hard cap): callOffscreenHelper's timeoutMs
                // only gates offscreen READINESS, not execution — race the call so a
                // HUNG sandbox can't stall the agent run forever, but reset the clock
                // on every inner sandbox tool call (_sandboxActivity, touched at the
                // top of executeTool via the 'sw-exec-tool' relay) so long multi-call
                // orchestrations (> 5 min) survive. The rejection falls through to
                // the catch below, which returns {success:false}.
                var _swEvalTimer = null;
                // Per invocation, not per chat: a nested/sibling eval must survive
                // this eval's timeout. Abort also prevents dispatch after late readiness.
                var _swEvalAbort = new AbortController();
                var _testAbort = function() { _swEvalAbort.abort(); };
                if (_testKey && options._testRunSignal) {
                    TestRunPolicy.registry.descriptor(_testKey);
                    if (options._testRunSignal.aborted) _testAbort();
                    else options._testRunSignal.addEventListener('abort', _testAbort, { once: true });
                }
                var swEvalResult;
                // Test frames get a PER-CALL activity clock, not one keyed by chatId:
                // worker-served runs (Reload preflight via rtServeWorkerRequest) are
                // chat-less, so _sandboxActivity[chatId] could never move and every
                // shard longer than 5 minutes was killed while still working. The
                // background transport stamps it (by its own sandbox request id) on
                // every relayed inner tool call and on every relayed progress event,
                // which is also forwarded to the host-only _testRunOnProgress hook.
                var _testLast = 0;
                var _swHelperPayload = {
                    code: _testKey ? args.code : sanitizedCodeSw,
                    _testRunContext: _testKey || null,
                    chatId: chatId,
                    messageIndex: messageIndex,
                    // Plumb the js_eval toolCallId down so display calls from
                    // inside the sandbox can eager-render attached to this
                    // tool's result slot. See executeDisplay's eager-render path.
                    parentToolCallId: options && options.toolCallId,
                    globals: { lastLargeResponse: (chatId && lastLargeResponseByChatId[chatId]) || null } // CONC-FIX: this chat's own slot, not the shared global
                };
                if (_testKey) {
                    _swHelperPayload._onActivity = function(progress) {
                        _testLast = Date.now();
                        if (progress && typeof options._testRunOnProgress === 'function') {
                            try { options._testRunOnProgress(progress); } catch (_pe) { /* display only */ }
                        }
                    };
                }
                if (chatId) _sandboxEvalCount[chatId] = (_sandboxEvalCount[chatId] || 0) + 1; // PR383-F1
                try {
                    swEvalResult = await Promise.race([
                        Platform.callOffscreenHelper('helper-js-eval', _swHelperPayload, 5 * 60 * 1000, _swEvalAbort.signal),
                        new Promise(function(_, rej) {
                            var _swLast = Date.now();
                            _swEvalTimer = setInterval(function() {
                                // RES-1: an inner tool call is still in flight —
                                // the sandbox is legitimately busy awaiting it,
                                // so hold the inactivity clock. PR383-F2: the hold
                                // is capped — a wedged orphan call (sandbox already
                                // received its 30s bridge timeout) can't disable
                                // the kill switch forever.
                                if (chatId && _sandboxPending[chatId] > 0) {
                                    var _heldSw = _sandboxActivity[chatId] || _swLast;
                                    if (Date.now() - _heldSw < _SANDBOX_HOLD_MAX_MS) return;
                                }
                                var _act = chatId && _sandboxActivity[chatId];
                                if (_act && _act > _swLast) _swLast = _act;
                                if (_testLast > _swLast) _swLast = _testLast;
                                if (Date.now() - _swLast >= 5 * 60 * 1000) {
                                    rej(new Error('js_eval timed out after 5 minutes of inactivity (no tool calls or completion)'));
                                    // H18: a sync-looping eval freezes the offscreen document;
                                    // ping it and let background.js recreate it if wedged.
                                    // Fire-and-forget: the caller gets the timeout error now
                                    // and the user code is never re-run.
                                    try {
                                        if (typeof self !== 'undefined' && self && typeof self.checkOffscreenResponsive === 'function') {
                                            Promise.resolve(self.checkOffscreenResponsive('js_eval timeout')).catch(function() {});
                                        }
                                    } catch (_pingErr) { /* health check is best-effort */ }
                                }
                            }, 15000);
                        })
                    ]);
                } finally {
                    if (_swEvalTimer) clearInterval(_swEvalTimer);
                    if (_testKey && options._testRunSignal) options._testRunSignal.removeEventListener('abort', _testAbort);
                    // Promise.race alone only abandons the helper promise. Dispose
                    // its exact iframe on timeout; completed calls already detached
                    // the abort listener, so normal success/error remain unchanged.
                    _swEvalAbort.abort();
                    _sandboxEvalCleanup(chatId); // RES-1 + PR383-F1 (last-eval-out teardown)
                }
                var jsEvalResultSw = { success: true, result: swEvalResult };
                if (swEvalResult && swEvalResult._images && Array.isArray(swEvalResult._images) && swEvalResult._images.length > 0) {
                    var imgsSw = swEvalResult._images.filter(function(img) { return img && img.base64; });
                    delete swEvalResult._images;
                    var ssMsgsSw = await Promise.all(imgsSw.map(async function(img) {
                        var ssId = newFileId();
                        var imgW = img.width || null;
                        var imgH = img.height || null;
                        // Look up dimensions from screenshots stored during this js_eval execution
                        if ((!imgW || !imgH) && chatId) {
                            var jsChatSw = chats[chatId];
                            if (jsChatSw && jsChatSw.screenshots) {
                                if (img.screenshot_id && jsChatSw.screenshots[img.screenshot_id]) {
                                    var storedSw = jsChatSw.screenshots[img.screenshot_id];
                                    imgW = imgW || storedSw.width;
                                    imgH = imgH || storedSw.height;
                                } else {
                                    var b64PrefixSw = img.base64 ? img.base64.substring(0, 200) : '';
                                    for (var ssKeySw in jsChatSw.screenshots) {
                                        var ssSw = jsChatSw.screenshots[ssKeySw];
                                        if (ssSw.base64 && ssSw.base64.substring(0, 200) === b64PrefixSw) {
                                            imgW = imgW || ssSw.width;
                                            imgH = imgH || ssSw.height;
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                        var resized = await resizeImageIfNeeded(img.base64);
                        return {
                            role: 'screenshot',
                            base64: resized.base64,
                            name: img.name || null,
                            description: img.description || 'Image from js_eval',
                            timestamp: Date.now(),
                            width: resized.width,
                            height: resized.height,
                            screenshot_id: ssId,
                            file_id: ssId
                        };
                    }));
                    ssMsgsSw = await _validModelImageRows(ssMsgsSw, swEvalResult);
                    if (ssMsgsSw.length === 1) jsEvalResultSw._screenshotMessage = ssMsgsSw[0];
                    else if (ssMsgsSw.length > 1) jsEvalResultSw._screenshotMessages = ssMsgsSw;
                }
                return jsEvalResultSw;
            }

            var sandbox = document.createElement('iframe');
            sandbox.style.display = 'none';
            var sandboxMessageHandler = null;

            // Sanitize code: convert Unicode lookalike characters to ASCII equivalents
            var sanitizedCode = args.code
                .replace(/[\u2018\u2019\u02BC\u02B9]/g, "'")
                .replace(/[\u201C\u201D]/g, '"')
                .replace(/[\u02CB\u0060\u2032\u02B4]/g, '`');

            var MSG_TOOL_CALL = 'sandboxToolCall';
            var MSG_TOOL_RESULT = 'sandboxToolResult';
            var MSG_DONE = 'sandboxDone';

            // Promise to wait for result
            var resultPromise = new Promise(function(resolveMain, rejectMain) {
                function handleSandboxMessage(e) {
                    if (e.source !== sandbox.contentWindow) return;

                    // Sandbox ready -> send code to execute
                    if (e.data && e.data.type === 'sandboxReady') {
                        sandbox.contentWindow.postMessage({ type: 'sandboxExec', code: sanitizedCode, globals: { lastLargeResponse: (chatId && lastLargeResponseByChatId[chatId]) || null } }, '*'); // CONC-FIX: this chat's own slot, not the shared global
                    } else if (e.data && e.data.type === MSG_TOOL_CALL) {
                        // Pass the OUTER js_eval's toolCallId as parentToolCallId
                        // so placeholder-based tools (display) can attach their
                        // render to the parent's tool_result slot — see
                        // executeDisplay's eager-render path. Without this,
                        // displays created via `executeTool('display', ...)`
                        // from inside the sandbox silently never render
                        // (placeholder string never makes it to the agent's reply).
                        // STABLE toolCallId (double-approval fix) — mirror of the
                        // offscreen bridge in platform/extension/offscreen-helper.js.
                        // Derive a deterministic `prog_<parent>_<callCounter>` id so an
                        // inner 'ask' tool (e.g. web_fetch) that the agent loop
                        // re-dispatches (reload / replay) matches its persisted
                        // approval instead of re-prompting. Must START WITH 'prog_'
                        // so executePendingApprovedTools keeps skipping it (no
                        // double-execution) and must be a STRING (bare numeric d.id
                        // throws on .startsWith).
                        // EXECUTION-only timeout: the 30s clock must NOT include the
                        // time the user spends on an approval prompt. Previously the
                        // timer started at dispatch, so a slow approve (> 30s) made the
                        // sandbox see "timed out" while the tool still ran on approve
                        // (duplicate writes on retry). The timer is armed by the
                        // _onApprovalSettled hook (fired in _executeToolInner once the
                        // verdict is in), i.e. only from the moment execution begins.
                        var _execTimer = null;
                        var _armExecTimeout = null;
                        var timeoutPromise = new Promise(function(_, rej) {
                            _armExecTimeout = function() {
                                if (_execTimer) return;
                                _execTimer = setTimeout(function() { rej(new Error('Tool call timed out after 30s')); }, 30000);
                            };
                        });
                        var _clearExecTimeout = function() {
                            if (_execTimer) { clearTimeout(_execTimer); _execTimer = null; }
                        };
                        var toolPromise = executeTool(e.data.name, e.data.args, messageIndex, {
                            chatId: chatId,
                            fromSandbox: true,
                            toolCallId: 'prog_' + ((options && options.toolCallId) || 'np') + '_' + e.data.id,
                            parentToolCallId: options && options.toolCallId,
                            _onApprovalSettled: function() { if (_armExecTimeout) _armExecTimeout(); }
                        });
                        Promise.race([toolPromise, timeoutPromise])
                            .then(async function(result) {
                                _clearExecTimeout();
                                if (result && result._screenshotMessage) {
                                    var ssMsg = result._screenshotMessage;
                                    if (ssMsg.screenshot_id) {
                                        var jsChat = chats[chatId];
                                        if (jsChat) {
                                            if (!jsChat.screenshots) jsChat.screenshots = {};
                                            jsChat.screenshots[ssMsg.screenshot_id] = { base64: ssMsg.base64, name: ssMsg.name, width: ssMsg.width, height: ssMsg.height, timestamp: ssMsg.timestamp, description: ssMsg.description };
                                            // MEMFIX: cap the per-chat screenshots map (~20, LRU by
                                            // timestamp) — mirrors the skills-sandbox cap in
                                            // core/140-skills-engine.js; an unbounded map grows the
                                            // chat by ~1-2MB per sandbox screenshot forever.
                                            try {
                                                var _ssKeys = Object.keys(jsChat.screenshots);
                                                var _SS_CAP = 20;
                                                if (_ssKeys.length > _SS_CAP) {
                                                    _ssKeys.sort(function(a, b) { return (jsChat.screenshots[a].timestamp || 0) - (jsChat.screenshots[b].timestamp || 0); });
                                                    for (var _ei = 0; _ei < _ssKeys.length - _SS_CAP; _ei++) {
                                                        delete jsChat.screenshots[_ssKeys[_ei]];
                                                    }
                                                }
                                            } catch (eCap) {}
                                            // Register in the file index so screenshot_by_id/getFile resolve it
                                            // immediately, and AWAIT the persistence write BEFORE the id is
                                            // posted back to the running js_eval code (avoids a phantom id).
                                            if (typeof registerFile === 'function') registerFile(ssMsg.screenshot_id, { type: 'screenshots_map', chatId: chatId });
                                            try { await saveChatsToStorage(); } catch (e) {}
                                        }
                                    }
                                    result.base64 = ssMsg.base64;
                                    result.width = ssMsg.width;
                                    result.height = ssMsg.height;
                                    result.screenshot_id = ssMsg.screenshot_id || result.screenshot_id;
                                    delete result._screenshotMessage;
                                }
                                sandbox.contentWindow.postMessage({ type: MSG_TOOL_RESULT, id: e.data.id, result: result }, '*');
                            })
                            .catch(function(err) {
                                _clearExecTimeout();
                                sandbox.contentWindow.postMessage({ type: MSG_TOOL_RESULT, id: e.data.id, error: err.message }, '*');
                            });
                    } else if (e.data && e.data.type === MSG_DONE) {
                        window.removeEventListener('message', handleSandboxMessage);
                        sandboxMessageHandler = null;
                        if (e.data.error) rejectMain(new Error(e.data.error));
                        else resolveMain(e.data.result);
                    }
                }
                sandboxMessageHandler = handleSandboxMessage;
                window.addEventListener('message', handleSandboxMessage);

                sandbox.src = 'sandbox.html';
                document.body.appendChild(sandbox);
            });

            // INACTIVITY timeout (not a hard cap) — the clock resets on every inner
            // sandbox tool call (_sandboxActivity, touched at the top of executeTool
            // when fromSandbox:true), so long multi-call orchestrations (> 5 min)
            // survive while a sandbox that goes silent for 5 minutes is killed.
            // On timeout the rejection falls through to the catch below, which
            // removes the sandbox iframe and its message listener.
            var _jsEvalTimer = null;
            var result;
            if (chatId) _sandboxEvalCount[chatId] = (_sandboxEvalCount[chatId] || 0) + 1; // PR383-F1
            try {
                result = await Promise.race([
                    resultPromise,
                    new Promise(function(_, rej) {
                        var _pgLast = Date.now();
                        _jsEvalTimer = setInterval(function() {
                            // RES-1: hold the inactivity clock while an inner
                            // tool call is still in flight (see _sandboxPending).
                            // PR383-F2: capped hold — see _SANDBOX_HOLD_MAX_MS.
                            if (chatId && _sandboxPending[chatId] > 0) {
                                var _heldPg = _sandboxActivity[chatId] || _pgLast;
                                if (Date.now() - _heldPg < _SANDBOX_HOLD_MAX_MS) return;
                            }
                            var _act = chatId && _sandboxActivity[chatId];
                            if (_act && _act > _pgLast) _pgLast = _act;
                            if (Date.now() - _pgLast >= 5 * 60 * 1000) {
                                rej(new Error('js_eval timed out after 5 minutes of inactivity (no tool calls or completion)'));
                            }
                        }, 15000);
                    })
                ]);
            } finally {
                if (_jsEvalTimer) clearInterval(_jsEvalTimer);
                _sandboxEvalCleanup(chatId); // RES-1 + PR383-F1 (last-eval-out teardown)
            }
            document.body.removeChild(sandbox);
            var jsEvalResult = { success: true, result: result };
            // Extract _images from result: model-controlled image passing
            if (result && result._images && Array.isArray(result._images) && result._images.length > 0) {
                var imgs = result._images.filter(function(img) { return img && img.base64; });
                delete result._images;
                var screenshotMsgs = await Promise.all(imgs.map(async function(img) {
                    var ssId = newFileId();
                    var imgW = img.width || null;
                    var imgH = img.height || null;
                    // Look up dimensions from screenshots stored during this js_eval execution
                    if ((!imgW || !imgH) && chatId) {
                        var jsChat = chats[chatId];
                        if (jsChat && jsChat.screenshots) {
                            // Try matching by screenshot_id first, then by base64 prefix
                            if (img.screenshot_id && jsChat.screenshots[img.screenshot_id]) {
                                var stored = jsChat.screenshots[img.screenshot_id];
                                imgW = imgW || stored.width;
                                imgH = imgH || stored.height;
                            } else {
                                // Match by base64 prefix (first 200 chars avoids full string comparison)
                                var b64Prefix = img.base64 ? img.base64.substring(0, 200) : '';
                                for (var ssKey in jsChat.screenshots) {
                                    var ss = jsChat.screenshots[ssKey];
                                    if (ss.base64 && ss.base64.substring(0, 200) === b64Prefix) {
                                        imgW = imgW || ss.width;
                                        imgH = imgH || ss.height;
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    // Downscale only if the long edge exceeds SCREENSHOT_MAX_LONG_EDGE (3000px,
                    // the cross-provider safe cap), then compress >4.5MB
                    var resized = await resizeImageIfNeeded(img.base64);
                    return {
                        role: 'screenshot',
                        base64: resized.base64,
                        name: img.name || null,
                        description: img.description || 'Image from js_eval',
                        timestamp: Date.now(),
                        width: resized.width,
                        height: resized.height,
                        screenshot_id: ssId,
                        file_id: ssId
                    };
                }));
                screenshotMsgs = await _validModelImageRows(screenshotMsgs, result);
                if (screenshotMsgs.length === 1) {
                    jsEvalResult._screenshotMessage = screenshotMsgs[0];
                } else if (screenshotMsgs.length > 1) {
                    jsEvalResult._screenshotMessages = screenshotMsgs;
                }
            }
            return jsEvalResult;
        } catch (e) {
            // sandbox / sandboxMessageHandler are only defined on the DOM
            // fallback path (page bundle) — they're undefined in the SW
            // worker context that bridges to offscreen.
            if (typeof sandboxMessageHandler !== 'undefined' && sandboxMessageHandler) {
                try { window.removeEventListener('message', sandboxMessageHandler); } catch (cleanupErr) {}
            }
            if (typeof sandbox !== 'undefined' && sandbox && sandbox.parentNode) {
                try { sandbox.parentNode.removeChild(sandbox); } catch (cleanupErr) {}
            }
            // B2-JS-EVAL-ERROR-SURFACE:BEGIN (sliced by test/tool-error-surfacing.test.js)
            // Never swallow a sandbox/offscreen failure. SW errors (background.js)
            // read 'OFFSCREEN_<CODE>: sentence' and/or keep callOffscreenHelper's
            // /not available/ wording. error_code = first OFFSCREEN_* token, else
            // OFFSCREEN_UNAVAILABLE for an offscreen/sandbox 'not available'
            // message; any other error keeps the pre-B2 {success:false, error}.
            var _jsErrMsg = (e && e.message) || (e != null ? String(e) : '');
            var _jsErrCode = (_jsErrMsg.match(/\bOFFSCREEN_[A-Z_]+\b/) || [])[0] ||
                (/not available/i.test(_jsErrMsg) && /offscreen|sandbox/i.test(_jsErrMsg) ? 'OFFSCREEN_UNAVAILABLE' : null);
            var _jsErrHint = 'Hint: Reload the extension; if the problem persists, check chrome://extensions \u2192 AppAgent \u2192 Errors.';
            if (_jsErrCode) return { success: false, error: 'js_eval sandbox unavailable: ' + _jsErrMsg + '\n' + _jsErrHint, error_code: _jsErrCode };
            // Realm-safe (no instanceof): an Error object with an empty message,
            // e.g. new Error('') or new TypeError(''), stringifies to its bare name.
            var _jsErrNoMsg = e !== null && typeof e === 'object' && (e.message === '' || (!e.message && /^[A-Za-z]*Error$/.test(_jsErrMsg)));
            if (!_jsErrMsg || _jsErrMsg === 'undefined' || _jsErrMsg === '[object Object]' || _jsErrNoMsg) {
                return { success: false, error: 'js_eval failed without an error message (the sandbox may be unavailable).\n' + _jsErrHint };
            }
            return { success: false, error: (e && e.message) || _jsErrMsg };
            // B2-JS-EVAL-ERROR-SURFACE:END
        }
    } else if (name === 'connect_instance') {
        // Credential login (background.js snAutoLogin). SECURITY: the password
        // is only passed through to snAutoLogin — never stored, logged or
        // echoed back; the agent loop redacts it from the persisted transcript.
        var _ciRaw = String((args && args.instance) || '').trim();
        if (!_ciRaw) return { success: false, error: 'instance is required (URL or short name).' };
        if (!args.username || !args.password) return { success: false, error: 'username and password are required. Use only credentials the user gave you or an active skill provides — never guess.' };
        if (args.password === '[redacted]') {
            return { success: false, error: 'The password for this call was redacted from the transcript (it is never stored). Ask the user for the password again, then call connect_instance with it.' };
        }
        var _ciUrl = (typeof Platform !== 'undefined' && Platform.resolveInstanceUrl) ? Platform.resolveInstanceUrl(_ciRaw) : null;
        if (!_ciUrl) {
            _ciUrl = /^https?:\/\//i.test(_ciRaw) ? _ciRaw : 'https://' + _ciRaw.replace(/\.service-now\.com.*$/i, '') + '.service-now.com';
        }
        try { _ciUrl = new URL(_ciUrl).origin; } catch (e) { return { success: false, error: 'Invalid instance: ' + _ciRaw }; }
        if (!/^https:/.test(_ciUrl)) return { success: false, error: 'Only https instances are supported: ' + _ciUrl };
        var _ciDisabled = {};
        try {
            _ciDisabled = await new Promise(function(r) {
                chrome.storage.local.get('disabledInstances', function(d) { r((d && d.disabledInstances) || {}); });
            });
        } catch (e) { _ciDisabled = {}; }
        if (_ciDisabled[_ciUrl]) {
            return { success: false, error: 'Instance "' + _ciUrl + '" is disabled for agent use (toggle in the header instance picker). Ask the user to re-enable it.' };
        }
        var _ciLogin = (typeof self !== 'undefined' && self.snAutoLogin) || null;
        if (typeof _ciLogin !== 'function') return { success: false, error: 'connect_instance is only available in the extension service worker.' };
        var _ciRes;
        try { _ciRes = await _ciLogin(_ciUrl, { username: String(args.username), password: String(args.password) }); }
        catch (e) { return { success: false, error: 'connect_instance failed: ' + ((e && e.message) || e) }; }
        if (_ciRes && _ciRes.success) {
            try { if (Platform.refreshInstances) await Platform.refreshInstances(); } catch (e) {}
            var _ciOut = { success: true, instance: _ciRes.instance, userName: _ciRes.userName || '', tabId: _ciRes.tabId || null, alreadyConnected: !!_ciRes.alreadyConnected };
            // An existing session as ANOTHER user is still success:true (no login
            // was attempted) — keep the warning so the agent can tell the user.
            if (_ciRes.userMismatch) _ciOut.userMismatch = true;
            if (_ciRes.note) _ciOut.note = String(_ciRes.note);
            return _ciOut;
        }
        return { success: false, instance: _ciUrl, reason: (_ciRes && _ciRes.reason) || 'unknown', error: (_ciRes && _ciRes.error) || 'Login failed.' };
    } else if (name === 'list_instances') {
        // List all connected ServiceNow instances.
        // ALWAYS re-probe via Platform.refreshInstances() — the same live
        // snGetInstancesDetailed probe (background.js) the header instance
        // pill's picker fires on every open/focus (_refreshInstancePicker in
        // platform-bridge.js sends 'list-sn-instances-detailed'). Previously
        // this branch trusted the cached Platform.instances registry unless
        // args.refresh was passed — but in the SW that registry is only
        // seeded once at service-worker boot (worker/010-platform-stub.js
        // Platform.ready.then), so the tool reported stale/wrong data
        // (missing instances, dead tabs, flipped connected flags) while the
        // pill was correct. args.refresh is kept for backward compatibility
        // but a fresh probe is now always implied. On probe failure, fall
        // back to the last-known registry rather than erroring out.
        // Bounded (5s, the hard per-call cap; self.__snListInstancesMs overrides in
        // tests): a stuck probe must not hang the tool — fall back to the
        // last-known registry and say so (the probe may still land later). The
        // registry itself answers within ~4.5s with partial entries for slow origins.
        var _liCapMs = Math.min(5000, (typeof self !== 'undefined' && self && self.__snListInstancesMs) || 5000);
        var _liProbeWarning = null;
        if (Platform.refreshInstances) {
            var _liTO = {};
            var _liR = await new Promise(function(res) {
                var _t = setTimeout(function() { res(_liTO); }, _liCapMs);
                var _p; try { _p = Promise.resolve(Platform.refreshInstances()); } catch (e) { _p = Promise.resolve(null); }
                _p.then(function(v) { clearTimeout(_t); res(v); }, function() { clearTimeout(_t); res(null); });
            });
            if (_liR === _liTO) _liProbeWarning = 'Live instance probe timed out after ' + Math.round(_liCapMs / 1000) + 's; showing the last-known registry (a tab may be frozen or still loading).';
        }
        // Per-instance "disabled for agent" flags (toggled from the header
        // instance picker \u2014 setInstanceDisabled in platform-bridge.js, stored
        // under chrome.storage.local.disabledInstances). Disabled instances are
        // EXCLUDED from the targetable list and surfaced separately so the
        // agent knows they exist but must not use them.
        var _liDisabledMap = {};
        try {
            _liDisabledMap = await new Promise(function(r) {
                chrome.storage.local.get('disabledInstances', function(d) { r((d && d.disabledInstances) || {}); });
            });
        } catch (e) { _liDisabledMap = {}; }
        var _liNorm = function(u) { return String(u || '').replace(/\/+$/, ''); };
        var _liDisabled = Platform.instances.filter(function(inst) { return _liDisabledMap[_liNorm(inst.url)]; })
            .map(function(inst) { return { shortName: inst.shortName, url: inst.url, disabled: true }; });
        // include_roles: re-fetch DIRECT roles (inherited=false) per connected
        // instance instead of trusting the cached probe; errors surface per row.
        var _liFresh = {};
        if (args && args.include_roles) {
            await Promise.all(Platform.instances.filter(function(inst) { return inst.token && !_liDisabledMap[_liNorm(inst.url)]; }).map(async function(inst) {
                try {
                    var _tok = (await _sfTokenFor(inst.url, options && options._sfCtx)) || inst.token;
                    var _dr = await _liFetchDirectRoles(inst.url, _tok);
                    var _mt = false;
                    // maint: no direct roles + no user name + admin-level roles-table read.
                    // inst.userName belongs to inst.token only: a different (session/
                    // fallback) token is another identity (mirrors cUser in _rsCheckAdmin).
                    var _liUser = _tok === inst.token ? inst.userName : '';
                    if (typeof snMaintEligible === 'function' && snMaintEligible(_dr, true, _liUser)) {
                        _mt = await snDetectMaint(inst.url, _tok);
                        if (_mt) _dr = ['maint', 'admin'];
                    }
                    _liFresh[inst.url] = { roles: _dr, isMaint: _mt };
                } catch (e) { _liFresh[inst.url] = { error: 'roles lookup failed: ' + (e && e.message) }; }
            }));
        }
        // The extension's own tabs (app.html pages) and selfTabId = the tab hosting
        // this agent UI in full-tab mode (null in the sidepanel / unknown). Browser
        // actions REQUIRE an explicit tab_id; the own tab may be screenshotted /
        // read but never navigated.
        var _liExt = await _liExtensionTabInfo();
        var _liSnTabIds = [];
        Platform.instances.forEach(function(inst) { (inst.tabs || []).forEach(function(t) { if (t && t.id != null) _liSnTabIds.push(t.id); }); });
        var _liOther = await _liOtherTabInfo(_liSnTabIds);
        return {
            success: true,
            selfTabId: _liExt.selfTabId,
            extensionTabs: _liExt.extensionTabs,
            otherTabs: _liOther, // any other website tab — valid tab_id targets for iframe_tool / take_screenshot (restricted:true = browser-internal, navigate/close only)
            instances: Platform.instances.filter(function(inst) { return !_liDisabledMap[_liNorm(inst.url)]; }).map(function(inst) {
                var _fr = _liFresh[inst.url];
                if (_fr) return {
                    shortName: inst.shortName, url: inst.url,
                    activeTabs: (inst.tabs || []).map(function(t) { return { id: t.id, title: t.title, url: t.url }; }),
                    connected: !!inst.token, userName: inst.userName || '',
                    roles: _fr.roles || [], rolesSource: 'direct', rolesError: _fr.error,
                    isMaint: !!_fr.isMaint,
                    tabCount: (inst.tabs || []).length
                };
                return {
                    shortName: inst.shortName,
                    url: inst.url,
                    activeTabs: (inst.tabs || []).map(function(t) { return { id: t.id, title: t.title, url: t.url }; }),
                    connected: !!inst.token,
                    userName: inst.userName || '',
                    roles: inst.roles || [],
                    isMaint: !!inst.isMaint || (inst.roles || []).indexOf('maint') !== -1,
                    tabCount: (inst.tabs || []).length
                };
            }),
            disabledInstances: _liDisabled, // present but NOT targetable by the agent
            activeInstance: Platform.instanceUrl ? Platform.instanceUrl.replace(/^https?:\/\//, '').split('.')[0] : '',
            warning: _liProbeWarning || undefined
        };
    } else if (name === 'servicenow_api' && !(/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(args.table))) {
        return { success: false, error: 'Invalid table name: must be alphanumeric/underscores only' };
    } else if (name === 'servicenow_api' && args.sys_id && args.sys_id !== '-1' && !(/^[0-9a-fA-F]{32}$/.test(args.sys_id))) {
        return { success: false, error: 'Invalid sys_id: must be a 32-character hex string or -1' };
    } else if (name === 'servicenow_api' && args.table === 'attachment' && args.method === 'POST' && (args.attachment_data || args.attachment_file_id || args.attachment_source)) {
        // Attachment upload via /api/now/attachment/file. Bytes come from ONE of
        // attachment_data (base64/data URL), attachment_file_id (file store, e.g.
        // local_folder read) or attachment_source {folder, path} (connected folder)
        // — resolved by lfResolveBinaryInput (tools/170-local-folders.js).
        try {
            var _attachBin = null;
            if (args.attachment_file_id || args.attachment_source) {
                if (typeof lfResolveBinaryInput !== 'function') return { success: false, error: 'attachment_file_id/attachment_source need the local folders module' };
                // options: attachment_source reads are gated by local_folder:read.
                _attachBin = await lfResolveBinaryInput({ file_id: args.attachment_file_id, source: args.attachment_source }, options);
                if (!args.attachment_file_name && _attachBin.name) args = Object.assign({}, args, { attachment_file_name: _attachBin.name });
                if (!args.attachment_content_type && _attachBin.mime && _attachBin.mime !== 'application/octet-stream') args = Object.assign({}, args, { attachment_content_type: _attachBin.mime });
            }
            if (!args.attachment_file_name) return { success: false, error: 'attachment_file_name is required for attachment upload' };
            if (!args.attachment_table_name) return { success: false, error: 'attachment_table_name is required for attachment upload' };
            if (!args.attachment_table_sys_id) return { success: false, error: 'attachment_table_sys_id is required for attachment upload' };

            // Resolve target instance for attachments
            var _attachInstanceUrl = null;
            var _attachToken = null;
            if (args.instance) {
                _attachInstanceUrl = Platform.resolveInstanceUrl(args.instance);
                if (!_attachInstanceUrl) {
                    return { success: false, error: 'Unknown instance "' + args.instance + '". Use list_instances to see available instances.' };
                }
                _attachToken = await _sfTokenFor(_attachInstanceUrl, options && options._sfCtx);
                if (!_attachToken) {
                    return { success: false, error: 'Not connected or session expired — no token available for instance "' + args.instance + '". Log in to that instance in a browser tab (its session may have expired), or — if the user gave you (or a skill provides) credentials for it — log in with connect_instance.' };
                }
            }

            // Detect content type from file extension if not provided
            var contentType = args.attachment_content_type;
            if (!contentType) {
                var ext = (args.attachment_file_name.split('.').pop() || '').toLowerCase();
                var mimeMap = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', pdf: 'application/pdf', json: 'application/json', xml: 'application/xml', txt: 'text/plain', csv: 'text/csv', html: 'text/html', zip: 'application/zip', js: 'text/javascript', css: 'text/css' };
                contentType = mimeMap[ext] || 'application/octet-stream';
            }

            var bytes;
            if (_attachBin) {
                bytes = _attachBin.bytes;
            } else {
                // Decode base64 data (handle data URL prefix)
                var base64Raw = args.attachment_data;
                if (base64Raw.indexOf(',') !== -1) {
                    base64Raw = base64Raw.split(',')[1];
                }
                var binaryStr = atob(base64Raw);
                bytes = new Uint8Array(binaryStr.length);
                for (var bi = 0; bi < binaryStr.length; bi++) {
                    bytes[bi] = binaryStr.charCodeAt(bi);
                }
            }

            var attachUrl = '/api/now/attachment/file?table_name=' + encodeURIComponent(args.attachment_table_name) +
                '&table_sys_id=' + encodeURIComponent(args.attachment_table_sys_id) +
                '&file_name=' + encodeURIComponent(args.attachment_file_name);
            if (_attachInstanceUrl) attachUrl = _attachInstanceUrl + attachUrl;
            var _attachApiToken = _attachToken || Platform.getSessionToken() || '';
            var attachOpts = {
                method: 'POST',
                headers: {
                    'Content-Type': contentType,
                    'Accept': 'application/json',
                    'X-UserToken': _attachApiToken
                },
                body: (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) ? bytes.buffer : bytes.slice().buffer
            };
            var res = await _toolFetch(attachUrl, attachOpts, options && options._sfCtx, 30000);
            var _attachRespText = await res.text();
            var data;
            try { data = JSON.parse(_attachRespText); } catch(e) { data = { error: { message: 'Non-JSON response (HTTP ' + res.status + ')' } }; }
            // Track the upload in the chat's version history / Artifacts list
            // (skip only GENUINE cross-instance uploads).
            if (res.ok) {
                var _attachSysId = data && data.result && data.result.sys_id;
                if (_attachSysId) {
                    trackRecordMutation({
                        instanceUrl: (_attachInstanceUrl && !_isActiveInstanceUrl(_attachInstanceUrl)) ? _attachInstanceUrl : undefined,
                        chatId: (options && options.chatId) || ((options && (options.fromSandbox || options.fromWidget || options.parentToolCallId)) ? null : (activeStreamingChatId || currentChatId)),
                        table: 'sys_attachment',
                        sysId: _attachSysId,
                        displayName: args.attachment_file_name,
                        action: 'POST',
                        statusMessage: args.status_message || null,
                        messageIndex: messageIndex,
                        beforeVersion: null,
                        afterVersion: null
                    });
                }
            }
            return { success: res.ok, status: res.status, data: data };
        } catch (e) {
            return { success: false, error: e.message };
        }
    } else if (name === 'servicenow_api' && args.table === 'attachment' && (args.method === 'GET' || args.method === 'DELETE')) {
        // Attachment read/delete via /api/now/attachment. The generic Table API
        // branch below would hit /api/now/table/attachment, which ServiceNow
        // rejects with HTTP 400 'Invalid table attachment'. Mirror the same
        // instance/token resolution used by the upload (POST) branch above.
        //   GET  -> /api/now/attachment (or /api/now/attachment/{sys_id})
        //   DELETE -> /api/now/attachment/{sys_id} (sys_id required)
        try {
            if (args.method === 'DELETE' && !args.sys_id) {
                return { success: false, error: 'sys_id is required to DELETE an attachment.' };
            }
            // Resolve target instance for attachments
            var _atInstanceUrl = null;
            var _atToken = null;
            if (args.instance) {
                _atInstanceUrl = Platform.resolveInstanceUrl(args.instance);
                if (!_atInstanceUrl) {
                    return { success: false, error: 'Unknown instance "' + args.instance + '". Use list_instances to see available instances.' };
                }
                _atToken = await _sfTokenFor(_atInstanceUrl, options && options._sfCtx);
                if (!_atToken) {
                    return { success: false, error: 'Not connected or session expired — no token available for instance "' + args.instance + '" (' + _atInstanceUrl + '). Log in to that instance in a browser tab (its session may have expired), or — if the user gave you (or a skill provides) credentials for it — log in with connect_instance.' };
                }
            }

            // For DELETE tracking: grab the file name (display name) before the
            // attachment disappears. Best-effort — never blocks the delete.
            var _atCrossInstance = !!_atInstanceUrl && !_isActiveInstanceUrl(_atInstanceUrl);
            var _atDeleteName = null;
            if (args.method === 'DELETE') {
                try {
                    var _atMetaRes = await _toolFetch((_atCrossInstance ? _atInstanceUrl : '') + '/api/now/attachment/' + args.sys_id, {
                        headers: { 'Accept': 'application/json', 'X-UserToken': _atToken || Platform.getSessionToken() || '' }
                    }, options && options._sfCtx, 30000);
                    if (_atMetaRes.ok) {
                        var _atMeta = await _atMetaRes.json();
                        _atDeleteName = _atMeta && _atMeta.result && _atMeta.result.file_name;
                    }
                } catch (e) { /* best-effort display name only */ }
            }

            var atUrl = '/api/now/attachment';
            if (args.sys_id) atUrl += '/' + args.sys_id;
            if (args.method === 'GET') {
                var atParams = [];
                if (args.query) atParams.push('sysparm_query=' + encodeURIComponent(args.query));
                if (args.fields) atParams.push('sysparm_fields=' + encodeURIComponent(args.fields));
                if (args.limit) atParams.push('sysparm_limit=' + args.limit);
                // BUG2-NIT: track an explicit sysparm_limit in url_params so the
                // default-cap below doesn't double-add a limit param.
                var _atHasUrlLimit = false;
                if (args.url_params && typeof args.url_params === 'object') {
                    Object.keys(args.url_params).forEach(function(key) {
                        if (key === 'sysparm_limit') _atHasUrlLimit = true;
                        atParams.push(encodeURIComponent(key) + '=' + encodeURIComponent(args.url_params[key]));
                    });
                }
                // BUG2-NIT: a bare GET on table:'attachment' with no sys_id and no
                // limit lists EVERY attachment in the instance. When neither a sys_id
                // nor any limit (args.limit or an explicit sysparm_limit in url_params)
                // is supplied, apply a default sysparm_limit=1000 to avoid an unbounded
                // dump. An explicit limit/query still wins.
                if (!args.sys_id && !args.limit && !_atHasUrlLimit) {
                    atParams.push('sysparm_limit=1000');
                }
                if (atParams.length) atUrl += '?' + atParams.join('&');
            }
            if (_atInstanceUrl) atUrl = _atInstanceUrl + atUrl;

            var _atApiToken = _atToken || Platform.getSessionToken() || '';
            var atRes = await _toolFetch(atUrl, {
                method: args.method,
                headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'X-UserToken': _atApiToken }
            }, options && options._sfCtx, 30000);
            var atData;
            if (atRes.status === 204) {
                atData = {};
            } else {
                var _atRespText = await atRes.text();
                try { atData = JSON.parse(_atRespText); } catch (e) { atData = { error: { message: 'Non-JSON response (HTTP ' + atRes.status + ')' } }; }
            }
            // Track attachment deletion in the chat's version history /
            // Artifacts list (skip only GENUINE cross-instance deletes).
            if (atRes.ok && args.method === 'DELETE') {
                trackRecordMutation({
                    instanceUrl: _atCrossInstance ? _atInstanceUrl : undefined,
                    chatId: (options && options.chatId) || ((options && (options.fromSandbox || options.fromWidget || options.parentToolCallId)) ? null : (activeStreamingChatId || currentChatId)),
                    table: 'sys_attachment',
                    sysId: args.sys_id,
                    displayName: _atDeleteName || ('Attachment ' + args.sys_id),
                    action: 'DELETE',
                    statusMessage: args.status_message || null,
                    messageIndex: messageIndex,
                    beforeVersion: null,
                    afterVersion: null
                });
            }
            var _atResult = { success: atRes.ok, status: atRes.status, data: atData };
            if (_atInstanceUrl) _atResult.instance = args.instance;
            return _atResult;
        } catch (e) {
            return { success: false, error: e.message };
        }
    } else if (name === 'servicenow_api') {
        // Resolve target instance (if specified)
        var _targetInstanceUrl = null;
        var _targetToken = null;
        if (args.instance) {
            _targetInstanceUrl = Platform.resolveInstanceUrl(args.instance);
            if (!_targetInstanceUrl) {
                return { success: false, error: 'Unknown instance "' + args.instance + '". Use list_instances to see available instances.' };
            }
            _targetToken = await _sfTokenFor(_targetInstanceUrl, options && options._sfCtx);
            if (!_targetToken) {
                return { success: false, error: 'Not connected or session expired — no token available for instance "' + args.instance + '" (' + _targetInstanceUrl + '). Log in to that instance in a browser tab (its session may have expired), or — if the user gave you (or a skill provides) credentials for it — log in with connect_instance.' };
            }
        }

        // Cross-instance only when the resolved target is NOT the active
        // instance — an `instance` arg naming the active instance must still
        // be version-tracked (the tool schema makes `instance` required).
        var _apiCrossInstance = !!_targetInstanceUrl && !_isActiveInstanceUrl(_targetInstanceUrl);

        var url = '/api/now/table/' + args.table;
        if (args.sys_id) url += '/' + args.sys_id;
        var params = [];
        if (args.query) params.push('sysparm_query=' + encodeURIComponent(args.query));
        // A POST whose `fields` projection excludes sys_id would return a
        // result without sys_id, making the created record untrackable —
        // force sys_id into the projection for record-creating requests.
        var _fieldsArg = args.fields;
        if (_fieldsArg && args.method === 'POST' &&
            _fieldsArg.split(',').map(function(f) { return f.trim(); }).indexOf('sys_id') === -1) {
            _fieldsArg += ',sys_id';
        }
        if (_fieldsArg) params.push('sysparm_fields=' + encodeURIComponent(_fieldsArg));
        if (args.limit) params.push('sysparm_limit=' + args.limit);
        // Exclude reference links by default (returns just the value instead of {link, value} object)
        params.push('sysparm_exclude_reference_link=true');
        if (args.url_params && typeof args.url_params === 'object') {
            Object.keys(args.url_params).forEach(function(key) {
                params.push(encodeURIComponent(key) + '=' + encodeURIComponent(args.url_params[key]));
            });
        }
        // Handle sysparm_record_scope for modifying methods (POST, PUT, PATCH, DELETE)
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(args.method)) {
            var recordScope = args.scope || (args.data && args.data.sys_scope);
            if (!recordScope) {
                return { success: false, error: args.method + ' requests require a scope. Provide "scope" parameter or include "sys_scope" in data.' };
            }
            params.push('sysparm_record_scope=' + encodeURIComponent(recordScope));
        }
        if (params.length) url += '?' + params.join('&');

        // If targeting a different instance, prepend full URL so fetch intercept passes through
        if (_targetInstanceUrl) {
            url = _targetInstanceUrl + url;
        }

        try {
            var beforeVersion = null;
            var isModifyingRequest = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(args.method);
            // Cross-instance writes are tracked too — helpers hit the target.
            var _apiRecTarget = _apiCrossInstance ? { instanceUrl: _targetInstanceUrl, token: _targetToken } : null;
            if (isModifyingRequest && args.sys_id) {
                var versionBefore = await getRecordVersion(args.table, args.sys_id, _apiRecTarget, _sfRecOpts(options));
                beforeVersion = versionBefore ? versionBefore.sys_id : null;
            }

            var _apiToken = _targetToken || Platform.getSessionToken() || '';
            var opts = {
                method: args.method,
                headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'X-UserToken': _apiToken }
            };
            if (args.data && ['POST', 'PUT', 'PATCH'].includes(args.method)) {
                opts.body = JSON.stringify(args.data);
            }
            var res = await _toolFetch(url, opts, options && options._sfCtx, 30000);
            var data;
            if (res.status === 204) {
                data = {};
            } else {
                var _apiRespText = await res.text();
                try { data = JSON.parse(_apiRespText); } catch(e) { data = { error: { message: 'Non-JSON response (HTTP ' + res.status + ')' } }; }
            }

            // Version history tracking (skip for GENUINE cross-instance requests)
            if (res.ok && isModifyingRequest) {
                var _apiRes0 = data && data.result;
                if (Array.isArray(_apiRes0)) _apiRes0 = _apiRes0[0];
                var recordSysId = args.sys_id || (_apiRes0 && (_apiRes0.sys_id && _apiRes0.sys_id.value ? _apiRes0.sys_id.value : _apiRes0.sys_id));
                if (recordSysId) {
                    await new Promise(function(r) { setTimeout(r, 200); });
                    var versionAfter = await getRecordVersion(args.table, recordSysId, _apiRecTarget, _sfRecOpts(options));
                    var afterVersion = versionAfter ? versionAfter.sys_id : null;
                    var displayName = await getRecordDisplayValue(args.table, recordSysId, _apiRecTarget);
                    trackRecordMutation({
                        instanceUrl: _apiCrossInstance ? _targetInstanceUrl : undefined,
                        chatId: (options && options.chatId) || ((options && (options.fromSandbox || options.fromWidget || options.parentToolCallId)) ? null : (activeStreamingChatId || currentChatId)),
                        table: args.table,
                        sysId: recordSysId,
                        displayName: displayName,
                        action: args.method,
                        statusMessage: args.status_message || null,
                        messageIndex: messageIndex,
                        beforeVersion: beforeVersion,
                        afterVersion: afterVersion
                    });
                }
            }

            var _apiResult = { success: res.ok, status: res.status, data: data };
            if (_targetInstanceUrl) _apiResult.instance = args.instance;
            return _apiResult;
        } catch (e) {
            return { success: false, error: e.message };
        }
    } else if (name === 'servicenow_run_script') {
        // Run a server-side JS snippet via /sys.scripts.do
        if (!args.script || typeof args.script !== 'string') {
            return { success: false, error: 'script is required (non-empty string)' };
        }
        // Resolve target instance (if specified)
        var _rsTargetUrl = null;
        var _rsTargetToken = null;
        if (args.instance) {
            _rsTargetUrl = Platform.resolveInstanceUrl(args.instance);
            if (!_rsTargetUrl) {
                return { success: false, error: 'Unknown instance "' + args.instance + '". Use list_instances to see available instances.' };
            }
            _rsTargetToken = await _sfTokenFor(_rsTargetUrl, options && options._sfCtx);
            if (!_rsTargetToken) {
                return { success: false, error: 'Not connected or session expired — no token available for instance "' + args.instance + '". Log in to that instance in a browser tab (its session may have expired), or — if the user gave you (or a skill provides) credentials for it — log in with connect_instance.' };
            }
        }
        // Hard admin gate (see _rsCheckAdmin) — never POST as a non-admin.
        var _rsGate = await _rsCheckAdmin(_rsTargetUrl || Platform.resolveInstanceUrl(null) || '', _rsTargetToken || Platform.getSessionToken() || '', options && options._sfCtx);
        if (!_rsGate.ok) return { success: false, error: _rsGate.error };
        var _rsScope = args.scope || 'global';
        var _rsParams = [
            'script=' + encodeURIComponent(args.script),
            'sys_scope=' + encodeURIComponent(_rsScope),
            'runscript=' + encodeURIComponent('Run script')
        ];
        if (args.record_for_rollback !== false) _rsParams.push('record_for_rollback=on');
        if (args.sandbox === true) _rsParams.push('sandbox=on');
        // POST with a form-encoded body (same fields the Background Scripts UI
        // form submits). The old GET-with-query-string transport hit the ~8KB
        // total-URL limit: any script >~8096 raw chars (far less once quotes/
        // newlines %-encode 3x) deterministically failed with HTTP 414.
        var _rsBody = _rsParams.join('&');
        var _rsUrl = '/sys.scripts.do';
        if (_rsTargetUrl) _rsUrl = _rsTargetUrl + _rsUrl;
        // Serialize per instance — see _enqueueSysScripts above.
        // FIX (RS-1): resolve the ACTIVE instance URL when args.instance is
        // unset instead of keying on '' -- an explicit args.instance call
        // that resolves to the SAME url as the active instance must land on
        // the same queue as a bare (no args.instance) call, or two
        // concurrent requests can still hit the shared per-session
        // sys.scripts.do output channel together.
        var _rsQueueKey = _rsTargetUrl || Platform.resolveInstanceUrl(null) || '';
        return await _enqueueSysScripts(_rsQueueKey, async function() {
        try {
            var _rsApiToken = _rsTargetToken || Platform.getSessionToken() || '';
            // FIX (RS-2): a wedged/hanging sys.scripts.do POST had no timeout,
            // so a single stuck request could park the whole per-instance
            // queue (_enqueueSysScripts) forever. _toolFetch aborts after the
            // hard timeout (default 120s, args.timeout_ms overrides).
            var _rsRes = await _toolFetch(_rsUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'text/html', 'X-UserToken': _rsApiToken },
                body: _rsBody
            }, options && options._sfCtx, 120000);
            var _rsText = await _rsRes.text();
            // Parse the response: extract output between <PRE>...</PRE> and execution history sys_id
            var _rsOutput = '';
            var _rsHistorySysId = null;
            var _rsCompleted = false;
            var preMatch = _rsText.match(/<PRE>([\s\S]*?)<\/PRE>/i);
            if (preMatch) {
                _rsOutput = preMatch[1].replace(/<BR\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').trim();
            }
            var histMatch = _rsText.match(/sys_script_execution_history\.do\?sys_id=([0-9a-f]{32})/i);
            if (histMatch) _rsHistorySysId = histMatch[1];
            if (/Script completed in scope/i.test(_rsText)) _rsCompleted = true;
            var _rsScopeMatch = _rsText.match(/Script completed in scope\s+([^:<\s]+)/i);
            var _rsActualScope = _rsScopeMatch ? _rsScopeMatch[1] : _rsScope;
            // Detect not authorized / errors
            if (!_rsRes.ok || /not authorized/i.test(_rsText)) {
                return {
                    success: false,
                    status: _rsRes.status,
                    error: /not authorized/i.test(_rsText) ? 'Not authorized to run scripts (check role/elevation)' : ('HTTP ' + _rsRes.status),
                    raw: _rsText.length > 2000 ? _rsText.substring(0, 2000) + '...' : _rsText
                };
            }
            // B3 fix: sys.scripts.do returns HTTP 200 (and often still prints
            // "Script completed in scope") even when the executed script THREW at
            // runtime — the Rhino/evaluator exception is rendered into the <PRE>
            // output. The old `success: _rsCompleted` therefore reported success:true
            // for a thrown script, so the caller couldn't tell a clean run from a
            // failed one. Detect an UNAMBIGUOUS evaluator/Java-exception signal in the
            // captured output and surface it. NOTE: "*** Script:" is the normal
            // gs.print log prefix, NOT an error — do not match on it.
            var _rsErrMatch = _rsOutput && _rsOutput.match(/(?:Evaluator error|Javascript compiler exception|org\.mozilla\.javascript\.[A-Za-z]*(?:Error|Exception)|java\.lang\.[A-Za-z.]*Exception)[^\n]*/i);
            var _rsScriptError = _rsErrMatch ? _rsErrMatch[0].trim() : null;
            var _rsResult = {
                // Flip success only on an unambiguous runtime-error signal; the
                // happy path (no error markers) keeps the original `_rsCompleted`.
                success: _rsCompleted && !_rsScriptError,
                status: _rsRes.status,
                output: _rsOutput,
                scope: _rsActualScope,
                executionHistorySysId: _rsHistorySysId,
                executionHistoryUrl: _rsHistorySysId ? '/sys_script_execution_history.do?sys_id=' + _rsHistorySysId : null
            };
            if (_rsScriptError) { _rsResult.hasError = true; _rsResult.script_error = _rsScriptError; }
            if (_rsTargetUrl) _rsResult.instance = args.instance;
            return _rsResult;
        } catch (e) {
            return { success: false, error: e.message };
        }
        });
    } else if (name === 'servicenow_diff_edit') {
        return await executeDiffEdit(args, messageIndex, options);
    } else if (name === 'iframe_tool') {
        // Browser actions target ONLY the explicit args.tab_id (validated in
        // executeIframeTool); options carries the running chat id for chat-scoped
        // bookkeeping only — chats no longer pin a tab.
        return await executeIframeTool(args, options);
    } else if (name === 'set_chat_title') {
        return executeSetChatTitle(args, options);
    } else if (name === 'continue_in_new_chat') {
        return executeContinueInNewChat(args, options);
    } else if (name === 'set_tldr') {
        var _hkCold = _hookToolColdChatId(options); if (_hkCold) await _hydrateColdHookChat(_hkCold);
        return executeSetTldr(args, options);
    } else if (name === 'set_links') {
        var _hkCold = _hookToolColdChatId(options); if (_hkCold) await _hydrateColdHookChat(_hkCold);
        return executeSetLinks(args, options);
    } else if (name === 'set_caveat') {
        var _hkCold = _hookToolColdChatId(options); if (_hkCold) await _hydrateColdHookChat(_hkCold);
        return executeSetCaveat(args, options);
    } else if (name === 'set_followups') {
        var _hkCold = _hookToolColdChatId(options); if (_hkCold) await _hydrateColdHookChat(_hkCold);
        return executeSetFollowups(args, options);
    } else if (name === 'cached_content_outline') {
        var _ccNested = !!(options && (options.fromSandbox || options.fromWidget || options.parentToolCallId));
        var ccoChatId = (options && options.chatId) || (_ccNested ? null : (activeStreamingChatId || currentChatId));
        if (!ccoChatId && _ccNested) return { success: false, code: 'CHAT_UNRESOLVED', error: name + ': the calling chat could not be identified (nested call without chatId); refusing to guess a chat.' };
        return executeCachedContentOutline(ccoChatId, args);
    } else if (name === 'cached_content_search') {
        var _ccsNested = !!(options && (options.fromSandbox || options.fromWidget || options.parentToolCallId));
        var ccsChatId = (options && options.chatId) || (_ccsNested ? null : (activeStreamingChatId || currentChatId));
        if (!ccsChatId && _ccsNested) return { success: false, code: 'CHAT_UNRESOLVED', error: name + ': the calling chat could not be identified (nested call without chatId); refusing to guess a chat.' };
        return executeCachedContentSearch(ccsChatId, args);
    } else if (name === 'cached_content_read') {
        var _ccrNested = !!(options && (options.fromSandbox || options.fromWidget || options.parentToolCallId));
        var ccrChatId = (options && options.chatId) || (_ccrNested ? null : (activeStreamingChatId || currentChatId));
        if (!ccrChatId && _ccrNested) return { success: false, code: 'CHAT_UNRESOLVED', error: name + ': the calling chat could not be identified (nested call without chatId); refusing to guess a chat.' };
        return executeCachedContentRead(ccrChatId, args);
    } else if (name === 'get_skill') {
        return await executeGetSkill(args);
    } else if (name === 'manage_skill') {
        return await executeManageSkill(args);
    } else if (name === 'display') {
        // template 'file': resolve Agent Files paths / file_ids first so the
        // persisted args carry file_id/size/thumb and re-render synchronously.
        if (args && args.template === 'file' && typeof resolveDisplayFiles === 'function') {
            // options (chatId …) gate connected-folder snapshot reads via
            // lfAuthorizeSourceRead (local_folder:read Off/Ask honoured).
            args = await resolveDisplayFiles(args, options);
            var fileDisp = executeDisplay(args, messageIndex, options);
            if (fileDisp && fileDisp.success) fileDisp.files = (args.files || []).map(function(f) { return f.error ? { name: f.name || f.path || f.file_id, error: f.error } : { name: f.name, file_id: f.file_id, size: f.size }; });
            if (fileDisp && fileDisp.success && args.files_omitted) {
                fileDisp.truncated = args.files_omitted;
                fileDisp.warning = 'Only the first ' + (args.files || []).length + ' files are shown; ' + args.files_omitted + ' more were dropped. Split them across several display calls.';
            }
            return fileDisp;
        }
        return executeDisplay(args, messageIndex, options);
    } else if (name === 'document') {
        return await executeSmartDocument(args, messageIndex, options);
    } else if (name === 'prompt_user') {
        return await executePromptUser(args, options);
    } else if (name === 'update_action_state') {
        return await executeUpdateActionState(args, options);
    } else if (name === 'show_action_button') {
        return executeShowActionButton(args, messageIndex, options);
    } else if (name === 'github_setup') {
        // Page-only (headless: false) — the SW routes this to a connected panel
        // before the dispatcher runs, so executeGitHubSetup (tools/130-github-setup.js,
        // page bundle only) is always defined here.
        return await executeGitHubSetup(args);
    } else if (name === 'widget_eval') {
        return executeWidgetEval(args, options);
    } else if (name === 'html_widget') {
        return await executeHtmlWidget(args, messageIndex, options);
    } else if (name === 'pin_widget') {
        // Page-only (headless: false) — dashboardWidgets + dashboard renderers are page globals.
        return await executePinWidget(args);
    } else if (name === 'split_view') {
        // Page-only (headless: false) — the split pane lives in the panel DOM (core/082-split-view.js).
        return await executeSplitView(args, options);
    } else if (name === 'take_screenshot') {
        return await executeTakeScreenshot(args, options);
    } else if (name === 'screenshot_by_id') {
        return await executeScreenshotById(args);
    } else if (name === 'get_file') {
        return await executeGetFile(args, options);
    } else if (name === 'read_attached_file') {
        return await executeReadAttachedFile(args, options);
    } else if (name === 'get_cookie') {
        // Impl: executeGetCookie at the bottom of this file. Headless
        // (HEADLESS_TOOLS.get_cookie = true) so it executes in the SW — the only
        // context where chrome.cookies exists (the js_eval sandbox has none).
        return await executeGetCookie(args);
    } else if (name === 'run_js_file') {
        // Impl: executeRunJsFile in tools/160-run-tests.js (WORKER_SHARED_FILES,
        // so present in BOTH bundles). Headless like js_eval + workspace: reads
        // via wsReadRaw (below) and executes via executeTool('js_eval').
        // Guarded: a stale build (bundle predates tools/160-run-tests.js) must
        // return a readable error, not throw ReferenceError out of executeTool.
        if (typeof executeRunJsFile !== 'function') return _runTestsImplMissing('run_js_file');
        return await executeRunJsFile(args, messageIndex, options);
    } else if (name === 'run_tests') {
        // Impl: executeRunTests in tools/160-run-tests.js. Runs test/*.test.js
        // inside the js_eval sandbox with test/harness.js — same headless
        // routing as js_eval (HEADLESS_TOOLS.run_tests = true).
        if (typeof executeRunTests !== 'function') return _runTestsImplMissing('run_tests');
        return await executeRunTests(args, messageIndex, options);
    } else if (name === 'chat_history') {
        // Impl: tools/165-chat-history.js (headless, read-only). Approval already
        // ran above (none for the caller's own history).
        if (typeof executeChatHistory !== 'function') return { success: false, error: 'chat_history is not available in this build — click Reload to rebuild.' };
        var _chRes = resolveChatHistoryArgs(args, _chCaller);
        if (_chRes.error) return { success: false, code: 'CHAT_UNRESOLVED', error: _chRes.error };
        args = _chRes.args;
        return await executeChatHistory(args);
    } else if (name === 'local_folder') {
        // Impl: executeLocalFolder in tools/170-local-folders.js (WORKER_SHARED_FILES).
        // Headless except action 'request' (isHeadlessTool routes it to the panel).
        if (typeof executeLocalFolder !== 'function') return { success: false, error: 'local_folder is not available in this context' };
        return await executeLocalFolder(args, options);
    } else if (name === 'web_fetch') {
        try {
            var _wfSaveFile = args.save_file;
            // --- In-tab (page-context) fetch: args.tab_id -----------------
            // Runs the request AS the page in that tab (wfFetchInTab below).
            // Checked first: no GitHub token / binary body is ever built for it.
            // The GitHub URL match is used ONLY to suppress the block hint (as
            // on the normal path); it never attaches a token here, and the
            // approval gates (ui/150, worker/120) do not apply the GitHub 'auto' downgrade to tab_id calls.
            if (args.tab_id != null && args.tab_id !== '') {
                var _wfTabGh = null;
                try { _wfTabGh = await getGitHubApiAuthForUrl(args.url); } catch (_wfTabGhErr) { _wfTabGh = null; }
                return await wfFetchInTab(args, (typeof chrome !== 'undefined' && chrome && chrome.scripting) ? chrome.scripting : null, _wfTabGh);
            }
            // Fetch directly from the SW. The Origin header is stripped by the
            // declarativeNetRequest rule scoped to initiatorDomains: [extension id],
            // so calling fetch() from this context behaves the same as the old
            // background-script round-trip. (chrome.runtime.sendMessage from a SW
            // is not delivered back to the same SW, which is why the previous
            // sendMessage-based path always failed with "message port closed".)
            var _wfOpts = {
                method: args.method || 'GET',
                // Shallow-copy so we never mutate the caller's headers object.
                headers: Object.assign({}, args.headers || {}),
                cache: 'no-store'
            };
            // Conflicting bodies (form/body_* with GET/DELETE, or with body)
            // → clear error instead of silently dropping one (170 helper).
            var _wfConflict = (typeof lfFetchBodyConflict === 'function') ? lfFetchBodyConflict(args) : null;
            if (_wfConflict) return { success: false, error: _wfConflict };
            if (args.body && ['POST', 'PUT', 'PATCH'].includes(_wfOpts.method)) {
                _wfOpts.body = args.body;
            } else if (['POST', 'PUT', 'PATCH'].includes(_wfOpts.method) && (args.form || args.body_file_id || args.body_source || args.body_base64)) {
                // Binary / multipart body (tools/170-local-folders.js lfBuildFetchBody).
                if (typeof lfBuildFetchBody !== 'function') return { success: false, error: 'binary/form bodies need the local folders module' };
                var _wfBin = await lfBuildFetchBody(args, options);
                if (_wfBin) {
                    _wfOpts.body = _wfBin.body;
                    var _wfCtKeys = Object.keys(_wfOpts.headers).filter(function(k) { return k.toLowerCase() === 'content-type'; });
                    // multipart: fetch must generate the boundary — drop any caller Content-Type.
                    if (_wfBin.multipart) _wfCtKeys.forEach(function(k) { delete _wfOpts.headers[k]; });
                    else if (!_wfCtKeys.length && _wfBin.contentType) _wfOpts.headers['Content-Type'] = _wfBin.contentType;
                }
            }
            // --- GitHub REST API auth injection -------------------------------
            // Reuse the GitHub token the workspace tool stores in chrome.storage
            // so REST calls work against PRIVATE repos. The token is attached
            // ONLY when the request targets the CONFIGURED instance's REST API
            // base (see getGitHubApiAuthForUrl below — the SAME match also makes
            // these calls confirm-governed in the approval gate). We never
            // override a caller-supplied header. No token / non-match => no-op.
            try {
                var _wfAuth = await getGitHubApiAuthForUrl(args.url);
                // _wfAuth.token is null for approval-only matches (web/raw/gist
                // hosts): those get NO auth headers — only the REST base does.
                if (_wfAuth && _wfAuth.token) {
                    // Case-insensitive presence check so caller-set headers win.
                    var _wfHasHeader = function(headerName) {
                        headerName = headerName.toLowerCase();
                        return Object.keys(_wfOpts.headers).some(function(k) { return k.toLowerCase() === headerName; });
                    };
                    if (!_wfHasHeader('authorization')) _wfOpts.headers['Authorization'] = 'Bearer ' + _wfAuth.token;
                    if (!_wfHasHeader('accept')) _wfOpts.headers['Accept'] = 'application/vnd.github+json';
                    if (!_wfHasHeader('x-github-api-version')) _wfOpts.headers['X-GitHub-Api-Version'] = '2022-11-28';
                }
            } catch (_wfGhErr) { /* malformed URL or storage read error: fall through unauthenticated (safe no-op) */ }
            // ------------------------------------------------------------------
            var _wfRes = await _toolFetch(args.url, _wfOpts, options && options._sfCtx, 30000);
            var _wfCT = _wfRes.headers.get('content-type') || '';
            var _wfBody;
            var _wfBlob = null;
            if (_wfSaveFile) {
                _wfBlob = await _wfRes.blob();
            } else {
                _wfBody = await _wfRes.text();
            }
            var _wfResult = { success: true, status: _wfRes.status, content_type: _wfCT };
            if (_wfSaveFile) {
                var _wfName = args.url.split('/').pop().split('?')[0] || 'download';
                // Unified store: the Blob itself (no base64 copy), MIME sniffed.
                var _wfFileId = await registerFileAsync({ blob: _wfBlob, name: _wfName, mime: _wfCT || 'application/octet-stream', source: 'web_fetch' });
                _wfResult.file_id = _wfFileId;
                _wfResult.file_name = _wfName;
                _wfResult.file_size = _wfBlob ? _wfBlob.size : 0;
            } else {
                // HTML extraction (page_title / meta_description / extracted_text,
                // capped) + raw body — shared with the in-tab path (wfApplyTextBody).
                var _wfIsHtml = wfApplyTextBody(_wfResult, _wfBody, _wfCT);
            }
            // Block hint: 401/403/429/503/999 by status, or a 2xx page that looks
            // like a verification challenge (wfResultHint). Skipped for the GitHub
            // host family: there 401/403/429 = auth/permissions/rate limit.
            var _wfHint = wfResultHint(_wfResult, _wfSaveFile ? null : _wfBody, !!_wfIsHtml, _wfAuth || null,
                { retryAfter: (_wfRes.headers && typeof _wfRes.headers.get === 'function') ? _wfRes.headers.get('retry-after') : null });
            if (_wfHint) _wfResult.hint = _wfHint;
            // --- GitHub REST PR registration ------------------------------
            // A PR opened (POST .../pulls -> 201) or merged (PUT
            // .../pulls/:n/merge -> 200) through the configured REST base
            // registers in workspace meta.prs like a `workspace push` PR, so
            // the sidebar PR section sees it (impl + rationale in
            // _wfMaybeTrackGitHubPr below). _wfAuth is var-hoisted from the
            // auth-injection try above (undefined when that try threw — the
            // helper no-ops on null). save_file bodies are data URLs, not
            // JSON — skipped by passing null.
            try {
                await _wfMaybeTrackGitHubPr(args, _wfOpts.method, _wfRes.status, _wfSaveFile ? null : _wfBody, _wfAuth || null, options);
            } catch (_wfPrErr) { /* PR tracking is best-effort — never fail the fetch */ }
            return _wfResult;
        } catch (e) {
            return { success: false, error: e.message };
        }
    } else if (name === 'get_tool_schema') {
        // Deferred tool loading meta-tool — impl in core/080-tools.js
        // (shared in both bundles; headless:true so it runs SW-local).
        return executeGetToolSchema(args, options);
    } else if (name === 'workspace') {
        return await executeWorkspaceTool(args, options);
    } else if (name === 'eval_runner') {
        return await executeEvalRunner(args, options);
    } else if (name === 'start_chat') {
        // Page-only (headless: false) — the SW routes this to a connected panel
        // before the dispatcher runs, so executeStartChat (tools/150-start-chat.js,
        // page bundle only) is always defined here. `options` carries widgetId /
        // fromWidget / chatId from the widget bridge (ui/070-dashboard-ui.js).
        return await executeStartChat(args, options);
    } else if (isSkillTool(name) || (typeof getInactiveSkillToolOwner === 'function' && getInactiveSkillToolOwner(name))) {
        // Pass messageIndex so nested tool calls from inside the skill
        // sandbox stamp real per-message indexes on version-history entries
        // (core/140-skills-engine.js plumbs it into both the offscreen
        // helper payload and the page-tier sandbox bridge).
        return await executeSkillTool(name, args, options, messageIndex);
    }
    return { success: false, error: 'Unknown tool "' + name + '". If it is listed in the tool catalog (system prompt), call get_tool_schema with its exact name to fetch its schema; otherwise check the catalog / your declared tools for the closest available tool.' };
}

// =============================================
// web_fetch: in-tab (page-context) fetch — args.tab_id
// =============================================
// Bot protection on many sites rejects the extension's own fetch: it leaves as
// sec-fetch-site:none + sec-fetch-mode:cors, no Referer, no sec-ch-ua client
// hints — a shape no real page can produce. Running the SAME fetch() inside a
// tab the user has open on that site makes it a genuine page request: the
// page's origin + Referer, same-origin/same-site fetch metadata, client hints
// and the user's cookies. ISOLATED (content-script) world by default so page
// JS cannot wrap or observe our fetch(); tab_world:'MAIN' opts into the
// page's own (possibly patched) fetch. Text bodies only: a non-text response
// is refused with a pointer to web_fetch save_file (no tab_id).
// The result goes through the SAME HTML extraction / extracted_text cap
// (wfApplyTextBody) and block hint (wfResultHint, in-tab wording) as the
// normal path. Everything the in-tab path needs lives between the markers
// below (test/web-fetch-in-tab.test.js evaluates that slice on its own).
// Markers: WF_IN_TAB_BEGIN / WF_IN_TAB_END.
// WF_IN_TAB_BEGIN

// Text-like Content-Types web_fetch may return as `body` (empty = unknown,
// treated as text). Anything else (images, PDFs, archives, octet-stream...)
// is binary. The SOURCE string is also passed into the injected page func,
// which must stay self-contained.
var WF_TEXT_CT_SRC = '^\\s*(text/|image/svg\\+xml|message/|application/([\\w.+-]*\\+)?(json|xml|javascript|ecmascript|x-javascript|x-www-form-urlencoded|csv|yaml|x-yaml|toml|graphql|ndjson|x-ndjson|problem\\+json)\\b)';
function wfIsTextContentType(ct) {
    if (ct == null || !String(ct).trim()) return true;
    return new RegExp(WF_TEXT_CT_SRC, 'i').test(String(ct));
}

// Cap for extracted_text (the raw body is returned unchanged, as before).
var WF_EXTRACTED_TEXT_CAP = 60000;

// HTML text extraction shared by the normal and in-tab paths. Sets
// result.page_title / meta_description / extracted_text (script/style-
// stripped visible text, capped at WF_EXTRACTED_TEXT_CAP) for HTML
// responses, and ALWAYS sets result.body = body unchanged. Without this, a
// large server-rendered page gets cached/sliced as raw HTML and the slice
// often lands in inline JS/CSS, so the agent misreads a real content page as
// an empty "SPA shell". Regex-based (this code also runs in the service
// worker, which has no DOMParser) and best-effort. Returns true for HTML.
function wfApplyTextBody(result, body, ct) {
    var isHtml = typeof body === 'string' && !!body &&
        (/text\/html|application\/xhtml/i.test(ct || '') || /^\s*(<!DOCTYPE\s+html|<html[\s>])/i.test(body));
    if (isHtml) {
        try {
            // Entity decode — &amp; LAST so '&amp;lt;' decodes to '&lt;'
            // (one level), not all the way to '<'.
            var decode = function(s) {
                return String(s)
                    .replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
                    .replace(/&quot;/gi, '"').replace(/&#0*39;/g, "'").replace(/&amp;/gi, '&');
            };
            var titleM = body.match(/<title[^>]*>([\s\S]*?)<\/title\s*>/i);
            if (titleM) result.page_title = decode(titleM[1]).replace(/\s+/g, ' ').trim();
            var descTag = body.match(/<meta\b[^>]*\bname\s*=\s*["']description["'][^>]*>/i);
            if (descTag) {
                var descC = descTag[0].match(/\bcontent\s*=\s*("([^"]*)"|'([^']*)')/i);
                if (descC) result.meta_description = decode(descC[2] !== undefined ? descC[2] : descC[3]).replace(/\s+/g, ' ').trim();
            }
            // Strip non-content elements FIRST (comments, script, style,
            // noscript, template, svg, head), then tags, then decode the few
            // entities that matter, then collapse whitespace.
            var txt = body
                .replace(/<!--[\s\S]*?-->/g, ' ')
                .replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ')
                .replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ')
                .replace(/<noscript\b[\s\S]*?<\/noscript\s*>/gi, ' ')
                .replace(/<template\b[\s\S]*?<\/template\s*>/gi, ' ')
                .replace(/<svg\b[\s\S]*?<\/svg\s*>/gi, ' ')
                .replace(/<head\b[\s\S]*?<\/head\s*>/i, ' ');
            txt = txt
                .replace(/<\/(p|div|li|tr|h[1-6]|section|article|table|ul|ol|blockquote|pre|header|footer|nav|aside)\s*>/gi, '\n')
                .replace(/<br\s*\/?\s*>/gi, '\n')
                .replace(/<[^>]+>/g, ' ');
            txt = decode(txt)
                .replace(/[ \t\r]+/g, ' ')
                .replace(/ ?\n ?/g, '\n')
                .replace(/\n{3,}/g, '\n\n')
                .trim();
            if (txt.length > WF_EXTRACTED_TEXT_CAP) {
                txt = txt.slice(0, WF_EXTRACTED_TEXT_CAP) + '\n... [extracted_text truncated, ' + (txt.length - WF_EXTRACTED_TEXT_CAP) + ' more chars — full raw HTML in body]';
            }
            if (txt) result.extracted_text = txt;
        } catch (e) { /* best-effort — raw body below is untouched */ }
    }
    result.body = body;
    return isHtml;
}

// 2xx challenge-page heuristic (vendor-neutral, conservative). A page counts
// as a verification / bot-protection interstitial only when ALL hold:
//   - it is HTML and the raw body is small (< 150 KB),
//   - its visible text is short (< 1500 chars, so real articles that merely
//     mention "robot" never match),
//   - a generic interstitial phrase matches (no vendor names):
//       STRONG phrases (unambiguous verification wording) count anywhere in
//       the <title>, visible text or <noscript> text;
//       WEAK phrases ("just a moment", "are you a robot", "access denied",
//       "please wait", ...) also appear on app loaders / quizzes, so they
//       count only in the <title>, or when the body/noscript carries a
//       second distinct phrase.
var WF_CHALLENGE_STRONG_RE = /(verify (that )?you are (a )?human|verify (that )?you are not a (ro)?bot|(i'?m|i am) not a robot|confirm (that )?you are (a )?human|checking (if the site connection is secure|your browser)|enable javascript and cookies to continue|please enable (javascript|js) and cookies|pardon our interruption|human verification|unusual traffic|complete the security check|press (and|&) hold to confirm)/i;
var WF_CHALLENGE_WEAK_RE = /(just a moment\b|are you a (ro)?bot\b|are you (a )?human\b|access denied|please wait\b|attention required|request unsuccessful)/gi;
var WF_CHALLENGE_ACCESS_RE = /(access denied|request unsuccessful)/i;
var WF_CHALLENGE_MAX_BODY = 150000;
var WF_CHALLENGE_MAX_TEXT = 1500;
function wfWeakPhrases(s) {
    var out = [];
    (String(s || '').match(WF_CHALLENGE_WEAK_RE) || []).forEach(function(p) {
        p = p.toLowerCase().replace(/\s+/g, ' ');
        if (out.indexOf(p) < 0) out.push(p);
    });
    return out;
}
// Returns null, or {access: bool} (access = an "access denied"-style page).
function wfChallengeSignal(result, body, isHtml) {
    if (!isHtml || !result || typeof body !== 'string' || !body || body.length > WF_CHALLENGE_MAX_BODY) return null;
    var visible = typeof result.extracted_text === 'string' ? result.extracted_text : '';
    if (visible.length > WF_CHALLENGE_MAX_TEXT) return null;
    var noscript = '';
    var re = /<noscript\b[^>]*>([\s\S]*?)<\/noscript\s*>/gi, m;
    while ((m = re.exec(body)) && noscript.length < 2000) noscript += ' ' + m[1].replace(/<[^>]+>/g, ' ');
    var title = typeof result.page_title === 'string' ? result.page_title : '';
    var all = title + '\n' + visible + '\n' + noscript;
    var hit = WF_CHALLENGE_STRONG_RE.test(all);
    if (!hit && wfWeakPhrases(title).length) hit = true;
    if (!hit && wfWeakPhrases(visible + '\n' + noscript).length >= 2) hit = true;
    if (!hit) return null;
    return { access: !WF_CHALLENGE_STRONG_RE.test(all) && WF_CHALLENGE_ACCESS_RE.test(all) };
}

// web_fetch result hint. 403 / 503 / 999 MAY mean bot protection rather than
// an unreachable site (503 may also be maintenance/outage; 999 is a
// non-standard bot wall); 429 is a rate limit first (wait, back off); 401
// most likely means not logged in (cookies are already sent). opts:
//   inTab      — the request already ran inside a tab (don't suggest tab_id
//                again; suggest reading the page / asking the user instead),
//   retryAfter — Retry-After header value for 429/503,
//   challenge  — a 2xx page flagged by wfChallengeSignal,
//   access     — that page is "access denied"-style (hint adds "or access block"),
//   title      — its page_title (quoted in the challenge hint).
// ghAuth = getGitHubApiAuthForUrl(url) result: any GitHub match gets no hint.
function webFetchBlockHint(status, ghAuth, opts) {
    opts = opts || {};
    if (ghAuth) return null;
    var inTab = !!opts.inTab;
    var ra = opts.retryAfter != null && String(opts.retryAfter).trim() ? String(opts.retryAfter).trim().slice(0, 40) : '';
    var noTab = ' No iframe_tool (e.g. a sub-agent without the browser profile)? Report this to your parent / ask the user instead of concluding the site is blocked.';
    var captcha = ' Never solve CAPTCHAs; if one appears, ask the user to solve it.';
    var next = inTab
        ? ' This request already ran inside the user\'s tab, so repeating the same fetch will not help: open the page in that tab with iframe_tool navigate and read it with get_visible_text/get_dom; if it shows a challenge, ask the user to complete it in that tab, then retry.'
        : ' Retry with tab_id (an open tab of that site: list_instances otherTabs; or open one with iframe_tool navigate {tab_id:"new", url, wait:true} and close it afterwards), or read the page with iframe_tool get_dom/get_visible_text.';
    if (status === 401) {
        if (inTab) return 'HTTP 401 most likely means not logged in / auth required (the request already ran in the tab with the user\'s cookies). Ask the user to log in to the site in that tab, then retry.' + noTab;
        return 'HTTP 401 most likely means not logged in / auth required (web_fetch already sends the browser\'s cookies). Ask the user to log in to the site, or retry with tab_id on a tab where they are logged in.' + noTab;
    }
    var lead;
    if (status === 403) {
        lead = 'HTTP 403 may mean bot protection, not that the site is unreachable.';
    } else if (status === 429) {
        lead = 'HTTP 429 means rate limited (too many requests): wait before retrying and back off' + (ra ? ' (Retry-After: ' + ra + ')' : ' (honor Retry-After if the site sends it)') + '; do not retry in a tight loop. If it persists, it may be bot protection.';
    } else if (status === 503) {
        lead = 'HTTP 503 may be bot protection, or the site may be down for maintenance / an outage (then wait and retry later' + (ra ? ', Retry-After: ' + ra : '') + ').';
    } else if (status === 999) {
        lead = 'HTTP 999 is a non-standard bot-wall response: the site is refusing automated requests, not unreachable.';
    } else if (opts.challenge) {
        var t = opts.title ? String(opts.title).replace(/\s+/g, ' ').trim().slice(0, 80) : '';
        lead = 'HTTP ' + status + ' but the page looks like a verification / bot-protection challenge' + (opts.access ? ' or access block' : '') + (t ? ' (title: "' + t + '")' : '') + ', not the real content.';
    } else {
        return null;
    }
    return lead + next + noTab + captcha;
}

// Hint for a finished web_fetch result (normal or in-tab): status-based first,
// then the 2xx challenge heuristic (also flags result.challenge_suspected).
function wfResultHint(result, body, isHtml, ghAuth, opts) {
    if (!result || ghAuth) return null;
    opts = opts || {};
    var h = webFetchBlockHint(result.status, null, opts);
    if (h) return h;
    var sig = result.status >= 200 && result.status < 300 ? wfChallengeSignal(result, body, isHtml) : null;
    if (sig) {
        result.challenge_suspected = true;
        return webFetchBlockHint(result.status, null, Object.assign({}, opts, { challenge: true, access: sig.access, title: result.page_title }));
    }
    return null;
}

function wfInTabValidate(args) {
    var tabId = args.tab_id;
    if (typeof tabId === 'string' && /^\d+$/.test(tabId)) tabId = parseInt(tabId, 10);
    if (typeof tabId !== 'number' || !isFinite(tabId) || tabId < 0 || Math.floor(tabId) !== tabId) {
        return { error: 'tab_id must be a numeric Chrome tab id (list_instances otherTabs[].id or a tab_id returned by iframe_tool).' };
    }
    if (args.save_file || args.form || args.body_file_id || args.body_source || args.body_base64) {
        return { error: 'tab_id (in-tab fetch) supports text bodies only — drop save_file/form/body_file_id/body_source/body_base64 (for binary downloads use web_fetch without tab_id, with save_file:true).' };
    }
    if (args.tab_world != null && args.tab_world !== 'ISOLATED' && args.tab_world !== 'MAIN') {
        return { error: "tab_world must be 'ISOLATED' (default) or 'MAIN'." };
    }
    var u;
    try { u = new URL(args.url); } catch (e) { return { error: 'tab_id fetch needs an absolute http(s) url.' }; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'tab_id fetch needs an absolute http(s) url.' };
    var method = String(args.method || 'GET').toUpperCase();
    var init = { method: method, headers: Object.assign({}, args.headers || {}) };
    if (args.body != null && method !== 'GET' && method !== 'HEAD') init.body = String(args.body);
    var t = Number(args.timeout_ms);
    return { tabId: tabId, world: args.tab_world === 'MAIN' ? 'MAIN' : 'ISOLATED', url: u.href, init: init, timeoutMs: t > 0 ? Math.min(t, 120000) : 30000 };
}
// Injected into the tab by executeScript — must stay self-contained.
// textCtSrc = WF_TEXT_CT_SRC: a non-text response body is NOT read (binary:true).
async function wfInTabFetchFunc(url, init, timeoutMs, textCtSrc) {
    var ctl = (typeof AbortController === 'function') ? new AbortController() : null;
    var timer = ctl ? setTimeout(function() { ctl.abort(); }, timeoutMs) : null;
    var origin = '';
    try { origin = location.origin; } catch (e) {}
    try {
        var opts = { method: init.method, headers: init.headers, credentials: 'include' };
        if (init.body != null) opts.body = init.body;
        if (ctl) opts.signal = ctl.signal;
        var r = await fetch(url, opts);
        var ct = r.headers.get('content-type') || '';
        var ra = r.headers.get('retry-after') || '';
        if (textCtSrc && ct.trim() && !(new RegExp(textCtSrc, 'i')).test(ct)) {
            try { if (r.body && typeof r.body.cancel === 'function') r.body.cancel(); } catch (e2) {}
            return { ok: true, binary: true, status: r.status, final_url: r.url, content_type: ct, retry_after: ra, page_origin: origin };
        }
        var text = await r.text();
        return { ok: true, status: r.status, final_url: r.url, content_type: ct, retry_after: ra, body: text, page_origin: origin };
    } catch (e) {
        return { ok: false, error: String((e && e.message) || e), timed_out: !!(e && e.name === 'AbortError'), page_origin: origin };
    } finally {
        if (timer) clearTimeout(timer);
    }
}
// ghAuth: getGitHubApiAuthForUrl(url) match (hint suppression only; no token).
async function wfFetchInTab(args, scripting, ghAuth) {
    var v = wfInTabValidate(args || {});
    if (v.error) return { success: false, error: v.error };
    if (!scripting || typeof scripting.executeScript !== 'function') return { success: false, error: 'tab_id fetch needs chrome.scripting (extension context).' };
    var res;
    try {
        res = await scripting.executeScript({ target: { tabId: v.tabId }, world: v.world, func: wfInTabFetchFunc, args: [v.url, v.init, v.timeoutMs, WF_TEXT_CT_SRC] });
    } catch (e) {
        return { success: false, error: 'Could not run fetch in tab ' + v.tabId + ': ' + ((e && e.message) || e) };
    }
    var r = res && res[0] && res[0].result;
    if (!r) return { success: false, error: 'In-tab fetch returned no result (tab ' + v.tabId + ' is navigating or not scriptable).' };
    var crossOrigin = false;
    try { crossOrigin = !!r.page_origin && new URL(v.url).origin !== r.page_origin; } catch (e) {}
    if (!r.ok) {
        var out = { success: false, error: 'In-tab fetch failed: ' + r.error, context: 'tab', tab_id: v.tabId, page_origin: r.page_origin };
        if (r.timed_out) out.timed_out = true;
        if (crossOrigin) out.hint = 'URL is cross-origin to the tab (' + r.page_origin + '), so the site\'s CORS policy applies. Use a tab on the URL\'s own origin, or an API host the site itself calls.';
        return out;
    }
    // Binary response (flagged in the page, re-checked here in case the page
    // func ran without the content-type source): never return garbled text.
    if (r.binary || !wfIsTextContentType(r.content_type)) {
        return { success: false, binary: true, status: r.status, content_type: r.content_type, final_url: r.final_url, context: 'tab', tab_id: v.tabId, page_origin: r.page_origin,
            error: 'Response is binary (' + (r.content_type || 'unknown type') + '); tab_id (in-tab fetch) returns text bodies only.',
            hint: 'Download it with web_fetch without tab_id and with save_file:true (returns a file_id).' };
    }
    var result = { success: true, status: r.status, content_type: r.content_type, final_url: r.final_url, context: 'tab', tab_id: v.tabId, world: v.world, page_origin: r.page_origin, cross_origin: crossOrigin };
    var isHtml = wfApplyTextBody(result, r.body, r.content_type);
    var hint = wfResultHint(result, r.body, isHtml, ghAuth || null, { inTab: true, retryAfter: r.retry_after });
    if (hint) result.hint = hint;
    return result;
}
// WF_IN_TAB_END

// =============================================
// GitHub URL matching (shared)
// =============================================
// Single source of truth answering TWO distinct questions:
//   1. TOKEN ATTACH — may web_fetch attach the stored Authorization token?
//      Only for the EXACT configured REST API base, derived like githubApi()
//      in core/130-indexeddb.js:
//        - https://github.com -> https://api.github.com   (any path on host)
//        - GHE <instanceUrl>  -> <instanceUrl>/api/v3      (only /api/v3 paths)
//      Never leak the token to another host or to the GHE web UI (which
//      shares the API host but not the /api/v3 path prefix).
//   2. APPROVAL GOVERNANCE — is this URL agent-governed (confirm-flag) in the
//      permission gates instead of always prompting? Broader than token
//      attach, and works WITHOUT a stored token: for the cloud config it also
//      covers the GitHub web/content hosts (github.com,
//      raw.githubusercontent.com, gist.github.com, codeload.github.com,
//      objects.githubusercontent.com); for GHE it covers the whole configured
//      origin.
//
// Returns null for a non-match; otherwise { token, apiBase } where `token` is
// the stored token ONLY when the URL targets the REST base — and null (even
// with a token stored) for approval-only matches, so callers MUST check
// auth.token before attaching an Authorization header. Lives here because
// this file is bundled into BOTH the page and the worker (service-worker)
// bundles, so both approval gates can call it.

// Cloud web/content hosts that are approval-governed but NEVER get the token.
var GITHUB_CLOUD_WEB_HOSTS = ['github.com', 'raw.githubusercontent.com', 'gist.github.com', 'codeload.github.com', 'objects.githubusercontent.com'];

async function getGitHubApiAuthForUrl(url) {
    try {
        if (!url) return null;
        var gh = await new Promise(function(resolve) {
            chrome.storage.local.get(['githubToken', 'githubInstanceUrl'], function(d) { resolve(d || {}); });
        });
        var tok = (gh && gh.githubToken) || null;
        // normalizeGitHubInstanceUrl lives in core/130-indexeddb.js — part of
        // both the page bundle (core tier) and the SW bundle (WORKER_SHARED_FILES).
        var instance = normalizeGitHubInstanceUrl(gh && gh.githubInstanceUrl);
        var isCloud = instance === 'https://github.com';
        var apiBase = isCloud ? 'https://api.github.com' : instance + '/api/v3';
        var req = new URL(url);
        var base = new URL(apiBase);
        var reqHost = req.hostname.toLowerCase();
        var reqPath = req.pathname.toLowerCase();
        var basePath = base.pathname.replace(/\/$/, '').toLowerCase(); // '' for cloud, '/api/v3' for GHE
        var pathOk = basePath === '' || reqPath === basePath || reqPath.indexOf(basePath + '/') === 0;
        // Port compare must treat an EXPLICIT scheme-default port as equal to
        // an omitted one (URL keeps '443' in https://api.github.com:443/ but
        // '' in https://api.github.com/) — otherwise the matcher misses.
        var _normPort = function(u) {
            return u.port || (u.protocol === 'https:' ? '443' : (u.protocol === 'http:' ? '80' : ''));
        };
        var hostOk = req.protocol === base.protocol
            && reqHost === base.hostname.toLowerCase()
            && _normPort(req) === _normPort(base);
        // Exact REST base: approval-governed AND token-attached (when stored).
        if (hostOk && pathOk) return { token: tok, apiBase: apiBase };
        // Approval-governed matches below NEVER carry the token.
        if (isCloud) {
            // GitHub cloud web/content hosts (https only).
            if (req.protocol === 'https:' && GITHUB_CLOUD_WEB_HOSTS.indexOf(reqHost) !== -1) {
                return { token: null, apiBase: apiBase };
            }
        } else {
            // GHE: the whole configured origin (web UI, raw paths outside /api/v3).
            var inst = new URL(instance);
            if (req.protocol === inst.protocol
                && reqHost === inst.hostname.toLowerCase()
                && _normPort(req) === _normPort(inst)) {
                return { token: null, apiBase: apiBase };
            }
        }
        return null;
    } catch (e) {
        return null; // malformed URL or storage read error: treat as non-match
    }
}

// Boolean convenience for the permission gates — TRUE for any approval-governed
// GitHub URL. Deliberately does NOT require a stored token: governance must
// work tokenless (token presence only affects the Authorization header).
async function isConfiguredGitHubApiUrl(url) {
    return !!(await getGitHubApiAuthForUrl(url));
}

// =============================================
// GitHub REST PR tracking (web_fetch)
// =============================================
// A PR opened (or merged) DIRECTLY via the GitHub REST API through web_fetch
// must land in workspace meta.prs exactly like a `workspace push` PR does —
// otherwise the sidebar PR section (renderVersionSidebar + meta.prs fallback,
// src/js/ui/120-ui-utils.js) never learns it exists. Bug: PR #784, opened by
// a sub-agent chat via raw POST /repos/:o/:r/pulls, showed nowhere while its
// workspace-pushed sibling #783 did. Mirrors wsPush's prInfo shape and stamps
// ({url, number, branch, title, chatId, root_chat_id?} — see wsPush ~L5560)
// so a sub-agent-opened PR surfaces on the ROOT chat's sidebar even after the
// sub chat is GC'd. Also stamps state:'merged' (+merged_at) on a successful
// PUT .../pulls/:n/merge — the same shape the sync-side stamping writes.
// Scoped to the CONFIGURED instance's REST base only (auth.apiBase from
// getGitHubApiAuthForUrl; web/content-host matches carry no REST endpoints)
// and to repos that exist as local workspaces: meta.prs lives per-workspace,
// so a PR on a never-cloned repo has nowhere to register. Among same-repo
// workspaces prefer the pinned one, else the most recently used — the same
// resolution the sidebar fallback reads (_refreshSidebarMetaPRs).
// Best-effort by contract: the caller swallows every error; a tracking
// failure must never fail the web_fetch itself.
async function _wfMaybeTrackGitHubPr(args, method, status, bodyText, auth, options) {
    if (!auth || !auth.apiBase || typeof bodyText !== 'string' || !bodyText) return;
    // Re-verify the URL targets the REST base itself: `auth` is also non-null
    // for approval-only web-host matches (github.com etc.), which never carry
    // REST endpoints. Compare origin, then strip the base path (GHE /api/v3).
    var reqPath;
    try {
        var u = new URL(args.url);
        var b = new URL(auth.apiBase);
        if (u.protocol !== b.protocol || u.hostname.toLowerCase() !== b.hostname.toLowerCase()) return;
        reqPath = u.pathname;
        var basePath = b.pathname.replace(/\/$/, '');
        if (basePath) {
            if (reqPath.toLowerCase().indexOf(basePath.toLowerCase() + '/') !== 0) return;
            reqPath = reqPath.slice(basePath.length);
        }
    } catch (e) { return; }
    var mCreate = (method === 'POST' && status === 201) ? reqPath.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/?$/i) : null;
    var mMerge = (method === 'PUT' && status === 200) ? reqPath.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/merge\/?$/i) : null;
    if (!mCreate && !mMerge) return;
    var body;
    try { body = JSON.parse(bodyText); } catch (e) { return; }
    if (!body || typeof body !== 'object') return;
    var repo = decodeURIComponent((mCreate || mMerge)[1]);
    // Pick the workspace meta the sidebar reads for this repo: pinned wins,
    // else most recently used among clones of the same owner/repo.
    var metas = await getAllWorkspaceMetas();
    var chosen = null;
    (metas || []).forEach(function(m) {
        if (!m || !m.repo) return;
        var mRepo = m.github_repo || parseWsKey(m.repo).repo;
        if (!mRepo || String(mRepo).toLowerCase() !== repo.toLowerCase()) return;
        if (chosen && chosen.pinned && !m.pinned) return;
        if (!chosen || (m.pinned && !chosen.pinned)
            || (m.last_used_at || m.cloned_at || 0) > (chosen.last_used_at || chosen.cloned_at || 0)) chosen = m;
    });
    if (!chosen) return;
    if (!chosen.prs) chosen.prs = [];
    if (mCreate) {
        if (!body.html_url || !body.number) return; // not a PR payload
        var who = _wsResolveChat(options);
        var prInfo = {
            url: body.html_url,
            number: body.number,
            branch: (body.head && body.head.ref) || '',
            title: body.title || '',
            chatId: who.chatId || null
        };
        if (body.created_at) prInfo.created_at = String(body.created_at);
        if (body.updated_at) prInfo.pushed_at = String(body.updated_at);
        // Durable parent attribution for sub-agent pushers — same rationale
        // as wsPush: the sub's chat row is reaped after it settles, so the
        // sidebar needs the ROOT chat id to keep attributing the PR card.
        var rootChatId = _wsRootChatId(who.chatId);
        if (who.chatId && rootChatId && rootChatId !== who.chatId) prInfo.root_chat_id = rootChatId;
        var idx = -1;
        for (var i = 0; i < chosen.prs.length; i++) {
            var p = chosen.prs[i];
            if (p && (p.number === prInfo.number || (prInfo.branch && p.branch === prInfo.branch))) { idx = i; break; }
        }
        if (idx >= 0) {
            // Same PR/branch already tracked (e.g. wsPush created it): keep
            // prior title/root stamp/snapshots when this payload lacks them.
            if (!prInfo.title && chosen.prs[idx].title) prInfo.title = chosen.prs[idx].title;
            if (!prInfo.root_chat_id && chosen.prs[idx].root_chat_id) prInfo.root_chat_id = chosen.prs[idx].root_chat_id;
            if (chosen.prs[idx].files) prInfo.files = chosen.prs[idx].files;
            if (!prInfo.created_at && chosen.prs[idx].created_at) prInfo.created_at = chosen.prs[idx].created_at;
            if (!prInfo.pushed_at && chosen.prs[idx].pushed_at) prInfo.pushed_at = chosen.prs[idx].pushed_at;
            chosen.prs[idx] = prInfo;
        } else {
            chosen.prs.push(prInfo);
        }
        await setWorkspaceMeta(chosen);
        try { AgentEvents.emit('workspaceMutated', { action: 'pr_tracked', repo: chosen.repo, pr_url: prInfo.url }); } catch (e) { /* bus refresh is best-effort */ }
    } else if (body.merged === true) {
        // Successful REST merge — stamp the tracked entry like the sync-side
        // stamping does (state + merged_at + originating chat's card flip).
        var prNum = parseInt(mMerge[2], 10);
        var stamped = false;
        for (var j = 0; j < chosen.prs.length; j++) {
            var tp = chosen.prs[j];
            if (tp && tp.number === prNum && tp.state !== 'merged') {
                tp.state = 'merged';
                if (!tp.merged_at) tp.merged_at = new Date().toISOString();
                stamped = true;
                if (tp.chatId) { try { wsNotifyPrMerged(tp.chatId, tp); } catch (e) { /* card flip is best-effort */ } }
            }
        }
        if (stamped) {
            await setWorkspaceMeta(chosen);
            try { AgentEvents.emit('workspaceMutated', { action: 'pr_merged', repo: chosen.repo, pr_number: prNum }); } catch (e) { /* bus refresh is best-effort */ }
        }
    }
}

// =============================================
// Workspace tool implementation
// =============================================

var _wsMutatingActions = { write: 1, edit: 1, copy: 1, delete: 1, discard: 1, push: 1, branch: 1, move: 1 };

// Cross-chat conflict detection: surface a warning when one chat tries to
// mutate a file that another chat has uncommitted changes on. Each mutating
// action stamps last_modified_by_chat_id / _title / _at on the file record;
// subsequent mutations from a different chat are blocked unless force=true.
function _wsFormatAgo(ms) {
    if (!ms) return null;
    var diff = Math.max(0, Date.now() - ms);
    var s = Math.round(diff / 1000);
    if (s < 5) return 'just now';
    if (s < 60) return s + 's ago';
    var m = Math.round(s / 60);
    if (m < 60) return m + (m === 1 ? ' minute ago' : ' minutes ago');
    var h = Math.round(m / 60);
    if (h < 48) return h + (h === 1 ? ' hour ago' : ' hours ago');
    var d = Math.round(h / 24);
    return d + (d === 1 ? ' day ago' : ' days ago');
}

// Ownership stamps this fresh are treated as "likely still in progress" even
// when the owner chat is not currently running: isChatRunning reads an
// IN-MEMORY map (runningChatIds, core/030-config.js) that does not survive a
// service-worker restart, so "not running" alone is not proof of dormancy.
var WS_RECENT_MS = 15 * 60 * 1000;

// Recovery hint appended to HARD cross-chat blocks only (the dormant-takeover
// warning path proceeds and needs no recovery): instead of forcing over
// another agent's in-progress work, the blocked agent can fork its own branch
// and keep working there — wsBranch leaves hard-locked foreign dirty files
// behind in the source workspace.
var WS_BRANCH_HINT = ' To continue without touching their edits, fork your own branch: workspace {"action":"branch","branch":"<new-branch>"} \u2014 your dirty files move with you; files hard-locked by other chats stay behind.';

function _wsRecentlyModified(when) {
    return !!(when && (Date.now() - when) < WS_RECENT_MS);
}

// Resolve a chat id to its ROOT chat id via the sub-agent registry — a
// sub-agent's edits belong to the same lineage as its parent/root chat, so
// parent and sub must never cross-chat-block each other. SubAgents
// (core/097-sub-agent-registry.js) loads BEFORE this file in both the page
// bundle (prefix sort 097 < tools) and the SW bundle (WORKER_SHARED_FILES
// order). Records carry root_chat_id directly; the parent walk is a fallback
// for legacy records, capped at depth 5 (max nesting). Missing/GC'd registry
// entries resolve to the id itself. The resulting root is then followed along
// the "Continue in a new chat" lineage (core/070 resolveLineageHead, no hop
// cap) so an old chat, its continuation and their subs all share ownership.
function _wsLineageHead(id) {
    if (!id) return id;
    try {
        return (typeof resolveLineageHead === 'function') ? (resolveLineageHead(id) || id) : id;
    } catch (e) { return id; }
}

function _wsRootChatId(chatId) {
    if (!chatId) return chatId;
    try {
        if (typeof SubAgents === 'undefined' || !SubAgents.getByChatId) return _wsLineageHead(chatId);
        var cur = chatId;
        for (var i = 0; i < 5; i++) {
            var rec = SubAgents.getByChatId(cur);
            if (!rec) break;
            if (rec.root_chat_id) return _wsLineageHead(rec.root_chat_id);
            if (!rec.parent_chat_id || rec.parent_chat_id === cur) break;
            cur = rec.parent_chat_id;
        }
        return _wsLineageHead(cur);
    } catch (e) { return chatId; }
}

// Same-lineage check: two chat ids share ownership when they resolve to the
// same root chat (parent ↔ sub, or two subs of the same root chat).
function _wsSameChatLineage(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    return _wsRootChatId(a) === _wsRootChatId(b);
}

// Owner-running check that also considers the owner's ROOT chat — a sub may
// be parked while its parent orchestrator is actively driving the work.
function _wsOwnerChatRunning(ownerChatId) {
    if (!ownerChatId || typeof isChatRunning !== 'function') return false;
    if (isChatRunning(ownerChatId)) return true;
    var root = _wsRootChatId(ownerChatId);
    return !!(root && root !== ownerChatId && isChatRunning(root));
}

function _wsCheckCrossChatConflict(file, chatId) {
    if (!file || !file.dirty) return null;
    var lastChat = file.last_modified_by_chat_id;
    var when = file.last_modified_at || null;
    var ago = _wsFormatAgo(when);
    var recent = _wsRecentlyModified(when);
    if (!lastChat) {
        // Unknown owner. Old rows keep the historical no-conflict behavior; a
        // RECENT unowned edit is likely still in progress (stamp lost to a
        // crash/SW restart) — hard-block for EVERYONE until the window passes.
        if (!recent) return null;
        return {
            cross_chat_conflict: true,
            hard: true,
            last_modified_by_chat_id: null,
            last_modified_by_chat_title: null,
            last_modified_at: when,
            last_modified_ago: ago,
            last_modified_iso: when ? new Date(when).toISOString() : null,
            other_chat_running: false,
            message: '\u26A0 This file has uncommitted changes with no recorded owner, edited ' + (ago || 'just now') + ' \u2014 likely still in progress by an unknown agent. Pass {"force": true} to take over.' + WS_BRANCH_HINT
        };
    }
    if (chatId && _wsSameChatLineage(lastChat, chatId)) return null;
    var otherTitle = file.last_modified_by_chat_title || '(untitled chat)';
    var stillRunning = _wsOwnerChatRunning(lastChat);
    // hard=true: the owner chat (or its root) is actively running, OR the stamp
    // is fresh (< WS_RECENT_MS) — a fresh stamp after a SW restart still means
    // "likely in progress" even though runningChatIds was wiped.
    // hard=false: dormant AND old — surface as warning only; current chat takes over.
    var hard = !!(stillRunning || recent);
    var headline;
    if (stillRunning) {
        headline = '\u26A0 Another agent is actively running in chat "' + otherTitle + '" (' + lastChat + ')';
        if (ago) headline += ' \u2014 last edited ' + ago;
        headline += '. Coordinate with the other chat, or pass {"force": true} to override and clobber their work.' + WS_BRANCH_HINT;
    } else if (recent) {
        headline = '\u26A0 This file was recently edited ' + (ago || 'just now') + ' by another chat "' + otherTitle + '" (' + lastChat + ') \u2014 likely still in progress; pass {"force": true} to take over.' + WS_BRANCH_HINT;
    } else {
        headline = '\u26A0 This file has uncommitted changes from another (dormant) chat "' + otherTitle + '" (' + lastChat + ')';
        if (ago) headline += ' \u2014 last edited ' + ago;
        headline += '. The other chat is no longer running, so this mutation will silently take over ownership.';
    }
    return {
        cross_chat_conflict: true,
        hard: hard,
        last_modified_by_chat_id: lastChat,
        last_modified_by_chat_title: otherTitle,
        last_modified_at: when,
        last_modified_ago: ago,
        last_modified_iso: when ? new Date(when).toISOString() : null,
        other_chat_running: stillRunning,
        message: headline
    };
}

// Stale-bundle guard for the run_tests / run_js_file arms of executeTool: the
// implementations live in tools/160-run-tests.js, which an older deployed
// build may not contain. Returns the standard failure shape.
function _runTestsImplMissing(toolName) {
    return { success: false, error: toolName + ' impl not loaded in this bundle \u2014 rebuild/Reload the extension (tools/160-run-tests.js missing)' };
}

// #7 ownership transfer — re-stamp every workspace file whose
// last_modified_by_chat_id is `fromChatId` with `toChatId` (default: the ROOT
// chat of `fromChatId` via _wsRootChatId). Called best-effort by the sub-agent
// registry (core/097 _subReleaseWorkspaceOwnership) when a sub is parked /
// stopped / errored: once the sub's registry record is GC'd, _wsRootChatId
// degrades to the sub id itself and the orchestrator's later edits would hit a
// false cross_chat_conflict against a dead chat. Stamping the root id keeps
// same-lineage ownership resolvable without the registry. The timestamp is
// preserved (a transfer is not an edit); the title follows the target chat
// when known, else is cleared (never a stale sub title on a root id). Never
// throws; returns the number of files persisted.
//
// Concurrency: this runs on EVERY report_to_parent while the parent (same
// lineage) may be editing the very files being re-stamped. So (1) candidates
// are enumerated from the RAW rows (getAllWorkspaceFilesAllRepos — no blob
// resolution; dirty + stamped-by-`from` only) and (2) each row is re-read
// with getWorkspaceFile immediately before its put and skipped when it is
// gone or its owner changed in between. Only the two stamp fields are
// written, onto the FRESH row — never content captured earlier, so a parent
// edit landing between enumeration and put is preserved.
//
// Rows the sub took over with force:true from a FOREIGN chat (force_taken_from
// set, see _wsConflictDecision) are NOT transferred: handing them to the root
// would launder the takeover. They stay owned by the sub (so status / push
// keep warning about them) and their paths are collected into
// `out.skipped_force_taken` when the optional `out` object is passed.
// Compare-and-swap write of ONE workspace row (H3–H9 race fixes): delegates to
// the IDB-level transactional setWorkspaceFileIf (core/130-indexeddb.js) —
// writes `newRow` (or deletes the row when newRow === null) only if the stored
// row still matches `expected` (null → must be absent). Returns {ok:true} or
// {ok:false, conflict:true, current} / {ok:false, error}. Bundles/tests that
// lack the primitive fall back to the legacy unconditional write.
var WS_CAS_MAX_TRIES = 5;
async function _wsCasWrite(repo, path, expected, newRow) {
    if (typeof setWorkspaceFileIf === 'function') {
        var r = await setWorkspaceFileIf(repo, path, expected, newRow);
        return r || { ok: false, error: 'CAS returned no result' };
    }
    if (newRow) await setWorkspaceFile(newRow);
    else if (newRow === null && expected && expected.id && typeof openDatabase === 'function') {
        // Legacy delete arm (no CAS primitive loaded): unconditional delete.
        var database = await openDatabase();
        var tx = database.transaction([workspaceFilesStoreName], 'readwrite');
        tx.objectStore(workspaceFilesStoreName).delete(expected.id);
        await new Promise(function(resolve, reject) { tx.oncomplete = resolve; tx.onerror = function() { reject(tx.error); }; });
    }
    return { ok: true, legacy: true };
}

// opts.includeForceTaken (lineage migration only — worker/130
// _swContinueChatLineage): a continued chat IS the same conversation, so its
// force-taken rows move to the head too (the force_taken_from marker is kept,
// so status/push still warn about the original takeover).
async function _wsTransferOwnership(fromChatId, toChatId, out, opts) {
    if (out && !Array.isArray(out.skipped_force_taken)) out.skipped_force_taken = [];
    if (!fromChatId) return 0;
    var target = toChatId || _wsRootChatId(fromChatId) || null;
    if (!target || target === fromChatId) return 0;
    if (typeof getAllWorkspaceFilesAllRepos !== 'function' || typeof getWorkspaceFile !== 'function' || typeof setWorkspaceFile !== 'function') return 0;
    var title = (typeof chats !== 'undefined' && chats && chats[target] && chats[target].title) || null;
    var n = 0;
    try {
        var rows = await getAllWorkspaceFilesAllRepos();
        for (var ri = 0; ri < (rows || []).length; ri++) {
            var r = rows[ri];
            if (!r || !r.dirty || r.last_modified_by_chat_id !== fromChatId) continue;
            var fresh = null;
            try { fresh = await getWorkspaceFile(r.repo, r.path); } catch (eG) { fresh = null; }
            // Gone, or re-owned (parent edit / force take-over / discard) since
            // the enumeration → leave it alone.
            if (!fresh || fresh.last_modified_by_chat_id !== fromChatId) continue;
            if (fresh.force_taken_from && !(opts && opts.includeForceTaken)) { if (out) out.skipped_force_taken.push(fresh.path); continue; }
            var _toExpected = Object.assign({}, fresh);
            fresh.last_modified_by_chat_id = target;
            fresh.last_modified_by_chat_title = title;
            // H3: CAS against the re-read row — a parent edit landing between
            // the re-read and the put makes the swap fail; the row is then
            // left alone (the next transfer re-stamps it) instead of reverting
            // that edit.
            try { var _toCas = await _wsCasWrite(fresh.repo || r.repo, fresh.path || r.path, _toExpected, fresh); if (_toCas && _toCas.ok) n++; } catch (eS) { /* best-effort */ }
        }
    } catch (e) { /* best-effort */ }
    return n;
}

// Foreign-ownership metadata for read-only listings (ls / grep / diff): when a
// dirty file's uncommitted changes were stamped by ANOTHER chat, return a
// compact descriptor so the reading agent is told someone else is working on
// that file (mirrors the per-file messaging of wsStatus). Returns null for
// clean files, unstamped files, and files owned by THIS chat.
function _wsForeignOwnership(f, chatId) {
    if (!f || !f.dirty || !f.last_modified_by_chat_id) return null;
    if (chatId && _wsSameChatLineage(f.last_modified_by_chat_id, chatId)) return null;
    var running = _wsOwnerChatRunning(f.last_modified_by_chat_id);
    var recent = _wsRecentlyModified(f.last_modified_at);
    var ago = _wsFormatAgo(f.last_modified_at);
    var who = f.last_modified_by_chat_title ? ' "' + f.last_modified_by_chat_title + '"' : '';
    var msg = running
        ? '\u26a0 Work in progress by another agent \u2014 chat' + who + ' (' + f.last_modified_by_chat_id + ') is still running and has uncommitted edits to this file' + (ago ? ' (' + ago + ')' : '') + '. Leave it alone: mutations are blocked unless you pass {"force": true}.'
        : recent
        ? '\u26a0 Recently edited ' + (ago || 'just now') + ' by another chat' + who + ' (' + f.last_modified_by_chat_id + ') \u2014 likely still in progress; mutations are blocked unless you pass {"force": true}.'
        : 'Uncommitted changes by another (now dormant) chat' + who + ' (' + f.last_modified_by_chat_id + ')' + (ago ? ' \u2014 last edited ' + ago : '') + '. Mutating this file will silently take over ownership.';
    return {
        path: f.path,
        foreign_chat: true,
        other_chat_running: running,
        recently_modified: recent,
        last_modified_by_chat_id: f.last_modified_by_chat_id,
        last_modified_by_chat_title: f.last_modified_by_chat_title || null,
        last_modified_at: f.last_modified_at || null,
        last_modified_ago: ago,
        message: msg
    };
}

// Decide whether a mutator should block on a cross-chat conflict.
// - force=true: always allow.
// - gitignored path (e.g. dist/, .env): always allow — generated artefacts shouldn't gate cross-chat work.
// - other chat dormant (hard=false): allow, surface as warning only.
// - other chat running (hard=true): block.
// Returns { block, warn } — at most one is non-null. When force=true overrides
// a FOREIGN-owner conflict (another lineage's stamp), `force_taken_from` carries
// that previous owner's chat id so the mutator can stamp the row: a sub-agent's
// park/stop release (_wsTransferOwnership) then leaves such rows alone instead
// of silently handing the other chat's work to the root chat.
// B11 (sweep follow-up): next `force_taken_from` value for a mutator stamping
// a row. A NEW force takeover (decision.force_taken_from) always wins. An
// existing marker is CLEARED when the chat now mutating the file is the very
// owner it was taken from (same lineage) — the original owner has reclaimed
// the file, so the row is theirs again and status/push must stop warning
// about a takeover that no longer describes the row (and
// _wsTransferOwnership must be free to transfer it on the reclaiming sub's
// park). Otherwise the marker is carried unchanged (a second chat piling on
// does not launder the first takeover).
function _wsNextForceTakenFrom(decision, prev, chatId) {
    if (decision && decision.force_taken_from) return decision.force_taken_from;
    if (!prev) return null;
    if (chatId && typeof _wsSameChatLineage === 'function' && _wsSameChatLineage(prev, chatId)) return null;
    return prev;
}

async function _wsConflictDecision(wk, filePath, file, chatId, force) {
    if (filePath) {
        try {
            var isIgnored = await wsGetIgnoreFilter(wk);
            if (isIgnored(filePath)) return { block: null, warn: null, ignored: true }; // gitignored: never gated, never marked force-taken
        } catch (e) { /* ignore filter failure — fall through to normal check */ }
    }
    if (force) {
        var fc = _wsCheckCrossChatConflict(file, chatId);
        return { block: null, warn: null, force_taken_from: (fc && fc.last_modified_by_chat_id) || null };
    }
    var conflict = _wsCheckCrossChatConflict(file, chatId);
    if (!conflict) return { block: null, warn: null };
    if (conflict.hard) return { block: conflict, warn: null };
    return { block: null, warn: conflict };
}

function _wsResolveChat(options) {
    var chatId = (options && options.chatId)
        || (typeof activeStreamingChatId !== 'undefined' && activeStreamingChatId)
        || (typeof currentChatId !== 'undefined' && currentChatId)
        || null;
    var chatTitle = null;
    if (chatId && typeof chats !== 'undefined' && chats[chatId]) {
        chatTitle = chats[chatId].title || null;
    }
    return { chatId: chatId, chatTitle: chatTitle };
}

async function executeWorkspaceTool(args, options) {
    var action = args.action;
    var who = _wsResolveChat(options);
    var chatId = who.chatId;
    var chatTitle = who.chatTitle;
    var force = !!args.force;

    try {
        if (action === 'clone') {
            if (!args.repo) return { success: false, error: 'repo is required for clone' };
            return await wsClone(args.repo, args.branch);
        }
        if (action === 'list') {
            var allMetas = await getAllWorkspaceMetas();
            var workspaces = [];
            for (var _li = 0; _li < allMetas.length; _li++) {
                var _lm = allMetas[_li];
                var _lFiles = await getAllWorkspaceFiles(_lm.repo);
                var _lIgnored = await wsGetIgnoreFilter(_lm.repo);
                var _lDirty = _lFiles.filter(function(f) { return f.dirty && !_lIgnored(f.path); });
                // LEAN PR summary (shared with `status` via _wsLeanPrs): the stored
                // meta.prs entries carry heavy push metadata (per-file arrays with
                // old_sha/new_sha, chat ownership) needed by push PR-reuse /
                // merge-lifecycle sync / the sidebar — those consumers read
                // meta.prs directly. The list action only needs to TELL the agent
                // which PRs exist, so return the trimmed view.
                var _lLean = _wsLeanPrs(_lm.prs);
                var _lEntry = {
                    workspace: _lm.repo,
                    repo: _lm.github_repo || parseWsKey(_lm.repo).repo,
                    branch: _lm.branch,
                    files: _lFiles.length,
                    dirty: _lDirty.length,
                    prs: _lLean.prs,
                    pinned: !!_lm.pinned,
                    forked_from: _lm.forked_from || null
                };
                if (_lLean.merged_omitted) _lEntry.merged_prs_omitted = _lLean.merged_omitted;
                workspaces.push(_lEntry);
            }
            return { success: true, workspaces: workspaces, total: workspaces.length };
        }
        if (action === 'delete_workspace') {
            // Removes a whole LOCAL workspace. Deliberately handled BEFORE
            // resolveWorkspace: it must never fall back to the default/pinned
            // workspace — the caller has to name the target explicitly.
            if (!args.workspace || typeof args.workspace !== 'string') {
                return { success: false, error: 'delete_workspace requires an explicit workspace (owner/repo::branch)' };
            }
            var _dwRes = await wsDeleteWorkspace(args.workspace, chatId, force);
            if (_dwRes && _dwRes.success) {
                try {
                    AgentEvents.emit('workspaceMutated', {
                        chatId: chatId,
                        action: 'delete_workspace',
                        repo: args.workspace,
                        branch: parseWsKey(args.workspace).branch || null,
                        path: null,
                        pin_moved_to: _dwRes.pin_moved_to || null
                    });
                } catch (e) {}
            }
            return _dwRes;
        }
        // All other actions resolve workspace from optional workspace param or default
        var wk = await resolveWorkspace(args.workspace);
        if (wk && wk.error) return { success: false, error: wk.error };
        var result;
        var _incIgnored = !!args.include_git_ignored;
        if (action === 'ls') {
            result = await wsLs(wk, args.path || '', _incIgnored, chatId);
        } else if (action === 'read') {
            result = await wsRead(wk, args.path, args.offset, args.limit, chatId);
        } else if (action === 'write') {
            var _wsContent = args.content;
            if (args.file_id && !_wsContent) {
                // getFileAsync covers the unified store + every location pointer
                // (and itself falls back to the chat scan), so no sync retry.
                var _wsFile = await getFileAsync(args.file_id);
                if (!_wsFile) return { success: false, error: 'File not found: ' + args.file_id };
                _wsContent = _wsFile.data;
                // Convert data URLs to workspace binary format (::binary::<raw_base64>)
                if (typeof _wsContent === 'string' && _wsContent.indexOf('data:') === 0) {
                    var _wsComma = _wsContent.indexOf(',');
                    if (_wsComma > -1 && _wsContent.indexOf(';base64,') > -1) {
                        _wsContent = '::binary::' + _wsContent.substring(_wsComma + 1);
                    }
                }
            }
            result = await wsWrite(wk, args.path, _wsContent, chatId, chatTitle, force);
        } else if (action === 'edit') {
            result = await wsEdit(wk, args.path, args.edits, chatId, chatTitle, force);
        } else if (action === 'copy') {
            result = await wsCopy(wk, args.path, args.dest, chatId, chatTitle, force);
        } else if (action === 'delete') {
            result = await wsDelete(wk, args.path, chatId, chatTitle, force);
        } else if (action === 'grep') {
            result = await wsGrep(wk, args.pattern, args.path, _incIgnored, args.force === true, chatId, args.limit, args.ignore_case);
        } else if (action === 'status') {
            result = await wsStatus(wk, _incIgnored, chatId, args.include_prs);
        } else if (action === 'diff') {
            result = await wsDiff(wk, args.path, _incIgnored, chatId);
        } else if (action === 'push') {
            result = await wsPush(wk, args, chatId, chatTitle);
        } else if (action === 'deploy') {
            result = await wsDeploy(wk, args.path, args.dest, { ext: args.ext, flat: args.flat });
        } else if (action === 'discard') {
            // files/dest are not supported selectors; do not turn them into discard-all.
            if (args.files != null || args.dest != null) return { success: false, error: 'workspace discard accepts only path, not files or dest' };
            result = await wsDiscard(wk, args.path, chatId, chatTitle, force, { remoteCheck: true });
        } else if (action === 'pin') {
            // Pin (or unpin) a workspace. At most one pinned workspace per
            // owner/repo — setWorkspacePin clears any sibling pin. The pinned
            // workspace wins default resolution and extension_build auto-detect.
            result = await setWorkspacePin(wk, !!args.unpin);
        } else if (action === 'branch') {
            // Local fork: copy this workspace's rows into owner/repo::<branch>.
            // The remote branch is created lazily by the first push.
            result = await wsBranch(wk, args.branch, args.move_dirty !== false, chatId, chatTitle, force);
        } else if (action === 'move') {
            // Move dirty edits from this workspace onto another workspace.
            result = await wsMove(wk, args.to, args.files, force, chatId, chatTitle, false);
        } else if (action === 'hydrate') {
            // Internal-ish action: bulk-hydrate lazy stubs (optionally limited
            // to a path prefix). Used by the extension_build skill tool.
            result = await wsHydrate(wk, args.path ? function(p) { return p.indexOf(args.path) === 0; } : null);
        } else {
            return { success: false, error: 'Unknown workspace action: ' + action };
        }
        // Notify panel after mutating actions. The header refresh used to be
        // called inline (updateWorkspaceHeaderStatus); now we emit and let the
        // panel subscriber decide what to refresh.
        if (_wsMutatingActions[action] && result && result.success) {
            AgentEvents.emit('workspaceMutated', {
                chatId: chatId,
                action: action,
                repo: wk,
                branch: (wk && parseWsKey(wk).branch) || null,
                path: args.path || null
            });
        }
        return result;
    } catch (e) {
        return { success: false, error: e.message };
    }
}

// Lean PR projection shared by the `list` and `status` actions (#12). Each
// entry is {number, title, state, url, branch, merged_at?} — no files[] /
// chat ownership. All open/unmerged PRs are kept; merged PRs are capped to the
// `mergedCap` (default 3) most recent by merged_at (array order as fallback).
// Returns { prs, merged_omitted }.
function _wsLeanPrs(prsFull, mergedCap) {
    var cap = (typeof mergedCap === 'number' && mergedCap >= 0) ? mergedCap : 3;
    var full = Array.isArray(prsFull) ? prsFull : [];
    var open = [], merged = [];
    for (var i = 0; i < full.length; i++) {
        var pr = full[i];
        if (!pr) continue;
        var lean = { number: pr.number, title: pr.title, state: pr.state, url: pr.url, branch: pr.branch };
        if (pr.merged_at) lean.merged_at = pr.merged_at;
        if (pr.state === 'merged' || pr.merged_at) { lean._idx = i; merged.push(lean); }
        else open.push(lean);
    }
    var omitted = 0;
    if (merged.length > cap) {
        merged.sort(function(a, b) {
            var ta = a.merged_at ? new Date(a.merged_at).getTime() : 0;
            var tb = b.merged_at ? new Date(b.merged_at).getTime() : 0;
            if (tb !== ta) return tb - ta;
            return b._idx - a._idx; // fallback: later array entries are more recent
        });
        omitted = merged.length - cap;
        merged = merged.slice(0, cap);
    }
    for (var c = 0; c < merged.length; c++) delete merged[c]._idx;
    return { prs: open.concat(merged), merged_omitted: omitted };
}

// Decode a REST blob API response body ({content, encoding}) into workspace
// content: UTF-8 text, or '::binary::<raw_base64>' when the bytes are not
// valid UTF-8. Shared by wsHydrate's REST fallback, wsPull and wsSyncWithRemote.
function _wsDecodeBlobBody(body) {
    if (body.encoding !== 'base64') return body.content;
    var raw = (body.content || '').replace(/\n/g, '');
    var binStr = atob(raw);
    var bytes = new Uint8Array(binStr.length);
    for (var bi = 0; bi < binStr.length; bi++) bytes[bi] = binStr.charCodeAt(bi);
    var decoded = new TextDecoder('utf-8', { fatal: true });
    try {
        return decoded.decode(bytes);
    } catch (e) {
        // Not valid UTF-8 — binary file
        return '::binary::' + raw;
    }
}

async function wsClone(repo, branch) {
    branch = branch || 'main';
    var gh = await loadGitHubSettings();
    if (!gh.token) return { success: false, error: 'GitHub not connected. Go to Settings > GitHub to add a token.' };

    var wk = wsKey(repo, branch);

    // Resolve the branch ref BEFORE wiping any existing clone. The previous
    // order deleted the existing workspace as soon as the user re-cloned the
    // same repo::branch — so a transient GitHub failure (auth expired, network
    // down) would surface as both "branch not found" AND a destroyed workspace
    // that hadn't actually been replaced. Now we only delete after the new
    // ref is confirmed live.
    var refRes = await githubApi('GET', '/repos/' + repo + '/git/ref/heads/' + encodeURIComponent(branch));
    if (!refRes.ok) {
        // Try 'master' fallback if 'main' was default
        if (branch === 'main') {
            refRes = await githubApi('GET', '/repos/' + repo + '/git/ref/heads/master');
            if (refRes.ok) { branch = 'master'; wk = wsKey(repo, branch); }
        }
        if (!refRes.ok) {
            var _refErr = refRes && refRes.error ? refRes.error : ('HTTP ' + (refRes && refRes.status));
            return { success: false, error: 'Branch "' + branch + '" not found. ' + _refErr };
        }
    }
    var headSha = refRes.body.object.sha;

    // Get full tree
    var treeRes = await githubApi('GET', '/repos/' + repo + '/git/trees/' + headSha + '?recursive=1');
    if (!treeRes.ok) {
        var _treeErr = treeRes && treeRes.error ? treeRes.error : ('HTTP ' + (treeRes && treeRes.status));
        return { success: false, error: 'Failed to fetch tree: ' + _treeErr };
    }

    // GitHub truncates recursive trees (~100k entries / 7MB). A truncated tree
    // would produce a silently incomplete clone — refuse instead (and before
    // deleting any existing clone).
    if (treeRes.body && treeRes.body.truncated) {
        return { success: false, error: 'GitHub truncated the recursive tree for ' + repo + ' (' + branch + ') — the repo has too many files for a complete clone. Aborting to avoid an incomplete workspace.' };
    }

    // Now that we have a live tree, replace any existing clone.
    var existing = await getWorkspaceMeta(wk);
    if (existing) {
        await deleteWorkspaceFiles(wk);
        await deleteWorkspaceMeta(wk);
    }

    var tree = treeRes.body.tree.filter(function(e) { return e.type === 'blob'; });
    var fileCount = tree.length;

    // Build SHA -> content cache from blobs we already have locally.
    // Git blobs are content-addressed: same SHA == same bytes, so we can skip
    // the fetch. Primary source is the shared workspace_blobs store (one
    // batched lookup over all tree shas); a legacy scan over raw
    // workspace_files rows remains as a fallback merge for un-migrated rows
    // that still carry inline original_content.
    var shaCache = {};
    try {
        var treeShas = [];
        for (var tsi = 0; tsi < tree.length; tsi++) {
            if (tree[tsi] && tree[tsi].sha) treeShas.push(tree[tsi].sha);
        }
        var blobHits = await getWorkspaceBlobsBySha(treeShas);
        for (var bk in blobHits) {
            if (Object.prototype.hasOwnProperty.call(blobHits, bk)) shaCache[bk] = blobHits[bk];
        }
    } catch (e) { /* non-fatal — fall through to legacy scan / full fetch */ }
    try {
        var existingFiles = await getAllWorkspaceFilesAllRepos();
        for (var ei = 0; ei < existingFiles.length; ei++) {
            var ef = existingFiles[ei];
            if (ef && ef.sha && ef.original_content != null && shaCache[ef.sha] === undefined) {
                shaCache[ef.sha] = ef.original_content;
            }
        }
    } catch (e) { /* non-fatal — fall through to full fetch */ }

    // Helper: persist a single tree entry. content == null means a lazy stub —
    // the blob content is fetched on demand later by wsHydrate.
    async function _storeEntry(entry, content, isStub) {
        var _wsFileId = newFileId();
        await setWorkspaceFile({
            id: wk + '::' + entry.path,
            repo: wk,
            path: entry.path,
            sha: entry.sha,
            size: entry.size != null ? entry.size : null,
            content: content,
            original_content: content,
            stub: !!isStub,
            dirty: false,
            file_id: _wsFileId,
            pushed_pr: null,
            pushed_shas: null
        });
        registerFile(_wsFileId, { type: 'workspace', workspace: wk, path: entry.path });
    }

    // Lazy clone: store every entry as a stub (sha + size only); content is
    // hydrated on demand by wsHydrate. Entries whose sha is already cached
    // locally (any workspace) are stored hydrated for free.
    var reusedCount = 0;
    for (var ti = 0; ti < tree.length; ti++) {
        var te = tree[ti];
        if (shaCache[te.sha] !== undefined) {
            await _storeEntry(te, shaCache[te.sha], false);
            reusedCount++;
        } else {
            await _storeEntry(te, null, true);
        }
    }

    // Save metadata — carry pin state, fork lineage and the PR tracking
    // (meta.prs) across a re-clone. Rebuilding meta from scratch silently
    // UNPINNED a pinned workspace, so Reload/default resolution could switch
    // to a different workspace, and dropped the workspace's PR list (TA-2).
    var _newMeta = {
        repo: wk,
        github_repo: repo,
        branch: branch,
        head_sha: headSha,
        tree_sha: treeRes.body.sha,
        lazy: true,
        cloned_at: Date.now(),
        last_used_at: Date.now()
    };
    if (existing) {
        if (existing.pinned) _newMeta.pinned = true;
        if (existing.forked_from) _newMeta.forked_from = existing.forked_from;
        if (existing.base_branch) _newMeta.base_branch = existing.base_branch;
        if (existing.prs) _newMeta.prs = existing.prs; // TA-2: keep the PR tracking
    }
    await setWorkspaceMeta(_newMeta);

    // Eagerly hydrate the root .gitignore — wsGetIgnoreFilter needs it for
    // nearly every other workspace action.
    try { await wsHydrate(wk, ['.gitignore']); } catch (e) { /* non-fatal */ }

    AgentEvents.emit('workspaceMutated', { action: 'clone', repo: wk, branch: branch });
    // Best-effort orphan blob GC (fire-and-forget): the new rows are already
    // stored, so their shas are in the KEEP set.
    try { gcWorkspaceBlobs(); } catch (e) {}
    var _msg = 'Cloned ' + repo + ' (' + branch + '): ' + fileCount + ' files indexed (lazy), ' + reusedCount + ' hydrated from cache';
    return { success: true, workspace: wk, message: _msg, branch: branch, files: fileCount, reused: reusedCount };
}

// Hydrate lazy stub files (stub records have content == null) by fetching blob
// contents from GitHub.
//   matcher: null = all stubs | function(path) -> bool | array of exact paths.
// Uses ONE GraphQL call per batch (aliases b0..bN resolving Blob objects);
// falls back to REST GET /git/blobs/{sha} for binary/truncated blobs or when
// the GraphQL call itself fails. Idempotent: records already hydrated (e.g. by
// a concurrent call) are skipped, so overlapping calls are safe.
async function wsHydrate(wk, matcher) {
    var meta = await getWorkspaceMeta(wk);
    if (!meta) return { success: false, error: 'Repo not cloned. Use workspace clone first.', hydrated: 0, failed: [] };
    var githubRepo = meta.github_repo || parseWsKey(wk).repo;

    var stubs;
    if (Array.isArray(matcher)) {
        // Fast path: an explicit path list fetches only those records instead
        // of loading the whole workspace (incl. hydrated contents) from IDB.
        stubs = [];
        for (var _hi = 0; _hi < matcher.length; _hi++) {
            var _hf = await getWorkspaceFile(wk, matcher[_hi]);
            if (_hf && _hf.stub && _hf.content == null && !_hf.deleted) stubs.push(_hf);
        }
    } else {
        var files = await getAllWorkspaceFiles(wk);
        stubs = files.filter(function(f) {
            if (!f.stub || f.content != null || f.deleted) return false;
            if (typeof matcher === 'function') return !!matcher(f.path);
            return true;
        });
    }
    if (stubs.length === 0) return { success: true, hydrated: 0, failed: [] };

    var owner = githubRepo.split('/')[0];
    var repoName = githubRepo.split('/')[1];
    var hydrated = 0;
    var failed = [];
    var lastError = null; // cause of the most recent fetch failure (surfaced to callers)

    // Persist content onto the freshest record. Skips records hydrated in the
    // meantime (idempotency for concurrent-ish callers).
    async function _applyContent(stub, content) {
        var rec = await getWorkspaceFile(wk, stub.path);
        if (!rec) return;
        if (rec.sha !== stub.sha) {
            // Repointed mid-hydration (e.g. wsSyncWithRemote moved the stub to a
            // newer remote sha) — applying this older blob would store stale
            // content under the new sha. Drop it; the next read re-hydrates.
            failed.push(stub.path);
            lastError = 'sha repointed during hydration: ' + stub.path;
            return;
        }
        if (!rec.stub || rec.content != null) { hydrated++; return; }
        // Rm3 (#959): CAS against the pre-mutation snapshot so a concurrent
        // wsDelete tombstone / wsWrite / pull repoint is never overwritten.
        var _hydExpected = Object.assign({}, rec);
        rec.content = content;
        rec.original_content = content;
        rec.stub = false;
        var _hydCas = await _wsCasWrite(wk, stub.path, _hydExpected, rec);
        if (!_hydCas || !_hydCas.ok) {
            // Row changed under us: skip; the next read re-hydrates if needed.
            if (_hydCas && _hydCas.error) { failed.push(stub.path); lastError = 'hydration write failed: ' + _hydCas.error; }
            return;
        }
        if (rec.file_id && !fileIndex.has(rec.file_id)) {
            registerFile(rec.file_id, { type: 'workspace', workspace: wk, path: rec.path });
        } else if (rec.file_id && typeof invalidateWorkspaceFilePointer === 'function') {
            // Already indexed (e.g. resolved once, then discarded back to a
            // stub) — drop the memoized snapshot so get_file sees new content.
            invalidateWorkspaceFilePointer(rec.file_id);
        }
        hydrated++;
    }

    // REST fallback (parallel batches of 15) — same blob decode as wsPull.
    async function _restFallback(entries) {
        var BATCH_SIZE = 15;
        for (var ri = 0; ri < entries.length; ri += BATCH_SIZE) {
            var rbatch = entries.slice(ri, ri + BATCH_SIZE);
            var results = await Promise.all(rbatch.map(function(entry) {
                return githubApi('GET', '/repos/' + githubRepo + '/git/blobs/' + entry.sha);
            }));
            for (var rj = 0; rj < results.length; rj++) {
                var blobRes = results[rj];
                if (blobRes && blobRes.ok && blobRes.body && blobRes.body.content != null) {
                    await _applyContent(rbatch[rj], _wsDecodeBlobBody(blobRes.body));
                } else {
                    failed.push(rbatch[rj].path);
                    lastError = (blobRes && (blobRes.error || (blobRes.status ? 'HTTP ' + blobRes.status : null))) || 'no response';
                }
            }
        }
    }

    // Batch stubs: <=100 blobs AND <=~2MB cumulative size per GraphQL call.
    // A single file bigger than the byte cap gets its own batch (and lands on
    // the REST fallback if GraphQL truncates it).
    var MAX_BATCH_COUNT = 100;
    var MAX_BATCH_BYTES = 2000000;
    var batches = [];
    var cur = [];
    var curBytes = 0;
    for (var i = 0; i < stubs.length; i++) {
        var sz = stubs[i].size || 0;
        if (cur.length > 0 && (cur.length >= MAX_BATCH_COUNT || curBytes + sz > MAX_BATCH_BYTES)) {
            batches.push(cur);
            cur = [];
            curBytes = 0;
        }
        cur.push(stubs[i]);
        curBytes += sz;
    }
    if (cur.length > 0) batches.push(cur);

    var skipGraphql = false; // set on auth-type failures (401/403) — e.g. fine-grained PATs don't support the GraphQL API
    for (var b = 0; b < batches.length; b++) {
        var batch = batches[b];
        var gres = null;
        if (!skipGraphql) {
            var q = 'query { repository(owner: ' + JSON.stringify(owner) + ', name: ' + JSON.stringify(repoName) + ') {';
            for (var qi = 0; qi < batch.length; qi++) {
                q += ' b' + qi + ': object(oid: ' + JSON.stringify(batch[qi].sha) + ') { ... on Blob { text isBinary isTruncated byteSize } }';
            }
            q += ' } }';
            gres = await githubGraphql(q);
            if (gres && (gres.status === 401 || gres.status === 403)) skipGraphql = true;
        }
        var repoNode = gres && gres.ok && gres.body && gres.body.data && gres.body.data.repository;
        var fallbackEntries = [];
        if (!repoNode) {
            // Whole GraphQL call failed (network, auth, body.errors with no
            // data) — REST fallback for the entire batch.
            fallbackEntries = batch;
        } else {
            for (var ai = 0; ai < batch.length; ai++) {
                var node = repoNode['b' + ai];
                if (node && node.text != null && !node.isBinary && !node.isTruncated) {
                    await _applyContent(batch[ai], node.text);
                } else {
                    // Binary, truncated, or null node (bad oid / per-alias error)
                    fallbackEntries.push(batch[ai]);
                }
            }
        }
        if (fallbackEntries.length > 0) await _restFallback(fallbackEntries);
    }

    var _hRes = { success: failed.length === 0, hydrated: hydrated, failed: failed };
    if (lastError) _hRes.last_error = lastError;
    return _hRes;
}

async function wsLs(wk, dirPath, includeIgnored, chatId) {
    var meta = await getWorkspaceMeta(wk);
    if (!meta) return { success: false, error: 'Repo not cloned. Use workspace clone first.' };

    var files = await getAllWorkspaceFiles(wk);
    // Filter out gitignored and deleted files
    var isIgnored = includeIgnored ? function() { return false; } : await wsGetIgnoreFilter(wk);
    files = files.filter(function(f) { return !f.deleted && !isIgnored(f.path); });
    // Normalize: strip leading/trailing slashes, empty or "/" means root
    var cleaned = (dirPath || '').replace(/^\/+|\/+$/g, '').replace(/^\.\/?$/, '');
    var prefix = cleaned ? cleaned + '/' : '';
    var entries = {};

    files.forEach(function(f) {
        var p = f.path;
        if (prefix && p.indexOf(prefix) !== 0) return;
        var rest = p.substring(prefix.length);
        var slashIdx = rest.indexOf('/');
        if (slashIdx === -1) {
            entries[rest] = { type: 'file', size: f.content != null ? f.content.length : (f.size || 0), dirty: f.dirty, _file: f };
        } else {
            var dirName = rest.substring(0, slashIdx);
            if (!entries[dirName]) entries[dirName] = { type: 'dir', count: 0 };
            entries[dirName].count++;
        }
    });

    var _lsWarnings = [];
    var listing = Object.keys(entries).sort().map(function(name) {
        var e = entries[name];
        if (e.type === 'dir') return name + '/ (' + e.count + ' files)';
        // Cross-chat ownership: mark files whose uncommitted changes belong to
        // another chat so a browsing agent is told before it touches them.
        var _lsOwn = e.dirty ? _wsForeignOwnership(e._file, chatId) : null;
        if (_lsOwn) {
            _lsWarnings.push(_lsOwn);
            return name + ' * \u26a0 ' + (_lsOwn.other_chat_running ? 'WIP by another RUNNING agent' : 'WIP by another (dormant) chat');
        }
        return name + (e.dirty ? ' *' : '');
    });

    var _lsRes = { success: true, path: prefix || '/', entries: listing, total: listing.length };
    if (_lsWarnings.length > 0) _lsRes.cross_chat_warnings = _lsWarnings;
    return _lsRes;
}

// Shared by wsRead (line-numbered agent view) and run_js_file / loadFile
// (tools/160-run-tests.js, raw text). Resolves + lazily hydrates the record and
// applies the deleted/binary guards. Returns { success:true, file } or the
// same error objects wsRead used to return.
async function wsReadRaw(repo, filePath) {
    if (!filePath) return { success: false, error: 'path is required for read' };
    var file = await getWorkspaceFile(repo, filePath);
    if (!file) return { success: false, error: 'File not found: ' + filePath };

    // Lazy clone: hydrate stub content on first read
    if (file.stub && file.content == null && !file.deleted) {
        var _rHyd = await wsHydrate(repo, [filePath]);
        file = await getWorkspaceFile(repo, filePath);
        if (!file) return { success: false, error: 'File not found: ' + filePath };
        if (!file.deleted && file.content == null) {
            var _rCause = _rHyd && (_rHyd.last_error || _rHyd.error);
            return { success: false, error: 'Failed to fetch file content from GitHub: ' + filePath + (_rCause ? ' (' + _rCause + ')' : ''), path: filePath };
        }
    }

    // Ensure file has a file_id (old clones may not have one) and register in memory index
    if (!file.file_id) {
        file.file_id = newFileId();
        setWorkspaceFile(file); // persist to IndexedDB
    }
    if (!fileIndex.has(file.file_id)) {
        registerFile(file.file_id, { type: 'workspace', workspace: repo, path: filePath });
    }

    if (file.deleted) return { success: false, error: 'File was deleted: ' + filePath + '. Use workspace write to recreate it.' };
    if (file.content.indexOf('::binary::') === 0) return { success: false, error: 'Binary file — cannot read as text. Use get_file to download.', file_id: file.file_id || null };
    return { success: true, file: file };
}

async function wsRead(repo, filePath, offset, limit, chatId) {
    var _raw = await wsReadRaw(repo, filePath);
    if (!_raw.success) return _raw;
    var file = _raw.file;

    var lines = file.content.split('\n');
    var startLine = (offset || 1) - 1;
    var endLine = limit ? startLine + limit : lines.length;
    var slice = lines.slice(startLine, endLine);
    var numbered = slice.map(function(line, i) { return (startLine + i + 1) + '\t' + line; }).join('\n');

    var resp = { success: true, path: filePath, content: numbered, total_lines: lines.length, dirty: file.dirty, file_id: file.file_id || null };
    // Surface cross-chat ownership so the agent can decide whether to coordinate before editing.
    // Skip for gitignored paths (generated artefacts) — ownership is not meaningful there.
    var _readIgnored;
    try { _readIgnored = await wsGetIgnoreFilter(repo); } catch (e) { _readIgnored = function(){return false;}; }
    var conflict = _readIgnored(filePath) ? null : _wsCheckCrossChatConflict(file, chatId);
    if (conflict) resp.cross_chat_warning = conflict;
    else if (file.dirty && file.last_modified_by_chat_id) {
        resp.last_modified_by_chat_id = file.last_modified_by_chat_id;
        resp.last_modified_by_chat_title = file.last_modified_by_chat_title || null;
        resp.last_modified_at = file.last_modified_at || null;
        resp.last_modified_ago = _wsFormatAgo(file.last_modified_at);
    }
    return resp;
}

async function wsWrite(repo, filePath, content, chatId, chatTitle, force) {
    if (!filePath) return { success: false, error: 'path is required for write' };
    if (content === undefined || content === null) return { success: false, error: 'content is required for write' };
    // A non-string (e.g. an object from a programmatic executeTool call that
    // bypassed normalizeToolArgs) would be stored as-is and later blow up in
    // grep/read/diff/push on f.content.indexOf — reject it up front.
    if (typeof content !== 'string') return { success: false, error: 'content must be a string (got ' + typeof content + '); JSON.stringify objects before writing' };
    var meta = await getWorkspaceMeta(repo);
    if (!meta) return { success: false, error: 'Repo not cloned. Use workspace clone first.' };

    var existing = await getWorkspaceFile(repo, filePath);
    // Lazy clone: hydrate a stub before overwriting so original_content is the
    // real base content (needed for the net-zero dirty calc below and for
    // later diff/discard). If hydration fails we still allow the write —
    // original_content stays null, so the file is treated as new (always dirty).
    if (existing && existing.stub && existing.content == null && !existing.deleted) {
        try { await wsHydrate(repo, [filePath]); } catch (e) { /* see comment above */ }
        existing = (await getWorkspaceFile(repo, filePath)) || existing;
    }
    // H3: compare-and-swap with bounded retry (mirrors wsEdit). A concurrent
    // same-lineage mutation (parent + sub, Promise.all in js_eval, SW
    // pull/sync/push write-back) landing between our read and our write makes
    // the CAS fail; we then re-derive sha / original_content / pushed_* and the
    // cross-chat decision from the FRESH row instead of clobbering them with
    // values captured from the stale `existing`.
    var _wWriteDecision, wasDeleted, _wrFileId;
    for (var _wTry = 0; ; _wTry++) {
    _wWriteDecision = await _wsConflictDecision(repo, filePath, existing, chatId, force);
    if (_wWriteDecision.block) {
        var blocked = _wWriteDecision.block;
        blocked.success = false;
        blocked.error = blocked.message;
        blocked.path = filePath;
        return blocked;
    }
    wasDeleted = existing && existing.deleted;
    _wrFileId = (existing && existing.file_id) || _wrFileId || newFileId();
    // Net-zero edits (content matches original) should not be marked dirty.
    // A never-committed new file (original_content === null) is always dirty.
    var _origForWrite = existing ? existing.original_content : null;
    var _isDirty = (_origForWrite === null) ? true : (content !== _origForWrite);
    var _wCas = await _wsCasWrite(repo, filePath, existing || null, {
        id: repo + '::' + filePath,
        repo: repo,
        path: filePath,
        sha: existing ? existing.sha : null,
        // A stub whose hydration failed above still has no base content:
        // keep its stub flag (with the sha) so wsDiscard's new-file test
        // (`original_content === null && !(stub && sha)`) restores the
        // tracked stub instead of deleting the path from the workspace.
        stub: !!(existing && existing.stub && _origForWrite == null),
        content: content,
        original_content: _origForWrite,
        dirty: _isDirty,
        deleted: false,
        file_id: _wrFileId,
        pushed_pr: (existing && !wasDeleted) ? existing.pushed_pr : null,
        pushed_shas: (existing && !wasDeleted) ? existing.pushed_shas : null,
        pushed_pr_merged: (existing && !wasDeleted && existing.pushed_pr && existing.pushed_pr_merged) ? true : null,
        // #1079: a write after a push leaves the PR stamp but flags the row
        // as diverged from what was pushed (badge "changed since push").
        changed_since_push: (existing && !wasDeleted && existing.pushed_pr) ? ((existing.changed_since_push || content !== existing.content) ? true : null) : null,
        // Gitignored output (e.g. dist/ from extension_build) is not chat
        // work: never stamp ownership on it (sidebar / sub-agent handoff).
        last_modified_by_chat_id: (_isDirty && !_wWriteDecision.ignored) ? (chatId || null) : null,
        last_modified_by_chat_title: (_isDirty && !_wWriteDecision.ignored) ? (chatTitle || null) : null,
        last_modified_at: _isDirty ? Date.now() : null,
        force_taken_from: _isDirty ? _wsNextForceTakenFrom(_wWriteDecision, existing && existing.force_taken_from, chatId) : null
    });
    if (_wCas.ok) break;
    if (!_wCas.conflict) return { success: false, error: 'Failed to save write: ' + (_wCas.error || 'unknown error'), path: filePath };
    if (_wTry + 1 >= WS_CAS_MAX_TRIES) return { success: false, error: 'Write not applied: ' + filePath + ' kept changing concurrently (' + WS_CAS_MAX_TRIES + ' compare-and-swap attempts). Re-read and retry.', concurrent_modification: true, path: filePath };
    // Retry against the fresh row (null = removed concurrently → create).
    existing = _wCas.current || null;
    }
    registerFile(_wrFileId, { type: 'workspace', workspace: repo, path: filePath });
    var action = wasDeleted ? 'Restored' : (existing && !existing.deleted ? 'Updated' : 'Created');
    var resp = { success: true, message: action + ': ' + filePath, size: content.length, file_id: _wrFileId };
    if (_wWriteDecision.warn) resp.cross_chat_warning = _wWriteDecision.warn;
    return resp;
}

async function wsEdit(repo, filePath, edits, chatId, chatTitle, force) {
    if (!filePath) return { success: false, error: 'path is required for edit' };
    if (!edits || !edits.length) return { success: false, error: 'edits array is required' };
    var file = await getWorkspaceFile(repo, filePath);
    if (!file) return { success: false, error: 'File not found: ' + filePath };
    if (file.deleted) return { success: false, error: 'File was deleted: ' + filePath + '. Use workspace write to recreate it.' };

    // Lazy clone: hydrate stub content before applying edits
    if (file.stub && file.content == null) {
        var _eHyd = await wsHydrate(repo, [filePath]);
        file = await getWorkspaceFile(repo, filePath);
        var _eCause = _eHyd && (_eHyd.last_error || _eHyd.error);
        if (!file || file.content == null) return { success: false, error: 'Failed to fetch file content from GitHub: ' + filePath + (_eCause ? ' (' + _eCause + ')' : '') };
    }

    // H3: compare-and-swap with bounded retry. A concurrent same-lineage
    // mutation (parent + sub, Promise.all in js_eval, SW pull/sync) that lands
    // between our read and our write makes the CAS fail; we then re-apply the
    // SAME find/replace edits to the FRESH row (normal errors if the finds no
    // longer match) instead of clobbering the other write.
    for (var _eTry = 0; ; _eTry++) {
    var _wEditDecision = await _wsConflictDecision(repo, filePath, file, chatId, force);
    if (_wEditDecision.block) {
        var blocked = _wEditDecision.block;
        blocked.success = false;
        blocked.error = blocked.message;
        blocked.path = filePath;
        return blocked;
    }

    var result = applySearchReplaceEdits(file.content, edits);
    if (result.error) return { success: false, error: 'All edits failed', validationErrors: result.messages };

    var _eExpected = Object.assign({}, file);
    if (file.pushed_pr && result.content !== file.content) file.changed_since_push = true; // #1079
    file.content = result.content;
    // Net-zero edits (content matches original after rollback) should not be marked dirty.
    // A never-committed new file (original_content === null) stays dirty.
    file.dirty = (file.original_content === null) ? true : (file.content !== file.original_content);
    if (file.dirty) {
        file.last_modified_by_chat_id = chatId || null;
        file.last_modified_by_chat_title = chatTitle || null;
        file.last_modified_at = Date.now();
        file.force_taken_from = _wsNextForceTakenFrom(_wEditDecision, file.force_taken_from, chatId);
    } else {
        file.last_modified_by_chat_id = null;
        file.last_modified_by_chat_title = null;
        file.last_modified_at = null;
        file.force_taken_from = null;
    }
    var _eCas = await _wsCasWrite(repo, filePath, _eExpected, file);
    if (_eCas.ok) break;
    if (!_eCas.conflict) return { success: false, error: 'Failed to save edit: ' + (_eCas.error || 'unknown error'), path: filePath };
    if (_eTry + 1 >= WS_CAS_MAX_TRIES) return { success: false, error: 'Edit not applied: ' + filePath + ' kept changing concurrently (' + WS_CAS_MAX_TRIES + ' compare-and-swap attempts). Re-read and retry.', concurrent_modification: true, path: filePath };
    file = _eCas.current;
    if (!file) return { success: false, error: 'File not found: ' + filePath + ' (removed concurrently)', concurrent_modification: true };
    if (file.deleted) return { success: false, error: 'File was deleted: ' + filePath + ' (concurrently). Use workspace write to recreate it.', concurrent_modification: true };
    if (file.content == null) return { success: false, error: 'File content unavailable after a concurrent change: ' + filePath + '. Re-read and retry.', concurrent_modification: true };
    }
    if (typeof invalidateWorkspaceFilePointer === 'function') invalidateWorkspaceFilePointer(file.file_id);

    var resp = { success: true, editsApplied: result.appliedEdits };
    if (result.partialSuccess) { resp.partialSuccess = true; resp.failedEdits = result.failedEdits; }
    if (_wEditDecision.warn) resp.cross_chat_warning = _wEditDecision.warn;
    return resp;
}

async function wsCopy(wk, srcPath, destPath, chatId, chatTitle, force) {
    if (!srcPath) return { success: false, error: 'path is required for copy' };
    if (!destPath) return { success: false, error: 'dest is required for copy' };
    var file = await getWorkspaceFile(wk, srcPath);
    if (!file) return { success: false, error: 'Source file not found: ' + srcPath };
    if (file.deleted) return { success: false, error: 'Source file was deleted: ' + srcPath };
    // Lazy clone: hydrate stub content before copying
    if (file.stub && file.content == null) {
        var _cHyd = await wsHydrate(wk, [srcPath]);
        file = await getWorkspaceFile(wk, srcPath);
        var _cCause = _cHyd && (_cHyd.last_error || _cHyd.error);
        if (!file || file.content == null) return { success: false, error: 'Failed to fetch source file content from GitHub: ' + srcPath + (_cCause ? ' (' + _cCause + ')' : '') };
    }
    var existingDest = await getWorkspaceFile(wk, destPath);
    var _wCopyDecision = await _wsConflictDecision(wk, destPath, existingDest, chatId, force);
    if (_wCopyDecision.block) {
        var blocked = _wCopyDecision.block;
        blocked.success = false;
        blocked.error = blocked.message;
        blocked.path = destPath;
        return blocked;
    }
    var _cpFileId = (existingDest && existingDest.file_id) || newFileId();
    await setWorkspaceFile({
        id: wk + '::' + destPath,
        repo: wk,
        path: destPath,
        sha: null,
        content: file.content,
        original_content: null,
        dirty: true,
        deleted: false,
        file_id: _cpFileId,
        pushed_pr: null,
        pushed_shas: null,
        last_modified_by_chat_id: chatId || null,
        last_modified_by_chat_title: chatTitle || null,
        last_modified_at: Date.now()
    });
    registerFile(_cpFileId, { type: 'workspace', workspace: wk, path: destPath });
    var resp = { success: true, message: 'Copied ' + srcPath + ' → ' + destPath };
    if (_wCopyDecision.warn) resp.cross_chat_warning = _wCopyDecision.warn;
    return resp;
}

async function wsDelete(wk, filePath, chatId, chatTitle, force) {
    if (!filePath) return { success: false, error: 'path is required for delete' };
    var file = await getWorkspaceFile(wk, filePath);
    if (!file) return { success: false, error: 'File not found: ' + filePath };
    if (file.deleted) return { success: false, error: 'File already deleted: ' + filePath };

    var _wDelDecision = await _wsConflictDecision(wk, filePath, file, chatId, force);
    if (_wDelDecision.block) {
        var blocked = _wDelDecision.block;
        blocked.success = false;
        blocked.error = blocked.message;
        blocked.path = filePath;
        return blocked;
    }

    if (!file.sha) {
        // New file (never committed) — safe to remove from IndexedDB entirely.
        // CAS delete against the row read above: a concurrent write since
        // then keeps the row (H-race fix) instead of silently dropping it.
        var _delCas;
        try { _delCas = await _wsCasWrite(wk, filePath, file, null); } catch (e) { _delCas = { ok: false, error: e && e.message }; }
        if (!_delCas || !_delCas.ok) {
            if (_delCas && _delCas.conflict) return { success: false, conflict: true, path: filePath, error: 'File changed concurrently — not deleted: ' + filePath + '. Re-read it and retry.' };
            return { success: false, error: 'Failed to delete: ' + ((_delCas && _delCas.error) || 'unknown error') };
        }
        unregisterFile(file.file_id);
    } else {
        // Tracked file — mark as tombstone so push can delete from repo
        var _tombSnap = Object.assign({}, file);
        file.content = '';
        file.dirty = true;
        file.deleted = true;
        if (file.pushed_pr) file.changed_since_push = true; // #1079
        file.last_modified_by_chat_id = chatId || null;
        file.last_modified_by_chat_title = chatTitle || null;
        file.last_modified_at = Date.now();
        file.force_taken_from = _wsNextForceTakenFrom(_wDelDecision, file.force_taken_from, chatId);
        var _tombCas = await _wsCasWrite(wk, filePath, _tombSnap, file);
        if (!_tombCas || !_tombCas.ok) {
            if (_tombCas && _tombCas.conflict) return { success: false, conflict: true, path: filePath, error: 'File changed concurrently — not deleted: ' + filePath + '. Re-read it and retry.' };
            return { success: false, error: 'Failed to delete: ' + ((_tombCas && _tombCas.error) || 'unknown error') };
        }
    }
    var resp = { success: true, message: 'Deleted: ' + filePath };
    if (_wDelDecision.warn) resp.cross_chat_warning = _wDelDecision.warn;
    return resp;
}

// opts.expected (single-file mode only): CAS against THIS snapshot row instead
// of the row read here — wsBranch passes the raw row it copied, so a file
// edited after the fork copy is kept (reported as conflict) rather than lost.
async function wsDiscard(wk, filePath, chatId, chatTitle, force, opts) {
    var meta = await getWorkspaceMeta(wk);
    if (!meta) return { success: false, error: 'Repo not cloned. Use workspace clone first.' };

    var files = await getAllWorkspaceFiles(wk);
    var targets = filePath
        ? files.filter(function(f) { return f.path === filePath; })
        : files.filter(function(f) { return f.dirty; });

    if (filePath && targets.length === 0) return { success: false, error: 'File not found: ' + filePath };
    if (targets.length === 0) return { success: true, message: 'No dirty files to discard', discarded: 0 };

    // Cross-chat guard — partition targets into proceedable vs blocked.
    // - force=true: all proceedable.
    // - gitignored path: proceedable (generated artefacts don't gate cross-chat work).
    // - other chat dormant (soft warn): proceedable, attach warning.
    // - other chat actively running (hard block): blocked unless force.
    // Single-file requests preserve old semantics: if the one file is blocked, return error.
    var proceedable = [];
    var blocking = [];
    var warnings = [];
    if (force) {
        proceedable = targets.slice();
    } else {
        var _disIgnored = await wsGetIgnoreFilter(wk);
        for (var ci = 0; ci < targets.length; ci++) {
            var tgt = targets[ci];
            if (_disIgnored(tgt.path)) { proceedable.push(tgt); continue; }
            var conflict = _wsCheckCrossChatConflict(tgt, chatId);
            if (conflict && conflict.hard) {
                blocking.push({ path: tgt.path, conflict: conflict });
            } else {
                if (conflict) warnings.push({ path: tgt.path, warning: conflict });
                proceedable.push(tgt);
            }
        }
    }

    if (filePath && blocking.length > 0 && proceedable.length === 0) {
        return {
            success: false,
            cross_chat_conflict: true,
            error: 'Discard blocked — file is locked by another running chat. Pass {"force": true} to override.',
            blocking_files: blocking
        };
    }

    var discarded = [];
    var _dRaced = [];
    // opts.remoteCheck (the user-facing discard): never restore a base that the
    // remote has already moved past (e.g. our PR merged) — restore to the
    // remote blob instead. The remote tree is fetched lazily, once.
    // Fail-closed: when the remote cannot be verified (ref/tree fetch failed,
    // tree truncated) the discard is REFUSED — it never falls back to the
    // possibly-stale original_content.
    var _dRemote; // undefined = not fetched, null = unavailable (unverified)
    var _dRemoteAhead = [];
    var _dUnverified = [];
    var _dRemoteDeleted = [];
    // Agents have no sync/pull action — the ↻ sync button is the user's.
    var _dHint = 'ask the user to click \u21bb sync on the workspace, then discard again';
    async function _dGetRemoteTree() {
        if (_dRemote !== undefined) return _dRemote;
        _dRemote = null;
        try {
            var _dRepo = meta.github_repo || parseWsKey(wk).repo;
            // A never-pushed local fork has no remote branch yet — read the
            // base branch it was cut from instead of 404ing on its own name.
            var _dBranch = (_wsForkNeverPushed(meta) && meta.base_branch) ? meta.base_branch : meta.branch;
            var _dRef = await githubApi('GET', '/repos/' + _dRepo + '/git/ref/heads/' + encodeURIComponent(_dBranch));
            if (!_dRef || !_dRef.ok || !_dRef.body || !_dRef.body.object || !_dRef.body.object.sha) return null;
            // No up-to-date shortcut: even at our own head the path may be gone
            // upstream (a pre-fix sync moved HEAD past the deletion), so the
            // deleted-path check below always runs against the real tree.
            var _dTree = await githubApi('GET', '/repos/' + _dRepo + '/git/trees/' + _dRef.body.object.sha + '?recursive=1');
            if (!_dTree || !_dTree.ok || !_dTree.body || _dTree.body.truncated || !Array.isArray(_dTree.body.tree)) return null;
            var _dMap = {};
            _dTree.body.tree.forEach(function(e) { if (e.type === 'blob') _dMap[e.path] = e.sha; });
            _dRemote = { tree: _dMap, repo: _dRepo };
        } catch (e) { _dRemote = null; }
        return _dRemote;
    }
    for (var i = 0; i < proceedable.length; i++) {
        var f = proceedable[i];
        // CAS expected: the caller's snapshot (single-file) or the row as read
        // above (copied BEFORE the in-place restore mutation below).
        var _dSnap = (filePath && opts && opts.expected) ? opts.expected : Object.assign({}, f);
        if (!f.dirty) {
            if (filePath) return { success: false, error: 'File is not modified: ' + filePath };
            continue;
        }
        if (f.original_content === null && !(f.stub && f.sha)) {
            // New file — remove entirely (CAS delete: a row written since the
            // snapshot is kept, not dropped).
            var _dDel;
            try { _dDel = await _wsCasWrite(wk, f.path, _dSnap, null); } catch (e) { _dDel = { ok: false, error: e && e.message }; }
            if (!_dDel || !_dDel.ok) {
                if (_dDel && _dDel.conflict) {
                    _dRaced.push(f.path);
                    if (filePath) return { success: false, conflict: true, path: f.path, error: 'File changed concurrently — not discarded: ' + f.path };
                }
                continue;
            }
            unregisterFile(f.file_id);
            discarded.push({ path: f.path, action: 'removed' });
        } else {
            // Modified or deleted file — restore original content. For a
            // tracked-but-never-hydrated stub (original_content null, stub +
            // sha set) this restores the stub itself: content goes back to
            // null and the blob is re-fetched on demand.
            var _dRestore = f.original_content, _dNewSha = null;
            if (opts && opts.remoteCheck && f.sha) {
                var _dRt = await _dGetRemoteTree();
                if (!_dRt) {
                    if (filePath) return { success: false, unverified: true, path: f.path, error: "Discard refused — couldn't verify remote (GitHub API error or truncated tree), so the possibly-stale base was not restored — " + _dHint + ': ' + f.path };
                    _dUnverified.push(f.path);
                    continue;
                }
                var _dRs = _dRt.tree[f.path] || null;
                if (!_dRs && f.deleted) {
                    // m14: deleted locally AND on the remote — both sides agree,
                    // so drop the row (CAS) instead of refusing as remote_deleted.
                    var _dBoth;
                    try { _dBoth = await _wsCasWrite(wk, f.path, _dSnap, null); } catch (e) { _dBoth = { ok: false, error: e && e.message }; }
                    if (!_dBoth || !_dBoth.ok) {
                        if (_dBoth && _dBoth.conflict) {
                            _dRaced.push(f.path);
                            if (filePath) return { success: false, conflict: true, path: f.path, error: 'File changed concurrently — not discarded: ' + f.path };
                        }
                        continue;
                    }
                    if (f.file_id) unregisterFile(f.file_id);
                    discarded.push({ path: f.path, action: 'removed' });
                    continue;
                }
                if (!_dRs) {
                    if (filePath) return { success: false, remote_deleted: true, path: f.path, error: 'Discard refused — ' + f.path + ' no longer exists on the remote branch (deleted upstream), so its stale base was not restored. To drop your local copy use workspace delete on it; to keep your edits, leave it (sync reports it as a remote_deleted conflict).' };
                    _dRemoteDeleted.push(f.path);
                    continue;
                }
                if (_dRs && _dRs !== f.sha) {
                    var _dBlob = null;
                    try { _dBlob = await githubApi('GET', '/repos/' + _dRt.repo + '/git/blobs/' + _dRs); } catch (e) { _dBlob = null; }
                    if (_dBlob && _dBlob.ok && _dBlob.body && _dBlob.body.content != null) {
                        _dRestore = _wsDecodeBlobBody(_dBlob.body);
                        _dNewSha = _dRs;
                    } else {
                        var _dAheadMsg = 'remote ahead: ' + f.path + ' changed on the remote (' + String(_dRs).slice(0, 7) + ') and its content could not be fetched, so the stale local base was not restored — ' + _dHint + '.';
                        if (filePath) return { success: false, remote_ahead: true, path: f.path, error: 'Discard refused — ' + _dAheadMsg };
                        _dRemoteAhead.push(f.path);
                        continue;
                    }
                }
            }
            if (_dNewSha) { f.original_content = _dRestore; f.sha = _dNewSha; f.stub = false; }
            f.content = _dRestore;
            f.dirty = false;
            f.deleted = false;
            f.pushed_pr = null;
            f.pushed_shas = null;
            f.last_modified_by_chat_id = null;
            f.last_modified_by_chat_title = null;
            f.last_modified_at = null;
            f.force_taken_from = null;
            var _dRes = await _wsCasWrite(wk, f.path, _dSnap, f);
            if (!_dRes || !_dRes.ok) {
                if (_dRes && _dRes.conflict) {
                    _dRaced.push(f.path);
                    if (filePath) return { success: false, conflict: true, path: f.path, error: 'File changed concurrently — not discarded: ' + f.path };
                } else if (filePath) {
                    return { success: false, error: 'Failed to discard ' + f.path + ': ' + ((_dRes && _dRes.error) || 'unknown error') };
                }
                continue;
            }
            if (typeof invalidateWorkspaceFilePointer === 'function') invalidateWorkspaceFilePointer(f.file_id);
            discarded.push(_dNewSha ? { path: f.path, action: 'restored_to_remote', sha: _dNewSha } : { path: f.path, action: 'restored' });
        }
    }
    var resp = { success: true, message: 'Discarded changes to ' + discarded.length + ' file(s)', discarded: discarded.length, files: discarded };
    if (_dRemoteAhead.length > 0) {
        resp.remote_ahead = _dRemoteAhead;
        resp.message += ' (' + _dRemoteAhead.length + ' file(s) not discarded — remote ahead, ' + _dHint + ': ' + _dRemoteAhead.join(', ') + ')';
    }
    if (_dUnverified.length > 0) {
        resp.unverified = _dUnverified;
        resp.message += ' (' + _dUnverified.length + " file(s) not discarded — couldn't verify remote, " + _dHint + ': ' + _dUnverified.join(', ') + ')';
    }
    if (_dRemoteDeleted.length > 0) {
        resp.remote_deleted = _dRemoteDeleted;
        resp.message += ' (' + _dRemoteDeleted.length + ' file(s) not discarded — no longer on the remote (use workspace delete to drop them): ' + _dRemoteDeleted.join(', ') + ')';
    }
    if (_dRaced.length > 0) {
        resp.changed_concurrently = _dRaced;
        resp.message += ' (' + _dRaced.length + ' file(s) changed concurrently and were kept: ' + _dRaced.join(', ') + ')';
    }
    if (blocking.length > 0) {
        resp.skipped_files = blocking;
        resp.message += ' (' + blocking.length + ' file(s) skipped — locked by another running chat; pass {"force": true} to discard them too)';
    }
    if (warnings.length > 0) resp.cross_chat_warnings = warnings;
    return resp;
}

// =============================================
// Workspace pinning + local forks + edit moves
// =============================================

// Shared pin helper — used by the `pin` workspace action AND the workspace
// dropdown UI (040-tools-settings.js). Enforces the single-pin-per-repo
// invariant: pinning a workspace clears any other pin on workspaces of the
// same owner/repo. Pass unpin=true to clear this workspace's pin.
// The pinned workspace wins default-workspace resolution (resolveWorkspace)
// and the extension_build auto-detect, so "Reload" builds the pinned fork.
async function setWorkspacePin(wk, unpin) {
    var meta = await getWorkspaceMeta(wk);
    if (!meta) return { success: false, error: 'Workspace "' + wk + '" not found.' };
    var githubRepo = meta.github_repo || parseWsKey(wk).repo;
    var cleared = [];
    if (!unpin) {
        var all = await getAllWorkspaceMetas();
        for (var i = 0; i < all.length; i++) {
            var m = all[i];
            if (m && m.repo !== wk && m.pinned && (m.github_repo || parseWsKey(m.repo).repo) === githubRepo) {
                // S8B-01: patch only `pinned` on the fresh row (the `all` snapshot may be stale).
                if (await patchWorkspaceMeta(m.repo, function(c) { if (!c.pinned) return false; c.pinned = false; })) cleared.push(m.repo);
            }
        }
    }
    // S8B-01: patch only `pinned` on the fresh row, never the stale `meta` snapshot.
    // m6: the row can vanish between the read above and this patch (concurrent
    // delete) — patchWorkspaceMeta then resolves false; never report success.
    var _pinWritten = await patchWorkspaceMeta(wk, function(c) { c.pinned = !unpin; });
    if (_pinWritten === false) return { success: false, error: 'Workspace "' + wk + '" disappeared before the pin could be written.', unpinned: cleared.length ? cleared : undefined };
    try { AgentEvents.emit('workspaceMutated', { action: 'pin', repo: wk, pinned: !unpin }); } catch (e) {}
    var res = { success: true, workspace: wk, pinned: !unpin };
    if (cleared.length) res.unpinned = cleared;
    return res;
}

// Local fork: create workspace owner/repo::<newBranch> by COPYING the source
// workspace's rows. Post-blob-store the rows are light sha refs, so the copy
// is cheap — sha/stub/size/flags are preserved, ids and file_ids are fresh,
// and pushed_pr/pushed_shas are NOT copied (cross-chat ownership stamps ARE
// preserved on the fork copies, so the mutation lock survives the fork). Dirty rows'
// overlay content travels to the fork (that is the point: work already
// started on the source branch moves to the fork). With moveDirty (default)
// the SOURCE's dirty files are then reverted clean (discard semantics) so
// the edits live in exactly one place; moveDirty=false keeps both. Dirty
// files HARD-locked by another chat do not travel: the fork gets their
// pristine base, the source keeps the foreign edits (see left_behind).
// The REMOTE branch does not exist yet — wsPush creates the ref lazily on
// the first push, cutting it from the fork's base branch (meta.base_branch).
// The fork is pinned automatically (it is the workspace the user is about
// to work/build on).
async function wsBranch(wk, newBranch, moveDirty, chatId, chatTitle, force) {
    if (!newBranch || typeof newBranch !== 'string') return { success: false, error: 'branch (the new branch name) is required for the branch action' };
    newBranch = newBranch.replace(/^\s+|\s+$/g, '');
    if (!newBranch || newBranch.indexOf('::') !== -1 || /\s/.test(newBranch)) return { success: false, error: 'Invalid branch name: "' + newBranch + '"' };
    var meta = await getWorkspaceMeta(wk);
    if (!meta) return { success: false, error: 'Workspace "' + wk + '" not found.' };
    if (newBranch === meta.branch) return { success: false, error: 'New branch name "' + newBranch + '" is the same as the source branch.' };
    var githubRepo = meta.github_repo || parseWsKey(wk).repo;
    var targetWk = wsKey(githubRepo, newBranch);
    var existing = await getWorkspaceMeta(targetWk);
    if (existing) return { success: false, error: 'Workspace "' + targetWk + '" already exists. Use move to transfer edits, or delete it first.' };

    // Copy rows RAW (no blob resolution) — clean rows carry only sha refs;
    // dirty rows keep their inline overlay content, which must travel.
    var allRows = await getAllWorkspaceFilesAllRepos();

    // Cross-chat guard: forking sweeps dirty files into the fork and (with
    // moveDirty, the default) force-discards them from the source — which
    // would bypass the per-file mutation lock. Dirty files that HARD-conflict
    // with another owner (owner chat running, or stamp recent/unowned-recent)
    // are LEFT BEHIND instead of failing the fork: the fork receives their
    // pristine base version and their source rows are not touched, so the
    // owning chat keeps its in-progress work. Soft (dormant+stale) foreign
    // dirty files keep travelling as before. force=true sweeps everything.
    var leftBehind = [];
    // Null prototype: repo paths like "constructor"/"toString" must not hit
    // inherited Object keys and be mistaken for left-behind entries.
    var leftBehindSet = Object.create(null);
    if (!force) {
        for (var gi = 0; gi < allRows.length; gi++) {
            var gr = allRows[gi];
            if (!gr || gr.repo !== wk || !gr.dirty) continue;
            var gDec = await _wsConflictDecision(wk, gr.path, gr, chatId, false);
            if (gDec.block) {
                leftBehind.push(gr.path);
                leftBehindSet[gr.path] = true;
            }
        }
    }

    var copied = 0;
    var dirtyCopied = [];
    // Raw source rows AS COPIED (H4): the post-copy discard CASes against
    // these, so a source file edited after its copy keeps the new edit.
    var _copiedSnap = Object.create(null);
    for (var i = 0; i < allRows.length; i++) {
        var src = allRows[i];
        if (!src || src.repo !== wk) continue;
        var copy = Object.assign({}, src);
        copy.id = targetWk + '::' + src.path;
        copy.repo = targetWk;
        copy.file_id = newFileId();
        copy.pushed_pr = null;
        copy.pushed_shas = null;
        // Preserve cross-chat ownership stamps on the fork copies — stripping
        // them would let anyone silently take over another chat's in-progress
        // edits simply by forking the workspace.
        copy.last_modified_by_chat_id = src.last_modified_by_chat_id || null;
        copy.last_modified_by_chat_title = src.last_modified_by_chat_title || null;
        copy.last_modified_at = src.last_modified_at || null;
        if (leftBehindSet[src.path]) {
            // Hard-conflicting foreign dirty row: the fork gets the PRISTINE
            // base version with no dirty overlay and no ownership stamp — the
            // owning chat's uncommitted edits stay only in the source. A
            // never-committed new file (no sha) has no base version: no fork
            // row. Any other row has a base blob on GitHub — when the base
            // content is not held locally (deleted-without-hydration stub, or
            // a write whose pre-write hydration failed: sha set,
            // original_content null, stub unset), copy a CLEAN STUB so the
            // fork re-hydrates the pristine base by sha on demand.
            if (!src.sha) continue;
            if (src.original_content === null) {
                copy.content = null;
                copy.stub = true;
            } else {
                copy.content = src.original_content;
            }
            copy.dirty = false;
            copy.deleted = false;
            copy.last_modified_by_chat_id = null;
            copy.last_modified_by_chat_title = null;
            copy.last_modified_at = null;
        }
        await setWorkspaceFile(copy);
        registerFile(copy.file_id, { type: 'workspace', workspace: targetWk, path: copy.path });
        copied++;
        if (src.dirty && !leftBehindSet[src.path]) { dirtyCopied.push(src.path); _copiedSnap[src.path] = src; }
    }

    await setWorkspaceMeta({
        repo: targetWk,
        github_repo: githubRepo,
        branch: newBranch,
        forked_from: wk,
        base_branch: meta.branch,
        head_sha: meta.head_sha,
        tree_sha: meta.tree_sha,
        lazy: meta.lazy,
        cloned_at: Date.now(),
        last_used_at: Date.now()
    });

    // moveDirty (default): revert the SOURCE's dirty files so the edits live
    // only on the fork. force=true — the copy already preserved the edits.
    var movedOut = false;
    var _keptOnSource = [];
    if (moveDirty !== false && dirtyCopied.length > 0) {
        try {
            // Discard ONLY the travelled paths, each CAS'd against the row
            // snapshot that was copied (never discard-all: rows dirtied after
            // the scan, or foreign rows left behind, must survive).
            var allDiscarded = true;
            for (var di = 0; di < dirtyCopied.length; di++) {
                var discOne = await wsDiscard(wk, dirtyCopied[di], chatId, chatTitle, true, { expected: _copiedSnap[dirtyCopied[di]] });
                if (!discOne || !discOne.success) {
                    allDiscarded = false;
                    if (discOne && discOne.conflict) _keptOnSource.push(dirtyCopied[di]);
                }
            }
            // Only claim moved AFTER the loop completes — a discard that
            // throws mid-loop must not leave movedOut=true with paths
            // still undiscarded (the catch below swallows the error).
            movedOut = allDiscarded;
        } catch (e) {}
    }

    var pinRes = null;
    try { pinRes = await setWorkspacePin(targetWk, false); } catch (e) {}

    var res = {
        success: true,
        workspace: targetWk,
        forked_from: wk,
        branch: newBranch,
        base_branch: meta.branch,
        files: copied,
        dirty_files: dirtyCopied,
        dirty_moved: movedOut,
        pinned: !!(pinRes && pinRes.success),
        message: 'Forked "' + wk + '" → "' + targetWk + '" (' + copied + ' files, ' + dirtyCopied.length + ' dirty ' + (movedOut ? 'moved' : 'copied') + '). The remote branch does not exist yet — the first push creates it from base "' + meta.branch + '".'
    };
    if (leftBehind.length > 0) {
        res.left_behind = leftBehind;
        res.message += ' ' + leftBehind.length + ' dirty file(s) hard-locked by other chats were left behind: the fork got their pristine base version (or no row for never-committed new files) and their uncommitted edits stay in the source workspace: ' + leftBehind.join(', ') + '.';
    }
    if (_keptOnSource.length > 0) {
        res.changed_during_fork = _keptOnSource;
        res.warning = _keptOnSource.length + ' file(s) changed in the source while forking and were not discarded there (the fork holds the earlier version): ' + _keptOnSource.join(', ') + '.';
        res.message += ' Warning: ' + res.warning;
    }
    return res;
}

// Move dirty edits from workspace `wk` onto workspace `targetWk`.
// For each dirty source file the source's overlay content is written onto
// the target row (dirty recomputed against the TARGET's own original), then
// the source row is discarded (restored clean, or removed when it was a
// never-committed new file). Conflict policy:
//   - target row itself dirty with DIFFERENT content → the WHOLE move is
//     blocked (nothing moves) unless force, which overwrites.
//   - target base sha differs from source base sha → allowed, but reported
//     in base_diverged.
// Returns { success, moved: [...], skipped: [...], base_diverged: [...] }.
async function wsMove(wk, targetWk, paths, force, chatId, chatTitle, internalAutoMove) {
    if (!targetWk) return { success: false, error: '"to" (target workspace key) is required for move' };
    if (targetWk === wk) return { success: false, error: 'Source and target workspaces are identical.' };
    var srcMeta = await getWorkspaceMeta(wk);
    if (!srcMeta) return { success: false, error: 'Workspace "' + wk + '" not found.' };
    var tgtMeta = await getWorkspaceMeta(targetWk);
    if (!tgtMeta) return { success: false, error: 'Target workspace "' + targetWk + '" not found. Clone or branch it first.' };

    var files = await getAllWorkspaceFiles(wk);
    var dirtyRows = files.filter(function(f) { return f.dirty; });
    var skipped = [];
    var selected;
    if (Array.isArray(paths) && paths.length) {
        var byPath = {};
        dirtyRows.forEach(function(f) { byPath[f.path] = f; });
        selected = [];
        for (var i = 0; i < paths.length; i++) {
            var p = String(paths[i]).replace(/^\/+/, '');
            if (byPath[p]) selected.push(byPath[p]);
            else skipped.push({ path: p, reason: 'not dirty in source workspace' });
        }
    } else {
        selected = dirtyRows;
    }
    if (selected.length === 0) {
        return { success: true, moved: [], skipped: skipped, base_diverged: [], message: 'No dirty files to move.' };
    }

    // Pass 1 — plan + conflict detection. Any conflict blocks the WHOLE move
    // (unless force), so a half-moved state never exists.
    var plan = [];
    var conflicts = [];
    var foreignBlocked = [];
    var baseDiverged = [];
    for (var si = 0; si < selected.length; si++) {
        var srcRow = selected[si];
        // Cross-chat guard on SOURCE rows: moving a file discards it from the
        // source workspace, which would bypass the per-file mutation lock.
        // Only the internal merge-lifecycle auto-move (wsSync) passes
        // internalAutoMove=true and is exempt — it preserves the ownership
        // stamps onto the target. A user-initiated move still runs the guard
        // even when chatId is unresolvable (null): a null owner vs a foreign
        // owner counts as a conflict per _wsCheckCrossChatConflict's semantics.
        if (!internalAutoMove && !force) {
            var srcDec = await _wsConflictDecision(wk, srcRow.path, srcRow, chatId, false);
            if (srcDec.block) {
                foreignBlocked.push({
                    path: srcRow.path,
                    owner_chat_id: srcDec.block.last_modified_by_chat_id,
                    owner_chat_title: srcDec.block.last_modified_by_chat_title,
                    last_modified_ago: srcDec.block.last_modified_ago
                });
                continue;
            }
        }
        var tgtRow = await getWorkspaceFile(targetWk, srcRow.path);
        if (srcRow.deleted && (!tgtRow || tgtRow.deleted)) {
            // Moving a deletion needs an existing, not-already-deleted target.
            skipped.push({ path: srcRow.path, reason: tgtRow ? 'already deleted in target' : 'does not exist in target' });
            continue;
        }
        if (tgtRow && tgtRow.dirty) {
            var sameState = (!!srcRow.deleted === !!tgtRow.deleted) && (srcRow.deleted || tgtRow.content === srcRow.content);
            if (!sameState && !force) { conflicts.push(srcRow.path); continue; }
        }
        if (tgtRow && srcRow.sha && tgtRow.sha && tgtRow.sha !== srcRow.sha) baseDiverged.push(srcRow.path);
        plan.push({ src: srcRow, tgt: tgtRow });
    }
    if (foreignBlocked.length > 0) {
        return {
            success: false,
            error: 'Move blocked — ' + foreignBlocked.length + ' source file(s) have uncommitted changes owned by another chat that is running or recently active: ' + foreignBlocked.map(function(b) { return b.path; }).join(', ') + '. Coordinate with the owning chat(s), or pass {"force": true} to move them anyway.',
            foreign_blocked: foreignBlocked,
            moved: [],
            skipped: skipped,
            base_diverged: []
        };
    }
    if (conflicts.length > 0) {
        return {
            success: false,
            error: 'Move blocked — the target workspace has its own dirty changes with different content for: ' + conflicts.join(', ') + '. Pass {"force": true} to overwrite them, or move a narrower `files` list.',
            conflicts: conflicts,
            moved: [],
            skipped: skipped,
            base_diverged: []
        };
    }

    // Pass 2 — execute: write onto target, then discard the source row.
    // RM1 (#959): every write is compare-and-swap against the pass-1 plan
    // rows. A source edited after planning is NOT moved (its newer edit stays
    // in the source; reported in changed_during_move); a target row changed
    // after planning is NOT overwritten (reported in target_changed).
    var moved = [];
    var changedDuringMove = [];
    var targetChanged = [];
    var _mvRev = (typeof _wsRowRevision === 'function') ? _wsRowRevision : function(r) { return r ? JSON.stringify([!!r.dirty, !!r.deleted, r.sha || null, r.last_modified_at || null, r.dirty ? r.content : null]) : null; };
    for (var mi = 0; mi < plan.length; mi++) {
        var src = plan[mi].src;
        var tgt = plan[mi].tgt;
        // Pre-check: the source row must still be the planned snapshot.
        var _mvCur = null;
        try { _mvCur = await getWorkspaceFile(wk, src.path); } catch (e) { _mvCur = null; }
        if (_mvRev(_mvCur) !== _mvRev(src)) { changedDuringMove.push(src.path); continue; }
        // Snapshot the planned target BEFORE the in-place mutation below.
        var _tgtSnap = tgt ? Object.assign({}, tgt) : null;
        var _tgtWrite;
        if (src.deleted) {
            // Move a deletion: tombstone the target row (its own original is
            // kept for restore-on-discard).
            tgt.deleted = true;
            tgt.dirty = true;
            tgt.last_modified_by_chat_id = src.last_modified_by_chat_id || chatId || null;
            tgt.last_modified_by_chat_title = src.last_modified_by_chat_title || chatTitle || null;
            tgt.last_modified_at = Date.now();
            _tgtWrite = tgt;
        } else if (tgt) {
            // Recompute dirty against the TARGET's own original.
            var clean = false;
            if (tgt.original_content != null) {
                clean = (src.content === tgt.original_content);
            } else if (tgt.sha) {
                try { clean = (await computeGitBlobSha(src.content)) === tgt.sha; } catch (e) { clean = false; }
            }
            if (clean) {
                // Content equals the target's own base — target stays/becomes clean.
                if (tgt.original_content != null) tgt.content = tgt.original_content;
                tgt.deleted = false;
                tgt.dirty = false;
                tgt.pushed_pr = null;
                tgt.pushed_shas = null;
                tgt.last_modified_by_chat_id = null;
                tgt.last_modified_by_chat_title = null;
                tgt.last_modified_at = null;
            } else {
                tgt.content = src.content;
                tgt.dirty = true;
                tgt.deleted = false;
                // A never-hydrated stub keeps stub:true (original_content is
                // unknown locally) so a later discard restores the stub itself.
                if (tgt.original_content != null) tgt.stub = false;
                tgt.last_modified_by_chat_id = src.last_modified_by_chat_id || chatId || null;
                tgt.last_modified_by_chat_title = src.last_modified_by_chat_title || chatTitle || null;
                tgt.last_modified_at = Date.now();
            }
            _tgtWrite = tgt;
        } else {
            // No target row — becomes a new file in the target workspace.
            var nfId = newFileId();
            _tgtWrite = {
                id: targetWk + '::' + src.path,
                repo: targetWk,
                path: src.path,
                sha: null,
                size: null,
                content: src.content,
                original_content: null,
                stub: false,
                dirty: true,
                file_id: nfId,
                pushed_pr: null,
                pushed_shas: null,
                last_modified_by_chat_id: src.last_modified_by_chat_id || chatId || null,
                last_modified_by_chat_title: src.last_modified_by_chat_title || chatTitle || null,
                last_modified_at: Date.now()
            };
        }
        var _tw;
        try { _tw = await _wsCasWrite(targetWk, src.path, _tgtSnap, _tgtWrite); } catch (e) { _tw = { ok: false, error: e && e.message }; }
        if (!_tw || !_tw.ok) {
            // Target changed since planning (or write failed): leave both
            // rows as they are — the source keeps its edit.
            targetChanged.push(src.path);
            continue;
        }
        if (!tgt) registerFile(nfId, { type: 'workspace', workspace: targetWk, path: src.path });
        // Discard the source row — restores clean content, releases ownership
        // stamps, removes never-committed new files (+ unregisters file_id).
        // CAS'd against the planned snapshot: a source edit that lands after
        // the pre-check is kept on the source (target holds the earlier one).
        var _disc = null;
        try { _disc = await wsDiscard(wk, src.path, chatId, chatTitle, true, { expected: src }); } catch (e) { _disc = null; }
        if (_disc && !_disc.success && _disc.conflict) { changedDuringMove.push(src.path); continue; }
        moved.push(src.path);
    }

    var result = {
        success: true,
        from: wk,
        to: targetWk,
        moved: moved,
        skipped: skipped,
        base_diverged: baseDiverged,
        message: 'Moved ' + moved.length + ' dirty file(s) from "' + wk + '" to "' + targetWk + '"' + (skipped.length ? ' (' + skipped.length + ' skipped)' : '') + '.'
    };
    if (baseDiverged.length > 0) {
        result.warning = 'Base diverged for ' + baseDiverged.length + ' file(s) — the target\'s original differs from the source\'s; review the diff in the target workspace.';
    }
    if (changedDuringMove.length > 0) {
        result.changed_during_move = changedDuringMove;
        var _cdw = changedDuringMove.length + ' source file(s) changed while moving and were not discarded from the source (it keeps the newer edit; the target may hold the earlier version): ' + changedDuringMove.join(', ') + '.';
        result.warning = (result.warning ? result.warning + ' ' : '') + _cdw;
        result.message += ' Warning: ' + _cdw;
    }
    if (targetChanged.length > 0) {
        result.target_changed = targetChanged;
        var _tcw = targetChanged.length + ' target file(s) changed concurrently and were not overwritten (source left as is): ' + targetChanged.join(', ') + '.';
        result.warning = (result.warning ? result.warning + ' ' : '') + _tcw;
        result.message += ' Warning: ' + _tcw;
    }
    return result;
}

// Mirror of wsHydrate's batching rules — estimates request count, bytes and
// duration WITHOUT fetching. ~1.2s per GraphQL batch round-trip (measured on
// twbs/bootstrap hydrations). Used by wsGrep's slow-hydration guard.
// Heuristic: extensions GitHub's GraphQL Blob.text reports as isBinary — these
// land on the REST fallback (extra round trips the GraphQL batch count misses).
function _wsLikelyBinaryPath(p) {
    return /\.(png|jpe?g|gif|webp|ico|bmp|tiff?|woff2?|ttf|otf|eot|zip|gz|tgz|bz2|xz|7z|rar|jar|pdf|mp[34]|mov|avi|webm|wasm|exe|dll|so|dylib|class|bin|psd|ai|sketch|ogg|flac|heic|avif)$/i.test(p);
}

function _wsEstimateHydration(stubs) {
    var MAX_BATCH_COUNT = 100;
    var MAX_BATCH_BYTES = 2000000;
    var batches = 0;
    var cur = 0, curBytes = 0, bytes = 0, binCount = 0;
    for (var i = 0; i < stubs.length; i++) {
        var sz = stubs[i].size || 0;
        bytes += sz;
        if (_wsLikelyBinaryPath(stubs[i].path)) binCount++;
        if (cur > 0 && (cur >= MAX_BATCH_COUNT || curBytes + sz > MAX_BATCH_BYTES)) {
            batches++; cur = 0; curBytes = 0;
        }
        cur++; curBytes += sz;
    }
    if (cur > 0) batches++;
    // GraphQL round trips (~1.2s each) + download time (~300 KB/s conservative)
    // + REST-fallback round trips for likely-binary blobs (batches of 15, ~1s).
    var seconds = batches * 1.2 + bytes / 300000 + Math.ceil(binCount / 15) * 1.0;
    return { batches: batches, bytes: bytes, binary_files: binCount, seconds: seconds };
}

async function wsGrep(repo, pattern, pathPrefix, includeIgnored, force, chatId, limit, ignoreCase) {
    if (!pattern) return { success: false, error: 'pattern is required for grep' };
    // #13: accept a Perl/Python-style leading (?i) — JS RegExp rejects it. The
    // regex below is case-insensitive ('gim') unless ignore_case:false opts
    // out — and an explicit inline (?i) HONOURS the caller's intent, i.e. it
    // forces case-insensitive matching even when ignore_case is false instead
    // of being silently dropped.
    pattern = String(pattern);
    var _inlineIgnoreCase = /^\(\?i\)/.test(pattern);
    if (_inlineIgnoreCase) { pattern = pattern.replace(/^\(\?i\)/, ''); ignoreCase = true; }
    var meta = await getWorkspaceMeta(repo);
    if (!meta) return { success: false, error: 'Repo not cloned. Use workspace clone first.' };

    var files = await getAllWorkspaceFiles(repo);
    var isIgnored = includeIgnored ? function() { return false; } : await wsGetIgnoreFilter(repo);
    var regex;
    try { regex = new RegExp(pattern, ignoreCase === false ? 'gm' : 'gim'); } catch (e) { return { success: false, error: 'Invalid regex: ' + e.message }; }

    // Lazy clone: hydrate all in-scope stubs (prefix + ignore filter) before scanning
    var _gScope = function(p) {
        if (pathPrefix && p.indexOf(pathPrefix) !== 0) return false;
        return !isIgnored(p);
    };

    // Slow-hydration guard: estimate the fetch cost BEFORE hydrating. A huge
    // scope (est. > 60s) is refused with a per-folder breakdown so the agent
    // can narrow the scope via `path` — or override with {"force": true}.
    if (!force) {
        // #13: likely-binary stubs (media, fonts, archives) are deliberately
        // never hydrated by grep (see the wsHydrate filter below) and are
        // skipped by the scan loop — exclude them from the estimate so media
        // dirs never trigger slow_grep. Text-ish files (.svg, .lock) are NOT
        // in _wsLikelyBinaryPath, so they stay greppable.
        var _gStubs = files.filter(function(f) {
            return f.stub && f.content == null && !f.deleted && _gScope(f.path) && !_wsLikelyBinaryPath(f.path);
        });
        if (_gStubs.length > 0) {
            var _gEst = _wsEstimateHydration(_gStubs);
            if (_gEst.seconds > 60) {
                var _gByDir = {};
                _gStubs.forEach(function(f) {
                    var rel = pathPrefix && f.path.indexOf(pathPrefix) === 0 ? f.path.substring(pathPrefix.length).replace(/^\//, '') : f.path;
                    var seg = rel.indexOf('/') === -1 ? '(files at this level)' : rel.split('/')[0] + '/';
                    if (!_gByDir[seg]) _gByDir[seg] = { files: 0, bytes: 0 };
                    _gByDir[seg].files++;
                    _gByDir[seg].bytes += f.size || 0;
                });
                var _gBreakdown = Object.keys(_gByDir).sort(function(a, b) { return _gByDir[b].files - _gByDir[a].files; }).slice(0, 15).map(function(d) {
                    return { folder: d, files: _gByDir[d].files, kb: Math.round(_gByDir[d].bytes / 1024) };
                });
                return {
                    success: false,
                    slow_grep: true,
                    error: 'Grep would first hydrate ' + _gStubs.length + ' files (' + (Math.round(_gEst.bytes / 104857.6) / 10) + ' MB, ~' + _gEst.batches + ' requests, est. ' + Math.round(_gEst.seconds) + 's > 60s). Narrow the scope with the `path` parameter (folder breakdown' + (pathPrefix ? ' relative to "' + pathPrefix + '"' : '') + ' in scope_breakdown), or pass {"force": true} to hydrate anyway.',
                    stub_files_in_scope: _gStubs.length,
                    estimated_seconds: Math.round(_gEst.seconds),
                    estimated_requests: _gEst.batches,
                    scope_breakdown: _gBreakdown
                };
            }
        }
    }

    try {
        var _gHyd = await wsHydrate(repo, function(p) { return _gScope(p) && !_wsLikelyBinaryPath(p); });
        if (_gHyd && _gHyd.hydrated > 0) files = await getAllWorkspaceFiles(repo);
    } catch (e) { /* failed stubs are skipped in the scan loop below */ }

    var matches = [];
    // Default to 5 matches to keep results lean; the agent can pass a higher
    // `limit` (capped at 100) when it wants more.
    var MAX_MATCHES = 5;
    if (typeof limit === 'number' && isFinite(limit) && limit > 0) MAX_MATCHES = Math.min(Math.floor(limit), 100);
    var _gUnscanned = 0;
    // Scan one match PAST the cap so `truncated` is accurate when the repo
    // contains exactly MAX_MATCHES matches (no false 'Results capped' hint).
    for (var i = 0; i < files.length && matches.length <= MAX_MATCHES; i++) {
        var f = files[i];
        if (f.deleted || isIgnored(f.path)) continue;
        if (f.content == null) {
            // Likely-binary stub: intentionally excluded from hydration above —
            // not an incomplete search, so never counted as unscanned.
            if (_wsLikelyBinaryPath(f.path)) continue;
            // Stub whose hydration failed — it was NOT scanned. Count it so the
            // result can say the search was incomplete.
            if (!pathPrefix || f.path.indexOf(pathPrefix) === 0) _gUnscanned++;
            continue;
        }
        if (f.content.indexOf('::binary::') === 0) continue;
        if (pathPrefix && f.path.indexOf(pathPrefix) !== 0) continue;
        var lines = f.content.split('\n');
        for (var ln = 0; ln < lines.length && matches.length <= MAX_MATCHES; ln++) {
            regex.lastIndex = 0;
            if (regex.test(lines[ln])) {
                matches.push({ file: f.path, line: ln + 1, text: lines[ln].substring(0, 200) });
            }
        }
    }
    var _gTruncated = matches.length > MAX_MATCHES;
    if (_gTruncated) matches = matches.slice(0, MAX_MATCHES);
    var _gRes = { success: true, pattern: pattern, matches: matches, total: matches.length, truncated: _gTruncated };
    if (_gRes.truncated) _gRes.hint = 'Results capped at ' + MAX_MATCHES + ' matches. Pass a higher `limit` (max 100) or narrow the pattern/path to see more.';
    // Cross-chat ownership: tell the agent when matched files have uncommitted
    // changes owned by another chat (same warning read/status/diff surface).
    var _gByPath = {};
    files.forEach(function(f) { _gByPath[f.path] = f; });
    var _gWarned = {};
    var _gWarnings = [];
    matches.forEach(function(m) {
        if (_gWarned[m.file]) return;
        _gWarned[m.file] = 1;
        var _gOwn = _wsForeignOwnership(_gByPath[m.file], chatId);
        if (_gOwn) _gWarnings.push(_gOwn);
    });
    if (_gWarnings.length > 0) _gRes.cross_chat_warnings = _gWarnings;
    if (_gUnscanned > 0) {
        _gRes.unscanned_files = _gUnscanned;
        _gRes.warning = 'Incomplete search: ' + _gUnscanned + ' in-scope file(s) could not be hydrated from GitHub and were not scanned. Retry, or read them individually.';
    }
    return _gRes;
}

// Parse .gitignore and return a function that tests if a path is ignored
// Supports: negation (!pattern), anchored (/pattern), directories (pattern/),
// wildcards (* = single segment, ** = cross-directory)
function parseGitignore(content) {
    if (!content) return function() { return false; };
    var rules = [];
    content.split('\n').forEach(function(line) {
        line = line.replace(/#.*$/, '').trim();
        if (!line) return;
        var negate = false;
        if (line.charAt(0) === '!') { negate = true; line = line.substring(1); }
        var anchored = line.charAt(0) === '/';
        if (anchored) line = line.substring(1);
        // Trailing slash = directory pattern — strip it (matching logic treats it the same for files inside)
        if (line.length > 0 && line.charAt(line.length - 1) === '/') line = line.slice(0, -1);
        if (!line) return;
        var hasSlash = line.indexOf('/') !== -1;
        // Build regex: process ** before * to avoid double-conversion
        var escaped = '';
        for (var ci = 0; ci < line.length; ci++) {
            if (line[ci] === '*' && line[ci + 1] === '*') {
                if (line[ci + 2] === '/') {
                    // **/ = match any prefix (including none)
                    escaped += '(.+/)?';
                    ci += 2; // skip ** and /
                } else {
                    // /** or standalone ** = match everything
                    escaped += '.*';
                    ci += 1; // skip second *
                }
            } else if (line[ci] === '*') {
                escaped += '[^/]*'; // * matches within single path segment
            } else if ('.+^${}()|[]\\'.indexOf(line[ci]) !== -1) {
                escaped += '\\' + line[ci];
            } else {
                escaped += line[ci];
            }
        }
        rules.push({ regex: escaped, negate: negate, anchored: anchored || hasSlash });
    });
    return function(filePath) {
        var ignored = false;
        for (var i = 0; i < rules.length; i++) {
            var r = rules[i];
            var matched = false;
            if (r.anchored) {
                // Match from root of path only
                matched = new RegExp('^' + r.regex + '($|/)').test(filePath);
            } else {
                // Match basename or any path segment
                var basename = filePath.split('/').pop();
                matched = new RegExp('^' + r.regex + '$').test(basename) ||
                          new RegExp('(^|/)' + r.regex + '($|/)').test(filePath);
            }
            if (matched) ignored = !r.negate;
        }
        return ignored;
    };
}

// Strictly local ignore filter for summary/render paths. Never hydrates a stub
// and therefore cannot trigger GitHub traffic while enumerating workspaces.
async function wsGetIgnoreFilterLocal(wk) {
    try {
        var gitignoreFile = await getWorkspaceFile(wk, '.gitignore');
        if (gitignoreFile && !gitignoreFile.stub && gitignoreFile.content) return parseGitignore(gitignoreFile.content);
    } catch (e) {}
    return function() { return false; };
}

async function wsGetIgnoreFilter(wk) {
    try {
        var gitignoreFile = await getWorkspaceFile(wk, '.gitignore');
        // Lazy clone: clone eagerly hydrates .gitignore, but retry here in case
        // that fetch failed. (wsHydrate never calls back into this — no recursion.)
        if (gitignoreFile && gitignoreFile.stub && gitignoreFile.content == null && !gitignoreFile.deleted) {
            try {
                await wsHydrate(wk, ['.gitignore']);
                gitignoreFile = await getWorkspaceFile(wk, '.gitignore');
            } catch (e) { /* fall through — no filter */ }
        }
        if (gitignoreFile && gitignoreFile.content) return parseGitignore(gitignoreFile.content);
    } catch (e) {}
    return function() { return false; };
}

// includePrs: 'full' → every stored PR entry incl. files[] (heavy); anything
// else → the lean projection shared with `list` (#12).
async function wsStatus(wk, includeIgnored, chatId, includePrs) {
    var meta = await getWorkspaceMeta(wk);
    if (!meta) return { success: false, error: 'Repo not cloned. Use workspace clone first.' };

    // READ-ONLY sync: detects behind / conflict / pending-rebase files but
    // writes nothing (no auto-pull, no rebase, no clean-marking, no merged-fork
    // auto-delete). `status` is a safe action (run_tests snapshots with it);
    // the ↻ / auto-sync UI path, pull and push perform the actual sync.
    var syncResult = null;
    try { syncResult = await wsSyncWithRemote(wk, { readOnly: true }); } catch(e) {}

    // wsSyncWithRemote auto-deleted this workspace (branch merged into a locally
    // cloned base) — report that instead of normal status.
    if (syncResult && syncResult.deleted) {
        var _delRes = {
            success: true,
            workspace: wk,
            auto_deleted: true,
            branch: syncResult.branch,
            base_branch: syncResult.base_branch,
            pr_number: syncResult.pr_number,
            pr_url: syncResult.pr_url,
            moved_dirty: syncResult.moved_dirty || [],
            pin_flipped: !!syncResult.pin_flipped,
            base_synced: !!syncResult.base_synced,
            message: 'Workspace auto-deleted — branch "' + syncResult.branch + '" was merged (PR #' + syncResult.pr_number + ') into "' + syncResult.base_branch + '", which is cloned locally. The merged work remains available in the "' + syncResult.base_branch + '" workspace.'
        };
        if (syncResult.moved_dirty && syncResult.moved_dirty.length) _delRes.message += ' ' + syncResult.moved_dirty.length + ' dirty file(s) were moved to the base workspace.';
        if (syncResult.pin_flipped) _delRes.message += ' The pin now points at the base workspace.';
        if (syncResult.sync_warning) _delRes.sync_warning = syncResult.sync_warning;
        return _delRes;
    }

    // Re-read meta + files after sync (may have been updated)
    meta = await getWorkspaceMeta(wk);
    if (!meta) return { success: false, error: 'Workspace "' + wk + '" no longer exists.' };

    var files = await getAllWorkspaceFiles(wk);
    var isIgnored = includeIgnored ? function() { return false; } : await wsGetIgnoreFilter(wk);
    var foreignCount = 0;
    var foreignRunningCount = 0;
    var foreignRecentCount = 0;
    var dirty = files.filter(function(f) { return f.dirty && !isIgnored(f.path); }).map(function(f) {
        var entry = { path: f.path, isNew: !f.sha && !f.deleted, isDeleted: !!f.deleted, size: f.deleted ? 0 : (f.content != null ? f.content.length : (f.size || 0)), pushed_pr: f.pushed_pr || null };
        if (f.pushed_pr && f.changed_since_push) entry.changed_since_push = true;
        if (f.pushed_pr && f.pushed_pr_merged) entry.pushed_pr_merged = true;
        if (f.last_modified_by_chat_id) {
            entry.last_modified_by_chat_id = f.last_modified_by_chat_id;
            entry.last_modified_by_chat_title = f.last_modified_by_chat_title || null;
            entry.last_modified_at = f.last_modified_at || null;
            entry.last_modified_ago = _wsFormatAgo(f.last_modified_at);
            // Human-readable per-file work-in-progress message so another agent
            // reading `status` immediately understands WHO is editing this file
            // (the owning chat/agent id) and that it is uncommitted WIP — instead
            // of having to infer it from the foreign_chat/other_chat_running flags.
            var _wAgo = entry.last_modified_ago ? (' (' + entry.last_modified_ago + ')') : '';
            // Reuse _wsForeignOwnership so the per-file WIP message honours the
            // same three-state semantics as the mutators (running / recently
            // modified / dormant) and the same lineage-aware owner detection.
            // Returns null for files owned by THIS chat's lineage.
            var _fOwn = _wsForeignOwnership(f, chatId);
            if (_fOwn) {
                entry.foreign_chat = true;
                entry.other_chat_running = _fOwn.other_chat_running;
                entry.recently_modified = _fOwn.recently_modified;
                entry.message = _fOwn.message;
                if (_fOwn.other_chat_running) foreignRunningCount++;
                else if (_fOwn.recently_modified) foreignRecentCount++;
                foreignCount++;
            } else {
                entry.message = 'Work in progress by this agent (chat/agent ' + f.last_modified_by_chat_id + ')' + _wAgo + ' \u2014 uncommitted local changes, not yet pushed.';
            }
        } else {
            entry.message = 'Work in progress \u2014 uncommitted local changes (the editing agent was not recorded for this file).';
        }
        return entry;
    });
    var activeFiles = files.filter(function(f) { return !f.deleted; });
    var result = { success: true, workspace: wk, repo: meta.github_repo || parseWsKey(wk).repo, branch: meta.branch, dirty_files: dirty, total_files: activeFiles.length, prs: meta.prs || [] };
    if (includePrs !== 'full') {
        // Lean prs by default — the full entries (files[] with old/new shas per
        // PR) blew `status` past the 16 KB cache cap on busy repos. dirty_files
        // still carry pushed_pr per file, which is what agents rely on.
        var _sLean = _wsLeanPrs(meta.prs);
        result.prs = _sLean.prs;
        if (_sLean.merged_omitted) result.merged_prs_omitted = _sLean.merged_omitted;
    }
    var _stubCount = files.filter(function(f) { return f.stub && f.content == null && !f.deleted; }).length;
    if (_stubCount > 0) result.stub_files = _stubCount;
    if (foreignCount > 0) {
        result.foreign_dirty_count = foreignCount;
        result.foreign_running_count = foreignRunningCount;
        if (foreignRecentCount > 0) result.foreign_recent_count = foreignRecentCount;
        var foreignBlockedCount = foreignRunningCount + foreignRecentCount;
        if (foreignBlockedCount > 0) {
            var foreignDormantCount = foreignCount - foreignBlockedCount;
            result.foreign_warning = foreignBlockedCount + ' of ' + foreignCount + ' foreign dirty file(s) belong to a chat that is still running or was recently active \u2014 mutating those is blocked unless you pass {"force": true}.' + (foreignDormantCount > 0 ? ' The remaining ' + foreignDormantCount + ' belong to dormant chats and will be silently taken over on next mutation.' : '');
        } else {
            result.foreign_warning = foreignCount + ' dirty file(s) were last modified by other (now dormant) chats. Mutating any will silently take over ownership.';
        }
    }
    // Include sync info if available
    if (syncResult) {
        if (syncResult.synced > 0) result.synced = syncResult.synced;
        if (syncResult.behindFiles && syncResult.behindFiles.length > 0) result.behind_files = syncResult.behindFiles;
        if (syncResult.conflictFiles && syncResult.conflictFiles.length > 0) result.conflict_files = syncResult.conflictFiles;
        if (syncResult.merge_warning) result.merge_warning = syncResult.merge_warning;
        if (syncResult.pending_rebase && syncResult.pending_rebase.length > 0) result.pending_rebase = syncResult.pending_rebase;
        // #1079: readOnly sync detected GitHub-merged PRs — annotate only.
        var _sm = syncResult.merged_prs;
        if (_sm && typeof _sm === 'object') {
            result.prs = (result.prs || []).map(function(p) {
                var n = p && _wsPrRefNumber(p);
                if (!n || !_sm.hasOwnProperty(n) || p.state === 'merged') return p;
                return Object.assign({}, p, { state: 'merged', merged_at: p.merged_at || _sm[n] });
            });
            result.dirty_files.forEach(function(e) {
                var n = e.pushed_pr && _wsPrRefNumber(e.pushed_pr);
                if (n && _sm.hasOwnProperty(n)) e.pushed_pr_merged = true;
            });
        }
    }
    // Pin state: expose this workspace's pin, and a short notice when a
    // SIBLING workspace of the same repo holds the pin (it — not this one —
    // wins default resolution and extension_build).
    if (meta.pinned) {
        result.pinned = true;
    } else {
        try {
            var _pinMetas = await getAllWorkspaceMetas();
            var _pinRepo = meta.github_repo || parseWsKey(wk).repo;
            for (var _pi = 0; _pi < _pinMetas.length; _pi++) {
                var _pm = _pinMetas[_pi];
                if (_pm && _pm.pinned && _pm.repo !== wk && (_pm.github_repo || parseWsKey(_pm.repo).repo) === _pinRepo) {
                    result.pin_notice = 'Note: "' + _pm.repo + '" is pinned for this repo — default workspace resolution and extension_build use it, not this workspace.';
                    break;
                }
            }
        } catch (e) {}
    }
    return result;
}

// Line-based unified diff: trims the common prefix/suffix, runs an LCS only on
// the changed middle, then emits hunks with `ctx` lines of context (@@ headers).
// Replaces the previous positional (same-index) comparison, which re-aligned the
// whole file on any insert/delete and produced massive noise anchored on repeated
// boilerplate lines (}/return;/blank). Display-only — never mutates file content.
function wsLineDiff(oldText, newText, ctx) {
    if (ctx == null) ctx = 3;
    var oldLines = String(oldText == null ? '' : oldText).split('\n');
    var newLines = String(newText == null ? '' : newText).split('\n');
    var m = oldLines.length, n = newLines.length;

    // Trim common prefix / suffix so the O(a*b) LCS only runs on the changed middle.
    var pre = 0;
    while (pre < m && pre < n && oldLines[pre] === newLines[pre]) pre++;
    var suf = 0;
    while (suf < (m - pre) && suf < (n - pre) && oldLines[m - 1 - suf] === newLines[n - 1 - suf]) suf++;

    var oldMid = oldLines.slice(pre, m - suf);
    var newMid = newLines.slice(pre, n - suf);
    var a = oldMid.length, b = newMid.length;

    // ops over the WHOLE file: { type:'same'|'add'|'remove', text, oldIdx, newIdx }
    var ops = [];
    var i, j, p;
    for (i = 0; i < pre; i++) ops.push({ type: 'same', text: oldLines[i], oldIdx: i, newIdx: i });

    if (a > 0 || b > 0) {
        var MAX_LCS_CELLS = 4000000;
        if (a * b <= MAX_LCS_CELLS) {
            var dp = [];
            for (i = 0; i <= a; i++) {
                dp[i] = [];
                for (j = 0; j <= b; j++) {
                    if (i === 0 || j === 0) dp[i][j] = 0;
                    else if (oldMid[i - 1] === newMid[j - 1]) dp[i][j] = dp[i - 1][j - 1] + 1;
                    else dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
                }
            }
            var mid = [];
            i = a; j = b;
            while (i > 0 || j > 0) {
                if (i > 0 && j > 0 && oldMid[i - 1] === newMid[j - 1]) {
                    mid.unshift({ type: 'same', text: oldMid[i - 1], oldIdx: pre + i - 1, newIdx: pre + j - 1 });
                    i--; j--;
                } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
                    mid.unshift({ type: 'add', text: newMid[j - 1], oldIdx: -1, newIdx: pre + j - 1 });
                    j--;
                } else {
                    mid.unshift({ type: 'remove', text: oldMid[i - 1], oldIdx: pre + i - 1, newIdx: -1 });
                    i--;
                }
            }
            ops = ops.concat(mid);
        } else {
            // Middle too large for an O(a*b) table — bounded positional fallback.
            var mx = Math.max(a, b);
            for (i = 0; i < mx; i++) {
                if (i >= a) ops.push({ type: 'add', text: newMid[i], oldIdx: -1, newIdx: pre + i });
                else if (i >= b) ops.push({ type: 'remove', text: oldMid[i], oldIdx: pre + i, newIdx: -1 });
                else if (oldMid[i] === newMid[i]) ops.push({ type: 'same', text: oldMid[i], oldIdx: pre + i, newIdx: pre + i });
                else {
                    ops.push({ type: 'remove', text: oldMid[i], oldIdx: pre + i, newIdx: -1 });
                    ops.push({ type: 'add', text: newMid[i], oldIdx: -1, newIdx: pre + i });
                }
            }
        }
    }

    for (p = 0; p < suf; p++) {
        var oi = m - suf + p, ni = n - suf + p;
        ops.push({ type: 'same', text: oldLines[oi], oldIdx: oi, newIdx: ni });
    }

    // Any real changes?
    var changed = false;
    for (p = 0; p < ops.length; p++) { if (ops[p].type !== 'same') { changed = true; break; } }
    if (!changed) return '';

    // Keep only ops within `ctx` lines of a change so long unchanged runs collapse.
    var keep = [];
    for (p = 0; p < ops.length; p++) keep[p] = false;
    for (p = 0; p < ops.length; p++) {
        if (ops[p].type !== 'same') {
            var lo = p - ctx; if (lo < 0) lo = 0;
            var hi = p + ctx; if (hi > ops.length - 1) hi = ops.length - 1;
            for (var q = lo; q <= hi; q++) keep[q] = true;
        }
    }

    // Emit hunks with @@ headers.
    var out = [];
    p = 0;
    while (p < ops.length) {
        if (!keep[p]) { p++; continue; }
        var start = p;
        while (p < ops.length && keep[p]) p++;
        var end = p; // exclusive
        var oldStart = -1, newStart = -1, oldCount = 0, newCount = 0;
        var k, o;
        for (k = start; k < end; k++) {
            o = ops[k];
            if (o.type === 'same') {
                if (oldStart < 0) oldStart = o.oldIdx;
                if (newStart < 0) newStart = o.newIdx;
                oldCount++; newCount++;
            } else if (o.type === 'remove') {
                if (oldStart < 0) oldStart = o.oldIdx;
                oldCount++;
            } else {
                if (newStart < 0) newStart = o.newIdx;
                newCount++;
            }
        }
        if (oldStart < 0) oldStart = 0;
        if (newStart < 0) newStart = 0;
        out.push('@@ -' + (oldStart + 1) + ',' + oldCount + ' +' + (newStart + 1) + ',' + newCount + ' @@');
        for (k = start; k < end; k++) {
            o = ops[k];
            out.push((o.type === 'same' ? ' ' : (o.type === 'remove' ? '-' : '+')) + o.text);
        }
    }
    return out.join('\n');
}

async function wsDiff(repo, filePath, includeIgnored, chatId) {
    var meta = await getWorkspaceMeta(repo);
    if (!meta) return { success: false, error: 'Repo not cloned. Use workspace clone first.' };

    // Read-only sync (like wsStatus): diff is a run_tests safe action, so it
    // never writes rows/meta — pending rebases are reported, not applied.
    var _syncErr = null;
    var _diffSync = null;
    try { _diffSync = await wsSyncWithRemote(repo, { readOnly: true }); } catch(e) { _syncErr = e; }
    if (_diffSync && _diffSync.deleted) {
        return { success: true, deleted: true, message: 'Workspace auto-deleted — branch "' + _diffSync.branch + '" was merged into the locally-cloned base "' + _diffSync.base_branch + '".' };
    }

    var files = await getAllWorkspaceFiles(repo);
    var isIgnored = includeIgnored ? function() { return false; } : await wsGetIgnoreFilter(repo);
    var diffs = [];

    files.forEach(function(f) {
        if (!f.dirty) return;
        if (filePath && f.path !== filePath) return;
        if (isIgnored(f.path)) return;
        var entry;
        if (f.deleted) {
            entry = { path: f.path, status: 'deleted' };
        } else if (f.original_content === null) {
            // New file
            entry = { path: f.path, status: 'new', lines: (f.content || '').split('\n').length };
        } else {
            // Modified file — proper LCS-based unified diff (3 lines of context).
            entry = { path: f.path, status: 'modified', diff: wsLineDiff(f.original_content, f.content, 3) };
        }
        // Cross-chat ownership: tell the agent when a diffed file's uncommitted
        // changes belong to another chat (it may be reviewing someone else's WIP).
        var _dOwn = _wsForeignOwnership(f, chatId);
        if (_dOwn) {
            entry.foreign_chat = true;
            entry.other_chat_running = _dOwn.other_chat_running;
            entry.cross_chat_warning = _dOwn.message;
        }
        diffs.push(entry);
    });

    var result = { success: true, diffs: diffs, total: diffs.length };
    var _dForeign = diffs.filter(function(d) { return d.foreign_chat; });
    if (_dForeign.length > 0) {
        var _dRunning = _dForeign.filter(function(d) { return d.other_chat_running; }).length;
        result.foreign_warning = _dRunning > 0
            ? '\u26a0 ' + _dRunning + ' of ' + _dForeign.length + ' diffed file(s) have uncommitted changes from another chat that is still running \u2014 do not mutate them (blocked unless {"force": true}).'
            : _dForeign.length + ' diffed file(s) have uncommitted changes from other (now dormant) chats \u2014 mutating them silently takes over ownership.';
    }
    if (_syncErr) result.sync_warning = 'Remote sync failed — diffs may be against stale base';
    if (_diffSync && _diffSync.pending_rebase && _diffSync.pending_rebase.length) result.pending_rebase = _diffSync.pending_rebase;
    if (_diffSync && _diffSync.conflictFiles && _diffSync.conflictFiles.length) result.conflict_files = _diffSync.conflictFiles;
    return result;
}

// Compute git blob SHA locally: SHA-1("blob <byte_len>\0<content_bytes>")
async function computeGitBlobSha(content) {
    var encoder = new TextEncoder();
    var isBinary = content.indexOf('::binary::') === 0;
    var contentBytes;
    if (isBinary) {
        var b64 = content.substring('::binary::'.length);
        var binStr = atob(b64);
        contentBytes = new Uint8Array(binStr.length);
        for (var i = 0; i < binStr.length; i++) contentBytes[i] = binStr.charCodeAt(i);
    } else {
        contentBytes = encoder.encode(content);
    }
    var header = encoder.encode('blob ' + contentBytes.length + '\0');
    var combined = new Uint8Array(header.length + contentBytes.length);
    combined.set(header);
    combined.set(contentBytes, header.length);
    var hashBuffer = await crypto.subtle.digest('SHA-1', combined);
    var hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(function(b) { return b.toString(16).padStart(2, '0'); }).join('');
}

// Sync local workspace with remote — compare dirty files against remote tree.
// Returns { synced: number, behind: boolean, remoteHead: string, dirty_remaining: number }
// Auto-delete this workspace when its OWN branch is the head of a MERGED pull
// request whose base (target) branch is ALSO cloned locally. In that case the
// merged work is fully recoverable from the base-branch workspace, so the
// head-branch clone is redundant and we drop it automatically.
//
// Guards (all must hold):
//   - the branch has NO still-open PR                          → work isn't ongoing
//   - a merged PR exists with head == this branch
//   - that PR's base/target branch is cloned locally           → content recoverable
// Dirty (non-ignored) edits no longer block deletion outright: they are MOVED
// to the base workspace first (wsMove, no force). If that move is blocked by
// conflicts the workspace is KEPT and { kept:true, warning } is returned.
// After the move, the base workspace is synced (sync + pull) so it actually
// contains the merged changes, and the pin follows the merge: if the deleted
// workspace was pinned (or no pin exists for the repo) the base is pinned —
// a pin pointing elsewhere is never stolen, and the flip is skipped when the
// base sync failed (never pin a stale base — Reload would build pre-merge code).
// Returns { deleted:true, moved_dirty, pin_flipped, synced, ... } when it
// removes the workspace, { kept:true, warning } when the move blocked, else null.
//
// Re-entrancy guard: step 2 syncs the BASE workspace, whose own sync runs
// THIS check for the base — a pathological pair of branches each merged into
// the other (both cloned) would otherwise recurse forever.
var _wsAutoDelInProgress = {};
async function wsMaybeAutoDeleteMerged(wk, meta) {
    if (_wsAutoDelInProgress[wk]) return null;
    _wsAutoDelInProgress[wk] = true;
    try {
        if (!meta || !meta.branch) return null;

        // Dirty edits don't short-circuit anymore (they get moved to the base
        // below), but collect them up front for the move + result payload.
        var files = await getAllWorkspaceFiles(wk);
        var isIgnored = await wsGetIgnoreFilter(wk);
        var dirty = files.filter(function(f) { return f.dirty && !isIgnored(f.path); });

        var githubRepo = meta.github_repo || parseWsKey(wk).repo;
        var branch = meta.branch;
        var ownerName = githubRepo.split('/')[0];

        // Cheap local guard: the base must be cloned locally, so unless at least
        // one OTHER workspace of the same repo exists there's nothing to fall back
        // to — skip the remote PR lookup entirely. Keeps the common single-clone
        // case at zero extra GitHub calls.
        var _allMetas = await getAllWorkspaceMetas();
        var _sameRepoOthers = (_allMetas || []).filter(function(m) {
            return m && m.repo !== wk && (m.github_repo || parseWsKey(m.repo).repo) === githubRepo;
        });
        if (_sameRepoOthers.length === 0) return null;

        // Find PRs whose HEAD is this workspace's branch.
        var listRes = await githubApi('GET', '/repos/' + githubRepo + '/pulls?state=all&head=' + encodeURIComponent(ownerName + ':' + branch));
        if (!listRes || !listRes.ok || !Array.isArray(listRes.body) || !listRes.body.length) return null;

        var mergedPr = null, hasOpen = false;
        for (var i = 0; i < listRes.body.length; i++) {
            var pr = listRes.body[i];
            if (!pr) continue;
            if (pr.state === 'open') { hasOpen = true; break; } // ongoing work — keep it
            if (pr.merged_at) {
                if (!mergedPr || new Date(pr.merged_at) > new Date(mergedPr.merged_at)) mergedPr = pr;
            }
        }
        if (hasOpen || !mergedPr) return null;

        var baseBranch = mergedPr.base && mergedPr.base.ref;
        if (!baseBranch || baseBranch === branch) return null;

        // The PR's target (base) branch must itself be cloned locally.
        var baseWk = null;
        for (var bi = 0; bi < _sameRepoOthers.length; bi++) {
            var bm = _sameRepoOthers[bi];
            if (bm && (bm.branch || parseWsKey(bm.repo).branch) === baseBranch) { baseWk = bm.repo; break; }
        }
        if (!baseWk) return null;

        // Never auto-delete the repo's default branch (your trunk) — guards the
        // unusual reverse PR (e.g. main → release merged with `release` cloned),
        // which would otherwise match the rule and drop your main workspace.
        var repoRes = await githubApi('GET', '/repos/' + githubRepo);
        if (repoRes && repoRes.ok && repoRes.body && repoRes.body.default_branch === branch) return null;

        // 1. Move any dirty edits onto the base workspace FIRST (no force).
        //    A blocked move keeps the workspace — deletion would lose work.
        var movedDirty = [];
        if (dirty.length > 0) {
            var moveRes = null;
            // Pass the ignore-filtered paths explicitly — a bare null would make
            // wsMove select ALL dirty rows including gitignored artefacts (e.g.
            // dist/ build output), which could spuriously block the whole move.
            try { moveRes = await wsMove(wk, baseWk, dirty.map(function(f) { return f.path; }), false, null, null, true); } catch (e) { moveRes = { success: false, error: e && e.message }; }
            if (!moveRes || !moveRes.success) {
                return {
                    deleted: false,
                    kept: true,
                    workspace: wk,
                    branch: branch,
                    base_branch: baseBranch,
                    pr_number: mergedPr.number,
                    conflicts: (moveRes && moveRes.conflicts) || [],
                    warning: 'Branch "' + branch + '" was merged (PR #' + mergedPr.number + ') but the workspace was kept: its dirty file(s) could not be moved to "' + baseWk + '"' + (moveRes && moveRes.conflicts && moveRes.conflicts.length ? ' (conflicting paths: ' + moveRes.conflicts.join(', ') + ')' : (moveRes && moveRes.error ? ' (' + moveRes.error + ')' : '')) + '. Resolve the conflicts, then re-sync.'
                };
            }
            movedDirty = moveRes.moved || [];
        }

        // 2. Sync the base workspace so it contains the merged changes BEFORE
        //    any pin flip (a pull fetches behind content when sync reports it).
        var baseSynced = false;
        try {
            var baseSync = await wsSyncWithRemote(baseWk);
            if (baseSync && !baseSync.branchGone && !baseSync.deleted) {
                if (baseSync.behind) {
                    var pullRes = await wsPull(baseWk);
                    baseSynced = !!(pullRes && pullRes.success && !(pullRes.conflicts && pullRes.conflicts.length) && !(pullRes.failed && pullRes.failed.length));
                } else {
                    baseSynced = true;
                }
            }
        } catch (e) {}

        // H9: rows dirtied AFTER the `dirty` snapshot above (during the move /
        // base sync awaits) were never moved — deleting now would lose them.
        // Re-scan (here and again right before the delete) and KEEP the
        // workspace with a warning when any exist.
        async function _wsLateDirty() {
            var _now = await getAllWorkspaceFiles(wk);
            return (_now || []).filter(function(f) { return f && f.dirty && !isIgnored(f.path); }).map(function(f) { return f.path; });
        }
        function _wsLateDirtyKept(paths) {
            return { deleted: false, kept: true, workspace: wk, branch: branch, base_branch: baseBranch, pr_number: mergedPr.number, late_dirty: paths, conflicts: [],
                warning: 'Branch "' + branch + '" was merged (PR #' + mergedPr.number + ') but the workspace was kept: ' + paths.length + ' file(s) were modified during the merge cleanup and were not moved to "' + baseWk + '": ' + paths.join(', ') + '. Move or push them, then re-sync.' };
        }
        var _late1 = await _wsLateDirty();
        if (_late1.length > 0) return _wsLateDirtyKept(_late1);

        // 3. Pin follows the merge — only when this workspace held the pin or
        //    no pin exists for the repo, and only onto a successfully-synced base.
        var wasPinned = !!meta.pinned;
        var anyPin = wasPinned || _sameRepoOthers.some(function(m) { return !!(m && m.pinned); });
        var pinFlipped = false;
        if ((wasPinned || !anyPin) && baseSynced) {
            pinFlipped = await _wsHandoffPin(baseWk);
        }

        // 3.5 Preserve this fork's PR records (incl. their per-file diff
        //     snapshots — see _prFiles in wsPush) on the BASE workspace's meta
        //     before the fork meta is deleted, stamped state:'merged' +
        //     merged_at. The sidebar reads these to badge merged edits and
        //     show the original pre-merge diff after the fork is gone.
        //     Best-effort — merge cleanup must never fail on bookkeeping.
        try {
            var _forkPrs = (meta.prs || []).filter(function(p) {
                return p && (p.number === mergedPr.number || p.url === mergedPr.html_url || p.branch === branch);
            });
            if (_forkPrs.length) {
                await _wsMergePrRecords(baseWk, _forkPrs, function(p) {
                    // Flip the originating chat's progress card to 'pr_merged'
                    // (context-safe — works in both SW and page bundles, see
                    // wsNotifyPrMerged).
                    if (p.chatId) {
                        try { wsNotifyPrMerged(p.chatId, p); } catch (e) {}
                    }
                    return Object.assign({}, p, { state: 'merged', merged_at: mergedPr.merged_at || new Date().toISOString() });
                });
            }
        } catch (e) {}

        // 4. Safe to remove the redundant head-branch workspace — unless a
        //    row was dirtied since the H9 re-scan above. H9: the final dirty
        //    check and the file + meta deletes run in ONE IDB transaction
        //    (deleteWorkspaceIfClean, core/130), so an edit can no longer land
        //    between the re-scan and the delete and be swept with it.
        if (typeof deleteWorkspaceIfClean === 'function') {
            var _delClean;
            try { _delClean = await deleteWorkspaceIfClean(wk, isIgnored); }
            catch (eDel) {
                return { deleted: false, kept: true, workspace: wk, branch: branch, base_branch: baseBranch, pr_number: mergedPr.number, conflicts: [],
                    warning: 'Branch "' + branch + '" was merged (PR #' + mergedPr.number + ') but the workspace could not be removed (' + ((eDel && eDel.message) || String(eDel)) + '); nothing was deleted. Re-sync to retry.' };
            }
            if (!_delClean || _delClean.kept) return _wsLateDirtyKept((_delClean && _delClean.dirty) || []);
        } else {
            // Legacy bundles/tests without the atomic primitive.
            var _late2 = await _wsLateDirty();
            if (_late2.length > 0) return _wsLateDirtyKept(_late2);
            await deleteWorkspaceFiles(wk);
            await deleteWorkspaceMeta(wk);
        }
        try { gcWorkspaceBlobs(); } catch (e) {}
        try { AgentEvents.emit('workspaceMutated', { action: 'auto_delete_merged', repo: wk, branch: branch, base: baseBranch, base_workspace: baseWk, pr: mergedPr.number, moved_dirty: movedDirty, pin_flipped: pinFlipped, synced: baseSynced }); } catch (e) {}
        var delResult = { deleted: true, workspace: wk, branch: branch, base_branch: baseBranch, base_workspace: baseWk, pr_number: mergedPr.number, pr_url: mergedPr.html_url, moved_dirty: movedDirty, pin_flipped: pinFlipped, synced: baseSynced };
        if (!baseSynced) delResult.sync_warning = 'The base workspace "' + baseWk + '" could not be fully synced with the remote — pull it before building (the pin was not flipped onto it).';
        return delResult;
    } catch (e) {
        return null;
    } finally {
        delete _wsAutoDelInProgress[wk];
    }
}

// Merge PR records into `targetWk`'s meta.prs (dedupe by url/number; on a
// duplicate keep the richer record — never lose an existing files snapshot).
// `mapFn(p)` returns the record to store (default: a shallow copy). Resolves
// the number of records written, 0 when the target meta is missing. Shared by
// merge-lifecycle auto-delete (step 3.5) and the delete_workspace action.
async function _wsMergePrRecords(targetWk, prs, mapFn) {
    if (!targetWk || !prs || !prs.length) return 0;
    var tm = await getWorkspaceMeta(targetWk);
    if (!tm) return 0;
    if (!tm.prs) tm.prs = [];
    prs.forEach(function(p) {
        if (!p) return;
        var copy = mapFn ? mapFn(p) : Object.assign({}, p);
        var dupIdx = -1;
        for (var d = 0; d < tm.prs.length; d++) {
            var bp = tm.prs[d];
            if (bp && ((bp.url && bp.url === p.url) || (bp.number && bp.number === p.number))) { dupIdx = d; break; }
        }
        if (dupIdx >= 0) {
            if (!copy.files && tm.prs[dupIdx].files) copy.files = tm.prs[dupIdx].files;
            tm.prs[dupIdx] = copy;
        } else {
            tm.prs.push(copy);
        }
    });
    await setWorkspaceMeta(tm);
    return prs.length;
}

// Move the pin onto `targetWk` (setWorkspacePin clears every sibling pin of
// the same owner/repo). Best-effort: resolves true when the pin landed.
// Shared by merge-lifecycle auto-delete and the delete_workspace action.
async function _wsHandoffPin(targetWk) {
    if (!targetWk) return false;
    try {
        var pinRes = await setWorkspacePin(targetWk, false);
        return !!(pinRes && pinRes.success);
    } catch (e) {
        return false;
    }
}

// Upper bound for the default-branch GitHub lookup in _wsPinHandoffTarget.
var _WS_PIN_LOOKUP_TIMEOUT_MS = 5000;

// await_handle / await_any / await_all never wait forever by default: 0,
// omitted, negative or non-numeric timeout_ms all mean this cap (the handle is
// left in flight and reported {status:'pending'}). An explicit positive value
// (even a very large one) is honoured as-is.
var AWAIT_HANDLE_DEFAULT_TIMEOUT_MS = 120000;
function awaitTimeoutMs(raw) {
    var n = Number(raw);
    return (raw != null && isFinite(n) && n > 0) ? n : AWAIT_HANDLE_DEFAULT_TIMEOUT_MS;
}

// Pick the workspace that inherits the pin / PR records when `wk` is deleted:
// its forked_from parent if cloned, else a locally cloned same-repo ::main or
// ::master (no network), else the same-repo workspace on the repo's default
// branch (GitHub lookup, capped at _WS_PIN_LOOKUP_TIMEOUT_MS), else any other
// same-repo workspace. null = none.
async function _wsPinHandoffTarget(wk, meta) {
    var githubRepo = meta.github_repo || parseWsKey(wk).repo;
    var allMetas = (await getAllWorkspaceMetas()) || [];
    var others = allMetas.filter(function(m) {
        return m && m.repo !== wk && (m.github_repo || parseWsKey(m.repo).repo) === githubRepo;
    });
    if (!others.length) return null;
    if (meta.forked_from) {
        for (var i = 0; i < others.length; i++) if (others[i].repo === meta.forked_from) return others[i].repo;
    }
    function byBranch(b) {
        for (var j = 0; j < others.length; j++) {
            if ((others[j].branch || parseWsKey(others[j].repo).branch) === b) return others[j].repo;
        }
        return null;
    }
    var local = byBranch('main') || byBranch('master');
    if (local) return local;
    var defBranch = null;
    if (typeof githubApi === 'function') {
        var timer = null;
        try {
            var repoRes = await Promise.race([
                githubApi('GET', '/repos/' + githubRepo),
                new Promise(function(resolve) { timer = setTimeout(function() { resolve(null); }, _WS_PIN_LOOKUP_TIMEOUT_MS); })
            ]);
            if (repoRes && repoRes.ok && repoRes.body) defBranch = repoRes.body.default_branch || null;
        } catch (e) {
        } finally {
            if (timer !== null) { try { clearTimeout(timer); } catch (e) {} }
        }
    }
    return (defBranch && byBranch(defBranch)) || others[0].repo;
}

// workspace action `delete_workspace`: remove a LOCAL workspace (file rows,
// meta, then blob GC). Never touches the GitHub branch or PRs.
//  - dirty (non-ignored) rows owned by another RUNNING chat (hard conflict)
//    always refuse, even with force;
//  - other dirty rows refuse unless force (force discards them);
//  - a pinned workspace hands its pin to _wsPinHandoffTarget (forked_from,
//    else local main/master, else default branch, else any same-repo ws);
//  - meta.prs records are carried over to that target (prs_dropped if none);
//  - mutually exclusive with merge-lifecycle auto-delete of the same wk
//    (shared _wsAutoDelInProgress guard).
async function wsDeleteWorkspace(wk, chatId, force) {
    if (_wsAutoDelInProgress[wk]) {
        return { success: false, auto_delete_in_progress: true,
            error: 'Refusing to delete workspace ' + wk + ': auto-delete in progress (merge lifecycle). Retry once it finishes.' };
    }
    _wsAutoDelInProgress[wk] = true;
    try {
        return await _wsDeleteWorkspaceGuarded(wk, chatId, force);
    } finally {
        delete _wsAutoDelInProgress[wk];
    }
}

// Dirty / hard-conflict scan of a workspace's file rows (synchronous).
function _wsDeleteScan(files, isIgnored, chatId) {
    var dirty = files.filter(function(f) { return f && f.dirty && !isIgnored(f.path); });
    var hard = [];
    dirty.forEach(function(f) {
        var c = _wsCheckCrossChatConflict(f, chatId);
        if (c && c.hard) hard.push({ path: f.path, chat: c.last_modified_by_chat_id || null });
    });
    return { dirtyPaths: dirty.map(function(f) { return f.path; }), hardConflicts: hard };
}

function _wsDeleteConflictError(wk, hardConflicts) {
    return { success: false, cross_chat_conflict: true, conflicts: hardConflicts,
        error: 'Refusing to delete workspace ' + wk + ': ' + hardConflicts.length + ' uncommitted file(s) belong to another chat that is still running (force does not override this): ' + hardConflicts.map(function(h) { return h.path; }).join(', ') };
}

async function _wsDeleteWorkspaceGuarded(wk, chatId, force) {
    var meta = await getWorkspaceMeta(wk);
    if (!meta) return { success: false, error: 'Workspace not found: ' + wk };
    var isIgnored = await wsGetIgnoreFilter(wk);
    var files = (await getAllWorkspaceFiles(wk)) || [];

    // 1. Early scan: refuse fast, before any (possibly networked) lookup.
    var scan = _wsDeleteScan(files, isIgnored, chatId);
    if (scan.hardConflicts.length) return _wsDeleteConflictError(wk, scan.hardConflicts);
    if (scan.dirtyPaths.length && !force) {
        return { success: false, dirty: scan.dirtyPaths,
            error: 'Refusing to delete workspace ' + wk + ': ' + scan.dirtyPaths.length + ' file(s) have uncommitted changes: ' + scan.dirtyPaths.join(', ') + '. Push or move them first, or pass force:true to discard them.' };
    }

    // 2. Resolve the pin / PR-record target now — it may await GitHub, so it
    //    must come BEFORE the final scan, never between it and the delete.
    var wasPinned = !!meta.pinned;
    var prs = (meta.prs || []).filter(Boolean);
    var target = (wasPinned || prs.length) ? await _wsPinHandoffTarget(wk, meta) : null;

    // 2.5 Carry PR records to the target BEFORE the delete (same order as
    //     auto-delete step 3.5). Records are copied, not moved, so a refused
    //     delete below loses nothing. Kept before the final re-scan so no
    //     await separates that scan from the delete.
    var carried = 0;
    if (prs.length && target) { try { carried = await _wsMergePrRecords(target, prs); } catch (e) { carried = 0; } }

    // 3. Final re-scan on fresh rows (catches writes that landed during the
    //    lookup). No await between this check and the delete call below.
    files = (await getAllWorkspaceFiles(wk)) || [];
    scan = _wsDeleteScan(files, isIgnored, chatId);
    if (scan.hardConflicts.length) return _wsDeleteConflictError(wk, scan.hardConflicts);
    if (scan.dirtyPaths.length && !force) {
        return { success: false, dirty: scan.dirtyPaths,
            error: 'Workspace ' + wk + ' was not deleted: ' + scan.dirtyPaths.length + ' file(s) became dirty during the delete: ' + scan.dirtyPaths.join(', ') + '. Pass force:true to discard them.' };
    }
    var dirtyPaths = scan.dirtyPaths;
    // Collect file-store registrations BEFORE the rows are gone.
    var fileIds = files.filter(function(f) { return f && f.file_id; }).map(function(f) { return f.file_id; });

    // 4. Atomic delete (core/130 deleteWorkspaceIfClean: check + delete in ONE
    //    IDB transaction). Without force any non-ignored dirty row keeps the
    //    workspace; with force only rows owned by another RUNNING chat (hard
    //    conflict, re-evaluated inside the transaction on the live row) do.
    var txOwners = {};
    var keepFilter = force
        ? function(path, row) {
            if (isIgnored(path)) return true;
            var c = row ? _wsCheckCrossChatConflict(row, chatId) : null;
            if (c && c.hard) { txOwners[path] = (row && row.last_modified_by_chat_id) || null; return false; }
            return true;
        }
        : isIgnored;
    var delRes;
    try {
        delRes = await deleteWorkspaceIfClean(wk, keepFilter);
    } catch (e) {
        return { success: false, error: String(e) };
    }
    if (!delRes || delRes.kept) {
        var late = (delRes && delRes.dirty) || [];
        if (force) {
            return _wsDeleteConflictError(wk, late.map(function(p) { return { path: p, chat: Object.prototype.hasOwnProperty.call(txOwners, p) ? txOwners[p] : null }; }));
        }
        return { success: false, dirty: late,
            error: 'Workspace ' + wk + ' was not deleted: ' + late.length + ' file(s) became dirty during the delete: ' + late.join(', ') + '. Pass force:true to discard them.' };
    }
    try { gcWorkspaceBlobs(); } catch (e) {}
    if (typeof unregisterFile === 'function') {
        fileIds.forEach(function(id) { try { unregisterFile(id); } catch (e) {} });
    }

    var pinMovedTo = null;
    if (wasPinned && target && await _wsHandoffPin(target)) pinMovedTo = target;

    var result = {
        success: true,
        deleted: wk,
        files_discarded: force ? dirtyPaths : [],
        pin_moved_to: pinMovedTo,
        note: 'Local only \u2014 the GitHub branch and any PRs are untouched.'
    };
    if (prs.length) {
        if (carried) result.prs_carried_to = target;
        else result.prs_dropped = prs.length;
    }
    return result;
}

// Notify the originating chat that its pushed PR merged — flips the chat's
// progress card from 'pr_opened' to the internal 'pr_merged' display state.
//
// Context-safe: the workspace tool is HEADLESS (HEADLESS_TOOLS in
// core/080-tools.js), so merge detection normally runs in the SERVICE WORKER,
// where tools/120-actions.js (markChatPrMerged / activeActions) is NOT loaded
// (not in WORKER_SHARED_FILES — build/build.js). In that context, replicate
// markChatPrMerged's DATA behavior only, on the authoritative chats[chatId]
// (worker/000-runtime-globals.js, hydrated by worker/115-storage.js): same
// pr_opened → pr_merged guard, same override shape, persist via the SW
// saveChatsToStorage (worker/115-storage.js), then emit actionStateChanged —
// the broadcast patch in worker/100-agent-event-broadcast.js forwards the
// emit to every connected panel, whose page bridge re-emits it locally and
// the page handler (app/036-agent-event-handlers-page.js) hydrates its chats
// mirror + repaints the badge surfaces. In PAGE context (e.g. a files-sidebar
// sync running this code in the page bundle) markChatPrMerged exists —
// delegate to it for the full flip incl. activeActions + repaints.
function wsNotifyPrMerged(chatId, prRef) {
    if (!chatId) return;
    prRef = prRef || {};
    if (typeof markChatPrMerged === 'function') {
        try { markChatPrMerged(chatId, prRef); } catch (e) {}
        return;
    }
    try {
        var chat = (typeof chats !== 'undefined' && chats) ? chats[chatId] : null;
        if (!chat) return;
        // MSG-EVICT: a cold (skeleton) chat has no messages to derive its card
        // state from — hydrate it, then re-run once it has messages
        // (ensureChatPayloads never rejects; a miss leaves the skeleton → no
        // flip, fail closed). A persisted override needs no messages.
        if (!(chat.progressStateOverride && chat.progressStateOverride.state)
            && !Array.isArray(chat.messages) && chat._messagesEvicted) {
            if (typeof ensureChatPayloads !== 'function') return;
            Promise.resolve(ensureChatPayloads(chatId)).then(function() {
                var _hc = (typeof chats !== 'undefined' && chats) ? chats[chatId] : null;
                if (_hc && Array.isArray(_hc.messages)) wsNotifyPrMerged(chatId, prRef);
            }, function() {});
            return;
        }
        // Conservative guard (mirrors markChatPrMerged): only a chat currently
        // showing 'pr_opened' flips — done/error/running cards keep their state.
        if (_wsChatProgressState(chat) !== 'pr_opened') return;
        chat.progressStateOverride = {
            state: 'pr_merged',
            at: Date.now(),
            pr_number: prRef.number || null,
            pr_url: prRef.url || prRef.html_url || null
        };
        try { if (typeof saveChatsToStorage === 'function') saveChatsToStorage(); } catch (e) {}
        try {
            if (typeof AgentEvents !== 'undefined' && AgentEvents && typeof AgentEvents.emit === 'function') {
                AgentEvents.emit('actionStateChanged', {
                    chatId: chatId,
                    actionId: null,
                    status: 'pr_merged',
                    pr_number: prRef.number || null,
                    pr_url: prRef.url || prRef.html_url || null,
                    progressStateOverride: chat.progressStateOverride
                });
            }
        } catch (e) {}
    } catch (e) {}
}

// SW-side mini-derivation of a chat's current progress state — the data
// subset of getChatProgressStateFor + collectAllActionUpdates (tools/
// 120-actions.js, page-only): the persisted override wins, else the LAST
// EXECUTED update_action_state's state. A tool_call counts as executed only
// once a matching role:'tool' result row exists later in the chat — same
// guard as collectAllActionUpdates (see the rationale comment there).
function _wsChatProgressState(chat) {
    if (!chat) return null;
    var ov = chat.progressStateOverride;
    if (ov && ov.state) return ov.state;
    if (!Array.isArray(chat.messages)) return null;
    var completed = {};
    for (var i = 0; i < chat.messages.length; i++) {
        var m = chat.messages[i];
        if (m && m.role==='tool' && m.tool_call_id && !m._placeholder) { var _c = typeof m.content==='string' ? m.content.trim() : ''; var _failed=false; if (_c.charAt(0)==='{') { try { var _o=JSON.parse(_c); _failed=!!(_o && _o.success===false); } catch(e){} } if (!_failed) completed[m.tool_call_id]=true; }
    }
    var last = null;
    for (var j = 0; j < chat.messages.length; j++) {
        var mm = chat.messages[j];
        if (!mm) continue;
        for (var t = 0; Array.isArray(mm.tool_calls) && t < mm.tool_calls.length; t++) {
            var tc = mm.tool_calls[t];
            if (!tc || !tc.function || tc.function.name !== 'update_action_state') continue;
            if (tc.id && !completed[tc.id]) continue;
            try {
                var args = JSON.parse(tc.function.arguments || '{}');
                if (args.state) last = args.state;
            } catch (e) { /* partial/streaming JSON — skip */ }
        }
        if (mm.progressUpdate && mm.progressUpdate.state) last = mm.progressUpdate.state;
    }
    return last;
}

// Line hunks turning `a` into `b` (arrays of lines) via Myers O(ND) diff:
// [{bs, be, os, oe}] = a[bs,be) replaced by b[os,oe). Returns null when the
// edit distance exceeds `maxD` (caller treats that as "cannot merge").
function _wsLineHunks(a, b, maxD) {
    var n = a.length, m = b.length, pre = 0, suf = 0;
    while (pre < n && pre < m && a[pre] === b[pre]) pre++;
    while (suf < n - pre && suf < m - pre && a[n - 1 - suf] === b[m - 1 - suf]) suf++;
    var A = a.slice(pre, n - suf), B = b.slice(pre, m - suf), N = A.length, M = B.length;
    if (!N && !M) return [];
    if (!N || !M) return [{ bs: pre, be: pre + N, os: pre, oe: pre + M }];
    // Two passes: pass 1 finds the edit distance D in O(N+M) space and gives
    // up past the cap (a large rewrite → null → caller's conflict fallback)
    // WITHOUT recording anything; pass 2 re-runs to D with the trace, whose
    // size is O(D²) ≤ cap² (2000 → ≤4M ints) only when a diff exists.
    var max = N + M, cap = Math.min(max, maxD || 2000), off = max + 1;
    function run(limit, trace) {
        var V = new Int32Array(2 * max + 3);
        for (var d = 0; d <= limit; d++) {
            for (var k = -d; k <= d; k += 2) {
                var x = (k === -d || (k !== d && V[off + k - 1] < V[off + k + 1])) ? V[off + k + 1] : V[off + k - 1] + 1;
                var y = x - k;
                while (x < N && y < M && A[x] === B[y]) { x++; y++; }
                V[off + k] = x;
                if (x >= N && y >= M) { if (trace) trace.push(V.slice(off - d, off + d + 1)); return d; }
            }
            if (trace) trace.push(V.slice(off - d, off + d + 1));
        }
        return -1;
    }
    var D = run(cap, null);
    if (D < 0) return null;
    var trace = [];
    run(D, trace);
    var delA = new Uint8Array(N), insB = new Uint8Array(M), cx = N, cy = M;
    for (var dd = D; dd > 0; dd--) {
        var Vp = trace[dd - 1], kk = cx - cy;
        var gv = function(q) { return Vp[q + dd - 1]; };
        var pk = (kk === -dd || (kk !== dd && gv(kk - 1) < gv(kk + 1))) ? kk + 1 : kk - 1;
        var px = gv(pk), py = px - pk;
        while (cx > px && cy > py) { cx--; cy--; }
        if (pk === kk + 1) insB[py] = 1; else delA[px] = 1;
        cx = px; cy = py;
    }
    var hunks = [], i = 0, j = 0;
    while (i < N || j < M) {
        if (i < N && j < M && !delA[i] && !insB[j]) { i++; j++; continue; }
        var si = i, sj = j;
        while ((i < N && delA[i]) || (j < M && insB[j])) {
            while (i < N && delA[i]) i++;
            while (j < M && insB[j]) j++;
        }
        if (i === si && j === sj) break; // defensive: never loop forever
        hunks.push({ bs: pre + si, be: pre + i, os: pre + sj, oe: pre + j });
    }
    return hunks;
}

// Line-based 3-way merge (diff3 style). Returns {clean, content, shared}:
// clean=false on any overlapping/touching hunks whose results differ (or when
// the diff is too large); shared = number of regions BOTH sides changed
// identically (evidence that the local change already landed in `theirs`).
function _wsMerge3(base, ours, theirs) {
    if (typeof base !== 'string' || typeof ours !== 'string' || typeof theirs !== 'string') return { clean: false };
    if (ours === theirs) return { clean: true, content: theirs, shared: ours === base ? 0 : 1 };
    if (base === ours) return { clean: true, content: theirs, shared: 0 };
    if (base === theirs) return { clean: true, content: ours, shared: 0 };
    var b = base.split('\n'), o = ours.split('\n'), t = theirs.split('\n');
    var hA = _wsLineHunks(b, o), hB = _wsLineHunks(b, t);
    if (!hA || !hB) return { clean: false };
    var all = hA.map(function(h) { return { h: h, s: 0 }; }).concat(hB.map(function(h) { return { h: h, s: 1 }; }));
    all.sort(function(x, y) { return (x.h.bs - y.h.bs) || (x.h.be - y.h.be); });
    var groups = [];
    all.forEach(function(it) {
        var g = groups[groups.length - 1];
        if (g && it.h.bs <= g.hi) { g.items.push(it); if (it.h.be > g.hi) g.hi = it.h.be; }
        else groups.push({ lo: it.h.bs, hi: it.h.be, items: [it] });
    });
    var out = [], pos = 0, delta = [0, 0], sides = [o, t], shared = 0;
    for (var gi = 0; gi < groups.length; gi++) {
        var g = groups[gi];
        for (var p = pos; p < g.lo; p++) out.push(b[p]);
        var has = [false, false], inDelta = [0, 0];
        g.items.forEach(function(it) { has[it.s] = true; inDelta[it.s] += (it.h.oe - it.h.os) - (it.h.be - it.h.bs); });
        var txt = [0, 1].map(function(s) { return sides[s].slice(g.lo + delta[s], g.hi + delta[s] + inDelta[s]); });
        if (has[0] && has[1]) {
            if (txt[0].join('\n') !== txt[1].join('\n')) return { clean: false };
            shared++;
            Array.prototype.push.apply(out, txt[0]);
        } else {
            Array.prototype.push.apply(out, has[0] ? txt[0] : txt[1]);
        }
        delta[0] += inDelta[0]; delta[1] += inDelta[1];
        pos = g.hi;
    }
    for (var q = pos; q < b.length; q++) out.push(b[q]);
    return { clean: true, content: out.join('\n'), shared: shared };
}

// GitHub-confirmed merge state of a pushed_pr ref ({number|url}). Fail-closed:
// any API failure / unknown number reads as NOT merged. `cache` (optional,
// per sync) keys by PR number so one sync costs at most one GET per PR.
async function _wsPrConfirmedMerged(githubRepo, prRef, cache) {
    var num = prRef && (prRef.number || (String(prRef.url || '').match(/\/pulls?\/(\d+)/) || [])[1]);
    if (!num || !githubRepo) return false;
    if (cache && cache[num] !== undefined) return cache[num];
    // Shares the module memo with _wsReconcileMergedPrs (#1079): one GET per PR.
    var merged = false;
    try { merged = !!(await _wsPrMergeInfo(githubRepo, num)).merged; } catch (e) { merged = false; }
    if (cache) cache[num] = merged;
    return merged;
}

// #1079: {merged, merged_at, closed} for PR `num` from GET /pulls/N.
// Fail-closed (an API error reads as not merged, not closed). Memoized per
// module: merged AND closed-without-merge results are final and cached for
// good (a closed PR is never polled again); open / failed results expire
// after 60 s so a sync loop costs at most one GET per PR per minute. `cache`
// (optional) is a per-call memo on top.
var _WS_PR_MERGE_MEMO = {};
var WS_PR_OPEN_TTL_MS = 60000;
async function _wsPrMergeInfo(githubRepo, num, cache) {
    num = Number(num);
    var none = { merged: false, merged_at: null };
    if (!num || !githubRepo) return none;
    var key = githubRepo + '#' + num;
    if (cache && cache[key]) return cache[key];
    var hit = _WS_PR_MERGE_MEMO[key];
    if (hit && (hit.info.merged || hit.info.closed || (Date.now() - hit.at) < WS_PR_OPEN_TTL_MS)) {
        if (cache) cache[key] = hit.info;
        return hit.info;
    }
    var info = none;
    try {
        var r = await githubApi('GET', '/repos/' + githubRepo + '/pulls/' + num);
        if (r && r.ok && r.body && (r.body.merged === true || r.body.merged_at)) {
            info = { merged: true, merged_at: r.body.merged_at || new Date().toISOString() };
        } else if (r && r.ok && r.body && r.body.state === 'closed') {
            // Closed WITHOUT merge: final for our purposes (a later push to the
            // branch re-tracks a fresh meta.prs entry without this state).
            info = { merged: false, merged_at: null, closed: true };
        }
    } catch (e) { info = none; }
    _WS_PR_MERGE_MEMO[key] = { info: info, at: Date.now() };
    if (cache) cache[key] = info;
    return info;
}

function _wsPrRefNumber(ref) {
    if (!ref) return null;
    var n = ref.number || (String(ref.url || '').match(/\/pulls?\/(\d+)/) || [])[1];
    n = Number(n);
    return n || null;
}

// #1079: detect PRs merged on GitHub for a workspace that is NOT their head
// branch (typically the base ::main workspace that pushed via branch_name) and
// drop their stale "PR #N" stamps. Candidates: pushed_pr of dirty rows, then
// unmerged meta.prs entries (newest first), capped at 10; PRs whose head is
// meta.branch are left to the head-branch lifecycle (wsMaybeAutoDeleteMerged).
// opts.readOnly: detect only (returns {merged:{num:merged_at}}), no writes.
// Otherwise: stamp state merged/closed on a FRESH meta (closed PRs then drop
// out of the candidate list), and for rows stamped with a merged PR:
//  - content equals original_content (nothing local left) -> mark clean and
//    clear the stamps;
//  - otherwise only set pushed_pr_merged:true (hides the UI badge) and KEEP
//    pushed_pr / pushed_shas. This reconcile does not know whether the row's
//    content has landed in the base yet (raced rows, blobFetchFailed
//    conflicts, HEAD not advanced): the sync's _isOurWork match, the
//    '::deleted::' sentinel and the _m3PrMerged 3-way path all need that
//    evidence and clear it themselves once the content actually lands.
// Divergent content always stays dirty (never discarded).
async function _wsReconcileMergedPrs(wk, meta, githubRepo, opts) {
    opts = opts || {};
    var out = { merged: {}, cleared: [], cleaned: [] };
    if (!meta || !githubRepo) return out;
    var files;
    try { files = (await getAllWorkspaceFiles(wk)) || []; } catch (e) { return out; }
    var seen = {}, order = [];
    function add(ref) {
        var num = _wsPrRefNumber(ref);
        if (!num || seen[num] || order.length >= 10) return;
        if (ref.branch && ref.branch === meta.branch) return;
        seen[num] = true; order.push(num);
    }
    files.forEach(function(f) { if (f && f.dirty && f.pushed_pr && !f.pushed_pr_merged) add(f.pushed_pr); });
    var _mp = Array.isArray(meta.prs) ? meta.prs : [];
    for (var i = _mp.length - 1; i >= 0; i--) {
        if (_mp[i] && _mp[i].state !== 'merged' && _mp[i].state !== 'closed' && !_mp[i].merged_at) add(_mp[i]);
    }
    if (!order.length) return out;
    var cache = {}, any = false, closed = {}, anyClosed = false;
    for (var j = 0; j < order.length; j++) {
        var info = await _wsPrMergeInfo(githubRepo, order[j], cache);
        if (info && info.merged) { out.merged[order[j]] = info.merged_at; any = true; }
        else if (info && info.closed) { closed[order[j]] = true; anyClosed = true; }
    }
    if ((!any && !anyClosed) || opts.readOnly) return out;

    // meta.prs state on a freshly read meta (never clobber concurrent writes).
    try {
        var fresh = await getWorkspaceMeta(wk);
        if (fresh && Array.isArray(fresh.prs)) {
            var changed = false;
            fresh.prs.forEach(function(p) {
                var n = _wsPrRefNumber(p);
                if (p && n && closed[n] && !p.state) { p.state = 'closed'; changed = true; return; }
                if (!p || !n || !out.merged.hasOwnProperty(n) || p.state === 'merged') return;
                p.state = 'merged';
                if (!p.merged_at) p.merged_at = out.merged[n];
                changed = true;
                if (p.chatId && typeof wsNotifyPrMerged === 'function') { try { wsNotifyPrMerged(p.chatId, p); } catch (e) {} }
            });
            if (changed) await setWorkspaceMeta(fresh);
        }
    } catch (e) { /* best-effort */ }
    if (!any) return out;

    for (var k = 0; k < files.length; k++) {
        var f = files[k];
        var fn = f && f.pushed_pr ? _wsPrRefNumber(f.pushed_pr) : null;
        if (!fn || !out.merged.hasOwnProperty(fn)) continue;
        var clean = !f.deleted && f.original_content != null && f.content === f.original_content;
        if (!clean && f.pushed_pr_merged) continue;
        // Dirty row: badge-only marker, merge evidence kept (see header).
        var next = clean
            ? Object.assign({}, f, { pushed_pr: null, pushed_shas: null, changed_since_push: null, pushed_pr_merged: null })
            : Object.assign({}, f, { pushed_pr_merged: true });
        if (clean) {
            next.dirty = false;
            next.last_modified_by_chat_id = null;
            next.last_modified_by_chat_title = null;
            next.last_modified_at = null;
            next.force_taken_from = null;
        }
        var cas = null;
        try { cas = await _wsCasWrite(wk, f.path, f, next); } catch (e) { cas = null; }
        if (cas && cas.ok) { out.cleared.push(f.path); if (clean) out.cleaned.push(f.path); }
    }
    return out;
}

// True for a LOCAL fork workspace (branch action) whose branch has never been
// pushed: it does not exist on GitHub yet, so ref/pulls lookups would only 404.
// wsPush upserts {branch: branch_name} into meta.prs, which flips this to false.
function _wsForkNeverPushed(meta) {
    if (!meta || !meta.forked_from) return false;
    var prs = Array.isArray(meta.prs) ? meta.prs : [];
    return !prs.some(function (p) { return p && p.branch === meta.branch; });
}

// opts.autoPull: after syncing, fast-forward clean behind files via wsPull
// (per-row CAS, skips dirty rows) followed by ONE re-sync. opts.noAutoPull
// always wins. opts.readOnly (wsStatus): detect only — no row/meta writes, no
// merged-fork auto-delete, no auto-pull; rebases/landings that a normal sync
// would apply are reported in `pending_rebase` (and keep `behind` true).
async function wsSyncWithRemote(wk, opts) {
    opts = opts || {};
    var _ro = !!opts.readOnly;
    var meta = await getWorkspaceMeta(wk);
    if (!meta) return null;
    // Never-pushed local fork: the branch is not on GitHub yet, so skip the
    // merged-PR lookup and the ref GET (both would only 404 on every sync).
    // Same shape as the 404 branchGone return below; callers already handle it.
    if (_wsForkNeverPushed(meta)) return { branchGone: true, branch: meta.branch, local_fork_unpushed: true };
    var githubRepo = meta.github_repo || parseWsKey(wk).repo;

    // Auto-delete this workspace when its branch is the head of a MERGED PR whose
    // base (target) branch is also cloned locally — the merged work is recoverable
    // there, so the head-branch clone is redundant. Runs before the HEAD-compare
    // early return because a merged head branch's own tip does not move when the
    // PR lands on the base. Dirty edits are moved to the base workspace first
    // (a blocked move keeps the workspace and surfaces merge_warning). No-op
    // for open PRs / non-local base / default branch (see wsMaybeAutoDeleteMerged).
    var _autoDel = _ro ? null : await wsMaybeAutoDeleteMerged(wk, meta);
    if (_autoDel && _autoDel.deleted) {
        return {
            synced: 0, behind: false, deleted: true, remoteHead: null, dirty_remaining: 0,
            workspace: wk, branch: _autoDel.branch, base_branch: _autoDel.base_branch,
            base_workspace: _autoDel.base_workspace || null,
            pr_number: _autoDel.pr_number, pr_url: _autoDel.pr_url,
            moved_dirty: _autoDel.moved_dirty || [], pin_flipped: !!_autoDel.pin_flipped,
            base_synced: !!_autoDel.synced, sync_warning: _autoDel.sync_warning || null
        };
    }
    // Merged PR but the workspace was KEPT (dirty files could not be moved to
    // the base) — surface the warning on whatever this sync returns.
    var _mergeWarning = (_autoDel && _autoDel.kept) ? _autoDel.warning : null;

    // 1. Get remote HEAD
    var refRes = await githubApi('GET', '/repos/' + githubRepo + '/git/ref/heads/' + encodeURIComponent(meta.branch));
    if (!refRes.ok) {
        // 404 = the cloned branch no longer EXISTS on the remote (deleted after its
        // PR merged, etc.) — a permanent state, not a transient API failure. Return
        // a distinct shape so callers (wsPush) can tell it apart from null and
        // still allow useful work (cutting a NEW branch) instead of retry-looping.
        if (refRes.status === 404) return { branchGone: true, branch: meta.branch, merge_warning: _mergeWarning || undefined };
        return null;
    }
    var remoteHead = refRes.body.object.sha;

    // If local HEAD matches remote, no sync needed
    if (remoteHead === meta.head_sha) {
        var _upToDate = { synced: 0, behind: false, remoteHead: remoteHead, dirty_remaining: -1 };
        if (_mergeWarning) _upToDate.merge_warning = _mergeWarning;
        // #1079: PRs pushed from here may have merged without moving HEAD.
        try {
            var _recU = await _wsReconcileMergedPrs(wk, meta, githubRepo, { readOnly: _ro });
            if (Object.keys(_recU.merged).length) _upToDate.merged_prs = _recU.merged;
        } catch (e) { /* best-effort */ }
        return _upToDate;
    }

    // 2. Get remote tree (SHA-only metadata, not file contents)
    var treeRes = await githubApi('GET', '/repos/' + githubRepo + '/git/trees/' + remoteHead + '?recursive=1');
    if (!treeRes.ok) return { synced: 0, behind: true, remoteHead: remoteHead, dirty_remaining: -1 };
    // FAIL CLOSED on a truncated recursive tree (GitHub caps at ~100k entries /
    // 7MB): the partial treeRes.body.tree would silently OMIT upstream-changed
    // paths, so the step-4 conflict/behind detection below would miss them and
    // wsPush could full-file-replace an upstream change with no prompt (data
    // loss). Mirror wsClone (refuses) / wsPush (skips its re-check when
    // truncated): return the SAME behind:true / no-conflictFiles shape the
    // !treeRes.ok guard uses so wsPush's existing
    // `behind && !Array.isArray(conflictFiles)` guard aborts the push.
    if (treeRes.body && treeRes.body.truncated) return { synced: 0, behind: true, remoteHead: remoteHead, dirty_remaining: -1, treeTruncated: true };

    // Build remote tree lookup: path → sha (+ sizes for stub repointing)
    var remoteTree = {};
    var remoteSizes = {};
    treeRes.body.tree.forEach(function(e) { if (e.type === 'blob') { remoteTree[e.path] = e.sha; remoteSizes[e.path] = e.size != null ? e.size : null; } });

    // 3. For each dirty file, compute local blob SHA and compare with remote
    var files = await getAllWorkspaceFiles(wk);
    var isIgnored = await wsGetIgnoreFilter(wk);
    var synced = 0;
    // PRs whose pushed work is detected below as landed on the cloned branch —
    // collected from BOTH the step-3 clean-match path (local content equals the
    // remote blob byte-for-byte — the normal post-merge case) and the step-4
    // pushed-sha match path. Stamped state:'merged' on meta.prs after the late
    // meta re-check (which REPLACES `meta`, so stamping earlier would be lost).
    var _mergedPrRefs = [];
    // H6: paths whose step-3/step-4 CAS write lost a race with a concurrent
    // local edit/discard. The stored row is kept (never reverted); the path is
    // skipped in step 4 (its in-memory `files` entry is stale) and HEAD is NOT
    // advanced, so the next sync re-evaluates it from the fresh row.
    var _racedPaths = {};
    var _racedList = [];
    function _markRaced(p) { if (!_racedPaths[p]) { _racedPaths[p] = true; _racedList.push(p); } }
    // Dirty files rebased onto a changed remote base by the step-4 3-way merge.
    var _rebasedList = [];
    // readOnly: rows a normal sync would write (clean-mark / rebase), keyed
    // so step 4 does not re-classify them; reported as pending_rebase.
    var _roInSync = {};
    var _roPending = [];
    var _prMergedCache = {};

    for (var i = 0; i < files.length; i++) {
        var f = files[i];
        if (!f.dirty || isIgnored(f.path)) continue;

        if (f.deleted) {
            // Deleted locally — if also gone from remote, sync it
            if (!remoteTree[f.path] && !_ro) {
                // H6: CAS delete against the snapshot row — a concurrent
                // un-delete / re-create since getAllWorkspaceFiles keeps it.
                var _dCas;
                try { _dCas = await _wsCasWrite(wk, f.path, f, null); } catch (e) { _dCas = { ok: false, error: e && e.message }; }
                if (_dCas && _dCas.ok) {
                    try { unregisterFile(f.file_id); } catch (e) {}
                    synced++;
                } else {
                    _markRaced(f.path);
                }
            }
            continue;
        }

        // For new or modified files, compute local SHA and compare with remote
        if (f.content == null) continue; // stub safety — dirty files are always hydrated
        var localSha = await computeGitBlobSha(f.content);
        if (remoteTree[f.path] && remoteTree[f.path] === localSha) {
            if (_ro) { _roInSync[f.path] = true; _roPending.push({ path: f.path, remoteSha: localSha, reason: 'matches_remote' }); continue; }
            // File content matches remote — mark as clean, update original_content and sha,
            // and clear cross-chat ownership (no longer dirty, so no claim).
            // If this file was pushed to a PR, the remote now matching our local
            // content byte-for-byte means that PR landed (the normal post-merge
            // sync case) — record it BEFORE pushed_pr is nulled below so the
            // meta.prs 'merged' stamping (after the late meta re-check) runs.
            // Same false-positive guard as the pushed-sha path: skip when this
            // workspace's cloned branch IS the PR's own head branch (fork
            // self-sync after push — the match is the push itself, not a merge).
            var _cleanPrRef = f.pushed_pr || null;
            // H6: snapshot BEFORE mutating — the CAS compares against it.
            var _cleanSnap = Object.assign({}, f);
            f.original_content = f.content;
            f.sha = localSha;
            f.dirty = false;
            f.pushed_pr = null;
            f.pushed_shas = null;
            f.last_modified_by_chat_id = null;
            f.last_modified_by_chat_title = null;
            f.last_modified_at = null;
            var _cCas;
            try { _cCas = await _wsCasWrite(wk, f.path, _cleanSnap, f); } catch (e) { _cCas = { ok: false, error: e && e.message }; }
            if (_cCas && _cCas.ok) {
                // Merge evidence only counts when the clean-mark actually landed.
                if (_cleanPrRef && _cleanPrRef.branch !== meta.branch && _mergedPrRefs.indexOf(_cleanPrRef) === -1) _mergedPrRefs.push(_cleanPrRef);
                synced++;
            } else {
                _markRaced(f.path);
            }
        }
    }

    // 4. Detect behind files (remote changed, local clean) and conflicts (both changed)
    var behindFiles = [];
    var conflictFiles = [];
    for (var j = 0; j < files.length; j++) {
        var cf = files[j];
        if (isIgnored(cf.path)) continue;
        if (_racedPaths[cf.path]) continue; // H6: stale in-memory row — re-evaluated next sync
        if (_roInSync[cf.path]) continue; // readOnly: already reported as pending_rebase
        if (cf.dirty && cf.deleted) {
            // Deleted locally — if remote also changed, that's a conflict (unless we pushed the delete)
            if (remoteTree[cf.path] && cf.sha && remoteTree[cf.path] !== cf.sha) {
                var _pushedDelete = cf.pushed_shas && cf.pushed_shas.indexOf('::deleted::') !== -1;
                conflictFiles.push({ path: cf.path, remoteSha: remoteTree[cf.path], localDeleted: true, deletePushed: !!_pushedDelete });
            }
        } else if (cf.dirty && !cf.deleted) {
            // Dirty file — check if remote base also changed
            var _remoteSha = remoteTree[cf.path];
            if (!_remoteSha && cf.sha) {
                // Tracked (non-new) dirty file DELETED upstream: never move HEAD
                // past the deletion silently — a later discard would restore the
                // stale original_content and a push would re-create the file.
                // Flag it (a report only: no row writes, readOnly alike).
                conflictFiles.push({ path: cf.path, remoteSha: null, reason: 'remote_deleted' });
            } else if (_remoteSha && (!cf.sha || _remoteSha !== cf.sha)) {
                // Check if this remote sha matches one of our pushed shas (our PR was merged)
                var _isOurWork = cf.pushed_shas && cf.pushed_shas.indexOf(_remoteSha) !== -1;
                if (_isOurWork && _ro) {
                    _roPending.push({ path: cf.path, remoteSha: _remoteSha, reason: 'pushed_work_landed' });
                } else if (_isOurWork) {
                    // Capture before pushed_pr is cleared below — needed to stamp
                    // the tracked meta.prs entry as merged.
                    var _mergedPrRef = cf.pushed_pr || null;
                    // Our PR was merged — safe to update base pointer.
                    // Fetch remote content so original_content reflects the new base.
                    try {
                        var _blobRes = await githubApi('GET', '/repos/' + githubRepo + '/git/blobs/' + _remoteSha);
                        if (_blobRes.ok && _blobRes.body.content) {
                            var _remoteContent = _wsDecodeBlobBody(_blobRes.body);
                            // H6: snapshot BEFORE mutating — the CAS compares against it.
                            var _mSnap = Object.assign({}, cf);
                            cf.original_content = _remoteContent;
                            cf.sha = _remoteSha;
                            // Remove matched sha and all older ones (they're subsets of the matched content).
                            // Only keep shas pushed AFTER the match — those have newer content.
                            var _idx = cf.pushed_shas.indexOf(_remoteSha);
                            if (_idx !== -1) cf.pushed_shas = cf.pushed_shas.slice(_idx + 1);
                            if (!cf.pushed_shas.length) {
                                cf.pushed_shas = null; cf.pushed_pr = null; cf.pushed_pr_merged = null;
                                // The FINAL pushed content landed on the cloned branch
                                // — the PR merged. Pushes made from the base workspace
                                // itself have no fork to auto-delete, so THIS is where
                                // the merge is learned (wsMaybeAutoDeleteMerged handles
                                // the fork path).
                                // ...but NOT when this workspace's cloned branch IS the
                                // PR's own head branch (fork self-sync after push +
                                // further edits): the pushed sha appearing there is the
                                // push itself, not a merge — stamping would falsely
                                // badge a still-OPEN PR as merged. (Recorded below,
                                // only once the CAS write lands.)
                            }
                            var _mCas;
                            try { _mCas = await _wsCasWrite(wk, cf.path, _mSnap, cf); } catch (e) { _mCas = { ok: false, error: e && e.message }; }
                            if (_mCas && _mCas.ok) {
                                if (!cf.pushed_shas && _mergedPrRef && _mergedPrRef.branch !== meta.branch && _mergedPrRefs.indexOf(_mergedPrRef) === -1) _mergedPrRefs.push(_mergedPrRef);
                                synced++;
                            } else {
                                _markRaced(cf.path);
                            }
                        } else {
                            conflictFiles.push({ path: cf.path, remoteSha: _remoteSha, blobFetchFailed: true });
                        }
                    } catch(_e) {
                        conflictFiles.push({ path: cf.path, remoteSha: _remoteSha, blobFetchFailed: true });
                    }
                } else {
                    // Remote sha is neither our base nor something we pushed (e.g.
                    // our PR merged together with other upstream edits, or the
                    // pushed_shas stamp was lost). Try a line-based 3-way merge
                    // base=original_content / ours=local / theirs=remote and adopt
                    // the remote as the new base ONLY on landing evidence: the
                    // merge result equals the remote exactly (all our changes are
                    // already there), or the file's pushed_pr is confirmed merged
                    // via the GitHub API. A partial shared hunk alone is NOT
                    // evidence (conflict reason pr_not_merged / not_ours). The PR
                    // is stamped merged / pushed_pr cleared ONLY on API confirmation.
                    var _m3Done = false, _m3Fail = null;
                    if (cf.sha && cf.original_content != null && typeof cf.content === 'string' && cf.content.indexOf('::binary::') !== 0) {
                        try {
                            var _m3Blob = await githubApi('GET', '/repos/' + githubRepo + '/git/blobs/' + _remoteSha);
                            if (_m3Blob && _m3Blob.ok && _m3Blob.body && _m3Blob.body.content != null) {
                                var _m3Remote = _wsDecodeBlobBody(_m3Blob.body);
                                var _m3 = _wsMerge3(cf.original_content, cf.content, _m3Remote);
                                var _m3Clean = !!(_m3.clean && _m3.content === _m3Remote);
                                var _m3PrMerged = false;
                                // Partial merge: the lookup IS the landing evidence. Exact
                                // match: it only gates the stamp / pushed_pr clear (the same
                                // upstream change can land while our PR is still open).
                                // readOnly never stamps, so it skips the exact-match lookup.
                                if (_m3.clean && cf.pushed_pr && !(_m3Clean && _ro)) _m3PrMerged = await _wsPrConfirmedMerged(githubRepo, cf.pushed_pr, _prMergedCache);
                                if (_m3.clean && (_m3Clean || _m3PrMerged) && _ro) {
                                    _roPending.push({ path: cf.path, remoteSha: _remoteSha, reason: 'rebase_available' });
                                    _m3Done = true;
                                } else if (_m3.clean && (_m3Clean || _m3PrMerged)) {
                                    var _m3PrRef = cf.pushed_pr || null;
                                    var _m3Snap = Object.assign({}, cf);
                                    cf.original_content = _m3Remote;
                                    cf.sha = _remoteSha;
                                    cf.content = _m3.content;
                                    cf.stub = false;
                                    // Unconfirmed exact match: base adopted, PR link kept.
                                    if (_m3PrMerged || !_m3PrRef) { cf.pushed_pr = null; cf.pushed_shas = null; cf.pushed_pr_merged = null; }
                                    if (_m3Clean) {
                                        cf.dirty = false;
                                        cf.last_modified_by_chat_id = null;
                                        cf.last_modified_by_chat_title = null;
                                        cf.last_modified_at = null;
                                    }
                                    var _m3Cas;
                                    try { _m3Cas = await _wsCasWrite(wk, cf.path, _m3Snap, cf); } catch (e) { _m3Cas = { ok: false, error: e && e.message }; }
                                    if (_m3Cas && _m3Cas.ok) {
                                        _m3Done = true;
                                        if (typeof invalidateWorkspaceFilePointer === 'function') { try { invalidateWorkspaceFilePointer(cf.file_id); } catch (e) {} }
                                        // Stamp merged ONLY when the GitHub API confirmed it.
                                        if (_m3PrRef && _m3PrMerged && _mergedPrRefs.indexOf(_m3PrRef) === -1) _mergedPrRefs.push(_m3PrRef);
                                        _rebasedList.push({ path: cf.path, remoteSha: _remoteSha, dirty: !_m3Clean });
                                        synced++;
                                    } else {
                                        _m3Done = true;
                                        _markRaced(cf.path);
                                    }
                                } else {
                                    _m3Fail = !_m3.clean ? 'merge_conflict' : (cf.pushed_pr ? 'pr_not_merged' : 'not_ours');
                                }
                            } else {
                                _m3Fail = 'blob_fetch_failed';
                            }
                        } catch (_m3e) { _m3Fail = 'blob_fetch_failed'; }
                    }
                    // Someone else changed the file — real conflict
                    if (!_m3Done) conflictFiles.push(_m3Fail ? { path: cf.path, remoteSha: _remoteSha, reason: _m3Fail } : { path: cf.path, remoteSha: _remoteSha });
                }
            }
        } else if (!cf.dirty && !cf.deleted) {
            // Clean file — check if remote changed (behind)
            if (remoteTree[cf.path] && remoteTree[cf.path] !== cf.sha) {
                if (cf.stub && cf.content == null) {
                    // Lazy stub: no local content to merge, but do NOT repoint in
                    // place — that would mix two commits in one workspace (stubs
                    // at the new head, hydrated files still at the old one).
                    // wsPull performs the repoint alongside the content pulls.
                    behindFiles.push({ path: cf.path, remoteSha: remoteTree[cf.path], stubRepoint: true, remoteSize: remoteSizes[cf.path] });
                } else {
                    behindFiles.push({ path: cf.path, remoteSha: remoteTree[cf.path] });
                }
            }
            if (!remoteTree[cf.path]) {
                behindFiles.push({ path: cf.path, remoteSha: null, remoteDeleted: true });
            }
        }
    }
    // New files on remote we don't have locally
    var localPaths = {};
    files.forEach(function(f) { localPaths[f.path] = true; });
    for (var rp in remoteTree) {
        if (!localPaths[rp]) {
            behindFiles.push({ path: rp, remoteSha: remoteTree[rp], isNew: true });
        }
    }

    var behind = behindFiles.length > 0 || conflictFiles.length > 0 || _roPending.length > 0;

    // Late re-check: a CONCURRENT operation (e.g. a sibling fork's merge auto-
    // delete pulling this base workspace, or a parallel UI sync) may have
    // deleted this workspace or advanced its head while we were computing.
    // Without this, a racing sync repaints a stale "behind" the pull already
    // fixed, or resurrects meta/rows of a just-deleted workspace.
    var _metaNow = await getWorkspaceMeta(wk);
    if (!_metaNow) {
        // Workspace removed mid-sync — clean any rows our step-3 writes may
        // have resurrected and report as gone (readOnly wrote nothing).
        if (!_ro) { try { await deleteWorkspaceFiles(wk); } catch (e) {} }
        return null;
    }
    if (behind && _metaNow.head_sha === remoteHead) {
        // Already pulled to the remote head concurrently — our behind/conflict
        // lists were computed from a stale snapshot.
        behind = false; behindFiles = []; conflictFiles = []; _roPending = [];
    }
    meta = _metaNow;

    // Stamp state:'merged' (+merged_at) on tracked meta.prs entries whose
    // pushed work was detected on the cloned branch above. Done on the FRESH
    // meta so the late re-check reassignment cannot drop the stamps.
    var _metaPrsDirty = false;
    if (_mergedPrRefs.length && Array.isArray(meta.prs)) {
        for (var _mr = 0; _mr < _mergedPrRefs.length; _mr++) {
            var _ref = _mergedPrRefs[_mr];
            for (var _mp = 0; _mp < meta.prs.length; _mp++) {
                var _tp = meta.prs[_mp];
                if (_tp && ((_tp.url && _tp.url === _ref.url) || (_tp.number && _tp.number === _ref.number)) && _tp.state !== 'merged') {
                    _tp.state = 'merged';
                    if (!_tp.merged_at) _tp.merged_at = new Date().toISOString();
                    _metaPrsDirty = true;
                    // Flip the originating chat's progress card to 'pr_merged'
                    // (context-safe — works in both SW and page bundles, see
                    // wsNotifyPrMerged).
                    if (_tp.chatId) {
                        try { wsNotifyPrMerged(_tp.chatId, _tp); } catch (e) {}
                    }
                }
            }
        }
    }

    // Only advance HEAD if fully in sync (H6: and no row write lost a race)
    if (_ro) {
        // readOnly: never advance HEAD / persist stamps.
    } else if (!behind && _racedList.length === 0) {
        meta.head_sha = remoteHead;
        meta.tree_sha = treeRes.body.sha;
        await setWorkspaceMeta(meta);
    } else if (_metaPrsDirty) {
        await setWorkspaceMeta(meta);
    }
    // #1079: GitHub-confirmed merges not caught by the content evidence above.
    var _recMerged = null;
    try {
        var _recE = await _wsReconcileMergedPrs(wk, meta, githubRepo, { readOnly: _ro });
        if (Object.keys(_recE.merged).length) _recMerged = _recE.merged;
    } catch (e) { /* best-effort */ }

    // Count remaining dirty files
    var remaining = (await getAllWorkspaceFiles(wk)).filter(function(f) { return f.dirty && !isIgnored(f.path); }).length;

    var _syncRet = { synced: synced, behind: behind, remoteHead: remoteHead, dirty_remaining: remaining, behindFiles: behindFiles, conflictFiles: conflictFiles, _remoteTree: remoteTree, _treeSha: treeRes.body.sha };
    if (_racedList.length) _syncRet.raced = _racedList;
    if (_rebasedList.length) _syncRet.rebased = _rebasedList;
    if (_mergeWarning) _syncRet.merge_warning = _mergeWarning;
    if (_roPending.length) _syncRet.pending_rebase = _roPending;
    if (_recMerged) _syncRet.merged_prs = _recMerged;
    // Fast-forward clean behind files (opt-in; the ↻/auto-sync UI path only).
    // wsPull reuses THIS sync's result (no extra sync of its own) and only
    // ever writes rows that are still clean (per-row CAS); then exactly ONE
    // follow-up re-sync reports the final state.
    if (opts.autoPull && !opts.noAutoPull && !_ro && behindFiles.length > 0) {
        try {
            var _ap = await wsPull(wk, { syncResult: _syncRet });
            var _after = await wsSyncWithRemote(wk, { noAutoPull: true });
            // The re-sync auto-deleted the workspace — report THAT, never the
            // stale pre-pull result.
            if (_after && _after.deleted) return _after;
            if (_after) {
                _after.auto_pulled = (_ap && _ap.pulled) || 0;
                if (_ap && _ap.failed) _after.auto_pull_failed = _ap.failed;
                if (_rebasedList.length && !_after.rebased) _after.rebased = _rebasedList;
                _after.synced = (_after.synced || 0) + synced;
                return _after;
            }
            // Re-sync returned null (ref fetch failed / workspace removed mid-
            // sync): the pre-pull _syncRet is stale once wsPull wrote rows or
            // advanced HEAD — return an explicit unverified state instead (no
            // conflictFiles array: callers must treat it as not checked).
            var _rsFail = { synced: synced, behind: true, remoteHead: remoteHead, dirty_remaining: -1, resync_failed: true,
                auto_pulled: (_ap && _ap.pulled) || 0,
                sync_warning: 'Auto-pull ran but the follow-up re-sync failed — workspace state is unverified; sync again.' };
            if (_ap && _ap.failed) _rsFail.auto_pull_failed = _ap.failed;
            if (_rebasedList.length) _rsFail.rebased = _rebasedList;
            if (_mergeWarning) _rsFail.merge_warning = _mergeWarning;
            return _rsFail;
        } catch (e) { _syncRet.auto_pull_error = (e && e.message) || String(e); }
    }
    return _syncRet;
}

// Pull remote changes for behind files (download new content from remote)
async function wsPull(wk, opts) {
    var meta = await getWorkspaceMeta(wk);
    if (!meta) return { success: false, error: 'Repo not cloned' };
    var githubRepo = meta.github_repo || parseWsKey(wk).repo;

    // Re-sync to get fresh behind files list (never auto-pull from here — we ARE the pull).
    // opts.syncResult: the caller (wsSyncWithRemote autoPull) just synced — reuse it.
    var syncResult = (opts && opts.syncResult) || await wsSyncWithRemote(wk, { noAutoPull: true });
    if (syncResult && syncResult.deleted) {
        return { success: true, deleted: true, pulled: 0, message: 'Workspace auto-deleted — branch "' + syncResult.branch + '" was merged into the locally-cloned base "' + syncResult.base_branch + '".' };
    }
    // H6: surface the sync's raced rows (writes that lost a CAS race and were
    // left for the next sync) so the caller sees WHICH paths raced and why
    // HEAD did not advance.
    var _pullRaced = (syncResult && Array.isArray(syncResult.raced) && syncResult.raced.length) ? syncResult.raced.slice() : null;
    if (!syncResult || !syncResult.behindFiles || syncResult.behindFiles.length === 0) {
        var _upRes = { success: true, message: 'Already up to date', pulled: 0 };
        if (_pullRaced) {
            _upRes.raced = _pullRaced;
            _upRes.message = 'No remote changes to pull, but ' + _pullRaced.length + ' file(s) changed concurrently during sync and will be re-evaluated on the next sync: ' + _pullRaced.join(', ');
        }
        return _upRes;
    }

    var pulled = 0;
    var failedPulls = [];
    // H5: rows that became dirty / deleted / re-created locally between the
    // sync snapshot and the write below. They are KEPT (never overwritten with
    // remote content) and reported as conflicts {localChanged:true}, which
    // also blocks the HEAD advance.
    var localConflicts = [];
    function _localChanged(bf, cur) {
        localConflicts.push({ path: bf.path, remoteSha: bf.remoteSha || null, localChanged: true, localDeleted: !cur || !!cur.deleted });
    }
    function _isLocalChange(cur) { return !!(cur && (cur.dirty || cur.deleted)); }
    var BATCH_SIZE = 15;
    var behindFiles = syncResult.behindFiles;

    for (var i = 0; i < behindFiles.length; i += BATCH_SIZE) {
        var batch = behindFiles.slice(i, i + BATCH_SIZE);
        var results = await Promise.all(batch.map(function(bf) {
            if (bf.remoteDeleted) return Promise.resolve({ bf: bf, ok: true, deleted: true });
            if (bf.stubRepoint) return Promise.resolve({ bf: bf, ok: true, stubRepoint: true });
            return githubApi('GET', '/repos/' + githubRepo + '/git/blobs/' + bf.remoteSha)
                .then(function(res) { return { bf: bf, ok: res.ok, body: res.body }; });
        }));

        for (var j = 0; j < results.length; j++) {
            var r = results[j];
            if (r.deleted) {
                // Remote deleted this file — delete locally (H5: only while the
                // row is still clean; CAS delete against the fresh read).
                var delFile = await getWorkspaceFile(wk, r.bf.path);
                if (delFile) {
                    if (_isLocalChange(delFile)) { _localChanged(r.bf, delFile); continue; }
                    var _delCas;
                    try { _delCas = await _wsCasWrite(wk, r.bf.path, delFile, null); } catch (e) { _delCas = { ok: false, error: e && e.message }; }
                    if (!(_delCas && _delCas.ok) && !(_delCas && _delCas.conflict && !_delCas.current)) {
                        // (conflict with NO current row = already gone — the
                        // desired end state, counted as pulled below)
                        if (_delCas && _delCas.conflict) _localChanged(r.bf, _delCas.current);
                        else failedPulls.push(r.bf.path);
                        continue;
                    }
                    try { unregisterFile(delFile.file_id); } catch (e) {}
                }
                pulled++;
                continue;
            }
            if (r.stubRepoint) {
                // Never-hydrated lazy stub — repoint sha/size and stay a stub;
                // content is fetched on demand at the new sha.
                var _stubFile = await getWorkspaceFile(wk, r.bf.path);
                if (!_stubFile || _isLocalChange(_stubFile)) {
                    _localChanged(r.bf, _stubFile);
                } else if (_stubFile.stub && _stubFile.content == null) {
                    // H5: copy taken BEFORE mutation — the CAS compares against it.
                    var _stubSnap = Object.assign({}, _stubFile);
                    _stubFile.sha = r.bf.remoteSha;
                    if (r.bf.remoteSize != null) _stubFile.size = r.bf.remoteSize;
                    var _stubCas;
                    try { _stubCas = await _wsCasWrite(wk, r.bf.path, _stubSnap, _stubFile); } catch (e) { _stubCas = { ok: false, error: e && e.message }; }
                    if (_stubCas && _stubCas.ok) {
                        if (typeof invalidateWorkspaceFilePointer === 'function') invalidateWorkspaceFilePointer(_stubFile.file_id);
                        pulled++;
                    } else if (_stubCas && _stubCas.conflict) {
                        _localChanged(r.bf, _stubCas.current);
                    } else {
                        failedPulls.push(r.bf.path);
                    }
                } else {
                    // Hydrated (or mutated) between sync and pull — its content is
                    // at the old sha. Don't repoint and don't advance HEAD; the
                    // next sync/pull cycle fetches it as a regular behind file.
                    failedPulls.push(r.bf.path);
                }
                continue;
            }
            if (!r.ok) { failedPulls.push(r.bf.path); continue; }
            var content = _wsDecodeBlobBody(r.body);

            var _pullCas = null;
            if (r.bf.isNew) {
                // New file from remote — no local owner
                var _existingPull = await getWorkspaceFile(wk, r.bf.path);
                // H5: a local create (dirty/deleted row) landed since the sync
                // snapshot — keep it. Otherwise CAS against the fresh read
                // (null → the row must still be absent).
                if (_isLocalChange(_existingPull)) { _localChanged(r.bf, _existingPull); continue; }
                var _pullFileId = (_existingPull && _existingPull.file_id) || newFileId();
                try { _pullCas = await _wsCasWrite(wk, r.bf.path, _existingPull || null, {
                    id: wk + '::' + r.bf.path,
                    repo: wk,
                    path: r.bf.path,
                    sha: r.bf.remoteSha,
                    content: content,
                    original_content: content,
                    dirty: false,
                    file_id: _pullFileId,
                    pushed_pr: null,
                    pushed_shas: null,
                    last_modified_by_chat_id: null,
                    last_modified_by_chat_title: null,
                    last_modified_at: null
                }); } catch (e) { _pullCas = { ok: false, error: e && e.message }; }
                if (!(_pullCas && _pullCas.ok)) {
                    if (_pullCas && _pullCas.conflict) _localChanged(r.bf, _pullCas.current);
                    else failedPulls.push(r.bf.path);
                    continue;
                }
                registerFile(_pullFileId, { type: 'workspace', workspace: wk, path: r.bf.path });
            } else {
                // Updated file — replace local copy with remote, drop any chat-id stamp
                var existing = await getWorkspaceFile(wk, r.bf.path);
                // H5: edited / deleted locally since the sync snapshot — never
                // overwrite the local change with remote content.
                if (!existing || _isLocalChange(existing)) { _localChanged(r.bf, existing); continue; }
                if (existing) {
                    var _updSnap = Object.assign({}, existing); // copy BEFORE mutation
                    existing.content = content;
                    existing.original_content = content;
                    existing.stub = false; // pulled content — no longer a lazy stub
                    existing.sha = r.bf.remoteSha;
                    existing.dirty = false;
                    existing.pushed_pr = null;
                    existing.pushed_shas = null;
                    existing.last_modified_by_chat_id = null;
                    existing.last_modified_by_chat_title = null;
                    existing.last_modified_at = null;
                    try { _pullCas = await _wsCasWrite(wk, r.bf.path, _updSnap, existing); } catch (e) { _pullCas = { ok: false, error: e && e.message }; }
                    if (!(_pullCas && _pullCas.ok)) {
                        if (_pullCas && _pullCas.conflict) _localChanged(r.bf, _pullCas.current);
                        else failedPulls.push(r.bf.path);
                        continue;
                    }
                    if (typeof invalidateWorkspaceFilePointer === 'function') invalidateWorkspaceFilePointer(existing.file_id);
                }
            }
            pulled++;
        }
    }

    // Only advance HEAD if no conflicts, no local changes raced the pull, no
    // failed downloads remain, and the sync itself had no raced rows (H5/H6).
    var conflicts = (syncResult.conflictFiles || []).concat(localConflicts);
    var _syncRaced = Array.isArray(syncResult.raced) && syncResult.raced.length > 0;
    if (conflicts.length === 0 && failedPulls.length === 0 && !_syncRaced) {
        meta = await getWorkspaceMeta(wk);
        if (meta) {
            meta.head_sha = syncResult.remoteHead;
            meta.tree_sha = syncResult._treeSha;
            await setWorkspaceMeta(meta);
        }
    }

    var result = { success: true, message: 'Pulled ' + pulled + ' file(s) from remote', pulled: pulled };
    if (conflicts.length > 0) result.conflicts = conflicts;
    if (failedPulls.length > 0) result.failed = failedPulls;
    if (_pullRaced) {
        result.raced = _pullRaced;
        result.message += ' (' + _pullRaced.length + ' file(s) changed concurrently during sync — HEAD not advanced: ' + _pullRaced.join(', ') + ')';
    }
    return result;
}

// #20: GitHub rejects tree/commit/ref writes that touch .github/workflows/ with
// a 404/422 when the token lacks the `workflow` scope — the raw body says
// nothing useful. Append an explanatory hint in that case.
function _wsWorkflowScopeHint(res, treeEntries) {
    var st = res && res.status;
    if (st !== 404 && st !== 422 && st !== 403) return '';
    var touches = (treeEntries || []).some(function(e) { return e && typeof e.path === 'string' && e.path.indexOf('.github/workflows/') === 0; });
    if (!touches) return '';
    return ' — this commit touches .github/workflows/; the GitHub token likely lacks the `workflow` scope (required to create or update workflow files). Add the scope to the PAT or leave workflow files out of this push (files: [...]).';
}

// +/- line counts stored on each meta.prs[].files[] entry at push time so the
// sidebar PR view renders them immediately (ui/115 _wsfStoredCounts).
// Uses the shared core/152 lineDiffOps (in both the page and the service-worker
// bundles, see WORKER_SHARED_FILES) on CRLF-normalized lines, exactly like
// ui/090 computeDiff - so counts never change when a diff is expanded.
// null (the view counts lazily) when either side exceeds
// WS_PR_COUNT_MAX_CHARS (a .length cap: UTF-16 code units, not bytes).
var WS_PR_COUNT_MAX_CHARS = 200000;
// Deprecated alias (old name; it was never a byte count). Use _CHARS.
var WS_PR_COUNT_MAX_BYTES = WS_PR_COUNT_MAX_CHARS;
function _wsPrFileLineCounts(oldText, newText) {
    var a = oldText == null ? '' : String(oldText), b = newText == null ? '' : String(newText);
    if (a.length > WS_PR_COUNT_MAX_CHARS || b.length > WS_PR_COUNT_MAX_CHARS) return null;
    try {
        var ops = lineDiffOps(a.replace(/\r\n?/g, '\n').split('\n'), b.replace(/\r\n?/g, '\n').split('\n'));
        var adds = 0, dels = 0;
        for (var i = 0; i < ops.length; i++) { if (ops[i].type === 'add') adds++; else if (ops[i].type === 'remove') dels++; }
        return { adds: adds, dels: dels };
    } catch (e) { return null; }
}

async function wsPush(wk, args, chatId, chatTitle) {
    var meta = await getWorkspaceMeta(wk);
    if (!meta) return { success: false, error: 'Repo not cloned. Use workspace clone first.' };
    // A local fork (created via the `branch` action) defaults branch_name to
    // its own branch — the remote ref is created lazily below on first push.
    if (!args.branch_name && meta.forked_from) args.branch_name = meta.branch;
    if (!args.branch_name) return { success: false, error: 'branch_name is required' };
    if (!args.commit_message) return { success: false, error: 'commit_message is required' };
    // pr_title is validated LATER (after we resolve whether an OPEN PR already
    // exists for this branch). It is REQUIRED only when this push will OPEN A NEW
    // PR; when appending to an existing open PR we keep that PR's current title,
    // so pr_title is optional there. See the deferred gate after openPrForBranch.
    var githubRepo = meta.github_repo || parseWsKey(wk).repo;
    var gh = await loadGitHubSettings();
    if (!gh.token) return { success: false, error: 'GitHub not connected' };

    // Sync with remote first — advance HEAD if PRs were merged
    var syncResult = await wsSyncWithRemote(wk);
    // A scoped push (args.files) is only blocked by conflicts on the files it
    // actually commits — an unrelated stale dirty file must not wedge it. (The
    // pre-commit fresh-tree re-check below still guards every committed path.)
    var _syncConflicts = (syncResult && Array.isArray(syncResult.conflictFiles)) ? syncResult.conflictFiles : [];
    if (_syncConflicts.length && Array.isArray(args.files) && args.files.length) {
        var _allow = {};
        args.files.forEach(function(p) { _allow[String(p).replace(/^\/+/, '')] = true; });
        _syncConflicts = _syncConflicts.filter(function(c) { return c && _allow[c.path]; });
    }
    if (_syncConflicts.length > 0) {
        return { success: false, error: 'Cannot push — ' + _syncConflicts.length + ' file(s) have conflicting remote changes (see conflict_files). Leave them out of this push (files: [...]), or discard them and re-apply your edits on the new remote base.', conflict_files: _syncConflicts };
    }
    // FAIL CLOSED: pushing is only safe when conflict detection actually RAN.
    // wsSyncWithRemote returns null when the remote ref fetch failed, and a
    // behind:true result WITHOUT a conflictFiles array when the remote tree
    // fetch failed (line ~2766) — in both cases nothing was compared, so a
    // push could silently clobber upstream changes. Abort instead.
    if (!syncResult) {
        return { success: false, error: 'Could not sync with remote (GitHub API error while resolving the remote head) — aborting push because conflict detection did not run. Retry shortly.' };
    }
    if (syncResult.deleted) {
        return { success: false, error: 'This workspace was auto-deleted during sync (its branch was merged into a locally-cloned base). Re-clone before pushing.' };
    }
    // A local fork's branch does not exist on the remote until its FIRST push
    // — branchGone is the EXPECTED state there, not an error. The ref is
    // created below from the fork's base branch (meta.base_branch), exactly
    // like any other new branch_name: cut from the current base head.
    var _lazyFork = !!(syncResult.branchGone && meta.forked_from && meta.base_branch);
    // The cloned branch was DELETED on the remote (permanent — "retry shortly"
    // would be wrong). Conflict detection vs a deleted branch is meaningless, so
    // a push that cuts a NEW branch with an explicit different base_branch may
    // proceed as if there were no conflicts. Blocked: pushing the dead branch
    // itself, and any push whose PR base would DEFAULT to the dead branch.
    if (syncResult.branchGone && !_lazyFork) {
        if (args.branch_name === meta.branch) {
            return { success: false, error: 'The cloned branch "' + meta.branch + '" no longer exists on the remote (deleted after its PR merged?). Re-clone the repo, or push to a new branch_name.' };
        }
        // Without an explicit override the PR base DEFAULTS to the dead cloned
        // branch (meta.source_branch is never assigned), so the push is doomed
        // to fail LATE: the branch ref gets created, then PR creation 422s on
        // the missing base — leaving an orphan remote branch and a branch_name
        // that wedges on retry. Abort before any remote mutation instead. An
        // explicit different base_branch proceeds (it also unblocks appending
        // to an existing PR branch, whose base comes from the PR itself).
        if (!(args.base_branch && args.base_branch !== meta.branch)) {
            return { success: false, error: 'The cloned base branch "' + meta.branch + '" no longer exists on the remote, so it cannot be the PR base. Re-clone the workspace, or pass an explicit base_branch.' };
        }
    }
    if (syncResult.behind && !Array.isArray(syncResult.conflictFiles)) {
        return { success: false, error: 'Could not fetch the remote tree to check for conflicts (GitHub API error) — aborting push because conflict detection did not run. Retry shortly.' };
    }
    // Re-read meta after sync (head_sha may have advanced)
    meta = await getWorkspaceMeta(wk);
    if (!meta) return { success: false, error: 'Workspace "' + wk + '" no longer exists (removed or unreadable during sync). Re-clone before pushing.' };

    // Base is always the source/cloned branch unless explicitly overridden.
    // A local fork's base is the branch it was forked FROM (meta.base_branch)
    // — its own branch may not exist on the remote yet.
    var baseBranch = args.base_branch || meta.source_branch || meta.base_branch || meta.branch;
    // Pushing to a branch_name equal to the base is ONLY valid as an APPEND to an
    // already-open PR whose head IS that branch — i.e. the common "I cloned a PR's
    // branch and want to add another commit to that same PR" case. In that case we
    // never open a new PR (head===base would 422 on GitHub); we just fast-forward
    // the branch so its open PR picks up the new commit. Confirm such a PR exists
    // BEFORE mutating anything — otherwise the fast-forward below would push a
    // commit straight onto the base branch (e.g. main) with no PR. When no open PR
    // exists this really is an invalid self-PR, so error out (the original guard).
    var branchIsBase = (args.branch_name === baseBranch);
    if (branchIsBase) {
        var _ownerForCheck = githubRepo.split('/')[0];
        var _openPrCheck = await githubApi('GET', '/repos/' + githubRepo + '/pulls?state=open&head=' + encodeURIComponent(_ownerForCheck + ':' + args.branch_name));
        var _hasOpenPrForBranch = !!(_openPrCheck && _openPrCheck.ok && Array.isArray(_openPrCheck.body) && _openPrCheck.body.length > 0);
        if (!_hasOpenPrForBranch) {
            return { success: false, error: 'branch_name "' + args.branch_name + '" is the same as the base branch "' + baseBranch + '" and has no open PR to append to. To open a new PR, choose a different branch_name (a PR cannot be opened from a branch onto itself).' };
        }
        // An open PR exists for this branch → valid append. Fall through: the
        // branch-exists / PR-reuse logic below fast-forwards it and reuses the PR.
        // (Verified end-to-end: clone a PR's branch, edit, push the same branch_name.)
    }

    var files = await getAllWorkspaceFiles(wk);
    var isIgnored = await wsGetIgnoreFilter(wk);
    var dirtyFiles = files.filter(function(f) { return f.dirty && !isIgnored(f.path); });
    if (dirtyFiles.length === 0) return { success: false, error: 'No modified files to push (all files match remote after sync)' };
    // H7: snapshot every dirty row as read, BEFORE the (long, networked) push
    // mutates the in-memory objects. The post-push write-back CASes against
    // this snapshot so an edit landing mid-push is never reverted.
    var _pushSnap = {};
    dirtyFiles.forEach(function(f) { _pushSnap[f.path] = Object.assign({}, f); });
    var _changedDuringPush = [];

    // Optional scoped push: args.files limits the commit to an explicit list of
    // paths. Unlisted dirty files stay dirty locally and are NOT committed, so
    // unrelated work (e.g. from another chat) doesn't leak into the PR.
    var _filesSkipped = 0;
    var _filesSkippedPaths = [];
    var _filesIgnoredClean = [];
    if (Array.isArray(args.files) && args.files.length) {
        var _requested = {};
        args.files.forEach(function(p) { _requested[String(p).replace(/^\/+/, '')] = true; });
        var _matched = dirtyFiles.filter(function(f) { return _requested[f.path]; });
        var _matchedPaths = {};
        _matched.forEach(function(f) { _matchedPaths[f.path] = true; });
        var _missing = Object.keys(_requested).filter(function(p) { return !_matchedPaths[p]; });
        // #19: a requested path that exists but is CLEAN is a warning, not a
        // rejection (files_ignored_clean); an UNKNOWN path is still an error.
        var _allPaths = {};
        files.forEach(function(f) { _allPaths[f.path] = true; });
        var _unknown = _missing.filter(function(p) { return !_allPaths[p]; });
        _filesIgnoredClean = _missing.filter(function(p) { return _allPaths[p]; });
        if (_unknown.length) {
            return { success: false, error: 'Some requested files are not in the workspace: ' + _unknown.join(', ') + (_filesIgnoredClean.length ? ' (clean, would be ignored: ' + _filesIgnoredClean.join(', ') + ')' : '') + '. Use workspace status to list dirty files; only dirty files can be pushed.', files_unknown: _unknown, files_ignored_clean: _filesIgnoredClean };
        }
        if (_matched.length === 0) {
            return { success: false, error: 'None of the requested files are modified (all clean): ' + _filesIgnoredClean.join(', ') + '. Nothing to push.', files_ignored_clean: _filesIgnoredClean };
        }
        _filesSkipped = dirtyFiles.length - _matched.length;
        // #4: report WHICH dirty files were left out, with the reason.
        _filesSkippedPaths = dirtyFiles.filter(function(f) { return !_matchedPaths[f.path]; }).map(function(f) { return { path: f.path, reason: 'not listed in args.files' }; });
        dirtyFiles = _matched;
    }

    // Cross-chat guard: an UNSCOPED push would sweep other chats' in-progress
    // dirty files into the PR (and release their ownership stamps below).
    // Unscoped: EXCLUDE hard-conflicted foreign files from the commit set and
    // report them. Scoped: a push that explicitly lists a hard-conflicted
    // foreign file errors instead (unless force).
    var _scopedPush = !!(Array.isArray(args.files) && args.files.length);
    var _excludedForeign = [];
    if (!args.force) {
        var _keptFiles = [];
        for (var _fg = 0; _fg < dirtyFiles.length; _fg++) {
            var _fgc = _wsCheckCrossChatConflict(dirtyFiles[_fg], chatId);
            if (_fgc && _fgc.hard) {
                _excludedForeign.push({
                    path: dirtyFiles[_fg].path,
                    owner_chat_id: _fgc.last_modified_by_chat_id,
                    owner_chat_title: _fgc.last_modified_by_chat_title,
                    last_modified_ago: _fgc.last_modified_ago
                });
            } else {
                _keptFiles.push(dirtyFiles[_fg]);
            }
        }
        if (_excludedForeign.length > 0) {
            if (_scopedPush) {
                return {
                    success: false,
                    error: 'Push blocked — these explicitly requested files have uncommitted changes owned by another chat that is running or recently active: ' + _excludedForeign.map(function(b) { return b.path; }).join(', ') + '. Coordinate with the owning chat(s), or pass {"force": true} to push them anyway.',
                    foreign_files: _excludedForeign
                };
            }
            dirtyFiles = _keptFiles;
            if (dirtyFiles.length === 0) {
                return {
                    success: false,
                    error: 'Nothing to push — every dirty file is owned by another chat that is running or recently active. Pass files:[...] scoped to your own work, wait for the other chats to finish, or pass {"force": true}.',
                    excluded_foreign_files: _excludedForeign
                };
            }
        }
    }

    // Separate modified/new files from deleted files
    var modifiedFiles = dirtyFiles.filter(function(f) { return !f.deleted; });
    var deletedFiles = dirtyFiles.filter(function(f) { return !!f.deleted; });

    // 0. Resolve the push target BEFORE building the tree. The local clone's
    //    head_sha/tree_sha are frozen at clone/last-sync time, so two stale cases
    //    must be handled here:
    //    - A leftover branch from an already-MERGED (or closed) PR must NOT be
    //      appended to: its old commits would drag every previously-merged file
    //      into the next PR's diff. Only a branch with an OPEN PR is an append
    //      target; otherwise the branch is recreated from the current base head.
    //    - A new (or recreated) branch must be cut from the CURRENT remote head
    //      of the base branch, not the stale clone snapshot, so the PR diff
    //      contains ONLY the files pushed here.
    var ownerName = githubRepo.split('/')[0];
    var existingRef = await githubApi('GET', '/repos/' + githubRepo + '/git/ref/heads/' + encodeURIComponent(args.branch_name));
    var branchExists = !!(existingRef && existingRef.ok && existingRef.body && existingRef.body.object && existingRef.body.object.sha);
    var staleBranchRecreated = false;
    var openPrForBranch = null;
    if (branchExists) {
        var prOpenRes = await githubApi('GET', '/repos/' + githubRepo + '/pulls?state=open&head=' + encodeURIComponent(ownerName + ':' + args.branch_name));
        // FAIL CLOSED: a failed query is NOT the same as "no open PR". githubApi
        // never throws — on network/rate-limit failure it returns ok:false (or
        // just {error}). Treating that as "no open PR" would force-reset a
        // branch that may have a live open PR, dropping its prior commits from
        // the PR (and in the branchIsBase case could even rewind the base
        // branch). Abort before mutating anything.
        if (!(prOpenRes && prOpenRes.ok && Array.isArray(prOpenRes.body))) {
            return { success: false, error: 'Could not verify open PRs for branch "' + args.branch_name + '" (GitHub API error: ' + JSON.stringify((prOpenRes && (prOpenRes.body || prOpenRes.error)) || 'no response') + '). Aborting to avoid resetting a branch that may have an open PR. Retry shortly.' };
        }
        if (prOpenRes.body.length > 0) {
            openPrForBranch = prOpenRes.body[0];
        }
        // No open PR for this branch (its PR was merged or closed, or it never
        // had one) → treat as a fresh push: reset the branch onto the current
        // base head below.
        if (!openPrForBranch) {
            // Belt-and-braces: when branch_name === baseBranch the guard at the
            // top of wsPush verified an open PR exists — if it vanished between
            // the two queries (closed/merged in the window), abort rather than
            // ever force-resetting the base branch itself.
            if (branchIsBase) {
                return { success: false, error: 'The open PR for base-branch "' + args.branch_name + '" disappeared mid-push (merged or closed concurrently). Aborting: a base branch is never force-reset. Re-sync and retry.' };
            }
            staleBranchRecreated = true;
        }
    }

    // pr_title gate (deferred from the top of wsPush): if an OPEN PR already
    // exists for this branch we will APPEND to it and keep its current title, so
    // pr_title is optional. In every other case this push opens a new PR (or
    // reopens a closed one), which needs a title — require it now, BEFORE any
    // remote mutation, so a missing title never leaves an orphan branch/commit.
    var _previousPrNumber = null;
    var _previousPrMerged = false; // merged-mid-task: true when the stale branch's last PR was MERGED (vs merely closed)
    if (!openPrForBranch && !args.pr_title) {
        if (staleBranchRecreated) {
            // Security follow-up (review of #919 #8): this path FORCE-RESETS the
            // remote branch. A missing pr_title most likely means the agent
            // expected an append onto a live PR — never silently default the
            // title and proceed with the reset; hard-fail BEFORE any remote
            // mutation so the agent confirms the intent by passing pr_title.
            return { success: false, error: 'branch "' + args.branch_name + '" exists remotely but has no open PR (its previous PR was merged or closed); pushing would force-reset it onto the current "' + baseBranch + '" head and open a new PR. Pass pr_title (and confirm you intend to reset it) to recreate, or pick a new branch_name. Nothing was pushed.' };
        } else {
            return { success: false, error: 'pr_title is required: no open PR exists for branch "' + args.branch_name + '" to append to (' + (branchExists ? 'the branch exists but its PR was merged/closed' : 'the branch does not exist yet') + '), so this push opens a new PR.' };
        }
    }

    // Base for NEW branches (including recreated stale ones): the CURRENT remote
    // head of the base branch. NOTE: workspace file contents are still from the
    // (possibly stale) clone — a pushed file fully replaces the upstream version
    // (the existing full-file-replace semantic, kept on purpose). Conflicts are
    // caught twice: wsSyncWithRemote above (vs the cloned branch head) and the
    // baseAdvanced re-check below (vs the freshly resolved base head).
    var baseCommitSha = meta.head_sha;
    var baseTreeSha = meta.tree_sha;
    var baseAdvanced = false;
    var _baseOverrideWarning = null;
    if (!branchExists || staleBranchRecreated) {
        var baseRefRes = await githubApi('GET', '/repos/' + githubRepo + '/git/ref/heads/' + encodeURIComponent(baseBranch));
        var _baseRefOk = !!(baseRefRes && baseRefRes.ok && baseRefRes.body && baseRefRes.body.object && baseRefRes.body.object.sha);
        // The base branch does not EXIST on the remote (404 — deleted cloned
        // branch, or a bad explicit base_branch). A PERMANENT state, not a
        // transient API failure: falling back to the stale snapshot would
        // create the branch ref and then 422 on PR creation (invalid base),
        // leaving an orphan remote branch. Abort BEFORE any mutation — for
        // brand-new and recreated branches alike. Transient failures (no
        // status / non-404) keep the per-case handling below.
        if (!_baseRefOk && baseRefRes && baseRefRes.status === 404) {
            return { success: false, error: 'Base branch "' + baseBranch + '" does not exist on the remote' + (baseBranch === meta.branch ? ' (the cloned branch was deleted — after its PR merged?). Re-clone the workspace, or pass an explicit existing base_branch.' : '. Pass an existing base_branch.') };
        }
        // FAIL CLOSED for force-resets: recreating a stale branch on a base head
        // we could not resolve would force-push a commit built on the stale
        // clone snapshot — silently rewinding the branch. Only a brand-new
        // branch may fall back to the clone snapshot (old behavior, harmless:
        // the PR diff is computed against the merge-base either way).
        if (!_baseRefOk && staleBranchRecreated) {
            return { success: false, error: 'Could not resolve the current head of base branch "' + baseBranch + '" (GitHub API error) — aborting instead of force-resetting branch "' + args.branch_name + '" onto a stale snapshot. Retry shortly.' };
        }
        if (_baseRefOk && baseRefRes.body.object.sha !== meta.head_sha) {
            var _currentBaseSha = baseRefRes.body.object.sha;
            var baseCommitRes = await githubApi('GET', '/repos/' + githubRepo + '/git/commits/' + _currentBaseSha);
            if (baseCommitRes && baseCommitRes.ok && baseCommitRes.body && baseCommitRes.body.tree && baseCommitRes.body.tree.sha) {
                baseCommitSha = _currentBaseSha;
                baseTreeSha = baseCommitRes.body.tree.sha;
                baseAdvanced = true;
            } else if (staleBranchRecreated) {
                return { success: false, error: 'Could not resolve the tree of the current "' + baseBranch + '" head (GitHub API error) — aborting instead of force-resetting branch "' + args.branch_name + '" onto a stale snapshot. Retry shortly.' };
            }
            // New-branch-only fallback to the clone snapshot (old behavior).
        }
    } else {
        // APPEND path: base the new tree on the branch TIP's tree, not the clone
        // snapshot. With the snapshot, a scoped second push (args.files) — or any
        // append where a previously-pushed file is no longer dirty — built a tree
        // that silently REVERTED the earlier pushed files to base content at the
        // branch tip, removing them from the PR. The tip tree preserves them;
        // files pushed now still fully replace their tip versions.
        var _tipCommitRes = await githubApi('GET', '/repos/' + githubRepo + '/git/commits/' + existingRef.body.object.sha);
        if (!(_tipCommitRes && _tipCommitRes.ok && _tipCommitRes.body && _tipCommitRes.body.tree && _tipCommitRes.body.tree.sha)) {
            return { success: false, error: 'Could not resolve the tip tree of branch "' + args.branch_name + '" (GitHub API error) — aborting append. Retry shortly.' };
        }
        baseTreeSha = _tipCommitRes.body.tree.sha;
        // A file deleted+pushed in an EARLIER append stays dirty locally, but the
        // tip tree (now our base_tree) no longer contains its path — GitHub 422s a
        // sha:null entry for a path absent from base_tree, failing the whole push.
        // Drop delete entries already absent at the tip (the deletion is already
        // on the branch). Best-effort: if the tip tree can't be fetched or is
        // truncated, keep all entries (old behavior — the 422 is the rarer case).
        if (deletedFiles.length > 0) {
            var _tipTreeRes = await githubApi('GET', '/repos/' + githubRepo + '/git/trees/' + baseTreeSha + '?recursive=1');
            if (_tipTreeRes && _tipTreeRes.ok && _tipTreeRes.body && Array.isArray(_tipTreeRes.body.tree) && !_tipTreeRes.body.truncated) {
                var _tipPaths = {};
                _tipTreeRes.body.tree.forEach(function(e) { if (e.type === 'blob') _tipPaths[e.path] = true; });
                deletedFiles = deletedFiles.filter(function(f) { return !!_tipPaths[f.path]; });
                if (modifiedFiles.length === 0 && deletedFiles.length === 0) {
                    return { success: false, error: 'Nothing to commit — the only selected changes are deletions already present on the tip of branch "' + args.branch_name + '".' };
                }
                // Rebuild the commit set so post-push bookkeeping (pushed_pr/
                // pushed_shas stamping, ownership release, files_pushed and the
                // success message) covers ONLY entries actually in this commit.
                // Dropped deletes stay dirty ON PURPOSE: their deletion lives on
                // the PUSH branch tip, not on the CLONED branch — wsSyncWithRemote
                // clears the local delete record only once the cloned branch's
                // remote tree loses the path (i.e. the PR merges). Deleting the
                // record here would silently forget the deletion if the PR never
                // merges. Their earlier push already stamped pushed_pr/'::deleted::'
                // and released ownership, so skipping the stamp loop loses nothing.
                dirtyFiles = modifiedFiles.concat(deletedFiles);
            }
        }
    }

    // RE-CHECK conflicts against the freshly resolved base head when it differs
    // from what wsSyncWithRemote compared against (base advanced since clone-sync,
    // or args.base_branch targets a branch sync never looked at). Without this,
    // a dirty file changed upstream on the NEW base head would be full-file
    // replaced with stale local content, silently discarding the upstream change.
    if (baseAdvanced) {
        var _freshTreeRes = await githubApi('GET', '/repos/' + githubRepo + '/git/trees/' + baseTreeSha + '?recursive=1');
        if (!(_freshTreeRes && _freshTreeRes.ok && _freshTreeRes.body && Array.isArray(_freshTreeRes.body.tree))) {
            return { success: false, error: 'Could not fetch the current "' + baseBranch + '" tree to check for conflicts (GitHub API error) — aborting push. Retry shortly.' };
        }
        if (!_freshTreeRes.body.truncated) {
            var _freshTree = {};
            _freshTreeRes.body.tree.forEach(function(e) { if (e.type === 'blob') _freshTree[e.path] = e.sha; });
            var _newConflicts = [];
            dirtyFiles.forEach(function(f) {
                var _rs = _freshTree[f.path];
                // Mirrors wsSyncWithRemote step 4: remote has the file with a sha
                // that is neither our clone-time base nor something we pushed.
                if (_rs && (!f.sha || _rs !== f.sha) && (!f.pushed_shas || f.pushed_shas.indexOf(_rs) === -1)) {
                    _newConflicts.push(f.path);
                }
            });
            if (_newConflicts.length > 0) {
                // An EXPLICIT args.base_branch override ALWAYS trips baseAdvanced
                // (another branch's head never equals the cloned branch's head_sha)
                // and f.sha values are clone-branch base shas — a mismatch vs the
                // override base usually means the branches legitimately differ, not
                // that someone edited our files upstream. Full-file replace onto the
                // chosen base is exactly what such a push asks for: WARN instead of
                // aborting. The hard abort stays for a genuinely advanced cloned base.
                if (args.base_branch && args.base_branch !== meta.branch) {
                    _baseOverrideWarning = _newConflicts.length + ' file(s) differ between the cloned branch and base "' + baseBranch + '" and are fully replaced by this push: ' + _newConflicts.join(', ');
                } else {
                    return { success: false, error: 'Cannot push — ' + _newConflicts.length + ' file(s) changed upstream on "' + baseBranch + '" since the workspace was synced: ' + _newConflicts.join(', ') + '. Pull or discard first.', conflict_files: _newConflicts };
                }
            }
        }
        // (truncated recursive tree: repo too large for the check — proceed as before)
    }

    // 1. Create blobs for modified files (skip deleted)
    var blobShas = {};
    for (var i = 0; i < modifiedFiles.length; i++) {
        var f = modifiedFiles[i];
        if (f.content == null) {
            // Should be impossible (dirty files are always hydrated) — fail loudly
            // rather than silently pushing an empty blob over real remote content.
            return { success: false, error: 'Internal: dirty file has no content (un-hydrated stub): ' + f.path + '. Read or discard the file, then retry the push.' };
        }
        if (typeof f.content !== 'string') f.content = JSON.stringify(f.content, null, 2); // #5: coerced non-string content
        var isBinary = f.content.indexOf('::binary::') === 0;
        var blobContent = isBinary ? f.content.substring('::binary::'.length) : btoa(unescape(encodeURIComponent(f.content)));
        var blobRes = await githubApi('POST', '/repos/' + githubRepo + '/git/blobs', { content: blobContent, encoding: 'base64' });
        if (!blobRes.ok) return { success: false, error: 'Failed to create blob for ' + f.path + ': ' + JSON.stringify(blobRes.body) };
        blobShas[f.path] = blobRes.body.sha;
    }

    // 2. Create tree (modified files get new blobs, deleted files get sha:null to remove)
    var treeEntries = modifiedFiles.map(function(f) {
        return { path: f.path, mode: '100644', type: 'blob', sha: blobShas[f.path] };
    });
    deletedFiles.forEach(function(f) {
        treeEntries.push({ path: f.path, mode: '100644', type: 'blob', sha: null });
    });
    var treeRes = await githubApi('POST', '/repos/' + githubRepo + '/git/trees', { base_tree: baseTreeSha, tree: treeEntries });
    if (!treeRes.ok) return { success: false, error: 'Failed to create tree: ' + JSON.stringify(treeRes.body) + _wsWorkflowScopeHint(treeRes, treeEntries) };

    // 3. Determine the parent commit. Append on the branch tip ONLY when the
    //    branch still has an open PR (a previous push to the same PR). For a
    //    brand-new branch — or a stale branch being recreated because its PR
    //    was merged/closed — build on the current base head resolved above.
    var parentSha = (branchExists && !staleBranchRecreated) ? existingRef.body.object.sha : baseCommitSha;

    // Create commit on top of the chosen parent
    var commitRes = await githubApi('POST', '/repos/' + githubRepo + '/git/commits', {
        message: args.commit_message,
        tree: treeRes.body.sha,
        parents: [parentSha]
    });
    if (!commitRes.ok) return { success: false, error: 'Failed to create commit: ' + JSON.stringify(commitRes.body) + _wsWorkflowScopeHint(commitRes, treeEntries) };

    // 4. Create the branch ref (new branch) or fast-forward it (existing PR branch).
    //    force:false so a concurrent push to the same branch is NOT clobbered —
    //    GitHub rejects a non-fast-forward update and we ask the user to sync.
    if (branchExists && !staleBranchRecreated) {
        var updRes = await githubApi('PATCH', '/repos/' + githubRepo + '/git/refs/heads/' + encodeURIComponent(args.branch_name), {
            sha: commitRes.body.sha,
            force: false
        });
        if (!updRes.ok) {
            var _ffMsg = (updRes && updRes.body && /fast.?forward/i.test(JSON.stringify(updRes.body)))
                ? 'Branch "' + args.branch_name + '" moved on the remote since this workspace last synced (a concurrent push?). Pull/sync the branch and push again.'
                : 'Failed to update branch "' + args.branch_name + '": ' + JSON.stringify(updRes.body);
            return { success: false, error: _ffMsg };
        }
    } else if (staleBranchRecreated) {
        // The branch exists but its PR was merged/closed — reset it onto the new
        // commit (which sits on the current base head), discarding the old
        // already-merged commits so the next PR's diff is clean.
        var resetRes = await githubApi('PATCH', '/repos/' + githubRepo + '/git/refs/heads/' + encodeURIComponent(args.branch_name), {
            sha: commitRes.body.sha,
            force: true
        });
        if (!resetRes.ok) return { success: false, error: 'Failed to recreate stale branch "' + args.branch_name + '": ' + JSON.stringify(resetRes.body) };
    } else {
        var refRes = await githubApi('POST', '/repos/' + githubRepo + '/git/refs', {
            ref: 'refs/heads/' + args.branch_name,
            sha: commitRes.body.sha
        });
        if (!refRes.ok) return { success: false, error: 'Failed to create branch "' + args.branch_name + '": ' + JSON.stringify(refRes.body) };
    }

    // 5. Resolve the PR for this branch. An open PR (found in step 0) is reused
    //    as-is (append). Otherwise, if the only PR(s) are closed-but-never-merged,
    //    reopen and reuse one — safe now because the branch was reset onto the
    //    current base head, so the reopened PR shows only this push's diff.
    //    A MERGED PR is never reused: a fresh PR is opened instead.
    //    (Blindly POSTing when a closed PR exists for the head 422s.)
    var prUrl, prNumber, prReused = false;
    var existingPr = null;
    if (openPrForBranch) {
        existingPr = openPrForBranch;
    } else if (branchExists) {
        var listRes = await githubApi('GET', '/repos/' + githubRepo + '/pulls?state=all&head=' + encodeURIComponent(ownerName + ':' + args.branch_name));
        if (listRes && listRes.ok && Array.isArray(listRes.body) && listRes.body.length > 0) {
            // Most recent PR for this head (GitHub lists newest first) — the one
            // whose merge/close made the branch stale. Surfaced as previous_pr_number.
            _previousPrNumber = listRes.body[0].number || null;
            _previousPrMerged = !!listRes.body[0].merged_at;
            var _openPr = null, _reopenable = null;
            for (var _i = 0; _i < listRes.body.length; _i++) {
                var _candidate = listRes.body[_i];
                if (_candidate.state === 'open') { _openPr = _candidate; break; }
                // closed but never merged → can be reopened and reused
                if (!_candidate.merged_at && !_reopenable) _reopenable = _candidate;
            }
            if (_openPr) {
                existingPr = _openPr;
            } else if (_reopenable) {
                var reopenRes = await githubApi('PATCH', '/repos/' + githubRepo + '/pulls/' + _reopenable.number, { state: 'open' });
                if (reopenRes && reopenRes.ok) existingPr = reopenRes.body;
            }
        }
    }
    if (existingPr) {
        prReused = true;
        prNumber = existingPr.number;
        prUrl = existingPr.html_url;
        // Refresh the PR title ONLY when a pr_title was passed (it is optional when
        // appending to an existing open PR) and the body ONLY when a non-empty body
        // was passed — otherwise we'd wipe the existing PR title/description on append.
        // A pr_title DEFAULTED from the commit message (#8) must not clobber a
        // reopened PR's real title either.
        var _prPatch = {};
        if (typeof args.pr_title === 'string' && args.pr_title !== '') _prPatch.title = args.pr_title;
        if (typeof args.pr_body === 'string' && args.pr_body !== '') _prPatch.body = args.pr_body;
        if (Object.keys(_prPatch).length > 0) {
            await githubApi('PATCH', '/repos/' + githubRepo + '/pulls/' + prNumber, _prPatch);
        }
    } else {
        // A brand-new PR must never ship with an empty description. pr_body is
        // optional when appending to an open PR, so a push that EXPECTED to
        // append (but lands here because the branch was stale — its PR was
        // merged/closed — and a fresh PR is opened instead) would otherwise
        // create a PR with no body. Fall back to the commit message.
        var _newPrBody = (typeof args.pr_body === 'string' && args.pr_body !== '') ? args.pr_body : args.commit_message;
        var prRes = await githubApi('POST', '/repos/' + githubRepo + '/pulls', {
            title: args.pr_title,
            body: _newPrBody,
            head: args.branch_name,
            base: baseBranch
        });
        if (!prRes.ok) return { success: false, error: 'Failed to create PR: ' + JSON.stringify(prRes.body) };
        prUrl = prRes.body.html_url;
        prNumber = prRes.body.number;
    }
    // 6. Track PR on dirty files and in workspace meta — files stay dirty locally,
    //    but cross-chat ownership is released since the work has been published to a PR.
    //    Without this, the pusher's chat would keep blocking other chats from editing
    //    the same files until sync replaces them with merged remote content.
    //    From here on the PR EXISTS on GitHub (created or reused above), so a failure
    //    in this LOCAL bookkeeping (IndexedDB quota, per-file writes, meta save) must
    //    NOT flip the result to success:false — that would hide a real PR from the
    //    caller and the sidebar. Persist what we can and report a warning instead.
    //    Errors BEFORE this point (blob/tree/commit/branch/PR creation) still fail
    //    the push normally — they return above and never reach this try.
    // prInfo is tracked both on each dirty file (pushed_pr) and durably in
    // workspace meta.prs. Include the PR title so OTHER chats — which surface
    // this PR only via the meta.prs fallback in renderVersionSidebar, not the
    // per-chat message scan — display the real title instead of the branch name.
    // pr_title is optional on an append push, so fall back to the reused PR's
    // live title; the tracked-entry update below preserves a prior title too.
    var _prInfoTitle = (typeof args.pr_title === 'string' && args.pr_title !== '') ? args.pr_title
        : ((prReused && existingPr && existingPr.title) ? existingPr.title : '');
    var prInfo = { url: prUrl, number: prNumber, branch: args.branch_name, title: _prInfoTitle, chatId: chatId || null };
    // Timestamps for the header PR list's age split (PRs idle > 7 days go
    // under "View more", 040-tools-settings.js): pushed_at = this push;
    // created_at = GitHub's PR creation time (reused / newly created PR),
    // else now for a brand-new PR. The tracked-entry update keeps a prior one.
    prInfo.pushed_at = new Date().toISOString();
    var _prCreatedAt = existingPr ? existingPr.created_at
        : ((typeof prRes !== 'undefined' && prRes && prRes.body && prRes.body.created_at) || prInfo.pushed_at);
    if (_prCreatedAt) prInfo.created_at = String(_prCreatedAt);
    // Base branch of the PR, stored for the PR view header (head -> base).
    var _prInfoBase = (prReused && existingPr && existingPr.base && existingPr.base.ref) ? existingPr.base.ref : baseBranch;
    if (_prInfoBase) prInfo.base = String(_prInfoBase);
    // PR description for the sidebar PR modal (capped; append pushes without
    // pr_body keep the tracked body below).
    var _prInfoBody = (typeof args.pr_body === 'string' && args.pr_body !== '') ? args.pr_body
        : ((!prReused && typeof _newPrBody === 'string') ? _newPrBody : '');
    if (_prInfoBody) prInfo.body = String(_prInfoBody).slice(0, 20000);
    // Durable parent attribution: when the pusher is a SUB-AGENT chat, its
    // chat row and registry record are reaped ~1h after it settles
    // (SUBAGENT_TOMBSTONE_TTL_MS, src/js/core/097-sub-agent-registry.js) —
    // orphaning the chatId stamp above. Also stamp the ROOT parent chat id
    // so the sidebar's meta.prs fallback (renderVersionSidebar,
    // src/js/ui/120-ui-utils.js) keeps attributing the PR card to the parent
    // chat after the sub is GC'd. root_chat_id resolves the ROOT of the
    // spawn tree even for nested subs — _wsRootChatId (this file, ~L2370)
    // reads the registry record's root_chat_id with a capped parent walk for
    // legacy records, and resolves to chatId itself for a non-sub pusher
    // (in which case we skip the stamp: chatId already attributes it).
    var _pushRootChatId = _wsRootChatId(chatId);
    if (chatId && _pushRootChatId && _pushRootChatId !== chatId) prInfo.root_chat_id = _pushRootChatId;
    // Per-file ownership attribution for the push RESULT (same fields + helpers
    // as wsStatus: last_modified_by_chat_id/_title/_at/_ago, pushed_pr, message).
    // Captured HERE — after the commit set is final and the target PR is known,
    // but BEFORE the stamp loop below overwrites pushed_pr and releases the
    // last_modified_by_* stamps — so the result says to WHOM each committed file
    // belonged. Also collects prominent cross_chat_warnings (mirroring the
    // ls/grep/diff style) when a committed file (a) was edited by a DIFFERENT
    // chat, or (b) was already pushed to a DIFFERENT PR/branch (its changes
    // belong to that other chat's PR — the "unscoped push swept in another
    // chat's already-pushed files" incident). Warnings only, never a block:
    // pushing another chat's work can be intentional.
    var _pushCrossChatWarnings = [];
    var _pushedFileOwnership = dirtyFiles.map(function(f) {
        var entry = { path: f.path, isNew: !f.sha && !f.deleted, isDeleted: !!f.deleted, pushed_pr: f.pushed_pr || null };
        if (f.last_modified_by_chat_id) {
            entry.last_modified_by_chat_id = f.last_modified_by_chat_id;
            entry.last_modified_by_chat_title = f.last_modified_by_chat_title || null;
            entry.last_modified_at = f.last_modified_at || null;
            entry.last_modified_ago = _wsFormatAgo(f.last_modified_at);
            var _pOwn = _wsForeignOwnership(f, chatId);
            if (_pOwn) {
                entry.foreign_chat = true;
                entry.other_chat_running = _pOwn.other_chat_running;
                entry.message = 'Edited by another chat "' + (entry.last_modified_by_chat_title || '(untitled chat)') + '" (' + entry.last_modified_by_chat_id + ')' + (entry.last_modified_ago ? ' \u2014 last edited ' + entry.last_modified_ago : '') + '.';
                _pushCrossChatWarnings.push({
                    path: f.path,
                    owner_chat_id: entry.last_modified_by_chat_id,
                    owner_chat_title: entry.last_modified_by_chat_title,
                    message: '\u26a0 "' + f.path + '" was committed to PR #' + prNumber + ' but its uncommitted changes belong to another chat "' + (entry.last_modified_by_chat_title || '(untitled chat)') + '" (' + entry.last_modified_by_chat_id + ')' + (entry.last_modified_ago ? ' \u2014 last edited ' + entry.last_modified_ago : '') + '. If that was unintended, revert it with a follow-up commit and scope future pushes with files:[...].'
                });
            } else {
                entry.message = 'Edited by this chat (chat/agent ' + f.last_modified_by_chat_id + ')' + (entry.last_modified_ago ? ' (' + entry.last_modified_ago + ')' : '') + '.';
            }
        } else if (f.pushed_pr) {
            entry.message = 'No ownership stamp \u2014 released by an earlier push to PR #' + f.pushed_pr.number + (f.pushed_pr.chatId ? ' by chat ' + f.pushed_pr.chatId : '') + '.';
        } else {
            entry.message = 'No recorded owner (the editing chat was not recorded for this file).';
        }
        var _prevPr = f.pushed_pr;
        // #1079: a stamp kept only as merge evidence (pushed_pr_merged) is not
        // a competing open PR — no warning.
        if (_prevPr && !f.pushed_pr_merged && (_prevPr.number !== prNumber || _prevPr.branch !== args.branch_name)) {
            _pushCrossChatWarnings.push({
                path: f.path,
                other_pr_number: _prevPr.number || null,
                other_pr_branch: _prevPr.branch || null,
                other_pr_url: _prevPr.url || null,
                other_pr_chat_id: _prevPr.chatId || null,
                message: '\u26a0 "' + f.path + '" already belongs to a different PR #' + _prevPr.number + ' (branch "' + _prevPr.branch + '"' + (_prevPr.chatId ? ', pushed by chat ' + _prevPr.chatId : '') + ') \u2014 its changes were now also committed to PR #' + prNumber + '. If that was unintended, revert it here with a follow-up commit and let PR #' + _prevPr.number + ' carry it.'
            });
        }
        return entry;
    });
    var _postPrWarning = null;
    try {
        // Durable per-file diff snapshots for this PR: the pre-merge base and
        // the pushed content are stored as content-addressed blobs and
        // referenced from the meta.prs entry ({path, old_sha, new_sha,
        // deleted, is_new}). After the PR merges (and a fork workspace is
        // auto-deleted / the base syncs past the merge), the sidebar uses
        // these to badge the file MERGED and show the ORIGINAL edited diff
        // instead of resolving against the live workspace. Best-effort: a
        // failed snapshot never fails the push bookkeeping.
        var _prFiles = [];
        for (var k = 0; k < dirtyFiles.length; k++) {
            // #1079: stamp ONLY rows actually in this commit (a blob was
            // created for it, or it is a tree deletion).
            if (!blobShas[dirtyFiles[k].path] && !dirtyFiles[k].deleted) continue;
            dirtyFiles[k].pushed_pr = prInfo;
            // The row now matches what was pushed (and the new PR is open).
            dirtyFiles[k].changed_since_push = null;
            dirtyFiles[k].pushed_pr_merged = null;
            // Preserve the pushing chat for DISPLAY (workspace dropdown chat chip)
            // before the blocking ownership stamp is released below. An append push
            // from a chat that didn't re-edit keeps the earlier pushed_by stamp.
            if (dirtyFiles[k].last_modified_by_chat_id) {
                dirtyFiles[k].pushed_by_chat_id = dirtyFiles[k].last_modified_by_chat_id;
                dirtyFiles[k].pushed_by_chat_title = dirtyFiles[k].last_modified_by_chat_title || null;
            } else if (chatId && !dirtyFiles[k].pushed_by_chat_id) {
                // No editor stamp on this file and no earlier pushed_by stamp — attribute
                // the push to the pusher's chat so meta.prs / the display chip aren't left
                // blank. (An append push that already carries an earlier pushed_by stamp
                // keeps it — the !pushed_by_chat_id guard preserves that semantic.)
                dirtyFiles[k].pushed_by_chat_id = chatId;
                dirtyFiles[k].pushed_by_chat_title = chatTitle || null;
            }
            // Track pushed blob shas so sync can distinguish "my PR merged" from "someone else changed it"
            // For deleted files, track '::deleted::' sentinel since no blob is created
            // Copy before appending: _pushSnap is shallow and its CAS fingerprint
            // must keep the pre-push array, not observe our new stamp.
            dirtyFiles[k].pushed_shas = Array.isArray(dirtyFiles[k].pushed_shas) ? dirtyFiles[k].pushed_shas.slice() : [];
            var _pushSha = blobShas[dirtyFiles[k].path] || (dirtyFiles[k].deleted ? '::deleted::' : null);
            if (_pushSha && dirtyFiles[k].pushed_shas.indexOf(_pushSha) === -1) {
                dirtyFiles[k].pushed_shas.push(_pushSha);
                // Keep only the last 20 pushed shas — older ones are unlikely to match
                if (dirtyFiles[k].pushed_shas.length > 20) dirtyFiles[k].pushed_shas = dirtyFiles[k].pushed_shas.slice(-20);
            }
            // Release cross-chat ownership now that the work is in a PR (incl.
            // the force-takeover marker — the PR is now the review artifact)
            dirtyFiles[k].last_modified_by_chat_id = null;
            dirtyFiles[k].last_modified_by_chat_title = null;
            dirtyFiles[k].last_modified_at = null;
            dirtyFiles[k].force_taken_from = null;
            // H7: CAS against the pre-push snapshot. On a conflict the row was
            // edited / discarded / deleted mid-push: keep the CURRENT row (its
            // new content + ownership stay dirty) and retry once adding ONLY
            // pushed_pr / pushed_shas so a later sync still recognises the
            // pushed sha as our merged work.
            var _pwCas;
            try { _pwCas = await _wsCasWrite(wk, dirtyFiles[k].path, _pushSnap[dirtyFiles[k].path] || null, dirtyFiles[k]); } catch (e) { _pwCas = { ok: false, error: e && e.message }; }
            if (!(_pwCas && _pwCas.ok)) {
                var _cur = _pwCas && _pwCas.conflict ? _pwCas.current : null;
                var _chg = { path: dirtyFiles[k].path, reason: !_pwCas || !_pwCas.conflict ? 'write_failed' : (!_cur ? 'removed' : (_cur.dirty ? 'edited' : 'discarded')), stamped: false };
                // Bounded retry: a single lost CAS used to drop the pushed_shas
                // stamp for good, so a later sync could no longer recognise the
                // merged blob as our work (stale base + false conflict).
                for (var _try = 0; _try < 3 && _cur && _cur.dirty && !_chg.stamped; _try++) {
                    var _curSnap = Object.assign({}, _cur);
                    var _stamped = Object.assign({}, _cur);
                    _stamped.pushed_pr = prInfo;
                    _stamped.pushed_pr_merged = null;
                    // Edited mid-push: the current content is NOT what was pushed.
                    _stamped.changed_since_push = true;
                    var _shas = Array.isArray(_cur.pushed_shas) ? _cur.pushed_shas.slice() : [];
                    if (_pushSha && _shas.indexOf(_pushSha) === -1) _shas.push(_pushSha);
                    if (_shas.length > 20) _shas = _shas.slice(-20);
                    _stamped.pushed_shas = _shas.length ? _shas : null;
                    var _rc;
                    try { _rc = await _wsCasWrite(wk, dirtyFiles[k].path, _curSnap, _stamped); } catch (e) { _rc = null; }
                    _chg.stamped = !!(_rc && _rc.ok);
                    if (!_chg.stamped) _cur = (_rc && _rc.conflict) ? _rc.current : null;
                }
                _changedDuringPush.push(_chg);
            }
            // Snapshot old/new content for the durable PR diff (see _prFiles
            // above). old_sha reuses the row's base sha when present — its blob
            // is already durable via setWorkspaceFile; new content is keyed by
            // the GitHub blob sha computed for this push. Blob puts are
            // idempotent (content-addressed).
            try {
                var _snapOldSha = null, _snapNewSha = null;
                if (dirtyFiles[k].original_content != null) {
                    _snapOldSha = dirtyFiles[k].sha || await computeGitBlobSha(dirtyFiles[k].original_content);
                    await putWorkspaceBlob(_snapOldSha, dirtyFiles[k].original_content);
                }
                if (!dirtyFiles[k].deleted && dirtyFiles[k].content != null) {
                    _snapNewSha = blobShas[dirtyFiles[k].path] || await computeGitBlobSha(dirtyFiles[k].content);
                    await putWorkspaceBlob(_snapNewSha, dirtyFiles[k].content);
                }
                var _pfEntry = { path: dirtyFiles[k].path, old_sha: _snapOldSha, new_sha: _snapNewSha, deleted: !!dirtyFiles[k].deleted, is_new: dirtyFiles[k].original_content == null };
                var _pfCounts = _wsPrFileLineCounts(dirtyFiles[k].original_content, dirtyFiles[k].deleted ? '' : dirtyFiles[k].content);
                if (_pfCounts) { _pfEntry.adds = _pfCounts.adds; _pfEntry.dels = _pfCounts.dels; }
                _prFiles.push(_pfEntry);
            } catch (_snapErr) { /* snapshot is best-effort */ }
        }
        // Attach AFTER the stamp loop: pushed_pr references the same prInfo
        // object, but the rows were persisted above without the files array —
        // keeping per-file rows light (blobs + meta.prs carry the snapshots).
        if (_prFiles.length) prInfo.files = _prFiles;

        // #1079: a recreated (force-reset) branch no longer carries the
        // earlier pushes' commits, so rows stamped for this branch/PR that are
        // NOT in this commit must lose the stamp (their badge would lie).
        if (staleBranchRecreated) {
            try {
                var _inCommit = {};
                dirtyFiles.forEach(function(f) { _inCommit[f.path] = true; });
                var _allRows = await getAllWorkspaceFiles(wk);
                for (var _sr = 0; _sr < _allRows.length; _sr++) {
                    var _row = _allRows[_sr];
                    var _rp = _row && _row.pushed_pr;
                    if (!_rp || _inCommit[_row.path]) continue;
                    if (_rp.branch !== args.branch_name && _rp.number !== prNumber) continue;
                    // Previous PR MERGED: its content may not have reached this
                    // workspace's base yet — keep the merge evidence (pushed_shas /
                    // '::deleted::' / pushed_pr for the 3-way path) and only hide
                    // the badge. Closed unmerged: nothing landed, drop the stamps.
                    var _rowNext = _previousPrMerged
                        ? Object.assign({}, _row, { pushed_pr_merged: true })
                        : Object.assign({}, _row, { pushed_pr: null, pushed_shas: null, changed_since_push: null, pushed_pr_merged: null });
                    try { await _wsCasWrite(wk, _row.path, _row, _rowNext); } catch (e) { /* best-effort */ }
                }
            } catch (e) { /* best-effort */ }
        }

        // Add (or refresh) the PR in the workspace meta prs list. When we appended to an
        // existing PR branch we update the tracked entry instead of pushing a duplicate.
        // The entry now carries a title (see prInfo above) so other chats show the real
        // PR name via the sidebar fallback, not the branch name.
        if (!meta.prs) meta.prs = [];
        var _trackedIdx = -1;
        for (var _p = 0; _p < meta.prs.length; _p++) {
            if (meta.prs[_p] && (meta.prs[_p].number === prNumber || meta.prs[_p].branch === args.branch_name)) { _trackedIdx = _p; break; }
        }
        if (_trackedIdx >= 0) {
            // Append push without a pr_title: keep the previously tracked title
            // instead of wiping it (mirrors getPushedPRsForChat's message scan).
            if (!prInfo.title && meta.prs[_trackedIdx] && meta.prs[_trackedIdx].title) prInfo.title = meta.prs[_trackedIdx].title;
            if (!prInfo.body && meta.prs[_trackedIdx] && meta.prs[_trackedIdx].body) prInfo.body = meta.prs[_trackedIdx].body;
            if (meta.prs[_trackedIdx] && meta.prs[_trackedIdx].created_at && meta.prs[_trackedIdx].number === prNumber) prInfo.created_at = meta.prs[_trackedIdx].created_at;
            // Likewise keep a previously stamped root_chat_id when THIS push
            // couldn't resolve one (e.g. the parent itself appends to a PR its
            // sub opened, or the sub's registry record is already GC'd). The
            // stamp only ever names the ROOT chat that spawned the original
            // pusher — it never widens visibility to unrelated chats.
            if (!prInfo.root_chat_id && meta.prs[_trackedIdx] && meta.prs[_trackedIdx].root_chat_id) prInfo.root_chat_id = meta.prs[_trackedIdx].root_chat_id;
            // Cumulative snapshot set on append pushes: keep prior per-file
            // snapshots for paths NOT in this commit (a scoped args.files push
            // would otherwise drop earlier files from the PR's diff record);
            // paths pushed again are replaced by their latest snapshot.
            // Not after a force-reset: the earlier files are no longer in the PR.
            var _prevPrFiles = staleBranchRecreated ? null : (meta.prs[_trackedIdx] && meta.prs[_trackedIdx].files);
            if (Array.isArray(_prevPrFiles) && _prevPrFiles.length) {
                var _nowPaths = {};
                (prInfo.files || []).forEach(function(pf) { if (pf) _nowPaths[pf.path] = true; });
                prInfo.files = _prevPrFiles.filter(function(pf) { return pf && !_nowPaths[pf.path]; }).concat(prInfo.files || []);
            }
            meta.prs[_trackedIdx] = prInfo;
        } else {
            meta.prs.push(prInfo);
        }
        await setWorkspaceMeta(meta);
    } catch (_postErr) {
        _postPrWarning = 'PR ' + (prReused ? 'updated' : 'created') + ' but local workspace state update failed: '
            + (_postErr && _postErr.message ? _postErr.message : String(_postErr));
    }

    // Context refresh + panel notification are also post-PR bookkeeping — never
    // let them fail the push either.
    try {
        AgentEvents.emit('workspaceMutated', { action: 'push', repo: wk, branch: args.branch_name });
    } catch (_notifyErr) {
        var _notifyMsg = 'workspace UI refresh failed: ' + (_notifyErr && _notifyErr.message ? _notifyErr.message : String(_notifyErr));
        _postPrWarning = _postPrWarning ? (_postPrWarning + '; also: ' + _notifyMsg)
            : ('PR ' + (prReused ? 'updated' : 'created') + ' but ' + _notifyMsg);
    }
    return {
        success: true,
        workspace: wk,
        pr_url: prUrl,
        pr_number: prNumber,
        files_pushed: dirtyFiles.length,
        files_skipped: _filesSkipped,
        files_skipped_paths: _filesSkippedPaths.length ? _filesSkippedPaths : undefined,
        files_ignored_clean: _filesIgnoredClean.length ? _filesIgnoredClean : undefined,
        files: _pushedFileOwnership,
        cross_chat_warnings: _pushCrossChatWarnings.length ? _pushCrossChatWarnings : undefined,
        excluded_foreign_files: _excludedForeign.length ? _excludedForeign : undefined,
        branch: args.branch_name,
        base_branch: (prReused && existingPr && existingPr.base && existingPr.base.ref) ? existingPr.base.ref : baseBranch,
        pr_reused: prReused,
        stale_branch_recreated: staleBranchRecreated,
        previous_pr_number: _previousPrNumber || undefined,
        previous_pr_merged: _previousPrNumber ? _previousPrMerged : undefined,
        base_advanced: baseAdvanced,
        base_override_warning: _baseOverrideWarning || undefined,
        warning: _postPrWarning || undefined,
        changed_during_push: _changedDuringPush.length ? _changedDuringPush : undefined,
        message: (prReused
            ? ('Added a commit (' + dirtyFiles.length + ' file(s)) to existing PR #' + prNumber + (_filesSkipped ? '; ' + _filesSkipped + ' other dirty file(s) left out per args.files' : ''))
            : ('Opened PR #' + prNumber + ' with ' + dirtyFiles.length + ' file(s)' + (_filesSkipped ? '; ' + _filesSkipped + ' other dirty file(s) left out per args.files' : '')))
            + (_filesSkippedPaths.length ? (' (skipped: ' + _filesSkippedPaths.map(function(s) { return s.path; }).join(', ') + ')') : '')
            + (_filesIgnoredClean.length ? ('; ' + _filesIgnoredClean.length + ' requested file(s) were clean and ignored: ' + _filesIgnoredClean.join(', ')) : '')
            + (staleBranchRecreated ? (' \u26a0 Stale branch recreated: the branch had no open PR' + (_previousPrNumber ? ' (its previous PR #' + _previousPrNumber + ' was ' + (_previousPrMerged ? 'merged' : 'closed') + ' mid-task)' : '') + ', it was reset onto the current base head and ' + (prReused ? 'closed PR #' + prNumber + ' was reopened' : 'a new PR was opened') + '; this PR contains only the files pushed now') : '')
            + (_excludedForeign.length ? ('; ' + _excludedForeign.length + ' foreign in-progress file(s) excluded from the commit — see excluded_foreign_files') : '')
            + (_pushCrossChatWarnings.length ? ('; \u26a0 ' + _pushCrossChatWarnings.length + ' cross-chat warning(s) — committed file(s) belonging to another chat or another PR, see cross_chat_warnings') : '')
            + (_changedDuringPush.length ? ('; \u26a0 ' + _changedDuringPush.length + ' file(s) changed locally during the push and were kept as-is (the newer edits are not in this commit) — see changed_during_push') : '')
    };
}

// Default workspace path the built extension lives at. Deploys to the
// connected folder ROOT are restricted to this path ONLY — any other
// srcPath (including the icons source below) is only honored when a
// destSubdir is given.
// This keeps the protection that previously came from hardcoding the path:
// an arbitrary prefix can never spray files across the deploy folder root.
var DEPLOY_PATH = 'dist/extension';
// Icons deploy straight from source (workspace read/write corrupts binary
// blobs). NOT root-whitelisted: icons must be deployed with an explicit
// dest subfolder (e.g. dest: 'icons'), enforced by the refusal in wsDeploy.
var DEPLOY_ICONS_PATH = 'src/platform/extension/icons';
// Files the ROOT deploy is allowed to garbage-collect when they disappear
// from the workspace. Mirrors the output set of the extension_build skill
// tool (bundles, html shells, platform files) — KEEP IN SYNC with
// skills/extension-dev/build.js outputFiles/extFiles. Anything else at the
// folder root is presumed user-owned and is never deleted.
var DEPLOY_ROOT_MANAGED = ['app.html', 'app.js', 'app.css', 'sw-bundle.js', 'theme-init.js', 'view-init.js', 'manifest.json', 'background.js', 'content-script.js', 'rules.json', 'sandbox.html', 'widget-sandbox.html', 'file-download.html', 'file-download.js', 'offscreen.html', 'offscreen-helper.js', 'test-run-policy.js'];

// Deploy workspace files to the connected disk folder.
// srcPath: workspace path prefix to deploy (default DEPLOY_PATH). destSubdir:
// optional subfolder inside the deploy dir to write into (e.g. 'icons').
// Performance: createWritable()/close() is expensive in Chrome (~100ms+ per
// file: swap file + safe-write). So files whose on-disk content already
// matches are SKIPPED (cheap getFile()+compare), and the remaining writes
// run in PARALLEL. A no-op deploy returns files_written: 0 with the skip
// count in files_skipped — callers gating on success should use the sum.
function wsDeployIncludes(rel, opts) {
    var o = opts || {}, ext = typeof o.ext === 'string' ? o.ext : '';
    if (o.flat && rel.indexOf('/') >= 0) return false;
    return !ext || (rel.length > ext.length && rel.slice(-ext.length) === ext);
}

// Order-preserving Promise.allSettled over fn(items[i]) with at most `limit`
// calls in flight (a throwing fn yields a 'rejected' outcome, never aborts).
var WS_DEPLOY_CONCURRENCY = 4;
async function _wsDeployAllSettledLimit(items, limit, fn) {
    var list = Array.isArray(items) ? items : [];
    var n = Math.max(1, Math.floor(limit) || 1);
    var out = new Array(list.length);
    var next = 0;
    async function worker() {
        while (next < list.length) {
            var i = next++;
            try { out[i] = { status: 'fulfilled', value: await fn(list[i], i) }; }
            catch (e) { out[i] = { status: 'rejected', reason: e }; }
        }
    }
    var workers = [];
    for (var w = 0; w < Math.min(n, list.length); w++) workers.push(worker());
    await Promise.all(workers);
    return out;
}

// opts (optional): { ext: '.json' } deploys only files with that suffix; { flat: true } only
// top-level files of srcPath (the node build's readdirSync parity, e.g. src/locales/*.json).
async function wsDeploy(wk, srcPath, destSubdir, opts) {
    var handle = await getDeployDirHandle();
    if (!handle) {
        // TB-4: null means no stored folder OR a stored one whose readwrite
        // grant lapsed ('prompt'/'denied'): name the Settings button that fixes it.
        var _ds = null;
        try { _ds = typeof getDeployDirStatus === 'function' ? await getDeployDirStatus() : null; } catch (e) { _ds = null; }
        if (_ds && (_ds.state === 'prompt' || _ds.state === 'denied')) return { success: false, error: 'Deploy folder "' + (_ds.name || '?') + '" is connected, but its readwrite access lapsed. Go to Settings > GitHub > Grant access.' };
        return { success: false, error: 'No deploy folder connected. Go to Settings > GitHub > Connect Folder.' };
    }
    // S0B3-01: never write into (or prune) a folder that does not look like an
    // AppAgent build unless the user confirmed that folder when connecting it.
    var _di = {}, _id = typeof checkDeployDirIdentity === 'function' ? await checkDeployDirIdentity(handle, _di) : 'unknown';
    if (_id === 'foreign' && !(await getSetting('deployDirForeignOk'))) return { success: false, error: 'Deploy folder does not look like an AppAgent build (manifest "' + (_di.name || '?') + '"). Reconnect it in Settings > GitHub.' };
    // R-C4d #1: an EMPTY folder is ours to fill — persist that consent BEFORE
    // the first write: the build's icons/ deploy leaves it non-empty without a
    // manifest, so the root deploy's re-check reads 'foreign'. Also covers
    // handles connected before empty folders were consented at connect time.
    // A failed persist fails closed (the next check refuses).
    if (_id === 'empty') await setSetting('deployDirForeignOk', true);

    var files = await getAllWorkspaceFiles(wk);
    if (files.length === 0) return { success: false, error: 'No files in workspace. Clone first.' };
    var srcNorm = (srcPath || DEPLOY_PATH).replace(/\/+$/, '');
    var prefix = srcNorm + '/';
    var dest = (destSubdir || '').replace(/^\/+|\/+$/g, '');
    // srcPath whitelist: deploys to the folder ROOT (no destSubdir) are only
    // allowed from DEPLOY_PATH. Any other prefix (including icons) must target
    // an explicit dest subfolder — a root icons deploy would spray PNGs at the
    // folder root AND trigger the root stale-GC below to delete every
    // DEPLOY_ROOT_MANAGED file (none of them are in an icons-only target set).
    if (!dest && srcNorm !== DEPLOY_PATH) {
        return { success: false, error: 'Refusing to deploy "' + srcNorm + '" to the deploy folder root. Only "' + DEPLOY_PATH + '" may deploy to the root; pass dest to write any other path into a subfolder (e.g. dest: "icons" for "' + DEPLOY_ICONS_PATH + '").' };
    }
    // Lazy clone: hydrate any stubs under the deploy path before writing to disk
    var hydrateFailed = [];
    try {
        var _dHyd = await wsHydrate(wk, function(p) { return p.indexOf(prefix) === 0; });
        if (_dHyd && _dHyd.failed && _dHyd.failed.length) hydrateFailed = _dHyd.failed;
        if (_dHyd && _dHyd.hydrated > 0) files = await getAllWorkspaceFiles(wk);
    } catch (e) { hydrateFailed.push('(hydrate error: ' + (e && e.message ? e.message : String(e)) + ')'); }

    // Collect deploy targets
    var targets = [];
    for (var i = 0; i < files.length; i++) {
        var f = files[i];
        if (f.deleted) continue; // Skip deleted files
        if (f.path.indexOf(prefix) !== 0) continue;
        if (f.content == null) continue; // stub that failed hydration
        var rel = f.path.substring(prefix.length);
        if (!rel) continue;
        if (!wsDeployIncludes(rel, opts)) continue;
        targets.push({ outPath: dest ? dest + '/' + rel : rel, content: f.content });
    }

    // A deploy matching nothing is almost always a typo'd/renamed srcPath or
    // a failed hydration — never let it silently no-op as a success.
    if (targets.length === 0) {
        var _zeroMsg = 'No deployable files found under "' + prefix + '"' + (hydrateFailed.length ? ' (' + hydrateFailed.length + ' file(s) failed hydration)' : '') + '.';
        return {
            success: false,
            error: _zeroMsg + (srcPath ? ' Check the path (renamed/typo?) and retry.' : ' Run a build first so ' + DEPLOY_PATH + ' exists.'),
            hydrate_failed: hydrateFailed.length ? hydrateFailed : undefined
        };
    }

    // Directory handle cache (promise-memoized so parallel writes don't race
    // on creating the same directory).
    var dirPromises = { '': Promise.resolve(handle) };
    function getDir(rel) {
        if (dirPromises[rel] !== undefined) return dirPromises[rel];
        var idx = rel.lastIndexOf('/');
        var parentRel = idx >= 0 ? rel.substring(0, idx) : '';
        var name = idx >= 0 ? rel.substring(idx + 1) : rel;
        dirPromises[rel] = getDir(parentRel).then(function(d) { return d.getDirectoryHandle(name, { create: true }); });
        return dirPromises[rel];
    }

    async function writeOne(t) {
        var parts = t.outPath.split('/');
        var dirHandle = await getDir(parts.slice(0, -1).join('/'));
        var fileName = parts[parts.length - 1];
        var isBinary = t.content.indexOf('::binary::') === 0;
        var bytes = null;
        if (isBinary) {
            var binStr = atob(t.content.substring('::binary::'.length));
            bytes = new Uint8Array(binStr.length);
            for (var b = 0; b < binStr.length; b++) bytes[b] = binStr.charCodeAt(b);
        }

        // Skip when the on-disk content is already identical — reading is far
        // cheaper than Chrome's safe-write cycle.
        try {
            var existingFh = await dirHandle.getFileHandle(fileName);
            var existing = await existingFh.getFile();
            if (isBinary) {
                if (existing.size === bytes.length) {
                    var old = new Uint8Array(await existing.arrayBuffer());
                    var same = true;
                    for (var c = 0; c < old.length; c++) { if (old[c] !== bytes[c]) { same = false; break; } }
                    if (same) return 'skipped';
                }
            } else {
                if (existing.size === new Blob([t.content]).size && (await existing.text()) === t.content) return 'skipped';
            }
        } catch (e) { /* file doesn't exist yet — write it */ }

        var fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
        var writable = await fileHandle.createWritable();
        await writable.write(isBinary ? bytes : t.content);
        await writable.close();
        return 'written';
    }

    // allSettled (not all): a single rejected write must not leave its
    // siblings running untracked, and per-file errors must reach the caller.
    // Bounded (WS_DEPLOY_CONCURRENCY): each writeOne holds a Blob copy, a
    // full existing.text() read-back and a createWritable() swap file; firing
    // all ~65 dist files at once (with #1039's docs-locales/*) spiked the
    // panel renderer heap on Reload (Aw, Snap! code 5). Same allSettled shape.
    var outcomes = await _wsDeployAllSettledLimit(targets, WS_DEPLOY_CONCURRENCY, writeOne);
    var written = 0, skipped = 0, failedWrites = [];
    for (var oi = 0; oi < outcomes.length; oi++) {
        if (outcomes[oi].status === 'fulfilled') {
            if (outcomes[oi].value === 'written') written++; else skipped++;
        } else {
            var _rsn = outcomes[oi].reason;
            failedWrites.push({ path: targets[oi].outPath, error: (_rsn && _rsn.message) ? _rsn.message : String(_rsn) });
        }
    }

    var meta = await getWorkspaceMeta(wk);
    var branchName = meta ? meta.branch : parseWsKey(wk).branch;

    if (failedWrites.length > 0) {
        return {
            success: false,
            error: 'Deploy incomplete: ' + failedWrites.length + ' of ' + targets.length + ' file write(s) failed.',
            files_written: written,
            files_skipped: skipped,
            failed: failedWrites,
            branch: branchName
        };
    }

    // Stale-file cleanup — files deleted/renamed in the workspace would
    // otherwise live forever on disk. Scoping is deliberately CONSERVATIVE:
    //  - destSubdir deploys (e.g. icons/): the subdir is fully deploy-managed,
    //    so any file inside it that is not in the current target set is
    //    removed (recursively). Nothing outside the subdir is ever touched.
    //  - root deploys: the folder root may contain user files we do not own,
    //    so only TOP-LEVEL files whose names are in DEPLOY_ROOT_MANAGED (the
    //    build's known output set) and absent from the current target set are
    //    removed. Nested paths and unknown filenames are left alone.
    //  - skipped entirely when hydration failures made the target set
    //    incomplete (a failed-hydration file is indistinguishable from a
    //    deleted one — deleting it from disk would be wrong).
    var staleRemoved = [];
    var staleSkipped = null;
    var staleError = null;
    if (hydrateFailed.length > 0) {
        staleSkipped = 'stale-file cleanup skipped: ' + hydrateFailed.length + ' hydration failure(s) made the target set incomplete';
    } else {
        try {
            var targetSet = {};
            for (var ti = 0; ti < targets.length; ti++) targetSet[targets[ti].outPath] = true;
            if (dest) {
                var staleCandidates = [];
                async function collectFiles(dirHandle, rel) {
                    for await (var entry of dirHandle.values()) {
                        var childRel = rel + '/' + entry.name;
                        if (entry.kind === 'file') staleCandidates.push({ dir: dirHandle, name: entry.name, rel: childRel });
                        else await collectFiles(entry, childRel);
                    }
                }
                await collectFiles(await getDir(dest), dest);
                for (var sc = 0; sc < staleCandidates.length; sc++) {
                    if (!targetSet[staleCandidates[sc].rel]) {
                        await staleCandidates[sc].dir.removeEntry(staleCandidates[sc].name);
                        staleRemoved.push(staleCandidates[sc].rel);
                    }
                }
            } else if (srcNorm === DEPLOY_PATH) {
                // Root stale-GC only ever runs for a full DEPLOY_PATH deploy:
                // any other source would have a target set missing the managed
                // root files and wrongly delete them all.
                for await (var rootEntry of handle.values()) {
                    if (rootEntry.kind !== 'file') continue;
                    if (DEPLOY_ROOT_MANAGED.indexOf(rootEntry.name) < 0) continue;
                    if (!targetSet[rootEntry.name]) {
                        await handle.removeEntry(rootEntry.name);
                        staleRemoved.push(rootEntry.name);
                    }
                }
            }
        } catch (e) {
            staleError = e && e.message ? e.message : String(e);
        }
    }

    var result = { success: true, message: 'Deployed ' + written + ' files (' + skipped + ' unchanged) from ' + branchName + ' to ' + handle.name, files_written: written, files_skipped: skipped, branch: branchName };
    if (staleRemoved.length) {
        result.stale_removed = staleRemoved;
        result.message += '; removed ' + staleRemoved.length + ' stale file(s)';
    }
    if (staleSkipped) result.stale_skipped = staleSkipped;
    if (staleError) result.stale_cleanup_error = staleError;
    if (hydrateFailed.length) {
        result.warning = hydrateFailed.length + ' file(s) under "' + prefix + '" failed hydration and were not deployed: ' + hydrateFailed.slice(0, 10).join(', ') + (hydrateFailed.length > 10 ? ', …' : '');
        result.hydrate_failed = hydrateFailed;
    }
    return result;
}

// =============================================

// =============================================================
// get_cookie — read browser cookies for a URL.
//
// WHY THIS TOOL EXISTS
//   js_eval runs inside chrome-extension://<id>/sandbox.html, which is
//   listed in the manifest "sandbox" section. That context has a null
//   origin and NO chrome.* APIs: `document.cookie` throws SecurityError
//   and `chrome.cookies` is undefined. So authenticated fetches against
//   cookie-gated sites (e.g. a site that requires a session cookie value
//   echoed back in a request header) cannot read the cookie themselves.
//
//   This tool is HEADLESS (core/080-tools.js HEADLESS_TOOLS.get_cookie =
//   true), so the SW tool router (worker/120-tool-routing.js) runs it in
//   the service worker — the background context, where chrome.cookies IS
//   available (manifest permissions: "cookies" + host_permissions
//   <all_urls>). The sandbox reaches it over the EXISTING generic bridge:
//   sandbox.html postMessage 'sandboxToolCall' -> offscreen-helper.js
//   'sw-exec-tool' -> background.js executeTool -> this function.
//
// SECURITY
//   Cookie values ARE session credentials. The tool is ALLOWED by default:
//   it runs silently and the user is NOT prompted, the same treatment as
//   workspace:push. GLOBAL_WRITE_KEYS membership (core/070-permissions.js)
//   alone would give it the generic write default 'auto', so get_cookie is
//   EXPLICITLY special-cased to 'allow' in every default-resolution site:
//     • worker/025-permissions-helpers.js  getToolPermission
//     • ui/140-dropdowns.js                getToolPermission + the global
//                                          radio-render fallback
//     • ui/070-dashboard-ui.js             initDefaultToolPermissions,
//                                          _getGlobalDefault,
//                                          resetAllPermissionsToDefaults
//   loadToolPermissions() also runs a one-time
//   permMigrations.getCookieAllow migration that flips a previously
//   persisted 'auto'/'ask' to 'allow'. Staying in GLOBAL_WRITE_KEYS keeps
//   the tool visible in Settings > Tool permissions, where the user can
//   restrict it to 'Ask' or 'Off'. Values are NEVER written to console.
//
// USAGE (from js_eval or a widget)
//   var r = await executeTool('get_cookie', { url: 'https://example.com', name: 'session_id' });
//   r.cookies.session_id  // -> the value, or undefined when not set
// =============================================================

async function executeGetCookie(args) {
    args = args || {};
    var url = args.url;
    if (!url || typeof url !== 'string') {
        return { success: false, error: 'get_cookie requires a "url" string (e.g. "https://example.com").' };
    }
    try { new URL(url); } catch (e) {
        return { success: false, error: 'get_cookie: invalid url ' + JSON.stringify(url) + ' — pass a full absolute URL including the scheme.' };
    }
    if (typeof chrome === 'undefined' || !chrome.cookies || !chrome.cookies.getAll) {
        return { success: false, error: 'get_cookie: chrome.cookies is unavailable in this context. It only exists in the extension background/service-worker context — call the tool via executeTool("get_cookie", …) rather than touching chrome.cookies directly.' };
    }

    // Requested names: `name` (single) and/or `names` (array), de-duped.
    var wanted = [];
    var seen = Object.create(null);
    function want(n) {
        if (typeof n !== 'string') return;
        n = n.trim();
        if (!n || seen[n]) return;
        seen[n] = true;
        wanted.push(n);
    }
    if (Array.isArray(args.names)) { for (var i = 0; i < args.names.length; i++) want(args.names[i]); }
    want(args.name);

    var list;
    try {
        list = await new Promise(function(resolve, reject) {
            chrome.cookies.getAll({ url: url }, function(cookies) {
                var lastErr = (chrome.runtime && chrome.runtime.lastError) || null;
                if (lastErr) reject(new Error(lastErr.message || String(lastErr)));
                else resolve(cookies || []);
            });
        });
    } catch (err) {
        return { success: false, error: 'get_cookie: chrome.cookies.getAll failed — ' + (err && err.message ? err.message : String(err)) };
    }

    // Never log values. Build a plain { name: value } map.
    var cookies = {};
    for (var j = 0; j < list.length; j++) {
        var c = list[j];
        if (!c || typeof c.name !== 'string') continue;
        if (wanted.length && !seen[c.name]) continue;
        cookies[c.name] = c.value;
    }

    var missing = [];
    for (var k = 0; k < wanted.length; k++) {
        if (!Object.prototype.hasOwnProperty.call(cookies, wanted[k])) missing.push(wanted[k]);
    }

    var out = {
        success: true,
        url: url,
        cookies: cookies,
        names: Object.keys(cookies),
        count: Object.keys(cookies).length
    };
    if (wanted.length) {
        out.requested = wanted;
        out.missing = missing;
        if (missing.length) {
            out.note = 'Not set for this URL (or HttpOnly-scoped to a different domain/path): ' + missing.join(', ') +
                '. Make sure you are logged in to the site in this browser profile and that the URL scheme/host match the cookie domain.';
        }
    }
    return out;
}
