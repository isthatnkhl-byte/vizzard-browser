#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_MCP_URL = "http://127.0.0.1:43123/mcp";
const MCP_PROTOCOL_VERSION = "2025-03-26";

export function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }
    if (token === "-i") {
      flags.interactive = true;
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
        continue;
      }
      const key = token.slice(2);
      const takesValue = [
        "url",
        "token",
        "tab",
        "selector",
        "rect",
        "out",
        "intent",
        "repeat",
        "target",
        "load",
        "text",
        "ms",
        "max",
        "max-chars",
      ].includes(key);
      if (takesValue && i + 1 < argv.length) {
        flags[key] = argv[i + 1];
        i += 1;
      } else {
        flags[key] = true;
      }
      continue;
    }
    positionals.push(token);
  }
  return { positionals, flags };
}

export function resolveTarget(rawTarget, mode = "click") {
  const target = String(rawTarget ?? "").trim();
  if (!target) {
    throw new Error("Target is required (e.g. @e1, 120,340, mark:3, css:.btn, or visible text).");
  }
  if (/^@e\d+$/i.test(target)) {
    return { elementId: target.toLowerCase() };
  }
  const markMatch = /^mark:(\d+)$/i.exec(target);
  if (markMatch) {
    return { mark: Number(markMatch[1]) };
  }
  const coordMatch = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(target);
  if (coordMatch) {
    return { x: Number(coordMatch[1]), y: Number(coordMatch[2]) };
  }
  if (/^css:/i.test(target)) {
    return { selector: target.slice(4).trim() };
  }
  return mode === "type" ? { textTarget: target } : { text: target };
}

export function extractInteractiveSnapshot(rawText) {
  const text = String(rawText ?? "");
  const lines = text.split(/\r?\n/);
  const kept = [];
  let inLocations = false;
  let inElements = false;
  for (const line of lines) {
    if (/^(URL|Title|Viewport|Focused|Interactive elements|Page changed|No change)/i.test(line)) {
      kept.push(line);
      inElements = /^Interactive elements/i.test(line);
      continue;
    }
    if (line.includes("<untrusted_element_locations>")) {
      kept.push(line);
      inLocations = !line.includes("</untrusted_element_locations>");
      continue;
    }
    if (inLocations) {
      kept.push(line);
      if (line.includes("</untrusted_element_locations>")) inLocations = false;
      continue;
    }
    if (line.includes("<untrusted_screenshot_marks>") || line.includes("</untrusted_screenshot_marks>")) {
      kept.push(line);
      continue;
    }
    if (inElements) {
      if (/^\s*(?:[-*]\s*)?@e\d+\b/.test(line) || /^\s+\S/.test(line) || /^\[/.test(line.trim())) {
        kept.push(line);
        continue;
      }
      inElements = false;
    }
    if (/\@e\d+\b/.test(line) || /^\[Crop offset:/i.test(line) || /^\[Dialog /i.test(line)) {
      kept.push(line);
    }
  }
  return kept.length > 0 ? kept.join("\n") : text;
}

export function parseMcpHttpResponse(contentType, bodyText) {
  const trimmed = String(bodyText ?? "").trim();
  if (!trimmed) return null;
  if (contentType.includes("text/event-stream") || /^event:|^data:/m.test(trimmed)) {
    const events = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        try {
          events.push(JSON.parse(data));
        } catch {
          // Ignore non-JSON SSE heartbeat lines
        }
      }
    }
    return events.at(-1) ?? null;
  }
  return JSON.parse(trimmed);
}

export function parseRectFlag(rawRect) {
  const parts = String(rawRect ?? "")
    .split(",")
    .map((p) => Number(p.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n)) || parts[2] <= 0 || parts[3] <= 0) {
    throw new Error("--rect must be x,y,width,height with positive width and height.");
  }
  return { x: parts[0], y: parts[1], width: parts[2], height: parts[3] };
}

export function pickTabIdFromTabsOutput(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const active = lines.find((line) => /^\d+\.\s+\*\s+\[([^\]]+)\]/.test(line));
  if (active) return /^\d+\.\s+\*\s+\[([^\]]+)\]/.exec(active)[1];
  const first = lines.find((line) => /^\d+\.\s+(?:\*\s+)?\[([^\]]+)\]/.test(line));
  return first ? /^\d+\.\s+(?:\*\s+)?\[([^\]]+)\]/.exec(first)[1] : null;
}

