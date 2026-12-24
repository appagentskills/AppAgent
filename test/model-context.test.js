describe('model context modal', function() {
    for (const [label, add, name, model, raw] of [
        ['blank Add', true,'B','y',''], ['explicit Add',true,'B','y','4000'],
        ['edit',false,'A','x','5000'], ['clear',false,'A','x',''],
        ['rename',false,'B','x','3000'], ['change ID',false,'A','y','3000'],
        ['rename clear',false,'B','x',''], ['conflict',false,'A','x','6000'], ['failure',false,'B','y','6000']
    ]) test(label, async function() {
        const ui = await loadFile('src/js/ui/040-tools-settings.js');
        const cfg = await loadFile('src/js/core/030-config.js');
        const keys = cfg.slice(cfg.indexOf('function contextProviderKey('), cfg.indexOf('function chatContextLimit('));
        const init = ui.match(/var isEditing = !!editingProvider;[^]+?var initialLimit = .*?;/)[0];
        const bind = ui.match(/if \(originalKey\) overlay[^]+?dataset.originalKey = originalKey;/)[0];
        const save = ui.match(/var oldKey = originalName && contextField[^]+?closeApiProviderModal\(\);/)[0];
        const db = await loadFile('src/js/core/130-indexeddb.js');
        const persist = db.match(/function stageContextDelta[^]+?\n}/)[0] + db.match(/async function saveApiProvider\([^]+?\n}/)[0];
        const editingProvider = add ? null : {name:'A',model:'x'};
        const provider = {name,model}, contextField = {defaultValue:add ? "" : "3000", dataset:{}}, overlay = {querySelector:()=>contextField};
        const old = JSON.stringify(['A','x']);
        let modelContextLimits = {[old]:3000}, stored, committed = false;
        const contextRaw = raw, contextNum = Number(raw), renamingCurrent = false;
        const apiProvidersStoreName = 'providers', settingsStoreName = 'settings';
        const apiProviders = [editingProvider || {name:'A', model:'x'}];
        const unrelated = JSON.stringify(['other','z']);
        let closed = false, notified = false, staged, attempted = false;
        const closeApiProviderModal = () => { closed = true; };
        const openDatabase = async () => ({transaction(stores, mode) {
            assert.equal(stores.join(','), 'providers,settings');
            assert.equal(mode, 'readwrite');
            const read = {result:{value:{[old]:label === "conflict" ? 128000 : 3000,[unrelated]:8000}}};
            const tx = {
                abort() { this.onabort(); },
                objectStore(key) {
                    if (key === 'providers') return {get(n) {
                        const req = {result:apiProviders.find(p=>p.name===n)};
                        Promise.resolve().then(()=>{ if (req.onsuccess) req.onsuccess(); });
                        return req;
                    }, put:()=>({}), delete:()=>{}};
                    return {get:()=>read, put(record) {
                        attempted = true;
                        if (label === 'failure') throw Error('settings failed');
                        staged = JSON.stringify(record.value);
                    }};
                }
            };
            Promise.resolve().then(async () => {
                await Promise.resolve();
                read.onsuccess();
                if (!staged) return;
                stored = staged;
                committed = true;
                tx.oncomplete();
            });
            return tx;
        }});
        const getProviderById = () => committed ? provider : editingProvider;
        const updateContextIndicator = ()=>{}, changeProvider = ()=>{};
        const showSnackbar = ()=>{ notified = true; }, t = s=>s, console = {error:()=>{}};
        await eval('(async()=>{' + persist + keys + init + bind + 'if(initialLimit !== (add ? null : 3000)) throw Error("prefill");' + save + '})()');
        if (label === 'conflict') {
            assert.equal(committed,false);
            assert.equal(attempted,false);
            assert.equal(closed,false);
            assert.equal(notified,true);
            assert.equal(Number(contextField.defaultValue),128000);
            assert.equal(Number(contextField.value),128000);
            assert.equal(modelContextLimits[old],3000);
            return;
        }
        assert.equal(committed, label !== 'failure');
        assert.equal(attempted, true);
        assert.equal(closed, committed);
        assert.equal(notified, !committed);
        assert.equal(apiProviders.includes(provider), committed);
        assert.equal(modelContextLimits[unrelated], committed ? 8000 : undefined);
        if (!committed) {
            if (label !== 'failure' || stored || modelContextLimits[old] !== 3000) throw Error('abort');
            return;
        }
        modelContextLimits = JSON.parse(stored);
        assert.equal(modelContextLimits[unrelated], 8000);
        const key = eval('(()=>{' + keys + 'return contextProviderKey({provider:name})})()');
        if (key !== JSON.stringify([name,model]) || modelContextLimits[key] !== (raw ? Number(raw) : undefined)) throw Error('reload');
        if (key !== old && modelContextLimits[old] !== (add ? 3000 : undefined)) throw Error('original');
    });
});

