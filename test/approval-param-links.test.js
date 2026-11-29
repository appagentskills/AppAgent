// Approval card: http(s) URLs inside the tool-parameter preview become a
// clickable link + copy icon (ui/220), and the pending-tool REPLAY path honors
// "Deny & stop task" (app/030). Real source is cut out and evaluated with stubs.
// Run: run_tests { pattern: 'approval-param-links' }

function extractFn(src, name) {
    var m = new RegExp('(async\\s+)?function\\s+' + name + '\\s*\\(').exec(src);
    if (!m) throw new Error('function not found: ' + name);
    var i = src.indexOf('{', m.index), depth = 0;
    for (var j = i; j < src.length; j++) {
        var c = src[j];
        if (c === '{') depth++;
        else if (c === '}') { depth--; if (depth === 0) return src.slice(m.index, j + 1); }
    }
    throw new Error('unbalanced: ' + name);
}
// The whole linkify section of ui/220 (brace-counting is unsafe: its regexes contain '}').
function linkBlock(src) {
    var a = src.indexOf('// ---- Clickable URLs (+ copy icon)');
    var b = src.indexOf("document.addEventListener('click', function(e) {", a);
    if (a < 0 || b < 0) throw new Error('linkify block not found');
    return src.slice(a, b);
}

var ICONS = { copy: '<svg class="ui-icon i-copy"></svg>', check: '<svg class="ui-icon i-check"></svg>', code: '' };
var FNS = ['_approvalCleanUrl', '_approvalLinkifyText', '_approvalLinkHtml', '_approvalDecodeEntities',
    'linkifyApprovalParamsHtml', '_approvalCopyUrl', '_approvalHandleParamLinkClick'];

async function loadLinkify(stubs) {
    var s220 = await loadFile('src/js/ui/220-notification-system.js');
    var s180 = await loadFile('src/js/ui/180-search.js');
    var s190 = await loadFile('src/js/ui/190-json-format.js');
    var code = extractFn(s180, 'escapeHtml') + '\n' + extractFn(s190, 'formatJsonPretty') + '\n' + extractFn(s190, 'formatJsonValue') + '\n' +
        linkBlock(s220);
    stubs = Object.assign({
        t: function(k) { return k; },
        tn: function(n, a, b) { return (n === 1 ? a : b).replace('{count}', n); },
        UI_ICONS: ICONS,
        showSnackbar: function() {},
        navigator: {},
        document: { querySelectorAll: function() { return []; } },
        setTimeout: function() {}
    }, stubs || {});
    var names = Object.keys(stubs);
    var ret = '{' + FNS.concat(['formatJsonPretty']).map(function(n) { return n + ':' + n; }).join(',') + '}';
    var f = new Function(names.join(','), code + '\nreturn ' + ret + ';');
    return f.apply(null, names.map(function(n) { return stubs[n]; }));
}
function hrefs(html) { var out = [], re = /<a [^>]*href="([^"]*)"/g, m; while ((m = re.exec(html))) out.push(m[1]); return out; }

