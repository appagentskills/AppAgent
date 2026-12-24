test('checkpoint waits for one save containing the trimmed summary', async function() {
    const src = await loadFile('src/js/app/030-agent-loop.js');
    const tail = {role:'tool'}, chat = {id:'x', messages:[tail]};
    const snapshots = [];
    let release, finished = false;
    const pending = new Promise(resolve => { release = resolve; });
    const ns = await evalModules([src.match(/var _API_VISIBLE_ROLES = .*;/)[0], src.match(/function isBatchUiRow[^]*?\n}/)[0], src.slice(src.indexOf('async function compactCompletedBatch'), src.indexOf('function latestUserIsHook'))], ['compactCompletedBatch'], {globals:{
        chats:{x:chat}, userInterruptedChats:{}, isChatPaused:()=>false,
        dueBatchTail:()=>tail, checkpointMessages:rows=>rows,
        callLLMStreaming:(input,a,b,c,done)=>done({content:' saved '}),
        saveChatsToStorage:()=>{ snapshots.push(tail._batchSummary); return pending; }
    }});
    const work = ns.compactCompletedBatch(chat, {}).then(()=>{ finished = true; });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(finished, false);
    release();
    await work;
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0], 'saved');
});

for (const mode of ['throws','empty','save']) test('one failed summary per batch: '+mode, async function() {
    const src = await loadFile('src/js/app/030-agent-loop.js');
    const batch = ids => ({role:'assistant', tool_calls:ids.map(id=>({id}))});
    const result = id => ({role:'tool', tool_call_id:id, content:id});
    const first = batch(['a','b','c']);
    const chat = {id:'x', messages:[{role:'user', content:'task'}, first, result('a')]};
    let calls = 0, healthy = false;
    const ns = await evalModules([src.slice(0, src.indexOf('function latestUserIsHook'))], ['checkpointBeforeSibling','compactCompletedBatch'], {globals:{
        chats:{x:chat}, autoContextEnabled:true, userInterruptedChats:{}, isChatPaused:()=>false,
        committedContextUsage:()=>({tokens:0}), contextDue:()=>true, chatContextLimit:()=>1000,
        saveChatsToStorage:async ()=>({ok:healthy || mode !== 'save'}),
        callLLMStreaming:async (input,a,b,c,done)=>{
            calls++;
            if (!healthy && mode === 'throws') throw new Error('offline');
            done({content:!healthy && mode === 'empty' ? ' ' : 'summary'});
        }
    }});
    const boundary = {};
    await ns.checkpointBeforeSibling(chat, first, first.tool_calls[1]);
    chat.messages.push(result('b'));
    await ns.checkpointBeforeSibling(chat, first, first.tool_calls[2]);
    chat.messages.push(result('c'));
    assert.equal(await ns.compactCompletedBatch(chat, boundary), false);
    assert.equal(calls, 1);
    assert.equal(chat.messages.some(m=>m._batchSummary), false);
    // The next batch gets its own attempts.
    healthy = true;
    const second = batch(['d','e']);
    chat.messages.push(second, result('d'));
    await ns.checkpointBeforeSibling(chat, second, second.tool_calls[1]);
    chat.messages.push(result('e'));
    assert.equal(await ns.compactCompletedBatch(chat, boundary), true);
    assert.equal(calls, 3);
    assert.equal(chat.messages.filter(m=>m._batchSummary).map(m=>m.tool_call_id).join(','), 'd,e');
});

for (const mode of ['failure','reject','persistent','rejected','interrupt','lateReplacement','newer','worker','page']) {
    test('checkpoint save: '+mode, async function() {
        const src = await loadFile('src/js/app/030-agent-loop.js');
        const tail = {role:'tool'}, chat = {id:'x', messages:[tail]};
        const attempt = {}, interrupted = {}, saves = [];
        let summaries = 0;
        const ns = await evalModules([src.match(/var _API_VISIBLE_ROLES = .*;/)[0], src.match(/function isBatchUiRow[^]*?\n}/)[0], src.slice(src.indexOf('async function compactCompletedBatch'), src.indexOf('function latestUserIsHook'))], ['compactCompletedBatch'], {globals:{
            chats:{x:chat}, userInterruptedChats:interrupted, isChatPaused:()=>false,
            dueBatchTail:()=>tail._batchSummary ? undefined : tail, checkpointMessages:rows=>rows,
            callLLMStreaming:(input,a,b,c,done)=>{ summaries++; done({content:'summary'}); },
            saveChatsToStorage:async ()=>{
                saves.push(tail._batchSummary);
                if (mode === 'interrupt') interrupted.x = true;
                if (mode === 'rejected') throw new Error('abort');
                if (mode === 'lateReplacement' && saves.length === 2) tail._batchSummary = 'replacement';
                if (mode === 'worker' || (saves.length === 2 && ['failure','reject'].includes(mode))) return {ok:true};
                if (mode === 'page') return;
                if (mode === 'reject') throw new Error('abort');
                if (mode === 'newer') tail._batchSummary = 'replacement';
                return {ok:false};
            }
        }});
        const retry = ['failure','reject','persistent','rejected','lateReplacement'].includes(mode);
        const expected = ['newer','lateReplacement'].includes(mode) ? 'replacement' :
            ['persistent','rejected','interrupt'].includes(mode) ? undefined : 'summary';
        assert.equal(await ns.compactCompletedBatch(chat, attempt), true);
        assert.equal(tail._batchSummary, expected);
        interrupted.x = false;
        assert.equal(await ns.compactCompletedBatch(chat, attempt), false);
        assert.equal(summaries, 1);
        assert.equal(saves.join(','), retry ? 'summary,summary' : 'summary');
        assert.equal(tail._batchSummary, expected);
    });
}
