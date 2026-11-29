// PR #1405 Option D (approval messages): the real source of the verdict
// builders (SW + page twin), _attachApprovalUserNote and the executeTool
// wrapper is cut from src and evaluated with in-memory stubs.
// Run: run_tests { files: ['test/approval-messages.test.js'] }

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
function build(code, ret, stubs) {
    stubs = stubs || {};
    var names = Object.keys(stubs);
    var f = new Function(names.join(','), code + '\nreturn ' + ret + ';');
    return f.apply(null, names.map(function(n) { return stubs[n]; }));
}

var OLD_DENY = 'web_fetch was denied by the user. Stop this operation — don\'t retry it or work around it. Acknowledge the denial and ask the user how they\'d like to proceed.';

function verdictSuite(label, file, fnName) {
    describe(label, function() {
        var V = null;
        async function v() {
            if (!V) V = build(extractFn(await loadFile(file), fnName), fnName);
            return V;
        }
        test('allow → {allowed:true}; a note rides along trimmed', async function() {
            var f = await v();
            assert.deepStrictEqual(f('web_fetch', true), { allowed: true });
            assert.deepStrictEqual(f('web_fetch', true, '  use the staging url '), { allowed: true, userMessage: 'use the staging url' });
        }, { tags: ['unit'] });
        test('deny with no message → historical wording, no extra fields', async function() {
            var f = await v();
            assert.deepStrictEqual(f('web_fetch', false), { allowed: false, error: OLD_DENY });
            assert.deepStrictEqual(f('web_fetch', false, '   '), { allowed: false, error: OLD_DENY });
        }, { tags: ['unit'] });
        test('deny with a reason → reason + "may try another way"', async function() {
            var r = (await v())('web_fetch', false, 'wrong host');
            assert.strictEqual(r.allowed, false);
            assert.strictEqual(r.userMessage, 'wrong host');
            assert.ok(r.error.indexOf('"wrong host"') >= 0, r.error);
            assert.ok(/may try another way/.test(r.error), r.error);
            assert.ok(r.error.indexOf("don't retry") < 0, 'reason-only deny must not forbid alternatives');
            assert.strictEqual(r.userIntent, undefined);
        }, { tags: ['unit'] });
        test('deny & stop → "don\'t retry" + reason + stop intent', async function() {
            var f = await v();
            var r = f('web_fetch', false, 'too risky', 'stop');
            assert.strictEqual(r.userIntent, 'stop');
            assert.ok(r.error.indexOf("don't retry") >= 0, r.error);
            assert.ok(r.error.indexOf('"too risky"') >= 0, r.error);
            assert.ok(/stop the task/.test(r.error), r.error);
            var r2 = f('web_fetch', false, '', 'stop');
            assert.ok(r2.error.indexOf(OLD_DENY) === 0 && r2.userMessage === undefined, r2.error);
        }, { tags: ['unit'] });
    });
}
verdictSuite('_swApprovalVerdict (worker/120)', 'src/js/worker/120-tool-routing.js', '_swApprovalVerdict');
verdictSuite('_pageApprovalVerdict (ui/150)', 'src/js/ui/150-tool-approval.js', '_pageApprovalVerdict');

describe('_attachApprovalUserNote + executeTool wrapper (tools/020)', function() {
    var SRC = null;
    async function src() { return SRC || (SRC = await loadFile('src/js/tools/020-tool-execution.js')); }
    async function wrapper(outer) {
        var s = await src();
        return build(extractFn(s, '_attachApprovalUserNote') + '\n' + extractFn(s, 'executeTool'), 'executeTool', { _executeToolOuter: outer });
    }
    test('adds user_note to object results; untouched without a note', async function() {
        var A = build(extractFn(await src(), '_attachApprovalUserNote'), '_attachApprovalUserNote');
        assert.deepStrictEqual(A({ success: true }, 'use staging'), { success: true, user_note: 'use staging' });
        var o = { success: true, x: 1 };
        assert.strictEqual(A(o, null), o);
        assert.deepStrictEqual(o, { success: true, x: 1 });
        assert.deepStrictEqual(A({ user_note: 'keep' }, 'new'), { user_note: 'keep' });
        assert.strictEqual(A('str', 'n'), 'str');
        var arr = [1]; assert.strictEqual(A(arr, 'n'), arr); assert.strictEqual(arr.user_note, undefined);
    }, { tags: ['unit'] });
    test('no note: args, return values and _denied shape pass through', async function() {
        var seen = null, ret;
        var ex = await wrapper(async function(n, a, mi, o) { seen = [n, a, mi, o]; return ret; });
        var args = { q: 1 };
        ret = { success: false, _denied: true, error: 'x' };
        var r = await ex('t', args, 3, { fromSandbox: true });
        assert.strictEqual(r, ret);
        assert.deepStrictEqual(r, { success: false, _denied: true, error: 'x' });
        assert.strictEqual(seen[0], 't'); assert.strictEqual(seen[1], args); assert.strictEqual(seen[2], 3);
        assert.strictEqual(seen[3].fromSandbox, true);
        ret = 'plain'; assert.strictEqual(await ex('t', {}), 'plain');
        ret = undefined; assert.strictEqual(await ex('t', {}), undefined);
    }, { tags: ['unit'] });
    test('rejections propagate unchanged', async function() {
        var boom = new Error('boom');
        var ex = await wrapper(async function() { throw boom; });
        var caught = null;
        try { await ex('t', {}); } catch (e) { caught = e; }
        assert.strictEqual(caught, boom);
    }, { tags: ['unit'] });
    test('approve-with-message attaches user_note; caller hook still fires; no state leaks across calls', async function() {
        var hookCalls = [];
        var note = 'use staging';
        var ex = await wrapper(async function(n, a, mi, o) {
            o._onApprovalSettled({ allowed: true, userMessage: note });
            return { success: true };
        });
        var r = await ex('t', {}, 0, { _onApprovalSettled: function(ap) { hookCalls.push(ap); } });
        assert.deepStrictEqual(r, { success: true, user_note: 'use staging' });
        assert.strictEqual(hookCalls.length, 1);
        note = undefined;
        assert.deepStrictEqual(await ex('t', {}), { success: true });
        var exDeny = await wrapper(async function(n, a, mi, o) {
            o._onApprovalSettled({ allowed: false, userMessage: 'no' });
            return { success: false, _denied: true };
        });
        assert.deepStrictEqual(await exDeny('t', {}), { success: false, _denied: true });
    }, { tags: ['unit'] });
});

describe('transcript approval label (ui/250)', function() {
    test('denied+stop label and escaped, truncated note span', async function() {
        var s = await loadFile('src/js/ui/250-message-render.js');
        assert.ok(s.indexOf("approval.msg.userIntent === 'stop') statusLabel = t('Denied & stopped')") >= 0);
        assert.ok(s.indexOf('class="tool-status-note" title="\' + escapeHtml(apNote) + \'">\' + escapeHtml(apNoteShort)') >= 0);
        var css = await loadFile('src/css/05-tools.css');
        assert.ok(/\.tool-status-note\s*\{/.test(css));
    }, { tags: ['unit'] });
});
