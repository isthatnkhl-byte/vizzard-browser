import type { AiBackupModelConfig, AiProviderConfig, BrowserSettings } from "../../../shared/types";
import { z } from "zod";
import { isPublicAddress } from "../network/ssrfGuard";
import net from "node:net";

export const MASKED_SECRET_SENTINEL = "********";

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const DAEMON_ALLOWED_TOP_LEVEL_KEYS = new Set([
  "theme",
  "accentPreset",
  "customAccentHex",
  "searchEngine",
  "showBookmarksBar",
  "mobileEmulation",
  "hibernationTimeoutMinutes",
  "autoPipOnTabSwitch",
  "mechanicalKeySounds",
  "tabLayout",
  "voice",
  "ai",
]);

const DAEMON_ALLOWED_AI_KEYS = new Set([
  "provider",
  "model",
  "fastModel",
  "apiKey",
  "baseUrl",
  "effort",
  "backups",
  "contextWindow",
  "includeActiveTabScreenshot",
]);

const DAEMON_ALLOWED_BACKUP_KEYS = new Set([
  "provider",
  "model",
  "apiKey",
  "baseUrl",
  "effort",
  "contextWindow",
  "images",
]);

const LOCAL_HTTP_AI_PROVIDERS = new Set(["ollama", "compatible"]);

const BAD_EXECUTABLE_CHAR_RE = /[%!"()\r\n\0&|;^$<>=`]/;

const AI_PROVIDER_SCHEMA = z.enum([
  "anthropic",
  "openai",
  "gemini",
  "ollama",
  "openrouter",
  "groq",
  "compatible",
  "antigravity-cli",
  "claude-acp",
  "codex-cli",
  "gemini-cli",
  "opencode-cli",
  "custom-cli",
]);

const AI_EFFORT_SCHEMA = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const DAEMON_TOP_LEVEL_FIELD_SCHEMAS: Record<string, z.ZodTypeAny> = {
  theme: z.enum(["dark", "light"]),
  accentPreset: z.enum([
    "violet",
    "cobalt",
    "emerald",
    "indigo",
    "amber",
    "rose",
    "teal",
    "crimson",
    "slate",
    "sage",
    "lavender",
    "copper",
    "aurora",
    "sunset",
    "ocean",
    "prism",
  ]),
  customAccentHex: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  searchEngine: z.enum(["google", "duckduckgo", "bing"]),
  showBookmarksBar: z.boolean(),
  mobileEmulation: z.enum(["none", "android", "ios"]),
  hibernationTimeoutMinutes: z.number().finite().min(0).max(1440),
  autoPipOnTabSwitch: z.boolean(),
  mechanicalKeySounds: z.boolean(),
  tabLayout: z.enum(["left", "top"]),
  voice: z
    .object({
      replyMode: z.enum(["off", "voice_only", "always"]),
      voice: z.string().trim().min(1).max(128),
      rate: z.number().finite().min(0.5).max(2.0),
      autoSend: z.boolean(),
    })
    .strict(),
};

const DAEMON_AI_FIELD_SCHEMAS: Record<string, z.ZodTypeAny> = {
  provider: AI_PROVIDER_SCHEMA,
  model: z.string().trim().min(1).max(200),
  fastModel: z.string().trim().max(200),
  effort: AI_EFFORT_SCHEMA,
  contextWindow: z.number().finite().int().min(1024).max(10_000_000),
  includeActiveTabScreenshot: z.boolean(),
  images: z.boolean(),
};

function validateWithSchema(schema: z.ZodTypeAny, value: unknown, fieldName: string): unknown {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw badRequest(`Invalid value for "${fieldName}": ${issue?.message ?? "validation failed"}.`);
  }
  return parsed.data;
}

function badRequest(message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function assertNoDangerousObjectKeys(value: unknown, depth = 0): void {
  if (depth > 8) {
    throw badRequest("Settings payload nesting exceeds maximum allowed depth.");
  }
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) assertNoDangerousObjectKeys(item, depth + 1);
    return;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (DANGEROUS_KEYS.has(key)) {
      throw badRequest(`Forbidden object key "${key}".`);
    }
    assertNoDangerousObjectKeys((value as Record<string, unknown>)[key], depth + 1);
  }
}

