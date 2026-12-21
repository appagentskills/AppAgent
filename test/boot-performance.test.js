test('panel continues, worker joins scan and waits through invalidation', async function() {
    var src = await loadFile('src/js/tools/170-local-folders.js');
    var engine = await loadFile('src/js/core/140-skills-engine.js');
    var api = await evalModule(src + '\n' + engine.match(/async function loadActiveSkills[^]*?\n}/)[0] + `
        var skillTools={},activeSkills={},getSetting=async()=>({}),calls=0,release;
        lfResolveFolder=async()=>{if (++calls===1) await new Promise(r=>release=r); return {root:{}};};
        _lfDirAt=async()=>({async *values(){yield {kind:'directory',name:'demo'};}});
        lfGetFile=async()=>({file:new Blob(['# Fresh'])});
        return {load:loadActiveSkills, invalidate:()=>refreshAgentSkills(true),release:()=>release(),calls:()=>calls,summary:()=>agentSkillSummary({})};
    `);
    await api.load(true);
    var ready=false, worker=api.load().then(()=>ready=true);
    api.invalidate(); api.invalidate();
    await Promise.resolve();
    assert.equal(ready,false);
    assert.equal(api.calls(),1);
    api.release(); await worker;
    assert.equal(api.calls(),2);
    assert.match(api.summary(),/Fresh/);
});
test('cold disk rows avoid repeated stripping; replacements and failures retry', async function() {
    var src=await loadFile('src/js/ui/070-dashboard-ui.js');
    var guard=src.split('\n').find(l=>l.includes('if (_carryCandidates['));
    var result=await evalModule(`var _ids=['disk','replacement','failed'], chats={disk:1,replacement:2,failed:3}, _carryCandidates={replacement:{}}, _bootStripFailed={failed:true}, seen=[];
        function _bootStripLoadedChat(c){seen.push(c);}
        for(var _si=0;_si<3;_si++){${guard}}
        return seen.join(',');`);
    assert.equal(result,'2,3');
});
test('delayed key enumeration overlaps skills read and counts toward hydration', async function() {
    var ui=await loadFile('src/js/ui/070-dashboard-ui.js'), init=await loadFile('src/js/core/120-init.js');
    var keys=ui.slice(ui.indexOf('var _loadT0 = Date.now();'),ui.indexOf('// Phase 2 — fetch records'));
    var start=init.slice(init.indexOf('var phaseStart = Date.now()'),init.indexOf("bootPhase('hydration-wait');"));
    var join=init.match(/await skillsReady;\s*bootPhase\('skillsJoin'\);/)[0];
    var api=await evalModule(`
        var now=0,Date={now:()=>now},window={},req={result:[]},finish,keyMs;
        var chatStoreName='chats',BOOT_CHATS_TX_DEADLINE_MS=500,BOOT_HYDRATION_DEADLINE_MS=1000,setTimeout=()=>{};
        function withStore(a,b,fn){return fn({objectStore:()=>({getAllKeys:()=>req})});}
        function _chatsLoadCrumb(p,x){keyMs=x.keyMs;}
        function loadSkillsFromStorage(){return new Promise(r=>finish=r);}
        var _bootHydration=(async()=>{${keys} return Date.now()-_loadT0;})();
        var done=(async()=>{${start} bootPhase('hydration-wait'); ${join} return phaseTimes;})();
        return {done,elapsed:_bootHydration,skills(){now=40;finish();},keys(){now=100;req.onsuccess();},keyMs:()=>keyMs};`);
    api.skills(); await Promise.resolve(); api.keys();
    var times=await api.done;
    assert.equal(api.keyMs(),100); assert.equal(await api.elapsed,100);
    assert.equal(times.skillsReadMs,40); assert.equal(times.skillsJoin,0);
    assert.equal(times['hydration-wait'],100);
});

test('hydration to final render: inert filtered preview while WidgetStore waits', async function() {
    var init = await loadFile('src/js/core/120-init.js');
    var search = await loadFile('src/js/ui/180-search.js');
    var boot = init.slice(init.indexOf('var BOOT_HYDRATION_DEADLINE_MS'), init.indexOf('// Deep-link to a specific chat'));
    var renderer = search.slice(search.indexOf('function _renderChatListNow()'), search.indexOf('// Find ALL search matches'));
    var start = await evalModule(`return function(mode) {
        var noop=()=>{}, window={}, setTimeout=noop, loadSkillsFromStorage=()=>mode==='skills'?gate:Promise.resolve();
        var loadApiProviders=()=>{if(mode==='skills') entered();}, loadProviderFromStorage=noop, loadToolPermissions=noop,
            loadCacheTokenLimit=noop, loadAssumedContextTokens=noop, loadCustomSystemPrompt=noop,
            loadHooksSettings=noop, loadActiveSkills=noop, importEmbeddedSkills = noop,
            loadDashboardWidgets=noop, loadAllDocuments=noop, loadAllActionStates=noop,
            cleanupStaleWorkspaces=noop, setSetting=noop, updateWorkspaceHeaderStatus=noop,
            triggerNavWorkspaceSync=noop, restorePendingImagesFromSession=noop,
            restorePendingTextsFromStorage=noop, renderAllActionPlacements=noop, updateModelDisplay=noop;
        var list={inert:false,childElementCount:0,innerHTML:'',querySelector:noop}, document={getElementById:()=>list};
        var chats={a:{id:'public'},b:{id:'private',isSubAgent:true},c:{id:'hidden',isBackground:true}};
        var _chatsHydrated=false, _storageDegraded=false, chatSearchQuery=mode==='search'?'x':'', _chatListTrailingTimer=null;
        async function loadChatsFromStorage(){ _chatsHydrated=mode!=='failed'; _storageDegraded=mode==='degraded'; }
        var _chatListLimitQuery='', _chatListLimit=20, _maybeResetChatListLimit=noop,
            _attachChatListScrollLoader=noop, chatMessageCount=()=>1, chatMatchesSearch=()=>true,
            renderChatItem=c=>{if(mode==='throw') throw Error('preview'); return c.id;};
        ${renderer}
        var release, entered, waiting=new Promise(r=>entered=r), gate=new Promise((r,j)=>{release=r;reject=j;}), reject;
        var WidgetStore={init(){entered();return gate;},list:()=>[]};
        function renderChatList(){list.innerHTML='final';}
        var done=(async()=>{ ${boot} })();
        return {waiting,release,reject,list,done};
    }`);
    for (var stage of ['skills','widgets']) {
        var failed=start(stage), error=Error(stage+' rejection');
        await Promise.race([failed.waiting,failed.done]);
        assert.equal(failed.list.innerHTML,'public');
        assert.equal(failed.list.inert,true);
        failed.reject(error);
        assert.equal(await failed.done.catch(e=>e),error);
        assert.equal(failed.list.innerHTML,'');
        assert.equal(failed.list._aaLastHtml,null);
        assert.equal(failed.list.inert,false);
    }
    for (var mode of ['ok','failed','degraded','throw','search']) {
        var run=start(mode);
        await Promise.race([run.waiting,run.done]);
        assert.equal(run.list.innerHTML,mode==='ok'?'public':'');
        assert.equal(run.list.inert,mode==='ok');
        run.release(); await run.done;
        assert.equal(run.list.innerHTML,'final');
        assert.equal(run.list.inert,false);
    }
});
