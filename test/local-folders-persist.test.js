// Connected-folder registry persistence (tools/170-local-folders.js):
// one settings row per folder ('connectedFolder:<id>'), so a stale/bad handle
// stored by another folder can no longer abort adding a new one (Chrome:
// UnknownError "Failed to write blobs"), the folder is never read/copied on
// connect. A failed persist connects the folder for this session only (in memory),
// and an unreadable/hanging registry part never hides the other folders.

function pfFile(text) { var b = new TextEncoder().encode(text); return { size: b.length, lastModified: 1, type: 'text/plain', arrayBuffer: async function() { return b.buffer; } }; }
function pfDir(name, opts) {
    opts = opts || {};
    var touched = { list: 0, file: 0 };
    return {
        kind: 'directory', name: name, _bad: !!opts.bad, _touched: touched,
        queryPermission: async function() { return 'granted'; },
        values: async function*() { touched.list++; },
        entries: async function*() { touched.list++; },
        getFileHandle: async function() { touched.file++; throw new Error('must not read files on connect'); },
        getDirectoryHandle: async function() { touched.file++; throw new Error('must not walk on connect'); }
    };
}
// In-memory settings store; a put whose value holds a _bad handle aborts like Chrome.
function pfIdb() {
    var data = {}, writes = [], fail = {}, hang = {};
    function hasBad(v) {
        if (!v || typeof v !== 'object') return false;
        if (v.kind === 'directory') return !!v._bad;
        return Object.keys(v).some(function(k) { return hasBad(v[k]); });
    }
    // fail[k]: the get errors (value won't deserialize); hang[k]: the get never settles.
    function req(fn, k) {
        var r = {};
        if (hang[k]) return r;
        Promise.resolve().then(function() {
            if (fail[k]) { r.error = new Error('Failed to read ' + k); r.error.name = 'DataError'; if (r.onerror) r.onerror(); return; }
            r.result = fn(); if (r.onsuccess) r.onsuccess();
        });
        return r;
    }
    function inRange(range) { return Object.keys(data).sort().filter(function(k) { return k >= range.lower && k <= range.upper; }); }
    var store = {
        get: function(k) { return req(function() { return data[k]; }, k); },
        getAll: function(range) { return req(function() { return inRange(range).map(function(k) { return data[k]; }); }); },
        getAllKeys: function(range) { return req(function() { return inRange(range); }); }
    };
    return {
        data: data, writes: writes, fail: fail, hang: hang,
        openDatabase: async function() { return { transaction: function() { return { objectStore: function() { return store; } }; } }; },
        withStore: async function(names, mode, fn) {
            var ops = [];
            fn({ objectStore: function() { return { put: function(v) { ops.push(['put', v]); }, delete: function(k) { ops.push(['del', k]); } }; } });
            if (ops.some(function(o) { return o[0] === 'put' && hasBad(o[1]); })) {
                var e = new Error('Failed to write blobs.'); e.name = 'UnknownError'; throw e;
            }
            ops.forEach(function(o) { writes.push(o[0] === 'put' ? o[1].key : '-' + o[1]); if (o[0] === 'put') data[o[1].key] = o[1]; else delete data[o[1]]; });
        }
    };
}

