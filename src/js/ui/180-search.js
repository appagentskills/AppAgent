// Search scope. Default: title + what the user typed + the model's
// user-visible text (user/assistant `content`). "Include inner model text"
// (history page checkbox, #history-search-inner) adds tool calls (name +
// arguments) and tool results — those matched almost everything and made
// results misleading. Persisted in appStorage ('searchIncludeInner'),
// restored in init() (core/120-init.js) — no storage access at load time.
// Shared by the history page and the sidebar search.
var searchIncludeInner = false;
function _searchInner(opts) {
    return (opts && typeof opts.includeInner === 'boolean') ? opts.includeInner : !!searchIncludeInner;
}
// Non-string content (block arrays, objects) must never throw out of a scan.
function _searchText(v) {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (Array.isArray(v)) return v.map(function(b) { return (b && typeof b.text === 'string') ? b.text : (typeof b === 'string' ? b : ''); }).join('\n');
    if (typeof v.text === 'string') return v.text;
    return '';
}

// Search chats by title and visible content (inner tool calls/results only
// when includeInner). indexOf, early exit on first match.
function chatMatchesSearch(chat, query, onLate, opts) {
    if (!query || query.length < 2) return true; // Require at least 2 chars
    var q = query.toLowerCase();
    var inner = _searchInner(opts);
    // Check title first (fast check)
    if (chat.title && chat.title.toLowerCase().indexOf(q) !== -1) return true;
    // C2-ui SKEL-SCAN: an evicted skeleton is matched against its stored row
    // (one transient read at a time, see skeletonScanValue in ui/120); until
    // that lands it reports no match and the list re-renders once (onLate,
    // default: the sidebar chat list).
    if (_isSkelSearchChat(chat)) {
        var _sv = _skelSearchValue(chat, query, onLate, inner);
        return !!(_sv && _sv.hit);
    }
    // Check all messages for complete results
    if (chat.messages) {
        for (var i = 0; i < chat.messages.length; i++) {
            var msg = chat.messages[i];
            if (!msg) continue;
            // Visible text: what the user typed and what the model told the user.
            if ((msg.role === 'user' || msg.role === 'assistant') && _searchText(msg.content).toLowerCase().indexOf(q) !== -1) return true;
            if (!inner) continue;
            // Inner: tool calls and tool results.
            if (msg.tool_calls) {
                for (var j = 0; j < msg.tool_calls.length; j++) {
                    var tc = msg.tool_calls[j];
                    if (tc.function && tc.function.name && tc.function.name.toLowerCase().indexOf(q) !== -1) return true;
                    if (tc.function && tc.function.arguments && String(tc.function.arguments).toLowerCase().indexOf(q) !== -1) return true;
                }
            }
            // Check tool results
            if (msg.role === 'tool' && msg.content) {
                var resultContent = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
                if (resultContent.toLowerCase().indexOf(q) !== -1) return true;
            }
        }
    }
    return false;
}

// C2-ui SKEL-SCAN helpers. ONE memo slot per query ('search:' + q) holds
// {hit, snips}, so a match and its snippets land from a single row read.
// Slots are kept for the last few queries only, so typing does not grow
// the memo.
var _SKEL_SEARCH_KEEP = 6;
var _skelSearchQs = [];
function _isSkelSearchChat(chat) {
    return !!chat && !Array.isArray(chat.messages) && !!chat._messagesEvicted && typeof skeletonScanValue === 'function';
}
function _skelSearchRerender() {
    if (typeof renderChatList === 'function') renderChatList();
}
function _skelSearchValue(chat, query, onLate, inner) {
    // Slot key carries the scope so toggling the checkbox never reuses the
    // other scope's memoized answer.
    var q = (inner ? 'i:' : 'v:') + query.toLowerCase();
    if (_skelSearchQs.indexOf(q) === -1) {
        _skelSearchQs.push(q);
        if (_skelSearchQs.length > _SKEL_SEARCH_KEEP) _pruneSkelSearchSlots(_skelSearchQs.shift());
    }
    var o = { includeInner: !!inner };
    return skeletonScanValue('search:' + q, chat.id, chat, function(c) {
        return { hit: chatMatchesSearch(c, query, null, o), snips: findAllSearchMatches(c, query, o) };
    }, null, typeof onLate === 'function' ? onLate : _skelSearchRerender);
}
function _pruneSkelSearchSlots(oldQ) {
    if (typeof _skelScanMemo === 'undefined' || !_skelScanMemo) return;
    Object.keys(_skelScanMemo).forEach(function(id) {
        var vals = _skelScanMemo[id] && _skelScanMemo[id].vals;
        if (!vals) return;
        delete vals['search:' + oldQ];
    });
}

var chatSearchDebounceTimer = null;
var lastSearchQuery = ''; // Cache to avoid redundant searches
// A1C-01: cancel a pending debounced search so a clear (or retyping back to the
// committed query) can't be overwritten by a stale timer firing afterwards.
function _cancelSearchDebounce() { if (chatSearchDebounceTimer) { clearTimeout(chatSearchDebounceTimer); chatSearchDebounceTimer = null; } }

