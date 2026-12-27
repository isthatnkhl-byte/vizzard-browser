import type { AiBackupModelConfig, AiProviderConfig, AiProviderKind } from "../../../shared/types";
import { CLI_AGENT_PRESETS, isCliAgentProvider } from "./claudeAcpHost";
import type { ModelChoice, ModelCompatQuirks, ModelEffort } from "../ports";

import { redactSecretText } from "./failureTaxonomy";

export const EFFORT_LADDER = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly ModelEffort[];

export const modelIdPattern = /^[a-zA-Z0-9@][a-zA-Z0-9_./:@+-]{0,199}$/;
export const specialistPattern =
  /(?:^|[-_/.:])(?:image|audio|tts|live|embed(?:ding)?s?|rerank|moderation|safeguard|guard|search|research|computer-use|voxtral|imagen|veo|sora|lyria|chirp|nano-banana|dall-e|whisper|realtime|transcribe|robotics)(?:[-_/.:]|$)/i;

export function isValidModelId(id: string): boolean {
  return (
    modelIdPattern.test(id) &&
    id.split("/").every((part) => part !== "." && part !== "..")
  );
}

export function effortRank(level: ModelEffort): number {
  return EFFORT_LADDER.indexOf(level);
}

export function lightestEffort(efforts: ModelEffort[]): ModelEffort {
  return (
    efforts.find((level) => ["off", "minimal", "low", "medium"].includes(level)) ??
    efforts[0] ??
    "off"
  );
}

export function checkEffort(efforts: ModelEffort[]): ModelEffort {
  return efforts.includes("medium") ? "medium" : efforts[0] ?? "off";
}

/**
 * Selects a lighter reasoning effort strictly below `current` (`low -> medium -> minimal`)
 * for background / delegate turns, while clamping compaction explicitly to `'off'`.
 */
export function lighterEffort(
  efforts: ModelEffort[],
  current: ModelEffort,
  purpose: "background" | "delegate" | "compaction" = "background",
): ModelEffort {
  if (purpose === "compaction") {
    return "off";
  }
  const available = efforts.length > 0 ? efforts : ["off", "minimal", "low", "medium", "high"];
  const chosen = effortRank(current);
  const target = (["low", "medium", "minimal"] as const).find(
    (level) => available.includes(level) && (chosen < 0 || effortRank(level) < chosen),
  );
  if (target) {
    return target;
  }
  return available.includes(current) ? current : (available[0] as ModelEffort);
}

const thinkingLevels = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function effortMap(offered: readonly unknown[]): Record<string, string | null> {
  return Object.fromEntries(
    EFFORT_LADDER.map((level) => {
      const value = level === "off" ? "none" : level;
      return [level, offered.includes(value) ? value : null];
    }),
  );
}

export interface CatalogModelSpec {
  id: string;
  name: string;
  provider: AiProviderKind | string;
  baseUrl?: string;
  api:
    | "anthropic-messages"
    | "openai-completions"
    | "openai-responses"
    | "google-gemini"
    | "claude-acp"
    | "cli-agent";
  reasoning: boolean;
  images: boolean;
  contextWindow: number;
  maxTokens: number;
  efforts: ModelEffort[];
  supportsCacheControl?: boolean;
  compat?: ModelCompatQuirks;
}

/**
 * Applies provider/model compatibility quirks for known endpoints.
 */
export function supportedModel(spec: CatalogModelSpec): CatalogModelSpec {
  if (spec.provider === "groq" && spec.id.startsWith("qwen/")) {
    return {
      ...spec,
      compat: { ...spec.compat, supportsDeveloperRole: false },
    };
  }
  if (spec.provider === "openrouter" && spec.id === "xiaomi/mimo-v2.6-flash") {
    return {
      ...spec,
      compat: { ...spec.compat, supportsStrictMode: false },
    };
  }
  if (spec.provider === "openrouter" && spec.id === "openrouter/free") {
    return {
      ...spec,
      efforts: spec.efforts.includes("minimal") ? spec.efforts : ["minimal", ...spec.efforts],
      compat: {
        ...spec.compat,
        thinkingLevelMap: { ...spec.compat?.thinkingLevelMap, off: null },
      },
    };
  }
  if (
    (spec.provider === "compatible" || spec.provider === "ollama") &&
    spec.compat?.thinkingLevelMap?.high === "true"
  ) {
    return {
      ...spec,
      compat: {
        ...spec.compat,
        thinkingLevelMap: { ...spec.compat.thinkingLevelMap, high: "high" },
      },
    };
  }
  return spec;
}

