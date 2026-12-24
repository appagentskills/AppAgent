// Custom Dropdown/Radio Group Component
// Renders as radio group if options <= 3, otherwise as dropdown with search if options > 5
function renderCustomSelect(containerId, options, selectedValue, onChangeCallback, placeholder) {
    var container = document.getElementById(containerId);
    if (!container) return;
    
    placeholder = placeholder || t('Select...');
    
    // If 3 or fewer options, render as radio group
    if (options.length <= 3) {
        var html = '<div class="radio-group">';
        options.forEach(function(opt) {
            var isSelected = opt.value === selectedValue;
            html += '<div class="radio-option' + (isSelected ? ' selected' : '') + '" data-value="' + escapeHtml(opt.value) + '" ' +
                'onclick="event.stopPropagation(); selectRadioOption(\'' + containerId + '\', \'' + escapeJsString(opt.value) + '\', ' + onChangeCallback + ')">' +
                escapeHtml(opt.label) + '</div>';
        });
        html += '</div>';
        container.innerHTML = html;
        return;
    }
    
    // Otherwise render as custom dropdown
    var selectedLabel = placeholder;
    options.forEach(function(opt) {
        if (opt.value === selectedValue) selectedLabel = opt.label;
    });
    
    var showSearch = options.length > 5;
    var dropdownId = containerId + '-dropdown';
    
    var html = '<div class="custom-dropdown" id="' + dropdownId + '">';
    html += '<div class="custom-dropdown-trigger" role="button" aria-haspopup="listbox" aria-expanded="false" data-kbd-click onclick="toggleCustomDropdown(\'' + dropdownId + '\')" tabindex="0">';
    html += '<span class="dropdown-label">' + escapeHtml(selectedLabel) + '</span>';
    html += '<span class="dropdown-arrow">' + UI_ICONS.chevronDown + '</span>';
    html += '</div>';
    html += '<div class="custom-dropdown-menu">';
    
    if (showSearch) {
        html += '<div class="custom-dropdown-search">';
        html += '<input type="text" placeholder="' + escapeHtml(t('Search...')) + '" oninput="filterCustomDropdown(\'' + dropdownId + '\', this.value)" onclick="event.stopPropagation()">';
        html += '</div>';
    }
    
    html += '<div class="custom-dropdown-options" role="listbox">';
    options.forEach(function(opt) {
        var isSelected = opt.value === selectedValue;
        html += '<div class="custom-dropdown-option' + (isSelected ? ' selected' : '') + '" role="option" tabindex="-1" data-kbd-click aria-selected="' + (isSelected ? 'true' : 'false') + '" ' +
            'data-value="' + escapeHtml(opt.value) + '" data-label="' + escapeHtml(opt.label) + '" ' +
            'onclick="selectCustomDropdownOption(\'' + containerId + '\', \'' + dropdownId + '\', \'' + escapeJsString(opt.value) + '\', ' + onChangeCallback + ', event)">' +
            escapeHtml(opt.label) + '</div>';
    });
    html += '</div></div></div>';
    
    container.innerHTML = html;
}

