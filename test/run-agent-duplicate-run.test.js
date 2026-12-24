// A run-agent post that reaches a chat the worker is already running is handed to
// the live run. The post's own setup chain used to start another run as soon as
// that run had ended, sending a request whose last row was the assistant's answer
// ("This model does not support assistant message prefill").
// Real run-agent arm and helpers (worker/130), runAgent (app/030),
// buildAPIMessages (app/020) and AgentEvents (app/035); the model call, storage
// and the setup steps are fakes.
var EX = await runFile('test/extract.js', { i18n: false });
var workerSrc = await loadFile('src/js/worker/130-port-bridge.js');
var eventsSrc = await loadFile('src/js/app/035-agent-events.js');

function extractCase(type) {
    var start = workerSrc.indexOf("        case '" + type + "':");
    var end = workerSrc.indexOf('\n        case ', start + 1);
    if (start < 0 || end < 0) throw new Error('Missing port arm: ' + type);
    return workerSrc.slice(start, end);
}

describe('run-agent posted to a live chat', function() {
    var quiet = { log: function() {}, warn: function() {}, error: function() {}, info: function() {}, debug: function() {} };
    var FNS = ['_swRunAgentFlapRecover', '_extractUnseenTrailingUserInput', '_handlePanelSendMessage', '_swDispatchPanelSendMessage',
        '_swSendTargetDeleted', '_swSendRouteIfLive', '_swGraftSkeletonAdopt', '_swRunAgentAdopt', '_swRunAgentAdoptDeferred',
        '_swCarryIdleSendRow', '_swRoleContentCount', '_swClearIdleSendMarks', '_swRunAgentAfterGate', '_swRunAgentStart', '_swEmitRunCrashedIfIdle'];
    // Absent before the fix, so the same file shows the failure on old code.
    ['_swWatchRunEnd', '_swRunAgentAfterLive', '_swRunAgentAfterWatch'].forEach(function(n) { if (workerSrc.indexOf('function ' + n + '(') >= 0) FNS.push(n); });

    function user(text) { return { role: 'user', content: text }; }
    function deferred() { var d = {}; d.promise = new Promise(function(r, j) { d.resolve = r; d.reject = j; }); return d; }
    async function settle() { for (var i = 0; i < 6; i++) await new Promise(function(r) { setTimeout(r, 0); }); }

    async function env(messages, chatProps) {
        var m = await loadModules(['src/js/app/020-api-messages.js', 'src/js/app/030-agent-loop.js'],
            { lenient: true, globals: { window: fakeWindow(), chrome: fakeChrome(), console: quiet, fetchCredits: function() {},
                document: { getElementById: function() { return null; }, querySelector: function() { return null; }, querySelectorAll: function() { return []; } } } });
        var s = m.__scope;
        var chat = Object.assign({ id: 'c1', messages: messages }, chatProps || {});
        var e = { m: m, s: s, chat: chat, calls: [], emits: [], boot: deferred(), crash: false };
        s.chats = { c1: chat };
        s.currentChatId = null; s.activeStreamingChatId = null;
        s.runningChatIds = {}; s.pausedChats = {}; s._runCleanupGuard = {};
        s.userInterruptedChats = {}; s.providerChangedChats = {}; s.pendingInjectionsByChatId = {};
        s.providerChangeBackoffResolversByChatId = {}; s.interruptResolversByChatId = {}; s.currentStreamAbortControllers = {};
        s._swChatMetaPendingByChatId = {};
        s.pendingInjection = null; s.pendingInjectionImages = null;
        s.lastApiError = null; s.paused = false; s.currentProvider = 'p';
        s.isChatPaused = function(id) { return !!s.pausedChats[id]; };
        s.setChatPausedPersistent = function(id, v) { if (v) s.pausedChats[id] = true; else delete s.pausedChats[id]; };
        s.syncPauseButtonUI = function() {}; s.syncChatControlsUI = function() {}; s.hideSnackbar = function() {};
        s.getProviderById = function() { if (e.crash) { e.crash = false; throw new Error('loop crash'); } return { name: 'p', model: 'm' }; };
        s.resolveChatProviderName = function() { return 'p'; };
        s.SubAgents = { getByChatId: function() { return null; }, listAll: function() { return []; } };
        s.executePendingApprovedTools = function() { return Promise.resolve(); };
        s.compactCompletedBatch = function() { return Promise.resolve(false); };
        s.executeAfterResponseHooks = function() {};
        s.finishActionIfDone = function() { return Promise.resolve(); };
        s.saveChatsToStorage = function() { return Promise.resolve(); };
        s.ensureChatPayloads = function() { return Promise.resolve(); };
        s.loadApiProviders = function() { return Promise.resolve(); };
        s._swAdoptProvider = function() {}; s._swCarryPrefixStamps = function() {}; s._swOverlayChatMeta = function() {};
        s._swIsMsgSkeleton = function(c) { return !!(c && c._messagesEvicted); };
        s._swHydrateSkeleton = function() { return Promise.resolve(true); };
        s._swAnswerPendingPromptViaChat = function() { return !!e.promptAnswer; };
        s.AgentEvents = new Function('console', eventsSrc + '\nreturn AgentEvents;')(quiet);
        ['runStarted', 'runFinished', 'runCrashed'].forEach(function(t) { s.AgentEvents.on(t, function(d) { e.emits.push(t + (d.reason ? ':' + d.reason : '')); }); });
        // Listeners added by the handler and not yet removed.
        e.listeners = 0;
        var on = s.AgentEvents.on, off = s.AgentEvents.off;
        s.AgentEvents.on = function(t, h) { e.listeners++; return on(t, h); };
        s.AgentEvents.off = function(t, h) { e.listeners--; return off(t, h); };
        s.callLLMStreaming = function(rows, onThink, onText, onTools, onFinal) {
            var d = deferred();
            var call = { req: m.buildAPIMessages(rows, 'c1') };
            call.answer = function(text) { onFinal({ content: text, thinking: '', tool_calls: null }); d.resolve(); return settle(); };
            call.fail = function(msg) { d.reject(new Error(msg)); return settle(); };
            call.abort = function() { var err = new Error('aborted'); err.name = 'AbortError'; d.reject(err); return settle(); };
            s.currentStreamAbortControllers.c1 = { abort: call.abort };
            e.calls.push(call);
            return d.promise;
        };
        var post = new Function('scope', 'self', 'Platform', 'runAgent', 'markCheckpointResume', 'console',
            'with (scope) {\n' + EX.extractFunctions(workerSrc, FNS) + '\nreturn function(msg) { switch (msg.type) {\n' + extractCase('run-agent') + '\n} };\n}'
        )(s, { _swBootReady: e.boot.promise }, { ready: Promise.resolve() }, m.runAgent, m.markCheckpointResume, quiet);
        e.post = function(rows) { post({ type: 'run-agent', chatId: 'c1', chat: { id: 'c1', messages: rows } }); };
        e.setupDone = function() { e.boot.resolve(); return settle(); };
        e.wake = function() { m.runAgent('c1').catch(function() {}); return settle(); };
        e.stop = function() { s.pausedChats.c1 = true; return e.calls[e.calls.length - 1].abort(); };
        // Every request ends with something for the model to answer.
        e.check = function(n) {
            assert.strictEqual(e.calls.length, n, 'model calls; events ' + e.emits.join(','));
            e.calls.forEach(function(c, i) { assert.strictEqual(c.req[c.req.length - 1].role, 'user', 'request ' + (i + 1) + ': ' + JSON.stringify(c.req)); });
        };
        e.copies = function(text) { return s.chats.c1.messages.filter(function(r) { return r.role === 'user' && r.content.indexOf(text) >= 0; }).length; };
        return e;
    }
    // A wake run is live; the page, thinking the chat idle, posts NEW.
    async function live(chatProps) {
        var e = await env([user('wake')], chatProps);
        await e.wake();
        assert.strictEqual(e.calls.length, 1);
        return e;
    }
    function lastText(call) { return JSON.stringify(call.req[call.req.length - 1]); }

    test('slower setup: the live run answers the message and no second run starts', async function() {
        var e = await live();
        e.post([user('wake'), user('NEW')]); await settle();
        await e.calls[1].answer('ANSWER');
        await e.setupDone();
        e.check(2);
        assert.ok(lastText(e.calls[1]).indexOf('NEW') > 0);
        assert.strictEqual(e.copies('NEW'), 1);
        assert.deepStrictEqual(e.emits, ['runStarted', 'runFinished:completed'], 'the page gets the live run\'s end, and nothing after it');
        assert.ok(!e.s.runningChatIds.c1);
    });
    test('faster setup: the live run answers the message and no second run starts', async function() {
        var e = await live();
        e.post([user('wake'), user('NEW')]);
        await e.setupDone();
        await e.calls[1].answer('ANSWER');
        e.check(2);
        assert.strictEqual(e.copies('NEW'), 1);
        assert.deepStrictEqual(e.emits, ['runStarted', 'runFinished:completed']);
    });
    test('nothing to recover: a stale post does not start a second run', async function() {
        var e = await live();
        e.post([user('wake')]);
        await e.calls[0].answer('ANSWER');
        await e.setupDone();
        e.check(1);
        assert.deepStrictEqual(e.emits, ['runStarted', 'runFinished:completed']);
    });
    [false, true].forEach(function(fast) {
        var name = fast ? 'faster' : 'slower';
        test('crash, ' + name + ' setup: the message is answered once by one new run', async function() {
            var e = await live();
            e.crash = true;
            e.post([user('wake'), user('NEW')]);
            if (fast) await e.setupDone(); else { await settle(); await e.setupDone(); }
            e.check(2);
            assert.ok(lastText(e.calls[1]).indexOf('NEW') > 0);
            await e.calls[1].answer('ANSWER');
            e.check(2);
            assert.strictEqual(e.copies('NEW'), 1);
            assert.deepStrictEqual(e.emits, ['runStarted', 'runCrashed', 'runStarted', 'runFinished:completed']);
        });
        test('crash with the message still queued, ' + name + ' setup: it reaches the new run once', async function() {
            var e = await live();
            e.promptAnswer = true; // queued without interrupting the live run
            e.post([user('wake'), user('NEW')]);
            assert.ok(e.s.pendingInjectionsByChatId.c1);
            if (fast) await e.setupDone();
            e.crash = true;
            e.s.providerChangedChats.c1 = true; // next iteration, queue not flushed
            await e.calls[0].abort();
            if (!fast) await e.setupDone();
            for (var i = 1; i < e.calls.length && i < 4; i++) await e.calls[i].answer('ANSWER' + i);
            e.calls.forEach(function(c) { assert.strictEqual(c.req[c.req.length - 1].role, 'user'); });
            assert.strictEqual(e.copies('NEW'), 1);
            assert.ok(!e.s.pendingInjectionsByChatId.c1);
            assert.ok(lastText(e.calls[e.calls.length - 1]).indexOf('NEW') > 0);
        });
        test('a new run that crashes too is not restarted, ' + name + ' setup', async function() {
            var e = await live();
            e.crash = true;
            e.post([user('wake'), user('NEW')]);
            await settle(); await e.setupDone();
            e.crash = true;
            e.s.providerChangedChats.c1 = true;
            await e.calls[1].abort();
            assert.strictEqual(e.calls.length, 2);
            assert.strictEqual(e.emits.filter(function(t) { return t === 'runCrashed'; }).length, 2);
        });
        test('API error, ' + name + ' setup: the message is saved and waits for Retry', async function() {
            var e = await live();
            e.post([user('wake'), user('NEW')]);
            if (fast) await e.setupDone(); else await settle();
            await e.calls[1].fail('API error 400: bad');
            await e.setupDone();
            e.check(2);
            assert.strictEqual(e.copies('NEW'), 1);
            assert.strictEqual(e.emits[e.emits.length - 1], 'runFinished:errored');
            await e.wake(); // Retry
            e.check(3);
            await e.calls[2].answer('ANSWER');
            e.check(3);
        });
        test('Stop, ' + name + ' setup: nothing starts until the user resumes', async function() {
            var e = await live();
            e.post([user('wake'), user('NEW')]);
            if (fast) await e.setupDone(); else await settle();
            await e.stop();
            await e.setupDone();
            e.check(2);
            assert.strictEqual(e.copies('NEW'), 1);
            assert.deepStrictEqual(e.emits, ['runStarted', 'runFinished:paused']);
        });
    });
    test('a message left queued by a finished sub-agent run gets its own turn', async function() {
        var e = await live({ isSubAgent: true });
        e.post([user('wake')]);
        await e.calls[0].answer('ANSWER');
        e.s.pendingInjectionsByChatId.c1 = { text: 'NEW', images: null, hasUserText: true };
        await e.setupDone();
        e.check(2);
        assert.ok(lastText(e.calls[1]).indexOf('NEW') > 0);
        await e.calls[1].answer('ANSWER 2');
        e.check(2);
        assert.strictEqual(e.copies('NEW'), 1);
    });
    test('deferred adopt that finds a live run does not start a second one', async function() {
        var e = await env([user('wake')], { _messagesEvicted: true });
        var hydrated = deferred();
        e.s.ensureChatPayloads = function() { return hydrated.promise; };
        e.post([user('wake'), user('NEW')]);
        delete e.chat._messagesEvicted;
        await e.wake();
        hydrated.resolve(); await settle();
        await e.calls[1].answer('ANSWER');
        await e.setupDone();
        e.check(2);
        assert.strictEqual(e.copies('NEW'), 1);
        assert.deepStrictEqual(e.emits, ['runStarted', 'runFinished:completed']);
    });
    test('normal idle send starts exactly one run', async function() {
        var e = await env([user('old'), { role: 'assistant', content: 'done' }]);
        e.post([user('old'), { role: 'assistant', content: 'done' }, user('NEW')]);
        await e.setupDone();
        e.check(1);
        assert.strictEqual(e.listeners, 0, 'the watcher is gone once the run has started');
        await e.calls[0].answer('ANSWER');
        e.check(1);
        assert.deepStrictEqual(e.emits, ['runStarted', 'runFinished:completed']);
    });

    // The chat is idle when the page posts NEW; a wake run starts during setup.
    var OLD = [user('old'), { role: 'assistant', content: 'done' }];
    async function wakeDuringSetup() {
        var e = await env(OLD.slice());
        e.post(OLD.concat([user('NEW')])); await settle();
        await e.wake();
        assert.strictEqual(e.calls.length, 1);
        assert.ok(lastText(e.calls[0]).indexOf('NEW') > 0, 'the wake run sees the message');
        return e;
    }
    [false, true].forEach(function(stillLive) {
        var name = 'wake run started during setup, ' + (stillLive ? 'live when setup ends' : 'ended before setup ends') + ': ';
        async function ended(end) {
            var e = await wakeDuringSetup();
            if (stillLive) await e.setupDone();
            await end(e);
            await e.setupDone();
            return e;
        }
        test(name + 'its answer is not followed by a second run', async function() {
            var e = await ended(function(e) { return e.calls[0].answer('ANSWER'); });
            e.check(1);
            assert.strictEqual(e.copies('NEW'), 1);
            assert.deepStrictEqual(e.emits, ['runStarted', 'runFinished:completed']);
            assert.strictEqual(e.listeners, 0);
        });
        test(name + 'after a crash one new run answers the message', async function() {
            var e = await ended(function(e) {
                e.crash = true;
                e.s.providerChangedChats.c1 = true;
                return e.calls[0].abort();
            });
            e.check(2);
            assert.ok(lastText(e.calls[1]).indexOf('NEW') > 0);
            await e.calls[1].answer('ANSWER');
            e.check(2);
            assert.strictEqual(e.copies('NEW'), 1);
            assert.deepStrictEqual(e.emits, ['runStarted', 'runCrashed', 'runStarted', 'runFinished:completed']);
            assert.strictEqual(e.listeners, 0);
        });
        test(name + 'after an API error the message waits for Retry', async function() {
            var e = await ended(function(e) { return e.calls[0].fail('API error 400: bad'); });
            e.check(1);
            assert.deepStrictEqual(e.emits, ['runStarted', 'runFinished:errored']);
            assert.strictEqual(e.listeners, 0);
            await e.wake(); // Retry
            e.check(2);
            assert.ok(lastText(e.calls[1]).indexOf('NEW') > 0);
        });
        test(name + 'after Stop nothing starts', async function() {
            var e = await ended(function(e) { return e.stop(); });
            e.check(1);
            assert.deepStrictEqual(e.emits, ['runStarted', 'runFinished:paused']);
            assert.strictEqual(e.listeners, 0);
        });
    });
    test('setup that ends while the wake run is cleaning up does not start a second run', async function() {
        var e = await wakeDuringSetup();
        var cleanup = deferred();
        Object.assign(e.s.chats.c1, { isBackground: true, actionId: 'a1' }); // the finish waits for the action
        e.s.finishActionIfDone = function() { return cleanup.promise; };
        await e.calls[0].answer('ANSWER');
        assert.ok(e.s._runCleanupGuard.c1 && !e.s.runningChatIds.c1);
        await e.setupDone();
        cleanup.resolve(); await settle();
        e.check(1);
        assert.strictEqual(e.listeners, 0);
    });
    test('a wake run that ended before the post does not suppress the new message', async function() {
        var e = await live();
        await e.calls[0].answer('ANSWER');
        e.post([user('wake'), { role: 'assistant', content: 'ANSWER' }, user('NEW')]);
        await e.setupDone();
        e.check(2);
        assert.ok(lastText(e.calls[1]).indexOf('NEW') > 0);
        assert.strictEqual(e.listeners, 0);
    });
    [false, true].forEach(function(adopted) {
        test('deferred adopt, wake run ' + (adopted ? 'after it: no second run' : 'ended before it: the message still gets its run'), async function() {
            var e = await env([user('wake')], { _messagesEvicted: true });
            var hydrated = deferred();
            e.s.ensureChatPayloads = function() { return hydrated.promise; };
            e.post([user('wake'), user('NEW')]);
            delete e.chat._messagesEvicted;
            if (adopted) { hydrated.resolve(); await settle(); }
            await e.wake();
            await e.calls[0].answer('ANSWER');
            hydrated.resolve(); await settle();
            await e.setupDone();
            e.check(adopted ? 1 : 2);
            assert.ok(lastText(e.calls[e.calls.length - 1]).indexOf('NEW') > 0);
            assert.strictEqual(e.listeners, 0);
        });
    });
    test('failed setup reports a crash and removes the watcher', async function() {
        var e = await env(OLD.slice());
        e.s.loadApiProviders = function() { return Promise.reject(new Error('idb')); };
        e.post(OLD.concat([user('NEW')]));
        await e.setupDone();
        e.check(0);
        assert.deepStrictEqual(e.emits, ['runCrashed']);
        assert.strictEqual(e.listeners, 0);
    });
    test('rows answered by the wake run lose their idle-send mark', async function() {
        // A leftover mark would bring the row back after the user edits it away.
        var e = await env(OLD.slice());
        e.post(OLD.concat([Object.assign(user('NEW'), { _swIdleSend: true })])); await settle();
        await e.wake();
        await e.calls[0].answer('ANSWER');
        await e.setupDone();
        e.check(1);
        assert.ok(!e.s.chats.c1.messages.some(function(r) { return r._swIdleSend; }));
    });
});