describe('local folders: per-folder persistence', function() {
    var m, idb, bad, good1, good2;
    beforeEach(async function() {
        m = await runFile('src/js/tools/170-local-folders.js');
        idb = pfIdb();
        globalThis.openDatabase = idb.openDatabase;
        globalThis.withStore = idb.withStore;
        globalThis.settingsStoreName = 'settings';
        if (typeof IDBKeyRange === 'undefined') globalThis.IDBKeyRange = { bound: function(l, u) { return { lower: l, upper: u }; } };
        bad = pfDir('gone', { bad: true }); good1 = pfDir('one'); good2 = pfDir('two');
        idb.data.connectedFolders = { key: 'connectedFolders', value: [
            { id: 'lf_bad', label: 'Gone', access: 'read', handle: bad, addedAt: 1 },
            { id: 'lf_1', label: 'One', access: 'read', handle: good1, addedAt: 2 },
            { id: 'lf_2', label: 'Two', access: 'readwrite', handle: good2, addedAt: 3 }
        ] };
        m.lfSetDeps({});
    });

    test('adding a read-only folder writes only its own row, even with a bad legacy handle', async function() {
        var h = pfDir('docs');
        var e = await m.addLocalFolder(h, { access: 'read' });
        assert.strictEqual(e.access, 'read');
        assert.deepStrictEqual(idb.writes, ['connectedFolder:' + e.id]);
        assert.strictEqual(idb.data['connectedFolder:' + e.id].value.handle, h, 'stores the handle itself');
        assert.strictEqual(idb.data.connectedFolders.value.length, 3, 'legacy row untouched');
        assert.deepStrictEqual(h._touched, { list: 0, file: 0 }, 'no clone/walk/read on connect');
        var list = await m.listLocalFolders();
        assert.deepStrictEqual(list.map(function(x) { return x.id; }), ['virtual', 'lf_bad', 'lf_1', 'lf_2', e.id]);
    }, { tags: ['unit'] });

    test('a handle the browser cannot store connects for this session only: listable and readable', async function() {
        var h = pfDir('x', { bad: true });
        h.values = async function*() { yield { kind: 'file', name: 'a.txt', getFile: async function() { return pfFile('hello'); } }; };
        h.getFileHandle = async function(name) { if (name !== 'a.txt') { var e = new Error('nf'); e.name = 'NotFoundError'; throw e; } return { kind: 'file', name: name, getFile: async function() { return pfFile('hello'); } }; };
        var e = await m.addLocalFolder(h, { access: 'read' });
        assert.strictEqual(e.persisted, false);
        assert.match(e.persistError, /Failed to write blobs/);
        assert.strictEqual(Object.keys(idb.data).length, 1, 'nothing persisted');
        var list = await m.listLocalFolders();
        var row = list.find(function(x) { return x.id === e.id; });
        assert.ok(row, 'session folder listed');
        assert.strictEqual(row.persisted, false);
        assert.deepStrictEqual(list.map(function(x) { return x.id; }), ['virtual', 'lf_bad', 'lf_1', 'lf_2', e.id]);
        var ls = await m.lfListDir(e.id, '');
        assert.deepStrictEqual(ls.entries.map(function(x) { return x.name; }), ['a.txt']);
        var rd = await m.lfReadFileBytes(e.label, 'a.txt');
        assert.strictEqual(new TextDecoder().decode(rd.bytes), 'hello');
        assert.strictEqual(await m.regrantLocalFolder(e.id), 'granted');
        var u = await m.updateLocalFolder(e.id, { label: 'Renamed' });
        assert.strictEqual(u.label, 'Renamed');
        assert.strictEqual(Object.keys(idb.data).length, 1, 'update stays in memory');
        assert.strictEqual(await m.removeLocalFolder(e.id), true);
        assert.strictEqual((await m.listLocalFolders()).some(function(x) { return x.id === e.id; }), false);
        assert.match(m.lfPersistErrorMessage({ name: 'QuotaExceededError', message: 'quota' }), /storage is full/);
    }, { tags: ['unit'] });

    test('a failing legacy read still lists the per-folder and session folders', async function() {
        idb.data['connectedFolder:lf_p'] = { key: 'connectedFolder:lf_p', value: { id: 'lf_p', label: 'P', access: 'read', handle: pfDir('p'), addedAt: 10 } };
        idb.data['connectedFolder:lf_q'] = { key: 'connectedFolder:lf_q', value: { id: 'lf_q', label: 'Q', access: 'read', handle: pfDir('q'), addedAt: 11 } };
        idb.fail.connectedFolders = true;
        idb.fail['connectedFolder:lf_q'] = true; // one per-folder value won't deserialize
        idb.fail.connectedFoldersRemoved = true;
        var s = await m.addLocalFolder(pfDir('s', { bad: true }), { access: 'read' });
        assert.strictEqual(s.persisted, false);
        var list = await m.listLocalFolders();
        assert.deepStrictEqual(list.map(function(x) { return x.id; }), ['virtual', 'lf_p', s.id]);
        assert.strictEqual((await m.localFolderPermissionState('lf_p')), 'granted');
    }, { tags: ['unit'] });

    test('a hanging registry read times out and the rest still lists', async function() {
        m.lfSetDeps({ readTimeoutMs: 40 });
        idb.data['connectedFolder:lf_p'] = { key: 'connectedFolder:lf_p', value: { id: 'lf_p', label: 'P', access: 'read', handle: pfDir('p'), addedAt: 10 } };
        idb.data['connectedFolder:lf_h'] = { key: 'connectedFolder:lf_h', value: { id: 'lf_h', label: 'H', access: 'read', handle: pfDir('h'), addedAt: 12 } };
        idb.hang['connectedFolder:lf_h'] = true;
        idb.hang.connectedFoldersRemoved = true;
        var t0 = Date.now();
        var list = await m.listLocalFolders();
        assert.ok(Date.now() - t0 < 2000, 'settled after the read timeout');
        assert.deepStrictEqual(list.map(function(x) { return x.id; }), ['virtual', 'lf_bad', 'lf_1', 'lf_2', 'lf_p']);
        // legacy read hanging too: per-folder rows still list
        idb.hang.connectedFolders = true;
        list = await m.listLocalFolders();
        assert.deepStrictEqual(list.map(function(x) { return x.id; }), ['virtual', 'lf_p']);
    }, { tags: ['unit'], timeout: 5000 });

    test('update shadows a legacy entry with its own row; remove tombstones when the legacy rewrite fails', async function() {
        var u = await m.updateLocalFolder('lf_1', { label: 'Uno' });
        assert.strictEqual(u.label, 'Uno');
        var list = await m.listLocalFolders();
        assert.deepStrictEqual(list.filter(function(x) { return x.id === 'lf_1'; }).map(function(x) { return x.label; }), ['Uno']);
        // legacy still holds the bad handle -> rewrite aborts -> tombstone
        assert.strictEqual(await m.removeLocalFolder('lf_2'), true);
        assert.deepStrictEqual(idb.data.connectedFoldersRemoved.value, ['lf_2']);
        list = await m.listLocalFolders();
        assert.deepStrictEqual(list.map(function(x) { return x.id; }), ['virtual', 'lf_bad', 'lf_1']);
        // removing the bad one itself: rewrite without it succeeds
        assert.strictEqual(await m.removeLocalFolder('lf_bad'), true);
        assert.deepStrictEqual(idb.data.connectedFolders.value.map(function(r) { return r.id; }), ['lf_1', 'lf_2']);
        list = await m.listLocalFolders();
        assert.deepStrictEqual(list.map(function(x) { return x.id; }), ['virtual', 'lf_1']);
        assert.strictEqual(idb.data['connectedFolder:lf_1'] != null, true);
        await m.removeLocalFolder('lf_1');
        assert.strictEqual(idb.data['connectedFolder:lf_1'], undefined);
        assert.deepStrictEqual((await m.listLocalFolders()).map(function(x) { return x.id; }), ['virtual']);
    }, { tags: ['unit'] });

    test('_lfMergeRows: per-folder wins, tombstones drop legacy ids, ordered by addedAt', async function() {
        var r = m._lfMergeRows([{ id: 'a', label: 'A', addedAt: 5 }, { id: 'b', addedAt: 1 }], [{ id: 'a', label: 'A2', addedAt: 5 }, { id: 'c', addedAt: 3 }], ['b']);
        assert.deepStrictEqual(r.map(function(x) { return x.id + (x.label || ''); }), ['c', 'aA2']);
    }, { tags: ['unit'] });
});

