// Regressions from #1438: the private hook's progress update must reach the
// derived card, and repeated hook failures must stay capped across answers.
describe('private hook progress update and retry caps', function() {
    var uas = function(id, state) { return { id: id, function: { name: 'update_action_state', arguments: JSON.stringify({ state: state, label: state }) } }; };
    function turn(n, state) {
        return [{ role: 'user', content: 'Q' + n }, { role: 'assistant', content: '', tool_calls: [uas('t' + n, state)] },
            { role: 'tool', tool_call_id: 't' + n, content: '{"success":true}' }, { role: 'assistant', content: 'A' + n }];
    }
    // reply(count): what the model returns for the nth hook request.
    async function setup(chat, hooks, reply) {
        var chats = { c: chat }, events = [], s = { requests: 0, events: events, chats: chats, handlers: {}, toolCalls: 0 };
        var h = await loadModules(['src/js/tools/020-tool-execution.js', 'src/js/app/030-agent-loop.js'], { lenient: true, globals: { window: fakeWindow(), chrome: fakeChrome(), chats: chats, saveChatsToStorage: function() {}, AgentEvents: { emit: function() {}, on: function() {} } } });
        // Only the page stubs here: the real executeTool would replace the stub below.
        s.w = await loadModules(['src/js/worker/020-page-stubs.js'], { lenient: true, globals: {
            window: fakeWindow(), chrome: fakeChrome(), chats: chats, runningChatIds: {}, hooksEnabled: hooks,
            checkpointMessages: h.checkpointMessages, findHookAnswerSpan: h.findHookAnswerSpan, findHookAnswerTarget: h.findHookAnswerTarget,
            attachAnswerCard: h.attachAnswerCard, relocateAnswerCard: h.relocateAnswerCard, executeSetTldr: h.executeSetTldr, saveChatsToStorage: function() {}, AgentEvents: { emit: function(n, d) { events.push([n, d]); }, on: function() {} },
            getEnabledTools: function() { return ['update_action_state', 'set_tldr', 'set_links', 'set_chat_title'].map(function(n) { return { function: { name: n } }; }); },
            executeTool: async function() { s.toolCalls++; if (s.onTool) s.onTool(); return { success: true }; },
            _swHandleChatMetaUpdate: function(id, f) { s.finalized = f; chat.title = f.title; chat.titleUpdatedAt = f.titleUpdatedAt; delete chat.titleProvisional; },
            callLLMStreaming: async function(i, a, b, c, done) { s.requests++; done(await reply(s.requests)); }
        } });
        s.h = h;
        s.p = await loadModules(['src/js/tools/120-actions.js'], { lenient: true, globals: { UI_ICONS: {}, t: String, N_: String, escapeHtml: String, escapeJsString: String, formatContent: String, window: fakeWindow(), chrome: fakeChrome(), document: { addEventListener: function() {}, getElementById: function() { return null; }, querySelector: function() { return null; }, querySelectorAll: function() { return []; } }, chats: chats, currentChatId: 'c' } });
        s.state = function() { var x = s.p.getChatProgressStateFor('c'); return x && x.state; };
        return s;
    }
    var finish = function() { return { tool_calls: [uas('hook', 'finished')] }; };
    var prog = { autoProgress: true };

    test('card becomes terminal, the hook does not ask again, a later real update wins', async function() {
        var chat = { id: 'c', title: 'T', messages: turn(1, 'running') };
        var s = await setup(chat, prog, finish);
        assert.strictEqual(s.state(), 'running');
        await s.w.executeAfterResponseHooks('c', 0);
        assert.strictEqual(s.toolCalls, 1);
        assert.strictEqual(chat.messages.length, 4);
        assert.strictEqual(s.state(), 'finished');
        assert.strictEqual(s.h._wsChatProgressState(chat), 'finished');
        assert.strictEqual(/finished/.test(s.p.renderActionUpdatesSection(chat)), true);
        chat.messages.push({ role: 'user', content: 'Q2' }, { role: 'assistant', content: 'A2' });
        await s.w.executeAfterResponseHooks('c', 4);
        assert.strictEqual(s.requests, 1, 'terminal card: no second request');
        chat.messages = chat.messages.concat(turn(3, 'running'));
        assert.strictEqual(s.state(), 'running');
        assert.strictEqual(s.h._wsChatProgressState(chat), 'running');
        await s.w.executeAfterResponseHooks('c', 6);
        assert.strictEqual(s.requests, 2);
        assert.strictEqual(s.state(), 'finished');
    });

    test('update leaves with its answer, and is not written when the answer changed meanwhile', async function() {
        var chat = { id: 'c', title: 'T', messages: turn(1, 'running') };
        var s = await setup(chat, prog, finish);
        await s.w.executeAfterResponseHooks('c', 0);
        chat.messages.pop();
        assert.strictEqual(s.state(), 'running');
        var chat2 = { id: 'c', title: 'T', messages: turn(1, 'running') };
        var s2 = await setup(chat2, prog, finish);
        s2.onTool = function() { chat2.messages[3] = { role: 'assistant', content: 'Retried' }; };
        await s2.w.executeAfterResponseHooks('c', 0);
        assert.strictEqual(s2.state(), 'running');
    });

    test('persists with the row, stays out of API messages, and reaches a stale page mirror', async function() {
        var chat = { id: 'c', title: 'T', messages: turn(1, 'running') };
        var mirror = JSON.parse(JSON.stringify(chat));
        var s = await setup(chat, prog, finish);
        await s.w.executeAfterResponseHooks('c', 0);
        var db = await loadModules(['src/js/core/030-config.js', 'src/js/core/130-indexeddb.js'], { lenient: true, globals: { window: fakeWindow(), chrome: fakeChrome() } });
        var row = JSON.parse(JSON.stringify(db.extractChatPayloadsForPut(chat).record));
        assert.strictEqual(row.messages[3].progressUpdate.state, 'finished');
        var api = await loadModules(['src/js/app/020-api-messages.js'], { lenient: true, globals: { window: fakeWindow(), chrome: fakeChrome(), chats: s.chats } });
        assert.strictEqual(/progressUpdate/.test(JSON.stringify(api.buildAPIMessages(chat.messages, 'c'))), false);

        // Page: prime the caches with the old state, then deliver the SW event.
        s.chats.c = mirror;
        assert.strictEqual(s.state(), 'running');
        var handlers = {}, painted = 0;
        await loadModules(['src/js/app/036-agent-event-handlers-page.js'], { lenient: true, globals: {
            window: fakeWindow(), chrome: fakeChrome(), document: { addEventListener: function() {}, getElementById: function() { return null; }, querySelector: function() { return null; }, querySelectorAll: function() { return []; } }, chats: s.chats, currentChatId: 'c', AgentEvents: { on: function(n, f) { handlers[n] = f; }, emit: function() {} },
            attachAnswerCard: s.h.attachAnswerCard, findHookAnswerTarget: s.h.findHookAnswerTarget,
            invalidateChatProgressCaches: s.p.invalidateChatProgressCaches, updateChatTitleHeader: function() { painted++; }, renderVersionSidebar: function() { painted++; }
        } });
        var ev = s.events.filter(function(e) { return e[0] === 'actionStateChanged'; })[0][1];
        handlers.actionStateChanged(JSON.parse(JSON.stringify(ev)));
        assert.strictEqual(s.state(), 'finished');
        assert.strictEqual(painted, 2);
        // Evicted skeleton: the derived cache serves the new state.
        s.chats.c = { id: 'c', _messagesEvicted: true, _msgCount: 4 };
        assert.strictEqual(s.state(), 'finished');
    });

    test('Continue in a new chat carries the hook update over', async function() {
        var chat = { id: 'c', title: 'T', messages: turn(1, 'running') };
        var s = await setup(chat, prog, finish);
        await s.w.executeAfterResponseHooks('c', 0);
        s.chats.n = { id: 'n', messages: [] };
        var m = await loadModules(['src/js/ui/170-chat-management.js'], { lenient: true, globals: { window: fakeWindow(), chrome: fakeChrome(), document: { addEventListener: function() {}, getElementById: function() { return null; }, querySelector: function() { return null; }, querySelectorAll: function() { return []; } }, chats: s.chats, getChatProgressStateFor: s.p.getChatProgressStateFor } });
        m.copyLineagePageState('c', 'n');
        assert.strictEqual(s.chats.n.progressCarryOver.state, 'finished');
    });

    async function answers(s, chat, n) {
        for (var i = 0; i < n; i++) {
            var at = chat.messages.length;
            chat.messages.push({ role: 'user', content: 'Q' }, { role: 'assistant', content: '', tool_calls: [{ id: 'w' + at, function: { name: 'workspace', arguments: '{}' } }] },
                { role: 'tool', tool_call_id: 'w' + at, content: '{}' }, { role: 'assistant', content: 'A' + at });
            await s.w.executeAfterResponseHooks('c', at);
        }
    }
    var tldr = { tool_calls: [{ id: 'x', function: { name: 'set_tldr', arguments: '{"tldr":"Short"}' } }] };

    test('two failed answers stop further asks; success resets the count', async function() {
        var chat = { id: 'c', title: 'T', messages: [] };
        var s = await setup(chat, { autoTldr: true }, function() { return {}; });
        await answers(s, chat, 4);
        assert.strictEqual(s.requests, 4, '2 answers x (request + bounded recovery)');
        chat = { id: 'c', title: 'T', messages: [] };
        // Answer 1 fails (2 requests), answer 2 succeeds, answers 3-4 fail, 5 is capped.
        s = await setup(chat, { autoTldr: true }, function(n) { return n === 3 ? tldr : {}; });
        await answers(s, chat, 5);
        assert.strictEqual(s.requests, 7);
    });

    test('provisional title is finalized at the cap', async function() {
        var chat = { id: 'c', title: 'Snippet', titleProvisional: true, messages: [] };
        var s = await setup(chat, { autoTitle: true }, function() { return {}; });
        await answers(s, chat, 1);
        assert.strictEqual(chat.titleProvisional, true);
        await answers(s, chat, 2);
        assert.strictEqual(s.requests, 4);
        assert.strictEqual(s.finalized.title, 'Snippet');
        assert.strictEqual(chat.titleProvisional, undefined);
    });

    test('aborts and stale targets are not failures', async function() {
        for (var mode of ['abort', 'stale']) {
            var chat = { id: 'c', title: 'T', messages: [] };
            var s = await setup(chat, { autoTldr: true }, function() {
                if (mode === 'abort') return { aborted: true };
                chat.messages[chat.messages.length - 1].content += '!';
                return {};
            });
            await answers(s, chat, 4);
            assert.strictEqual(s.requests, 4, mode);
        }
    });
});
