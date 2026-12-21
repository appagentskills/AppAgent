// IndexedDB for all app data (much larger capacity than localStorage)
// Use prefix for iframe isolation (separate database for iframe vs standalone)
var dbName = STORAGE_PREFIX + 'AppAgentDB';
// Bumped to 13 for the content-addressed `workspace_blobs` store: file
// content is stored ONCE per git SHA and workspace_files rows become
// lightweight refs (path, sha, flags) + dirty overlay content only.
// v13 also runs an eager row migration inside the versionchange
// transaction (see onupgradeneeded).
// Bumped to 15 for the `pending_wakes` store: durable sub-agent parent
// wakes (WAKE-DUR — see core/097-sub-agent-registry.js). Volatile
// pendingInjectionsByChatId entries died with the MV3 service worker,
// stalling parents waiting on sub reports until the user typed.
// Bumped to 16 for the `chat_payloads` store (PAYLOAD-STORE): inline
// base64 file/screenshot payloads move OUT of chats records into
// immutable per-id blob rows, so per-tool-boundary chat saves stop
// rewriting every payload. The upgrade itself only creates the store —
// row migration is LAZY, at save time (see the note in onupgradeneeded:
// an eager in-upgrade migration crashed the browser on large stores).
// v17: canonical widget identities and append-only revisions.
// v18 was used by reverted PR #938; v19 is the current version with the v17 store layout (no migration needed).
var dbVersion = 19;
var widgetStoreName = 'widgets';
var workspaceMetaStoreName = 'workspace_meta';
var workspaceFilesStoreName = 'workspace_files';
// Content-addressed blob store: { sha, content }. Shared across all
// workspaces — git blobs are immutable, same sha == same bytes.
var workspaceBlobsStoreName = 'workspace_blobs';
var chatStoreName = 'chats';
var settingsStoreName = 'settings';
var skillsStoreName = 'skills';
var dashboardWidgetsStoreName = 'dashboardWidgets';
var apiProvidersStoreName = 'apiProviders';
var documentsStoreName = 'documents';
var actionStateStoreName = 'action_state';
// agent_runs: per-chat run state for the offscreen runtime. Written
// at every tool boundary by 110-agent-checkpoint.js so a crashed/idle
// offscreen doc can resume by re-entering the loop from the latest
// checkpoint. Key is chatId.
// Schema: { chatId, turn, callNumber, lastEventAt,
//           status: 'running'|'parked'|'finished'|'errored',
//           parkedToolCalls: [{toolCallId, name, input, parkedAt}, ...] }
// NOTE: records deliberately carry NO transcript. Legacy records also
// held messagesSnapshot (full chat.messages, inline base64 included) —
// a multi-MB structured-clone write per tool boundary that no reader
// ever consumed (resume re-runs from the chats record; the registry
// reads only cp.status). See 110-agent-checkpoint.js.
var agentRunsStoreName = 'agent_runs';
// sub_agents: persistent per-sub-agent runtime state. Keyed by agent_id.
// Survives page/SW reload so the worker pool can resume orphaned subs and
// `agent_status` can report on every spawned sub. Schema:
//   { agent_id, chat_id, parent_chat_id, parent_agent_id?, name,
//     state: 'running'|'sleeping'|'stopped'|'errored',
//     spawn_args, spawn_handle_id, tool_roster,
//     created_at, last_activity_at, tool_calls_used,
//     last_report?, inbox: [...], pending_handles: [...],
//     auto_report, summary_cap_bytes }
var subAgentsStoreName = 'sub_agents';
// pending_wakes: durable sub-agent parent wakes (WAKE-DUR). Written by
// _wakeParentOnReport / the end-of-run drain when a wake's delivery is
// deferred (queued in the volatile pendingInjectionsByChatId, or a run
// start that can be lost with the SW). Drained user-independently by
// drainPendingWakes (core/097) on the 30s agent-heartbeat alarm
// (background.js). Keyed by the PARENT chatId. Schema:
//   { parentChatId, notices: [{ text|null, sub_id, at }],
//     attempts, lastEventAt }
// A null-text notice is a "run-only" wake: the notice row is already in
// the transcript, only the runAgent start needs to be (re)tried.
var pendingWakesStoreName = 'pending_wakes';
// chat_payloads (PAYLOAD-STORE): durable home of every chat file/screenshot
// payload. Rows are { id, base64, at } keyed by the message's
// file_id/screenshot_id — ids are unique per capture and their content is
// immutable, so a payload is written to disk ONCE, not re-serialized by
// every chat save at every tool boundary (the write amplification behind
// the recurring 30s transaction timeouts). Chats records persist with
// payload-bearing messages stripped and flagged (_b64Evicted on the
// message/screenshot entry, _payloadsEvicted on the record — see
// extractChatPayloadsForPut); hydration back into memory is
// ensureChatPayloads. `at` (write time) is indexed for the boot-time
// orphan sweep (sweepOrphanChatPayloads).
var chatPayloadsStoreName = 'chat_payloads';
var db = null;
// Dedupe concurrent openDatabase() calls: all callers racing while no live
// connection is cached share ONE in-flight open request. Cleared on failure
// (error / blocked timeout) so a later call can retry, and on success (the
// cached `db` takes over as the fast path).
var _dbOpenPromise = null;
// Module ref to the in-flight open watchdog timer so closeDatabase() can
// cancel a pending open before a context teardown (reload / pagehide).
var _dbOpenWatchdogTimer = null;
// SLEEP-WEDGE: watchdog for a SILENTLY hung indexedDB.open() — after a long
// suspend Chrome's IDB backend can wedge such that the open request fires
// NONE of onsuccess/onerror/onblocked. Without an unconditional timer the
// promise above stays pending forever and poisons the realm (every caller
// dedupes onto it). See openDatabase().
var DB_OPEN_WATCHDOG_MS = 15000;
var skills = {};
var EMBEDDED_SKILLS = /*EMBEDDED_SKILLS_START*/[]/*EMBEDDED_SKILLS_END*/;
var currentView = 'chat';
var currentEditingSkill = null;

// Dashboard state
var dashboardWidgets = {}; // { widgetId: { id, title, prompt, html, conversation, width, height, order, createdAt, updatedAt, error, isLoading, isStreaming } }
var currentEditingWidget = null;
var dashboardRefreshing = false;
var activeWidgetStreamingId = null; // Track which widget has active streaming
var pendingWidgetRegeneration = null; // LEGACY single-slot — kept for any external readers; do NOT use in new code.
// B-B2: per-chat map of regeneration intents. Key is the chatId the regen agent
// loop is running in; value is the dashboard widget id whose HTML should be
// replaced when that loop calls html_widget. Two parallel regenerations no
// longer stomp on each other because they live in different chats.
var pendingWidgetRegenerationByChatId = {};
function setPendingWidgetRegeneration(chatId, widgetId) {
    if (!chatId || !widgetId) return;
    pendingWidgetRegenerationByChatId[chatId] = widgetId;
    // Persist intent in the transcript, which crosses page/SW snapshots and reload.
    var targetChat = chats[chatId];
    if (targetChat && targetChat.messages) {
        var request = targetChat.messages.slice().reverse().find(function(m) { return m.role === 'user'; });
        if (request) { request.widgetId = widgetId; request.isWidgetRequest = true; }
    }
    pendingWidgetRegeneration = widgetId; // mirror legacy global for any external readers
}
function consumePendingWidgetRegeneration(chatId) {
    if (!chatId) return null;
    var widgetId = pendingWidgetRegenerationByChatId[chatId] || null;
    if (widgetId) {
        delete pendingWidgetRegenerationByChatId[chatId];
        // Only clear the legacy global if it still points at the entry we consumed,
        // otherwise we'd clobber a different concurrent regen's mirror.
        if (pendingWidgetRegeneration === widgetId) pendingWidgetRegeneration = null;
    }
    return widgetId;
}
function clearPendingWidgetRegeneration(chatId) {
    if (!chatId) return;
    delete pendingWidgetRegenerationByChatId[chatId];
}
var widgetDragState = null; // { widgetId, startX, startY, dragType: 'move'|'resize', startWidth, startHeight }
var expandedWidgetId = null; // Track expanded widget

// Grid-based positioning state
var gridState = {
    columns: 12,
    rowHeight: 50,
    gap: 16,
    occupancy: {},           // Sparse grid: "row,col" -> widgetId (for new widget placement)
    draggedWidgetId: null,
    dragOffset: null,        // { x, y } offset within widget where drag started
    maxZIndex: 1             // Track highest z-index for bringing widgets to front
};

// RELOAD-DB latch: timestamp of the last closeDatabase() call. closeDatabase
// only runs on teardown paths (reloadExtension 'prepare-reload', page
// pagehide, SW onSuspend), all of which precede an abrupt context teardown.
// While the latch is FRESH (< DB_RELOAD_LATCH_MS) openDatabase() refuses to
// start a new open and an already-in-flight open's onsuccess closes its
// connection instead of caching it — otherwise a racer inside
// _prepareRealmsForReload's ~250ms settle window re-establishes a live
// connection that chrome.runtime.reload() then abandons un-closed,
// re-creating the exact IDB wedge closeDatabase() exists to prevent. The
// latch is time-boxed and cleared by the next openDatabase() call after the
// window, so if the teardown never actually happened (reload aborted,
// bfcache restore) normal reopening self-heals.
var DB_RELOAD_LATCH_MS = 2000;
var _dbClosingForReload = 0;

// SW-IDLE-CLOSE (empty-chat-list root fix): in the SERVICE-WORKER realm the
// cached IDB connection must not outlive active work. A parked tool call (see
// worker/120-tool-routing.js) keeps the SW warm for its whole lifetime; if the
// SW is then abruptly killed or the OS sleeps, an un-closed connection is
// abandoned mid-teardown and Chromium can wedge the origin's IDB backing store
// — the next reload's open() hangs and the app renders an empty chat list until
// a full Chrome restart. onSuspend is best-effort and does NOT fire on OS sleep
// / process kill, so we proactively drop the cached SW connection once it has
// been idle for DB_SW_IDLE_CLOSE_MS. Driven by the 30s heartbeat alarm
// (background.js) — an MV3-durable timer, unlike setTimeout in a SW — plus an
// explicit release on run-park (worker/110-agent-checkpoint.js) and on
// parked-call expiry (worker/120-tool-routing.js). The next
// withStore()/openDatabase() reopens transparently. The PAGE realm keeps its
// connection (pagehide -> closeDatabase covers its teardown); only the SW is
// bounded here. Last-access time is the activity signal: an active run
// checkpoints/saves often enough to stay warm; a parked/idle SW lapses.
var DB_SW_IDLE_CLOSE_MS = 15000;
var _dbLastAccessAt = 0;
// SW realm == no document (the panel page AND the offscreen doc both have a
// document; the service worker does not). Computed once; gates the idle-close so
// it never fights the page's long-lived connection.
var _dbIsWorkerRealm = (typeof document === 'undefined');

// Liveness probe for a cached connection. Chrome can force-close an IDB
// connection at any time (long sessions, IDB backend crash/restart) and the
// dead handle then throws InvalidStateError on EVERY transaction() forever.
// A no-op readonly transaction detects this synchronously; an unused
// transaction just auto-commits empty, so the probe is cheap.
function _isDbConnectionAlive(database) {
    try {
        database.transaction([settingsStoreName], 'readonly');
        return true;
    } catch (e) {
        return false;
    }
}

function openDatabase() {
    // RELOAD-DB latch (see _dbClosingForReload above): while a for-reload
    // close is pending, fail fast instead of opening a doomed connection.
    // Past the window, clear the latch so this (intentional) call reopens
    // normally.
    if (_dbClosingForReload) {
        if (Date.now() - _dbClosingForReload < DB_RELOAD_LATCH_MS) {
            return Promise.reject(new Error('IndexedDB is closed for an imminent extension reload'));
        }
        _dbClosingForReload = 0;
    }
    // Fast path: cached connection — but verify it's still alive so every
    // `await openDatabase()` call site (~60 across the bundles, in three
    // realms: panel page, service worker, offscreen doc) gets a usable
    // handle without needing individual connection-loss retry logic. This
    // is the shared transaction-creation choke point.
    if (db) {
        if (_isDbConnectionAlive(db)) { _dbLastAccessAt = Date.now(); return Promise.resolve(db); }
        try { db.close(); } catch (e) {}
        db = null;
    }
    if (_dbOpenPromise) return _dbOpenPromise;
    // Identity guard: capture the promise created for THIS open attempt so a
    // late-settling old request (e.g. after the onblocked timeout rejected and
    // a retry created a NEW _dbOpenPromise) can't clobber the newer in-flight
    // dedupe promise or cache a stale connection over a live one.
    var myOpenPromise = new Promise(function(resolve, reject) {
        var request = indexedDB.open(dbName, dbVersion);
        var settled = false;
        var blockedTimer = null;
        // SLEEP-WEDGE: unconditional open watchdog, armed at request creation
        // (the onblocked timer below only covers ANNOUNCED blocks — a
        // post-suspend wedged backend fires no event at all). On expiry:
        // identity-guarded clear of the dedupe slot + reject, so the NEXT
        // caller retries a fresh open instead of sharing a dead promise
        // forever. If the open later succeeds anyway, onsuccess still caches
        // the connection for the next caller.
        var openWatchdogTimer = _dbOpenWatchdogTimer = setTimeout(function() {
            openWatchdogTimer = null;
            if (settled) return;
            console.warn('[indexeddb] open of ' + dbName + ' hung for ' + DB_OPEN_WATCHDOG_MS + 'ms with no success/error/blocked event — rejecting so callers can retry');
            if (_dbOpenPromise === myOpenPromise) _dbOpenPromise = null; // let a later call retry
            settle(reject, new Error('IndexedDB open timed out after ' + DB_OPEN_WATCHDOG_MS + 'ms — storage backend may be wedged. Try restarting Chrome if this persists.'));
        }, DB_OPEN_WATCHDOG_MS);
        function settle(fn, arg) {
            if (settled) return;
            settled = true;
            if (blockedTimer) { clearTimeout(blockedTimer); blockedTimer = null; }
            if (openWatchdogTimer) { clearTimeout(openWatchdogTimer); openWatchdogTimer = null; }
            _dbOpenWatchdogTimer = null;
            fn(arg);
        }
        request.onerror = function() {
            if (_dbOpenPromise === myOpenPromise) _dbOpenPromise = null; // let a later call retry
            settle(reject, request.error);
        };
        // Another connection (old realm/tab) still holds an older version and
        // hasn't closed. Without this handler the open request stays pending
        // FOREVER and wedges init (core/120-init.js awaits the first load).
        // Warn, give the other side 10s to comply (our own onversionchange
        // handler below closes promptly), then reject so callers fail visibly
        // instead of hanging. If the open later succeeds anyway, onsuccess
        // still caches the connection for the next caller.
        request.onblocked = function() {
            console.warn('[indexeddb] open of ' + dbName + ' is blocked by another connection holding an older version — waiting up to 10s');
            if (blockedTimer) return;
            blockedTimer = setTimeout(function() {
                if (_dbOpenPromise === myOpenPromise) _dbOpenPromise = null; // let a later call retry
                settle(reject, new Error('IndexedDB open blocked by another connection that did not close. Close other extension views or restart Chrome.'));
            }, 10000);
        };
        request.onsuccess = function() {
            var result = request.result;
            // RELOAD-DB latch: closeDatabase() ran while THIS open was in
            // flight — the realm is about to be torn down. Close the fresh
            // connection instead of caching it (caching would re-create the
            // abandoned-connection wedge the close was preventing) and reject
            // so racing callers fail fast. settle() clears the watchdog and
            // blocked timers, so nothing leaks.
            if (_dbClosingForReload) {
                try { result.close(); } catch (e) {}
                if (_dbOpenPromise === myOpenPromise) _dbOpenPromise = null;
                settle(reject, new Error('IndexedDB open abandoned: closed for an imminent extension reload'));
                return;
            }
            // Stale attempt: a newer open superseded us (our blocked-timeout
            // rejection already cleared _dbOpenPromise and a retry replaced
            // it) AND a different live connection is already cached. Close
            // our connection instead of caching over the live one.
            if (_dbOpenPromise !== myOpenPromise && db && db !== result) {
                try { result.close(); } catch (e) {}
                settle(resolve, result);
                return;
            }
            // Lifecycle: the browser force-closed this connection (storage
            // pressure, IDB backend crash). Drop the cache so the NEXT
            // openDatabase() reopens instead of handing out a dead handle
            // (which would throw InvalidStateError in this realm forever,
            // until a full Chrome restart).
            result.onclose = function() {
                console.warn('[indexeddb] connection to ' + dbName + ' was closed by the browser — will reopen on next access');
                if (db === result) db = null;
            };
            // Lifecycle: another realm is opening with a NEWER version and
            // needs us to close. Comply immediately (so its open is not
            // blocked) and drop the cache so we reopen at the new version.
            result.onversionchange = function() {
                console.warn('[indexeddb] versionchange on ' + dbName + ' — closing this connection so the upgrade can proceed');
                try { result.close(); } catch (e) {}
                if (db === result) db = null;
            };
            db = result;
            _dbLastAccessAt = Date.now(); // SW-IDLE-CLOSE activity stamp
            if (_dbOpenPromise === myOpenPromise) _dbOpenPromise = null;
            settle(resolve, result);
        };
        request.onupgradeneeded = function(e) {
            var database = e.target.result;
            if (!database.objectStoreNames.contains(chatStoreName)) {
                database.createObjectStore(chatStoreName, { keyPath: 'id' });
            }
            if (!database.objectStoreNames.contains(settingsStoreName)) {
                database.createObjectStore(settingsStoreName, { keyPath: 'key' });
            }
            if (!database.objectStoreNames.contains(skillsStoreName)) {
                database.createObjectStore(skillsStoreName, { keyPath: 'id' });
            }
            if (!database.objectStoreNames.contains(skillAssetsStoreName)) {
                database.createObjectStore(skillAssetsStoreName, { keyPath: 'id' });
            }
            if (!database.objectStoreNames.contains(widgetStoreName)) {
                database.createObjectStore(widgetStoreName, { keyPath: 'id' });
            }
            if (!database.objectStoreNames.contains(dashboardWidgetsStoreName)) {
                database.createObjectStore(dashboardWidgetsStoreName, { keyPath: 'id' });
            }
            if (!database.objectStoreNames.contains(apiProvidersStoreName)) {
                database.createObjectStore(apiProvidersStoreName, { keyPath: 'name' });
            }
            if (!database.objectStoreNames.contains(workspaceMetaStoreName)) {
                database.createObjectStore(workspaceMetaStoreName, { keyPath: 'repo' });
            }
            if (!database.objectStoreNames.contains(workspaceFilesStoreName)) {
                var wsStore = database.createObjectStore(workspaceFilesStoreName, { keyPath: 'id' });
                wsStore.createIndex('repo', 'repo', { unique: false });
                wsStore.createIndex('repo_path', ['repo', 'path'], { unique: true });
            }
            if (!database.objectStoreNames.contains(workspaceBlobsStoreName)) {
                database.createObjectStore(workspaceBlobsStoreName, { keyPath: 'sha' });
            }
            // v13 migration: move pristine content out of workspace_files rows
            // into the content-addressed blob store. Runs eagerly inside the
            // versionchange transaction so rows and blobs commit atomically.
            if (e.oldVersion < 13 && database.objectStoreNames.contains(workspaceFilesStoreName)) {
                try {
                    var migrationTx = e.target.transaction || request.transaction;
                    var filesStore = migrationTx.objectStore(workspaceFilesStoreName);
                    var blobStore = migrationTx.objectStore(workspaceBlobsStoreName);
                    // Diagnostics: if the versionchange tx aborts for ANY reason the open
                    // request rejects and the DB stays unusable — surface the cause instead
                    // of a silent brick.
                    migrationTx.onabort = function() { console.error('workspace_blobs v13 migration tx aborted:', migrationTx.error); };
                    // Serialized cursor walk: advance ONLY from each per-row blob put's
                    // callbacks. This (a) lets a single put failure be contained with
                    // preventDefault so it can't abort the whole upgrade and brick the DB,
                    // and (b) defers stripping a row's inline content until its blob is
                    // durably written, so a failed put leaves the row fully intact.
                    filesStore.openCursor().onsuccess = function(ev) {
                        var cursor = ev.target.result;
                        if (!cursor) return; // exhausted — tx auto-commits
                        var row = cursor.value;
                        if (!(row && row.sha && row.original_content != null)) { cursor.continue(); return; }
                        var putReq;
                        try {
                            putReq = blobStore.put({ sha: row.sha, content: row.original_content });
                        } catch (putErr) {
                            // Synchronous throw — leave row inline, keep going.
                            console.error('workspace_blobs v13 put threw (row left inline):', putErr);
                            cursor.continue();
                            return;
                        }
                        putReq.onsuccess = function() {
                            try {
                                delete row.original_content;
                                // Clean rows read their content from the blob;
                                // dirty rows keep their overlay content inline.
                                if (!row.dirty) delete row.content;
                                cursor.update(row);
                            } catch (uErr) { console.error('workspace_blobs v13 row update failed:', uErr); }
                            cursor.continue();
                        };
                        putReq.onerror = function(putEv) {
                            // A single blob write failing (e.g. quota/IO) must NOT abort the
                            // versionchange transaction — preventDefault stops the error from
                            // bubbling to the tx (which would roll back the upgrade and leave
                            // openDatabase permanently rejecting). Leave the row fully inline
                            // (original_content intact); it migrates on a later normal write.
                            if (putEv && typeof putEv.preventDefault === 'function') putEv.preventDefault();
                            console.error('workspace_blobs v13 blob put failed (row left inline):', putReq.error);
                            cursor.continue();
                        };
                    };
                } catch (migErr) { console.error('workspace_blobs v13 migration failed:', migErr); }
            }
            if (!database.objectStoreNames.contains(documentsStoreName)) {
                database.createObjectStore(documentsStoreName, { keyPath: 'id' });
            }
            if (!database.objectStoreNames.contains(actionStateStoreName)) {
                database.createObjectStore(actionStateStoreName, { keyPath: 'actionId' });
            }
            if (!database.objectStoreNames.contains(agentRunsStoreName)) {
                database.createObjectStore(agentRunsStoreName, { keyPath: 'chatId' });
            }
            if (!database.objectStoreNames.contains(subAgentsStoreName)) {
                var saStore = database.createObjectStore(subAgentsStoreName, { keyPath: 'agent_id' });
                // Index by parent_chat_id so `agent_status` and the Workers strip
                // can enumerate every sub owned by a given parent chat without
                // scanning the whole store.
                saStore.createIndex('parent_chat_id', 'parent_chat_id', { unique: false });
                saStore.createIndex('state', 'state', { unique: false });
            }
            if (!database.objectStoreNames.contains(pendingWakesStoreName)) {
                database.createObjectStore(pendingWakesStoreName, { keyPath: 'parentChatId' });
            }
            if (!database.objectStoreNames.contains(chatPayloadsStoreName)) {
                var cpStore = database.createObjectStore(chatPayloadsStoreName, { keyPath: 'id' });
                // `at` (write time) drives the orphan sweep's age gate — key
                // cursors on this index never materialize the base64 values.
                cpStore.createIndex('at', 'at', { unique: false });
            }
            // v16 deliberately has NO eager row migration. Moving every chat's
            // payloads inside the single versionchange transaction buffered the
            // whole uncommitted journal (potentially GBs of base64 across all
            // chats) in memory at once and CRASHED the browser on large stores.
            // Migration is lazy instead: legacy records keep their inline
            // base64 (ensureChatPayloads reads it as a fallback source) until
            // the chat is next hydrated and saved — saveChatsToStorage's
            // extractChatPayloadsForPut then moves its payloads into
            // chat_payloads one chat per ordinary transaction. Untouched old
            // chats stay legacy-inline forever, which is harmless: they are
            // payload-evicted in memory, the save guard never re-puts them,
            // and every read path handles both shapes.
        };
    });
    _dbOpenPromise = myOpenPromise;
    return myOpenPromise;
}

// Cleanly close the cached IDB connection and reset all open state. Safe to
// call repeatedly and when nothing was ever opened. Called before a full
// extension reload (reloadExtension -> 'prepare-reload') and on page pagehide
// so a live connection is never abandoned when the context is torn down: an
// un-closed connection killed mid-reload can make Chrome force-close the
// origin's IndexedDB backing store, wedging the DB (open() hangs / throws
// UnknownError) until a full browser restart. Shared into the page + worker
// (SW) bundles via WORKER_SHARED_FILES, so both realms expose it.
function closeDatabase() {
    // Arm the RELOAD-DB latch (see _dbClosingForReload) so an in-flight or
    // freshly-started openDatabase() inside the pre-reload settle window
    // cannot re-establish a live connection the reload would then abandon.
    _dbClosingForReload = Date.now();
    if (_dbOpenWatchdogTimer) {
        try { clearTimeout(_dbOpenWatchdogTimer); } catch (e) {}
        _dbOpenWatchdogTimer = null;
    }
    // Drop the in-flight dedupe promise so the next openDatabase() starts a
    // fresh open instead of handing out a promise for a connection we closed.
    _dbOpenPromise = null;
    if (db) {
        try { db.close(); } catch (e) {}
        db = null;
    }
}

// SW-IDLE-CLOSE soft release: drop the cached connection WITHOUT arming the
// RELOAD-DB latch. closeDatabase() sets _dbClosingForReload, which makes the
// next openDatabase() REJECT for DB_RELOAD_LATCH_MS — correct before a reload,
// but wrong for a routine idle release where the very next access must reopen
// immediately. This is the idle-path twin: close + null the cache so the next
// openDatabase() starts a fresh open, nothing else. Safe with an in-flight
// transaction: IDB's db.close() defers the actual close until pending
// transactions commit; it only blocks NEW ones.
function releaseIdleDbConnection() {
    // Never yank the connection out from under an in-flight open — let that
    // open finish; the next idle check releases the resulting connection.
    if (_dbOpenPromise) return;
    if (db) {
        try { db.close(); } catch (e) {}
        db = null;
    }
}

// Called from the SW heartbeat alarm (background.js, every 30s). Releases the
// cached SW connection once it has been idle >= DB_SW_IDLE_CLOSE_MS. No-op in
// the page realm, when nothing is cached, or while an open is in flight.
function maybeReleaseIdleDbConnection() {
    if (!_dbIsWorkerRealm) return;
    if (!db || _dbOpenPromise) return;
    if (!_dbLastAccessAt || (Date.now() - _dbLastAccessAt) < DB_SW_IDLE_CLOSE_MS) return;
    releaseIdleDbConnection();
}

// True for the DOMException shapes a dead / force-closed connection throws:
// InvalidStateError, or the "database connection is closing" message some
// Chrome versions raise while teardown is in progress.
function _isDbConnectionError(e) {
    if (!e) return false;
    if (e.name === 'InvalidStateError') return true;
    // SLEEP-WEDGE: post-suspend backend failures also surface as UnknownError
    // (internal IDB error), AbortError (our transaction deadline aborts the
    // wedged transaction), or the deadline sentinel itself — all mean "drop
    // this connection and retry on a fresh one".
    if (e.name === 'UnknownError' || e.name === 'AbortError') return true;
    // Deadline sentinel from a WEDGED backend (the liveness probe also failed).
    // Deliberately NOT a bare name==='TimeoutError' check any more: the
    // BUSY-sentinel (_dbTxSlow — backend responsive, transaction just slow /
    // queued behind large writes) also carries name TimeoutError but must NOT
    // trigger the close-reopen-retry path, which would abort a progressing
    // write and re-do it from scratch — a livelock under write congestion.
    if (e._dbTxTimeout) return true;
    return typeof e.message === 'string' && e.message.toLowerCase().indexOf('database connection is closing') !== -1;
}

// Retry-once transaction wrapper for the high-traffic read/write paths
// (settings get/set, chat load/save in page + worker realms). `fn` receives
// a freshly created transaction and returns a value or promise. If the
// transaction fails because the connection died (see _isDbConnectionError)
// — e.g. Chrome force-closed it in the window between openDatabase()'s
// liveness probe and the transaction() call here — the dead connection is
// dropped and `fn` is retried EXACTLY once on a fresh connection. NOTE:
// `_dbOpenPromise` is deliberately NOT cleared here: if one is in flight it
// already refers to a NEW connection attempt (not the dead handle), and
// clearing it would fork duplicate opens. Only pass idempotent bodies (all
// current callers are: get/getAll reads, and diff-saves re-derived from
// in-memory state).
// SLEEP-WEDGE: deadline for a single withStore transaction body. A
// post-suspend wedged backend accepts transaction()/getAll() calls whose
// callbacks then NEVER fire — nothing throws, so without a deadline the
// retry path never engages and the caller awaits forever. For READONLY
// transactions (and for READWRITE ones whose liveness probe also fails —
// see _probeBackendAlive) the deadline turns the silent hang into a
// connection-shaped error (TimeoutError + _dbTxTimeout, see
// _isDbConnectionError) so withStore drops the dead connection, reopens and
// retries once. A READWRITE transaction that blows the deadline while the
// backend still answers the probe is merely CONGESTED: it is left to commit
// in the background and the caller gets a non-connection error instead
// (TimeoutError + _dbTxSlow) — no abort, no retry, no livelock.
var DB_TX_DEADLINE_READ_MS = 15000;
var DB_TX_DEADLINE_WRITE_MS = 30000;

// BUSY-vs-WEDGE probe budget: when a READWRITE transaction blows its deadline,
// a tiny bounded readonly count() on the settings store decides whether the
// backend is actually wedged (probe hangs/errors → abort + connection-shaped
// sentinel → withStore reopens and retries) or merely CONGESTED — queued
// behind other transactions / a slow disk. A congested transaction is left
// running to commit in the background and the caller gets a NON-connection
// error, because the old unconditional abort+reopen+retry rolled back a
// progressing write only to re-issue it from scratch while new writes kept
// arriving: a livelock that kept resurfacing as recurring 30s timeouts on
// [chats]/[agent_runs] no matter how the connection lifecycle was hardened.
var DB_TX_PROBE_TIMEOUT_MS = 5000;
function _probeStoreAlive(database, storeName, cb) {
    var done = false;
    var timer = setTimeout(function() { finish(false); }, DB_TX_PROBE_TIMEOUT_MS);
    function finish(ok) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        cb(ok);
    }
    try {
        var tx = database.transaction([storeName], 'readonly');
        var req = tx.objectStore(storeName).count();
        req.onsuccess = function() { finish(true); };
        req.onerror = function() { finish(false); };
    } catch (e) {
        finish(false);
    }
}
function _probeBackendAlive(database, cb) {
    _probeStoreAlive(database, settingsStoreName, cb);
}

// SCOPE-PROBE: the settings-store probe above answers "is the backend
// process alive?" — it says NOTHING about the stalled transaction's OWN
// store scope, because IDB queues are per-scope. A wedged [chats,
// chat_payloads] scope (zombie transaction from a killed realm — reload
// button, OS sleep, MV3 reap) therefore passed the probe and was classified
// "congestion, not a wedge" FOREVER: no recovery ever engaged and the
// extension froze until a Chrome restart. Track consecutive deadline
// blowouts where the scope itself also refuses to answer a tiny readonly
// probe; two in a row (≥60s of a scope that answers nothing) is treated as
// a wedge → connection-shaped error → withStore drops the connection and
// retries once on a fresh one, which clears connection-tied wedges
// automatically. Streaks reset on ANY completed transaction for the scope,
// so a genuinely long-but-progressing write can never be misclassified
// twice in a row.
var _scopeBlockStreak = {};

