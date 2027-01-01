import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DetectedBrowserSource } from "../../../shared/types";

export interface ImportedBookmarkItem {
  url: string;
  title: string;
  folder?: string;
}

export interface ImportedHistoryItem {
  url: string;
  title: string;
  visitedAt: number;
  visitCount: number;
}

export interface ImportedOpenTabItem {
  url: string;
  title: string;
  groupTitle?: string;
}

export interface ImportedPasswordItem {
  origin: string;
  username: string;
  password: string;
}

export interface BrowserProfileImportBundle {
  sourceId: string;
  sourceName: string;
  engine: "chromium" | "arc" | "firefox";
  bookmarks: ImportedBookmarkItem[];
  history: ImportedHistoryItem[];
  openTabs: ImportedOpenTabItem[];
  siteZoom: Record<string, number>;
  passwords: ImportedPasswordItem[];
  warnings: string[];
}

export interface BrowserImportRequest {
  sourceId: string;
  sourceName: string;
  engine: "chromium" | "arc" | "firefox";
  profileDir: string;
  bookmarksPath?: string;
  includeBookmarks?: boolean;
  includeHistory?: boolean;
  includeOpenTabs?: boolean;
  includeZoom?: boolean;
  passwordsCsvPath?: string;
  historyLimit?: number;
}

export interface ExtendedBrowserSource extends DetectedBrowserSource {
  engine?: "chromium" | "arc" | "firefox";
  profileDir?: string;
  profileName?: string;
  hasHistory?: boolean;
  hasSessions?: boolean;
  hasZoom?: boolean;
}

interface ChromiumBookmarkNode {
  type?: string;
  name?: string;
  url?: string;
  children?: ChromiumBookmarkNode[];
}

const WEBKIT_EPOCH_OFFSET_MS = 11_644_473_600_000;

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'");
}

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

export function parseChromiumBookmarksJson(rawJson: string): ImportedBookmarkItem[] {
  const results: ImportedBookmarkItem[] = [];
  let parsed: { roots?: Record<string, ChromiumBookmarkNode> };
  try {
    parsed = JSON.parse(rawJson) as { roots?: Record<string, ChromiumBookmarkNode> };
  } catch {
    return results;
  }
  const roots = parsed?.roots;
  if (!roots || typeof roots !== "object") return results;

  const walk = (node: ChromiumBookmarkNode, currentFolder?: string) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "url" && typeof node.url === "string") {
      const cleanUrl = node.url.trim();
      if (isHttpUrl(cleanUrl)) {
        results.push({
          url: cleanUrl,
          title: (node.name || cleanUrl).trim(),
          folder: currentFolder,
        });
      }
      return;
    }
    if (Array.isArray(node.children)) {
      const folderName =
        node.type === "folder" && typeof node.name === "string" && node.name.trim()
          ? node.name.trim()
          : currentFolder;
      for (const child of node.children) {
        walk(child, folderName);
      }
    }
  };

  for (const [rootKey, rootNode] of Object.entries(roots)) {
    if (!rootNode || typeof rootNode !== "object") continue;
    const defaultFolder =
      rootKey === "bookmark_bar"
        ? "Bookmarks Bar"
        : rootKey === "other"
          ? "Other Bookmarks"
          : undefined;
    walk(rootNode, defaultFolder);
  }

  return results;
}

/**
 * Parses Arc's `StorableSidebar.json` into bookmarks (pinned/sidebar items) and open tabs.
 */
