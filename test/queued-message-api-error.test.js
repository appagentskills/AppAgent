// A user message queued while a run is live must survive that run ending in an
// API error. Drives the real _handlePanelSendMessage (worker/130), runAgent and
// flushPendingInjection (app/030); the model call, storage, event bus and the
// durable wake store are fakes.
var EX = await runFile('test/extract.js', { i18n: false });

describe('queued user message when the run ends in an API error', function() {
    var quiet = { log: function() {}, warn: function() {}, error: function() {}, info: function() {}, debug: function() {} };
    var API_400 = 'API error 400: This model does not support assistant message prefill. The conversation must end with a user message.';
    var tick = function() { return new Promise(function(r) { setTimeout(r, 0); }); };

    async function env(opts) {
        opts = opts || {};
        var m = await loadModules(['src/js/app/020-api-messages.js', 'src/js/app/030-agent-loop.js'],
            { lenient: true, globals: { window: fakeWindow(), chrome: fakeChrome(), console: quiet, fetchCredits: function() {},
                document: { getElementById: function() { return null; }, querySelector: function() { return null; }, querySelectorAll: function() { return []; } } } });
        var s = m.__scope;
        var chat = Object.assign({ id: 'c1', messages: opts.messages || [{ role: 'user', content: 'go' }] }, opts.chat || {});
        var paused = {};
        s.chats = { c1: chat };
        s.currentChatId = 'c1'; s.activeStreamingChatId = null;
        s.runningChatIds = {}; s.pausedChats = {}; s._runCleanupGuard = {};
        s.userInterruptedChats = {}; s.providerChangedChats = {};
        s.pendingInjectionsByChatId = {}; s.pendingInjection = null; s.pendingInjectionImages = null;
        s.lastApiError = null; s.paused = false; s.currentProvider = 'p';
        s.isChatPaused = function(id) { return !!paused[id]; };
        s.setChatPausedPersistent = function(id, v) { paused[id] = !!v; };
        s.syncPauseButtonUI = function() {}; s.syncChatControlsUI = function() {}; s.hideSnackbar = function() {};
        s.getProviderById = function() { return { name: 'p', model: 'm' }; };
        s.resolveChatProviderName = function() { return 'p'; };
        s.SubAgents = { getByChatId: function() { return null; }, listAll: function() { return opts.subs || []; } };
        s.executePendingApprovedTools = function() { return Promise.resolve(); };
        s.compactCompletedBatch = function() { return Promise.resolve(false); };
        s.executeAfterResponseHooks = function() {};
        s.finishActionIfDone = function() { return Promise.resolve(); };
        s.executeTool = function() { return Promise.resolve({ success: true }); };
        s.registerFile = function() {}; s.newFileId = function() { return 'f1'; };
        s.saved = null;
        s.saveChatsToStorage = function() { s.saved = JSON.parse(JSON.stringify(chat.messages)); return Promise.resolve(); };
        s.wakes = [];
        s.persistPendingWake = function(id, text, x, meta) { s.wakes.push({ text: text, meta: meta }); };
        s.emits = [];
        s.AgentEvents = { on: function() {}, emit: function(t, d) { s.emits.push(t); if (opts.onEmit) opts.onEmit(t, d); } };
        // Each model call parks until the test settles it.
        s.calls = [];
        s.callLLMStreaming = function(rows, onThink, onText, onTools, onFinal) {
            return new Promise(function(resolve, reject) {
                if (opts.abortable) extra.currentStreamAbortControllers.c1 = { abort: function() { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); } };
                s.calls.push({ rows: JSON.parse(JSON.stringify(rows)),
                    fail: function(msg) { reject(new Error(msg || API_400)); },
                    ok: function(text) { onFinal({ content: text || 'DONE', thinking: '', tool_calls: null }); resolve(); } });
            });
        };
        var src = await loadFile('src/js/worker/130-port-bridge.js');
        var mask = EX.codeMask(src);
        var cut = ['_swSendRouteIfLive', '_swClearIdleSendMarks', '_handlePanelSendMessage'].map(function(n) {
            var f = EX.findFunction(src, n, { mask: mask });
            return src.slice(f.start, f.end);
        }).join('\n');
        var extra = { console: quiet, runAgent: m.runAgent, ensureChatPayloads: function() { return Promise.resolve(); },
            _swSendTargetDeleted: function() { return false; }, _swIsMsgSkeleton: function() { return false; },
            _swHydrateSkeleton: null, _swOverlayChatMeta: function() {}, _swChatMetaPendingByChatId: {},
            _swAnswerPendingPromptViaChat: function() { return !!opts.promptAnswer; },
            providerChangeBackoffResolversByChatId: {}, interruptResolversByChatId: {}, currentStreamAbortControllers: {},
            _swDispatchPanelSendMessage: function(msg) { return api.send(msg); } };
        var api = {};
        api.send = new Function('extra', 's', 'with (s) { with (extra) {\n' + cut + '\nreturn _handlePanelSendMessage; } }')(extra, s);
        var from = src.indexOf('var icid = msg.chatId;', src.indexOf("case 'interrupt':"));
        var interrupt = new Function('extra', 's', 'with (s) { with (extra) { return function(msg) {\n' + src.slice(from, src.indexOf('\n            return;', from)) + '\n}; } }')(extra, s);
        async function until(fn, what) { for (var i = 0; i < 200; i++) { if (fn()) return; await tick(); } throw new Error('timed out: ' + what); }
        return { m: m, s: s, chat: chat, until: until,
            start: function() { var p = m.runAgent('c1'); p.catch(function() {}); return p; },
            interrupt: interrupt,
            send: function(x) { return api.send(Object.assign({ chatId: 'c1' }, x)); },
            call: function(n) { return until(function() { return s.calls.length >= n; }, 'model call ' + n); },
            idle: function() { return until(function() { return !s.runningChatIds.c1; }, 'idle'); } };
    }
    function count(rows, text) { return JSON.stringify(rows || []).split(text).length - 1; }
    var IMG = { fileType: 'image', base64: 'data:image/png;base64,QUJD', name: 'shot.png', file_id: 'f9' };

    test('typed before the error: sent in the same run, saved once', async function() {
        var e = await env();
        e.start(); await e.call(1);
        e.send({ text: 'TYPED' });
        e.s.calls[0].fail();
        await e.call(2);
        assert.strictEqual(count(e.s.calls[1].rows, 'TYPED'), 1);
        e.s.calls[1].ok(); await e.idle(); await tick();
        assert.strictEqual(count(e.s.saved, 'TYPED'), 1);
        assert.strictEqual(e.s.calls.length, 2);
    });
    test('typed before the error and every call fails: saved once, no error loop', async function() {
        var e = await env();
        e.start(); await e.call(1);
        e.send({ text: 'TYPED' });
        e.s.calls[0].fail(); await e.call(2);
        e.s.calls[1].fail(); await e.idle(); await tick(); await tick();
        assert.strictEqual(count(e.s.saved, 'TYPED'), 1);
        assert.strictEqual(e.s.calls.length, 2);
    });
    test('typed at every microtask step around the error: never lost, never doubled', async function() {
        for (var k = 0; k <= 30; k++) {
            var e = await env();
            e.start(); await e.call(1);
            e.s.calls[0].fail();
            for (var i = 0; i < k; i++) await null;
            e.send({ text: 'TYPED' });
            await e.call(2);
            e.s.calls[1].ok(); await e.idle(); await tick();
            assert.strictEqual(count(e.s.saved, 'TYPED'), 1, 'step ' + k);
            assert.strictEqual(e.s.calls.length, 2, 'step ' + k);
        }
    });
    test('typed just after the error: recorded and starts a new run', async function() {
        var e = await env();
        e.start(); await e.call(1);
        e.s.calls[0].fail(); await e.idle(); await tick();
        e.send({ text: 'TYPED' });
        await e.call(2);
        assert.strictEqual(count(e.s.calls[1].rows, 'TYPED'), 1);
        e.s.calls[1].ok(); await e.idle(); await tick();
        assert.strictEqual(count(e.s.saved, 'TYPED'), 1);
    });
    test('attachments queued before the error are saved, with and without text', async function() {
        for (var t of ['TYPED', null]) {
            var e = await env();
            e.start(); await e.call(1);
            e.send({ text: t, images: [IMG] });
            e.s.calls[0].fail(); await e.call(2);
            e.s.calls[1].fail(); await e.idle(); await tick();
            assert.strictEqual(e.s.saved.filter(function(r) { return r.role === 'screenshot'; }).length, 1);
            if (t) assert.strictEqual(count(e.s.saved, 'TYPED'), 1);
        }
    });
    test('typed on top of a queued sub-agent notice during a wake run: both saved once', async function() {
        var e = await env({ subs: [{ parent_chat_id: 'c1', state: 'running' }] });
        e.start(); await e.call(1);
        e.s.pendingInjectionsByChatId.c1 = { text: 'NOTICE', subNotices: [{ id: 'sub_1' }] };
        e.send({ text: 'TYPED' });
        e.s.calls[0].fail(); await e.call(2);
        e.s.calls[1].fail(); await e.idle(); await tick();
        assert.strictEqual(count(e.s.saved, 'TYPED'), 1);
        assert.strictEqual(count(e.s.saved, 'NOTICE'), 1);
    });
    test('a sub-agent notice alone survives the error in the durable store', async function() {
        var e = await env({ subs: [{ parent_chat_id: 'c1', state: 'running' }] });
        e.start(); await e.call(1);
        e.s.pendingInjectionsByChatId.c1 = { text: 'NOTICE' };
        e.s.calls[0].fail(); await e.idle(); await tick();
        assert.deepStrictEqual(e.s.wakes.map(function(w) { return w.text; }), ['NOTICE']);
        assert.strictEqual(e.s.calls.length, 1, 'no automatic rerun after an error');
    });
    test('hook run errors with text and an attachment queued: saved once, durable retry kept', async function() {
        var e = await env({ messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: 'A' }, { role: 'user', content: 'hook', isHookMessage: true }] });
        e.start(); await e.call(1);
        e.send({ text: 'TYPED', images: [IMG] });
        e.s.calls[0].fail(); await e.idle(); await tick();
        assert.strictEqual(count(e.s.saved, 'TYPED'), 1);
        assert.strictEqual(e.s.saved.filter(function(r) { return r.role === 'screenshot'; }).length, 1);
        assert.deepStrictEqual(e.s.wakes.map(function(w) { return w.text; }), ['TYPED']);
        assert.ok(!e.s.pendingInjectionsByChatId.c1, 'not queued a second time');
        assert.strictEqual(e.s.calls.length, 1);
    });
    test('prompt answer queued without an interrupt, then error: saved once, next run sends it', async function() {
        var e = await env({ promptAnswer: true });
        e.start(); await e.call(1);
        e.send({ text: 'TYPED' });
        e.s.calls[0].fail(); await e.idle(); await tick(); await tick();
        assert.strictEqual(count(e.s.saved, 'TYPED'), 1);
        assert.ok(e.s.emits.indexOf('userInjected') >= 0, 'page is told');
        assert.strictEqual(e.s.calls.length, 1, 'no automatic rerun');
        e.start(); await e.call(2);
        assert.strictEqual(count(e.s.calls[1].rows, 'TYPED'), 1);
        e.s.calls[1].ok(); await e.idle(); await tick();
        assert.strictEqual(count(e.s.saved, 'TYPED'), 1);
    });
    test('sent while paused, resumed, then error: text and attachment saved once', async function() {
        for (var t of ['TYPED', null]) {
            var e = await env();
            e.start(); await e.call(1);
            e.s.setChatPausedPersistent('c1', true);
            e.send({ text: t, images: [IMG], keepPaused: true });
            e.s.setChatPausedPersistent('c1', false);
            e.s.calls[0].fail(); await e.idle(); await tick();
            assert.strictEqual(e.s.saved ? e.s.saved.filter(function(r) { return r.role === 'screenshot'; }).length : 0, 1);
            if (t) assert.strictEqual(count(e.s.saved, 'TYPED'), 1);
            assert.strictEqual(e.s.calls.length, 1, 'no automatic rerun');
        }
    });
    test('still paused when the call fails: stays queued, not recorded early', async function() {
        var e = await env();
        e.start(); await e.call(1);
        e.s.setChatPausedPersistent('c1', true);
        e.send({ text: 'TYPED', keepPaused: true });
        e.s.calls[0].fail(); await e.idle(); await tick();
        assert.strictEqual(e.s.pendingInjectionsByChatId.c1.text, 'TYPED');
        assert.strictEqual(count(e.chat.messages, 'TYPED'), 0);
    });
    test('crash before the queue is read: the next run delivers it once', async function() {
        var first = true, e;
        e = await env({ onEmit: function(t) {
            if (t === 'runStarted' && first) { first = false; e.send({ text: 'TYPED' }); throw new Error('boom'); }
        } });
        e.start(); await e.idle(); await tick();
        assert.ok(e.s.emits.indexOf('runCrashed') >= 0);
        assert.strictEqual(e.s.pendingInjectionsByChatId.c1.text, 'TYPED');
        e.start(); await e.call(1);
        assert.strictEqual(count(e.s.calls[0].rows, 'TYPED'), 1);
        e.s.calls[0].ok(); await e.idle(); await tick();
        assert.strictEqual(count(e.s.saved, 'TYPED'), 1);
    });
    test('Stop after a send: the message was already recorded by the send itself', async function() {
        var e = await env({ abortable: true });
        e.start(); await e.call(1);
        e.send({ text: 'TYPED' });
        await e.call(2);
        e.s.setChatPausedPersistent('c1', true);
        e.interrupt({ chatId: 'c1', fromUserMessage: false });
        await e.idle(); await tick();
        assert.strictEqual(count(e.s.saved, 'TYPED'), 1);
        assert.strictEqual(e.s.calls.length, 2);
    });
});
