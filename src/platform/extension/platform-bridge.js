// AppAgent Chrome Extension - Platform Bridge
// Sets up window.sessionToken and Platform overrides for extension context
// Runs on an extension page with full chrome.* API and localStorage access

(function() {
    'use strict';

    // Browser notification when agent finishes in the background
    Platform.sendNotification = function(opts) {
        return chrome.runtime.sendMessage({
            type: 'show-notification',
            title: opts.title || 'AppAgent',
            message: opts.message || '',
            chatId: opts.chatId || ''
        }).catch(function() { return { status: 'failed' }; });
    };

    // Load session info from chrome.storage (set by content script)
    // Store as a promise so init() can wait for it
    Platform.ready = new Promise(function(resolve) {
        chrome.storage.local.get(['sessionToken', 'userName', 'instanceUrl'], function(data) {
            window.sessionToken = data.sessionToken || '';
            Platform.instanceUrl = data.instanceUrl || '';
            if (data.userName) {
                window.NOW = window.NOW || {};
                window.NOW.user_name = data.userName;
            }

            resolve();
        });
    });

    // Wrap window.onload (already set to init by app code) to wait for session data
    var _origOnload = window.onload;
    window.onload = function(ev) {
        Platform.ready.then(function() {
            // DOM is now ready — validate token and update status
            validateToken();
            if (typeof _origOnload === 'function') _origOnload(ev);
        });
    };

    // Listen for storage changes (when user visits a ServiceNow page, token gets updated)
    chrome.storage.onChanged.addListener(function(changes) {
        if (changes.sessionToken) {
            window.sessionToken = changes.sessionToken.newValue || '';
        }
        if (changes.instanceUrl) {
            Platform.instanceUrl = changes.instanceUrl.newValue || '';
        }
        if (changes.sessionToken || changes.instanceUrl) {
            validateToken();
        }
        if (changes.userName) {
            window.NOW = window.NOW || {};
            window.NOW.user_name = changes.userName.newValue || '';
        }
        // Auto-update usage display when rate limit headers arrive from API responses
        // (claudeRateLimits: anthropic-ratelimit-* scrape; openaiRateLimits: x-codex-*
        // scrape after each Codex response — makes the pill appear without a manual refresh)
        if ((changes.claudeRateLimits || changes.openaiRateLimits) && typeof fetchCredits === 'function') {
            fetchCredits();
        }
        // Refresh multi-instance registry when SN connection changes
        if (changes.sessionToken || changes.instanceUrl) {
            Platform.refreshInstances();
        }
    });

    // --- Multi-instance token registry ---
    // Tracks tokens/users for ALL connected instances, not just the active one
    Platform.instances = []; // [{ url, shortName, token, userName, tabs }]

    // Reconcile a raw probe list with the active session token. The active instance
    // is the one this panel actually holds a live token for (window.sessionToken); a
    // tab probe that transiently can't read g_ck (tab discarded by Chrome Memory
    // Saver, scripting blocked, no readable main-world context) returns an empty token
    // for it, which would wrongly render it "signed out" in the picker even though we
    // are connected — and contradicts the header pill, which keys off the session
    // token. Patch the active entry to reflect the token we actually hold (inserting it
    // if the probe missed the origin entirely). Mirrors the SW Platform stub's
    // refreshInstances guard and getTokenForInstance, which already trust the active
    // session token unconditionally.
    // ...except a token validateToken / the picker test just confirmed DEAD for the
    // active instance (hibernating PDI: 200 + hibernation HTML). window.sessionToken
    // is deliberately kept (no 401), so remember it here and never re-inject it into
    // the picker entry — otherwise the row renders connected and a click just closes
    // the picker instead of opening the instance to sign in. Cleared by a later
    // successful validation of the same token; ignored once the token changes.
    var _snActiveDead = null; // {url, token}

    // Per-instance dead registry, persisted (chrome.storage.local snDeadInstances:
    // normUrl -> {token, at}) so a hibernating/dead instance stays dead across panel
    // reloads instead of re-rendering connected until the next validation. Set by
    // validateToken / testInstanceConnection on a dead (HTML) answer; cleared by a
    // successful validation or a background-verified token for that origin.
    var _SN_DEAD_KEY = 'snDeadInstances';
    var _snDeadInstances = {};
    try {
        chrome.storage.local.get(_SN_DEAD_KEY, function(d) {
            var m = (d && d[_SN_DEAD_KEY]) || {};
            Object.keys(m).forEach(function(k) { if (!(k in _snDeadInstances)) _snDeadInstances[k] = m[k]; });
            var a = Platform.instanceUrl ? m[_normUrl(Platform.instanceUrl)] : null;
            if (!_snActiveDead && a && a.token && a.token === window.sessionToken) _snActiveDead = { url: Platform.instanceUrl, token: a.token };
        });
    } catch (e) {}
    function _isInstanceDeadUrl(url) { return !!(url && _snDeadInstances[_normUrl(url)]); }
    function _setInstanceDead(url, token, dead) {
        if (!url) return;
        var u = _normUrl(url);
        if (dead) { if (_snDeadInstances[u] && _snDeadInstances[u].token === (token || '')) return; _snDeadInstances[u] = { token: token || '', at: Date.now() }; }
        else { if (!(u in _snDeadInstances)) return; delete _snDeadInstances[u]; }
        try { var _o = {}; _o[_SN_DEAD_KEY] = _snDeadInstances; chrome.storage.local.set(_o); } catch (e) {}
    }

    // Token injection is limited to an entry with an OPEN tab whose g_ck the probe
    // could not read. A tab-less entry (or an origin the probe missed entirely) has
    // no background-confirmed session: never paint it connected from the panel's
    // held token (dead dev428560: tabs [], instanceTokens {} -> was shown green).
    function _reconcileActiveToken(list) {
        list = list || [];
        if (!Platform.instanceUrl || !window.sessionToken) return list;
        var norm = _normUrl(Platform.instanceUrl);
        var _deadTok = !!(_snActiveDead && _snActiveDead.token === window.sessionToken && _normUrl(_snActiveDead.url) === norm);
        // Carry the active instance's already-resolved identity (roles/userName) forward
        // from the live registry: the tab probe returns them empty for the active
        // instance (g_ck unreadable), but _ensureActiveRoles patches Platform.instances
        // once fetched, so reuse that so the badge survives subsequent refreshes.
        var prevActive = (Platform.instances || []).filter(function(p) { return p && _normUrl(p.url) === norm; })[0];
        // ...but only for the SAME token: the identity belongs to the session it
        // was resolved for. A new token (signed out and back in, maybe as another
        // user) starts blank and _ensureActiveRoles re-fetches its roles.
        function _prevFor(tok) { return (prevActive && prevActive.token && prevActive.token === tok) ? prevActive : null; }
        var seen = false;
        list.forEach(function(i) {
            if (i && _normUrl(i.url) === norm) {
                seen = true;
                if (!i.token && !_deadTok && i.tabs && i.tabs.length) { i.token = window.sessionToken; i._injectedToken = true; }
                var prev = _prevFor(i.token);
                if ((!i.roles || !i.roles.length) && prev && prev.roles && prev.roles.length) i.roles = prev.roles;
                if (!i.userName && prev && prev.userName) i.userName = prev.userName;
            }
        });
        if (!seen) {
            var _pushTok = '';
            var prevS = _pushTok ? _prevFor(_pushTok) : null;
            list.push({ url: Platform.instanceUrl, tabs: [], userName: (prevS && prevS.userName) || '', roles: (prevS && prevS.roles) || [], token: _pushTok });
        }
        return list;
    }

    // The tab probe can't read g_ck for the active instance, so its roles come back
    // empty and the privilege badge (admin / security_admin) is missing even though we
    // hold a usable session token. Fetch the role list directly via window.sessionToken
    // (same query as the per-row roles panel), patch the registry + the passed list, and
    // re-render so the badge appears. Guarded to fire at most once per instance + session
    // token so the re-render can't loop, while a new token (another user) re-fetches.
    var _activeRolesFetchedFor = '';
    function _ensureActiveRoles(inst, instances) {
        if (!inst || inst.url !== Platform.instanceUrl || !window.sessionToken) return;
        if (inst.roles && inst.roles.length) return;
        var _guardKey = inst.url + '|' + window.sessionToken;
        if (_activeRolesFetchedFor === _guardKey) return;
        _activeRolesFetchedFor = _guardKey;
        // The token this fetch speaks for: a response that lands after a user
        // switch must not write the old user's roles onto the new user's entry.
        var tok = window.sessionToken;
        function _sameTok(p) { return !!p && (!p.token || p.token === tok); }
        var url = inst.url + '/api/now/table/sys_user_has_role'
            + '?sysparm_query=user=javascript:gs.getUserID()^inherited=false'
            + '&sysparm_fields=role.name'
            + '&sysparm_limit=500';
        _origFetch.call(window, url, {
            method: 'GET',
            headers: { 'X-UserToken': tok, 'Accept': 'application/json' },
            credentials: 'include'
        }).then(function(res) {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
        }).then(function(data) {
            if (window.sessionToken !== tok) return;
            var rows = (data && data.result) || [];
            var roles = [];
            for (var i = 0; i < rows.length; i++) {
                var name = rows[i] && rows[i]['role.name'];
                if (name && roles.indexOf(name) === -1) roles.push(name);
            }
            if (!roles.length) {
                // No direct roles: maybe the `maint` login (not a sys_user, no roles,
                // more access than admin).
                // Shared snMaintEligible/snDetectMaint (core/150-record-helpers.js): the roles
                // probe succeeded with 0 roles; probe only without a (non-maint) user name.
                if (typeof snMaintEligible !== 'function' || !snMaintEligible(roles, true, inst.userName)) return;
                return snDetectMaint(inst.url, tok, function(u, o) { return _origFetch.call(window, u, o); }).then(function(isMaint) {
                    if (!isMaint || window.sessionToken !== tok) return;
                    var mRoles = ['maint', 'admin'];
                    (Platform.instances || []).forEach(function(p) { if (p && p.url === inst.url && _sameTok(p)) { p.roles = mRoles; p.isMaint = true; if (!p.userName) p.userName = 'maint'; } });
                    if (_sameTok(inst)) { inst.roles = mRoles; inst.isMaint = true; if (!inst.userName) inst.userName = 'maint'; }
                    if (_instanceDropdown) renderInstanceDropdown(instances);
                });
            }
            (Platform.instances || []).forEach(function(p) { if (p && p.url === inst.url && _sameTok(p)) p.roles = roles; });
            if (_sameTok(inst)) inst.roles = roles;
            if (_instanceDropdown) renderInstanceDropdown(instances);
        }).catch(function() { _activeRolesFetchedFor = ''; });
    }

    // Refresh the full instance list from background (probes all open SN tabs)
    // Bounded: resolves with the last-known registry after 5s if the background
    // probe has not answered; a late answer still updates Platform.instances.
    Platform.refreshInstances = function() {
        return new Promise(function(_resolve) {
            var _settled = false;
            var _t = setTimeout(function() { resolve(Platform.instances); }, 5000);
            function resolve(v) { if (_settled) return; _settled = true; clearTimeout(_t); _resolve(v); }
            chrome.runtime.sendMessage({ type: 'list-sn-instances-detailed' }, function(response) {
                if (chrome.runtime.lastError || !response || !response.instances) {
                    resolve(Platform.instances);
                    return;
                }
                var _reconciled = _reconcileActiveToken(response.instances);
                Platform.instances = _reconciled.map(function(inst) {
                    var host = inst.url.replace(/^https?:\/\//, '').replace(/\/$/, '');
                    return {
                        url: inst.url,
                        shortName: host.split('.')[0],
                        host: host,
                        token: inst.token || '',
                        userName: inst.userName || '',
                        roles: inst.roles || [],
                        isMaint: !!inst.isMaint || (inst.roles || []).indexOf('maint') !== -1,
                        tabs: inst.tabs || [],
                        isActive: inst.url === Platform.instanceUrl
                    };
                });
                _cacheInstances(_reconciled); // keep the picker's instant-open cache warm
                // The active instance gets no stale exemption: if its tab has not
                // been seen for _INSTANCE_TAB_STALE_MS, move the pill off it.
                _retireStaleActiveInstance();
                resolve(Platform.instances);
            });
        });
    };

    // Resolve a short name or URL to a full instance URL
    // Accepts: "dev12345", "dev12345.service-now.com", "https://dev12345.service-now.com"
    Platform.resolveInstanceUrl = function(nameOrUrl) {
        if (!nameOrUrl) return Platform.instanceUrl;
        // Already a full URL
        if (nameOrUrl.startsWith('http')) return nameOrUrl.replace(/\/$/, '');
        // Has dots — treat as hostname
        if (nameOrUrl.indexOf('.') !== -1) return 'https://' + nameOrUrl.replace(/\/$/, '');
        // Short name — check cached instances only (don't guess domain)
        for (var i = 0; i < Platform.instances.length; i++) {
            if (Platform.instances[i].shortName === nameOrUrl) return Platform.instances[i].url;
        }
        // No match found — return null so callers can report a clear error
        return null;
    };

    // Synchronous access to the active-instance session token.
    // In the page bundle this mirrors `window.sessionToken`. The Service
    // Worker has its own implementation that reads from chrome.storage.local.
    // Always prefer Platform.getSessionToken() over `window.sessionToken` so
    // shared code (tool implementations) works in either context.
    Platform.getSessionToken = function() {
        return (typeof window !== 'undefined' && window.sessionToken) || '';
    };

    // Worker-portable referer accessor. callLLMStreaming uses this for the
    // HTTP-Referer header. In the page bundle we use the SN instance URL when
    // known, falling back to the side-panel URL. The offscreen worker bundle
    // overrides this to return a stable static referer because window.location
    // in offscreen points at offscreen.html (not useful for OpenRouter logs).
    Platform.getReferer = function() {
        return Platform.instanceUrl || (typeof window !== 'undefined' ? window.location.href : '');
    };

    // Get a token for a specific instance URL (uses cache, falls back to background probe)
    Platform.getTokenForInstance = function(instanceUrl) {
        // Check active instance first
        if (instanceUrl === Platform.instanceUrl && window.sessionToken) {
            return Promise.resolve(window.sessionToken);
        }
        // Check cached instances
        for (var i = 0; i < Platform.instances.length; i++) {
            if (Platform.instances[i].url === instanceUrl && Platform.instances[i].token) {
                return Promise.resolve(Platform.instances[i].token);
            }
        }
        // Ask background to probe a fresh token from a tab
        return new Promise(function(resolve) {
            _sendMessageBounded({ type: 'get-token-for-instance', instanceUrl: instanceUrl }, function(response, err) {
                if (err || !response || !response.token) {
                    resolve('');
                    return;
                }
                // Update cache
                var found = false;
                for (var i = 0; i < Platform.instances.length; i++) {
                    if (Platform.instances[i].url === instanceUrl) {
                        Platform.instances[i].token = response.token;
                        if (response.userName) Platform.instances[i].userName = response.userName;
                        found = true;
                        break;
                    }
                }
                if (!found) {
                    var host = instanceUrl.replace(/^https?:\/\//, '').replace(/\/$/, '');
                    Platform.instances.push({
                        url: instanceUrl,
                        shortName: host.split('.')[0],
                        host: host,
                        token: response.token,
                        userName: response.userName || '',
                        tabs: [],
                        isActive: instanceUrl === Platform.instanceUrl
                    });
                }
                resolve(response.token);
            });
        });
    };

    // Re-probe a validated token for instanceUrl, skipping staleToken (e.g. a g_ck
    // rotated by impersonation). On success updates the cached instance token and,
    // for the active instance, window.sessionToken. Resolves the new token or ''
    // (nothing different and valid found — the caller keeps its current token).
    Platform.refreshTokenForInstance = function(instanceUrl, staleToken) {
        return new Promise(function(resolve) {
            _sendMessageBounded({ type: 'get-token-for-instance', instanceUrl: instanceUrl, excludeToken: staleToken || '', validate: true }, function(response, err) {
                if (err || !response || !response.token || response.token === staleToken) {
                    resolve('');
                    return;
                }
                for (var i = 0; i < Platform.instances.length; i++) {
                    if (Platform.instances[i].url === instanceUrl) {
                        Platform.instances[i].token = response.token;
                        if (response.userName) Platform.instances[i].userName = response.userName;
                    }
                }
                if (instanceUrl === Platform.instanceUrl) window.sessionToken = response.token;
                resolve(response.token);
            });
        });
    };

    // Find a tab ID for a specific instance (for iframe_tool targeting).
    // When a target URL is given, only return a tab already sitting on that page
    // (same origin + path) — returning an arbitrary tab would let the caller
    // navigate away a tab the user is actively using, bypassing the adoption
    // safeguards in iframe_tool. With no match, return null so the caller's own
    // (guarded) adoption / tab-creation logic decides.
    Platform.getTabForInstance = function(instanceUrl, targetUrl) {
        for (var i = 0; i < Platform.instances.length; i++) {
            if (Platform.instances[i].url !== instanceUrl || Platform.instances[i].tabs.length === 0) continue;
            var tabs = Platform.instances[i].tabs;
            if (targetUrl) {
                try {
                    var _tgt = new URL(targetUrl);
                    var _tgtPath = _tgt.pathname.replace(/\/+$/, '');
                    for (var j = 0; j < tabs.length; j++) {
                        try {
                            var _tu = new URL(tabs[j].url);
                            if (_tu.origin === _tgt.origin && _tu.pathname.replace(/\/+$/, '') === _tgtPath) return tabs[j].id;
                        } catch (e) {}
                    }
                    return null;
                } catch (e) {}
            }
            return tabs[0].id;
        }
        return null;
    };

    // Refresh instances on load and periodically
    Platform.ready.then(function() {
        Platform.refreshInstances();
    });
    setInterval(function() { Platform.refreshInstances(); }, 2 * 60 * 1000);

    // --- Status indicators ---
    // Instance permission tiers (cycle order for the picker-row wrapper click).
    // Declared here (before any render runs) — used by _tierSegmentsHtml and
    // the .ext-instance-tier click handler in renderInstanceDropdown.
    var TIER_ORDER = ['manual', 'auto', 'dev'];
    var _snStatusState = 'unknown'; // 'connected', 'disconnected', 'unknown'

    // Pure renderer — displays whatever _snStatusState says
    function updateSnStatus() {
        var els = [document.getElementById('ext-sn-status'), document.getElementById('home-ext-sn-status')];

        if (!Platform.instanceUrl) {
            _snStatusState = 'disconnected';
            els.forEach(function(el) {
                if (!el) return;
                el.className = 'ext-status ext-sn-status disconnected';
                el.innerHTML = '<span class="ext-status-dot"></span>' + escapeHtml(t('Not connected'));
                el.title = t('No ServiceNow instance. Open a ServiceNow page in another tab.');
                el.style.display = '';
            });
            return;
        }

        var host = Platform.instanceUrl.replace(/^https?:\/\//, '').replace(/\/$/, '');
        var shortName = host.split('.')[0];
        var isOk = _snStatusState === 'connected';
        var instPerms = (typeof instancePermissions !== 'undefined' && instancePermissions[host]) || { tier: 'manual' };
        var tierLabel = instPerms.tier === 'auto' ? t('Auto') : (instPerms.tier === 'dev' ? t('Dev') : t('Manual'));
        // Dev = approvals OFF for this instance: amber pill (04-header.css .tier-dev).
        var tierClass = (isOk && instPerms.tier === 'dev') ? ' tier-dev' : '';

        els.forEach(function(el) {
            if (!el) return;
            el.className = 'ext-status ext-sn-status' + (isOk ? '' : ' disconnected') + tierClass;
            el.innerHTML = '<span class="ext-status-dot"></span>' + escapeHtml(shortName) +
                (isOk ? ' <span class="ext-status-tier">' + escapeHtml(tierLabel) + '</span>' : '');
            el.title = isOk
                ? (instPerms.tier === 'dev'
                    ? t('Connected to {host} ({tier} mode — no tool approvals)', { host: host, tier: tierLabel })
                    : t('Connected to {host} ({tier} mode)', { host: host, tier: tierLabel }))
                : t('Disconnected from {host}', { host: host });
            el.style.display = '';
        });
    }
    // Expose on window: the core bundle (loadToolPermissions in ui/070-dashboard-ui.js,
    // saveInstancePermissions in ui/080-scope.js, the tier toggle in ui/140-dropdowns.js)
    // re-renders the header tier pill via a guarded `typeof updateSnStatus === 'function'`
    // call. Those callers live OUTSIDE this IIFE, so without this assignment the guard
    // reads 'undefined' and silently no-ops — the pill keeps showing the stale 'Manual'
    // rendered by validateToken() before the async IDB load of instancePermissions
    // completed, even though the saved tier is 'auto' (and the picker dropdown,
    // which renders later inside this IIFE, correctly shows 'Auto').
    window.updateSnStatus = updateSnStatus;

    // Adopt a token recovered from the background (tab g_ck / instanceTokens cache):
    // the single persist site shared by both recovery arms of validateToken(), so the
    // stale-tab recovery adds no new chrome.storage.local.set write site (RB-01 ratchet).
    function _adoptRecoveredToken(token) {
        window.sessionToken = token;
        chrome.storage.local.set({ sessionToken: token });
    }

    // chrome.runtime.sendMessage with a hard deadline (<= 5s; window.__snTokenMsgMs
    // may only lower it): cb(resp, err) runs exactly once — err is the
    // lastError message, or 'timeout' when the background did not answer in time.
    function _sendMessageBounded(msg, cb) {
        var done = false;
        var ms = Math.min(5000, window.__snTokenMsgMs || 5000);
        var timer = setTimeout(function() { if (done) return; done = true; cb(null, 'timeout'); }, ms);
        function finish(resp, err) { if (done) return; done = true; clearTimeout(timer); cb(resp, err); }
        try {
            chrome.runtime.sendMessage(msg, function(resp) {
                var le = chrome.runtime.lastError;   // always read: silences the unchecked-error warning
                finish(le ? null : resp, le ? (le.message || 'error') : null);
            });
        } catch (e) { finish(null, String((e && e.message) || e)); }
    }

    // Sync: is this an HTML page (not a REST answer)? A real /api/ response is
    // JSON or empty; responses without readable headers (fakes) count as non-HTML.
    function _snIsHtmlResponse(res) {
        var ct = '';
        try { ct = (res && res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || ''; } catch (e) {}
        return /text\/html/i.test(String(ct));
    }

    // A non-401 answer from an /api/ endpoint is NOT proof of a live session: a
    // hibernating PDI answers EVERY URL (touch-session included) with HTTP 200
    // text/html, its "Instance Hibernating page" (meta refresh to
    // developer.servicenow.com) — so a stale stored token rendered the instance as
    // Connected. Resolves true for that page or an off-instance redirect, false for
    // any normal REST answer (the body is only read when the answer is HTML), and
    // null when an HTML body cannot be read within 3s (unknown). Never rejects.
    function _snResponseIsDeadInstance(res, instanceUrl) {
        return new Promise(function(resolve) {
            try {
                if (res && res.redirected && res.url && instanceUrl &&
                    new URL(res.url).origin !== new URL(instanceUrl).origin) { resolve(true); return; }
            } catch (e) {}
            if (!_snIsHtmlResponse(res) || typeof res.text !== 'function') { resolve(false); return; }
            var done = false;
            var timer = setTimeout(function() { if (!done) { done = true; resolve(null); } }, 3000);
            function finish(v) { if (done) return; done = true; clearTimeout(timer); resolve(v); }
            try {
                res.text().then(function(txt) {
                    finish(/instance\s+hibernating|your instance is hibernating|developer\.servicenow\.com\/dev\.do/i.test(String(txt || '')));
                }, function() { finish(null); });
            } catch (e) { finish(null); }
        });
    }

    // Sole authority on connection state — validates and recovers tokens
    function validateToken(_recovering) {
        if (!Platform.instanceUrl) {
            _snStatusState = 'disconnected';
            updateSnStatus();
            return;
        }
        // No token — try to recover one: an open SN tab's g_ck first, else the
        // cached heartbeat token (the background's get-token-for-instance probes
        // tabs and then falls back to the per-origin instanceTokens cache). A
        // tab-less but heartbeat-connected active instance must NOT render as
        // Disconnected in the header while the picker shows it green; only mark
        // disconnected when neither a tab nor a cached token exists.
        if (!window.sessionToken) {
            _sendMessageBounded({ type: 'get-token-for-instance', instanceUrl: Platform.instanceUrl }, function(resp, err) {
                // No answer (error or 5s timeout) proves nothing: status left as-is.
                if (err) return;
                if (resp && resp.token) {
                    _adoptRecoveredToken(resp.token);
                    validateToken(); // Now validate the recovered token
                } else {
                    _snStatusState = 'disconnected';
                    updateSnStatus();
                }
            });
            return;
        }
        // Bounded (<= 5s, window.__snValidateMs overrides in tests): a hung
        // touch-session must not leave the check pending — abort and treat it
        // like a network error (status left as-is).
        var _vtTok = window.sessionToken;
        var _vtMs = Math.min(5000, window.__snValidateMs || 5000);
        var _vtCtl = (typeof AbortController === 'function') ? new AbortController() : null;
        var _vtTimer = null;
        var _vtTimeout = new Promise(function(_res, rej) {
            _vtTimer = setTimeout(function() { try { if (_vtCtl) _vtCtl.abort(); } catch (e) {} rej(new Error('timeout')); }, _vtMs);
        });
        var _vtOpts = {
            method: 'POST',
            headers: { 'X-UserToken': window.sessionToken, 'Content-Type': 'application/json', 'Accept': 'application/json' },
            credentials: 'include'
        };
        if (_vtCtl) _vtOpts.signal = _vtCtl.signal;
        Promise.race([_origFetch.call(window, Platform.instanceUrl + '/api/now/uisession/touch-session', _vtOpts), _vtTimeout]).then(function(res) {
            clearTimeout(_vtTimer);
            if (res.status === 401) {
                // Before reporting Disconnected, ask the background for a VALIDATED token
                // from any OTHER open tab of this instance: a session-timed-out tab may
                // have handed us its dead g_ck while another tab is signed in. One
                // recovery attempt per chain (_recovering) so two dead tabs can't ping-pong.
                var _failed = window.sessionToken;
                if (!_recovering) {
                    _sendMessageBounded({ type: 'get-token-for-instance', instanceUrl: Platform.instanceUrl, excludeToken: _failed, validate: true }, function(resp, err) {
                        // The held token got a 401: without a recovered one (error
                        // or 5s timeout included) the panel is disconnected.
                        if (!err && resp && resp.token && resp.token !== _failed) {
                            _adoptRecoveredToken(resp.token);
                            validateToken(true);
                            return;
                        }
                        window.sessionToken = '';
                        _snStatusState = 'disconnected';
                        updateSnStatus();
                    });
                    return;
                }
                window.sessionToken = '';
                _snStatusState = 'disconnected';
                updateSnStatus();
                return;
            }
            // The touch-session POST above did NOT return 401, so the session is
            // still alive server-side. Keep the instance marked connected even when
            // every tab has been closed — the user may have closed the tab without
            // paying attention, and the heartbeat keeps the session warm. A truly
            // dead session returns 401 above and is marked disconnected.
            // Except a hibernating instance: HTTP 200 + its hibernation HTML page
            // for every URL — never Connected (see _snResponseIsDeadInstance).
            // Any HTML answer (hibernation page, login page, or a body unreadable
            // within 3s) is NOT a REST answer: never connected, never as-is.
            return _snResponseIsDeadInstance(res, Platform.instanceUrl).then(function(dead) {
                dead = dead !== false || _snIsHtmlResponse(res);
                if (dead && window.sessionToken === _vtTok) _snActiveDead = { url: Platform.instanceUrl, token: _vtTok };
                else if (!dead && _snActiveDead && _snActiveDead.token === _vtTok) _snActiveDead = null;
                if (typeof _setInstanceDead === 'function' && window.sessionToken === _vtTok) _setInstanceDead(Platform.instanceUrl, _vtTok, dead);
                _snStatusState = dead ? 'disconnected' : 'connected';
                updateSnStatus();
            });
        }).catch(function() {
            clearTimeout(_vtTimer);
            // Network error or timeout — leave status as-is
        });
    }

    // Check on load, visibility change, and every 5 minutes
    document.addEventListener('visibilitychange', function() {
        if (!document.hidden) {
            validateToken();
        }
    });
    setInterval(validateToken, 5 * 60 * 1000);

    function updateActiveTabStatus(info) {
        // Active tab indicator is hidden — keep data updated for internal use only
        var el = document.getElementById('active-tab-url');
        if (!el) return;
        if (info && info.url) {
            var label = info.url;
            try { label = new URL(label).hostname + new URL(label).pathname; } catch(e) {}
            if (label.length > 50) label = label.substring(0, 48) + '...';
            el.textContent = label;
            el.title = info.url || '';
        } else {
            el.textContent = t('No active tab');
            el.title = '';
        }
    }

    function escapeHtml(s) {
        var d = document.createElement('div');
        d.textContent = s;
        return d.innerHTML;
    }

    // Attribute-safe variant for translated text placed inside a double-quoted
    // HTML attribute (a catalog value may contain a literal quote).
    function _escAttr(s) {
        return escapeHtml(s).replace(/"/g, '&quot;');
    }

    // Listen for active tab changes from background
    chrome.runtime.onMessage.addListener(function(msg) {
        if (msg.type === 'active-tab-changed') {
            updateActiveTabStatus(msg);
        }
        // A tab just signed in to an instance (background onTabReady adoption):
        // refresh now instead of waiting for the 2-minute poll.
        if (msg.type === 'sn-instances-changed') {
            _onSnInstancesChanged(msg.origin);
        }
        // OS-notification click (background.js notifications.onClicked): open
        // the notified chat in this already-loaded page (ui/220-notification-system.js).
        if (msg.type === 'open-chat-from-notification' && typeof handleOpenChatFromNotificationMessage === 'function') {
            handleOpenChatFromNotificationMessage(msg, (chrome.tabs && typeof chrome.tabs.getCurrent === 'function')
                ? function(cb) { chrome.tabs.getCurrent(cb); } : null);
        }
    });

    // Debounced (coalesces a burst of tabs signing in at once). Re-validates the
    // header pill when the signed-in origin is the active instance and it is not
    // shown connected yet; always refreshes the multi-instance registry.
    var _snChangedTimer = null;
    var _snChangedOrigins = {};
    function _onSnInstancesChanged(origin) {
        if (origin) _snChangedOrigins[_normUrl(origin)] = true;
        if (_snChangedTimer) clearTimeout(_snChangedTimer);
        _snChangedTimer = setTimeout(function() {
            _snChangedTimer = null;
            var changed = _snChangedOrigins;
            _snChangedOrigins = {};
            // validateToken is debounced with the refresh: once per burst.
            if (Platform.instanceUrl && changed[_normUrl(Platform.instanceUrl)] && _snStatusState !== 'connected') {
                validateToken();
            }
            Platform.refreshInstances();
        }, 250);
    }

    // Query initial active tab info
    chrome.runtime.sendMessage({ type: 'get-active-tab-info' }, function(response) {
        if (chrome.runtime.lastError) return;
        if (response) updateActiveTabStatus(response);
    });

    // Intercept fetch — resolve relative SN URLs to full URLs with token
    var _origFetch = window.fetch;
    window.fetch = function(url, opts) {
        if (typeof url === 'string' && url.startsWith('/')) {
            if (!Platform.instanceUrl) {
                return Promise.reject(new Error('No ServiceNow instance connected. Visit a ServiceNow page first.'));
            }
            var fullUrl = Platform.instanceUrl + url;
            // Work on a shallow COPY so the caller's opts object is never mutated
            // (callers reuse option objects across requests), and normalize
            // headers to a plain object: a Headers instance or an array of
            // pairs would otherwise get X-UserToken set as a JS expando the
            // fetch layer ignores, silently sending the request unauthenticated.
            opts = Object.assign({}, opts || {});
            var _inHeaders = opts.headers;
            var _plainHeaders = {};
            if (typeof Headers !== 'undefined' && _inHeaders instanceof Headers) {
                _inHeaders.forEach(function(v, k) { _plainHeaders[k] = v; });
            } else if (Array.isArray(_inHeaders)) {
                for (var _hi = 0; _hi < _inHeaders.length; _hi++) {
                    if (_inHeaders[_hi] && _inHeaders[_hi].length >= 2) _plainHeaders[_inHeaders[_hi][0]] = _inHeaders[_hi][1];
                }
            } else if (_inHeaders && typeof _inHeaders === 'object') {
                _plainHeaders = Object.assign({}, _inHeaders);
            }
            opts.headers = _plainHeaders;
            opts.headers['X-UserToken'] = window.sessionToken || '';
            opts.credentials = 'include';

            var doFetch = function() {
                opts.headers['X-UserToken'] = window.sessionToken || '';
                return _origFetch.call(window, fullUrl, opts).then(function(res) {
                    if (res.status === 401) {
                        _snStatusState = 'disconnected';
                        updateSnStatus();
                        return _refreshToken().then(function(newToken) {
                            if (!newToken) {
                                return _openSnForLogin().then(function(loginToken) {
                                    if (!loginToken) return res;
                                    opts.headers['X-UserToken'] = loginToken;
                                    return _origFetch.call(window, fullUrl, opts);
                                });
                            }
                            updateSnStatus();
                            opts.headers['X-UserToken'] = newToken;
                            return _origFetch.call(window, fullUrl, opts).then(function(retryRes) {
                                if (retryRes.status === 401) {
                                    return _openSnForLogin().then(function(loginToken) {
                                        if (!loginToken) return retryRes;
                                        opts.headers['X-UserToken'] = loginToken;
                                        return _origFetch.call(window, fullUrl, opts);
                                    });
                                }
                                return retryRes;
                            });
                        });
                    }
                    // An HTML page from an /api/ URL (e.g. a hibernating instance's
                    // 200 "Instance Hibernating page") is no proof of a session.
                    // Any HTML page (e.g. a hibernating instance's 200 "Instance
                    // Hibernating page" for /stats.do or /api/...) is no proof of a
                    // session: only a non-HTML answer may mark the panel connected.
                    if (_snStatusState !== 'connected' && !_snIsHtmlResponse(res)) {
                        _snStatusState = 'connected';
                        updateSnStatus();
                    }
                    return res;
                });
            };

            if (!window.sessionToken) {
                return _refreshToken().then(function(token) {
                    if (!token) {
                        return _openSnForLogin().then(function(loginToken) {
                            if (!loginToken) return Promise.reject(new Error('Authentication timed out.'));
                            return doFetch();
                        });
                    }
                    return doFetch();
                });
            }
            return doFetch();
        }
        return _origFetch.call(window, url, opts);
    };

    // Refresh token by extracting g_ck from an open ServiceNow tab
    // Bounded: a background that never calls sendResponse (SW restarted mid-call,
    // handler threw) used to leave this promise — and every fetch awaiting it —
    // pending forever. Resolves null after PB_REFRESH_TOKEN_TIMEOUT_MS.
    var PB_REFRESH_TOKEN_TIMEOUT_MS = 5000; // hard rule: no connection call > 5s
    function _refreshToken() {
        return new Promise(function(resolve) {
            var done = false;
            var t = setTimeout(function() { if (!done) { done = true; resolve(null); } }, PB_REFRESH_TOKEN_TIMEOUT_MS);
            try {
                chrome.runtime.sendMessage({ type: 'refresh-sn-token', excludeToken: window.sessionToken || '' }, function(response) {
                    if (done) return;
                    done = true; clearTimeout(t);
                    if (chrome.runtime.lastError || !response || !response.token) {
                        resolve(null);
                        return;
                    }
                    window.sessionToken = response.token;
                    resolve(response.token);
                });
            } catch (e) { if (!done) { done = true; clearTimeout(t); resolve(null); } }
        });
    }

    // Open a ServiceNow page for the user to log in, wait for new token
    // Bounded at every step: the open-sn-for-login ack (PB_OPEN_LOGIN_ACK_MS; a
    // missing sendResponse starts the poll anyway), each poll round (_refreshToken
    // is bounded and rounds never overlap) and the whole wait (PB_LOGIN_WAIT_MS).
    var PB_OPEN_LOGIN_ACK_MS = 5000, PB_LOGIN_POLL_MS = 2000, PB_LOGIN_WAIT_MS = 240000;
    function _openSnForLogin() {
        var oldToken = window.sessionToken || '';
        return new Promise(function(resolve) {
            var settled = false, started = false, poll = null, busy = false;
            var deadline = Date.now() + PB_LOGIN_WAIT_MS;
            function finish(v) {
                if (settled) return;
                settled = true;
                if (poll) clearInterval(poll);
                clearTimeout(ackTimer);
                resolve(v);
            }
            function startPoll() {
                if (started || settled) return;
                started = true;
                poll = setInterval(function() {
                    if (Date.now() > deadline) { finish(null); return; }
                    if (busy) return;
                    busy = true;
                    _refreshToken().then(function(token) {
                        busy = false;
                        if (token && token !== oldToken) finish(token);
                    }, function() { busy = false; });
                }, PB_LOGIN_POLL_MS);
            }
            var ackTimer = setTimeout(startPoll, PB_OPEN_LOGIN_ACK_MS);
            try {
                chrome.runtime.sendMessage({ type: 'open-sn-for-login' }, function() {
                    if (chrome.runtime.lastError) { finish(null); return; }
                    clearTimeout(ackTimer);
                    startPoll();
                });
            } catch (e) { finish(null); }
        });
    }

    // Browser action proxy - routes iframe_tool actions through background service worker
    // All actions (including screenshot) go through background so it can target the correct tab
    // The caller MUST pass the explicit target tabId (chats no longer store a linked
    // tab, and background.js never falls back to the active tab). A missing tabId is
    // forwarded as null and background.js answers with a clear 'tab_id is required' error.
    Platform.sendBrowserAction = function(action, args, tabId) {
        // 'new' is forwarded for navigate (background opens a new tab).
        var targetTabId = ((typeof tabId === 'number' && isFinite(tabId)) || tabId === 'new') ? tabId : null;
        return new Promise(function(resolve) {
            chrome.runtime.sendMessage({
                type: 'browser-action',
                action: action,
                args: args,
                targetTabId: targetTabId
            }, function(response) {
                resolve(response || { error: chrome.runtime.lastError && chrome.runtime.lastError.message || 'No response' });
            });
        });
    };

    // --- Instance picker dropdown ---
    var _instanceDropdown = null;
    // Cache of the last detailed instance list we received. Lets us render the
    // dropdown INSTANTLY from known values on open, then quietly reconcile — so
    // opening never blocks on the (network-heavy) detailed probe. Persisted to
    // storage so even the first open after a reload shows the last-known list.
    var _instancesCache = null;
    var _INSTANCES_CACHE_KEY = 'snInstancesCache';

    // How long a closed / signed-out instance stays visible in the picker after we
    // last saw it live. Past this window it is evicted from the cache entirely.
    var _INSTANCE_RETENTION_MS = 24 * 60 * 60 * 1000; // 1 day

    // How long an instance may go WITHOUT an open tab before it is hidden from
    // the header pill's picker list. Tracked per cache entry as `tabLastSeen`
    // (refreshed by _cacheInstances on every probe that reports >= 1 open tab).
    // Hiding is display-only: the snInstancesCache entry, the heartbeat token
    // (instanceTokens) and per-instance settings are kept, and the row comes
    // back as soon as a tab for that origin is open again. list_instances is
    // NOT filtered (it reads the live Platform.instances registry): a tab-less
    // instance whose session is still alive stays targetable by the agent.
    var _INSTANCE_TAB_STALE_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

    // Store a slim copy (only what the dropdown renders — no tokens) in memory and
    // in chrome.storage so it survives panel reloads. Instances that drop out of the
    // live probe (tab closed / signed out) are RETAINED as disconnected until they
    // age out, so they keep showing — at the end of the list — instead of vanishing.
    // Normalize an instance URL for identity comparisons — strips trailing slashes
    // so e.g. "https://x.service-now.com" (live tab origin) and
    // "https://x.service-now.com/" (older persisted entry) merge into ONE picker row
    // instead of rendering duplicates with the same host.
    function _normUrl(u) { return String(u || '').replace(/\/+$/, ''); }
    // typeof-guarded wrappers so extracted-function harnesses need no dead registry.
    function _deadUrl(u) { return typeof _isInstanceDeadUrl === 'function' ? _isInstanceDeadUrl(u) : false; }
    function _markDead(u, tok, dead) { if (typeof _setInstanceDead === 'function') _setInstanceDead(u, tok, dead); }

    // Per-instance "disabled for agent" flags. Persisted in chrome.storage.local
    // under `disabledInstances` (map of normalized URL -> true) so the tool layer
    // (list_instances + the disabled-instance guard in tools/020-tool-execution.js)
    // can read the same source of truth from either the page bundle or the
    // service worker. Semantics: the AGENT must never use a disabled instance;
    // the USER can still open/switch to it manually from the picker.
    var _disabledInstances = {};
    var _DISABLED_INSTANCES_KEY = 'disabledInstances';
    try {
        chrome.storage.local.get(_DISABLED_INSTANCES_KEY, function(d) {
            _disabledInstances = (d && d[_DISABLED_INSTANCES_KEY]) || {};
            // Hydration races the first render: clear the signature so the next
            // refresh/render can't be short-circuited into keeping a row that
            // was drawn before the flags loaded (isInstanceDisabled fails open
            // until this callback runs).
            _instancePickerLastSig = '';
        });
    } catch (e) {}
    function isInstanceDisabled(url) { return !!_disabledInstances[_normUrl(url)]; }
    function setInstanceDisabled(url, disabled) {
        var u = _normUrl(url);
        if (disabled) _disabledInstances[u] = true; else delete _disabledInstances[u];
        try { var _o = {}; _o[_DISABLED_INSTANCES_KEY] = _disabledInstances; chrome.storage.local.set(_o); } catch (e) {}
    }
    // Expose for other page modules (this file is an IIFE).
    window.isInstanceDisabled = isInstanceDisabled;
    window.setInstanceDisabled = setInstanceDisabled;

    // Tombstones for just-removed instances: a detailed probe already in
    // flight when the user clicked remove would otherwise re-persist the URL
    // (its response was built BEFORE the background deleted the
    // instanceTokens entry) and the row would pop right back. Honoured by
    // _cacheInstances / _seedRenderList / _withRetainedInstances for 10s \u2014
    // by then the deletion has landed and the next probe stays clean.
    var _recentlyRemoved = {};
    var _REMOVED_TOMBSTONE_MS = 10000;
    function _isRecentlyRemoved(u) {
        var ts = _recentlyRemoved[u];
        if (!ts) return false;
        if (Date.now() - ts > _REMOVED_TOMBSTONE_MS) { delete _recentlyRemoved[u]; return false; }
        return true;
    }

    // True when a picker row should be hidden: no open tab and its last open
    // tab was seen more than _INSTANCE_TAB_STALE_MS ago. The ACTIVE instance is
    // not exempt (see _retireStaleActiveInstance, which moves the pill off it).
    // No timestamp (legacy entry not yet stamped) = never hidden.
    // Also stale at ANY age (meta = the picker cache entry, when known): a
    // tab-less entry confirmed dead (hibernating), or one with no tab evidence
    // (only a provisional stamp) and no background-verified token.
    function _isStaleTablessInstance(entry, tabLastSeen, now, meta) {
        if (!entry || !entry.url) return false;
        if (entry.tabs && entry.tabs.length) return false;
        meta = meta || entry;
        if (meta.dead || entry.dead || (typeof _isInstanceDeadUrl === 'function' && _isInstanceDeadUrl(entry.url))) return true;
        if ((!tabLastSeen || meta.tabSeenProvisional) && meta.url && !entry.token && !entry.connected && !meta.connected && !entry.retained) {
            return !!(meta.tabSeenProvisional);
        }
        if (!tabLastSeen) return false;
        return (now - tabLastSeen) > _INSTANCE_TAB_STALE_MS;
    }

    // Drop stale tab-less rows from a picker render list. `tabLastSeen` comes
    // from the picker cache (authoritative, kept fresh by _cacheInstances),
    // falling back to the entry's own field.
    function _hideStaleTablessInstances(list) {
        var now = Date.now();
        var seen = {};
        var metas = {};
        (_instancesCache || []).forEach(function(c) { if (c && c.url) { seen[_normUrl(c.url)] = c.tabLastSeen || 0; metas[_normUrl(c.url)] = c; } });
        return (list || []).filter(function(i) {
            if (!i || !i.url) return !!i;
            return !_isStaleTablessInstance(i, seen[_normUrl(i.url)] || i.tabLastSeen || 0, now, metas[_normUrl(i.url)]);
        });
    }

    // Active-instance URL a stale-retire switch is in flight for ('' = none).
    // Prevents repeated switch messages from overlapping refreshes.
    var _staleActiveRetiringFor = '';

    // The header pill labels from Platform.instanceUrl, which the background
    // keeps sticky (an unrelated SN tab never steals it). When the active
    // instance itself has had no open tab for _INSTANCE_TAB_STALE_MS, move the
    // pill off it: switch to the first instance with an open tab (connected
    // first, then alphabetical), or, if no instance has a tab, clear the stored
    // active instance/session so the pill shows "Not connected". Both go through
    // the existing background `switch-sn-instance` handler (snSetActiveInstance;
    // an empty instanceUrl writes instanceUrl/sessionToken/userName = ''), so no
    // new page-side storage write. Reopening a tab re-adopts it (background
    // adopts a tab's session when no instance is stored). Does NOT close an open
    // picker: this is a background housekeeping change, not a user click.
    // Uses the picker cache (tabs from the latest probe + tabLastSeen).
    // Returns true when a switch/clear message was sent.
    function _retireStaleActiveInstance() {
        var active = Platform.instanceUrl;
        if (!active || !_instancesCache) return false;
        var a = _normUrl(active);
        if (_staleActiveRetiringFor === a) return false;
        var entry = null;
        _instancesCache.forEach(function(c) { if (c && c.url && _normUrl(c.url) === a) entry = c; });
        // Unknown to the cache = no evidence it is stale; never act on a guess.
        if (!entry || !_isStaleTablessInstance(entry, entry.tabLastSeen || 0, Date.now())) return false;
        var target = _orderInstances(_instancesCache.filter(function(c) {
            return c && c.url && _normUrl(c.url) !== a && c.tabs && c.tabs.length && c.tabs[0] && c.tabs[0].id;
        }))[0] || null;
        _staleActiveRetiringFor = a;
        try {
            chrome.runtime.sendMessage({
                type: 'switch-sn-instance',
                instanceUrl: target ? target.url : '',
                tabId: target ? target.tabs[0].id : null
            }, function(response) {
                _staleActiveRetiringFor = '';
                if (chrome.runtime.lastError) return;
                // Mirror eagerly (storage.onChanged follows) unless the user
                // switched elsewhere meanwhile.
                if (_normUrl(Platform.instanceUrl || '') !== a) return;
                Platform.instanceUrl = target ? target.url : '';
                window.sessionToken = (response && response.token) || '';
                (Platform.instances || []).forEach(function(p) { if (p) p.isActive = p.url === Platform.instanceUrl; });
                updateSnStatus();
            });
        } catch (e) { _staleActiveRetiringFor = ''; return false; }
        return true;
    }

    function _cacheInstances(list) {
        if (!list) return;
        var now = Date.now();
        var merged = {};
        // 1) Carry existing cache entries forward as DISCONNECTED (no live tab) and
        //    keep their old lastSeen so they continue to age out. Legacy entries with
        //    NO lastSeen are stamped `now` so they age out from here instead of being
        //    evicted instantly (keeps eviction consistent with _seedRenderList, which
        //    retains lastSeen-less entries). Still-live ones are
        //    fully replaced with fresh data in step 2.
        (_instancesCache || []).forEach(function(c) {
            if (!c || !c.url) return;
            var u = _normUrl(c.url);
            if (_isRecentlyRemoved(u)) return;
            // A stamp invented here (legacy entry, no evidence of when a tab
            // was last seen) is marked provisional so a genuine stored stamp
            // hydrated later wins over it (see the startup hydration merge).
            merged[u] = { url: u, tabs: [], userName: c.userName || '', roles: c.roles || [], connected: false, lastSeen: c.lastSeen || now, tabLastSeen: c.tabLastSeen || 0, tabSeenProvisional: !c.tabLastSeen || !!c.tabSeenProvisional, dead: _deadUrl(u) };
        });
        // 2) Upsert everything currently live with a fresh lastSeen + latest details.
        (list || []).forEach(function(i) {
            if (!i || !i.url) return;
            var u = _normUrl(i.url);
            if (_isRecentlyRemoved(u)) return;
            // tabLastSeen only advances when the probe reports an open tab; a
            // tab-less (heartbeat-token-only) entry keeps its previous stamp so
            // it can age out of the picker (_hideStaleTablessInstances).
            var _prevTab = merged[u] && merged[u].tabLastSeen;
            var _prevProv = !_prevTab || !!(merged[u] && merged[u].tabSeenProvisional);
            var _hasTab = !!(i.tabs && i.tabs.length);
            // A token the BACKGROUND returned (not one the panel injected) was
            // verified by its probe/heartbeat: that origin is alive again.
            if (i.token && !i._injectedToken) _markDead(u, '', false);
            var _dead = _deadUrl(u);
            // No fresh `now` for a tab-less entry: only a real open tab is evidence.
            merged[u] = { url: u, tabs: i.tabs || [], userName: i.userName || '', roles: i.roles || [], connected: !!i.token && !_dead, lastSeen: now, tabLastSeen: _hasTab ? now : (_prevTab || 0), tabSeenProvisional: _hasTab ? false : _prevProv, dead: _dead };
        });
        // 2b) The ACTIVE instance must stay tracked so _retireStaleActiveInstance
        //     can age it out of the pill even after it drops out of the probe
        //     (signed out, heartbeat token deleted) or was evicted before
        //     tabLastSeen existed. Missing -> seed a provisional stamp (a genuine
        //     stored stamp still wins at hydration); never evicted below.
        var _act = (typeof Platform !== 'undefined' && Platform && Platform.instanceUrl) ? _normUrl(Platform.instanceUrl) : '';
        if (_act && !merged[_act] && !_isRecentlyRemoved(_act)) {
            merged[_act] = { url: _act, tabs: [], userName: '', roles: [], connected: false, lastSeen: now, tabLastSeen: 0, tabSeenProvisional: true, dead: _deadUrl(_act) };
        }
        // 3) Drop anything not seen within the retention window (except the active one).
        var cutoff = now - _INSTANCE_RETENTION_MS;
        _instancesCache = Object.keys(merged).map(function(k) { return merged[k]; })
            .filter(function(c) { return (c.lastSeen || 0) >= cutoff || (_act && c.url === _act); });
        _persistInstancesCache();
    }

    // Single storage write site for the picker cache.
    function _persistInstancesCache() {
        try { var _o = {}; _o[_INSTANCES_CACHE_KEY] = _instancesCache; chrome.storage.local.set(_o); } catch (e) {}
    }

    // Build the picker's render list from a fresh live probe: the live instances
    // (which still carry tokens for roles/test) plus any cached-but-no-longer-live
    // instances rendered as disconnected "signed out" rows. Connected first.
    function _withRetainedInstances(liveList) {
        liveList = (liveList || []).filter(function(i) { return i && !_isRecentlyRemoved(_normUrl(i.url)); });
        var liveUrls = {};
        liveList.forEach(function(i) { if (i && i.url) liveUrls[_normUrl(i.url)] = true; });
        // Retained rows follow the 1-day retention window as before; the active
        // entry kept past it (only so it can age to stale) is not listed.
        var _cut = Date.now() - _INSTANCE_RETENTION_MS;
        var retained = (_instancesCache || []).filter(function(c) {
            return c && c.url && !liveUrls[_normUrl(c.url)] && (!c.lastSeen || c.lastSeen >= _cut);
        }).map(function(c) {
            return { url: c.url, tabs: [], userName: c.userName || '', roles: c.roles || [], connected: false, retained: true };
        });
        return _orderInstances(_hideStaleTablessInstances(liveList.concat(retained)));
    }

    // Render list for a cache-seeded open (before the live probe returns): mark any
    // entry we have no live session for AND no open tab as a signed-out row, so the
    // instant-open view matches what the reconciling refresh will show.
    function _seedRenderList(seed) {
        var cutoff = Date.now() - _INSTANCE_RETENTION_MS;
        seed = (seed || []).filter(function(i) {
            return i && (!i.lastSeen || i.lastSeen >= cutoff) && !_isRecentlyRemoved(_normUrl(i.url));
        });
        return _orderInstances(_hideStaleTablessInstances(seed.map(function(i) {
            if (!i) return i;
            var connected = !!(i.token || i.connected);
            var hasTab = !!(i.tabs && i.tabs.length);
            if (!connected && !hasTab) {
                return { url: i.url, tabs: [], userName: i.userName || '', roles: i.roles || [], connected: false, retained: true };
            }
            return i;
        })));
    }

    // Deterministic display order: connected instances first, signed-out last,
    // alphabetical by URL within each group. Deterministic (not probe order) so the
    // cache-seeded open and the reconciling refresh yield the same signature and
    // never flicker a re-render when nothing actually changed.
    function _orderInstances(list) {
        return (list || []).filter(Boolean).slice().sort(function(a, b) {
            var ac = (a.token || a.connected) ? 0 : 1;
            var bc = (b.token || b.connected) ? 0 : 1;
            if (ac !== bc) return ac - bc;
            return String(a.url || '').localeCompare(String(b.url || ''));
        });
    }

    // Hydrate the cache from storage at startup so the very first open (before any
    // live probe returns) can still show the last-known instances instead of a
    // "checking…" placeholder. Guarded so it never clobbers fresher in-memory data.
    try {
        chrome.storage.local.get(_INSTANCES_CACHE_KEY, function(d) {
            _hydrateInstancesCache((d && d[_INSTANCES_CACHE_KEY]) || []);
        });
    } catch (e) {}

    function _hydrateInstancesCache(stored) {
        if (!stored || !stored.length) return;
        if (!_instancesCache || !_instancesCache.length) {
            _instancesCache = stored;
            return;
        }
        // A live refresh beat hydration: fold in stored entries the fresh
        // list doesn't know about so retained instances aren't evicted.
        // The live probe has ALREADY run and did not see these entries, so
        // they have no live session right now — fold them in as disconnected
        // rather than trusting a connected flag persisted by a prior session.
        var known = {};
        _instancesCache.forEach(function(c) { if (c && c.url) known[_normUrl(c.url)] = c; });
        var _stampFixed = false;
        stored.forEach(function(c) {
            if (!c || !c.url) return;
            var mem = known[_normUrl(c.url)];
            if (mem) {
                // The probe-first run had no stored history and invented a
                // provisional "now" tab stamp; a real stored stamp wins so an
                // instance whose tab has been gone 14+ days stays stale.
                if (mem.tabSeenProvisional && c.tabLastSeen && !(mem.tabs && mem.tabs.length)) {
                    mem.tabLastSeen = c.tabLastSeen;
                    mem.tabSeenProvisional = !!c.tabSeenProvisional;
                    _stampFixed = true;
                }
                return;
            }
            _instancesCache.push({ url: _normUrl(c.url), tabs: [], userName: c.userName || '', roles: c.roles || [], connected: false, lastSeen: c.lastSeen || 0, tabLastSeen: c.tabLastSeen || 0, tabSeenProvisional: !!c.tabSeenProvisional });
        });
        if (_stampFixed) {
            _persistInstancesCache();
            // The probe already ran with the provisional stamp; re-check now.
            _retireStaleActiveInstance();
        }
    }
    // Last-rendered instance list signature — used to skip re-rendering when
    // nothing meaningful changed (avoids collapsing an open per-row roles panel
    // or flickering when a refresh returns identical data).
    var _instancePickerLastSig = '';
    // The instance list the CURRENTLY mounted dropdown DOM was built from. The
    // remove \u2715 confirms through an ASYNC dialog (showConfirmModal), so by the
    // time the user clicks Confirm the per-row forEach closure's `instances`
    // array can be a render behind (a window-focus _refreshInstancePicker may
    // have swapped the DOM meanwhile). _removeInstanceEntry re-renders from this
    // instead of the stale closure list.
    var _lastRenderedInstances = [];

    // ── Remove-confirm in-flight guard ──────────────────────────────────────
    // The picker paints ABOVE the shared confirm dialog (--z-dropdown 10011 vs
    // --z-modal 10006, css/00-tokens.css:173,178). The tokens are deliberately NOT
    // reordered: --z-modal also backs .jobs-expand-overlay (css/23-actions.css:1747)
    // and the whole ladder is load-bearing elsewhere (documented order in
    // css/00-tokens.css:163-168, "stay below --z-modal/--z-snackbar" in
    // css/25-ws-files.css:16, Escape precedence in js/core/120-init.js:216-220) —
    // lifting the modal over 10011 would also lift it over --z-snackbar (10010) and
    // force --z-tooltip to move again. So the picker is neutralised locally instead.
    // While a remove confirm is awaiting an answer this flag:
    //   (a) refuses to open a SECOND dialog — there is a single global
    //       modalResolve (ui/220-notification-system.js:656,782), so a second
    //       showConfirmModal overwrites the first resolver and the first promise
    //       would dangle forever (rapid double-click on ✕, or ✕ on another row);
    //   (b) marks the dropdown .confirm-pending (css/04-header.css:235) +
    //       `inert`, which makes it click-through and un-tabbable, so no row can
    //       run switchToInstance while an aria-modal dialog is open — and clicks
    //       landing in the overlap region reach the dialog underneath.
    var _removeConfirmPending = false;

    // Read the flag through this: it is only trusted while the shared dialog is
    // actually on screen. If some OTHER modal steals modalResolve our promise
    // never settles, and a bare boolean would leave the picker inert forever —
    // reading it in that state heals the flag instead.
    function _isRemoveConfirmPending() {
        if (!_removeConfirmPending) return false;
        var ov = document.getElementById('modal-overlay');
        if (ov && ov.classList.contains('show')) return true;
        // Sweep 753-773 (F2-stale-pending-inert-dropdown): heal through the
        // setter so a mounted dropdown also sheds .confirm-pending + inert —
        // the bare boolean left the picker click-through until it was closed
        // and reopened (the \u2715 that allegedly self-heals it was itself
        // unclickable, and the focus-refresh signature short-circuit skips a
        // re-render because the signature ignores pending state).
        _setRemoveConfirmPending(false); // stale — no dialog is up
        return false;
    }

    function _setRemoveConfirmPending(pending) {
        _removeConfirmPending = !!pending;
        if (!_instanceDropdown) return;   // closed meanwhile — re-applied on the next render
        if (_removeConfirmPending) _instanceDropdown.classList.add('confirm-pending');
        else _instanceDropdown.classList.remove('confirm-pending');
        _instanceDropdown.inert = _removeConfirmPending;
    }

    function showInstancePicker() {
        if (_instanceDropdown) { hideInstancePicker(); return; }
        // Only one header dropdown open at a time (shared registry in ui/240-layout.js)
        if (typeof closeAllHeaderMenus === 'function') closeAllHeaderMenus('instances');
        // Open INSTANTLY from the last-known instance list so the dropdown never
        // waits on the network-heavy detailed probe. Prefer our persisted picker
        // cache, then the live Platform.instances registry; only show a brief
        // "checking…" placeholder when nothing is known yet (e.g. fresh install).
        var seed = (_instancesCache && _instancesCache.length) ? _instancesCache
                 : (Platform.instances && Platform.instances.length) ? Platform.instances
                 : null;
        var seeded = seed ? _seedRenderList(seed) : [];
        if (seeded.length) {
            renderInstanceDropdown(seeded);
        } else {
            // Nothing known (fresh install) or every cached entry aged past the
            // retention window — show the loading placeholder, not "no tabs".
            renderInstanceDropdown([], true);          // loading placeholder
            _instancePickerLastSig = '\u0000loading';  // force first response to re-render
        }
        // If neither status anchor was mounted, renderInstanceDropdown bailed (and
        // already called hideInstancePicker). With no dropdown there is nothing to
        // reconcile or keep in sync — don't fire a pointless probe or leak a
        // window-focus listener that would otherwise accumulate on every failed open.
        if (!_instanceDropdown) return;
        // Kick off ONE fresh detailed fetch to reconcile the cached view.
        _refreshInstancePicker();
        // Stay in sync WITHOUT polling: re-fetch only when the user returns focus
        // to the panel (e.g. after logging out / switching user in a SN tab).
        // Event-driven — so an open dropdown never fires REST calls non-stop.
        // remove-before-add keeps it idempotent (never stacks duplicate listeners).
        window.removeEventListener('focus', _refreshInstancePicker);
        window.addEventListener('focus', _refreshInstancePicker);
    }

    // One-shot detailed refresh: update the cache and re-render only when the
    // visible signature actually changed (no flicker, no needless work). An
    // in-flight guard collapses overlapping triggers (the open-time call racing a
    // window-focus event) into a single detailed probe.
    // Timestamp (0 = idle) rather than a boolean: if the callback never fires
    // (SW restart / context churn), an in-flight older than 10s is treated as
    // stale so a new probe is allowed instead of wedging refreshes forever.
    var _refreshInFlightAt = 0;
    var _REFRESH_STALE_MS = 10000;
    function _refreshInstancePicker() {
        if (_refreshInFlightAt && (Date.now() - _refreshInFlightAt) < _REFRESH_STALE_MS) return;
        _refreshInFlightAt = Date.now();
        try {
            chrome.runtime.sendMessage({ type: 'list-sn-instances-detailed' }, function(response) {
                _refreshInFlightAt = 0;
                if (chrome.runtime.lastError || !response) return;
                var instances = _reconcileActiveToken(response.instances || []);
                _cacheInstances(instances);                     // warm + persist (retains closed)
                if (!_instanceDropdown) return;                 // closed while in flight — cache already warmed
                var renderList = _withRetainedInstances(instances);
                if (_instancesSignature(renderList) === _instancePickerLastSig) return;
                renderInstanceDropdown(renderList);
            });
        } catch (e) { _refreshInFlightAt = 0; }                 // context invalidated — don't wedge future refreshes
    }

    function hideInstancePicker() {
        window.removeEventListener('focus', _refreshInstancePicker);
        _refreshInFlightAt = 0;
        _instancePickerLastSig = '';
        _teardownDropdownDom();
    }
    // Expose for the shared header-menu mutual-exclusion registry
    // (closeAllHeaderMenus in ui/240-layout.js) — this file is an IIFE.
    window.hideInstancePicker = hideInstancePicker;

    // Tear down ONLY the dropdown DOM + its element-scoped listeners. Used both
    // by hideInstancePicker (full close) and by renderInstanceDropdown (swap the
    // DOM on re-render) — kept separate so a re-render doesn't drop the
    // window-focus refresh listener that lives for the whole open session.
    function _teardownDropdownDom() {
        if (_instanceDropdown) {
            _instanceDropdown.remove();
            _instanceDropdown = null;
            document.removeEventListener('click', _onClickOutsideDropdown, true);
            window.removeEventListener('resize', _onWindowResizeDropdown);
        }
    }

    // Cheap signature of the instance list — stable unless something the user can
    // actually see has changed (URL set, tab count, username, role tier).
    function _instancesSignature(instances) {
        try {
            return instances.map(function(i) {
                var host = (i.url || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
                var perm = (typeof instancePermissions !== 'undefined' && instancePermissions[host]) || {};
                return [
                    i.url || '',
                    (i.tabs || []).length,
                    i.userName || '',
                    (i.roles || []).slice().sort().join(','),
                    (i.token || i.connected) ? 'c' : 'd',
                    perm.tier || 'manual',
                    _disabledInstances[_normUrl(i.url)] ? 'x' : ''
                ].join('|');
            }).join('\n');
        } catch (e) { return String(Date.now()); }
    }

    function _onWindowResizeDropdown() {
        if (!_instanceDropdown) return;
        var anchor = document.getElementById('ext-sn-status');
        if (anchor && anchor.offsetParent === null) anchor = document.getElementById('home-ext-sn-status');
        if (!anchor) return;
        var rect = anchor.getBoundingClientRect();
        _instanceDropdown.style.top = (rect.bottom + 4) + 'px';
        _instanceDropdown.style.right = (window.innerWidth - rect.right) + 'px';
        _instanceDropdown.style.maxWidth = Math.max(220, rect.right - 8) + 'px';
    }

    function _onClickOutsideDropdown(e) {
        // A click inside the shared confirm dialog (#modal-overlay, html/body.html:384)
        // is NOT an outside click. The remove \u2715 opens showConfirmModal ON TOP of the
        // still-open picker, and this listener runs in the CAPTURE phase \u2014 without this
        // guard the Confirm/Cancel click would tear the dropdown down before the modal
        // promise resolved, and the post-confirm re-render would then pop a picker the
        // user never reopened back onto the screen.
        if (e.target && e.target.closest && e.target.closest('#modal-overlay')) return;
        if (_instanceDropdown && !_instanceDropdown.contains(e.target) && !e.target.closest('#ext-sn-status') && !e.target.closest('#home-ext-sn-status')) {
            hideInstancePicker();
        }
    }

    // Durably forget ONE instance from the picker. Callers MUST have confirmed
    // first (showConfirmModal) \u2014 this is only the commit step, and its body is
    // unchanged from the two-step inline confirm it replaced: tombstone, purge the
    // picker cache (memory + chrome.storage.local.snInstancesCache), clear the
    // stale disabled flag, drop the background's per-origin heartbeat token, then
    // re-render + refresh the header pill.
    function _removeInstanceEntry(rawUrl) {
        var u = _normUrl(rawUrl);
        // 0) Tombstone the URL so an in-flight probe response can't re-persist it.
        _recentlyRemoved[u] = Date.now();
        // 1) Drop from the picker cache (memory + storage) so re-opens don't seed it back.
        _instancesCache = (_instancesCache || []).filter(function(c) { return c && _normUrl(c.url) !== u; });
        try { var _o = {}; _o[_INSTANCES_CACHE_KEY] = _instancesCache; chrome.storage.local.set(_o); } catch (err) {}
        // 2) Clear any stale disabled flag for the removed URL.
        setInstanceDisabled(u, false);
        // 3) Drop the background's per-origin heartbeat token so
        //    snGetInstancesDetailed stops folding the instance back in.
        try { chrome.runtime.sendMessage({ type: 'remove-sn-instance', instanceUrl: u }, function() { void chrome.runtime.lastError; }); } catch (err) {}
        // 4) Re-render immediately without the removed row \u2014 from the list the
        //    mounted DOM was built from, never a stale forEach closure. The sig reset
        //    happens unconditionally so that if the picker WAS closed while the dialog
        //    was up (header pill re-click, Escape reaching the menus), the next open
        //    re-renders instead of short-circuiting on the pre-removal signature.
        var newList = (_lastRenderedInstances || []).filter(function(i) { return i && _normUrl(i.url) !== u; });
        _instancePickerLastSig = '';
        if (_instanceDropdown) {
            renderInstanceDropdown(newList);   // also refreshes _lastRenderedInstances
        } else {
            _lastRenderedInstances = newList;
        }
        updateSnStatus();
    }

    function renderInstanceDropdown(instances, isLoading) {
        // Swap out the old DOM but keep the window-focus refresh listener alive
        // (it spans the whole open session, not a single render).
        _teardownDropdownDom();
        _instancePickerLastSig = _instancesSignature(instances);
        _lastRenderedInstances = instances || [];
        var anchor = document.getElementById('ext-sn-status');
        if (anchor && anchor.offsetParent === null) anchor = document.getElementById('home-ext-sn-status');
        if (!anchor) {
            // Both anchors are unmounted/hidden — we can't position the dropdown,
            // so fully close (also drops the focus listener).
            hideInstancePicker();
            return;
        }

        var dd = document.createElement('div');
        // Chrome (bg/border/radius/shadow) comes from the shared .header-menu
        // class (04-header.css) so all header pill dropdowns match.
        // Carry the in-flight remove-confirm state onto the fresh DOM: a
        // window-focus refresh can re-render WHILE the dialog is up, and the new
        // dropdown must stay neutralised (and drop it again once it is stale).
        var _pending = _isRemoveConfirmPending();
        dd.className = 'ext-instance-dropdown header-menu' + (_pending ? ' confirm-pending' : '');
        dd.inert = _pending;
        // Shared banded section title (round-5 unification): same band + icon
        // pattern as every other header pill dropdown.
        var _instTitleIcon = (typeof UI_ICONS !== 'undefined' && UI_ICONS.globe) ? UI_ICONS.globe : '';
        dd.innerHTML = '<div class="menu-section-title"><span class="section-icon">' + _instTitleIcon + '</span>' + escapeHtml(t('Instances')) + '</div>';

        if (instances.length === 0) {
            dd.innerHTML += isLoading
                ? '<div class="ext-instance-empty">' + escapeHtml(t('Checking ServiceNow connections…')) + '</div>'
                : '<div class="ext-instance-empty">' + escapeHtml(t('No ServiceNow tabs open.')) + '<br>' + escapeHtml(t('Open a ServiceNow page to connect.')) + '</div>';
        } else {
            instances.forEach(function(inst) {
                var isActive = inst.url === Platform.instanceUrl;
                // Connected = we hold a valid token: either a live tab's g_ck OR a cached
                // heartbeat token that still passes touch-session. Tab-less instances stay
                // connected (the heartbeat keeps the session warm for multi-instance work).
                // The background probe now reports an EMPTY token for an open-but-logged-out
                // tab, so a logged-out session correctly reads as signed-out here without a
                // tab-presence check (which would wrongly demote valid tab-less instances).
                // ...but never a dead (hibernating) instance, whatever token it holds.
                var isConnected = !!(inst.token || inst.connected) && !_isInstanceDeadUrl(inst.url);
                // Non-connected rows (logged out while open, or closed/evicted) render as a
                // dimmed "signed out" row that OPENS on click instead of selecting.
                var signedOut = !isConnected;
                var host = inst.url.replace(/^https?:\/\//, '').replace(/\/$/, '');
                var shortName = host.split('.')[0];
                var instPerms = instancePermissions[host] || { tier: 'manual', tools: {} };
                var currentTier = instPerms.tier || 'manual';
                var hasTab = !!(inst.tabs && inst.tabs.length);
                var agentDisabled = isInstanceDisabled(inst.url);
                var row = document.createElement('div');
                row.className = 'ext-instance-row' + (isActive ? ' active' : '') + (signedOut ? ' retained' : '') + (agentDisabled ? ' agent-disabled' : '');
                var openIcon = typeof UI_ICONS !== 'undefined' ? UI_ICONS.externalLink : '&#x2197;';
                var userName = inst.userName || '';
                var roles = signedOut ? [] : (inst.roles || []);  // signed-out rows show no privilege badge
                // Privilege badge replaces username when present. Priority: security_admin > admin > snc_external.
                var badgeHtml = '';
                var rolesTitle = _escAttr(t('Click to view all roles'));
                var shieldIcon = (typeof UI_ICONS !== 'undefined' && UI_ICONS.shield) ? UI_ICONS.shield : '&#x1F6E1;';
                var lockIcon = (typeof UI_ICONS !== 'undefined' && UI_ICONS.lock) ? UI_ICONS.lock : '&#x1F512;';
                if (roles.indexOf('maint') !== -1) {
                    // maint: not a sys_user, no roles, but more access than admin (see snDetectMaint).
                    badgeHtml = '<span class="ext-instance-role-badge danger" title="' + rolesTitle + '">' + shieldIcon + 'maint</span>';
                } else if (roles.indexOf('security_admin') !== -1) {
                    badgeHtml = '<span class="ext-instance-role-badge danger" title="' + rolesTitle + '">' + shieldIcon + 'security_admin</span>';
                } else if (roles.indexOf('admin') !== -1) {
                    badgeHtml = '<span class="ext-instance-role-badge warn" title="' + rolesTitle + '">' + shieldIcon + 'admin</span>';
                } else if (roles.indexOf('snc_external') !== -1) {
                    badgeHtml = '<span class="ext-instance-role-badge muted" title="' + rolesTitle + '">' + lockIcon + 'snc_external</span>';
                }
                var userSuffix = signedOut
                    ? ' <span class="ext-instance-signedout" title="' + _escAttr(t('No live session — click to open and sign in')) + '">· ' + escapeHtml(t('signed out')) + '</span>'
                    : (!badgeHtml && userName)
                        ? ' <span class="ext-instance-user" title="' + rolesTitle + '">· ' + escapeHtml(userName) + '</span>'
                        : '';
                // Per-row agent control: rows WITH a live tab get a Disable/Enable
                // toggle (agent must never use a disabled instance); rows with NO
                // live tab get a remove \u2715 (confirmed through the extension's
                // shared confirm dialog). The remove button is hidden for the ACTIVE
                // instance so the current session can never be yanked out from under
                // the user.
                var closeIcon = (typeof UI_ICONS !== 'undefined' && UI_ICONS.close) ? UI_ICONS.close : '&#x2715;';
                var disabledPill = agentDisabled
                    ? '<span class="ext-instance-disabled-pill" title="' + _escAttr(t('The agent will not use this instance')) + '">' + escapeHtml(t('disabled')) + '</span>'
                    : '';
                var controlHtml = '';
                if (hasTab || isActive) {
                    // Live-tab rows AND the active instance (even tab-less \u2014 the
                    // agent still resolves it as the default target via its cached
                    // heartbeat token) get the Disable toggle; Remove stays
                    // suppressed for the active instance.
                    controlHtml = '<button class="ext-instance-disable' + (agentDisabled ? ' on' : '') + '" title="' +
                        (agentDisabled
                            ? _escAttr(t('Agent is blocked from {host} — click to re-enable', { host: host }))
                            : _escAttr(t('Prevent the agent from using {host}', { host: host }))) + '">' +
                        escapeHtml(agentDisabled ? t('Enable') : t('Disable')) + '</button>';
                } else {
                    controlHtml = '<button class="ext-instance-remove" title="' + _escAttr(t('Remove {host} from this list', { host: host })) + '">' + closeIcon + '</button>';
                }
                row.innerHTML = '<span class="ext-instance-dot' + (isConnected ? ' ok' : '') + '"></span>' +
                    '<span class="ext-instance-name" title="' + escapeHtml(host) + '">' + escapeHtml(shortName) + userSuffix + '</span>' +
                    badgeHtml +
                    disabledPill +
                    '<a class="ext-instance-open" href="' + escapeHtml(inst.url) + '" target="_blank" title="' + _escAttr(t('Open {host}', { host: host })) + '">' + openIcon + '</a>' +
                    _tierSegmentsHtml(currentTier) +
                    controlHtml +
                    '<button class="ext-instance-test" style="display:none;">' + escapeHtml(t('Test')) + '</button>';

                // Wrap row + collapsible roles panel together so the panel sits directly below.
                var item = document.createElement('div');
                item.className = 'ext-instance-item';
                item.appendChild(row);
                var rolesPanel = document.createElement('div');
                rolesPanel.className = 'ext-instance-roles-panel';
                rolesPanel.hidden = true;
                item.appendChild(rolesPanel);

                row.addEventListener('click', function(e) {
                    if (e.target.classList.contains('ext-instance-test')) return;
                    if (e.target.closest('.ext-instance-open')) return;
                    if (e.target.closest('.ext-instance-remove') || e.target.closest('.ext-instance-disable')) return;
                    if (e.target.closest('.ext-instance-role-badge') || e.target.closest('.ext-instance-user')) {
                        // Toggle roles panel
                        e.stopPropagation();
                        toggleRolesPanel(inst, rolesPanel);
                        return;
                    }
                    if (e.target.closest('.ext-instance-tier')) {
                        // Segmented Manual / Auto / Dev control: a click on a segment
                        // selects that tier; a click on the wrapper cycles to the next.
                        e.stopPropagation();
                        var seg = e.target.closest('.ext-tier-opt');
                        var newTier = seg ? seg.getAttribute('data-tier') : TIER_ORDER[(TIER_ORDER.indexOf(currentTier) + 1) % TIER_ORDER.length];
                        if (TIER_ORDER.indexOf(newTier) === -1) newTier = 'manual';
                        if (!instancePermissions[host]) instancePermissions[host] = { tier: 'manual', tools: {} };
                        instancePermissions[host].tier = newTier;
                        saveInstancePermissions();
                        renderInstanceDropdown(instances); // Re-render
                        if (typeof renderToolPermissions === 'function') renderToolPermissions();
                        updateSnStatus();
                        return;
                    }
                    if (isActive && isConnected) {
                        // Already the current, connected instance — a click just
                        // confirms the selection. Re-running switchToInstance can
                        // transiently demote it (no live tab token to hand back), so
                        // just close the picker instead of round-tripping a switch.
                        hideInstancePicker();
                        return;
                    }
                    if (!isConnected) {
                        // Logged out / closed (no live session): open the instance so
                        // the user can sign in, rather than selecting a dead session.
                        // A connected instance just gets selected as current below.
                        var openLink = row.querySelector('.ext-instance-open');
                        if (openLink) { openLink.click(); } else { window.open(inst.url, '_blank'); }
                        return;
                    }
                    switchToInstance(inst);
                });

                row.querySelector('.ext-instance-test').addEventListener('click', function(e) {
                    e.stopPropagation();
                    testInstanceConnection(inst, row);
                });

                // Disable/Enable toggle (rows WITH a live tab): flip the persisted
                // per-instance "agent may not use this" flag and re-render in place
                // (same pattern as the tier toggle above).
                var disableBtn = row.querySelector('.ext-instance-disable');
                if (disableBtn) {
                    disableBtn.addEventListener('click', function(e) {
                        e.stopPropagation();
                        setInstanceDisabled(inst.url, !isInstanceDisabled(inst.url));
                        _instancePickerLastSig = ''; // sig short-circuit must not skip the fresh render
                        renderInstanceDropdown(instances);
                        updateSnStatus();
                    });
                }

                // Remove button (rows with NO live tab): ONE click opens the
                // extension's shared confirm dialog \u2014 showConfirmModal
                // (ui/230-modals.js:59), the same helper every other destructive
                // action uses (e.g. mergeSidebarPR ui/120-ui-utils.js:458, discard
                // changes ui/115-workspace-files-sidebar.js:682). Confirm commits
                // via _removeInstanceEntry; Cancel / Escape / backdrop do nothing.
                // The picker deliberately stays OPEN behind the dialog (the modal
                // overlay is excluded in _onClickOutsideDropdown) so the row visibly
                // disappears as the dialog closes \u2014 same "surface stays, act +
                // re-render on confirm" shape as mergeSidebarPR.
                var removeBtn = row.querySelector('.ext-instance-remove');
                if (removeBtn) {
                    removeBtn.addEventListener('click', function(e) {
                        // Synchronous, BEFORE any await/then: the row click handler
                        // must never see this and switch instances.
                        e.stopPropagation();
                        // Re-entrancy: never a second dialog while one is pending.
                        // Both conditions matter — the flag covers OUR dialog (and
                        // self-heals if it went stale), the overlay probe also covers
                        // an unrelated modal that already owns the shared
                        // modalResolve, which we must not overwrite either.
                        if (_isRemoveConfirmPending()) return;
                        var _ov = document.getElementById('modal-overlay');
                        if (_ov && _ov.classList.contains('show')) return;
                        // Captured now \u2014 `inst`/`row` may be detached by a re-render
                        // while the dialog is up, so only this plain string is used after.
                        var url = inst.url;
                        var title = t('Remove {host}?', { host: host });
                        var msg = t('AppAgent forgets its cached session for {host} and drops it from this list. Nothing changes on the instance itself — it reappears here as soon as a ServiceNow tab for it is opened again.',
                            { host: '<strong>' + escapeHtml(host) + '</strong>' });
                        // Resolved LAZILY at click time. platform-bridge.js is an IIFE
                        // concatenated AFTER the page bundle (build/build.js:485,
                        // skills/extension-dev/build.js:176), so the top-level
                        // `async function showConfirmModal` is already a hoisted window
                        // global before any click can happen; the guard only covers a
                        // stripped/partial build where the page tier is absent.
                        if (typeof window.showConfirmModal === 'function') {
                            // Set BEFORE the call so the dropdown is already inert when
                            // showModal mounts the overlay; cleared in BOTH settle paths
                            // (confirm AND cancel/Escape/backdrop/reject) so the picker
                            // is usable again the moment the dialog closes.
                            _setRemoveConfirmPending(true);
                            Promise.resolve(window.showConfirmModal(title, msg, 'danger')).then(function(ok) {
                                _setRemoveConfirmPending(false);
                                if (ok) _removeInstanceEntry(url);
                            })['catch'](function() { _setRemoveConfirmPending(false); });
                            return;
                        }
                        // Fallback (dialog helper genuinely unavailable, e.g. a stripped
                        // build without the page tier): the requirement is that removal is
                        // ALWAYS confirmed through a dialog. Native window.confirm still IS
                        // a dialog, so it stays the fallback — but when even that is
                        // missing the button is a deliberate no-op: never a silent,
                        // unconfirmed removal. Synchronous + browser-modal, so it needs no
                        // in-flight guard of its own.
                        if (typeof window.confirm === 'function') {
                            if (window.confirm(title)) _removeInstanceEntry(url);
                            return;
                        }
                        try {
                            console.warn('[AppAgent] Instance remove skipped for ' + url +
                                ' \u2014 no confirm dialog available (showConfirmModal and window.confirm both missing);' +
                                ' refusing to remove without confirmation.');
                        } catch (err) {}
                    });
                }

                dd.appendChild(item);

                // Active + already connected: show tier immediately, no test needed
                if (isActive && !signedOut && _snStatusState === 'connected') {
                    var dot = row.querySelector('.ext-instance-dot');
                    if (dot) dot.className = 'ext-instance-dot ok';
                } else if (isActive && !signedOut) {
                    testInstanceConnection(inst, row);
                }
                // Active row often has empty roles (probe can't read g_ck) — fetch them
                // via the session token so the privilege badge shows for it too.
                if (isActive && !signedOut) {
                    _ensureActiveRoles(inst, instances);
                }
            });
        }

        var rect = anchor.getBoundingClientRect();
        dd.style.top = (rect.bottom + 4) + 'px';
        dd.style.right = (window.innerWidth - rect.right) + 'px';
        // Cap width to the space available from the left edge of the viewport up to the
        // anchor's right edge (with an 8px gutter), so long role names can't push the
        // dropdown off-screen to the left in narrow panels.
        dd.style.maxWidth = Math.max(220, rect.right - 8) + 'px';
        document.body.appendChild(dd);
        _instanceDropdown = dd;

        setTimeout(function() {
            document.addEventListener('click', _onClickOutsideDropdown, true);
        }, 0);
        window.addEventListener('resize', _onWindowResizeDropdown);
    }

    function switchToInstance(inst) {
        if (!inst || !inst.url) return;
        // Bind to a live tab when one is open; otherwise switch tab-less using the cached
        // heartbeat token (the background fills it in). Only fall back to opening the
        // instance when neither a tab nor a usable cached token is available.
        var tabId = (inst.tabs && inst.tabs[0] && inst.tabs[0].id) || null;
        chrome.runtime.sendMessage({
            type: 'switch-sn-instance',
            instanceUrl: inst.url,
            tabId: tabId
        }, function(response) {
            if (chrome.runtime.lastError) return;
            if (response && response.token) {
                // Persist the OUTGOING instance's token into the per-origin heartbeat
                // cache so it stays connected in the picker after we switch away. The
                // background probe folds instanceTokens entries back in for tab-less or
                // unreadable-tab instances, and the heartbeat keeps validating them
                // (dropping them on a hard 401), so this never resurrects a dead session.
                var _prevUrl = Platform.instanceUrl;
                var _prevToken = window.sessionToken;
                if (_prevUrl && _prevToken && _prevUrl !== inst.url) {
                    try {
                        chrome.storage.local.get('instanceTokens', function(d) {
                            var map = (d && d.instanceTokens) || {};
                            map[_prevUrl] = {
                                token: _prevToken,
                                userName: (window.NOW && window.NOW.user_name) || (map[_prevUrl] && map[_prevUrl].userName) || ''
                            };
                            chrome.storage.local.set({ instanceTokens: map });
                        });
                    } catch (e) {}
                }
                window.sessionToken = response.token;
                Platform.instanceUrl = inst.url;
                updateSnStatus();
                hideInstancePicker();
            } else if (!tabId) {
                // No live tab and no usable cached token — the background has already
                // committed the switch (signed-out), so treat it as a completed
                // switch-to-signed-out: reflect it in the UI, close the picker, and
                // open the instance so the user can sign in.
                Platform.instanceUrl = inst.url;
                _snStatusState = 'disconnected';
                updateSnStatus();
                hideInstancePicker();
                window.open(inst.url, '_blank');
            } else {
                // Had a tab but no token came back (logged out mid-switch): keep it active
                // and let the status/test reflect the signed-out state.
                Platform.instanceUrl = inst.url;
                updateSnStatus();
                hideInstancePicker();
            }
        });
    }

    // Toggle the per-row roles panel. On first open, fetches the full role list
    // (direct + inherited) for the instance's session user and caches it on the inst object.
    function toggleRolesPanel(inst, panel) {
        if (!panel.hidden) {
            panel.hidden = true;
            return;
        }
        panel.hidden = false;

        // Already fetched? Just re-render.
        if (inst._allRoles) {
            renderRolesPanel(panel, inst._allRoles, inst.userName);
            return;
        }

        // Render loading state
        panel.innerHTML = '<div class="ext-roles-loading">' + escapeHtml(t('Loading roles…')) + '</div>';

        var _loadRoles = function(token) {
            var url = inst.url + '/api/now/table/sys_user_has_role'
                + '?sysparm_query=user=javascript:gs.getUserID()'
                + '&sysparm_fields=role.name,inherited'
                + '&sysparm_limit=500';
            _origFetch.call(window, url, {
                method: 'GET',
                headers: { 'X-UserToken': token, 'Accept': 'application/json' },
                credentials: 'include'
            }).then(function(res) {
                if (!res.ok) throw new Error('HTTP ' + res.status);
                return res.json();
            }).then(function(data) {
                var rows = (data && data.result) || [];
                var all = [];
                for (var i = 0; i < rows.length; i++) {
                    var name = rows[i] && rows[i]['role.name'];
                    if (!name) continue;
                    all.push({ name: name, inherited: String(rows[i].inherited) === 'true' });
                }
                // Sort: direct roles first (alphabetical), then inherited (alphabetical)
                all.sort(function(a, b) {
                    if (a.inherited !== b.inherited) return a.inherited ? 1 : -1;
                    return a.name.localeCompare(b.name);
                });
                inst._allRoles = all;
                if (!panel.hidden) renderRolesPanel(panel, all, inst.userName);
            }).catch(function(err) {
                // Friendly message; keep technical detail (e.g. "HTTP 401") in the
                // tooltip only so non-technical users aren't shown raw status codes.
                var detail = String((err && err.message) || err || '');
                var msg = /401/.test(detail) ? t('Session expired — open the instance and sign in again.')
                        : t('Could not load roles. Open the instance and try again.');
                panel.innerHTML = '<div class="ext-roles-empty" title="' + escapeHtml(detail) + '">' + escapeHtml(msg) + '</div>';
            });
        };

        if (inst.token) { _loadRoles(inst.token); return; }
        // Connected row opened from the instant cache-seeded view, before the live probe
        // has re-attached a token (the persisted picker cache intentionally stores none).
        // Resolve the heartbeat token for this instance on demand instead of showing a
        // misleading "no active session"; credentials:'include' lets the GET authenticate
        // via the session cookie even if that cached token is slightly stale.
        chrome.storage.local.get('instanceTokens', function(d) {
            if (panel.hidden) return;
            var cached = (d && d.instanceTokens && d.instanceTokens[inst.url]) || null;
            if (cached && cached.token) {
                inst.token = cached.token;
                if (cached.userName && !inst.userName) inst.userName = cached.userName;
                _loadRoles(cached.token);
            } else {
                panel.innerHTML = '<div class="ext-roles-empty">' + escapeHtml(t('Open the instance and sign in to view roles.')) + '</div>';
            }
        });
    }

    function renderRolesPanel(panel, all, userName) {
        if (!all || !all.length) {
            panel.innerHTML = '<div class="ext-roles-empty">' + escapeHtml(t('No roles assigned.')) + '</div>';
            return;
        }
        var directCount = 0;
        for (var i = 0; i < all.length; i++) if (!all[i].inherited) directCount++;
        var inheritedCount = all.length - directCount;

        var header = '<div class="ext-roles-header">'
            + '<span class="ext-roles-title">' + escapeHtml(userName || t('Roles')) + '</span>'
            + '<span class="ext-roles-count">' + escapeHtml(tn(directCount, '{count} direct', '{count} direct'))
            + (inheritedCount ? ' · ' + escapeHtml(tn(inheritedCount, '{count} inherited', '{count} inherited')) : '')
            + '</span>'
            + '</div>';

        var inheritedTag = '<span class="ext-roles-tag">' + escapeHtml(t('inherited')) + '</span>';
        var listItems = all.map(function(r) {
            return '<li class="ext-roles-item' + (r.inherited ? ' inherited' : ' direct') + '">'
                + '<span class="ext-roles-dot"></span>'
                + '<span class="ext-roles-name">' + escapeHtml(r.name) + '</span>'
                + (r.inherited ? inheritedTag : '')
                + '</li>';
        }).join('');

        panel.innerHTML = header + '<ul class="ext-roles-list">' + listItems + '</ul>';
    }

    // Map a failed connection test to a non-technical label. The raw HTTP code
    // stays in the tooltip (title) only — non-technical users should never see
    // bare numbers like "401".
    function _friendlyConnError(status) {
        if (status === 401) return { label: t('Signed out'), title: t('Session expired (HTTP 401). Open the instance and sign in again, then retry.') };
        if (status === 403) return { label: t('No access'),  title: t('Access denied (HTTP 403). Your account lacks permission on this instance.') };
        return { label: t('Unavailable'), title: t('Connection failed (HTTP {status}). Click to retry.', { status: status }) };
    }

    // Per-row tier control in the instance picker: three icon segments
    // (Manual lock / Auto sparkle / Dev zap); the selected one also shows its
    // label. Dev renders amber (04-header.css .ext-tier-opt.dev.selected) —
    // it disables ALL tool approvals for that instance.
    function _tierSegmentsHtml(currentTier) {
        var ic = typeof UI_ICONS !== 'undefined' ? UI_ICONS : {};
        var defs = [
            { v: 'manual', label: t('Manual'), icon: ic.lock || '&#x1F512;', title: t('Manual: You control each permission') },
            { v: 'auto', label: t('Auto'), icon: ic.sparkle || '&#x2728;', title: t('Auto: Agent decides for write operations') },
            { v: 'dev', label: t('Dev'), icon: ic.zap || '&#x26A1;', title: t('Dev: NO approvals — every tool call on this instance runs without asking') }
        ];
        var tier = TIER_ORDER.indexOf(currentTier) !== -1 ? currentTier : 'manual';
        var html = '<span class="ext-instance-tier tier-' + tier + '" title="' + _escAttr(t('Permission tier for this instance')) + '">';
        defs.forEach(function(d) {
            var sel = d.v === tier;
            html += '<span class="ext-tier-opt ' + d.v + (sel ? ' selected' : '') + '" data-tier="' + d.v + '" title="' + _escAttr(d.title) + '">' +
                d.icon + (sel ? ' ' + escapeHtml(d.label) : '') + '</span>';
        });
        return html + '</span>';
    }

    function testInstanceConnection(inst, row) {
        var btn = row.querySelector('.ext-instance-test');
        var dot = row.querySelector('.ext-instance-dot');
        var tier = row.querySelector('.ext-instance-tier');
        // While testing: hide tier, show button as loading
        if (tier) tier.style.display = 'none';
        btn.style.display = '';
        btn.textContent = '...';
        btn.disabled = true;

        var isActive = inst.url === Platform.instanceUrl;

        var _showConnected = function() {
            // Connected: show tier, hide button
            if (tier) tier.style.display = '';
            btn.style.display = 'none';
            dot.className = 'ext-instance-dot ok';
        };
        var _showFailed = function(label, title) {
            // Failed: hide tier, show the status pill (doubles as a retry button).
            if (tier) tier.style.display = 'none';
            btn.style.display = '';
            btn.textContent = label || t('Test');
            // Keep technical detail (e.g. HTTP 401) in the tooltip only — never
            // surface raw status codes to non-technical users.
            btn.title = title || t('Click to retry');
            btn.className = 'ext-instance-test fail';
            dot.className = 'ext-instance-dot fail';
            btn.disabled = false;
        };

        var doTest = function(token) {
            if (!token) {
                _showFailed(t('Signed out'), t('Not signed in to this instance. Open it and sign in, then retry.'));
                return;
            }
            _origFetch.call(window, inst.url + '/api/now/uisession/touch-session', {
                method: 'POST',
                headers: { 'X-UserToken': token, 'Content-Type': 'application/json', 'Accept': 'application/json' },
                credentials: 'include'
            }).then(function(res) {
                // A 200 can be a hibernating instance's HTML page: not connected.
                if (!res.ok) return { res: res, dead: false };
                return _snResponseIsDeadInstance(res, inst.url).then(function(dead) { return { res: res, dead: dead !== false || _snIsHtmlResponse(res) }; });
            }).then(function(r) {
                var res = r.res;
                var ok = res.ok && !r.dead;
                if (ok) {
                    _showConnected();
                } else if (r.dead) {
                    _showFailed(t('Unavailable'), t('Could not reach the instance. Check your connection and retry.'));
                } else {
                    var f = _friendlyConnError(res.status);
                    _showFailed(f.label, f.title);
                }
                // Sync header status for active instance
                if (ok || r.dead) _setInstanceDead(inst.url, token, !ok);
                if (isActive) {
                    if (ok && _snActiveDead && _snActiveDead.token === token) _snActiveDead = null;
                    else if (r.dead && token === window.sessionToken) _snActiveDead = { url: inst.url, token: token };
                    if (ok) {
                        if (token !== window.sessionToken) window.sessionToken = token;
                        _snStatusState = 'connected';
                    } else {
                        _snStatusState = 'disconnected';
                    }
                    updateSnStatus();
                }
            }).catch(function() {
                _showFailed(t('Offline'), t('Could not reach the instance. Check your connection and retry.'));
            });
        };

        if (isActive && window.sessionToken) {
            doTest(window.sessionToken);
        } else if (inst.tabs && inst.tabs.length && inst.tabs[0]) {
            chrome.runtime.sendMessage({
                type: 'get-instance-token',
                tabId: inst.tabs[0].id
            }, function(response) {
                // Read lastError so a dead background never logs "Unchecked
                // runtime.lastError". When the tab could not be read (discarded by
                // Memory Saver — background returns an empty token) fall back to the
                // probe-attached heartbeat token instead of wrongly rendering
                // "Signed out": an open-but-logged-out tab always yields
                // inst.token === '' from the detailed probe, so this fallback can
                // never resurrect a dead session.
                var err = chrome.runtime.lastError;
                doTest((!err && response && response.token) || inst.token || '');
            });
        } else if (inst.token) {
            // Tab-less but the live probe attached a heartbeat token (#345):
            // test with it instead of wrongly rendering "Signed out".
            doTest(inst.token);
        } else {
            doTest('');   // no live tab and no token (closed / signed out) → render as signed-out
        }
    }

    // Make status indicators clickable
    Platform.ready.then(function() {
        ['ext-sn-status', 'home-ext-sn-status'].forEach(function(id) {
            var el = document.getElementById(id);
            if (el) {
                el.style.cursor = 'pointer';
                el.addEventListener('click', function(e) {
                    e.stopPropagation();
                    showInstancePicker();
                });
                el.addEventListener('keydown', function(e) {
                    if (e.key !== 'Enter' && e.key !== ' ') return;
                    e.preventDefault();
                    e.stopPropagation();
                    if (!e.repeat) el.click();
                });
            }
        });
    });

    // Chrome storage helpers
    Platform.storageGet = function(keys) {
        return new Promise(function(resolve) {
            chrome.storage.local.get(keys, resolve);
        });
    };

    Platform.storageSet = function(data) {
        return new Promise(function(resolve) {
            chrome.storage.local.set(data, resolve);
        });
    };
})();
