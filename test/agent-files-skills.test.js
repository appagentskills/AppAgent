test('Agent Files: compact discovery, shadowing, updates and safe nested assets', async function() {
    var src = await loadFile('src/js/tools/170-local-folders.js');
    var widget = await loadFile('src/js/tools/080-widget-tools.js');
    var api = await evalModule(src + '\n' + widget.match(/async function executeGetSkill\(args\) \{[\s\S]*?\n\}/)[0] + `
        var skills = {}, activeSkills = {}, manifest = '---\\nname: Demo\\ndescription: Hello\\n---\\nPrivate';
        lfResolveFolder = async () => ({root:{}});
        _lfDirAt = async () => ({async *values() {
            for (let i=0; i<1000; i++) yield {kind:'file',name:'noise'+i};
            yield {kind:'directory',name:'constructor'};
        }});
        lfListDir = async (folder,path) => ({entries: path === 'skills' ? [] : [{kind:'file',path:'skills/constructor/sub/a.js'}]});
        lfGetFile = async () => ({file:new Blob([manifest])});
        lfReadFileBytes = async (folder,path) => ({bytes:new TextEncoder().encode(path.endsWith('SKILL.md') ? manifest : 'throw 42')});
        var getSkillAssets = async () => [];
        return {skills, summary:()=>agentSkillSummary(skills), refresh:refreshAgentSkills, get:executeGetSkill,
            update:async text=>{manifest=text; await agentSkillsChanged('virtual',['skills']);}};
    `);
    await api.refresh();
    assert.equal(api.summary(), '- Demo (id: constructor) [Agent Files]: Hello\n');
    var result = await api.get({skill_id:'constructor'});
    assert.equal(result.files[0].filename, 'sub/a.js');
    assert.equal(result.skill.is_active, false);
    var read = filename => api.get({skill_id:'constructor',action:'read_file',filename});
    assert.equal((await read('sub/a.js')).content, 'throw 42');
    for (var bad of ['../x','/x','a\\..\\x','C:/x','./x','']) assert.equal((await read(bad)).success, false);
    assert.equal((await api.get({skill_id:'../constructor'})).success, false);
    await api.update('# New');
    assert.match(api.summary(), /New/);
    api.skills.constructor = {id:'constructor',body:'builtin'};
    assert.equal(api.summary(), '');
    assert.equal((await api.get({skill_id:'constructor'})).skill.content, 'builtin');
    delete api.skills.constructor;
    await api.update('');
    assert.equal(api.summary(), '');
});
