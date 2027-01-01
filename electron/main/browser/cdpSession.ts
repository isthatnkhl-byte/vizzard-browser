import type { WebContents } from "electron";
import {
  redactKnownSecrets,
  renderRedactionSpans,
  secretTextSpans,
} from "../security/redaction";

export const SNAPSHOT_MAX_CHARS = 40_000;
export const ACTION_SNAPSHOT_MAX_CHARS = 10_000;
export const FAST_INSERT_CHUNK_SIZE = 512;
export const SPECIAL_VALUE_INPUT_TYPES = new Set([
  "date",
  "datetime-local",
  "time",
  "month",
  "week",
  "color",
  "range",
]);

export function splitTextIntoSafeChunks(text: string, maxChunkSize = FAST_INSERT_CHUNK_SIZE): string[] {
  if (!text) return [];
  const size = Math.max(1, maxChunkSize);
  if (text.length <= size) return [text];
  const chunks: string[] = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(i + size, text.length);
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        end = end > i + 1 ? end - 1 : Math.min(end + 1, text.length);
      }
    }
    chunks.push(text.slice(i, end));
    i = end;
  }
  return chunks;
}

export class BrowserTargetChangedError extends Error {
  readonly code = "browser_target_changed";

  constructor(detail?: string) {
    super(
      detail
        ? `browser_target_changed: ${detail}`
        : "browser_target_changed: Target element is stale or frame navigated.",
    );
    this.name = "BrowserTargetChangedError";
  }
}

export interface CdpAXValue {
  type?: string;
  value?: unknown;
}

export interface CdpAXProperty {
  name: string;
  value?: CdpAXValue;
}

