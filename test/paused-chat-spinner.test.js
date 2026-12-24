// A paused chat / action must not keep the header pill's "Active N" count and
// spinner alive while its own row reads "Paused". Real tools/120-actions.js
// (pill + row state) and real app/020 togglePause via loadModules; stubs only
// for the DOM, chrome and the offscreen pushes.
var PCS_T = { tags: ['unit'], timeout: 15000 };

function pcsEl() {
    var cls = {}, attrs = {};
    return {
        style: {}, title: '', innerHTML: '', textContent: '', offsetWidth: 1, offsetParent: null, pulses: 0, attrs: attrs,
        classList: {
            add: function(c) { cls[c] = true; if (c === 'finish-pulse') this._o.pulses++; },
            remove: function() { for (var i = 0; i < arguments.length; i++) delete cls[arguments[i]]; },
            toggle: function(c, on) { if (on) cls[c] = true; else delete cls[c]; },
            contains: function(c) { return !!cls[c]; }
        },
        setAttribute: function(k, v) { attrs[k] = v; }, getAttribute: function(k) { return attrs[k]; },
        appendChild: function() {}, querySelector: function() { return null; }, querySelectorAll: function() { return []; }
    };
}
function pcsNode() { var e = pcsEl(); e.classList._o = e; return e; }
function pcsDocument(badge) {
    return { addEventListener: function() {}, removeEventListener: function() {}, querySelector: function() { return null; },
        querySelectorAll: function(sel) { return (badge && sel === '.jobs-badge') ? [badge] : []; },
        getElementById: function() { return null; }, createElement: function() { return pcsNode(); }, body: pcsNode() };
}

async function pcsLoad(before, after) {
    var badge = pcsNode(), doc = pcsDocument(badge);
    var m = await loadModules((before || []).concat(['src/js/core/060-ui-constants.js', 'src/js/ui/165-finished-chat-badge.js', 'src/js/ui/180-search.js', 'src/js/tools/120-actions.js'], after || []),
        { lenient: true, globals: { window: fakeWindow({ document: doc }), chrome: fakeChrome(), document: doc,
            setTimeout: function() { return 0; }, clearTimeout: function() {}, setInterval: function() { return 0; }, clearInterval: function() {} } });
    var s = m.__scope;
    s.chats = {}; s.activeActions = {}; s.runningChatIds = {}; s.pausedChats = {}; s._subAgents = {};
    s.isChatPaused = function(id) { return s.pausedChats[id] === true; };
    s.approvals = {};
    s.chatHasPendingApproval = function(id) { return !!s.approvals[id]; };
    s.chatHasPendingPrompt = function() { return false; };
    s.getChatProgressStateFor = function() { return null; };
    s.isTerminalProgressState = function(st) { return st === 'done' || st === 'finished' || st === 'pr_opened' || st === 'finished_with_caveat'; };
    s.renderHomeActiveChats = function() {};
    s._refreshJobsExpandModal = function() {};
    s.t = function(k, v) { return String(k).replace(/\{(\w+)\}/g, function(_, n) { return v && v[n] !== undefined ? v[n] : '{' + n + '}'; }); };
    s.tn = function(n, one, many) { return (n === 1 ? one : many).replace('{count}', n); };
    s.escapeHtml = function(x) { return String(x); };
    s.AgentEvents = { emit: function() {} };
    s.saveChatsToStorage = function() {};
    s.currentChatId = 'other'; s.currentView = 'home';
    s.skills = { sk: { id: 'sk', actions: [{ name: 'act' }] } };
    return { m: m, s: s, badge: badge };
}
function pcsChat(h, id, o) {
    var now = Date.now();
    h.s.chats[id] = Object.assign({ id: id, title: id, createdAt: now - 60000, messages: [{ role: 'user', content: 'x' }], lastResponseAt: now - 1000, lastViewedAt: now }, o || {});
}
function pcsPause(h, id) { h.s.pausedChats[id] = true; h.s.chats[id].pausedByUser = true; }
function pcsSub(h, parent) { h.s._subAgents.s1 = { agent_id: 's1', chat_id: 'subchat', parent_chat_id: parent, root_chat_id: parent, state: 'running' }; }
function pcsAction(h, o) { h.s.activeActions.a1 = Object.assign({ actionId: 'a1', skillId: 'sk', actionName: 'act', state: 'running', startedAt: Date.now() }, o || {}); }
function pcsPill(h) {
    h.m.renderJobsBadge();
    var html = h.badge.innerHTML, n = /jobs-badge-count">(\d+)</.exec(html);
    return { agg: h.badge.attrs['data-agg'], count: n ? +n[1] : 0, spinner: html.indexOf('jobs-badge-spinner') !== -1, bell: html.indexOf('jobs-badge-bell') !== -1 };
}
function pcsIdle(p, why) {
    assert.strictEqual(p.spinner, false, why + ': no spinner');
    assert.strictEqual(p.count, 0, why + ': no Active count');
    assert.ok(p.agg !== 'running', why + ': pill not running, got ' + p.agg);
}

