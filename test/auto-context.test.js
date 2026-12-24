describe('automatic context', function() {
    // Runs the real runFinished handler over `messages`; returns how many rollovers completed.
    async function rollover(messages, opts) {
        var src = await loadFile('src/js/ui/170-chat-management.js');
        var loop = await loadFile('src/js/app/030-agent-loop.js');
        var cfg = await runFile('src/js/core/030-config.js');
        var names = ['continueChatBlockReason','_isTypedUserMessage','autoContinueCompletedChat','summarizeAndStartNewChat'];
        var parts = names.map(function(n) {
            var start = src.indexOf('function '+n+'(');
            return (n === 'summarizeAndStartNewChat' ? 'async ' : '') + src.slice(start,src.indexOf('\n}',start)+2);
        });
        parts.unshift(loop.match(/var _API_VISIBLE_ROLES = .*;/)[0], loop.match(/function isBatchUiRow[^]*?\n}/)[0]);
        parts.push('function openChat(id) { currentChatId = id; }');
        var noop = function(){}, timers = [], calls = 0;
        var env = {chats:{a:{id:'a',messages:messages,_ctxTokens:opts.fallback}}, running:{}, opts:opts};
        var ns = await evalModules(parts,names.concat('openChat'),{globals:{
            currentChatId:'a', chats:env.chats,
            pendingSummaryRequest:null, autoContextEnabled:opts.enabled !== false, runningChatIds:env.running, isRunning:false,
            isChatPaused:function(id){return id==='a' && !!opts.stopped;}, paused:!opts.stopped,
            committedContextUsage:cfg.committedContextUsage, contextDue:cfg.contextDue, chatContextLimit:function(){return 200000;},
            setTimeout:function(fn){timers.push(fn);}, stickToBottom:false, HANDOFF_SUMMARY_PROMPT:'summary',
            saveChatsToStorage:noop, renderMessages:noop, setChatPausedPersistent:noop,
            pushPauseToggleToOffscreen:noop,syncPauseButtonUI:noop, runAgent:noop, showSnackbar:noop, t:String,
            completeSummaryAndCreateNewChat:function(){calls++;}
        }});
        env.openChat = ns.openChat;
        env.finish = function(){ns.autoContinueCompletedChat({chatId:'a',reason:'completed'});};
        env.finish();
        if (opts.beforeTimer) opts.beforeTimer(env);
        for (const timer of timers) await timer();
        return calls;
    }
    for (const [label, tokens, enabled, stopped, expected, aggregate, fallback, output, hidden] of [
        ['retained',179000,true,false,1,false,0,2000],
        ['just below with output',179000,true,false,0,false,0,999],
        ['hidden reasoning',179000,true,false,0,false,0,2000,1001],
        ['below',179999,true,false,0], ['pair despite global pause',180000,true,false,1],
        ['off',180000,false,false,0], ['chat paused',180000,true,true,0],
        ['ignore aggregate',220000,true,false,0,true,120000],
        ['fallback',0,true,false,1,false,180000]
    ]) test(label, async function() {
        var messages = [{role:'user'}, {role:'assistant',metrics:{input_tokens:tokens,output_tokens:output,reasoning_tokens:hidden,isAggregate:aggregate}}];
        var calls = await rollover(messages, {enabled:enabled,stopped:stopped,fallback:fallback});
        assert.equal(calls,expected);
        assert.equal(messages.length,2+expected);
    });
    // A finished multi-call run: opening row, tool round trip, answer, then optional trailing rows.
    const finishedRun = (opener, tokens, middle, trailing, answer) => [
        {role:'user',content:'first task'}, {role:'assistant',content:'started'}, opener,
        {role:'assistant',tool_calls:[{id:'c'}]}, {role:'tool',tool_call_id:'c',content:'ok'}, ...middle,
        Object.assign({role:'assistant',content:'answer',metrics:{input_tokens:tokens}}, answer), ...trailing];
    const typed = {role:'user',content:'go'};
    const notice = {role:'user',content:'sub-agent finished',injected:true};
    const aggregate = {role:'assistant',content:'',isSummary:true,metrics:{isAggregate:true,input_tokens:900000}};
    const midRunNote = {role:'user',content:'note',injected:true,midRun:true};
    for (const [label, expected, opener, opts] of [
        ['turn ending in an aggregate row',1,typed,{trailing:[aggregate]}],
        ['UI-only rows after the answer',1,typed,{trailing:[{role:'sub_report'},aggregate]}],
        ['run woken by a sub-agent notice',1,notice,{}],
        ['sub-agent notice and aggregate row',1,notice,{trailing:[aggregate]}],
        ['mid-run note in a typed run',1,typed,{middle:[midRunNote],trailing:[aggregate]}],
        ['continuation seed',0,{role:'user',content:'seed',isContinuationSeed:true},{trailing:[aggregate]}],
        ['mid-run note does not hide a continuation seed',0,{role:'user',content:'seed',isContinuationSeed:true},{middle:[midRunNote],trailing:[aggregate]}],
        ['typed text during a seeded run',1,{role:'user',content:'seed',isContinuationSeed:true},{middle:[{...midRunNote,hasUserText:true}],trailing:[aggregate]}],
        ['hook row',0,{role:'user',content:'hook',injected:true,isHookMessage:true},{trailing:[aggregate]}],
        ['summary request',0,{role:'user',content:'summary',isSummaryRequest:true},{trailing:[aggregate]}],
        ['summary answer',0,typed,{trailing:[aggregate],answer:{isSummary:true}}],
        ['answer with open tool calls',0,typed,{trailing:[aggregate],answer:{tool_calls:[{id:'open'}]}}],
        ['notice below 90%',0,notice,{tokens:179999,trailing:[aggregate]}],
        ['notice with the setting off',0,notice,{enabled:false,trailing:[aggregate]}]
    ]) test('rollover: '+label, async function() {
        var messages = finishedRun(opener, opts.tokens || 180000, opts.middle || [], opts.trailing || [], opts.answer);
        var size = messages.length;
        assert.equal(await rollover(messages, {enabled:opts.enabled}), expected);
        assert.equal(messages.length, size + expected);
        if (expected) assert.equal(messages.at(-1).isSummaryRequest, true);
    });
    test('rollover: first turn with an aggregate row', async function() {
        assert.equal(await rollover([typed, {role:'assistant',content:'answer',metrics:{input_tokens:180000}}, aggregate], {}), 1);
    });
    test('rollover: a row added before the timer cancels it', async function() {
        var messages = finishedRun(typed, 180000, [], [aggregate]);
        var size = messages.length;
        assert.equal(await rollover(messages, {beforeTimer:function(){messages.push({role:'user',content:'next'});}}), 0);
        assert.equal(messages.length, size + 1);
    });
    // A hook event can replace the page's chat with a full snapshot before the timer fires.
    const adoptSnapshot = env => (env.chats.a = JSON.parse(JSON.stringify(env.chats.a)));
    for (const [label, expected, change] of [
        ['identical snapshot',1,function(){}],
        ['snapshot with the caveat moved to the answer',1,function(env, ms){delete ms[3].caveat; ms[5].caveat = 'check this';}],
        ['snapshot and a second runFinished',1,function(env){env.finish();}],
        ['snapshot, then a user message',0,function(env, ms){ms.push({role:'user',content:'next'});}],
        ['snapshot with a user message in place of the aggregate',0,function(env, ms){ms[6] = {role:'user',content:'next'};}],
        ['snapshot, then a new run',0,function(env){env.running.a = true;}],
        ['snapshot, then chat deleted',0,function(env){delete env.chats.a;}],
        ['snapshot, then chat paused',0,function(env){env.opts.stopped = true;}],
        ['snapshot, then chat continued',0,function(env){env.chats.b = {id:'b',messages:[]}; env.chats.a.continuedTo = 'b';}],
        ['snapshot, then another chat opened',0,function(env){env.chats.b = {id:'b',messages:env.chats.a.messages.slice()}; env.openChat('b');}],
        ['snapshot with a different answer',0,function(env, ms){ms[5].content = 'other answer';}],
        ['snapshot without its rows',0,function(env){delete env.chats.a.messages;}]
    ]) test('rollover: '+label, async function() {
        var messages = finishedRun(typed, 180000, [], [aggregate]);
        messages[3].caveat = 'check this';
        assert.equal(await rollover(messages, {beforeTimer:function(env){change(env, adoptSnapshot(env).messages);}}), expected);
        assert.equal(messages.length, 7);
    });
    test('rollover: snapshot of a two-row chat', async function() {
        assert.equal(await rollover([typed, {role:'assistant',content:'answer',metrics:{input_tokens:180000}}], {beforeTimer:adoptSnapshot}), 1);
    });
    test('exact 90 percent and disabled', async function() {
        var cfg = await runFile('src/js/core/030-config.js');
        assert.equal(cfg.getAssumedContextTokens(), 200000);
        assert.equal(cfg.contextDue(179999,200000,true), false);
        assert.equal(cfg.contextDue(180000,200000,true), true);
        assert.equal(cfg.contextDue(90000,100000,false), false);
    });
    test('draft changes projection only at the 90% boundary', async function() {
        var src = await loadFile('src/js/ui/240-layout.js');
        var cfg = await runFile('src/js/core/030-config.js');
        for (const tokens of [179999,180000,181000]) {
            var el = {style:{},classList:{add:function(){}},setAttribute:function(k,v){this[k]=v;}};
            var ns = await evalModules([src.match(/function updateContextIndicator[^]*?\n}/)[0]], ['updateContextIndicator'], {globals:{
                document:{getElementById:function(){return el;}}, currentChatId:'a', chats:{a:{messages:[{role:'assistant',metrics:{input_tokens:179000,output_tokens:tokens-179000}}],_ctxTokens:tokens}},
                committedContextUsage:cfg.committedContextUsage, CONTEXT_CONTINUE_THRESHOLD:50, composerDraftTokens:function(){return 1;},
                t:function(s,p){return p ? s.replace('{percent}',p.percent) : s;}
            }});
            ns.updateContextIndicator();
            assert.equal(el['data-percentage'],tokens===179999 ? 89 : 90);
            assert.equal(el.title.includes('With draft: ~90%'),true);
        }
    });
    test('stale pin uses resolved provider without redirecting an explicit popup model', async function() {
        var src = await loadFile('src/js/core/030-config.js');
        var chat = {id:'a',provider:'removed'};
        var ns = await evalModules([src.match(/function contextProviderKey[^]*?\n}/)[0]], ['contextProviderKey'], {globals:{
            chats:{a:chat}, resolveChatProviderName:function(id){return id==='a' ? 'active' : 'wrong';},
            getProviderById:function(name){return name==='active' ? {model:'m'} : null;}
        }});
        assert.equal(ns.contextProviderKey(chat),JSON.stringify(['active','m']));
        assert.equal(ns.contextProviderKey({provider:'removed'}),JSON.stringify(['removed','']));
    });
    test('model popup override renders, persists, rejects invalid values, and clears', async function() {
        var popup = await loadFile('src/js/ui/160-notifications.js');
        var cfg = await runFile('src/js/core/030-config.js');
        var key = cfg.contextProviderKey({provider:'one'});
        var limits = cfg.modelContextLimits;
        var writes = [], refreshes = 0;
        var ns = await evalModules([
            popup.match(/function modelMenuContextOverrideHtml[^]*?\n}/)[0],
            popup.match(/async function saveContextOverride[^]*?\n}/)[0]
        ], ['modelMenuContextOverrideHtml', 'saveContextOverride'], {globals:{
            contextProviderKey:cfg.contextProviderKey, modelContextLimits:limits,
            getAssumedContextTokens:cfg.getAssumedContextTokens, escapeHtml:String, t:String,
            setSetting:function(name, value){writes.push([name, {...value}]);},
            updateContextIndicator:function(){refreshes++;}
        }});
        var model = {name:'one'};
        var renderInput = function() {
            var html = ns.modelMenuContextOverrideHtml(model);
            return new DOMParser().parseFromString(html, 'text/html').querySelector('input');
        };
        assert.equal(ns.modelMenuContextOverrideHtml(null), '');
        var input = renderInput();
        assert.equal(decodeURIComponent(input.dataset.limit), key);
        assert.equal(input.placeholder, '200000');
        assert.equal(input.value, '');
        input.value = '120000';
        await ns.saveContextOverride(input);
        assert.deepStrictEqual(writes, [['modelContextLimits', {[key]:120000}]]);
        assert.equal(renderInput().value, '120000');
        input.value = '999';
        await ns.saveContextOverride(input);
        assert.equal(input.value, '120000');
        assert.equal(writes.length, 1);
        input.value = '';
        await ns.saveContextOverride(input);
        assert.deepStrictEqual(writes[1], ['modelContextLimits', {}]);
        assert.equal(cfg.chatContextLimit({provider:'one'}), 200000);
        assert.equal(refreshes, 2);
    });
    test('override is isolated', async function() {
        var cfg = await runFile('src/js/core/030-config.js');
        cfg.modelContextLimits[cfg.contextProviderKey({provider:'one'})] = 100000;
        assert.equal(cfg.chatContextLimit({provider:'one'}), 100000);
        assert.equal(cfg.chatContextLimit({provider:'two'}), 200000);
    });
});
