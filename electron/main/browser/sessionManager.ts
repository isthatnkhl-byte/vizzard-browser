import fs from "node:fs";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  app,
  session,
  type DisplayMediaRequestHandlerHandlerRequest,
  type DownloadItem,
  type Session,
  type Streams,
  type WebContents,
} from "electron";
import type { DohPreset, PermissionDecision, SitePermissionKind, VpnBackendKind, WorkspaceNetworkConfig } from "../../../shared/types";
import type { AdblockEngine } from "./adblockEngine";
import { applyOnionHeaderHygiene, buildTunnelProxyConfig } from "../network/leakGuard";
import {
  assertPublicAgentUrl,
  isLiteralPrivateOrLocalUrl,
  isPublicAddress,
  type AddressResolver,
} from "../network/ssrfGuard";

export const DOH_PRESET_TEMPLATES: Record<Exclude<DohPreset, "system" | "custom">, string[]> = {
  cloudflare: ["https://cloudflare-dns.com/dns-query"],
  quad9: ["https://dns.quad9.net/dns-query"],
  google: ["https://dns.google/dns-query{?dns}"],
  nextdns: ["https://dns.nextdns.io/dns-query"],
};

export function resolveDohHostResolverConfig(
  config?: WorkspaceNetworkConfig,
  anyActiveTunnel = false,
): {
  enableBuiltInResolver: boolean;
  secureDnsMode: "off" | "automatic" | "secure";
  secureDnsServers: string[];
} {
  // When any workspace/Incognito SOCKS5 VPN/Onion tunnel is active, force Chromium to delegate
  // hostname resolution over SOCKS5 rather than probing external DoH endpoints directly.
  if (anyActiveTunnel || (config?.vpnMode && config.vpnMode !== "off")) {
    return {
      enableBuiltInResolver: false,
      secureDnsMode: "off",
      secureDnsServers: [],
    };
  }
  const preset = config?.dohPreset ?? "system";
  if (preset === "system") {
    return {
      enableBuiltInResolver: true,
      secureDnsMode: "automatic",
      secureDnsServers: [
        "https://dns.google/dns-query{?dns}",
        "https://cloudflare-dns.com/dns-query{?dns}",
      ],
    };
  }
  if (preset === "custom") {
    const custom = (config?.dohCustomUrl || "").trim();
    if (custom.startsWith("https://")) {
      return {
        enableBuiltInResolver: true,
        secureDnsMode: "secure",
        secureDnsServers: [custom],
      };
    }
    return {
      enableBuiltInResolver: true,
      secureDnsMode: "automatic",
      secureDnsServers: ["https://cloudflare-dns.com/dns-query"],
    };
  }
  return {
    enableBuiltInResolver: true,
    secureDnsMode: "secure",
    secureDnsServers: [...DOH_PRESET_TEMPLATES[preset]],
  };
}

export async function applyWorkspaceProxy(
  targetSession: Session,
  config?: WorkspaceNetworkConfig,
  activeVpnSocksPort?: number,
): Promise<void> {
  if (!targetSession || typeof targetSession.setProxy !== "function") return;
  try {
    if (typeof activeVpnSocksPort === "number" && activeVpnSocksPort > 0) {
      await targetSession.setProxy(buildTunnelProxyConfig(activeVpnSocksPort));
      return;
    }
    // Fail closed: if workspace expects a VPN tunnel and no port is active yet,
    // never silently fall back to "direct".
    if (config?.vpnMode && config.vpnMode !== "off") {
      return;
    }
    if (config?.proxyMode === "manual" && config.proxyRules?.trim()) {
      await targetSession.setProxy({
        mode: "fixed_servers",
        proxyRules: config.proxyRules.trim(),
        proxyBypassRules: (config.proxyBypassRules || "localhost,127.0.0.1,<local>").trim(),
      });
    } else {
      await targetSession.setProxy({ mode: "direct" });
    }
  } catch {
    // Ignore invalid proxy string
  }
}

export function applyGlobalDohConfig(config?: WorkspaceNetworkConfig, anyActiveTunnel = false): void {
  const hostApi = app as unknown as {
    configureHostResolver?: (opts: {
      enableBuiltInResolver?: boolean;
      secureDnsMode?: "off" | "automatic" | "secure";
      secureDnsServers?: string[];
    }) => void;
  };
  if (typeof hostApi?.configureHostResolver !== "function") return;
  try {
    hostApi.configureHostResolver(resolveDohHostResolverConfig(config, anyActiveTunnel));
  } catch {
    // Ignore unsupported platform call
  }
}

const initializedSessions = new WeakSet<Session>();
const initializedPartitions = new Set<string>();
const touchedWorkspaceIds = new Set<string>();

/**
 * Fallback localStorage entries captured from open source-workspace tabs when syncing,
 * applied once per origin if LevelDB log files were locked on Windows during partition copy.
 */
const pendingOriginLocalStorage = new Map<string, Map<string, Array<[string, string]>>>();

const STORAGE_SUBDIRS_TO_COPY = [
  "Local Storage",
  "Session Storage",
  "IndexedDB",
  "WebStorage",
  "Service Worker",
  "SharedStorage",
  "blob_storage",
];

const STORAGE_FILES_TO_COPY = [
  "Preferences",
  "TransportSecurity",
];

const SKIP_FILE_NAMES = new Set(["LOCK", "LOG", "LOG.old"]);

export function getWorkspaceSession(workspaceId: string): Session {
  touchedWorkspaceIds.add(workspaceId);
  return session.fromPartition(`persist:ws-${workspaceId}`);
}

let activeIncognitoPartition = `vizzard-incognito-${Date.now()}-init`;

/** Ephemeral in-memory Chromium session partition (no `persist:` => zero disk cookies/cache/IndexedDB). */
export function getIncognitoSession(): Session {
  return session.fromPartition(activeIncognitoPartition);
}

