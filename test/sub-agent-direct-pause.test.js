// The user pauses a sub-agent itself (not its parent): the run is unfinished,
// so no report is made and the parent's handle stays pending until the real one
// (core/097 onSubAgentRunFinished; Resume: worker/130 _swRunAgentStart).
describe('sub-agent paused directly (core/097, worker/130)', function() {
    var quiet = { log: function() {}, warn: function() {}, error: function() {}, info: function() {} };
    var PAUSED = { reason: 'paused', paused: true };
    function tick() { return new Promise(function(r) { setTimeout(r, 20); }); }

    async function setup(opts) {
        var chats = { root: { id: 'root', messages: [{ role: 'user', content: 'go' }] } };
        var pausedChats = {}, running = {}, starts = [];
        var g = {
            self: {}, window: fakeWindow(), chrome: fakeChrome(), Platform: { isWorker: true },
            chats: chats, pausedChats: pausedChats, runningChatIds: running, pendingInjectionsByChatId: {},
            isChatPaused: function(id) { return pausedChats[id] === true; },
            runAgent: function(id) { if (!running[id]) { running[id] = true; starts.push(id); } return Promise.resolve(); },
            saveChatsToStorage: function() { return Promise.resolve(); }, openDatabase: function() { return new Promise(function() {}); },
            console: quiet
        };
        var r = await loadModules(['src/js/core/095-handle-registry.js', 'src/js/core/097-sub-agent-registry.js'], { lenient: true, globals: g });
        r.spawnSubAgent(Object.assign({ name: 'worker', instructions: 'do it' }, opts || {}), { chatId: 'root' });
        var rec = r._subAgents[Object.keys(r._subAgents)[0]];
        await tick();
        var id = rec.chat_id;
        assert.strictEqual(starts.length, 1, 'the pool started the sub');
        chats[id].messages.push({ role: 'assistant', content: 'half way' });
        return {
            r: r, rec: rec, id: id, chats: chats, g: g, running: running, starts: starts,
            setPaused: function(v) { chats[id].pausedByUser = v; if (v) pausedChats[id] = true; else delete pausedChats[id]; },
            endLoop: function(ctx) { delete running[id]; r.onSubAgentRunFinished(id, ctx); },
            handle: function() { return r.Handles.list('root').filter(function(h) { return h.handle_id === rec.spawn_handle_id || h.id === rec.spawn_handle_id; })[0]; },
            settled: function() { return !r._spawnDeferreds[rec.spawn_handle_id]; },
            cards: function() { return chats.root.messages.filter(function(m) { return m.role === 'sub_report'; }).map(function(m) { return m.report.status; }); },
            notices: function() { return chats.root.messages.filter(function(m) { return /paused by the user/.test(String(m.content)); }).length; }
        };
    }
    async function bridge(e) {
        assert.ok(e.r.SubAgents && e.r.SubAgents.claimSlotForDirectRun && e.r.SubAgents.releaseSlot, 'public pool API');
        return loadModules(['src/js/worker/130-port-bridge.js'], { lenient: true, globals: Object.assign({}, e.g, { SubAgents: e.r.SubAgents }) });
    }
    function assertPaused(e) {
        assert.strictEqual(e.settled(), false, 'handle still pending');
        assert.ok(!e.rec.last_report, 'no report was made');
        assert.strictEqual(e.rec.state, 'running');
        assert.ok(!e.r._subPool.running[e.rec.agent_id], 'slot released');
        assert.strictEqual(e.r._subPool.queue.indexOf(e.rec.agent_id), -1, 'not queued');
        assert.strictEqual(e.notices(), 1, 'parent told once');
        assert.strictEqual(e.starts.filter(function(x) { return x === 'root'; }).length, 0, 'idle parent not started');
    }

    [true, false].forEach(function(auto) {
        test('pause makes no report and keeps the handle pending (auto_report ' + auto + ')', async function() {
            var e = await setup({ auto_report: auto });
            e.setPaused(true);
            e.endLoop(PAUSED);
            await tick();
            assertPaused(e);
            assert.deepStrictEqual(e.cards(), ['running'], 'one card, not terminal');
        });
    });
    test('pause with an unanswered user row stays paused instead of being queued again', async function() {
        var e = await setup();
        e.chats[e.id].messages.push({ role: 'user', content: 'more' });
        e.setPaused(true);
        e.endLoop(PAUSED);
        await tick();
        assertPaused(e);
        assert.strictEqual(e.starts.length, 1);
        assert.strictEqual(e.g.pausedChats[e.id], true);
    });
    test('resume counts against the pool, starts once, and the real report settles the handle', async function() {
        var e = await setup();
        e.setPaused(true);
        e.endLoop(PAUSED);
        var b = await bridge(e);
        e.setPaused(false);
        e.r._subPool.queue.push(e.rec.agent_id); // a wake queued it as well
        b._swRunAgentStart(e.id, true);
        assert.ok(e.r._subPool.running[e.rec.agent_id], 'slot claimed');
        b._swRunAgentStart(e.id, true);
        await tick();
        assert.strictEqual(e.starts.length, 2, 'one start for the resume');
        assert.strictEqual(e.r._subPool.queue.length, 0);
        assert.strictEqual(e.settled(), false);
        e.r.reportToParent({ status: 'done', summary: 'real result' }, { chatId: e.id });
        assert.strictEqual(e.settled(), true);
        assert.strictEqual(e.rec.last_report.summary, 'real result');
        e.endLoop({ reason: 'completed', paused: false });
        assert.ok(!e.r._subPool.running[e.rec.agent_id], 'slot released at the end');
        assert.strictEqual(e.rec.last_report.summary, 'real result');
    });
    test('a run that does not start gives its slot back; a parked sub or other chat claims none', async function() {
        var e = await setup();
        e.setPaused(true);
        e.endLoop(PAUSED);
        e.setPaused(false);
        e.g.runAgent = function() { return Promise.resolve(); };
        var b = await bridge(e);
        b._swRunAgentStart(e.id, true);
        assert.ok(!e.r._subPool.running[e.rec.agent_id]);
        assert.strictEqual(e.r.claimSlotForDirectRun('root'), null);
        e.rec.state = 'sleeping';
        assert.strictEqual(e.r.claimSlotForDirectRun(e.id), null);
    });
    test('resume before the old loop has ended continues through the pool once', async function() {
        var e = await setup();
        e.setPaused(true);
        e.setPaused(false);
        e.endLoop(PAUSED);
        await tick();
        assert.strictEqual(e.settled(), false);
        assert.ok(!e.rec.last_report);
        assert.strictEqual(e.starts.length, 2);
        assert.ok(e.r._subPool.running[e.rec.agent_id]);
        assert.strictEqual(e.notices(), 0);
    });
    test('a message to a paused sub is kept, starts nothing until Resume, and does not block the queue', async function() {
        var e = await setup();
        e.setPaused(true);
        e.endLoop(PAUSED);
        ['first extra', 'second extra'].forEach(function(t) {
            assert.strictEqual(e.r.agentMessage({ to: e.rec.agent_id, content: t }, { chatId: 'root' }).success, true);
        });
        await tick();
        assert.strictEqual(e.starts.length, 1, 'not started while paused');
        assert.strictEqual(e.notices(), 1, 'no further notice');
        assert.ok(!e.r._subPool.running[e.rec.agent_id], 'no slot held');
        assert.strictEqual(e.r._subPool.queue.filter(function(a) { return a === e.rec.agent_id; }).length, 1, 'entry kept once');
        e.r.spawnSubAgent({ name: 'other', instructions: 'do that' }, { chatId: 'root' });
        await tick();
        assert.strictEqual(e.starts.length, 2, 'a later sub starts past the paused one');
        assert.notStrictEqual(e.starts[1], e.id);
        var b = await bridge(e);
        e.setPaused(false);
        b._swRunAgentStart(e.id, true);
        e.r._drainPool();
        await tick();
        assert.strictEqual(e.starts.filter(function(x) { return x === e.id; }).length, 2, 'Resume starts it once');
        assert.strictEqual(e.r._subPool.queue.length, 0);
        var text = e.chats[e.id].messages.map(function(m) { return String(m.content); }).join('\n');
        assert.ok(/first extra/.test(text) && /second extra/.test(text), 'both messages are in the transcript');
        assert.strictEqual(e.settled(), false);
    });
    test('stop while paused settles the handle as cancelled', async function() {
        var e = await setup();
        e.setPaused(true);
        e.endLoop(PAUSED);
        var got = null;
        e.r._spawnDeferreds[e.rec.spawn_handle_id].promise.then(function(v) { got = v; });
        var res = e.r.stopSubAgent({ agent_id: e.rec.agent_id }, { chatId: 'root' });
        await tick();
        assert.strictEqual(res.status, 'stopped');
        assert.strictEqual(e.settled(), true);
        assert.ok(got, 'handle promise resolved');
        assert.strictEqual(got.status, 'cancelled');
        assert.deepStrictEqual(e.cards(), ['cancelled'], 'one card, cancelled');
    });
    test('normal finish still reports done, a crash still reports error', async function() {
        var e = await setup();
        e.endLoop({ reason: 'completed', paused: false });
        assert.strictEqual(e.rec.last_report.status, 'done');
        assert.strictEqual(e.settled(), true);
        var c = await setup();
        c.endLoop({ reason: 'errored', error: new Error('bad request'), paused: false });
        assert.strictEqual(c.rec.last_report.status, 'error');
        assert.strictEqual(c.settled(), true);
    });
    test('a pause flag without the user marker (parking) is not taken for a user pause', async function() {
        var e = await setup();
        e.g.pausedChats[e.id] = true;
        e.endLoop(PAUSED);
        assert.strictEqual(e.settled(), true);
        assert.strictEqual(e.notices(), 0);
    });
});
