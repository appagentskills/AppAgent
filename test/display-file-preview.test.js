// display template 'file': previews (bounded read, caps, escaping), single and
// grid layouts, and Open. Real module: src/js/tools/090-display-templates.js.
var DFP_FILE = 'src/js/tools/090-display-templates.js';
async function dfpLoad(globals) { return loadModules([DFP_FILE], { globals: globals || {} }); }
function dfpDoc(html) { return new DOMParser().parseFromString(html, 'text/html'); }
function dfpBytes(s) { return new TextEncoder().encode(s); }
// A Blob stand-in that records every slice and refuses a whole-file read.
function dfpBlob(bytes, size, reads) {
    return { size: size || bytes.length, arrayBuffer: async function() { throw new Error('whole file read'); },
        slice: function(a, b) { reads.push([a, b]); return { arrayBuffer: async function() { return bytes.slice(a, b).buffer; } }; } };
}
var DFP_EVIL = '<img src=x onerror=bad()><script>bad()</' + 'script><svg onload=bad()>"\'&';

describe('display file previews', function() {
    test('text, Markdown and code: first lines, capped', async function() {
        var m = await dfpLoad();
        assert.deepStrictEqual(m.displayFilePreviewFrom(dfpBytes('# Hi\r\n\r\n- a'), 'n.md', ''), { type: 'text', text: '# Hi\n\n- a' });
        assert.strictEqual(m.displayFilePreviewFrom(dfpBytes('var a = 1;'), 'a.js', '').type, 'text');
        assert.strictEqual(m.displayFilePreviewFrom(dfpBytes('plain'), 'README', 'text/plain').text, 'plain');
        var big = m.displayFilePreviewFrom(dfpBytes(('x'.repeat(500) + '\n').repeat(50)), 'a.log', '').text;
        assert.strictEqual(big.length, 1200);
        assert.ok(big.split('\n').every(function(l) { return l.length <= 160; }));
        assert.strictEqual(m.displayFilePreviewFrom(dfpBytes('l\n'.repeat(100)), 'a.txt', '').text.split('\n').length, 14);
        // a multi-byte character cut by the prefix is not "binary"
        assert.ok(m.displayFilePreviewFrom(dfpBytes('a' + '\u00e9'.repeat(4000)), 'a.txt', ''));
    }, { tags: ['unit'] });

    test('CSV / TSV: quoted cells, separator detection, row / column / cell caps', async function() {
        var m = await dfpLoad();
        var f = function(s, n) { return m.displayFilePreviewFrom(dfpBytes(s), n, '').rows; };
        assert.deepStrictEqual(f('a,b\n"x, ""y""\nz",2\n', 'a.csv'), [['a', 'b'], ['x, "y" z', '2']]);
        assert.deepStrictEqual(f('a;b\n1;2', 'a.csv'), [['a', 'b'], ['1', '2']]);
        assert.deepStrictEqual(f('a\tb,c', 'a.tsv'), [['a', 'b,c']]);
        var wide = f(('c'.repeat(90) + ',2,3,4,5,6\n').repeat(9), 'a.csv');
        assert.deepStrictEqual([wide.length, wide[0].length, wide[0][0].length], [5, 4, 40]);
    }, { tags: ['unit'] });

    test('no preview: binary, invalid UTF-8, empty, unsupported types', async function() {
        var m = await dfpLoad();
        [[new Uint8Array([71, 0, 1]), 'clip.ts'], [new Uint8Array([0xff, 0xfe, 0x41]), 'a.txt'], [new Uint8Array(0), 'a.txt'],
            [dfpBytes(' \n '), 'a.txt'], [dfpBytes('%PDF'), 'a.pdf'], [dfpBytes('PK'), 'a.zip'], [dfpBytes('<svg/>'), 'a.svg'], [null, 'a.txt']
        ].forEach(function(c) { assert.strictEqual(m.displayFilePreviewFrom(c[0], c[1], ''), null, c[1]); });
    }, { tags: ['unit'] });

    test('hostile content is escaped in text and table previews, also from saved data', async function() {
        var m = await dfpLoad();
        [['evil.html', DFP_EVIL], ['evil.csv', DFP_EVIL.replace(/"/g, '') + ',2']].forEach(function(c) {
            var d = dfpDoc(m.generateFile({ files: [{ file_id: 'f', name: c[0], preview: m.displayFilePreviewFrom(dfpBytes(c[1]), c[0], '') }] }));
            var box = d.querySelector('.display-file-preview');
            assert.strictEqual(box.querySelectorAll('img,script,svg').length, 0, c[0]);
            assert.ok(box.textContent.indexOf('<img src=x') === 0, c[0]);
        });
        var forged = dfpDoc(m.generateFile({ files: [{ file_id: 'f', name: 'a.txt', preview: { type: 'text', text: '<b>' + 'x'.repeat(9999) } }] }));
        assert.strictEqual(forged.querySelector('.display-file-text').textContent.length, 1200);
        assert.strictEqual(forged.querySelector('b'), null);
        ['str', { type: 'html', text: 'x' }, { type: 'table', rows: 'x' }, { type: 'text', text: {} }].forEach(function(p) {
            var d = dfpDoc(m.generateFile({ files: [{ file_id: 'f', name: 'a.txt', preview: p }] }));
            assert.strictEqual(d.querySelector('.display-file-preview'), null);
            assert.ok(d.querySelector('.display-file-dl'));
        });
    }, { tags: ['unit'] });

    test('bounded read: 4096 bytes for a stored blob, a folder pointer over 25 MB and an Agent Files path', async function() {
        var reads = [], stats = [], full = 0, bytes = dfpBytes('hello\n'.repeat(3000));
        var m = await dfpLoad({
            lfIsVirtualFolderRef: function(r) { return r == null || r === 'virtual'; },
            resolveFileMeta: async function(id) {
                return id === 'b' ? { kind: 'blob', blob: dfpBlob(bytes, 0, reads), name: 'b.txt', mime: 'text/plain', size: bytes.length }
                    : { kind: 'folder', folder: 'virtual', path: 'big.csv', name: 'big.csv', mime: 'text/csv', size: 90 * 1048576 };
            },
            resolveFile: async function() { full++; throw new Error('TOO_LARGE'); },
            lfShareFile: async function() { return { file_id: 'p', name: 'p.md', mime: 'text/markdown', size: 90 * 1048576 }; },
            lfStatFile: async function(folder, path, n) { stats.push([path, n]); return { lastModified: 1, head: (/csv$/.test(path) ? dfpBytes('a,b\n1,2') : bytes).slice(0, n) }; }
        });
        var out = await m.resolveDisplayFiles({ template: 'file', files: [{ file_id: 'b', preview: { type: 'text', text: 'forged' } }, { file_id: 'v' }, 'p.md'] }, {});
        assert.deepStrictEqual(reads, [[0, 4096]]);
        assert.deepStrictEqual(stats.sort(), [['big.csv', 4096], ['p.md', 4096]]);
        assert.strictEqual(full, 0);
        assert.deepStrictEqual(out.files.map(function(f) { return [f.error, f.preview.type]; }), [[undefined, 'text'], [undefined, 'table'], [undefined, 'text']]);
        assert.ok(/^hello/.test(out.files[0].preview.text), 'caller-supplied preview is replaced');
        // saved args survive JSON (service worker message, chat reload)
        assert.strictEqual(m.generateFile(JSON.parse(JSON.stringify(out))), m.generateFile(out));
    }, { tags: ['unit'] });

    test('a failed preview read keeps the card and its Download button', async function() {
        var m = await dfpLoad({ resolveFileMeta: async function() { return { kind: 'blob', blob: { slice: function() { throw new Error('gone'); } }, name: 'a.txt', mime: 'text/plain', size: 5 }; } });
        var out = await m.resolveDisplayFiles({ template: 'file', files: [{ file_id: 'f' }] }, {});
        assert.deepStrictEqual([out.files[0].error, out.files[0].preview], [undefined, undefined]);
        assert.ok(dfpDoc(m.generateFile(out)).querySelector('.display-file-dl'));
    }, { tags: ['unit'] });

    test('single layout: preview, Open and Download; compact without a preview; older saved card', async function() {
        var m = await dfpLoad();
        var one = function(f) { return dfpDoc(m.generateFile({ files: [Object.assign({ file_id: 'f' }, f)] })); };
        var d = one({ name: 'n.md', size: 4300, preview: { type: 'text', text: '# T' } });
        assert.strictEqual(d.querySelector('.display-file-text').textContent, '# T');
        assert.strictEqual(d.querySelector('.display-file-meta').textContent, 'MD\u00b74.2 KB');
        assert.strictEqual(d.querySelector('.display-file-icon'), null);
        assert.strictEqual(d.querySelector('.display-file-open').getAttribute('aria-label'), 'Open: n.md');
        assert.ok(one({ name: 'a.png', thumb: 'data:image/jpeg;base64,AAAA' }).querySelector('.display-file-preview--image img'));
        d = one({ name: 'old.md', size: 5 }); // saved before previews existed
        assert.strictEqual(d.querySelector('.display-file-preview'), null);
        assert.strictEqual(d.querySelector('.display-file-ext').textContent, 'MD');
        assert.ok(d.querySelector('.display-file-open') && d.querySelector('.display-file-dl'));
        ['a.zip', 'a.docx', 'a.xlsx', 'a.heic', 'a.mkv'].forEach(function(n) { assert.strictEqual(one({ name: n }).querySelector('.display-file-open'), null, n); });
        ['a.pdf', 'a.svg', 'a.mp4', 'a.mp3', 'a.csv'].forEach(function(n) { assert.ok(one({ name: n }).querySelector('.display-file-open'), n); });
    }, { tags: ['unit'] });

    test('grid layout: every card has a preview area, badge fallback, labelled icon Download', async function() {
        var m = await dfpLoad();
        var d = dfpDoc(m.generateFile({ files: [{ file_id: 'a', name: 'a.csv', preview: { type: 'table', rows: [['h', 'i'], ['1', '2']] } }, { file_id: 'b', name: 'b.pdf' }, { path: 'gone.txt', error: 'x' }] }));
        assert.ok(d.querySelector('.display-files-multi .display-files-all'));
        assert.strictEqual(d.querySelectorAll('.display-file .display-file-preview').length, 3);
        assert.strictEqual(d.querySelectorAll('.display-file-td').length, 4);
        assert.strictEqual(d.querySelector('.display-file--pdf .display-file-preview--badge .display-file-ext').textContent, 'PDF');
        assert.deepStrictEqual(Array.from(d.querySelectorAll('.display-file-dl')).map(function(b) { return b.getAttribute('aria-label'); }), ['Download: a.csv', 'Download: b.pdf']);
        assert.strictEqual(d.querySelector('.display-file-error .display-file-dl'), null);
    }, { tags: ['unit'] });

    // Real decode / encode; `encoded` (optional) replaces the base64 step to force sizes.
    async function dfpThumbs(sizes, encoded, fileSize) {
        var decoded = 0, blobs = {};
        for (var i = 0; i < sizes.length; i++) {
            var c = new OffscreenCanvas(sizes[i][0], sizes[i][1]), x = c.getContext('2d');
            x.fillStyle = '#c00'; x.fillRect(0, 0, sizes[i][0], sizes[i][1]);
            blobs['f' + i] = await c.convertToBlob({ type: 'image/png' });
        }
        var m = await dfpLoad({
            createImageBitmap: function(b) { decoded++; return createImageBitmap(b); }, OffscreenCanvas: OffscreenCanvas,
            _ufsBytesToB64: function(u8) { var b = btoa(Array.from(u8, function(n) { return String.fromCharCode(n); }).join('')); return encoded ? encoded(b) : b; },
            resolveFileMeta: async function(id) { return { kind: 'blob', blob: blobs[id], name: id + '.png', mime: 'image/png', size: fileSize || blobs[id].size }; }
        });
        var out = await m.resolveDisplayFiles({ template: 'file', files: sizes.map(function(s, n) { return { file_id: 'f' + n, thumb: 'data:image/png;base64,Zm9yZ2Vk' }; }) }, {});
        var px = await Promise.all(out.files.map(async function(f) {
            if (!f.thumb) return null;
            var b = await createImageBitmap(new Blob([Uint8Array.from(atob(f.thumb.split(',')[1]), function(ch) { return ch.charCodeAt(0); })], { type: 'image/jpeg' }));
            return [b.width, b.height];
        }));
        return { m: m, files: out.files, px: px, decoded: decoded, doc: dfpDoc(m.generateFile(out)) };
    }
    var dfpAttrs = function(img) { return [img.getAttribute('width'), img.getAttribute('height')]; };

    test('image thumbnail, single card: 1520px long edge, real size on the <img>, tall images cropped', async function() {
        var r = await dfpThumbs([[3000, 2000]]);
        assert.deepStrictEqual(r.px, [[1520, 1013]]);
        assert.deepStrictEqual(dfpAttrs(r.doc.querySelector('.display-file-preview--image img')), ['3000', '2000']);
        assert.ok(r.files[0].thumb.length <= r.m.DISPLAY_THUMB_SINGLE.chars);
        var tall = await dfpThumbs([[1000, 4000]]);
        assert.deepStrictEqual([tall.px[0], tall.files[0].thumb_w, tall.files[0].thumb_h], [[1000, 800], 1000, 800]);
    }, { tags: ['unit'] });

    test('image thumbnail, grid cards: 480px long edge, very wide images cropped', async function() {
        var r = await dfpThumbs([[3000, 2000], [4000, 400]]);
        assert.deepStrictEqual(r.px, [[480, 320], [480, 120]]);
        assert.deepStrictEqual(Array.from(r.doc.querySelectorAll('.display-files-multi .display-file-thumb')).map(dfpAttrs), [['3000', '2000'], ['1600', '400']]);
    }, { tags: ['unit'] });

    test('small images keep their real size in both layouts', async function() {
        var one = await dfpThumbs([[64, 64]]), grid = await dfpThumbs([[64, 64], [16, 12]]);
        assert.deepStrictEqual([one.px, grid.px], [[[64, 64]], [[64, 64], [16, 12]]], 'whole image, not enlarged');
        assert.deepStrictEqual(dfpAttrs(one.doc.querySelector('.display-file-thumb')), ['64', '64']);
    }, { tags: ['unit'] });

    test('over the byte cap: next smaller size, then the type badge; over 10 MB: not decoded', async function() {
        var n = 0, big = 'A'.repeat(400000);
        var r = await dfpThumbs([[3000, 2000]], function(b) { return ++n === 1 ? big : b; });
        assert.deepStrictEqual([r.px, n, r.decoded], [[[1040, 693]], 2, 1]);
        n = 0;
        var none = await dfpThumbs([[3000, 2000]], function() { n++; return big; });
        assert.deepStrictEqual([n, none.files[0].thumb, none.files[0].error], [3, undefined, undefined]);
        assert.strictEqual(none.doc.querySelector('img'), null);
        assert.ok(none.doc.querySelector('.display-file-ext') && none.doc.querySelector('.display-file-dl'));
        var huge = await dfpThumbs([[40, 30]], null, 10 * 1048576 + 1);
        assert.deepStrictEqual([huge.decoded, huge.files[0].thumb], [0, undefined]);
        // saved data is re-capped per layout
        var saved = { file_id: 'f', name: 'a.png', thumb: 'data:image/jpeg;base64,' + 'A'.repeat(100000) };
        assert.ok(dfpDoc(r.m.generateFile({ files: [saved] })).querySelector('img'));
        assert.strictEqual(dfpDoc(r.m.generateFile({ files: [saved, saved] })).querySelector('img'), null);
    }, { tags: ['unit'] });

    test('older 96px cards and forged sizes: no width / height attributes', async function() {
        var m = await dfpLoad();
        [{}, { thumb_w: '1" onload="bad()', thumb_h: 5 }, { thumb_w: -1, thumb_h: 5 }, { thumb_w: Infinity, thumb_h: 5 }].forEach(function(x) {
            var img = dfpDoc(m.generateFile({ files: [Object.assign({ file_id: 'f', name: 'a.png', thumb: 'data:image/jpeg;base64,AAAA' }, x)] })).querySelector('img');
            assert.deepStrictEqual([dfpAttrs(img), img.getAttribute('onload')], [[null, null], null]);
        });
    }, { tags: ['unit'] });

    test('Open reuses the document viewers: HTML as text, SVG as <img>, PDF by blob: URL, revoked on close', async function() {
        var files = {
            h: { name: 'x.html', mime: 'text/html', blob: new Blob([DFP_EVIL]) }, s: { name: 'x.svg', mime: 'text/plain', blob: new Blob(['<svg onload="bad()"/>']) },
            p: { name: 'x.pdf', mime: 'application/pdf', blob: new Blob(['%PDF']) }, b: { name: 'x.ts', mime: 'video/mp2t', blob: new Blob([new Uint8Array([71, 0])]) }
        };
        var made = [], revoked = [], shown = [], snacks = [], media = [];
        var m = await dfpLoad({
            URL: { createObjectURL: function(b) { made.push(b.type); return 'blob:t/' + made.length; }, revokeObjectURL: function(u) { revoked.push(u); } },
            resolveFileMeta: async function(id) { return files[id] || null; }, SDOC_PREVIEW_MAX_BYTES: 1e8,
            sdocImageMime: function() { return 'image/svg+xml'; }, sdocMediaHtml: function(k, u) { media.push([k, u]); return '<iframe></iframe>'; },
            sdocNoPreviewHtml: function(msg) { return '<p>' + msg + '</p>'; }, showSnackbar: function(x) { snacks.push(x); },
            _sdocOverlay: function(title, body, opts) { shown.push({ d: dfpDoc(body), opts: opts }); return shown[shown.length - 1]; }
        });
        var open = function(id, name) { var b = document.createElement('button'); b.setAttribute('data-file-id', id); b.setAttribute('data-name', name); return m.displayFileOpen(b).then(function(r) { assert.strictEqual(b.disabled, false); return r; }); };
        var h = await open('h', 'x.html');
        assert.strictEqual(h.d.querySelectorAll('img,script,svg').length, 0);
        assert.strictEqual(h.d.querySelector('pre.wsf-code').textContent, DFP_EVIL);
        var s = await open('s', 'x.svg');
        assert.strictEqual(s.d.querySelector('svg'), null);
        assert.strictEqual(s.d.querySelector('img').getAttribute('src'), 'blob:t/1');
        await open('p', 'x.pdf');
        assert.deepStrictEqual(media, [['pdf', 'blob:t/2']]);
        assert.deepStrictEqual(made, ['image/svg+xml', 'application/pdf']);
        s.opts.onClose();
        assert.deepStrictEqual(revoked, ['blob:t/1']);
        assert.match((await open('b', 'x.ts')).d.body.textContent, /No preview available/);
        assert.strictEqual(await open('gone', 'g.txt'), null);
        assert.match(snacks[0], /g\.txt.*File not found/);
    }, { tags: ['unit'] });

    // Open through the real viewer wrapper (112-file-viewers.js); only the base overlay is a stub.
    async function dfpOpenReal(name, text) {
        var esc = function(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); };
        var m = await loadModules([DFP_FILE, 'src/js/tools/112-file-viewers.js'], { globals: {
            document: document, DOMParser: DOMParser, SDOC_PREVIEW_MAX_BYTES: 1e8,
            highlightJS: esc, highlightXmlLine: esc, storeRawCopy: function() { return 'rc'; },
            formatContent: function(s) { return s.replace(/^# (.*)$/m, '<h1 onclick="bad()">$1</h1>'); },
            resolveFileMeta: async function() { return { name: name, mime: '', blob: new Blob([text]) }; },
            showSnackbar: function(x) { throw new Error(x); },
            _sdocOverlay: function(title, body) { var d = document.createElement('div'); d.innerHTML = body; return d; }
        } });
        assert.ok(m.__scope._sdocOverlay._fv, 'viewer hook installed at load');
        var b = document.createElement('button'); b.setAttribute('data-file-id', 'f'); b.setAttribute('data-name', name);
        var ov = await m.displayFileOpen(b);
        return { ov: ov, src: (ov.querySelector('.fv-src') || ov.querySelector('pre')).textContent,
            notices: Array.from(ov.querySelectorAll('.fv-notice')).map(function(n) { return n.textContent; }) };
    }
    // Valid JSON of exactly n bytes.
    function dfpJson(n) { return '"' + 'x'.repeat(n - 2) + '"'; }

    test('Open, complete files: no truncation notice below, at and above 200000 characters, up to the read limit', async function() {
        for (var n of [1000, 199999, 200000, 250000, 400000]) {
            var r = await dfpOpenReal('a.json', dfpJson(n));
            assert.deepStrictEqual([r.notices, r.src.length], [[], n], String(n));
            assert.ok(r.ov.querySelector('[data-fv-pane="tree"]'), 'parsed: ' + n);
        }
        var txt = await dfpOpenReal('a.txt', 'x'.repeat(400000));
        assert.strictEqual(txt.src.length, 400000);
    }, { tags: ['unit'], timeout: 15000 });

    test('Open, cut files: notice with the real length, also under 200000 characters; plain text gets an ellipsis', async function() {
        var js = await dfpOpenReal('a.js', 'x'.repeat(400001));
        assert.deepStrictEqual([js.src.length, js.notices.length], [400000, 1]);
        assert.match(js.notices[0], /first 400000 characters/);
        var wide = await dfpOpenReal('a.js', '\u20ac'.repeat(140000)); // 3 bytes each
        assert.deepStrictEqual([wide.src.length, wide.notices.length], [133333, 1]);
        assert.match(wide.notices[0], /first 133333 characters/);
        var txt = await dfpOpenReal('a.txt', 'x'.repeat(400001));
        assert.strictEqual(txt.ov.querySelector('.fv-wrap'), null);
        assert.strictEqual(txt.src.slice(399999), 'x\n\u2026');
    }, { tags: ['unit'], timeout: 15000 });

    test('Open keeps the smart viewer: Markdown formatted and sanitized, HTML shown as code', async function() {
        var md = await dfpOpenReal('a.md', '# Title');
        var h1 = md.ov.querySelector('[data-fv-pane="rendered"] h1');
        assert.deepStrictEqual([h1.textContent, h1.getAttribute('onclick')], ['Title', null]);
        var html = await dfpOpenReal('a.html', DFP_EVIL);
        assert.strictEqual(html.ov.querySelector('.fv-wrap').getAttribute('data-view'), 'code');
        assert.strictEqual(html.ov.querySelectorAll('img,script,svg').length, 0);
    }, { tags: ['unit'] });
});
