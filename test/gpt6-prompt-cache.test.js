// Run: run_tests { pattern: 'gpt6-prompt-cache' }. Real sources, stubbed transport: no account/network.
'use strict';
const bgSrc = await loadFile('src/platform/extension/background.js');
const cfgSrc = await loadFile('src/js/core/030-config.js');
const llmSrc = await loadFile('src/js/app/010-llm-streaming.js');
const eq = assert.strictEqual, same = assert.deepStrictEqual;
const noop = () => {};
const TARGETS = ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra'];
const OLD = 'gpt-6.1-sol';
const SYSTEM = { role: 'system', content: 'rules' };
const TOOLS = [{ type: 'function', function: { name: 'read', description: 'r', parameters: { type: 'object' } } }];
const LEAD = { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'rules' }] };

function slice(source, start, end) {
    const a = source.indexOf(start), b = source.indexOf(end, a + start.length);
    if (a < 0 || b < 0) throw new Error('Source extraction failed: ' + start);
    return source.slice(a, b);
}
const predicates = slice(cfgSrc, 'function isChatGPTAstraModel(', '// API providers');

// The real transform + stream adapter; `replies` are 400 bodies in order, then 200s.
function backend(replies, usage) {
    const requests = [];
    const queue = (replies || []).slice();
    const wire = new TextEncoder().encode('data: ' + JSON.stringify({ type: 'response.completed', response: { usage: usage || {} } }) + '\n\n');
    const chrome = { storage: { local: { get: async () => ({ openaiOAuth: { accessToken: 'x', accountId: 'x', expiresAt: Date.now() + 3600000 } }) } }, runtime: { getPlatformInfo: noop } };
    const fetchStub = async (url, init) => {
        requests.push(JSON.parse(init.body));
        const failure = queue.shift();
        if (failure) return { ok: false, status: 400, headers: { get: () => null, forEach: noop }, text: async () => typeof failure === 'string' ? failure : JSON.stringify(failure) };
        let sent = false;
        return { ok: true, status: 200, headers: { forEach: noop }, body: { getReader: () => ({ read: async () => sent ? { done: true } : (sent = true, { done: false, value: wire }), cancel: async () => {} }) } };
    };
    const deps = 'var OPENAI_REASONING_FORMAT="openai-responses-v1", OPENAI_REFRESH_MARGIN_MS=300000, OPENAI_OAUTH={responsesUrl:"https://fixture.invalid",originator:"fixture"}, _openaiModelQuirks={};'
        + 'function resolveCodexClientVersion(){return Promise.resolve("1.0.0");} function _openaiAwaitWithSignal(p){return p;} function _openaiWithClientVersion(u){return u;} function conciseApiErrorBody(v){return v;}';
    const api = Function('chrome', 'fetch', 'crypto', 'setInterval', 'clearInterval', 'console',
        predicates + slice(bgSrc, 'function _openaiNormalizeModelSlug(', 'self._openaiNormalizeModelSlug') + deps
        + slice(bgSrc, 'function _openaiTextOf(', '// --- ChatGPT OAuth streaming proxy ---')
        + slice(bgSrc, 'async function runChatGPTOAuthStream(', 'self.runChatGPTOAuthStream')
        + '\nreturn { run: runChatGPTOAuthStream, convert: transformToResponses, quirks: _openaiModelQuirks };')(
        chrome, fetchStub, { randomUUID: () => 'x' }, () => 1, noop, { warn: noop, error: noop, log: noop });
    api.requests = requests;
    api.send = async body => { const out = []; await api.run(body, e => out.push(e)); return out; };
    return api;
}
function body(model, extra) {
    return Object.assign({ model, messages: [SYSTEM, { role: 'user', content: 'one' }], tools: TOOLS, tool_choice: 'auto', parallel_tool_calls: true, reasoning: { effort: 'medium' }, _codexSessionKey: 'key' }, extra);
}
const hasError = envelopes => envelopes.some(e => e.type === 'error');

// The real page-side builder. `self` carries the heartbeat registry.
function page(provider, usage) {
    const requests = [], self = {};
    const env = {
        self, Platform: { getReferer: () => 'https://ref.invalid' }, getProviderById: () => provider, getEnabledTools: () => TOOLS,
        getSystemPromptWithContext: () => 'rules', getGlobalMaxTokens: () => 512, getGlobalThinkingBudget: () => 0,
        isThinkingBindingModel: noop, isAdaptiveOnlyClaude: () => false, isLocalLLMEndpoint: () => false,
        setLLMConnectionStatus: noop, updateModelDisplayWithProvider: noop,
        fetch: async (url, opts) => {
            requests.push(JSON.parse(opts.body));
            let sent = false;
            const bytes = new TextEncoder().encode('data:' + JSON.stringify({ type: 'response.completed', response: { usage: usage || {} } }) + '\n\n');
            return { ok: true, status: 200, body: { cancel: noop, getReader: () => ({ read: async () => sent ? { done: true } : (sent = true, { done: false, value: bytes }) }) } };
        }
    };
    const api = Function(...Object.keys(env), predicates + llmSrc + '\nreturn { stream: callOpenRouterStreaming, stamp: _stampCacheHeartbeat, beat: sendCacheHeartbeat };')(...Object.values(env));
    return Object.assign(api, { self, requests });
}

