describe('automatic context', function() {
    for (const [label, tokens, enabled, stopped, expected, aggregate, fallback, output, hidden] of [
        ['retained',179000,true,false,1,false,0,2000],
        ['just below with output',179000,true,false,0,false,0,999],
        ['hidden reasoning',179000,true,false,0,false,0,2000,1001],
        ['below',179999,true,false,0], ['pair despite global pause',180000,true,false,1],
        ['off',180000,false,false,0], ['chat paused',180000,true,true,0],
        ['ignore aggregate',220000,true,false,0,true,120000],
        ['fallback',0,true,false,1,false,180000]
    ]) test(label, async function() {
        var src = await loadFile('src/js/ui/170-chat-management.js');
        var cfg = await runFile('src/js/core/030-config.js');
        var names = ['continueChatBlockReason','_isTypedUserMessage','autoContinueCompletedChat','summarizeAndStartNewChat'];
        var parts = names.map(function(n) {
            var start = src.indexOf('function '+n+'(');
            return (n === 'summarizeAndStartNewChat' ? 'async ' : '') + src.slice(start,src.indexOf('\n}',start)+2);
        });
        var noop = function(){}, timer, calls = 0;
        var messages = [{role:'user'}, {role:'assistant',metrics:{input_tokens:tokens,output_tokens:output,reasoning_tokens:hidden,isAggregate:aggregate}}];
        var ns = await evalModules(parts,names,{globals:{
            currentChatId:'a', chats:{a:{id:'a',messages:messages,_ctxTokens:fallback}},
            pendingSummaryRequest:null, autoContextEnabled:enabled, runningChatIds:{}, isRunning:false,
            isChatPaused:function(id){return id==='a' && stopped;}, paused:!stopped,
            committedContextUsage:cfg.committedContextUsage, contextDue:cfg.contextDue, chatContextLimit:function(){return 200000;},
            setTimeout:function(fn){timer=fn;}, stickToBottom:false, HANDOFF_SUMMARY_PROMPT:'summary',
            saveChatsToStorage:noop, renderMessages:noop, setChatPausedPersistent:noop,
            pushPauseToggleToOffscreen:noop,syncPauseButtonUI:noop, runAgent:noop,
            completeSummaryAndCreateNewChat:function(){calls++;}
        }});
        ns.autoContinueCompletedChat({chatId:'a',reason:'completed'});
        if(timer) await timer();
        assert.equal(calls,expected);
        assert.equal(messages.length,2+expected);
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