// Keep every custom-dropdown trigger's aria-expanded in step with its
// dropdown's .open class. Called from every open/close path (toggle, option
// select, outside click, Esc ladder) so AT never sees a stale "expanded".
function syncCustomDropdownExpanded() {
    if (typeof document === 'undefined' || !document.querySelectorAll) return;
    document.querySelectorAll('.custom-dropdown-trigger').forEach(function(trig) {
        var dd = trig.closest ? trig.closest('.custom-dropdown') : null;
        var open = !!(dd && dd.classList.contains('open'));
        trig.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
}

function toggleCustomDropdown(dropdownId) {
    var dropdown = document.getElementById(dropdownId);
    if (!dropdown) return;
    
    // Close other open dropdowns first
    document.querySelectorAll('.custom-dropdown.open').forEach(function(d) {
        if (d.id !== dropdownId) d.classList.remove('open');
    });
    
    dropdown.classList.toggle('open');
    var isOpen = dropdown.classList.contains('open');
    var trig = dropdown.querySelector('.custom-dropdown-trigger');
    syncCustomDropdownExpanded();
    
    // Focus search input if exists, else the selected (or first) option so ↑/↓ work.
    if (isOpen) {
        var searchInput = dropdown.querySelector('.custom-dropdown-search input');
        if (searchInput) setTimeout(function() { searchInput.focus(); }, 50);
        else {
            var firstOpt = dropdown.querySelector('.custom-dropdown-option.selected') || dropdown.querySelector('.custom-dropdown-option');
            if (firstOpt && document.activeElement === trig) setTimeout(function() { firstOpt.focus(); }, 0);
        }
    }
}

function filterCustomDropdown(dropdownId, query) {
    var dropdown = document.getElementById(dropdownId);
    if (!dropdown) return;
    
    var options = dropdown.querySelectorAll('.custom-dropdown-option');
    var q = query.toLowerCase();
    var hasVisible = false;
    
    options.forEach(function(opt) {
        var label = (opt.getAttribute('data-label') || '').toLowerCase();
        var match = label.indexOf(q) !== -1;
        opt.style.display = match ? 'block' : 'none';
        if (match) hasVisible = true;
    });
    
    // Show/hide empty message
    var optionsContainer = dropdown.querySelector('.custom-dropdown-options');
    var emptyMsg = dropdown.querySelector('.custom-dropdown-empty');
    if (!hasVisible && !emptyMsg) {
        optionsContainer.insertAdjacentHTML('beforeend', '<div class="custom-dropdown-empty">' + escapeHtml(t('No matches found')) + '</div>');
    } else if (hasVisible && emptyMsg) {
        emptyMsg.remove();
    }
}

function selectCustomDropdownOption(containerId, dropdownId, value, callback, event) {
    if (event) event.stopPropagation();
    var dropdown = document.getElementById(dropdownId);
    if (dropdown) {
        dropdown.classList.remove('open');
        // Update the label. Iterate + compare instead of building an attribute
        // selector: the click-time value is the RAW string (post-#366), and a
        // value containing " or \ makes querySelector('[data-value="..."]')
        // throw a DOMException (invalid selector).
        var option = null;
        dropdown.querySelectorAll('.custom-dropdown-option').forEach(function(o) {
            if (!option && o.getAttribute('data-value') === value) option = o;
        });
        var label = option ? option.getAttribute('data-label') : value;
        var labelEl = dropdown.querySelector('.dropdown-label');
        if (labelEl) labelEl.textContent = label;
        // Update selected state
        dropdown.querySelectorAll('.custom-dropdown-option').forEach(function(o) {
            var sel = o.getAttribute('data-value') === value;
            o.classList.toggle('selected', sel);
            o.setAttribute('aria-selected', sel ? 'true' : 'false');
        });
        syncCustomDropdownExpanded();
    }
    if (callback) callback(value);
}

function selectRadioOption(containerId, value, callback) {
    var container = document.getElementById(containerId);
    if (container) {
        container.querySelectorAll('.radio-option').forEach(function(opt, idx) {
            // Get value from the options array via index or match text
            opt.classList.remove('selected');
        });
        // Find and select the clicked option
        container.querySelectorAll('.radio-option').forEach(function(opt) {
            if (opt.textContent.trim() === value || opt.getAttribute('data-value') === value) {
                opt.classList.add('selected');
            }
        });
    }
    if (callback) callback(value);
}

// Close custom dropdowns when clicking outside
document.addEventListener('click', function(e) {
    if (!e.target.closest('.custom-dropdown')) {
        var closed = false;
        document.querySelectorAll('.custom-dropdown.open').forEach(function(d) {
            d.classList.remove('open');
            closed = true;
        });
        if (closed) syncCustomDropdownExpanded();
    }
});

function renderToolPermissions() {
    var container = document.getElementById('tool-permissions-list');
    if (!container) {
        // Header list was removed; the Settings page list is the only mounted one.
        if (typeof renderSettingsToolPermissions === 'function') renderSettingsToolPermissions();
        return;
    }

    var html = '';
    var host = getConnectedInstanceHost();
    var instPerms = host ? (instancePermissions[host] || { tier: 'manual', tools: {} }) : null;
    // auto AND dev ignore per-tool settings — both grey out the per-tool controls.
    var isAutoTier = instPerms && (instPerms.tier === 'auto' || instPerms.tier === 'dev');

    // Reset link (only when non-default)
    if (hasNonDefaultPermissions()) {
        html += '<div style="text-align:right;margin-bottom:var(--space-4);">';
        html += '<a href="#" onclick="event.preventDefault(); resetAllPermissionsToDefaults()" style="font-size:var(--text-caption);color:var(--text-muted);text-decoration:underline;">' + escapeHtml(t('Reset to defaults')) + '</a>';
        html += '</div>';
    }

    // --- Instance section (top) ---
    var instanceTitle = host ? host.split('.')[0] : t('No instance connected');
    var disabledClass = host ? '' : ' disabled';

    html += '<div class="tool-permission-section' + disabledClass + '">';
    html += '<div class="tool-permission-section-header">';
    html += '<span class="tool-permission-section-title">' + UI_ICONS.api + ' ' + escapeHtml(instanceTitle) + '</span>';
    if (host) {
        html += '<div class="instance-tier-toggle" id="instance-tier-toggle"></div>';
    }
    html += '</div>';

    if (host) {
        // ServiceNow CRUD + server-side script execution. Keys come from the
        // canonical list (_snPermissionKeys -> INSTANCE_PERMISSION_KEYS in
        // core/070-permissions.js, see ui/040-tools-settings.js) rather than a
        // hardcoded array, which is what silently dropped 'sn:run_script'.
        html += '<div class="tool-permission-group">';
        html += '<div class="tool-permission-group-title">' + escapeHtml(t('ServiceNow API')) + '</div>';
        _snPermissionKeys().forEach(function(key) {
            html += _renderInstancePermItem(key, isAutoTier);
        });
        html += '</div>';

        // Browser (write actions)
        html += '<div class="tool-permission-group">';
        html += '<div class="tool-permission-group-title">' + escapeHtml(t('Browser')) + '</div>';
        INSTANCE_PERMISSION_KEYS.filter(function(k) { return k.startsWith('browser:'); }).forEach(function(key) {
            html += _renderInstancePermItem(key, isAutoTier);
        });
        html += '</div>';
    }
    html += '</div>';

    // --- Global section (bottom) ---
    html += '<div class="tool-permission-section">';
    html += '<div class="tool-permission-section-header">';
    html += '<span class="tool-permission-section-title">' + UI_ICONS.tool + ' ' + escapeHtml(t('Global Tools')) + '</span>';
    html += '</div>';

    // Group: Manage Skills
    var manageSkillKeys = GLOBAL_PERMISSION_KEYS.filter(function(k) { return k.startsWith('manage_skill:'); });
    var workspaceKeys = GLOBAL_PERMISSION_KEYS.filter(function(k) { return k.startsWith('workspace:'); });
    var documentKeys = GLOBAL_PERMISSION_KEYS.filter(function(k) { return k.startsWith('document:'); });
    var otherGlobalKeys = GLOBAL_PERMISSION_KEYS.filter(function(k) {
        return !k.startsWith('manage_skill:') && !k.startsWith('workspace:') && !k.startsWith('document:');
    });

    // Other global tools
    otherGlobalKeys.forEach(function(key) {
        html += _renderGlobalPermItem(key);
    });

    // Manage Skill group
    html += '<div class="tool-permission-group">';
    html += '<div class="tool-permission-group-title">' + escapeHtml(t('Manage Agent Skill')) + '</div>';
    manageSkillKeys.forEach(function(key) { html += _renderGlobalPermItem(key, true); });
    html += '</div>';

    // Workspace group
    html += '<div class="tool-permission-group">';
    html += '<div class="tool-permission-group-title">' + escapeHtml(t('Workspace')) + '</div>';
    workspaceKeys.forEach(function(key) { html += _renderGlobalPermItem(key, true); });
    html += '</div>';

    // Document group
    html += '<div class="tool-permission-group">';
    html += '<div class="tool-permission-group-title">' + escapeHtml(t('Smart Document')) + '</div>';
    documentKeys.forEach(function(key) { html += _renderGlobalPermItem(key, true); });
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
            html += '<div class="tool-permission-group-title">' + escapeHtml(t('Skill: {name}', { name: skillName })) + '</div>';
            toolNames.forEach(function(toolName) {
                var permKey = 'skill:' + toolName;
                skillToolKeys.push(permKey);
                html += _renderGlobalPermItem(permKey, true);
            });
            html += '</div>';
        }
    });

    html += '</div>'; // end global section

    container.innerHTML = html;

    // Render tier toggle for instance
    if (host) {
        _renderInstanceTierToggle(instPerms ? instPerms.tier : 'manual');
    }

    // Render radio groups for instance permissions
    if (host) {
        INSTANCE_PERMISSION_KEYS.forEach(function(key) {
            var containerId = 'perm-' + key.replace(/[^a-zA-Z0-9]/g, '-');
            var perm = (instPerms && instPerms.tools && instPerms.tools[key]) ||
                (isReadPermissionKey(key) ? 'allow' : 'ask');
            _renderPermRadio(containerId, perm, key, true, isAutoTier);
        });
    }

    // Render radio groups for global permissions
    GLOBAL_PERMISSION_KEYS.concat(skillToolKeys).forEach(function(key) {
        var containerId = 'perm-' + key.replace(/[^a-zA-Z0-9]/g, '-');
        var perm = toolPermissions[key] || getGlobalDefaultPermission(key);
        _renderPermRadio(containerId, perm, key, false, false);
    });
}

