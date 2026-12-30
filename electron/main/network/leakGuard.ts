import type { Event as ElectronEvent, Session, WebContents } from "electron";
import { isIncognitoWorkspace, type VpnBackendKind, type WorkspaceNetworkConfig } from "../../../shared/types";

const SAFE_INTERNAL_PROTOCOLS = new Set([
  "vizzard:",
  "devtools:",
  "chrome-extension:",
  "about:",
  "data:",
  "blob:",
]);

const ONION_STRIPPED_HINT_HEADERS = new Set([
  "x-client-data",
  "save-data",
  "sec-ch-ua-full-version",
  "sec-ch-ua-full-version-list",
  "sec-ch-ua-platform",
  "sec-ch-ua-platform-version",
  "sec-ch-ua-arch",
  "sec-ch-ua-bitness",
  "sec-ch-ua-model",
  "sec-ch-ua-wow64",
  "device-memory",
  "viewport-width",
  "dpr",
  "ect",
  "rtt",
  "downlink",
]);

export interface LoopbackCredentials {
  port: number;
  username: string;
  password: string;
  session?: Session;
}

/**
 * Pure URL evaluator for the fail-closed Kill Switch.
 * Rejects UNC/SMB `file://remote-host/` leaks, malformed control-char URLs,
 * `view-source:` wrapped external schemes, and `file:` loads from web origins.
 */
export function isKillSwitchPermittedUrl(
  rawUrl: string,
  initiatorOrReferrer?: string,
): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  // Reject control characters or leading/trailing whitespace smuggling
  if (/[\x00-\x1f\x7f]/.test(rawUrl) || rawUrl !== rawUrl.trim()) {
    return false;
  }

  let effectiveUrl = rawUrl;
  // Unwrap `view-source:` recursively so `view-source:https://evil.com` cannot evade checks
  while (/^view-source:/i.test(effectiveUrl)) {
    effectiveUrl = effectiveUrl.slice("view-source:".length).trim();
    if (!effectiveUrl) return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(effectiveUrl);
  } catch {
    return false;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (SAFE_INTERNAL_PROTOCOLS.has(protocol)) {
    return true;
  }

  if (protocol === "file:") {
    // Block Windows UNC/SMB (`file://attacker/share`, `file:////attacker/share`) NTLM/IP leaks!
    if (parsed.hostname && parsed.hostname.length > 0) {
      return false;
    }
    if (/^file:\/\/\/\//i.test(effectiveUrl) || /^file:\/\/\\\\/i.test(effectiveUrl)) {
      return false;
    }
    // Web origins (http/https/ws/ftp) must never trigger local `file://` subresource probes
    if (initiatorOrReferrer) {
      try {
        const initProto = new URL(initiatorOrReferrer).protocol.toLowerCase();
        if (initProto === "http:" || initProto === "https:" || initProto === "ws:" || initProto === "wss:") {
          return false;
        }
      } catch {
        // Ignore unparseable initiator
      }
    }
    return true;
  }

  return false;
}

/**
 * Tracks sessions whose tunnel has disconnected unexpectedly or is transitioning
 * while Kill Switch is enabled. Any external HTTP(S)/WS(S)/FTP/SMB request is
 * cancelled before hitting the OS network stack.
 */
export class KillSwitchRegistry {
  private readonly engagedSessions = new WeakMap<Session, boolean>();
  private readonly blockedCounts = new WeakMap<Session, number>();
  private readonly lastBlockedUrls = new WeakMap<Session, string>();
  private readonly allowedShellWcIds = new Set<number>();
  private readonly onBlockedListeners = new WeakMap<Session, (count: number, url: string) => void>();

  registerShellWebContents(wcId: number): void {
    if (typeof wcId === "number" && wcId >= 0) {
      this.allowedShellWcIds.add(wcId);
    }
  }

  setEngaged(
    targetSession: Session,
    engaged: boolean,
    onBlocked?: (count: number, url: string) => void,
  ): void {
    this.engagedSessions.set(targetSession, engaged);
    if (onBlocked) {
      this.onBlockedListeners.set(targetSession, onBlocked);
    }
    if (!engaged) {
      this.blockedCounts.set(targetSession, 0);
      this.lastBlockedUrls.delete(targetSession);
    }
  }

  isEngaged(targetSession: Session): boolean {
    return this.engagedSessions.get(targetSession) === true;
  }

  getBlockedCount(targetSession: Session): number {
    return this.blockedCounts.get(targetSession) ?? 0;
  }

  getLastBlockedUrl(targetSession: Session): string | undefined {
    return this.lastBlockedUrls.get(targetSession);
  }

