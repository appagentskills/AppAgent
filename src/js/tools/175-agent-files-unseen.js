// ─── Agent Files flag indicators (page only; not in the SW bundle) ───
// A file in the built-in Agent Files folder is flagged only when the agent wrote
// it with local_folder flag:true (store: tools/170-local-folders.js lfUpdateFlags,
// which also removes flags older than 30 days). The flag is cleared when the user
// previews the file (sdocPreviewFile), uploads over it (sdocUploadToSource) or it is
// deleted (lfDeleteEntry). Indicators: bold row + dot in the listing, a dot on the
// Agent Files rail item, and a dot on the sidebar Documents button.
var afUnseenState = { unseen: {}, timer: null, sig: '' };

// Pure: any flagged path at or under dir ('' = whole folder).
function afUnseenUnder(unseen, dir) {
    var pre = dir ? String(dir).replace(/\/+$/, '') + '/' : '';
    return Object.keys(unseen || {}).some(function(p) { return !pre || p.indexOf(pre) === 0; });
}
function afIsPathUnseen(path) { return !!afUnseenState.unseen[path]; }
function afHasUnseen(dir) { return afUnseenUnder(afUnseenState.unseen, dir || ''); }

function _afApply(p) {
    return Promise.resolve(p).then(function(flags) { afUnseenState.unseen = flags || {}; afRenderIndicators(); }, function() {});
}
// Re-read the stored flags (expired ones are removed from storage) and repaint.
function afRefreshUnseen() {
    return typeof lfUpdateFlags === 'function' ? _afApply(lfUpdateFlags()) : Promise.resolve();
}
function afScheduleRefresh(ms) {
    if (afUnseenState.timer) clearTimeout(afUnseenState.timer);
    afUnseenState.timer = setTimeout(function() { afUnseenState.timer = null; afRefreshUnseen(); }, ms == null ? 400 : ms);
}
// The user viewed (or uploaded) this file: clear its flag.
function afMarkSeen(path) {
    return path && typeof lfUnflag === 'function' ? _afApply(lfUnflag(path)) : Promise.resolve();
}
// Sidebar Documents dot + (when Documents is open) rail / rows. Repaints only on change.
function afRenderIndicators() {
    if (typeof document === 'undefined') return;
    var keys = Object.keys(afUnseenState.unseen).sort(), has = keys.length > 0;
    var btn = document.getElementById('documents-btn');
    if (btn) {
        var dot = btn.querySelector('.af-unseen-dot');
        if (!dot && has) {
            dot = document.createElement('span');
            dot.className = 'af-unseen-dot';
            dot.setAttribute('aria-hidden', 'true');
            btn.appendChild(dot);
        }
        if (dot) dot.style.display = has ? '' : 'none';
        btn.classList.toggle('af-has-unseen', has);
        var lbl = (typeof t === 'function' ? t('new') : 'new') + ': ' + (typeof LOCAL_FOLDER_VIRTUAL_LABEL !== 'undefined' ? LOCAL_FOLDER_VIRTUAL_LABEL : 'Agent Files');
        if (has) btn.setAttribute('aria-description', lbl); else btn.removeAttribute('aria-description');
    }
    var sig = keys.join('\n');
    if (sig === afUnseenState.sig) return;
    afUnseenState.sig = sig;
    if (typeof currentView !== 'undefined' && currentView === 'documents') {
        if (typeof sdocRenderSourcesStrip === 'function') sdocRenderSourcesStrip();
        if (typeof renderDocumentsPageItems === 'function') renderDocumentsPageItems();
    }
}

// AgentEvents lives in the app tier (loaded after tools), so subscribe on DOMContentLoaded.
function afInitUnseen() {
    // Seen marks of the former "every new file is unseen" rule.
    try { appStorage.removeItem('agentFilesSeen'); } catch (e) {}
    // Expiry also runs in a panel that stays open.
    if (typeof AgentEvents !== 'undefined' && AgentEvents && typeof AgentEvents.on === 'function') {
        AgentEvents.on('runFinished', function() { afScheduleRefresh(800); });
    }
    // The worker flagged a file, or another panel cleared one.
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
        chrome.storage.onChanged.addListener(function(ch, area) {
            if (area === 'local' && ch && typeof LF_FLAGS_KEY !== 'undefined' && ch[LF_FLAGS_KEY]) afScheduleRefresh(0);
        });
    }
    afScheduleRefresh(1500);
}
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('DOMContentLoaded', afInitUnseen);
}
