describe('batch checkpoints', function() {
    for (const repeat of [false,true]) test('production loop, repeated crossing: '+repeat, async function() {
        const cfg = await runFile('src/js/core/030-config.js');
        const src = await loadFile('src/js/app/030-agent-loop.js');
        // Keep the entire inference loop, including placeholder seeding and settlement.
        const start = src.indexOf('var boundaryAttempt = {}');
        const end = src.indexOf('var _exitedPaused', start);
        assert.equal(start >= 0 && end > start,true);
        const loop = 'async function drive(chat){var streamingChatId=chat.id, _prStopRun=false, lastUserMsgIndex=0, callNumber=0, aggregateMetrics={}, lastRequestMetrics, throttleRetries;'+src.slice(start,end)+'}';
        const helpers = ['recordToolResult','seedPlaceholderToolResults'].map(name => {
            const pos = src.indexOf('function '+name+'(');
            return src.slice(pos,src.indexOf('\n}',pos)+2);
        });
        const chat={id:'x',messages:[{role:'user',content:'task'}]};
        const ids=repeat?['a','b','c']:['a','b'];
        const events=[], summaries=[], requests=[];
        const ns=await evalModules([src.slice(0,src.indexOf('function latestUserIsHook')),...helpers,loop],['drive'],{globals:{
            chats:{x:chat},autoContextEnabled:true,userInterruptedChats:{},isChatPaused:()=>false,
            committedContextUsage:cfg.committedContextUsage,contextDue:cfg.contextDue,chatContextLimit:()=>10000,
            saveChatsToStorage:()=>{},AgentEvents:{emit:()=>{}},SECRET_REDACT_TOOLS:{},_takeSecretToolArgs:()=>null,
            normalizeToolArgs:x=>x,_redactedSecretArgError:()=>null,getToolDisplayName:x=>x,
            getProviderById:()=>null,resolveChatProviderName:()=>'',currentProvider:'stub',
            assertAnthropicShape:()=>null,_redactSecretToolCalls:()=>{},_isEmptyAssistantTurn:()=>false,
            flushPendingInjection:()=>false,markMutationDispatched:async()=>{},
            processToolResultForCache:(chatId,id,name,result)=>result,maybePushContextNotice:()=>null,
            executeToolWithInterrupt:async (chatId,name,args,index,opts)=>{
                events.push(name+':'+opts.toolCallId);
                return {content:name.repeat(repeat && name!=='a'?37000:4)};
            },
            callLLMStreaming:async (msgs,a,b,c,done,status,id,metrics)=>{
                const snapshot=JSON.parse(JSON.stringify(msgs));
                if (msgs.at(-1).role==='user') {
                    summaries.push(snapshot);
                    events.push('summary');
                    return done({content:'checkpoint '+summaries.length});
                }
                requests.push(snapshot);
                events.push('request');
                metrics.input_tokens=8999;
                done(requests.length===1?{tool_calls:ids.map(id=>({id,function:{name:id,arguments:'{}'}}))}:{content:'finished'});
            }
        }});
        await ns.drive(chat);
        assert.equal(events.join(','),repeat?'request,a:a,summary,b:b,summary,c:c,summary,request':'request,a:a,summary,b:b,request');
        assert.equal(chat.messages[1].tool_calls.length,ids.length);
        summaries.forEach((input,i)=>{
            assert.equal(input.length,4);
            assert.equal(input[0].content.endsWith(i?'checkpoint '+i:'task'),true);
            assert.equal(input[1].tool_calls.length,1);
            assert.equal(input[1].tool_calls[0].id,ids[i]);
            assert.equal(input[2].tool_call_id,ids[i]);
            assert.equal(input[2].content===ids[i].repeat(i?37000:4),true);
        });
        const final=requests[1];
        assert.equal(final.map(m=>m.role).join(','),repeat?'user,assistant':'user,assistant,tool,assistant');
        assert.equal(final[0].content.endsWith('checkpoint '+summaries.length),true);
        assert.equal(final.at(-1).isStreaming,true);
        if (!repeat) {
            assert.equal(final[1].tool_calls.map(c=>c.id).join(','),'b');
            assert.equal(final[2].tool_call_id,'b');
        }
    });
    test('post-cut results must match distinct pending IDs in order', async function() {
        const src = await loadFile('src/js/app/030-agent-loop.js');
        const cfg=await runFile('src/js/core/030-config.js');
        const ns=await evalModules([src.slice(0,src.indexOf('function latestUserIsHook'))],['dueBatchTail'],{globals:{
            autoContextEnabled:true,contextDue:cfg.contextDue,chatContextLimit:()=>10000
        }});
        const rows=[{role:'user',content:'task'},{role:'assistant',tool_calls:['a','b','c'].map(id=>({id}))},
            {role:'tool',tool_call_id:'a',_batchSummary:'done'},
            {role:'tool',tool_call_id:'c',content:'x'.repeat(37000)},
            {role:'tool',tool_call_id:'b',content:'ok'}];
        assert.equal(ns.dueBatchTail({messages:rows}),undefined);
        [rows[3],rows[4]]=[rows[4],rows[3]];
        assert.equal(ns.dueBatchTail({messages:rows}),rows[4]);
    });
    async function checkpointHelpers(chat, globals) {
        const src = await loadFile('src/js/app/030-agent-loop.js');
        return evalModules([src.slice(0,src.indexOf('function latestUserIsHook'))],
            ['checkpointMessages','dueBatchTail','checkpointBeforeSibling','compactCompletedBatch'],{globals:Object.assign({
                chats:{x:chat},autoContextEnabled:true,userInterruptedChats:{},isChatPaused:()=>false,
                committedContextUsage:()=>({tokens:0}),contextDue:()=>true,chatContextLimit:()=>1000,
                saveChatsToStorage:()=>{},callLLMStreaming:async (input,a,b,c,done)=>done({content:'saved'})
            },globals)});
    }
    const uiRow = (role,id) => ({role,toolCallId:id,promptId:'p-'+id,status:'submitted'});
    // Every tool result must directly follow the assistant that called it, and every call needs one.
    function assertPaired(messages) {
        let open=[];
        messages.forEach(m=>{
            if (m.role==='tool') {
                assert.equal(open.includes(m.tool_call_id),true,'orphan result '+m.tool_call_id);
                open=open.filter(id=>id!==m.tool_call_id);
            } else {
                assert.equal(open.length,0,'unanswered calls '+open);
                open=(m.tool_calls||[]).map(c=>c.id);
            }
        });
        assert.equal(open.length,0,'unanswered calls '+open);
    }
    for (const role of ['prompt_user','approval','sub_report']) for (const where of ['before','after','both']) test('saved chat with '+role+' '+where+' the checkpoint stays paired', async function() {
        const rows=[{role:'user',content:'task'},{role:'assistant',content:'',tool_calls:['a','b','c'].map(id=>({id,function:{name:id,arguments:'{}'}}))}];
        if (where!=='after') rows.push(uiRow(role,'a'));
        rows.push({role:'tool',tool_call_id:'a',content:'A',_batchSummary:'did a'});
        if (where!=='before') rows.push(uiRow(role,'b'));
        rows.push({role:'tool',tool_call_id:'b',content:'B'},{role:'tool',tool_call_id:'c',content:'C'},
            {role:'assistant',content:'',tool_calls:[{id:'a',function:{name:'a',arguments:'{}'}}]},{role:'tool',tool_call_id:'a',content:'reused id'});
        const before=JSON.stringify(rows);
        const ns=await checkpointHelpers({id:'x',messages:rows});
        const api=await loadModules(['src/js/app/020-api-messages.js'],{lenient:true});
        const sent=api.buildAPIMessages(ns.checkpointMessages(rows));
        assertPaired(sent);
        assert.equal(sent.map(m=>m.role).join(','),'user,assistant,tool,tool,assistant,tool');
        assert.equal(sent[1].tool_calls.map(c=>c.id).join(','),'b,c');
        assert.equal(JSON.stringify(rows),before);
        // The post-cut batch is still eligible for its next checkpoint.
        rows.splice(-2);
        assert.equal(ns.dueBatchTail({messages:rows}),rows.at(-1));
    });
    for (const mode of ['due','below','off']) test('batch ending in sub_report: '+mode, async function() {
        const cfg=await runFile('src/js/core/030-config.js');
        const last={role:'tool',tool_call_id:'b',content:'spawned'};
        const chat={id:'x',messages:[{role:'user',content:'task'},
            {role:'assistant',content:'',metrics:{input_tokens:mode==='below'?800:899},tool_calls:[{id:'a'},{id:'b'}]},
            {role:'tool',tool_call_id:'a',content:'1234'},last,{role:'sub_report'}]};
        const ns=await checkpointHelpers(chat,{autoContextEnabled:mode!=='off',
            committedContextUsage:cfg.committedContextUsage,contextDue:cfg.contextDue});
        assert.equal(await ns.compactCompletedBatch(chat,{}),mode==='due');
        assert.equal(last._batchSummary,mode==='due'?'saved':undefined);
    });
    for (const role of ['prompt_user','approval','sub_report']) test(role+' rows do not block sibling or boundary checkpoints', async function() {
        const a={role:'tool',tool_call_id:'a',content:'A'}, b={role:'tool',tool_call_id:'b',content:'pending',_placeholder:true};
        const assistant={role:'assistant',content:'',tool_calls:[{id:'a'},{id:'b'}]};
        const chat={id:'x',messages:[{role:'user',content:'task'},assistant,uiRow(role,'a'),a,uiRow(role,'b'),b,uiRow('approval','b')]};
        const inputs=[];
        const ns=await checkpointHelpers(chat,{callLLMStreaming:async (input,x,y,z,done)=>{inputs.push(input);done({content:'sum '+inputs.length});}});
        await ns.checkpointBeforeSibling(chat,assistant,assistant.tool_calls[1]);
        assert.equal(a._batchSummary,'sum 1');
        assert.equal(inputs[0].filter(m=>m.role==='tool').map(m=>m.tool_call_id).join(','),'a');
        assert.equal(inputs[0].find(m=>m.role==='assistant').tool_calls.map(c=>c.id).join(','),'a');
        assert.equal(await ns.compactCompletedBatch(chat,{}),false);
        delete b._placeholder;
        assert.equal(await ns.compactCompletedBatch(chat,{}),true);
        assert.equal(b._batchSummary,'sum 2');
        assert.equal(inputs[1].filter(m=>m.tool_calls).map(m=>m.tool_calls.map(c=>c.id).join()).join('|'),'b');
    });
    for (const role of ['sub_msg','user','assistant']) test(role+' row arriving during the summary', async function() {
        const tail={role:'tool',tool_call_id:'a',content:'A'};
        const chat={id:'x',messages:[{role:'user',content:'task'},{role:'assistant',content:'',tool_calls:[{id:'a'}]},tail]};
        let calls=0;
        const ns=await checkpointHelpers(chat,{callLLMStreaming:async (input,x,y,z,done)=>{
            calls++;chat.messages.push({role,content:'late'});done({content:'saved'});}});
        assert.equal(await ns.compactCompletedBatch(chat,{}),true);
        assert.equal(calls,1);
        assert.equal(tail._batchSummary,role==='sub_msg'?'saved':undefined);
        assert.equal(chat.messages.length,4);
    });
    test('interrupt during a replay checkpoint starts no tool and settles every call', async function() {
        const src=await loadFile('src/js/app/030-agent-loop.js');
        const start=src.indexOf('// Process pending tool calls from previous pause first');
        const end=src.indexOf('// THROTTLE-RETRY (main chats)',start);
        assert.equal(start>=0 && end>start,true);
        const pos=src.indexOf('function recordToolResult(');
        const replay='async function replay(chat,pendingToolCalls,pendingAssistantMsgIndex){var streamingChatId=chat.id,_prStop=false,_prStopRun=false;'+src.slice(start,end)+'}';
        for (const dispatched of [false,true]) {
            const calls=['a','b','c'].map(id=>({id,function:{name:id,arguments:'{}'}}));
            const chat={id:'x',messages:[{role:'user',content:'task'},{role:'assistant',content:'',tool_calls:calls},
                {role:'tool',tool_call_id:'a',content:'A'},
                {role:'tool',tool_call_id:'b',content:'pending',_placeholder:true},
                {role:'tool',tool_call_id:'c',content:'pending',_placeholder:true}]};
            const interrupted={}, started=[], events=[], abandoned=[];
            let flushed=0;
            const ns=await evalModules([src.slice(0,src.indexOf('function latestUserIsHook')),src.slice(pos,src.indexOf('\n}',pos)+2),replay],['replay'],{globals:{
                chats:{x:chat},autoContextEnabled:true,userInterruptedChats:interrupted,isChatPaused:()=>false,
                committedContextUsage:()=>({tokens:0}),contextDue:()=>true,chatContextLimit:()=>1000,saveChatsToStorage:()=>{},
                callLLMStreaming:async (input,a,b,c,done)=>{interrupted.x=true;done({content:'late'});},
                AgentEvents:{emit:(name)=>events.push(name)},NON_REPLAYABLE_TOOLS:{},SECRET_REDACT_TOOLS:{},_takeSecretToolArgs:()=>null,
                normalizeToolArgs:x=>x,_redactedSecretArgError:()=>null,getWidgetProgramReplayResult:()=>null,
                isMutationDispatched:(c,id)=>dispatched && id==='b',getMutatingRestReplayInfo:()=>({tool:'b',method:'POST'}),
                synthesizeIndeterminateMutationReplayResult:()=>'may have completed',
                recordDurableToolResult:async (c,id,name,content)=>{const row=c.messages.find(m=>m.tool_call_id===id);row.content=content;delete row._placeholder;},
                getToolDisplayName:x=>x,markMutationDispatched:async()=>{},abandonPendingUIToolCall:(c,id)=>abandoned.push(id),
                executeToolWithInterrupt:async (id,name)=>{started.push(name);return {_interrupted:true};},
                flushPendingInjection:()=>{flushed++;return true;}
            }});
            await ns.replay(chat,[{tc:calls[1],index:1},{tc:calls[2],index:2}],1);
            assert.equal(started.length,0);
            assert.equal(events.includes('toolCallStarted'),false);
            assert.equal(events.includes('toolCallCancelled'),true);
            assert.equal(chat.messages.some(m=>m._placeholder),false);
            assert.equal(chat.messages[2]._batchSummary,undefined);
            // A mutation that already left the runtime keeps its warning.
            if (dispatched) assert.equal(chat.messages[3].content,'may have completed');
            else assert.match(chat.messages[3].content,/user sent a new message/);
            assert.match(chat.messages[4].content,/user sent a new message/);
            assert.equal(abandoned.join(','),dispatched?'c':'b,c');
            assert.equal(interrupted.x,false);
            assert.equal(flushed,1);
        }
    });
    for (const mode of ['exact','below','off','partial','duplicate','placeholder','summary','interrupt','tool reply','failure','pause']) test(mode, async function() {
        var cfg = await runFile('src/js/core/030-config.js');
        var src = await loadFile('src/js/app/030-agent-loop.js');
        var rows = [{role:'user', content:'task', isSummaryRequest:mode==='summary'},
            {role:'assistant',metrics:{input_tokens:mode==='below'?898:899},tool_calls:[{id:'a'},{id:'b'}]},
            {role:'tool',tool_call_id:'a',content:'1234'},
            {role:'tool',tool_call_id:mode==='duplicate'?'a':'b',_placeholder:mode==='placeholder'}];
        if (mode==='partial') rows.pop();
        var chat = {id:'x',messages:rows}, attempts=0, saves=0, interrupted={};
        var ns = await evalModules([src.slice(0,src.indexOf('function latestUserIsHook'))],['compactCompletedBatch','checkpointMessages'],{globals:{
            chats:{x:chat}, autoContextEnabled:mode!=='off', userInterruptedChats:interrupted,
            committedContextUsage:cfg.committedContextUsage, contextDue:cfg.contextDue, chatContextLimit:function(){return 1000;},
            saveChatsToStorage:function(){saves++;}, isChatPaused:function(){return mode==='pause';},
            callLLMStreaming:async function(input,a,b,c,done){
                attempts++;
                if(mode==='failure') throw Error('offline');
                if(mode==='interrupt') interrupted.x=true;
                done({content:'done A and B',tool_calls:mode==='tool reply'?[{id:'c'}]:[]});
            }
        }});
        var guard={};
        await ns.compactCompletedBatch(chat,guard);
        await ns.compactCompletedBatch(chat,guard);
        assert.equal(attempts,['exact','interrupt','tool reply','failure','pause'].includes(mode)?1:0);
        assert.equal(saves,mode==='exact'?1:0);
        var projected=ns.checkpointMessages(rows);
        assert.equal(projected.length,mode==='exact'?1:rows.length);
        assert.equal(rows[2].content,'1234');
        if(mode==='exact') {
            assert.equal(projected[0].role,'user');
            assert.equal(projected[0].content.includes('done A and B'),true);
            rows.push({role:'assistant',tool_calls:[{id:'next'}]},{role:'tool',tool_call_id:'next'});
            assert.equal(ns.checkpointMessages(rows).length,3);
        }
    });
});
