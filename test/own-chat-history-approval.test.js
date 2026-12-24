// chat_history: a chat reads its OWN history (itself + its "Continue in a new
// chat" lineage) without an approval prompt; everything else still asks.
// Helpers: core/070 resolveChatHistoryCaller / resolveChatHistoryArgs /
// isOwnChatHistoryRead. Gates: ui/150 (page) and worker/120 (service worker).

// old → own → next is one continued conversation; sub is a sub-agent of own.
// sub also carries a lineage link, so only the sub-agent guard can refuse it.
function ochChats() {
    return {
        old: { id: 'old', messages: [], continuedTo: 'own' },
        own: { id: 'own', messages: [], continuedFrom: 'old', continuedTo: 'next' },
        next: { id: 'next', messages: [], continuedFrom: 'own' },
        other: { id: 'other', messages: [] },
        sub: { id: 'sub', messages: [], isSubAgent: true, parentChatId: 'own', continuedFrom: 'own' }
    };
}
var OWN = { chatId: 'own' };
var SANDBOX = { chatId: 'own', fromSandbox: true, parentToolCallId: 'toolu_01abc' };

var ALLOWED = [
    ['get own chat', { action: 'get', chat_id: 'own' }, OWN],
    ['search own chat', { action: 'search', pattern: 'x', chat_id: 'own' }, OWN],
    ['get lineage ancestor', { action: 'get', chat_id: 'old' }, OWN],
    ['get lineage successor', { action: 'get', chat_id: 'next' }, OWN],
    ['ancestor two links back', { action: 'get', chat_id: 'old' }, { chatId: 'next' }],
    ['get current', { action: 'get', chat_id: 'current' }, OWN],
    ['search current', { action: 'search', pattern: 'x', chat_id: 'current' }, OWN],
    ['js_eval with a real parent id', { action: 'get', chat_id: 'own' }, SANDBOX],
    ['js_eval current', { action: 'get', chat_id: 'current' }, SANDBOX],
    ['sub-agent reading itself', { action: 'get', chat_id: 'sub' }, { chatId: 'sub' }]
];
var PROMPTS = [
    ['unrelated chat', { action: 'get', chat_id: 'other' }, OWN],
    ['search in an unrelated chat', { action: 'search', pattern: 'x', chat_id: 'other' }, OWN],
    ['list', { action: 'list' }, OWN],
    ['list with own chat_id', { action: 'list', chat_id: 'own' }, OWN],
    ['default action', { chat_id: 'own' }, OWN],
    ['search without chat_id', { action: 'search', pattern: 'x' }, OWN],
    ['empty chat_id', { action: 'get', chat_id: '' }, OWN],
    ['array chat_id', { action: 'get', chat_id: ['own'] }, OWN],
    ['object chat_id', { action: 'get', chat_id: { id: 'own' } }, OWN],
    ['confirm:true on own chat', { action: 'get', chat_id: 'own', confirm: true }, OWN],
    ['widget call', { action: 'get', chat_id: 'own' }, { chatId: 'own', fromWidget: true }],
    ['sub-agent reading its parent', { action: 'get', chat_id: 'own' }, { chatId: 'sub' }],
    ['js_eval without a parent id', { action: 'get', chat_id: 'own' }, { chatId: 'own', fromSandbox: true }],
    ['js_eval parent prog_np_1', { action: 'get', chat_id: 'own' }, { chatId: 'own', fromSandbox: true, parentToolCallId: 'prog_np_1' }],
    ['js_eval parent prog_prog_np_1_2', { action: 'get', chat_id: 'own' }, { chatId: 'own', fromSandbox: true, parentToolCallId: 'prog_prog_np_1_2' }]
];
var NESTED_NO_CHAT = [
    { fromSandbox: true, parentToolCallId: 'toolu_01abc' },
    { fromWidget: true },
    { parentToolCallId: 'toolu_01abc' }
];

// → call(args, options) resolving to { r: gate result, prompted: bool }
async function ochPageGate(perm) {
    var prompts = [];
    var m = await loadModules(['src/js/core/070-permissions.js', 'src/js/ui/150-tool-approval.js'], { lenient: true, globals: {
        activeStreamingChatId: null, currentChatId: 'own', chats: ochChats(),
        getToolPermission: function() { return perm; },
        getToolDisplayName: function(t) { return t; },
        showToolApprovalPrompt: async function(d, a, k) { prompts.push(k); return true; }
    } });
    return async function(args, options) {
        var before = prompts.length;
        var r = await m.requestProgrammaticToolApproval('chat_history', args, options);
        return { r: r, prompted: prompts.length > before };
    };
}
async function ochWorkerGate(perm) {
    var m = await loadModules(['src/js/core/070-permissions.js', 'src/js/worker/120-tool-routing.js'], { lenient: true, globals: {
        window: fakeWindow(), chrome: fakeChrome(), sessionPermissions: {}, _swPermsDirty: {}, chats: ochChats(),
        resolveRootChatId: function(id) { return id; }, persistSessionPermissionsInWorker: function() {},
        parkedToolCallsByChatId: {}, activeStreamingChatId: null, currentChatId: null,
        AgentEvents: { emit: function() {} }, saveChatsToStorage: function() {}, _agentSubscribers: new Set(),
        getToolPermission: function() { return perm; },
        getToolDisplayName: function(t) { return t; }
    } });
    var fn = m.requestProgrammaticToolApproval || m.__scope.requestProgrammaticToolApproval;
    return async function(args, options) {
        var p = fn('chat_history', args, options);
        var r = await Promise.race([p, new Promise(function(res) { setTimeout(function() { res('PENDING'); }, 50); })]);
        if (r !== 'PENDING') return { r: r, prompted: false };
        // No panel connected → the prompt parks. Settle it so nothing leaks.
        var parked = (m.__scope.parkedToolCallsByChatId[options.chatId] || []).slice();
        assert.strictEqual(parked.length, 1, 'the prompt is parked');
        m.cancelParkedToolCall(options.chatId, parked[0].toolCallId, 'test cleanup');
        return { r: await p, prompted: true };
    };
}