function _runTxWithDeadline(database, storeNames, mode, fn, deadlineOverrideMs) {
    return new Promise(function(resolve, reject) {
        // A sync throw here (dead connection) rejects this promise and is
        // classified by _isDbConnectionError in withStore, same as before.
        var tx = database.transaction(storeNames, mode);
        // SCOPE-PROBE: a LATE commit must also reset the wedge streak. When
        // the deadline path abandons a slow readwrite tx (rejectSlow — the tx
        // is left queued, settled=true), its eventual commit was invisible:
        // the fn-path streak reset below sits behind the settled guard, so
        // two slow-but-live saves in a row classified the scope WEDGED and
        // aborted a progressing write. A background commit proves the scope
        // is alive — register OUTSIDE the settled guard.
        try {
            tx.addEventListener('complete', function() {
                _scopeBlockStreak[storeNames.join(',')] = 0;
            });
        } catch (e) { /* defensive — the fn-path reset below still covers the settled case */ }
        // A caller may pass a shorter per-call deadline (withStore opts.deadlineMs)
        // — e.g. the boot chats hydration uses ~6s so first-try + one reopen-retry
        // (~12s) still fits under init's BOOT_HYDRATION_DEADLINE_MS budget.
        var deadlineMs = (deadlineOverrideMs > 0)
            ? deadlineOverrideMs
            : ((mode === 'readwrite') ? DB_TX_DEADLINE_WRITE_MS : DB_TX_DEADLINE_READ_MS);
        var settled = false;
        function rejectWedged() {
            // Best-effort abort — on a truly wedged backend even abort may
            // no-op, but the caller is already unblocked by the rejection.
            try { tx.abort(); } catch (e) {}
            var err = new Error('IndexedDB transaction on [' + storeNames + '] (' + mode + ') timed out after ' + deadlineMs + 'ms');
            err.name = 'TimeoutError';
            err._dbTxTimeout = true;
            reject(err);
        }
        var timer = setTimeout(function() {
            if (settled) return;
            // READONLY keeps the old fast-fail semantics: aborting a read
            // wastes no work, and the boot hydration path budgets on
            // deadline + one retry fitting under its own boot deadline.
            if (mode !== 'readwrite') {
                settled = true;
                rejectWedged();
                return;
            }
            // READWRITE: decide busy-vs-wedged before nuking the transaction.
            var scopeKey = storeNames.join(',');
            function rejectSlow(extra) {
                var slow = new Error('IndexedDB transaction on [' + storeNames + '] (' + mode + ') exceeded ' + deadlineMs + 'ms but the backend is responsive — congestion, not a wedge; the transaction was left to complete in the background' + (extra || ''));
                slow.name = 'TimeoutError';
                slow._dbTxSlow = true;
                reject(slow);
            }
            _probeBackendAlive(database, function(alive) {
                if (settled) return; // tx finished while probing
                if (!alive) { settled = true; rejectWedged(); return; }
                // SCOPE-PROBE: backend alive — but is THIS scope moving?
                // Settings answering while the stalled scope answers nothing
                // is the wedge signature the old classifier could not see.
                var scopeStore = storeNames[0];
                if (scopeStore === settingsStoreName) {
                    // Scope IS the probe store and it just answered — plain
                    // congestion, keep the old semantics.
                    settled = true;
                    _scopeBlockStreak[scopeKey] = 0;
                    rejectSlow();
                    return;
                }
                _probeStoreAlive(database, scopeStore, function(scopeAlive) {
                    if (settled) return; // tx finished while probing
                    settled = true;
                    if (scopeAlive) {
                        // Scope is serving requests — genuinely congested, not
                        // wedged. Do NOT abort — the transaction stays queued
                        // and commits in the background; error deliberately
                        // NOT connection-shaped (no _dbTxTimeout), so withStore
                        // neither drops the connection nor re-issues the write
                        // — see the livelock note on _probeBackendAlive.
                        _scopeBlockStreak[scopeKey] = 0;
                        rejectSlow();
                        return;
                    }
                    var streak = (_scopeBlockStreak[scopeKey] || 0) + 1;
                    _scopeBlockStreak[scopeKey] = streak;
                    if (streak >= 2) {
                        // Two consecutive deadline blowouts with a scope that
                        // answers nothing: treat as WEDGED. Connection-shaped
                        // rejection → withStore closes this connection and
                        // retries ONCE on a fresh one — that alone clears a
                        // connection-tied zombie (killed-realm transaction).
                        // If even the retry stalls, the caller's own backoff
                        // paces the next attempt, so this cannot livelock.
                        _scopeBlockStreak[scopeKey] = 0;
                        console.error('[indexeddb] scope [' + storeNames + '] blocked across ' + streak
                            + ' consecutive deadlines while the backend answers — WEDGED scope; dropping the connection and retrying on a fresh one. If this message repeats, storage is stuck at the browser level: restart Chrome (data on disk is safe).');
                        rejectWedged();
                        return;
                    }
                    console.warn('[indexeddb] scope [' + storeNames + '] did not answer a probe (strike ' + streak
                        + ' of 2) — leaving the transaction queued');
                    rejectSlow(' (scope probe unanswered — strike ' + streak + ' of 2 toward wedge recovery)');
                });
            });
        }, deadlineMs);
        // A readwrite result must wait for the actual commit/abort, not just
        // request success: callers that resolve on request onsuccess would
        // otherwise report "saved" before the commit, and a commit-time abort
        // (quota, constraint, late request error) would be silently lost.
        // Readonly keeps resolving on the body alone (nothing to commit).
        var committed = (mode === 'readwrite') ? new Promise(function(done, fail) {
            tx.addEventListener('complete', function() { done(); });
            tx.addEventListener('abort', function() {
                fail(tx.error || new Error('IndexedDB transaction on [' + storeNames + '] (' + mode + ') aborted before commit'));
            });
        }) : Promise.resolve();
        Promise.all([Promise.resolve().then(function() { return fn(tx); }), committed]).then(function(values) {
            var value = values[0];
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            // SCOPE-PROBE: a completed transaction proves the scope is moving.
            _scopeBlockStreak[storeNames.join(',')] = 0;
            resolve(value);
        }, function(e) {
            // Also swallows the late settlement of a body whose transaction
            // the deadline already aborted (settled guard) — no double-settle,
            // no unhandled rejection.
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(e);
        });
    });
}

async function withStore(storeNames, mode, fn, opts) {
    // opts.deadlineMs (optional): override the per-transaction deadline for
    // BOTH the first attempt and the reopen-retry. Used by the boot chats
    // hydration to keep first-try + retry under the init boot deadline.
    var deadlineOverrideMs = (opts && opts.deadlineMs > 0) ? opts.deadlineMs : 0;
    var database = await openDatabase();
    try {
        return await _runTxWithDeadline(database, storeNames, mode, fn, deadlineOverrideMs);
    } catch (e) {
        if (!_isDbConnectionError(e)) throw e;
        console.warn('[indexeddb] transaction on ' + storeNames + ' hit a dead connection — reopening and retrying once', e);
        try { database.close(); } catch (e2) {}
        if (db === database) db = null;
        database = await openDatabase();
        return await _runTxWithDeadline(database, storeNames, mode, fn, deadlineOverrideMs);
    }
}

// =============================================================
// SLEEP-WEDGE resume probe.
// _isDbConnectionAlive above is a SYNC check of the renderer-side closed
// flag only — after a long suspend the browser-side backend can be wedged
// with the flag unset, so the sync probe passes while every actual request
// hangs forever. This is a REAL round-trip probe: a tiny read with its own
// deadline. On failure/hang it drops the cached connection so the next
// access reopens (itself bounded by the open watchdog). Called on page
// visibilitychange→visible (core/120-init.js) and on the SW 30s heartbeat
// alarm (src/platform/extension/background.js). Single-flight + throttled.
// =============================================================
var DB_RESUME_PROBE_TIMEOUT_MS = 5000;
var DB_RESUME_PROBE_MIN_INTERVAL_MS = 10000;
var _dbResumeProbeInFlight = false;
var _dbResumeProbeLastAt = 0;
function probeDbAfterResume() {
    if (_dbResumeProbeInFlight) return;
    var database = db;
    // Nothing cached: nothing to probe — the next openDatabase() starts a
    // fresh open, bounded by the open watchdog.
    if (!database) return;
    var now = Date.now();
    if (now - _dbResumeProbeLastAt < DB_RESUME_PROBE_MIN_INTERVAL_MS) return;
    _dbResumeProbeLastAt = now;
    _dbResumeProbeInFlight = true;
    var settled = false;
    var timer = null;
    function finish(ok, why, err) {
        if (settled) return;
        settled = true;
        if (timer) { clearTimeout(timer); timer = null; }
        _dbResumeProbeInFlight = false;
        if (ok) return;
        console.warn('[indexeddb] resume probe failed (' + why + ') — dropping cached connection so the next access reopens', err || '');
        try { database.close(); } catch (e) {}
        if (db === database) db = null;
    }
    timer = setTimeout(function() { finish(false, 'timeout after ' + DB_RESUME_PROBE_TIMEOUT_MS + 'ms'); }, DB_RESUME_PROBE_TIMEOUT_MS);
    try {
        var tx = database.transaction([settingsStoreName], 'readonly');
        var req = tx.objectStore(settingsStoreName).count();
        req.onsuccess = function() { finish(true); };
        req.onerror = function() { finish(false, 'request error', req.error); };
    } catch (e) {
        finish(false, 'sync throw', e);
    }
}

// =============================================================
// MEMFIX: chat payload eviction + on-demand rehydration.
//
// Every chat used to stay FULLY hydrated in memory in BOTH realms
// (page + SW), including inline base64 screenshots/PDFs — ~150MB+
// per realm on screenshot-heavy histories. Fix: at load time each
// realm strips base64 payloads from non-recent chats (page keeps the
// newest 8 hydrated — post-PAYLOAD-STORE via an explicit hydration
// pass — the SW strips all; see loadChatsFromStorage in
// ui/070-dashboard-ui.js and worker/115-storage.js) and rehydrates
// on demand via ensureChatPayloads.
//
// PAYLOAD-STORE update: the durable copy of each payload now lives in
// the chat_payloads blob store (see extractChatPayloadsForPut); a chat
// RECORD's inline base64 survives only as a legacy fallback source
// (un-migrated rows, imported backups). The invariants below keep
// their exact shape — they now protect the legacy-inline records and
// keep saves cheap (an evicted chat's record hasn't changed, so
// re-putting it would be pure write amplification).
//
// INVARIANTS:
//   1. A chat with `_payloadsEvicted` is NEVER put back to IDB —
//      both realms' saveChatsToStorage put-loops skip it.
//   2. An evicted chat STAYS in the in-memory `chats` map — the
//      diff-save delete-pass removes IDB keys absent from `chats`,
//      so removing it from the map would delete the record.
//   3. Only messages carrying a file_id/screenshot_id are stripped —
//      anything else keeps its base64 (no id ⇒ no way to rehydrate).
//
// A missed hydration call site can only mean a temporarily missing
// image (self-heals on the next hydration), never data loss.
// =============================================================

// Strip inline base64 payloads from a chat, in place. Returns true if
// anything was stripped. Marks each stripped message/screenshot with
// `_b64Evicted` and the chat with `_payloadsEvicted`.
// MEMFIX-BODY (Fix A): heavy message TEXT fields (tool-result content,
// assistant thinking, tool_calls arguments) longer than this stay evicted
// on cold chats. User/assistant text below the floor is kept so sidebar/
// history search and previews keep working without hydration. The durable
// copy is the chats-store RECORD itself (the _payloadsEvicted put-skip
// guard protects it while the in-memory copy is stripped), so eviction
// needs no new persistence: ensureChatPayloads already fetches the record
// and restores the fields from it.
var CHAT_BODY_EVICT_MIN_CHARS = 512;

function stripChatPayloadsInPlace(chat, evictBodies) {
    if (!chat) return false;
    var stripped = false;
    var newBodyMsgs = null; // COPY-ON-EVICT (PR #805 review, Issue 1): lazily-cloned messages array
    // PR-CHIP (PR-1): tool_call ids of `workspace` push calls seen so far.
    // A push call's arguments (pr_title/branch_name/pr_body) and its result
    // (pr_url + the per-file list, always > the 512-char floor) are the ONLY
    // source getPushedPRsForChat (ui/120-ui-utils.js) and _wsPrChatLookup
    // (ui/040-tools-settings.js) read, and a cold chat is never hydrated for
    // the sidebar roll-up (retired sub-agent chats hold no keep slot) — so
    // evicting those rows silently dropped the chat's PR chip. They stay
    // resident (a few KB per push). Local on purpose: test/sw-chat-load
    // cuts this function's text out and evaluates it standalone.
    var prPushIds = null;
    // WSF-EVICT: tool_call ids of MUTATING `workspace` calls (write/edit/
    // delete/copy/discard). The sidebar Workspace Files section
    // (_wsfScanChat, ui/115-workspace-files-sidebar.js) derives its list from
    // these calls' arguments (action/path/workspace) + their result's
    // success flag. A cold chat — in particular every sub-agent chat, which
    // the parent sidebar rolls up but never hydrates — used to lose both to
    // eviction (edit args and edit results are routinely > 512 chars), so a
    // worker's edited files silently vanished from the parent's sidebar.
    // Evicted rows now keep a tiny stub (_wsArgs on the call, _wsResult on
    // the result). Local on purpose (see prPushIds).
    var wsMutIds = null;
    var WS_MUT_RE = /"action"\s*:\s*"(write|edit|delete|copy|discard)"/;
    if (Array.isArray(chat.messages)) {
        for (var i = 0; i < chat.messages.length; i++) {
            var msg = chat.messages[i];
            // NEVER strip a message lacking file_id/screenshot_id — without an
            // id there is no pointer to rehydrate it from the IDB record.
            if (msg && (msg.file_id || msg.screenshot_id) && msg.base64) {
                delete msg.base64;
                msg._b64Evicted = true;
                stripped = true;
            }
            // MEMFIX-BODY (Fix A): opt-in (page realm only) — evict heavy
            // text bodies. `_bodyEvicted` rides the same lifecycle as
            // `_b64Evicted`: set here under chat._payloadsEvicted (so the
            // put-skip guard keeps the stored record's full copy), cleared
            // by ensureChatPayloads after restoring from the record.
            // COPY-ON-EVICT (PR #805 review, Issue 1): a pending save's
            // extractChatPayloadsForPut record SHARES the messages array and
            // its rows with the live chat (it only clones rows it strips
            // b64/CTR from), and the record's store.put fires LATER in the
            // save transaction (get-then-put). An in-place body strip in that
            // async window would be persisted — permanent loss, since bodies
            // have no blob row (unlike base64/CTR, whose blob puts are queued
            // with the record). NEVER mutate the shared rows: swap a stripped
            // CLONE into a CLONED array; any queued record keeps the original
            // body-intact rows.
            // MEMFIX-RD: rows already _bodyEvicted may still carry un-evicted
            // heavy fields (reasoning_details from a build that never evicted
            // them) — re-enter evicted rows too; the per-field checks below
            // are idempotent no-ops on fields that are already stripped.
            if (evictBodies && msg) {
                var bodyClone = null;
                // SW-EVICT (PR #1093 follow-up): report_to_parent RESULT rows
                // stay resident — _subToolResultOk (core/097) reads them raw
                // for lost-report recovery without hydrating the chat.
                if (msg.role === 'tool' && typeof msg.content === 'string'
                    && msg.content.length > CHAT_BODY_EVICT_MIN_CHARS
                    && msg.name !== 'report_to_parent'
                    && !(prPushIds && msg.tool_call_id && prPushIds[msg.tool_call_id]
                        && msg.content.indexOf('"pr_url"') !== -1)) {
                    bodyClone = bodyClone || Object.assign({}, msg);
                    delete bodyClone.content;
                    // WSF-EVICT: keep the success/created signal the sidebar reads.
                    if (wsMutIds && msg.tool_call_id && wsMutIds[msg.tool_call_id]) {
                        var wsOk = /^\s*\{\s*"success"\s*:\s*true/.test(msg.content);
                        var wsMsg = msg.content.match(/"message"\s*:\s*"((?:Created|Restored)[^"]{0,80})/);
                        bodyClone._wsResult = { success: wsOk, message: wsMsg ? wsMsg[1] : '' };
                    }
                }
                if (typeof msg.thinking === 'string' && msg.thinking.length > CHAT_BODY_EVICT_MIN_CHARS) {
                    bodyClone = bodyClone || Object.assign({}, msg);
                    delete bodyClone.thinking;
                }
                if (Array.isArray(msg.tool_calls)) {
                    for (var bt = 0; bt < msg.tool_calls.length; bt++) {
                        var btc = msg.tool_calls[bt];
                        // SW-EVICT: sub-agent report/progress calls keep their
                        // arguments — _subFindToolCallArgs /
                        // _subBootTranscriptEpisode / _queuePrLinksToParent
                        // (core/097-sub-agent-registry.js) and the tool layer
                        // read them raw, without hydrating the chat first.
                        if (btc && btc.function && (btc.function.name === 'report_to_parent'
                            || btc.function.name === 'update_action_state')) continue;
                        // PR-CHIP (PR-1): a workspace push call keeps its
                        // arguments whatever their length, and registers its
                        // id so the matching pr_url result row is kept too.
                        if (btc && btc.id && btc.function && btc.function.name === 'workspace'
                            && typeof btc.function.arguments === 'string'
                            && /"action"\s*:\s*"push"/.test(btc.function.arguments)) {
                            (prPushIds || (prPushIds = {}))[btc.id] = true;
                            continue;
                        }
                        var isWsMut = !!(btc && btc.id && btc.function && btc.function.name === 'workspace'
                            && typeof btc.function.arguments === 'string'
                            && WS_MUT_RE.test(btc.function.arguments));
                        if (isWsMut) (wsMutIds || (wsMutIds = {}))[btc.id] = true;
                        if (btc && btc.function && typeof btc.function.arguments === 'string'
                            && btc.function.arguments.length > CHAT_BODY_EVICT_MIN_CHARS) {
                            // Keep the array + names (history stats read
                            // tool_calls.length / function.name) — only the
                            // argument payload is dropped. Clone the path
                            // down to `function` so the original row keeps
                            // its arguments for any in-flight put.
                            bodyClone = bodyClone || Object.assign({}, msg);
                            if (bodyClone.tool_calls === msg.tool_calls) bodyClone.tool_calls = msg.tool_calls.slice();
                            bodyClone.tool_calls[bt] = Object.assign({}, btc, {
                                function: Object.assign({}, btc.function, { arguments: '' })
                            });
                            // WSF-EVICT: compact stub of the addressing args.
                            if (isWsMut && !btc._wsArgs) {
                                try {
                                    var wa = JSON.parse(btc.function.arguments);
                                    bodyClone.tool_calls[bt]._wsArgs = { action: wa.action, path: wa.path || null, dest: wa.dest || null, workspace: wa.workspace || null };
                                } catch (e) { /* malformed args — no stub */ }
                            }
                        }
                    }
                }
                // MEMFIX-RD: reasoning_details duplicate the FULL thinking
                // text plus a ~0.6KB signature per block and were never
                // evicted — measured ~100KB residual on one cold 96-message
                // chat. Only API tool-use continuity reads them (the SW's own
                // hydrated copy; the page hydrates on open/run via
                // ensureChatPayloads, which restores them from the record
                // row), so cold page copies never need them in memory.
                if (Array.isArray(msg.reasoning_details) && msg.reasoning_details.length) {
                    bodyClone = bodyClone || Object.assign({}, msg);
                    delete bodyClone.reasoning_details;
                }
                if (bodyClone) {
                    bodyClone._bodyEvicted = true;
                    if (!newBodyMsgs) newBodyMsgs = chat.messages.slice();
                    newBodyMsgs[i] = bodyClone;
                    stripped = true;
                }
            }
        }
        if (newBodyMsgs) chat.messages = newBodyMsgs;
    }
    if (chat.screenshots) {
        var ssIds = Object.keys(chat.screenshots);
        for (var j = 0; j < ssIds.length; j++) {
            var ss = chat.screenshots[ssIds[j]];
            if (ss && ss.base64) {
                delete ss.base64;
                ss._b64Evicted = true;
                stripped = true;
            }
        }
    }
    // MEMFIX-CTR: cached tool results — every >16KB tool result's
    // fullContent rides on the chat object forever (dominant heap cost on
    // cache-heavy histories). Entries are keyed by contentId, so they
    // evict/rehydrate exactly like base64 payloads: blob row in
    // chat_payloads (JSON-stringified), `_fcEvicted` flag on the entry,
    // restored by ensureChatPayloads.
    if (chat.cachedToolResults) {
        var ctrIds = Object.keys(chat.cachedToolResults);
        for (var k = 0; k < ctrIds.length; k++) {
            var ctr = chat.cachedToolResults[ctrIds[k]];
            if (ctr && ctr.fullContent !== undefined) {
                delete ctr.fullContent;
                ctr._fcEvicted = true;
                stripped = true;
            }
        }
    }
    if (stripped) chat._payloadsEvicted = true;
    return stripped;
}

// Recency timestamp used by the page loader to pick the K most recent
// chats to keep hydrated.
function chatPayloadRecencyTs(chat) {
    if (!chat) return 0;
    return Math.max(chat.updatedAt || 0, chat.createdAt || 0, chat.lastViewedAt || 0);
}

// MEMFIX: how many of the most-recent chats the PAGE keeps fully hydrated
// (boot pass in ui/070-dashboard-ui.js loadChatsFromStorage + the runtime
// sweep below). The SW keeps 0 — no UI. Declared here (shared file) so
// both the loader and the sweep call sites agree on one K.
var CHAT_KEEP_HYDRATED = 8;
// Page-only: handle for the periodic cold-chat sweep tick (registered by
// the loader in ui/070-dashboard-ui.js; guards against double-registration
// when a recovery pass re-runs the loader). Unused in the SW bundle.
var _coldSweepTimer = null;

// ═══ MSG-EVICT: whole-message eviction for cold chats (memory round 2) ═══
// Behind CHAT_MESSAGE_EVICTION_ENABLED (ON since C2-final: every `.messages`
// consumer is adapted). When on, a COLD chat whose in-memory messages are
// PROVEN identical to its stored record drops the whole `messages` array:
//   chat._messagesEvicted = true   (no `messages` key at all)
//   chat._msgCount        = stored messages.length
//   chat._payloadsEvicted = true   (so every existing put-skip / rescue path
//                                   applies; a message-less chat is also
//                                   outside both save loops' `desired` set)
// Every chat-level field (title, widgets, displays, timestamps…) stays.
// ensureChatPayloads (below) restores `messages` from the stored row.
// `_messagesEvicted` / `_msgCount` are '_' transients: the put record sheds
// them (stripTransientChatFieldsForPut), and _mergeChatRowForPut keeps the
// stored messages whenever a put record has none (save guard, always on).
var CHAT_MESSAGE_EVICTION_ENABLED = true;

// Message count that works on evicted skeletons (B's usage roll-up, sidebar
// counts): the live array when present, else the count stamped at eviction.
function chatMessageCount(chat) {
    if (!chat) return 0;
    return Array.isArray(chat.messages) ? chat.messages.length : (chat._msgCount || 0);
}

// Durability proof, realm-local: messages ARRAY -> length it had when it was
// known identical to the stored row (read from disk at load / restored by
// ensureChatPayloads / committed by a save). Any append changes the length;
// any replacement (snapshot adoption, copy-on-evict) is a new array without a
// stamp — both refuse eviction until the next proof. Never crosses realms
// (structured clones are new arrays), never persisted.
var _durableChatMsgArrays = (typeof WeakMap === 'function') ? new WeakMap() : null;
function markChatMessagesDurable(chat) {
    if (!_durableChatMsgArrays || !chat || !Array.isArray(chat.messages)) return false;
    _durableChatMsgArrays.set(chat.messages, chat.messages.length);
    return true;
}
function chatMessagesDurable(chat) {
    if (!_durableChatMsgArrays || !chat || !Array.isArray(chat.messages)) return false;
    return _durableChatMsgArrays.get(chat.messages) === chat.messages.length;
}
// C2-store (bug 11): a SAME-LENGTH in-place edit (e.g. a sub_report card
// rewritten in place) keeps the array identity and length, so the proof
// above would still read durable while the edit is unsaved. Callers that
// mutate a message in place clear the proof here; the next committed save
// (or restore) re-marks it, and the sweep cannot evict in between.
function unmarkChatMessagesDurable(chat) {
    if (!_durableChatMsgArrays || !chat || !Array.isArray(chat.messages)) return false;
    return _durableChatMsgArrays.delete(chat.messages);
}

// C2-store: the chat_payloads ids a chat references — message
// file_id/screenshot_id ∪ the ids stamped at message eviction
// (_evictedPayloadRefs) ∪ screenshots keys. Returns NULL when the refs are
// UNKNOWN: a message-less skeleton (evicted flags set) with no stamp. Every
// blob-reaping caller must treat null as "reap nothing" (fail closed).
function chatReferencedPayloadIds(chat) {
    var ids = {};
    if (!chat) return ids;
    var hasMsgs = Array.isArray(chat.messages);
    var stamp = chat._evictedPayloadRefs;
    if (!hasMsgs && (chat._messagesEvicted || chat._payloadsEvicted) && !(stamp && typeof stamp === 'object')) return null;
    if (hasMsgs) {
        for (var i = 0; i < chat.messages.length; i++) {
            var m = chat.messages[i];
            if (!m) continue;
            if (m.file_id) ids[m.file_id] = true;
            if (m.screenshot_id) ids[m.screenshot_id] = true;
        }
    }
    if (stamp && typeof stamp === 'object') Object.keys(stamp).forEach(function(k) { ids[k] = true; });
    if (chat.screenshots) Object.keys(chat.screenshots).forEach(function(k) { ids[k] = true; });
    return ids;
}

// Drop a cold chat's messages IN PLACE. Callers own the proof (durable, cold)
// and, when a pending save may hold `chat` as its put record, pass a shallow
// COPY and swap it into the map (copy-on-evict, as sweepColdChatPayloads
// does). Never evicts with the flag off, a temporary chat (never persisted),
// a chat with unsaved mutations, or an empty one (nothing to restore).
function evictChatMessagesInPlace(chat) {
    if (!CHAT_MESSAGE_EVICTION_ENABLED || !chat) return false;
    if (!Array.isArray(chat.messages) || chat.messages.length === 0) return false;
    if (chat.isTemporary || chat._dirtyWhileEvicted) return false;
    // C2-store A: stamp the blob ids the dropped messages reference, so the
    // orphan sweep / deleteChatRow still see them on the skeleton ('_'
    // transient: shed by stripTransientChatFieldsForPut, never persisted).
    var refs = {};
    for (var ri = 0; ri < chat.messages.length; ri++) {
        var rm = chat.messages[ri];
        if (!rm) continue;
        if (rm.file_id) refs[rm.file_id] = true;
        if (rm.screenshot_id) refs[rm.screenshot_id] = true;
    }
    chat._evictedPayloadRefs = refs;
    chat._msgCount = chat.messages.length;
    delete chat.messages;
    chat._messagesEvicted = true;
    chat._payloadsEvicted = true;
    return true;
}

// Restore an evicted chat's messages from its stored row, in place. Only the
// messages come from disk: in-memory chat-level fields are never regressed.
// When the stored row is NEWER (higher rev) its chat-level fields fill the
// in-memory gaps and its rev is adopted; an in-memory defined value still
// wins (lane fields are SW-arbitrated and may be ahead of disk).
// Returns true when messages were restored.
function _restoreEvictedChatMessages(chat, stored) {
    if (!chat || Array.isArray(chat.messages)) return false;
    if (!stored || !Array.isArray(stored.messages)) return false;
    var sRev = (typeof stored.rev === 'number' && isFinite(stored.rev)) ? stored.rev : null;
    var mRev = (typeof chat.rev === 'number' && isFinite(chat.rev)) ? chat.rev : null;
    if (sRev !== null && (mRev === null || sRev > mRev)) {
        Object.keys(stored).forEach(function(k) {
            if (k === 'messages' || k.charAt(0) === '_') return;
            if (chat[k] === undefined) chat[k] = stored[k];
        });
        chat.rev = sRev;
    }
    chat.messages = stored.messages;
    delete chat._messagesEvicted;
    delete chat._msgCount;
    delete chat._evictedPayloadRefs;
    markChatMessagesDurable(chat);
    return true;
}

// MEMFIX runtime sweep: the boot-time eviction above runs ONCE per realm,
// so the maps regrow for the realm's whole lifetime — the page adopts full
// hydrated chat snapshots on every SW event (app/045-agent-port-bridge-page.js)
// and the SW hydrates chats at run entry. Re-run the boot eviction against
// cold chats at runtime: NEVER the page's current chat, NEVER a running
// chat (incl. running sub-agent chats) or one inside the finish→hook-rerun
// cleanup window, and keep the newest `keepHydrated` by recency (page
// passes its boot K; the SW passes 0, mirroring its boot strip).
//
// Call sites run POST-COMMIT in both realms' saveChatsToStorage (plus a
// periodic page tick): a just-committed save has made every non-evicted
// chat's record + payload blobs durable, so the strip only drops bytes
// ensureChatPayloads can bring back. Chats already `_payloadsEvicted` are
// skipped — their put-skip guard keeps protecting whatever state they hold.
// MEMFIX-RD pre-scan: does this chat hold anything the BODIES leg could
// still evict? Lets the sweep re-examine chats already flagged
// _payloadsEvicted (a full-body SW snapshot adopted by the page carries the
// flag riding along; rows evicted by older builds still hold
// reasoning_details) without paying the copy-on-evict clone for the
// nothing-left-to-strip majority every tick. Mirrors the field predicates
// in stripChatPayloadsInPlace's bodies leg exactly.
function chatHasEvictableBodies(chat) {
    if (!chat || !Array.isArray(chat.messages)) return false;
    var prPushIds = null; // PR-CHIP (PR-1): same push-row exemption as the strip
    for (var i = 0; i < chat.messages.length; i++) {
        var m = chat.messages[i];
        if (!m) continue;
        if (m.role === 'tool' && typeof m.content === 'string'
            && m.content.length > CHAT_BODY_EVICT_MIN_CHARS
            && m.name !== 'report_to_parent' // SW-EVICT: same exemption as the strip
            && !(prPushIds && m.tool_call_id && prPushIds[m.tool_call_id]
                && m.content.indexOf('"pr_url"') !== -1)) return true;
        if (typeof m.thinking === 'string' && m.thinking.length > CHAT_BODY_EVICT_MIN_CHARS) return true;
        if (Array.isArray(m.reasoning_details) && m.reasoning_details.length) return true;
        if (Array.isArray(m.tool_calls)) {
            for (var t = 0; t < m.tool_calls.length; t++) {
                var tc = m.tool_calls[t];
                // SW-EVICT: same report_to_parent / update_action_state
                // exemption as the strip.
                if (tc && tc.function && (tc.function.name === 'report_to_parent'
                    || tc.function.name === 'update_action_state')) continue;
                if (tc && tc.id && tc.function && tc.function.name === 'workspace'
                    && typeof tc.function.arguments === 'string'
                    && /"action"\s*:\s*"push"/.test(tc.function.arguments)) {
                    (prPushIds || (prPushIds = {}))[tc.id] = true;
                    continue;
                }
                if (tc && tc.function && typeof tc.function.arguments === 'string'
                    && tc.function.arguments.length > CHAT_BODY_EVICT_MIN_CHARS) return true;
            }
        }
    }
    return false;
}

