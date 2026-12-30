import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

const { configureHostResolverMock } = vi.hoisted(() => ({
  configureHostResolverMock: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    getPath: () => os.tmpdir(),
    configureHostResolver: configureHostResolverMock,
  },
  session: {
    fromPartition: vi.fn(() => ({})),
  },
  desktopCapturer: { getSources: vi.fn(async () => []) },
}));

import type { BrowserWindow, Event as ElectronEvent, Session, WebContents } from "electron";
import { INCOGNITO_WORKSPACE_ID } from "../shared/types";
import { AdblockEngine } from "../electron/main/browser/adblockEngine";
import { attachPopupWindowHandlers } from "../electron/main/browser/popupHelper";
import {
  applyGlobalDohConfig,
  applyWorkspaceProxy,
  buildChromeUserAgentDataShimScript,
  ensureSessionHooks,
  getGoogleAuthFirefoxUserAgent,
  GOOGLE_AUTH_USER_AGENT,
  isAuthOrIdentityFlowUrl,
  isGoogleAuthSignInUrl,
  isProtectedIdentityHost,
  isYouTubePlaybackUrl,
  normalizeClientHintsHeader,
  stripUnbrandedClientHintsHeader,
  resolveDohHostResolverConfig,
} from "../electron/main/browser/sessionManager";
import {
  applyOnionHeaderHygiene,
  buildTunnelProxyConfig,
  enforceWebRtcPrivacyPolicy,
  flushSessionNetworkState,
  isKillSwitchPermittedUrl,
  KillSwitchRegistry,
  LoopbackProxyAuthRegistry,
  shouldUseStrictWebRtc,
} from "../electron/main/network/leakGuard";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-phase1-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeFakeSession() {
  let beforeRequestFn:
    | ((details: Record<string, unknown>, cb: (r: Record<string, unknown>) => void) => void)
    | null = null;
  let beforeSendHeadersFn:
    | ((details: Record<string, unknown>, cb: (r: Record<string, unknown>) => void) => void)
    | null = null;

  const ses = {
    webRequest: {
      onBeforeRequest: (fn: typeof beforeRequestFn) => {
        beforeRequestFn = fn;
      },
      onBeforeSendHeaders: (fn: typeof beforeSendHeadersFn) => {
        beforeSendHeadersFn = fn;
      },
      onHeadersReceived: () => {},
    },
    setProxy: vi.fn(async () => {}),
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setDisplayMediaRequestHandler: vi.fn(),
    on: vi.fn(),
    closeAllConnections: vi.fn(async () => {}),
    clearHostResolverCache: vi.fn(async () => {}),
    clearAuthCache: vi.fn(async () => {}),
    fireBeforeRequest(details: Record<string, unknown>) {
      const cb = vi.fn();
      beforeRequestFn!(details, cb);
      return cb.mock.calls[0]?.[0] as Record<string, unknown>;
    },
    fireBeforeSendHeaders(details: Record<string, unknown>) {
      const cb = vi.fn();
      beforeSendHeadersFn!(details, cb);
      return cb.mock.calls[0]?.[0] as Record<string, unknown>;
    },
  };

  return ses;
}