describe('documents: sdocSrcConnect with a session-only folder', function() {
    function extractFn(src, name) {
        var mt = new RegExp('(async )?function ' + name + '\\([\\s\\S]*?\\n\\}\\n').exec(src);
        if (!mt) throw new Error(name + ' not found');
        return mt[0];
    }
    async function run(entryOrErr) {
        var src = await loadFile('src/js/tools/110-smart-documents.js');
        var calls = { snack: [], stored: [], after: 0, renders: 0 };
        var state = { addAccess: 'read', addHandle: { kind: 'directory', name: 'x' }, addOpen: true, addBusy: false, addErr: '', sel: '', path: 'p' };
        var fn = new Function('d', 'var sdocSrcState = d.state, t = d.t, _sdsT = d.t, addLocalFolder = d.add, _sdocAddModalRender = d.render, appStorage = d.storage, showSnackbar = d.snack, _sdocAfterFolderChange = d.after;\n' + extractFn(src, 'sdocSrcConnect') + '; return sdocSrcConnect;')({
            state: state,
            t: function(s, p) { return String(s).replace(/\{(\w+)\}/g, function(_, k) { return p && p[k] != null ? p[k] : _; }); },
            add: async function() { if (entryOrErr instanceof Error) throw entryOrErr; return entryOrErr; },
            render: function() { calls.renders++; },
            storage: { setItem: function(k, v) { calls.stored.push(k + '=' + v); } },
            snack: function(msg, type) { calls.snack.push(type + ':' + msg); },
            after: async function() { calls.after++; }
        });
        await fn();
        return { state: state, calls: calls };
    }
    test('persisted:false closes the dialog, selects + saves the folder, and warns', async function() {
        var r = await run({ id: 'lf_s', label: 'Docs', access: 'read', kind: 'local', persisted: false });
        assert.strictEqual(r.state.addOpen, false);
        assert.strictEqual(r.state.sel, 'lf:lf_s');
        assert.strictEqual(r.state.addErr, '');
        assert.deepStrictEqual(r.calls.stored, ['documentsPageSource=lf:lf_s']);
        assert.strictEqual(r.calls.snack.length, 1);
        assert.match(r.calls.snack[0], /^warning:Connected Docs for this session only/);
        assert.strictEqual(r.calls.after, 1);
    }, { tags: ['unit'] });
    test('a persisted connect still shows the success snackbar', async function() {
        var r = await run({ id: 'lf_p', label: 'Docs', access: 'read', kind: 'local' });
        assert.deepStrictEqual(r.calls.snack, ['success:Connected Docs']);
        assert.strictEqual(r.state.addOpen, false);
    }, { tags: ['unit'] });
});
