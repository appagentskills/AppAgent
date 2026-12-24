// HANDOFF-HOLD through the real run loop: runAgent / flushPendingInjection
// (app/030), the sub-agent registry (core/097), the hold helpers (tools/020)
// and the lineage migration (worker/130) share one scope.
// Stubs: the model call (parks until the test answers it), clock, long timers,
// IDB, chrome, storage and the event bus. Helpers alone: handoff-hold.test.js.
var T = { tags: ['unit'], timeout: 8000 };
var HOLD_DISABLED = false; // true: isHandoffHold always false (shows which tests need the hold)
var quiet = { log: function() {}, warn: function() {}, error: function() {}, info: function() {}, debug: function() {} };
var FILES = ['src/js/core/025-i18n.js', 'src/js/core/070-permissions.js', 'src/js/core/082-split-view.js',
    'src/js/core/095-handle-registry.js', 'src/js/core/097-sub-agent-registry.js',
    'src/js/app/020-api-messages.js', 'src/js/app/030-agent-loop.js'];
function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }

function cut(src, name) {
    var mm = new RegExp('\\n(async )?function ' + name + '\\(').exec(src);
    if (!mm) throw new Error('function not found: ' + name);
    var start = mm.index + 1;
    return src.slice(start, src.indexOf('\n}\n', start) + 2) + '\n';
}
function holdSource(src020) {
    var a = src020.indexOf('var CONTINUE_IN_NEW_CHAT_OUTSIDE_ERROR'), b = src020.indexOf('function executeContinueInNewChat(');
    if (a < 0 || b < a) throw new Error('hold helpers not found in tools/020');
    var s = src020.slice(a, b) + cut(src020, 'executeContinueInNewChat');
    if (!HOLD_DISABLED) return s;
    var head = 'function isHandoffHold(chat) {';
    if (s.indexOf(head) < 0) throw new Error('isHandoffHold not found');
    return s.replace(head, head + ' return false;');
}
// Pending-wake IDB fake on microtasks; other stores are sinks.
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
// Unthrottled macrotask.
function tick() {
    return new Promise(function(r) {
        var ch = new MessageChannel();
        ch.port1.onmessage = function() { ch.port1.close(); r(); };
        ch.port2.postMessage(0);
    });
}
async function settle() { for (var i = 0; i < 20; i++) await tick(); }

