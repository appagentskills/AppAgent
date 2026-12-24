// Tool Inspector Modal — view a tool's JSON schema and implementation source.
// Used from Settings page Tool Permissions section and from search.
function showToolInspector(toolName, skillId) {
    // Route through the close fn so a re-open also removes the previous
    // modal's document-level Escape listener.
    if (document.getElementById('tool-inspector-modal')) closeToolInspectorModal();
    // A8B3-01: remember the opener to return focus on close (close() above has
    // already restored the previous opener, so re-opens chain correctly).
    var opener = document.activeElement;

    var schema, source, displayName, description;

    if (skillId && typeof skillTools !== 'undefined' && skillTools[skillId] && skillTools[skillId][toolName]) {
        var info = skillTools[skillId][toolName];
        schema = info.definition;
        source = info.code || null;
        displayName = toolName;
        description = (info.definition && info.definition.function && info.definition.function.description) || '';
    } else {
        var tool = TOOLS.find(function(tdef) { return tdef.function.name === toolName; });
        if (!tool) return;
        schema = tool;
        source = getToolFunctionSource(toolName);
        displayName = TOOL_DISPLAY_NAMES[toolName] ? t(TOOL_DISPLAY_NAMES[toolName]) : toolName;
        description = tool.function.description || '';
    }

    var schemaJson = JSON.stringify(schema.function || schema, null, 2);

    var overlay = document.createElement('div');
    overlay.id = 'tool-inspector-modal';
    overlay.className = 'modal-overlay show';
    overlay.setAttribute('data-kbd-self-focus', ''); // own Esc + focus restore (ui/320 manager skips it)
    overlay.onclick = function(e) { if (e.target === overlay) closeToolInspectorModal(); };
    // A8B3-01: dialog semantics, labelled by the header.
    overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'tool-inspector-title'); overlay._opener = opener;

    overlay.innerHTML =
        '<div class="modal-dialog" style="max-width:720px;width:90vw;">' +
            '<div class="modal-header" id="tool-inspector-title">' + escapeHtml(displayName) + '</div>' +
            '<div class="modal-body" style="display:flex;flex-direction:column;gap:var(--space-6);max-height:70vh;overflow-y:auto;">' +
                (description ? '<div style="font-size:var(--text-body-sm);color:var(--text-muted);">' + escapeHtml(description) + '</div>' : '') +
                '<div class="tool-code-section">' +
                    '<div class="tool-code-header">' +
                        '<strong style="font-size:var(--text-caption);color:var(--text-muted);">' + t('Tool Definition (JSON Schema)') + '</strong>' +
                        '<button class="tool-code-copy-btn" onclick="copyInspectorContent(\'schema\')" title="' + t('Copy Schema') + '">' + UI_ICONS.copy + '</button>' +
                    '</div>' +
                    '<pre class="tool-code-content" id="tool-inspector-schema">' + escapeHtml(schemaJson) + '</pre>' +
                '</div>' +
                (source ? '<div class="tool-code-section">' +
                    '<div class="tool-code-header">' +
                        '<strong style="font-size:var(--text-caption);color:var(--text-muted);">' + t('Implementation Source') + '</strong>' +
                        '<button class="tool-code-copy-btn" onclick="copyInspectorContent(\'source\')" title="' + t('Copy Source') + '">' + UI_ICONS.copy + '</button>' +
                    '</div>' +
                    '<pre class="tool-code-content" id="tool-inspector-source" style="max-height:400px;">' + escapeHtml(source) + '</pre>' +
                '</div>' : '') +
            '</div>' +
            '<div class="modal-actions">' +
                '<button class="modal-btn primary" onclick="closeToolInspectorModal()">' + t('Close') + '</button>' +
            '</div>' +
        '</div>';

    document.body.appendChild(overlay);
    // A8B3-01: move focus into the dialog (its Close button).
    var _first = overlay.querySelector('.modal-actions .modal-btn'); if (_first) _first.focus();

    // Escape to close. The global Escape handler in core/120-init.js only
    // knows the permanent #modal-overlay — this dynamic twin wires its own
    // document-level key and removes it again on close.
    overlay._escHandler = function(e) {
        if (e.key !== 'Escape' && e.key !== 'Tab') return;
        // Sweep 753-773 (F2-escape-inspector-doubleclose): defer to ANY visible
        // overlay (permanent #modal-overlay or a dynamic twin), not just the
        // permanent confirm — otherwise one Escape closes both the twin (via
        // the global ladder) and this inspector on the same keypress.
        // A8B3-01: this on-top guard runs FIRST for Tab too, so the trap never fights a confirm.
        if (document.querySelector('.modal-overlay.show:not(#tool-inspector-modal)')) return; // something on top — its own/global handler closes it
        if (e.key === 'Escape') { closeToolInspectorModal(); return; }
        // A8B3-01: Tab / Shift+Tab wrap inside the dialog (and pull focus back in from outside).
        var n = overlay.querySelectorAll('button:not([disabled]), [tabindex="0"]');
        if (!n.length) return;
        var first = n[0], last = n[n.length - 1], a = document.activeElement;
        if (e.shiftKey && (a === first || !overlay.contains(a))) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (a === last || !overlay.contains(a))) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', overlay._escHandler);
}

function closeToolInspectorModal() {
    var modal = document.getElementById('tool-inspector-modal');
    if (!modal) return;
    if (modal._escHandler) document.removeEventListener('keydown', modal._escHandler);
    // A8B3-01: return focus to the opener (a Settings re-render may have detached it).
    var o = modal._opener;
    modal.remove();
    if (o && document.contains(o) && typeof o.focus === 'function') { try { o.focus(); } catch (e) {} }
}

function copyInspectorContent(type) {
    var el = document.getElementById('tool-inspector-' + type);
    if (!el) return;
    navigator.clipboard.writeText(el.textContent).then(function() {
        showSnackbar(type === 'source' ? t('Source copied!') : t('Schema copied!'), 'success');
    }).catch(function() {
        showSnackbar(t('Failed to copy'), 'error');
    });
}

// Helper: render a small "view source" icon button for use in Settings rows / group titles.
function _toolSourceBtn(toolName, skillId) {
    var skillArg = skillId ? ', \'' + escapeJsString(skillId) + '\'' : '';
    return '<button class="tool-source-btn" onclick="event.stopPropagation(); showToolInspector(\'' +
        escapeJsString(toolName) + '\'' + skillArg + ')" title="' +
        t('View source: {name}', { name: escapeHtml(toolName) }) + '">' + UI_ICONS.code + '</button>';
}

function getToolFunctionSource(toolName) {
    // Map tool names to their implementation functions
    var toolFunctions = {
        'js_eval': 'executeTool (js_eval branch)',
        'servicenow_api': 'executeTool (servicenow_api branch)',
        'servicenow_diff_edit': executeDiffEdit,
        'iframe_tool': executeIframeTool,
        'set_chat_title': executeSetChatTitle,
        'set_tldr': executeSetTldr,
        'set_links': executeSetLinks,
        'set_caveat': executeSetCaveat,
        'set_followups': executeSetFollowups,
        'get_skill': executeGetSkill,
        'manage_skill': executeManageSkill,
        'html_widget': executeHtmlWidget
    };
    
    var fn = toolFunctions[toolName];
    if (typeof fn === 'function') {
        return fn.toString();
    } else if (typeof fn === 'string') {
        // For inline implementations, show the executeTool function
        return t('Implementation is inline in executeTool function.') + '\n' + t('See: {fn}', { fn: fn });
    }
    return null;
}


// Settings View Management
function toggleSettingsView() {
    if (currentView === 'settings-page') return;
    openSettingsPageView();
}

function openSettingsPageView(scrollToId) {
    currentView = 'settings-page';
    appStorage.setItem('currentView', 'settings-page');
    // SWM2-F3: left the chat view — clear this panel's focus entry so the SW
    // sub-agent GC doesn't keep the previously-viewed chat pinned (port-keyed).
    if (typeof pushFocusChatToOffscreen === 'function') pushFocusChatToOffscreen(null);
    hideAllPanels();
    var settingsPanel = document.getElementById('settings-page-panel');
    if (settingsPanel) { settingsPanel.style.display = 'flex'; renderSettingsPage(); }
    // Optional deep-link: scroll to a section container (e.g. 'llm-endpoints-list',
    // 'settings-tool-permissions', 'system-prompt-editor-container',
    // 'github-settings-container'). Deferred a tick so the freshly rendered
    // (and partly async) sections have laid out.
    if (scrollToId && typeof scrollToId === 'string') {
        // A search filter could hide the target section — clear it first.
        if (typeof clearSettingsPageSearch === 'function') clearSettingsPageSearch();
        setTimeout(function() {
            var el = document.getElementById(scrollToId);
            if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 50);
    }
    updateAllButtonStates();
    renderChatList();
    // Push browser history state
    pushHistoryState('settings-page', null);
}

function closeSettingsPageView() {
    currentView = 'chat';
    appStorage.setItem('currentView', 'chat');
    var settingsPanel = document.getElementById('settings-page-panel');
    if (settingsPanel) settingsPanel.style.display = 'none';
    showChatView();
    updateAllButtonStates();
}

function renderSettingsPage() {
    var container = document.getElementById('settings-page-content');
    if (!container) return;
    // The innerHTML write below drops #system-prompt-textarea, so an unsaved system-prompt draft
    // (value, selection, scroll, focus) is captured first and handed to renderSystemPromptEditor().
    var systemPromptDraft = systemPromptEditMode ? _systemPromptDraftState(getSystemPromptTemplate()) : null;
    
    container.innerHTML =
        '<div class="settings-page-section">' +
            '<div class="settings-page-section-title">' + UI_ICONS.git + ' GitHub</div>' +
            '<div class="settings-page-row-hint" style="margin-bottom: var(--space-6);">' + t('Connect a GitHub account to clone repos, edit files, and push PRs from the workspace tool.') + '</div>' +
            '<div id="github-settings-container"></div>' +
        '</div>' +
        '<div class="settings-page-section">' +
            '<div class="settings-page-section-title" style="display:flex;align-items:center;justify-content:space-between;">' +
                '<span>' + UI_ICONS.api + ' ' + t('LLM Endpoints') + '</span>' +
                '<button class="skills-action-btn" onclick="showLlmEndpointModal()" style="padding: var(--space-2) var(--space-5);font-size:var(--text-body-sm);">' + UI_ICONS.plus + ' ' + t('Add Endpoint') + '</button>' +
            '</div>' +
            '<div class="settings-page-row-hint" style="margin-bottom: var(--space-6);">' + t('Named endpoint URL + API key pairs. Each endpoint-backed model below picks one — update a key here once and every model using it follows. The same URL can appear under different names with different keys.') + '</div>' +
            '<div id="llm-endpoints-list"></div>' +
        '</div>' +
        '<div class="settings-page-section">' +
            '<div class="settings-page-section-title" style="display:flex;align-items:center;justify-content:space-between;">' +
                '<span>' + UI_ICONS.api + ' ' + t('API Providers') + '</span>' +
                '<button class="skills-action-btn" onclick="showAddApiProviderModal()" style="padding: var(--space-2) var(--space-5);font-size:var(--text-body-sm);">' + UI_ICONS.plus + ' ' + t('Add') + '</button>' +
            '</div>' +
            '<div class="settings-page-row-hint" style="margin-bottom: var(--space-6);">' + t('Configure API providers. These are persisted and exported with your data.') + '</div>' +
            '<div id="custom-api-providers-list"></div>' +
        '</div>' +
        '<div class="settings-page-section">' +
            '<div class="settings-page-section-title" style="display:flex;align-items:center;justify-content:space-between;">' +
                '<span>' + UI_ICONS.api + ' ' + t('Sub-Agent Model Tiers') + '</span>' +
                '<button class="skills-action-btn" onclick="resetTierAliases()" title="' + t('Clear your tier overrides and go back to the built-in defaults') + '" style="padding: var(--space-2) var(--space-5);font-size:var(--text-body-sm);">' + t('Reset to defaults') + '</button>' +
            '</div>' +
            '<div class="settings-page-row-hint" style="margin-bottom: var(--space-6);">' + t('Map the abstract {small} / {medium} / {large} tiers to providers above, or pick {same} to make a tier dynamically follow the spawning agent\'s current model. The agent uses these when spawning sub-agents with {tier} (e.g. small for cheap search fan-outs, large for heavy implementation work).', { small: '<code>small</code>', medium: '<code>medium</code>', large: '<code>large</code>', same: '<code>Same</code>', tier: '<code>tier</code>' }) + '</div>' +
            '<div id="tier-aliases-list"></div>' +
        '</div>' +
        '<div class="settings-page-section">' +
            '<div class="settings-page-section-title">' + UI_ICONS.display + ' ' + t('Display') + '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Theme') + '</div><div class="settings-page-row-hint">' + t('Choose light, dark, or follow your system preference') + '</div></div>' +
                '<select onchange="setAppTheme(this.value)" style="padding: var(--space-2) var(--space-4);border:1px solid var(--border);border-radius:var(--radius-sm);font-size:var(--text-body-sm);">' +
                    '<option value="system"' + (appTheme === 'system' ? ' selected' : '') + '>' + t('System') + '</option>' +
                    '<option value="light"' + (appTheme === 'light' ? ' selected' : '') + '>' + t('Light') + '</option>' +
                    '<option value="dark"' + (appTheme === 'dark' ? ' selected' : '') + '>' + t('Dark') + '</option>' +
                '</select>' +
            '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Language') + '</div><div class="settings-page-row-hint">' + t('Choose the interface language, or follow your browser language') + '</div></div>' +
                '<select id="settings-language-select" onchange="setAppLanguage(this.value)" style="padding: var(--space-2) var(--space-4);border:1px solid var(--border);border-radius:var(--radius-sm);font-size:var(--text-body-sm);">' +
                    (typeof i18nLanguageOptionsHtml === 'function' ? i18nLanguageOptionsHtml() : '<option value="auto" selected>' + t('Auto (browser language)') + '</option>') +
                '</select>' +
            '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Show API Statistics') + '</div><div class="settings-page-row-hint">' + t('Display token usage and cost after API calls') + '</div></div>' +
                '<input type="checkbox" id="settings-show-api-stats" ' + (showApiStats ? 'checked' : '') + ' onchange="toggleApiStats(this.checked)">' +
            '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Compact Tool Calls') + '</div><div class="settings-page-row-hint">' + t('Collapse all tool calls in a single area') + '</div></div>' +
                '<input type="checkbox" ' + (compactToolCalls ? 'checked' : '') + ' onchange="toggleCompactToolCalls()">' +
            '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Keep Display Awake') + '</div><div class="settings-page-row-hint">' + t('Prevent the screen from sleeping while the agent is actively running a task, and after 5 minutes of inactivity in AppAgent. Released when the task ends or the page is closed.') + '</div></div>' +
                '<input type="checkbox" id="settings-keep-awake" ' + ((typeof window.getKeepAwakeForeverDisabled === 'function' && window.getKeepAwakeForeverDisabled()) ? '' : 'checked') + ' onchange="toggleKeepAwake(this.checked)">' +
            '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Notifications') + '</div><div class="settings-page-row-hint">' + t('Silent: no notifications. Notify: show a desktop notification. With sound: also play a short chime. Default: With sound.') + '</div></div>' +
                (typeof notificationModeSwitchHtml === 'function' ? notificationModeSwitchHtml('settings-page-notif-mode', t) : '') +
            '</div>' +

            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Deferred tool loading (experimental)') + '</div><div class="settings-page-row-hint">' + t('Declare only core tool schemas per request; every other tool is listed in a system-prompt catalog and its schema fetched on demand via get_tool_schema. Cuts input tokens per request. Default off.') + '</div></div>' +
                '<input type="checkbox" ' + (typeof isDeferredToolsActive === 'function' && isDeferredToolsActive() ? 'checked' : '') + ' onchange="toggleDeferredTools(this.checked)">' +
            '</div>' +

            // P4 kill-switches (core/030-config.js P4_FLAG_DEFAULTS).
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('P4: offscreen self-heal (experimental)') + '</div><div class="settings-page-row-hint">' + t('When the offscreen sandbox document exists but its keep-alive port never connects, close and recreate it once instead of waiting minutes. Default off.') + '</div></div>' +
                '<input type="checkbox" ' + (typeof getP4Flag === 'function' && getP4Flag('P4_OFFSCREEN_SELF_HEAL') ? 'checked' : '') + ' onchange="toggleP4Flag(\'P4_OFFSCREEN_SELF_HEAL\', this.checked)">' +
            '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('P4: sub-agent saturation hard-stop (experimental)') + '</div><div class="settings-page-row-hint">' + t('At 90% context a sub-agent gets one turn to hand over; if it does not report, the app stops it and reports to its parent. Default on.') + '</div></div>' +
                '<input type="checkbox" ' + (typeof getP4Flag === 'function' && getP4Flag('P4_SUB_SATURATION_HARDSTOP') ? 'checked' : '') + ' onchange="toggleP4Flag(\'P4_SUB_SATURATION_HARDSTOP\', this.checked)">' +
            '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('P4: boot placeholder sweep (experimental)') + '</div><div class="settings-page-row-hint">' + t('On service-worker boot, finalize tool-result placeholders stranded by a crashed run so the chat can continue. Default off.') + '</div></div>' +
                '<input type="checkbox" ' + (typeof getP4Flag === 'function' && getP4Flag('P4_BOOT_PLACEHOLDER_SWEEP') ? 'checked' : '') + ' onchange="toggleP4Flag(\'P4_BOOT_PLACEHOLDER_SWEEP\', this.checked)">' +
            '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('P4: action watchdog re-kick (experimental)') + '</div><div class="settings-page-row-hint">' + t('On page boot, re-start background actions whose agent run never began (interrupted before the first assistant turn). When off, such actions are marked as an error instead. Default off.') + '</div></div>' +
                '<input type="checkbox" ' + (typeof getP4Flag === 'function' && getP4Flag('P4_ACTION_WATCHDOG') ? 'checked' : '') + ' onchange="toggleP4Flag(\'P4_ACTION_WATCHDOG\', this.checked)">' +
            '</div>' +
        '</div>' +
        '<div class="settings-page-section">' +
            '<div class="settings-page-section-title">' + UI_ICONS.hook + ' ' + t('Hooks') + '</div>' +
            '<div class="settings-page-row-hint" style="margin-bottom: var(--space-6);">' + t('Hooks run automatically after certain events.') + '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Auto-generate Chat Title') + '</div><div class="settings-page-row-hint">' + t('Automatically generate a title after agent completes') + '</div></div>' +
                '<input type="checkbox" ' + (hooksEnabled.autoTitle ? 'checked' : '') + ' onchange="toggleHook(\'autoTitle\')">' +
            '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Answer TL;DR Card') + '</div><div class="settings-page-row-hint">' + t('Ask the agent for a short TL;DR after each answer, shown as a card at the end of the answer') + '</div></div>' +
                '<input type="checkbox" ' + (hooksEnabled.autoTldr ? 'checked' : '') + ' onchange="toggleHook(\'autoTldr\')">' +
            '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Answer Links Card') + '</div><div class="settings-page-row-hint">' + t('Ask the agent for relevant links (PRs, diffs, records, docs) after each answer, shown as a card below the TL;DR') + '</div></div>' +
                '<input type="checkbox" ' + (hooksEnabled.autoLinks ? 'checked' : '') + ' onchange="toggleHook(\'autoLinks\')">' +
            '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Caveat Warning') + '</div><div class="settings-page-row-hint">' + t('Agent flags anything you must not miss (off-plan changes, assumptions, questions at the end) as a warning card. Optional per answer — only shown when there is something to flag.') + '</div></div>' +
                '<input type="checkbox" ' + (hooksEnabled.autoCaveat ? 'checked' : '') + ' onchange="toggleHook(\'autoCaveat\')">' +
            '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Follow-up Buttons') + '</div><div class="settings-page-row-hint">' + t('Agent suggests up to 4 next prompts as buttons below its latest answer. Click one to send it.') + '</div></div>' +
                '<input type="checkbox" ' + (hooksEnabled.autoFollowups ? 'checked' : '') + ' onchange="toggleHook(\'autoFollowups\')">' +
            '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Auto chat progress') + '</div><div class="settings-page-row-hint">' + t('Ask the agent to finalize the chat progress card after each answer with a terminal state (finished, PR opened, finished with caveat, or failed), shown as a badge on chat cards and the header pill. Skipped for purely conversational answers.') + '</div></div>' +
                '<input type="checkbox" ' + (hooksEnabled.autoProgress ? 'checked' : '') + ' onchange="toggleHook(\'autoProgress\')">' +
            '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Show Hook Messages') + '</div><div class="settings-page-row-hint">' + t('Show hook messages saved in older chats. New hooks run privately and add no messages.') + '</div></div>' +
                '<input type="checkbox" ' + (hooksEnabled.showHookMessages ? 'checked' : '') + ' onchange="toggleHook(\'showHookMessages\')">' +
            '</div>' +
        '</div>' +
        '<div class="settings-page-section">' +
            '<div class="settings-page-section-title">' + UI_ICONS.cache + ' ' + t('Large Content Caching') + '</div>' +
            '<div class="settings-page-row-hint" style="margin-bottom: var(--space-6);">' + t('Large results are automatically cached so the Agent can browse them without overwhelming the conversation. Default: 4K tokens.') + '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Cache Threshold') + '</div><div class="settings-page-row-hint">' + t('Results larger than this are cached') + '</div></div>' +
                '<div class="settings-input-group">' +
                    '<input type="number" id="settings-page-cache-limit" class="settings-number-input" min="1" max="100" value="' + Math.round(cacheTokenLimit / 1000) + '" onchange="updateCacheTokenLimitFromK(this.value)" />' +
                    '<span class="settings-input-suffix">' + t('K tokens') + '</span>' +
                '</div>' +
            '</div>' +
        '</div>' +
        '<div class="settings-page-section">' +
            '<div class="settings-page-section-title">' + UI_ICONS.stats + ' ' + t('Context Window & Token Budgets') + '</div>' +
            renderContextControls() +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Default Max context (tokens)') + '</div><div class="settings-page-row-hint">' + t('Default: 200000 · When enabled, context compaction runs after a completed turn at 90% of the active context limit.') + '</div></div>' +
                '<div class="settings-input-group">' +
                    '<input type="number" id="settings-page-context-window" class="settings-number-input" min="' + SETTINGS_NUMBER_LIMITS.contextWindow.min + '" max="' + SETTINGS_NUMBER_LIMITS.contextWindow.max + '" step="1000" value="' + getAssumedContextTokens() + '" onchange="updateAssumedContextTokensFromSettings(this.value)" />' +
                    '<span class="settings-input-suffix">' + t('tokens') + '</span>' +
                '</div>' +
            '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Max Tokens') + '</div><div class="settings-page-row-hint">' + t('Max output tokens per request, for all providers. Default: 64000 (128000 for Opus 5.5+ until you set a value)') + '</div></div>' +
                '<div class="settings-input-group">' +
                    '<input type="number" id="settings-page-max-tokens" class="settings-number-input" min="' + SETTINGS_NUMBER_LIMITS.maxTokens.min + '" max="' + SETTINGS_NUMBER_LIMITS.maxTokens.max + '" step="1000" value="' + getGlobalMaxTokens() + '" onchange="updateGlobalMaxTokens(this.value)" />' +
                    '<span class="settings-input-suffix">' + t('tokens') + '</span>' +
                '</div>' +
            '</div>' +
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Thinking Budget') + '</div><div class="settings-page-row-hint">' + t('Reasoning token budget. Ignored by adaptive-thinking Claude models (they use Effort). 0 = thinking off (not for Fable 5.1+ or Opus 5.5+, whose thinking is always on; a model with an Effort set still thinks). Default: 32000') + '</div></div>' +
                '<div class="settings-input-group">' +
                    '<input type="number" id="settings-page-thinking-budget" class="settings-number-input" min="' + SETTINGS_NUMBER_LIMITS.thinkingBudget.min + '" max="' + SETTINGS_NUMBER_LIMITS.thinkingBudget.max + '" step="1000" value="' + getGlobalThinkingBudget() + '" onchange="updateGlobalThinkingBudget(this.value)" />' +
                    '<span class="settings-input-suffix">' + t('tokens') + '</span>' +
                '</div>' +
            '</div>' +
        '</div>' +
        '<div class="settings-page-section">' +
            '<div class="settings-page-section-title">' + UI_ICONS.chat + ' ' + t('System Prompt') + '</div>' +
            '<div class="settings-page-row-hint" style="margin-bottom: var(--space-6);">' + t('Customize the system prompt sent to the AI. Use placeholders like {disabledTools}, {skillsSummary} which get replaced with actual values.', { disabledTools: '<code>{{DISABLED_TOOLS}}</code>', skillsSummary: '<code>{{SKILLS_SUMMARY}}</code>' }) + '</div>' +
            '<div id="system-prompt-editor-container"></div>' +
        '</div>' +
        '<div class="settings-page-section">' +
            '<div class="settings-page-section-title">' + UI_ICONS.tool + ' ' + t('Tool Permissions') + '</div>' +
            '<div class="settings-page-row-hint" style="margin-bottom: var(--space-6);">' + t('Control which tools can run automatically, require approval, or are disabled. Instance tools are per-instance, global tools apply everywhere.') + '</div>' +
            '<div id="settings-tool-permissions"></div>' +
        '</div>' +
        '<div class="settings-page-section">' +
            '<div class="settings-page-section-title">' + UI_ICONS.database + ' ' + t('Data Management') + '</div>' +
            // Export / Import live in the page toolbar (body.html #settings-page-panel).
            '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label">' + t('Export, import or delete data') + '</div><div class="settings-page-row-hint">' + t('Export Data and Import Data are in the toolbar above. Delete All permanently removes chats, skills, widgets, documents, settings, saved API keys and sign-ins. Local repository clones are kept.') + '</div></div>' +
                '<button class="skills-action-btn danger" onclick="deleteAllData()">' + UI_ICONS.trash + ' ' + t('Delete All') + '</button>' +
            '</div>' +
        '</div>' +
        '<div class="settings-page-section" style="text-align:center;color:var(--text-muted);font-size:var(--text-body-sm);">' +
            '<div><strong>' + t('Version:') + '</strong> v__VERSION__</div>' +
            '<div style="margin-top: var(--space-2);"><strong>' + t('License:') + '</strong> ' + t('Private and Commercial use. Internal modification permitted. Distribution and resale prohibited. All rights reserved.') + '</div>' +
        '</div>';
    
    // Render tool permissions in settings
    renderSettingsToolPermissions();

    // Render system prompt editor (keeps the draft captured above)
    renderSystemPromptEditor(systemPromptDraft);

    // Render LLM endpoints + API providers lists
    renderLlmEndpointsList();
    renderApiProvidersList();

    // Render sub-agent tier alias mapping (Orchestrator §1)
    renderTierAliasSettings();

    // Render GitHub settings
    renderGitHubSettings();


    // Toolbar search (ui/046-settings-help-search.js): fill the slot once and
    // re-apply any active query to the freshly rendered sections.
    if (typeof ensurePageSearchToolbar === 'function') {
        ensurePageSearchToolbar('settings-toolbar-slot', { placeholder: t('Search settings\u2026'), label: t('Search settings'), inputClass: 'settings-search-input', onInput: 'settingsOnSearchInput', countId: 'settings-search-count' });
        applySettingsPageSearch();
    }
}

