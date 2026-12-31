import fs from "node:fs";
import path from "node:path";
import type { BrowserWindow, BrowserWindowConstructorOptions, HandlerDetails, Session, WebContents } from "electron";
import { enforceWebRtcPrivacyPolicy } from "../network/leakGuard";
import {
  applyNativeChromeUserAgentMetadata,
  clearNativeChromeUserAgentMetadata,
  getGoogleAuthUserAgentMode,
  isAuthOrIdentityFlowUrl,
  isGoogleAuthCompanionUrl,
  isGoogleAuthSignInUrl,
  isYouTubePlaybackUrl,
  reduceChromeUserAgent,
} from "./sessionManager";

function resolveAppIconPath(): string | undefined {
  const candidate = path.resolve(__dirname, "../../../assets/vizzard.ico");
  return fs.existsSync(candidate) ? candidate : undefined;
}

const AUTH_OR_PAYMENT_URL_RE =
  /\/(login|signin|sign-in|auth|oauth|oauth2|sso|accounts|connect|authorize|checkout|pay|popout)\b/i;
const KNOWN_AUTH_ORIGIN_RE =
  /^https:\/\/(accounts\.(google|youtube|spotify)|myaccount\.google|gds\.google|login\.(microsoftonline|live)|appleid\.apple|github\.com\/login|discord\.com\/(oauth2|popout|login))\b/i;
const POPUP_FEATURE_RE =
  /\b(popup|width|height|left|top|menubar|toolbar|location|status|scrollbars|resizable)\b/i;