async function load(opts) {
    opts = opts || {};
    var env = { now: 1800000000000, running: {}, pend: {}, calls: [], emits: [], runs: [], db: fakeDb(), paused: {}, chats: {
        A: { id: 'A', messages: [{ role: 'user', content: 'work' }, { role: 'assistant', content: 'ok' },
            Object.assign({ role: 'user', content: 'go' }, opts.ordinary ? {} : { isSummaryRequest: true })] },
        B: { id: 'B', messages: [{ role: 'user', content: 'seed' }, { role: 'assistant', content: 'ready' }] } } };
    class FakeDate extends Date {
        constructor() { if (arguments.length) super(...arguments); else super(env.now); }
        static now() { return env.now; }
    }
    var nodom = { getElementById: function() { return null; }, querySelector: function() { return null; }, querySelectorAll: function() { return []; } };
    var srcs = [];
    for (var i = 0; i < FILES.length; i++) srcs.push(await loadFile(FILES[i]));
    srcs.push(holdSource(await loadFile('src/js/tools/020-tool-execution.js')));
    var src130 = await loadFile('src/js/worker/130-port-bridge.js');
    srcs.push(['_swCopyLineageGrants', '_swContinueChatLineage'].map(function(n) { return cut(src130, n); }).join(''));
    var save = function() { return Promise.resolve({ ok: true }); };
    env.m = await evalModules(srcs, FILES.concat(['hold-020', 'sw-130']), { lenient: true, globals: {
        self: {}, window: fakeWindow(), document: nodom, chrome: fakeChrome(), Platform: { isWorker: true }, console: quiet, Date: FakeDate,
        chats: env.chats, runningChatIds: env.running, pendingInjectionsByChatId: env.pend, _runCleanupGuard: {},
        interruptResolversByChatId: {}, providerChangeBackoffResolversByChatId: {},
        pausedChats: {}, userInterruptedChats: {}, providerChangedChats: {}, currentChatId: null, activeStreamingChatId: null,
        pendingInjection: null, pendingInjectionImages: null, lastApiError: null, paused: false, currentProvider: 'p', isRunning: false,
        isChatPaused: function(id) { return !!env.paused[id]; }, setChatPausedPersistent: function(id, v) { env.paused[id] = !!v; },
        processToolResultForCache: function(c, id, n, result) { return { content: JSON.stringify(result) }; },
        getToolDisplayName: function(n) { return n; }, syncPauseButtonUI: function() {}, syncChatControlsUI: function() {}, hideSnackbar: function() {}, fetchCredits: function() {},
        getProviderById: function() { return { name: 'p', model: 'm' }; }, resolveChatProviderName: function() { return 'p'; },
        executePendingApprovedTools: function() { return Promise.resolve(); }, executeAfterResponseHooks: function() {},
        finishActionIfDone: function() { return Promise.resolve(); }, registerFile: function() {}, newFileId: function() { return 'f1'; },
        saveChatsToStorage: save, openDatabase: env.db.open, pendingWakesStoreName: 'pending_wakes', releaseIdleDbConnection: function() {},
        // Short waits run on the next macrotask; long timers never fire.
        setTimeout: function(fn, ms) { if (!(ms > 50)) tick().then(fn); return 1; }, clearTimeout: function() {},
        sessionPermissions: {}, parkedToolCallsByChatId: {}, _swPermsDirty: {}, persistSessionPermissionsInWorker: function() {}, _swPanelPorts: new Set(),
        AgentEvents: { on: function() {}, emit: function(t, d) { if (t === 'runStarted') env.runs.push(d.chatId); env.emits.push(d && d.error ? t + '(' + d.error.message + ')' : t); if (env.onEmit) env.onEmit(t, d || {}); } },
        executeTool: async function(name, args) {
            if (env.onTool) await env.onTool(name);
            return name === 'continue_in_new_chat' ? env.m.executeContinueInNewChat(args, { chatId: 'A' }) : { success: true };
        },
        callLLMStreaming: function(rows, a, b, c, onFinal, d, id) {
            return new Promise(function(resolve, reject) {
                env.calls.push({ id: id, rows: clone(rows), fail: function(msg) { reject(new Error(msg)); },
                    ok: function(text, tool) {
                        onFinal({ content: text || '', thinking: '', tool_calls: tool ? [{ id: 'tc' + env.calls.length, type: 'function', function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] : null });
                        resolve();
                    } });
            });
        }
    } });
    env.until = async function(fn, what) { for (var i = 0; i < 400; i++) { if (fn()) return; await tick(); } throw new Error('timed out: ' + what + ' emits=' + env.emits.join()); };
    env.call = async function(n, id) { await env.until(function() { return env.calls.length >= n; }, 'model call ' + n); assert.strictEqual(env.calls[n - 1].id, id, 'chat of call ' + n); return env.calls[n - 1]; };
    env.idle = function(id) { return env.until(function() { return !env.running[id]; }, id + ' idle'); };
    env.start = function() { var p = env.m.runAgent('A'); p.catch(function() {}); return p; };
    return env;
}
var HANDOFF = ['continue_in_new_chat', { title: 'Next', summary: 'All of it' }];
function sub(env, id, parent) {
    var h = env.m.Handles.start(parent, 'spawn_sub_agent', {}, id, function() { return new Promise(function() {}); });
    var r = { agent_id: id, chat_id: 'c_' + id, name: 'Worker', state: 'running', depth: 1, parent_agent_id: null, spawn_handle_id: h.handleId,
        parent_chat_id: parent, root_chat_id: parent, created_at: env.now, last_activity_at: env.now };
    env.m._subAgents[id] = r;
    env.chats[r.chat_id] = { id: r.chat_id, isSubAgent: true, subAgentId: id, parentChatId: parent, messages: [] };
    return r;
}
function report(env, rec, text) { return env.m._wakeParentOnReport(rec, { status: 'done', summary: text }, {}); }
function rows(env, id, needle) {
    return env.chats[id].messages.filter(function(x) { return x.role === 'user' && String(x.content).indexOf(needle) !== -1; }).length;
}
function durable(env, id, needle) {
    return ((env.db.data[id] || {}).notices || []).filter(function(n) { return String(n.text).indexOf(needle) !== -1; }).length;
}
function sent(env, id, needle) { return env.calls.filter(function(c) { return c.id === id && JSON.stringify(c.rows).indexOf(needle) !== -1; }).length; }
async function link(env) {
    var r = await env.m._swContinueChatLineage('A', 'B');
    assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
    assert.strictEqual(env.chats.A.continuedTo, 'B');
}
// Answers the old chat's open model calls until its run ends.
async function finishA(env) {
    await env.until(function() {
        env.calls.forEach(function(c) { if (c.id === 'A' && !c.done) { c.done = true; c.ok('Done.'); } });
        return !env.running.A;
    }, 'A idle');
    await settle();
}
// Answers every open model call of the new chat, drains twice, checks one delivery.
async function assertOnlyInB(env, needle) {
    for (var i = 0; i < 2; i++) {
        await env.m.drainPendingWakes();
        await settle();
        await env.until(function() {
            env.calls.forEach(function(c) { if (c.id === 'B' && !c.done) { c.done = true; c.ok('read'); } });
            return !env.running.B;
        }, 'B idle');
        await settle();
        var where = ', drain ' + (i + 1) + ' (rows: old ' + rows(env, 'A', needle) + ', new ' + rows(env, 'B', needle) + ')';
        assert.strictEqual(rows(env, 'B', needle), 1, 'once in the new chat' + where);
        assert.strictEqual(rows(env, 'A', needle), 0, 'never in the old chat' + where);
        assert.strictEqual(sent(env, 'A', needle), 0, 'never sent to the model by the old chat');
        assert.strictEqual(env.runs.filter(function(id) { return id === 'B'; }).length, 1, 'one run in the new chat');
        assert.ok(sent(env, 'B', needle) > 0, 'the new chat\'s model saw it');
    }
    assert.deepStrictEqual(env.db.data, {}, 'no durable wake left');
    assert.deepStrictEqual(env.pend, {}, 'no queued entry left');
}

describe('handoff hold in the run loop', function() {
    test('report during the summary run: not flushed, survives the run end, no follow-up run', async function() {
        var env = await load(), w = sub(env, 'w', 'A');
        env.start();
        var c = await env.call(1, 'A');
        report(env, w, 'REPORT-1');
        c.ok('', HANDOFF);
        await settle();
        if (env.running.A) (await env.call(2, 'A')).ok('Done.');
        await env.idle('A');
        await settle();
        assert.ok(env.chats.A.messages.some(function(m) { return m.role === 'tool' && /Handoff recorded/.test(JSON.stringify(m)); }), 'handoff accepted');
        assert.strictEqual(rows(env, 'A', 'REPORT-1'), 0, 'no row in the old chat');
        assert.strictEqual(sent(env, 'A', 'REPORT-1'), 0);
        assert.ok(env.pend.A && env.pend.A.text.indexOf('REPORT-1') !== -1, 'still queued');
        assert.strictEqual(durable(env, 'A', 'REPORT-1'), 1, 'saved durably');
        assert.ok(!env.running.A, 'no follow-up run');
        await link(env);
        await assertOnlyInB(env, 'REPORT-1');
    }, T);

    test('linked while a model call is parked, answered with text: once in the new chat only', async function() {
        var env = await load(), w = sub(env, 'w', 'A');
        env.start();
        var c = await env.call(1, 'A');
        report(env, w, 'REPORT-2');
        await settle();
        c.done = true;
        c.ok('', HANDOFF);
        await env.call(2, 'A');
        await link(env);
        await finishA(env);
        await assertOnlyInB(env, 'REPORT-2');
    }, T);

    test('linked during tool execution: once in the new chat only', async function() {
        var env = await load(), w = sub(env, 'w', 'A'), linked = false;
        env.onTool = async function() { if (!linked) { linked = true; await link(env); } };
        env.start();
        var c = await env.call(1, 'A');
        report(env, w, 'REPORT-3');
        await settle();
        c.done = true;
        c.ok('', HANDOFF);
        await env.until(function() { return env.chats.A.continuedTo; }, 'linked');
        await settle();
        await finishA(env);
        await assertOnlyInB(env, 'REPORT-3');
    }, T);

    test('report after the link while the old run is still live: once in the new chat only', async function() {
        var env = await load(), w = sub(env, 'w', 'A');
        env.start();
        var c = await env.call(1, 'A');
        c.done = true;
        c.ok('', HANDOFF);
        await env.call(2, 'A');
        await link(env);
        assert.ok(env.running.A, 'old run still live');
        report(env, w, 'REPORT-8');
        await settle();
        assert.ok(env.running.A, 'old run still live after the report');
        await finishA(env);
        await assertOnlyInB(env, 'REPORT-8');
    }, T);

    test('background result after the link, before a later flush of the live old run: once in the new chat only', async function() {
        var env = await load();
        env.start();
        var c = await env.call(1, 'A');
        c.done = true;
        c.ok('', HANDOFF);
        await env.call(2, 'A');
        await link(env);
        assert.ok(env.running.A, 'old run still live');
        env.m.SubAgents.notifyChat('A', 'BG-1', 'h1');
        await settle();
        assert.ok(env.running.A, 'old run still live after the result');
        await finishA(env);
        await assertOnlyInB(env, 'BG-1');
    }, T);

    test('background result after the link and after the last flush of the live old run: once in the new chat only', async function() {
        var env = await load(), live = null;
        // The aggregate row is emitted between the last flush and the end of the run.
        env.onEmit = function(t, d) {
            if (t !== 'messagesAppended' || d.reason !== 'aggregate_summary' || d.chatId !== 'A' || live !== null) return;
            live = !!env.running.A;
            env.m.SubAgents.notifyChat('A', 'BG-2', 'h1');
        };
        env.start();
        var c = await env.call(1, 'A');
        c.done = true;
        c.ok('', HANDOFF);
        await env.call(2, 'A');
        await link(env);
        await finishA(env);
        assert.strictEqual(live, true, 'sent while the old run was live');
        await assertOnlyInB(env, 'BG-2');
    }, T);

    test('background result after the link with the old run finished: once in the new chat only', async function() {
        var env = await load();
        env.start();
        var c = await env.call(1, 'A');
        c.done = true;
        c.ok('', HANDOFF);
        await env.call(2, 'A');
        await finishA(env);
        await link(env);
        env.m.SubAgents.notifyChat('A', 'BG-3', 'h1');
        await settle();
        await finishA(env);
        await assertOnlyInB(env, 'BG-3');
    }, T);

    // Summary run finished, new chat not linked yet, then a background result.
    async function resultAfterRun(env, needle) {
        env.start();
        var c = await env.call(1, 'A');
        c.done = true;
        c.ok('', HANDOFF);
        await env.call(2, 'A');
        await finishA(env);
        assert.ok(!env.chats.A.continuedTo, 'not linked yet');
        env.m.SubAgents.notifyChat('A', needle, 'h1');
        await settle();
        await env.m.drainPendingWakes();
        await settle();
        assert.deepStrictEqual(env.runs, ['A'], 'no new run in the old chat');
        assert.strictEqual(rows(env, 'A', needle), 0, 'no row in the old chat');
        assert.strictEqual(durable(env, 'A', needle), 1, 'saved durably');
    }
    test('background result between the run end and the link: once in the new chat only', async function() {
        var env = await load();
        await resultAfterRun(env, 'BG-4');
        await link(env);
        await assertOnlyInB(env, 'BG-4');
    }, T);

    // The page's link message alone (worker/130 'registerLineageLink'); the migration comes later.
    async function linkOnly(env) {
        assert.strictEqual(env.m.registerLineageLink('A', 'B', { stamp: true }), true);
        assert.strictEqual(env.chats.A.continuedTo, 'B');
        for (var i = 0; i < 2; i++) { await env.m.drainPendingWakes(); await settle(); }
    }
    test('drain between the link and the migration: once in the new chat only', async function() {
        var env = await load();
        await resultAfterRun(env, 'GAP-1');
        await linkOnly(env);
        assert.strictEqual(rows(env, 'A', 'GAP-1'), 0, 'no row in the old chat');
        assert.deepStrictEqual(env.runs, ['A'], 'no run before the migration');
        assert.strictEqual(durable(env, 'A', 'GAP-1'), 1, 'left for the migration');
        await link(env);
        await assertOnlyInB(env, 'GAP-1');
    }, T);

    test('linked but never migrated: once in the new chat, a late migration adds nothing', async function() {
        var env = await load(), w = sub(env, 'w', 'A');
        env.start();
        var c = await env.call(1, 'A');
        report(env, w, 'GAP-2');
        await settle();
        c.done = true;
        c.ok('', HANDOFF);
        await finishA(env);
        assert.ok(env.pend.A && durable(env, 'A', 'GAP-2') === 1, 'queued and saved');
        await linkOnly(env);
        assert.strictEqual(rows(env, 'A', 'GAP-2'), 0, 'no row in the old chat');
        env.now += 31000;
        await assertOnlyInB(env, 'GAP-2');
        await link(env);
        await assertOnlyInB(env, 'GAP-2');
    }, T);

    test('linked, but the new chat does not exist: once in the old chat, not stuck', async function() {
        var env = await load();
        await resultAfterRun(env, 'GAP-3');
        delete env.chats.B;
        await linkOnly(env);
        assert.strictEqual(rows(env, 'A', 'GAP-3'), 0, 'not delivered yet');
        env.now += 31000;
        for (var i = 0; i < 2; i++) {
            await env.m.drainPendingWakes();
            await settle();
            await finishA(env);
            assert.strictEqual(rows(env, 'A', 'GAP-3'), 1, 'once, drain ' + (i + 1));
        }
        assert.deepStrictEqual(env.runs, ['A', 'A'], 'one run for the result');
        assert.deepStrictEqual(env.db.data, {}, 'no durable wake left');
    }, T);

    test('background result after the run end, no new chat: once in the old chat when the hold ends', async function() {
        var env = await load();
        await resultAfterRun(env, 'BG-5');
        env.now += 29000;
        await env.m.drainPendingWakes();
        await settle();
        assert.strictEqual(rows(env, 'A', 'BG-5'), 0, 'still held before 30 s');
        env.now += 2000;
        for (var i = 0; i < 2; i++) {
            await env.m.drainPendingWakes();
            await settle();
            await finishA(env);
            assert.strictEqual(rows(env, 'A', 'BG-5'), 1, 'once, drain ' + (i + 1));
        }
        assert.ok(sent(env, 'A', 'BG-5') > 0, 'the model saw it');
        assert.deepStrictEqual(env.runs, ['A', 'A'], 'one run for the result');
        assert.strictEqual(rows(env, 'B', 'BG-5'), 0);
        assert.deepStrictEqual(env.db.data, {}, 'no durable wake left');
        assert.deepStrictEqual(env.pend, {}, 'no queued entry left');
    }, T);

    test('background result for an unlinked chat: once in that chat, live or idle', async function() {
        var env = await load({ ordinary: true });
        env.start();
        var c = await env.call(1, 'A');
        env.m.SubAgents.notifyChat('A', 'BG-LIVE', 'h1');
        c.done = true;
        c.ok('text');
        await env.call(2, 'A');
        assert.strictEqual(sent(env, 'A', 'BG-LIVE'), 1, 'the next model call of the live run sees it');
        await finishA(env);
        assert.strictEqual(env.runs.length, 1, 'no extra run');
        env.m.SubAgents.notifyChat('A', 'BG-IDLE', 'h2');
        await settle();
        await finishA(env);
        for (var i = 0; i < 2; i++) {
            await env.m.drainPendingWakes();
            await settle();
            await finishA(env);
            assert.strictEqual(rows(env, 'A', 'BG-LIVE'), 1, 'live result once, drain ' + (i + 1));
            assert.strictEqual(rows(env, 'A', 'BG-IDLE'), 1, 'idle result once, drain ' + (i + 1));
        }
        assert.ok(sent(env, 'A', 'BG-IDLE') > 0, 'the model saw the idle result');
        assert.deepStrictEqual(env.runs, ['A', 'A'], 'one run for the idle result');
        assert.strictEqual(rows(env, 'B', 'BG-'), 0);
    }, T);

    test('linked while live with a queued report that has no saved copy: once in the new chat, not lost', async function() {
        var env = await load(), w = sub(env, 'w', 'A');
        env.start();
        var c = await env.call(1, 'A');
        report(env, w, 'REPORT-9');
        await settle();
        c.done = true;
        c.ok('', HANDOFF);
        await env.call(2, 'A');
        delete env.db.data.A;
        assert.ok(env.pend.A && env.pend.A.text.indexOf('REPORT-9') !== -1, 'queued in memory only');
        assert.ok(env.running.A, 'old run still live');
        await link(env);
        await finishA(env);
        await assertOnlyInB(env, 'REPORT-9');
    }, T);

    test('linked while live with user-typed text queued: stays with the old run, once', async function() {
        var env = await load();
        env.start();
        var c = await env.call(1, 'A');
        env.pend.A = { text: 'TYPED-LINK', images: [], hasUserText: true };
        await link(env);
        assert.ok(env.pend.A && !env.pend.B, 'entry not moved by the link');
        c.done = true;
        c.ok('text');
        await env.call(2, 'A');
        assert.strictEqual(sent(env, 'A', 'TYPED-LINK'), 1, 'the next model call of the old run sees it');
        await finishA(env);
        assert.strictEqual(rows(env, 'A', 'TYPED-LINK'), 1);
        assert.strictEqual(rows(env, 'B', 'TYPED-LINK'), 0);
        assert.deepStrictEqual(env.pend, {}, 'entry consumed');
        assert.deepStrictEqual(env.runs.filter(function(id) { return id === 'B'; }), [], 'no run in the new chat');
    }, T);

    test('linked on runFinished: once in the new chat only', async function() {
        var env = await load(), w = sub(env, 'w', 'A'), linked = null;
        env.onEmit = function(t, d) { if (t === 'runFinished' && d.chatId === 'A' && !linked) linked = link(env); };
        env.start();
        var c = await env.call(1, 'A');
        report(env, w, 'REPORT-4');
        c.done = true;
        c.ok('', HANDOFF);
        await settle();
        await finishA(env);
        assert.ok(linked, 'runFinished seen');
        await linked;
        await assertOnlyInB(env, 'REPORT-4');
    }, T);

    // A throwing listener stands in for any uncaught error in the loop body.
    async function crash(env, needle) {
        var w = sub(env, 'w', 'A');
        env.onEmit = function(t) { if (t === 'assistantMessage') { env.onEmit = null; throw new Error('boom'); } };
        env.start();
        var c = await env.call(1, 'A');
        report(env, w, needle);
        await settle();
        c.done = true;
        c.ok('text');
        await env.idle('A');
        await settle();
        assert.ok(env.emits.indexOf('runCrashed(boom)') !== -1, 'crashed: ' + env.emits.join());
        await env.m.drainPendingWakes();
        await settle();
        assert.strictEqual(rows(env, 'A', needle), 0, 'held after the crash');
        assert.ok(!env.running.A, 'no run started by the drain');
    }
    test('summary run crashes, then the new chat is linked: once in the new chat only', async function() {
        var env = await load();
        await crash(env, 'REPORT-5');
        await link(env);
        await assertOnlyInB(env, 'REPORT-5');
    }, T);

    test('summary run crashes, no new chat: delivered once in the old chat when the hold ends', async function() {
        var env = await load();
        await crash(env, 'REPORT-6');
        env.now += 31000;
        for (var i = 0; i < 2; i++) {
            await env.m.drainPendingWakes();
            await settle();
            await finishA(env);
            assert.strictEqual(rows(env, 'A', 'REPORT-6'), 1, 'once, drain ' + (i + 1));
        }
        assert.strictEqual(rows(env, 'B', 'REPORT-6'), 0);
    }, T);

    test('user-typed text during the summary run is not held', async function() {
        var env = await load();
        env.start();
        var c = await env.call(1, 'A');
        env.pend.A = { text: 'TYPED', images: [], hasUserText: true };
        c.done = true;
        c.ok('text');
        await env.call(2, 'A');
        assert.strictEqual(rows(env, 'A', 'TYPED'), 1);
        assert.strictEqual(sent(env, 'A', 'TYPED'), 1, 'the next model call sees it');
        await finishA(env);
        assert.strictEqual(rows(env, 'A', 'TYPED'), 1);
        assert.ok(!env.pend.A, 'entry consumed');
    }, T);

    test('ordinary run: a report is flushed into the run', async function() {
        var env = await load({ ordinary: true }), w = sub(env, 'w', 'A');
        env.start();
        var c = await env.call(1, 'A');
        report(env, w, 'REPORT-7');
        c.done = true;
        c.ok('text');
        await env.call(2, 'A');
        assert.strictEqual(rows(env, 'A', 'REPORT-7'), 1);
        assert.strictEqual(sent(env, 'A', 'REPORT-7'), 1, 'the next model call sees it');
        await finishA(env);
        assert.strictEqual(rows(env, 'A', 'REPORT-7'), 1);
    }, T);
});
