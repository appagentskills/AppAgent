async function callLLMStreaming(chatMessages, onThinking, onContent, onToolCall, onDone, onStreamStatus, chatId, metrics) {
    var apiMsgs = buildAPIMessages(chatMessages, chatId);
    // Register an AbortController so a user-typed message can interrupt the in-flight stream.
    var abortController = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    if (chatId && abortController && !metrics?.privateHook) currentStreamAbortControllers[chatId] = abortController;
    try {
        // Thread chatId through so the system prompt builder can append the
        // sub-agent preamble when the chat is a sub-agent (see 100-cached-results.js).
        // Per-run provider resolution (Orchestrator §1): a chat stamped with
        // chat.provider (sub-agents pinned at spawn) uses it; everything else
        // gets the global currentProvider exactly as before.
        return await callOpenRouterStreaming(resolveChatProviderName(chatId), apiMsgs, onThinking, onContent, onToolCall, onDone, onStreamStatus, abortController, chatId, metrics);
    } finally {
        if (chatId && !metrics?.privateHook && currentStreamAbortControllers[chatId] === abortController) {
            delete currentStreamAbortControllers[chatId];
        }
    }
}

// Local OpenAI-compatible servers (LM Studio, llama.cpp, Ollama) on
// localhost / private networks. Only these get stream_options.include_usage
// added below: hosted providers are left byte-identical.
function isLocalLLMEndpoint(url) {
    var host = '';
    try { host = new URL(String(url || '')).hostname.toLowerCase(); } catch (e) { return false; }
    host = host.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || /\.local(host)?$/.test(host)
        || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)
        || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
}

// Usage estimate (~4 chars/token, same ratio as estimateTokens in
// ui/240-layout.js) for providers that return no usage. Text only:
// images/files count a flat 1000 tokens instead of their base64 length.
var USAGE_EST_CHARS_PER_TOKEN = 4;
function _estContentChars(c) {
    if (typeof c === 'string') return c.length;
    if (!Array.isArray(c)) return 0;
    var n = 0;
    for (var i = 0; i < c.length; i++) {
        var p = c[i];
        if (!p) continue;
        if (typeof p.text === 'string') n += p.text.length;
        else if (p.type === 'image_url' || p.type === 'file' || p.type === 'image') n += 1000 * USAGE_EST_CHARS_PER_TOKEN;
    }
    return n;
}
function estimateRequestTokens(body) {
    if (!body) return 0;
    var chars = 0, msgs = body.messages || [];
    for (var i = 0; i < msgs.length; i++) {
        var m = msgs[i];
        if (!m) continue;
        chars += _estContentChars(m.content) + 8; // + role/framing overhead
        if (Array.isArray(m.tool_calls)) {
            for (var j = 0; j < m.tool_calls.length; j++) {
                var fn = m.tool_calls[j] && m.tool_calls[j].function;
                if (fn) chars += String(fn.name || '').length + String(fn.arguments || '').length;
            }
        }
    }
    if (Array.isArray(body.tools) && body.tools.length) {
        try { chars += JSON.stringify(body.tools).length; } catch (e) {}
    }
    return Math.ceil(chars / USAGE_EST_CHARS_PER_TOKEN);
}
function estimateOutputTokens(content, thinking, toolCalls) {
    var chars = String(content || '').length + String(thinking || '').length;
    (toolCalls || []).forEach(function(tc) {
        var fn = tc && tc.function;
        if (fn) chars += String(fn.name || '').length + String(fn.arguments || '').length;
    });
    return Math.ceil(chars / USAGE_EST_CHARS_PER_TOKEN);
}
// Fill est_input_tokens / est_output_tokens ONLY when the provider returned
// no (or zero) usage. Real input_tokens/output_tokens are never touched.
function applyUsageEstimates(reqMetrics, requestBody, content, thinking, toolCalls) {
    if (!reqMetrics) return reqMetrics;
    if (!(reqMetrics.input_tokens > 0)) {
        var ei = estimateRequestTokens(requestBody);
        if (ei > 0) reqMetrics.est_input_tokens = ei;
    }
    if (!(reqMetrics.output_tokens > 0)) {
        var eo = estimateOutputTokens(content, thinking, toolCalls);
        if (eo > 0) reqMetrics.est_output_tokens = eo;
    }
    return reqMetrics;
}

