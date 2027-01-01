import crypto from "node:crypto";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type {
  IpcMain,
  IpcMainEvent,
  IpcMainInvokeEvent,
  WebContents,
} from "electron";
import type {
  DendriteInvokeChannel,
  DendriteInvokeMap,
  IPCStateSnapshotMap,
  IPCStateTopic,
} from "../../../shared/types";
import { browserHandoffInputs } from "../../../shared/browserHandoff";
import { sanitizeSettingsForClient } from "../security/settingsSecurity";
import { afterCommit, isInsideTransaction } from "../storage/transaction";

export const MAX_CHAT_TEXT_CHARS = 32_000;
export const MAX_DOCUMENT_TEXT_CHARS = 512_000;
export const MAX_URL_CHARS = 16_384;
export const MAX_IPC_GENERAL_JSON_CHARS = 8 * 1024 * 1024;
export const DEFAULT_IPC_RATE_LIMIT_MAX = 120;
export const DEFAULT_IPC_RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * Disallows ASCII C0 control characters (except \t, \n, \r) and DEL (0x7F).
 */
const DISALLOWED_CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DEFAULT_TRUSTED_DIST_DIR = path.resolve(__dirname, "../../../dist");

type InvokeHandler<K extends DendriteInvokeChannel> = (
  payload: DendriteInvokeMap[K],
  event: IpcMainInvokeEvent,
) => Promise<unknown> | unknown;

export interface TrustedOriginOptions {
  trustedDistDir?: string | null;
  devShellOrigin?: string | null;
}

export interface IpcGatekeeperOptions extends TrustedOriginOptions {
  maxChatTextChars?: number;
  maxPayloadBytes?: number;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  now?: () => number;
  shellCapabilityToken?: string;
  ipcMain?: Pick<IpcMain, "handle" | "on">;
  onRejected?: (info: {
    reason: string;
    channel?: string;
    senderOrigin?: string;
    senderId?: number;
  }) => void;
}

function resolveElectronIpcMain(): Pick<IpcMain, "handle" | "on"> | null {
  try {
    const anchor =
      typeof __filename === "string" ? __filename : path.join(process.cwd(), "package.json");
    const req = createRequire(anchor);
    const electronMod = req("electron") as { ipcMain?: Pick<IpcMain, "handle" | "on"> } | string;
    if (typeof electronMod === "object" && electronMod?.ipcMain) {
      return electronMod.ipcMain;
    }
  } catch {
    // Non-Electron environment (e.g., standalone Node tests)
  }
  return null;
}

function normalizeFsPathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isElectronPackaged(): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electronMod = require("electron") as { app?: { isPackaged?: boolean } } | undefined;
    return electronMod?.app?.isPackaged === true;
  } catch {
    return false;
  }
}

export function resolveDefaultDevShellOrigin(
  viteDevServerUrl = process.env.VITE_DEV_SERVER_URL,
): string | null {
  if (!viteDevServerUrl || isElectronPackaged()) return null;
  try {
    const parsed = new URL(viteDevServerUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    const cleanHost = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
    if (cleanHost !== "127.0.0.1" && cleanHost !== "localhost" && cleanHost !== "::1") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Verifies that an IPC sender frame URL belongs strictly to Vizzard's
 * production index.html, configured Vite dev origin, or canonical vizzard shell URL.
 * Blocks remote file:// UNC shares (`file://host/share/...`) and directory escapes.
 */
export function isTrustedShellOrigin(
  senderUrl: string | undefined | null,
  options?: TrustedOriginOptions,
): boolean {
  if (typeof senderUrl !== "string" || senderUrl.trim().length === 0) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(senderUrl);
  } catch {
    return false;
  }

  if (parsed.protocol === "vizzard:") {
    return (
      parsed.hostname === "shell" &&
      parsed.pathname === "/index.html" &&
      parsed.search === "" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.port === ""
    );
  }

  const devOrigin =
    options?.devShellOrigin !== undefined
      ? options.devShellOrigin
      : resolveDefaultDevShellOrigin();

  if (
    devOrigin &&
    parsed.origin === devOrigin &&
    parsed.username === "" &&
    parsed.password === ""
  ) {
    return true;
  }

  if (parsed.protocol === "file:") {
    // Reject Windows UNC/SMB hosts like file://evil-host/share/...
    if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") {
      return false;
    }
    const distDir =
      options?.trustedDistDir !== undefined
        ? options.trustedDistDir
        : DEFAULT_TRUSTED_DIST_DIR;
    if (!distDir) return false;
    try {
      const targetFile = normalizeFsPathForCompare(fileURLToPath(parsed));
      const expectedShellFile = normalizeFsPathForCompare(path.join(distDir, "index.html"));
      return targetFile === expectedShellFile;
    } catch {
      return false;
    }
  }

  return false;
}

export function timingSafeTokenEqual(expected: string, actual: unknown): boolean {
  if (typeof actual !== "string") return false;
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(actual, "utf8");
  return (
    expectedBuf.length === actualBuf.length &&
    crypto.timingSafeEqual(expectedBuf, actualBuf)
  );
}

/**
 * Validates incoming IPC text inputs against control-byte injection and max length limits.
 */
export function validateRequestText(
  text: unknown,
  options?: {
    maxLength?: number;
    fieldName?: string;
    allowEmpty?: boolean;
  },
): string {
  const fieldName = options?.fieldName ?? "text";
  const maxLength = options?.maxLength ?? MAX_CHAT_TEXT_CHARS;
  const allowEmpty = options?.allowEmpty ?? false;

  if (typeof text !== "string") {
    throw new Error(`Validation failed: ${fieldName} must be a string`);
  }
  if (DISALLOWED_CONTROL_CHAR_RE.test(text)) {
    throw new Error(
      `Validation failed: ${fieldName} contains disallowed control characters`,
    );
  }
  if (text.length > maxLength) {
    throw new Error(
      `Validation failed: ${fieldName} exceeds maximum length of ${maxLength} characters`,
    );
  }
  if (!allowEmpty && text.trim().length === 0) {
    throw new Error(`Validation failed: ${fieldName} must be non-empty`);
  }
  return text;
}

/**
 * Global recursive guard applied to every incoming IPC payload (strings and object keys)
 * verifying zero prototype-pollution keys and zero control/null-byte injection.
 */
export function validateRequestTextTree(
  root: unknown,
  options?: { maxDepth?: number; maxTotalStringBytes?: number },
): void {
  const maxDepth = options?.maxDepth ?? 16;
  const maxTotalBytes = options?.maxTotalStringBytes ?? MAX_IPC_GENERAL_JSON_CHARS;
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  let totalChars = 0;

  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (depth > maxDepth) {
      throw new Error("Validation failed: IPC payload exceeds maximum object nesting depth");
    }
    if (typeof value === "string") {
      if (DISALLOWED_CONTROL_CHAR_RE.test(value)) {
        throw new Error(
          "Validation failed: payload contains disallowed control characters",
        );
      }
      totalChars += value.length;
      if (totalChars > maxTotalBytes) {
        throw new Error("Validation failed: IPC payload exceeds size budget");
      }
      continue;
    }
    if (value === null || typeof value !== "object" || ArrayBuffer.isView(value)) {
      continue;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        stack.push({ value: value[i], depth: depth + 1 });
      }
      continue;
    }
    const record = value as Record<string, unknown>;
    for (const key of Object.getOwnPropertyNames(record)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        throw new Error(`Validation failed: forbidden key "${key}" in IPC payload`);
      }
      if (DISALLOWED_CONTROL_CHAR_RE.test(key)) {
        throw new Error(
          "Validation failed: object key contains disallowed control characters",
        );
      }
      totalChars += key.length;
      if (totalChars > maxTotalBytes) {
        throw new Error("Validation failed: IPC payload exceeds size budget");
      }
      stack.push({ value: record[key], depth: depth + 1 });
    }
  }
}

