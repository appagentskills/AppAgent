// Pin chat follows "Continue in a new chat": the pin always sits on the
// newest chat of a continuation chain (core/070 lineage pin helpers).
describe('pin chat x lineage', function() {
    async function load(chatsMap) {
        return loadModules(['src/js/core/070-permissions.js'], { globals: { chats: chatsMap }, lenient: true });
    }
    function chain() {
        return {
            a: { id: 'a', continuedTo: 'b', pinned: true },
            b: { id: 'b', continuedFrom: 'a', continuedTo: 'c' },
            c: { id: 'c', continuedFrom: 'b' },
            z: { id: 'z', pinned: true }
        };
    }

    test('pin target is the newest live chat of the chain', async function() {
        var m = await load(chain());
        assert.strictEqual(m.resolvePinTarget('a'), 'c');
        assert.strictEqual(m.resolvePinTarget('b'), 'c');
        assert.strictEqual(m.resolvePinTarget('z'), 'z');
    }, { tags: ['unit'], timeout: 4000 });

    test('a pin on an old chat marks the whole chain pinned', async function() {
        var m = await load(chain());
        assert.strictEqual(m.isChatPinned('c'), true);
        assert.strictEqual(m.isChatPinned('b'), true);
    }, { tags: ['unit'], timeout: 4000 });

    test('pinning any chain member pins only the newest chat', async function() {
        var cs = chain(); cs.a.pinned = false;
        var m = await load(cs);
        assert.deepStrictEqual(m.planLineagePin('a', true), { c: true });
    }, { tags: ['unit'], timeout: 4000 });

    test('unpinning clears every pinned chain member', async function() {
        var cs = chain(); cs.c.pinned = true;
        var m = await load(cs);
        assert.deepStrictEqual(m.planLineagePin('b', false), { a: false, c: false });
    }, { tags: ['unit'], timeout: 4000 });

    test('heal moves a stale pin to the newest continuation', async function() {
        var m = await load(chain());
        assert.deepStrictEqual(m.planPinnedLineageHeal(), { a: false, c: true });
    }, { tags: ['unit'], timeout: 4000 });

    test('a deleted head falls back to the newest live chat', async function() {
        var cs = chain(); cs.c._deleted = true;
        var m = await load(cs);
        assert.strictEqual(m.resolvePinTarget('a'), 'b');
        assert.deepStrictEqual(m.planPinnedLineageHeal(), { a: false, b: true });
    }, { tags: ['unit'], timeout: 4000 });

    test('a chain persisted with only continuedFrom is followed forward (after reload)', async function() {
        var m = await load({
            a: { id: 'a', pinned: true },
            b: { id: 'b', continuedFrom: 'a' },
            c: { id: 'c', continuedFrom: 'b' }
        });
        assert.strictEqual(m.resolveLineageHead('a'), 'c');
        assert.strictEqual(m.resolvePinTarget('a'), 'c');
        assert.strictEqual(m.isChatPinned('c'), true);
        assert.deepStrictEqual(m.planPinnedLineageHeal(), { a: false, c: true });
    }, { tags: ['unit'], timeout: 4000 });

    test('continuedFrom fallback picks the newest successor, skips deleted, and is cycle-safe', async function() {
        var m = await load({
            a: { id: 'a', createdAt: 1 },
            x: { id: 'x', continuedFrom: 'a', createdAt: 5 },
            y: { id: 'y', continuedFrom: 'a', createdAt: 9 },
            z: { id: 'z', continuedFrom: 'a', createdAt: 99, _deleted: true },
            p: { id: 'p', continuedFrom: 'q' },
            q: { id: 'q', continuedFrom: 'p' }
        });
        assert.strictEqual(m.resolveLineageHead('a'), 'y');
        var head = m.resolveLineageHead('p');
        assert.ok(head === 'p' || head === 'q', 'cycle terminates: ' + head);
        assert.ok(m.getLineageChatIds('p').length <= 2);
    }, { tags: ['unit'], timeout: 4000 });

    test('isChatPinHolder is true only on the newest chat of a pinned chain', async function() {
        var m = await load(chain());
        assert.strictEqual(m.isChatPinHolder('c'), true);
        assert.strictEqual(m.isChatPinHolder('a'), false);
        assert.strictEqual(m.isChatPinHolder('b'), false);
        assert.strictEqual(m.isChatPinHolder('z'), true);
    }, { tags: ['unit'], timeout: 4000 });
});