// Settings page onchange handlers for the global token-budget fields.
// Persist via saveGlobalMaxTokens / saveGlobalThinkingBudget
// (core/030-config.js — same IDB settings store as Context Window) and
// write the normalized value back into the input.
//
// VALIDATION CONTRACT (all the numeric settings-page fields): the raw value
// is parsed + clamped HERE, before it ever reaches save*(), so the number
// painted into the input, the in-memory global and the IDB settings row are
// always the SAME value. Previously a negative like -5 sailed through
// `parseInt(v) || DEFAULT` in core/030-config.js (it is truthy), so the store
// kept -5 while the guarded getter made the input display the default -- a
// lying UI plus bad persisted data. And there was no upper bound at all, so
// 99999999 persisted verbatim and was sent as max_tokens on EVERY request.
// Non-numeric/empty falls back to the default; a NEGATIVE value also falls back
// to the default (see _clampSettingNumber); any other out-of-range value clamps
// to the bound. Mirrors updateCacheTokenLimitFromK (ui/070-dashboard-ui.js), the
// one numeric field that already clamped.
var SETTINGS_NUMBER_LIMITS = {
    // Assumed context window. Floor is the input's existing min; ceiling 10M
    // tokens sits above the largest advertised model window (Llama 4 Scout
    // 10M, Gemini 2M), so no legitimate value is blocked while typo-scale
    // numbers are.
    contextWindow:  { min: 1000, max: 10000000 },
    // Max OUTPUT tokens per request. Ceiling 200k is comfortably above the
    // highest per-request output cap of any supported model (~128k).
    maxTokens:      { min: 1,    max: 200000 },
    // Reasoning budget -- same ceiling as maxTokens (a reasoning budget above
    // the output cap is meaningless). Floor is 0, NOT 1: 0 is the explicit
    // "thinking off" value (getGlobalThinkingBudget in core/030-config.js
    // returns it as-is; the request builder sends reasoning:{enabled:false}).
    thinkingBudget: { min: 0,    max: 200000 }
};

// parseInt + finite check + clamp. Non-numeric / empty -> fallback default.
//
// NEGATIVES ARE NOT CLAMPED, THEY FALL BACK. Clamping -5 to bounds.min looks
// tidy but is the worst possible outcome for these particular settings: it
// persists maxTokens = 1, and since the clamp now also writes the value back to
// the input and to IDB, the UI and the store agree on a number that makes every
// subsequent request send `max_tokens: 1` (an empty completion). A negative is
// not a mistyped magnitude the user meant to cap -- it is nonsense input, and
// nonsense input already has a defined behaviour here: the default.
// 0 is NOT negative and keeps clamping to bounds.min (unchanged behaviour) --
// for thinkingBudget bounds.min is 0, so 0 passes through as "thinking off".
// The Object.is check catches -0: parseInt('-0.5', 10) is -0, which is not < 0,
// so a small negative fraction would otherwise still clamp to bounds.min.
function _clampSettingNumber(value, bounds, fallback) {
    var n = parseInt(value, 10);
    if (!isFinite(n)) return fallback;
    if (n < 0 || Object.is(n, -0)) return fallback;
    return Math.max(bounds.min, Math.min(bounds.max, n));
}

async function updateGlobalMaxTokens(value) {
    var clamped = _clampSettingNumber(value, SETTINGS_NUMBER_LIMITS.maxTokens, DEFAULT_MAX_TOKENS);
    var normalized = await saveGlobalMaxTokens(clamped);
    var input = document.getElementById('settings-page-max-tokens');
    if (input) input.value = normalized;
}

async function updateGlobalThinkingBudget(value) {
    var clamped = _clampSettingNumber(value, SETTINGS_NUMBER_LIMITS.thinkingBudget, DEFAULT_THINKING_BUDGET);
    var normalized = await saveGlobalThinkingBudget(clamped);
    var input = document.getElementById('settings-page-thinking-budget');
    if (input) input.value = normalized;
}

// Settings-page wrapper for the Context Window field. Clamps FIRST, then
// delegates to updateAssumedContextTokens (ui/070-dashboard-ui.js) which
// persists via saveAssumedContextTokens, repaints the input and refreshes the
// context indicator. Because the value handed over is already valid, the
// input, the `assumedContextTokens` global and the IDB row cannot diverge.
async function updateAssumedContextTokensFromSettings(value) {
    var clamped = _clampSettingNumber(value, SETTINGS_NUMBER_LIMITS.contextWindow, ASSUMED_CONTEXT_TOKENS_DEFAULT);
    if (typeof updateAssumedContextTokens === 'function') {
        return await updateAssumedContextTokens(clamped);
    }
    return clamped;
}

// Sub-agent tier alias settings (Orchestrator §1). Renders one row per
// tier (small/medium/large) with a provider dropdown over apiProviders.
// The map lives in the IDB settings store (TIER_ALIASES_SETTING_KEY, see
// core/030-config.js); the SW re-hydrates it on every run-agent gate so
// spawn-time tier resolution picks changes up on the next run.
var TIER_ALIAS_HINTS = {
    small: N_('Cheap + fast — search fan-outs, summaries, doc lookups'),
    medium: N_('Balanced — general delegated work'),
    large: N_('Strongest — heavy implementation / debugging subs')
};
function renderTierAliasSettings() {
    var container = document.getElementById('tier-aliases-list');
    if (!container) return;
    var doRender = function() {
        var map = getTierAliasMap();
        var html = '';
        SUBAGENT_TIER_NAMES.forEach(function(tier) {
            var current = map[tier];
            // "Same" pseudo-option (TIER_ALIAS_SAME, core/030-config.js):
            // the tier follows the spawning agent's current model dynamically
            // — identical behavior to an explicit tier:'same' spawn.
            var isSame = (typeof TIER_ALIAS_SAME !== 'undefined' && current === TIER_ALIAS_SAME);
            var options = '<option value="' + TIER_ALIAS_SAME + '"' + (isSame ? ' selected' : '') + '>' + t('Same') + '</option>';
            var found = isSame;
            (apiProviders || []).forEach(function(p) {
                if (p.name === current) found = true;
                options += '<option value="' + escapeHtml(p.name) + '"' + (p.name === current ? ' selected' : '') + '>' + escapeHtml(p.name) + '</option>';
            });
            // Mapped provider no longer exists (deleted/renamed) — keep it
            // visible + selected so the user sees the stale mapping.
            if (!found && current) {
                options = '<option value="' + escapeHtml(current) + '" selected>' + t('{name} (missing)', {name: escapeHtml(current)}) + '</option>' + options;
            }
            // Show the built-in default explicitly so the user can tell an
            // override apart from the fallback (DEFAULT_TIER_ALIASES,
            // core/030-config.js; `large` defaults to Same).
            var _def = (typeof DEFAULT_TIER_ALIASES !== 'undefined') ? DEFAULT_TIER_ALIASES[tier] : '';
            var _defLabel = (typeof TIER_ALIAS_SAME !== 'undefined' && _def === TIER_ALIAS_SAME) ? t('Same') : (_def || '');
            html += '<div class="settings-page-row">' +
                '<div><div class="settings-page-row-label" style="text-transform:capitalize;">' + tier + '</div>' +
                '<div class="settings-page-row-hint">' + (TIER_ALIAS_HINTS[tier] ? t(TIER_ALIAS_HINTS[tier]) : '') + (_defLabel ? ' · ' + t('default: {name}', {name: escapeHtml(_defLabel)}) : '') + '</div></div>' +
                '<select onchange="setTierAlias(\'' + tier + '\', this.value)" style="padding: var(--space-2) var(--space-4);border:1px solid var(--border);border-radius:var(--radius-sm);font-size:var(--text-body-sm);">' +
                    options +
                '</select>' +
            '</div>';
        });
        container.innerHTML = html;
    };
    // First render on this page load: hydrate the stored overrides, then paint.
    if (subAgentTierAliases === null && typeof loadTierAliases === 'function') {
        loadTierAliases().then(doRender);
    } else {
        doRender();
    }
}
// A8B2-01: store ONLY explicit overrides. Copying getTierAliasMap()'s merged
// view pinned the other tiers' current defaults forever. Hydrate first so a
// pre-hydration change (model menu) never replaces the stored overrides.
async function setTierAlias(tier, providerName) {
    if (subAgentTierAliases === null && typeof loadTierAliases === 'function') await loadTierAliases();
    // TA-7: the stored overrides could not be read, so saving now would replace
    // them all with this one key. Refuse (resolve false; the callers ignore the
    // promise) and let the next change retry the read. A map that an earlier
    // good read hydrated still merges below.
    if (subAgentTierAliases === null && typeof subAgentTierAliasesReadFailed !== 'undefined' && subAgentTierAliasesReadFailed) {
        if (typeof showSnackbar === 'function') showSnackbar(t('Could not read the saved sub-agent tiers, so this change was not saved. Try again.'), 'error');
        return false;
    }
    var map = Object.assign({}, subAgentTierAliases || {});
    map[tier] = providerName;
    return saveTierAliases(map);
}
// "Reset to defaults" (section header button). Writes an EMPTY override map
// through saveTierAliases (core/030-config.js) — getTierAliasMap then fills
// every tier from DEFAULT_TIER_ALIASES, in the page AND in the SW (its gates
// re-run loadTierAliases, which reads the same IDB key). Then repaints.
async function resetTierAliases() {
    // A8B2-02: one click used to wipe every tier override with no undo; ask first.
    var ok = await showConfirmModal(t('Reset Sub-Agent Tiers'), t('Clear your tier overrides? small, medium and large will go back to the built-in defaults for every new sub-agent.'), 'warning');
    if (!ok) return;
    try {
        await saveTierAliases({});
    } catch (e) {
        if (typeof showSnackbar === 'function') showSnackbar(t('Could not reset sub-agent tiers: {error}', {error: String(e && e.message)}), 'error');
        return;
    }
    renderTierAliasSettings();
    if (typeof showSnackbar === 'function') showSnackbar(t('Sub-agent tiers reset to defaults'), 'info');
}

// GitHub settings UI
// S0B3-04: the deploy-folder row renders whether or not GitHub is connected
// (Reload / extension_build deploy without GitHub) and carries its own
// Disconnect, shown only while a folder is stored.
function _deployDirRowHtml() {
    return '<div class="settings-page-row" style="margin-top:var(--space-8);align-items:center;">' +
        '<div><div class="settings-page-row-label">' + t('Extension Deploy Folder') + '</div><div class="settings-page-row-hint">' + t('Point to your unpacked extension directory. Find it at {url} → your extension → the path shown under "ID".', {url: '<code>chrome://extensions</code>'}) + '</div></div>' +
        '<div style="display:flex;gap:var(--space-4);align-items:center;">' +
            '<button class="skills-action-btn" id="deploy-dir-btn" onclick="connectDeployDir()">' + t('Connect Folder') + '</button>' +
            '<button class="skills-action-btn danger" id="deploy-dir-disconnect-btn" onclick="disconnectDeployDir()" style="display:none">' + t('Disconnect') + '</button>' +
        '</div>' +
    '</div>';
}

async function renderGitHubSettings() {
    var container = document.getElementById('github-settings-container');
    if (!container) return;
    var gh = await loadGitHubSettings();
    if (gh.user && gh.token) {
        // Connected state
        container.innerHTML =
            '<div class="settings-page-row" style="align-items:center;">' +
                '<div style="display:flex;align-items:center;gap:var(--space-4);">' +
                    (gh.user.avatar_url ? '<img src="' + escapeHtml(gh.user.avatar_url) + '&s=32" style="width:32px;height:32px;border-radius:50%;" />' : '') +
                    '<div>' +
                        '<div class="settings-page-row-label">' + escapeHtml(gh.user.login) + '</div>' +
                        '<div class="settings-page-row-hint">' + escapeHtml(gh.instanceUrl || 'https://github.com') + '</div>' +
                    '</div>' +
                '</div>' +
                '<button class="skills-action-btn danger" onclick="disconnectGitHub()">' + t('Disconnect') + '</button>' +
            '</div>' +
            '<div style="margin-top:var(--space-8);">' +
                '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:var(--space-4);">' +
                    '<div class="settings-page-row-label">' + t('Repositories') + '</div>' +
                '</div>' +
                '<div id="github-repos-list" style="margin-bottom:var(--space-4);"></div>' +
                '<div style="display:flex;gap:var(--space-4);align-items:center;">' +
                    '<input type="text" id="github-add-repo-input" placeholder="owner/repo" aria-label="' + t('Repository (owner/repo)') + '" style="flex:1;padding:var(--space-2) var(--space-4);border:1px solid var(--border);border-radius:var(--radius-sm);font-size:var(--text-body-sm);background:var(--bg-secondary);color:var(--text-primary);" onkeydown="if(event.key===\'Enter\')cloneGitHubRepo()" />' +
                    '<input type="text" id="github-add-branch-input" placeholder="' + t('branch (optional)') + '" aria-label="' + t('Branch (optional)') + '" style="width:130px;padding:var(--space-2) var(--space-4);border:1px solid var(--border);border-radius:var(--radius-sm);font-size:var(--text-body-sm);background:var(--bg-secondary);color:var(--text-primary);" onkeydown="if(event.key===\'Enter\')cloneGitHubRepo()" />' +
                    '<button class="skills-action-btn" onclick="cloneGitHubRepo()">' + t('Clone') + '</button>' +
                '</div>' +
                '<div id="github-clone-status" role="status" aria-live="polite" style="font-size:var(--text-body-sm);margin-top:var(--space-2);"></div>' +
            '</div>' +
            _deployDirRowHtml();
        renderGitHubReposList();
        updateDeployDirButton();
    } else {
        // Not connected — show form
        var instanceVal = gh.instanceUrl || 'https://github.com';
        container.innerHTML =
            '<div class="settings-page-row">' +
                '<div><label class="settings-page-row-label" for="github-instance-url" style="display:block;">' + t('Instance URL') + '</label><div class="settings-page-row-hint">' + t('Use https://github.com for public GitHub') + '</div></div>' +
                '<input type="text" id="github-instance-url" value="' + escapeHtml(instanceVal) + '" placeholder="https://github.com" style="width:260px;padding:var(--space-2) var(--space-4);border:1px solid var(--border);border-radius:var(--radius-sm);font-size:var(--text-body-sm);background:var(--bg-secondary);color:var(--text-primary);" />' +
            '</div>' +
            '<div class="settings-page-row">' +
                '<div><label class="settings-page-row-label" for="github-pat-input" style="display:block;">' + t('Personal Access Token') + '</label><div class="settings-page-row-hint">' + t('Requires {scope} scope', {scope: '<code>repo</code>'}) + '</div></div>' +
                '<input type="password" id="github-pat-input" placeholder="ghp_..." style="width:260px;padding:var(--space-2) var(--space-4);border:1px solid var(--border);border-radius:var(--radius-sm);font-size:var(--text-body-sm);background:var(--bg-secondary);color:var(--text-primary);" onkeydown="if(event.key===\'Enter\')connectGitHub()" />' +
            '</div>' +
            '<div class="settings-page-row" style="justify-content:flex-end;gap:var(--space-4);">' +
                '<a id="github-generate-link" href="#" target="_blank" onclick="openGitHubTokenPage(event)" style="font-size:var(--text-body-sm);color:var(--accent);">' + t('Generate token') + '</a>' +
                '<button class="skills-action-btn" id="github-connect-btn" onclick="connectGitHub()">' + t('Connect') + '</button>' +
            '</div>' +
            '<div id="github-status-msg" role="status" aria-live="polite" style="font-size:var(--text-body-sm);margin-top:var(--space-2);"></div>' +
            _deployDirRowHtml();
        updateDeployDirButton();
    }
}

function openGitHubTokenPage(e) {
    e.preventDefault();
    var instanceInput = document.getElementById('github-instance-url');
    var instanceUrl = normalizeGitHubInstanceUrl(instanceInput && instanceInput.value); // TA-1: https:// default
    var url = instanceUrl + '/settings/tokens/new?scopes=repo&description=AppAgent';
    window.open(url, '_blank');
}

async function connectGitHub() {
    var btn = document.getElementById('github-connect-btn');
    if (btn && btn.disabled) return; // S8C-04: Enter while validating must not double-submit
    var statusMsg = document.getElementById('github-status-msg');
    var tokenInput = document.getElementById('github-pat-input');
    var instanceInput = document.getElementById('github-instance-url');
    if (!tokenInput || !tokenInput.value.trim()) {
        if (statusMsg) { statusMsg.style.color = 'var(--danger)'; statusMsg.textContent = t('Please enter a token'); }
        return;
    }
    var token = tokenInput.value.trim();
    // Normalize before validate/save so the stored githubInstanceUrl is
    // canonical — trailing-slash/case variants break the strict-equality API
    // base derivations (normalizeGitHubInstanceUrl: core/130-indexeddb.js).
    var instanceUrl = normalizeGitHubInstanceUrl(instanceInput && instanceInput.value);
    if (btn) btn.disabled = true;
    if (statusMsg) { statusMsg.style.color = 'var(--text-muted)'; statusMsg.textContent = t('Validating...'); }
    var result = await validateGitHubToken(token, instanceUrl);
    if (result.ok) {
        await saveGitHubSettings(token, instanceUrl, { login: result.login, avatar_url: result.avatar_url, name: result.name });
        renderGitHubSettings();
    } else {
        if (btn) btn.disabled = false;
        if (statusMsg) { statusMsg.style.color = 'var(--danger)'; statusMsg.textContent = result.error || t('Connection failed'); }
    }
}

async function disconnectGitHub() {
    // S8C-03: one click removed the only copy of the token - confirm first (Cancel keeps it).
    var gh = await loadGitHubSettings();
    var who = escapeHtml((gh.user && gh.user.login) || t('your GitHub account'));
    if (!await showConfirmModal(t('Disconnect GitHub'), t('Disconnect {account}? The stored access token is removed from this browser (GitHub shows a token only once, so you may need a new one). Local clones are kept.', {account: '<strong>' + who + '</strong>'}), 'danger')) return;
    try { await clearGitHubSettings(); }
    catch (e) { showSnackbar(t('Could not disconnect GitHub: {error}', {error: String((e && e.message) || e)}), 'error'); return; }
    await renderGitHubSettings();
    showSnackbar(t('GitHub disconnected'), 'info');
}

async function connectDeployDir() {
    // S0B3-02: "Grant access" re-grants the stored folder inside this click's
    // user activation; otherwise open the folder picker. TB-4: a 'denied' grant
    // also reads "Grant access" but cannot be re-requested (requestPermission
    // answers 'denied' without a prompt), so its click re-picks the folder.
    var btn = document.getElementById('deploy-dir-btn');
    var regrant = !!(btn && btn.dataset.state === 'prompt');
    try {
        var handle = regrant ? await getDeployDirHandle({ interactive: true }) : await pickDeployDir();
        if (regrant && !handle) updateDeployDirButton();
        if (handle) {
            updateDeployDirButton();
            // The Reload button is only meaningful in extension-dev mode — reveal it now
            // that a deploy folder is connected.
            if (typeof updateReloadBtnVisibility === 'function') updateReloadBtnVisibility();
        }
    } catch (e) {
        // S0B-14: picker/persist failures (not a cancel) are reported, never silent.
        showSnackbar(t('Could not connect folder: {error}', {error: String((e && e.message) || e)}), 'error');
        updateDeployDirButton();
    }
}

// S0B3-04: explicit Disconnect — forgets only the stored folder reference
// (nothing on disk is touched); a failure is reported, never silent.
async function disconnectDeployDir() {
    try {
        await clearDeployDirHandle();
    } catch (e) {
        showSnackbar(t('Could not disconnect folder: {error}', {error: String((e && e.message) || e)}), 'error');
    }
    await updateDeployDirButton();
    if (typeof updateReloadBtnVisibility === 'function') updateReloadBtnVisibility();
}

async function updateDeployDirButton() {
    var btn = document.getElementById('deploy-dir-btn');
    if (!btn) return;
    // S0B3-04: Disconnect is offered whenever a folder is stored.
    var disc = document.getElementById('deploy-dir-disconnect-btn');
    // S0B3-02: passive status (never prompts) — a stored folder whose grant
    // lapsed ('prompt' OR 'denied', TB-4) reads "Grant access", not "Connect
    // Folder"; the click re-grants ('prompt') or re-picks ('denied') it.
    if (typeof getDeployDirStatus === 'function') {
        var st = await getDeployDirStatus();
        btn.dataset.state = st.state;
        if (disc) disc.style.display = st.state === 'none' ? 'none' : '';
        if (st.state === 'granted') {
            btn.textContent = st.name;
            btn.classList.add('connected');
        } else {
            btn.textContent = st.state === 'none' ? t('Connect Folder') : t('Grant access');
            btn.classList.remove('connected');
        }
        return;
    }
    var handle = await getDeployDirHandle();
    if (disc) disc.style.display = handle ? '' : 'none';
    if (handle) {
        btn.textContent = handle.name;
        btn.classList.add('connected');
    } else {
        btn.textContent = t('Connect Folder');
        btn.classList.remove('connected');
    }
}

// Workspace recency is persisted as meta.last_used_at whenever resolveWorkspace
// selects an explicit/default workspace (the actual tool-use path). New clones
// initialize it too. Older rows safely fall back to cloned_at; rows with neither
// timestamp remain visible but are deferred until the pill is opened.
var _WS_RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
var _WS_EAGER_REFRESH_LIMIT = 5;
var _WS_REFRESH_CONCURRENCY = 3;
var _wsRemoteSyncInFlight = {};
var _wsRemoteSyncQueue = [];
var _wsRemoteSyncActive = 0;
var _wsDropdownSyncInFlight = null;

function _wsRecencyTimestamp(meta) {
    return Number(meta && (meta.last_used_at || meta.cloned_at)) || 0;
}

function _wsEagerRefreshKeys(metas) {
    var cutoff = Date.now() - _WS_RECENT_WINDOW_MS;
    return (metas || []).filter(function(m) { return _wsRecencyTimestamp(m) >= cutoff; })
        .sort(function(a, b) { return _wsRecencyTimestamp(b) - _wsRecencyTimestamp(a); })
        .slice(0, _WS_EAGER_REFRESH_LIMIT)
        .map(function(m) { return m.repo; });
}

async function _wsRunBounded(items, limit, worker) {
    var next = 0;
    var count = Math.min(Math.max(1, limit || 1), items.length);
    var runners = [];
    for (var i = 0; i < count; i++) {
        runners.push((async function() {
            while (next < items.length) {
                var item = items[next++];
                await worker(item);
            }
        })());
    }
    await Promise.all(runners);
}

function _wsDrainRemoteSyncQueue() {
    while (_wsRemoteSyncActive < _WS_REFRESH_CONCURRENCY && _wsRemoteSyncQueue.length) {
        var job = _wsRemoteSyncQueue.shift();
        _wsRemoteSyncActive++;
        Promise.resolve().then(job.run).then(job.resolve, job.reject).finally(function() {
            _wsRemoteSyncActive--;
            _wsDrainRemoteSyncQueue();
        });
    }
}

// One global UI scheduler owns every wsSyncWithRemote call. Settings, startup,
// focus/header refresh and dropdown batches all share these same three slots.
// The per-workspace map is populated before enqueueing, so queued and active
// requests are both single-flight.
function _wsSyncOnce(wk) {
    if (_wsRemoteSyncInFlight[wk]) return _wsRemoteSyncInFlight[wk];
    var scheduled = new Promise(function(resolve, reject) {
        _wsRemoteSyncQueue.push({
            // autoPull: fast-forward clean behind files so ↻ actually brings
            // the workspace up to date (dirty rows are never touched).
            run: function() { return wsSyncWithRemote(wk, { autoPull: true }); },
            resolve: resolve,
            reject: reject
        });
        _wsDrainRemoteSyncQueue();
    });
    _wsRemoteSyncInFlight[wk] = scheduled.finally(function() { delete _wsRemoteSyncInFlight[wk]; });
    return _wsRemoteSyncInFlight[wk];
}

function _wsLoadingHtml(label) {
    return '<span class="ws-refresh-indicator"><span class="dropdown-loading-spinner" aria-hidden="true"></span>' + escapeHtml(label || t('Refreshing…')) + '</span>';
}

