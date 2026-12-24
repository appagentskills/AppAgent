// Documents page pure helpers (tools/110-smart-documents.js): group-by
// bucketing (sdocGroupItems), header-actions visibility, file search matching.
describe('documents page group-by helpers', function() {
    async function load() {
        var WS = args.workspace;
        var U = await runFile('test/ui-helpers.js', { workspace: WS }, WS);
        var stored = {};
        var m = await U.loadUi(['src/js/core/060-ui-constants.js', 'src/js/ui/120-ui-utils.js', 'src/js/tools/110-smart-documents.js'], { globals: {
            chats: {}, currentChatId: 'c1', currentView: 'documents',
            escDisplay: function(s) { return String(s); }, escapeHtml: function(s) { return String(s); },
            appStorage: { getItem: function(k) { return stored[k] == null ? null : stored[k]; }, setItem: function(k, v) { stored[k] = v; } }
        } });
        return { m: m, stored: stored };
    }
    function names(g) { return g.items.map(function(i) { return i.name; }); }
    var NOW = new Date(2026, 9, 1, 15, 0, 0).getTime(); // Thu 1 Oct 2026
    var H = 3600000, D = 24 * H;
    var ITEMS = [
        { name: 'beta', date: NOW - H, folder: 'Pics' },
        { name: 'Alpha', date: NOW - D, folder: 'Code', git: { repo: 'o/r', changed: true } },
        { name: 'gamma', date: NOW - 10 * D, folder: 'Pics', git: { repo: 'o/r', changed: false } },
        { name: 'delta', date: 0, folder: '' }
    ];

    test('alpha gives one flat group; date gives time sections', async function() {
        var m = (await load()).m;
        var a = m.sdocGroupItems(ITEMS, 'alpha', NOW);
        assert.strictEqual(a.length, 1);
        assert.deepStrictEqual(names(a[0]), ['Alpha', 'beta', 'delta', 'gamma']);
        var d = m.sdocGroupItems(ITEMS, 'date', NOW);
        assert.deepStrictEqual(d.map(function(g) { return g.label + ':' + names(g).join(); }), ['Today:beta', 'This Week:Alpha', 'Older:gamma', 'Undated:delta'], 'This Month is empty, so hidden');
        assert.strictEqual(m.sdocGroupItems(ITEMS, 'bogus', NOW)[0].items[0].name, 'beta', 'unknown mode falls back to date');
    }, { tags: ['unit'], timeout: 5000 });

    test('date sections: boundaries, order, newest first, empty ones hidden', async function() {
        var m = (await load()).m;
        // Thu 17 Dec 2026: week starts Mon 14, month starts Tue 1 (local time).
        var now = new Date(2026, 11, 17, 15).getTime();
        function at(mo, d, h, ms) { return new Date(2026, mo, d, h || 0, 0, 0, ms || 0).getTime(); }
        function run(list, n) { return m.sdocGroupItems(list, 'date', n || now).map(function(g) { return g.label + ':' + names(g).join(); }); }
        assert.deepStrictEqual(run([
            { name: 'older', date: at(11, 1) - 1 }, { name: 'month0', date: at(11, 1) }, { name: 'month1', date: at(11, 14) - 1 },
            { name: 'week0', date: at(11, 14) }, { name: 'week1', date: at(11, 17) - 1 }, { name: 'today0', date: at(11, 17) }, { name: 'today1', date: now }
        ]), ['Today:today1,today0', 'This Week:week1,week0', 'This Month:month1,month0', 'Older:older']);
        assert.deepStrictEqual(run([{ name: 'w', date: at(11, 15) }]), ['This Week:w'], 'no empty Today');
        assert.deepStrictEqual(run([]), []);
        // Week spanning two months: Mon 30 Nov belongs to the week of Wed 2 Dec.
        assert.deepStrictEqual(run([{ name: 'x', date: at(10, 30) }], at(11, 2, 9)), ['This Week:x']);
    }, { tags: ['unit'], timeout: 5000 });

    test('every option changes the Agent Files view, folders included', async function() {
        var e = await load(), m = e.m, now = Date.now();
        var src = { id: 'lf:virtual', type: 'virtual', folderId: 'virtual', label: 'Agent Files', permission: 'granted' };
        var tree = [
            { name: 'aaa', path: 'aaa', kind: 'directory' }, { name: 'old.txt', path: 'aaa/old.txt', kind: 'file', lastModified: now - 400 * D },
            { name: 'zzz', path: 'zzz', kind: 'directory' }, { name: 'new.txt', path: 'zzz/new.txt', kind: 'file', lastModified: now },
            { name: 'root.txt', path: 'root.txt', kind: 'file', lastModified: now - 200 * D }
        ];
        m.sdocSrcState.sources = [src]; m.sdocSrcState.sel = src.id; m.sdocSrcState.path = '';
        m.sdocSrcState.listings = { 'lf:virtual#**': { entries: tree }, 'lf:virtual#': { entries: tree.filter(function(x) { return x.path.indexOf('/') < 0; }) } };
        function view(mode) {
            e.stored.documentsPageGroupBy = mode;
            var el = document.createElement('div');
            m.sdocRenderFileSection(el, src.id, '', [], '');
            return Array.from(el.querySelectorAll('.sdoc-group-label, .sdoc-file-item')).map(function(n) { return n.getAttribute('data-path') || '#' + n.textContent; });
        }
        var date = view('date'), day = view('day'), week = view('week');
        assert.deepStrictEqual(date, ['#Today', 'zzz', '#Older', 'root.txt', 'aaa'], 'folders dated by their newest file');
        assert.deepStrictEqual(day.slice(0, 2), ['#Today', 'zzz']); assert.strictEqual(day.length, 6);
        assert.deepStrictEqual(week.slice(0, 2), ['#This Week', 'zzz']); assert.strictEqual(week.length, 6);
        assert.deepStrictEqual(view('alpha'), ['aaa', 'zzz', 'root.txt']);
        assert.strictEqual(view('git')[0], '#Not in a repository');
        assert.deepStrictEqual(view('folder'), ['#Agent Files', 'root.txt', '#Agent Files / aaa', 'aaa/old.txt', '#Agent Files / zzz', 'zzz/new.txt']);
        // Inside a sub-folder only its own content is listed.
        m.sdocSrcState.path = 'zzz';
        assert.deepStrictEqual(view('date'), ['#Today', 'zzz/new.txt']);
    }, { tags: ['unit'], timeout: 10000 });

    test('skipped folders (node_modules, .git) keep their row and list their content', async function() {
        // Real lfListDir over a fake OPFS: its whole-tree walk never enters these folders.
        function dir(name, kids) {
            return { kind: 'directory', name: name, values: async function*() { for (var k of kids) yield k; },
                getDirectoryHandle: async function(n) { return kids.filter(function(k) { return k.name === n; })[0]; } };
        }
        function file(name) { return { kind: 'file', name: name, getFile: async function() { return { size: 1, lastModified: Date.now() }; } }; }
        var root = dir('agent-files', [
            dir('node_modules', [file('pkg.json'), dir('lib', [file('x.js')])]),
            dir('app', [file('main.js'), dir('.git', [file('HEAD')])]),
            dir('plain', []), file('root.txt')
        ]);
        var U = await runFile('test/ui-helpers.js', { workspace: args.workspace }, args.workspace), mode = '';
        var m = await U.loadUi(['src/js/core/060-ui-constants.js', 'src/js/ui/120-ui-utils.js', 'src/js/tools/170-local-folders.js', 'src/js/tools/110-smart-documents.js'], { lenient: true, allowUnstubbed: ['chrome', 'module', 'history'], globals: {
            chats: {}, currentChatId: 'c1', currentView: 'chat',
            escDisplay: function(s) { return String(s); }, escapeHtml: function(s) { return String(s); },
            appStorage: { getItem: function(k) { return k === 'documentsPageGroupBy' ? mode : null; }, setItem: function() {} }
        } });
        m.lfSetDeps({ getOpfsRoot: async function() { return dir('', [root]); } });
        var src = { id: 'lf:virtual', type: 'virtual', folderId: 'virtual', label: 'Agent Files', permission: 'granted' };
        m.sdocSrcState.sources = [src]; m.sdocSrcState.sel = src.id;
        async function paths(md, path) {
            mode = md; m.sdocSrcState.path = path;
            var res = m.sdocCollectFileRows(src.id, '');
            for (var i = 0; i < 50 && res.pending; i++) { await U.flush(); res = m.sdocCollectFileRows(src.id, ''); }
            assert.deepStrictEqual([res.pending, res.errors], [false, []], md + ' ' + path);
            return res.rows.map(function(r) { return r.entry.path; }).sort();
        }
        for (var md of ['date', 'day', 'week', 'folder']) {
            assert.deepStrictEqual(await paths(md, 'node_modules'), ['node_modules/lib', 'node_modules/pkg.json'], md);
            assert.deepStrictEqual(await paths(md, 'node_modules/lib'), ['node_modules/lib/x.js'], md + ', inside');
            assert.deepStrictEqual(await paths(md, 'app/.git'), ['app/.git/HEAD'], md + ', nested');
        }
        assert.deepStrictEqual(await paths('date', ''), ['app', 'node_modules', 'plain', 'root.txt']);
        assert.deepStrictEqual(await paths('folder', ''), ['app/.git', 'app/main.js', 'node_modules', 'root.txt'], 'only skipped folders are rows');
    }, { tags: ['unit'], timeout: 10000 });

    test('day and week buckets, Undated last', async function() {
        var m = (await load()).m;
        var day = m.sdocGroupItems(ITEMS, 'day', NOW);
        assert.deepStrictEqual(day.map(function(g) { return g.label; }).slice(0, 2), ['Today', 'Yesterday']);
        assert.strictEqual(day[day.length - 1].label, 'Undated');
        assert.deepStrictEqual(names(day[day.length - 1]), ['delta']);
        var wk = m.sdocGroupItems(ITEMS, 'week', NOW);
        assert.strictEqual(wk[0].label, 'This Week');
        assert.deepStrictEqual(names(wk[0]), ['beta', 'Alpha']);
        assert.strictEqual(wk[wk.length - 1].key, 'undated');
        assert.strictEqual(new Date(m.sdocWeekStart(NOW)).getDay(), 1, 'weeks start on Monday');
    }, { tags: ['unit'], timeout: 5000 });

    test('folder and git groups', async function() {
        var m = (await load()).m;
        var f = m.sdocGroupItems(ITEMS, 'folder', NOW);
        assert.deepStrictEqual(f.map(function(g) { return g.label; }), ['Code', 'Pics', 'Smart Documents']);
        assert.deepStrictEqual(names(f[1]), ['beta', 'gamma']);
        var g = m.sdocGroupItems(ITEMS, 'git', NOW);
        assert.deepStrictEqual(g.map(function(x) { return x.label; }), ['o/r \u00B7 Changed', 'o/r \u00B7 Unchanged', 'Not in a repository']);
    }, { tags: ['unit'], timeout: 5000 });

    test('group-by persists, defaults to date and cycles', async function() {
        var e = await load();
        assert.strictEqual(e.m.sdocGetGroupBy(), 'date');
        e.stored.documentsPageGroupBy = 'week';
        assert.strictEqual(e.m.sdocGetGroupBy(), 'week');
        assert.strictEqual(e.m.sdocCycleGroupBy(), 'alpha', 'week wraps to alpha');
        assert.strictEqual(e.stored.documentsPageGroupBy, 'alpha');
    }, { tags: ['unit'], timeout: 5000 });

    test('header actions visibility and file search matching', async function() {
        var m = (await load()).m;
        assert.strictEqual(m.sdocHeaderActionsVisible('sdocs', true), true);
        assert.strictEqual(m.sdocHeaderActionsVisible('all', false), true);
        assert.strictEqual(m.sdocHeaderActionsVisible('all', true), false);
        assert.strictEqual(m.sdocHeaderActionsVisible('lf:lf_1', true), false);
        assert.strictEqual(m.sdocEntryMatches({ name: 'App.js', path: 'src/App.js' }, 'app'), true);
        assert.strictEqual(m.sdocEntryMatches({ name: 'App.js', path: 'src/App.js' }, 'src/'), true);
        assert.strictEqual(m.sdocEntryMatches({ name: 'App.js', path: 'src/App.js' }, 'zzz'), false);
    }, { tags: ['unit'], timeout: 5000 });

    test('unified list: docs + file rows, ws rows undated, grouped html', async function() {
        var m = (await load()).m;
        var lf = { id: 'lf:1', type: 'lf', label: 'Pics' }, ws = { id: 'ws:1', type: 'ws', label: 'o/r', wk: 'o/r::main' };
        var u = m.sdocUnifiedItems([{ id: 'd1', title: 'Doc', updatedAt: NOW - H }], [
            { src: lf, entry: { name: 'a.png', path: 'trip/a.png', kind: 'file', lastModified: NOW - 2 * D } },
            { src: ws, entry: { name: 'x.js', path: 'src/x.js', kind: 'file', dirty: true } }
        ]);
        assert.deepStrictEqual(u.map(function(i) { return i.kind + ':' + i.name + ':' + i.date; }), ['doc:Doc:' + (NOW - H), 'file:a.png:' + (NOW - 2 * D), 'file:x.js:0']);
        assert.strictEqual(u[1].idx, 0); assert.strictEqual(u[2].idx, 1);
        assert.strictEqual(u[1].folder, 'Pics / trip');
        assert.strictEqual(u[1].git, null);
        assert.deepStrictEqual(u[2].git, { repo: 'o/r', changed: true });
        var day = m.sdocGroupItems(u, 'day', NOW);
        assert.strictEqual(day[day.length - 1].key, 'undated', 'workspace row goes to Undated');
        assert.deepStrictEqual(day[day.length - 1].items.map(function(i) { return i.name; }), ['x.js']);
        var html = m.sdocGroupedHtml(day, function(it) { return '<i>' + it.name + '</i>'; });
        assert.strictEqual((html.match(/role="heading" aria-level="3"/g) || []).length, day.length);
        assert.ok(html.indexOf('sdoc-group-count">1<') !== -1, 'header shows a count');
        var flat = m.sdocGroupedHtml(m.sdocGroupItems(u, 'alpha', NOW), function(it) { return it.name; });
        assert.strictEqual(flat, 'a.pngDocx.js', 'alpha: no header');
    }, { tags: ['unit'], timeout: 5000 });

    test('per-source cap and git-mode workspace inclusion', async function() {
        var m = (await load()).m;
        var entries = [];
        for (var i = 0; i < 250; i++) entries.push({ name: 'f' + i + '.txt', path: (i % 2 ? 'odd/' : 'even/') + 'f' + i + '.txt' });
        var all = m.sdocCapEntries(entries, '', 200);
        assert.strictEqual(all.hits.length, 200); assert.strictEqual(all.more, 50);
        var odd = m.sdocCapEntries(entries, 'odd/', 200);
        assert.strictEqual(odd.hits.length, 125); assert.strictEqual(odd.more, 0, 'path match, under cap');
        assert.strictEqual(m.SDOC_SRC_HITS_MAX, 200);
        var srcs = [{ id: 'lf:1', type: 'lf' }, { id: 'ws:1', type: 'ws' }];
        function ids(l) { return l.map(function(s) { return s.id; }).join(','); }
        assert.strictEqual(ids(m.sdocAllViewSources(srcs, '', 'date')), 'lf:1');
        assert.strictEqual(ids(m.sdocAllViewSources(srcs, '', 'git')), 'lf:1,ws:1');
        assert.strictEqual(ids(m.sdocAllViewSources(srcs, 'x', 'alpha')), 'lf:1,ws:1');
        assert.strictEqual(m.sdocSrcRecursive(srcs[1], 'all', '', 'git'), true);
        assert.strictEqual(m.sdocSrcRecursive(srcs[0], 'all', '', 'git'), false);
        assert.strictEqual(m.sdocSrcRecursive(srcs[1], 'ws:1', '', 'git'), false, 'browsing one repo stays per-folder');
        assert.strictEqual(m.sdocSrcRecursive(srcs[0], 'lf:1', 'q', 'date'), true);
    }, { tags: ['unit'], timeout: 5000 });
});