const KNOWN_MODELS: CatalogModelSpec[] = [
  {
    id: "claude-sonnet-4-5",
    name: "Claude Sonnet 4.5",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    api: "anthropic-messages",
    reasoning: true,
    images: true,
    contextWindow: 200_000,
    maxTokens: 16_384,
    efforts: ["off", "low", "medium", "high", "max"],
    supportsCacheControl: true,
  },
  {
    id: "claude-opus-4-1",
    name: "Claude Opus 4.1",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    api: "anthropic-messages",
    reasoning: true,
    images: true,
    contextWindow: 200_000,
    maxTokens: 16_384,
    efforts: ["off", "low", "medium", "high", "max"],
    supportsCacheControl: true,
  },
  {
    id: "claude-haiku-4-5",
    name: "Claude Haiku 4.5",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    api: "anthropic-messages",
    reasoning: true,
    images: true,
    contextWindow: 200_000,
    maxTokens: 8_192,
    efforts: ["off", "low", "medium", "high"],
    supportsCacheControl: true,
  },
  {
    id: "gpt-4o",
    name: "GPT-4o",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    api: "openai-completions",
    reasoning: false,
    images: true,
    contextWindow: 128_000,
    maxTokens: 16_384,
    efforts: ["off"],
    compat: { supportsExplicitPromptCacheMode: true },
  },
  {
    id: "gpt-4o-mini",
    name: "GPT-4o Mini",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    api: "openai-completions",
    reasoning: false,
    images: true,
    contextWindow: 128_000,
    maxTokens: 16_384,
    efforts: ["off"],
    compat: { supportsExplicitPromptCacheMode: true },
  },
  {
    id: "o3-mini",
    name: "o3-mini",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    api: "openai-responses",
    reasoning: true,
    images: false,
    contextWindow: 200_000,
    maxTokens: 32_768,
    efforts: ["low", "medium", "high"],
    compat: { supportsExplicitPromptCacheMode: true },
  },
  {
    id: "gpt-5",
    name: "GPT-5",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    api: "openai-responses",
    reasoning: true,
    images: true,
    contextWindow: 400_000,
    maxTokens: 32_768,
    efforts: ["minimal", "low", "medium", "high"],
    compat: { supportsExplicitPromptCacheMode: true },
  },
  {
    id: "gemini-2.5-flash",
    name: "Gemini 2.5 Flash",
    provider: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com",
    api: "google-gemini",
    reasoning: true,
    images: true,
    contextWindow: 1_048_576,
    maxTokens: 16_384,
    efforts: ["off", "minimal", "low", "medium", "high"],
  },
  {
    id: "gemini-2.5-pro",
    name: "Gemini 2.5 Pro",
    provider: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com",
    api: "google-gemini",
    reasoning: true,
    images: true,
    contextWindow: 1_048_576,
    maxTokens: 32_768,
    efforts: ["low", "medium", "high"],
  },
];

export interface OllamaShowData {
  capabilities?: string[];
  model_info: Record<string, unknown>;
  parameters: string;
  thinking?: { values: Array<string | boolean> };
}

export function validateOllamaShowPayload(raw: unknown): OllamaShowData | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const capabilities = Array.isArray(obj.capabilities)
    ? obj.capabilities.filter((c): c is string => typeof c === "string")
    : undefined;
  const model_info =
    obj.model_info && typeof obj.model_info === "object" && !Array.isArray(obj.model_info)
      ? (obj.model_info as Record<string, unknown>)
      : {};
  const parameters = typeof obj.parameters === "string" ? obj.parameters : "";
  const rawThinking = obj.thinking as Record<string, unknown> | undefined;
  const thinking =
    rawThinking &&
    typeof rawThinking === "object" &&
    Array.isArray(rawThinking.values)
      ? {
          values: rawThinking.values.filter(
            (v): v is string | boolean => typeof v === "string" || typeof v === "boolean",
          ),
        }
      : undefined;
  return { capabilities, model_info, parameters, thinking };
}

export interface OllamaModelCapabilities {
  usable?: boolean;
  images?: boolean;
  contextWindow?: number;
  thinkingLevelMap?: Record<string, string | null>;
}

/**
 * Parses Ollama `/api/show` payload for `tools`, `vision`, `thinking`, `.context_length`, and `num_ctx`.
 */
