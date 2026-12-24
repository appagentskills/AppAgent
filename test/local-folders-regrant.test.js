// Re-grant of a connected folder whose stored handle never answers (observed live:
// queryPermission pending forever). Real tools/170 + real tools/110, fake handles.

function rgNever() { return new Promise(function() {}); }
function rgErr(name, msg) { var e = new Error(msg || name); e.name = name; return e; }
// o.query / o.request: function(mode) -> state | promise (default 'granted').
function rgDir(name, o) {
    o = o || {};
    var calls = [];
    var h = {
        kind: 'directory', name: name, calls: calls,
        queryPermission: function(m) { calls.push('q:' + m.mode); return Promise.resolve(o.query ? o.query(m.mode) : 'granted'); },
        requestPermission: function(m) { calls.push('r:' + m.mode); if (o.throwSync) throw o.throwSync; return Promise.resolve(o.request ? o.request(m.mode) : 'granted'); }
    };
    if (o.isSameEntry) h.isSameEntry = o.isSameEntry;
    return h;
}
function rgHung(name, o) { return rgDir(name, Object.assign({ query: rgNever, request: rgNever, isSameEntry: rgNever }, o || {})); }
function rgDeps(st, extra) {
    return Object.assign({
        permissionTimeoutMs: 40,
        readRow: async function() { return st.rows; },
        writeRow: async function(l) { st.writes++; st.rows = l; }
    }, extra || {});
}
function rgState(handle, access) { return { writes: 0, rows: [{ id: 'lf_t', label: 'My test', access: access || 'readwrite', handle: handle, addedAt: 7 }] }; }

describe('local folders: re-grant core', function() {
    var m;
    beforeEach(async function() { m = await runFile('src/js/tools/170-local-folders.js'); });
    async function regrant(h, extra, opts) { m.lfSetDeps(rgDeps(rgState(h), extra)); return m.regrantLocalFolder('lf_t', opts); }

    test('the request starts without waiting for the query; an already granted handle is granted', async function() {
        var h = rgDir('test');
        m.lfSetDeps(rgDeps(rgState(h)));
        var p = m._lfRequestPermission(h, 'readwrite');
        assert.deepStrictEqual(h.calls, ['q:readwrite', 'r:readwrite'], 'both called synchronously');
        assert.strictEqual(await p, 'granted');
        assert.strictEqual(await regrant(rgDir('test')), 'granted');
    }, { tags: ['unit'] });

    test('hung query, working request: granted once the query answers, unresponsive if it never does', async function() {
        var ok = false;
        var heals = rgDir('test', { query: function() { return ok ? 'granted' : rgNever(); }, request: function() { ok = true; return 'granted'; } });
        assert.strictEqual(await regrant(heals), 'granted');
        assert.strictEqual(await regrant(rgHung('test', { request: null })), 'unresponsive', 'a later refresh could never see the grant');
    }, { tags: ['unit'] });

    test('both hung: unresponsive after the query timeout', async function() {
        var t0 = Date.now();
        assert.strictEqual(await regrant(rgHung('test')), 'unresponsive');
        assert.ok(Date.now() - t0 < 2000, 'bounded');
    }, { tags: ['unit'] });

    test('prompt left open longer than the query timeout is not a hang', async function() {
        var h = rgDir('test', { query: function() { return 'prompt'; }, request: function() { return sleep(200).then(function() { return 'granted'; }); } });
        assert.strictEqual(await regrant(h), 'granted');
    }, { tags: ['unit'] });

    test('a prompt never answered stops waiting at the cap; a late answer reaches onLate', async function() {
        var answer, late = [];
        var h = rgDir('test', { query: function() { return 'prompt'; }, request: function() { return new Promise(function(r) { answer = r; }); } });
        assert.strictEqual(await regrant(h, { permissionRequestCapMs: 80 }, { onLate: function(s) { late.push(s); } }), 'prompt');
        answer('granted');
        await sleep(5);
        assert.deepStrictEqual(late, ['granted']);
    }, { tags: ['unit'] });

    test('denied stays denied; a throwing request surfaces its error, or unresponsive on a hung handle', async function() {
        function prompt() { return 'prompt'; }
        assert.strictEqual(await regrant(rgDir('test', { query: prompt, request: function() { return 'denied'; } })), 'denied');
        var boom = rgErr('SecurityError', 'User activation is required');
        await assert.rejects(regrant(rgDir('test', { query: prompt, throwSync: boom })), /User activation is required/);
        await assert.rejects(regrant(rgDir('test', { query: prompt, request: function() { return Promise.reject(boom); } })), /User activation is required/);
        assert.strictEqual(await regrant(rgDir('test', { throwSync: boom })), 'granted', 'the query says it is granted');
        assert.strictEqual(await regrant(rgHung('test', { throwSync: boom })), 'unresponsive');
    }, { tags: ['unit'] });

    test('repick: the picker opens synchronously; the handle is replaced on the same id, label, access and addedAt', async function() {
        var st = rgState(rgHung('test')), fresh = rgDir('test'), modes = [];
        m.lfSetDeps(rgDeps(st, { showDirectoryPicker: function(o) { modes.push(o.mode); return Promise.resolve(fresh); } }));
        var p = m.repickLocalFolder('lf_t', { access: 'readwrite' });
        assert.deepStrictEqual(modes, ['readwrite'], 'picker called before any await');
        var e = await p;
        assert.strictEqual(e.permission, 'granted');
        assert.strictEqual(st.rows.length, 1);
        assert.strictEqual(st.rows[0].handle, fresh);
        assert.deepStrictEqual([st.rows[0].id, st.rows[0].label, st.rows[0].access, st.rows[0].addedAt], ['lf_t', 'My test', 'readwrite', 7]);
        assert.strictEqual(await m.localFolderPermissionState('lf_t'), 'granted', 'a refresh sees the grant');
    }, { tags: ['unit'], timeout: 5000 });

    test('repick: cancel and an unconfirmed mismatch change nothing; a confirmed mismatch replaces', async function() {
        var old = rgHung('test'), st = rgState(old), asked = [], pick = function() { return Promise.reject(rgErr('AbortError')); };
        m.lfSetDeps(rgDeps(st, { showDirectoryPicker: function() { return pick(); } }));
        assert.strictEqual(await m.repickLocalFolder('lf_t', { access: 'readwrite' }), null, 'cancelled');
        pick = function() { return Promise.resolve(rgDir('other')); };
        assert.strictEqual(await m.repickLocalFolder('lf_t', { access: 'readwrite' }), null, 'no confirm callback = refused');
        assert.strictEqual(await m.repickLocalFolder('lf_t', { access: 'readwrite', confirmMismatch: async function(i) { asked.push(i); return false; } }), null);
        assert.deepStrictEqual(asked, [{ picked: 'other', folder: 'test' }]);
        assert.strictEqual(st.writes, 0);
        assert.strictEqual(st.rows[0].handle, old);
        await m.repickLocalFolder('lf_t', { access: 'readwrite', confirmMismatch: async function() { return true; } });
        assert.strictEqual(st.rows[0].handle.name, 'other');
        // Same name, but the browser says it is another folder: also a mismatch.
        var st2 = rgState(rgDir('test', { isSameEntry: async function() { return false; } }));
        m.lfSetDeps(rgDeps(st2, { showDirectoryPicker: async function() { return rgDir('test'); } }));
        assert.strictEqual(await m.repickLocalFolder('lf_t', { access: 'readwrite' }), null);
        assert.strictEqual(st2.writes, 0);
    }, { tags: ['unit'], timeout: 10000 });

    test('local_folder request: a hung handle ends in an actionable error, not an endless wait', async function() {
        m.lfSetDeps(rgDeps(rgState(rgHung('test')), { promptUser: async function(a, o) { return { success: true, values: {}, gesture: o.onSubmitSync({}) }; } }));
        var r = await m.executeLocalFolder({ action: 'request', folder: 'lf_t' });
        assert.strictEqual(r.success, false);
        assert.strictEqual(r.permission, 'unresponsive');
        assert.match(r.error, /Choose folder again/);
    }, { tags: ['unit'] });
});

