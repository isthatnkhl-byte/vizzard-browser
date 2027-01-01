import { createHash } from "node:crypto";
import type { AiProviderConfig } from "../../../shared/types";
import type {
  AgentToolDefinition,
  ModelStreamEvent,
  ModelStreamUsage,
} from "../ports";
import { applyStableRequestCache } from "./contextBudget";
import { toModelRequestError } from "./failureTaxonomy";
import { ClaudeAcpHost, formatVizzardCliToolsSection } from "./claudeAcpHost";
import type { CatalogModelSpec } from "./modelCatalog";
import { assertPublicAgentUrl } from "../network/ssrfGuard";
import { isLoopbackHostname } from "../security/settingsSecurity";

async function readErrorTextBounded(res: Response, maxBytes = 8192): Promise<string> {
  try {
    const reader = res.body?.getReader();
    if (!reader) {
      return (await res.text()).slice(0, maxBytes);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const take = Math.min(value.byteLength, maxBytes - total);
      chunks.push(Buffer.from(value.subarray(0, take)));
      total += take;
      if (take < value.byteLength) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } catch {
    return "";
  }
}

function formatSecretList(apiKey: string | undefined): string[] {
  if (!apiKey) return [];
  const out = [apiKey];
  try {
    const enc = encodeURIComponent(apiKey);
    if (enc !== apiKey) out.push(enc);
  } catch {
    // Ignore
  }
  return out;
}

const BUILTIN_MODEL_API_ORIGINS = new Set([
  "https://api.anthropic.com",
  "https://api.openai.com",
  "https://generativelanguage.googleapis.com",
  "https://openrouter.ai",
  "https://api.groq.com",
]);

let allowLoopbackModelEndpointsForTests = false;

/**
 * Test-only toggle allowing local Vitest mock HTTP SSE servers on loopback (127.0.0.1/localhost).
 * Strictly ignored outside Vitest so production builds never relax loopback restrictions.
 */
export function __setAllowLoopbackModelEndpointsForTests(enabled: boolean): void {
  if (process.env.VITEST) {
    allowLoopbackModelEndpointsForTests = enabled;
  }
}

export async function assertSafeModelEndpoint(
  provider: string,
  endpointUrl: string,
  hasCustomBaseUrl: boolean,
): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl);
  } catch {
    throw new Error("Invalid model endpoint URL.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Model endpoint URL must not contain embedded credentials.");
  }
  const loopback = isLoopbackHostname(parsed.hostname);
  const localProvider = provider === "ollama" || provider === "compatible";
  const allowLoopback = localProvider || (Boolean(process.env.VITEST) && allowLoopbackModelEndpointsForTests);
  if (parsed.protocol === "http:") {
    if (!loopback || !allowLoopback) {
      throw new Error("Plaintext http:// model endpoints are restricted to loopback local providers.");
    }
    return;
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Unsupported model endpoint scheme: ${parsed.protocol}`);
  }
  if (loopback) {
    if (!allowLoopback) {
      throw new Error("Loopback model endpoints are restricted to ollama/compatible providers.");
    }
    return;
  }
  if (!hasCustomBaseUrl && BUILTIN_MODEL_API_ORIGINS.has(parsed.origin)) {
    return;
  }
  const checked = await assertPublicAgentUrl(parsed.href);
  if (!checked.ok) {
    throw new Error(`Blocked unsafe model endpoint: ${checked.reason}`);
  }
}

export const localModelSilenceMs = 30 * 60_000;
export const modelFirstEventMs = 90_000;
export const modelStreamSilenceMs = 90_000;

let cachedLocalDispatcher: unknown | undefined;
let dispatcherResolved = false;
let cachedCloudDispatcher: unknown | undefined;
let cloudDispatcherResolved = false;

/**
 * Shared HTTP keep-alive `undici.Agent` for cloud LLM APIs so consecutive turns reuse
 * warm TLS connections instead of re-handshaking when default pools recycle.
 */
export function getCloudKeepAliveDispatcher(): unknown | undefined {
  if (cloudDispatcherResolved) {
    return cachedCloudDispatcher;
  }
  cloudDispatcherResolved = true;
  try {
    const req = typeof require === "function" ? require : undefined;
    const undici = req?.("undici") as
      | {
          Agent?: new (opts: {
            keepAliveTimeout: number;
            keepAliveMaxTimeout: number;
            connections: number;
          }) => unknown;
        }
      | undefined;
    if (undici?.Agent) {
      cachedCloudDispatcher = new undici.Agent({
        keepAliveTimeout: 30_000,
        keepAliveMaxTimeout: 60_000,
        connections: 16,
      });
    }
  } catch {
    // Undici not explicitly installed; rely on Node global fetch pooling
  }
  return cachedCloudDispatcher;
}

/**
 * Builds an undici HTTP dispatcher configured with `headersTimeout` and `bodyTimeout`
 * matching `localModelSilenceMs` (30m) so Node's default timeouts do not drop slow local inference.
 */
export function getLocalEndpointDispatcher(timeoutMs = localModelSilenceMs): unknown | undefined {
  if (timeoutMs === localModelSilenceMs && dispatcherResolved) {
    return cachedLocalDispatcher;
  }
  try {
    const req = typeof require === "function" ? require : undefined;
    const undici = req?.("undici") as
      | {
          Agent?: new (opts: { headersTimeout: number; bodyTimeout: number }) => unknown;
        }
      | undefined;
    if (undici?.Agent) {
      const agent = new undici.Agent({
        headersTimeout: timeoutMs,
        bodyTimeout: timeoutMs,
      });
      if (timeoutMs === localModelSilenceMs) {
        cachedLocalDispatcher = agent;
        dispatcherResolved = true;
      }
      return agent;
    }
  } catch {
    // Undici not explicitly installed; rely on Node global fetch + AbortController watchdog
  }
  if (timeoutMs === localModelSilenceMs) {
    dispatcherResolved = true;
  }
  return undefined;
}

/**
 * Walks nested `error.cause` up to 4 hops to extract socket/undici error codes (`E*` / `UND_ERR_*`).
 */
export function extractTransportCause(error: unknown): string | undefined {
  let cause: unknown = error;
  for (let depth = 0; depth < 4 && cause instanceof Error; depth++) {
    const code = (cause as Error & { code?: unknown }).code;
    if (typeof code === "string" && /^(?:E[A-Z_]+|UND_ERR_[A-Z_]+)$/.test(code)) {
      return code;
    }
    cause = cause.cause;
  }
  return undefined;
}

/**
 * Sanitizes JSON Schema parameter objects for Gemini `function_declarations`:
 * - Requires string `enum` values (`TYPE_STRING`)
 * - Ensures every `type: "array"` schema has a valid non-empty `items` schema
 * - Fills empty `{}` schema nodes with `{ type: "string" }`
 * - Normalizes JSON-Schema `type: ["string", "null"]` unions cleanly
 * - Strips unsupported `$schema` / `$id` / `$defs` / `definitions` / `additionalProperties`
 */
export function sanitizeGeminiParametersSchema(schema: unknown): Record<string, unknown> {
  const walk = (node: unknown, isRoot = false): unknown => {
    if (Array.isArray(node)) {
      return node.map((item) => walk(item, false));
    }
    if (!node || typeof node !== "object") {
      return node;
    }
    const obj = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (
        k === "$schema" ||
        k === "$id" ||
        k === "$defs" ||
        k === "definitions" ||
        k === "additionalProperties"
      ) {
        continue;
      }
      if (k === "type" && Array.isArray(v)) {
        const types = v.filter((t): t is string => typeof t === "string");
        const nonNull = types.filter((t) => t !== "null");
        if (types.includes("null")) out.nullable = true;
        out.type = nonNull[0] ?? "string";
        continue;
      }
      if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
        const propsOut: Record<string, unknown> = {};
        for (const [propKey, propVal] of Object.entries(v as Record<string, unknown>)) {
          propsOut[propKey] = walk(propVal, false);
        }
        out.properties = propsOut;
        continue;
      }
      if (k === "items") {
        const sanitizedItem = walk(v, false);
        out.items =
          sanitizedItem &&
          typeof sanitizedItem === "object" &&
          !Array.isArray(sanitizedItem) &&
          Object.keys(sanitizedItem as Record<string, unknown>).length > 0
            ? sanitizedItem
            : { type: "string" };
        continue;
      }
      if (k === "anyOf" || k === "oneOf" || k === "allOf") {
        out[k] = walk(v, false);
        continue;
      }
      if (k === "enum" && Array.isArray(v)) {
        const hasNonString = v.some((item) => typeof item !== "string");
        if (!hasNonString) {
          out.enum = v;
        } else if (obj.type === "string") {
          out.enum = v.map((item) => String(item));
        } else {
          const nums = v.filter((item): item is number => typeof item === "number" && Number.isFinite(item));
          if (nums.length === v.length && nums.length > 0 && (obj.type === "integer" || obj.type === "number")) {
            if (out.minimum === undefined && obj.minimum === undefined) {
              out.minimum = Math.min(...nums);
            }
            if (out.maximum === undefined && obj.maximum === undefined) {
              out.maximum = Math.max(...nums);
            }
          }
          const allowedNote = `Allowed values: ${v.map((item) => String(item)).join(", ")}.`;
          const baseDesc = typeof out.description === "string" ? out.description : typeof obj.description === "string" ? obj.description : "";
          out.description = baseDesc ? `${baseDesc} (${allowedNote})` : allowedNote;
        }
        continue;
      }
      out[k] = walk(v);
    }

    if (out.type === "array") {
      const itemsObj =
        out.items && typeof out.items === "object" && !Array.isArray(out.items)
          ? (out.items as Record<string, unknown>)
          : null;
      if (!itemsObj || (!itemsObj.type && !itemsObj.anyOf && !itemsObj.oneOf)) {
        out.items = { ...(itemsObj ?? {}), type: "string" };
      }
    }
    if (out.type === "object" && !isRoot) {
      const propsObj =
        out.properties && typeof out.properties === "object" && !Array.isArray(out.properties)
          ? (out.properties as Record<string, unknown>)
          : null;
      if (!propsObj || Object.keys(propsObj).length === 0) {
        out.properties = {
          _: {
            type: "string",
            description:
              typeof out.description === "string" && out.description.trim()
                ? out.description.trim()
                : "Optional structured field value.",
          },
        };
      }
    }
    if (!out.type && !out.anyOf && !out.oneOf && !out.allOf && Object.keys(out).length === 0) {
      out.type = "string";
    }
    return out;
  };
  const sanitized = walk(schema, true);
  return sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)
    ? (sanitized as Record<string, unknown>)
    : { type: "object", properties: {} };
}

/**
 * Normalizes array-typed `delta.content` chunks (from some OpenAI-compatible routers) into plain strings.
 */
export function normalizeTextContentParts(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (
        part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        return (part as { text: string }).text;
      }
      return "";
    })
    .join("");
}

export interface StreamTimeouts {
  firstEventMs?: number;
  streamSilenceMs?: number;
  localSilenceMs?: number;
}

export interface GeminiCandidatePart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  thought_signature?: string;
  functionCall?: {
    name?: string;
    args?: Record<string, unknown>;
  };
  [key: string]: unknown;
}

export interface ConversationTurn {
  role: "user" | "assistant";
  text: string;
  provider?: string;
  model?: string;
  screenshotBase64?: string;
  images?: Array<{ mimeType: string; data: string }>;
  toolResults?: Array<{ id: string; name: string; output: string; isError?: boolean }>;
  toolCalls?: Array<{
    id: string;
    name: string;
    input: Record<string, unknown>;
    thoughtSignature?: string;
  }>;
  rawGeminiParts?: GeminiCandidatePart[];
}

const PORTABLE_TOOL_CALL_ID_RE = /^[A-Za-z0-9]{9}$/;

/**
 * Remaps cross-provider tool call IDs deterministically into portable 9-character hex IDs
 * when switching models/providers mid-conversation (preventing Mistral/Anthropic/OpenAI rejects).
 */
export function portableToolCallIds(
  turns: ConversationTurn[],
  targetModelId: string,
): ConversationTurn[] {
  const used = new Set<string>();
  for (const t of turns) {
    if (t.role === "assistant" && t.toolCalls?.length) {
      for (const tc of t.toolCalls) {
        if (PORTABLE_TOOL_CALL_ID_RE.test(tc.id)) {
          used.add(tc.id);
        }
      }
    }
  }

  const activeMapping = new Map<string, string>();
  return turns.map((turn) => {
    if (turn.role === "user" && turn.toolResults?.length) {
      if (activeMapping.size === 0) return turn;
      let changed = false;
      const mappedResults = turn.toolResults.map((tr) => {
        const nextId = activeMapping.get(tr.id);
        if (!nextId) return tr;
        changed = true;
        return { ...tr, id: nextId };
      });
      return changed ? { ...turn, toolResults: mappedResults } : turn;
    }

    if (turn.role !== "assistant" || !turn.toolCalls?.length) {
      return turn;
    }

    activeMapping.clear();
    if (turn.model && turn.model === targetModelId) {
      return turn;
    }

    let changed = false;
    const mappedCalls = turn.toolCalls.map((tc) => {
      if (PORTABLE_TOOL_CALL_ID_RE.test(tc.id)) {
        return tc;
      }
      changed = true;
      let nextId = createHash("sha256").update(tc.id).digest("hex").slice(0, 9);
      for (let attempt = 1; used.has(nextId); attempt += 1) {
        nextId = createHash("sha256").update(`${attempt}:${tc.id}`).digest("hex").slice(0, 9);
      }
      used.add(nextId);
      activeMapping.set(tc.id, nextId);
      return { ...tc, id: nextId };
    });

    return changed ? { ...turn, toolCalls: mappedCalls } : turn;
  });
}

export interface ModelTurnResponse {
  text: string;
  thinkingText?: string;
  toolCalls: Array<{
    id: string;
    name: string;
    input: Record<string, unknown>;
    thoughtSignature?: string;
  }>;
  rawGeminiParts?: GeminiCandidatePart[];
  usage?: ModelStreamUsage;
  stopReason?: string;
  model?: string;
  provider?: string;
}

export function estimateConversationTokens(
  systemText: string,
  turns: ConversationTurn[],
): number {
  let chars = systemText.length;
  for (const t of turns) {
    chars += t.text.length;
    if (t.toolCalls) chars += JSON.stringify(t.toolCalls).length;
    if (t.toolResults) chars += JSON.stringify(t.toolResults).length;
    if (t.screenshotBase64) chars += 4000;
  }
  return Math.ceil(chars / 4);
}

/**
 * Builds Gemini `contents` payload while preserving `rawGeminiParts` and `thoughtSignature` verbatim.
 */
export function buildGeminiContents(
  turns: ConversationTurn[],
): Array<{ role: "user" | "model"; parts: unknown[] }> {
  const mapped: Array<{ role: "user" | "model"; parts: unknown[] }> = [];
  for (const t of turns) {
    if (t.role === "assistant" && t.rawGeminiParts?.length) {
      mapped.push({
        role: "model",
        parts: t.rawGeminiParts,
      });
      continue;
    }

    const parts: unknown[] = [];
    if (t.toolResults?.length) {
      for (const tr of t.toolResults) {
        parts.push({
          functionResponse: {
            name: tr.name,
            response: { result: tr.output, isError: Boolean(tr.isError) },
          },
        });
      }
    } else if (t.toolCalls?.length) {
      if (t.text) parts.push({ text: t.text });
      for (const tc of t.toolCalls) {
        parts.push({
          functionCall: { name: tc.name, args: tc.input },
          ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
        });
      }
    } else if (t.text) {
      parts.push({ text: t.text });
    }
    if (t.screenshotBase64) {
      parts.push({
        inlineData: { mimeType: "image/jpeg", data: t.screenshotBase64 },
      });
    }
    if (t.images?.length) {
      for (const img of t.images) {
        parts.push({
          inlineData: { mimeType: img.mimeType, data: img.data },
        });
      }
    }
    if (parts.length === 0) {
      parts.push({ text: " " });
    }
    mapped.push({
      role: t.role === "assistant" ? "model" : "user",
      parts,
    });
  }
  return mapped;
}

/**
 * Extracts visible text + toolCalls while preserving rawGeminiParts (including thought & thoughtSignature).
 */
export function parseGeminiCandidateParts(
  parts: GeminiCandidatePart[],
): ModelTurnResponse {
  const texts: string[] = [];
  const thoughts: string[] = [];
  const toolCalls: ModelTurnResponse["toolCalls"] = [];

  for (const part of parts) {
    if (typeof part.text === "string" && part.text.length > 0) {
      if (part.thought) {
        thoughts.push(part.text);
      } else {
        texts.push(part.text);
      }
    }
    if (part.functionCall?.name) {
      const sig = part.thoughtSignature ?? part.thought_signature;
      toolCalls.push({
        id: crypto.randomUUID(),
        name: part.functionCall.name,
        input: part.functionCall.args || {},
        ...(sig ? { thoughtSignature: sig } : {}),
      });
    }
  }

  return {
    text: texts.join("\n"),
    ...(thoughts.length > 0 ? { thinkingText: thoughts.join("") } : {}),
    toolCalls,
    ...(parts.length > 0 ? { rawGeminiParts: parts } : {}),
  };
}

interface WatchdogController {
  signal: AbortSignal;
  arm(streaming: boolean): void;
  clear(): void;
  timedOut(): boolean;
  timeoutError(providerName: string): Error;
}

function createStreamWatchdog(
  isLocal: boolean,
  externalSignal?: AbortSignal,
  timeouts?: StreamTimeouts,
): WatchdogController {
  const silence = new AbortController();
  const quiet = { ms: 0, streaming: false };
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clear = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const arm = (streaming: boolean) => {
    clear();
    quiet.streaming = streaming;
    quiet.ms = isLocal
      ? (timeouts?.localSilenceMs ?? localModelSilenceMs)
      : streaming
        ? (timeouts?.streamSilenceMs ?? modelStreamSilenceMs)
        : (timeouts?.firstEventMs ?? modelFirstEventMs);
    timer = setTimeout(() => {
      silence.abort(new Error(`Stream silence timeout (${quiet.ms}ms)`));
    }, quiet.ms);
    timer.unref?.();
  };

  const signal = externalSignal
    ? AbortSignal.any([externalSignal, silence.signal])
    : silence.signal;

  return {
    signal,
    arm,
    clear,
    timedOut: () => silence.signal.aborted && !externalSignal?.aborted,
    timeoutError: (providerName: string) =>
      toModelRequestError(
        `${providerName} ${quiet.streaming ? "stopped responding" : "sent no response"} for ${quiet.ms / 1000} seconds, so the request timed out. [request phase: ${quiet.streaming ? "stream" : "response"}]`,
      ),
  };
}

async function* iterateSseFrames(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onRawActivity: () => void,
): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  const flushFrame = () => {
    if (dataLines.length === 0) {
      currentEvent = undefined;
      return null;
    }
    const frame = {
      ...(currentEvent ? { event: currentEvent } : {}),
      data: dataLines.join("\n"),
    };
    currentEvent = undefined;
    dataLines = [];
    return frame;
  };

  try {
    while (true) {
      if (signal.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const rawLine = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

        if (line === "") {
          const frame = flushFrame();
          if (frame) {
            onRawActivity();
            yield frame;
          }
        } else if (line.startsWith(":")) {
          // Ignore SSE comment keep-alives so hung streams still hit the silence watchdog
        } else if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
        newlineIdx = buffer.indexOf("\n");
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const rawLine of buffer.split(/\r?\n/)) {
        if (rawLine.startsWith("event:")) currentEvent = rawLine.slice(6).trim();
        else if (rawLine.startsWith("data:")) dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    const last = flushFrame();
    if (last) yield last;
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors on closed stream
    }
  }
}

function buildAnthropicThinkingConfig(spec: CatalogModelSpec, effort: AiProviderConfig["effort"]) {
  if (!effort || effort === "off") return undefined;
  const budgets: Record<string, number> = {
    minimal: 1024,
    low: 2048,
    medium: 6000,
    high: 12000,
    xhigh: 16384,
    max: 32000,
  };
  const budgetTokens = Math.min(budgets[effort] ?? 4096, Math.max(1024, spec.maxTokens - 1024));
  return { type: "enabled", budget_tokens: budgetTokens };
}

/**
 * Attaches an Anthropic `cache_control` breakpoint to the final tool definition so the
 * tool schema prefix is cached independently of `system` and `messages`.
 */
export function attachAnthropicToolsCacheControl<T extends Record<string, unknown>>(
  tools: readonly T[],
  cacheRetention: "short" | "long" = "short",
): T[] {
  if (tools.length === 0) return [];
  const breakpoint = {
    type: "ephemeral",
    ...(cacheRetention === "long" ? { ttl: "1h" } : {}),
  };
  return tools.map((tool, index) =>
    index === tools.length - 1 ? { ...tool, cache_control: breakpoint } : { ...tool },
  );
}

/**
 * Enforces Anthropic's hard 4-breakpoint maximum across `tools`, `system`, and `messages`.
 * Trims rolling message breakpoints first so `tools` and `system[0]` stay cached.
 */
export function enforceAnthropicCacheBreakpointLimit<
  T extends {
    tools?: Array<Record<string, unknown>>;
    system?: Array<{ cache_control?: unknown } & Record<string, unknown>>;
    messages?: Array<{ content?: unknown } & Record<string, unknown>>;
  },
>(body: T, maxBreakpoints = 4): T {
  const countBreakpoints = (): number => {
    let total = 0;
    for (const tool of body.tools ?? []) if (tool.cache_control) total += 1;
    for (const block of body.system ?? []) if (block.cache_control) total += 1;
    for (const msg of body.messages ?? []) {
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part && typeof part === "object" && (part as Record<string, unknown>).cache_control) {
            total += 1;
          }
        }
      }
    }
    return total;
  };

  let total = countBreakpoints();
  if (total <= maxBreakpoints) return body;

  // First drop `short` rolling breakpoints from messages (oldest first).
  for (const pass of ["short", "any"] as const) {
    for (const msg of body.messages ?? []) {
      if (total <= maxBreakpoints) return body;
      if (!Array.isArray(msg.content)) continue;
      for (const part of msg.content) {
        if (total <= maxBreakpoints) return body;
        if (!part || typeof part !== "object") continue;
        const rec = part as Record<string, unknown>;
        const cc = rec.cache_control as { ttl?: string } | undefined;
        if (!cc) continue;
        if (pass === "short" && cc.ttl) continue;
        delete rec.cache_control;
        total -= 1;
      }
    }
  }

  // Last resort: drop secondary system blocks (never drop system[0] or tools[last] unless still > max).
  for (let i = (body.system?.length ?? 0) - 1; i >= 1 && total > maxBreakpoints; i -= 1) {
    if (body.system?.[i]?.cache_control) {
      delete body.system[i]!.cache_control;
      total -= 1;
    }
  }
  return body;
}

/**
 * Appends volatile per-step context (`systemDynamicSuffix`) to the tail user turn rather than
 * concatenating it into `system`, keeping the entire system + tools + history prefix byte-stable
 * for OpenAI/OpenRouter/Ollama/vLLM KV prefix caching.
 */
export function appendDynamicSuffixToOpenAIMessages(
  messages: Array<Record<string, unknown>>,
  suffix?: string,
): Array<Record<string, unknown>> {
  const clean = suffix?.trim();
  if (!clean) return messages;
  const out = [...messages];
  const last = out.at(-1);
  if (last && last.role === "user") {
    if (typeof last.content === "string") {
      out[out.length - 1] = { ...last, content: `${last.content}\n\n${clean}` };
    } else if (Array.isArray(last.content)) {
      out[out.length - 1] = {
        ...last,
        content: [...last.content, { type: "text", text: clean }],
      };
    } else {
      out.push({ role: "user", content: clean });
    }
  } else {
    out.push({ role: "user", content: clean });
  }
  return out;
}

/**
 * Appends volatile per-step context (`systemDynamicSuffix`) onto the final Gemini `user`
 * content entry so `systemInstruction` stays strictly byte-identical for implicit KV caching.
 */
export function appendDynamicSuffixToGeminiContents<
  T extends { role: string; parts: unknown[] },
>(contents: T[], suffix?: string): Array<{ role: string; parts: unknown[] }> {
  const clean = suffix?.trim();
  if (!clean) return contents;
  const out: Array<{ role: string; parts: unknown[] }> = [...contents];
  const last = out.at(-1);
  if (last && last.role === "user") {
    out[out.length - 1] = {
      ...last,
      parts: [...last.parts, { text: clean }],
    };
  } else {
    out.push({ role: "user", parts: [{ text: clean }] });
  }
  return out;
}

function buildAnthropicSystemBlocks(
  systemText: string,
  ownerContextText?: string,
  dynamicSuffix?: string,
  cacheRetention: "short" | "long" = "short",
  includeOwnerCacheControl = true,
) {
  const breakpoint = {
    type: "ephemeral",
    ...(cacheRetention === "long" ? { ttl: "1h" } : {}),
  };
  const blocks: Array<{ type: string; text: string; cache_control?: unknown }> = [
    {
      type: "text",
      text: systemText,
      cache_control: breakpoint,
    },
  ];
  if (ownerContextText) {
    blocks.push({
      type: "text",
      text: ownerContextText,
      ...(includeOwnerCacheControl ? { cache_control: breakpoint } : {}),
    });
  }
  if (dynamicSuffix) {
    blocks.push({
      type: "text",
      text: dynamicSuffix,
    });
  }
  return blocks;
}

function formatStreamErrorEvent(opts: {
  err: unknown;
  providerLabel: string;
  watchdog: WatchdogController;
  responseStatus?: number;
  transportCause?: string;
  phase: "request" | "response" | "stream";
  secrets: readonly string[];
}): ModelStreamEvent {
  if (opts.watchdog.timedOut()) {
    return { type: "error", error: opts.watchdog.timeoutError(opts.providerLabel) };
  }
  const baseMsg = opts.err instanceof Error ? opts.err.message : String(opts.err);
  const needsContextTag = !baseMsg.includes("[request phase:");
  const suffix = `${opts.responseStatus && !baseMsg.includes("HTTP ") ? ` (HTTP ${opts.responseStatus})` : ""}${opts.transportCause ? ` (transport cause: ${opts.transportCause})` : ""}${needsContextTag ? ` [request phase: ${opts.phase}]` : ""}`;
  return {
    type: "error",
    error: toModelRequestError(`${baseMsg}${suffix}`, false, opts.secrets),
  };
}

/**
 * Streams Anthropic Messages API SSE chunks preserving explicit cache_control breakpoints.
 */
export async function* streamAnthropicTurn(opts: {
  ai: AiProviderConfig;
  spec: CatalogModelSpec;
  systemText: string;
  ownerContextText?: string;
  systemDynamicSuffix?: string;
  cacheRetention?: "short" | "long";
  promptCacheKey?: string;
  stableCache?: { owner?: string; stable?: string[] };
  moveOwnerFirst?: boolean;
  turns: ConversationTurn[];
  tools: AgentToolDefinition[];
  signal?: AbortSignal;
  timeouts?: StreamTimeouts;
  fetchFn?: typeof fetch;
}): AsyncGenerator<ModelStreamEvent> {
  const fetchImpl = opts.fetchFn ?? fetch;
  const watchdog = createStreamWatchdog(false, opts.signal, opts.timeouts);
  const endpoint = `${(opts.ai.baseUrl || opts.spec.baseUrl || "https://api.anthropic.com").replace(/\/$/, "")}/v1/messages`;
  const secrets = opts.ai.apiKey ? [opts.ai.apiKey] : [];
  let phase: "request" | "response" | "stream" = "request";
  let responseStatus: number | undefined;
  let transportCause: string | undefined;

  const portableTurns = portableToolCallIds(opts.turns, opts.spec.id);
  const anthropicMessages = portableTurns.map((t) => {
    if (t.role === "assistant" && t.toolCalls?.length) {
      const content: unknown[] = [];
      if (t.text) content.push({ type: "text", text: t.text });
      for (const tc of t.toolCalls) {
        content.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.input });
      }
      return { role: "assistant", content };
    }
    if (t.role === "user" && t.toolResults?.length) {
      const content: unknown[] = t.toolResults.map((tr) => ({
        type: "tool_result",
        tool_use_id: tr.id,
        content: tr.output,
        is_error: Boolean(tr.isError),
      }));
      if (t.screenshotBase64) {
        content.push({
          type: "image",
          source: { type: "base64", media_type: "image/jpeg", data: t.screenshotBase64 },
        });
      }
      return { role: "user", content };
    }
    const blocks: unknown[] = [{ type: "text", text: t.text }];
    if (t.screenshotBase64) {
      blocks.push({
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: t.screenshotBase64 },
      });
    }
    if (t.images?.length) {
      for (const img of t.images) {
        blocks.push({
          type: "image",
          source: { type: "base64", media_type: img.mimeType, data: img.data },
        });
      }
    }
    return { role: t.role, content: blocks };
  });

  const thinking = buildAnthropicThinkingConfig(opts.spec, opts.ai.effort);
  const maxTokens = Math.min(Math.max(4096, (thinking?.budget_tokens ?? 0) + 2048), opts.spec.maxTokens);
  const retention = opts.cacheRetention ?? "short";
  const baseBody = {
    model: opts.spec.id,
    max_tokens: maxTokens,
    stream: true,
    ...(thinking ? { thinking } : {}),
    system: buildAnthropicSystemBlocks(
      opts.systemText,
      opts.ownerContextText,
      opts.systemDynamicSuffix,
      retention,
      !opts.stableCache,
    ),
    tools: opts.tools.map((d) => ({
      name: d.name,
      description: d.description,
      input_schema: d.parameters,
    })),
    messages: anthropicMessages,
  };
  const stagedBody = (opts.stableCache
    ? applyStableRequestCache(
        baseBody as {
          system: Array<{ type: string; text: string; cache_control?: unknown }>;
          tools: Array<Record<string, unknown>>;
          messages: Array<{ role: string; content: Array<{ type: string; text?: string; [k: string]: unknown }> }>;
          [k: string]: unknown;
        },
        opts.stableCache,
        retention,
        Boolean(opts.moveOwnerFirst),
      )
    : baseBody) as {
    tools?: Array<Record<string, unknown>>;
    system?: Array<{ cache_control?: unknown } & Record<string, unknown>>;
    messages?: Array<{ content?: unknown } & Record<string, unknown>>;
    [k: string]: unknown;
  };
  // Ensure Layer 2 (ownerContextText) stays cached if stableCache did not match an owner message.
  if (
    opts.stableCache &&
    opts.ownerContextText &&
    Array.isArray(stagedBody.system) &&
    stagedBody.system.length >= 2 &&
    !stagedBody.system[1]?.cache_control
  ) {
    const ownerInMessages =
      Boolean(opts.stableCache.owner) &&
      Array.isArray(stagedBody.messages) &&
      stagedBody.messages.some(
        (m) =>
          Array.isArray(m.content) &&
          m.content.some(
            (part) =>
              part &&
              typeof part === "object" &&
              (part as Record<string, unknown>).type === "text" &&
              (part as Record<string, unknown>).text === opts.stableCache!.owner &&
              Boolean((part as Record<string, unknown>).cache_control),
          ),
      );
    if (!ownerInMessages) {
      stagedBody.system[1] = {
        ...stagedBody.system[1],
        cache_control: {
          type: "ephemeral",
          ...(retention === "long" ? { ttl: "1h" } : {}),
        },
      };
    }
  }
  if (Array.isArray(stagedBody.tools) && stagedBody.tools.length > 0) {
    stagedBody.tools = attachAnthropicToolsCacheControl(stagedBody.tools, retention);
  }
  const requestBody = enforceAnthropicCacheBreakpointLimit(stagedBody, 4);

  try {
    await assertSafeModelEndpoint(opts.ai.provider, endpoint, Boolean(opts.ai.baseUrl?.trim()));
    watchdog.arm(false);
    const cloudDispatcher = getCloudKeepAliveDispatcher();
    const res = await fetchImpl(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": opts.ai.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(requestBody),
      signal: watchdog.signal,
      ...(cloudDispatcher ? { dispatcher: cloudDispatcher } : {}),
    } as RequestInit).catch((err: unknown) => {
      transportCause = extractTransportCause(err);
      throw err;
    });
    phase = "response";
    responseStatus = res.status;

    if (!res.ok) {
      throw toModelRequestError(
        `Anthropic API HTTP ${res.status}: ${await readErrorTextBounded(res)} [request phase: ${phase}]`,
        false,
        formatSecretList(opts.ai.apiKey),
      );
    }
    if (!res.body) {
      throw toModelRequestError(
        `Anthropic response stream missing body. [request phase: ${phase}]`,
        false,
        secrets,
      );
    }

    yield { type: "start", provider: opts.ai.provider, model: opts.spec.id };
    phase = "stream";

    const activeToolBlocks = new Map<number, { id: string; name: string; jsonBuf: string }>();
    const usage: ModelStreamUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    let stopReason = "end_turn";

    for await (const frame of iterateSseFrames(res.body, watchdog.signal, () => watchdog.arm(true))) {
      if (frame.data === "[DONE]") break;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(frame.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      const eventType = String(parsed.type ?? frame.event ?? "");
      if (eventType === "error") {
        const errPayload = JSON.stringify(parsed.error ?? parsed);
        throw toModelRequestError(`Anthropic stream error: ${errPayload} [request phase: stream]`, false, secrets);
      }
      if (eventType === "message_start") {
        const msg = parsed.message as { usage?: Record<string, number> } | undefined;
        if (msg?.usage) {
          usage.inputTokens = msg.usage.input_tokens ?? 0;
          usage.outputTokens = msg.usage.output_tokens ?? 0;
          usage.cacheReadTokens = msg.usage.cache_read_input_tokens ?? 0;
          usage.cacheWriteTokens = msg.usage.cache_creation_input_tokens ?? 0;
        }
      } else if (eventType === "content_block_start") {
        const idx = Number(parsed.index ?? 0);
        const block = parsed.content_block as Record<string, unknown> | undefined;
        if (block?.type === "tool_use" && typeof block.name === "string") {
          activeToolBlocks.set(idx, {
            id: typeof block.id === "string" ? block.id : crypto.randomUUID(),
            name: block.name,
            jsonBuf: "",
          });
        }
      } else if (eventType === "content_block_delta") {
        const idx = Number(parsed.index ?? 0);
        const delta = parsed.delta as Record<string, unknown> | undefined;
        if (delta?.type === "text_delta" && typeof delta.text === "string") {
          yield { type: "text_delta", textDelta: delta.text };
        } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
          yield { type: "thinking_delta", thinkingDelta: delta.thinking };
        } else if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
          const active = activeToolBlocks.get(idx);
          if (active) {
            active.jsonBuf += delta.partial_json;
          }
        }
      } else if (eventType === "content_block_stop") {
        const idx = Number(parsed.index ?? 0);
        const active = activeToolBlocks.get(idx);
        if (active) {
          activeToolBlocks.delete(idx);
          let input: Record<string, unknown> = {};
          try {
            input = active.jsonBuf ? (JSON.parse(active.jsonBuf) as Record<string, unknown>) : {};
          } catch {
            input = {};
          }
          yield {
            type: "tool_call",
            toolCall: { id: active.id, name: active.name, input },
          };
        }
      } else if (eventType === "message_delta") {
        const delta = parsed.delta as { stop_reason?: string } | undefined;
        if (delta?.stop_reason) stopReason = delta.stop_reason;
        const msgUsage = parsed.usage as Record<string, number> | undefined;
        if (msgUsage?.output_tokens !== undefined) {
          usage.outputTokens = msgUsage.output_tokens;
        }
      }
    }

    if (watchdog.timedOut()) {
      throw watchdog.timeoutError("Anthropic");
    }

    usage.totalTokens =
      usage.inputTokens +
      (usage.cacheReadTokens ?? 0) +
      (usage.cacheWriteTokens ?? 0) +
      usage.outputTokens;
    yield { type: "usage", usage };
    yield { type: "done", stopReason, provider: opts.ai.provider, model: opts.spec.id };
  } catch (err) {
    if (opts.signal?.aborted && !watchdog.timedOut()) {
      throw err;
    }
    yield formatStreamErrorEvent({
      err,
      providerLabel: "Anthropic",
      watchdog,
      responseStatus,
      transportCause,
      phase,
      secrets,
    });
  } finally {
    watchdog.clear();
  }
}

/**
 * Streams OpenAI Chat Completions / OpenRouter / Groq / Ollama / Compatible SSE endpoints.
 */
export async function* streamOpenAiChatTurn(opts: {
  ai: AiProviderConfig;
  spec: CatalogModelSpec;
  systemText: string;
  ownerContextText?: string;
  systemDynamicSuffix?: string;
  cacheRetention?: "short" | "long";
  promptCacheKey?: string;
  turns: ConversationTurn[];
  tools: AgentToolDefinition[];
  signal?: AbortSignal;
  timeouts?: StreamTimeouts;
  fetchFn?: typeof fetch;
}): AsyncGenerator<ModelStreamEvent> {
  const fetchImpl = opts.fetchFn ?? fetch;
  const isLocal = opts.ai.provider === "ollama" || opts.ai.provider === "compatible";
  const watchdog = createStreamWatchdog(isLocal, opts.signal, opts.timeouts);
  const endpoint = `${(opts.ai.baseUrl || opts.spec.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "")}/chat/completions`;
  const combinedSystem = [opts.systemText, opts.ownerContextText]
    .filter(Boolean)
    .join("\n");

  const systemRole =
    opts.ai.provider === "openai" &&
    opts.spec.reasoning &&
    opts.spec.compat?.supportsDeveloperRole !== false
      ? "developer"
      : "system";
  const oaiMessages: Array<Record<string, unknown>> = combinedSystem
    ? [{ role: systemRole, content: combinedSystem }]
    : [];

  const portableTurns = portableToolCallIds(opts.turns, opts.spec.id);
  for (const t of portableTurns) {
    if (t.role === "assistant" && t.toolCalls?.length) {
      oaiMessages.push({
        role: "assistant",
        content: t.text || null,
        tool_calls: t.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.input) },
        })),
      });
    } else if (t.role === "user" && t.toolResults?.length) {
      for (const tr of t.toolResults) {
        oaiMessages.push({
          role: "tool",
          tool_call_id: tr.id,
          content: tr.output,
        });
      }
      if (t.screenshotBase64) {
        oaiMessages.push({
          role: "user",
          content: [
            { type: "text", text: "Current active tab screenshot:" },
            {
              type: "image_url",
              image_url: { url: `data:image/jpeg;base64,${t.screenshotBase64}` },
            },
          ],
        });
      }
    } else if (t.screenshotBase64 || t.images?.length) {
      const contentParts: unknown[] = [{ type: "text", text: t.text }];
      if (t.screenshotBase64) {
        contentParts.push({
          type: "image_url",
          image_url: { url: `data:image/jpeg;base64,${t.screenshotBase64}` },
        });
      }
      for (const img of t.images ?? []) {
        contentParts.push({
          type: "image_url",
          image_url: { url: `data:${img.mimeType};base64,${img.data}` },
        });
      }
      oaiMessages.push({ role: t.role, content: contentParts });
    } else {
      oaiMessages.push({ role: t.role, content: t.text });
    }
  }

  const effectiveEffort =
    opts.spec.provider === "openrouter" &&
    opts.spec.id === "openrouter/free" &&
    (!opts.ai.effort || opts.ai.effort === "off")
      ? "minimal"
      : opts.ai.effort;
  const chatThinkingMap = opts.spec.compat?.thinkingLevelMap;
  const mappedEffort =
    effectiveEffort &&
    chatThinkingMap &&
    Object.prototype.hasOwnProperty.call(chatThinkingMap, effectiveEffort)
      ? chatThinkingMap[effectiveEffort]
      : effectiveEffort;

  const body: Record<string, unknown> = {
    model: opts.spec.id,
    stream: true,
    ...(opts.ai.provider === "openai" || opts.ai.provider === "openrouter"
      ? { stream_options: { include_usage: true } }
      : {}),
    ...(mappedEffort && mappedEffort !== "off" && opts.spec.reasoning
      ? { reasoning_effort: mappedEffort }
      : {}),
    ...(opts.ai.provider === "openrouter"
      ? { provider: { require_parameters: true, allow_fallbacks: false } }
      : {}),
    ...(opts.promptCacheKey && opts.ai.provider === "openai"
      ? { prompt_cache_key: opts.promptCacheKey }
      : {}),
    messages: appendDynamicSuffixToOpenAIMessages(oaiMessages, opts.systemDynamicSuffix),
    tools: opts.tools.map((d) => ({
      type: "function",
      function: {
        name: d.name,
        description: d.description,
        parameters: d.parameters,
      },
    })),
  };

  const localTimeoutMs = opts.timeouts?.localSilenceMs ?? localModelSilenceMs;
  const dispatcher = isLocal
    ? getLocalEndpointDispatcher(localTimeoutMs)
    : getCloudKeepAliveDispatcher();
  let transportCause: string | undefined;
  let responseStatus: number | undefined;
  let phase: "request" | "response" | "stream" = "request";

  try {
    await assertSafeModelEndpoint(opts.ai.provider, endpoint, Boolean(opts.ai.baseUrl?.trim()));
    watchdog.arm(false);
    const res = await fetchImpl(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        ...(opts.ai.apiKey ? { Authorization: `Bearer ${opts.ai.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: watchdog.signal,
      ...(dispatcher ? { dispatcher } : {}),
    } as RequestInit).catch((err: unknown) => {
      transportCause = extractTransportCause(err);
      throw err;
    });
    phase = "response";
    responseStatus = res.status;

    if (!res.ok) {
      throw toModelRequestError(
        `OpenAI/Compatible API HTTP ${res.status}: ${await readErrorTextBounded(res)} [request phase: ${phase}]`,
        false,
        formatSecretList(opts.ai.apiKey),
      );
    }
    if (!res.body) {
      throw toModelRequestError(
        `OpenAI-compatible stream missing body. [request phase: ${phase}]`,
        false,
        opts.ai.apiKey ? [opts.ai.apiKey] : [],
      );
    }

    yield { type: "start", provider: opts.ai.provider, model: opts.spec.id };
    phase = "stream";

    const toolAccum = new Map<number, { id: string; name: string; args: string }>();
    let stopReason = "stop";
    let usage: ModelStreamUsage | undefined;

    for await (const frame of iterateSseFrames(res.body, watchdog.signal, () => watchdog.arm(true))) {
      if (frame.data === "[DONE]") break;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(frame.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (parsed.error) {
        throw toModelRequestError(
          `Provider stream error: ${JSON.stringify(parsed.error)} [request phase: ${phase}]`,
          false,
          opts.ai.apiKey ? [opts.ai.apiKey] : [],
        );
      }
      const rawUsage = parsed.usage as Record<string, number> | undefined;
      if (rawUsage) {
        usage = {
          inputTokens: rawUsage.prompt_tokens ?? rawUsage.input_tokens ?? 0,
          outputTokens: rawUsage.completion_tokens ?? rawUsage.output_tokens ?? 0,
          totalTokens: rawUsage.total_tokens,
        };
      }
      const choices = parsed.choices as Array<Record<string, unknown>> | undefined;
      const choice = choices?.[0];
      if (!choice) continue;
      if (typeof choice.finish_reason === "string" && choice.finish_reason) {
        stopReason = choice.finish_reason;
      }
      const delta = choice.delta as Record<string, unknown> | undefined;
      if (!delta) continue;

      if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
        yield { type: "thinking_delta", thinkingDelta: delta.reasoning_content };
      } else if (typeof delta.reasoning === "string" && delta.reasoning) {
        yield { type: "thinking_delta", thinkingDelta: delta.reasoning };
      }
      const normalizedText = normalizeTextContentParts(delta.content);
      if (normalizedText) {
        yield { type: "text_delta", textDelta: normalizedText };
      }
      const tcDeltas = delta.tool_calls as
        | Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>
        | undefined;
      if (tcDeltas) {
        for (const tc of tcDeltas) {
          const idx = tc.index ?? 0;
          const entry = toolAccum.get(idx) ?? {
            id: tc.id || crypto.randomUUID(),
            name: "",
            args: "",
          };
          if (tc.id) entry.id = tc.id;
          if (tc.function?.name) entry.name += tc.function.name;
          if (tc.function?.arguments) entry.args += tc.function.arguments;
          toolAccum.set(idx, entry);
        }
      }
    }

    if (watchdog.timedOut()) {
      throw watchdog.timeoutError(opts.ai.provider);
    }

    for (const [, tc] of [...toolAccum.entries()].sort((a, b) => a[0] - b[0])) {
      if (!tc.name) continue;
      let input: Record<string, unknown> = {};
      try {
        input = tc.args ? (JSON.parse(tc.args) as Record<string, unknown>) : {};
      } catch {
        input = {};
      }
      yield {
        type: "tool_call",
        toolCall: { id: tc.id, name: tc.name, input },
      };
    }

    if (usage) {
      yield { type: "usage", usage };
    }
    yield { type: "done", stopReason, provider: opts.ai.provider, model: opts.spec.id };
  } catch (err) {
    if (opts.signal?.aborted && !watchdog.timedOut()) {
      throw err;
    }
    yield formatStreamErrorEvent({
      err,
      providerLabel: opts.ai.provider,
      watchdog,
      responseStatus,
      transportCause,
      phase,
      secrets: opts.ai.apiKey ? [opts.ai.apiKey] : [],
    });
  } finally {
    watchdog.clear();
  }
}