function _renderInstancePermItem(key, isAutoTier) {
    var displayName = TOOL_DISPLAY_NAMES[key] ? t(TOOL_DISPLAY_NAMES[key]) : key;
    var containerId = 'perm-' + key.replace(/[^a-zA-Z0-9]/g, '-');
    return '<div class="tool-permission-item tool-permission-subitem' + (isAutoTier ? ' tier-auto' : '') + '">' +
        '<span class="tool-permission-name">' + displayName + '</span>' +
        '<div class="tool-permission-control" id="' + containerId + '"></div>' +
    '</div>';
}

function _renderGlobalPermItem(key, isSubitem) {
    var displayName = TOOL_DISPLAY_NAMES[key] ? t(TOOL_DISPLAY_NAMES[key]) : key;
    var containerId = 'perm-' + key.replace(/[^a-zA-Z0-9]/g, '-');
    return '<div class="tool-permission-item' + (isSubitem ? ' tool-permission-subitem' : '') + '">' +
        '<span class="tool-permission-name">' + displayName + '</span>' +
        '<div class="tool-permission-control" id="' + containerId + '"></div>' +
    '</div>';
}

function _renderPermRadio(containerId, selectedValue, permKey, isInstance, isAutoTier) {
    var container = document.getElementById(containerId);
    if (!container) return;

    var options = [
        { value: 'allow', label: t('Allow') },
        { value: 'auto', label: t('Auto') },
        { value: 'ask', label: t('Ask') },
        { value: 'disabled', label: t('Off') }
    ];

    var html = '<div class="radio-group radio-group-small' + (isAutoTier ? ' radio-group-disabled' : '') + '">';
    options.forEach(function(opt) {
        var isSelected = opt.value === selectedValue;
        var handler = isInstance ? 'setInstancePermFromRadio' : 'setGlobalPermFromRadio';
        html += '<div class="radio-option' + (isSelected ? ' selected' : '') + '" ' +
            'data-value="' + escapeHtml(opt.value) + '" ' +
            'onclick="event.stopPropagation(); ' + handler + '(\'' + escapeJsString(permKey) + '\', \'' + escapeJsString(opt.value) + '\', this)">' +
            escapeHtml(opt.label) + '</div>';
    });
    html += '</div>';
    container.innerHTML = html;
}

