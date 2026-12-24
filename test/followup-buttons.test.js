// Follow-up buttons: set_followups, its place in the single after-response hook
// request, rendering, and click-to-send through the real sendMessage.
var LONG = 'A long, detailed answer. '.repeat(40);

async function hook(opts) {
    var chat = Object.assign({ id: 'c', title: 'Kept', messages: [{ role: 'user', content: 'Q' }, { role: 'assistant', content: LONG }] }, opts.chat || {});
    var requests = [], events = [];
    var names = ['set_tldr', 'set_caveat', 'set_followups', 'update_action_state'];
    var m = await loadModules(['src/js/tools/020-tool-execution.js', 'src/js/worker/020-page-stubs.js'], { lenient: true, globals: {
        window: fakeWindow(), chrome: fakeChrome(), chats: { c: chat }, runningChatIds: {},
        activeStreamingChatId: null, currentChatId: 'c',
        hooksEnabled: Object.assign({ autoTitle: false, autoTldr: true, autoLinks: false, autoCaveat: true, autoFollowups: true, autoProgress: false }, opts.hooks || {}),
        checkpointMessages: function(rows) { return rows; }, saveChatsToStorage: function() {},
        AgentEvents: { emit: function(n, e) { events.push([n, e]); } },
        getEnabledTools: function() { return names.map(function(n) { return { function: { name: n } }; }); },
        callLLMStreaming: async function(input, a, b, c, done, d, id, metrics) {
            requests.push({ text: input[input.length - 1].content, retry: metrics.retryNames });
            done({ tool_calls: (opts.calls || []).map(function(x) { return { function: { name: x[0], arguments: JSON.stringify(x[1]) } }; }) });
        }
    } });
    await m.executeAfterResponseHooks('c', 0);
    return { m: m, chat: chat, answer: chat.messages[1], requests: requests, events: events };
}
var TLDR = ['set_tldr', { tldr: 'Short' }];

