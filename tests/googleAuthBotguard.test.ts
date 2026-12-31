import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
vi.mock("electron", () => ({
  app: { getPath: () => "", isPackaged: false },
  session: { fromPartition: () => ({}) },
}));
import {
  CHROME_COMPAT_MEMBERS_SCRIPT,
  applyNativeChromeUserAgentMetadata,
  buildNativeChromeUserAgentMetadata,
  clearNativeChromeUserAgentMetadata,
  detectDefaultPlatformVersion,
  ensureSessionHooks,
  isAuthOrIdentityFlowUrl,
  isAuthScopedPermissionAllowed,
  isGoogleAuthCompanionUrl,
  isGoogleAuthSignInUrl,
  isGoogleIdentityOrAuthUrl,
  isNativeChromeUaMetadataApplied,
  reduceChromeUserAgent,
  stripUnbrandedClientHintsHeader,
  type SessionHookOptions,
} from "../electron/main/browser/sessionManager";
import {
  attachPopupWindowHandlers,
  sanitizePopupUserAgent,
} from "../electron/main/browser/popupHelper";
import {
  installWebMcpOnWebContents,
  registerWebMcpOnNewDocument,
} from "../electron/main/browser/webMcp";
import { WITHOUT_PASSKEYS_SCRIPT } from "../electron/main/network/ssrfGuard";

const ROOT = path.resolve(__dirname, "..");

const NEXT_BUTTON_BOTGUARD_URLS = [
  "https://accounts.google.com/v3/signin/identifier?flowName=GlifWebSignIn",
  "https://accounts.google.com/v3/signin/_/AccountsSignInUi/data/batchexecute?rpcids=NHJMOd",
  "https://accounts.google.co.in/v3/signin/identifier",
  "https://accounts.google.co.uk/ServiceLogin",
  "https://accounts.google.de/v3/signin/identifier",
  "https://accounts.youtube.com/accounts/CheckConnection",
  "https://myaccount.google.com/",
  "https://gds.google.com/web/chip",
  "https://ogs.google.com/widget/app",
  "https://apis.google.com/js/api.js",
  "https://waa-pa.clients6.google.com/$rpc/google.internal.waa.v1.Waa/Create",
  "https://jnn-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/GenerateIT",
  "https://play.google.com/log?format=json&hasfast=true&authuser=0",
  "https://www.google.com/js/bg/AbCdEf123456.js",
  "https://www.google.com/recaptcha/api2/anchor?ar=1&k=6Lc",
  "https://www.recaptcha.net/recaptcha/api2/anchor?ar=1&k=6Lc",
  "https://ssl.gstatic.com/accounts/static/_/js/k=gaia.gaiafe_glif",
  "https://www.gstatic.com/_/mss/boq-identity/_/js/k=boq-identity",
  "https://csp.withgoogle.com/csp/boq-identity",
  "https://content.googleapis.com/oauth2/v1/userinfo",
  "https://oauth2.googleapis.com/token",
  "https://identitytoolkit.googleapis.com/v1/accounts:lookup",
  "https://securetoken.googleapis.com/v1/token",
];

function createMockSession(opts?: { userAgent?: string }) {
  let storedUa =
    opts?.userAgent ??
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Electron/45.6.1";
  let beforeSend:
    | ((
        details: { url: string; requestHeaders: Record<string, string | string[]> },
        callback: (res: { cancel?: boolean; requestHeaders?: Record<string, string | string[]> }) => void,
      ) => void)
    | null = null;
  let registeredPreload: { id: string; excludeMatches?: string[]; matches?: string[] } | null = null;

  const session = {
    getUserAgent: () => storedUa,
    setUserAgent: (ua: string) => {
      storedUa = ua;
    },
    registerPreloadScript: (cfg: { id: string; excludeMatches?: string[]; matches?: string[] }) => {
      registeredPreload = cfg;
    },
    webRequest: {
      onBeforeSendHeaders: (fn: typeof beforeSend) => {
        beforeSend = fn;
      },
      onBeforeRequest: () => {},
      onHeadersReceived: () => {},
    },
    setPermissionRequestHandler: () => {},
    setPermissionCheckHandler: () => {},
    setDisplayMediaRequestHandler: () => {},
    on: () => {},
  };

  return {
    session: session as unknown as Electron.Session,
    getRegisteredPreload: () => registeredPreload,
    sendRequest: (url: string, requestHeaders: Record<string, string>) => {
      if (!beforeSend) throw new Error("onBeforeSendHeaders was not registered");
      let result: { cancel?: boolean; requestHeaders?: Record<string, string | string[]> } = {};
      beforeSend({ url, requestHeaders }, (res) => {
        result = res;
      });
      return result.requestHeaders ?? requestHeaders;
    },
  };
}

function makeHookOptions(
  googleAuthMode: "chromium" | "firefox" = "chromium",
): SessionHookOptions {
  return {
    adblock: { attachToSession: () => {} } as unknown as SessionHookOptions["adblock"],
    uiShellWcId: -1,
    normalizeUserAgent: (ua: string) => sanitizePopupUserAgent(ua),
    nativeElectronUserAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Electron/45.6.1",
    getGoogleAuthMode: () => googleAuthMode,
    onDownload: () => {},
  };
}

