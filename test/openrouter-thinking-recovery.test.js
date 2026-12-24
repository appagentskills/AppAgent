// One-time recovery when Claude via OpenRouter rejects replayed thinking.
// Real agent loop + message builder + streaming code; only fetch is fake.
var MISMATCH = 'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to "drop_block".';
var RAW = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: MISMATCH } });
function _httpErr(message, raw, status) {
    status = status || 400;
    return new Response(JSON.stringify({ error: { code: status, message: message, metadata: raw ? { raw: raw } : undefined } }), { status: status });
}
function _sse(events) {
    return new Response(events.map(function(e) { return 'data: ' + JSON.stringify(e) + '\n\n'; }).join('') + 'data: [DONE]\n\n', { status: 200 });
}
function _okTurn(sig) {
    return _sse([{ choices: [{ delta: { reasoning_details: [{ type: 'reasoning.text', text: 'new', signature: sig, index: 0 }] } }] },
        { choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] }]);
}
function _oldChat(extra) {
    return Object.assign({ id: 'x', messages: [
        { role: 'user', content: 'one' },
        { role: 'assistant', content: 'first', thinking: 'shown', reasoning_details: [{ type: 'reasoning.text', text: 'old', signature: 'OLD' }] },
        { role: 'user', content: 'two' }
    ] }, extra || {});
}
async function _rig(chat, replies, providerExtra) {
    var bodies = [], errors = [], saves = [], chats = { x: chat, other: _oldChat({ id: 'other' }) };
    var provider = Object.assign({ model: 'anthropic/claude-opus-5.6', apiKey: 'k', endpoint: 'https://openrouter.ai/api/v1/chat/completions' }, providerExtra || {});
    function save() { saves.push(JSON.parse(JSON.stringify(chat))); }
    var wire = await loadModules(['src/js/core/030-config.js', 'src/js/core/070-permissions.js', 'src/js/core/080-tools.js', 'src/js/worker/025-permissions-helpers.js',
        'src/js/app/020-api-messages.js', 'src/js/app/010-llm-streaming.js'], { lenient: true, globals: {
        chrome: fakeChrome(), window: fakeWindow(), chats: chats, saveChatsToStorage: save, resolveChatProviderName: function() { return 'fixture'; }, getProviderById: function() { return provider; },
        hooksEnabled: {}, toolPermissions: {}, instancePermissions: {}, sessionPermissions: {}, INSTANCE_PERMISSION_KEYS: ['browser:read'],
        getInstanceToolPermission: function() { return 'allow'; }, getToolPermission: function() { return 'allow'; }, self: {},
        getSystemPromptWithContext: function() { return 'System'; }, URL: URL, Response: Response, TextDecoder: TextDecoder,
        Platform: { getReferer: function() { return 'test'; } }, setLLMConnectionStatus: function() {}, updateModelDisplayWithProvider: function() {},
        console: Object.assign({}, console, { error: function() {}, warn: function() {} }),
        fetch: async function(url, opts) { bodies.push(JSON.parse(opts.body)); var r = replies.shift(); if (!r) throw new Error('unexpected request'); return r; }
    } });
    var src = await loadFile('src/js/app/030-agent-loop.js');
    var start = src.indexOf('var boundaryAttempt = {}'), end = src.indexOf('var _exitedPaused', start);
    assert.ok(start > 0 && end > start);
    var loop = 'async function drive(chat){var streamingChatId=chat.id, _prStopRun=false, lastUserMsgIndex=0, callNumber=0, aggregateMetrics={}, lastRequestMetrics, lastApiError, throttleRetries=0, AGENT_THROTTLE_MAX_RETRIES=4, thinkingResetTried=false;' + src.slice(start, end) + '}';
    var seedPos = src.indexOf('function seedPlaceholderToolResults(');
    var ns = await evalModules([src.slice(0, src.indexOf('function latestUserIsHook')), src.slice(seedPos, src.indexOf('\n}', seedPos) + 2), loop], ['drive'], { globals: {
        chats: chats, autoContextEnabled: false, userInterruptedChats: {}, isChatPaused: function() { return false; },
        committedContextUsage: wire.committedContextUsage, contextDue: function() { return false; }, chatContextLimit: function() { return 1e6; },
        saveChatsToStorage: save, _persistPrefixStamp: wire._persistPrefixStamp,
        AgentEvents: { emit: function(n, d) { if (n === 'error') errors.push(d.error.message); } },
        getProviderById: function() { return provider; }, resolveChatProviderName: function() { return 'fixture'; }, currentProvider: 'fixture',
        assertAnthropicShape: function() { return null; }, _redactSecretToolCalls: function() {}, _isEmptyAssistantTurn: function() { return false; },
        flushPendingInjection: function() { return false; }, maybePushContextNotice: function() { return null; }, resetChatReasoning: wire.resetChatReasoning, callLLMStreaming: wire.callLLMStreaming,
        console: Object.assign({}, console, { error: function() {}, warn: function() {} })
    } });
    await ns.drive(chat);
    return { bodies: bodies, errors: errors, saves: saves, chats: chats, wire: wire };
}
function _sigs(body) { return JSON.stringify(body.messages).match(/"signature":"\w+"/g) || []; }