// bodyGuard (optional, SW save path — worker/115-storage.js): called as
// bodyGuard(id, chat) before a BODY eviction; false = the in-memory chat
// may differ from the committed record, so only the b64/CTR leg runs.
// Page callers pass none (unchanged behavior).
function sweepColdChatPayloads(keepHydrated, evictBodies, bodyGuard) {
    if (typeof chats === 'undefined' || !chats) return 0;
    if (typeof _chatsHydrated !== 'undefined' && !_chatsHydrated) return 0;
    var swept = 0;
    try {
        var ids = Object.keys(chats);
        ids.sort(function(a, b) { return chatPayloadRecencyTs(chats[b]) - chatPayloadRecencyTs(chats[a]); });
        // F3 keep-set (aligned with F1's page keep-set): the newest K
        // NON-retired chats keep their payloads. A retired sub-agent row no
        // longer burns a keep slot (it falls through to the eviction guards
        // below), and the current / running / cleanup-window guards still
        // protect those chats whatever their recency rank.
        var kept = 0;
        var keepK = keepHydrated || 0;
        for (var i = 0; i < ids.length; i++) {
            var c = chats[ids[i]];
            if (!c) continue;
            if (kept < keepK && c.retiredSubAgent !== true) { kept++; continue; }
            // MEMFIX-RD guard relax: `_payloadsEvicted` used to settle a chat
            // for good, which made the runtime sweep a permanent no-op for
            // it — but the flag RIDES on full-body chat snapshots the page
            // adopts wholesale from the SW (port-bridge hello / agent-event
            // assigns), and pre-RD builds left reasoning_details behind on
            // rows they evicted, so a flagged chat can still hold heavy
            // bodies the sweep must reclaim. Let the BODIES leg re-examine
            // flagged chats when the cheap pre-scan finds something
            // evictable; the b64/CTR legs stay settled by the flag exactly
            // as before.
            // MSG-EVICT: with the flag on, a chat still holding messages stays
            // a candidate even when already _payloadsEvicted (boot-flagged rows).
            var msgCand = CHAT_MESSAGE_EVICTION_ENABLED && Array.isArray(c.messages) && c.messages.length > 0;
            if (c._payloadsEvicted && !msgCand && (!evictBodies || !chatHasEvictableBodies(c))) continue;
            if (typeof currentChatId !== 'undefined' && ids[i] === currentChatId) continue;
            if (typeof isChatRunning === 'function' && isChatRunning(ids[i])) continue;
            if (typeof _runCleanupGuard !== 'undefined' && _runCleanupGuard[ids[i]]) continue;
            // Hydration in flight (ensureChatPayloads): it restores messages,
            // marks them durable, then awaits a second IDB tx — a sweep in that
            // gap would re-evict the chat and hand the caller a skeleton.
            if (typeof _chatHydrationPromises !== 'undefined' && _chatHydrationPromises
                && _chatHydrationPromises[ids[i]]) continue;
            // Queued sub-agent chat op (core/097 _subWithChat): between its
            // hydrate settling and the queued fn(live) running, a sweep would
            // swap chats[id] and fn would write to a detached object.
            if (typeof _subChatOpQueue !== 'undefined' && _subChatOpQueue
                && _subChatOpQueue[ids[i]]) continue;
            // Temporary chats never persist — stripping would lose payloads.
            // Worker-only: both copy-on-evict paths replace the dispatch target.
            if (typeof _privateHookPins !== 'undefined' && _privateHookPins.has(c)) continue;
            if (c.isTemporary) continue;
            // MEMFIX-BODY dirty guard: a chat mutated while evicted is waiting
            // for the _rescueDirtyEvictedChat save — never strip MORE from it.
            if (c._dirtyWhileEvicted) continue;
            // SW-EVICT: chats with parked tool calls (worker/120-tool-routing.js)
            // are read raw by the routing layer — never strip them.
            if (typeof parkedToolCallsByChatId !== 'undefined' && parkedToolCallsByChatId
                && parkedToolCallsByChatId[ids[i]] && parkedToolCallsByChatId[ids[i]].length) continue;
            // C2-final: the bodyGuard verdict for THIS chat, asked at most once
            // per sweep (msg leg and bodies leg share it; null = not asked).
            var guardVerdict = null;
            if (msgCand) {
                // MSG-EVICT: whole-message leg. Needs PROOF the in-memory
                // messages equal the stored row: this realm's durability
                // stamp (disk read / restore / commit) or, in the SW, the
                // save's committed-shape bodyGuard. No proof = no eviction.
                var proven = chatMessagesDurable(c);
                if (!proven && typeof bodyGuard === 'function') {
                    try { guardVerdict = bodyGuard(ids[i], c) === true; } catch (eMg) { guardVerdict = false; }
                    proven = guardVerdict;
                }
                if (proven) {
                    // COPY-ON-EVICT (chat level): a pending save may hold `c`
                    // itself as its put record — never delete its messages.
                    var mCopy = Object.assign({}, c);
                    if (evictChatMessagesInPlace(mCopy)) {
                        // Screenshots + cached tool results (chat level) go
                        // too; the message rows left with the array.
                        try { stripChatPayloadsInPlace(mCopy); } catch (eMs) {}
                        chats[ids[i]] = mCopy;
                        swept++;
                        continue;
                    }
                }
                if (c._payloadsEvicted && (!evictBodies || !chatHasEvictableBodies(c))) continue;
            }
            var bodiesOk = !!evictBodies;
            if (bodiesOk && typeof bodyGuard === 'function') {
                if (guardVerdict !== null) bodiesOk = guardVerdict;
                else { try { bodiesOk = bodyGuard(ids[i], c) === true; } catch (eG) { bodiesOk = false; } }
            }
            if (evictBodies && !bodiesOk) {
                // Guard refused: fall back to the b64/CTR leg only (the
                // pre-SW-EVICT behavior of this call site).
                if (!c._payloadsEvicted && stripChatPayloadsInPlace(c)) swept++;
                continue;
            }
            if (evictBodies) {
                // COPY-ON-EVICT, chat level (PR #805 review, Issue 1): a
                // pending save may hold THIS very object as its put record —
                // extractChatPayloadsForPut returns the chat itself when no
                // row needed cloning (pure-text chat) — and the record put
                // fires later in the save tx (get-then-put). Strip a shallow
                // copy (sliced messages array; the strip's own row-level
                // copy-on-evict never mutates shared rows) and swap it into
                // the map: the save's captured reference keeps the original
                // body-intact object. Cold/non-running only, so no live
                // stream or view holds the old reference.
                var cCopy = Object.assign({}, c);
                if (Array.isArray(c.messages)) cCopy.messages = c.messages.slice();
                if (stripChatPayloadsInPlace(cCopy, true)) {
                    chats[ids[i]] = cCopy;
                    swept++;
                }
            } else {
                if (stripChatPayloadsInPlace(c)) swept++;
            }
        }
    } catch (e) { console.warn('[indexeddb] cold-chat payload sweep failed', e); }
    return swept;
}

// =============================================================
// PAYLOAD-STORE persistence helpers (used by BOTH realms'
// saveChatsToStorage — worker/115-storage.js and ui/070-dashboard-ui.js).
//
// Chats records are persisted with every identifiable base64 payload
// stripped out; the payload bytes live once, immutably, in chat_payloads.
// Records carry the same flags the MEMFIX in-memory eviction uses
// (_b64Evicted per message/screenshot entry, _payloadsEvicted on the
// record), so a loaded record is indistinguishable from an evicted chat
// and hydrates through the one existing path: ensureChatPayloads.
// =============================================================

// Session cache of blob ids known durable in chat_payloads, so a hydrated
// chat's unchanged payloads are not re-put on every save. REBUILT from
// getAllKeys inside every save transaction (primeChatPayloadIdCache): a
// once-per-realm prime went stale when the SW's orphan sweep deleted rows
// after another realm had primed — that realm then skipped the blob puts
// for a re-imported chat against rows that no longer existed, committing
// a payload-stripped record with no payloads (silent loss). Extended only
// on transaction COMMIT (see queueChatPayloadPuts).
var _persistedPayloadIds = {};

// ═══ TRANSIENT-FLAG STRIP (put-time) ═════════════════════════════════
// CONVENTION (inverted from "strip a known list"): a '_'-prefixed
// TOP-LEVEL chat-row field is a runtime TRANSIENT by default — session
// working state a realm stamps on the live object (heal guards like
// _stubHealAttempted, hook retry counters like _titleHookTries /
// _tldrHookTries / _linksHookTries / _caveatHookTries /
// _progressHookTries, context gauges _ctxTokens / _ctxSubAgentNudgedAt,
// the eviction rescue mark _dirtyWhileEvicted). Every chat-row put
// strips ALL '_'-prefixed top-level keys EXCEPT this explicit
// allowlist, so a new working flag can never silently become durable
// schema. Add a field here ONLY when its absence after reload breaks
// behavior — and document why. NESTED flags are untouched (this strips
// the chat-row TOP LEVEL only): message/screenshot _b64Evicted,
// cachedToolResults _fcEvicted and displays-entry _toggledAt stay in
// the record by design.
var PERSISTED_CHAT_UNDERSCORE_FIELDS = {
    // Rides the persisted record so a loaded row is indistinguishable
    // from an evicted chat and hydrates via ensureChatPayloads (see the
    // PAYLOAD-STORE header above; extractChatPayloadsForPut sets it).
    _payloadsEvicted: 1,
    // Chat-meta lane flags (CHAT_META_FLAG_FIELDS, core/030-config.js):
    // SW-arbitrated, deliberately persisted + rebroadcast. _lastApiError
    // keeps an unfocused errored chat recoverable across reloads
    // (ui/050-history-view.js retry banner, jobs-dropdown error rows);
    // _jobsHidden keeps a user-dismissed row out of the jobs dropdown.
    _jobsHidden: 1,
    _lastApiError: 1,
    // Page-put persisted reveal flag (tools/120-actions.js): a background
    // chat the user opened must stay visible in history/search after a
    // reload — the isBackground && !_revealed filters (ui/050, ui/180,
    // ui/070) would re-hide it if this were stripped.
    _revealed: 1,
    // Delete tombstone. Tombstones are parked in memory and the save
    // loops' messages.length>0 filter keeps them out of puts today, but
    // the delete authority also honours an ON-DISK stored._deleted
    // (worker/115-storage.js put-drop, core/130 deleteChatRow
    // preconditions) — stripping it from any future put would resurrect
    // a deleted row as a live record.
    _deleted: 1
};

// Return `rec` with every NON-allowlisted '_'-prefixed top-level key
// removed. NEVER mutates `rec` in place (it may BE the live in-memory
// chat object) — claims a shallow copy on the first strip, mirroring
// the put-path preservers/mergers.
function stripTransientChatFieldsForPut(rec) {
    if (!rec) return rec;
    var out = rec;
    var ks = Object.keys(rec);
    for (var i = 0; i < ks.length; i++) {
        var k = ks[i];
        if (k.charAt(0) !== '_') continue;
        if (Object.prototype.hasOwnProperty.call(PERSISTED_CHAT_UNDERSCORE_FIELDS, k)) continue;
        if (out === rec) out = Object.assign({}, rec);
        delete out[k];
    }
    return out;
}

// Build the chats-store record for a chat: a clone with every payload that
// carries a file_id/screenshot_id stripped and flagged, plus the blob rows
// those payloads become. The live in-memory chat is NEVER mutated (clones
// are per-container and per-entry; base64 strings are shared by reference,
// not copied). Payloads without an id keep their base64 inline in the
// record — no id means no blob key and no way to rehydrate (same rule as
// stripChatPayloadsInPlace).
function extractChatPayloadsForPut(chat) {
    var payloads = [];
    var now = Date.now();
    var evicted = !!chat._payloadsEvicted;
    var newMsgs = null;
    if (Array.isArray(chat.messages)) {
        for (var i = 0; i < chat.messages.length; i++) {
            var m = chat.messages[i];
            if (!m) continue;
            var pid = m.file_id || m.screenshot_id;
            if (pid && m.base64) {
                if (!newMsgs) newMsgs = chat.messages.slice();
                var mClone = Object.assign({}, m);
                delete mClone.base64;
                mClone._b64Evicted = true;
                newMsgs[i] = mClone;
                payloads.push({ id: pid, base64: m.base64, at: now });
                evicted = true;
            } else if (m._b64Evicted) {
                // Already-evicted in memory: its blob is durable (or the
                // payload was already lost) — the record just keeps the flag.
                evicted = true;
            }
        }
    }
    var newSs = null;
    if (chat.screenshots) {
        var ssIds = Object.keys(chat.screenshots);
        for (var j = 0; j < ssIds.length; j++) {
            var ss = chat.screenshots[ssIds[j]];
            if (ss && ss.base64) {
                if (!newSs) newSs = Object.assign({}, chat.screenshots);
                var ssClone = Object.assign({}, ss);
                delete ssClone.base64;
                ssClone._b64Evicted = true;
                newSs[ssIds[j]] = ssClone;
                payloads.push({ id: ssIds[j], base64: ss.base64, at: now });
                evicted = true;
            } else if (ss && ss._b64Evicted) {
                evicted = true;
            }
        }
    }
    // MEMFIX-CTR: cached tool result fullContent becomes a blob row too
    // (JSON-stringified — round-trips losslessly because
    // processToolResultForCache already JSON.stringify'd the value once).
    // The record keeps the entry metadata + `_fcEvicted` flag only. An
    // unserializable value keeps its fullContent inline in the record —
    // no blob means no way to rehydrate (same rule as id-less base64).
    var newCtr = null;
    if (chat.cachedToolResults) {
        var ctrIds = Object.keys(chat.cachedToolResults);
        for (var k = 0; k < ctrIds.length; k++) {
            var ce = chat.cachedToolResults[ctrIds[k]];
            if (ce && ce.fullContent !== undefined) {
                var fcStr = null;
                try { fcStr = JSON.stringify(ce.fullContent); } catch (eFc) {}
                if (typeof fcStr !== 'string') continue;
                if (!newCtr) newCtr = Object.assign({}, chat.cachedToolResults);
                var ceClone = Object.assign({}, ce);
                delete ceClone.fullContent;
                ceClone._fcEvicted = true;
                newCtr[ctrIds[k]] = ceClone;
                payloads.push({ id: ctrIds[k], base64: fcStr, at: now });
                evicted = true;
            } else if (ce && ce._fcEvicted) {
                evicted = true;
            }
        }
    }
    var record = chat;
    if (newMsgs || newSs || newCtr || (evicted && !chat._payloadsEvicted)) {
        record = Object.assign({}, chat);
        if (newMsgs) record.messages = newMsgs;
        if (newSs) record.screenshots = newSs;
        if (newCtr) record.cachedToolResults = newCtr;
        if (evicted) record._payloadsEvicted = true;
    }
    // TRANSIENT-FLAG STRIP: this is the choke point BOTH realms' save
    // loops feed their record put from (worker/115-storage.js,
    // ui/070-dashboard-ui.js — including the page's get-error blind-put
    // fallback), so stripping here covers every extract-based put. The
    // helper clones on first strip, never mutating the live chat.
    record = stripTransientChatFieldsForPut(record);
    return { record: record, payloads: payloads };
}

// Per-save refresh of the known-durable blob id cache from the store's
// keys, inside the caller's already-open transaction (which must include
// chat_payloads). Key-only read — never materializes base64. REPLACES the
// cache wholesale so ids whose rows were deleted since the last save (the
// SW's orphan sweep — possibly a different realm) drop out and their
// payloads get re-put instead of silently skipped. Calls cb() exactly
// once, on success or failure.
function primeChatPayloadIdCache(transaction, cb) {
    var req;
    try {
        req = transaction.objectStore(chatPayloadsStoreName).getAllKeys();
    } catch (e) {
        cb();
        return;
    }
    req.onsuccess = function() {
        var keys = req.result || [];
        var fresh = {};
        for (var i = 0; i < keys.length; i++) fresh[keys[i]] = true;
        _persistedPayloadIds = fresh;
        cb();
    };
    req.onerror = function(ev) {
        // Contain: must not abort the save tx. DROP the cache rather than
        // keep trusting it — over-putting is idempotent (same id, same
        // bytes); skipping against a deleted row is silent payload loss.
        if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
        _persistedPayloadIds = {};
        cb();
    };
}

// Queue puts for the blob rows a record extraction produced, skipping ids
// already known durable. Each request settles through `settle` (same
// optimistic semantics as the chat-record puts around it: an error bubbles,
// aborts the tx, and the tx.onabort safety-net resolves the save; the next
// save repairs). Returns the number of requests issued so the caller can
// add them to its pending count BEFORE any can settle. Ids are merged into
// the session cache only on transaction COMMIT — a request-level success
// can still be rolled back by a later abort, and caching a rolled-back id
// would skip the re-put forever (silent payload loss on eviction).
function queueChatPayloadPuts(transaction, payloads, settle) {
    if (!payloads || !payloads.length) return 0;
    var store = transaction.objectStore(chatPayloadsStoreName);
    var txIds = [];
    for (var i = 0; i < payloads.length; i++) {
        var p = payloads[i];
        if (!p || !p.id || !p.base64) continue;
        if (_persistedPayloadIds[p.id]) continue;
        var req = store.put(p);
        req.onsuccess = settle;
        req.onerror = settle;
        txIds.push(p.id);
    }
    if (txIds.length) {
        transaction.addEventListener('complete', function() {
            for (var k = 0; k < txIds.length; k++) _persistedPayloadIds[txIds[k]] = true;
        });
    }
    return txIds.length;
}

// Boot-time orphan sweep: delete chat_payloads rows referenced by NO chat.
// Reference set = every file_id/screenshot_id in every in-memory chat
// (ids survive eviction, so a stripped chat still contributes its refs) —
// which is why this runs only in a realm that has hydrated ALL chats (the
// SW; called from worker/190-entry.js after boot hydration) and is gated on
// _chatsHydrated. The 24h age gate (via the `at` index, key-cursor only —
// values never materialized) protects the cross-realm race where another
// realm commits a record+blob after this realm hydrated its chats map.
var DB_PAYLOAD_GC_MIN_AGE_MS = 24 * 60 * 60 * 1000;
function sweepOrphanChatPayloads() {
    if (typeof _chatsHydrated === 'undefined' || !_chatsHydrated) return Promise.resolve(0);
    if (typeof chats === 'undefined' || !chats) return Promise.resolve(0);
    var referenced = {};
    var unknownRefs = [];
    Object.keys(chats).forEach(function(cid) {
        var c = chats[cid];
        if (!c) return;
        // C2-store D: a message-evicted skeleton has no `messages` — its refs
        // come from the eviction stamp; UNKNOWN refs (null) abort the pass.
        var ids = chatReferencedPayloadIds(c);
        if (ids === null) { unknownRefs.push(cid); return; }
        Object.keys(ids).forEach(function(k) { referenced[k] = true; });
        // MEMFIX-CTR: cached-tool-result blobs are keyed by contentId —
        // count them or the sweep reaps every evicted fullContent after 24h.
        if (c.cachedToolResults) {
            Object.keys(c.cachedToolResults).forEach(function(k) { referenced[k] = true; });
        }
    });
    if (unknownRefs.length) {
        console.warn('[indexeddb] chat_payloads orphan sweep skipped: payload refs unknown for '
            + unknownRefs.length + ' evicted chat(s)', unknownRefs.slice(0, 5));
        return Promise.resolve(0);
    }
    var cutoff = Date.now() - DB_PAYLOAD_GC_MIN_AGE_MS;
    return withStore([chatPayloadsStoreName], 'readwrite', function(transaction) {
        return new Promise(function(resolve) {
            var store = transaction.objectStore(chatPayloadsStoreName);
            var deleted = 0;
            var cursorReq;
            try {
                cursorReq = store.index('at').openKeyCursor(IDBKeyRange.upperBound(cutoff));
            } catch (e) {
                resolve(0);
                return;
            }
            cursorReq.onsuccess = function(ev) {
                var cur = ev.target.result;
                if (!cur) { resolve(deleted); return; }
                if (!referenced[cur.primaryKey]) {
                    try {
                        store.delete(cur.primaryKey);
                        delete _persistedPayloadIds[cur.primaryKey];
                        deleted++;
                    } catch (e2) {}
                }
                cur.continue();
            };
            cursorReq.onerror = function() { resolve(deleted); };
        });
    }).catch(function(e) {
        console.warn('[indexeddb] chat_payloads orphan sweep failed', e);
        return 0;
    });
}

// MEM-BOOT: deferred, idempotent scheduler for boot-time GC passes
// (orphan blob sweep, empty-row GC). Running them right at boot stacked
// their IDB cursors + reference maps on top of the full chats load and the
// resume scan — the startup memory peak. Each named task is scheduled at
// most ONCE per realm lifetime (a second call is a no-op returning false);
// it runs after `delayMs`, then on an idle slot where requestIdleCallback
// exists (page realm). All callers' tasks are already safe to skip: they
// are re-gated on _chatsHydrated and drain on a later boot if the realm
// dies first (MV3 SW idle termination).
var DB_DEFERRED_BOOT_CLEANUP_MS = 20000;
var _deferredBootCleanupScheduled = {};
function scheduleDeferredBootCleanup(name, fn, delayMs) {
    if (typeof fn !== 'function' || _deferredBootCleanupScheduled[name]) return false;
    _deferredBootCleanupScheduled[name] = true;
    var delay = (typeof delayMs === 'number' && delayMs >= 0) ? delayMs : DB_DEFERRED_BOOT_CLEANUP_MS;
    function run() {
        try {
            Promise.resolve(fn()).catch(function(e) {
                console.warn('[indexeddb] deferred boot cleanup "' + name + '" failed', e);
            });
        } catch (e) {
            console.warn('[indexeddb] deferred boot cleanup "' + name + '" failed', e);
        }
    }
    setTimeout(function() {
        if (typeof requestIdleCallback === 'function') {
            try { requestIdleCallback(run, { timeout: 10000 }); return; } catch (eIdle) {}
        }
        run();
    }, delay);
    return true;
}

// ─── Deletion authority for chat rows (RFC addendum §2.3, Invariant D) ───
// A row leaves the `chats` store ONLY when a caller presents a DELETE
// SIGNAL naming that id and a reason, AND the deleting transaction verifies
// a precondition on the record AS IT EXISTS ON DISK, inside that same
// transaction. No pass may infer deletion from absence in an in-memory map:
// neither realm's `chats` map is authoritative over the store, so "I never
// knew about this chat" is indistinguishable from "this chat was deleted" —
// that conflation destroyed real user chats (observed live: store count
// 904 → 900). Saves are upsert-only; absence means nothing.
//
// This lives in core/130-indexeddb.js on purpose: the file is in
// WORKER_SHARED_FILES (build/build.js), so the service-worker bundle and
// the page bundle run ONE implementation of the primitive. The only realm
// difference is blob reaping — see _dbIsWorkerRealm below.
//
// Reasons are a CLOSED SET (RFC addendum §2.2). Adding one means adding a
// precondition here; there is no "no reason" path.
var CHAT_EMPTY_ROW_GC_MIN_AGE_MS = 24 * 60 * 60 * 1000;
// In-memory audit trail of every delete decision (granted AND refused) this
// realm made. Read it from the console / runtime_inspect when a row goes
// missing: it names who deleted what, why, and on what evidence. Not
// persisted (RFC addendum PR5 would persist it and consult it at put time
// to close the stale-put resurrection window — deferred).
var CHAT_DELETE_LEDGER_MAX = 200;
var _chatDeleteLedger = [];
function _recordChatDelete(entry) {
    try {
        _chatDeleteLedger.push(entry);
        if (_chatDeleteLedger.length > CHAT_DELETE_LEDGER_MAX) {
            _chatDeleteLedger.splice(0, _chatDeleteLedger.length - CHAT_DELETE_LEDGER_MAX);
        }
    } catch (e) {}
}
// Operator entry point: dumpChatDeleteLedger() in the page console or the SW
// console prints THIS realm's delete decisions (newest last). Both realms keep
// their own copy — check both when a row goes missing. Bare top-level
// declaration on purpose: this file has zero self./window. exports and is
// concatenated into both bundles (WORKER_SHARED_FILES, build/build.js:172).
function dumpChatDeleteLedger(limit) {
    var n = (limit > 0) ? limit : _chatDeleteLedger.length;
    var rows = _chatDeleteLedger.slice(-n);
    return rows; // the console prints the returned rows
}
// FLUX-4/5 (delete-authority proof): does THIS realm's ledger hold a GRANTED
// user-delete decision for this id? Granted = the entry has no `refused` key
// (see the outcome ledgering at the tail of deleteChatRow — grants record
// {absent, payloadRows, ...}, every failure/refusal records `refused`).
// Deliberately restricted to reason 'user-delete': an 'empty-row' GC grant
// must NOT permanently block re-puts of an id the user later revives by
// typing into a still-open empty chat, and 'subagent-gc' rows keep their
// pre-existing resurrection semantics. User-deleted chat ids are never
// reused (timestamp + random suffix), so a granted entry is a safe terminal
// verdict for the save put-loop (worker/115-storage.js) and the arm-3
// corroboration below.
function _chatDeleteLedgerGranted(chatId) {
    try {
        for (var i = _chatDeleteLedger.length - 1; i >= 0; i--) {
            var e = _chatDeleteLedger[i];
            if (e && e.id === chatId && e.reason === 'user-delete' && e.refused === undefined) return true;
        }
    } catch (e2) {}
    return false;
}
// Evidence digest for the ledger — never keep the caller's pre-delete
// RECORD (a whole transcript) alive in a 200-entry ring buffer.
function _chatDeleteEvidenceDigest(evidence) {
    var d = {};
    if (!evidence) return d;
    ['userInitiated', 'via', 'agentId', 'source', 'hadRecord'].forEach(function(k) {
        if (evidence[k] !== undefined) d[k] = evidence[k];
    });
    return d;
}
function _chatRowIsRunning(chatId) {
    try {
        if (typeof runningChatIds !== 'undefined' && runningChatIds && runningChatIds[chatId]) return true;
    } catch (e) {}
    return false;
}

// reason → precondition(stored, evidence, chatId). Returns null when the
// delete is AUTHORISED, or a short string explaining the REFUSAL (logged +
// ledgered). `stored` is always the record read from disk inside the
// deleting transaction — never an in-memory copy.
var CHAT_ROW_DELETE_PRECONDITIONS = {
    // The user asked for this chat to go. Strongest proof is a persisted
    // `_deleted` tombstone; today tombstones are parked IN MEMORY only
    // (worker/130-port-bridge.js 'update-chat') and the save filters keep
    // them off disk, so there are none on disk yet. Accepted signals, in
    // descending strength:
    //   1. stored._deleted === true         — on-disk tombstone
    //   2. chats[chatId]._deleted === true  — tombstone parked in this realm
    //   3. evidence.userInitiated === true  — a UI delete handler called us
    //      in the same tick (deleteChat, ui/170-chat-management.js, also
    //      hands over the pre-delete record for blob reaping)
    // (3) is memory-derived, but it is a SIGNAL, not an inference: no bulk
    // reconciliation pass can produce it, and it names exactly one id.
    // FLUX-4/5a: (3) no longer authorizes BARE — the arm demands
    // corroboration (pre-delete record/hadRecord, an armed _pendingDeletes
    // retry entry, or a prior granted ledger entry for the id) before
    // honoring the assertion. RFC 4a (_rev) / PR5 (persisted cross-realm
    // ledger) remain the upgrade path to a true on-disk proof.
    'user-delete': function(stored, evidence, chatId) {
        if (stored._deleted === true) return null;
        var mem = null;
        try { mem = (typeof chats !== 'undefined' && chats) ? chats[chatId] : null; } catch (e) {}
        if (mem && mem._deleted === true) return null;
        if (evidence.userInitiated === true) {
            // FLUX-4/5a (delete-authority proof): worker/115-storage.js's
            // deleteChatFromDB asserts userInitiated:true unconditionally,
            // which made this arm "delete any row, no questions asked" for
            // any SW-side caller holding just an id. Corroborate the
            // assertion with evidence this realm can actually check:
            //   • the caller hands over the pre-delete record, or attests it
            //     held one: the page path (deleteChatFromDB in
            //     ui/070-dashboard-ui.js ← deleteChat, ui/170) passes
            //     `record`; the SW tombstone path passes hadRecord:true
            //     derived from the parked tombstone — both prove a concrete
            //     per-id signal, not a bare assertion;
            //   • the SW retry lane is armed for this id (_pendingDeletes,
            //     worker/115-storage.js — set by the 'update-chat' tombstone
            //     branch BEFORE the first delete attempt);
            //   • this realm already ledgered a granted user-delete for the
            //     id (a retry after a partial failure).
            if (evidence.record || evidence.hadRecord === true) return null;
            try {
                if (typeof _pendingDeletes !== 'undefined' && _pendingDeletes && _pendingDeletes[chatId]) return null;
            } catch (ePd) {}
            if (_chatDeleteLedgerGranted(chatId)) return null;
            return 'userInitiated asserted without corroboration (no pre-delete record/hadRecord in evidence, no armed retry-lane entry, no granted ledger entry for this id)';
        }
        return 'no user-delete signal (record on disk is not tombstoned, no tombstone parked in this realm, and the caller did not declare userInitiated)';
    },
    // NO CALLER YET — lands in PR 2 of the RFC addendum staged plan (§4).
    // Sub-agent garbage collection (core/097-sub-agent-registry.js). The
    // authority is the sub_agents record being reclaimed — passed as
    // evidence.agentId — not absence from any chats map. The on-disk record
    // must actually be a background sub-agent chat, and must not be running.
    'subagent-gc': function(stored, evidence, chatId) {
        if (!evidence.agentId) return 'no agentId in evidence — the sub_agents record IS the authority for this reason';
        // TRANSCRIPT-PRESERVE (belt and braces, mirrors 'empty-row' below):
        // sub-agent GC RETIRES rows with messages into plain history chats
        // (_retireOrDeleteSubChatRow, core/097-sub-agent-registry.js) — this
        // reason must never destroy a transcript, even when invoked by a stale
        // or future caller that skipped the retire step.
        if (stored.messages && stored.messages.length > 0) {
            return 'stored record has ' + stored.messages.length + ' message(s) on disk — subagent-gc never deletes transcripts (retire to history instead)';
        }
        if (stored.isBackground !== true) return 'stored record is not a background sub-agent chat (isBackground !== true on disk)';
        if (_chatRowIsRunning(chatId)) return 'chat is currently running';
        return null;
    },
    // Caller: gcEmptyChatRows() below (SW boot, worker/190-entry.js — PR 3).
    // Empty-row GC. Modelled on
    // sweepOrphanChatPayloads: authority = a complete read of the store plus
    // a 24h age floor, so a row another realm just created cannot be reaped
    // out from under it.
    'empty-row': function(stored, evidence, chatId) {
        if (stored.messages && stored.messages.length > 0) {
            return 'stored record has ' + stored.messages.length + ' message(s) on disk';
        }
        // C2-store F: a message-less row carrying the persisted eviction flag
        // is the fingerprint of a skeleton put that bypassed the save guards
        // — not a genuinely empty chat. Never reap it (fail closed).
        if (stored._payloadsEvicted === true) {
            return 'message-less row is flagged _payloadsEvicted (skeleton write fingerprint) — refusing to reap';
        }
        if (_chatRowIsRunning(chatId)) return 'chat is currently running';
        // Recency must consider EVERY chat-meta timestamp this codebase
        // maintains (worker/115-storage.js:122 lists all four): a row the user
        // just VIEWED, or one whose activity stamp moved without an updatedAt
        // write, would otherwise read as arbitrarily old and be reaped.
        // chatPayloadRecencyTs (:869) is the purpose-built helper the payload
        // sweep already uses (updatedAt / createdAt / lastViewedAt); add the two
        // it does not cover.
        var _ts = (typeof chatPayloadRecencyTs === 'function')
            ? chatPayloadRecencyTs(stored)
            : (stored.updatedAt || stored.createdAt || 0);
        var age = Date.now() - Math.max(_ts, stored.lastResponseAt || 0, stored.lastActivityAt || 0);
        if (!(age > CHAT_EMPTY_ROW_GC_MIN_AGE_MS)) {
            return 'empty row is only ' + Math.round(age / 1000) + 's old (24h floor)';
        }
        return null;
    },
    // NO CALLER YET — the wipe still uses store.clear(); present so the set of
    // legitimate deletion signals is complete and reviewable in one place.
    // "Delete all data" (ui/130-data-management.js). The user asked to erase
    // everything; there is nothing to verify. Present for completeness of
    // the closed set — the wipe still uses store.clear().
    'wipe-all': function() { return null; }
};