// GitHub repos list in settings
async function renderGitHubReposList() {
    var container = document.getElementById('github-repos-list');
    if (!container) return;
    container.innerHTML = '<div class="ws-settings-loading">' + _wsLoadingHtml(t('Loading local workspaces…')) + '</div>';
    try {
        var database = await openDatabase();
        var tx = database.transaction([workspaceMetaStoreName], 'readonly');
        var store = tx.objectStore(workspaceMetaStoreName);
        var request = store.getAll();
        var repos = await new Promise(function(r) { request.onsuccess = function() { r(request.result || []); }; request.onerror = function() { r([]); }; });

        if (repos.length === 0) {
            container.innerHTML = '<div style="color:var(--text-muted);font-size:var(--text-body-sm);padding:var(--space-4) 0;">' + t('No repositories cloned yet.') + '</div>';
            return;
        }

        // Load LOCAL details concurrently so every repository becomes visible
        // without waiting for sequential per-workspace IndexedDB reads.
        var html = '';
        var eagerKeys = _wsEagerRefreshKeys(repos);
        var eagerSet = {};
        eagerKeys.forEach(function(k) { eagerSet[k] = true; });
        var repoData = await Promise.all(repos.map(async function(meta) {
            var wk = meta.repo;
            var githubRepo = meta.github_repo || parseWsKey(wk).repo;
            var pair = await Promise.all([getAllWorkspaceFiles(wk), wsGetIgnoreFilterLocal(wk)]);
            var files = pair[0];
            var isIgnored = pair[1];
            var totalFiles = files.length;
            var dirtyFiles = files.filter(function(f) { return f.dirty && !isIgnored(f.path); });
            var dirtyCount = dirtyFiles.length;
            var totalSize = 0;
            files.forEach(function(f) { totalSize += (f.content || '').length; });
            var sizeStr = totalSize > 1048576 ? (totalSize / 1048576).toFixed(1) + ' MB' : totalSize > 1024 ? (totalSize / 1024).toFixed(0) + ' KB' : totalSize + ' B';
            var pushedPrs = {};
            dirtyFiles.forEach(function(f) {
                if (f.pushed_pr && f.pushed_pr.url) {
                    var key = f.pushed_pr.url;
                    if (!pushedPrs[key]) pushedPrs[key] = { pr: f.pushed_pr, files: [] };
                    pushedPrs[key].files.push(f.path);
                }
            });
            var prLinks = Object.keys(pushedPrs).map(function(key) { return pushedPrs[key]; });
            var unpushedDirty = dirtyFiles.filter(function(f) { return !f.pushed_pr; });
            return { meta: meta, wk: wk, githubRepo: githubRepo, totalFiles: totalFiles, dirtyFiles: dirtyFiles, dirtyCount: dirtyCount, sizeStr: sizeStr, prLinks: prLinks, unpushedDirty: unpushedDirty, eager: !!eagerSet[wk] };
        }));

        for (var ri = 0; ri < repoData.length; ri++) {
            var rd = repoData[ri];

            // Remote sync status: eager only for recent MRU workspaces; older
            // local rows stay deferred until the workspace pill is opened.
            var syncSpanId = 'repo-sync-' + ri;

            // Dirty count for header line
            var dirtyLabel = rd.dirtyCount > 0 ? '<span style="color:var(--warning);">' + tn(rd.dirtyCount, '{count} modified', '{count} modified') + '</span>' : '';

            // File rows (same style as header dropdown)
            var detailHtml = '<div id="repo-detail-' + ri + '" style="margin-top:var(--space-2);">';
            // Rows are DOM-built after container.innerHTML below (via the shared
            // _dirtyFileRow, so the owning-chat chip + its click handler match
            // the header dropdown) — the div starts empty here.
            detailHtml += '</div>';

            html += '<div class="settings-page-row" data-wk="' + escapeHtml(rd.wk) + '" style="padding-top:var(--space-4);padding-bottom:var(--space-4);border-bottom:1px solid var(--border);align-items:flex-start;">' +
                '<div style="flex:1;min-width:0;">' +
                    '<div style="display:flex;align-items:center;gap:var(--space-4);">' +
                        '<div class="settings-page-row-label" style="margin:0;">' + escapeHtml(rd.githubRepo) + '</div>' +
                        '<span style="font-size:var(--text-caption);color:var(--text-muted);background:var(--bg-tertiary);padding:1px var(--space-3);border-radius:var(--radius-sm);">' + escapeHtml(rd.meta.branch) + '</span>' +
                    '</div>' +
                    '<div style="font-size:var(--text-caption);color:var(--text-muted);margin-top:var(--space-2);display:flex;gap:var(--space-6);flex-wrap:wrap;">' +
                        '<span>' + tn(rd.totalFiles, '{count} file', '{count} files') + '</span>' +
                        '<span>' + rd.sizeStr + '</span>' +
                        '<span id="' + syncSpanId + '" style="color:var(--text-muted);">' + (rd.eager ? _wsLoadingHtml(t('Refreshing…')) : t('Refreshes when workspace pill opens')) + '</span>' +
                        '<span id="repo-dirty-' + ri + '">' + dirtyLabel + '</span>' +
                    '</div>' +
                    detailHtml +
                '</div>' +
                '<div style="display:flex;gap:var(--space-3);align-items:center;flex-shrink:0;">' +
                    '<button class="skills-action-btn" onclick="_toggleWorkspacePinFromUi(\'' + escapeJsString(rd.wk) + '\')" title="' + (rd.meta.pinned ? t('Pinned — Reload and default resolution use this workspace. Click to unpin.') : t('Pin this workspace (Reload + default resolution will use it)')) + '" style="padding:var(--space-1) var(--space-4);font-size:var(--text-caption);' + (rd.meta.pinned ? '' : 'opacity:0.4;filter:grayscale(1);') + '">\uD83D\uDCCC</button>' +
                    '<button class="skills-action-btn" onclick="_recloneWorkspaceFromDropdown(\'' + escapeJsString(rd.githubRepo) + '\', \'' + escapeJsString(rd.meta.branch) + '\')" title="' + t('Re-clone (fetch latest)') + '" style="padding:var(--space-1) var(--space-4);font-size:var(--text-caption);">' + UI_ICONS.refresh + '</button>' +
                    '<button class="skills-action-btn danger" onclick="_deleteWorkspaceFromDropdown(\'' + escapeJsString(rd.wk) + '\')" title="' + t('Delete local clone') + '" style="padding:var(--space-1) var(--space-4);font-size:var(--text-caption);">' + UI_ICONS.trash + '</button>' +
                '</div>' +
            '</div>';
        }
        container.innerHTML = html;

        // Fill dirty-file rows with the shared DOM row builder (_dirtyFileRow):
        // string HTML can't carry the chat chip's click listener.
        for (var fi = 0; fi < repoData.length; fi++) {
            var fillEl = document.getElementById('repo-detail-' + fi);
            if (!fillEl) continue;
            (function(rdMeta) {
                repoData[fi].dirtyFiles.forEach(function(f) { fillEl.appendChild(_dirtyFileRow(f, rdMeta)); });
            })(repoData[fi].meta);
        }

        // Only the five most-recent workspaces used in the rolling last 7 days
        // refresh eagerly. Older rows remain visible from local data and are
        // refreshed, with bounded concurrency, when the workspace pill opens.
        var eagerJobs = [];
        for (var ci = 0; ci < repoData.length; ci++) {
            if (repoData[ci].eager) eagerJobs.push({ idx: ci, rd: repoData[ci] });
        }
        _wsRunBounded(eagerJobs, _WS_REFRESH_CONCURRENCY, function(job) {
                var idx = job.idx;
                var rd = job.rd;
                var el = document.getElementById('repo-sync-' + idx);
                if (!el) return Promise.resolve();
                return _wsSyncOnce(rd.wk).then(function(syncResult) {
                    if (!el || !el.parentNode) return;
                    if (syncResult && syncResult.deleted) {
                        // Workspace auto-removed (merged head branch) — drop its row.
                        var _rowEl = el.closest('.settings-page-row');
                        if (_rowEl) _rowEl.remove();
                        // The auto-delete pulled the BASE workspace internally — its
                        // racing sibling sync may have painted a stale "behind".
                        _refreshBaseRowAfterAutoDelete(syncResult, repoData);
                        return;
                    }
                    if (!syncResult) {
                        el.style.color = 'var(--text-muted)'; el.textContent = t('offline');
                        return;
                    }
                    var parts = [];
                    if (syncResult.behind) {
                        el.style.color = 'var(--warning)';
                        if (syncResult.behindFiles && syncResult.behindFiles.length > 0)
                            parts.push(tn(syncResult.behindFiles.length, '{count} behind', '{count} behind'));
                        if (syncResult.conflictFiles && syncResult.conflictFiles.length > 0)
                            parts.push(tn(syncResult.conflictFiles.length, '{count} conflict', '{count} conflicts'));
                        el.textContent = parts.length > 0 ? parts.join(' · ') : t('behind remote');
                    } else {
                        el.style.color = 'var(--success)';
                        el.textContent = t('up to date');
                    }
                    // Re-render file list after sync
                    wsGetIgnoreFilterLocal(rd.wk).then(function(isIgnored) {
                        // #1079: fresh meta (the sync may have stamped PRs merged).
                        Promise.all([getAllWorkspaceFiles(rd.wk), getWorkspaceMeta(rd.wk).catch(function() { return null; })]).then(function(_fm) {
                            var freshFiles = _fm[0] || [];
                            var freshMeta = _fm[1] || rd.meta;
                            var freshDirty = freshFiles.filter(function(f) { return f.dirty && !isIgnored(f.path); });
                            var countEl = document.getElementById('repo-dirty-' + idx);
                            if (countEl) {
                                countEl.innerHTML = freshDirty.length > 0 ? '<span style="color:var(--warning);">' + tn(freshDirty.length, '{count} modified', '{count} modified') + '</span>' : '';
                            }
                            var detailEl = document.getElementById('repo-detail-' + idx);
                            if (detailEl) {
                                // Same shared DOM row builder as the initial render —
                                // keeps the owning-chat chip on refreshed rows too.
                                detailEl.innerHTML = '';
                                freshDirty.forEach(function(f) { detailEl.appendChild(_dirtyFileRow(f, freshMeta)); });
                                var rows = '';
                                // Add behind/conflict files
                                if (syncResult.behindFiles) {
                                    rows += syncResult.behindFiles.map(function(bf) {
                                        var label = bf.remoteDeleted ? t('deleted on remote') : bf.isNew ? t('new on remote') : t('behind');
                                        return '<div class="ws-file-row"><span class="ws-file-path" title="' + escapeHtml(bf.path) + '">' + escapeHtml(bf.path) + '</span><span class="ws-file-badge behind">' + label + '</span></div>';
                                    }).join('');
                                }
                                if (syncResult.conflictFiles) {
                                    rows += syncResult.conflictFiles.map(function(cf) {
                                        return '<div class="ws-file-row"><span class="ws-file-path" title="' + escapeHtml(cf.path) + '">' + escapeHtml(cf.path) + '</span><span class="ws-file-badge conflict">' + t('conflict') + '</span></div>';
                                    }).join('');
                                }
                                detailEl.insertAdjacentHTML('beforeend', rows);
                            }
                        });
                    });
                }).catch(function() {
                    if (el && el.parentNode) { el.style.color = 'var(--text-muted)'; el.textContent = t('offline'); }
                });
        }).catch(function() {});
    } catch (e) {
        container.innerHTML = '<div style="color:var(--danger);font-size:var(--text-body-sm);">' + t('Error loading repos: {error}', {error: escapeHtml(e.message)}) + '</div>';
    }
}

// After a merge-lifecycle auto-delete, the engine has already synced+pulled
// the BASE workspace — repaint its (possibly stale) row in the settings list
// so the user doesn't see a lingering "N behind" badge.
function _refreshBaseRowAfterAutoDelete(syncResult, repoData) {
    if (!syncResult || !syncResult.base_synced || !syncResult.base_workspace) return;
    for (var bi = 0; bi < repoData.length; bi++) {
        if (repoData[bi].wk !== syncResult.base_workspace) continue;
        var bEl = document.getElementById('repo-sync-' + bi);
        if (bEl) { bEl.style.color = 'var(--success)'; bEl.textContent = t('up to date'); }
        var bDetail = document.getElementById('repo-detail-' + bi);
        if (bDetail) {
            var staleBadges = bDetail.querySelectorAll('.ws-file-badge.behind');
            for (var sj = staleBadges.length - 1; sj >= 0; sj--) {
                var staleRow = staleBadges[sj].closest('.ws-file-row');
                if (staleRow) staleRow.remove();
            }
        }
        break;
    }
}

var _ghSettingsCloneBusy = false; // S8C-02: Enter + Clone must not start parallel clones
async function cloneGitHubRepo() {
    var repoInput = document.getElementById('github-add-repo-input');
    var branchInput = document.getElementById('github-add-branch-input');
    var statusEl = document.getElementById('github-clone-status');
    if (!repoInput || !repoInput.value.trim()) {
        if (statusEl) { statusEl.style.color = 'var(--danger)'; statusEl.textContent = t('Enter a repo (owner/repo)'); }
        return;
    }
    var repo = repoInput.value.trim();
    var branch = (branchInput && branchInput.value.trim()) || undefined;
    if (repo.indexOf('/') === -1) {
        if (statusEl) { statusEl.style.color = 'var(--danger)'; statusEl.textContent = t('Format: owner/repo'); }
        return;
    }
    if (_ghSettingsCloneBusy) return;
    _ghSettingsCloneBusy = true;
    try {
        // RC16B-F1: never silently replace an existing (possibly dirty) clone.
        if (!(await _confirmReplaceExistingClone(repo, branch))) return;
        if (statusEl) { statusEl.style.color = 'var(--text-muted)'; statusEl.textContent = t('Cloning {repo}...', {repo: repo}); }
        try {
            var result = await wsClone(repo, branch);
            if (result.success) {
                if (statusEl) { statusEl.style.color = 'var(--success)'; statusEl.textContent = result.message; }
                repoInput.value = '';
                if (branchInput) branchInput.value = '';
                renderGitHubReposList();
            } else {
                if (statusEl) { statusEl.style.color = 'var(--danger)'; statusEl.textContent = result.error; }
            }
        } catch (e) {
            if (statusEl) { statusEl.style.color = 'var(--danger)'; statusEl.textContent = e.message; }
        }
    } finally {
        _ghSettingsCloneBusy = false;
    }
}

async function deleteGitHubRepo(repo) {
    // Remove the workspace from every in-memory surface immediately. Keep a
    // short-lived tombstone until persistence confirms (or rolls back) deletion.
    _wsPendingCacheDeletes[repo] = true;
    _deleteWsTerminalCache(null, repo);
    if (_wsDropdown) {
        var section = _wsDropdown.querySelector('[data-ws="' + CSS.escape(repo) + '"]');
        if (section) section.remove();
        _reconcileWsPrSection();
        if (Object.keys(_wsHeaderCaches).length === 0) hideWorkspaceDropdown();
    }
    _renderWsHeaderBadge();

    var container = document.getElementById('github-repos-list');
    if (container) {
        var rows = container.querySelectorAll('.settings-page-row[data-wk]');
        for (var i = 0; i < rows.length; i++) {
            if (rows[i].getAttribute('data-wk') === repo) { rows[i].remove(); break; }
        }
        if (!container.querySelector('.settings-page-row[data-wk]')) {
            container.innerHTML = '<div style="color:var(--text-muted);font-size:var(--text-body-sm);padding:var(--space-4) 0;">' + t('No repositories cloned yet.') + '</div>';
        }
    }

    try {
        await deleteLocalWorkspaceData(repo);
        var remainingMeta = await getWorkspaceMeta(repo);
        var remainingFiles = await getAllWorkspaceFiles(repo);
        if (remainingMeta || remainingFiles.length > 0) throw new Error('Local workspace data could not be fully removed');
        // Re-stamp the confirmed deletion so scans that began while persistence
        // was pending retain the tombstone after the pending guard is released.
        _deleteWsTerminalCache(null, repo);
        delete _wsPendingCacheDeletes[repo];
        try { gcWorkspaceBlobs(); } catch (e) {}
        try { AgentEvents.emit('workspaceMutated', { action: 'delete_local_workspace', repo: repo }); } catch (e2) {}
        await updateWorkspaceHeaderStatus();
        _reconcileDropdownSections();
        return { success: true };
    } catch (e) {
        // Restore every surface from persistence when cleanup did not complete.
        delete _wsPendingCacheDeletes[repo];
        await updateWorkspaceHeaderStatus();
        _reconcileDropdownSections();
        renderGitHubReposList();
        return { success: false, error: e && e.message ? e.message : String(e) };
    }
}

// ============================================
// Workspace header status indicator + dropdown
// ============================================
var _wsDropdown = null;
var _wsHeaderCaches = {}; // map of wk -> { wk, meta, dirtyCount, dirtyFiles, syncStatus, behindFiles, conflictFiles }
var _wsHeaderTerminalRevision = 0;
var _wsActiveLocalScans = []; // scan-scoped revision/tombstone guards; emptied when each local scan settles
var _wsPendingCacheDeletes = {}; // explicit deletes remain tombstoned until persistence confirms or rolls back
// True only in extension-dev mode (the extension_build skill tool is loaded AND a deploy
// folder is connected) — the same gate the Reload button uses. Resolved (async) when the
// dropdown opens and then read synchronously by _renderDropdownSection to decide whether
// to show the per-repo pin button.
var _wsExtDevMode = false;

// Helper: get summary for all workspaces (local only, no remote sync)
async function getAllWorkspaceSummaries() {
    var all = await getAllWorkspaceMetas();
    var summaries = [];
    for (var i = 0; i < all.length; i++) {
        var meta = all[i];
        var wk = meta.repo;
        var files = await getAllWorkspaceFiles(wk);
        var isIgnored = await wsGetIgnoreFilterLocal(wk);
        var dirtyFiles = files.filter(function(f) { return f.dirty && !isIgnored(f.path); });
        var prev = _wsHeaderCaches[wk];
        summaries.push({
            wk: wk,
            meta: meta,
            dirtyCount: dirtyFiles.length,
            dirtyFiles: dirtyFiles,
            syncStatus: prev ? prev.syncStatus : 'deferred',
            behindFiles: prev ? prev.behindFiles || [] : [],
            conflictFiles: prev ? prev.conflictFiles || [] : []
        });
    }
    return summaries;
}

// The merge auto-delete synced+pulled the base workspace inside the FORK's
// sync — reset the base's cached sync state so a stale "behind" (painted by
// a racing sibling sync) doesn't linger on the header badge/dropdown.
function _resetBaseCacheAfterAutoDelete(syncResult) {
    var bw = syncResult && syncResult.base_workspace;
    if (!bw || !syncResult.base_synced || !_wsHeaderCaches[bw]) return;
    _commitWsTerminalCache(bw, function() {
        _wsHeaderCaches[bw].syncStatus = 'up-to-date';
        _wsHeaderCaches[bw].behindFiles = [];
        _wsHeaderCaches[bw].conflictFiles = [];
    });
}

// Render header badge text from caches
function _renderWsHeaderBadge() {
    var els = [document.getElementById('ws-header-status'), document.getElementById('home-ws-header-status')];
    if (!els[0] && !els[1]) return;
    var gitBranch = typeof UI_ICONS !== 'undefined' ? UI_ICONS.gitBranch : '';

    var keys = Object.keys(_wsHeaderCaches);
    if (keys.length === 0) {
        els.forEach(function(el) { if (el) el.style.display = 'none'; });
        return;
    }

    var totalDirty = 0;
    var reposWithChanges = 0;
    var anyBehind = false;
    var anyRefreshing = false;
    keys.forEach(function(k) {
        var c = _wsHeaderCaches[k];
        totalDirty += c.dirtyCount;
        if (c.dirtyCount > 0) reposWithChanges++;
        if (c.syncStatus === 'behind') anyBehind = true;
        if (c.syncStatus === 'refreshing') anyRefreshing = true;
    });

    els.forEach(function(el) {
        if (!el) return;
        if (anyRefreshing) {
            el.className = 'ws-header-status modified';
            el.innerHTML = '<span class="ws-icon">' + gitBranch + '</span>' + _wsLoadingHtml(t('Refreshing…'));
        } else if (anyBehind) {
            el.className = 'ws-header-status modified';
            el.innerHTML = '<span class="ws-icon">' + gitBranch + '</span>' + t('behind');
        } else if (totalDirty > 0) {
            el.className = 'ws-header-status modified';
            var label = reposWithChanges > 1
                ? tn(reposWithChanges, '{count} repo', '{count} repos') + ' · ' + tn(totalDirty, '{count} modified', '{count} modified')
                : tn(totalDirty, '{count} modified', '{count} modified');
            el.innerHTML = '<span class="ws-icon">' + gitBranch + '</span>' + label;
        } else {
            el.className = 'ws-header-status synced';
            el.innerHTML = '<span class="ws-icon">' + gitBranch + '</span>' + t('clean');
        }
        el.style.display = '';
    });
}

function _beginWsLocalScan() {
    var scan = { revision: _wsHeaderTerminalRevision, changed: {} };
    _wsActiveLocalScans.push(scan);
    return scan;
}

function _endWsLocalScan(scan) {
    var idx = _wsActiveLocalScans.indexOf(scan);
    if (idx !== -1) _wsActiveLocalScans.splice(idx, 1);
}

function _commitWsTerminalCache(wk, mutation) {
    mutation();
    var revision = ++_wsHeaderTerminalRevision;
    _wsActiveLocalScans.forEach(function(scan) { scan.changed[wk] = revision; });
}

function _deleteWsTerminalCache(session, wk) {
    _commitWsTerminalCache(wk, function() { delete _wsHeaderCaches[wk]; });
    if (session) session.deleted[wk] = true;
}

function _applyWsLocalSummaries(summaries, scan, session) {
    var nextCaches = {};
    summaries.forEach(function(s) {
        if (_wsPendingCacheDeletes[s.wk] || (session && session.deleted[s.wk])) return;
        if (scan.changed[s.wk] > scan.revision) {
            // A terminal write won this race. Preserve its cache value, or preserve
            // its deletion as a tombstone when no cache entry remains.
            if (_wsHeaderCaches[s.wk]) nextCaches[s.wk] = _wsHeaderCaches[s.wk];
            return;
        }
        nextCaches[s.wk] = s;
    });
    // A terminal write may create/update a key omitted by the scan's old meta list.
    Object.keys(scan.changed).forEach(function(wk) {
        if (!_wsPendingCacheDeletes[wk] && !(session && session.deleted[wk]) && _wsHeaderCaches[wk]) {
            nextCaches[wk] = _wsHeaderCaches[wk];
        }
    });
    _wsHeaderCaches = nextCaches;
}

async function _refreshWsLocalCaches(session) {
    var scan = _beginWsLocalScan();
    try {
        var summaries = await getAllWorkspaceSummaries();
        _applyWsLocalSummaries(summaries, scan, session);
        return summaries;
    } finally {
        _endWsLocalScan(scan);
    }
}

// Quick local-only header update (no remote sync, fire-and-forget safe).
// Scan-scoped revisions preserve newer terminal writes without retaining per-key history.
// Coalesced: at most ONE local scan runs per page (getAllWorkspaceSummaries loads every
// clone's file contents). Calls arriving while it runs share ONE trailing scan, started in
// the same tick the running scan settles — the Reload build's parallel dist writes each
// emit workspaceMutated (twice in the origin tab), and one overlapping scan per event
// exhausted the renderer heap. Each returned promise settles only after a scan that STARTED
// after the call, so awaiting callers read fresh _wsHeaderCaches.
var _wsHeaderScanRunning = false;
var _wsHeaderScanTrailing = null; // { promise, resolve } shared by calls that arrived during a scan

function _startWsHeaderScan() {
    _wsHeaderScanRunning = true; // claimed before the scan body runs (re-entrant calls queue)
    var scan = (async function() {
        try {
            await _refreshWsLocalCaches(_wsRefreshSession);
            _renderWsHeaderBadge();
        } catch (e) {
            var els = [document.getElementById('ws-header-status'), document.getElementById('home-ws-header-status')];
            els.forEach(function(el) { if (el) el.style.display = 'none'; });
        }
    })();
    scan.then(_settleWsHeaderScan, _settleWsHeaderScan);
    return scan;
}

// Release the slot and start the trailing scan in the SAME tick, so no call can
// slip in between and start a second concurrent scan.
function _settleWsHeaderScan() {
    _wsHeaderScanRunning = false;
    var trailing = _wsHeaderScanTrailing;
    if (!trailing) return;
    _wsHeaderScanTrailing = null;
    trailing.resolve(_startWsHeaderScan());
}

async function updateWorkspaceHeaderStatus() {
    if (!_wsHeaderScanRunning) return _startWsHeaderScan();
    if (!_wsHeaderScanTrailing) {
        var trailing = {};
        trailing.promise = new Promise(function(resolve) { trailing.resolve = resolve; });
        _wsHeaderScanTrailing = trailing;
    }
    return _wsHeaderScanTrailing.promise;
}

// Header and dropdown refreshes join one batch session while any participant
// remains active. `covered` survives per-key completion until the whole session
// settles, so a late overlapping batch never re-fetches or repaints completed keys.
var _syncHdrInFlight = null;
var _wsRefreshSession = null;

function _joinWsRefreshBatch(session, showRefreshing) {
    session.participants++;
    var wasShowing = session.showRefreshing;
    try {
        if (showRefreshing !== false && !session.showRefreshing) {
            session.showRefreshing = true;
            _paintWsRefreshing(session, Object.keys(session.jobs));
        }
    } catch (e) {
        session.showRefreshing = wasShowing;
        _endWsRefreshBatch(session);
        throw e;
    }
    return session;
}

function _beginWsRefreshBatch(showRefreshing) {
    var session = _wsRefreshSession;
    if (!session) {
        session = { covered: {}, jobs: {}, deleted: {}, showRefreshing: false, participants: 0 };
        _wsRefreshSession = session;
    }
    return _joinWsRefreshBatch(session, showRefreshing);
}

function _endWsRefreshBatch(session) {
    if (session.participants > 0) session.participants--;
    if (session.participants === 0 && _wsRefreshSession === session) _wsRefreshSession = null;
}

function _renderWsDropdownKey(wk) {
    if (!_wsDropdown || !_wsHeaderCaches[wk]) return;
    var section = _wsDropdown.querySelector('[data-ws="' + CSS.escape(wk) + '"]');
    if (section) _renderDropdownSection(section, _wsHeaderCaches[wk]);
}

function _paintWsRefreshing(session, keys) {
    var previous = {};
    try {
        keys.forEach(function(wk) {
            if (!session.jobs[wk] || !_wsHeaderCaches[wk] || _wsHeaderCaches[wk].syncStatus === 'refreshing') return;
            previous[wk] = _wsHeaderCaches[wk].syncStatus;
            _wsHeaderCaches[wk].syncStatus = 'refreshing';
            _renderWsDropdownKey(wk);
        });
        if (Object.keys(previous).length) _renderWsHeaderBadge();
    } catch (e) {
        Object.keys(previous).forEach(function(wk) {
            if (_wsHeaderCaches[wk] && _wsHeaderCaches[wk].syncStatus === 'refreshing') {
                _wsHeaderCaches[wk].syncStatus = previous[wk];
            }
        });
        throw e;
    }
}

async function _applyWsRefreshResult(session, wk, syncResult) {
    if (syncResult && syncResult.deleted) {
        _deleteWsTerminalCache(session, wk);
        if (_wsDropdown) {
            var gone = _wsDropdown.querySelector('[data-ws="' + CSS.escape(wk) + '"]');
            if (gone) gone.remove();
        }
        _resetBaseCacheAfterAutoDelete(syncResult);
        if (syncResult.base_workspace) _renderWsDropdownKey(syncResult.base_workspace);
        _renderWsHeaderBadge();
        return;
    }
    var syncStatus = !syncResult ? 'offline' : syncResult.behind ? 'behind' : (syncResult.dirty_remaining > 0 ? 'modified' : 'up-to-date');
    var meta = await getWorkspaceMeta(wk);
    if (!meta) {
        _deleteWsTerminalCache(session, wk);
        _reconcileDropdownSections();
        _renderWsHeaderBadge();
        return;
    }
    var isIgnored = await wsGetIgnoreFilterLocal(wk);
    var files = await getAllWorkspaceFiles(wk);
    meta = await getWorkspaceMeta(wk);
    if (!meta) {
        _deleteWsTerminalCache(session, wk);
        _reconcileDropdownSections();
        _renderWsHeaderBadge();
        return;
    }
    var dirtyFiles = files.filter(function(f) { return f.dirty && !isIgnored(f.path); });
    _commitWsTerminalCache(wk, function() {
        _wsHeaderCaches[wk] = {
            wk: wk, meta: meta, dirtyCount: dirtyFiles.length, dirtyFiles: dirtyFiles,
            syncStatus: syncStatus,
            behindFiles: syncResult ? syncResult.behindFiles || [] : [],
            conflictFiles: syncResult ? syncResult.conflictFiles || [] : []
        };
    });
    _renderWsHeaderBadge();
    _renderWsDropdownKey(wk);
    if (_wsDropdown) _reconcileWsPrSection();
}

function _refreshWsKeyInSession(session, wk) {
    if (session.covered[wk]) return session.jobs[wk] || Promise.resolve();
    session.covered[wk] = true;
    var job = _wsSyncOnce(wk).then(function(syncResult) {
        return _applyWsRefreshResult(session, wk, syncResult);
    }).catch(function() {
        _commitWsTerminalCache(wk, function() {
            if (_wsHeaderCaches[wk]) _wsHeaderCaches[wk].syncStatus = 'offline';
        });
        _renderWsHeaderBadge();
        _renderWsDropdownKey(wk);
    }).finally(function() {
        delete session.jobs[wk];
    });
    session.jobs[wk] = job;
    if (session.showRefreshing) _paintWsRefreshing(session, [wk]);
    return job;
}

function _runWsRefreshBatch(session, keys) {
    return _wsRunBounded(keys, _WS_REFRESH_CONCURRENCY, function(wk) {
        return _refreshWsKeyInSession(session, wk);
    });
}

