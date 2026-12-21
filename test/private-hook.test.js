describe('private answer batch', function() {
    test('private retry wire preserves named prefix and names each singleton', async function(){
        let chat={messages:[]}, provider={model:'gpt-5',endpoint:'https://api.openai.com/v1/chat/completions'};
        let wire=await loadModules(['src/js/core/070-permissions.js','src/js/core/080-tools.js','src/js/worker/025-permissions-helpers.js','src/js/app/020-api-messages.js','src/js/app/010-llm-streaming.js'],{lenient:true,globals:{
            chrome:fakeChrome(),window:fakeWindow(),chats:{c:chat},resolveChatProviderName:()=> 'fixture',getProviderById:()=>provider,
            hooksEnabled:{autoTldr:true,autoTitle:true,autoLinks:true,autoCaveat:true},toolPermissions:{},instancePermissions:{},sessionPermissions:{},INSTANCE_PERMISSION_KEYS:['browser:read'],getInstanceToolPermission:()=> 'allow',getToolPermission:()=> 'allow',self:{},getSystemPromptWithContext:()=> 'System',getGlobalMaxTokens:()=>1024,isAdaptiveOnlyClaude:()=>false,
            getGlobalThinkingBudget:()=>0,isThinkingBindingModel:()=>false,isLocalLLMEndpoint:()=>false,URL:URL
        }});

        async function capture(retryNames,privateHook=true){
            let metrics={privateHook,retryNames}, body;
            Object.defineProperty(metrics,'requestBody',{set:v=>{body=v;throw Error('captured');}});
            try { await wire.callOpenRouterStreaming('fixture',[{role:'user',content:'metadata'}],null,null,null,null,null,null,'c',metrics); }
            catch(e){assert.strictEqual(e.message,'captured');}
            return body;
        }
        let one=['set_tldr'], links=['set_links'];
        let first=await capture(), single=await capture(one);
        assert.strictEqual(first.tool_choice,'auto');
        assert.strictEqual((await capture(one,false)).tool_choice,'auto');
        assert.deepStrictEqual(single.tools,first.tools);
        assert.deepStrictEqual(single.tool_choice,{type:'function',function:{name:'set_tldr'}});
        let second=await capture(links);
        assert.deepStrictEqual(second.tools,first.tools);
        assert.strictEqual(second.tool_choice.function.name,'set_links');
        provider.endpoint='https://example.invalid/v1/responses';
        assert.deepStrictEqual((await capture(one)).tool_choice,{type:'function',name:'set_tldr'});
        assert.strictEqual((await capture(links)).tool_choice.name,'set_links');
        provider.endpoint='https://example.invalid/v1/messages';
        assert.strictEqual((await capture(one)).tool_choice,undefined);
        provider.endpoint='https://example.invalid';
        assert.strictEqual((await capture(one)).tool_choice,'auto');
        provider.isClaudeOAuth=true;
        assert.strictEqual((await capture(one)).tool_choice,'auto');
        provider.isClaudeOAuth=false; provider.isChatGPTOAuth=true;
        // Exercise the real transformer without booting Chrome service-worker listeners.
        let source=await loadFile('src/platform/extension/background.js');
        let start=source.indexOf('function transformToResponses(');
        let transform=source.slice(start,source.indexOf('\n}',start)+2);
        let bg={transformToResponses:Function('_openaiModelQuirks','_openaiContentParts','_openaiTextOf','_openaiNormalizeModelSlug','isChatGPTAstraModel','isChatGPTGpt61SolModel','isChatGPTGpt6SolLunaModel','return '+transform)(()=>({}),()=>[],String,String,()=>false,()=>false,()=>false)};
        assert.deepStrictEqual(bg.transformToResponses(await capture(one)).tool_choice,{type:'function',name:'set_tldr'});
        assert.strictEqual(bg.transformToResponses(await capture(links)).tool_choice.name,'set_links');
    });
    async function privateSseFixture(){
        let choice;
        let chat={messages:[]}, provider={model:'gpt-5',endpoint:'https://api.openai.com/v1/chat/completions'};
        let wire=await loadModules(['src/js/core/070-permissions.js','src/js/core/080-tools.js','src/js/worker/025-permissions-helpers.js','src/js/app/020-api-messages.js','src/js/app/010-llm-streaming.js'],{lenient:true,globals:{
            chrome:fakeChrome(),window:fakeWindow(),chats:{c:chat},resolveChatProviderName:()=> 'fixture',getProviderById:()=>provider,
            hooksEnabled:{autoTldr:true,autoTitle:true,autoLinks:true,autoCaveat:true},toolPermissions:{},instancePermissions:{},sessionPermissions:{},INSTANCE_PERMISSION_KEYS:['browser:read'],getInstanceToolPermission:()=> 'allow',getToolPermission:()=> 'allow',self:{},getSystemPromptWithContext:()=> 'System',getGlobalMaxTokens:()=>1024,isAdaptiveOnlyClaude:()=>false,
            getGlobalThinkingBudget:()=>0,isThinkingBindingModel:()=>false,isLocalLLMEndpoint:()=>false,URL:URL,Platform:{instanceUrl:'fixture'},setLLMConnectionStatus:()=>{},TextDecoder,
            fetch:async()=>{
                let value=new TextEncoder().encode([].concat(choice).map(c=>'data: '+JSON.stringify({choices:[c]})+'\n\n').join('')+'data: [DONE]\n\n');
                return {ok:true,body:{getReader:()=>({read:async()=>{let chunk=value; value=null; return chunk?{value:chunk,done:false}:{done:true};}})}};
            }
        }});

        return async function(frame,done,metrics={privateHook:true}) {
            choice=frame;
            await wire.callOpenRouterStreaming('fixture',[],()=>{},()=>{},()=>{},done,null,null,'c',metrics);
        };
    }
    test('private SSE resolves placeholders by ID only at EOF',async function(){
        let parse=await privateSseFixture(), reply;
        let call=tldr=>({id:'a',function:{name:'set_tldr',arguments:JSON.stringify({tldr})}});
        let delta={tool_calls:[null,{index:0,id:'a'}]}, message={tool_calls:[call('Fallback')]};
        for(let frames of [[{delta,message}],[{delta:{},message},{delta},{delta:{},message}],[{delta,message},{delta:{tool_calls:[{index:0,function:call('Stream').function}]}}]]) {
            await parse(frames,v=>reply=v);
            assert.strictEqual(reply.tool_calls.length,1);
            assert.deepStrictEqual(reply.tool_calls[0].function,call(frames.length===2?'Stream':'Fallback').function);
        }
        for(let msg of [undefined,{tool_calls:[{...call('Wrong'),id:'b',index:0}]}]) {
            await parse({delta,message:msg},v=>reply=v);
            assert.strictEqual(reply.tool_calls,null);
            assert.strictEqual(reply.malformedToolCalls,true);
        }
    });
    test('indexless private IDs remain distinct without joining anonymous fragments',async function(){
        let parse=await privateSseFixture(),reply;
        let call=id=>({id,function:{name:'set_tldr',arguments:JSON.stringify({tldr:id})}});
        for(let ids of [['a','b'],['b','a']]) for(let snapshots of [['a'],['a','b']]) {
            await parse({delta:{tool_calls:ids.map(id=>({id}))},message:{tool_calls:snapshots.map(call)}},v=>reply=v);
            assert.deepStrictEqual(reply.tool_calls?.map(tc=>tc.id).sort(),snapshots);
        }
        let frame={delta:{tool_calls:[{id:'a',function:{name:'set_tldr'}},{id:'b',function:{arguments:call('b').function.arguments}}]}};
        await parse(frame,v=>reply=v);
        assert.strictEqual(reply.malformedToolCalls,true);
        await parse(frame,v=>reply=v,{privateHook:false});
        assert.strictEqual(reply.tool_calls[0].id,'b');
        assert.deepStrictEqual(reply.tool_calls[0].function,call('b').function);
    });
    test('private SSE skips malformed calls without losing valid entries',async function(){
        let parse=await privateSseFixture();
        for(let key of ['delta','message']) for(let calls of [{},[null],[null,{index:0,function:{name:'set_tldr',arguments:'{}'}}]]) {
            let reply;
            await parse({delta:{},[key]:{tool_calls:calls}},v=>reply=v);
            if(calls.length===2) assert.strictEqual(reply.tool_calls[0].function.name,'set_tldr');
            else assert.strictEqual(reply.malformedToolCalls,true);
        }
    });
    test('one singleton per missing card, rechecking state between calls',async function(){
        let helpers=await loadModules(['src/js/app/030-agent-loop.js'],{lenient:true,globals:{window:fakeWindow(),chrome:fakeChrome()}});
        let parse=await privateSseFixture();
        for(let mode of ['object','both','next','abort','fatal','empty','disabled','filled','badInitial','badRetry','badAlways']) {
            let answer={role:'assistant',content:'A'},chat={id:'c',messages:[{role:'user',content:'Q'},answer]},seen=[],enabled=true;
            chat.messages.splice(1,0,{role:'assistant',tool_calls:[{id:'p',function:{name:'workspace',arguments:'{}'}}]},{role:'tool',tool_call_id:'p',content:'{}'});
            let writes=0, value;
            if(mode==='object') Object.defineProperty(answer,'tldr',{enumerable:true,get:()=>value,set:v=>{writes++;value=v;}});
            let m=await loadModules(['src/js/tools/020-tool-execution.js','src/js/worker/020-page-stubs.js'],{lenient:true,globals:{
                window:fakeWindow(),chrome:fakeChrome(),chats:{c:chat},runningChatIds:{},hooksEnabled:{autoLinks:true,autoTldr:true},
                checkpointMessages:helpers.checkpointMessages,saveChatsToStorage:()=>{},getEnabledTools:()=> (enabled?['set_tldr','set_links']:['set_tldr']).map(name=>({function:{name}})),
                callLLMStreaming:async function(input,a,b,c,done,d,id,metrics){
                    let name=metrics.retryNames?.[0]; seen.push(name||'initial');
                    if(mode==='object' && !name) return parse({delta:{tool_calls:[{id:'a'}]},message:{tool_calls:[{id:'a',function:{name:'set_tldr',arguments:{tldr:'Fallback'}}}]}},done,metrics);
                    if(mode==='badAlways' || (mode==='badInitial' && !name) || (mode==='badRetry' && name==='set_tldr')) return parse({delta:{tool_calls:{}}},done,metrics);
                    if(!name || mode==='empty') return done({});
                    if(mode==='abort') return done({aborted:true});
                    if(mode==='fatal') throw Error('unauthorized');
                    if(mode==='next') chat.messages.push({role:'user',content:'Next'});
                    if(mode==='disabled') enabled=false;
                    if(mode==='filled') answer.links=[{}];
                    done({tool_calls:[{function:{name,arguments:JSON.stringify(name==='set_tldr'?{tldr:'Short'}:{links:[{title:'Site',url:'https://example.com/'}]})}}]});
                }
            }});
            await m.executeAfterResponseHooks('c',0);
            if(mode==='object') {
                assert.strictEqual(writes,1);
                assert.strictEqual(answer.tldr,'Fallback');
                assert.deepStrictEqual(seen,['initial','set_links']);
                continue;
            }
            assert.deepStrictEqual(seen,['both','empty','badInitial','badRetry','badAlways'].includes(mode)?['initial','set_tldr','set_links']:['initial','set_tldr']);
            if(mode.startsWith('bad')) {
                let stats=m._privateHookStats;
                assert.deepStrictEqual([stats.attempts,stats.settled,stats.retries,stats.reasons.malformed,stats.incomplete],
                    [3,3,2,mode==='badAlways'?3:1,mode==='badInitial'?0:1]);
                assert.strictEqual(answer.tldr,mode==='badInitial'?'Short':undefined);
                assert.strictEqual(answer.links?.length,mode==='badAlways'?undefined:1);
            }
            if(mode==='both'){assert.strictEqual(answer.tldr,'Short');assert.strictEqual(answer.links.length,1);}
            if(mode==='empty') assert.deepStrictEqual(['attempts','retries','empty','incomplete'].map(k=>m._privateHookStats[k]),[3,2,3,1]);
            if(mode==='fatal') assert.strictEqual(m._privateHookStats.failures,1);
        }
    });
    test('empty completion retries once under lock only for pending required cards', async function() {
        var helpers = await loadModules(['src/js/tools/020-tool-execution.js','src/js/app/030-agent-loop.js'],{lenient:true,globals:{window:fakeWindow(),chrome:fakeChrome()}});
        for (let mode of ['empty','recover','deleted','grown','changed','filled','transient','optional','summary','partial','timeout','missing','abort',false,0,'']) {
            let answer={role:'assistant',content:'Answer'}, chat={id:'c',messages:[{role:'user',content:'Question'},answer]}, count=0;
            chat.messages.splice(1,0,{role:'assistant',tool_calls:[{id:'p',function:{name:'workspace',arguments:'{}'}}]},{role:'tool',tool_call_id:'p',content:'{}'});
            let m=await loadModules(['src/js/tools/020-tool-execution.js','src/js/worker/020-page-stubs.js'],{lenient:true,globals:{window:fakeWindow(),chrome:fakeChrome(),chats:{c:chat},runningChatIds:{},hooksEnabled:{autoLinks:mode==='partial',autoTldr:mode!=='optional',autoProgress:mode==='optional'},checkpointMessages:helpers.checkpointMessages,saveChatsToStorage:function(){},getEnabledTools:()=>[{function:{name:'set_tldr'}},{function:{name:'set_links'}}],
                callLLMStreaming:async function(input,a,b,c,done){
                    count++;
                    assert.deepStrictEqual(arguments[7].retryNames,count===2?['set_tldr']:undefined);
                    if(!mode) return done({tool_calls:mode});
                    if(mode==='timeout' && count===1) throw Error('timeout');
                    if(mode==='missing' && count===1) return;
                    if(mode==='abort') throw Object.assign(Error('timeout'),{name:'AbortError'});
                    if(mode==='summary') chat.messages.push({role:'assistant',content:'',isSummary:true});
                    if(mode==='partial' && count===1) return done({tool_calls:[{function:{name:'set_links',arguments:'{"links":[{"title":"Site","url":"https://example.com/"}]}'}}]});
                    if(mode==='partial' && input.at(-1).content.includes('set_links')) return;
                    if(mode==='deleted') chat._deleted=true;
                    if(mode==='grown') chat.messages=chat.messages.concat({role:'user',content:'Next'});
                    if(mode==='changed') answer.content='Edited';
                    if(mode==='filled') answer.tldr='Existing';
                    if(mode==='transient' && count===2) throw Error('offline');
                    done({tool_calls:['recover','partial','summary','timeout','missing'].includes(mode) && count===2 ? [{function:{name:'set_tldr',arguments:'{"tldr":"Recovered"}'}}] : null});
                }}});
            await m.executeAfterResponseHooks('c',0);
            if(!mode) assert.strictEqual(m._privateHookStats.reasons.malformed,2);
            if(!mode || mode==='empty') assert.deepStrictEqual(['attempts','empty','retries','applied','incomplete','failures'].map(k=>m._privateHookStats[k]),[2,2,1,0,1,0]);
            if(mode==='timeout'||mode==='missing') {
                assert.strictEqual(answer.tldr,'Recovered');
                assert.strictEqual(m._privateHookStats.attempts,2);
                assert.strictEqual(m._privateHookStats.retries,1);
                assert.strictEqual(m._privateHookStats.applied,1);
                assert.strictEqual(m._privateHookStats.failures,mode==='timeout'?1:0);
            }
            await m.executeAfterResponseHooks('c',0);
            assert.strictEqual(count,[false,0,'','empty','recover','transient','partial','summary','timeout','missing'].includes(mode)?2:1,mode+' attempts: '+count);
            if(mode==='partial') assert.strictEqual(answer.links.length,1);
            if(mode==='summary') assert.strictEqual(answer.tldr,'Recovered');
            if(mode==='recover'||mode==='partial') {
                assert.strictEqual(answer.tldr,'Recovered');
                let db=await loadModules(['src/js/core/030-config.js','src/js/worker/115-storage.js','src/js/core/130-indexeddb.js'],{lenient:true,globals:{window:fakeWindow(),chrome:fakeChrome()}});
                let stored={id:'c',messages:chat.messages.map(r=>Object.assign({},r))};
                delete stored.messages[3].tldr;
                let rec=db.extractChatPayloadsForPut(chat).record;
                let durable=JSON.parse(JSON.stringify(db._mergeChatRowForPut(db._preservePageChatFields(rec,stored),stored)));
                assert.strictEqual(durable.messages[3].tldr,'Recovered');
                assert.strictEqual(durable.messages.length,4);
            }
        }
    });
    async function run(mode) {
        var answer = {role:'assistant',content:'Answer'}, rows = [{role:'user',content:'Question'},
            {role:'assistant',content:'',tool_calls:[{id:'p',function:{name:'workspace',arguments:'{}'}}]},
            {role:'tool',tool_call_id:'p',content:'{}'},answer];
        var chat = {id:'c',title:'New Chat',messages:rows}, captured, seen = [], saved = [], progress = [];
        var calls = Object.entries({set_tldr:{tldr:'Short'},set_caveat:{caveat:'Warning'},set_links:{links:[{title:'Site',url:'https://example.com/'}]},set_chat_title:{title:'Title'},workspace:{action:'delete'},update_action_state:{state:'finished'}}).map(function(pair,i){return {id:String(i),function:{name:pair[0],arguments:JSON.stringify(pair[1])}};});
        if (mode === 'retry') calls.unshift({id:'invalid',function:{name:'set_tldr',arguments:JSON.stringify({tldr:'   '})}});
        if (mode === 'duplicate') calls.push({id:'extra',function:{name:'set_tldr',arguments:JSON.stringify({tldr:'Second'})}});
        if (mode === 'before') rows.push({role:'user',content:'Next'}, {role:'assistant',content:'Later'},
            {role:'tool',content:'secret',_batchSummary:'Later summary'});
        var helpers = await loadModules(['src/js/tools/020-tool-execution.js','src/js/app/030-agent-loop.js'],{lenient:true,globals:{window:fakeWindow(),chrome:fakeChrome()}});
        var wire;
        if (mode === 'copy') wire = await loadModules(['src/js/core/070-permissions.js','src/js/core/080-tools.js','src/js/worker/025-permissions-helpers.js','src/js/app/020-api-messages.js','src/js/app/010-llm-streaming.js'],{lenient:true,globals:{
            chrome:fakeChrome(),window:fakeWindow(),chats:{c:chat},resolveChatProviderName:()=> 'fixture',getProviderById:()=>({model:'fixture',endpoint:'https://example.invalid'}),
            hooksEnabled:{autoTldr:true,autoTitle:true,autoLinks:true,autoCaveat:true},toolPermissions:{},instancePermissions:{},sessionPermissions:{},INSTANCE_PERMISSION_KEYS:['browser:read'],getInstanceToolPermission:()=> 'allow',getToolPermission:()=> 'allow',self:{},getSystemPromptWithContext:()=> 'System',getGlobalMaxTokens:()=>1024,isAdaptiveOnlyClaude:()=>false,
            getGlobalThinkingBudget:()=>0,isThinkingBindingModel:()=>false,isLocalLLMEndpoint:()=>false,nativeChatProtocol:()=>''
        }});
        var files = ['src/js/worker/020-page-stubs.js'];
        if (mode !== 'progress') files.unshift('src/js/tools/020-tool-execution.js');
        var m = await loadModules(files,{lenient:true,globals:{window:fakeWindow(),chrome:fakeChrome(),chats:{c:chat},runningChatIds:{},
            hooksEnabled:{autoProgress:true,autoTldr:mode!=='progress',autoLinks:mode!=='progress',autoTitle:mode!=='progress',autoCaveat:mode!=='progress'},
            findHookAnswerSpan:helpers.findHookAnswerSpan,findHookAnswerTarget:helpers.findHookAnswerTarget,checkpointMessages:helpers.checkpointMessages,getEnabledTools:function(){return calls;},
            saveChatsToStorage:function(){saved.push(JSON.stringify(chat.messages));},executeTool:function(name){progress.push(name);},
            callLLMStreaming:async function(input,a,b,c,done,d,id,metrics){
                if (wire) {
                    var body;
                    Object.defineProperty(metrics,'requestBody',{set:function(value){body=value;throw Error('offline boundary');}});
                    try { await wire.callLLMStreaming(input,a,b,c,done,d,id,metrics); } catch(e) { seen.push(e.message); }
                    var reason=seen.pop(); if (reason !== 'offline boundary') {seen.push('assembly failed: '+reason);return;}
                    seen.push([body.messages.at(-1).content.includes('set_tldr'),['set_chat_title','set_tldr','set_links','set_caveat','update_action_state'].every(name=>body.tools.some(t=>t.function.name===name && t.function.parameters)),body.parallel_tool_calls]);
                }
                captured = input.slice(0,-1).map(function(row){return row.content;});
                seen.push([chat.messages===rows,rows.length,input.length,input[3]!==answer,input[4].isHookMessage,id,metrics.privateHook]);
                if(mode==='copy' || mode==='grow' || mode==='replace') chat.messages=rows.slice();
                if(mode==='grow') chat.messages.push({role:'user',content:'Next'});
                if(mode==='replace') chat.messages[3]=Object.assign({},answer);
                if(mode==='new') rows.push({role:'user',content:'Next'},{role:'assistant',content:'Later'});
                if(mode==='stale') rows[3]={role:'assistant',content:'Replacement'};
                if(mode==='fail') throw new Error('offline');
                done({content:'discard',tool_calls:calls});
            }}});
        await m.executeAfterResponseHooks('c',0);
        if (wire) assert.deepStrictEqual(seen.shift(),[true,true,true]);
        assert.deepStrictEqual(seen,Array(mode==='fail'?4:1).fill([true,mode==='before'?7:4,5,true,true,'c',true]));
        assert.deepStrictEqual(captured,['Question','','{}','Answer']);
        if (!['copy','grow','replace'].includes(mode)) assert.strictEqual(chat.messages,rows);
        assert.strictEqual(/isHookMessage|discard|set_tldr/.test(saved.join('')+JSON.stringify(rows)),false);
        return {answer:answer,rows:rows,chat:chat,progress:progress};
    }
    test('current rows accept shallow copies but reject replacement and suppress stale progress', async function() {
        var copy = await run('copy'), grown = await run('grow'), replaced = await run('replace');
        assert.strictEqual(copy.chat.messages[3].tldr,'Short');
        assert.strictEqual(grown.answer.tldr,'Short');
        assert.strictEqual(grown.chat.messages[4].tldr,undefined);
        assert.strictEqual(replaced.answer.tldr,undefined);
        assert.strictEqual(replaced.chat.messages[3].tldr,undefined);
    });
    for (let durable of [true,false]) test('finish sweep preserves private dispatch then releases '+(durable?'messages':'bodies'), async function(){
        let answer={role:'assistant',content:'A',thinking:'x'.repeat(100000)}, chat={id:'c',messages:[{role:'user',content:'Q'},answer]};
        let chats={c:chat}, guard={c:true}, release, saves=0, events=[];
        let calls=[{function:{name:'set_tldr',arguments:'{"tldr":"Short"}'}}];
        let globals={window:fakeWindow(),chrome:fakeChrome(),chats,runningChatIds:{},_runCleanupGuard:guard,
            getEnabledTools:()=>calls,saveChatsToStorage:()=>saves++,AgentEvents:{emit:name=>events.push(name)},
            callLLMStreaming:(input,a,b,c,done)=>new Promise(resolve=>{release=()=>{done({tool_calls:calls});resolve();};})};
        let h=await loadModules(['src/js/tools/020-tool-execution.js','src/js/app/030-agent-loop.js'],{lenient:true,globals});
        let w=await loadModules(['src/js/core/130-indexeddb.js','src/js/worker/020-page-stubs.js'],{lenient:true,globals:{...globals,
            findHookAnswerSpan:h.findHookAnswerSpan,findHookAnswerTarget:h.findHookAnswerTarget,checkpointMessages:h.checkpointMessages,executeSetTldr:h.executeSetTldr}});
        if(durable) w.markChatMessagesDurable(chat);
        let pending=w._runPrivateAnswerHook('c',chat,answer,0,'metadata',{set_tldr:true});
        delete guard.c;
        w.sweepColdChatPayloads(0,true);
        release(); await pending;
        assert.strictEqual(w._privateHookStats.lastOutcomes[0].reason,'applied');
        assert.strictEqual(chats.c===chat,true);
        assert.strictEqual(answer.tldr,'Short');
        assert.strictEqual(saves,1); assert.deepStrictEqual(events,['tldrChanged']);
        if(durable) w.markChatMessagesDurable(chat);
        assert.strictEqual(w.sweepColdChatPayloads(0,true),1);
        assert.strictEqual(chats.c===chat,false);
        assert.strictEqual(!!chats.c._messagesEvicted,durable);
    });
    test('private attempt accounting follows real anchor and summary through settlement', async function(){
        let h=await loadModules(['src/js/tools/020-tool-execution.js','src/js/app/030-agent-loop.js'],{lenient:true,globals:{window:fakeWindow(),chrome:fakeChrome()}});
        let chats={}, release, calls=[{function:{name:'set_tldr',arguments:'{}'}}];
        let w=await loadModules(['src/js/worker/020-page-stubs.js'],{lenient:true,globals:{
            window:fakeWindow(),chrome:fakeChrome(),chats,runningChatIds:{},hooksEnabled:{autoTldr:false},findHookAnswerSpan:h.findHookAnswerSpan,
            findHookAnswerTarget:h.findHookAnswerTarget,checkpointMessages:h.checkpointMessages,
            getEnabledTools:()=>calls,executeSetTldr:()=>({success:true}),
            callLLMStreaming:(input,a,b,c,done)=>new Promise(resolve=>{release=r=>{done(r);resolve();};})
        }});
        let stats=w._privateHookStats;
        for(let reason of ['applied','userChanged','userEdit','answerChanged','contentChanged','targetChanged','chatChanged','deleted','noRows','malformed','aborted','applied','applied','applied']){
            let user={role:'user',content:'SECRET'},answer={role:'assistant',content:'SECRET'};
            let rows=[user,answer,{role:'assistant',content:'',isSummary:true}],chat=chats.SECRET={messages:rows};
            let pending=w._runPrivateAnswerHook('SECRET',chat,answer,0,'SECRET',{set_tldr:true});
            let snap=Object.assign({},stats), active=snap.activeAttempts[0];
            assert.strictEqual(snap.active,1);
            assert.strictEqual(active.ageMs>=0,true);
            chat.messages=rows.slice();
            if(reason==='userChanged') chat.messages[0]={...user};
            if(reason==='userEdit') user.content+='!';
            if(reason==='answerChanged') chat.messages[1]={...answer};
            if(reason==='contentChanged') answer.content+='!';
            if(reason==='targetChanged') chat.messages.push({...answer});
            if(reason==='chatChanged') chats.SECRET={...chat};
            if(reason==='deleted') chat._deleted=true;
            if(reason==='noRows') chat.messages=null;
            release({aborted:reason==='aborted',tool_calls:reason==='malformed'?{}:calls});
            await pending;
            let last=stats.lastOutcomes[stats.lastOutcomes.length-1];
            assert.strictEqual(last.seq,active.seq);
            assert.strictEqual(last.reason,reason==='userEdit'?'userChanged':reason);
            assert.strictEqual(w._privateHookPins.has(chat),false);
            assert.strictEqual(stats.active,0);
            assert.strictEqual(stats.settled,stats.attempts);
            assert.strictEqual(JSON.stringify(stats).includes('SECRET'),false);
        }
        assert.strictEqual(stats.lastOutcomes.length,12);
        assert.strictEqual(stats.reasons.applied,4);
    });
    test('A1 sees only Q1/A1; progress requires the original and current tail', async function() {
        var helpers = await loadModules(['src/js/tools/020-tool-execution.js','src/js/app/030-agent-loop.js'],
            {lenient:true,globals:{window:fakeWindow(),chrome:fakeChrome()}});
        for (var timing of ['before','during','copiedGrowth','unchanged','aggregateBefore','aggregateDuring','running']) {
            var answer = {role:'assistant',content:'A1'}, rows = [{role:'user',content:'Q1'},answer];
            var chat = {messages:rows}, progress = [], captured;
            function appendTurn() { rows.push({role:'user',content:'Q2'},{role:'assistant',content:'A2'}); }
            function aggregate(){ rows.push({role:'assistant',content:'',isSummary:true}); }
            if(timing==='aggregateBefore') aggregate();
            if (timing === 'before') appendTurn();
            var calls = [{id:'p',function:{name:'update_action_state',arguments:'{"state":"finished"}'}}];
            var worker = await loadModules(['src/js/worker/020-page-stubs.js'], {lenient:true,globals:{
                window:fakeWindow(),chrome:fakeChrome(),chats:{c:chat},runningChatIds:{c:timing==='running'},
                findHookAnswerSpan:helpers.findHookAnswerSpan,findHookAnswerTarget:helpers.findHookAnswerTarget,
                checkpointMessages:helpers.checkpointMessages,getEnabledTools:function(){return calls;},
                executeTool:function(name){progress.push(name);},
                callLLMStreaming:async function(input,a,b,c,done){
                    captured = input.map(function(row){return row.content;});
                    if(timing==='aggregateDuring') aggregate();
                    if (timing === 'during') appendTurn();
                    if (timing === 'copiedGrowth') chat.messages = rows.concat({role:'user',content:'Next'});
                    done({tool_calls:calls});
                }
            }});
            await worker._runPrivateAnswerHook('c',chat,answer,0,'metadata',{update_action_state:true});
            assert.deepStrictEqual(captured,timing==='aggregateBefore'?['Q1','A1','','metadata']:['Q1','A1','metadata']);
            assert.deepStrictEqual(progress,timing === 'unchanged' || timing.startsWith('aggregate') ? ['update_action_state'] : []);
        }
    });
    async function batch(states, failures, rejectFirst) {
        var rows = [{role:'user',content:'Q'}, {role:'assistant',content:'',tool_calls:[{function:{name:'workspace'}}]},
            {role:'tool',content:'{}'}, {role:'assistant',content:'A'}];
        var original = JSON.stringify(rows), attempts = 0, sent = [];
        var calls = states.map(function(state,i){return {id:String(i),function:{name:'update_action_state',arguments:JSON.stringify({state:state})}};});
        var h = await loadModules(['src/js/tools/020-tool-execution.js','src/js/app/030-agent-loop.js'],{lenient:true,globals:{window:fakeWindow(),chrome:fakeChrome()}});
        var m = await loadModules(['src/js/worker/020-page-stubs.js'],{lenient:true,globals:{
            window:fakeWindow(),chrome:fakeChrome(),chats:{c:{messages:rows}},runningChatIds:{},hooksEnabled:{autoProgress:true},
            findHookAnswerSpan:h.findHookAnswerSpan,findHookAnswerTarget:h.findHookAnswerTarget,attachAnswerCard:h.attachAnswerCard,checkpointMessages:h.checkpointMessages,
            getEnabledTools:function(){return calls;},executeTool:function(name,args){sent.push(args.state);return {success:!rejectFirst || sent.length>1};},
            callLLMStreaming:async function(input,a,b,c,done){
                attempts++; await Promise.resolve();
                if (attempts <= failures) throw new Error('offline');
                done({tool_calls:calls});
            }
        }});
        var first = m.executeAfterResponseHooks('c',0);
        assert.strictEqual(m.executeAfterResponseHooks('c',0),undefined);
        await first;
        await m.executeAfterResponseHooks('c',0);
        await m.executeAfterResponseHooks('c',0);
        // Only the applied update is stored, on the answer row; no row is added.
        assert.strictEqual(rows[3].progressUpdate?.state,rejectFirst?sent[1]:sent[0]);
        delete rows[3].progressUpdate;
        assert.strictEqual(JSON.stringify(rows),original);
        assert.strictEqual(attempts,1);
        return sent;
    }
    test('running leaves room for finished', async function(){assert.deepStrictEqual(await batch(['running','finished']),['finished']);});
    test('rejected terminal leaves room for valid terminal', async function(){assert.deepStrictEqual(await batch(['done','finished'],0,true),['done','finished']);});
    test('first successful terminal wins', async function(){assert.deepStrictEqual(await batch(['finished','error']),['finished']);});
    test('progress-only timeout never reopens answer', async function(){assert.deepStrictEqual(await batch(['finished'],1),[]);});
    test('repeated entries do not replay optional progress', async function(){assert.deepStrictEqual(await batch(['finished'],3),[]);});
    test('invalid TLDR leaves room for a valid call in the same batch', async function(){
        assert.strictEqual((await run('retry')).answer.tldr, 'Short');
    });
    test('first successful TLDR wins over a later valid call', async function(){
        assert.strictEqual((await run('duplicate')).answer.tldr, 'Short');
    });
    test('later turn and checkpoint already present cannot enter private input or receive progress',async function(){
        var r=await run('before');
        assert.strictEqual(r.answer.tldr,'Short');
        assert.deepStrictEqual(r.rows[5],{role:'assistant',content:'Later'});
        assert.deepStrictEqual(r.progress,[]);
    });
    test('new input survives; cards target only the completed answer',async function(){
        var r=await run('new');
        assert.strictEqual(r.answer.tldr,'Short'); assert.strictEqual(r.answer.caveat,'Warning');
        assert.strictEqual(r.answer.links.length,1); assert.strictEqual(r.chat.title,'Title');
        assert.deepStrictEqual(r.rows[5],{role:'assistant',content:'Later'});
        assert.deepStrictEqual(r.progress,[]);
    });
    test('progress-only routes only requested terminal call',async function(){assert.deepStrictEqual((await run('progress')).progress,['update_action_state']);});
    test('stale answer and failed stream cannot write cards',async function(){
        for (var mode of ['stale','fail']) {var r=await run(mode);assert.strictEqual(r.rows[3].tldr,undefined);assert.strictEqual(r.chat.title,'New Chat');}
    });
});
