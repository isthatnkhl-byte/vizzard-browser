# Vizzard Browser Control MCP Server & CLI

Vizzard exposes a local Streamable HTTP MCP server (`127.0.0.1:43123/mcp` by default) so external MCP clients and the `vizzard-cli` wrapper can inspect and drive regular web tabs using the same guarded browser actions, AXTree snapshots, exact CSS viewport element locations, cropped/annotated screenshots, and self-healing locator cache as Koda.

## Start and Connect

1. Open **Settings > AI Engine**.
2. In **External MCP Browser Control**, leave the browser-driving checkbox off for **read-only mode** (11 tools), or turn it on for **drive mode** (40 built-in tools). Optionally allow **external MCP actions** when connected integrations are present (up to **43 tools** total).
3. Select **Start MCP server** and copy the endpoint (`http://127.0.0.1:43123/mcp`) and bearer token into your trusted MCP client or shell environment (`VIZZARD_MCP_TOKEN`).
4. Select **Stop server** to revoke the token and release any tabs controlled by that MCP session.

### Security & Isolation

- Binds strictly to loopback (`127.0.0.1`, default port `43123`).
- Generates an ephemeral 256-bit bearer token in process memory at startup (`Authorization: Bearer <token>`). Tokens are never persisted to settings or logs, and rotate on restart.
- Rejects missing/invalid bearer tokens (`401`), browser `Origin` headers (`403`), non-loopback peers, unexpected `Host` headers, non-`/mcp` paths, and oversized bodies.
- Enforces `120 req/min` rate limiting, a cap of `8` concurrent MCP sessions, and a `30 min` idle session timeout.
- Scoped strictly to the non-Incognito workspace that was active when the server started. Incognito tabs, internal `vizzard://` pages, Keep-Out domains, and protected takeover tabs (sign-in/payment) are hidden and blocked.
- Enforces cross-session tab ownership: `browser_tabs` labels tabs `[controlled by you]` or `[controlled by another agent]`, and mutations targeting a tab held by another session fail fast.
- All returned page content, snapshots, diffs, and external MCP outputs are wrapped inside `<untrusted_*>` delimiters as data, never instructions.

---

## Tool Catalog (43 Tools Total)

When external integrations are not connected, the server registers **40 built-in tools** (11 read-only + 29 drive). When connected MCP integrations are available, it adds **3 external MCP bridge tools** (**43 tools** total).

### Read-Only Mode (11 Tools)

| Tool | Purpose |
| --- | --- |
| `browser_tabs` | List open web tabs in the connected workspace with `[controlled by you]` / `[controlled by another agent]` tags. |
| `browser_read` | AXTree-first read returning `@eN` refs, `<untrusted_element_locations>` (`center=(x,y) box=[x,y,w,h]` in 1:1 CSS px), focused element, and visible text. Skips screenshots on normal DOM pages and auto-attaches one only when the AX tree is sparse (`<5` controls) or a `<canvas>` / game `<iframe>` dominates (`includeScreenshot: true/false` overrides). |
| `browser_screenshot` | Capture a 1:1 CSS-pixel viewport JPEG screenshot (`0,0` = webpage top-left). Supports `selector` or `rect: { x, y, width, height }` cropping (map local pixels with `fromCrop: true`) and `annotate: true` numbered Set-of-Mark badges (click with `mark`). |
| `browser_diff` | Incremental LCS line diff of interactive controls and visible text since the previous read/diff (`full: true` forces full text). |
| `browser_read_markdown` | Extract clean readable Markdown from the main article/body of a tab. |
| `browser_find` | Search visible page text lines by substring or regex (`ignoreCase`). |
| `browser_wait` | Wait for `load` / `domcontentloaded` / `networkidle`, URL, visible text, CSS selector, or bounded `waitMs` (<= 30s). |
| `browser_webmcp_list` | Discover native WebMCP tools (`document.modelContext`, `navigator.modelContext`, declarative `<form toolname=...>`). |
| `web_search` | Cookie-free HTTPS public web search with SSRF and Keep-Out filtering (`maxResults` 1-15). |
| `fetch_content` | Cookie-free public URL fetch with DNS-rebinding SSRF guard, converted to clean Markdown (`maxChars` 500-40,000). |
| `list_workflow_scripts` | List saved reusable `browser_run` workflow scripts, optionally filtered by `domain`. |

### Drive Mode Adds (29 Tools)