function _renderInstanceTierToggle(currentTier) {
    var container = document.getElementById('instance-tier-toggle');
    if (!container) return;
    container.innerHTML = _instanceTierToggleHtml(currentTier, '');
}

// Shared 3-way segmented control (Manual / Auto / Dev) used by the pill
// dropdown (above) and Settings (ui/040-tools-settings.js). `extraOnClick`
// is appended to each option's handler (Settings re-renders itself).
var INSTANCE_TIERS = ['manual', 'auto', 'dev'];
function _instanceTierToggleHtml(currentTier, extraOnClick) {
    var tier = INSTANCE_TIERS.indexOf(currentTier) !== -1 ? currentTier : 'manual';
    var opts = [
        { v: 'manual', label: t('Manual'), icon: UI_ICONS.lock, title: t('Manual: You control each permission') },
        { v: 'auto', label: t('Auto'), icon: UI_ICONS.sparkle, title: t('Auto: Agent decides for write operations') },
        { v: 'dev', label: t('Dev'), icon: UI_ICONS.zap, title: t('Dev: NO approvals — every tool call on this instance runs without asking') }
    ];
    var html = '<div class="radio-group radio-group-small">';
    opts.forEach(function(o) {
        html += '<div class="radio-option tier-opt-' + o.v + (tier === o.v ? ' selected' : '') + '" title="' + escapeHtml(o.title) + '" ' +
            'onclick="event.stopPropagation(); setInstanceTier(\'' + o.v + '\', this);' + (extraOnClick || '') + '">' + o.icon + ' ' + escapeHtml(o.label) + '</div>';
    });
    return html + '</div>';
}

