// Skill Assets Management (XML/MD files stored in IndexedDB)
// Asset format: { id: 'skillId_filename', skillId: string, filename: string, type: 'xml'|'md', content: string }

async function saveSkillAsset(skillId, filename, type, content) {
    try {
        var database = await openDatabase();
        var transaction = database.transaction([skillAssetsStoreName], 'readwrite');
        var store = transaction.objectStore(skillAssetsStoreName);
        var asset = { id: skillId + '_' + filename, skillId: skillId, filename: filename, type: type, content: content };
        store.put(asset);
    } catch (e) {
        console.error('Failed to save skill asset:', e);
    }
}

async function getSkillAssets(skillId) {
    try {
        var database = await openDatabase();
        var transaction = database.transaction([skillAssetsStoreName], 'readonly');
        var store = transaction.objectStore(skillAssetsStoreName);
        var request = store.getAll();
        return new Promise(function(resolve) {
            request.onsuccess = function() {
                var results = (request.result || []).filter(function(a) { return a.skillId === skillId; });
                resolve(results);
            };
            request.onerror = function() { resolve([]); };
        });
    } catch (e) {
        console.error('Failed to get skill assets:', e);
        return [];
    }
}

async function getSkillAsset(skillId, filename) {
    try {
        var database = await openDatabase();
        var transaction = database.transaction([skillAssetsStoreName], 'readonly');
        var store = transaction.objectStore(skillAssetsStoreName);
        var request = store.get(skillId + '_' + filename);
        return new Promise(function(resolve) {
            request.onsuccess = function() { resolve(request.result || null); };
            request.onerror = function() { resolve(null); };
        });
    } catch (e) {
        return null;
    }
}

async function deleteSkillAsset(skillId, filename) {
    try {
        var database = await openDatabase();
        var transaction = database.transaction([skillAssetsStoreName], 'readwrite');
        var store = transaction.objectStore(skillAssetsStoreName);
        store.delete(skillId + '_' + filename);
    } catch (e) {
        console.error('Failed to delete skill asset:', e);
    }
}

async function deleteSkillAssets(skillId) {
    try {
        var assets = await getSkillAssets(skillId);
        var database = await openDatabase();
        var transaction = database.transaction([skillAssetsStoreName], 'readwrite');
        var store = transaction.objectStore(skillAssetsStoreName);
        assets.forEach(function(a) { store.delete(a.id); });
    } catch (e) {
        console.error('Failed to delete skill assets:', e);
    }
}

// Run fn(tx) inside ONE IndexedDB transaction. Resolves (with fn's return value)
// only on tx.oncomplete, i.e. after the writes are committed; rejects on
// error/abort, or if fn throws (the transaction is then aborted). Unlike the
// fire-and-forget helpers above, failures are never swallowed.
async function idbTx(stores, mode, fn) {
    var database = await openDatabase();
    return new Promise(function(resolve, reject) {
        var tx = database.transaction(stores, mode), out;
        tx.oncomplete = function() { resolve(out); };
        tx.onerror = tx.onabort = function(ev) {
            reject(tx.error || (ev && ev.target && ev.target.error) || new Error('IndexedDB transaction failed'));
        };
        try { out = fn(tx); } catch (e) { try { tx.abort(); } catch (_) {} reject(e); }
    });
}

// S0B-08 write-then-swap skill import: put the skill row and every staged asset,
// and delete this skill's stale assets, in ONE readwrite transaction. Resolves
// only after the commit; on any failure nothing is written, so the old row and
// assets stay intact. The in-memory skills map is published only after the
// commit. Callers cycle activation only after this resolves.
async function commitSkillImport(skill, assets) {
    await idbTx([skillsStoreName, skillAssetsStoreName], 'readwrite', function(tx) {
        var assetStore = tx.objectStore(skillAssetsStoreName), keep = {};
        tx.objectStore(skillsStoreName).put(skill);
        (assets || []).forEach(function(a) {
            var assetId = skill.id + '_' + a.filename;
            keep[assetId] = 1;
            assetStore.put({ id: assetId, skillId: skill.id, filename: a.filename, type: a.type, content: a.content });
        });
        var rq = assetStore.getAll();
        rq.onsuccess = function() {
            (rq.result || []).forEach(function(r) {
                if (r && r.skillId === skill.id && !keep[r.id]) assetStore.delete(r.id);
            });
        };
    });
    skills[skill.id] = skill; // publish only after commit
}