function nativeChatProtocol(provider) {
    if (!provider || provider.isClaudeOAuth || provider.isChatGPTOAuth) return '';
    try {
        var url = new URL(provider.endpoint);
        if (!/^https?:$/.test(url.protocol)) return '';
        if (typeof OPENAI_URL_KEEP_HOSTS !== 'undefined' && OPENAI_URL_KEEP_HOSTS.test(url.hostname)) return '';
        var route = /\/v1\/(messages|responses)\/*$/.exec(url.pathname);
        return route ? route[1] : '';
    } catch (e) { return ''; }
}

// GPT-6.2+ on OpenAI's own Responses API: `instructions` sits outside the cached
// prefix, so the system prompt goes first in `input`. Exact slugs, OpenAI hosts
// only; other servers behind /v1/responses keep the plain shape.
function _usesLeadingDeveloperPrompt(endpoint, model) {
    try {
        return /(^|\.)api\.openai\.com$/i.test(new URL(endpoint).hostname)
            && /^(?:[A-Za-z0-9_.-]+\/)?gpt-6\.(?:2-(?:sol|astra)|3-astra)$/.test(String(model || '').trim());
    } catch (e) { return false; }
}

// Translate a copy at the transport boundary; retain the original for token estimates.
function nativeChatRequest(protocol, body, endpoint) {
    var blocks = protocol === 'messages';
    var out = { model: body.model, stream: true };
    var history = [], system = [];
    out[blocks ? 'messages' : 'input'] = history;
    out[blocks ? 'max_tokens' : 'max_output_tokens'] = body.max_tokens;
    if (body.tools && body.tools.length) out.tools = body.tools.map(function(tool) {
        var fn = tool.function;
        var spec = { name: fn.name, description: fn.description };
        spec[blocks ? 'input_schema' : 'parameters'] = fn.parameters || { type: 'object', properties: {} };
        if (!blocks) { spec.type = 'function'; spec.strict = false; }
        return spec;
    });
    if (!blocks && body.tool_choice && body.tool_choice !== 'auto') {
        out.tool_choice = body.tool_choice === 'required' ? 'required' : {type:'function', name:body.tool_choice.function.name};
    }
    body.messages.forEach(function(m) {
        var parts = Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content || '' }];
        if (m.role === 'system' || m.role === 'developer') {
            parts.forEach(function(p) { system.push(p.text); });
            return;
        }
        var content = parts.map(function(p) {
            if (p.type === 'text') return { type: blocks ? 'text' : m.role === 'assistant' ? 'output_text' : 'input_text', text: p.text };
            var file = p.type === 'file';
            var src = file ? p.file.file_data : p.image_url && p.image_url.url;
            if (!src) throw new Error('Unsupported native content: ' + p.type);
            if (!blocks) return file ? { type: 'input_file', filename: p.file.filename, file_data: src } : { type: 'input_image', image_url: src };
            var match = /^data:([^;]+);base64,(.*)$/.exec(src);
            return { type: file ? 'document' : 'image', source: match ? { type: 'base64', media_type: match[1], data: match[2] } : { type: 'url', url: src } };
        });
        if (m.role === 'tool') {
            if (!blocks) {
                history.push({ type: 'function_call_output', call_id: m.tool_call_id, output: typeof m.content === 'string' ? m.content : content });
                return;
            }
            var last = history[history.length - 1];
            if (!last || last.role !== 'user') history.push(last = { role: 'user', content: [] });
            last.content.push({ type: 'tool_result', tool_use_id: m.tool_call_id, content: content });
            return;
        }
        content = content.filter(function(p) { return p.text !== ''; });
        if (content.length || blocks) history.push({ role: m.role, content: content });
        (m.tool_calls || []).forEach(function(tc) {
            var fn = tc.function, args = fn.arguments || '{}';
            if (blocks) content.push({ type: 'tool_use', id: tc.id, name: fn.name, input: JSON.parse(args) });
            else history.push({ type: 'function_call', call_id: tc.id, name: fn.name, arguments: args });
        });
    });
    if (!blocks && _usesLeadingDeveloperPrompt(endpoint, body.model)) {
        if (system.length) history.unshift({ role: 'developer', content: [{ type: 'input_text', text: system.join('\n\n') }] });
        var effort = body.reasoning && body.reasoning.effort && String(body.reasoning.effort).toLowerCase();
        if (effort) out.reasoning = { effort: /^(none|minimal)$/.test(effort) ? 'low' : effort };
    } else if (system.length) out[blocks ? 'system' : 'instructions'] = system.join('\n\n');
    return out;
}

// Normalize native SSE frames before the shared callbacks, metrics and error handling.
function nativeChatEvent(state, event) {
    if (!event || typeof event.type !== 'string') return { error: event && event.error || 'Invalid native stream event' };
    var type = event.type, response = event.response || event.message || {};
    var messagesProtocol = state.protocol === 'messages';
    if (type !== 'error' && type !== 'ping' && !(messagesProtocol ? /^(message_|content_block_)/ : /^response\./).test(type)) {
        return { error: 'Unexpected stream event for ' + state.protocol + ': ' + type };
    }
    if (event.error || type === 'error' || type === 'response.failed') {
        return { error: event.error || response.error || { message: event.message || 'Stream failed', code: event.code } };
    }
    var d = event.delta || {}, block = event.content_block || event.item || {};
    var delta = {}, choice = { delta: delta }, data = { choices: [choice], model: response.model };
    if (response.usage || event.usage) {
        var u = Object.assign(state.usage, response.usage, event.usage);
        var input = u.input_tokens;
        if (type.indexOf('message_') === 0 && Number.isFinite(input)) input += (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        data.usage = Object.assign({}, u, { prompt_tokens: input, completion_tokens: u.output_tokens,
            total_tokens: u.total_tokens ?? (input + u.output_tokens), prompt_tokens_details: u.input_tokens_details,
            completion_tokens_details: u.output_tokens_details });
    }
    if (messagesProtocol ? type === 'message_stop' : (type === 'response.completed' || type === 'response.incomplete')) state.done = true;
    if (type === 'response.incomplete' || d.stop_reason === 'max_tokens') choice.finish_reason = 'length';
    if (d.stop_reason === 'refusal' || type === 'response.refusal.delta') choice.finish_reason = 'refusal';
    if (type === 'response.output_text.delta' || type === 'response.refusal.delta') delta.content = event.delta;
    if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') delta.reasoning = event.delta;
    if (type === 'content_block_start') { delta.content = block.text; delta.reasoning = block.thinking; }
    if (type === 'content_block_delta') { delta.content = d.text; delta.reasoning = d.thinking; }

    var index = event.output_index ?? event.index;
    var call = state.calls.get(index);
    var start = block.type === 'tool_use' || block.type === 'function_call';
    if (start && !call) {
        call = { args: '', initial: block.arguments || JSON.stringify(block.input || {}) };
        state.calls.set(index, call);
        delta.tool_calls = [{ index: index, id: block.call_id || block.id, function: { name: block.name } }];
    }
    if (call) {
        var fragment = type === 'response.function_call_arguments.delta' ? event.delta : d.partial_json;
        if (!call.args && (type === 'content_block_stop' || type === 'response.function_call_arguments.done' || type === 'response.output_item.done')) {
            fragment = event.arguments || block.arguments || call.initial;
        }
        if (fragment) {
            call.args += fragment;
            if (!delta.tool_calls) delta.tool_calls = [{ index: index, function: {} }];
            delta.tool_calls[0].function.arguments = fragment;
        }
    }
    return data;
}

async function callOpenRouterStreaming(currentProvider, messages, onThinking, onContent, onToolCall, onDone, onStreamStatus, abortController, chatId, metrics) {
    var provider = getProviderById(currentProvider);

    if (!provider) {
        throw new Error('Provider "' + currentProvider + '" not found. Please select a valid model in settings.');
    }

    // Per-call metrics object owned by the calling chat's loop turn. The SW runs
    // multiple chats concurrently — writing usage into the shared
    // `lastRequestMetrics` global let interleaved streams clobber each other
    // (wrong input_tokens/cost on assistant messages, corrupting the sub-agent
    // nudge). All writes below go to this object; the global fallback covers
    // any legacy caller that didn't pass one.
    var reqMetrics = metrics || lastRequestMetrics || (lastRequestMetrics = {});

    // For Anthropic: normalize ALL messages to array format, then add cache_control at branching points
    // Cache points: system prompt + last 2 user messages + last message
    // This allows branching without cache invalidation
    var messagesWithCache = messages.map(function(m) {
        var copy = Object.assign({}, m);
        // block_order is AppAgent-internal replay metadata consumed only by
        // transformMessageToAnthropic (Claude OAuth, background.js). Every other
        // provider gets the raw body (OpenRouter chat-completions passthrough) —
        // never leak unknown message fields there.
        if (!provider.isClaudeOAuth) delete copy.block_order;
        return copy;
    });
    var modelLower = provider.model.toLowerCase();
    var isAnthropic = (modelLower.includes('anthropic') || modelLower.includes('claude'));
    // Pass chatId so sub-agent chats see their per-sub tool_roster
    // (deterministic: parent's full list minus the nested-delegation
    // trio unless allow_nested:true) and parent chats don't see
    // sub-only tools (report_to_parent, sleep_self). Anthropic: exactly one
    // 1h marker on the last tool (non-Anthropic: untouched legacy shape).
    var requestTools = getEnabledTools(chatId);
    if (isAnthropic) requestTools = _withAnthropicToolCacheMarker(requestTools);
    if (isAnthropic && messagesWithCache.length > 0) {
        // Step 1: Normalize ALL messages to array format for consistent structure
        for (var j = 0; j < messagesWithCache.length; j++) {
            var m = messagesWithCache[j];
            if (typeof m.content === 'string' && m.content.length > 0) {
                messagesWithCache[j] = Object.assign({}, m, {
                    content: [{ type: 'text', text: m.content }]
                });
            } else if (Array.isArray(m.content) && m.content.some(function(c) { return c && c.cache_control; })) {
                // Stale markers on stored blocks would bypass the budget below.
                messagesWithCache[j] = Object.assign({}, m, { content: m.content.map(function(c) {
                    if (!c || !c.cache_control) return c;
                    var cc2 = Object.assign({}, c); delete cc2.cache_control; return cc2;
                }) });
            }
        }

        // Step 2: message breakpoints within the HARD 4-marker budget
        // (Anthropic 400s on a 5th). Reserved: system 1 + tools 1 (when
        // tools are present; both applied below). In a tool loop the last
        // message is role:'tool', so the old "last 2 user + last" scheme
        // emitted 5. Now: last message first, then fill the remainder with
        // the most recent user messages.
        var _hasTools = Array.isArray(requestTools) && requestTools.length > 0;
        var msgBudget = _anthropicMaxBreakpoints() - 1 - (_hasTools ? 1 : 0);
        var cacheIndices = _selectAnthropicMessageCacheIndices(messagesWithCache, msgBudget);

        // Apply cache_control to selected indices (5m: after the 1h prefix)
        cacheIndices.forEach(function(idx) {
            var msg = messagesWithCache[idx];
            if (Array.isArray(msg.content) && msg.content.length > 0) {
                var contentCopy = msg.content.map(function(c) { return Object.assign({}, c); });
                contentCopy[contentCopy.length - 1].cache_control = _anthropicCacheControl('message');
                messagesWithCache[idx] = Object.assign({}, msg, { content: contentCopy });
            }
        });
    }

    // Build system message fresh each time (not stored in chat.messages)
    // This ensures branched chats work even after browser reload when cache expires.
    // Pass chatId so sub-agent chats get the sub-agent preamble appended.
    var systemPromptText = getSystemPromptWithContext(chatId);
    var systemMessage;
    if (isAnthropic) {
        // For Anthropic: use array format with cache_control on the system prompt
        systemMessage = {
            role: 'system',
            content: [{ type: 'text', text: systemPromptText, cache_control: _anthropicCacheControl('stable') }]
        };
    } else {
        systemMessage = { role: 'system', content: systemPromptText };
    }
    
    var requestBody = {
        model: provider.model,
        messages: [systemMessage].concat(messagesWithCache),
        tools: requestTools,
        tool_choice: 'auto',
        parallel_tool_calls: true,
        stream: true,
        //top_p: 0.95,
        //top_k: 40,
        // GLOBAL user setting (Settings → Context Window & Token Budgets),
        // falling back to DEFAULT_MAX_TOKENS (core/030-config.js). Legacy
        // per-provider maxTokens still stored on old providers in IndexedDB
        // is deliberately IGNORED — pure-global design, global wins.
        // Passing the model lets an UNSET setting resolve to the model-aware
        // default (Opus 5.5+ → 128000); an explicit user value is verbatim.
        max_tokens: getGlobalMaxTokens(provider.model),
        usage: { include: true }  // Required to get cache info in response
    };
    // Claude 4.7+ returns 400 on any non-default sampling param (temperature/
    // top_p/top_k), so omit temperature entirely for Anthropic models — the
    // default is 1 anyway. Keep the explicit default for other providers.
    if (!isAnthropic) {
        requestBody.temperature = 1;
    }
    // For Anthropic models, disable transforms to pass through cache_control
    if (isAnthropic) {
        requestBody.transforms = [];
    }
    // Adaptive-only Claude models (Opus 4.7+, Fable 5, Mythos 5) reject
    // budget-style thinking (`budget_tokens` → 400 error); the effort parameter
    // is the only thinking-depth control. Ignore any legacy thinkingBudget on
    // the provider for those models so a provider created from the generic
    // template doesn't 400. Detection lives in core/030-config.js
    // (isAdaptiveOnlyClaude) so the page and SW bundles share one pattern.
    var isAdaptiveOnly = isAdaptiveOnlyClaude(modelLower);
    // Enable reasoning - OpenRouter handles the format normalization.
    // GLOBAL user setting (Settings → Context Window & Token Budgets),
    // falling back to DEFAULT_THINKING_BUDGET (core/030-config.js) — but do
    // NOT inject the budget onto effort-style providers: OpenRouter treats
    // reasoning.effort and reasoning.max_tokens as alternative controls,
    // and stacking an uninvited budget onto e.g. gpt-5.5 (effort-only) is
    // an untested shape that may 400 on some routes. Legacy per-provider
    // thinkingBudget still stored on old providers is IGNORED here (global
    // wins) — only the adaptive-only legacy branch below reads the raw
    // stored value.
    //
    // A global budget of exactly 0 is the user's "thinking OFF" switch
    // (Settings → Thinking Budget; getGlobalThinkingBudget returns 0 only for
    // an explicit 0). It is a separate flag from the `thinkingBudget = 0`
    // below, which merely means "effort-style provider, don't inject a
    // budget" — an effort set on the provider is a thinking request and wins
    // over the off switch.
    var globalBudget = getGlobalThinkingBudget();
    var thinkingOff = globalBudget === 0 && !provider.effort;
    var thinkingBudget = provider.effort ? 0 : globalBudget;
    if (thinkingBudget && !isAdaptiveOnly) {
        requestBody.reasoning = { max_tokens: thinkingBudget };
    }
    // GPT-6 Astra / GPT-6.1 Sol reject 'none' and 'minimal' (OpenAI docs:
    // use 'low'), and have no off switch (isGpt6ReasoningRequiredModel,
    // core/030-config.js).
    var reasoningRequired = typeof isGpt6ReasoningRequiredModel === 'function' && isGpt6ReasoningRequiredModel(modelLower);
    if (provider.effort) {
        if (!requestBody.reasoning) requestBody.reasoning = {};
        requestBody.reasoning.effort = (reasoningRequired && /^(none|minimal)$/i.test(provider.effort)) ? 'low' : provider.effort;
    }
    // ONE predicate for "this request goes to the SW Claude OAuth proxy
    // (transformToAnthropic)": used both for the off-signal gate below and
    // for the routing branch further down, so the two can never drift. Only
    // the explicit isClaudeOAuth flag routes there (Settings sets it); an
    // apiKey of 'oauth' alone does not.
    var routesToClaudeOAuth = !!provider.isClaudeOAuth;
    // Sonnet 5.5+ (isSonnet55Plus, core/030-config.js) is thinking-bound but
    // HAS an off-ish mode: on the Claude OAuth path the flag is kept so
    // transformToAnthropic (background.js) can send {type:'between_tools'}.
    // On OpenRouter it is NOT sent ('disabled' is a 400 on Sonnet 5.5), so
    // reasoning stays absent (model default adaptive).
    // Haiku 5.5+ (isHaiku55Plus) accepts thinking:{type:'disabled'} at effort
    // ≤ high, and thinkingOff implies no provider effort (model default
    // medium), so the off flag is kept on BOTH paths (OpenRouter maps
    // enabled:false to 'disabled'; transformToAnthropic via thinkingOffShapeFor).
    var offSignalOk = !isThinkingBindingModel(modelLower)
        || (typeof isHaiku55Plus === 'function' && isHaiku55Plus(modelLower))
        || (routesToClaudeOAuth && typeof isSonnet55Plus === 'function' && isSonnet55Plus(modelLower));
    // Opus/Sonnet 5.6+ reject 'disabled' and 'between_tools' (core/030-config.js).
    var alwaysThinks56 = typeof isClaude56Plus === 'function' && isClaude56Plus(modelLower);
    if (thinkingOff && (reasoningRequired || alwaysThinks56)) {
        // No off switch on these models: send the lowest supported effort.
        requestBody.reasoning = { effort: 'low' };
    } else if (thinkingOff && offSignalOk) {
        // OpenRouter's documented off switch (reasoning.enabled:false). The
        // OAuth transforms in background.js read the same flag:
        // transformToAnthropic sends no `thinking` object and
        // transformToResponses drops `reasoning` entirely.
        // Skipped (offSignalOk false) for thinking-bound models
        // (Fable/Mythos 5.1+, Opus 5.5+, and Sonnet 5.5+ off the OAuth path —
        // isThinkingBindingModel, core/030-config.js): 'disabled' is a 400
        // there, so reasoning stays absent (model default adaptive). The one
        // exception is Sonnet 5.5+ via Claude OAuth, where the flag is kept
        // and transformToAnthropic maps it to thinking:{type:'between_tools'}.
        requestBody.reasoning = { enabled: false };
    }
    if (isAdaptiveOnly && provider.thinkingBudget && !requestBody.reasoning && !thinkingOff) {
        // A legacy thinkingBudget was suppressed above and no effort is
        // configured: send the documented default effort explicitly so
        // OpenRouter doesn't fall back to budget-style thinking. When the
        // provider has NEITHER thinkingBudget nor effort, leave reasoning
        // absent — "(default)" effort must keep meaning the model default.
        // Skipped when thinking is OFF: a thinking-bound model then sends no
        // `reasoning` at all (model default), not an injected effort:'high'.
        requestBody.reasoning = { effort: 'high' };
    }
	if (provider.provider) {
		requestBody.provider = {
			only: [provider.provider],
			//allow_fallbacks: false
		};
	}

    // If messages contain PDF files, tell OpenRouter to use native file handling
    // (avoids format conversion conflicts between type:'file' and tool_result blocks)
    var hasPdfContent = messagesWithCache.some(function(m) {
        return Array.isArray(m.content) && m.content.some(function(c) { return c.type === 'file'; });
    });
    if (hasPdfContent) {
        requestBody.plugins = [{ id: 'file-parser', pdf: { engine: 'native' } }];
    }

    // Hugging Face Inference Providers (router.huggingface.co): plain OpenAI
    // chat-completions — strip OpenRouter-only fields, route via the model
    // suffix (provider.provider → model:provider; tool-capable provider when
    // tools are sent under 'fastest'/none), and refresh the /v1/models catalog
    // in the background so cost can be computed from live provider pricing
    // (the router reports no usage.cost). The request path never awaits the
    // catalog: it uses the cached copy or skips. core/030-config.js.
    var isHuggingFace = !provider.isClaudeOAuth && !provider.isChatGPTOAuth
        && typeof isHuggingFaceEndpoint === 'function' && isHuggingFaceEndpoint(provider.endpoint);
    if (isHuggingFace) {
        try { fetchHuggingFaceModelCatalog(); } catch (eCat) { /* background refresh only */ }
        requestBody = adaptRequestBodyForHuggingFace(requestBody, provider, getCachedHuggingFaceModelCatalog());
    }
    var hfRoutedProvider = '';
    // Local OpenAI-compatible servers only stream a usage chunk when asked
    // (LM Studio otherwise reports nothing). Hosted providers: unchanged.
    if (!isHuggingFace && !provider.isClaudeOAuth && !provider.isChatGPTOAuth && isLocalLLMEndpoint(provider.endpoint)) {
        requestBody.stream_options = { include_usage: true };
    }

    // Store request body in metrics for debugging
    var nativeProtocol = isHuggingFace ? '' : nativeChatProtocol(provider);
    if (metrics?.privateHook && metrics.retryNames?.length === 1 && !isAnthropic && !provider.isClaudeOAuth && !isHuggingFace &&
        (provider.isChatGPTOAuth || nativeProtocol === 'responses' ||
         (/^https:\/\/(api\.openai\.com\/v1|openrouter\.ai\/api\/v1)\/chat\/completions\/?$/i.test(provider.endpoint) && /^(openai\/)?(gpt-[45]|o[34])/.test(modelLower)))) {
        // Keep the entire schema prefix for every singleton retry.
        var retryName = metrics.retryNames[0];
        if (requestTools.some(function(t) { return t.function.name === retryName; })) {
            requestBody.tool_choice = {type:'function', function:{name:retryName}};
        }
    }
    var nativeState = nativeProtocol ? { protocol: nativeProtocol, lines: [], calls: new Map(), usage: {} } : null;
    var wireBody = nativeProtocol ? nativeChatRequest(nativeProtocol, requestBody, provider.endpoint) : requestBody;
    reqMetrics.requestBody = wireBody;
    // PREFIX-STABILITY diagnostics: cheap per-part fingerprint (pre
    // cache_control messages, so moving cache breakpoints are not a diff).
    // Anthropic-format requests only (Claude via OpenRouter or Claude OAuth):
    // that is where a drifted prefix drops thinking signatures; skip the
    // per-message hashing cost for every other provider.
    if (isAnthropic || provider.isClaudeOAuth) {
        try { reqMetrics.prefixFingerprint = _computePrefixFingerprint(chatId, systemPromptText, requestBody.tools, messages); } catch (eFp) {}
    }

    // Stable per-chat Codex session identity: the chatgpt.com/backend-api/codex
    // Responses endpoint keys its prompt cache off the session/thread headers
    // and prompt_cache_key (openai/codex#5556) — a fresh UUID per request
    // re-keys the cache every turn and guarantees a 0% hit rate. Stamp a
    // deterministic per-chat key on the body; it survives the port JSON
    // round-trip to runChatGPTOAuthStream (background.js), which uses it for
    // the session-id/thread-id/x-client-request-id headers, and
    // transformToResponses maps it to `prompt_cache_key`. Never sent raw:
    // transformToResponses builds the upstream body fresh, and this branch is
    // unreachable for the plain-fetch (OpenRouter/OpenAI-key) and Claude OAuth
    // paths, so no other provider ever sees the field.
    if (provider.isChatGPTOAuth) {
        requestBody._codexSessionKey = getCodexSessionKey(chatId);
    }

    // Prompt-cache heartbeat: stamp the finalized request body per chat so the
    // SW alarm (background.js) can re-send an identical-prefix 1-token request
    // when the chat sits waiting on sub-agents past the cache-TTL window.
    // Skipped for Hugging Face: no prompt cache to keep warm there, so a
    // heartbeat would just re-bill the full prompt every 4 minutes.
    if (!reqMetrics.privateHook && !nativeProtocol && !isHuggingFace) _stampCacheHeartbeat(chatId, requestBody, currentProvider);

    var reader;
    // Adaptive pool: set when this call already reported a non-ok outcome.
    var _poolReported = false;

    // Claude OAuth: route through the SW's runClaudeOAuthStream proxy.
    // Two code paths:
    //   • SW context (Platform.isWorker): we're already in the SW —
    //     call runClaudeOAuthStream directly. Connecting to a port
    //     named 'claude-oauth-stream' from inside the SW would fire
    //     onConnect in every OTHER extension context, never our own.
    //   • Page context: connect to the SW port (legacy path).
    if ((routesToClaudeOAuth || provider.isChatGPTOAuth) && typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.connect) {
        reader = await (function() {
            return new Promise(function(resolve) {
                var chunks = [];
                var resolveRead = null;
                var streamDone = false;
                function onEnvelope(env) {
                    if (env && (env.type === 'error' || env.type === 'status')) {
                        var _po = _poolClassifyEnvelope(env);
                        if (_po) {
                            if (env.type === 'error') _poolReported = true;
                            var _pr = _poolReport(chatId, _po);
                            if (env.type === 'error' && _po.kind === 'quota_exhausted' && _pr) env.error = String(env.error || '') + _poolPauseSuffix(_pr);
                        }
                    }
                    if (env.type === 'error') {
                        // Preserve transport classification through the synthetic SSE
                        // bridge. The parser below rehydrates these fields onto Error,
                        // allowing the outer loop to honor retryable:false.
                        var encoded = new TextEncoder().encode('data: ' + JSON.stringify({ error: { message: env.error, type: 'api_error', code: env.code, retryable: env.retryable } }) + '\n\n');
                        if (resolveRead) {
                            var r = resolveRead; resolveRead = null;
                            r({ value: encoded, done: false });
                        } else {
                            chunks.push(encoded);
                        }
                    } else if (env.type === 'sse') {
                        var encoded = new TextEncoder().encode(env.data);
                        if (resolveRead) {
                            var r = resolveRead; resolveRead = null;
                            r({ value: encoded, done: false });
                        } else {
                            chunks.push(encoded);
                        }
                    } else if (env.type === 'thinkingProgress') {
                        if (routesToClaudeOAuth && chatId && !reqMetrics.privateHook && typeof AgentEvents !== 'undefined') {
                            AgentEvents.emit('thinkingProgress', { chatId: chatId, total: env.total });
                        }
                    } else if (env.type === 'status') {
                        // Transport-level progress (429/529 backoff, concurrents
                        // slot park) from the SW streamer — NOT part of the SSE
                        // stream, so never queued into chunks. Relay via the agent
                        // event bus: in the SW the broadcast bridge (worker/100)
                        // forwards every emit to all connected panels; in page
                        // context the local 036 handler fires directly.
                        try {
                            if (typeof AgentEvents !== 'undefined' && AgentEvents.emit) {
                                // chatId lets the page-side handler mirror the
                                // status INLINE into the owning chat's status row
                                // (compact "Thinking…" bar / spinner text) instead
                                // of only the transient snackbar.
                                AgentEvents.emit('llmTransportStatus', { message: env.message, status: env.status, reason: env.reason, waitMs: env.waitMs, chatId: chatId });
                            }
                        } catch (e) {}
                    } else if (env.type === 'done') {
                        streamDone = true;
                        if (resolveRead) {
                            var r = resolveRead; resolveRead = null;
                            r({ value: undefined, done: true });
                        }
                    }
                }
                var fakeReader = {
                    read: function() {
                        if (chunks.length > 0) return Promise.resolve({ value: chunks.shift(), done: false });
                        if (streamDone) return Promise.resolve({ value: undefined, done: true });
                        return new Promise(function(res) { resolveRead = res; });
                    }
                };

                // Both OAuth providers speak the SAME envelope contract; only the
                // SW entry point and the port name differ.
                var _oauthStreamFn = provider.isChatGPTOAuth ? 'runChatGPTOAuthStream' : 'runClaudeOAuthStream';
                var _oauthPortName = provider.isChatGPTOAuth ? 'chatgpt-oauth-stream' : 'claude-oauth-stream';
                if (typeof Platform !== 'undefined' && Platform.isWorker && typeof self[_oauthStreamFn] === 'function') {
                    // SW-internal: call the streamer directly.
                    var signal = (abortController && abortController.signal) || null;
                    // PR-PAUSE (R2): mirror the page-port abort listener below.
                    // Without it the fakeReader keeps awaiting the next envelope
                    // after Pause aborts, so the loop only stands down when the
                    // provider happens to send another chunk (or never).
                    if (signal) {
                        signal.addEventListener('abort', function() {
                            streamDone = true;
                            if (resolveRead) {
                                var r = resolveRead; resolveRead = null;
                                var err = new Error('User aborted stream');
                                err.name = 'AbortError';
                                r({ value: undefined, done: true, _abortErr: err });
                            }
                        }, { once: true });
                    }
                    self[_oauthStreamFn](requestBody, onEnvelope, signal);
                    resolve(fakeReader);
                    return;
                }

                // Page-side fallback path: port-based.
                var port = chrome.runtime.connect({ name: _oauthPortName });
                if (abortController && abortController.signal) {
                    abortController.signal.addEventListener('abort', function() {
                        try { port.disconnect(); } catch (e) {}
                        streamDone = true;
                        if (resolveRead) {
                            var r = resolveRead; resolveRead = null;
                            var err = new Error('User aborted stream');
                            err.name = 'AbortError';
                            r({ value: undefined, done: true, _abortErr: err });
                        }
                    });
                }
                port.onMessage.addListener(onEnvelope);
                port.onDisconnect.addListener(function() {
                    streamDone = true;
                    if (resolveRead) {
                        var r = resolveRead; resolveRead = null;
                        r({ value: undefined, done: true });
                    }
                });
                port.postMessage({ type: 'start-stream', body: JSON.stringify(requestBody) });
                resolve(fakeReader);
            });
        })();
    } else {
        // Standard fetch path uses the provider's inline endpoint and API key.
        var fetchOpts = {
            method: 'POST',
            headers: {
                'Authorization': 'Bearer ' + provider.apiKey,
                'Content-Type': 'application/json',
                // Worker-safe: getReferer() returns a stable string in offscreen
                // (window.location.href there is offscreen.html, not useful).
                'HTTP-Referer': (typeof Platform !== 'undefined' && Platform.getReferer)
                    ? Platform.getReferer()
                    : (Platform.instanceUrl || (typeof window !== 'undefined' ? window.location.href : ''))
            },
            body: JSON.stringify(wireBody)
        };
        if (abortController && abortController.signal) fetchOpts.signal = abortController.signal;
        if (isHuggingFace) delete fetchOpts.headers['HTTP-Referer'];
        var res = await fetch(_llmRequestUrl(provider), fetchOpts);
        if (isHuggingFace) {
            try { hfRoutedProvider = (res.headers && res.headers.get && res.headers.get('x-inference-provider')) || ''; } catch (eH) {}
            if (hfRoutedProvider) reqMetrics.routedProvider = hfRoutedProvider;
        }

        var _poolHttp = null;
        if (!res.ok) {
            setLLMConnectionStatus('disconnected');
            var errorText = await res.text();
            var _prefixMismatch = isAnthropic && typeof isThinkingPrefixMismatch === 'function' && isThinkingPrefixMismatch(res.status, errorText);
            _poolHttp = _poolClassifyHttpOutcome(res.status, res.headers, errorText);
            var _poolPr = _poolHttp ? _poolReport(chatId, _poolHttp) : null;
            _poolReported = true;
            var _poolSuffix = (_poolHttp && _poolHttp.kind === 'quota_exhausted' && _poolPr) ? _poolPauseSuffix(_poolPr) : '';
            var requestBodyStr = JSON.stringify(requestBody);
            console.error('API Error Response:', errorText);
            console.error('Request size:', Math.round(requestBodyStr.length / 1024) + 'KB, messages:', requestBody.messages.length);
            console.error('Provider config:', JSON.stringify({ model: provider.model, provider: provider.provider, endpoint: provider.endpoint }));
            console.error('Request provider setting:', JSON.stringify(requestBody.provider));
            var lastMsgs = requestBody.messages.slice(-5).map(function(m) {
                return { role: m.role, hasToolCalls: !!m.tool_calls, hasContent: !!(m.content && (typeof m.content === 'string' ? m.content.length : m.content.length) > 0), hasReasoning: !!m.reasoning_details };
            });
            console.error('Last 5 messages:', JSON.stringify(lastMsgs));
            try {
                var errorData = JSON.parse(errorText);
                var rawError = errorData.error?.metadata?.raw;
                if (rawError) {
                    try {
                        var rawParsed = JSON.parse(rawError);
                        throw new Error(rawParsed.message || rawError);
                    } catch (parseErr) {
                        throw new Error(rawError);
                    }
                }
                // HF router / OpenAI-compatible providers may send {error:"text"}.
                if (typeof errorData.error === 'string' && errorData.error) throw new Error(errorData.error);
                if (typeof errorData.message === 'string' && errorData.message && !errorData.error) throw new Error(errorData.message);
                throw new Error(errorData.error?.message || 'API request failed');
            } catch (e) {
                if (_poolSuffix && e && e.message && !e.message.includes('JSON')) e.message += _poolSuffix;
                // F5-1: attach the HTTP status to whatever error propagates so
                // the agent-loop throttle classifier can detect a 429/502/503/529
                // even when the proxy body is an HTML page whose markup the
                // message-regex can't match (see app/030-agent-loop.js).
                if (e.message && !e.message.includes('JSON')) { e._httpStatus = res.status; if (_prefixMismatch) e.thinkingPrefixMismatch = true; throw e; }
                // Cap the raw body — full text is already console.error'd above;
                // a multi-KB provider payload must not flood downstream UIs.
                var _apiErr = new Error('API request failed: ' + String(errorText).slice(0, 300) + _poolSuffix);
                _apiErr._httpStatus = res.status;
                if (_prefixMismatch) _apiErr.thinkingPrefixMismatch = true;
                throw _apiErr;
            }
        }

        // 2xx: remaining-quota headers may already signal a rate limit.
        _poolHttp = _poolClassifyHttpOutcome(res.status, res.headers, '');
        if (_poolHttp && _poolHttp.kind !== 'ok') { _poolReport(chatId, _poolHttp); _poolReported = true; }
        reader = res.body.getReader();
    }
    // Badge fix: a 200 response is NOT proof the OAuth session is valid for the
    // header pill (the SW may hold a token; this may be a non-OAuth provider).
    // For OAuth providers re-verify real login/expiry instead of blindly going
    // green, otherwise the chat page shows 'connected' even when logged out.
    if (provider && provider.isChatGPTOAuth && typeof updateChatGPTOAuthStatus === 'function') {
        updateChatGPTOAuthStatus();
    } else if (provider && provider.isClaudeOAuth && typeof updateClaudeOAuthStatus === 'function') {
        updateClaudeOAuthStatus();
    } else {
        setLLMConnectionStatus('connected');
    }
    var decoder = new TextDecoder();
    var buffer = '';
    var thinking = '';
    var content = '';
    var toolCalls = [];
    var refusalFinish = null; // finish_reason 'refusal'/'content_filter' seen in stream
    var toolCallBuffers = {};
    var malformedToolCalls = false;
    var hookMessages = reqMetrics.privateHook ? new Map() : null;
    var anonymousHookId = 0;
    function completeHookCall(tc) {
        if (!tc.function.name.trim()) return false;
        var args = tc.function.arguments;
        if (typeof args === 'string') {
            try { args = JSON.parse(args); } catch (_) { return false; }
        }
        return !!args && typeof args === 'object' && !Array.isArray(args);
    }
    function hookCallEntries(raw, streaming) {
        if (!reqMetrics.privateHook || raw == null) return raw;
        if (!Array.isArray(raw)) { malformedToolCalls = true; return null; }
        var entries = raw.filter(function(tc) {
            var fn = tc?.function;
            // Delta fragments can carry only an id or partial arguments.
            return tc && typeof tc === 'object' && !Array.isArray(tc) &&
                (tc.index == null || (Number.isSafeInteger(tc.index) && tc.index >= 0)) &&
                (fn == null ? streaming && !!tc.id : typeof fn === 'object' && !Array.isArray(fn) &&
                    (fn.name == null || typeof fn.name === 'string') &&
                    (!streaming || fn.arguments == null || typeof fn.arguments === 'string') &&
                    (streaming ? fn.name != null || fn.arguments != null : !!fn.name));
        });
        if (entries.length !== raw.length) malformedToolCalls = true;
        return entries.length ? entries : null;
    }
    var reasoningDetails = []; // Preserve for API continuity
    var reasoningDetailsMap = {}; // Merge streaming fragments by index
    // Anthropic content-block order (Claude OAuth SSE only — background.js emits
    // delta.anthropic_block on every content_block_start). Entries:
    //   {t:'r', i:<reasoning_details index>}  thinking / redacted_thinking
    //   {t:'x', s:<start>, e:<end>}            text, offsets into `content`
    //   {t:'u', id:<tool_use id>}              tool_use
    // Stays null for every other provider (no markers) → legacy replay.
    var blockOrder = null;
    var openTextEntry = null;
    function closeOpenTextEntry() {
        if (openTextEntry) { openTextEntry.e = content.length; openTextEntry = null; }
    }
    var isAnthropicModel = modelLower.includes('anthropic') || modelLower.includes('claude');

    var chunkCount = 0;
    var lastUpdateTime = Date.now();

    var streamDone = false;
    while (!streamDone) {
        var result = await reader.read();
        streamDone = result.done;

        // User-requested abort — throw so the agent loop can handle it as an interrupt.
        if (abortController && abortController.signal && abortController.signal.aborted) {
            var abortErr = new Error('Stream aborted by user');
            abortErr.name = 'AbortError';
            abortErr.isUserAbort = true;
            throw abortErr;
        }

        // Decode chunk
        var chunk = decoder.decode(result.value, { stream: !streamDone });
        if (nativeState && chunk) {
            // CR already ended a line; consume its optional LF across reads.
            if (nativeState.afterCR && chunk[0] === '\n') chunk = chunk.slice(1);
            nativeState.afterCR = chunk.endsWith('\r');
            chunk = chunk.replace(/\r\n?/g, '\n');
        }
        buffer += chunk;

        var lines = buffer.split('\n');
        buffer = streamDone ? '' : (lines.pop() || '');
        if (nativeState && streamDone) lines.push(''); // Flush even without a final blank line.

        for (var i = 0; i < lines.length; i++) {
            var line = lines[i].trim();
            if (nativeState) {
                var rawLine = lines[i].replace(/\r$/, '');
                if (rawLine === 'data' || rawLine.startsWith('data:')) nativeState.lines.push(rawLine.slice(5).replace(/^ /, ''));
                if (rawLine !== '' || !nativeState.lines.length) continue;
                line = 'data: ' + nativeState.lines.join('\n');
                nativeState.lines.length = 0;
            }
            if (!line || line === 'data: [DONE]') continue;
            if (!line.startsWith('data: ')) continue;

            // Skip OpenRouter processing placeholder messages
            if (line.includes('OPENROUTER PROCESSING') || line.includes(': OPENROUTER')) {
                chunkCount++;
                // Notify about stream activity even during processing
                if (onStreamStatus && Date.now() - lastUpdateTime > 500) {
                    onStreamStatus('processing', chunkCount);
                    lastUpdateTime = Date.now();
                }
                continue;
            }

            var jsonStr = line.substring(6);

            // Only malformed wire JSON is skippable. Errors thrown while
            // PROCESSING a parsed event (callbacks, API errors) must propagate —
            // the old whole-block catch swallowed any error whose message
            // contained 'JSON'/'Unexpected token' or had no message at all.
            var data;
            try { data = JSON.parse(jsonStr); }
            catch (parseError) {
                if (!nativeState) continue;
                data = { error: 'Invalid native stream data' };
            }
            if (nativeState) data = nativeChatEvent(nativeState, data);
            // Event-processing block (kept as a scope block after the try was
            // narrowed to JSON.parse, so the indentation below is unchanged).
            {

                // Detect error responses in stream (backend errors sent mid-stream)
                if (data.error) {
                    var errMsg = data.error.message || (typeof data.error === 'string' ? data.error : JSON.stringify(data.error));
                    var apiErr = new Error(errMsg);
                    // Structured transport classification must survive envelope →
                    // synthetic SSE → Error. Assign by presence so false is retained.
                    if (data.error && typeof data.error === 'object') {
                        if (data.error.code !== undefined) apiErr.code = data.error.code;
                        if (data.error.retryable !== undefined) apiErr.retryable = data.error.retryable;
                    }
                    // OpenRouter reports pre-token provider errors on an HTTP 200
                    // too. Claude sign-in sends drop_block, so it is excluded.
                    if (isAnthropic && !provider.isClaudeOAuth && typeof isThinkingPrefixMismatch === 'function'
                        && isThinkingPrefixMismatch(data.error.code, JSON.stringify(data.error))) {
                        apiErr.thinkingPrefixMismatch = true;
                        // "Provider returned error" hides the cause in metadata.raw.
                        var _rawErr = data.error.metadata && data.error.metadata.raw;
                        if (_rawErr && !isThinkingPrefixMismatch(null, errMsg)) apiErr.message = typeof _rawErr === 'string' ? _rawErr : JSON.stringify(_rawErr);
                    }
                    // Marks a genuine in-stream API error (vs. a malformed-wire
                    // parse error) so callers/tests can tell them apart.
                    apiErr.isApiError = true;
                    // Diagnostics: keep what streamed before the API error so
                    // the caller can surface/inspect it instead of losing it.
                    apiErr.partialContent = content;
                    apiErr.partialThinking = thinking;
                    throw apiErr;
                }

                // Capture usage data from OpenRouter
                if (data.usage) {
                    // Terminal usage is authoritative, including legitimate zeroes.
                    // Assignment-by-presence prevents stale values surviving when a
                    // provider reports 0 for a detail on the latest assistant turn.
                    if (Number.isFinite(data.usage.prompt_tokens)) reqMetrics.input_tokens = data.usage.prompt_tokens;
                    if (Number.isFinite(data.usage.completion_tokens)) reqMetrics.output_tokens = data.usage.completion_tokens;
                    if (Number.isFinite(data.usage.total_tokens)) reqMetrics.total_tokens = data.usage.total_tokens;
                    // Capture cache info from OpenRouter (Anthropic models via OpenRouter)
                    if (data.usage.cache_creation_input_tokens) reqMetrics.cache_creation_tokens = data.usage.cache_creation_input_tokens;
                    if (data.usage.cache_read_input_tokens) reqMetrics.cache_read_tokens = data.usage.cache_read_input_tokens;
                    if (Array.isArray(data.usage.input_transformations) && data.usage.input_transformations.length) {
                        reqMetrics.inputTransformations = data.usage.input_transformations.slice(0, 30);
                        _logPrefixDiffOnDrop(chatId, reqMetrics);
                    }
                    // Also check prompt_tokens_details for cache info
                    if (data.usage.prompt_tokens_details) {
                        if (Number.isFinite(data.usage.prompt_tokens_details.cached_tokens)) reqMetrics.cache_read_tokens = data.usage.prompt_tokens_details.cached_tokens;
                        if (Number.isFinite(data.usage.prompt_tokens_details.cache_write_tokens)) reqMetrics.cache_write_tokens = data.usage.prompt_tokens_details.cache_write_tokens;
                    }
                    // Capture cost
                    if (data.usage.cost !== undefined) reqMetrics.cost = data.usage.cost;
                    // Capture reasoning tokens from completion_tokens_details
                    if (data.usage.completion_tokens_details) {
                        if (Number.isFinite(data.usage.completion_tokens_details.reasoning_tokens)) reqMetrics.reasoning_tokens = data.usage.completion_tokens_details.reasoning_tokens;
                    }
                }
                // Check for cache_discount at top level of response (OpenRouter cache savings)
                if (data.cache_discount !== undefined) {
                    reqMetrics.cache_discount = data.cache_discount;
                }
                // Capture the actual model/provider used (OpenRouter returns the routed model)
                if (data.model) {
                    reqMetrics.actualModel = data.model;
                    // Update header display with full model name
                    updateModelDisplayWithProvider(data.model);
                }
                // Capture the actual provider from the response (e.g., "Parasail")
                if (data.provider) {
                    reqMetrics.providerName = data.provider;
                }

                chunkCount++;

                var choice = data.choices && data.choices[0];
                if (!choice) continue;

                // Fable 5 / Opus 4.7+ refusals arrive as a SUCCESSFUL stream with
                // finish_reason 'refusal' (OpenRouter passes Anthropic's stop_reason
                // through; some routes normalize it to 'content_filter'). Track it so
                // the turn doesn't end as a silent empty message — mirrors the
                // OAuth-path handling in src/platform/extension/background.js.
                if (choice.finish_reason === 'refusal' || choice.finish_reason === 'content_filter') {
                    refusalFinish = choice.finish_reason;
                }
                // G-3: max_output_tokens truncation (OpenRouter 'length'; the
                // ChatGPT-OAuth relay in background.js maps response.incomplete
                // /max_output_tokens to the same finish_reason) is NOT an error —
                // the partial content is kept and the stream ends normally. The
                // flag rides the request metrics so callers/logs can tell a
                // truncated turn from a complete one.
                if (choice.finish_reason === 'length') {
                    reqMetrics.truncated = true;
                }

                var delta = choice.delta;
                var thinkingChunk = null;
                // First generated token (tok/s is measured from here).
                if (delta && !reqMetrics.firstTokenTime && (delta.content || delta.reasoning || delta.reasoning_content || delta.reasoning_details || delta.tool_calls)) {
                    reqMetrics.firstTokenTime = Date.now();
                }

                // Check for thinking/reasoning in delta
                if (delta) {
                    if (delta.anthropic_block && typeof delta.anthropic_block === 'object') {
                        var ab = delta.anthropic_block;
                        closeOpenTextEntry();
                        if (!blockOrder) blockOrder = [];
                        if (ab.type === 'text') {
                            openTextEntry = { t: 'x', s: content.length, e: content.length };
                            blockOrder.push(openTextEntry);
                        } else if (ab.type === 'thinking' || ab.type === 'redacted_thinking') {
                            // Same index fallback as the SSE handler's rd index.
                            blockOrder.push({ t: 'r', i: (typeof ab.index === 'number') ? ab.index : 0 });
                        } else if (ab.type === 'tool_use') {
                            blockOrder.push({ t: 'u', id: ab.id || '' });
                        } else {
                            // Unknown block type (server tools etc.) — cannot be
                            // replayed from our flattened fields; the '?' entry
                            // fails validation so replay uses the legacy path.
                            blockOrder.push({ t: '?', type: String(ab.type || '') });
                        }
                    }
                    
                    // ALWAYS accumulate reasoning_details when present (for API continuity)
                    // Also extract text for display as fallback
                    var reasoningDetailsText = '';
                    if (delta.reasoning_details && Array.isArray(delta.reasoning_details)) {
                        delta.reasoning_details.forEach(function(rd) {
                            // Extract text for display
                            if (rd.text) {
                                reasoningDetailsText += rd.text;
                            } else if (rd.thinking) {
                                reasoningDetailsText += rd.thinking;
                            } else if (rd.content) {
                                reasoningDetailsText += rd.content;
                            }
                            
                            // Merge by index for API continuity
                            var idx = rd.index !== undefined ? rd.index : 0;
                            if (reasoningDetailsMap[idx]) {
                                var existing = reasoningDetailsMap[idx];
                                if (rd.text) existing.text = (existing.text || '') + rd.text;
                                if (rd.thinking) existing.thinking = (existing.thinking || '') + rd.thinking;
                                if (rd.content) existing.content = (existing.content || '') + rd.content;
                                // String summary chunks accumulate. Responses summary
                                // arrays are complete replay snapshots: replace, never
                                // stringify/concatenate them on a repeated item update.
                                if (Array.isArray(rd.summary)) existing.summary = rd.summary;
                                else if (rd.summary) existing.summary = (existing.summary || '') + rd.summary;
                                if (rd.signature && rd.signature.length > 0) existing.signature = rd.signature;
                                if (rd.data) existing.data = rd.data;
                            } else {
                                reasoningDetailsMap[idx] = Object.assign({}, rd);
                            }
                        });
                    }
                    
                    // Priority order for DISPLAY: OAuth snapshot > reasoning > reasoning_content > thinking > reasoning_details
                    var thinkingSource = null;
                    // The subscription adapter may correct a public terminal
                    // summary or insert an earlier indexed part. This internal
                    // full-text snapshot overrides display deltas, not replay data.
                    // An EXPLICIT empty-string snapshot is a valid full-text
                    // state too (B13): it clears the displayed thinking rather
                    // than falling through to append an ordinary delta.
                    var hasReasoningSnapshot = provider.isChatGPTOAuth && typeof delta.reasoning_snapshot === 'string';
                    if (hasReasoningSnapshot) {
                        thinkingChunk = delta.reasoning_snapshot;
                        thinkingSource = 'delta.reasoning_snapshot';
                    } else if (delta.reasoning) {
                        thinkingChunk = delta.reasoning;
                        thinkingSource = 'delta.reasoning';
                    } else if (delta.reasoning_content) {
                        thinkingChunk = delta.reasoning_content;
                        thinkingSource = 'delta.reasoning_content';
                    } else if (delta.thinking) {
                        thinkingChunk = delta.thinking;
                        thinkingSource = 'delta.thinking';
                    } else if (reasoningDetailsText) {
                        thinkingChunk = reasoningDetailsText;
                        thinkingSource = 'reasoning_details.text';
                    }
                    
                    if (hasReasoningSnapshot) {
                        thinking = thinkingChunk;
                        onThinking(thinking);
                    } else if (thinkingChunk) {
                        thinking += thinkingChunk;
                        onThinking(thinking);
                    }

                    if (typeof delta.content === 'string' && delta.content) {
                        content += delta.content;
                        onContent(content);
                    }

                    var deltaCalls = hookCallEntries(delta.tool_calls, true);
                    if (deltaCalls) {
                        deltaCalls.forEach(function(tc) {
                            // Use index as key - this is the standard OpenAI streaming protocol
                            // ID is only sent on first chunk, subsequent chunks use index to correlate
                            var idx = tc.index;
                            if (hookMessages && idx == null) {
                                // Never infer identity from array position or a neighboring fragment.
                                idx = typeof tc.id === 'string' && tc.id ? 'id:' + tc.id : 'anon:' + anonymousHookId++;
                            }
                            if (!toolCallBuffers[idx]) {
                                toolCallBuffers[idx] = {
                                    id: tc.id || '',
                                    type: 'function',
                                    function: { name: '', arguments: '' }
                                };
                            }
                            // Capture ID from first chunk (subsequent chunks have id: null)
                            if (tc.id) toolCallBuffers[idx].id = tc.id;
                            if (tc.function) {
                                if (tc.function.name) toolCallBuffers[idx].function.name += tc.function.name;
                                if (tc.function.arguments) toolCallBuffers[idx].function.arguments += tc.function.arguments;
                            }
                        });
                        toolCalls = Object.keys(toolCallBuffers).map(function(k) {
                            return toolCallBuffers[k];
                        });
                        onToolCall(toolCalls);
                    }
                }

                // Handle choice-level and message-level thinking (non-delta format)
                // Only add if we didn't already get thinking from delta in this chunk
                if (!thinkingChunk) {
                    var choiceThinking = null;
                    
                    if (choice.reasoning) {
                        choiceThinking = choice.reasoning;
                    } else if (choice.message) {
                        // Priority: reasoning > thinking > reasoning_details
                        if (choice.message.reasoning) {
                            choiceThinking = choice.message.reasoning;
                        } else if (choice.message.thinking) {
                            choiceThinking = choice.message.thinking;
                        } else if (choice.message.reasoning_details && Array.isArray(choice.message.reasoning_details)) {
                            var detailText = '';
                            for (var rd = 0; rd < choice.message.reasoning_details.length; rd++) {
                                var detail = choice.message.reasoning_details[rd];
                                if (detail.thinking) detailText += detail.thinking;
                                else if (detail.content) detailText += detail.content;
                            }
                            if (detailText) choiceThinking = detailText;
                        }
                    }
                    
                    if (choiceThinking && !thinking.includes(choiceThinking)) {
                        thinking += choiceThinking;
                        onThinking(thinking);
                    }
                }
                
                // Capture content and tool_calls from choice.message (non-streaming format)
                if (choice.message) {
                    if (choice.message.content && !content.includes(choice.message.content)) {
                        content += choice.message.content;
                        onContent(content);
                    }
                    
                    var messageCalls = hookCallEntries(choice.message.tool_calls, false);
                    if (messageCalls && messageCalls.length > 0) {
                        // Keep snapshots separate: subsequent deltas still append to their own buffers.
                        if (hookMessages) messageCalls.forEach(function(tc) {
                            if (!completeHookCall(tc)) { malformedToolCalls = true; return; }
                            var key = typeof tc.id === 'string' && tc.id ? tc.id : tc;
                            if (!hookMessages.has(key)) {
                                // Worker dispatch parses JSON strings. Leave the provider snapshot intact.
                                var fn = tc.function;
                                hookMessages.set(key, typeof fn.arguments === 'string' ? tc :
                                    { ...tc, function: { ...fn, arguments: JSON.stringify(fn.arguments) } });
                            }
                        });
                        // Only use choice.message.tool_calls if we haven't accumulated any from delta streaming
                        // Some models send incomplete tool_calls in choice.message that would overwrite good streamed data
                        if (toolCalls.length === 0) {
                            toolCalls = messageCalls;
                            onToolCall(toolCalls);
                        }
                    }
                    
                    // Preserve reasoning_details for API continuity - this is the complete version with signatures
                    if (choice.message.reasoning_details) {
                        reasoningDetails = choice.message.reasoning_details;
                    }
                }

            }
        }
    }

    if (nativeState && !nativeState.done) {
        var interrupted = new Error('Native stream ended before completion');
        interrupted.partialContent = content;
        interrupted.partialThinking = thinking;
        throw interrupted;
    }

    // Build reasoningDetails array from merged map (if not already set by choice.message)
    if (reasoningDetails.length === 0 && Object.keys(reasoningDetailsMap).length > 0) {
        // Sort by index and build array
        var indices = Object.keys(reasoningDetailsMap).map(Number).sort(function(a, b) { return a - b; });
        indices.forEach(function(idx) {
            reasoningDetails.push(reasoningDetailsMap[idx]);
        });
    }

    // Capture usage from OpenRouter if available in final data
    // OpenRouter typically includes usage in X-headers or final message

    // Hugging Face: no usage.cost from the router — compute it from the live
    // /v1/models pricing of the provider that served the request
    // (x-inference-provider header, else the explicit model suffix /
    // provider field naming a provider). Policy routing (fastest/cheapest/
    // preferred) without the header leaves cost undefined rather than
    // guessing. Uses the cached catalog only (refreshed in the background at
    // request start) — never waits on the network here.
    if (isHuggingFace && reqMetrics.cost === undefined
        && (Number.isFinite(reqMetrics.input_tokens) || Number.isFinite(reqMetrics.output_tokens))) {
        try {
            var hfCatalog = getCachedHuggingFaceModelCatalog();
            var hfPricing = hfCatalog ? resolveHuggingFacePricing(hfCatalog, requestBody.model, provider.provider, hfRoutedProvider) : null;
            var hfCost = computeHuggingFaceCost({ prompt_tokens: reqMetrics.input_tokens, completion_tokens: reqMetrics.output_tokens }, hfPricing);
            if (hfCost !== undefined) {
                reqMetrics.cost = hfCost;
                reqMetrics.costSource = 'huggingface-catalog';
                reqMetrics.routedProvider = hfPricing.provider;
            }
        } catch (eCost) { /* cost stays unreported */ }
    }
    
    // Close the last text block BEFORE any synthetic refusal text is appended,
    // so its end offset covers only what the model streamed.
    closeOpenTextEntry();

    // Surface refusals as visible assistant text (see refusalFinish capture in
    // the chunk loop). 'content_filter' only counts when the model produced no
    // content at all — some providers use it for partial output filtering.
    if (refusalFinish && (refusalFinish === 'refusal' || !content)) {
        var preRefusalLen = content.length;
        content += (content ? '\n\n' : '') + '[Request declined by the model (' + provider.model + '). Refused requests can often be served by a different model — switch the provider and retry.]';
        onContent(content);
        // The synthetic notice replays as its own trailing text block.
        if (blockOrder) blockOrder.push({ t: 'x', s: preRefusalLen, e: content.length });
    }

    // No usage from the provider (e.g. LM Studio): estimate it ourselves.
    try { applyUsageEstimates(reqMetrics, requestBody, content, thinking, toolCalls); } catch (eEst) {}

    if (hookMessages) {
        var streamed = Object.values(toolCallBuffers);
        if (!streamed.length) {
            toolCalls = Array.from(hookMessages.values());
        } else {
            // Reserve IDs for completed streams before resolving any placeholders.
            var completed = new Map();
            streamed.forEach(function(tc) {
                if (completeHookCall(tc)) completed.set(tc.id || tc, tc);
                else malformedToolCalls = true;
            });
            toolCalls = [];
            var emitted = new Set();
            streamed.forEach(function(tc) {
                var key = tc.id || tc;
                var resolved = completed.get(key) || hookMessages.get(key);
                if (!resolved || emitted.has(key)) return;
                emitted.add(key);
                toolCalls.push(resolved);
            });
        }
    }
    // Adaptive pool: a completed call is a success-streak signal.
    if (!_poolReported) _poolReport(chatId, { kind: 'ok' });
    // IMPORTANT: Only pass back reasoning_details that came from the API
    // Do NOT construct it ourselves - that can cause issues with subsequent calls
    onDone({
        thinking: thinking,
        content: content,
        tool_calls: toolCalls.length > 0 ? toolCalls : null,
        ...(malformedToolCalls && !toolCalls.length ? {malformedToolCalls:true} : {}),
        reasoning_details: reasoningDetails.length > 0 ? reasoningDetails : null,
        block_order: (blockOrder && blockOrder.length > 0) ? blockOrder : null
    });
}