export function isLoopbackHostname(hostname: string): boolean {
  const clean = hostname.trim().replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!clean) return false;
  if (clean === "localhost" || clean.endsWith(".localhost")) return true;
  if (clean === "::1" || clean === "0:0:0:0:0:0:0:1") return true;
  if (clean.startsWith("::ffff:")) {
    const mapped = clean.slice(7);
    if (mapped.startsWith("127.")) return true;
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1]!, 16);
      if ((hi >> 8) === 127) return true;
    }
  }
  return net.isIP(clean) === 4 && clean.startsWith("127.");
}

export function normalizeBaseUrlOrigin(rawBaseUrl: unknown): string | null {
  if (typeof rawBaseUrl !== "string") return null;
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

export function validateAiBaseUrl(provider: string, rawBaseUrl: unknown): string | undefined {
  if (rawBaseUrl === undefined || rawBaseUrl === null) return undefined;
  if (typeof rawBaseUrl !== "string") {
    throw badRequest("ai.baseUrl must be a string.");
  }
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest("ai.baseUrl is not a valid URL.");
  }
  if (parsed.username || parsed.password) {
    throw badRequest("ai.baseUrl must not include embedded credentials.");
  }
  const loopback = isLoopbackHostname(parsed.hostname);
  if (parsed.protocol === "http:") {
    if (!loopback || !LOCAL_HTTP_AI_PROVIDERS.has(provider)) {
      throw badRequest("Plaintext http:// ai.baseUrl is only permitted for loopback ollama/compatible endpoints.");
    }
  } else if (parsed.protocol !== "https:") {
    throw badRequest("ai.baseUrl must use https:// (or loopback http:// for local providers).");
  }
  const cleanHost = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!loopback && net.isIP(cleanHost) !== 0 && !isPublicAddress(cleanHost)) {
    throw badRequest("ai.baseUrl must not target private, link-local, or cloud metadata IP addresses.");
  }
  if (
    cleanHost === "169.254.169.254" ||
    cleanHost === "metadata.google.internal" ||
    cleanHost.endsWith(".internal") ||
    cleanHost.endsWith(".local") ||
    cleanHost === "localtest.me" ||
    cleanHost.endsWith(".localtest.me") ||
    cleanHost === "lvh.me" ||
    cleanHost.endsWith(".lvh.me") ||
    cleanHost === "vcap.me" ||
    cleanHost.endsWith(".vcap.me") ||
    cleanHost === "traefik.me" ||
    cleanHost.endsWith(".traefik.me") ||
    cleanHost === "rbndr.us" ||
    cleanHost.endsWith(".rbndr.us") ||
    cleanHost.endsWith(".nip.io") ||
    cleanHost.endsWith(".sslip.io") ||
    cleanHost.endsWith(".xip.io")
  ) {
    throw badRequest("ai.baseUrl must not target internal, metadata, or DNS-rebinding hosts.");
  }
  return trimmed;
}

export function sanitizeSettingsForClient(settings: BrowserSettings): BrowserSettings {
  const ai = settings.ai;
  const safeBackups = Array.isArray(ai?.backups)
    ? ai.backups.map((backup) => ({
        ...backup,
        ...(backup.apiKey ? { apiKey: MASKED_SECRET_SENTINEL } : {}),
      }))
    : ai?.backups;
  return {
    ...settings,
    ai: {
      ...ai,
      apiKey: ai?.apiKey ? MASKED_SECRET_SENTINEL : "",
      ...(safeBackups !== undefined ? { backups: safeBackups } : {}),
    },
  };
}