// Skill Tools - JS tools loaded from skill assets (run in isolated sandbox)
// JS Tool File Format (valid JS):
// ```
// var TOOL_DEFINITION = {
//     type: 'function',
//     function: {
//         name: 'tool_name',
//         description: 'Tool description',
//         parameters: { type: 'object', properties: {...}, required: [...] }
//     }
// };
//
// async function tool_name(args) {
//     // Runs in isolated sandbox - only executeTool() is available
//     // Call other tools via: await executeTool('servicenow_api', {...})
//     return { success: true, result: ... };
// }
// ```

var skillTools = {}; // { skillId: { toolName: { definition: {...}, code: string, name: string } } }

// Convert a JS object literal source string into JSON-parseable text.
// String-aware: it only quotes unquoted keys and strips trailing commas in
// CODE regions, never inside string literals. The previous naive regex pass
// corrupted any TOOL_DEFINITION whose description contained JS-like fragments
// (e.g. `{ results: [...] }`), because the regex would inject `"` chars into
// the middle of a string and break JSON.parse.
function jsObjectLiteralToJson(s) {
    var out = '';
    var i = 0;
    var n = s.length;
    var inStr = false;
    var strCh = '';
    var segStart = 0;

    function flushCode(end) {
        var seg = s.slice(segStart, end);
        seg = seg
            .replace(/([{,]\s*)([a-zA-Z_$][\w$]*)\s*:/g, '$1"$2":')
            .replace(/,(\s*[}\]])/g, '$1');
        out += seg;
    }

    function reencodeStringLiteral(lit) {
        var ch = lit.charAt(0);
        if (ch === '"') return lit; // already JSON-style
        // Single-quoted literal: convert to double-quoted, preserving escapes.
        var inner = lit.slice(1, -1);
        var res = '"';
        var k = 0;
        while (k < inner.length) {
            var c = inner.charAt(k);
            if (c === '\\') {
                var nxt = inner.charAt(k + 1);
                if (nxt === "'") { res += "'"; k += 2; continue; }
                res += '\\' + nxt;
                k += 2;
                continue;
            }
            if (c === '"') { res += '\\"'; k++; continue; }
            if (c === '\n') { res += '\\n'; k++; continue; }
            if (c === '\r') { res += '\\r'; k++; continue; }
            if (c === '\t') { res += '\\t'; k++; continue; }
            res += c;
            k++;
        }
        return res + '"';
    }

    while (i < n) {
        var c = s.charAt(i);
        if (inStr) {
            if (c === '\\') { i += 2; continue; }
            if (c === strCh) {
                out += reencodeStringLiteral(s.slice(segStart, i + 1));
                inStr = false;
                segStart = i + 1;
            }
            i++; continue;
        }
        if (c === '"' || c === "'") {
            flushCode(i);
            inStr = true;
            strCh = c;
            segStart = i;
            i++; continue;
        }
        i++;
    }
    flushCode(n);
    return out;
}

// Does this .js asset even CLAIM to be a tool file? The builder
// (build/build.js) embeds EVERY .js in a skill folder as a type:'js' asset,
// so helper / reference / paste-into-js_eval modules land in the same list as
// real tool files. Same two shapes parseSkillToolFile accepts.
function _hasToolDefinition(content) {
    if (!content) return false;
    return /(?:var|const|let)\s+TOOL_DEFINITION\s*=/.test(content)
        || /\/\/\s*TOOL_DEFINITION\s*\n/.test(content);
}

