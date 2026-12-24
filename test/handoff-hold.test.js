// HANDOFF-HOLD: sub-agent notices that arrive while a chat is being handed over
// to a new chat are held, then delivered once: in the new chat after the link,
// or in the old chat 30 s after a failed handoff.
// Real core/070 + 082 + 095 + 097 in one scope with the hold helpers
// (tools/020) and the lineage / watch functions (worker/130) cut from source.
// Stubs: clock, timers, IDB, chrome and runAgent.
var T = { tags: ['unit'], timeout: 8000 };
var HOLD_DISABLED = false; // true: isHandoffHold always false (shows which tests need the hold)
var quiet = { log: function() {}, warn: function() {}, error: function() {}, info: function() {} };
var FILES = ['src/js/core/025-i18n.js', 'src/js/core/070-permissions.js', 'src/js/core/082-split-view.js',
    'src/js/core/095-handle-registry.js', 'src/js/core/097-sub-agent-registry.js'];
function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }

function cut(src, name) {
    var mm = new RegExp('\\n(async )?function ' + name + '\\(').exec(src);
    if (!mm) throw new Error('function not found: ' + name);
    var start = mm.index + 1;
    return src.slice(start, src.indexOf('\n}\n', start) + 2) + '\n';
}
function holdSource(src020) {
    var a = src020.indexOf('function _isHandoffTurnChat('), b = src020.indexOf('function executeContinueInNewChat(');
    if (a < 0 || b < a) throw new Error('hold helpers not found in tools/020');
    var s = src020.slice(a, b);
    if (!HOLD_DISABLED) return s;
    var head = 'function isHandoffHold(chat) {';
    if (s.indexOf(head) < 0) throw new Error('isHandoffHold not found');
    return s.replace(head, head + ' return false;');
}

// Pending-wake IDB fake on microtasks (no throttled timers); other stores are sinks.
function fakeDb() {
    var data = {};
    function req(fn) { var r = {}; Promise.resolve().then(function() { r.result = fn(); if (r.onsuccess) r.onsuccess({ target: r }); }); return r; }
    var wakes = {
        get: function(k) { return req(function() { return clone(data[k]); }); },
        put: function(v) { return req(function() { data[v.parentChatId] = clone(v); }); },
        delete: function(k) { return req(function() { delete data[k]; }); },
        getAll: function() { return req(function() { return Object.keys(data).map(function(k) { return clone(data[k]); }); }); }
    };
    var sink = new Proxy({}, { get: function(t, p) { return p === 'then' ? undefined : function() { return req(function() {}); }; } });
    var idb = { transaction: function() { return { objectStore: function(n) { return n === 'pending_wakes' ? wakes : sink; } }; } };
    return { data: data, open: function() { return Promise.resolve(idb); } };
}
function tick() {
    return new Promise(function(r) {
        var ch = new MessageChannel();
        ch.port1.onmessage = function() { ch.port1.close(); r(); };
        ch.port2.postMessage(0);
    });
}
async function settle() { for (var i = 0; i < 12; i++) await tick(); }