export function parseArcSidebarJson(rawJson: string): {
  bookmarks: ImportedBookmarkItem[];
  openTabs: ImportedOpenTabItem[];
} {
  const bookmarks: ImportedBookmarkItem[] = [];
  const openTabs: ImportedOpenTabItem[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { bookmarks, openTabs };
  }
  const seenBm = new Set<string>();
  const seenTab = new Set<string>();

  const walk = (node: unknown, folder?: string) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child, folder);
      return;
    }
    const rec = node as Record<string, unknown>;
    const title = typeof rec.title === "string" ? rec.title.trim() : undefined;
    const data = rec.data && typeof rec.data === "object" ? (rec.data as Record<string, unknown>) : null;
    const tab = data?.tab && typeof data.tab === "object" ? (data.tab as Record<string, unknown>) : null;
    const savedUrl =
      typeof tab?.savedURL === "string"
        ? tab.savedURL.trim()
        : typeof rec.savedURL === "string"
          ? rec.savedURL.trim()
          : "";
    if (savedUrl && isHttpUrl(savedUrl)) {
      const resolvedTitle =
        (typeof tab?.savedTitle === "string" && tab.savedTitle.trim()) ||
        title ||
        savedUrl;
      const isPinned = Boolean(rec.parentID && String(rec.parentID).toLowerCase().includes("pinned"));
      if (isPinned || folder) {
        if (!seenBm.has(savedUrl)) {
          seenBm.add(savedUrl);
          bookmarks.push({ url: savedUrl, title: resolvedTitle, folder: folder ?? "Arc Sidebar" });
        }
      }
      if (!seenTab.has(savedUrl)) {
        seenTab.add(savedUrl);
        openTabs.push({ url: savedUrl, title: resolvedTitle, groupTitle: folder });
      }
    }
    const nextFolder = title && !savedUrl ? title : folder;
    for (const val of Object.values(rec)) {
      if (val && typeof val === "object") walk(val, nextFolder);
    }
  };

  walk(parsed);
  return { bookmarks, openTabs };
}

/**
 * Decompresses Firefox's `mozLz40\0` framed session files (`recovery.jsonlz4`)
 * using pure JavaScript LZ4 block decoding with strict output size bounding (16 MB cap).
 */
export function decompressMozLz4(buf: Buffer, maxOutputBytes = 16 * 1024 * 1024): Buffer | null {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf.subarray(0, 8).toString("ascii") !== "mozLz40\0") return null;
  const expectedSize = buf.readUInt32LE(8);
  if (expectedSize === 0 || expectedSize > maxOutputBytes) return null;

  const out = Buffer.alloc(expectedSize);
  let src = 12;
  let dst = 0;

  while (src < buf.length && dst < expectedSize) {
    const token = buf[src++]!;
    let litLen = token >> 4;
    if (litLen === 15) {
      let extra = 255;
      while (extra === 255 && src < buf.length) {
        extra = buf[src++]!;
        litLen += extra;
      }
    }
    if (src + litLen > buf.length || dst + litLen > expectedSize) return null;
    buf.copy(out, dst, src, src + litLen);
    src += litLen;
    dst += litLen;
    if (src >= buf.length || dst >= expectedSize) break;

    if (src + 2 > buf.length) return null;
    const matchOffset = buf.readUInt16LE(src);
    src += 2;
    if (matchOffset === 0 || matchOffset > dst) return null;

    let matchLen = (token & 0x0f) + 4;
    if ((token & 0x0f) === 15) {
      let extra = 255;
      while (extra === 255 && src < buf.length) {
        extra = buf[src++]!;
        matchLen += extra;
      }
    }
    if (dst + matchLen > expectedSize) return null;
    // Byte-by-byte copy handles overlapping RLE matches accurately
    for (let i = 0; i < matchLen; i++) {
      out[dst] = out[dst - matchOffset]!;
      dst += 1;
    }
  }

  return dst === expectedSize ? out : out.subarray(0, dst);
}

/**
 * Parses Firefox `sessionstore.json` or decompressed `recovery.jsonlz4` into open tabs.
 */
export function parseFirefoxSessionJson(rawJson: string): ImportedOpenTabItem[] {
  const tabs: ImportedOpenTabItem[] = [];
  const seen = new Set<string>();
  let parsed: {
    windows?: Array<{
      tabs?: Array<{
        index?: number;
        entries?: Array<{ url?: string; title?: string }>;
      }>;
    }>;
  };
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return tabs;
  }
  for (const win of parsed?.windows ?? []) {
    for (const tab of win?.tabs ?? []) {
      const entries = tab?.entries;
      if (!Array.isArray(entries) || entries.length === 0) continue;
      const idx = Math.max(0, Math.min(entries.length - 1, (tab.index ?? entries.length) - 1));
      const active = entries[idx];
      const url = typeof active?.url === "string" ? active.url.trim() : "";
      if (!isHttpUrl(url) || seen.has(url)) continue;
      seen.add(url);
      tabs.push({ url, title: (active?.title || url).trim() });
    }
  }
  return tabs;
}

/**
 * Parses Chromium's binary SNSS session/tab files (`Sessions/Session_*` or `Tabs_*`)
 * keeping the LATEST navigation per tabId and pruning closed tabs (`cmdId = 16`).
 */