function parseSkillToolFile(content) {
    // Try multiple formats:
    // 1. var TOOL_DEFINITION = {...};
    // 2. // TOOL_DEFINITION\n{...}\n// END_TOOL_DEFINITION
    // 3. const TOOL_DEFINITION = {...};
    var defMatch = content.match(/(?:var|const|let)\s+TOOL_DEFINITION\s*=\s*(\{[\s\S]*?\n\});?/);
    if (!defMatch) {
        // Try comment format
        defMatch = content.match(/\/\/\s*TOOL_DEFINITION\s*\n([\s\S]*?)\n\s*\/\/\s*END_TOOL_DEFINITION/);
    }
    if (!defMatch) {
        console.warn('Skill tool file: No TOOL_DEFINITION found');
        return null;
    }

    try {
        var defStr = defMatch[1].trim();
        // Remove trailing semicolon if present
        if (defStr.endsWith(';')) defStr = defStr.slice(0, -1);
        // Try eval first (works on ServiceNow), fall back to JSON parse for extension CSP
        var definition;
        try {
            definition = eval('(' + defStr + ')');
        } catch (evalErr) {
            // Extension CSP blocks eval — convert JS object literal to JSON.
            // Uses a string-aware tokenizer so that JS-like text inside
            // string literals (descriptions, etc.) is not corrupted.
            var json = jsObjectLiteralToJson(defStr);
            definition = JSON.parse(json);
        }
        var toolName = definition.function && definition.function.name;
        if (!toolName) {
            console.warn('Skill tool file: No function name in definition');
            return null;
        }

        // Verify the function exists in the content
        var fnMatch = content.match(new RegExp('async\\s+function\\s+' + toolName + '\\s*\\('));
        if (!fnMatch) {
            fnMatch = content.match(new RegExp('function\\s+' + toolName + '\\s*\\('));
        }
        if (!fnMatch) {
            // Try arrow function: const toolName = async (args) => {...}
            fnMatch = content.match(new RegExp('(?:var|const|let)\\s+' + toolName + '\\s*='));
        }
        if (!fnMatch) {
            console.warn('Skill tool file: Function "' + toolName + '" not found in content');
            return null;
        }

        // Store raw code for sandboxed execution (don't eval here)
        return { definition: definition, code: content, name: toolName };
    } catch (e) {
        console.error('Failed to parse skill tool:', e);
        return null;
    }
}

async function loadSkillTools(skillId) {
    var assets = await getSkillAssets(skillId);
    var jsAssets = assets.filter(function(a) { return a.type === 'js'; });

    skillTools[skillId] = {};
    var errors = [];
    var skipped = [];

    for (var i = 0; i < jsAssets.length; i++) {
        var content = jsAssets[i].content;
        // SKIP, don't ERROR, when a .js asset carries no TOOL_DEFINITION at
        // all. activateSkill() unloads the ENTIRE skill on any error (see the
        // errors.length branch there), so a single non-tool .js dropped in the
        // folder used to nuke that skill's working tools on every off→on
        // toggle. A file that isn't a tool file simply isn't one.
        if (!_hasToolDefinition(content)) {
            var skipMsg = jsAssets[i].filename + ': no TOOL_DEFINITION — not a tool file, skipped';
            console.warn('Skill "' + skillId + '" — ' + skipMsg);
            skipped.push(skipMsg);
            continue;
        }
        var parsed = parseSkillToolFile(content);
        if (parsed) {
            skillTools[skillId][parsed.name] = parsed;
        } else {
            // It DID declare a TOOL_DEFINITION but it is malformed (bad
            // literal, missing function name, function not found). That is a
            // genuine authoring error and still fails activation loudly.
            var errMsg = jsAssets[i].filename + ': Failed to parse tool definition';
            console.warn(errMsg);
            errors.push(errMsg);
        }
    }
    return { loaded: Object.keys(skillTools[skillId]).length, errors: errors, skipped: skipped };
}

function unloadSkillTools(skillId) {
    delete skillTools[skillId];
}

// ---- devOnly skills (runtime_inspect feature) ----
// A skill with `devOnly: true` in its frontmatter is hidden (from the system
// prompt, the skills list UI and skill-tool rosters) unless extension dev
// mode is active — the same gate as the runtime_inspect tool. This file is
// in WORKER_SHARED_FILES, so the helpers exist in BOTH realms.
function _skillIsDevOnly(skillId) {
    try {
        if (typeof skills === 'object' && skills && skills[skillId] && skills[skillId].devOnly) return true;
        if (typeof EMBEDDED_SKILLS !== 'undefined' && EMBEDDED_SKILLS && EMBEDDED_SKILLS.length) {
            for (var i = 0; i < EMBEDDED_SKILLS.length; i++) {
                var e = EMBEDDED_SKILLS[i];
                if (!e || e.id !== skillId) continue;
                if (e.devOnly) return true;
                // Fallback: parse the embedded frontmatter (base64) — covers a
                // build path that didn't stamp the devOnly field.
                try {
                    if (e.frontmatter && /^devOnly:\s*true\s*$/m.test(decodeURIComponent(escape(atob(e.frontmatter))))) return true;
                } catch (e2) { /* malformed frontmatter — treat as not devOnly */ }
            }
        }
    } catch (e3) { /* fail open: not devOnly */ }
    return false;
}