// ─── Adaptive sub-agent pool signals (core/097 poolReportLLMOutcome) ───
// Classify an LLM response into ok | rate_limited | quota_exhausted |
// overloaded. Quota exhaustion (spend cap, unified 5h/7d window, ChatGPT
// usage limit, OpenRouter insufficient credits) is NOT a concurrency signal:
// the registry pauses the group instead of shrinking it. Headers may be a
// fetch Headers object or a plain map; every header is optional.
function _poolHdr(headers, name) {
    if (!headers) return null;
    try {
        if (typeof headers.get === 'function') return headers.get(name);
        return headers[name] != null ? headers[name] : null;
    } catch (e) { return null; }
}

// Reset/retry value → absolute epoch ms. Accepts epoch s/ms, RFC3339/HTTP
// date, delta seconds, or OpenAI-style durations ("6m0s", "250ms").
function _poolParseResetMs(v, now) {
    if (v == null || v === '') return null;
    now = now || Date.now();
    var s = String(v).trim();
    if (/^\d+(\.\d+)?$/.test(s)) {
        var n = parseFloat(s);
        if (n > 1e12) return Math.round(n);
        if (n > 1e9) return Math.round(n * 1000);
        return now + Math.round(n * 1000);
    }
    var dm = /^(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+)ms)?$/.exec(s);
    if (dm && (dm[1] || dm[2] || dm[3] || dm[4])) {
        return now + ((+dm[1] || 0) * 3600 + (+dm[2] || 0) * 60 + (+dm[3] || 0)) * 1000 + (+dm[4] || 0);
    }
    var t = Date.parse(s);
    return isNaN(t) ? null : t;
}

