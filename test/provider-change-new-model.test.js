// A model added while a chat runs: the worker must reload its model list before the
// next step resolves the new name. Real source: worker/130 (_handlePanelMessage),
// core/030 (provider resolution), app/010 (callOpenRouterStreaming). Only the IDB
// load is faked: it publishes `stored` into the worker's apiProviders.
describe('provider-change for a model the worker has not loaded', function() {
    function tick() { return freshTimeout(0); }
    async function fixture() {
        var stored = [{ name: 'Old', model: 'm' }, { name: 'Other', model: 'm' }], loads = [], calls = [];
        var m = await loadModules(['src/js/core/030-config.js', 'src/js/app/010-llm-streaming.js', 'src/js/worker/000-runtime-globals.js', 'src/js/worker/130-port-bridge.js'], {
            lenient: true, globals: {
                self: {}, window: fakeWindow(), chrome: fakeChrome(), setSetting: async function() {},
                getProviderById: function(n) { return m.__scope.apiProviders.find(function(p) { return p.name === n; }) || null; }, // core/130
                setChatPausedPersistent: function() {}, _swAnswerPendingPromptViaChat: function() { return false; },
                loadApiProviders: function() {
                    return new Promise(function(resolve, reject) {
                        loads.push({ ok: function() { m.__scope.apiProviders = stored.slice(); resolve(); }, soft: resolve, fail: reject });
                    });
                }
            }
        });
        var s = m.__scope;
        s.apiProviders = stored.slice();
        s.currentProvider = 'Old';
        s.chats = { a: { id: 'a', messages: [] } };
        s.runningChatIds = { a: true };
        s.currentStreamAbortControllers = { a: { abort: function() { calls.push('stream'); } } };
        s.interruptResolversByChatId = { a: function() { calls.push('tool'); } };
        return {
            s: s, stored: stored, loads: loads, calls: calls,
            post: function(msg) { m._handlePanelMessage({}, msg); },
            change: function(name, chatId) { m._handlePanelMessage({}, { type: 'provider-change', providerId: name, chatId: chatId || null }); },
            // What the running chat's next step does: resolve the name, then call the model.
            step: async function() {
                var name = m.resolveChatProviderName('a');
                try { await m.callOpenRouterStreaming(name, [], null, null, null, null, null, null, 'a', {}); }
                catch (e) { if (/not found/.test(e.message)) return e.message; }
                return name;
            }
        };
    }
    var opts = { tags: ['unit'], timeout: 10000 };

    test('the next step never fails with "not found", and uses the new model once loaded', async function() {
        var f = await fixture();
        f.stored.push({ name: 'New', model: 'm' });
        f.change('New');
        assert.strictEqual(await f.step(), 'Old');
        assert.strictEqual(f.loads.length, 1);
        f.loads[0].ok(); await tick();
        assert.strictEqual(await f.step(), 'New');
    }, opts);

    test('a known model is adopted at once, without a reload', async function() {
        var f = await fixture();
        f.change('Other', 'a');
        assert.strictEqual(f.s.currentProvider, 'Other');
        assert.strictEqual(f.loads.length, 0);
        assert.deepStrictEqual(f.calls, ['tool', 'stream']);
    }, opts);

    test('the abort waits for the reload', async function() {
        var f = await fixture();
        f.stored.push({ name: 'New', model: 'm' });
        f.change('New', 'a');
        assert.deepStrictEqual(f.calls, []);
        f.loads[0].ok(); await tick();
        assert.strictEqual(f.s.currentProvider, 'New');
        assert.strictEqual(f.s.providerChangedChats.a, 'New');
        assert.deepStrictEqual(f.calls, ['tool', 'stream']);
    }, opts);

    test('rapid changes: the last selection wins whatever order the reloads finish in', async function() {
        var f = await fixture();
        f.stored.push({ name: 'New', model: 'm' }, { name: 'New2', model: 'm' });
        f.change('New'); f.change('New2');
        f.loads[1].ok(); await tick();
        assert.strictEqual(f.s.currentProvider, 'New2');
        f.loads[0].ok(); await tick();
        assert.strictEqual(f.s.currentProvider, 'New2');
        var g = await fixture();
        g.stored.push({ name: 'New', model: 'm' });
        g.change('New', 'a'); g.change('Other');
        g.loads[0].ok(); await tick();
        assert.strictEqual(g.s.currentProvider, 'Other');
        assert.deepStrictEqual(g.calls, ['tool', 'stream'], 'the requested abort still happens');
    }, opts);

    test('a failed reload keeps the working model and does not abort', async function() {
        for (var how of ['fail', 'soft']) {
            var f = await fixture();
            f.stored.push({ name: 'New', model: 'm' });
            f.change('New', 'a');
            f.loads[0][how](new Error('idb down')); await tick();
            assert.strictEqual(await f.step(), 'Old');
            assert.deepStrictEqual(f.calls, []);
        }
    }, opts);

    test('a message sent to the running chat during the reload does not adopt the name early', async function() {
        var f = await fixture();
        f.stored.push({ name: 'New', model: 'm' });
        f.change('New');
        f.post({ type: 'send-message', chatId: 'a', text: 'hi', currentProvider: 'New' });
        assert.strictEqual(f.s.pendingInjectionsByChatId.a.text, 'hi');
        assert.strictEqual(await f.step(), 'Old');
        f.loads[0].ok(); await tick();
        assert.strictEqual(await f.step(), 'New');
    }, opts);
});