export function parseChromiumSnssSession(buf: Buffer): ImportedOpenTabItem[] {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return [];
  // SNSS magic header: "SNSS" (0x53 0x4E 0x53 0x53)
  if (buf.subarray(0, 4).toString("ascii") !== "SNSS") return [];

  const tabMap = new Map<number, { url: string; title: string; navIndex: number }>();
  let offset = 8; // skip 4-byte magic + 4-byte version

  while (offset + 3 <= buf.length && tabMap.size < 500) {
    const cmdSize = buf.readUInt16LE(offset);
    offset += 2;
    if (cmdSize <= 0 || offset + cmdSize > buf.length) break;
    const cmdId = buf[offset]!;
    const payload = buf.subarray(offset + 1, offset + cmdSize);
    offset += cmdSize;

    // Command 16 = TabClosed (remove closed tab from active snapshot)
    if (cmdId === 16 && payload.length >= 4) {
      const closedTabId = payload.readUInt32LE(0);
      tabMap.delete(closedTabId);
      continue;
    }

    // Command 6 = UpdateTabNavigation (standard Chromium SNSS navigation pickle)
    if (cmdId !== 6 || payload.length < 16) continue;
    try {
      let p = 4; // skip pickle payload_size
      const tabId = payload.readUInt32LE(p);
      p += 4;
      const navIndex = payload.readUInt32LE(p);
      p += 4;
      if (p + 4 > payload.length) continue;
      const urlLen = payload.readUInt32LE(p);
      p += 4;
      if (urlLen <= 0 || urlLen > 4096 || p + urlLen > payload.length) continue;
      const url = payload.subarray(p, p + urlLen).toString("utf8").trim();
      p += Math.ceil(urlLen / 4) * 4;
      if (!isHttpUrl(url)) continue;

      let title = url;
      if (p + 4 <= payload.length) {
        const titleChars = payload.readUInt32LE(p);
        p += 4;
        const titleBytes = titleChars * 2;
        if (titleChars > 0 && titleChars <= 512 && p + titleBytes <= payload.length) {
          const decoded = payload.subarray(p, p + titleBytes).toString("utf16le").trim();
          if (decoded) title = decoded;
        }
      }
      const prev = tabMap.get(tabId);
      if (!prev || navIndex >= prev.navIndex) {
        tabMap.set(tabId, { url, title, navIndex });
      }
    } catch {
      // Skip malformed pickle record cleanly
    }
  }

  const seenUrls = new Set<string>();
  const tabs: ImportedOpenTabItem[] = [];
  for (const entry of tabMap.values()) {
    if (seenUrls.has(entry.url)) continue;
    seenUrls.add(entry.url);
    tabs.push({ url: entry.url, title: entry.title });
    if (tabs.length >= 250) break;
  }
  return tabs;
}

/**
 * Extracts per-host zoom levels from a Chromium `Preferences` JSON file.
 */
export function parseChromiumZoomPreferences(rawJson: string): Record<string, number> {
  const out: Record<string, number> = {};
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawJson) as Record<string, unknown>;
  } catch {
    return out;
  }
  const partition = parsed.partition as Record<string, unknown> | undefined;
  const perHost = partition?.per_host_zoom_levels as Record<string, unknown> | undefined;
  if (!perHost || typeof perHost !== "object") return out;

  const collectHostMap = (mapObj: Record<string, unknown>) => {
    for (const [key, val] of Object.entries(mapObj)) {
      if (typeof val === "number" && Number.isFinite(val)) {
        out[key] = val;
      } else if (val && typeof val === "object") {
        const nested = val as Record<string, unknown>;
        if (typeof nested.zoom_level === "number" && Number.isFinite(nested.zoom_level)) {
          out[key] = nested.zoom_level;
        } else {
          collectHostMap(nested);
        }
      }
    }
  };
  collectHostMap(perHost);
  return out;
}

/**
 * Copies a live SQLite database AND its WAL/SHM sidecar files into an isolated
 * temp copy so importing from a running browser never loses uncheckpointed visits
 * or triggers SQLITE_CORRUPT.
 */
