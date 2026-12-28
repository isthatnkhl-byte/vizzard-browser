import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { WebContents } from "electron";
import type { CdpSessionController } from "../browser/cdpSession";

export const MAX_BROWSER_DOWNLOAD_BYTES = 50 * 1024 * 1024;
export const DEFAULT_TEXT_WAIT_TIMEOUT_MS = 12_000;
export const DEFAULT_NETWORK_IDLE_TIMEOUT_MS = 1_500;
export const DEFAULT_NETWORK_IDLE_QUIET_MS = 250;
export const IDLE_TRACKED_RESOURCE_TYPES = new Set([
  "XHR",
  "Fetch",
  "Script",
  "Document",
]);
const MAX_DOWNLOAD_FILENAME_UTF8 = 218;

export interface QuarantinedDownload {
  id: string;
  name: string;
  path: string;
  mimeType: string;
  size: number;
  sha256: string;
  motwApplied: boolean;
  isExecutableSignature?: boolean;
  sourceUrl?: string;
  createdAt: string;
}

export interface DownloadWaitResult {
  name: string;
  path: string;
  bytes: Buffer;
  mimeType: string;
  sha256: string;
  motwApplied: boolean;
}

export interface TabWaitOptions {
  load?: "load" | "domcontentloaded" | "networkidle";
  url?: string | RegExp;
  text?: string;
  selector?: string;
  waitMs?: number;
  idleMs?: number;
}

export interface TabWaitResult {
  ok: boolean;
  matched: string;
  url: string;
  elapsedMs: number;
  unmet?: boolean;
}

function truncateDownloadName(name: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(name).byteLength <= MAX_DOWNLOAD_FILENAME_UTF8) return name;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : "";
  let budget = MAX_DOWNLOAD_FILENAME_UTF8 - encoder.encode(ext).byteLength;
  let stem = "";
  for (const ch of name.slice(0, name.length - ext.length)) {
    const chLen = encoder.encode(ch).byteLength;
    if (budget - chLen < 0) break;
    budget -= chLen;
    stem += ch;
  }
  return `${stem || "download"}${ext}`;
}

export function sanitizeDownloadFilename(value: string | undefined, isPdf = false): string {
  const fallback = isPdf ? "download.pdf" : "download";
  const raw = (value ?? fallback).trim();
  if (
    !raw ||
    /[/\\\u0000-\u001f\u007f:]/.test(raw) ||
    raw === "." ||
    raw === ".." ||
    raw.includes("..")
  ) {
    throw new Error("A plain download filename without path traversal is required.");
  }
  return truncateDownloadName(raw);
}

export function validateDownloadBuffer(
  bytes: Buffer,
  name?: string,
  declaredMime?: string,
  maxBytes = MAX_BROWSER_DOWNLOAD_BYTES,
): { bytes: Buffer; name: string; mimeType: string } {
  if (!bytes.length || bytes.length > maxBytes) {
    throw new Error(
      `Browser downloads must be between 1 byte and ${Math.round(maxBytes / (1024 * 1024))} MiB.`,
    );
  }
  const isPdf = bytes.subarray(0, 5).toString("ascii") === "%PDF-";
  const type = isPdf
    ? "application/pdf"
    : (declaredMime?.split(";")[0].trim().toLowerCase() || "application/octet-stream");

  if (type.length > 100 || !/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(type)) {
    throw new Error("The browser download MIME type is invalid.");
  }
  return {
    bytes,
    name: sanitizeDownloadFilename(name, isPdf),
    mimeType: type,
  };
}

/**
 * Stamps Windows NTFS Mark-of-the-Web (`Zone.Identifier` ADS, ZoneId=3 Internet Zone)
 * cleanly onto quarantined downloads. Returns `true` if Zone.Identifier was written.
 */