export function parseOllamaShow(raw: unknown): OllamaModelCapabilities {
  const show = validateOllamaShowPayload(raw);
  if (!show) return {};
  const trained = Object.entries(show.model_info).find(
    ([key, value]) => key.endsWith(".context_length") && typeof value === "number" && value > 0,
  )?.[1] as number | undefined;
  const configured = Number(/^num_ctx\s+(\d+)$/m.exec(show.parameters)?.[1]) || undefined;
  const contextWindow = Math.min(trained ?? Infinity, configured ?? Infinity);
  const values = show.thinking?.values.map((value) => (value === false ? "none" : value));
  const thinkingLevelMap =
    show.capabilities?.includes("thinking") === false || !values
      ? show.capabilities?.includes("thinking")
        ? effortMap(["low", "medium", "high"])
        : undefined
      : thinkingLevels.some((level) => values.includes(level))
        ? effortMap(values)
        : values.includes(true)
          ? effortMap([...values, "high"])
          : undefined;
  return {
    usable: show.capabilities?.includes("tools"),
    images: show.capabilities?.includes("vision"),
    contextWindow: Number.isFinite(contextWindow) ? contextWindow : undefined,
    thinkingLevelMap,
  };
}

/**
 * Queries an Ollama endpoint's `/api/show` to resolve local capabilities and context length.
 */
export async function probeOllamaCapabilities(
  baseUrl: string,
  model: string,
  signal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<OllamaModelCapabilities> {
  const origin = baseUrl.replace(/\/v1\/?$/, "").replace(/\/$/, "") || "http://127.0.0.1:11434";
  try {
    const res = await fetchFn(`${origin}/api/show`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model }),
      signal: signal ?? AbortSignal.timeout(10_000),
    });
    if (!res.ok) return {};
    return parseOllamaShow(await res.json());
  } catch {
    return {};
  }
}

export function assistantModelId(id: string): boolean {
  return modelIdPattern.test(id) && !specialistPattern.test(id);
}

export function defaultBaseUrlForProvider(provider: AiProviderKind | string): string {
  if (isCliAgentProvider(provider)) return "";
  switch (provider) {
    case "anthropic":
      return "https://api.anthropic.com";
    case "gemini":
      return "https://generativelanguage.googleapis.com";
    case "ollama":
      return "http://127.0.0.1:11434/v1";
    case "openrouter":
      return "https://openrouter.ai/api/v1";
    case "groq":
      return "https://api.groq.com/openai/v1";
    case "compatible":
      return "http://127.0.0.1:1234/v1";
    case "openai":
    default:
      return "https://api.openai.com/v1";
  }
}

export function defaultModelForProvider(provider: AiProviderKind | string): string {
  if (isCliAgentProvider(provider)) {
    return CLI_AGENT_PRESETS[provider].defaultModel;
  }
  switch (provider) {
    case "anthropic":
      return "claude-sonnet-4-5";
    case "gemini":
      return "gemini-2.5-flash";
    case "ollama":
      return "llama3.1";
    case "openrouter":
      return "anthropic/claude-sonnet-4.5";
    case "groq":
      return "llama-3.3-70b-versatile";
    case "compatible":
      return "local-model";
    case "openai":
    default:
      return "gpt-4o";
  }
}

function inferApi(provider: AiProviderKind | string, modelId: string): CatalogModelSpec["api"] {
  if (provider === "anthropic") return "anthropic-messages";
  if (provider === "gemini") return "google-gemini";
  if (provider === "claude-acp") return "claude-acp";
  if (isCliAgentProvider(provider)) return "cli-agent";
  if (provider === "openai" && /^(?:gpt-5|o1|o3|o4)/.test(modelId)) {
    return "openai-responses";
  }
  return "openai-completions";
}

/**
 * Resolves a CatalogModelSpec for a primary or backup config with compatibility quirks applied.
 */
function inferFallbackContextWindow(provider: AiProviderKind | string, modelId: string): number {
  if (provider === "gemini" || /(^|\/|-)gemini(?:-|$)/i.test(modelId)) {
    return 1_048_576;
  }
  if (provider === "anthropic" || /(^|\/|-)claude(?:-|$)/i.test(modelId)) {
    return 200_000;
  }
  return 128_000;
}

export function resolveModelSpec(cfg: {
  provider: AiProviderKind | string;
  model: string;
  baseUrl?: string;
  contextWindow?: number;
  images?: boolean;
}): CatalogModelSpec {
  const modelId = (cfg.model || "").trim() || defaultModelForProvider(cfg.provider);
  const known = KNOWN_MODELS.find(
    (m) => m.provider === cfg.provider && m.id === modelId,
  );
  const base: CatalogModelSpec = known
    ? {
        ...known,
        baseUrl: cfg.baseUrl?.trim() || known.baseUrl,
        contextWindow: cfg.contextWindow ?? known.contextWindow,
        images: cfg.images ?? known.images,
      }
    : {
        id: modelId,
        name: modelId,
        provider: cfg.provider,
        baseUrl: cfg.baseUrl?.trim() || defaultBaseUrlForProvider(cfg.provider),
        api: inferApi(cfg.provider, modelId),
        reasoning: cfg.provider === "anthropic" || cfg.provider === "gemini" || cfg.provider === "openrouter",
        images: cfg.images ?? cfg.provider !== "ollama",
        contextWindow: cfg.contextWindow ?? inferFallbackContextWindow(cfg.provider, modelId),
        maxTokens: 16_384,
        efforts: ["off", "minimal", "low", "medium", "high"],
        supportsCacheControl: cfg.provider === "anthropic",
      };
  return supportedModel(base);
}

