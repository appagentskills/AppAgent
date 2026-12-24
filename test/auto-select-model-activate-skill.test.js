// A newly added model becomes the selected one; a newly added skill is active by
// default (editor and manage_skill create). Edits leave both states alone.
// Real source: ui/040 + ui/160 (model save, changeProvider), ui/010 (skill editor),
// tools/080 (manage_skill), core/070 + ui/150 (capability gate).
var WS = args.workspace;
var U = await runFile('test/ui-helpers.js', { workspace: WS }, WS);
var ICONS = 'src/js/core/060-ui-constants.js';

describe('adding a model selects it', function() {
    afterEach(function() { U.cleanupAll(); });
    async function setup(name, save) {
        var s = U.stubs(), provs = [{ name: 'Old', model: 'gpt-5', isChatGPTOAuth: true, apiKey: 'oauth' },
            { name: 'Other', model: 'gpt-5', isChatGPTOAuth: true, apiKey: 'oauth' }];
        var stored = {}, pushes = [];
        var m = await loadModules([ICONS, 'src/js/ui/180-search.js', 'src/js/ui/140-dropdowns.js', 'src/js/ui/040-tools-settings.js', 'src/js/ui/160-notifications.js', 'src/js/tools/120-actions.js'], {
            workspace: WS, lenient: true, passthrough: U.DOM_PASSTHROUGH, globals: {
                document: document, window: fakeWindow(), chrome: fakeChrome(), CSS: CSS, navigator: { userAgent: 'ui-test' },
                showSnackbar: s.showSnackbar, apiProviders: provs, DEFAULT_API_PROVIDERS: [], llmEndpoints: [], currentProvider: 'Old',
                getProviderById: function(n) { return provs.find(function(p) { return p.name === n; }) || null; },
                saveApiProvider: save || function(p, original) {
                    var i = provs.findIndex(function(x) { return x.name === (original || p.name); });
                    if (i >= 0) provs[i] = p; else provs.push(p);
                    return Promise.resolve(p);
                },
                appStorage: { setItem: function(k, v) { stored[k] = v; }, getItem: function() { return null; }, removeItem: function() {} },
                pushProviderChangeToOffscreen: function(id, chat) { pushes.push([id, chat]); },
                fetchCredits: function() {}, invalidateCreditsRequests: function() {},
                chats: {}, currentChatId: null, activeStreamingChatId: null, runningChatIds: {}
            } });
        await U.mountDom({ html: '<div id="api-provider-modal"></div><div id="custom-api-providers-list"></div><input id="provider-name" value="' + name + '">' +
            '<input id="provider-model" value="gpt-5"><input id="provider-provider" value=""><div id="provider-auth-kind">' +
            '<div class="radio-option selected" data-value="chatgpt"></div></div>' });
        return { m: m, stored: stored, pushes: pushes, snack: s.showSnackbar, current: function() { return m.__scope.currentProvider; } };
    }
    test('add: selected, persisted, sent to the worker and marked active in the list', async function() {
        var L = await setup('New');
        await L.m.saveApiProviderFromModal('');
        assert.strictEqual(L.current(), 'New');
        assert.strictEqual(L.stored.appagent_provider, 'New');
        assert.deepStrictEqual(L.pushes, [['New', null]]);
        assert.strictEqual(document.querySelector('.api-provider-row.active .api-provider-name').textContent, 'New');
        assert.strictEqual(document.getElementById('api-provider-modal'), null);
    }, { tags: ['unit'] });
    test('add while the open chat runs on a ChatGPT model names that chat for abort', async function() {
        var L = await setup('New');
        L.m.__scope.currentChatId = 'c1';
        L.m.__scope.runningChatIds = { c1: true };
        await L.m.saveApiProviderFromModal('');
        assert.deepStrictEqual(L.pushes, [['New', 'c1']]);
    }, { tags: ['unit'] });
    test('edit of an unselected model does not change the selection', async function() {
        var L = await setup('Other');
        await L.m.saveApiProviderFromModal('Other');
        assert.strictEqual(L.current(), 'Old');
        assert.deepStrictEqual(L.pushes, []);
    }, { tags: ['unit'] });
    test('failed save selects nothing and keeps the modal open', async function() {
        var L = await setup('New', function() { return Promise.reject(new Error('idb down')); });
        await L.m.saveApiProviderFromModal('');
        assert.strictEqual(L.current(), 'Old');
        assert.deepStrictEqual(L.pushes, []);
        assert.strictEqual(L.snack.calls[0][1], 'error');
        assert.ok(document.getElementById('api-provider-modal'));
    }, { tags: ['unit'] });
});

