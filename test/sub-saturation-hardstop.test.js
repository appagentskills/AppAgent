// Context-limit notices and the sub-agent hard stop (app/030-agent-loop.js
// maybePushContextNotice / maybeSubSaturationHardStop; constants in
// core/097-sub-agent-registry.js; flag P4_SUB_SATURATION_HARDSTOP).
describe('context notices and sub-agent hard stop (app/030-agent-loop.js)', function() {
    var quiet = { log: function() {}, warn: function() {}, error: function() {}, info: function() {} };
    var M = null, config = null;
    async function load() {
        if (M) return M;
        config = await loadModules(['src/js/core/030-config.js'], { lenient: true, globals: { window: fakeWindow(), chrome: fakeChrome() } });
        var llm = await loadModules(['src/js/app/010-llm-streaming.js'], { lenient: true, globals: { window: fakeWindow(), chrome: fakeChrome(), console: quiet } });
        M = await loadModules(['src/js/app/030-agent-loop.js'], { lenient: true, globals: {
            window: fakeWindow(), chrome: fakeChrome(), committedContextUsage: config.committedContextUsage,
            estimateRequestTokens: llm.estimateRequestTokens, console: quiet
        } });
        return M;
    }
    function reset(m, opts) {
        opts = opts || {};
        var s = m.__scope;
        s.chatContextLimit = s.getAssumedContextTokens = function() { return opts.limit || 1000; };
        s.getP4Flag = function(n) { return n === 'P4_SUB_SATURATION_HARDSTOP' && opts.flag !== false; };
        s.SUBAGENT_HARDSTOP_PCT = 90;
        s.SUBAGENT_HARDSTOP_GRACE_TURNS = 1;
        s.saveChatsToStorage = function() {};
        s.reportCalls = [];
        s.rec = Object.assign({ state: 'running', last_assistant_text: 'found X' }, opts.rec || {});
        s.SubAgents = {
            report: function(args, ctx) { s.reportCalls.push({ args: args, ctx: ctx }); return opts.reportResult || { success: true }; },
            getByChatId: function() { return s.rec; }
        };
        return s;
    }
    function turn(tokens, text) { return { role: 'assistant', content: text || 'working', metrics: { input_tokens: tokens } }; }
    function mkChat(tokens, isSub) {
        return { id: 'sub1', isSubAgent: isSub !== false, messages: [{ role: 'user', content: 'task' }, turn(tokens)] };
    }
    function stops(chat) { return chat.messages.filter(function(r) { return r.role === 'context' && r._saturationHardStop; }); }
    function notices(chat) { return chat.messages.filter(function(r) { return r.role === 'context' && r._contextNotice; }); }

    test('tool results stay unchanged: nothing in the source writes a notice into them', async function() {
        var src = await loadFile('src/js/app/030-agent-loop.js');
        ['_context_notice', 'appendContextNotice', 'appendNoticeToContent'].forEach(function(s) {
            assert.strictEqual(src.indexOf(s), -1, s + ' is gone');
        });
        var m = await load(); reset(m);
        [true, false].forEach(function(isSub) {
            var chat = mkChat(650, isSub);
            chat.messages[1].tool_calls = [{ id: 't1', function: { name: 'x', arguments: '{}' } }];
            chat.messages.push({ role: 'tool', tool_call_id: 't1', _placeholder: true, content: '' });
            m.recordToolResult(chat, 't1', 'x', '{"success":true}');
            var before = JSON.stringify(chat.messages);
            assert.strictEqual(m.maybePushContextNotice(chat), 60);
            assert.strictEqual(chat.messages[2].content, '{"success":true}');
            assert.strictEqual(JSON.stringify(chat.messages.slice(0, 3)), before, 'earlier rows untouched');
            assert.strictEqual(chat.messages[3].role, 'context');
        });
    });
    test('each tier is sent once, when reached; the text says it is automatic and not from the user', async function() {
        var m = await load(); reset(m);
        [true, false].forEach(function(isSub) {
            var chat = mkChat(490, isSub), sent = [];
            [490, 500, 550, 600, 700, 890].forEach(function(n) {
                chat.messages.push(turn(n));
                sent.push(m.maybePushContextNotice(chat));
            });
            assert.deepStrictEqual(sent, [null, 50, null, 60, null, null]);
            chat.messages.push({ role: 'user', content: 'next question' });
            assert.strictEqual(m.maybePushContextNotice(chat), null, 'a new turn does not repeat it');
            notices(chat).forEach(function(r) {
                assert.ok(/Automatic message from the AppAgent app, not written by the user/.test(r.content), r.content);
                assert.strictEqual(/report_to_parent/.test(r.content), isSub);
                assert.strictEqual(/status "need_input"/.test(r.content), isSub);
                assert.strictEqual(/do not create a handoff\/handover document/.test(r.content), isSub);
            });
        });
    });
    test('100% tier: main chats get it; a jump past several tiers sends only the highest', async function() {
        var m = await load(); reset(m);
        var chat = mkChat(1000, false);
        assert.strictEqual(m.maybePushContextNotice(chat), 100);
        assert.strictEqual(m.maybePushContextNotice(chat), null);
        assert.strictEqual(notices(chat).length, 1);
    });
    test('a batch checkpoint re-arms the tiers; summary and hook turns defer the notice', async function() {
        var m = await load(); reset(m);
        var chat = mkChat(500, false);
        assert.strictEqual(m.maybePushContextNotice(chat), 50);
        chat.messages.push({ role: 'tool', tool_call_id: 'z', content: 'r', _batchSummary: 'sum' }, turn(500));
        assert.strictEqual(m.maybePushContextNotice(chat), 50);
        ['isSummaryRequest', 'isHookMessage'].forEach(function(k) {
            var c = mkChat(600, false); c.messages[0][k] = true;
            assert.strictEqual(m.maybePushContextNotice(c), null, k);
        });
    });
    test('89%: no hard stop; 90%: one mandatory row and no tier notice', async function() {
        var m = await load(); var s = reset(m);
        var under = mkChat(890);
        assert.strictEqual(m.maybeSubSaturationHardStop(under, 'sub1'), null);
        assert.strictEqual(stops(under).length, 0);
        var chat = mkChat(900);
        assert.strictEqual(m.maybeSubSaturationHardStop(chat, 'sub1'), 'injected');
        assert.strictEqual(m.maybePushContextNotice(chat), null);
        assert.strictEqual(m.maybeSubSaturationHardStop(chat, 'sub1'), null, 'no assistant turn yet');
        assert.strictEqual(stops(chat).length, 1);
        assert.strictEqual(notices(chat).length, 0);
        assert.ok(/Required/.test(stops(chat)[0].content) && /~90%/.test(stops(chat)[0].content) && /report_to_parent now, in this turn/.test(stops(chat)[0].content));
        assert.ok(/Automatic message from the AppAgent app/.test(stops(chat)[0].content));
        assert.strictEqual(s.reportCalls.length, 0);
    });
    test('flag off: no hard stop, tiers still apply at 90% and 100%', async function() {
        var m = await load(); var s = reset(m, { flag: false });
        var chat = mkChat(900);
        assert.strictEqual(m.maybeSubSaturationHardStop(chat, 'sub1'), null);
        assert.strictEqual(m.maybePushContextNotice(chat), 60);
        chat.messages.push(turn(1000));
        assert.strictEqual(m.maybePushContextNotice(chat), 100);
        assert.strictEqual(s.reportCalls.length, 0);
    });
    test('main chats never get the hard stop', async function() {
        var m = await load(); reset(m);
        var chat = mkChat(950, false);
        assert.strictEqual(m.maybeSubSaturationHardStop(chat, 'main1'), null);
        assert.strictEqual(stops(chat).length, 0);
        assert.strictEqual(m.maybePushContextNotice(chat), 60);
    });
    test('after one turn without a report the app reports: who stopped it, percent, unfinished, tasks, last message', async function() {
        var m = await load();
        var s = reset(m, { rec: { action_state: { tasks: [{ label: 'Read code', status: 'done' }, { label: 'Write fix', status: 'running' }] } } });
        var chat = mkChat(900);
        m.maybeSubSaturationHardStop(chat, 'sub1');
        chat.messages.push(turn(920));
        assert.strictEqual(m.maybeSubSaturationHardStop(chat, 'sub1'), 'reported');
        assert.strictEqual(s.reportCalls.length, 1);
        var call = s.reportCalls[0], sum = call.args.summary;
        assert.strictEqual(call.args.status, 'need_input');
        assert.deepStrictEqual(call.ctx, { chatId: 'sub1' });
        assert.deepStrictEqual(call.args.data, { auto_handoff: true, stopped_by_app: true, unfinished: true, context_pct: 92 });
        assert.ok(/The app stopped this sub-agent at ~92%/.test(sum), sum);
        assert.ok(/unfinished/.test(sum) && /fresh sub-agent/.test(sum), sum);
        assert.ok(sum.indexOf('- [done] Read code\n- [running] Write fix') > 0, sum);
        assert.ok(/found X$/.test(sum), sum);
    });
    test('parent message mid-run does not restart the grace turn', async function() {
        var m = await load(); var s = reset(m);
        var chat = mkChat(900);
        m.maybeSubSaturationHardStop(chat, 'sub1');
        chat.messages.push(turn(910), { role: 'user', content: 'also do Y', injected: true, midRun: true });
        assert.strictEqual(m.maybeSubSaturationHardStop(chat, 'sub1'), 'reported');
        assert.strictEqual(stops(chat).length, 1);
        assert.strictEqual(s.reportCalls.length, 1);
    });
    test('a sub woken later gets a fresh row, whether the wake row starts a run or joins a live one', async function() {
        var m = await load();
        [false, true].forEach(function(midRun) {
            var s = reset(m);
            var chat = mkChat(900);
            m.maybeSubSaturationHardStop(chat, 'sub1');
            chat.messages.push(turn(910));
            assert.strictEqual(m.maybeSubSaturationHardStop(chat, 'sub1'), 'reported');
            s.rec.last_report = { at: Date.now() };
            var wake = { role: 'user', content: 'new instructions', injected: true };
            if (midRun) wake.midRun = true;
            chat.messages.push(wake);
            assert.strictEqual(m.maybeSubSaturationHardStop(chat, 'sub1'), 'injected', 'midRun=' + midRun);
            assert.strictEqual(stops(chat).length, 2);
            assert.strictEqual(s.reportCalls.length, 1);
        });
    });
    test('guards: record not running or report rejected returns null', async function() {
        var m = await load();
        [{ rec: { state: 'sleeping' } }, { reportResult: { success: false, error: 'already settled' } }].forEach(function(o) {
            reset(m, o);
            var chat = mkChat(900);
            assert.strictEqual(m.maybeSubSaturationHardStop(chat, 'sub1'), 'injected');
            chat.messages.push(turn(910));
            assert.strictEqual(m.maybeSubSaturationHardStop(chat, 'sub1'), null);
        });
    });
    // Rows added since the last measured request (200,000-token window; 4 chars
    // are about 1 token, so result(10) is about 10,000 tokens = 5%).
    var BIG = { limit: 200000 };
    function result(kTokens) { return { role: 'tool', tool_call_id: 't', content: 'x'.repeat(kTokens * 4000) }; }
    test('85% plus 8 large results: the app reports at once and does not claim the sub was told', async function() {
        var m = await load(); var s = reset(m, BIG);
        var chat = mkChat(170000);
        for (var i = 0; i < 8; i++) chat.messages.push(result(10));
        assert.strictEqual(m.maybeSubSaturationHardStop(chat, 'sub1'), 'reported');
        assert.strictEqual(stops(chat).length, 0);
        assert.strictEqual(s.reportCalls.length, 1);
        var args = s.reportCalls[0].args;
        assert.strictEqual(args.status, 'need_input');
        assert.deepStrictEqual(args.data, { auto_handoff: true, stopped_by_app: true, unfinished: true, context_pct: 125 });
        assert.ok(/The app stopped this sub-agent at ~125%/.test(args.summary) && /context was full/.test(args.summary) && /before another model call/.test(args.summary), args.summary);
        assert.ok(!/told to report/.test(args.summary), args.summary);
        assert.ok(/found X$/.test(args.summary), args.summary);
    });
    test('88% plus a result that crosses 90%: mandatory row; 89% with nothing pending: nothing', async function() {
        var m = await load(); var s = reset(m, BIG);
        var chat = mkChat(176000);
        chat.messages.push(result(10));
        assert.strictEqual(m.maybeSubSaturationHardStop(chat, 'sub1'), 'injected');
        assert.ok(/~93%/.test(stops(chat)[0].content), stops(chat)[0].content);
        assert.strictEqual(s.reportCalls.length, 0);
        var under = mkChat(178000);
        assert.strictEqual(m.maybeSubSaturationHardStop(under, 'sub1'), null);
        assert.strictEqual(stops(under).length, 0);
    });
    test('a stop announced on an estimate completes when the next measured count is lower', async function() {
        var m = await load(); var s = reset(m, BIG);
        var chat = mkChat(176000);
        chat.messages.push(result(10));
        assert.strictEqual(m.maybeSubSaturationHardStop(chat, 'sub1'), 'injected');
        chat.messages.push(turn(168000));
        assert.strictEqual(m.maybeSubSaturationHardStop(chat, 'sub1'), 'reported');
        assert.strictEqual(s.reportCalls[0].args.data.context_pct, 93, 'the percentage it was stopped at');
        assert.ok(/told to report and did not/.test(s.reportCalls[0].args.summary));
    });
    test('pending rows: images are flat, unsent, checkpointed and aggregate rows add nothing', async function() {
        var m = await load(); reset(m, BIG);
        var data = 'data:image/png;base64,' + 'A'.repeat(4000000);
        function pct(rows) { var c = mkChat(100000); c.messages = c.messages.concat(rows); return m.chatContextPct(c); }
        assert.strictEqual(pct([]), 50);
        assert.strictEqual(pct([result(10)]), 55);
        assert.strictEqual(pct([{ role: 'tool', tool_call_id: 't', content: { a: 'x'.repeat(40000) } }]), 55, 'object result');
        assert.strictEqual(pct([{ role: 'screenshot', base64: data }, { role: 'pdf', base64: data }]), 51);
        assert.strictEqual(pct([{ role: 'user', content: [{ type: 'image_url', image_url: { url: data } }] }]), 51, 'image part');
        assert.strictEqual(pct([{ role: 'file', name: 'a.csv', content: 'x'.repeat(400000) }]), 50);
        ['sub_report', 'prompt_user', 'approval'].forEach(function(role) {
            assert.strictEqual(pct([{ role: role, content: 'x'.repeat(400000) }]), 50, role);
        });
        assert.strictEqual(pct([result(50), Object.assign(result(50), { _batchSummary: 'sum' })]), 50, 'checkpoint');
        assert.strictEqual(pct([result(10), { role: 'assistant', content: 'x'.repeat(400000), metrics: { isAggregate: true, input_tokens: 900000 } }]), 55, 'aggregate');
    });
    // Real helpers: user/context text over the cache limit is sent as a stub.
    async function withCacheHelpers(m) {
        var s = m.__scope;
        var chats = { sub1: { id: 'sub1', messages: [] } };
        var cache = await loadModules(['src/js/core/100-cached-results.js'], { lenient: true, globals: { window: fakeWindow(), chrome: fakeChrome(), chats: chats, cacheTokenLimit: 4000, console: quiet } });
        var api = await loadModules(['src/js/app/020-api-messages.js'], { lenient: true, globals: { window: fakeWindow(), chrome: fakeChrome(), getCacheCharLimit: cache.getCacheCharLimit, console: quiet } });
        assert.strictEqual(cache.getCacheCharLimit(), 16000);
        s.getCacheCharLimit = cache.getCacheCharLimit;
        s._isInjectedSubNoticeRow = api._isInjectedSubNoticeRow;
        return cache;
    }
    test('45% plus a long unsent wake message: no stop, only the stub is counted', async function() {
        var m = await load(); var s = reset(m, BIG);
        var cache = await withCacheHelpers(m);
        var text = 'w'.repeat(480000);
        assert.ok(cache.processUserMessageForCache('sub1', text).apiContent.length < 2000, 'the real stub is short');
        ['user', 'context'].forEach(function(role) {
            var chat = mkChat(90000);
            chat.messages.push({ role: role, content: text, injected: true });
            assert.strictEqual(m.maybeSubSaturationHardStop(chat, 'sub1'), null, role);
            assert.strictEqual(m.chatContextPct(chat), 45, role);
            assert.strictEqual(stops(chat).length, 0);
        });
        assert.strictEqual(s.reportCalls.length, 0);
    });
    test('long mid-run rows: a parent message counts as a stub, a sub-agent notice (sent in full) counts in full', async function() {
        var m = await load(); var s = reset(m, BIG);
        await withCacheHelpers(m);
        var chat = mkChat(90000);
        chat.messages.push({ role: 'user', content: '[1 message(s) from parent / inbox]\n' + 'p'.repeat(480000), injected: true, midRun: true });
        assert.strictEqual(m.maybeSubSaturationHardStop(chat, 'sub1'), null);
        assert.strictEqual(m.chatContextPct(chat), 45);
        var notice = 'n'.repeat(480000);
        var full = mkChat(90000);
        full.messages.push({ role: 'user', content: notice, injected: true, midRun: true, subNotices: [{ text: notice }] });
        assert.strictEqual(m.maybeSubSaturationHardStop(full, 'sub1'), 'reported');
        assert.strictEqual(s.reportCalls[0].args.data.context_pct, 105);
    });
    test('a message at the cache limit counts in full, one character more counts as a stub', async function() {
        var m = await load(); reset(m, BIG);
        await withCacheHelpers(m);
        function pct(n) { var c = mkChat(176000); c.messages.push({ role: 'user', content: 'x'.repeat(n), injected: true }); return m.chatContextPct(c); }
        assert.strictEqual(pct(15999), 90);
        assert.strictEqual(pct(16000), 90);
        assert.strictEqual(pct(16001), 88);
    });
    test('large tool results next to a long wake message still stop the sub at 90% and at 100%', async function() {
        var m = await load(); var s = reset(m, BIG);
        await withCacheHelpers(m);
        var wake = { role: 'user', content: 'w'.repeat(480000), injected: true, midRun: true };
        var at90 = mkChat(160000);
        at90.messages.push(result(22), wake);
        assert.strictEqual(m.maybeSubSaturationHardStop(at90, 'sub1'), 'injected');
        assert.strictEqual(s.reportCalls.length, 0);
        var at100 = mkChat(160000);
        at100.messages.push(result(45), wake);
        assert.strictEqual(m.maybeSubSaturationHardStop(at100, 'sub1'), 'reported');
    });
    test('pending results also count towards the notices; the meter does not change', async function() {
        var m = await load(); reset(m, BIG);
        [true, false].forEach(function(isSub) {
            var chat = mkChat(90000, isSub);
            chat.messages.push(result(15));
            assert.strictEqual(m.maybePushContextNotice(chat), 50);
            assert.strictEqual(config.committedContextUsage(chat).tokens, 90000);
        });
    });
    test('at 100%, falls back to the mandatory row when the report cannot be made; flag off does nothing', async function() {
        var m = await load();
        [{ rec: { state: 'sleeping' } }, { reportResult: { success: false, error: 'already settled' } }].forEach(function(o) {
            reset(m, Object.assign({}, BIG, o));
            var chat = mkChat(210000);
            assert.strictEqual(m.maybeSubSaturationHardStop(chat, 'sub1'), 'injected');
            assert.strictEqual(stops(chat).length, 1);
        });
        var s = reset(m, { limit: 200000, flag: false });
        var off = mkChat(210000);
        assert.strictEqual(m.maybeSubSaturationHardStop(off, 'sub1'), null);
        assert.strictEqual(s.reportCalls.length + stops(off).length, 0);
    });
    test('loop wiring: hard stop, break on reported, then the tier notice, then the assistant row', async function() {
        var src = await loadFile('src/js/app/030-agent-loop.js');
        var iStop = src.indexOf("maybeSubSaturationHardStop(chat, streamingChatId) === 'reported'");
        var iTier = src.indexOf('        maybePushContextNotice(chat);');
        var iAssistant = src.indexOf('var assistantMsg = {');
        assert.ok(iStop > 0 && iTier > iStop && iAssistant > iTier);
        assert.ok(/saveChatsToStorage\(\);\s*break;/.test(src.slice(iStop, iTier)));
    });

    // Real registry + real helper: the automatic report goes through the normal
    // report path and wakes the parent.
    async function realSetup() {
        var m = await load(); reset(m);
        var chats = { root: { id: 'root', messages: [{ role: 'user', content: 'go' }] } };
        var g = {
            self: {}, window: fakeWindow(), chrome: fakeChrome(), Platform: { isWorker: true },
            chats: chats, pausedChats: {}, runningChatIds: {}, pendingInjectionsByChatId: {},
            isChatPaused: function() { return false; }, runAgent: function() { return Promise.resolve(); },
            saveChatsToStorage: function() { return Promise.resolve(); }, openDatabase: function() { return new Promise(function() {}); },
            maybeSubSaturationHardStop: m.maybeSubSaturationHardStop, console: quiet
        };
        var r = await loadModules(['src/js/core/095-handle-registry.js', 'src/js/core/097-sub-agent-registry.js'], { lenient: true, globals: g });
        assert.strictEqual(r.SUBAGENT_HARDSTOP_PCT, 90);
        assert.strictEqual(r.SUBAGENT_HARDSTOP_GRACE_TURNS, 1);
        r.spawnSubAgent({ name: 'worker', instructions: 'do it' }, { chatId: 'root' });
        var rec = r._subAgents[Object.keys(r._subAgents)[0]];
        rec.state = 'running';
        m.__scope.SubAgents = { report: r.reportToParent, getByChatId: function() { return rec; } };
        return { m: m, r: r, rec: rec, chats: chats, sub: chats[rec.chat_id] };
    }
    function parentText(e) { return JSON.stringify(e.chats.root.messages); }
    test('real registry: the report parks the sub, respects the cap and reaches the parent', async function() {
        var e = await realSetup();
        e.rec.last_assistant_text = 'z'.repeat(9000);
        e.sub.messages.push(turn(900));
        assert.strictEqual(e.m.maybeSubSaturationHardStop(e.sub, e.rec.chat_id), 'injected');
        e.sub.messages.push(turn(910));
        assert.strictEqual(e.m.maybeSubSaturationHardStop(e.sub, e.rec.chat_id), 'reported');
        assert.strictEqual(e.rec.state, 'sleeping');
        assert.strictEqual(e.rec.last_report.status, 'need_input');
        assert.ok(new TextEncoder().encode(e.rec.last_report.summary).length <= 4096);
        assert.ok(/^\*\*The app stopped this sub-agent at ~91%/.test(e.rec.last_report.summary));
        var woke = e.chats.root.messages.some(function(x) { return x.role === 'user' && /The app stopped this sub-agent at ~91%/.test(x.content); });
        assert.ok(woke, 'parent got a model-visible notice: ' + parentText(e).slice(0, 600));
    });
    test('real registry: a plain-text ending after the stop row is reported as stopped, not done', async function() {
        var e = await realSetup();
        e.sub.messages.push(turn(900));
        e.m.maybeSubSaturationHardStop(e.sub, e.rec.chat_id);
        e.sub.messages.push(turn(910, 'I am done talking'));
        e.rec.last_assistant_text = 'I am done talking';
        e.r.onSubAgentRunFinished(e.rec.chat_id, { reason: 'completed' });
        assert.strictEqual(e.rec.last_report.status, 'need_input');
        assert.ok(/The app stopped this sub-agent/.test(e.rec.last_report.summary) && /I am done talking$/.test(e.rec.last_report.summary));
        assert.strictEqual(e.rec.state, 'sleeping');
    });
    test('real registry: a sub that finishes past 90% without having been told is still done', async function() {
        var e = await realSetup();
        e.sub.messages.push(turn(920, 'All finished'));
        e.r.onSubAgentRunFinished(e.rec.chat_id, { reason: 'completed' });
        assert.strictEqual(e.rec.last_report.status, 'done');
        assert.ok(!e.sub.messages.some(function(x) { return x._saturationHardStop; }), 'no stop row after the run ended');
    });
    test('real registry: a sub woken at 100% or more reports once and is not queued again', async function() {
        var e = await realSetup();
        e.m.__scope.chatContextLimit = function() { return 200000; };
        e.sub.messages.push(turn(210000));
        assert.strictEqual(e.m.maybeSubSaturationHardStop(e.sub, e.rec.chat_id), 'reported');
        e.r.onSubAgentRunFinished(e.rec.chat_id, { reason: 'completed' });
        assert.strictEqual(e.rec.state, 'sleeping');
        var reports = 0, real = e.m.__scope.SubAgents.report;
        e.m.__scope.SubAgents.report = function(a, c) { reports++; return real(a, c); };
        var woke = e.r.wakeSubAgent({ agent_id: e.rec.agent_id, instruction: 'carry on' }, { chatId: 'root' });
        assert.ok(woke && woke.success !== false, JSON.stringify(woke));
        e.rec.state = 'running';
        assert.strictEqual(e.sub.messages[e.sub.messages.length - 1].role, 'user', 'the wake message is unanswered');
        assert.strictEqual(e.m.maybeSubSaturationHardStop(e.sub, e.rec.chat_id), 'reported');
        var queue = JSON.stringify(e.r._subPool.queue);
        e.r.onSubAgentRunFinished(e.rec.chat_id, { reason: 'completed' });
        assert.strictEqual(reports, 1);
        assert.strictEqual(e.rec.state, 'sleeping');
        assert.strictEqual(e.rec.last_report.status, 'need_input');
        assert.ok(/before another model call/.test(e.rec.last_report.summary), e.rec.last_report.summary);
        assert.strictEqual(JSON.stringify(e.r._subPool.queue), queue, 'not queued again');
        assert.strictEqual(stops(e.sub).length, 0);
    });
    // Retry, Continue and a user message call runAgent directly, so the record
    // of a crashed sub stays 'errored' while its new run is live.
    test('real registry: a crashed sub that was retried is stopped and the parent is told, at 90% and at 100%', async function() {
        for (var full = 0; full < 2; full++) {
            var e = await realSetup();
            e.r._markErrored(e.rec.agent_id, 'invalid request');
            assert.strictEqual(e.rec.state, 'errored');
            e.rec.last_report.at -= 1000; // the crash is older than the retried run
            if (full) {
                e.sub.messages.push(turn(1050));
            } else {
                e.sub.messages.push(turn(950));
                assert.strictEqual(e.m.maybeSubSaturationHardStop(e.sub, e.rec.chat_id), 'injected');
                e.sub.messages.push(turn(960));
            }
            assert.strictEqual(e.m.maybeSubSaturationHardStop(e.sub, e.rec.chat_id), 'reported');
            assert.strictEqual(e.rec.state, 'sleeping');
            assert.strictEqual(e.rec.last_report.status, 'need_input');
            assert.ok(/The app stopped this sub-agent/.test(parentText(e)), parentText(e).slice(0, 600));
        }
    });
    test('real registry: a stopped sub is never revived by the hard stop', async function() {
        var e = await realSetup();
        e.rec.state = 'stopped';
        e.sub.messages.push(turn(1050));
        assert.strictEqual(e.m.maybeSubSaturationHardStop(e.sub, e.rec.chat_id), 'injected');
        e.sub.messages.push(turn(1060));
        assert.strictEqual(e.m.maybeSubSaturationHardStop(e.sub, e.rec.chat_id), null);
        assert.strictEqual(e.rec.state, 'stopped');
    });
    test('sub-agent prompt: context-limit messages are separate messages and must be followed', async function() {
        var src = await loadFile('src/js/core/097-sub-agent-registry.js');
        assert.ok(/sends context-limit messages as separate messages in this chat, never inside tool results/.test(src));
    });
});