export async function applyMarkOfTheWeb(
  filePath: string,
  sourceUrl?: string,
): Promise<boolean> {
  if (process.platform !== "win32") return false;
  const resolved = path.resolve(filePath);
  const adsPath = `${resolved}:Zone.Identifier`;
  const lines = ["[ZoneTransfer]", "ZoneId=3"];
  if (sourceUrl && /^https?:\/\//i.test(sourceUrl)) {
    try {
      const parsed = new URL(sourceUrl);
      parsed.username = "";
      parsed.password = "";
      lines.push(`HostUrl=${parsed.href}`);
    } catch {
      // Omit invalid HostUrl
    }
  }
  try {
    await fsp.writeFile(adsPath, `${lines.join("\r\n")}\r\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

export async function readMarkOfTheWeb(filePath: string): Promise<string | null> {
  if (process.platform !== "win32") return null;
  try {
    return await fsp.readFile(`${path.resolve(filePath)}:Zone.Identifier`, "utf8");
  } catch {
    return null;
  }
}

/**
 * Isolated quarantine store for browser downloads:
 * - Enforces <= 50 MiB limit, symlink-free directories, and O_NOFOLLOW TOCTOU-verified reads
 * - Computes SHA-256 checksum and writes Windows Mark-of-the-Web (`ZoneId=3`)
 */
export class DownloadQuarantine {
  private readonly rootDir: string;
  private readonly maxBytes: number;

  constructor(rootDir: string, maxBytes = MAX_BROWSER_DOWNLOAD_BYTES) {
    this.rootDir = path.resolve(rootDir);
    this.maxBytes = maxBytes;
  }

  async ensureRoot(): Promise<void> {
    await fsp.mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    const stat = await fsp.lstat(this.rootDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("Download quarantine root is not a real directory.");
    }
  }

  async ingestBuffer(
    rawBytes: Buffer,
    options: { name?: string; mimeType?: string; sourceUrl?: string } = {},
  ): Promise<QuarantinedDownload> {
    await this.ensureRoot();
    const validated = validateDownloadBuffer(
      rawBytes,
      options.name,
      options.mimeType,
      this.maxBytes,
    );
    const id = crypto.randomUUID();
    const itemDir = path.join(this.rootDir, id);
    await fsp.mkdir(itemDir, { recursive: true, mode: 0o700 });

    const targetPath = path.join(itemDir, validated.name);
    await fsp.writeFile(targetPath, validated.bytes, { mode: 0o600, flag: "wx" });
    const motwApplied = await applyMarkOfTheWeb(targetPath, options.sourceUrl);
    const sha256 = crypto.createHash("sha256").update(validated.bytes).digest("hex");
    const b0 = validated.bytes[0];
    const b1 = validated.bytes[1];
    const b2 = validated.bytes[2];
    const b3 = validated.bytes[3];
    const isExecutableSignature =
      (b0 === 0x4d && b1 === 0x5a) || // PE/MZ
      (b0 === 0x7f && b1 === 0x45 && b2 === 0x4c && b3 === 0x46) || // ELF
      (b0 === 0xfe && b1 === 0xed && b2 === 0xfa) ||
      (b0 === 0xcf && b1 === 0xfa && b2 === 0xed && b3 === 0xfe);

    return {
      id,
      name: validated.name,
      path: targetPath,
      mimeType: validated.mimeType,
      size: validated.bytes.byteLength,
      sha256,
      motwApplied,
      ...(isExecutableSignature ? { isExecutableSignature: true } : {}),
      sourceUrl: options.sourceUrl,
      createdAt: new Date().toISOString(),
    };
  }

  async adoptIncomingFile(
    incomingFilePath: string,
    options: {
      name?: string;
      mimeType?: string;
      sourceUrl?: string;
      removeIncoming?: boolean;
    } = {},
  ): Promise<QuarantinedDownload> {
    await this.ensureRoot();
    const lstatBefore = await fsp.lstat(incomingFilePath);
    if (lstatBefore.isSymbolicLink() || !lstatBefore.isFile() || lstatBefore.nlink !== 1) {
      throw new Error("Incoming download file is unsafe or not a regular file.");
    }
    if (lstatBefore.size < 1 || lstatBefore.size > this.maxBytes) {
      throw new Error(
        `Browser downloads must be between 1 byte and ${Math.round(this.maxBytes / (1024 * 1024))} MiB.`,
      );
    }

    const flags =
      fs.constants.O_RDONLY |
      (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0);
    const handle = await fsp.open(incomingFilePath, flags);
    let buf: Buffer;
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size < 1 || before.size > this.maxBytes) {
        throw new Error("Download size validation failed.");
      }
      buf = Buffer.allocUnsafe(before.size);
      let offset = 0;
      while (offset < buf.length) {
        const res = await handle.read(buf, offset, buf.length - offset, offset);
        if (!res.bytesRead) throw new Error("Unexpected EOF reading incoming download.");
        offset += res.bytesRead;
      }
      const after = await handle.stat();
      if (
        before.size !== after.size ||
        before.ino !== after.ino ||
        before.mtimeMs !== after.mtimeMs
      ) {
        throw new Error("Download changed concurrently while quarantining.");
      }
    } finally {
      await handle.close();
    }

    const quarantined = await this.ingestBuffer(buf, options);
    if (options.removeIncoming !== false) {
      await fsp.unlink(incomingFilePath).catch(() => {});
    }
    return quarantined;
  }

  async allocateStagingFile(): Promise<{ dir: string; filePath: string }> {
    await this.ensureRoot();
    const dir = path.join(this.rootDir, ".staging", crypto.randomUUID());
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    return { dir, filePath: path.join(dir, "incoming.part") };
  }

  async remove(id: string): Promise<boolean> {
    if (!/^[A-Za-z0-9-]+$/.test(id)) return false;
    const itemDir = path.join(this.rootDir, id);
    if (!fs.existsSync(itemDir)) return false;
    await fsp.rm(itemDir, { recursive: true, force: true });
    return true;
  }
}

export async function waitForElectronDownloadItem(
  item: {
    getFilename?: () => string;
    getSavePath?: () => string;
    getTotalBytes?: () => number;
    getReceivedBytes?: () => number;
    getURL?: () => string;
    getMimeType?: () => string;
    once: (event: string, listener: (...args: unknown[]) => void) => unknown;
    on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    cancel?: () => void;
  },
  quarantine: DownloadQuarantine,
  signal?: AbortSignal,
  timeoutMs = 30_000,
  nameOverride?: string,
  options?: {
    redactUrl?: (raw: string) => string;
    assertAllowedUrl?: (raw: string) => void;
  },
): Promise<QuarantinedDownload> {
  if (signal?.aborted) {
    throw new DOMException("Download wait aborted", "AbortError");
  }
  const rawSourceUrl = item.getURL?.() || "";
  if (rawSourceUrl && options?.assertAllowedUrl) {
    try {
      options.assertAllowedUrl(rawSourceUrl);
    } catch (err) {
      item.cancel?.();
      throw err;
    }
  }
  const initialTotal = item.getTotalBytes?.() ?? 0;
  if (initialTotal > MAX_BROWSER_DOWNLOAD_BYTES) {
    item.cancel?.();
    throw new Error("Download exceeds 50 MiB safety limit.");
  }

  const finishedPath = await new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error, savePath?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      item.off?.("done", onDone);
      item.off?.("updated", onUpdated);
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(savePath!);
    };
    const onAbort = () => {
      item.cancel?.();
      finish(new DOMException("Download aborted", "AbortError") as Error);
    };
    const onUpdated = () => {
      const received = item.getReceivedBytes?.() ?? 0;
      const total = item.getTotalBytes?.() ?? 0;
      if (received > MAX_BROWSER_DOWNLOAD_BYTES || total > MAX_BROWSER_DOWNLOAD_BYTES) {
        item.cancel?.();
        finish(new Error("Download exceeds 50 MiB safety limit."));
      }
    };
    const onDone = (_ev: unknown, state: unknown) => {
      if (state === "completed") {
        const sp = item.getSavePath?.();
        if (!sp) {
          finish(new Error("Completed download has no save path."));
          return;
        }
        finish(undefined, sp);
      } else {
        finish(new Error(`Download ended with state: ${String(state)}`));
      }
    };
    const timer = setTimeout(() => {
      item.cancel?.();
      finish(new Error(`Download timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    signal?.addEventListener("abort", onAbort, { once: true });
    item.on?.("updated", onUpdated);
    item.once("done", onDone);
  });

  const safeSourceUrl = rawSourceUrl
    ? options?.redactUrl
      ? options.redactUrl(rawSourceUrl)
      : rawSourceUrl
    : undefined;
  return await quarantine.adoptIncomingFile(finishedPath, {
    name: nameOverride || item.getFilename?.(),
    mimeType: item.getMimeType?.(),
    sourceUrl: safeSourceUrl,
  });
}