function copyToTempSqlite(sourcePath: string): string | null {
  if (!fs.existsSync(sourcePath)) return null;
  const tmpName = `vz-import-${process.pid}-${crypto.randomBytes(6).toString("hex")}.sqlite`;
  const tmpPath = path.join(os.tmpdir(), tmpName);
  try {
    fs.copyFileSync(sourcePath, tmpPath);
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${sourcePath}${suffix}`;
      if (fs.existsSync(sidecar)) {
        try {
          fs.copyFileSync(sidecar, `${tmpPath}${suffix}`);
        } catch {
          // Non-fatal if sidecar rotated mid-copy
        }
      }
    }
    return tmpPath;
  } catch {
    cleanupTempFile(tmpPath);
    return null;
  }
}

function cleanupTempFile(tmpPath: string | null): void {
  if (!tmpPath) return;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(`${tmpPath}${suffix}`, { force: true });
    } catch {
      // Ignore best-effort cleanup
    }
  }
}

export function readChromiumHistorySqlite(
  historyDbPath: string,
  limit = 5_000,
): ImportedHistoryItem[] {
  const tmpPath = copyToTempSqlite(historyDbPath);
  if (!tmpPath) return [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(tmpPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT url, title, visit_count, CAST(last_visit_time / 1000 AS INTEGER) AS last_visit_ms
         FROM urls
         WHERE url LIKE 'http://%' OR url LIKE 'https://%'
         ORDER BY last_visit_time DESC
         LIMIT ?`,
      )
      .all(Math.max(1, Math.min(20_000, limit))) as Array<{
      url?: string;
      title?: string;
      visit_count?: number;
      last_visit_ms?: number;
    }>;

    const items: ImportedHistoryItem[] = [];
    for (const row of rows) {
      const url = typeof row.url === "string" ? row.url.trim() : "";
      if (!isHttpUrl(url)) continue;
      const webkitMs = Number(row.last_visit_ms ?? 0);
      const visitedAt =
        webkitMs > 0 ? Math.max(0, webkitMs - WEBKIT_EPOCH_OFFSET_MS) : Date.now();
      items.push({
        url,
        title: (row.title || url).trim(),
        visitedAt,
        visitCount: Math.max(1, Number(row.visit_count ?? 1)),
      });
    }
    return items;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {}
    cleanupTempFile(tmpPath);
  }
}

export function readFirefoxPlacesSqlite(
  placesDbPath: string,
  limit = 5_000,
): { bookmarks: ImportedBookmarkItem[]; history: ImportedHistoryItem[] } {
  const tmpPath = copyToTempSqlite(placesDbPath);
  if (!tmpPath) return { bookmarks: [], history: [] };
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(tmpPath, { readOnly: true });
    const bookmarks: ImportedBookmarkItem[] = [];
    const history: ImportedHistoryItem[] = [];

    try {
      const bmRows = db
        .prepare(
          `SELECT b.title AS btitle, p.url AS url, p.title AS ptitle, parent.title AS folder
           FROM moz_bookmarks b
           JOIN moz_places p ON b.fk = p.id
           LEFT JOIN moz_bookmarks parent ON b.parent = parent.id
           WHERE b.type = 1 AND (p.url LIKE 'http://%' OR p.url LIKE 'https://%')
           LIMIT 5000`,
        )
        .all() as Array<{ btitle?: string; url?: string; ptitle?: string; folder?: string }>;
      for (const r of bmRows) {
        if (!r.url || !isHttpUrl(r.url)) continue;
        bookmarks.push({
          url: r.url.trim(),
          title: (r.btitle || r.ptitle || r.url).trim(),
          folder: r.folder?.trim() || "Firefox Bookmarks",
        });
      }
    } catch {
      // Table layout variation
    }

    try {
      const histRows = db
        .prepare(
          `SELECT url, title, visit_count, CAST(last_visit_date / 1000 AS INTEGER) AS last_visit_ms
           FROM moz_places
           WHERE (url LIKE 'http://%' OR url LIKE 'https://%') AND visit_count > 0
           ORDER BY last_visit_date DESC
           LIMIT ?`,
        )
        .all(Math.max(1, Math.min(20_000, limit))) as Array<{
        url?: string;
        title?: string;
        visit_count?: number;
        last_visit_ms?: number;
      }>;
      for (const r of histRows) {
        if (!r.url || !isHttpUrl(r.url)) continue;
        const ms = Number(r.last_visit_ms ?? 0);
        history.push({
          url: r.url.trim(),
          title: (r.title || r.url).trim(),
          visitedAt: ms > 0 ? ms : Date.now(),
          visitCount: Math.max(1, Number(r.visit_count ?? 1)),
        });
      }
    } catch {
      // Table layout variation
    }

    return { bookmarks, history };
  } catch {
    return { bookmarks: [], history: [] };
  } finally {
    try {
      db?.close();
    } catch {}
    cleanupTempFile(tmpPath);
  }
}