export function createMcpClient({ endpoint, token, fetchImpl = fetch }) {
  let sessionId = null;
  let seq = 0;

  async function rpc(method, params, isNotification = false) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    };
    if (sessionId) headers["Mcp-Session-Id"] = sessionId;

    const payload = isNotification
      ? { jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }
      : { jsonrpc: "2.0", id: (seq += 1), method, ...(params !== undefined ? { params } : {}) };

    const res = await fetchImpl(endpoint, {
      method: "POST",
      redirect: "error",
      headers,
      body: JSON.stringify(payload),
    });
    const nextSessionId = res.headers.get("mcp-session-id");
    if (nextSessionId) sessionId = nextSessionId;

    if (res.status === 202 || isNotification) return null;
    const raw = await res.text();
    if (!res.ok) {
      throw new Error(`MCP HTTP ${res.status}: ${raw.slice(0, 300) || res.statusText}`);
    }
    const contentType = res.headers.get("content-type") ?? "";
    const parsed = parseMcpHttpResponse(contentType, raw);
    if (!parsed) return null;
    if (parsed.error) {
      throw new Error(`MCP error ${parsed.error.code ?? ""}: ${parsed.error.message ?? JSON.stringify(parsed.error)}`);
    }
    return parsed.result ?? null;
  }

  return {
    async connect() {
      await rpc("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "vizzard-cli", version: "1.0.0" },
      });
      await rpc("notifications/initialized", undefined, true).catch(() => {});
    },
    async listTools() {
      const result = await rpc("tools/list", {});
      return Array.isArray(result?.tools) ? result.tools : [];
    },
    async callTool(name, args = {}) {
      return rpc("tools/call", { name, arguments: args });
    },
    async close() {
      if (!sessionId) return;
      await fetchImpl(endpoint, {
        method: "DELETE",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${token}`,
          "Mcp-Session-Id": sessionId,
        },
      }).catch(() => {});
      sessionId = null;
    },
  };
}

function getUsageText() {
  return [
    "Vizzard CLI (Streamable HTTP MCP client)",
    "",
    "Environment:",
    "  VIZZARD_MCP_URL    Endpoint URL (default: http://127.0.0.1:43123/mcp)",
    "  VIZZARD_MCP_TOKEN  Ephemeral bearer token from Settings > AI Engine",
    "",
    "Commands:",
    "  tools                                   List exposed MCP tools",
    "  tabs                                    List open tabs",
    "  open <url> [--no-focus]                 Open a new tab",
    "  nav|goto <url> [--tab <id>]             Navigate tab to URL",
    "  focus <tabId>                           Focus tab",
    "  close [tabId]                           Close tab",
    "  snapshot|read [-i] [--full] [--diff] [--screenshot] [--selector <css>]",
    "  screenshot [--selector <css>] [--rect x,y,w,h] [--annotate] [--out <file>]",
    "  diff [--full]                           Incremental DOM diff",
    "  markdown                                Read page as Markdown",
    "  find <text> [--case-sensitive]          Find visible text",
    "  click <target> [--mark] [--from-crop] [--right|--middle] [--double|--triple] [--observe] [--intent <label>]",
    "  hover <target>                          Hover target",
    "  type <target> <text> [--append] [--submit] [--instant] [--from-crop] [--intent <label>]",
    "  select <target> <option>                Select dropdown option",
    "  check <target> [on|off|true|false]      Toggle checkbox/switch",
    "  scroll <up|down|left|right|top|bottom> [amount]",
    "  press <key> [--repeat <n>] [--target <ref>]",
    "  wait [--load <state>] [--text <s>] [--selector <css>] [--url <s>] [--ms <n>]",
    "  eval <js>                               Evaluate JS (read-only probe first)",
    "  run <js>                                Run sandboxed browser_run script",
    "  dialog <accept|dismiss> [text]          Handle JS alert/confirm/prompt",
    "  search <query> [--max <n>]              Public web search",
    "  fetch <url> [--max-chars <n>]           Fetch public URL as Markdown",
    "  call <toolName> [jsonArgs]              Call any MCP tool directly",
    "",
    "Targets: @e1 (semantic ref), 120,340 (CSS viewport px), mark:3 (Set-of-Mark), css:<selector>, or visible text.",
    "Global flags: --tab <id>  --url <endpoint>  --token <bearer>  --json",
  ].join("\n");
}

function getTextFromResult(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  return content
    .filter((item) => item?.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n");
}

export async function runCli(argv, deps = {}) {
  const stdout = deps.stdout ?? ((line) => process.stdout.write(`${line}\n`));
  const stderr = deps.stderr ?? ((line) => process.stderr.write(`${line}\n`));
  const env = deps.env ?? process.env;
  const { positionals, flags } = parseCliArgs(argv);
  const cmd = (positionals[0] ?? "").toLowerCase();

  if (!cmd || cmd === "help" || flags.help) {
    stdout(getUsageText());
    return 0;
  }

  const endpoint = String(flags.url || env.VIZZARD_MCP_URL || DEFAULT_MCP_URL).trim();
  try {
    const parsedEp = new URL(endpoint);
    const epHost = parsedEp.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const isLoopback = epHost === "127.0.0.1" || epHost === "localhost" || epHost === "::1";
    if (parsedEp.protocol === "http:" && !isLoopback) {
      stderr("Refusing to send bearer token over plaintext http:// to a non-loopback endpoint.");
      return 1;
    }
    if (parsedEp.protocol !== "http:" && parsedEp.protocol !== "https:") {
      stderr(`Unsupported endpoint protocol: ${parsedEp.protocol}`);
      return 1;
    }
  } catch {
    stderr("Invalid MCP endpoint URL.");
    return 1;
  }
  const token = String(flags.token || env.VIZZARD_MCP_TOKEN || "").trim();
  if (!token) {
    stderr("Missing bearer token. Set VIZZARD_MCP_TOKEN or pass --token.");
    return 1;
  }

  const client = createMcpClient({ endpoint, token, fetchImpl: deps.fetchImpl ?? fetch });
  try {
    await client.connect();
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }

  async function resolveTabId(explicitTabId) {
    if (explicitTabId && typeof explicitTabId === "string") return explicitTabId;
    if (typeof flags.tab === "string" && flags.tab.trim()) return flags.tab.trim();
    const tabsRes = await client.callTool("browser_tabs", {});
    const tabId = pickTabIdFromTabsOutput(getTextFromResult(tabsRes));
    if (!tabId) {
      throw new Error("No open web tabs found. Open one first with: vizzard-cli open <url>");
    }
    return tabId;
  }

  try {
    if (cmd === "tools") {
      const tools = await client.listTools();
      if (flags.json) {
        stdout(JSON.stringify(tools, null, 2));
      } else {
        stdout(`${tools.length} tool(s):`);
        for (const tool of tools) {
          stdout(`- ${tool.name}: ${(tool.description ?? "").split("\n")[0].slice(0, 110)}`);
        }
      }
      return 0;
    }

    let toolName;
    let args = {};
    let postProcess = null;

    switch (cmd) {
      case "tabs":
        toolName = "browser_tabs";
        break;
      case "open":
        if (!positionals[1]) throw new Error("Usage: open <url> [--no-focus]");
        toolName = "browser_open";
        args = { url: positionals[1], ...(flags["no-focus"] ? { focus: false } : {}) };
        break;
      case "nav":
      case "navigate":
      case "goto":
        if (!positionals[1]) throw new Error("Usage: nav <url> [--tab <id>]");
        toolName = "browser_navigate";
        args = { tabId: await resolveTabId(), url: positionals[1] };
        break;
      case "focus":
        toolName = "browser_focus";
        args = { tabId: await resolveTabId(positionals[1]) };
        break;
      case "close":
        toolName = "browser_close";
        args = { tabId: await resolveTabId(positionals[1]) };
        break;
      case "snapshot":
      case "read":
        toolName = "browser_read";
        args = {
          tabId: await resolveTabId(),
          ...(typeof flags.selector === "string" ? { selector: flags.selector } : {}),
          ...(flags.full ? { full: true } : {}),
          ...(flags.diff ? { diff: true } : {}),
          ...(flags.screenshot ? { includeScreenshot: true } : {}),
        };
        if (flags.interactive) postProcess = extractInteractiveSnapshot;
        break;
      case "screenshot":
        toolName = "browser_screenshot";
        args = {
          tabId: await resolveTabId(),
          ...(typeof flags.selector === "string" ? { selector: flags.selector } : {}),
          ...(typeof flags.rect === "string" ? { rect: parseRectFlag(flags.rect) } : {}),
          ...(flags.annotate ? { annotate: true } : {}),
        };
        break;
      case "diff":
        toolName = "browser_diff";
        args = {
          tabId: await resolveTabId(),
          ...(flags.full ? { full: true } : {}),
          ...(flags.screenshot ? { includeScreenshot: true } : {}),
        };
        break;
      case "markdown":
      case "md":
        toolName = "browser_read_markdown";
        args = { tabId: await resolveTabId() };
        break;
      case "find":
        if (!positionals[1]) throw new Error("Usage: find <text> [--case-sensitive]");
        toolName = "browser_find";
        args = {
          tabId: await resolveTabId(),
          text: positionals.slice(1).join(" "),
          ...(flags["case-sensitive"] ? { ignoreCase: false } : {}),
        };
        break;
      case "click": {
        if (!positionals[1] && !flags.mark) {
          throw new Error("Usage: click <target> [--mark] [--from-crop] [--right|--middle] [--double|--triple]");
        }
        toolName = "browser_click";
        const targetArgs = flags.mark
          ? { mark: Number(positionals[1]) }
          : resolveTarget(positionals[1], "click");
        args = {
          tabId: await resolveTabId(),
          ...targetArgs,
          ...(flags["from-crop"] ? { fromCrop: true } : {}),
          ...(flags.right ? { button: "right" } : flags.middle ? { button: "middle" } : {}),
          ...(flags.triple ? { clickCount: 3 } : flags.double ? { clickCount: 2, doubleClick: true } : {}),
          ...(flags.observe ? { observe: true } : {}),
          ...(typeof flags.intent === "string" ? { intent: flags.intent } : {}),
        };
        break;
      }
      case "hover":
        if (!positionals[1]) throw new Error("Usage: hover <target>");
        toolName = "browser_hover";
        args = { tabId: await resolveTabId(), ...resolveTarget(positionals[1], "click") };
        break;
      case "type":
        if (!positionals[1] || positionals.length < 3) {
          throw new Error('Usage: type <target> <text> [--append] [--submit] [--instant]');
        }
        toolName = "browser_type";
        args = {
          tabId: await resolveTabId(),
          ...resolveTarget(positionals[1], "type"),
          text: positionals.slice(2).join(" "),
          replace: !flags.append,
          ...(flags.submit ? { submit: true } : {}),
          ...(flags.instant ? { humanLike: false } : {}),
          ...(flags["from-crop"] ? { fromCrop: true } : {}),
          ...(typeof flags.intent === "string" ? { intent: flags.intent } : {}),
        };
        break;
      case "select":
        if (!positionals[1] || positionals.length < 3) {
          throw new Error("Usage: select <target> <option>");
        }
        toolName = "browser_select";
        args = {
          tabId: await resolveTabId(),
          ...resolveTarget(positionals[1], "click"),
          option: positionals.slice(2).join(" "),
        };
        break;
      case "check": {
        if (!positionals[1]) throw new Error("Usage: check <target> [on|off|true|false]");
        const val = (positionals[2] ?? "true").toLowerCase();
        const checked = !(val === "false" || val === "off" || val === "0" || val === "no");
        toolName = "browser_check";
        args = { tabId: await resolveTabId(), ...resolveTarget(positionals[1], "click"), checked };
        break;
      }
      case "scroll": {
        const dir = (positionals[1] ?? "down").toLowerCase();
        toolName = "browser_scroll";
        args = { tabId: await resolveTabId() };
        if (dir === "top" || dir === "bottom") {
          args.toEdge = dir;
        } else if (["up", "down", "left", "right"].includes(dir)) {
          args.direction = dir;
          if (positionals[2] && Number.isFinite(Number(positionals[2]))) {
            args.amount = Number(positionals[2]);
          }
        } else {
          throw new Error("Usage: scroll <up|down|left|right|top|bottom> [amount]");
        }
        break;
      }
      case "press":
        if (!positionals[1]) throw new Error("Usage: press <key> [--repeat <n>] [--target <ref>]");
        toolName = "browser_press_key";
        args = {
          tabId: await resolveTabId(),
          key: positionals[1],
          ...(flags.repeat ? { repeat: Number(flags.repeat) } : {}),
          ...(typeof flags.target === "string" ? resolveTarget(flags.target, "click") : {}),
        };
        break;
      case "wait":
        toolName = "browser_wait";
        args = {
          tabId: await resolveTabId(),
          ...(typeof flags.load === "string" ? { load: flags.load } : {}),
          ...(typeof flags.text === "string" ? { text: flags.text } : {}),
          ...(typeof flags.selector === "string" ? { selector: flags.selector } : {}),
          ...(typeof flags.url === "string" ? { url: flags.url } : {}),
          ...(flags.ms !== undefined ? { waitMs: Number(flags.ms) } : {}),
        };
        break;
      case "eval":
        if (!positionals[1]) throw new Error("Usage: eval <js>");
        toolName = "browser_evaluate";
        args = { tabId: await resolveTabId(), script: positionals.slice(1).join(" ") };
        break;
      case "run":
        if (!positionals[1]) throw new Error("Usage: run <js>");
        toolName = "browser_run";
        args = { tabId: await resolveTabId(), code: positionals.slice(1).join(" ") };
        break;
      case "dialog": {
        const action = (positionals[1] ?? "").toLowerCase();
        if (action === "accept") {
          toolName = "browser_accept_dialog";
          args = {
            tabId: await resolveTabId(),
            ...(positionals.length > 2 ? { text: positionals.slice(2).join(" ") } : {}),
          };
        } else if (action === "dismiss") {
          toolName = "browser_dismiss_dialog";
          args = { tabId: await resolveTabId() };
        } else {
          throw new Error("Usage: dialog <accept|dismiss> [text]");
        }
        break;
      }
      case "search":
        if (!positionals[1]) throw new Error("Usage: search <query> [--max <n>]");
        toolName = "web_search";
        args = {
          query: positionals.slice(1).join(" "),
          ...(flags.max ? { maxResults: Number(flags.max) } : {}),
        };
        break;
      case "fetch":
        if (!positionals[1]) throw new Error("Usage: fetch <url> [--max-chars <n>]");
        toolName = "fetch_content";
        args = {
          url: positionals[1],
          ...(flags["max-chars"] ? { maxChars: Number(flags["max-chars"]) } : {}),
        };
        break;
      case "call":
        if (!positionals[1]) throw new Error("Usage: call <toolName> [jsonArgs]");
        toolName = positionals[1];
        args = positionals[2] ? JSON.parse(positionals.slice(2).join(" ")) : {};
        break;
      default:
        throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
    }

    const result = await client.callTool(toolName, args);
    const images = (Array.isArray(result?.content) ? result.content : []).filter(
      (item) => item?.type === "image" && typeof item.data === "string",
    );
    if (typeof flags.out === "string" && images.length > 0) {
      const outPath = path.resolve(flags.out);
      const imgBytes = Buffer.from(images[0].data, "base64");
      if (imgBytes.byteLength > 25 * 1024 * 1024) {
        throw new Error("Screenshot output exceeded 25 MiB limit.");
      }
      try {
        const st = await fs.lstat(outPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error("Refusing to write --out through a symlink or non-file path.");
        }
      } catch (err) {
        if (err && typeof err === "object" && "code" in err && err.code !== "ENOENT") {
          throw err;
        }
      }
      await fs.writeFile(outPath, imgBytes);
      stdout(`Saved image (${images[0].mimeType ?? "image/jpeg"}) -> ${outPath}`);
    }

    if (flags.json) {
      stdout(JSON.stringify(result, null, 2));
    } else {
      const text = getTextFromResult(result);
      stdout(postProcess ? postProcess(text) : text);
      if (images.length > 0 && typeof flags.out !== "string") {
        stdout(`[${images.length} image(s) attached; pass --out <path> to save]`);
      }
    }
    return result?.isError ? 1 : 0;
  } finally {
    await client.close();
  }
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  runCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