describe('approval params linkify — detection (ui/220)', function() {
    test('detects http/https and strips trailing punctuation', async function() {
        var L = await loadLinkify();
        assert.strictEqual(L._approvalCleanUrl('https://a.com/x).'), 'https://a.com/x');
        assert.strictEqual(L._approvalCleanUrl('https://a.com/x,;"\''), 'https://a.com/x');
        assert.strictEqual(L._approvalCleanUrl('https://en.wikipedia.org/wiki/A_(b))'), 'https://en.wikipedia.org/wiki/A_(b)');
        var h = L._approvalLinkifyText('see (https://a.com/p?q=1&r=2), and http://b.org.');
        assert.deepStrictEqual(hrefs(h), ['https://a.com/p?q=1&amp;r=2', 'http://b.org']);
        assert.ok(h.indexOf('</button>), and ') >= 0, 'trailing ")," stays as text');
    }, { tags: ['unit'] });

    test('never linkifies javascript:/data:/ftp:', async function() {
        var L = await loadLinkify();
        assert.strictEqual(L._approvalCleanUrl('javascript:alert(1)'), null);
        var h = L._approvalLinkifyText('javascript:alert(1) data:text/html,x ftp://f.example/x');
        assert.strictEqual(hrefs(h).length, 0);
        assert.ok(h.indexOf('<a') < 0 && h.indexOf('<button') < 0);
    }, { tags: ['unit'] });

    test('escapes surrounding text and URL; no attribute break-out', async function() {
        var L = await loadLinkify();
        var h = L._approvalLinkifyText('<img src=x onerror=1> https://a.com/"><script>');
        assert.ok(h.indexOf('<img') < 0 && h.indexOf('<script') < 0);
        assert.ok(h.indexOf('&lt;img src=x onerror=1&gt;') === 0);
        assert.deepStrictEqual(hrefs(h), ['https://a.com/']);
    }, { tags: ['unit'] });

    test('JSON-stringified URL inside quotes (plain-text fallback) is detected without quotes', async function() {
        var L = await loadLinkify();
        var raw = '{"url": "https://x.service-now.com/api/now/table/incident?sysparm_limit=5&a=b", "partial'; // invalid JSON → escaped text path
        var h = L.linkifyApprovalParamsHtml(L.formatJsonPretty(raw));
        assert.deepStrictEqual(hrefs(h), ['https://x.service-now.com/api/now/table/incident?sysparm_limit=5&amp;a=b']);
        assert.ok(h.indexOf('&quot;url&quot;') >= 0, 'quotes stay escaped text');
    }, { tags: ['unit'] });

    test('pretty JSON: tags untouched, string values linkified, other values intact', async function() {
        var L = await loadLinkify();
        var pretty = L.formatJsonPretty(JSON.stringify({ url: 'https://a.com/x?y=1&z=2', n: 3, txt: 'no link here' }));
        var h = L.linkifyApprovalParamsHtml(pretty);
        assert.deepStrictEqual(hrefs(h), ['https://a.com/x?y=1&amp;z=2']);
        assert.ok(h.indexOf('<span class="json-num">3</span>') >= 0);
        assert.strictEqual(L.linkifyApprovalParamsHtml('<span class="a">plain &amp; text</span>'), '<span class="a">plain &amp; text</span>');
    }, { tags: ['unit'] });
});

describe('approval params linkify — truncated collapsed preview (ui/220)', function() {
    test('long URL: full visible value linked, truncated .json-collapsed preview not linked', async function() {
        var L = await loadLinkify();
        var u = 'https://github.com/acmeco/AppAgent/pulls?q=is%3Apr+is%3Aopen+sort%3Aupdated-desc&page=2&per_page=100';
        var h = L.linkifyApprovalParamsHtml(L.formatJsonPretty(JSON.stringify({ u: u })));
        assert.deepStrictEqual(hrefs(h), [u.replace(/&/g, '&amp;')]);
        var c = h.indexOf('json-collapsed');
        assert.ok(c > 0, 'collapsed preview rendered');
        var collapsed = h.slice(c, h.indexOf('</span>', c));
        assert.ok(collapsed.indexOf('<a') < 0 && collapsed.indexOf('<button') < 0, collapsed);
        assert.ok(collapsed.indexOf('https://github.com/acmeco/AppAgent/pulls') >= 0, 'preview text kept');
        assert.strictEqual(h.indexOf('sort%3Aupdated-d"'), -1, 'no truncated href');
        assert.strictEqual(h.indexOf('data-approval-copy="https://github.com/acmeco/AppAgent/pulls?q=is%3Apr+is%3Aopen+sort%3Aupdated-d"'), -1);
    }, { tags: ['unit'] });

    test('text after a nested collapsed span is linkified again', async function() {
        var L = await loadLinkify();
        var h = L.linkifyApprovalParamsHtml('<span class="json-collapsed json-str">https://a.com/x<span class="json-preview"> +1</span> https://b.com/y</span> https://c.com/z');
        assert.deepStrictEqual(hrefs(h), ['https://c.com/z']);
    }, { tags: ['unit'] });
});