export function assertNoPrototypePollution(value: unknown, depth = 0): void {
  validateRequestTextTree(value, { maxDepth: Math.max(8, 16 - depth) });
}

function assertPlainRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Validation failed: ${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function validateSafeFileName(fileName: unknown, fieldName = "fileName"): string {
  const valid = validateRequestText(fileName, {
    maxLength: 255,
    fieldName,
  });
  if (valid.includes("/") || valid.includes("\\") || valid.includes("..")) {
    throw new Error(
      `Validation failed: ${fieldName} contains illegal path traversal characters`,
    );
  }
  return valid;
}

/**
 * Runtime schema verification across all security-sensitive IPC channels.
 */
export function validateIpcPayload(
  channel: DendriteInvokeChannel,
  payload: unknown,
  options?: { maxChatTextChars?: number; maxPayloadBytes?: number },
): void {
  validateRequestTextTree(payload, {
    maxTotalStringBytes:
      channel === "doc-studio:summarize-ai"
        ? 32 * 1024 * 1024
        : (options?.maxPayloadBytes ?? MAX_IPC_GENERAL_JSON_CHARS),
  });
  const maxChatChars = options?.maxChatTextChars ?? MAX_CHAT_TEXT_CHARS;

  switch (channel) {
    case "keep-out:list": {
      assertPlainRecord(payload, channel);
      return;
    }
    case "keep-out:add": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.pattern, { fieldName: "pattern", maxLength: 200 });
      if (obj.note !== undefined) {
        validateRequestText(obj.note, { fieldName: "note", maxLength: 200, allowEmpty: true });
      }
      if (obj.strict !== undefined && typeof obj.strict !== "boolean") {
        throw new Error("Validation failed: strict must be a boolean");
      }
      return;
    }
    case "keep-out:remove": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.pattern, { fieldName: "pattern", maxLength: 200 });
      return;
    }
    case "mcp:browser-status":
    case "mcp:browser-stop":
    case "mcp:connections-cancel":
    case "mcp:probe-local-n8n":
      assertPlainRecord(payload, channel);
      return;
    case "mcp:pick-json-file": {
      const obj = assertPlainRecord(payload, channel);
      if (obj.title !== undefined) {
        validateRequestText(obj.title, { fieldName: "title", maxLength: 120 });
      }
      return;
    }
    case "mcp:browser-start": {
      const obj = assertPlainRecord(payload, channel);
      if (typeof obj.allowActions !== "boolean") {
        throw new Error("Validation failed: allowActions must be a boolean");
      }
      if (obj.allowExternalActions !== undefined && typeof obj.allowExternalActions !== "boolean") {
        throw new Error("Validation failed: allowExternalActions must be a boolean");
      }
      if (obj.publicUrl !== undefined) validateRequestText(obj.publicUrl, { fieldName: "publicUrl", maxLength: 2_048 });
      return;
    }
    case "mcp:connections-list": {
      assertPlainRecord(payload, channel);
      return;
    }
    case "mcp:connections-tools": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.id, { fieldName: "id", maxLength: 36 });
      if (obj.refresh !== undefined && typeof obj.refresh !== "boolean") {
        throw new Error("Validation failed: refresh must be a boolean");
      }
      return;
    }
    case "mcp:connections-add": {
      const obj = assertPlainRecord(payload, channel);
      if (obj.id !== undefined) validateRequestText(obj.id, { fieldName: "id", maxLength: 36 });
      validateRequestText(obj.name, { fieldName: "name", maxLength: 80 });
      const transport = obj.transport === "stdio" ? "stdio" : "http";
      if (obj.transport !== undefined && obj.transport !== "http" && obj.transport !== "stdio") {
        throw new Error("Validation failed: transport must be 'http' or 'stdio'");
      }
      if (transport === "stdio") {
        validateRequestText(obj.command, { fieldName: "command", maxLength: 512 });
        if (obj.args !== undefined) {
          if (!Array.isArray(obj.args) || obj.args.length > 64) {
            throw new Error("Validation failed: args must be an array of up to 64 items");
          }
          for (let i = 0; i < obj.args.length; i += 1) {
            validateRequestText(obj.args[i], { fieldName: `args[${i}]`, maxLength: 2_048, allowEmpty: true });
          }
        }
        if (obj.env !== undefined) {
          const envObj = assertPlainRecord(obj.env, "mcp:connections-add.env");
          const entries = Object.entries(envObj);
          if (entries.length > 64) {
            throw new Error("Validation failed: env cannot exceed 64 variables");
          }
          for (const [k, v] of entries) {
            if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k)) {
              throw new Error(`Validation failed: invalid env key "${k.slice(0, 40)}"`);
            }
            validateRequestText(v, { fieldName: `env.${k}`, maxLength: 8_192, allowEmpty: true });
          }
        }
        if (obj.cwd !== undefined) {
          validateRequestText(obj.cwd, { fieldName: "cwd", maxLength: 1_024, allowEmpty: true });
        }
      } else {
        validateRequestText(obj.endpoint, { fieldName: "endpoint", maxLength: 2_048 });
      }
      if (obj.authType !== "none" && obj.authType !== "bearer" && obj.authType !== "oauth") {
        throw new Error("Validation failed: authType is invalid");
      }
      if (obj.token !== undefined) validateRequestText(obj.token, { fieldName: "token", maxLength: 8_192 });
      if (obj.scopes !== undefined) validateRequestText(obj.scopes, { fieldName: "scopes", maxLength: 2_000, allowEmpty: true });
      if (obj.clientId !== undefined) validateRequestText(obj.clientId, { fieldName: "clientId", maxLength: 2_000 });
      if (obj.clientSecret !== undefined) validateRequestText(obj.clientSecret, { fieldName: "clientSecret", maxLength: 8_192 });
      return;
    }
    case "mcp:connections-remove": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.id, { fieldName: "id", maxLength: 36 });
      return;
    }
    case "memory:get-state":
    case "memory:lint":
    case "memory:export-markdown":
    case "memory:import-markdown":
    case "memory:reflect-now":
    case "memory:list-learned-skills":
    case "onboarding:get-state":
    case "onboarding:dismiss":
    case "onboarding:reset":
    case "overlay:tooltip-hide":
    case "overlay:peek-close":
    case "activity:clear":
    case "mcp:pkce-status":
      return;
    case "activity:search": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.query, { fieldName: "query", maxLength: 500, allowEmpty: true });
      if (obj.workspaceId !== undefined) {
        validateRequestText(obj.workspaceId, { fieldName: "workspaceId", maxLength: 64, allowEmpty: true });
      }
      return;
    }
    case "omnibox:record-selection": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.query, { fieldName: "query", maxLength: 128 });
      validateRequestText(obj.url, { fieldName: "url", maxLength: 4_096 });
      return;
    }
    case "omnibox:get-boosts": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.query, { fieldName: "query", maxLength: 128, allowEmpty: true });
      return;
    }
    case "mcp:pkce-connect": {
      const obj = assertPlainRecord(payload, channel);
      const allowed = new Set(["gmail", "google_calendar", "google_drive", "slack"]);
      if (typeof obj.connectorId !== "string" || !allowed.has(obj.connectorId)) {
        throw new Error("mcp:pkce-connect requires a valid connectorId.");
      }
      if (obj.clientId !== undefined) {
        validateRequestText(obj.clientId, { fieldName: "clientId", maxLength: 256, allowEmpty: true });
      }
      if (obj.clientSecret !== undefined) {
        validateRequestText(obj.clientSecret, { fieldName: "clientSecret", maxLength: 256, allowEmpty: true });
      }
      return;
    }
    case "mcp:pkce-disconnect": {
      const obj = assertPlainRecord(payload, channel);
      const allowed = new Set(["gmail", "google_calendar", "google_drive", "slack"]);
      if (typeof obj.connectorId !== "string" || !allowed.has(obj.connectorId)) {
        throw new Error("mcp:pkce-disconnect requires a valid connectorId.");
      }
      return;
    }
    case "overlay:tooltip-show": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.text, { fieldName: "text", maxLength: 200 });
      if (obj.subtitle !== undefined) {
        validateRequestText(obj.subtitle, { fieldName: "subtitle", maxLength: 200, allowEmpty: true });
      }
      if (typeof obj.screenX !== "number" || typeof obj.screenY !== "number") {
        throw new Error("overlay:tooltip-show requires numeric screenX and screenY.");
      }
      return;
    }
    case "overlay:peek-open": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.url, { fieldName: "url", maxLength: 4_096 });
      return;
    }
    case "preview:request-lease":
    case "preview:renew-lease":
    case "preview:revoke-lease": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.tabId, { fieldName: "tabId", maxLength: 128 });
      return;
    }
    case "onboarding:complete-item": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.id, { fieldName: "id", maxLength: 64 });
      return;
    }
    case "onboarding:snooze": {
      const obj = assertPlainRecord(payload, channel);
      if (obj.hours !== undefined && (typeof obj.hours !== "number" || !Number.isFinite(obj.hours) || obj.hours <= 0 || obj.hours > 336)) {
        throw new Error("onboarding:snooze hours must be between 1 and 336.");
      }
      return;
    }
    case "memory:delete-learned-skill": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.name, { fieldName: "name", maxLength: 64 });
      return;
    }
    case "memory:edit-learned-skill": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.name, { fieldName: "name", maxLength: 64 });
      if (obj.description !== undefined) {
        validateRequestText(obj.description, { fieldName: "description", maxLength: 200 });
      }
      if (obj.body !== undefined) {
        validateRequestText(obj.body, { fieldName: "body", maxLength: 8_000 });
      }
      return;
    }
    case "memory:rollback-learned-skill": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.name, { fieldName: "name", maxLength: 64 });
      if (typeof obj.version !== "number" || !Number.isInteger(obj.version) || obj.version < 1) {
        throw new Error("memory:rollback-learned-skill requires a positive integer version.");
      }
      return;
    }
    case "favicons:resolve": {
      const obj = assertPlainRecord(payload, channel);
      if (obj.url !== undefined) validateRequestText(obj.url, { fieldName: "url", maxLength: 4_096, allowEmpty: true });
      if (obj.pageUrl !== undefined) validateRequestText(obj.pageUrl, { fieldName: "pageUrl", maxLength: 4_096, allowEmpty: true });
      if (obj.workspaceId !== undefined) validateRequestText(obj.workspaceId, { fieldName: "workspaceId", maxLength: 128, allowEmpty: true });
      return;
    }
    case "memory:confirm":
    case "memory:archive":
    case "memory:restore":
    case "memory:delete": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.id, { fieldName: "id", maxLength: 128 });
      return;
    }
    case "memory:add": {
      const obj = assertPlainRecord(payload, channel);
      const allowedAreas = new Set(["about", "preferences", "people", "routines", "lessons"]);
      if (typeof obj.area !== "string" || !allowedAreas.has(obj.area)) {
        throw new Error("memory:add requires a valid memory area.");
      }
      validateRequestText(obj.text, { fieldName: "text", maxLength: 4_000 });
      if (obj.title !== undefined) validateRequestText(obj.title, { fieldName: "title", maxLength: 120, allowEmpty: true });
      if (obj.slug !== undefined) validateRequestText(obj.slug, { fieldName: "slug", maxLength: 48, allowEmpty: true });
      if (obj.abstract !== undefined) validateRequestText(obj.abstract, { fieldName: "abstract", maxLength: 120, allowEmpty: true });
      if (obj.expires !== undefined && (typeof obj.expires !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(obj.expires))) {
        throw new Error("memory:add expires must be YYYY-MM-DD.");
      }
      return;
    }
    case "memory:update": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.id, { fieldName: "id", maxLength: 128 });
      if (obj.text !== undefined) validateRequestText(obj.text, { fieldName: "text", maxLength: 4_000 });
      if (obj.title !== undefined) validateRequestText(obj.title, { fieldName: "title", maxLength: 120, allowEmpty: true });
      if (obj.abstract !== undefined) validateRequestText(obj.abstract, { fieldName: "abstract", maxLength: 120, allowEmpty: true });
      if (obj.area !== undefined) {
        const allowedAreas = new Set(["about", "preferences", "people", "routines", "lessons"]);
        if (typeof obj.area !== "string" || !allowedAreas.has(obj.area)) {
          throw new Error("memory:update requires a valid memory area.");
        }
      }
      if (obj.expires !== undefined && obj.expires !== null && (typeof obj.expires !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(obj.expires))) {
        throw new Error("memory:update expires must be YYYY-MM-DD or null.");
      }
      return;
    }
    case "chat:send": {
      const obj = assertPlainRecord(payload, "chat:send");
      validateRequestText(obj.prompt, {
        fieldName: "prompt",
        maxLength: maxChatChars,
        allowEmpty: Array.isArray(obj.attachments) && obj.attachments.length > 0,
      });
      if (obj.tabId !== undefined && obj.tabId !== null) {
        validateRequestText(obj.tabId, {
          fieldName: "tabId",
          maxLength: 256,
        });
      }
      if (obj.attachments !== undefined) {
        if (!Array.isArray(obj.attachments) || obj.attachments.length > 12) {
          throw new Error("chat:send attachments must be an array of at most 12 items.");
        }
        for (const item of obj.attachments) {
          const rec = assertPlainRecord(item, "chat:send.attachments[]");
          validateRequestText(rec.name, { fieldName: "attachment.name", maxLength: 512 });
        }
      }
      return;
    }
    case "chat:pick-attachments": {
      const obj = assertPlainRecord(payload, "chat:pick-attachments");
      if (obj.mode !== "files" && obj.mode !== "folder" && obj.mode !== "zip") {
        throw new Error("chat:pick-attachments mode must be files, folder, or zip.");
      }
      return;
    }
    case "chat:ingest-paths": {
      const obj = assertPlainRecord(payload, "chat:ingest-paths");
      if (!Array.isArray(obj.paths) || obj.paths.length > 12) {
        throw new Error("chat:ingest-paths paths must be an array of at most 12 items.");
      }
      for (const p of obj.paths) {
        validateRequestText(p, { fieldName: "paths[]", maxLength: 1024 });
      }
      return;
    }
    case "chat:steer": {
      const obj = assertPlainRecord(payload, "chat:steer");
      validateRequestText(obj.instruction, {
        fieldName: "instruction",
        maxLength: maxChatChars,
      });
      return;
    }
    case "chat:stop-subagent": {
      const obj = assertPlainRecord(payload, "chat:stop-subagent");
      validateRequestText(obj.subagentId, {
        fieldName: "subagentId",
        maxLength: 128,
      });
      return;
    }
    case "chat:continue-decision": {
      const obj = assertPlainRecord(payload, "chat:continue-decision");
      validateRequestText(obj.promptId, {
        fieldName: "promptId",
        maxLength: 128,
      });
      if (typeof obj.continueRunning !== "boolean") {
        throw new Error("chat:continue-decision continueRunning must be a boolean.");
      }
      return;
    }
    case "chat:new": {
      if (payload === undefined) return;
      assertPlainRecord(payload, "chat:new");
      return;
    }
    case "chat:select":
    case "chat:delete": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.sessionId, {
        fieldName: "sessionId",
        maxLength: 256,
      });
      return;
    }
    case "skills:list": {
      if (payload === undefined) return;
      const obj = assertPlainRecord(payload, "skills:list");
      if (obj.domain !== undefined) {
        validateRequestText(obj.domain, { fieldName: "domain", maxLength: 256, allowEmpty: true });
      }
      return;
    }
    case "skills:save": {
      const obj = assertPlainRecord(payload, "skills:save");
      validateRequestText(obj.name, { fieldName: "name", maxLength: 80 });
      if (obj.command !== undefined) {
        validateRequestText(obj.command, { fieldName: "command", maxLength: 48, allowEmpty: true });
      }
      validateRequestText(obj.description, { fieldName: "description", maxLength: 400, allowEmpty: true });
      validateRequestText(obj.promptTemplate, { fieldName: "promptTemplate", maxLength: 16_000 });
      if (obj.domain !== undefined) {
        validateRequestText(obj.domain, { fieldName: "domain", maxLength: 256, allowEmpty: true });
      }
      return;
    }
    case "skills:delete": {
      const obj = assertPlainRecord(payload, "skills:delete");
      validateRequestText(obj.idOrSlug, { fieldName: "idOrSlug", maxLength: 120 });
      return;
    }
    case "companion:set-active": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.variant, {
        fieldName: "variant",
        maxLength: 64,
      });
      return;
    }
    case "companion:set-frames": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.variant, {
        fieldName: "variant",
        maxLength: 64,
      });
      const frames = assertPlainRecord(obj.frames, "companion:set-frames.frames");
      const entries = Object.entries(frames);
      if (entries.length > 16) {
        throw new Error("Validation failed: too many companion activity entries.");
      }
      for (const [act, list] of entries) {
        validateRequestText(act, { fieldName: "activity", maxLength: 32 });
        if (!Array.isArray(list) || list.length > 12) {
          throw new Error("Validation failed: companion frame list invalid.");
        }
        for (const frame of list) {
          validateRequestText(frame, { fieldName: "frame", maxLength: 260_000 });
          if (!frame.startsWith("data:image/")) {
            throw new Error("Validation failed: companion frame must be an image data URL.");
          }
        }
      }
      return;
    }
    case "userRequests:answer": {
      const obj = assertPlainRecord(payload, "userRequests:answer");
      validateRequestText(obj.requestId, {
        fieldName: "requestId",
        maxLength: 256,
      });
      assertPlainRecord(obj.answer, "userRequests:answer.answer");
      return;
    }
    case "handoff:start":
    case "handoff:stop":
    case "handoff:frame-ack": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.requestId, { fieldName: "requestId", maxLength: 256 });
      validateRequestText(obj.viewId, { fieldName: "viewId", maxLength: 256 });
      return;
    }
    case "handoff:input": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.requestId, { fieldName: "requestId", maxLength: 256 });
      const parsed = browserHandoffInputs.safeParse(obj.inputs);
      if (!parsed.success) {
        throw new Error("Validation failed: handoff inputs must be a valid non-empty array.");
      }
      return;
    }
    case "handoff:navigate": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.requestId, { fieldName: "requestId", maxLength: 256 });
      if (obj.action !== "back" && obj.action !== "reload") {
        throw new Error("Validation failed: handoff navigate action must be back or reload.");
      }
      return;
    }
    case "handoff:save-login": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.requestId, { fieldName: "requestId", maxLength: 256 });
      return;
    }
    case "tabs:create": {
      if (payload === undefined) return;
      const obj = assertPlainRecord(payload, "tabs:create");
      if (obj.url !== undefined) {
        validateRequestText(obj.url, {
          fieldName: "url",
          maxLength: MAX_URL_CHARS,
          allowEmpty: true,
        });
      }
      if (obj.workspaceId !== undefined) {
        validateRequestText(obj.workspaceId, {
          fieldName: "workspaceId",
          maxLength: 256,
        });
      }
      return;
    }
    case "tabs:navigate": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.tabId, {
        fieldName: "tabId",
        maxLength: 256,
      });
      validateRequestText(obj.input, {
        fieldName: "input",
        maxLength: MAX_URL_CHARS,
        allowEmpty: true,
      });
      return;
    }
    case "tabs:allow-http-once": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.tabId, {
        fieldName: "tabId",
        maxLength: 256,
      });
      validateRequestText(obj.url, {
        fieldName: "url",
        maxLength: MAX_URL_CHARS,
      });
      return;
    }
    case "tabs:focus":
    case "tabs:close":
    case "tabs:back":
    case "tabs:forward":
    case "tabs:reload": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.tabId, {
        fieldName: "tabId",
        maxLength: 256,
      });
      return;
    }
    case "apps:install-url": {
      const obj = assertPlainRecord(payload, "apps:install-url");
      validateRequestText(obj.url, {
        fieldName: "url",
        maxLength: MAX_URL_CHARS,
      });
      return;
    }
    case "extensions:install-webstore": {
      const obj = assertPlainRecord(payload, "extensions:install-webstore");
      validateRequestText(obj.urlOrId, {
        fieldName: "urlOrId",
        maxLength: MAX_URL_CHARS,
      });
      return;
    }
    case "vpn:import-wireguard": {
      if (payload === undefined) return;
      const obj = assertPlainRecord(payload, "vpn:import-wireguard");
      if (obj.rawConfig !== undefined) {
        validateRequestText(obj.rawConfig, {
          fieldName: "rawConfig",
          maxLength: 65_536,
          allowEmpty: true,
        });
      }
      if (obj.name !== undefined) {
        validateSafeFileName(obj.name, "name");
      }
      return;
    }
    case "doc-studio:load": {
      const obj = assertPlainRecord(payload, "doc-studio:load");
      validateRequestText(obj.source, {
        fieldName: "source",
        maxLength: MAX_URL_CHARS,
      });
      return;
    }
    case "doc-studio:export-notes": {
      const obj = assertPlainRecord(payload, "doc-studio:export-notes");
      validateSafeFileName(obj.fileName, "fileName");
      validateRequestText(obj.markdown, {
        fieldName: "markdown",
        maxLength: MAX_DOCUMENT_TEXT_CHARS,
        allowEmpty: true,
      });
      return;
    }
    case "doc-studio:summarize-ai": {
      const obj = assertPlainRecord(payload, "doc-studio:summarize-ai");
      validateSafeFileName(obj.fileName, "fileName");
      validateRequestText(obj.content, {
        fieldName: "content",
        maxLength: MAX_DOCUMENT_TEXT_CHARS,
        allowEmpty: true,
      });
      if (obj.question !== undefined) {
        validateRequestText(obj.question, {
          fieldName: "question",
          maxLength: maxChatChars,
          allowEmpty: true,
        });
      }
      if (obj.pageImages !== undefined) {
        if (!Array.isArray(obj.pageImages) || obj.pageImages.length > 32) {
          throw new Error(
            "Validation failed: pageImages must be an array of at most 32 pages",
          );
        }
        for (let i = 0; i < obj.pageImages.length; i += 1) {
          const img = assertPlainRecord(obj.pageImages[i], `pageImages[${i}]`);
          if (img.mimeType !== "image/jpeg" && img.mimeType !== "image/png") {
            throw new Error(
              `Validation failed: pageImages[${i}].mimeType must be image/jpeg or image/png`,
            );
          }
          if (typeof img.base64 !== "string" || img.base64.length > 8_000_000) {
            throw new Error(
              `Validation failed: pageImages[${i}].base64 exceeds 8MB base64 limit`,
            );
          }
        }
      }
      return;
    }
    case "reader:pick-file":
    case "reader:list-recent": {
      if (payload !== undefined) assertPlainRecord(payload, channel);
      return;
    }
    case "reader:load": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.source, { fieldName: "source", maxLength: MAX_URL_CHARS });
      return;
    }
    case "reader:save-markdown": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.filePath, { fieldName: "filePath", maxLength: 1024 });
      validateRequestText(obj.content, {
        fieldName: "content",
        maxLength: MAX_DOCUMENT_TEXT_CHARS,
        allowEmpty: true,
      });
      return;
    }
    case "reader:save-structured": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.filePath, { fieldName: "filePath", maxLength: 1024 });
      if (!["docx", "pptx", "xlsx", "csv"].includes(String(obj.kind))) {
        throw new Error("Validation failed: kind must be docx, pptx, xlsx, or csv");
      }
      return;
    }
    case "reader:export-google": {
      const obj = assertPlainRecord(payload, channel);
      if (!["sheets", "docs", "slides"].includes(String(obj.target))) {
        throw new Error("Validation failed: target must be sheets, docs, or slides");
      }
      if (obj.oauthToken !== undefined) {
        validateRequestText(obj.oauthToken, { fieldName: "oauthToken", maxLength: 4_096, allowEmpty: true });
      }
      return;
    }
    case "reader:set-google-token": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.token, { fieldName: "token", maxLength: 4_096, allowEmpty: true });
      return;
    }
    case "reader:get-google-token-status": {
      if (payload !== undefined) assertPlainRecord(payload, channel);
      return;
    }
    case "reader:create-file": {
      const obj = assertPlainRecord(payload, channel);
      validateSafeFileName(obj.fileName, "fileName");
      if (obj.title !== undefined) {
        validateRequestText(obj.title, { fieldName: "title", maxLength: 240, allowEmpty: true });
      }
      if (obj.content !== undefined) {
        validateRequestText(obj.content, {
          fieldName: "content",
          maxLength: MAX_DOCUMENT_TEXT_CHARS,
          allowEmpty: true,
        });
      }
      return;
    }
    case "settings:update": {
      const obj = assertPlainRecord(payload, "settings:update");
      for (const k of Object.keys(obj)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype") {
          throw new Error(`Forbidden key "${k}" in settings:update.`);
        }
      }
      return;
    }
    case "notch:omnibox-show":
    case "notch:omnibox-hover":
    case "notch:tools-show":
    case "notch:tools-hover": {
      assertPlainRecord(payload, channel);
      return;
    }
    case "speech:transcribe": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.audioBase64, {
        fieldName: "audioBase64",
        maxLength: 6 * 1024 * 1024,
      });
      validateRequestText(obj.mimeType, {
        fieldName: "mimeType",
        maxLength: 128,
      });
      if (obj.fileName !== undefined) {
        validateRequestText(obj.fileName, { fieldName: "fileName", maxLength: 256, allowEmpty: true });
      }
      return;
    }
    case "routines:save": {
      const obj = assertPlainRecord(payload, channel);
      const routine = assertPlainRecord(obj.routine, `${channel}.routine`);
      validateRequestText(routine.name, { fieldName: "routine.name", maxLength: 120 });
      validateRequestText(routine.prompt, { fieldName: "routine.prompt", maxLength: 12_000 });
      return;
    }
    case "routines:delete":
    case "routines:run": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.id, { fieldName: "id", maxLength: 128 });
      return;
    }
    case "profile:complete-welcome-story": {
      const obj = assertPlainRecord(payload, channel);
      const profile = assertPlainRecord(obj.profile, `${channel}.profile`);
      for (const k of Object.keys(profile)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype") {
          throw new Error(`Forbidden key "${k}" in profile.`);
        }
      }
      return;
    }
    case "artifacts:create": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.title, { fieldName: "title", maxLength: 140 });
      validateRequestText(obj.fileName, { fieldName: "fileName", maxLength: 180 });
      validateRequestText(obj.content, { fieldName: "content", maxLength: 2_000_000, allowEmpty: true });
      return;
    }
    case "artifacts:read":
    case "artifacts:open":
    case "artifacts:toggle-pin":
    case "artifacts:delete": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.id, { fieldName: "id", maxLength: 128 });
      return;
    }
    case "speech:synthesize": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.text, {
        fieldName: "text",
        maxLength: maxChatChars,
      });
      if (obj.voice !== undefined) {
        validateRequestText(obj.voice, { fieldName: "voice", maxLength: 128, allowEmpty: true });
      }
      return;
    }
    default:
      return;
  }
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();

  constructor(
    private readonly maxRequests = DEFAULT_IPC_RATE_LIMIT_MAX,
    private readonly windowMs = DEFAULT_IPC_RATE_LIMIT_WINDOW_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  consume(
    bucketKey: string,
  ):
    | { allowed: true; remaining: number; resetMs: number }
    | { allowed: false; retryAfterMs: number } {
    const now = this.now();
    const cutoff = now - this.windowMs;
    let timestamps = this.buckets.get(bucketKey);
    if (!timestamps) {
      timestamps = [];
      this.buckets.set(bucketKey, timestamps);
    }

    while (timestamps.length > 0 && timestamps[0] <= cutoff) {
      timestamps.shift();
    }

    if (timestamps.length >= this.maxRequests) {
      const retryAfterMs = Math.max(1, timestamps[0] + this.windowMs - now);
      return { allowed: false, retryAfterMs };
    }

    timestamps.push(now);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - timestamps.length),
      resetMs: Math.max(0, timestamps[0] + this.windowMs - now),
    };
  }

  remaining(bucketKey: string): number {
    const now = this.now();
    const cutoff = now - this.windowMs;
    const timestamps = this.buckets.get(bucketKey);
    if (!timestamps) return this.maxRequests;
    while (timestamps.length > 0 && timestamps[0] <= cutoff) {
      timestamps.shift();
    }
    return Math.max(0, this.maxRequests - timestamps.length);
  }

  reset(bucketKey?: string): void {
    if (bucketKey) {
      this.buckets.delete(bucketKey);
    } else {
      this.buckets.clear();
    }
  }
}