describe('subscription request shape', () => {
    test('6.2/6.3 lead input with the system prompt and omit instructions', () => {
        const api = backend();
        for (const slug of TARGETS) for (const model of [slug, 'openai/' + slug]) {
            const out = api.convert(body(model));
            eq(out.model, slug);
            same(out.input[0], LEAD);
            eq('instructions' in out, false);
            eq(out.prompt_cache_key, 'key');
        }
    });
    test('other models, including -pro, keep instructions', () => {
        const api = backend();
        for (const model of [OLD, 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-6.2-sol-pro', 'gpt-6.3-astra-pro', 'gpt-6.3-sol']) {
            const out = api.convert(body(model));
            eq(out.instructions, 'rules');
            eq(out.input[0].role, 'user');
        }
        eq(JSON.stringify(api.convert(body(OLD))), JSON.stringify({
            model: OLD, instructions: 'rules',
            input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'one' }] }],
            stream: true, store: false, include: ['reasoning.encrypted_content'], parallel_tool_calls: true,
            reasoning: { effort: 'medium', summary: 'auto' },
            tools: [{ type: 'function', name: 'read', description: 'r', parameters: { type: 'object' }, strict: false }],
            tool_choice: 'auto', prompt_cache_key: 'key'
        }));
    });
    test('two consecutive turns share leading input, tools and reasoning', () => {
        const api = backend();
        for (const model of TARGETS) {
            const first = body(model), second = body(model);
            second.messages = first.messages.concat({ role: 'assistant', content: 'a' }, { role: 'user', content: 'two' });
            const a = api.convert(first), b = api.convert(second);
            eq(JSON.stringify(b.input.slice(0, a.input.length)), JSON.stringify(a.input));
            eq(JSON.stringify(b.tools), JSON.stringify(a.tools));
            same(b.reasoning, a.reasoning);
            eq(b.prompt_cache_key, a.prompt_cache_key);
        }
    });
});

describe('subscription 400 handling', () => {
    test('a 400 naming no known field is reported once and remembers nothing', async () => {
        for (const failure of [{ error: { message: 'Invalid schema for function read', param: 'tools[0].parameters' } }, { detail: 'Bad request' }, 'plain text']) {
            const api = backend([failure]), model = TARGETS[0];
            eq(hasError(await api.send(body(model))), true);
            eq(api.requests.length, 1);
            await api.send(body(model));
            eq(api.requests[1].prompt_cache_key, 'key');
            eq(api.requests[1].parallel_tool_calls, true);
            same(api.requests[1].input[0], LEAD);
        }
    });
    test('each optional field is removed only when named', async () => {
        const cases = [
            ['prompt_cache_key', r => 'prompt_cache_key' in r],
            ['parallel_tool_calls', r => r.parallel_tool_calls],
            ['reasoning.context', r => 'context' in r.reasoning]
        ];
        for (const [field, present] of cases) {
            for (const failure of [{ error: { message: 'Unsupported', param: field } }, { detail: 'Unsupported parameter: ' + field }]) {
                const api = backend([failure]);
                eq(hasError(await api.send(body(OLD, { reasoning: { effort: 'low', context: 'all_turns' } }))), false);
                eq(api.requests.length, 2);
                for (const [name, has] of cases) {
                    eq(!!has(api.requests[0]), true, name);
                    eq(!!has(api.requests[1]), name !== field, field + ' vs ' + name);
                }
            }
        }
    });
    test('a structured param wins over names in the message', async () => {
        const api = backend([{ error: { param: 'input', message: 'input is invalid (prompt_cache_key was fine)' } }]);
        await api.send(body(OLD));
        eq(api.requests.length, 1);
    });
    test('missing instructions: one retry in the old shape, remembered per model', async () => {
        for (const failure of [{ detail: 'Instructions are required' }, { error: { param: 'instructions', message: 'Missing required parameter' } }]) {
            const api = backend([failure]);
            eq(hasError(await api.send(body('gpt-6.3-astra'))), false);
            eq(api.requests.length, 2);
            eq(api.requests[1].instructions, 'rules');
            eq(api.requests[1].input[0].role, 'user');
            eq(api.requests[1].prompt_cache_key, 'key');
            await api.send(body('gpt-6.3-astra'));
            eq(api.requests.length, 3);
            eq(api.requests[2].instructions, 'rules');
            await api.send(body('gpt-6.2-sol'));
            eq('instructions' in api.requests[3], false);
        }
        const failure = { detail: 'Instructions are required' }, api = backend([failure, failure]);
        eq(hasError(await api.send(body('gpt-6.3-astra'))), true);
        eq(api.requests.length, 2);
    });
    test('client-version gate still stops without a retry', async () => {
        const api = backend([{ detail: 'requires a newer version of Codex; instructions required' }]);
        eq(hasError(await api.send(body('gpt-6.3-astra'))), true);
        eq(api.requests.length, 1);
        same(api.quirks, {});
    });
});