describe('paused chats do not spin the header pill', function() {
    test('paused chat whose running flag is still set', async function() {
        var h = await pcsLoad(); pcsChat(h, 'c'); h.s.runningChatIds.c = true; pcsPause(h, 'c');
        assert.strictEqual(h.m._jobsChatState('c'), 'paused');
        pcsIdle(pcsPill(h), 'paused + running flag');
    }, PCS_T);

    test('paused chat with a sub-agent record still in state running', async function() {
        var h = await pcsLoad(); pcsChat(h, 'c'); pcsSub(h, 'c'); pcsPause(h, 'c');
        assert.strictEqual(h.m._jobsChatState('c'), 'paused');
        pcsIdle(pcsPill(h), 'paused + running sub');
    }, PCS_T);

    test('paused action', async function() {
        var h = await pcsLoad(); pcsAction(h, { _isPaused: true });
        pcsIdle(pcsPill(h), 'paused action');
        // An unseen bell keeps the pill out of its idle early-return, so agg itself is checked.
        pcsChat(h, 'u', { lastResponseAt: Date.now(), lastViewedAt: Date.now() - 5000 });
        h.m.noteChatFinishedUnseen('u', false);
        var p = pcsPill(h);
        assert.strictEqual(p.bell, true); pcsIdle(p, 'paused action + bell');
    }, PCS_T);

    test('running chat, running sub-agent and running action still spin', async function() {
        var h = await pcsLoad(); pcsChat(h, 'c'); h.s.runningChatIds.c = true;
        var p = pcsPill(h);
        assert.strictEqual(h.m._jobsChatState('c'), 'running');
        assert.strictEqual(JSON.stringify([p.agg, p.count, p.spinner]), JSON.stringify(['running', 1, true]));
        h = await pcsLoad(); pcsChat(h, 'c'); pcsSub(h, 'c'); p = pcsPill(h);
        assert.strictEqual(h.m._jobsChatState('c'), 'running');
        assert.strictEqual(JSON.stringify([p.agg, p.count, p.spinner]), JSON.stringify(['running', 1, true]));
        h = await pcsLoad(); pcsAction(h); p = pcsPill(h);
        assert.strictEqual(JSON.stringify([p.agg, p.count, p.spinner]), JSON.stringify(['running', 1, true]));
    }, PCS_T);

    test('one paused plus one running chat counts only the running one', async function() {
        var h = await pcsLoad(); pcsChat(h, 'c'); pcsChat(h, 'd');
        h.s.runningChatIds.c = true; h.s.runningChatIds.d = true; pcsPause(h, 'c');
        var p = pcsPill(h);
        assert.strictEqual(JSON.stringify([p.agg, p.count, p.spinner]), JSON.stringify(['running', 1, true]));
    }, PCS_T);

    test('silent hook window: pill does not spin (unchanged)', async function() {
        var h = await pcsLoad(); pcsChat(h, 'c'); h.s.runningChatIds.c = true; h.m._silentHookChats.c = true;
        pcsIdle(pcsPill(h), 'silent hook');
        assert.ok(h.m._jobsChatState('c') !== 'running');
        // With a live sub the row reads running while the pill stays quiet: existing behaviour.
        pcsSub(h, 'c');
        assert.strictEqual(h.m._jobsChatState('c'), 'running');
        pcsIdle(pcsPill(h), 'silent hook + sub');
    }, PCS_T);

    test('pending approval still outranks pause', async function() {
        var h = await pcsLoad(); pcsChat(h, 'c'); h.s.runningChatIds.c = true; pcsPause(h, 'c'); h.s.approvals.c = true;
        assert.strictEqual(h.m._jobsChatState('c'), 'attention');
        var p = pcsPill(h);
        assert.strictEqual(p.agg, 'attention'); assert.strictEqual(p.spinner, false);
    }, PCS_T);

    test('errored chat still colours the pill', async function() {
        var h = await pcsLoad(); pcsChat(h, 'c', { _lastApiError: { message: 'boom' }, lastActivityAt: Date.now() });
        assert.strictEqual(h.m._jobsChatState('c'), 'error');
        var p = pcsPill(h);
        assert.strictEqual(p.agg, 'error'); assert.strictEqual(p.spinner, false);
    }, PCS_T);

    test('unseen bell of another chat survives next to a paused chat', async function() {
        var h = await pcsLoad(); pcsChat(h, 'c'); h.s.runningChatIds.c = true; pcsPause(h, 'c');
        pcsChat(h, 'u', { lastResponseAt: Date.now(), lastViewedAt: Date.now() - 5000 });
        h.m.noteChatFinishedUnseen('u', false);
        var p = pcsPill(h);
        assert.strictEqual(p.bell, true); pcsIdle(p, 'bell + paused');
    }, PCS_T);
});