// Background header refresh: local state for every workspace, then remote state
// for the five most-recent workspaces used in the rolling last seven days.
// Pass false for routine nav/focus refreshes; explicit callers default to visible.
function syncAndUpdateWorkspaceHeader(showRefreshing) {
    if (_syncHdrInFlight) {
        if (showRefreshing !== false && _wsRefreshSession && !_wsRefreshSession.showRefreshing) {
            _wsRefreshSession.showRefreshing = true;
            _paintWsRefreshing(_wsRefreshSession, Object.keys(_wsRefreshSession.jobs));
        }
        return _syncHdrInFlight;
    }
    var session = _beginWsRefreshBatch(showRefreshing);
    _syncHdrInFlight = _syncAndUpdateWorkspaceHeaderInner(session).finally(function() {
        _syncHdrInFlight = null;
        _endWsRefreshBatch(session);
    });
    return _syncHdrInFlight;
}

async function _syncAndUpdateWorkspaceHeaderInner(session) {
    try {
        var summaries = await _refreshWsLocalCaches(session);
        _renderWsHeaderBadge();
        var eagerKeys = _wsEagerRefreshKeys(summaries.map(function(s) { return s.meta; }));
        await _runWsRefreshBatch(session, eagerKeys);
    } catch (e) {
        Object.keys(session.jobs).forEach(function(wk) {
            if (_wsHeaderCaches[wk] && _wsHeaderCaches[wk].syncStatus === 'refreshing') {
                _commitWsTerminalCache(wk, function() { _wsHeaderCaches[wk].syncStatus = 'offline'; });
            }
        });
        _renderWsHeaderBadge();
        if (_wsDropdown) _reconcileDropdownSections();
    }
}

async function toggleWorkspaceDropdown() {
    if (_wsDropdown) { hideWorkspaceDropdown(); return; }
    // Join quietly before any awaited local scan so an active header session
    // cannot settle while this open is suspended. Keep cached status visible.
    var session = _beginWsRefreshBatch(false);
    var sessionEnded = false;
    function endOpeningParticipant() {
        if (sessionEnded) return;
        sessionEnded = true;
        _endWsRefreshBatch(session);
    }
    try {
        // Only one header dropdown open at a time
        if (typeof closeAllHeaderMenus === 'function') closeAllHeaderMenus('workspace');
        // Open INSTANTLY from the cached header state (_wsHeaderCaches is kept warm
        // by startup + every sync). The user mostly wants dirty files / PR links,
        // which the cache already has — everything else refreshes lazily below.
        var hadCache = Object.keys(_wsHeaderCaches).length > 0;
        if (!hadCache) {
            // First-ever open with a cold cache: one local scan so we know what exists.
            await updateWorkspaceHeaderStatus();
        }
        showWorkspaceDropdown();

    // Lazy phase 1 — resolve extension-dev mode (gates the per-repo pin button,
    // same condition the Reload button is shown under) without blocking the
    // open. The value is sticky across opens, so pins render instantly from the
    // second open on; on a change we re-render the open sections in place.
    var extDevPromise;
    try { extDevPromise = (typeof _reloadRebuildsFromWorkspace === 'function') ? Promise.resolve(_reloadRebuildsFromWorkspace()) : Promise.resolve(false); }
    catch (e) { extDevPromise = Promise.resolve(false); }
    extDevPromise.then(function(v) {
        if (!!v !== _wsExtDevMode) { _wsExtDevMode = !!v; _reconcileDropdownSections(); }
    }).catch(function() {});

    // Lazy phase 2 — refresh local dirty files / PR links from IndexedDB and
    // reconcile the open dropdown in place (preserves collapse toggles).
    if (hadCache) {
        await updateWorkspaceHeaderStatus();
        _reconcileDropdownSections();
    }

        // Opening the pill is the explicit refresh gesture for ALL locally visible
        // workspaces, including deferred/older ones. Transfer the opening participant
        // into the dropdown batch without allowing the shared session to clear.
        _syncDropdownInBackground(session).catch(function() {});
        endOpeningParticipant();
    } catch (e) {
        endOpeningParticipant();
        throw e;
    }
}

// Repeated opens share one dropdown participant. If a header batch is already
// active, the dropdown joins its session: completed keys remain covered and
// pending keys keep refreshing without adding an opening spinner.
function _syncDropdownInBackground(joinedSession) {
    if (_wsDropdownSyncInFlight) return _wsDropdownSyncInFlight;
    var session = joinedSession && joinedSession === _wsRefreshSession
        ? _joinWsRefreshBatch(joinedSession, false)
        : _beginWsRefreshBatch(false);
    // Defer startup into the promise so a synchronous renderer/worker throw still
    // reaches the shared cleanup and cannot strand a participant or session.
    _wsDropdownSyncInFlight = Promise.resolve().then(function() {
        return _syncDropdownBatch(session, Object.keys(_wsHeaderCaches));
    }).finally(function() {
        _wsDropdownSyncInFlight = null;
        _endWsRefreshBatch(session);
    });
    return _wsDropdownSyncInFlight;
}

function _syncDropdownBatch(session, keys) {
    if (session.showRefreshing) _paintWsRefreshing(session, keys);
    return _runWsRefreshBatch(session, keys);
}

function hideWorkspaceDropdown() {
    if (_wsPrPollTimer) { clearInterval(_wsPrPollTimer); _wsPrPollTimer = null; }
    if (_wsDropdown) {
        _wsDropdown.remove();
        _wsDropdown = null;
        document.removeEventListener('click', _onClickOutsideWsDropdown, true);
    }
    if (typeof syncHeaderMenuExpanded === 'function') syncHeaderMenuExpanded();
}

function _onClickOutsideWsDropdown(e) {
    if (_wsDropdown && !_wsDropdown.contains(e.target) && !e.target.closest('#ws-header-status') && !e.target.closest('#home-ws-header-status')) {
        hideWorkspaceDropdown();
    }
}

function _getSyncLabel(syncStatus) {
    return syncStatus === 'up-to-date' ? '<span class="ws-sync up-to-date">✓ ' + t('synced') + '</span>' :
        syncStatus === 'behind' ? '<span class="ws-sync behind">' + t('behind remote') + '</span>' :
        syncStatus === 'modified' ? '<span class="ws-sync behind">' + t('local changes') + '</span>' :
        syncStatus === 'offline' ? '<span class="ws-sync">' + t('offline') + '</span>' :
        syncStatus === 'deferred' ? '<span class="ws-sync">' + t('opens to refresh') + '</span>' :
        '<span class="ws-sync">' + _wsLoadingHtml(t('Refreshing…')) + '</span>';
}

// Pin button HTML — filled (full opacity) for the pinned workspace, dimmed
// for the rest. Clicks are handled by the dropdown's delegated listener
// (showWorkspaceDropdown) via the data-pin-ws attribute.
function _wsPinBtnHtml(wk, pinned) {
    return '<button class="ws-pin-btn" data-pin-ws="' + escapeHtml(wk) + '" title="' +
        (pinned ? t('Pinned — Reload and default workspace resolution use this workspace. Click to unpin.') : t('Pin this workspace — Reload and default workspace resolution will use it.')) +
        '" style="background:none;border:none;cursor:pointer;padding:0 var(--space-2);font-size:12px;line-height:1;vertical-align:middle;' +
        (pinned ? '' : 'opacity:0.3;filter:grayscale(1);') + '">\uD83D\uDCCC</button>';
}

// Re-clone (fetch latest) button for a repo+branch. Clicks are handled by the dropdown's
// delegated listener (showWorkspaceDropdown) via the data-clone-* attributes.
function _wsCloneBtnHtml(repo, branch) {
    var icon = (typeof UI_ICONS !== 'undefined' && UI_ICONS.refresh) ? UI_ICONS.refresh : '\u21BB';
    return '<button class="ws-clone-btn" data-clone-repo="' + escapeHtml(repo) + '" data-clone-branch="' + escapeHtml(branch) +
        '" title="' + t('Re-clone this repo (fetch the latest from remote)') + '" style="background:none;border:none;cursor:pointer;padding:0 var(--space-2);line-height:1;vertical-align:middle;color:var(--text-secondary);">' + icon + '</button>';
}

function _wsDeleteBtnHtml(wk) {
    var icon = (typeof UI_ICONS !== 'undefined' && UI_ICONS.trash) ? UI_ICONS.trash : '\u00d7';
    return '<button class="ws-delete-btn" data-delete-ws="' + escapeHtml(wk) +
        '" title="' + t('Delete this local workspace') + '" aria-label="' + t('Delete local workspace {name}', {name: escapeHtml(wk)}) + '">' + icon + '</button>';
}

// Fresh dirty count for the re-clone / delete confirms (S8C-01): the Settings repo rows also
// use the wrappers below, and from there _wsHeaderCaches can be missing or stale. Same rule
// as the Settings rows (dirty and not gitignored). null = could not be checked (unknown).
async function _wsDirtyCountFresh(wk) {
    try {
        var pair = await Promise.all([getAllWorkspaceFiles(wk), wsGetIgnoreFilterLocal(wk)]);
        var isIgnored = pair[1];
        return pair[0].filter(function(f) { return f.dirty && !isIgnored(f.path); }).length;
    } catch (e) {
        return null;
    }
}

async function _deleteWorkspaceFromDropdown(wk) {
    var parsed = parseWsKey(wk);
    var cache = _wsHeaderCaches[wk];
    var fresh = await _wsDirtyCountFresh(wk);
    var dirtyCount = Math.max(cache ? (cache.dirtyCount || 0) : 0, fresh || 0);
    var dirtyWarning = dirtyCount > 0
        ? '<br><br><strong>' + (fresh === null
            ? tn(dirtyCount, 'This permanently discards {count} uncommitted local change (last known count; the current state could not be checked).', 'This permanently discards {count} uncommitted local changes (last known count; the current state could not be checked).')
            : tn(dirtyCount, 'This permanently discards {count} uncommitted local change.', 'This permanently discards {count} uncommitted local changes.')) +
            '</strong>'
        : '';
    if (fresh === null && dirtyCount === 0) dirtyWarning += '<br><br><strong>' + t('Any uncommitted local changes will be permanently discarded (they could not be checked).') + '</strong>';
    var confirmed = await showConfirmModal(t('Delete local workspace?'),
        t('Delete {workspace} from this browser?', {workspace: '<strong>' + escapeHtml(parsed.repo) + ' (' + escapeHtml(parsed.branch) + ')</strong>'}) + dirtyWarning +
        '<br><br>' + (dirtyCount > 0 ? t('Gitignored files (not counted above) and the workspace\u2019s PR tracking are deleted too. The GitHub repository and remote branch will not be deleted.') : t('Gitignored files and the workspace\u2019s PR tracking are deleted too. The GitHub repository and remote branch will not be deleted.')), 'danger');
    if (!confirmed) return;

    var result = await deleteGitHubRepo(wk);
    if (typeof showSnackbar === 'function') {
        if (result && result.success) showSnackbar(t('Deleted local workspace {repo} ({branch})', {repo: parsed.repo, branch: parsed.branch}));
        else showSnackbar(t('Delete failed: {error}', {error: (result && result.error) || t('unknown error')}), 'error');
    }
}

// Re-clone a repo from the workspace dropdown. Re-cloning replaces the local clone, so
// guard against silently discarding uncommitted changes, then report via snackbar (the
// Settings #github-clone-status element isn't present here).
async function _recloneWorkspaceFromDropdown(repo, branch) {
    var wk = repo + '::' + branch;
    var c = _wsHeaderCaches[wk];
    var fresh = await _wsDirtyCountFresh(wk);
    var n = Math.max(c ? (c.dirtyCount || 0) : 0, fresh || 0);
    if (n > 0 || fresh === null) {
        var rcP = {repo: escapeHtml(repo), branch: escapeHtml(branch)};
        var ok = await showConfirmModal(t('Re-clone {repo}?', {repo: repo}),
            (n > 0 ? tn(n, 'Re-cloning {repo} ({branch}) fetches the latest from remote and <strong>discards {count} local change</strong>.', 'Re-cloning {repo} ({branch}) fetches the latest from remote and <strong>discards {count} local changes</strong>.', rcP)
                : t('Re-cloning {repo} ({branch}) fetches the latest from remote and <strong>may discard local changes (they could not be checked)</strong>.', rcP)) +
            ' ' + t('Gitignored files (not counted) are replaced too; the workspace\u2019s PR tracking is kept. Continue?'), 'danger');
        if (!ok) return;
    }
    if (typeof showSnackbar === 'function') showSnackbar(t('Re-cloning {repo}\u2026', {repo: repo}));
    try {
        var result = await wsClone(repo, branch);
        if (result && result.success) {
            if (typeof showSnackbar === 'function') showSnackbar(t('Re-cloned {repo} ({branch})', {repo: repo, branch: branch}));
            if (typeof renderGitHubReposList === 'function') renderGitHubReposList();
            if (typeof updateWorkspaceHeaderStatus === 'function') await updateWorkspaceHeaderStatus();
        } else if (typeof showSnackbar === 'function') {
            showSnackbar(t('Re-clone failed: {error}', {error: (result && result.error) || t('unknown error')}), 'error');
        }
    } catch (e) {
        if (typeof showSnackbar === 'function') showSnackbar(t('Re-clone failed: {error}', {error: e && e.message ? e.message : String(e)}), 'error');
    }
}

// RC16B-F1: the Settings Clone form (cloneGitHubRepo) and the github_setup popup
// (tools/130 cloneGitHubRepoFromSetupModal) call wsClone, which REPLACES an existing clone of
// the same repo::branch (tools/020 wsClone): every local row goes, incl. uncommitted edits and
// gitignored files; the PR tracking (meta.prs) is kept (TA-2). Ask first, ALWAYS when a clone exists (the
// user asked to clone, not to replace). No branch OR an explicit (typed / prefilled) 'main' =
// main with wsClone's master fallback: wsClone switches to repo::master (and replaces THAT
// clone) whenever branch === 'main' and the remote has no main, so both keys are checked.
// true = go ahead, false = cancelled (Cancel / Escape / backdrop).
async function _confirmReplaceExistingClone(repo, branch) {
    var fb = !branch || branch === 'main'; // RC16B-F1 revision: typed 'main' falls back too
    var branches = fb ? ['main', 'master'] : [branch];
    var lines = [];
    for (var i = 0; i < branches.length; i++) {
        var wk = repo + '::' + branches[i];
        var c = _wsHeaderCaches[wk];
        if (!c && !(await getWorkspaceMeta(wk))) continue;
        var fresh = await _wsDirtyCountFresh(wk);
        var n = Math.max(c ? (c.dirtyCount || 0) : 0, fresh || 0);
        var rpP = {workspace: '<strong>' + escapeHtml(repo) + ' (' + escapeHtml(branches[i]) + ')</strong>'};
        lines.push(n > 0 ? tn(n, '{workspace}: <strong>permanently discards {count} uncommitted local change</strong>', '{workspace}: <strong>permanently discards {count} uncommitted local changes</strong>', rpP)
            : fresh === null ? t('{workspace}: <strong>may discard uncommitted local changes (they could not be checked)</strong>', rpP)
            : t('{workspace}: no uncommitted local changes found', rpP));
    }
    if (!lines.length) return true;
    return await showConfirmModal(t('Replace existing clone?'),
        t('Already cloned in this browser. Cloning again replaces the local clone.') + '<br><br>' + lines.join('<br>') +
        (fb ? '<br><br>' + (branch ? t('main is cloned, or master if the remote has no main.') : t('No branch entered: main is cloned, or master if the remote has no main.')) : '') +
        '<br><br>' + t('Gitignored files (not counted) are lost too; the workspace\u2019s PR tracking is kept. Continue?'), 'danger');
}

// Toggle a workspace pin from the UI — shared logic lives in setWorkspacePin
// (020-tool-execution.js), same code path as the `pin` workspace action.
async function _toggleWorkspacePinFromUi(wk) {
    // The toggle itself. A failure here USED to be swallowed by a bare
    // `catch (e) {}`, so a pin/unpin that never happened looked identical to
    // one that did. Surface it (same showSnackbar pattern as the re-clone
    // handler above). setWorkspacePin semantics are unchanged.
    try {
        var meta = await getWorkspaceMeta(wk);
        if (!meta) {
            if (typeof showSnackbar === 'function') showSnackbar(t('Pin failed: no local workspace metadata for {workspace}', {workspace: wk}), 'error');
            return;
        }
        await setWorkspacePin(wk, !!meta.pinned); // toggle
    } catch (e) {
        if (typeof showSnackbar === 'function') showSnackbar(t('Pin update failed: {error}', {error: e && e.message ? e.message : String(e)}), 'error');
        return;
    }
    // Refresh cached metas + re-render every open dropdown section (a pin
    // elsewhere may have been cleared by the single-pin invariant). Kept in a
    // SEPARATE try so a re-render hiccup is never mis-reported as a pin
    // failure -- the pin already succeeded -- but is not silent either.
    try {
        var all = await getAllWorkspaceMetas();
        all.forEach(function(m) { if (_wsHeaderCaches[m.repo]) _wsHeaderCaches[m.repo].meta = m; });
        if (_wsDropdown) {
            Object.keys(_wsHeaderCaches).forEach(function(k) {
                var section = _wsDropdown.querySelector('[data-ws="' + CSS.escape(k) + '"]');
                if (section) _renderDropdownSection(section, _wsHeaderCaches[k]);
            });
        }
        renderGitHubReposList();
    } catch (e2) {
        console.warn('[workspace-pin] pin saved but UI refresh failed', e2);
    }
}

// Total number of change rows shown for a workspace section (local dirty +
// conflicts + behind). Drives both the header count chip and the
// "> 5 changes" collapse-by-default rule for the top 3 workspaces.
function _wsSectionChangeCount(cache) {
    if (!cache) return 0;
    var d = cache.dirtyFiles ? cache.dirtyFiles.length : 0;
    var c = cache.conflictFiles ? cache.conflictFiles.length : 0;
    var b = cache.behindFiles ? cache.behindFiles.length : 0;
    return d + c + b;
}

// Deterministic hue (0-359) hashed from a chat id. The same chat always gets
// the same color, across renders and reloads, with no coordination needed —
// this is how edits from MULTIPLE chats are differentiated in the workspace
// dropdown: color groups files visually, the tooltip names the chat, and
// clicking the chip jumps straight to that chat.
function _wsChatHue(id) {
    var h = 0;
    for (var i = 0; i < id.length; i++) h = ((h * 31) + id.charCodeAt(i)) >>> 0;
    return h % 360;
}

// Hue for a chat id ROLLED UP to its root (main/parent) chat: a sub-agent's
// chip hashes the ROOT chat id, so all workers of one parent task share one
// color (a PR pushed by worker A with files edited by sibling worker B no
// longer renders two hues). Resolution reuses the tool-layer _wsRootChatId
// (tools/020-tool-execution.js — synchronous, in-memory sub-agent registry
// lookup with root_chat_id fast path + capped parent walk for nesting). NOT
// memoized on purpose: getByChatId is a small linear scan, and the registry
// can populate AFTER the first dropdown paint (SW hello snapshot race) — a
// cache would pin the un-rolled hue forever. Falls back to the chat's own
// hue when the resolver is unavailable or the chat is not a sub.
function _wsChatHueRoot(id) {
    var root = id;
    try {
        if (typeof _wsRootChatId === 'function') root = _wsRootChatId(id) || id;
    } catch (e) { /* resolver unavailable — use the chat's own hue */ }
    return _wsChatHue(root);
}

// Lazy PR-url → pushing-chat index, rebuilt by scanning chats' recorded push
// tool results. Retroactive fallback for dirty files pushed BEFORE the
// pushed_by_chat_id stamp existed (or whose stamp was lost). Memoized; a
// lookup miss triggers a rebuild at most once per 5s.
var _wsPrChatIdx = null;
var _wsPrChatIdxAt = 0;
function _wsPrChatLookup(prUrl) {
    if (!prUrl || typeof chats === 'undefined' || !chats) return null;
    var now = Date.now();
    // Rebuild on a miss (throttled to 5s) OR when the index is older than 60s
    // even on a hit — so renamed chats / later pushes refresh chip attribution.
    if (!_wsPrChatIdx || ((!_wsPrChatIdx[prUrl] || now - _wsPrChatIdxAt > 60000) && now - _wsPrChatIdxAt > 5000)) {
        _wsPrChatIdxAt = now;
        var idx = {};
        Object.keys(chats).forEach(function(cid) {
            var chat = chats[cid];
            if (!chat) return;
            // C2-ui SKEL-SCAN: a skeleton (no messages array) answers from its
            // stored row (slot 'prUrls'), then the PR chips re-render.
            var urls = (typeof skeletonScanValue === 'function')
                ? skeletonScanValue('prUrls', cid, chat, _wsPushedPrUrlsLive, [], _wsPrChatIdxRerender)
                : _wsPushedPrUrlsLive(chat);
            // Later pushes overwrite — the LAST pusher owns the chip.
            (urls || []).forEach(function(u) { idx[u] = { chatId: cid, chatTitle: chat.title || '' }; });
        });
        _wsPrChatIdx = idx;
    }
    return _wsPrChatIdx[prUrl] || null;
}
// PR urls pushed by one chat, in message order (small JSON: memoizable).
function _wsPushedPrUrlsLive(chat) {
    var urls = [];
    if (!chat || !chat.messages) return urls;
    chat.messages.forEach(function(msg) {
        if (msg.role !== 'tool' || typeof msg.content !== 'string') return;
        if (msg.content.indexOf('pr_url') === -1) return; // cheap prefilter
        try {
            var r = JSON.parse(msg.content);
            // Only actual pushes — workspace-status auto-delete results
            // also carry pr_url/pr_number but are NOT this chat's push.
            if (r && r.success && r.pr_url && r.pr_number && !r.auto_deleted) urls.push(r.pr_url);
        } catch (e) { /* not JSON — skip */ }
    });
    return urls;
}
// Skeleton scan landed: drop the index so the next lookup rebuilds with it.
function _wsPrChatIdxRerender() {
    _wsPrChatIdx = null;
    if (typeof _reconcileWsPrSection === 'function') { try { _reconcileWsPrSection(); } catch (e) { /* best effort */ } }
}

// Small color-coded chat chip for a dirty file row whose changes are tied to
// a chat: live uncommitted ownership (last_modified_by_chat_id, see cross-chat
// ownership in 020-tool-execution.js), or — after a push released that stamp —
// the pushing chat (pushed_by_chat_id, with a retroactive scan of recorded
// push results as last resort). Click → open that chat. Include the current
// chat so attribution stays consistent across file statuses and chat selection;
// a chip for an unresolvable chat renders muted/inert.
//
// COLOR encodes the MAIN (root/parent) chat of the attributed chat's lineage,
// not the individual worker: files touched by different sub-agents of the
// same parent task share ONE hue (see _wsChatHueRoot). The tooltip keeps the
// worker's name for provenance — only the color rolls up.
//
// Chat resolution falls back to the sub-agent registry: a worker chat can be
// missing from the in-memory `chats` map (never-persisted / reaped sub, or a
// post-reload race where the dropdown paints before the SW hello snapshot
// repopulates `chats`) while its registry record still exists — those chips
// stay clickable and name the worker instead of rendering as "gone".
function _wsResolveChatRef(cid) {
    if (typeof chats !== 'undefined' && chats && chats[cid]) {
        return { title: chats[cid].title || '', isSub: !!chats[cid].isSubAgent };
    }
    try {
        if (typeof SubAgents !== 'undefined' && SubAgents && SubAgents.getByChatId) {
            var rec = SubAgents.getByChatId(cid);
            if (rec) return { title: rec.name || '', isSub: true };
        }
    } catch (e) { /* registry unavailable — treat as unknown */ }
    return null;
}

function _wsChatChip(f) {
    var cid = f.last_modified_by_chat_id;
    var stampTitle = f.last_modified_by_chat_title;
    var pushed = false;
    if (!cid && f.pushed_by_chat_id) {
        cid = f.pushed_by_chat_id;
        stampTitle = f.pushed_by_chat_title;
        pushed = true;
    }
    if (!cid && f.pushed_pr && f.pushed_pr.url) {
        var hit = _wsPrChatLookup(f.pushed_pr.url);
        if (hit) { cid = hit.chatId; stampTitle = hit.chatTitle; pushed = true; }
    }
    if (!cid) return null;
    var ref = _wsResolveChatRef(cid);
    var known = !!ref;
    var isWorker = !!(ref && ref.isSub);
    var title = stampTitle || (ref && ref.title) || t('Untitled chat');
    var chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'ws-file-chat' + (!known ? ' gone' : '');
    chip.style.setProperty('--chat-hue', String(_wsChatHueRoot(cid)));
    // Truthful verb: when the attributed chat is the EDITOR but a DIFFERENT
    // chat pushed the PR (pushed_pr.chatId is the actual pusher, stamped in
    // prInfo at push time), say "Edited … · pushed in PR #N" instead of the
    // misleading "Pushed by" (the editor never pushed anything).
    var whoP = {title: title, number: (f.pushed_pr && f.pushed_pr.number) ? f.pushed_pr.number : ''};
    var hasPrNum = !!whoP.number;
    var head;
    if (!pushed) {
        head = isWorker ? t('Edited by worker \u201c{title}\u201d', whoP) : t('Edited by chat \u201c{title}\u201d', whoP);
    } else if (f.pushed_pr && f.pushed_pr.chatId && f.pushed_pr.chatId !== cid) {
        head = (isWorker ? t('Edited by worker \u201c{title}\u201d', whoP) : t('Edited by chat \u201c{title}\u201d', whoP)) +
            ' \u00b7 ' + (hasPrNum ? t('pushed in PR #{number}', whoP) : t('pushed by another chat'));
    } else if (hasPrNum) {
        head = isWorker ? t('Pushed (PR #{number}) by worker \u201c{title}\u201d', whoP) : t('Pushed (PR #{number}) by chat \u201c{title}\u201d', whoP);
    } else {
        head = isWorker ? t('Pushed by worker \u201c{title}\u201d', whoP) : t('Pushed by chat \u201c{title}\u201d', whoP);
    }
    chip.title = head + ' \u2014 ' + (!known ? t('chat not loaded (may be deleted or a background worker)') : t('click to open'));
    chip.innerHTML = (typeof UI_ICONS !== 'undefined' && UI_ICONS.chat) ? UI_ICONS.chat : '\ud83d\udcac';
    chip.addEventListener('click', function(ev) {
        ev.stopPropagation();
        if (!known) return;
        if (typeof hideWorkspaceDropdown === 'function') hideWorkspaceDropdown();
        if (typeof selectChat === 'function') selectChat(cid);
    });
    return chip;
}

// Shared row builder for a dirty file (status badge + optional PR link +
// color-coded owning-chat chip).
// `meta` (optional): the workspace meta — a pushed_pr whose meta.prs entry is
// merged gets no badge (#1079: the stamp is stale until the next sync clears it).
function _wsPushedPrMerged(f, meta) {
    if (!f || !f.pushed_pr) return false;
    if (f.pushed_pr_merged || f.pushed_pr.state === 'merged') return true;
    var prs = meta && Array.isArray(meta.prs) ? meta.prs : [];
    for (var i = 0; i < prs.length; i++) {
        var p = prs[i];
        if (p && p.number === f.pushed_pr.number && (p.state === 'merged' || p.merged_at)) return true;
    }
    return false;
}