describe('cache heartbeat', () => {
    function beat(provider, request) {
        const p = page(provider), sent = [];
        p.self.runChatGPTOAuthStream = p.self.runClaudeOAuthStream = b => sent.push(b);
        p.stamp('c', request, 'p');
        eq(p.beat('c'), true);
        return provider.isChatGPTOAuth || provider.isClaudeOAuth ? sent[0] : p.requests[0];
    }
    test('ChatGPT ping equals the real request apart from the cap', () => {
        const api = backend();
        for (const model of TARGETS.concat(OLD)) for (const reasoning of [{ effort: 'low' }, { effort: 'xhigh' }, { enabled: false }, undefined]) {
            const request = body(model, { reasoning });
            const ping = api.convert(beat({ isChatGPTOAuth: true, model }, request));
            eq(ping.max_output_tokens, 16);
            delete ping.max_output_tokens;
            eq(JSON.stringify(ping), JSON.stringify(api.convert(request)), model);
        }
    });
    test('Claude and OpenRouter pings still drop reasoning', () => {
        for (const provider of [{ isClaudeOAuth: true, model: 'claude-x' }, { endpoint: 'https://openrouter.ai/api/v1/chat/completions', model: 'openai/gpt-6.3-astra' }]) {
            const ping = beat(provider, body(provider.model, { reasoning_effort: 'low' }));
            eq('reasoning' in ping, false);
            eq('reasoning_effort' in ping, false);
            eq(ping.max_tokens, 1);
        }
    });
    test('rejected cap: no uncapped resend, pings stop, real requests unaffected', async () => {
        const model = 'gpt-6.3-astra', ping = body(model, { _maxOutputTokens: 16 });
        const api = backend([{ detail: 'Unsupported parameter: max_output_tokens' }]);
        await api.send(ping);
        eq(api.requests.length, 1);
        same((await api.send(ping)).map(e => e.type), ['done']);
        eq(api.requests.length, 1);
        eq(hasError(await api.send(body(model))), false);
        eq(JSON.stringify(api.requests[1]), JSON.stringify(backend().convert(body(model))));
        await api.send(body('gpt-6.2-sol', { _maxOutputTokens: 16 }));
        eq(api.requests[2].max_output_tokens, 16);
    });
});

describe('cache write usage', () => {
    async function usageOf(details) {
        const out = await backend([], { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: details }).send(body('gpt-6.2-sol'));
        return out.filter(e => e.type === 'sse' && !e.data.includes('[DONE]')).map(e => JSON.parse(e.data.slice(6))).find(c => c.usage).usage;
    }
    test('writes are forwarded and never added to totals', async () => {
        const usage = await usageOf({ cached_tokens: 60, cache_write_tokens: 30 });
        same(usage.prompt_tokens_details, { cached_tokens: 60, cache_write_tokens: 30 });
        same([usage.prompt_tokens, usage.completion_tokens, usage.total_tokens], [100, 10, 110]);
        same((await usageOf({ cached_tokens: 5 })).prompt_tokens_details, { cached_tokens: 5 });
    });
});

describe('API-key Responses path', () => {
    async function send(endpoint, model, effort, usage) {
        const p = page({ endpoint, model, effort, apiKey: 'k' }, usage), metrics = {};
        await p.stream('p', [{ role: 'user', content: 'one' }], noop, noop, noop, noop, noop, null, null, metrics);
        return { sent: p.requests[0], metrics };
    }
    const OPENAI = 'https://api.openai.com/v1/responses';
    test('6.2/6.3 send the effort and the leading developer message', async () => {
        for (const model of TARGETS) for (const [effort, wire] of [['none', 'low'], ['minimal', 'low'], ['medium', 'medium'], ['max', 'max']]) {
            const { sent } = await send(OPENAI, model, effort);
            same(sent.reasoning, { effort: wire });
            same(sent.input[0], { role: 'developer', content: [{ type: 'input_text', text: 'rules' }] });
            eq('instructions' in sent, false);
        }
    });
    test('other models and other servers are unchanged', async () => {
        for (const [endpoint, model] of [[OPENAI, OLD], [OPENAI, 'gpt-6.2-sol-pro'], ['https://example.invalid/v1/responses', 'gpt-6.3-astra'], ['https://api.openai.com.example.invalid/v1/responses', 'gpt-6.2-sol']]) {
            const { sent } = await send(endpoint, model, 'high');
            eq(sent.instructions, 'rules');
            eq(sent.input[0].role, 'user');
            eq('reasoning' in sent, false);
        }
    });
    test('page metrics record writes separately from input and total', async () => {
        const { metrics } = await send(OPENAI, 'gpt-6.2-sol', 'low', { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 60, cache_write_tokens: 30 } });
        same([metrics.input_tokens, metrics.total_tokens, metrics.cache_read_tokens, metrics.cache_write_tokens], [100, 110, 60, 30]);
    });
});
