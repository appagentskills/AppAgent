// LOST-SEND (app/045): a message sent while the page's port to the service worker is
// down lives only in the page's chat copy until run-agent is posted. On reconnect the
// hello / agent-event / chat-snapshot adopts replace that copy, and a runFinished
// relayed before the 50ms retry settled the pending entry, so the message was lost.
// Real 020 + 045 in one shared scope; faked: bus ports, timers (fired by hand), DOM.
var T = { tags: ['unit'], timeout: 20000 };
var quiet = { log: function() {}, warn: function() {}, error: function() {}, info: function() {}, debug: function() {} };
function clone(o) { return JSON.parse(JSON.stringify(o)); }
async function flush() { for (var i = 0; i < 12; i++) await Promise.resolve(); }
function baseRows() { return [{ role: 'user', content: 'go', sendId: 's0' }, { role: 'assistant', content: 'working' }]; }

async function load() {
    var env = { ports: [], timers: [], emits: [], files: [], runningChatIds: {}, pausedChats: {},
        chats: { x: { id: 'x', title: 'x', rev: 5, messages: baseRows() } } };
    var doc = { addEventListener: function() {}, removeEventListener: function() {}, querySelector: function() { return null; },
        querySelectorAll: function() { return []; }, getElementById: function() { return null; } };
    var chrome = fakeChrome({ runtime: { connect: function(o) {
        // Clone at post time, as a real port does.
        var p = { name: o && o.name, posted: [], disconnect: function() {},
            postMessage: function(msg) { if (env.throwOnPost) throw new Error('port closed'); p.posted.push(clone(msg)); },
            onMessage: { _l: [], addListener: function(fn) { this._l.push(fn); } },
            onDisconnect: { _l: [], addListener: function(fn) { this._l.push(fn); } } };
        env.ports.push(p); return p;
    } } });
    env.clock = 1000000;
    var FakeDate = function() { return new Date(env.clock); };
    FakeDate.now = function() { return env.clock; };
    var m = await loadModules(['src/js/app/020-api-messages.js', 'src/js/app/045-agent-port-bridge-page.js'], { lenient: true, globals: {
        window: fakeWindow({ document: doc }), chrome: chrome, document: doc, console: quiet, Date: FakeDate,
        runningChatIds: env.runningChatIds, pausedChats: env.pausedChats, chats: env.chats,
        CHAT_META_TS_FIELDS: [], CHAT_META_FLAG_FIELDS: [],
        registerFile: function(id, ptr) { env.files.push({ id: id, msgIndex: ptr.msgIndex }); },
        ensureChatPayloads: function(id) { return env.hydrate ? env.hydrate(id) : Promise.resolve(); },
        AgentEvents: { on: function() {}, emit: function(type, d) {
            env.emits.push({ type: type, running: !!(d && env.runningChatIds[d.chatId]) });
        } },
        setTimeout: function(fn, ms) { env.timers.push({ fn: fn, ms: ms, id: env.timers.length + 1 }); return env.timers.length; },
        clearTimeout: function(id) { env.timers.forEach(function(t) { if (t.id === id) t.cleared = true; }); }
    } });
    var s = m.__scope;
    s.currentChatId = 'x'; s.currentView = 'chat'; s.lastApiError = null; s.UI_ICONS = { play: '', pause: '' };
    s.isRunning = false; s.activeStreamingChatId = null;
    env.m = m; env.s = s;
    return env;
}
function live(env) { return env.ports[env.ports.length - 1]; }
function deliver(env, msg) { live(env).onMessage._l.forEach(function(fn) { fn(clone(msg)); }); }
function hello(env, ids, row) { deliver(env, { type: 'hello', runningChatIds: ids, resumeScanSettled: true, chatsSnapshot: row ? { x: row } : {} }); }
function disconnect(env) { live(env).onDisconnect._l.forEach(function(fn) { fn(); }); }
function fire(env, ms) {
    env.timers.filter(function(t) { return !t.cleared && !t.fired && t.ms === ms; }).forEach(function(t) { t.fired = true; t.fn(); });
}
function reconnect(env) {
    var n = env.ports.length;
    fire(env, 250);
    assert.strictEqual(env.ports.length, n + 1, 'reconnect opened a new port');
}
function runPosts(env) {
    var out = [];
    env.ports.forEach(function(p) { p.posted.forEach(function(q) { if (q.type === 'run-agent') out.push(q); }); });
    return out;
}
function countSend(rows, id) { return rows.filter(function(r) { return r.sendId === id; }).length; }
// sendMessage (app/040) simulation: rows go to the page copy, then runAgent.
function send(env, id, extra) {
    var ms = env.chats.x.messages;
    ms.push({ role: 'user', content: 'msg ' + id, sendId: id });
    (extra || []).forEach(function(r) { ms.push(r); });
    var state = { settled: false };
    env.m.runAgent('x').then(function() { state.settled = true; });
    return state;
}
function swRow(rev, extra) { return { id: 'x', title: 'x', rev: rev, messages: baseRows().concat(extra || []) }; }
var SW_TAIL = [{ role: 'assistant', content: 'sub-agent update' }];
// A live run, then the port drops.
async function dropped() {
    var env = await load();
    hello(env, ['x']);
    assert.strictEqual(env.runningChatIds.x, true, 'the run is live');
    disconnect(env);
    assert.ok(!env.runningChatIds.x, 'the drop clears the running flag');
    return env;
}
function expectOnePost(env, id, len) {
    var posts = runPosts(env);
    assert.strictEqual(posts.length, 1, 'exactly one run-agent');
    var rows = posts[0].chat.messages;
    assert.strictEqual(countSend(rows, id), 1, 'the row is posted exactly once');
    if (len) assert.strictEqual(rows.length, len, 'posted row count');
    assert.strictEqual(countSend(env.chats.x.messages, id), 1, 'the page still shows the row once');
    return rows;
}

