// Turn-off pencil on the hook cards: render, confirm, saved setting, worker copy, next answer.
var WS = args.workspace;
var U = await runFile('test/ui-helpers.js', { workspace: WS }, WS);
var UI = ['src/js/core/055-emoji-shortcodes.js', 'src/js/core/060-ui-constants.js', 'src/js/ui/180-search.js', 'src/js/ui/190-json-format.js',
    'src/js/ui/200-ui-interactions.js', 'src/js/ui/120-ui-utils.js', 'src/js/ui/250-message-render.js'];
var ALLOW = ['smartDocuments', '_isChatInSilentHook', 'currentEditingWidget', 'getDisplayHtmlForMessage', 'isChatRunning', 'AgentEvents', 'updateScrollToBottomButton', 'renderLineageBanner'];
var CARDS = { autoTldr: '.tldr-card', autoCaveat: '.caveat-card', autoLinks: '.links-card', autoFollowups: '.followups' };
function allOn() { return { autoTitle: true, autoTldr: true, autoLinks: true, autoCaveat: true, autoFollowups: true, autoProgress: true, showHookMessages: false }; }
function clone(v) { return JSON.parse(JSON.stringify(v)); }
// Pages given the same store behave like two open tabs: one saved setting, one in-memory copy each.
async function page(answer, hooks, store) {
    var log = { saved: [], pushed: [], confirms: [], infos: [] };
    store = store || { hooksEnabled: hooks || allOn() };
    var chat = { messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a', tldr: 'T', caveat: 'C', links: [{ title: 'L', url: 'https://a.b' }], followups: ['Next'] }] };
    var ui = await U.loadUi(['src/js/core/040-hooks-history.js'].concat(UI), { allowUnstubbed: ALLOW, globals: { showSnackbar: function() {},
        getSetting: async function(k, d) { return k in store ? clone(store[k]) : d; },
        setSetting: async function(k, v) { store[k] = clone(v); log.saved.push([k, clone(v)]); },
        pushHooksSettingsToOffscreen: function(v) { log.pushed.push(clone(v)); },
        chats: { c: chat }, currentChatId: 'c', pendingInjectionsByChatId: {},
        showConfirmModal: async function(title, msg) { log.confirms.push([title, msg]); return typeof answer === 'function' ? answer() : answer; },
        showModal: async function(title, msg) { log.infos.push([title, msg]); } } });
    await ui.loadHooksSettings();
    function html() { var m = chat.messages[1]; return ui.renderCaveatCard(m) + ui.renderTldrCard(m) + ui.renderLinksCard(m) + ui.renderFollowups(chat, 1); }
    return { ui: ui, log: log, html: html, store: store };
}
// The final renderMessages needs the full page; it runs after the setting is saved.
async function click(p, hook) { try { await p.ui.confirmTurnOffHook(hook); } catch (e) { if (!p.log.pushed.length) throw e; } }

describe('hook cards: turn-off pencil', function() {
    afterEach(function() { U.cleanupAll(); });
    test('one labelled pencil per card, outside links and follow-up buttons', async function() {
        var p = await page(true), b = U.frag(p.html());
        Object.keys(CARDS).forEach(function(hook) {
            var btns = b.querySelectorAll(CARDS[hook] + ' .hook-off-btn');
            assert.strictEqual(btns.length, 1, hook);
            assert.strictEqual(btns[0].getAttribute('onclick'), "confirmTurnOffHook('" + hook + "')");
            assert.match(btns[0].getAttribute('aria-label'), /^Turn off .+\?$/);
            assert.ok(btns[0].querySelector('svg'));
            assert.strictEqual(btns[0].parentElement.closest('a, button, [onclick]'), null, 'no clickable ancestor');
        });
    }, { tags: ['unit'] });
    test('hidden at rest; hover, focus and touch reveal it', async function() {
        var p = await page(true), dom = await U.mountDom({ html: p.html(), css: ['src/css/00-tokens.css', 'src/css/03-chat.css'] });
        var css = await loadFile('src/css/03-chat.css', WS);
        if (!window.matchMedia('(hover: none)').matches) assert.strictEqual(U.css(dom.$('.tldr-card .hook-off-btn'), 'opacity'), '0');
        assert.match(css, /:hover \.hook-off-btn, \.hook-off-btn:focus-visible \{ opacity: 1; \}/);
        assert.match(css, /@media \(hover: none\) \{ \.hook-off-btn \{ opacity: 1; \} \}/);
    }, { tags: ['unit'] });
    test('confirm turns off exactly that hook, saves it and pushes it', async function() {
        for (var hook of Object.keys(CARDS)) {
            var p = await page(true), want = allOn();
            want[hook] = false;
            await click(p, hook);
            assert.strictEqual(p.log.confirms.length, 1);
            assert.ok(p.log.confirms[0][0].indexOf(p.ui.hookCardName(hook)) >= 0, 'dialog names it');
            assert.strictEqual(/Pull request/.test(p.log.confirms[0][1]), hook === 'autoLinks');
            assert.deepStrictEqual(p.log.saved, [['hooksEnabled', want]]);
            assert.deepStrictEqual(p.log.pushed, [want]);
            assert.ok(U.frag(p.html()).querySelector(CARDS[hook] + ' .hook-off-btn.is-off'), 'card stays, shown as off');
        }
    }, { tags: ['unit'] });
    test('cancel changes nothing', async function() {
        var p = await page(false);
        await p.ui.confirmTurnOffHook('autoTldr');
        assert.strictEqual(p.log.confirms.length, 1);
        assert.deepStrictEqual([p.log.saved, p.log.pushed, p.store.hooksEnabled], [[], [], allOn()]);
    }, { tags: ['unit'] });
    test('already off: explains it and never turns it back on', async function() {
        var hooks = allOn();
        hooks.autoLinks = false;
        var p = await page(true, hooks);
        await click(p, 'autoLinks');
        assert.deepStrictEqual(p.log.confirms, []);
        assert.strictEqual(p.log.infos.length, 1);
        assert.match(p.log.infos[0][1], /is off.*Pull request links may still appear\. Caveats and follow-ups may appear less often\./);
        assert.strictEqual(p.store.hooksEnabled.autoLinks, false);
    }, { tags: ['unit'] });
    test('two open pages: turning off a second hook keeps the first one off', async function() {
        var a = await page(true), b = await page(true, null, a.store), want = allOn();
        want.autoTldr = want.autoCaveat = false;
        await click(a, 'autoTldr');
        await click(b, 'autoCaveat');
        assert.deepStrictEqual(a.store.hooksEnabled, want, 'saved');
        assert.deepStrictEqual(b.log.pushed[b.log.pushed.length - 1], want, 'sent to the worker');
    }, { tags: ['unit'] });
    test('two open pages: the dialog follows the saved setting, not an old page copy', async function() {
        var a = await page(true), b = await page(true, null, a.store), want = allOn();
        want.autoTldr = false;
        await click(a, 'autoTldr');
        await click(b, 'autoTldr');
        assert.deepStrictEqual([b.log.confirms.length, b.log.infos.length], [0, 1], 'already off elsewhere');
        assert.deepStrictEqual(b.log.pushed[b.log.pushed.length - 1], want, 'worker matches');
        assert.ok(U.frag(b.html()).querySelector('.tldr-card .hook-off-btn.is-off'), 'page matches');
        a.store.hooksEnabled.autoTldr = true; // turned back on in Settings elsewhere
        await click(b, 'autoTldr');
        assert.strictEqual(b.log.confirms.length, 1, 'on again, so it asks');
        assert.strictEqual(a.store.hooksEnabled.autoTldr, false);
    }, { tags: ['unit'] });
    test('another page changes a different hook while the dialog is open: both changes survive', async function() {
        var b, want = allOn();
        want.autoTldr = want.autoCaveat = false;
        var a = await page(async function() { await click(b, 'autoCaveat'); return true; });
        b = await page(true, null, a.store);
        await click(a, 'autoTldr');
        assert.deepStrictEqual([a.log.confirms.length, b.log.saved.length], [1, 1], 'changed during the dialog');
        assert.deepStrictEqual(a.store.hooksEnabled, want, 'saved');
        assert.deepStrictEqual(a.log.pushed, [want], 'sent to the worker');
    }, { tags: ['unit'] });
    test('only the TL;DR and links dialogs warn about caveats and follow-ups', async function() {
        for (var hook of Object.keys(CARDS)) {
            var p = await page(false);
            await p.ui.confirmTurnOffHook(hook);
            assert.strictEqual(/Caveats and follow-ups may appear less often/.test(p.log.confirms[0][1]), hook === 'autoTldr' || hook === 'autoLinks', hook);
        }
    }, { tags: ['unit'] });
    test('the worker takes the pushed setting and the next answer skips that hook', async function() {
        var p = await page(true);
        await click(p, 'autoTldr');
        // Real sender body from app/045, real receiver body from worker/130.
        var posts = [], bridge = await loadFile('src/js/app/045-agent-port-bridge-page.js', WS), port = await loadFile('src/js/worker/130-port-bridge.js', WS);
        var send = bridge.match(/function pushHooksSettingsToOffscreen\(hooks\) \{[\s\S]*?\n\}/)[0];
        new Function('_agentBusPort', 'hooks', send + '; pushHooksSettingsToOffscreen(hooks);')({ postMessage: function(m) { posts.push(m); } }, p.log.pushed[0]);
        assert.strictEqual(posts[0].type, 'hooks-settings');
        var recv = port.match(/case 'hooks-settings':([\s\S]*?)\n            return;/)[1];
        var workerHooks = new Function('msg', 'hooksEnabled', recv + '; return hooksEnabled;')(posts[0], allOn());
        async function prompt(hooks) {
            var runs = [], chats = { c1: { id: 'c1', title: 'New Chat', titleProvisional: true, messages: [{ role: 'user', content: 'q' },
                { role: 'assistant', content: new Array(100).join('long answer ') }] } };
            var w = await loadModules(['src/js/tools/020-tool-execution.js', 'src/js/worker/020-page-stubs.js'], { lenient: true, globals: {
                window: fakeWindow(), chrome: fakeChrome(), chats: chats, hooksEnabled: hooks, _silentHookRunningByChat: {}, runningChatIds: {}, saveChatsToStorage: function() {},
                checkpointMessages: function(r) { return r; }, getEnabledTools: function() { return []; },
                callLLMStreaming: async function(rows) { runs.push(rows[rows.length - 1].content); } } });
            if (w.hooksEnabled && w.hooksEnabled !== hooks) Object.assign(w.hooksEnabled, hooks);
            if (w.chats && w.chats !== chats) w.chats.c1 = chats.c1;
            await w.executeAfterResponseHooks('c1', 0);
            return runs[0] || '';
        }
        assert.match(await prompt(allOn()), /set_tldr/);
        var after = await prompt(workerHooks);
        assert.match(after, /set_chat_title/, 'other hooks still run');
        assert.strictEqual(/set_tldr/.test(after), false);
    }, { tags: ['unit'] });
});