function setInstanceTier(tier, element) {
    var host = getConnectedInstanceHost();
    if (!host) return;
    if (INSTANCE_TIERS.indexOf(tier) === -1) tier = 'manual';
    if (!instancePermissions[host]) instancePermissions[host] = { tier: 'manual', tools: {} };
    instancePermissions[host].tier = tier;
    saveInstancePermissions();
    // Re-render the full permission list to update disabled state
    renderToolPermissions();
    // Update header to reflect new tier
    if (typeof updateSnStatus === 'function') updateSnStatus();
}

function setInstancePermFromRadio(permKey, value, element) {
    var parent = element.parentElement;
    parent.querySelectorAll('.radio-option').forEach(function(o) { o.classList.remove('selected'); });
    element.classList.add('selected');
    var host = getConnectedInstanceHost();
    if (!host) return;
    if (!instancePermissions[host]) instancePermissions[host] = { tier: 'manual', tools: {} };
    if (!instancePermissions[host].tools) instancePermissions[host].tools = {};
    instancePermissions[host].tools[permKey] = value;
    saveInstancePermissions();
}

function setGlobalPermFromRadio(permKey, value, element) {
    var parent = element.parentElement;
    parent.querySelectorAll('.radio-option').forEach(function(o) { o.classList.remove('selected'); });
    element.classList.add('selected');
    toolPermissions[permKey] = value;
    saveToolPermissions();
}

// Legacy compatibility
function renderPermissionRadioGroup(containerId, selectedValue, permKey) {
    _renderPermRadio(containerId, selectedValue, permKey, false, false);
}

function setToolPermissionFromRadio(permKey, value, element) {
    setGlobalPermFromRadio(permKey, value, element);
}

function getDisabledTools() {
    var disabled = [];
    // Check instance tools (direct key check)
    INSTANCE_PERMISSION_KEYS.forEach(function(key) {
        if (getInstanceToolPermission(key) === 'disabled') {
            disabled.push(key);
        }
    });
    // Check global tools
    GLOBAL_PERMISSION_KEYS.forEach(function(key) {
        if (toolPermissions[key] === 'disabled') {
            disabled.push(key);
        }
    });
    return disabled;
}