// THE one EXPLICIT delete primitive. Since PR 3 removed the absence-diff
// delete-pass from both realms (saves are upsert-only), this primitive is the
// ONLY way a row leaves the chats store — except the user-initiated wipe-all
// store.clear() in ui/130-data-management.js.
// Never throws, never rejects: resolves true when
// the row is gone (including "was already gone" — idempotent), false on
// refusal, abort or failure.
//   1. open [chats] (page realm: + [chat_payloads] when there are blobs)
//   2. get(chatId) INSIDE that transaction; absent → true
//   3. run the reason's precondition against the on-disk record; refusal →
//      log '[chat-delete] REFUSED …' and return false
//   4. store.delete(chatId) (+ this chat's now-unreferenced blob rows, page
//      realm only, under the hydration gate + survivor-ref subtraction)
//   5. settle on transaction.oncomplete — ABORT = FAILURE (an abort rolls
//      the delete back, so settling it as success reports a row deleted
//      that is still on disk)
//   6. record the decision in _chatDeleteLedger and log it
function deleteChatRow(chatId, reason, evidence) {
    evidence = evidence || {};
    // Every other failure path logs AND ledgers; this used to be the one
    // silent false, i.e. a mystery failure in exactly the debugging scenario
    // the ledger exists for. `evidence` was defaulted on the line above, so the
    // digest call is safe.
    if (!chatId) {
        console.error('[chat-delete] REFUSED delete: no chatId (reason=' + reason + ')');
        _recordChatDelete({ id: chatId || null, reason: reason, evidence: _chatDeleteEvidenceDigest(evidence), at: Date.now(), refused: 'no chatId' });
        return Promise.resolve(false);
    }
    var pre = Object.prototype.hasOwnProperty.call(CHAT_ROW_DELETE_PRECONDITIONS, reason)
        ? CHAT_ROW_DELETE_PRECONDITIONS[reason] : null;
    if (typeof pre !== 'function') {
        console.error('[chat-delete] REFUSED delete ' + chatId + ' reason=' + reason
            + ' because unknown delete reason (closed set: '
            + Object.keys(CHAT_ROW_DELETE_PRECONDITIONS).join(', ') + ')');
        _recordChatDelete({ id: chatId, reason: reason, evidence: _chatDeleteEvidenceDigest(evidence), at: Date.now(), refused: 'unknown reason' });
        return Promise.resolve(false);
    }
    // BLOB REAPING IS PAGE-OWNED. The SW's chats map is run-adopted-only —
    // never a complete view of the store — so that realm can never prove a
    // blob unreferenced; it deletes the chat ROW only and leaves
    // chat_payloads to the page twin and to sweepOrphanChatPayloads.
    var reapBlobs = !_dbIsWorkerRealm;
    var payloadIds = [];
    // NEVER-THROW CONTRACT (header above): this block runs BEFORE withStore, so
    // it is outside the transaction's own error handling — a throw here would
    // reject the returned promise, and the page consumer
    // (ui/170-chat-management.js:1195 `await deleteChatFromDB(...)`) has no
    // try/catch, so it would become an unhandled rejection inside deleteChat.
    // The blob-id computation calls a helper owned by ANOTHER file
    // (_chatPayloadIdsFor, ui/070-dashboard-ui.js:2373) and the contract must
    // not depend on that helper staying defensive.
    try { if (reapBlobs && evidence.record) {
        // chat_payloads rows are keyed by file_id/screenshot_id, never by
        // chat id, and those ids survive payload eviction — so even a
        // stripped record still lists them. Reap only the ids no OTHER
        // surviving in-memory chat references (same reference rule as
        // sweepOrphanChatPayloads, without its 24h age gate: an explicit
        // delete is not a speculative sweep).
        var _mine = (typeof _chatPayloadIdsFor === 'function') ? _chatPayloadIdsFor(evidence.record) : {};
        // C2-store E: union the eviction stamp; a skeleton record whose refs
        // are UNKNOWN reaps nothing (its blobs drain via the orphan sweep).
        var _recRefs = chatReferencedPayloadIds(evidence.record);
        if (_recRefs === null) _mine = {};
        else Object.keys(_recRefs).forEach(function(k) { _mine[k] = true; });
        payloadIds = Object.keys(_mine);
        // HYDRATION GATE — the same precondition sweepOrphanChatPayloads
        // enforces. The "minus every blob a SURVIVING chat still references"
        // subtraction below is only sound when `chats` holds EVERY chat. On a
        // partially-hydrated or degraded map a survivor's reference is
        // invisible, so its blob looks unreferenced and gets deleted out from
        // under a live chat. Defer instead: the boot orphan sweep reaps
        // genuinely unreferenced rows later. The chat ROW delete still runs —
        // deferring blob cleanup must never block the delete the user asked for.
        if (payloadIds.length && !(typeof _chatsHydrated !== 'undefined' && _chatsHydrated === true)) {
            console.warn('[chat-delete] chats map not fully hydrated — deferring '
                + payloadIds.length + ' payload blob row(s) of chat ' + chatId
                + ' to the boot orphan sweep; deleting the chat row only');
            payloadIds = [];
        }
        if (payloadIds.length) {
            var _stillReferenced = {};
            var _refsUnknown = false;
            try {
                Object.keys(chats).forEach(function(cid) {
                    if (cid === chatId || _refsUnknown) return;
                    // C2-store B: explicit checks instead of relying on a
                    // caught TypeError. A null/undefined slot references
                    // nothing (skip it, the other survivors still count);
                    // _chatPayloadIdsFor only sees a real messages array.
                    var _oc = chats[cid];
                    if (_oc === null || _oc === undefined) return;
                    if (typeof _chatPayloadIdsFor === 'function' && Array.isArray(_oc.messages)) {
                        var _other = _chatPayloadIdsFor(_oc);
                        if (_other && typeof _other === 'object') {
                            Object.keys(_other).forEach(function(k) { if (_mine[k]) _stillReferenced[k] = true; });
                        }
                    }
                    // C2-store E: a skeleton survivor protects its stamped
                    // blobs; unknown survivor refs → reap nothing.
                    var _oRefs = chatReferencedPayloadIds(_oc);
                    if (_oRefs === null) { _refsUnknown = true; return; }
                    Object.keys(_oRefs).forEach(function(k) { if (_mine[k]) _stillReferenced[k] = true; });
                });
            } catch (eRef) {
                // Unreadable map → cannot prove anything unreferenced → reap nothing.
                _refsUnknown = true;
            }
            if (_refsUnknown) _stillReferenced = _mine;
            payloadIds = payloadIds.filter(function(pid) { return !_stillReferenced[pid]; });
        }
    }
    } catch (eBlob) {
        // Never break the never-throw contract for a blob-cleanup detail: fall
        // back to a row-only delete and let sweepOrphanChatPayloads reap the
        // blobs.
        console.warn('[chat-delete] payload-id computation failed for chat ' + chatId
            + ' — deleting the chat row only', eBlob);
        payloadIds = [];
    }
    var storeNames = payloadIds.length ? [chatStoreName, chatPayloadsStoreName] : [chatStoreName];
    return withStore(storeNames, 'readwrite', function(transaction) {
        var store = transaction.objectStore(chatStoreName);
        var payloadStore = payloadIds.length ? transaction.objectStore(chatPayloadsStoreName) : null;
        return new Promise(function(_resolve) {
            // Settle EXACTLY once, and never wedge: success settles on COMMIT
            // (transaction.oncomplete), failure on abort. A refusal does no
            // writes, so its transaction also completes — carrying the refusal.
            var _settled = false;
            var outcome = { ok: false, absent: false, refused: null, aborted: false, error: null, reaped: 0, payloadErrors: 0, getFailed: null };
            function settle() { if (_settled) return; _settled = true; _resolve(outcome); }
            transaction.oncomplete = settle;
            transaction.onabort = function() {
                outcome.ok = false;
                outcome.aborted = true;
                outcome.error = transaction.error || null;
                settle();
            };
            var getReq;
            try {
                getReq = store.get(chatId);
            } catch (eGet) {
                outcome.refused = 'store.get threw: ' + ((eGet && eGet.message) || eGet);
                settle();
                return;
            }
            getReq.onerror = function() {
                // Nothing calls preventDefault here, so this aborts the tx and
                // onabort settles — record why so the abort log can name it.
                outcome.getFailed = 'store.get failed';
            };
            getReq.onsuccess = function() {
                var stored = getReq.result;
                // ABSENT ROW = idempotent success — but NOT a reason to skip blob
                // reaping. The base page twin issued store.delete(chatId) AND the
                // payloadStore deletes unconditionally, with no prior get, and the
                // absent path is the COMMON one: deleteChat
                // (ui/170-chat-management.js:1169) tombstones the SW, which deletes
                // the row at worker/130-port-bridge.js:841 BEFORE the page awaits
                // its own delete at :1195, and the 3s retry at :1218 always finds
                // the row already gone. Returning early here would leak that chat's
                // blob rows to the 24h boot sweep on every single user delete.
                if (stored) {
                    var why;
                    try { why = pre(stored, evidence, chatId); }
                    catch (ePre) { why = 'precondition threw: ' + ((ePre && ePre.message) || ePre); }
                    if (why) { outcome.refused = why; return; }
                    store.delete(chatId);
                } else {
                    outcome.absent = true;
                }
                if (payloadStore) {
                    payloadIds.forEach(function(pid) {
                        try {
                            payloadStore.delete(pid);
                            // Drop the known-durable cache entry so a future put
                            // of the same id isn't skipped.
                            if (typeof _persistedPayloadIds !== 'undefined' && _persistedPayloadIds) delete _persistedPayloadIds[pid];
                            outcome.reaped++;
                        } catch (eDel) {
                            // NEVER silent: a leaked blob row must be diagnosable.
                            // (The chat-row delete above is deliberately unwrapped —
                            // a throw there aborts the tx and reports failure.)
                            outcome.payloadErrors++;
                            console.warn('[chat-delete] payload row ' + pid + ' of chat ' + chatId
                                + ' could not be deleted — it will be reaped by the boot orphan sweep', eDel);
                        }
                    });
                }
                outcome.ok = true;
            };
        });
    }).then(function(outcome) {
        var digest = _chatDeleteEvidenceDigest(evidence);
        if (outcome.aborted) {
            var _abortWhy = 'transaction aborted' + (outcome.getFailed ? ' (' + outcome.getFailed + ')' : '');
            console.warn('[chat-delete] delete ABORTED for chat ' + chatId + ' reason=' + reason
                + ' — ' + _abortWhy + ', rolled back: the row is still on disk'
                + (evidence.retryHint ? '; ' + evidence.retryHint : ''), outcome.error || '');
            _recordChatDelete({ id: chatId, reason: reason, evidence: digest, at: Date.now(), refused: _abortWhy });
            return false;
        }
        if (outcome.refused) {
            console.warn('[chat-delete] REFUSED delete ' + chatId + ' reason=' + reason + ' because ' + outcome.refused);
            _recordChatDelete({ id: chatId, reason: reason, evidence: digest, at: Date.now(), refused: outcome.refused });
            return false;
        }
        if (!outcome.ok) {
            // Belt and braces: the transaction committed but no arm claimed
            // success. NEVER report a delete we cannot account for — a future
            // early return inside onsuccess would otherwise resolve true with the
            // row still on disk.
            console.warn('[chat-delete] delete for chat ' + chatId + ' reason=' + reason
                + ' committed without recording an outcome — reporting failure');
            _recordChatDelete({ id: chatId, reason: reason, evidence: digest, at: Date.now(), refused: 'no outcome recorded' });
            return false;
        }
        // Counts come from deletes ACTUALLY issued, never from the pre-computed
        // payloadIds — the ledger is the forensic record of what left the store.
        _recordChatDelete({ id: chatId, reason: reason, evidence: digest, at: Date.now(), absent: outcome.absent, payloadRows: outcome.reaped, payloadErrors: outcome.payloadErrors });
        if (outcome.payloadErrors) {
            console.warn('[chat-delete] deleted chat row ' + chatId + ' reason=' + reason
                + ' but ' + outcome.payloadErrors + ' payload row(s) FAILED to delete');
        }
        return true;
    }).catch(function(e) {
        console.error('[chat-delete] delete FAILED for chat ' + chatId + ' reason=' + reason, e);
        _recordChatDelete({ id: chatId, reason: reason, evidence: _chatDeleteEvidenceDigest(evidence), at: Date.now(), refused: 'threw: ' + ((e && e.message) || e) });
        return false;
    });
}
// Boot-time empty-row GC (RFC addendum §2.5.2, PR 3): reap 0-message chat
// rows via the explicit 'empty-row' signal. Before PR 3 these rows were
// reaped implicitly by the save's absence-diff (the SW hydrates only
// messages.length > 0 rows, so empty rows were "absent from memory" at the
// first save); the diff is gone, so this boot pass is now the ONLY reaper of
// empty rows. Authority = the on-disk record itself: the candidate scan below
// is a cheap PRE-FILTER only — the 'empty-row' precondition re-verifies
// emptiness, the 24h age floor and not-running against the record AS RE-READ
// inside each delete transaction. Runs once per SW boot (worker/190-entry.js,
// beside sweepOrphanChatPayloads), capped per boot so a pathological store
// cannot turn boot into a mass-delete. Expect a one-off count drop at the
// first boot after PR 3 ships (RFC addendum §5) — the delete ledger
// (dumpChatDeleteLedger) names every reaped id, and getEmptyRowGcLastRun()
// reports the last pass's {reaped, candidates, capped}.
//
// F3 (Boot OOM fix): the candidate scan is a KEY-DIFF, never a value
// openCursor()/getAll() over the store (that materialised every transcript
// at boot: the OOM). Candidates = getAllKeys() MINUS the ids held by the
// in-memory `chats` map (the SW loader hydrates only messages.length > 0
// rows, so an empty disk row shows up as ABSENCE from the map), each re-read
// BY KEY in small readonly batches and kept only if it passes today's exact
// 'empty-row' precondition. Gated on _chatsHydrated === true: on a partial
// map the diff is meaningless, so the pass skips with zero IDB reads and the
// rows drain on a later boot.
var CHAT_EMPTY_ROW_GC_MAX_PER_BOOT = 200;
var CHAT_EMPTY_ROW_GC_READ_BATCH = 25;
// Outcome of the last pass that reached phase 2 (null until one does).
var _emptyRowGcLastRun = null;
function getEmptyRowGcLastRun() { return _emptyRowGcLastRun; }
function gcEmptyChatRows() {
    if (typeof deleteChatRow !== 'function') return Promise.resolve(0);
    // Unhydrated map: skip; the rows drain on a later boot.
    if (!(typeof _chatsHydrated !== 'undefined' && _chatsHydrated === true)) return Promise.resolve(0);
    if (typeof chats === 'undefined' || !chats) return Promise.resolve(0);
    // Phase 1a (readonly, KEYS ONLY).
    return withStore([chatStoreName], 'readonly', function(transaction) {
        return new Promise(function(resolve) {
            var keysReq;
            try { keysReq = transaction.objectStore(chatStoreName).getAllKeys(); }
            catch (e) { resolve([]); return; }
            keysReq.onsuccess = function() { resolve(keysReq.result || []); };
            keysReq.onerror = function() { resolve([]); };
        });
    }).then(function(keys) {
        // Memory owns every id it holds (hydrated, stripped stub or brand-new
        // empty chat), so only ids ABSENT from the map are candidates.
        var absent = [];
        for (var k = 0; k < keys.length; k++) {
            if (!Object.prototype.hasOwnProperty.call(chats, keys[k])) absent.push(keys[k]);
        }
        // Phase 1b (readonly, BY KEY): judge each absent row with the SAME
        // 'empty-row' precondition deleteChatRow runs (empty on disk, past the
        // 24h floor, not running). Still only a pre-filter that cuts
        // REFUSED-log noise; the delete tx re-verifies authoritatively. Each
        // record is judged in its onsuccess and dropped, so at most one batch
        // of records is alive at a time.
        // The empty evidence object passed below is fine: 'empty-row' reads
        // only the stored record and the chat id, and deleteChatRow re-reads
        // the row by key in its own readwrite tx and re-runs this same
        // precondition authoritatively before anything is deleted.
        var emptyRowPre = CHAT_ROW_DELETE_PRECONDITIONS['empty-row'];
        var candidates = [];
        var pos = 0;
        function readBatch() {
            if (pos >= absent.length || candidates.length >= CHAT_EMPTY_ROW_GC_MAX_PER_BOOT) {
                return Promise.resolve(candidates);
            }
            var batch = absent.slice(pos, pos + CHAT_EMPTY_ROW_GC_READ_BATCH);
            pos += batch.length;
            return withStore([chatStoreName], 'readonly', function(transaction) {
                // Per-call locals: withStore may re-run fn on a connection retry.
                return new Promise(function(resolve) {
                    var verdicts = [];
                    var pending = batch.length;
                    function settle() { if (--pending === 0) resolve(verdicts); }
                    var store;
                    try { store = transaction.objectStore(chatStoreName); }
                    catch (e) { resolve([]); return; }
                    batch.forEach(function(id, idx) {
                        var req;
                        try { req = store.get(id); } catch (e) { settle(); return; }
                        req.onsuccess = function() {
                            var rec = req.result;
                            try { if (rec && emptyRowPre(rec, {}, id) === null) verdicts[idx] = id; } catch (e) {}
                            settle();
                        };
                        req.onerror = function() { settle(); };
                    });
                });
            }).then(function(verdicts) {
                for (var j = 0; j < verdicts.length && candidates.length < CHAT_EMPTY_ROW_GC_MAX_PER_BOOT; j++) {
                    if (verdicts[j] !== undefined) candidates.push(verdicts[j]);
                }
                return readBatch();
            });
        }
        return readBatch();
    }).then(function(candidates) {
        if (!candidates.length) return 0;
        // Phase 2: one explicit, precondition-checked deleteChatRow per
        // candidate, serially — each delete is its own transaction, and a
        // refusal (row gained messages since phase 1, aged back under the
        // floor via a fresher timestamp, or started running) is logged by the
        // primitive and simply skipped here.
        var reaped = 0;
        var i = 0;
        function next() {
            if (i >= candidates.length) return Promise.resolve(reaped);
            var id = candidates[i++];
            return Promise.resolve(deleteChatRow(id, 'empty-row', { source: 'gc-empty-rows-boot' }))
                .then(function(ok) { if (ok) reaped++; }, function() {})
                .then(next);
        }
        return next().then(function() {
            // capped: the per-boot cap was hit — the rest drain next boot.
            _emptyRowGcLastRun = { reaped: reaped, candidates: candidates.length,
                capped: candidates.length >= CHAT_EMPTY_ROW_GC_MAX_PER_BOOT, at: Date.now() };
            return reaped;
        });
    }).catch(function(e) {
        console.warn('[chat-delete] empty-row GC failed', e);
        return 0;
    });
}
// ─── End deletion authority ──────────────────────────────────────────────


// STUB-HEAL (sub-chat empty-stub hydration): read ONE chat row straight from
// the chats store. Shared by BOTH bundles (this file is in WORKER_SHARED_FILES):
//  - SW: the 'pull-chat' lane (worker/130-port-bridge.js) falls back to disk
//    when its in-memory map lacks the chat or only holds an empty stub
//    (post-restart, or a sub-agent transcript reclaimed from memory).
//    The page-side heal (selectChat, ui/170-chat-management.js) stays on the
//    sanctioned lane — it posts 'pull-chat' and adopts via the baselined
//    'chat-snapshot' path (app/045) instead of calling this directly.
// NEVER rejects — resolves null on miss or error (callers treat null as
// "nothing better on disk" and keep their current state). Only invoked on
// rare miss/empty paths, so it adds zero cost to normal operation.
async function loadChatRowFromDB(chatId) {
    if (!chatId) return null;
    try {
        return await withStore([chatStoreName], 'readonly', function(transaction) {
            return new Promise(function(resolve, reject) {
                var req = transaction.objectStore(chatStoreName).get(chatId);
                req.onsuccess = function() { resolve(req.result || null); };
                req.onerror = function() { reject(req.error || new Error('chat row get failed')); };
            });
        });
    } catch (e) {
        return null;
    }
}

// Per-chatId single-flight guard: concurrent callers share one hydration.
var _chatHydrationPromises = {};

// Rehydrate a payload-evicted chat. Idempotent — no-op unless
// chats[chatId]._payloadsEvicted. NEVER rejects: a failed hydration logs,
// keeps the eviction flags set (so the save guard keeps skipping this chat)
// and resolves; the next caller retries.
// PAYLOAD-STORE: the primary source is the chat_payloads blob store
// (one get per flagged id, single readonly tx). The chat RECORD's inline
// base64 remains the fallback for legacy records — chats never re-saved
// since v16 (migration is lazy, at save time) or imported from a backup.
async function ensureChatPayloads(chatId) {
    var chat = (typeof chats !== 'undefined' && chats) ? chats[chatId] : null;
    if (!chat || (!chat._payloadsEvicted && !chat._messagesEvicted)) return;
    if (_chatHydrationPromises[chatId]) return _chatHydrationPromises[chatId];
    var p = (async function() {
        try {
            // MSG-EVICT: a message-evicted skeleton first gets its messages
            // back from the stored row (loadChatRowFromDB never rejects), so
            // the payload pass below sees — and fetches — their blob ids. A
            // miss/error keeps every flag (the chat stays out of the put set)
            // and resolves; the next caller retries.
            if (chat._messagesEvicted && !Array.isArray(chat.messages)) {
                var mRec = await loadChatRowFromDB(chatId);
                chat = chats[chatId];
                if (!chat) return;
                if (chat._messagesEvicted && !Array.isArray(chat.messages)) {
                    if (!_restoreEvictedChatMessages(chat, mRec)) {
                        console.warn('[indexeddb] ensureChatPayloads: no stored messages for evicted chat', chatId);
                        return;
                    }
                } else if (Array.isArray(chat.messages)) {
                    // A fuller copy replaced the skeleton mid-read: stale flag.
                    delete chat._messagesEvicted;
                    delete chat._msgCount;
                    delete chat._evictedPayloadRefs;
                }
            }
            // Collect the flagged payload ids BEFORE the async fetch, from the
            // live chat object (ids are stable across realms; message indexes
            // can drift during a run).
            var wantIds = {};
            if (Array.isArray(chat.messages)) {
                for (var wi = 0; wi < chat.messages.length; wi++) {
                    var wm = chat.messages[wi];
                    if (wm && wm._b64Evicted) {
                        var wid = wm.file_id || wm.screenshot_id;
                        if (wid) wantIds[wid] = true;
                    }
                }
            }
            if (chat.screenshots) {
                Object.keys(chat.screenshots).forEach(function(wk) {
                    if (chat.screenshots[wk] && chat.screenshots[wk]._b64Evicted) wantIds[wk] = true;
                });
            }
            if (chat.cachedToolResults) {
                Object.keys(chat.cachedToolResults).forEach(function(wc) {
                    if (chat.cachedToolResults[wc] && chat.cachedToolResults[wc]._fcEvicted) wantIds[wc] = true;
                });
            }
            var record = null;
            var blobById = {};
            // Ids whose blob GET errored (contained below): the row may well
            // exist, so their flags must be KEPT for a later retry —
            // "errored" is not "absent".
            var failedIds = {};
            await withStore([chatStoreName, chatPayloadsStoreName], 'readonly', function(transaction) {
                return new Promise(function(resolve, reject) {
                    var pending = 1; // the record get
                    function done() { if (--pending === 0) resolve(); }
                    var request = transaction.objectStore(chatStoreName).get(chatId);
                    request.onsuccess = function() { record = request.result || null; done(); };
                    request.onerror = function() { reject(request.error); };
                    var blobStore = transaction.objectStore(chatPayloadsStoreName);
                    Object.keys(wantIds).forEach(function(id) {
                        pending++;
                        var breq = blobStore.get(id);
                        breq.onsuccess = function() {
                            if (breq.result && breq.result.base64) blobById[id] = breq.result.base64;
                            done();
                        };
                        breq.onerror = function(bev) {
                            // Best-effort per blob: contain the error so it can't
                            // abort the tx; the record-inline fallback may still
                            // cover this id. Remember the failure so the flag
                            // handling below keeps this id retryable.
                            if (bev && typeof bev.preventDefault === 'function') bev.preventDefault();
                            failedIds[id] = true;
                            done();
                        };
                    });
                });
            });
            // Re-read the live object — it may have been replaced (e.g. the SW
            // adopted a panel snapshot) while the IDB reads were in flight.
            chat = chats[chatId];
            if (!chat) return;
            // Legacy fallback: index the record's remaining INLINE payloads by
            // id, then let blob rows win.
            var byId = {};
            if (record && Array.isArray(record.messages)) {
                for (var ri = 0; ri < record.messages.length; ri++) {
                    var rm = record.messages[ri];
                    if (!rm || !rm.base64) continue;
                    var rid = rm.file_id || rm.screenshot_id;
                    if (rid) byId[rid] = rm.base64;
                }
            }
            Object.keys(blobById).forEach(function(bid) { byId[bid] = blobById[bid]; });
            // Set when an id's flag is deliberately KEPT (its blob get
            // errored): the chat must then stay _payloadsEvicted so the save
            // guard keeps skipping it and the next hydration retries.
            var keptAny = false;
            // MEMFIX-BODY (Fix A): restore evicted message text bodies from
            // the chats-store record fetched above. Bodies are never blob
            // rows — the durable copy is the record itself (kept intact by
            // the _payloadsEvicted put-skip guard). Index matching is safe:
            // bodies are only evicted from cold, non-running chats (sweep
            // guards), whose arrays only ever grow by appends afterwards.
            if (Array.isArray(chat.messages)) {
                for (var bri = 0; bri < chat.messages.length; bri++) {
                    var brm = chat.messages[bri];
                    if (!brm || !brm._bodyEvicted) continue;
                    var brr = (record && Array.isArray(record.messages)) ? record.messages[bri] : null;
                    // Defense-in-depth (PR #805 review, Issue 1): if the
                    // stored row is ITSELF body-evicted (a stripped record
                    // ever persisted through some future guard hole), do NOT
                    // "restore" nothing and clear the flag — keep it
                    // retryable so the loss stays visible/recoverable.
                    if (brr && brr.role === brm.role && !brr._bodyEvicted) {
                        if (brr.content !== undefined) brm.content = brr.content;
                        if (brr.thinking !== undefined) brm.thinking = brr.thinking;
                        if (brr.tool_calls !== undefined) brm.tool_calls = brr.tool_calls;
                        // MEMFIX-RD: reasoning_details are evicted with the
                        // other heavy bodies (page realm) — restore them from
                        // the record row so API tool-use continuity survives
                        // an open/run after cold eviction.
                        if (brr.reasoning_details !== undefined) brm.reasoning_details = brr.reasoning_details;
                        delete brm._bodyEvicted;
                    } else {
                        // No matching record row (record missing or index
                        // drifted) — keep the flag retryable, same errored≠
                        // absent discipline as the base64 loops below.
                        keptAny = true;
                    }
                }
            }
            if (Array.isArray(chat.messages)) {
                for (var mi = 0; mi < chat.messages.length; mi++) {
                    var m = chat.messages[mi];
                    if (!m || !m._b64Evicted) continue;
                    var fid = m.file_id || m.screenshot_id;
                    if (fid && byId[fid]) {
                        m.base64 = byId[fid];
                    } else if (record && record.messages && record.messages[mi]
                               && record.messages[mi].base64
                               && (record.messages[mi].file_id || record.messages[mi].screenshot_id) === fid) {
                        // Fallback: same index, same id (defensive — byId
                        // should already have matched).
                        m.base64 = record.messages[mi].base64;
                    } else if (fid && failedIds[fid]) {
                        // The blob GET errored — the row may exist. Keep the
                        // flag so a later hydration retries; clearing it here
                        // stranded the payload forever (nothing rehydrates an
                        // unflagged message).
                        keptAny = true;
                        continue;
                    } else if (fid && !wantIds[fid]) {
                        // NEVER-FETCHED: the live chat object was replaced
                        // while the reads were in flight (e.g. the SW adopted
                        // a panel snapshot) and this id was not in the
                        // pre-await wantIds set — no GET was even attempted
                        // for it. Clearing here would strand the payload
                        // forever; keep the flag (and, via keptAny, the
                        // chat-level _payloadsEvicted) so the next hydration
                        // pass fetches it.
                        keptAny = true;
                        continue;
                    }
                    // Clear the flag otherwise: if neither the blob store nor
                    // the record has a payload for this id AND the reads did
                    // not error, the durable copy never had it — keeping the
                    // flag would only block persistence forever.
                    delete m._b64Evicted;
                }
            }
            if (chat.screenshots) {
                var sIds = Object.keys(chat.screenshots);
                for (var si = 0; si < sIds.length; si++) {
                    var cs = chat.screenshots[sIds[si]];
                    if (!cs || !cs._b64Evicted) continue;
                    var rs = (record && record.screenshots) ? record.screenshots[sIds[si]] : null;
                    var sb64 = blobById[sIds[si]] || (rs && rs.base64);
                    if (sb64) {
                        cs.base64 = sb64;
                    } else if (failedIds[sIds[si]]) {
                        // Same as above: errored ≠ absent — keep it retryable.
                        keptAny = true;
                        continue;
                    } else if (!wantIds[sIds[si]]) {
                        // NEVER-FETCHED (live chat replaced mid-await): this
                        // id was not attempted this pass — keep the flag so
                        // the next hydration fetches it.
                        keptAny = true;
                        continue;
                    }
                    delete cs._b64Evicted;
                }
            }
            // MEMFIX-CTR: restore evicted cached-tool-result fullContent. Blob
            // rows carry it JSON-stringified (parse back); the legacy fallback
            // is the record's own inline copy (chats never re-saved since this
            // fix shipped — fullContent still rides in the record, already an
            // object). Same errored/never-fetched retry discipline as above.
            if (chat.cachedToolResults) {
                var cIds = Object.keys(chat.cachedToolResults);
                for (var ci = 0; ci < cIds.length; ci++) {
                    var ce = chat.cachedToolResults[cIds[ci]];
                    if (!ce || !ce._fcEvicted) continue;
                    var rc = (record && record.cachedToolResults) ? record.cachedToolResults[cIds[ci]] : null;
                    if (typeof blobById[cIds[ci]] === 'string') {
                        try {
                            ce.fullContent = JSON.parse(blobById[cIds[ci]]);
                        } catch (ePc) {
                            // Corrupt blob: unrecoverable — clear the flag below so
                            // the chat can persist again (readers report the id as
                            // no longer available). Retrying can never succeed.
                            console.warn('[indexeddb] cached-content blob unparsable for', cIds[ci]);
                        }
                    } else if (rc && rc.fullContent !== undefined) {
                        ce.fullContent = rc.fullContent;
                    } else if (failedIds[cIds[ci]]) {
                        // Errored ≠ absent — keep it retryable.
                        keptAny = true;
                        continue;
                    } else if (!wantIds[cIds[ci]]) {
                        // NEVER-FETCHED (live chat replaced mid-await): keep the
                        // flag so the next hydration fetches it.
                        keptAny = true;
                        continue;
                    }
                    delete ce._fcEvicted;
                }
            }
            // Hydrated (or nothing durable to hydrate from) — clear the flag so
            // the chat persists again; the next save re-extracts its payloads.
            // If any id was kept retryable, the chat stays evicted: durable
            // copies stay intact, the save guard keeps skipping it, and the
            // next ensureChatPayloads call retries just the flagged ids.
            if (!keptAny) delete chat._payloadsEvicted;
        } catch (e) {
            // Keep the flags: the save guard keeps skipping this chat, the
            // durable copies stay intact, and the next call retries.
            console.error('[indexeddb] ensureChatPayloads failed for', chatId, e);
        } finally {
            delete _chatHydrationPromises[chatId];
        }
    })();
    _chatHydrationPromises[chatId] = p;
    return p;
}