export function buildGeminiThinkingConfig(
  modelId: string,
  effort: AiProviderConfig["effort"],
): { thinkingBudget: number; includeThoughts: boolean } | undefined {
  const lower = modelId.toLowerCase();
  // Older Gemini 1.x / 2.0 Flash (non-thinking-preview) reject thinkingConfig with 400 INVALID_ARGUMENT.
  if (/^gemini-(?:1\.|2\.0-)/.test(lower) && !lower.includes("thinking")) {
    return undefined;
  }

  const normalizedEffort = effort ?? "medium";
  const thinkingBudgets: Record<string, number> = {
    off: 0,
    minimal: 0,
    low: 1024,
    // Cap default "medium" reasoning budget instead of -1 (unbounded) so reasoning-heavy
    // models like Gemini 4 Hydrogen / Pro never stall for minutes in hidden thinking.
    medium: 2048,
    high: 8192,
    xhigh: 16384,
    max: 24576,
  };
  let budget = thinkingBudgets[normalizedEffort] ?? 2048;

  // Gemini 2.5 Pro requires thinking mode (minimum budget 128; 0 triggers 400 INVALID_ARGUMENT).
  if (lower.includes("2.5-pro") && budget === 0) {
    budget = 128;
  }

  return {
    thinkingBudget: budget,
    includeThoughts: normalizedEffort !== "off",
  };
}