describe('pin controls on an old chat of a pinned chain read Unpin', function() {
    function fakeDocument() {
        return { addEventListener: function() {}, removeEventListener: function() {}, querySelector: function() { return null; }, querySelectorAll: function() { return []; }, getElementById: function() { return null; }, createElement: function() { return { style: {}, classList: { add: function() {}, remove: function() {} }, setAttribute: function() {}, appendChild: function() {} }; }, body: { appendChild: function() {}, classList: { add: function() {}, remove: function() {} } } };
    }
    async function loadUi() {
        var doc = fakeDocument();
        var m = await loadModules(['src/js/core/060-ui-constants.js', 'src/js/core/070-permissions.js', 'src/js/ui/165-finished-chat-badge.js', 'src/js/ui/180-search.js', 'src/js/tools/120-actions.js'],
            { lenient: true, globals: { window: fakeWindow({ document: doc }), chrome: fakeChrome(), document: doc } });
        m.__scope.chats = {
            a: { id: 'a', title: 'Old', messages: [{ role: 'user', content: 'x' }], continuedTo: 'b' },
            b: { id: 'b', title: 'New', messages: [{ role: 'user', content: 'y' }], continuedFrom: 'a', pinned: true },
            u: { id: 'u', title: 'Other', messages: [{ role: 'user', content: 'z' }] }
        };
        m.__scope.currentChatId = 'u';
        m.__scope.currentView = 'home';
        m.__scope.runningChatIds = {};
        m.__scope.t = function(s) { return s; };
        m.__scope.chatHasPendingApproval = function() { return false; };
        m.__scope.chatHasPendingItems = function() { return false; };
        return m;
    }

    test('jobs pin button and row buttons treat the old chat as pinned', async function() {
        var m = await loadUi();
        assert.ok(m._jobsPinBtnHtml(m.__scope.chats.a).indexOf('Unpin chat') !== -1, 'old chat row offers Unpin');
        assert.ok(m._jobsPinBtnHtml(m.__scope.chats.u).indexOf('Pin chat') !== -1);
        assert.strictEqual(m._jobsRowButtons(m.__scope.chats.a, false, false).indexOf('dismissChatFromJobs'), -1, 'no remove on a pinned chain');
        assert.ok(m._jobsRowButtons(m.__scope.chats.u, false, false).indexOf('dismissChatFromJobs') !== -1);
    }, { tags: ['unit'], timeout: 8000 });

    test('sidebar dropdown on the old chat reads Unpin Chat', async function() {
        var m = await loadUi();
        var html = m.renderChatItem(m.__scope.chats.a);
        assert.ok(html.indexOf('Unpin Chat') !== -1, 'sidebar row offers Unpin Chat');
        assert.ok(m.renderChatItem(m.__scope.chats.u).indexOf('Pin Chat') !== -1);
    }, { tags: ['unit'], timeout: 8000 });
});

describe('pin chat x lineage: delete carry + visible holders', function() {
    async function load(chatsMap) {
        return loadModules(['src/js/core/070-permissions.js'], { globals: { chats: chatsMap }, lenient: true });
    }
    function chain() {
        return {
            a: { id: 'a', continuedTo: 'b', pinned: true },
            b: { id: 'b', continuedFrom: 'a', continuedTo: 'c' },
            c: { id: 'c', continuedFrom: 'b' },
            z: { id: 'z', pinned: true }
        };
    }

    test('deleting the pinned newest chat carries the pin to the surviving head (deleteChat sequence)', async function() {
        var cs = { a: { id: 'a', continuedTo: 'b' }, b: { id: 'b', continuedFrom: 'a', pinned: true } };
        var m = await load(cs);
        var carryTo = m.resolveLineageHead('b') === 'b' ? null : m.resolveLineageHead('b');
        var ul = m.unlinkLineageChat('b') || {};
        if (!carryTo && ul.prev) carryTo = m.resolveLineageHead(ul.prev);
        var wasPin = m.isChatPinned('b');
        delete cs.b;
        assert.strictEqual(wasPin, true);
        assert.strictEqual(carryTo, 'a');
        assert.strictEqual(m.isChatPinned('a'), false, 'pin lost without the carry');
        var plan = m.planLineagePin('a', true);
        assert.deepStrictEqual(plan, { a: true });
        cs.a.pinned = plan.a;
        assert.strictEqual(m.isChatPinned('a'), true);
        assert.strictEqual(m.isChatPinHolder('a'), true);
    }, { tags: ['unit'], timeout: 4000 });

    test('pinHoldersAmong: newest VISIBLE chat of a pinned chain holds it, once per chain', async function() {
        var m = await load(chain());
        assert.deepStrictEqual(m.pinHoldersAmong(['a', 'b', 'c', 'z']), { a: false, b: false, c: true, z: true });
        // a search hides the real holder c: b lists as pinned, a does not
        assert.deepStrictEqual(m.pinHoldersAmong(['a', 'b']), { a: false, b: true });
        assert.deepStrictEqual(m.pinHoldersAmong(['a']), { a: true });
        var cs = chain(); cs.a.pinned = false; cs.z.pinned = false;
        var m2 = await load(cs);
        assert.deepStrictEqual(m2.pinHoldersAmong(['a', 'b', 'z']), { a: false, b: false, z: false });
    }, { tags: ['unit'], timeout: 4000 });
});