describe('finish pulse', function() {
    // An unseen bell keeps the pill out of its idle early-return, so the pulse arm is reachable.
    async function withBell() {
        var h = await pcsLoad();
        pcsChat(h, 'u', { lastResponseAt: Date.now(), lastViewedAt: Date.now() - 5000 });
        h.m.noteChatFinishedUnseen('u', false);
        return h;
    }
    test('pausing the running chat does not fire it', async function() {
        var h = await withBell(); pcsChat(h, 'c'); h.s.runningChatIds.c = true;
        assert.strictEqual(pcsPill(h).agg, 'running');
        pcsPause(h, 'c'); pcsPill(h);
        assert.strictEqual(h.badge.pulses, 0);
        delete h.s.runningChatIds.c; pcsPill(h);
        assert.strictEqual(h.badge.pulses, 0, 'nor when the paused loop exits');
    }, PCS_T);
    test('pausing the running action does not fire it', async function() {
        var h = await withBell(); pcsAction(h);
        assert.strictEqual(pcsPill(h).agg, 'running');
        h.s.activeActions.a1._isPaused = true; pcsPill(h);
        assert.strictEqual(h.badge.pulses, 0);
    }, PCS_T);
    test('a real finish still fires it, even with another chat paused', async function() {
        var h = await withBell(); pcsChat(h, 'c'); pcsPause(h, 'c'); pcsChat(h, 'd'); h.s.runningChatIds.d = true;
        assert.strictEqual(pcsPill(h).agg, 'running');
        delete h.s.runningChatIds.d; pcsPill(h);
        assert.strictEqual(h.badge.pulses, 1);
    }, PCS_T);
});