function _poolClassifyHttpOutcome(status, headers, bodyText) {
    var now = Date.now();
    var ra = _poolParseResetMs(_poolHdr(headers, 'retry-after'), now);
    var retryAfterMs = ra ? Math.max(0, ra - now) : 0;
    var body = String(bodyText || '');
    var j = null;
    try { j = body ? JSON.parse(body) : null; } catch (e) {}
    var err = (j && j.error && typeof j.error === 'object') ? j.error : {};
    var code = (err.details && err.details.error_code) || err.code || (j && j.type) || '';
    // Every code-ish field: a credits/quota code anywhere wins over "429".
    var codes = [err.details && err.details.error_code, err.code, err.type, err.status, j && j.code, j && j.type]
        .filter(function(c) { return typeof c === 'string'; }).join(' ');
    var quotaCode = /\b(enforced_spend_limit_reached|usage_limit_reached|insufficient_quota|billing_hard_limit_reached|billing_not_active|quota_exceeded|insufficient_credits)\b/.test(codes);
    // Credit/quota wording. Checked BEFORE the rate-limit fallback and
    // REGARDLESS of retry-after: a credits-ran-out 429 must never shrink the
    // concurrency limit (worst case a real rate limit only pauses the group).
    var quotaText = /usage[ _-]?limit|insufficient[ _-]?quota|exceeded your current quota|spend[ _-]?limit|credit|billing/i.test(body);
    // Claude OAuth unified window status (5h / 7d / overall).
    var unified = null, uReset = null;
    ['', '5h-', '7d-'].forEach(function(w) {
        var st = _poolHdr(headers, 'anthropic-ratelimit-unified-' + w + 'status');
        if (st === 'rate_limited' && !unified) { unified = 'rate_limited'; uReset = _poolParseResetMs(_poolHdr(headers, 'anthropic-ratelimit-unified-' + w + 'reset'), now); }
        else if (st === 'warning' && !unified) unified = 'warning';
    });
    if (status >= 200 && status < 300) {
        var rem = ['anthropic-ratelimit-requests-remaining', 'anthropic-ratelimit-tokens-remaining', 'x-ratelimit-remaining-requests', 'x-ratelimit-remaining-tokens'];
        for (var i = 0; i < rem.length; i++) {
            var rv = _poolHdr(headers, rem[i]);
            if (rv != null && rv !== '' && parseFloat(rv) <= 0) {
                var rk = rem[i].replace('-remaining', '-reset').replace('remaining-', 'reset-');
                return { kind: 'rate_limited', resetAt: _poolParseResetMs(_poolHdr(headers, rk), now), detail: rem[i] + '=0' };
            }
        }
        if (unified === 'rate_limited') return { kind: 'quota_exhausted', resetAt: uReset, detail: 'Claude usage window exhausted' };
        return { kind: 'ok', detail: unified === 'warning' ? 'unified usage warning' : undefined };
    }
    // Anthropic API key with no balance answers 400 "credit balance is too low".
    if (status === 400 && (quotaCode || /credit balance is too low/i.test(body))) return { kind: 'quota_exhausted', resetAt: null, detail: 'credit balance too low' };
    if (status === 402) {
        if (/in_flight_budget/.test(body)) return { kind: 'rate_limited', retryAfterMs: retryAfterMs, detail: 'openrouter in-flight budget' };
        return { kind: 'quota_exhausted', resetAt: null, detail: 'insufficient credits (HTTP 402)' };
    }
    if (status === 429) {
        if (code === 'enforced_spend_limit_reached') return { kind: 'quota_exhausted', resetAt: null, detail: 'Anthropic spend limit reached' };
        if (unified === 'rate_limited') return { kind: 'quota_exhausted', resetAt: uReset, detail: 'Claude usage window exhausted' };
        if (quotaCode || quotaText) {
            var rs = (j && (j.resets_at || (j.error && j.error.resets_at))) || null;
            var qReset = rs ? _poolParseResetMs(rs, now) : (retryAfterMs ? now + retryAfterMs : null);
            return { kind: 'quota_exhausted', resetAt: qReset, detail: code === 'usage_limit_reached' || /usage[ _-]?limit/i.test(body) ? 'usage limit reached' : 'quota / credits exhausted' };
        }
        var reset = _poolParseResetMs(_poolHdr(headers, 'anthropic-ratelimit-requests-reset') || _poolHdr(headers, 'x-ratelimit-reset-requests'), now);
        return { kind: 'rate_limited', retryAfterMs: retryAfterMs, resetAt: reset, detail: 'HTTP 429' };
    }
    if (status === 529 || (status >= 500 && status < 600)) return { kind: 'overloaded', detail: 'HTTP ' + status };
    return null;
}

