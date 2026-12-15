describe('agent notifications', function () {
    test('real user interrupts silent hook; prompt respects opt-outs', async function () {
        var loop = await loadFile('src/js/app/030-agent-loop.js');
        var prompt = await loadFile('src/js/tools/100-prompt-user.js');
        var start = prompt.indexOf('pendingPromptResolvers[promptId] = resolve;');
        var run = new Function('chat','options',`
            var _silentHookChats={c:true}, chatId='c', promptId='p', pendingPromptResolvers={}, resolve={}, calls=0, notifyPendingPrompt=()=>calls++;
            ${loop.slice(loop.indexOf('function latestUserIsHook'),loop.indexOf('\n}',loop.indexOf('function latestUserIsHook'))+2)}
            ${prompt.slice(start,prompt.indexOf('\n    });',start))}
            return [calls,resolve.osChatId].join(',');`);
        var chat={messages:[{role:'user',isHookMessage:true},{role:'assistant'}]};
        assert.equal(run(chat,{}),'0,');
        chat.messages.push({role:'user'},{role:'assistant'});
        assert.equal(run(chat,{}),'1,c');
        assert.equal(run(chat,{osNotify:false}),'0,');
        chat.isSubAgent=true;
        assert.equal(run(chat,{}),'0,');
    });
    test('primary approval dispatches once focused, hidden or promoted; silent stays unstamped', async function () {
        var ui = await loadFile('src/js/ui/220-notification-system.js');
        var run = new Function('hidden','promote','status',`return (async function(){
            var localStorage=null, document={hidden}, t=x=>x, calls=0,
                Platform={sendNotification:async()=>{calls++;return {status}}},
                isShowingApprovalNotification=true, approvalNotificationQueue=[], currentApprovalNotification=null,
                updateNotificationQueueBadge=()=>{}, shouldSendOsNotification=()=>hidden;
            ${ui.slice(ui.indexOf('var OS_NOTIFIED_STORE_KEY'),ui.indexOf('subscribeOsIdleState(function(state)',ui.indexOf('function replayMissedOsNotifications')))}
            ${ui.slice(ui.indexOf('function notifyPrimaryApproval'),ui.indexOf('function rerenderCurrentNotification'))}
            function send(osNotify){showApprovalNotification('Chat','tool','c','Review',1,null,{osNotify})}
            if(promote){send(false);send(false);if(promote===2)currentApprovalNotification=approvalNotificationQueue.splice(0)}
            var before=calls; send(true); send(true); await Promise.resolve(); send(true);
            return [before,calls,(currentApprovalNotification||approvalNotificationQueue)[0].osNotified].join(',');
        })()`);
        for (var hidden of [false,true]) for (var promote of [0,1,2]) {
            assert.equal(await run(hidden,promote,'created'),'0,1,true');
            assert.equal(await run(hidden,promote,'silent'),'0,1,false');
        }
    });
    test('bridge retries rejected messaging and creation; silent and pending never stamp', async function () {
        var bg = await loadFile('src/platform/extension/background.js');
        var bridge = await loadFile('src/platform/extension/platform-bridge.js');
        var ui = await loadFile('src/js/ui/220-notification-system.js');
        var run = new Function(`return (async function(){
            var Platform={}, localStorage=null, t=x=>x, pendingPromptResolvers={p:{osChatId:'c'}},
                mode='notify', resolveNotificationMode=()=>mode, _notifChatIds={}, calls=0, creates=0, complete;
            ${bg.slice(bg.indexOf('function appagentCreateNotification('),bg.indexOf('self.appagentCreateNotification ='))}
            function listen(message,sendResponse){
                ${bg.slice(bg.indexOf("if (message.type === 'show-notification')"),bg.indexOf('// Offscreen helper relays a sandbox-bound'))}
            }
            var chrome={storage:{local:{get:(k,f)=>f({})}},notifications:{create:id=>++creates===1?Promise.reject(Error()):new Promise(r=>complete=()=>r(id))},
                runtime:{sendMessage:m=>++calls===1?Promise.reject(Error()):new Promise(r=>{if(listen(m,r)!==true)r(null)})}};
            ${bridge.slice(bridge.indexOf('Platform.sendNotification ='),bridge.indexOf('// Load session info'))}
            ${ui.slice(ui.indexOf('var OS_NOTIFIED_STORE_KEY'),ui.indexOf('subscribeOsIdleState(function(state)',ui.indexOf('function replayMissedOsNotifications')))}
            async function flush(){for(let i=0;i<8;i++)await Promise.resolve()}
            notifyPendingPrompt('p','c'); await flush();
            var counts=[replayMissedOsNotifications()]; await flush();
            mode='silent'; counts.push(replayMissedOsNotifications()); await flush();
            mode='notify'; counts.push(replayMissedOsNotifications()); await flush();
            counts.push(replayMissedOsNotifications(),Object.keys(_osNotifiedMem).length);
            complete(); await flush();
            return counts.concat(replayMissedOsNotifications(),Object.keys(_osNotifiedMem).length,calls,creates);
        })()`);
        assert.equal((await run()).join(','),'1,1,1,0,0,0,1,4,2');
    });
    test('prompt delivery and idle replay share a key and require a live wait', async function () {
        var src = await loadFile('src/js/ui/220-notification-system.js');
        var run = new Function(`var localStorage=null, away=false, sent=[], t=x=>x,
            Platform={sendNotification:n=>{sent.push(n);return {status:"created"}}}, shouldSendOsNotification=()=>away,
            pendingPromptResolvers={p:{osChatId:'c'}, silent:{}};
            ${src.slice(src.indexOf('var OS_NOTIFIED_STORE_KEY'), src.indexOf('subscribeOsIdleState(function(state)', src.indexOf('function replayMissedOsNotifications')))}
            notifyPendingPrompt('p','c'); var before=sent.length;
            replayMissedOsNotifications(); away=true; notifyPendingPrompt('p','c');
            notifyPendingPrompt('q','c'); pendingPromptResolvers.q={osChatId:'c'};
            pendingPromptResolvers.cancelled={osChatId:'c'}; delete pendingPromptResolvers.cancelled;
            replayMissedOsNotifications({remind:true}); return [before,...sent.map(n=>n.chatId)];`);
        assert.equal(run().join(','), '1,c,c');
    });
    test('mixed replay targets every chat and retries only failed dispatch', async function () {
        var src = await loadFile('src/js/ui/220-notification-system.js');
        var run = new Function(`var localStorage=null, sent=[], t=x=>x, fail=true,
            Platform={sendNotification:n=>{if(fail && n.chatId==='E') throw Error('offline'); sent.push(n.chatId+':'+n.title);return {status:"created"}}},
            pendingPromptResolvers={p:{osChatId:'P'}},
            listUnseenFinishedChats=()=>['E','A','B','C','D'].map(chatId=>({chatId,hasError:chatId==='E',at:Date.now()}));
            ${src.slice(src.indexOf('var OS_NOTIFIED_STORE_KEY'), src.indexOf('subscribeOsIdleState(function(state)', src.indexOf('function replayMissedOsNotifications')))}
            var n=replayMissedOsNotifications(); fail=false;
            return [n,replayMissedOsNotifications(),replayMissedOsNotifications(),...sent];`);
        assert.equal(run().join(','), '5,1,0,P:Input needed,A:Agent finished,B:Agent finished,C:Agent finished,D:Agent finished,E:Agent stopped — error');
    });
    test('paused error notifies but ordinary pause and silent hook do not', async function () {
        var src = await loadFile('src/js/app/036-agent-event-handlers-page.js');
        var start=src.indexOf("AgentEvents.on('notifyFinish'");
        var run=new Function(`var sent=[], chats={c:{}}, _agentEventsCrashNotified={}, t=x=>x,
            _agentEventsShouldOsNotify=()=>false, _agentEventsChatTitle=()=> 'C',
            dispatchOsItem=n=>sent.push(n.title), handler, AgentEvents={on:(k,f)=>handler=f};
            ${src.slice(start,src.indexOf('\n});',start)+4)}
            var e={chatId:'c',isPaused:true}; handler(e); e.hasError=true; handler(e);
            e.wasSilentHook=true; handler(e); return sent;`);
        assert.equal(run().join(','), 'Agent stopped — error');
    });
});