describe('a message sent while the agent port is down is not lost (app/045)', function() {
    test('connected send: one immediate run-agent, settled by runFinished', async function() {
        var env = await load();
        hello(env, []);
        var st = send(env, 's1');
        expectOnePost(env, 's1', 3);
        deliver(env, { type: 'agent-event', eventType: 'runFinished', detail: { chatId: 'x' } });
        await flush();
        assert.strictEqual(st.settled, true, 'the await resolved');
        assert.ok(!env.runningChatIds.x, 'not running any more');
        // Once posted, a later adopt is a plain replace again.
        hello(env, [], swRow(9));
        assert.strictEqual(countSend(env.chats.x.messages, 's1'), 0, 'no resurrection after the post');
    }, T);

    test('hello with an equal rev keeps the row', async function() {
        var env = await dropped();
        send(env, 's1');
        reconnect(env);
        hello(env, ['x'], swRow(5));
        fire(env, 50);
        expectOnePost(env, 's1', 3);
    }, T);

    test('hello with a newer rev keeps the row, after the rows the SW added', async function() {
        var env = await dropped();
        send(env, 's1');
        reconnect(env);
        hello(env, ['x'], swRow(8, SW_TAIL));
        fire(env, 50);
        var rows = expectOnePost(env, 's1', 4);
        assert.strictEqual(rows[2].content, 'sub-agent update', 'the SW row is kept');
        assert.strictEqual(rows[3].sendId, 's1', 'the unsent row is last');
    }, T);

    ['runFinished', 'runCrashed'].forEach(function(type) {
        test(type + ' before the retry does not drop the send', async function() {
            var env = await dropped();
            var st = send(env, 's1');
            reconnect(env);
            hello(env, ['x'], swRow(6));
            deliver(env, { type: 'agent-event', eventType: type, detail: { chatId: 'x', chat: swRow(7, SW_TAIL) } });
            await flush();
            assert.strictEqual(st.settled, false, 'the unsent entry is still pending');
            assert.strictEqual(env.runningChatIds.x, true, 'the chat stays marked running');
            assert.strictEqual(env.emits[env.emits.length - 1].running, true, 'handlers already see it running');
            fire(env, 50);
            expectOnePost(env, 's1', 4);
            deliver(env, { type: 'agent-event', eventType: 'runFinished', detail: { chatId: 'x' } });
            await flush();
            assert.strictEqual(st.settled, true, 'the new run settles it');
        }, T);
    });

    test('a send that reuses the old run\'s pending entry survives runFinished', async function() {
        var env = await load();
        hello(env, []);
        send(env, 's1');                       // posted: creates the entry
        disconnect(env);
        send(env, 's2');                       // reuses it
        reconnect(env);
        deliver(env, { type: 'agent-event', eventType: 'runFinished', detail: { chatId: 'x',
            chat: swRow(9, [{ role: 'user', content: 'msg s1', sendId: 's1' }, { role: 'assistant', content: 'done' }]) } });
        fire(env, 50);
        var posts = runPosts(env);
        assert.strictEqual(posts.length, 2, 'one post per send');
        assert.strictEqual(countSend(posts[1].chat.messages, 's1'), 1, 'first message once');
        assert.strictEqual(countSend(posts[1].chat.messages, 's2'), 1, 'second message once');
    }, T);

    test('attachments and Smart Document rows survive, and files are re-registered', async function() {
        var env = await dropped();
        var doc = { role: 'context', attachment: { fileType: 'document', name: 'D', sdocId: 'd1' }, content: '[doc d1]' };
        // The same document was already referenced earlier in the chat.
        env.chats.x.messages.splice(1, 0, clone(doc));
        send(env, 's1', [{ role: 'screenshot', base64: 'AAAA', name: 'a.png', file_id: 'f1' }, clone(doc)]);
        reconnect(env);
        var row = swRow(8, SW_TAIL);
        row.messages.splice(1, 0, clone(doc));
        hello(env, ['x'], row);
        fire(env, 50);
        var rows = expectOnePost(env, 's1', 7);
        assert.deepStrictEqual(rows.slice(4).map(function(r) { return r.role; }), ['user', 'screenshot', 'context'], 'whole block, in order');
        assert.strictEqual(rows[5].base64, 'AAAA', 'the image body is kept');
        assert.deepStrictEqual(env.files, [{ id: 'f1', msgIndex: 5 }], 'file index follows the move');
    }, T);

    test('no duplicate when the SW row already has the message', async function() {
        var env = await dropped();
        send(env, 's1');
        reconnect(env);
        hello(env, ['x'], swRow(8, [{ role: 'user', content: 'msg s1', sendId: 's1' }]));
        fire(env, 50);
        expectOnePost(env, 's1', 3);
    }, T);

    test('a message-evicted skeleton is hydrated before the post', async function() {
        var env = await dropped();
        send(env, 's1');
        env.hydrate = function(id) {
            env.chats[id].messages = baseRows().concat(clone(SW_TAIL));
            delete env.chats[id]._messagesEvicted;
            return Promise.resolve();
        };
        reconnect(env);
        hello(env, ['x'], { id: 'x', title: 'x', rev: 8, _messagesEvicted: true, _msgCount: 3 });
        fire(env, 50);
        await flush();
        fire(env, 50);
        expectOnePost(env, 's1', 4);
    }, T);

    test('the no-hello timer keeps an unsent send; its own deadline ends the wait but keeps the row', async function() {
        var env = await dropped();
        env.clock += 14000;
        var st = send(env, 's1');
        env.clock += 1000;
        fire(env, 15000);
        await flush();
        assert.strictEqual(st.settled, false, 'the disconnect timer does not cancel a 1s-old send');
        env.clock += 15001;
        fire(env, 50);
        await flush();
        assert.strictEqual(st.settled, true, 'the await ends at its own deadline');
        assert.ok(!env.runningChatIds.x, 'no stuck running flag');
        reconnect(env);
        hello(env, [], swRow(8, SW_TAIL));
        fire(env, 50);
        assert.strictEqual(runPosts(env).length, 0, 'no stale run is started');
        assert.strictEqual(countSend(env.chats.x.messages, 's1'), 1, 'the message is still in the chat');
        assert.strictEqual(env.m.syncChatControlsUI('x'), 'continue', 'the chat offers Continue');
        env.m.runAgent('x');                   // Continue
        expectOnePost(env, 's1', 4);
    }, T);

    test('a row the user removed before the reconnect is not brought back', async function() {
        var env = await dropped();
        send(env, 's1');
        env.chats.x.messages.pop();
        reconnect(env);
        hello(env, ['x'], swRow(8));
        assert.strictEqual(countSend(env.chats.x.messages, 's1'), 0);
    }, T);

    test('a post that throws keeps the message for the next attempt', async function() {
        var env = await dropped();
        send(env, 's1');
        reconnect(env);
        env.throwOnPost = true;
        fire(env, 50);
        env.throwOnPost = false;
        hello(env, ['x'], swRow(8, SW_TAIL));
        fire(env, 50);
        expectOnePost(env, 's1', 4);
    }, T);
});