// "resets in 2h 5m" / "12m" / "under a minute" (background.js formatResetDelta).
function _poolParseResetsIn(text, now) {
    var m = /resets in (under a minute|(?:(\d+)h\s*)?(?:(\d+)m)?)/i.exec(String(text || ''));
    if (!m) return null;
    if (/under a minute/i.test(m[1])) return (now || Date.now()) + 60000;
    if (!m[2] && !m[3]) return null;
    return (now || Date.now()) + ((+m[2] || 0) * 60 + (+m[3] || 0)) * 60000;
}

// OAuth SW envelopes (runClaudeOAuthStream / runChatGPTOAuthStream).
function _poolClassifyEnvelope(env) {
    if (!env) return null;
    var now = Date.now();
    var msg = String(env.type === 'error' ? (env.error || '') : (env.message || ''));
    var quotaRe = /usage[ _-]?limit|out of credits|won't help until|spend[ _-]?limit|credit balance|insufficient[ _-]?quota|exceeded your current quota/i;
    if (env.type === 'status' && env.status === 'rate_limited') {
        var r = env.reason;
        if (r === 'concurrents') return { kind: 'rate_limited', detail: 'concurrent-stream cap' };
        if (r === 529 || (r >= 500 && r < 600)) return { kind: 'overloaded', detail: 'HTTP ' + r };
        if (r === 429 && quotaRe.test(msg)) return { kind: 'quota_exhausted', resetAt: _poolParseResetsIn(msg, now) || (env.waitMs > 0 ? now + env.waitMs : null), detail: msg.split(' — ')[0] };
        if (r === 429) return { kind: 'rate_limited', retryAfterMs: env.waitMs > 0 ? env.waitMs : 0, detail: 'HTTP 429' };
        return null;
    }
    if (env.type !== 'error') return null;
    if (env.code === 'usage_exhausted') {
        return { kind: 'quota_exhausted', resetAt: env.resetsAt ? _poolParseResetMs(env.resetsAt, now) : _poolParseResetsIn(msg, now), detail: 'ChatGPT usage limit reached' };
    }
    var hm = /(?:API error|HTTP) (\d{3})/.exec(msg);
    var st = hm ? +hm[1] : 0;
    if ((st === 429 || st === 402 || st === 400) && quotaRe.test(msg)) return { kind: 'quota_exhausted', resetAt: _poolParseResetsIn(msg, now), detail: msg.replace(/^API error 429:\s*/, '').split(' — ')[0] };
    if (st === 429) return { kind: 'rate_limited', detail: 'HTTP 429 (retries exhausted)' };
    if (st === 529 || (st >= 500 && st < 600)) return { kind: 'overloaded', detail: 'HTTP ' + st };
    return null;
}