function validateExecutablePathField(value: unknown, fieldName: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw badRequest(`${fieldName} must be a string.`);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 512) {
    throw badRequest(`${fieldName} exceeds maximum length.`);
  }
  if (BAD_EXECUTABLE_CHAR_RE.test(trimmed)) {
    throw badRequest(`${fieldName} contains disallowed characters.`);
  }
  if (trimmed.replace(/\\/g, "/").startsWith("//")) {
    throw badRequest(`${fieldName} must not reference network UNC paths.`);
  }
  if (/[. ]$/.test(trimmed)) {
    throw badRequest(`${fieldName} must not end with trailing dots or spaces.`);
  }
  const withoutDrive = trimmed.replace(/^[A-Za-z]:/, "");
  if (withoutDrive.includes(":")) {
    throw badRequest(`${fieldName} must not contain alternate data streams.`);
  }
  if (/\.(?:cmd|bat|ps1|psm1|psd1|vbs|vbe|js|jse|wsf|wsh|hta|com|msi|scr|pif|lnk|reg)$/i.test(trimmed)) {
    throw badRequest(`${fieldName} must point directly to a native executable rather than a script or shell wrapper.`);
  }
  const baseName = trimmed.replace(/^.*[\\/]/, "").replace(/^[A-Za-z]:/, "");
  if (/~\d+(?:\.|$)/i.test(baseName)) {
    throw badRequest(`${fieldName} must not use 8.3 short filename aliases.`);
  }
  if (/^(?:cmd|powershell|powershell_ise|pwsh|bash|sh|zsh|fish|dash|wsl|mshta|rundll32|regsvr32|wscript|cscript|certutil|bitsadmin|forfiles|wmic|wt|conhost|explorer|msbuild|installutil|curl|ssh)(?:\.(?:exe|com))?$/i.test(baseName)) {
    throw badRequest(`${fieldName} cannot point directly to a shell or system LOLBin interpreter.`);
  }
  return trimmed;
}

function resolveMergedBackups(
  prevBackups: AiBackupModelConfig[] | undefined,
  rawBackups: unknown,
  isDaemon: boolean,
): AiBackupModelConfig[] | undefined {
  if (rawBackups === undefined) return prevBackups;
  if (!Array.isArray(rawBackups)) {
    throw badRequest("ai.backups must be an array.");
  }
  if (rawBackups.length > 16) {
    throw badRequest("ai.backups cannot exceed 16 entries.");
  }
  const prevList = Array.isArray(prevBackups) ? prevBackups : [];
  return rawBackups.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw badRequest(`ai.backups[${idx}] must be a plain object.`);
    }
    if (isDaemon) {
      for (const k of Object.keys(item)) {
        if (!DAEMON_ALLOWED_BACKUP_KEYS.has(k)) {
          throw badRequest(`Setting "ai.backups[].${k}" cannot be modified via daemon API.`);
        }
      }
    }
    const providerRaw = isDaemon
      ? validateWithSchema(DAEMON_AI_FIELD_SCHEMAS.provider, item.provider, `ai.backups[${idx}].provider`)
      : item.provider;
    const modelRaw = isDaemon
      ? validateWithSchema(DAEMON_AI_FIELD_SCHEMAS.model, item.model, `ai.backups[${idx}].model`)
      : item.model;
    const provider = typeof providerRaw === "string" ? providerRaw.trim() : "";
    const model = typeof modelRaw === "string" ? modelRaw.trim() : "";
    if (!provider || !model) {
      throw badRequest(`ai.backups[${idx}] requires provider and model.`);
    }
    const effort =
      item.effort !== undefined
        ? isDaemon
          ? validateWithSchema(DAEMON_AI_FIELD_SCHEMAS.effort, item.effort, `ai.backups[${idx}].effort`)
          : item.effort
        : undefined;
    const contextWindow =
      item.contextWindow !== undefined
        ? isDaemon
          ? (validateWithSchema(
              DAEMON_AI_FIELD_SCHEMAS.contextWindow,
              item.contextWindow,
              `ai.backups[${idx}].contextWindow`,
            ) as number)
          : typeof item.contextWindow === "number" && Number.isFinite(item.contextWindow)
            ? item.contextWindow
            : undefined
        : undefined;
    const images =
      item.images !== undefined
        ? isDaemon
          ? (validateWithSchema(
              DAEMON_AI_FIELD_SCHEMAS.images,
              item.images,
              `ai.backups[${idx}].images`,
            ) as boolean)
          : typeof item.images === "boolean"
            ? item.images
            : undefined
        : undefined;
    const baseUrl = validateAiBaseUrl(provider, item.baseUrl);
    const nextOrigin = normalizeBaseUrlOrigin(baseUrl);
    const prev = prevList[idx];
    const prevOrigin = prev ? normalizeBaseUrlOrigin(prev.baseUrl) : null;
    const sameEndpoint = Boolean(prev && prev.provider === provider && prevOrigin === nextOrigin);
    const rawKey = item.apiKey;
    if (rawKey !== undefined && typeof rawKey !== "string") {
      throw badRequest(`ai.backups[${idx}].apiKey must be a string.`);
    }
    let apiKey: string | undefined;
    if (typeof rawKey === "string" && rawKey.length > 0 && rawKey !== MASKED_SECRET_SENTINEL) {
      apiKey = rawKey;
    } else if (rawKey === MASKED_SECRET_SENTINEL || (isDaemon && rawKey === undefined)) {
      if (prev?.apiKey && prev.provider === provider && prevOrigin !== nextOrigin) {
        throw badRequest(`Re-enter API key when changing ai.backups[${idx}].baseUrl origin.`);
      }
      apiKey = sameEndpoint ? prev?.apiKey : undefined;
    } else {
      apiKey = undefined;
    }
    return {
      provider: provider as AiBackupModelConfig["provider"],
      model,
      ...(apiKey ? { apiKey } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(effort !== undefined ? { effort: effort as AiBackupModelConfig["effort"] } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(images !== undefined ? { images } : {}),
    };
  });
}

