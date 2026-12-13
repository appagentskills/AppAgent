const source = await loadFile('src/js/app/010-llm-streaming.js');
const base = 'https://example.invalid/api/v1/';
const noop = () => {};
const eq = assert.strictEqual;
function fixture(endpoint, events, requests, stride = 9) {
    const env = {
        Platform: {}, getProviderById: () => ({ endpoint, model: 'test', apiKey: 'key' }),
        getEnabledTools: () => [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
        getSystemPromptWithContext: () => 'rules', getGlobalMaxTokens: () => 512,
        getGlobalThinkingBudget: () => 0, isThinkingBindingModel: noop,
        setLLMConnectionStatus: noop, updateModelDisplayWithProvider: noop,
        fetch: async (url, opts) => {
            requests.push({ url, opts });
            const bytes = new TextEncoder().encode(typeof events === 'string' ? events : events.map(e => 'data:' + JSON.stringify(e)).join('\r\n\r\n'));
            const chunks = [];
            for (let i = 0; i < bytes.length; i += stride) chunks.push(bytes.slice(i, i + stride));
            return { ok: true, status: 200, body: { getReader: () => ({ read: async () => ({ done: !chunks.length, value: chunks.shift() }) }) } };
        }
    };
    for (const name of source.match(/is\w+\(modelLower\)/g)) if (!name.includes('ThinkingBinding')) env[name.split('(')[0]] = () => false;
    return Function(...Object.keys(env), source + '\nreturn { route: nativeChatProtocol, stream: callOpenRouterStreaming };')(...Object.values(env));
}

test('only explicit native paths on custom HTTP endpoints', () => {
    const { route } = fixture();
    for (const endpoint of [base, base + 'chat/completions?next=/v1/messages', base + 'responses/more', 'bad', 'file:///v1/messages', 'https://example.invalid/messages']) eq(route({endpoint}), '');
    for (const flag of new Set(source.match(/is\w+OAuth\b/g))) eq(route({endpoint: base + 'responses', [flag]: true}), '');
});

for (const protocol of ['messages', 'responses']) {
    const blocks = protocol === 'messages';
    const endpoint = base + protocol + '/?x=1';
    const text = blocks ? { type: 'content_block_delta', index: 0, delta: { text: 'hello' } } : { type: 'response.output_text.delta', delta: 'hello' };
    test(protocol + ': reject opposite deltas and terminals before delivery', async () => {
        const wrong = blocks ? { type: 'response.output_text.delta', delta: 'wrong' } : { type: 'content_block_delta', delta: {text:'wrong'} };
        const terminal = { type: blocks ? 'response.completed' : 'message_stop' };
        for (const events of [[wrong, terminal], [terminal]]) {
            const requests = [], api = fixture(endpoint, events, requests);
            let calls = 0, failure;
            const record = () => calls++;
            try { await api.stream('test', [], record, record, record, record, noop, null, null, {}); } catch (e) { failure = e; }
            eq(requests.length, 1); eq(requests[0].url, endpoint); eq(calls, 0);
            eq(failure.isApiError, true); assert.ok(failure.message.includes(events[0].type));
        }
    });
    for (const [label, eol, stride] of [['LF', '\n', 9], ['CR', '\r', 9], ['CRLF', '\r\n', 9], ['split CRLF', '\r\n', 1]]) {
        test(protocol + ': ' + label + ' multi-data frames across reads and pending EOF', async () => {
            const frame = e => 'event: ' + e.type + eol + ': comment' + eol + 'data:' + JSON.stringify(e).replace(',', ',' + eol + 'data: ');
            const terminal = {type: blocks ? 'message_stop' : 'response.completed', extra: 1};
            const requests = [], api = fixture(endpoint, frame(text) + eol + eol + frame(terminal), requests, stride);
            let done;
            await api.stream('test', [], noop, noop, noop, x => done = x, noop, null, null, {});
            eq(done.content, 'hello'); eq(requests.length, 1);
        });
    }
    test(protocol + ': complete history, wire schema and streamed tools', async () => {
        const events = blocks ? [
            { type: 'message_start', message: { usage: { input_tokens: 7 } } }, text,
            { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'c', name: 'read', input: {} } },
            ...['{','}'].map(partial_json => ({ type: 'content_block_delta', index: 1, delta: { partial_json } })),
            { type: 'content_block_stop', index: 1 }, { type: 'message_delta', usage: { output_tokens: 3 } }, { type: 'message_stop' }
        ] : [text,
            { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', call_id: 'c', name: 'read' } },
            ...['{','}'].map(delta => ({ type: 'response.function_call_arguments.delta', output_index: 1, delta })),
            { type: 'response.function_call_arguments.done', output_index: 1, arguments: '{}' },
            { type: 'response.completed', response: { usage: { input_tokens: 7, output_tokens: 3 } } }
        ];
        const requests = [], metrics = {}, api = fixture(endpoint, events, requests);
        const history = Array.from({length: 400}, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'turn' + i }));
        history.push({role: 'user', content: 'go'}, {role: 'assistant', tool_calls: [{id:'a', function:{name:'read', arguments:'{}'}}]}, {role:'tool', tool_call_id:'a', content:'result'}, {role:'user', content:'newest'});
        let done;
        await api.stream('test', history, noop, noop, noop, x => done = x, noop, null, null, metrics);
        eq(requests.length, 1); eq(requests[0].url, endpoint); eq(requests[0].opts.headers.Authorization, 'Bearer key');
        const body = JSON.parse(requests[0].opts.body), items = blocks ? body.messages : body.input;
        eq(body.system || body.instructions, 'rules'); eq(items.length, 404);
        for (let i = 0; i < 400; i++) eq(items[i].content[0].text, 'turn' + i);
        eq(items[403].content[0].text, 'newest');
        eq(blocks ? items[401].content[0].id : items[401].call_id, 'a');
        eq(blocks ? items[402].content[0].tool_use_id : items[402].call_id, 'a');
        eq(blocks ? items[402].content[0].content[0].text : items[402].output, 'result');
        eq(body.tools[0].name, 'read'); eq(/compact|truncat|context_management|transforms/.test(requests[0].opts.body), false);
        eq(done.content, 'hello'); eq(done.tool_calls[0].id, 'c'); eq(done.tool_calls[0].function.arguments, '{}'); eq(done.tool_calls[0].function.name, 'read');
        eq(metrics.input_tokens, 7); eq(metrics.output_tokens, 3); eq(metrics.total_tokens, 10);
    });
    test(protocol + ': API errors and EOF preserve partial output without fallback', async () => {
        for (const eof of [false, true]) {
            const requests = [], error = {message: 'failed', code: 'bad'};
            const api = fixture(endpoint, eof ? [text] : [text, blocks ? {type:'error', error} : {type:'response.failed', response:{error}}], requests);
            let failure;
            try { await api.stream('test', [], noop, noop, noop, noop, noop, null, null, {}); } catch (e) { failure = e; }
            eq(requests.length, 1); eq(requests[0].url, endpoint); eq(failure.partialContent, 'hello');
            if (!eof) { eq(failure.isApiError, true); eq(failure.code, 'bad'); }
        }
    });
}