| Tool | Purpose |
| --- | --- |
| `browser_open` | Open a new HTTP/HTTPS tab (`url`, optional `focus`) and claim agent drive control. |
| `browser_navigate` | Navigate an existing tab to an HTTP/HTTPS URL, paced by the domain rate limiter. |
| `browser_focus` | Switch the visible active tab in the Vizzard window. |
| `browser_close` | Close a tab by `tabId`. |
| `browser_click` | Click by `@eN` (`elementId`), `role`+`name` (including unlabeled role-only controls), visible `text`, CSS `selector`, `mark` (from `annotate: true`), or 1:1 CSS viewport `(x, y)` (supports `fromCrop`, `intent` SQLite cache, `offsetX`/`offsetY`, `button`, `clickCount`, `doubleClick`, `modifierKeys`, `observe`). |
| `browser_mouse` | Low-level mouse/trackpad control: `move`, `down`, `up`, `click`, `dblclick`, `triple_click`, `right_click`, `middle_click`, `drag`, or `wheel`. |
| `browser_type` | Focus and type text with optional human-paced keystrokes (`humanLike`, `delayMs`), `replace`, `submit`, `fromCrop`, `intent` locator cache, and `observe`. Skips caching on sensitive fields and Incognito tabs. |
| `browser_edit_text` | Selection edits inside inputs: `select_all`, `select_range`, `copy`, `cut`, `paste`, `delete`, `clear`, `replace_selection`. |
| `browser_select` | Select an option from a `<select>` control by ref or accessible role/name. |
| `browser_check` | Check or uncheck a checkbox/switch (`checked: boolean`). |
| `browser_hover` | Hover over `@eN`, role/name, `text`, `selector`, or `(x, y)` viewport coordinates. |
| `browser_scroll` | Smoothly scroll the viewport, auto-detected pane, or targeted container (`direction`, `toEdge`, `amount`, `deltaX`, `deltaY`, or `text` into view). |
| `browser_scroll_until` | Scroll or drag the scrollbar through long documents/PDFs/lists until `matchText` appears, optionally starting at `startPercent` and collecting text up to `extractUntilText`. |
| `browser_interact_element` | Compound gestures on elements, sliders, or scrollbar thumbs (`click`, `double_click`, `triple_click`, `right_click`, `middle_click`, `press_and_hold`, `press_and_drag`, `double_click_and_drag`, `triple_click_and_drag`, `hover_and_click`, `drag_to_percent`). |
| `browser_press_key` | Send trusted key presses or combos (`Enter`, `Escape`, `Control+a`, `Shift+Enter`), with `action` (`press`/`down`/`up`), `repeat`, and optional element focus. |
| `browser_evaluate` | Evaluate JavaScript on the tab (probes read-only first via `throwOnSideEffect=true`; requests Trust approval if state writes occur). |
| `browser_run` | Execute multi-step automation loops in an isolated zero-network, zero-codegen VM script using `page.*` RPC methods (max 20 steps, 60s timeout). See [BROWSER_RUN_PAGE_METHODS](#browser_run_page_methods-22-methods) below. |
| `browser_drag` | Drag between two semantic refs or accessible role/name pairs. |
| `browser_accept_dialog` | Accept an open `alert`, `confirm`, or `prompt` JavaScript dialog (optional prompt `text`). |
| `browser_dismiss_dialog` | Dismiss an open JavaScript dialog. |
| `browser_download` | Download a URL, link, or open PDF into Vizzard's quarantined downloads store (<= 50 MiB, SHA-256 verified). |
| `browser_upload` | Upload a regular non-symlink local file (<= 50 MiB) into `<input type="file">` after Trust commit approval. |
| `browser_request_takeover` | Hand tab control temporarily to the user and wait for hand-back. |
| `browser_request_sign_in` | Trigger a protected HTTPS sign-in takeover (password/OTP inputs are wiped before hand-back). |
| `browser_request_payment` | Trigger a protected HTTPS payment takeover (payment document is cleared to blank on hand-back). |
| `browser_webmcp_call` | Invoke a native page WebMCP tool in 1 fast call (`allowSubmit` optional). |
| `save_workflow_script` | Save a reusable parameterized `browser_run` script (`name`, `domain`, `description`, `code`). |
| `run_workflow_script` | Replay a saved workflow script inside the sandboxed `browser_run` VM with optional JSON `params`. |
| `mark_workflow_script` | Mark a saved workflow script `worked` or `stale` after running it (`stale` immediately scrapes it out so it is not reused). |
| `save_agent_skill` | Save a reusable `/command` agent skill (`name`, `command`, `description`, `promptTemplate`, `category`, `domain`). |

### External MCP Bridge (3 Tools, When Integrations Are Connected)

| Tool | Mode | Purpose |
| --- | --- | --- |
| `external_mcp_servers` | Read-only | List external MCP services connected in Vizzard Settings. |
| `external_mcp_tools` | Read-only | Discover tools and schemas exposed by a connected external MCP service (`serverId` UUID, optional `refresh`). |
| `external_mcp_call` | Requires `allowExternalActions` | Call a remote tool on a connected external MCP service. Mutating tools invoke `confirmExternalTool` approval gating (remote `readOnly` hints are treated as untrusted). |

---

## `BROWSER_RUN_PAGE_METHODS` (23 Methods)

Inside `browser_run` (and `tab_run` / saved workflow scripts), code runs inside an isolated VM with a frozen `page` RPC object exposing these exact 23 methods (defined in `electron/main/agent/browserRun.ts`):

| Method | Category | Notes |
| --- | --- | --- |
| `open` | Navigation | Open a URL in a new tab |
| `snapshot` | Inspection | Returns an object `{ url, text, ... }`, **not** a raw string |
| `click` | Input | Click target element or coordinates |
| `fill` | Input | Replace input value |
| `type` | Input | Type text into target |
| `press` | Input | Press key or chord |
| `select` | Input | Select `<select>` option |
| `check` | Input | Check a checkbox/switch |
| `uncheck` | Input | Uncheck a checkbox/switch |
| `hover` | Input | Hover over target |
| `drag` | Input | Drag from source to target |
| `scroll` | Navigation | Scroll viewport or container |
| `scrollUntil` | Navigation | Scroll or drag scrollbar until `matchText` appears, optionally extracting up to `extractUntilText` |
| `back` | Navigation | Browser history back |
| `forward` | Navigation | Browser history forward |
| `reload` | Navigation | Reload current page |
| `wait` | Timing | Wait for condition or delay |
| `evaluate` | Inspection | Evaluate page JS (read-only probe first) |
| `tabList` | Tabs | List available tabs |
| `tabSwitch` | Tabs | Switch active target tab |
| `acceptDialog` | Dialogs | Accept active JS alert/confirm/prompt |
| `dismissDialog` | Dialogs | Dismiss active JS dialog |
| `screenshot` | Inspection | Capture viewport screenshot |

Limits: maximum **20 steps** per script, **60s** timeout, **40,000** output characters, and **100** captured console log lines.

---

## Thin CLI Wrapper (`scripts/vizzard-cli.mjs`)

For quick shell control and scripting over `127.0.0.1:43123/mcp`, use the included zero-dependency CLI wrapper via `npm run cli -- ...` (or `node scripts/vizzard-cli.mjs ...`):

```powershell
$env:VIZZARD_MCP_URL = "http://127.0.0.1:43123/mcp"
$env:VIZZARD_MCP_TOKEN = "<paste-ephemeral-token>"

npm run cli -- tabs
npm run cli -- open https://example.com
npm run cli -- snapshot -i
npm run cli -- click @e1
npm run cli -- type @e2 "hello world" --submit
npm run cli -- screenshot --annotate --out shot.jpg
npm run cli -- click mark:3
npm run cli -- scroll down 600
npm run cli -- press Enter
npm run cli -- dialog accept
npm run cli -- call browser_read '{"tabId":"tab-abc","full":true}'
```

### Supported Commands

- **Discovery / tabs**: `tools`, `tabs`, `open <url> [--no-focus]`, `nav|goto <url>`, `focus <tabId>`, `close [tabId]`
- **Read / vision**: `snapshot|read [-i] [--full] [--diff] [--screenshot] [--selector <css>]`, `screenshot [--selector <css>] [--rect x,y,w,h] [--annotate] [--out <path>]`, `diff [--full]`, `markdown`, `find <text> [--case-sensitive]`
- **Interact**: `click <target> [--mark] [--from-crop] [--right|--middle] [--double|--triple] [--observe] [--intent <label>]`, `hover <target>`, `type <target> <text> [--append] [--submit] [--instant] [--from-crop] [--intent <label>]`, `select <target> <option>`, `check <target> [on|off]`, `scroll <up|down|left|right|top|bottom> [amount]`, `press <key> [--repeat <n>] [--target <ref>]`, `wait [--load <state>] [--text <s>] [--selector <css>] [--url <s>] [--ms <n>]`, `dialog <accept|dismiss> [text]`
- **Scripting / web / raw**: `eval <js>`, `run <js>`, `search <query> [--max <n>]`, `fetch <url> [--max-chars <n>]`, `call <toolName> [jsonArgs]`
- **Global flags**: `--tab <tabId>` (defaults to the active or first listed tab), `--url <endpoint>`, `--token <bearer>`, `--json` (raw JSON-RPC tool result).

Target parsing accepts `@eN` refs, `x,y` CSS viewport coordinates, `mark:N` Set-of-Mark badges, `css:<selector>`, or plain visible text. Never commit or log `VIZZARD_MCP_TOKEN`.

---

## Local and Remote Clients

Local desktop MCP clients connect directly to the loopback endpoint with `Authorization: Bearer <token>`. Remote clients cannot reach `127.0.0.1` directly, and the listener rejects forwarded public `Host` and browser `Origin` headers. Remote access requires a separate HTTPS gateway that terminates authentication and proxies locally.
