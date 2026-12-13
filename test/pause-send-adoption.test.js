// Pause/send: the worker can adopt more than one panel snapshot while its
// first run-agent dispatch is blocked on the async startup gate.
var EX = await runFile('test/extract.js', { i18n: false });
var workerSrc = await loadFile('src/js/worker/130-port-bridge.js');

function extractCase(type) {
    var start = workerSrc.indexOf("        case '" + type + "':");
    if (start < 0) throw new Error('Missing port arm: ' + type);
    var end = workerSrc.indexOf('\n        case ', start + 1);
    if (end < 0) throw new Error('Missing port arm end: ' + type);
    return workerSrc.slice(start, end);
}

function deferred() {
    var resolve;
    var promise = new Promise(function(r) { resolve = r; });
    return { promise: promise, resolve: resolve };
}

function load(save, boot, onRun, initial) {
    var stubs = [
        'var chats = { c: { messages: initial } }, runningChatIds = {}, _swChatMetaPendingByChatId = {};',
        'var providerChangeBackoffResolversByChatId = {}, interruptResolversByChatId = {}, currentStreamAbortControllers = {};',
        'var self = { _swBootReady: boot }, Platform = {ready: Promise.resolve()};',
        'var pendingInjectionsByChatId = {}, userInterruptedChats = {}, paused = false, setChatPausedPersistent = function(_id, v) { paused = v; };',
        'var loadApiProviders = function() {}, _swAdoptProvider = function() {}, saveChatsToStorage = save;',
        'var _swIsMsgSkeleton = function() { return false; }, _swCarryPrefixStamps = function() {}, _swOverlayChatMeta = function() {};',
        'var runAgent = async function(id) { runningChatIds[id] = true; onRun(chats[id].messages); };'
    ];
    var fn = EX.extractFunctions(workerSrc, [
        '_swRunAgentFlapRecover', '_extractUnseenTrailingUserInput', '_handlePanelSendMessage', '_swSendTargetDeleted', '_swSendRouteIfLive', '_swGraftSkeletonAdopt',
        '_swRunAgentAdopt', '_swCarryIdleSendRow', '_swRoleContentCount', '_swClearIdleSendMarks', '_swRunAgentAfterGate', '_swRunAgentStart'
    ]);
    stubs.push('var notified = deferred(), saving = deferred(), completion = deferred();',
        'var AgentEvents = { emit: function(t) { if (t === "messagesAppended") notified.resolve(); } };',
        'var _swDispatchPanelSendMessage = function(msg) { completion.resolve(_handlePanelSendMessage(msg)); saving.resolve(); };');
    var dispatch = 'function post(msg) { switch (msg.type) {\n' + extractCase('send-message') + '\n' + extractCase('run-agent') + '\n' + extractCase('toggle-pause') + '\n' + extractCase('update-chat') + '\n} }';
    return new Function('deferred', 'save', 'boot', 'onRun', 'initial', stubs.join('\n') + '\n' + fn + '\n' + dispatch + '\n' +
        'return { pending: function() { return pendingInjectionsByChatId.c; }, notified: notified.promise, saving: saving.promise, completion: completion.promise, post: post, send: _handlePanelSendMessage, rows: function() { return chats.c.messages; }, paused: function() { return paused; } };'
    )(deferred, save, boot, onRun, initial);
}

function stale(w, messages) { w.post({ type: 'run-agent', chatId: 'c', chat: { messages: messages } }); }
function update(w, chat) { w.post({ type: 'update-chat', chatId: 'c', chat: chat }); }
function row(text) { return { role: 'user', content: text }; }

test('save wins: live recovery distinguishes equal text and dedupes transcript and pending retries', async function() {
    var prior = { role: 'assistant', content: 'prior' };
    var w = load(function() {}, Promise.resolve(), function() {}, [prior]);
    w.post({ type: 'send-message', chatId: 'c', text: 'A', sendId: 'worker' });
    await w.completion;
    function recover(id) { stale(w, [prior, Object.assign(row('A'), { sendId: id })]); }
    recover('worker');
    assert.strictEqual(w.pending(), undefined);
    recover('panel');
    assert.ok(w.pending(), 'independent same-text send must queue');
    recover('panel');
    assert.strictEqual(w.pending().text, 'A');
    recover('third');
    recover('panel');
    assert.strictEqual(w.pending().text, 'A\n\nA');
    assert.strictEqual(w.pending().sendIds.join(','), 'panel,third');
}, { tags: ['unit'] });

