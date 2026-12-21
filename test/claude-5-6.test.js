// Claude Opus 5.6 / Sonnet 5.6 (Dec 2026): seeds, one-shot migration, thinking-off.
function _cut(s, a, b) { var i = s.indexOf(a), j = s.indexOf(b, i); if (i < 0 || j < 0) throw new Error('marker: ' + a); return s.slice(i, j); }
async function _cfg56() {
    var s = await loadFile('src/js/core/030-config.js');
    return new Function(_cut(s, 'var DEFAULT_API_PROVIDERS = [', '// ─── Per-spawn model selection') +
        '\nreturn { defaults: DEFAULT_API_PROVIDERS, off: thinkingOffShapeFor, is56: isClaude56Plus, bound: isThinkingBindingModel };')();
}
async function _mig56(list, selected, done) {
    var cfg = await _cfg56(), s = await loadFile('src/js/core/130-indexeddb.js');
    var body = _cut(s, 'var migratedDefaults = false;', '                    if (migratedDefaults) await saveAllApiProviders();');
    var v = selected, st = { getItem: function() { return v; }, setItem: function(k, x) { v = x; } };
    var out = new Function('apiProviders', 'currentProvider', 'appStorage', 'DEFAULT_API_PROVIDERS', 'claude56SeedsDone', body + '\nreturn apiProviders;')(list, selected, st, cfg.defaults, done);
    return { list: out, stored: v };
}
var _EP56 = 'https://api.anthropic.com/v1/messages', _OR56 = 'https://openrouter.ai/api/v1/chat/completions';
function _opus55(x) { return Object.assign({ name: 'Opus 5.5', model: 'claude-opus-5-5', endpoint: _EP56, apiKey: 'oauth', effort: 'medium', isClaudeOAuth: true }, x || {}); }
describe('Claude 5.6', function() {
    test('seeds carry 5.6 ids at medium effort', async function() {
        var by = {}; (await _cfg56()).defaults.forEach(function(p) { by[p.name] = p.model + '|' + p.effort; });
        assert.strictEqual(by['Opus 5.6'], 'claude-opus-5-6|medium');
        assert.strictEqual(by['Sonnet 5.6'], 'claude-sonnet-5-6|medium');
        assert.strictEqual(by['sonnet-5.6'], 'anthropic/claude-sonnet-5.6|medium');
        assert.strictEqual(by['Opus 5.5'], undefined);
    });
    test('5.6+ detection and thinking-off shapes; 5.5 unchanged', async function() {
        var m = await _cfg56();
        ['claude-opus-5-6', 'anthropic/claude-sonnet-5.6', 'claude-sonnet-5-6-20261221', 'claude-opus-6'].forEach(function(id) { assert.strictEqual(m.is56(id), true, id); assert.strictEqual(m.bound(id), true, id); });
        ['claude-opus-5-5', 'claude-sonnet-5-5-20260915', 'claude-sonnet-5', 'claude-opus-5-20260701', 'claude-haiku-5-5', 'claude-fable-5-2'].forEach(function(id) { assert.strictEqual(m.is56(id), false, id); });
        assert.strictEqual(m.off('claude-sonnet-5-6', null), null);
        assert.deepStrictEqual(m.off('claude-sonnet-5-5', null), { type: 'between_tools' });
        assert.deepStrictEqual(m.off('claude-haiku-5-5', null), { type: 'disabled' });
    });
    test('untouched 5.5 seeds move once, keep the key and the selection follows', async function() {
        var r = await _mig56([_opus55(), { name: 'sonnet-5.5', model: 'anthropic/claude-sonnet-5.5', endpoint: _OR56, apiKey: 'sk-user', effort: 'high' }], 'Opus 5.5', false);
        assert.deepStrictEqual(r.list.map(function(p) { return p.name; }), ['Opus 5.6', 'sonnet-5.6']);
        assert.strictEqual(r.list[1].apiKey, 'sk-user');
        assert.strictEqual(r.stored, 'Opus 5.6');
    });
    test('customized 5.5 and a 5.5 re-added after the migration are kept', async function() {
        var custom = await _mig56([_opus55({ effort: 'xhigh' })], 'Opus 5.5', false);
        assert.deepStrictEqual(custom.list, [_opus55({ effort: 'xhigh' })]);
        assert.strictEqual(custom.stored, 'Opus 5.5');
        var again = await _mig56([_opus55()], 'Opus 5.5', true);
        assert.deepStrictEqual(again.list, [_opus55()]);
    });
});