/** Wipe all in-memory storage/cookies/cache/auth from the active Incognito partition and rotate partition ID. */
export async function clearAndRotateIncognitoSession(): Promise<void> {
  const prev = session.fromPartition(activeIncognitoPartition);
  activeIncognitoPartition = `vizzard-incognito-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  await prev.clearStorageData().catch(() => {});
  await prev.clearCache().catch(() => {});
  await prev.clearAuthCache().catch(() => {});
  await prev.clearHostResolverCache().catch(() => {});
}

export function getWorkspacePartitionDir(userDataDir: string, workspaceId: string): string {
  return path.join(userDataDir, "Partitions", `ws-${workspaceId}`);
}

function copyDirResilient(srcDir: string, dstDir: string): void {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_FILE_NAMES.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirResilient(srcPath, dstPath);
    } else if (entry.isFile()) {
      try {
        fs.copyFileSync(srcPath, dstPath);
      } catch {
        // Windows may lock an active LevelDB .log file; cookies & open-tab fallback still preserve state.
      }
    }
  }
}

export async function clearWorkspaceSessionData(
  workspaceId: string,
  userDataDir?: string,
): Promise<void> {
  pendingOriginLocalStorage.delete(workspaceId);
  const ses = getWorkspaceSession(workspaceId);
  await ses.clearStorageData().catch(() => {});
  await ses.clearCache().catch(() => {});
  await ses.cookies.flushStore().catch(() => {});
  ses.flushStorageData();
  if (userDataDir && !touchedWorkspaceIds.has(workspaceId)) {
    const dir = getWorkspacePartitionDir(userDataDir, workspaceId);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore locked files
    }
  }
}

export async function copyWorkspacePartitionData(opts: {
  userDataDir: string;
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
  openSourceWebContents?: WebContents[];
}): Promise<void> {
  const { userDataDir, sourceWorkspaceId, targetWorkspaceId, openSourceWebContents = [] } = opts;
  const sourceSession = getWorkspaceSession(sourceWorkspaceId);

  // 1. Flush source session cookies & storage to disk first
  await sourceSession.cookies.flushStore().catch(() => {});
  try {
    sourceSession.flushStorageData();
  } catch {
    // Ignore if unsupported
  }

  // 2. Capture in-memory localStorage from any open tabs in the source workspace
  const originEntries = new Map<string, Array<[string, string]>>();
  for (const wc of openSourceWebContents) {
    if (!wc || wc.isDestroyed()) continue;
    const url = wc.getURL();
    if (!url.startsWith("http://") && !url.startsWith("https://")) continue;
    try {
      const origin = new URL(url).origin;
      if (originEntries.has(origin)) continue;
      const entries = (await wc.executeJavaScript(
        `(() => { try { return Object.entries(window.localStorage); } catch { return []; } })()`,
        true,
      )) as unknown;
      if (Array.isArray(entries) && entries.length > 0) {
        originEntries.set(
          origin,
          entries.filter(
            (item): item is [string, string] =>
              Array.isArray(item) &&
              item.length === 2 &&
              typeof item[0] === "string" &&
              typeof item[1] === "string",
          ),
        );
      }
    } catch {
      // Ignore cross-origin or destroyed frame
    }
  }
  if (originEntries.size > 0) {
    pendingOriginLocalStorage.set(targetWorkspaceId, originEntries);
  } else {
    pendingOriginLocalStorage.delete(targetWorkspaceId);
  }

  // 3. Copy partition storage files on disk BEFORE instantiating targetSession if not yet touched
  const sourceDir = getWorkspacePartitionDir(userDataDir, sourceWorkspaceId);
  const targetDir = getWorkspacePartitionDir(userDataDir, targetWorkspaceId);
  if (fs.existsSync(sourceDir)) {
    if (!touchedWorkspaceIds.has(targetWorkspaceId) && fs.existsSync(targetDir)) {
      for (const sub of STORAGE_SUBDIRS_TO_COPY) {
        try {
          fs.rmSync(path.join(targetDir, sub), { recursive: true, force: true });
        } catch {
          // Ignore
        }
      }
    }
    fs.mkdirSync(targetDir, { recursive: true });
    for (const sub of STORAGE_SUBDIRS_TO_COPY) {
      copyDirResilient(path.join(sourceDir, sub), path.join(targetDir, sub));
    }
    for (const file of STORAGE_FILES_TO_COPY) {
      const srcFile = path.join(sourceDir, file);
      if (fs.existsSync(srcFile)) {
        try {
          fs.copyFileSync(srcFile, path.join(targetDir, file));
        } catch {
          // Ignore
        }
      }
    }
  }

  // 4. Copy all cookies in-memory via Electron Session.cookies API
  const targetSession = getWorkspaceSession(targetWorkspaceId);
  await targetSession.clearStorageData({ storages: ["cookies"] }).catch(() => {});
  try {
    const cookies = await sourceSession.cookies.get({});
    for (const c of cookies) {
      const cleanDomain = (c.domain || "").replace(/^\./, "");
      if (!cleanDomain) continue;
      const cookieUrl = `${c.secure ? "https" : "http"}://${cleanDomain}${c.path || "/"}`;
      await targetSession.cookies
        .set({
          url: cookieUrl,
          name: c.name,
          value: c.value,
          domain: c.hostOnly ? undefined : c.domain,
          path: c.path || "/",
          secure: c.secure,
          httpOnly: c.httpOnly,
          sameSite: c.sameSite,
          expirationDate: c.expirationDate,
        })
        .catch(() => {});
    }
    await targetSession.cookies.flushStore().catch(() => {});
    targetSession.flushStorageData();
  } catch {
    // Ignore cookie transfer error
  }
}

export async function applyPendingOriginLocalStorage(
  workspaceId: string,
  wc: WebContents,
  pageUrl: string,
): Promise<void> {
  const byOrigin = pendingOriginLocalStorage.get(workspaceId);
  if (!byOrigin || byOrigin.size === 0 || wc.isDestroyed()) return;
  if (!pageUrl.startsWith("http://") && !pageUrl.startsWith("https://")) return;
  let origin: string;
  try {
    origin = new URL(pageUrl).origin;
  } catch {
    return;
  }
  const entries = byOrigin.get(origin);
  if (!entries || entries.length === 0) return;
  byOrigin.delete(origin);
  if (byOrigin.size === 0) {
    pendingOriginLocalStorage.delete(workspaceId);
  }
  try {
    const injected = (await wc.executeJavaScript(
      `(() => {
        try {
          const pairs = ${JSON.stringify(entries)};
          let wrote = false;
          for (const [k, v] of pairs) {
            if (window.localStorage.getItem(k) === null) {
              window.localStorage.setItem(k, v);
              wrote = true;
            }
          }
          return wrote;
        } catch {
          return false;
        }
      })()`,
      true,
    )) as boolean;
    if (injected && !wc.isDestroyed()) {
      wc.reload();
    }
  } catch {
    // Ignore
  }
}

export async function flushTouchedWorkspaceSessions(): Promise<void> {
  const ids = [...touchedWorkspaceIds];
  await Promise.allSettled(
    ids.map(async (wsId) => {
      const ses = session.fromPartition(`persist:ws-${wsId}`);
      await ses.cookies.flushStore().catch(() => {});
      try {
        ses.flushStorageData();
      } catch {
        // Ignore
      }
    }),
  );
}

export const AUTO_ALLOWED_PERMISSIONS = new Set([
  "mediaKeySystem",             // EME / Widevine DRM (Spotify, YouTube Premium)
  "protected-media-identifier", // Required by Chromium on Windows for Widevine DRM
  "pointerLock",
  "fullscreen",
  "openExternal",
  "clipboard-sanitized-write",
  "speaker-selection",          // Audio output device switching in calls (Discord, Meet)
  "window-management",          // Multi-screen popout placement
  "screen-wake-lock",           // Prevent sleep during calls/screen share
]);

const AUTH_SCOPED_AUTO_ALLOWED_PERMISSIONS = new Set([
  "storage-access",
  "top-level-storage-access",
  "identity-credentials-get",
]);

export function isAuthScopedPermissionAllowed(permission: string, origin: string): boolean {
  if (!AUTH_SCOPED_AUTO_ALLOWED_PERMISSIONS.has(permission)) return false;
  if (!origin || origin === "unknown") return false;
  return isAuthOrIdentityFlowUrl(origin) || isGoogleAuthCompanionUrl(origin);
}

export function mapSitePermissionKind(raw: string): SitePermissionKind | null {
  if (raw === "media" || raw === "audioCapture" || raw === "videoCapture") return "media";
  if (raw === "geolocation") return "geolocation";
  if (raw === "notifications") return "notifications";
  if (raw === "clipboard-read") return "clipboard-read";
  if (raw === "display-capture") return "display-capture";
  if (raw === "idle-detection") return "idle-detection";
  if (raw === "midi" || raw === "midiSysex") return "midi";
  return null;
}

export const ALLOWED_PERMISSIONS = new Set([
  ...AUTO_ALLOWED_PERMISSIONS,
  "media",
  "audioCapture",
  "videoCapture",
  "geolocation",
  "notifications",
  "midi",
  "midiSysex",
  "clipboard-read",
  "display-capture",
  "idle-detection",
]);

export interface SessionHookOptions {
  adblock: AdblockEngine;
  uiShellWcId: number;
  normalizeUserAgent: (raw: string) => string;
  nativeElectronUserAgent?: string;
  getGoogleAuthMode?: () => GoogleAuthUserAgentMode;
  getVpnMode?: (targetSession: Session) => VpnBackendKind;
  onDownload: (event: any, item: DownloadItem, webContents: WebContents) => void;
  checkPermission?: (params: {
    webContents: WebContents | null;
    origin: string;
    permission: SitePermissionKind;
  }) => PermissionDecision;
  onPermissionRequest?: (params: {
    webContents: WebContents;
    origin: string;
    permission: SitePermissionKind;
  }) => Promise<boolean>;
  onDisplayMediaRequest?: (request: DisplayMediaRequestHandlerHandlerRequest) => Promise<Streams>;
}

function extractPermissionOrigin(webContents: WebContents | null, requestingUrl?: string): string {
  const candidate = requestingUrl || (webContents && !webContents.isDestroyed() ? webContents.getURL() : "");
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {
    // Fallback
  }
  return candidate || "unknown";
}

export type GoogleAuthUserAgentMode = "chromium" | "firefox";

export function getGoogleAuthUserAgentMode(
  env: NodeJS.ProcessEnv = process.env,
): GoogleAuthUserAgentMode {
  return String(env.VIZZARD_GOOGLE_AUTH_MODE || "").trim().toLowerCase() === "firefox"
    ? "firefox"
    : "chromium";
}