export function parseNetscapeBookmarksHtml(html: string): ImportedBookmarkItem[] {
  const results: ImportedBookmarkItem[] = [];
  const folderStack: string[] = [];
  const lines = html.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const h3Match = line.match(/<H3[^>]*>(.*?)<\/H3>/i);
    if (h3Match) {
      const folder = decodeHtmlEntities(h3Match[1]!).trim();
      if (folder) folderStack.push(folder);
      continue;
    }

    if (/<\/DL>/i.test(line) && folderStack.length > 0) {
      folderStack.pop();
      continue;
    }

    const linkMatch = line.match(/<A\s+[^>]*HREF=["']([^"']+)["'][^>]*>(.*?)<\/A>/i);
    if (linkMatch) {
      const url = decodeHtmlEntities(linkMatch[1]!).trim();
      const title = decodeHtmlEntities(linkMatch[2]!).trim() || url;
      if (isHttpUrl(url)) {
        results.push({
          url,
          title,
          folder: folderStack.length > 0 ? folderStack[folderStack.length - 1] : undefined,
        });
      }
    }
  }

  return results;
}

function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      if (row.some((v) => v.length > 0)) rows.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some((v) => v.length > 0)) rows.push(row);
  }
  return rows;
}

export function parsePasswordsCsv(csvText: string): ImportedPasswordItem[] {
  const rows = parseCsvRows(csvText);
  if (rows.length < 2) return [];

  const header = rows[0]!.map((h) => h.trim().toLowerCase());
  const urlIdx = header.findIndex((h) => ["url", "origin", "login_uri", "website", "uri"].includes(h));
  const userIdx = header.findIndex((h) =>
    ["username", "user", "login_username", "email"].includes(h),
  );
  const passIdx = header.findIndex((h) => ["password", "pass", "login_password"].includes(h));
  if (urlIdx < 0 || passIdx < 0) return [];

  const results: ImportedPasswordItem[] = [];
  for (let r = 1; r < rows.length; r++) {
    const cols = rows[r]!;
    const rawUrl = (cols[urlIdx] || "").trim();
    const password = cols[passIdx] || "";
    const username = (userIdx >= 0 ? cols[userIdx] : "")?.trim() || "Account";
    if (!rawUrl || !password) continue;

    let origin = rawUrl;
    try {
      const candidate = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
      const u = new URL(candidate);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      origin = u.origin;
    } catch {
      continue;
    }
    results.push({ origin, username, password });
  }
  return results;
}

/**
 * Executes a full multi-type import for a detected browser profile.
 * Safe to call either directly or inside a `worker_threads` worker.
 */