// opts.includeDeferred: return the FULL enabled list even when deferred
// tool loading is ON (used by the {{TOOL_CATALOG}} renderer and
// get_tool_schema — core/080-tools.js). Request builders omit it and get
// the slim (core-only) array in deferred mode.
function getEnabledTools(chatId, opts) {
    var baseTools = TOOLS.filter(function(tool) {
        var name = tool.function.name;
        // For servicenow_api, check if ALL CRUD ops are disabled
        if (name === 'servicenow_api') {
            var crudKeys = ['sn:read', 'sn:create', 'sn:update', 'sn:delete'];
            return !crudKeys.every(function(k) { return getInstanceToolPermission(k) === 'disabled'; });
        }
        // servicenow_diff_edit maps to sn:update
        if (name === 'servicenow_diff_edit') {
            return getInstanceToolPermission('sn:update') !== 'disabled';
        }
        // For iframe_tool, check if ALL browser keys are disabled
        if (name === 'iframe_tool') {
            var browserKeys = INSTANCE_PERMISSION_KEYS.filter(function(k) { return k.startsWith('browser:'); });
            return !browserKeys.every(function(k) { return getInstanceToolPermission(k) === 'disabled'; });
        }
        // Hide set_chat_title when autoTitle hook is disabled
        if (name === 'set_chat_title' && !hooksEnabled.autoTitle) return false;
        // Hide set_tldr when autoTldr hook is disabled
        if (name === 'set_tldr' && !hooksEnabled.autoTldr) return false;
        // Hide set_links when autoLinks hook is disabled
        if (name === 'set_links' && !hooksEnabled.autoLinks) return false;
        // Hide set_caveat when autoCaveat hook is disabled
        if (name === 'set_caveat' && !hooksEnabled.autoCaveat) return false;
        // Hide set_followups when autoFollowups hook is disabled
        if (name === 'set_followups' && !hooksEnabled.autoFollowups) return false;
        // runtime_inspect is dev-mode-only: hidden from the LLM unless the
        // reload-rebuilds gate is active (window._pageDevModeActive, set by
        // _pushDevModeToSW). Keep in sync with the worker twin in
        // src/js/worker/025-permissions-helpers.js.
        if (name === 'runtime_inspect' && !window._pageDevModeActive) return false;
        var perm = getToolPermission(name);
        return perm !== 'disabled';
    });
    
    // Add active skill tools
    var skillToolDefs = getActiveSkillTools();
    // Dedupe by name, core-first — keep in sync with worker-side
    // getEnabledTools in src/js/worker/025-permissions-helpers.js. A skill
    // tool shadowing a built-in name (e.g. stale IDB asset after a tool was
    // promoted to core) would otherwise cause "Tool names must be unique".
    var seenToolNames = {};
    baseTools.forEach(function(tool) { seenToolNames[tool.function.name] = true; });
    skillToolDefs = skillToolDefs.filter(function(tool) {
        var n = tool && tool.function && tool.function.name;
        if (!n || seenToolNames[n]) return false;
        seenToolNames[n] = true;
        return true;
    });
    // Deterministic order (prompt-cache / thinking-binding stability):
    // getActiveSkillTools follows activeSkills insertion order, which varies
    // with activation order and SW rehydration, so sort skill tools by name.
    // Core TOOLS keep their static order. Keep in sync with the worker twin.
    skillToolDefs.sort(function(a, b) {
        var x = a.function.name, y = b.function.name;
        return x < y ? -1 : (x > y ? 1 : 0);
    });
    var allTools = baseTools.concat(skillToolDefs);

    // Sub-agent / parent visibility filter. Honors the per-sub tool_roster
    // (which is now deterministic across spawns in a session — same parent
    // tool list minus the nested-delegation trio unless allow_nested:true),
    // and hides sub-only tools (report_to_parent / sleep_self) from parent
    // chats — they're useless outside a sub context and just waste tokens
    // + confuse the model. Optional chatId — when omitted (UI settings
    // preview, layout token counter), returns the unfiltered global list.
    if (chatId && typeof chats !== 'undefined' && chats[chatId]) {
        var _chat = chats[chatId];
        if (_chat.isSubAgent && typeof SubAgents !== 'undefined' && SubAgents.getById) {
            var _rec = SubAgents.getById(_chat.subAgentId);
            if (_rec && Array.isArray(_rec.tool_roster)) {
                var _rosterSet = Object.create(null);
                for (var _ri = 0; _ri < _rec.tool_roster.length; _ri++) _rosterSet[_rec.tool_roster[_ri]] = true;
                allTools = allTools.filter(function(tool) {
                    return _rosterSet[tool.function && tool.function.name];
                });
            }
        } else {
            // Tool Profiles (core/078-tool-profiles.js): non-sub chats (main
            // agent, background Action chats) load only core + orchestrator +
            // code + servicenow REGISTRY tools. Skill-provided tools keep
            // legacy always-on behavior here (gated by skill activation) so
            // skill actions (run_audit, web_search, …) keep working. Keep in
            // sync with the worker twin in src/js/worker/025-permissions-helpers.js.
            var _regSet = Object.create(null);
            baseTools.forEach(function(tool) { _regSet[tool.function.name] = true; });
            var _mainSet = null;
            if (typeof getToolNamesForProfiles === 'function') {
                _mainSet = Object.create(null);
                getToolNamesForProfiles(['orchestrator', 'code', 'servicenow']).forEach(function(n) { _mainSet[n] = true; });
            }
            allTools = allTools.filter(function(tool) {
                var n = tool.function && tool.function.name;
                if (n === 'report_to_parent' || n === 'sleep_self') return false;
                if (_mainSet && _regSet[n] && !_mainSet[n]) return false;
                return true;
            });
        }
    }

    // Deferred tool loading (experimental): when the flag is ON the request
    // declares only the CORE tools with full schemas; every other enabled
    // tool is discoverable via the {{TOOL_CATALOG}} system-prompt block +
    // get_tool_schema. Split + strip logic is SHARED (core/080-tools.js:
    // getDeferredSplit / prepareToolsForRequest) — do NOT fork it here.
    // Permission/hook/dev-mode/roster filtering above ran BEFORE this split,
    // so a disabled tool appears in neither the slim array nor the catalog.
    // Keep in sync with the worker twin in src/js/worker/025-permissions-helpers.js.
    var _deferredActive = (typeof isDeferredToolsActive === 'function') && isDeferredToolsActive();
    if (_deferredActive && !(opts && opts.includeDeferred)) {
        allTools = getDeferredSplit(allTools).core;
    }
    // Strip non-wire fields: `short` always (must never ship), `headless`
    // only in deferred mode — the flag-OFF array stays byte-identical to
    // the legacy wire shape (which ships the stamped `headless` key).
    if (typeof prepareToolsForRequest === 'function') {
        allTools = prepareToolsForRequest(allTools, _deferredActive);
    }
    if (typeof putStatusMessageFirst === 'function') allTools = putStatusMessageFirst(allTools); // core/078, shared by both twins

    // Add cache_control on the last tool so Anthropic caches the entire tools block
    if (allTools.length > 0) {
        var last = Object.assign({}, allTools[allTools.length - 1]);
        last.cache_control = { type: 'ephemeral' };
        allTools[allTools.length - 1] = last;
    }
    return allTools;
}