// Realm-aware dev-mode check. The SW flag is pushed via the 'dev-mode' bus
// message (worker/130-port-bridge.js); the page flag is set by
// _pushDevModeToSW (tools/140-runtime-inspect.js).
function _devModeActiveSync() {
    try {
        if (typeof Platform !== 'undefined' && Platform && Platform.isWorker) return !!self._swDevModeActive;
        return !!(typeof window !== 'undefined' && window._pageDevModeActive);
    } catch (e) { return false; }
}

function isSkillDevHidden(skillId) {
    return _skillIsDevOnly(skillId) && !_devModeActiveSync();
}

function getActiveSkillTools() {
    var tools = [];
    for (var skillId in activeSkills) {
        if (isSkillDevHidden(skillId)) continue;
        if (skillTools[skillId]) {
            for (var toolName in skillTools[skillId]) {
                tools.push(skillTools[skillId][toolName].definition);
            }
        }
    }
    return tools;
}

var LARGE_RESPONSE_LINE_LIMIT = 50; // Line count above which a skill-tool result is ALSO stored in `lastLargeResponse`

// #10: a skill-tool result above LARGE_RESPONSE_LINE_LIMIT used to be replaced by a
// 50-line preview for the agent. That short-circuited processToolResultForCache,
// so the cached_content_* tools never saw the full data. Now the FULL result is
// returned (the normal >16 KB `_cached` path takes over) and the object is still
// stored per chat so js_eval's `lastLargeResponse` keeps working. The stored
// object is the original reference; the notice goes on a shallow copy so the
// stored value is not mutated. Arrays / primitives are returned untouched (no
// key to hang a notice on). Sandbox callers (fromSandbox) never reach this.
// VERIFIED (security follow-up #5): the value returned here flows out of
// executeTool's isSkillTool arm (tools/020-tool-execution.js) into the agent
// loop, which ALWAYS passes tool results through processToolResultForCache
// (app/030-agent-loop.js batch/replay/main paths) before recordToolResult — so
// a >16 KB result is `_cached` for the model, never inlined raw.
function _skillLargeResult(chatId, result, totalLines) {
    setLastLargeResponse(chatId, result); // CONC-FIX: per-chat, not shared global; LEAK-FIX: bounded (evicts oldest past cap)
    if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
    var out = Object.assign({}, result);
    out._notice = 'Large response (' + totalLines + ' lines). Full data is returned here (when >16 KB it is cached: use cached_content_outline / cached_content_search / cached_content_read) and stored in the `lastLargeResponse` variable for js_eval (filter, map, count, extract fields).';
    return out;
}

// ---- H20: skill tools are callable ONLY while their skill is active ----
// `skillTools` is a per-realm cache that can hold entries for a skill that is
// no longer in `activeSkills` (a stale realm that has not re-run
// loadActiveSkills yet, or the window inside activateSkill between
// loadSkillTools and the activeSkills write). Every "is this tool callable /
// visible" question therefore checks `activeSkills` too. Fail closed: no
// `activeSkills` object means no skill is active.
function _isSkillActive(skillId) {
    try {
        return !!(typeof activeSkills === 'object' && activeSkills && activeSkills[skillId]);
    } catch (e) { return false; }
}

// Id of the first ACTIVE skill that registers `toolName`, or null. When
// `visibleOnly` is set, devOnly-hidden skills are skipped too.
function _findActiveSkillToolOwner(toolName, visibleOnly) {
    for (var skillId in skillTools) {
        if (!skillTools[skillId] || !skillTools[skillId][toolName]) continue;
        if (!_isSkillActive(skillId)) continue;
        if (visibleOnly && isSkillDevHidden(skillId)) continue;
        return skillId;
    }
    return null;
}

// Id of an INACTIVE skill whose (stale) registry entry still names
// `toolName`, or null. Only used to build a clear error message.
function getInactiveSkillToolOwner(toolName) {
    for (var skillId in skillTools) {
        if (skillTools[skillId] && skillTools[skillId][toolName] && !_isSkillActive(skillId)) return skillId;
    }
    return null;
}

// Tell the service worker (which keeps its OWN activeSkills/skillTools copy)
// to re-run loadActiveSkills after any activation-state or tool-code change.
// pushSkillToolsRefreshToOffscreen lives in app/045-agent-port-bridge-page.js
// (page bundle only); in the SW realm it is undefined and this is a no-op.
function notifySkillToolsChanged() {
    try {
        if (typeof pushSkillToolsRefreshToOffscreen === 'function') pushSkillToolsRefreshToOffscreen();
    } catch (e) { /* port down: the panel-hello refresh self-heals */ }
}