export function importBrowserProfileBundle(req: BrowserImportRequest): BrowserProfileImportBundle {
  const bundle: BrowserProfileImportBundle = {
    sourceId: req.sourceId,
    sourceName: req.sourceName,
    engine: req.engine,
    bookmarks: [],
    history: [],
    openTabs: [],
    siteZoom: {},
    passwords: [],
    warnings: [],
  };
  const includeBookmarks = req.includeBookmarks !== false;
  const includeHistory = req.includeHistory !== false;
  const includeOpenTabs = req.includeOpenTabs !== false;
  const includeZoom = req.includeZoom !== false;
  const historyLimit = req.historyLimit ?? 5_000;

  if (req.engine === "firefox") {
    const placesPath = path.join(req.profileDir, "places.sqlite");
    if (fs.existsSync(placesPath)) {
      const ff = readFirefoxPlacesSqlite(placesPath, historyLimit);
      if (includeBookmarks) bundle.bookmarks = ff.bookmarks;
      if (includeHistory) bundle.history = ff.history;
    } else {
      bundle.warnings.push("Firefox places.sqlite was not found in the selected profile.");
    }
    if (includeOpenTabs) {
      const recoveryLz4 = path.join(req.profileDir, "sessionstore-backups", "recovery.jsonlz4");
      const plainJson = path.join(req.profileDir, "sessionstore.json");
      if (fs.existsSync(recoveryLz4)) {
        try {
          const decoded = decompressMozLz4(fs.readFileSync(recoveryLz4));
          if (decoded) bundle.openTabs.push(...parseFirefoxSessionJson(decoded.toString("utf8")));
        } catch {
          bundle.warnings.push("Could not decode Firefox recovery.jsonlz4 session.");
        }
      } else if (fs.existsSync(plainJson)) {
        try {
          bundle.openTabs.push(...parseFirefoxSessionJson(fs.readFileSync(plainJson, "utf8")));
        } catch {
          bundle.warnings.push("Could not parse Firefox sessionstore.json.");
        }
      }
    }
  } else {
    // Chromium or Arc
    if (includeBookmarks) {
      const bmFile = req.bookmarksPath || path.join(req.profileDir, "Bookmarks");
      if (fs.existsSync(bmFile)) {
        try {
          bundle.bookmarks.push(...parseChromiumBookmarksJson(fs.readFileSync(bmFile, "utf8")));
        } catch {
          bundle.warnings.push("Could not parse Chromium Bookmarks JSON.");
        }
      }
      if (req.engine === "arc") {
        const sidebarPath = path.join(path.dirname(req.profileDir), "StorableSidebar.json");
        if (fs.existsSync(sidebarPath)) {
          try {
            const arc = parseArcSidebarJson(fs.readFileSync(sidebarPath, "utf8"));
            bundle.bookmarks.push(...arc.bookmarks);
            if (includeOpenTabs) bundle.openTabs.push(...arc.openTabs);
          } catch {
            bundle.warnings.push("Could not parse Arc StorableSidebar.json.");
          }
        }
      }
    }

    if (includeHistory) {
      const histFile = path.join(req.profileDir, "History");
      if (fs.existsSync(histFile)) {
        bundle.history = readChromiumHistorySqlite(histFile, historyLimit);
      }
    }

    if (includeOpenTabs) {
      const sessionsDir = path.join(req.profileDir, "Sessions");
      if (fs.existsSync(sessionsDir)) {
        try {
          const files = fs
            .readdirSync(sessionsDir)
            .filter((f) => /^(?:Session|Tabs)_\d+$/i.test(f))
            .map((f) => ({
              full: path.join(sessionsDir, f),
              mtime: fs.statSync(path.join(sessionsDir, f)).mtimeMs,
            }))
            .sort((a, b) => b.mtime - a.mtime)
            .slice(0, 2);
          for (const file of files) {
            bundle.openTabs.push(...parseChromiumSnssSession(fs.readFileSync(file.full)));
          }
        } catch {
          bundle.warnings.push("Could not read browser session files.");
        }
      }
    }

    if (includeZoom) {
      const prefsPath = path.join(req.profileDir, "Preferences");
      if (fs.existsSync(prefsPath)) {
        try {
          bundle.siteZoom = parseChromiumZoomPreferences(fs.readFileSync(prefsPath, "utf8"));
        } catch {
          bundle.warnings.push("Could not read per-site zoom preferences.");
        }
      }
    }
  }

  // Strictly opt-in CSV password import (never harvests OS keychain silently)
  if (req.passwordsCsvPath && fs.existsSync(req.passwordsCsvPath)) {
    try {
      bundle.passwords = parsePasswordsCsv(fs.readFileSync(req.passwordsCsvPath, "utf8"));
    } catch {
      bundle.warnings.push("Could not parse provided passwords CSV file.");
    }
  }

  // Deduplicate bookmarks & openTabs by URL while preserving first-seen order
  if (bundle.bookmarks.length > 1) {
    const seenBm = new Set<string>();
    bundle.bookmarks = bundle.bookmarks.filter((b) => {
      if (seenBm.has(b.url)) return false;
      seenBm.add(b.url);
      return true;
    });
  }
  if (bundle.openTabs.length > 1) {
    const seenTab = new Set<string>();
    bundle.openTabs = bundle.openTabs.filter((t) => {
      if (seenTab.has(t.url)) return false;
      seenTab.add(t.url);
      return true;
    });
  }

  return bundle;
}

function enumerateChromiumProfiles(userDataDir: string): Array<{ dirName: string; displayName: string }> {
  const profiles: Array<{ dirName: string; displayName: string }> = [];
  const localStatePath = path.join(userDataDir, "Local State");
  if (fs.existsSync(localStatePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(localStatePath, "utf8")) as {
        profile?: { info_cache?: Record<string, { name?: string; gaia_name?: string }> };
      };
      const infoCache = parsed.profile?.info_cache;
      if (infoCache && typeof infoCache === "object") {
        for (const [dirName, meta] of Object.entries(infoCache)) {
          const displayName = (meta?.name || meta?.gaia_name || dirName).trim();
          profiles.push({ dirName, displayName });
        }
      }
    } catch {
      // Fallback to Default directory check below
    }
  }
  if (profiles.length === 0 && fs.existsSync(path.join(userDataDir, "Default"))) {
    profiles.push({ dirName: "Default", displayName: "Default" });
  }
  return profiles;
}