function matchUrlCondition(currentUrl: string, expected: string | RegExp): boolean {
  if (expected instanceof RegExp) {
    return expected.test(currentUrl);
  }
  try {
    if (expected.startsWith("/") && expected.lastIndexOf("/") > 0) {
      const last = expected.lastIndexOf("/");
      const pattern = expected.slice(1, last);
      const flags = expected.slice(last + 1);
      return new RegExp(pattern, flags).test(currentUrl);
    }
  } catch {
    // Fall back to substring match
  }
  return currentUrl.includes(expected);
}

/**
 * Builds the DOM probe script used by `waitForPageCondition` / `tab_wait`.
 * Normalizes whitespace and non-breaking spaces (`\u00a0`), excludes invisible
 * (`opacity: 0` / `visibility: hidden` / `display: none`) decoys when `checkVisibility`
 * is available, walks open shadow roots and same-origin `iframe.contentDocument`s,
 * and checks code-editor containers (Monaco `.view-lines`, CodeMirror `.cm-content`, Ace `.ace_editor`).
 */
export function buildWaitProbeScript(text?: string, selector?: string): string {
  return `(() => {
    const normalize = (v) => String(v || '').replace(/[\\s\\u00a0]+/g, ' ').trim();
    const isElementVisible = (el) => {
      if (!el) return true;
      let cur = el;
      while (cur && cur.nodeType === 1) {
        try {
          if (typeof getComputedStyle === 'function') {
            const st = getComputedStyle(cur);
            if (st && st.display === 'contents') {
              cur = cur.parentElement;
              continue;
            }
          }
        } catch {}
        if (typeof cur.checkVisibility === 'function') {
          try {
            return cur.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
          } catch {}
        }
        return true;
      }
      return true;
    };
    const isDocVisibleText = (doc, wantRaw, wantNorm) => {
      if (!doc || !doc.body) return false;
      const bodyInner = doc.body.innerText || '';
      if (!bodyInner.includes(wantRaw) && !(wantNorm && normalize(bodyInner).includes(wantNorm))) {
        return false;
      }
      if (
        typeof doc.createTreeWalker === 'function' &&
        typeof NodeFilter !== 'undefined'
      ) {
        try {
          const visibleParts = [];
          const visCache = typeof WeakMap === 'function' ? new WeakMap() : null;
          const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
          let count = 0;
          for (let node = walker.nextNode(); node && count < 4000; node = walker.nextNode()) {
            count += 1;
            const raw = node.textContent;
            if (!raw || !raw.trim()) continue;
            const parent = node.parentElement;
            if (!parent) continue;
            let vis = visCache ? visCache.get(parent) : undefined;
            if (vis === undefined) {
              vis = isElementVisible(parent);
              if (visCache) visCache.set(parent, vis);
            }
            if (vis) visibleParts.push(raw);
          }
          const joined = visibleParts.join(' ');
          return joined.includes(wantRaw) || normalize(joined).includes(wantNorm);
        } catch {}
      }
      return true;
    };
    const roots = [document];
    const rootSeen = new Set([document]);
    const elSeen = new Set();
    const queue = document.documentElement ? [document.documentElement] : [];
    while (queue.length && elSeen.size < 2000) {
      const el = queue.shift();
      if (!el || elSeen.has(el)) continue;
      elSeen.add(el);
      if (el.shadowRoot && !rootSeen.has(el.shadowRoot)) {
        rootSeen.add(el.shadowRoot);
        roots.push(el.shadowRoot);
      }
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        try {
          const childDoc = el.contentDocument;
          if (childDoc && !rootSeen.has(childDoc)) {
            rootSeen.add(childDoc);
            roots.push(childDoc);
            if (childDoc.documentElement && queue.length < 2000) {
              queue.push(childDoc.documentElement);
            }
          }
        } catch {}
      }
      const children = el.children;
      if (children) {
        for (let i = 0; i < children.length && queue.length < 2000; i++) {
          queue.push(children[i]);
        }
      }
    }
    const wantText = ${text ? JSON.stringify(text) : "''"};
    const wantNorm = wantText ? normalize(wantText) : '';
    let textOk = !wantText;
    if (!textOk) {
      for (let r = 0; r < roots.length; r++) {
        const root = roots[r];
        if (root.body && isDocVisibleText(root, wantText, wantNorm)) {
          textOk = true;
          break;
        }
        if (root !== document && !root.body) {
          const host = root.host;
          if ((!host || isElementVisible(host)) && normalize(root.textContent || '').includes(wantNorm)) {
            textOk = true;
            break;
          }
        }
        const editors = root.querySelectorAll
          ? root.querySelectorAll('.monaco-editor .view-lines, .monaco-editor .view-line, .cm-content, .ace_editor, [role="code"]')
          : [];
        for (let i = 0; i < editors.length; i++) {
          const ed = editors[i];
          if (!isElementVisible(ed)) continue;
          const edText = normalize(ed.textContent || '');
          if (edText.includes(wantNorm)) {
            textOk = true;
            break;
          }
        }
        if (textOk) break;
      }
    }
    const wantSel = ${selector ? JSON.stringify(selector) : "''"};
    let selOk = !wantSel;
    if (!selOk) {
      for (const root of roots) {
        try {
          if (root.querySelector && root.querySelector(wantSel)) {
            selOk = true;
            break;
          }
        } catch {}
      }
    }
    return textOk && selOk;
  })()`;
}