describe('approval params linkify — rendered attributes + clicks (ui/220)', function() {
    test('anchor opens a new tab safely; copy button has label + data', async function() {
        var L = await loadLinkify();
        var h = L._approvalLinkHtml('https://a.com/p?q=1&r=2');
        assert.ok(/<a class="approval-param-link" href="https:\/\/a\.com\/p\?q=1&amp;r=2" target="_blank" rel="noopener noreferrer" data-approval-link="1">/.test(h), h);
        assert.ok(h.indexOf('<button type="button" class="approval-param-copy" data-approval-copy="https://a.com/p?q=1&amp;r=2" title="Copy" aria-label="Copy">') >= 0, h);
        assert.ok(h.indexOf('i-copy') >= 0);
    }, { tags: ['unit'] });

    test('copy click writes clipboard, shows Copied ✓ for 1.5s, never approves', async function() {
        var written = [], timers = [];
        var L = await loadLinkify({
            navigator: { clipboard: { writeText: function(u) { written.push(u); return Promise.resolve(); } } },
            setTimeout: function(fn, ms) { timers.push({ fn: fn, ms: ms }); }
        });
        var attrs = { 'data-approval-copy': 'https://a.com/' }, cls = {};
        var btn = { innerHTML: '', classList: { add: function(c) { cls[c] = 1; }, remove: function(c) { delete cls[c]; } },
            getAttribute: function(k) { return attrs[k]; }, setAttribute: function(k, v) { attrs[k] = v; } };
        var stopped = 0, prevented = 0;
        var ev = { stopPropagation: function() { stopped++; }, preventDefault: function() { prevented++; } };
        var tgt = { closest: function(sel) { return sel === '[data-approval-copy]' ? btn : null; } };
        assert.strictEqual(L._approvalHandleParamLinkClick(ev, tgt), true);
        await Promise.resolve(); await Promise.resolve();
        assert.deepStrictEqual(written, ['https://a.com/']);
        assert.strictEqual(stopped, 1); assert.strictEqual(prevented, 1);
        assert.ok(cls.copied && btn.innerHTML.indexOf('i-check') >= 0 && attrs['aria-label'] === 'Copied');
        assert.strictEqual(timers.length, 1); assert.strictEqual(timers[0].ms, 1500);
        // While copied, a re-render keeps the ✓ state.
        assert.ok(L._approvalLinkHtml('https://a.com/').indexOf('approval-param-copy copied') >= 0);
    }, { tags: ['unit'] });

    test('link click is consumed (stopPropagation, native navigation); other targets fall through', async function() {
        var L = await loadLinkify();
        var stopped = 0, prevented = 0;
        var ev = { stopPropagation: function() { stopped++; }, preventDefault: function() { prevented++; } };
        var link = { closest: function(sel) { return sel === '[data-approval-link]' ? {} : null; } };
        assert.strictEqual(L._approvalHandleParamLinkClick(ev, link), true);
        assert.strictEqual(stopped, 1); assert.strictEqual(prevented, 0);
        assert.strictEqual(L._approvalHandleParamLinkClick(ev, { closest: function() { return null; } }), false);
    }, { tags: ['unit'] });

    test('card wiring: both param previews linkified, handler runs first in the delegated click listener', async function() {
        var s = await loadFile('src/js/ui/220-notification-system.js');
        assert.ok(s.indexOf("linkifyApprovalParamsHtml(formatJsonPretty(argsStr))") >= 0);
        assert.ok(s.indexOf("linkifyApprovalParamsHtml(formatJsonPretty(rowArgs))") >= 0);
        var li = s.indexOf("if (inCard && _approvalHandleParamLinkClick(e, tgt)) {");
        assert.ok(li > 0 && li < s.indexOf("if (ui.menu && !tgt.closest('.approval-split'))"));
        // #1406: a consumed link/copy click still closes an open ▾ menu before returning.
        var consumed = s.slice(li, s.indexOf('return;', li));
        assert.ok(consumed.indexOf('if (ui.menu) { ui.menu = null; _approvalRerenderUi(); }') > 0, consumed);
    }, { tags: ['unit'] });

    test('#1405: UI-state re-render keeps each Parameters panel open / data-auto-opened', async function() {
        var s = await loadFile('src/js/ui/220-notification-system.js');
        var fn = s.slice(s.indexOf('function _renderApprovalCard('), s.indexOf('function _approvalRerenderUi('));
        var cap = fn.indexOf("querySelectorAll('.notification-params'), function(d)");
        var rebuild = fn.indexOf('card.innerHTML =');
        var reapply = fn.indexOf("newParams[pi].setAttribute('data-auto-opened', '1')");
        assert.ok(cap > 0 && cap < rebuild, 'state captured before innerHTML rebuild');
        assert.ok(reapply > rebuild, 're-applied after rebuild');
        assert.ok(fn.indexOf('if (paramsState[pi].open) newParams[pi].open = true;') > rebuild);
    }, { tags: ['unit'] });
});