describe('documents page: Re-grant buttons (real folder module)', function() {
    var U, m, st, snacks, confirms, confirmAnswer, picker;
    async function load(handle, access) {
        var WS = args.workspace;
        U = await runFile('test/ui-helpers.js', { workspace: WS }, WS);
        st = rgState(handle, access); snacks = []; confirms = []; confirmAnswer = false;
        picker = function() { return Promise.resolve(rgDir('test')); };
        function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
        m = await U.loadUi(['src/js/core/060-ui-constants.js', 'src/js/ui/120-ui-utils.js', 'src/js/tools/170-local-folders.js', 'src/js/tools/110-smart-documents.js'], { globals: {
            chats: {}, currentChatId: 'c1', currentView: 'documents', escDisplay: esc, escapeHtml: esc,
            appStorage: { getItem: function() { return null; }, setItem: function() {} },
            showSnackbar: function(msg, kind) { snacks.push([kind, msg]); },
            showConfirmModal: async function(title, msg) { confirms.push([title, msg]); return confirmAnswer; }
        }, allowUnstubbed: ['chrome'] }); // typeof-probed by tools/170 for share links only
        m.lfSetDeps(rgDeps(st, { showDirectoryPicker: function(o) { return picker(o); } }));
        await U.mountDom({ html: '<div id="documents-list" class="sdoc-rail-layout"><nav class="sdoc-rail" id="documents-sources"></nav>' +
            '<div class="sdoc-pane" id="sdoc-pane"><div class="sdoc-pane-head" id="sdoc-pane-head"></div><span id="documents-count"></span><div id="documents-items"></div></div></div>' });
        await m.sdocRefreshSources();
        m.sdocSelectSource('lf:lf_t');
        await until(function() { return rowBtn(); });
    }
    async function until(fn) { for (var i = 0; i < 200 && !fn(); i++) await sleep(5); return fn(); }
    function headBtn(kind) { return document.querySelector('#sdoc-pane-head [data-fk="' + kind + ':lf:lf_t"]'); }
    function rowBtn() { return document.querySelector('#documents-items .sdoc-src-note.warn button'); }
    function click(b) { return U.fireInline(b, 'click', m); }
    var MSG = 'My test is not responding. Choose the folder again to reconnect it.';

    test('pane head: hung folder -> busy -> message + Choose folder again -> reconnected on the same id', async function() {
        await load(rgHung('test'));
        try {
            assert.strictEqual(headBtn('regrant').textContent, 'Re-grant');
            click(headBtn('regrant'));
            assert.ok(headBtn('regrant').disabled, 'busy while waiting');
            await until(function() { return headBtn('repick'); });
            assert.deepStrictEqual(snacks, [['error', MSG]]);
            assert.strictEqual(headBtn('repick').textContent, 'Choose folder again');
            assert.ok(rowBtn().parentNode.textContent.indexOf(MSG) !== -1, 'warning row explains it');
            // Cancel: nothing changes, the button is usable again.
            var opened = 0;
            picker = function() { opened++; return Promise.reject(rgErr('AbortError')); };
            click(headBtn('repick'));
            assert.strictEqual(opened, 1, 'picker opened synchronously in the click');
            assert.ok(await until(function() { return headBtn('repick') && !headBtn('repick').disabled; }));
            assert.strictEqual(st.writes, 0);
            picker = function() { return Promise.resolve(rgDir('test')); };
            click(headBtn('repick'));
            assert.ok(await until(function() { var s = m.sdocSrcById('lf:lf_t'); return s && s.permission === 'granted'; }), 'granted after the refresh');
            assert.deepStrictEqual(snacks[1], ['success', 'Connected My test']);
            assert.strictEqual(st.rows[0].id, 'lf_t');
            assert.ok(!headBtn('repick') && !headBtn('regrant'));
        } finally { U.cleanupAll(); }
    }, { tags: ['unit'], timeout: 15000 });

    test('warning row: Re-grant, then a different folder asks before replacing', async function() {
        await load(rgHung('test'));
        try {
            assert.strictEqual(rowBtn().textContent, 'Re-grant');
            click(rowBtn());
            await until(function() { return rowBtn() && rowBtn().textContent === 'Choose folder again'; });
            assert.strictEqual(rowBtn().textContent, 'Choose folder again');
            picker = function() { return Promise.resolve(rgDir('<b>other')); };
            click(rowBtn());
            assert.ok(await until(function() { return confirms.length && !rowBtn().disabled; }));
            assert.deepStrictEqual(confirms, [['Use this folder?', 'The chosen folder (&lt;b&gt;other) is not the one connected before (test). Use it anyway?']]);
            assert.strictEqual(st.writes, 0, 'declined: nothing stored');
        } finally { U.cleanupAll(); }
    }, { tags: ['unit'], timeout: 15000 });

    test('a responsive folder: denied and request errors are shown and Re-grant stays', async function() {
        var h = rgDir('test', { query: function() { return 'prompt'; }, request: function() { return 'denied'; } });
        await load(h);
        try {
            click(headBtn('regrant'));
            await until(function() { return snacks.length && headBtn('regrant') && !headBtn('regrant').disabled; });
            assert.deepStrictEqual(snacks, [['error', 'Access was not granted (denied)']]);
            h.requestPermission = function() { throw rgErr('SecurityError', 'no activation'); };
            click(headBtn('regrant'));
            await until(function() { return snacks.length > 1; });
            assert.deepStrictEqual(snacks[1], ['error', 'Re-grant failed: no activation']);
            assert.ok(!headBtn('regrant').disabled);
        } finally { U.cleanupAll(); }
    }, { tags: ['unit'], timeout: 15000 });

    test('other callers on a hung folder: Allow writing rolls back, Upload writes nothing; both offer the recovery', async function() {
        await load(rgHung('test'), 'read');
        try {
            await click(headBtn('access')).result;
            await until(function() { return headBtn('repick'); });
            assert.strictEqual(st.rows[0].access, 'read', 'rolled back');
            assert.deepStrictEqual(snacks, [['error', MSG]]);
            assert.ok(headBtn('repick'));
        } finally { U.cleanupAll(); }
        await load(rgHung('test'));
        try {
            var r = await m.sdocUploadToSource(m.sdocSrcById('lf:lf_t'), [new File(['x'], 'a.txt')]);
            assert.deepStrictEqual(r, { uploaded: 0, failed: [] });
            assert.deepStrictEqual(snacks, [['error', MSG]]);
            assert.ok(headBtn('repick'));
        } finally { U.cleanupAll(); }
    }, { tags: ['unit'], timeout: 15000 });
});