/**
 * Deterministic event-driven wait across WebContents/CDP lifecycle (`load`,
 * `domcontentloaded`, `networkidle`, URL pattern, visible text, CSS selector, or fixed ms).
 */
export async function waitForPageCondition(
  wc: Pick<
    WebContents,
    "isDestroyed" | "isLoadingMainFrame" | "getURL" | "executeJavaScript" | "on" | "off"
  >,
  cdp: CdpSessionController | undefined,
  options: TabWaitOptions = {},
  signal?: AbortSignal,
): Promise<TabWaitResult> {
  const startedAt = Date.now();
  const defaultWaitMs = options.text
    ? DEFAULT_TEXT_WAIT_TIMEOUT_MS
    : options.load === "networkidle"
      ? DEFAULT_NETWORK_IDLE_TIMEOUT_MS
      : 5_000;
  const maxWaitMs = Math.min(30_000, Math.max(50, options.waitMs ?? defaultWaitMs));

  if (signal?.aborted) {
    throw new DOMException("Wait aborted", "AbortError");
  }
  if (wc.isDestroyed()) {
    throw new DOMException("WebContents destroyed", "AbortError");
  }

  // 1. Load-state wait (`load` / `domcontentloaded` / `networkidle`)
  if (options.load) {
    if (options.load === "networkidle") {
      const idleWindow = Math.max(
        100,
        Math.min(2000, options.idleMs ?? DEFAULT_NETWORK_IDLE_QUIET_MS),
      );
      const inflightIds = new Set<string>();
      const ignoredRequestIds = new Set<string>();
      let lastActivityAt = Date.now();
      const pollStart = Date.now();
      let unsubscribe: (() => void) | undefined;

      if (cdp?.isAttached()) {
        unsubscribe = cdp.onEvent((method, params) => {
          const reqId = typeof params.requestId === "string" ? params.requestId : undefined;
          if (!reqId) return;
          if (method === "Network.requestWillBeSent") {
            const requestType = typeof params.type === "string" ? params.type : "";
            const isTracked =
              requestType === "" || IDLE_TRACKED_RESOURCE_TYPES.has(requestType);
            if (!isTracked) {
              ignoredRequestIds.add(reqId);
              inflightIds.delete(reqId);
            } else {
              ignoredRequestIds.delete(reqId);
              inflightIds.add(reqId);
              lastActivityAt = Date.now();
            }
          } else if (
            method === "Network.loadingFinished" ||
            method === "Network.loadingFailed" ||
            method === "Network.webSocketClosed"
          ) {
            const wasTracked = inflightIds.delete(reqId);
            ignoredRequestIds.delete(reqId);
            if (wasTracked) {
              lastActivityAt = Date.now();
            }
          } else if (
            method === "Network.dataReceived" &&
            inflightIds.has(reqId) &&
            !ignoredRequestIds.has(reqId)
          ) {
            lastActivityAt = Date.now();
          }
        });
        await cdp.send("Network.enable", {}, undefined, 2_000, signal).catch(() => {});
      }

      try {
        while (Date.now() - pollStart < maxWaitMs) {
          if (signal?.aborted) throw new DOMException("Wait aborted", "AbortError");
          if (wc.isDestroyed()) throw new DOMException("WebContents destroyed", "AbortError");
          const loading = wc.isLoadingMainFrame();
          if (loading || inflightIds.size > 0) {
            lastActivityAt = Date.now();
          } else if (Date.now() - lastActivityAt >= idleWindow) {
            return {
              ok: true,
              matched: "networkidle",
              url: wc.getURL(),
              elapsedMs: Date.now() - startedAt,
            };
          }
          await new Promise((r) => setTimeout(r, 50));
        }
      } finally {
        unsubscribe?.();
      }
      return {
        ok: true,
        matched: "networkidle:timeout",
        url: wc.getURL(),
        elapsedMs: Date.now() - startedAt,
        unmet: true,
      };
    }

    if (!wc.isLoadingMainFrame()) {
      return {
        ok: true,
        matched: options.load,
        url: wc.getURL(),
        elapsedMs: Date.now() - startedAt,
      };
    }

    const eventName = options.load === "domcontentloaded" ? "dom-ready" : "did-finish-load";
    const met = await new Promise<boolean>((resolve, reject) => {
      let settled = false;
      const done = (ok: boolean, err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        wc.off?.(eventName as never, onEvent);
        wc.off?.("did-fail-load" as never, onFail);
        signal?.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve(ok);
      };
      const onEvent = () => done(true);
      const onFail = () => done(false);
      const onAbort = () => done(false, new DOMException("Wait aborted", "AbortError") as Error);
      const timer = setTimeout(() => done(false), maxWaitMs);

      signal?.addEventListener("abort", onAbort, { once: true });
      wc.on?.(eventName as never, onEvent);
      wc.on?.("did-fail-load" as never, onFail);
    });
    return {
      ok: true,
      matched: met ? options.load : `${options.load}:timeout`,
      url: wc.getURL(),
      elapsedMs: Date.now() - startedAt,
      ...(met ? {} : { unmet: true }),
    };
  }

  // 2. URL / text / selector polling with immediate event-driven wakeup
  if (options.url || options.text || options.selector) {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() <= deadline) {
      if (signal?.aborted) throw new DOMException("Wait aborted", "AbortError");
      if (wc.isDestroyed()) throw new DOMException("WebContents destroyed", "AbortError");

      const currentUrl = wc.getURL();
      const urlOk = !options.url || matchUrlCondition(currentUrl, options.url);

      let domOk = true;
      if (urlOk && (options.text || options.selector)) {
        const probeScript = buildWaitProbeScript(options.text, options.selector);
        domOk = Boolean(await wc.executeJavaScript(probeScript, true).catch(() => false));
      }

      if (urlOk && domOk) {
        const label = options.url
          ? "url"
          : options.selector
            ? "selector"
            : "text";
        return {
          ok: true,
          matched: label,
          url: currentUrl,
          elapsedMs: Date.now() - startedAt,
        };
      }

      await new Promise((r) => setTimeout(r, 80));
    }

    return {
      ok: true,
      matched: "timeout",
      url: wc.getURL(),
      elapsedMs: Date.now() - startedAt,
      unmet: true,
    };
  }

  // 3. Explicit bounded delay
  const fixedMs = Math.min(30_000, Math.max(0, options.waitMs ?? 500));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, fixedMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Wait aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

  return {
    ok: true,
    matched: "delay",
    url: wc.getURL(),
    elapsedMs: Date.now() - startedAt,
  };
}