[true, false].forEach(function(keepPaused) {
    test(keepPaused ? 'paused notification is not ownership' : 'short snapshot puts pending send before new panel suffix', async function() {
        var save = deferred(), started = deferred(), runs = 0;
        var w = load(function() { return save.promise; }, Promise.resolve(), function(rows) { runs++; started.resolve(rows); }, [row('H')]);
        w.post({ type: 'toggle-pause', chatId: 'c', paused: true });
        w.post({ type: 'send-message', chatId: 'c', text: 'A', sendId: 'a', keepPaused: keepPaused });
        await w.saving;
        assert.strictEqual(w.rows()[1].content, 'A');
        if (keepPaused) {
            save.resolve();
            await w.notified;
            await w.completion;
            assert.strictEqual(runs, 0);
        }
        var next = Object.assign(row('B'), { sendId: 'b' });
        stale(w, keepPaused ? [row('H'), next] : [next]);
        var rows = await started.promise;
        save.resolve();
        await w.completion;
        assert.strictEqual(rows.map(function(m) { return m.content; }).join(','), keepPaused ? 'H,A,B' : 'A,B');
        assert.strictEqual(rows.some(function(m) { return m._swIdleSend; }), false);
        assert.strictEqual(runs, 1);
    }, { tags: ['unit'] });
});

['A', 'B'].forEach(function(second) {
    test('independent panel send after idle A keeps both in order: ' + second, async function() {
        var save = deferred(), boot = deferred(), started = deferred(), runs = 0;
        var w = load(function() { return save.promise; }, boot.promise, function(rows) { runs++; started.resolve(rows); }, [row('prior')]);
        w.post({ type: 'toggle-pause', chatId: 'c', paused: true });
        var sent = w.send({ chatId: 'c', text: 'A', sendId: 'worker' });
        function snapshot() { return [row('prior'), Object.assign(row(second), { sendId: 'panel' })]; }
        stale(w, snapshot());
        assert.strictEqual(w.rows().map(function(m) { return m.content; }).join(','), 'prior,A,' + second);
        update(w, { messages: snapshot() });
        stale(w, snapshot());
        boot.resolve();
        var rows = await started.promise;
        save.resolve();
        await sent;
        assert.strictEqual(rows.map(function(m) { return m.sendId; }).join(','), ',worker,panel');
        assert.strictEqual(runs, 1);
    }, { tags: ['unit'] });
});

test('copy of same send and its file stays single before independent text', async function() {
    var save = deferred(), boot = deferred(), started = deferred();
    var w = load(function() { return save.promise; }, boot.promise, started.resolve, [row('A')]);
    var sent = w.send({ chatId: 'c', text: 'A', sendId: 'first', images: [{ fileType: 'pdf', file_id: 'pdf' }] });
    var copy = Object.assign(row('A'), { sendId: 'first', copied: true });
    var next = Object.assign(row('B'), { sendId: 'next' });
    stale(w, [row('A'), copy, { role: 'pdf', file_id: 'pdf' }, next]);
    assert.strictEqual(w.rows().length, 4);
    assert.strictEqual(w.rows()[1].copied, true);
    stale(w, [row('A'), next]);
    boot.resolve();
    var rows = await started.promise;
    save.resolve();
    await sent;
    assert.strictEqual(rows.map(function(m) { return m.file_id || m.content; }).join(','), 'A,A,pdf,B');
}, { tags: ['unit'] });

[false, true].forEach(function(firstHasNewRow) {
    test('post-Pause send survives two startup-gated snapshots (first already has it: ' + firstHasNewRow + ')', async function() {
        var save = deferred(), boot = deferred(), started = deferred(), nRun = 0;
        var w = load(function() { return save.promise; }, boot.promise, function(rows) { nRun++; started.resolve(rows); }, [row('same')]);
        w.post({ type: 'toggle-pause', chatId: 'c', paused: true });
        assert.strictEqual(w.paused(), true);
        var sent = w.send({ chatId: 'c', text: 'same' });
        assert.strictEqual(w.rows().length, 2, 'worker appended the new send, identical to an older message');
        stale(w, firstHasNewRow ? [row('same'), row('same')] : [row('same')]);
        assert.strictEqual(w.rows().length, 2, 'first adopt preserves without duplicating');
        stale(w, [row('same')]);
        assert.strictEqual(nRun, 0, 'neither gate has handed state to a run yet');
        assert.strictEqual(w.rows().length, 2, 'second adopt must still preserve the worker-only occurrence');
        boot.resolve();
        var rows = await started.promise;
        save.resolve();
        await sent;
        assert.strictEqual(rows.length, 2, 'run got both identical messages');
        assert.strictEqual(nRun, 1, 'second gate does not start a parallel run');
        assert.strictEqual(rows.some(function(m) { return '_swIdleSend' in m; }), false, 'run ownership releases protection');
    }, { tags: ['unit'] });
});