// `chatId` (optional): the calling chat — "Allow for this chat" grants are
// keyed by ROOT chat (core/070-permissions.js chatPermKey) and checked FIRST.
// `targetHost` (optional): host the call targets (core/070
// resolvePermissionTargetHost(args)); undefined → the connected instance,
// null → unresolvable explicit args.instance (no-instance defaults).
function getToolPermission(toolName, methodOrAction, chatId, targetHost) {
    var permKey = resolvePermissionKey(toolName, methodOrAction);

    // Instance-scoped permissions
    if (isInstancePermissionKey(permKey)) {
        return getInstanceToolPermission(permKey, chatId, targetHost);
    }

    // Global permissions
    // An explicit 'disabled' (Settings > Tool permissions) is the user's hard
    // stop and wins over any "Allow for this chat" grant — the grant may have
    // been made BEFORE the user disabled the tool. Mirrors worker/025.
    if (toolPermissions[permKey] === 'disabled') return 'disabled';
    // Then the chat grant (beats every fallback below)
    if (hasChatPermissionGrant(permKey, chatId)) return 'allow';

    // Then check stored permissions
    if (toolPermissions[permKey]) {
        return toolPermissions[permKey];
    }

    // Defaults: read → allow, write → auto
    // (workspace:push → allow, get_cookie → allow)
    // get_cookie is allowed by default and runs without prompting, like
    // workspace:push; GLOBAL_ASK_DEFAULT_KEYS (web_fetch, local_folder:delete,
    // local_folder:write_local) default to 'ask'. Shared helper in core/070.
    return getGlobalDefaultPermission(permKey);
}

