// Default token limits (overridden by provider-specific settings)
var MAX_TOKENS = 16000;
var THINKING_BUDGET = 10000;

var TOOLS = [
    {
        type: 'function',
        function: {
            name: 'js_eval',
            description: 'Execute JavaScript in an isolated sandbox. Preferred for chaining several tool calls in one step (fewer API round-trips): call tools sequentially, process intermediate results, return a summary.\n\n- Call tools via `await executeTool(name, args)`; each returns its full result object. Always return the key metadata from chained calls (widget IDs, screenshot IDs, sys_ids) so you can reference it later.\n- No access to page globals or sessionToken.\n- Waiting/polling: `await sleep(ms)` (alias `delay`) is service-worker-backed and unthrottled. Raw setTimeout chains here are throttled by Chrome to 1/minute; delays >= 1000ms are auto-rerouted through sleep, but call sleep directly.\n- Widgets: fetch/prepare all data here first and embed it in the widget HTML; use executeTool inside the widget only for live data. Example:\nvar data = await executeTool("servicenow_api", {method:"GET", table:"incident", limit:5});\nvar rows = data.data.result.map(function(i){return "<tr><td>"+i.number+"</td><td>"+i.short_description+"</td></tr>";}).join("");\nvar widget = await executeTool("html_widget", {title:"Incidents", html:"<table>"+rows+"</table>"});\nreturn {widgetId: widget.widgetId, count: data.data.result.length};\n- Images: base64 values are complete data URLs (usable directly as img.src; img.decode() is shimmed to settle on load/error since the hidden sandbox defers native decode). To have vision read an image, return {_images: [{base64: ..., name: "page"}]}. To create one, draw on a canvas (document.createElement("canvas")) and return canvas.toDataURL("image/png") the same way. take_screenshot (when available) returns {base64, width, height, screenshot_id}; fetch an earlier screenshot with executeTool("screenshot_by_id", {id: "ss_1_..."}).',
            parameters: {
                type: 'object',
                properties: {
                    code: { type: 'string', description: 'JavaScript code to execute.' },
                    confirm: { type: 'boolean', description: 'Set true to have the user approve before execution (destructive, bulk, or significant changes). Omit for reads and routine operations.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['code']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'servicenow_api',
            description: 'Call the ServiceNow Table API: GET, POST, PUT, PATCH, DELETE on any table. Preferred for any read or write of ServiceNow records — including test data setup/teardown and backend verification — use it instead of driving the UI (iframe_tool, when available) whenever the Table API can do the job. Attachment upload: method "POST", table "attachment", plus attachment_data, attachment_file_name, attachment_table_name and attachment_table_sys_id.',
            parameters: {
                type: 'object',
                properties: {
                    method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
                    table: { type: 'string', description: 'Table name, e.g. incident, sys_user. Use "attachment" to upload a file.' },
                    scope: { type: 'string', description: 'Application scope: "global" or a scoped app sys_id. Required for writes (POST/PUT/PATCH/DELETE); not needed for GET.' },
                    sys_id: { type: 'string', description: 'Record sys_id (single-record GET/PUT/PATCH/DELETE).' },
                    query: { type: 'string', description: 'Encoded query for filtering (GET).' },
                    fields: { type: 'string', description: 'Comma-separated fields to return.' },
                    limit: { type: 'number', description: 'Max records to return.' },
                    data: { type: 'object', description: 'Record data for POST/PUT/PATCH.' },
                    url_params: { type: 'object', description: 'Extra URL parameters, e.g. {"sysparm_display_value": "true", "sysparm_exclude_reference_link": "true"}.' },
                    attachment_data: { type: 'string', description: 'Attachment upload: base64 file content (data URL like "data:image/png;base64,..." or raw base64).' },
                    attachment_file_name: { type: 'string', description: 'Attachment upload: file name, e.g. "screenshot.png".' },
                    attachment_table_name: { type: 'string', description: 'Attachment upload: table of the target record, e.g. "incident".' },
                    attachment_table_sys_id: { type: 'string', description: 'Attachment upload: sys_id of the target record.' },
                    attachment_content_type: { type: 'string', description: 'Attachment upload: MIME type, e.g. "image/png". Auto-detected from the file name if omitted.' },
                    timeout_ms: { type: 'number', description: 'Hard request timeout in ms (default 30000) → {success:false, timed_out:true}; includes instance token lookup (whole call capped at timeout_ms + 5s). Still running after 5s: returns {pending:true, handle}; the request continues and you are notified on completion — await_handle({handle}) to wait, await_handle({handle, cancel:true}) to abort.' },
                    instance: { type: 'string', description: 'Required. Target ServiceNow instance by short name (e.g. "dev12345") or URL. See list_instances.' },
                    confirm: { type: 'boolean', description: 'Set true to have the user approve before execution (destructive, bulk, or significant changes). Omit for reads and routine operations.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['method', 'table', 'instance']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'servicenow_run_script',
            description: 'Execute a server-side JavaScript snippet on a ServiceNow instance. Runs synchronously, captures gs.print/gs.info output and returns it; each run is logged in sys_script_execution_history.\nUse only for what the Table API genuinely cannot do: server-only globals (gs.*), GlideRecord-only APIs, transactions, system operations, or logic that must run server-side. It is not a replacement for multiple Table API calls — for "fetch N records, update each", chain servicenow_api calls in js_eval.\nRequires the admin role: it runs via /sys.scripts.do, which is admin-only, so the call fails for non-admin users. Before calling, check the target instance\'s roles in list_instances (instances[].roles; reuse a result from earlier in this chat for the same instance). If `admin` is not listed, don\'t call this tool — use servicenow_api instead or tell the user admin is required. Enforced in code: the call is refused (success:false) unless the user has effective admin (direct or inherited) on the target instance, or is the `maint` login (not a sys_user, no roles, but more access than admin — listed with isMaint:true and roles ["maint","admin"]; counts as admin). Empty roles = unknown (probe failed): verify with servicenow_api GET sys_user_has_role, query user=javascript:gs.getUserID()^role.name=admin.',
            parameters: {
                type: 'object',
                properties: {
                    script: { type: 'string', description: 'Server-side JavaScript. Use gs.print(...) or gs.info(...) for output.' },
                    scope: { type: 'string', description: 'Application scope to run in, e.g. "global" or "x_snc_myapp". Default: global.' },
                    record_for_rollback: { type: 'boolean', description: 'If true (default), records changes for rollback via sys_script_execution_history.' },
                    sandbox: { type: 'boolean', description: 'If true, runs in sandboxed mode (limits some operations). Default: false.' },
                    timeout_ms: { type: 'number', description: 'Hard timeout in ms (default 120000). After 5s returns a pending handle and keeps running (see servicenow_api timeout_ms).' },
                    instance: { type: 'string', description: 'Required. Target ServiceNow instance by short name. See list_instances.' },
                    confirm: { type: 'boolean', description: 'Set true to have the user approve before execution (destructive, bulk, or significant changes). Omit for reads and routine operations. Often appropriate for this tool.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['script', 'instance']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'servicenow_diff_edit',
            description: 'Edit a ServiceNow record field with search-and-replace — no line numbers. Each edit is {find, replace}; edits apply in sequence and the call fails safely if a find is missing or not unique. find must match exactly, including whitespace (spaces, tabs, newlines); include 2-3 lines of context for uniqueness. Example: {"table": "sys_script_include", "sys_id": "abc123", "field": "script", "edits": [{"find": "function oldFunc() {\\n    return false;", "replace": "function newFunc() {\\n    return true;"}]}',
            parameters: {
                type: 'object',
                properties: {
                    table: { type: 'string', description: 'Table name, e.g. sys_script_include, sys_ui_page.' },
                    sys_id: { type: 'string', description: 'Record sys_id.' },
                    field: { type: 'string', description: 'Field to edit, e.g. script, html, client_script.' },
                    edits: {
                        type: 'array',
                        description: 'Search-and-replace operations, applied in order.',
                        items: {
                            type: 'object',
                            properties: {
                                find: { type: 'string', description: 'Unique text to find (unless replace_all or occurrence is set). Include a few lines of context.' },
                                replace: { type: 'string', description: 'Replacement text; empty string deletes the match.' },
                                replace_all: { type: 'boolean', description: 'Replace every occurrence of find (skips the uniqueness check). Default false. Mutually exclusive with occurrence.' },
                                occurrence: { type: 'integer', description: 'Replace only the n-th occurrence (1-based) when find matches several times. Mutually exclusive with replace_all.' }
                            },
                            required: ['find', 'replace']
                        }
                    },
                    timeout_ms: { type: 'number', description: 'Hard timeout per request in ms (default 30000). After 5s returns a pending handle and keeps running (see servicenow_api timeout_ms).' },
                    instance: { type: 'string', description: 'Required. Target ServiceNow instance by short name (e.g. "dev12345") or URL. See list_instances.' },
                    confirm: { type: 'boolean', description: 'Set true to have the user approve before execution (destructive, bulk, or significant changes). Omit for reads and routine operations.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['table', 'sys_id', 'field', 'edits', 'instance']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'iframe_tool',
            description: 'Drive the instance UI in an iframe: navigate, interact with elements, extract visible text/DOM, debug pages, and debug/edit html_widgets (pass widget_id to target one). Use for UI rendering tests, exercising client scripts, and interactions with no API equivalent.\nThe UI is a last resort: drive the UI only when the UI itself is under test/inspection (a specific form, page, portal or workspace) or no API path exists — say why when you fall back to it. Don\'t use it to read or modify records that servicenow_api (Table API) can handle — the API is faster, more reliable and the preferred CRUD path. Never create prerequisite/test-setup records through forms (seed and verify via servicenow_api) unless that form is what is being tested.\nImpersonation: use action "impersonate" (it calls the impersonation REST API directly and reloads the frame) — never click through the UI impersonation menu/dialog; end with user:"stop". For work normally done by clicking a UI Action, read the UI Action source (sys_ui_action.script + condition) and replicate it via servicenow_api or servicenow_run_script instead of clicking — the UI is slower and more brittle.',
            parameters: {
                type: 'object',
                properties: {
                    action: {
                        type: 'string',
                        enum: ['navigate', 'get_visible_text', 'get_dom', 'click', 'fill', 'type', 'wait_for', 'get_console_logs', 'get_network_requests', 'close', 'open_widget', 'edit_html', 'dispatch_event', 'select_option', 'scroll', 'resize', 'get_properties', 'set_style', 'impersonate', 'get_page_info'],
                        description: 'navigate (load url; not for widgets); get_visible_text (text content; use take_screenshot for images); get_dom (HTML); click; fill (one-shot; fires keydown→input→keyup→change so frameworks/client scripts see real input); type (per-character key events; slower but reliably triggers debounced/autocomplete handlers; supports delay, append); wait_for (block until selector_visible, selector_gone, text, or url_matches); get_console_logs; get_network_requests; close (close panel; not for widgets); open_widget (open a widget in the panel for debugging; needs widget_id); edit_html (find/replace on widget HTML; needs widget_id and edits); dispatch_event (needs selector and event); select_option (needs selector and value or text); scroll (to position/element/coordinates); resize (preset or width/height); get_properties (computed styles, dimensions, values, className/classList; a no-match returns success with match_count:0, not an error); set_style (apply CSS or toggle classes); impersonate (needs user; "stop" ends it; REST-based — never use the UI impersonation menu); get_page_info (URL, title, viewport size).'
                    },
                    url: { type: 'string', description: 'For navigate: URL path to load (not for widgets). Same-origin only.' },
                    wait: { type: 'boolean', description: 'For navigate: if true, waits up to 15s for the page (and any nested gsft_main iframe) to fully load before returning — useful before a screenshot or immediate interaction. Default: false.' },
                    selector: { type: 'string', description: 'CSS selector for click/fill/dispatch_event/select_option/scroll/get_properties/set_style. For click/fill, x+y coordinates may be given instead.' },
                    value: { type: 'string', description: 'Value to fill/type, or option value for select_option.' },
                    delay: { type: 'number', description: 'For type: ms between keystrokes. Default 30; 0 = fastest, 50-100 for stubborn debounced inputs.' },
                    append: { type: 'boolean', description: 'For type: if true, types after the existing value instead of clearing it. Default: false.' },
                    timeout: { type: 'number', description: 'For wait_for: max ms to wait. Default: 10000.' },
                    poll: { type: 'number', description: 'For wait_for: polling interval in ms. Default: 100.' },
                    selector_visible: { type: 'string', description: 'For wait_for: wait until this selector matches an element with non-zero size.' },
                    selector_gone: { type: 'string', description: 'For wait_for: wait until this selector no longer matches a visible element.' },
                    url_matches: { type: 'string', description: 'For wait_for: wait until window.location.href contains this substring.' },
                    event: { type: 'string', enum: ['click', 'dblclick', 'mousedown', 'mouseup', 'mousemove', 'contextmenu', 'change', 'input', 'focus', 'blur', 'submit', 'mouseenter', 'mouseleave', 'mouseover', 'mouseout', 'keydown', 'keyup'], description: 'For dispatch_event: DOM event name. Mouse events (click/mousedown/mouseup/mousemove/dblclick/contextmenu/mouseenter/mouseleave/mouseover/mouseout) fire a real MouseEvent with button + viewport coordinates; a mousedown then mouseup pair reliably drives select2 / jQuery-UI widgets (open on mousedown, commit on mouseup).' },
                    key: { type: 'string', description: 'For dispatch_event keydown/keyup: key value, e.g. "Enter", "Escape", "Tab".' },
                    text: { type: 'string', description: 'For select_option: visible option text (alternative to value).' },
                    deep: { type: 'boolean', description: 'For get_visible_text: false (default) returns text only; true adds rect, selector, id, etc.' },
                    position: { type: 'string', enum: ['top', 'bottom'], description: 'For scroll: top or bottom of the page.' },
                    x: { type: 'number', description: 'scroll: horizontal position. click/fill: x coordinate of the target element (with y, instead of selector).' },
                    y: { type: 'number', description: 'scroll: vertical position. click/fill: y coordinate of the target element (with x, instead of selector).' },
                    behavior: { type: 'string', enum: ['smooth', 'instant'], description: 'For scroll: scroll behavior. Default: instant.' },
                    preset: { type: 'string', enum: ['mobile', 'tablet', 'desktop', 'fullhd'], description: 'For resize: mobile=375x812, tablet=768x1024, desktop=1440x900, fullhd=1920x1080.' },
                    width: { type: 'number', description: 'For resize: custom viewport width in pixels.' },
                    height: { type: 'number', description: 'For resize: custom viewport height in pixels.' },
                    max_length: { type: 'number', description: 'Max chars of get_dom output. Default 200000.' },
                    include: { type: 'array', items: { type: 'string', enum: ['rect', 'styles', 'value', 'attributes'] }, description: 'For get_properties: extra detail to include. Default: all. tagName, id, className, classList[], value, checked, disabled, visible and rect are always returned — assert CSS classes via classList[] instead of scraping get_dom. A valid selector that matches nothing returns success:true, match_count:0, properties:null.' },
                    styles: { type: 'object', description: 'For set_style: CSS properties to set, e.g. {"display": "none", "color": "red"}.' },
                    className: { type: 'string', description: 'For set_style: "add:className", "remove:className", or "toggle:className".' },
                    expected_version: { type: 'integer', description: 'Required for edit_html: the saved widget version, read first via html_widget action=read.' },
                    operation_id: { type: 'string', description: 'Stable retry key for edit_html; reuse only with identical edits and expected_version.' },
                    widget_id: { type: 'string', description: 'Target an html_widget by ID. Required for open_widget and edit_html; optional for get_visible_text, get_dom, click, fill (targets the widget instead of the browser).' },
                    user: { type: 'string', description: 'For impersonate: username, display name, or sys_id; "stop" ends impersonation on that instance (back to the real user). Target instance = instance, else the tab_id tab\'s instance, else the active instance; tab_id (optional) is reloaded afterwards.' },
                    instance: { type: 'string', description: 'Optional. ServiceNow instance (short name from list_instances, hostname or URL). For navigate: base for relative urls (e.g. "/incident_list.do"); omit it for absolute urls and non-ServiceNow websites; an unknown value is ignored with a warning. For impersonate: the instance to impersonate on (unknown = error). The tab is chosen only by tab_id.' },
                    tab_id: { type: ['integer', 'string'], description: 'Required for every browser action (all actions except widget actions with widget_id, and close); there is no fallback to the active tab or any remembered tab. A Chrome tab id number from list_instances — any website tab works, not just ServiceNow: instances[].activeTabs[].id (ServiceNow tabs), otherTabs[].id (every other open website tab), or selfTabId / extensionTabs[].id for the agent\'s own tab, or the tab_id returned by a previous browser action / take_screenshot. navigate only: "new" opens a new background tab (its id is returned as tab_id; reuse it) — also the way to connect a ServiceNow instance that list_instances does not show (open its root URL, then re-call list_instances). The agent\'s own tab can be read/screenshotted but not navigated. Browser-internal pages (chrome://, other extensions, Chrome Web Store; otherTabs[].restricted) cannot be read/clicked/captured — only navigated away from or closed. A closed/unknown id is an error.' },
                    edits: {
                        type: 'array',
                        description: 'For edit_html: find/replace operations on the widget HTML.',
                        items: {
                            type: 'object',
                            properties: {
                                find: { type: 'string', description: 'Text to find in the widget HTML. Must be unique (unless replace_all or occurrence is set).' },
                                replace: { type: 'string', description: 'Replacement text; empty string deletes the match.' },
                                replace_all: { type: 'boolean', description: 'Replace every occurrence of find (skips the uniqueness check). Default false. Mutually exclusive with occurrence.' },
                                occurrence: { type: 'integer', description: 'Replace only the n-th occurrence (1-based) when find matches several times. Mutually exclusive with replace_all.' }
                            },
                            required: ['find', 'replace']
                        }
                    },
                    confirm: { type: 'boolean', description: 'Set true to have the user approve before execution (destructive, bulk, or significant changes). Omit for reads and routine operations. Instance-modifying actions: click, fill, impersonate, dispatch_event, select_option.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'set_chat_title',
            description: 'Set the chat title (concise, summarizing what was accomplished). Don\'t call it on your own while working — an after-response hook requests it (with set_tldr / set_links) once your final answer is done. Call it earlier only if the user asks to rename the chat.',
            parameters: {
                type: 'object',
                properties: {
                    title: { type: 'string', description: 'Concise title (max 60 chars) summarizing the main task or outcome.' },
                    confirm: { type: 'boolean', description: 'Set true to have the user approve before execution (destructive, bulk, or significant changes). Omit for reads and routine operations.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['title']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'set_tldr',
            description: 'Set the TL;DR summary card for your final answer. Don\'t call it on your own — wait for the after-response hook to request it.',
            parameters: {
                type: 'object',
                properties: {
                    tldr: { type: 'string', description: '1-2 short sentences (max 280 chars) summarizing the outcome.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['tldr']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'set_links',
            description: 'Surface relevant titled links for this conversation (e.g. a PR, a diff, a ServiceNow record, a docs page). Don\'t call it on your own — wait for the after-response hook to request it. Include only genuinely useful links; pass an empty array if there are none.',
            parameters: {
                type: 'object',
                properties: {
                    links: {
                        type: 'array',
                        description: 'Links to surface, most relevant first; each {title, url}.',
                        items: {
                            type: 'object',
                            properties: {
                                title: { type: 'string', description: 'Short, descriptive link text (what the user clicks).' },
                                url: { type: 'string', description: 'Absolute http(s) URL, or a ServiceNow record/instance URL.' }
                            },
                            required: ['title', 'url']
                        }
                    },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['links']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'set_caveat',
            description: 'Flag one must-read caveat about your final answer, shown as an amber warning card next to the TL;DR. Don\'t call it on your own — the after-response hook asks for it. Call it only when the user must not miss something: you deviated from the plan or their instructions, made an assumption that needs double-checking, left work partly incomplete, or ended with a question/requested action they might overlook. Don\'t flag routine always-visible follow-ups (e.g. "the extension needs a reload", "the PR is not merged yet"). If nothing qualifies, do not call it.',
            parameters: {
                type: 'object',
                properties: {
                    caveat: { type: 'string', description: 'Short must-read warning (1-2 sentences, max ~300 chars): the deviation, unverified assumption, incomplete work, or trailing question/requested action.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['caveat']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'set_followups',
            description: 'Offer 1-4 short follow-up prompts under your final answer, shown as buttons; clicking one sends its text to you as the user\'s next message. Don\'t call it on your own — the after-response hook asks for it. If no useful next step exists, do not call it.',
            parameters: {
                type: 'object',
                properties: {
                    followups: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'string' }, description: '1-4 distinct prompts, most useful first, each written in the user\'s voice as a complete message to you (max 80 chars; longer ones are dropped).' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['followups']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'cached_content_outline',
            description: 'View the structural outline of a large cached tool result (results over ~4k tokens are cached and replaced by an outline). Explore at different detail levels or focus on a path.',
            parameters: {
                type: 'object',
                properties: {
                    content_id: { type: 'string', description: 'Cached content ID (from _cached.content_id in the tool result).' },
                    detail_level: { type: 'number', description: '1=minimal, 3=medium (default), 5+=detailed. Affects depth and array sample count.' },
                    path: { type: 'string', description: 'JSON path to focus on, e.g. "result.data" or "items[0].details". Omit for root.' },
                    array_offset: { type: 'number', description: 'Array pagination: skip the first N items (default 0). Use when a result shows "_more" items.' },
                    array_limit: { type: 'number', description: 'Array pagination: max items to show (default depends on detail_level). Rejected if the result exceeds ~16KB.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['content_id']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'cached_content_search',
            description: 'Regex-search all string values of a large cached tool result; returns matches with surrounding context lines.',
            parameters: {
                type: 'object',
                properties: {
                    content_id: { type: 'string', description: 'Cached content ID (from _cached.content_id in the tool result).' },
                    query: { type: 'string', description: 'Regex pattern, e.g. "function\\\\s+\\\\w+", "error|warning", or "(?i)todo" for case-insensitive.' },
                    path: { type: 'string', description: 'JSON path to limit the search (e.g. "result.script"). Omit to search all fields.' },
                    offset: { type: 'number', description: 'Skip the first N matches (default 0) — page on when the previous search hit max_matches or the size limit.' },
                    max_matches: { type: 'number', description: 'Max matches per page (default 20).' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['content_id', 'query']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'cached_content_read',
            description: 'Read part of a large cached tool result: a JSON path, optionally a line range of a string/code field. Each read is capped at ~16KB — for big strings use start_line/end_line; if a read is rejected, narrow the range or search first.',
            parameters: {
                type: 'object',
                properties: {
                    content_id: { type: 'string', description: 'Cached content ID (from _cached.content_id in the tool result).' },
                    path: { type: 'string', description: 'JSON path, e.g. "result.script" or "items[0]". Omit for root.' },
                    start_line: { type: 'number', description: 'For strings: first line (1-indexed). Default: 1.' },
                    end_line: { type: 'number', description: 'For strings: last line. Default: start_line + 99.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['content_id']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'get_skill',
            description: 'Retrieve an AI skill: action "get" returns SKILL.md content and lists its files; "read_file" reads one file. Before starting any task, check whether a relevant skill exists and read it first — skills hold best practices, patterns and learnings.',
            parameters: {
                type: 'object',
                properties: {
                    skill_id: { type: 'string', description: 'Skill ID (from the ACTIVE SKILLS list).' },
                    action: { type: 'string', enum: ['get', 'read_file'], description: 'Default: "get".' },
                    filename: { type: 'string', description: 'File to read (required for read_file).' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['skill_id']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'manage_skill',
            description: 'Create, update or manage AI skills and their files (custom tool JS files, content MD/XML). action="edit" does search-and-replace on the skill body or a named file (same shape as servicenow_diff_edit / workspace edit / document edit).\n⚠️ This mutates only the live runtime copy of a skill. When doing extension development from the cloned AppAgent repo (extension-dev active with a deploy folder connected, i.e. Reload rebuilds from the workspace — including "improve/test/edit the <name> skill" tasks), the source lives at skills/<name>/: edit it with the workspace tool and have the user click Reload. manage_skill edits in that mode are ephemeral (overwritten by the next build/reload). Use manage_skill only when not working from the cloned repo.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['create', 'update', 'edit', 'add_file', 'update_file', 'delete_file', 'activate', 'deactivate', 'delete'], description: 'Action to perform. "delete" permanently removes the whole skill and cascades to all its files/assets — destructive, confirm recommended.' },
                    skill_id: { type: 'string', description: 'Skill ID (required for all actions except create).' },
                    name: { type: 'string', description: 'Skill name, lowercase-with-hyphens (create/update).' },
                    description: { type: 'string', description: 'Brief description of what the skill does (create/update).' },
                    body: { type: 'string', description: 'Skill instructions in markdown (create/update).' },
                    actions: {
                        type: 'array',
                        description: 'Optional Action buttons that surface this skill in the UI (create/update); each is a one-click button running the skill in a background chat. Pass [] to clear on update; omit to leave unchanged.',
                        items: {
                            type: 'object',
                            properties: {
                                name: { type: 'string', description: 'Action label, max 48 chars. The skill body should contain a matching "## Action Lifecycle: <name>" section with the steps to run.' },
                                icon: { type: 'string', description: 'One of: search, shield, eye, play, check, close, spinner, lock, pause, stop, bell, code, database, stats, zap, alert, list, clipboard, rocket, bug, browser, clock, skill, tool, widget, api, download, upload, refresh, edit, trash. Default: play.' },
                                show: {
                                    type: 'array',
                                    description: 'Where the button renders: one or more of home (home view), chat (above chat input), sidebar (left rail). Default: ["home"]. The top bar is reserved for live (running / not-yet-dismissed) actions and filled automatically — it cannot be configured.',
                                    items: { type: 'string', enum: ['home', 'chat', 'sidebar'] }
                                }
                            },
                            required: ['name']
                        }
                    },
                    filename: { type: 'string', description: 'File name for file operations, e.g. "tool.js", "config.xml".' },
                    file_content: { type: 'string', description: 'File content for add_file/update_file. JS tools run in an isolated sandbox with only executeTool access; format: var TOOL_DEFINITION = { type: "function", function: { name: "tool_name", description: "...", parameters: {...} } };\nasync function tool_name(args) { await executeTool("servicenow_api", {...}); return {...}; }' },
                    edits: {
                        type: 'array',
                        description: 'For action="edit": search-and-replace operations applied in order to the skill body, or to the file named by filename. Each find must occur exactly once; the call fails before mutating anything if a find is missing or non-unique. Add 2-3 lines of context to disambiguate.',
                        items: {
                            type: 'object',
                            properties: {
                                find: { type: 'string', description: 'Unique text to find in the target.' },
                                replace: { type: 'string', description: 'Replacement text; empty string deletes the match.' }
                            },
                            required: ['find', 'replace']
                        }
                    },
                    confirm: { type: 'boolean', description: 'Set true to have the user approve before execution (destructive, bulk, or significant changes). Omit for reads and routine operations.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'widget_eval',
            description: 'Run an async JavaScript body inside one exact live widget render — never a saved widget or offscreen clone; no implicit target or saved-id fallback. action:list discovers connected renders (IDs expire on rerender/close); action:eval needs instance_id and code. Returns {success, instance_id, result} or {success:false, error, code}.\n- Execution works only in identified top-level chats (including start_chat background chats); sub-agents may list but cannot execute, even with a full roster.\n- Existing widget tool permissions apply to callbacks; there is no per-callback agent provenance or cancellation guarantee.\n- Results must be JSON-compatible, max 65536 characters; undefined becomes null.\n- The timeout bounds waiting, not execution: a synchronous infinite loop can freeze the iframe and async side effects may continue.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['list', 'eval'] },
                    instance_id: { type: 'string', description: 'Exact live render ID from list or the start_chat origin context; required for eval.' },
                    code: { type: 'string', description: 'Async function body; return a JSON-compatible result. Runs in the widget sandbox, not the extension panel.' },
                    timeout_ms: { type: 'integer', minimum: 100, maximum: 30000, description: 'Response timeout, default 10000ms. Does not cancel script execution.' },
                    confirm: { type: 'boolean', description: 'Set true to have the user approve before execution (destructive, bulk, or significant changes). Omit for reads and routine operations.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'html_widget',
            description: 'Render an interactive HTML widget inline in chat, in an isolated iframe (own document; scripts, CSS and DOM fully isolated — handlers, forms, animations, API calls all work). Use only when the user asked for a visualization/dashboard/interactive UI or the data is too large/structured for plain text; for short answers reply in text, and prefer display when a template fits.\n\nOne permanent widget per task:\n- Each save creates a distinct widget or appends a version to an existing widget_id. When iterating/fixing/regenerating, always reuse widget_id; never create a second widget for the same task.\n- Edit flow: action=read (latest_version + HTML), then save with expected_version and a stable operation_id (reuse it only to retry identical content).\n- Omitted widget_id uses the explicit widget-edit target of the current user request only; later ordinary user turns do not inherit it. create_new=true deliberately creates an unrelated artifact.\n- action=list finds all saved widgets, even after unpin or chat deletion. Selecting history is per-view and never overwrites latest.\n\nInside the widget:\n- No session token (no window.sessionToken, no X-UserToken shim): ServiceNow requests must go through agent tools via await executeTool(name, args), e.g. executeTool("servicenow_api", {method:"GET", table:"incident", limit:5}).\n- Embed an earlier screenshot: executeTool("screenshot_by_id", {id: screenshotId}).then(function(r){ img.src = r.base64; }).\n- Show a stored file / image by file_id: executeTool("get_file", {id: fileId}).then(function(r){ img.src = r.data; }) (full data URL), or {id: fileId, thumbnail: {max: 256}} then img.src = r.thumbnail.data_url for galleries.\n- "Ask the agent" button: await executeTool("start_chat", {message: "...", mode: "send"|"draft", include_widget: true}) — include_widget references this widget, "draft" only prefills the composer, background:true keeps the widget on screen.\n- App design tokens (colors, spacing, radii, fonts) are auto-injected and follow the light/dark theme live: var(--bg-main), var(--text-primary), var(--primary), var(--space-8), var(--radius-md); full table in the widget-best-practices skill.\n\nWorkshop (split view): a new widget auto-opens in the split pane unless another widget is already shown there. Screenshots cannot be shown in the pane, so show visual progress by building/updating a widget (embed screenshots via screenshot_by_id when needed). Ship a quick skeleton first, then refine: add data-slot placeholders for upcoming steps and fill them with action=patch + slots. Keep the pane progress card current with split_view progress. Keep widgets light and standalone-exportable; use executeTool only when live data is needed. Sub-agents may patch the same widget: on VERSION_CONFLICT the result carries latest_version, html and slots — rebase and retry with the new expected_version.\n\nReturns a widgetId, usable for debugging with iframe_tool (get_visible_text, get_dom, click, fill) or take_screenshot when those are available.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['save', 'read', 'list', 'export', 'patch'], description: 'Default save. read returns HTML and version history; list discovers saved widgets. patch (widget_id + expected_version + slots or html) commits a new version from the stored HTML: slots:{name: html} replaces the innerHTML of every [data-slot="name"] element; the split pane applies it in place, keeping the user\'s scroll/inputs (mark updatable regions with data-slot and user-owned state with data-keep-state). Nested slots: the outer slot wins whatever the key order — a named slot inside another named slot is replaced by the outer content, skipped, and listed in the result\'s overridden_slots. export (widget_id, optional version) builds a self-contained offline .html (images/CSS/scripts embedded as data URLs, get_file/screenshot_by_id calls pre-resolved) and returns {file_id, file_name, size_bytes, images_embedded, source, warnings}; use the file_id with get_file {download:true} or local_folder write.' },
                    widget_id: { type: 'string', description: 'Existing permanent ID to revise/read. Reuse it for every iteration.' },
                    expected_version: { type: 'integer', description: 'Required for updates: the version read before editing. A stale version returns VERSION_CONFLICT without writing.' },
                    operation_id: { type: 'string', description: 'Stable unique operation key; reuse only for an identical retry. Required for reliable sandbox/js_eval retries.' },
                    create_new: { type: 'boolean', description: 'Explicitly create a distinct artifact instead of using the widget edit target. Never use for iteration.' },
                    version: { type: 'integer', description: 'Read (or export) a historical version; omitted = latest.' },
                    title: { type: 'string', description: 'Widget title (shown in header and sidebar).' },
                    html: { type: 'string', description: 'Complete HTML document: <style> for CSS, <script> for JS. Scripts call agent tools via executeTool(name, args), e.g. await executeTool("servicenow_api", {method:"GET", table:"incident", ...}).' },
                    slots: { type: 'object', additionalProperties: { type: 'string' }, description: 'For action=patch: {slotName: innerHTML} for elements marked data-slot="slotName". Unknown names fail with SLOT_NOT_FOUND (lists available_slots) without writing. A slot nested inside another slot in the same patch is ignored (outer wins) and reported in overridden_slots.' },
                    height: { type: 'string', description: 'Initial height, e.g. "400px", "auto". Default: "400px".' },
                    width: { type: 'string', description: 'Width, e.g. "400px", "500px". Default: "400px".' },
                    pin: { type: 'string', enum: ['main', 'home'], description: 'Optionally pin at creation: "home" (home page, above Active chats) or "main" (dashboard page). Omit to keep it inline in chat only.' },
                    confirm: { type: 'boolean', description: 'Set true to have the user approve before execution (destructive, bulk, or significant changes). Omit for reads and routine operations. Relevant for widgets that modify instance data; display-only widgets need none.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: []
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'pin_widget',
            description: 'Pin, move, or unpin an existing html_widget on a dashboard: "main" (dashboard page), "home" (home page, above Active chats), or "none" (unpin).',
            parameters: {
                type: 'object',
                properties: {
                    widget_id: { type: 'string', description: 'Widget id returned by html_widget (id/widgetId).' },
                    dashboard: { type: 'string', enum: ['main', 'home', 'none'], description: 'Target: \'main\' (dashboard page), \'home\' (home page), or \'none\' to unpin.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['widget_id', 'dashboard']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'split_view',
            description: 'Split the chat screen and show one existing html_widget in a pane beside the chat, for interactive editing of that widget with the user. The user can close the pane (×). While a widget is shown, every widget edit applies to it (reuse its widget_id; html_widget read, then save with expected_version) unless the user clearly asks for a completely different widget — then, if that work is interactive, use action "replace" to pin the new widget. Actions: open (show widget_id), replace (swap in another widget_id), close, status (what is shown, held update, progress), progress (show a compact progress card {state,label,tasks,output} in the pane header while you work on the widget). New html_widget widgets open here automatically when the pane is free. status reports shown/closed (closed_by_user) and is shared by the whole chat family, so sub-agents see and update the same pane. Screenshots cannot be shown in the pane: build/patch the widget to show progress; take_screenshot target:"split_widget" captures just the live widget.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['open', 'replace', 'close', 'status', 'progress'], description: 'open = show widget_id in the split pane; replace = swap the shown widget for widget_id; close = close the pane; status = report what is shown; progress = set/replace the pane progress card (clear:true removes it).' },
                    widget_id: { type: 'string', description: 'Widget id returned by html_widget (required for open/replace).' },
                    state: { type: 'string', enum: ['running', 'waiting', 'stuck', 'done', 'error'], description: 'For progress: card state (default running).' },
                    label: { type: 'string', description: 'For progress: short card label (<= 120 chars).' },
                    tasks: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, status: { type: 'string', enum: ['pending', 'running', 'done', 'error'] } }, required: ['label'] }, description: 'For progress: full task list (replaces the previous one).' },
                    output: { type: 'string', description: 'For progress: optional short result text (e.g. on done).' },
                    clear: { type: 'boolean', description: 'For progress: remove the card.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'continue_in_new_chat',
            description: 'Hand this conversation off to a fresh chat. Only valid during a "Continue in a new chat" handoff (when the user asked to continue in a new chat); anywhere else it fails and does nothing. Call it exactly once with a short title for the new chat and the full handoff summary. The app creates the new chat and appends the user\'s own messages itself.',
            parameters: {
                type: 'object',
                properties: {
                    title: { type: 'string', description: 'Title for the new chat, at most 60 characters, naming the current task. No "Continued:" prefix.' },
                    summary: { type: 'string', description: 'The complete handoff summary (markdown) with the sections requested by the handoff instructions.' }
                },
                required: ['title', 'summary']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'take_screenshot',
            description: 'Capture a real PNG screenshot and send it to the vision model, to see what is actually rendered — UI elements, layouts, colors, charts, errors. Best for debugging visual issues, verifying UI changes, and analyzing widgets or page layouts. target browser/element require an explicit tab_id (no active-tab fallback). Returns a screenshot_id for later retrieval with screenshot_by_id (e.g. to embed in a widget or process in js_eval). Screenshots are not shown in the split pane: to show visual progress there, update a widget and embed the image via screenshot_by_id. target "split_widget" captures the split pane in place (the on-screen pixels cropped to the pane; no new tab, no re-render); it needs AppAgent in a full, front tab — from the Chrome side panel it returns "split pane not visible" (a side panel cannot be captured).',
            parameters: {
                type: 'object',
                properties: {
                    target: {
                        type: 'string',
                        enum: ['browser', 'widget', 'element', 'split_widget'],
                        description: '"browser" (iframe panel content), "widget" (an html_widget by ID), "split_widget" (the split pane exactly as shown on screen, with the user\'s current state; no widget_id needed; full-tab AppAgent only, not the side panel), or "element" (a DOM element by selector).'
                    },
                    widget_id: { type: 'string', description: 'For target="widget": the widget ID.' },
                    tab_id: { type: 'integer', description: 'Required for target="browser" and target="element": the Chrome tab to capture — any website tab, not only ServiceNow (list_instances instances[].activeTabs[].id for ServiceNow tabs, otherTabs[].id for any other website tab, selfTabId for the agent\'s own tab, or the tab_id returned by a previous iframe_tool call). Browser-internal pages (chrome://, Chrome Web Store, other extensions) cannot be captured. No fallback to the active tab. The result carries tab_id. Not used for target="widget".' },
                    selector: { type: 'string', description: 'For target="element": CSS selector of the element.' },
                    max_width: { type: 'number', description: 'Max width in px, for token efficiency. Default 1568; larger values give finer detail but cost more tokens; the long edge is always capped at 3000px. Captured at native device resolution and downscaled with high-quality resampling so text stays sharp; height may reach 2x this value; width is never scaled below 1024px.' },
                    fast: { type: 'boolean', description: 'For target="browser": fast mode for repeated captures of a background tab. If the tab is already active it is captured directly (no activation/focus/settle delays); if not, it is activated once and left active (no switch back), so later fast calls are instant. Captures are spaced >=510ms internally to respect Chrome\'s 2/s capture quota instead of failing. Visibly switches the user\'s tab; pass restore_tab:true on the last call of a burst to return to the original tab. Fast captures are JPEG (base64 is a data:image/jpeg URL, quality ~70-85) with a lightweight resize/encode, aiming at ~2 captures/s; result.fast_mode.timing_ms splits the time. Default false (switch, capture, switch back; PNG).' },
                    restore_tab: { type: 'boolean', description: 'For target="browser": after this capture, re-activate the tab(s) that were active before the first fast:true switch (ends a fast burst). Default false.' },
                    include_header: { type: 'boolean', description: 'For target="split_widget": also include the pane header, progress card and "New update" pill. Default false (widget area only).' },
                    grid: { type: 'boolean', description: 'If true, overlays a labeled coordinate grid — to find x,y for click/fill when CSS selectors are hard to determine. Default: false.' },
                    name: { type: 'string', description: 'Short name, max 3-4 words (e.g. "Users list", "Form error", "Dashboard"); used for display and download.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['target', 'name']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'screenshot_by_id',
            description: 'Retrieve a previously taken screenshot by its ID: returns the base64 data URL, dimensions and name. Also callable as executeTool("screenshot_by_id", {id}) from widgets (to embed/display it) and js_eval (to process or send the image).',
            parameters: {
                type: 'object',
                properties: {
                    id: { type: 'string', description: 'Screenshot ID returned by take_screenshot.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['id']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'get_file',
            description: 'Retrieve any file by its file_id — screenshots, user attachments (images, PDFs, text), fetched files, smart documents. Returns content, metadata and a download URL. To view/analyze an image or PDF yourself, use attach=true, not download. Binary files come back as `data` = a full data URL (data:<mime>;base64,…) — from js_eval or an html_widget, executeTool("get_file",{id}) is the way to turn a file_id (e.g. from a local_folder read with data_url_omitted) into an <img> src. thumbnail:{max:512} returns a small JPEG thumbnail {data_url,width,height} instead of data (data_omitted:true).',
            parameters: {
                type: 'object',
                properties: {
                    id: { type: 'string', description: 'The file_id (from take_screenshot, read_attached_file, web_fetch with save_file, document, etc.).' },
                    download: { type: 'boolean', description: 'Return only metadata and show the user the display "file" card with a Download button; you do not see the file.' },
                    attach: { type: 'boolean', description: 'Attach the file to the conversation so you can see/analyze it (images and PDFs).' },
                    thumbnail: { description: 'Images: true, a number, or {max: px} → return thumbnail {data_url (JPEG), width, height} (long edge <= max, default 512) instead of the full data.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['id']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'display',
            description: 'Render structured data with a predefined template as a consistent, interactive inline widget.\n\nWhen to use: when content matches a template trigger below, use display instead of markdown or html_widget (polished UI, no HTML). Plain text for prose, confirmations and 1–4 values; at most one display per answer.\n\nIt renders inline right away with its tool result. Optionally include the returned placeholder (<!--display:ID-->) in your final response to position it there instead; it is never shown twice.\n\nTemplates:\n- table (5+ rows with the same fields): sortable, filterable. Args: columns (string[]), rows (object[] or array[]).\n- card_list (several items with details): grid of expandable cards. Args: cards ({title, subtitle?, icon?, badge?, badge_color?, detail?}[]).\n- checklist (steps or to-dos): checkable items. Args: items (string[] or {label, description?, checked?}[]).\n- status_summary (counts across 3+ categories): metric cards. Args: items ({label, count, icon?, color?}[]).\n- code (code longer than a few lines): syntax-highlighted block with line numbers and copy. Args: code (string), language? (string).\n- timeline (ordered events). Args: events ({title, time?, detail?, color?}[]).\n- chart (numeric comparison): bar or pie. Args: chart_type ("bar"|"pie"), data ({label, value}[]) OR labels (string[]) + values (number[]).\n- diff (any code diff or before/after change). Args: changes (string[] with +/- prefixes, or {type,text}[]) OR old_text + new_text. Optional: file/header (string).\n- file (Agent Files outputs to download): polished file card(s) with a Download button (Download all when several). Args: files ({path?, file_id?, name?, description?}[] — path in Agent Files, or a file_id), folder? (default "virtual").',
            parameters: {
                type: 'object',
                properties: {
                    template: { type: 'string', enum: ['table', 'card_list', 'checklist', 'status_summary', 'code', 'timeline', 'chart', 'diff', 'file'], description: 'Display template to use.' },
                    title: { type: 'string', description: 'Title (shown in header).' },
                    columns: { type: 'array', items: { type: 'string' }, description: 'table: column headers.' },
                    rows: { type: 'array', items: {}, description: 'table: row objects or arrays.' },
                    cards: { type: 'array', items: { type: 'object' }, description: 'card_list: card objects {title, subtitle, icon, badge, badge_color, detail}.' },
                    items: { type: 'array', items: {}, description: 'checklist: items. status_summary: {label, count, icon, color} objects.' },
                    code: { type: 'string', description: 'code: the source code string.' },
                    language: { type: 'string', description: 'code: programming language name.' },
                    events: { type: 'array', items: { type: 'object' }, description: 'timeline: {title, time, detail, color} objects.' },
                    chart_type: { type: 'string', enum: ['bar', 'pie'], description: 'chart: chart type.' },
                    data: { type: 'array', items: { type: 'object' }, description: 'chart: {label, value} objects.' },
                    labels: { type: 'array', items: { type: 'string' }, description: 'chart: label strings (alternative to data).' },
                    values: { type: 'array', items: { type: 'number' }, description: 'chart: numeric values (alternative to data).' },
                    changes: { type: 'array', items: {}, description: 'diff: diff lines ("+added", "-removed", or "context").' },
                    old_text: { type: 'string', description: 'diff: original text.' },
                    new_text: { type: 'string', description: 'diff: modified text.' },
                    file: { type: 'string', description: 'diff: filename header.' },
                    files: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, file_id: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' } } }, description: 'file: files to offer for download — {path (Agent Files path) or file_id, name?, description?}.' },
                    folder: { type: 'string', description: 'file: folder the paths are in. Default "virtual" (Agent Files).' },
                    width: { type: 'string', description: 'Widget width. Default: "100%".' },
                    height: { type: 'string', description: 'Widget height. Default: "auto".' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['template']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'update_action_state',
            description: 'Maintain a live progress card (state + todo list): an action button in background chats, a sidebar timeline in foreground chats.\n\nWhen to call (don\'t wait to be asked):\n- Background Action chat (user message starts with "Run action: <name>"): always, on the very first response — the PM only sees the button, not the transcript.\n- Any chat, background or foreground, as soon as any is true: (a) you expect 3+ tool calls before your final reply; (b) the request has 2+ named phases (e.g. implement → test → push, audit → fix → verify, build → embed → walkthrough); (c) the work spans multiple turns toward one goal; (d) you would naturally write a numbered plan.\n- Already partway through a multi-phase task without a card? You missed the trigger — create it now and backfill completed steps as done tasks.\n\nAfter that, update on every new step, task change, or result, and switch to a terminal state as soon as the work succeeds. Always pass the full tasks array (not a delta); on done/error always include output.',
            parameters: {
                type: 'object',
                properties: {
                    state: { type: 'string', enum: ['running', 'waiting', 'stuck', 'done', 'error', 'finished', 'pr_opened', 'finished_with_caveat'], description: 'running = working; waiting = idle until dispatched sub-agents report back (non-terminal); stuck = blocked / needs user attention; done = success; error = failed. Terminal success variants (treated like done): finished = fully completed; pr_opened = completed and a PR was opened/pushed; finished_with_caveat = completed with a caveat flagged (pair with set_caveat). Terminal success states are rejected (the error lists them) while this chat still has running sub-agents — use waiting/running until they report, or stop them first; error is always accepted.' },
                    icon: { type: 'string', enum: ['search','shield','eye','play','check','close','spinner','lock','pause','stop','bell','code','database','stats','zap','alert','list','clipboard','rocket','bug'], description: 'Icon shown on the action button.' },
                    label: { type: 'string', description: 'Sticky card/button text (<= 60 chars). Distinct from status_message, which narrates this one call in the transcript.' },
                    tasks: {
                        type: 'array',
                        description: 'Live todo list (progress card / button hover). Pass the same full array every time — each call replaces the previous one.',
                        items: {
                            type: 'object',
                            properties: {
                                label: { type: 'string', description: 'Task label.' },
                                status: { type: 'string', enum: ['pending', 'running', 'done', 'error'], description: 'Task status.' }
                            },
                            required: ['label', 'status']
                        }
                    },
                    output: { type: 'string', description: 'Markdown headline summary shown on done/error (progress card / button click): summaries, links, key numbers. Keep short — full details belong in the transcript.' },
                    auto_dismiss_ms: { type: 'number', description: 'Action chats only: auto-dismiss the done/error button after N ms, for short confirmations that need no review (e.g. 3000). 0/omit = the user dismisses it. No effect in foreground chats.' },
                    status_message: { type: 'string', description: 'Required. Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['state', 'icon', 'label', 'status_message']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'show_action_button',
            description: 'Render a one-click Action button inline in chat that runs a specific skill action in a background chat (the PM keeps their place), with context from this conversation passed via `context`.',
            parameters: {
                type: 'object',
                properties: {
                    skill: { type: 'string', description: 'Skill id that owns the action (e.g. "instance-audit").' },
                    action: { type: 'string', description: 'Action name exactly as declared in the skill (e.g. "Quick Audit").' },
                    label: { type: 'string', description: 'Optional button label. Defaults to the action name.' },
                    context: { type: 'string', description: 'Extra context injected into the synthetic "Run action: <name>" user message — pre-fill parameters or narrow the scope (e.g. "Audit this record: incident sys_id abc123").' },
                    status_message: { type: 'string', description: 'Required. Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['skill', 'action', 'status_message']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'prompt_user',
            description: 'Show an inline form to collect structured input from the user. Blocking — the agent waits until the user submits or cancels. Preferred when you need structured input (specific parameters before proceeding, e.g. export format, which specs, date range) or plan confirmation; not for casual one-line offers in chat. Build the form from context — options should come from the instance or conversation, not be hardcoded.\n\nField types: text, textarea, select, multi-select, date, boolean, number. Modes: empty (you need info), prefilled (confirming "here\'s what I understood"), partially filled (you know some, need the rest).\n\nPLAN CONFIRMATION: before a long or risky sequence of write operations (building apps/dashboards, bulk or multi-record changes), present the plan here and get approval — do not execute it silently. Read-only or exploratory work needs no plan confirmation.\n\nFROM A WIDGET (executeTool inside html_widget): the form opens in the widget\'s own chat, so the call returns {success:false, code:\'CHAT_NOT_VISIBLE\'} unless that chat is the one open on screen in chat view (or is a background Action chat, which raises its needs-input bell). Widgets must handle this code (e.g. tell the user to open the widget\'s chat).',
            parameters: {
                type: 'object',
                properties: {
                    title: { type: 'string', description: 'Form title (header).' },
                    description: { type: 'string', description: 'Optional text below the title. Rendered as markdown (paragraphs, bold, lists, inline/fenced code, links) — write markdown.' },
                    fields: {
                        type: 'array',
                        description: 'Form fields.',
                        items: {
                            type: 'object',
                            properties: {
                                name: { type: 'string', description: 'Field name (key in the returned values).' },
                                type: { type: 'string', enum: ['text', 'textarea', 'select', 'multi-select', 'date', 'boolean', 'number'], description: 'Field type.' },
                                label: { type: 'string', description: 'Display label.' },
                                value: { description: 'Default/prefilled value.' },
                                options: { type: 'array', items: {}, description: 'select/multi-select: option strings or {value, label} objects.' },
                                widget: { type: 'string', enum: ['checkboxes'], description: 'multi-select: render as a vertical checkbox list instead of toggle chips (better for long labels).' },
                                required: { type: 'boolean', description: 'Whether the field is required.' },
                                placeholder: { type: 'string', description: 'Placeholder text.' }
                            },
                            required: ['name', 'type', 'label']
                        }
                    },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['fields']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'web_fetch',
            description: 'Fetch any URL; returns the raw response body (JSON APIs: JSON.parse(result.body)). HTML responses also include page_title, meta_description and extracted_text (script/style-stripped visible text) — read those instead of slicing raw HTML. For HTML pages, don\'t call this tool directly; fetch and parse in one js_eval step so raw HTML never enters context:\nvar res = await executeTool("web_fetch", {url: "..."});\nvar doc = new DOMParser().parseFromString(res.body, "text/html");\nreturn { text: doc.body.innerText, title: doc.querySelector("title")?.textContent, links: [...doc.querySelectorAll("a[href]")].map(a => ({text: a.textContent.trim(), href: a.href})) };\nA 403/503/999 may mean bot protection, not an unreachable site (503 can also be maintenance/outage; 429 = rate limit: wait and back off first); a result.hint is added for these and for small 200 pages that look like a verification challenge (challenge_suspected:true). Then retry with tab_id (an open tab of that site, or open one with iframe_tool navigate {tab_id:"new"} and close it afterwards), or read the page with iframe_tool get_dom/get_visible_text. A 401 usually means not logged in (cookies are already sent): ask the user to log in, or use a tab. Never solve CAPTCHAs — ask the user to.',
            parameters: {
                type: 'object',
                properties: {
                    url: { type: 'string', description: 'URL to fetch.' },
                    method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'DELETE'], description: 'HTTP method. Default: GET.' },
                    headers: { type: 'object', description: 'Extra HTTP headers (key-value pairs).' },
                    body: { type: 'string', description: 'Request body (POST/PUT).' },
                    body_file_id: { type: 'string', description: 'Binary request body from a file-store file_id (e.g. from local_folder read). Alternative to body.' },
                    body_base64: { type: 'string', description: 'Binary request body as raw base64 or a data URL. Alternative to body.' },
                    body_source: { type: 'object', description: 'Binary request body read from a connected folder: {folder, path}. Alternative to body.' },
                    content_type: { type: 'string', description: 'Content-Type for body_file_id/body_base64/body_source (default: the file\'s MIME type). Ignored for form.' },
                    form: { type: 'object', description: 'multipart/form-data body: {field: "text" | {file_id} | {folder, path} | {base64}, each file part optionally with filename and content_type}. Content-Type/boundary is set automatically.' },
                    save_file: { type: 'boolean', description: 'If true, saves the response as a file and returns a file_id instead of the body — for binary content (images, PDFs, archives) or files to reference later, copy into a workspace, or offer as a download.' },
                    timeout_ms: { type: 'number', description: 'Hard timeout in ms (default 30000). After 5s returns {pending:true, handle} and keeps running; await_handle to wait or cancel.' },
                    tab_id: { type: ['integer', 'string'], description: 'Run the request inside this open tab, as the user in that page (their cookies, the page origin/Referer, client hints) — for sites that 403/challenge a plain fetch. Use it only for the site the user asked about, never for POSTs the user didn\'t ask for. Tab ids: list_instances otherTabs, or open the site with iframe_tool navigate {tab_id:"new"} and close it afterwards. The url should be on the tab\'s origin (or an API host the site itself calls — CORS applies). Text bodies only (binary responses are refused: use web_fetch without tab_id + save_file). Result has context:"tab" and the same page_title/extracted_text/hint fields. Not exempt from approval for GitHub URLs.' },
                    tab_world: { type: 'string', enum: ['ISOLATED', 'MAIN'], description: 'With tab_id: ISOLATED (default, content-script world — page JS cannot see the call) or MAIN (the page\'s own fetch, incl. any wrapper the site installs).' },
                    confirm: { type: 'boolean', description: 'Set true to have the user approve before execution (destructive, bulk, or significant changes). Omit for reads and routine operations. Note: web_fetch normally prompts on every call except requests to the connected GitHub REST API base (without tab_id), which this flag governs — reads run silently; set confirm:true for writes such as merging a PR or posting a comment.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['url']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'local_folder',
            description: 'Read/write files in the user\'s connected folders: the built-in virtual folder "virtual" ("Agent Files", always read/write — your scratch space, and where the user uploads files for you) plus local folders the user connected as read-only ("read") or read/write ("readwrite"). Paths are relative to the folder root (".." is rejected); folder defaults to "virtual".\nActions: list (folders + access + permission), ls {path?, recursive?}, read {path, encoding?:"base64"}, grep {pattern, path?}, write {path, content | base64 | file_id | source:{folder,path}, append?}, mkdir {path}, delete {path, recursive?}, share {path} (Agent Files only: shows the user a Download button for an existing file), request {reason, access?, folder?} (asks the user to connect a new folder, or re-grant permission for folder).\nAgent Files is how you hand files to the user: a write there returns file_id + download_url and (direct calls) shows the display "file" card with a Download button in chat, so do not add another card or widget for it; share:false skips the button, share:true adds it for js_eval/widget callers.\nread of a binary file (images, PDFs…) returns a file_id instead of content (encoding:"base64" also returns data_url). Use that file_id directly: servicenow_api attachment upload (attachment_file_id, or attachment_source:{folder,path}), web_fetch (body_file_id, or form:{file:{file_id}}), get_file {attach:true} to view it. write is refused on read-only folders.\ndata_url size limit: direct tool calls inline data_url only up to ~1 MB encoded; programmatic callers (executeTool from js_eval or an html_widget) get the full data_url up to ~48 MB encoded. Over the limit the result has data_url_omitted:true + data_url_limit_chars + note, and the file_id still carries the full bytes (get_file {id} returns them as a data URL to js_eval/widgets). max_bytes overrides the limit; thumbnail:{max:512} adds a small JPEG thumbnail {data_url,width,height} for images.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['list', 'ls', 'read', 'grep', 'write', 'mkdir', 'delete', 'share', 'request'] },
                    folder: { type: 'string', description: 'Folder id or label from list. Default "virtual" (Agent Files).' },
                    path: { type: 'string', description: 'Path relative to the folder root, e.g. "images/logo.png". Empty = root.' },
                    recursive: { type: 'boolean', description: 'ls: walk sub-folders (skips .git/node_modules). delete: remove a non-empty directory.' },
                    encoding: { type: 'string', enum: ['text', 'base64'], description: 'read: "base64" also returns data_url (and a file_id) for any file. Size-limited (see description): over the limit data_url_omitted:true and only file_id.' },
                    max_bytes: { type: 'number', description: 'read base64: max raw file size to inline as data_url (overrides the default; capped at ~4 MB encoded for direct calls, ~48 MB for js_eval/widget callers).' },
                    thumbnail: { description: 'read (images): true, a number, or {max: px} → also return thumbnail {data_url (JPEG), width, height} with the long edge <= max (default 512).' },
                    save_file: { type: 'boolean', description: 'read: also register a text file in the file store and return file_id.' },
                    pattern: { type: 'string', description: 'grep: regex (case-insensitive by default).' },
                    ignore_case: { type: 'boolean', description: 'grep: default true.' },
                    limit: { type: 'number', description: 'ls: max entries (<=1000). grep: max matches (default 50, max 500).' },
                    content: { type: 'string', description: 'write: text content.' },
                    base64: { type: 'string', description: 'write: binary content as raw base64 or a data URL.' },
                    file_id: { type: 'string', description: 'write: copy a file-store file (screenshot, web_fetch save_file, read result, attachment).' },
                    source: { type: 'object', description: 'write: copy from another folder file {folder, path}.' },
                    append: { type: 'boolean', description: 'write: append instead of overwrite.' },
                    share: { type: 'boolean', description: 'write (Agent Files): Download button in chat. Default on for direct calls, off for js_eval/widget callers; false = link fields only.' },
                    flag: { type: 'boolean', description: 'write (Agent Files): true marks the file for the user\'s attention until they open it (max 30 days). Only for files the user should look at, never scratch or intermediate files. Default false.' },
                    access: { type: 'string', enum: ['read', 'readwrite'], description: 'request: access to suggest for the new folder (user can change it).' },
                    label: { type: 'string', description: 'request: suggested label for the new folder.' },
                    reason: { type: 'string', description: 'request: why you need the folder (shown to the user).' },
                    confirm: { type: 'boolean', description: 'Set true to have the user approve before execution (e.g. overwriting or deleting important files). Writes/deletes on real (non-virtual) folders already prompt by default.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'get_cookie',
            description: 'Read browser cookies for a URL from the extension background (chrome.cookies), to make authenticated fetches against cookie-gated sites from js_eval (its sandbox has a null origin and cannot read document.cookie or chrome.cookies). Typical pattern — some sites need the cookie value echoed in a request header:\nvar c = await executeTool("get_cookie", {url: "https://example.com", name: "session_id"});\nvar res = await executeTool("web_fetch", {url: "https://example.com/api/...", headers: {"x-session-token": c.cookies.session_id}});\nReturns { cookies: { name: value, ... } }; with neither name nor names, all cookies visible for the URL. Cookie values are session credentials — handle carefully and never echo them into chat output. Allowed by default (no prompt); the user can set it to Ask or Off in Settings > Tool permissions.',
            parameters: {
                type: 'object',
                properties: {
                    url: { type: 'string', description: 'Absolute URL including scheme (e.g. "https://example.com"). Visibility follows host + path, exactly like chrome.cookies.getAll({url}).' },
                    name: { type: 'string', description: 'Single cookie name (e.g. "session_id").' },
                    names: { type: 'array', items: { type: 'string' }, description: 'Multiple cookie names; combined with name if both are given.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['url']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'run_js_file',
            description: 'Load or run a workspace JavaScript file inside the js_eval sandbox.\n- mode "module" (default): evaluates CommonJS-style and returns the exported value — a top-level `return X`, else module.exports, else a namespace of the file\'s top-level function/var declarations (works for browser-global src files); `args` is available to the file.\n- mode "script": the file body IS the js_eval code (may `return`, call executeTool/sleep).\n- mode "source": returns the raw text without executing.\nModule/script results must be JSON-serializable. Inside js_eval the same bridge is `await loadFile(path)` (source string) and `await runFile(path, args)` (exported value, evaluated in the calling sandbox so returned functions stay callable).\nCAVEAT (script mode): the body travels as js_eval code, so the js_eval Unicode-quote sanitizer rewrites curly quotes \u2018\u2019\u201c\u201d and backtick lookalikes to ASCII even inside string literals — use module mode (or loadFile) for files whose string contents must survive byte-for-byte.',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Workspace-relative file path, e.g. "src/js/core/030-config.js" or "test/harness.js".' },
                    mode: { type: 'string', enum: ['module', 'script', 'source'], description: 'module (default) | script | source.' },
                    args: { type: 'object', description: 'Module mode: object passed to the file as `args`.' },
                    workspace: { type: 'string', description: 'Workspace key (owner/repo::branch). Default: the current/pinned workspace.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['path']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'run_tests',
            description: 'Run the workspace\'s test/*.test.js files (with test/harness.js) in a host-guarded, read-only js_eval sandbox. Top-level callers only — never from inside js_eval. Call after editing, and state the exact verification and any unsupported/skipped coverage in the PR.\n- Tests read source with loadFile/runFile (pinned workspace).\n- Forbidden during a run: every real mutation, including scratch writes, cookies, nested js_eval/run_tests, and run_js_file module/script. allow_tools can grant only constrained safe actions, not legacy tool-name strings.\n- Layers: default tags unit, contract, canary. Contract and runtime layers are temporarily unsupported — explicitly skipped, never reported as live passes.\n- Fail-closed: host snapshots fail on missing/failed/capped reads; host denials cannot be erased by sandbox results; every timeout revokes authority and destroys the frame.\n- Returns: success, summary, per-file results, host isolation info, and denied_calls.\n- This is a tool boundary, not hostile-JavaScript isolation: direct JS network/fetch and the global sandbox CSP are unchanged.',
            parameters: {
                type: 'object',
                properties: {
                    files: { type: 'array', items: { type: 'string' }, description: 'Test files to run (workspace paths). Default: every test/*.test.js.' },
                    pattern: { type: 'string', description: 'Regex on file paths to narrow the selection, e.g. "harness|canary".' },
                    tags: { type: 'array', items: { type: 'string', enum: ['unit', 'contract', 'runtime', 'canary'] }, description: 'Test layers to run. Default: ["unit","contract","canary"].' },
                    timeout_ms: { type: 'number', description: 'Overall wall-clock cap for the run. Default 120000.' },
                    test_timeout_ms: { type: 'number', description: 'Per-test timeout. Default 30000. A timeout aborts the rest of its shard (that file is reported aborted, later files in the shard not_run); other shards keep their results. The run still fails.' },
                    shards: { type: 'integer', description: 'Parallel sandbox shards (1-8, default 4). Files are balanced by recorded duration; each shard has its own guarded context. Use 1 for strictly sequential runs.' },
                    allow_tools: { type: 'array', description: 'Top-level opt-in safe actions only, e.g. [{name:"workspace", actions:["status"]}]. Legacy strings and mutation grants are rejected.', items: { type: 'object', properties: { name: { type: 'string', enum: ['workspace'] }, actions: { type: 'array', items: { type: 'string', enum: ['status', 'diff'] } } }, required: ['name', 'actions'], additionalProperties: false } },
                    workspace: { type: 'string', description: 'Workspace key (owner/repo::branch). Default: the current/pinned workspace.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: []
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'workspace',
            description: 'Work with GitHub repositories stored locally in IndexedDB: clone → browse/read/edit → push as a PR.\n\nActions:\n- clone: clone a repo (replaces an existing clone); fetches full tree + blobs.\n- list: all cloned workspaces (branches, dirty counts, pinned/forked_from) plus a lean PR summary {number, title, state, url, branch, merged_at?}: all open PRs, merged PRs capped to the 3 most recent (merged_prs_omitted counts the rest).\n- ls / read (offset/limit for large files) / write / copy (path → dest) / delete.\n- edit: search-and-replace; each find must be unique (same shape as servicenow_diff_edit).\n- grep: regex search; 5 matches by default, pass limit (max 100) for more.\n- status: dirty_files with per-file ownership + pushed_pr, the same lean prs summary as list, and a pin_notice when a sibling workspace holds the pin; include_prs:\'full\' returns every stored PR entry with files[].\n- diff: diffs of modified files.\n- push: commit dirty files to a PR — see branch_name / files. Returns pr_reused, a per-file files list with ownership fields (who edited each file, prior pushed_pr), and prominent cross_chat_warnings when a committed file belonged to another chat or was already pushed to a different PR. Each commit contains the full current changes against the base; files stay modified locally on the base branch.\n- discard: reset a file (or all files if no path) to the cloned content; new files are removed, deleted files restored.\n- pin: pin a workspace ({unpin:true} clears). At most one pin per owner/repo (pinning clears sibling pins). The pin wins default-workspace resolution (over most-recently-used) and extension_build auto-detect, so Reload builds it.\n- branch: local fork into owner/repo::<branch> (cheap copy; see move_dirty). The remote branch is created on the first push from the fork, cut from the fork base. The fork is pinned automatically. Only for deliberately starting a separate line of work — never to append to an existing PR.\n- move: move dirty edits to another workspace (to, optional files; content written against the target\'s own base, then the source is discarded). A target file that is itself dirty with different content blocks the whole move unless force; differing bases are reported in base_diverged.\n- hydrate: bulk-prefetch lazy-clone contents (optional path prefix); read/grep/edit hydrate on demand, so use it only before many reads.\n- delete_workspace {workspace (required, explicit), force?}: remove a local workspace (tree, blobs, metadata). Refuses on dirty files unless force; always refuses if another running chat owns uncommitted files; if pinned, moves the pin to its forked_from parent, else the repo\'s main/master/default-branch workspace, else any same-repo workspace (an unpinned repo stays unpinned); carries its PR records to that workspace (prs_dropped when there is none). Refused while a merge auto-delete of the same workspace runs. Never deletes the GitHub branch or PRs. (delete removes a file.)\n\nMerge lifecycle: when a workspace\'s branch is the head of a merged PR and its base is cloned locally, sync auto-deletes the workspace — dirty files move to the base first (a blocked move keeps the workspace, with a warning), the base is synced, and the pin follows onto the base if the deleted workspace held it.\n\nCross-chat safety: mutations (write/edit/delete/copy/discard) are stamped with the chat id. If a *currently running* chat has uncommitted changes on the same file, a mutation from another chat fails with cross_chat_conflict; if the other chat is dormant/closed it proceeds with a cross_chat_warning. On a conflict: if the file is one you already pushed to your PR, or the other chat is dormant/closed, pass force:true (and files:[...] on push) and keep pushing to the same branch_name from the current workspace. Forking with branch is a last resort and needs a new branch name that is not an existing PR head; files hard-locked by other chats stay in the source (listed in left_behind). Gitignored paths (dist/, .env, ...) are exempt from the lock. Ownership stamps are released after a successful push. read/status include ownership metadata; ls/grep/diff flag files with uncommitted changes owned by another chat.',
            parameters: {
                type: 'object',
                properties: {
                    action: {
                        type: 'string',
                        enum: ['clone', 'list', 'ls', 'read', 'write', 'edit', 'copy', 'delete', 'grep', 'status', 'diff', 'push', 'discard', 'pin', 'branch', 'move', 'hydrate', 'delete_workspace'],
                        description: 'Action to perform.'
                    },
                    repo: { type: 'string', description: 'Repository as "owner/repo" (clone).' },
                    workspace: { type: 'string', description: 'Workspace identifier (owner/repo::branch). Default: the current workspace (delete_workspace requires it explicitly — no default). Never point it at a PR head branch to append to that PR (see branch_name).' },
                    branch: { type: 'string', description: 'clone: branch to clone. branch action: the new local branch to fork to (never an existing PR head). Ignored by push — use branch_name.' },
                    to: { type: 'string', description: 'For move: target workspace key (owner/repo::branch).' },
                    unpin: { type: 'boolean', description: 'For pin: true clears the pin on the given workspace. Default: false.' },
                    move_dirty: { type: 'boolean', description: 'For branch: true (default) moves dirty edits to the fork and reverts the source clean; false copies them to both.' },
                    path: { type: 'string', description: 'File or directory path (ls, read, write, edit, diff; hydrate prefix).' },
                    content: { type: 'string', description: 'File content (write). Not needed if file_id is given.' },
                    file_id: { type: 'string', description: 'For write: copy a file-store file (screenshot, attachment, fetched file) into the workspace instead of passing content.' },
                    dest: { type: 'string', description: 'Destination path (copy).' },
                    offset: { type: 'number', description: 'Start line for read (1-indexed). Default: 1.' },
                    limit: { type: 'number', description: 'read: max lines (default all). grep: max matches (default 5, max 100).' },
                    edits: {
                        type: 'array',
                        description: 'For edit: search-and-replace operations. Each find must be unique in the file.',
                        items: {
                            type: 'object',
                            properties: {
                                find: { type: 'string', description: 'Unique text to find (unless replace_all or occurrence is set).' },
                                replace: { type: 'string', description: 'Replacement text.' },
                                replace_all: { type: 'boolean', description: 'Replace every occurrence of find (skips the uniqueness check). Default false. Mutually exclusive with occurrence.' },
                                occurrence: { type: 'integer', description: 'Replace only the n-th occurrence (1-based) when find matches several times. Mutually exclusive with replace_all.' }
                            },
                            required: ['find', 'replace']
                        }
                    },
                    pattern: { type: 'string', description: 'Regex pattern (grep).' },
                    files: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'push: commit only these dirty paths — other dirty files stay local and out of the PR (keeps other chats\' work out). move: only these dirty paths. Omit for all dirty files.'
                    },
                    branch_name: { type: 'string', description: 'Push target branch. If it does not exist, a new branch + PR are opened against the base you worked from. If it exists (a previous push), the commit is appended and the open PR reused (title refreshed; body updated only when pr_body is non-empty); pr_reused:true confirms. To append to your PR, run push again from the same workspace you are on (e.g. owner/repo::main) with the same branch_name — the workspace never switches branch. Don\'t clone the PR branch, use the branch action, or pass workspace: owner/repo::<pr-branch> (that creates a needless fork, moves the pin and scrambles local branches).' },
                    commit_message: { type: 'string', description: 'Commit message (push).' },
                    pr_title: { type: 'string', description: 'Pull request title (push).' },
                    pr_body: { type: 'string', description: 'Pull request body (push), GitHub markdown. Use real newlines in the string, not backslash-n escapes.' },
                    base_branch: { type: 'string', description: 'Base branch for the PR (push). Omit — it auto-defaults to the source/cloned branch, which is almost always correct.' },
                    include_git_ignored: { type: 'boolean', description: 'If true, includes gitignored files (e.g. dist/) in ls, grep, status, diff. Default: false.' },
                    include_prs: { type: 'string', enum: ['lean', 'full'], description: 'For status: \'lean\' (default) = {number,title,state,url,branch,merged_at?} per PR, merged capped to the 3 most recent; \'full\' = every stored PR entry with files[] (large).' },
                    ignore_case: { type: 'boolean', description: 'For grep: case-insensitive (default true; a leading (?i) is also accepted and stripped). false = case-sensitive.' },
                    force: { type: 'boolean', description: 'Mutations (write, edit, delete, copy, discard): override the cross-chat conflict block and clobber another chat\'s uncommitted changes — only when intentionally taking over the file. delete_workspace: discard dirty files and delete anyway (never overrides files owned by another running chat). grep: bypass the slow-hydration guard (a grep whose lazy-clone fetch is estimated > 60s is refused with a scope_breakdown; prefer narrowing path). Default: false.' },
                    confirm: { type: 'boolean', description: 'Set true to have the user approve before execution (destructive, bulk, or significant changes). Omit for reads and routine operations.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'read_attached_file',
            description: 'Read a text file (CSV, etc.) the user attached to this conversation. Large content is cached and searchable.',
            parameters: {
                type: 'object',
                properties: {
                    filename: { type: 'string', description: 'Attached file name, as shown in the attachment message.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['filename']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'document',
            description: 'Create and manage Smart Documents: persistent, versioned markdown that renders inline in chat (every reference shows the latest version), with embedded display templates and non-blocking user prompts. The user can edit documents inline — read to see their changes.\n\nVisibility (fixed at creation): scope \'shared\' (default, global) or \'chat\' (private). A \'chat\' doc is your scratchpad and is also shared between a sub-agent and its parent without crowding the shared list.\n\nCreate documents only when the user asks or the task needs a persistent artifact — never on your own for handoffs/handovers/progress notes (those go in report_to_parent or spawn instructions); when you must stage internal notes, use scope \'chat\'.\n\nActions: create (title, content, scope?, prompts?); update (doc_id, content?, title?, prompts? — new version); edit (doc_id, edits [{find, replace}], each find unique — new version); read (current version + prompt responses); list; list_versions (doc_id); read_version (doc_id, version); delete (doc_id).\nEmbed a template: call display first and include its placeholder in content. Prompts use the prompt_user field schema.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['create', 'update', 'edit', 'read', 'list', 'list_versions', 'read_version', 'delete'], description: 'Action to perform.' },
                    doc_id: { type: 'string', description: 'Document ID (update, edit, read, list_versions, read_version, delete).' },
                    title: { type: 'string', description: 'Document title (create, update).' },
                    content: { type: 'string', description: 'Markdown content (create, update).' },
                    scope: { type: 'string', enum: ['shared', 'chat'], description: 'create only: \'shared\' (default, global) or \'chat\' (private to the creating chat). Fixed at creation.' },
                    version: { type: 'number', description: 'Version number (read_version).' },
                    edits: { type: 'array', description: 'For edit: search-and-replace operations. Each find must be unique in the document.', items: { type: 'object', properties: { find: { type: 'string', description: 'Unique text to find.' }, replace: { type: 'string', description: 'Replacement text.' } }, required: ['find', 'replace'] } },
                    prompts: { type: 'array', description: 'Non-blocking prompts below the document: [{title?, description?, fields: [{name, type, label, options?, placeholder?, value?}]}]. description is rendered as markdown.', items: { type: 'object' } },
                    confirm: { type: 'boolean', description: 'Set true to have the user approve before execution (destructive, bulk, or significant changes). Omit for reads and routine operations.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'list_instances',
            description: 'List connected ServiceNow instances with connection status, user info (incl. roles — the user\'s directly-granted roles; check for `admin` before servicenow_run_script; empty = unknown/probe failed; the `maint` login — no sys_user, no roles, admin-level read of the roles table — is reported as isMaint:true with roles ["maint","admin"] and counts as admin) and short names — use it before targeting an instance with servicenow_api or iframe_tool. Tab ids for browser actions (iframe_tool / take_screenshot require an explicit tab_id; any website is allowed, not only ServiceNow): instances[].activeTabs[].id = ServiceNow tabs; otherTabs[].id = every other open website tab (restricted:true = browser-internal page such as chrome:// or the Web Store: navigate/close only); extensionTabs = the extension\'s own pages; selfTabId = the tab hosting this agent UI in full-tab mode (null in the sidepanel) — it can be screenshotted/read but never navigated. Instances the user disabled for agent use (header instance picker) are excluded and returned in disabledInstances: never target them — any call against a disabled instance (explicit instance arg or the active instance) is refused until re-enabled. Instance missing / not connected? Open a tab to it (iframe_tool navigate tab_id:"new") and re-call this tool a few times over ~20s — an existing session or SSO often connects it.',
            parameters: {
                type: 'object',
                properties: {
                    refresh: { type: 'boolean', description: 'Deprecated no-op: the tool always re-probes open tabs for fresh token/user data (same live probe as the header instance pill).' },
                    include_roles: { type: 'boolean', description: 'Optional. true = re-fetch each connected instance\'s roles live (direct only: sys_user_has_role inherited=false) and return them with rolesSource:"direct" (rolesError on lookup failure). Default false returns the cached probe roles.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'connect_instance',
            description: 'Log in to a ServiceNow instance with a username + password when it is not connected (no open tab / no session) — use it only when the user gave you the credentials in this chat or an active skill provides them; never guess or invent credentials. Opens <instance>/login.do in a new background tab (reuses a tab only if it already shows that instance\'s login.do; your other tabs are never navigated), submits the classic login form and waits up to 30s for a session. Without credentials, first try iframe_tool navigate {tab_id:"new", url:<instance root>} and re-check list_instances — an existing session or SSO often connects the instance; if not, ask the user to log in in that tab. On success the tab stays open, the instance becomes usable by servicenow_api / iframe_tool (and becomes the active instance if none is), and {success, instance, userName, tabId} is returned. If the instance already had a session, no login is attempted and alreadyConnected:true is returned with the existing session\'s userName — always check that userName matches the requested username; on a mismatch (userMismatch:true + note) you are still signed in as the other user: do not proceed as the requested user, ask the user to sign out of that instance first, then retry. On failure returns reason: bad_credentials (after 2 consecutive rejections for the same user the login is paused for 10 min to avoid lockout — reason paused), mfa_required, password_change_required, sso_redirect, timeout. The password is never stored or returned and is redacted from the chat transcript — if a retry is needed after a restart, ask the user for it again. Call this tool directly, never from js_eval (js_eval code is persisted verbatim, so the password would be stored in the chat). Disabled instances are refused.',
            parameters: {
                type: 'object',
                properties: {
                    instance: { type: 'string', description: 'Instance URL (https://acme.service-now.com) or short name (acme).' },
                    username: { type: 'string', description: 'ServiceNow user name.' },
                    password: { type: 'string', description: 'Password supplied by the user or a skill. Never persisted.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['instance', 'username', 'password']
            }
        }
    },
    // ─── Handle collection (Sub-Agent spec §4) ──────────────────────────
    // Handles are issued by sub-agent operations — spawn_sub_agent,
    // wake_sub_agent, and agent_message return `{ handle: "h_..." }`
    // receipts that settle when the sub reports. Use the tools below to
    // collect them.
    {
        type: 'function',
        function: {
            name: 'await_handle',
            description: 'Block (on the scheduler, not the model) until an async handle settles. Handles come from spawn_sub_agent, wake_sub_agent and agent_message and settle when the sub reports. Returns {status: done|error|cancelled|pending, result?, error?}. Sub-agent handles: done → result is the full report {status (done|need_input), summary, data, artifacts, from, from_name, at}; error → error is the headline (report summary) and result is the full report; cancelled → error is the stop reason (no result). Still pending after timeout_ms → left in flight; await it again. Also accepts pending request handles from slow servicenow_api / servicenow_run_script / servicenow_diff_edit / web_fetch calls (result = the tool result). Handles are per-chat and do not survive a page reload.',
            parameters: {
                type: 'object',
                properties: {
                    handle: { type: 'string', description: 'Handle id from a previous async call (e.g. "h_xxx").' },
                    timeout_ms: { type: 'number', description: 'Max ms to wait (default 120000 = 2 min; 0 / omitted = the default, never infinite). Pass a larger value explicitly for long sub-agent work. Still pending after it → {status:"pending"}; await again.' },
                    cancel: { type: 'boolean', description: 'Abort a pending background request handle (slow HTTP tool call) instead of waiting. Not for sub-agents (use stop_sub_agent).' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['handle']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'await_any',
            description: 'Wait for the first of several handles (e.g. several in-flight sub-agents) to settle. Returns {handle, snapshot, timeout:false}, or on timeout {handle:null, snapshot:null, timeout:true, pendingSnapshots:[...]}.',
            parameters: {
                type: 'object',
                properties: {
                    handles: { type: 'array', items: { type: 'string' }, description: 'Handle ids to race.' },
                    timeout_ms: { type: 'number', description: 'Max ms to wait (default 120000 = 2 min; 0 / omitted = the default, never infinite). Pass a larger value explicitly for long work.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['handles']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'await_all',
            description: 'Wait for all of several handles to settle (e.g. collect a fan-out). Returns {snapshots: [...], timedOut} in input order; timedOut is true when at least one handle did not settle within timeout_ms (its snapshot is still status:"pending").',
            parameters: {
                type: 'object',
                properties: {
                    handles: { type: 'array', items: { type: 'string' }, description: 'Handle ids to wait on.' },
                    timeout_ms: { type: 'number', description: 'Max ms to wait (default 120000 = 2 min; 0 / omitted = the default, never infinite). Pass a larger value explicitly for long work.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['handles']
            }
        }
    },
    // ─── Sub-agent runtime (Sub-Agent spec §3 / Phase 2) ────────────────
    // Spawn background sub-agents to offload context-heavy work (file scans,
    // multi-record audits, log scraping). Each sub gets its own chat + context
    // window, runs to completion, and reports back a distilled summary via
    // `report_to_parent`. Pool limits are per connection group (Orchestrator
    // §5) and adaptive (start 2 / 4 pinned endpoint, AIMD on rate limits,
    // paused on quota exhaustion), 6 overall; excess spawns queue.
    {
        type: 'function',
        function: {
            name: 'spawn_sub_agent',
            description: 'Spawn a background sub-agent in a fresh chat with its own context. Returns immediately with {agent_id, chat_id, handle}; the sub calls report_to_parent when done and the handle settles with the distilled result (collect via await_handle, or let wake_parent notify you). If the sub reports status:"error" or crashes (auto_report fallback), the handle settles as status:"error" too (snapshot.error = headline, snapshot.result = full report). When to delegate is governed by the orchestration policy: use it for substantive, heavy or multi-step work (file/grep dumps, multi-record audits, deep log scans, iterative debugging, non-trivial implementation); quick single-file/single-record work may be done inline. Not for orchestration mechanics (reviewing deliverables, progress cards, user prompts, rendering results) or work whose result must feed the very next tool call. Always set tier explicitly (omitting silently inherits the default).',
            parameters: {
                type: 'object',
                properties: {
                    instructions: { type: 'string', description: 'The task, sent as the sub\'s first user message (markdown; rendered in the parent\'s sub-agent panel). Write actual Markdown, not a single prose paragraph: use ## Objective, ## Context, ## Boundaries, and ## Deliverable headings, with bullet lists under each heading. Do not wrap the brief in a code fence. Be specific about what to return (e.g. "only sys_ids and names, no script bodies"). Name any relevant active skills and tell the sub to read them with get_skill first.' },
                    name: { type: 'string', description: 'Short label for the sidebar / Workers strip. Defaults to a generated id.' },
                    allow_nested: { type: 'boolean', description: 'If true, the sub may spawn/stop/wake its own subs (default false) — only for genuine further delegation (multi-stage research, recursive audits). Max nesting depth 5. With profiles, include "orchestrator" or the spawn/await tools are filtered out before this flag applies.' },
                    context_seed: { type: 'object', description: 'Small JSON blob copied into the sub\'s first message (record ids, queries, etc.).' },
                    output_schema: { type: 'object', description: 'Optional JSON-Schema-ish object for the exact shape of report_to_parent\'s data; injected into the sub\'s first message with a directive to conform (same keys/types, no extras). Use when parsing the result programmatically (e.g. in js_eval). Root must be an object — wrap arrays in a named property ({items:[...]}).' },
                    auto_report: { type: 'boolean', description: 'If true (default), a fallback report is synthesized from the sub\'s last assistant message if it finishes without calling report_to_parent.' },
                    wake_parent: { type: 'boolean', description: 'If true (default), the parent is woken when the sub reports (report_to_parent, auto-report, crash): an idle parent gets a notice row and a new run starts; a running parent gets the notice injected at a safe point. Skipped while you are blocked in await_handle on this handle (no double notification). Keep true for fan-outs — end your turn and react as reports arrive. false only for fire-and-forget spawns you will collect via await_handle / agent_status: the parent is never woken and its context is unchanged, but each report still appends a passive UI-only notice row (name, status, headline, View agent) to the parent chat so the user sees it — skipped while you are blocked in await_handle / await_any / await_all on this handle. Change it later with wake_sub_agent({wake_parent}).' },
                    profiles: { type: 'array', items: { type: 'string', enum: ['servicenow', 'browser', 'research', 'code', 'extension-dev', 'skill-manager', 'eval-runner', 'audit-runner', 'orchestrator'] }, description: 'Tool profiles: the sub gets the base tools plus only these (smaller context). Mix freely, e.g. ["servicenow","browser"]. Omit = full legacy toolset. servicenow (record CRUD, server scripts, code edits); browser (drive/inspect the ServiceNow UI iframe, screenshots); research (web_fetch — all HTTP methods — plus docs/web search; no workspace); code (workspace clone/read/edit/diff/push, plus web_fetch for the GitHub REST API); extension-dev (code tools plus runtime_inspect and screenshots); skill-manager (manage AI skills); eval-runner (ServiceNow eval grader + the ServiceNow tools its tasks need); audit-runner (audit tool + ServiceNow read access); orchestrator (own subs, async handles, prompts, rendering — pair with allow_nested). Skill-provided profile tools (web_search, search_docs, run_audit) are included only when that skill is active in the spawning chat. Always included, never list them: core tools (js_eval, cached-result readers, get_file, get_skill, progress card), the sub-agent reporting tools, and document.' },
                    tier: { type: 'string', enum: ['small', 'medium', 'large', 'same'], description: 'Model size tier, set on every spawn: small | medium | large | same (the user maps tiers to models in Settings → Sub-Agent Model Tiers; you never pick model/provider names). small = cheap fan-outs (searches, summaries, discovery/scoping); medium = code-review passes, synthesis/triage, moderate implementation; large = heavy implementation or subtle reasoning; same = dynamically follows the spawner\'s current model (resolved per LLM call, tracks later switches, bypasses the tier mapping) — e.g. for a self-evaluation.' },
                    summary_cap_kb: { type: 'integer', description: 'Max KB of the sub\'s report_to_parent summary (default 4, clamped 1–16); longer summaries are truncated with a "[truncated by registry]" marker. Raise only when a long structured result must come back inline; prefer artifacts (docs/files).' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['instructions']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'report_to_parent',
            description: 'Sub-agent only. Push your distilled result to the parent: settles the spawn handle (if pending) and parks you (state=sleeping) until the parent wakes (wake_sub_agent) or stops (stop_sub_agent) you. Unless spawned with wake_parent:false, it also wakes the parent (idle: a run starts with a notice; running: notice injected at a safe point; skipped when the parent is blocked in await_handle, which receives the settle). For mid-flight progress that must not settle the handle, use agent_message({to:"parent"}). The parent never reads your transcript — only this report. Summary cap: 4 KB by default (spawn summary_cap_kb), 32 artifacts.',
            parameters: {
                type: 'object',
                properties: {
                    status: { type: 'string', enum: ['done', 'error', 'need_input'], description: 'Informational (UI badge, parent decision logic): done = complete, error = failed, need_input = parked waiting for the parent. All three settle the handle and park you.' },
                    summary: { type: 'string', description: 'The distilled result the parent reads, in markdown (rendered in the parent\'s sub-agent panel; section headings may start with an emoji or shortcode like :mag: as their icon). Soft-capped at 4 KB by default.' },
                    data: { type: 'object', description: 'Optional small structured payload (counts, ids, etc.).' },
                    artifacts: { type: 'array', items: { type: 'string' }, description: 'file_ids / doc_ids / widget_ids the parent can reference without inlining the content.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['status', 'summary']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'agent_status',
            description: 'Read-only, cheap, synchronous snapshot of sub-agents — use freely. Default: every sub of the current chat (running, sleeping, stopped, errored) in a compact shape: agent_id, name, state, tier, timestamps, tool_calls_used (display-only lifetime counter, no limit), context_pct/saturated gauges (fixed assumed 200k window; saturated at 100k = 50% — check before re-tasking a sub), review_state, truncated last_report (status + ~200 chars of summary), action_state {state, label}, and usage {calls, input_tokens, output_tokens, cost, tier} (cost is null unless known — OpenRouter reports it; Hugging Face cost is computed from the live /v1/models price of the serving provider; no static pricing table). Diagnostics (last_error, crash_cause, pending_approvals, awaiting_approval, escalation_suggestion, resurrectable, inbox_size, pending_handles) appear only when meaningful. verbose:true adds full last_report, last_assistant_message {text, at} (~600 chars in lists / ~2000 single), full action_state {state, label, tasks[], output}, usage.by_tier, pool position, wake_parent, retries, and user_interactions {last_user_message_at, last_user_approval_at, opened_by_user_at}.',
            parameters: {
                type: 'object',
                properties: {
                    agent_id: { type: 'string', description: 'One sub, always in full detail. Omit to list.' },
                    parent_chat_id: { type: 'string', description: 'Filter the list by parent chat; "*" lists every sub on the instance.' },
                    verbose: { type: 'boolean', description: 'List mode: true = full per-agent snapshot (see description). Default false = compact.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'wake_sub_agent',
            description: 'Resume a sleeping sub-agent — or resurrect an errored/stopped one with its full prior chat context (it continues where it left off) while its record/transcript exists (terminal subs are garbage-collected ~1h after settling) — optionally with a new instruction. Queued inbox messages are drained into a combined user turn. No-op if already running. Returns {handle} (fresh if the previous one settled, else the pending one; await_handle it for the next report) plus resurrected_from when a terminal sub was revived. After 2 revision_requested verdicts the result carries escalation_suggestion (next tier up, or an independent fresh-context reviewer sub at the top tier) — a suggestion, never auto-applied. May carry a non-blocking saturation_warning when the sub is saturated (gauges: agent_status) — let it wrap up and spawn a fresh successor instead of piling on work. Reviving a sub keeps its spawn-time wake_parent setting unless you pass wake_parent to override it (e.g. wake_parent:true so a revived fire-and-forget sub wakes you when it reports).',
            parameters: {
                type: 'object',
                properties: {
                    agent_id: { type: 'string', description: 'Sub agent_id to wake.' },
                    instruction: { type: 'string', description: 'Optional new user message, drained with any pending inbox into the sub\'s next turn.' },
                    tier: { type: 'string', enum: ['small', 'medium', 'large', 'same'], description: 'Optional tier change (small | medium | large | same), e.g. escalate a failing small sub to large. same = dynamically follow the waking agent\'s current model. Default: the spawn-time tier.' },
                    wake_parent: { type: 'boolean', description: 'Optional override of the sub\'s wake_parent setting (default: keep the spawn-time value). true = its next report wakes you (idle parent: notice row + new run; running parent: notice injected at a safe point). false = passive UI-only notice row, no wake. Applied even if the wake is otherwise a no-op; read back via agent_status.wake_parent.' },
                    review_state: { type: 'string', enum: ['accepted', 'revision_requested'], description: 'Optional verdict on the sub\'s last deliverable: "accepted" (as-is) or "revision_requested" (the instruction asks for changes). Applied even if the wake is otherwise a no-op. "pending" is stamped on every report and "cross_checked" when an independent reviewer sub targets it. Read back via agent_status.review_state.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['agent_id']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'stop_sub_agent',
            description: 'Terminate a sub-agent when its result is no longer needed (you changed course, the user redirected, it is stuck). Its pending tool handles are cancelled; the spawn handle resolves with status:"cancelled".',
            parameters: {
                type: 'object',
                properties: {
                    agent_id: { type: 'string', description: 'Sub agent_id to stop.' },
                    reason: { type: 'string', description: 'Optional reason recorded on the sub\'s final report.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['agent_id']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'sleep_self',
            description: 'Sub-agent only. Park yourself until the parent wakes you (wake_sub_agent) or messages you (agent_message), freeing your worker-pool slot. Prefer report_to_parent (it parks you and tells the parent why); use sleep_self only when you have nothing to report but must wait. An unsettled spawn handle is auto-settled with status="need_input" so the parent does not hang.',
            parameters: {
                type: 'object',
                properties: {
                    reason: { type: 'string', description: 'Optional reason recorded for diagnostics.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'agent_message',
            description: 'Send a message between agents. Parent → to:"sub_xxx": pushes to that sub (auto-wakes it if sleeping unless wake:false) and returns a fresh handle to await_handle for its next report; may carry a non-blocking saturation_warning when the sub is saturated (gauges: agent_status) — have it wrap up and spawn a fresh successor. Sub → to:"parent": mid-flight status update shown as an inline callout; does not settle the spawn handle (use report_to_parent for terminal results).',
            parameters: {
                type: 'object',
                properties: {
                    to: { type: 'string', description: 'Recipient: an agent_id, or "parent" (sub-only).' },
                    content: { type: 'string', description: 'Message text.' },
                    wake: { type: 'boolean', description: 'Wake a sleeping recipient. Default: true.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['to', 'content']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'eval_runner',
            description: 'Built-in sandboxed grader for the ServiceNow Eval (servicenow-eval skill); it alone handles the task setup/verifier/cleanup scripts so they never enter model context — never read tasks.md directly. Actions: init (reset session, returns the 20 task prompts); setup (seed one task, duplicate-locked); verify (single-use atomic verify + cleanup + audit for one task, returns {pass, expected, actual}); teardown (returns the server-side audit verdicts, then deletes all session state).',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['init', 'setup', 'verify', 'teardown'], description: 'Lifecycle phase to run.' },
                    task_id: { type: 'string', description: 'Task ID (e.g. \'T6\'). Required for setup and verify.' },
                    instance: { type: 'string', description: 'Target ServiceNow instance by short name or URL. Optional — defaults to the active instance.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'github_setup',
            description: 'Open the GitHub setup popup so the user can connect an account and/or clone repositories. With no account connected it shows the Personal Access Token form with a link to GitHub token creation (repo scope preselected). Non-blocking: returns right after opening — verify afterwards with workspace {action:"list"} or by asking the user.',
            parameters: {
                type: 'object',
                properties: {
                    repo: { type: 'string', description: 'Optional "owner/repo" to prefill the clone form (the user just clicks Clone).' },
                    branch: { type: 'string', description: 'Optional branch to prefill in the clone form.' },
                    open_token_page: { type: 'boolean', description: 'If true and no account is connected, also opens the GitHub token-creation page (repo scope preselected) in a new tab. Default: false.' },
                    instance_url: { type: 'string', description: 'GitHub Enterprise instance URL to prefill (default: https://github.com or the previously saved instance).' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: []
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'runtime_inspect',
            description: 'Dev-mode only: introspect and drive the AppAgent extension\'s own runtime (panel page, IndexedDB, service worker) while developing it. Works only when Reload rebuilds from the workspace (extension-dev active and a deploy folder connected); errors otherwise. Results are safe-serialized (depth 6, 4KB per string, 64KB total), except screenshot base64, which is returned in full.\nActions:\n- ui_state: page snapshot — current chat/view, running+paused chats, chat list summary, pending approvals, widgets, lastApiError, LLM connection status, theme, active skills, dev-mode flag.\n- get {path}: CSP-safe read of any page global/path, e.g. "chats[\'chat_123\'].messages[0]".\n- call {path, args}: CSP-safe call of an existing page function with its parent object as this, e.g. "renderChatList".\n- set {path, value, call_after}: CSP-safe UI-state write — assigns value (any JSON) to the path\'s final segment on its resolved parent; call_after re-renders.\n- dispatch {target, event, payload | selector, options}: bus (default) = AgentEvents.emit(event, payload) on the page bus, invoking the real handlers (e.g. messagesAppended, actionStateChanged, runFinished); sw = posts {type: event, ...payload} to the service worker port (pull-chat, toggle-pause, interrupt, focus-chat, update-chat, …); dom = fires an event on a panel-page element, not the ServiceNow iframe (plain click uses el.click(); otherwise MouseEvent / KeyboardEvent with options.key / InputEvent or Event with bubbles:true; no match → matched:false, success). Warning: bus/sw dispatch can mutate live run state (interrupt / toggle-pause are live controls).\n- db {op, store, key, path, pattern, flags, limit}: the extension\'s own IndexedDB — list (store names), get (one record by key; optional path drills in, returns {exists, value}, exists:false for a missing intermediate), query (up to limit records), count, grep (regex over string leaves record-by-record via a cursor; each match {key, path, excerpt ±60 chars}; ~1MB of strings scanned per record; returns {matches, truncated, records_scanned, records_capped}, plus key_found when key was passed) — e.g. read past chat transcripts from the \'chats\' store.\n- sw_state: live service-worker state — running chats, pending/parked tool calls, connected panel count, resume-scan flag.\n- sandbox_registry: js_eval sandbox registry — per-chat live eval counts, in-flight inner tool-call holds, last-activity timestamps, generation counters, plus offscreen-document state (hasDocument, keep-alive port, idleSince, creating, ready waiters) for stuck/zombie sandboxes.\n- screenshot: captures the panel via chrome.tabs.captureVisibleTab; fails with an explanatory error in the side panel (no tab of its own) — open the panel as a full tab first.\n- new_chat {focus}; focus_chat {chatId}; set_view {view}: home|chat|dashboard|skills|documents|history|docs|settings.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['ui_state', 'get', 'call', 'set', 'dispatch', 'db', 'sw_state', 'sandbox_registry', 'screenshot', 'new_chat', 'focus_chat', 'set_view'], description: 'What to inspect or do.' },
                    path: { type: 'string', description: 'get/call/set: dot/bracket path from window, e.g. "chats[\'id\'].title" or "SubAgents.getById". db get/grep: sub-path inside the record (walked over the plain record, not window).' },
                    args: { type: 'array', description: 'call: arguments array for the resolved function.' },
                    value: { description: 'set: new value to assign (any JSON value).' },
                    call_after: { type: 'string', description: 'set: optional function path invoked with no args after the write (e.g. "renderChatList") so the UI re-renders.' },
                    target: { type: 'string', enum: ['bus', 'sw', 'dom'], description: 'dispatch: bus (AgentEvents page bus, default), sw (service-worker port message), or dom (panel-page element).' },
                    event: { type: 'string', description: 'dispatch: event name — bus: AgentEvents type (e.g. messagesAppended); sw: port message type (e.g. pull-chat, toggle-pause); dom: DOM event (click, keydown, input, …).' },
                    payload: { type: 'object', description: 'dispatch bus/sw: bus = emit detail; sw = merged into the port message beside type (e.g. {chatId: "chat_123"}).' },
                    selector: { type: 'string', description: 'dispatch dom: CSS selector of the panel-page element (document.querySelector).' },
                    options: { type: 'object', description: 'dispatch dom: event init options (e.g. {key: "Enter"}); bubbles/cancelable default to true.' },
                    op: { type: 'string', enum: ['list', 'get', 'query', 'count', 'grep'], description: 'db operation. Default: list.' },
                    pattern: { type: 'string', description: 'db grep: regex source tested against every string leaf.' },
                    flags: { type: 'string', description: 'db grep: regex flags (default \'i\').' },
                    store: { type: 'string', description: 'db get/query: object store name (see op:list).' },
                    key: { type: ['string', 'number'], description: 'db get/grep: record key, string OR number (passed as-is to store.get); grep restricts the search to that record.' },
                    limit: { type: 'number', description: 'db query: max records; db grep: max matches (default 20, cap 100).' },
                    chatId: { type: 'string', description: 'focus_chat: chat id to open.' },
                    view: { type: 'string', enum: ['home', 'chat', 'dashboard', 'skills', 'documents', 'history', 'docs', 'settings'], description: 'set_view: target view.' },
                    focus: { type: 'boolean', description: 'new_chat: false creates it without navigating. Default: true.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'chat_history',
            description: 'Read-only access to the user\'s past chat transcripts stored by this extension (use it when the user asks about previous chats, earlier messages, or what they typed before). This chat\'s own history needs no approval: get or search with chat_id "current" (this chat) or the id of a chat it was continued from/to (get {chat_id: "current", path: "continuedFrom"} returns the previous one). Everything else (other chats, list, search without chat_id) requires user approval by default (permission "ask", changeable in Settings). Reads only the chats store (+ chat_payloads to resolve offloaded payload stubs) in readonly transactions — never writes, never other stores. Results are safe-serialized (4KB per string, 64KB total).\nActions:\n- list {since, until, limit}: chats newest first (by updatedAt/createdAt) → {id, title, createdAt, updatedAt, message_count, is_sub_agent, parent_chat_id}; limit default 20, max 200.\n- search {pattern, flags, chat_id, path, since, limit}: regex over string fields of chat records → matches {chat_id, title, path, excerpt ±60 chars}; flags default \'i\'; limit default 20, max 100; with chat_id also scans that chat\'s offloaded text payloads (cached tool results).\n- get {chat_id, path | from, to}: one chat — a messages slice [from, to) (default 0..20, max 50 messages; negative from counts from the end) or a dot/bracket path inside the record (e.g. "messages[3].content"); offloaded payload stubs get a _payload {id, present, chars, text?} annotation (binary payloads are never inlined).',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['list', 'search', 'get'], description: 'list (default) | search | get.' },
                    chat_id: { type: 'string', description: 'get: required chat id. search: restrict to one chat. "current" = the calling chat.' },
                    pattern: { type: 'string', description: 'search: required regex source.' },
                    flags: { type: 'string', description: 'search: regex flags (default \'i\'; g/y are ignored).' },
                    path: { type: 'string', description: 'get: dot/bracket path inside the chat record, e.g. "messages[2].content". search: only scan this sub-path of each record.' },
                    since: { type: ['string', 'number'], description: 'list/search: only chats updated at/after this ISO date or epoch ms.' },
                    until: { type: ['string', 'number'], description: 'list: only chats updated at/before this ISO date or epoch ms.' },
                    from: { type: 'number', description: 'get: first message index (inclusive, default 0; negative = from the end).' },
                    to: { type: 'number', description: 'get: end message index (exclusive; default from+20; at most 50 messages per call).' },
                    limit: { type: 'number', description: 'list: max chats (default 20, max 200). search: max matches (default 20, max 100).' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: []
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'get_tool_schema',
            description: 'Fetch the full JSON schema + description for tools in the deferred tool catalog (system prompt). Call it before using a catalog tool whose parameters you do not know; the schema stays in the conversation for the rest of the chat. Pure read — nothing is loaded or registered. Batch several names per call.',
            parameters: {
                type: 'object',
                properties: {
                    names: {
                        description: 'Catalog tool name(s): an array (a single string is also accepted).',
                        type: 'array',
                        items: { type: 'string' }
                    },
                    status_message: {
                        description: 'Short human-friendly description of this call, shown in the UI header.',
                        type: 'string'
                    }
                },
                required: ['names']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'start_chat',
            description: 'Open a new, separate chat pre-loaded with a message — mainly for an "Ask the agent" button inside an html_widget: await executeTool("start_chat", {message, mode, include_widget}) either answers at once (mode:"send") or drops the text into the composer (mode:"draft"). Returns {success, chat_id, mode, sent, widget_id, message}. In foreground modes (send without background, and draft) the view switches to the new chat and tears down the calling widget\'s iframe, so the widget will not receive the return value — pass background:true if it must stay alive to show feedback. Don\'t use it to talk to yourself mid-answer.',
            parameters: {
                type: 'object',
                properties: {
                    message: { type: 'string', description: 'Required. Message text to pre-load.' },
                    mode: { type: 'string', enum: ['send', 'draft'], description: '"send" (default) auto-submits so the agent answers immediately; "draft" only prefills and focuses the composer — the user presses enter.' },
                    background: { type: 'boolean', description: 'send mode only: true runs the new chat in the background — the view does not switch; it shows in the jobs badge and rings the finished-chat bell when done. Ignored for draft (a draft must be visible). Default false.' },
                    include_widget: { type: 'boolean', description: 'Prepend a widget-context reference (widget id + title, with a hint to inspect it) so the new chat knows which widget the question is about. Uses widget_id, or the calling widget from inside one; omitted (with a note in the return payload) if none resolves. Default false.' },
                    widget_id: { type: 'string', description: 'Explicit widget id to reference. Omit inside a widget — the calling widget is used.' },
                    title: { type: 'string', description: 'Optional chat title. Omit to use the usual auto-title logic.' },
                    status_message: { type: 'string', description: 'Short human-friendly description of this call, shown in the UI header.' }
                },
                required: ['message']
            }
        }
    }
];

// ─── headless flag ──────────────────────────────────────────────────
// `headless: true` means the tool can run in a Service Worker / offscreen
// context with no side panel attached. `headless: false` means the tool
// touches the side panel DOM and must be routed to a registered executor.
//
// js_eval is headless because its sandbox iframe is hosted by the offscreen
// document, not the side panel.
var HEADLESS_TOOLS = {
    js_eval: true,
    servicenow_api: true,
    servicenow_run_script: true,
    servicenow_diff_edit: true,
    set_chat_title: true,
    // continue_in_new_chat only validates against the chats map (shared) — headless.
    continue_in_new_chat: true,
    set_tldr: true,
    set_links: true,
    set_caveat: true,
    set_followups: true,
    cached_content_outline: true,
    cached_content_search: true,
    cached_content_read: true,
    // get_tool_schema is pure metadata (reads TOOLS + the skillTools
    // registry, both present in the SW bundle) — fully headless.
    get_tool_schema: true,
    // get_skill / manage_skill / update_action_state / show_action_button
    // live in tools/080-widget-tools.js + tools/120-actions.js — neither is
    // in WORKER_SHARED_FILES, and the impls reach into page-only globals
    // (renderSkillsList, activeActions, persistActionState, scrollToBottomIfAllowed,
    // currentView, …). Route them to the panel rather than try to mirror that
    // surface in the SW.
    get_skill: false,
    manage_skill: false,
    screenshot_by_id: true,
    get_file: true,
    update_action_state: false,
    show_action_button: false,
    web_fetch: true,
    // local_folder runs in the SW so its file_ids share the SW fileIndex with
    // servicenow_api / web_fetch / get_file — EXCEPT action 'request', which
    // needs prompt_user + showDirectoryPicker in the panel (isHeadlessTool).
    local_folder: true,
    // get_cookie calls chrome.cookies in the SW (background) context - the
    // ONLY context where that API exists. Impl: executeGetCookie at the end of
    // tools/020-tool-execution.js, which is in WORKER_SHARED_FILES, so the
    // function is present in BOTH the page bundle and the SW bundle.
    get_cookie: true,
    workspace: true,
    // run_js_file / run_tests (tools/160-run-tests.js, WORKER_SHARED_FILES) only
    // touch the workspace store (wsReadRaw/wsLs, headless like `workspace`) and
    // call executeTool('js_eval'), which is headless itself (offscreen sandbox)
    // — so they run wherever js_eval runs.
    run_js_file: true,
    run_tests: true,
    // chat_history (tools/165-chat-history.js, WORKER_SHARED_FILES) only needs
    // openDatabase() (core/130, shared) — readonly IDB reads, fully headless.
    chat_history: true,
    read_attached_file: true,
    document: true,
    list_instances: true,
    // connect_instance runs in the SW (self.snAutoLogin, chrome.tabs/scripting) — headless.
    connect_instance: true,
    // Handle-await helpers — pure in-memory registry reads, fully headless
    await_handle: true,
    await_any: true,
    await_all: true,
    // Sub-agent runtime tools — the registry is in-memory + IDB, fully
    // headless. All seven dispatch through tools/020-tool-execution.js to
    // SubAgents.* helpers. Side-effects (chat creation, runAgent kick) work
    // identically in SW and page contexts because runAgent + the chats map
    // are shared globals in WORKER_SHARED_FILES.
    // eval_runner only needs executeTool (servicenow_run_script) + getSkillAsset,
    // both available in WORKER_SHARED_FILES — fully headless.
    eval_runner: true,
    spawn_sub_agent: true,
    report_to_parent: true,
    agent_status: true,
    wake_sub_agent: true,
    stop_sub_agent: true,
    sleep_self: true,
    agent_message: true,
    // UI-required (must route to a page executor)
    iframe_tool: false,
    take_screenshot: false,
    html_widget: false,
    widget_eval: false,
    // pin_widget mutates dashboardWidgets + re-renders the dashboard/home grids — page only.
    pin_widget: false,
    // split_view mounts/closes the split widget pane in the panel DOM — page only.
    split_view: false,
    display: false,
    prompt_user: false,
    // github_setup opens a modal in the side panel DOM (impl in
    // tools/130-github-setup.js, page bundle only — not in WORKER_SHARED_FILES).
    github_setup: false,
    // runtime_inspect reads page globals + drives the panel UI (impl in
    // tools/140-runtime-inspect.js, page bundle only) — must be routed to a
    // connected panel executor, never run headless in the SW.
    runtime_inspect: false,
    // start_chat drives newChat/sendMessage/#message-input + the chat lists
    // (impl in tools/150-start-chat.js, page bundle only — not in
    // WORKER_SHARED_FILES). Route it to the panel.
    start_chat: false
};
// ─── short catalog descriptions ─────────────────────────────────────────────
// One-liners for the deferred-tool catalog ({{TOOL_CATALOG}} in the system
// prompt): "what + when to use me" in ≤ ~20 words. Co-located map (same
// pattern as HEADLESS_TOOLS above) stamped onto each entry as `.short`.
// Render-time fallback: first sentence of the full description
// (getToolShortDescription below). NON-WIRE: `short` is stripped from the
// request array by prepareToolsForRequest — it must never ship to the API.
var TOOL_SHORT_DESCRIPTIONS = {
    js_eval: 'Run JavaScript in a sandbox to chain multiple tool calls (executeTool) in one step.',
    servicenow_api: 'Read/write ServiceNow records via the Table API — the preferred path for record CRUD.',
    servicenow_run_script: 'Run server-side JavaScript on a ServiceNow instance (admin only) for things the Table API cannot do.',
    servicenow_diff_edit: 'Edit a ServiceNow record field with search-and-replace — for surgical script/code changes.',
    iframe_tool: 'Drive the instance UI in an iframe — navigate, click, fill, inspect — for genuine UI work only (sub-agent browser profile).',
    set_chat_title: 'Set the chat title; normally requested by the after-response hook.',
    continue_in_new_chat: 'Hand off to a new chat (title + summary); only during a "Continue in a new chat" handoff.',
    set_tldr: 'Set the TL;DR summary card for the final answer; requested by the after-response hook.',
    set_links: 'Provide relevant links for the answer card; requested by the after-response hook.',
    set_caveat: 'Flag one must-read caveat about the final answer; requested by the after-response hook.',
    set_followups: 'Offer 1-4 follow-up prompts as buttons under the final answer; requested by the after-response hook.',
    cached_content_outline: 'View the structural outline of a large cached tool result.',
    cached_content_search: 'Regex-search inside a large cached tool result.',
    cached_content_read: 'Read a specific path or line range of a large cached tool result.',
    get_skill: 'Read an AI skill body or one of its files before starting related work.',
    manage_skill: 'Create, update, edit, activate, or delete AI skills and their files (live runtime copy).',
    html_widget: 'Render (or version) a custom interactive HTML widget inline in chat when no display template fits.',
    pin_widget: 'Pin, move, or unpin an existing widget on the main or home dashboard.',
    split_view: 'Split the chat screen to show one widget beside the chat for interactive editing (open/replace/close/status).',
    take_screenshot: 'Capture a PNG screenshot of the browser panel, a widget, or an element for visual analysis (browser/extension-dev profiles).',
    screenshot_by_id: 'Retrieve a previously taken screenshot by its ID.',
    get_file: 'Retrieve any stored file by ID — view it (attach) or hand the user a download.',
    display: 'Render structured data with a predefined template: table, chart, code, diff, timeline, cards, checklist, file (download card).',
    update_action_state: 'Maintain the live progress card (state + todo list) for multi-step work.',
    show_action_button: 'Render a one-click skill Action button inline in chat.',
    prompt_user: 'Show a blocking inline form to collect structured user input or confirm a plan.',
    web_fetch: 'Fetch a URL (GET/POST); for HTML pages, fetch and parse via js_eval instead. 403/503/999 = may be bot protection (429 = rate limit, back off): retry with tab_id or read it in a browser tab; 401 = likely not logged in.',
    local_folder: 'List/read/grep/write files in connected folders (Agent Files virtual folder + user folders) — load images for upload or fetch.',
    get_cookie: 'Read browser cookies for a URL (chrome.cookies) so js_eval can do authenticated, cookie-gated fetches (browser/research profiles).',
    workspace: 'Clone, browse, edit, and push GitHub repos — the code-editing workspace.',
    run_js_file: 'Load (source) or run (module/script) a workspace JS file inside the js_eval sandbox; loadFile/runFile inside js_eval.',
    run_tests: 'Run test/*.test.js with test/harness.js in a host-guarded, read-only sandbox (default tags unit/contract/canary); call after editing, before pushing.',
    read_attached_file: 'Read a text file the user attached to this conversation.',
    document: 'Create, read, edit, and manage persistent versioned Smart Documents rendered inline.',
    list_instances: 'List connected ServiceNow instances with status and user info.',
    connect_instance: 'Log in to a ServiceNow instance with user-supplied credentials (never stored).',
    await_handle: 'Block until one sub-agent handle settles and return its snapshot.',
    await_any: 'Wait for the first of several sub-agent handles to settle.',
    await_all: 'Wait for all of several sub-agent handles to settle.',
    spawn_sub_agent: 'Spawn a sub-agent chat on an explicit tier for substantive, heavy, or multi-step delegated work.',
    report_to_parent: 'Sub-agent only: push the distilled result to the parent and park.',
    agent_status: 'Read-only snapshot of sub-agents: progress, saturation, reports, last chat output, approvals.',
    wake_sub_agent: 'Wake a parked sub-agent with follow-up instructions; returns a fresh handle.',
    stop_sub_agent: 'Terminate a sub-agent and cancel its pending work.',
    sleep_self: 'Sub-agent only: park yourself until the parent wakes you.',
    start_chat: 'Open a new chat pre-loaded with a message (auto-send or draft) — for hand-off buttons inside widgets.',
    agent_message: 'Send a message between agents (parent↔sub) without settling the spawn handle.',
    eval_runner: 'Sandboxed grader for the ServiceNow eval skill lifecycle (init, setup, verify, teardown).',
    github_setup: 'Open the GitHub setup popup to connect an account or clone a repo.',
    runtime_inspect: 'Dev-mode only: introspect and drive the AppAgent extension runtime — page state, service worker, and IndexedDB incl. past chat transcripts.',
    chat_history: 'Read-only search/list/read of past chat transcripts (this chat\'s own history via chat_id "current" needs no approval; other chats ask by default).',
    get_tool_schema: 'Fetch full JSON schemas for catalog tools before calling one whose parameters you do not know.'
};
for (var _ti = 0; _ti < TOOLS.length; _ti++) {
    var _tn = TOOLS[_ti].function && TOOLS[_ti].function.name;
    TOOLS[_ti].headless = !!HEADLESS_TOOLS[_tn];
    TOOLS[_ti].short = TOOL_SHORT_DESCRIPTIONS[_tn] || '';
}
function isHeadlessTool(name, args) {
    // local_folder {action:'request'} shows prompt_user + the directory picker → panel.
    if (name === 'local_folder' && args && args.action === 'request') return false;
    // SW fallback re-dispatch (tools/170 lfShouldRouteToPanel): run in the panel.
    if (name === 'local_folder' && args && args._lf_panel_fallback) return false;
    return !!HEADLESS_TOOLS[name];
}

// ─── Deferred tool loading (tools-as-skills) ─────────────────────────────────
// Shared by BOTH getEnabledTools twins (page: ui/140-dropdowns.js, worker:
// worker/025-permissions-helpers.js), the {{TOOL_CATALOG}} renderer
// (core/110-system-prompt.js) and the get_tool_schema meta-tool. This file
// is loaded in both bundles (core tier + WORKER_SHARED_FILES) — the split
// is implemented HERE ONLY; never fork it into the twins.
//
// CORE_TOOL_NAMES = tools whose full schemas are always declared in the
// request when deferred mode is ON: js_eval, the deferred-mode bootstrap
// pair (get_tool_schema, get_skill), the after-response hook tools
// (set_tldr, set_chat_title), progress (update_action_state), and the
// orchestrator loop (spawn_sub_agent, await_handle; + report_to_parent on
// the sub-agent side — parent chats filter it out of the enabled list
// anyway). EVERYTHING else — including active-skill tools — is deferred:
// cataloged by name + one-liner, schema fetched on demand via
// get_tool_schema, then called natively (dispatch in
// tools/020-tool-execution.js routes by name, not by the declared array).
// NOTE: this file ships in BOTH the page and SW bundles (WORKER_SHARED_FILES).
var CORE_TOOL_NAMES = {
    js_eval: true,
    get_tool_schema: true,
    get_skill: true,
    set_tldr: true,
    set_chat_title: true,
    continue_in_new_chat: true,
    update_action_state: true,
    spawn_sub_agent: true,
    await_handle: true,
    report_to_parent: true
};

function isDeferredToolName(name) {
    return !CORE_TOOL_NAMES[name];
}

// Split an (already permission/hook/dev-mode/roster-filtered) tool list
// into { core, deferred }, PRESERVING input order — determinism matters
// for prompt-cache byte-stability across turns.
function getDeferredSplit(allTools) {
    var core = [], deferred = [];
    for (var i = 0; i < allTools.length; i++) {
        var t = allTools[i];
        var n = t && t.function && t.function.name;
        if (n && CORE_TOOL_NAMES[n]) core.push(t); else deferred.push(t);
    }
    return { core: core, deferred: deferred };
}

// Strip non-wire fields before entries are serialized into a request.
// `short` is ALWAYS stripped (new field — must never ship). `headless` is
// stripped only in deferred mode: the legacy (flag OFF) request must stay
// BYTE-IDENTICAL to today's wire shape, and today's requests already ship
// the stamped `headless` key. Shallow copies — the TOOLS source objects
// are never mutated.
//
// Flag OFF also excludes get_tool_schema from the DECLARED array — the
// meta-tool is a new TOOLS entry, so shipping it would make the flag-OFF
// request differ from the pre-upgrade wire shape (43 tools instead of 42,
// and the Anthropic cache_control tail landing on a new last entry). The
// IMPLEMENTATION stays callable regardless (executor routes by name;
// js_eval executeTool falls through the same dispatch). Gate lives HERE
// ONLY — both getEnabledTools twins call this; never fork it into them.
function prepareToolsForRequest(allTools, deferredActive) {
    if (!deferredActive) {
        allTools = allTools.filter(function(t) {
            return !(t && t.function && t.function.name === 'get_tool_schema');
        });
    }
    return allTools.map(function(t) {
        var copy = Object.assign({}, t);
        delete copy.short;
        if (deferredActive) delete copy.headless;
        return copy;
    });
}

// One-liner for a tool: curated map first (survives prepareToolsForRequest
// stripping), then a stamped/skill-def `short`, then the first sentence of
// the full description.
function getToolShortDescription(tool) {
    var fn = tool && tool.function;
    var name = fn && fn.name;
    if (name && TOOL_SHORT_DESCRIPTIONS[name]) return TOOL_SHORT_DESCRIPTIONS[name];
    if (tool && tool.short) return tool.short;
    if (fn && fn.short) return fn.short;
    var desc = (fn && fn.description) || '';
    var m = desc.match(/^[\s\S]*?[.!?](?=\s|$)/);
    var s = (m ? m[0] : desc).replace(/\s+/g, ' ').trim();
    if (s.length > 200) s = s.slice(0, 197) + '...';
    return s;
}

// Render the {{TOOL_CATALOG}} block from a DEFERRED tool list. Returns ''
// for an empty list. The heading doubles as the dedupe marker for the
// custom-system-prompt auto-append (_maybeAppendToolCatalog in
// core/110-system-prompt.js) — keep them in sync.
var TOOL_CATALOG_HEADING = 'ADDITIONAL AVAILABLE TOOLS (deferred schemas):';
function buildToolCatalog(tools) {
    if (!tools || tools.length === 0) return '';
    var lines = [];
    for (var i = 0; i < tools.length; i++) {
        var t = tools[i];
        var n = t && t.function && t.function.name;
        if (!n) continue;
        lines.push('- ' + n + ' — ' + getToolShortDescription(t));
    }
    if (lines.length === 0) return '';
    return TOOL_CATALOG_HEADING + '\n'
        + 'The tools below exist and are callable, but their schemas are not loaded into this request. '
        + 'Before calling any tool below whose parameters you do not already know, call get_tool_schema '
        + 'with its name(s) — the full schema arrives in the tool_result and stays in the conversation '
        + 'history for the rest of the chat (nothing is loaded or registered). Then call the tool '
        + 'directly, exactly like a declared tool. Once the schema is fetched (or when you already '
        + 'know the parameters), call these tools natively as top-level tool calls, exactly like '
        + 'any other tool.\n'
        + lines.join('\n');
}

// Shared catalog renderer for the system prompt. Empty string when the
// deferred flag is OFF (so the {{TOOL_CATALOG}} placeholder renders to
// nothing) or when nothing is deferred. Uses the SAME filtered list as the
// request build — the getEnabledTools twin of the current realm, with
// includeDeferred so the split happens here — which means permission/
// hook/dev-mode disabled tools appear in neither the slim array nor the
// catalog, and sub-agent rosters scope the catalog too.
function getToolCatalogForPrompt(chatId) {
    try {
        if (typeof isDeferredToolsActive !== 'function' || !isDeferredToolsActive()) return '';
        if (typeof getEnabledTools !== 'function') return '';
        var all = getEnabledTools(chatId, { includeDeferred: true });
        return buildToolCatalog(getDeferredSplit(all).deferred);
    } catch (e) {
        // A silent '' here would make every deferred tool undiscoverable
        // with no trace — always leave a breadcrumb.
        console.warn('[deferred-tools] catalog render failed', e);
        return '';
    }
}

// get_tool_schema implementation (dispatch arm in
// tools/020-tool-execution.js; headless — runs SW-local). Read-only
// metadata: returns the full JSON schema + description for cataloged
// tools. Only exposes tools that pass the same permission/enabled filters
// as the request build — a disabled tool is absent from the catalog AND
// from here.
function executeGetToolSchema(args, options) {
    var names = args && (args.names !== undefined && args.names !== null ? args.names : args.name);
    if (typeof names === 'string') names = [names];
    if (!Array.isArray(names) || names.length === 0) {
        return { success: false, error: 'Provide `names`: an array of tool names from the tool catalog (a single name string is also accepted).' };
    }
    var chatId = (options && options.chatId)
        || (typeof activeStreamingChatId !== 'undefined' ? activeStreamingChatId : null)
        || (typeof currentChatId !== 'undefined' ? currentChatId : null);
    // FAIL CLOSED: resolve against the chat's enabled/filtered list only.
    // Never fall back to the raw TOOLS array — that would expose schema
    // text of permission-disabled or roster-excluded tools.
    if (typeof getEnabledTools !== 'function') {
        return { success: false, error: 'Could not resolve enabled tools: getEnabledTools is unavailable in this context.' };
    }
    var enabled;
    try {
        enabled = getEnabledTools(chatId, { includeDeferred: true });
    } catch (e) {
        return { success: false, error: 'Could not resolve enabled tools: ' + (e && e.message ? e.message : String(e)) };
    }
    var byName = {};
    for (var i = 0; i < enabled.length; i++) {
        var t = enabled[i];
        if (t && t.function && t.function.name) byName[t.function.name] = t;
    }
    var schemas = [];
    var errors = [];
    for (var j = 0; j < names.length; j++) {
        var n = names[j];
        if (typeof n !== 'string' || !n) { errors.push('Invalid name at index ' + j + '.'); continue; }
        var hit = byName[n];
        if (hit) {
            schemas.push({
                name: n,
                description: (hit.function && hit.function.description) || '',
                parameters: (hit.function && hit.function.parameters) || { type: 'object', properties: {} }
            });
        } else {
            var lower = n.toLowerCase();
            var close = Object.keys(byName).filter(function(k) {
                var kl = k.toLowerCase();
                return kl.indexOf(lower) !== -1 || lower.indexOf(kl) !== -1;
            });
            errors.push('Unknown or unavailable tool "' + n + '".'
                + (close.length ? ' Close matches: ' + close.join(', ') + '.' : '')
                + ' Check the tool catalog in the system prompt for the available tools.');
        }
    }
    var result = { success: errors.length === 0, schemas: schemas };
    if (errors.length > 0) result.error = errors.join(' ');
    if (schemas.length > 0) {
        result.note = 'These schemas are now part of the conversation history — call the tool(s) natively as top-level tool calls with these parameters. No loading or registration step is needed. If a native call fails validation, fix the arguments and retry natively.';
    }
    return result;
}

// Lightweight argument validation for NATIVE calls to deferred tools
// (required params present + primitive type check). Returns null when OK,
// else { error, schema } — the executeTool caller returns the FULL schema
// in the failure so the model self-corrects from the tool_result without a
// get_tool_schema round-trip. Deliberately shallow: no nested/enum/format
// checks — the executor + provider remain the real validators.
// LENIENT COERCION: some providers/harnesses stringify scalar args (e.g.
// start_line: "200"). On a type mismatch we first try to coerce the string
// to the declared type and MUTATE the args object in place so downstream
// execution receives the proper type — only impossible coercions error.
// `options.chatId` (optional) pins the enabled-tools resolution to the
// caller's chat — preferred over the global fallback, which can point at a
// different chat when several agents run concurrently.
function validateArgsAgainstToolSchema(name, args, options) {
    try {
        // FAIL CLOSED: resolve the definition ONLY from the same enabled/
        // filtered list executeGetToolSchema uses — never raw TOOLS or the
        // skillTools registry, which would echo schema text of permission-
        // disabled / roster-excluded tools into the validation error
        // payload. If the enabled list can't be resolved, skip validation
        // (return null) and let normal dispatch continue.
        if (typeof getEnabledTools !== 'function') return null;
        var chatId = (options && options.chatId)
            || (typeof activeStreamingChatId !== 'undefined' ? activeStreamingChatId : null)
            || (typeof currentChatId !== 'undefined' ? currentChatId : null);
        var enabled = getEnabledTools(chatId, { includeDeferred: true });
        var def = null;
        for (var i = 0; i < enabled.length; i++) {
            var t = enabled[i];
            if (t && t.function && t.function.name === name) { def = t.function; break; }
        }
        if (!def || !def.parameters || typeof def.parameters !== 'object') return null;
        var params = def.parameters;
        var a = (args && typeof args === 'object') ? args : {};
        var problems = [];
        var required = Array.isArray(params.required) ? params.required : [];
        for (var r = 0; r < required.length; r++) {
            if (a[required[r]] === undefined || a[required[r]] === null) {
                problems.push('Missing required parameter "' + required[r] + '".');
            }
        }
        var props = (params.properties && typeof params.properties === 'object') ? params.properties : {};
        Object.keys(a).forEach(function(k) {
            var p = props[k];
            if (!p || !p.type || typeof p.type !== 'string') return;
            var v = a[k];
            if (v === undefined || v === null) return;
            var actual = Array.isArray(v) ? 'array' : typeof v;
            var expected = (p.type === 'integer') ? 'number' : p.type;
            if (expected === 'array' || expected === 'object' || expected === 'string'
                || expected === 'number' || expected === 'boolean') {
                if (actual !== expected) {
                    // Try lenient coercion of stringified values before failing.
                    // Successful coercions write back into `a` (=== args) so
                    // the executor sees the properly typed value.
                    if (actual === 'string') {
                        var s = v.trim();
                        if (expected === 'number' && s !== '') {
                            var num = Number(s);
                            if (isFinite(num) && (p.type !== 'integer' || num % 1 === 0)) {
                                a[k] = num;
                                return;
                            }
                        } else if (expected === 'boolean') {
                            var lc = s.toLowerCase();
                            if (lc === 'true' || lc === 'false') {
                                a[k] = (lc === 'true');
                                return;
                            }
                        } else if (expected === 'array' || expected === 'object') {
                            try {
                                var parsed = JSON.parse(s);
                                var parsedActual = Array.isArray(parsed)
                                    ? 'array'
                                    : (parsed !== null ? typeof parsed : 'null');
                                if (parsedActual === expected) {
                                    a[k] = parsed;
                                    return;
                                }
                            } catch (coerceErr) { /* fall through to error */ }
                        }
                    }
                    problems.push('Parameter "' + k + '" should be ' + p.type + ' but got ' + actual + '.');
                }
            }
        });
        if (problems.length === 0) return null;
        return {
            error: problems.join(' '),
            schema: {
                name: name,
                description: def.description || '',
                parameters: params
            }
        };
    } catch (e) {
        return null;
    }
}