// Global search - searches chats, skills, tools, widgets
function handleGlobalSearch(e) {
    var value = e.target.value;
    var sidebar = document.getElementById('sidebar');
    
    // Update sidebar class immediately for responsive UI
    if (sidebar) {
        if (value) {
            sidebar.classList.add('searching');
        } else {
            sidebar.classList.remove('searching');
        }
    }
    
    // Debounce the actual search: cancel any pending timer BEFORE the unchanged-
    // query early return, so a/ab/a within 250 ms doesn't commit the stale 'ab'.
    _cancelSearchDebounce();
    // Skip if query hasn't changed
    if (value === lastSearchQuery) return;
    
    chatSearchDebounceTimer = setTimeout(function() {
        chatSearchDebounceTimer = null;
        // Query emptied by typing (not via the clear button) while message
        // highlights are showing — route through clearGlobalSearch, the ONE
        // render site in this file that drops the stale highlights (write-site
        // ratchet: no second renderMessages() call). Same end state: query /
        // cache / highlight cleared, chat list + messages re-rendered.
        if (!value && window.currentSearchHighlight) {
            clearGlobalSearch();
            return;
        }
        lastSearchQuery = value;
        chatSearchQuery = value;
        searchMatchesCache = {}; // Clear cache on new search
        renderChatList();
    }, 250); // 250ms debounce for better typing experience
}

function clearGlobalSearch() {
    _cancelSearchDebounce();
    chatSearchQuery = '';
    lastSearchQuery = ''; // Reset cache
    var input = document.getElementById('chat-search-input');
    if (input) input.value = '';
    var sidebar = document.getElementById('sidebar');
    if (sidebar) sidebar.classList.remove('searching');
    searchMatchesCache = {}; // Clear cache
    window.currentSearchHighlight = null; // Remove highlights
    renderChatList();
    renderMessages(); // Re-render to remove highlights
}

// Sidebar render cap + incremental "load more" (memory footprint).
var CHAT_LIST_PAGE_SIZE = 50;
var _chatListLimit = CHAT_LIST_PAGE_SIZE;
var _chatListLimitQuery = '';
var _chatListLimitChatId = null; // active chat at the last limit check

// "View more" growth used to be permanent for the session. Shrink back to one
// page when the active chat changes to one that sits inside the first page
// (or to a new/unlisted chat). Switching to a chat deep in the expanded list
// keeps the expansion, so the list never collapses under the user's click
// and kbdStepChat (ui/320-keyboard-shortcuts.js) can keep stepping down.
function _maybeResetChatListLimit(sorted, activeId) {
    if (activeId === _chatListLimitChatId) return false;
    _chatListLimitChatId = activeId;
    if (_chatListLimit <= CHAT_LIST_PAGE_SIZE) return false;
    var idx = -1;
    for (var i = 0; i < sorted.length; i++) { if (sorted[i].id === activeId) { idx = i; break; } }
    if (idx >= CHAT_LIST_PAGE_SIZE) return false;
    _chatListLimit = CHAT_LIST_PAGE_SIZE;
    return true;
}

function showMoreChatListItems() {
    _chatListLimit += CHAT_LIST_PAGE_SIZE;
    _renderChatListNow();
}

// Load the next page when the user scrolls near the bottom of the list.
function _attachChatListScrollLoader(list) {
    if (!list || list._aaScrollLoader || typeof list.addEventListener !== 'function') return;
    list._aaScrollLoader = true;
    list.addEventListener('scroll', function() {
        if (!list.querySelector || !list.querySelector('.chat-list-more')) return;
        if (list.scrollTop + list.clientHeight >= list.scrollHeight - 200) showMoreChatListItems();
    }, { passive: true });
}

// Coalescing: bursts of live events (background runs, streaming title/state
// updates) call renderChatList() many times per second. The first
// CHAT_LIST_BURST_SYNC calls in a CHAT_LIST_COALESCE_MS window render
// synchronously (callers that read the DOM right after still work); further
// calls in the same window collapse into ONE trailing render.
var CHAT_LIST_COALESCE_MS = 150;
var CHAT_LIST_BURST_SYNC = 4;
var _chatListWindowStart = 0;
var _chatListWindowCount = 0;
var _chatListTrailingTimer = null;

function renderChatList() {
    var now = Date.now();
    if (now - _chatListWindowStart > CHAT_LIST_COALESCE_MS) { _chatListWindowStart = now; _chatListWindowCount = 0; }
    _chatListWindowCount++;
    if (_chatListWindowCount <= CHAT_LIST_BURST_SYNC) { _renderChatListNow(); return; }
    if (_chatListTrailingTimer) return;
    _chatListTrailingTimer = setTimeout(function() {
        _chatListTrailingTimer = null;
        _chatListWindowStart = Date.now();
        _chatListWindowCount = 1;
        _renderChatListNow();
    }, Math.max(16, CHAT_LIST_COALESCE_MS - (now - _chatListWindowStart)));
}