export function getRateLimitBucketForChannel(
  channel: string,
): string | null {
  if (channel.startsWith("mcp:") || channel.startsWith("keep-out:")) return "mcp";
  if (channel === "chat:send" || channel === "chat:steer") {
    return "prompt";
  }
  if (channel.startsWith("audio:") || channel.startsWith("speech:")) {
    return "audio";
  }
  if (
    channel === "doc-studio:load" ||
    channel === "doc-studio:export-notes" ||
    channel === "doc-studio:summarize-ai" ||
    channel.startsWith("artifacts:") ||
    channel.startsWith("uploads:")
  ) {
    return "artifact";
  }
  return null;
}

export interface DispatchInvokeEventLike {
  sender: Pick<WebContents, "id"> & { getURL?: () => string };
  senderFrame?: { url?: string } | null;
  capabilityToken?: string;
}

/**
 * Vizzard zero-trust `dendrite-invoke` & `ipc:state` broker.
 * Authorizes only the attached shell WebContents from trusted chrome origins,
 * enforces global control-byte & schema validation across all IPC channels,
 * and applies sliding rate limits (`120/min`) on prompts, audio, and artifacts.
 */
export class IpcGatekeeper {
  private shellWebContents: WebContents | null = null;
  private readonly handlers = new Map<DendriteInvokeChannel, InvokeHandler<never>>();
  private readonly latestState = new Map<IPCStateTopic, unknown>();
  private readonly subscriptions = new Set<IPCStateTopic>();
  private readonly rateLimiter: SlidingWindowRateLimiter;
  private originOptions: TrustedOriginOptions;