describe('action chat paused from the chat view', function() {
    // Real togglePause + pauseAction + renderJobsBadge in one scope; nothing here sets _isPaused by hand.
    async function actionChat(extra) {
        var h = await pcsLoad(['src/js/core/030-config.js'], ['src/js/app/020-api-messages.js'].concat(extra || [])), s = h.s;
        s.pausedChatIds = {}; s.UI_ICONS = Object.assign({}, s.UI_ICONS, { play: '', pause: '' });
        s.currentStreamAbortControllers = {}; s.interruptResolversByChatId = {};
        s.hideSnackbar = function() {}; s.runAgent = function() { return Promise.resolve(); };
        s.dispatchChatMeta = function(id, f) { Object.assign(s.chats[id], f); if (f.pausedByUser !== undefined) s.pausedChats[id] = f.pausedByUser === true; };
        s.pushPauseToggleToOffscreen = function() {}; s.pushInterruptToOffscreen = function() {}; s.rejectPendingApprovalsForChat = function() {};
        s.broadcastActionChange = function() {}; s.notifyActionStateChanged = function() {};
        // Real persistActionState over a fake store; like IndexedDB, put() snapshots the record.
        h.puts = [];
        s.actionStateStoreName = 'action_state';
        s.openDatabase = async function() {
            return { transaction: function() { return { objectStore: function(name) {
                return { put: function(rec) { h.puts.push([name, rec.actionId, rec._isPaused]); } };
            } }; } };
        };
        pcsChat(h, 'ac', { isBackground: true }); s.runningChatIds.ac = true;
        pcsAction(h, { chatId: 'ac' });
        s.currentChatId = 'ac'; s.currentView = 'chat';
        // An unseen bell keeps the pill out of its idle early-return, so agg and the pulse are checked too.
        pcsChat(h, 'u', { lastResponseAt: Date.now(), lastViewedAt: Date.now() - 5000 });
        h.m.noteChatFinishedUnseen('u', false);
        return h;
    }
    function spins(h, why) {
        var p = pcsPill(h);
        assert.strictEqual(JSON.stringify([p.agg, p.count, p.spinner]), JSON.stringify(['running', 1, true]), why);
    }
    test('the Pause button is offered, and pausing stops the pill without a finish pulse', async function() {
        var h = await actionChat(); spins(h, 'before pause');
        assert.strictEqual(h.m._chatControlsState('ac'), 'pause');
        h.m.togglePause();
        assert.strictEqual(h.s.pausedChats.ac, true);
        pcsIdle(pcsPill(h), 'paused action chat');
        assert.strictEqual(h.badge.pulses, 0);
    }, PCS_T);
    test('resuming from the chat view spins again', async function() {
        var h = await actionChat(); h.m.togglePause(); pcsIdle(pcsPill(h), 'paused');
        h.m.togglePause(); spins(h, 'after resume');
    }, PCS_T);
    test('pauseAction, then resume from the chat view', async function() {
        var h = await actionChat(); await h.m.pauseAction('a1'); pcsIdle(pcsPill(h), 'pauseAction');
        assert.strictEqual(JSON.stringify(h.puts[h.puts.length - 1]), JSON.stringify(['action_state', 'a1', true]), 'pause is stored');
        var before = h.puts.length;
        h.m.togglePause(); spins(h, 'after chat-view resume');
        for (var i = 0; i < 10; i++) await Promise.resolve(); // togglePause does not await the write
        // A persisted stale flag would re-pause the chat on the next panel reload.
        assert.strictEqual(h.s.activeActions.a1._isPaused, false);
        assert.ok(h.puts.length > before, 'resume writes the action');
        assert.strictEqual(JSON.stringify(h.puts[h.puts.length - 1]), JSON.stringify(['action_state', 'a1', false]), 'resume is stored');
    }, PCS_T);

    // Sending a message unpauses the chat only (app/040), so pauseAction's _isPaused goes stale.
    async function pausedActionChat(extra) {
        var h = await actionChat(extra);
        h.s.chats.ac.actionId = 'a1';
        h.s.chats.ac.messages.push({ role: 'assistant', content: 'y' });
        await h.m.pauseAction('a1');
        assert.strictEqual(h.s.activeActions.a1._isPaused, true);
        return h;
    }
    function lastPut(h) { return JSON.stringify(h.puts[h.puts.length - 1]); }
    test('pauseAction, then a message sent in the chat: the finished run finalizes the action', async function() {
        var h = await pausedActionChat();
        h.m.setChatPausedPersistent('ac', false);
        delete h.s.runningChatIds.ac;
        await h.m.finishActionIfDone('ac');
        assert.strictEqual(h.s.activeActions.a1.state, 'done');
        pcsIdle(pcsPill(h), 'finished action');
        assert.strictEqual(lastPut(h), JSON.stringify(['action_state', 'a1', false]), 'cleared flag is stored');
    }, PCS_T);
    test('a genuinely paused action is not finalized and stays paused', async function() {
        var h = await pausedActionChat();
        delete h.s.runningChatIds.ac;
        await h.m.finishActionIfDone('ac');
        assert.strictEqual(h.s.activeActions.a1.state, 'running');
        assert.strictEqual(h.s.activeActions.a1._isPaused, true);
        assert.strictEqual(lastPut(h), JSON.stringify(['action_state', 'a1', true]));
        pcsIdle(pcsPill(h), 'paused action');
    }, PCS_T);
    test('runStarted clears the stale flag before the pill repaint, only when the chat is not paused', async function() {
        var h = await pausedActionChat(['src/js/app/035-agent-events.js', 'src/js/app/036-agent-event-handlers-page.js']), seen = [];
        h.s.currentChatId = 'other';
        // Records the flag each time the real renderJobsBadge paints the pill.
        var paint = h.badge.setAttribute;
        h.badge.setAttribute = function(k, v) { if (k === 'data-agg') seen.push(h.s.activeActions.a1._isPaused); paint(k, v); };
        h.m.AgentEvents.emit('runStarted', { chatId: 'ac' });
        assert.strictEqual(seen[seen.length - 1], true, 'still paused: flag kept');
        seen = [];
        h.m.setChatPausedPersistent('ac', false);
        h.m.AgentEvents.emit('runStarted', { chatId: 'ac' });
        assert.strictEqual(seen[seen.length - 1], false, 'not paused: cleared before the pill repaint');
        for (var i = 0; i < 10; i++) await Promise.resolve(); // the handler does not await the write
        assert.strictEqual(lastPut(h), JSON.stringify(['action_state', 'a1', false]), 'cleared flag is stored');
    }, PCS_T);
});