export function getGoogleAuthFirefoxUserAgent(
  platform: NodeJS.Platform = process.platform,
  existingUa = "",
): string {
  if (/\bMacintosh|Mac OS X\b/i.test(existingUa)) {
    return "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0";
  }
  if (/\bWindows NT\b/i.test(existingUa)) {
    return "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0";
  }
  if (/\bLinux|X11\b/i.test(existingUa)) {
    return "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";
  }
  if (platform === "darwin") {
    return "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0";
  }
  if (platform === "linux") {
    return "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";
  }
  return "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0";
}

export function reduceChromeUserAgent(rawUa: string): string {
  return String(rawUa || "")
    .replace(/\s*Electron\/[\d.]+/gi, "")
    .replace(/\s*Vizzard\/[\d.]+/gi, "")
    .replace(/\bElectron\b/gi, "")
    .replace(/Chrome\/(\d+)\.\S+/i, (_match, major: string) => `Chrome/${major}.0.0.0`)
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function getGoogleAuthUserAgent(platform: NodeJS.Platform = process.platform): string {
  const chromeFull = process.versions.chrome || "136.0.0.0";
  const chromeMajor = (chromeFull.split(".")[0] || "136").replace(/\D/g, "") || "136";
  const chromeVer = `${chromeMajor}.0.0.0`;
  if (platform === "darwin") {
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`;
  }
  if (platform === "linux") {
    return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`;
  }
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`;
}

export interface NativeUserAgentMetadata {
  brands: Array<{ brand: string; version: string }>;
  fullVersionList: Array<{ brand: string; version: string }>;
  fullVersion: string;
  platform: string;
  platformVersion: string;
  architecture: string;
  model: string;
  mobile: boolean;
  bitness: string;
  wow64: boolean;
  formFactors: string[];
}

export function detectChromePlatformName(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return "macOS";
  if (platform === "win32") return "Windows";
  if (platform === "linux") return "Linux";
  return "Unknown";
}

export function detectDefaultPlatformVersion(
  platform: NodeJS.Platform = process.platform,
  release: string = os.release(),
): string {
  if (platform === "win32") {
    const build = Number.parseInt(release.split(".")[2] || "0", 10);
    if (build >= 26100) return "19.0.0";
    if (build >= 22621) return "15.0.0";
    if (build >= 22000) return "13.0.0";
    if (build >= 10240) return "10.0.0";
    return "10.0.0";
  }
  if (platform === "darwin") {
    const darwinMajor = Number.parseInt(release.split(".")[0] || "0", 10);
    if (darwinMajor >= 20) return `${darwinMajor - 9}.0.0`;
    return "14.0.0";
  }
  return "";
}

export function buildNativeChromeUserAgentMetadata(
  chromeFullVersion: string = process.versions.chrome || "136.0.0.0",
  opts: {
    platform?: NodeJS.Platform;
    arch?: string;
    release?: string;
  } = {},
): NativeUserAgentMetadata {
  const fullVer = /^\d+(?:\.\d+){0,3}$/.test(chromeFullVersion) ? chromeFullVersion : "136.0.0.0";
  const majorStr = (fullVer.split(".")[0] || "136").replace(/\D/g, "") || "136";
  const majorNum = Number.parseInt(majorStr, 10) || 136;
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;

  // Matches Chromium's components/embedder_support/user_agent_utils.cc GREASE algorithm
  const greasyChars = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"];
  const greasedVersions = ["8", "99", "24"];
  const greaseBrand = `Not${greasyChars[majorNum % greasyChars.length]}A${greasyChars[(majorNum + 1) % greasyChars.length]}Brand`;
  const greaseVer = greasedVersions[majorNum % greasedVersions.length];

  return {
    brands: [
      { brand: "Chromium", version: majorStr },
      { brand: greaseBrand, version: greaseVer },
      { brand: "Google Chrome", version: majorStr },
    ],
    fullVersionList: [
      { brand: "Chromium", version: fullVer },
      { brand: greaseBrand, version: `${greaseVer}.0.0.0` },
      { brand: "Google Chrome", version: fullVer },
    ],
    fullVersion: fullVer,
    platform: detectChromePlatformName(platform),
    platformVersion: detectDefaultPlatformVersion(platform, opts.release),
    architecture: arch === "arm64" || arch === "arm" ? "arm" : "x86",
    model: "",
    mobile: false,
    bitness: arch.includes("64") ? "64" : "32",
    wow64: false,
    formFactors: ["Desktop"],
  };
}

interface CdpDebuggerLike {
  isAttached?: () => boolean;
  attach?: (protocolVersion?: string) => void;
  sendCommand?: (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ) => Promise<unknown>;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  once?: (event: string, listener: () => void) => void;
}

/**
 * Minimal Chrome compatibility script installing the standard `window.chrome.{loadTimes,csi,app}`
 * members present in desktop Google Chrome (stock Electron leaves `window.chrome` as an empty `{}`).
 * Registered via CDP `Page.addScriptToEvaluateOnNewDocument` so it runs before page scripts parse,
 * keeping `window.chrome` consistent across top frames and `about:blank` child iframes without
 * touching `NavigatorUAData.prototype` or adding any app-identifying globals.
 */
export const CHROME_COMPAT_MEMBERS_SCRIPT = `(() => {
  try {
    var installChromeMembers = function (w) {
      try {
        if (!w || !w.document) return;
        if (!w.chrome) w.chrome = {};
        if (w.chrome.loadTimes && w.chrome.csi && w.chrome.app) return;
        var perf = w.performance;
        var navEntry = function () {
          try { return perf.getEntriesByType("navigation")[0] || {}; } catch (e) { return {}; }
        };
        if (!w.chrome.loadTimes) {
          w.chrome.loadTimes = function () {
            var nav = navEntry();
            var origin = perf.timeOrigin / 1000;
            var protocol = nav.nextHopProtocol || "unknown";
            return {
              requestTime: origin,
              startLoadTime: origin,
              commitLoadTime: origin + (nav.responseStart || 0) / 1000,
              finishDocumentLoadTime: origin + (nav.domContentLoadedEventEnd || 0) / 1000,
              finishLoadTime: origin + (nav.loadEventEnd || 0) / 1000,
              firstPaintTime: origin + (nav.responseEnd || 0) / 1000,
              firstPaintAfterLoadTime: 0,
              navigationType: "Other",
              wasFetchedViaSpdy: protocol === "h2" || protocol === "h3",
              wasNpnNegotiated: protocol === "h2" || protocol === "h3",
              npnNegotiatedProtocol: protocol,
              wasAlternateProtocolAvailable: false,
              connectionInfo: protocol
            };
          };
        }
        if (!w.chrome.csi) {
          w.chrome.csi = function () {
            var nav = navEntry();
            return {
              startE: Math.round(perf.timeOrigin),
              onloadT: Math.round(perf.timeOrigin + (nav.loadEventEnd || 0)),
              pageT: Number(perf.now().toFixed(3)),
              tran: 15
            };
          };
        }
        try {
          Object.defineProperty(w.chrome.loadTimes, "name", { value: "", configurable: true });
          Object.defineProperty(w.chrome.csi, "name", { value: "", configurable: true });
        } catch (e) {}
        if (!w.chrome.app) {
          var installState = { DISABLED: "disabled", INSTALLED: "installed", NOT_INSTALLED: "not_installed" };
          var runningState = { CANNOT_RUN: "cannot_run", READY_TO_RUN: "ready_to_run", RUNNING: "running" };
          w.chrome.app = {
            isInstalled: false,
            InstallState: installState,
            RunningState: runningState,
            getDetails: function getDetails() { return null; },
            getIsInstalled: function getIsInstalled() { return false; },
            installState: function installState(callback) { if (callback) callback("not_installed"); },
            runningState: function runningState() { return "cannot_run"; }
          };
        }
      } catch (e) {}
    };
    installChromeMembers(window);
    var lacksOwnScript = function (frame) {
      try {
        if (frame.srcdoc) return false;
        var src = frame.getAttribute("src");
        return !src || src === "about:blank";
      } catch (e) {
        return false;
      }
    };
    var installIntoBlankFrames = function () {
      try {
        var frames = document.getElementsByTagName("iframe");
        for (var i = 0; i < frames.length; i++) {
          if (lacksOwnScript(frames[i])) installChromeMembers(frames[i].contentWindow);
        }
      } catch (e) {}
    };
    try {
      installIntoBlankFrames();
      if (typeof MutationObserver === "function" && document) {
        new MutationObserver(installIntoBlankFrames).observe(document, { childList: true, subtree: true });
      }
      window.addEventListener("load", installIntoBlankFrames, true);
    } catch (e) {}
  } catch (e) {}
})();`;

interface NativeUaMetaState {
  appliedUa: string;
  metadata: NativeUserAgentMetadata;
  active: boolean;
  chromeShimInstalled: boolean;
  workerAttachBound: boolean;
  browserContextId?: string;
  childSessions: Set<string>;
  workerTargets: Set<string>;
  serviceWorkerSessions: Map<string, { targetId: string; url: string }>;
}

const WORKER_AUTO_ATTACH_PARAMS = {
  autoAttach: true,
  waitForDebuggerOnStart: false,
  flatten: true,
  filter: [{ type: "iframe" }, { type: "worklet" }, { exclude: true }],
};

const WORKER_DISCOVER_FILTER = [
  { type: "shared_worker" },
  { type: "service_worker" },
  { type: "worker" },
];

const nativeUaMetaStateByWc = new WeakMap<WebContents, NativeUaMetaState>();
const nativeUaMetaActiveWcIds = new Set<number>();

export function isNativeChromeUaMetadataApplied(wc: WebContents | null | undefined): boolean {
  if (!wc) return false;
  return Boolean(nativeUaMetaStateByWc.get(wc)?.active);
}

export function buildDefaultSecChUaHeaders(
  chromeFullVersion: string = process.versions.chrome || "136.0.0.0",
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const meta = buildNativeChromeUserAgentMetadata(chromeFullVersion, { platform });
  const secChUa = meta.brands.map((b) => `"${b.brand}";v="${b.version}"`).join(", ");
  return {
    "sec-ch-ua": secChUa,
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": `"${meta.platform}"`,
  };
}

function withCdpTimeout<T>(promise: Promise<T>, ms = 800): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("CDP command timed out")), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function isOriginPresentInFrameTree(wc: WebContents, rawUrl: string): boolean {
  let targetOrigin = "";
  try {
    targetOrigin = new URL(rawUrl).origin;
  } catch {
    return false;
  }
  if (!targetOrigin || targetOrigin === "null") return false;
  try {
    const frames = wc.mainFrame?.framesInSubtree;
    if (!Array.isArray(frames)) return false;
    return frames.some((frame) => {
      try {
        return frame.origin === targetOrigin;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

function isSecureClientHintUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:" || parsed.protocol === "wss:") return true;
    return (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

/**
 * Sets Chromium's native Blink `userAgentMetadata` via CDP `Emulation.setUserAgentOverride`
 * on the main target AND propagates it to every Web Worker, Shared Worker, and Service Worker
 * via `Target.setAutoAttach` (`waitForDebuggerOnStart: true`) + `Runtime.runIfWaitingForDebugger`.
 * Never calls `Runtime.enable` and never patches `NavigatorUAData.prototype` in JS.
 */
export async function applyNativeChromeUserAgentMetadata(
  wc: WebContents | null | undefined,
  rawUserAgent?: string,
  targetUrl?: string,
): Promise<boolean> {
  if (!wc) return false;
  try {
    if (typeof wc.isDestroyed === "function" && wc.isDestroyed()) return false;
    const dbg = (wc as unknown as { debugger?: CdpDebuggerLike }).debugger;
    if (!dbg || typeof dbg.sendCommand !== "function") return false;

    const effectiveUrl = targetUrl ?? (typeof wc.getURL === "function" ? wc.getURL() : "");
    if (effectiveUrl && effectiveUrl.startsWith("vizzard://")) {
      return false;
    }
    if (effectiveUrl && isYouTubePlaybackUrl(effectiveUrl) && !isGoogleAuthSignInUrl(effectiveUrl)) {
      return false;
    }
    if (getGoogleAuthUserAgentMode() === "firefox" && effectiveUrl && isGoogleAuthSignInUrl(effectiveUrl)) {
      return false;
    }

    const baseUa = rawUserAgent || (typeof wc.getUserAgent === "function" ? wc.getUserAgent() : "");
    if (/\b(?:Android|iPhone|iPad|Mobile|Firefox)\b/i.test(baseUa)) return false;
    const reducedUa = reduceChromeUserAgent(baseUa || getGoogleAuthUserAgent());
    if (!reducedUa) return false;

    const prev = nativeUaMetaStateByWc.get(wc);
    if (prev?.active && prev.appliedUa === reducedUa) return true;

    if (typeof dbg.isAttached === "function" && !dbg.isAttached()) {
      if (typeof dbg.attach !== "function") return false;
      dbg.attach("1.3");
      if (typeof dbg.once === "function") {
        dbg.once("detach", () => {
          nativeUaMetaStateByWc.delete(wc);
          if (typeof wc.id === "number") nativeUaMetaActiveWcIds.delete(wc.id);
        });
      }
    }

    const chromeFullVer = process.versions.chrome || "136.0.0.0";
    const metadata = buildNativeChromeUserAgentMetadata(chromeFullVer);
    const overrideParams = {
      userAgent: reducedUa,
      userAgentMetadata: metadata,
    };

    const state: NativeUaMetaState = prev ?? {
      appliedUa: reducedUa,
      metadata,
      active: false,
      chromeShimInstalled: false,
      workerAttachBound: false,
      childSessions: new Set<string>(),
      workerTargets: new Set<string>(),
      serviceWorkerSessions: new Map<string, { targetId: string; url: string }>(),
    };
    state.appliedUa = reducedUa;
    state.metadata = metadata;
    state.active = true;
    nativeUaMetaStateByWc.set(wc, state);
    // Register wc.id synchronously BEFORE awaiting CDP so early onBeforeSendHeaders
    // requests (e.g., popups & redirects) stay aligned with native Chrome userAgentMetadata.
    if (typeof wc.id === "number") {
      nativeUaMetaActiveWcIds.add(wc.id);
      if (typeof wc.once === "function" && !prev) {
        wc.once("destroyed", () => {
          nativeUaMetaActiveWcIds.delete(wc.id);
          nativeUaMetaStateByWc.delete(wc);
        });
      }
    }

    await withCdpTimeout(dbg.sendCommand("Emulation.setUserAgentOverride", overrideParams), 800);

    // Install Chrome's standard window.chrome.{loadTimes,csi,app} members before page scripts parse.
    // Without these, Google Sign-In BotGuard rejects stock Electron with rrk=46 ("browser may not be secure").
    if (!state.chromeShimInstalled) {
      state.chromeShimInstalled = true;
      await Promise.allSettled([
        withCdpTimeout(dbg.sendCommand("Page.enable"), 600),
        withCdpTimeout(
          dbg.sendCommand("Page.addScriptToEvaluateOnNewDocument", {
            source: CHROME_COMPAT_MEMBERS_SCRIPT,
          }),
          600,
        ),
      ]);
    }

    // Update any already-attached worker sessions if UA changed mid-lifetime
    if (state.childSessions.size > 0) {
      await Promise.allSettled(
        [...state.childSessions].map((sessionId) =>
          withCdpTimeout(
            dbg.sendCommand!("Emulation.setUserAgentOverride", overrideParams, sessionId),
            600,
          ),
        ),
      );
    }

    // Bind worker / shared_worker / service_worker propagation once per WebContents (matches Strawberry pYe)
    if (!state.workerAttachBound && typeof dbg.on === "function") {
      state.workerAttachBound = true;
      try {
        const info = (await withCdpTimeout(dbg.sendCommand("Target.getTargetInfo"), 600)) as
          | { targetInfo?: { browserContextId?: string } }
          | undefined;
        state.browserContextId = info?.targetInfo?.browserContextId;
      } catch {
        // Proceed even if target info isn't exposed on older/mocked targets
      }

      const attachWorkerIfEligible = (targetInfo?: {
        targetId?: string;
        type?: string;
        url?: string;
        attached?: boolean;
        browserContextId?: string;
      }) => {
        if (!targetInfo || !targetInfo.targetId || targetInfo.attached) return;
        const tType = targetInfo.type || "";
        if (!tType.includes("worker")) return;
        if (state.browserContextId && targetInfo.browserContextId !== state.browserContextId) return;
        if (state.workerTargets.has(targetInfo.targetId)) return;
        const isSharedOrSw = tType !== "worker";
        if (isSharedOrSw && !isOriginPresentInFrameTree(wc, targetInfo.url || "")) return;
        state.workerTargets.add(targetInfo.targetId);
        void dbg
          .sendCommand!("Target.attachToTarget", { targetId: targetInfo.targetId, flatten: true })
          .then((res) => {
            const sessionId = (res as { sessionId?: string } | undefined)?.sessionId;
            if (!sessionId) {
              state.workerTargets.delete(targetInfo.targetId!);
              return;
            }
            if (isSharedOrSw) {
              state.serviceWorkerSessions.set(sessionId, {
                targetId: targetInfo.targetId!,
                url: targetInfo.url || "",
              });
            }
          })
          .catch(() => {
            state.workerTargets.delete(targetInfo.targetId!);
          });
      };

      dbg.on("message", (...args: unknown[]) => {
        const method = typeof args[1] === "string" ? args[1] : "";
        const params = (args[2] && typeof args[2] === "object" ? args[2] : {}) as {
          sessionId?: string;
          targetInfo?: {
            targetId?: string;
            type?: string;
            url?: string;
            attached?: boolean;
            browserContextId?: string;
          };
        };

        if (method === "Target.detachedFromTarget" && params.sessionId) {
          state.childSessions.delete(params.sessionId);
          const sw = state.serviceWorkerSessions.get(params.sessionId);
          if (sw) {
            state.serviceWorkerSessions.delete(params.sessionId);
            state.workerTargets.delete(sw.targetId);
          }
          return;
        }
        if (method === "Target.targetCreated") {
          attachWorkerIfEligible(params.targetInfo);
          return;
        }
        if (method !== "Target.attachedToTarget" || !params.sessionId) return;
        const tInfo = params.targetInfo;
        const tType = tInfo?.type || "";
        // Electron 45 ignores Target.setAutoAttach `filter` for OOPIF iframes (e.g.
        // accounts.youtube.com/accounts/CheckConnection). Keep waitForDebuggerOnStart: false
        // so iframes never stall, and propagate userAgentOverride only to worker targets
        // (cdpSession.ts manages OOPIF iframes on agent-controlled tabs).
        if (tType === "iframe") return;

        const sessionId = params.sessionId;
        const sameContext =
          !state.browserContextId || !tInfo?.browserContextId || tInfo.browserContextId === state.browserContextId;

        if (!sameContext || !tType.includes("worker") || !state.active) {
          return;
        }

        state.childSessions.add(sessionId);
        void Promise.allSettled([
          withCdpTimeout(
            dbg.sendCommand!(
              "Emulation.setUserAgentOverride",
              { userAgent: state.appliedUa, userAgentMetadata: state.metadata },
              sessionId,
            ),
            600,
          ),
          withCdpTimeout(
            dbg.sendCommand!("Target.setAutoAttach", WORKER_AUTO_ATTACH_PARAMS, sessionId),
            600,
          ),
        ]);
      });

      if (typeof wc.on === "function") {
        wc.on("did-navigate", () => {
          if (!state.active) return;
          for (const [sid, info] of state.serviceWorkerSessions) {
            if (!isOriginPresentInFrameTree(wc, info.url)) {
              void dbg.sendCommand!("Target.detachFromTarget", { sessionId: sid }).catch(() => {});
            }
          }
          void dbg
            .sendCommand!("Target.getTargets", { filter: WORKER_DISCOVER_FILTER })
            .then((res) => {
              const targetInfos = (res as { targetInfos?: Array<{ targetId?: string; type?: string; url?: string; attached?: boolean; browserContextId?: string }> } | undefined)?.targetInfos;
              if (Array.isArray(targetInfos)) {
                for (const ti of targetInfos) attachWorkerIfEligible(ti);
              }
            })
            .catch(() => {});
        });
      }

      await Promise.allSettled([
        withCdpTimeout(dbg.sendCommand("Target.setAutoAttach", WORKER_AUTO_ATTACH_PARAMS), 800),
        withCdpTimeout(
          dbg.sendCommand("Target.setDiscoverTargets", {
            discover: true,
            filter: WORKER_DISCOVER_FILTER,
          }),
          800,
        ),
      ]);
    }

    return true;
  } catch {
    const existing = nativeUaMetaStateByWc.get(wc);
    if (existing) existing.active = false;
    if (typeof wc.id === "number") nativeUaMetaActiveWcIds.delete(wc.id);
    return false;
  }
}

export async function clearNativeChromeUserAgentMetadata(
  wc: WebContents | null | undefined,
  restoreUserAgent?: string,
): Promise<void> {
  if (!wc) return;
  const prev = nativeUaMetaStateByWc.get(wc);
  if (typeof wc.id === "number") nativeUaMetaActiveWcIds.delete(wc.id);
  if (!prev?.active) return;
  prev.active = false;
  try {
    if (typeof wc.isDestroyed === "function" && wc.isDestroyed()) return;
    const dbg = (wc as unknown as { debugger?: CdpDebuggerLike }).debugger;
    if (!dbg || typeof dbg.sendCommand !== "function") return;
    if (typeof dbg.isAttached === "function" && !dbg.isAttached()) return;
    const restoreParams = { userAgent: restoreUserAgent ?? "" };
    await Promise.allSettled([
      dbg.sendCommand("Emulation.setUserAgentOverride", restoreParams),
      ...[...prev.childSessions].map((sessionId) =>
        dbg.sendCommand!("Emulation.setUserAgentOverride", restoreParams, sessionId),
      ),
    ]);
  } catch {
    // Ignore detached/destroyed targets
  }
}

export const GOOGLE_AUTH_USER_AGENT = getGoogleAuthUserAgent();

let capturedNativeElectronUserAgent = "";

export function setNativeElectronUserAgent(rawUa: string): void {
  if (rawUa && /Electron\/[\d.]+/i.test(rawUa)) {
    capturedNativeElectronUserAgent = rawUa.trim();
  }
}

export function getNativeElectronUserAgent(platform: NodeJS.Platform = process.platform): string {
  if (capturedNativeElectronUserAgent) return capturedNativeElectronUserAgent;
  const chromeVer = process.versions.chrome || "136.0.0.0";
  const electronVer = process.versions.electron || "";
  const electronToken = electronVer ? ` Electron/${electronVer}` : "";
  if (platform === "darwin") {
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer}${electronToken} Safari/537.36`;
  }
  if (platform === "linux") {
    return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer}${electronToken} Safari/537.36`;
  }
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer}${electronToken} Safari/537.36`;
}

