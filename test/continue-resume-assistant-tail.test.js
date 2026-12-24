// A model request must not end with an assistant row.
// Continue: a partial reply saved mid-stream (isStreaming) used to be sent as
//   the last row. Resume: a worker that died after saving the final answer, with
//   the checkpoint still 'running', used to start the run again.
// Drives the real continueAgent / isChatInterrupted / buildAPIMessages (app/020),
// runAgent (app/030) and _swResumeRunAgent (worker/130); only the model call,
// storage and the event bus are fakes.
var EX = await runFile('test/extract.js', { i18n: false });

describe('assistant tail: Continue and checkpoint resume', function() {
    var quiet = { log: function() {}, warn: function() {}, error: function() {}, info: function() {}, debug: function() {} };

    async function env(messages, opts) {
        opts = opts || {};
        var m = await loadModules(['src/js/app/020-api-messages.js', 'src/js/app/030-agent-loop.js'],
            { lenient: true, globals: { window: fakeWindow(), chrome: fakeChrome(), console: quiet, fetchCredits: function() {},
                document: { getElementById: function() { return null; }, querySelector: function() { return null; }, querySelectorAll: function() { return []; } } } });
        var s = m.__scope;
        var chat = Object.assign({ id: 'c1', messages: messages }, opts.chat || {});
        s.chats = { c1: chat };
        s.currentChatId = 'c1';
        s.activeStreamingChatId = null;
        s.runningChatIds = {}; s.pausedChats = {}; s._runCleanupGuard = {};
        s.userInterruptedChats = {}; s.providerChangedChats = {};
        s.pendingInjectionsByChatId = opts.pending ? { c1: opts.pending } : {};
        s.pendingInjection = null; s.pendingInjectionImages = null;
        s.lastApiError = null; s.paused = false; s.currentProvider = 'p';
        s.isChatPaused = function() { return false; };
        s.setChatPausedPersistent = function() {};
        s.syncPauseButtonUI = function() {}; s.syncChatControlsUI = function() {}; s.hideSnackbar = function() {};
        s.getProviderById = function() { return { name: 'p', model: 'm' }; };
        s.resolveChatProviderName = function() { return 'p'; };
        s.SubAgents = { getByChatId: function() { return null; }, listAll: function() { return []; } };
        s.executePendingApprovedTools = function() { return Promise.resolve(); };
        s.compactCompletedBatch = function() { return Promise.resolve(false); };
        s.executeAfterResponseHooks = function() {};
        s.finishActionIfDone = function() { return Promise.resolve(); };
        s.executeTool = function(name) { s.tools.push(name); return Promise.resolve({ success: true }); };
        s.tools = [];
        s.saves = [];
        s.saveChatsToStorage = function() { s.saves.push(JSON.parse(JSON.stringify(chat.messages))); return Promise.resolve(); };
        s.emits = []; var done; var finished = new Promise(function(r) { done = r; });
        s.AgentEvents = { on: function() {}, emit: function(t, d) { s.emits.push(t); if (t === 'runFinished' || t === 'runCrashed') done(d); } };
        s.requests = [];
        s.callLLMStreaming = function(rows, onThink, onText, onTools, onFinal) {
            s.requests.push(m.buildAPIMessages(rows, 'c1'));
            if (s.requests.length > 3) return Promise.reject(new Error('too many calls'));
            onFinal({ content: 'REST', thinking: '', tool_calls: null });
            return Promise.resolve();
        };
        var src = await loadFile('src/js/worker/130-port-bridge.js');
        var f = EX.findFunction(src, '_swResumeRunAgent', { mask: EX.codeMask(src) });
        var resume = new Function('_swIsMsgSkeleton', '_swHydrateSkeleton', 'chats', 'runAgent', 'markCheckpointResume',
            src.slice(f.start, f.end) + '\nreturn _swResumeRunAgent;')(function() { return false; }, null, s.chats, m.runAgent, m.markCheckpointResume);
        return { m: m, s: s, chat: chat, finished: finished, resume: function() { return resume('c1'); } };
    }
    function lastRole(req) { return req[req.length - 1].role; }
    function text(req) { return JSON.stringify(req); }
    function partial(extra) { return Object.assign({ role: 'assistant', content: 'PARTIAL', thinking: '', tool_calls: null, isStreaming: true }, extra || {}); }

    test('Continue on a saved partial reply sends a valid request and keeps the partial text', async function() {
        var e = await env([{ role: 'user', content: 'go' }, partial()]);
        assert.strictEqual(e.m.isChatInterrupted(e.chat), true, 'Continue is offered');
        e.m.continueAgent();
        await e.finished;
        assert.strictEqual(e.s.requests.length, 1);
        assert.strictEqual(lastRole(e.s.requests[0]), 'user', text(e.s.requests[0]));
        assert.ok(text(e.s.requests[0]).indexOf('PARTIAL') > 0, 'the model sees what it already wrote');
        assert.strictEqual(e.chat.messages[1].content, 'PARTIAL', 'visible text kept');
        assert.ok(!e.chat.messages[1].isStreaming, 'row no longer in flight');
        assert.ok(e.s.emits.indexOf('messagesAppended') >= 0, 'page is told');
    });
    test('a partial with an unfinished tool call never executes it', async function() {
        var e = await env([{ role: 'user', content: 'go' },
            partial({ tool_calls: [{ id: 't1', type: 'function', function: { name: 'js_eval', arguments: '{"co' } }] })]);
        e.m.continueAgent();
        await e.finished;
        assert.deepStrictEqual(e.s.tools, []);
        assert.strictEqual(lastRole(e.s.requests[0]), 'user');
        assert.ok(text(e.s.requests[0]).indexOf('tool_calls') < 0, text(e.s.requests[0]));
    });
    test('a partial with no text is not sent and needs no notice', async function() {
        var e = await env([{ role: 'user', content: 'go' }, partial({ content: '' })]);
        e.m.continueAgent();
        await e.finished;
        assert.strictEqual(e.s.requests[0].length, 1);
        assert.strictEqual(e.chat.messages.filter(function(r) { return r.role === 'context'; }).length, 0);
    });
    test('dying again right after the settle still offers Continue', async function() {
        var e = await env([{ role: 'user', content: 'go' }, partial()]);
        e.m.continueAgent();
        await e.finished;
        var settled = e.s.saves[0];
        assert.strictEqual(settled[settled.length - 1].role, 'context');
        assert.strictEqual(e.m.isChatInterrupted({ id: 'c2', messages: settled }), true);
    });
    test('dying again after settling a thinking-only partial still offers Continue, until a reply is saved', async function() {
        var e = await env([{ role: 'user', content: 'go' }, partial({ content: '', thinking: 'HMM' })]);
        e.m.continueAgent();
        await e.finished;
        var settled = e.s.saves[0];
        assert.strictEqual(settled.length, 2, 'no notice row');
        assert.ok(!settled[1].isStreaming, 'row was settled');
        assert.strictEqual(e.m.isChatInterrupted({ id: 'c2', messages: settled }), true, 'Continue is offered');
        assert.strictEqual(e.s.requests.length, 1);
        assert.strictEqual(e.s.requests[0].length, 1, 'the thinking-only row is not sent');
        assert.ok(text(e.s.requests[0]).indexOf('_interruptedReply') < 0, 'the marker is not sent');
        assert.ok(e.chat.messages.some(function(r) { return r.content === 'REST'; }), 'reply saved');
        assert.strictEqual(e.m.isChatInterrupted({ id: 'c2', messages: e.chat.messages }), false, 'finished chat');
    });
    test('a hook run with a settled thinking-only partial is still a hook run', async function() {
        var e = await env([{ role: 'user', content: 'go' }, { role: 'assistant', content: 'ANSWER' },
            { role: 'user', content: 'HOOK', isHookMessage: true }, partial({ content: '', thinking: 'HMM' })],
            { pending: { text: 'QUEUED', hasUserText: true } });
        e.m.continueAgent();
        await e.finished;
        var settled = e.s.saves[0];
        assert.strictEqual(e.m._isHookRunStart({ messages: settled }, 2), true);
        assert.ok(text(e.s.requests[0]).indexOf('HOOK') > 0);
        assert.ok(text(e.s.requests[0]).indexOf('QUEUED') < 0, 'queued user text stays out of the hook turn');
        assert.strictEqual(e.m._isHookRunStart({ messages: settled.concat([{ role: 'assistant', content: 'REST' }]) }, 2), false, 'answered hook');
    });
    test('resume after a mid-stream death continues from the partial', async function() {
        var e = await env([{ role: 'user', content: 'go' }, partial()]);
        await e.resume();
        assert.strictEqual(e.s.requests.length, 1);
        assert.strictEqual(lastRole(e.s.requests[0]), 'user', text(e.s.requests[0]));
    });
    test('resume with the final answer saved makes no request and finishes normally', async function() {
        var e = await env([{ role: 'user', content: 'go' }, { role: 'assistant', content: 'ANSWER', isStreaming: false }]);
        await e.resume();
        assert.strictEqual(e.s.requests.length, 0, 'no model call');
        assert.ok(e.s.emits.indexOf('runFinished') > 0, 'runFinished clears the checkpoint');
        assert.ok(e.s.emits.indexOf('runCrashed') < 0);
        assert.strictEqual(e.chat.messages.length, 2);
    });
    test('resume after the aggregate row was saved does not add a second one', async function() {
        var e = await env([{ role: 'user', content: 'go' },
            { role: 'assistant', content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'x', arguments: '{}' } }], metrics: { callNumber: 1 } },
            { role: 'tool', tool_call_id: 't1', name: 'x', content: 'ok' },
            { role: 'assistant', content: 'ANSWER', metrics: { callNumber: 2 } },
            { role: 'assistant', content: '', isSummary: true, metrics: { isAggregate: true, callCount: 2 } }]);
        await e.resume();
        assert.strictEqual(e.s.requests.length, 0);
        assert.strictEqual(e.chat.messages.length, 5);
    });
    test('resume with the answer saved still delivers queued user input', async function() {
        var e = await env([{ role: 'user', content: 'go' }, { role: 'assistant', content: 'ANSWER' }], { pending: { text: 'QUEUED', hasUserText: true } });
        await e.resume();
        assert.strictEqual(e.s.requests.length, 1);
        assert.strictEqual(lastRole(e.s.requests[0]), 'user');
        assert.ok(text(e.s.requests[0]).indexOf('QUEUED') > 0);
    });
    test('resume before an answer or after a tool result still runs', async function() {
        var a = await env([{ role: 'user', content: 'go' }]);
        await a.resume();
        assert.strictEqual(a.s.requests.length, 1);
        var b = await env([{ role: 'user', content: 'go' },
            { role: 'assistant', content: 'checking', tool_calls: [{ id: 't1', type: 'function', function: { name: 'x', arguments: '{}' } }] },
            { role: 'tool', tool_call_id: 't1', name: 'x', content: 'ok' }]);
        await b.resume();
        assert.strictEqual(b.s.requests.length, 1);
        assert.strictEqual(lastRole(b.s.requests[0]), 'tool');
    });
    test('the resume mark does not leak into a later run', async function() {
        var e = await env([{ role: 'user', content: 'go' }, { role: 'assistant', content: 'ANSWER' }]);
        await e.resume();
        e.chat.messages.push({ role: 'user', content: 'next' });
        await e.m.runAgent('c1');
        assert.strictEqual(e.s.requests.length, 1);
    });
});