test('post-Pause attachment survives a matching snapshot followed by a stale one', async function() {
    var save = deferred(), boot = deferred(), started = deferred();
    var w = load(function() { return save.promise; }, boot.promise, started.resolve, []);
    w.post({ type: 'toggle-pause', chatId: 'c', paused: true });
    var sent = w.send({ chatId: 'c', images: [{ fileType: 'pdf', file_id: 'attachment', name: 'example.pdf' }] });
    var firstCopy = Object.assign({}, w.rows()[0]);
    delete firstCopy._swIdleSend;
    stale(w, [firstCopy]);
    assert.strictEqual(w.rows().length, 1, 'matching file ID is not duplicated');
    stale(w, []);
    assert.strictEqual(w.rows().length, 1, 'second snapshot preserves the attachment');
    boot.resolve();
    var rows = await started.promise;
    save.resolve();
    await sent;
    assert.strictEqual(rows[0].file_id, 'attachment');
    assert.strictEqual('_swIdleSend' in rows[0], false);
}, { tags: ['unit'] });

test('post-Pause send survives a stale non-delete update-chat during save', async function() {
    var save = deferred(), started = deferred();
    var w = load(function() { return save.promise; }, Promise.resolve(), started.resolve, [row('prior')]);
    w.post({ type: 'toggle-pause', chatId: 'c', paused: true });
    var sent = w.send({ chatId: 'c', text: 'new' });
    var replacement = { title: 'renamed', messages: [] };
    update(w, replacement);
    save.resolve();
    var rows = await started.promise;
    await sent;
    assert.strictEqual(rows.map(function(m) { return m.content; }).join(','), 'new', 'preserve only the pending send, not a deliberately removed historical row');
    assert.strictEqual(replacement.title, 'renamed');
}, { tags: ['unit'] });

test('post-Pause send does not resurrect a deleted chat', async function() {
    var save = deferred(), nRun = 0;
    var w = load(function() { return save.promise; }, Promise.resolve(), function() { nRun++; }, [row('prior')]);
    w.post({ type: 'toggle-pause', chatId: 'c', paused: true });
    var sent = w.send({ chatId: 'c', text: 'new' });
    update(w, { _deleted: true, messages: [] });
    save.resolve();
    await sent;
    assert.strictEqual(w.rows().length, 0);
    assert.strictEqual(nRun, 0);
}, { tags: ['unit'] });

[false, true].forEach(function(panelHasWorkerFile) {
    test('post-Pause text files match by ID, not content (panel has worker file: ' + panelHasWorkerFile + ')', async function() {
        var save = deferred(), boot = deferred(), started = deferred();
        var w = load(function() { return save.promise; }, boot.promise, started.resolve, []);
        var workerFile = { fileType: 'file', file_id: 'worker-id', content: 'identical bytes', name: 'worker.txt' };
        var panelFile = { role: 'file', file_id: 'panel-id', content: 'identical bytes', name: 'panel.txt' };
        w.post({ type: 'toggle-pause', chatId: 'c', paused: true });
        var sent = w.send({ chatId: 'c', text: 'synthetic', images: [workerFile] });
        var snapshot = [panelFile];
        if (panelHasWorkerFile) snapshot.push(Object.assign({ role: 'file' }, workerFile));
        stale(w, snapshot);
        boot.resolve();
        var rows = await started.promise;
        save.resolve();
        await sent;
        assert.strictEqual(rows.filter(function(m) { return m.file_id === 'worker-id'; }).length, 1, 'keep exactly one worker attachment');
        assert.strictEqual(rows.filter(function(m) { return m.file_id === 'panel-id'; }).length, 1, 'keep the distinct panel attachment');
        assert.strictEqual(rows.filter(function(m) { return m.role === 'user' && m.content === 'synthetic'; }).length, 1);
    }, { tags: ['unit'] });
});