// Get effective permission for an instance-scoped tool
function getInstanceToolPermission(permKey, chatId, targetHost) {
    var host = (targetHost === undefined) ? getConnectedInstanceHost() : targetHost;
    var instPerms = host ? getInstancePermissionsForHost(host) : null;
    if (!instPerms) instPerms = { tier: 'manual', tools: {} };
    // Dev tier: EVERY instance-scoped call is 'allow' — no prompt, confirm:true
    // ignored, per-tool settings incl. 'disabled' ignored (like auto). Mirrors
    // worker/025-permissions-helpers.js.
    if (host && instPerms.tier === 'dev') return 'allow';
    // Explicit per-tool 'disabled' on the connected instance (manual tier) is
    // the user's hard stop and wins over any chat grant — mirrors
    // worker/025-permissions-helpers.js. The auto tier ignores per-tool settings.
    if (host && instPerms.tier !== 'auto' && instPerms.tools && instPerms.tools[permKey] === 'disabled') return 'disabled';
    // "Allow for this chat" beats every fallback below (no-instance 'ask',
    // auto tier, per-tool, defaults).
    if (hasChatPermissionGrant(permKey, chatId)) return 'allow';
    if (!host) {
        // No instance connected — read operations allow, write operations ask
        return isReadPermissionKey(permKey) ? 'allow' : 'ask';
    }

    // Auto tier: ignore per-tool settings
    if (instPerms.tier === 'auto') {
        // Read → allow, Write → auto (agent decides via confirm)
        return isReadPermissionKey(permKey) ? 'allow' : 'auto';
    }

    // Manual tier: per-tool, then defaults (chat grant already checked above)
    if (instPerms.tools && instPerms.tools[permKey]) {
        return instPerms.tools[permKey];
    }

    // Manual defaults: read → allow, write → ask
    return isReadPermissionKey(permKey) ? 'allow' : 'ask';
}

// Get the connected instance hostname (e.g. 'dev12345.service-now.com')
function getConnectedInstanceHost() {
    if (typeof Platform !== 'undefined' && Platform.instanceUrl) {
        return Platform.instanceUrl.replace(/^https?:\/\//, '').replace(/\/$/, '');
    }
    return null;
}

function getToolDisplayName(toolName, methodOrAction) {
    // Try specific tool:action first (for individual action names in UI)
    if (methodOrAction) {
        var specificKey = toolName + ':' + methodOrAction;
        if (TOOL_DISPLAY_NAMES[specificKey]) return TOOL_DISPLAY_NAMES[specificKey];
    }
    // Then try permission key (for CRUD display names like sn:read)
    var permKey = resolvePermissionKey(toolName, methodOrAction);
    if (TOOL_DISPLAY_NAMES[permKey]) return TOOL_DISPLAY_NAMES[permKey];
    return TOOL_DISPLAY_NAMES[toolName] || toolName;
}