export function resolveCandidateConfigs(ai: AiProviderConfig): Array<{
  index: number;
  config: AiProviderConfig;
  spec: CatalogModelSpec;
}> {
  const list: Array<{
    index: number;
    config: AiProviderConfig;
    spec: CatalogModelSpec;
  }> = [
    {
      index: 0,
      config: ai,
      spec: resolveModelSpec(ai),
    },
  ];
  const backups: AiBackupModelConfig[] = Array.isArray(ai.backups) ? ai.backups : [];
  backups.forEach((backup, idx) => {
    if (!backup.model?.trim()) return;
    const merged: AiProviderConfig = {
      ...ai,
      provider: backup.provider,
      model: backup.model,
      apiKey: backup.apiKey !== undefined ? backup.apiKey : ai.apiKey,
      baseUrl: backup.baseUrl !== undefined ? backup.baseUrl : undefined,
      effort: backup.effort ?? ai.effort,
      contextWindow: backup.contextWindow,
    };
    list.push({
      index: idx + 1,
      config: merged,
      spec: resolveModelSpec({
        ...merged,
        images: backup.images,
      }),
    });
  });
  return list;
}

export function toModelChoice(spec: CatalogModelSpec): ModelChoice {
  return {
    id: spec.id,
    name: spec.name,
    contextWindow: spec.contextWindow,
    maxTokens: spec.maxTokens,
    images: spec.images,
    efforts: spec.efforts,
    supportsCacheControl: spec.supportsCacheControl,
    compat: spec.compat,
  };
}

export function assistantModels(specs: readonly CatalogModelSpec[]): CatalogModelSpec[] {
  return specs.filter((m) => assistantModelId(m.id));
}

export function discoveryCause(error: unknown, secrets: readonly string[] = []): string {
  if (error instanceof Error && error.name === "TimeoutError") {
    return "the request timed out";
  }
  let cause: unknown = error;
  let detail = "";
  for (let depth = 0; depth < 4 && cause instanceof Error; depth++) {
    const code = (cause as Error & { code?: unknown }).code;
    if (
      typeof code === "string" &&
      code.length <= 64 &&
      /^(?:E[A-Z_]+|UND_ERR_[A-Z_]+)$/.test(code)
    ) {
      return `the connection failed (${code})`;
    }
    if (cause.message && cause.message !== "fetch failed") {
      detail = cause.message;
    }
    cause = cause.cause;
  }
  const reason = redactSecretText(detail, secrets).trim();
  if (error instanceof SyntaxError) return "it returned an invalid model list";
  return reason && reason !== "[redacted]"
    ? reason.slice(0, 2000)
    : "the connection failed";
}

export interface DiscoveredModelEntry {
  id: string;
  name?: string;
  contextWindow?: number;
  images?: boolean;
  reasoning?: boolean;
  usable?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
}

/**
 * Queries live provider model catalogs (Anthropic, OpenAI, Gemini, OpenRouter, Groq,
 * Ollama `/api/tags` + `/api/show`, Compatible) filtering out non-assistant specialist models
 * and redacting secrets from any transport/HTTP failure.
 */