  /**
   * Returns true if a request on `targetSession` must be cancelled immediately
   * by the fail-closed Kill Switch. Internal browser schemes and UI shell chrome
   * remain permitted so error/reconnect pages continue rendering cleanly.
   */
  shouldBlockRequest(
    targetSession: Session,
    details: { url: string; resourceType?: string; webContentsId?: number; referrer?: string; initiator?: string },
  ): boolean {
    if (!this.isEngaged(targetSession)) {
      return false;
    }
    if (
      typeof details.webContentsId === "number" &&
      this.allowedShellWcIds.has(details.webContentsId)
    ) {
      return false;
    }

    const sourceOrigin = details.referrer || details.initiator;
    if (isKillSwitchPermittedUrl(details.url, sourceOrigin)) {
      return false;
    }

    const nextCount = (this.blockedCounts.get(targetSession) ?? 0) + 1;
    this.blockedCounts.set(targetSession, nextCount);
    this.lastBlockedUrls.set(targetSession, details.url);
    this.onBlockedListeners.get(targetSession)?.(nextCount, details.url);
    return true;
  }
}

/**
 * Registers ephemeral 127.0.0.1 SOCKS5 proxy credentials per active tunnel port.
 * Credentials are strictly scoped to localhost/127.0.0.1 proxy challenges AND optionally
 * pinned to the owning Electron `Session` so external 401/407 servers or other workspaces
 * can never harvest Vizzard proxy secrets.
 */
export class LoopbackProxyAuthRegistry {
  private readonly credsByPort = new Map<number, LoopbackCredentials>();

  register(creds: LoopbackCredentials): void {
    if (!Number.isInteger(creds.port) || creds.port < 1024 || creds.port > 65535) {
      throw new Error(`Invalid loopback tunnel port: ${creds.port}`);
    }
    this.credsByPort.set(creds.port, creds);
  }

  unregister(port: number): void {
    this.credsByPort.delete(port);
  }

  clear(): void {
    this.credsByPort.clear();
  }

  resolveCredentials(
    authInfo: { isProxy?: boolean; host?: string; port?: number },
    callerSession?: Session,
  ): LoopbackCredentials | null {
    if (!authInfo.isProxy) return null;
    const rawHost = (authInfo.host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
    if (rawHost !== "127.0.0.1" && rawHost !== "localhost" && rawHost !== "::1") {
      return null;
    }
    if (typeof authInfo.port !== "number" || !Number.isInteger(authInfo.port)) {
      return null;
    }
    const creds = this.credsByPort.get(authInfo.port);
    if (!creds) return null;
    if (creds.session && (!callerSession || creds.session !== callerSession)) {
      return null;
    }
    return creds;
  }

  handleAppLogin(
    event: ElectronEvent,
    authInfo: { isProxy?: boolean; host?: string; port?: number },
    callback: (username?: string, password?: string) => void,
    callerSession?: Session,
  ): boolean {
    const match = this.resolveCredentials(authInfo, callerSession);
    if (!match) return false;
    event.preventDefault();
    callback(match.username, match.password);
    return true;
  }
}

/**
 * Single source of truth for whether a workspace/Incognito WebContents must restrict WebRTC UDP.
 */
export function shouldUseStrictWebRtc(
  workspaceId: string,
  networkConfig?: WorkspaceNetworkConfig,
): boolean {
  if (isIncognitoWorkspace(workspaceId)) return true;
  const tunnelOrProxyActive =
    Boolean(networkConfig?.vpnMode && networkConfig.vpnMode !== "off") ||
    networkConfig?.proxyMode === "manual";
  if (!tunnelOrProxyActive) {
    return false;
  }
  return networkConfig?.vpnWebRtcStrict !== false;
}

const REALTIME_CALL_HOST_RE =
  /(?:^|\.)(?:discord\.com|ptb\.discord\.com|canary\.discord\.com|discord\.media|discord\.gg|meet\.google\.com|zoom\.us|teams\.microsoft\.com|whereby\.com)$/i;

export function isRealtimeCallUrl(rawUrl: string | undefined | null): boolean {
  if (!rawUrl) return false;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return REALTIME_CALL_HOST_RE.test(host);
  } catch {
    return false;
  }
}

/**
 * Prevents STUN/TURN UDP IP leaks when a VPN tunnel, Incognito, or strict privacy mode is active.
 */
export function enforceWebRtcPrivacyPolicy(
  wc: Pick<WebContents, "isDestroyed" | "setWebRTCIPHandlingPolicy"> | null | undefined,
  strict: boolean,
): void {
  if (!wc) return;
  try {
    if (typeof wc.isDestroyed === "function" && wc.isDestroyed()) return;
    if (typeof wc.setWebRTCIPHandlingPolicy !== "function") return;
    wc.setWebRTCIPHandlingPolicy(strict ? "disable_non_proxied_udp" : "default");
  } catch {
    // Ignore unsupported WebContents state during teardown
  }
}

/**
 * Applies WebRTC IP policy tailored for real-time DTLS/UDP voice & video calls (e.g. Discord):
 * - On non-Incognito, non-Tor workspaces without an active Kill Switch, voice/call origins can use
 *   `default_public_interface_only` instead of `disable_non_proxied_udp` so UDP DTLS handshakes
 *   do not hang behind TCP-only SOCKS5 tunnels while still shielding private LAN interface IPs.
 */
