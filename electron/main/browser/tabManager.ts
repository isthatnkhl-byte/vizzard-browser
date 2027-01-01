import crypto from "node:crypto";
import path from "node:path";
import { recordLiveTraceEvent } from "../agent/agentTraceTelemetry";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  Menu,
  screen,
  shell,
  WebContentsView,
  type ContextMenuParams,
  type Input,
  type MenuItemConstructorOptions,
  type Session,
  type WebContents,
} from "electron";
import {
  isIncognitoWorkspace,
  resolveCompanionCursorMeta,
  type AgentCursorState,
  type BrowserSettings,
  type CursorCompanionActivity,
  type GroupLayoutPreset,
  type GroupRatios,
  type LayoutViewportRect,
  type NavigationErrorInfo,
  type PageControl,
  type PeekState,
  type PersistedTabGroupRecord,
  type PersistedTabRecord,
  type PwaCandidate,
  type SavedSessionCollection,
  type TabCleanupResult,
  type TabGroupRecord,
  type TabSnapshot,
} from "../../../shared/types";
import {
  DriveController,
  pageAgentMarker,
  resolveEffectiveControlMode,
  samePageControl,
} from "../core/driveStateMachine";
import { TabOperationsGuard } from "../core/tabOperations";

export function shouldDisableBackgroundThrottling(state: {
  visible: boolean;
  inPip: boolean;
  audible: boolean;
  agentControlled: boolean;
  loading: boolean;
}): boolean {
  return state.visible || state.inPip || state.audible || state.agentControlled || state.loading;
}
import {
  applyNativeChromeUserAgentMetadata,
  clearNativeChromeUserAgentMetadata,
  getGoogleAuthFirefoxUserAgent,
  getGoogleAuthUserAgentMode,
  getNativeElectronUserAgent,
  isAuthOrIdentityFlowUrl,
  isGoogleAuthCompanionUrl,
  isGoogleAuthSignInUrl,
  isYouTubePlaybackUrl,
  reduceChromeUserAgent,
} from "./sessionManager";
import { installWebMcpOnWebContents, registerWebMcpOnNewDocument } from "./webMcp";
import { TabListenerService, type TabListener } from "../core/tabListenerService";
import { assertPublicAgentUrl, WITHOUT_PASSKEYS_SCRIPT } from "../network/ssrfGuard";
import { extractSiteExceptionKey, type AdblockEngine } from "./adblockEngine";
import { sampleTopStripThemeColor } from "./tabThemeSampler";
import { AgentDomService } from "./agentDom";
import { resolveCompanionDisplayName } from "../../../shared/companionPersonas";
import {
  buildControlPopupScript,
  buildCursorOverlayScript,
  inferCursorActivity,
} from "./cursorOverlay";
import {
  buildHighlightFragmentUrl,
  describeNavigationError,
  EXTRACT_MARKDOWN_SCRIPT,
  nextZoomFactor,
} from "./pageFeatures";
import {
  buildSearchUrl,
  classifyProtocolNavigation,
  isDedicatedInternalRoute,
  normalizeNavigationInput,
  resolveUnreachableDomainSearchUrl,
} from "./urlUtils";
import {
  attachPopupWindowHandlers,
  buildPopupBrowserWindowOptions,
  classifyWindowOpenRequest,
} from "./popupHelper";
import { isStudioSupportedDocument } from "./documentStudio";
import { isReaderSupportedDocument } from "../documents/filePreview";
import {
  applyTabWebRtcPolicy,
  enforceWebRtcPrivacyPolicy,
  shouldUseStrictWebRtc,
} from "../network/leakGuard";
import {
  buildUpgradedHttpsUrl,
  describeHttpsOnlyBlockedError,
  parseOnionLocationHeader,
  shouldAttemptHttpsUpgrade,
} from "../network/httpsOnlyGuard";

function sanitizeDesktopChromeUserAgent(rawUA: string): string {
  return reduceChromeUserAgent(rawUA);
}

function popupTabContextMenu(opts: {
  wc: WebContents;
  params: ContextMenuParams;
  tab: TabRuntime;
  getWindow: () => BrowserWindow;
  searchEngine: BrowserSettings["searchEngine"];
  onOpenUrl: (url: string, split: boolean) => void;
}): void {
  const { wc, params, tab, getWindow, searchEngine, onOpenUrl } = opts;
  const template: MenuItemConstructorOptions[] = [];

  if (params.misspelledWord) {
    for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
      template.push({
        label: suggestion,
        click: () => wc.replaceMisspelling(suggestion),
      });
    }
    template.push(
      {
        label: `Add "${params.misspelledWord}" to dictionary`,
        click: () => wc.session.addWordToSpellCheckerDictionary(params.misspelledWord),
      },
      { type: "separator" },
    );
  }

  if (params.linkURL) {
    const linkUrl = params.linkURL;
    template.push(
      { label: "Open Link in New Tab", click: () => onOpenUrl(linkUrl, false) },
      { label: "Open Link in Split View", click: () => onOpenUrl(linkUrl, true) },
      { label: "Copy Link Address", click: () => clipboard.writeText(linkUrl) },
      { type: "separator" },
    );
  }

  if (params.mediaType === "image" && params.srcURL) {
    const imgUrl = params.srcURL;
    template.push(
      { label: "Open Image in New Tab", click: () => onOpenUrl(imgUrl, false) },
      { label: "Copy Image", click: () => wc.copyImageAt(params.x, params.y) },
      { label: "Save Image As...", click: () => wc.downloadURL(imgUrl) },
      { label: "Copy Image Address", click: () => clipboard.writeText(imgUrl) },
      { type: "separator" },
    );
  }

  const selectedText = params.selectionText.trim();
  if (params.isEditable) {
    template.push(
      { role: "undo", enabled: params.editFlags.canUndo },
      { role: "redo", enabled: params.editFlags.canRedo },
      { type: "separator" },
      { role: "cut", enabled: params.editFlags.canCut },
      { role: "copy", enabled: params.editFlags.canCopy },
      { role: "paste", enabled: params.editFlags.canPaste },
      { role: "selectAll", enabled: params.editFlags.canSelectAll },
      { type: "separator" },
    );
  } else if (selectedText) {
    const preview = selectedText.length > 36 ? `${selectedText.slice(0, 36)}...` : selectedText;
    template.push(
      { role: "copy" },
      {
        label: `Search for "${preview}"`,
        click: () => onOpenUrl(buildSearchUrl(selectedText, searchEngine), false),
      },
      {
        label: "Copy Link to Selection",
        click: () => {
          void tab.copyLinkToHighlight().then((link) => {
            if (link) clipboard.writeText(link);
          });
        },
      },
      { type: "separator" },
    );
  }

  if (!params.linkURL && !params.isEditable && !selectedText) {
    template.push(
      { label: "Back", enabled: wc.navigationHistory.canGoBack(), click: () => tab.goBack() },
      { label: "Forward", enabled: wc.navigationHistory.canGoForward(), click: () => tab.goForward() },
      { label: "Reload", click: () => tab.reload() },
      { type: "separator" },
      { label: "Print...", click: () => tab.printPage() },
      {
        label: "View Page Source",
        click: () => onOpenUrl(`view-source:${wc.getURL()}`, false),
      },
      { type: "separator" },
    );
  }

  template.push({
    label: "Inspect Element",
    click: () => wc.inspectElement(params.x, params.y),
  });

  const parentWin = getWindow();
  Menu.buildFromTemplate(template).popup({
    window: parentWin && !parentWin.isDestroyed() ? parentWin : undefined,
  });
}

const faviconDataCache = new Map<string, string>();

let cachedDisplayHz: number | null = null;
let displayMetricsListenerAttached = false;
function getDisplayRefreshHz(): number {
  if (cachedDisplayHz !== null) return cachedDisplayHz;
  let hz = 90;
  try {
    const raw = screen.getPrimaryDisplay?.().displayFrequency;
    if (typeof raw === "number" && raw > 60) {
      hz = Math.min(240, Math.round(raw));
    }
    if (!displayMetricsListenerAttached && typeof screen.on === "function") {
      displayMetricsListenerAttached = true;
      screen.on("display-metrics-changed", () => {
        cachedDisplayHz = null;
      });
    }
  } catch {
    hz = 90;
  }
  cachedDisplayHz = hz;
  return hz;
}

