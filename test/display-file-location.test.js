// Chat file card: Open through the Agent Files opener, grid Open, Open in folder.
// tools/090-display-templates.js + sdocPreviewFile / sdocRevealFile (tools/110).

describe('display file location', function() {
    async function load(o) {
        o = o || {};
        var WS = args.workspace, U = await runFile('test/ui-helpers.js', { workspace: WS }, WS);
        var log = { snack: [], stat: [], lists: 0, opened: [] };
        var files = o.files || {};
        var get = async function(folder, path) {
            path = path.split('/').filter(Boolean).join('/');
            log.stat.push(folder + ':' + path);
            if (!files[path]) { var e = new Error('missing'); e.code = 'NOT_FOUND'; throw e; }
            var b = files[path];
            return { file: b, name: path.split('/').pop(), path: path, mime: b.type, size: b.size, folder: folder, lastModified: 5, head: new Uint8Array(await b.slice(0, 4096).arrayBuffer()) };
        };
        var isV = function(r) { return r == null || r === '' || r === 'virtual' || String(r).toLowerCase() === 'agent files'; };
        var esc = function(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); };
        var m = await U.loadUi((o.paths || []).concat(['src/js/core/060-ui-constants.js', 'src/js/ui/120-ui-utils.js', 'src/js/ui/115-workspace-files-sidebar.js', 'src/js/tools/090-display-templates.js', 'src/js/tools/110-smart-documents.js']), { globals: Object.assign({
            appStorage: { getItem: function() { return null; }, setItem: function() {}, removeItem: function() {} },
            chats: {}, currentChatId: 'c1', currentView: 'chat', isHandlingPopState: false, LOCAL_FOLDER_VIRTUAL_ID: 'virtual', LOCAL_FOLDER_VIRTUAL_LABEL: 'Agent Files', Blob: Blob,
            URL: { createObjectURL: function() { return 'blob:t'; }, revokeObjectURL: function() {} },
            escapeHtml: esc, showSnackbar: function(s) { log.snack.push(s); }, LF_LIMITS: { maxReadBytes: 25 * 1024 * 1024 },
            lfIsVirtualFolderRef: isV, lfNormalizePath: function(p) { return String(p).split('/').filter(Boolean).join('/'); },
            lfGetFile: get, lfStatFile: get, lfBytesToBase64: function() { return 'eA=='; },
            lfReadFileBytes: async function(f, p) { var g = await get(f, p); return { name: g.name, mime: g.mime, size: g.size, bytes: g.head }; },
            lfShareFile: async function(f, p) { var g = await get('virtual', p); return { file_id: 'id-' + p, name: g.name, mime: g.mime, size: g.size }; },
            lfAuthorizeSourceRead: async function() {},
            lfSnapshotFile: async function(f, p) { var g = await get('f1', p); return { file_id: 'snap', name: g.name, mime: g.mime, size: g.size, folder: 'f1', path: p, bytes: g.head }; },
            lfIsBinary: function() { return false; },
            listLocalFolders: async function() { return o.folders || [{ id: 'virtual', kind: 'virtual', label: 'Agent Files', access: 'readwrite', permission: 'granted' }, { id: 'f1', kind: 'local', label: 'Work', access: 'read', permission: 'granted' }]; },
            lfListDir: async function(folder, path, opt) {
                log.lists++;
                var pre = path ? path + '/' : '';
                var all = Object.keys(files).filter(function(p) { return p.indexOf(pre) === 0; }), out = [], dirs = {};
                all.forEach(function(p) { p.split('/').slice(0, -1).reduce(function(acc, s) { var d = acc ? acc + '/' + s : s; if (!dirs[d] && d !== path && d.indexOf(pre) === 0) { dirs[d] = 1; if (opt.recursive || d.slice(pre.length).indexOf('/') === -1) out.push({ kind: 'directory', name: s, path: d }); } return d; }, ''); });
                all.forEach(function(p) { if (opt.recursive || p.slice(pre.length).indexOf('/') === -1) out.push({ kind: 'file', name: p.split('/').pop(), path: p, size: 3, lastModified: files[p].stamp || 5 }); });
                return { entries: out };
            },
            resolveFileMeta: async function(id) { return o.meta ? o.meta[id] || null : null; }
        }, o.globals || {}) });
        return { m: m, log: log };
    }
    function txt(s, type) { return new Blob([s], { type: type || 'text/plain' }); }
    function card(m, a) { var d = document.createElement('div'); d.innerHTML = m.generateFile(a); document.body.appendChild(d); return d; }
    // The test frame is not rendered, so document.activeElement never moves: record focus() calls.
    async function focusLog(fn) {
        var P = HTMLElement.prototype, orig = P.focus, seen = [];
        P.focus = function() { seen.push(this); };
        try { await fn(seen); } finally { P.focus = orig; }
    }
    function close() { document.querySelectorAll('.wsf-overlay').forEach(function(o) { o._wsfClose ? o._wsfClose() : o.remove(); }); }
    function page() { var d = document.createElement('div'); d.innerHTML = '<div id="documents-panel"><input class="sdoc-page-search-input" value="old"><div id="documents-items"></div></div>'; document.body.appendChild(d); return d; }

    test('Open uses the Agent Files opener: no prev / next, focus back on the card', async function() {
        var e = await load({ files: { 'a/one.png': txt('x', 'image/png'), 'a/two.png': txt('y', 'image/png') } }), m = e.m;
        var SRC = { id: 'lf:virtual', type: 'virtual', folderId: 'virtual', label: 'Agent Files' };
        // a stale Documents listing with the same file
        m.sdocSrcState.rendered = ['a/one.png', 'a/two.png'].map(function(p) { return { src: SRC, entry: { kind: 'file', name: p.slice(2), path: p } }; });
        var d = card(m, { files: [{ file_id: 'i1', name: 'one.png', mime: 'image/png', size: 1, loc: { folder: 'virtual', path: 'a/one.png' } }] });
        try {
            var btn = d.querySelector('.display-file-open[data-display-open]');
            var ov = await m.displayFileOpen(btn);
            assert.deepStrictEqual(e.log.stat, ['virtual:a/one.png'], 'read by location, not by file_id');
            assert.ok(ov.querySelector('.sdoc-file-preview-img'), 'image viewer');
            assert.match(ov.querySelector('.wsf-file-meta').textContent, /Agent Files/);
            assert.strictEqual(ov.querySelector('.sdoc-media-nav'), null, 'no unrelated files');
            await focusLog(function(seen) { ov._wsfClose(); assert.ok(seen[seen.length - 1] === btn, 'focus on the card'); });
            // the page's own rows keep prev / next
            var own = await m.sdocPreviewFile(SRC, 'a/one.png');
            assert.ok(own.querySelector('.sdoc-media-nav'), 'Documents page unchanged');
        } finally { close(); d.remove(); }
    }, { tags: ['unit'] });

    test('card limits kept: long text is marked cut only when it is; unknown text types open', async function() {
        var e = await load({ files: { 'big.txt': txt('a'.repeat(400001)), 'ok.txt': txt('a'.repeat(300000)), 'x.toml': txt('k = 1', 'application/octet-stream') } }), m = e.m;
        try {
            for (var p of ['big.txt', 'ok.txt', 'x.toml']) {
                var d = card(m, await m.resolveDisplayFiles({ files: [{ path: p }] }));
                var ov = await m.displayFileOpen(d.querySelector('[data-display-open]'));
                assert.strictEqual(ov.querySelector('pre').getAttribute('data-truncated'), String(p === 'big.txt'), p);
                close(); d.remove();
            }
        } finally { close(); }
    }, { tags: ['unit'] });

    test('grid: name is a labelled button, a click on the preview opens the same file', async function() {
        var e = await load({ files: { 'a.txt': txt('hello'), 'b.zip': txt('PK\u0000', 'application/zip') } }), m = e.m;
        var d = card(m, await m.resolveDisplayFiles({ files: [{ path: 'a.txt' }, { path: 'b.zip' }] }));
        try {
            var names = d.querySelectorAll('.display-file-name');
            assert.strictEqual(names[0].tagName, 'BUTTON');
            assert.strictEqual(names[0].getAttribute('aria-label'), 'Open: a.txt');
            assert.strictEqual(names[1].tagName, 'DIV', 'no viewer for zip');
            assert.strictEqual(d.querySelectorAll('.display-file-preview-hit').length, 1);
            assert.strictEqual(d.querySelectorAll('.display-file-reveal[aria-label^="Open in folder: "]').length, 2);
            var ov = await m.displayFileOpenFromPreview(d.querySelector('.display-file-preview'));
            assert.match(ov.querySelector('pre').textContent, /hello/);
            await focusLog(function(seen) { ov._wsfClose(); assert.ok(seen[seen.length - 1] === names[0], 'focus on the name'); });
        } finally { close(); d.remove(); }
    }, { tags: ['unit'] });

    test('saved location: folder id + normalised path only, forged values dropped', async function() {
        var e = await load({ files: { 'a/b.txt': txt('x') }, meta: {
            ptr: { kind: 'folder', folder: 'virtual', path: 'a/b.txt', name: 'b.txt', mime: 'text/plain', size: 1 },
            conn: { kind: 'folder', folder: 'f1', path: 'a/b.txt', name: 'b.txt', mime: 'text/plain', size: 1 },
            shot: { kind: 'blob', blob: txt('x'), name: 's.txt', mime: 'text/plain', size: 1 } } }), m = e.m;
        var r = async function(a) { return JSON.parse(JSON.stringify((await m.resolveDisplayFiles(a)).files[0])).loc; };
        assert.deepStrictEqual(await r({ files: [{ path: '/a//b.txt' }] }), { folder: 'virtual', path: 'a/b.txt' });
        assert.deepStrictEqual(await r({ folder: 'Work', files: [{ path: 'a/b.txt' }] }), { folder: 'f1', path: 'a/b.txt' }, 'label -> id');
        // the service worker sends only the file_id
        assert.deepStrictEqual(await r({ files: [{ file_id: 'ptr' }] }), { folder: 'virtual', path: 'a/b.txt' });
        assert.deepStrictEqual(await r({ files: [{ file_id: 'conn' }] }), { folder: 'f1', path: 'a/b.txt' }, 'kept through the snapshot');
        assert.strictEqual(await r({ files: [{ file_id: 'shot', loc: { folder: 'virtual', path: 'x' } }] }), undefined);
    }, { tags: ['unit'] });

    test('Open in folder shows only with a folder; older saved cards use their path', async function() {
        var m = (await load()).m;
        var has = function(a) { return /display-file-reveal"/.test(m.generateFile(a)); };
        assert.strictEqual(has({ files: [{ file_id: 'x', name: 'shot.png', mime: 'image/png' }] }), false);
        assert.strictEqual(has({ files: [{ file_id: 'x', path: 'a/b.txt' }] }), true);
        assert.strictEqual(has({ folder: 'Work', files: [{ file_id: 'x', path: 'a/b.txt' }] }), true);
        assert.strictEqual(has({ files: [{ file_id: 'x', path: '../b.txt' }] }), false);
        assert.strictEqual(has({ files: [{ path: 'gone.txt', error: 'File not found' }] }), false);
    }, { tags: ['unit'] });

    async function reveal(o, folder, path) {
        var e = await load(o), host = page();
        e.host = host;
        try {
            var last = null;
            await focusLog(async function(seen) { e.result = await e.m.sdocRevealFile(folder, path); last = seen[seen.length - 1]; });
            e.st = { sel: e.m.sdocSrcState.sel, path: e.m.sdocSrcState.path };
            var row = host.querySelector('.sdoc-reveal');
            e.row = row && row.getAttribute('data-path');
            e.focus = !!row && last === row;
            e.query = host.querySelector('.sdoc-page-search-input').value;
            if (row) { e.m.renderDocumentsPageItems(); e.again = !!host.querySelector('.sdoc-reveal'); }
        } finally { host.remove(); }
        return e;
    }
    var shell = { hideAllPanels: function() {}, updateAllButtonStates: function() {}, renderChatList: function() {}, pushHistoryState: function() {} };

    test('Open in folder: nested folder, row highlighted, focused and kept across a re-render', async function() {
        var e = await reveal({ files: { 'a/b/c.txt': txt('x'), 'd.txt': txt('y') }, globals: shell }, 'virtual', 'a/b/c.txt');
        assert.strictEqual(e.result, true, JSON.stringify(e.log));
        assert.deepStrictEqual(e.st, { sel: 'lf:virtual', path: 'a/b' });
        assert.strictEqual(e.row, 'a/b/c.txt');
        assert.ok(e.focus && e.again);
        assert.strictEqual(e.query, '', 'search cleared');
        var c = await reveal({ files: { 'a/c.txt': txt('x') }, globals: shell }, 'Work', 'a/c.txt');
        assert.deepStrictEqual([c.result, c.st.sel, c.row], [true, 'lf:f1', 'a/c.txt'], 'connected folder by label');
    }, { tags: ['unit'] });

    test('browser Back from the opened folder returns to the chat (real pushHistoryState / handlePopState)', async function() {
        var H = { entries: [{ view: 'chat', chatId: 'c1', skillId: null }], idx: 0 }, warns = [], shown = 0, nop = function() {};
        Object.defineProperty(H, 'state', { get: function() { return H.entries[H.idx]; } });
        H.pushState = function(s) { H.entries = H.entries.slice(0, H.idx + 1).concat([JSON.parse(JSON.stringify(s))]); H.idx++; };
        H.replaceState = function(s) { H.entries[H.idx] = JSON.parse(JSON.stringify(s)); };
        var g = { history: H, isInitialLoad: false, chats: { c1: { title: 'T' } }, skills: {}, lastApiError: null, isRunning: false, activeStreamingChatId: null,
            console: { log: nop, error: function(x) { warns.push(String(x)); }, warn: function(x) { warns.push(String(x)); } }, showChatView: function() { shown++; } };
        ['hideAllPanels', 'updateAllButtonStates', 'renderChatList', 'clearUpdateSet', 'loadVersionHistory', 'renderMessages', 'updateInputPosition', 'updateChatTitleHeader'].forEach(function(n) { g[n] = nop; });
        var title = document.title;
        try {
            var e = await reveal({ files: { 'a/c.txt': txt('x') }, paths: ['src/js/ui/025-history-nav.js'], globals: g }, 'virtual', 'a/c.txt');
            assert.strictEqual(e.result, true, JSON.stringify(e.log));
            assert.strictEqual(H.entries.length, 2, 'one entry on top of the chat');
            assert.deepStrictEqual([H.state.view, H.state.docSel, H.state.docPath], ['documents', 'lf:virtual', 'a']);
            H.idx = 0;
            e.m.handlePopState({ state: H.state });
            assert.deepStrictEqual([e.m.__scope.currentView, e.m.__scope.currentChatId, shown], ['chat', 'c1', 1]);
            assert.deepStrictEqual(warns, [], 'no fallback');
        } finally { document.title = title; }
    }, { tags: ['unit'] });

    test('Open in folder failures stay in the chat with a message', async function() {
        var opened = 0, g = Object.assign({}, shell, { hideAllPanels: function() { opened++; } });
        var gone = await reveal({ files: {}, globals: g }, 'virtual', 'a/x.txt');
        assert.strictEqual(gone.result, false); assert.match(gone.log.snack[0], /File not found/);
        var off = await reveal({ files: { 'x.txt': txt('x') }, globals: g }, 'f9', 'x.txt');
        assert.strictEqual(off.result, false); assert.match(off.log.snack[0], /no longer connected/);
        var lapsed = await reveal({ files: { 'x.txt': txt('x') }, globals: g, folders: [{ id: 'f1', kind: 'local', label: 'Work', permission: 'prompt' }] }, 'f1', 'x.txt');
        assert.strictEqual(lapsed.result, false); assert.match(lapsed.log.snack[0], /re-granted/);
        assert.strictEqual(opened, 0, 'never left the chat');
    }, { tags: ['unit'] });

    test('file beyond the row cap: folder opens and a message says so', async function() {
        var files = {};
        for (var i = 0; i < 205; i++) { files['f' + (1000 + i) + '.txt'] = txt('x'); files['f' + (1000 + i) + '.txt'].stamp = 1000 - i; }
        var e = await reveal({ files: files, globals: shell }, 'virtual', 'f1204.txt');
        assert.strictEqual(e.result, 'capped');
        assert.strictEqual(e.st.sel, 'lf:virtual');
        assert.match(e.log.snack[0], /f1204\.txt is not among the 200 items/);
    }, { tags: ['unit'] });
});