function _poolReport(chatId, outcome) {
    try {
        if (!chatId || !outcome) return null;
        if (typeof poolReportLLMOutcome === 'function') return poolReportLLMOutcome(chatId, outcome);
    } catch (e) {}
    return null;
}

function _poolPauseSuffix(pr) {
    if (!pr || !pr.pause_reason) return '';
    return ' [sub-agent pool group ' + pr.group + ' paused until ' + (pr.paused_until ? new Date(pr.paused_until).toISOString() : 'the limit is cleared') + ']';
}

// ─── Prompt-cache heartbeat ─────────────────────────────────────────────
// The Anthropic prompt cache expires ~5 minutes after the last request. When
// a parent chat is waiting on sub-agents (blocked in await_handle, or turn
// ended waiting for wake_parent), the 30s `agent-heartbeat` alarm in
// background.js calls sendCacheHeartbeat(chatId) after 4 idle minutes to
// re-send the EXACT same prompt prefix with max_tokens:1, refreshing the
// cache TTL. The response is discarded entirely — it never touches
// chat.messages, metrics, or the UI.
//
// Registry is SW-scope global state keyed by chatId. The body is stored as a
// JSON string at stamp time so later in-place mutations of message objects
// elsewhere can never drift the heartbeat body away from what was sent.