export function pickPreferredFaviconUrl(urls: string[]): string | undefined {
  const valid = urls.filter((u) => typeof u === "string" && u.trim().length > 0);
  if (valid.length === 0) return undefined;
  return (
    valid.find((u) => /\.png(\?|$|#)/i.test(u)) ||
    valid.find((u) => /\.ico(\?|$|#)/i.test(u)) ||
    valid.find((u) => /\.webp(\?|$|#)/i.test(u)) ||
    valid.find((u) => /\.jpe?g(\?|$|#)/i.test(u)) ||
    valid.find((u) => !/\.svg(\?|$|#)/i.test(u))
  );
}

async function readFaviconStreamBounded(res: Response, maxBytes: number): Promise<Buffer | null> {
  const declared = Number(res.headers.get("content-length") || "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const reader = res.body?.getReader();
  if (!reader) {
    const arr = await res.arrayBuffer();
    return arr.byteLength > 0 && arr.byteLength <= maxBytes ? Buffer.from(arr) : null;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return total > 0 ? Buffer.concat(chunks, total) : null;
}

function sniffFaviconMimeType(buf: Buffer, rawContentType: string, urlPath: string): string | null {
  const ct = (rawContentType || "").split(";")[0].trim().toLowerCase();
  if (/^image\/(?:png|jpeg|jpg|webp|gif|avif|x-icon|vnd\.microsoft\.icon|ico|icon|svg\+xml)$/.test(ct)) {
    if (ct === "image/jpg") return "image/jpeg";
    if (ct === "image/ico" || ct === "image/icon") return "image/x-icon";
    return ct;
  }
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) {
    return "image/x-icon";
  }
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return "image/gif";
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  const headText = buf.subarray(0, Math.min(buf.length, 256)).toString("utf8").trimStart();
  if (/^(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(headText) || /\.svg(?:[?#]|$)/i.test(urlPath)) {
    if (/<svg[\s>]/i.test(buf.toString("utf8"))) return "image/svg+xml";
  }
  if (/\.ico(?:[?#]|$)/i.test(urlPath) && (!ct || ct.includes("octet-stream"))) {
    return "image/x-icon";
  }
  return null;
}

export function getCachedFaviconForPage(
  pageUrl: string,
  workspaceId?: string,
): string | undefined {
  if (!pageUrl) return undefined;
  const ws = workspaceId ?? "default";
  const direct = faviconDataCache.get(`${ws}::${pageUrl}`);
  if (direct) return direct;
  try {
    const parsed = new URL(pageUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    const byIco = faviconDataCache.get(`${ws}::${parsed.origin}/favicon.ico`);
    if (byIco) return byIco;
    const host = parsed.hostname.replace(/^www\./i, "");
    if (host) {
      const byS2 = faviconDataCache.get(
        `${ws}::https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=64`,
      );
      if (byS2) return byS2;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function resolveFaviconToDataUrl(
  rawUrl: string,
  opts?: { sessionFetch?: typeof fetch; vpnActive?: boolean; isIncognito?: boolean; workspaceId?: string },
): Promise<string | undefined> {
  if (!rawUrl) return undefined;
  if (rawUrl.startsWith("data:")) {
    return /^data:image\/(?:png|jpeg|jpg|webp|gif|avif|x-icon|vnd\.microsoft\.icon|ico|icon|svg\+xml);base64,/i.test(rawUrl)
      ? rawUrl
      : undefined;
  }
  const cacheKey = `${opts?.workspaceId ?? "default"}::${rawUrl}`;
  if (!opts?.isIncognito) {
    const cached = faviconDataCache.get(cacheKey);
    if (cached) return cached;
  }
  // Never fall back to unproxied net.fetch (prevents bypassing workspace Tor/VPN/Kill Switch).
  if (!opts?.sessionFetch) return undefined;
  const fetcher = opts.sessionFetch;
  try {
    const check = await assertPublicAgentUrl(rawUrl, { vpnActive: opts?.vpnActive });
    if (!check.ok) return undefined;
    // Electron's session.fetch rejects redirect:"manual" with "Redirect was cancelled",
    // so follow redirects inside the workspace session and validate the final landed URL before reading.
    const res = await fetcher(check.url.href, {
      redirect: "follow",
      credentials: "omit",
      signal: AbortSignal.timeout(6000),
    } as RequestInit);
    const finalUrl = res.url || check.url.href;
    const finalCheck = await assertPublicAgentUrl(finalUrl, { vpnActive: opts?.vpnActive });
    if (!finalCheck.ok) {
      await res.body?.cancel().catch(() => {});
      return undefined;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return undefined;
    }
    const buf = await readFaviconStreamBounded(res, 512 * 1024);
    if (!buf) return undefined;
    const mimeType = sniffFaviconMimeType(buf, res.headers.get("content-type") || "", finalCheck.url.pathname);
    if (!mimeType) return undefined;
    const dataUrl = `data:${mimeType};base64,${buf.toString("base64")}`;
    if (!opts?.isIncognito) {
      if (faviconDataCache.has(cacheKey)) {
        faviconDataCache.delete(cacheKey);
      } else if (faviconDataCache.size >= 128) {
        const oldestKey = faviconDataCache.keys().next().value;
        if (oldestKey !== undefined) faviconDataCache.delete(oldestKey);
      }
      faviconDataCache.set(cacheKey, dataUrl);
    }
    return dataUrl;
  } catch {
    return undefined;
  }
}

export async function resolveFaviconForPage(
  input: { url?: string; pageUrl?: string },
  opts?: { sessionFetch?: typeof fetch; vpnActive?: boolean; isIncognito?: boolean; workspaceId?: string },
): Promise<string | undefined> {
  const candidates: string[] = [];
  if (input.url) candidates.push(input.url);
  if (input.pageUrl) {
    try {
      const parsed = new URL(input.pageUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        candidates.push(`${parsed.origin}/favicon.ico`);
        const host = parsed.hostname.replace(/^www\./i, "");
        if (host) {
          candidates.push(`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=64`);
        }
      }
    } catch {
      // Ignore malformed pageUrl
    }
  }
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    const dataUrl = await resolveFaviconToDataUrl(candidate, opts);
    if (dataUrl) return dataUrl;
  }
  return undefined;
}

export class TabRuntime {
  readonly id: string;
  workspaceId: string;
  view: WebContentsView | null = null;
  readonly drive = new DriveController();
  readonly agentOperations = new TabOperationsGuard();
  readonly tabListenerService = new TabListenerService();
  agentDOM!: AgentDomService;

  isHibernated = false;
  isInPip = false;
  hasDirtyForm = false;
  hasActiveCapture = false;
  lastActiveAt = Date.now();

  private url = "vizzard://newtab";
  private title = "New Tab";
  private faviconUrl: string | undefined;
  private faviconSourceUrl: string | undefined;
  private isLoading = false;
  private isPinned = false;
  private isAudioMuted = false;
  private isAudible = false;
  private volume = 1.0;
  private pwaCandidate?: PwaCandidate;
  private isWaitingForCaptcha = false;
  private targetFps = 90;
  private zoomFactor = 1.0;
  private errorInfo: NavigationErrorInfo | null = null;
  private onionLocationUrl: string | undefined;
  private httpsUpgraded = false;
  private lastHttpStatus: number | null = null;
  private pendingBlankBootstrap = false;
  private pendingHttpsUpgrade: { originalHttpUrl: string; upgradedHttpsUrl: string } | null = null;
  private lastAutoRedirectedPage = "";
  private navEntries: string[] = [];
  private navIndex = -1;
  private steppingNavHistory = false;
  private takeoverAttempt = 0;
  private released = false;
  private lastRawNavigationInput: string | undefined;
  private fallbackSearchActive = false;
  private agentCursor: AgentCursorState | null = null;
  private topThemeColor: string | null = null;
  private topThemeIsDark: boolean | null = null;
  private topThemeTimer: ReturnType<typeof setTimeout> | null = null;
  private topThemeSampling = false;
  private lastTopThemeSampleAt = 0;
  private lastCursorOverlayPushAt = 0;
  private lastCursorOverlayPos: { x: number; y: number } | null = null;
  private lastCursorOverlayActivity: CursorCompanionActivity = "idle";
  private companionActivity: CursorCompanionActivity = "idle";
  private handBackWaiters: Array<(outcome: "resumed" | "released" | "aborted") => void> = [];
  private readonly getCompanionVariant: () => string;
  private readonly getCompanionFrames: () => Record<string, string[]> | undefined;
  private readonly onOverlayAction: (
    tabId: string,
    action: { type: string; x?: number; y?: number },
  ) => void;
  private overlayContextId: number | null = null;
  private overlayEventUnsub: (() => void) | null = null;
  private controlPopupPos: { x: number; y: number } | null = null;
  private chromeUserAgent = "";
  private nativeElectronUserAgent = "";
  private readonly preloadPath: string;
  private readonly adblock: AdblockEngine;
  private readonly getWindow: () => BrowserWindow;
  private readonly getSettings: () => BrowserSettings;
  private readonly resolveSession?: (workspaceId: string) => Session;
  private readonly onSetupView?: (runtime: TabRuntime, view: WebContentsView) => void;
  private readonly onZoomPersisted: (siteKey: string, factor: number, workspaceId: string) => void;
  private readonly onFoundInPage: (tabId: string, activeMatch: number, totalMatches: number) => void;
  private readonly onSnapshotChanged: () => void;
  private readonly onNavigationCommitted: (tabId: string, url: string, title: string) => void;
  private readonly onHtmlFullscreenChanged: (tabId: string, entering: boolean) => void;
  private readonly onShortcutInput: (tabId: string, input: Input) => boolean;
  private readonly onOpenUrlInTab: (url: string, workspaceId: string, split: boolean) => void;
  private readonly onDomReady: (workspaceId: string, wc: WebContents, url: string) => void;
  private readonly allowedHttpHosts: Set<string>;
  private readonly isHttpsOnlyActive: () => boolean;
  private readonly isTorAutoOnionActive: () => boolean;
  private viewportBounds: LayoutViewportRect = { x: 0, y: 0, width: 1280, height: 800 };
  private lastAppliedVisible: boolean | null = null;
  private lastAppliedBounds: LayoutViewportRect | null = null;
  private lastAppliedRadius: number | null = null;
  private htmlFullscreen = false;
  private cachedPreviewDataUrl: string | undefined;
  private previewGeneration = 0;
  private cachedPreviewAt = 0;
  private previewCaptureInFlight: Promise<string | undefined> | null = null;
  private previewCaptureTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: {
    id: string;
    workspaceId: string;
    initialUrl: string;
    initialTitle?: string;
    initialFaviconUrl?: string;
    isPinned?: boolean;
    startHibernated?: boolean;
    preloadPath: string;
    adblock: AdblockEngine;
    getWindow: () => BrowserWindow;
    getSettings: () => BrowserSettings;
    resolveSession?: (workspaceId: string) => Session;
    onSetupView?: (runtime: TabRuntime, view: WebContentsView) => void;
    onZoomPersisted: (siteKey: string, factor: number, workspaceId: string) => void;
    onFoundInPage: (tabId: string, activeMatch: number, totalMatches: number) => void;
    onSnapshotChanged: () => void;
    onNavigationCommitted: (tabId: string, url: string, title: string) => void;
    onHtmlFullscreenChanged?: (tabId: string, entering: boolean) => void;
    onShortcutInput?: (tabId: string, input: Input) => boolean;
    onOpenUrlInTab?: (url: string, workspaceId: string, split: boolean) => void;
    onDomReady?: (workspaceId: string, wc: WebContents, url: string) => void;
    getCompanionVariant?: () => string;
    getCompanionFrames?: () => Record<string, string[]> | undefined;
    onOverlayAction?: (
      tabId: string,
      action: { type: string; x?: number; y?: number },
    ) => void;
    allowedHttpHosts?: Set<string>;
    isHttpsOnlyActive?: () => boolean;
    isTorAutoOnionActive?: () => boolean;
  }) {
    this.id = opts.id;
    this.workspaceId = opts.workspaceId;
    this.url = opts.initialUrl;
    this.title =
      opts.initialTitle ||
      (opts.initialUrl.startsWith("vizzard://") ? "New Tab" : opts.initialUrl);
    this.faviconUrl = opts.initialFaviconUrl;
    this.isPinned = Boolean(opts.isPinned);
    this.preloadPath = opts.preloadPath;
    this.adblock = opts.adblock;
    this.getWindow = opts.getWindow;
    this.getSettings = opts.getSettings;
    this.resolveSession = opts.resolveSession;
    this.onSetupView = opts.onSetupView;
    this.onZoomPersisted = opts.onZoomPersisted;
    this.onFoundInPage = opts.onFoundInPage;
    this.onSnapshotChanged = opts.onSnapshotChanged;
    this.onNavigationCommitted = opts.onNavigationCommitted;
    this.onHtmlFullscreenChanged = opts.onHtmlFullscreenChanged ?? (() => {});
    this.onShortcutInput = opts.onShortcutInput ?? (() => false);
    this.onOpenUrlInTab = opts.onOpenUrlInTab ?? (() => {});
    this.onDomReady = opts.onDomReady ?? (() => {});
    this.allowedHttpHosts = opts.allowedHttpHosts ?? new Set<string>();
    this.isHttpsOnlyActive = opts.isHttpsOnlyActive ?? (() => false);
    this.isTorAutoOnionActive = opts.isTorAutoOnionActive ?? (() => false);
    this.getCompanionVariant = opts.getCompanionVariant ?? (() => "mira");
    this.getCompanionFrames = opts.getCompanionFrames ?? (() => undefined);
    this.onOverlayAction = opts.onOverlayAction ?? (() => {});
    if (opts.initialUrl) {
      this.navEntries = [opts.initialUrl];
      this.navIndex = 0;
    }

    if (opts.startHibernated) {
      this.isHibernated = true;
    } else {
      this.createView();
    }
  }

  private createView(): WebContentsView {
    const targetSession = this.resolveSession ? this.resolveSession(this.workspaceId) : undefined;
    const view = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: true,
        preload: this.preloadPath,
        // Throttling starts enabled for idle background tabs and is selectively disabled
        // whenever a tab is visible, audible, loading, in PiP, or agent-driven.
        backgroundThrottling: true,
        ...(targetSession ? { session: targetSession } : {}),
      },
    });

    // ── User-Agent spoofing ─────────────────────────────────────────────────
    // Spotify (and many other SPAs) detect Electron via the UA string and
    // redirect to a "Download our app" page instead of playing in-browser.
    // We replace the default "Electron/x" UA with a matching Chrome UA so the
    // site sees a normal desktop Chrome browser.
    const rawUA = view.webContents.getUserAgent();
    const nativeUA = getNativeElectronUserAgent() || rawUA;
    const chromeUA = sanitizeDesktopChromeUserAgent(rawUA);
    this.nativeElectronUserAgent = nativeUA;
    this.chromeUserAgent = chromeUA;
    view.webContents.setUserAgent(
      isYouTubePlaybackUrl(this.url) && !isGoogleAuthSignInUrl(this.url) ? nativeUA : chromeUA,
    );

    const initialNet = this.getSettings().networkConfig;
    applyTabWebRtcPolicy(view.webContents, {
      workspaceId: this.workspaceId,
      networkConfig: initialNet,
      url: this.url,
    });

    this.view = view;
    if (typeof view.setBackgroundColor === "function") {
      const bg = this.getSettings().theme === "light" ? "#f5f5f7" : "#101116";
      view.setBackgroundColor(bg);
    }
    // Apply initial mobile emulation mode from settings
    this.applyMobileEmulation();

    this.agentDOM = new AgentDomService({
      id: this.id,
      webContents: view.webContents,
      agentOperations: this.agentOperations,
      isControlActiveForAgent: () => this.isAgentActivelyControlling(),
      setAgentCursor: (cursor) => {
        const meta = resolveCompanionCursorMeta(this.getCompanionVariant());
        const enriched = cursor
          ? {
              ...cursor,
              color: cursor.color || meta.color,
              activity: cursor.activity || this.companionActivity,
            }
          : null;
        this.agentCursor = enriched;
        this.syncCursorOverlayToPage(enriched, meta.name);
        if (resolveEffectiveControlMode(this.pageControl) !== "human") {
          this.syncControlPopupToPage();
        }
        this.onSnapshotChanged();
      },
      getViewportBounds: () => ({
        width: this.viewportBounds.width,
        height: this.viewportBounds.height,
      }),
      getControlPopupPos: () => this.controlPopupPos,
    });

    this.overlayEventUnsub?.();
    this.overlayEventUnsub = this.agentDOM.onCdpEvent((method, params) => {
      if (method === "Page.frameNavigated") {
        const frame = params.frame as { parentId?: string } | undefined;
        if (!frame?.parentId) {
          this.overlayContextId = null;
        }
        return;
      }
      if (
        method === "Runtime.bindingCalled" &&
        params.name === "__vzOverlayAction" &&
        typeof params.payload === "string" &&
        typeof params.executionContextId === "number" &&
        this.overlayContextId !== null &&
        params.executionContextId === this.overlayContextId
      ) {
        try {
          const parsed = JSON.parse(params.payload) as { type?: string; x?: number; y?: number };
          if (parsed?.type === "drag" && typeof parsed.x === "number" && typeof parsed.y === "number") {
            this.controlPopupPos = { x: parsed.x, y: parsed.y };
            return;
          }
          if (parsed?.type) {
            this.onOverlayAction(this.id, { type: parsed.type, x: parsed.x, y: parsed.y });
          }
        } catch {
          // Ignore malformed overlay messages
        }
      }
    });

    this.wireWebContentsEvents();
    this.registerModeListeners();
    this.registerProtocolGuard();
    this.wireTopThemeListeners(view.webContents);

    try {
      this.getWindow().contentView.addChildView(view);
    } catch {
      // Window might be destroying or mounting
    }

    if (this.onSetupView) {
      this.onSetupView(this, view);
    }

    return view;
  }

  isProtectedFromSleep(): boolean {
    if (
      this.isPinned ||
      this.isAudible ||
      this.isInPip ||
      this.hasDirtyForm ||
      this.hasActiveCapture ||
      this.isInternalPage() ||
      resolveEffectiveControlMode(this.pageControl) !== "human"
    ) {
      return true;
    }
    const neverSleep = this.getSettings().neverSleepHosts;
    if (Array.isArray(neverSleep) && neverSleep.length > 0) {
      try {
        const host = new URL(this.url).hostname.toLowerCase();
        if (host && neverSleep.some((h) => h.toLowerCase() === host)) {
          return true;
        }
      } catch {
        // Ignore unparseable URL
      }
    }
    return false;
  }

  setDirtyForm(dirty: boolean): void {
    this.hasDirtyForm = dirty;
  }

  isReleased(): boolean {
    return this.released;
  }

  getMemoryMb(): number | undefined {
    const wc = this.getAliveWebContents();
    if (!wc || typeof wc.getOSProcessId !== "function") return undefined;
    try {
      const pid = wc.getOSProcessId();
      if (!pid || typeof app?.getAppMetrics !== "function") return undefined;
      const metrics = app.getAppMetrics();
      const match = metrics.find((m) => m.pid === pid);
      if (!match?.memory?.workingSetSize) return undefined;
      return Math.max(1, Math.round(match.memory.workingSetSize / 1024));
    } catch {
      return undefined;
    }
  }

  hibernate(): void {
    if (this.isHibernated || !this.view || this.isProtectedFromSleep()) {
      return;
    }

    const viewToClose = this.view;
    this.view = null;
    this.isHibernated = true;
    this.isLoading = false;
    this.lastAppliedVisible = null;
    this.lastAppliedBounds = null;
    this.clearCachedPreview();

    try {
      this.getWindow().contentView.removeChildView(viewToClose);
    } catch {}
    try {
      const wc = viewToClose.webContents;
      if (wc && !wc.isDestroyed()) {
        this.adblock.setWebContentsAgentControlled(wc, false);
        wc.close();
      }
    } catch {}

    this.onSnapshotChanged();
  }

  wake(): void {
    if (!this.isHibernated && this.view) return;
    this.createView();
    this.isHibernated = false;
    this.lastActiveAt = Date.now();
    this.lastAppliedVisible = null;
    this.lastAppliedBounds = null;
    if (!this.isInternalPage() && this.url && this.url !== "about:blank") {
      this.navigate(this.url, this.url);
    }
    this.onSnapshotChanged();
  }

  markActive(): void {
    this.lastActiveAt = Date.now();
  }

  getViewportBounds(): LayoutViewportRect {
    return { ...this.viewportBounds };
  }

  migrateToWorkspace(targetWorkspaceId: string): void {
    if (this.workspaceId === targetWorkspaceId) return;
    this.workspaceId = targetWorkspaceId;
    if (this.isHibernated || !this.view) {
      this.onSnapshotChanged();
      return;
    }
    const oldView = this.view;
    this.view = null;
    this.lastAppliedVisible = null;
    this.lastAppliedBounds = null;
    try {
      this.getWindow().contentView.removeChildView(oldView);
    } catch {}
    try {
      const oldWc = oldView.webContents;
      if (oldWc && !oldWc.isDestroyed()) {
        this.adblock.setWebContentsAgentControlled(oldWc, false);
        oldWc.close();
      }
    } catch {}

    this.createView();
    const newWc = this.getAliveWebContents();
    if (newWc && this.isAudioMuted) {
      newWc.setAudioMuted(true);
    }
    if (!this.isInternalPage() && this.url && this.url !== "about:blank") {
      this.navigate(this.url, this.url);
    }
    this.onSnapshotChanged();
  }

  // ── Mobile UA emulation ──────────────────────────────────────────────────
  private static readonly ANDROID_UA =
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";
  private static readonly IOS_UA =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";

  /**
   * Reads the current `mobileEmulation` setting and applies the matching
   * user-agent to the tab WebContents.
   */
  applyMobileEmulation(): void {
    if (!this.view) return;
    const wc = this.view.webContents;
    if (wc.isDestroyed()) return;
    const mode = this.getSettings().mobileEmulation ?? "none";

    if (mode === "android") {
      wc.setUserAgent(TabRuntime.ANDROID_UA);
    } else if (mode === "ios") {
      wc.setUserAgent(TabRuntime.IOS_UA);
    } else {
      this.syncNavigationUserAgent(this.url);
    }
  }

  private syncNavigationUserAgent(targetUrl: string): Promise<void> {
    if (!this.view) return Promise.resolve();
    const wc = this.view.webContents;
    if (wc.isDestroyed()) return Promise.resolve();
    const mode = this.getSettings().mobileEmulation ?? "none";
    if (mode !== "none") return Promise.resolve();
    const isFirefoxAuth = isGoogleAuthSignInUrl(targetUrl) && getGoogleAuthUserAgentMode() === "firefox";
    const isYtPlayback = isYouTubePlaybackUrl(targetUrl) && !isGoogleAuthSignInUrl(targetUrl);
    const desiredUa = isFirefoxAuth
      ? getGoogleAuthFirefoxUserAgent()
      : isYtPlayback
        ? this.nativeElectronUserAgent || this.chromeUserAgent
        : this.chromeUserAgent;
    if (desiredUa && wc.getUserAgent() !== desiredUa) {
      wc.setUserAgent(desiredUa);
    }
    if (isFirefoxAuth || isYtPlayback) {
      return clearNativeChromeUserAgentMetadata(wc, desiredUa);
    }
    if (targetUrl && !targetUrl.startsWith("vizzard://")) {
      return applyNativeChromeUserAgentMetadata(wc, desiredUa, targetUrl).then(() => undefined);
    }
    return Promise.resolve();
  }

  get pageControl(): PageControl {
    return this.drive.getPageControl();
  }

  get hasReleased(): boolean {
    return this.released;
  }

  get currentUrl(): string {
    return this.url;
  }

  get currentTitle(): string {
    return this.title;
  }

  get currentFaviconUrl(): string | undefined {
    return this.faviconUrl;
  }

  isInternalPage(): boolean {
    return this.url.startsWith("vizzard://");
  }

  isAgentActivelyControlling(): boolean {
    return !this.released && this.pageControl.kind === "agent";
  }

  private getAliveWebContents(): WebContents | null {
    if (this.released || !this.view) return null;
    try {
      const wc = this.view.webContents;
      if (!wc || wc.isDestroyed()) return null;
      return wc;
    } catch {
      return null;
    }
  }

  setViewportBounds(bounds: LayoutViewportRect, visible: boolean, force = false): void {
    this.viewportBounds = bounds;
    if (this.isHibernated || this.isInPip || !this.view) return;
    const wc = this.getAliveWebContents();
    if (!wc) return;
    const shouldShow = visible && !this.isInternalPage() && this.errorInfo === null;
    if (!shouldShow) {
      // Seed non-zero bounds once for background tabs so hidden agent tabs never lay out at 0x0
      if (!this.lastAppliedBounds && bounds.width >= 100 && bounds.height >= 100) {
        const seedRect: LayoutViewportRect = {
          x: Math.max(0, Math.round(bounds.x)),
          y: Math.max(0, Math.round(bounds.y)),
          width: Math.max(100, Math.round(bounds.width)),
          height: Math.max(100, Math.round(bounds.height)),
        };
        this.view?.setBounds(seedRect);
        this.lastAppliedBounds = seedRect;
      }
      // Keep previous non-zero bounds so switching tabs never forces a 0x0 Chromium reflow
      if (force || this.lastAppliedVisible !== false) {
        this.view?.setVisible(false);
        this.lastAppliedVisible = false;
        this.syncBackgroundThrottling();
      }
    } else {
      const nextRect: LayoutViewportRect = {
        x: Math.max(0, Math.round(bounds.x)),
        y: Math.max(0, Math.round(bounds.y)),
        width: Math.max(100, Math.round(bounds.width)),
        height: Math.max(100, Math.round(bounds.height)),
      };
      const prev = this.lastAppliedBounds;
      if (
        force ||
        !prev ||
        prev.x !== nextRect.x ||
        prev.y !== nextRect.y ||
        prev.width !== nextRect.width ||
        prev.height !== nextRect.height
      ) {
        this.view?.setBounds(nextRect);
        this.lastAppliedBounds = nextRect;
      }
      const nextRadius = this.htmlFullscreen ? 0 : 13;
      if (
        this.view &&
        typeof this.view.setBorderRadius === "function" &&
        (force || this.lastAppliedRadius !== nextRadius)
      ) {
        this.view.setBorderRadius(nextRadius);
        this.lastAppliedRadius = nextRadius;
      }
      const becameVisible = this.lastAppliedVisible !== true;
      if (force || this.lastAppliedVisible !== true) {
        this.view?.setVisible(true);
        this.lastAppliedVisible = true;
        this.syncBackgroundThrottling();
      }
      if ((becameVisible || force) && !this.topThemeColor) {
        this.scheduleTopThemeSample(90);
      }
      if (force) {
        try {
          wc.invalidate?.();
        } catch {
          // Ignore invalidate errors
        }
      }
    }
    this.syncAgentRenderingMode(shouldShow);
  }

  syncAgentRenderingMode(isVisibleTab = true): void {
    const wc = this.getAliveWebContents();
    if (!wc) return;
    const isAgent = this.pageControl.kind === "agent";
    const displayHz = getDisplayRefreshHz();
    const nextFps =
      isAgent && !this.isWaitingForCaptcha && !isVisibleTab ? 4 : Math.max(90, displayHz);
    if (this.targetFps !== nextFps) {
      this.targetFps = nextFps;
      try {
        wc.setFrameRate(nextFps);
      } catch {
        // Ignore if not supported on current surface
      }
    }
  }

  clearCachedPreview(): void {
    this.previewGeneration += 1;
    this.cachedPreviewDataUrl = undefined;
    this.cachedPreviewAt = 0;
  }

  getCachedPreview(): string | undefined {
    if (isIncognitoWorkspace(this.workspaceId) || this.agentDOM.isPrivateDocumentLocked()) {
      return undefined;
    }
    return this.cachedPreviewDataUrl;
  }

  async capturePreview(opts?: { force?: boolean; maxAgeMs?: number }): Promise<string | undefined> {
    if (
      this.released ||
      this.isHibernated ||
      this.isInternalPage() ||
      this.errorInfo !== null ||
      isIncognitoWorkspace(this.workspaceId) ||
      this.agentDOM.isPrivateDocumentLocked()
    ) {
      this.clearCachedPreview();
      return undefined;
    }
    const maxAgeMs = opts?.maxAgeMs ?? 1500;
    if (!opts?.force && this.cachedPreviewDataUrl && Date.now() - this.cachedPreviewAt < maxAgeMs) {
      return this.cachedPreviewDataUrl;
    }
    if (this.previewCaptureInFlight) {
      return this.previewCaptureInFlight;
    }
    const wc = this.getAliveWebContents();
    if (!wc) return this.cachedPreviewDataUrl;

    const gen = this.previewGeneration;
    this.previewCaptureInFlight = (async () => {
      try {
        const img = await wc.capturePage();
        if (
          this.previewGeneration !== gen ||
          this.released ||
          isIncognitoWorkspace(this.workspaceId) ||
          this.agentDOM.isPrivateDocumentLocked()
        ) {
          return undefined;
        }
        if (!img || (typeof img.isEmpty === "function" && img.isEmpty())) {
          return this.cachedPreviewDataUrl;
        }
        const size = typeof img.getSize === "function" ? img.getSize() : { width: 1, height: 1 };
        if (size.width <= 0 || size.height <= 0) {
          return this.cachedPreviewDataUrl;
        }
        const resized = img.resize({ width: 520 });
        const jpeg = resized.toJPEG(74);
        if (jpeg && jpeg.byteLength > 0) {
          this.cachedPreviewDataUrl = `data:image/jpeg;base64,${jpeg.toString("base64")}`;
          this.cachedPreviewAt = Date.now();
        }
      } catch {
        // Keep last valid cached preview on transient capture errors
      } finally {
        this.previewCaptureInFlight = null;
      }
      return this.cachedPreviewDataUrl;
    })();

    return this.previewCaptureInFlight;
  }

  setWaitingForCaptcha(waiting: boolean): void {
    this.isWaitingForCaptcha = waiting;
    this.syncAgentRenderingMode(true);
    this.onSnapshotChanged();
  }

  private resolveNavigationTargetWithHttpsOnly(rawUrl: string): string {
    if (
      shouldAttemptHttpsUpgrade(rawUrl, {
        enabled: this.isHttpsOnlyActive(),
        allowedHttpHosts: this.allowedHttpHosts,
      })
    ) {
      const upgradedHttpsUrl = buildUpgradedHttpsUrl(rawUrl);
      this.pendingHttpsUpgrade = { originalHttpUrl: rawUrl, upgradedHttpsUrl };
      this.httpsUpgraded = true;
      return upgradedHttpsUrl;
    }
    this.pendingHttpsUpgrade = null;
    this.httpsUpgraded = false;
    return rawUrl;
  }

  allowHttpOnce(httpUrl: string): void {
    try {
      const host = new URL(httpUrl).hostname.toLowerCase();
      if (host) {
        this.allowedHttpHosts.add(host);
      }
    } catch {
      // Ignore invalid host
    }
    this.navigate(httpUrl, httpUrl);
  }

  setOnionLocation(onionUrl: string, sourcePageUrl: string): void {
    if (!onionUrl || this.released) return;
    try {
      if (this.url && new URL(this.url).origin !== new URL(sourcePageUrl).origin) {
        return;
      }
    } catch {
      return;
    }
    const changed = this.onionLocationUrl !== onionUrl;
    this.onionLocationUrl = onionUrl;
    if (changed) {
      this.onSnapshotChanged();
    }
    if (this.isTorAutoOnionActive() && this.lastAutoRedirectedPage !== sourcePageUrl) {
      this.lastAutoRedirectedPage = sourcePageUrl;
      this.navigate(onionUrl, onionUrl);
    }
  }

  getLastHttpStatus(): number | null {
    return this.lastHttpStatus;
  }

  getNavError(): NavigationErrorInfo | null {
    return this.errorInfo;
  }

  setLastHttpStatus(statusCode: number, sourcePageUrl: string): void {
    if (this.released || !sourcePageUrl) return;
    this.lastHttpStatus = statusCode;
  }

  private recordNavEntry(entryUrl: string): void {
    if (!entryUrl || entryUrl === "about:blank") return;
    if (this.steppingNavHistory) {
      this.steppingNavHistory = false;
      return;
    }
    if (this.navIndex >= 0 && this.navEntries[this.navIndex] === entryUrl) {
      return;
    }
    this.navEntries = this.navEntries.slice(0, this.navIndex + 1);
    this.navEntries.push(entryUrl);
    if (this.navEntries.length > 50) {
      this.navEntries.shift();
    }
    this.navIndex = this.navEntries.length - 1;
  }

  navigate(url: string, rawInput?: string, isFallbackSearch = false, fromHistory = false): void {
    this.lastActiveAt = Date.now();
    if (this.isHibernated) {
      this.wake();
    }
    const wc = this.getAliveWebContents();
    if (!wc) return;
    let targetUrl = fromHistory ? url : this.resolveNavigationTargetWithHttpsOnly(url);
    if (/^(?:javascript|vbscript|data):/i.test(targetUrl.trim())) {
      targetUrl = "about:blank";
    }
    this.url = targetUrl;
    this.clearCachedPreview();
    this.pwaCandidate = undefined;
    this.onionLocationUrl = undefined;
    this.errorInfo = null;
    this.lastRawNavigationInput = rawInput;
    this.fallbackSearchActive = isFallbackSearch;
    if (targetUrl.startsWith("vizzard://")) {
      if (!fromHistory) {
        this.recordNavEntry(targetUrl);
      }
      const page = targetUrl.replace("vizzard://", "").split(/[?#]/)[0];
      this.title =
        page === "newtab"
          ? "New Tab"
          : page === "chat"
            ? "Companion Chat"
            : page === "tools"
              ? "PDF Studio"
              : page === "reader"
                ? "File Reader"
                : page === "memory"
                  ? "Memory"
                  : `${page.charAt(0).toUpperCase()}${page.slice(1)}`;
      this.isLoading = false;
      this.faviconUrl = undefined;
      this.faviconSourceUrl = undefined;
      this.zoomFactor = 1.0;
      this.onSnapshotChanged();
      void wc.loadURL("about:blank").catch(() => {});
      return;
    }
    this.isLoading = true;
    this.adblock.resetTabCounter(wc.id, targetUrl);
    this.applySavedSiteZoom(targetUrl);
    this.onSnapshotChanged();

    const mode = this.getSettings().mobileEmulation ?? "none";
    const needsNativeUa =
      mode === "none" &&
      !(isGoogleAuthSignInUrl(targetUrl) && getGoogleAuthUserAgentMode() === "firefox") &&
      !(isYouTubePlaybackUrl(targetUrl) && !isGoogleAuthSignInUrl(targetUrl));
    const currentWcUrl = typeof wc.getURL === "function" ? wc.getURL() : "";
    const bootstrapAndLoad = async () => {
      if (needsNativeUa && !currentWcUrl && typeof wc.loadURL === "function") {
        // Electron 45 queues Emulation.setUserAgentOverride until a renderer exists.
        // Bootstrapping about:blank (~140ms) lets the native override + worker attach
        // land cleanly BEFORE the real target request leaves the browser.
        this.pendingBlankBootstrap = true;
        try {
          await Promise.race([
            wc.loadURL("about:blank").catch(() => {}),
            new Promise<void>((resolve) => setTimeout(resolve, 220)),
          ]);
        } finally {
          this.pendingBlankBootstrap = false;
        }
      }
      if (this.released || this.url !== targetUrl || wc.isDestroyed()) return;
      await Promise.race([
        this.syncNavigationUserAgent(targetUrl).catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 250)),
      ]);
      if (!this.released && this.url === targetUrl && !wc.isDestroyed()) {
        void wc.loadURL(targetUrl).catch(() => {});
      }
    };
    void bootstrapAndLoad();
  }

  findInPage(query: string, forward = true, findNext = false): void {
    if (this.isHibernated) this.wake();
    const wc = this.getAliveWebContents();
    if (!wc || this.isInternalPage()) return;
    if (!query) {
      wc.stopFindInPage("clearSelection");
      this.onFoundInPage(this.id, 0, 0);
      return;
    }
    wc.findInPage(query, { forward, findNext });
  }

  stopFind(): void {
    const wc = this.getAliveWebContents();
    if (wc) wc.stopFindInPage("clearSelection");
  }

  setZoomAction(action: "in" | "out" | "reset"): number {
    const next = nextZoomFactor(this.zoomFactor, action);
    this.zoomFactor = next;
    const wc = this.getAliveWebContents();
    if (wc && !this.isInternalPage()) {
      wc.setZoomFactor(next);
    }
    const siteKey = extractSiteExceptionKey(this.url);
    if (siteKey) {
      this.onZoomPersisted(siteKey, next, this.workspaceId);
    }
    this.onSnapshotChanged();
    return next;
  }

  async copyLinkToHighlight(): Promise<string> {
    const wc = this.getAliveWebContents();
    if (!wc || this.isInternalPage()) return this.url;
    try {
      const sel = (await wc.executeJavaScript("window.getSelection()?.toString() || ''", true)) as string;
      return buildHighlightFragmentUrl(this.url, sel || "");
    } catch {
      return this.url;
    }
  }

  async extractMarkdown(): Promise<string> {
    const wc = this.getAliveWebContents();
    if (!wc || this.isInternalPage()) {
      return "This tab does not contain a web document.";
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const md = (await Promise.race([
        wc.executeJavaScript(EXTRACT_MARKDOWN_SCRIPT, true),
        new Promise<string>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("extractMarkdown timed out")), 10_000);
        }),
      ])) as string;
      return md || "(Empty page content)";
    } catch {
      return "Could not extract markdown from this page.";
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private applySavedSiteZoom(url: string): void {
    this.hasDirtyForm = false;
    this.hasActiveCapture = false;
    const site = extractSiteExceptionKey(url);
    const saved = site ? this.getSettings().websiteZoom[site] : undefined;
    this.zoomFactor = typeof saved === "number" && saved > 0 ? saved : 1.0;
    const wc = this.getAliveWebContents();
    if (wc && !this.isInternalPage()) {
      wc.setZoomFactor(this.zoomFactor);
    }
  }

  private stepHistory(delta: -1 | 1): void {
    if (this.isHibernated) this.wake();
    const wc = this.getAliveWebContents();
    const nextIdx = this.navIndex + delta;
    if (nextIdx >= 0 && nextIdx < this.navEntries.length) {
      const wasInternal = this.isInternalPage();
      const targetUrl = this.navEntries[nextIdx];
      this.navIndex = nextIdx;
      if (targetUrl.startsWith("vizzard://")) {
        this.navigate(targetUrl, targetUrl, false, true);
        return;
      }
      if (wc && !wasInternal) {
        if (delta < 0 && wc.navigationHistory.canGoBack()) {
          this.steppingNavHistory = true;
          wc.navigationHistory.goBack();
          return;
        }
        if (delta > 0 && wc.navigationHistory.canGoForward()) {
          this.steppingNavHistory = true;
          wc.navigationHistory.goForward();
          return;
        }
      }
      this.steppingNavHistory = true;
      this.navigate(targetUrl, targetUrl, false, true);
      return;
    }
    if (wc && !this.isInternalPage()) {
      if (delta < 0 && wc.navigationHistory.canGoBack()) {
        wc.navigationHistory.goBack();
      } else if (delta > 0 && wc.navigationHistory.canGoForward()) {
        wc.navigationHistory.goForward();
      }
    }
  }

  goBack(): void {
    this.agentDOM?.resetDiffState();
    this.stepHistory(-1);
  }

  goForward(): void {
    this.agentDOM?.resetDiffState();
    this.stepHistory(1);
  }

  reload(): void {
    this.agentDOM?.resetDiffState();
    if (this.isHibernated) {
      this.wake();
      return;
    }
    const wc = this.getAliveWebContents();
    if (wc && !this.isInternalPage()) {
      wc.reload();
    }
  }

  togglePin(): void {
    this.isPinned = !this.isPinned;
    this.onSnapshotChanged();
  }

  toggleMute(): void {
    this.isAudioMuted = !this.isAudioMuted;
    const wc = this.getAliveWebContents();
    if (wc) {
      wc.setAudioMuted(this.isAudioMuted);
    }
    this.onSnapshotChanged();
  }

  private applyVolumeToWebContents(): void {
    const wc = this.getAliveWebContents();
    if (!wc) return;
    try {
      for (const frame of wc.mainFrame.framesInSubtree) {
        frame.send("vizzard:set-volume", { volume: this.volume });
      }
    } catch {
      try {
        wc.send("vizzard:set-volume", { volume: this.volume });
      } catch {
        // Ignore
      }
    }
  }

  setVolume(level: number): void {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(level) ? level : 1));
    this.volume = clamped;
    const wc = this.getAliveWebContents();
    if (clamped === 0) {
      this.isAudioMuted = true;
      if (wc) wc.setAudioMuted(true);
    } else if (this.isAudioMuted) {
      this.isAudioMuted = false;
      if (wc) wc.setAudioMuted(false);
    }
    this.applyVolumeToWebContents();
    this.onSnapshotChanged();
  }

  get userAgent(): string {
    return this.chromeUserAgent;
  }

  printPage(): void {
    if (this.isHibernated) this.wake();
    const wc = this.getAliveWebContents();
    if (wc && !this.isInternalPage()) {
      wc.print({ silent: false, printBackground: true });
    }
  }

  driveForAgent(driverSessionId: string, agentId: string): boolean {
    if (this.released) return false;
    if (this.isHibernated) this.wake();
    const res = this.drive.move({
      kind: "grant",
      driver: driverSessionId,
      agentId,
    });
    if (!res.ok) return false;
    this.applyDriveTransition();
    this.syncBackgroundThrottling();
    return true;
  }

  setCompanionActivity(activity: CursorCompanionActivity): void {
    this.companionActivity = activity;
    if (this.agentCursor?.visible) {
      const updated: AgentCursorState = { ...this.agentCursor, activity };
      this.agentCursor = updated;
      const meta = resolveCompanionCursorMeta(this.getCompanionVariant());
      this.syncCursorOverlayToPage(updated, meta.name);
    }
    if (resolveEffectiveControlMode(this.pageControl) !== "human") {
      this.syncControlPopupToPage();
    }
  }

  refreshOverlayUi(): void {
    const meta = resolveCompanionCursorMeta(this.getCompanionVariant());
    if (this.agentCursor?.visible) {
      this.syncCursorOverlayToPage(this.agentCursor, meta.name);
    }
    if (resolveEffectiveControlMode(this.pageControl) !== "human") {
      this.syncControlPopupToPage();
    }
  }

  private syncControlPopupToPage(): void {
    const wc = this.getAliveWebContents();
    if (!wc || this.isInternalPage()) return;
    const mode = resolveEffectiveControlMode(this.pageControl);
    if (mode === "human" || this.released) {
      const removeScript = buildControlPopupScript({
        visible: false,
        mode: "human",
        companionName: "Companion",
        color: "#3b82f6",
        variant: "mira",
        activity: "idle",
        statusText: "",
      });
      if (this.agentDOM.isCdpAttached()) {
        void this.agentDOM.evalInOverlayWorld(removeScript).catch(() => {});
      } else {
        void wc.executeJavaScript(removeScript, true).catch(() => {});
      }
      return;
    }

    const variant = this.getCompanionVariant();
    const meta = resolveCompanionCursorMeta(variant);
    const liveSettings = this.getSettings();
    const activeCompanionName = resolveCompanionDisplayName(
      liveSettings.companionName,
      liveSettings.ownerProfile,
    );
    const activity = this.agentCursor?.visible
      ? inferCursorActivity(
          this.agentCursor.label,
          this.agentCursor.clicking,
          this.companionActivity,
        )
      : this.companionActivity;
    const statusText =
      mode === "agent"
        ? this.agentCursor?.label
          ? `${this.agentCursor.label}...`
          : activity === "thinking"
            ? "Thinking..."
            : activity === "searching"
              ? "Searching..."
              : activity === "reading"
                ? "Reading page..."
                : activity === "typing"
                  ? "Typing..."
                  : "Working on task"
        : "Paused — your turn to interact";

    const script = buildControlPopupScript({
      visible: true,
      mode,
      companionName: activeCompanionName,
      color: meta.color,
      variant,
      activity,
      statusText,
      pos: this.controlPopupPos,
    });
    void this.agentDOM
      .evalInOverlayWorld(script)
      .then((ctxId) => {
        if (typeof ctxId === "number") {
          this.overlayContextId = ctxId;
        }
      })
      .catch(() => {});
  }

  private syncCursorOverlayToPage(
    cursor: AgentCursorState | null,
    _companionName = "Companion",
  ): void {
    const wc = this.getAliveWebContents();
    if (!wc || this.isInternalPage()) return;
    const now = Date.now();

    if (!cursor || !cursor.visible) {
      this.lastCursorOverlayPos = null;
      this.lastCursorOverlayActivity = "idle";
      this.lastCursorOverlayPushAt = now;
      const clearExpr = `(() => { const el = document.getElementById('__vz-ai-cursor-root'); if (el) el.remove(); window.__vzCursorMotion = null; })()`;
      if (this.agentDOM.isCdpAttached()) {
        void this.agentDOM.evalInOverlayWorld(clearExpr).catch(() => {});
      }
      void wc.executeJavaScript(clearExpr, true).catch(() => {});
      return;
    }

    const x = Math.round(cursor.x);
    const y = Math.round(cursor.y);
    const color = cursor.color || "#3b82f6";
    const clicking = Boolean(cursor.clicking);
    const variant = this.getCompanionVariant();
    const liveSettings = this.getSettings();
    const activeCompanionName = resolveCompanionDisplayName(
      liveSettings.companionName,
      liveSettings.ownerProfile,
    );
    const frames = this.getCompanionFrames();
    const activity = inferCursorActivity(cursor.label, clicking, cursor.activity ?? this.companionActivity);
    const movedDist = this.lastCursorOverlayPos
      ? Math.hypot(x - this.lastCursorOverlayPos.x, y - this.lastCursorOverlayPos.y)
      : Number.POSITIVE_INFINITY;
    if (
      !clicking &&
      movedDist < 2 &&
      activity === this.lastCursorOverlayActivity &&
      now - this.lastCursorOverlayPushAt < 10
    ) {
      return;
    }
    this.lastCursorOverlayPushAt = now;
    this.lastCursorOverlayPos = { x, y };
    this.lastCursorOverlayActivity = activity;

    const script = buildCursorOverlayScript({
      x,
      y,
      color,
      clicking,
      activity,
      variant,
      companionName: activeCompanionName,
      frames,
    });
    if (this.agentDOM.isCdpAttached()) {
      void this.agentDOM
        .evalInOverlayWorld(script)
        .then((ctxId) => {
          if (typeof ctxId === "number") {
            this.overlayContextId = ctxId;
            recordLiveTraceEvent({
              type: "cursor_event",
              ts: new Date().toISOString(),
              tabId: this.id,
              x,
              y,
              clicking,
              activity,
              label: cursor.label,
              path: "cdp",
              ok: true,
            });
          } else if (!wc.isDestroyed()) {
            void wc
              .executeJavaScript(script, true)
              .then(() => {
                recordLiveTraceEvent({
                  type: "cursor_event",
                  ts: new Date().toISOString(),
                  tabId: this.id,
                  x,
                  y,
                  clicking,
                  activity,
                  label: cursor.label,
                  path: "fallback",
                  ok: true,
                });
              })
              .catch((err) => {
                recordLiveTraceEvent({
                  type: "cursor_event",
                  ts: new Date().toISOString(),
                  tabId: this.id,
                  x,
                  y,
                  clicking,
                  activity,
                  label: cursor.label,
                  path: "fallback",
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                });
              });
          }
        })
        .catch((cdpErr) => {
          if (!wc.isDestroyed()) {
            void wc
              .executeJavaScript(script, true)
              .then(() => {
                recordLiveTraceEvent({
                  type: "cursor_event",
                  ts: new Date().toISOString(),
                  tabId: this.id,
                  x,
                  y,
                  clicking,
                  activity,
                  label: cursor.label,
                  path: "fallback",
                  ok: true,
                  error: cdpErr instanceof Error ? cdpErr.message : String(cdpErr),
                });
              })
              .catch((jsErr) => {
                recordLiveTraceEvent({
                  type: "cursor_event",
                  ts: new Date().toISOString(),
                  tabId: this.id,
                  x,
                  y,
                  clicking,
                  activity,
                  label: cursor.label,
                  path: "fallback",
                  ok: false,
                  error: jsErr instanceof Error ? jsErr.message : String(jsErr),
                });
              });
          }
        });
    } else {
      void wc
        .executeJavaScript(script, true)
        .then(() => {
          recordLiveTraceEvent({
            type: "cursor_event",
            ts: new Date().toISOString(),
            tabId: this.id,
            x,
            y,
            clicking,
            activity,
            label: cursor.label,
            path: "executeJS",
            ok: true,
          });
        })
        .catch((jsErr) => {
          recordLiveTraceEvent({
            type: "cursor_event",
            ts: new Date().toISOString(),
            tabId: this.id,
            x,
            y,
            clicking,
            activity,
            label: cursor.label,
            path: "executeJS",
            ok: false,
            error: jsErr instanceof Error ? jsErr.message : String(jsErr),
          });
        });
    }
  }

  private resolveHandBackWaiters(outcome: "resumed" | "released" | "aborted"): void {
    const waiters = this.handBackWaiters.splice(0);
    for (const resolve of waiters) {
      resolve(outcome);
    }
  }

  async waitForHandBack(signal?: AbortSignal): Promise<"resumed" | "released" | "aborted"> {
    if (this.released) return "released";
    if (this.pageControl.kind === "agent") return "resumed";
    if (signal?.aborted) return "aborted";
    return new Promise((resolve) => {
      const finish = (outcome: "resumed" | "released" | "aborted") => {
        signal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      const onAbort = () => {
        const idx = this.handBackWaiters.indexOf(finish);
        if (idx >= 0) this.handBackWaiters.splice(idx, 1);
        finish("aborted");
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.handBackWaiters.push(finish);
    });
  }

  /**
   * Pause AI drive for human takeover (`pauseDriveForUserTakeover(requestId)`):
   * 1. Flips pageControl to `user`
   * 2. Waits briefly for in-flight AgentDOM ops to settle cleanly
   * 3. Swaps listeners to `"takeover"` mode and hides the AI cursor
   */
  async pauseDriveForUserTakeover(requestId: string = crypto.randomUUID()): Promise<string | null> {
    if (this.released) return null;
    if (this.pageControl.kind === "user") {
      this.agentCursor = null;
      this.syncCursorOverlayToPage(null);
      return this.pageControl.agentId;
    }
    if (this.pageControl.kind === "sign-in") {
      const signedInReq = this.pageControl.requestId;
      if (this.takeOverPrivateSignIn(signedInReq)) {
        const after = this.drive.getPageControl();
        return after.kind === "user" ? after.agentId : null;
      }
    }
    const prev = this.pageControl;
    const moveRes = this.drive.move({ kind: "take-over", requestId });
    if (!moveRes.ok) return null;

    this.applyDriveTransition();
    const expectedControl = this.pageControl;
    const attempt = ++this.takeoverAttempt;

    const drained = await this.agentOperations.holdUntilIdle(
      () => this.shouldRestoreFailedTakeover(attempt),
      2_500,
    );

    if (
      !drained ||
      attempt !== this.takeoverAttempt ||
      this.released ||
      !samePageControl(this.pageControl, expectedControl)
    ) {
      if (this.drive.getPageControl().kind !== "user") {
        this.restoreFailedTakeover(attempt, prev);
        return null;
      }
    }

    await this.tabListenerService.prepareControlModeTransition("takeover", "takeover").catch(() => {});
    if (
      attempt !== this.takeoverAttempt ||
      this.released ||
      !samePageControl(this.pageControl, expectedControl)
    ) {
      this.restoreFailedTakeover(attempt, prev);
      return null;
    }

    this.agentCursor = null;
    this.syncCursorOverlayToPage(null);
    this.onSnapshotChanged();
    return moveRes.drive.control.agentId;
  }

  /**
   * Resume AI drive after user takeover (`resumeDriveAfterUserTakeover(requestId, finalCheck)`):
   * Runs mandatory hygiene check (`finalCheck`) BEFORE returning control to `"agent"`.
   */
  async resumeDriveAfterUserTakeover(
    requestId?: string,
    finalCheck?: () => Promise<boolean> | boolean,
  ): Promise<string | null> {
    if (this.released) return null;
    const cur = this.pageControl;
    if (cur.kind !== "user" && cur.kind !== "paused" && cur.kind !== "sign-in") return null;
    if (cur.kind === "user" && requestId && cur.requestId !== requestId) return null;

    await this.tabListenerService.prepareControlModeTransition("agent", "agent").catch(() => {});

    if (finalCheck) {
      let ok = false;
      try {
        ok = await finalCheck();
      } catch {
        ok = false;
      }
      if (!ok) {
        return null;
      }
    }

    let resumedAgentId: string | null = null;
    if (cur.kind === "user") {
      const res = this.drive.move({ kind: "hand-back", requestId: requestId ?? cur.requestId });
      if (!res.ok) return null;
      resumedAgentId = res.drive.control.agentId;
    } else if (cur.kind === "sign-in") {
      const req = requestId ?? cur.requestId;
      const res = this.drive.move({ kind: "finish-sign-in", requestId: req });
      if (!res.ok) return null;
      resumedAgentId = res.drive.control.agentId;
    } else {
      const driver = this.drive.getDriverId() ?? cur.agentId;
      const res = this.drive.move({ kind: "grant", driver, agentId: cur.agentId });
      if (!res.ok) return null;
      resumedAgentId = res.drive.control.agentId;
    }

    this.agentDOM.resetDiffState?.();
    this.agentOperations.resume();
    this.applyDriveTransition();
    this.resolveHandBackWaiters("resumed");
    return resumedAgentId;
  }

  beginPrivateSignIn(requestId: string): boolean {
    if (this.released) return false;
    const res = this.drive.move({ kind: "begin-sign-in", requestId });
    if (!res.ok) return false;
    this.agentOperations.hold();
    this.agentCursor = null;
    this.syncCursorOverlayToPage(null);
    this.applyDriveTransition();
    return true;
  }

  takeOverPrivateSignIn(requestId: string): boolean {
    if (this.released) return false;
    const res = this.drive.move({ kind: "take-over-sign-in", requestId });
    if (!res.ok) return false;
    this.agentCursor = null;
    this.syncCursorOverlayToPage(null);
    this.applyDriveTransition();
    return true;
  }

  async replaceDocumentWithCleanBlank(): Promise<boolean> {
    if (!this.view) return false;
    const wc = this.view.webContents;
    if (wc.isDestroyed()) return false;
    try {
      await wc.loadURL("about:blank");
      this.url = "about:blank";
      this.title = "Protected Reset";
      this.onSnapshotChanged();
      return wc.getURL() === "about:blank" || wc.getURL() === "";
    } catch {
      return false;
    }
  }

  finishPrivateSignIn(requestId: string): boolean {
    if (this.released) return false;
    const cur = this.pageControl;
    const res =
      cur.kind === "sign-in"
        ? this.drive.move({ kind: "finish-sign-in", requestId })
        : this.drive.move({ kind: "hand-back", requestId });
    if (!res.ok) return false;
    this.agentOperations.resume();
    this.applyDriveTransition();
    return true;
  }

  releaseAgentDrive(): void {
    this.drive.release();
    if (this.agentOperations.getAdmission() === "held") {
      try {
        this.agentOperations.resume();
      } catch {
        // Ignore if closing
      }
    }
    this.agentCursor = null;
    this.syncCursorOverlayToPage(null);
    this.resolveHandBackWaiters("released");
    this.applyDriveTransition();
    this.syncBackgroundThrottling();
  }

  private syncBackgroundThrottling(): void {
    const wc = this.view?.webContents;
    if (!wc || wc.isDestroyed() || typeof wc.setBackgroundThrottling !== "function") return;
    const keepAwake = shouldDisableBackgroundThrottling({
      visible: this.lastAppliedVisible === true,
      inPip: this.isInPip,
      audible: this.isAudible,
      agentControlled: resolveEffectiveControlMode(this.pageControl) !== "human",
      loading: this.isLoading,
    });
    wc.setBackgroundThrottling(!keepAwake);
  }

  setInPip(inPip: boolean): void {
    this.isInPip = inPip;
    if (!inPip) {
      this.lastAppliedVisible = null;
      this.lastAppliedBounds = null;
    }
    this.syncBackgroundThrottling();
    this.onSnapshotChanged();
  }

  setPwaCandidate(candidate?: PwaCandidate): void {
    this.pwaCandidate = candidate;
    this.onSnapshotChanged();
  }

  async toggleMediaPlayPause(): Promise<void> {
    const wc = this.getAliveWebContents();
    if (!wc || this.isInternalPage()) return;
    try {
      await wc.executeJavaScript(
        `(() => {
          const media = Array.from(document.querySelectorAll("video, audio"));
          const playing = media.find((m) => !m.paused);
          if (playing) { playing.pause(); return "paused"; }
          const target = media.find((m) => m.readyState > 0) || media[0];
          if (target) { target.play().catch(() => {}); return "playing"; }
          return "none";
        })()`,
        true,
      );
    } catch {
      // Ignore script execution errors
    }
  }

  getSnapshot(): TabSnapshot {
    const wc = this.getAliveWebContents();
    const canGoBack =
      this.navIndex > 0 ||
      Boolean(wc && !this.isInternalPage() && wc.navigationHistory.canGoBack());
    const canGoForward =
      (this.navIndex >= 0 && this.navIndex < this.navEntries.length - 1) ||
      Boolean(wc && !this.isInternalPage() && wc.navigationHistory.canGoForward());
    const control = this.pageControl;
    return {
      id: this.id,
      workspaceId: this.workspaceId,
      url: this.url,
      title: this.title,
      faviconUrl: this.faviconUrl,
      pwaCandidate: this.pwaCandidate,
      isLoading: this.isLoading,
      canGoBack,
      canGoForward,
      isAudioMuted: this.isAudioMuted,
      isAudible: this.isAudible,
      volume: this.volume,
      isPinned: this.isPinned,
      pageControl: control,
      effectiveMode: resolveEffectiveControlMode(control),
      agentMarker: pageAgentMarker(control),
      targetFps: this.targetFps,
      isWaitingForCaptcha: this.isWaitingForCaptcha,
      zoomFactor: this.zoomFactor,
      errorInfo: this.errorInfo,
      agentCursor: this.agentCursor,
      onionLocationUrl: this.onionLocationUrl,
      httpsUpgraded: this.httpsUpgraded,
      topThemeColor: this.topThemeColor,
      topThemeIsDark: this.topThemeIsDark,
      isHibernated: this.isHibernated,
      isInPip: this.isInPip,
      memoryMb: this.getMemoryMb(),
      isProtectedFromSleep: this.isProtectedFromSleep(),
      lastActiveAt: this.lastActiveAt,
    };
  }

  private clearTopThemeTimer(): void {
    if (this.topThemeTimer) {
      clearTimeout(this.topThemeTimer);
      this.topThemeTimer = null;
    }
  }

  private clearTopTheme(notify = true): void {
    this.clearTopThemeTimer();
    if (this.topThemeColor === null && this.topThemeIsDark === null) return;
    this.topThemeColor = null;
    this.topThemeIsDark = null;
    if (notify) {
      this.onSnapshotChanged();
    }
  }

  scheduleTopThemeSample(delayMs = 80): void {
    if (this.released || this.isHibernated || this.isInPip || !this.view) return;
    if (this.isInternalPage() || this.errorInfo !== null) {
      this.clearTopTheme(true);
      return;
    }
    if (this.lastAppliedVisible !== true) return;

    this.clearTopThemeTimer();
    const minIntervalMs = 120;
    const waitMs = Math.max(delayMs, minIntervalMs - (Date.now() - this.lastTopThemeSampleAt));

    this.topThemeTimer = setTimeout(() => {
      this.topThemeTimer = null;
      void this.sampleTopThemeNow();
    }, waitMs);
  }

  private async sampleTopThemeNow(): Promise<void> {
    if (
      this.released ||
      this.topThemeSampling ||
      this.isHibernated ||
      this.isInPip ||
      this.lastAppliedVisible !== true ||
      this.isInternalPage() ||
      this.errorInfo !== null
    ) {
      return;
    }
    const wc = this.getAliveWebContents();
    if (!wc) return;
    const width = Math.round(this.lastAppliedBounds?.width ?? 0);
    if (width < 100) return;

    this.topThemeSampling = true;
    this.lastTopThemeSampleAt = Date.now();
    try {
      const image = await wc.capturePage({
        x: 0,
        y: 0,
        width: Math.min(width, 1600),
        height: 6,
      });
      if (this.released || this.lastAppliedVisible !== true || this.isInternalPage() || image.isEmpty()) {
        return;
      }
      const size = image.getSize();
      const sampled = sampleTopStripThemeColor(image.toBitmap(), size.width, size.height);
      if (!sampled) return;
      if (sampled.color !== this.topThemeColor || sampled.isDark !== this.topThemeIsDark) {
        this.topThemeColor = sampled.color;
        this.topThemeIsDark = sampled.isDark;
        this.onSnapshotChanged();
      }
    } catch {
      // Ignore transient capturePage failures during navigation or resize
    } finally {
      this.topThemeSampling = false;
    }
  }

  private wireTopThemeListeners(wc: WebContents): void {
    wc.on("dom-ready", () => {
      this.scheduleTopThemeSample(140);
    });
    wc.on("did-finish-load", () => {
      this.scheduleTopThemeSample(70);
    });
    wc.on("did-navigate-in-page", (_ev, _url, isMainFrame) => {
      if (isMainFrame) {
        this.scheduleTopThemeSample(80);
      }
    });
    wc.on("did-start-navigation", (_ev, navUrl, isInPlace, isMainFrame) => {
      if (!isMainFrame || isInPlace) return;
      if (this.previewCaptureTimer) {
        clearTimeout(this.previewCaptureTimer);
        this.previewCaptureTimer = null;
      }
      this.clearCachedPreview();
      if (!navUrl || navUrl === "about:blank" || navUrl.startsWith("vizzard://") || navUrl.startsWith("browzzer://")) {
        this.clearTopTheme(true);
      }
    });
  }

  async destroy(): Promise<void> {
    if (this.released) return;
    this.released = true;
    this.clearTopThemeTimer();
    if (this.previewCaptureTimer) {
      clearTimeout(this.previewCaptureTimer);
      this.previewCaptureTimer = null;
    }
    this.agentDOM?.dispose();
    await this.tabListenerService.cleanup();
    try {
      if (this.view) {
        this.getWindow().contentView.removeChildView(this.view);
        const wc = this.view.webContents;
        if (wc && !wc.isDestroyed()) {
          this.adblock.setWebContentsAgentControlled(wc, false);
          wc.close();
        }
      }
    } catch {
      // View may already be torn down on window/tab close
    }
    this.view = null;
  }

  private applyDriveTransition(): void {
    const mode = resolveEffectiveControlMode(this.pageControl);
    const wc = this.getAliveWebContents();
    if (wc) {
      this.adblock.setWebContentsAgentControlled(wc, mode === "agent");
      try {
        wc.send("vizzard:agent-controlled-changed", mode === "agent");
      } catch {
        // Ignore if renderer frame is tearing down
      }
      if (mode === "agent" && !this.isInternalPage()) {
        const currentUrl = typeof wc.getURL === "function" ? wc.getURL() : this.url;
        const isProtectedAuth =
          isAuthOrIdentityFlowUrl(currentUrl) || isGoogleAuthCompanionUrl(currentUrl);
        if (!isProtectedAuth) {
          void wc.executeJavaScript(WITHOUT_PASSKEYS_SCRIPT, true).catch(() => {});
          const cdp = (this.agentDOM as unknown as { cdp?: { ensureAttached?: () => Promise<void>; send?: (m: string, p?: Record<string, unknown>) => Promise<unknown> } }).cdp;
          if (cdp?.ensureAttached && cdp?.send) {
            void cdp
              .ensureAttached()
              .then(() => registerWebMcpOnNewDocument(wc, (method, params) => cdp.send!(method, params)))
              .catch(() => {});
          }
        }
      }
    }
    this.tabListenerService.notifyModeChange(mode);
    this.syncAgentRenderingMode(true);
    this.syncControlPopupToPage();
    this.onSnapshotChanged();
  }

  private shouldRestoreFailedTakeover(attempt: number): boolean {
    return (
      !this.released &&
      attempt === this.takeoverAttempt &&
      this.pageControl.kind !== "user"
    );
  }

  private restoreFailedTakeover(attempt: number, prev: PageControl): void {
    if (attempt !== this.takeoverAttempt || this.released) return;
    if (prev.kind === "agent" && this.pageControl.kind === "user") {
      this.drive.move({ kind: "hand-back", requestId: this.pageControl.requestId });
      this.applyDriveTransition();
    }
  }

  private registerModeListeners(): void {
    const cspAndChooserListener: TabListener = {
      name: "AgentControlGuardListener",
      hasRelevantStateChanged: (prev, next) => prev !== next,
      up: () => {},
      down: () => {
        void this.agentDOM.disableFileChooserInterception();
      },
      handleStateChange: async (_prev, next) => {
        if (next === "agent") {
          await this.agentDOM.enableFileChooserInterception().catch(() => {});
          await this.agentDOM
            .setWithoutPasskeysInitScript?.(true, WITHOUT_PASSKEYS_SCRIPT)
            .catch(() => {});
        } else {
          this.agentDOM.resetDiffState();
          await this.agentDOM.disableFileChooserInterception().catch(() => {});
          await this.agentDOM
            .setWithoutPasskeysInitScript?.(false, WITHOUT_PASSKEYS_SCRIPT)
            .catch(() => {});
        }
      },
    };
    this.tabListenerService.addListener(cspAndChooserListener);
  }

  /**
   * Block non-http(s) protocol navigations that SPAs like Spotify trigger to
   * launch their native desktop app (e.g. `spotify:`, `intent://`, `fb-messenger://`).
   * Without this intercept, the click that SHOULD start playback instead fires a
   * `will-navigate` to `spotify://...` → Electron/Chromium fails to handle it →
   * the page shows a "Get the App" redirect banner and playback never starts.
   *
   * We cancel the protocol-launch navigation and optionally open it in the OS
   * handler as a fallback (shell.openExternal) only for explicitly safe schemes.
   */
  private registerProtocolGuard(): void {
    if (!this.view) return;
    const wc = this.view.webContents;

    wc.on("will-navigate", (event, navUrl) => {
      const sourceUrl = !wc.isDestroyed() ? wc.getURL() : this.currentUrl;
      const decision = classifyProtocolNavigation(navUrl, sourceUrl);
      if (decision !== "allow") {
        event.preventDefault();
        if (decision === "external") {
          void shell.openExternal(navUrl).catch(() => {});
        }
        return;
      }
      if (!navUrl.includes("#raw") && isStudioSupportedDocument(navUrl, { remoteOnlyRich: true })) {
        // P1-01: Do not auto-route untrusted web navigations/redirects into privileged Studio PDF parser.
        return;
      }
      if (!navUrl.includes("#raw") && isReaderSupportedDocument(navUrl, { remoteOnlyRich: true })) {
        // P1-01: Do not auto-route untrusted web navigations/redirects into privileged File Reader parser.
        return;
      }
      if (
        shouldAttemptHttpsUpgrade(navUrl, {
          enabled: this.isHttpsOnlyActive(),
          allowedHttpHosts: this.allowedHttpHosts,
        })
      ) {
        event.preventDefault();
        this.navigate(navUrl, navUrl);
        return;
      }
      this.syncNavigationUserAgent(navUrl);
    });

    wc.on("will-redirect", (event, navUrl, _isInPlace, isMainFrame) => {
      if (!isMainFrame) return;
      const sourceUrl = !wc.isDestroyed() ? wc.getURL() : this.currentUrl;
      if (classifyProtocolNavigation(navUrl, sourceUrl) !== "allow") {
        event.preventDefault();
        return;
      }
      if (
        shouldAttemptHttpsUpgrade(navUrl, {
          enabled: this.isHttpsOnlyActive(),
          allowedHttpHosts: this.allowedHttpHosts,
        })
      ) {
        event.preventDefault();
        this.navigate(navUrl, navUrl);
        return;
      }
      this.syncNavigationUserAgent(navUrl);
    });
  }

  private crashRetryTimestamps: number[] = [];

  private wireWebContentsEvents(): void {
    if (!this.view) return;
    const wc = this.view.webContents;
    // Account for Electron internal lifecycle hooks plus transient waitForTabReady listeners during redirects.
    if (
      typeof wc.getMaxListeners === "function" &&
      typeof wc.setMaxListeners === "function" &&
      wc.getMaxListeners() === 10
    ) {
      wc.setMaxListeners(16);
    }

    const syncAudibleState = () => {
      if (this.released || wc.isDestroyed()) return;
      const next = wc.isCurrentlyAudible();
      if (next !== this.isAudible) {
        this.isAudible = next;
        this.syncBackgroundThrottling();
        this.onSnapshotChanged();
      } else {
        this.syncBackgroundThrottling();
      }
    };

    // ── Crash recovery ───────────────────────────────────────────────────
    // YouTube / Spotify trigger GPU-intensive video/audio pipelines.
    // Auto-reload cleanly up to 2 times in a 15s window; stop if a page crash-loops.
    wc.on("render-process-gone", (_event, details) => {
      if (this.released) return;
      // "clean-exit" means the tab was intentionally closed — don't reload.
      if (details.reason === "clean-exit") return;
      const now = Date.now();
      this.crashRetryTimestamps = this.crashRetryTimestamps.filter((ts) => now - ts < 15_000);
      this.crashRetryTimestamps.push(now);
      if (this.crashRetryTimestamps.length > 2) {
        this.isLoading = false;
        this.errorInfo = describeNavigationError(`RENDERER_${details.reason.toUpperCase()}`, this.url);
        this.onSnapshotChanged();
        return;
      }
      console.warn(`[Vizzard] Tab ${this.id} renderer gone (${details.reason}). Reloading...`);
      // Brief delay so GPU process has time to recover before we request a new frame
      setTimeout(() => {
        if (this.released || wc.isDestroyed()) return;
        try {
          if (this.isInternalPage()) {
            void wc.loadURL("about:blank").catch(() => {});
          } else {
            const targetUrl = this.url;
            void this.syncNavigationUserAgent(targetUrl).finally(() => {
              if (!this.released && this.url === targetUrl && !wc.isDestroyed()) {
                void wc.loadURL(targetUrl).catch(() => {});
              }
            });
          }
        } catch {
          // Ignore if the WebContents is already cleaning up
        }
      }, 500);
    });

    wc.on("unresponsive", () => {
      if (this.released) return;
      // Don't force-kill — give the page 10 s to recover on its own
      // (heavy video decoding can legitimately block for a few seconds).
      // If it's still unresponsive the user can reload manually via the UI.
      console.warn(`[Vizzard] Tab ${this.id} became unresponsive.`);
    });

    wc.on("responsive", () => {
      if (this.released) return;
      console.info(`[Vizzard] Tab ${this.id} responsive again.`);
    });

    wc.on("did-start-navigation", (_ev, navUrl, isInPlace, isMainFrame) => {
      if (!isMainFrame || isInPlace || this.isInternalPage()) return;
      this.clearCachedPreview();
      this.syncNavigationUserAgent(navUrl);
      this.onionLocationUrl = undefined;
      this.lastHttpStatus = null;
      try {
        const nextHost = new URL(navUrl).hostname;
        const prevHost = this.url.startsWith("http") ? new URL(this.url).hostname : "";
        if (nextHost && nextHost !== prevHost) {
          this.faviconUrl = undefined;
          this.faviconSourceUrl = undefined;
        }
      } catch {
        this.faviconUrl = undefined;
        this.faviconSourceUrl = undefined;
      }
      if (!this.isLoading) {
        this.isLoading = true;
        this.onSnapshotChanged();
      }
    });

    wc.on("did-start-loading", () => {
      if (this.isInternalPage() || this.isLoading) return;
      this.isLoading = true;
      this.onSnapshotChanged();
    });

    const updateFaviconFromSource = (rawFaviconUrl: string, fallbacks: string[] = []) => {
      if (!rawFaviconUrl || rawFaviconUrl === this.faviconSourceUrl || this.released) return;
      this.faviconSourceUrl = rawFaviconUrl;
      const isIncog = isIncognitoWorkspace(this.workspaceId);
      const sesFetch =
        !wc.isDestroyed() && wc.session && typeof wc.session.fetch === "function"
          ? (wc.session.fetch.bind(wc.session) as unknown as typeof fetch)
          : undefined;
      const wsNetCfg = this.getSettings().networkConfig;
      const wsVpnActive =
        isIncog ||
        Boolean(wsNetCfg?.vpnMode && wsNetCfg.vpnMode !== "off") ||
        wsNetCfg?.proxyMode === "manual";
      const opts = {
        sessionFetch: sesFetch,
        vpnActive: wsVpnActive,
        isIncognito: isIncog,
        workspaceId: this.workspaceId,
      };
      void (async () => {
        const tried = new Set<string>();
        for (const candidate of [rawFaviconUrl, ...fallbacks]) {
          if (!candidate || tried.has(candidate)) continue;
          tried.add(candidate);
          const dataUrl = await resolveFaviconToDataUrl(candidate, opts);
          if (dataUrl) return dataUrl;
        }
        return resolveFaviconForPage({ pageUrl: this.url }, opts);
      })().then((dataUrl) => {
        if (this.released || this.faviconSourceUrl !== rawFaviconUrl) return;
        if (dataUrl && dataUrl !== this.faviconUrl) {
          this.faviconUrl = dataUrl;
          this.onSnapshotChanged();
        }
      });
    };

    const probeDomFavicons = () => {
      if (this.faviconSourceUrl || this.released || this.isInternalPage() || wc.isDestroyed()) return;
      const liveUrl = typeof wc.getURL === "function" ? wc.getURL() : this.url;
      if (isAuthOrIdentityFlowUrl(liveUrl) || isGoogleAuthCompanionUrl(liveUrl)) return;
      void wc
        .executeJavaScript(
          `(() => {
            const links = Array.from(document.querySelectorAll('link[rel~="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]'));
            const hrefs = links.map((l) => l && l.href ? l.href : '').filter(Boolean);
            if (hrefs.length === 0 && (location.protocol === 'http:' || location.protocol === 'https:')) {
              hrefs.push(location.origin + '/favicon.ico');
            }
            return hrefs;
          })()`,
          true,
        )
        .then((hrefs: string[]) => {
          const picked = pickPreferredFaviconUrl(Array.isArray(hrefs) ? hrefs : []);
          if (picked && !this.faviconSourceUrl) {
            updateFaviconFromSource(picked);
          }
        })
        .catch(() => {});
    };

    wc.on("dom-ready", () => {
      if (this.isInternalPage() || this.errorInfo) return;
      const currentUrl = wc.getURL();
      const isProtectedAuth =
        isAuthOrIdentityFlowUrl(currentUrl) || isGoogleAuthCompanionUrl(currentUrl);
      if (this.pageControl.kind === "agent" && !isProtectedAuth) {
        try {
          wc.send("vizzard:agent-controlled-changed", true);
        } catch {
          // Ignore if renderer frame is tearing down
        }
        void wc.executeJavaScript(WITHOUT_PASSKEYS_SCRIPT, true).catch(() => {});
      }
      this.onDomReady(this.workspaceId, wc, currentUrl);
      void this.adblock.applyPageProtections(wc, currentUrl);
      this.applySavedSiteZoom(currentUrl);
      if (this.volume < 0.999) {
        this.applyVolumeToWebContents();
      }
      if (!isProtectedAuth) {
        probeDomFavicons();
      }
    });

    wc.on("did-finish-load", () => {
      if (!this.isInternalPage() && !this.errorInfo) {
        const pageUrl = wc.getURL();
        const isProtectedAuth =
          isAuthOrIdentityFlowUrl(pageUrl) || isGoogleAuthCompanionUrl(pageUrl);
        if (!isProtectedAuth) {
          void installWebMcpOnWebContents(wc);
          probeDomFavicons();
        }
        this.applyMobileEmulation();
        if (resolveEffectiveControlMode(this.pageControl) !== "human") {
          this.syncControlPopupToPage();
        }
        if (!isProtectedAuth && !this.onionLocationUrl && pageUrl.startsWith("https://")) {
          void wc
            .executeJavaScript(
              `document.querySelector('meta[http-equiv="onion-location" i]')?.getAttribute("content") || ""`,
              true,
            )
            .then((rawMeta: string) => {
              const onionUrl = parseOnionLocationHeader(rawMeta, pageUrl);
              if (onionUrl) {
                this.setOnionLocation(onionUrl, pageUrl);
              }
            })
            .catch(() => {});
        }
      }
      if (this.isLoading && !wc.isLoadingMainFrame()) {
        this.isLoading = false;
        this.onSnapshotChanged();
      }
    });

    wc.on("did-stop-loading", () => {
      if (this.isLoading) {
        this.isLoading = false;
        this.onSnapshotChanged();
      }
      syncAudibleState();
      if (
        this.lastAppliedVisible === true &&
        !this.isInternalPage() &&
        !this.errorInfo &&
        !isIncognitoWorkspace(this.workspaceId) &&
        !this.agentDOM.isPrivateDocumentLocked()
      ) {
        if (this.previewCaptureTimer) {
          clearTimeout(this.previewCaptureTimer);
        }
        this.previewCaptureTimer = setTimeout(() => {
          this.previewCaptureTimer = null;
          if (!this.released && this.lastAppliedVisible === true) {
            void this.capturePreview({ maxAgeMs: 4000 });
          }
        }, 350);
      }
    });

    wc.on("did-fail-load", (_ev, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || this.isInternalPage()) return;
      if (errorCode === -3) {
        if (this.isLoading && !wc.isLoadingMainFrame()) {
          this.isLoading = false;
          this.onSnapshotChanged();
        }
        return;
      }
      const failedTarget = validatedURL || this.url;
      if (this.pendingHttpsUpgrade && failedTarget === this.pendingHttpsUpgrade.upgradedHttpsUrl) {
        const originalHttp = this.pendingHttpsUpgrade.originalHttpUrl;
        this.pendingHttpsUpgrade = null;
        this.httpsUpgraded = false;
        this.isLoading = false;
        this.errorInfo = describeHttpsOnlyBlockedError(originalHttp, errorDescription);
        this.onSnapshotChanged();
        return;
      }
      if (!this.fallbackSearchActive) {
        const searchUrl = resolveUnreachableDomainSearchUrl(
          errorDescription,
          failedTarget,
          this.lastRawNavigationInput,
          this.getSettings().searchEngine,
        );
        if (searchUrl) {
          this.navigate(searchUrl, undefined, true);
          return;
        }
      }
      this.isLoading = false;
      this.errorInfo = describeNavigationError(errorDescription, failedTarget);
      this.onSnapshotChanged();
    });

    wc.on("found-in-page", (_ev, result) => {
      this.onFoundInPage(this.id, result.activeMatchOrdinal, result.matches);
    });

    wc.on("page-title-updated", (_ev, title) => {
      if (this.isInternalPage()) return;
      const nextTitle = title || this.url;
      if (nextTitle === this.title) return;
      this.title = nextTitle;
      this.onSnapshotChanged();
    });

    wc.on("page-favicon-updated", (_ev, favicons) => {
      if (this.isInternalPage() || favicons.length === 0) return;
      const preferred = pickPreferredFaviconUrl(favicons);
      if (preferred) {
        updateFaviconFromSource(preferred, favicons.filter((u) => u !== preferred));
      }
    });

    wc.on("did-navigate", (_ev, navUrl) => {
      this.lastActiveAt = Date.now();
      this.agentDOM?.resetDiffState();
      if (navUrl === "about:blank" && (this.isInternalPage() || this.pendingBlankBootstrap)) return;
      if (this.pendingHttpsUpgrade && navUrl === this.pendingHttpsUpgrade.upgradedHttpsUrl) {
        this.pendingHttpsUpgrade = null;
      } else if (!navUrl.startsWith("https://")) {
        this.httpsUpgraded = false;
      }
      this.errorInfo = null;
      this.url = navUrl;
      this.title = wc.getTitle() || navUrl;
      this.recordNavEntry(navUrl);
      this.applySavedSiteZoom(navUrl);
      applyTabWebRtcPolicy(wc, {
        workspaceId: this.workspaceId,
        networkConfig: this.getSettings().networkConfig,
        url: navUrl,
      });
      this.onNavigationCommitted(this.id, navUrl, this.title);
      this.onSnapshotChanged();
    });

    wc.on("did-navigate-in-page", (_ev, navUrl, isMainFrame) => {
      this.lastActiveAt = Date.now();
      if (!isMainFrame || this.isInternalPage()) return;
      const urlChanged = this.url !== navUrl;
      const nextTitle = wc.getTitle() || navUrl;
      this.errorInfo = null;
      this.url = navUrl;
      this.title = nextTitle;
      if (urlChanged) {
        this.recordNavEntry(navUrl);
        applyTabWebRtcPolicy(wc, {
          workspaceId: this.workspaceId,
          networkConfig: this.getSettings().networkConfig,
          url: navUrl,
        });
      }
      this.onNavigationCommitted(this.id, navUrl, nextTitle);
      if (urlChanged) {
        this.onSnapshotChanged();
      }
    });

    wc.on("media-started-playing", () => {
      syncAudibleState();
      setTimeout(syncAudibleState, 120);
    });
    wc.on("media-paused", () => {
      syncAudibleState();
      setTimeout(syncAudibleState, 80);
    });

    wc.on("enter-html-full-screen", () => {
      if (this.isAgentActivelyControlling()) {
        // Prevent accidental agent clicks on fullscreen icons from stretching the window and shifting coordinates
        if (!wc.isDestroyed()) {
          void wc
            .executeJavaScript("document.fullscreenElement && document.exitFullscreen().catch(() => {})", true)
            .catch(() => {});
        }
        return;
      }
      this.htmlFullscreen = true;
      this.onHtmlFullscreenChanged(this.id, true);
    });
    wc.on("leave-html-full-screen", () => {
      this.htmlFullscreen = false;
      this.onHtmlFullscreenChanged(this.id, false);
    });

    wc.on("will-prevent-unload", (event) => {
      const win = this.getWindow();
      if (!win || win.isDestroyed()) return;
      const choice = dialog.showMessageBoxSync(win, {
        type: "question",
        buttons: ["Stay on Page", "Leave Page"],
        defaultId: 0,
        cancelId: 0,
        title: "Leave site?",
        message: "Changes you made may not be saved.",
      });
      if (choice === 1) {
        event.preventDefault();
      }
    });

    wc.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return;
      if (this.onShortcutInput(this.id, input)) {
        event.preventDefault();
      }
    });

    wc.on("context-menu", (_ev, params) => {
      if (this.released || wc.isDestroyed() || this.isInternalPage()) return;
      popupTabContextMenu({
        wc,
        params,
        tab: this,
        getWindow: this.getWindow,
        searchEngine: this.getSettings().searchEngine,
        onOpenUrl: (targetUrl, split) => {
          this.onOpenUrlInTab(targetUrl, this.workspaceId, split);
        },
      });
    });
  }
}

export class TabPoolManager {
  private readonly tabs = new Map<string, TabRuntime>();
  private readonly tabOrder: string[] = [];
  private readonly closedTabs: Array<{ url: string; title: string; workspaceId: string }> = [];
  private activeTabId: string | null = null;
  private splitTabId: string | null = null;
  private groupedTabIds: string[] = [];
  private groupLayout: GroupLayoutPreset = "auto";
  private groupRatios: GroupRatios = { col: 0.5, row: 0.5 };
  private tabGroups: TabGroupRecord[] = [];
  private activeGroupId: string | null = null;
  private dragPreviewHidden = false;
  private bootSplashHidden = false;
  private dragPreviewSeq = 0;
  private activeCompanionVariant = "mira";
  private companionFramesByVariant = new Map<string, Record<string, string[]>>();
  private overlayCallbacks?: {
    onTakeOver?: (tabId: string) => void;
    onHandBack?: (tabId: string) => void;
    onStop?: (tabId: string) => void;
  };
  private viewportBounds: {
    primary: LayoutViewportRect;
    secondary: LayoutViewportRect | null;
    panes: LayoutViewportRect[];
  } = {
    primary: { x: 240, y: 84, width: 760, height: 680 },
    secondary: null,
    panes: [],
  };

  private readonly window: BrowserWindow;
  private readonly tabPreloadPath: string;
  private readonly adblock: AdblockEngine;
  private readonly getSettings: (workspaceId?: string) => BrowserSettings;
  private readonly getActiveWorkspaceId: () => string;
  private readonly resolveSession?: (workspaceId: string) => Session;
  private readonly onTabsChanged: () => void;
  private readonly onNavigationCommitted: (tabId: string, url: string, title: string) => void;
  private readonly onZoomPersisted: (siteKey: string, factor: number, workspaceId: string) => void;
  private readonly onFoundInPage: (tabId: string, activeMatch: number, totalMatches: number) => void;
  private readonly onHtmlFullscreenChanged: (tabId: string, entering: boolean) => void;
  private readonly onShortcutInput: (tabId: string, input: Input) => boolean;
  private readonly onBrowseTimeTick: (domain: string, durationMs: number, faviconUrl?: string, workspaceId?: string) => void;
  private readonly onBrowseVisit: (domain: string, faviconUrl?: string, workspaceId?: string) => void;
  private readonly onWorkspaceFocused?: (workspaceId: string) => void;
  private readonly onDomReady?: (workspaceId: string, wc: WebContents, url: string) => void;
  private readonly onPeekStateChanged?: (state: PeekState) => void;
  private readonly onLastIncognitoTabClosed?: () => void;
  private readonly isHttpsOnlyEnabled?: (workspaceId: string) => boolean;
  private readonly isAutoOnionActive?: (workspaceId: string) => boolean;
  private readonly onActiveTabChanged?: (prevTabId: string | null, nextTabId: string | null) => void;
  private lastNotifiedActiveTabId: string | null = null;
  private readonly allowedHttpHostsByWorkspace = new Map<string, Set<string>>();
  private peekView: WebContentsView | null = null;
  private peekWorkspaceId: string | null = null;
  private peekBounds: LayoutViewportRect | null = null;
  private readonly popupWcByWorkspace = new Map<string, Set<WebContents>>();
  private peekState: PeekState = {
    isOpen: false,
    url: "",
    title: "",
    isLoading: false,
    sourceTabId: null,
  };
  private readonly lastActiveTabByWorkspace = new Map<string, string>();
  private readonly lastActiveGroupByWorkspace = new Map<string, string>();
  private snapshotSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private hibernationTimer: ReturnType<typeof setInterval> | null = null;
  // Browse time tracking: timestamp and domain when the current active tab gained focus
  private activeTabFocusedAt: number | null = null;
  private activeBrowseDomain: string | null = null;

  private scheduleSnapshotSync(): void {
    if (this.snapshotSyncTimer || this.window.isDestroyed()) return;
    this.snapshotSyncTimer = setTimeout(() => {
      this.snapshotSyncTimer = null;
      if (this.window.isDestroyed()) return;
      this.relayout();
      this.onTabsChanged();
    }, 32);
  }

  private emitActiveTabChange(): void {
    if (this.lastNotifiedActiveTabId === this.activeTabId) return;
    const prev = this.lastNotifiedActiveTabId;
    this.lastNotifiedActiveTabId = this.activeTabId;
    this.onActiveTabChanged?.(prev, this.activeTabId);
  }

  constructor(opts: {
    window: BrowserWindow;
    tabPreloadPath: string;
    adblock: AdblockEngine;
    getSettings: (workspaceId?: string) => BrowserSettings;
    getActiveWorkspaceId: () => string;
    resolveSession?: (workspaceId: string) => Session;
    onTabsChanged: () => void;
    onNavigationCommitted: (tabId: string, url: string, title: string) => void;
    onZoomPersisted: (siteKey: string, factor: number, workspaceId: string) => void;
    onFoundInPage: (tabId: string, activeMatch: number, totalMatches: number) => void;
    onHtmlFullscreenChanged?: (tabId: string, entering: boolean) => void;
    onShortcutInput?: (tabId: string, input: Input) => boolean;
    onBrowseTimeTick?: (domain: string, durationMs: number, faviconUrl?: string, workspaceId?: string) => void;
    onBrowseVisit?: (domain: string, faviconUrl?: string, workspaceId?: string) => void;
    onWorkspaceFocused?: (workspaceId: string) => void;
    onDomReady?: (workspaceId: string, wc: WebContents, url: string) => void;
    onPeekStateChanged?: (state: PeekState) => void;
    onLastIncognitoTabClosed?: () => void;
    isHttpsOnlyEnabled?: (workspaceId: string) => boolean;
    isAutoOnionActive?: (workspaceId: string) => boolean;
    onActiveTabChanged?: (prevTabId: string | null, nextTabId: string | null) => void;
  }) {
    this.window = opts.window;
    this.tabPreloadPath = opts.tabPreloadPath;
    this.adblock = opts.adblock;
    this.getSettings = opts.getSettings;
    this.getActiveWorkspaceId = opts.getActiveWorkspaceId;
    this.resolveSession = opts.resolveSession;
    this.onTabsChanged = opts.onTabsChanged;
    this.onNavigationCommitted = opts.onNavigationCommitted;
    this.onZoomPersisted = opts.onZoomPersisted;
    this.onFoundInPage = opts.onFoundInPage;
    this.onHtmlFullscreenChanged = opts.onHtmlFullscreenChanged ?? (() => {});
    this.onShortcutInput = opts.onShortcutInput ?? (() => false);
    this.onBrowseTimeTick = opts.onBrowseTimeTick ?? (() => {});
    this.onBrowseVisit = opts.onBrowseVisit ?? (() => {});
    this.onWorkspaceFocused = opts.onWorkspaceFocused;
    this.onDomReady = opts.onDomReady;
    this.onPeekStateChanged = opts.onPeekStateChanged;
    this.onLastIncognitoTabClosed = opts.onLastIncognitoTabClosed;
    this.isHttpsOnlyEnabled = opts.isHttpsOnlyEnabled;
    this.isAutoOnionActive = opts.isAutoOnionActive;
    this.onActiveTabChanged = opts.onActiveTabChanged;
    this.window.once("closed", () => {
      this.closePeek();
      this.flushBrowseTime(); // flush remaining time on window close
      this.stopHibernationSweep();
      if (this.snapshotSyncTimer) {
        clearTimeout(this.snapshotSyncTimer);
        this.snapshotSyncTimer = null;
      }
    });
  }

  startHibernationSweep(getTimeoutMs: () => number): void {
    if (this.hibernationTimer) {
      clearInterval(this.hibernationTimer);
    }
    this.hibernationTimer = setInterval(() => {
      const timeoutMs = getTimeoutMs();
      if (timeoutMs <= 0) return;
      const skipIds = new Set(
        [
          this.activeTabId,
          this.splitTabId,
          ...this.groupedTabIds,
        ].filter(Boolean) as string[],
      );
      for (const tab of this.tabs.values()) {
        if (skipIds.has(tab.id)) continue;
        if (tab.isHibernated) continue;
        if (tab.isProtectedFromSleep()) continue;
        if (Date.now() - tab.lastActiveAt > timeoutMs) {
          tab.hibernate();
        }
      }
    }, 60_000);
  }

  stopHibernationSweep(): void {
    if (this.hibernationTimer) {
      clearInterval(this.hibernationTimer);
      this.hibernationTimer = null;
    }
  }

  private extractTrackableDomain(tab: TabRuntime | undefined): string | null {
    if (!tab || tab.isInternalPage()) return null;
    try {
      const parsed = new URL(tab.currentUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      const host = parsed.hostname.replace(/^www\./, "").trim().toLowerCase();
      return host || null;
    } catch {
      return null;
    }
  }

  /** Record accumulated time for the currently active tab, then reset the clock. */
  private flushBrowseTime(): void {
    if (this.activeTabFocusedAt === null) return;
    const elapsed = Math.min(Date.now() - this.activeTabFocusedAt, 15_000);
    this.activeTabFocusedAt = null;
    if (elapsed < 1000) return; // ignore sub-second blips
    const tab = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
    const domain = this.activeBrowseDomain ?? this.extractTrackableDomain(tab);
    if (tab && domain) {
      this.onBrowseTimeTick(domain, elapsed, tab.currentFaviconUrl, tab.workspaceId);
    }
  }

  /** Pause browse time tracking when the main window blurs or minimizes. */
  pauseBrowseTime(): void {
    this.flushBrowseTime();
  }

  /** Resume browse time tracking when the main window regains focus. */
  resumeBrowseTime(): void {
    const tab = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
    if (!tab) {
      this.activeTabFocusedAt = null;
      this.activeBrowseDomain = null;
      return;
    }
    this.activeTabFocusedAt = Date.now();
    this.activeBrowseDomain = this.extractTrackableDomain(tab);
  }

  /** Periodically commit elapsed browse time on the active tab without un-focusing it. */
  tickBrowseTime(): void {
    if (!this.window || this.window.isDestroyed() || !this.window.isFocused() || this.window.isMinimized()) {
      this.pauseBrowseTime();
      return;
    }
    const tab = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
    const currentDomain = this.extractTrackableDomain(tab);
    if (!tab || !currentDomain) {
      this.activeTabFocusedAt = null;
      this.activeBrowseDomain = null;
      return;
    }
    const now = Date.now();
    if (this.activeTabFocusedAt === null) {
      this.activeTabFocusedAt = now;
      this.activeBrowseDomain = currentDomain;
      this.onBrowseVisit(currentDomain, tab.currentFaviconUrl, tab.workspaceId);
      return;
    }
    // If the user navigated to a new domain in the same tab, log the visit and switch clocks cleanly.
    if (this.activeBrowseDomain && this.activeBrowseDomain !== currentDomain) {
      const prevElapsed = Math.min(now - this.activeTabFocusedAt, 15_000);
      if (prevElapsed >= 1000) {
        this.onBrowseTimeTick(this.activeBrowseDomain, prevElapsed, undefined, tab.workspaceId);
      }
      this.activeTabFocusedAt = now;
      this.activeBrowseDomain = currentDomain;
      this.onBrowseVisit(currentDomain, tab.currentFaviconUrl, tab.workspaceId);
      return;
    }
    const elapsed = Math.min(now - this.activeTabFocusedAt, 15_000);
    if (elapsed < 3000) return; // tick in 3s+ chunks
    this.activeTabFocusedAt = now;
    this.activeBrowseDomain = currentDomain;
    this.onBrowseTimeTick(currentDomain, elapsed, tab.currentFaviconUrl, tab.workspaceId);
  }

  /** Call when the active tab changes or a navigation commits to a new domain. */
  private startBrowseTimeClock(tab: TabRuntime): void {
    const domain = this.extractTrackableDomain(tab);
    this.activeBrowseDomain = domain;
    if (!domain || !this.window || this.window.isDestroyed() || !this.window.isFocused() || this.window.isMinimized()) {
      this.activeTabFocusedAt = null;
      return;
    }
    this.activeTabFocusedAt = Date.now();
    this.onBrowseVisit(domain, tab.currentFaviconUrl, tab.workspaceId);
  }

  setCompanionVariant(variant: string): void {
    this.activeCompanionVariant = variant || "mira";
    for (const tab of this.tabs.values()) {
      tab.refreshOverlayUi();
    }
  }

  setCompanionFrames(variant: string, frames: Record<string, string[]>): void {
    if (!variant || !frames) return;
    this.companionFramesByVariant.set(variant, frames);
    if (variant === this.activeCompanionVariant) {
      for (const tab of this.tabs.values()) {
        tab.refreshOverlayUi();
      }
    }
  }

  setOverlayCallbacks(callbacks: {
    onTakeOver?: (tabId: string) => void;
    onHandBack?: (tabId: string) => void;
    onStop?: (tabId: string) => void;
  }): void {
    this.overlayCallbacks = callbacks;
  }

  setCompanionActivity(activity: CursorCompanionActivity, tabId?: string): void {
    if (tabId) {
      this.tabs.get(tabId)?.setCompanionActivity(activity);
      return;
    }
    for (const tab of this.tabs.values()) {
      if (tab.isAgentActivelyControlling()) {
        tab.setCompanionActivity(activity);
      }
    }
  }

  createTab(opts: {
    url?: string;
    workspaceId?: string;
    focus?: boolean;
    controlledByAgent?: { sessionId: string; agentId: string };
    initialTitle?: string;
    initialFaviconUrl?: string;
    isPinned?: boolean;
    startHibernated?: boolean;
  } = {}): TabRuntime {
    const id = `tab-${crypto.randomUUID().slice(0, 8)}`;
    const workspaceId = opts.workspaceId || this.getActiveWorkspaceId();
    const normalized = opts.url
      ? normalizeNavigationInput(opts.url, this.getSettings(workspaceId).searchEngine)
      : "vizzard://newtab";

    const runtime = new TabRuntime({
      id,
      workspaceId,
      initialUrl: normalized,
      initialTitle: opts.initialTitle,
      initialFaviconUrl: opts.initialFaviconUrl,
      isPinned: opts.isPinned,
      startHibernated: opts.startHibernated,
      preloadPath: this.tabPreloadPath,
      adblock: this.adblock,
      getWindow: () => this.window,
      getSettings: () => this.getSettings(workspaceId),
      resolveSession: this.resolveSession,
      onDomReady: this.onDomReady,
      allowedHttpHosts: (() => {
        let set = this.allowedHttpHostsByWorkspace.get(workspaceId);
        if (!set) {
          set = new Set<string>();
          this.allowedHttpHostsByWorkspace.set(workspaceId, set);
        }
        return set;
      })(),
      getCompanionVariant: () => this.activeCompanionVariant,
      getCompanionFrames: () => this.companionFramesByVariant.get(this.activeCompanionVariant),
      onOverlayAction: (tabId, action) => {
        if (action.type === "take-over") this.overlayCallbacks?.onTakeOver?.(tabId);
        else if (action.type === "hand-back") this.overlayCallbacks?.onHandBack?.(tabId);
        else if (action.type === "stop") this.overlayCallbacks?.onStop?.(tabId);
      },
      isHttpsOnlyActive: () => this.isHttpsOnlyEnabled?.(workspaceId) ?? false,
      isTorAutoOnionActive: () => this.isAutoOnionActive?.(workspaceId) ?? false,
      onSetupView: (rt, view) => {
        view.webContents.setWindowOpenHandler(({ url, features, disposition }) => {
          const decision = classifyWindowOpenRequest({ url, features, disposition });
          if (!decision.allowed) {
            return { action: "deny" };
          }
          if (decision.openAsPopup) {
            const isBlankPopup = !url || /^about:blank([#?].*)?$/i.test(url.trim());
            const skipPreload =
              isBlankPopup ||
              isGoogleAuthSignInUrl(url) ||
              isAuthOrIdentityFlowUrl(url) ||
              isGoogleAuthCompanionUrl(url);
            return {
              action: "allow",
              overrideBrowserWindowOptions: buildPopupBrowserWindowOptions({
                width: decision.width,
                height: decision.height,
                session: rt.view?.webContents.session,
                ...(skipPreload ? {} : { preload: this.tabPreloadPath }),
              }),
            };
          }

          const focus = disposition !== "background-tab";
          this.createTab({ url, workspaceId: rt.workspaceId, focus });
          return { action: "deny" };
        });

        view.webContents.on("did-create-window", (childWindow, details) => {
          const strict = shouldUseStrictWebRtc(
            rt.workspaceId,
            this.getSettings(rt.workspaceId).networkConfig,
          );
          const popupUrl = details?.url || "";
          const isBlankPopup = !popupUrl || /^about:blank([#?].*)?$/i.test(popupUrl.trim());
          const isGoogleAuthPopup = isGoogleAuthSignInUrl(popupUrl);
          const isAuthPopup =
            isGoogleAuthPopup ||
            isAuthOrIdentityFlowUrl(popupUrl) ||
            isGoogleAuthCompanionUrl(popupUrl);
          const openerUa = rt.view && !rt.view.webContents.isDestroyed()
            ? rt.view.webContents.getUserAgent()
            : "";
          const popupUserAgent =
            isAuthPopup || isBlankPopup
              ? isGoogleAuthPopup && getGoogleAuthUserAgentMode() === "firefox"
                ? getGoogleAuthFirefoxUserAgent(process.platform, openerUa)
                : rt.userAgent || sanitizeDesktopChromeUserAgent(openerUa)
              : openerUa || rt.userAgent;
          attachPopupWindowHandlers(childWindow, {
            initialUrl: popupUrl,
            userAgent: popupUserAgent,
            session: rt.view?.webContents.session,
            ...(isAuthPopup || isBlankPopup ? {} : { preload: this.tabPreloadPath }),
            webrtcStrict: strict,
            onTrackPopupWebContents: (popupWc) => {
              let set = this.popupWcByWorkspace.get(rt.workspaceId);
              if (!set) {
                set = new Set();
                this.popupWcByWorkspace.set(rt.workspaceId, set);
              }
              set.add(popupWc);
              popupWc.once("destroyed", () => {
                set?.delete(popupWc);
              });
            },
            onOpenInTab: (targetUrl, background) => {
              this.createTab({ url: targetUrl, workspaceId: rt.workspaceId, focus: !background });
            },
          });
        });

        // If a page closes itself via window.close() or crashes, evict it from the pool cleanly
        view.webContents.once("destroyed", () => {
          if (!rt.isHibernated && this.tabs.has(id) && !this.window.isDestroyed()) {
            void this.closeTab(id);
          }
        });
      },
      onZoomPersisted: this.onZoomPersisted,
      onFoundInPage: this.onFoundInPage,
      onSnapshotChanged: () => {
        this.scheduleSnapshotSync();
      },
      onNavigationCommitted: (tId, url, title) => this.onNavigationCommitted(tId, url, title),
      onHtmlFullscreenChanged: this.onHtmlFullscreenChanged,
      onShortcutInput: this.onShortcutInput,
      onOpenUrlInTab: (targetUrl, targetWorkspaceId, split) => {
        const created = this.createTab({
          url: targetUrl,
          workspaceId: targetWorkspaceId,
          focus: !split,
        });
        if (split) {
          this.splitTabId = created.id;
          this.relayout();
          this.onTabsChanged();
        }
      },
    });

    this.tabs.set(id, runtime);
    this.tabOrder.push(id);

    if (opts.controlledByAgent) {
      runtime.driveForAgent(opts.controlledByAgent.sessionId, opts.controlledByAgent.agentId);
    }

    if (opts.focus !== false || (!this.activeTabId && workspaceId === this.getActiveWorkspaceId())) {
      this.activeTabId = id;
      this.lastActiveTabByWorkspace.set(workspaceId, id);
    } else if (!this.lastActiveTabByWorkspace.has(workspaceId)) {
      this.lastActiveTabByWorkspace.set(workspaceId, id);
    }

    if (!opts.startHibernated && !normalized.startsWith("vizzard://")) {
      runtime.navigate(normalized, opts.url);
    }
    this.relayout();
    this.onTabsChanged();
    this.emitActiveTabChange();
    return runtime;
  }

  getTab(tabId: string): TabRuntime | undefined {
    return this.tabs.get(tabId);
  }

  getGroupById(groupId: string): TabGroupRecord | undefined {
    return this.tabGroups.find((g) => g.id === groupId);
  }

  setBootSplashHidden(hidden: boolean): void {
    if (this.bootSplashHidden === hidden) return;
    this.bootSplashHidden = hidden;
    this.relayout(true);
  }

  isTabVisibleInStage(tabId: string): boolean {
    if (this.dragPreviewHidden || this.bootSplashHidden) return false;
    if (this.groupedTabIds.length >= 2) {
      return this.groupedTabIds.includes(tabId);
    }
    return this.activeTabId === tabId || this.splitTabId === tabId;
  }

  getActiveTab(): TabRuntime | undefined {
    return this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
  }

  getActiveTabId(): string | null {
    return this.activeTabId;
  }

  getSplitTabId(): string | null {
    return this.splitTabId;
  }

  listTabs(): TabRuntime[] {
    return this.tabOrder
      .map((id) => this.tabs.get(id))
      .filter((t): t is TabRuntime => Boolean(t));
  }

  getActiveWorkspace(): string {
    return this.getActiveWorkspaceId();
  }

  private getActiveGroup(): TabGroupRecord | null {
    return this.activeGroupId
      ? this.tabGroups.find((g) => g.id === this.activeGroupId) ?? null
      : null;
  }

  private findGroupByTab(tabId: string): TabGroupRecord | null {
    return this.tabGroups.find((g) => g.tabIds.includes(tabId)) ?? null;
  }

  private syncActiveGroupView(): void {
    const activeGroup = this.getActiveGroup();
    if (activeGroup && activeGroup.tabIds.length >= 2) {
      this.groupedTabIds = [...activeGroup.tabIds];
      this.groupLayout = activeGroup.layout;
      this.groupRatios = { ...activeGroup.ratios };
      this.splitTabId = activeGroup.tabIds[1] ?? null;
    } else {
      this.activeGroupId = null;
      this.groupedTabIds = [];
      this.splitTabId = null;
    }
  }

  focusTab(tabId: string): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab) return false;
    if (tab.workspaceId !== this.getActiveWorkspaceId()) {
      this.onWorkspaceFocused?.(tab.workspaceId);
    }
    if (tab.isHibernated) {
      tab.wake();
    }
    tab.markActive();
    this.flushBrowseTime(); // record time spent on the previous active tab
    this.activeTabId = tabId;
    this.lastActiveTabByWorkspace.set(tab.workspaceId, tabId);
    this.startBrowseTimeClock(tab); // start clock for the newly focused tab
    const group = this.findGroupByTab(tabId);
    this.activeGroupId = group ? group.id : null;
    if (this.activeGroupId) {
      this.lastActiveGroupByWorkspace.set(tab.workspaceId, this.activeGroupId);
    } else {
      this.lastActiveGroupByWorkspace.delete(tab.workspaceId);
    }
    this.syncActiveGroupView();
    this.relayout();
    this.onTabsChanged();
    this.emitActiveTabChange();
    return true;
  }

  focusGroup(groupId: string): boolean {
    const group = this.tabGroups.find((g) => g.id === groupId);
    if (!group || group.tabIds.length === 0) return false;
    for (const tid of group.tabIds) {
      const t = this.tabs.get(tid);
      if (t) {
        if (t.isHibernated) t.wake();
        t.markActive();
      }
    }
    const targetTabId =
      this.activeTabId && group.tabIds.includes(this.activeTabId)
        ? this.activeTabId
        : group.tabIds[0];
    const tab = this.tabs.get(targetTabId);
    if (!tab) return false;
    if (tab.workspaceId !== this.getActiveWorkspaceId()) {
      this.onWorkspaceFocused?.(tab.workspaceId);
    }
    this.flushBrowseTime();
    this.activeTabId = targetTabId;
    this.lastActiveTabByWorkspace.set(tab.workspaceId, targetTabId);
    this.startBrowseTimeClock(tab);
    this.activeGroupId = group.id;
    this.lastActiveGroupByWorkspace.set(tab.workspaceId, group.id);
    this.syncActiveGroupView();
    this.relayout();
    this.onTabsChanged();
    this.emitActiveTabChange();
    return true;
  }

  async closeGroup(groupId: string): Promise<boolean> {
    const group = this.tabGroups.find((g) => g.id === groupId);
    if (!group) return false;
    const idsToClose = [...group.tabIds];
    this.tabGroups = this.tabGroups.filter((g) => g.id !== groupId);
    if (this.activeGroupId === groupId) {
      this.activeGroupId = null;
    }
    this.syncActiveGroupView();
    for (const id of idsToClose) {
      await this.closeTab(id);
    }
    return true;
  }

  toggleSplit(targetTabId?: string): void {
    const activeGroup = this.getActiveGroup();
    if (activeGroup && (!targetTabId || activeGroup.tabIds.includes(targetTabId))) {
      // Dissolve active group back into standalone tabs
      this.tabGroups = this.tabGroups.filter((g) => g.id !== activeGroup.id);
      this.activeGroupId = null;
      this.syncActiveGroupView();
      this.relayout();
      this.onTabsChanged();
      return;
    }
    const activeWsId = this.getActiveWorkspaceId();
    const candidate =
      targetTabId && targetTabId !== this.activeTabId
        ? targetTabId
        : this.tabOrder.find(
            (id) =>
              id !== this.activeTabId &&
              this.tabs.get(id)?.workspaceId === activeWsId &&
              !this.findGroupByTab(id),
          ) ??
          this.tabOrder.find(
            (id) => id !== this.activeTabId && this.tabs.get(id)?.workspaceId === activeWsId,
          ) ??
          null;
    if (candidate) {
      this.addToGroup(candidate, { position: "right" });
    }
  }

  private detachTabFromOtherGroups(tabId: string, keepGroupId?: string): void {
    for (const g of this.tabGroups) {
      if (g.id === keepGroupId) continue;
      const idx = g.tabIds.indexOf(tabId);
      if (idx !== -1) {
        g.tabIds.splice(idx, 1);
      }
    }
    this.tabGroups = this.tabGroups.filter((g) => g.tabIds.length >= 2);
  }

  addToGroup(
    tabId: string,
    opts?: { targetSlot?: number; position?: "left" | "right" | "top" | "bottom" },
  ): void {
    const targetTab = this.tabs.get(tabId);
    if (!targetTab) return;
    if (targetTab.isHibernated) {
      targetTab.wake();
    }
    targetTab.markActive();

    let group = this.getActiveGroup();
    if (!group) {
      const anchorId =
        this.activeTabId && this.tabs.has(this.activeTabId) && this.activeTabId !== tabId
          ? this.activeTabId
          : null;
      if (!anchorId) return;
      this.detachTabFromOtherGroups(anchorId);
      this.detachTabFromOtherGroups(tabId);
      group = {
        id: `grp-${crypto.randomUUID().slice(0, 8)}`,
        tabIds: [anchorId],
        layout: "auto",
        ratios: { col: 0.5, row: 0.5 },
      };
      this.tabGroups.push(group);
      this.activeGroupId = group.id;
    } else {
      this.detachTabFromOtherGroups(tabId, group.id);
    }

    const existingIdx = group.tabIds.indexOf(tabId);
    if (existingIdx !== -1) {
      if (
        opts?.targetSlot !== undefined &&
        opts.targetSlot >= 0 &&
        opts.targetSlot < group.tabIds.length &&
        opts.targetSlot !== existingIdx
      ) {
        const tmp = group.tabIds[opts.targetSlot];
        group.tabIds[opts.targetSlot] = tabId;
        group.tabIds[existingIdx] = tmp;
      }
    } else if (group.tabIds.length < 4) {
      if (opts?.position === "left" || opts?.position === "top") {
        const insertAt = opts.targetSlot !== undefined ? Math.max(0, opts.targetSlot) : 0;
        group.tabIds.splice(insertAt, 0, tabId);
      } else if (opts?.targetSlot !== undefined && opts.targetSlot < group.tabIds.length) {
        group.tabIds.splice(opts.targetSlot + 1, 0, tabId);
      } else {
        group.tabIds.push(tabId);
      }
    } else {
      const replaceAt =
        opts?.targetSlot !== undefined && opts.targetSlot >= 0 && opts.targetSlot < 4
          ? opts.targetSlot
          : 3;
      group.tabIds[replaceAt] = tabId;
    }

    if (group.tabIds.length === 2) {
      if (opts?.position === "top" || opts?.position === "bottom") {
        group.layout = "rows";
      } else if (opts?.position === "left" || opts?.position === "right") {
        group.layout = "columns";
      }
    } else if (group.tabIds.length === 3) {
      if (group.layout === "rows" || group.layout === "columns" || group.layout === "auto") {
        group.layout = "focus-left";
      }
    } else if (group.tabIds.length === 4) {
      if (group.layout === "rows" || group.layout === "auto") {
        group.layout = "grid-2x2";
      }
    }

    this.activeTabId = tabId;
    this.syncActiveGroupView();
    this.relayout();
    this.onTabsChanged();
  }

  removeFromGroup(tabId: string): void {
    const group = this.findGroupByTab(tabId);
    if (!group) return;
    const idx = group.tabIds.indexOf(tabId);
    if (idx !== -1) group.tabIds.splice(idx, 1);

    if (group.tabIds.length <= 1) {
      const remaining = group.tabIds[0] ?? this.activeTabId;
      this.tabGroups = this.tabGroups.filter((g) => g.id !== group.id);
      if (this.activeGroupId === group.id) this.activeGroupId = null;
      if (remaining && this.tabs.has(remaining)) {
        this.activeTabId = remaining;
      }
    } else if (this.activeTabId === tabId) {
      this.activeTabId = group.tabIds[0];
    }
    this.syncActiveGroupView();
    this.relayout();
    this.onTabsChanged();
  }

  swapGroupSlots(slotA: number, slotB: number): void {
    const group = this.getActiveGroup();
    if (
      !group ||
      slotA < 0 ||
      slotB < 0 ||
      slotA >= group.tabIds.length ||
      slotB >= group.tabIds.length ||
      slotA === slotB
    ) {
      return;
    }
    const tmp = group.tabIds[slotA];
    group.tabIds[slotA] = group.tabIds[slotB];
    group.tabIds[slotB] = tmp;
    this.syncActiveGroupView();
    this.relayout();
    this.onTabsChanged();
  }

  setGroupLayout(layout: GroupLayoutPreset): void {
    const group = this.getActiveGroup();
    if (!group) return;
    group.layout = layout;
    this.syncActiveGroupView();
    this.relayout();
    this.onTabsChanged();
  }

  setGroupRatios(ratios: { col?: number; row?: number }): void {
    const group = this.getActiveGroup();
    if (!group) return;
    const clamp = (v: number) => Math.max(0.2, Math.min(0.8, v));
    group.ratios = {
      col: ratios.col !== undefined ? clamp(ratios.col) : group.ratios.col,
      row: ratios.row !== undefined ? clamp(ratios.row) : group.ratios.row,
    };
    this.syncActiveGroupView();
    this.onTabsChanged();
  }

  async startDragPreview(): Promise<{ thumbnails: Record<string, string> }> {
    const seq = ++this.dragPreviewSeq;
    const thumbnails: Record<string, string> = {};
    const visibleIds = new Set<string>();
    if (this.groupedTabIds.length >= 2) {
      for (const id of this.groupedTabIds) visibleIds.add(id);
    } else if (this.activeTabId) {
      visibleIds.add(this.activeTabId);
    }

    await Promise.all(
      [...visibleIds].map(async (id) => {
        const tab = this.tabs.get(id);
        if (!tab || tab.isInternalPage()) return;
        const dataUrl = await tab.capturePreview({ maxAgeMs: 3000 }).catch(() => null);
        if (dataUrl) {
          thumbnails[id] = dataUrl;
        }
      }),
    );

    // Abort hiding views if endDragPreview() (or another start) superseded this request.
    if (seq !== this.dragPreviewSeq) {
      return { thumbnails: {} };
    }

    this.dragPreviewHidden = true;
    this.relayout();
    return { thumbnails };
  }

  endDragPreview(): void {
    this.dragPreviewSeq++;
    if (!this.dragPreviewHidden) return;
    this.dragPreviewHidden = false;
    this.relayout();
  }

  async closeTab(tabId: string): Promise<boolean> {
    const tab = this.tabs.get(tabId);
    if (!tab) return false;
    if (this.peekState.isOpen && this.peekState.sourceTabId === tabId) {
      this.closePeek();
    }
    const tabWsId = tab.workspaceId;
    const incognitoTab = isIncognitoWorkspace(tabWsId);
    if (!incognitoTab && tab.currentUrl && tab.currentUrl !== "vizzard://newtab") {
      this.closedTabs.push({
        url: tab.currentUrl,
        title: tab.currentTitle,
        workspaceId: tabWsId,
      });
      if (this.closedTabs.length > 25) {
        this.closedTabs.shift();
      }
    }
    const wsOrderBefore = this.tabOrder.filter(
      (id) => this.tabs.get(id)?.workspaceId === tabWsId,
    );
    const wsIdxBefore = wsOrderBefore.indexOf(tabId);

    this.tabs.delete(tabId);
    const idx = this.tabOrder.indexOf(tabId);
    if (idx >= 0) this.tabOrder.splice(idx, 1);

    const remainingWsIds = this.tabOrder.filter(
      (id) => this.tabs.get(id)?.workspaceId === tabWsId,
    );

    this.detachTabFromOtherGroups(tabId);
    this.syncActiveGroupView();
    if (this.activeTabId === tabId) {
      const groupedInWs = this.groupedTabIds.find(
        (id) => this.tabs.get(id)?.workspaceId === tabWsId,
      );
      this.activeTabId =
        groupedInWs ??
        remainingWsIds[Math.min(Math.max(0, wsIdxBefore), remainingWsIds.length - 1)] ??
        null;
      if (this.activeTabId) {
        this.lastActiveTabByWorkspace.set(tabWsId, this.activeTabId);
        const nextTab = this.tabs.get(this.activeTabId);
        if (nextTab?.isHibernated) nextTab.wake();
      } else {
        this.lastActiveTabByWorkspace.delete(tabWsId);
      }
      const nextGroup = this.activeTabId ? this.findGroupByTab(this.activeTabId) : null;
      this.activeGroupId = nextGroup ? nextGroup.id : null;
      this.syncActiveGroupView();
    } else if (this.lastActiveTabByWorkspace.get(tabWsId) === tabId) {
      const fallback = remainingWsIds[0];
      if (fallback) this.lastActiveTabByWorkspace.set(tabWsId, fallback);
      else this.lastActiveTabByWorkspace.delete(tabWsId);
    }

    try {
      if (tab.view) {
        this.window.contentView.removeChildView(tab.view);
      }
    } catch {
      // Ignore if already removed
    }
    await tab.destroy();

    if (remainingWsIds.length === 0 && tabWsId === this.getActiveWorkspaceId()) {
      if (incognitoTab) {
        this.onLastIncognitoTabClosed?.();
        return true;
      }
      this.createTab({ url: "vizzard://newtab", workspaceId: tabWsId, focus: true });
      return true;
    }
    if (remainingWsIds.length === 0 && incognitoTab) {
      this.onLastIncognitoTabClosed?.();
      return true;
    }
    this.relayout();
    this.onTabsChanged();
    return true;
  }

  hasTabsInWorkspace(workspaceId: string): boolean {
    for (const tab of this.tabs.values()) {
      if (tab.workspaceId === workspaceId) return true;
    }
    return false;
  }

  async closeWorkspaceTabs(workspaceId: string): Promise<void> {
    if (this.peekState.isOpen && this.peekState.sourceTabId) {
      const src = this.tabs.get(this.peekState.sourceTabId);
      if (!src || src.workspaceId === workspaceId) {
        this.closePeek();
      }
    }
    const targetIds = this.tabOrder.filter(
      (id) => this.tabs.get(id)?.workspaceId === workspaceId,
    );
    if (targetIds.length === 0) {
      this.lastActiveTabByWorkspace.delete(workspaceId);
      this.lastActiveGroupByWorkspace.delete(workspaceId);
      return;
    }
    for (const id of targetIds) {
      const tab = this.tabs.get(id);
      if (!tab) continue;
      this.tabs.delete(id);
      const idx = this.tabOrder.indexOf(id);
      if (idx >= 0) this.tabOrder.splice(idx, 1);
      if (this.splitTabId === id) this.splitTabId = null;
      this.detachTabFromOtherGroups(id);
      if (this.activeTabId === id) this.activeTabId = null;
      try {
        if (tab.view && !this.window.isDestroyed()) {
          this.window.contentView.removeChildView(tab.view);
        }
      } catch {
        // Ignore
      }
      await tab.destroy();
    }
    this.lastActiveTabByWorkspace.delete(workspaceId);
    this.lastActiveGroupByWorkspace.delete(workspaceId);
    for (let i = this.closedTabs.length - 1; i >= 0; i -= 1) {
      if (this.closedTabs[i].workspaceId === workspaceId) {
        this.closedTabs.splice(i, 1);
      }
    }
    this.syncActiveGroupView();
    this.relayout();
    this.onTabsChanged();
  }

  reopenClosedTab(): TabRuntime | null {
    return this.reopenClosedTabAt(0);
  }

  reopenClosedTabAt(indexFromLatest: number): TabRuntime | null {
    const activeWsId = this.getActiveWorkspaceId();
    const wsClosedIndices: number[] = [];
    for (let i = this.closedTabs.length - 1; i >= 0; i -= 1) {
      if (this.closedTabs[i].workspaceId === activeWsId) {
        wsClosedIndices.push(i);
      }
    }
    const targetIdx = wsClosedIndices[indexFromLatest];
    if (targetIdx === undefined) return null;
    const [entry] = this.closedTabs.splice(targetIdx, 1);
    return this.createTab({
      url: entry.url,
      workspaceId: entry.workspaceId || activeWsId,
      focus: true,
    });
  }

  duplicateTab(tabId: string): TabRuntime | null {
    const tab = this.tabs.get(tabId);
    if (!tab) return null;
    return this.createTab({
      url: tab.currentUrl,
      workspaceId: tab.workspaceId,
      focus: true,
    });
  }

  async closeOtherTabs(keepTabId: string): Promise<number> {
    const keep = this.tabs.get(keepTabId);
    if (!keep) return 0;
    const toClose = this.listTabs()
      .filter((t) => t.id !== keepTabId && t.workspaceId === keep.workspaceId && !t.getSnapshot().isPinned)
      .map((t) => t.id);
    let closed = 0;
    for (const id of toClose) {
      if (await this.closeTab(id)) closed += 1;
    }
    return closed;
  }

  reorderTab(tabId: string, targetTabId: string, position: "before" | "after"): boolean {
    if (tabId === targetTabId) return false;
    const tab = this.tabs.get(tabId);
    const target = this.tabs.get(targetTabId);
    if (!tab || !target || tab.workspaceId !== target.workspaceId) return false;

    const fromIdx = this.tabOrder.indexOf(tabId);
    if (fromIdx < 0) return false;
    this.tabOrder.splice(fromIdx, 1);

    const targetIdx = this.tabOrder.indexOf(targetTabId);
    if (targetIdx < 0) {
      this.tabOrder.splice(fromIdx, 0, tabId);
      return false;
    }
    const insertIdx = position === "after" ? targetIdx + 1 : targetIdx;
    this.tabOrder.splice(insertIdx, 0, tabId);
    this.onTabsChanged();
    return true;
  }

  moveTabToWorkspace(tabId: string, targetWorkspaceId: string): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.workspaceId === targetWorkspaceId) return false;
    if (isIncognitoWorkspace(tab.workspaceId) || isIncognitoWorkspace(targetWorkspaceId)) {
      return false;
    }

    const sourceWsId = tab.workspaceId;
    const sourceWsBefore = this.tabOrder.filter(
      (id) => this.tabs.get(id)?.workspaceId === sourceWsId,
    );
    const sourceIdxBefore = sourceWsBefore.indexOf(tabId);

    this.detachTabFromOtherGroups(tabId);
    this.syncActiveGroupView();

    if (this.activeTabId === tabId) {
      const remainingSourceIds = sourceWsBefore.filter((id) => id !== tabId);
      const nextSourceId =
        remainingSourceIds[Math.min(Math.max(0, sourceIdxBefore), remainingSourceIds.length - 1)] ??
        null;
      this.activeTabId = nextSourceId;
      if (nextSourceId) {
        this.lastActiveTabByWorkspace.set(sourceWsId, nextSourceId);
        const nextTab = this.tabs.get(nextSourceId);
        if (nextTab?.isHibernated) nextTab.wake();
      } else {
        this.lastActiveTabByWorkspace.delete(sourceWsId);
      }
      const nextGroup = this.activeTabId ? this.findGroupByTab(this.activeTabId) : null;
      this.activeGroupId = nextGroup ? nextGroup.id : null;
      this.syncActiveGroupView();
    } else if (this.lastActiveTabByWorkspace.get(sourceWsId) === tabId) {
      const fallback = sourceWsBefore.find((id) => id !== tabId);
      if (fallback) this.lastActiveTabByWorkspace.set(sourceWsId, fallback);
      else this.lastActiveTabByWorkspace.delete(sourceWsId);
    }

    tab.migrateToWorkspace(targetWorkspaceId);
    this.lastActiveTabByWorkspace.set(targetWorkspaceId, tab.id);

    const remainingAfter = this.tabOrder.filter(
      (id) => this.tabs.get(id)?.workspaceId === sourceWsId,
    );
    if (remainingAfter.length === 0 && sourceWsId === this.getActiveWorkspaceId()) {
      this.createTab({ url: "vizzard://newtab", workspaceId: sourceWsId, focus: true });
      return true;
    }

    this.relayout();
    this.onTabsChanged();
    return true;
  }

  focusRelativeTab(delta: 1 | -1): TabRuntime | undefined {
    const active = this.getActiveTab();
    const wsId = active?.workspaceId || this.getActiveWorkspaceId();
    const wsTabs = this.listTabs().filter((t) => t.workspaceId === wsId);
    if (wsTabs.length <= 1) return active;
    const idx = active ? wsTabs.findIndex((t) => t.id === active.id) : 0;
    const nextIdx = (idx + delta + wsTabs.length) % wsTabs.length;
    const next = wsTabs[nextIdx];
    if (next) this.focusTab(next.id);
    return next;
  }

  focusTabByIndex(indexOneBased: number): TabRuntime | undefined {
    const active = this.getActiveTab();
    const wsId = active?.workspaceId || this.getActiveWorkspaceId();
    const wsTabs = this.listTabs().filter((t) => t.workspaceId === wsId);
    if (wsTabs.length === 0) return undefined;
    const target = indexOneBased === 9 ? wsTabs[wsTabs.length - 1] : wsTabs[indexOneBased - 1];
    if (target) this.focusTab(target.id);
    return target;
  }

  navigateTab(tabId: string, rawInput: string): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab) return false;
    const url = normalizeNavigationInput(rawInput, this.getSettings(tab.workspaceId).searchEngine);
    if (!tab.isInternalPage() && isDedicatedInternalRoute(url)) {
      const cleanTarget = url.toLowerCase();
      const existing = this.listTabs().find(
        (t) => t.workspaceId === tab.workspaceId && t.currentUrl.toLowerCase() === cleanTarget,
      );
      if (existing) {
        this.focusTab(existing.id);
      } else {
        this.createTab({ url, workspaceId: tab.workspaceId, focus: true });
      }
      return true;
    }
    tab.navigate(url, rawInput);
    this.relayout();
    this.onTabsChanged();
    return true;
  }

  allowHttpOnce(tabId: string, httpUrl: string): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab) return false;
    tab.allowHttpOnce(httpUrl);
    this.relayout();
    this.onTabsChanged();
    return true;
  }

  setOnionLocationForWebContents(wcId: number, onionUrl: string, pageUrl: string): void {
    for (const tab of this.tabs.values()) {
      const wc = tab.view?.webContents;
      if (wc && !wc.isDestroyed() && wc.id === wcId) {
        tab.setOnionLocation(onionUrl, pageUrl);
        return;
      }
    }
  }

  setHttpStatusForWebContents(wcId: number, statusCode: number, pageUrl: string): void {
    for (const tab of this.tabs.values()) {
      const wc = tab.view?.webContents;
      if (wc && !wc.isDestroyed() && wc.id === wcId) {
        tab.setLastHttpStatus(statusCode, pageUrl);
        return;
      }
    }
  }

  switchWorkspace(workspaceId: string): { hasTabs: boolean } {
    this.closePeek();
    const prevTab = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
    if (prevTab) {
      this.lastActiveTabByWorkspace.set(prevTab.workspaceId, prevTab.id);
      if (this.activeGroupId) {
        this.lastActiveGroupByWorkspace.set(prevTab.workspaceId, this.activeGroupId);
      } else {
        this.lastActiveGroupByWorkspace.delete(prevTab.workspaceId);
      }
    }
    this.flushBrowseTime();

    const wsTabs = this.listTabs().filter((t) => t.workspaceId === workspaceId);
    if (wsTabs.length === 0) {
      this.activeTabId = null;
      this.activeGroupId = null;
      this.syncActiveGroupView();
      this.relayout();
      this.onTabsChanged();
      return { hasTabs: false };
    }

    const rememberedId = this.lastActiveTabByWorkspace.get(workspaceId);
    const nextTab = (rememberedId ? wsTabs.find((t) => t.id === rememberedId) : undefined) ?? wsTabs[0];
    if (nextTab.isHibernated) {
      nextTab.wake();
    }
    nextTab.markActive();
    this.activeTabId = nextTab.id;
    this.lastActiveTabByWorkspace.set(workspaceId, nextTab.id);
    this.startBrowseTimeClock(nextTab);

    const rememberedGroupId = this.lastActiveGroupByWorkspace.get(workspaceId);
    const tabGroup = this.findGroupByTab(nextTab.id);
    const validGroup =
      tabGroup ??
      (rememberedGroupId ? this.tabGroups.find((g) => g.id === rememberedGroupId) ?? null : null);
    if (validGroup && validGroup.tabIds.every((id) => this.tabs.get(id)?.workspaceId === workspaceId)) {
      this.activeGroupId = validGroup.id;
      for (const tid of validGroup.tabIds) {
        const gt = this.tabs.get(tid);
        if (gt?.isHibernated) gt.wake();
      }
    } else {
      this.activeGroupId = null;
    }
    this.syncActiveGroupView();
    this.relayout();
    this.onTabsChanged();
    this.emitActiveTabChange();
    return { hasTabs: true };
  }

  getWorkspaceTabCount(workspaceId: string): number {
    let count = 0;
    for (const tab of this.tabs.values()) {
      if (tab.workspaceId === workspaceId) count += 1;
    }
    return count;
  }

  getOpenWebContentsForWorkspace(workspaceId: string): WebContents[] {
    const result: WebContents[] = [];
    for (const tab of this.tabs.values()) {
      if (tab.workspaceId !== workspaceId || tab.isHibernated || !tab.view) continue;
      const wc = tab.view.webContents;
      if (wc && !wc.isDestroyed()) result.push(wc);
    }
    return result;
  }

  exportPersistedTabs(): {
    tabs: PersistedTabRecord[];
    tabGroups: PersistedTabGroupRecord[];
    activeTabIndexByWorkspace: Record<string, number>;
  } {
    const ordered = this.listTabs().filter((t) => !isIncognitoWorkspace(t.workspaceId));
    const idToIndex = new Map<string, number>();
    ordered.forEach((t, i) => idToIndex.set(t.id, i));

    const tabs: PersistedTabRecord[] = ordered.map((t) => ({
      url: t.currentUrl || "vizzard://newtab",
      title: t.currentTitle || "New Tab",
      faviconUrl: t.currentFaviconUrl,
      workspaceId: t.workspaceId,
      isPinned: t.getSnapshot().isPinned,
    }));

    const tabGroups: PersistedTabGroupRecord[] = [];
    for (const g of this.tabGroups) {
      const indices = g.tabIds
        .map((id) => idToIndex.get(id))
        .filter((idx): idx is number => typeof idx === "number");
      if (indices.length < 2) continue;
      const wsId = ordered[indices[0]]?.workspaceId;
      if (!wsId) continue;
      tabGroups.push({
        tabIndices: indices,
        layout: g.layout,
        ratios: { ...g.ratios },
        isActive: g.id === this.activeGroupId,
        workspaceId: wsId,
      });
    }

    const activeTabIndexByWorkspace: Record<string, number> = {};
    const tabsByWs = new Map<string, TabRuntime[]>();
    for (const t of ordered) {
      const list = tabsByWs.get(t.workspaceId) ?? [];
      list.push(t);
      tabsByWs.set(t.workspaceId, list);
    }
    for (const [wsId, list] of tabsByWs.entries()) {
      const activeId =
        (this.activeTabId && this.tabs.get(this.activeTabId)?.workspaceId === wsId
          ? this.activeTabId
          : this.lastActiveTabByWorkspace.get(wsId)) ?? list[0]?.id;
      const idx = list.findIndex((t) => t.id === activeId);
      activeTabIndexByWorkspace[wsId] = idx >= 0 ? idx : 0;
    }
    return { tabs, tabGroups, activeTabIndexByWorkspace };
  }

  restorePersistedTabGroups(
    orderedCreatedTabs: TabRuntime[],
    savedGroups: PersistedTabGroupRecord[],
  ): void {
    if (!Array.isArray(savedGroups) || savedGroups.length === 0) return;
    for (const sg of savedGroups) {
      const members = sg.tabIndices
        .map((idx) => orderedCreatedTabs[idx])
        .filter((t): t is TabRuntime => Boolean(t && t.workspaceId === sg.workspaceId));
      if (members.length < 2) continue;
      const grp: TabGroupRecord = {
        id: `grp-${crypto.randomUUID().slice(0, 8)}`,
        tabIds: members.map((m) => m.id),
        layout: sg.layout || "auto",
        ratios: {
          col: sg.ratios?.col ?? 0.5,
          row: sg.ratios?.row ?? 0.5,
        },
      };
      this.tabGroups.push(grp);
      if (sg.isActive || (this.activeTabId && grp.tabIds.includes(this.activeTabId))) {
        this.activeGroupId = grp.id;
        this.lastActiveGroupByWorkspace.set(sg.workspaceId, grp.id);
        for (const m of members) {
          if (m.isHibernated) m.wake();
        }
      } else {
        this.lastActiveGroupByWorkspace.set(sg.workspaceId, grp.id);
      }
    }
    this.syncActiveGroupView();
    this.relayout();
    this.onTabsChanged();
  }

  exportWorkspaceSession(workspaceId: string): {
    tabs: Array<{ url: string; title: string; faviconUrl?: string }>;
    groups: Array<{ tabIndices: number[]; layout: GroupLayoutPreset; ratios: GroupRatios }>;
  } {
    const wsTabs = this.listTabs().filter((t) => t.workspaceId === workspaceId);
    const idToIdx = new Map<string, number>();
    wsTabs.forEach((t, i) => idToIdx.set(t.id, i));
    const tabs = wsTabs.map((t) => ({
      url: t.currentUrl || "vizzard://newtab",
      title: t.currentTitle || "New Tab",
      faviconUrl: t.currentFaviconUrl,
    }));
    const groups: Array<{ tabIndices: number[]; layout: GroupLayoutPreset; ratios: GroupRatios }> = [];
    for (const g of this.tabGroups) {
      const indices = g.tabIds
        .map((id) => idToIdx.get(id))
        .filter((idx): idx is number => typeof idx === "number");
      if (indices.length >= 2) {
        groups.push({ tabIndices: indices, layout: g.layout, ratios: { ...g.ratios } });
      }
    }
    return { tabs, groups };
  }

  restoreSessionCollection(collection: SavedSessionCollection): void {
    if (!collection || collection.tabs.length === 0) return;
    const wsId = collection.workspaceId || this.getActiveWorkspaceId();
    const created: TabRuntime[] = [];
    for (let i = 0; i < collection.tabs.length; i++) {
      const item = collection.tabs[i];
      const t = this.createTab({
        url: item.url,
        workspaceId: wsId,
        focus: i === 0,
        initialTitle: item.title,
        initialFaviconUrl: item.faviconUrl,
      });
      created.push(t);
    }
    if (Array.isArray(collection.groups)) {
      for (const g of collection.groups) {
        const members = g.tabIndices
          .map((idx) => created[idx])
          .filter((t): t is TabRuntime => Boolean(t));
        if (members.length >= 2) {
          const grp: TabGroupRecord = {
            id: `grp-${crypto.randomUUID().slice(0, 8)}`,
            tabIds: members.map((m) => m.id),
            layout: g.layout || "auto",
            ratios: { col: g.ratios?.col ?? 0.5, row: g.ratios?.row ?? 0.5 },
          };
          this.tabGroups.push(grp);
          this.activeGroupId = grp.id;
          this.lastActiveGroupByWorkspace.set(wsId, grp.id);
        }
      }
    }
    this.syncActiveGroupView();
    this.relayout();
    this.onTabsChanged();
  }

  async cleanupWorkspaceTabs(opts: {
    workspaceId: string;
    deduplicate?: boolean;
    groupByDomain?: boolean;
    archiveStaleMinutes?: number;
    onArchiveStale?: (
      tabs: Array<{ url: string; title: string; faviconUrl?: string }>,
    ) => { id: string; name: string } | undefined;
  }): Promise<TabCleanupResult> {
    const {
      workspaceId,
      deduplicate = true,
      groupByDomain = true,
      archiveStaleMinutes = 0,
      onArchiveStale,
    } = opts;
    let duplicatesClosed = 0;
    let staleArchived = 0;
    let domainsGrouped = 0;
    let savedSessionName: string | undefined;

    const getWsTabs = () => this.listTabs().filter((t) => t.workspaceId === workspaceId);

    // 1. Deduplicate identical non-internal URLs (keep active / pinned / first seen)
    if (deduplicate) {
      const wsTabs = getWsTabs();
      const seenUrls = new Set<string>();
      const prioritized = [...wsTabs].sort((a, b) => {
        if (a.id === this.activeTabId) return -1;
        if (b.id === this.activeTabId) return 1;
        if (a.getSnapshot().isPinned !== b.getSnapshot().isPinned) {
          return a.getSnapshot().isPinned ? -1 : 1;
        }
        return 0;
      });
      const toClose: string[] = [];
      for (const tab of prioritized) {
        const snap = tab.getSnapshot();
        if (!snap.url || snap.url.startsWith("vizzard://")) continue;
        const normalized = snap.url.split("#")[0];
        if (seenUrls.has(normalized)) {
          if (tab.id !== this.activeTabId && !snap.isPinned && !snap.isAudible && !snap.isInPip) {
            toClose.push(tab.id);
          }
        } else {
          seenUrls.add(normalized);
        }
      }
      for (const id of toClose) {
        if (await this.closeTab(id)) duplicatesClosed += 1;
      }
    }

    // 2. Archive stale idle background tabs into a Saved Session before closing
    if (archiveStaleMinutes > 0) {
      const cutoff = Date.now() - archiveStaleMinutes * 60_000;
      const staleTabs = getWsTabs().filter((t) => {
        const s = t.getSnapshot();
        return (
          t.id !== this.activeTabId &&
          !s.isPinned &&
          !s.isAudible &&
          !s.isInPip &&
          !s.url.startsWith("vizzard://") &&
          t.lastActiveAt <= cutoff
        );
      });
      if (staleTabs.length > 0) {
        if (onArchiveStale) {
          const saved = onArchiveStale(
            staleTabs.map((t) => ({
              url: t.currentUrl,
              title: t.currentTitle || t.currentUrl,
              faviconUrl: t.currentFaviconUrl,
            })),
          );
          savedSessionName = saved?.name;
        }
        for (const st of staleTabs) {
          if (await this.closeTab(st.id)) staleArchived += 1;
        }
      }
    }

    // 3. Order unpinned workspace tabs contiguously by domain & bundle ungrouped 2-4 tab clusters
    if (groupByDomain) {
      const wsTabs = getWsTabs();
      const getDomainKey = (rawUrl: string): string => {
        try {
          if (rawUrl.startsWith("vizzard://")) return "__internal__";
          return new URL(rawUrl).hostname.replace(/^www\./, "").toLowerCase();
        } catch {
          return "__other__";
        }
      };

      const pinnedIds: string[] = [];
      const unpinnedByDomain = new Map<string, TabRuntime[]>();
      for (const t of wsTabs) {
        if (t.getSnapshot().isPinned) {
          pinnedIds.push(t.id);
        } else {
          const d = getDomainKey(t.currentUrl);
          const arr = unpinnedByDomain.get(d) ?? [];
          arr.push(t);
          unpinnedByDomain.set(d, arr);
        }
      }

      const sortedWsIds = [...pinnedIds];
      for (const [domain, members] of unpinnedByDomain.entries()) {
        for (const m of members) sortedWsIds.push(m.id);
        if (domain !== "__internal__" && domain !== "__other__" && members.length >= 2) {
          const ungrouped = members.filter((m) => !this.findGroupByTab(m.id)).slice(0, 4);
          if (ungrouped.length >= 2) {
            this.tabGroups.push({
              id: `grp-${crypto.randomUUID().slice(0, 8)}`,
              tabIds: ungrouped.map((m) => m.id),
              layout: ungrouped.length === 2 ? "columns" : "grid-2x2",
              ratios: { col: 0.5, row: 0.5 },
            });
            domainsGrouped += 1;
          }
        }
      }

      let cursor = 0;
      const wsSet = new Set(wsTabs.map((t) => t.id));
      for (let i = 0; i < this.tabOrder.length; i += 1) {
        if (wsSet.has(this.tabOrder[i])) {
          this.tabOrder[i] = sortedWsIds[cursor++];
        }
      }
    }

    this.syncActiveGroupView();
    this.relayout();
    this.onTabsChanged();
    return { duplicatesClosed, staleArchived, domainsGrouped, savedSessionName };
  }

  applyMobileEmulationToWorkspace(workspaceId: string): void {
    for (const tab of this.tabs.values()) {
      if (tab.workspaceId === workspaceId) {
        tab.applyMobileEmulation();
      }
    }
  }

  setViewportRects(
    primary: LayoutViewportRect,
    secondary?: LayoutViewportRect | null,
    panes?: LayoutViewportRect[],
  ): void {
    this.viewportBounds = {
      primary,
      secondary: secondary ?? null,
      panes: panes ?? [],
    };
    this.relayout();
  }

  relayout(force = false): void {
    if (this.window.isDestroyed()) return;
    if (this.dragPreviewHidden || this.bootSplashHidden) {
      for (const tab of this.tabs.values()) {
        tab.setViewportBounds(this.viewportBounds.primary, false, force);
      }
      return;
    }

    if (this.groupedTabIds.length >= 2) {
      const panes = this.viewportBounds.panes;
      for (const tab of this.tabs.values()) {
        const slotIdx = this.groupedTabIds.indexOf(tab.id);
        if (slotIdx !== -1) {
          const rect =
            panes[slotIdx] ??
            (slotIdx === 0
              ? this.viewportBounds.primary
              : slotIdx === 1 && this.viewportBounds.secondary
                ? this.viewportBounds.secondary
                : null);
          if (rect) {
            tab.setViewportBounds(rect, true, force);
            continue;
          }
        }
        tab.setViewportBounds(this.viewportBounds.primary, false, force);
      }
      return;
    }

    for (const tab of this.tabs.values()) {
      if (tab.id === this.activeTabId) {
        tab.setViewportBounds(this.viewportBounds.primary, true, force);
      } else if (tab.id === this.splitTabId && this.viewportBounds.secondary) {
        tab.setViewportBounds(this.viewportBounds.secondary, true, force);
      } else {
        tab.setViewportBounds(this.viewportBounds.primary, false, force);
      }
    }
    if (this.peekView && !this.window.isDestroyed()) {
      this.window.contentView.addChildView(this.peekView);
    }
  }

  findTabByWebContents(wc: WebContents): TabRuntime | undefined {
    for (const tab of this.tabs.values()) {
      try {
        const tabWc = tab.view?.webContents;
        if (tabWc && !tabWc.isDestroyed() && tabWc.id === wc.id) return tab;
      } catch {
        // Ignore destroyed view
      }
    }
    return undefined;
  }

  applyWebRtcPolicyForWorkspace(workspaceId: string, strict: boolean): void {
    const effectiveStrict = isIncognitoWorkspace(workspaceId) ? true : strict;
    const netCfg = this.getSettings(workspaceId).networkConfig;
    for (const tab of this.tabs.values()) {
      if (tab.workspaceId === workspaceId && tab.view) {
        if (!effectiveStrict) {
          enforceWebRtcPrivacyPolicy(tab.view.webContents, false);
        } else {
          applyTabWebRtcPolicy(tab.view.webContents, {
            workspaceId,
            networkConfig: netCfg,
            url: tab.currentUrl,
          });
        }
      }
    }
    if (this.peekView && this.peekWorkspaceId === workspaceId) {
      enforceWebRtcPrivacyPolicy(this.peekView.webContents, effectiveStrict);
    }
    const popups = this.popupWcByWorkspace.get(workspaceId);
    if (popups) {
      for (const pwc of popups) {
        enforceWebRtcPrivacyPolicy(pwc, effectiveStrict);
      }
    }
  }

  getStatePayload() {
    const activeWsId = this.getActiveWorkspaceId();
    const recentClosedTabs = this.closedTabs
      .filter((c) => c.workspaceId === activeWsId)
      .slice(-10)
      .reverse();
    return {
      tabs: this.listTabs().map((t) => t.getSnapshot()),
      activeTabId: this.activeTabId,
      splitTabId: this.splitTabId,
      groupedTabIds: [...this.groupedTabIds],
      groupLayout: this.groupLayout,
      groupRatios: { ...this.groupRatios },
      tabGroups: this.tabGroups.map((g) => ({
        ...g,
        tabIds: [...g.tabIds],
        ratios: { ...g.ratios },
      })),
      activeGroupId: this.activeGroupId,
      recentClosedTabs,
    };
  }

  /** Re-apply mobile emulation (UA + CDP device metrics + touch) to every open tab. */
  applyMobileEmulationToAll(): void {
    for (const tab of this.tabs.values()) {
      tab.applyMobileEmulation();
    }
  }

  getPeekState(): PeekState {
    return { ...this.peekState };
  }

  private emitPeekState(): void {
    this.onPeekStateChanged?.({ ...this.peekState });
  }

  openPeek(url: string, sourceTabId: string | null): void {
    if (this.window.isDestroyed()) return;
    this.closePeek();
    const wsId = this.getActiveWorkspaceId();
    const ses = this.resolveSession?.(wsId);
    const skipPeekPreload =
      isGoogleAuthSignInUrl(url) ||
      isAuthOrIdentityFlowUrl(url) ||
      isGoogleAuthCompanionUrl(url);
    const view = new WebContentsView({
      webPreferences: {
        ...(skipPeekPreload ? {} : { preload: this.tabPreloadPath }),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: true,
        ...(ses ? { session: ses } : {}),
      },
    });
    this.peekView = view;
    this.peekWorkspaceId = wsId;
    this.peekState = {
      isOpen: true,
      url,
      title: url,
      isLoading: true,
      sourceTabId,
    };
    this.window.contentView.addChildView(view);
    if (typeof view.setBorderRadius === "function") {
      view.setBorderRadius(14);
    }
    if (this.peekBounds) {
      view.setBounds(this.peekBounds);
      view.setVisible(true);
    } else {
      view.setVisible(false);
    }

    const wc = view.webContents;
    const syncPeekUa = (targetUrl: string): Promise<void> => {
      if (wc.isDestroyed()) return Promise.resolve();
      const isFirefoxAuth = isGoogleAuthSignInUrl(targetUrl) && getGoogleAuthUserAgentMode() === "firefox";
      const isYtPlayback = isYouTubePlaybackUrl(targetUrl) && !isGoogleAuthSignInUrl(targetUrl);
      const desiredUa = isFirefoxAuth
        ? getGoogleAuthFirefoxUserAgent(process.platform, wc.getUserAgent())
        : isYtPlayback
          ? getNativeElectronUserAgent()
          : sanitizeDesktopChromeUserAgent(wc.getUserAgent());
      if (desiredUa && wc.getUserAgent() !== desiredUa) {
        wc.setUserAgent(desiredUa);
      }
      if (isFirefoxAuth || isYtPlayback) {
        return clearNativeChromeUserAgentMetadata(wc, desiredUa);
      }
      if (targetUrl && !targetUrl.startsWith("vizzard://")) {
        return applyNativeChromeUserAgentMetadata(wc, desiredUa, targetUrl).then(() => undefined);
      }
      return Promise.resolve();
    };
    enforceWebRtcPrivacyPolicy(
      wc,
      shouldUseStrictWebRtc(wsId, this.getSettings(wsId).networkConfig),
    );
    wc.on("will-navigate", (_e, navUrl) => syncPeekUa(navUrl));
    wc.on("will-redirect", (_e, navUrl, _isInPlace, isMainFrame) => {
      if (isMainFrame) syncPeekUa(navUrl);
    });
    wc.on("did-start-navigation", (_e, navUrl, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) syncPeekUa(navUrl);
    });
    wc.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && input.key === "Escape") {
        event.preventDefault();
        this.closePeek();
      }
    });
    wc.on("did-start-loading", () => {
      this.peekState.isLoading = true;
      this.emitPeekState();
    });
    wc.on("did-stop-loading", () => {
      this.peekState.isLoading = false;
      this.peekState.url = wc.getURL() || this.peekState.url;
      this.peekState.title = wc.getTitle() || this.peekState.title;
      this.emitPeekState();
    });
    wc.on("did-fail-load", () => {
      this.peekState.isLoading = false;
      this.emitPeekState();
    });
    wc.on("page-title-updated", (_e, title) => {
      this.peekState.title = title || this.peekState.title;
      this.emitPeekState();
    });
    wc.on("did-navigate", (_e, nextUrl) => {
      syncPeekUa(nextUrl);
      this.peekState.url = nextUrl || this.peekState.url;
      this.emitPeekState();
    });
    wc.setWindowOpenHandler(({ url: nextUrl }) => {
      if (nextUrl && (nextUrl.startsWith("http://") || nextUrl.startsWith("https://"))) {
        void syncPeekUa(nextUrl).finally(() => {
          if (!wc.isDestroyed()) void wc.loadURL(nextUrl).catch(() => {});
        });
      }
      return { action: "deny" };
    });

    const bootstrapAndLoadPeek = async () => {
      if (wc.isDestroyed()) return;
      const isFirefoxAuth = isGoogleAuthSignInUrl(url) && getGoogleAuthUserAgentMode() === "firefox";
      const isYtPlayback = isYouTubePlaybackUrl(url) && !isGoogleAuthSignInUrl(url);
      if (!isFirefoxAuth && !isYtPlayback && !wc.getURL()) {
        await Promise.race([
          wc.loadURL("about:blank").catch(() => {}),
          new Promise<void>((resolve) => setTimeout(resolve, 400)),
        ]);
      }
      if (wc.isDestroyed()) return;
      await Promise.race([
        syncPeekUa(url).catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 600)),
      ]);
      if (!wc.isDestroyed()) void wc.loadURL(url).catch(() => {});
    };
    void bootstrapAndLoadPeek();
    this.emitPeekState();
  }

  setPeekBounds(rect: LayoutViewportRect): void {
    this.peekBounds = rect;
    if (!this.peekView || this.window.isDestroyed()) return;
    if (rect.width > 10 && rect.height > 10) {
      this.window.contentView.addChildView(this.peekView);
      this.peekView.setBounds(rect);
      this.peekView.setVisible(true);
    } else {
      this.peekView.setVisible(false);
    }
  }

  closePeek(): void {
    const view = this.peekView;
    this.peekView = null;
    this.peekWorkspaceId = null;
    this.peekBounds = null;
    if (view) {
      try {
        if (!this.window.isDestroyed()) {
          this.window.contentView.removeChildView(view);
        }
        if (!view.webContents.isDestroyed()) {
          view.webContents.close();
        }
      } catch {
        // Ignore
      }
    }
    if (this.peekState.isOpen) {
      this.peekState = {
        isOpen: false,
        url: "",
        title: "",
        isLoading: false,
        sourceTabId: null,
      };
      this.emitPeekState();
    }
  }

  promotePeekToTab(): void {
    const url = this.peekState.url;
    const wsId = this.getActiveWorkspaceId();
    this.closePeek();
    if (url) {
      this.createTab({ url, workspaceId: wsId, focus: true });
    }
  }
}

export function resolveTabPreloadPath(): string {
  return path.join(__dirname, "../../preload/tabPreload.js");
}