// Generic settings get/set for IndexedDB
// TA-7: opts.strict makes a FAILED read reject instead of answering defaultValue,
// so a caller that writes back a merged value (loadTierAliases) can tell "nothing
// stored" (a missing key still answers defaultValue) from "could not read".
async function getSetting(key, defaultValue, opts) {
    var strict = !!(opts && opts.strict);
    try {
        return await withStore([settingsStoreName], 'readonly', function(transaction) {
            var store = transaction.objectStore(settingsStoreName);
            var request = store.get(key);
            return new Promise(function(resolve, reject) {
                request.onsuccess = function() {
                    resolve(request.result ? request.result.value : defaultValue);
                };
                request.onerror = function() {
                    if (strict) reject(request.error || new Error('getSetting request failed: ' + key));
                    else resolve(defaultValue);
                };
            });
        });
    } catch (e) {
        if (strict) throw e;
        // Post-retry failure — log loudly instead of silently defaulting so a
        // storage outage is diagnosable from the console.
        console.error('getSetting failed (returning default):', key, e);
        return defaultValue;
    }
}

function stageContextDelta(transaction, delta, state) {
    var settings = transaction.objectStore(settingsStoreName);
    var read = settings.get('modelContextLimits');
    read.onsuccess = function() {
        try {
            var limits = Object.assign(Object.create(null), read.result && read.result.value);
            var source = delta.oldKey || delta.newKey;
            var latest = limits[source] || null;
            var desired = delta.limit;
            if (delta.resetTuple) { /* verified Add or Delete owns this tuple */ }
            else if (delta.oldKey && desired === delta.baseline) desired = latest;
            else if (latest !== delta.baseline && latest !== desired) {
                var conflict = new Error('Max context changed elsewhere. Review the refreshed value and retry.');
                conflict.latestLimit = latest;
                throw conflict;
            }
            if (source !== delta.newKey) delete limits[source];
            if (desired == null) delete limits[delta.newKey];
            else limits[delta.newKey] = desired;
            settings.put({key: 'modelContextLimits', value: limits});
            state.limits = limits;
        } catch (error) {
            state.error = error;
            transaction.abort();
        }
    };
}

async function setSetting(key, value, delta) {
    if (key === 'modelContextLimits' && delta) {
        var database = await openDatabase();
        return new Promise(function(resolve, reject) {
            var tx = database.transaction([settingsStoreName], 'readwrite');
            var state = {};
            tx.onabort = function() { reject(state.error || tx.error || new Error('Context save aborted')); };
            tx.oncomplete = function() { resolve(state.limits); };
            stageContextDelta(tx, delta, state);
        });
    }
    try {
        await withStore([settingsStoreName], 'readwrite', function(transaction) {
            var store = transaction.objectStore(settingsStoreName);
            store.put({ key: key, value: value });
        });
    } catch (e) {
        console.error('Failed to save setting:', key, e);
    }
}

// --- LLM endpoints persistence (Settings → LLM Endpoints) ---
// Restored after PR #824 removed the endpoints UI. Stored as a single
// 'llmEndpoints' key in the settings store (no schema/version bump needed —
// the legacy v14 'llmEndpoints' object store is no longer created on fresh
// installs). First load imports the user's old endpoint records from that
// legacy store when present, else seeds DEFAULT_LLM_ENDPOINTS.
async function loadLlmEndpoints() {
    var stored = await getSetting('llmEndpoints', null);
    if (Array.isArray(stored)) {
        llmEndpoints = stored;
        // One-time seed of defaults added after the user's first load (e.g.
        // Hugging Face). Tracked per id so a default the user deleted is
        // never re-added. Installs that predate the tracker were seeded with
        // OpenRouter only.
        try {
            var seeded = await getSetting('llmEndpointsSeededIds', null);
            if (!Array.isArray(seeded)) seeded = ['openrouter'];
            var added = mergeNewDefaultLlmEndpoints(llmEndpoints, seeded);
            if (added.length) await saveLlmEndpoints();
            await setSetting('llmEndpointsSeededIds', DEFAULT_LLM_ENDPOINTS.map(function(d) { return d.id; }));
        } catch (eSeed) { console.warn('LLM endpoint default seed failed:', eSeed); }
        return;
    }
    var legacy = [];
    try {
        legacy = await withStore(['llmEndpoints'], 'readonly', function(transaction) {
            var req = transaction.objectStore('llmEndpoints').getAll();
            return new Promise(function(resolve) {
                req.onsuccess = function() { resolve(req.result || []); };
                req.onerror = function() { resolve([]); };
            });
        });
    } catch (e) {
        legacy = []; // store absent on fresh installs — expected
    }
    llmEndpoints = (legacy && legacy.length)
        ? legacy.map(function(ep) { return { id: ep.id, name: ep.name || ep.id, url: ep.url || '', apiKey: ep.apiKey || '' }; })
        : DEFAULT_LLM_ENDPOINTS.map(function(d) { return Object.assign({}, d); });
    if (legacy && legacy.length) mergeNewDefaultLlmEndpoints(llmEndpoints, ['openrouter']);
    await saveLlmEndpoints();
    try { await setSetting('llmEndpointsSeededIds', DEFAULT_LLM_ENDPOINTS.map(function(d) { return d.id; })); } catch (eSeed2) {}
}

// Append (in place) every DEFAULT_LLM_ENDPOINTS entry whose id is neither
// already seeded nor present (by id or url). Returns the added entries.
function mergeNewDefaultLlmEndpoints(list, seededIds) {
    var added = [];
    DEFAULT_LLM_ENDPOINTS.forEach(function(d) {
        if (seededIds.indexOf(d.id) !== -1) return;
        var exists = list.some(function(ep) { return ep && (ep.id === d.id || (ep.url && ep.url === d.url)); });
        if (exists) return;
        var copy = Object.assign({}, d);
        list.push(copy);
        added.push(copy);
    });
    return added;
}

async function saveLlmEndpoints() {
    await setSetting('llmEndpoints', llmEndpoints);
}

// Strict endpoint CRUD path. Unlike lenient setSetting(), this rejects on every
// request/transaction failure and resolves only after the single transaction
// commits. Callers stage clones and publish globals only after this succeeds.
async function persistLlmEndpointState(nextEndpoints, affectedProviders, deadlineMs) {
    if (!_apiProvidersHydrated) throw new Error('Providers not hydrated — refusing endpoint update');
    var endpointsSnapshot = (nextEndpoints || []).map(function(ep) { return Object.assign({}, ep); });
    var providerSnapshots = (affectedProviders || []).map(function(p) { return Object.assign({}, p); });
    var database = await openDatabase();
    var timeoutMs = deadlineMs > 0 ? deadlineMs : DB_TX_DEADLINE_WRITE_MS;
    return new Promise(function(resolve, reject) {
        var transaction;
        try {
            transaction = database.transaction([settingsStoreName, apiProvidersStoreName], 'readwrite');
        } catch (e) {
            reject(e);
            return;
        }
        var settled = false;
        var timer = setTimeout(function() {
            if (settled) return;
            var error = new Error('Endpoint transaction timed out after ' + timeoutMs + 'ms');
            error.name = 'TimeoutError';
            // Settle with the SPECIFIC error before aborting: an abort handler
            // firing synchronously must not preempt it with the generic message.
            fail(error);
            try { transaction.abort(); } catch (e) {}
        }, timeoutMs);
        function fail(error) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error || transaction.error || new Error('Endpoint transaction failed'));
        }
        function watch(request, label) {
            request.onerror = function() {
                var error = request.error || new Error(label + ' request failed');
                // fail() first so the rejection carries the request's own error
                // even when the abort event fires synchronously (the generic
                // onabort handler is a settled no-op by then).
                fail(error);
                try { transaction.abort(); } catch (e) {}
            };
        }
        try {
            watch(transaction.objectStore(settingsStoreName).put({ key: 'llmEndpoints', value: endpointsSnapshot }), 'Endpoint settings');
            var providerStore = transaction.objectStore(apiProvidersStoreName);
            providerSnapshots.forEach(function(provider) {
                if (!provider || !provider.name) throw new Error('Cannot save affected provider without a name');
                watch(providerStore.put(provider), 'Affected provider');
            });
        } catch (e) {
            fail(e);
            try { transaction.abort(); } catch (abortError) {}
            return;
        }
        transaction.oncomplete = function() {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
        };
        transaction.onerror = function() { fail(transaction.error); };
        transaction.onabort = function() { fail(transaction.error || new Error('Endpoint transaction aborted')); };
    });
}

// Helper function to get provider by name
function getProviderByName(providerName) {
    return apiProviders.find(function(p) { return p.name === providerName; }) || null;
}

// Alias for backward compatibility
var getProviderById = getProviderByName;

// Get all providers
function getAllProviders() {
    return apiProviders;
}

// WIPE-GUARD: mirrors the chats-store flag. saveAllApiProviders is forbidden
// until a load has SUCCEEDED — the load failure paths reset `apiProviders` to
// DEFAULTS, so an unhydrated save would overwrite the user's configured
// providers (API keys!) with defaults. Set ONLY in the load onsuccess below.
var _apiProvidersHydrated = false;

// Durable one-shot marker for the 'Opus-4-8' → 'Opus 5' DEFAULT repoint in
// loadApiProviders below (July 2026). Stored in appStorage (page realm only)
// so the repoint can never fire twice and can never fight a user who later
// re-selects Opus-4-8 — that provider is still shipped and still selectable.
var OPUS5_DEFAULT_REPOINT_KEY = 'appagent_opus5_default_repointed';
// v2 marker (#739 rescue). The v1 marker above is burned UNCONDITIONALLY at the
// top of the repoint, BEFORE the stored value is inspected — so every install
// that reached the block burned it, including the cohort the repoint failed to
// move: installs whose localStorage still held a LEGACY name ('Opus-4-8 OAuth',
// 'opus-4.8', 'haiku-4.5', 'opus-4.6', 'Proxy') because the SW had already
// migrated the IDB entry, which makes the rename loop's appStorage rewrite
// early-return. #739 added PROVIDER_RENAMES resolution to rescue exactly that
// cohort, but the already-burned v1 marker skipped the whole block, so the fix
// never ran for the users it was written for. v2 gates ONE more pass, and once
// v1 is burned it is deliberately NARROWER: it moves a selection only when the
// stored value is a legacy ALIAS. A literal 'Opus-4-8' at that point can only be
// a deliberate post-repoint re-selection (the picker offers names present in
// apiProviders, and none of the five aliases are), so it is left alone.
var OPUS5_DEFAULT_REPOINT_KEY_V2 = 'appagent_opus5_default_repointed_v2';
// Repoint TARGET: was 'Opus 5' (July 2026); 'Opus 5' and 'Opus-4-8' were both
// retired in Sept 2026 and fold into 'Opus 5.5' (the new config default).
var OPUS5_REPOINT_TARGET = 'Opus 5.6';

// One-shot 'Opus-4-8' → 'Opus 5' DEFAULT repoint (July 2026): the config default
// moved to the new 'Opus 5' entry. This is NOT a rename — BOTH providers exist
// and nothing in apiProviders is deleted or rewritten here. It only repoints a
// SELECTION still sitting on the old default name, so an existing install
// actually follows the new default instead of staying pinned to Opus-4-8 forever.
// Called from loadApiProviders AFTER the fresh-seed / merge branches, so it runs
// on BOTH: on a true fresh install 'appagent_provider' is null, nothing is
// rewritten and the markers simply burn; on an IDB-emptied-but-localStorage-intact
// install the legitimate repoint still happens (before the hoist this lived
// inside the else and boot 2 of a degraded boot could silently rewrite a
// deliberate Opus-4-8 selection).
// The in-memory currentProvider is only touched inside the same guarded branch —
// it must NOT be repointed on its own, because in the SW realm currentProvider is
// the panel's live selection adopted at worker/130-port-bridge.js (run-agent) and
// hijacking it would override a deliberate Opus-4-8 run.
function applyOpus5DefaultRepoint() {
    // appStorage is real only in the page bundle (020-bootstrap is not in
    // WORKER_SHARED_FILES); the SW shim's getItem returns null and setItem is a
    // no-op (worker/000-runtime-globals.js:41-45) — so in the SW nothing is read,
    // nothing is burned and nothing is rewritten. Inert by construction.
    if (typeof appStorage === 'undefined') return;
    // 'Opus 5' must actually EXIST in apiProviders, otherwise
    // loadProviderFromStorage (ui/070-dashboard-ui.js) silently drops the stored
    // selection. Guaranteed on the fresh path (apiProviders =
    // DEFAULT_API_PROVIDERS.slice(), core/030-config.js) and after the
    // default-merge on the existing-install path.
    // Sept 2026: 'Opus 5' itself was retired (PROVIDER_RENAMES → 'Opus 5.5'),
    // so the repoint now lands on the current default OPUS5_REPOINT_TARGET.
    if (!apiProviders.some(function(p) { return p.name === OPUS5_REPOINT_TARGET; })) return;
    var v1Done = !!appStorage.getItem(OPUS5_DEFAULT_REPOINT_KEY);
    var v2Done = !!appStorage.getItem(OPUS5_DEFAULT_REPOINT_KEY_V2);
    if (v1Done && v2Done) return;               // both one-shots already spent
    try { appStorage.setItem(OPUS5_DEFAULT_REPOINT_KEY, '1'); } catch (e) {}
    try { appStorage.setItem(OPUS5_DEFAULT_REPOINT_KEY_V2, '1'); } catch (e) {}
    var storedName = appStorage.getItem('appagent_provider');
    // #739 guard: a CUSTOMIZED legacy-named provider survives the deletion
    // migration below (its `untouched` check), so the stored selection can still
    // point at a REAL provider under its literal legacy name. That selection is
    // deliberate and working — resolving it through PROVIDER_RENAMES and
    // repointing would clobber it. Only a stored name with NO matching provider
    // is a dangling selection eligible for the rescue below. Scoped to renamed
    // legacy names so the documented literal-'Opus-4-8' default repoint (v1,
    // lines below) is untouched.
    if (typeof PROVIDER_RENAMES !== 'undefined' && PROVIDER_RENAMES[storedName]
        && apiProviders.some(function(p) { return p && p.name === storedName; })) {
        return;
    }
    // Resolve a LEGACY stored name first. The rename loop in loadApiProviders
    // rewrites this key only when it runs in the PAGE, and it early-returns when
    // the SW already migrated the IDB entry away (worker/190-entry.js calls
    // loadApiProviders too) — so localStorage can still hold 'Opus-4-8 OAuth' /
    // 'opus-4.8' / 'haiku-4.5' / 'opus-4.6' / 'Proxy'. Same recovery as
    // loadProviderFromStorage; typeof-guarded because PROVIDER_RENAMES lives in
    // core/030-config.js.
    var resolvedName = (typeof PROVIDER_RENAMES !== 'undefined'
        && PROVIDER_RENAMES[storedName]) || storedName;
    // 'Opus-4-8' itself now resolves to OPUS5_REPOINT_TARGET via PROVIDER_RENAMES
    // (Sept 2026), as do its legacy aliases — accept both spellings.
    if (resolvedName !== 'Opus-4-8' && resolvedName !== OPUS5_REPOINT_TARGET) return;
    if (storedName === OPUS5_REPOINT_TARGET) return; // already on the target
    // v1 already burned => this is the #739 rescue pass, which must only move the
    // scenario-(c) cohort (stored value is a legacy alias). A literal 'Opus-4-8'
    // here means the user re-selected it AFTER a correct repoint — never drag
    // them forward again.
    if (v1Done && storedName === 'Opus-4-8') return;
    try { appStorage.setItem('appagent_provider', OPUS5_REPOINT_TARGET); } catch (e) {}
    // Keep the in-memory copy consistent: the rename / removal migrations may
    // already have set currentProvider to 'Opus-4-8', and loadProviderFromStorage
    // runs later (core/120-init.js).
    if (currentProvider === 'Opus-4-8' || currentProvider === 'Opus 5') currentProvider = OPUS5_REPOINT_TARGET;
}

// Nov 2026 effort retune: the 'Opus 5.5' (xhigh) and 'Fable 5.2' (high) seeds
// now default to effort 'medium'. Retune ONLY copies that still have the exact
// old seed shape (apiKey value ignored); anything user-customized is left
// alone. Run ONCE (EFFORT_MEDIUM_RETUNE_KEY) so a user who later picks
// xhigh/high again on an otherwise-default entry is never reverted.
var EFFORT_MEDIUM_RETUNE_KEY = 'effortMediumRetune202611';
// Dec 2026: the Opus/Sonnet 5.5 → 5.6 seed rows (once: true) run a single time,
// so a user who re-adds 5.5 (e.g. no 30-day data retention) keeps it.
var CLAUDE_56_SEEDS_KEY = 'claude56SeedMigration202612';
var EFFORT_MEDIUM_RETUNE_SEEDS = [
    { name: 'Opus 5.5', model: 'claude-opus-5-5', endpoint: 'https://api.anthropic.com/v1/messages', apiKey: 'oauth', effort: 'xhigh', isClaudeOAuth: true },
    { name: 'Fable 5.2', model: 'claude-fable-5-2', endpoint: 'https://api.anthropic.com/v1/messages', apiKey: 'oauth', effort: 'high', isClaudeOAuth: true }
];
function retuneSeedEffortToMedium(list) {
    var changed = false;
    (list || []).forEach(function(p) {
        if (!p) return;
        var seed = EFFORT_MEDIUM_RETUNE_SEEDS.find(function(s) { return s.name === p.name; });
        if (!seed) return;
        var untouched = Object.keys(seed).every(function(k) { return k === 'apiKey' || p[k] === seed[k]; })
            && Object.keys(p).every(function(k) { return Object.prototype.hasOwnProperty.call(seed, k); });
        if (!untouched) return;
        p.effort = 'medium';
        changed = true;
    });
    return changed;
}

// API Providers Management
// v16 compatibility bridge: old builds stored connection fields behind
// apiProviders[].endpointId in an llmEndpoints store. The DB version did not
// change when that runtime architecture was removed, so no onupgradeneeded hook
// can repair an already-v16 database. Hydration therefore reads the legacy store
// when it physically exists, inlines only matched connection fields, and saves
// the complete provider objects back. The store itself is intentionally retained
// until a future DB-version upgrade can delete it; no runtime lookup uses it.
function inlineLegacyEndpointProviders(providers, endpoints, canonicalEndpoints) {
    var byId = {};
    (endpoints || []).forEach(function(ep) {
        if (!ep || typeof ep !== 'object') return;
        [ep.id, ep.endpointId, ep.name].forEach(function(key) {
            if (key !== undefined && key !== null && key !== '') byId[String(key)] = ep;
        });
    });
    // Ids present in the RESTORED endpoint list (llmEndpoints — loadLlmEndpoints
    // imports legacy rows with their ids intact). When the matched endpoint
    // survives there, the provider keeps a canonical endpointId so a later
    // endpoint edit re-syncs it (saveLlmEndpointFromModal matches strictly on
    // p.endpointId === endpoint.id); deleting the reference orphaned the row.
    var canonicalIds = {};
    var canonicalById = {};
    (canonicalEndpoints || []).forEach(function(ep) {
        if (ep && typeof ep === 'object' && ep.id !== undefined && ep.id !== null && ep.id !== '') {
            canonicalIds[String(ep.id)] = true;
            canonicalById[String(ep.id)] = ep;
        }
    });
    var changed = false;
    var result = (providers || []).map(function(provider) {
        if (!provider || !provider.endpointId) return provider;
        // A provider referencing a LIVE endpoint (Settings → LLM Endpoints, the
        // settings 'llmEndpoints' row) syncs from that record, never from the
        // frozen legacy store: endpoint edits only write the settings row, so
        // the legacy store keeps the ORIGINAL url (e.g. http://localhost:8000/…)
        // and inlining it here reverted every edited endpoint on each load.
        // Also covers an endpointId that hits the legacy row by its name /
        // endpointId alias: resolve to that row's canonical id first.
        var endpoint = byId[String(provider.endpointId)];
        var live = canonicalById[String(provider.endpointId)]
            || (endpoint && endpoint.id !== undefined && endpoint.id !== null ? canonicalById[String(endpoint.id)] : null);
        if (live && live.url) {
            var liveKey = live.apiKey || '';
            if (String(provider.endpointId) === String(live.id) && provider.endpoint === live.url && (provider.apiKey || '') === liveKey) return provider;
            changed = true;
            return Object.assign({}, provider, { endpointId: live.id, endpoint: live.url, apiKey: liveKey });
        }
        if (!endpoint) return provider; // unmatched rows remain byte-for-byte intact
        var inlined = Object.assign({}, provider);
        if (Object.prototype.hasOwnProperty.call(endpoint, 'endpoint')) inlined.endpoint = endpoint.endpoint;
        if (Object.prototype.hasOwnProperty.call(endpoint, 'url')) {
            inlined.url = endpoint.url;
            if (!Object.prototype.hasOwnProperty.call(endpoint, 'endpoint')) inlined.endpoint = endpoint.url;
        }
        if (Object.prototype.hasOwnProperty.call(endpoint, 'apiKey')) inlined.apiKey = endpoint.apiKey;
        if (endpoint.id !== undefined && endpoint.id !== null && endpoint.id !== '' && canonicalIds[String(endpoint.id)]) {
            inlined.endpointId = endpoint.id;
        } else {
            delete inlined.endpointId;
        }
        changed = true;
        return inlined;
    });
    return { providers: result, changed: changed };
}

async function readLegacyEndpointProviders(database) {
    if (!database.objectStoreNames.contains('llmEndpoints')) return [];
    return new Promise(function(resolve, reject) {
        var tx = database.transaction(['llmEndpoints'], 'readonly');
        var req = tx.objectStore('llmEndpoints').getAll();
        req.onsuccess = function() { resolve(req.result || []); };
        req.onerror = function() { reject(req.error || tx.error || new Error('Failed to read legacy endpoint store')); };
        tx.onabort = function() { reject(tx.error || new Error('Legacy endpoint read aborted')); };
    });
}