// PREFIX-STABILITY diagnostics. _fpPart: 'length.fnv1a32' of a part.
// _prefixFpMemo[chatId]: per-message fingerprints as last reported (SW
// memory only; reset when the history shrinks), so a later request can name
// the first API message whose bytes changed. Indices are PRE-transform
// apiMsgs indices (before transformToAnthropic merges/reorders blocks).
// Only computed for Anthropic-format requests (callOpenRouterStreaming
// gates the call): thinking signatures + the prompt cache are what a drift
// breaks there. Inline base64 payloads hash as their length (_fpReplacer) —
// a screenshot is ~1MB of chars and its bytes never drift independently of
// the block around it.
var _prefixFpMemo = {};

// ─── Anthropic prompt-cache breakpoints ─────────────────────────────────
// Policy (budget + TTLs) lives in core/030-config.js; typeof-guarded so a
// realm without it falls back to the documented defaults (4, 5m).
function _anthropicMaxBreakpoints() {
    return (typeof ANTHROPIC_MAX_CACHE_BREAKPOINTS === 'number') ? ANTHROPIC_MAX_CACHE_BREAKPOINTS : 4;
}
function _anthropicCacheControl(kind) {
    return (typeof anthropicCacheControl === 'function') ? anthropicCacheControl(kind) : { type: 'ephemeral' };
}
// Copy of `tools` with exactly ONE marker (stable TTL) on the last tool —
// replaces the plain 5m marker getEnabledTools stamps (ui/140 + worker/025).
function _withAnthropicToolCacheMarker(tools) {
    if (!Array.isArray(tools) || tools.length === 0) return tools;
    return tools.map(function(t, i) {
        if (!t || typeof t !== 'object') return t;
        var copy = Object.assign({}, t);
        delete copy.cache_control;
        if (i === tools.length - 1) copy.cache_control = _anthropicCacheControl('stable');
        return copy;
    });
}
// Message indices to mark, at most `budget`: the last message first (the
// moving tail), then the most recent role:'user' messages. Only messages
// with non-empty array content count (a marker can only land there).
function _selectAnthropicMessageCacheIndices(msgs, budget) {
    var out = [];
    if (!Array.isArray(msgs) || !(budget > 0)) return out;
    function markable(m) { return m && Array.isArray(m.content) && m.content.length > 0; }
    var lastIdx = msgs.length - 1;
    if (lastIdx >= 0 && markable(msgs[lastIdx])) out.push(lastIdx);
    for (var i = lastIdx - 1; i >= 0 && out.length < budget; i--) {
        if (msgs[i] && msgs[i].role === 'user' && markable(msgs[i])) out.push(i);
    }
    return out.slice(0, budget);
}
function _fpReplacer(k, v) {
    if (typeof v !== 'string' || v.length < 256) return v;
    if (v.slice(0, 5) === 'data:' && v.indexOf(';base64,') !== -1) return '[b64 ' + v.length + ']';
    if (k === 'data' && this && this.type === 'base64') return '[b64 ' + v.length + ']';
    return v;
}
function _fpPart(v) {
    var s = typeof v === 'string' ? v : (JSON.stringify(v, _fpReplacer) || '');
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return s.length + '.' + (h >>> 0).toString(36);
}
// -> {sys, tools, n, firstDiff, part} (firstDiff -1 = no message changed).
function _computePrefixFingerprint(chatId, systemText, tools, messages) {
    var sys = _fpPart(systemText || ''), tl = _fpPart(tools || []);
    var msgs = (Array.isArray(messages) ? messages : []).map(_fpPart);
    var memo = chatId ? _prefixFpMemo[chatId] : null;
    var firstDiff = -1, part = null;
    if (memo) {
        var n = Math.min(memo.msgs.length, msgs.length);
        for (var i = 0; i < n; i++) {
            if (memo.msgs[i] === msgs[i]) continue;
            if (firstDiff === -1) firstDiff = i;
            // Re-baseline the changed message: this request reports the
            // change once; later requests diff against the new bytes instead
            // of re-logging the same drift on every turn.
            memo.msgs[i] = msgs[i];
        }
        part = memo.sys !== sys ? 'system' : (memo.tools !== tl ? 'tools' : (firstDiff !== -1 ? 'messages' : null));
    }
    if (chatId) {
        if (!memo || msgs.length < memo.msgs.length) {
            var keys = Object.keys(_prefixFpMemo);
            if (!memo && keys.length >= 200) delete _prefixFpMemo[keys[0]];
            _prefixFpMemo[chatId] = { sys: sys, tools: tl, msgs: msgs.slice() };
        } else {
            memo.sys = sys; memo.tools = tl; // whole-request parts: report each change once
            for (var j = memo.msgs.length; j < msgs.length; j++) memo.msgs.push(msgs[j]);
        }
    }
    return { sys: sys, tools: tl, n: msgs.length, firstDiff: firstDiff, part: part };
}
function _logPrefixDiffOnDrop(chatId, m) {
    var tx = m && m.inputTransformations;
    if (!Array.isArray(tx) || !tx.some(function(t) { return t && t.type === 'thinking_dropped'; })) return null;
    var fp = m.prefixFingerprint || {};
    var msg = '[prefix-diff] chat ' + chatId + ': thinking_dropped; first changed part=' + (fp.part || 'unknown')
        + (fp.firstDiff >= 0 ? ', first differing API message index=' + fp.firstDiff
            + ' (pre-transform apiMsgs index, not the transformed Anthropic messages[] index)' : '');
    try { console.warn(msg, tx); } catch (e) {}
    return msg;
}