describe('concurrent context writes', function() {
    test('two editors, rename, menu interleave and conflict retry', async function() {
        const db = await loadFile('src/js/core/130-indexeddb.js');
        const menu = await loadFile('src/js/ui/160-notifications.js');
        const settingsStoreName = 'settings';
        let disk = {}, modelContextLimits = {}, errors = [], fail = false;
        const showSnackbar = msg => errors.push(msg), updateContextIndicator = ()=>{};
        const openDatabase = async () => ({transaction() {
            const read = {result:{value:disk}};
            let pending;
            const tx = {abort(){ tx.onabort(); }, objectStore:()=>({get:()=>read, put(record){
                if (fail) throw Error('quota');
                pending = record.value;
            }})};
            Promise.resolve().then(()=>{
                read.onsuccess();
                if (pending) { disk = pending; tx.oncomplete(); }
            });
            return tx;
        }});
        const api = eval('(()=>{' + db.match(/function stageContextDelta[^]+?async function setSetting[^]+?\n}/)[0] + menu.match(/async function saveContextOverride[^]+?\n}/)[0] + ';return {setSetting,saveContextOverride}})()');
        const write = (baseline,limit,newKey='A') => api.setSetting('modelContextLimits',{}, {oldKey:'A',newKey,baseline,limit});
        await write(null,128000);
        await write(null,null);
        assert.equal(disk.A,128000);
        const input = {dataset:{limit:'B'},defaultValue:'',value:'6000',checkValidity:()=>true};
        await api.saveContextOverride(input);
        assert.equal(disk.A,128000);
        assert.equal(disk.B,6000);
        await write(null,null,'C');
        assert.equal(disk.A,undefined);
        assert.equal(disk.C,128000);
        input.value = '';
        await api.saveContextOverride(input);
        assert.equal(disk.B,undefined);
        assert.equal(disk.C,128000);
        input.dataset.limit = 'C';
        input.value = '9000';
        await api.saveContextOverride(input);
        assert.equal(errors.length,1);
        assert.equal(Number(input.defaultValue),128000);
        assert.equal(disk.C,128000);
        input.value = '9000';
        await api.saveContextOverride(input);
        assert.equal(disk.C,9000);
        fail = true;
        input.value = '';
        await api.saveContextOverride(input);
        assert.equal(errors.length,2);
        assert.equal(Number(input.value),9000);
        assert.equal(disk.C,9000);
    });
});