/**
 * Matches YouTube playback, watch, embed, short-link, and media CDN hosts (excluding
 * `accounts.youtube.com` identity flows). Keeping Electron's native UA and Client Hints
 * consistent on these origins prevents YouTube's SABR/UMP server-side attestation from
 * rejecting playback mid-stream with `ump.spsrejectfailure` / HTTP 403.
 */
export function isYouTubePlaybackUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "accounts.youtube.com" || host.endsWith(".accounts.youtube.com")) {
      return false;
    }
    return (
      host === "youtube.com" ||
      host.endsWith(".youtube.com") ||
      host === "youtu.be" ||
      host.endsWith(".youtu.be") ||
      host === "youtube-nocookie.com" ||
      host.endsWith(".youtube-nocookie.com") ||
      host === "googlevideo.com" ||
      host.endsWith(".googlevideo.com") ||
      host === "ytimg.com" ||
      host.endsWith(".ytimg.com")
    );
  } catch {
    return false;
  }
}

const GOOGLE_ACCOUNTS_HOST_RE =
  /^(?:[a-z0-9-]+\.)?accounts\.google\.(?:[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})$/i;
const GOOGLE_IDENTITY_HOST_RE =
  /^(?:myaccount|gds|ogs|apis)\.google\.(?:[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})$/i;