export function detectInstalledBrowsers(): ExtendedBrowserSource[] {
  const localAppData = process.env.LOCALAPPDATA || "";
  const roamingAppData = process.env.APPDATA || "";
  const found: ExtendedBrowserSource[] = [];

  if (localAppData) {
    const chromiumRoots: Array<{
      id: string;
      name: string;
      engine: "chromium" | "arc";
      userDataDir: string;
    }> = [
      { id: "chrome", name: "Google Chrome", engine: "chromium", userDataDir: path.join(localAppData, "Google", "Chrome", "User Data") },
      { id: "edge", name: "Microsoft Edge", engine: "chromium", userDataDir: path.join(localAppData, "Microsoft", "Edge", "User Data") },
      { id: "brave", name: "Brave", engine: "chromium", userDataDir: path.join(localAppData, "BraveSoftware", "Brave-Browser", "User Data") },
      { id: "arc", name: "Arc", engine: "arc", userDataDir: path.join(localAppData, "Packages", "TheBrowserCompany.Arc_ttt1ap7aakyb4", "LocalCache", "Local", "Arc", "User Data") },
      { id: "vivaldi", name: "Vivaldi", engine: "chromium", userDataDir: path.join(localAppData, "Vivaldi", "User Data") },
      { id: "opera", name: "Opera", engine: "chromium", userDataDir: path.join(localAppData, "Opera Software", "Opera Stable") },
    ];

    for (const root of chromiumRoots) {
      if (!fs.existsSync(root.userDataDir)) continue;
      const profiles =
        root.id === "opera"
          ? [{ dirName: ".", displayName: "Default" }]
          : enumerateChromiumProfiles(root.userDataDir);

      for (const prof of profiles) {
        const profDir = prof.dirName === "." ? root.userDataDir : path.join(root.userDataDir, prof.dirName);
        const bmPath = path.join(profDir, "Bookmarks");
        const histPath = path.join(profDir, "History");
        const hasBm = fs.existsSync(bmPath);
        const hasHist = fs.existsSync(histPath);
        if (!hasBm && !hasHist) continue;

        let bookmarkCount = 0;
        if (hasBm) {
          try {
            bookmarkCount = parseChromiumBookmarksJson(fs.readFileSync(bmPath, "utf8")).length;
          } catch {}
        }
        const suffix = profiles.length > 1 ? ` (${prof.displayName})` : "";
        const sourceId = prof.dirName === "Default" || prof.dirName === "."
          ? root.id
          : `${root.id}:${prof.dirName}`;
        found.push({
          id: sourceId,
          name: `${root.name}${suffix}`,
          bookmarkCount,
          path: hasBm ? bmPath : histPath,
          engine: root.engine,
          profileDir: profDir,
          profileName: prof.displayName,
          hasHistory: hasHist,
          hasSessions: fs.existsSync(path.join(profDir, "Sessions")),
          hasZoom: fs.existsSync(path.join(profDir, "Preferences")),
        });
      }
    }
  }

  // Firefox profile enumeration
  if (roamingAppData) {
    const ffProfilesDir = path.join(roamingAppData, "Mozilla", "Firefox", "Profiles");
    if (fs.existsSync(ffProfilesDir)) {
      try {
        for (const entry of fs.readdirSync(ffProfilesDir)) {
          const profDir = path.join(ffProfilesDir, entry);
          const places = path.join(profDir, "places.sqlite");
          if (!fs.existsSync(places)) continue;
          found.push({
            id: `firefox:${entry}`,
            name: `Firefox (${entry})`,
            bookmarkCount: 0,
            path: places,
            engine: "firefox",
            profileDir: profDir,
            profileName: entry,
            hasHistory: true,
            hasSessions: fs.existsSync(path.join(profDir, "sessionstore-backups")),
            hasZoom: false,
          });
        }
      } catch {
        // Skip unreadable Firefox directory
      }
    }
  }

  return found;
}
