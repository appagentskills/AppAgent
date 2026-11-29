// Regression: a stored folder handle whose queryPermission never settles kept
// listLocalFolders pending forever, so the Documents Sources rail stayed on
// "Loading…". The passive permission query is now time-limited ('prompt' on
// timeout), queried in parallel across folders, and every sdocLoadSources step
// is isolated with a timeout whose folder fallback keeps the local folders.

function hungHandle(name) { return { kind: 'directory', name: name, queryPermission: function() { return new Promise(function() {}); } }; }

function extractFn(src, name) {
    var re = new RegExp('(async )?function ' + name + '\\([\\s\\S]*?\\n\\}\\n');
    var mt = re.exec(src);
    if (!mt) throw new Error(name + ' not found');
    return mt[0];
}

describe('documents sources: hanging source does not block the rail', function() {
    test('listLocalFolders settles when queryPermission hangs', async function() {
        var m = await runFile('src/js/tools/170-local-folders.js');
        var ok = { kind: 'directory', name: 'fine', queryPermission: async function() { return 'granted'; } };
        m.lfSetDeps({ readRow: async function() { return [
            { id: 'lf_a', label: 'Stuck', access: 'read', handle: hungHandle('stuck'), addedAt: 1 },
            { id: 'lf_b', label: 'Fine', access: 'readwrite', handle: ok, addedAt: 2 }
        ]; } });
        var t0 = Date.now();
        var list = await m.listLocalFolders();
        assert.ok(Date.now() - t0 < 10000, 'settled within the timeout');
        assert.deepStrictEqual(list.map(function(f) { return f.id + ':' + f.permission; }), ['virtual:granted', 'lf_a:prompt', 'lf_b:granted']);
    }, { tags: ['unit'], timeout: 15000 });

    test('4 hung handles are queried in parallel (~one timeout) and all read as prompt', async function() {
        var m = await runFile('src/js/tools/170-local-folders.js');
        var rows = [1, 2, 3, 4].map(function(i) { return { id: 'lf_' + i, label: 'F' + i, access: 'read', handle: hungHandle('f' + i), addedAt: i }; });
        m.lfSetDeps({ readRow: async function() { return rows; } });
        var t0 = Date.now();
        var list = await m.listLocalFolders();
        var ms = Date.now() - t0;
        assert.ok(ms < 5000, 'parallel: took ' + ms + ' ms (serial would be ~12000)');
        assert.deepStrictEqual(list.map(function(f) { return f.id + ':' + f.permission; }), ['virtual:granted', 'lf_1:prompt', 'lf_2:prompt', 'lf_3:prompt', 'lf_4:prompt']);
    }, { tags: ['unit'], timeout: 15000 });

    test('_sdocWithTimeout resolves fallback on hang and on rejection, value otherwise', async function() {
        var src = await loadFile('src/js/tools/110-smart-documents.js');
        var fn = new Function(extractFn(src, '_sdocWithTimeout') + '; return _sdocWithTimeout;')();
        assert.strictEqual(await fn(new Promise(function() {}), 20, 'fb'), 'fb');
        assert.strictEqual(await fn(Promise.reject(new Error('x')), 1000, 'fb'), 'fb');
        assert.strictEqual(await fn(Promise.resolve(7), 1000, 'fb'), 7);
    }, { tags: ['unit'] });

    test('sdocLoadSources: listLocalFolders timeout keeps local folders as prompt (registry fallback)', async function() {
        var src = await loadFile('src/js/tools/110-smart-documents.js');
        var lf = await runFile('src/js/tools/170-local-folders.js');
        var body = ['_sdocWithTimeout', '_sdocFolderFallback', 'sdocLoadSources'].map(function(n) { return extractFn(src, n); }).join('\n');
        var make = new Function('deps', 'var SDOC_SRC_STEP_TIMEOUT_MS = 50;' +
            'var listLocalFolders = deps.listLocalFolders, _lfReadRow = deps._lfReadRow, _lfPublic = deps._lfPublic, _lfVirtualEntry = deps._lfVirtualEntry;\n' +
            body + '; return sdocLoadSources;');
        var load = make({
            listLocalFolders: function() { return new Promise(function() {}); },
            _lfReadRow: async function() { return [{ id: 'lf_x', label: 'X', access: 'read', handle: { name: 'x' }, addedAt: 1 }, { id: 'lf_y', label: 'Y', access: 'readwrite', handle: { name: 'y' }, addedAt: 2 }]; },
            _lfPublic: lf._lfPublic, _lfVirtualEntry: lf._lfVirtualEntry
        });
        var out = await load();
        assert.deepStrictEqual(out.map(function(s) { return s.id + ':' + s.type + ':' + s.permission; }),
            ['lf:virtual:virtual:granted', 'lf:lf_x:local:prompt', 'lf:lf_y:local:prompt']);
    }, { tags: ['unit'] });
});