function _renderChatListNow() {
    if (_chatListTrailingTimer) { clearTimeout(_chatListTrailingTimer); _chatListTrailingTimer = null; }
    var list = document.getElementById('chat-list');
    if (!list) return;

    // GRACEFUL-DEGRADATION (empty-chat-list root fix): while IDB is unavailable,
    // render the read-only chrome.storage.local mirror + banner instead of the
    // (empty) live `chats` map, so history never silently disappears. See
    // enterStorageDegradedMode / buildDegradedChatListHtml in
    // ui/070-dashboard-ui.js.
    if (typeof _storageDegraded !== 'undefined' && _storageDegraded && typeof buildDegradedChatListHtml === 'function') {
        list.innerHTML = buildDegradedChatListHtml();
        list._aaLastHtml = null;
        return;
    }
    
    // Preserve any open ⋯ chat dropdown across the rebuild. Live chat events
    // (background runs, title updates) re-render this list frequently, and the
    // innerHTML replacement below would otherwise destroy an open menu the
    // moment the user opens it.
    var _openDropdown = list.querySelector('.chat-dropdown.open');
    var _openDropdownId = _openDropdown ? _openDropdown.id : null;
    
    var html = '';
    var q = chatSearchQuery ? chatSearchQuery.toLowerCase() : '';
    
    // If searching, show matching skills, tools, widgets first
    if (q && q.length >= 2) {
        // Search skills
        var matchingSkills = Object.values(skills).filter(function(s) {
            var name = (s.name || s.id || '').toLowerCase();
            var desc = (s.description || '').toLowerCase();
            return name.indexOf(q) !== -1 || desc.indexOf(q) !== -1;
        });
        if (matchingSkills.length > 0) {
            html += '<div class="search-section-header">' + UI_ICONS.skill + ' ' + escapeHtml(t('Skills')) + '</div>';
            matchingSkills.forEach(function(s) {
                html += '<div class="search-result-item" role="button" tabindex="0" data-kbd-click onclick="toggleSkillsView();setTimeout(function(){openSkillEditor(\'' + escapeJsString(s.id) + '\')},100)">' +
                    '<span class="search-result-icon">' + UI_ICONS.skill + '</span>' +
                    '<span class="search-result-text">' + escapeHtml(s.name || s.id) + '</span>' +
                '</div>';
            });
        }
        
        // Search tools
        var matchingTools = TOOLS.filter(function(tool) {
            var name = (tool.function.name || '').toLowerCase();
            // Matching stays on the English TOOL_DISPLAY_NAMES value (logic); only the display below is translated.
            var displayName = (TOOL_DISPLAY_NAMES[tool.function.name] || '').toLowerCase();
            var desc = (tool.function.description || '').toLowerCase();
            return name.indexOf(q) !== -1 || displayName.indexOf(q) !== -1 || desc.indexOf(q) !== -1;
        });
        if (matchingTools.length > 0) {
            html += '<div class="search-section-header">' + UI_ICONS.tool + ' ' + escapeHtml(t('Tools')) + '</div>';
            matchingTools.forEach(function(tool) {
                var displayName = TOOL_DISPLAY_NAMES[tool.function.name] ? t(TOOL_DISPLAY_NAMES[tool.function.name]) : tool.function.name;
                html += '<div class="search-result-item" role="button" tabindex="0" data-kbd-click onclick="showToolInspector(\'' + escapeJsString(tool.function.name) + '\')">' +
                    '<span class="search-result-icon">' + getToolIcon(tool.function.name) + '</span>' +
                    '<span class="search-result-text">' + escapeHtml(displayName) + '</span>' +
                '</div>';
            });
        }
        
        // Search widgets
        var matchingWidgets = Object.values(dashboardWidgets).filter(function(w) {
            var title = (w.title || '').toLowerCase();
            return title.indexOf(q) !== -1;
        });
        if (matchingWidgets.length > 0) {
            html += '<div class="search-section-header">' + UI_ICONS.widget + ' ' + escapeHtml(t('Widgets')) + '</div>';
            matchingWidgets.forEach(function(w) {
                html += '<div class="search-result-item" role="button" tabindex="0" data-kbd-click onclick="toggleDashboardView()">' +
                    '<span class="search-result-icon">' + UI_ICONS.widget + '</span>' +
                    '<span class="search-result-text">' + escapeHtml(w.title) + '</span>' +
                '</div>';
            });
        }
        
        // Add chats header if we have other results
        if (matchingSkills.length > 0 || matchingTools.length > 0 || matchingWidgets.length > 0) {
            html += '<div class="search-section-header">' + UI_ICONS.chat + ' ' + escapeHtml(t('Chats')) + '</div>';
        }
    }
    
    // Only show non-empty chats, filtered by search.
    // Background ACTION chats (isBackground + actionId, created by "Run action:"
    // buttons) are listed like normal chats — renderChatItem marks them with a
    // small zap badge. Sub-agent chats are hidden from the sidebar
    // unconditionally (they are delegated workers, not user-facing runs).
    var sorted = Object.values(chats)
        // C2-ui MSG-EVICT: chatMessageCount keeps evicted skeletons (no
        // `messages`, stamped _msgCount) listed like their hydrated selves.
        .filter(function(c) { return chatMessageCount(c) > 0 && chatMatchesSearch(c, chatSearchQuery) && (!(c.isBackground && !c._revealed) || (c.actionId && !c.isSubAgent)) && !c.isSubAgent; });
    // Pinned-first uses the chain's pin holder (core/070 isChatPinHolder) so
    // a pinned continuation chain floats once, on its newest chat. Computed
    // once per chat, not per comparison.
    // Newest VISIBLE chat of a pinned chain holds it here (core/070
    // pinHoldersAmong): a search hiding the real holder still lists it pinned.
    var _pinHold = {};
    if (typeof pinHoldersAmong === 'function') _pinHold = pinHoldersAmong(sorted.map(function(c) { return c.id; }));
    else sorted.forEach(function(c) { _pinHold[c.id] = !!c.pinned; });
    sorted = sorted
        .sort(function(a, b) {
            // Pinned chats first, then by last activity (chatActivityTs,
            // ui/050-history-view.js) so a chat continued today resurfaces.
            if (_pinHold[a.id] && !_pinHold[b.id]) return -1;
            if (!_pinHold[a.id] && _pinHold[b.id]) return 1;
            return chatActivityTs(b) - chatActivityTs(a);
        });

    // MEMORY: render only the first _chatListLimit rows (search/sort/filter
    // still run over ALL chats above, so any chat stays findable). With
    // thousands of chats a full render produced a >1 MB HTML string and ~46k
    // DOM nodes on every live event. The active chat is always rendered, even
    // when it sits beyond the cap, so its highlight is never lost.
    var _q = chatSearchQuery || '';
    if (_q !== _chatListLimitQuery) { _chatListLimitQuery = _q; _chatListLimit = CHAT_LIST_PAGE_SIZE; }
    _maybeResetChatListLimit(sorted, typeof currentChatId !== 'undefined' ? currentChatId : null);
    var visible = sorted.length > _chatListLimit ? sorted.slice(0, _chatListLimit) : sorted;
    var hiddenCount = sorted.length - visible.length;
    if (hiddenCount > 0 && typeof currentChatId !== 'undefined' && currentChatId) {
        for (var _ai = _chatListLimit; _ai < sorted.length; _ai++) {
            if (sorted[_ai].id === currentChatId) { visible.push(sorted[_ai]); hiddenCount--; break; }
        }
    }

    // Separate pinned and unpinned for divider
    var pinned = visible.filter(function(c) { return _pinHold[c.id]; });
    var unpinned = visible.filter(function(c) { return !_pinHold[c.id]; });
    
    // Render pinned chats
    pinned.forEach(function(c) {
        html += renderChatItem(c);
    });
    
    // Add divider if both pinned and unpinned exist
    if (pinned.length > 0 && unpinned.length > 0) {
        html += '<div class="chat-list-divider"></div>';
    }
    
    // Render unpinned chats
    unpinned.forEach(function(c) {
        html += renderChatItem(c);
    });

    if (hiddenCount > 0) {
        html += '<div class="search-result-item chat-list-more" role="button" tabindex="0" data-kbd-click onclick="showMoreChatListItems()">' +
            '<span class="search-result-text">' + escapeHtml(t('View more')) + ' (' + hiddenCount + ')</span>' +
        '</div>';
    }

    _attachChatListScrollLoader(list);

    // Skip the DOM swap when nothing changed (common for live events that do
    // not affect the sidebar) — avoids discarding/re-creating every row node.
    if (list._aaLastHtml === html && list.childElementCount === list._aaLastCount) return;
    list.innerHTML = html;
    list._aaLastHtml = html;
    list._aaLastCount = list.childElementCount;

    // Re-open the dropdown that was open before the rebuild (if its chat is
    // still rendered in the list).
    if (_openDropdownId) {
        var _dd = document.getElementById(_openDropdownId);
        if (_dd) _dd.classList.add('open');
    }

    // Documents now rendered in version sidebar (right sidebar)
}