/**
 * Streams Google Gemini `:streamGenerateContent?alt=sse` chunks while preserving
 * every `thought` flag and `thoughtSignature` verbatim in `rawGeminiParts`.
 */
export async function* streamGeminiTurn(opts: {
  ai: AiProviderConfig;
  spec: CatalogModelSpec;
  systemText: string;
  ownerContextText?: string;
  systemDynamicSuffix?: string;
  turns: ConversationTurn[];
  tools: AgentToolDefinition[];
  signal?: AbortSignal;
  timeouts?: StreamTimeouts;
  fetchFn?: typeof fetch;
}): AsyncGenerator<ModelStreamEvent> {
  const fetchImpl = opts.fetchFn ?? fetch;
  const watchdog = createStreamWatchdog(false, opts.signal, opts.timeouts);
  const baseOrigin = (opts.ai.baseUrl || opts.spec.baseUrl || "https://generativelanguage.googleapis.com").replace(/\/$/, "");
  const endpoint = `${baseOrigin}/v1beta/models/${encodeURIComponent(opts.spec.id)}:streamGenerateContent?alt=sse`;
  const combinedSystem =
    [opts.systemText, opts.ownerContextText]
      .filter(Boolean)
      .join("\n")
      .trim() || "Follow instructions and use declared tools accurately.";
  const contents = appendDynamicSuffixToGeminiContents(
    buildGeminiContents(portableToolCallIds(opts.turns, opts.spec.id)),
    opts.systemDynamicSuffix,
  );
  const secrets = opts.ai.apiKey ? [opts.ai.apiKey, encodeURIComponent(opts.ai.apiKey)] : [];
  let phase: "request" | "response" | "stream" = "request";
  let responseStatus: number | undefined;
  let transportCause: string | undefined;

  const functionDeclarations = opts.tools.map((d) => {
    const sanitized = sanitizeGeminiParametersSchema(d.parameters);
    const props =
      sanitized.properties && typeof sanitized.properties === "object"
        ? (sanitized.properties as Record<string, unknown>)
        : {};
    const hasProps = Object.keys(props).length > 0;
    return {
      name: d.name,
      description: d.description,
      ...(hasProps ? { parameters: sanitized } : {}),
    };
  });

  const buildPayload = (includeThinking: boolean): Record<string, unknown> => {
    const thinkingCfg = includeThinking
      ? buildGeminiThinkingConfig(opts.spec.id, opts.ai.effort)
      : undefined;
    const maxOutputTokens = Math.max(8192, Math.min(65_536, opts.spec.maxTokens || 16_384));
    return {
      systemInstruction: { parts: [{ text: combinedSystem }] },
      contents,
      ...(thinkingCfg
        ? {
            generationConfig: {
              thinkingConfig: thinkingCfg,
              maxOutputTokens,
            },
          }
        : {}),
      ...(functionDeclarations.length > 0
        ? {
            tools: [{ functionDeclarations }],
          }
        : {}),
    };
  };

  const geminiDispatcher = getCloudKeepAliveDispatcher();
  const sendGeminiRequest = async (includeThinking: boolean) =>
    fetchImpl(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        ...(opts.ai.apiKey ? { "x-goog-api-key": opts.ai.apiKey } : {}),
      },
      body: JSON.stringify(buildPayload(includeThinking)),
      signal: watchdog.signal,
      ...(geminiDispatcher ? { dispatcher: geminiDispatcher } : {}),
    } as RequestInit).catch((err: unknown) => {
      transportCause = extractTransportCause(err);
      throw err;
    });

  try {
    await assertSafeModelEndpoint(opts.ai.provider, endpoint, Boolean(opts.ai.baseUrl?.trim()));
    watchdog.arm(false);
    const sentThinking = Boolean(buildGeminiThinkingConfig(opts.spec.id, opts.ai.effort));
    let res = await sendGeminiRequest(true);
    phase = "response";
    responseStatus = res.status;

    if (!res.ok) {
      let errText = await readErrorTextBounded(res);
      if (
        res.status === 400 &&
        sentThinking &&
        /INVALID_ARGUMENT|thinking|invalid argument/i.test(errText)
      ) {
        // Retry once cleanly without generationConfig.thinkingConfig for newer/strict Gemini endpoints
        res = await sendGeminiRequest(false);
        responseStatus = res.status;
        if (!res.ok) {
          errText = await readErrorTextBounded(res);
        }
      }
      if (!res.ok) {
        throw toModelRequestError(
          `Gemini API HTTP ${res.status}: ${errText} [request phase: ${phase}]`,
          false,
          secrets,
        );
      }
    }
    if (!res.body) {
      throw toModelRequestError(
        `Gemini response stream missing body. [request phase: ${phase}]`,
        false,
        secrets,
      );
    }

    yield { type: "start", provider: opts.ai.provider, model: opts.spec.id };
    phase = "stream";

    const rawGeminiParts: GeminiCandidatePart[] = [];
    let stopReason = "STOP";
    let usage: ModelStreamUsage | undefined;

    for await (const frame of iterateSseFrames(res.body, watchdog.signal, () => watchdog.arm(true))) {
      if (frame.data === "[DONE]") break;
      let parsed: {
        error?: unknown;
        candidates?: Array<{
          finishReason?: string;
          content?: { parts?: GeminiCandidatePart[] };
        }>;
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          cachedContentTokenCount?: number;
          totalTokenCount?: number;
        };
      };
      try {
        parsed = JSON.parse(frame.data) as typeof parsed;
      } catch {
        continue;
      }

      if (parsed.error) {
        throw toModelRequestError(`Gemini stream error: ${JSON.stringify(parsed.error)} [request phase: stream]`, false, secrets);
      }

      if (parsed.usageMetadata) {
        usage = {
          inputTokens: parsed.usageMetadata.promptTokenCount ?? 0,
          outputTokens: parsed.usageMetadata.candidatesTokenCount ?? 0,
          cacheReadTokens: parsed.usageMetadata.cachedContentTokenCount ?? 0,
          totalTokens: parsed.usageMetadata.totalTokenCount,
        };
      }

      const candidate = parsed.candidates?.[0];
      if (!candidate) continue;
      if (candidate.finishReason) stopReason = candidate.finishReason;

      for (const part of candidate.content?.parts ?? []) {
        rawGeminiParts.push(part);
        if (typeof part.text === "string" && part.text.length > 0) {
          if (part.thought) {
            yield { type: "thinking_delta", thinkingDelta: part.text };
          } else {
            yield { type: "text_delta", textDelta: part.text };
          }
        }
        if (part.functionCall?.name) {
          const sig = part.thoughtSignature ?? part.thought_signature;
          yield {
            type: "tool_call",
            toolCall: {
              id: crypto.randomUUID(),
              name: part.functionCall.name,
              input: part.functionCall.args || {},
              ...(sig ? { thoughtSignature: sig } : {}),
            },
          };
        }
      }
    }

    if (watchdog.timedOut()) {
      throw watchdog.timeoutError("Gemini");
    }

    if (usage) {
      yield { type: "usage", usage };
    }
    yield {
      type: "done",
      stopReason,
      rawGeminiParts: rawGeminiParts.length > 0 ? rawGeminiParts : undefined,
      provider: opts.ai.provider,
      model: opts.spec.id,
    };
  } catch (err) {
    if (opts.signal?.aborted && !watchdog.timedOut()) {
      throw err;
    }
    yield formatStreamErrorEvent({
      err,
      providerLabel: "Gemini",
      watchdog,
      responseStatus,
      transportCause,
      phase,
      secrets,
    });
  } finally {
    watchdog.clear();
  }
}