export async function fetchProviderCatalog(opts: {
  provider: AiProviderKind | string;
  apiKey?: string;
  baseUrl?: string;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}): Promise<CatalogModelSpec[]> {
  const fetchImpl = opts.fetchFn ?? fetch;
  const secrets = opts.apiKey ? [opts.apiKey] : [];
  const base = (opts.baseUrl?.trim() || defaultBaseUrlForProvider(opts.provider)).replace(/\/$/, "");
  const headers: Record<string, string> = {};
  if (opts.apiKey) {
    if (opts.provider === "anthropic") {
      headers["x-api-key"] = opts.apiKey;
      headers["anthropic-version"] = "2023-06-01";
    } else if (opts.provider === "gemini") {
      headers["x-goog-api-key"] = opts.apiKey;
    } else {
      headers.Authorization = `Bearer ${opts.apiKey}`;
    }
  }

  const readJson = async (url: string): Promise<unknown> => {
    const res = await fetchImpl(url, {
      headers,
      redirect: "error",
      signal: opts.signal ?? AbortSignal.timeout(15_000),
    }).catch((err: unknown) => {
      throw new Error(
        `${opts.provider} couldn't load its models: ${discoveryCause(err, [...secrets, url])}`,
      );
    });
    if (!res.ok) {
      const text = redactSecretText(await res.text().catch(() => ""), [...secrets, url]);
      throw new Error(
        `${opts.provider} model discovery failed (HTTP ${res.status})${text ? `: ${text.slice(0, 500)}` : ""}`,
      );
    }
    return res.json().catch((err: unknown) => {
      throw new Error(
        `${opts.provider} couldn't load its models: ${discoveryCause(err, [...secrets, url])}`,
      );
    });
  };

  const results: CatalogModelSpec[] = [];

  if (opts.provider === "ollama") {
    const origin = base.replace(/\/v1$/, "");
    const data = (await readJson(`${origin}/api/tags`)) as {
      models?: Array<{ name?: string; model?: string }>;
    };
    const entries = Array.isArray(data?.models) ? data.models : [];
    for (const item of entries.slice(0, 100)) {
      const id = (item.name || item.model || "").trim();
      if (!id || !isValidModelId(id) || !assistantModelId(id)) continue;
      const caps = await probeOllamaCapabilities(origin, id, opts.signal, fetchImpl);
      if (caps.usable === false) continue;
      const spec = resolveModelSpec({
        provider: "ollama",
        model: id,
        baseUrl: `${origin}/v1`,
        contextWindow: caps.contextWindow,
        images: caps.images,
      });
      results.push(
        supportedModel({
          ...spec,
          reasoning: Boolean(caps.thinkingLevelMap),
          compat: {
            ...spec.compat,
            ...(caps.thinkingLevelMap ? { thinkingLevelMap: caps.thinkingLevelMap } : {}),
          },
        }),
      );
    }
    return results;
  }

  if (opts.provider === "gemini") {
    const origin = base.replace(/\/v1beta$/, "");
    let pageToken: string | undefined;
    const seenTokens = new Set<string>();
    const ids = new Set<string>();
    for (let page = 0; page < 10; page++) {
      const qs = new URLSearchParams();
      if (pageToken) qs.set("pageToken", pageToken);
      const query = qs.toString();
      const data = (await readJson(`${origin}/v1beta/models${query ? `?${query}` : ""}`)) as {
        models?: Array<{ name?: string; supportedGenerationMethods?: string[]; inputTokenLimit?: number }>;
        nextPageToken?: string;
      };
      for (const m of data?.models ?? []) {
        if (
          m.name?.startsWith("models/") &&
          Array.isArray(m.supportedGenerationMethods) &&
          m.supportedGenerationMethods.includes("generateContent")
        ) {
          const id = m.name.slice("models/".length);
          if (isValidModelId(id) && assistantModelId(id) && !ids.has(id)) {
            ids.add(id);
            results.push(
              resolveModelSpec({
                provider: "gemini",
                model: id,
                baseUrl: origin,
                contextWindow: m.inputTokenLimit,
              }),
            );
          }
        }
      }
      pageToken = data?.nextPageToken;
      if (!pageToken || seenTokens.has(pageToken)) break;
      seenTokens.add(pageToken);
    }
    return results;
  }

  const endpoint =
    opts.provider === "anthropic"
      ? `${base.replace(/\/v1$/, "")}/v1/models`
      : opts.provider === "openrouter"
        ? `${base}/models`
        : `${base}/models`;
  const payload = (await readJson(endpoint)) as {
    data?: Array<{
      id?: string;
      name?: string;
      display_name?: string;
      active?: boolean;
      context_length?: number;
      architecture?: { input_modalities?: string[] };
      supported_parameters?: string[];
    }>;
  };
  const items = Array.isArray(payload?.data) ? payload.data : [];
  const seen = new Set<string>();
  for (const m of items) {
    const id = (m.id || "").trim();
    if (!id || m.active === false || !isValidModelId(id) || !assistantModelId(id) || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const images = m.architecture?.input_modalities
      ? m.architecture.input_modalities.includes("image")
      : undefined;
    const spec = resolveModelSpec({
      provider: opts.provider,
      model: id,
      baseUrl: base,
      contextWindow: typeof m.context_length === "number" ? m.context_length : undefined,
      images,
    });
    results.push({
      ...spec,
      name: (m.display_name || m.name || spec.name).trim(),
    });
  }
  return results;
}