// Execute skill tool in isolated sandbox (same security model as js_eval)
async function executeSkillTool(toolName, args, options, messageIndex) {
    var ownerId = _findActiveSkillToolOwner(toolName, false);
    var toolInfo = ownerId ? skillTools[ownerId][toolName] : null;

    if (!toolInfo) {
        var inactiveOwner = getInactiveSkillToolOwner(toolName);
        if (inactiveOwner) {
            return { success: false, error: 'Skill tool "' + toolName + '" belongs to skill "' + inactiveOwner + '", which is not active. Activate the skill first (manage_skill action:"activate" or the Skills page).' };
        }
        return { success: false, error: 'Skill tool not found: ' + toolName };
    }

    try {
        var _skNested = !!(options && (options.fromSandbox || options.fromWidget || options.parentToolCallId));
        var chatId = (options && options.chatId) || (_skNested ? null
            : ((typeof activeStreamingChatId !== 'undefined' && activeStreamingChatId)
                || (typeof currentChatId !== 'undefined' ? currentChatId : null)));

        // SW context bridges to the offscreen helper, which hosts the
        // real sandbox iframe. The offscreen runs the same MSG_TOOL_CALL /
        // MSG_TOOL_RESULT / MSG_DONE protocol against the sandbox and
        // forwards sandbox tool calls back to the SW via the
        // chrome.runtime.sendMessage type='sw-exec-tool' handler in
        // background.js.
        if (typeof Platform !== 'undefined' && Platform.isWorker) {
            // B12: same INACTIVITY watchdog + abort-signal teardown as the SW
            // js_eval path (tools/020-tool-execution.js). callOffscreenHelper's
            // timeoutMs only gates offscreen READINESS, so a hung skill iframe
            // used to stall the run forever. Race the call against a 15 s-tick
            // inactivity clock (reset by inner sandbox tool calls via
            // _sandboxActivity, held while an inner call is in flight via
            // _sandboxPending, hold capped by _SANDBOX_HOLD_MAX_MS) and abort
            // in `finally` so the helper sends 'helper-cancel-sandbox' for THIS
            // request id (background.js onAbort → offscreen activeSandboxes[id]())
            // and the exact iframe is disposed. The rejection falls through to
            // the outer catch → {success:false}.
            var _skTimer = null;
            var _skAbort = (typeof AbortController === 'function') ? new AbortController() : null;
            var _skHoldMax = (typeof _SANDBOX_HOLD_MAX_MS === 'number') ? _SANDBOX_HOLD_MAX_MS : 60000;
            var _skInactivityMs = 5 * 60 * 1000;
            var swResult;
            try {
            swResult = await Promise.race([
            Platform.callOffscreenHelper('helper-skill-sandbox', {
                toolCode: toolInfo.code,
                toolName: toolName,
                args: args,
                chatId: chatId,
                // Plumb the skill-tool toolCallId so display calls from inside
                // the skill render eagerly attached to this tool's result slot.
                parentToolCallId: options && options.toolCallId,
                // Plumb the OUTER tool call's message index so nested
                // servicenow_api / servicenow_diff_edit calls stamp a real
                // messageIndex on their version-history entries instead of -1
                // (offscreen-helper.js runSkillSandbox → sw-exec-tool payload
                // → background.js executeTool). NOT `messageIndex || null` —
                // index 0 is a legitimate value.
                messageIndex: (typeof messageIndex === 'number' && messageIndex >= 0) ? messageIndex : null
            }, 5 * 60 * 1000, _skAbort ? _skAbort.signal : undefined),
            new Promise(function(_, rej) {
                var _skLast = Date.now();
                _skTimer = setInterval(function() {
                    if (chatId && typeof _sandboxPending !== 'undefined' && _sandboxPending && _sandboxPending[chatId] > 0) {
                        var _held = (typeof _sandboxActivity !== 'undefined' && _sandboxActivity && _sandboxActivity[chatId]) || _skLast;
                        if (Date.now() - _held < _skHoldMax) return;
                    }
                    var _act = chatId && typeof _sandboxActivity !== 'undefined' && _sandboxActivity && _sandboxActivity[chatId];
                    if (_act && _act > _skLast) _skLast = _act;
                    if (Date.now() - _skLast >= _skInactivityMs) {
                        rej(new Error('skill tool ' + toolName + ' timed out after 5 minutes of inactivity (no tool calls or completion)'));
                    }
                }, 15000);
            })
            ]);
            } finally {
                if (_skTimer) clearInterval(_skTimer);
                // Promise.race alone only abandons the helper promise — abort
                // disposes the exact iframe on timeout; a completed call has
                // already detached its abort listener, so success is unchanged.
                if (_skAbort) { try { _skAbort.abort(); } catch (eAb) {} }
            }
            var swResultStr = String(JSON.stringify(swResult === undefined ? null : swResult, null, 2) ?? '');
            var swLines = swResultStr.split('\n');
            if (swLines.length > LARGE_RESPONSE_LINE_LIMIT && !(options && options.fromSandbox)) {
                return _skillLargeResult(chatId, swResult, swLines.length); // #10: full result + notice, no preview
            }
            return swResult;
        }

        var sandbox = document.createElement('iframe');
        sandbox.style.display = 'none';
        var sandboxMessageHandler = null;

        var MSG_TOOL_CALL = 'sandboxToolCall';
        var MSG_TOOL_RESULT = 'sandboxToolResult';
        var MSG_DONE = 'sandboxDone';

        // Promise to wait for result
        var resultPromise = new Promise(function(resolveMain, rejectMain) {
            function handleSandboxMessage(e) {
                if (e.source !== sandbox.contentWindow) return;

                // Sandbox ready -> send code to execute
                if (e.data && e.data.type === 'sandboxReady') {
                    var code = toolInfo.code + ';\nreturn await ' + toolName + '(' + JSON.stringify(args) + ');';
                    sandbox.contentWindow.postMessage({ type: 'sandboxExec', code: code }, '*');
                } else if (e.data && e.data.type === MSG_TOOL_CALL) {
                    // Pass the OUTER skill-tool toolCallId as parentToolCallId
                    // so display from inside a skill renders eagerly attached
                    // to the skill's tool_result slot. See executeDisplay.
                    // Pass the OUTER tool call's messageIndex (not null) so
                    // nested record mutations get per-message artifact
                    // attribution — same plumbing as the SW path above.
                    var toolPromise = executeTool(e.data.name, e.data.args,
                        (typeof messageIndex === 'number' && messageIndex >= 0) ? messageIndex : null, {
                        chatId: chatId,
                        fromSandbox: true,
                        parentToolCallId: options && options.toolCallId
                    });
                    toolPromise
                        .then(function(result) {
                            if (result && result._screenshotMessage) {
                                var ssMsg = result._screenshotMessage;
                                if (ssMsg.screenshot_id) {
                                    var ssChat = chats[chatId];
                                    if (ssChat) {
                                        if (!ssChat.screenshots) ssChat.screenshots = {};
                                        ssChat.screenshots[ssMsg.screenshot_id] = { base64: ssMsg.base64, name: ssMsg.name, width: ssMsg.width, height: ssMsg.height, timestamp: ssMsg.timestamp, description: ssMsg.description };
                                        // MEMFIX: cap the per-chat screenshots map (~20, LRU by
                                        // timestamp) — an unbounded map grows the chat record by
                                        // ~1-2MB per sandbox screenshot forever. Oldest entries
                                        // (and their base64) are dropped; screenshot_by_id on a
                                        // dropped id returns not-found, same as pre-existing
                                        // behavior for deleted chats.
                                        try {
                                            var _ssKeys = Object.keys(ssChat.screenshots);
                                            var _SS_CAP = 20;
                                            if (_ssKeys.length > _SS_CAP) {
                                                _ssKeys.sort(function(a, b) { return (ssChat.screenshots[a].timestamp || 0) - (ssChat.screenshots[b].timestamp || 0); });
                                                for (var _ei = 0; _ei < _ssKeys.length - _SS_CAP; _ei++) {
                                                    delete ssChat.screenshots[_ssKeys[_ei]];
                                                }
                                            }
                                        } catch (eCap) {}
                                        if (ssMsg.file_id) registerFile(ssMsg.file_id, { type: 'screenshots_map', chatId: chatId });
                                        saveChatsToStorage();
                                    }
                                }
                                result.base64 = ssMsg.base64;
                                result.width = ssMsg.width;
                                result.height = ssMsg.height;
                                result.screenshot_id = ssMsg.screenshot_id || result.screenshot_id;
                                delete result._screenshotMessage;
                            }
                            sandbox.contentWindow.postMessage({ type: MSG_TOOL_RESULT, id: e.data.id, result: result }, '*');
                        })
                        .catch(function(err) {
                            sandbox.contentWindow.postMessage({ type: MSG_TOOL_RESULT, id: e.data.id, error: err.message }, '*');
                        });
                } else if (e.data && e.data.type === MSG_DONE) {
                    window.removeEventListener('message', handleSandboxMessage);
                    sandboxMessageHandler = null;
                    if (e.data.error) rejectMain(new Error(e.data.error));
                    else resolveMain(e.data.result);
                }
            }
            sandboxMessageHandler = handleSandboxMessage;
            window.addEventListener('message', handleSandboxMessage);

            sandbox.src = 'sandbox.html';
            document.body.appendChild(sandbox);
        });

        var result = await resultPromise;
        document.body.removeChild(sandbox);

        // Check if response is too large (skip when called from js_eval or another skill tool)
        // Bug-sweep F10: JSON.stringify(undefined) returns undefined (not a string),
        // so a tool that resolved with no value used to throw here on .split().
        var resultStr = String(JSON.stringify(result === undefined ? null : result, null, 2) ?? '');
        var lines = resultStr.split('\n');

        if (lines.length > LARGE_RESPONSE_LINE_LIMIT && !(options && options.fromSandbox)) {
            // #10: store per chat for js_eval AND return the full result (no preview)
            // so the normal `_cached` path / cached_content_* tools see all of it.
            return _skillLargeResult(chatId, result, lines.length);
        }

        return result;
    } catch (e) {
        // sandbox / sandboxMessageHandler only exist on the DOM-fallback
        // path; the SW-bridged path returns earlier.
        if (typeof sandboxMessageHandler !== 'undefined' && sandboxMessageHandler) {
            try { window.removeEventListener('message', sandboxMessageHandler); } catch (cleanupErr) {}
        }
        if (typeof sandbox !== 'undefined' && sandbox && sandbox.parentNode) {
            try { sandbox.parentNode.removeChild(sandbox); } catch (cleanupErr) {}
        }
        return { success: false, error: e.message };
    }
}