function handoffRows() {
    return [{ role: 'user', content: 'work' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'summarise', isSummaryRequest: true }];
}
async function load() {
    var env = { now: 1800000000000, running: {}, pend: {}, runs: [], gate: [], marks: [], db: fakeDb(),
        chats: { A: { id: 'A', messages: handoffRows() }, B: { id: 'B', messages: [] } } };
    class FakeDate extends Date {
        constructor() { if (arguments.length) super(...arguments); else super(env.now); }
        static now() { return env.now; }
    }
    var srcs = [];
    for (var i = 0; i < FILES.length; i++) srcs.push(await loadFile(FILES[i]));
    var src130 = await loadFile('src/js/worker/130-port-bridge.js');
    srcs.push(holdSource(await loadFile('src/js/tools/020-tool-execution.js')));
    srcs.push(['_swCopyLineageGrants', '_swContinueChatLineage', '_swRunAgentAfterWatch'].map(function(n) { return cut(src130, n); }).join(''));
    env.m = evalModules(srcs, FILES.concat(['hold-020', 'sw-130']), { lenient: true, globals: {
        self: {}, window: fakeWindow(), chrome: fakeChrome(), Platform: { isWorker: true }, console: quiet, Date: FakeDate,
        chats: env.chats, pausedChats: {}, runningChatIds: env.running, pendingInjectionsByChatId: env.pend,
        isChatPaused: function() { return false; },
        // A run takes the queued entry (as flushPendingInjection does) and answers.
        runAgent: function(id) {
            env.runs.push(id);
            var e = env.pend[id];
            if (e && e.text) env.chats[id].messages.push({ role: 'user', content: e.text, injected: true });
            delete env.pend[id];
            env.chats[id].messages.push({ role: 'assistant', content: 'read' });
            return Promise.resolve();
        },
        saveChatsToStorage: function() { return Promise.resolve(); },
        openDatabase: env.db.open, pendingWakesStoreName: 'pending_wakes', releaseIdleDbConnection: function() {},
        setTimeout: function() { return 1; }, clearTimeout: function() {},
        sessionPermissions: {}, parkedToolCallsByChatId: {}, _swPermsDirty: {}, persistSessionPermissionsInWorker: function() {}, _swPanelPorts: new Set(),
        markCheckpointResume: function(id) { env.marks.push(id); },
        _swRunAgentAfterGate: function(id) { env.gate.push(id); }
    } });
    env.m = await env.m;
    return env;
}
function sub(env, id, parent) {
    var h = env.m.Handles.start(parent, 'spawn_sub_agent', {}, id, function() { return new Promise(function() {}); });
    var r = { agent_id: id, chat_id: 'c_' + id, name: 'Worker', state: 'running', depth: 1, parent_agent_id: null, spawn_handle_id: h.handleId,
        parent_chat_id: parent, root_chat_id: parent, created_at: env.now, last_activity_at: env.now };
    env.m._subAgents[id] = r;
    env.chats[r.chat_id] = { id: r.chat_id, isSubAgent: true, subAgentId: id, parentChatId: parent, messages: [] };
    return r;
}
function report(env, rec, text) { return env.m._wakeParentOnReport(rec, { status: 'done', summary: text }, {}); }
function endRun(env) { delete env.running.A; env.m._noteHandoffRunEnd('A', env.chats.A); }
function rows(env, id, needle) {
    return env.chats[id].messages.filter(function(x) { return x.role === 'user' && String(x.content).indexOf(needle) !== -1; }).length;
}
function durable(env, id, needle) {
    return ((env.db.data[id] || {}).notices || []).filter(function(n) { return String(n.text).indexOf(needle) !== -1; }).length;
}
function assertHeld(env, needle) {
    assert.deepStrictEqual(env.runs, [], 'no run started');
    assert.strictEqual(rows(env, 'A', needle), 0, 'no model row in the old chat');
    assert.ok(env.pend.A && env.pend.A.text.indexOf(needle) !== -1, 'queued in memory');
    assert.strictEqual(durable(env, 'A', needle), 1, 'saved durably');
}