// ─── Codex per-chat session key ─────────────────────────────────────────
// Deterministic chatId → UUID mapping for the ChatGPT OAuth (Codex) path.
// Codex CLI keeps ONE session_id/thread_id UUID for the lifetime of a
// conversation and sends session_id as prompt_cache_key
// (codex-rs/core/src/client.rs prompt_cache_key(),
// codex-api/src/requests/headers.rs build_session_headers) — the backend
// routes its prompt cache off these, so they must be STABLE per chat. Chat
// ids ("chat_1788..._x") are not UUIDs, so hash the id into UUID shape
// (FNV-1a ×4 with distinct seeds). Deterministic ⇒ the same chat always maps
// to the same UUID across service-worker restarts and page reloads, with no
// storage to persist or migrate. The memo map is just a hot-path shortcut.
function getCodexSessionKey(chatId) {
    var key = String(chatId || 'no-chat');
    var reg = (typeof self !== 'undefined') ? (self._codexSessionKeys = self._codexSessionKeys || {}) : {};
    if (reg[key]) return reg[key];
    function fnv32(str, seed) {
        var h = (0x811c9dc5 ^ seed) >>> 0;
        for (var i = 0; i < str.length; i++) {
            h ^= str.charCodeAt(i);
            h = Math.imul(h, 0x01000193) >>> 0;
        }
        return ('00000000' + h.toString(16)).slice(-8);
    }
    var hex = fnv32(key, 0) + fnv32(key, 0x9e3779b9) + fnv32(key, 0x85ebca6b) + fnv32(key, 0xc2b2ae35);
    // Shape into a syntactically valid v4/variant-1 UUID so upstream header
    // validators that expect UUID format accept it.
    var uuid = hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-4' + hex.slice(13, 16) + '-'
        + ((parseInt(hex.charAt(16), 16) & 0x3 | 0x8).toString(16)) + hex.slice(17, 20) + '-' + hex.slice(20, 32);
    reg[key] = uuid;
    return uuid;
}
if (typeof self !== 'undefined') { self.getCodexSessionKey = getCodexSessionKey; }

function _stampCacheHeartbeat(chatId, requestBody, providerName) {
    if (!chatId) return;
    try {
        var reg = self._cacheHeartbeat = self._cacheHeartbeat || {};
        // Two timestamps: lastRealRequestAt anchors the 2h lifetime cutoff in
        // _cacheHeartbeatTick (background.js) and is IMMUTABLE between real
        // requests — heartbeats must never extend the lifetime, or the hard
        // stop can never fire. lastHeartbeatAt drives the 4-minute cadence.
        // `at` is kept as a legacy alias (old tick code read it) and is no
        // longer mutated by sendCacheHeartbeat.
        reg[chatId] = {
            at: Date.now(),
            lastRealRequestAt: Date.now(),
            bodyJson: JSON.stringify(requestBody),
            provider: providerName,
            chatId: chatId
        };
    } catch (e) { /* best-effort — never break the real request path */ }
}

function sendCacheHeartbeat(chatId) {
    var reg = (typeof self !== 'undefined') ? self._cacheHeartbeat : null;
    var entry = reg && reg[chatId];
    if (!entry || !entry.bodyJson) return false;
    // Stamp the heartbeat time NOW, before dispatch: prevents double-fire
    // from overlapping alarm ticks, and doubles as retry-storm suppression on
    // hard failure (next attempt is another 4 minutes out either way).
    // Deliberately NOT entry.at / entry.lastRealRequestAt — those anchor the
    // 2h lifetime cutoff in _cacheHeartbeatTick and only real requests
    // (_stampCacheHeartbeat) may reset them.
    entry.lastHeartbeatAt = Date.now();
    try {
        var body = JSON.parse(entry.bodyJson);
        body.max_tokens = 1;
        body.stream = false;
        // usage accounting is pointless for a discarded 1-token response.
        delete body.usage;
        // HF/OpenAI-compatible: stream_options is invalid with stream:false.
        delete body.stream_options;

        var provider = getProviderById(entry.provider);
        if (!provider || nativeChatProtocol(provider)) return false;
        if (!provider.isChatGPTOAuth) {
            // Thinking budgets require max_tokens > budget — a heartbeat with
            // max_tokens:1 + reasoning would 400. Stripping `reasoning` does not
            // change the cached prefix (system/messages/tools stay untouched);
            // for Claude OAuth it also stops transformToAnthropic from adding
            // a `thinking` block. ChatGPT keeps it: reasoning.effort is part of
            // the cached prefix there, so the ping must match the real request.
            delete body.reasoning;
            delete body.reasoning_effort;
        }
        // Hugging Face has no prompt cache to keep warm: never re-send (and
        // re-bill) the full prompt. Covers entries stamped before the
        // _stampCacheHeartbeat skip, or a provider whose endpoint changed.
        var hbIsHF = !provider.isClaudeOAuth && !provider.isChatGPTOAuth
            && typeof isHuggingFaceEndpoint === 'function' && isHuggingFaceEndpoint(provider.endpoint);
        if (hbIsHF) { delete reg[chatId]; return false; }

        if (provider.isChatGPTOAuth) {
            // The Codex backend DOES keep an implicit prompt cache (~5-10 min
            // TTL) routed by the stable session headers + prompt_cache_key
            // (openai/codex#5556). Re-send the identical prefix through
            // runChatGPTOAuthStream — the stamped body still carries
            // _codexSessionKey, so the heartbeat reuses the SAME
            // session-id/thread-id headers and prompt_cache_key as the real
            // request — with a minimal continuation. _maxOutputTokens maps to
            // Responses `max_output_tokens` in transformToResponses (16 is the
            // API minimum; the chat-completions `max_tokens` set above is
            // ignored by that transform). Same discard contract as the Claude
            // branch below: a short stream ends by itself, no abort needed.
            // Only reachable in the SW (the alarm lives there).
            if (typeof self !== 'undefined' && typeof self.runChatGPTOAuthStream === 'function') {
                body.stream = true;
                body._maxOutputTokens = 16;
                self.runChatGPTOAuthStream(body, function discard() {}, null);
                return true;
            }
            return false;
        }
        if (provider.isClaudeOAuth) {
            // transformToAnthropic hardcodes stream:true, so send streaming
            // and discard every envelope — a 1-token stream ends immediately,
            // no abort needed. Only reachable in the SW (the alarm lives
            // there); in page context we simply skip.
            if (typeof self !== 'undefined' && typeof self.runClaudeOAuthStream === 'function') {
                body.stream = true;
                self.runClaudeOAuthStream(body, function discard() {}, null);
                return true;
            }
            return false;
        }

        // Non-OAuth providers: plain fetch with the same headers as the real
        // path (callOpenRouterStreaming's fetch branch). Fire-and-forget.
        var hbHeaders = {
            'Authorization': 'Bearer ' + provider.apiKey,
            'Content-Type': 'application/json'
        };
        // HTTP-Referer is an OpenRouter attribution header; never sent to
        // Hugging Face (mirrors the real request path).
        if (!hbIsHF) {
            hbHeaders['HTTP-Referer'] = (typeof Platform !== 'undefined' && Platform.getReferer)
                ? Platform.getReferer()
                : (Platform.instanceUrl || (typeof window !== 'undefined' ? window.location.href : ''));
        }
        fetch(_llmRequestUrl(provider), {
            method: 'POST',
            headers: hbHeaders,
            body: JSON.stringify(body)
        }).then(function(res) {
            if (!res.ok) console.warn('[cache-heartbeat] non-OK response for chat', chatId, res.status);
            // Drain/cancel so the connection is released.
            try { if (res.body && res.body.cancel) res.body.cancel(); } catch (e2) {}
        }).catch(function(e2) {
            console.warn('[cache-heartbeat] fetch failed for chat', chatId, e2 && e2.message);
        });
        return true;
    } catch (e) {
        console.warn('[cache-heartbeat] failed for chat', chatId, e && e.message);
        return false;
    }
}

// Expose for the SW alarm handler in background.js (importScripts shares the
// worker global scope, but be explicit like Handles/SubAgents are).
if (typeof self !== 'undefined') { self.sendCacheHeartbeat = sendCacheHeartbeat; }

// URL actually requested for an OpenAI-format provider: a saved bare base
// (http://host:1234, .../v1) is completed to .../v1/chat/completions at
// request time (completeOpenAIChatUrl, core/030-config.js), so older saved
// records work without a migration. OAuth providers are never touched.
function _llmRequestUrl(provider) {
    var ep = provider && provider.endpoint;
    if (!provider || provider.isChatGPTOAuth || provider.isClaudeOAuth || typeof completeOpenAIChatUrl !== 'function') return ep;
    return completeOpenAIChatUrl(ep);
}