function _dirtyFileRow(f, meta) {
    var badge = f.deleted ? '<span class="ws-file-badge deleted">' + t('deleted') + '</span>' :
        (!f.sha && !f.deleted) ? '<span class="ws-file-badge new">' + t('new') + '</span>' :
        '<span class="ws-file-badge modified">' + t('modified') + '</span>';
    var prLink = '';
    if (f.pushed_pr && f.pushed_pr.url && !_wsPushedPrMerged(f, meta)) {
        var _csp = !!f.changed_since_push;
        prLink = '<a class="ws-file-pr' + (_csp ? ' ws-file-pr--changed' : '') + '" href="' + escapeHtml(f.pushed_pr.url) + '" target="_blank" onclick="event.stopPropagation()"' + (_csp ? ' title="Edited after it was pushed \u2014 push again to update the PR"' : '') + '>PR #' + f.pushed_pr.number + (_csp ? ' \u00b7 changed since push' : '') + '</a>';
    }
    var row = document.createElement('div');
    row.className = 'ws-file-row';
    row.innerHTML = '<span class="ws-file-path" title="' + escapeHtml(f.path) + '">' + escapeHtml(f.path) + '</span>' + badge + prLink;
    var chip = _wsChatChip(f);
    if (chip) row.appendChild(chip);
    return row;
}

// ---- "Pull requests" section (top of the workspace dropdown) ----
// Lists PRs known to the extension (not just this chat's): the union of
// all workspaces' durable meta.prs (written by wsPush / _wfMaybeTrackGitHubPr,
// tools/020-tool-execution.js), read synchronously from _wsHeaderCaches, plus
// any extra entries from the sidebar's async IDB union (_sidebarMetaPRs,
// 120-ui-utils.js; its loader is kicked when the dropdown opens). Filter
// (_wsFilterDropdownPRs): every non-merged PR (open / merging / closed) is
// shown; merged PRs only when merged TODAY (local calendar day) — merged_at
// comes from _sidebarPRMergedAt (GitHub refresh / merge button) or the meta
// stamp; a merged PR with no timestamp is hidden. Rows reuse the
// version-sidebar PR item markup (.pr-sidebar-*, 11-version.css). Open PRs
// with pushed files expand to the workspace files whose pushed_pr points at them.
var _wsPrExpanded = {}; // PR url -> true while the user keeps it expanded
// At most _WS_PR_LIMIT RECENT rows render; PRs whose last activity is older
// than _WS_PR_STALE_MS (7 days, see _wsSplitDropdownPRs) always go behind the
// "View more (N)" button at the end of the section ("Collapse" folds back).
// _wsPrShowAll survives the poll re-renders and resets each time the
// dropdown opens.
var _WS_PR_LIMIT = 7;
var _WS_PR_STALE_MS = 7 * 24 * 3600 * 1000;
var _wsPrShowAll = false;
// While the dropdown is open, a light poll re-renders the PR section when a
// PR state (_sidebarPRState: merge / background GitHub refresh), a merge
// timestamp or the async meta union changes — those paths only call
// renderVersionSidebar, which does NOT touch this section.
var _wsPrPollTimer = null;
var _wsPrPollSig = '';
function _wsPrSectionSig() {
    return _wsDropdownPRs().map(function(p) { return p.url + '=' + _wsPrState(p) + ':' + p.files.length + ':' + (_wsPrActivityAt(p) || ''); }).join('|');
}