describe("Google Sign-In / BotGuard Next-button hardening", () => {
  it("classifies BotGuard, attestation, log, and reCAPTCHA companion endpoints accurately without over-matching", () => {
    expect(isGoogleAuthSignInUrl("https://accounts.google.co.in/v3/signin/identifier")).toBe(true);
    expect(isGoogleAuthSignInUrl("https://accounts.youtube.com/accounts/CheckConnection")).toBe(true);
    expect(isGoogleAuthSignInUrl("https://www.google.com/recaptcha/api2/anchor")).toBe(true);
    expect(isGoogleAuthSignInUrl("https://www.recaptcha.net/recaptcha/api2/anchor")).toBe(true);
    expect(isGoogleAuthSignInUrl("https://www.google.com/search?q=test")).toBe(false);

    expect(isGoogleIdentityOrAuthUrl("https://waa-pa.clients6.google.com/$rpc/Waa/Create")).toBe(true);
    expect(isGoogleIdentityOrAuthUrl("https://oauth2.googleapis.com/token")).toBe(true);
    expect(isGoogleIdentityOrAuthUrl("https://gds.google.com/web/chip")).toBe(true);

    expect(isGoogleAuthCompanionUrl("https://jnn-pa.googleapis.com/$rpc/Waa/GenerateIT")).toBe(true);
    expect(isGoogleAuthCompanionUrl("https://waa-pa.clients6.google.com/$rpc/Waa/Create")).toBe(true);
    expect(isGoogleAuthCompanionUrl("https://play.google.com/log?format=json&hasfast=true")).toBe(true);
    expect(isGoogleAuthCompanionUrl("https://www.google.com/js/bg/AbCdEf.js")).toBe(true);
    expect(isGoogleAuthCompanionUrl("https://ssl.gstatic.com/accounts/static/test.js")).toBe(true);
    expect(isGoogleAuthCompanionUrl("https://www.gstatic.com/_/mss/boq-identity/test.js")).toBe(true);
    expect(isGoogleAuthCompanionUrl("https://csp.withgoogle.com/csp/boq-identity")).toBe(true);
    expect(isGoogleAuthCompanionUrl("https://content.googleapis.com/oauth2/v1/userinfo")).toBe(true);

    // Must not falsely match general Google/YouTube/normal web traffic
    expect(isGoogleAuthCompanionUrl("https://www.google.com/search?q=botguard")).toBe(false);
    expect(isGoogleAuthCompanionUrl("https://play.google.com/store/apps")).toBe(false);
    expect(isGoogleAuthCompanionUrl("https://rr1---sn.googlevideo.com/videoplayback")).toBe(false);
    expect(isGoogleAuthCompanionUrl("https://example.com/js/bg/app.js")).toBe(false);
    expect(isAuthOrIdentityFlowUrl("https://example.com/")).toBe(false);
  });

  it("keeps UA and Sec-CH-UA completely consistent (no Electron/, no mid-flow Google Chrome flip) across all Next-button requests", () => {
    const mock = createMockSession();
    ensureSessionHooks(mock.session, makeHookOptions("chromium"));

    const rawUa =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Electron/45.6.1";
    const rawCh = '"Chromium";v="136", "Not.A/Brand";v="99", "Electron";v="45"';
    const rawChFull = '"Chromium";v="136.0.0.0", "Not.A/Brand";v="99.0.0.0", "Electron";v="45.6.1"';
    const expectedCh = stripUnbrandedClientHintsHeader("sec-ch-ua", rawCh);
    const expectedChFull = stripUnbrandedClientHintsHeader("sec-ch-ua-full-version-list", rawChFull);

    for (const url of NEXT_BUTTON_BOTGUARD_URLS) {
      const headers = mock.sendRequest(url, {
        "User-Agent": rawUa,
        "Sec-CH-UA": rawCh,
        "Sec-CH-UA-Full-Version-List": rawChFull,
        Referer: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      });

      expect(String(headers["User-Agent"] || "")).not.toMatch(/Electron|Vizzard/i);
      expect(headers["Sec-CH-UA"]).toBe(expectedCh);
      expect(headers["Sec-CH-UA-Full-Version-List"]).toBe(expectedChFull);
      expect(String(headers["Sec-CH-UA"] || "")).not.toContain("Google Chrome");
      expect(String(headers["Sec-CH-UA-Full-Version-List"] || "")).not.toContain("Google Chrome");
    }

    // Verify YouTube playback keeps native Electron UA and ordinary sites still normalize
    const ytHeaders = mock.sendRequest("https://rr1---sn.googlevideo.com/videoplayback", {
      "User-Agent": sanitizePopupUserAgent(rawUa),
    });
    expect(String(ytHeaders["User-Agent"] || "")).toMatch(/Electron\/45\.6\.1/);

    const normalHeaders = mock.sendRequest("https://example.com/", {
      "User-Agent": rawUa,
      "Sec-CH-UA": rawCh,
    });
    expect(String(normalHeaders["User-Agent"] || "")).not.toMatch(/Electron|Vizzard/i);
    expect(String(normalHeaders["Sec-CH-UA"] || "")).toContain("Google Chrome");
  });

  it("documents the firefox Google Auth mode UA split between accounts.google.com and BotGuard companion hosts", () => {
    const mock = createMockSession();
    ensureSessionHooks(mock.session, makeHookOptions("firefox"));

    const rawUa =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Electron/45.6.1";
    const rawCh = '"Chromium";v="136", "Not.A/Brand";v="99"';

    const mainPage = mock.sendRequest("https://accounts.google.com/v3/signin/identifier", {
      "User-Agent": rawUa,
      "Sec-CH-UA": rawCh,
    });
    expect(String(mainPage["User-Agent"])).toContain("Firefox/");
    expect(mainPage["Sec-CH-UA"]).toBeUndefined();

    // Companion BotGuard endpoints are NOT in isGoogleAuthSignInUrl so they stay Chromium UA
    const bgRpc = mock.sendRequest("https://jnn-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/Create", {
      "User-Agent": rawUa,
      "Sec-CH-UA": rawCh,
    });
    expect(String(bgRpc["User-Agent"])).toContain("Chrome/");
    expect(String(bgRpc["Sec-CH-UA"])).toBe('"Chromium";v="136", "Not.A/Brand";v="99"');
  });

  it("excludes BotGuard, log, static, and reCAPTCHA hosts from session frame preload registration", () => {
    const preloadPath = path.join(ROOT, "electron/preload/webMcpFramePreload.js");
    const createdStub = !fs.existsSync(preloadPath);
    if (createdStub) {
      fs.mkdirSync(path.dirname(preloadPath), { recursive: true });
      fs.writeFileSync(preloadPath, "// test stub\n", "utf8");
    }
    try {
      const mock = createMockSession();
      ensureSessionHooks(mock.session, makeHookOptions("chromium"));
      const reg = mock.getRegisteredPreload();
      expect(reg).not.toBeNull();
      const excludes = reg?.excludeMatches ?? [];
      for (const pattern of [
        "*://accounts.google.com/*",
        "*://accounts.google.co.in/*",
        "*://accounts.youtube.com/*",
        "*://myaccount.google.com/*",
        "*://gds.google.com/*",
        "*://*.clients6.google.com/*",
        "*://jnn-pa.googleapis.com/*",
        "*://play.google.com/log*",
        "*://www.google.com/js/bg/*",
        "*://www.google.com/recaptcha/*",
        "*://www.recaptcha.net/*",
        "*://ssl.gstatic.com/*",
        "*://www.gstatic.com/*",
        "*://csp.withgoogle.com/*",
        "*://content.googleapis.com/*",
        "*://challenges.cloudflare.com/*",
      ]) {
        expect(excludes).toContain(pattern);
      }
    } finally {
      if (createdStub) fs.rmSync(preloadPath, { force: true });
    }
  });

  it("prevents WITHOUT_PASSKEYS_SCRIPT from patching CredentialsContainer/PublicKeyCredential on auth and BotGuard origins", async () => {
    const protectedUrls = [
      "https://accounts.google.com/v3/signin/identifier",
      "https://accounts.google.co.in/v3/signin/identifier",
      "https://waa-pa.clients6.google.com/$rpc/Waa/Create",
      "https://jnn-pa.googleapis.com/$rpc/Waa/GenerateIT",
      "https://www.google.com/js/bg/abc.js",
      "https://www.google.com/recaptcha/api2/anchor",
      "https://www.recaptcha.net/recaptcha/api2/anchor",
      "https://challenges.cloudflare.com/cdn-cgi/challenge-platform",
    ];

    for (const rawUrl of protectedUrls) {
      const parsed = new URL(rawUrl);
      function FakeCredentialsContainer() {}
      const origGet = async () => ({ id: "native-get" });
      const origCreate = async () => ({ id: "native-create" });
      FakeCredentialsContainer.prototype.get = origGet;
      FakeCredentialsContainer.prototype.create = origCreate;
      const fakeWin: Record<string, unknown> = {
        DOMException,
        location: { hostname: parsed.hostname, pathname: parsed.pathname, href: parsed.href },
        CredentialsContainer: FakeCredentialsContainer,
        PublicKeyCredential: {
          isUserVerifyingPlatformAuthenticatorAvailable: async () => true,
          isConditionalMediationAvailable: async () => true,
        },
      };
      fakeWin.window = fakeWin;
      vm.runInNewContext(WITHOUT_PASSKEYS_SCRIPT, fakeWin);
      expect(fakeWin.__vzWithoutPasskeysApplied).toBeUndefined();
      expect(FakeCredentialsContainer.prototype.get).toBe(origGet);
      expect(FakeCredentialsContainer.prototype.create).toBe(origCreate);
      expect(
        await (
          fakeWin.PublicKeyCredential as { isUserVerifyingPlatformAuthenticatorAvailable: () => Promise<boolean> }
        ).isUserVerifyingPlatformAuthenticatorAvailable(),
      ).toBe(true);
    }

    // Normal site should still be suppressed in agent mode
    function NormalCredentialsContainer() {}
    NormalCredentialsContainer.prototype.get = async () => ({ id: "real" });
    const normalWin: Record<string, unknown> = {
      DOMException,
      location: { hostname: "example.com", pathname: "/", href: "https://example.com/" },
      CredentialsContainer: NormalCredentialsContainer,
      PublicKeyCredential: {
        isUserVerifyingPlatformAuthenticatorAvailable: async () => true,
      },
    };
    normalWin.window = normalWin;
    vm.runInNewContext(WITHOUT_PASSKEYS_SCRIPT, normalWin);
    expect(normalWin.__vzWithoutPasskeysApplied).toBe(true);
  });

  it("skips WebMCP main-world bridge injection on Google Auth, BotGuard, and reCAPTCHA frames", async () => {
    const authExec = vi.fn(async () => true);
    const authWc = {
      isDestroyed: () => false,
      getURL: () => "https://accounts.google.com/v3/signin/identifier",
      mainFrame: {
        url: "https://accounts.google.com/v3/signin/identifier",
        executeJavaScript: authExec,
        framesInSubtree: [
          { url: "https://accounts.google.com/v3/signin/identifier", executeJavaScript: authExec },
          { url: "https://www.google.com/js/bg/abc.js", executeJavaScript: authExec },
          { url: "https://www.google.com/recaptcha/api2/anchor", executeJavaScript: authExec },
          { url: "about:blank", executeJavaScript: authExec },
        ],
      },
    } as unknown as Electron.WebContents;

    await installWebMcpOnWebContents(authWc);
    expect(authExec).not.toHaveBeenCalled();

    const cdpSend = vi.fn(async () => ({}));
    await registerWebMcpOnNewDocument(authWc, cdpSend);
    expect(cdpSend).not.toHaveBeenCalled();

    // Mixed page: skips embedded BotGuard/reCAPTCHA subframes while still injecting normal frames
    const normalExec = vi.fn(async () => true);
    const recaptchaExec = vi.fn(async () => true);
    const bgExec = vi.fn(async () => true);
    const mixedWc = {
      isDestroyed: () => false,
      getURL: () => "https://example.com/",
      mainFrame: {
        url: "https://example.com/",
        executeJavaScript: normalExec,
        framesInSubtree: [
          { url: "https://example.com/", executeJavaScript: normalExec },
          { url: "https://www.google.com/recaptcha/api2/anchor", executeJavaScript: recaptchaExec },
          { url: "https://www.google.com/js/bg/abc.js", executeJavaScript: bgExec },
        ],
      },
    } as unknown as Electron.WebContents;

    await installWebMcpOnWebContents(mixedWc);
    expect(normalExec).toHaveBeenCalledTimes(1);
    expect(recaptchaExec).not.toHaveBeenCalled();
    expect(bgExec).not.toHaveBeenCalled();
  });

  it("sanitizes Electron UA and strips preload on about:blank -> accounts.google.com popups and redirects", () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    let ua =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36 Electron/45.6.1";
    let openHandler:
      | ((details: { url: string; features?: string; disposition?: string }) => {
          action: string;
          overrideBrowserWindowOptions?: { webPreferences?: { preload?: string } };
        })
      | null = null;

    const childWindow = {
      isDestroyed: () => false,
      setMenuBarVisibility: () => {},
      webContents: {
        isDestroyed: () => false,
        getUserAgent: () => ua,
        setUserAgent: (next: string) => {
          ua = next;
        },
        on: (ev: string, fn: (...args: unknown[]) => void) => {
          const list = listeners.get(ev) ?? [];
          list.push(fn);
          listeners.set(ev, list);
        },
        setWindowOpenHandler: (fn: typeof openHandler) => {
          openHandler = fn;
        },
      },
    } as unknown as Electron.BrowserWindow;

    attachPopupWindowHandlers(childWindow, {
      initialUrl: "about:blank",
      userAgent: ua,
      preload: "/tmp/tabPreload.js",
      onOpenInTab: () => {},
    });

    expect(ua).not.toMatch(/Electron|Vizzard/i);

    // Re-poison UA externally and trigger redirect into accounts.google.co.in
    ua = "Chrome/136.0.0.0 Electron/45.6.1";
    for (const fn of listeners.get("will-redirect") ?? []) {
      fn({}, "https://accounts.google.co.in/v3/signin/identifier", false, true);
    }
    expect(ua).not.toMatch(/Electron|Vizzard/i);

    // Nested popup to Google Auth must not receive preload
    const nestedAuth = openHandler!({
      url: "https://accounts.google.com/o/oauth2/v2/auth",
      features: "popup=1,width=500,height=600",
    });
    expect(nestedAuth.action).toBe("allow");
    expect(nestedAuth.overrideBrowserWindowOptions?.webPreferences?.preload).toBeUndefined();
  });

  it("keeps compat-rules.txt allowlist and preload files aligned for BotGuard companion endpoints", () => {
    const compat = fs.readFileSync(path.join(ROOT, "assets/compat-rules.txt"), "utf8");
    for (const rule of [
      "@@||accounts.google.com^",
      "@@||accounts.google.co.in^",
      "@@||waa-pa.clients6.google.com^",
      "@@||jnn-pa.googleapis.com^",
      "@@||play.google.com/log",
      "@@||www.google.com/js/bg/",
      "@@||www.google.com/recaptcha/",
      "@@||www.recaptcha.net^",
      "@@||ssl.gstatic.com^",
      "@@||www.gstatic.com^",
      "@@||csp.withgoogle.com^",
      "@@||content.googleapis.com^",
    ]) {
      expect(compat).toContain(rule);
    }

    const tabPreloadSrc = fs.readFileSync(path.join(ROOT, "electron/preload/tabPreload.ts"), "utf8");
    const framePreloadSrc = fs.readFileSync(
      path.join(ROOT, "electron/preload/webMcpFramePreload.ts"),
      "utf8",
    );
    const adblockSrc = fs.readFileSync(
      path.join(ROOT, "electron/main/browser/adblockEngine.ts"),
      "utf8",
    );

    for (const src of [tabPreloadSrc, framePreloadSrc]) {
      expect(src).toContain("jnn-pa.googleapis.com");
      expect(src).toContain("ssl.gstatic.com");
      expect(src).toContain("www.gstatic.com");
      expect(src).toContain("play.google.com");
      expect(src).toContain("js\\/bg");
    }

    // No duplicate play.google.com/log rule in BUNDLED_ABP_RULES
    const playLogMatches = adblockSrc.match(/@@\|\|play\.google\.com\/log/g) ?? [];
    expect(playLogMatches).toHaveLength(1);
    expect(adblockSrc).toContain("@@||www.google.com/js/bg/");
    expect(adblockSrc).toContain("isGoogleAuthCompanionUrl(requestUrl)");
  });

  it("ensures preloads never invoke sync IPC or executeJavaScript on BotGuard companion origins", () => {
    const req = createRequire(import.meta.url);
    const esbuild = req("esbuild") as typeof import("esbuild");
    const checkPreload = (relPath: string, url: string, expectedSyncCalls: number) => {
      const parsed = new URL(url);
      const src = fs.readFileSync(path.join(ROOT, relPath), "utf8");
      const compiled = esbuild.transformSync(src, { loader: "ts", format: "cjs" }).code;
      const sendSync = vi.fn(() => "/* script */");
      const executeJavaScript = vi.fn(async () => undefined);
      const fakeRequire = (id: string) => {
        if (id === "electron") {
          return {
            ipcRenderer: {
              sendSync,
              send: vi.fn(),
              on: vi.fn(),
              invoke: vi.fn(async () => null),
            },
            webFrame: { executeJavaScript },
          };
        }
        return {};
      };
      const fn = new Function(
        "require",
        "module",
        "exports",
        "window",
        "document",
        "location",
        "process",
        compiled,
      );
      const fakeDoc = {
        readyState: "loading",
        addEventListener: () => {},
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      const fakeWin = {
        addEventListener: () => {},
        removeEventListener: () => {},
        location: parsed,
        document: fakeDoc,
      };
      fn(fakeRequire, { exports: {} }, {}, fakeWin, fakeDoc, parsed, { isMainFrame: true });
      expect(sendSync).toHaveBeenCalledTimes(expectedSyncCalls);
      expect(executeJavaScript).toHaveBeenCalledTimes(expectedSyncCalls);
    };

    for (const url of [
      "https://accounts.google.com/v3/signin/identifier",
      "https://jnn-pa.googleapis.com/$rpc/Waa/GenerateIT",
      "https://play.google.com/log?format=json",
      "https://www.google.com/js/bg/AbCdEf.js",
      "https://www.google.com/recaptcha/api2/anchor",
      "https://ssl.gstatic.com/accounts/ui/logo.png",
      "https://www.gstatic.com/_/mss/boq-identity/test.js",
      "https://csp.withgoogle.com/csp/boq-identity",
      "https://content.googleapis.com/oauth2/v1/userinfo",
    ]) {
      checkPreload("electron/preload/tabPreload.ts", url, 0);
      checkPreload("electron/preload/webMcpFramePreload.ts", url, 0);
    }

    // Normal site must still initialize normally
    checkPreload("electron/preload/tabPreload.ts", "https://example.com/", 2);
    checkPreload("electron/preload/webMcpFramePreload.ts", "https://example.com/", 2);
  });

  it("reduces Chrome minor/build version and strips Electron/Vizzard tokens", () => {
    expect(
      reduceChromeUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.129 Electron/45.6.1 Vizzard/1.5.10 Safari/537.36",
      ),
    ).toBe(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
    );
    expect(detectDefaultPlatformVersion("win32", "10.0.22631")).toBe("15.0.0");
    expect(detectDefaultPlatformVersion("win32", "10.0.26100")).toBe("19.0.0");
    expect(detectDefaultPlatformVersion("win32", "10.0.19045")).toBe("10.0.0");
    expect(detectDefaultPlatformVersion("linux", "6.8.0")).toBe("");
  });

  it("builds consistent native Chrome userAgentMetadata with Google Chrome brand", () => {
    const meta = buildNativeChromeUserAgentMetadata("156.0.8078.129", {
      platform: "win32",
      arch: "x64",
      release: "10.0.22631",
    });
    expect(meta.brands.some((b) => b.brand === "Google Chrome" && b.version === "156")).toBe(true);
    expect(meta.brands.some((b) => b.brand === "Chromium" && b.version === "156")).toBe(true);
    expect(meta.fullVersionList.some((b) => b.brand === "Google Chrome" && b.version === "156.0.8078.129")).toBe(true);
    expect(meta.platform).toBe("Windows");
    expect(meta.platformVersion).toBe("15.0.0");
    expect(meta.architecture).toBe("x86");
    expect(meta.bitness).toBe("64");
    expect(meta.mobile).toBe(false);
    expect(meta.formFactors).toEqual(["Desktop"]);
  });

  it("applies native CDP Emulation.setUserAgentOverride without Runtime.enable and skips YouTube/vizzard://", async () => {
    let attached = false;
    const attach = vi.fn(() => {
      attached = true;
    });
    const sendCommand = vi.fn(async () => ({}));
    const once = vi.fn();
    const wc = {
      isDestroyed: () => false,
      getURL: () => "https://accounts.google.com/v3/signin/identifier",
      getUserAgent: () =>
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.129 Electron/45.6.1 Safari/537.36",
      debugger: {
        isAttached: () => attached,
        attach,
        sendCommand,
        once,
      },
    } as unknown as Electron.WebContents;

    // Skips internal and YouTube playback URLs
    expect(await applyNativeChromeUserAgentMetadata(wc, undefined, "vizzard://home")).toBe(false);
    expect(await applyNativeChromeUserAgentMetadata(wc, undefined, "https://www.youtube.com/watch?v=abc")).toBe(false);
    expect(attach).not.toHaveBeenCalled();

    // Applies cleanly on Google Sign-In
    expect(await applyNativeChromeUserAgentMetadata(wc, undefined, "https://accounts.google.com/v3/signin/identifier")).toBe(true);
    expect(attach).toHaveBeenCalledWith("1.3");
    expect(sendCommand).toHaveBeenCalledWith(
      "Emulation.setUserAgentOverride",
      expect.objectContaining({
        userAgent: expect.stringContaining("Chrome/156.0.0.0"),
        userAgentMetadata: expect.objectContaining({
          brands: expect.arrayContaining([expect.objectContaining({ brand: "Google Chrome" })]),
        }),
      }),
    );
    expect(isNativeChromeUaMetadataApplied(wc)).toBe(true);

    // Clears override cleanly when switching back to YouTube playback
    await clearNativeChromeUserAgentMetadata(wc, "Mozilla/5.0 Electron/45.6.1");
    expect(isNativeChromeUaMetadataApplied(wc)).toBe(false);
    expect(sendCommand).toHaveBeenLastCalledWith("Emulation.setUserAgentOverride", {
      userAgent: "Mozilla/5.0 Electron/45.6.1",
    });
  });

  it("propagates native userAgentMetadata to workers via Target.setAutoAttach and injects matching Sec-CH-UA on HTTPS", async () => {
    const messageListeners: Array<(...args: unknown[]) => void> = [];
    const commands: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
    let attached = false;
    const wc = {
      id: 987654,
      isDestroyed: () => false,
      getURL: () => "https://accounts.google.com/v3/signin/identifier",
      getUserAgent: () =>
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.129 Electron/45.6.1 Safari/537.36",
      once: vi.fn(),
      on: vi.fn(),
      debugger: {
        isAttached: () => attached,
        attach: () => {
          attached = true;
        },
        on: (ev: string, fn: (...args: unknown[]) => void) => {
          if (ev === "message") messageListeners.push(fn);
        },
        once: vi.fn(),
        sendCommand: vi.fn(async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
          commands.push({ method, params, sessionId });
          if (method === "Target.getTargetInfo") {
            return { targetInfo: { browserContextId: "ctx-1" } };
          }
          return {};
        }),
      },
    } as unknown as Electron.WebContents;

    expect(await applyNativeChromeUserAgentMetadata(wc, undefined, "https://accounts.google.com/v3/signin/identifier")).toBe(true);
    expect(commands.some((c) => c.method === "Target.setAutoAttach" && c.params?.waitForDebuggerOnStart === false)).toBe(true);
    expect(commands.some((c) => c.method === "Target.setDiscoverTargets")).toBe(true);
    expect(
      commands.some(
        (c) =>
          c.method === "Page.addScriptToEvaluateOnNewDocument" &&
          String(c.params?.source || "").includes("loadTimes") &&
          String(c.params?.source || "").includes("csi"),
      ),
    ).toBe(true);

    // Simulate a Web Worker attaching in the same browserContextId
    for (const listener of messageListeners) {
      listener({}, "Target.attachedToTarget", {
        sessionId: "worker-sess-1",
        targetInfo: { targetId: "w-1", type: "worker", browserContextId: "ctx-1" },
      });
      // OOPIF iframe must never be blocked or mutated here (managed by cdpSession.ts)
      listener({}, "Target.attachedToTarget", {
        sessionId: "iframe-sess-1",
        targetInfo: { targetId: "f-1", type: "iframe", browserContextId: "ctx-1" },
      });
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(
      commands.some(
        (c) =>
          c.method === "Emulation.setUserAgentOverride" &&
          c.sessionId === "worker-sess-1",
      ),
    ).toBe(true);
    expect(commands.some((c) => c.sessionId === "iframe-sess-1")).toBe(false);

    // onBeforeSendHeaders must inject matching Sec-CH-UA with Google Chrome for this wc.id
    let handler:
      | ((
          details: { url: string; webContentsId?: number; requestHeaders: Record<string, string> },
          cb: (res: { requestHeaders?: Record<string, string> }) => void,
        ) => void)
      | null = null;
    const ses = {
      webRequest: {
        onBeforeSendHeaders: (fn: typeof handler) => {
          handler = fn;
        },
        onBeforeRequest: vi.fn(),
        onHeadersReceived: vi.fn(),
      },
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setDisplayMediaRequestHandler: vi.fn(),
      on: vi.fn(),
    } as unknown as Electron.Session;
    ensureSessionHooks(ses, makeHookOptions("chromium"));

    let outHeaders: Record<string, string> = {};
    handler!(
      {
        url: "https://accounts.google.com/v3/signin/identifier",
        webContentsId: 987654,
        requestHeaders: {
          "User-Agent": "Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36",
        },
      },
      (res) => {
        outHeaders = res.requestHeaders ?? {};
      },
    );
    expect(String(outHeaders["sec-ch-ua"] || "")).toContain("Google Chrome");
    expect(outHeaders["sec-ch-ua-mobile"]).toBe("?0");
    expect(outHeaders["sec-ch-ua-platform"]).toMatch(/^"(?:Windows|macOS|Linux|Unknown)"$/);

    await clearNativeChromeUserAgentMetadata(wc, "Mozilla/5.0 Electron/45.6.1");
    expect(
      commands.some(
        (c) =>
          c.method === "Emulation.setUserAgentOverride" &&
          c.sessionId === "worker-sess-1" &&
          c.params?.userAgent === "Mozilla/5.0 Electron/45.6.1",
      ),
    ).toBe(true);
  });

  it("allows storage-access & FedCM permissions strictly on auth/identity origins and covers GSI/ccTLDs", () => {
    expect(isAuthScopedPermissionAllowed("storage-access", "https://accounts.google.com/v3/signin")).toBe(true);
    expect(isAuthScopedPermissionAllowed("top-level-storage-access", "https://accounts.youtube.com")).toBe(true);
    expect(isAuthScopedPermissionAllowed("identity-credentials-get", "https://www.google.com/gsi/client")).toBe(true);
    // Must never widen permissions on unrelated origins or non-auth permissions
    expect(isAuthScopedPermissionAllowed("storage-access", "https://evil.example.com")).toBe(false);
    expect(isAuthScopedPermissionAllowed("geolocation", "https://accounts.google.com")).toBe(false);
    expect(isAuthScopedPermissionAllowed("clipboard-read", "https://accounts.google.com")).toBe(false);

    // Expanded Google auth companion endpoints
    expect(isGoogleAuthCompanionUrl("https://www.google.com/gsi/client")).toBe(true);
    expect(isGoogleAuthCompanionUrl("https://signaler-pa.clients6.google.com/$rpc/test")).toBe(true);
    expect(isGoogleAuthCompanionUrl("https://people-pa.clients6.google.com/$rpc/test")).toBe(true);
    expect(isGoogleAuthCompanionUrl("https://identity.googleapis.com/v1/projects")).toBe(true);
    expect(isGoogleAuthCompanionUrl("https://iamcredentials.googleapis.com/v1/projects")).toBe(true);

    // Ensure unreduced Chrome UA header gets normalized when native Chrome metadata is active
    const mock = createMockSession();
    ensureSessionHooks(mock.session, makeHookOptions("chromium"));
    const wcId = 777111;
    const wc = {
      id: wcId,
      isDestroyed: () => false,
      getURL: () => "https://accounts.google.com/",
      getUserAgent: () => "Mozilla/5.0 Chrome/156.0.8078.129 Electron/45.6.1 Safari/537.36",
      once: vi.fn(),
      debugger: {
        isAttached: () => true,
        attach: vi.fn(),
        sendCommand: vi.fn(async () => ({})),
      },
    } as unknown as Electron.WebContents;
    return applyNativeChromeUserAgentMetadata(wc, undefined, "https://accounts.google.com/").then(async () => {
      let outHeaders: Record<string, string> = {};
      mock.sendRequest("https://accounts.google.com/v3/signin/identifier", {
        "User-Agent": "Mozilla/5.0 Chrome/156.0.8078.129 Safari/537.36",
        "Sec-CH-UA": '"Not:A-Brand";v="8", "Chromium";v="156"',
      });
      // Also verify directly with webContentsId matching wcId
      let capturedHandler:
        | ((
            details: { url: string; webContentsId?: number; requestHeaders: Record<string, string> },
            cb: (res: { requestHeaders?: Record<string, string> }) => void,
          ) => void)
        | null = null;
      const ses2 = {
        webRequest: {
          onBeforeSendHeaders: (fn: typeof capturedHandler) => {
            capturedHandler = fn;
          },
          onBeforeRequest: vi.fn(),
          onHeadersReceived: vi.fn(),
        },
        setPermissionRequestHandler: vi.fn(),
        setPermissionCheckHandler: vi.fn(),
        setDisplayMediaRequestHandler: vi.fn(),
        on: vi.fn(),
      } as unknown as Electron.Session;
      ensureSessionHooks(ses2, makeHookOptions("chromium"));
      capturedHandler!(
        {
          url: "https://accounts.google.com/v3/signin/identifier",
          webContentsId: wcId,
          requestHeaders: {
            "User-Agent": "Mozilla/5.0 Chrome/156.0.8078.129 Safari/537.36",
          },
        },
        (res) => {
          outHeaders = res.requestHeaders ?? {};
        },
      );
      expect(outHeaders["User-Agent"]).toBe("Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36");
      expect(String(outHeaders["sec-ch-ua"] || "")).toContain("Google Chrome");
      await clearNativeChromeUserAgentMetadata(wc, "");
    });
  });

  it("attaches zero preload event listeners on Google Auth origins", () => {
    const req = createRequire(import.meta.url);
    const esbuild = req("esbuild") as typeof import("esbuild");
    const src = fs.readFileSync(path.join(ROOT, "electron/preload/tabPreload.ts"), "utf8");
    const compiled = esbuild.transformSync(src, { loader: "ts", format: "cjs" }).code;
    const addEventListener = vi.fn();
    const parsed = new URL("https://accounts.google.com/v3/signin/identifier");
    const fn = new Function(
      "require",
      "module",
      "exports",
      "window",
      "document",
      "location",
      "process",
      compiled,
    );
    const fakeRequire = (id: string) =>
      id === "electron"
        ? {
            ipcRenderer: { sendSync: vi.fn(() => ""), send: vi.fn(), on: vi.fn(), invoke: vi.fn() },
            webFrame: { executeJavaScript: vi.fn() },
          }
        : {};
    const fakeDoc = { readyState: "loading", addEventListener, querySelector: () => null, querySelectorAll: () => [] };
    const fakeWin = { addEventListener, removeEventListener: vi.fn(), location: parsed, document: fakeDoc };
    fn(fakeRequire, { exports: {} }, {}, fakeWin, fakeDoc, parsed, { isMainFrame: true });
    expect(addEventListener).not.toHaveBeenCalled();
  });

  it("installs standard window.chrome.{loadTimes,csi,app} members idempotently without touching NavigatorUAData", () => {
    expect(CHROME_COMPAT_MEMBERS_SCRIPT).not.toContain("NavigatorUAData");
    expect(CHROME_COMPAT_MEMBERS_SCRIPT).not.toContain("vizzard");
    const win: Record<string, unknown> = {
      chrome: {},
      document: { getElementsByTagName: () => [] },
      performance: {
        timeOrigin: 1700000000000,
        now: () => 42.5,
        getEntriesByType: () => [{ nextHopProtocol: "h2", responseStart: 10, responseEnd: 20, domContentLoadedEventEnd: 30, loadEventEnd: 40 }],
      },
      addEventListener: () => {},
    };
    const sandbox = { window: win, document: win.document, MutationObserver: undefined };
    vm.runInNewContext(CHROME_COMPAT_MEMBERS_SCRIPT, sandbox);
    const chromeObj = win.chrome as {
      loadTimes: () => Record<string, unknown>;
      csi: () => Record<string, unknown>;
      app: { isInstalled: boolean; getIsInstalled: () => boolean; runningState: () => string };
    };
    expect(chromeObj.loadTimes().wasFetchedViaSpdy).toBe(true);
    expect(chromeObj.loadTimes().connectionInfo).toBe("h2");
    expect(chromeObj.csi().tran).toBe(15);
    expect(chromeObj.app.isInstalled).toBe(false);
    expect(chromeObj.app.getIsInstalled()).toBe(false);
    expect(chromeObj.app.runningState()).toBe("cannot_run");
    const prevLoadTimes = chromeObj.loadTimes;
    vm.runInNewContext(CHROME_COMPAT_MEMBERS_SCRIPT, sandbox);
    expect(chromeObj.loadTimes).toBe(prevLoadTimes);
  });
});