/**
 * Streams OpenAI Responses API (`/responses`, `stream: true`) with explicit
 * `prompt_cache_breakpoint` and reasoning/function-call incremental delta parsing.
 */
export async function* streamOpenAiResponsesTurn(opts: {
  ai: AiProviderConfig;
  spec: CatalogModelSpec;
  systemText: string;
  ownerContextText?: string;
  systemDynamicSuffix?: string;
  cacheRetention?: "short" | "long";
  promptCacheKey?: string;
  stableCache?: { owner?: string; stable?: string[] };
  moveOwnerFirst?: boolean;
  turns: ConversationTurn[];
  tools: AgentToolDefinition[];
  signal?: AbortSignal;
  timeouts?: StreamTimeouts;
  fetchFn?: typeof fetch;
}): AsyncGenerator<ModelStreamEvent> {
  const fetchImpl = opts.fetchFn ?? fetch;
  const isLocal = opts.ai.provider === "ollama" || opts.ai.provider === "compatible";
  const watchdog = createStreamWatchdog(isLocal, opts.signal, opts.timeouts);
  const endpoint = `${(opts.ai.baseUrl || opts.spec.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "")}/responses`;
  const secrets = opts.ai.apiKey ? [opts.ai.apiKey] : [];
  let phase: "request" | "response" | "stream" = "request";
  let responseStatus: number | undefined;
  let transportCause: string | undefined;

  const roleForInstructions =
    opts.spec.compat?.supportsDeveloperRole === false ? "system" : "developer";
  const explicitCache = opts.spec.compat?.supportsExplicitPromptCacheMode !== false;
  const systemContentParts: Array<Record<string, unknown>> = [
    {
      type: "input_text",
      text: opts.systemText,
      ...(explicitCache ? { prompt_cache_breakpoint: { mode: "explicit" } } : {}),
    },
  ];
  if (opts.ownerContextText) {
    systemContentParts.push({
      type: "input_text",
      text: opts.ownerContextText,
      ...(explicitCache ? { prompt_cache_breakpoint: { mode: "explicit" } } : {}),
    });
  }
  const inputItems: unknown[] = [
    {
      role: roleForInstructions,
      content: systemContentParts,
    },
  ];

  const portableTurns = portableToolCallIds(opts.turns, opts.spec.id);
  const longestStablePrefix = opts.stableCache?.stable?.length
    ? [...new Set(opts.stableCache.stable)].sort((a, b) => a.length - b.length).at(-1)
    : undefined;
  for (const t of portableTurns) {
    if (t.role === "assistant" && t.toolCalls?.length) {
      if (t.text) {
        inputItems.push({ role: "assistant", content: t.text });
      }
      for (const tc of t.toolCalls) {
        inputItems.push({
          type: "function_call",
          call_id: tc.id,
          name: tc.name,
          arguments: JSON.stringify(tc.input),
        });
      }
    } else if (t.role === "user" && t.toolResults?.length) {
      for (const tr of t.toolResults) {
        inputItems.push({
          type: "function_call_output",
          call_id: tr.id,
          output: tr.output,
        });
      }
      if (t.screenshotBase64) {
        inputItems.push({
          role: "user",
          content: [
            { type: "input_text", text: "Current active tab screenshot:" },
            {
              type: "input_image",
              image_url: `data:image/jpeg;base64,${t.screenshotBase64}`,
            },
          ],
        });
      }
    } else if (t.screenshotBase64 || t.images?.length) {
      const content: unknown[] = [{ type: "input_text", text: t.text }];
      if (t.screenshotBase64) {
        content.push({
          type: "input_image",
          image_url: `data:image/jpeg;base64,${t.screenshotBase64}`,
        });
      }
      for (const img of t.images ?? []) {
        content.push({
          type: "input_image",
          image_url: `data:${img.mimeType};base64,${img.data}`,
        });
      }
      inputItems.push({ role: t.role, content });
    } else if (
      longestStablePrefix &&
      t.role === "user" &&
      t.text.startsWith(longestStablePrefix) &&
      t.text.length > longestStablePrefix.length &&
      explicitCache
    ) {
      inputItems.push({
        role: "user",
        content: [
          {
            type: "input_text",
            text: longestStablePrefix,
            prompt_cache_breakpoint: { mode: "explicit" },
          },
          {
            type: "input_text",
            text: t.text.slice(longestStablePrefix.length),
          },
        ],
      });
    } else {
      inputItems.push({ role: t.role, content: t.text });
    }
  }

  // Keep volatile per-step context at the tail so the system + owner + history KV prefix stays warm.
  if (opts.systemDynamicSuffix) {
    inputItems.push({
      role: "user",
      content: [{ type: "input_text", text: opts.systemDynamicSuffix }],
    });
  }

  const responsesThinkingMap = opts.spec.compat?.thinkingLevelMap;
  const effectiveEffort =
    opts.ai.effort &&
    responsesThinkingMap &&
    Object.prototype.hasOwnProperty.call(responsesThinkingMap, opts.ai.effort)
      ? responsesThinkingMap[opts.ai.effort]
      : opts.ai.effort;

  try {
    await assertSafeModelEndpoint(opts.ai.provider, endpoint, Boolean(opts.ai.baseUrl?.trim()));
    watchdog.arm(false);
    const responsesDispatcher = getCloudKeepAliveDispatcher();
    const res = await fetchImpl(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        ...(opts.ai.apiKey ? { Authorization: `Bearer ${opts.ai.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: opts.spec.id,
        stream: true,
        input: inputItems,
        ...(opts.promptCacheKey ? { prompt_cache_key: opts.promptCacheKey } : {}),
        ...(effectiveEffort && effectiveEffort !== "off" && opts.spec.reasoning
          ? { reasoning: { effort: effectiveEffort } }
          : {}),
        tools: opts.tools.map((d) => ({
          type: "function",
          name: d.name,
          description: d.description,
          parameters: d.parameters,
          ...(opts.spec.compat?.supportsStrictMode === false ? { strict: false } : {}),
        })),
      }),
      signal: watchdog.signal,
      ...(responsesDispatcher ? { dispatcher: responsesDispatcher } : {}),
    } as RequestInit).catch((err: unknown) => {
      transportCause = extractTransportCause(err);
      throw err;
    });
    phase = "response";
    responseStatus = res.status;

    if (!res.ok) {
      throw toModelRequestError(
        `OpenAI Responses API HTTP ${res.status}: ${await readErrorTextBounded(res)} [request phase: ${phase}]`,
        false,
        formatSecretList(opts.ai.apiKey),
      );
    }
    if (!res.body) {
      throw toModelRequestError(
        `OpenAI Responses stream missing body. [request phase: ${phase}]`,
        false,
        secrets,
      );
    }

    yield { type: "start", provider: opts.ai.provider, model: opts.spec.id };
    phase = "stream";

    const pendingCalls = new Map<string, { callId: string; name: string; args: string }>();
    let usage: ModelStreamUsage | undefined;
    let stopReason = "completed";

    for await (const frame of iterateSseFrames(res.body, watchdog.signal, () => watchdog.arm(true))) {
      if (frame.data === "[DONE]") break;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(frame.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      const evType = String(parsed.type ?? frame.event ?? "");
      if (evType === "response.failed" || evType === "error") {
        throw toModelRequestError(`OpenAI Responses stream error: ${JSON.stringify(parsed.error ?? parsed)} [request phase: stream]`, false, secrets);
      }
      if (evType === "response.output_text.delta" && typeof parsed.delta === "string") {
        yield { type: "text_delta", textDelta: parsed.delta };
      } else if (
        (evType === "response.reasoning_summary_text.delta" ||
          evType === "response.reasoning_text.delta") &&
        typeof parsed.delta === "string"
      ) {
        yield { type: "thinking_delta", thinkingDelta: parsed.delta };
      } else if (evType === "response.output_item.added") {
        const item = parsed.item as Record<string, unknown> | undefined;
        if (item?.type === "function_call" && typeof item.id === "string") {
          pendingCalls.set(item.id, {
            callId: typeof item.call_id === "string" ? item.call_id : item.id,
            name: typeof item.name === "string" ? item.name : "",
            args: typeof item.arguments === "string" ? item.arguments : "",
          });
        }
      } else if (
        evType === "response.function_call_arguments.delta" &&
        typeof parsed.item_id === "string" &&
        typeof parsed.delta === "string"
      ) {
        const entry = pendingCalls.get(parsed.item_id);
        if (entry) entry.args += parsed.delta;
      } else if (evType === "response.output_item.done") {
        const item = parsed.item as Record<string, unknown> | undefined;
        if (item?.type === "function_call" && typeof item.id === "string") {
          const entry = pendingCalls.get(item.id) ?? {
            callId: typeof item.call_id === "string" ? item.call_id : item.id,
            name: typeof item.name === "string" ? item.name : "",
            args: typeof item.arguments === "string" ? item.arguments : "",
          };
          pendingCalls.delete(item.id);
          if (entry.name) {
            let input: Record<string, unknown> = {};
            try {
              input = entry.args ? (JSON.parse(entry.args) as Record<string, unknown>) : {};
            } catch {
              input = {};
            }
            yield {
              type: "tool_call",
              toolCall: { id: entry.callId, name: entry.name, input },
            };
          }
        }
      } else if (evType === "response.completed") {
        const responseObj = parsed.response as Record<string, unknown> | undefined;
        if (typeof responseObj?.status === "string") stopReason = responseObj.status;
        const u = responseObj?.usage as Record<string, unknown> | undefined;
        if (u) {
          const inputDetails = u.input_tokens_details as Record<string, number> | undefined;
          usage = {
            inputTokens: Number(u.input_tokens ?? 0),
            outputTokens: Number(u.output_tokens ?? 0),
            cacheReadTokens: Number(inputDetails?.cached_tokens ?? 0),
            totalTokens: Number(u.total_tokens ?? 0) || undefined,
          };
        }
      }
    }

    if (watchdog.timedOut()) {
      throw watchdog.timeoutError(opts.ai.provider);
    }
    if (usage) {
      yield { type: "usage", usage };
    }
    yield { type: "done", stopReason, provider: opts.ai.provider, model: opts.spec.id };
  } catch (err) {
    if (opts.signal?.aborted && !watchdog.timedOut()) {
      throw err;
    }
    yield formatStreamErrorEvent({
      err,
      providerLabel: opts.ai.provider,
      watchdog,
      responseStatus,
      transportCause,
      phase,
      secrets,
    });
  } finally {
    watchdog.clear();
  }
}

/**
 * Dispatches streaming turn generation to the matching native provider SSE adapter.
 */
export async function* streamProviderTurn(opts: {
  ai: AiProviderConfig;
  spec: CatalogModelSpec;
  systemText: string;
  ownerContextText?: string;
  systemDynamicSuffix?: string;
  cacheRetention?: "short" | "long";
  promptCacheKey?: string;
  stableCache?: { owner?: string; stable?: string[] };
  moveOwnerFirst?: boolean;
  turns: ConversationTurn[];
  tools: AgentToolDefinition[];
  signal?: AbortSignal;
  timeouts?: StreamTimeouts;
  fetchFn?: typeof fetch;
}): AsyncGenerator<ModelStreamEvent> {
  if (opts.spec.api === "anthropic-messages") {
    yield* streamAnthropicTurn(opts);
    return;
  }
  if (opts.spec.api === "openai-responses") {
    yield* streamOpenAiResponsesTurn(opts);
    return;
  }
  if (opts.spec.api === "google-gemini") {
    yield* streamGeminiTurn(opts);
    return;
  }
  if (opts.spec.api === "claude-acp" || opts.spec.api === "cli-agent") {
    const supportsImages = opts.ai.provider === "antigravity-cli";
    const serializedEntries = opts.turns.map((t) => {
      const parts: string[] = [];
      const images: Array<{ data: string; mimeType: string }> = [];
      const header = t.role.toUpperCase();
      if (t.text.trim()) {
        parts.push(`${header}: ${t.text}`);
      } else {
        parts.push(`${header}:`);
      }
      if (t.screenshotBase64) {
        if (supportsImages) {
          images.push({ data: t.screenshotBase64, mimeType: "image/jpeg" });
          parts.push(
            "[Live webpage screenshot attached as an image block — inspect the actual pixels directly.]",
          );
        } else {
          parts.push(
            "[Screenshot captured in Vizzard, but headless CLI mode is text-only and cannot view image pixels. Rely on tab_read, tab_find_by_text, tab_scroll_until, tab_scroll, or tab_run (frozen page.* RPCs, never bare document/window) instead of calling tab_screenshot.]",
          );
        }
      }
      if (t.toolCalls?.length) {
        for (const tc of t.toolCalls) {
          parts.push(
            `\`\`\`vizzard_tool_call\n${JSON.stringify({ id: tc.id, name: tc.name, input: tc.input })}\n\`\`\``,
          );
        }
      }
      if (t.toolResults?.length) {
        for (const tr of t.toolResults) {
          parts.push(
            `<vizzard_tool_result tool_call_id="${tr.id}" name="${tr.name}" status="${tr.isError ? "error" : "ok"}">\n${tr.output}\n</vizzard_tool_result>`,
          );
        }
      }
      return { role: t.role, text: parts.join("\n"), ...(images.length > 0 ? { images } : {}) };
    });

    const latestImages = [...serializedEntries]
      .reverse()
      .find((e) => e.images && e.images.length > 0)?.images;

    const promptText = [
      opts.systemText,
      opts.ownerContextText,
      opts.systemDynamicSuffix,
      formatVizzardCliToolsSection(opts.tools, { supportsImages }),
      ...serializedEntries.map((e) => e.text),
      "ASSISTANT:",
    ]
      .filter(Boolean)
      .join("\n\n");
    const systemSignature = [opts.systemText, opts.ownerContextText || ""].join("\n---\n");
    yield* new ClaudeAcpHost().streamPrompt({
      agentProvider: opts.ai.provider,
      executablePath: opts.ai.cliExecutablePath || opts.ai.claudeExecutablePath,
      model: opts.spec.id,
      effort: opts.ai.effort,
      apiKey: opts.ai.apiKey,
      prompt: promptText,
      ...(latestImages?.length ? { images: latestImages } : {}),
      tools: opts.tools,
      streamEvents: true,
      signal: opts.signal,
      ...(opts.promptCacheKey
        ? {
            persistent: {
              sessionKey: opts.promptCacheKey,
              systemSignature,
              dynamicSuffix: opts.systemDynamicSuffix,
              serializedTurns: serializedEntries,
            },
          }
        : {}),
    });
    return;
  }
  yield* streamOpenAiChatTurn(opts);
}