// True only for a tool registered under a skill that is currently ACTIVE (H20).
function isSkillTool(toolName) {
    return _findActiveSkillToolOwner(toolName, false) !== null;
}

// Same as isSkillTool, but honours the devOnly gate that getActiveSkillTools()
// applies — a tool belonging to a devOnly skill is invisible (and must stay
// uncallable) outside extension dev mode. Any code path that treats "is a
// skill tool" as "is allowed to run" must use THIS, not isSkillTool.
function isVisibleSkillTool(toolName) {
    return _findActiveSkillToolOwner(toolName, true) !== null;
}

// Skill Activation/Deactivation with XML loading and version tracking
async function activateSkill(skillId) {
    var skill = skills[skillId];
    if (!skill || activeSkills[skillId]) return { success: false, error: 'Skill not found or already active' };
    
    var assets = await getSkillAssets(skillId);
    var xmlAssets = assets.filter(function(a) { return a.type === 'xml'; });
    var jsAssets = assets.filter(function(a) { return a.type === 'js'; });
    
    // Load JS tools first - fail if any tool fails to parse
    var toolResult = await loadSkillTools(skillId);
    if (toolResult.errors.length > 0) {
        unloadSkillTools(skillId);
        return { success: false, error: 'Failed to load tools: ' + toolResult.errors.join('; ') };
    }
    var toolCount = toolResult.loaded;
    
    if (xmlAssets.length === 0) {
        activeSkills[skillId] = { xmlBackups: {}, activatedAt: Date.now() };
        await saveActiveSkills();
        notifySkillToolsChanged(); // H20: SW re-reads activeSkills (persisted above)
        renderSkillsList();
        var msg = 'Skill activated with ' + toolCount + ' tool(s)';
        return { success: true, message: msg };
    }
    
    var backups = {};
    var errors = [];
    
    for (var i = 0; i < xmlAssets.length; i++) {
        var asset = xmlAssets[i];
        try {
            // Parse XML to get table and sys_id (case-insensitive, flexible format)
            var tableMatch = asset.content.match(/<([a-zA-Z_][a-zA-Z0-9_]*)\s+action=/i);
            var sysIdMatch = asset.content.match(/sys_id>([a-f0-9]{32})</i);
            
            if (tableMatch && sysIdMatch) {
                var table = tableMatch[1].toLowerCase();
                var sysId = sysIdMatch[1].toLowerCase();
                var key = table + '_' + sysId;
                
                // Get current version before uploading
                var currentVersion = await getCurrentRecordVersion(table, sysId);
                if (currentVersion) {
                    backups[key] = currentVersion;
                }
                
                // Upload the XML
                var result = await uploadXml(asset.content, table, sysId);
                if (!result.success) {
                    errors.push(asset.filename + ': ' + (result.error || 'Upload failed'));
                }
            } else {
                errors.push(asset.filename + ': Could not parse table/sys_id from XML');
            }
        } catch (e) {
            errors.push(asset.filename + ': ' + e.message);
        }
    }
    
    // If any XML failed to upload, fail the activation
    if (errors.length > 0) {
        unloadSkillTools(skillId);
        return { success: false, error: 'Failed to load XML: ' + errors.join('; ') };
    }
    
    activeSkills[skillId] = { xmlBackups: backups, activatedAt: Date.now() };
    await saveActiveSkills();
    notifySkillToolsChanged(); // H20: SW re-reads activeSkills (persisted above)
    renderSkillsList();
    
    var msg = 'Skill activated';
    if (toolCount > 0) msg += ' with ' + toolCount + ' tool(s)';
    if (xmlAssets.length > 0) msg += ' and ' + xmlAssets.length + ' XML file(s)';
    return { success: true, message: msg };
}