describe('handoff hold: helpers', function() {
    test('hold covers the run and the 30 s after it, strictly', async function() {
        var env = await load(), A = env.chats.A, H = env.m.isHandoffHold;
        assert.strictEqual(H(A), false, 'no run seen yet');
        env.running.A = true;
        assert.strictEqual(H(A), true, 'running');
        endRun(env);
        assert.strictEqual(H(A), true, 'just ended');
        env.now += 29999;
        assert.strictEqual(H(A), true, '29999 ms');
        env.now += 1;
        assert.strictEqual(H(A), false, '30000 ms');
    }, T);

    test('never holds ordinary, sub-agent, child or already continued chats', async function() {
        var env = await load(), H = env.m.isHandoffHold;
        env.running.A = true;
        assert.strictEqual(H(env.chats.A), true, 'control');
        [{ isSubAgent: true }, { parentChatId: 'P' }, { continuedTo: 'B' }, { messages: [{ role: 'user', content: 'hi' }] }, { messages: undefined }].forEach(function(x) {
            assert.strictEqual(H(Object.assign({}, env.chats.A, x)), false, JSON.stringify(x));
        });
        assert.strictEqual(H(null), false);
    }, T);

    test('entries with user text, send ids or images are never held', async function() {
        var env = await load(), A = env.chats.A, E = env.m._isHeldHandoffEntry;
        env.running.A = true;
        assert.strictEqual(E(A, { text: 'n' }), true, 'pure notice');
        assert.strictEqual(E(A, { text: 'n', sendIds: [], images: [] }), true, 'empty lists');
        assert.strictEqual(E(A, { text: 'n', hasUserText: true }), false);
        assert.strictEqual(E(A, { text: 'n', sendIds: ['s'] }), false);
        assert.strictEqual(E(A, { text: null, images: ['i'] }), false);
        assert.strictEqual(E(A, undefined), false);
    }, T);

    test('mid-run and hook rows keep the hold; an idle injected row ends it', async function() {
        var env = await load(), A = env.chats.A;
        env.running.A = true;
        A.messages.push({ role: 'user', content: 'x', injected: true, midRun: true }, { role: 'user', content: 'h', isHookMessage: true });
        assert.strictEqual(env.m.isHandoffHold(A), true);
        A.messages.push({ role: 'user', content: 'y', injected: true });
        assert.strictEqual(env.m.isHandoffHold(A), false);
    }, T);

    test('the end of a later ordinary run clears the recorded handoff end', async function() {
        var env = await load(), A = env.chats.A;
        endRun(env);
        assert.ok(env.m._handoffRunEndedAt.A, 'recorded');
        A.messages.push({ role: 'user', content: 'next' });
        env.m._noteHandoffRunEnd('A', A);
        assert.strictEqual(env.m._handoffRunEndedAt.A, undefined);
    }, T);
});

describe('handoff hold: sub-agent notices', function() {
    test('report after the run ended is queued and saved, no run', async function() {
        var env = await load(), w = sub(env, 'w', 'A');
        endRun(env);
        assert.strictEqual(report(env, w, 'REPORT-1'), true);
        await settle();
        assertHeld(env, 'REPORT-1');
    }, T);

    test('a stale awaiter does not drop the report once the run has ended', async function() {
        var env = await load(), w = sub(env, 'w', 'A');
        endRun(env);
        env.m._wakeParentOnReport(w, { status: 'done', summary: 'REPORT-1' }, { hadAwaiters: true });
        await settle();
        assertHeld(env, 'REPORT-1');
    }, T);

    test('lifecycle notice after the run ended is queued and saved, no row', async function() {
        var env = await load(), w = sub(env, 'w', 'A');
        endRun(env);
        assert.strictEqual(env.m._notifySubLifecycle(w, 'LIFE-1'), true);
        await settle();
        assertHeld(env, 'LIFE-1');
    }, T);

    test('agent_message after the run ended is queued and saved, no wake timer', async function() {
        var env = await load();
        sub(env, 'w', 'A');
        endRun(env);
        var res = env.m.agentMessage({ to: 'parent', content: 'MSG-1' }, { chatId: 'c_w' });
        assert.strictEqual(res.success, true, JSON.stringify(res));
        await settle();
        assertHeld(env, 'MSG-1');
        assert.strictEqual(env.m._amDebounceTimers.A, undefined, 'no debounced wake');
    }, T);

    test('ordinary idle chat: a report still adds one row and starts one run', async function() {
        var env = await load(), w = sub(env, 'w', 'A');
        env.chats.A.messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }];
        endRun(env);
        report(env, w, 'REPORT-1');
        await settle();
        assert.deepStrictEqual(env.runs, ['A']);
        assert.strictEqual(rows(env, 'A', 'REPORT-1'), 1);
    }, T);
});