export function buildSafeSettingsPatch(
  prev: BrowserSettings,
  rawPayload: unknown,
  opts: { isDaemon: boolean },
): Partial<BrowserSettings> {
  if (!isPlainObject(rawPayload)) {
    throw badRequest("Settings patch must be a plain object.");
  }
  assertNoDangerousObjectKeys(rawPayload);

  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawPayload)) {
    if (opts.isDaemon && !DAEMON_ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      throw badRequest(`Setting "${key}" cannot be modified via daemon API.`);
    }
    if (key === "ai") continue;
    if (opts.isDaemon) {
      const schema = DAEMON_TOP_LEVEL_FIELD_SCHEMAS[key];
      patch[key] = schema ? validateWithSchema(schema, value, key) : value;
    } else if (
      ["httpsOnlyMode", "activityMemoryEnabled", "vpnKillSwitch", "adblockEnabled", "autoTorInIncognito", "antiFingerprint", "autoOnionRedirect"].includes(key) &&
      value !== undefined &&
      typeof value !== "boolean"
    ) {
      throw badRequest(`Setting "${key}" must be a boolean.`);
    } else {
      patch[key] = value;
    }
  }

  if (rawPayload.ai !== undefined) {
    if (!isPlainObject(rawPayload.ai)) {
      throw badRequest("settings.ai must be a plain object.");
    }
    const aiPatch = rawPayload.ai;
    if (opts.isDaemon) {
      for (const k of Object.keys(aiPatch)) {
        if (!DAEMON_ALLOWED_AI_KEYS.has(k)) {
          throw badRequest(`Setting "ai.${k}" cannot be modified via daemon API.`);
        }
      }
    }
    const nextProvider =
      aiPatch.provider !== undefined
        ? opts.isDaemon
          ? (validateWithSchema(
              DAEMON_AI_FIELD_SCHEMAS.provider,
              aiPatch.provider,
              "ai.provider",
            ) as AiProviderConfig["provider"])
          : typeof aiPatch.provider === "string" && aiPatch.provider.trim()
            ? (aiPatch.provider.trim() as AiProviderConfig["provider"])
            : prev.ai.provider
        : prev.ai.provider;

    const hasBaseUrlField = Object.prototype.hasOwnProperty.call(aiPatch, "baseUrl");
    const providerChanged = nextProvider !== prev.ai.provider;
    const nextBaseUrl = hasBaseUrlField
      ? validateAiBaseUrl(nextProvider, aiPatch.baseUrl)
      : providerChanged
        ? undefined
        : prev.ai.baseUrl;
    const prevOrigin = normalizeBaseUrlOrigin(prev.ai.baseUrl);
    const nextOrigin = normalizeBaseUrlOrigin(nextBaseUrl);
    const originChanged = nextOrigin !== prevOrigin;

    const hasApiKeyField = Object.prototype.hasOwnProperty.call(aiPatch, "apiKey");
    const rawApiKey = aiPatch.apiKey;
    if (hasApiKeyField && rawApiKey !== undefined && typeof rawApiKey !== "string") {
      throw badRequest("ai.apiKey must be a string.");
    }

    let nextApiKey: string;
    if (typeof rawApiKey === "string" && rawApiKey.length > 0 && rawApiKey !== MASKED_SECRET_SENTINEL) {
      nextApiKey = rawApiKey;
    } else if (rawApiKey === MASKED_SECRET_SENTINEL || !hasApiKeyField || (opts.isDaemon && !rawApiKey)) {
      if (providerChanged) {
        nextApiKey = "";
      } else if (originChanged && prev.ai.apiKey) {
        throw badRequest("Re-enter ai.apiKey when changing ai.baseUrl origin.");
      } else {
        nextApiKey = prev.ai.apiKey;
      }
    } else {
      nextApiKey = "";
    }

    const nextAi: AiProviderConfig = {
      ...prev.ai,
      ...(opts.isDaemon
        ? {
            ...(aiPatch.model !== undefined
              ? {
                  model: validateWithSchema(
                    DAEMON_AI_FIELD_SCHEMAS.model,
                    aiPatch.model,
                    "ai.model",
                  ) as string,
                }
              : {}),
            ...(aiPatch.fastModel !== undefined
              ? {
                  fastModel:
                    (validateWithSchema(
                      DAEMON_AI_FIELD_SCHEMAS.fastModel,
                      aiPatch.fastModel,
                      "ai.fastModel",
                    ) as string) || undefined,
                }
              : {}),
            ...(aiPatch.effort !== undefined
              ? {
                  effort: validateWithSchema(
                    DAEMON_AI_FIELD_SCHEMAS.effort,
                    aiPatch.effort,
                    "ai.effort",
                  ) as AiProviderConfig["effort"],
                }
              : {}),
            ...(aiPatch.contextWindow !== undefined
              ? {
                  contextWindow: validateWithSchema(
                    DAEMON_AI_FIELD_SCHEMAS.contextWindow,
                    aiPatch.contextWindow,
                    "ai.contextWindow",
                  ) as number,
                }
              : {}),
            ...(aiPatch.includeActiveTabScreenshot !== undefined
              ? {
                  includeActiveTabScreenshot: validateWithSchema(
                    DAEMON_AI_FIELD_SCHEMAS.includeActiveTabScreenshot,
                    aiPatch.includeActiveTabScreenshot,
                    "ai.includeActiveTabScreenshot",
                  ) as boolean,
                }
              : {}),
          }
        : {
            ...(aiPatch as Partial<AiProviderConfig>),
            ...(Object.prototype.hasOwnProperty.call(aiPatch, "cliExecutablePath")
              ? { cliExecutablePath: validateExecutablePathField(aiPatch.cliExecutablePath, "ai.cliExecutablePath") }
              : {}),
            ...(Object.prototype.hasOwnProperty.call(aiPatch, "claudeExecutablePath")
              ? {
                  claudeExecutablePath: validateExecutablePathField(
                    aiPatch.claudeExecutablePath,
                    "ai.claudeExecutablePath",
                  ),
                }
              : {}),
          }),
      provider: nextProvider,
      baseUrl: nextBaseUrl,
      apiKey: nextApiKey,
      ...(Object.prototype.hasOwnProperty.call(aiPatch, "backups")
        ? { backups: resolveMergedBackups(prev.ai.backups, aiPatch.backups, opts.isDaemon) }
        : {}),
    };
    patch.ai = nextAi;
  }

  return patch as Partial<BrowserSettings>;
}
