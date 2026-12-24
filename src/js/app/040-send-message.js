// PR1: sendMessage moved here from 030-agent-loop.js. It's the user-input
// entry point — reads the message-input field, mutates the chat, and kicks
// off runAgent. Lives with the other send-message helpers; behavior is
// unchanged.
// F4: page twin of _SW_STOP_PHRASE_RE (worker/120-tool-routing.js — SW-only
// bundle, so it can't be shared directly). MUST stay byte-identical; enforced
// by test/minor-fixes-952-followups.test.js.
var _PAGE_STOP_PHRASE_RE = /^\s*(?:stop|cancel|abort|halt|wait|hold\s+on|no\s+thanks|no|nope|(?:don['\u2019]?t|do\s+not)(?:\s+do)?)(?:\s+(?:it|that|this))?\s*[.!,]*\s*$/i;
function _pageIsStopPhrase(text) {
    return typeof text === 'string' && _PAGE_STOP_PHRASE_RE.test(text);
}

// opts.text (follow-up buttons): send exactly this text and leave the user's
// typed draft, attachments and widget-edit target alone.
async function sendMessage(opts) {
    var _fixedText = opts && typeof opts.text === 'string' ? opts.text.trim() : '';
    function _atts() { return _fixedText ? [] : pendingImageAttachments; }
    // One identity per submission, shared by every port retry, not derived from text.
    var _sendId = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random();
    var input = document.getElementById('message-input');
    var message = _fixedText || input.value.trim();

    // Allow sending if we have a message OR pending images
    if (!message && _atts().length === 0) return;

    // Lineage: this chat was continued in a newer chat — confirm/redirect
    // (ui/170 confirmSendInContinuedChat) before sending into the old one.
    if (typeof confirmSendInContinuedChat === 'function' && chats[currentChatId] && chats[currentChatId].continuedTo) {
        var _sendHere = true;
        try { _sendHere = await confirmSendInContinuedChat(currentChatId); } catch (eLin) { _sendHere = true; }
        if (!_sendHere) return;
    }

    // During streaming: queue message and images to inject after current tool results.
    // Gate on the PER-CHAT running flag, not the global `isRunning`. The global tracks
    // foreground UI state and can be incidentally true (e.g. after revealing a background
    // action chat then navigating away) even when the chat the user is currently typing
    // in has no active stream. Queueing in that case sends the message into the wrong chat.
    if (runningChatIds[currentChatId]) {
        // Build user message content with attachment labels (same as normal path)
        var injAttachLabel = buildAttachmentLabel(_atts());
        // Concatenate with any existing queued message for THIS chat — never overwrite.
        // Without this, sending a second message during the abort/restart window silently
        // dropped the first one (the per-chat entry was a flat replace).
        var _newText = message || injAttachLabel;
        var _newImages = _atts().slice();
        var _existing = pendingInjectionsByChatId[currentChatId];
        var _mergedText, _mergedImages;
        if (_existing) {
            _mergedText = _existing.text || '';
            if (_newText) _mergedText = _mergedText ? (_mergedText + '\n\n' + _newText) : _newText;
            _mergedImages = (_existing.images || []).concat(_newImages);
        } else {
            _mergedText = _newText;
            _mergedImages = _newImages;
        }
        pendingInjection = _mergedText || null;
        pendingInjectionImages = _mergedImages.length > 0 ? _mergedImages : null;
        // Key the per-chat map by the chat the user is actually typing in — not by
        // activeStreamingChatId, which may point to a different (background) chat.
        // SUB-NOTICE-META: keep the entry's other fields (subNotices, …) and
        // flag real user text — a fresh object, so _f9PrevEntry stays intact.
        var _nextEntry = {};
        if (_existing && typeof _existing === 'object') Object.keys(_existing).forEach(function(k) { _nextEntry[k] = _existing[k]; });
        _nextEntry.text = pendingInjection;
        _nextEntry.images = pendingInjectionImages;
        if (_newText) _nextEntry.hasUserText = true;
        pendingInjectionsByChatId[currentChatId] = _nextEntry;
        if (!_fixedText) {
        clearPendingImages();
        composerResetInput(input);
        // Clear the persisted draft too — mirrors the idle path below. Without
        // this, the draft saved by the input listener survives in chatPendingTexts
        // and the next restorePendingTextForContext (chat switch / reopen / boot)
        // re-paints the already-sent message into the input box.
        delete chatPendingTexts[getCurrentPendingContext()];
        persistPendingTextsToStorage();
        }

        // Interrupt the current step so the message is sent instantly:
        //  • If LLM is mid-stream — abort the fetch (partial response is dropped).
        //  • If we're mid tool execution — fire the interrupt resolver so the race
        //    promise resolves _immediately_ (no polling delay). Orphan tool keeps
        //    running in the background; its result is discarded.
        //
        // POST-OFFSCREEN-RELOCATION: the abort controllers / interrupt resolvers
        // live in the offscreen runtime. The local calls below are no-ops in the
        // page bundle (empty maps) but we keep them as a safety net AND push the
        // queued message + interrupt over the bus so offscreen does the real work.
        //
        // #18 prompt_user continuity (page mirror of the SW fast path in
        // worker/130-port-bridge.js _handlePanelSendMessage): when the chat's
        // LAST prompt_user row is still pending and the user typed text, the
        // message is the ANSWER to that question — skip the local interrupt
        // no-ops and show "answer sent" instead of "interrupting". The SW makes
        // the authoritative decision (it may still interrupt for an untracked
        // call); this only shapes the immediate feedback.
        var _ansViaChat = false;
        if (message && chats[currentChatId] && Array.isArray(chats[currentChatId].messages)) {
            var _pmRows = chats[currentChatId].messages;
            for (var _pi = _pmRows.length - 1; _pi >= 0; _pi--) {
                var _pm = _pmRows[_pi];
                if (_pm && _pm.role === 'prompt_user') { _ansViaChat = (_pm.status === 'pending'); break; }
            }
        }
        // F4: a STOP PHRASE against a pending prompt is a CANCEL on the SW
        // (_swAnswerPendingPromptViaChat settles it cancelled and the interrupt
        // lane runs) — mirror that here so the feedback isn't "answer sent".
        var _cancelViaChat = _ansViaChat && _pageIsStopPhrase(message);
        if (_cancelViaChat) _ansViaChat = false;
        if (!_ansViaChat) {
            userInterruptedChats[currentChatId] = true;
            var ac = currentStreamAbortControllers[currentChatId];
            if (ac && typeof ac.abort === 'function') {
                try { ac.abort(); } catch (e) {}
            }
            var interruptFn = interruptResolversByChatId[currentChatId];
            if (typeof interruptFn === 'function') {
                try { interruptFn(); } catch (e) {}
            }
        }
        // Push the queued message + interrupt to offscreen. Offscreen will
        // append the user message to its chats[chatId].messages, set its own
        // pendingInjectionsByChatId, fire its interrupt resolver, and abort
        // its in-flight stream. The next agent-event broadcast updates the
        // page mirror so the queued bubble appears.
        // SWM-T6: the send-message post is best-effort; when _agentBusPort is
        // falsy (the ~250ms+ window while _openAgentBus reconnects after a SW
        // eviction) the queued injection was silently dropped and never reached
        // offscreen. Retry on a short timer (mirrors runAgent's attempt() loop /
        // pushInterruptToOffscreen) and force-reopen the bus so the injection
        // reliably lands.
        // Bug-sweep F9: the chain is BOUNDED — 20 quick retries, then ONE bus
        // reopen followed by 20 more, then give up with an error snackbar. The
        // old chain reset _retries to 0 after every reopen, so a bus that never
        // came back kept the timer loop alive forever.
        // F9 follow-up: the input + draft + attachments were already cleared above
        // (L52-60) BEFORE this chain started, so on give-up the "try again" snackbar
        // was not actionable — the user's text was gone. Capture what we cleared so
        // the give-up path can put it back. `message` is the literal typed text
        // (NOT `_newText`, which may be the synthetic attachment label);
        // `_newImages` is the attachment snapshot; `_existing` is the page-side
        // queue-mirror entry as it was before we merged this send into it.
        var _f9TypedText = message;
        var _f9PrevEntry = _existing || null;
        var _f9MergedText = _mergedText;
        // PAUSE-SEND-LOST (D2): pause generation of THIS send's own resume
        // toggle (set right after the chain below starts). A retry that posts
        // after a later Pause asks the SW to keep the chat paused.
        var _sendPauseGen = null;
        (function _sendMessageToOffscreen(_chatId, _text, _images, _retries, _reopens) {
            function _restoreUnsentInput() {
                // Roll back the page-side "Queued" mirror ONLY if it is still exactly
                // the entry we wrote (another concurrent send may have merged into it
                // since — leave that alone, its own chain restores its own text).
                try {
                    var _cur = pendingInjectionsByChatId[_chatId];
                    if (_cur && _cur.text === _f9MergedText) {
                        if (_f9PrevEntry) pendingInjectionsByChatId[_chatId] = _f9PrevEntry;
                        else delete pendingInjectionsByChatId[_chatId];
                    }
                } catch (e) {}
                var _onThisChat = (getCurrentPendingContext() === _chatId);
                // Text: back into the live input when the user is still on this chat,
                // otherwise into the per-chat draft so the next chat switch restores it
                // (restorePendingTextForContext). Prepend to anything typed since.
                if (_f9TypedText) {
                    if (_onThisChat) {
                        var _inp = document.getElementById('message-input');
                        if (_inp) {
                            _inp.value = _inp.value ? (_f9TypedText + '\n\n' + _inp.value) : _f9TypedText;
                            if (typeof autoResizeTextarea === 'function') autoResizeTextarea(_inp);
                            chatPendingTexts[_chatId] = _inp.value;
                        } else {
                            chatPendingTexts[_chatId] = _f9TypedText;
                        }
                    } else {
                        chatPendingTexts[_chatId] = chatPendingTexts[_chatId] ? (_f9TypedText + '\n\n' + chatPendingTexts[_chatId]) : _f9TypedText;
                    }
                    persistPendingTextsToStorage();
                }
                // Attachments: same split — live pending list vs. per-chat map
                // (restorePendingImagesForContext reads chatPendingImages).
                if (_images && _images.length > 0) {
                    // Rm1 (#952): the live list belongs to its OWNER context, not
                    // the visible one (chat A -> Home -> History leaves the live
                    // list = Home's draft while the visible context still says A).
                    var _ownsLive = (typeof getPendingImagesOwnerContext === 'function')
                        ? (getPendingImagesOwnerContext() === _chatId) : _onThisChat;
                    if (_ownsLive) {
                        pendingImageAttachments = _images.concat(pendingImageAttachments || []);
                        if (typeof setPendingImagesOwner === 'function') setPendingImagesOwner(_chatId);
                        renderPendingImages();
                    } else {
                        chatPendingImages[_chatId] = _images.concat(chatPendingImages[_chatId] || []);
                    }
                }
                if (_onThisChat && typeof renderMessages === 'function') { try { renderMessages(); } catch (e) {} }
            }
            function _retryOrGiveUp() {
                if ((_retries || 0) < 20) { setTimeout(function() { _sendMessageToOffscreen(_chatId, _text, _images, (_retries || 0) + 1, _reopens); }, 50); }
                else if ((_reopens || 0) < 1) { if (typeof _openAgentBus === 'function') { try { _openAgentBus(); } catch (e) {} } setTimeout(function() { _sendMessageToOffscreen(_chatId, _text, _images, 0, (_reopens || 0) + 1); }, 250); }
                else {
                    _restoreUnsentInput();
                    showSnackbar(t('Could not deliver message — agent connection unavailable. Your message was restored to the input; please try again.'), 'error');
                }
            }
            if (typeof _agentBusPort === 'undefined' || !_agentBusPort) {
                _retryOrGiveUp();
                return;
            }
            try {
                _agentBusPort.postMessage({
                    type: 'send-message',
                    chatId: _chatId,
                    // SWM14-T7: inline the chat snapshot (mirrors run-agent's post @045:405).
                    // During the SW cold-boot window chats={} in the SW; _handlePanelSendMessage
                    // seeds chats[chatId]=msg.chat ONLY when the chat is absent (never clobbers a
                    // live one), so a mid-boot send no longer lands on a skeleton chat whose save
                    // would store.clear()+rewrite away every sibling chat.
                    chat: chats[_chatId],
                    text: _text, sendId: _sendId,
                    images: _images,
                    // Mirrors run-agent's post: the SW cannot read localStorage, so
                    // without this a provider switched while idle stays stale in the
                    // SW until the next run-agent (send-message also starts runs).
                    currentProvider: (typeof currentProvider !== 'undefined') ? currentProvider : '',
                    keepPaused: (typeof _pausedSinceSendGen === 'function') ? _pausedSinceSendGen(_chatId, _sendPauseGen) : false
                });
            } catch (e) {
                _retryOrGiveUp();
            }
        })(currentChatId, _newText, _newImages, 0, 0);

        // SWM-T4: supersede any pause(true)/interrupt(false) retry chain armed during a port-down window so it can't re-pause or abort this fresh send on reconnect.
        // PR-PAUSE (B2): propagate=true — a user message is a user-initiated resume; subs the parent's Pause parked (SubAgents.resumeDescendantsOfChat) come back too. No-op when nothing is parent-paused.
        if (currentChatId && typeof pushPauseToggleToOffscreen === 'function') pushPauseToggleToOffscreen(currentChatId, false, undefined, undefined, true);
        if (currentChatId && typeof _pauseToggleGen !== 'undefined') _sendPauseGen = _pauseToggleGen[currentChatId] || 0;
        if (currentChatId && typeof _supersedeInterruptToggle === 'function') _supersedeInterruptToggle(currentChatId);
        // SILENT-HOOK-QUEUE-FIX: if THIS chat is mid silent after-response hook
        // (set_chat_title / set_tldr — mirrored from the SW into the per-chat
        // _silentHookChats map via the silentHookState event), BOTH showSpinner()
        // (ui/240-layout.js) and renderMessages() (ui/250-message-render.js)
        // early-return on that flag — the anti-flash gate. So the two calls just
        // below would be no-ops and the "Queued" bubble + "Interrupting…" spinner
        // would stay hidden until the hook finishes: the user perceives a long
        // delay before their just-sent message shows. The user is explicitly
        // interrupting that hook, so the suppression no longer applies — clear
        // this chat's mirror entry now. Safe: silentHookState{active:true} is
        // emitted ONCE at hook start (already past), and the loop-reset's
        // {active:false} later just re-confirms the cleared state. Hook TEXT
        // stays hidden regardless via the isHookMessage / _hiddenHookTurn
        // filters (core/050-streaming.js).
        if (typeof _silentHookChats !== 'undefined' && _silentHookChats[currentChatId]) {
            delete _silentHookChats[currentChatId];
        }
        // Update spinner immediately so the user sees instant acknowledgement.
        showSpinner(_ansViaChat ? t('Answer sent to the pending question…')
            : (_cancelViaChat ? t('Cancelling the pending question…') : t('Interrupting…')), currentChatId);
        // Re-render so the queued bubble appears immediately under the chat.
        renderMessages();
        showSnackbar(_ansViaChat ? t('Message sent as the answer to the pending question.')
            : (_cancelViaChat ? t('Pending question cancelled — interrupting current step.') : t('Message sent — interrupting current step.')));
        return;
    }

    // MSG-EVICT send guard: the current chat can still be an evicted skeleton
    // (no `messages` array, core/130) — send right after selectChat before
    // the hydration lands, or after a failed load. injectInterruptedToolResults
    // / chat.messages.push below would throw a TypeError AFTER the draft was
    // already deleted. Hydrate first; if it stays a skeleton, tell the user and
    // return WITHOUT clearing the input or the saved draft.
    // RE-ENTRY: this await is the ONLY one between reading `message` /
    // the runningChatIds check above and clearing the input below. Continuing
    // after it would act on stale state (double Enter → two sends + two
    // runAgent; text typed during the load lost). So once hydrated, restart
    // from the top: the fresh call re-reads input + running state and runs to
    // the input clear with no await. Bounded: re-entry only when `messages` is
    // now an array, so the inner call never takes this branch again.
    var _sendChatId = currentChatId;
    var chat = chats[_sendChatId];
    if (chat && !Array.isArray(chat.messages) && typeof ensureChatPayloads === 'function') {
        try { await ensureChatPayloads(_sendChatId); } catch (e) {}
        if (currentChatId !== _sendChatId) return; // user switched chats mid-load
        chat = chats[_sendChatId];
        if (chat && Array.isArray(chat.messages)) return sendMessage(opts);
    }
    if (chat && !Array.isArray(chat.messages)) {
        showSnackbar(t('Storage unavailable — chat history could not be loaded. Try restarting Chrome.'), 'error');
        return;
    }

    // Widget editing mode sends text only. Refuse attachments VISIBLY and keep
    // the input + attachments intact, instead of leaving them silently behind.
    // BEFORE the stale-injection clear below: a refused send must not drop a
    // queued injection either (same rule as the skeleton guard, m4).
    if (currentEditingWidget && _atts().length > 0) {
        showSnackbar(t('Attachments are not supported while editing a widget. Remove them to send.'), 'warning');
        return;
    }

    // Clear any stale injection from a previous paused run — this new message
    // supersedes it. m4: only AFTER the skeleton guard and the widget refusal,
    // so a refused send (or a chat switch mid-hydration) keeps the queued
    // injection.
    pendingInjection = null;
    pendingInjectionImages = null;

    // Clear pending input since we're sending it. BEFORE the widget branch:
    // a widget-mode send used to keep the sent text as a stale draft.
    if (!_fixedText) {
        delete chatPendingTexts[getCurrentPendingContext()];
        persistPendingTextsToStorage();
    }

    // Check if we're in widget editing mode
    if (currentEditingWidget && !_fixedText) {
        await sendWidgetMessage(message);
        return;
    }

    // Re-stick when the user sends a new message (single stick-to-bottom mechanism)
    stickToBottom = true;

    // Add user message (even if empty when attachments present, provide context)
    var attachLabel = buildAttachmentLabel(_atts());
    var userMessageContent = message || attachLabel;

    // Inject placeholder results for any interrupted tool calls before adding user message
    if (injectInterruptedToolResults(chat)) {
        // Tool calls were interrupted - clean up UI state
        activeStreamingChatId = null;
        isRunning = false;
        paused = false;
        // User is sending a new message — clear any per-chat pause flag too,
        // otherwise the next runAgent's `while (!isChatPaused(currentChatId))`
        // gate fails immediately and the message is silently dropped.
        // (setChatPausedPersistent also clears the persisted pausedByUser flag.)
        if (currentChatId && pausedChats) setChatPausedPersistent(currentChatId, false);
        // SWM14-T1: a bare flag clear doesn't bump _pauseToggleGen, so a pause(true) retry chain armed during a prior port-down window is still 'current' and re-posts true after this send lands, re-pausing/dropping the run. Supersede it.
        // PR-PAUSE (B2): propagate=true — user-initiated resume, wake parent-paused subs too.
        if (currentChatId && typeof pushPauseToggleToOffscreen === 'function') pushPauseToggleToOffscreen(currentChatId, false, undefined, undefined, true);
        // SWM14-T3: symmetrically supersede any armed interrupt(false) retry chain so it can't abort the freshly-sent stream + delete the just-queued pendingInjection on reconnect.
        if (currentChatId && typeof _supersedeInterruptToggle === 'function') _supersedeInterruptToggle(currentChatId);
        hideSpinner(currentChatId);
        hidePauseButton();
        saveChatsToStorage();
        renderMessages();
    }

    var composerWidgetId = _fixedText ? null : consumeWidgetComposerTarget(input, userMessageContent);
    chat.messages.push({ role: 'user', content: userMessageContent, sendId: _sendId,
        isWidgetRequest: !!composerWidgetId, widgetId: composerWidgetId || undefined });

    // Add pending attachments as screenshot/pdf/file/document messages
    if (_atts().length > 0) {
        _atts().forEach(function(img) {
            if (img.fileType === 'document') {
                // Document reference — inject context message with doc ID for the agent to read
                var docTitle = img.name || 'Untitled';
                var docId = img.sdocId;
                chat.messages.push({
                    role: 'context',
                    attachment: { fileType: 'document', name: docTitle, sdocId: docId },
                    content: '[User referenced Smart Document "' + docTitle + '" (doc_id: ' + docId + '). Use the document tool with action "read" and this doc_id to access its content.]'
                });
                return;
            }
            var _fid = img.file_id || newFileId();
            if (img.fileType === 'pdf') {
                chat.messages.push({
                    role: 'pdf',
                    base64: img.base64,
                    name: img.name,
                    description: 'User attached PDF',
                    timestamp: Date.now(),
                    file_id: _fid
                });
            } else if (img.fileType === 'file') {
                chat.messages.push({
                    role: 'file',
                    content: img.content,
                    name: img.name,
                    mimeType: img.mimeType,
                    size: img.size,
                    description: 'User attached file',
                    timestamp: Date.now(),
                    file_id: _fid
                });
            } else {
                chat.messages.push({
                    role: 'screenshot',
                    base64: img.base64,
                    name: img.name,
                    description: 'User attached image',
                    timestamp: Date.now(),
                    width: img.width,
                    height: img.height,
                    file_id: _fid
                });
            }
            registerFile(_fid, { type: 'chat', chatId: chat.id, msgIndex: chat.messages.length - 1 });
        });
        // Clear pending attachments after adding to messages
        clearPendingImages();
    }

    updateChatTitle(chat);

    delete chat.isTemporary;
    saveChatsToStorage();

    renderMessages();
    renderChatList();
    if (!_fixedText) composerResetInput(input);
    // Keep typing flow after a Send click (Enter already keeps focus).
    try { input.focus(); } catch (e) {}
    paused = false;
    // Clear the per-chat pause flag too — without this, runAgent's outer
    // `while (!isChatPaused(currentChatId))` gate trips immediately and the
    // user's freshly-sent message is silently dropped on a previously-paused chat.
    // (setChatPausedPersistent also clears the persisted pausedByUser flag.)
    if (currentChatId && pausedChats) setChatPausedPersistent(currentChatId, false);
    // SWM14-T1: a bare flag clear doesn't bump _pauseToggleGen, so a pause(true) retry chain armed during a prior port-down window is still 'current' and re-posts true after this send lands, re-pausing/dropping the run. Supersede it.
    // PR-PAUSE (B2): propagate=true — user-initiated resume, wake parent-paused subs too.
    if (currentChatId && typeof pushPauseToggleToOffscreen === 'function') pushPauseToggleToOffscreen(currentChatId, false, undefined, undefined, true);
    // SWM14-T3: symmetrically supersede any armed interrupt(false) retry chain so it can't abort the freshly-sent stream + delete the just-queued pendingInjection on reconnect.
    if (currentChatId && typeof _supersedeInterruptToggle === 'function') _supersedeInterruptToggle(currentChatId);
    // FLUX-QW6: sync the button label off the (now-cleared) per-chat state —
    // syncPauseButtonUI (app/020-api-messages.js) is the SINGLE writer of the
    // pause button's label. Never hand-write the markup here: the old typeof
    // fallback duplicated the label HTML and could drift from the SSOT.
    syncPauseButtonUI(currentChatId);

    await runAgent();
}

// Send message in widget editing mode - uses main agent chat
async function sendWidgetMessage(message) {
    var input = document.getElementById('message-input');
    var widget = dashboardWidgets[currentEditingWidget];
    if (!widget) return;
    
    // Update title if it's still default
    if (widget.title === 'New Widget' || !widget.title) {
        widget.title = message.substring(0, 50) + (message.length > 50 ? '...' : '');
        var headerTitle = document.getElementById('header-chat-title');
        if (headerTitle) {
            headerTitle.innerHTML = '<span class="widget-mode-badge">' + escapeHtml(t('Widget')) + '</span> ' + escapeHtml(widget.title);
        }
    }
    
    // Set prompt if not set
    if (!widget.prompt) {
        widget.prompt = message;
    }
    
    // Store widget conversation for context
    widget.conversation = widget.conversation || [];
    widget.conversation.push({ role: 'user', content: message });
    
    // Build widget context message for main agent
    var widgetContext = '[Widget mode] You are editing widget "' + widget.title + '" (ID: ' + widget.id + '). ' +
        'First read html_widget action=read with widget_id="' + widget.id + '". Then save the same widget_id with expected_version from that read and a unique operation_id. Never create a second widget for this iteration. ' +
        'Create a complete, self-contained HTML widget with styles and scripts. ' +
        'For ServiceNow API calls, use: await executeTool("servicenow_api", {method:"GET", table:"...", ...})\n\n' +
        'User request: ' + message;
    
    var chat = chats[currentChatId];
    chat.messages.push({ role: 'user', content: widgetContext, isWidgetRequest: true, widgetId: widget.id });
    
    composerResetInput(input);
    
    // Show widget as loading
    widget.isLoading = true;
    widget.isStreaming = true;
    activeWidgetStreamingId = widget.id;
    await saveDashboardWidget(widget);
    
    // Render loading state
    renderWidgetInChat(widget);
    
    updateChatTitle(chat);
    delete chat.isTemporary;
    saveChatsToStorage();
    renderMessages();
    renderChatList();
    
    // FLUX-QW6: clear pause through the same helpers sendMessage uses — the
    // legacy global AND the per-chat map + persisted flag
    // (setChatPausedPersistent) AND the SW mirror (pushPauseToggleToOffscreen,
    // which also supersedes any armed pause-retry chain, SWM14-T1) — then let
    // the SSOT syncPauseButtonUI paint the label. The old code hand-wrote the
    // label and left pausedChats[chatId] set, so on a previously-paused chat
    // the widget request was silently dropped by runAgent's pause gate while
    // the button claimed the chat was running.
    paused = false;
    if (currentChatId) setChatPausedPersistent(currentChatId, false);
    // PR-PAUSE (B2): propagate=true — user-initiated resume, wake parent-paused subs too.
    if (currentChatId && typeof pushPauseToggleToOffscreen === 'function') pushPauseToggleToOffscreen(currentChatId, false, undefined, undefined, true);
    syncPauseButtonUI(currentChatId);
    
    // Run main agent
    await runAgent();
    
    // After agent completes, update widget state
    widget.isLoading = false;
    widget.isStreaming = false;
    activeWidgetStreamingId = null;
    await saveDashboardWidget(widget);
    
    input.focus();
    renderWidgetInChat(widget);
}

// Chat composer keydown — shared logic lives in ui/246-composer.js.
function handleKeyDown(e) {
    composerHandleKeyDown(e, 'chat');
}

// =============================================