describe('handoff hold: delivery', function() {
    async function linkAndCheck(env) {
        var r = await env.m._swContinueChatLineage('A', 'B');
        assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
        assert.strictEqual(env.chats.A.continuedTo, 'B');
        await settle();
        for (var i = 0; i < 2; i++) {
            await env.m.drainPendingWakes();
            await settle();
            assert.strictEqual(rows(env, 'B', 'REPORT-1'), 1, 'once in the new chat, drain ' + (i + 1));
            assert.strictEqual(rows(env, 'A', 'REPORT-1'), 0, 'never in the old chat');
            assert.deepStrictEqual(env.runs, ['B'], 'one run, in the new chat');
        }
        assert.deepStrictEqual(env.db.data, {}, 'no durable wake left');
        assert.deepStrictEqual(env.pend, {}, 'no queued entry left');
    }

    test('report during the handoff run reaches only the new chat, once', async function() {
        var env = await load(), w = sub(env, 'w', 'A');
        env.running.A = true;
        report(env, w, 'REPORT-1');
        await settle();
        endRun(env);
        await env.m.drainPendingWakes(); // heartbeat between run end and link
        await settle();
        await linkAndCheck(env);
    }, T);

    test('report between the run end and the link reaches only the new chat, once', async function() {
        var env = await load(), w = sub(env, 'w', 'A');
        env.running.A = true;
        endRun(env);
        env.now += 1000;
        report(env, w, 'REPORT-1');
        await settle();
        await linkAndCheck(env);
    }, T);

    test('failed handoff: drain waits for 30 s, then delivers once in the old chat', async function() {
        var env = await load(), w = sub(env, 'w', 'A');
        env.running.A = true;
        report(env, w, 'REPORT-1');
        await settle();
        endRun(env);
        env.now += 29999;
        await env.m.drainPendingWakes();
        await settle();
        assertHeld(env, 'REPORT-1');
        env.now += 1;
        for (var i = 0; i < 2; i++) {
            await env.m.drainPendingWakes();
            await settle();
            assert.strictEqual(rows(env, 'A', 'REPORT-1'), 1, 'one row, drain ' + (i + 1));
            assert.deepStrictEqual(env.runs, ['A'], 'one run');
        }
        assert.deepStrictEqual(env.db.data, {}, 'durable wake cleared after the answer');
        assert.deepStrictEqual(env.pend, {});
    }, T);
});

describe('handoff hold: _swRunAgentAfterWatch', function() {
    function watch(reason) { return { reason: reason, ended: Promise.resolve(reason), stop: function() {} }; }

    test('a held entry starts no run after the handoff run finished', async function() {
        var env = await load();
        endRun(env);
        env.pend.A = { text: 'notice' };
        await env.m._swRunAgentAfterWatch('A', watch('finished'));
        assert.deepStrictEqual(env.gate, []);
        assert.strictEqual(env.pend.A.text, 'notice', 'entry kept');
    }, T);

    test('an entry with user text, or a notice past the hold, starts one run', async function() {
        var env = await load();
        endRun(env);
        env.pend.A = { text: 'typed', hasUserText: true };
        await env.m._swRunAgentAfterWatch('A', watch('finished'));
        assert.deepStrictEqual(env.gate, ['A']);
        env.pend.A = { text: 'notice' };
        env.now += 30000;
        await env.m._swRunAgentAfterWatch('A', watch('finished'));
        assert.deepStrictEqual(env.gate, ['A', 'A']);
        assert.deepStrictEqual(env.marks, ['A', 'A'], 'started as a resume');
    }, T);

    test('a crash restarts even with a held entry; paused or empty queue does not', async function() {
        var env = await load();
        endRun(env);
        await env.m._swRunAgentAfterWatch('A', watch('finished'));
        env.pend.A = { text: 'notice' };
        await env.m._swRunAgentAfterWatch('A', watch('paused'));
        assert.deepStrictEqual(env.gate, []);
        await env.m._swRunAgentAfterWatch('A', watch('crashed'));
        assert.deepStrictEqual(env.gate, ['A']);
    }, T);
});