/**
 * Collects a normalized ModelStreamEvent iterable into a complete ModelTurnResponse,
 * firing optional live delta callbacks as tokens stream in.
 */
export async function collectStreamedTurn(
  stream: AsyncIterable<ModelStreamEvent>,
  callbacks?: {
    onTextDelta?: (accumulatedText: string, delta: string) => void;
    onThinkingDelta?: (accumulatedThinking: string, delta: string) => void;
  },
): Promise<ModelTurnResponse> {
  const texts: string[] = [];
  const thoughts: string[] = [];
  const toolCalls: ModelTurnResponse["toolCalls"] = [];
  let rawGeminiParts: GeminiCandidatePart[] | undefined;
  let usage: ModelStreamUsage | undefined;
  let stopReason: string | undefined;
  let model: string | undefined;
  let provider: string | undefined;

  for await (const ev of stream) {
    if (ev.type === "start") {
      model = ev.model ?? model;
      provider = ev.provider ?? provider;
    } else if (ev.type === "text_delta" && ev.textDelta) {
      texts.push(ev.textDelta);
      callbacks?.onTextDelta?.(texts.join(""), ev.textDelta);
    } else if (ev.type === "thinking_delta" && ev.thinkingDelta) {
      thoughts.push(ev.thinkingDelta);
      callbacks?.onThinkingDelta?.(thoughts.join(""), ev.thinkingDelta);
    } else if (ev.type === "tool_call" && ev.toolCall?.name) {
      toolCalls.push({
        id: ev.toolCall.id || crypto.randomUUID(),
        name: ev.toolCall.name,
        input: ev.toolCall.input ?? {},
        ...(ev.toolCall.thoughtSignature
          ? { thoughtSignature: ev.toolCall.thoughtSignature }
          : {}),
      });
    } else if (ev.type === "usage" && ev.usage) {
      usage = ev.usage;
    } else if (ev.type === "done") {
      stopReason = ev.stopReason;
      model = ev.model ?? model;
      provider = ev.provider ?? provider;
      if (Array.isArray(ev.rawGeminiParts)) {
        rawGeminiParts = ev.rawGeminiParts as GeminiCandidatePart[];
      }
    } else if (ev.type === "error") {
      throw ev.error ?? toModelRequestError("Model stream failed.");
    }
  }

  return {
    text: texts.join(""),
    ...(thoughts.length > 0 ? { thinkingText: thoughts.join("") } : {}),
    toolCalls,
    ...(rawGeminiParts ? { rawGeminiParts } : {}),
    ...(usage ? { usage } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(model ? { model } : {}),
    ...(provider ? { provider } : {}),
  };
}