export interface CdpAXNode {
  nodeId: string;
  ignored?: boolean;
  ignoredReasons?: Array<{ name?: string; value?: CdpAXValue }>;
  role?: CdpAXValue;
  name?: CdpAXValue;
  description?: CdpAXValue;
  value?: CdpAXValue;
  properties?: CdpAXProperty[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
  frameId?: string;
}

export interface CdpDomNode {
  backendNodeId: number;
  frameId?: string;
  shadowRootType?: string;
  nodeName?: string;
  children?: CdpDomNode[];
  shadowRoots?: CdpDomNode[];
  contentDocument?: CdpDomNode;
}

export interface CdpFrameNode {
  frame: {
    id: string;
    parentId?: string;
    loaderId?: string;
    name?: string;
    url?: string;
    securityOrigin?: string;
  };
  childFrames?: CdpFrameNode[];
}

export interface CdpFrameSnapshot {
  frameId: string;
  parentId?: string;
  loaderId: string;
  securityOrigin: string;
  url: string;
  sessionId?: string;
}

export interface CdpChildSessionInfo {
  sessionId: string;
  targetId?: string;
  type: string;
  url?: string;
}

export interface CdpAccessibilityTreeBundle {
  sessionId?: string;
  frameId: string;
  loaderId: string;
  nodes: CdpAXNode[];
  frameLoaderById?: Map<string, string>;
}

export interface CdpDebuggerLike {
  attach(protocolVersion?: string): void;
  detach(): void;
  isAttached(): boolean;
  sendCommand(
    method: string,
    commandParams?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<unknown>;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface ElementBox {
  x: number;
  y: number;
  width: number;
  height: number;
  centerX: number;
  centerY: number;
}

const SPECIAL_KEY_MAP: Record<
  string,
  { key: string; code: string; vk: number; text?: string }
> = {
  enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", vk: 9 },
  backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  delete: { key: "Delete", code: "Delete", vk: 46 },
  del: { key: "Delete", code: "Delete", vk: 46 },
  escape: { key: "Escape", code: "Escape", vk: 27 },
  esc: { key: "Escape", code: "Escape", vk: 27 },
  space: { key: " ", code: "Space", vk: 32, text: " " },
  " ": { key: " ", code: "Space", vk: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  up: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  down: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  left: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  right: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  home: { key: "Home", code: "Home", vk: 36 },
  end: { key: "End", code: "End", vk: 35 },
  pageup: { key: "PageUp", code: "PageUp", vk: 33 },
  pagedown: { key: "PageDown", code: "PageDown", vk: 34 },
  insert: { key: "Insert", code: "Insert", vk: 45 },
  shift: { key: "Shift", code: "ShiftLeft", vk: 16 },
  control: { key: "Control", code: "ControlLeft", vk: 17 },
  ctrl: { key: "Control", code: "ControlLeft", vk: 17 },
  alt: { key: "Alt", code: "AltLeft", vk: 18 },
  meta: { key: "Meta", code: "MetaLeft", vk: 91 },
};

const PUNCTUATION_KEY_MAP: Record<string, { code: string; vk: number }> = {
  "-": { code: "Minus", vk: 189 },
  _: { code: "Minus", vk: 189 },
  "=": { code: "Equal", vk: 187 },
  "+": { code: "Equal", vk: 187 },
  "[": { code: "BracketLeft", vk: 219 },
  "{": { code: "BracketLeft", vk: 219 },
  "]": { code: "BracketRight", vk: 221 },
  "}": { code: "BracketRight", vk: 221 },
  "\\": { code: "Backslash", vk: 220 },
  "|": { code: "Backslash", vk: 220 },
  ";": { code: "Semicolon", vk: 186 },
  ":": { code: "Semicolon", vk: 186 },
  "'": { code: "Quote", vk: 222 },
  "\"": { code: "Quote", vk: 222 },
  ",": { code: "Comma", vk: 188 },
  "<": { code: "Comma", vk: 188 },
  ".": { code: "Period", vk: 190 },
  ">": { code: "Period", vk: 190 },
  "/": { code: "Slash", vk: 191 },
  "?": { code: "Slash", vk: 191 },
  "`": { code: "Backquote", vk: 192 },
  "~": { code: "Backquote", vk: 192 },
  "!": { code: "Digit1", vk: 49 },
  "@": { code: "Digit2", vk: 50 },
  "#": { code: "Digit3", vk: 51 },
  "$": { code: "Digit4", vk: 52 },
  "%": { code: "Digit5", vk: 53 },
  "^": { code: "Digit6", vk: 54 },
  "&": { code: "Digit7", vk: 55 },
  "*": { code: "Digit8", vk: 56 },
  "(": { code: "Digit9", vk: 57 },
  ")": { code: "Digit0", vk: 48 },
};

export function resolveCdpKeySpec(rawKey: string): {
  key: string;
  code: string;
  windowsVirtualKeyCode?: number;
  text?: string;
} {
  const special = SPECIAL_KEY_MAP[rawKey.toLowerCase()];
  if (special) {
    return {
      key: special.key,
      code: special.code,
      windowsVirtualKeyCode: special.vk,
      ...(special.text ? { text: special.text } : {}),
    };
  }
  const fMatch = /^f([1-9]|1[0-2])$/i.exec(rawKey.trim());
  if (fMatch) {
    const num = Number(fMatch[1]);
    return {
      key: `F${num}`,
      code: `F${num}`,
      windowsVirtualKeyCode: 111 + num,
    };
  }
  if (rawKey.length === 1) {
    const upper = rawKey.toUpperCase();
    if (upper >= "A" && upper <= "Z") {
      return {
        key: rawKey,
        code: `Key${upper}`,
        windowsVirtualKeyCode: upper.charCodeAt(0),
        text: rawKey,
      };
    }
    if (upper >= "0" && upper <= "9") {
      return {
        key: rawKey,
        code: `Digit${upper}`,
        windowsVirtualKeyCode: upper.charCodeAt(0),
        text: rawKey,
      };
    }
    const punct = PUNCTUATION_KEY_MAP[rawKey];
    if (punct) {
      return {
        key: rawKey,
        code: punct.code,
        windowsVirtualKeyCode: punct.vk,
        text: rawKey,
      };
    }
    return { key: rawKey, code: rawKey, text: rawKey };
  }
  return { key: rawKey, code: rawKey };
}

export function parseModifierFlags(modifiers?: number | string[]): number {
  if (typeof modifiers === "number") return modifiers;
  if (!Array.isArray(modifiers)) return 0;
  let mask = 0;
  for (const mod of modifiers) {
    const lower = String(mod).trim().toLowerCase();
    if (lower === "alt" || lower === "option") mask |= 1;
    else if (lower === "control" || lower === "ctrl") mask |= 2;
    else if (lower === "meta" || lower === "cmd" || lower === "command") mask |= 4;
    else if (lower === "shift") mask |= 8;
  }
  return mask;
}

export function parseKeyComboString(keyCombo: string): { key: string; modifiers: number } {
  if (!keyCombo.includes("+") || keyCombo.length === 1) {
    return { key: keyCombo, modifiers: 0 };
  }
  const parts = keyCombo.split("+").map((p) => p.trim()).filter(Boolean);
  const key = parts.pop() || keyCombo;
  return { key, modifiers: parseModifierFlags(parts) };
}

/**
 * Redacts raw, JSON-escaped, URI-encoded, URL-query-encoded, and separator-split
 * sensitive strings/digit runs (12-19 digits) from browser output strings.
 */
export function redactBrowserText(text: string, secrets: Iterable<string>): string {
  if (!text) return text;
  const withLiterals = redactKnownSecrets(text, secrets, 1);
  // Always strip strong token shapes, auth headers, PEM keys, userinfo, sensitive query/hash params,
  // data URIs, and Luhn cards without over-redacting benign webpage text like state=active.
  const spans = secretTextSpans(withLiterals, {
    includeCards: true,
    includeAssignments: false,
    includeQueryParams: true,
  });
  return renderRedactionSpans(withLiterals, spans);
}

const SENSITIVE_URL_PARAM_RE =
  /^(?:api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|id[-_]?token|oauth[-_]?token|user[-_]?token|auth[-_]?token|csrf[-_]?token|jwt[-_]?token|reset[-_]?token|client[-_]?secret|secret|token|code|state|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential|password|passwd|passphrase|private[-_]?key|auth|session|session[-_]?id|sessionid|sess|otp|nonce|jwt|bearer)$/i;

const SENSITIVE_HASH_PARAM_RE =
  /(?:^|[#&?;/!])(?:api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|id[-_]?token|oauth[-_]?token|user[-_]?token|auth[-_]?token|csrf[-_]?token|jwt[-_]?token|reset[-_]?token|client[-_]?secret|token|secret|key|auth|code|state|password|passwd|passphrase|private[-_]?key|session|session[-_]?id|sessionid|sess|otp|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential|bearer|jwt|nonce)(?:=|%3d|%253d)/i;

/**
 * Redacts secrets, URL userinfo, sensitive URL query parameters, and sensitive URL fragment tokens
 * before surfacing a URL to logs, traces, or LLMs.
 */
export function redactBrowserUrl(rawUrl: string, secrets: Iterable<string>, depth = 0): string {
  if (!rawUrl) return rawUrl;
  if (depth > 3) return "[redacted]";
  try {
    const parsed = new URL(rawUrl);
    const hadUserInfo = Boolean(parsed.username || parsed.password);
    if (hadUserInfo) {
      parsed.username = "";
      parsed.password = "";
    }
    if (parsed.search) {
      const pairs: string[] = [];
      let queryChanged = false;
      for (const [k, v] of parsed.searchParams.entries()) {
        if (SENSITIVE_URL_PARAM_RE.test(k)) {
          queryChanged = true;
          pairs.push(`${encodeURIComponent(k)}=[redacted]`);
        } else {
          // Recursively scrub nested URLs / embedded secret params (bounded depth) before re-encoding.
          const safeVal = /^https?:\/\//i.test(v)
            ? redactBrowserUrl(v, secrets, depth + 1)
            : redactBrowserText(v, secrets);
          if (safeVal !== v) queryChanged = true;
          pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(safeVal)}`);
        }
      }
      if (queryChanged) {
        parsed.search = pairs.length ? `?${pairs.join("&")}` : "";
        // Avoid double-encoding `[` and `]` inside URL.search serialization
        parsed.search = parsed.search.replace(/%5Bredacted%5D/gi, "[redacted]");
      }
    }
    if (parsed.hash && SENSITIVE_HASH_PARAM_RE.test(parsed.hash)) {
      parsed.hash = "[redacted]";
    }
    let out = redactBrowserText(parsed.href, secrets).replace(/%5Bredacted%5D/gi, "[redacted]");
    if (hadUserInfo) {
      out = out.replace(/^([a-z][a-z0-9+.-]*:\/\/)/i, "$1[redacted]@");
    }
    return out;
  } catch {
    return redactBrowserText(rawUrl, secrets);
  }
}

/**
 * Enforces deterministic snapshot character limits (40k full / 10k action).
 */
export function clipBrowserOutput(
  text: string,
  limitOrMode: "full" | "action" | number = "full",
  offset = 0,
): {
  text: string;
  truncated: boolean;
  totalLength: number;
  nextOffset?: number;
} {
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error("Snapshot offset must be a non-negative integer");
  }
  const limit =
    typeof limitOrMode === "number"
      ? limitOrMode
      : limitOrMode === "action"
        ? ACTION_SNAPSHOT_MAX_CHARS
        : SNAPSHOT_MAX_CHARS;
  const safeOffset = Math.min(text.length, offset);
  const end = Math.min(text.length, safeOffset + limit);
  const slice = text.slice(safeOffset, end);
  if (end >= text.length && safeOffset === 0) {
    return { text: slice, truncated: false, totalLength: text.length };
  }
  if (end < text.length) {
    return {
      text: `${slice}\n... [truncated at offset ${end} of ${text.length} chars]`,
      truncated: true,
      totalLength: text.length,
      nextOffset: end,
    };
  }
  return {
    text: slice,
    truncated: safeOffset > 0,
    totalLength: text.length,
  };
}

/**
 * Builds a zero-attribute reversible secret masking script evaluated inside an isolated
 * CDP execution world (`vizzard-dom-private`), supporting both open AND pierced closed
 * shadow roots without mutating any vz-* attribute onto page DOM nodes.
 */
export function buildMaskSensitiveScript(
  on: boolean,
  secrets: string[],
  allPasswordFields = true,
  snapshotMode = true,
): string {
  return `(() => {
    try {
      globalThis.__vzMaskObserver?.disconnect();
      delete globalThis.__vzMaskObserver;
      const types = globalThis.__vzMaskedTypes ??= new Map();
      for (const [node, prevType] of types) {
        if (!node || !node.isConnected) continue;
        if (prevType === null) node.removeAttribute('type');
        else node.setAttribute('type', prevType);
      }
      types.clear();
      const styles = globalThis.__vzMaskedStyles ??= new Map();
      for (const [node, entry] of styles) {
        if (!node || !node.isConnected) continue;
        const [hadStyle, prevProps] = entry;
        for (const [prop, val, prio] of prevProps.slice().reverse()) {
          if (val) node.style.setProperty(prop, val, prio);
          else node.style.removeProperty(prop);
        }
        if (!hadStyle && node.getAttribute('style') === '') {
          node.removeAttribute('style');
        }
      }
      styles.clear();
      if (!${Boolean(on)}) return 'unmasked';

      const hideNode = (node) => {
        if (!node || !node.style) return;
        const prop = ${Boolean(snapshotMode)} ? 'visibility' : 'opacity';
        if (!styles.has(node)) {
          styles.set(node, [
            node.hasAttribute('style'),
            ['transition-property', prop].map((p) => [
              p,
              node.style.getPropertyValue(p),
              node.style.getPropertyPriority(p)
            ])
          ]);
        }
        node.style.setProperty('transition-property', 'none', 'important');
        node.style.setProperty(prop, ${Boolean(snapshotMode)} ? 'hidden' : '0', 'important');
      };

      const secretList = ${JSON.stringify(secrets)};
      const panSecrets = secretList.filter((s) => /^\\d{12,19}$/.test(s));
      const matchesSecret = (val) => {
        if (typeof val !== 'string' || !val) return false;
        if (secretList.some((s) => s && val.includes(s))) return true;
        if (panSecrets.length > 0) {
          const digits = val.replace(/\\D/g, '');
          if (panSecrets.some((p) => digits.includes(p))) return true;
        }
        return false;
      };

      const roots = [...new Set([document, ...(globalThis.__vzClosedRoots ?? [])])];
      for (let i = 0; i < roots.length; i++) {
        const root = roots[i];
        if (!root || !root.querySelectorAll) continue;
        for (const el of root.querySelectorAll('*')) {
          if (el.shadowRoot && !roots.includes(el.shadowRoot)) {
            roots.push(el.shadowRoot);
          }
        }
      }

      for (const root of roots) {
        if (!root || !root.querySelectorAll) continue;
        for (const field of root.querySelectorAll('input,textarea,select')) {
          const inputType = (field.getAttribute('type') || '').toLowerCase();
          const autoComp = (field.getAttribute('autocomplete') || '').toLowerCase();
          const isPass = inputType === 'password' || autoComp.includes('one-time-code') || autoComp.includes('cc-');
          const hasSecretValue = matchesSecret(field.value || '');
          if (!((${Boolean(allPasswordFields)} && isPass) || hasSecretValue)) continue;
          if (${Boolean(snapshotMode)} && field.tagName === 'INPUT') {
            types.set(field, field.getAttribute('type'));
            field.setAttribute('type', 'password');
          }
          if (hasSecretValue) {
            hideNode(field);
          }
        }
        if (secretList.length > 0 && typeof document.createTreeWalker === 'function') {
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            const textNode = walker.currentNode;
            if (matchesSecret(textNode.textContent || '') && textNode.parentElement) {
              hideNode(textNode.parentElement);
            }
          }
        }
      }
      return 'masked';
    } catch {
      return 'error';
    }
  })()`;
}

async function withCdpTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw new DOMException("CDP operation aborted", "AbortError");
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
        if (signal) {
          onAbort = () => reject(new DOMException("CDP operation aborted", "AbortError"));
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export interface OpenJavaScriptDialog {
  type: string;
  message: string;
  url?: string;
  defaultPrompt?: string;
}

export function formatOpenDialogMessage(dialog: { type: string; message: string }): string {
  const safeMsg = String(dialog.message ?? "").replace(/<\/?untrusted_dialog>/gi, "[tag]");
  return `A JavaScript ${dialog.type} dialog is open (<untrusted_dialog>${JSON.stringify(safeMsg)}</untrusted_dialog>). Handle it with tab_accept_dialog/browser_accept_dialog or tab_dismiss_dialog/browser_dismiss_dialog first.`;
}

function isDialogSafeCdpMethod(method: string): boolean {
  return (
    method === "Page.handleJavaScriptDialog" ||
    method === "Page.enable" ||
    method === "Page.disable" ||
    method === "Emulation.setFocusEmulationEnabled" ||
    method.startsWith("Target.")
  );
}

/**
 * Auto-attaching CDP 1.3 controller for Vizzard agent tabs.
 * Maintains root + OOP-iframe child session lifetimes (`Target.setAutoAttach`),
 * isolated worlds with pierced closed shadow roots, multi-level frame coordinate
 * translation, Accessibility trees, and native trusted `Input.*` dispatch.
 */
export class CdpSessionController {
  private readonly dbg: CdpDebuggerLike;
  private readonly childSessions = new Map<string, CdpChildSessionInfo>();
  private readonly isolatedWorlds = new Map<string, number>();
  private readonly eventSubscribers = new Set<
    (method: string, params: Record<string, unknown>, sessionId?: string) => void
  >();
  private activeDialog: OpenJavaScriptDialog | null = null;
  private readonly dialogWaiters = new Set<(dialog: OpenJavaScriptDialog | null) => void>();
  private attachedBySelf = false;
  private autoAttachEnabled = false;
  private listenersBound = false;
  private passkeyInitScriptId: string | null = null;
  private readonly overlayBindingsAdded = new Set<string>();

  private readonly messageListener = (...args: unknown[]) => {
    this.handleDebuggerMessage(args);
  };

  private readonly detachListener = () => {
    this.autoAttachEnabled = false;
    this.activeDialog = null;
    for (const resolve of [...this.dialogWaiters]) {
      try {
        resolve(null);
      } catch {
        // Ignore waiter errors on detach
      }
    }
    this.dialogWaiters.clear();
    this.passkeyInitScriptId = null;
    this.overlayBindingsAdded.clear();
    this.childSessions.clear();
    this.isolatedWorlds.clear();
  };

  async setWithoutPasskeysEnabled(enabled: boolean, scriptSource: string): Promise<void> {
    if (!this.isAttached()) return;
    if (enabled) {
      if (this.passkeyInitScriptId) return;
      const res = await this.send<{ identifier?: string }>(
        "Page.addScriptToEvaluateOnNewDocument",
        { source: scriptSource },
        undefined,
        3_000,
      ).catch(() => null);
      if (res?.identifier) {
        this.passkeyInitScriptId = res.identifier;
      }
      return;
    }
    if (this.passkeyInitScriptId) {
      const id = this.passkeyInitScriptId;
      this.passkeyInitScriptId = null;
      await this.send(
        "Page.removeScriptToEvaluateOnNewDocument",
        { identifier: id },
        undefined,
        3_000,
      ).catch(() => {});
    }
  }

  onEvent(
    listener: (method: string, params: Record<string, unknown>, sessionId?: string) => void,
  ): () => void {
    this.eventSubscribers.add(listener);
    return () => {
      this.eventSubscribers.delete(listener);
    };
  }

  getActiveDialog() {
    return this.activeDialog;
  }

  async handleJavaScriptDialog(
    accept: boolean,
    promptText?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.ensureAttached(signal);
    await this.send(
      "Page.handleJavaScriptDialog",
      {
        accept,
        ...(accept && promptText !== undefined ? { promptText } : {}),
      },
      undefined,
      4_000,
      signal,
    );
    this.activeDialog = null;
  }

  constructor(webContentsOrDebugger: Pick<WebContents, "debugger"> | CdpDebuggerLike) {
    this.dbg =
      "debugger" in webContentsOrDebugger
        ? (webContentsOrDebugger.debugger as unknown as CdpDebuggerLike)
        : webContentsOrDebugger;
  }

  getChildSessionIds(): string[] {
    return [...this.childSessions.keys()];
  }

  getChildSession(sessionId: string): CdpChildSessionInfo | undefined {
    return this.childSessions.get(sessionId);
  }

  isAttached(): boolean {
    try {
      return this.dbg.isAttached();
    } catch {
      return false;
    }
  }

  async ensureAttached(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new DOMException("CDP attach aborted", "AbortError");
    }
    if (!this.dbg.isAttached()) {
      this.dbg.attach("1.3");
      this.attachedBySelf = true;
    }
    if (!this.listenersBound) {
      this.dbg.on("message", this.messageListener);
      this.dbg.on("detach", this.detachListener);
      this.listenersBound = true;
    }
    if (!this.autoAttachEnabled) {
      await this.send("Page.enable", {}, undefined, 3_000, signal).catch(() => {});
      await this.send(
        "Target.setAutoAttach",
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
        undefined,
        5_000,
        signal,
      ).catch(() => {});
      this.autoAttachEnabled = true;
    }
  }

  private async raceWithDialog<T>(
    promise: Promise<T>,
  ): Promise<{ kind: "ok"; value: T } | { kind: "dialog"; dialog: OpenJavaScriptDialog }> {
    if (this.activeDialog) {
      promise.catch(() => {});
      return { kind: "dialog", dialog: this.activeDialog };
    }
    let waiter: ((dialog: OpenJavaScriptDialog | null) => void) | undefined;
    const dialogPromise = new Promise<{ kind: "dialog"; dialog: OpenJavaScriptDialog }>((resolve, reject) => {
      waiter = (dialog) => {
        if (!dialog) {
          reject(new DOMException("CDP session detached while waiting on dialog", "AbortError"));
          return;
        }
        resolve({ kind: "dialog", dialog });
      };
      this.dialogWaiters.add(waiter);
    });
    const wrapped = promise.then((value) => ({ kind: "ok" as const, value }));
    try {
      const winner = await Promise.race([wrapped, dialogPromise]);
      if (winner.kind === "dialog") {
        // Prevent unhandled rejection when the blocked CDP command later times out or fails.
        wrapped.catch(() => {});
      }
      return winner;
    } finally {
      if (waiter) this.dialogWaiters.delete(waiter);
    }
  }

  async send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 10_000,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.activeDialog && !isDialogSafeCdpMethod(method)) {
      throw new Error(formatOpenDialogMessage(this.activeDialog));
    }
    const call = sessionId
      ? this.dbg.sendCommand(method, params, sessionId)
      : this.dbg.sendCommand(method, params);
    return (await withCdpTimeout(call, timeoutMs, method, signal)) as T;
  }

  async getFrameTree(
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<CdpFrameSnapshot[]> {
    const res = await this.send<{ frameTree?: CdpFrameNode }>(
      "Page.getFrameTree",
      {},
      sessionId,
      5_000,
      signal,
    );
    const out: CdpFrameSnapshot[] = [];
    const walk = (node?: CdpFrameNode) => {
      if (!node?.frame?.id) return;
      out.push({
        frameId: node.frame.id,
        parentId: node.frame.parentId,
        loaderId: node.frame.loaderId ?? "",
        securityOrigin: node.frame.securityOrigin ?? "",
        url: node.frame.url ?? "",
        sessionId,
      });
      for (const child of node.childFrames ?? []) {
        walk(child);
      }
    };
    walk(res?.frameTree);
    return out;
  }

  async getAllFrames(signal?: AbortSignal): Promise<CdpFrameSnapshot[]> {
    const all: CdpFrameSnapshot[] = [];
    const sessions: Array<string | undefined> = [undefined, ...this.childSessions.keys()];
    for (const sessionId of sessions) {
      try {
        const frames = await this.getFrameTree(sessionId, signal);
        all.push(...frames);
      } catch {
        // Ignore frame tree failures on closing or restricted frames
      }
    }
    return all;
  }

  async captureDocumentSignature(signal?: AbortSignal): Promise<string> {
    const frames = await this.getAllFrames(signal);
    return JSON.stringify(
      frames.map((f) => ({
        s: f.sessionId ?? "root",
        f: f.frameId,
        l: f.loaderId,
      })),
    );
  }

  async fetchAllAccessibilityTrees(
    signal?: AbortSignal,
  ): Promise<CdpAccessibilityTreeBundle[]> {
    await this.ensureAttached(signal);
    const bundles: CdpAccessibilityTreeBundle[] = [];
    const seenFrames = new Set<string>();
    const sessions: Array<string | undefined> = [undefined, ...this.childSessions.keys()];
    const sessionFrames = new Map<string | undefined, CdpFrameSnapshot[]>();
    const childOwnedRootFrames = new Set<string>();

    for (const sessionId of sessions) {
      const frames = await this.getFrameTree(sessionId, signal).catch(() => []);
      sessionFrames.set(sessionId, frames);
      if (sessionId && frames[0]?.frameId) {
        childOwnedRootFrames.add(frames[0].frameId);
      }
    }

    for (const sessionId of sessions) {
      try {
        await this.send("Accessibility.enable", {}, sessionId, 3_000, signal).catch(
          () => {},
        );
        const frames = sessionFrames.get(sessionId) ?? [];
        const rootFrame = frames[0];
        const frameLoaderById = new Map<string, string>();
        for (const f of frames) {
          if (f.frameId && f.loaderId) {
            frameLoaderById.set(f.frameId, f.loaderId);
          }
        }
        const rootFrameId = rootFrame?.frameId ?? (sessionId ? `session:${sessionId}` : "main");
        if (!seenFrames.has(rootFrameId)) {
          const treeRes = await this.send<{ nodes?: CdpAXNode[] }>(
            "Accessibility.getFullAXTree",
            {},
            sessionId,
            10_000,
            signal,
          );
          if (Array.isArray(treeRes?.nodes)) {
            seenFrames.add(rootFrameId);
            bundles.push({
              sessionId,
              frameId: rootFrameId,
              loaderId: rootFrame?.loaderId ?? "",
              nodes: treeRes.nodes,
              frameLoaderById,
            });
          }
        }

        // Also fetch AX trees for same-process child frames (e.g. same-origin / srcdoc iframes)
        // skipping frames already owned by a dedicated OOPIF child session.
        for (const childFrame of frames.slice(1)) {
          if (
            !childFrame.frameId ||
            seenFrames.has(childFrame.frameId) ||
            (!sessionId && childOwnedRootFrames.has(childFrame.frameId))
          ) {
            continue;
          }
          const childTree = await this.send<{ nodes?: CdpAXNode[] }>(
            "Accessibility.getFullAXTree",
            { frameId: childFrame.frameId },
            sessionId,
            5_000,
            signal,
          ).catch(() => null);
          if (Array.isArray(childTree?.nodes) && childTree.nodes.length > 0) {
            seenFrames.add(childFrame.frameId);
            bundles.push({
              sessionId,
              frameId: childFrame.frameId,
              loaderId: childFrame.loaderId ?? "",
              nodes: childTree.nodes,
              frameLoaderById,
            });
          }
        }
      } catch {
        // Detached child OOPIF or restricted session
      }
    }
    return bundles;
  }

  async getOrCreateIsolatedWorld(
    frameId: string,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<number> {
    const key = `${sessionId ?? "root"}:${frameId}`;
    const existing = this.isolatedWorlds.get(key);
    if (existing !== undefined) return existing;
    const res = await this.send<{ executionContextId: number }>(
      "Page.createIsolatedWorld",
      { frameId, worldName: "vizzard-dom-private" },
      sessionId,
      4_000,
      signal,
    );
    this.isolatedWorlds.set(key, res.executionContextId);
    return res.executionContextId;
  }

  /**
   * Evaluates UI overlay code inside CDP's isolated world (`vizzard-dom-private`),
   * ensuring a binding like `__vzOverlayAction` is registered solely in that
   * isolated world so untrusted page scripts cannot invoke or spoof host actions.
   */
  async evalInOverlayWorldResult(
    expression: string,
    bindingName = "__vzOverlayAction",
  ): Promise<{ ok: boolean; value?: unknown; contextId?: number }> {
    try {
      await this.ensureAttached();
      const frames = await this.getFrameTree();
      const mainFrame = frames.find((f) => !f.parentId) ?? frames[0];
      if (!mainFrame?.frameId) return { ok: false };
      const key = `root:${mainFrame.frameId}`;
      const runInWorld = async (): Promise<{ ok: boolean; value?: unknown; contextId?: number }> => {
        const contextId = await this.getOrCreateIsolatedWorld(mainFrame.frameId);
        if (bindingName && !this.overlayBindingsAdded.has(bindingName)) {
          await this.send("Runtime.enable", {}, undefined, 2_000).catch(() => {});
          await this.send(
            "Runtime.addBinding",
            { name: bindingName, executionContextName: "vizzard-dom-private" },
            undefined,
            2_000,
          ).catch(() => {});
          this.overlayBindingsAdded.add(bindingName);
        }
        const res = await this.send<{
          result?: { value?: unknown };
          exceptionDetails?: unknown;
        }>(
          "Runtime.evaluate",
          { expression, contextId, awaitPromise: true, returnByValue: true },
          undefined,
          3_000,
        );
        if (res?.exceptionDetails) {
          return { ok: false, contextId };
        }
        return { ok: true, value: res?.result?.value, contextId };
      };
      try {
        return await runInWorld();
      } catch {
        // Navigation or frame swap may invalidate the cached isolated world contextId; evict and retry once.
        this.isolatedWorlds.delete(key);
        if (bindingName) this.overlayBindingsAdded.delete(bindingName);
        return await runInWorld();
      }
    } catch {
      return { ok: false };
    }
  }

  async evalInOverlayWorld(
    expression: string,
    bindingName = "__vzOverlayAction",
  ): Promise<number | null> {
    const out = await this.evalInOverlayWorldResult(expression, bindingName);
    return out.ok && out.contextId !== undefined ? out.contextId : null;
  }

  private collectClosedShadowRoots(
    rootNode: CdpDomNode | undefined,
    defaultFrameId: string,
  ): Map<string, number[]> {
    const map = new Map<string, number[]>();
    if (!rootNode) return map;
    const walk = (node: CdpDomNode, frameId: string) => {
      if (node.shadowRootType === "closed" && node.backendNodeId) {
        const list = map.get(frameId) ?? [];
        list.push(node.backendNodeId);
        map.set(frameId, list);
      }
      for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
        walk(child, frameId);
      }
      if (node.contentDocument) {
        walk(node.contentDocument, node.frameId ?? frameId);
      }
    };
    walk(rootNode, defaultFrameId);
    return map;
  }

  private async evaluateInFrame(
    frameId: string,
    expression: string,
    sessionId?: string,
    closedBackendNodeIds: number[] = [],
    signal?: AbortSignal,
  ): Promise<unknown> {
    let contextId: number | undefined;
    if (frameId) {
      contextId = await this.getOrCreateIsolatedWorld(frameId, sessionId, signal).catch(
        () => undefined,
      );
    }
    if (contextId === undefined) {
      // Never execute scripts carrying live secrets in the untrusted page main world.
      throw new Error("Isolated world unavailable for frame evaluation.");
    }

    if (contextId !== undefined && closedBackendNodeIds.length > 0) {
      const args: Array<{ objectId: string }> = [];
      for (const backendNodeId of closedBackendNodeIds) {
        const resolved = await this.send<{ object?: { objectId?: string } }>(
          "DOM.resolveNode",
          {
            backendNodeId,
            executionContextId: contextId,
            objectGroup: "vz-closed-roots",
          },
          sessionId,
          2_000,
          signal,
        ).catch(() => null);
        if (resolved?.object?.objectId) {
          args.push({ objectId: resolved.object.objectId });
        }
      }
      if (args.length > 0) {
        await this.send(
          "Runtime.callFunctionOn",
          {
            executionContextId: contextId,
            functionDeclaration: "function(...roots) { globalThis.__vzClosedRoots = roots; }",
            arguments: args,
          },
          sessionId,
          2_000,
          signal,
        ).catch(() => {});
      }
    }

    try {
      const res = await this.send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
        "Runtime.evaluate",
        {
          ...(contextId !== undefined ? { contextId } : {}),
          expression,
          returnByValue: true,
        },
        sessionId,
        2_000,
        signal,
      );
      if (res?.exceptionDetails) {
        throw new Error("Isolated-world frame evaluation threw an exception.");
      }
      return res?.result?.value;
    } finally {
      if (closedBackendNodeIds.length > 0) {
        await this.send(
          "Runtime.releaseObjectGroup",
          { objectGroup: "vz-closed-roots" },
          sessionId,
          1_500,
          signal,
        ).catch(() => {});
      }
    }
  }

  /**
   * Evaluates a script inside `vizzard-dom-private` across the main frame, every subframe,
   * and every attached OOPIF child session, optionally exposing closed shadow roots via
   * `globalThis.__vzClosedRoots`. Fails closed if any session or frame evaluation fails.
   */
  async evalInOverlayWorldAllFrames(
    expression: string,
    opts: { includeClosedRoots?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ ok: boolean; totalMasked: number }> {
    let totalMasked = 0;
    try {
      await this.ensureAttached(opts.signal);
      const sessions: Array<string | undefined> = [undefined, ...this.childSessions.keys()];
      for (const sessionId of sessions) {
        const frames = await this.getFrameTree(sessionId, opts.signal).catch(() => []);
        if (frames.length === 0) {
          return { ok: false, totalMasked };
        }
        let closedByFrame = new Map<string, number[]>();
        if (opts.includeClosedRoots !== false) {
          const docRes = await this.send<{ root?: CdpDomNode }>(
            "DOM.getDocument",
            { depth: -1, pierce: true },
            sessionId,
            3_000,
            opts.signal,
          ).catch(() => null);
          closedByFrame = this.collectClosedShadowRoots(docRes?.root, frames[0].frameId);
        }
        for (const frame of frames) {
          const val = await this.evaluateInFrame(
            frame.frameId,
            expression,
            sessionId,
            closedByFrame.get(frame.frameId) ?? [],
            opts.signal,
          );
          if (typeof val === "number" && Number.isFinite(val)) {
            totalMasked += val;
          }
        }
      }
      return { ok: true, totalMasked };
    } catch {
      return { ok: false, totalMasked };
    }
  }

  async maskSensitiveDom(
    secrets: Iterable<string>,
    opts: { allPasswordFields?: boolean; snapshotMode?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.isAttached()) return;
    const secretArray = [...secrets].filter(Boolean);
    const expr = buildMaskSensitiveScript(
      true,
      secretArray,
      opts.allPasswordFields ?? true,
      opts.snapshotMode ?? true,
    );
    const sessions: Array<string | undefined> = [undefined, ...this.childSessions.keys()];
    for (const sessionId of sessions) {
      const frames = await this.getFrameTree(sessionId, signal).catch(() => []);
      if (frames.length === 0) {
        // Never run secret-bearing mask scripts in the untrusted page main world.
        throw new Error("Frame tree unavailable for isolated-world DOM masking.");
      }

      const docRes = await this.send<{ root?: CdpDomNode }>(
        "DOM.getDocument",
        { depth: -1, pierce: true },
        sessionId,
        3_000,
        signal,
      ).catch(() => null);
      const closedByFrame = this.collectClosedShadowRoots(
        docRes?.root,
        frames[0].frameId,
      );

      let firstFrameErr: unknown = null;
      for (const frame of frames) {
        try {
          await this.evaluateInFrame(
            frame.frameId,
            expr,
            sessionId,
            closedByFrame.get(frame.frameId) ?? [],
            signal,
          );
        } catch (err) {
          if (!firstFrameErr) firstFrameErr = err;
        }
      }
      if (firstFrameErr) {
        throw firstFrameErr;
      }
    }
  }

  async restoreSensitiveDom(signal?: AbortSignal): Promise<void> {
    if (!this.isAttached()) return;
    const expr = buildMaskSensitiveScript(false, [], false, false);
    const sessions: Array<string | undefined> = [undefined, ...this.childSessions.keys()];
    for (const sessionId of sessions) {
      const frames = await this.getFrameTree(sessionId, signal).catch(() => []);
      if (frames.length === 0) {
        // Never run secret-bearing mask scripts in the untrusted page main world.
        throw new Error("Frame tree unavailable for isolated-world DOM masking.");
      }
      for (const frame of frames) {
        await this.evaluateInFrame(frame.frameId, expr, sessionId, [], signal).catch(
          () => {},
        );
      }
    }
  }

  async verifyBackendNodeLive(
    backendNodeId: number,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      const res = await this.send<{ node?: { backendNodeId?: number } }>(
        "DOM.describeNode",
        { backendNodeId },
        sessionId,
        3_000,
        signal,
      );
      return Boolean(res?.node?.backendNodeId || res?.node);
    } catch {
      return false;
    }
  }

  async getFrameOwnerOffset(
    frameId: string,
    parentSessionId?: string,
    signal?: AbortSignal,
  ): Promise<{ x: number; y: number }> {
    try {
      const owner = await this.send<{ backendNodeId?: number }>(
        "DOM.getFrameOwner",
        { frameId },
        parentSessionId,
        3_000,
        signal,
      );
      if (!owner?.backendNodeId) return { x: 0, y: 0 };
      const box = await this.send<{ model?: { content?: number[] } }>(
        "DOM.getBoxModel",
        { backendNodeId: owner.backendNodeId },
        parentSessionId,
        3_000,
        signal,
      );
      const content = box?.model?.content;
      if (Array.isArray(content) && content.length >= 2) {
        return { x: content[0], y: content[1] };
      }
    } catch {
      // Main frame or unavailable owner frame
    }
    return { x: 0, y: 0 };
  }

  /**
   * Walks nested frame hierarchy (`frameId -> parentId -> root`) accumulating `DOM.getFrameOwner`
   * + `DOM.getBoxModel` offsets across arbitrarily nested OOPIF and same-process iframes.
   */
  async getAccumulatedFrameOffset(
    frameId: string,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<{ x: number; y: number }> {
    const frames = await this.getAllFrames(signal).catch(() => []);
    if (frames.length === 0) {
      return sessionId ? await this.getFrameOwnerOffset(frameId, undefined, signal) : { x: 0, y: 0 };
    }
    const byId = new Map(frames.map((f) => [f.frameId, f]));
    let totalX = 0;
    let totalY = 0;
    let cursor = byId.get(frameId);
    const visited = new Set<string>();

    while (cursor && !visited.has(cursor.frameId)) {
      visited.add(cursor.frameId);
      if (!cursor.parentId && !cursor.sessionId) break;
      const parent = cursor.parentId ? byId.get(cursor.parentId) : undefined;
      const parentSessionId = parent?.sessionId;
      // Only cross-target OOPIFs use target-local coordinates; same-session child frames
      // already report DOM.getBoxModel relative to their owning session's viewport.
      if (cursor.sessionId !== parentSessionId) {
        const delta = await this.getFrameOwnerOffset(cursor.frameId, parentSessionId, signal);
        totalX += delta.x;
        totalY += delta.y;
      }
      cursor = parent;
    }

    if (totalX === 0 && totalY === 0 && sessionId) {
      return await this.getFrameOwnerOffset(frameId, undefined, signal);
    }
    return { x: totalX, y: totalY };
  }

  async clampPointToViewport(
    x: number,
    y: number,
    signal?: AbortSignal,
  ): Promise<{ x: number; y: number }> {
    try {
      const metrics = await this.send<{
        cssVisualViewport?: { clientWidth?: number; clientHeight?: number };
      }>("Page.getLayoutMetrics", {}, undefined, 2_000, signal);
      const vw = metrics?.cssVisualViewport?.clientWidth;
      const vh = metrics?.cssVisualViewport?.clientHeight;
      if (vw && vh && vw > 0 && vh > 0) {
        return {
          x: Math.max(0, Math.min(Math.ceil(vw) - 1, Math.round(x))),
          y: Math.max(0, Math.min(Math.ceil(vh) - 1, Math.round(y))),
        };
      }
    } catch {
      // Fallback to raw rounded point
    }
    return { x: Math.round(x), y: Math.round(y) };
  }

  async getBoxForBackendNode(
    backendNodeId: number,
    opts: {
      sessionId?: string;
      frameId?: string;
      frameOffset?: { x: number; y: number };
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<ElementBox | null> {
    const { sessionId, frameId, signal } = opts;
    const timeoutMs = opts.timeoutMs ?? 4_000;
    let box: ElementBox | null = null;
    // Prefer DOM.getContentQuads FIRST because CDP returns viewport-relative CSS coordinates
    // (whereas DOM.getBoxModel returns document-absolute coordinates that drift when scrolled!).
    try {
      const quadsRes = await this.send<{ quads?: number[][] }>(
        "DOM.getContentQuads",
        { backendNodeId },
        sessionId,
        Math.min(timeoutMs, 3_000),
        signal,
      );
      const q = quadsRes?.quads?.[0];
      if (Array.isArray(q) && q.length >= 8) {
        const xs = [q[0], q[2], q[4], q[6]];
        const ys = [q[1], q[3], q[5], q[7]];
        const minX = Math.min(...xs);
        const maxX = Math.max(...xs);
        const minY = Math.min(...ys);
        const maxY = Math.max(...ys);
        const width = Math.max(0, maxX - minX);
        const height = Math.max(0, maxY - minY);
        if (width > 0 && height > 0) {
          box = {
            x: Math.round(minX),
            y: Math.round(minY),
            width: Math.round(width),
            height: Math.round(height),
            centerX: Math.round((minX + maxX) / 2),
            centerY: Math.round((minY + maxY) / 2),
          };
        }
      }
    } catch {
      // Fall back to DOM.getBoxModel below
    }

    if (!box) {
      try {
        const modelRes = await this.send<{
          model?: { content?: number[]; width?: number; height?: number };
        }>("DOM.getBoxModel", { backendNodeId }, sessionId, timeoutMs, signal);
        const quad = modelRes?.model?.content;
        if (Array.isArray(quad) && quad.length >= 8) {
          const xs = [quad[0], quad[2], quad[4], quad[6]];
          const ys = [quad[1], quad[3], quad[5], quad[7]];
          const minX = Math.min(...xs);
          const maxX = Math.max(...xs);
          const minY = Math.min(...ys);
          const maxY = Math.max(...ys);
          const width = Math.max(0, maxX - minX);
          const height = Math.max(0, maxY - minY);
          if (width > 0 && height > 0) {
            box = {
              x: Math.round(minX),
              y: Math.round(minY),
              width: Math.round(width),
              height: Math.round(height),
              centerX: Math.round(minX + width / 2),
              centerY: Math.round(minY + height / 2),
            };
          }
        }
      } catch {
        // Unavailable box model
      }
    }

    if (!box) return null;

    if (opts.frameOffset) {
      const offset = opts.frameOffset;
      return {
        x: box.x + offset.x,
        y: box.y + offset.y,
        width: box.width,
        height: box.height,
        centerX: box.centerX + offset.x,
        centerY: box.centerY + offset.y,
      };
    }

    if (frameId && (sessionId || frameId !== "main")) {
      const offset = await this.getAccumulatedFrameOffset(frameId, sessionId, signal);
      return {
        x: box.x + offset.x,
        y: box.y + offset.y,
        width: box.width,
        height: box.height,
        centerX: box.centerX + offset.x,
        centerY: box.centerY + offset.y,
      };
    }

    return box;
  }

  async scrollIntoViewAndGetBox(
    backendNodeId: number,
    opts: {
      sessionId?: string;
      frameId?: string;
      align?: "center" | "start" | "end";
      signal?: AbortSignal;
    } = {},
  ): Promise<ElementBox | null> {
    const { sessionId, frameId, align, signal } = opts;

    if (!align) {
      await this.send(
        "DOM.scrollIntoViewIfNeeded",
        { backendNodeId },
        sessionId,
        4_000,
        signal,
      ).catch(() => {});
    }

    // Reveal target across all nested scroll containers + window (honoring explicit align
    // "center" | "start" | "end" to slide out from sticky headers/footers), wait 2 rAFs for
    // compositor paint to settle, and return exact viewport-relative getBoundingClientRect().
    const centered = await this.send<{ object?: { objectId?: string } }>(
      "DOM.resolveNode",
      { backendNodeId },
      sessionId,
      2_000,
      signal,
    ).catch(() => null);
    if (centered?.object?.objectId) {
      const liveRect = await this.send<{
        result?: {
          value?: { x: number; y: number; width: number; height: number; centerX: number; centerY: number } | null;
        };
      }>(
        "Runtime.callFunctionOn",
        {
          objectId: centered.object.objectId,
          returnByValue: true,
          awaitPromise: true,
          arguments: [{ value: align ?? null }],
          functionDeclaration: `async function(reqAlign) {
            try {
              const el = this;
              if (!el || typeof el.getBoundingClientRect !== 'function') return null;
              const isScrollable = (node) => {
                if (!node || node.nodeType !== 1 || node === document.body || node === document.documentElement) return false;
                const st = window.getComputedStyle(node);
                const ovY = st.overflowY;
                const ovX = st.overflowX;
                const canY = (ovY === 'auto' || ovY === 'scroll' || ovY === 'overlay') && node.scrollHeight > node.clientHeight + 1;
                const canX = (ovX === 'auto' || ovX === 'scroll' || ovX === 'overlay') && node.scrollWidth > node.clientWidth + 1;
                return canY || canX;
              };
              const fitsBox = (r, box) =>
                r.left >= box.left && r.right <= box.right && r.top >= box.top && r.bottom <= box.bottom;
              const isFullyVisible = (targetEl) => {
                const r = targetEl.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) return false;
                const vp = { left: 0, top: 48, right: window.innerWidth, bottom: Math.max(60, window.innerHeight - 24) };
                if (!fitsBox(r, vp)) return false;
                let cur = targetEl.parentElement;
                while (cur && cur !== document.body && cur !== document.documentElement) {
                  if (isScrollable(cur)) {
                    const cb = cur.getBoundingClientRect();
                    if (!fitsBox(r, cb)) return false;
                  }
                  cur = cur.parentElement;
                }
                return true;
              };
              let r = el.getBoundingClientRect();
              if (reqAlign || !isFullyVisible(el)) {
                const blockMode = reqAlign || 'center';
                if (typeof el.scrollIntoView === 'function') {
                  el.scrollIntoView({ block: blockMode, inline: 'nearest', behavior: 'instant' });
                }
                // Also nudge any nested scroll container where the target is still clipped
                let cur = el.parentElement;
                while (cur && cur !== document.body && cur !== document.documentElement) {
                  if (isScrollable(cur)) {
                    const cb = cur.getBoundingClientRect();
                    const cr = el.getBoundingClientRect();
                    if (!fitsBox(cr, cb)) {
                      const dy = blockMode === 'start'
                        ? (cr.top - cb.top - 12)
                        : blockMode === 'end'
                          ? (cr.bottom - cb.bottom + 12)
                          : ((cr.top + cr.height / 2) - (cb.top + cb.height / 2));
                      const dx = (cr.left < cb.left || cr.right > cb.right)
                        ? ((cr.left + cr.width / 2) - (cb.left + cb.width / 2))
                        : 0;
                      cur.scrollTo({ left: cur.scrollLeft + dx, top: cur.scrollTop + dy, behavior: 'instant' });
                    }
                  }
                  cur = cur.parentElement;
                }
                await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
                r = el.getBoundingClientRect();
              }
              if (r.width <= 0 || r.height <= 0) return null;
              return {
                x: Math.round(r.left),
                y: Math.round(r.top),
                width: Math.round(r.width),
                height: Math.round(r.height),
                centerX: Math.round(r.left + r.width / 2),
                centerY: Math.round(r.top + r.height / 2),
              };
            } catch {
              return null;
            }
          }`,
        },
        sessionId,
        3_000,
        signal,
      ).catch(() => null);

      const rectVal = liveRect?.result?.value;
      if (rectVal && rectVal.width > 0 && rectVal.height > 0) {
        if (frameId && (sessionId || frameId !== "main")) {
          const offset = await this.getAccumulatedFrameOffset(frameId, sessionId, signal).catch(
            () => ({ x: 0, y: 0 }),
          );
          return {
            x: rectVal.x + offset.x,
            y: rectVal.y + offset.y,
            width: rectVal.width,
            height: rectVal.height,
            centerX: rectVal.centerX + offset.x,
            centerY: rectVal.centerY + offset.y,
          };
        }
        return rectVal;
      }
    }

    return this.getBoxForBackendNode(backendNodeId, { sessionId, frameId, signal });
  }

  /**
   * Probes up to 9 prioritized points (center, 4 quadrants, 4 inset midpoints) — or a single
   * explicit pre-dispatch verification point — piercing open shadow DOM roots and resolving
   * zero-size checkbox/radio inputs to their associated `<label>` proxy.
   */
  async findClickablePointForBackendNode(
    backendNodeId: number,
    opts: {
      sessionId?: string;
      frameId?: string;
      dispatchPoint?: { x: number; y: number };
      signal?: AbortSignal;
    } = {},
  ): Promise<{
    isClickable: boolean;
    x: number | null;
    y: number | null;
    location: string | null;
    ignoresPointer?: boolean;
    disabled?: boolean;
    fileInput?: boolean;
    blocker?: string;
    blockerInteractive?: boolean;
    isContentEditable?: boolean;
    label?: string;
  }> {
    const resolved = await this.send<{ object?: { objectId?: string } }>(
      "DOM.resolveNode",
      { backendNodeId },
      opts.sessionId,
      2_000,
      opts.signal,
    ).catch(() => null);
    const objectId = resolved?.object?.objectId;
    if (!objectId) {
      return { isClickable: false, x: null, y: null, location: null, blocker: "unavailable" };
    }

    let offset = { x: 0, y: 0 };
    if (opts.frameId && (opts.sessionId || opts.frameId !== "main")) {
      offset = await this.getAccumulatedFrameOffset(opts.frameId, opts.sessionId, opts.signal).catch(
        () => ({ x: 0, y: 0 }),
      );
    }

    const localDispatchPoint = opts.dispatchPoint
      ? { x: opts.dispatchPoint.x - offset.x, y: opts.dispatchPoint.y - offset.y }
      : null;

    const res = await this.send<{
      result?: {
        value?: {
          isClickable: boolean;
          x: number | null;
          y: number | null;
          location: string | null;
          ignoresPointer?: boolean;
          disabled?: boolean;
          fileInput?: boolean;
          blocker?: string;
          blockerInteractive?: boolean;
          isContentEditable?: boolean;
          label?: string;
        };
      };
    }>(
      "Runtime.callFunctionOn",
      {
        objectId,
        returnByValue: true,
        arguments: [{ value: localDispatchPoint }],
        functionDeclaration: `function(pointToCheck) {
          const el = this;
          if (!el || el.nodeType !== 1 || !el.isConnected) {
            return { isClickable: false, x: null, y: null, location: null, blocker: 'detached' };
          }
          const tag = el.tagName.toLowerCase();
          const label = (
            el.getAttribute('aria-label') ||
            el.getAttribute('title') ||
            el.innerText ||
            el.textContent ||
            el.getAttribute('placeholder') ||
            ''
          ).replace(/\\s+/g, ' ').trim().slice(0, 60);
          const isContentEditable = el.getAttribute('contenteditable') === 'true' || Boolean(el.isContentEditable);

          if (el.disabled === true && ['button','input','select','textarea','fieldset','option'].includes(tag)) {
            return { isClickable: false, x: null, y: null, location: null, disabled: true, blocker: 'Target <' + tag + '> is disabled.', label };
          }
          if (tag === 'input' && String(el.type || el.getAttribute('type') || '').toLowerCase() === 'file') {
            return { isClickable: false, x: null, y: null, location: null, fileInput: true, blocker: 'Cannot click <input type="file"> directly; use tab_upload.', label };
          }

          const st = window.getComputedStyle(el);
          if (st.pointerEvents === 'none') {
            return { isClickable: false, x: null, y: null, location: null, ignoresPointer: true, isContentEditable, label };
          }

          const pierceHit = (px, py) => {
            const root = (el.getRootNode && el.getRootNode()) || el.ownerDocument || document;
            let hit = root && typeof root.elementFromPoint === 'function'
              ? root.elementFromPoint(px, py)
              : document.elementFromPoint(px, py);
            while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function') {
              const inner = hit.shadowRoot.elementFromPoint(px, py);
              if (!inner || inner === hit) break;
              hit = inner;
            }
            return hit;
          };

          const isInteractiveNode = (n) => {
            if (!n || n.nodeType !== 1) return false;
            const t = n.tagName.toLowerCase();
            if (t === 'button' || t === 'a' || t === 'input' || t === 'select' || t === 'textarea') return true;
            const r = (n.getAttribute('role') || '').toLowerCase();
            return ['button','link','menuitem','tab','option','checkbox','radio','switch'].includes(r);
          };

          const hitMatchesTarget = (hit, targetEl) => {
            if (!hit) return false;
            if (hit === targetEl || (targetEl.contains && targetEl.contains(hit))) return true;
            // Associated <label> clicking its form control without an intervening interactive element
            const lbl = hit.closest ? hit.closest('label') : null;
            if (lbl && lbl.control === targetEl) {
              let c = hit;
              while (c && c !== lbl) {
                if (isInteractiveNode(c) && c !== targetEl) return false;
                c = c.parentElement;
              }
              return true;
            }
            return false;
          };

          let effectiveEl = el;
          let rect = el.getBoundingClientRect();

          // Zero-size hidden checkbox/radio inputs: resolve associated <label> proxy
          if ((rect.width <= 0 || rect.height <= 0) && !pointToCheck && tag === 'input') {
            const inputType = String(el.type || '').toLowerCase();
            if (inputType === 'checkbox' || inputType === 'radio') {
              const forId = el.id;
              const proxy =
                (el.labels && el.labels[0]) ||
                (forId ? document.querySelector('label[for="' + (window.CSS && window.CSS.escape ? window.CSS.escape(forId) : forId.replace(/"/g, '\\\\"')) + '"]') : null) ||
                (el.closest ? el.closest('label') : null);
              if (proxy) {
                const pr = proxy.getBoundingClientRect();
                if (pr.width > 0 && pr.height > 0) {
                  effectiveEl = proxy;
                  rect = pr;
                }
              }
            }
          }

          if (rect.width <= 0 || rect.height <= 0) {
            return { isClickable: false, x: null, y: null, location: null, blocker: 'zero-size', isContentEditable, label };
          }

          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const inset = Math.min(5, Math.floor(Math.min(rect.width, rect.height) / 4));
          const points = pointToCheck
            ? [{ x: pointToCheck.x, y: pointToCheck.y, name: 'dispatch-point' }]
            : [
                { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, name: 'center' },
                { x: rect.left + rect.width * 0.25, y: rect.top + rect.height * 0.5, name: 'mid-left' },
                { x: rect.left + rect.width * 0.75, y: rect.top + rect.height * 0.5, name: 'mid-right' },
                { x: rect.left + rect.width * 0.5, y: rect.top + rect.height * 0.25, name: 'mid-top' },
                { x: rect.left + rect.width * 0.5, y: rect.top + rect.height * 0.75, name: 'mid-bottom' },
                { x: rect.left + inset, y: rect.top + inset, name: 'top-left' },
                { x: rect.right - inset, y: rect.top + inset, name: 'top-right' },
                { x: rect.left + inset, y: rect.bottom - inset, name: 'bottom-left' },
                { x: rect.right - inset, y: rect.bottom - inset, name: 'bottom-right' },
              ];

          let lastBlocker = '';
          let lastBlockerInteractive = false;
          for (const pt of points) {
            const px = Math.round(pt.x);
            const py = Math.round(pt.y);
            if (px < 0 || py < 0 || px >= vw || py >= vh) continue;
            const hit = pierceHit(px, py);
            if (hitMatchesTarget(hit, effectiveEl) || hitMatchesTarget(hit, el)) {
              return {
                isClickable: true,
                x: px,
                y: py,
                location: effectiveEl !== el ? 'label-' + pt.name : pt.name,
                isContentEditable,
                label,
              };
            }
            if (hit) {
              const hTag = hit.tagName ? hit.tagName.toLowerCase() : 'node';
              const hLbl = (hit.getAttribute && (hit.getAttribute('aria-label') || hit.getAttribute('title')) || hit.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 48);
              lastBlocker = '<' + hTag + (hLbl ? ' "' + hLbl + '"' : '') + '>';
              let anc = hit;
              lastBlockerInteractive = false;
              while (anc && anc !== document.body && anc !== document.documentElement) {
                if (isInteractiveNode(anc)) { lastBlockerInteractive = true; break; }
                anc = anc.parentElement;
              }
            }
          }

          return {
            isClickable: false,
            x: null,
            y: null,
            location: null,
            blocker: lastBlocker || 'obscured',
            blockerInteractive: lastBlockerInteractive,
            isContentEditable,
            label,
          };
        }`,
      },
      opts.sessionId,
      2_500,
      opts.signal,
    ).catch(() => null);

    const val = res?.result?.value;
    if (!val || typeof val !== "object" || typeof val.isClickable !== "boolean") {
      return { isClickable: false, x: null, y: null, location: null, blocker: "unavailable" };
    }
    return {
      ...val,
      x: val.x !== null ? Math.round(val.x + offset.x) : null,
      y: val.y !== null ? Math.round(val.y + offset.y) : null,
    };
  }

  /**
   * Guarded DOM click + focus fallback used for `contenteditable` targets or elements
   * wrapped by non-interactive decorative overlays where raw coordinate clicks miss.
   */
  async clickAndFocusBackendNodeFallback(
    backendNodeId: number,
    opts: { sessionId?: string; signal?: AbortSignal } = {},
  ): Promise<{ clicked: boolean; label?: string }> {
    const resolved = await this.send<{ object?: { objectId?: string } }>(
      "DOM.resolveNode",
      { backendNodeId },
      opts.sessionId,
      2_000,
      opts.signal,
    ).catch(() => null);
    const objectId = resolved?.object?.objectId;
    if (!objectId) return { clicked: false };
    const res = await this.send<{ result?: { value?: { clicked: boolean; label?: string } } }>(
      "Runtime.callFunctionOn",
      {
        objectId,
        returnByValue: true,
        functionDeclaration: `function() {
          const el = this;
          if (!el || el.nodeType !== 1 || !el.isConnected) return { clicked: false };
          const label = (el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
          if (typeof el.click === 'function') el.click();
          if (typeof el.focus === 'function') {
            try { el.focus({ preventScroll: true }); } catch { try { el.focus(); } catch {} }
          }
          return { clicked: true, label };
        }`,
      },
      opts.sessionId,
      2_000,
      opts.signal,
    ).catch(() => null);
    return res?.result?.value ?? { clicked: false };
  }

  /**
   * Ensures a focusable element retains keyboard focus immediately after a click.
   */
  async ensureBackendNodeFocused(
    backendNodeId: number,
    opts: { sessionId?: string; signal?: AbortSignal } = {},
  ): Promise<void> {
    const resolved = await this.send<{ object?: { objectId?: string } }>(
      "DOM.resolveNode",
      { backendNodeId },
      opts.sessionId,
      1_500,
      opts.signal,
    ).catch(() => null);
    const objectId = resolved?.object?.objectId;
    if (!objectId) return;
    await this.send(
      "Runtime.callFunctionOn",
      {
        objectId,
        returnByValue: true,
        functionDeclaration: `function() {
          const el = this;
          if (!el || el.nodeType !== 1 || !el.isConnected) return false;
          const tag = el.tagName.toLowerCase();
          const focusable =
            tag === 'input' || tag === 'textarea' || tag === 'select' ||
            el.getAttribute('contenteditable') === 'true' || Boolean(el.isContentEditable) ||
            el.getAttribute('tabindex') === '0';
          if (focusable && document.activeElement !== el && typeof el.focus === 'function') {
            try { el.focus({ preventScroll: true }); } catch { try { el.focus(); } catch {} }
          }
          return true;
        }`,
      },
      opts.sessionId,
      1_500,
      opts.signal,
    ).catch(() => {});
  }

  /**
   * Verifies that a target backend node is not natively disabled and that `(localX, localY)`
   * actually resolves to the target, a descendant, or a strict `<label>` control association
   * (never an intervening link/button or a covering cookie/modal overlay).
   */
  async verifyClickReceiver(
    backendNodeId: number,
    viewportX: number,
    viewportY: number,
    opts: { sessionId?: string; frameId?: string; signal?: AbortSignal } = {},
  ): Promise<{ blocked: boolean; reason?: string; ariaDisabled?: boolean }> {
    const resolved = await this.send<{ object?: { objectId?: string } }>(
      "DOM.resolveNode",
      { backendNodeId },
      opts.sessionId,
      2_000,
      opts.signal,
    ).catch(() => null);
    const objectId = resolved?.object?.objectId;
    if (!objectId) return { blocked: false };

    let localX = viewportX;
    let localY = viewportY;
    if (opts.frameId && (opts.sessionId || opts.frameId !== "main")) {
      const offset = await this.getAccumulatedFrameOffset(opts.frameId, opts.sessionId, opts.signal).catch(
        () => ({ x: 0, y: 0 }),
      );
      localX = viewportX - offset.x;
      localY = viewportY - offset.y;
    }

    const res = await this.send<{
      result?: { value?: { blocked: boolean; reason?: string; ariaDisabled?: boolean } };
    }>(
      "Runtime.callFunctionOn",
      {
        objectId,
        returnByValue: true,
        arguments: [{ value: localX }, { value: localY }],
        functionDeclaration: `function(x, y) {
          const el = this;
          if (!el || el.nodeType !== 1) return { blocked: false };
          const tag = el.tagName.toLowerCase();
          const ariaDisabled = el.getAttribute('aria-disabled') === 'true';
          if (el.disabled === true && ['button','input','select','textarea','fieldset','option'].includes(tag)) {
            return { blocked: true, reason: 'Target <' + tag + '> is natively disabled.', ariaDisabled };
          }
          if (tag === 'input' && String(el.type || el.getAttribute('type') || '').toLowerCase() === 'file') {
            return { blocked: true, reason: 'Cannot click <input type="file"> directly (opens blocking OS dialog); use tab_upload instead.', ariaDisabled };
          }
          const root = (el.getRootNode && el.getRootNode()) || el.ownerDocument || document;
          const hitRaw = root && typeof root.elementFromPoint === 'function'
            ? root.elementFromPoint(x, y)
            : document.elementFromPoint(x, y);
          let hit = hitRaw;
          // Pierce nested open shadow roots if the point lands on a shadow host
          while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function') {
            const inner = hit.shadowRoot.elementFromPoint(x, y);
            if (!inner || inner === hit) break;
            hit = inner;
          }
          if (!hit) return { blocked: false, ariaDisabled };
          if (hit === el || (el.contains && el.contains(hit))) {
            return { blocked: false, ariaDisabled };
          }
          // Allow strict <label> -> FormControl hits, but reject intervening interactive controls (e.g. <a> inside <label>)
          const labelHit = hit.closest ? hit.closest('label') : null;
          if (labelHit && labelHit.control === el) {
            const isIntervening = hit !== labelHit && hit.closest && hit.closest('a[href], button, input, select, textarea') !== el && hit.closest('a[href], button, input, select, textarea') !== null;
            if (!isIntervening) return { blocked: false, ariaDisabled };
          }
          // Allow target label pointing at a form control if hit IS its associated control
          if (tag === 'label' && el.control && (hit === el.control || el.control.contains?.(hit))) {
            return { blocked: false, ariaDisabled };
          }
          // Ignore Vizzard's own overlay hosts if ever hit transiently
          if (hit.closest && hit.closest('#__vz-cursor-overlay-host, #__vz-control-popup-host, #__vz-watermark-host')) {
            return { blocked: false, ariaDisabled };
          }
          const hitTag = hit.tagName ? hit.tagName.toLowerCase() : 'node';
          const hitRole = hit.getAttribute ? (hit.getAttribute('role') || '') : '';
          const hitText = String(hit.getAttribute?.('aria-label') || hit.innerText || hit.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
          const desc = '<' + hitTag + (hitRole ? ' role="' + hitRole + '"' : '') + (hitText ? ' "' + hitText + '"' : '') + '>';
          return {
            blocked: true,
            reason: 'Click intercepted by covering element ' + desc + ' at (' + Math.round(x) + ', ' + Math.round(y) + '). Dismiss the overlay or target it explicitly.',
            ariaDisabled,
          };
        }`,
      },
      opts.sessionId,
      2_000,
      opts.signal,
    ).catch(() => null);

    return res?.result?.value ?? { blocked: false };
  }

  async resolveControlsAtPoint(
    x: number,
    y: number,
    signal?: AbortSignal,
  ): Promise<{
    backendNodeId: number;
    sessionId?: string;
    controls: Array<{ role: string; name: string }>;
  } | null> {
    const pt = await this.clampPointToViewport(x, y, signal);
    const located = await this.send<{ backendNodeId?: number }>(
      "DOM.getNodeForLocation",
      { x: pt.x, y: pt.y, includeUserAgentShadowDOM: false },
      undefined,
      3_000,
      signal,
    ).catch(() => null);
    if (!located?.backendNodeId) return null;
    const axRes = await this.send<{ nodes?: CdpAXNode[] }>(
      "Accessibility.getPartialAXTree",
      { backendNodeId: located.backendNodeId, fetchRelatives: true },
      undefined,
      3_000,
      signal,
    ).catch(() => null);
    const nodes = axRes?.nodes ?? [];
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    const target = nodes.find((n) => n.backendDOMNodeId === located.backendNodeId);
    const controls: Array<{ role: string; name: string }> = [];
    for (
      let cursor = target;
      cursor && controls.length < 3;
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined
    ) {
      const name = cursor.ignored ? "" : String(cursor.name?.value ?? "").trim();
      if (cursor === target || name) {
        controls.push({
          role: String(cursor.role?.value ?? ""),
          name,
        });
      }
    }
    return { backendNodeId: located.backendNodeId, controls };
  }

  async dispatchTrustedMouseClick(
    x: number,
    y: number,
    opts: {
      button?: "left" | "right" | "middle";
      clickCount?: number;
      modifiers?: number;
      holdMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ dialogOpened?: OpenJavaScriptDialog }> {
    if (this.activeDialog) {
      throw new Error(formatOpenDialogMessage(this.activeDialog));
    }
    const button = opts.button ?? "left";
    const clickCount = Math.max(1, Math.min(3, opts.clickCount ?? 1));
    const modifiers = opts.modifiers ?? 0;
    const clamped = await this.clampPointToViewport(x, y, opts.signal);
    const buttonsMask = button === "right" ? 2 : button === "middle" ? 4 : 1;

    await this.send(
      "Input.dispatchMouseEvent",
      { type: "mouseMoved", x: clamped.x, y: clamped.y, button: "none", buttons: 0, modifiers },
      undefined,
      3_000,
      opts.signal,
    );
    for (let clickIdx = 1; clickIdx <= clickCount; clickIdx += 1) {
      const pressed = await this.raceWithDialog(
        this.send(
          "Input.dispatchMouseEvent",
          {
            type: "mousePressed",
            x: clamped.x,
            y: clamped.y,
            button,
            clickCount: clickIdx,
            buttons: buttonsMask,
            modifiers,
          },
          undefined,
          3_000,
          opts.signal,
        ),
      );
      if (pressed.kind === "dialog") {
        return { dialogOpened: pressed.dialog };
      }
      const hold = opts.holdMs ?? (clickIdx === clickCount ? 14 : 8);
      if (hold > 0) {
        await new Promise((r) => setTimeout(r, hold));
      }
      if (this.activeDialog) {
        return { dialogOpened: this.activeDialog };
      }
      const released = await this.raceWithDialog(
        this.send(
          "Input.dispatchMouseEvent",
          {
            type: "mouseReleased",
            x: clamped.x,
            y: clamped.y,
            button,
            clickCount: clickIdx,
            buttons: 0,
            modifiers,
          },
          undefined,
          3_000,
          opts.signal,
        ),
      );
      if (released.kind === "dialog") {
        return { dialogOpened: released.dialog };
      }
    }
    return {};
  }

  async dispatchTrustedMouseButton(
    event: "down" | "up",
    x: number,
    y: number,
    opts: {
      button?: "left" | "right" | "middle";
      clickCount?: number;
      modifiers?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<void> {
    const button = opts.button ?? "left";
    const modifiers = opts.modifiers ?? 0;
    const clamped = await this.clampPointToViewport(x, y, opts.signal);
    const buttonsMask = button === "right" ? 2 : button === "middle" ? 4 : 1;
    await this.send(
      "Input.dispatchMouseEvent",
      {
        type: event === "down" ? "mousePressed" : "mouseReleased",
        x: clamped.x,
        y: clamped.y,
        button,
        clickCount: opts.clickCount ?? 1,
        buttons: event === "down" ? buttonsMask : 0,
        modifiers,
      },
      undefined,
      3_000,
      opts.signal,
    );
  }

  async dispatchTrustedMouseMove(
    x: number,
    y: number,
    signal?: AbortSignal,
    opts: { buttons?: number; modifiers?: number } = {},
  ): Promise<void> {
    const clamped = await this.clampPointToViewport(x, y, signal);
    await this.send(
      "Input.dispatchMouseEvent",
      {
        type: "mouseMoved",
        x: clamped.x,
        y: clamped.y,
        button: "none",
        buttons: opts.buttons ?? 0,
        modifiers: opts.modifiers ?? 0,
      },
      undefined,
      3_000,
      signal,
    );
  }

  async dispatchTrustedWheelTicks(
    x: number,
    y: number,
    deltaX: number,
    deltaY: number,
    opts: { modifiers?: number; steps?: number; signal?: AbortSignal } = {},
  ): Promise<void> {
    const clamped = await this.clampPointToViewport(x, y, opts.signal);
    const maxMag = Math.max(Math.abs(deltaX), Math.abs(deltaY));
    const steps = Math.max(1, Math.min(12, opts.steps ?? Math.ceil(maxMag / 95)));
    let remX = Math.round(deltaX);
    let remY = Math.round(deltaY);
    for (let i = 0; i < steps && (remX !== 0 || remY !== 0); i += 1) {
      if (opts.signal?.aborted) {
        throw new DOMException("Execution stopped", "AbortError");
      }
      const chunkX = i === steps - 1 ? remX : Math.round(remX / (steps - i));
      const chunkY = i === steps - 1 ? remY : Math.round(remY / (steps - i));
      remX -= chunkX;
      remY -= chunkY;
      await this.send(
        "Input.dispatchMouseEvent",
        {
          type: "mouseWheel",
          x: clamped.x,
          y: clamped.y,
          deltaX: chunkX,
          deltaY: chunkY,
          modifiers: opts.modifiers ?? 0,
        },
        undefined,
        3_000,
        opts.signal,
      );
      if (i < steps - 1 && (remX !== 0 || remY !== 0)) {
        await new Promise((r) => setTimeout(r, 14));
      }
    }
  }

  async dispatchTrustedKeyPress(
    key: string,
    opts: {
      code?: string;
      windowsVirtualKeyCode?: number;
      modifiers?: number;
      text?: string;
      action?: "press" | "down" | "up";
      holdMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ dialogOpened?: OpenJavaScriptDialog }> {
    if (this.activeDialog) {
      throw new Error(formatOpenDialogMessage(this.activeDialog));
    }
    const spec = resolveCdpKeySpec(key);
    const resolvedKey = spec.key;
    const code = opts.code ?? spec.code;
    const vk = opts.windowsVirtualKeyCode ?? spec.windowsVirtualKeyCode;
    const modifiers = opts.modifiers ?? 0;
    const action = opts.action ?? "press";
    const keyText =
      opts.text ??
      ((modifiers & (1 | 2 | 4)) === 0 ? spec.text : undefined);

    if (action === "press" || action === "down") {
      const down = await this.raceWithDialog(
        this.send(
          "Input.dispatchKeyEvent",
          {
            type: keyText ? "keyDown" : "rawKeyDown",
            key: resolvedKey,
            code,
            ...(vk !== undefined ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}),
            ...(keyText ? { text: keyText, unmodifiedText: keyText } : {}),
            modifiers,
          },
          undefined,
          3_000,
          opts.signal,
        ),
      );
      if (down.kind === "dialog") {
        return { dialogOpened: down.dialog };
      }
    }
    if (action === "press" && (opts.holdMs ?? 0) > 0) {
      await new Promise((r) => setTimeout(r, opts.holdMs!));
    }
    if (action === "press" || action === "up") {
      if (this.activeDialog) {
        return { dialogOpened: this.activeDialog };
      }
      const up = await this.raceWithDialog(
        this.send(
          "Input.dispatchKeyEvent",
          {
            type: "keyUp",
            key: resolvedKey,
            code,
            ...(vk !== undefined ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}),
            modifiers,
          },
          undefined,
          3_000,
          opts.signal,
        ),
      );
      if (up.kind === "dialog") {
        return { dialogOpened: up.dialog };
      }
    }
    return {};
  }

  async getViewportSize(signal?: AbortSignal): Promise<[number, number] | null> {
    if (!this.isAttached()) return null;
    const res = await this.send<{
      cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
    }>("Page.getLayoutMetrics", {}, undefined, 2_000, signal).catch(() => null);
    const w = res?.cssLayoutViewport?.clientWidth;
    const h = res?.cssLayoutViewport?.clientHeight;
    return typeof w === "number" && w > 0 && typeof h === "number" && h > 0 ? [w, h] : null;
  }

  async dispatchHandoffMouse(
    event: "move" | "down" | "up",
    x: number,
    y: number,
    button: "left" | "middle" | "right" = "left",
    signal?: AbortSignal,
  ): Promise<void> {
    const clamped = await this.clampPointToViewport(x, y, signal);
    const buttonsMask = button === "right" ? 2 : button === "middle" ? 4 : 1;
    const type =
      event === "move"
        ? "mouseMoved"
        : event === "down"
          ? "mousePressed"
          : "mouseReleased";
    await this.send(
      "Input.dispatchMouseEvent",
      {
        type,
        x: clamped.x,
        y: clamped.y,
        button: event === "move" ? "none" : button,
        buttons: event === "down" ? buttonsMask : 0,
        ...(event === "move" ? {} : { clickCount: 1 }),
      },
      undefined,
      3_000,
      signal,
    );
  }

  async dispatchHandoffWheel(
    x: number,
    y: number,
    deltaX: number,
    deltaY: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const clamped = await this.clampPointToViewport(x, y, signal);
    await this.send(
      "Input.dispatchMouseEvent",
      {
        type: "mouseWheel",
        x: clamped.x,
        y: clamped.y,
        deltaX,
        deltaY,
      },
      undefined,
      3_000,
      signal,
    );
  }

  async dispatchHandoffText(text: string, signal?: AbortSignal): Promise<void> {
    await this.send("Input.insertText", { text }, undefined, 4_000, signal);
  }

  async dispatchHandoffKeyCombo(keyCombo: string, signal?: AbortSignal): Promise<void> {
    const { key, modifiers } = parseKeyComboString(keyCombo);
    await this.dispatchTrustedKeyPress(key, { modifiers, signal });
  }

  async copySelectionText(signal?: AbortSignal): Promise<string> {
    const script = `(() => {
      const readWin = (win) => {
        try {
          const sel = win && win.getSelection ? win.getSelection() : null;
          const text = sel ? String(sel.toString() || '') : '';
          if (text) return text;
          const doc = win && win.document;
          if (!doc) return '';
          for (const f of doc.querySelectorAll('iframe')) {
            try {
              const nested = readWin(f.contentWindow);
              if (nested) return nested;
            } catch {}
          }
        } catch {}
        return '';
      };
      return readWin(window);
    })()`;

    const sessions: Array<string | undefined> = [undefined, ...this.childSessions.keys()];
    for (const childSessionId of sessions) {
      const res = await this.send<{ result?: { value?: unknown } }>(
        "Runtime.evaluate",
        { expression: script, returnByValue: true },
        childSessionId,
        2_000,
        signal,
      ).catch(() => null);
      if (typeof res?.result?.value === "string" && res.result.value.length > 0) {
        return res.result.value;
      }
    }
    return "";
  }

  async readActiveInputField(
    signal?: AbortSignal,
  ): Promise<[string, string, number | null] | null> {
    const script = `(() => {
      const drill = (doc) => {
        if (!doc) return null;
        let field = doc.activeElement;
        while (field) {
          if (field.shadowRoot && field.shadowRoot.activeElement) {
            field = field.shadowRoot.activeElement;
            continue;
          }
          if (field.tagName === 'IFRAME') {
            try {
              if (field.contentDocument && field.contentDocument.activeElement) {
                doc = field.contentDocument;
                field = doc.activeElement;
                continue;
              }
            } catch {
              return null;
            }
          }
          break;
        }
        if (!(field instanceof HTMLInputElement)) return null;
        const winOrigin = doc.location?.origin || location.origin;
        if (field.type === 'password') {
          return [winOrigin, field.value, [...doc.querySelectorAll('input[type="password"]')].indexOf(field)];
        }
        const type = (field.type || '').toLowerCase();
        const inputMode = (field.getAttribute('inputmode') || '').toLowerCase();
        const auto = (field.getAttribute('autocomplete') || '').toLowerCase();
        if (
          ['email', 'text', 'tel', 'search'].includes(type) ||
          inputMode === 'email' ||
          auto.includes('username') ||
          auto.includes('email')
        ) {
          return [winOrigin, field.value, null];
        }
        return null;
      };
      return drill(document);
    })()`;

    const sessions: Array<string | undefined> = [undefined, ...this.childSessions.keys()];
    for (const childSessionId of sessions) {
      const res = await this.send<{ result?: { value?: unknown } }>(
        "Runtime.evaluate",
        { expression: script, returnByValue: true },
        childSessionId,
        2_000,
        signal,
      ).catch(() => null);
      const val = res?.result?.value;
      if (
        Array.isArray(val) &&
        val.length === 3 &&
        typeof val[0] === "string" &&
        typeof val[1] === "string" &&
        (val[2] === null || typeof val[2] === "number")
      ) {
        return [val[0], val[1], val[2]];
      }
    }
    return null;
  }

  async typeHumanText(
    text: string,
    opts: { humanLike?: boolean; chunkedInsert?: boolean; delayMs?: number; signal?: AbortSignal } = {},
  ): Promise<void> {
    if (!text) return;
    const isHumanPaced = opts.humanLike === true && text.length <= 160 && /^[\x09\x0a\x0d\x20-\x7e]*$/.test(text);
    if (!isHumanPaced) {
      if (opts.chunkedInsert) {
        const chunks = splitTextIntoSafeChunks(text);
        for (const chunk of chunks) {
          if (opts.signal?.aborted) {
            throw new DOMException("Execution stopped", "AbortError");
          }
          await this.send("Input.insertText", { text: chunk }, undefined, 5_000, opts.signal);
        }
        return;
      }
      await this.send("Input.insertText", { text }, undefined, 5_000, opts.signal);
      return;
    }
    const baseDelay = typeof opts.delayMs === "number" && opts.delayMs >= 0 ? Math.min(opts.delayMs, 120) : 9;
    for (let i = 0; i < text.length; i += 1) {
      if (opts.signal?.aborted) {
        throw new DOMException("Execution stopped", "AbortError");
      }
      const ch = text[i]!;
      if (ch === "\r") continue;
      if (ch === "\n") {
        await this.dispatchTrustedKeyPress("Enter", { modifiers: 8, signal: opts.signal });
      } else {
        const isUpper = ch >= "A" && ch <= "Z";
        const spec = resolveCdpKeySpec(ch);
        await this.send(
          "Input.dispatchKeyEvent",
          {
            type: "keyDown",
            key: ch,
            code: spec.code,
            ...(spec.windowsVirtualKeyCode !== undefined
              ? {
                  windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
                  nativeVirtualKeyCode: spec.windowsVirtualKeyCode,
                }
              : {}),
            text: ch,
            unmodifiedText: ch.toLowerCase(),
            modifiers: isUpper ? 8 : 0,
          },
          undefined,
          3_000,
          opts.signal,
        );
        await this.send(
          "Input.dispatchKeyEvent",
          {
            type: "keyUp",
            key: ch,
            code: spec.code,
            ...(spec.windowsVirtualKeyCode !== undefined
              ? {
                  windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
                  nativeVirtualKeyCode: spec.windowsVirtualKeyCode,
                }
              : {}),
            modifiers: isUpper ? 8 : 0,
          },
          undefined,
          3_000,
          opts.signal,
        );
      }
      if (baseDelay > 0 && i < text.length - 1) {
        await new Promise((r) => setTimeout(r, baseDelay));
      }
    }
  }

  async focusAndTypeBackendNode(
    backendNodeId: number,
    text: string,
    opts: {
      replace?: boolean;
      humanLike?: boolean;
      chunkedInsert?: boolean;
      delayMs?: number;
      sessionId?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<void> {
    const { sessionId, signal } = opts;
    await this.send("DOM.focus", { backendNodeId }, sessionId, 3_000, signal);
    if (opts.replace) {
      const mod = process.platform === "darwin" ? 4 : 2;
      await this.dispatchTrustedKeyPress("a", {
        code: "KeyA",
        windowsVirtualKeyCode: 65,
        modifiers: mod,
        signal,
      });
      await this.dispatchTrustedKeyPress("Backspace", {
        code: "Backspace",
        windowsVirtualKeyCode: 8,
        signal,
      });
    }
    if (text.length > 0) {
      await this.typeHumanText(text, {
        humanLike: opts.humanLike,
        chunkedInsert: opts.chunkedInsert,
        delayMs: opts.delayMs,
        signal,
      });
    }
  }

  async selectOptionBackendNode(
    backendNodeId: number,
    option: string | number,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; selected?: string; error?: string }> {
    const resolved = await this.send<{ object?: { objectId?: string } }>(
      "DOM.resolveNode",
      { backendNodeId },
      sessionId,
      3_000,
      signal,
    );
    const objectId = resolved?.object?.objectId;
    if (!objectId) {
      return { ok: false, error: "Could not resolve select element" };
    }
    const callRes = await this.send<{
      result?: { value?: { ok: boolean; selected?: string; error?: string } };
      exceptionDetails?: unknown;
    }>(
      "Runtime.callFunctionOn",
      {
        objectId,
        returnByValue: true,
        functionDeclaration: `function(wanted) {
          if (!this || this.tagName?.toLowerCase() !== 'select') {
            return { ok: false, error: 'Not a select element' };
          }
          const opts = Array.from(this.options || []);
          const enabledLabels = () => opts.filter((o) => !o.disabled).map((o) => (o.text || o.value || '').trim()).filter(Boolean);
          let idx = -1;
          if (typeof wanted === 'number') idx = wanted;
          else {
            const w = String(wanted).trim();
            const lower = w.toLocaleLowerCase();
            // Prefer enabled exact match before falling back to disabled match (so disabled error reports clearly)
            idx = opts.findIndex((o) => !o.disabled && (o.value === w || o.text.trim() === w));
            if (idx < 0) {
              idx = opts.findIndex((o) => !o.disabled && (o.value.toLocaleLowerCase() === lower || o.text.trim().toLocaleLowerCase() === lower));
            }
            if (idx < 0) {
              const disabledHit = opts.find((o) => o.disabled && (o.value === w || o.text.trim() === w || o.value.toLocaleLowerCase() === lower || o.text.trim().toLocaleLowerCase() === lower));
              if (disabledHit) {
                return { ok: false, error: 'Option "' + (disabledHit.text || disabledHit.value).trim() + '" is disabled. Available options: ' + enabledLabels().join(', ') };
              }
            }
          }
          if (idx < 0 || idx >= opts.length) {
            return { ok: false, error: 'Option not found. Available options: ' + enabledLabels().join(', ') };
          }
          if (opts[idx].disabled) {
            return { ok: false, error: 'Option "' + (opts[idx].text || opts[idx].value).trim() + '" is disabled. Available options: ' + enabledLabels().join(', ') };
          }
          this.selectedIndex = idx;
          this.dispatchEvent(new Event('input', { bubbles: true }));
          this.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true, selected: opts[idx].text };
        }`,
        arguments: [{ value: option }],
      },
      sessionId,
      4_000,
      signal,
    );
    return callRes?.result?.value ?? { ok: false, error: "Select invocation failed" };
  }

  /**
   * React/Vue controlled-state-safe setter for `date`, `datetime-local`, `time`,
   * `month`, `week`, `color`, and `range` inputs using `HTMLInputElement.prototype.value`
   * descriptor setter + post-write validation & rollback on invalid ISO format.
   */
  async setSpecialInputValueBackendNode(
    backendNodeId: number,
    value: string,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; value?: string; error?: string }> {
    const resolved = await this.send<{ object?: { objectId?: string } }>(
      "DOM.resolveNode",
      { backendNodeId },
      sessionId,
      3_000,
      signal,
    );
    const objectId = resolved?.object?.objectId;
    if (!objectId) {
      return { ok: false, error: "Could not resolve input element" };
    }
    const callRes = await this.send<{
      result?: { value?: { ok: boolean; value?: string; error?: string } };
    }>(
      "Runtime.callFunctionOn",
      {
        objectId,
        returnByValue: true,
        arguments: [{ value }],
        functionDeclaration: `function(rawVal) {
          const el = this;
          if (!el || el.tagName?.toLowerCase() !== 'input') {
            return { ok: false, error: 'Not an input element' };
          }
          const t = String(el.type || '').toLowerCase();
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          const prev = el.value;
          const next = String(rawVal ?? '').trim();
          const formatHints = {
            date: 'YYYY-MM-DD',
            'datetime-local': 'YYYY-MM-DDTHH:mm',
            time: 'HH:mm',
            month: 'YYYY-MM',
            week: 'YYYY-Www',
            color: '#rrggbb',
            range: 'numeric string within min..max',
          };
          const write = (v) => {
            if (setter) setter.call(el, v);
            else el.value = v;
          };
          if (t === 'color') {
            const norm = next.toLowerCase();
            if (!/^#[0-9a-f]{6}$/.test(norm)) {
              return { ok: false, error: 'Invalid color value "' + next + '". Expected format #rrggbb.' };
            }
            write(norm);
          } else if (t === 'range') {
            const num = Number(next);
            if (!Number.isFinite(num)) {
              return { ok: false, error: 'Invalid range value "' + next + '". Expected a number.' };
            }
            write(String(num));
          } else {
            write(next);
            if (next !== '' && el.value !== next) {
              // Accept YYYY-MM-DDTHH:mm vs YYYY-MM-DDTHH:mm:ss when browser normalizes seconds
              const prefixMatch = t === 'datetime-local' && el.value && el.value.startsWith(next.slice(0, 16));
              if (!prefixMatch) {
                write(prev);
                return {
                  ok: false,
                  error: 'Invalid ' + t + ' value "' + next + '". Expected ISO format ' + (formatHints[t] || 'valid value') + '.',
                };
              }
            }
          }
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true, value: el.value };
        }`,
      },
      sessionId,
      4_000,
      signal,
    );
    return callRes?.result?.value ?? { ok: false, error: "Special input setter failed" };
  }

  /**
   * Resolves an ancestor `<form>` target (`{ method, to }`) for a button, input, label, or focused field
   * cleanly in-place via `Runtime.callFunctionOn`.
   */
  async inspectFormSubmits(
    backendNodeId: number,
    opts: { enter?: boolean; sessionId?: string; signal?: AbortSignal } = {},
  ): Promise<{ method: string; to: string } | null> {
    const resolved = await this.send<{ object?: { objectId?: string } }>(
      "DOM.resolveNode",
      { backendNodeId },
      opts.sessionId,
      3_000,
      opts.signal,
    ).catch(() => null);
    const objectId = resolved?.object?.objectId;
    if (!objectId) return null;

    const callRes = await this.send<{
      result?: { value?: { method?: unknown; to?: unknown } | null };
      exceptionDetails?: unknown;
    }>(
      "Runtime.callFunctionOn",
      {
        objectId,
        returnByValue: true,
        functionDeclaration: `function(enter) {
          const node = this && this.nodeType === 1 ? this : this && this.parentElement;
          const labelCtrl = node && node.closest ? node.closest('label') : null;
          const control = enter
            ? node
            : (node && node.closest ? node.closest('button, input') : null) || (labelCtrl && labelCtrl.control);
          const form = control && control.form;
          const isSubmitBtn = Boolean(control && (control.type === 'submit' || control.type === 'image'));
          if (!form || !(isSubmitBtn || (enter && control && control.tagName === 'INPUT'))) return null;
          const own = (name) => {
            const desc = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, name);
            return desc && desc.get ? desc.get.call(form) : form[name];
          };
          const submitter = isSubmitBtn
            ? control
            : Array.from(own('elements') || []).find((el) => el && (el.type === 'submit' || el.type === 'image'));
          const rawMethod = (submitter && submitter.hasAttribute && submitter.hasAttribute('formmethod')
            ? submitter.formMethod
            : own('method')) || 'get';
          const method = String(rawMethod).toLowerCase();
          if (method === 'dialog') return null;
          const rawAction = submitter && submitter.hasAttribute && submitter.hasAttribute('formaction')
            ? submitter.formAction
            : own('action');
          return { method: method.toUpperCase(), to: String(rawAction || '') };
        }`,
        arguments: [{ value: Boolean(opts.enter) }],
      },
      opts.sessionId,
      3_000,
      opts.signal,
    ).catch(() => null);

    const val = callRes?.result?.value;
    return val && typeof val.method === "string" && typeof val.to === "string"
      ? { method: val.method, to: val.to }
      : null;
  }

  /**
   * Resolves a CSS selector via `DOM.getDocument` + `DOM.querySelector` to its `backendNodeId`.
   */
  async querySelectorBackendNode(
    selector: string,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<number | null> {
    const doc = await this.send<{ root?: { nodeId?: number } }>(
      "DOM.getDocument",
      { depth: 0 },
      sessionId,
      3_000,
      signal,
    ).catch(() => null);
    const rootId = doc?.root?.nodeId;
    if (!rootId) return null;

    const q = await this.send<{ nodeId?: number }>(
      "DOM.querySelector",
      { nodeId: rootId, selector },
      sessionId,
      3_000,
      signal,
    );
    if (!q?.nodeId) return null;

    const described = await this.send<{ node?: { backendNodeId?: number } }>(
      "DOM.describeNode",
      { nodeId: q.nodeId },
      sessionId,
      3_000,
      signal,
    ).catch(() => null);
    return described?.node?.backendNodeId ?? null;
  }

  /**
   * Sets `<input type="file">` files cleanly via native CDP `DOM.setFileInputFiles`.
   */
  async setFileInputFiles(
    backendNodeId: number,
    files: string[],
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.send(
      "DOM.setFileInputFiles",
      { backendNodeId, files },
      sessionId,
      4_000,
      signal,
    );
  }

  dispose(): void {
    if (this.listenersBound) {
      if (this.dbg.removeListener) {
        this.dbg.removeListener("message", this.messageListener);
        this.dbg.removeListener("detach", this.detachListener);
      } else if (this.dbg.off) {
        this.dbg.off("message", this.messageListener);
        this.dbg.off("detach", this.detachListener);
      }
      this.listenersBound = false;
    }
    if (this.attachedBySelf && this.isAttached()) {
      try {
        this.dbg.detach();
      } catch {
        // Ignore on already closing targets
      }
    }
    this.attachedBySelf = false;
    this.autoAttachEnabled = false;
    this.activeDialog = null;
    for (const resolve of [...this.dialogWaiters]) {
      try {
        resolve(null);
      } catch {
        // Ignore waiter errors on detach
      }
    }
    this.dialogWaiters.clear();
    this.passkeyInitScriptId = null;
    this.childSessions.clear();
    this.isolatedWorlds.clear();
    this.eventSubscribers.clear();
  }

  private handleDebuggerMessage(args: unknown[]): void {
    let method: string | undefined;
    let params: Record<string, unknown> | undefined;
    let sessionId: string | undefined;

    if (typeof args[1] === "string") {
      method = args[1];
      params = (args[2] as Record<string, unknown>) ?? {};
      sessionId = typeof args[3] === "string" ? args[3] : undefined;
    } else if (args[0] && typeof args[0] === "object" && "method" in args[0]) {
      const msg = args[0] as {
        method?: string;
        params?: Record<string, unknown>;
        sessionId?: string;
      };
      method = msg.method;
      params = msg.params ?? {};
      sessionId = msg.sessionId;
    }

    if (!method || !params) return;

    for (const sub of [...this.eventSubscribers]) {
      try {
        sub(method, params, sessionId);
      } catch {
        // Ignore subscriber error
      }
    }

    if (method === "Page.javascriptDialogOpening") {
      const dialog: OpenJavaScriptDialog = {
        type: String(params.type ?? "alert"),
        message: String(params.message ?? ""),
        url: typeof params.url === "string" ? params.url : undefined,
        defaultPrompt:
          typeof params.defaultPrompt === "string" ? params.defaultPrompt : undefined,
      };
      this.activeDialog = dialog;
      for (const resolve of [...this.dialogWaiters]) {
        resolve(dialog);
      }
      this.dialogWaiters.clear();
      return;
    }

    if (method === "Page.javascriptDialogClosed") {
      this.activeDialog = null;
      return;
    }

    if (method === "Target.attachedToTarget") {
      const childSessionId =
        typeof params.sessionId === "string" ? params.sessionId : undefined;
      const targetInfo =
        (params.targetInfo as { targetId?: string; type?: string; url?: string }) ?? {};
      if (childSessionId && targetInfo.type === "iframe") {
        this.childSessions.set(childSessionId, {
          sessionId: childSessionId,
          targetId: targetInfo.targetId,
          type: targetInfo.type,
          url: targetInfo.url,
        });
        void this.send("Page.enable", {}, childSessionId, 3_000).catch(() => {});
        void this.send(
          "Target.setAutoAttach",
          { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
          childSessionId,
          3_000,
        ).catch(() => {});
      }
      return;
    }

    if (method === "Target.detachedFromTarget") {
      const detachedId =
        typeof params.sessionId === "string" ? params.sessionId : undefined;
      if (detachedId) {
        this.childSessions.delete(detachedId);
        for (const key of [...this.isolatedWorlds.keys()]) {
          if (key.startsWith(`${detachedId}:`)) {
            this.isolatedWorlds.delete(key);
          }
        }
      }
      return;
    }

    if (method === "Page.frameNavigated" || method === "Page.frameDetached") {
      const frame = params.frame as { id?: string } | undefined;
      const frameId = frame?.id ?? (typeof params.frameId === "string" ? params.frameId : undefined);
      if (frameId) {
        const prefix = `${sessionId ?? "root"}:${frameId}`;
        this.isolatedWorlds.delete(prefix);
      }
    }
  }
}
