// A3A3-02: the 'widgetDownload' listener (src/js/ui/070-dashboard-ui.js) acks
// {type:'widgetDownloadResult',reqId,ok,error} to the calling widget. get_file
// now renders the display 'file' card, but download widgets saved in older
// chats still use this protocol. The REAL source is sliced and evaluated; only
// chrome/DOM effects are stubbed.

async function a3a3Flush() {
    // Enough microtask turns for Promise.resolve().then(create).then(ok, fail),
    // including a rejected thenable being adopted.
    for (var i = 0; i < 20; i++) await Promise.resolve();
}

describe('A3A3-02 widgetDownload listener acks the real outcome', function() {
    var FROM = '// Listen for download requests from widgets';
    var TO = '// Listen for tool calls from widgets via postMessage';

    // create(opts) -> the fake chrome.tabs.create implementation.
    async function loadListener(create) {
        var src = await loadFile('src/js/ui/070-dashboard-ui.js');
        var a = src.indexOf(FROM), b = src.indexOf(TO, a);
        assert.ok(a >= 0 && b > a, 'widgetDownload listener anchors present in 070-dashboard-ui.js');
        var body = src.slice(a, b);
        var handlers = [], created = [];
        var win = { addEventListener: function(type, fn) { if (type === 'message') handlers.push(fn); } };
        var chromeStub = {
            runtime: { getURL: function(p) { return 'chrome-extension://ext/' + p; } },
            tabs: { create: function(o) { created.push(o && o.url); return create(o); } }
        };
        Function('window', 'chrome', '_isWidgetSource', body)(win, chromeStub, function(s) { return !!(s && s.isWidget); });
        assert.strictEqual(handlers.length, 1, 'the sliced source registers exactly one message listener');
        return { handler: handlers[0], created: created };
    }
    function source(isWidget) {
        var s = { isWidget: isWidget, posted: [] };
        s.postMessage = function(msg, origin) { s.posted.push({ msg: msg, origin: origin }); };
        return s;
    }
    function download(src, reqId) {
        return { source: src, data: { type: 'widgetDownload', reqId: reqId, fileId: 'file 1', name: 'a&b.pdf' } };
    }

    test('replies ok:false with the matching reqId when tabs.create rejects, then ok:true once it resolves', async function() {
        var mode = 'reject';
        var l = await loadListener(function() {
            return mode === 'reject' ? Promise.reject(new Error('No tab for you')) : Promise.resolve({ id: 7 });
        });
        var w = source(true);
        l.handler(download(w, 'd1'));
        await a3a3Flush();
        assert.deepStrictEqual(w.posted, [{
            msg: { type: 'widgetDownloadResult', reqId: 'd1', ok: false, error: 'No tab for you' }, origin: '*'
        }], 'a failed tab open is acked as ok:false to the calling widget');

        mode = 'resolve';
        l.handler(download(w, 'd2'));
        await a3a3Flush();
        assert.strictEqual(w.posted.length, 2);
        assert.strictEqual(w.posted[1].msg.type, 'widgetDownloadResult');
        assert.strictEqual(w.posted[1].msg.reqId, 'd2');
        assert.strictEqual(w.posted[1].msg.ok, true, 'a successful tab open is acked as ok:true');
        assert.deepStrictEqual(l.created, [
            'chrome-extension://ext/file-download.html?id=file%201&name=a%26b.pdf',
            'chrome-extension://ext/file-download.html?id=file%201&name=a%26b.pdf'
        ], 'the file-download page URL is unchanged');
    }, { tags: ['unit'], timeout: 2000 });

    test('a synchronous tabs.create throw is acked as ok:false instead of escaping the listener', async function() {
        var l = await loadListener(function() { throw new TypeError('chrome.tabs is unavailable'); });
        var w = source(true);
        l.handler(download(w, 'd3'));
        await a3a3Flush();
        assert.strictEqual(w.posted.length, 1);
        assert.strictEqual(w.posted[0].msg.reqId, 'd3');
        assert.strictEqual(w.posted[0].msg.ok, false);
        assert.strictEqual(w.posted[0].msg.error, 'chrome.tabs is unavailable');
    }, { tags: ['unit'], timeout: 2000 });

    test('keeps the _isWidgetSource gate: a non-widget source gets no tab and no reply', async function() {
        var l = await loadListener(function() { return Promise.resolve({ id: 1 }); });
        var stranger = source(false);
        l.handler(download(stranger, 'd4'));
        l.handler({ source: source(true), data: { type: 'somethingElse', reqId: 'd5' } });
        await a3a3Flush();
        assert.deepStrictEqual(l.created, [], 'no tab is opened');
        assert.deepStrictEqual(stranger.posted, [], 'no reply to a non-widget source');
    }, { tags: ['unit'], timeout: 2000 });

    test('a reply to a torn-down widget does not throw', async function() {
        var l = await loadListener(function() { return Promise.resolve({ id: 2 }); });
        var gone = { isWidget: true, postMessage: function() { throw new Error('detached'); } };
        var unhandled = null;
        try {
            l.handler(download(gone, 'd6'));
            await a3a3Flush();
        } catch (e) { unhandled = e; }
        assert.strictEqual(unhandled, null);
        assert.strictEqual(l.created.length, 1);
    }, { tags: ['unit'], timeout: 2000 });
});
