// Exercise the real awaiter/wake decision and hook queue at the overlap.
describe('delegated reports during automatic card finalization', function() {
    async function setup(hook) {
        var instruction = { role: 'user', content: hook ? 'Verify the cases and tell me what passed.' : 'Use only tools; do not write prose.' };
        var chat = { id: 'root', messages: [instruction] };
        if (hook) chat.messages.push({ role: 'assistant', content: 'Interim reply' },
            { role: 'user', content: 'Now call set_tldr and say nothing else.', isHookMessage: true });
        var assistantIndex = chat.messages.push({ role: 'assistant', content: '' }) - 1;
        var pending = {}, paused = {}, running = { root: true }, interrupts = {}, starts = [];
        var module = await loadModules([
            'src/js/core/095-handle-registry.js', 'src/js/core/097-sub-agent-registry.js',
            'src/js/app/030-agent-loop.js'
        ], { globals: {
            self: {}, window: fakeWindow(), chrome: fakeChrome(), Platform: { isWorker: true },
            console: { log: function() {}, warn: function() {}, error: function() {} },
            chats: { root: chat }, pendingInjectionsByChatId: pending, runningChatIds: running,
            pausedChats: paused, isChatPaused: function(id) { return paused[id] === true; },
            userInterruptedChats: {}, interruptResolversByChatId: interrupts,
            activeStreamingChatId: 'root', pendingInjection: null, pendingInjectionImages: null,
            openDatabase: function() { return new Promise(function() {}); },
            executeTool: function(name, args, index, opts) {
                starts.push(name);
                if (name === 'await_handle') return module.Handles.await(opts.chatId, args.handle, 0).then(function(snapshot) {
                    return { success: true, snapshot: snapshot };
                });
                return { success: true };
            }
        }});
        var resolveReport;
        var work = new Promise(function(resolve) { resolveReport = resolve; });
        var h = module.Handles.start('root', 'spawn_sub_agent', {}, 'delegate', function() { return work; });
        var rec = { agent_id: 'kid', name: 'delegate', chat_id: 'c_kid', root_chat_id: 'root',
            parent_chat_id: 'root', spawn_handle_id: h.handleId, state: 'running' };
        module._subAgents.kid = rec;
        var report = { status: 'done', summary: 'The delegated verification found three passing cases.', from: 'kid' };
        return {
            module: module, chat: chat, instruction: instruction, pending: pending, starts: starts,
            paused: paused, running: running, interrupts: interrupts,
            call: function(name) {
                return module.executeToolWithInterrupt('root', name, { handle: h.handleId }, assistantIndex, { chatId: 'root' });
            },
            settle: function() {
                var hadAwaiters = module._spawnHandleHasAwaiters(rec);
                resolveReport(report);
                module._wakeParentOnReport(rec, report, { hadAwaiters: hadAwaiters });
                return hadAwaiters;
            }
        };
    }

    test('a report arriving during card work queues once instead of settling a silent await', async function() {
        var s = await setup(true);
        s.module._hookRunDeferInjectionByChat.root = true;
        var attempt = s.call('await_handle');
        var hadAwaiters = s.settle();
        var result = await attempt;
        assert.strictEqual(hadAwaiters, false, 'before fix the report is returned only to the hidden hook awaiter');
        assert.strictEqual(result.success, false);
        assert.strictEqual((await s.call('set_tldr')).success, true);
        assert.deepStrictEqual(s.starts, ['set_tldr']);
        assert.strictEqual(s.module.flushPendingInjection(s.chat), false, 'cannot merge with the tools-only hook instruction');
        delete s.module._hookRunDeferInjectionByChat.root;
        delete s.running.root;
        assert.strictEqual(s.module.flushPendingInjection(s.chat, { idle: true }), true);
        var last = s.chat.messages[s.chat.messages.length - 1];
        assert.strictEqual(last.isHookMessage, undefined, 'follow-up is visible, not another card turn');
        assert.strictEqual(last.midRun, undefined);
        assert.strictEqual(last.injected, true);
        assert.match(last.content, /three passing cases/);
        assert.strictEqual(s.module.flushPendingInjection(s.chat, { idle: true }), false, 'no duplicate delivery');
    });

    test('user-authored tools-only instructions still dispatch awaits with no duplicate wake', async function() {
        var s = await setup(false);
        var result = s.call('await_handle');
        assert.strictEqual(s.settle(), true);
        assert.strictEqual((await result).snapshot.result.status, 'done');
        assert.deepStrictEqual(s.starts, ['await_handle']);
        assert.strictEqual(s.pending.root, undefined);
        assert.strictEqual(s.instruction.content, 'Use only tools; do not write prose.');
    });

    test('unpaused replay keeps the queued report for exactly one idle follow-up', async function() {
        for (var placeholder of [false, true]) {
            var s = await setup(true), m = s.module, rows = s.chat.messages;
            rows[3].tool_calls = [{ id: 'wait', function: { name: 'await_handle', arguments: '{}' } }];
            if (placeholder) rows.push({ role: 'tool', tool_call_id: 'wait', _placeholder: true });
            s.settle();
            assert.ok(s.pending.root);
            if (m._isHookRunStart(s.chat, 2)) m._hookRunDeferInjectionByChat.root = true;
            assert.strictEqual((await s.call('await_handle')).success, false);
            assert.strictEqual(m.flushPendingInjection(s.chat), false, 'replay must not inject midRun');
            assert.ok(s.pending.root);
            if (placeholder) rows.pop();
            rows.push({ role: 'tool', tool_call_id: 'wait', content: 'blocked' });
            assert.strictEqual(m._isHookRunStart(s.chat, 2), true, 'batch completion does not end the hook turn');
            delete m._hookRunDeferInjectionByChat.root;
            delete s.running.root;
            assert.strictEqual(m.flushPendingInjection(s.chat, { idle: true }), true);
            var follow = rows[rows.length - 1];
            assert.match(follow.content, /three passing cases/);
            assert.strictEqual(follow.midRun, undefined);
            assert.strictEqual(m._isHookRunStart(s.chat, rows.length - 1), false);
            assert.strictEqual(m.flushPendingInjection(s.chat, { idle: true }), false);
        }
    });

    async function checkResume(emptyRetry) {
        // Execute runAgent's entry and cleanup without streaming or starting another LLM call.
        var src = await loadFile('src/js/app/030-agent-loop.js');
        var entry = src.indexOf('var lastUserMsgIndex = -1;');
        var cleanup = src.indexOf('_runCleanupGuard[streamingChatId] = true;', entry);
        var code = 'async function resume(chat, streamingChatId) {\n' +
            src.slice(entry, src.indexOf('chat._emptyRetries', entry)) +
            '\nreportDuringRun();\n' + src.slice(cleanup, src.indexOf('fetchCredits();', cleanup)) + '\n}';
        for (var paused of [false, true]) {
            var s = await setup(true), m = s.module, rows = s.chat.messages, restarts = [];
            if (emptyRetry) {
                rows[3]._empty = true;
                assert.strictEqual(m._pushEmptyResponseNudge(s.chat), true);
            } else {
                rows[3].tool_calls = [{ id: 'a', function: { name: 'set_tldr', arguments: '{}' } }];
                rows.push({ role: 'tool', tool_call_id: 'a', content: 'done' });
            }
            var loop = await evalModules([code], ['resume.js'], { globals: {
                _isHookRunStart: m._isHookRunStart, _hookRunDeferInjectionByChat: m._hookRunDeferInjectionByChat,
                runningChatIds: s.running, pendingInjectionsByChatId: s.pending, userInterruptedChats: {},
                _runCleanupGuard: {}, _ranNormalCleanup: false, lastApiError: null, activeStreamingChatId: null,
                pendingInjection: null, pendingInjectionImages: null, AgentEvents: { emit: function() {} },
                isChatPaused: function() { return paused; }, saveChatsToStorage: function() {},
                flushPendingInjection: m.flushPendingInjection, runAgent: function(id) { restarts.push(id); },
                reportDuringRun: function() {
                    s.settle();
                    assert.ok(s.pending.root);
                    assert.strictEqual(m.flushPendingInjection(s.chat), false, 'no midRun delivery');
                }
            }});
            await loop.resume(s.chat, 'root');
            assert.strictEqual(m._hookRunDeferInjectionByChat.root, undefined);
            assert.strictEqual(s.running.root, undefined);
            assert.deepStrictEqual(restarts, paused ? [] : ['root']);
            assert.strictEqual(!!s.pending.root, paused);
            assert.strictEqual(rows.length, paused ? 5 : 6);
            if (!paused) {
                assert.match(rows[5].content, /three passing cases/);
                assert.strictEqual(rows[5].injected, true);
                assert.strictEqual(rows[5].midRun, undefined);
                assert.strictEqual(m._isHookRunStart(s.chat, 5), false);
            }
            rows.push({ role: 'user', content: 'New request' });
            assert.strictEqual(m._isHookRunStart(s.chat, rows.length - 1), false);
        }
    }

    test('resume after a durable result parks a live report until one idle restart unless paused', function() {
        return checkResume(false);
    });

    test('resume during a pre-tool empty retry parks a report until one idle restart unless paused', function() {
        return checkResume(true);
    });

    test('hook replay blocks all await variants without altering pause or starting a tool', async function() {
        var s = await setup(true);
        s.paused.root = true;
        for (var name of ['await_any', 'await_all']) assert.strictEqual((await s.call(name)).success, false);
        assert.deepStrictEqual(s.starts, []);
        assert.strictEqual(s.paused.root, true);
        assert.strictEqual(s.interrupts.root, undefined);
    });
}, { tags: ['unit'] });