const GOOGLE_RECAPTCHA_HOST_RE =
  /^(?:www\.)?(?:google\.(?:[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})|recaptcha\.net)$/i;

export function isGoogleAuthSignInUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (
      GOOGLE_ACCOUNTS_HOST_RE.test(host) ||
      host === "accounts.youtube.com" ||
      host.endsWith(".accounts.youtube.com") ||
      host === "myaccount.google.com" ||
      host === "gds.google.com"
    ) {
      return true;
    }
    if (
      GOOGLE_RECAPTCHA_HOST_RE.test(host) &&
      /^\/recaptcha(?:\/|$)/i.test(parsed.pathname)
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isGoogleIdentityOrAuthUrl(rawUrl: string): boolean {
  if (isGoogleAuthSignInUrl(rawUrl)) return true;
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return (
      GOOGLE_IDENTITY_HOST_RE.test(host) ||
      host === "clients6.google.com" ||
      host.endsWith(".clients6.google.com") ||
      host === "oauth2.googleapis.com" ||
      host === "identitytoolkit.googleapis.com" ||
      host === "securetoken.googleapis.com"
    );
  } catch {
    return false;
  }
}

const GOOGLE_ROOT_HOST_RE = /^(?:www\.)?google\.(?:[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})$/i;

/**
 * Matches BotGuard attestation, telemetry, static script, and challenge companion
 * endpoints hit during Google Sign-In page load and identifier ("Next") submission.
 * Kept separate from `isGoogleAuthSignInUrl` so unrelated Google pages are never
 * switched into Firefox UA mode, while keeping `Sec-CH-UA`, preload injection, and
 * adblock exemptions consistent throughout the sign-in + BotGuard flow.
 */
export function isGoogleAuthCompanionUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === "jnn-pa.googleapis.com" ||
      host === "waa-pa.clients6.google.com" ||
      host === "signaler-pa.clients6.google.com" ||
      host === "people-pa.clients6.google.com" ||
      host === "ogads-pa.clients6.google.com" ||
      host === "identity.googleapis.com" ||
      host === "iamcredentials.googleapis.com" ||
      host === "ssl.gstatic.com" ||
      host === "www.gstatic.com" ||
      host === "csp.withgoogle.com" ||
      host === "content.googleapis.com"
    ) {
      return true;
    }
    if (host === "play.google.com" && /^\/log(?:\/|$)/i.test(parsed.pathname)) {
      return true;
    }
    if (GOOGLE_ROOT_HOST_RE.test(host) && /^\/(?:js\/bg|gsi)(?:\/|$)/i.test(parsed.pathname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

const PROTECTED_IDENTITY_HOST_SUFFIXES = [
  "accounts.google.com",
  "accounts.youtube.com",
  "myaccount.google.com",
  "gds.google.com",
  "ogs.google.com",
  "www.recaptcha.net",
  "oauth2.googleapis.com",
  "identitytoolkit.googleapis.com",
  "securetoken.googleapis.com",
  "clients6.google.com",
  "apis.google.com",
  "login.microsoftonline.com",
  "login.live.com",
  "appleid.apple.com",
  "auth0.com",
  "okta.com",
  "oktapreview.com",
  "onelogin.com",
  "duosecurity.com",
  "b2clogin.com",
  "clerk.accounts.dev",
  "challenges.cloudflare.com",
  "js.stripe.com",
  "checkout.stripe.com",
] as const;

const AUTH_SUBDOMAIN_PREFIX_RE = /^(?:accounts?|auth|login|signin|sign-in|sso|id|oauth2?|identity)\./i;
const AUTH_PATH_SEGMENT_RE =
  /\/(?:oauth2?|auth|signin|sign-in|login|logout|sso|saml|oidc|authorize|consent|challenge|checkpoint|mfa|2fa|webauthn|gsi|recaptcha|__\/auth)(?:[/?#._-]|$)/i;
const AUTH_QUERY_PARAM_RE =
  /^(?:client_id|redirect_uri|response_type|code_challenge|samlrequest|samlresponse|id_token|oauth_token|connection|flowname|flowentry)$/i;

/**
 * Globally detects OAuth, OIDC, SAML, identity-provider, and anti-abuse challenge flows
 * from URL semantics (subdomains, paths, standard protocol query params, and identity hosts)
 * without hardcoding individual consumer websites.
 */
export function isAuthOrIdentityFlowUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  if (isGoogleIdentityOrAuthUrl(rawUrl)) return true;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (
      PROTECTED_IDENTITY_HOST_SUFFIXES.some(
        (candidate) => host === candidate || host.endsWith(`.${candidate}`),
      )
    ) {
      return true;
    }
    if (AUTH_SUBDOMAIN_PREFIX_RE.test(host)) {
      return true;
    }
    if (AUTH_PATH_SEGMENT_RE.test(parsed.pathname)) {
      return true;
    }
    for (const key of parsed.searchParams.keys()) {
      if (AUTH_QUERY_PARAM_RE.test(key)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function isProtectedIdentityHost(rawUrl: string): boolean {
  return isAuthOrIdentityFlowUrl(rawUrl);
}

function splitQuotedBrandList(raw: string): string[] {
  const out: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\"" && raw[i - 1] !== "\\") {
      inQuotes = !inQuotes;
    }
    if (ch === "," && !inQuotes) {
      const trimmed = current.trim();
      if (trimmed) out.push(trimmed);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) out.push(tail);
  return out;
}

/**
 * Strips unbranded Electron/Vizzard tokens from Client Hints without fabricating "Google Chrome",
 * keeping HTTP `Sec-CH-UA` headers consistent with unpatched `navigator.userAgentData.brands`
 * on Google Sign-In origins.
 */
export function stripUnbrandedClientHintsHeader(headerName: string, rawValue: string): string {
  const lower = headerName.toLowerCase();
  if (lower !== "sec-ch-ua" && lower !== "sec-ch-ua-full-version-list") {
    return rawValue;
  }
  return splitQuotedBrandList(rawValue)
    .filter((item) => !/^"(?:Electron|Vizzard)";/i.test(item))
    .join(", ");
}

/**
 * Rewrites Chromium Client Hints (`sec-ch-ua` and `sec-ch-ua-full-version-list`) so
 * unbranded Electron/Vizzard signatures do not diverge from the desktop Chrome User-Agent.
 */
export function normalizeClientHintsHeader(
  headerName: string,
  rawValue: string,
  chromeFullVersion = "136.0.0.0",
): string {
  const lower = headerName.toLowerCase();
  if (lower !== "sec-ch-ua" && lower !== "sec-ch-ua-full-version-list") {
    return rawValue;
  }
  const chromiumFullMatch = rawValue.match(/"Chromium";v="([^"]+)"/i);
  const fullVer = chromiumFullMatch ? chromiumFullMatch[1] : chromeFullVersion;
  const majorVer = (fullVer.split(".")[0] || chromeFullVersion.split(".")[0] || "136").replace(/\D/g, "") || "136";
  const chromeBrandToken =
    lower === "sec-ch-ua-full-version-list"
      ? `"Google Chrome";v="${fullVer}"`
      : `"Google Chrome";v="${majorVer}"`;

  const brands = splitQuotedBrandList(rawValue)
    .filter((item) => !/^"(?:Electron|Vizzard)";/i.test(item))
    .map((item) => (/^"Electron";/i.test(item) ? chromeBrandToken : item));

  if (!brands.some((item) => /^"Google Chrome";/i.test(item))) {
    brands.push(chromeBrandToken);
  }
  return brands.join(", ");
}

/**
 * Builds an idempotent Main-World script that appends the matching "Google Chrome"
 * brand to `navigator.userAgentData` whenever desktop Chromium UA is active.
 */
export function buildChromeUserAgentDataShimScript(chromeFullVersion: string): string {
  const cleanFull = /^\d+(?:\.\d+){0,3}$/.test(chromeFullVersion)
    ? chromeFullVersion
    : "136.0.0.0";
  const cfg = JSON.stringify({
    fullVer: cleanFull,
    majorVer: cleanFull.split(".")[0] || "136",
  });
  return `(() => {
  try {
    if (typeof NavigatorUAData === "undefined" || !NavigatorUAData.prototype) return;
    const guardSym = Symbol.for("vizzard.uaDataPatched");
    if (NavigatorUAData.prototype[guardSym]) return;
    if (/\\b(?:Android|iPhone|iPad|Mobile|Firefox)\\b/i.test(navigator.userAgent || "")) return;
    const uad = navigator.userAgentData;
    if (!uad) return;
    Object.defineProperty(NavigatorUAData.prototype, guardSym, { value: true, enumerable: false, configurable: false });
    const C = ${cfg};
    const proto = NavigatorUAData.prototype;
    const patchList = (list, ver) => {
      if (!Array.isArray(list)) return list;
      const filtered = list.filter((b) => b && !/electron|vizzard/i.test(String(b.brand || "")));
      if (!filtered.some((b) => b && b.brand === "Google Chrome")) {
        filtered.push({ brand: "Google Chrome", version: ver });
      }
      return filtered;
    };
    const brandsDesc = Object.getOwnPropertyDescriptor(proto, "brands");
    if (brandsDesc && typeof brandsDesc.get === "function") {
      const origBrands = brandsDesc.get;
      Object.defineProperty(proto, "brands", {
        configurable: true,
        enumerable: true,
        get: function () { return patchList(origBrands.call(this), C.majorVer); },
      });
    }
    if (typeof proto.toJSON === "function") {
      const origToJson = proto.toJSON;
      proto.toJSON = function () {
        const obj = origToJson.call(this);
        return obj && typeof obj === "object"
          ? { ...obj, brands: patchList(obj.brands, C.majorVer) }
          : obj;
      };
    }
    if (typeof proto.getHighEntropyValues === "function") {
      const origHi = proto.getHighEntropyValues;
      proto.getHighEntropyValues = async function () {
        const res = await origHi.apply(this, arguments);
        if (res && typeof res === "object") {
          const next = { ...res };
          if (Array.isArray(next.brands)) next.brands = patchList(next.brands, C.majorVer);
          if (Array.isArray(next.fullVersionList)) {
            next.fullVersionList = patchList(next.fullVersionList, C.fullVer);
          }
          if ("uaFullVersion" in next && C.fullVer) {
            next.uaFullVersion = C.fullVer;
          }
          return next;
        }
        return res;
      };
    }
  } catch {}
})();`;
}

export function ensureSessionHooks(
  targetSession: Session,
  opts: SessionHookOptions,
  partitionKey?: string,
): void {
  if (initializedSessions.has(targetSession)) return;
  if (partitionKey && initializedPartitions.has(partitionKey)) return;

  initializedSessions.add(targetSession);
  if (partitionKey) initializedPartitions.add(partitionKey);

  // Strip Electron/Vizzard tokens at session level so popups, frames, and workers inherit clean Chrome UA
  try {
    const sessWithUa = targetSession as unknown as {
      getUserAgent?: () => string;
      setUserAgent?: (ua: string, acceptLanguages?: string) => void;
    };
    if (typeof sessWithUa.getUserAgent === "function" && typeof sessWithUa.setUserAgent === "function") {
      const cleanSessionUa = opts.normalizeUserAgent(sessWithUa.getUserAgent());
      if (cleanSessionUa) {
        sessWithUa.setUserAgent(cleanSessionUa);
      }
    }
  } catch {
    // Ignore mocked session without UA accessors
  }

  // Register WebMCP frame-level preload across main frames & nested iframes on HTTP(S) pages
  try {
    const framePreloadPath = path.join(__dirname, "../../preload/webMcpFramePreload.js");
    if (typeof targetSession.registerPreloadScript === "function" && fs.existsSync(framePreloadPath)) {
      targetSession.registerPreloadScript({
        id: "vizzard-webmcp-frame",
        type: "frame",
        filePath: framePreloadPath,
        matches: ["http://*/*", "https://*/*"],
        excludeMatches: [
          "*://accounts.google.com/*",
          "*://*.accounts.google.com/*",
          "*://accounts.google.co.in/*",
          "*://accounts.google.co.uk/*",
          "*://accounts.google.de/*",
          "*://accounts.google.fr/*",
          "*://accounts.google.ca/*",
          "*://accounts.google.com.au/*",
          "*://accounts.google.com.br/*",
          "*://accounts.google.co.jp/*",
          "*://accounts.google.com.mx/*",
          "*://accounts.google.com.sg/*",
          "*://accounts.google.com.tr/*",
          "*://accounts.google.es/*",
          "*://accounts.google.it/*",
          "*://accounts.google.nl/*",
          "*://accounts.google.pl/*",
          "*://accounts.google.co.za/*",
          "*://accounts.google.co.nz/*",
          "*://accounts.google.com.ar/*",
          "*://accounts.google.co.kr/*",
          "*://accounts.youtube.com/*",
          "*://myaccount.google.com/*",
          "*://gds.google.com/*",
          "*://ogs.google.com/*",
          "*://apis.google.com/*",
          "*://*.clients6.google.com/*",
          "*://oauth2.googleapis.com/*",
          "*://identitytoolkit.googleapis.com/*",
          "*://securetoken.googleapis.com/*",
          "*://identity.googleapis.com/*",
          "*://iamcredentials.googleapis.com/*",
          "*://www.google.com/recaptcha/*",
          "*://www.google.com/js/bg/*",
          "*://www.google.com/gsi/*",
          "*://www.recaptcha.net/*",
          "*://jnn-pa.googleapis.com/*",
          "*://play.google.com/log*",
          "*://ssl.gstatic.com/*",
          "*://www.gstatic.com/*",
          "*://csp.withgoogle.com/*",
          "*://content.googleapis.com/*",
          "*://challenges.cloudflare.com/*",
          "*://*.hcaptcha.com/*",
        ],
      });
    }
  } catch {
    // Ignore duplicate registration or test-mock session without registerPreloadScript
  }

  // Attach adblocker
  opts.adblock.attachToSession(targetSession, opts.uiShellWcId);

  // Permission handling
  targetSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    if (AUTO_ALLOWED_PERMISSIONS.has(permission)) {
      callback(true);
      return;
    }
    const detailObj = details as { requestingUrl?: string; securityOrigin?: string } | undefined;
    const reqUrl = detailObj?.requestingUrl || detailObj?.securityOrigin;
    const origin = extractPermissionOrigin(webContents, reqUrl);
    if (isAuthScopedPermissionAllowed(permission, origin)) {
      callback(true);
      return;
    }
    const mapped = mapSitePermissionKind(permission);
    if (!mapped) {
      callback(false);
      return;
    }
    if (
      webContents &&
      opts.uiShellWcId > 0 &&
      webContents.id === opts.uiShellWcId &&
      mapped === "media"
    ) {
      callback(true);
      return;
    }
    if (origin === "unknown") {
      callback(mapped === "display-capture");
      return;
    }
    const decision = opts.checkPermission
      ? opts.checkPermission({ webContents, origin, permission: mapped })
      : "allow";
    if (decision === "allow") {
      callback(true);
      return;
    }
    if (decision === "block") {
      callback(false);
      return;
    }
    if (!opts.onPermissionRequest) {
      callback(false);
      return;
    }
    void opts
      .onPermissionRequest({ webContents, origin, permission: mapped })
      .then((granted) => callback(Boolean(granted)))
      .catch(() => callback(false));
  });
  targetSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    if (AUTO_ALLOWED_PERMISSIONS.has(permission)) return true;
    const origin = extractPermissionOrigin(webContents, requestingOrigin);
    if (isAuthScopedPermissionAllowed(permission, origin)) return true;
    const mapped = mapSitePermissionKind(permission);
    if (!mapped) return false;
    if (
      webContents &&
      opts.uiShellWcId > 0 &&
      webContents.id === opts.uiShellWcId &&
      mapped === "media"
    ) {
      return true;
    }
    if (origin === "unknown") {
      // Allow interactive display-capture picker / call popout windows that open via about:blank.
      return mapped === "display-capture";
    }
    const decision = opts.checkPermission
      ? opts.checkPermission({ webContents, origin, permission: mapped })
      : "allow";
    return decision !== "block";
  });
  targetSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      if (opts.onDisplayMediaRequest) {
        const streams = await opts.onDisplayMediaRequest(request);
        callback(streams ?? {});
        return;
      }
      // Fail closed: never auto-grant screen or Windows loopback audio capture without interactive picker consent.
      callback({});
    } catch {
      callback({});
    }
  });

  // Unified Chrome User-Agent and Sec-CH-UA normalization across all tabs, iframes, and OAuth flows.
  // Keep native Electron UA and unmodified Client Hints on YouTube playback hosts so SABR/UMP
  // stream attestation does not reject mid-stream with `ump.spsrejectfailure` / HTTP 403.
  const chromeFullVer = process.versions.chrome || "136.0.0.0";
  const nativeElectronUa = opts.nativeElectronUserAgent || getNativeElectronUserAgent();
  targetSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const reqHeaders = details.requestHeaders;
    let mutated: Record<string, string | string[]> | null = null;
    const rawUaKey = Object.keys(reqHeaders).find((k) => k.toLowerCase() === "user-agent");
    const rawUaVal = rawUaKey && typeof reqHeaders[rawUaKey] === "string" ? String(reqHeaders[rawUaKey]) : "";
    const isMobileUa = /\b(?:Android|iPhone|iPad|Mobile)\b/i.test(rawUaVal);
    const isGoogleAuth = isGoogleAuthSignInUrl(details.url);
    const isGoogleIdentity = isGoogleIdentityOrAuthUrl(details.url);
    const isGoogleCompanion = isGoogleAuthCompanionUrl(details.url);
    const isAuthFlow = isGoogleIdentity || isGoogleCompanion || isAuthOrIdentityFlowUrl(details.url);
    const googleAuthMode = opts.getGoogleAuthMode?.() ?? getGoogleAuthUserAgentMode();
    const forceFirefoxGoogleAuth = isGoogleAuth && googleAuthMode === "firefox";
    const isFirefoxUa = forceFirefoxGoogleAuth || /\bFirefox\/\d+/i.test(rawUaVal);
    // Only keep native Electron UA on actual YouTube playback hosts; never re-inject Electron/
    // onto Google Sign-In, ccTLD account hosts, reCAPTCHA, or auth/API requests simply because
    // details.referrer came from youtube.com.
    const isYtPlayback =
      !isMobileUa &&
      !isFirefoxUa &&
      !isGoogleAuth &&
      !isGoogleIdentity &&
      !isGoogleCompanion &&
      !isAuthFlow &&
      isYouTubePlaybackUrl(details.url);

    const hasNativeChromeMeta =
      typeof details.webContentsId === "number" && nativeUaMetaActiveWcIds.has(details.webContentsId);
    if (isYtPlayback) {
      if (rawUaKey && rawUaVal && !/\bElectron\/[\d.]+/i.test(rawUaVal) && nativeElectronUa) {
        mutated ??= { ...reqHeaders };
        mutated[rawUaKey] = nativeElectronUa;
      }
    } else {
      if (forceFirefoxGoogleAuth) {
        mutated ??= { ...reqHeaders };
        mutated[rawUaKey || "User-Agent"] = getGoogleAuthFirefoxUserAgent(process.platform, rawUaVal);
      }
      let hasSecChUa = false;
      for (const headerKey of Object.keys(reqHeaders)) {
        const lower = headerKey.toLowerCase();
        const val = reqHeaders[headerKey];
        if (
          lower === "user-agent" &&
          !forceFirefoxGoogleAuth &&
          typeof val === "string" &&
          (/Electron|Vizzard/i.test(val) || (hasNativeChromeMeta && /Chrome\/\d+\.(?!0\.0\.0\b)\S+/i.test(val)))
        ) {
          mutated ??= { ...reqHeaders };
          mutated[headerKey] = opts.normalizeUserAgent(val);
        } else if (lower.startsWith("sec-ch-ua")) {
          if (lower === "sec-ch-ua") hasSecChUa = true;
          if (isFirefoxUa) {
            mutated ??= { ...reqHeaders };
            delete mutated[headerKey];
          } else if (
            (lower === "sec-ch-ua" || lower === "sec-ch-ua-full-version-list") &&
            typeof val === "string" &&
            !isMobileUa
          ) {
            // Match HTTP Sec-CH-UA exactly to navigator.userAgentData:
            // - When native Blink userAgentMetadata is active (matching Strawberry), include "Google Chrome".
            // - Otherwise, keep unbranded Chromium brands (no fabricated "Google Chrome").
            const normalized = isAuthFlow && !hasNativeChromeMeta
              ? stripUnbrandedClientHintsHeader(lower, val)
              : normalizeClientHintsHeader(lower, val, chromeFullVer);
            if (normalized !== val) {
              mutated ??= { ...reqHeaders };
              mutated[headerKey] = normalized;
            }
          }
        }
      }
      // Strawberry qQt parity: ensure HTTPS requests from tabs with native Chrome metadata
      // always carry consistent Sec-CH-UA headers even if Chromium omitted them.
      if (
        hasNativeChromeMeta &&
        !hasSecChUa &&
        !isMobileUa &&
        !isFirefoxUa &&
        isSecureClientHintUrl(details.url)
      ) {
        mutated ??= { ...reqHeaders };
        Object.assign(mutated, buildDefaultSecChUaHeaders(chromeFullVer));
      }
    }
    const vpnMode = opts.getVpnMode ? opts.getVpnMode(targetSession) : "off";
    const onionHeaders = applyOnionHeaderHygiene(mutated ?? reqHeaders, vpnMode, details.url);
    if (onionHeaders) {
      mutated = onionHeaders;
    }
    callback(mutated ? { requestHeaders: mutated } : { cancel: false });
  });

  // Downloads
  targetSession.on("will-download", opts.onDownload);
}