describe('follow-up buttons: hook', function() {
    test('rides in the one combined request and is attached to the answer', async function() {
        var r = await hook({ calls: [TLDR, ['set_followups', { followups: ['Run the tests', 'Open a PR'] }]] });
        assert.strictEqual(r.requests.length, 1);
        assert.match(r.requests[0].text, /1\) provide a TL;DR.*2\) optionally call the set_caveat.*3\) suggest 1 to 4 follow-up prompts/);
        assert.match(r.requests[0].text, /Item 2 — set_caveat — is optional/);
        assert.match(r.requests[0].text, /Item 3 — set_followups — is optional too/);
        assert.deepStrictEqual(r.answer.followups, ['Run the tests', 'Open a PR']);
        assert.strictEqual(r.events.filter(function(e) { return e[0] === 'followupsChanged'; }).length, 1);
    });
    test('a skipped or invalid follow-up call is never retried', async function() {
        var skipped = await hook({ calls: [TLDR] });
        var invalid = await hook({ calls: [TLDR, ['set_followups', { followups: [' '] }]] });
        assert.strictEqual(skipped.requests.length, 1);
        assert.strictEqual(invalid.requests.length, 1);
        assert.strictEqual(invalid.answer.followups, undefined);
    });
    test('a missing TL;DR is retried without asking for follow-ups again', async function() {
        var r = await hook({ calls: [] });
        assert.deepStrictEqual(r.requests.map(function(x) { return x.retry; }), [undefined, ['set_tldr']]);
        assert.strictEqual(r.requests[1].text.indexOf('set_followups'), -1);
    });
    test('never forces a run; off and background chats do not ask', async function() {
        assert.strictEqual((await hook({ hooks: { autoTldr: false } })).requests.length, 0);
        var off = await hook({ hooks: { autoFollowups: false }, calls: [TLDR] });
        assert.strictEqual(off.requests[0].text.indexOf('set_followups'), -1);
        var bg = await hook({ hooks: { autoTitle: true }, chat: { isBackground: true, title: 'New Chat' } });
        assert.ok(bg.requests.length > 0);
        assert.strictEqual(bg.requests[0].text.indexOf('set_followups'), -1);
    });
    test('validation: trims, dedupes, caps at 4, drops over-long, fails when empty', async function() {
        var m = (await hook({ hooks: { autoTldr: false } })).m;
        assert.deepStrictEqual(m.sanitizeFollowups([' a  b ', 'A b', '', 7, 'x'.repeat(81), 'y'.repeat(80), 'c', 'd', 'e']), ['a b', 'y'.repeat(80), 'c', 'd']);
        [undefined, 'text', [], ['  ', 'x'.repeat(81)]].forEach(function(v) {
            var r = m.executeSetFollowups({ followups: v }, { chatId: 'c' });
            assert.strictEqual(r.success, false);
            assert.ok(r.error);
        });
    });
    test('setting: default on, migrated on, explicit off kept, and off hides the tool', async function() {
        for (var path of ['src/js/core/040-hooks-history.js', 'src/js/worker/020-page-stubs.js']) {
            for (var c of [[{ autoTitle: true }, true], [{ autoFollowups: false }, false]]) {
                var saved = Object.assign({}, c[0]);
                var m = await loadModules([path], { lenient: true, globals: { window: fakeWindow(), chrome: fakeChrome(), getSetting: async function() { return saved; } } });
                if (c[1]) assert.strictEqual(m.hooksEnabled.autoFollowups, true, path);
                await m.loadHooksSettings();
                assert.strictEqual(saved.autoFollowups, c[1], path);
            }
        }
        for (var on of [true, false]) {
            var p = await loadModules(['src/js/core/070-permissions.js', 'src/js/core/080-tools.js', 'src/js/worker/025-permissions-helpers.js'], { lenient: true, globals: {
                window: fakeWindow(), chrome: fakeChrome(), self: {}, chats: { c: { id: 'c', messages: [] } }, hooksEnabled: { autoFollowups: on },
                toolPermissions: {}, instancePermissions: {}, sessionPermissions: {}, INSTANCE_PERMISSION_KEYS: ['browser:read'],
                getInstanceToolPermission: function() { return 'allow'; }, getToolPermission: function() { return 'allow'; } } });
            assert.strictEqual(p.getEnabledTools('c').some(function(x) { return x.function.name === 'set_followups'; }), on);
        }
    });
});

async function page(opts) {
    opts = opts || {};
    var chat = { id: 'c', messages: [{ role: 'user', content: 'Q' }, { role: 'assistant', content: 'A', followups: opts.followups || ['Run the tests', 'Open a PR'] }] };
    var input = { value: 'my draft', style: {}, focus: function() {} };
    var g = { window: fakeWindow(), chrome: fakeChrome(), chats: { c: chat }, currentChatId: 'c', hooksEnabled: {}, UI_ICONS: { edit: '' }, t: function(s) { return s; },
        escapeHtml: function(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); },
        document: { getElementById: function() { return input; } }, pendingInjectionsByChatId: {}, runningChatIds: opts.running ? { c: true } : {},
        pendingImageAttachments: [{ name: 'draft.png', base64: 'x' }], chatPendingTexts: { c: 'my draft' }, getCurrentPendingContext: function() { return 'c'; },
        persistPendingTextsToStorage: function() {}, currentEditingWidget: null, pausedChats: {}, setChatPausedPersistent: function() {},
        pendingInjection: null, pendingInjectionImages: null, stickToBottom: false, paused: false, isRunning: false, activeStreamingChatId: null,
        userInterruptedChats: {}, currentStreamAbortControllers: {}, interruptResolversByChatId: {},
        injectInterruptedToolResults: function() { return false; }, consumeWidgetComposerTarget: function() { throw new Error('draft target consumed'); },
        clearPendingImages: function() { throw new Error('draft attachments cleared'); }, composerResetInput: function() { throw new Error('draft wiped'); },
        buildAttachmentLabel: function(a) { return a.length ? 'attached' : ''; }, updateChatTitle: function() {}, saveChatsToStorage: function() {},
        renderChatList: function() {}, syncPauseButtonUI: function() {}, showSpinner: function() {}, showSnackbar: function() {},
        runs: 0, runAgent: async function() { g.runs++; }, posts: [], _agentBusPort: { postMessage: function(x) { g.posts.push(x); } } };
    // renderMessages itself is not under test here.
    var send = await loadModules(['src/js/app/040-send-message.js'], { lenient: true, globals: Object.assign({ renderMessages: function() {} }, g) });
    var ui = await loadModules(['src/js/ui/250-message-render.js'], { lenient: true, globals: Object.assign({}, g, { sendMessage: send.sendMessage }) });
    function draftIntact() { return input.value === 'my draft' && g.chatPendingTexts.c === 'my draft'; }
    return { ui: ui, g: g, chat: chat, draftIntact: draftIntact };
}