async function loadApiProviders() {
    // Hydrate the named LLM endpoints first — the settings UI and the
    // add-model endpoint picker read the llmEndpoints global.
    try { await loadLlmEndpoints(); } catch (e) { console.error('loadLlmEndpoints failed:', e); }
    try {
        var database = await openDatabase();
        var legacyEndpoints = [];
        try { legacyEndpoints = await readLegacyEndpointProviders(database); }
        catch (legacyError) {
            // A damaged/blocked obsolete store must never prevent hydration of the
            // authoritative provider rows (or replace them with defaults).
            console.warn('Could not read legacy endpoint store; providers remain untouched:', legacyError);
        }
        var transaction = database.transaction([apiProvidersStoreName], 'readonly');
        var store = transaction.objectStore(apiProvidersStoreName);
        var request = store.getAll();
        return new Promise(function(resolve, reject) {
            request.onsuccess = async function() {
                try {
                var loaded = request.result || [];
                var legacyInline = inlineLegacyEndpointProviders(loaded, legacyEndpoints,
                    (typeof llmEndpoints !== 'undefined' && Array.isArray(llmEndpoints)) ? llmEndpoints : []);
                loaded = legacyInline.providers;
                // Hydration succeeded — unblock saves BEFORE the default-seeding /
                // merge / migration branches below, which legitimately save.
                _apiProvidersHydrated = true;
                if (loaded.length === 0) {
                    // First load - initialize with defaults
                    apiProviders = DEFAULT_API_PROVIDERS.slice();
                    // Save defaults to IndexedDB
                    await saveAllApiProviders();
                    // Fresh seeds already carry the new efforts — mark the
                    // one-shot retune done so it never touches later choices.
                    try { await setSetting(EFFORT_MEDIUM_RETUNE_KEY, true); } catch (eRt) {}
                    try { await setSetting(CLAUDE_56_SEEDS_KEY, true); } catch (e56f) {}
                } else {
                    apiProviders = loaded;
                    // Persist the v16 compatibility repair before any later default
                    // migration. saveAllApiProviders snapshots every provider/custom
                    // field, including unmatched endpointId rows and credentials.
                    if (legacyInline.changed) await saveAllApiProviders();
                    // One-shot migration for renamed/removed/retuned defaults.
                    // July 2026 alignment: Kimi K2.5 → GLM 5.2 (now → GLM 5.3), sonnet-4.6 →
                    // sonnet-5, gpt-5.2 → gpt-6.2-sol (chain-collapsed through the
                    // retired gpt-5.5 / gpt-5.6-sol / gpt-6-sol / gpt-6.1-sol defaults), Gemini 3 Flash Preview →
                    // Gemini 3.5 Flash (now → Gemini 4 Neon), Sonnet 4.6 OAuth → Sonnet 5 (now → Sonnet 5.5), and the
                    // ' OAuth' name suffix was dropped (Opus-4-8 OAuth → Opus-4-8,
                    // Sonnet 5 OAuth → Sonnet 5); the
                    // opus-4.8 (OpenRouter), haiku-4.5 and Proxy defaults were
                    // REMOVED (to: null deletes an untouched copy). Only
                    // UNCUSTOMIZED legacy entries (every field equal to the old
                    // default — apiKey excepted for renames, but REQUIRED to match
                    // for deletions so a keyed entry is never dropped) are touched;
                    // runs BEFORE the default-merge below so a rename prevents the
                    // duplicate from being added.
                    // KEEP the from/to names IN SYNC with PROVIDER_RENAMES
                    // (core/030-config.js) — the page-side fallback in
                    // loadProviderFromStorage relies on it when the SW runs this
                    // migration first and the appStorage rewrite below cannot fire.
                    // One-shot Nov 2026 effort retune (see retuneSeedEffortToMedium).
                    // Runs BEFORE the seed migration: an old 'Opus 5.5' xhigh seed
                    // becomes the medium shape the 5.6 row matches, while xhigh
                    // picked after the retune counts as customized and stays.
                    try {
                        if (!(await getSetting(EFFORT_MEDIUM_RETUNE_KEY, false))) {
                            if (retuneSeedEffortToMedium(apiProviders)) await saveAllApiProviders();
                            await setSetting(EFFORT_MEDIUM_RETUNE_KEY, true);
                        }
                    } catch (eRetune) { console.warn('Effort retune migration failed:', eRetune); }
                    var claude56SeedsDone = false;
                    try { claude56SeedsDone = !!(await getSetting(CLAUDE_56_SEEDS_KEY, false)); } catch (e56) {}
                    var migratedDefaults = false;
                    [
                        // Deletions — defaults removed in the July 2026 alignment
                        // (opus-4.6 never got its 4.8 successor either: that
                        // OpenRouter entry is gone too, so untouched copies drop)
                        { to: null, from: { name: 'opus-4.6', apiKey: '', model: 'anthropic/claude-opus-4-6', endpoint: 'https://openrouter.ai/api/v1/chat/completions', context_length: 200000, maxTokens: 64000, thinkingBudget: 40000 } },
                        { to: null, from: { name: 'opus-4.8', apiKey: '', model: 'anthropic/claude-opus-4.8', endpoint: 'https://openrouter.ai/api/v1/chat/completions', context_length: 200000, maxTokens: 64000, effort: 'xhigh' } },
                        { to: null, from: { name: 'haiku-4.5', apiKey: '', model: 'anthropic/claude-haiku-4.5', endpoint: 'https://openrouter.ai/api/v1/chat/completions', context_length: 200000, maxTokens: 64000, thinkingBudget: 32000 } },
                        { to: null, from: { name: 'Proxy', model: 'anthropic/claude-opus-4-8', endpoint: 'http://localhost:8000/api/v1/chat/completions', apiKey: '----', maxTokens: 100000, context_length: 200000, effort: 'xhigh' } },
                        // Renames — legacy default → its July 2026 successor
                        // (sonnet-4.5 / sonnet-4.6 chain-collapse straight to
                        // sonnet-5.5: the sonnet-4.6 and sonnet-5 targets no longer
                        // exist in the defaults)
                        { to: 'sonnet-5.6', from: { name: 'sonnet-4.5', apiKey: '', model: 'anthropic/claude-sonnet-4.5', endpoint: 'https://openrouter.ai/api/v1/chat/completions', context_length: 200000, maxTokens: 64000, thinkingBudget: 40000 } },
                        { to: 'sonnet-5.6', from: { name: 'sonnet-4.6', apiKey: '', model: 'anthropic/claude-sonnet-4.6', endpoint: 'https://openrouter.ai/api/v1/chat/completions', context_length: 200000, maxTokens: 64000, effort: 'high' } },
                        { to: 'GLM 5.3', from: { name: 'Kimi K2.5', apiKey: '', model: 'moonshotai/kimi-k2.5', endpoint: 'https://openrouter.ai/api/v1/chat/completions', context_length: 262000, maxTokens: 64000, thinkingBudget: 40000, provider: 'moonshotai' } },
                        { to: 'gpt-6.2-sol', from: { name: 'gpt-5.2', apiKey: '', model: 'openai/gpt-5.2', endpoint: 'https://openrouter.ai/api/v1/chat/completions', context_length: 400000, maxTokens: 128000, effort: 'low' } },
                        { to: 'gpt-6.2-sol', from: { name: 'gpt-5.5', apiKey: '', model: 'openai/gpt-5.5', endpoint: 'https://openrouter.ai/api/v1/chat/completions', effort: 'low' } },
                        // Sept 2026: GPT-6 Sol supersedes the gpt-5.6-sol OpenRouter default
                        { to: 'gpt-6.2-sol', from: { name: 'gpt-5.6-sol', model: 'openai/gpt-5.6-sol', endpoint: 'https://openrouter.ai/api/v1/chat/completions', apiKey: '', effort: 'low' } },
                        // Sept 30 2026: GPT-6.1 Sol supersedes the gpt-6-sol OpenRouter default
                        { to: 'gpt-6.2-sol', from: { name: 'gpt-6-sol', model: 'openai/gpt-6-sol', endpoint: 'https://openrouter.ai/api/v1/chat/completions', apiKey: '', effort: 'low' } },
                        { to: 'Gemini 4 Neon', from: { name: 'Gemini 3 Flash Preview', apiKey: '', model: 'google/gemini-3-flash-preview', endpoint: 'https://openrouter.ai/api/v1/chat/completions', context_length: 1000000, maxTokens: 64000, thinkingBudget: 50000 } },
                        { to: 'Sonnet 5.6', from: { name: 'Sonnet 4.6 OAuth', model: 'claude-sonnet-4-6', endpoint: 'https://api.anthropic.com/v1/messages', apiKey: 'oauth', maxTokens: 100000, context_length: 200000, effort: 'high', isClaudeOAuth: true } },
                        // OAuth-suffix drop — same providers, friendlier names.
                        // Two Opus snapshots: effort was 'high' before the xhigh
                        // retune below, 'xhigh' after — match both vintages.
                        // (targets chain-collapsed to 'Opus 5.5': the 'Opus-4-8'
                        // default was itself retired in Sept 2026)
                        { to: 'Opus 5.6', from: { name: 'Opus-4-8 OAuth', model: 'claude-opus-4-8', endpoint: 'https://api.anthropic.com/v1/messages', apiKey: 'oauth', maxTokens: 100000, context_length: 200000, effort: 'xhigh', isClaudeOAuth: true } },
                        { to: 'Opus 5.6', from: { name: 'Opus-4-8 OAuth', model: 'claude-opus-4-8', endpoint: 'https://api.anthropic.com/v1/messages', apiKey: 'oauth', maxTokens: 100000, context_length: 200000, effort: 'high', isClaudeOAuth: true } },
                        { to: 'Sonnet 5.6', from: { name: 'Sonnet 5 OAuth', model: 'claude-sonnet-5', endpoint: 'https://api.anthropic.com/v1/messages', apiKey: 'oauth', maxTokens: 100000, context_length: 1000000, effort: 'high', isClaudeOAuth: true } },
                        // ChatGPT-subscription seeds shipped with ASSUMED slugs
                        // (gpt-5.1-codex / gpt-5.1) that the Codex backend does
                        // not serve to ChatGPT accounts — retarget onto the
                        // GPT-6 slugs the live catalog actually advertises.
                        { to: 'GPT-6.2 Sol (ChatGPT)', from: { name: 'GPT-5.1 Codex', model: 'gpt-5.1-codex', endpoint: 'https://chatgpt.com/backend-api/codex/responses', apiKey: 'oauth', effort: 'high', isChatGPTOAuth: true } },
                        { to: 'GPT-6.2 Sol (ChatGPT)', from: { name: 'GPT-5.1', model: 'gpt-5.1', endpoint: 'https://chatgpt.com/backend-api/codex/responses', apiKey: 'oauth', effort: 'medium', isChatGPTOAuth: true } },
                        // Sept 22 2026: GPT-6 Sol/Luna supersede the GPT-5.6 seeds;
                        // GPT-5.6 Terra has no GPT-6 successor and folds into
                        // Sol (same target Codex's own model migration uses).
                        { to: 'GPT-6.2 Sol (ChatGPT)', from: { name: 'GPT-5.6 Sol (ChatGPT)', model: 'gpt-5.6-sol', endpoint: 'https://chatgpt.com/backend-api/codex/responses', apiKey: 'oauth', effort: 'high', isChatGPTOAuth: true } },
                        { to: 'GPT-6.2 Sol (ChatGPT)', from: { name: 'GPT-5.6 Terra (ChatGPT)', model: 'gpt-5.6-terra', endpoint: 'https://chatgpt.com/backend-api/codex/responses', apiKey: 'oauth', effort: 'medium', isChatGPTOAuth: true } },
                        // Sept 30 2026: GPT-6.1 Sol supersedes the GPT-6 Sol seed
                        // (5.6 Sol/Terra rows above chain-collapse to it too).
                        { to: 'GPT-6.2 Sol (ChatGPT)', from: { name: 'GPT-6 Sol (ChatGPT)', model: 'gpt-6-sol', endpoint: 'https://chatgpt.com/backend-api/codex/responses', apiKey: 'oauth', effort: 'high', isChatGPTOAuth: true } },
                        // Nov 26 2026: GPT-6.2 Sol / Astra supersede the GPT-6.1 Sol /
                        // GPT-6 Astra seeds (Codex bundled models.json; rows above
                        // chain-collapse to GPT-6.2 Sol).
                        { to: 'GPT-6.2 Sol (ChatGPT)', from: { name: 'GPT-6.1 Sol (ChatGPT)', model: 'gpt-6.1-sol', endpoint: 'https://chatgpt.com/backend-api/codex/responses', apiKey: 'oauth', effort: 'high', isChatGPTOAuth: true } },
                        { to: 'GPT-6.3 Astra (ChatGPT)', from: { name: 'GPT-6 Astra (ChatGPT)', model: 'gpt-6-astra', endpoint: 'https://chatgpt.com/backend-api/codex/responses', apiKey: 'oauth', effort: 'high', isChatGPTOAuth: true } },
                        { to: 'GPT-6.3 Astra (ChatGPT)', from: { name: 'GPT-6.2 Astra (ChatGPT)', model: 'gpt-6.2-astra', endpoint: 'https://chatgpt.com/backend-api/codex/responses', apiKey: 'oauth', effort: 'high', isChatGPTOAuth: true } },
                        { to: 'GPT-6 Luna (ChatGPT)', from: { name: 'GPT-5.6 Luna (ChatGPT)', model: 'gpt-5.6-luna', endpoint: 'https://chatgpt.com/backend-api/codex/responses', apiKey: 'oauth', effort: 'medium', isChatGPTOAuth: true } },
                        // Sept 2026 model-list tidy-up: Opus 5 and Opus-4-8 retire
                        // into Opus 5.5, Fable 5 into Fable 5.1 (chain-collapsed
                        // to 'Fable 5.2': the Fable 5.1 seed retired Nov 2026).
                        // Opus-4-8 matches both seed vintages (with / without the
                        // pre-global maxTokens + context_length fields).
                        { to: 'Opus 5.6', from: { name: 'Opus 5', model: 'claude-opus-5', endpoint: 'https://api.anthropic.com/v1/messages', apiKey: 'oauth', effort: 'xhigh', isClaudeOAuth: true } },
                        { to: 'Opus 5.6', from: { name: 'Opus-4-8', model: 'claude-opus-4-8', endpoint: 'https://api.anthropic.com/v1/messages', apiKey: 'oauth', effort: 'xhigh', isClaudeOAuth: true } },
                        { to: 'Opus 5.6', from: { name: 'Opus-4-8', model: 'claude-opus-4-8', endpoint: 'https://api.anthropic.com/v1/messages', apiKey: 'oauth', maxTokens: 100000, context_length: 200000, effort: 'xhigh', isClaudeOAuth: true } },
                        { to: 'Fable 5.2', from: { name: 'Fable 5', model: 'claude-fable-5', endpoint: 'https://api.anthropic.com/v1/messages', apiKey: 'oauth', effort: 'high', isClaudeOAuth: true } },
                        // Nov 2026: Fable 5.2 (claude-fable-5-2) supersedes the
                        // Fable 5.1 seed (one seed shape, 030-config.js history).
                        { to: 'Fable 5.2', from: { name: 'Fable 5.1', model: 'claude-fable-5-1', endpoint: 'https://api.anthropic.com/v1/messages', apiKey: 'oauth', effort: 'high', isClaudeOAuth: true } },
                        // Sept 2026: Sonnet 5.5 supersedes the Sonnet 5 seeds
                        // (OpenRouter 'sonnet-5' + OAuth 'Sonnet 5'). One row per
                        // historical seed shape (030-config.js git history):
                        //   sonnet-5 S5 (adb32f3→now) and S1 (206dddf, inline
                        //   endpoint + context_length/maxTokens); S2–S4 used
                        //   endpointId:'openrouter' and are expanded below.
                        //   Sonnet 5 O3 (8aaa494→now), O1 (36464e9/a60322e:
                        //   +maxTokens +context_length), O2 (759b9a3: +maxTokens).
                        { to: 'sonnet-5.6', from: { name: 'sonnet-5', model: 'anthropic/claude-sonnet-5', endpoint: 'https://openrouter.ai/api/v1/chat/completions', apiKey: '', effort: 'high' } },
                        { to: 'sonnet-5.6', from: { name: 'sonnet-5', apiKey: '', model: 'anthropic/claude-sonnet-5', endpoint: 'https://openrouter.ai/api/v1/chat/completions', context_length: 1000000, maxTokens: 64000, effort: 'high' } },
                        { to: 'Sonnet 5.6', from: { name: 'Sonnet 5', model: 'claude-sonnet-5', endpoint: 'https://api.anthropic.com/v1/messages', apiKey: 'oauth', effort: 'high', isClaudeOAuth: true } },
                        { to: 'Sonnet 5.6', from: { name: 'Sonnet 5', model: 'claude-sonnet-5', endpoint: 'https://api.anthropic.com/v1/messages', apiKey: 'oauth', maxTokens: 100000, context_length: 1000000, effort: 'high', isClaudeOAuth: true } },
                        { to: 'Sonnet 5.6', from: { name: 'Sonnet 5', model: 'claude-sonnet-5', endpoint: 'https://api.anthropic.com/v1/messages', apiKey: 'oauth', maxTokens: 100000, effort: 'high', isClaudeOAuth: true } },
                        // Oct 7 2026: GLM 5.3 / Gemini 3.8 Flash supersede the GLM
                        // 5.2 / Gemini 3.5 Flash OpenRouter defaults. Inline-endpoint
                        // seed shapes G1/F1 (206dddf) and G5/F5 (adb32f3→now); the
                        // endpointId-era G2–G4/F2–F4 are expanded below.
                        { to: 'GLM 5.3', from: { name: 'GLM 5.2', model: 'z-ai/glm-5.2', endpoint: 'https://openrouter.ai/api/v1/chat/completions', apiKey: '', provider: 'z-ai' } },
                        { to: 'GLM 5.3', from: { name: 'GLM 5.2', apiKey: '', model: 'z-ai/glm-5.2', endpoint: 'https://openrouter.ai/api/v1/chat/completions', context_length: 1048576, maxTokens: 64000, thinkingBudget: 40000, provider: 'z-ai' } },
                        { to: 'Gemini 4 Neon', from: { name: 'Gemini 3.5 Flash', model: 'google/gemini-3.5-flash', endpoint: 'https://openrouter.ai/api/v1/chat/completions', apiKey: '' } },
                        { to: 'Gemini 4 Neon', from: { name: 'Gemini 3.5 Flash', apiKey: '', model: 'google/gemini-3.5-flash', endpoint: 'https://openrouter.ai/api/v1/chat/completions', context_length: 1048576, maxTokens: 64000, thinkingBudget: 50000 } },
                        // Dec 2026: Opus 5.6 / Sonnet 5.6 supersede the 5.5 seeds
                        { to: 'Opus 5.6', once: true, from: { name: 'Opus 5.5', model: 'claude-opus-5-5', endpoint: 'https://api.anthropic.com/v1/messages', apiKey: 'oauth', effort: 'medium', isClaudeOAuth: true } },
                        { to: 'Sonnet 5.6', once: true, from: { name: 'Sonnet 5.5', model: 'claude-sonnet-5-5', endpoint: 'https://api.anthropic.com/v1/messages', apiKey: 'oauth', effort: 'high', isClaudeOAuth: true } },
                        { to: 'sonnet-5.6', once: true, from: { name: 'sonnet-5.5', model: 'anthropic/claude-sonnet-5.5', endpoint: 'https://openrouter.ai/api/v1/chat/completions', apiKey: '', effort: 'high' } },
                        // Nov 26 2026: Gemini 4 Neon / GPT-6.2 Sol supersede the
                        // Gemini 3.8 Flash / gpt-6.1-sol OpenRouter defaults (one
                        // inline seed shape each, 030-config.js history). The
                        // older Flash / gpt rows above chain-collapse to them too.
                        { to: 'Gemini 4 Neon', from: { name: 'Gemini 3.8 Flash', model: 'google/gemini-3.8-flash', endpoint: 'https://openrouter.ai/api/v1/chat/completions', apiKey: '' } },
                        { to: 'gpt-6.2-sol', from: { name: 'gpt-6.1-sol', model: 'openai/gpt-6.1-sol', endpoint: 'https://openrouter.ai/api/v1/chat/completions', apiKey: '', effort: 'low' } }
                    ].concat((function() {
                        // endpointId-era sonnet-5 seeds (S2 80ea667→a60322e, S3
                        // 759b9a3, S4 8aaa494→a1a0627). inlineLegacyEndpointProviders
                        // (above, plus pre-live-sync builds) leaves each in one of
                        // FOUR stored forms:
                        //   (a) unmatched      — raw endpointId:'openrouter'
                        //   (b) matched, canonical id kept — + url/endpoint/apiKey
                        //   (c) matched, id dropped        — url/endpoint/apiKey only
                        //   (d) live-synced    — + endpoint/apiKey, NO url key
                        //       (current builds: 'openrouter' is a live endpoint)
                        // The legacy 'openrouter' endpoint is {url: OR, apiKey: ''}
                        // (030-config.js). apiKey:'' is listed so a user key
                        // (renames ignore the apiKey VALUE) still matches (b)/(c)/(d).
                        var OR_URL = 'https://openrouter.ai/api/v1/chat/completions';
                        // Same three vintages for GLM 5.2 (G2–G4) and Gemini 3.5
                        // Flash (F2–F4), which shipped in the same commits.
                        return [
                            ['sonnet-5.6', { name: 'sonnet-5', model: 'anthropic/claude-sonnet-5', endpointId: 'openrouter', context_length: 1000000, maxTokens: 64000, effort: 'high' }],
                            ['sonnet-5.6', { name: 'sonnet-5', model: 'anthropic/claude-sonnet-5', endpointId: 'openrouter', maxTokens: 64000, effort: 'high' }],
                            ['sonnet-5.6', { name: 'sonnet-5', model: 'anthropic/claude-sonnet-5', endpointId: 'openrouter', effort: 'high' }],
                            ['GLM 5.3', { name: 'GLM 5.2', model: 'z-ai/glm-5.2', endpointId: 'openrouter', context_length: 1048576, maxTokens: 64000, thinkingBudget: 40000, provider: 'z-ai' }],
                            ['GLM 5.3', { name: 'GLM 5.2', model: 'z-ai/glm-5.2', endpointId: 'openrouter', maxTokens: 64000, thinkingBudget: 40000, provider: 'z-ai' }],
                            ['GLM 5.3', { name: 'GLM 5.2', model: 'z-ai/glm-5.2', endpointId: 'openrouter', provider: 'z-ai' }],
                            ['Gemini 4 Neon', { name: 'Gemini 3.5 Flash', model: 'google/gemini-3.5-flash', endpointId: 'openrouter', context_length: 1048576, maxTokens: 64000, thinkingBudget: 50000 }],
                            ['Gemini 4 Neon', { name: 'Gemini 3.5 Flash', model: 'google/gemini-3.5-flash', endpointId: 'openrouter', maxTokens: 64000, thinkingBudget: 50000 }],
                            ['Gemini 4 Neon', { name: 'Gemini 3.5 Flash', model: 'google/gemini-3.5-flash', endpointId: 'openrouter' }]
                        ].reduce(function(rows, pair) {
                            var to = pair[0], seed = pair[1];
                            var inlined = Object.assign({}, seed, { url: OR_URL, endpoint: OR_URL, apiKey: '' });
                            var dropped = Object.assign({}, inlined);
                            delete dropped.endpointId;
                            // (d) live-synced: endpointId resolves to the live
                            // 'openrouter' endpoint (DEFAULT_LLM_ENDPOINTS), so
                            // inlineLegacyEndpointProviders adds endpoint/apiKey
                            // but no url key.
                            var liveSynced = Object.assign({}, seed, { endpoint: OR_URL, apiKey: '' });
                            return rows.concat([seed, inlined, dropped, liveSynced].map(function(from) {
                                return { to: to, from: from };
                            }));
                        }, []);
                    })()).forEach(function(mig) {
                        if (mig.once && typeof claude56SeedsDone !== 'undefined' && claude56SeedsDone) return;
                        var idx = -1;
                        for (var i = 0; i < apiProviders.length; i++) {
                            if (apiProviders[i].name === mig.from.name) { idx = i; break; }
                        }
                        if (idx === -1) return;
                        var legacy = apiProviders[idx];
                        // Uncustomized = exact same shape/values as the old default.
                        // Renames except apiKey (it is carried over); deletions
                        // (to: null) require apiKey to equal the old default too,
                        // so an entry holding a real key is never dropped.
                        var untouched = Object.keys(mig.from).every(function(k) {
                            return (mig.to && k === 'apiKey') || legacy[k] === mig.from[k];
                        }) && Object.keys(legacy).every(function(k) {
                            return Object.prototype.hasOwnProperty.call(mig.from, k);
                        });
                        if (!untouched) return;
                        if (!mig.to) {
                            // Removed default — drop the untouched copy and repoint
                            // any persisted selection at the config default.
                            apiProviders.splice(idx, 1);
                            if (currentProvider === mig.from.name) currentProvider = 'Opus 5.6';
                            if (typeof appStorage !== 'undefined'
                                && appStorage.getItem('appagent_provider') === mig.from.name) {
                                try { appStorage.setItem('appagent_provider', 'Opus 5.6'); } catch (e) {}
                            }
                            migratedDefaults = true;
                            return;
                        }
                        var newDef = DEFAULT_API_PROVIDERS.find(function(d) { return d.name === mig.to; });
                        if (!newDef) return;
                        var existingNew = apiProviders.find(function(p) { return p.name === mig.to; });
                        if (existingNew) {
                            // New default already present (added by an earlier merge
                            // run): drop the stale legacy entry, donating its apiKey
                            // if the new entry is still keyless.
                            if (legacy.apiKey && !existingNew.apiKey) existingNew.apiKey = legacy.apiKey;
                            apiProviders.splice(idx, 1);
                        } else {
                            apiProviders[idx] = Object.assign({}, newDef, { apiKey: legacy.apiKey || '' });
                        }
                        if (currentProvider === mig.from.name) currentProvider = mig.to;
                        // Also migrate the PERSISTED selection — at this point the
                        // in-memory currentProvider may still be the config default
                        // (loadProviderFromStorage runs later and would silently
                        // drop a selection whose provider was just renamed).
                        // appStorage lives in the page bundle only (020-bootstrap is
                        // not in WORKER_SHARED_FILES) — guard for the SW context.
                        if (typeof appStorage !== 'undefined'
                            && appStorage.getItem('appagent_provider') === mig.from.name) {
                            try { appStorage.setItem('appagent_provider', mig.to); } catch (e) {}
                        }
                        migratedDefaults = true;
                    });
                    // Opus-4-8 OAuth (legacy name — untouched copies were renamed to
                    // 'Opus-4-8' with xhigh above): bump effort high → xhigh only when
                    // the entry still matches the old default shape (i.e. not user-tuned).
                    apiProviders.forEach(function(p) {
                        if (p.isClaudeOAuth && p.name === 'Opus-4-8 OAuth' && p.effort === 'high'
                            && p.model === 'claude-opus-4-8' && p.maxTokens === 100000) {
                            p.effort = 'xhigh';
                            migratedDefaults = true;
                        }
                    });
                    if (migratedDefaults) await saveAllApiProviders();
                    if (!claude56SeedsDone) { try { await setSetting(CLAUDE_56_SEEDS_KEY, true); } catch (e56s) {} }
                    // Merge any new default providers not yet in IndexedDB
                    var added = false;
                    DEFAULT_API_PROVIDERS.forEach(function(def) {
                        var exists = apiProviders.some(function(p) { return p.name === def.name; });
                        if (!exists) {
                            apiProviders.push(Object.assign({}, def));
                            added = true;
                        }
                    });
                    if (added) await saveAllApiProviders();
                    // Migrate: switch OAuth providers from thinkingBudget to effort
                    var migrated = false;
                    apiProviders.forEach(function(p) {
                        if (p.isClaudeOAuth && p.thinkingBudget && !p.effort) {
                            p.effort = 'high';
                            delete p.thinkingBudget;
                            migrated = true;
                        }
                    });
                    if (migrated) await saveAllApiProviders();
                }
                // Hoisted OUT of the else above so it runs on BOTH branches (see
                // the function's header for why the fresh-install branch is safe).
                applyOpus5DefaultRepoint();
                resolve();
                } catch (e) {
                    console.error('Failed to persist API provider migrations:', e);
                    reject(e);
                }
            };
            request.onerror = function() {
                console.error('Failed to load API providers:', request.error);
                // Only fall back to defaults if we NEVER hydrated — a failed
                // RE-load must not replace the user's in-memory providers with
                // defaults while saves are unblocked (silent desync + key loss).
                if (!_apiProvidersHydrated) {
                    apiProviders = DEFAULT_API_PROVIDERS.slice();
                    if (typeof showSnackbar === 'function') {
                        try { showSnackbar(t('Failed to load API providers — showing defaults. Your saved providers are untouched; reload to retry.'), 'error'); } catch (e) {}
                    }
                }
                resolve();
            };
        });
    } catch (e) {
        console.error('IndexedDB error loading API providers:', e);
        // Same rule as request.onerror: never clobber hydrated in-memory state.
        if (!_apiProvidersHydrated) {
            apiProviders = DEFAULT_API_PROVIDERS.slice();
            if (typeof showSnackbar === 'function') {
                try { showSnackbar(t('Failed to load API providers — showing defaults. Your saved providers are untouched; reload to retry.'), 'error'); } catch (e2) {}
            }
        }
        return Promise.resolve();
    }
}

async function saveAllApiProviders() {
    // WIPE-GUARD: never persist before a successful hydration (see flag above).
    if (!_apiProvidersHydrated) {
        var hydrationError = new Error('Providers not hydrated — refusing to overwrite stored providers');
        console.error('saveAllApiProviders blocked:', hydrationError.message);
        throw hydrationError;
    }
    var database = await openDatabase();
    var transaction = database.transaction([apiProvidersStoreName], 'readwrite');
    var store = transaction.objectStore(apiProvidersStoreName);
    // Snapshot the intended commit so later in-memory mutations cannot change an
    // in-flight transaction's meaning.
    var providersToSave = apiProviders.map(function(p) { return p && Object.assign({}, p); });
    var keysRequest = store.getAllKeys();
    await new Promise(function(resolve, reject) {
        var settled = false;
        function fail(error) {
            if (settled) return;
            settled = true;
            var reason = error || transaction.error || keysRequest.error || new Error('API provider bulk transaction failed');
            console.error('Failed to save all API providers:', reason);
            reject(reason);
        }
        keysRequest.onsuccess = function() {
            try {
                var existingKeys = keysRequest.result || [];
                var desiredNames = {};
                providersToSave.forEach(function(p) { if (p && p.name) desiredNames[p.name] = true; });
                existingKeys.forEach(function(key) {
                    if (!Object.prototype.hasOwnProperty.call(desiredNames, key)) store.delete(key);
                });
                providersToSave.forEach(function(p) {
                    if (!p || !p.name) throw new Error('Cannot save API provider without a name');
                    store.put(p);
                });
            } catch (e) {
                try { transaction.abort(); } catch (abortError) {}
                fail(e);
            }
        };
        keysRequest.onerror = function() { fail(keysRequest.error); };
        transaction.oncomplete = function() {
            if (settled) return;
            settled = true;
            resolve();
        };
        transaction.onerror = function() { fail(transaction.error); };
        transaction.onabort = function() { fail(transaction.error || new Error('API provider bulk transaction aborted')); };
    });
}

async function saveApiProvider(provider, originalName, contextDelta) {
    var database = await openDatabase();
    var stores = [apiProvidersStoreName];
    if (contextDelta) stores.push(settingsStoreName);
    var transaction = database.transaction(stores, 'readwrite');
    var store = transaction.objectStore(apiProvidersStoreName);
    var request, contextState = {};
    try {
        if (!contextDelta) {
            // Inline effort changes are edits, never upserts.
            request = store.get(provider.name);
            request.onsuccess = function() {
                try {
                    if (!request.result || request.result.creationId !== provider.creationId ||
                        contextProviderKey(null, request.result) !== contextProviderKey(null, provider)) {
                        throw new Error('Original model changed or was removed. Refresh settings.');
                    }
                    provider = Object.assign({}, request.result, {effort: provider.effort});
                    store.put(provider);
                } catch (error) {
                    contextState.error = error;
                    transaction.abort();
                }
            };
        } else {
            // Requests execute in order under the same readwrite lock.
            var source = originalName && store.get(originalName);
            request = store.get(provider.name);
            request.onsuccess = function() {
                try {
                    if (originalName && (!source.result ||
                        (source.result.creationId || null) !== (contextDelta.originalId || null) ||
                        contextProviderKey(null, source.result) !== contextDelta.oldKey)) {
                        throw new Error('Original model changed or was removed. Reopen the editor.');
                    }
                    if (originalName !== provider.name && request.result) {
                        throw new Error('Provider name already in use. Choose another name.');
                    }
                    // Legacy rows acquire an identity on first modal edit. A missing
                    // identity never matches a newly created replacement.
                    contextState.id = (source && source.result.creationId) || crypto.randomUUID();
                    store.put(Object.assign({}, provider, {creationId: contextState.id}));
                    if (originalName && originalName !== provider.name) store.delete(originalName);
                    stageContextDelta(transaction, Object.assign({}, contextDelta, {
                        resetTuple: !originalName, oldKey: originalName ? contextDelta.oldKey : null,
                        newKey: contextProviderKey(null, provider)
                    }), contextState);
                } catch (error) {
                    contextState.error = error;
                    transaction.abort();
                }
            };
        }
    } catch (e) {
        try { transaction.abort(); } catch (abortError) {}
        console.error('Failed to save API provider:', e);
        throw e;
    }
    await new Promise(function(resolve, reject) {
        var settled = false;
        function fail(error) {
            if (settled) return;
            settled = true;
            var reason = error || transaction.error || request.error || new Error('API provider transaction failed');
            console.error('Failed to save API provider:', reason);
            reject(reason);
        }
        transaction.oncomplete = function() {
            if (settled) return;
            settled = true;
            resolve();
        };
        transaction.onerror = function() { fail(transaction.error); };
        transaction.onabort = function() { fail(contextState.error || transaction.error || new Error('API provider transaction aborted')); };
        request.onerror = function() { fail(request.error); };
    });
    // Publish both caches only after IndexedDB confirms the transaction.
    if (contextDelta) {
        provider.creationId = contextState.id;
        modelContextLimits = contextState.limits;
    }
    var lookupName = originalName || provider.name;
    var existingIndex = apiProviders.findIndex(function(p) { return p.name === lookupName; });
    if (existingIndex >= 0) apiProviders[existingIndex] = provider;
    else apiProviders.push(provider);
    return provider;
}

async function deleteApiProvider(providerName, expected) {
    var database = await openDatabase();
    var transaction = database.transaction([apiProvidersStoreName, settingsStoreName], 'readwrite');
    var store = transaction.objectStore(apiProvidersStoreName);
    var state = {};
    await new Promise(function(resolve, reject) {
        transaction.oncomplete = function() { resolve(); };
        transaction.onabort = function() {
            reject(state.error || transaction.error || new Error('API provider delete transaction aborted'));
        };
        var read = store.get(providerName);
        read.onsuccess = function() {
            try {
                if (!read.result) throw new Error('Provider already removed. Refresh settings.');
                if (!expected || (expected.creationId || null) !== (read.result.creationId || null) ||
                    contextProviderKey(null, expected) !== contextProviderKey(null, read.result)) {
                    throw new Error('Original model changed. Refresh settings before deleting.');
                }
                store.delete(providerName);
                stageContextDelta(transaction, {
                    newKey: contextProviderKey(null, read.result), resetTuple: true, limit: null
                }, state);
            } catch (error) {
                state.error = error;
                transaction.abort();
            }
        };
    });
    modelContextLimits = state.limits;
    apiProviders = apiProviders.filter(function(p) { return p.name !== providerName; });
}

function generateSkillId(title) {
    return title.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'skill_' + Date.now();
}

async function loadSkillsFromStorage() {
    try {
        var database = await openDatabase();
        var transaction = database.transaction([skillsStoreName], 'readonly');
        var store = transaction.objectStore(skillsStoreName);
        var request = store.getAll();
        return new Promise(function(resolve) {
            request.onsuccess = function() {
                var results = request.result || [];
                skills = {};
                results.forEach(function(skill) {
                    skills[skill.id] = skill;
                });
                resolve();
            };
            request.onerror = function() {
                console.error('Failed to load skills:', request.error);
                resolve();
            };
        });
    } catch (e) {
        console.error('IndexedDB error loading skills:', e);
        return Promise.resolve();
    }
}

// Base64 → UTF-8 string. Embedded skill bodies/assets are encoded as UTF-8
// bytes (btoa(unescape(encodeURIComponent(s))) in the build); a plain atob()
// decode reads those bytes as Latin-1 and mangles every multibyte char
// (e.g. "—" → "â" + control chars, "é" → "Ã©").
function _b64DecodeUtf8(b64) {
    var raw = atob(b64);
    try { return decodeURIComponent(escape(raw)); } catch (e) { return raw; }
}