describe('togglePause repaints the pill itself', function() {
    test('badge and open dropdown repaint after the paused flag flips, both ways', async function() {
        var doc = pcsDocument(null);
        var m = await loadModules(['src/js/core/030-config.js', 'src/js/app/020-api-messages.js'], { lenient: true, globals: {
            window: fakeWindow({ document: doc }), chrome: fakeChrome(), document: doc,
            setTimeout: function() { return 0; }, clearTimeout: function() {}, setInterval: function() { return 0; }, clearInterval: function() {} } });
        var s = m.__scope, seen = [], drops = 0;
        s.chats = { a: { id: 'a', messages: [{ role: 'user', content: 'go' }] } };
        s.currentChatId = 'a'; s.currentView = 'chat'; s.runningChatIds = {}; s.pausedChats = {}; s.pausedChatIds = {};
        s.UI_ICONS = { play: '', pause: '' }; s.currentStreamAbortControllers = {}; s.interruptResolversByChatId = {};
        s.hideSnackbar = function() {}; s.runAgent = function() { return Promise.resolve(); };
        // Idle parent, live sub: the subs-only pause has no parent runFinished to repaint for it.
        s.SubAgents = { listAll: function() { return [{ agent_id: 's1', chat_id: 'sc', parent_chat_id: 'a', root_chat_id: 'a', state: 'running' }]; } };
        s.dispatchChatMeta = function(id, f) { Object.assign(s.chats[id], f); if (f.pausedByUser !== undefined) s.pausedChats[id] = f.pausedByUser === true; };
        s.pushPauseToggleToOffscreen = function() {}; s.pushInterruptToOffscreen = function() {}; s.rejectPendingApprovalsForChat = function() {};
        s.renderJobsBadge = function() { seen.push(s.pausedChats.a === true); };
        s._getOpenJobsDropdown = function() { return {}; }; s.renderJobsDropdown = function() { drops++; };
        m.togglePause();
        assert.strictEqual(s.chats.a.pausedSubsOnly, true, 'subs-only pause');
        assert.strictEqual(JSON.stringify(seen), JSON.stringify([true])); assert.strictEqual(drops, 1);
        m.togglePause();
        assert.strictEqual(seen[1], false, 'resume repaints with the flag cleared');
        assert.strictEqual(drops, 2);
    }, PCS_T);
});