describe('follow-up buttons: page', function() {
    test('renders real buttons, escapes model text and keeps it out of handlers', async function() {
        var p = await page({ followups: ['<img src=x onerror=alert(1)>', "a'); alert(1); ('"] });
        var html = p.ui.renderFollowups(p.chat, 1);
        var box = document.createElement('template');
        box.innerHTML = html;
        var b = box.content.querySelectorAll('button[type="button"].followup-btn');
        assert.strictEqual(b.length, 2);
        assert.strictEqual(box.content.querySelector('img'), null);
        assert.strictEqual(b[0].textContent, p.chat.messages[1].followups[0]);
        assert.deepStrictEqual(Array.from(b).map(function(x) { return x.getAttribute('onclick'); }), ['sendFollowup(1, 0, this)', 'sendFollowup(1, 1, this)']);
    });
    test('shows only on the latest answer', async function() {
        var p = await page(), rows = p.chat.messages;
        assert.ok(p.ui.renderFollowups(p.chat, 1));
        rows.push({ role: 'assistant', content: '', isSummary: true });
        assert.ok(p.ui.renderFollowups(p.chat, 1), 'metrics row does not hide them');
        p.g.pendingInjectionsByChatId.c = { text: 'queued' };
        assert.strictEqual(p.ui.renderFollowups(p.chat, 1), '', 'queued message');
        delete p.g.pendingInjectionsByChatId.c;
        rows.push({ role: 'user', content: 'Next' });
        assert.strictEqual(p.ui.renderFollowups(p.chat, 1), '', 'newer user message');
    });
    test('double click sends the exact text once and keeps the draft and attachments', async function() {
        var p = await page();
        await Promise.all([p.ui.sendFollowup(1, 1, { textContent: 'Open a PR' }), p.ui.sendFollowup(1, 1, { textContent: 'Open a PR' })]);
        await p.ui.sendFollowup(1, 0, { textContent: 'Run the tests' });
        assert.deepStrictEqual(p.chat.messages.slice(2).map(function(m) { return [m.role, m.content]; }), [['user', 'Open a PR']]);
        assert.ok(p.draftIntact());
    });
    test('while a run is live it is queued once, without the draft attachments', async function() {
        var p = await page({ running: true });
        await Promise.all([p.ui.sendFollowup(1, 0), p.ui.sendFollowup(1, 0)]);
        assert.deepStrictEqual(p.g.posts.map(function(x) { return [x.type, x.chatId, x.text, x.images]; }), [['send-message', 'c', 'Run the tests', []]]);
        assert.strictEqual(p.g.pendingInjectionsByChatId.c.text, 'Run the tests');
        assert.ok(p.draftIntact());
    });
    test('a button whose text no longer matches its row sends nothing', async function() {
        var p = await page();
        await p.ui.sendFollowup(1, 0, { textContent: 'Something else' });
        assert.strictEqual(p.chat.messages.length, 2);
    });
});