describe('OpenRouter thinking recovery', function() {
    [['HTTP 400, metadata.raw', function() { return _httpErr('Provider returned error', RAW); }],
     ['HTTP 400, plain message', function() { return _httpErr(MISMATCH); }],
     ['error event on HTTP 200', function() { return _sse([{ error: { code: 400, message: 'Provider returned error', metadata: { raw: RAW } }, choices: [] }]); }]
    ].forEach(function(c) {
        ['anthropic/claude-opus-5.6', 'anthropic/claude-sonnet-5.5'].forEach(function(model) {
            test('recovers: ' + c[0] + ', ' + model, async function() {
                var chat = _oldChat(), r = await _rig(chat, [c[1](), _okTurn('NEW')], { model: model });
                assert.strictEqual(r.bodies.length, 2);
                assert.strictEqual(_sigs(r.bodies[0]).length, 1);
                assert.strictEqual(_sigs(r.bodies[1]).length, 0);
                assert.deepStrictEqual(r.errors, []);
                assert.strictEqual(chat.messages.length, 4, 'no partial row left');
                assert.strictEqual(chat.messages[1].thinking, 'shown');
                assert.ok(chat.reasoningEpoch > 0);
                assert.strictEqual(r.saves[0].messages[1].reasoning_details, undefined, 'removal saved before the retry');
                assert.ok(r.chats.other.messages[1].reasoning_details, 'other chats untouched');
            });
        });
    });
    test('works for sub-agent chats', async function() {
        var r = await _rig(_oldChat({ isSubAgent: true, parentChatId: 'p' }), [_httpErr(MISMATCH), _okTurn('NEW')]);
        assert.strictEqual(r.bodies.length, 2);
        assert.deepStrictEqual(r.errors, []);
    });
    test('unrelated 400 keeps the thinking and does not retry', async function() {
        var chat = _oldChat(), r = await _rig(chat, [_httpErr('messages.1.content.0: Invalid `signature` in `thinking` block')]);
        assert.strictEqual(r.bodies.length, 1);
        assert.strictEqual(r.errors.length, 1);
        assert.ok(chat.messages[1].reasoning_details);
        assert.strictEqual(chat.reasoningEpoch, undefined);
    });
    test('a second failure surfaces the real error, no loop', async function() {
        var ev = function() { return _sse([{ error: { code: 400, message: 'Provider returned error', metadata: { raw: RAW } } }]); };
        var r = await _rig(_oldChat(), [ev(), ev()]);
        assert.strictEqual(r.bodies.length, 2);
        assert.strictEqual(r.errors.length, 1);
        assert.match(r.errors[0], /bound to a different conversation/);
    });
    test('nothing stored to remove: no retry', async function() {
        var r = await _rig({ id: 'x', messages: [{ role: 'user', content: 'one' }] }, [_httpErr(MISMATCH)]);
        assert.strictEqual(r.bodies.length, 1);
        assert.strictEqual(r.errors.length, 1);
    });
    test('thinking made after recovery is stored and replayed', async function() {
        var chat = _oldChat();
        await _rig(chat, [_httpErr(MISMATCH), _okTurn('NEW')]);
        assert.strictEqual(chat.messages[3].reasoning_epoch, chat.reasoningEpoch);
        chat.messages.push({ role: 'user', content: 'three' });
        var r = await _rig(chat, [_okTurn('NEXT')]);
        assert.deepStrictEqual(_sigs(r.bodies[0]), ['"signature":"NEW"']);
    });
    test('a stale save cannot restore removed thinking or lose newer rows', async function() {
        var cfg = await runFile('src/js/core/030-config.js'), s = await loadFile('src/js/core/130-indexeddb.js');
        var fns = ['_chatRowPutHandledFields', '_sameChatMsgIdentity', '_mergeChatMessagesForPut', '_mergeWidgetIntentsForPut', '_unionChatDisplaysForPut', '_mergeChatRowForPut']
            .map(function(n) { var i = s.indexOf('function ' + n + '('); return s.slice(i, s.indexOf('\n}', i) + 2); }).join('\n');
        var merge = new Function('CHAT_META_TS_FIELDS', 'CHAT_META_FLAG_FIELDS', 'dropStaleReasoningRows', fns + '\nreturn _mergeChatRowForPut;')([], [], cfg.dropStaleReasoningRows);
        var stored = _oldChat();
        cfg.resetChatReasoning(stored);
        stored.messages.push({ role: 'assistant', content: 'done', reasoning_details: [{ signature: 'NEW' }], reasoning_epoch: stored.reasoningEpoch });
        var stale = _oldChat(), out = merge(stale, stored);
        assert.strictEqual(out.reasoningEpoch, stored.reasoningEpoch);
        assert.strictEqual(out.messages.length, 4);
        assert.strictEqual(out.messages[1].reasoning_details, undefined);
        assert.strictEqual(out.messages[3].reasoning_details[0].signature, 'NEW');
        assert.ok(stale.messages[1].reasoning_details, 'live object not mutated');
    });
    test('sub-agent retry does not read the message index as a status code', async function() {
        var s = await loadFile('src/js/core/097-sub-agent-registry.js');
        ['_isTransientSubError', '_isThrottleSubError'].forEach(function(n) {
            var i = s.indexOf('function ' + n + '('), f = new Function(s.slice(i, s.indexOf('\n}', i) + 2) + '\nreturn ' + n + ';')();
            assert.strictEqual(f(MISMATCH.replace('messages.1', 'messages.429')), false);
            assert.strictEqual(f('HTTP 429'), true);
        });
    });
});