export function isAllowedPopupUrl(rawUrl: string): boolean {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed || /^about:blank([#?].*)?$/i.test(trimmed)) return true;
  return /^https?:\/\//i.test(trimmed);
}

export function classifyWindowOpenRequest(details: {
  url: string;
  features?: string;
  disposition?: string;
}): {
  allowed: boolean;
  openAsPopup: boolean;
  width: number;
  height: number;
} {
  const url = (details.url || "").trim();
  if (!isAllowedPopupUrl(url)) {
    return { allowed: false, openAsPopup: false, width: 540, height: 700 };
  }

  const features = details.features || "";
  const disposition = details.disposition || "";
  const isBlankPortal = !url || /^about:blank([#?].*)?$/i.test(url);
  const isAuthUrl =
    isAuthOrIdentityFlowUrl(url) ||
    AUTH_OR_PAYMENT_URL_RE.test(url) ||
    KNOWN_AUTH_ORIGIN_RE.test(url);
  const hasPopupFeatures = POPUP_FEATURE_RE.test(features);
  const isNewWindow = disposition === "new-window";

  const openAsPopup = isBlankPortal || isAuthUrl || hasPopupFeatures || isNewWindow;

  const wMatch = features.match(/\bwidth\s*=\s*(\d+)/i);
  const hMatch = features.match(/\bheight\s*=\s*(\d+)/i);
  const rawW = wMatch ? Number(wMatch[1]) : isAuthUrl ? 540 : 940;
  const rawH = hMatch ? Number(hMatch[1]) : isAuthUrl ? 720 : 680;

  return {
    allowed: true,
    openAsPopup,
    width: Math.min(1280, Math.max(380, Number.isFinite(rawW) ? rawW : 540)),
    height: Math.min(920, Math.max(420, Number.isFinite(rawH) ? rawH : 700)),
  };
}

export function buildPopupBrowserWindowOptions(opts: {
  width: number;
  height: number;
  session?: Session;
  preload?: string;
}): BrowserWindowConstructorOptions {
  const icon = resolveAppIconPath();
  return {
    width: opts.width,
    height: opts.height,
    minWidth: 340,
    minHeight: 360,
    autoHideMenuBar: true,
    ...(icon ? { icon } : {}),
    backgroundColor: "#14151c",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      ...(opts.preload ? { preload: opts.preload } : {}),
      ...(opts.session ? { session: opts.session } : {}),
    },
  };
}

export function sanitizePopupUserAgent(rawUA: string): string {
  return reduceChromeUserAgent(rawUA);
}

function isBlankOrAuthPopupUrl(rawUrl: string): boolean {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed || /^about:blank([#?].*)?$/i.test(trimmed)) return true;
  return (
    isGoogleAuthSignInUrl(trimmed) ||
    isGoogleAuthCompanionUrl(trimmed) ||
    isAuthOrIdentityFlowUrl(trimmed)
  );
}

export function attachPopupWindowHandlers(
  childWindow: BrowserWindow,
  opts: {
    initialUrl?: string;
    userAgent: string;
    session?: Session;
    preload?: string;
    webrtcStrict?: boolean;
    onTrackPopupWebContents?: (wc: WebContents) => void;
    onOpenInTab: (url: string, background: boolean) => void;
  },
): void {
  if (!childWindow || childWindow.isDestroyed()) return;
  try {
    if (typeof childWindow.setMenuBarVisibility === "function") {
      childWindow.setMenuBarVisibility(false);
    }
    const wc = childWindow.webContents;
    if (!wc || wc.isDestroyed()) return;
    const cleanUa = sanitizePopupUserAgent(opts.userAgent);
    const initialUa = isBlankOrAuthPopupUrl(opts.initialUrl || "") ? cleanUa : (opts.userAgent || cleanUa);
    if (
      initialUa &&
      typeof wc.setUserAgent === "function" &&
      (typeof wc.getUserAgent !== "function" || wc.getUserAgent() !== initialUa)
    ) {
      wc.setUserAgent(initialUa);
    }
    const applyNativePopupMeta = (targetUrl?: string) => {
      const isFirefoxAuth =
        getGoogleAuthUserAgentMode() === "firefox" &&
        Boolean(targetUrl && isGoogleAuthSignInUrl(targetUrl));
      const isYtPlayback = Boolean(
        targetUrl && isYouTubePlaybackUrl(targetUrl) && !isGoogleAuthSignInUrl(targetUrl),
      );
      if (isFirefoxAuth || isYtPlayback) {
        void clearNativeChromeUserAgentMetadata(wc, opts.userAgent);
        return;
      }
      void applyNativeChromeUserAgentMetadata(wc, cleanUa, targetUrl);
    };
    applyNativePopupMeta(opts.initialUrl);
    const syncPopupUa = (navUrl: string) => {
      if (!wc || wc.isDestroyed() || typeof wc.setUserAgent !== "function") return;
      if (isBlankOrAuthPopupUrl(navUrl)) {
        const currentUa = typeof wc.getUserAgent === "function" ? wc.getUserAgent() : cleanUa;
        const targetUa = sanitizePopupUserAgent(cleanUa || currentUa);
        if (targetUa && currentUa !== targetUa) {
          wc.setUserAgent(targetUa);
        }
        applyNativePopupMeta(navUrl);
      } else if (navUrl && isYouTubePlaybackUrl(navUrl)) {
        void clearNativeChromeUserAgentMetadata(wc, opts.userAgent);
      }
    };
    if (typeof wc.on === "function") {
      wc.on("will-navigate", (_ev, navUrl) => syncPopupUa(navUrl));
      wc.on("will-redirect", (_ev, navUrl, _isInPlace, isMainFrame) => {
        if (isMainFrame) syncPopupUa(navUrl);
      });
      wc.on("did-start-navigation", (_ev, navUrl, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) syncPopupUa(navUrl);
      });
    }
    if (typeof opts.webrtcStrict === "boolean") {
      enforceWebRtcPrivacyPolicy(wc, opts.webrtcStrict);
    }
    opts.onTrackPopupWebContents?.(wc);
    wc.setWindowOpenHandler((details: HandlerDetails) => {
      const decision = classifyWindowOpenRequest({
        url: details.url,
        features: details.features,
        disposition: details.disposition,
      });
      if (!decision.allowed) return { action: "deny" };
      if (decision.openAsPopup) {
        const skipPreload = isBlankOrAuthPopupUrl(details.url);
        return {
          action: "allow",
          overrideBrowserWindowOptions: buildPopupBrowserWindowOptions({
            width: decision.width,
            height: decision.height,
            session: opts.session ?? wc.session,
            ...(skipPreload ? {} : { preload: opts.preload }),
          }),
        };
      }
      opts.onOpenInTab(details.url, details.disposition === "background-tab");
      return { action: "deny" };
    });
    wc.on("did-create-window", (nestedChild, details) => {
      const nestedUrl = details?.url || "";
      const nestedAuthOrBlank = isBlankOrAuthPopupUrl(nestedUrl);
      attachPopupWindowHandlers(nestedChild, {
        ...opts,
        initialUrl: nestedUrl,
        userAgent: nestedAuthOrBlank ? cleanUa : opts.userAgent,
        ...(nestedAuthOrBlank ? { preload: undefined } : {}),
      });
    });
  } catch {
    // Guard partially mocked windows in unit tests
  }
}
