// Central permission checking for all tool calls
// Options: { toolCallId, batch, chatId }
// - toolCallId: ID from actual tool call (for agent flow), auto-generated if not provided
// - batch: if true, uses showToolApprovalPromptBatch (caller must render after all prompts added)
// - chatId: target chat for approval prompt
// Returns: { allowed: true, permission, displayName, permissionKey } or { allowed: false, error, permission, displayName, permissionKey }
// S1: a recorded approval row is honoured only for the SAME call — same tool
// (actualToolName, legacy rows: display name), same permission key (method /
// action) and same args. A toolCallId alone is not proof: sandbox-originated
// ids are replayable. Mirror: worker/120-tool-routing.js _swApprovalRowMatchesCall.
function _approvalStableJson(v) {
    if (v === undefined) return 'null';
    if (v === null || typeof v !== 'object') { var s = JSON.stringify(v); return s === undefined ? 'null' : s; }
    if (Array.isArray(v)) return '[' + v.map(_approvalStableJson).join(',') + ']';
    return '{' + Object.keys(v).sort().filter(function(k) { return v[k] !== undefined && typeof v[k] !== 'function'; })
        .map(function(k) { return JSON.stringify(k) + ':' + _approvalStableJson(v[k]); }).join(',') + '}';
}
function _approvalRowMatchesCall(row, toolName, displayName, permissionKey, args) {
    if (!row) return false;
    if (row.actualToolName) { if (row.actualToolName !== toolName) return false; }
    else if (row.toolName !== displayName) return false;
    if (row.permissionKey && permissionKey && row.permissionKey !== permissionKey) return false;
    return _approvalStableJson(row.args || {}) === _approvalStableJson(args || {});
}

// Option D: gate verdict incl. the user's optional note / intent. With no note
// and no intent the result is byte-identical to the historical one. Mirrors
// _swApprovalVerdict (worker/120-tool-routing.js).
function _pageApprovalVerdict(displayName, allowed, userMessage, userIntent) {
    var um = (typeof userMessage === 'string') ? userMessage.trim() : '';
    if (allowed) {
        var ok = { allowed: true };
        if (um) ok.userMessage = um;
        return ok;
    }
    var stop = userIntent === 'stop';
    var base = displayName + ' was denied by the user. Stop this operation — don\'t retry it or work around it. Acknowledge the denial and ask the user how they\'d like to proceed.';
    var err;
    if (!um && !stop) err = base;
    else if (stop) err = base + (um ? ' User\'s reason: "' + um + '"' : '') + ' The user chose to stop the task: end your turn now without further tool calls.';
    else err = displayName + ' was denied by the user for this call. User\'s reason: "' + um + '". Follow the user\'s reason: do not repeat this exact call; you may try another way that respects it, or ask the user if it is unclear.';
    var res = { allowed: false, error: err };
    if (um) res.userMessage = um;
    if (stop) res.userIntent = 'stop';
    return res;
}

function _pageApprovalRowExtra(chatId, toolCallId) {
    var c = chats[chatId];
    if (!c || !Array.isArray(c.messages) || !toolCallId) return {};
    for (var i = c.messages.length - 1; i >= 0; i--) {
        var m = c.messages[i];
        if (m && m.role === 'approval' && m.toolCallId === toolCallId) {
            return { userMessage: m.userMessage, userIntent: m.userIntent };
        }
    }
    return {};
}