async function importEmbeddedSkills() {
    if (!EMBEDDED_SKILLS || !EMBEDDED_SKILLS.length) return;
    try {
        var needsSaveActive = false;
        for (var i = 0; i < EMBEDDED_SKILLS.length; i++) {
            var embedded = EMBEDDED_SKILLS[i];
            var existing = skills[embedded.id];

            // If user has modified this skill, don't overwrite — their version takes precedence
            if (existing && existing.userModified) continue;

            var hashMatch = existing && existing.embeddedHash === embedded.hash;

            // Content unchanged — just ensure it's active
            if (hashMatch) {
                if (!activeSkills[embedded.id]) {
                    activeSkills[embedded.id] = { xmlBackups: {}, activatedAt: Date.now() };
                    needsSaveActive = true;
                    await loadSkillTools(embedded.id);
                }
                // Self-heal: older builds decoded the embedded body with plain
                // atob(), storing mojibake ("—" → "â"+controls). The build hash
                // still matches (it's computed from the clean source), so without
                // this check the corrupted copy would never be repaired.
                if (existing && !existing.userModified) {
                    var healedBody = _b64DecodeUtf8(embedded.body);
                    if (existing.body !== healedBody) {
                        existing.body = healedBody;
                        existing.updatedAt = Date.now();
                        await saveSkill(existing);
                        await deleteSkillAssets(embedded.id);
                        var healAssets = embedded.assets || [];
                        for (var hk = 0; hk < healAssets.length; hk++) {
                            await saveSkillAsset(embedded.id, healAssets[hk].filename, healAssets[hk].type, _b64DecodeUtf8(healAssets[hk].content));
                        }
                        await loadSkillTools(embedded.id);
                    }
                }
                // Backfill: users who installed via an older build that dropped
                // actions entirely have stored actions=[]. Even though the hash
                // matches, refresh from the embedded frontmatter so their
                // action buttons appear after upgrade. Only backfills when the
                // stored list is empty AND the embedded build provides actions —
                // we don't want to clobber legitimately-empty user edits.
                if (existing && (!Array.isArray(existing.actions) || existing.actions.length === 0) && embedded.frontmatter && !existing.userModified) {
                    try {
                        var fmDecodedBackfill = _b64DecodeUtf8(embedded.frontmatter);
                        var parsedBackfill = _parseFrontmatter(fmDecodedBackfill);
                        var backfilled = (parsedBackfill.actions || []).map(sanitizeAction).filter(function(a){ return a; });
                        if (backfilled.length) {
                            existing.actions = backfilled;
                            existing.updatedAt = Date.now();
                            await saveSkill(existing);
                        }
                    } catch (e) { /* non-fatal */ }
                }
                continue;
            }

            // New or updated content — save/update skill
            if (existing) await deleteSkillAssets(embedded.id);
            var decodedBody = _b64DecodeUtf8(embedded.body);
            // Parse actions from the raw frontmatter if provided by the build
            var embeddedActions = [];
            if (embedded.frontmatter) {
                try {
                    var fmDecoded = _b64DecodeUtf8(embedded.frontmatter);
                    var parsed = _parseFrontmatter(fmDecoded);
                    embeddedActions = (parsed.actions || []).map(sanitizeAction).filter(function(a){ return a; });
                } catch (e) { /* non-fatal */ }
            } else if (Array.isArray(embedded.actions)) {
                embeddedActions = embedded.actions.map(sanitizeAction).filter(function(a){ return a; });
            }
            await saveSkill({
                id: embedded.id,
                name: embedded.name,
                description: embedded.description,
                body: decodedBody,
                actions: embeddedActions,
                embeddedHash: embedded.hash,
                createdAt: existing ? existing.createdAt : Date.now(),
                updatedAt: Date.now()
            });
            var assets = embedded.assets || [];
            for (var j = 0; j < assets.length; j++) {
                await saveSkillAsset(embedded.id, assets[j].filename, assets[j].type, _b64DecodeUtf8(assets[j].content));
            }
            // Activate if not already active
            if (!activeSkills[embedded.id]) {
                activeSkills[embedded.id] = { xmlBackups: {}, activatedAt: Date.now() };
                needsSaveActive = true;
            }
            await loadSkillTools(embedded.id);
        }
        if (needsSaveActive) await saveActiveSkills();
    } catch (e) {
        console.error('Failed to import embedded skills:', e);
    }
}

async function saveSkill(skill) {
    try {
        var database = await openDatabase();
        var transaction = database.transaction([skillsStoreName], 'readwrite');
        var store = transaction.objectStore(skillsStoreName);
        store.put(skill);
        skills[skill.id] = skill;
    } catch (e) {
        console.error('Failed to save skill:', e);
        // TB-7b (like TB-7): rethrow so callers see the failed save instead of a
        // silent success. Nothing to roll back: the memory copy is set only after put.
        throw e;
    }
}

async function deleteSkill(skillId) {
    try {
        // Deactivate first to revert XML files
        if (activeSkills[skillId]) {
            await deactivateSkill(skillId);
        }
        // Delete all assets for this skill
        await deleteSkillAssets(skillId);
        // Delete skill from IndexedDB
        var database = await openDatabase();
        var transaction = database.transaction([skillsStoreName], 'readwrite');
        var store = transaction.objectStore(skillsStoreName);
        store.delete(skillId);
        delete skills[skillId];
    } catch (e) {
        console.error('Failed to delete skill:', e);
    }
}

// =============================================
// Workspace IndexedDB helpers
// =============================================

// Workspace key: "owner/repo::branch" — each branch is a separate workspace
function wsKey(repo, branch) {
    return repo + '::' + branch;
}

function parseWsKey(key) {
    var parts = key.split('::');
    return { repo: parts[0], branch: parts[1] || 'main' };
}

// Resolve workspace key from optional workspace param.
// If workspace provided, validates it exists. If not, falls back to single workspace or errors on ambiguity.
// Returns string key on success, or { error: "..." } if not found.
async function resolveWorkspace(workspace) {
    if (workspace) {
        var meta = await getWorkspaceMeta(workspace);
        if (meta) {
            // Targeted, fresh-read update: never put the stale object read above
            // back over concurrent pin/PR/sync metadata changes. Await the IDB
            // commit before the resolved workspace is used by the tool call.
            try { await touchWorkspaceLastUsed(workspace); } catch (e) { console.warn('Failed to persist workspace recency:', e); }
            return workspace;
        }
        return { error: 'Workspace "' + workspace + '" not found. Use workspace clone first.' };
    }

    // No workspace param — pick a workspace deterministically.
    try {
        var all = await getAllWorkspaceMetas();
        if (all.length === 0) return { error: 'No workspaces cloned. Use workspace clone first.' };
        // One or more workspaces: fall back to the most-recently-used (MRU) one
        // instead of erroring on ambiguity. last_used_at falls back to cloned_at.
        all.sort(function(a, b) { return (b.last_used_at || b.cloned_at || 0) - (a.last_used_at || a.cloned_at || 0); });
        var chosen = all[0];
        // Pin override: when the MRU workspace's repo has a PINNED sibling
        // workspace (at most one per owner/repo — invariant enforced by
        // setWorkspacePin), the pin wins over MRU. Explicit workspace params
        // never reach this path, so they always win.
        var chosenRepo = chosen.github_repo || parseWsKey(chosen.repo).repo;
        for (var pi = 0; pi < all.length; pi++) {
            var pm = all[pi];
            if (pm && pm.pinned && (pm.github_repo || parseWsKey(pm.repo).repo) === chosenRepo) {
                chosen = pm;
                break;
            }
        }
        try { await touchWorkspaceLastUsed(chosen.repo); } catch (e) { console.warn('Failed to persist workspace recency:', e); }
        return chosen.repo;
    } catch (e) {
        return { error: 'Failed to resolve workspace: ' + e.message };
    }
}

// Clean up old-format workspace entries (no :: in key) — stale from pre-refactor code
// TA-5: only EMPTY ones (no file rows), as the boot call site (core/120-init.js)
// says: a legacy workspace that still holds files may carry uncommitted edits,
// so it is kept, and so is one whose row count fails (_countWorkspaceFileRows).
async function cleanupStaleWorkspaces() {
    try {
        var all = await getAllWorkspaceMetas();
        for (var i = 0; i < all.length; i++) {
            var m = all[i];
            if (m.repo && m.repo.indexOf('::') === -1) {
                var rows;
                try { rows = await _countWorkspaceFileRows(m.repo); } catch (e) { continue; }
                if (rows !== 0) continue;
                await deleteWorkspaceFiles(m.repo);
                await deleteWorkspaceMeta(m.repo);
            }
        }
    } catch (e) {}
}

// TA-5: file-row count of one workspace (the 'repo' index). REJECTS on any
// IDB error, unlike getAllWorkspaceFiles (which reads a failure as []), so a
// failed read can never look like an empty workspace.
function _countWorkspaceFileRows(repo) {
    return openDatabase().then(function(database) {
        return new Promise(function(resolve, reject) {
            var req = database.transaction([workspaceFilesStoreName], 'readonly')
                .objectStore(workspaceFilesStoreName).index('repo').count(repo);
            req.onsuccess = function() { resolve(req.result); };
            req.onerror = function() { reject(req.error || new Error('workspace file count failed')); };
        });
    });
}

// Lightweight, failure-distinguishing ownership snapshot for the chat sidebar.
// One readonly transaction keeps metadata and rows consistent. Cursor projection
// never resolves workspace_blobs or retains inline file bodies. Reject on request
// errors AND transaction aborts; [] means a successfully committed empty scan.
async function getWorkspaceOwnedFileSummaries() {
    var database = await openDatabase();
    return new Promise(function(resolve, reject) {
        var tx = database.transaction([workspaceMetaStoreName, workspaceFilesStoreName], 'readonly');
        var keys = null, rows = [], cursorDone = false;
        var metaRequest = tx.objectStore(workspaceMetaStoreName).getAllKeys();
        var fileRequest = tx.objectStore(workspaceFilesStoreName).openCursor();
        function failed() { reject(tx.error || new Error('Workspace ownership scan failed')); }
        tx.onerror = failed;
        tx.onabort = failed;
        metaRequest.onerror = failed;
        fileRequest.onerror = failed;
        metaRequest.onsuccess = function() { keys = metaRequest.result; };
        fileRequest.onsuccess = function() {
            var cursor = fileRequest.result;
            if (!cursor) { cursorDone = true; return; }
            var f = cursor.value;
            var owner = f.last_modified_by_chat_id || f.pushed_by_chat_id;
            if (owner && f.repo && f.path && (f.dirty || f.pushed_pr)) {
                rows.push({ path: f.path, wsKey: f.repo, owner: owner,
                    isNew: !f.sha && !f.deleted, isDeleted: !!f.deleted,
                    // WSF-STATUS: live state for the sidebar status badge
                    dirty: !!f.dirty, prMerged: !!f.pushed_pr_merged, changedSincePush: !!f.changed_since_push,
                    pushedPr: f.pushed_pr ? { url: f.pushed_pr.url, number: f.pushed_pr.number } : null });
            }
            cursor.continue();
        };
        tx.oncomplete = function() {
            if (!Array.isArray(keys) || !cursorDone) { failed(); return; }
            var valid = new Set(keys);
            resolve(rows.filter(function(row) { return valid.has(row.wsKey); }));
        };
    });
}

// Get all workspace metas
async function getAllWorkspaceMetas() {
    try {
        var database = await openDatabase();
        var tx = database.transaction([workspaceMetaStoreName], 'readonly');
        var store = tx.objectStore(workspaceMetaStoreName);
        var request = store.getAll();
        return new Promise(function(r) { request.onsuccess = function() { r(request.result || []); }; request.onerror = function() { r([]); }; });
    } catch (e) { return []; }
}

// Normalize a stored/typed GitHub instance URL so strict-equality checks
// against the canonical 'https://github.com' work for trailing-slash and
// case variants: trim, strip trailing slashes, lowercase protocol+host (URL
// parsing does the lowercasing; path case is preserved for GHE instances
// served under a path). Empty/missing input yields the cloud default.
// A scheme-less value ('ghe.example.com', 'localhost:8080', '//ghe.example.com')
// defaults to https:// (TA-1): kept scheme-less, every link or API URL built
// from it was RELATIVE to the extension page. Only '<scheme>://' counts as a
// scheme, so 'host:port' is not mistaken for one.
// The inline copies in platform/extension/background.js (separate script, not
// part of this bundle) do NOT mirror this scheme default yet (follow-up); they
// read the stored value, which the panel normalizes here before saving.
function normalizeGitHubInstanceUrl(u) {
    var s = String(u || '').trim().replace(/\/+$/, '');
    if (!s) return 'https://github.com';
    if (!/^[a-z][a-z0-9+.\-]*:\/\//i.test(s)) s = 'https://' + s.replace(/^\/+/, '');
    try {
        var p = new URL(s);
        s = p.protocol + '//' + p.host + p.pathname.replace(/\/+$/, '');
    } catch (e) { /* not an absolute URL — keep the trimmed string */ }
    return s;
}

// GitHub API call helper. Calls fetch() directly from whichever context invokes
// it (SW or panel). Previously this round-tripped through background.js via
// chrome.runtime.sendMessage, but a SW cannot deliver messages to its own
// onMessage listener, so every call from a tool path (clone/push/etc.) was
// failing silently with "message port closed". Reading the stored token via
// chrome.storage.local works the same in both contexts.
async function githubApi(method, path, body) {
    try {
        var ghData = await new Promise(function(resolve) {
            chrome.storage.local.get(['githubToken', 'githubInstanceUrl'], function(d) { resolve(d || {}); });
        });
        var token = ghData.githubToken;
        var instanceUrl = normalizeGitHubInstanceUrl(ghData.githubInstanceUrl);
        if (!token) return { error: 'No GitHub token configured' };
        var apiBase = instanceUrl === 'https://github.com' ? 'https://api.github.com' : instanceUrl + '/api/v3';
        var headers = {
            'Authorization': 'Bearer ' + token,
            'Accept': 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28'
        };
        if (body) headers['Content-Type'] = 'application/json';
        var opts = { method: method || 'GET', headers: headers, cache: 'no-store' };
        if (body) opts.body = typeof body === 'string' ? body : JSON.stringify(body);
        var res = await fetch(apiBase + path, opts);
        var text = await res.text();
        var parsed = null;
        try { parsed = JSON.parse(text); } catch (e) { /* not JSON */ }
        // headers (additive): the Link header drives pagination and
        // x-ratelimit-remaining tells a rate-limit 403 from a permission 403.
        var rh = res.headers && typeof res.headers.get === 'function' ? res.headers : null;
        return {
            status: res.status, ok: res.ok, body: parsed || text,
            headers: { link: rh ? rh.get('link') : null, 'x-ratelimit-remaining': rh ? rh.get('x-ratelimit-remaining') : null }
        };
    } catch (e) {
        return { error: e && e.message ? e.message : String(e) };
    }
}

// GitHub GraphQL API call helper. Same stored token as githubApi, but POSTs to
// the GraphQL endpoint: https://api.github.com/graphql for github.com, or
// <instanceUrl>/api/graphql for GitHub Enterprise (NOT /api/v3/graphql).
// Returns { ok, status, body } parsed the same way as githubApi.
async function githubGraphql(query) {
    try {
        var ghData = await new Promise(function(resolve) {
            chrome.storage.local.get(['githubToken', 'githubInstanceUrl'], function(d) { resolve(d || {}); });
        });
        var token = ghData.githubToken;
        var instanceUrl = normalizeGitHubInstanceUrl(ghData.githubInstanceUrl);
        if (!token) return { error: 'No GitHub token configured' };
        var gqlUrl = instanceUrl === 'https://github.com'
            ? 'https://api.github.com/graphql'
            : instanceUrl + '/api/graphql';
        var res = await fetch(gqlUrl, {
            method: 'POST',
            headers: {
                'Authorization': 'Bearer ' + token,
                'Accept': 'application/vnd.github+json',
                'Content-Type': 'application/json'
            },
            cache: 'no-store',
            body: JSON.stringify({ query: query })
        });
        var text = await res.text();
        var parsed = null;
        try { parsed = JSON.parse(text); } catch (e) { /* not JSON */ }
        return { status: res.status, ok: res.ok, body: parsed || text };
    } catch (e) {
        return { error: e && e.message ? e.message : String(e) };
    }
}

async function getWorkspaceMeta(repo) {
    try {
        var database = await openDatabase();
        var tx = database.transaction([workspaceMetaStoreName], 'readonly');
        var store = tx.objectStore(workspaceMetaStoreName);
        var request = store.get(repo);
        return new Promise(function(resolve) {
            request.onsuccess = function() { resolve(request.result || null); };
            request.onerror = function() { resolve(null); };
        });
    } catch (e) { return null; }
}

async function setWorkspaceMeta(meta) {
    var database = await openDatabase();
    return new Promise(function(resolve, reject) {
        var tx;
        try {
            tx = database.transaction([workspaceMetaStoreName], 'readwrite');
            var store = tx.objectStore(workspaceMetaStoreName);
            // Preserve a newer recency stamp if this caller built `meta` from an
            // older snapshot. Read + put live in one transaction, so concurrent
            // targeted touches and ordinary metadata writes serialize safely.
            var getReq = store.get(meta.repo);
            getReq.onsuccess = function() {
                var current = getReq.result;
                var toWrite = Object.assign({}, meta);
                if (current && Number(current.last_used_at) > Number(toWrite.last_used_at || 0)) {
                    toWrite.last_used_at = current.last_used_at;
                }
                store.put(toWrite);
            };
            getReq.onerror = function() { try { tx.abort(); } catch (e) {} };
            tx.oncomplete = function() { resolve(); };
            tx.onerror = function() { reject(tx.error || new Error('Failed to save workspace meta')); };
            tx.onabort = function() { reject(tx.error || new Error('Failed to save workspace meta')); };
        } catch (e) { reject(e); }
    });
}

// Atomically update only workspace recency. The get happens inside the same
// readwrite transaction as the put, so unrelated fields always come from the
// freshest committed row and the Promise resolves only after commit.
async function touchWorkspaceLastUsed(repo, usedAt) {
    var database = await openDatabase();
    return new Promise(function(resolve, reject) {
        var tx;
        var found = false;
        try {
            tx = database.transaction([workspaceMetaStoreName], 'readwrite');
            var store = tx.objectStore(workspaceMetaStoreName);
            var getReq = store.get(repo);
            getReq.onsuccess = function() {
                var current = getReq.result;
                if (!current) return;
                found = true;
                current.last_used_at = Math.max(Number(current.last_used_at) || 0, Number(usedAt) || Date.now());
                store.put(current);
            };
            getReq.onerror = function() { try { tx.abort(); } catch (e) {} };
            tx.oncomplete = function() { resolve(found); };
            tx.onerror = function() { reject(tx.error || new Error('Failed to update workspace recency')); };
            tx.onabort = function() { reject(tx.error || new Error('Failed to update workspace recency')); };
        } catch (e) { reject(e); }
    });
}

// S8B-01: targeted read-modify-write of ONE workspace_meta row inside a single
// readwrite tx - fields written concurrently by other callers survive.
// mutator(current) may return false to skip the put. Resolves true iff written.
async function patchWorkspaceMeta(repo, mutator) {
    var database = await openDatabase();
    return new Promise(function(resolve, reject) {
        var tx, written = false;
        try {
            tx = database.transaction([workspaceMetaStoreName], 'readwrite');
            var store = tx.objectStore(workspaceMetaStoreName);
            var getReq = store.get(repo);
            getReq.onsuccess = function() {
                var current = getReq.result;
                if (!current) return;
                var r;
                try { r = mutator(current); } catch (e) { try { tx.abort(); } catch (e2) {} return; }
                if (r === false) return;
                written = true;
                store.put(current);
            };
            getReq.onerror = function() { try { tx.abort(); } catch (e) {} };
            tx.oncomplete = function() { resolve(written); };
            tx.onerror = function() { reject(tx.error || new Error('Failed to patch workspace meta')); };
            tx.onabort = function() { reject(tx.error || new Error('Failed to patch workspace meta')); };
        } catch (e) { reject(e); }
    });
}

// ---- Content-addressed blob helpers (workspace_blobs store) ----

// Idempotent put: git blobs are immutable (same sha == same bytes), so a
// blind put never corrupts an existing entry. Awaits tx completion so
// callers can rely on the blob being durable before stripping rows.
// Returns true on success, false on failure (e.g. quota) so callers can
// decide not to strip inline content when the blob is not durable.
async function putWorkspaceBlob(sha, content) {
    try {
        var database = await openDatabase();
        var tx = database.transaction([workspaceBlobsStoreName], 'readwrite');
        tx.objectStore(workspaceBlobsStoreName).put({ sha: sha, content: content });
        await new Promise(function(resolve, reject) {
            tx.oncomplete = resolve;
            tx.onerror = function() { reject(tx.error); };
            // A tx can abort with NO bubbled request error (e.g. forced close
            // during another connection's versionchange) — without this the
            // awaited Promise would hang forever and stall the write loop.
            tx.onabort = function() { reject(tx.error || new DOMException('Transaction aborted', 'AbortError')); };
        });
        return true;
    } catch (e) { console.error('Failed to save workspace blob:', e); return false; }
}

// Batch lookup: returns a map { sha: content } containing only the shas
// that exist in the blob store. Dedupes input; one readonly tx with
// parallel gets.
async function getWorkspaceBlobsBySha(shas) {
    var out = {};
    try {
        var unique = [];
        var seen = {};
        for (var i = 0; i < (shas || []).length; i++) {
            var s = shas[i];
            if (s && !seen[s]) { seen[s] = true; unique.push(s); }
        }
        if (!unique.length) return out;
        var database = await openDatabase();
        var tx = database.transaction([workspaceBlobsStoreName], 'readonly');
        var store = tx.objectStore(workspaceBlobsStoreName);
        var promises = unique.map(function(sha) {
            return new Promise(function(resolve) {
                var req = store.get(sha);
                req.onsuccess = function() {
                    if (req.result && req.result.content != null) out[sha] = req.result.content;
                    resolve();
                };
                req.onerror = function() { resolve(); };
            });
        });
        await Promise.all(promises);
    } catch (e) { /* best-effort: return what we have */ }
    return out;
}

// Garbage-collect orphaned blobs: keep every sha referenced by ANY
// workspace_files row across all repos (including stubs and dirty rows —
// stub blobs may exist from other clones and stay reusable). Returns the
// number of deleted blobs; never throws.
async function gcWorkspaceBlobs() {
    try {
        var database = await openDatabase();
        // Atomic mark-and-sweep in ONE readwrite tx spanning BOTH stores: the
        // keep-set is built by reading workspace_files INSIDE the same tx that
        // sweeps workspace_blobs. setWorkspaceFile / setWorkspaceFileIf write
        // the blob AND its referencing row in ONE readwrite tx over both
        // stores (_wsPutRowTx), so IDB serializes them against this sweep:
        // either the row is committed before the mark (blob kept) or the
        // blob is written after the sweep (nothing to collect).
        var tx = database.transaction([workspaceFilesStoreName, workspaceMetaStoreName, workspaceBlobsStoreName], 'readwrite');
        var filesStore = tx.objectStore(workspaceFilesStoreName);
        var metaStore = tx.objectStore(workspaceMetaStoreName);
        var blobStore = tx.objectStore(workspaceBlobsStoreName);
        var deleted = 0;
        return await new Promise(function(resolve, reject) {
            // MARK: keep every sha referenced by ANY workspace_files row
            // (stubs and dirty rows included — their blobs stay reusable),
            // PLUS every PR diff-snapshot sha referenced from workspace_meta
            // (meta.prs[].files[].old_sha/new_sha — written by wsPush, read
            // by the sidebar's merged-PR diff). Those blobs have no
            // workspace_files row once the fork workspace is deleted on
            // merge, so sweeping by files alone would collect them.
            var keep = {};
            var metasReq = metaStore.getAll();
            metasReq.onsuccess = function() {
                var metas = metasReq.result || [];
                for (var mi = 0; mi < metas.length; mi++) {
                    var prs = metas[mi] && metas[mi].prs;
                    if (!Array.isArray(prs)) continue;
                    for (var pi = 0; pi < prs.length; pi++) {
                        var pfs = prs[pi] && prs[pi].files;
                        if (!Array.isArray(pfs)) continue;
                        for (var fi = 0; fi < pfs.length; fi++) {
                            if (!pfs[fi]) continue;
                            if (pfs[fi].old_sha) keep[pfs[fi].old_sha] = true;
                            if (pfs[fi].new_sha) keep[pfs[fi].new_sha] = true;
                        }
                    }
                }
            };
            metasReq.onerror = function() { reject(metasReq.error); };
            var filesReq = filesStore.getAll();
            filesReq.onsuccess = function() {
                var rows = filesReq.result || [];
                for (var i = 0; i < rows.length; i++) {
                    if (rows[i] && rows[i].sha) keep[rows[i].sha] = true;
                }
                // SWEEP: delete blobs not in the keep-set within the SAME tx.
                // (Request ordering guarantees the metasReq.onsuccess above ran
                // first — IDB delivers results in request-issue order — so the
                // keep-set already contains the PR snapshot shas here.)
                var cursorReq = blobStore.openCursor();
                cursorReq.onsuccess = function(ev) {
                    var cursor = ev.target.result;
                    if (!cursor) return; // exhausted — tx commits, oncomplete resolves
                    if (!keep[cursor.key]) {
                        cursor.delete();
                        deleted++;
                    }
                    cursor.continue();
                };
                cursorReq.onerror = function() { reject(cursorReq.error); };
            };
            filesReq.onerror = function() { reject(filesReq.error); };
            // Resolve only after the tx COMMITS (deletes durable) — this also
            // fixes the prior resolve-on-cursor-exhaustion that returned the
            // count before the deletes were committed.
            tx.oncomplete = function() { resolve(deleted); };
            tx.onerror = function() { reject(tx.error); };
            tx.onabort = function() { reject(tx.error || new DOMException('Transaction aborted', 'AbortError')); };
        });
    } catch (e) { return 0; }
}

// Internal: re-attach blob content to workspace_files rows fetched from
// IndexedDB so upper layers keep seeing inline original_content/content.
// Rows that are dirty keep their inline overlay content; clean rows get
// content mirrored from the blob. Deleted tombstones ARE resolved too —
// wsDiscard restores them from original_content (and they are always
// dirty, so the self-heal below can never demote them). If a blob is
// missing for a clean row (e.g. partially-failed GC), self-heal by
// reverting the row to a stub so the next read re-hydrates from GitHub
// by sha.
async function _resolveWorkspaceRows(rows) {
    var need = [];
    for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        if (r && r.original_content == null && r.sha && !r.stub) need.push(r.sha);
    }
    if (!need.length) return rows;
    var blobs = await getWorkspaceBlobsBySha(need);
    for (var j = 0; j < rows.length; j++) {
        var row = rows[j];
        if (!row || row.original_content != null || !row.sha || row.stub) continue;
        var blob = blobs[row.sha];
        if (blob !== undefined) {
            row.original_content = blob;
            if (!row.dirty && row.content == null) row.content = blob;
        } else if (!row.dirty) {
            // Blob missing — self-heal: demote to stub; wsHydrate will
            // re-fetch the content from GitHub by sha on next access.
            row.stub = true;
            row.content = null;
        }
    }
    return rows;
}

async function getWorkspaceFile(repo, path) {
    try {
        var database = await openDatabase();
        var tx = database.transaction([workspaceFilesStoreName], 'readonly');
        var store = tx.objectStore(workspaceFilesStoreName);
        var index = store.index('repo_path');
        var request = index.get([repo, path]);
        var row = await new Promise(function(resolve) {
            request.onsuccess = function() { resolve(request.result || null); };
            request.onerror = function() { resolve(null); };
        });
        if (!row) return null;
        await _resolveWorkspaceRows([row]);
        return row;
    } catch (e) { return null; }
}

// Revision fingerprint of a workspace_files row for compare-and-swap. Works on
// RAW rows (content stripped to the blob store) and RESOLVED rows alike: clean
// content is identified by its sha, dirty content travels inline. `stub` is
// deliberately excluded (_resolveWorkspaceRows may self-heal it in memory).
// null/undefined row → null ("row must be absent").
function _wsRowRevision(row) {
    if (!row) return null;
    return JSON.stringify([row.dirty ? 1 : 0, row.deleted ? 1 : 0, row.sha || null,
        row.last_modified_at || null, row.last_modified_by_chat_id || null,
        row.dirty ? (row.content == null ? null : String(row.content)) : null,
        // Rm4 (#959): push-tracking stamps (H7 push-retry) must be CAS-visible,
        // or a stale-snapshot writer silently restores old pushed_shas.
        row.pushed_pr == null ? null : row.pushed_pr,
        Array.isArray(row.pushed_shas) ? row.pushed_shas.slice() : (row.pushed_shas == null ? null : row.pushed_shas),
        row.changed_since_push == null ? null : !!row.changed_since_push]);
}

// Delete one workspace_files row by primary key. The single delete call site
// for the store (write-site ratchet) — shared by deleteWorkspaceFileRowsIn and
// the CAS delete arm of _wsPutRowTx.
function _wsDeleteFileRowIn(store, key) {
    return store.delete(key);
}

// ONE readwrite tx over workspace_files (+ workspace_blobs when the row carries
// pristine content): optional compare-and-swap check, blob put, row put (or
// row delete when file === null). Blob + row commit atomically, so the
// fire-and-forget gcWorkspaceBlobs can never sweep a just-written blob before
// its row references it (H8). opts.check(currentRaw) → false aborts the write
// and resolves {ok:false, conflict:true, current}. opts.repo/opts.path locate
// the current row (default: file.repo/file.path). On a blob-store failure
// (e.g. quota) retries once row-only with inline content (legacy behavior).
async function _wsPutRowTx(file, opts) {
    opts = opts || {};
    var repo = opts.repo != null ? opts.repo : (file && file.repo);
    var path = opts.path != null ? opts.path : (file && file.path);
    var withBlob = !!(file && file.sha && file.original_content != null);
    function stripped() {
        var s = Object.assign({}, file);
        delete s.original_content;
        if (!file.dirty && file.content === file.original_content) delete s.content;
        return s;
    }
    async function attempt(useBlob) {
        var database = await openDatabase();
        var stores = useBlob ? [workspaceFilesStoreName, workspaceBlobsStoreName] : [workspaceFilesStoreName];
        var tx = database.transaction(stores, 'readwrite');
        var fstore = tx.objectStore(workspaceFilesStoreName);
        var outcome = { ok: true };
        return await new Promise(function(resolve, reject) {
            function write(current) {
                if (file === null) {
                    if (current) _wsDeleteFileRowIn(fstore, current.id);
                    return;
                }
                if (useBlob) tx.objectStore(workspaceBlobsStoreName).put({ sha: file.sha, content: file.original_content });
                fstore.put(useBlob ? stripped() : file);
            }
            if (opts.check || file === null) {
                var req = fstore.index('repo_path').get([repo, path]);
                req.onsuccess = function() {
                    var current = req.result || null;
                    if (opts.check && !opts.check(current)) { outcome = { ok: false, conflict: true, current: current }; return; }
                    write(current);
                };
                req.onerror = function() { reject(req.error); };
            } else {
                write(null);
            }
            tx.oncomplete = function() { resolve(outcome); };
            tx.onerror = function() { reject(tx.error); };
            // A tx can abort with NO bubbled request error (e.g. forced close
            // during another connection's versionchange) — without this the
            // awaited Promise would hang forever and stall the write loop.
            tx.onabort = function() { reject(tx.error || new DOMException('Transaction aborted', 'AbortError')); };
        });
    }
    try { return await attempt(withBlob); }
    catch (e) {
        if (!withBlob) throw e;
        // blob put failed (e.g. quota) — keep inline content rather than
        // stripping a row whose blob is not durable.
        return await attempt(false);
    }
}

async function setWorkspaceFile(file) {
    try {
        // Content-addressed storage: pristine content is stored ONCE per sha in
        // the blob store and stripped from the persisted row (a CLONE — the
        // caller's in-memory object keeps its inline content). Blob + row are
        // written in ONE transaction (see _wsPutRowTx).
        await _wsPutRowTx(file, null);
    } catch (e) { console.error('Failed to save workspace file:', e); }
}

