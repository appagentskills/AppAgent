// Pause / new message while a tool call is in flight.
// 1. Pause then Resume must not start the same tool a second time: the first
//    execution keeps running, so Resume has to wait for it (or take its result).
// 2. A message sent during a write must not be recorded as "abandoned": the
//    write may have committed. Calls that never started must say so.
// Drives the real runAgent (app/030); the model, storage, event bus and the
// tools themselves are fakes.
describe('tool calls interrupted by pause or a new message', function() {
    var quiet = { log: function() {}, warn: function() {}, error: function() {}, info: function() {}, debug: function() {} };

    function call(id, name, args) {
        return { id: id, type: 'function', function: { name: name, arguments: JSON.stringify(args || {}) } };
    }
    async function env(toolCalls, opts) {
        opts = opts || {};
        var m = await loadModules(['src/js/app/020-api-messages.js', 'src/js/app/030-agent-loop.js'],
            { lenient: true, globals: { window: fakeWindow(), chrome: fakeChrome(), console: quiet, fetchCredits: function() {},
                document: { getElementById: function() { return null; }, querySelector: function() { return null; }, querySelectorAll: function() { return []; } } } });
        var s = m.__scope;
        var chat = { id: 'c1', messages: [{ role: 'user', content: 'go' }] };
        s.chats = { c1: chat };
        s.currentChatId = 'c1';
        s.activeStreamingChatId = null;
        s.runningChatIds = {}; s.pausedChats = {}; s._runCleanupGuard = {};
        s.userInterruptedChats = {}; s.providerChangedChats = {}; s.interruptResolversByChatId = {};
        s.pendingInjectionsByChatId = {}; s.pendingInjection = null; s.pendingInjectionImages = null;
        s.lastApiError = null; s.paused = false; s.currentProvider = 'p';
        s.isChatPaused = function(id) { return !!s.pausedChats[id]; };
        s.setChatPausedPersistent = function(id, v) { if (v) s.pausedChats[id] = true; else delete s.pausedChats[id]; };
        s.syncPauseButtonUI = function() {}; s.syncChatControlsUI = function() {}; s.hideSnackbar = function() {};
        s.getProviderById = function() { return { name: 'p', model: 'm' }; };
        s.resolveChatProviderName = function() { return 'p'; };
        s.SubAgents = { getByChatId: function() { return null; }, listAll: function() { return []; } };
        s.compactCompletedBatch = function() { return Promise.resolve(false); };
        s.executeAfterResponseHooks = function() {};
        s.finishActionIfDone = function() { return Promise.resolve(); };
        s.normalizeToolArgs = function(a) { return a; };
        s.getToolDisplayName = function(n) { return n; };
        s.processToolResultForCache = function(c, id, name, r) { return { content: JSON.stringify(r) }; };
        s.abandonPendingUIToolCall = function(c, id) { e.abandoned.push(id); };
        s.saveChatsToStorage = function() { if (e.onSave) e.onSave(); return Promise.resolve(); };
        s.AgentEvents = { on: function() {}, emit: function() {} };
        s.requests = 0;
        s.callLLMStreaming = function(rows, onThink, onText, onTools, onFinal) {
            s.requests++;
            e.sent.push(JSON.parse(JSON.stringify(m.buildAPIMessages(rows, 'c1'))));
            if (s.requests > 4) return Promise.reject(new Error('too many calls'));
            onFinal(s.requests === 1 ? { content: '', thinking: '', tool_calls: toolCalls } : { content: 'REST', thinking: '', tool_calls: null });
            return Promise.resolve();
        };
        var e = { m: m, s: s, chat: chat, started: [], sent: [], abandoned: [], finish: {}, onSave: null };
        var waiters = [];
        s.executeTool = function(name, args, idx, o) {
            e.started.push(o.toolCallId);
            waiters.splice(0).forEach(function(w) { w(); });
            return new Promise(function(resolve) { e.finish[o.toolCallId] = resolve; });
        };
        e.nextStart = function() {
            return Promise.race([new Promise(function(r) { waiters.push(r); }), sleep(1500).then(function() { throw new Error('no tool started'); })]);
        };
        e.run = function() { return m.runAgent('c1'); };
        // Same order as the toggle-pause handler: flag first, then the resolver.
        e.pause = function() { s.pausedChats.c1 = true; var f = s.interruptResolversByChatId.c1; if (f) f(); };
        e.resume = function() { delete s.pausedChats.c1; return e.run(); };
        e.send = function() { s.userInterruptedChats.c1 = true; var f = s.interruptResolversByChatId.c1; if (f) f(); };
        e.row = function(id) { return chat.messages.filter(function(r) { return r.role === 'tool' && r.tool_call_id === id; })[0]; };
        return e;
    }
    async function startAndPause(e) {
        var st = e.nextStart(), run = e.run();
        await st; await sleep(0);
        e.pause();
        await run;
    }
    var WRITE = { method: 'POST', table: 'incident' };

    test('a tool that finishes while paused runs once and its real result is recorded on resume', async function() {
        var e = await env([call('t1', 'js_eval', { code: 'x' })]);
        await startAndPause(e);
        assert.strictEqual(e.row('t1')._placeholder, true, 'still pending while paused');
        e.finish.t1({ success: true, value: 'REAL' });
        await sleep(0);
        var resumed = e.resume();
        await Promise.race([resumed, sleep(500)]);
        assert.deepStrictEqual(e.started, ['t1']);
        assert.ok(e.row('t1').content.indexOf('REAL') > 0, e.row('t1').content);
        assert.ok(!e.row('t1')._placeholder);
    });
    test('a tool still running at resume is waited for, not started again', async function() {
        var e = await env([call('t1', 'servicenow_run_script', { script: 'x' })]);
        await startAndPause(e);
        var first = e.finish.t1;
        var resumed = e.resume();
        await sleep(50);
        assert.deepStrictEqual(e.started, ['t1']);
        first({ success: true, value: 'LATE' });
        await resumed;
        assert.ok(e.row('t1').content.indexOf('LATE') > 0, e.row('t1').content);
    });
    test('pausing twice still runs the tool once', async function() {
        var e = await env([call('t1', 'js_eval', { code: 'x' })]);
        await startAndPause(e);
        var first = e.finish.t1;
        var second = e.resume();
        await sleep(50);
        e.pause();
        await second;
        var third = e.resume();
        await sleep(50);
        assert.deepStrictEqual(e.started, ['t1']);
        first({ success: true, value: 'LATE' });
        await third;
        assert.ok(e.row('t1').content.indexOf('LATE') > 0);
    });
    test('a paused REST write reports its real result, not "indeterminate"', async function() {
        var e = await env([call('t1', 'servicenow_api', WRITE)]);
        await startAndPause(e);
        e.finish.t1({ success: true, value: 'CREATED' });
        await Promise.race([e.resume(), sleep(500)]);
        assert.deepStrictEqual(e.started, ['t1']);
        assert.ok(e.row('t1').content.indexOf('CREATED') > 0, e.row('t1').content);
    });
    test('an approved call paused in flight is not started again by the approved replay', async function() {
        var e = await env([call('t1', 'js_eval', { code: 'x' })]);
        var st = e.nextStart(), run = e.run();
        await st; await sleep(0);
        e.chat.messages.push({ role: 'approval', toolCallId: 't1', toolName: 'js_eval', actualToolName: 'js_eval', args: { code: 'x' }, status: 'allowed' });
        e.pause();
        await run;
        var first = e.finish.t1;
        var resumed = e.resume();
        await sleep(50);
        assert.deepStrictEqual(e.started, ['t1']);
        first({ success: true, value: 'LATE' });
        await resumed;
        assert.ok(e.row('t1').content.indexOf('LATE') > 0);
    });
    test('an approved call followed by a user row takes the running call\'s result', async function() {
        var e = await env([call('t1', 'js_eval', { code: 'x' })]);
        await startAndPause(e);
        e.chat.messages.push({ role: 'approval', toolCallId: 't1', toolName: 'API', actualToolName: 'servicenow_api', args: WRITE, status: 'allowed' });
        e.chat.messages.push({ role: 'user', content: 'next' });
        var resumed = e.resume();
        await sleep(50);
        assert.deepStrictEqual(e.started, ['t1']);
        e.finish.t1({ success: true, value: 'LATE' });
        await resumed;
        assert.deepStrictEqual(e.started, ['t1']);
        assert.ok(e.row('t1').content.indexOf('LATE') > 0, e.row('t1').content);
        assert.strictEqual(e.row('t1').name, 'js_eval');
    });
    // A sub-agent report that lands during the pause is parked as an injected
    // user row (core/097 _noticeRow).
    var NOTICE = 'Sub-agent "w" (sub_w) reported (done): NOTICE-1 — full report via await_handle("h1") or agent_status.';
    function notice(userText) {
        var r = { role: 'user', content: NOTICE + (userText ? '\n\n' + userText : ''), injected: true, subNotices: [{ kind: 'final', agentId: 'sub_w', name: 'w', status: 'done', summary: 'NOTICE-1', text: NOTICE }] };
        if (userText) r.hasUserText = true;
        return r;
    }
    // The first request after resume: call, then its result, then the notice once.
    function checkResumeRequest(e, value) {
        var rows = e.sent[1] || [], text = JSON.stringify(rows);
        var at = rows.findIndex(function(r) { return r.role === 'tool' && r.tool_call_id === 't1'; });
        assert.ok(at > 0, text);
        assert.ok(rows[at].content.indexOf(value) !== -1, 'model receives: ' + rows[at].content);
        assert.strictEqual(rows[at - 1].tool_calls[0].id, 't1', 'result directly follows its call');
        assert.strictEqual(text.split('NOTICE-1').length - 1, 1, 'notice sent once: ' + text);
        assert.ok(rows.findIndex(function(r) { return JSON.stringify(r).indexOf('NOTICE-1') !== -1; }) > at, 'notice after the result');
    }
    test('a sub-agent notice during the pause does not hide the finished call', async function() {
        var e = await env([call('t1', 'servicenow_api', WRITE)]);
        await startAndPause(e);
        e.chat.messages.push(notice());
        e.finish.t1({ success: true, value: 'REAL' });
        await sleep(0);
        await Promise.race([e.resume(), sleep(500)]);
        assert.deepStrictEqual(e.started, ['t1']);
        checkResumeRequest(e, 'REAL');
    });
    test('a call still running behind a notice is waited for, also across a second pause', async function() {
        var e = await env([call('t1', 'js_eval', { code: 'x' })]);
        await startAndPause(e);
        e.chat.messages.push(notice());
        var second = e.resume();
        await sleep(50);
        assert.strictEqual(e.sent.length, 1, 'no request before the result');
        e.pause();
        await second;
        var third = e.resume();
        await sleep(50);
        e.finish.t1({ success: true, value: 'LATE' });
        await third;
        assert.deepStrictEqual(e.started, ['t1']);
        checkResumeRequest(e, 'LATE');
    });
    test('behind a notice, a call with no kept run is not started', async function() {
        var e = await env([call('t1', 'js_eval', { code: 'x' }), call('t2', 'servicenow_api', WRITE)]);
        await startAndPause(e);
        e.chat.messages.push(notice());
        e.finish.t1({ success: true, value: 'REAL' });
        await Promise.race([e.resume(), sleep(500)]);
        assert.deepStrictEqual(e.started, ['t1']);
        checkResumeRequest(e, 'REAL');
        assert.strictEqual(e.row('t2')._placeholder, true);
    });
    test('a row with user text still stops the scan, before or after a notice', async function() {
        var typed = { role: 'user', content: 'typed' };
        var cases = [[notice('typed')], [typed, notice()], [notice(), typed]];
        for (var i = 0; i < cases.length; i++) {
            var e = await env([call('t1', 'js_eval', { code: 'x' })]);
            await startAndPause(e);
            e.chat.messages.push.apply(e.chat.messages, cases[i]);
            // Never finished: a scan that passed the row would wait here.
            var ended = await Promise.race([e.resume().then(function() { return true; }), sleep(500)]);
            assert.strictEqual(ended, true, 'case ' + i);
            assert.deepStrictEqual(e.started, ['t1']);
            assert.strictEqual(e.row('t1')._placeholder, true, 'case ' + i);
        }
    });
    test('an approved call behind a notice is handled once, by the pending-call replay', async function() {
        var e = await env([call('t1', 'js_eval', { code: 'x' })]);
        await startAndPause(e);
        e.chat.messages.push({ role: 'approval', toolCallId: 't1', toolName: 'js_eval', actualToolName: 'js_eval', args: { code: 'x' }, status: 'allowed' });
        e.chat.messages.push(notice());
        var handled = [];
        e.s.AgentEvents.emit = function(name, p) { if (name === 'toolCallStarted' || name === 'toolCallResult') handled.push(name + (p.force ? ':approved' : '')); };
        var resumed = e.resume();
        await sleep(50);
        e.finish.t1({ success: true, value: 'LATE' });
        await resumed;
        assert.deepStrictEqual(e.started, ['t1']);
        assert.deepStrictEqual(handled, ['toolCallStarted', 'toolCallResult']);
        checkResumeRequest(e, 'LATE');
    });
    test('a kept call is dropped once its row was filled while paused', async function() {
        var e = await env([call('t1', 'js_eval', { code: 'x' })]);
        await startAndPause(e);
        assert.ok(e.m.getKeptToolRun('c1', 't1'), 'kept while paused');
        e.row('t1').content = 'FILLED';
        delete e.row('t1')._placeholder;
        await e.resume();
        assert.strictEqual(e.m.getKeptToolRun('c1', 't1'), null);
        assert.strictEqual(e.row('t1').content, 'FILLED');
        assert.deepStrictEqual(e.started, ['t1']);
    });
    test('await_handle is started again on resume (its awaiters were cancelled)', async function() {
        var e = await env([call('t1', 'await_handle', { handle: 'h' })]);
        await startAndPause(e);
        var st = e.nextStart(), resumed = e.resume();
        await st;
        assert.deepStrictEqual(e.started, ['t1', 't1']);
        e.finish.t1({ success: true });
        await resumed;
    });

    test('a write in flight when a message arrives may have completed; later calls were not run', async function() {
        var e = await env([call('t1', 'servicenow_api', WRITE), call('t2', 'servicenow_api', WRITE)]);
        var st = e.nextStart(), run = e.run();
        await st; await sleep(0);
        e.send();
        await run;
        assert.deepStrictEqual(e.started, ['t1']);
        assert.ok(/^\[Tool call interrupted.*may have completed/.test(e.row('t1').content), e.row('t1').content);
        assert.ok(/^\[Tool call interrupted.*not run/.test(e.row('t2').content), e.row('t2').content);
        assert.deepStrictEqual(e.abandoned, ['t1', 't2'], 'panel entries still settled');
    });
    test('a read in flight is not described as a possible write', async function() {
        var e = await env([call('t1', 'servicenow_api', { method: 'GET', table: 'incident' })]);
        var st = e.nextStart(), run = e.run();
        await st; await sleep(0);
        e.send();
        await run;
        assert.ok(/^\[Tool call abandoned/.test(e.row('t1').content), e.row('t1').content);
    });
    test('a write still waiting for approval was not run', async function() {
        var e = await env([call('t1', 'servicenow_api', WRITE)]);
        var st = e.nextStart(), run = e.run();
        await st; await sleep(0);
        e.chat.messages.push({ role: 'approval', toolCallId: 't1', toolName: 'servicenow_api', status: 'pending' });
        e.send();
        await run;
        assert.ok(/^\[Tool call interrupted.*not run/.test(e.row('t1').content), e.row('t1').content);
    });
    test('a message during the replay wait keeps the "may have completed" warning', async function() {
        var e = await env([call('t1', 'js_eval', { code: 'x' }), call('t2', 'js_eval', { code: 'y' })]);
        await startAndPause(e);
        var resumed = e.resume();
        await sleep(50);
        e.send();
        await resumed;
        assert.deepStrictEqual(e.started, ['t1']);
        assert.ok(/may have completed/.test(e.row('t1').content), e.row('t1').content);
        assert.ok(/not run/.test(e.row('t2').content), e.row('t2').content);
    });
    test('pause then send: the page-side filler separates started and never-started calls', async function() {
        var e = await env([call('t1', 'js_eval', { code: 'x' }), call('t2', 'js_eval', { code: 'y' })]);
        await startAndPause(e);
        // The page works on its own copy of the saved chat, not on worker memory.
        var page = JSON.parse(JSON.stringify(e.chat));
        assert.strictEqual(e.m.injectInterruptedToolResults(page), true);
        var rows = page.messages.filter(function(r) { return r.role === 'tool'; });
        assert.ok(/^\[Tool call interrupted.*may have completed/.test(rows[0].content), rows[0].content);
        assert.ok(/^\[Tool call interrupted.*not run/.test(rows[1].content), rows[1].content);
        assert.ok(rows.every(function(r) { return !r._placeholder && !r._startedBeforePause; }));
    });

    test('interrupted text: unknown start, reads, and approvals', async function() {
        var e = await env([]);
        var text = function(tc, started, approval) {
            return e.m.interruptedToolText({ messages: approval ? [approval] : [] }, tc, started, 'R');
        };
        var js = call('t1', 'js_eval', {}), nested = { role: 'approval', toolCallId: 't1', toolName: 'API', actualToolName: 'servicenow_api', status: 'pending' };
        assert.ok(/unknown whether this call started/.test(text(js, null)));
        assert.strictEqual(text(js, false), '[Tool call interrupted — not run: R]');
        assert.ok(/had already started/.test(text(js, true, nested)), 'a nested approval does not mean the outer call never ran');
        assert.ok(/not run/.test(text(js, true, { role: 'approval', toolCallId: 't1', actualToolName: 'js_eval', status: 'denied' })));
        assert.strictEqual(text(call('t1', 'await_handle', {}), true), '[Tool call abandoned — R]');
        assert.strictEqual(text(call('t1', 'web_fetch', { url: 'u' }), true), '[Tool call abandoned — R]');
        assert.ok(/may have completed/.test(text(call('t1', 'web_fetch', { url: 'u', method: 'post' }), true)));
    });

    // The dispatch mark is saved right before the tool starts; act during that save.
    function duringDispatchSave(e, fn) {
        e.onSave = function() {
            var r = e.row('t1');
            if (r && r._dispatched) { e.onSave = null; fn(); }
        };
    }
    test('a message that arrives just before dispatch stops the write', async function() {
        var e = await env([call('t1', 'servicenow_api', WRITE)]);
        duringDispatchSave(e, function() { e.send(); });
        await Promise.race([e.run(), sleep(500)]);
        assert.deepStrictEqual(e.started, []);
        assert.ok(/^\[Tool call interrupted.*not run/.test(e.row('t1').content), e.row('t1').content);
    });
    test('a pause that arrives just before dispatch stops the write, and resume runs it once', async function() {
        var e = await env([call('t1', 'servicenow_api', WRITE)]);
        duringDispatchSave(e, function() { e.pause(); });
        await Promise.race([e.run(), sleep(500)]);
        assert.deepStrictEqual(e.started, []);
        var st = e.nextStart(), resumed = e.resume();
        await st;
        e.finish.t1({ success: true, value: 'CREATED' });
        await resumed;
        assert.deepStrictEqual(e.started, ['t1']);
        assert.ok(e.row('t1').content.indexOf('CREATED') > 0, e.row('t1').content);
    });
});
