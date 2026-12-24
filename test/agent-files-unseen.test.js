// Agent Files flags: set only by local_folder write flag:true, stored in
// chrome.storage.local, removed after 30 days (tools/170 + tools/175).
describe('Agent Files flags', function() {
    var DAY = 86400000, T = { tags: ['unit'], timeout: 5000 };
    function fakeDir() {
        var kids = {};
        function get(n, o, make) {
            if (!kids[n]) { if (!(o && o.create)) { var e = new Error('nf'); e.name = 'NotFoundError'; throw e; } kids[n] = make(); }
            return kids[n];
        }
        return { kind: 'directory',
            getDirectoryHandle: async function(n, o) { return get(n, o, fakeDir); },
            getFileHandle: async function(n, o) { return get(n, o, function() {
                var data = new Uint8Array(0);
                return { kind: 'file', name: n, getFile: async function() { return new Blob([data]); },
                    createWritable: async function() { return { write: async function(b) { data = b; }, close: async function() {} }; } };
            }); },
            removeEntry: async function(n) { delete kids[n]; } };
    }
    async function load(flags) {
        var data = flags ? { agentFileFlags: flags } : {}, root = fakeDir();
        var chrome = { storage: { local: {
            get: async function(k) { var o = {}; if (data[k]) o[k] = JSON.parse(JSON.stringify(data[k])); return o; },
            set: async function(p) { Object.assign(data, p); }
        } } };
        var m = await loadModules(['src/js/tools/170-local-folders.js', 'src/js/tools/175-agent-files-unseen.js'], { lenient: true, globals: { chrome: chrome, navigator: {}, document: undefined } });
        m.lfSetDeps({ getOpfsRoot: async function() { return root; }, newFileId: function() { return 'file_1'; }, registerFile: function() {}, shareFile: async function() { return { success: true, download_url: 'x' }; } });
        return { m: m, flags: function() { return data.agentFileFlags || {}; } };
    }

    test('a written file is not flagged by default', async function() {
        var e = await load();
        var r = await e.m.executeLocalFolder({ action: 'write', path: 'a.md', content: 'x' }, {});
        assert.strictEqual(r.success, true, JSON.stringify(r));
        assert.strictEqual(r.flagged, undefined);
        await e.m.afRefreshUnseen();
        assert.deepStrictEqual(e.flags(), {});
        assert.strictEqual(e.m.afHasUnseen(''), false);
    }, T);

    test('flag:true flags the file and its folder; opening clears it', async function() {
        var e = await load(), before = Date.now();
        var r = await e.m.executeLocalFolder({ action: 'write', path: 'out/a.md', content: 'x', flag: true }, { fromSandbox: true });
        assert.strictEqual(r.flagged, true, JSON.stringify(r));
        assert.ok(e.flags()['out/a.md'] >= before, 'timestamp stored');
        await e.m.afRefreshUnseen();
        assert.strictEqual(e.m.afIsPathUnseen('out/a.md'), true);
        assert.strictEqual(e.m.afHasUnseen('out'), true);
        assert.strictEqual(e.m.afHasUnseen('other'), false);
        await e.m.afMarkSeen('out/a.md');
        assert.deepStrictEqual(e.flags(), {});
        assert.strictEqual(e.m.afHasUnseen(''), false);
    }, T);

    test('deleting a flagged file removes its flag', async function() {
        var e = await load();
        await e.m.executeLocalFolder({ action: 'write', path: 'a.md', content: 'x', flag: true }, {});
        assert.deepStrictEqual(Object.keys(e.flags()), ['a.md']);
        await e.m.executeLocalFolder({ action: 'delete', path: 'a.md' }, {});
        assert.deepStrictEqual(e.flags(), {});
    }, T);

    test('expiry boundary is 30 days; flags without a timestamp are dropped', async function() {
        var m = (await load()).m, now = 1800000000000;
        assert.deepStrictEqual(m.lfPruneFlags({ young: now - 30 * DAY + 1, edge: now - 30 * DAY, old: now - 31 * DAY, bare: true, none: null }, now), { young: now - 30 * DAY + 1 });
    }, T);

    test('a refresh removes expired flags from storage, not only from the UI', async function() {
        var now = Date.now(), e = await load({ 'old.md': now - 31 * DAY, 'new.md': now - DAY });
        await e.m.afRefreshUnseen();
        assert.deepStrictEqual(e.flags(), { 'new.md': now - DAY });
        assert.strictEqual(e.m.afIsPathUnseen('old.md'), false);
        assert.strictEqual(e.m.afIsPathUnseen('new.md'), true);
    }, T);
});