async function requestProgrammaticToolApproval(toolName, args, options) {
    options = options || {};
    var methodOrAction = null;
    if (toolName === 'servicenow_api' && args && args.method) {
        methodOrAction = args.method.toUpperCase();
    } else if (toolName === 'manage_skill' && args && args.action) {
        methodOrAction = args.action;
    } else if (toolName === 'iframe_tool' && args && args.action) {
        methodOrAction = args.action;
    } else if (toolName === 'workspace' && args && args.action) {
        methodOrAction = args.action;
    } else if (toolName === 'local_folder' && args && args.action) {
        // write/mkdir on a REAL folder → 'write_local' (core/070 helper)
        methodOrAction = localFolderPermissionAction(args);
    } else if ((toolName === 'document' || toolName === 'widget_eval') && args && args.action) {
        methodOrAction = args.action;
    }

    // Resolve the target chat FIRST: "Allow for this chat" grants are keyed by
    // root chat, so the permission lookup needs the calling chat id.
    // Nested callers (sandbox / widget bridge / internal) never inherit the
    // foreground/streaming chat: its "Allow for this chat" grants must not
    // apply to them and its transcript must not host their prompt. Without a
    // chatId they get global settings only; an 'ask' is refused below.
    var _apNested = !!(options.fromSandbox || options.fromWidget || options.parentToolCallId);
    var targetChatId = options.chatId || (_apNested ? null : (activeStreamingChatId || currentChatId));
    var permissionKey = resolvePermissionKey(toolName, methodOrAction);
    // Instance tier is looked up for the host the call TARGETS (core/070
    // getTargetedToolPermission). Fail safe if core/070 isn't loaded: an
    // explicit args.instance gets null (no-instance defaults), never the
    // active instance's tier.
    var _tp = (typeof getTargetedToolPermission === 'function')
        ? await getTargetedToolPermission(toolName, methodOrAction, targetChatId, args)
        : { permission: getToolPermission(toolName, methodOrAction, targetChatId,
            (args && args.instance != null && args.instance !== '') ? null : undefined), host: undefined };
    var permission = _tp.permission;
    // Concrete host for "Always allow" (undefined → connected at gate time).
    var permissionHost = (_tp.host === undefined && typeof getConnectedInstanceHost === 'function') ? getConnectedInstanceHost() : _tp.host;
    var displayName = getToolDisplayName(toolName, methodOrAction);

    var baseResult = { permission: permission, displayName: displayName, permissionKey: permissionKey };

    if (permission === 'disabled') {
        return Object.assign({ allowed: false, error: displayName + ' is disabled by user settings' }, baseResult);
    }

    // local_folder write/mkdir/delete on a registered READ-ONLY folder: the
    // tool refuses it with READ_ONLY, so skip the prompt. Only a known
    // access:'read' folder qualifies (tools/170 lfIsReadOnlyWriteTarget);
    // readwrite/unknown folders keep their 'ask'.
    if (toolName === 'local_folder' && (permission === 'ask' || permission === 'auto')
        && typeof lfIsReadOnlyWriteTarget === 'function'
        && (await lfIsReadOnlyWriteTarget(args))) {
        // 'allow' (not 'auto'): even confirm:true must not prompt for a refusal.
        permission = 'allow';
        baseResult.permission = 'allow';
    }

    // web_fetch to the CONFIGURED GitHub REST base is agent-governed via the
    // `confirm` param (like servicenow_api): reads run silently, writes prompt
    // only when the agent sets confirm:true. We downgrade the DEFAULT 'ask'
    // only — an explicit user 'disabled'/'allow'/'auto' override is left
    // untouched (none of those equal 'ask'). isConfiguredGitHubApiUrl lives in
    // tools/020-tool-execution.js (same page bundle; hoisted function decl).
    // NOT for tab_id (in-tab) calls: those run as the user inside a page and
    // keep the normal web_fetch approval.
    if (toolName === 'web_fetch' && permission === 'ask' && args && args.url
        && !(args.tab_id != null && args.tab_id !== '')
        && typeof isConfiguredGitHubApiUrl === 'function'
        && (await isConfiguredGitHubApiUrl(args.url))) {
        permission = 'auto';
        baseResult.permission = 'auto';
    }

    // chat_history on the caller's own chat or its continuation lineage runs
    // without a prompt (core/070 isOwnChatHistoryRead). Any 'ask' is downgraded:
    // a user-chosen 'ask' is stored exactly like the default. Mirrored in worker/120.
    if (toolName === 'chat_history' && permission === 'ask'
        && typeof isOwnChatHistoryRead === 'function'
        && isOwnChatHistoryRead(args, targetChatId, options)) {
        permission = 'auto';
        baseResult.permission = 'auto';
    }

    // 'allow' — always execute silently
    if (permission === 'allow') {
        return Object.assign({ allowed: true }, baseResult);
    }

    // 'auto' — agent decides via confirm parameter
    if (permission === 'auto') {
        // If agent set confirm: true, treat as 'ask' (show prompt)
        if (args && args.confirm === true) {
            // Fall through to ask logic below
        } else {
            // Agent didn't request confirmation — auto-approve
            return Object.assign({ allowed: true }, baseResult);
        }
    }

    // permission === 'ask' OR (auto + confirm:true) - check if already approved, else prompt
    if (!targetChatId && _apNested) {
        return Object.assign({ allowed: false, code: 'CHAT_UNRESOLVED', error: displayName + ' needs approval, but the calling chat could not be identified (nested call without chatId); refusing to guess a chat.' }, baseResult);
    }
    var toolCallId = options.toolCallId || ('prog_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9));

    // Check for existing approval for this toolCallId
    var chat = chats[targetChatId];
    if (chat && chat.messages && toolCallId) {
        for (var i = 0; i < chat.messages.length; i++) {
            var msg = chat.messages[i];
            if (msg.role === 'approval' && msg.toolCallId === toolCallId) {
                if (!_approvalRowMatchesCall(msg, toolName, displayName, permissionKey, args)) {
                    // S1: id collision with a DIFFERENT call — never reuse its
                    // verdict; prompt fresh under a new id (a new row, so the
                    // idempotent row seeding can't swallow the prompt).
                    toolCallId = toolCallId + '_r' + Date.now().toString(36) + Math.random().toString(36).substr(2, 5);
                    break;
                }
                if (msg.status === 'allowed' || msg.status === 'session_allowed' || msg.status === 'always_allowed') {
                    return Object.assign(_pageApprovalVerdict(displayName, true, msg.userMessage, msg.userIntent), baseResult);
                } else if (msg.status === 'denied') {
                    return Object.assign(_pageApprovalVerdict(displayName, false, msg.userMessage, msg.userIntent), baseResult);
                }
                // status === 'pending' should not happen here (means approval in progress)
                break;
            }
        }
    }

    // Show approval prompt and wait for user response. If this call is
    // running inside a background handle (options._handleId — legacy
    // plumbing), flip awaitingApproval on the handle
    // entry so a handle snapshot can show that the
    // tool is blocked on user input rather than on slow work. Cleared
    // once the user responds, regardless of approve/deny.
    var promptFn = options.batch ? showToolApprovalPromptBatch : showToolApprovalPrompt;
    if (options._handleId && typeof Handles !== 'undefined' && Handles.markAwaitingApproval) {
        Handles.markAwaitingApproval(options._handleChatId, options._handleId, true);
    }
    var approved;
    try {
        approved = await promptFn(displayName, args, permissionKey, toolCallId, toolName, targetChatId,
            Object.assign({}, options, { permissionHost: permissionHost }));
    } finally {
        if (options._handleId && typeof Handles !== 'undefined' && Handles.markAwaitingApproval) {
            Handles.markAwaitingApproval(options._handleChatId, options._handleId, false);
        }
    }

    var _apx = _pageApprovalRowExtra(targetChatId, toolCallId);
    return Object.assign(_pageApprovalVerdict(displayName, !!approved, _apx.userMessage, _apx.userIntent), baseResult);
}