async function deactivateSkill(skillId) {
    var activeSkill = activeSkills[skillId];
    if (!activeSkill) return { success: false, error: 'Skill not active' };
    
    // Unload JS tools
    unloadSkillTools(skillId);
    
    var errors = [];
    var backups = activeSkill.xmlBackups || {};
    
    for (var key in backups) {
        var versionSysId = backups[key];
        // Key format is table_sysId where sysId is always 32 hex chars
        // Extract sysId (last 32 chars) and table (everything before the last underscore + 32 chars)
        var sysId = key.slice(-32);
        var table = key.slice(0, -33); // Remove underscore + 32 char sysId
        
        try {
            var xml = await getVersionXml(versionSysId);
            if (xml) {
                var result = await uploadXml(xml, table, sysId);
                if (!result.success) {
                    errors.push(key + ': revert failed');
                }
            }
        } catch (e) {
            errors.push(key + ': ' + e.message);
        }
    }
    
    delete activeSkills[skillId];
    await saveActiveSkills();
    notifySkillToolsChanged(); // H20: SW drops this skill's tools too

    // Mark embedded skills as user-modified so import doesn't re-activate
    var skill = skills[skillId];
    if (skill && skill.embeddedHash && !skill.userModified) {
        skill.userModified = true;
        await saveSkill(skill);
    }

    renderSkillsList();
    
    if (errors.length > 0) {
        return { success: true, message: 'Skill deactivated with errors: ' + errors.join(', ') };
    }
    return { success: true, message: 'Skill deactivated and reverted' };
}