/**
 * Creates a DNS-time SSRF + Keep-Out `webRequest.onBeforeRequest` guard for agent-controlled
 * tabs (`agentControlledWcIds`). Respects per-session VPN/Tor SOCKS5 DNS routing while blocking
 * literal private/loopback/metadata/Keep-Out URLs and resolving remote domain names before
 * socket connect when traffic exits directly.
 */
export function createAgentNetworkRequestGuard(opts: {
  getVpnMode?: (targetSession: Session) => VpnBackendKind;
  isKeepOutBlocked?: (url: string) => boolean;
  resolver?: AddressResolver;
  blockedHostsRegistry?: Set<string>;
}) {
  return (
    targetSession: Session,
    details: { url: string; resourceType?: string; webContentsId?: number },
  ): boolean | Promise<boolean> => {
    const rawUrl = details.url;
    if (!rawUrl) return false;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return true;
    }
    const isHttp = parsed.protocol === "http:" || parsed.protocol === "https:";
    const isWs = parsed.protocol === "ws:" || parsed.protocol === "wss:";
    if (!isHttp && !isWs) {
      return false;
    }

    const httpEquivalent = isWs
      ? `${parsed.protocol === "wss:" ? "https:" : "http:"}//${parsed.host}${parsed.pathname}${parsed.search}`
      : parsed.href;

    if (opts.isKeepOutBlocked?.(httpEquivalent)) {
      return true;
    }
    if (isLiteralPrivateOrLocalUrl(rawUrl)) {
      return true;
    }
    const cleanHost = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
    if (opts.blockedHostsRegistry?.has(cleanHost)) {
      return true;
    }

    const vpnActive = opts.getVpnMode ? opts.getVpnMode(targetSession) !== "off" : false;
    if (vpnActive || isIP(cleanHost)) {
      return false;
    }

    return assertPublicAgentUrl(httpEquivalent, {
      vpnActive: false,
      resolver: opts.resolver,
    })
      .then((res) => {
        if (!res.ok) {
          opts.blockedHostsRegistry?.add(cleanHost);
        }
        return !res.ok;
      })
      .catch(() => true);
  };
}

/**
 * Post-connect defense-in-depth handler for `webRequest.onResponseStarted` on agent tabs:
 * detects rare 2ms 0-TTL DNS rebinding to non-public IPs, blacklists the offending host, and
 * evicts Chromium's host resolver cache for the session.
 */
export function createAgentResolvedIpGuard(opts: {
  getVpnMode?: (targetSession: Session) => VpnBackendKind;
  blockedHostsRegistry: Set<string>;
}) {
  return (
    targetSession: Session,
    details: { url: string; ip?: string; resourceType?: string; webContentsId?: number },
  ): void => {
    const ip = details.ip?.trim();
    if (!ip) return;
    const vpnActive = opts.getVpnMode ? opts.getVpnMode(targetSession) !== "off" : false;
    if (vpnActive) return;
    if (!isPublicAddress(ip)) {
      try {
        const host = new URL(details.url).hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
        if (host) opts.blockedHostsRegistry.add(host);
      } catch {
        // Ignore invalid URL
      }
      void targetSession.clearHostResolverCache?.().catch(() => {});
    }
  };
}