function _wsPrRepoFromUrl(url) {
    var m = /^https?:\/\/[^\/]+\/(.+?\/.+?)\/pull\/(\d+)(\/|$|[?#])/.exec(String(url || ''));
    return m ? m[1] : null;
}

// Pure: collect PRs + their pushed files from header caches. extraPRs
// (optional) = additional meta.prs-shaped entries (deduped by url).
// Returns [{url, number, title, branch, base, chatId, metaState, files:[{f, meta}]}]
// sorted newest first (meta.prs carries no timestamp: highest PR number
// first, which is creation order within a repo).
function _wsCollectDropdownPRs(caches, extraPRs) {
    caches = caches || {};
    var out = [], byUrl = {};
    function add(p, base) {
        if (!p || !p.url) return;
        var cur = byUrl[p.url];
        var st = (p.state === 'merged' || p.merged_at) ? 'merged' : (p.state === 'closed' ? 'closed' : '');
        if (cur) {
            if (!cur.metaState && st) cur.metaState = st;
            if (!cur.mergedAt && p.merged_at) cur.mergedAt = p.merged_at;
            if (!cur.base && (p.base || base)) cur.base = p.base || base;
            if (!cur.chatId && p.chatId) cur.chatId = p.chatId;
            var act = _wsLatestTs(p.pushed_at, p.created_at);
            if (act && (!cur.activityAt || _wsLatestTs(cur.activityAt, act) !== cur.activityAt)) cur.activityAt = act;
            return;
        }
        cur = { url: p.url, number: p.number, title: p.title || p.branch || '', branch: p.branch || '',
            base: p.base || base || '', chatId: p.chatId || null, metaState: st, mergedAt: p.merged_at || null,
            activityAt: _wsLatestTs(p.pushed_at, p.created_at), files: [] };
        byUrl[p.url] = cur;
        out.push(cur);
    }
    var keys = Object.keys(caches);
    keys.forEach(function(wk) {
        var c = caches[wk], meta = c && c.meta;
        if (!meta || !Array.isArray(meta.prs)) return;
        var base = meta.branch || (wk.indexOf('::') >= 0 ? wk.slice(wk.lastIndexOf('::') + 2) : '');
        meta.prs.forEach(function(p) { add(p, base); });
    });
    (extraPRs || []).forEach(function(p) { add(p, ''); });
    keys.forEach(function(wk) {
        var c = caches[wk];
        var repo = (c && c.meta && c.meta.github_repo) || (wk.indexOf('::') >= 0 ? wk.slice(0, wk.lastIndexOf('::')) : wk);
        ((c && c.dirtyFiles) || []).forEach(function(f) {
            var pp = f && f.pushed_pr;
            if (!pp) return;
            var hit = (pp.url && byUrl[pp.url]) || null;
            if (!hit && pp.number) {
                for (var i = 0; i < out.length; i++) {
                    if (out[i].number === pp.number && _wsPrRepoFromUrl(out[i].url) === repo) { hit = out[i]; break; }
                }
            }
            if (hit) hit.files.push({ f: f, meta: (c && c.meta) || null });
        });
    });
    out.sort(function(a, b) { return (Number(b.number) || 0) - (Number(a.number) || 0) || (a.url < b.url ? -1 : a.url > b.url ? 1 : 0); });
    return out;
}

// Pure: the most recent of the given timestamps (ISO / ms / Date), returned
// as passed in; unparseable / missing values are ignored; none → null.
function _wsLatestTs() {
    var best = null, bestMs = -Infinity;
    for (var i = 0; i < arguments.length; i++) {
        var v = arguments[i];
        if (v == null || v === '') continue;
        var ms = new Date(v).getTime();
        if (!isNaN(ms) && ms > bestMs) { bestMs = ms; best = v; }
    }
    return best;
}

// Pure: split the (filtered, sorted) dropdown PR list into the rows shown by
// default and the rows behind "View more". A PR is STALE when its activity
// timestamp (activityOf) is older than staleMs before `now`; stale PRs are
// always hidden. A PR without a timestamp counts as recent (legacy meta.prs
// entries carry none). Recent PRs beyond `limit` are hidden too. Hidden rows
// keep the input order (recent overflow first, then stale).
// opts: { now, limit, staleMs, activityOf(pr) } → { shown: [], hidden: [] }
function _wsSplitDropdownPRs(prs, opts) {
    opts = opts || {};
    var now = opts.now != null ? new Date(opts.now).getTime() : Date.now();
    var limit = opts.limit != null ? opts.limit : _WS_PR_LIMIT;
    var staleMs = opts.staleMs != null ? opts.staleMs : _WS_PR_STALE_MS;
    var activityOf = opts.activityOf || function(p) { return p.activityAt || null; };
    var recent = [], stale = [];
    (prs || []).forEach(function(p) {
        var ts = activityOf(p);
        var ms = ts ? new Date(ts).getTime() : NaN;
        if (!isNaN(ms) && now - ms > staleMs) stale.push(p); else recent.push(p);
    });
    return { shown: recent.slice(0, limit), hidden: recent.slice(limit).concat(stale) };
}

// Age reference for a dropdown PR: merged → its merge time; otherwise the
// latest of the durable push/creation stamp and the live GitHub updated_at
// (_sidebarPRActivityAt, 120-ui-utils.js). null when nothing is known.
function _wsPrActivityAt(pr) {
    if (_wsPrState(pr) === 'merged') return _wsPrMergedAt(pr);
    var live = (typeof _sidebarPRActivityAt !== 'undefined' && _sidebarPRActivityAt) ? _sidebarPRActivityAt[pr.url] : null;
    return _wsLatestTs(pr.activityAt, live);
}

// Pure: true when `ts` (ISO string / ms / Date) falls on the same LOCAL
// calendar day as `now` (ms or Date). Unparseable / missing ts → false.
function _wsIsSameLocalDay(ts, now) {
    if (!ts) return false;
    var d = new Date(ts), n = new Date(now);
    if (isNaN(d.getTime()) || isNaN(n.getTime())) return false;
    return d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
}

// Pure filter for the dropdown PR list: keep every PR that is not merged
// (open / merging / closed); keep a merged PR only when it was merged today
// (local day of `now`). A merged PR without a timestamp is hidden.
// opts: { now (ms|Date, default Date.now()), stateOf(pr), mergedAtOf(pr) }
// — defaults read pr.metaState / pr.mergedAt (the _wsCollectDropdownPRs shape).
function _wsFilterDropdownPRs(prs, opts) {
    opts = opts || {};
    var now = opts.now != null ? opts.now : Date.now();
    var stateOf = opts.stateOf || function(p) { return p.metaState || 'open'; };
    var mergedAtOf = opts.mergedAtOf || function(p) { return p.mergedAt || null; };
    return (prs || []).filter(function(p) {
        if (stateOf(p) !== 'merged') return true;
        return _wsIsSameLocalDay(mergedAtOf(p), now);
    });
}

// Live merge timestamp (_sidebarPRMergedAt, 120-ui-utils.js) wins over the
// durable meta stamp.
function _wsPrMergedAt(pr) {
    var live = (typeof _sidebarPRMergedAt !== 'undefined' && _sidebarPRMergedAt) ? _sidebarPRMergedAt[pr.url] : null;
    return live || pr.mergedAt || null;
}

function _wsDropdownPRs(now) {
    var extra = (typeof _sidebarMetaPRs !== 'undefined' && Array.isArray(_sidebarMetaPRs)) ? _sidebarMetaPRs : [];
    return _wsFilterDropdownPRs(_wsCollectDropdownPRs(_wsHeaderCaches, extra),
        { now: now, stateOf: _wsPrState, mergedAtOf: _wsPrMergedAt });
}

// Live state wins (_sidebarPRState, kept by the sidebar refresh/merge
// flow); else the durable meta stamp; else open.
function _wsPrState(pr) {
    var live = (typeof _sidebarPRState !== 'undefined' && _sidebarPRState) ? _sidebarPRState[pr.url] : null;
    return live || pr.metaState || 'open';
}

function _wsPrChatChipHtml(pr) {
    var cid = pr.chatId, stampTitle = '';
    if (!cid) {
        var hit = _wsPrChatLookup(pr.url);
        if (hit) { cid = hit.chatId; stampTitle = hit.chatTitle; }
    }
    if (!cid) return '';
    var ref = _wsResolveChatRef(cid);
    var mine = (typeof currentChatId !== 'undefined' && currentChatId === cid);
    var title = (ref && ref.title) || stampTitle || t('Untitled chat');
    var label = mine ? t('This chat') : title;
    var tip = mine ? t('This chat') :
        (ref && ref.isSub ? t('Pushed by worker \u201c{title}\u201d', { title: title }) : t('Pushed by chat \u201c{title}\u201d', { title: title })) +
        ' \u2014 ' + (ref ? t('click to open') : t('chat not loaded (may be deleted or a background worker)'));
    var icon = (typeof UI_ICONS !== 'undefined' && UI_ICONS.chat) ? UI_ICONS.chat : '';
    return ' <button type="button" class="ws-file-chat ws-pr-chat' + (ref ? '' : ' gone') + '" style="--chat-hue:' + _wsChatHueRoot(cid) + '"' +
        (ref ? ' data-pr-chat="' + escapeHtml(cid) + '"' : '') + ' title="' + escapeHtml(tip) + '">' + icon +
        '<span class="ws-pr-chat-name">' + escapeHtml(label) + '</span></button>';
}

function _wsPrRowHtml(pr) {
    var I = (typeof UI_ICONS !== 'undefined') ? UI_ICONS : {};
    var st = _wsPrState(pr);
    var isOpen = st === 'open';
    var expandable = isOpen && pr.files.length > 0; // nothing to expand without pushed files
    var num = escapeHtml(String(pr.number));
    var title = pr.title || t('PR #{number}', { number: pr.number });
    var h = '<div class="pr-sidebar-item ws-pr-row">';
    if (expandable) h += '<span class="ws-collapse-chevron" aria-hidden="true">' + (I.chevronRight || '') + '</span>';
    h += '<span class="pr-sidebar-icon">' + (I.gitBranch || '') + '</span>';
    h += '<span class="pr-sidebar-info"><span class="pr-sidebar-title" title="' + escapeHtml(title) + '">' + escapeHtml(title) + '</span>';
    h += '<span class="pr-sidebar-meta">#' + num + (pr.base ? ' \u00b7 \u2192 ' + escapeHtml(pr.base) : '') + _wsPrChatChipHtml(pr) + '</span></span>';
    if (isOpen) {
        h += '<span class="ws-change-count" title="' + tn(pr.files.length, '{count} file', '{count} files') + '">' + pr.files.length + '</span>';
        h += '<button type="button" class="pr-sidebar-merge-btn" data-pr-url="' + escapeHtml(pr.url) + '" title="' + t('Merge PR #{number} and sync workspace', { number: num }) + '">' + (I.gitMerge || '') + '</button>';
    } else if (st === 'merged') {
        h += '<span class="pr-sidebar-state merged" title="' + t('Merged') + '">' + (I.gitMerge || '') + ' ' + t('Merged') + '</span>';
    } else if (st === 'merging') {
        h += '<span class="pr-sidebar-state merging" title="' + t('Merging\u2026') + '">' + (I.spinner || '') + '</span>';
    } else {
        h += '<span class="pr-sidebar-state closed" title="' + t('Closed without merging') + '">' + (I.close || '') + ' ' + t('Closed') + '</span>';
    }
    h += '<a class="pr-sidebar-open" href="' + escapeHtml(pr.url) + '" target="_blank" rel="noopener noreferrer" title="' + escapeHtml(pr.url) + '">' + (I.externalLink || '') + '</a>';
    h += '</div>';
    return h;
}

// Create/refresh/remove the PR section pinned to the TOP of the dropdown
// (before the "Repositories" band). Hidden when no PR is known. Re-rendered
// on every cache reconcile and on PR state changes (_wsPrPollTimer while the
// dropdown is open). Expand state survives re-renders.
function _reconcileWsPrSection() {
    if (!_wsDropdown) return;
    var prs = _wsDropdownPRs();
    var sec = _wsDropdown.querySelector('.ws-pr-section');
    if (prs.length === 0) { if (sec) sec.remove(); return; }
    if (!sec) {
        sec = document.createElement('div');
        sec.className = 'ws-pr-section';
        _wsDropdown.insertBefore(sec, _wsDropdown.firstChild);
    }
    var icon = (typeof UI_ICONS !== 'undefined' && UI_ICONS.gitBranch) ? UI_ICONS.gitBranch : '';
    sec.innerHTML = '<div class="menu-section-title ws-menu-title ws-pr-title"><span class="section-icon">' + icon + '</span>' + t('Pull Requests ({count})', { count: prs.length }) + '</div>';
    var list = document.createElement('div');
    list.className = 'ws-pr-list';
    var split = _wsSplitDropdownPRs(prs, { activityOf: _wsPrActivityAt });
    var hiddenCount = split.hidden.length;
    var shown = _wsPrShowAll ? split.shown.concat(split.hidden) : split.shown;
    shown.forEach(function(pr) {
        var entry = document.createElement('div');
        var expandable = _wsPrState(pr) === 'open' && pr.files.length > 0;
        entry.className = 'ws-pr-entry' + (expandable ? ' expandable' : '') + (expandable && _wsPrExpanded[pr.url] ? '' : ' collapsed');
        entry.setAttribute('data-pr-url', pr.url);
        entry.innerHTML = _wsPrRowHtml(pr);
        if (expandable) {
            var files = document.createElement('div');
            files.className = 'ws-pr-files';
            pr.files.forEach(function(x) { files.appendChild(_dirtyFileRow(x.f, x.meta)); });
            entry.appendChild(files);
        }
        list.appendChild(entry);
    });
    sec.appendChild(list);
    if (hiddenCount > 0) {
        var more = document.createElement('button');
        more.type = 'button';
        more.className = 'ws-pr-more';
        more.setAttribute('aria-expanded', _wsPrShowAll ? 'true' : 'false');
        more.textContent = _wsPrShowAll ? t('Collapse') : t('View more') + ' (' + hiddenCount + ')';
        sec.appendChild(more);
    }
}

function _renderDropdownSection(section, cache) {
    var parsed = parseWsKey(cache.wk);
    var header = section.querySelector('.ws-dropdown-header');
    if (header) {
        // Clone button is always available; pin button only in extension-dev mode
        // (deploy folder connected), matching the Reload button's visibility gate.
        var cloneBtn = _wsCloneBtnHtml(parsed.repo, parsed.branch);
        var deleteBtn = _wsDeleteBtnHtml(cache.wk);
        var pinBtn = _wsExtDevMode ? _wsPinBtnHtml(cache.wk, !!(cache.meta && cache.meta.pinned)) : '';
        var chevron = '<span class="ws-collapse-chevron" aria-hidden="true">' + ((typeof UI_ICONS !== 'undefined' && UI_ICONS.chevronRight) ? UI_ICONS.chevronRight : '') + '</span>';
        var changeCount = _wsSectionChangeCount(cache);
        var countChip = changeCount > 0 ? '<span class="ws-change-count" title="' + tn(changeCount, '{count} change', '{count} changes') + '">' + changeCount + '</span>' : '';
        var repoIcon = '<span class="section-icon">' + ((typeof UI_ICONS !== 'undefined' && UI_ICONS.git) ? UI_ICONS.git : '') + '</span>';
        header.innerHTML = '<span class="ws-dd-title">' + chevron + repoIcon + escapeHtml(parsed.repo) + ' <span class="ws-branch">' + escapeHtml(parsed.branch) + '</span>' + countChip + cloneBtn + pinBtn + deleteBtn + '</span>' + _getSyncLabel(cache.syncStatus);
    }
    var body = section.querySelector('.ws-dropdown-body');
    if (!body) return;
    body.innerHTML = '';

    // Dirty files
    if (cache.dirtyFiles && cache.dirtyFiles.length > 0) {
        cache.dirtyFiles.forEach(function(f) { body.appendChild(_dirtyFileRow(f, cache.meta)); });
    }

    // Conflict files
    if (cache.conflictFiles && cache.conflictFiles.length > 0) {
        cache.conflictFiles.forEach(function(cf) {
            var row = document.createElement('div');
            row.className = 'ws-file-row';
            row.innerHTML = '<span class="ws-file-path" title="' + escapeHtml(cf.path) + '">' + escapeHtml(cf.path) + '</span><span class="ws-file-badge conflict">' + t('conflict') + '</span>';
            body.appendChild(row);
        });
    }

    // Behind files
    if (cache.behindFiles && cache.behindFiles.length > 0) {
        cache.behindFiles.forEach(function(bf) {
            var label = bf.remoteDeleted ? t('deleted on remote') : bf.isNew ? t('new on remote') : t('behind');
            var row = document.createElement('div');
            row.className = 'ws-file-row';
            row.innerHTML = '<span class="ws-file-path" title="' + escapeHtml(bf.path) + '">' + escapeHtml(bf.path) + '</span><span class="ws-file-badge behind">' + label + '</span>';
            body.appendChild(row);
        });

        var pullRow = document.createElement('div');
        pullRow.style.cssText = 'padding:var(--space-3) var(--space-5);text-align:end;';
        var pullBtn = document.createElement('button');
        pullBtn.className = 'skills-action-btn';
        pullBtn.style.cssText = 'font-size:var(--text-caption);padding:var(--space-2) var(--space-5);';
        pullBtn.textContent = tn(cache.behindFiles.length, 'Pull {count} file from remote', 'Pull {count} files from remote');
        pullBtn.addEventListener('click', async function() {
            pullBtn.disabled = true;
            pullBtn.textContent = t('Pulling...');
            await wsPull(cache.wk);
            hideWorkspaceDropdown();
            await syncAndUpdateWorkspaceHeader();
        });
        pullRow.appendChild(pullBtn);
        body.appendChild(pullRow);
    }

    // Empty state
    if ((!cache.dirtyFiles || cache.dirtyFiles.length === 0) &&
        (!cache.behindFiles || cache.behindFiles.length === 0) &&
        (!cache.conflictFiles || cache.conflictFiles.length === 0)) {
        var empty = document.createElement('div');
        empty.className = 'ws-dropdown-empty';
        empty.textContent = t('All files match remote');
        body.appendChild(empty);
    }
}

// Build one workspace section (header + collapsible body) from the current
// cache. Default expand state: only the top 3
// workspaces (idx) start expanded, and even a top-3 workspace starts collapsed
// when it has more than 5 changes. User toggles and background re-renders
// preserve the class afterwards.
function _createDropdownSection(wk, idx) {
    var cache = _wsHeaderCaches[wk];
    var section = document.createElement('div');
    section.className = 'ws-dropdown-section';
    section.setAttribute('data-ws', wk);
    if (idx >= 3 || _wsSectionChangeCount(cache) > 5) section.classList.add('collapsed');
    var header = document.createElement('div');
    header.className = 'ws-dropdown-header';
    section.appendChild(header);
    var body = document.createElement('div');
    body.className = 'ws-dropdown-body';
    section.appendChild(body);
    _renderDropdownSection(section, cache); // fills header + body
    return section;
}

// Reconcile the open dropdown with _wsHeaderCaches after a lazy refresh:
// re-render existing sections in place (preserving the user's collapse
// toggles), drop sections whose workspace vanished, and append sections for
// newly discovered workspaces.
function _reconcileDropdownSections() {
    if (!_wsDropdown) return;
    _wsDropdown.querySelectorAll('.ws-dropdown-section[data-ws]').forEach(function(sec) {
        if (!_wsHeaderCaches[sec.getAttribute('data-ws')]) sec.remove();
    });
    Object.keys(_wsHeaderCaches).forEach(function(wk) {
        var sec = _wsDropdown.querySelector('[data-ws="' + CSS.escape(wk) + '"]');
        if (sec) {
            _renderDropdownSection(sec, _wsHeaderCaches[wk]);
        } else {
            var idx = _wsDropdown.querySelectorAll('.ws-dropdown-section[data-ws]').length;
            _wsDropdown.appendChild(_createDropdownSection(wk, idx));
        }
    });
    _reconcileWsPrSection();
}

async function showWorkspaceDropdown() {
    hideWorkspaceDropdown();
    var anchor = document.getElementById('ws-header-status');
    if (!anchor || anchor.style.display === 'none' || !anchor.offsetParent) anchor = document.getElementById('home-ws-header-status');
    if (!anchor) return;

    var keys = Object.keys(_wsHeaderCaches);
    if (keys.length === 0) return;

    // Most-recently-used workspaces first (last_used_at, falling back to
    // cloned_at), so the workspace you touched last sits on top.
    keys.sort(function(a, b) {
        var ma = _wsHeaderCaches[a] && _wsHeaderCaches[a].meta;
        var mb = _wsHeaderCaches[b] && _wsHeaderCaches[b].meta;
        var ta = (ma && (ma.last_used_at || ma.cloned_at)) || 0;
        var tb = (mb && (mb.last_used_at || mb.cloned_at)) || 0;
        return tb - ta;
    });

    var dd = document.createElement('div');
    dd.className = 'header-menu ws-dropdown';

    // Canonical section-title band (same .menu-section-title chrome as the
    // model / gear / jobs / usage / instance menus). Content-appropriate label
    // — the pill already says "workspace", the menu lists cloned repositories.
    var titleBand = document.createElement('div');
    titleBand.className = 'menu-section-title ws-menu-title';
    titleBand.innerHTML = '<span class="section-icon">' + ((typeof UI_ICONS !== 'undefined' && UI_ICONS.git) ? UI_ICONS.git : '') + '</span>' + t('Repositories');
    dd.appendChild(titleBand);

    keys.forEach(function(wk, idx) {
        dd.appendChild(_createDropdownSection(wk, idx));
    });

    // Delegated action handler — header innerHTML is re-rendered on every sync,
    // so per-button listeners would be lost; delegation survives it.
    dd.addEventListener('click', function(e) {
        // PR rows (top section): merge / open / chat chip never toggle or close.
        var prMerge = e.target.closest('.ws-pr-row .pr-sidebar-merge-btn');
        if (prMerge) {
            e.stopPropagation();
            if (typeof mergeSidebarPR === 'function') mergeSidebarPR(e, prMerge);
            return;
        }
        if (e.target.closest('.ws-pr-row .pr-sidebar-open')) { e.stopPropagation(); return; } // default: new tab
        var prChat = e.target.closest('[data-pr-chat]');
        if (prChat) {
            e.stopPropagation();
            e.preventDefault();
            var chatId = prChat.getAttribute('data-pr-chat');
            hideWorkspaceDropdown();
            if (typeof selectChat === 'function') selectChat(chatId);
            return;
        }
        if (e.target.closest('.ws-pr-chat')) { e.stopPropagation(); return; } // unresolvable chip: inert
        if (e.target.closest('.ws-pr-more')) {
            e.stopPropagation();
            _wsPrShowAll = !_wsPrShowAll;
            _reconcileWsPrSection();
            return;
        }
        var prRow = e.target.closest('.ws-pr-row');
        if (prRow) {
            var entry = prRow.closest('.ws-pr-entry');
            if (entry && entry.classList.contains('expandable')) {
                var nowCollapsed = entry.classList.toggle('collapsed');
                var u = entry.getAttribute('data-pr-url');
                if (nowCollapsed) delete _wsPrExpanded[u]; else _wsPrExpanded[u] = true;
            }
            return;
        }
        var deleteBtn = e.target.closest('[data-delete-ws]');
        if (deleteBtn) {
            e.stopPropagation();
            _deleteWorkspaceFromDropdown(deleteBtn.getAttribute('data-delete-ws'));
            return;
        }
        var cloneBtn = e.target.closest('[data-clone-repo]');
        if (cloneBtn) {
            e.stopPropagation();
            var repo = cloneBtn.getAttribute('data-clone-repo');
            var branch = cloneBtn.getAttribute('data-clone-branch');
            hideWorkspaceDropdown();
            _recloneWorkspaceFromDropdown(repo, branch);
            return;
        }
        var pinBtn = e.target.closest('[data-pin-ws]');
        if (pinBtn) {
            e.stopPropagation();
            _toggleWorkspacePinFromUi(pinBtn.getAttribute('data-pin-ws'));
            return;
        }
        // Clicking anywhere else on a section header toggles its file list.
        var hdr = e.target.closest('.ws-dropdown-header');
        if (hdr) {
            var sec = hdr.closest('.ws-dropdown-section');
            if (sec) sec.classList.toggle('collapsed');
        }
    });

    var rect = anchor.getBoundingClientRect();
    dd.style.top = (rect.bottom + 4) + 'px';
    // Rule 10 (i18n): pin the menu to the pill's inline-end edge (right in LTR, left in RTL).
    if (typeof i18nDir === 'function' && i18nDir() === 'rtl') dd.style.left = rect.left + 'px';
    else dd.style.right = (window.innerWidth - rect.right) + 'px';
    document.body.appendChild(dd);
    _wsDropdown = dd;
    if (typeof syncHeaderMenuExpanded === 'function') syncHeaderMenuExpanded();
    _wsPrShowAll = false; // every fresh open starts with the first 7 PRs
    // The async IDB meta union may not be loaded yet (null = never loaded):
    // kick its loader so the list is complete; the poll below picks it up.
    if ((typeof _sidebarMetaPRs === 'undefined' || !Array.isArray(_sidebarMetaPRs)) && typeof _refreshSidebarMetaPRs === 'function') {
        try { _refreshSidebarMetaPRs(); } catch (e) { /* best effort */ }
    }
    _reconcileWsPrSection();
    _wsPrPollSig = _wsPrSectionSig();
    _wsPrPollTimer = setInterval(function() {
        if (!_wsDropdown) { clearInterval(_wsPrPollTimer); _wsPrPollTimer = null; return; }
        try {
            var sig = _wsPrSectionSig();
            if (sig !== _wsPrPollSig) { _wsPrPollSig = sig; _reconcileWsPrSection(); }
        } catch (e) { /* best effort */ }
    }, 1500);
    // Freshen open PR states in the background (throttled per URL inside).
    // The refresh only re-renders the version sidebar; the dropdown section
    // picks the new state / merged_at up through the 1.5s poll above.
    if (typeof _refreshSidebarPRStates === 'function') {
        // Also PRs with no known activity time (legacy entries), so the
        // 7-day split can learn GitHub's updated_at for them.
        try { _refreshSidebarPRStates(_wsDropdownPRs().filter(function(p) { return _wsPrState(p) === 'open' || !_wsPrActivityAt(p); })); } catch (e) { /* best effort */ }
    }

    setTimeout(function() {
        document.addEventListener('click', _onClickOutsideWsDropdown, true);
    }, 0);
}

// LLM Endpoints UI (Settings → LLM Endpoints) — restored after PR #824
// removed the section and inlined endpoints into providers. Endpoints are
// { id, name, url, apiKey }; endpoint-backed models reference one by
// endpointId and carry an inline snapshot of its url/apiKey for the request
// path.
function renderLlmEndpointsList() {
    var container = document.getElementById('llm-endpoints-list');
    if (!container) return;

    if (llmEndpoints.length === 0) {
        container.innerHTML = '<div style="color:var(--text-muted);font-size:var(--text-body);padding: var(--space-4) 0;">' + t('No endpoints configured. Add one to use endpoint-backed models (subscription models don\'t need one).') + '</div>';
        return;
    }

    var html = '';
    llmEndpoints.forEach(function(ep) {
        var domain = getEndpointDomain(ep.url);
        var domainTag = domain ? '<span class="provider-tag">' + escapeHtml(domain) + '</span>' : '';
        var keyTag = (ep.apiKey || '') ? '<span class="provider-tag">' + t('key set') + '</span>' : '<span class="provider-tag">' + t('no key') + '</span>';
        var useCount = apiProviders.filter(function(p) { return findEndpointForProvider(p) === ep; }).length;
        var usageTag = '<span class="provider-tag">' + tn(useCount, '{count} model', '{count} models') + '</span>';

        html += '<div class="api-provider-row">' +
            '<span class="api-provider-endpoint-icon">' + getEndpointIcon(ep.url) + '</span>' +
            '<span class="api-provider-name">' + escapeHtml(ep.name) + '</span>' +
            '<div class="api-provider-tags">' + domainTag + keyTag + usageTag + '</div>' +
            '<div class="api-provider-actions">' +
                '<button class="api-provider-btn" onclick="editLlmEndpoint(\'' + escapeJsString(ep.id) + '\')" title="' + t('Edit') + '">' + UI_ICONS.edit + '</button>' +
                '<button class="api-provider-btn danger" onclick="confirmDeleteLlmEndpoint(\'' + escapeJsString(ep.id) + '\')" title="' + t('Delete') + '">' + UI_ICONS.trash + '</button>' +
            '</div>' +
        '</div>';
    });
    container.innerHTML = html;
}

function editLlmEndpoint(endpointId) {
    var ep = getLlmEndpointById(endpointId);
    if (ep) showLlmEndpointModal(ep);
}

function showLlmEndpointModal(editingEndpoint) {
    var existingModal = document.getElementById('llm-endpoint-modal');
    if (existingModal) existingModal.remove();

    var isEditing = !!editingEndpoint;
    var ep = editingEndpoint || { id: '', name: '', url: 'https://openrouter.ai/api/v1/chat/completions', apiKey: '' };

    var overlay = document.createElement('div');
    overlay.id = 'llm-endpoint-modal';
    overlay.className = 'modal-overlay show';
    // Same backdrop-press dismissal contract as the model modal above: only a
    // click whose mousedown STARTED on the backdrop closes; the Escape replay
    // (core/120-init.js) passes a synthetic non-isTrusted event and still closes.
    var backdropPressed = false;
    overlay.addEventListener('mousedown', function(e) { backdropPressed = (e.target === overlay); });
    overlay.onclick = function(e) {
        if (e.target !== overlay) return;
        if (e.isTrusted && !backdropPressed) return;
        closeLlmEndpointModal();
    };

    overlay.innerHTML =
        '<div class="modal-dialog" style="max-width:480px;">' +
            '<div class="modal-header">' + (isEditing ? t('Edit LLM Endpoint') : t('Add LLM Endpoint')) + '</div>' +
            '<div class="modal-body" style="display:flex;flex-direction:column;gap:var(--space-8);">' +
                '<div class="form-field">' +
                    '<label class="form-label">' + t('Name') + ' <span class="required">*</span></label>' +
                    '<input type="text" id="llm-endpoint-name" class="form-input" value="' + escapeHtml(ep.name) + '" placeholder="' + t('e.g. OpenRouter (work key)') + '">' +
                '</div>' +
                '<div class="form-field">' +
                    '<label class="form-label">' + t('Endpoint URL') + ' <span class="required">*</span></label>' +
                    '<input type="text" id="llm-endpoint-url" class="form-input" value="' + escapeHtml(ep.url) + '" placeholder="https://openrouter.ai/api/v1/chat/completions">' +
                    '<div class="settings-page-row-hint">' + t('OpenAI-compatible chat-completions URL, e.g. OpenRouter or Hugging Face (https://router.huggingface.co/v1/chat/completions).') + '</div>' +
                    '<div class="settings-page-row-hint" id="llm-endpoint-url-resolved"></div>' +
                '</div>' +
                '<div class="form-field">' +
                    '<label class="form-label">' + t('API Key') + '</label>' +
                    '<input type="password" id="llm-endpoint-apikey" class="form-input" value="' + escapeHtml(ep.apiKey || '') + '" placeholder="sk-or-... / hf_...">' +
                '</div>' +
            '</div>' +
            '<div class="modal-actions">' +
                '<button class="modal-btn secondary" onclick="closeLlmEndpointModal()">' + t('Cancel') + '</button>' +
                '<button class="modal-btn primary" onclick="saveLlmEndpointFromModal(\'' + escapeJsString(isEditing ? ep.id : '') + '\')">' + (isEditing ? t('Save') : t('Add')) + '</button>' +
            '</div>' +
        '</div>';

    document.body.appendChild(overlay);
    // Live preview of the URL actually requested: a bare local/OpenAI base
    // (http://host:1234, .../v1) is completed to .../v1/chat/completions.
    var urlInput = document.getElementById('llm-endpoint-url');
    var resolvedHint = document.getElementById('llm-endpoint-url-resolved');
    function updateResolvedHint() {
        if (!urlInput || !resolvedHint) return;
        var typed = urlInput.value.trim();
        var done = typeof completeOpenAIChatUrl === 'function' ? completeOpenAIChatUrl(typed) : typed;
        resolvedHint.textContent = (typed && done !== typed) ? t('Requests go to: {url}', { url: done }) : '';
    }
    if (urlInput) urlInput.addEventListener('input', updateResolvedHint);
    updateResolvedHint();
}

function closeLlmEndpointModal() {
    var modal = document.getElementById('llm-endpoint-modal');
    if (modal) modal.remove();
}

async function saveLlmEndpointFromModal(editingId) {
    var name = document.getElementById('llm-endpoint-name').value.trim();
    var url = document.getElementById('llm-endpoint-url').value.trim();
    // Bare local/OpenAI base -> .../v1/chat/completions (full URLs unchanged).
    if (typeof completeOpenAIChatUrl === 'function') url = completeOpenAIChatUrl(url);
    var apiKey = document.getElementById('llm-endpoint-apikey').value.trim();

    if (!name || !url) {
        showSnackbar(t('Please fill in Name and Endpoint URL'), 'error');
        return;
    }
    var nameClash = llmEndpoints.some(function(ep) { return ep.name === name && ep.id !== editingId; });
    if (nameClash) {
        showSnackbar(t('An endpoint with that name already exists'), 'error');
        return;
    }

    // Stage detached clones. Nothing visible or global changes until the strict
    // cross-store transaction commits.
    var nextEndpoints = llmEndpoints.map(function(ep) { return Object.assign({}, ep); });
    var endpoint;
    if (editingId) {
        var existingIndex = nextEndpoints.findIndex(function(ep) { return ep.id === editingId; });
        if (existingIndex < 0) return;
        endpoint = Object.assign({}, nextEndpoints[existingIndex], { name: name, url: url, apiKey: apiKey });
        nextEndpoints[existingIndex] = endpoint;
    } else {
        var baseId = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'endpoint';
        var newId = baseId;
        var suffix = 2;
        while (nextEndpoints.some(function(ep) { return ep.id === newId; })) { newId = baseId + '-' + suffix; suffix++; }
        endpoint = { id: newId, name: name, url: url, apiKey: apiKey };
        nextEndpoints.push(endpoint);
    }

    // Re-sync detached provider clones so endpoints + affected rows commit atomically.
    // Linked = same endpointId, OR (legacy URL-only models, no endpointId) the
    // same URL fallback findEndpointForProvider uses to count them on this card.
    // prevEp is the record still in the live llmEndpoints global (replaced only
    // after persist below), so the URL match uses the PRE-edit url.
    var prevEp = editingId ? getLlmEndpointById(editingId) : null;
    var touched = 0;
    var affectedProviders = [];
    var nextProviders = apiProviders.map(function(p) {
        var linked = p.endpointId === endpoint.id || (!!prevEp && findEndpointForProvider(p) === prevEp);
        if (!linked) return p;
        // A legacy URL-only model carrying its own key (different from the
        // endpoint's pre-edit key) keeps it when this save did NOT change the
        // endpoint key (the key field is prefilled, so a rename/URL-only save
        // resends it): it follows the URL but stays unlinked, since an
        // endpointId would make inlineLegacyEndpointProviders overwrite its key
        // on every load. A deliberate key change re-syncs and links it.
        var prevKey = (prevEp && prevEp.apiKey) || '';
        var keepOwnKey = apiKey === prevKey && !p.endpointId && !!p.apiKey && p.apiKey !== prevKey;
        if (!keepOwnKey) touched++;
        var copy = keepOwnKey
            ? Object.assign({}, p, { endpoint: endpoint.url })
            : Object.assign({}, p, { endpointId: endpoint.id, endpoint: endpoint.url, apiKey: endpoint.apiKey || '' });
        affectedProviders.push(copy);
        return copy;
    });

    try {
        await persistLlmEndpointState(nextEndpoints, affectedProviders);
    } catch (e) {
        console.error('Failed to save LLM endpoint:', e);
        showSnackbar(t('Could not save endpoint: {error}', {error: String(e && e.message)}), 'error');
        return;
    }
    llmEndpoints = nextEndpoints;
    apiProviders = nextProviders;
    closeLlmEndpointModal();
    renderLlmEndpointsList();
    renderApiProvidersList();
    showSnackbar(editingId ? (touched ? tn(touched, 'Endpoint updated ({count} model re-synced)', 'Endpoint updated ({count} models re-synced)') : t('Endpoint updated')) : t('Endpoint added'), 'success');
}

async function confirmDeleteLlmEndpoint(endpointId) {
    var ep = getLlmEndpointById(endpointId);
    if (!ep) return;
    var useCount = apiProviders.filter(function(p) { return findEndpointForProvider(p) === ep; }).length;
    var msg = useCount ? tn(useCount, 'Delete endpoint "{name}"? {count} model references it and will keep the current URL/key until re-saved. This cannot be undone.', 'Delete endpoint "{name}"? {count} models reference it and will keep the current URL/key until re-saved. This cannot be undone.', { name: escapeHtml(ep.name) }) : t('Delete endpoint "{name}"? This cannot be undone.', { name: escapeHtml(ep.name) });
    if (await showConfirmModal(t('Delete Endpoint'), msg, 'danger')) {
        var nextEndpoints = llmEndpoints.filter(function(e) { return e.id !== endpointId; }).map(function(e) { return Object.assign({}, e); });
        try {
            await persistLlmEndpointState(nextEndpoints, []);
        } catch (e) {
            console.error('Failed to delete LLM endpoint:', e);
            showSnackbar(t('Could not delete endpoint: {error}', {error: String(e && e.message)}), 'error');
            return;
        }
        llmEndpoints = nextEndpoints;
        renderLlmEndpointsList();
        renderApiProvidersList(); // A8A3-02: the deleted endpoint's models regroup (same as the save path)
        showSnackbar(t('Endpoint deleted'), 'success');
    }
}

// API Providers UI Functions
function isProviderCustomized(provider) {
    var defaultProvider = DEFAULT_API_PROVIDERS.find(function(d) { return d.name === provider.name; });
    if (!defaultProvider) return false; // It's a new custom provider, not customized
    return JSON.stringify(defaultProvider) !== JSON.stringify(provider);
}

function getEndpointDomain(endpoint) {
    try {
        var url = new URL(endpoint);
        return url.hostname.replace('www.', '');
    } catch (e) {
        return '';
    }
}

// Canonical form of an endpoint URL for cross-record matching: lowercased,
// trailing slashes stripped, then common API path suffixes
// (/chat/completions, /completions, /responses, /messages) and a trailing
// /v1 removed — so 'https://openrouter.ai/api/v1/chat/completions' and
// 'https://OpenRouter.ai/api/v1/' compare equal.
function _normalizeEndpointUrl(url) {
    var u = (url || '').trim().toLowerCase();
    u = u.replace(/\/+$/, '');
    u = u.replace(/\/(chat\/completions|completions|responses|messages)$/, '');
    u = u.replace(/\/v1$/, '');
    return u.replace(/\/+$/, '');
}

// The LLM-endpoint record backing a model. Prefers the explicit endpointId
// reference; models saved before endpointId existed (PR #824 era — only an
// inline endpoint URL) fall back to a normalized-URL match, so legacy models
// still count toward / fold under their endpoint. Subscription models never
// match (their endpoint field is the OAuth backend URL, not a configured
// endpoint).
function findEndpointForProvider(provider) {
    if (!provider || provider.isChatGPTOAuth || provider.isClaudeOAuth) return null;
    if (provider.endpointId) {
        var byId = getLlmEndpointById(provider.endpointId);
        if (byId) return byId;
    }
    var norm = _normalizeEndpointUrl(provider.endpoint || '');
    if (!norm) return null;
    return llmEndpoints.find(function(ep) { return _normalizeEndpointUrl(ep.url) === norm; }) || null;
}

// Brand icon for an endpoint URL: OpenRouter mark for openrouter.ai, a
// monitor for local/LAN hosts, a globe for everything else.
function getEndpointIcon(url) {
    var host = '';
    try { host = new URL(url).hostname.toLowerCase(); } catch (e) {}
    if (host.indexOf('openrouter') !== -1) return UI_ICONS.brandOpenRouter;
    if (typeof isHuggingFaceEndpoint === 'function' && isHuggingFaceEndpoint(url) && UI_ICONS.brandHuggingFace) return UI_ICONS.brandHuggingFace;
    if (host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '[::1]' || /^192\.168\./.test(host) || /^10\./.test(host) || /\.local$/.test(host)) return UI_ICONS.brandLocalhost;
    return UI_ICONS.brandEndpoint;
}

// Auto display name from a model id: strip the vendor prefix before '/',
// split on - _ : and whitespace (dots only outside version numbers like 3.5),
// then title-case each word. Known acronyms keep their casing; tokens
// containing a digit ('4o', '3.5', 'v2') pass through verbatim.
var _MODEL_NAME_CASINGS = { gpt: 'GPT', chatgpt: 'ChatGPT', ai: 'AI', oss: 'OSS', glm: 'GLM', deepseek: 'DeepSeek', xai: 'xAI', llm: 'LLM' };
function autoNameFromModelId(modelId) {
    var id = (modelId || '').trim();
    if (!id) return '';
    var slash = id.lastIndexOf('/');
    if (slash !== -1) id = id.slice(slash + 1);
    var out = [];
    id.split(/[-_:@\s]+/).filter(Boolean).forEach(function(w) {
        var parts = /^\d+(\.\d+)*[a-z]*$/i.test(w) ? [w] : w.split('.').filter(Boolean);
        parts.forEach(function(t) {
            var lower = t.toLowerCase();
            if (_MODEL_NAME_CASINGS[lower]) out.push(_MODEL_NAME_CASINGS[lower]);
            else if (/\d/.test(t)) out.push(t);
            else out.push(t.charAt(0).toUpperCase() + t.slice(1));
        });
    });
    return out.join(' ');
}

// Display Name mirrors the Model ID while untouched; a manual edit sets the
// dirty flag and stops the mirroring (clearing the field re-arms it).
var _modelNameDirty = false;
function onModelIdInput(value) {
    // F3: the slider's stops are model-independent (_MODAL_EFFORT_LEVELS) —
    // only the label badges depend on the model. Refresh the visuals WITHOUT
    // rewriting #provider-effort, so a saved value the slider can't show
    // (e.g. none/minimal) survives typing in Model ID. Rewrite it only when it
    // becomes invalid for the new model (Astra on ChatGPT rejects none/minimal
    // — same rule as the modal open path).
    var effortSlider = document.getElementById('modal-effort-slider');
    if (effortSlider) {
        var effortHidden = document.getElementById('provider-effort');
        if (effortHidden && /^(none|minimal)$/i.test(effortHidden.value || '')
            && _selectedModelAuthKind() === 'chatgpt' && isGpt6ReasoningRequiredModel(value)) {
            effortSlider.value = '0';
            onModalEffortSliderInput('0'); // 'low'
        } else {
            onModalEffortSliderInput(effortSlider.value, true);
        }
    }
    if (_modelNameDirty) return;
    var nameField = document.getElementById('provider-name');
    if (nameField) nameField.value = autoNameFromModelId(value);
}
function onModelNameInput(value) {
    _modelNameDirty = value.trim() !== '';
}

// Endpoint radio group in the model modal — mirrors selectModelAuthKind and
// writes the chosen id to the hidden #provider-endpoint-select input that
// saveApiProviderFromModal reads.
function selectModelEndpoint(endpointId) {
    var group = document.getElementById('provider-endpoint-group');
    if (group) {
        group.querySelectorAll('.radio-option').forEach(function(opt) {
            var on = opt.getAttribute('data-value') === endpointId;
            opt.classList.toggle('selected', on);
            opt.setAttribute('aria-checked', on ? 'true' : 'false');
        });
    }
    var hidden = document.getElementById('provider-endpoint-select');
    if (hidden) hidden.value = endpointId;
    // Hugging Face endpoint → live model/provider catalog suggestions.
    refreshCodexModelOptions();
}

// i18n: _MODAL_EFFORT_LEVELS and _modalEffortLabelHtml stay free of direct
// t()/N_() calls (test/chatgpt-astra.test.js:40 evaluates that slice without
// the i18n core); _modalEffortLabelHtml translates through a typeof-guarded
// t(), so the displayed labels/badges are registered for extraction here.
var _MODAL_EFFORT_I18N_KEYS = [N_('Low'), N_('Medium'), N_('High'), N_('X-High'), N_('Max'), N_('Default'),
    N_('high on Astra'), N_('server decides'), N_('sent as high on ChatGPT')];

// Reasoning-effort slider in the model modal: the pill-menu control
// (_EFFORT_LEVELS, ui/160-notifications.js) plus a TRAILING 'Default' stop at
// the high end — same semantics as the old select's empty option
// (provider.effort unset; saved value stays ''). Default sits at the top end
// because the server-side default effort is high (_providerDefaultEffort,
// ui/160-notifications.js), so displaying it below Low misread as minimal.
var _MODAL_EFFORT_LEVELS = [
    { v: 'low', label: 'Low' },
    { v: 'medium', label: 'Medium' },
    { v: 'high', label: 'High' },
    { v: 'xhigh', label: 'X-High' },
    { v: 'max', label: 'Max' },
    { v: '', label: 'Default' }
];
var _MODAL_EFFORT_DEFAULT_IDX = _MODAL_EFFORT_LEVELS.length - 1;
// authKind: 'chatgpt' | 'claude' | 'endpoint' — passed explicitly while the
// modal HTML is still being built (the radio group is not in the DOM yet);
// later callers omit it and the live radio selection is read.
function _modalEffortLabelHtml(idx, authKind, model) {
    var e = _MODAL_EFFORT_LEVELS[idx] || _MODAL_EFFORT_LEVELS[_MODAL_EFFORT_DEFAULT_IDX];
    var kind = authKind || _selectedModelAuthKind();
    // ChatGPT OAuth: transformToResponses (background.js) clamps xhigh/max to
    // 'high' (the Responses API rejects them) — surface that on the slider.
    if (model === undefined) {
        var modelInput = document.getElementById('provider-model');
        model = modelInput && modelInput.value;
    }
    var astra = kind === 'chatgpt' && isChatGPTAstraModel(model);
    // GPT-6 Astra/Sol/Luna take xhigh/max natively (chatGPTSupportsExtendedEffort).
    var clampedOnChatGPT = kind === 'chatgpt' && !chatGPTSupportsExtendedEffort(model) && (e.v === 'xhigh' || e.v === 'max');
    // typeof-guarded t(): this slice also runs without the i18n core (see above).
    var tr = typeof t === 'function' ? t : String;
    return '<span class="model-menu-effort-name">' + tr(e.label) + '</span>' +
        (e.v === '' ? '<span class="model-row-badge">' + (astra ? tr('high on Astra') : tr('server decides')) + '</span>' : '') +
        (clampedOnChatGPT ? '<span class="model-row-badge">' + tr('sent as high on ChatGPT') + '</span>' : '');
}
// keepValue (F3): refresh the slider visuals only, leaving #provider-effort.
function onModalEffortSliderInput(v, keepValue) {
    var idx = parseInt(v, 10);
    if (isNaN(idx) || idx < 0 || idx > 5) idx = _MODAL_EFFORT_DEFAULT_IDX;
    var hidden = document.getElementById('provider-effort');
    if (hidden && !keepValue) hidden.value = _MODAL_EFFORT_LEVELS[idx].v;
    var label = document.getElementById('modal-effort-label');
    if (label) label.innerHTML = _modalEffortLabelHtml(idx);
    var track = document.getElementById('modal-effort-track');
    if (track) track.style.setProperty('--pos', String(idx / 5));
    document.querySelectorAll('#modal-effort-track .effort-dot').forEach(function(d, i) {
        d.classList.toggle('active', i <= idx);
        d.classList.toggle('current', i === idx);
    });
    var disc = document.getElementById('modal-effort-disc');
    if (disc && disc._lastIdx !== idx) {
        disc._lastIdx = idx;
        disc.classList.remove('is-morph');
        void disc.offsetWidth; // reflow so the keyframe animation restarts
        disc.classList.add('is-morph');
    }
}

// Collapsed state of the Settings model-list sections — in-memory only
// (resets on reload; default expanded), keyed by section key.
var _modelSectionCollapsed = {};
function _modelSectionFor(provider) {
    if (provider.isChatGPTOAuth) return { key: 'chatgpt', label: t('ChatGPT Subscription'), icon: UI_ICONS.brandOpenAI };
    if (provider.isClaudeOAuth) return { key: 'claude', label: t('Claude Subscription'), icon: UI_ICONS.brandClaude };
    var ep = findEndpointForProvider(provider);
    if (ep) return { key: 'ep:' + ep.id, label: ep.name, icon: getEndpointIcon(ep.url) };
    // The section key stays English ('Other'); only the displayed label is translated.
    var domain = getEndpointDomain(provider.endpoint);
    return { key: 'url:' + (domain || 'Other'), label: domain || t('Other'), icon: getEndpointIcon(provider.endpoint || '') };
}
function toggleModelSection(key) {
    _modelSectionCollapsed[key] = !_modelSectionCollapsed[key];
    renderApiProvidersList();
}

// Shared section grouping for model lists — used by BOTH the Settings model
// list (renderApiProvidersList) and the header model-pill menu
// (toggleModelMenu, ui/160-notifications.js): subscriptions first, then one
// section per configured endpoint (llmEndpoints order), then inline-url
// fallback groups (models whose endpoint can't be resolved) last.
function groupProvidersIntoSections(providers) {
    var sections = [];
    var byKey = {};
    (providers || []).forEach(function(provider) {
        var meta = _modelSectionFor(provider);
        var sec = byKey[meta.key];
        if (!sec) { sec = { meta: meta, rows: [] }; byKey[meta.key] = sec; sections.push(sec); }
        sec.rows.push(provider);
    });
    var order = ['chatgpt', 'claude'].concat(llmEndpoints.map(function(ep) { return 'ep:' + ep.id; }));
    sections.forEach(function(sec, i) {
        var idx = order.indexOf(sec.meta.key);
        sec._rank = idx < 0 ? order.length + i : idx;
    });
    sections.sort(function(a, b) { return a._rank - b._rank; });
    return sections;
}

function renderApiProvidersList() {
    var container = document.getElementById('custom-api-providers-list');
    if (!container) return;
    
    if (apiProviders.length === 0) {
        container.innerHTML = '<div style="color:var(--text-muted);font-size:var(--text-body);padding: var(--space-4) 0;">' + t('No providers configured.') + '</div>';
        return;
    }
    
    // Foldable sections — shared grouping with the model-pill menu
    // (groupProvidersIntoSections above).
    var sections = groupProvidersIntoSections(apiProviders);

    var html = '';
    sections.forEach(function(sec) {
        var collapsed = !!_modelSectionCollapsed[sec.meta.key];
        var rowsHtml = '';
        sec.rows.forEach(function(provider) {
        var isCustomized = isProviderCustomized(provider);
        var isNew = !DEFAULT_API_PROVIDERS.find(function(d) { return d.name === provider.name; });
        var isActive = provider.name === currentProvider;
        var statusBadge = isNew ? '<span class="provider-badge new">' + t('custom') + '</span>' : (isCustomized ? '<span class="provider-badge">' + t('modified') + '</span>' : '');
        var activeTag = isActive ? '<span class="provider-tag active">' + t('Active') + '</span>' : '';
        var endpointLabel = getEndpointDomain(provider.endpoint);
        var domainTag = endpointLabel ? '<span class="provider-tag">' + escapeHtml(endpointLabel) + '</span>' : '';
        var providerTag = provider.provider ? '<span class="provider-tag">' + escapeHtml(provider.provider) + '</span>' : '';
        
        rowsHtml += '<div class="api-provider-row' + (isActive ? ' active' : '') + '">' +
            '<span class="api-provider-name">' + escapeHtml(provider.name) + '</span>' +
            statusBadge +
            '<div class="api-provider-tags">' + activeTag + domainTag + providerTag + '</div>' +
            '<div class="api-provider-actions">' +
                '<button class="api-provider-btn' + (isActive ? ' selected' : '') + '" onclick="selectApiProvider(\'' + escapeJsString(provider.name) + '\')" title="' + (isActive ? t('Active') : t('Use this model')) + '">' + UI_ICONS.check + '</button>' +
                '<button class="api-provider-btn" onclick="editApiProvider(\'' + escapeJsString(provider.name) + '\')" title="' + t('Edit') + '">' + UI_ICONS.edit + '</button>' +
                '<button class="api-provider-btn danger" onclick="confirmDeleteApiProvider(\'' + escapeJsString(provider.name) + '\')" title="' + t('Delete') + '">' + UI_ICONS.trash + '</button>' +
            '</div>' +
        '</div>';
        });
        html += '<div class="model-section' + (collapsed ? ' collapsed' : '') + '">' +
            '<div class="model-section-header" role="button" tabindex="0" aria-expanded="' + !collapsed + '"' +
                ' onclick="toggleModelSection(\'' + escapeJsString(sec.meta.key) + '\')"' +
                ' onkeydown="if(event.key===\'Enter\'||event.key===\' \'){event.preventDefault();toggleModelSection(\'' + escapeJsString(sec.meta.key) + '\');}">' +
                '<span class="model-section-chevron">' + UI_ICONS.chevronDown + '</span>' +
                '<span class="model-section-icon">' + sec.meta.icon + '</span>' +
                '<span class="model-section-title">' + escapeHtml(sec.meta.label) + '</span>' +
                '<span class="model-section-count">' + sec.rows.length + '</span>' +
            '</div>' +
            '<div class="model-section-body">' + rowsHtml + '</div>' +
        '</div>';
    });
    container.innerHTML = html;
}

function selectApiProvider(providerName) {
    changeProvider(providerName);
    renderApiProvidersList();
}

function showAddApiProviderModal(editingProvider) {
    // Remove any existing modal first
    var existingModal = document.getElementById('api-provider-modal');
    if (existingModal) existingModal.remove();
    
    var isEditing = !!editingProvider;
    var originalName = isEditing ? editingProvider.name : '';
    var originalKey = isEditing ? contextProviderKey(null, editingProvider) : null;
    var initialLimit = originalKey && modelContextLimits[originalKey];
    var provider = editingProvider || {
        name: '',
        model: '',
        endpoint: 'https://openrouter.ai/api/v1/chat/completions',
        apiKey: '',
        provider: ''
    };
    // Which auth backs this model: 'chatgpt' / 'claude' subscription, or a
    // custom 'endpoint'. Editing preselects the saved kind; new models start
    // on the first radio (ChatGPT Subscription).
    
    var authKind = provider.isChatGPTOAuth ? 'chatgpt'
        : (provider.isClaudeOAuth ? 'claude'
        : (isEditing ? 'endpoint' : 'chatgpt'));

    // Endpoint picker: one radio per endpoint configured in Settings → LLM
    // Endpoints, each with its brand icon. A hidden input keeps the
    // 'provider-endpoint-select' contract with saveApiProviderFromModal.
    // Preselect the model's endpoint, else the seeded 'openrouter', else the
    // first configured endpoint.
    var _providerEp = findEndpointForProvider(provider);
    var selectedEndpointId = _providerEp ? _providerEp.id
        : (getLlmEndpointById('openrouter') ? 'openrouter' : (llmEndpoints.length > 0 ? llmEndpoints[0].id : ''));
    var endpointFieldInner = llmEndpoints.length > 0
        ? '<div class="radio-group radio-group-vertical" id="provider-endpoint-group" role="radiogroup" aria-label="' + t('Endpoint') + '">' +
            llmEndpoints.map(function(ep) {
                var on = ep.id === selectedEndpointId;
                var epDomain = getEndpointDomain(ep.url);
                return '<div class="radio-option endpoint-radio' + (on ? ' selected' : '') + '" data-value="' + escapeHtml(ep.id) + '" role="radio" aria-checked="' + on + '" tabindex="0"' +
                    ' onclick="selectModelEndpoint(\'' + escapeJsString(ep.id) + '\')"' +
                    ' onkeydown="if(event.key===\'Enter\'||event.key===\' \'){event.preventDefault();selectModelEndpoint(\'' + escapeJsString(ep.id) + '\');}">' +
                    '<span class="radio-option-icon">' + getEndpointIcon(ep.url) + '</span>' +
                    '<span class="endpoint-radio-name">' + escapeHtml(ep.name) + '</span>' +
                    (epDomain ? '<span class="endpoint-radio-domain">' + escapeHtml(epDomain) + '</span>' : '') +
                '</div>';
            }).join('') +
          '</div>' +
          '<input type="hidden" id="provider-endpoint-select" value="' + escapeHtml(selectedEndpointId) + '">'
        : '<div class="settings-page-row-hint">' + t('No LLM endpoints configured — add one in the LLM Endpoints section of Settings first (subscription models don\'t need one).') + '</div>';

    // Reasoning-effort slider (same control as the model pill menu, plus a
    // trailing 'Default' stop at the high end = the old select's empty option).
    var displayedEffort = provider.effort || '';
    if (authKind === 'chatgpt' && isGpt6ReasoningRequiredModel(provider.model) && /^(none|minimal)$/i.test(displayedEffort)) displayedEffort = 'low';
    var effortIdx = _MODAL_EFFORT_LEVELS.map(function(e) { return e.v; }).indexOf(displayedEffort);
    if (effortIdx < 0) effortIdx = _MODAL_EFFORT_DEFAULT_IDX;
    var effortDots = '';
    for (var di = 0; di < 6; di++) {
        effortDots += '<span class="effort-dot' + (di <= effortIdx ? ' active' : '') + (di === effortIdx ? ' current' : '') + '" data-level="' + (di + 1) + '"></span>';
    }

    // Display-name autofill is armed only while the name matches what the
    // Model ID would generate (or is empty) — an existing custom name stays.
    _modelNameDirty = !!(provider.name && provider.name !== autoNameFromModelId(provider.model));

    var overlay = document.createElement('div');
    overlay.id = 'api-provider-modal';
    // .model-modal (09-settings.css) fixes the dialog to one LARGE constant
    // size — switching API-Access radios shows/hides fields, and the modal
    // must not resize with them. The body scrolls between the fixed
    // header/footer instead.
    overlay.className = 'modal-overlay show model-modal';
    // Dismiss only when the mouse press STARTED on the backdrop — selecting
    // text inside the dialog and releasing over the backdrop must NOT close
    // the modal. The Escape handler (core/120-init.js:267-271) replays a
    // SYNTHETIC {target: overlay} click object with no isTrusted flag and no
    // preceding mousedown, so it bypasses the press check and still closes.
    var backdropPressed = false;
    overlay.addEventListener('mousedown', function(e) { backdropPressed = (e.target === overlay); });
    overlay.onclick = function(e) {
        if (e.target !== overlay) return;
        if (e.isTrusted && !backdropPressed) return;
        closeApiProviderModal();
    };
    
    overlay.innerHTML = 
        '<div class="modal-dialog">' +
            '<div class="modal-header">' + (isEditing ? t('Edit Model') : t('Add Model')) + '</div>' +
            '<div class="modal-body" style="display:flex;flex-direction:column;gap:var(--space-8);">' +
                '<div class="form-field">' +
                    '<label class="form-label">' + t('API Access') + '</label>' +
                    '<div class="radio-group" id="provider-auth-kind" role="radiogroup" aria-label="' + t('API access') + '">' +
                        [['chatgpt', t('ChatGPT Subscription'), UI_ICONS.brandOpenAI], ['claude', t('Claude Subscription'), UI_ICONS.brandClaude], ['endpoint', t('Endpoint'), UI_ICONS.brandEndpoint]].map(function(opt) {
                            var on = authKind === opt[0];
                            return '<div class="radio-option' + (on ? ' selected' : '') + '" data-value="' + opt[0] + '" role="radio" aria-checked="' + on + '" tabindex="0"' +
                                ' onclick="selectModelAuthKind(\'' + opt[0] + '\')"' +
                                ' onkeydown="if(event.key===\'Enter\'||event.key===\' \'){event.preventDefault();selectModelAuthKind(\'' + opt[0] + '\');}">' +
                                '<span class="radio-option-icon">' + opt[2] + '</span>' + opt[1] + '</div>';
                        }).join('') +
                    '</div>' +
                '</div>' +
                '<div class="form-field">' +
                    '<label class="form-label">' + t('Model ID') + ' <span class="required">*</span></label>' +
                    '<input type="text" id="provider-model" class="form-input" list="provider-model-datalist" value="' + escapeHtml(provider.model) + '" placeholder="' + t('e.g. anthropic/claude-sonnet-4') + '" oninput="onModelIdInput(this.value)" onchange="refreshHuggingFaceProviderOptions()">' +
                    '<datalist id="provider-model-datalist"></datalist>' +
                    '<div class="settings-page-row-hint" id="provider-model-catalog-hint" style="display:none"></div>' +
                '</div>' +
                '<div class="form-field">' +
                    '<label class="form-label">' + t('Display Name') + ' <span class="required">*</span></label>' +
                    '<input type="text" id="provider-name" class="form-input" value="' + escapeHtml(provider.name) + '" placeholder="' + t('Auto-filled from Model ID') + '" oninput="onModelNameInput(this.value)">' +
                '</div>' +
                '<div id="provider-custom-fields" style="' + (authKind === 'endpoint' ? 'display:flex;flex-direction:column;gap:var(--space-8)' : 'display:none') + '">' +
                    '<div class="form-field">' +
                        '<label class="form-label">' + t('Endpoint') + ' <span class="required">*</span></label>' +
                        endpointFieldInner +
                    '</div>' +
                    '<div class="form-field" id="provider-provider-field">' +
                        '<label class="form-label">' + t('Provider (Optional)') + '</label>' +
                        '<input type="text" id="provider-provider" class="form-input" list="provider-provider-datalist" value="' + escapeHtml(provider.provider || '') + '" placeholder="' + t('e.g. anthropic or novita/bf16') + '">' +
                        '<datalist id="provider-provider-datalist"></datalist>' +
                        '<div class="settings-page-row-hint" id="provider-provider-hint" style="display:none"></div>' +
                    '</div>' +
                '</div>' +
                '<div class="form-field">' +
                    '<label class="form-label">' + t('Max context (tokens)') + '</label>' +
                    '<input type="number" id="provider-context-limit" class="form-input" min="1000" max="10000000" step="1000" placeholder="' + getAssumedContextTokens() + '" value="' + (Number.isInteger(initialLimit) ? initialLimit : '') + '">' +
                    '<div class="settings-page-row-hint">' + t('Blank uses the default context window. Compaction runs at 90% of this limit.') + '</div>' +
                '</div>' +
                '<div class="form-field">' +
                    '<label class="form-label">' + t('Reasoning Effort') + '</label>' +
                    '<div class="model-menu-effort modal-effort">' +
                        '<div class="model-menu-effort-track" id="modal-effort-track" style="--pos: ' + (effortIdx / 5) + '">' + effortDots +
                            '<span class="effort-track-fill"></span>' +
                            '<input type="range" class="model-menu-effort-slider" id="modal-effort-slider" min="0" max="5" step="1" value="' + effortIdx + '" aria-label="' + t('Reasoning effort') + '" oninput="onModalEffortSliderInput(this.value)">' +
                            '<span class="effort-disc" id="modal-effort-disc"></span>' +
                        '</div>' +
                        '<div class="model-menu-effort-label" id="modal-effort-label">' + _modalEffortLabelHtml(effortIdx, authKind, provider.model) + '</div>' +
                    '</div>' +
                    '<input type="hidden" id="provider-effort" value="' + escapeHtml(displayedEffort) + '">' +
                '</div>' +
            '</div>' +
            '<div class="modal-actions">' +
                (isEditing ? '<button class="modal-btn danger" style="margin-inline-end:auto" onclick="deleteApiProviderFromModal(\'' + escapeJsString(originalName) + '\')">' + t('Delete') + '</button>' : '') +
                '<button class="modal-btn secondary" onclick="closeApiProviderModal()">' + t('Cancel') + '</button>' +
                '<button class="modal-btn primary" onclick="saveApiProviderFromModal(\'' + escapeJsString(originalName) + '\')">' + (isEditing ? t('Save') : t('Add')) + '</button>' +
            '</div>' +
        '</div>';
    
    if (originalKey) overlay.querySelector('#provider-context-limit').originalProvider = {name: editingProvider.name, model: editingProvider.model, creationId: editingProvider.creationId};
    if (originalKey) overlay.querySelector('#provider-context-limit').dataset.originalKey = originalKey;
    document.body.appendChild(overlay);
    // Offer the live ChatGPT/Codex catalog when the ChatGPT Subscription radio
    // is preselected (async, race-guarded — see refreshCodexModelOptions).
    refreshCodexModelOptions();
}

// Live ChatGPT/Codex model catalog for the Add/Edit-Model modal. When the
// ChatGPT Subscription radio is selected, ask the SW for the live catalog
// ('openai-oauth-models' in background.js — fetchChatGPTModelCatalog, falling
// back to OPENAI_FALLBACK_MODELS with live:false when signed out or the fetch
// fails) and offer the slugs as datalist suggestions under the Model ID input.
// Best-effort and non-blocking: free-form typing always works. The generation
// token plus element/auth-kind re-checks in the callback guard the
// modal-closed and auth-kind-changed races.
var _codexCatalogGeneration = 0;
function refreshCodexModelOptions() {
    var generation = ++_codexCatalogGeneration;
    var dl = document.getElementById('provider-model-datalist');
    var hint = document.getElementById('provider-model-catalog-hint');
    if (!dl) return;
    if (_selectedModelAuthKind() !== 'chatgpt') {
        dl.innerHTML = '';
        if (hint) hint.style.display = 'none';
        _setProviderFieldHuggingFaceMode(false);
        if (_selectedModelAuthKind() === 'endpoint' && _selectedEndpointIsHuggingFace()) {
            refreshHuggingFaceModelOptions(generation);
        }
        return;
    }
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) return;
    try {
        chrome.runtime.sendMessage({ type: 'openai-oauth-models' }, function(response) {
            if (chrome.runtime.lastError) return; // SW unreachable — keep free-form input
            if (generation !== _codexCatalogGeneration) return; // superseded by a newer refresh
            var dlNow = document.getElementById('provider-model-datalist');
            if (!dlNow) return; // modal closed while the fetch was in flight
            if (_selectedModelAuthKind() !== 'chatgpt') return; // auth kind changed mid-flight
            var models = (response && Array.isArray(response.models)) ? response.models : [];
            dlNow.innerHTML = models.map(function(slug) {
                return '<option value="' + escapeHtml(String(slug)) + '"></option>';
            }).join('');
            var hintNow = document.getElementById('provider-model-catalog-hint');
            if (!hintNow) return;
            if (!models.length) { hintNow.style.display = 'none'; return; }
            hintNow.textContent = (response.success && response.live)
                ? tn(models.length, '{count} model available on your ChatGPT subscription', '{count} models available on your ChatGPT subscription')
                : t('Live catalog unavailable — showing known Codex models');
            hintNow.style.display = '';
        });
    } catch (e) { /* catalog is best-effort — never block the modal */ }
}

// ── Hugging Face catalog suggestions (Add/Edit-Model modal) ──
// When the selected endpoint is the HF router, the Model ID datalist lists
// every model from the public /v1/models catalog (cheapest $in/$out per 1M,
// context, tool support) and the Provider field lists the router policies
// (fastest/cheapest/preferred) plus each inference provider for the typed
// model with its own pricing/context/tools/status. Helpers live in
// core/030-config.js; same generation guard as the Codex catalog.
function _selectedEndpointIsHuggingFace() {
    var hidden = document.getElementById('provider-endpoint-select');
    var ep = hidden ? getLlmEndpointById(hidden.value) : null;
    return !!(ep && typeof isHuggingFaceEndpoint === 'function' && isHuggingFaceEndpoint(ep.url));
}

function _setProviderFieldHuggingFaceMode(on) {
    var input = document.getElementById('provider-provider');
    if (input) input.placeholder = on ? t('e.g. fastest, cheapest, groq or together') : t('e.g. anthropic or novita/bf16');
    if (!on) {
        var pdl = document.getElementById('provider-provider-datalist');
        if (pdl) pdl.innerHTML = '';
        var ph = document.getElementById('provider-provider-hint');
        if (ph) ph.style.display = 'none';
    }
}

function refreshHuggingFaceModelOptions(generation) {
    _setProviderFieldHuggingFaceMode(true);
    var hint = document.getElementById('provider-model-catalog-hint');
    if (hint) { hint.textContent = t('Loading Hugging Face model catalog…'); hint.style.display = ''; }
    fetchHuggingFaceModelCatalog().then(function(models) {
        if (generation !== _codexCatalogGeneration) return;
        var dlNow = document.getElementById('provider-model-datalist');
        if (!dlNow || _selectedModelAuthKind() !== 'endpoint' || !_selectedEndpointIsHuggingFace()) return;
        dlNow.innerHTML = (models || []).map(function(m) {
            return '<option value="' + escapeHtml(m.id) + '" label="' + escapeHtml(huggingFaceModelLabel(m)) + '">' + escapeHtml(huggingFaceModelLabel(m)) + '</option>';
        }).join('');
        var hintNow = document.getElementById('provider-model-catalog-hint');
        if (hintNow) {
            if (models && models.length) {
                hintNow.textContent = tn(models.length, '{count} model on Hugging Face Inference Providers', '{count} models on Hugging Face Inference Providers');
                hintNow.style.display = '';
            } else {
                hintNow.textContent = t('Hugging Face catalog unavailable — type a model ID (e.g. Qwen/Qwen3-8B)');
            }
        }
        refreshHuggingFaceProviderOptions();
    });
}

function refreshHuggingFaceProviderOptions() {
    var pdl = document.getElementById('provider-provider-datalist');
    if (!pdl || _selectedModelAuthKind() !== 'endpoint' || !_selectedEndpointIsHuggingFace()) return;
    var modelInput = document.getElementById('provider-model');
    var modelId = modelInput ? modelInput.value.trim() : '';
    var gen = _codexCatalogGeneration;
    fetchHuggingFaceModelCatalog().then(function(models) {
        if (gen !== _codexCatalogGeneration) return;
        var pdlNow = document.getElementById('provider-provider-datalist');
        if (!pdlNow) return;
        var entry = findHuggingFaceModel(models, modelId);
        pdlNow.innerHTML = huggingFaceProviderOptions(entry).map(function(o) {
            return '<option value="' + escapeHtml(o.value) + '" label="' + escapeHtml(o.label) + '">' + escapeHtml(o.label) + '</option>';
        }).join('');
        var ph = document.getElementById('provider-provider-hint');
        if (ph) {
            if (entry) {
                ph.textContent = tn(entry.providers.length, '{count} inference provider for this model; empty = fastest', '{count} inference providers for this model; empty = fastest');
                ph.style.display = '';
            } else {
                ph.style.display = 'none';
            }
        }
    });
}

// Radio group in the add/edit-model modal: 'chatgpt' | 'claude' | 'endpoint'.
// Selecting 'endpoint' reveals the endpoint / API-key / provider fields.
function selectModelAuthKind(kind) {
    var group = document.getElementById('provider-auth-kind');
    if (group) {
        group.querySelectorAll('.radio-option').forEach(function(opt) {
            var on = opt.getAttribute('data-value') === kind;
            opt.classList.toggle('selected', on);
            opt.setAttribute('aria-checked', on ? 'true' : 'false');
        });
    }
    var custom = document.getElementById('provider-custom-fields');
    if (custom) custom.style.cssText = kind === 'endpoint' ? 'display:flex;flex-direction:column;gap:var(--space-8)' : 'display:none';
    // Effort label: the "sent as high on ChatGPT" badge depends on the auth kind.
    var effortLabel = document.getElementById('modal-effort-label');
    var effortSlider = document.getElementById('modal-effort-slider');
    if (effortLabel && effortSlider) effortLabel.innerHTML = _modalEffortLabelHtml(parseInt(effortSlider.value, 10), kind);
    // Populate (chatgpt) or clear (claude/endpoint) the Model ID suggestions.
    refreshCodexModelOptions();
}

function _selectedModelAuthKind() {
    var sel = document.querySelector('#provider-auth-kind .radio-option.selected');
    // Defensive fallback: 'endpoint' fails loudly (endpoint validation) rather
    // than silently minting a subscription provider.
    return sel ? sel.getAttribute('data-value') : 'endpoint';
}

function closeApiProviderModal() {
    var modal = document.getElementById('api-provider-modal');
    if (modal) modal.remove();
}

async function saveApiProviderFromModal(originalName) {
    var name = document.getElementById('provider-name').value.trim();
    var model = document.getElementById('provider-model').value.trim();
    var providerField = document.getElementById('provider-provider').value.trim();
    // The selected radio is the single source of truth for how this model
    // authenticates — for NEW and EDITED models alike. (PR #824 regression:
    // isOAuth was derived as `!existingProvider || …`, which forced every NEW
    // model onto the subscription path and ignored the typed endpoint.)
    var authKind = _selectedModelAuthKind();
    var isOAuth = authKind === 'chatgpt' || authKind === 'claude';
    var endpointSelect = document.getElementById('provider-endpoint-select');
    var selectedEp = !isOAuth ? getLlmEndpointById(endpointSelect ? endpointSelect.value : '') : null;
    var effortField = document.getElementById('provider-effort');
    var effort = effortField ? effortField.value : '';
    var contextField = document.getElementById('provider-context-limit');
    var contextRaw = contextField ? contextField.value.trim() : '';
    var contextNum = contextRaw ? Number(contextRaw) : NaN;
    if (contextRaw && (!Number.isInteger(contextNum) || contextNum < 1000 || contextNum > 10000000)) {
        showSnackbar(t('Max context must be a whole number between 1000 and 10000000 tokens'), 'error');
        return;
    }

    if (!name || !model) {
        showSnackbar(t('Please fill in all required fields (Name, Model ID)'), 'error');
        return;
    }
    if (!isOAuth && !selectedEp) {
        showSnackbar(t('Please select an Endpoint — add one in Settings → LLM Endpoints first'), 'error');
        return;
    }
    
    // A8A3-01: models are keyed by name in IndexedDB (130-indexeddb.js, keyPath 'name'),
    // so a put under another model's name silently replaces it. Same guard as
    // saveLlmEndpointFromModal; editing a model without renaming is fine.
    var nameClash = apiProviders.some(function(p) { return p.name === name && p.name !== originalName; });
    if (nameClash) {
        showSnackbar(t('A model with that name already exists'), 'error');
        return; // keep modal open with the user's input intact
    }
    var renamingCurrent = !!(originalName && originalName !== name && currentProvider === originalName);
    
    // No maxTokens / thinkingBudget on the saved provider — token budgets
    // are GLOBAL settings (core/030-config.js), pure-global design.
    var provider = {
        name: name,
        model: model
    };
    if (isOAuth) {
        provider.apiKey = 'oauth';
        if (authKind === 'chatgpt') {
            provider.endpoint = 'https://chatgpt.com/backend-api/codex/responses';
            provider.isChatGPTOAuth = true;
        } else {
            provider.endpoint = 'https://api.anthropic.com/v1/messages';
            provider.isClaudeOAuth = true;
        }
    } else {
        // Reference the configured endpoint AND snapshot its url/key inline —
        // the request path (app/010-llm-streaming.js, background.js) reads
        // provider.endpoint / provider.apiKey directly.
        provider.endpointId = selectedEp.id;
        provider.endpoint = selectedEp.url;
        provider.apiKey = selectedEp.apiKey || '';
    }
    if (providerField && !isOAuth) provider.provider = providerField;
    if (effort) provider.effort = effort;

    // Max context override: keyed by the FINAL saved provider/model (a rename
    // or model change moves the override to the new key; blank = default).
    var oldKey = originalName && contextField && contextField.dataset.originalKey;
    var newKey = contextField && contextProviderKey(null, provider);

    try {
        await saveApiProvider(provider, originalName || null, newKey ? {
            originalId: contextField.originalProvider && contextField.originalProvider.creationId,
            oldKey: oldKey, newKey: newKey, baseline: Number(contextField.defaultValue) || null, limit: contextRaw ? contextNum : null
        } : null);
    } catch (e) {
        if (contextField && e && e.latestLimit !== undefined) {
            contextField.defaultValue = contextField.value = e.latestLimit || '';
        }
        console.error('Failed to save API provider:', e);
        showSnackbar(t('Could not save provider: {error}', {error: String(e && e.message)}), 'error');
        return; // keep modal open with the user's input intact
    }
    if (renamingCurrent) {
        currentProvider = name;
        saveProviderToStorage();
        updateModelDisplay();
    }
    // A newly added model becomes the selected one; editing never switches.
    if (!originalName) changeProvider(name);
    if (newKey) updateContextIndicator();
    closeApiProviderModal();
    renderLlmEndpointsList(); // S8A-04: refresh the endpoints' "N models" tags
    renderApiProvidersList();
    showSnackbar(originalName ? t('Provider updated') : t('Provider added'), 'success');
}

function editApiProvider(providerName) {
    var provider = apiProviders.find(function(p) { return p.name === providerName; });
    if (provider) {
        showAddApiProviderModal(provider);
    }
}

// Delete button in the EDIT-model modal footer. Same confirm + delete flow as
// the settings list's trash button; the modal only closes once the user
// confirms (cancelling the confirm keeps the edit modal open, untouched).
async function deleteApiProviderFromModal(providerName) {
    var field = document.getElementById('provider-context-limit');
    var expected = field && field.originalProvider;
    var provider = apiProviders.find(function(p) { return p.name === providerName; });
    if (!provider) return;
    if (await showConfirmModal(t('Delete Model'), t('Delete model "{name}"? This cannot be undone.', { name: escapeHtml(provider.name) }), 'danger')) {
        closeApiProviderModal();
        await deleteApiProviderAndRefresh(providerName, expected);
    }
}

async function confirmDeleteApiProvider(providerName) {
    var provider = apiProviders.find(function(p) { return p.name === providerName; });
    if (!provider) return;
    
    if (await showConfirmModal(t('Delete Provider'), t('Delete provider "{name}"? This cannot be undone.', { name: escapeHtml(provider.name) }), 'danger')) {
        await deleteApiProviderAndRefresh(providerName, provider);
    }
}

async function deleteApiProviderAndRefresh(providerName, expected) {
    var wasCurrent = currentProvider === providerName;
    var replacement = wasCurrent
        ? (apiProviders.length > 1 ? apiProviders.find(function(p) { return p.name !== providerName; }).name : 'Opus 5.6')
        : currentProvider;
    try {
        await deleteApiProvider(providerName, expected);
    } catch (e) {
        console.error('Failed to delete API provider:', e);
        showSnackbar(t('Could not delete provider: {error}', {error: (e && e.message) || t('storage transaction failed')}), 'error');
        return;
    }
    // Only publish selection/UI changes after deleteApiProvider confirms commit.
    if (wasCurrent) {
        currentProvider = replacement;
        saveProviderToStorage();
    }
    renderLlmEndpointsList(); // S8A-04: refresh the endpoints' "N models" tags
    renderApiProvidersList();
    updateModelDisplay();
    showSnackbar(t('Provider deleted'), 'success');
}

// System Prompt Editor Functions
// savedDraft: optional _systemPromptDraftState() result captured by a caller that has already
// replaced the textarea (renderSettingsPage); without it the live textarea is read.
function renderSystemPromptEditor(savedDraft) {
    var container = document.getElementById('system-prompt-editor-container');
    if (!container) return;
    
    var isEditing = systemPromptEditMode;
    var isCustom = hasCustomSystemPrompt();
    var template = getSystemPromptTemplate();
    // A re-render while editing (a direct call, or a language switch -> refreshI18nViews ->
    // renderSettingsPage) keeps the unsaved draft, its selection, scroll and focus instead of the saved template.
    var draft = isEditing ? ((savedDraft && typeof savedDraft.value === 'string') ? savedDraft : _systemPromptDraftState(template)) : null;
    if (draft) template = draft.value;
    var expandedPrompt = expandSystemPromptPlaceholders(template);
    var tokenCount = estimateTokens(expandedPrompt);
    
    // Calculate tools token count too
    var tools = getEnabledTools();
    var toolsJson = JSON.stringify(tools);
    var toolsTokenCount = estimateTokens(toolsJson);
    var totalTokenCount = tokenCount + toolsTokenCount;
    
    var content = isEditing ? escapeHtml(template) : escapeHtml(expandedPrompt);
    
    var html = '<div class="system-prompt-editor">' +
        '<div class="system-prompt-toolbar">' +
            '<div class="system-prompt-toolbar-left">' +
                (isEditing ? 
                    '<span class="system-prompt-mode-badge editing">' + t('Editing Template') + '</span>' :
                    '<span class="system-prompt-mode-badge preview">' + t('Preview Mode') + '</span>') +
                (isCustom ? '<span class="system-prompt-custom-badge">' + t('Custom') + '</span>' : '') +
            '</div>' +
            '<div class="system-prompt-toolbar-right">' +
                (isEditing ?
                    '<button class="skills-action-btn" onclick="cancelSystemPromptEdit()">' + UI_ICONS.close + ' ' + t('Cancel') + '</button>' +
                    '<button class="skills-action-btn primary" onclick="saveSystemPromptEdit()">' + UI_ICONS.save + ' ' + t('Save') + '</button>' :
                    (isCustom ? '<button class="skills-action-btn" onclick="revertSystemPromptToDefault()">' + UI_ICONS.refresh + ' ' + t('Revert to Default') + '</button>' : '') +
                    '<button class="skills-action-btn primary" onclick="startSystemPromptEdit()">' + UI_ICONS.edit + ' ' + t('Edit') + '</button>') +
            '</div>' +
        '</div>' +
        '<div class="system-prompt-content-wrapper">' +
            (isEditing ?
                '<textarea id="system-prompt-textarea" class="system-prompt-textarea" oninput="updateSystemPromptTokenCount()">' + escapeHtml(template) + '</textarea>' :
                '<pre class="system-prompt-preview">' + content + '</pre>') +
            '<div class="system-prompt-token-count">' +
                '<span id="system-prompt-token-display">' + tn(totalTokenCount, '{count} token', '{count} tokens') + '</span>' +
                '<span class="system-prompt-token-detail">' + t('(prompt: {prompt} + tools: {tools})', {prompt: i18nFormatNumber(tokenCount), tools: i18nFormatNumber(toolsTokenCount)}) + '</span>' +
            '</div>' +
        '</div>' +
        '<div class="system-prompt-placeholders-help">' +
            '<strong>' + t('Available Placeholders:') + '</strong> ' +
            '<code>{{CURRENT_DATE}}</code> - ' + t("Today's date") + ', ' +
            '<code>{{ORCHESTRATOR_POLICY}}</code> - ' + t('Delegation policy (main chats only; empty for sub-agents)') + ', ' +
            '<code>{{DISABLED_TOOLS}}</code> - ' + t('List of disabled tools') + ', ' +
            '<code>{{SKILLS_SUMMARY}}</code> - ' + t('Available skills list') + ', ' +
            '<code>{{TOOL_CATALOG}}</code> - ' + t('Deferred-tool catalog (empty when deferred tool loading is off)') +
        '</div>' +
    '</div>';
    
    container.innerHTML = html;
    if (draft) _restoreSystemPromptDraft(draft);
}

// Live #system-prompt-textarea state (value, selection, scroll, focus), or null when there is
// no textarea yet or its value is still the saved template.
function _systemPromptDraftState(savedTemplate) {
    var ta = document.getElementById('system-prompt-textarea');
    if (!ta || typeof ta.value !== 'string' || ta.value === savedTemplate) return null;
    return { value: ta.value, start: ta.selectionStart, end: ta.selectionEnd, direction: ta.selectionDirection,
        scrollTop: ta.scrollTop, focused: document.activeElement === ta };
}

function _restoreSystemPromptDraft(d) {
    var ta = document.getElementById('system-prompt-textarea');
    if (!ta || !d) return false;
    try {
        if (d.focused && typeof ta.focus === 'function') ta.focus();
        if (typeof ta.setSelectionRange === 'function' && typeof d.start === 'number') ta.setSelectionRange(d.start, typeof d.end === 'number' ? d.end : d.start, d.direction || 'none');
        if (typeof d.scrollTop === 'number') ta.scrollTop = d.scrollTop;
    } catch (e) {}
    return true;
}

function startSystemPromptEdit() {
    systemPromptEditMode = true;
    renderSystemPromptEditor();
    // Focus the textarea
    var textarea = document.getElementById('system-prompt-textarea');
    if (textarea) textarea.focus();
}

function cancelSystemPromptEdit() {
    systemPromptEditMode = false;
    renderSystemPromptEditor();
}

async function saveSystemPromptEdit() {
    var textarea = document.getElementById('system-prompt-textarea');
    if (!textarea) return;
    
    var newTemplate = textarea.value;
    
    // Validate that the template is not empty
    if (!newTemplate.trim()) {
        showSnackbar(t('System prompt cannot be empty'), 'error');
        return;
    }
    
    // Save the custom prompt
    await saveCustomSystemPrompt(newTemplate);
    systemPromptEditMode = false;
    renderSystemPromptEditor();
    showSnackbar(t('System prompt saved'), 'success');
}

async function revertSystemPromptToDefault() {
    var confirmed = await showConfirmModal(t('Revert to Default'), t('Are you sure you want to revert to the default system prompt? Your custom prompt will be deleted.'));
    if (!confirmed) return;
    
    await clearCustomSystemPrompt();
    systemPromptEditMode = false;
    renderSystemPromptEditor();
    showSnackbar(t('Reverted to default system prompt'), 'success');
}

// Settings toggle for deferred tool loading (core/030-config.js). Persists
// the flag and mirrors it into a live SW so background runs pick it up
// immediately (same pattern as toggleHook → pushHooksSettingsToOffscreen).
async function toggleDeferredTools(enabled) {
    await saveDeferredToolsEnabled(!!enabled);
    if (typeof pushDeferredToolsSettingToOffscreen === 'function') {
        pushDeferredToolsSettingToOffscreen(!!enabled);
    }
    if (typeof showSnackbar === 'function') {
        showSnackbar(enabled ? t('Deferred tool loading enabled') : t('Deferred tool loading disabled'), 'success');
    }
}

// Settings toggles for the P4 kill-switches (core/030-config.js
// P4_FLAG_DEFAULTS / saveP4Flag). No offscreen push needed: the SW re-reads
// the flags on every run-agent gate via loadAssumedContextTokens().
async function toggleP4Flag(name, enabled) {
    if (typeof saveP4Flag === 'function') {
        await saveP4Flag(name, !!enabled);
    }
    if (typeof showSnackbar === 'function') {
        showSnackbar(enabled ? t('{name} enabled', {name: String(name)}) : t('{name} disabled', {name: String(name)}), 'success');
    }
}

function updateSystemPromptTokenCount() {
    var textarea = document.getElementById('system-prompt-textarea');
    var tokenDisplay = document.getElementById('system-prompt-token-display');
    var detailDisplay = document.querySelector('.system-prompt-token-detail');
    if (!textarea || !tokenDisplay) return;
    
    var template = textarea.value;
    var expandedPrompt = expandSystemPromptPlaceholders(template);
    var tokenCount = estimateTokens(expandedPrompt);
    
    var tools = getEnabledTools();
    var toolsJson = JSON.stringify(tools);
    var toolsTokenCount = estimateTokens(toolsJson);
    var totalTokenCount = tokenCount + toolsTokenCount;
    
    tokenDisplay.textContent = tn(totalTokenCount, '{count} token', '{count} tokens');
    if (detailDisplay) {
        detailDisplay.textContent = t('(prompt: {prompt} + tools: {tools})', {prompt: i18nFormatNumber(tokenCount), tools: i18nFormatNumber(toolsTokenCount)});
    }
}

// Canonical ServiceNow permission keys for the "ServiceNow API" group,
// derived from INSTANCE_PERMISSION_KEYS (core/070-permissions.js =
// INSTANCE_READ_KEYS.concat(INSTANCE_WRITE_KEYS)) so a key added there --
// e.g. 'sn:run_script', server-side script execution -- automatically gets a
// row in the UI. Both permission renderers (renderSettingsToolPermissions
// here and renderToolPermissions in ui/140-dropdowns.js) used to hardcode a
// 4-key list, which is exactly how sn:run_script ended up with a radio group
// that had no container to render into. Read keys come first, matching the
// canonical list order.
function _snPermissionKeys() {
    return INSTANCE_PERMISSION_KEYS.filter(function(k) { return k.indexOf('sn:') === 0; });
}

function renderSettingsToolPermissions() {
    var container = document.getElementById('settings-tool-permissions');
    if (!container) return;
    // Delegate to the shared renderToolPermissions logic but target the settings container
    // We temporarily swap the container ID to reuse the same render
    var html = '';
    var host = getConnectedInstanceHost();
    var instPerms = host ? (instancePermissions[host] || { tier: 'manual', tools: {} }) : null;
    // auto AND dev ignore per-tool settings — both grey out the per-tool controls.
    var isAutoTier = instPerms && (instPerms.tier === 'auto' || instPerms.tier === 'dev');

    // Reset link (only when non-default)
    if (hasNonDefaultPermissions()) {
        html += '<div style="text-align:end;margin-bottom:var(--space-4);">';
        html += '<a href="#" onclick="event.preventDefault(); resetAllPermissionsToDefaults()" style="font-size:var(--text-caption);color:var(--text-muted);text-decoration:underline;">' + t('Reset to defaults') + '</a>';
        html += '</div>';
    }

    // --- Instance section ---
    var instanceTitle = host ? host.split('.')[0] : t('No instance connected');
    var disabledClass = host ? '' : ' disabled';

    html += '<div class="tool-permission-section' + disabledClass + '">';
    html += '<div class="tool-permission-section-header">';
    html += '<span class="tool-permission-section-title">' + UI_ICONS.api + ' ' + escapeHtml(instanceTitle) + '</span>';
    if (host) {
        html += '<div class="instance-tier-toggle" id="settings-instance-tier-toggle"></div>';
    }
    html += '</div>';

    if (host) {
        html += '<div class="tool-permission-group">';
        html += '<div class="tool-permission-group-title">' + t('ServiceNow API') + ' ' + _toolSourceBtn('servicenow_api') + ' ' + _toolSourceBtn('servicenow_diff_edit') + ' ' + _toolSourceBtn('servicenow_run_script') + '</div>';
        _snPermissionKeys().forEach(function(key) {
            var displayName = TOOL_DISPLAY_NAMES[key] ? t(TOOL_DISPLAY_NAMES[key]) : key;
            var containerId = 'settings-perm-' + key.replace(/[^a-zA-Z0-9]/g, '-');
            html += '<div class="tool-permission-item tool-permission-subitem' + (isAutoTier ? ' tier-auto' : '') + '">' +
                '<span class="tool-permission-name">' + displayName + '</span>' +
                '<div class="tool-permission-control" id="' + containerId + '"></div>' +
            '</div>';
        });
        html += '</div>';

        html += '<div class="tool-permission-group">';
        html += '<div class="tool-permission-group-title">' + t('Browser') + ' ' + _toolSourceBtn('iframe_tool') + '</div>';
        INSTANCE_PERMISSION_KEYS.filter(function(k) { return k.startsWith('browser:'); }).forEach(function(key) {
            var displayName = TOOL_DISPLAY_NAMES[key] ? t(TOOL_DISPLAY_NAMES[key]) : key;
            var containerId = 'settings-perm-' + key.replace(/[^a-zA-Z0-9]/g, '-');
            html += '<div class="tool-permission-item tool-permission-subitem' + (isAutoTier ? ' tier-auto' : '') + '">' +
                '<span class="tool-permission-name">' + displayName + '</span>' +
                '<div class="tool-permission-control" id="' + containerId + '"></div>' +
            '</div>';
        });
        html += '</div>';
    }
    html += '</div>';

    // --- Global section ---
    html += '<div class="tool-permission-section">';
    html += '<div class="tool-permission-section-header">';
    html += '<span class="tool-permission-section-title">' + UI_ICONS.tool + ' ' + t('Global Tools') + '</span>';
    html += '</div>';

    var manageSkillKeys = GLOBAL_PERMISSION_KEYS.filter(function(k) { return k.startsWith('manage_skill:'); });
    var workspaceKeys = GLOBAL_PERMISSION_KEYS.filter(function(k) { return k.startsWith('workspace:'); });
    var documentKeys = GLOBAL_PERMISSION_KEYS.filter(function(k) { return k.startsWith('document:'); });
    var otherGlobalKeys = GLOBAL_PERMISSION_KEYS.filter(function(k) {
        return !k.startsWith('manage_skill:') && !k.startsWith('workspace:') && !k.startsWith('document:');
    });

    otherGlobalKeys.forEach(function(key) {
        var displayName = TOOL_DISPLAY_NAMES[key] ? t(TOOL_DISPLAY_NAMES[key]) : key;
        var containerId = 'settings-perm-' + key.replace(/[^a-zA-Z0-9]/g, '-');
        // For ungrouped global keys, the permission key IS the tool name, so we can show a source link.
        var hasTool = TOOLS.some(function(tool) { return tool.function.name === key; });
        html += '<div class="tool-permission-item">' +
            '<span class="tool-permission-name">' + displayName + (hasTool ? ' ' + _toolSourceBtn(key) : '') + '</span>' +
            '<div class="tool-permission-control" id="' + containerId + '"></div>' +
        '</div>';
    });

    html += '<div class="tool-permission-group">';
    html += '<div class="tool-permission-group-title">' + t('Manage Agent Skill') + ' ' + _toolSourceBtn('manage_skill') + '</div>';
    manageSkillKeys.forEach(function(key) {
        var displayName = TOOL_DISPLAY_NAMES[key] ? t(TOOL_DISPLAY_NAMES[key]) : key;
        var containerId = 'settings-perm-' + key.replace(/[^a-zA-Z0-9]/g, '-');
        html += '<div class="tool-permission-item tool-permission-subitem">' +
            '<span class="tool-permission-name">' + displayName + '</span>' +
            '<div class="tool-permission-control" id="' + containerId + '"></div>' +
        '</div>';
    });
    html += '</div>';

    html += '<div class="tool-permission-group">';
    html += '<div class="tool-permission-group-title">' + t('Workspace') + ' ' + _toolSourceBtn('workspace') + '</div>';
    workspaceKeys.forEach(function(key) {
        var displayName = TOOL_DISPLAY_NAMES[key] ? t(TOOL_DISPLAY_NAMES[key]) : key;
        var containerId = 'settings-perm-' + key.replace(/[^a-zA-Z0-9]/g, '-');
        html += '<div class="tool-permission-item tool-permission-subitem">' +
            '<span class="tool-permission-name">' + displayName + '</span>' +
            '<div class="tool-permission-control" id="' + containerId + '"></div>' +
        '</div>';
    });
    html += '</div>';

    html += '<div class="tool-permission-group">';
    html += '<div class="tool-permission-group-title">' + t('Smart Document') + ' ' + _toolSourceBtn('document') + '</div>';
    documentKeys.forEach(function(key) {
        var displayName = TOOL_DISPLAY_NAMES[key] ? t(TOOL_DISPLAY_NAMES[key]) : key;
        var containerId = 'settings-perm-' + key.replace(/[^a-zA-Z0-9]/g, '-');
        html += '<div class="tool-permission-item tool-permission-subitem">' +
            '<span class="tool-permission-name">' + displayName + '</span>' +
            '<div class="tool-permission-control" id="' + containerId + '"></div>' +
        '</div>';
    });
    html += '</div>';

    // Skill tools
    var skillToolKeys = [];
    var activeSkillIds = Object.keys(activeSkills);
    activeSkillIds.forEach(function(skillId) {
        var skill = skills[skillId];
        var skillToolsForSkill = skillTools[skillId] || {};
        var toolNames = Object.keys(skillToolsForSkill);
        if (toolNames.length > 0) {
            var skillName = skill ? (skill.name || skill.id) : skillId;
            html += '<div class="tool-permission-group">';
            html += '<div class="tool-permission-group-title">' + t('Skill: {name}', {name: escapeHtml(skillName)}) + '</div>';
            toolNames.forEach(function(toolName) {
                var permKey = 'skill:' + toolName;
                var containerId = 'settings-perm-' + permKey.replace(/[^a-zA-Z0-9]/g, '-');
                skillToolKeys.push(permKey);
                html += '<div class="tool-permission-item tool-permission-subitem">' +
                    '<span class="tool-permission-name">' + escapeHtml(toolName) + ' ' + _toolSourceBtn(toolName, skillId) + '</span>' +
                    '<div class="tool-permission-control" id="' + containerId + '"></div>' +
                '</div>';
            });
            html += '</div>';
        }
    });

    html += '</div>';
    container.innerHTML = html;

    // Render tier toggle
    if (host) {
        var tierContainer = document.getElementById('settings-instance-tier-toggle');
        if (tierContainer) {
            var currentTier = instPerms ? instPerms.tier : 'manual';
            // Shared Manual / Auto / Dev control (ui/140-dropdowns.js _instanceTierToggleHtml).
            tierContainer.innerHTML = _instanceTierToggleHtml(currentTier, ' renderSettingsToolPermissions();');
        }
    }

    // Render instance permission radios
    if (host) {
        INSTANCE_PERMISSION_KEYS.forEach(function(key) {
            var containerId = 'settings-perm-' + key.replace(/[^a-zA-Z0-9]/g, '-');
            var perm = (instPerms && instPerms.tools && instPerms.tools[key]) ||
                (isReadPermissionKey(key) ? 'allow' : 'ask');
            _renderPermRadio(containerId, perm, key, true, isAutoTier);
        });
    }

    // Render global permission radios
    GLOBAL_PERMISSION_KEYS.concat(skillToolKeys).forEach(function(key) {
        var containerId = 'settings-perm-' + key.replace(/[^a-zA-Z0-9]/g, '-');
        // Keep in sync with ui/140-dropdowns.js:281 and the worker default in
        // worker/025-permissions-helpers.js (get_cookie → 'allow').
        var perm = toolPermissions[key] || getGlobalDefaultPermission(key);
        _renderPermRadio(containerId, perm, key, false, false);
    });
}

// NAV-SYNC: one async remote workspace sync per page navigation (fire-and-
// forget). Guarded so at most ONE sync is in flight at a time — navigating
// rapidly while a sync is still running does NOT stack additional syncs;
// the next navigation after it settles triggers a fresh one.
var _navWsSyncInFlight = false;
function triggerNavWorkspaceSync() {
    if (_navWsSyncInFlight) return;
    if (typeof syncAndUpdateWorkspaceHeader !== 'function') return;
    _navWsSyncInFlight = true;
    Promise.resolve()
        // Routine navigation refreshes update final status without flashing a loader.
        .then(function() { return syncAndUpdateWorkspaceHeader(false); })
        .catch(function() {})
        .then(function() { _navWsSyncInFlight = false; });
}

// NAV-SYNC: also sync when the user comes back to the extension tab/window
// (tab switch, window focus, side-panel re-open). Same guard — at most one
// sync in flight; returning while one runs is a no-op.
// Credits are fetched once at init and otherwise never refreshed — piggyback
// a throttled refresh here too (60s min interval so window-focus churn
// doesn't hammer the credits endpoint; the OAuth path is header-cache only).
var _creditsFocusLastFetch = 0;
function _onExtensionTabReturn() {
    try { triggerNavWorkspaceSync(); } catch (e) {}
    var now = Date.now();
    if (now - _creditsFocusLastFetch > 60000 && typeof fetchCredits === 'function') {
        _creditsFocusLastFetch = now;
        try { fetchCredits(); } catch (e) {}
    }
}
document.addEventListener('visibilitychange', function() {
    if (document.visibilityState === 'visible') _onExtensionTabReturn();
});
window.addEventListener('focus', _onExtensionTabReturn);

// Helper to hide all panels
function hideAllPanels() {
    // A2A2-01: leaving Home for Dashboard/Skills/Docs/… never saved the home
    // composer draft, so it was gone on the way back. Every view change runs
    // through here, so save it (and persist it) while Home is still visible.
    // Non-destructive: an empty composer is skipped, because renderHome()
    // recreates it empty and openHomeView() refills it 100ms later; clears
    // are already saved by the live input listener and sendHomeMessage().
    var hp = document.getElementById('home-panel');
    if (hp && hp.style.display && hp.style.display !== 'none' && typeof savePendingTextForContext === 'function') {
        var hpInput = document.getElementById('home-message-input');
        if (hpInput && hpInput.value) {
            try { savePendingTextForContext('home'); if (typeof persistPendingTextsToStorage === 'function') persistPendingTextsToStorage(); } catch (e) {}
        }
    }
    var panels = ['main-area', 'skills-panel', 'dashboard-panel', 'home-panel', 'settings-page-panel', 'docs-panel', 'history-panel', 'documents-panel'];
    panels.forEach(function(id) {
        var el = document.getElementById(id);
        if (el) el.style.display = 'none';
    });
    // Most home exits funnel through here (selectChat, popstate, the view
    // toggles) WITHOUT calling closeHomeView(), which used to leave the home
    // trail-animation rAF loop + its window resize/mouse listeners running
    // against the hidden canvas. Stop it whenever home is hidden; re-entering
    // home restarts it via renderHome()'s deferred init. typeof-guarded for
    // bundles/load paths where ui/030-home-view.js isn't present.
    if (typeof stopHomeTrailAnimation === 'function') {
        try { stopHomeTrailAnimation(); } catch (e) {}
    }
    // Hide browser controls (URL input) when leaving views
    var browserControls = document.getElementById('browser-controls');
    if (browserControls) browserControls.style.display = 'none';
    var homeBrowserControls = document.getElementById('home-browser-controls');
    if (homeBrowserControls) homeBrowserControls.style.display = 'none';
    // Auto-close sidebar overlay on mobile / side panel mode
    if (!sidebarCollapsed && (document.body.classList.contains('sidepanel-mode') || window.innerWidth <= 480)) {
        toggleSidebar();
    }
    // NAV-SYNC: every page/view transition funnels through hideAllPanels —
    // kick exactly one async GitHub workspace sync (no-op if one is running).
    try { triggerNavWorkspaceSync(); } catch (e) {}
}

// Show chat view with browser controls
function showChatView() {
    var mainArea = document.getElementById('main-area');
    if (mainArea) mainArea.style.display = 'flex';
    // SWM2-T3: returning from a non-chat view (which posted focus-chat(null) and set
    // _focusSignalReceived=true) leaves no chat pinned as focused — the idle sweep then
    // GCs the viewed chat's transcript. Re-post focus so the viewed chat is re-pinned.
    if (currentView === 'chat' && typeof currentChatId !== 'undefined' && currentChatId && typeof pushFocusChatToOffscreen === 'function') {
        pushFocusChatToOffscreen(currentChatId);
    }
    // Returning to the chat view counts as 'seeing' the focused chat — consume
    // its finished-chat badge entry (ui/165-finished-chat-badge.js). Covers the
    // home/history → back-to-chat path, which bypasses selectChat().
    if (currentView === 'chat' && typeof currentChatId !== 'undefined' && currentChatId && typeof clearUnseenFinishedChat === 'function') {
        try { clearUnseenFinishedChat(currentChatId); } catch (e) {}
    }
    // ...and stamp lastViewedAt for the same reason: the jobs rows/cards bell +
    // unread-bold predicates compare lastResponseAt/lastActivityAt against
    // lastViewedAt, and activity that landed while the user was on the home/
    // history view (where the focused chat does NOT count as viewed — see
    // _isChatViewFocused in tools/120-actions.js) must be consumed when the
    // user returns to the chat view and can actually see the messages.
    if (currentView === 'chat' && typeof currentChatId !== 'undefined' && currentChatId &&
        typeof chats !== 'undefined' && chats[currentChatId]) {
        if (typeof dispatchChatMeta === 'function') dispatchChatMeta(currentChatId, { lastViewedAt: Date.now() }); // FLUX-4C lane
        if (typeof renderJobsBadge === 'function') { try { renderJobsBadge(); } catch (e) {} }
    }
    // CHAT-CONTROLS SSOT: every return-to-chat path repaints Pause/Continue/Retry here
    // (#main-area was hidden by hideAllPanels and nothing else re-derived on the way back).
    if (typeof syncChatControlsUI === 'function') syncChatControlsUI(typeof currentChatId !== 'undefined' ? currentChatId : null);
}

// Update all sidebar button states
function updateAllButtonStates() {
    var buttons = {
        'new-chat-nav-btn': currentView === 'home',
        'skills-btn': currentView === 'skills',
        'dashboard-btn': currentView === 'dashboard' || currentView === 'widget-editor',
        'settings-page-btn': currentView === 'settings-page',
        'docs-btn': currentView === 'docs',
        'documents-btn': currentView === 'documents'
    };
    Object.keys(buttons).forEach(function(id) {
        var btn = document.getElementById(id);
        if (btn) btn.classList.toggle('active', buttons[id]);
    });
    // Update history button active state
    var historyRow = document.getElementById('history-toggle-btn');
    if (historyRow) historyRow.classList.toggle('active', currentView === 'history');
    // Shared New Chat header (pills) follows the visible page (ui/045-page-layout.js).
    if (typeof mountSharedPageHeader === 'function') {
        try { mountSharedPageHeader(currentView); } catch (e) {}
    }
}

function renderContextControls() {
    return '<label class="settings-page-row"><span>' + t('Automatically compact context') + '</span><input type="checkbox" ' + (autoContextEnabled ? 'checked' : '') + ' onchange="saveAutoContext(this.checked)"></label>';
}

async function saveAutoContext(enabled) {
    await setSetting('autoContextEnabled', enabled);
    autoContextEnabled = enabled;
}