describe('saving a skill in the editor', function() {
    afterEach(function() { U.cleanupAll(); });
    async function setup(opts) {
        var s = U.stubs(), activated = [], active = {}, all = opts.skills || {};
        var m = await loadModules([ICONS, 'src/js/ui/010-skills-ui.js'], {
            workspace: WS, lenient: true, passthrough: U.DOM_PASSTHROUGH, globals: {
                document: document, window: fakeWindow(), CSS: CSS, showSnackbar: s.showSnackbar,
                skills: all, activeSkills: active, skillTools: {}, currentEditingSkill: opts.editing || null,
                appStorage: { setItem: function() {}, getItem: function() { return null; }, removeItem: function() {} },
                history: { state: null, length: 1, back: function() {} }, replaceHistoryState: function() {},
                renderSkillsList: function() {}, renderAllActionPlacements: function() {},
                saveSkill: function(sk) { all[sk.id] = sk; return Promise.resolve(); },
                activateSkill: async function(id) {
                    activated.push(id);
                    if (opts.fail) return { success: false, error: 'tool parse error' };
                    if (opts.boom) throw new Error('storage down');
                    active[id] = {};
                    return { success: true };
                }
            } });
        await U.mountDom({ html: '<div id="skill-editor-panel"></div><div id="skills-list-panel"></div><div id="skills-list"></div>' +
            '<input id="skill-name-input" value="fresh"><textarea id="skill-description-input">d</textarea><textarea id="skill-body-input">b</textarea>' });
        return { m: m, activated: activated, active: active, skills: all, snack: s.showSnackbar };
    }
    test('a new skill is activated and reported as saved', async function() {
        var L = await setup({});
        await L.m.saveCurrentSkill();
        assert.deepStrictEqual(L.activated, ['fresh']);
        assert.ok(L.active.fresh);
        assert.deepStrictEqual(L.snack.calls.map(function(c) { return c.slice(0, 2); }), [['Skill saved', 'success']]);
    }, { tags: ['unit'] });
    test('editing an inactive skill leaves it inactive', async function() {
        var L = await setup({ skills: { fresh: { id: 'fresh', name: 'fresh', description: 'old' } }, editing: 'fresh' });
        await L.m.saveCurrentSkill();
        assert.strictEqual(L.skills.fresh.description, 'd');
        assert.deepStrictEqual(L.activated, []);
        assert.deepStrictEqual(L.active, {});
    }, { tags: ['unit'] });
    test('activation failure (result or throw) keeps the skill and shows the error', async function() {
        var L = await setup({ fail: true });
        await L.m.saveCurrentSkill();
        assert.ok(L.skills.fresh);
        assert.strictEqual(L.snack.calls.length, 1);
        assert.match(L.snack.calls[0][0], /tool parse error/);
        assert.strictEqual(L.snack.calls[0][1], 'error');
        U.cleanupAll();
        var T = await setup({ boom: true });
        await T.m.saveCurrentSkill();
        assert.ok(T.skills.fresh);
        assert.match(T.snack.calls[0][0], /storage down/);
        assert.strictEqual(T.snack.calls[0][1], 'error');
    }, { tags: ['unit'] });
});

describe('manage_skill with the activate capability disabled', function() {
    async function create(activate) {
        var all = {};
        var m = await loadModules(['src/js/tools/080-widget-tools.js'], { workspace: WS, lenient: true, globals: {
            skills: all, activeSkills: {}, isSkillTool: function() { return false; }, renderSkillsList: function() {},
            getDisabledTools: function() { return ['manage_skill:activate']; },
            saveSkill: function(sk) { all[sk.id] = sk; return Promise.resolve(); }, activateSkill: activate
        } });
        return { res: await m.executeManageSkill({ action: 'create', name: 'My Skill', description: 'd', body: 'b' }), skills: all };
    }
    test('create still activates the new skill', async function() {
        var ids = [];
        var r = await create(async function(id) { ids.push(id); return { success: true }; });
        assert.deepStrictEqual(ids, ['my-skill']);
        assert.strictEqual(r.res.activated, true);
        assert.strictEqual('activation_error' in r.res, false);
    }, { tags: ['unit'] });
    test('create keeps the skill and returns the activation error', async function() {
        var r = await create(async function() { return { success: false, error: 'tool parse error' }; });
        assert.ok(r.skills['my-skill']);
        assert.strictEqual(r.res.success, true);
        assert.strictEqual(r.res.activated, false);
        assert.strictEqual(r.res.activation_error, 'tool parse error');
        var t = await create(async function() { throw new Error('storage down'); });
        assert.ok(t.skills['my-skill']);
        assert.strictEqual(t.res.activation_error, 'storage down');
    }, { tags: ['unit'] });
    test('the explicit activate action is still refused by the approval gate', async function() {
        var m = await loadModules([ICONS, 'src/js/core/070-permissions.js', 'src/js/ui/140-dropdowns.js', 'src/js/ui/150-tool-approval.js'], { workspace: WS, lenient: true, globals: {
            document: document, window: fakeWindow(), toolPermissions: { 'manage_skill:activate': 'disabled' }, instancePermissions: {},
            chats: {}, currentChatId: null, activeStreamingChatId: null
        } });
        var r = await m.requestProgrammaticToolApproval('manage_skill', { action: 'activate', skill_id: 'x' }, {});
        assert.strictEqual(r.allowed, false);
        assert.strictEqual(r.permissionKey, 'manage_skill:activate');
        assert.match(r.error, /disabled by user settings/);
    }, { tags: ['unit'] });
});