// Transactional compare-and-swap for ONE workspace_files row. Inside a single
// readwrite tx: re-read the row at (repo, path) and write `newRow` (or DELETE
// the row when newRow === null) ONLY if its _wsRowRevision still equals that
// of `expected` (expected === null → the row must be absent). Safe across
// realms (page + service worker share the IDB), unlike an in-memory mutex.
// Returns {ok:true} | {ok:false, conflict:true, current: <resolved row|null>}
// | {ok:false, error}. Never throws.
async function setWorkspaceFileIf(repo, path, expected, newRow) {
    var want = _wsRowRevision(expected);
    try {
        var res = await _wsPutRowTx(newRow, { repo: repo, path: path, check: function(current) { return _wsRowRevision(current) === want; } });
        if (res && res.conflict && res.current) await _resolveWorkspaceRows([res.current]);
        return res;
    } catch (e) {
        console.error('Failed to CAS workspace file:', e);
        return { ok: false, error: (e && e.message) || String(e) };
    }
}

async function getAllWorkspaceFiles(repo) {
    try {
        var database = await openDatabase();
        var tx = database.transaction([workspaceFilesStoreName], 'readonly');
        var store = tx.objectStore(workspaceFilesStoreName);
        var index = store.index('repo');
        var request = index.getAll(repo);
        var rows = await new Promise(function(resolve) {
            request.onsuccess = function() { resolve(request.result || []); };
            request.onerror = function() { resolve([]); };
        });
        return await _resolveWorkspaceRows(rows);
    } catch (e) { return []; }
}

// Returns RAW rows for every workspace file across all clones — post-v13
// these usually lack inline content (it lives in workspace_blobs). Used by
// clone's legacy-row scan.
async function getAllWorkspaceFilesAllRepos() {
    try {
        var database = await openDatabase();
        var tx = database.transaction([workspaceFilesStoreName], 'readonly');
        var store = tx.objectStore(workspaceFilesStoreName);
        var request = store.getAll();
        return new Promise(function(resolve) {
            request.onsuccess = function() { resolve(request.result || []); };
            request.onerror = function() { resolve([]); };
        });
    } catch (e) { return []; }
}

// ─── Workspace-store delete primitives (write-site ratchet: ONE delete
// site per store) ───
// Every removal of workspace_files / workspace_meta rows routes through
// these two transaction-scoped helpers — the standalone best-effort wrappers
// (deleteWorkspaceFiles / deleteWorkspaceMeta) and the atomic
// deleteLocalWorkspaceData below all share them, so the per-file
// idbStoreDelete count stays at its baseline and a new ad-hoc delete call
// anywhere still trips the ratchet for review.

// Queue deletes for every workspace_files row of `repo` on `tx` (a readwrite
// transaction that includes workspaceFilesStoreName). Resolves with the
// deleted-key count once the deletes are queued (they commit with `tx`);
// rejects if the key scan fails.
function deleteWorkspaceFileRowsIn(tx, repo) {
    return new Promise(function(resolve, reject) {
        var store = tx.objectStore(workspaceFilesStoreName);
        var request = store.index('repo').getAllKeys(repo);
        request.onsuccess = function() {
            var keys = request.result || [];
            keys.forEach(function(k) { _wsDeleteFileRowIn(store, k); });
            resolve(keys.length);
        };
        request.onerror = function() { reject(request.error || new Error('Failed to enumerate workspace files')); };
    });
}

// Queue the delete of the workspace_meta row of `repo` on `tx` (a readwrite
// transaction that includes workspaceMetaStoreName).
function deleteWorkspaceMetaRowIn(tx, repo) {
    tx.objectStore(workspaceMetaStoreName).delete(repo);
}

async function deleteWorkspaceFiles(repo) {
    try {
        var database = await openDatabase();
        var tx = database.transaction([workspaceFilesStoreName], 'readwrite');
        return await deleteWorkspaceFileRowsIn(tx, repo);
    } catch (e) { return 0; }
}

async function deleteWorkspaceMeta(repo) {
    try {
        var database = await openDatabase();
        var tx = database.transaction([workspaceMetaStoreName], 'readwrite');
        deleteWorkspaceMetaRowIn(tx, repo);
    } catch (e) {}
}

// Atomically remove one LOCAL workspace (metadata + file rows) and resolve only
// after IndexedDB commits. Unlike the legacy best-effort wrappers above, this
// rejects transaction/request failures so user-facing delete flows can restore
// their optimistic UI instead of leaving Settings and the header out of sync.
// Both stores are removed through the shared primitives in ONE transaction.
async function deleteLocalWorkspaceData(repo) {
    var database = await openDatabase();
    return new Promise(function(resolve, reject) {
        var tx;
        try {
            tx = database.transaction([workspaceFilesStoreName, workspaceMetaStoreName], 'readwrite');
            deleteWorkspaceMetaRowIn(tx, repo);
            deleteWorkspaceFileRowsIn(tx, repo).catch(function() {
                try { tx.abort(); } catch (e) {}
            });
            tx.oncomplete = function() { resolve(); };
            tx.onerror = function() { reject(tx.error || new Error('Failed to delete local workspace')); };
            tx.onabort = function() { reject(tx.error || new Error('Failed to delete local workspace')); };
        } catch (e) {
            reject(e);
        }
    });
}

// H9: atomic "delete this workspace unless it has local work" (merged-branch
// auto-delete). ONE readwrite transaction over workspace_files +
// workspace_meta: read every file row of `repo` via the 'repo' index; if any
// row is dirty (tombstones are dirty too) and not ignored by `isIgnoredFn`
// (gitignored build output etc.; called as isIgnoredFn(path, row) — must be
// synchronous), write NOTHING and resolve
// {kept:true, dirty:[paths]}; otherwise queue the deletes of all file rows AND
// the meta row on the same tx and resolve {kept:false, deleted:true, count}
// after commit. Because the check and the deletes share one transaction, a
// concurrent write (another realm, the SW, a parallel tool call) either lands
// before it (seen as dirty → kept) or after it (on a deleted workspace) — it
// can never be silently swept by the delete. Blob GC stays with the caller
// (gcWorkspaceBlobs is best-effort / fire-and-forget, as before). Rejects on
// transaction failure (nothing is deleted in that case).
async function deleteWorkspaceIfClean(repo, isIgnoredFn) {
    var database = await openDatabase();
    return new Promise(function(resolve, reject) {
        var tx, outcome = null;
        try {
            tx = database.transaction([workspaceFilesStoreName, workspaceMetaStoreName], 'readwrite');
            var req = tx.objectStore(workspaceFilesStoreName).index('repo').getAll(repo);
            req.onsuccess = function() {
                var rows = req.result || [];
                var dirty = [];
                rows.forEach(function(r) {
                    if (!r || !r.dirty) return;
                    var ign = false;
                    // A throwing filter is treated as NOT ignored (keep = safe).
                    // The live row is passed too, so a caller (delete_workspace
                    // force) can refuse rows by owner inside this transaction.
                    try { ign = typeof isIgnoredFn === 'function' && !!isIgnoredFn(r.path, r); } catch (e) { ign = false; }
                    if (!ign) dirty.push(r.path);
                });
                if (dirty.length > 0) { outcome = { kept: true, deleted: false, dirty: dirty }; return; }
                outcome = { kept: false, deleted: true, count: rows.length };
                deleteWorkspaceMetaRowIn(tx, repo);
                deleteWorkspaceFileRowsIn(tx, repo).catch(function() {
                    try { tx.abort(); } catch (e) {}
                });
            };
            req.onerror = function() { reject(req.error || new Error('Failed to scan workspace files')); };
            tx.oncomplete = function() { resolve(outcome || { kept: true, deleted: false, dirty: [] }); };
            tx.onerror = function() { reject(tx.error || new Error('Failed to delete workspace')); };
            tx.onabort = function() { reject(tx.error || new Error('Failed to delete workspace')); };
        } catch (e) {
            reject(e);
        }
    });
}

// GitHub settings helpers
var _githubUser = null; // cached { login, avatar_url, name }

async function loadGitHubSettings() {
    var data = await new Promise(function(r) { chrome.storage.local.get(['githubToken', 'githubInstanceUrl', 'githubUser'], r); });
    _githubUser = data.githubUser || null;
    return { token: data.githubToken || '', instanceUrl: data.githubInstanceUrl || 'https://github.com', user: _githubUser };
}

async function saveGitHubSettings(token, instanceUrl, user) {
    _githubUser = user;
    await new Promise(function(r) { chrome.storage.local.set({ githubToken: token, githubInstanceUrl: instanceUrl, githubUser: user }, r); });
}

async function clearGitHubSettings() {
    _githubUser = null;
    await new Promise(function(r) { chrome.storage.local.remove(['githubToken', 'githubInstanceUrl', 'githubUser'], r); });
}

function validateGitHubToken(token, instanceUrl) {
    return new Promise(function(resolve) {
        chrome.runtime.sendMessage({ type: 'github-validate-token', token: token, instanceUrl: instanceUrl }, function(response) {
            if (chrome.runtime.lastError) { resolve({ ok: false, error: chrome.runtime.lastError.message }); return; }
            resolve(response || { ok: false, error: 'No response' });
        });
    });
}

// Deploy directory handle (File System Access API, extension only)
var _deployDirHandle = null;

// S0B3-02: the persisted row, re-read on every call so a folder cleared or
// replaced from another realm is noticed. Rejects on an IDB error.
async function _readDeployDirRow() {
    var database = await openDatabase();
    var request = database.transaction([settingsStoreName], 'readonly').objectStore(settingsStoreName).get('deployDirHandle');
    var result = await new Promise(function(resolve, reject) {
        request.onsuccess = function() { resolve(request.result); };
        request.onerror = function() { reject(request.error || new Error('deployDirHandle read failed')); };
    });
    return (result && result.value) || null;
}

// S0B3-02: readwrite permission of a stored handle, queried on EVERY call.
// requestPermission (rejected without a user gesture) only when interactive.
async function _deployDirPermissionOf(h, interactive) {
    var p;
    try { p = await h.queryPermission({ mode: 'readwrite' }); } catch (e) { p = 'denied'; }
    if (p === 'prompt' && interactive && typeof h.requestPermission === 'function') {
        try { p = await h.requestPermission({ mode: 'readwrite' }); } catch (e) { p = 'denied'; }
    }
    return p;
}

// S0B3-02: the connected handle, or null without a stored handle or a
// readwrite grant (a grant revoked mid-session reads as disconnected).
// TB-4: null does not say which; callers that must tell "no folder" from
// "grant lapsed" (wsDeploy, the Settings button) ask getDeployDirStatus().
// Passive by default — never prompts; { interactive: true } (only from a
// user-gesture continuation) may show the browser permission prompt.
async function getDeployDirHandle(opts) {
    var h;
    try { h = await _readDeployDirRow(); } catch (e) { h = _deployDirHandle; }
    if (!h || typeof h.queryPermission !== 'function') { _deployDirHandle = null; return null; }
    if ((await _deployDirPermissionOf(h, !!(opts && opts.interactive))) !== 'granted') { _deployDirHandle = null; return null; }
    return (_deployDirHandle = h);
}

// S0B3-02: passive status for Settings (never prompts): { state: 'none' }
// without a stored handle, else { state: 'granted'|'prompt'|'denied', name }.
async function getDeployDirStatus() {
    var h;
    try { h = await _readDeployDirRow(); } catch (e) { h = _deployDirHandle; }
    if (!h || typeof h.queryPermission !== 'function') return { state: 'none' };
    return { state: await _deployDirPermissionOf(h, false), name: h.name };
}

// S0B-14: persist FIRST (withStore rejects on a failed/aborted commit —
// setSetting would swallow it) and only then cache, so a failed persist
// never looks connected. S0B3-01 (R-C4d #4): a boolean foreignOk writes the
// consent row in the SAME transaction.
async function setDeployDirHandle(handle, foreignOk) {
    await withStore([settingsStoreName], 'readwrite', function(tx) {
        tx.objectStore(settingsStoreName).put({ key: 'deployDirHandle', value: handle });
        if (typeof foreignOk === 'boolean') tx.objectStore(settingsStoreName).put({ key: 'deployDirForeignOk', value: foreignOk });
    });
    _deployDirHandle = handle;
}

// S0B3-04: explicit user Disconnect — deletes ONLY the extension's own
// stored folder reference (the folder on disk is untouched), then drops the
// cache. Other realms re-read the row (S0B3-02), so it propagates.
// S0B3-01: the foreign-folder consent row goes with it.
async function clearDeployDirHandle() {
    await withStore([settingsStoreName], 'readwrite', function(tx) {
        tx.objectStore(settingsStoreName).delete('deployDirHandle');
        tx.objectStore(settingsStoreName).delete('deployDirForeignOk');
    });
    _deployDirHandle = null;
}

// S0B-14: only a user cancel (AbortError) returns null; any other picker or
// persist error propagates so the caller can report it.
async function pickDeployDir() {
    var handle;
    try {
        handle = await window.showDirectoryPicker({ id: 'appagent-deploy-dir', mode: 'readwrite' });
    } catch (e) {
        if (e && e.name === 'AbortError') return null;
        throw e;
    }
    // S0B3-01: deploy overwrites the folder's root files and prunes stale
    // ones (icons/), so a folder that does not look like an AppAgent build
    // needs an explicit confirm; cancel stores nothing.
    var info = {};
    var ident = await checkDeployDirIdentity(handle, info);
    // R-C4d #3: both names are untrusted text inside the confirm's HTML.
    var esc = function(s) { s = String(s); return typeof escapeHtml === 'function' ? escapeHtml(s) : s.replace(/[&<>"']/g, function(c) { return '&#' + c.charCodeAt(0) + ';'; }); };
    if (ident === 'foreign' && !(await showConfirmModal(t('Use this folder?'),
        t('The folder "{folder}" does not look like an AppAgent build (manifest: "{manifest}"). Deploy and Reload overwrite its root files (manifest.json, app.html, ...) and delete files in its icons/ folder that are not part of the build. Use it anyway?',
            { folder: esc(handle.name || '?'), manifest: esc(info.name || t('none')) }),
        'danger'))) return null;
    // R-C4d #1: an EMPTY folder is consented too — the build's icons/ deploy
    // makes it non-empty (still no manifest) before the root deploy re-checks.
    await setDeployDirHandle(handle, ident === 'foreign' || ident === 'empty');
    return handle;
}

// S0B3-01: read-only identity probe of a deploy folder (never writes; reads
// only manifest.json, plus _locales/<default_locale>/messages.json when the
// folder manifest name is a __MSG_ placeholder). 'unknown' = no API to tell (callers proceed), 'empty',
// 'match' (same manifest key, else same name, else — only when manifest.json
// is missing, unparseable or nameless — the sw-bundle.js + app.html build
// markers) or 'foreign'. info.name = the folder manifest name (localized
// when it is a __MSG_key__ that resolves from the folder's _locales).
// __MSG_key__ names (chrome.i18n manifests) on EITHER side are resolved first
// (running side: chrome.i18n.getMessage; folder side: _locales/<default_locale>/
// messages.json in the folder, read-only). A name that is — or was — a
// __MSG_ placeholder never decides 'foreign' on its own: a match still
// matches, anything else falls through to the build-marker check.
// `[_]` (not `_`) keeps the SW-bundle scanner from reading `__MSG_(` as a call.
var _DEPLOY_MSG_NAME_RE = /^__MSG[_](\w+)__$/;
function _deployMsgLookup(catalog, key) {
    if (!catalog || typeof catalog !== 'object') return null;
    var lk = String(key).toLowerCase();
    for (var k in catalog) {
        if (Object.prototype.hasOwnProperty.call(catalog, k) && k.toLowerCase() === lk) {
            var e = catalog[k];
            return e && typeof e.message === 'string' && e.message ? e.message : null;
        }
    }
    return null;
}
async function _resolveDeployDirMsgName(handle, manifest, name) {
    var mm = _DEPLOY_MSG_NAME_RE.exec(name || '');
    if (!mm) return name;
    var loc = manifest && manifest.default_locale;
    if (typeof loc !== 'string' || !/^[A-Za-z]{2,3}(_[A-Za-z0-9]{2,3})?$/.test(loc) || typeof handle.getDirectoryHandle !== 'function') return null;
    try {
        var ld = await (await handle.getDirectoryHandle('_locales')).getDirectoryHandle(loc);
        var f = await (await ld.getFileHandle('messages.json')).getFile();
        return _deployMsgLookup(JSON.parse(await f.text()), mm[1]);
    } catch (e) { return null; }
}
function _resolveRunningMsgName(name) {
    var mm = _DEPLOY_MSG_NAME_RE.exec(name || '');
    if (!mm) return name;
    try {
        var v = (typeof chrome !== 'undefined' && chrome && chrome.i18n && typeof chrome.i18n.getMessage === 'function') ? chrome.i18n.getMessage(mm[1]) : '';
        return typeof v === 'string' && v ? v : null;
    } catch (e) { return null; }
}
async function checkDeployDirIdentity(handle, info) {
    info = info || {};
    if (!handle || typeof handle.entries !== 'function' || typeof handle.getFileHandle !== 'function') return 'unknown';
    if (typeof chrome === 'undefined' || !chrome || !chrome.runtime || typeof chrome.runtime.getManifest !== 'function') return 'unknown';
    var any = false;
    for await (var _entry of handle.entries()) { any = true; break; }
    if (!any) return 'empty';
    var own = chrome.runtime.getManifest() || {}, theirs = null;
    try {
        var mf = await (await handle.getFileHandle('manifest.json')).getFile();
        theirs = JSON.parse(await mf.text());
    } catch (e) { theirs = null; }
    if (theirs && typeof theirs.name === 'string') info.name = theirs.name;
    if (theirs && own.key && theirs.key) return own.key === theirs.key ? 'match' : 'foreign';
    if (theirs && own.name && theirs.name === own.name) return 'match';
    var ownMsg = _DEPLOY_MSG_NAME_RE.test(own.name || ''), theirMsg = !!theirs && _DEPLOY_MSG_NAME_RE.test(theirs.name || '');
    if (ownMsg || theirMsg) {
        var ownName = _resolveRunningMsgName(own.name);
        var theirName = theirMsg ? await _resolveDeployDirMsgName(handle, theirs, theirs.name) : theirs && theirs.name;
        if (theirMsg && theirName) info.name = theirName;
        if (ownName && theirName && ownName === theirName) return 'match';
        // Placeholder name unresolved or different: the name is not evidence
        // either way — fall through to the build markers below.
    } else if (theirs && typeof theirs.name === 'string' && theirs.name) {
        // R-C4d #2: an explicit (plain) manifest-name mismatch stays 'foreign'.
        return 'foreign';
    }
    async function has(n) { try { await handle.getFileHandle(n); return true; } catch (e) { return false; } }
    if ((await has('sw-bundle.js')) && (await has('app.html'))) return 'match';
    return 'foreign';
}

// ═══ FLUX-6 (dual-realm persister): chat-row field ownership ═══════════
// SHARED into both bundles (WORKER_SHARED_FILES, build/build.js) — ONE
// implementation consumed by BOTH realms' put paths, so the merge rules
// cannot drift the way per-realm twins can.
//
// Both realms run full-row upsert persisters over the same IDB rows (page:
// ui/070-dashboard-ui.js; SW: worker/115-storage.js). Any field NOT merged
// at put time is last-writer-wins between realms: a realm whose in-memory
// copy is stale silently reverts the other realm's persisted work. The lane
// fields (CHAT_META_* twins + title pair + pausedByUser) are already merged
// by _preservePageChatFields (SW) / _preserveSwOwnedChatMeta (page). This
// table + _mergeChatRowForPut extend that protection to the remaining
// multi-writer fields and to FUTURE fields (omission safety).
//
// OWNERSHIP TABLE (documentation — enforced by the helpers below + the
// realm-specific lane preservers; update this when adding a chat-row field):
//   id                : immutable key — never merged.
//   messages          : SW authors nearly all rows (loop, send handler,
//                       injections); page authors pending prompt_user /
//                       approval rows + removes transient parked_tool rows;
//                       the loop realm POPS the trailing in-flight assistant
//                       row on user abort / throttle retry / stream error
//                       (app/030-agent-loop.js:1082/1126/1164 — both realms).
//                       Put rule: append-tail preservation (below); the
//                       preserved tail drops parked_tool AND isStreaming
//                       rows so deliberate trailing removals stick.
//   displays          : SW eager-creates entries; page stamps _toggledAt on
//                       checklist toggles. Put rule: per-id union, newest
//                       _toggledAt wins (was SW-only FLUX-QW7; now both).
//   title/titleProvisional/titleUpdatedAt + CHAT_META_TS_FIELDS +
//   CHAT_META_FLAG_FIELDS: SW-canonical lane (FLUX-4C/T1/P1) — merged by
//                       the realm lane preservers BEFORE this helper runs.
//   versionHistory    : both realms append; page legitimately FILTERS
//                       (undo/redo invalidation, ui/090:823/913) and CAPS
//                       (VERSION_HISTORY_CAP splices, tools/020:704,
//                       ui/090:102/129) — an id-union at put time would
//                       resurrect deliberately-removed entries, so it stays
//                       defined-vs-defined last-writer-wins (DOCUMENTED
//                       REMAINDER; in-memory protection: app/045 merge).
//   widgets           : SW creates, page edits (contentVersion bumps,
//                       mirrored via 'widget-persist') — copies converge
//                       over the bus; defined-vs-defined stays LWW
//                       (DOCUMENTED REMAINDER; in-memory: app/045 merge).
//   progressStateOverride, isTemporary, provider, same_as: DELETE-AS-CLEAR
//                       fields — cleared by `delete chat.<f>` + save
//                       (override clear: tools/120-actions.js:312; temp-chat
//                       promotion: app/040:257/330, app/030:1240, tools/080:90;
//                       model-stamp flip: core/097 _applyChatModelStamp), so
//                       the record LACKING them IS the authored clear.
//                       Excluded from the fill-gap — carrying them forward
//                       resurrected the stale value on the very save meant to
//                       clear it (immortal pr_merged badge; re-flagged
//                       temporary chats; provider+same_as coexisting).
//                       Trade-off: they lose cross-realm omission safety and
//                       converge via their event mirrors instead
//                       (app/036:924-926 override adopt; bus chat pushes).
//   everything else / FUTURE fields: fill-gap carry-forward — a field the
//                       put record LACKS but the stored row has is carried
//                       forward, so a field persisted by one realm is never
//                       silently DROPPED by the other realm's full-row put.
//                       Defined-vs-defined stays record-wins. '_'-prefixed
//                       runtime transients (_deleted, _payloadsEvicted,
//                       _dirtyWhileEvicted…) are never carried — and the
//                       put record itself sheds every '_'-prefixed key
//                       outside PERSISTED_CHAT_UNDERSCORE_FIELDS (the
//                       TRANSIENT-FLAG STRIP above extractChatPayloadsForPut).

// Fields the put-time merge must NOT touch generically: the identity key,
// the fields merged structurally below, and the lane fields owned by the
// realm-specific preservers. Reads the CHAT_META_* twins of WHICHEVER
// bundle this runs in, at call time (both bundles declare them).
function _chatRowPutHandledFields() {
    var h = { id: 1, messages: 1, displays: 1, widgetRenders: 1, title: 1, titleProvisional: 1 };
    // DELETE-AS-CLEAR fields (see ownership table): absence on the put record
    // IS the authored clear — the fill-gap would resurrect the deleted value
    // on the very save meant to clear it. Not lane fields; listed here solely
    // to exempt them from the fill-gap carry-forward.
    h.progressStateOverride = 1; h.isTemporary = 1; h.provider = 1; h.same_as = 1;
    try {
        CHAT_META_TS_FIELDS.forEach(function(f) { h[f] = 1; });
        CHAT_META_FLAG_FIELDS.forEach(function(f) { h[f] = 1; });
    } catch (e) { /* lists missing = lane fields fall back to fill-gap only */ }
    return h;
}

// Row identity for the messages prefix compare — STABLE keys only, never
// content for keyed rows (streaming legitimately grows the last row's
// content in place; tool rows flip status pending→done on the same row).
function _sameChatMsgIdentity(a, b) {
    if (!a || !b || a.role !== b.role) return false;
    var ka = a.id || a.toolCallId || a.promptId || null;
    var kb = b.id || b.toolCallId || b.promptId || null;
    if (ka || kb) return ka === kb;
    if (a.timestamp || b.timestamp) return a.timestamp === b.timestamp;
    if (typeof a.content === 'string' && typeof b.content === 'string') return a.content === b.content;
    return false;
}

// Append-tail preservation: the ONLY divergence this merges is "the stored
// row has EXTRA TRAILING rows and every record row identity-matches its
// stored counterpart" — i.e. the put realm's copy is a stale PREFIX of what
// the other realm appended (SW tool results vs a page save, page-persisted
// pending prompt rows vs an SW re-put). The record keeps its own (possibly
// in-place-mutated) prefix rows and gains the stored-only tail. ANY other
// divergence — edit, mid-array delete, reorder, equal/shorter stored — is an
// authored rewrite and the record wins wholesale (today's behavior).
// Transient page-flicker rows (role 'parked_tool', removed in-memory by
// app/036-agent-event-handlers-page.js) are dropped from the preserved tail
// so a once-persisted parked row cannot ride the disk row forever.
// Likewise stored tail rows still flagged isStreaming: an in-flight assistant
// row (created isStreaming:true, app/030:977) only reaches disk MID-stream
// (any same-realm save puts ALL chats), and the loop realm either completes
// it (isStreaming=false at app/030:1061/:1184 — the live row then sits in the
// put record's own prefix, never the tail) or deliberately POPS it on user
// abort / throttle retry / stream error (app/030:1082/1126/1164). A stored
// tail row still carrying isStreaming=true is therefore a dropped partial —
// preserving it resurrected aborted/errored partials forever, because the
// chat idles after the pop and no later authored save contradicted the
// stored row.
// Returns the merged array, or null when the record should win unchanged.
function _mergeChatMessagesForPut(rec, stored) {
    if (!Array.isArray(rec) || !Array.isArray(stored)) return null;
    if (stored.length <= rec.length) return null;
    for (var i = 0; i < rec.length; i++) {
        if (!_sameChatMsgIdentity(rec[i], stored[i])) return null;
    }
    var tail = [];
    for (var j = rec.length; j < stored.length; j++) {
        var sm = stored[j];
        if (!sm || sm.role === 'parked_tool' || sm.isStreaming === true) continue;
        tail.push(sm);
    }
    if (!tail.length) return null;
    return rec.concat(tail);
}

// Widget intent is a safety journal on an UNRESOLVED logical tool call, not
// ordinary prefix content. A queued page/worker save must not erase its durable
// marker even at equal lengths or when the incoming prefix otherwise wins.
// Authored removal/completion still wins: never append a missing call or carry
// intent onto a completed row. Different chats/calls never share this journal.
function _mergeWidgetIntentsForPut(rec, stored) {
    if (!Array.isArray(rec) || !Array.isArray(stored)) return null;
    var out = null;
    for (var i = 0; i < rec.length; i++) {
        var row = rec[i];
        if (!row || row.role !== 'tool' || !row._placeholder || !row.tool_call_id) continue;
        var prior = null;
        for (var j = stored.length - 1; j >= 0; j--) {
            var candidate = stored[j];
            if (candidate && candidate.role === 'tool' && candidate.tool_call_id === row.tool_call_id) { prior = candidate; break; }
        }
        if (!prior) continue;
        if (!prior._placeholder) {
            // Even a PRE-intent snapshot is stale once this same logical call
            // completed. Never let its unmarked placeholder erase the result
            // and make the enclosing program eligible for replay again.
            if (!out) out = rec.slice();
            out[i] = prior;
            continue;
        }
        if (!prior._widgetEvalDispatched) continue;
        var ids = Array.isArray(prior._widgetEvalIds) ? prior._widgetEvalIds.slice() : [];
        if (Array.isArray(row._widgetEvalIds)) row._widgetEvalIds.forEach(function(id) {
            if (ids.indexOf(id) === -1) ids.push(id);
        });
        if (!out) out = rec.slice();
        out[i] = Object.assign({}, row, { _widgetEvalDispatched: true,
            _widgetEvalRun: prior._widgetEvalRun, _widgetEvalIds: ids });
    }
    return out;
}

// Per-display union (FLUX-QW7 semantics, now shared): keep the base entry
// unless the other side's _toggledAt is STRICTLY newer; add other-only ids.
// Never mutates either map — returns a fresh merged map, or null when the
// base needs no change.
function _unionChatDisplaysForPut(base, other) {
    if (!other) return null;
    var merged = null;
    Object.keys(other).forEach(function(id) {
        var oe = other[id];
        var be = base && base[id];
        if (be && (((oe && oe._toggledAt) || 0) <= ((be && be._toggledAt) || 0))) return;
        if (!merged) merged = Object.assign({}, base || {});
        merged[id] = oe;
    });
    return merged;
}

// Put-time non-lane merge, called by BOTH realms' persisters AFTER their
// lane preserver, with the same `stored` row that preserver read. NEVER
// mutates `rec` in place (it may be the live in-memory chat object) —
// claims a shallow copy on first change, mirroring the preservers.
function _mergeChatRowForPut(rec, stored) {
    if (!rec || !stored) return rec;
    var out = rec;
    function claim() { if (out === rec) out = Object.assign({}, rec); return out; }
    // MSG-EVICT save guard (always on): a put record WITHOUT a messages
    // array (an evicted skeleton, or any partial row) never erases the stored
    // transcript — absence is never an authored clear for messages.
    if (!Array.isArray(rec.messages) && Array.isArray(stored.messages)) claim().messages = stored.messages;
    var mm = _mergeChatMessagesForPut(rec.messages, stored.messages);
    if (mm) claim().messages = mm;
    if (rec.id && rec.id === stored.id) {
        var intents = _mergeWidgetIntentsForPut(out.messages, stored.messages);
        if (intents) claim().messages = intents;
    }
    var md = _unionChatDisplaysForPut(rec.displays, stored.displays);
    if (md) claim().displays = md;
    // Per-turn widget render refs: same per-key union as displays (refs carry
    // _toggledAt), so a stale snapshot never drops an edit-turn render.
    var mr = _unionChatDisplaysForPut(rec.widgetRenders, stored.widgetRenders);
    if (mr) claim().widgetRenders = mr;
    // Omission safety for future fields: carry forward stored fields the
    // record lacks entirely (fill-gap only — a DEFINED record value wins).
    var handled = _chatRowPutHandledFields();
    Object.keys(stored).forEach(function(k) {
        if (handled[k] || k.charAt(0) === '_') return;
        if (out[k] === undefined) claim()[k] = stored[k];
    });
    // Thinking reset (resetChatReasoning, core/030-config.js): the newest reset
    // wins, and a stale realm's rows never write removed thinking back.
    var epoch = Math.max(rec.reasoningEpoch || 0, stored.reasoningEpoch || 0);
    if (epoch) {
        if (out.reasoningEpoch !== epoch) claim().reasoningEpoch = epoch;
        var kept = typeof dropStaleReasoningRows === 'function' ? dropStaleReasoningRows(out.messages, epoch) : null;
        if (kept) claim().messages = kept;
    }
    return out;
}