// Find ALL search matches in a chat with metadata for navigation
var MAX_MATCHES_PER_CHAT = 50; // Limit displayed matches per chat
function findAllSearchMatches(chat, query, opts, onLate) {
    if (!query || query.length < 2) return []; // Require at least 2 chars
    var q = query.toLowerCase();
    var inner = _searchInner(opts);
    // C2-ui SKEL-SCAN: snippets of an evicted skeleton come from its stored row.
    if (_isSkelSearchChat(chat)) {
        var _sv = _skelSearchValue(chat, query, onLate, inner);
        return (_sv && Array.isArray(_sv.snips)) ? _sv.snips : [];
    }
    var snippetLength = 40; // chars before and after match
    var matches = [];
    
    // Helper to create a snippet with bolded match
    function createSnippet(text, matchIdx, queryLen) {
        var start = Math.max(0, matchIdx - snippetLength);
        var end = Math.min(text.length, matchIdx + queryLen + snippetLength);
        var snippet = text.substring(start, end);
        var prefix = start > 0 ? '...' : '';
        var suffix = end < text.length ? '...' : '';
        var localMatchStart = matchIdx - start;
        var before = escapeHtml(snippet.substring(0, localMatchStart));
        var match = escapeHtml(snippet.substring(localMatchStart, localMatchStart + queryLen));
        var after = escapeHtml(snippet.substring(localMatchStart + queryLen));
        return prefix + before + '<strong>' + match + '</strong>' + after + suffix;
    }
    
    // Search in messages content and tool calls
    if (chat.messages) {
        for (var i = 0; i < chat.messages.length; i++) {
            var msg = chat.messages[i];
            if (!msg) continue;
            var msgText = _searchText(msg.content);
            
            // Check message content (user/assistant messages)
            if (msgText && (msg.role === 'user' || msg.role === 'assistant')) {
                var contentLower = msgText.toLowerCase();
                var searchPos = 0;
                var idx;
                var occurrenceInContent = 0;
                while ((idx = contentLower.indexOf(q, searchPos)) !== -1) {
                    if (matches.length >= MAX_MATCHES_PER_CHAT) break;
                    matches.push({
                        type: 'content',
                        msgIndex: i,
                        role: msg.role,
                        occurrenceIndex: occurrenceInContent,
                        snippet: createSnippet(msgText, idx, query.length)
                    });
                    occurrenceInContent++;
                    searchPos = idx + 1;
                }
            }
            if (matches.length >= MAX_MATCHES_PER_CHAT) break;
            if (!inner) continue; // tool calls/results only with "Include inner model text"
            
            // Check tool calls
            if (msg.tool_calls && matches.length < MAX_MATCHES_PER_CHAT) {
                for (var j = 0; j < msg.tool_calls.length && matches.length < MAX_MATCHES_PER_CHAT; j++) {
                    var tc = msg.tool_calls[j];
                    if (tc.function && tc.function.arguments) {
                        var argsStr = String(tc.function.arguments);
                        var argsLower = argsStr.toLowerCase();
                        var argSearchPos = 0;
                        var argIdx;
                        var occurrenceInToolCall = 0;
                        while ((argIdx = argsLower.indexOf(q, argSearchPos)) !== -1) {
                            if (matches.length >= MAX_MATCHES_PER_CHAT) break;
                            matches.push({
                                type: 'tool_call',
                                msgIndex: i,
                                toolCallIndex: j,
                                toolName: tc.function.name,
                                occurrenceIndex: occurrenceInToolCall,
                                snippet: createSnippet(argsStr, argIdx, query.length)
                            });
                            occurrenceInToolCall++;
                            argSearchPos = argIdx + 1;
                        }
                    }
                }
            }
            
            // Check tool results
            if (msg.role === 'tool' && msg.content && matches.length < MAX_MATCHES_PER_CHAT) {
                var resultContent = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
                var resultLower = resultContent.toLowerCase();
                var resultSearchPos = 0;
                var resultIdx;
                var occurrenceInResult = 0;
                while ((resultIdx = resultLower.indexOf(q, resultSearchPos)) !== -1) {
                    if (matches.length >= MAX_MATCHES_PER_CHAT) break;
                    matches.push({
                        type: 'tool_result',
                        msgIndex: i,
                        toolName: msg.name,
                        occurrenceIndex: occurrenceInResult,
                        snippet: createSnippet(resultContent, resultIdx, query.length)
                    });
                    occurrenceInResult++;
                    resultSearchPos = resultIdx + 1;
                }
            }
        }
    }
    
    return matches;
}