  constructor(private readonly options: IpcGatekeeperOptions = {}) {
    this.originOptions = {
      trustedDistDir: options.trustedDistDir,
      devShellOrigin: options.devShellOrigin,
    };
    this.rateLimiter = new SlidingWindowRateLimiter(
      options.rateLimitMax ?? DEFAULT_IPC_RATE_LIMIT_MAX,
      options.rateLimitWindowMs ?? DEFAULT_IPC_RATE_LIMIT_WINDOW_MS,
      options.now,
    );
  }

  attachShell(webContents: WebContents, originOptions?: TrustedOriginOptions): void {
    this.shellWebContents = webContents;
    if (originOptions) {
      this.originOptions = {
        ...this.originOptions,
        ...originOptions,
      };
    }
  }

  getRateLimiter(): SlidingWindowRateLimiter {
    return this.rateLimiter;
  }

  consumeRateLimit(bucket: "prompt" | "audio" | "artifact" | (string & {})): void {
    const decision = this.rateLimiter.consume(bucket);
    if (!decision.allowed) {
      throw new Error(
        `Rate limit exceeded for ${bucket}: retry in ${decision.retryAfterMs}ms`,
      );
    }
  }

  registerHandlers(ipcOverride?: Pick<IpcMain, "handle" | "on">): void {
    const ipc = ipcOverride ?? this.options.ipcMain ?? resolveElectronIpcMain();
    if (!ipc) {
      throw new Error("Electron ipcMain is unavailable in this environment");
    }

    ipc.handle("dendrite-invoke", async (event, raw: { channel?: DendriteInvokeChannel; payload?: unknown; capabilityToken?: string }) => {
      return await this.dispatchInvoke(event, raw);
    });

    ipc.handle("ipc:state-snapshot", (event, raw: { topic?: IPCStateTopic; capabilityToken?: string }) => {
      if (!this.isAuthorizedShellSender(event, raw?.capabilityToken)) {
        this.reportRejected("Unauthorized IPC state query", undefined, event);
        throw new Error("Unauthorized IPC state query");
      }
      validateRequestTextTree(raw);
      if (!raw?.topic) return null;
      return this.latestState.get(raw.topic) ?? null;
    });

    ipc.on("dendrite-event", (event: IpcMainEvent, raw: { channel?: string; topic?: IPCStateTopic; capabilityToken?: string }) => {
      if (!this.isAuthorizedShellSender(event, raw?.capabilityToken)) {
        this.reportRejected("Unauthorized IPC event sender", raw?.channel, event);
        return;
      }
      try {
        validateRequestTextTree(raw);
      } catch {
        this.reportRejected("Malformed IPC event payload", raw?.channel, event);
        return;
      }
      if (raw?.channel === "state:subscribe" && raw.topic) {
        this.subscriptions.add(raw.topic);
        const cached = this.latestState.get(raw.topic);
        if (cached !== undefined) {
          this.sendStateToShell(raw.topic, cached);
        }
      } else if (raw?.channel === "state:unsubscribe" && raw.topic) {
        this.subscriptions.delete(raw.topic);
      }
    });
  }