afterEach(() => {
  configureHostResolverMock.mockClear();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 1 Deep Audit: Kill Switch, Leak Guards, WebRTC & Session Boundaries", () => {
  it("blocks UNC/SMB file:// IP+NTLM leaks, view-source wrappers, whitespace/control smuggling, SSRF, and metadata endpoints", () => {
    // Blocked vectors
    const mustBlock: Array<[string, string?]> = [
      ["https://example.com/"],
      ["http://example.com/"],
      ["http://169.254.169.254/latest/meta-data/"],
      ["http://[::1]:8080/local-api"],
      ["http://[::ffff:127.0.0.1]/admin"],
      ["ws://realtime.tracker.test/ws"],
      ["wss://realtime.tracker.test/ws"],
      ["ftp://files.example.com/archive.zip"],
      // Windows UNC / SMB exfiltration bypassing HTTP proxies
      ["file://198.51.100.44/share/pixel.png"],
      ["file://attacker.evil/c$/secret"],
      ["file:////10.0.0.5/public"],
      // Local file:// triggered from remote web page origin
      ["file:///C:/Windows/win.ini", "https://attacker.test/"],
      ["file:///C:/Users/secret.txt", "http://127.0.0.1:8080/"],
      // Wrapped view-source smuggling
      ["view-source:https://example.com/secret"],
      ["view-source:view-source:http://127.0.0.1:9000/metrics"],
      ["view-source:file://attacker.test/share"],
      // Whitespace / control char / malformed smuggling
      [" https://example.com"],
      ["vizzard://settings\n"],
      ["vizzard://newtab\t"],
      ["about:blank\x00"],
      ["javascript:fetch('https://leak.test')"],
      [""],
    ];

    for (const [url, initiator] of mustBlock) {
      expect(isKillSwitchPermittedUrl(url, initiator), `Expected block for ${url}`).toBe(false);
    }

    // Permitted internal browser schemes
    const mustAllow: Array<[string, string?]> = [
      ["vizzard://newtab"],
      ["vizzard://settings"],
      ["devtools://devtools/bundled/inspector.html"],
      ["chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html"],
      ["about:blank"],
      ["data:text/html,<h1>Blocked</h1>"],
      ["blob:https://example.com/a1b2c3d4"],
      ["file:///C:/Users/demo/manual.html"],
      ["view-source:vizzard://settings"],
    ];

    for (const [url, initiator] of mustAllow) {
      expect(isKillSwitchPermittedUrl(url, initiator), `Expected allow for ${url}`).toBe(true);
    }
  });

  it("cannot be bypassed by Adblock being disabled, mainFrame navigations, or site allowlists", () => {
    const dir = makeTempDir();
    const adblock = new AdblockEngine({
      enabled: false,
      initialBlockedTotal: 0,
      exceptedSites: ["example.com"],
      dataDir: dir,
      deferHeavyLoad: true,
      onChanged: vi.fn(),
    });
    const ks = new KillSwitchRegistry();
    ks.registerShellWebContents(10);
    adblock.setKillSwitchGuard((s, d) => ks.shouldBlockRequest(s, d));

    const ses = makeFakeSession();
    adblock.attachToSession(ses as unknown as Session, 10);

    const onBlocked = vi.fn();
    ks.setEngaged(ses as unknown as Session, true, onBlocked);

    // Must block even when resourceType === "mainFrame" and domain is in adblock exceptedSites
    expect(
      ses.fireBeforeRequest({
        webContentsId: 55,
        url: "https://example.com/login",
        resourceType: "mainFrame",
      }),
    ).toEqual({ cancel: true });

    expect(
      ses.fireBeforeRequest({
        webContentsId: 55,
        url: "file://198.51.100.99/leak.png",
        resourceType: "image",
      }),
    ).toEqual({ cancel: true });

    expect(ks.getBlockedCount(ses as unknown as Session)).toBe(2);
    expect(ks.getLastBlockedUrl(ses as unknown as Session)).toBe("file://198.51.100.99/leak.png");
    expect(onBlocked).toHaveBeenCalledTimes(2);

    // Shell chrome UI stays exempt
    expect(
      ses.fireBeforeRequest({
        webContentsId: 10,
        url: "https://icons.test/favicon.png",
        resourceType: "image",
      }),
    ).toEqual({ cancel: false });

    // Disarming resets counters cleanly
    ks.setEngaged(ses as unknown as Session, false);
    expect(ks.getBlockedCount(ses as unknown as Session)).toBe(0);
    expect(ks.getLastBlockedUrl(ses as unknown as Session)).toBeUndefined();
    expect(
      ses.fireBeforeRequest({
        webContentsId: 55,
        url: "https://example.com/login",
        resourceType: "mainFrame",
      }),
    ).toEqual({ cancel: false });
  });

  it("enforces session-scoped LoopbackProxyAuthRegistry & rejects external/cross-workspace credential challenges", () => {
    const auth = new LoopbackProxyAuthRegistry();
    const sesA = { id: "ws-a" } as unknown as Session;
    const sesB = { id: "ws-b" } as unknown as Session;

    expect(() => auth.register({ port: 80, username: "u", password: "p" })).toThrow();
    expect(() => auth.register({ port: 70000, username: "u", password: "p" })).toThrow();
    expect(() => auth.register({ port: NaN, username: "u", password: "p" })).toThrow();

    auth.register({ port: 51234, username: "vz_a", password: "pw_a", session: sesA });

    // Authorized loopback hosts on matching session succeed
    for (const host of ["127.0.0.1", "localhost", "LOCALHOST", "::1", "[::1]"]) {
      const cb = vi.fn();
      const ev = { preventDefault: vi.fn() } as unknown as ElectronEvent;
      expect(
        auth.handleAppLogin(ev, { isProxy: true, host, port: 51234 }, cb, sesA),
      ).toBe(true);
      expect(ev.preventDefault).toHaveBeenCalledTimes(1);
      expect(cb).toHaveBeenCalledWith("vz_a", "pw_a");
    }

    // Cross-workspace session, wrong ports, HTTP 401 non-proxy, and non-loopback hosts MUST FAIL
    const deniedCases: Array<{ challenge: { isProxy?: boolean; host?: string; port?: number }; caller?: Session }> = [
      { challenge: { isProxy: true, host: "127.0.0.1", port: 51234 }, caller: sesB },
      { challenge: { isProxy: true, host: "127.0.0.2", port: 51234 }, caller: sesA },
      { challenge: { isProxy: true, host: "0.0.0.0", port: 51234 }, caller: sesA },
      { challenge: { isProxy: true, host: "127.0.0.1.attacker.com", port: 51234 }, caller: sesA },
      { challenge: { isProxy: true, host: "evil.proxy", port: 51234 }, caller: sesA },
      { challenge: { isProxy: false, host: "127.0.0.1", port: 51234 }, caller: sesA },
      { challenge: { isProxy: true, host: "127.0.0.1", port: 51235 }, caller: sesA },
    ];
    for (const { challenge, caller } of deniedCases) {
      const cb = vi.fn();
      const ev = { preventDefault: vi.fn() } as unknown as ElectronEvent;
      expect(auth.handleAppLogin(ev, challenge, cb, caller)).toBe(false);
      expect(ev.preventDefault).not.toHaveBeenCalled();
      expect(cb).not.toHaveBeenCalled();
    }

    auth.unregister(51234);
    expect(auth.resolveCredentials({ isProxy: true, host: "127.0.0.1", port: 51234 }, sesA)).toBeNull();
  });

  it("enforces strict WebRTC policy across main tabs, Incognito, manual proxies, and nested popup chains", () => {
    // Truth table for shouldUseStrictWebRtc
    expect(shouldUseStrictWebRtc(INCOGNITO_WORKSPACE_ID, { proxyMode: "direct", dohPreset: "system", vpnMode: "off", vpnWebRtcStrict: false })).toBe(true);
    expect(shouldUseStrictWebRtc("ws-1", { proxyMode: "direct", dohPreset: "system", vpnMode: "warp" })).toBe(true);
    expect(shouldUseStrictWebRtc("ws-1", { proxyMode: "direct", dohPreset: "system", vpnMode: "tor", vpnWebRtcStrict: false })).toBe(false);
    expect(shouldUseStrictWebRtc("ws-1", { proxyMode: "manual", dohPreset: "system", vpnWebRtcStrict: true })).toBe(true);
    expect(shouldUseStrictWebRtc("ws-1", { proxyMode: "direct", dohPreset: "system", vpnMode: "off" })).toBe(false);

    // Safe handling of null / destroyed WebContents
    expect(() => enforceWebRtcPrivacyPolicy(null, true)).not.toThrow();
    const destroyedWc = { isDestroyed: () => true, setWebRTCIPHandlingPolicy: vi.fn() };
    enforceWebRtcPrivacyPolicy(destroyedWc, true);
    expect(destroyedWc.setWebRTCIPHandlingPolicy).not.toHaveBeenCalled();

    // Nested popup chain inherits WebRTC restriction + UA cleanup + tracking registration
    const childListeners = new Map<string, (...args: unknown[]) => void>();
    const grandchildListeners = new Map<string, (...args: unknown[]) => void>();

    const makeFakeWin = (listeners: Map<string, (...args: unknown[]) => void>) =>
      ({
        isDestroyed: () => false,
        setMenuBarVisibility: vi.fn(),
        webContents: {
          isDestroyed: () => false,
          setUserAgent: vi.fn(),
          setWebRTCIPHandlingPolicy: vi.fn(),
          setWindowOpenHandler: vi.fn(),
          on: (evt: string, fn: (...args: unknown[]) => void) => {
            listeners.set(evt, fn);
          },
        },
      }) as unknown as BrowserWindow;

    const tracked: WebContents[] = [];
    const childWin = makeFakeWin(childListeners);
    const grandchildWin = makeFakeWin(grandchildListeners);

    attachPopupWindowHandlers(childWin, {
      userAgent: "Mozilla/5.0 Chrome/134.0.0.0",
      webrtcStrict: true,
      onTrackPopupWebContents: (wc) => tracked.push(wc),
      onOpenInTab: vi.fn(),
    });

    expect(
      (childWin.webContents as unknown as { setWebRTCIPHandlingPolicy: ReturnType<typeof vi.fn> }).setWebRTCIPHandlingPolicy,
    ).toHaveBeenCalledWith("disable_non_proxied_udp");
    expect(tracked).toHaveLength(1);

    // Fire nested did-create-window inside popup
    childListeners.get("did-create-window")?.(grandchildWin);
    expect(
      (grandchildWin.webContents as unknown as { setWebRTCIPHandlingPolicy: ReturnType<typeof vi.fn> }).setWebRTCIPHandlingPolicy,
    ).toHaveBeenCalledWith("disable_non_proxied_udp");
    expect(tracked).toHaveLength(2);
  });

  it("flushes active connections + DNS resolver cache, prevents background DoH leaks across workspaces, and validates proxy ports", async () => {
    const ses = makeFakeSession();
    await flushSessionNetworkState(ses as unknown as Session, { clearAuthCache: true });
    expect(ses.closeAllConnections).toHaveBeenCalledTimes(1);
    expect(ses.clearHostResolverCache).toHaveBeenCalledTimes(1);
    expect(ses.clearAuthCache).toHaveBeenCalledTimes(1);

    // Even if direct DoH is configured on active workspace, any active tunnel elsewhere disables global DoH bypasses
    expect(
      resolveDohHostResolverConfig({ proxyMode: "direct", dohPreset: "cloudflare" }, true),
    ).toEqual({
      enableBuiltInResolver: false,
      secureDnsMode: "off",
      secureDnsServers: [],
    });
    applyGlobalDohConfig({ proxyMode: "direct", dohPreset: "nextdns" }, true);
    expect(configureHostResolverMock).toHaveBeenCalledWith({
      enableBuiltInResolver: false,
      secureDnsMode: "off",
      secureDnsServers: [],
    });

    // Strict proxyBypassRules === "<-loopback>" & strict port checks
    expect(buildTunnelProxyConfig(45000)).toEqual({
      mode: "fixed_servers",
      proxyRules: "socks5://127.0.0.1:45000",
      proxyBypassRules: "<-loopback>",
    });
    for (const badPort of [0, 80, 1023, 65536, 12.5, NaN]) {
      expect(() => buildTunnelProxyConfig(badPort)).toThrow();
    }

    await applyWorkspaceProxy(ses as unknown as Session, { proxyMode: "direct", dohPreset: "system" }, 45000);
    expect(ses.setProxy).toHaveBeenCalledWith({
      mode: "fixed_servers",
      proxyRules: "socks5://127.0.0.1:45000",
      proxyBypassRules: "<-loopback>",
    });
  });

  it("strips high-entropy client hints, trims cross-origin Referers, preserves same-origin Referers, and runs cleanly inside sessionManager hooks", () => {
    const crossOriginOut = applyOnionHeaderHygiene(
      {
        "Accept-Language": "fr-FR,fr;q=0.9",
        "X-Client-Data": "CIa2yQE=",
        "Save-Data": "on",
        "Sec-CH-UA-Platform": '"Windows"',
        "Sec-CH-UA-Platform-Version": '"15.0.0"',
        "Sec-CH-UA-Arch": '"x86"',
        "Sec-CH-UA-Bitness": '"64"',
        "Sec-CH-UA-Model": '""',
        "Sec-CH-UA-Full-Version-List": '"Chromium";v="134.0.0.0"',
        RTT: "50",
        Downlink: "10",
        ECT: "4g",
        "Device-Memory": "8",
        "Viewport-Width": "1920",
        DPR: "2",
        Referer: "https://internal-mail.org/inbox/thread?id=secret-999",
      },
      "tor",
      "https://third-party-cdn.example/pixel.png",
    );

    expect(crossOriginOut).toEqual({
      "Accept-Language": "en-US,en;q=0.9",
      Referer: "https://internal-mail.org/",
      "Sec-GPC": "1",
    });

    // Same-origin Referer is preserved for web compatibility / CSRF checks
    const sameOriginOut = applyOnionHeaderHygiene(
      {
        Referer: "https://internal-mail.org/login?next=/inbox",
      },
      "tor",
      "https://internal-mail.org/api/session",
    );
    expect(sameOriginOut?.Referer).toBe("https://internal-mail.org/login?next=/inbox");

    // Live sessionManager hook wires header hygiene end-to-end
    const dir = makeTempDir();
    const adblock = new AdblockEngine({
      enabled: true,
      initialBlockedTotal: 0,
      exceptedSites: [],
      dataDir: dir,
      deferHeavyLoad: true,
      onChanged: vi.fn(),
    });
    const ses = makeFakeSession();
    ensureSessionHooks(ses as unknown as Session, {
      adblock,
      uiShellWcId: 1,
      normalizeUserAgent: (ua) => ua.replace(/\s*Electron\/[\d.]+/gi, "").trim(),
      getVpnMode: () => "tor",
      onDownload: vi.fn(),
    });

    const hookResult = ses.fireBeforeSendHeaders({
      url: "https://tracker.other.org/script.js",
      requestHeaders: {
        "User-Agent": "Mozilla/5.0 Chrome/134.0.0.0 Electron/35.0.0",
        "X-Client-Data": "leak",
        "Accept-Language": "hi-IN,hi;q=0.8",
        Referer: "https://docs.sensitive.org/private/key?a=1",
      },
    }) as { requestHeaders?: Record<string, string> };

    expect(hookResult.requestHeaders?.["User-Agent"]).toBe("Mozilla/5.0 Chrome/134.0.0.0");
    expect(hookResult.requestHeaders?.["X-Client-Data"]).toBeUndefined();
    expect(hookResult.requestHeaders?.["Accept-Language"]).toBe("en-US,en;q=0.9");
    expect(hookResult.requestHeaders?.Referer).toBe("https://docs.sensitive.org/");
    expect(hookResult.requestHeaders?.["Sec-GPC"]).toBe("1");
  });

  it("normalizes Sec-CH-UA client hints, navigator.userAgentData shim, and identity-provider protections", async () => {
    expect(
      normalizeClientHintsHeader(
        "sec-ch-ua",
        '"Not:A-Brand";v="8", "Chromium";v="156"',
        "156.0.8078.129",
      ),
    ).toBe('"Not:A-Brand";v="8", "Chromium";v="156", "Google Chrome";v="156"');

    expect(
      normalizeClientHintsHeader(
        "sec-ch-ua-full-version-list",
        '"Not:A-Brand";v="8.0.0.0", "Chromium";v="156.0.8078.129"',
        "156.0.8078.129",
      ),
    ).toBe('"Not:A-Brand";v="8.0.0.0", "Chromium";v="156.0.8078.129", "Google Chrome";v="156.0.8078.129"');

    expect(
      normalizeClientHintsHeader(
        "sec-ch-ua",
        '"Chromium";v="134", "Electron";v="35", "Vizzard";v="1.5.4"',
        "134.0.0.0",
      ),
    ).toBe('"Chromium";v="134", "Google Chrome";v="134"');

    expect(isProtectedIdentityHost("https://accounts.google.com/v3/signin/identifier")).toBe(true);
    expect(isProtectedIdentityHost("https://myaccount.google.com/")).toBe(true);
    expect(isProtectedIdentityHost("https://example.com/")).toBe(false);

    class FakeNavigatorUAData {
      get brands() {
        return [
          { brand: "Not:A-Brand", version: "8" },
          { brand: "Chromium", version: "156" },
        ];
      }
      toJSON() {
        return { brands: this.brands, mobile: false, platform: "Windows" };
      }
      async getHighEntropyValues() {
        return {
          brands: this.brands,
          fullVersionList: [
            { brand: "Not:A-Brand", version: "8.0.0.0" },
            { brand: "Chromium", version: "156.0.8078.129" },
          ],
          uaFullVersion: "156.0.8078.129",
        };
      }
    }
    const fakeUad = new FakeNavigatorUAData();
    const sandbox: Record<string, unknown> = {
      NavigatorUAData: FakeNavigatorUAData,
      navigator: {
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/156.0.8078.129 Safari/537.36",
        userAgentData: fakeUad,
      },
    };
    sandbox.window = sandbox;
    vm.runInNewContext(buildChromeUserAgentDataShimScript("156.0.8078.129"), sandbox);

    expect(fakeUad.brands.some((b) => b.brand === "Google Chrome" && b.version === "156")).toBe(true);
    expect(fakeUad.toJSON().brands.some((b) => b.brand === "Google Chrome")).toBe(true);
    const hi = await fakeUad.getHighEntropyValues();
    expect(
      hi.fullVersionList.some((b) => b.brand === "Google Chrome" && b.version === "156.0.8078.129"),
    ).toBe(true);

    const dir = makeTempDir();
    const adblock = new AdblockEngine({
      enabled: true,
      initialBlockedTotal: 0,
      exceptedSites: [],
      dataDir: dir,
      deferHeavyLoad: true,
      onChanged: vi.fn(),
    });
    const ses = makeFakeSession();
    const nativeUa = "Mozilla/5.0 Chrome/156.0.8078.129 Electron/45.6.1 Safari/537.36";
    ensureSessionHooks(ses as unknown as Session, {
      adblock,
      uiShellWcId: 1,
      normalizeUserAgent: (ua) => ua.replace(/\s*Electron\/[\d.]+/gi, "").trim(),
      nativeElectronUserAgent: nativeUa,
      getVpnMode: () => "off",
      onDownload: vi.fn(),
    });

    const chResult = ses.fireBeforeSendHeaders({
      url: "https://example.com/app",
      requestHeaders: {
        "User-Agent": nativeUa,
        "Sec-CH-UA": '"Not:A-Brand";v="8", "Chromium";v="156"',
        "Sec-CH-UA-Full-Version-List": '"Not:A-Brand";v="8.0.0.0", "Chromium";v="156.0.8078.129"',
      },
    }) as { requestHeaders?: Record<string, string> };

    expect(chResult.requestHeaders?.["User-Agent"]).toBe(
      "Mozilla/5.0 Chrome/156.0.8078.129 Safari/537.36",
    );

    expect(isYouTubePlaybackUrl("https://www.youtube.com/watch?v=KkcJKucuGts")).toBe(true);
    expect(isYouTubePlaybackUrl("https://youtu.be/KkcJKucuGts?si=abc")).toBe(true);
    expect(isYouTubePlaybackUrl("https://music.youtube.com/watch?v=abc")).toBe(true);
    expect(isYouTubePlaybackUrl("https://rr2---sn-jjxcgv5qc5oq-qxas.googlevideo.com/videoplayback?sabr=1")).toBe(true);
    expect(isYouTubePlaybackUrl("https://www.youtube-nocookie.com/embed/abc")).toBe(true);
    expect(isYouTubePlaybackUrl("https://i.ytimg.com/vi/abc/hqdefault.jpg")).toBe(true);
    expect(isYouTubePlaybackUrl("https://accounts.youtube.com/ServiceLogin")).toBe(false);
    expect(isYouTubePlaybackUrl("https://accounts.google.com/v3/signin/identifier")).toBe(false);
    expect(isYouTubePlaybackUrl("https://notyoutube.com/watch")).toBe(false);

    const ytResult = ses.fireBeforeSendHeaders({
      url: "https://rr2---sn-jjxcgv5qc5oq-qxas.googlevideo.com/videoplayback?source=youtube&sabr=1",
      referrer: "https://www.youtube.com/watch?v=KkcJKucuGts",
      requestHeaders: {
        "User-Agent": "Mozilla/5.0 Chrome/156.0.8078.129 Safari/537.36",
        "Sec-CH-UA": '"Not:A-Brand";v="8", "Chromium";v="156"',
        "Sec-CH-UA-Full-Version-List": '"Not:A-Brand";v="8.0.0.0", "Chromium";v="156.0.8078.129"',
      },
    }) as { cancel?: boolean; requestHeaders?: Record<string, string> };

    expect(ytResult.requestHeaders?.["User-Agent"]).toBe(nativeUa);
    expect(ytResult.requestHeaders?.["Sec-CH-UA"]).toBe('"Not:A-Brand";v="8", "Chromium";v="156"');
    expect(ytResult.requestHeaders?.["Sec-CH-UA-Full-Version-List"]).toBe(
      '"Not:A-Brand";v="8.0.0.0", "Chromium";v="156.0.8078.129"',
    );

    const ytAuthResult = ses.fireBeforeSendHeaders({
      url: "https://accounts.youtube.com/RotateCookies",
      referrer: "https://www.youtube.com/watch?v=KkcJKucuGts",
      requestHeaders: {
        "User-Agent": nativeUa,
        "Sec-CH-UA": '"Not:A-Brand";v="8", "Chromium";v="156"',
      },
    }) as { requestHeaders?: Record<string, string> };

    expect(ytAuthResult.requestHeaders?.["User-Agent"]).toBe(
      "Mozilla/5.0 Chrome/156.0.8078.129 Safari/537.36",
    );
    expect(ytAuthResult.requestHeaders?.["Sec-CH-UA"]).toBe(
      '"Not:A-Brand";v="8", "Chromium";v="156"',
    );
    expect(chResult.requestHeaders?.["Sec-CH-UA"]).toContain('"Google Chrome";v="156"');
    expect(chResult.requestHeaders?.["Sec-CH-UA-Full-Version-List"]).toContain(
      '"Google Chrome";v="156.0.8078.129"',
    );

    // Auth/OAuth/SSO/Challenge URL detection applies generically across arbitrary OAuth RPs & providers
    expect(isAuthOrIdentityFlowUrl("https://chatgpt.com/auth/login_with?callback_path=%2F&connection=google-oauth2")).toBe(true);
    expect(isAuthOrIdentityFlowUrl("https://auth.openai.com/authorize?client_id=123&redirect_uri=https%3A%2F%2Fchatgpt.com")).toBe(true);
    expect(isAuthOrIdentityFlowUrl("https://alkalimakersuite-pa.clients6.google.com/$rpc/google.internal")).toBe(true);
    expect(isAuthOrIdentityFlowUrl("https://custom-app.example.com/sso/saml?client_id=abc")).toBe(true);
    expect(isAuthOrIdentityFlowUrl("https://doubleclick.net/pagead/ads")).toBe(false);

    // Google Sign-In default mode keeps unpatched Chromium brands matching navigator.userAgentData.brands
    expect(isGoogleAuthSignInUrl("https://accounts.google.com/v3/signin/identifier")).toBe(true);
    expect(isGoogleAuthSignInUrl("https://example.com/")).toBe(false);
    expect(GOOGLE_AUTH_USER_AGENT).toContain("Chrome/");
    expect(
      stripUnbrandedClientHintsHeader(
        "sec-ch-ua",
        '"Not:A-Brand";v="8", "Chromium";v="156", "Electron";v="45"',
      ),
    ).toBe('"Not:A-Brand";v="8", "Chromium";v="156"');
    const googleAuthHeaders = ses.fireBeforeSendHeaders({
      url: "https://accounts.google.com/v3/signin/identifier",
      requestHeaders: {
        "User-Agent": "Mozilla/5.0 Chrome/156.0.8078.129 Electron/45.6.1 Safari/537.36",
        "Sec-CH-UA": '"Not:A-Brand";v="8", "Chromium";v="156", "Electron";v="45"',
        "Sec-CH-UA-Platform": '"Windows"',
      },
    }) as { requestHeaders?: Record<string, string> };

    expect(googleAuthHeaders.requestHeaders?.["User-Agent"]).toBe(
      "Mozilla/5.0 Chrome/156.0.8078.129 Safari/537.36",
    );
    expect(googleAuthHeaders.requestHeaders?.["Sec-CH-UA"]).toBe(
      '"Not:A-Brand";v="8", "Chromium";v="156"',
    );
    expect(googleAuthHeaders.requestHeaders?.["Sec-CH-UA"]).not.toContain("Google Chrome");
    expect(googleAuthHeaders.requestHeaders?.["Sec-CH-UA"]).not.toContain("Electron");
    expect(googleAuthHeaders.requestHeaders?.["Sec-CH-UA-Platform"]).toBe('"Windows"');

    // Optional Firefox UA experiment mode strips all Sec-CH-UA* headers cleanly on Google Sign-In.
    const ffSes = makeFakeSession();
    ensureSessionHooks(ffSes as unknown as Session, {
      adblock,
      uiShellWcId: 1,
      normalizeUserAgent: (ua) => ua.replace(/\s*Electron\/[\d.]+/gi, "").trim(),
      nativeElectronUserAgent: nativeUa,
      getGoogleAuthMode: () => "firefox",
      getVpnMode: () => "off",
      onDownload: vi.fn(),
    });
    const ffAuthHeaders = ffSes.fireBeforeSendHeaders({
      url: "https://accounts.google.com/v3/signin/identifier",
      requestHeaders: {
        "User-Agent": nativeUa,
        "Sec-CH-UA": '"Not:A-Brand";v="8", "Chromium";v="156", "Electron";v="45"',
        "Sec-CH-UA-Platform": '"Windows"',
        "Sec-CH-UA-Mobile": "?0",
      },
    }) as { requestHeaders?: Record<string, string> };
    expect(ffAuthHeaders.requestHeaders?.["User-Agent"]).toBe(getGoogleAuthFirefoxUserAgent());
    expect(ffAuthHeaders.requestHeaders?.["Sec-CH-UA"]).toBeUndefined();
    expect(ffAuthHeaders.requestHeaders?.["Sec-CH-UA-Platform"]).toBeUndefined();
    expect(ffAuthHeaders.requestHeaders?.["Sec-CH-UA-Mobile"]).toBeUndefined();
  });
});