async function getCurrentRecordVersion(table, sysId) {
    try {
        var headers = { 'X-UserToken': Platform.getSessionToken(), 'Accept': 'application/json' };
        var url = '/api/now/table/sys_update_version?sysparm_query=name=' + table + '_' + sysId + '^ORDERBYDESCsys_created_on&sysparm_limit=1&sysparm_fields=sys_id';
        var res = await fetch(url, { headers: headers });
        var data = await res.json();
        if (data.result && data.result.length > 0) {
            return data.result[0].sys_id;
        }
    } catch (e) {
        console.error('Failed to get current version:', e);
    }
    return null;
}

async function saveActiveSkills() {
    await setSetting('activeSkills', activeSkills);
}

async function loadActiveSkills(panelBoot) {
    // Worker prompts are synchronous: keep their readiness barrier, not the panel's.
    if (typeof refreshAgentSkills === 'function') {
        var discovery = refreshAgentSkills();
        if (panelBoot !== true) await discovery;
    }
    activeSkills = (await getSetting('activeSkills', {})) || {};
    // H20: drop tools of skills that are no longer active. Without this a
    // re-run (the SW 'skills-refresh' handler) only ever ADDED tools, so a
    // skill deactivated in the panel stayed callable in the SW.
    Object.keys(skillTools).forEach(function(loadedId) {
        if (!activeSkills[loadedId]) unloadSkillTools(loadedId);
    });
    // Load JS tools for all active skills
    for (var skillId in activeSkills) {
        await loadSkillTools(skillId);
    }
}

// =============================================