  /**
   * Executes the full zero-trust gatekeeper pipeline (sender + origin + optional token
   * verification, global control-char/prototype-pollution tree scan, schema check,
   * sliding window rate limit, and handler dispatch).
   */
  async dispatchInvoke(
    event: DispatchInvokeEventLike,
    raw: { channel?: DendriteInvokeChannel; payload?: unknown; capabilityToken?: string },
  ): Promise<unknown> {
    if (!this.isAuthorizedShellSender(event, raw?.capabilityToken)) {
      this.reportRejected("Unauthorized IPC sender", raw?.channel, event);
      throw new Error("Unauthorized IPC sender");
    }
    if (!raw || typeof raw.channel !== "string") {
      throw new Error("Malformed dendrite-invoke payload");
    }
    const handler = this.handlers.get(raw.channel);
    if (!handler) {
      throw new Error(`Unknown dendrite-invoke channel: ${raw.channel}`);
    }

    validateIpcPayload(raw.channel, raw.payload, {
      maxChatTextChars: this.options.maxChatTextChars ?? MAX_CHAT_TEXT_CHARS,
      maxPayloadBytes: this.options.maxPayloadBytes ?? MAX_IPC_GENERAL_JSON_CHARS,
    });

    const bucket = getRateLimitBucketForChannel(raw.channel);
    if (bucket) {
      const decision = this.rateLimiter.consume(bucket);
      if (!decision.allowed) {
        this.reportRejected(`Rate limit exceeded on bucket ${bucket}`, raw.channel, event);
        throw new Error(
          `Rate limit exceeded for ${raw.channel}: retry in ${decision.retryAfterMs}ms`,
        );
      }
    }

    return await (handler as (p: unknown, e: IpcMainInvokeEvent) => Promise<unknown>)(
      raw.payload,
      event as IpcMainInvokeEvent,
    );
  }