[['page gate', ochPageGate], ['worker gate', ochWorkerGate]].forEach(function(g) {
    describe('own chat history: ' + g[0], function() {
        test('own chat, lineage and "current" run without a prompt', async function() {
            var call = await g[1]('ask');
            for (var i = 0; i < ALLOWED.length; i++) {
                var o = await call(ALLOWED[i][1], ALLOWED[i][2]);
                assert.strictEqual(o.prompted, false, ALLOWED[i][0]);
                assert.strictEqual(o.r.allowed, true, ALLOWED[i][0]);
                assert.strictEqual(o.r.permission, 'auto', ALLOWED[i][0]);
            }
        }, { tags: ['unit'], timeout: 5000 });

        test('everything else still prompts', async function() {
            var call = await g[1]('ask');
            for (var i = 0; i < PROMPTS.length; i++) {
                var o = await call(PROMPTS[i][1], PROMPTS[i][2]);
                assert.strictEqual(o.prompted, true, PROMPTS[i][0]);
            }
        }, { tags: ['unit'], timeout: 10000 });

        test('disabled wins over the exemption', async function() {
            var call = await g[1]('disabled');
            for (var i = 0; i < ALLOWED.length; i++) {
                var o = await call(ALLOWED[i][1], ALLOWED[i][2]);
                assert.strictEqual(o.r.allowed, false, ALLOWED[i][0]);
                assert.strictEqual(o.prompted, false, ALLOWED[i][0]);
            }
        }, { tags: ['unit'], timeout: 5000 });

        test('nested call without chatId is refused with CHAT_UNRESOLVED', async function() {
            var call = await g[1]('ask');
            var ids = ['own', 'current'];
            for (var i = 0; i < NESTED_NO_CHAT.length; i++) {
                for (var j = 0; j < ids.length; j++) {
                    var o = await call({ action: 'get', chat_id: ids[j] }, NESTED_NO_CHAT[i]);
                    assert.strictEqual(o.prompted, false);
                    assert.strictEqual(o.r.allowed, false);
                    assert.strictEqual(o.r.code, 'CHAT_UNRESOLVED');
                }
            }
        }, { tags: ['unit'], timeout: 5000 });
    });
});

describe('own chat history: helpers', function() {
    async function load() {
        return loadModules(['src/js/core/070-permissions.js'], { lenient: true, globals: {
            chats: ochChats(), activeStreamingChatId: null, currentChatId: 'own' } });
    }
    test('"current" resolves to the caller on a copy; args are not mutated', async function() {
        var m = await load();
        var args = { action: 'get', chat_id: 'current', from: 2 };
        var out = m.resolveChatHistoryArgs(args, 'own');
        assert.strictEqual(out.error, undefined);
        assert.strictEqual(out.args.chat_id, 'own');
        assert.strictEqual(out.args.from, 2);
        assert.strictEqual(args.chat_id, 'current');
        assert.strictEqual(m.isOwnChatHistoryRead(args, 'own', {}), true);
        assert.strictEqual(args.chat_id, 'current', 'the gate check does not mutate either');
    }, { tags: ['unit'] });

    test('"current" without a caller is an error; explicit ids pass through', async function() {
        var m = await load();
        var out = m.resolveChatHistoryArgs({ action: 'get', chat_id: 'current' }, null);
        assert.ok(/current/.test(out.error));
        assert.strictEqual(out.args, undefined);
        var explicit = { action: 'get', chat_id: 'other' };
        assert.strictEqual(m.resolveChatHistoryArgs(explicit, null).args, explicit);
        assert.strictEqual(m.isOwnChatHistoryRead({ action: 'get', chat_id: 'current' }, null, {}), false);
    }, { tags: ['unit'] });

    test('caller: dispatch chatId first; nested calls never inherit the open chat', async function() {
        var m = await load();
        assert.strictEqual(m.resolveChatHistoryCaller({ chatId: 'other' }), 'other');
        assert.strictEqual(m.resolveChatHistoryCaller({}), 'own');
        NESTED_NO_CHAT.forEach(function(o) { assert.strictEqual(m.resolveChatHistoryCaller(o), null); });
    }, { tags: ['unit'] });
});