export function applyTabWebRtcPolicy(
  wc: Pick<WebContents, "isDestroyed" | "setWebRTCIPHandlingPolicy"> | null | undefined,
  opts: {
    workspaceId: string;
    networkConfig?: WorkspaceNetworkConfig;
    url?: string;
  },
): void {
  if (!wc) return;
  const strict = shouldUseStrictWebRtc(opts.workspaceId, opts.networkConfig);
  if (!strict) {
    enforceWebRtcPrivacyPolicy(wc, false);
    return;
  }
  const net = opts.networkConfig;
  const isPrivateOrOnion =
    isIncognitoWorkspace(opts.workspaceId) ||
    net?.vpnMode === "tor" ||
    net?.vpnKillSwitch !== false ||
    net?.vpnWebRtcStrict === true;
  if (!isPrivateOrOnion && isRealtimeCallUrl(opts.url)) {
    try {
      if (typeof wc.isDestroyed === "function" && wc.isDestroyed()) return;
      wc.setWebRTCIPHandlingPolicy?.("default_public_interface_only");
      return;
    } catch {
      // Fall back to strict enforcement
    }
  }
  enforceWebRtcPrivacyPolicy(wc, true);
}

/**
 * Drops open keep-alive HTTP/1.1, HTTP/2, and QUIC sockets and clears Chromium's session DNS
 * cache so pre-tunnel sockets or old Tor exit circuits cannot outlive a tunnel switch.
 */
export async function flushSessionNetworkState(
  targetSession: Session | null | undefined,
  opts?: { clearAuthCache?: boolean },
): Promise<void> {
  if (!targetSession) return;
  const tasks: Array<Promise<unknown>> = [];
  const sesAny = targetSession as unknown as {
    closeAllConnections?: () => Promise<void>;
    clearHostResolverCache?: () => Promise<void>;
    clearAuthCache?: () => Promise<void>;
  };

  if (typeof sesAny.closeAllConnections === "function") {
    tasks.push(sesAny.closeAllConnections().catch(() => {}));
  }
  if (typeof sesAny.clearHostResolverCache === "function") {
    tasks.push(sesAny.clearHostResolverCache().catch(() => {}));
  }
  if (opts?.clearAuthCache && typeof sesAny.clearAuthCache === "function") {
    tasks.push(sesAny.clearAuthCache().catch(() => {}));
  }
  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}

function normalizeCrossOriginReferer(refererVal: string, requestUrl?: string): string {
  if (!refererVal || !requestUrl) return refererVal;
  try {
    const refUrl = new URL(refererVal);
    const destUrl = new URL(requestUrl);
    if (refUrl.origin === destUrl.origin) {
      return refererVal;
    }
    return `${refUrl.origin}/`;
  } catch {
    return refererVal;
  }
}

/**
 * Applies anonymous header hygiene for Onion/Tor traffic without breaking same-origin logins:
 * - Normalizes `Accept-Language`
 * - Strips high-entropy Client Hints & Chromium telemetry headers (`X-Client-Data`, etc.)
 * - Trims cross-origin `Referer` down to bare origin so sensitive paths/queries don't leak
 * - Sets `Sec-GPC: 1`
 */
export function applyOnionHeaderHygiene(
  reqHeaders: Record<string, string | string[]>,
  mode: VpnBackendKind,
  requestUrl?: string,
): Record<string, string | string[]> | null {
  if (mode !== "tor") return null;
  const mutated: Record<string, string | string[]> = { ...reqHeaders };
  let changed = false;

  for (const key of Object.keys(mutated)) {
    const lower = key.toLowerCase();
    const val = mutated[key];
    if (lower === "accept-language" && val !== "en-US,en;q=0.9") {
      mutated[key] = "en-US,en;q=0.9";
      changed = true;
    } else if (ONION_STRIPPED_HINT_HEADERS.has(lower)) {
      delete mutated[key];
      changed = true;
    } else if (lower === "referer" && typeof val === "string" && requestUrl) {
      const trimmed = normalizeCrossOriginReferer(val, requestUrl);
      if (trimmed !== val) {
        mutated[key] = trimmed;
        changed = true;
      }
    }
  }

  if (!Object.keys(mutated).some((k) => k.toLowerCase() === "sec-gpc")) {
    mutated["Sec-GPC"] = "1";
    changed = true;
  }

  return changed ? mutated : null;
}

/**
 * Formats an Electron `proxyRules` directive pointing to a validated local SOCKS5 tunnel.
 * `<-loopback>` disables Chromium's implicit localhost bypass so local probes cannot escape.
 */
export function buildTunnelProxyConfig(socksPort: number): {
  mode: "fixed_servers";
  proxyRules: string;
  proxyBypassRules: string;
} {
  if (!Number.isInteger(socksPort) || socksPort < 1024 || socksPort > 65535) {
    throw new Error(`Refusing invalid tunnel SOCKS5 port: ${socksPort}`);
  }
  return {
    mode: "fixed_servers",
    proxyRules: `socks5://127.0.0.1:${socksPort}`,
    proxyBypassRules: "<-loopback>",
  };
}