describe('provider tuple ownership', function() {
    for (const scenario of ['double rename','occupied','changed model','rollback','blank','explicit','legacy blank','legacy explicit','competing add','recreated rename','recreated delete','preserve identity']) {
        test(scenario, async function() {
            const db = await loadFile('src/js/core/130-indexeddb.js');
            const cfg = await loadFile('src/js/core/030-config.js');
            const key = n => JSON.stringify([n,'m']);
            const A = {name:'A',model:'m'}, B = {name:'B',model:'m'};
            const sibling = JSON.stringify(['A','other']);
            const legacy = scenario.startsWith('legacy');
            let rows = legacy ? {} : {A}, limits = {[key('A')]:128000,[sibling]:9000};
            if (scenario === 'occupied') rows.B = {...B,model:'other'};
            if (scenario === 'changed model') rows.A = {...A,model:'other'};
            if (scenario === 'double rename') limits[key('A')] = 32000;
            let apiProviders = legacy ? [] : [{...A,model:'other'}], modelContextLimits = {...limits};
            const apiProvidersStoreName = 'p', settingsStoreName = 's', console = {error(){}};
            const openDatabase = async () => ({transaction(stores) {
                assert.equal(stores.join(','),stores.length === 1 ? 'p' : 'p,s');
                const next = {...rows}, queue = [];
                let staged, aborted = false;
                function get(result) { const req = {result}; queue.push(req); return req; }
                const tx = {
                    abort() { aborted = true; tx.onabort(); },
                    objectStore(k) {
                        return k === 'p' ? {get:n=>get(next[n]),put:p=>next[p.name]=p,delete:n=>delete next[n]} :
                            {get:()=>get({value:limits}),put:r=>staged=r.value};
                    }
                };
                Promise.resolve().then(()=>{
                    for (const req of queue) if (req.onsuccess) req.onsuccess();
                    if (aborted) return;
                    if (scenario === 'rollback') return tx.abort();
                    rows = next; limits = staged; tx.oncomplete();
                });
                return tx;
            }});
            const code = cfg.match(/function contextProviderKey[^]+?\n}/)[0] + db.match(/function stageContextDelta[^]+?\n}/)[0] +
                db.slice(db.indexOf('async function saveApiProvider('),db.indexOf('function generateSkillId('));
            const [save,remove] = eval('(()=>{' + code + 'return [saveApiProvider,deleteApiProvider]})()');
            const rename = ()=>save(B,'A',{oldKey:key('A'),newKey:key('B'),baseline:32000,limit:32000});
            const snapshot = ()=>JSON.stringify([rows,limits,apiProviders,modelContextLimits]);
            async function rejects(fn,pattern) {
                const before = snapshot(); let message = '';
                try { await fn(); } catch(e) { message = e.message; }
                assert.equal(pattern.test(message),true);
                assert.equal(snapshot(),before);
            }
            if (scenario.startsWith('recreated') || scenario === 'preserve identity') {
                await remove('A', A);
                await save({...A},null,{newKey:key('A'),baseline:null,limit:64000});
                if (scenario === 'recreated rename') await rejects(rename,/Original model/);
                else if (scenario === 'recreated delete') await rejects(()=>remove('A',A),/Original model/);
                else {
                    const id = rows.A.creationId;
                    assert.equal(!!id,true);
                    await save({...B},'A',{oldKey:key('A'),originalId:id,newKey:key('B'),baseline:64000,limit:64000});
                    assert.equal(rows.B.creationId,id);
                    const stale = {...rows.B};
                    await remove('B',stale);
                    await save({...B},null,{newKey:key('B'),baseline:null,limit:64000});
                    assert.equal(rows.B.creationId !== id,true);
                    await rejects(()=>remove('B',stale),/Original model/);
                    await rejects(()=>save({...A},'B',{oldKey:key('B'),originalId:id,newKey:key('A'),baseline:64000,limit:64000}),/Original model/);
                    await rejects(()=>save({...stale,effort:'low'}),/Original model/);
                    assert.equal(limits[key('B')],64000);
                    return;
                }
                assert.equal(limits[key('A')],64000);
            } else if (scenario === 'double rename') {
                await rename(); await rejects(rename,/Original model/);
                assert.equal(limits[key('B')],32000);
            } else if (scenario === 'occupied') await rejects(rename,/already in use/);
            else if (scenario === 'changed model') await rejects(rename,/Original model/);
            else if (scenario === 'rollback') {
                await rejects(()=>remove('A',A),/aborted/);
                await rejects(rename,/aborted/);
            } else {
                if (!legacy) {
                    await remove('A',A);
                    assert.equal(limits[key('A')],undefined);
                    assert.equal(modelContextLimits[key('A')],undefined);
                    assert.equal(apiProviders.length,0);
                }
                const limit = scenario.endsWith('explicit') ? 64000 : null;
                const add = ()=>save(A,null,{newKey:key('A'),baseline:null,limit});
                await add();
                if (scenario === 'competing add') await rejects(add,/already in use/);
                assert.equal(limits[key('A')],limit || undefined);
                assert.equal(modelContextLimits[key('A')],limit || undefined);
            }
            assert.equal(limits[sibling],9000);
            assert.equal(modelContextLimits[sibling],9000);
        });
    }
});