  handle<K extends DendriteInvokeChannel>(channel: K, handler: InvokeHandler<K>): void {
    this.handlers.set(channel, handler as InvokeHandler<never>);
  }

  publishState<T extends IPCStateTopic>(topic: T, state: IPCStateSnapshotMap[T]): void {
    const safeState =
      topic === "settings.state" && state && typeof state === "object"
        ? (sanitizeSettingsForClient(state as IPCStateSnapshotMap["settings.state"]) as IPCStateSnapshotMap[T])
        : state;
    const emit = () => {
      this.latestState.set(topic, safeState);
      if (this.subscriptions.has(topic)) {
        this.sendStateToShell(topic, safeState);
      }
    };
    if (isInsideTransaction()) {
      afterCommit(emit);
      return;
    }
    emit();
  }

  isAuthorizedShellSender(
    event: DispatchInvokeEventLike,
    presentedCapabilityToken?: string,
  ): boolean {
    if (!this.shellWebContents || this.shellWebContents.isDestroyed()) {
      return false;
    }
    if (event.sender.id !== this.shellWebContents.id) {
      return false;
    }
    if (this.options.shellCapabilityToken) {
      const token = event.capabilityToken ?? presentedCapabilityToken;
      if (!timingSafeTokenEqual(this.options.shellCapabilityToken, token)) {
        return false;
      }
    }
    const senderUrl = event.senderFrame?.url ?? event.sender.getURL?.() ?? "";
    return isTrustedShellOrigin(senderUrl, this.originOptions);
  }

  private sendStateToShell(topic: IPCStateTopic, state: unknown): void {
    const wc = this.shellWebContents;
    if (!wc || wc.isDestroyed()) return;
    wc.send("ipc:state", { topic, state });
  }

  private reportRejected(
    reason: string,
    channel: string | undefined,
    event: DispatchInvokeEventLike,
  ): void {
    this.options.onRejected?.({
      reason,
      channel,
      senderOrigin: event.senderFrame?.url ?? event.sender.getURL?.(),
      senderId: event.sender?.id,
    });
  }
}