describe('approval description box linkify (ui/220)', function() {
    test('description URL renders anchor + copy; trailing ")" excluded; HTML escaped', async function() {
        var L = await loadLinkify();
        var msg = 'Live test: approval popup links (see https://github.com/acmeco/AppAgent/pull/1406) <b>x</b>';
        var h = L._approvalLinkifyText(msg);
        assert.deepStrictEqual(hrefs(h), ['https://github.com/acmeco/AppAgent/pull/1406']);
        assert.ok(h.indexOf('data-approval-copy="https://github.com/acmeco/AppAgent/pull/1406"') > 0, 'copy button');
        assert.ok(h.indexOf('</button>) &lt;b&gt;x&lt;/b&gt;') > 0, 'trailing ")" is text and HTML stays escaped: ' + h);
        assert.ok(h.indexOf('<b>') < 0);
        assert.ok(h.indexOf('Live test: approval popup links (see <a ') === 0);
    }, { tags: ['unit'] });

    test('card wiring: single + grouped description boxes use the linkifier', async function() {
        var s = await loadFile('src/js/ui/220-notification-system.js');
        assert.ok(s.indexOf("'<div class=\"notification-status\">' + _approvalLinkifyText(notification.statusMessage) + '</div>'") > 0);
        assert.ok(s.indexOf("'<div class=\"notification-tool-status\">' + _approvalLinkifyText(notif.statusMessage) + '</div>'") > 0);
        assert.strictEqual(s.indexOf('escapeHtml(notification.statusMessage)'), -1);
        assert.strictEqual(s.indexOf('escapeHtml(notif.statusMessage)'), -1);
    }, { tags: ['unit'] });
});

describe('replay path honors Deny & stop (app/030)', function() {
    test('_prStop set before delete _denied; remaining skipped; main loop gated', async function() {
        var s = await loadFile('src/js/app/030-agent-loop.js');
        var a = s.indexOf('// Process pending tool calls from previous pause first');
        var b = s.indexOf('var throttleRetries = 0;');
        assert.ok(a > 0 && b > a);
        var r = s.slice(a, b);
        var set = r.indexOf("if (result._denied && result.intent === 'stop') _prStop = true;");
        assert.ok(set > 0, 'stop flag set in replay loop');
        assert.ok(r.indexOf('delete result._denied;', set) > set, 'flag set before delete');
        assert.ok(r.indexOf('if (_prStop) {') > 0 && r.indexOf('if (_prStop) {') < set, 'remaining replay calls skipped');
        assert.ok(r.indexOf('if (_prStop && !_prInjected) _prStopRun = true;') > set);
        var w = s.indexOf('while (!isChatPaused(streamingChatId)) {', b);
        assert.ok(w > b, 'main loop after replay');
        assert.ok(s.slice(w, w + 300).indexOf('if (_prStopRun) break;') > 0, 'main loop exits first thing on replay stop');
        assert.ok(s.slice(0, a).indexOf('var _prStop = false;') > 0 && s.slice(0, a).indexOf('var _prStopRun = false;') > 0);
    }, { tags: ['unit'] });

    test('replay loop behavior: stop result ends the batch with placeholders', async function() {
        // Evaluate the replay loop's stop logic shape in isolation.
        var s = await loadFile('src/js/app/030-agent-loop.js');
        var a = s.indexOf('            if (_prStop) {');
        var block = s.slice(a, s.indexOf('break;', a) + 'break;'.length) + '\n            }';
        var recorded = [];
        var fn = new Function('pendingToolCalls', 'chat', 'recordDurableToolResult', 'results',
            'return (async function(){ var _prStop = false, ran = [];\n' +
            'for (var pci = 0; pci < pendingToolCalls.length; pci++) {\n' + block + '\n' +
            ' var tc = pendingToolCalls[pci].tc; ran.push(tc.id); var result = results[tc.id];\n' +
            " if (result._denied && result.intent === 'stop') _prStop = true; }\n" +
            'return { ran: ran, stop: _prStop }; })();');
        var pend = [{ tc: { id: 'a', function: { name: 'x' } } }, { tc: { id: 'b', function: { name: 'y' } } }, { tc: { id: 'c', function: { name: 'z' } } }];
        var out = await fn(pend, {}, async function(c, id, name, content) { recorded.push([id, name, JSON.parse(content).success]); },
            { a: { _denied: true, intent: 'stop' }, b: {}, c: {} });
        assert.deepStrictEqual(out, { ran: ['a'], stop: true });
        assert.deepStrictEqual(recorded, [['b', 'y', false], ['c', 'z', false]]);
    }, { tags: ['unit'] });
});