// Navigate to a search match
function navigateToSearchMatch(chatId, match, query) {
    // Select the chat first
    if (currentChatId !== chatId) {
        selectChat(chatId);
    }
    
    // MEMWIN: expand the message window so the match's msg-<idx> node will be
    // in the DOM after the highlight render below.
    if (typeof ensureMessageInWindow === 'function' && match) ensureMessageInWindow(match.msgIndex);
    
    // First enable highlighting
    // The history page renders rows with a temporary chatSearchQuery and
    // restores it afterwards, so a click from there must pass its own query
    // (else the highlight was '' and nothing was highlighted or scrolled to).
    window.currentSearchHighlight = query || chatSearchQuery;
    renderMessages();
    
    // Helper to get the nth highlight element
    function getNthHighlight(container, n) {
        var highlights = container.querySelectorAll('mark.search-highlight');
        return highlights[n] || highlights[0];
    }
    
    // Wait for render, then scroll to the exact match
    setTimeout(function() {
        var msgEl = document.getElementById('msg-' + match.msgIndex);
        if (!msgEl) return;
        
        var occIdx = match.occurrenceIndex || 0;
        
        // If it's a tool call, expand and scroll to it
        if (match.type === 'tool_call') {
            // Find the details element for this tool call
            var allDetails = msgEl.querySelectorAll('details.tool-call');
            var tcEl = allDetails[match.toolCallIndex];
            if (tcEl) {
                tcEl.open = true;
                // Wait for expansion, then scroll to the specific highlight
                setTimeout(function() {
                    var highlight = getNthHighlight(tcEl, occIdx);
                    if (typeof releaseChatFollow === 'function') releaseChatFollow(highlight || tcEl);
                    if (highlight) {
                        highlight.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        highlight.classList.add('search-highlight-current');
                        setTimeout(function() { highlight.classList.remove('search-highlight-current'); }, 3000);
                    } else {
                        tcEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    }
                }, 50);
            }
        } else if (match.type === 'tool_result') {
            // Find the tool result details
            var resultDetails = msgEl.querySelector('details.tool-result');
            if (resultDetails) {
                resultDetails.open = true;
                setTimeout(function() {
                    var highlight = getNthHighlight(resultDetails, occIdx);
                    if (typeof releaseChatFollow === 'function') releaseChatFollow(highlight || resultDetails);
                    if (highlight) {
                        highlight.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        highlight.classList.add('search-highlight-current');
                        setTimeout(function() { highlight.classList.remove('search-highlight-current'); }, 3000);
                    } else {
                        resultDetails.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    }
                }, 50);
            }
        } else {
            // Regular content - find the nth highlight in this message content
            var contentEl = msgEl.querySelector('.message-content');
            var highlight = contentEl ? getNthHighlight(contentEl, occIdx) : getNthHighlight(msgEl, occIdx);
            if (typeof releaseChatFollow === 'function') releaseChatFollow(highlight || msgEl);
            if (highlight) {
                highlight.scrollIntoView({ behavior: 'smooth', block: 'center' });
                highlight.classList.add('search-highlight-current');
                setTimeout(function() { highlight.classList.remove('search-highlight-current'); }, 3000);
            } else {
                msgEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
        }
        
        // Flash the message
        msgEl.classList.add('highlight-flash');
        setTimeout(function() { msgEl.classList.remove('highlight-flash'); }, 2000);
    }, 100);
}

// Highlight search terms in messages
function highlightSearchTerms(query) {
    if (!query) {
        removeSearchHighlights();
        return;
    }
    // Store the query for rendering
    window.currentSearchHighlight = query;
    renderMessages();
}

// Remove search highlights
function removeSearchHighlights() {
    window.currentSearchHighlight = null;
    renderMessages();
}

// Store matches for click handling
var searchMatchesCache = {};

function renderChatItem(c) {
    // Don't highlight any chat as active when Dashboard or Skills is open
    var active = (currentView === 'chat' && c.id === currentChatId) ? 'active' : '';
    // Chain-aware: an older chat of a pinned continuation chain is pinned too
    // (core/070 isChatPinned), so its menu offers Unpin, not Pin.
    var pinned = (typeof isChatPinned === 'function') ? isChatPinned(c.id) : !!c.pinned;
    var pinIcon = pinned ? '<span class="pin-icon" title="' + escapeHtml(t('Pinned')) + '">' + UI_ICONS.pinFilled + '</span>' : '';
    var pinLabel = escapeHtml(pinned ? t('Unpin Chat') : t('Pin Chat'));
    var dropdownId = 'chat-dropdown-' + c.id;
    // R3b-b: a data id so chatItemKeydown can refocus this chat's row after
    // selectChat() re-renders the list. R3b-a: the role="button" row is named by
    // its title (otherwise its name is all of its text: snippets, count, menu).
    var rowAttrs = ' data-chat-id="' + escapeAttr(c.id) + '"';
    // '=' is entity-encoded too, so a title ending in " onclick=" cannot make the CSP
    // polyfill's inline-handler rewrite match inside this attribute (R3b-a fixup).
    rowAttrs += ' aria-label="' + escapeAttr(c.title).replace(/=/g,'&#61;') + '"';
    
    // Show all snippets when searching, otherwise show title.
    // NOTE: search-mode rendering deliberately omits the streaming/pending/attention
    // dots — the search result list is dense (multi-line snippets per row) and the
    // title row is wrapped in a different layout that doesn't have a slot for them.
    // Live status indicators are visible the moment the user clears the search box
    // and the sidebar reverts to the normal renderer below.
    var displayContent;
    if (chatSearchQuery) {
        var matches = findAllSearchMatches(c, chatSearchQuery, null, _chatItemSearchOnLate);
        searchMatchesCache[c.id] = { matches: matches, query: chatSearchQuery }; // Cache for click handling
        // A chat admitted by its title alone has 0 message hits: label it
        // "(title match)" instead of a misleading "(0 matches)".
        var titleHit = !matches.length && !!c.title && c.title.toLowerCase().indexOf(chatSearchQuery.toLowerCase()) !== -1;
        
        var snippetsHtml = '';
        matches.forEach(function(match, idx) {
            var typeIcon = match.type === 'content' ? (match.role === 'user' ? '<span class="snippet-icon">' + UI_ICONS.user + '</span>' : '<span class="snippet-icon">' + UI_ICONS.bot + '</span>') : 
                          (match.type === 'tool_call' ? '<span class="snippet-icon">' + getToolIcon(match.toolName) + '</span>' : '<span class="snippet-icon">' + UI_ICONS.result + '</span>');
            // D1: TOOL_DISPLAY_NAMES values are N_()-marked English; translate them only here, for display.
            var typeLabel;
            if (match.type === 'content') typeLabel = match.role === 'user' ? t('You') : t('AI');
            else {
                var toolLabel = TOOL_DISPLAY_NAMES[match.toolName] ? t(TOOL_DISPLAY_NAMES[match.toolName]) : match.toolName;
                typeLabel = match.type === 'tool_call' ? toolLabel : t('{name} result', { name: toolLabel });
            }
            snippetsHtml += '<div class="chat-result-snippet-item" role="button" tabindex="0" data-kbd-click onclick="event.stopPropagation(); handleSearchSnippetClick(\'' + c.id + '\', ' + idx + ')">' +
                '<span class="snippet-type">' + typeIcon + ' ' + escapeHtml(typeLabel) + '</span>' +
                '<span class="snippet-text">' + match.snippet + '</span>' +
            '</div>';
        });
        
        // Title row with menu button
        var titleRow = '<div class="chat-result-title-row">' +
            pinIcon +
            '<div class="chat-result-title">' + escapeHtml(c.title) + ' <span class="match-count">' + (matches.length ? escapeHtml(tn(matches.length, '({count} match)', '({count} matches)')) : (titleHit ? escapeHtml(t('(title match)')) : '')) + '</span></div>' +
            '<div class="chat-menu-wrapper">' +
            '<button class="chat-menu-btn" onclick="event.stopPropagation(); toggleChatDropdown(\'' + dropdownId + '\')" title="' + escapeHtml(t('More options')) + '">···</button>' +
            '<div class="chat-dropdown" id="' + dropdownId + '">' +
            '<button class="chat-dropdown-item" onclick="event.stopPropagation(); closeChatDropdowns(); openRenameModal(\'' + c.id + '\')"><span class="dropdown-icon">' + UI_ICONS.edit + '</span>' + escapeHtml(t('Rename')) + '</button>' +
            '<button class="chat-dropdown-item" onclick="event.stopPropagation(); closeChatDropdowns(); downloadChat(\'' + c.id + '\')"><span class="dropdown-icon">' + UI_ICONS.download + '</span>' + escapeHtml(t('Download')) + '</button>' +
            '<button class="chat-dropdown-item" onclick="event.stopPropagation(); closeChatDropdowns(); togglePinChat(\'' + c.id + '\')"><span class="dropdown-icon">' + (pinned ? UI_ICONS.pinFilled : UI_ICONS.pin) + '</span>' + pinLabel + '</button>' +
            '<div class="chat-dropdown-divider"></div>' +
            '<button class="chat-dropdown-item danger" onclick="event.stopPropagation(); closeChatDropdowns(); deleteChat(\'' + c.id + '\', event)"><span class="dropdown-icon">' + UI_ICONS.trash + '</span>' + escapeHtml(t('Delete')) + '</button>' +
            '</div>' +
            '</div>' +
        '</div>';
        
        // Sub-agent breadcrumb shown in search results too — otherwise a
        // sub-agent chat that matches a search query looks like a normal
        // top-level chat. (Without this the breadcrumb only appears in the
        // non-search branch below.)
        var searchSubAgentBreadcrumb = (c.isSubAgent && typeof renderSubAgentBreadcrumb === 'function')
            ? renderSubAgentBreadcrumb(c) : '';
        displayContent = '<div class="chat-search-result">' +
            titleRow +
            searchSubAgentBreadcrumb +
            '<div class="chat-result-snippets">' + snippetsHtml + '</div>' +
        '</div>';
        
        // The whole row opens the chat (title-only matches have no snippet to
        // click); snippet/menu clicks stopPropagation so they don't also fire it.
        return '<div class="chat-item ' + active + ' searching" role="button" tabindex="0"' + rowAttrs + (active ? ' aria-current="true"' : '') + ' onclick="selectChat(\'' + c.id + '\')" onkeydown="chatItemKeydown(event,this,\'' + c.id + '\')">' + displayContent + '</div>';
    } else {
        var hasApproval = chatHasPendingApproval(c.id);
        var attentionIndicator = hasApproval ? '<span class="chat-attention-dot" title="' + escapeHtml(t('Requires permission')) + '"></span>' : '';
        // Show streaming indicator while the agent is actively running on this chat,
        // unless the chat is already showing the permission attention dot (avoid stacking)
        // OR the chat is paused (paused chats keep `runningChatIds[id]=true` because the
        // loop is awaiting user input — the dot would visually lie about "running" work).
        var chatPaused = typeof isChatPaused === 'function' ? isChatPaused(c.id) : false;
        // Silent hook runs (auto title/tldr/links) keep runningChatIds set but
        // are invisible work — the user-facing answer already landed, so the
        // dot would lie about "running" for a couple of extra seconds.
        var chatHookSilent = typeof _isChatInSilentHook === 'function' && _isChatInSilentHook(c.id);
        var streamingIndicator = (!hasApproval && !chatPaused && !chatHookSilent && typeof isChatRunning === 'function' && isChatRunning(c.id)) ? '<span class="chat-streaming-dot" title="' + escapeHtml(t('Agent is running')) + '"></span>' : '';
        var pendingIndicator = chatHasPendingItems(c.id) ? '<span class="chat-pending-dot" title="' + escapeHtml(t('Has pending draft')) + '"></span>' : '';
        // Sub-agent breadcrumb: "↳ parent-title" pill so the user can see
        // at a glance that this chat is a delegated worker, not a top-level
        // conversation. Rendered AFTER the title so the dots stay first.
        var subAgentBreadcrumb = (c.isSubAgent && typeof renderSubAgentBreadcrumb === 'function')
            ? renderSubAgentBreadcrumb(c) : '';
        // Action chats get a small zap badge so they're distinguishable from
        // normal conversations at a glance (isBackground + actionId, never set
        // on sub-agent chats — those get the breadcrumb instead).
        var actionBadge = (c.actionId && !c.isSubAgent) ? '<span class="chat-action-badge" title="' + escapeHtml(t('Background action chat')) + '">' + UI_ICONS.zap + '</span>' : '';
        displayContent = attentionIndicator + streamingIndicator + pendingIndicator + actionBadge + '<span class="chat-title">' + escapeHtml(c.title) + '</span>' + subAgentBreadcrumb;
    }

    return '<div class="chat-item ' + active + '" role="button" tabindex="0"' + rowAttrs + (active ? ' aria-current="true"' : '') + ' onclick="selectChat(\'' + c.id + '\')" onkeydown="chatItemKeydown(event,this,\'' + c.id + '\')">'+
        pinIcon +
        displayContent +
        '<div class="chat-menu-wrapper">' +
        '<button class="chat-menu-btn" onclick="event.stopPropagation(); toggleChatDropdown(\'' + dropdownId + '\')" title="' + escapeHtml(t('More options')) + '">···</button>' +
        '<div class="chat-dropdown" id="' + dropdownId + '">' +
        '<button class="chat-dropdown-item" onclick="event.stopPropagation(); closeChatDropdowns(); openRenameModal(\'' + c.id + '\')"><span class="dropdown-icon">' + UI_ICONS.edit + '</span>' + escapeHtml(t('Rename')) + '</button>' +
        '<button class="chat-dropdown-item" onclick="event.stopPropagation(); closeChatDropdowns(); downloadChat(\'' + c.id + '\')"><span class="dropdown-icon">' + UI_ICONS.download + '</span>' + escapeHtml(t('Download')) + '</button>' +
        '<button class="chat-dropdown-item" onclick="event.stopPropagation(); closeChatDropdowns(); togglePinChat(\'' + c.id + '\')"><span class="dropdown-icon">' + (pinned ? UI_ICONS.pinFilled : UI_ICONS.pin) + '</span>' + pinLabel + '</button>' +
        '<div class="chat-dropdown-divider"></div>' +
        '<button class="chat-dropdown-item danger" onclick="event.stopPropagation(); closeChatDropdowns(); deleteChat(\'' + c.id + '\', event)"><span class="dropdown-icon">' + UI_ICONS.trash + '</span>' + escapeHtml(t('Delete')) + '</button>' +
        '</div>' +
        '</div>' +
    '</div>';
}

// Keyboard activation for chat rows (role="button" tabindex="0"): Enter/Space
// open the chat. Keys from focusable children (the menu button) are ignored and
// other keys (Tab) pass through untouched. Wired as a single inline call, which
// the CSP polyfill supports (no inline if-block, no unconditional preventDefault).
function chatItemKeydown(e, row, id) {
    if (e.target !== row) return;
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    selectChat(id);
    // Rm5 (#1009): during a render burst renderChatList() DEFERS to a trailing
    // timer — the old row would still hold focus here and be detached later,
    // dropping focus to BODY. Flush the pending render now so the refocus below
    // targets the final DOM.
    if (_chatListTrailingTimer) _renderChatListNow();
    // R3b-b: selectChat() rebuilds #chat-list (innerHTML), detaching this row and
    // dropping focus to BODY. Refocus the re-rendered row for this chat unless focus
    // moved elsewhere (focus() is a no-op while the list is display:none).
    var ae = document.activeElement;
    if (ae && ae !== document.body && ae !== row) return;
    var list = document.getElementById('chat-list');
    var rows = list ? list.querySelectorAll('.chat-item[data-chat-id]') : [];
    for (var i = 0; i < rows.length; i++) {
        if (rows[i].getAttribute('data-chat-id') === id) { rows[i].focus(); return; }
    }
}

// Handle click on search snippet
function handleSearchSnippetClick(chatId, matchIndex) {
    var entry = searchMatchesCache[chatId];
    var matches = entry && entry.matches;
    if (!matches || !matches[matchIndex]) return;
    navigateToSearchMatch(chatId, matches[matchIndex], entry.query);
}

// Re-render hook for late skeleton snippets; the history page sets it while
// it renders rows so the history list (not only the sidebar) refreshes.
var _chatItemSearchOnLate = null;

// ATTRIBUTE-safe wrapper around escapeHtml. escapeHtml covers & < > " ' but
// NOT newlines, and a raw \n inside an attribute VALUE survives into the
// markup string. Later markdown passes then split that string on '\n'
// (ui/250-message-render.js formatContent) and inject line-level tags whose own
// double quotes ('<table class="md-table">', '<blockquote class="md-blockquote">',
// '<p class="md-paragraph">') INSIDE the half-open attribute, which terminates it
// early and prematurely closes the owning element. User text stays escaped, so
// this is markup mangling rather than XSS -- but it visibly breaks the element.
// Encoding the newline as a numeric entity keeps the tooltip's line break while
// removing the literal character the line splitter keys on.
function escapeAttr(t) {
    if (t == null) return '';
    return escapeHtml(t).replace(/\r\n|\r|\n/g, '&#10;').replace(/\t/g, '&#9;');
}

function escapeHtml(t) {
    // Explicit per-char replace — covers BOTH text-content and attribute
    // contexts. The previous textContent/innerHTML trick correctly escaped
    // <, >, & but left " and ' untouched, making it unsafe for callers
    // that interpolate the result into attribute values (title="...",
    // data-x="...", etc.). 100+ call sites; switching to a stricter
    // implementation is additive — text-content contexts are unaffected.
    if (t == null) return '';
    return String(t)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatFileSize(bytes) {
    if (bytes === 0) return '0 B';
    var k = 1024;
    var sizes = ['B', 'KB', 'MB', 'GB'];
    var i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}
