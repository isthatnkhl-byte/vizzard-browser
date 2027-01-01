import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as electron from "electron";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  session,
  shell,
  WebContentsView,
  type DownloadItem,
  type Input,
  type MenuItemConstructorOptions,
} from "electron";
import {
  INCOGNITO_WORKSPACE_ID,
  isIncognitoWorkspace,
  type DownloadRecord,
  type ExtensionInfo,
  type FindInPageState,
  type OwnerCompanionProfile,
  type PendingPermissionPrompt,
  type PendingVaultSavePrompt,
  type PermissionDecision,
  type QuickGoogleLoginPrompt,
  type RoutineRecord,
  type SitePermissionKind,
  type SmtcState,
  type UserArtifactRecord,
} from "../../shared/types";
import { slugifyRoutineCommand } from "../../shared/routines";
import {
  classifyArtifactKind,
  inferArtifactMimeType,
} from "../../shared/artifacts";
import { createVizzardApplication, createDesktopShellState, type DesktopShellState } from "./composition";
import { configureLiveAgentTracePath, recordLiveTraceEvent } from "./agent/agentTraceTelemetry";
import { VizzardSpeechProvider } from "./providers/speechProvider";
import { ingestAttachmentPathsAsync, isSensitiveAttachmentPath } from "./agent/attachments";
import {
  disposeAllPersistentCliSessions,
  disposeStandbyCliSession,
  isCliAgentProvider,
  prewarmPersistentCliSession,
  resolveCliPreset,
} from "./agent/claudeAcpHost";
import { AdblockEngine, KNOWN_ADBLOCK_EXTENSIONS } from "./browser/adblockEngine";
import { computeVizzardThemeTokens } from "../../shared/themeTokens";
import { parseLeadingSlashCommand } from "../../shared/agentSkills";
import { AddressBarSelectionStore } from "./browser/omniboxFrecency";
import {
  PKCE_CONNECTOR_PRESETS,
  loadConnectorTokenBundle,
  revokePkceConnector,
  runPkceConnectorFlow,
  type PkceConnectorId,
  type PkceSecretVaultPort,
} from "./mcp/pkceConnectors";
import { NativeTooltipWindow } from "./browser/nativeTooltipWindow";
import { TabVideoPreviewCoordinator } from "./browser/tabVideoPreviews";
import { WindowPeekController } from "./browser/windowPeek";
import { OnboardingChecklistService, type OnboardingMilestoneId } from "./onboarding/onboardingChecklist";
import { normalizeExactOrigin } from "./browser/devtoolsPrivate";
import { AppUpdater } from "./browser/appUpdater";
import { AutofillPopoverController, generateStrongPassword } from "./browser/autofillPopover";
import { CommandPaletteController, type PaletteItem } from "./browser/commandPalette";
import { WEBMCP_PAGE_BRIDGE_SCRIPT } from "./browser/webMcp";
import { DisplayMediaPickerController } from "./browser/displayMediaPicker";
import {
  downloadWebStoreCrx,
  ExtensionPopupController,
  extractExtensionIdFromInput,
  extractZipBuffer,
  parseCrxBufferToZip,
  readExtensionManifestMetadata,
} from "./browser/extensionManager";
import {
  detectInstalledBrowsers,
  parseNetscapeBookmarksHtml,
  parsePasswordsCsv,
} from "./browser/importer";
import { runBrowserImportInWorker } from "./browser/browserImportWorker";
import {
  canTriggerAutoPip,
  DETECT_PLAYING_VIDEO_SCRIPT,
  PipWindowController,
  shouldAutoDockPip,
} from "./browser/pipWindow";
import { inspectInstallablePage, PwaWindowManager } from "./browser/pwaManager";
import {
  applyGlobalDohConfig,
  applyPendingOriginLocalStorage,
  applyWorkspaceProxy,
  buildChromeUserAgentDataShimScript,
  clearAndRotateIncognitoSession,
  clearWorkspaceSessionData,
  copyWorkspacePartitionData,
  createAgentNetworkRequestGuard,
  createAgentResolvedIpGuard,
  ensureSessionHooks,
  flushTouchedWorkspaceSessions,
  getGoogleAuthUserAgentMode,
  getIncognitoSession,
  getNativeElectronUserAgent,
  getWorkspaceSession,
  isGoogleAuthCompanionUrl,
  isGoogleAuthSignInUrl,
  isGoogleIdentityOrAuthUrl,
  isNativeChromeUaMetadataApplied,
  isProtectedIdentityHost,
  isYouTubePlaybackUrl,
  reduceChromeUserAgent,
  setNativeElectronUserAgent,
} from "./browser/sessionManager";
import {
  attachPopupWindowHandlers,
  buildPopupBrowserWindowOptions,
} from "./browser/popupHelper";
import { SiteInfoPopoverController } from "./browser/siteInfoPopover";
import { OmniboxSuggestOverlayController } from "./browser/omniboxSuggestOverlay";
import {
  OmniboxNotchController,
  ToolsNotchController,
  type OmniboxNotchState,
  type ToolsNotchState,
} from "./browser/topNotchOverlays";
import { buildCombinedSuggestions } from "../../shared/searchSuggestions";
import {
  buildSafeSettingsPatch,
  isLoopbackHostname,
  sanitizeSettingsForClient,
} from "./security/settingsSecurity";
import { TabPoolManager, getCachedFaviconForPage, resolveFaviconForPage, resolveTabPreloadPath, type TabRuntime } from "./browser/tabManager";
import { TabHoverPreviewController } from "./browser/tabHoverPreview";
import {
  buildIncognitoSpawnSpec,
  extractDeepLinkTargetFromArgv,
  normalizeNeverSleepHost,
  registerWindowsBrowserCapabilities,
} from "./browser/osIntegration";
import {
  buildStudioUrl,
  isStudioSupportedDocument,
  loadStudioDocument,
  summarizeDocumentWithAi,
  type StudioAnnotationMark,
  type StudioDocKind,
} from "./browser/documentStudio";
import {
  FileReaderRecentStore,
  buildReaderUrl,
  isReaderSupportedDocument,
  loadReaderDocument,
} from "./documents/filePreview";
import {
  generateDocxBuffer,
  generateDocxFromBlocks,
  generatePptxBuffer,
  generateXlsxBuffer,
  resolveSafeOutputFilePath,
} from "./documents/officeFormats";
import {
  buildClipboardHandoffForGoogle,
  uploadToGoogleDriveWorkspace,
} from "./documents/googleWorkspaceSync";
import { fetchSearchSuggestions } from "./browser/urlUtils";
import { IpcGatekeeper } from "./ipc/ipcGatekeeper";
import { BrowserControlMcpServer } from "./mcp/browserControlServer";
import { McpManager } from "./mcp/mcpManager";
import { launchSystemBrowserOAuth } from "./mcp/systemBrowserOAuth";
import { SmtcService } from "./smtc/smtcService";
import { freeVizzardStorage, inspectVizzardDiskUsage } from "./storage/storageInspector";
import { shouldUseStrictWebRtc } from "./network/leakGuard";
import { VpnManager } from "./network/vpnManager";

export function normalizeUserAgentHeader(raw: string): string {
  return reduceChromeUserAgent(raw);
}

const reservedDownloadPaths = new Set<string>();

function normalizeDownloadPathForCompare(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function resolveUniqueDownloadPath(downloadsDir: string, rawFilename: string): string {
  const safeName =
    path.basename(rawFilename || "download").replace(/[<>:"/\\|?*]/g, "_") || "download";
  const parsed = path.parse(safeName);
  let candidate = path.join(downloadsDir, safeName);
  let counter = 1;
  while (
    fs.existsSync(candidate) ||
    reservedDownloadPaths.has(normalizeDownloadPathForCompare(candidate))
  ) {
    candidate = path.join(downloadsDir, `${parsed.name} (${counter})${parsed.ext}`);
    counter += 1;
  }
  return candidate;
}

const ACCENT_HEX_MAP: Record<string, string> = {
  violet: "#8b5cf6",
  cobalt: "#3b82f6",
  emerald: "#10b981",
  indigo: "#6366f1",
  amber: "#f59e0b",
  rose: "#ec4899",
  teal: "#14b8a6",
  crimson: "#e11d48",
  slate: "#64748b",
  sage: "#65a30d",
  lavender: "#a78bfa",
  copper: "#c2410c",
  aurora: "#6366f1",
  sunset: "#f97316",
  ocean: "#0ea5e9",
  prism: "#8b5cf6",
};

const ACCENT_SECONDARY_HEX_MAP: Record<string, string> = {
  violet: "#c084fc",
  cobalt: "#38bdf8",
  emerald: "#00e5ff",
  indigo: "#818cf8",
  amber: "#fde047",
  rose: "#fb7185",
  teal: "#2dd4bf",
  crimson: "#fb7185",
  slate: "#94a3b8",
  sage: "#a3e635",
  lavender: "#c4b5fd",
  copper: "#fb923c",
  aurora: "#22d3ee",
  sunset: "#ec4899",
  ocean: "#10b981",
  prism: "#f43f5e",
};

function resolveAccentHex(
  s: { accentPreset?: string; customAccentHex?: string } | undefined,
  fallback = "#8b5cf6",
): string {
  if (s?.customAccentHex && /^#[0-9a-fA-F]{6}$/.test(s.customAccentHex)) {
    return s.customAccentHex.toLowerCase();
  }
  return (s?.accentPreset && ACCENT_HEX_MAP[s.accentPreset]) || fallback;
}

function resolveAccentSecondaryHex(
  s: { accentPreset?: string; customAccentHex?: string } | undefined,
  fallback = "#c084fc",
): string {
  if (s?.customAccentHex && /^#[0-9a-fA-F]{6}$/.test(s.customAccentHex)) {
    const hex = s.customAccentHex.toLowerCase();
    const mix = (idx: number) => {
      const v = parseInt(hex.slice(idx, idx + 2), 16);
      return Math.min(255, Math.round(v + (255 - v) * 0.28)).toString(16).padStart(2, "0");
    };
    return `#${mix(1)}${mix(3)}${mix(5)}`;
  }
  return (s?.accentPreset && ACCENT_SECONDARY_HEX_MAP[s.accentPreset]) || fallback;
}

function resolveRuntimeAppVersion(): string {
  try {
    const pkgPath = path.join(app.getAppPath(), "package.json");
    if (fs.existsSync(pkgPath)) {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    }
  } catch {
    // Fallback to app.getVersion()
  }
  return app.getVersion();
}

const IS_INCOGNITO_PROCESS = process.argv.includes("--incognito");
const INCOGNITO_TMP_PREFIX = "vizzard-incog-proc-";

function readIncognitoBaselineSettings(defaultUserDataDir: string): Partial<import("../../shared/types").BrowserSettings> | undefined {
  try {
    const dataRoot = path.join(defaultUserDataDir, "vizzard-data");
    const dbPath = path.join(dataRoot, "vizzard.db");
    let rawSettings: Record<string, unknown> | undefined;

    if (fs.existsSync(dbPath)) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const row = db
            .prepare("SELECT payload_json FROM browser_store_domains WHERE domain_key = 'settings'")
            .get() as { payload_json?: string } | undefined;
          if (row?.payload_json) {
            const parsed = JSON.parse(row.payload_json) as { settings?: Record<string, unknown> };
            rawSettings = parsed.settings;
          }
        } finally {
          db.close();
        }
      } catch {
        // Fall back to legacy JSON files if SQLite db is unavailable or initializing
      }
    }

    if (!rawSettings) {
      const storeFile = path.join(dataRoot, "vizzard-store.json");
      const backupFile = path.join(dataRoot, "vizzard-store.json.migrated.bak");
      const jsonPath = fs.existsSync(storeFile)
        ? storeFile
        : fs.existsSync(backupFile)
          ? backupFile
          : null;
      if (jsonPath) {
        const raw = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as {
          settings?: Record<string, unknown>;
        };
        rawSettings = raw?.settings;
      }
    }

    const s = rawSettings;
    if (!s || typeof s !== "object") return undefined;
    return {
      searchEngine:
        s.searchEngine === "duckduckgo" || s.searchEngine === "bing" ? s.searchEngine : "google",
      tabLayout: s.tabLayout === "top" ? "top" : "left",
      mechanicalKeySounds: typeof s.mechanicalKeySounds === "boolean" ? s.mechanicalKeySounds : true,
      adblockEnabled: typeof s.adblockEnabled === "boolean" ? s.adblockEnabled : true,
      adBlockExceptedSites: Array.isArray(s.adBlockExceptedSites)
        ? s.adBlockExceptedSites.filter((x): x is string => typeof x === "string")
        : [],
      adblockAllowedHosts: Array.isArray(s.adblockAllowedHosts)
        ? s.adblockAllowedHosts.filter((x): x is string => typeof x === "string")
        : [],
      hibernationTimeoutMinutes:
        typeof s.hibernationTimeoutMinutes === "number" ? s.hibernationTimeoutMinutes : 20,
      autoTorInIncognito: typeof s.autoTorInIncognito === "boolean" ? s.autoTorInIncognito : false,
      theme: "dark",
    };
  } catch {
    return undefined;
  }
}

function cleanupStaleIncognitoTempDirs(): void {
  try {
    const tmpRoot = os.tmpdir();
    const cutoff = Date.now() - 6 * 60 * 60 * 1000;
    for (const entry of fs.readdirSync(tmpRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(INCOGNITO_TMP_PREFIX)) continue;
      const full = path.join(tmpRoot, entry.name);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) {
          fs.rmSync(full, { recursive: true, force: true });
        }
      } catch {
        // Ignore locked active incognito dirs
      }
    }
  } catch {
    // Ignore tmpdir scan issues
  }
}

const PERSISTENT_TUNNELS_DIR = path.join(app.getPath("userData"), "vizzard-data", "tunnels");

function launchDetachedIncognitoProcess(): void {
  const spec = buildIncognitoSpawnSpec({
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    appPath: app.getAppPath(),
  });
  const child = spawn(spec.command, spec.args, {
    cwd: os.tmpdir(),
    env: process.env,
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

function createAppWindow(shellState: DesktopShellState): void {
  let mainWindow: BrowserWindow | null = null;
  let uiView: WebContentsView | null = null;
  let ytMusicView: WebContentsView | null = null;
  let ytMusicSessionRef: electron.Session | null = null;
  let ytMusicOpen = false;
  const dataDir = path.join(app.getPath("userData"), "vizzard-data");
  configureLiveAgentTracePath(dataDir);
  const shellCapabilityToken = crypto.randomBytes(32).toString("base64url");
  const ipc = new IpcGatekeeper({ shellCapabilityToken });
  ipc.registerHandlers();
  let runtimeVault: import("./ports/vault").VaultPort | null = null;
  let isVpnActiveRef: () => boolean = () => false;
  const focusMainWindowAfterOAuth = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  };
  const openMcpAuthPopup = async (authUrl: string, signal?: AbortSignal): Promise<void> => {
    await launchSystemBrowserOAuth(authUrl, {
      openExternal: (url) => shell.openExternal(url),
      isAppDefaultBrowser: () =>
        app.isDefaultProtocolClient("https") || app.isDefaultProtocolClient("http"),
      signal,
    });
  };
  const mcpManager = IS_INCOGNITO_PROCESS
    ? undefined
    : new McpManager({
        getVault: () => {
          if (!runtimeVault) throw new Error("The MCP credential vault is not ready.");
          return runtimeVault;
        },
        openAuthorizationUrl: openMcpAuthPopup,
        onOAuthCallbackCompleted: focusMainWindowAfterOAuth,
        onStateChanged: () => {
          void mcpManager?.listConnections()
            .then((connections) => ipc.publishState("mcp.connections", { connections, updatedAt: Date.now() }))
            .catch(() => {});
        },
      });
  let runtimeGoogleDriveTokensRef: Map<string, string> | null = null;
  let tabPoolSecretsRef: (() => string[]) | null = null;
  let sanitizeSmtcStateRef = (s: SmtcState): SmtcState => s;
  const appRuntime = createVizzardApplication({
    dataDir,
    ephemeral: IS_INCOGNITO_PROCESS,
    initialSettings: shellState.incognitoBaselineSettings,
    adapters: {
      ...(mcpManager ? { integrations: mcpManager } : {}),
      isVpnActive: () => isVpnActiveRef(),
      collectExtraSecrets: () => {
        const out: string[] = [];
        if (runtimeGoogleDriveTokensRef) {
          for (const tok of runtimeGoogleDriveTokensRef.values()) {
            if (tok) out.push(tok);
          }
        }
        const sp = store.getSpotifyTokens?.();
        if (sp?.accessToken) out.push(sp.accessToken);
        if (sp?.refreshToken) out.push(sp.refreshToken);
        const mcpTok = browserControlMcpServer?.getStatus?.().token;
        if (mcpTok) out.push(mcpTok);
        if (tabPoolSecretsRef) out.push(...tabPoolSecretsRef());
        return out;
      },
    } as Record<string, unknown>,
    onUserRequestsChanged: (requests) => {
      ipc.publishState("chat.userRequests", { requests });
    },
  });
  runtimeVault = appRuntime.vault;
  const { store, vault, docStudioStore, userRequests } = appRuntime;
  const speechProvider = new VizzardSpeechProvider(() => store.getSettings().ai);
  appRuntime.registerTeardown("speech.dispose", () => speechProvider.dispose());
  const fileReaderRecentStore = new FileReaderRecentStore(app.getPath("userData"));
  let browserControlMcpServer: BrowserControlMcpServer | null = null;
  shellState.activeRuntimeShutdown = () => appRuntime.shutdown(5_000);

  const smtc = new SmtcService({
    onStateChanged: (state) => ipc.publishState("smtc.state", sanitizeSmtcStateRef(state)),
  });

  const initialSettingsSnapshot = store.getSettings();
  const initialStartupTheme = IS_INCOGNITO_PROCESS
    ? "dark"
    : initialSettingsSnapshot.theme === "light"
      ? "light"
      : "dark";
  const initialStartupAccent = initialSettingsSnapshot.accentPreset || "violet";
  const initialThemeTokens = computeVizzardThemeTokens({
    theme: initialStartupTheme,
    accentPreset: initialStartupAccent,
    customAccentHex: initialSettingsSnapshot.customAccentHex,
    isIncognito: IS_INCOGNITO_PROCESS,
  });
  mainWindow = new BrowserWindow({
    width: 1460,
    height: 920,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    frame: false,
    icon: path.join(__dirname, "../../../assets/vizzard.ico"),
    backgroundColor: initialThemeTokens.chromeHex,
    title: IS_INCOGNITO_PROCESS ? "Vizzard — Incognito" : "Vizzard",
  });
  shellState.mainWindow = mainWindow;

  // Isolated Chrome UI shell WebContentsView layer on its own dedicated session
  // so tab adblock listeners and third-party extensions never touch shell CSP or IPC origin.
  const uiShellSession = session.fromPartition("vizzard-shell");
  const shellAllowedPermissions = new Set(["media", "clipboard-sanitized-write", "fullscreen"]);
  const isAuthorizedShellPermCaller = (
    wc: Electron.WebContents | null | undefined,
    isMainFrame = true,
  ): boolean => {
    if (!wc || !uiView || wc.id !== uiView.webContents.id || !isMainFrame) return false;
    return ipc.isAuthorizedShellSender(
      {
        sender: wc,
        senderFrame: wc.mainFrame,
      },
      shellCapabilityToken,
    );
  };
  uiShellSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const mainFrameOk = details?.isMainFrame !== false;
    callback(isAuthorizedShellPermCaller(wc, mainFrameOk) && shellAllowedPermissions.has(permission));
  });
  uiShellSession.setPermissionCheckHandler((wc, permission, _requestingOrigin, details) => {
    const mainFrameOk = details?.isMainFrame !== false;
    return isAuthorizedShellPermCaller(wc, mainFrameOk) && shellAllowedPermissions.has(permission);
  });
  uiView = new WebContentsView({
    webPreferences: {
      session: uiShellSession,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, "../preload/uiPreload.js"),
      additionalArguments: [`--vz-shell-cap=${shellCapabilityToken}`],
    },
  });
  uiView.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const shellDistDir = path.resolve(__dirname, "../../../dist");
  const devShellOrigin =
    !app.isPackaged && process.env.VITE_DEV_SERVER_URL
      ? (() => {
          try {
            const parsed = new URL(process.env.VITE_DEV_SERVER_URL);
            if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
            return isLoopbackHostname(parsed.hostname) ? parsed.origin : null;
          } catch {
            return null;
          }
        })()
      : null;
  const isAllowedShellNav = (navUrl: string): boolean => {
    try {
      const parsed = new URL(navUrl);
      if (devShellOrigin && parsed.origin === devShellOrigin) return true;
      if (parsed.protocol === "file:") {
        const targetFile = path.resolve(fileURLToPath(parsed));
        const cmpTarget = process.platform === "win32" ? targetFile.toLowerCase() : targetFile;
        const cmpDist =
          process.platform === "win32"
            ? (shellDistDir + path.sep).toLowerCase()
            : shellDistDir + path.sep;
        if (cmpTarget.startsWith(cmpDist)) return true;
      }
    } catch {
      // Invalid URL — block navigation
    }
    return false;
  };
  uiView.webContents.on("will-navigate", (event, navUrl) => {
    if (!isAllowedShellNav(navUrl)) event.preventDefault();
  });
  uiView.webContents.on("will-redirect", (event, navUrl) => {
    if (!isAllowedShellNav(navUrl)) event.preventDefault();
  });
  uiView.webContents.on("will-frame-navigate", (event) => {
    if (!isAllowedShellNav(event.url)) event.preventDefault();
  });
  if (!devShellOrigin) {
    uiShellSession.webRequest.onHeadersReceived((details, callback) => {
      const urlStr = details.url || "";
      if (urlStr.startsWith("file://")) {
        const headers: Record<string, string[]> = {};
        for (const [k, v] of Object.entries(details.responseHeaders ?? {})) {
          if (k.toLowerCase() !== "content-security-policy") headers[k] = v;
        }
        headers["Content-Security-Policy"] = [
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https: http:; media-src 'self' blob: data:; font-src 'self' data:; connect-src 'self' blob: https: http://127.0.0.1:* http://localhost:*; object-src 'none'; base-uri 'self'; form-action 'self';",
        ];
        callback({ responseHeaders: headers });
        return;
      }
      callback({ responseHeaders: details.responseHeaders });
    });
  }
  uiView.setBackgroundColor(
    IS_INCOGNITO_PROCESS
      ? "#13151a"
      : initialStartupTheme === "light"
        ? "#000000"
        : "#ffffff",
  );
  mainWindow.contentView.addChildView(uiView);
  ipc.attachShell(uiView.webContents, {
    trustedDistDir: shellDistDir,
    devShellOrigin,
  });
  const popoverPreloadPath = path.join(__dirname, "../preload/popoverPreload.js");
  const tabHoverPreview = new TabHoverPreviewController(mainWindow);
  const siteInfoPopover = new SiteInfoPopoverController(mainWindow, popoverPreloadPath);
  const omniboxSuggestOverlay = new OmniboxSuggestOverlayController(mainWindow, popoverPreloadPath);
  const omniboxNotch = new OmniboxNotchController(mainWindow, popoverPreloadPath);
  const toolsNotch = new ToolsNotchController(mainWindow, popoverPreloadPath);
  const hideTopNotches = (immediate = false) => {
    omniboxNotch.hide(immediate);
    toolsNotch.hide(immediate);
    omniboxSuggestOverlay.hide();
  };
  let lastOmniboxAnchorRect: import("../../shared/types").LayoutViewportRect = {
    x: 260,
    y: 38,
    width: 280,
    height: 28,
  };
  let lastToolsAnchorRect: import("../../shared/types").LayoutViewportRect = {
    x: 1120,
    y: 38,
    width: 52,
    height: 28,
  };
  let omniboxSuggestSeq = 0;
  const notchToolsUiFlags = { readerActive: false, focusMode: false };
  const autofillPopover = new AutofillPopoverController(mainWindow, popoverPreloadPath);
  const commandPalette = new CommandPaletteController(mainWindow, popoverPreloadPath);
  const extensionPopup = new ExtensionPopupController(mainWindow, (url) => {
    tabPool?.createTab({
      url,
      workspaceId: store.getWorkspaces().activeWorkspaceId,
      focus: true,
    });
  });
  const displayMediaPicker = new DisplayMediaPickerController(mainWindow, popoverPreloadPath);
  const activeDisplayPickers = new Set<DisplayMediaPickerController>([displayMediaPicker]);

  let lastUiWidth = 0;
  let lastUiHeight = 0;
  const syncUiBounds = (force = false) => {
    if (!mainWindow || mainWindow.isDestroyed() || !uiView || mainWindow.isMinimized()) return;
    const { width, height } = mainWindow.getContentBounds();
    if (width < 40 || height < 40) return;
    if (!force && width === lastUiWidth && height === lastUiHeight) return;
    lastUiWidth = width;
    lastUiHeight = height;
    uiView.setVisible(true);
    uiView.setBounds({ x: 0, y: 0, width, height });
    if (force) {
      try {
        uiView.webContents.invalidate();
      } catch {
        // Ignore invalidate errors
      }
    }
  };
  syncUiBounds(true);
  mainWindow.on("resize", () => syncUiBounds(false));

  const adblock = new AdblockEngine({
    enabled: store.getSettings().adblockEnabled,
    initialBlockedTotal: store.getBlockedTotal(),
    exceptedSites: store.getSettings().adBlockExceptedSites,
    dataDir,
    deferHeavyLoad: true,
    onChanged: (stats) => {
      if (stats.blockedTotal > store.getBlockedTotal()) {
        store.incrementBlockedTotal(stats.blockedTotal - store.getBlockedTotal());
      }
      ipc.publishState("adblock.state", stats);
    },
  });

  let tabPool!: TabPoolManager;
  let resolveSession!: (workspaceId: string) => electron.Session;

  const vpnManager = new VpnManager({
    dataDir,
    tunnelsDir: PERSISTENT_TUNNELS_DIR,
    resolveSession: (wsId) => resolveSession(wsId),
    getActiveWorkspaceId: () => getEffectiveWorkspaceId(),
    getNetworkConfig: (wsId) => store.getSettings(wsId).networkConfig,
    updateNetworkConfig: (wsId, patch) => {
      if (isIncognitoWorkspace(wsId)) return;
      const cur = store.getSettings(wsId).networkConfig ?? {
        proxyMode: "direct",
        dohPreset: "system",
      };
      const updated = store.updateSettings({ networkConfig: { ...cur, ...patch } }, wsId);
      if (wsId === getEffectiveWorkspaceId()) {
        ipc.publishState("settings.state", updated);
      }
    },
    applySessionNetwork: async (wsId, cfg) => {
      const sesForWs = resolveSession(wsId);
      const socksPort = vpnManager.getWorkspaceStatus(wsId).localSocksPort;
      await applyWorkspaceProxy(sesForWs, cfg, socksPort);
      applyGlobalDohConfig(cfg, vpnManager.hasAnyActiveTunnel());
    },
    applyWebRtcStrictForWorkspace: (wsId, strict) => {
      tabPool?.applyWebRtcPolicyForWorkspace(wsId, strict);
    },
    getAutoTorInIncognito: () => Boolean(store.getSettings().autoTorInIncognito),
    getAntiFingerprintEnabled: () => store.getSettings().antiFingerprint !== false,
    getHttpsOnlyMode: () => store.getSettings().httpsOnlyMode !== false,
    getAutoOnionRedirect: () => Boolean(store.getSettings().autoOnionRedirect),
    onStateChanged: (snapshot) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        ipc.publishState("vpn.state", snapshot);
      }
    },
  });

  vpnManager.killSwitch.registerShellWebContents(uiView.webContents.id);
  isVpnActiveRef = () => vpnManager.isWorkspaceConnected(getEffectiveWorkspaceId());
  const blockedAgentRebindHosts = new Set<string>();
  const getSessionVpnMode = (sesForReq: Electron.Session) => vpnManager.getVpnModeForSession(sesForReq);
  adblock.setKillSwitchGuard((sesForReq, details) =>
    vpnManager.killSwitch.shouldBlockRequest(sesForReq, details),
  );
  adblock.setStrictNetworkGuard((_sesForReq, details) =>
    appRuntime.keepOutStore.isStrictlyBlocked(details.url),
  );
  adblock.setAgentNetworkGuard(
    createAgentNetworkRequestGuard({
      getVpnMode: getSessionVpnMode,
      isKeepOutBlocked: (u) => appRuntime.keepOutStore.isBlocked(u),
      blockedHostsRegistry: blockedAgentRebindHosts,
    }),
  );
  adblock.setAgentResolvedIpGuard(
    createAgentResolvedIpGuard({
      getVpnMode: getSessionVpnMode,
      blockedHostsRegistry: blockedAgentRebindHosts,
    }),
  );
  adblock.setOnionLocationListener((wcId, onionUrl, pageUrl) => {
    tabPool?.setOnionLocationForWebContents(wcId, onionUrl, pageUrl);
  });
  adblock.setMainFrameStatusListener((wcId, statusCode, pageUrl) => {
    tabPool?.setHttpStatusForWebContents(wcId, statusCode, pageUrl);
  });
  userRequests.setHandoffFramePublisher((packet) => {
    ipc.publishState("handoff.frame", packet);
  });
  shellState.activeVpnShutdown = () => vpnManager.shutdownAll();
  shellState.activeVpnLoginHandler = (ev, authInfo, cb, callerSession) =>
    vpnManager.proxyAuth.handleAppLogin(ev, authInfo, cb, callerSession);
  let tabsRestored = false;
  let incognitoActive = IS_INCOGNITO_PROCESS;
  let incognitoSelected = IS_INCOGNITO_PROCESS;
  const incognitoDownloads: DownloadRecord[] = [];
  const incognitoSitePermissions: Record<
    string,
    Partial<Record<SitePermissionKind, PermissionDecision>>
  > = {};
  const getEffectiveWorkspaceId = () =>
    incognitoSelected && incognitoActive
      ? INCOGNITO_WORKSPACE_ID
      : store.getWorkspaces().activeWorkspaceId;
  const getCombinedDownloads = () =>
    incognitoDownloads.length > 0
      ? [...incognitoDownloads, ...store.getDownloads()]
      : store.getDownloads();
  let pendingWorkspaceSetup: { workspaceId: string; previousWorkspaceId: string } | null = null;
  let pendingVaultSave: PendingVaultSavePrompt | null = null;
  let quickLoginPrompt: QuickGoogleLoginPrompt | null = null;
  const dismissedQuickLoginOrigins = new Set<string>();
  const pendingGoogleContinueByTab = new Map<string, { email: string; expiresAt: number }>();
  const interactiveGoogleConnectTabIds = new Set<string>();
  let pendingPermission: {
    prompt: PendingPermissionPrompt;
    resolve: (allow: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  let isHtmlFullscreen = false;
  let deferredExitFullscreenOnRestore = false;
  let wasFullscreenBeforeMinimize = false;
  let preFullscreenMaximized = false;
  let preFullscreenBounds: Electron.Rectangle | null = null;
  let minimizeFromFullscreenTimer: ReturnType<typeof setTimeout> | null = null;
  let uiCommandSeq = 0;
  let uiKeysoundSeq = 0;
  const activeDownloads = new Map<string, DownloadItem>();
  const findState: FindInPageState = {
    activeTabId: null,
    query: "",
    activeMatch: 0,
    totalMatches: 0,
    visible: false,
  };

  const publishWindowState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const full = mainWindow.isFullScreen();
    if (!full && isHtmlFullscreen) {
      isHtmlFullscreen = false;
    }
    ipc.publishState("window.state", {
      isFullscreen: full,
      isHtmlFullscreen,
      isMaximized: mainWindow.isMaximized(),
    });
  };

  let transitionSettleTimers: Array<ReturnType<typeof setTimeout>> = [];
  const syncWindowAfterTransition = (forceClearHtmlFullscreen = false) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (forceClearHtmlFullscreen) {
      isHtmlFullscreen = false;
    }
    for (const t of transitionSettleTimers) clearTimeout(t);
    transitionSettleTimers = [];

    const runSync = (forceRelayout = false) => {
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
      syncUiBounds(true);
      publishWindowState();
      tabPool?.relayout(forceRelayout);
    };
    runSync(true);
    // Windows frameless windows settle final workArea/DPI bounds asynchronously after leaving fullscreen/maximize
    transitionSettleTimers.push(setTimeout(() => runSync(false), 60));
    transitionSettleTimers.push(
      setTimeout(() => {
        runSync(true);
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isMinimized()) {
          publishUiCommand("sync-layout");
        }
      }, 190),
    );
    transitionSettleTimers.push(
      setTimeout(() => {
        runSync(true);
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isMinimized()) {
          publishUiCommand("sync-layout");
        }
      }, 380),
    );
  };

  const publishUiCommand = (
    kind:
      | "focus-omnibox"
      | "open-find"
      | "toggle-ai"
      | "toggle-sidebar"
      | "toggle-focus"
      | "toggle-tab-layout"
      | "open-drawer"
      | "open-url"
      | "toggle-reader"
      | "toggle-bookmarks-bar"
      | "sync-layout"
      | "omnibox-suggest-done",
    extras?: {
      drawer?:
        | "vpn"
        | "downloads"
        | "shield"
        | "extensions"
        | "reader"
        | "vault"
        | "sessions"
        | "audio-mixer"
        | null;
      url?: string;
    },
  ) => {
    if (
      kind !== "open-url" &&
      kind !== "sync-layout" &&
      kind !== "omnibox-suggest-done" &&
      uiView &&
      !uiView.webContents.isDestroyed()
    ) {
      uiView.webContents.focus();
    }
    uiCommandSeq += 1;
    ipc.publishState("ui.command", { seq: uiCommandSeq, kind, ...extras });
  };

  const appUpdater = new AppUpdater({
    currentVersion: resolveRuntimeAppVersion(),
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    logFilePath: path.join(app.getPath("userData"), "updater.log"),
    onChange: (nextUpdateState) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        ipc.publishState("update.state", nextUpdateState);
      }
    },
    onQuitForInstall: () => {
      app.quit();
    },
  });
  ipc.publishState("update.state", appUpdater.getState());

  mainWindow.on("enter-full-screen", () => {
    if (mainWindow && !mainWindow.isDestroyed() && !preFullscreenBounds) {
      preFullscreenMaximized = mainWindow.isMaximized();
      try {
        preFullscreenBounds = mainWindow.getNormalBounds();
      } catch {
        preFullscreenBounds = null;
      }
    }
    syncWindowAfterTransition(false);
  });
  mainWindow.on("leave-full-screen", () => {
    lastUiWidth = 0;
    lastUiHeight = 0;
    const active = tabPool?.getActiveTab();
    const wc = active?.view?.webContents;
    if (isHtmlFullscreen && wc && !wc.isDestroyed()) {
      void wc.executeJavaScript("if (document.fullscreenElement) document.exitFullscreen().catch(()=>{})", true).catch(() => {});
    }
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isMinimized()) {
      try {
        const cur = mainWindow.getContentBounds();
        if ((cur.width < 320 || cur.height < 240) && preFullscreenBounds) {
          mainWindow.setBounds(preFullscreenBounds);
        }
        if (preFullscreenMaximized && !mainWindow.isMaximized()) {
          mainWindow.maximize();
        }
      } catch {
        // Ignore bounds restore failure
      }
    }
    preFullscreenMaximized = false;
    preFullscreenBounds = null;
    syncWindowAfterTransition(true);
  });
  const handleWindowRestore = () => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
    lastUiWidth = 0;
    lastUiHeight = 0;
    const shouldExitFullscreen =
      deferredExitFullscreenOnRestore || wasFullscreenBeforeMinimize;
    deferredExitFullscreenOnRestore = false;
    wasFullscreenBeforeMinimize = false;
    if (shouldExitFullscreen) {
      isHtmlFullscreen = false;
      const active = tabPool?.getActiveTab();
      const wc = active?.view?.webContents;
      if (wc && !wc.isDestroyed()) {
        void wc
          .executeJavaScript("if (document.fullscreenElement) document.exitFullscreen().catch(()=>{})", true)
          .catch(() => {});
      }
      if (mainWindow.isFullScreen()) {
        mainWindow.setFullScreen(false);
      }
      try {
        const cur = mainWindow.getContentBounds();
        if ((cur.width < 320 || cur.height < 240) && preFullscreenBounds) {
          mainWindow.setBounds(preFullscreenBounds);
        }
        if (preFullscreenMaximized && !mainWindow.isMaximized()) {
          mainWindow.maximize();
        }
      } catch {
        // Ignore bounds restore errors
      }
      syncWindowAfterTransition(true);
    } else {
      syncWindowAfterTransition(false);
    }
  };
  mainWindow.on("restore", handleWindowRestore);
  mainWindow.on("show", handleWindowRestore);
  mainWindow.on("focus", () => {
    if (wasFullscreenBeforeMinimize || deferredExitFullscreenOnRestore) {
      handleWindowRestore();
    }
  });
  mainWindow.on("maximize", () => syncWindowAfterTransition(false));
  mainWindow.on("unmaximize", () => syncWindowAfterTransition(false));
  mainWindow.on("app-command", (_ev, cmd) => {
    const active = tabPool?.getActiveTab();
    if (!active) return;
    if (cmd === "browser-backward") active.goBack();
    else if (cmd === "browser-forward") active.goForward();
  });

  let historyPublishTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleHistoryPublish = () => {
    if (historyPublishTimer) return;
    historyPublishTimer = setTimeout(() => {
      historyPublishTimer = null;
      if (!mainWindow || mainWindow.isDestroyed()) return;
      ipc.publishState("history.state", { history: store.getHistory(getEffectiveWorkspaceId()) });
    }, 160);
  };

  const publishTabsAndAdblock = () => {
    if (!tabPool || !mainWindow || mainWindow.isDestroyed()) return;
    if (tabsRestored) {
      const exported = tabPool.exportPersistedTabs();
      store.setPersistedTabs(exported.tabs, exported.activeTabIndexByWorkspace, exported.tabGroups);
    }
    const workspaces = IS_INCOGNITO_PROCESS ? [] : store.getWorkspaces().workspaces;
    const activeWorkspaceId = getEffectiveWorkspaceId();
    const payload = tabPool.getStatePayload();
    ipc.publishState("tabs.state", {
      ...payload,
      workspaces,
      activeWorkspaceId,
      incognitoActive,
      favorites: store.getFavorites(activeWorkspaceId),
      pendingWorkspaceSetup,
    });
    const active = tabPool.getActiveTab();
    const activeWc = active?.view?.webContents;
    ipc.publishState(
      "adblock.state",
      adblock.getStats(
        activeWc && !activeWc.isDestroyed() ? activeWc.id : null,
        active?.currentUrl ?? "",
      ),
    );
  };

  const publishBrowseTime = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const records = store.getBrowseTimeList(getEffectiveWorkspaceId());
    const todayTotalMs = records.reduce((acc, r) => acc + r.todayMs, 0);
    const allTimeTotalMs = records.reduce((acc, r) => acc + r.totalMs, 0);
    ipc.publishState("browsetime.state", { records, todayTotalMs, allTimeTotalMs });
  };

  const publishVaultState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const activeWsId = getEffectiveWorkspaceId();
    ipc.publishState("vault.state", {
      entries: isIncognitoWorkspace(activeWsId) ? [] : vault.listEntries(activeWsId),
      pendingSave: pendingVaultSave,
      encryptionAvailable: vault.isEncryptionAvailable(),
    });
  };

  const applyOwnerOnlyAcl = (targetFilePath: string): void => {
    if (process.platform === "win32") {
      try {
        const user = os.userInfo().username;
        const domain = process.env.USERDOMAIN;
        const principal = domain ? `${domain}\\${user}` : user;
        if (principal) {
          const sysRoot = process.env.SystemRoot || "C:\\Windows";
          const icaclsExe = path.join(sysRoot, "System32", "icacls.exe");
          execFileSync(icaclsExe, [targetFilePath, "/inheritance:r", "/grant:r", `${principal}:(R,W)`], {
            windowsHide: true,
            stdio: "ignore",
          });
        }
      } catch {
        // Best-effort NTFS ACL hardening before atomic rename
      }
    } else {
      try { fs.chmodSync(targetFilePath, 0o600); } catch { /* ignore */ }
    }
  };

  let getMemorySkills: (() => Array<{ name: string; description: string; source: "builtin" | "workflow" }>) | null = null;

  const buildMemorySnapshot = () => {
    const activeWsId = getEffectiveWorkspaceId();
    if (IS_INCOGNITO_PROCESS || isIncognitoWorkspace(activeWsId)) {
      return {
        entries: [],
        archive: [],
        byteSize: 0,
        liveByteSize: 0,
        maxBytes: 262_144,
        curatorConfigured: false,
        skills: [],
        learnedSkills: [],
      };
    }
    const base = appRuntime.memoryService.getState();
    return {
      ...base,
      skills: getMemorySkills ? getMemorySkills() : [],
      learnedSkills: appRuntime.learnedSkills.listAll(),
    };
  };

  const publishMemoryState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    ipc.publishState("memory.state", buildMemorySnapshot());
  };
  appRuntime.memoryService.subscribe(() => publishMemoryState());
  appRuntime.learnedSkills.subscribe(() => publishMemoryState());

  const publishProfileState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const snap = store.getGoogleProfileState();
    const activeTab = tabPool?.getActiveTab();
    const activePrompt =
      quickLoginPrompt &&
      activeTab &&
      quickLoginPrompt.tabId === activeTab.id &&
      snap.accounts.length > 0 &&
      !isIncognitoWorkspace(activeTab.workspaceId)
        ? quickLoginPrompt
        : null;
    if (quickLoginPrompt && !activePrompt && !activeTab) {
      quickLoginPrompt = null;
    }
    ipc.publishState("profile.state", {
      accounts: snap.accounts,
      activeAccountId: snap.activeAccountId,
      quickLoginPrompt: activePrompt,
    });
  };

  const publishPermissionsState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const activeWsId = getEffectiveWorkspaceId();
    ipc.publishState("permissions.state", {
      originPermissions: isIncognitoWorkspace(activeWsId)
        ? { ...incognitoSitePermissions }
        : store.getSitePermissions(activeWsId),
      pendingPrompt: pendingPermission?.prompt ?? null,
    });
  };

  const publishSessionsState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const activeWsId = getEffectiveWorkspaceId();
    ipc.publishState("sessions.state", {
      collections: store.getSavedSessions(activeWsId),
    });
  };

  const publishAppsState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    ipc.publishState("apps.state", { apps: store.getInstalledApps() });
  };

  const publishActiveWorkspaceData = () => {
    const activeWsId = getEffectiveWorkspaceId();
    const wsSettings = store.getSettings(activeWsId);
    adblock.applyWorkspaceConfig(
      wsSettings.adblockEnabled,
      wsSettings.adBlockExceptedSites,
      wsSettings.adblockAllowedHosts ?? [],
    );
    const activeSes = resolveSession(activeWsId);
    const activeVpnPort = vpnManager.getWorkspaceStatus(activeWsId).localSocksPort;
    void applyWorkspaceProxy(activeSes, wsSettings.networkConfig, activeVpnPort);
    applyGlobalDohConfig(wsSettings.networkConfig, vpnManager.hasAnyActiveTunnel());
    ipc.publishState("settings.state", wsSettings);
    ipc.publishState("vpn.state", vpnManager.getStateSnapshot());
    ipc.publishState("bookmarks.state", { bookmarks: store.getBookmarks(activeWsId) });
    ipc.publishState("history.state", { history: store.getHistory(activeWsId) });
    publishBrowseTime();
    publishVaultState();
    publishMemoryState();
    publishProfileState();
    publishPermissionsState();
    publishSessionsState();
    publishTabsAndAdblock();
  };

  const upsertIncognitoDownload = (record: DownloadRecord): DownloadRecord[] => {
    const idx = incognitoDownloads.findIndex((d) => d.id === record.id);
    if (idx >= 0) incognitoDownloads[idx] = record;
    else incognitoDownloads.unshift(record);
    if (incognitoDownloads.length > 100) incognitoDownloads.length = 100;
    return getCombinedDownloads();
  };

  const handleWillDownload = (_ev: any, item: DownloadItem, webContents?: electron.WebContents) => {
    if ((item as unknown as { __vzQuarantineClaimed?: boolean }).__vzQuarantineClaimed) {
      return;
    }
    const id = crypto.randomUUID();
    const filename = item.getFilename();
    const url = item.getURL();
    const dlTab = webContents ? tabPool?.findTabByWebContents(webContents) : undefined;
    const isIncognitoDownload = Boolean(
      (dlTab && isIncognitoWorkspace(dlTab.workspaceId)) ||
        (webContents && webContents.session === getIncognitoSession()),
    );
    let savePath = resolveUniqueDownloadPath(app.getPath("downloads"), filename);
    reservedDownloadPaths.add(normalizeDownloadPathForCompare(savePath));
    const downloadWorkspaceId = dlTab?.workspaceId ?? getEffectiveWorkspaceId();
    if (store.getSettings(downloadWorkspaceId).askDownloadLocation && mainWindow && !mainWindow.isDestroyed()) {
      const chosen = dialog.showSaveDialogSync(mainWindow, {
        title: "Save File As",
        defaultPath: savePath,
      });
      if (!chosen) {
        reservedDownloadPaths.delete(normalizeDownloadPathForCompare(savePath));
        item.cancel();
        return;
      }
      reservedDownloadPaths.delete(normalizeDownloadPathForCompare(savePath));
      savePath = chosen;
      reservedDownloadPaths.add(normalizeDownloadPathForCompare(savePath));
    }
    item.setSavePath(savePath);
    activeDownloads.set(id, item);

    const startedAt = Date.now();
    let lastBytes = 0;
    let lastTickAt = startedAt;
    let smoothedSpeed = 0;

    const emitDownload = (state: DownloadRecord["state"]) => {
      const resolvedPath = item.getSavePath() || savePath;
      const receivedBytes = item.getReceivedBytes();
      const totalBytes = item.getTotalBytes();
      const now = Date.now();
      const dtSec = (now - lastTickAt) / 1000;
      if (state === "progressing" && !item.isPaused() && dtSec >= 0.25) {
        const instantSpeed = Math.max(0, (receivedBytes - lastBytes) / dtSec);
        smoothedSpeed = smoothedSpeed > 0 ? smoothedSpeed * 0.65 + instantSpeed * 0.35 : instantSpeed;
        lastBytes = receivedBytes;
        lastTickAt = now;
      }
      const etaSeconds =
        state === "progressing" &&
        !item.isPaused() &&
        totalBytes > receivedBytes &&
        smoothedSpeed > 100
          ? Math.ceil((totalBytes - receivedBytes) / smoothedSpeed)
          : undefined;

      const rec: DownloadRecord = {
        id,
        filename: path.basename(resolvedPath) || filename,
        url,
        savePath: resolvedPath,
        receivedBytes,
        totalBytes,
        state,
        isPaused: state === "progressing" ? item.isPaused() : false,
        speedBytesPerSec: state === "progressing" ? Math.round(smoothedSpeed) : 0,
        etaSeconds,
        startedAt,
      };
      const list = isIncognitoDownload
        ? upsertIncognitoDownload(rec)
        : store.upsertDownload(rec);
      ipc.publishState("downloads.state", { downloads: list });
    };

    emitDownload("progressing");
    item.on("updated", () => emitDownload("progressing"));
    item.once("done", (_e, state) => {
      activeDownloads.delete(id);
      reservedDownloadPaths.delete(normalizeDownloadPathForCompare(savePath));
      emitDownload(
        state === "completed"
          ? "completed"
          : state === "cancelled"
            ? "cancelled"
            : "interrupted",
      );
    });
  };

  const resolvePermissionWorkspaceId = (wc: electron.WebContents | null): string => {
    try {
      return (wc ? tabPool?.findTabByWebContents(wc)?.workspaceId : undefined) || getEffectiveWorkspaceId();
    } catch {
      return getEffectiveWorkspaceId();
    }
  };

  const getSitePermissionDecision = (
    origin: string,
    permission: SitePermissionKind,
    wsId: string,
  ): PermissionDecision => {
    if (isIncognitoWorkspace(wsId)) {
      return incognitoSitePermissions[origin]?.[permission] ?? "ask";
    }
    return store.getSitePermission(origin, permission, wsId);
  };

  const setSitePermissionDecision = (
    origin: string,
    permission: SitePermissionKind,
    decision: PermissionDecision,
    wsId: string,
  ) => {
    if (isIncognitoWorkspace(wsId)) {
      if (decision === "ask") {
        if (incognitoSitePermissions[origin]) {
          delete incognitoSitePermissions[origin][permission];
          if (Object.keys(incognitoSitePermissions[origin]).length === 0) {
            delete incognitoSitePermissions[origin];
          }
        }
      } else {
        if (!incognitoSitePermissions[origin]) incognitoSitePermissions[origin] = {};
        incognitoSitePermissions[origin][permission] = decision;
      }
      return;
    }
    store.setSitePermission(origin, permission, decision, wsId);
  };

  const checkSitePermission = ({
    webContents,
    origin,
    permission,
  }: {
    webContents: electron.WebContents | null;
    origin: string;
    permission: SitePermissionKind;
  }) => {
    const wsId = resolvePermissionWorkspaceId(webContents);
    return getSitePermissionDecision(origin, permission, wsId);
  };

  const requestSitePermission = async ({
    webContents,
    origin,
    permission,
  }: {
    webContents: electron.WebContents;
    origin: string;
    permission: SitePermissionKind;
  }): Promise<boolean> => {
    const sourceTab = tabPool?.findTabByWebContents(webContents);
    const wsId = sourceTab?.workspaceId || getEffectiveWorkspaceId();
    const stored = getSitePermissionDecision(origin, permission, wsId);
    if (stored === "allow") return true;
    if (stored === "block") return false;

    if (!sourceTab) {
      const ownerWin = BrowserWindow.fromWebContents(webContents) ?? BrowserWindow.getFocusedWindow();
      if (ownerWin && !ownerWin.isDestroyed() && ownerWin !== mainWindow) {
        const result = await dialog.showMessageBox(ownerWin, {
          type: "question",
          buttons: ["Allow", "Block"],
          defaultId: 1,
          cancelId: 1,
          title: "Site Permission",
          message: `${origin} requests access to ${permission}`,
          checkboxLabel: "Remember for this site",
          checkboxChecked: false,
        });
        const allow = result.response === 0;
        if (result.checkboxChecked) {
          setSitePermissionDecision(origin, permission, allow ? "allow" : "block", wsId);
          publishPermissionsState();
        }
        return allow;
      }
    }

    if (pendingPermission) {
      clearTimeout(pendingPermission.timer);
      pendingPermission.resolve(false);
      pendingPermission = null;
    }

    return new Promise<boolean>((resolve) => {
      const prompt: PendingPermissionPrompt = {
        id: `perm-${crypto.randomUUID().slice(0, 8)}`,
        workspaceId: wsId,
        origin,
        permission,
        tabId: sourceTab?.id,
      };
      const timer = setTimeout(() => {
        if (pendingPermission?.prompt.id === prompt.id) {
          pendingPermission = null;
          publishPermissionsState();
          resolve(false);
        }
      }, 30_000);
      pendingPermission = { prompt, resolve, timer };
      publishPermissionsState();
    });
  };

  const handleDisplayMediaRequest = async (
    request: electron.DisplayMediaRequestHandlerHandlerRequest,
  ): Promise<electron.Streams> => {
    const curSettings = store.getSettings();
    const accentHex = resolveAccentHex(curSettings, "#10b981");
    const theme = curSettings.theme === "light" ? "light" : "dark";
    let hostLabel = "This site";
    try {
      if (request.securityOrigin) {
        hostLabel = new URL(request.securityOrigin).hostname || request.securityOrigin;
      }
    } catch {
      hostLabel = request.securityOrigin || "This site";
    }

    let targetWindow: BrowserWindow | null = mainWindow;
    try {
      const reqFrame = (request as { frame?: { top?: { routingId?: number } } }).frame;
      const focused = BrowserWindow.getFocusedWindow();
      const matchedTab = request.securityOrigin
        ? tabPool?.getActiveTab()
        : undefined;
      if (
        !reqFrame &&
        focused &&
        !focused.isDestroyed() &&
        focused !== mainWindow
      ) {
        targetWindow = focused;
      } else if (reqFrame && focused && !focused.isDestroyed() && focused !== mainWindow) {
        if (!matchedTab || matchedTab.workspaceId !== store.getWorkspaces().activeWorkspaceId) {
          targetWindow = focused;
        }
      }
    } catch {
      // Fallback to mainWindow
    }

    if (!targetWindow || targetWindow.isDestroyed()) return {};

    if (targetWindow === mainWindow) {
      const active = tabPool?.getActiveTab();
      const picked = await displayMediaPicker.pickSource({
        origin: hostLabel,
        audioRequested: request.audioRequested,
        theme,
        accentHex,
      });
      if (active) {
        active.hasActiveCapture = Boolean(picked && (picked.video || picked.audio));
      }
      return picked;
    }

    const popupPicker = new DisplayMediaPickerController(targetWindow, popoverPreloadPath);
    activeDisplayPickers.add(popupPicker);
    try {
      return await popupPicker.pickSource({
        origin: hostLabel,
        audioRequested: request.audioRequested,
        theme,
        accentHex,
      });
    } finally {
      activeDisplayPickers.delete(popupPicker);
      popupPicker.destroy();
    }
  };

  const buildSessionHooks = () => ({
    adblock,
    uiShellWcId: uiView?.webContents && !uiView.webContents.isDestroyed() ? uiView.webContents.id : 0,
    normalizeUserAgent: normalizeUserAgentHeader,
    getVpnMode: (targetSes: electron.Session) => vpnManager.getVpnModeForSession(targetSes),
    onDownload: handleWillDownload,
    checkPermission: checkSitePermission,
    onPermissionRequest: requestSitePermission,
    onDisplayMediaRequest: handleDisplayMediaRequest,
  });

  const loadedSessions = new Set<electron.Session>();
  const getSessionExtApi = (targetSes: electron.Session) =>
    (targetSes as unknown as {
      extensions?: {
        loadExtension: (p: string, opts?: { allowFileAccess?: boolean }) => Promise<electron.Extension>;
        getAllExtensions: () => electron.Extension[];
        removeExtension: (id: string) => void;
      };
    }).extensions;

  const getSessionExtensions = (targetSes: electron.Session): electron.Extension[] => {
    const extApi = getSessionExtApi(targetSes);
    return extApi ? extApi.getAllExtensions() : targetSes.getAllExtensions();
  };

  const removeSessionExtension = (targetSes: electron.Session, extensionId: string): void => {
    const extApi = getSessionExtApi(targetSes);
    if (extApi) {
      extApi.removeExtension(extensionId);
    } else {
      targetSes.removeExtension(extensionId);
    }
  };

  const ensureExtensionOnSession = async (targetSes: electron.Session, dirPath: string) => {
    const extApi = getSessionExtApi(targetSes);
    const existing = getSessionExtensions(targetSes);
    const cleanDir = path.resolve(dirPath).toLowerCase();
    const already = existing.find((e) => path.resolve(e.path).toLowerCase() === cleanDir);
    if (already) return already;
    if (extApi) {
      return extApi.loadExtension(dirPath, { allowFileAccess: false });
    }
    return targetSes.loadExtension(dirPath, { allowFileAccess: false });
  };

  const syncExtensionsToSession = (targetSes: electron.Session) => {
    if (loadedSessions.has(targetSes)) return;
    loadedSessions.add(targetSes);
    const loadJobs: Array<Promise<boolean>> = [];
    for (const extPath of store.getSavedExtensionPaths()) {
      if (fs.existsSync(extPath)) {
        loadJobs.push(
          ensureExtensionOnSession(targetSes, extPath)
            .then(() => true)
            .catch(() => false),
        );
      }
    }
    if (loadJobs.length > 0 && targetSes === ses) {
      void Promise.all(loadJobs).then((results) => {
        if (results.some(Boolean)) {
          publishExtensions();
        }
      });
    }
  };

  const installExtensionFromDirectory = async (dirPath: string) => {
    let firstExt: electron.Extension | null = null;
    for (const targetSes of loadedSessions) {
      try {
        const ext = await ensureExtensionOnSession(targetSes, dirPath);
        if (!firstExt) firstExt = ext;
      } catch (err) {
        if (!firstExt && targetSes === ses) throw err;
      }
    }
    if (!firstExt) {
      firstExt = await ensureExtensionOnSession(ses, dirPath);
    }
    store.addExtensionPath(dirPath);
    store.flushSync();
    publishExtensions();
    return firstExt;
  };

  const removeExtensionEverywhere = (extensionId: string) => {
    let removedPath: string | undefined;
    for (const targetSes of loadedSessions) {
      try {
        const all = getSessionExtensions(targetSes);
        const match = all.find((e) => e.id === extensionId);
        if (match?.path) removedPath = match.path;
        removeSessionExtension(targetSes, extensionId);
      } catch {
        // Ignore session cleanup errors
      }
    }
    if (removedPath) {
      store.removeExtensionPath(removedPath);
      const managedRoot = path.resolve(dataDir, "extensions");
      const resolvedRemoved = path.resolve(removedPath);
      if (resolvedRemoved.startsWith(managedRoot + path.sep)) {
        fs.rmSync(resolvedRemoved, { recursive: true, force: true });
      }
    }
    const managedByIdDir = path.join(dataDir, "extensions", extensionId);
    if (/^[a-p]{32}$/i.test(extensionId) && fs.existsSync(managedByIdDir)) {
      store.removeExtensionPath(managedByIdDir);
      fs.rmSync(managedByIdDir, { recursive: true, force: true });
    }
    store.flushSync();
    publishExtensions();
  };

  const openIncognitoSession = (_opts?: { createNewTab?: boolean }) => {
    // Launch a completely separate OS process & window so Incognito never sits over normal tabs
    launchDetachedIncognitoProcess();
  };

  const closeIncognitoSession = async () => {
    await vpnManager.disconnectWorkspace(INCOGNITO_WORKSPACE_ID).catch(() => {});
    if (IS_INCOGNITO_PROCESS) {
      incognitoDownloads.length = 0;
      for (const originKey of Object.keys(incognitoSitePermissions)) {
        delete incognitoSitePermissions[originKey];
      }
      if (tabPool) {
        await tabPool.closeWorkspaceTabs(INCOGNITO_WORKSPACE_ID);
      }
      await clearAndRotateIncognitoSession();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.close();
      }
      return;
    }
    if (!incognitoActive && !tabPool.hasTabsInWorkspace(INCOGNITO_WORKSPACE_ID)) return;
    tabHoverPreview.hide();
    siteInfoPopover.hide();
    hideTopNotches();
    autofillPopover.hide();
    for (const d of incognitoDownloads) {
      const activeDl = activeDownloads.get(d.id);
      if (activeDl) {
        try {
          activeDl.cancel();
        } catch {
          // Ignore
        }
        activeDownloads.delete(d.id);
      }
    }
    incognitoDownloads.length = 0;
    for (const originKey of Object.keys(incognitoSitePermissions)) {
      delete incognitoSitePermissions[originKey];
    }
    if (pendingPermission && isIncognitoWorkspace(pendingPermission.prompt.workspaceId)) {
      clearTimeout(pendingPermission.timer);
      pendingPermission.resolve(false);
      pendingPermission = null;
    }
    if (pendingVaultSave && isIncognitoWorkspace(pendingVaultSave.workspaceId)) {
      pendingVaultSave = null;
    }
    incognitoActive = false;
    const wasViewing = incognitoSelected;
    incognitoSelected = false;
    await tabPool.closeWorkspaceTabs(INCOGNITO_WORKSPACE_ID);
    await clearAndRotateIncognitoSession();
    if (wasViewing) {
      const returnWsId = store.getWorkspaces().activeWorkspaceId;
      const { hasTabs } = tabPool.switchWorkspace(returnWsId);
      if (!hasTabs) {
        tabPool.createTab({ url: "vizzard://newtab", workspaceId: returnWsId, focus: true });
      }
    }
    ipc.publishState("downloads.state", { downloads: store.getDownloads() });
    publishActiveWorkspaceData();
  };

  resolveSession = (workspaceId: string): electron.Session => {
    if (isIncognitoWorkspace(workspaceId)) {
      const incSes = getIncognitoSession();
      ensureSessionHooks(incSes, buildSessionHooks());
      return incSes;
    }
    const ws = store.getWorkspaces().workspaces.find((w) => w.id === workspaceId);
    if (workspaceId === "ws-default" && (!ws || ws.isolatedSession === false)) {
      ensureSessionHooks(session.defaultSession, buildSessionHooks(), "default");
      syncExtensionsToSession(session.defaultSession);
      return session.defaultSession;
    }
    const wsSes = getWorkspaceSession(workspaceId);
    ensureSessionHooks(wsSes, buildSessionHooks(), `ws-${workspaceId}`);
    syncExtensionsToSession(wsSes);
    return wsSes;
  };

  tabPool = new TabPoolManager({
    window: mainWindow,
    tabPreloadPath: resolveTabPreloadPath(),
    adblock,
    getSettings: (workspaceId) => store.getSettings(workspaceId ?? getEffectiveWorkspaceId()),
    getActiveWorkspaceId: getEffectiveWorkspaceId,
    resolveSession,
    isHttpsOnlyEnabled: (wsId) =>
      store.getSettings(wsId).httpsOnlyMode !== false ||
      vpnManager.getWorkspaceStatus(wsId).backend === "tor" ||
      isIncognitoWorkspace(wsId),
    isAutoOnionActive: (wsId) => {
      const st = vpnManager.getWorkspaceStatus(wsId);
      return Boolean(store.getSettings(wsId).autoOnionRedirect && st.backend === "tor" && st.phase === "connected");
    },
    onActiveTabChanged: (prevTabId, nextTabId) => {
      void handleActiveTabChangedForAutoPip(prevTabId, nextTabId);
      if (prevTabId && prevTabId !== nextTabId) {
        displayMediaPicker.cancelPending();
      }
      if (quickLoginPrompt && quickLoginPrompt.tabId !== nextTabId) {
        quickLoginPrompt = null;
        publishProfileState();
      }
    },
    onTabsChanged: () => {
      publishTabsAndAdblock();
      if (!tabPool.getActiveTab()) {
        displayMediaPicker.cancelPending();
      }
      if (quickLoginPrompt && !tabPool.getTab(quickLoginPrompt.tabId)) {
        quickLoginPrompt = null;
        publishProfileState();
      }
    },
    onLastIncognitoTabClosed: () => {
      void closeIncognitoSession();
    },
    onNavigationCommitted: (tabId, url, title) => {
      if (tabPool.getActiveTab()?.id === tabId) {
        displayMediaPicker.cancelPending();
      }
      const wsId = tabPool.getTab(tabId)?.workspaceId;
      if (quickLoginPrompt && quickLoginPrompt.tabId === tabId) {
        try {
          const newOrigin = new URL(url).origin;
          if (newOrigin !== quickLoginPrompt.origin) {
            quickLoginPrompt = null;
            publishProfileState();
          }
        } catch {
          quickLoginPrompt = null;
          publishProfileState();
        }
      }
      if (isIncognitoWorkspace(wsId)) return;
      store.recordHistory(url, title, wsId);
      if (!wsId || wsId === getEffectiveWorkspaceId()) {
        scheduleHistoryPublish();
      }
    },
    onZoomPersisted: (siteKey, factor, workspaceId) => {
      if (isIncognitoWorkspace(workspaceId)) return;
      const current = store.getSettings(workspaceId).websiteZoom;
      const updated = store.updateSettings(
        {
          websiteZoom: { ...current, [siteKey]: factor },
        },
        workspaceId,
      );
      if (workspaceId === getEffectiveWorkspaceId()) {
        ipc.publishState("settings.state", updated);
      }
    },
    onFoundInPage: (tabId, activeMatch, totalMatches) => {
      findState.activeTabId = tabId;
      findState.activeMatch = activeMatch;
      findState.totalMatches = totalMatches;
      ipc.publishState("find.state", { ...findState });
    },
    onHtmlFullscreenChanged: (_tabId, entering) => {
      isHtmlFullscreen = entering;
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (entering) {
        preFullscreenMaximized = mainWindow.isMaximized();
        try {
          preFullscreenBounds = mainWindow.getNormalBounds();
        } catch {
          preFullscreenBounds = null;
        }
      }
      if (mainWindow.isMinimized()) {
        if (!entering) {
          deferredExitFullscreenOnRestore = true;
        }
        return;
      }
      if (mainWindow.isFullScreen() !== entering) {
        mainWindow.setFullScreen(entering);
      }
      syncWindowAfterTransition(!entering);
    },
    onShortcutInput: (_tabId, input) => handleShortcutInput(input),
    onBrowseTimeTick: (domain, durationMs, faviconUrl, workspaceId) => {
      if (isIncognitoWorkspace(workspaceId)) return;
      store.recordBrowseTime(domain, durationMs, faviconUrl, workspaceId);
      if (!workspaceId || workspaceId === getEffectiveWorkspaceId()) {
        publishBrowseTime();
      }
    },
    onBrowseVisit: (domain, faviconUrl, workspaceId) => {
      if (isIncognitoWorkspace(workspaceId)) return;
      store.recordBrowseVisit(domain, faviconUrl, workspaceId);
      if (!workspaceId || workspaceId === getEffectiveWorkspaceId()) {
        publishBrowseTime();
      }
    },
    onWorkspaceFocused: (workspaceId) => {
      if (isIncognitoWorkspace(workspaceId)) {
        if (!incognitoSelected) {
          incognitoActive = true;
          incognitoSelected = true;
          pendingWorkspaceSetup = null;
          publishActiveWorkspaceData();
        }
        return;
      }
      if (incognitoSelected || workspaceId !== store.getWorkspaces().activeWorkspaceId) {
        incognitoSelected = false;
        store.selectWorkspace(workspaceId);
        pendingWorkspaceSetup = null;
        publishActiveWorkspaceData();
      }
    },
    onDomReady: (workspaceId, wc, pageUrl) => {
      void applyPendingOriginLocalStorage(workspaceId, wc, pageUrl);
      const tab = tabPool.findTabByWebContents(wc);
      if (tab) {
        tabVideoPreviews.enforceNavigationSafety(tab.id, pageUrl, {
          isIncognito: IS_INCOGNITO_PROCESS || isIncognitoWorkspace(workspaceId),
          isKeepOut: appRuntime.keepOutStore?.isBlocked(pageUrl) ?? false,
        });
      }
      if (tab && (pageUrl.startsWith("http://") || pageUrl.startsWith("https://"))) {
        if (!isGoogleIdentityOrAuthUrl(pageUrl) && !isGoogleAuthCompanionUrl(pageUrl) && !isProtectedIdentityHost(pageUrl)) {
          void inspectInstallablePage(wc).then((cand) => {
            if (cand && tab.currentUrl === pageUrl) {
              tab.setPwaCandidate(cand);
            }
          });
          // Opt-in local Activity Source Card capture after 5s dwell (strictly Incognito & Keep-Out excluded)
          const activityStore = appRuntime.activityMemory;
          if (
            activityStore?.isEnabled() &&
            !IS_INCOGNITO_PROCESS &&
            !isIncognitoWorkspace(workspaceId) &&
            !(appRuntime.keepOutStore?.isBlocked(pageUrl) ?? false)
          ) {
            setTimeout(() => {
              if (!activityStore.isEnabled() || wc.isDestroyed()) return;
              const liveUrl = wc.getURL();
              if (liveUrl !== pageUrl) return;
              const title = wc.getTitle() || pageUrl;
              void wc
                .executeJavaScript(
                  `(() => {
                    const desc = document.querySelector('meta[name="description"]')?.getAttribute('content') || '';
                    const h1 = document.querySelector('h1')?.textContent || '';
                    const body = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 600);
                    return [desc, h1, body].filter(Boolean).join(' — ').slice(0, 700);
                  })()`,
                  true,
                )
                .then((summary) => {
                  activityStore.recordVisit({
                    url: pageUrl,
                    title,
                    summary: typeof summary === "string" ? summary : "",
                    workspaceId,
                    dwellMs: 5_000,
                    isIncognito: false,
                    isKeepOut: appRuntime.keepOutStore?.isBlocked(pageUrl) ?? false,
                  });
                })
                .catch(() => {});
            }, 5_000);
          }
        }
        const pendingContinue = pendingGoogleContinueByTab.get(tab.id);
        if (pendingContinue && pendingContinue.expiresAt > Date.now() && !isIncognitoWorkspace(tab.workspaceId)) {
          try {
            const parsed = new URL(pageUrl);
            if (parsed.protocol === "https:" && parsed.hostname.toLowerCase() === "accounts.google.com") {
              // Consume immediately on first send to prevent 90s replay across navigations.
              pendingGoogleContinueByTab.delete(tab.id);
              wc.send("vizzard:trigger-google-continue", {
                email: pendingContinue.email,
                expectedOrigin: parsed.origin,
              });
            }
          } catch {
            // Ignore malformed URL
          }
        } else if (pendingContinue) {
          pendingGoogleContinueByTab.delete(tab.id);
        }
        if (interactiveGoogleConnectTabIds.has(tab.id)) {
          try {
            const parsed = new URL(pageUrl);
            const host = parsed.hostname.toLowerCase();
            if (
              parsed.protocol === "https:" &&
              (host === "myaccount.google.com" || host === "mail.google.com" || host === "accounts.google.com")
            ) {
              void wc
                .executeJavaScript(
                  `(() => {
                    const attrEl = document.querySelector('[data-email],[data-identifier]');
                    const attrVal = attrEl?.getAttribute('data-email') || attrEl?.getAttribute('data-identifier') || '';
                    return /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(attrVal) ? attrVal : '';
                  })()`,
                  true,
                )
                .then((foundEmail: unknown) => {
                  if (typeof foundEmail === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(foundEmail.trim())) {
                    store.addGoogleAccount({ email: foundEmail.trim(), makeActive: true });
                    interactiveGoogleConnectTabIds.delete(tab.id);
                    publishProfileState();
                  }
                })
                .catch(() => {});
            }
          } catch {
            // Ignore malformed URL
          }
        }
      }
    },
    onPeekStateChanged: (peekState) => {
      ipc.publishState("peek.state", peekState);
    },
  });

  let autoPipTabId: string | null = null;
  const autoPipDismissedTabs = new Set<string>();

  const openTabInPip = (tab: TabRuntime, isAuto: boolean): boolean => {
    if (tab.isInternalPage()) return false;
    if (tab.isHibernated) tab.wake();
    if (!tab.view) return false;
    autoPipTabId = isAuto ? tab.id : null;
    if (!isAuto) autoPipDismissedTabs.delete(tab.id);
    tab.setInPip(true);
    pipWindow.open(tab.id, tab.view, tab.currentTitle || tab.currentUrl);
    tabPool.relayout();
    publishTabsAndAdblock();
    return true;
  };

  const handleActiveTabChangedForAutoPip = async (
    prevTabId: string | null,
    nextTabId: string | null,
  ): Promise<void> => {
    if (nextTabId) {
      autoPipDismissedTabs.delete(nextTabId);
    }
    if (
      shouldAutoDockPip({
        nextTabId,
        autoPipTabId,
        currentPipTabId: pipWindow.currentTabId,
      })
    ) {
      autoPipTabId = null;
      returnTabFromPip(nextTabId!);
      return;
    }
    const prevTab = prevTabId ? tabPool.getTab(prevTabId) : undefined;
    if (
      !prevTab ||
      !canTriggerAutoPip({
        enabled: store.getSettings().autoPipOnTabSwitch !== false,
        prevTabId,
        nextTabId,
        isInternal: prevTab.isInternalPage(),
        isHibernated: prevTab.isHibernated,
        isVisibleInStage: tabPool.isTabVisibleInStage(prevTab.id),
        isDismissed: autoPipDismissedTabs.has(prevTab.id),
        currentPipTabId: pipWindow.currentTabId,
      })
    ) {
      return;
    }
    const wc = prevTab.view?.webContents;
    if (!wc || wc.isDestroyed()) return;
    try {
      const hasPlayingVideo = Boolean(await wc.executeJavaScript(DETECT_PLAYING_VIDEO_SCRIPT, true));
      if (!hasPlayingVideo) return;
      if (
        tabPool.getActiveTabId() === prevTab.id ||
        tabPool.isTabVisibleInStage(prevTab.id) ||
        pipWindow.currentTabId
      ) {
        return;
      }
      openTabInPip(prevTab, true);
    } catch {
      // Ignore video probe errors on navigating/closed tabs
    }
  };

  const returnTabFromPip = (tabId: string) => {
    if (autoPipTabId === tabId) {
      autoPipTabId = null;
    }
    const tab = tabPool.getTab(tabId);
    const view = pipWindow.closeAndDetach();
    if (view && mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.contentView.addChildView(view);
      } catch {
        // Ignore if already attached
      }
    }
    if (tab) {
      tab.setInPip(false);
    }
    tabPool.relayout();
    publishTabsAndAdblock();
  };

  const pwaManager = new PwaWindowManager({
    resolveSession,
    tabPreloadPath: resolveTabPreloadPath(),
    onOpenExternalUrl: (targetUrl, workspaceId) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
      }
      tabPool.createTab({ url: targetUrl, workspaceId, focus: true });
    },
  });

  const pipWindow = new PipWindowController({
    mainWindow,
    preloadPath: popoverPreloadPath,
    onReturnRequested: (tabId) => {
      if (autoPipTabId === tabId) {
        autoPipTabId = null;
        if (tabPool.getActiveTabId() !== tabId) {
          autoPipDismissedTabs.add(tabId);
        }
      }
      returnTabFromPip(tabId);
    },
  });

  const toggleTabPip = (tabId: string): boolean => {
    if (pipWindow.currentTabId === tabId) {
      returnTabFromPip(tabId);
      return false;
    }
    const tab = tabPool.getTab(tabId);
    if (!tab) return false;
    return openTabInPip(tab, false);
  };

  const openCommandPalette = async () => {
    tabHoverPreview.hide();
    siteInfoPopover.hide();
    hideTopNotches();
    autofillPopover.hide();
    const workspaces = IS_INCOGNITO_PROCESS ? [] : store.getWorkspaces().workspaces;
    const activeWorkspaceId = getEffectiveWorkspaceId();
    const wsSettings = store.getSettings(activeWorkspaceId);
    const theme = wsSettings.theme === "light" ? "light" : "dark";
    const accentHex = resolveAccentHex(wsSettings, "#8b5cf6");
    const activeTab = tabPool.getActiveTab();
    const statePayload = tabPool.getStatePayload();

    const items: PaletteItem[] = [];
    for (const t of statePayload.tabs) {
      const wsName = isIncognitoWorkspace(t.workspaceId)
        ? "Incognito"
        : (workspaces.find((w) => w.id === t.workspaceId)?.name ?? "Workspace");
      items.push({
        id: `tab:${t.id}`,
        category: "Tab",
        title: t.title || t.url,
        subtitle: `${wsName} — ${t.url}`,
        keywords: t.url,
        action: { kind: "focus-tab", tabId: t.id },
      });
    }
    statePayload.recentClosedTabs.forEach((c, idx) => {
      items.push({
        id: `closed:${idx}:${c.url}`,
        category: "Closed Tab",
        title: c.title || c.url,
        subtitle: `Reopen — ${c.url}`,
        keywords: "reopen closed",
        action: { kind: "reopen-closed", index: idx },
      });
    });
    for (const ws of workspaces) {
      items.push({
        id: `ws:${ws.id}`,
        category: "Workspace",
        title: `Switch to ${ws.name}`,
        subtitle: ws.id === activeWorkspaceId ? "Active workspace" : "Isolated session",
        keywords: "workspace switch container",
        action: { kind: "select-workspace", workspaceId: ws.id },
      });
    }
    for (const sess of store.getSavedSessions(activeWorkspaceId)) {
      items.push({
        id: `sess:${sess.id}`,
        category: "Session",
        title: `Restore Session: ${sess.name}`,
        subtitle: `${sess.tabs.length} tabs`,
        keywords: "session collection restore",
        action: { kind: "restore-session", collectionId: sess.id },
      });
    }
    for (const bm of store.getBookmarks(activeWorkspaceId).slice(0, 30)) {
      items.push({
        id: `bm:${bm.id}`,
        category: "Bookmark",
        title: bm.title || bm.url,
        subtitle: bm.folder ? `${bm.folder} — ${bm.url}` : bm.url,
        keywords: bm.folder || "",
        action: { kind: "open-url", url: bm.url },
      });
    }

    const browserActions: Array<{ id: string; title: string; subtitle: string; keywords: string; action: Record<string, unknown> }> = [
      { id: "act:new-tab", title: "New Tab", subtitle: "Ctrl+T", keywords: "tab open", action: { kind: "new-tab" } },
      { id: "act:incognito", title: "Open Incognito Session", subtitle: "Ctrl+Shift+N (Ephemeral private browsing)", keywords: "incognito private secret browsing", action: { kind: "open-incognito" } },
      ...(incognitoActive
        ? [
            {
              id: "act:incognito-close",
              title: "Exit Incognito & Erase Session Data",
              subtitle: "Close all private tabs & wipe cookies/cache",
              keywords: "exit close clear erase incognito private",
              action: { kind: "close-incognito" },
            },
          ]
        : []),
      { id: "act:split", title: "Toggle Split View", subtitle: "Side-by-side panes", keywords: "split group view", action: { kind: "toggle-split" } },
      ...(activeTab && !activeTab.isInternalPage()
        ? [
            { id: "act:pip", title: activeTab.isInPip ? "Return Tab from Picture-in-Picture" : "Pop Out Active Tab (Picture-in-Picture)", subtitle: "Always-on-top mini player", keywords: "pip video mini player", action: { kind: "toggle-pip", tabId: activeTab.id } },
            { id: "act:mute", title: activeTab.getSnapshot().isAudioMuted ? "Unmute Active Tab" : "Mute Active Tab", subtitle: "Ctrl+M", keywords: "audio sound", action: { kind: "toggle-mute", tabId: activeTab.id } },
          ]
        : []),
      { id: "act:sidebar", title: "Toggle Sidebar Width", subtitle: "Compact / Expanded rail", keywords: "sidebar rail", action: { kind: "ui-command", uiKind: "toggle-sidebar" } },
      { id: "act:tab-layout", title: "Switch Tab Layout (Left Sidebar / Top Bar)", subtitle: "Change navigation position", keywords: "top left tabs bar sidebar layout position", action: { kind: "toggle-tab-layout" } },
      { id: "act:focus", title: "Toggle Focus Mode", subtitle: "Ctrl+Shift+F (Tabs & Groups Only)", keywords: "focus zen minimal fullscreen leaf", action: { kind: "ui-command", uiKind: "toggle-focus" } },
      { id: "act:theme", title: `Switch to ${theme === "dark" ? "Light" : "Dark"} Theme`, subtitle: "Appearance", keywords: "theme dark light", action: { kind: "toggle-theme" } },
      { id: "act:sleep", title: "Sleep All Inactive Tabs", subtitle: "Free background memory", keywords: "hibernate sleep ram", action: { kind: "sleep-inactive" } },
      { id: "act:cleanup-ws", title: "Clean Up Workspace (Deduplicate & Group by Domain)", subtitle: "Organize open tabs automatically", keywords: "cleanup deduplicate duplicate organize group tabs", action: { kind: "cleanup-workspace", archiveStaleMinutes: 0 } },
      { id: "act:archive-stale", title: "Archive Idle Tabs to Saved Session", subtitle: "Deduplicate & archive background tabs > 30m", keywords: "archive stale idle cleanup session", action: { kind: "cleanup-workspace", archiveStaleMinutes: 30 } },
      { id: "act:save-session", title: "Save Current Workspace Tabs as Session", subtitle: "Snapshot tabs & groups", keywords: "save session collection", action: { kind: "save-session" } },
      { id: "act:nav-settings", title: "Open Settings", subtitle: "vizzard://settings", keywords: "preferences import", action: { kind: "open-url", url: "vizzard://settings" } },
      { id: "act:nav-bookmarks", title: "Open Bookmarks", subtitle: "vizzard://bookmarks", keywords: "favorites folders", action: { kind: "open-url", url: "vizzard://bookmarks" } },
      { id: "act:nav-downloads", title: "Open Downloads", subtitle: "Ctrl+J", keywords: "files", action: { kind: "open-url", url: "vizzard://downloads" } },
      { id: "act:nav-tools", title: "Open PDF Studio", subtitle: "vizzard://tools", keywords: "pdf annotate highlight summary studio tools", action: { kind: "open-url", url: "vizzard://tools" } },
      { id: "act:nav-reader", title: "Open File & Markdown Reader", subtitle: "vizzard://reader", keywords: "md markdown docx pptx xlsx csv reader previewer", action: { kind: "open-url", url: "vizzard://reader" } },
      { id: "act:nav-extensions", title: "Open Extensions & Web Store", subtitle: "vizzard://extensions", keywords: "extensions crx plugins", action: { kind: "open-url", url: "vizzard://extensions" } },
      { id: "act:nav-apps", title: "Open Standalone Web Apps", subtitle: "vizzard://apps", keywords: "pwa standalone desktop app", action: { kind: "open-url", url: "vizzard://apps" } },
      { id: "act:nav-external-apps", title: "Open External Apps & MCP Connectors", subtitle: "vizzard://external-apps", keywords: "external apps mcp oauth linear notion github gmail slack connectors", action: { kind: "open-url", url: "vizzard://external-apps" } },
      { id: "act:nav-routines", title: "Open Routines & Automations", subtitle: "vizzard://routines", keywords: "routine routines schedule daily briefing automation slash", action: { kind: "open-url", url: "vizzard://routines" } },
      { id: "act:nav-artifacts", title: "Open Artifacts & Created Files", subtitle: "vizzard://artifacts", keywords: "artifact artifacts files websites html docs sheets decks created", action: { kind: "open-url", url: "vizzard://artifacts" } },
      { id: "act:nav-history", title: "Open History & Data Usage", subtitle: "Ctrl+H", keywords: "visited cache storage disk data", action: { kind: "open-url", url: "vizzard://history" } },
      { id: "act:nav-passwords", title: "Open Password Vault", subtitle: "vizzard://passwords", keywords: "vault logins", action: { kind: "open-url", url: "vizzard://passwords" } },
      { id: "act:nav-browsetime", title: "Open Browse Time & Stats", subtitle: "vizzard://browsetime", keywords: "analytics time", action: { kind: "open-url", url: "vizzard://browsetime" } },
    ];
    for (const a of browserActions) {
      items.push({
        id: a.id,
        category: "Action",
        title: a.title,
        subtitle: a.subtitle,
        keywords: a.keywords,
        action: a.action,
      });
    }

    await commandPalette.toggle({ items, theme, accentHex });
  };

  function handleShortcutInput(input: Input): boolean {
    const key = input.key.toLowerCase();
    const mod = (process.platform === "darwin" ? input.meta : input.control) && !input.alt;
    const active = tabPool.getActiveTab();

    if (input.control && input.key === "Tab") {
      tabPool.focusRelativeTab(input.shift ? -1 : 1);
      return true;
    }

    if (mod && !input.shift && /^[1-9]$/.test(input.key)) {
      tabPool.focusTabByIndex(Number(input.key));
      return true;
    }

    if (input.key === "F11") {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setFullScreen(!mainWindow.isFullScreen());
        publishWindowState();
      }
      return true;
    }

    if (input.key === "F12" || (mod && input.shift && key === "i")) {
      const wc = active?.view?.webContents;
      if (wc && !wc.isDestroyed()) {
        if (wc.isDevToolsOpened()) wc.closeDevTools();
        else wc.openDevTools({ mode: "detach" });
      }
      return true;
    }

    if (input.key === "F5" || (mod && key === "r")) {
      if (active && !active.isInternalPage()) {
        const wc = active.view?.webContents;
        if (wc && !wc.isDestroyed()) {
          if (input.shift) wc.reloadIgnoringCache();
          else active.reload();
        }
      }
      return true;
    }

    if ((input.alt && input.key === "ArrowLeft") || input.key === "BrowserBack") {
      active?.goBack();
      return true;
    }
    if ((input.alt && input.key === "ArrowRight") || input.key === "BrowserForward") {
      active?.goForward();
      return true;
    }

    if (input.key === "F6" || (input.alt && !mod && key === "d") || (mod && !input.shift && key === "l")) {
      publishUiCommand("focus-omnibox");
      return true;
    }

    if (input.key === "Escape") {
      if (isHtmlFullscreen || (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFullScreen())) {
        const wc = active?.view?.webContents;
        if (isHtmlFullscreen && wc && !wc.isDestroyed()) {
          void wc
            .executeJavaScript("document.exitFullscreen().catch(()=>{})", true)
            .catch(() => {});
        }
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFullScreen()) {
          mainWindow.setFullScreen(false);
        }
        syncWindowAfterTransition(true);
        return true;
      }
      if (findState.visible) {
        if (findState.activeTabId) {
          tabPool.getTab(findState.activeTabId)?.stopFind();
        }
        findState.visible = false;
        findState.query = "";
        findState.activeMatch = 0;
        findState.totalMatches = 0;
        ipc.publishState("find.state", { ...findState });
        return true;
      }
      return false;
    }

    if (!mod) return false;

    if (key === "t") {
      const activeWsId = getEffectiveWorkspaceId();
      if (pendingWorkspaceSetup && pendingWorkspaceSetup.workspaceId === activeWsId) {
        return true;
      }
      if (input.shift) {
        if (!isIncognitoWorkspace(activeWsId)) {
          tabPool.reopenClosedTab();
        }
      } else {
        tabPool.createTab({
          url: "vizzard://newtab",
          workspaceId: activeWsId,
          focus: true,
        });
      }
      return true;
    }

    if (key === "n" && input.shift) {
      openIncognitoSession({ createNewTab: true });
      return true;
    }

    if (key === "w" && !input.shift && active) {
      void userRequests.pageClosed(active.id).then(() => tabPool.closeTab(active.id));
      return true;
    }

    if (key === "f" && !input.shift && active) {
      findState.activeTabId = active.id;
      findState.visible = true;
      ipc.publishState("find.state", { ...findState });
      publishUiCommand("open-find");
      return true;
    }

    if (key === "f" && input.shift) {
      publishUiCommand("toggle-focus");
      return true;
    }

    if (key === "i" && !input.shift) {
      publishUiCommand("toggle-ai");
      return true;
    }

    if (key === "k" && !input.shift) {
      void openCommandPalette();
      return true;
    }

    if (key === "h" && !input.shift) {
      if (active) tabPool.navigateTab(active.id, "vizzard://history");
      else tabPool.createTab({ url: "vizzard://history", focus: true });
      return true;
    }

    if (key === "j" && !input.shift) {
      if (active) tabPool.navigateTab(active.id, "vizzard://downloads");
      else tabPool.createTab({ url: "vizzard://downloads", focus: true });
      return true;
    }

    if (key === "d" && !input.shift && active && !active.isInternalPage()) {
      if (isIncognitoWorkspace(active.workspaceId)) return true;
      const res = store.toggleBookmark(active.currentUrl, active.currentTitle, active.workspaceId);
      ipc.publishState("bookmarks.state", { bookmarks: res.bookmarks });
      return true;
    }

    if (key === "p" && !input.shift && active) {
      active.printPage();
      return true;
    }

    if (key === "m" && !input.shift && active) {
      active.toggleMute();
      return true;
    }

    if (!input.shift && (input.key === "=" || input.key === "+") && active) {
      active.setZoomAction("in");
      return true;
    }
    if (!input.shift && input.key === "-" && active) {
      active.setZoomAction("out");
      return true;
    }
    if (!input.shift && input.key === "0" && active) {
      active.setZoomAction("reset");
      return true;
    }

    return false;
  }

  uiView.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    if (handleShortcutInput(input)) {
      event.preventDefault();
    }
  });

  // Attach Adblock, permissions, headers & downloads strictly to browser defaultSession (never uiShellSession).
  const ses = session.defaultSession;
  ensureSessionHooks(ses, buildSessionHooks(), "default-session");

  const publishExtensions = () => {
    const pinnedSet = new Set(store.getPinnedExtensionIds());
    const loaded = getSessionExtensions(ses).map<ExtensionInfo>((ext) => {
      const meta = readExtensionManifestMetadata(ext.path);
      return {
        id: ext.id,
        name: ext.name,
        version: ext.version,
        path: ext.path,
        description: meta.description,
        iconDataUrl: meta.iconDataUrl,
        popupPath: meta.popupPath,
        pinned: pinnedSet.has(ext.id),
        isAdblocker: KNOWN_ADBLOCK_EXTENSIONS.has(ext.id),
      };
    });
    adblock.refreshDetectedExtensions(loaded);
    ipc.publishState("extensions.state", { extensions: loaded });
    publishTabsAndAdblock();
  };

  syncExtensionsToSession(ses);
  if (session.defaultSession !== ses) {
    syncExtensionsToSession(session.defaultSession);
  }

  const { aiLoop, toolExecutor } = appRuntime.attachAgent({
    tabPool,
    onChatStateChanged: (chatState) => {
      appRuntime.keepAwake.set(chatState.status === "running");
      ipc.publishState("chat.state", chatState);
    },
    onStreamDelta: (delta) => {
      ipc.publishState("chat.delta", delta);
    },
  });
  browserControlMcpServer = new BrowserControlMcpServer({
    tabPool,
    toolExecutor,
    integrations: appRuntime.integrations,
    isUrlBlocked: (u) => appRuntime.keepOutStore.isBlocked(u),
    getActiveWorkspaceId: getEffectiveWorkspaceId,
    getWorkspaces: () => store.getWorkspaces().workspaces,
    confirmExternalTool: async ({ serverId, toolName, args }) => {
      if (!mainWindow || mainWindow.isDestroyed() || !appRuntime.userRequests.requestQuestion) {
        return false;
      }
      const conns = await appRuntime.integrations?.listConnections?.().catch(() => []);
      const srvName = conns?.find((c) => c.id === serverId)?.name ?? serverId;
      const argPreview = JSON.stringify(args).slice(0, 260);
      const outcome = (await appRuntime.userRequests.requestQuestion({
        sessionId: "external-mcp-approval",
        reason: `An external MCP client requested "${toolName}" on "${srvName}"${argPreview && argPreview !== "{}" ? ` (${argPreview})` : ""}.`,
        questions: [
          {
            id: "external_mcp_confirm",
            prompt: `Allow external MCP call "${srvName}" -> "${toolName}"?`,
            options: ["Allow once", "Deny"],
          },
        ],
      })) as { status?: string; reply?: string | string[] };
      return outcome?.status === "answered" && outcome.reply === "Allow once";
    },
  });
  appRuntime.registerTeardown("mcp.browser-control", async () => {
    await browserControlMcpServer?.stop();
  });
  ipc.handle("mcp:browser-status", () =>
    browserControlMcpServer?.getStatus() ?? { enabled: false, allowActions: false },
  );
  ipc.handle("mcp:browser-start", async (payload) => {
    if (IS_INCOGNITO_PROCESS || !browserControlMcpServer) {
      throw new Error("External MCP control is unavailable in Incognito mode.");
    }
    return await browserControlMcpServer.start({
      allowActions: payload.allowActions,
      allowExternalActions: payload.allowExternalActions,
      publicUrl: payload.publicUrl,
    });
  });
  ipc.handle("mcp:browser-stop", async () => {
    return await browserControlMcpServer?.stop() ?? { enabled: false, allowActions: false };
  });
  ipc.handle("mcp:connections-list", async () => {
    if (IS_INCOGNITO_PROCESS || !appRuntime.integrations?.listConnections) return [];
    return await appRuntime.integrations.listConnections();
  });
  ipc.handle("mcp:connections-add", async (payload) => {
    if (IS_INCOGNITO_PROCESS || !appRuntime.integrations?.connectServer) {
      throw new Error("External MCP services cannot be connected in Incognito mode.");
    }
    return await appRuntime.integrations.connectServer({
      ...(payload.id ? { id: payload.id } : {}),
      name: payload.name,
      ...(payload.transport ? { transport: payload.transport } : {}),
      ...(payload.endpoint ? { endpoint: payload.endpoint } : {}),
      authType: payload.authType,
      ...(payload.token ? { secret: payload.token } : {}),
      ...(payload.scopes ? { scopes: payload.scopes } : {}),
      ...(payload.clientId ? { clientId: payload.clientId } : {}),
      ...(payload.clientSecret ? { clientSecret: payload.clientSecret } : {}),
      ...(payload.command ? { command: payload.command } : {}),
      ...(payload.args ? { args: payload.args } : {}),
      ...(payload.env ? { env: payload.env } : {}),
      ...(payload.cwd ? { cwd: payload.cwd } : {}),
    });
  });
  ipc.handle("mcp:connections-tools", async (payload) => {
    if (IS_INCOGNITO_PROCESS || !appRuntime.integrations?.listTools) return [];
    if (payload.refresh && appRuntime.integrations.refreshTools) {
      return await appRuntime.integrations.refreshTools(payload.id);
    }
    return await appRuntime.integrations.listTools(payload.id, payload.refresh);
  });
  ipc.handle("mcp:connections-remove", async (payload) => {
    if (IS_INCOGNITO_PROCESS || !appRuntime.integrations?.removeServer) return false;
    return await appRuntime.integrations.removeServer(payload.id);
  });
  ipc.handle("mcp:connections-cancel", () => {
    const cancelled = appRuntime.integrations?.cancelPendingOAuth?.() ?? 0;
    return { cancelled };
  });
  ipc.handle("mcp:probe-local-n8n", async () => {
    if (IS_INCOGNITO_PROCESS || !appRuntime.integrations?.probeLocalN8n) {
      return { found: false, endpoint: "http://127.0.0.1:5678/mcp-server/http" };
    }
    return await appRuntime.integrations.probeLocalN8n();
  });
  ipc.handle("mcp:pick-json-file", async (payload) => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { canceled: true, filePath: "", fileName: "" };
    }
    const result = await dialog.showOpenDialog(mainWindow, {
      title: payload.title || "Select Credentials JSON",
      properties: ["openFile"],
      filters: [
        { name: "JSON Credentials", extensions: ["json"] },
        { name: "All Files", extensions: ["*"] },
      ],
    });
    const filePath = !result.canceled && result.filePaths[0] ? result.filePaths[0] : "";
    return {
      canceled: result.canceled || !filePath,
      filePath,
      fileName: filePath ? path.basename(filePath) : "",
    };
  });
  ipc.handle("keep-out:list", () => appRuntime.keepOutStore.listRules());
  ipc.handle("keep-out:add", (payload) => {
    if (IS_INCOGNITO_PROCESS) {
      throw new Error("Keep-Out rules cannot be modified from an Incognito process.");
    }
    return appRuntime.keepOutStore.addRule(payload.pattern, payload.note, {
      strict: payload.strict === true,
    });
  });
  ipc.handle("keep-out:remove", (payload) => {
    if (IS_INCOGNITO_PROCESS) {
      throw new Error("Keep-Out rules cannot be modified from an Incognito process.");
    }
    return appRuntime.keepOutStore.removeRule(payload.pattern);
  });
  getMemorySkills = () => {
    try {
      const items = aiLoop.listAgentSkills?.() ?? [];
      const base = items.map((sk) => ({
        name: sk.command,
        description: sk.description,
        source: sk.builtin ? ("builtin" as const) : ("workflow" as const),
      }));
      const seen = new Set(base.map((b) => b.name.toLowerCase()));
      const learned = appRuntime.learnedSkills.index();
      for (const sk of learned) {
        const key = sk.name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        base.push({
          name: sk.name,
          description: sk.overlayFor
            ? `${sk.description} (refines /${sk.overlayFor})`
            : sk.description,
          source: "workflow" as const,
        });
      }
      const recipes = appRuntime.semanticRecipes.listRecipes({ includeStale: false });
      for (const r of recipes) {
        const key = `recipe:${r.slug}`.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        base.push({
          name: `recipe:${r.slug}`,
          description: `${r.description} (${r.steps.length} steps, ${r.tokensSavedEstimate} est. tokens saved)`,
          source: "workflow" as const,
        });
      }
      return base;
    } catch {
      return [];
    }
  };
  publishMemoryState();
  appRuntime.registerBootStage("storage:ready", () => {
    void store.getSettings();
  });
  appRuntime.registerBootStage(
    "agent:attached",
    () => {
      appRuntime.keepAwake.set(aiLoop.getState().status === "running");
    },
    { after: ["storage:ready"] },
  );
  void appRuntime.boot().catch((err) => {
    appRuntime.failureLog.record("app_boot", err);
  });

  // Wire dendrite-invoke command handlers
  ipc.handle("tabs:create", (p) => {
    const targetWsId = p.workspaceId || getEffectiveWorkspaceId();
    if (pendingWorkspaceSetup && pendingWorkspaceSetup.workspaceId === targetWsId) {
      return { tabId: null };
    }
    if (isIncognitoWorkspace(targetWsId)) {
      if (p.focus !== false && !incognitoSelected) {
        incognitoActive = true;
        incognitoSelected = true;
        publishActiveWorkspaceData();
      }
      incognitoActive = true;
    } else if (p.focus !== false && (incognitoSelected || targetWsId !== store.getWorkspaces().activeWorkspaceId)) {
      incognitoSelected = false;
      store.selectWorkspace(targetWsId);
      publishActiveWorkspaceData();
    }
    const t = tabPool.createTab({
      url: p.url,
      workspaceId: targetWsId,
      focus: p.focus,
    });
    return { tabId: t.id };
  });
  ipc.handle("tabs:close", async (p) => {
    tabHoverPreview.hide();
    siteInfoPopover.hide();
    hideTopNotches();
    autofillPopover.hide();
    if (pipWindow.currentTabId === p.tabId) {
      returnTabFromPip(p.tabId);
    }
    await userRequests.pageClosed(p.tabId);
    return { closed: await tabPool.closeTab(p.tabId) };
  });
  ipc.handle("tabs:reopen-closed", () => {
    const reopened = tabPool.reopenClosedTab();
    return { tabId: reopened?.id ?? null };
  });
  ipc.handle("tabs:reopen-closed-at", (p) => {
    const reopened = tabPool.reopenClosedTabAt(p.index);
    return { tabId: reopened?.id ?? null };
  });
  ipc.handle("tabs:duplicate", (p) => {
    const dup = tabPool.duplicateTab(p.tabId);
    return { tabId: dup?.id ?? null };
  });
  ipc.handle("tabs:close-others", async (p) => {
    const target = tabPool.getTab(p.tabId);
    if (!target) return { closed: 0 };
    const candidates = tabPool
      .listTabs()
      .filter((t) => t.id !== p.tabId && t.workspaceId === target.workspaceId && !t.getSnapshot().isPinned);
    for (const c of candidates) {
      await userRequests.pageClosed(c.id);
    }
    return { closed: await tabPool.closeOtherTabs(p.tabId) };
  });
  ipc.handle("tabs:focus", (p) => {
    tabHoverPreview.hide();
    siteInfoPopover.hide();
    hideTopNotches();
    autofillPopover.hide();
    return { focused: tabPool.focusTab(p.tabId) };
  });
  ipc.handle("tabs:toggle-split", (p) => {
    tabPool.toggleSplit(p.tabId);
    return { splitTabId: tabPool.getSplitTabId() };
  });
  ipc.handle("tabs:navigate", (p) => {
    siteInfoPopover.hide();
    hideTopNotches();
    autofillPopover.hide();
    return { ok: tabPool.navigateTab(p.tabId, p.input) };
  });
  ipc.handle("tabs:back", (p) => tabPool.getTab(p.tabId)?.goBack());
  ipc.handle("tabs:forward", (p) => tabPool.getTab(p.tabId)?.goForward());
  ipc.handle("tabs:reload", (p) => tabPool.getTab(p.tabId)?.reload());
  ipc.handle("tabs:print", (p) => tabPool.getTab(p.tabId)?.printPage());
  ipc.handle("tabs:toggle-pin", (p) => tabPool.getTab(p.tabId)?.togglePin());
  ipc.handle("tabs:toggle-mute", (p) => tabPool.getTab(p.tabId)?.toggleMute());
  ipc.handle("tabs:open-devtools", (p) => {
    const wc = tabPool.getTab(p.tabId)?.view?.webContents;
    if (wc && !wc.isDestroyed()) wc.openDevTools({ mode: "detach" });
  });
  ipc.handle("tabs:find", (p) => {
    findState.activeTabId = p.tabId;
    findState.query = p.query;
    findState.visible = true;
    tabPool.getTab(p.tabId)?.findInPage(p.query, p.forward !== false, p.findNext === true);
    ipc.publishState("find.state", { ...findState });
    return { ...findState };
  });
  ipc.handle("tabs:find-stop", (p) => {
    tabPool.getTab(p.tabId)?.stopFind();
    findState.visible = p.visible === true;
    if (!findState.visible) {
      findState.query = "";
      findState.activeMatch = 0;
      findState.totalMatches = 0;
    }
    ipc.publishState("find.state", { ...findState });
    return { ...findState };
  });
  ipc.handle("tabs:zoom", (p) => {
    const factor = tabPool.getTab(p.tabId)?.setZoomAction(p.action) ?? 1.0;
    return { zoomFactor: factor };
  });
  ipc.handle("tabs:copy-highlight-link", async (p) => {
    const tab = tabPool.getTab(p.tabId);
    if (!tab) return { url: "" };
    const link = await tab.copyLinkToHighlight();
    clipboard.writeText(link);
    return { url: link };
  });
  ipc.handle("tabs:read-markdown", async (p) => {
    const tab = tabPool.getTab(p.tabId);
    if (!tab) return { markdown: "" };
    return { markdown: await tab.extractMarkdown(), title: tab.currentTitle, url: tab.currentUrl };
  });
  ipc.handle("tabs:take-over", async (p) => {
    const tab = tabPool.getTab(p.tabId);
    if (!tab) return { ok: false };
    const answered = await userRequests.answerForTab(p.tabId, "take-over");
    if (tab.pageControl.kind === "user") {
      return { ok: true };
    }
    if (answered === false && tab.pageControl.kind === "available") {
      return { ok: false };
    }
    const agentId = await tab.pauseDriveForUserTakeover();
    return { ok: agentId !== null };
  });
  ipc.handle("tabs:hand-back", async (p) => {
    const answered = await userRequests.answerForTab(p.tabId, "return");
    if (answered !== undefined) return { ok: answered };
    const tab = tabPool.getTab(p.tabId);
    if (!tab) return { ok: false };
    const pc = tab.pageControl;
    if (pc.kind !== "user" && pc.kind !== "paused" && pc.kind !== "sign-in") {
      return { ok: false };
    }
    const reqId = "requestId" in pc ? pc.requestId : undefined;
    const ok = await tab.resumeDriveAfterUserTakeover(reqId);
    return { ok: ok !== null };
  });
  ipc.handle("tabs:set-viewport", (p) => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
    if (typeof p.hidden === "boolean") {
      tabPool.setBootSplashHidden(p.hidden);
    }
    if (p.primary.width < 40 || p.primary.height < 40) return;
    tabPool.setViewportRects(p.primary, p.secondary, p.panes);
  });
  ipc.handle("tabs:group-add", (p) => {
    tabPool.addToGroup(p.tabId, { targetSlot: p.targetSlot, position: p.position });
    return { ok: true };
  });
  ipc.handle("tabs:group-remove", (p) => {
    tabPool.removeFromGroup(p.tabId);
    return { ok: true };
  });
  ipc.handle("tabs:group-swap", (p) => {
    tabPool.swapGroupSlots(p.slotA, p.slotB);
    return { ok: true };
  });
  ipc.handle("tabs:group-set-layout", (p) => {
    tabPool.setGroupLayout(p.layout);
    return { ok: true };
  });
  ipc.handle("tabs:group-resize", (p) => {
    tabPool.setGroupRatios(p);
    return { ok: true };
  });
  ipc.handle("tabs:group-focus", (p) => {
    tabHoverPreview.hide();
    return { focused: tabPool.focusGroup(p.groupId) };
  });
  ipc.handle("tabs:group-close", async (p) => {
    tabHoverPreview.hide();
    const grp = tabPool.getGroupById(p.groupId);
    if (grp && pipWindow.currentTabId && grp.tabIds.includes(pipWindow.currentTabId)) {
      returnTabFromPip(pipWindow.currentTabId);
    }
    return { closed: await tabPool.closeGroup(p.groupId) };
  });
  ipc.handle("tabs:drag-preview-start", () => {
    tabHoverPreview.hide();
    return tabPool.startDragPreview();
  });
  ipc.handle("tabs:drag-preview-end", () => {
    tabPool.endDragPreview();
    return { ok: true };
  });
  ipc.handle("tabs:hover-preview-show", async (p) => {
    const seq = tabHoverPreview.beginRequest();
    const wsSettings = store.getSettings(store.getWorkspaces().activeWorkspaceId);
    const theme = wsSettings.theme === "light" ? "light" : "dark";
    const accentHex = resolveAccentHex(wsSettings, "#8b5cf6");

    if (p.groupId) {
      const group = tabPool.getGroupById(p.groupId);
      if (!group) return { ok: false };
      const members = group.tabIds
        .map((id) => tabPool.getTab(id))
        .filter((t): t is NonNullable<typeof t> => Boolean(t));
      if (members.length === 0) return { ok: false };
      const lead = members[0];
      const groupHasIncognito = members.some((m) => isIncognitoWorkspace(m.workspaceId));
      let imageDataUrl = groupHasIncognito ? undefined : lead.getCachedPreview();
      if (!groupHasIncognito && !imageDataUrl && tabPool.isTabVisibleInStage(lead.id)) {
        imageDataUrl = await lead.capturePreview({ maxAgeMs: 1200 });
      }
      if (!tabHoverPreview.isRequestCurrent(seq)) return { ok: false };
      await tabHoverPreview.show(
        seq,
        p.anchorRect,
        {
          title: members.map((m) => m.currentTitle || m.currentUrl).join(" + "),
          url: `${members.length} grouped tabs`,
          faviconUrl: lead.currentFaviconUrl,
          imageDataUrl,
          statusBadge: `${members.length} Panes`,
          isGroup: true,
          isIncognito: groupHasIncognito,
          groupSummary: members.slice(0, 4).map((m) => m.currentTitle || m.currentUrl),
          theme,
          accentHex,
        },
        p.placement,
      );
      return { ok: true };
    }

    if (!p.tabId) return { ok: false };
    const tab = tabPool.getTab(p.tabId);
    if (!tab) return { ok: false };
    const snap = tab.getSnapshot();
    const tabIsIncognito = isIncognitoWorkspace(tab.workspaceId);
    let imageDataUrl = tabIsIncognito ? undefined : tab.getCachedPreview();
    if (
      !tabIsIncognito &&
      !snap.isHibernated &&
      !tab.isInternalPage() &&
      !snap.errorInfo &&
      tabPool.isTabVisibleInStage(tab.id)
    ) {
      imageDataUrl = await tab.capturePreview({ maxAgeMs: 1100 });
    }
    if (!tabHoverPreview.isRequestCurrent(seq)) return { ok: false };

    let displayUrl = snap.url;
    try {
      if (snap.url.startsWith("http://") || snap.url.startsWith("https://")) {
        const u = new URL(snap.url);
        displayUrl = `${u.hostname.replace(/^www\./, "")}${u.pathname === "/" ? "" : u.pathname}`;
      }
    } catch {
      displayUrl = snap.url;
    }

    const statusBadge = snap.isHibernated
      ? "Sleeping"
      : snap.effectiveMode === "agent"
        ? "AI"
        : snap.isAudioMuted
          ? "Muted"
          : snap.isAudible
            ? "Audio"
            : undefined;

    const memMb = tab.getMemoryMb();
    const protectTag = snap.isPinned
      ? "Pinned"
      : snap.isAudible
        ? "Audio"
        : snap.isProtectedFromSleep
          ? "Keep Awake"
          : "";
    const memoryLabel = [memMb ? `${memMb} MB` : "", protectTag].filter(Boolean).join(" • ") || undefined;

    await tabHoverPreview.show(
      seq,
      p.anchorRect,
      {
        title: snap.title || snap.url,
        url: displayUrl,
        faviconUrl: snap.faviconUrl,
        imageDataUrl,
        statusBadge,
        memoryLabel,
        isInternal: tab.isInternalPage(),
        isHibernated: snap.isHibernated,
        isIncognito: isIncognitoWorkspace(snap.workspaceId),
        theme,
        accentHex,
      },
      p.placement,
    );
    return { ok: true };
  });
  ipc.handle("tabs:hover-preview-hide", () => {
    tabHoverPreview.hide();
    return { ok: true };
  });
  ipc.handle("tabs:reorder", (p) => ({
    ok: tabPool.reorderTab(p.tabId, p.targetTabId, p.position),
  }));
  ipc.handle("tabs:move-to-workspace", (p) => {
    tabHoverPreview.hide();
    autofillPopover.hide();
    return { ok: tabPool.moveTabToWorkspace(p.tabId, p.targetWorkspaceId) };
  });
  ipc.handle("tabs:show-context-menu", (p) => {
    tabHoverPreview.hide();
    const target = tabPool.getTab(p.tabId);
    if (!target || !mainWindow || mainWindow.isDestroyed()) return { ok: false };
    const snap = target.getSnapshot();
    const wsId = target.workspaceId;
    const favs = store.getFavorites(wsId);
    const existingFav = favs.find((f) => f.pinnedTabId === target.id || f.url === snap.url);
    const otherWorkspaces = store.getWorkspaces().workspaces.filter((w) => w.id !== wsId);

    const template: MenuItemConstructorOptions[] = [
      { label: "Duplicate Tab", click: () => { tabPool.duplicateTab(target.id); } },
      { label: snap.isPinned ? "Unpin Tab" : "Pin Tab", click: () => { target.togglePin(); } },
      existingFav
        ? {
            label: "Remove from Workspace Favorites",
            click: () => {
              store.removeFavorite(wsId, existingFav.id);
              publishTabsAndAdblock();
            },
          }
        : {
            label: "Pin to Workspace Favorites",
            enabled: !snap.url.startsWith("vizzard://"),
            click: () => {
              store.addFavorite(wsId, {
                url: snap.url,
                title: snap.title || snap.url,
                faviconUrl: snap.faviconUrl,
                pinnedTabId: target.id,
              });
              if (!snap.isPinned) target.togglePin();
              publishTabsAndAdblock();
            },
          },
      { label: snap.isAudioMuted ? "Unmute Tab" : "Mute Tab", click: () => { target.toggleMute(); } },
      {
        label: snap.isInPip ? "Return from Picture-in-Picture" : "Pop Out (Picture-in-Picture)",
        enabled: !snap.url.startsWith("vizzard://"),
        click: () => { toggleTabPip(target.id); },
      },
      {
        label: "Install as Standalone App",
        enabled: snap.url.startsWith("http://") || snap.url.startsWith("https://"),
        click: () => {
          try {
            const origin = new URL(snap.url).origin;
            const appRec = store.installWebApp({
              name: snap.pwaCandidate?.name || snap.title || origin,
              startUrl: snap.pwaCandidate?.startUrl || snap.url,
              scopeOrigin: origin,
              iconUrl: snap.pwaCandidate?.iconUrl || snap.faviconUrl,
              themeColor: snap.pwaCandidate?.themeColor,
              workspaceId: wsId,
            });
            publishAppsState();
            pwaManager.launch(appRec);
          } catch {
            // Ignore invalid URL
          }
        },
      },
      { type: "separator" },
      snap.isHibernated
        ? { label: "Wake Tab (Reload)", click: () => { target.wake(); } }
        : {
            label: "Sleep Tab (Save RAM)",
            enabled: !snap.isPinned && !snap.isAudible && !snap.url.startsWith("vizzard://"),
            click: () => { target.hibernate(); },
          },
      ...(otherWorkspaces.length > 0
        ? [
            {
              label: "Move to Workspace",
              submenu: otherWorkspaces.map((ws) => ({
                label: ws.name,
                click: () => {
                  tabPool.moveTabToWorkspace(target.id, ws.id);
                },
              })),
            } as MenuItemConstructorOptions,
          ]
        : []),
      { type: "separator" },
      {
        label: "Close Other Tabs",
        click: () => {
          void (async () => {
            const candidates = tabPool
              .listTabs()
              .filter((t) => t.id !== target.id && t.workspaceId === wsId && !t.getSnapshot().isPinned);
            for (const c of candidates) {
              if (pipWindow.currentTabId === c.id) {
                returnTabFromPip(c.id);
              }
              await userRequests.pageClosed(c.id);
            }
            await tabPool.closeOtherTabs(target.id);
          })();
        },
      },
      {
        label: "Close Tab",
        click: () => {
          void userRequests.pageClosed(target.id).then(() => tabPool.closeTab(target.id));
        },
      },
    ];
    Menu.buildFromTemplate(template).popup({ window: mainWindow });
    return { ok: true };
  });
  ipc.handle("tabs:hibernate", (p) => {
    tabPool.getTab(p.tabId)?.hibernate();
    return { ok: true };
  });
  ipc.handle("tabs:wake", (p) => {
    tabPool.getTab(p.tabId)?.wake();
    return { ok: true };
  });
  ipc.handle("tabs:set-volume", (p) => {
    tabPool.getTab(p.tabId)?.setVolume(p.volume);
    return { ok: true };
  });
  ipc.handle("tabs:toggle-pip", (p) => ({
    inPip: toggleTabPip(p.tabId),
  }));
  ipc.handle("tabs:media-play-pause", async (p) => {
    await tabPool.getTab(p.tabId)?.toggleMediaPlayPause();
    return { ok: true };
  });
  ipc.handle("tabs:cleanup-workspace", async (p) => {
    const wsId = store.getWorkspaces().activeWorkspaceId;
    return tabPool.cleanupWorkspaceTabs({
      workspaceId: wsId,
      deduplicate: p.deduplicate,
      groupByDomain: p.groupByDomain,
      archiveStaleMinutes: p.archiveStaleMinutes,
      onArchiveStale: (tabs) => {
        const wsName =
          store.getWorkspaces().workspaces.find((w) => w.id === wsId)?.name ?? "Workspace";
        const stamp = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        const saved = store.saveSessionCollection(wsId, {
          name: `Archived ${wsName} (${stamp})`,
          tabs,
          groups: [],
        });
        publishSessionsState();
        return { id: saved.id, name: saved.name };
      },
    });
  });
  ipc.handle("sessions:save-current", (p) => {
    const wsId = store.getWorkspaces().activeWorkspaceId;
    const snap = tabPool.exportWorkspaceSession(wsId);
    const saved = store.saveSessionCollection(wsId, {
      name: p.name,
      tabs: snap.tabs,
      groups: snap.groups,
    });
    publishSessionsState();
    return { collection: saved };
  });
  ipc.handle("sessions:restore", (p) => {
    const wsId = store.getWorkspaces().activeWorkspaceId;
    const col = store.getSavedSessions(wsId).find((c) => c.id === p.collectionId);
    if (!col) return { ok: false };
    tabPool.restoreSessionCollection(col);
    return { ok: true };
  });
  ipc.handle("sessions:delete", (p) => {
    const wsId = store.getWorkspaces().activeWorkspaceId;
    store.deleteSavedSession(wsId, p.collectionId);
    publishSessionsState();
    return { ok: true };
  });
  ipc.handle("command-palette:open", async () => {
    await openCommandPalette();
    return { ok: true };
  });
  ipc.handle("command-palette:close", () => {
    commandPalette.hide();
    return { ok: true };
  });

  // Workspace Favorites
  ipc.handle("favorites:pin-tab", (p) => {
    const tab = tabPool.getTab(p.tabId);
    if (!tab || tab.isInternalPage()) return { ok: false };
    store.addFavorite(tab.workspaceId, {
      url: tab.currentUrl,
      title: tab.currentTitle || tab.currentUrl,
      faviconUrl: tab.currentFaviconUrl,
      pinnedTabId: tab.id,
    });
    if (!tab.getSnapshot().isPinned) {
      tab.togglePin();
    }
    publishTabsAndAdblock();
    return { ok: true };
  });
  ipc.handle("favorites:add", (p) => {
    const wsId = p.workspaceId || store.getWorkspaces().activeWorkspaceId;
    store.addFavorite(wsId, {
      url: p.url,
      title: p.title,
      faviconUrl: p.faviconUrl,
    });
    publishTabsAndAdblock();
    return { ok: true };
  });
  ipc.handle("favorites:remove", (p) => {
    const wsId = p.workspaceId || store.getWorkspaces().activeWorkspaceId;
    store.removeFavorite(wsId, p.favoriteId);
    publishTabsAndAdblock();
    return { ok: true };
  });
  ipc.handle("favorites:open", (p) => {
    const wsId = store.getWorkspaces().activeWorkspaceId;
    const fav = store.getFavorites(wsId).find((f) => f.id === p.favoriteId);
    if (!fav) return { ok: false };
    if (fav.pinnedTabId && tabPool.getTab(fav.pinnedTabId)) {
      tabPool.focusTab(fav.pinnedTabId);
      return { ok: true };
    }
    const existing = tabPool
      .listTabs()
      .find((t) => t.workspaceId === wsId && t.currentUrl === fav.url);
    if (existing) {
      store.linkFavoriteTab(wsId, fav.id, existing.id);
      tabPool.focusTab(existing.id);
      return { ok: true };
    }
    const created = tabPool.createTab({
      url: fav.url,
      workspaceId: wsId,
      focus: true,
      isPinned: true,
      initialTitle: fav.title,
      initialFaviconUrl: fav.faviconUrl,
    });
    store.linkFavoriteTab(wsId, fav.id, created.id);
    publishTabsAndAdblock();
    return { ok: true };
  });

  // Link Peek Modal
  ipc.handle("peek:set-bounds", (p) => {
    tabPool.setPeekBounds(p.rect);
    return { ok: true };
  });
  ipc.handle("peek:close", () => {
    tabPool.closePeek();
    return { ok: true };
  });
  ipc.handle("peek:promote", () => {
    tabPool.promotePeekToTab();
    return { ok: true };
  });

  // Local Encrypted Password Vault
  ipc.handle("vault:save-pending", (p) => {
    if (!pendingVaultSave || pendingVaultSave.id !== p.promptId) return { ok: false };
    if (isIncognitoWorkspace(pendingVaultSave.workspaceId)) {
      pendingVaultSave = null;
      publishVaultState();
      return { ok: false, error: "Passwords cannot be saved in Incognito." };
    }
    try {
      vault.upsertEntry(
        pendingVaultSave.workspaceId,
        pendingVaultSave.origin,
        pendingVaultSave.username,
        pendingVaultSave.password,
      );
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Unable to save password." };
    }
    pendingVaultSave = null;
    publishVaultState();
    return { ok: true };
  });
  ipc.handle("vault:dismiss-pending", (p) => {
    if (pendingVaultSave && pendingVaultSave.id === p.promptId) {
      pendingVaultSave = null;
      publishVaultState();
    }
    return { ok: true };
  });
  ipc.handle("vault:delete", (p) => {
    const meta = vault.getEntryMeta ? vault.getEntryMeta(p.entryId) : null;
    if (meta && isIncognitoWorkspace(meta.workspaceId)) return { ok: false };
    const ok = vault.deleteEntry(p.entryId);
    publishVaultState();
    return { ok };
  });
  const scheduleSensitiveClipboardClear = (value: string, delayMs = 30_000): void => {
    if (!value) return;
    const norm = (s: string) => s.replace(/\r\n/g, "\n");
    setTimeout(async () => {
      try {
        if (norm(await clipboard.readText()) === norm(value)) {
          clipboard.clear();
        }
      } catch {
        // Ignore clipboard read/clear failures
      }
    }, delayMs).unref?.();
  };
  const resolveMatchingVaultOrigin = (
    entryWorkspaceId: string,
    entryOrigin: string,
    tab: { workspaceId: string; currentUrl: string; view?: { webContents?: Electron.WebContents } | null },
  ): string | null => {
    if (!entryWorkspaceId || isIncognitoWorkspace(tab.workspaceId) || tab.workspaceId !== entryWorkspaceId) {
      return null;
    }
    const wc = tab.view?.webContents;
    const liveUrl = wc && !wc.isDestroyed() ? wc.getURL() || tab.currentUrl : tab.currentUrl;
    const expected = normalizeExactOrigin(entryOrigin);
    const activeOrigin = normalizeExactOrigin(liveUrl);
    if (!expected || !activeOrigin || expected !== activeOrigin) return null;
    return expected;
  };
  const fillVaultCredentialsIntoTab = async (
    tab: NonNullable<ReturnType<typeof tabPool.getTab>>,
    wc: Electron.WebContents,
    creds: { workspaceId: string; origin: string; username: string; password: string },
  ): Promise<{ ok: boolean; error?: string }> => {
    const boundOrigin = resolveMatchingVaultOrigin(creds.workspaceId, creds.origin, tab);
    if (!boundOrigin) {
      return { ok: false, error: "Saved login does not match this tab's origin or workspace." };
    }
    if (creds.password) {
      tab.agentDOM.addSecrets([creds.password]);
    }
    if (boundOrigin.startsWith("https://")) {
      wc.send("vizzard:vault-fill", {
        username: creds.username || "",
        password: "",
        focusPassword: Boolean(creds.password),
        expectedOrigin: boundOrigin,
      });
      await new Promise((r) => setTimeout(r, 45));
      if (!creds.password) return { ok: true };
      if (wc.isDestroyed()) return { ok: false, error: "Tab closed before autofill." };
      const stillOrigin = resolveMatchingVaultOrigin(creds.workspaceId, creds.origin, tab);
      if (!stillOrigin || stillOrigin !== boundOrigin) {
        return { ok: false, error: "Tab origin changed before password injection." };
      }
      wc.focus();
      const injected = await tab.agentDOM
        .injectPrivateValue({
          origin: boundOrigin,
          value: creds.password,
          mode: "insert",
          isSecret: true,
          requirePasswordField: true,
        })
        .catch(() => null);
      if (injected?.ok) return { ok: true };
      // Fail closed on HTTPS: never downgrade password fills to plaintext renderer IPC.
      return {
        ok: false,
        error: "Could not securely inject password into a visible password field on this origin.",
      };
    }
    // P1-12: Never transmit passwords over plaintext IPC on non-HTTPS origins.
    return {
      ok: false,
      error: "Password autofill requires HTTPS to prevent plaintext credential interception.",
    };
  };
  ipc.handle("vault:copy-password", (p) => {
    let creds: ReturnType<typeof vault.getCredentials>;
    try {
      creds = vault.getCredentials(p.entryId);
    } catch {
      return { ok: false };
    }
    if (!creds || isIncognitoWorkspace(creds.workspaceId)) return { ok: false };
    clipboard.writeText(creds.password);
    scheduleSensitiveClipboardClear(creds.password);
    return { ok: true };
  });
  ipc.handle("vault:fill-active", async (p) => {
    let creds: ReturnType<typeof vault.getCredentials>;
    try {
      creds = vault.getCredentials(p.entryId);
    } catch {
      return { ok: false, error: "Vault entry failed integrity verification." };
    }
    const active = tabPool.getActiveTab();
    const wc = active?.view?.webContents;
    if (!creds || !active || !wc || wc.isDestroyed()) return { ok: false };
    return await fillVaultCredentialsIntoTab(active, wc, creds);
  });
  ipc.handle("vault:generate-password", () => ({
    password: generateStrongPassword(18),
  }));
  ipc.handle("vault:set-totp", (p) => {
    try {
      const meta = vault.getEntryMeta ? vault.getEntryMeta(p.entryId) : null;
      if (!meta || isIncognitoWorkspace(meta.workspaceId)) return { ok: false };
      const ok = vault.setTotpSecret(p.entryId, p.totpSecretOrUri);
      if (ok) publishVaultState();
      return { ok };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Unable to save 2FA secret." };
    }
  });
  ipc.handle("vault:copy-totp", (p) => {
    let totp: ReturnType<typeof vault.getTotpCode>;
    try {
      const meta = vault.getEntryMeta
        ? vault.getEntryMeta(p.entryId)
        : vault.listEntries().find((e) => e.id === p.entryId) ?? null;
      if (!meta || isIncognitoWorkspace(meta.workspaceId)) return { ok: false };
      totp = vault.getTotpCode(p.entryId);
    } catch {
      return { ok: false };
    }
    if (!totp) return { ok: false };
    clipboard.writeText(totp.code);
    scheduleSensitiveClipboardClear(totp.code);
    return { ok: true, remainingSec: totp.remainingSec };
  });
  ipc.handle("vault:export-encrypted", async (p) => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, cancelled: true };
    const wsId = getEffectiveWorkspaceId();
    if (isIncognitoWorkspace(wsId)) {
      return { ok: false, error: "Vault backups cannot be exported from Incognito." };
    }
    const picked = await dialog.showSaveDialog(mainWindow, {
      title: "Export Encrypted Vault Backup",
      defaultPath: `vizzard-vault-${new Date().toISOString().slice(0, 10)}.vizzard-vault`,
      filters: [{ name: "Vizzard Vault Backup", extensions: ["vizzard-vault", "json"] }],
    });
    if (picked.canceled || !picked.filePath) return { ok: false, cancelled: true };
    let tmpExportPath = "";
    try {
      const targetPath = assertSafeParentAndLeafForWrite(picked.filePath);
      const payload = vault.exportEncryptedBackup(p.passphrase, wsId);
      tmpExportPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      fs.writeFileSync(tmpExportPath, payload, { encoding: "utf8", mode: 0o600 });
      applyOwnerOnlyAcl(tmpExportPath);
      fs.renameSync(tmpExportPath, targetPath);
      tmpExportPath = "";
      return { ok: true, filePath: targetPath };
    } catch (err) {
      if (tmpExportPath) {
        try { fs.unlinkSync(tmpExportPath); } catch { /* ignore */ }
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipc.handle("vault:import-encrypted", async (p) => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, cancelled: true };
    const wsId = getEffectiveWorkspaceId();
    if (isIncognitoWorkspace(wsId)) {
      return { ok: false, error: "Vault backups cannot be imported into Incognito." };
    }
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: "Restore Encrypted Vault Backup",
      filters: [{ name: "Vizzard Vault Backup", extensions: ["vizzard-vault", "json"] }],
      properties: ["openFile"],
    });
    if (picked.canceled || picked.filePaths.length === 0) return { ok: false, cancelled: true };
    try {
      const targetPath = assertSafeParentAndLeafForWrite(picked.filePaths[0]);
      const st = fs.lstatSync(targetPath);
      if (!st.isFile() || st.isSymbolicLink()) {
        return { ok: false, error: "Backup file must be a regular non-symlink file." };
      }
      if (st.size > 16 * 1024 * 1024) {
        return { ok: false, error: "Backup file exceeds 16 MiB limit." };
      }
      const raw = fs.readFileSync(targetPath, "utf8");
      const res = vault.importEncryptedBackup(raw, p.passphrase, wsId);
      publishVaultState();
      return { ok: true, added: res.added, updated: res.updated };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  // Phase 19: Owner-Only Memory Firewall, foldQuote(), and memory-lint IPC
  const isMemoryBlockedIncognito = () =>
    IS_INCOGNITO_PROCESS || isIncognitoWorkspace(getEffectiveWorkspaceId());
  const onboardingChecklist = new OnboardingChecklistService(appRuntime.database?.control);
  const refreshOnboardingSignals = async () => {
    const aiCfg = appRuntime.store.getSettings().ai;
    const memSnap = buildMemorySnapshot();
    const hasMemory = Array.isArray(memSnap.entries) && memSnap.entries.length > 0;
    const conns = (await appRuntime.integrations?.listConnections?.().catch(() => [])) ?? [];
    const hasConnectedMcp = conns.some((c) => c.status === "connected" || c.toolCount > 0);
    onboardingChecklist.syncSignals({
      hasNonDefaultPersona: Boolean(aiCfg.activePersonaId && aiCfg.activePersonaId !== "koda-general"),
      hasSavedMemory: hasMemory,
      hasConnectedApp: hasConnectedMcp,
    });
    return onboardingChecklist.getState();
  };
  ipc.handle("onboarding:get-state", async () => await refreshOnboardingSignals());
  ipc.handle("onboarding:complete-item", (p) =>
    onboardingChecklist.completeItem(p.id as OnboardingMilestoneId),
  );
  ipc.handle("onboarding:snooze", (p) =>
    onboardingChecklist.snooze(typeof p?.hours === "number" ? p.hours : 24),
  );
  ipc.handle("onboarding:dismiss", () => onboardingChecklist.dismiss());
  ipc.handle("onboarding:reset", () => onboardingChecklist.reset());

  const nativeTooltip = new NativeTooltipWindow();
  const windowPeek = new WindowPeekController();
  const tabVideoPreviews = new TabVideoPreviewCoordinator();
  ipc.handle("overlay:tooltip-show", (p) => {
    nativeTooltip.show(p, mainWindow);
    return { ok: true };
  });
  ipc.handle("overlay:tooltip-hide", () => {
    nativeTooltip.hide();
    return { ok: true };
  });
  ipc.handle("overlay:peek-open", (p) => {
    const opened = windowPeek.open({ url: p.url }, mainWindow);
    return { ok: opened };
  });
  ipc.handle("overlay:peek-close", () => {
    windowPeek.close();
    return { ok: true };
  });
  ipc.handle("preview:request-lease", (p) => {
    const tab = tabPool.getTab(p.tabId);
    if (!tab) return { ok: false, reason: "Tab not found." };
    const snap = tab.getSnapshot();
    const wc = tab.view?.webContents;
    const keepOut = appRuntime.keepOutStore?.isBlocked(snap.url) ?? false;
    return tabVideoPreviews.requestLease({
      tabId: snap.id,
      url: snap.url,
      isIncognito: IS_INCOGNITO_PROCESS || isIncognitoWorkspace(snap.workspaceId),
      isKeepOut: keepOut,
      isHibernated: snap.isHibernated,
      getMediaSourceId: () =>
        wc &&
        !wc.isDestroyed() &&
        mainWindow &&
        !mainWindow.isDestroyed() &&
        typeof wc.getMediaSourceId === "function"
          ? wc.getMediaSourceId(mainWindow.webContents)
          : null,
    });
  });
  ipc.handle("preview:renew-lease", (p) => {
    const lease = tabVideoPreviews.renew(p.tabId);
    return lease ? { ok: true, lease } : { ok: false };
  });
  ipc.handle("preview:revoke-lease", (p) => {
    return { ok: tabVideoPreviews.revoke(p.tabId) };
  });

  // Activity Source Cards IPCs (opt-in, Incognito-excluded)
  ipc.handle("activity:search", (p) => {
    if (IS_INCOGNITO_PROCESS || isIncognitoWorkspace(getEffectiveWorkspaceId())) {
      return [];
    }
    return appRuntime.activityMemory?.searchSourceCards(p.query, {
      workspaceId: p.workspaceId,
      limit: p.limit,
    }) ?? [];
  });
  ipc.handle("activity:clear", () => {
    appRuntime.activityMemory?.clearAll();
    return { ok: true };
  });

  // Adaptive Omnibox Selection Learning IPCs
  const addressBarSelections = new AddressBarSelectionStore(appRuntime.database?.control);
  ipc.handle("omnibox:record-selection", (p) => {
    if (!IS_INCOGNITO_PROCESS && !isIncognitoWorkspace(getEffectiveWorkspaceId())) {
      addressBarSelections.recordSelection(p.query, p.url);
    }
    return { ok: true };
  });
  ipc.handle("omnibox:get-boosts", (p) => {
    if (IS_INCOGNITO_PROCESS || isIncognitoWorkspace(getEffectiveWorkspaceId())) {
      return {};
    }
    return addressBarSelections.getBoostMapForQuery(p.query, p.limit ?? 10);
  });

  // Zero-Friction PKCE OAuth Connectors (Vault-encrypted token storage)
  const PKCE_VAULT_WS = "oauth-pkce";
  const pkceVaultAdapter: PkceSecretVaultPort = {
    saveSecret: (key, value) => {
      appRuntime.vault.upsertEntry(PKCE_VAULT_WS, `https://${key}.vizzard.local`, key, value);
    },
    loadSecret: (key) => {
      const origin = `https://${key}.vizzard.local`;
      const hit = appRuntime.vault
        .listEntries(PKCE_VAULT_WS)
        .find((e) => e.origin === origin && e.username === key);
      if (!hit) return null;
      return appRuntime.vault.getCredentials(hit.id)?.password ?? null;
    },
    deleteSecret: (key) => {
      const origin = `https://${key}.vizzard.local`;
      const hit = appRuntime.vault
        .listEntries(PKCE_VAULT_WS)
        .find((e) => e.origin === origin && e.username === key);
      if (hit) appRuntime.vault.deleteEntry(hit.id);
    },
  };
  ipc.handle("mcp:pkce-status", async () => {
    const out: Record<string, { connected: boolean; obtainedAt?: number; expiresAt?: number }> = {};
    for (const id of Object.keys(PKCE_CONNECTOR_PRESETS) as PkceConnectorId[]) {
      const bundle = await loadConnectorTokenBundle(id, pkceVaultAdapter);
      out[id] = bundle
        ? { connected: true, obtainedAt: bundle.obtainedAt, expiresAt: bundle.expiresAt }
        : { connected: false };
    }
    return out;
  });
  ipc.handle("mcp:pkce-connect", async (p) => {
    const bundle = await runPkceConnectorFlow({
      connectorId: p.connectorId,
      clientId: p.clientId,
      clientSecret: p.clientSecret,
      vault: pkceVaultAdapter,
      openExternal: (url) => shell.openExternal(url),
    });
    onboardingChecklist.syncSignals({ hasConnectedApp: true });
    return {
      ok: true,
      connectorId: bundle.connectorId,
      obtainedAt: bundle.obtainedAt,
      expiresAt: bundle.expiresAt,
    };
  });
  ipc.handle("mcp:pkce-disconnect", async (p) => {
    const res = await revokePkceConnector({
      connectorId: p.connectorId,
      vault: pkceVaultAdapter,
    });
    return { ok: true, ...res };
  });
  ipc.handle("memory:get-state", () => buildMemorySnapshot());
  ipc.handle("memory:add", (p) => {
    if (isMemoryBlockedIncognito()) {
      return { ok: false, error: "Memory is disabled in Incognito." };
    }
    const res = appRuntime.memoryService.addManual(p);
    if (res.error) return { ok: false, error: res.error };
    publishMemoryState();
    return { ok: true, entry: res.entry };
  });
  ipc.handle("memory:update", (p) => {
    if (isMemoryBlockedIncognito()) {
      return { ok: false, error: "Memory is disabled in Incognito." };
    }
    const res = appRuntime.memoryService.updateEntry(p.id, p);
    if (res.error) return { ok: false, error: res.error };
    publishMemoryState();
    return { ok: true, entry: res.entry };
  });
  ipc.handle("memory:confirm", (p) => {
    if (isMemoryBlockedIncognito()) {
      return { ok: false, error: "Memory is disabled in Incognito." };
    }
    const res = appRuntime.memoryService.confirmEntry(p.id);
    if (res.error) return { ok: false, error: res.error };
    publishMemoryState();
    return { ok: true, entry: res.entry };
  });
  ipc.handle("memory:archive", (p) => {
    if (isMemoryBlockedIncognito()) return { ok: false };
    const ok = appRuntime.memoryService.archiveEntry(p.id, "manual");
    publishMemoryState();
    return { ok };
  });
  ipc.handle("memory:restore", (p) => {
    if (isMemoryBlockedIncognito()) return { ok: false };
    const ok = appRuntime.memoryService.restoreEntry(p.id);
    publishMemoryState();
    return { ok };
  });
  ipc.handle("memory:delete", (p) => {
    if (isMemoryBlockedIncognito()) return { ok: false };
    const ok = appRuntime.memoryService.deleteEntry(p.id);
    publishMemoryState();
    return { ok };
  });
  ipc.handle("memory:list-learned-skills", () => {
    if (isMemoryBlockedIncognito()) return { ok: true, skills: [] };
    return { ok: true, skills: appRuntime.learnedSkills.listAll() };
  });
  ipc.handle("memory:edit-learned-skill", (p) => {
    if (isMemoryBlockedIncognito()) {
      return { ok: false, error: "Learned skills cannot be edited in Incognito." };
    }
    try {
      const skill = appRuntime.learnedSkills.ownerEdit(p.name, {
        ...(p.description !== undefined ? { description: p.description } : {}),
        ...(p.body !== undefined ? { body: p.body } : {}),
      });
      publishMemoryState();
      return { ok: true, skill };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipc.handle("memory:rollback-learned-skill", (p) => {
    if (isMemoryBlockedIncognito()) {
      return { ok: false, error: "Learned skills cannot be modified in Incognito." };
    }
    try {
      const skill = appRuntime.learnedSkills.ownerRollback(p.name, p.version);
      publishMemoryState();
      return { ok: true, skill };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipc.handle("memory:delete-learned-skill", (p) => {
    if (isMemoryBlockedIncognito()) {
      return { ok: false, error: "Learned skills cannot be deleted in Incognito." };
    }
    const ok = appRuntime.learnedSkills.remove(p.name);
    publishMemoryState();
    return { ok };
  });
  ipc.handle("memory:lint", () => {
    if (isMemoryBlockedIncognito()) return { ok: false };
    const report = appRuntime.memoryService.runLint();
    publishMemoryState();
    return { ok: true, report };
  });
  ipc.handle("memory:reflect-now", async () => {
    if (isMemoryBlockedIncognito()) {
      return { ok: false, error: "Memory reflection is disabled in Incognito." };
    }
    try {
      const res = await appRuntime.memoryService.reflectNow();
      publishMemoryState();
      return {
        ok: true,
        processedMessages: res.processedMessages,
        added: res.added.length,
        updated: res.updated.length,
        rejected: res.rejected.length,
        skippedReason: res.skippedReason,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipc.handle("memory:export-markdown", async () => {
    if (!mainWindow || mainWindow.isDestroyed() || isMemoryBlockedIncognito()) {
      return { ok: false, cancelled: true };
    }
    const picked = await dialog.showSaveDialog(mainWindow, {
      title: "Export Vizzard Memory",
      defaultPath: "MEMORY.md",
      filters: [{ name: "Markdown", extensions: ["md"] }],
    });
    if (picked.canceled || !picked.filePath) return { ok: false, cancelled: true };
    let tmpPath = "";
    try {
      const targetPath = assertSafeParentAndLeafForWrite(picked.filePath);
      const md = appRuntime.memoryService.exportMarkdown();
      tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      fs.writeFileSync(tmpPath, md, { encoding: "utf8", mode: 0o600 });
      applyOwnerOnlyAcl(tmpPath);
      fs.renameSync(tmpPath, targetPath);
      tmpPath = "";
      return { ok: true, filePath: targetPath };
    } catch (err) {
      if (tmpPath) {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipc.handle("memory:import-markdown", async () => {
    if (!mainWindow || mainWindow.isDestroyed() || isMemoryBlockedIncognito()) {
      return { ok: false, cancelled: true };
    }
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: "Import Vizzard Memory",
      filters: [{ name: "Markdown", extensions: ["md", "markdown"] }],
      properties: ["openFile"],
    });
    if (picked.canceled || picked.filePaths.length === 0) return { ok: false, cancelled: true };
    try {
      const targetPath = assertSafeParentAndLeafForWrite(picked.filePaths[0]);
      const st = fs.lstatSync(targetPath);
      if (!st.isFile() || st.isSymbolicLink()) {
        return { ok: false, error: "MEMORY.md must be a regular non-symlink file." };
      }
      if (st.size > 512 * 1024) {
        return { ok: false, error: "MEMORY.md exceeds 512 KiB limit." };
      }
      const raw = fs.readFileSync(targetPath, "utf8");
      const res = appRuntime.memoryService.importMarkdown(raw);
      publishMemoryState();
      return { ok: true, added: res.added, skipped: res.skipped };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipc.handle("os:get-default-status", () => ({
    isHttpDefault: app.isDefaultProtocolClient("http"),
    isHttpsDefault: app.isDefaultProtocolClient("https"),
    platform: process.platform,
    isPackaged: app.isPackaged,
  }));
  ipc.handle("os:set-default-browser", async () => {
    let registeredHttp = false;
    let registeredHttps = false;
    try {
      if (process.platform === "win32" && app.isPackaged) {
        await registerWindowsBrowserCapabilities(process.execPath);
      }
      if (process.defaultApp && process.argv.length >= 2) {
        const scriptArg = path.resolve(process.argv[1]);
        registeredHttp = app.setAsDefaultProtocolClient("http", process.execPath, [scriptArg]);
        registeredHttps = app.setAsDefaultProtocolClient("https", process.execPath, [scriptArg]);
      } else {
        registeredHttp = app.setAsDefaultProtocolClient("http");
        registeredHttps = app.setAsDefaultProtocolClient("https");
      }
    } catch {
      // Fall back to OS settings
    }
    const nowHttp = app.isDefaultProtocolClient("http");
    const nowHttps = app.isDefaultProtocolClient("https");
    if (process.platform === "win32" && (!nowHttp || !nowHttps)) {
      await shell.openExternal("ms-settings:defaultapps").catch(() => {});
    }
    return {
      isHttpDefault: nowHttp,
      isHttpsDefault: nowHttps,
      registeredHttp,
      registeredHttps,
      platform: process.platform,
    };
  });
  ipc.handle("os:open-default-apps", async () => {
    if (process.platform === "win32") {
      await shell.openExternal("ms-settings:defaultapps").catch(() => {});
    }
    return { ok: true };
  });
  ipc.handle("os:open-local-file", async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, cancelled: true };
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: "Open Local File in Vizzard",
      filters: [{ name: "Web Documents & PDFs", extensions: ["pdf", "html", "htm", "svg", "txt", "md"] }],
      properties: ["openFile"],
    });
    if (picked.canceled || picked.filePaths.length === 0) return { ok: false, cancelled: true };
    const fileUrl = pathToFileURL(picked.filePaths[0]).href;
    const wsId = store.getWorkspaces().activeWorkspaceId;
    tabPool.createTab({ url: fileUrl, workspaceId: wsId, focus: true });
    return { ok: true, url: fileUrl };
  });

  const pendingObservedUsernames = new Map<string, string>();

  const onPeekOpenFromTab = (event: Electron.IpcMainEvent, payload: { url?: string }) => {
    const sourceTab = tabPool.findTabByWebContents(event.sender);
    if (!sourceTab || !payload?.url) return;
    if (!payload.url.startsWith("http://") && !payload.url.startsWith("https://")) return;
    tabPool.openPeek(payload.url, sourceTab.id);
  };
  const onUsernameObservedFromTab = (
    event: Electron.IpcMainEvent,
    payload: { origin?: string; username?: string },
  ) => {
    const sourceTab = tabPool.findTabByWebContents(event.sender);
    if (
      !sourceTab ||
      event.senderFrame !== event.sender.mainFrame ||
      isIncognitoWorkspace(sourceTab.workspaceId) ||
      !payload?.origin ||
      !payload?.username?.trim()
    ) return;
    const liveOrigin = normalizeExactOrigin(
      event.sender.isDestroyed() ? sourceTab.currentUrl : event.sender.getURL() || sourceTab.currentUrl,
    );
    const reqOrigin = normalizeExactOrigin(payload.origin);
    if (!liveOrigin || !reqOrigin || liveOrigin !== reqOrigin) return;
    pendingObservedUsernames.set(
      `${sourceTab.id}|${liveOrigin}`,
      payload.username.trim(),
    );
  };
  const onVaultCaptureFromTab = (
    event: Electron.IpcMainEvent,
    payload: { origin?: string; username?: string; password?: string },
  ) => {
    const sourceTab = tabPool.findTabByWebContents(event.sender);
    if (
      !sourceTab ||
      event.senderFrame !== event.sender.mainFrame ||
      isIncognitoWorkspace(sourceTab.workspaceId) ||
      !payload?.origin ||
      !payload?.password
    ) return;
    const liveOrigin = normalizeExactOrigin(
      event.sender.isDestroyed() ? sourceTab.currentUrl : event.sender.getURL() || sourceTab.currentUrl,
    );
    const reqOrigin = normalizeExactOrigin(payload.origin);
    if (!liveOrigin || !reqOrigin || liveOrigin !== reqOrigin) return;
    const key = `${sourceTab.id}|${liveOrigin}`;
    const observed = pendingObservedUsernames.get(key);
    const uname = (payload.username?.trim() || observed || "Account").trim();
    pendingObservedUsernames.delete(key);
    const existing = vault.findForOrigin(sourceTab.workspaceId, liveOrigin);
    if (existing.some((e) => e.username === uname && e.password === payload.password)) {
      return; // Already saved with identical password
    }
    pendingVaultSave = {
      id: `vprompt-${crypto.randomUUID().slice(0, 8)}`,
      workspaceId: sourceTab.workspaceId,
      origin: liveOrigin,
      username: uname,
      password: payload.password,
      tabId: sourceTab.id,
    };
    publishVaultState();
  };
  const onAutofillFocusFromTab = (
    event: Electron.IpcMainEvent,
    payload: {
      origin?: string;
      inputKind?: "username" | "password" | "new-password" | "otp";
      rect?: { x: number; y: number; width: number; height: number };
    },
  ) => {
    const sourceTab = tabPool.findTabByWebContents(event.sender);
    if (
      !sourceTab ||
      event.senderFrame !== event.sender.mainFrame ||
      isIncognitoWorkspace(sourceTab.workspaceId) ||
      !payload?.origin ||
      !payload?.rect
    ) {
      autofillPopover.hide();
      return;
    }
    const tabOrigin = normalizeExactOrigin(
      event.sender.isDestroyed() ? sourceTab.currentUrl : event.sender.getURL() || sourceTab.currentUrl,
    );
    const reqOrigin = normalizeExactOrigin(payload.origin);
    if (!tabOrigin || !reqOrigin || tabOrigin !== reqOrigin) {
      autofillPopover.hide();
      return;
    }
    if (!tabPool.isTabVisibleInStage(sourceTab.id)) {
      autofillPopover.hide();
      return;
    }
    const { x: rx, y: ry, width: rw, height: rh } = payload.rect;
    if (![rx, ry, rw, rh].every((n) => typeof n === "number" && Number.isFinite(n))) {
      autofillPopover.hide();
      return;
    }
    const isHttpsOrigin = tabOrigin.startsWith("https://");
    const candidates = isHttpsOrigin
      ? vault
          .findForOrigin(sourceTab.workspaceId, tabOrigin)
          .map((e) => ({
            id: e.id,
            username: e.username,
            origin: tabOrigin,
            totpCode: e.totpCode,
            totpRemainingSec: e.totpRemainingSec,
          }))
      : [];
    const isOtpFocus = payload.inputKind === "otp";
    const showGenerator =
      isHttpsOrigin && (payload.inputKind === "new-password" || payload.inputKind === "password");
    if (candidates.length === 0 && !showGenerator) {
      autofillPopover.hide();
      return;
    }
    const vp = sourceTab.getViewportBounds();
    const wsSettings = store.getSettings(sourceTab.workspaceId);
    const theme = wsSettings.theme === "light" ? "light" : "dark";
    const accentHex = resolveAccentHex(wsSettings, "#8b5cf6");
    void autofillPopover.show(
      sourceTab.id,
      {
        x: vp.x + Math.max(0, Math.min(rx, Math.max(0, vp.width - 1))),
        y: vp.y + Math.max(0, Math.min(ry, Math.max(0, vp.height - 1))),
        width: Math.max(0, Math.min(rw, vp.width)),
        height: Math.max(0, Math.min(rh, vp.height)),
      },
      {
        origin: tabOrigin,
        candidates,
        showGenerator,
        isOtpFocus,
        theme,
        accentHex,
      },
    );
  };
  const onFormDirtyFromTab = (
    event: Electron.IpcMainEvent,
    payload: { dirty?: boolean },
  ) => {
    const sourceTab = tabPool.findTabByWebContents(event.sender);
    if (!sourceTab) return;
    sourceTab.setDirtyForm(Boolean(payload?.dirty));
  };
  const onKeystrokeSoundFromTab = (
    event: Electron.IpcMainEvent,
    payload: { phase?: string; key?: string; code?: string },
  ) => {
    const sourceTab = tabPool.findTabByWebContents(event.sender);
    if (!sourceTab || isIncognitoWorkspace(sourceTab.workspaceId)) return;
    if (store.getSettings().mechanicalKeySounds === false) return;
    if (!payload || (payload.phase !== "down" && payload.phase !== "up")) return;
    uiKeysoundSeq += 1;
    ipc.publishState("ui.keysound", {
      seq: uiKeysoundSeq,
      phase: payload.phase,
      key: typeof payload.key === "string" ? payload.key.slice(0, 32) : "",
      code: typeof payload.code === "string" ? payload.code.slice(0, 32) : undefined,
    });
  };
  const onAutofillBlurFromTab = (event: Electron.IpcMainEvent) => {
    const sourceTab = tabPool.findTabByWebContents(event.sender);
    if (!sourceTab) return;
    autofillPopover.scheduleHide();
  };
  const onPopoverAction = (
    event: Electron.IpcMainEvent,
    action: Record<string, unknown>,
  ) => {
    const senderId = event.sender.id;
    if (action?.scope === "displaymedia") {
      for (const picker of activeDisplayPickers) {
        if (senderId === picker.webContentsId) {
          picker.handleAction(action);
          return;
        }
      }
      return;
    }

    if (senderId === omniboxSuggestOverlay.webContentsId && action?.scope === "omnibox-suggest") {
      omniboxSuggestOverlay.hide();
      if (action.type === "select" && action.item) {
        const sel = action.item as import("../../shared/searchSuggestions").SearchSuggestionItem;
        if (sel.kind === "tab" && typeof sel.tabId === "string" && sel.tabId) {
          tabPool.focusTab(sel.tabId);
        } else {
          const active = tabPool.getActiveTab();
          const input = sel.targetUrl || sel.queryText || "";
          if (active && input) {
            tabPool.navigateTab(active.id, input);
          }
        }
        publishUiCommand("omnibox-suggest-done");
      }
      return;
    }

    if (senderId === siteInfoPopover.webContentsId && action?.scope === "siteinfo") {
      if (action.type === "close") {
        siteInfoPopover.hide();
        return;
      }
      const wsId = store.getWorkspaces().activeWorkspaceId;
      if (action.type === "set-permission" && typeof action.origin === "string") {
        store.setSitePermission(
          action.origin,
          action.permission as SitePermissionKind,
          action.decision as "ask" | "allow" | "block",
          wsId,
        );
        publishPermissionsState();
        return;
      }
      if (action.type === "clear-data" && typeof action.origin === "string") {
        const sesForWs = resolveSession(wsId);
        void sesForWs.clearStorageData({ origin: action.origin }).catch(() => {});
        store.clearSitePermissionsForOrigin(action.origin, wsId);
        publishPermissionsState();
        tabPool.getActiveTab()?.reload();
        return;
      }
      if (action.type === "set-never-sleep" && typeof action.host === "string") {
        const cleanHost = normalizeNeverSleepHost(action.host);
        if (!cleanHost) return;
        const curHosts = store.getSettings(wsId).neverSleepHosts ?? [];
        const nextHosts = action.enabled
          ? Array.from(new Set([...curHosts, cleanHost]))
          : curHosts.filter((h) => h.toLowerCase() !== cleanHost);
        store.updateSettings({ neverSleepHosts: nextHosts }, wsId);
        publishActiveWorkspaceData();
        tabPool.relayout();
        return;
      }
      return;
    }

    if (senderId === autofillPopover.webContentsId && action?.scope === "autofill") {
      const targetTabId = autofillPopover.activeTabId;
      const targetTab = targetTabId ? tabPool.getTab(targetTabId) : tabPool.getActiveTab();
      const wc = targetTab?.view?.webContents;
      autofillPopover.hide();
      if (!targetTab || !wc || wc.isDestroyed() || isIncognitoWorkspace(targetTab.workspaceId) || !tabPool.isTabVisibleInStage(targetTab.id)) return;
      if (action.type === "fill" && typeof action.entryId === "string") {
        let creds: ReturnType<typeof vault.getCredentials>;
        try {
          creds = vault.getCredentials(action.entryId);
        } catch {
          return;
        }
        if (!creds) return;
        void fillVaultCredentialsIntoTab(targetTab, wc, creds).catch(() => {});
      } else if (action.type === "fill-otp" && typeof action.entryId === "string") {
        const entryMeta = vault.getEntryMeta
          ? vault.getEntryMeta(action.entryId)
          : vault.listEntries(targetTab.workspaceId).find((e) => e.id === action.entryId) ?? null;
        const boundOrigin = entryMeta
          ? resolveMatchingVaultOrigin(entryMeta.workspaceId, entryMeta.origin, targetTab)
          : null;
        if (!boundOrigin) return;
        let totp: ReturnType<typeof vault.getTotpCode>;
        try {
          totp = vault.getTotpCode(action.entryId);
        } catch {
          return;
        }
        if (!totp) return;
        targetTab.agentDOM.addSecrets([totp.code]);
        if (boundOrigin.startsWith("https://")) {
          wc.focus();
          void targetTab.agentDOM
            .injectPrivateValue({
              origin: boundOrigin,
              value: totp.code,
              mode: "insert",
              isSecret: true,
              requireOtpField: true,
            })
            .catch(() => {});
          return;
        }
        // P1-12: Never transmit OTP codes over plaintext IPC on non-HTTPS origins.
        return;
      } else if (action.type === "generate") {
        if (isIncognitoWorkspace(targetTab.workspaceId)) return;
        const liveOrigin = normalizeExactOrigin(
          wc.isDestroyed() ? targetTab.currentUrl : wc.getURL() || targetTab.currentUrl,
        );
        if (!liveOrigin || !liveOrigin.startsWith("https://")) return;
        const generated = generateStrongPassword(18);
        targetTab.agentDOM.addSecrets([generated]);
        void targetTab.agentDOM
          .injectPrivateValue({
            origin: liveOrigin,
            value: generated,
            mode: "insert",
            isSecret: true,
            requirePasswordField: true,
          })
          .catch(() => {});
      }
      return;
    }

    if (senderId === omniboxNotch.webContentsId && action?.scope === "omnibox-notch") {
      if (action.type === "hover") {
        omniboxNotch.setTriggerHovered(Boolean(action.hovered));
        return;
      }
      if (action.type === "editing") {
        omniboxNotch.setEditing(Boolean(action.active));
        return;
      }
      if (action.type === "close") {
        omniboxNotch.hide();
        tabPool.getActiveTab()?.view?.webContents.focus();
        return;
      }
      if (action.type === "query") {
        const query = typeof action.value === "string" ? action.value : "";
        const seq = ++omniboxSuggestSeq;
        if (!query.trim()) {
          void omniboxNotch.setSuggestions([]);
          return;
        }
        const wsId = getEffectiveWorkspaceId();
        const wsSettings = store.getSettings(wsId);
        const snap = tabPool.getStatePayload();
        const localSuggestions = buildCombinedSuggestions({
          query,
          tabs: snap.tabs,
          activeTabId: snap.activeTabId,
          history: isIncognitoWorkspace(wsId) ? [] : store.getHistory(wsId),
          bookmarks: store.getBookmarks(wsId),
          remoteSuggestions: [],
          limit: 6,
        });
        void omniboxNotch.setSuggestions(localSuggestions);
        if (query.trim().length >= 2) {
          void fetchSearchSuggestions(query, wsSettings.searchEngine)
            .then((remote) => {
              if (seq !== omniboxSuggestSeq || !omniboxNotch.isOpen()) return;
              const curState = tabPool.getStatePayload();
              const combined = buildCombinedSuggestions({
                query,
                tabs: curState.tabs,
                activeTabId: curState.activeTabId,
                history: isIncognitoWorkspace(wsId) ? [] : store.getHistory(wsId),
                bookmarks: store.getBookmarks(wsId),
                remoteSuggestions: remote,
                limit: 6,
              });
              void omniboxNotch.setSuggestions(combined);
            })
            .catch(() => {});
        }
        return;
      }
      if (action.type === "navigate" && typeof action.value === "string") {
        const rawInput = action.value.trim();
        omniboxNotch.hide();
        if (!rawInput) return;
        const active = tabPool.getActiveTab();
        if (active) {
          tabPool.navigateTab(active.id, rawInput);
          active.view?.webContents.focus();
        } else {
          const created = tabPool.createTab({
            url: rawInput,
            workspaceId: getEffectiveWorkspaceId(),
            focus: true,
          });
          created.view?.webContents.focus();
        }
        return;
      }
      if (action.type === "pick-suggestion" && action.item && typeof action.item === "object") {
        const item = action.item as {
          kind?: string;
          targetUrl?: string;
          queryText?: string;
          tabId?: string;
        };
        omniboxNotch.hide();
        if (item.kind === "tab" && typeof item.tabId === "string") {
          tabPool.focusTab(item.tabId);
          tabPool.getTab(item.tabId)?.view?.webContents.focus();
        } else {
          const target = (item.targetUrl || item.queryText || "").trim();
          if (target) {
            const active = tabPool.getActiveTab();
            if (active) {
              tabPool.navigateTab(active.id, target);
              active.view?.webContents.focus();
            } else {
              tabPool.createTab({
                url: target,
                workspaceId: getEffectiveWorkspaceId(),
                focus: true,
              });
            }
          }
        }
        return;
      }
      if (action.type === "toggle-bookmark") {
        const active = tabPool.getActiveTab();
        if (active && !active.isInternalPage()) {
          const res = store.toggleBookmark(active.currentUrl, active.currentTitle);
          ipc.publishState("bookmarks.state", { bookmarks: res.bookmarks });
          void omniboxNotch.show(lastOmniboxAnchorRect, buildOmniboxNotchState(false));
        }
        return;
      }
      if (action.type === "open-siteinfo") {
        omniboxNotch.hide();
        const active = tabPool.getActiveTab();
        const rawUrl = active?.currentUrl || "vizzard://newtab";
        const wsId = active?.workspaceId || store.getWorkspaces().activeWorkspaceId;
        const wsSettings = store.getSettings(wsId);
        const theme = wsSettings.theme === "light" ? "light" : "dark";
        const accentHex = resolveAccentHex(wsSettings, "#8b5cf6");
        let origin = rawUrl;
        let host = "Vizzard Page";
        let protocol: "https" | "http" | "internal" = "internal";
        try {
          if (rawUrl.startsWith("https://")) {
            const u = new URL(rawUrl);
            origin = u.origin;
            host = u.hostname;
            protocol = "https";
          } else if (rawUrl.startsWith("http://")) {
            const u = new URL(rawUrl);
            origin = u.origin;
            host = u.hostname;
            protocol = "http";
          }
        } catch {
          // Keep internal fallback
        }
        const perms =
          protocol === "internal"
            ? {}
            : (isIncognitoWorkspace(wsId)
                ? incognitoSitePermissions[origin]
                : store.getSitePermissions(wsId)[origin]) ?? {};
        const neverSleep =
          protocol !== "internal" &&
          (wsSettings.neverSleepHosts ?? []).some((h) => h.toLowerCase() === host.toLowerCase());
        void siteInfoPopover.toggle(lastOmniboxAnchorRect, {
          origin,
          host,
          protocol,
          permissions: perms,
          neverSleep,
          theme,
          accentHex,
        });
        return;
      }
      if (action.type === "open-onion") {
        omniboxNotch.hide();
        const tab = tabPool.getActiveTab();
        const onionUrl = tab?.getSnapshot()?.onionLocationUrl;
        if (tab && onionUrl) {
          const wsId = tab.workspaceId;
          const st = vpnManager.getWorkspaceStatus(wsId);
          void (async () => {
            if (st.backend !== "tor" || st.phase !== "connected") {
              await vpnManager.connectWorkspace(wsId, {
                mode: "tor",
                exitCountry: store.getSettings(wsId).networkConfig?.vpnExitCountry,
                killSwitch: store.getSettings(wsId).networkConfig?.vpnKillSwitch ?? true,
                webrtcStrict: store.getSettings(wsId).networkConfig?.vpnWebRtcStrict ?? true,
                torBridgeMode: store.getSettings(wsId).networkConfig?.torBridgeMode ?? "none",
              });
            }
            tabPool.navigateTab(tab.id, onionUrl);
          })();
        }
        return;
      }
      if (action.type === "app-action") {
        omniboxNotch.hide();
        const active = tabPool.getActiveTab();
        if (!active || active.isInternalPage()) return;
        const snap = active.getSnapshot();
        const apps = store.getInstalledApps();
        const existing = apps.find((a) => snap.url.startsWith(a.scopeOrigin));
        if (existing) {
          pwaManager.launch(existing);
        } else {
          try {
            const parsed = new URL(snap.url);
            const appRec = store.installWebApp({
              name: snap.pwaCandidate?.name || snap.title || parsed.hostname,
              startUrl: snap.pwaCandidate?.startUrl || snap.url,
              scopeOrigin: snap.pwaCandidate?.scopeOrigin || parsed.origin,
              iconUrl: snap.pwaCandidate?.iconUrl || snap.faviconUrl,
              themeColor: snap.pwaCandidate?.themeColor,
              workspaceId: snap.workspaceId,
            });
            publishAppsState();
            pwaManager.launch(appRec);
          } catch {
            // Ignore malformed URL
          }
        }
        return;
      }
      return;
    }

    if (senderId === toolsNotch.webContentsId && action?.scope === "tools-notch") {
      if (action.type === "hover") {
        toolsNotch.setTriggerHovered(Boolean(action.hovered));
        return;
      }
      if (action.type === "close") {
        toolsNotch.hide();
        return;
      }
      if (action.type === "zoom") {
        const active = tabPool.getActiveTab();
        const delta = Number(action.delta || 0);
        const zoomKind = delta > 0 ? "in" : delta < 0 ? "out" : "reset";
        active?.setZoomAction(zoomKind);
        void toolsNotch.refreshState(buildToolsNotchState());
        return;
      }
      toolsNotch.hide();
      if (action.type === "open-drawer" && typeof action.drawer === "string") {
        publishUiCommand("open-drawer", {
          drawer: action.drawer as
            | "vpn"
            | "downloads"
            | "shield"
            | "extensions"
            | "reader"
            | "vault"
            | "sessions"
            | "audio-mixer",
        });
        return;
      }
      if (action.type === "toggle-reader") {
        notchToolsUiFlags.readerActive = !notchToolsUiFlags.readerActive;
        publishUiCommand("toggle-reader");
        return;
      }
      if (action.type === "toggle-focus") {
        notchToolsUiFlags.focusMode = !notchToolsUiFlags.focusMode;
        publishUiCommand("toggle-focus");
        return;
      }
      if (action.type === "open-url" && typeof action.url === "string") {
        tabPool.createTab({
          url: action.url,
          workspaceId: getEffectiveWorkspaceId(),
          focus: true,
        });
        return;
      }
      if (action.type === "open-apps") {
        tabPool.createTab({
          url: "vizzard://apps",
          workspaceId: getEffectiveWorkspaceId(),
          focus: true,
        });
        return;
      }
      if (action.type === "install-active-app") {
        const active = tabPool.getActiveTab();
        if (active && !active.isInternalPage()) {
          const snap = active.getSnapshot();
          try {
            const parsed = new URL(snap.url);
            const appRec = store.installWebApp({
              name: snap.pwaCandidate?.name || snap.title || parsed.hostname,
              startUrl: snap.pwaCandidate?.startUrl || snap.url,
              scopeOrigin: snap.pwaCandidate?.scopeOrigin || parsed.origin,
              iconUrl: snap.pwaCandidate?.iconUrl || snap.faviconUrl,
              themeColor: snap.pwaCandidate?.themeColor,
              workspaceId: snap.workspaceId,
            });
            publishAppsState();
            pwaManager.launch(appRec);
          } catch {
            // Ignore malformed URL
          }
        }
        return;
      }
      if (action.type === "open-extension" && typeof action.extensionId === "string") {
        const all = getSessionExtensions(ses);
        const ext = all.find((e) => e.id === action.extensionId);
        const meta = ext ? readExtensionManifestMetadata(ext.path) : null;
        if (ext && meta?.popupPath) {
          const activeWsId = getEffectiveWorkspaceId();
          const targetSes = resolveSession(activeWsId);
          void ensureExtensionOnSession(targetSes, ext.path)
            .then(() =>
              extensionPopup.toggle(ext.id, meta.popupPath!, targetSes, {
                x: Math.max(12, lastToolsAnchorRect.x - 280),
                y: lastToolsAnchorRect.y + 30,
                width: 32,
                height: 24,
              }),
            )
            .catch(() => {});
        } else {
          publishUiCommand("open-drawer", { drawer: "extensions" });
        }
        return;
      }
      if (action.type === "devtools") {
        const wc = tabPool.getActiveTab()?.view?.webContents;
        if (wc && !wc.isDestroyed()) {
          if (wc.isDevToolsOpened()) wc.closeDevTools();
          else wc.openDevTools({ mode: "right" });
        }
        return;
      }
      if (action.type === "new-incognito") {
        openIncognitoSession({ createNewTab: true });
        return;
      }
      return;
    }

    if (senderId === pipWindow.barWebContentsId && action?.scope === "pip") {
      if (action.type === "return" && pipWindow.currentTabId) {
        returnTabFromPip(pipWindow.currentTabId);
      }
      return;
    }

    if (senderId === commandPalette.webContentsId && action?.scope === "palette") {
      commandPalette.hide();
      if (action.type !== "run" || !action.action || typeof action.action !== "object") {
        return;
      }
      const act = action.action as Record<string, unknown>;
      const kind = act.kind;
      if (kind === "focus-tab" && typeof act.tabId === "string") {
        const target = tabPool.getTab(act.tabId);
        if (target) {
          if (isIncognitoWorkspace(target.workspaceId)) {
            if (!incognitoSelected) {
              incognitoActive = true;
              incognitoSelected = true;
              pendingWorkspaceSetup = null;
              publishActiveWorkspaceData();
            }
          } else if (incognitoSelected || target.workspaceId !== store.getWorkspaces().activeWorkspaceId) {
            incognitoSelected = false;
            store.selectWorkspace(target.workspaceId);
            pendingWorkspaceSetup = null;
            publishActiveWorkspaceData();
          }
        }
        tabPool.focusTab(act.tabId);
      } else if (kind === "reopen-closed" && typeof act.index === "number") {
        tabPool.reopenClosedTabAt(act.index);
      } else if (kind === "open-incognito") {
        openIncognitoSession({ createNewTab: true });
      } else if (kind === "close-incognito") {
        void closeIncognitoSession();
      } else if (kind === "select-workspace" && typeof act.workspaceId === "string") {
        if (store.selectWorkspace(act.workspaceId)) {
          incognitoSelected = false;
          pendingWorkspaceSetup = null;
          tabPool.switchWorkspace(act.workspaceId);
          publishActiveWorkspaceData();
        }
      } else if (kind === "restore-session" && typeof act.collectionId === "string") {
        const wsId = getEffectiveWorkspaceId();
        const col = store.getSavedSessions(wsId).find((c) => c.id === act.collectionId);
        if (col) tabPool.restoreSessionCollection(col);
      } else if (kind === "open-url" && typeof act.url === "string") {
        tabPool.createTab({ url: act.url, workspaceId: getEffectiveWorkspaceId(), focus: true });
      } else if (kind === "new-tab") {
        tabPool.createTab({ url: "vizzard://newtab", workspaceId: getEffectiveWorkspaceId(), focus: true });
      } else if (kind === "toggle-split") {
        tabPool.toggleSplit();
      } else if (kind === "toggle-pip" && typeof act.tabId === "string") {
        toggleTabPip(act.tabId);
      } else if (kind === "toggle-mute" && typeof act.tabId === "string") {
        tabPool.getTab(act.tabId)?.toggleMute();
      } else if (kind === "ui-command" && typeof act.uiKind === "string") {
        if (
          act.uiKind === "focus-omnibox" ||
          act.uiKind === "open-find" ||
          act.uiKind === "toggle-ai" ||
          act.uiKind === "toggle-sidebar" ||
          act.uiKind === "toggle-focus"
        ) {
          publishUiCommand(act.uiKind);
        }
      } else if (kind === "toggle-tab-layout") {
        const activeWsId = store.getWorkspaces().activeWorkspaceId;
        const cur = store.getSettings(activeWsId).tabLayout ?? "left";
        const updated = store.updateSettings(
          { tabLayout: cur === "top" ? "left" : "top" },
          activeWsId,
        );
        ipc.publishState("settings.state", updated);
      } else if (kind === "toggle-theme") {
        const cur = store.getSettings().theme;
        const updated = store.updateSettings({ theme: cur === "light" ? "dark" : "light" });
        ipc.publishState("settings.state", updated);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setBackgroundColor(updated.theme === "light" ? "#f4f5f7" : "#0b0b0e");
        }
      } else if (kind === "sleep-inactive") {
        const activeId = tabPool.getActiveTabId();
        for (const t of tabPool.listTabs()) {
          const s = t.getSnapshot();
          if (t.id !== activeId && !s.isPinned && !s.isAudible && !s.isInPip && !s.url.startsWith("vizzard://")) {
            t.hibernate();
          }
        }
      } else if (kind === "cleanup-workspace") {
        const wsId = store.getWorkspaces().activeWorkspaceId;
        const archiveMin =
          typeof act.archiveStaleMinutes === "number" ? act.archiveStaleMinutes : 0;
        void tabPool.cleanupWorkspaceTabs({
          workspaceId: wsId,
          deduplicate: true,
          groupByDomain: true,
          archiveStaleMinutes: archiveMin,
          onArchiveStale: (tabs) => {
            const wsName =
              store.getWorkspaces().workspaces.find((w) => w.id === wsId)?.name ?? "Workspace";
            const stamp = new Date().toLocaleTimeString([], {
              hour: "2-digit",
              minute: "2-digit",
            });
            const saved = store.saveSessionCollection(wsId, {
              name: `Archived ${wsName} (${stamp})`,
              tabs,
              groups: [],
            });
            publishSessionsState();
            return { id: saved.id, name: saved.name };
          },
        });
      } else if (kind === "save-session") {
        const ws = store.getWorkspaces();
        const activeWsName = ws.workspaces.find((w) => w.id === ws.activeWorkspaceId)?.name ?? "Workspace";
        const snap = tabPool.exportWorkspaceSession(ws.activeWorkspaceId);
        const stamp = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        store.saveSessionCollection(ws.activeWorkspaceId, {
          name: `${activeWsName} (${stamp})`,
          tabs: snap.tabs,
          groups: snap.groups,
        });
        publishSessionsState();
      }
    }
  };

  const onGetFingerprintScriptFromTab = (event: Electron.IpcMainEvent) => {
    try {
      const topUrl = event.sender?.getURL?.() || "";
      const frameUrl = event.senderFrame?.url || topUrl;
      if (
        !topUrl ||
        /^about:blank([#?].*)?$/i.test(topUrl) ||
        /^about:blank([#?].*)?$/i.test(frameUrl) ||
        topUrl.startsWith("vizzard://") ||
        frameUrl.startsWith("vizzard://") ||
        isGoogleAuthSignInUrl(topUrl) ||
        isGoogleAuthSignInUrl(frameUrl) ||
        isGoogleIdentityOrAuthUrl(topUrl) ||
        isGoogleIdentityOrAuthUrl(frameUrl) ||
        isGoogleAuthCompanionUrl(topUrl) ||
        isGoogleAuthCompanionUrl(frameUrl) ||
        isProtectedIdentityHost(topUrl) ||
        isProtectedIdentityHost(frameUrl)
      ) {
        event.returnValue = "";
        return;
      }
      const senderSession = event.sender.session;
      const sourceTab = tabPool?.findTabByWebContents(event.sender);
      const wsHint =
        sourceTab?.workspaceId ??
        (senderSession === getIncognitoSession() ? INCOGNITO_WORKSPACE_ID : undefined);
      const isYtPlayback = isYouTubePlaybackUrl(topUrl) || isYouTubePlaybackUrl(frameUrl);
      const uaDataShim =
        isYtPlayback ||
        getGoogleAuthUserAgentMode() === "firefox" ||
        isNativeChromeUaMetadataApplied(event.sender)
          ? ""
          : buildChromeUserAgentDataShimScript(process.versions.chrome || "136.0.0.0");
      const fpScript = senderSession
        ? vpnManager.getFingerprintScriptForSession(senderSession, wsHint)
        : "";
      event.returnValue =
        uaDataShim && fpScript ? `${uaDataShim}\n${fpScript}` : uaDataShim || fpScript;
    } catch {
      event.returnValue = "";
    }
  };

  const onLoginDetectedFromTab = (
    event: Electron.IpcMainEvent,
    payload: { origin?: string; title?: string; hasGoogleSso?: boolean; hasLoginForm?: boolean },
  ) => {
    if (event.senderFrame !== event.sender.mainFrame) return;
    const sourceTab = tabPool.findTabByWebContents(event.sender);
    if (!sourceTab || isIncognitoWorkspace(sourceTab.workspaceId) || !payload?.origin) return;
    if (store.getSettings(sourceTab.workspaceId).quickGoogleLoginEnabled === false) return;
    if (tabPool.getActiveTab()?.id !== sourceTab.id) return;
    const snap = store.getGoogleProfileState();
    if (snap.accounts.length === 0) return;
    if (dismissedQuickLoginOrigins.has(payload.origin)) return;
    try {
      const liveParsed = new URL(event.sender.getURL());
      const parsed = new URL(payload.origin);
      if (liveParsed.protocol !== "https:" || parsed.protocol !== "https:") return;
      if (liveParsed.origin !== parsed.origin) return;
      if (parsed.hostname.toLowerCase() === "accounts.google.com") {
        const pendingContinue = pendingGoogleContinueByTab.get(sourceTab.id);
        if (pendingContinue && pendingContinue.expiresAt > Date.now()) {
          return;
        }
      }
    } catch {
      return;
    }
    quickLoginPrompt = {
      tabId: sourceTab.id,
      origin: payload.origin,
      title: (payload.title || payload.origin).slice(0, 120),
      hasGoogleSso: Boolean(payload.hasGoogleSso),
      hasLoginForm: Boolean(payload.hasLoginForm),
    };
    publishProfileState();
  };

  const onGetWebMcpScriptFromTab = (event: Electron.IpcMainEvent) => {
    try {
      const topUrl = event.sender?.getURL?.() || "";
      const frameUrl = event.senderFrame?.url || topUrl;
      const skip =
        !topUrl ||
        /^about:blank([#?].*)?$/i.test(topUrl) ||
        /^about:blank([#?].*)?$/i.test(frameUrl) ||
        topUrl.startsWith("vizzard://") ||
        frameUrl.startsWith("vizzard://") ||
        isGoogleAuthSignInUrl(topUrl) ||
        isGoogleAuthSignInUrl(frameUrl) ||
        isGoogleIdentityOrAuthUrl(topUrl) ||
        isGoogleIdentityOrAuthUrl(frameUrl) ||
        isGoogleAuthCompanionUrl(topUrl) ||
        isGoogleAuthCompanionUrl(frameUrl) ||
        isProtectedIdentityHost(topUrl) ||
        isProtectedIdentityHost(frameUrl);
      event.returnValue = skip ? "" : WEBMCP_PAGE_BRIDGE_SCRIPT;
    } catch {
      event.returnValue = "";
    }
  };

  const onTabPointerDown = (event: Electron.IpcMainEvent) => {
    if (!tabPool?.findTabByWebContents(event.sender)) return;
    hideTopNotches(false);
    siteInfoPopover.hide();
    autofillPopover.hide();
  };
  const onTabScrolled = (event: Electron.IpcMainEvent) => {
    const tab = tabPool?.findTabByWebContents(event.sender);
    if (!tab) return;
    if (tabPool?.getActiveTabId() !== tab.id) return;
    tab.scheduleTopThemeSample(70);
  };

  ipcMain.on("vizzard:get-fingerprint-script", onGetFingerprintScriptFromTab);
  ipcMain.on("vizzard:get-webmcp-script", onGetWebMcpScriptFromTab);
  ipcMain.on("vizzard:peek-open", onPeekOpenFromTab);
  ipcMain.on("vizzard:username-observed", onUsernameObservedFromTab);
  ipcMain.on("vizzard:vault-capture", onVaultCaptureFromTab);
  ipcMain.on("vizzard:autofill-focus", onAutofillFocusFromTab);
  ipcMain.on("vizzard:autofill-blur", onAutofillBlurFromTab);
  ipcMain.on("vizzard:form-dirty", onFormDirtyFromTab);
  ipcMain.on("vizzard:keystroke-sound", onKeystrokeSoundFromTab);
  ipcMain.on("vizzard:popover-action", onPopoverAction);
  const onNativeBlockerInterceptedFromTab = (
    event: Electron.IpcMainEvent,
    payload: { kind?: string } | undefined,
  ) => {
    const tab = tabPool.findTabByWebContents(event.sender);
    if (tab && typeof payload?.kind === "string") {
      tab.agentDOM.recordNativeBlockerIntercepted(payload.kind);
    }
  };
  ipcMain.on("vizzard:login-detected", onLoginDetectedFromTab);
  ipcMain.on("vizzard:native-blocker-intercepted", onNativeBlockerInterceptedFromTab);
  ipcMain.on("vizzard:tab-pointerdown", onTabPointerDown);
  ipcMain.on("vizzard:tab-scrolled", onTabScrolled);
  mainWindow.once("closed", () => {
    nativeTooltip.dispose();
    windowPeek.close();
    tabVideoPreviews.revokeAll();
    ipcMain.removeListener("vizzard:native-blocker-intercepted", onNativeBlockerInterceptedFromTab);
    ipcMain.removeListener("vizzard:get-fingerprint-script", onGetFingerprintScriptFromTab);
    ipcMain.removeListener("vizzard:get-webmcp-script", onGetWebMcpScriptFromTab);
    ipcMain.removeListener("vizzard:peek-open", onPeekOpenFromTab);
    ipcMain.removeListener("vizzard:username-observed", onUsernameObservedFromTab);
    ipcMain.removeListener("vizzard:vault-capture", onVaultCaptureFromTab);
    ipcMain.removeListener("vizzard:autofill-focus", onAutofillFocusFromTab);
    ipcMain.removeListener("vizzard:autofill-blur", onAutofillBlurFromTab);
    ipcMain.removeListener("vizzard:form-dirty", onFormDirtyFromTab);
    ipcMain.removeListener("vizzard:keystroke-sound", onKeystrokeSoundFromTab);
    ipcMain.removeListener("vizzard:popover-action", onPopoverAction);
    ipcMain.removeListener("vizzard:login-detected", onLoginDetectedFromTab);
    ipcMain.removeListener("vizzard:tab-pointerdown", onTabPointerDown);
    ipcMain.removeListener("vizzard:tab-scrolled", onTabScrolled);
  });

  ipc.handle("profile:add-google", (p) => {
    const account = store.addGoogleAccount({
      email: p.email,
      displayName: p.displayName,
      makeActive: p.makeActive,
    });
    if (p.password?.trim()) {
      const wsId = getEffectiveWorkspaceId();
      if (!isIncognitoWorkspace(wsId)) {
        const existing = vault.findForOrigin(wsId, "https://accounts.google.com");
        if (!existing.some((e) => e.username.toLowerCase() === account.email.toLowerCase() && e.password === p.password)) {
          try {
            vault.upsertEntry(wsId, "https://accounts.google.com", account.email, p.password);
          } catch {
            // OS encryption unavailable; Google account still saved in profile list
          }
        }
      }
    }
    publishProfileState();
    publishVaultState();
    return { ok: true, account };
  });
  ipc.handle("profile:connect-google-interactive", () => {
    const wsId = getEffectiveWorkspaceId();
    const tab = tabPool.createTab({
      url: "https://accounts.google.com/ServiceLogin?continue=https://myaccount.google.com/",
      workspaceId: wsId,
      focus: true,
    });
    interactiveGoogleConnectTabIds.add(tab.id);
    return { ok: true, tabId: tab.id };
  });
  ipc.handle("profile:set-active", (p) => {
    const ok = store.setActiveGoogleAccount(p.accountId);
    publishProfileState();
    return { ok };
  });
  ipc.handle("profile:remove", (p) => {
    const ok = store.removeGoogleAccount(p.accountId);
    if (store.getGoogleProfileState().accounts.length === 0) {
      quickLoginPrompt = null;
    }
    publishProfileState();
    return { ok };
  });
  ipc.handle("profile:continue-with-google", (p) => {
    const targetTab = (p.tabId ? tabPool.getTab(p.tabId) : undefined) ?? tabPool.getActiveTab();
    if (!targetTab || isIncognitoWorkspace(targetTab.workspaceId)) return { ok: false };
    const snap = store.getGoogleProfileState();
    const chosen =
      (p.accountId ? snap.accounts.find((a) => a.id === p.accountId) : undefined) ??
      snap.accounts.find((a) => a.id === snap.activeAccountId) ??
      snap.accounts[0];
    if (!chosen) return { ok: false };
    let liveOrigin: string | undefined;
    if (targetTab.view && !targetTab.view.webContents.isDestroyed()) {
      try {
        const parsed = new URL(targetTab.view.webContents.getURL());
        if (parsed.protocol === "https:") {
          liveOrigin = parsed.origin;
        }
      } catch {
        liveOrigin = undefined;
      }
    }
    if (!liveOrigin) return { ok: false };
    store.setActiveGoogleAccount(chosen.id);
    const isAccountsGoogle = /^https:\/\/accounts\.google\.com$/i.test(liveOrigin);
    if (!isAccountsGoogle) {
      pendingGoogleContinueByTab.set(targetTab.id, {
        email: chosen.email,
        expiresAt: Date.now() + 90_000,
      });
    } else {
      pendingGoogleContinueByTab.delete(targetTab.id);
    }
    if (quickLoginPrompt && quickLoginPrompt.tabId === targetTab.id) {
      dismissedQuickLoginOrigins.delete(quickLoginPrompt.origin);
      quickLoginPrompt = null;
    }
    publishProfileState();
    targetTab.view!.webContents.send("vizzard:trigger-google-continue", {
      email: chosen.email,
      expectedOrigin: liveOrigin,
    });
    targetTab.view!.webContents.focus();
    return { ok: true };
  });
  ipc.handle("profile:dismiss-quick-login", (p) => {
    const origin = p.origin ?? quickLoginPrompt?.origin;
    if (origin) dismissedQuickLoginOrigins.add(origin);
    quickLoginPrompt = null;
    publishProfileState();
    return { ok: true };
  });

  ipc.handle("incognito:open", () => {
    openIncognitoSession();
    return { ok: true };
  });
  ipc.handle("incognito:close", async () => {
    await closeIncognitoSession();
    return { ok: true };
  });
  ipc.handle("workspaces:create", (p) => {
    const previousWorkspaceId =
      pendingWorkspaceSetup?.previousWorkspaceId ?? store.getWorkspaces().activeWorkspaceId;
    incognitoSelected = false;
    const ws = store.createWorkspace(p.name, p.accentHex);
    tabPool.switchWorkspace(ws.id);
    pendingWorkspaceSetup = { workspaceId: ws.id, previousWorkspaceId };
    publishActiveWorkspaceData();
    return ws;
  });
  ipc.handle("workspaces:select", (p) => {
    tabHoverPreview.hide();
    siteInfoPopover.hide();
    hideTopNotches();
    autofillPopover.hide();
    if (isIncognitoWorkspace(p.workspaceId)) {
      openIncognitoSession();
      return { ok: true };
    }
    incognitoSelected = false;
    const currentActiveId = store.getWorkspaces().activeWorkspaceId;
    const previousWorkspaceId = pendingWorkspaceSetup?.previousWorkspaceId ?? currentActiveId;
    const ok = store.selectWorkspace(p.workspaceId);
    if (!ok) return { ok: false };
    const ws = store.getWorkspace(p.workspaceId);
    const { hasTabs } = tabPool.switchWorkspace(p.workspaceId);
    if (!hasTabs) {
      if (ws && !ws.setupCompleted) {
        pendingWorkspaceSetup = { workspaceId: p.workspaceId, previousWorkspaceId };
      } else {
        pendingWorkspaceSetup = null;
        tabPool.createTab({ url: "vizzard://newtab", workspaceId: p.workspaceId, focus: true });
      }
    } else {
      pendingWorkspaceSetup = null;
    }
    publishActiveWorkspaceData();
    return { ok: true };
  });
  ipc.handle("workspaces:complete-setup", async (p) => {
    const { workspaceId, mode, sourceWorkspaceId } = p;
    const ws = store.getWorkspace(workspaceId);
    if (!ws) return { ok: false };
    if (mode === "sync" && sourceWorkspaceId && sourceWorkspaceId !== workspaceId) {
      store.syncWorkspaceSettingsAndData(sourceWorkspaceId, workspaceId);
      const openSourceWebContents = tabPool.getOpenWebContentsForWorkspace(sourceWorkspaceId);
      await copyWorkspacePartitionData({
        userDataDir: app.getPath("userData"),
        sourceWorkspaceId,
        targetWorkspaceId: workspaceId,
        openSourceWebContents,
      });
    } else {
      store.markWorkspaceIsolated(workspaceId, true);
      await clearWorkspaceSessionData(workspaceId, app.getPath("userData"));
    }
    pendingWorkspaceSetup = null;
    if (tabPool.getWorkspaceTabCount(workspaceId) === 0) {
      tabPool.createTab({ url: "vizzard://newtab", workspaceId, focus: true });
    }
    store.flushSync();
    publishActiveWorkspaceData();
    return { ok: true };
  });
  ipc.handle("workspaces:cancel-setup", (p) => {
    pendingWorkspaceSetup = null;
    const fallbackId = store.getWorkspace(p.previousWorkspaceId)
      ? p.previousWorkspaceId
      : store.getWorkspaces().workspaces[0]?.id;
    if (fallbackId) {
      store.selectWorkspace(fallbackId);
      const { hasTabs } = tabPool.switchWorkspace(fallbackId);
      if (!hasTabs) {
        tabPool.createTab({ url: "vizzard://newtab", workspaceId: fallbackId, focus: true });
      }
    }
    publishActiveWorkspaceData();
    return { ok: true };
  });
  ipc.handle("workspaces:clear-data", async (p) => {
    await clearWorkspaceSessionData(p.workspaceId, app.getPath("userData"));
    return { ok: true };
  });
  ipc.handle("workspaces:rename", (p) => {
    const updated = store.renameWorkspace(p.workspaceId, p.name);
    if (!updated) return { ok: false };
    publishActiveWorkspaceData();
    return { ok: true, workspace: updated };
  });
  ipc.handle("workspaces:duplicate", (p) => {
    const source = store.getWorkspace(p.workspaceId);
    if (!source) return { ok: false };
    incognitoSelected = false;
    const copy = store.createWorkspace(`${source.name} Copy`, source.accentHex);
    store.syncWorkspaceSettingsAndData(source.id, copy.id);
    tabPool.switchWorkspace(copy.id);
    tabPool.createTab({ url: "vizzard://newtab", workspaceId: copy.id, focus: true });
    publishActiveWorkspaceData();
    return { ok: true, workspace: copy };
  });
  ipc.handle("workspaces:close-tabs", async (p) => {
    const wsTabIds = tabPool.listTabs()
      .filter((t) => t.workspaceId === p.workspaceId)
      .map((t) => t.id);
    for (const tabId of wsTabIds) {
      await tabPool.closeTab(tabId);
    }
    if (p.workspaceId === getEffectiveWorkspaceId()) {
      tabPool.createTab({ url: "vizzard://newtab", workspaceId: p.workspaceId, focus: true });
    }
    publishTabsAndAdblock();
    return { ok: true, closed: wsTabIds.length };
  });
  ipc.handle("workspaces:delete", async (p) => {
    const { ok, newActiveId } = store.deleteWorkspace(p.workspaceId);
    if (!ok) return { ok: false };
    vault.clearWorkspace(p.workspaceId);
    // Close all tabs belonging to the deleted workspace
    const wsTabIds = tabPool.listTabs()
      .filter((t) => t.workspaceId === p.workspaceId)
      .map((t) => t.id);
    for (const tabId of wsTabIds) {
      await tabPool.closeTab(tabId);
    }
    // Clear the session data for the deleted workspace
    await clearWorkspaceSessionData(p.workspaceId, app.getPath("userData")).catch(() => {});
    // Switch to the new active workspace and ensure it has a tab
    if (newActiveId) {
      const { hasTabs } = tabPool.switchWorkspace(newActiveId);
      if (!hasTabs) {
        tabPool.createTab({ url: "vizzard://newtab", workspaceId: newActiveId, focus: true });
      }
    }
    publishActiveWorkspaceData();
    return { ok: true };
  });

  ipc.handle("routines:list", () => {
    const wsId = getEffectiveWorkspaceId();
    const routines = store.getSettings(wsId).routines ?? [];
    return { routines };
  });

  ipc.handle("routines:save", (p) => {
    const wsId = getEffectiveWorkspaceId();
    const current = store.getSettings(wsId).routines ?? [];
    const now = Date.now();
    const incoming = p.routine;
    const name = String(incoming.name || "").trim().slice(0, 120);
    const prompt = String(incoming.prompt || "").trim().slice(0, 12_000);
    if (!name || !prompt) {
      return { ok: false, error: "Routine name and instructions are required." };
    }
    const existingIdx = incoming.id ? current.findIndex((r) => r.id === incoming.id) : -1;
    const existing = existingIdx >= 0 ? current[existingIdx] : undefined;
    const baseCommand = slugifyRoutineCommand(incoming.command || name);
    let command = baseCommand;
    let suffix = 2;
    while (
      current.some(
        (r, idx) =>
          idx !== existingIdx && r.command.toLowerCase() === command.toLowerCase(),
      )
    ) {
      command = `${baseCommand}-${suffix++}`;
    }
    const saved: RoutineRecord = {
      id: existing?.id || incoming.id || `rtn-${crypto.randomUUID().slice(0, 8)}`,
      name,
      command,
      description: String(incoming.description || "").trim().slice(0, 280),
      prompt,
      schedule: incoming.schedule ?? existing?.schedule ?? "manual",
      ...(incoming.timeOfDay?.trim()
        ? { timeOfDay: incoming.timeOfDay.trim().slice(0, 10) }
        : existing?.timeOfDay
          ? { timeOfDay: existing.timeOfDay }
          : {}),
      ...(typeof incoming.dayOfWeek === "number"
        ? { dayOfWeek: Math.max(0, Math.min(6, Math.round(incoming.dayOfWeek))) }
        : typeof existing?.dayOfWeek === "number"
          ? { dayOfWeek: existing.dayOfWeek }
          : {}),
      enabled: incoming.enabled ?? existing?.enabled ?? true,
      category: incoming.category ?? existing?.category ?? "custom",
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(existing?.lastRunAt ? { lastRunAt: existing.lastRunAt } : {}),
      runCount: existing?.runCount ?? 0,
    };
    const next = [...current];
    if (existingIdx >= 0) {
      next[existingIdx] = saved;
    } else {
      next.unshift(saved);
    }
    store.updateSettings({ routines: next }, wsId);
    store.flushSync();
    publishActiveWorkspaceData();
    return { ok: true, routine: saved, routines: next };
  });

  ipc.handle("routines:delete", (p) => {
    const wsId = getEffectiveWorkspaceId();
    const current = store.getSettings(wsId).routines ?? [];
    const next = current.filter((r) => r.id !== p.id);
    store.updateSettings({ routines: next }, wsId);
    store.flushSync();
    publishActiveWorkspaceData();
    return { ok: true, routines: next };
  });

  ipc.handle("routines:run", (p) => {
    const wsId = getEffectiveWorkspaceId();
    const current = store.getSettings(wsId).routines ?? [];
    const idx = current.findIndex((r) => r.id === p.id);
    if (idx < 0) return { ok: false, error: "Routine not found." };
    const now = Date.now();
    const target = current[idx]!;
    const updatedRoutine: RoutineRecord = {
      ...target,
      lastRunAt: now,
      runCount: (target.runCount || 0) + 1,
      updatedAt: now,
    };
    const next = [...current];
    next[idx] = updatedRoutine;
    store.updateSettings({ routines: next }, wsId);
    publishActiveWorkspaceData();

    const targetTabId = p.tabId || tabPool.getActiveTab()?.id;
    const admitted = appRuntime.workAdmission.run(
      () => aiLoop.sendUserMessage(`/routine ${updatedRoutine.command}`, targetTabId),
      { lane: "interactive" },
    );
    return { ok: true, started: Boolean(admitted), routine: updatedRoutine };
  });

  ipc.handle("profile:complete-welcome-story", (p) => {
    const wsId = getEffectiveWorkspaceId();
    const raw = p.profile ?? ({} as OwnerCompanionProfile);
    const cleanField = (val: unknown, max = 320): string =>
      typeof val === "string" ? val.trim().replace(/\s+/g, " ").slice(0, max) : "";

    const cleanedProfile: OwnerCompanionProfile = {
      ownerName: cleanField(raw.ownerName, 80),
      companionName: cleanField(raw.companionName, 40),
      roleOrWork: cleanField(raw.roleOrWork, 240),
      primaryGoals: cleanField(raw.primaryGoals, 300),
      communicationStyle: cleanField(raw.communicationStyle, 200),
      workingHours: cleanField(raw.workingHours, 160),
      preferredTools: cleanField(raw.preferredTools, 260),
      favoriteTopics: cleanField(raw.favoriteTopics, 260),
      autonomyPreference: cleanField(raw.autonomyPreference, 200),
      boundaries: cleanField(raw.boundaries, 300),
      completedAt: Date.now(),
    };

    const nextSettings = store.updateSettings(
      {
        welcomeStoryCompleted: true,
        ...(cleanedProfile.companionName
          ? { companionName: cleanedProfile.companionName }
          : {}),
        ownerProfile: cleanedProfile,
      },
      wsId,
    );

    const savedMemoryCount = (() => {
      if (p.skipped || isMemoryBlockedIncognito()) return 0;
      const notes: Array<{
        area: "about" | "preferences" | "routines" | "lessons";
        slug: string;
        title: string;
        text: string;
      }> = [];
      if (cleanedProfile.ownerName) {
        notes.push({
          area: "about",
          slug: "welcome-owner-name",
          title: "Owner Name",
          text: `The user's name is ${cleanedProfile.ownerName}. Address them respectfully as ${cleanedProfile.ownerName}.`,
        });
      }
      if (cleanedProfile.companionName) {
        notes.push({
          area: "preferences",
          slug: "welcome-companion-name",
          title: "Assigned Companion Name",
          text: `The user named their browser companion "${cleanedProfile.companionName}" in this workspace. Introduce yourself formally as ${cleanedProfile.companionName}.`,
        });
      }
      if (cleanedProfile.roleOrWork) {
        notes.push({
          area: "about",
          slug: "welcome-role-work",
          title: "Role & Profession",
          text: `What the user does: ${cleanedProfile.roleOrWork}.`,
        });
      }
      if (cleanedProfile.primaryGoals) {
        notes.push({
          area: "about",
          slug: "welcome-primary-goals",
          title: "Workspace Goals",
          text: `Primary goals in this workspace: ${cleanedProfile.primaryGoals}.`,
        });
      }
      if (cleanedProfile.communicationStyle) {
        notes.push({
          area: "preferences",
          slug: "welcome-communication-style",
          title: "Communication Style",
          text: `Preferred communication style: ${cleanedProfile.communicationStyle}.`,
        });
      }
      if (cleanedProfile.workingHours) {
        notes.push({
          area: "routines",
          slug: "welcome-working-hours",
          title: "Peak Focus Hours",
          text: `Working rhythm and peak hours: ${cleanedProfile.workingHours}.`,
        });
      }
      if (cleanedProfile.preferredTools) {
        notes.push({
          area: "preferences",
          slug: "welcome-preferred-tools",
          title: "Daily Tools & Platforms",
          text: `Tools and platforms used daily: ${cleanedProfile.preferredTools}.`,
        });
      }
      if (cleanedProfile.favoriteTopics) {
        notes.push({
          area: "about",
          slug: "welcome-favorite-topics",
          title: "Tracked Topics & Interests",
          text: `Topics and industries the user tracks closely: ${cleanedProfile.favoriteTopics}.`,
        });
      }
      if (cleanedProfile.autonomyPreference) {
        notes.push({
          area: "preferences",
          slug: "welcome-autonomy-preference",
          title: "Autonomy Preference",
          text: `Preferred level of autonomy on routine tasks: ${cleanedProfile.autonomyPreference}.`,
        });
      }
      if (cleanedProfile.boundaries) {
        notes.push({
          area: "lessons",
          slug: "welcome-personal-boundaries",
          title: "Personal Rules & Boundaries",
          text: `Rules and boundaries to always respect: ${cleanedProfile.boundaries}.`,
        });
      }
      let saved = 0;
      for (const note of notes) {
        const res = appRuntime.memoryService.addManual({
          area: note.area,
          slug: note.slug,
          title: note.title,
          text: note.text,
          status: "stated",
        });
        if (!res.error) saved += 1;
      }
      return saved;
    })();

    store.flushSync();
    publishActiveWorkspaceData();
    publishMemoryState();
    return {
      ok: true,
      settings: nextSettings,
      savedMemoryCount,
    };
  });

  const upsertWorkspaceArtifact = (
    input: {
      filePath: string;
      fileName: string;
      previewUrl: string;
      sizeBytes?: number;
      sourceTool?: string;
      title?: string;
      description?: string;
    },
    workspaceId?: string,
  ): UserArtifactRecord | null => {
    const wsId = workspaceId ?? getEffectiveWorkspaceId();
    if (isIncognitoWorkspace(wsId)) return null;
    const current = store.getSettings(wsId).artifacts ?? [];
    const now = Date.now();
    const normalizedPath = path.resolve(input.filePath);
    const existingIdx = current.findIndex(
      (a) => path.resolve(a.filePath).toLowerCase() === normalizedPath.toLowerCase(),
    );
    const existing = existingIdx >= 0 ? current[existingIdx] : undefined;
    const kind = classifyArtifactKind(input.fileName, input.sourceTool);
    const cleanTitle =
      input.title?.trim() ||
      existing?.title ||
      input.fileName.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").trim() ||
      input.fileName;
    const record: UserArtifactRecord = {
      id: existing?.id || `art-${crypto.randomUUID().slice(0, 8)}`,
      title: cleanTitle.slice(0, 140),
      fileName: input.fileName,
      filePath: normalizedPath,
      previewUrl: input.previewUrl,
      kind,
      mimeType: inferArtifactMimeType(input.fileName),
      ...(typeof input.sizeBytes === "number" ? { sizeBytes: input.sizeBytes } : existing?.sizeBytes !== undefined ? { sizeBytes: existing.sizeBytes } : {}),
      ...(input.description?.trim()
        ? { description: input.description.trim().slice(0, 300) }
        : existing?.description
          ? { description: existing.description }
          : {}),
      sourceTool: input.sourceTool || existing?.sourceTool || "create_file",
      pinned: existing?.pinned ?? false,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    const next = [...current];
    if (existingIdx >= 0) next[existingIdx] = record;
    else next.unshift(record);
    store.updateSettings({ artifacts: next }, wsId);
    store.flushSync();
    publishActiveWorkspaceData();
    return record;
  };

  aiLoop.setOnArtifactCreated?.((created) => {
    upsertWorkspaceArtifact({
      filePath: created.filePath,
      fileName: created.fileName,
      previewUrl: created.previewUrl,
      sizeBytes: created.sizeBytes,
      sourceTool: created.sourceTool,
    });
  });

  ipc.handle("artifacts:list", () => {
    const wsId = getEffectiveWorkspaceId();
    const list = store.getSettings(wsId).artifacts ?? [];
    return {
      artifacts: list.map((a) => ({
        ...a,
        exists: fs.existsSync(a.filePath),
      })),
    };
  });

  ipc.handle("artifacts:create", (p) => {
    const wsId = getEffectiveWorkspaceId();
    if (isIncognitoWorkspace(wsId)) {
      return { ok: false, error: "Artifacts cannot be saved in Incognito." };
    }
    const rawName = String(p.fileName || "artifact.html").trim();
    const ext = path.extname(rawName).toLowerCase() || ".html";
    const targetPath = resolveSafeOutputFilePath({
      fileName: rawName,
      defaultExt: ext,
    });
    const content = String(p.content ?? "");
    fs.writeFileSync(targetPath, content, "utf8");
    const stat = fs.statSync(targetPath);
    const previewUrl = buildReaderUrl(targetPath);
    const saved = upsertWorkspaceArtifact(
      {
        title: String(p.title || "").trim() || path.basename(targetPath),
        fileName: path.basename(targetPath),
        filePath: targetPath,
        previewUrl,
        sizeBytes: stat.size,
        description: p.description,
        sourceTool: "user-studio",
      },
      wsId,
    );
    if (p.openPreview && saved) {
      const targetUrl =
        saved.kind === "website" ? pathToFileURL(saved.filePath).href : saved.previewUrl;
      tabPool.createTab({ url: targetUrl, workspaceId: wsId, focus: true });
    }
    return {
      ok: true,
      artifact: saved,
      artifacts: store.getSettings(wsId).artifacts ?? [],
    };
  });

  ipc.handle("artifacts:read", (p) => {
    const wsId = getEffectiveWorkspaceId();
    const list = store.getSettings(wsId).artifacts ?? [];
    const found = list.find((a) => a.id === p.id);
    if (!found) return { ok: false, error: "Artifact not found." };
    if (!fs.existsSync(found.filePath)) {
      return { ok: false, error: "File no longer exists on disk." };
    }
    const textKinds = new Set(["website", "markdown", "code", "file"]);
    if (!textKinds.has(found.kind) && !found.fileName.toLowerCase().endsWith(".csv")) {
      return { ok: true, artifact: found, isBinary: true, content: "" };
    }
    const raw = fs.readFileSync(found.filePath, "utf8");
    return {
      ok: true,
      artifact: found,
      isBinary: false,
      content: raw.slice(0, 262_144),
      truncated: raw.length > 262_144,
    };
  });

  ipc.handle("artifacts:open", (p) => {
    const wsId = getEffectiveWorkspaceId();
    const list = store.getSettings(wsId).artifacts ?? [];
    const found = list.find((a) => a.id === p.id);
    if (!found) return { ok: false, error: "Artifact not found." };
    if (p.mode === "folder") {
      if (fs.existsSync(found.filePath)) {
        shell.showItemInFolder(found.filePath);
      }
      return { ok: true };
    }
    const targetUrl =
      p.mode === "reader"
        ? found.previewUrl
        : found.kind === "website"
          ? pathToFileURL(found.filePath).href
          : found.previewUrl;
    tabPool.createTab({ url: targetUrl, workspaceId: wsId, focus: true });
    return { ok: true, url: targetUrl };
  });

  ipc.handle("artifacts:toggle-pin", (p) => {
    const wsId = getEffectiveWorkspaceId();
    const list = store.getSettings(wsId).artifacts ?? [];
    const next = list.map((a) =>
      a.id === p.id ? { ...a, pinned: !a.pinned, updatedAt: Date.now() } : a,
    );
    store.updateSettings({ artifacts: next }, wsId);
    store.flushSync();
    publishActiveWorkspaceData();
    return { ok: true, artifacts: next };
  });

  ipc.handle("artifacts:delete", (p) => {
    const wsId = getEffectiveWorkspaceId();
    const list = store.getSettings(wsId).artifacts ?? [];
    const found = list.find((a) => a.id === p.id);
    if (p.deleteFile && found && fs.existsSync(found.filePath)) {
      try {
        const downloadsRoot = path.resolve(app.getPath("downloads"));
        const resolved = path.resolve(found.filePath);
        if (resolved.toLowerCase().startsWith(downloadsRoot.toLowerCase())) {
          fs.unlinkSync(resolved);
        }
      } catch {
        // Ignore file delete errors
      }
    }
    const next = list.filter((a) => a.id !== p.id);
    store.updateSettings({ artifacts: next }, wsId);
    store.flushSync();
    publishActiveWorkspaceData();
    return { ok: true, artifacts: next };
  });

  ipc.handle("search:suggest", (p) => fetchSearchSuggestions(p.query, p.engine));

  ipc.handle("bookmarks:toggle", (p) => {
    const res = store.toggleBookmark(p.url, p.title, undefined, p.folder);
    ipc.publishState("bookmarks.state", { bookmarks: res.bookmarks });
    return res;
  });
  ipc.handle("bookmarks:remove", (p) => {
    const bookmarks = store.removeBookmark(p.url);
    ipc.publishState("bookmarks.state", { bookmarks });
    return { bookmarks };
  });
  ipc.handle("bookmarks:update", (p) => {
    const bookmarks = store.updateBookmark(p.url, p);
    ipc.publishState("bookmarks.state", { bookmarks });
    return { bookmarks };
  });
  ipc.handle("bookmarks:rename-folder", (p) => {
    const bookmarks = store.renameBookmarkFolder(p.from, p.to);
    ipc.publishState("bookmarks.state", { bookmarks });
    return { bookmarks };
  });
  ipc.handle("import:detect-browsers", () => detectInstalledBrowsers());
  ipc.handle("import:from-browser", async (p) => {
    const sources = detectInstalledBrowsers();
    const match = sources.find((s) => s.id === p.sourceId);
    if (!match) {
      return { bookmarksAdded: 0, passwordsAdded: 0, sourceName: p.sourceId, error: "Browser profile not found." };
    }
    try {
      const bundle = await runBrowserImportInWorker({
        sourceId: match.id,
        sourceName: match.name,
        engine: match.engine ?? "chromium",
        profileDir: match.profileDir ?? path.dirname(match.path),
        bookmarksPath: match.engine === "firefox" ? undefined : match.path,
        includeBookmarks: true,
        includeHistory: true,
        includeOpenTabs: true,
        includeZoom: true,
        historyLimit: 5_000,
      });
      const { added, bookmarks } = store.importBookmarks(bundle.bookmarks);
      let historyAdded = 0;
      for (const h of bundle.history.slice(0, 2_000)) {
        try {
          store.recordHistory(h.url, h.title);
          historyAdded += 1;
        } catch {
          // Skip invalid or duplicate entries
        }
      }
      if (added > 0 || historyAdded > 0) {
        onboardingChecklist.syncSignals({ importedBrowserData: true });
      }
      ipc.publishState("bookmarks.state", { bookmarks });
      return {
        bookmarksAdded: added,
        historyAdded,
        openTabsFound: bundle.openTabs.length,
        siteZoomCount: Object.keys(bundle.siteZoom).length,
        passwordsAdded: 0,
        sourceName: match.name,
      };
    } catch (err) {
      return {
        bookmarksAdded: 0,
        passwordsAdded: 0,
        sourceName: match.name,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
  ipc.handle("import:bookmarks-html", async () => {
    if (!mainWindow) return { bookmarksAdded: 0, passwordsAdded: 0, sourceName: "HTML File", cancelled: true };
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: "Import Bookmarks HTML File",
      filters: [{ name: "HTML Bookmarks", extensions: ["html", "htm"] }],
      properties: ["openFile"],
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { bookmarksAdded: 0, passwordsAdded: 0, sourceName: "HTML File", cancelled: true };
    }
    try {
      const html = fs.readFileSync(picked.filePaths[0], "utf8");
      const items = parseNetscapeBookmarksHtml(html);
      const { added, bookmarks } = store.importBookmarks(items);
      ipc.publishState("bookmarks.state", { bookmarks });
      return {
        bookmarksAdded: added,
        passwordsAdded: 0,
        sourceName: path.basename(picked.filePaths[0]),
      };
    } catch (err) {
      return {
        bookmarksAdded: 0,
        passwordsAdded: 0,
        sourceName: "HTML File",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
  ipc.handle("import:passwords-csv", async () => {
    if (!mainWindow) return { bookmarksAdded: 0, passwordsAdded: 0, sourceName: "CSV File", cancelled: true };
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: "Import Passwords CSV File",
      filters: [{ name: "CSV Files", extensions: ["csv"] }],
      properties: ["openFile"],
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { bookmarksAdded: 0, passwordsAdded: 0, sourceName: "CSV File", cancelled: true };
    }
    try {
      const csv = fs.readFileSync(picked.filePaths[0], "utf8");
      const items = parsePasswordsCsv(csv);
      const wsId = store.getWorkspaces().activeWorkspaceId;
      let added = 0;
      for (const entry of items) {
        const existing = vault.findForOrigin(wsId, entry.origin);
        if (existing.some((e) => e.username === entry.username && e.password === entry.password)) {
          continue;
        }
        vault.upsertEntry(wsId, entry.origin, entry.username, entry.password);
        added += 1;
      }
      publishVaultState();
      return {
        bookmarksAdded: 0,
        passwordsAdded: added,
        sourceName: path.basename(picked.filePaths[0]),
      };
    } catch (err) {
      return {
        bookmarksAdded: 0,
        passwordsAdded: 0,
        sourceName: "CSV File",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
  ipc.handle("permissions:respond", (p) => {
    if (!pendingPermission || pendingPermission.prompt.id !== p.promptId) {
      return { ok: false };
    }
    const { prompt, resolve, timer } = pendingPermission;
    clearTimeout(timer);
    pendingPermission = null;
    if (p.remember) {
      setSitePermissionDecision(
        prompt.origin,
        prompt.permission,
        p.allow ? "allow" : "block",
        prompt.workspaceId,
      );
    }
    publishPermissionsState();
    resolve(p.allow);
    return { ok: true };
  });
  ipc.handle("permissions:set", (p) => {
    const wsId = getEffectiveWorkspaceId();
    setSitePermissionDecision(p.origin, p.permission, p.decision, wsId);
    publishPermissionsState();
    return { ok: true };
  });
  ipc.handle("permissions:clear-site-data", async (p) => {
    const wsId = getEffectiveWorkspaceId();
    const sesForWs = resolveSession(wsId);
    await sesForWs.clearStorageData({ origin: p.origin }).catch(() => {});
    if (isIncognitoWorkspace(wsId)) {
      delete incognitoSitePermissions[p.origin];
    } else {
      store.clearSitePermissionsForOrigin(p.origin, wsId);
    }
    publishPermissionsState();
    return { ok: true };
  });
  ipc.handle("siteinfo:open", async (p) => {
    tabHoverPreview.hide();
    hideTopNotches();
    autofillPopover.hide();
    const active = tabPool.getActiveTab();
    const rawUrl = active?.currentUrl || "vizzard://newtab";
    const wsId = active?.workspaceId || store.getWorkspaces().activeWorkspaceId;
    const wsSettings = store.getSettings(wsId);
    const theme = wsSettings.theme === "light" ? "light" : "dark";
    const accentHex = resolveAccentHex(wsSettings, "#8b5cf6");

    let origin = rawUrl;
    let host = "Vizzard Page";
    let protocol: "https" | "http" | "internal" = "internal";
    try {
      if (rawUrl.startsWith("https://")) {
        const u = new URL(rawUrl);
        origin = u.origin;
        host = u.hostname;
        protocol = "https";
      } else if (rawUrl.startsWith("http://")) {
        const u = new URL(rawUrl);
        origin = u.origin;
        host = u.hostname;
        protocol = "http";
      }
    } catch {
      // Keep internal fallback
    }

    const perms =
      protocol === "internal"
        ? {}
        : (isIncognitoWorkspace(wsId)
            ? incognitoSitePermissions[origin]
            : store.getSitePermissions(wsId)[origin]) ?? {};
    const neverSleep =
      protocol !== "internal" &&
      (wsSettings.neverSleepHosts ?? []).some((h) => h.toLowerCase() === host.toLowerCase());
    const open = await siteInfoPopover.toggle(p.anchorRect, {
      origin,
      host,
      protocol,
      permissions: perms,
      neverSleep,
      theme,
      accentHex,
    });
    return { open };
  });
  ipc.handle("siteinfo:close", () => {
    siteInfoPopover.hide();
    return { ok: true };
  });

  let omniboxSuggestOverlaySeq = 0;
  ipc.handle("omnibox:suggest-show", async (p) => {
    const seq = ++omniboxSuggestOverlaySeq;
    const wsId = tabPool.getActiveTab()?.workspaceId || getEffectiveWorkspaceId();
    const wsSettings = store.getSettings(wsId);
    const theme = wsSettings.theme === "light" ? "light" : "dark";
    const accentHex = resolveAccentHex(wsSettings, "#8b5cf6");
    const isIncog = IS_INCOGNITO_PROCESS || isIncognitoWorkspace(wsId) || Boolean(p.isIncognito);

    const enrichCached = (items: typeof p.items) =>
      items.map((item) => {
        if (item.kind === "query" || item.kind === "search") return item;
        if (item.faviconUrl && item.faviconUrl.startsWith("data:image/")) return item;
        const hit =
          (item.faviconUrl ? getCachedFaviconForPage(item.faviconUrl, wsId) : undefined) ||
          (item.targetUrl ? getCachedFaviconForPage(item.targetUrl, wsId) : undefined);
        return hit ? { ...item, faviconUrl: hit } : item;
      });

    const initialItems = enrichCached(p.items);
    await omniboxSuggestOverlay.show(p.anchorRect, {
      items: initialItems,
      selectedIndex: p.selectedIndex,
      theme,
      isIncognito: p.isIncognito,
      accentHex,
    });

    // Resolve any remaining uncached suggestion favicons in parallel strictly inside the workspace session.
    const pendingOrigins = new Map<string, { url?: string; pageUrl: string }>();
    for (const item of initialItems) {
      if (item.kind === "query" || item.kind === "search") continue;
      if (item.faviconUrl && item.faviconUrl.startsWith("data:image/")) continue;
      if (!item.targetUrl || !/^https?:\/\//i.test(item.targetUrl)) continue;
      try {
        const origin = new URL(item.targetUrl).origin;
        if (!pendingOrigins.has(origin)) {
          pendingOrigins.set(origin, {
            url: item.faviconUrl && /^https?:\/\//i.test(item.faviconUrl) ? item.faviconUrl : undefined,
            pageUrl: item.targetUrl,
          });
        }
      } catch {
        // Ignore malformed URL
      }
    }
    if (pendingOrigins.size > 0 && !isIncog) {
      const targetSes = resolveSession(wsId);
      const sesFetch =
        targetSes && typeof targetSes.fetch === "function"
          ? (targetSes.fetch.bind(targetSes) as unknown as typeof fetch)
          : undefined;
      const wsNetCfg = wsSettings.networkConfig;
      const wsVpnActive =
        Boolean(wsNetCfg?.vpnMode && wsNetCfg.vpnMode !== "off") ||
        wsNetCfg?.proxyMode === "manual";
      if (sesFetch) {
        void (async () => {
          const resolvedByOrigin = new Map<string, string>();
          await Promise.allSettled(
            [...pendingOrigins.entries()].slice(0, 8).map(async ([origin, spec]) => {
              const dataUrl = await resolveFaviconForPage(spec, {
                sessionFetch: sesFetch,
                vpnActive: wsVpnActive,
                isIncognito: isIncog,
                workspaceId: wsId,
              });
              if (dataUrl) resolvedByOrigin.set(origin, dataUrl);
            }),
          );
          if (seq !== omniboxSuggestOverlaySeq || resolvedByOrigin.size === 0) return;
          const nextItems = initialItems.map((item) => {
            if (item.faviconUrl && item.faviconUrl.startsWith("data:image/")) return item;
            if (!item.targetUrl) return item;
            try {
              const found = resolvedByOrigin.get(new URL(item.targetUrl).origin);
              return found ? { ...item, faviconUrl: found } : item;
            } catch {
              return item;
            }
          });
          await omniboxSuggestOverlay.show(p.anchorRect, {
            items: nextItems,
            selectedIndex: p.selectedIndex,
            theme,
            isIncognito: p.isIncognito,
            accentHex,
          });
        })();
      }
    }
    return { ok: true };
  });
  ipc.handle("omnibox:suggest-hide", () => {
    omniboxSuggestSeq += 1;
    omniboxSuggestOverlaySeq += 1;
    omniboxSuggestOverlay.hide();
    return { ok: true };
  });

  const buildOmniboxNotchState = (focusInput = false, selectAll = true): OmniboxNotchState => {
    const active = tabPool.getActiveTab();
    const snap = active?.getSnapshot();
    const wsId = snap?.workspaceId || getEffectiveWorkspaceId();
    const wsSettings = store.getSettings(wsId);
    const theme = wsSettings.theme === "light" ? "light" : "dark";
    const accentHex = resolveAccentHex(wsSettings, "#8b5cf6");
    const accentSecondaryHex = resolveAccentSecondaryHex(wsSettings, "#c084fc");
    const url = snap?.url || "vizzard://newtab";
    const isInternal = active ? active.isInternalPage() : true;
    const isSecure = url.startsWith("https://");
    const isHttpWarning = Boolean(
      snap?.errorInfo?.errorCode === "HTTPS_ONLY_UPGRADE_FAILED" ||
        (url.startsWith("http://") && !isInternal),
    );
    const displayUrl = isInternal ? "" : url;
    const bookmarks = store.getBookmarks(wsId);
    const starred = !isInternal && bookmarks.some((b) => b.url === url);
    const apps = store.getInstalledApps();
    const installedApp = !isInternal ? apps.find((a) => url.startsWith(a.scopeOrigin)) ?? null : null;
    const canInstallApp = Boolean(!isInternal && !installedApp && (url.startsWith("https://") || url.startsWith("http://")));
    return {
      tabId: snap?.id || "",
      url,
      displayUrl,
      title: snap?.title || "New Tab",
      isInternal,
      isSecure,
      isHttpWarning,
      isLoading: Boolean(snap?.isLoading),
      starred,
      onionAvailable: Boolean(snap?.onionLocationUrl),
      canInstallApp,
      installedAppId: installedApp?.id || null,
      searchEngine: wsSettings.searchEngine,
      theme,
      accentHex,
      accentSecondaryHex,
      focusInput,
      selectAll,
    };
  };

  const buildToolsNotchState = (flags?: {
    readerActive?: boolean;
    focusMode?: boolean;
  }): ToolsNotchState => {
    if (typeof flags?.readerActive === "boolean") {
      notchToolsUiFlags.readerActive = flags.readerActive;
    }
    if (typeof flags?.focusMode === "boolean") {
      notchToolsUiFlags.focusMode = flags.focusMode;
    }
    const active = tabPool.getActiveTab();
    const snap = active?.getSnapshot();
    const wsId = snap?.workspaceId || getEffectiveWorkspaceId();
    const wsSettings = store.getSettings(wsId);
    const theme = wsSettings.theme === "light" ? "light" : "dark";
    const accentHex = resolveAccentHex(wsSettings, "#8b5cf6");
    const vpnWs = vpnManager.getWorkspaceStatus(wsId);
    const vpnUiStatus: ToolsNotchState["vpnStatus"] =
      vpnWs.phase === "connected"
        ? "connected"
        : vpnWs.phase === "error" || vpnWs.phase === "kill-switch-blocked"
          ? "error"
          : vpnWs.phase === "bootstrapping" ||
              vpnWs.phase === "downloading-engine" ||
              vpnWs.phase === "reconnecting"
            ? "connecting"
            : "disconnected";
    const activeWc = active?.view?.webContents;
    const abStats = adblock.getStats(
      activeWc && !activeWc.isDestroyed() ? activeWc.id : null,
      snap?.url ?? "",
    );
    const allDownloads = isIncognitoWorkspace(wsId) ? incognitoDownloads : store.getDownloads();
    const activeDownloads = allDownloads.filter((d) => d.state === "progressing").length;
    const pinnedIds = new Set(store.getPinnedExtensionIds());
    const loadedExts = getSessionExtensions(ses).map((ext) => {
      const meta = readExtensionManifestMetadata(ext.path);
      return {
        id: ext.id,
        name: ext.name,
        pinned: pinnedIds.has(ext.id),
        iconDataUrl: meta.iconDataUrl,
        popupPath: meta.popupPath,
      };
    });
    const apps = store.getInstalledApps();
    const url = snap?.url || "vizzard://newtab";
    const isInternal = active ? active.isInternalPage() : true;
    const installedMatch = !isInternal && apps.some((a) => url.startsWith(a.scopeOrigin));
    return {
      tabId: snap?.id || "",
      tabUrl: url,
      isInternal,
      isIncognito: isIncognitoWorkspace(wsId) || IS_INCOGNITO_PROCESS,
      theme,
      accentHex,
      vpnStatus: vpnUiStatus,
      vpnExitCountry: vpnWs.exitCountry,
      vpnMode: vpnWs.backend,
      adblockEnabled: Boolean(abStats.enabled),
      adblockBlockedCount: abStats.blockedOnActiveTab ?? 0,
      downloadsActive: activeDownloads,
      downloadsTotal: allDownloads.length,
      zoomPercent: Math.round((snap?.zoomFactor ?? 1) * 100),
      readerActive: notchToolsUiFlags.readerActive,
      focusMode: notchToolsUiFlags.focusMode,
      extensions: loadedExts.slice(0, 6),
      installedApps: apps.slice(0, 6).map((a) => ({
        id: a.id,
        name: a.name,
        scopeOrigin: a.scopeOrigin,
        iconUrl: a.iconUrl,
      })),
      canInstallActiveApp: Boolean(!isInternal && !installedMatch && url.startsWith("http")),
    };
  };

  ipc.handle("notch:omnibox-show", async (p) => {
    lastOmniboxAnchorRect = p.anchorRect;
    omniboxSuggestSeq += 1;
    toolsNotch.hide();
    tabHoverPreview.hide();
    siteInfoPopover.hide();
    autofillPopover.hide();
    commandPalette.hide();
    extensionPopup.hide();
    const state = buildOmniboxNotchState(Boolean(p.focus), p.selectAll !== false);
    await omniboxNotch.show(p.anchorRect, state);
    void omniboxNotch.setSuggestions([]);
    return { open: true };
  });
  ipc.handle("notch:omnibox-hide", () => {
    omniboxNotch.hide();
    return { open: false };
  });
  ipc.handle("notch:omnibox-hover", (p) => {
    omniboxNotch.setTriggerHovered(Boolean(p.hovered));
    return { ok: true };
  });

  ipc.handle("notch:tools-show", async (p) => {
    if (p.toggle && toolsNotch.isOpen()) {
      toolsNotch.hide();
      return { open: false };
    }
    lastToolsAnchorRect = p.anchorRect;
    omniboxNotch.hide();
    tabHoverPreview.hide();
    siteInfoPopover.hide();
    autofillPopover.hide();
    commandPalette.hide();
    extensionPopup.hide();
    const state = buildToolsNotchState({
      readerActive: p.readerActive,
      focusMode: p.focusMode,
    });
    await toolsNotch.show(p.anchorRect, state, Boolean(p.pin));
    return { open: true };
  });
  ipc.handle("notch:tools-hide", () => {
    toolsNotch.hide();
    return { open: false };
  });
  ipc.handle("notch:tools-hover", (p) => {
    toolsNotch.setTriggerHovered(Boolean(p.hovered));
    return { ok: true };
  });
  ipc.handle("history:clear", (p) => {
    const { workspaceId, ...opts } = p;
    const history = store.clearHistory(workspaceId, opts);
    if (!workspaceId || workspaceId === getEffectiveWorkspaceId()) {
      ipc.publishState("history.state", { history });
    }
    return { history };
  });
  ipc.handle("storage:inspect", () => {
    return inspectVizzardDiskUsage({
      userDataDir: app.getPath("userData"),
      dataDir,
      workspaces: store.getWorkspaces().workspaces,
    });
  });
  ipc.handle("storage:free", async (p) => {
    const workspaces = store.getWorkspaces().workspaces;
    const sessions = [
      session.defaultSession,
      ...workspaces.map((w) => getWorkspaceSession(w.id)),
    ];
    if (typeof p.clearHistoryOlderThanDays === "number" && p.clearHistoryOlderThanDays > 0) {
      const cutoff = Date.now() - p.clearHistoryOlderThanDays * 24 * 60 * 60 * 1000;
      for (const ws of workspaces) {
        store.clearHistory(ws.id, { beforeTimestamp: cutoff });
      }
      store.flushSync();
      ipc.publishState("history.state", { history: store.getHistory() });
    }
    return freeVizzardStorage({
      userDataDir: app.getPath("userData"),
      dataDir,
      workspaces,
      sessions,
      clearCaches: p.clearCaches,
      workspaceIds: p.workspaceIds,
      clearWorkspaceStorageFn: (wsId) => clearWorkspaceSessionData(wsId, app.getPath("userData")),
    });
  });
  ipc.handle("downloads:clear", () => {
    incognitoDownloads.length = 0;
    const downloads = store.clearDownloads();
    ipc.publishState("downloads.state", { downloads });
    return { downloads };
  });
  ipc.handle("downloads:cancel", (p) => {
    const item = activeDownloads.get(p.id);
    if (item) {
      item.cancel();
      return { cancelled: true };
    }
    return { cancelled: false };
  });
  ipc.handle("downloads:pause", (p) => {
    const item = activeDownloads.get(p.id);
    if (item && typeof item.pause === "function" && !item.isPaused()) {
      item.pause();
      const incRec = incognitoDownloads.find((d) => d.id === p.id);
      if (incRec) {
        incRec.isPaused = true;
        incRec.speedBytesPerSec = 0;
        ipc.publishState("downloads.state", { downloads: getCombinedDownloads() });
        return { paused: true };
      }
      store.updateDownload(p.id, { isPaused: true, speedBytesPerSec: 0 });
      ipc.publishState("downloads.state", { downloads: getCombinedDownloads() });
      return { paused: true };
    }
    return { paused: false };
  });
  ipc.handle("downloads:resume", (p) => {
    const item = activeDownloads.get(p.id);
    if (item && typeof item.resume === "function" && item.canResume()) {
      item.resume();
      const incRec = incognitoDownloads.find((d) => d.id === p.id);
      if (incRec) {
        incRec.isPaused = false;
        ipc.publishState("downloads.state", { downloads: getCombinedDownloads() });
        return { resumed: true };
      }
      store.updateDownload(p.id, { isPaused: false });
      ipc.publishState("downloads.state", { downloads: getCombinedDownloads() });
      return { resumed: true };
    }
    return { resumed: false };
  });
  const isAllowedDownloadFilePath = (candidatePath: string): boolean => {
    if (!candidatePath) return false;
    const resolved = path.resolve(candidatePath);
    try {
      const st = fs.lstatSync(resolved);
      if (!st.isFile() || st.isSymbolicLink()) return false;
    } catch {
      return false;
    }
    const cmpResolved = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    const tracked = getCombinedDownloads().some((d) => {
      if (!d.savePath) return false;
      const p = path.resolve(d.savePath);
      return (process.platform === "win32" ? p.toLowerCase() : p) === cmpResolved;
    });
    if (tracked) return true;
    const downloadsRoot = path.resolve(app.getPath("downloads"));
    const cmpRoot = process.platform === "win32" ? downloadsRoot.toLowerCase() : downloadsRoot;
    return cmpResolved.startsWith(cmpRoot + path.sep);
  };
  const DANGEROUS_DOWNLOAD_EXT_RE =
    /\.(?:exe|msi|msix|msixbundle|msp|appx|appxbundle|bat|cmd|ps1|ps1xml|ps2|psm1|psd1|vbs|vbe|vb|js|jse|ws|wsc|wsf|wsh|scr|pif|com|cpl|hta|lnk|reg|jar|jnlp|py|pyw|rb|pl|sh|dll|iso|img|vhd|vhdx|svg|mht|mhtml|appref-ms|application|chm|msc|url|scf|docm|xlsm|pptm|xll|diagcab|library-ms|search-ms|inf)(?:[. ]+|::.*)?$/i;
  ipc.handle("downloads:open-file", async (p) => {
    if (!p.savePath || !isAllowedDownloadFilePath(p.savePath)) {
      return { error: "Blocked untrusted download path" };
    }
    const resolved = path.resolve(p.savePath);
    const isFromIncognito = incognitoDownloads.some(
      (d) => d.savePath && path.resolve(d.savePath) === resolved,
    );
    const targetWorkspaceId = isFromIncognito
      ? INCOGNITO_WORKSPACE_ID
      : store.getWorkspaces().activeWorkspaceId;
    if (isStudioSupportedDocument(resolved)) {
      const safeDoc = assertSafeParentAndLeafForWrite(resolved);
      if (isSensitiveAttachmentPath(safeDoc) || isSensitiveAttachmentPath(fs.realpathSync(safeDoc))) {
        return { error: "Access to sensitive local files is blocked." };
      }
      approveReadPath(safeDoc);
      tabPool.createTab({
        url: buildStudioUrl(safeDoc),
        workspaceId: targetWorkspaceId,
        focus: true,
      });
      return { openedInStudio: true };
    }
    if (isReaderSupportedDocument(resolved)) {
      const safeDoc = assertSafeParentAndLeafForWrite(resolved);
      if (isSensitiveAttachmentPath(safeDoc) || isSensitiveAttachmentPath(fs.realpathSync(safeDoc))) {
        return { error: "Access to sensitive local files is blocked." };
      }
      approveReadPath(safeDoc);
      tabPool.createTab({
        url: buildReaderUrl(safeDoc),
        workspaceId: targetWorkspaceId,
        focus: true,
      });
      return { openedInStudio: true };
    }
    if (DANGEROUS_DOWNLOAD_EXT_RE.test(resolved)) {
      if (!mainWindow || mainWindow.isDestroyed()) {
        return { error: "Refusing to open executable download without an active confirmation window." };
      }
      const confirm = await dialog.showMessageBox(mainWindow, {
        type: "warning",
        buttons: ["Cancel", "Open Anyway"],
        defaultId: 0,
        cancelId: 0,
        title: "Executable or Script Download",
        message: `Are you sure you want to open "${path.basename(resolved)}"?`,
        detail: "This file type can run code on your computer.",
      });
      if (confirm.response !== 1) {
        return { error: "Opening executable file was cancelled." };
      }
    }
    try {
      const leafStat = fs.lstatSync(resolved);
      if (!leafStat.isFile() || leafStat.isSymbolicLink()) {
        return { error: "Blocked untrusted download symlink or non-file target." };
      }
    } catch {
      return { error: "Download file no longer exists." };
    }
    const error = await shell.openPath(resolved);
    return { error };
  });
  ipc.handle("downloads:open-folder", (p) => {
    if (p.savePath && isAllowedDownloadFilePath(p.savePath)) {
      shell.showItemInFolder(path.resolve(p.savePath));
    }
  });
  const approvedReadPaths = new Set<string>();
  const approvedSavePaths = new Set<string>();
  const normalizeApprovedPath = (rawPath: string): string => {
    const resolved = path.resolve(rawPath);
    let canonical = resolved;
    try {
      canonical = fs.realpathSync(resolved);
    } catch {
      // Allow new save target paths that do not exist yet; caller checks parent/lstat separately
    }
    return process.platform === "win32" ? canonical.toLowerCase() : canonical;
  };
  const approveReadPath = (rawPath: string): string => {
    const resolved = path.resolve(rawPath);
    approvedReadPaths.add(normalizeApprovedPath(resolved));
    return resolved;
  };
  const approveSavePath = (rawPath: string): string => {
    const resolved = path.resolve(rawPath);
    approvedSavePaths.add(normalizeApprovedPath(resolved));
    return resolved;
  };
  const isApprovedReadPath = (rawPath: string): boolean => {
    return approvedReadPaths.has(normalizeApprovedPath(rawPath));
  };
  const isApprovedSavePath = (rawPath: string): boolean => {
    return approvedSavePaths.has(normalizeApprovedPath(rawPath));
  };
  const assertSafeParentAndLeafForWrite = (rawTargetPath: string): string => {
    const targetPath = path.resolve(rawTargetPath);
    try {
      if (fs.lstatSync(targetPath).isSymbolicLink()) {
        throw new Error("Refusing to write through a symbolic link.");
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
    let dir = path.dirname(targetPath);
    while (true) {
      try {
        const st = fs.lstatSync(dir);
        if (st.isSymbolicLink()) {
          throw new Error("Refusing to write inside a symbolic link or junction directory.");
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return targetPath;
  };
  const resolveAndCheckLocalSource = (rawSource: string): string | null => {
    const trimmed = String(rawSource || "").trim();
    if (!trimmed) return null;
    if (/^https?:\/\//i.test(trimmed)) return null;
    let candidate = trimmed;
    if (/^file:\/\//i.test(trimmed)) {
      const parsed = new URL(trimmed);
      if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") {
        throw new Error("Remote file:// hosts are blocked.");
      }
      candidate = decodeURIComponent(parsed.pathname);
      if (process.platform === "win32" && /^\/[a-zA-Z]:/.test(candidate)) {
        candidate = candidate.slice(1);
      }
    }
    const resolved = assertSafeParentAndLeafForWrite(candidate);
    const canonical = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
    if (isSensitiveAttachmentPath(resolved) || isSensitiveAttachmentPath(canonical)) {
      throw new Error("Access to sensitive local files is blocked.");
    }
    if (!isApprovedReadPath(resolved)) {
      throw new Error("Local file must be opened via the file picker first.");
    }
    const stat = fs.lstatSync(resolved);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error("Local document must be a regular non-symlink file.");
    }
    return canonical;
  };
  for (const recent of docStudioStore.listRecent(16)) {
    if (recent.source && !/^https?:\/\//i.test(recent.source) && !isSensitiveAttachmentPath(recent.source)) {
      try {
        const st = fs.lstatSync(path.resolve(recent.source));
        if (st.isFile() && !st.isSymbolicLink()) approveReadPath(recent.source);
      } catch {
        // Skip deleted recent entries
      }
    }
  }
  for (const recent of fileReaderRecentStore.listRecent(20)) {
    if (recent.source && !/^https?:\/\//i.test(recent.source) && !isSensitiveAttachmentPath(recent.source)) {
      try {
        const st = fs.lstatSync(path.resolve(recent.source));
        if (st.isFile() && !st.isSymbolicLink()) approveReadPath(recent.source);
      } catch {
        // Skip deleted recent entries
      }
    }
  }
  const runtimeGoogleDriveTokens = new Map<string, string>();
  runtimeGoogleDriveTokensRef = runtimeGoogleDriveTokens;
  tabPoolSecretsRef = () => {
    const out: string[] = [];
    for (const t of tabPool.listTabs()) {
      const domSecrets = (t.agentDOM as unknown as { getSecrets?: () => string[] })?.getSecrets?.();
      if (Array.isArray(domSecrets)) out.push(...domSecrets);
    }
    return out;
  };
  sanitizeSmtcStateRef = (raw: SmtcState): SmtcState => {
    const hasIncognitoTab =
      IS_INCOGNITO_PROCESS ||
      tabPool.listTabs().some((t) => isIncognitoWorkspace(t.workspaceId));
    if (!hasIncognitoTab || raw.status === "NoSession") return raw;
    return {
      ...raw,
      title: "Private media",
      artist: "",
      album: "",
      appId: "",
      positionMs: 0,
      durationMs: 0,
    };
  };
  ipc.handle("doc-studio:pick-file", async () => {
    if (!mainWindow) return { canceled: true };
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: "Open PDF in Vizzard PDF Studio",
      properties: ["openFile"],
      filters: [
        { name: "PDF Documents", extensions: ["pdf"] },
        { name: "All Files", extensions: ["*"] },
      ],
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { canceled: true };
    }
    approveReadPath(picked.filePaths[0]);
    return { canceled: false, filePath: picked.filePaths[0] };
  });
  ipc.handle("doc-studio:load", async (p) => {
    const wsId = getEffectiveWorkspaceId();
    const isIncog = isIncognitoWorkspace(wsId);
    const wsSes = resolveSession(wsId);
    const safeLocal = resolveAndCheckLocalSource(p.source);
    const doc = await loadStudioDocument(safeLocal ?? p.source, {
      sessionFetch:
        typeof wsSes.fetch === "function"
          ? (wsSes.fetch.bind(wsSes) as unknown as typeof fetch)
          : undefined,
      vpnActive: isVpnActiveRef(),
    });
    const savedState = isIncog ? null : docStudioStore.getState(p.source);
    if (!isIncog) {
      docStudioStore.saveState({
        source: doc.source,
        fileName: doc.fileName,
        kind: doc.kind,
        lastOpenedAt: Date.now(),
        bookmarkedPages: savedState?.bookmarkedPages ?? [],
        notes: savedState?.notes ?? "",
        marks: savedState?.marks ?? [],
      });
    }
    return { doc, savedState };
  });
  ipc.handle("doc-studio:save-state", (p) => {
    const wsId = getEffectiveWorkspaceId();
    if (isIncognitoWorkspace(wsId)) {
      return {
        source: p.source,
        fileName: p.fileName,
        kind: p.kind as StudioDocKind,
        lastOpenedAt: Date.now(),
        bookmarkedPages: p.bookmarkedPages,
        notes: p.notes,
        marks: p.marks as StudioAnnotationMark[],
      };
    }
    return docStudioStore.saveState({
      source: p.source,
      fileName: p.fileName,
      kind: p.kind as StudioDocKind,
      lastOpenedAt: Date.now(),
      bookmarkedPages: p.bookmarkedPages,
      notes: p.notes,
      marks: p.marks as StudioAnnotationMark[],
    });
  });
  ipc.handle("doc-studio:list-recent", () => {
    if (isIncognitoWorkspace(getEffectiveWorkspaceId())) return [];
    return docStudioStore.listRecent(16);
  });
  ipc.handle("doc-studio:export-notes", async (p) => {
    if (!mainWindow) return { saved: false };
    const base = path.basename(p.fileName || "document", path.extname(p.fileName || ""));
    const res = await dialog.showSaveDialog(mainWindow, {
      title: "Export Document Notes & Summary",
      defaultPath: `${base}-studio-notes.md`,
      filters: [{ name: "Markdown", extensions: ["md"] }],
    });
    if (res.canceled || !res.filePath) return { saved: false };
    const targetPath = assertSafeParentAndLeafForWrite(res.filePath);
    if (isSensitiveAttachmentPath(targetPath)) {
      throw new Error("Refusing to write notes to a sensitive path.");
    }
    fs.writeFileSync(targetPath, p.markdown, "utf8");
    approveReadPath(targetPath);
    approveSavePath(targetPath);
    return { saved: true, filePath: targetPath };
  });
  ipc.handle("doc-studio:summarize-ai", async (p) => {
    const ai = store.getSettings().ai;
    const summary = await summarizeDocumentWithAi(ai, p.fileName, p.content, p.question, p.pageImages);
    return { summary };
  });
  ipc.handle("reader:pick-file", async () => {
    if (!mainWindow) return { canceled: true };
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: "Open Markdown, Document, Presentation, or Sheet",
      properties: ["openFile"],
      filters: [
        {
          name: "Markdown, Docs, Slides & Sheets",
          extensions: ["md", "markdown", "mdx", "docx", "pptx", "xlsx", "csv", "tsv", "json", "txt"],
        },
        { name: "All Files", extensions: ["*"] },
      ],
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { canceled: true };
    }
    approveReadPath(picked.filePaths[0]);
    approveSavePath(picked.filePaths[0]);
    return { canceled: false, filePath: picked.filePaths[0] };
  });
  ipc.handle("reader:load", async (p) => {
    const wsId = getEffectiveWorkspaceId();
    const isIncog = isIncognitoWorkspace(wsId);
    const wsSes = resolveSession(wsId);
    const safeLocal = resolveAndCheckLocalSource(p.source);
    const doc = await loadReaderDocument(safeLocal ?? p.source, {
      sessionFetch:
        typeof wsSes.fetch === "function"
          ? (wsSes.fetch.bind(wsSes) as unknown as typeof fetch)
          : undefined,
      vpnActive: isVpnActiveRef(),
    });
    if (!isIncog) {
      fileReaderRecentStore.touch({
        source: doc.source,
        fileName: doc.fileName,
        kind: doc.kind,
        lastOpenedAt: Date.now(),
      });
    }
    return doc;
  });
  ipc.handle("reader:list-recent", () => {
    if (isIncognitoWorkspace(getEffectiveWorkspaceId())) return [];
    return fileReaderRecentStore.listRecent(20);
  });
  ipc.handle("reader:save-markdown", (p) => {
    const targetPath = assertSafeParentAndLeafForWrite(p.filePath);
    if (!isApprovedSavePath(targetPath)) {
      throw new Error("Save target must be opened or selected via the file dialog first.");
    }
    const ext = path.extname(targetPath).toLowerCase();
    if (![".md", ".markdown", ".mdx", ".txt", ".json"].includes(ext)) {
      throw new Error("Only Markdown/text files can be saved directly.");
    }
    fs.writeFileSync(targetPath, p.content, "utf8");
    return { ok: true, filePath: targetPath };
  });

  ipc.handle("reader:get-google-token-status", () => {
    const wsId = getEffectiveWorkspaceId();
    if (isIncognitoWorkspace(wsId)) return { connected: false };
    const saved = vault.findForOrigin(wsId, "https://www.googleapis.com");
    return {
      connected: Boolean(runtimeGoogleDriveTokens.get(wsId) || saved[0]?.password),
    };
  });
  ipc.handle("reader:set-google-token", (p) => {
    const wsId = getEffectiveWorkspaceId();
    if (isIncognitoWorkspace(wsId)) {
      throw new Error("Google Drive tokens cannot be configured in Incognito workspaces.");
    }
    const token = String(p.token || "").trim();
    if (token) runtimeGoogleDriveTokens.set(wsId, token);
    else runtimeGoogleDriveTokens.delete(wsId);
    if (!token) {
      try {
        const existing = vault
          .findForOrigin(wsId, "https://www.googleapis.com")
          .filter((entry) => entry.username === "google-drive-sync");
        for (const entry of existing) {
          vault.deleteEntry(entry.id);
        }
      } catch {
        // Non-fatal if vault unavailable
      }
    }
    try {
      if (token) {
        vault.upsertEntry(wsId, "https://www.googleapis.com", "google-drive-sync", token);
      }
    } catch {
      // Runtime token remains set if OS safeStorage unavailable
    }
    return { connected: Boolean(token) };
  });
  ipc.handle("reader:save-structured", (p) => {
    const targetPath = assertSafeParentAndLeafForWrite(p.filePath);
    if (!isApprovedSavePath(targetPath)) {
      throw new Error("Save target must be opened or selected via the file dialog first.");
    }
    const ext = path.extname(targetPath).toLowerCase();
    const expectedExt =
      p.kind === "docx" ? ".docx" : p.kind === "pptx" ? ".pptx" : p.kind === "xlsx" ? ".xlsx" : ".csv";
    if (ext !== expectedExt) {
      throw new Error(`File extension "${ext}" does not match requested format "${p.kind}".`);
    }
    if (p.kind === "docx") {
      const buf = generateDocxFromBlocks({
        title: p.title,
        blocks: p.docxBlocks ?? [],
      });
      fs.writeFileSync(targetPath, buf);
    } else if (p.kind === "pptx") {
      const slides = (p.slides ?? []).map((sl) => ({
        title: sl.title,
        subtitle: sl.subtitle,
        bullets: sl.bullets ?? [],
        notes: sl.notes,
        accentHex: sl.accentHex,
        backgroundHex: sl.backgroundHex,
        ...(sl.tables?.[0]?.length
          ? { table: { headers: sl.tables[0][0] ?? [], rows: sl.tables[0].slice(1) } }
          : {}),
      }));
      const buf = generatePptxBuffer({ title: p.title || path.basename(targetPath, ".pptx"), slides });
      fs.writeFileSync(targetPath, buf);
    } else if (p.kind === "xlsx") {
      const buf = generateXlsxBuffer({
        sheets: (p.sheets ?? []).map((s) => ({
          name: s.name,
          rows: s.rows.map((row, rIdx) =>
            row.map((cell, cIdx) => {
              const colLet = (() => {
                let n = cIdx + 1;
                let col = "";
                while (n > 0) {
                  col = String.fromCharCode(65 + ((n - 1) % 26)) + col;
                  n = Math.floor((n - 1) / 26);
                }
                return col;
              })();
              const f = s.formulas?.[`${colLet}${rIdx + 1}`];
              return f ?? cell;
            }),
          ),
        })),
      });
      fs.writeFileSync(targetPath, buf);
    } else {
      const firstRows = p.sheets?.[0]?.rows ?? [];
      const csvText = firstRows
        .map((row) =>
          row
            .map((cell) => {
              const raw = String(cell ?? "");
              const s = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
              return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
            })
            .join(","),
        )
        .join("\n");
      fs.writeFileSync(targetPath, csvText, "utf8");
    }
    return { ok: true, filePath: targetPath };
  });
  ipc.handle("reader:export-google", async (p) => {
    const wsId = getEffectiveWorkspaceId();
    const isIncog = isIncognitoWorkspace(wsId);
    const saved = isIncog ? [] : vault.findForOrigin(wsId, "https://www.googleapis.com");
    // Never accept an arbitrary caller-supplied oauthToken override from the renderer.
    const oauthToken = isIncog
      ? ""
      : (runtimeGoogleDriveTokens.get(wsId) || saved[0]?.password || "").trim();
    const baseName = path.basename(
      p.fileName || p.filePath || "Vizzard Export",
      path.extname(p.fileName || p.filePath || ""),
    );

    if (oauthToken) {
      let bytes: Buffer;
      let sourceMimeType = "text/plain";
      if (p.filePath) {
        const resolvedExport = assertSafeParentAndLeafForWrite(p.filePath);
        const canonicalExport = fs.existsSync(resolvedExport) ? fs.realpathSync(resolvedExport) : resolvedExport;
        if (isSensitiveAttachmentPath(resolvedExport) || isSensitiveAttachmentPath(canonicalExport)) {
          throw new Error("Refusing to export sensitive local files.");
        }
        if (!isApprovedSavePath(resolvedExport)) {
          throw new Error("Export file must be opened or created in Reader first.");
        }
        const stat = fs.lstatSync(resolvedExport);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          throw new Error("Export source must be a regular non-symlink file.");
        }
        bytes = fs.readFileSync(canonicalExport);
        const ext = path.extname(resolvedExport).toLowerCase();
        if (ext === ".xlsx") sourceMimeType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
        else if (ext === ".docx") sourceMimeType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
        else if (ext === ".pptx") sourceMimeType = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
        else if (ext === ".csv") sourceMimeType = "text/csv";
        else sourceMimeType = "text/markdown";
      } else if (p.target === "sheets") {
        bytes = generateXlsxBuffer({
          sheets: (p.sheets ?? [{ name: "Sheet1", rows: [[p.textContent ?? ""]] }]).map((s) => ({
            name: s.name,
            rows: s.rows,
          })),
        });
        sourceMimeType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
      } else if (p.target === "slides") {
        bytes = generatePptxBuffer({
          title: baseName,
          slides: p.slides ?? [{ title: baseName, bullets: [] }],
        });
        sourceMimeType = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
      } else {
        bytes = generateDocxBuffer({
          title: baseName,
          markdownBody: p.textContent || "",
        });
        sourceMimeType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
      }

      const uploaded = await uploadToGoogleDriveWorkspace({
        oauthToken,
        target: p.target,
        name: baseName,
        sourceMimeType,
        bytes,
      });
      tabPool.createTab({ url: uploaded.launchUrl, workspaceId: wsId, focus: true });
      return uploaded;
    }

    const handoff = buildClipboardHandoffForGoogle({
      target: p.target,
      fileName: p.fileName || baseName,
      textContent: p.textContent,
      docxBlocks: p.docxBlocks,
      slides: p.slides,
      sheets: p.sheets,
    });
    if (handoff.clipboardHtml || handoff.clipboardText) {
      const electronClip = clipboard as unknown as {
        write?: (data: { html?: string; text?: string }) => void;
        writeText: (text: string) => void;
      };
      if (typeof electronClip.write === "function") {
        electronClip.write({
          ...(handoff.clipboardHtml ? { html: handoff.clipboardHtml } : {}),
          ...(handoff.clipboardText ? { text: handoff.clipboardText } : {}),
        });
      } else if (handoff.clipboardText) {
        electronClip.writeText(handoff.clipboardText);
      }
    }
    tabPool.createTab({ url: handoff.launchUrl, workspaceId: wsId, focus: true });
    return handoff;
  });
  ipc.handle("reader:create-file", (p) => {
    const defaultExt =
      p.kind === "docx"
        ? ".docx"
        : p.kind === "pptx"
          ? ".pptx"
          : p.kind === "xlsx"
            ? ".xlsx"
            : p.kind === "csv"
              ? ".csv"
              : ".md";
    const targetPath = assertSafeParentAndLeafForWrite(
      resolveSafeOutputFilePath({
        fileName: p.fileName,
        defaultExt,
      }),
    );
    if (isSensitiveAttachmentPath(targetPath)) {
      throw new Error("Refusing to create file at a sensitive path.");
    }
    const title = (p.title || path.basename(targetPath, path.extname(targetPath))).trim();
    const rawBody = p.content ?? "";

    if (p.kind === "docx") {
      const buf = generateDocxBuffer({
        title,
        markdownBody: rawBody || `## Overview\n\nWrite content for ${title} here.`,
      });
      fs.writeFileSync(targetPath, buf);
    } else if (p.kind === "pptx") {
      const lines = rawBody
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const buf = generatePptxBuffer({
        title,
        slides: [
          {
            title,
            subtitle: "Created in Vizzard",
            bullets: lines.length > 0 ? lines : ["Key point 1", "Key point 2", "Next steps"],
            notes: "Opening summary slide.",
          },
        ],
      });
      fs.writeFileSync(targetPath, buf);
    } else if (p.kind === "xlsx") {
      const sheets =
        Array.isArray(p.sheets) && p.sheets.length > 0
          ? p.sheets
          : [
              {
                name: "Sheet1",
                rows: [
                  ["Item", "Category", "Value", "Notes"],
                  ["Sample Row", "General", 100, "Edit or ask AI to populate"],
                  ["Total", "", "=SUM(C2:C2)", "Auto formula"],
                ],
              },
            ];
      const buf = generateXlsxBuffer({ sheets });
      fs.writeFileSync(targetPath, buf);
    } else if (p.kind === "csv") {
      const text = rawBody.trim() || "Item,Category,Value,Notes\nSample Row,General,100,Ready\n";
      fs.writeFileSync(targetPath, text, "utf8");
    } else {
      const text = rawBody.trim() || `# ${title}\n\nCreated in Vizzard Reader.\n\n| Column | Value |\n| --- | --- |\n| Status | Ready |\n`;
      fs.writeFileSync(targetPath, text, "utf8");
    }

    const previewUrl = buildReaderUrl(targetPath);
    approveReadPath(targetPath);
    approveSavePath(targetPath);
    fileReaderRecentStore.touch({
      source: targetPath,
      fileName: path.basename(targetPath),
      kind:
        p.kind === "docx"
          ? "docx"
          : p.kind === "pptx"
            ? "pptx"
            : p.kind === "xlsx" || p.kind === "csv"
              ? "sheet"
              : "markdown",
      lastOpenedAt: Date.now(),
    });
    return {
      ok: true,
      filePath: targetPath,
      previewUrl,
    };
  });
  ipc.handle("adblock:toggle", (p) => {
    const next = typeof p.enabled === "boolean" ? p.enabled : !adblock.isEnabled();
    adblock.setEnabled(next);
    store.updateSettings({ adblockEnabled: next });
    ipc.publishState("settings.state", store.getSettings());
    publishTabsAndAdblock();
    const active = tabPool.getActiveTab();
    return adblock.getStats(active?.view?.webContents?.id ?? null, active?.currentUrl ?? "");
  });
  ipc.handle("adblock:toggle-site", (p) => {
    const activeWsId = store.getWorkspaces().activeWorkspaceId;
    const current = adblock.getStats(null, p.url).isActiveTabExcepted;
    const nextExcepted = typeof p.blocked === "boolean" ? !p.blocked : !current;
    const updatedSites = adblock.setSiteExcepted(p.url, nextExcepted);
    if (updatedSites) {
      store.updateSettings({ adBlockExceptedSites: updatedSites }, activeWsId);
      ipc.publishState("settings.state", store.getSettings(activeWsId));
      publishTabsAndAdblock();
      tabPool.getActiveTab()?.reload();
    }
    const active = tabPool.getActiveTab();
    return adblock.getStats(active?.view?.webContents?.id ?? null, active?.currentUrl ?? "");
  });
  ipc.handle("adblock:allow-host", (p) => {
    const activeWsId = store.getWorkspaces().activeWorkspaceId;
    const nextHosts = adblock.toggleAllowedHost(p.host, p.allow !== false);
    store.updateSettings({ adblockAllowedHosts: nextHosts }, activeWsId);
    ipc.publishState("settings.state", store.getSettings(activeWsId));
    publishTabsAndAdblock();
    if (p.allow !== false) {
      tabPool.getActiveTab()?.reload();
    }
    return { allowedHosts: nextHosts };
  });
  ipc.handle("adblock:clear-logs", () => {
    const active = tabPool.getActiveTab();
    adblock.clearTabLogs(active?.view?.webContents?.id ?? null);
    publishTabsAndAdblock();
    return { ok: true };
  });
  ipc.handle("adblock:update-lists", async () => {
    const res = await adblock.updateLists();
    publishTabsAndAdblock();
    return res;
  });
  ipc.handle("network:apply-workspace", async (p) => {
    const activeWsId = getEffectiveWorkspaceId();
    const cur = store.getSettings(activeWsId).networkConfig;
    const merged = { ...cur, ...p.config };
    if (
      (merged.proxyMode === "manual" || merged.vpnMode === "off") &&
      vpnManager.getWorkspaceStatus(activeWsId).backend !== "off"
    ) {
      await vpnManager.disconnectWorkspace(activeWsId);
    }
    const updated = store.updateSettings({ networkConfig: merged }, activeWsId);
    const activeSes = resolveSession(activeWsId);
    const activePort = vpnManager.getWorkspaceStatus(activeWsId).localSocksPort;
    await applyWorkspaceProxy(activeSes, merged, activePort);
    applyGlobalDohConfig(merged, vpnManager.hasAnyActiveTunnel());
    tabPool.applyWebRtcPolicyForWorkspace(activeWsId, shouldUseStrictWebRtc(activeWsId, merged));
    ipc.publishState("settings.state", updated);
    ipc.publishState("vpn.state", vpnManager.getStateSnapshot());
    return { ok: true, settings: sanitizeSettingsForClient(updated) };
  });
  ipc.handle("vpn:connect", async (p) => {
    const wsId = getEffectiveWorkspaceId();
    return await vpnManager.connectWorkspace(wsId, p);
  });
  ipc.handle("vpn:disconnect", async () => {
    const wsId = getEffectiveWorkspaceId();
    return await vpnManager.disconnectWorkspace(wsId);
  });
  ipc.handle("vpn:new-identity", async () => {
    const wsId = getEffectiveWorkspaceId();
    return await vpnManager.rotateIdentity(wsId);
  });
  ipc.handle("vpn:import-wireguard", async (p) => {
    let raw = p.rawConfig?.trim() || "";
    let name = p.name?.trim() || "";
    if (!raw && mainWindow && !mainWindow.isDestroyed()) {
      const picked = await dialog.showOpenDialog(mainWindow, {
        title: "Import WireGuard Configuration (.conf)",
        filters: [{ name: "WireGuard Config", extensions: ["conf", "txt"] }],
        properties: ["openFile"],
      });
      if (picked.canceled || picked.filePaths.length === 0) {
        return { imported: false };
      }
      raw = fs.readFileSync(picked.filePaths[0], "utf8");
      if (!name) {
        name = path.basename(picked.filePaths[0], path.extname(picked.filePaths[0]));
      }
    }
    const saved = vpnManager.importWireGuardProfile(raw, name);
    return { imported: true, ...saved };
  });
  ipc.handle("vpn:delete-profile", (p) => {
    return { deleted: vpnManager.deleteProfile(p.profileId) };
  });
  ipc.handle("vpn:register-warp", async () => {
    const profile = await vpnManager.registerWarp();
    return { ok: true, profile };
  });
  ipc.handle("vpn:check-leaks", async () => {
    const wsId = getEffectiveWorkspaceId();
    return await vpnManager.checkWorkspaceLeaks(wsId);
  });
  ipc.handle("vpn:set-incognito-tor", (p) => {
    const updated = store.updateSettings({ autoTorInIncognito: Boolean(p.enabled) });
    ipc.publishState("settings.state", updated);
    ipc.publishState("vpn.state", vpnManager.getStateSnapshot());
    return { ok: true, autoTorInIncognito: Boolean(updated.autoTorInIncognito) };
  });
  ipc.handle("vpn:set-privacy-options", (p) => {
    const patch: Partial<import("../../shared/types").BrowserSettings> = {};
    if (typeof p.antiFingerprint === "boolean") patch.antiFingerprint = p.antiFingerprint;
    if (typeof p.httpsOnlyMode === "boolean") patch.httpsOnlyMode = p.httpsOnlyMode;
    if (typeof p.autoOnionRedirect === "boolean") patch.autoOnionRedirect = p.autoOnionRedirect;
    const updated = store.updateSettings(patch);
    ipc.publishState("settings.state", updated);
    ipc.publishState("vpn.state", vpnManager.getStateSnapshot());
    return { ok: true, settings: sanitizeSettingsForClient(updated) };
  });
  ipc.handle("tabs:allow-http-once", (p) => {
    const allowed = tabPool.allowHttpOnce(p.tabId, p.url);
    return { ok: allowed };
  });
  ipc.handle("tabs:open-onion-location", async (p) => {
    const tab = tabPool.getTab(p.tabId);
    const snap = tab?.getSnapshot();
    const onionUrl = snap?.onionLocationUrl;
    if (!tab || !onionUrl) return { ok: false };
    const wsId = tab.workspaceId;
    const st = vpnManager.getWorkspaceStatus(wsId);
    if (st.backend !== "tor" || st.phase !== "connected") {
      await vpnManager.connectWorkspace(wsId, {
        mode: "tor",
        exitCountry: store.getSettings(wsId).networkConfig?.vpnExitCountry,
        killSwitch: store.getSettings(wsId).networkConfig?.vpnKillSwitch ?? true,
        webrtcStrict: store.getSettings(wsId).networkConfig?.vpnWebRtcStrict ?? true,
        torBridgeMode: store.getSettings(wsId).networkConfig?.torBridgeMode ?? "none",
      });
    }
    tabPool.navigateTab(tab.id, onionUrl);
    return { ok: true, onionUrl };
  });
  ipc.handle("extensions:load-unpacked", async () => {
    if (!mainWindow) return { loaded: false };
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: "Select Unpacked Chrome Extension Directory",
      properties: ["openDirectory"],
    });
    if (picked.canceled || picked.filePaths.length === 0) return { loaded: false };
    try {
      const ext = await installExtensionFromDirectory(picked.filePaths[0]);
      return { loaded: true, id: ext.id, name: ext.name };
    } catch (err) {
      return { loaded: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipc.handle("extensions:install-crx", async () => {
    if (!mainWindow) return { loaded: false };
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: "Select Chrome Extension Package (.crx or .zip)",
      filters: [{ name: "Chrome Extensions", extensions: ["crx", "zip"] }],
      properties: ["openFile"],
    });
    if (picked.canceled || picked.filePaths.length === 0) return { loaded: false };
    try {
      const buf = fs.readFileSync(picked.filePaths[0]);
      const zipBuf = parseCrxBufferToZip(buf);
      const slug = path
        .basename(picked.filePaths[0], path.extname(picked.filePaths[0]))
        .replace(/[^a-zA-Z0-9_-]+/g, "-")
        .slice(0, 32);
      const extDir = path.join(dataDir, "extensions", `${slug}-${Date.now()}`);
      extractZipBuffer(zipBuf, extDir);
      const ext = await installExtensionFromDirectory(extDir);
      return { loaded: true, id: ext.id, name: ext.name };
    } catch (err) {
      return { loaded: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipc.handle("extensions:install-webstore", async (p) => {
    const extId = extractExtensionIdFromInput(p.urlOrId);
    if (!extId) {
      return { loaded: false, error: "Invalid Chrome Web Store URL or 32-character extension ID." };
    }
    try {
      const crxBuf = await downloadWebStoreCrx(extId);
      const zipBuf = parseCrxBufferToZip(crxBuf, extId);
      const extDir = path.join(dataDir, "extensions", extId);
      fs.rmSync(extDir, { recursive: true, force: true });
      extractZipBuffer(zipBuf, extDir);
      const ext = await installExtensionFromDirectory(extDir);
      return { loaded: true, id: ext.id, name: ext.name };
    } catch (err) {
      return { loaded: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipc.handle("extensions:remove", (p) => {
    if (extensionPopup.activeExtensionId === p.extensionId) {
      extensionPopup.hide();
    }
    removeExtensionEverywhere(p.extensionId);
    return { removed: true };
  });
  ipc.handle("extensions:toggle-pin", (p) => {
    const pinned = store.togglePinnedExtension(p.extensionId);
    publishExtensions();
    return { pinned };
  });
  ipc.handle("extensions:open-popup", async (p) => {
    const all = getSessionExtensions(ses);
    const ext = all.find((e) => e.id === p.extensionId);
    if (!ext) return { open: false };
    const meta = readExtensionManifestMetadata(ext.path);
    if (!meta.popupPath) return { open: false, reason: "no-popup" };
    const activeWsId = store.getWorkspaces().activeWorkspaceId;
    const targetSes = resolveSession(activeWsId);
    await ensureExtensionOnSession(targetSes, ext.path).catch(() => {});
    const open = await extensionPopup.toggle(ext.id, meta.popupPath, targetSes, p.anchorRect);
    return { open };
  });
  ipc.handle("extensions:close-popup", () => {
    extensionPopup.hide();
    return { ok: true };
  });
  ipc.handle("apps:install-active", (p) => {
    const active = tabPool.getActiveTab();
    if (!active || active.isInternalPage()) return { ok: false };
    const snap = active.getSnapshot();
    const wsId = p.workspaceId || snap.workspaceId;
    try {
      const parsed = new URL(snap.url);
      const appRec = store.installWebApp({
        name: p.name?.trim() || snap.pwaCandidate?.name || snap.title || parsed.hostname,
        startUrl: snap.pwaCandidate?.startUrl || snap.url,
        scopeOrigin: snap.pwaCandidate?.scopeOrigin || parsed.origin,
        iconUrl: snap.pwaCandidate?.iconUrl || snap.faviconUrl,
        themeColor: snap.pwaCandidate?.themeColor,
        workspaceId: wsId,
      });
      publishAppsState();
      pwaManager.launch(appRec);
      return { ok: true, app: appRec };
    } catch {
      return { ok: false };
    }
  });
  ipc.handle("apps:install-url", (p) => {
    const cleanUrl = p.url.trim().startsWith("http") ? p.url.trim() : `https://${p.url.trim()}`;
    const wsId = p.workspaceId || store.getWorkspaces().activeWorkspaceId;
    try {
      const parsed = new URL(cleanUrl);
      const appRec = store.installWebApp({
        name: p.name?.trim() || parsed.hostname.replace(/^www\./, ""),
        startUrl: parsed.toString(),
        scopeOrigin: parsed.origin,
        workspaceId: wsId,
      });
      publishAppsState();
      return { ok: true, app: appRec };
    } catch {
      return { ok: false };
    }
  });
  ipc.handle("apps:launch", (p) => {
    const target = store.getInstalledApps().find((a) => a.id === p.appId);
    if (!target) return { ok: false };
    pwaManager.launch(target);
    return { ok: true };
  });
  ipc.handle("apps:remove", (p) => {
    store.removeInstalledApp(p.appId);
    publishAppsState();
    return { ok: true };
  });
  const syncCliPrewarm = () => {
    const aiCfg = store.getSettings().ai;
    if (isCliAgentProvider(aiCfg.provider) && resolveCliPreset(aiCfg.provider).supportsPersistentStreamJson) {
      const preset = resolveCliPreset(aiCfg.provider);
      prewarmPersistentCliSession({
        agentProvider: aiCfg.provider,
        executablePath: aiCfg.cliExecutablePath || aiCfg.claudeExecutablePath,
        model: aiCfg.model?.trim() || preset.defaultModel,
        effort: aiCfg.effort,
        apiKey: aiCfg.apiKey,
        streamEvents: true,
      });
    } else {
      disposeStandbyCliSession();
    }
  };
  const startupPrewarmTimer = setTimeout(() => syncCliPrewarm(), 1_500);
  startupPrewarmTimer.unref?.();

  ipc.handle("settings:update", (p) => {
    const activeWsId = store.getWorkspaces().activeWorkspaceId;
    const prev = store.getSettings(activeWsId);
    const safePatch = buildSafeSettingsPatch(prev, p, { isDaemon: false });
    const updated = store.updateSettings(safePatch, activeWsId);
    if (safePatch.ai !== undefined) {
      syncCliPrewarm();
    }
    if (typeof safePatch.adblockEnabled === "boolean") {
      adblock.setEnabled(safePatch.adblockEnabled);
    }
    if (typeof safePatch.activityMemoryEnabled === "boolean") {
      appRuntime.activityMemory?.setEnabled(safePatch.activityMemoryEnabled);
    }
    if (
      mainWindow &&
      !mainWindow.isDestroyed() &&
      (safePatch.theme !== undefined ||
        safePatch.accentPreset !== undefined ||
        safePatch.customAccentHex !== undefined)
    ) {
      const nextTokens = computeVizzardThemeTokens({
        theme: updated.theme,
        accentPreset: updated.accentPreset,
        customAccentHex: updated.customAccentHex,
        isIncognito: IS_INCOGNITO_PROCESS,
      });
      try {
        mainWindow.setBackgroundColor(nextTokens.chromeHex);
      } catch {
        // Ignore if native window is tearing down
      }
    }
    if (safePatch.mobileEmulation !== undefined) {
      tabPool.applyMobileEmulationToWorkspace(activeWsId);
      // Reload the active tab so new viewport/touch settings take effect immediately
      const activeTab = tabPool.getActiveTab();
      if (activeTab && !activeTab.isInternalPage()) {
        activeTab.reload();
      }
    }
    const clientSettings = sanitizeSettingsForClient(updated);
    ipc.publishState("settings.state", clientSettings);
    return clientSettings;
  });

  ipc.handle("update:check", () => appUpdater.checkForUpdates(true));
  ipc.handle("update:download-and-install", () => appUpdater.downloadAndInstall());
  ipc.handle("update:dismiss", (p) => appUpdater.dismissVersion(p.version));
  ipc.handle("update:open-release", async () => {
    const st = appUpdater.getState();
    if (st.releaseUrl) {
      try {
        const parsed = new URL(st.releaseUrl);
        if (parsed.protocol === "https:" && parsed.hostname.toLowerCase() === "github.com") {
          await shell.openExternal(parsed.toString());
        }
      } catch {
        // Ignore invalid URL
      }
    }
    return { ok: true };
  });

  ipc.handle("browsetime:reset", () => {
    store.resetBrowseTime();
    publishBrowseTime();
    return { ok: true };
  });

  ipc.handle("chat:send", (p) => {
    const slash = parseLeadingSlashCommand(p.prompt || "");
    if (slash) {
      onboardingChecklist.syncSignals({
        hasRunSkill: true,
        ...(slash.command === "compare" || slash.command === "subagents"
          ? { hasUsedParallelResearch: true }
          : {}),
      });
    }
    const admitted = appRuntime.workAdmission.run(
      () => aiLoop.sendUserMessage(p.prompt, p.tabId, { attachments: p.attachments }),
      { lane: "interactive" },
    );
    return { started: Boolean(admitted) };
  });
  ipc.handle("chat:pick-attachments", async (p) => {
    const properties: Array<"openFile" | "openDirectory" | "multiSelections"> =
      p.mode === "folder"
        ? ["openDirectory", "multiSelections"]
        : ["openFile", "multiSelections"];
    const filters =
      p.mode === "zip"
        ? [{ name: "ZIP Archives", extensions: ["zip"] }]
        : undefined;
    const dialogOpts: Electron.OpenDialogOptions = {
      title:
        p.mode === "folder"
          ? "Attach Folders to Chat"
          : p.mode === "zip"
            ? "Attach ZIP Archives to Chat"
            : "Attach Files or Images to Chat",
      properties,
      ...(filters ? { filters } : {}),
    };
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, dialogOpts)
      : await dialog.showOpenDialog(dialogOpts);
    if (result.canceled || !result.filePaths.length) {
      return [];
    }
    for (const fp of result.filePaths) approveReadPath(fp);
    return await ingestAttachmentPathsAsync(result.filePaths);
  });
  ipc.handle("chat:ingest-paths", async (p) => {
    const rawPaths = Array.isArray(p.paths) ? p.paths.slice(0, 12) : [];
    const approved: string[] = [];
    for (const raw of rawPaths) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      let resolved: string;
      let canonical: string;
      try {
        resolved = assertSafeParentAndLeafForWrite(raw.trim());
        canonical = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
      } catch {
        continue;
      }
      if (isSensitiveAttachmentPath(resolved) || isSensitiveAttachmentPath(canonical)) continue;
      if (isApprovedReadPath(resolved)) {
        approved.push(canonical);
        continue;
      }
      if (!mainWindow || mainWindow.isDestroyed()) continue;
      const confirm = await dialog.showMessageBox(mainWindow, {
        type: "warning",
        buttons: ["Cancel", "Attach File"],
        defaultId: 0,
        cancelId: 0,
        title: "Confirm Local File Attachment",
        message: "Attach this local file to AI chat?",
        detail: canonical,
      });
      if (confirm.response === 1) {
        approveReadPath(canonical);
        approved.push(canonical);
      }
    }
    return await ingestAttachmentPathsAsync(approved);
  });
  ipc.handle("chat:steer", (p) => {
    aiLoop.steer(p.instruction);
  });
  ipc.handle("chat:stop", () => {
    aiLoop.stop();
  });
  ipc.handle("chat:stop-subagent", (p) => {
    aiLoop.stopSubagent?.(p.subagentId);
  });
  ipc.handle("chat:continue-decision", (p) => {
    aiLoop.resolveContinuePrompt?.(p.promptId, p.continueRunning);
  });
  ipc.handle("chat:clear", () => {
    aiLoop.clearSession();
  });
  ipc.handle("chat:new", (p) => {
    const state = aiLoop.newChat ? aiLoop.newChat() : (aiLoop.clearSession(), aiLoop.getState());
    syncCliPrewarm();
    if (p && (p as { openWindow?: boolean }).openWindow) {
      const wsId = (p as { workspaceId?: string }).workspaceId || getEffectiveWorkspaceId();
      const existingChat = tabPool
        .listTabs()
        .find((t) => {
          const snap = t.getSnapshot();
          return snap.workspaceId === wsId && snap.url.startsWith("vizzard://chat");
        });
      if (existingChat) {
        tabPool.focusTab(existingChat.id);
      } else {
        tabPool.createTab({ url: "vizzard://chat", workspaceId: wsId, focus: true });
      }
    }
    return { sessionId: state.sessionId };
  });
  ipc.handle("chat:select", (p) => {
    const ok = aiLoop.selectChat ? aiLoop.selectChat(p.sessionId) : false;
    if (ok && p.openWindow) {
      const wsId = p.workspaceId || getEffectiveWorkspaceId();
      const existingChat = tabPool
        .listTabs()
        .find((t) => {
          const snap = t.getSnapshot();
          return snap.workspaceId === wsId && snap.url.startsWith("vizzard://chat");
        });
      if (existingChat) {
        tabPool.focusTab(existingChat.id);
      } else {
        tabPool.createTab({ url: "vizzard://chat", workspaceId: wsId, focus: true });
      }
    }
    return { ok };
  });
  ipc.handle("chat:delete", (p) => {
    aiLoop.deleteChat?.(p.sessionId);
    return { ok: true };
  });
  ipc.handle("skills:list", (p) => {
    return aiLoop.listAgentSkills?.(p && "domain" in p ? p.domain : undefined) ?? [];
  });
  ipc.handle("skills:save", (p) => {
    return aiLoop.saveAgentSkill?.(p) ?? null;
  });
  ipc.handle("skills:delete", (p) => {
    return { ok: aiLoop.deleteAgentSkill?.(p.idOrSlug) ?? false };
  });
  ipc.handle("companion:set-active", (p) => {
    tabPool.setCompanionVariant(p.variant);
    return { ok: true };
  });
  ipc.handle("companion:set-frames", (p) => {
    tabPool.setCompanionFrames(p.variant, p.frames);
    return { ok: true };
  });
  ipc.handle("speech:status", async () => {
    return await speechProvider.getStatus();
  });
  ipc.handle("speech:transcribe", async (p) => {
    const startedAt = Date.now();
    const rawB64 = String(p.audioBase64 || "").trim();
    if (!rawB64) {
      throw new Error("Empty audio payload.");
    }
    const bytes = Buffer.from(rawB64, "base64");
    const text = await speechProvider.transcribe(
      { bytes, mimeType: p.mimeType || "audio/wav", name: p.fileName || "speech.wav" },
      p.mimeType || "audio/wav",
    );
    return {
      text,
      engine: speechProvider.getLastEngines().sttEngine,
      durationMs: Date.now() - startedAt,
    };
  });
  ipc.handle("speech:synthesize", async (p) => {
    const voiceCfg = store.getSettings().voice;
    const out = await speechProvider.synthesize(p.text, {
      voice: p.voice ?? voiceCfg?.voice ?? "auto",
      rate: p.rate ?? voiceCfg?.rate ?? 1.0,
    });
    return {
      audioBase64: out.bytes.toString("base64"),
      mimeType: out.mimeType,
      engine: out.engine ?? speechProvider.getLastEngines().ttsEngine,
    };
  });
  tabPool.setOverlayCallbacks({
    onTakeOver: (tabId) => {
      void (async () => {
        const tab = tabPool.getTab(tabId);
        if (!tab) return;
        const answered = await userRequests.answerForTab(tabId, "take-over");
        if (tab.pageControl.kind === "user") return;
        if (answered === false && tab.pageControl.kind === "available") return;
        await tab.pauseDriveForUserTakeover();
      })();
    },
    onHandBack: (tabId) => {
      void (async () => {
        const answered = await userRequests.answerForTab(tabId, "return");
        if (answered !== undefined) return;
        const tab = tabPool.getTab(tabId);
        if (!tab) return;
        const pc = tab.pageControl;
        if (pc.kind !== "user" && pc.kind !== "paused" && pc.kind !== "sign-in") return;
        const reqId = "requestId" in pc ? pc.requestId : undefined;
        await tab.resumeDriveAfterUserTakeover(reqId);
      })();
    },
    onStop: () => {
      aiLoop.stop();
    },
  });
  ipc.handle("userRequests:answer", (p) =>
    userRequests.answerWithResult(p.requestId, p.answer),
  );
  ipc.handle("handoff:start", (p) =>
    userRequests.startHandoffStream(p.requestId, p.viewId),
  );
  ipc.handle("handoff:stop", (p) =>
    userRequests.stopHandoffStream(p.requestId, p.viewId),
  );
  ipc.handle("handoff:frame-ack", (p) =>
    userRequests.ackHandoffFrame(p.requestId, p.viewId),
  );
  ipc.handle("handoff:input", (p) =>
    userRequests.sendHandoffInput(p.requestId, p.inputs),
  );
  ipc.handle("handoff:navigate", (p) =>
    userRequests.navigateHandoff(p.requestId, p.action),
  );
  ipc.handle("handoff:save-login", (p) => {
    const rec = userRequests.consumeSavableLogin(p.requestId);
    if (!rec) {
      throw new Error("This login expired after 10 minutes or was already saved. Sign in again to save it.");
    }
    let hostLabel = rec.origin;
    try {
      hostLabel = new URL(rec.origin).hostname;
    } catch {
      // Fallback
    }
    vault.upsertEntry(rec.workspaceId, rec.origin, rec.username || hostLabel, rec.password);
    publishVaultState();
    return { ok: true };
  });

  ipc.handle("window:minimize", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (minimizeFromFullscreenTimer) {
      clearTimeout(minimizeFromFullscreenTimer);
      minimizeFromFullscreenTimer = null;
    }
    if (mainWindow.isFullScreen() || isHtmlFullscreen) {
      wasFullscreenBeforeMinimize = true;
      isHtmlFullscreen = false;
      const wc = tabPool?.getActiveTab()?.view?.webContents;
      if (wc && !wc.isDestroyed()) {
        void wc
          .executeJavaScript("if (document.fullscreenElement) document.exitFullscreen().catch(()=>{})", true)
          .catch(() => {});
      }
      if (mainWindow.isFullScreen()) {
        mainWindow.setFullScreen(false);
      }
      minimizeFromFullscreenTimer = setTimeout(() => {
        minimizeFromFullscreenTimer = null;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.minimize();
        }
      }, 65);
      return;
    }
    mainWindow.minimize();
  });
  ipc.handle("window:maximize-toggle", () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    publishWindowState();
  });
  ipc.handle("window:toggle-fullscreen", () => {
    if (!mainWindow) return;
    const next = !mainWindow.isFullScreen();
    mainWindow.setFullScreen(next);
    syncWindowAfterTransition(!next);
  });
  ipc.handle("window:set-fullscreen", (p) => {
    if (!mainWindow) return;
    const next = Boolean(p.fullscreen);
    mainWindow.setFullScreen(next);
    syncWindowAfterTransition(!next);
  });
  ipc.handle("window:close", () => mainWindow?.close());

  // ── SMTC IPC handlers ───────────────────────────────────────────────────
  ipc.handle("smtc:play-pause", () => { smtc.sendPlayPause(); return { ok: true }; });
  ipc.handle("smtc:next", () => { smtc.sendNext(); return { ok: true }; });
  ipc.handle("smtc:prev", () => { smtc.sendPrev(); return { ok: true }; });
  ipc.handle("smtc:stop", () => { smtc.sendStop(); return { ok: true }; });

  // ── YouTube Music persistent panel ──────────────────────────────────────
  const getYtMusicBounds = () => {
    if (!mainWindow) return { x: 0, y: 36, width: 400, height: 800 };
    const { width, height } = mainWindow.getContentBounds();
    const panelWidth = Math.min(400, Math.max(320, Math.floor(width * 0.32)));
    return { x: width - panelWidth, y: 36, width: panelWidth, height: Math.max(200, height - 36) };
  };

  let ytMusicIdleTimer: ReturnType<typeof setTimeout> | null = null;
  const clearYtMusicIdleTimer = () => {
    if (ytMusicIdleTimer) {
      clearTimeout(ytMusicIdleTimer);
      ytMusicIdleTimer = null;
    }
  };
  const closeYtMusicView = () => {
    clearYtMusicIdleTimer();
    if (!ytMusicView) return;
    try {
      mainWindow?.contentView.removeChildView(ytMusicView);
      if (!ytMusicView.webContents.isDestroyed()) {
        ytMusicView.webContents.close();
      }
    } catch {
      // Ignore teardown errors
    }
    ytMusicView = null;
    ytMusicSessionRef = null;
  };

  const ensureYtMusicView = () => {
    clearYtMusicIdleTimer();
    const activeWsId = IS_INCOGNITO_PROCESS ? INCOGNITO_WORKSPACE_ID : getEffectiveWorkspaceId();
    const ytSession = resolveSession(activeWsId);
    if (ytMusicView && ytMusicSessionRef === ytSession) return;
    if (ytMusicView) {
      closeYtMusicView();
    }
    ytMusicSessionRef = ytSession;
    ytMusicView = new WebContentsView({
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: true,
        session: ytSession,
      },
    });
    ytMusicView.webContents.setWindowOpenHandler(({ url: nextUrl }) => {
      try {
        const isBlank = !nextUrl || /^about:blank([#?].*)?$/i.test(nextUrl.trim());
        if (isBlank || isGoogleAuthSignInUrl(nextUrl) || isGoogleIdentityOrAuthUrl(nextUrl)) {
          return {
            action: "allow",
            overrideBrowserWindowOptions: buildPopupBrowserWindowOptions({
              width: 540,
              height: 720,
              session: ytSession,
            }),
          };
        }
        const parsed = new URL(nextUrl);
        if (parsed.protocol === "https:" && parsed.hostname.endsWith(".youtube.com")) {
          return {
            action: "allow",
            overrideBrowserWindowOptions: buildPopupBrowserWindowOptions({
              width: 940,
              height: 680,
              session: ytSession,
            }),
          };
        }
      } catch {
        // Deny malformed
      }
      return { action: "deny" };
    });
    ytMusicView.webContents.on("did-create-window", (childWindow, details) => {
      const popupUrl = details?.url || "";
      const cleanChromeUa = normalizeUserAgentHeader(
        ytMusicView && !ytMusicView.webContents.isDestroyed()
          ? ytMusicView.webContents.getUserAgent()
          : getNativeElectronUserAgent(),
      );
      attachPopupWindowHandlers(childWindow, {
        initialUrl: popupUrl,
        userAgent: cleanChromeUa,
        session: ytSession,
        webrtcStrict: shouldUseStrictWebRtc(activeWsId, store.getSettings(activeWsId).networkConfig),
        onOpenInTab: (targetUrl, background) => {
          tabPool.createTab({ url: targetUrl, workspaceId: activeWsId, focus: !background });
        },
      });
    });
    ytMusicView.webContents.on("will-navigate", (ev, navUrl) => {
      try {
        const parsed = new URL(navUrl);
        const h = parsed.hostname.toLowerCase();
        const trustedYtHost =
          h === "music.youtube.com" ||
          h.endsWith(".youtube.com") ||
          h === "youtube.com" ||
          isGoogleIdentityOrAuthUrl(navUrl) ||
          h.endsWith(".google.com") ||
          h.endsWith(".gstatic.com") ||
          h.endsWith(".googleapis.com");
        if (parsed.protocol !== "https:" || !trustedYtHost) {
          ev.preventDefault();
        }
      } catch {
        ev.preventDefault();
      }
    });
    // Keep native Electron UA on YouTube Music so SABR/UMP media attestation stays consistent
    ytMusicView.webContents.setUserAgent(getNativeElectronUserAgent());
    ytMusicView.setVisible(false);
    void ytMusicView.webContents.loadURL("https://music.youtube.com");
    if (mainWindow) mainWindow.contentView.addChildView(ytMusicView);
  };

  const showYtMusic = () => {
    clearYtMusicIdleTimer();
    ensureYtMusicView();
    if (!ytMusicView || !mainWindow) return;
    ytMusicOpen = true;
    try {
      ytMusicView.webContents.setBackgroundThrottling(false);
    } catch {
      // Ignore if destroyed
    }
    ytMusicView.setBounds(getYtMusicBounds());
    ytMusicView.setVisible(true);
    // Bring YT Music on top of tab views (uiView stays at the bottom)
    mainWindow.contentView.addChildView(ytMusicView);
    ipc.publishState("ytmusic.state", { isOpen: true });
  };

  const hideYtMusic = () => {
    if (!ytMusicView) return;
    ytMusicOpen = false;
    ytMusicView.setVisible(false);
    ipc.publishState("ytmusic.state", { isOpen: false });
    clearYtMusicIdleTimer();
    const scheduleIdleCheck = () => {
      ytMusicIdleTimer = setTimeout(() => {
        ytMusicIdleTimer = null;
        if (ytMusicOpen || !ytMusicView || ytMusicView.webContents.isDestroyed()) return;
        const audible =
          typeof ytMusicView.webContents.isCurrentlyAudible === "function" &&
          ytMusicView.webContents.isCurrentlyAudible();
        if (audible) {
          scheduleIdleCheck();
          return;
        }
        try {
          ytMusicView.webContents.setBackgroundThrottling(true);
        } catch {
          // Ignore
        }
        closeYtMusicView();
      }, 45_000);
    };
    scheduleIdleCheck();
  };

  ipc.handle("favicons:resolve", async (p) => {
    const targetWsId = p.workspaceId || getEffectiveWorkspaceId();
    const isIncog = IS_INCOGNITO_PROCESS || isIncognitoWorkspace(targetWsId);
    try {
      const targetSes = resolveSession(targetWsId);
      const sesFetch =
        targetSes && typeof targetSes.fetch === "function"
          ? (targetSes.fetch.bind(targetSes) as unknown as typeof fetch)
          : undefined;
      const wsNetCfg = store.getSettings(targetWsId).networkConfig;
      const wsVpnActive =
        isIncog ||
        Boolean(wsNetCfg?.vpnMode && wsNetCfg.vpnMode !== "off") ||
        wsNetCfg?.proxyMode === "manual";
      const dataUrl = await resolveFaviconForPage(
        { url: p.url, pageUrl: p.pageUrl },
        {
          sessionFetch: sesFetch,
          vpnActive: wsVpnActive,
          isIncognito: isIncog,
          workspaceId: targetWsId,
        },
      );
      return { dataUrl: dataUrl ?? null };
    } catch {
      return { dataUrl: null };
    }
  });
  ipc.handle("ytmusic:open", () => { showYtMusic(); return { ok: true }; });
  ipc.handle("ytmusic:close", () => { hideYtMusic(); return { ok: true }; });
  ipc.handle("ytmusic:toggle", () => {
    if (ytMusicOpen) hideYtMusic(); else showYtMusic();
    return { isOpen: ytMusicOpen };
  });

  // Keep YT Music panel sized on window resize
  mainWindow.on("resize", () => {
    if (ytMusicView && ytMusicOpen) {
      ytMusicView.setBounds(getYtMusicBounds());
    }
  });

  // Keep native tab WebContentsViews hidden while the renderer startup splash plays
  // so restored web tabs never paint over the splash animation.
  tabPool.setBootSplashHidden(true);

  // Restore persisted tabs per workspace (non-active tabs stay hibernated until focused)
  const activeWsAtBoot = IS_INCOGNITO_PROCESS
    ? INCOGNITO_WORKSPACE_ID
    : store.getWorkspaces().activeWorkspaceId;
  if (!IS_INCOGNITO_PROCESS) {
    const { tabs: savedTabs, tabGroups: savedTabGroups, activeTabIndexByWorkspace } =
      store.getPersistedTabs();
    const validSavedTabs = savedTabs.filter((t) => Boolean(store.getWorkspace(t.workspaceId)));
    if (validSavedTabs.length > 0) {
      const seenIndexByWs = new Map<string, number>();
      const createdBySavedIndex: TabRuntime[] = [];
      const createdToSavedGroup = new Map<number, number>();
      for (const saved of validSavedTabs) {
        const idxInWs = seenIndexByWs.get(saved.workspaceId) ?? 0;
        seenIndexByWs.set(saved.workspaceId, idxInWs + 1);
        const targetActiveIdx = activeTabIndexByWorkspace[saved.workspaceId] ?? 0;
        const isFocusedOnBoot =
          saved.workspaceId === activeWsAtBoot && idxInWs === targetActiveIdx;
        const created = tabPool.createTab({
          url: saved.url,
          workspaceId: saved.workspaceId,
          focus: isFocusedOnBoot,
          initialTitle: saved.title,
          initialFaviconUrl: saved.faviconUrl,
          isPinned: saved.isPinned,
          startHibernated: !isFocusedOnBoot,
        });
        const origIndex = savedTabs.indexOf(saved);
        if (origIndex !== -1) {
          createdToSavedGroup.set(origIndex, createdBySavedIndex.length);
        }
        createdBySavedIndex.push(created);
      }
      if (savedTabGroups.length > 0) {
        const remappedGroups = savedTabGroups
          .map((g) => ({
            ...g,
            tabIndices: g.tabIndices
              .map((origIdx) => createdToSavedGroup.get(origIdx) ?? -1)
              .filter((idx) => idx >= 0),
          }))
          .filter((g) => g.tabIndices.length >= 2);
        tabPool.restorePersistedTabGroups(createdBySavedIndex, remappedGroups);
      }
    }
  }
  if (IS_INCOGNITO_PROCESS && store.getSettings().autoTorInIncognito) {
    // Synchronously engage fail-closed Kill Switch BEFORE any tab can start external loading
    const incSes = resolveSession(INCOGNITO_WORKSPACE_ID);
    vpnManager.killSwitch.setEngaged(incSes, true);
    void vpnManager
      .connectWorkspace(INCOGNITO_WORKSPACE_ID, {
        mode: "tor",
        killSwitch: true,
        webrtcStrict: true,
      })
      .catch(() => {});
  } else if (!IS_INCOGNITO_PROCESS) {
    // Reset stale persisted tunnel states from prior sessions so Vizzard never boots onto a dead port
    for (const ws of store.getWorkspaces().workspaces) {
      const nc = store.getSettings(ws.id).networkConfig;
      if (nc?.vpnMode && nc.vpnMode !== "off") {
        store.updateSettings({ networkConfig: { ...nc, vpnMode: "off" } }, ws.id);
      }
    }
  }
  if (tabPool.getWorkspaceTabCount(activeWsAtBoot) === 0) {
    tabPool.createTab({ url: "vizzard://newtab", workspaceId: activeWsAtBoot, focus: true });
  }
  tabsRestored = !IS_INCOGNITO_PROCESS;
  shellState.openDeepLinkTarget = (targetUrl: string) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    const wsId = getEffectiveWorkspaceId();
    // Authorize OS-launched local documents (e.g. Explorer double-click) after sensitive/non-symlink checks.
    if (/^vizzard:\/\/(?:tools|reader)\?file=/i.test(targetUrl)) {
      try {
        const parsedDeep = new URL(targetUrl);
        const rawFile = parsedDeep.searchParams.get("file");
        if (rawFile) {
          const safeFile = assertSafeParentAndLeafForWrite(rawFile);
          const canonicalFile = fs.realpathSync(safeFile);
          if (!isSensitiveAttachmentPath(safeFile) && !isSensitiveAttachmentPath(canonicalFile)) {
            const st = fs.lstatSync(safeFile);
            if (st.isFile() && !st.isSymbolicLink()) {
              approveReadPath(safeFile);
            }
          }
        }
      } catch {
        // Leave unapproved if symlink, sensitive, or invalid
      }
    }
    tabPool.createTab({ url: targetUrl, workspaceId: wsId, focus: true });
  };
  if (shellState.pendingLaunchUrl && !IS_INCOGNITO_PROCESS) {
    const initialTarget = shellState.pendingLaunchUrl;
    shellState.pendingLaunchUrl = null;
    shellState.openDeepLinkTarget(initialTarget);
  }
  tabPool.switchWorkspace(activeWsAtBoot);
  tabPool.startHibernationSweep(() => store.getSettings().hibernationTimeoutMinutes * 60_000);
  publishActiveWorkspaceData();
  publishProfileState();
  ipc.publishState("downloads.state", { downloads: store.getDownloads() });
  ipc.publishState("chat.state", aiLoop.getState());
  ipc.publishState("chat.userRequests", { requests: userRequests.listViews() });
  ipc.publishState("find.state", { ...findState });
  publishWindowState();
  publishExtensions();
  publishAppsState();
  ipc.publishState("smtc.state", sanitizeSmtcStateRef(smtc.getState()));
  ipc.publishState("ytmusic.state", { isOpen: false });
  publishMemoryState();

  let lastBrowseCalendarDay = new Date().toDateString();
  const browseTimeInterval = setInterval(() => {
    const currentDay = new Date().toDateString();
    if (currentDay !== lastBrowseCalendarDay) {
      lastBrowseCalendarDay = currentDay;
      publishBrowseTime();
    }
    if (tabPool) tabPool.tickBrowseTime();
  }, 5000);

  mainWindow.on("focus", () => {
    tabPool?.resumeBrowseTime();
    publishBrowseTime();
  });

  mainWindow.on("blur", () => {
    tabPool?.pauseBrowseTime();
    tabHoverPreview.hide();
    hideTopNotches(false);
    autofillPopover.hide();
    commandPalette.hide();
    extensionPopup.hide();
  });
  mainWindow.on("minimize", () => {
    tabPool?.pauseBrowseTime();
    if (isHtmlFullscreen || (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFullScreen())) {
      wasFullscreenBeforeMinimize = true;
    }
    tabHoverPreview.hide();
    siteInfoPopover.hide();
    hideTopNotches(true);
    autofillPopover.hide();
    commandPalette.hide();
    extensionPopup.hide();
  });
  mainWindow.on("resize", () => {
    tabHoverPreview.hide();
    siteInfoPopover.hide();
    hideTopNotches(true);
    autofillPopover.hide();
    commandPalette.hide();
    extensionPopup.hide();
  });

  let windowRevealed = false;
  const revealWindowOnce = () => {
    if (windowRevealed || !mainWindow || mainWindow.isDestroyed()) return;
    windowRevealed = true;
    mainWindow.show();
    // Defer heavy adblock hydration until after first paint; keep overlay views lazy to save RAM
    setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      void adblock.hydrateAsync().then(() => publishTabsAndAdblock());
      publishExtensions();
      if (!IS_INCOGNITO_PROCESS) {
        appUpdater.startAutoChecks();
        if (process.platform === "win32" && app.isPackaged) {
          void registerWindowsBrowserCapabilities(process.execPath);
        }
        const benchPrompt = (process.env.VIZZARD_BENCHMARK_PROMPT || "").trim();
        if (benchPrompt) {
          setTimeout(() => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            const benchProvider = (process.env.VIZZARD_BENCHMARK_PROVIDER || "").trim();
            const benchModel = (process.env.VIZZARD_BENCHMARK_MODEL || "").trim();
            if (benchProvider || benchModel) {
              const curSettings = store.getSettings();
              store.updateSettings({
                ai: {
                  ...curSettings.ai,
                  ...(benchProvider ? { provider: benchProvider as typeof curSettings.ai.provider } : {}),
                  ...(benchModel ? { model: benchModel } : {}),
                },
              });
            }
            const tabs = tabPool.listTabs();
            const activeTab =
              tabs.find((t) => t.id === tabPool.getActiveTabId() && !t.isInternalPage()) ??
              tabs.find((t) => !t.isInternalPage()) ??
              tabs[0];
            if (activeTab) {
              tabPool.focusTab(activeTab.id);
            }
            const benchState = aiLoop.newChat ? aiLoop.newChat() : (aiLoop.clearSession(), aiLoop.getState());
            recordLiveTraceEvent({
              type: "run_start",
              ts: new Date().toISOString(),
              sessionId: benchState.sessionId,
              prompt: benchPrompt,
              provider: store.getSettings().ai.provider,
              model: store.getSettings().ai.model,
              permissionMode: store.getSettings().ai.permissionMode,
              activeTabId: activeTab?.id,
              activeTabUrl: activeTab?.currentUrl,
            });
            void aiLoop.sendUserMessage(benchPrompt, activeTab?.id);
          }, 4_500);
        }
      }
    }, 120);
  };
  uiView.webContents.once("did-finish-load", revealWindowOnce);
  setTimeout(revealWindowOnce, 220);
  // Safety net: ensure tabs are never left hidden if renderer boot signal fails.
  const bootRevealFallbackTimer = setTimeout(() => tabPool.setBootSplashHidden(false), 4_500);
  bootRevealFallbackTimer.unref?.();

  const devServerUrl = devShellOrigin ? process.env.VITE_DEV_SERVER_URL : undefined;
  if (devServerUrl) {
    const devUrl = new URL(devServerUrl);
    devUrl.searchParams.set("theme", initialStartupTheme);
    devUrl.searchParams.set("accent", initialStartupAccent);
    void uiView.webContents.loadURL(devUrl.toString());
  } else {
    void uiView.webContents.loadFile(path.join(__dirname, "../../../dist/index.html"), {
      query: { theme: initialStartupTheme, accent: initialStartupAccent },
    });
  }

  mainWindow.on("close", () => {
    tabHoverPreview.hide();
    hideTopNotches(true);
    commandPalette.hide();
    if (pipWindow.currentTabId) {
      returnTabFromPip(pipWindow.currentTabId);
    }
    if (incognitoActive || tabPool?.hasTabsInWorkspace(INCOGNITO_WORKSPACE_ID)) {
      incognitoDownloads.length = 0;
      for (const k of Object.keys(incognitoSitePermissions)) delete incognitoSitePermissions[k];
      incognitoActive = false;
      incognitoSelected = false;
      void tabPool?.closeWorkspaceTabs(INCOGNITO_WORKSPACE_ID);
      void clearAndRotateIncognitoSession();
    }
    if (tabsRestored && tabPool) {
      const exported = tabPool.exportPersistedTabs();
      store.setPersistedTabs(exported.tabs, exported.activeTabIndexByWorkspace, exported.tabGroups);
    }
    store.flushSync();
  });

  mainWindow.on("closed", () => {
    shellState.openDeepLinkTarget = null;
    shellState.mainWindow = null;
    shellState.uiView = null;
    shellState.ytMusicView = null;
    if (pendingPermission) {
      clearTimeout(pendingPermission.timer);
      pendingPermission.resolve(false);
      pendingPermission = null;
    }
    pipWindow.closeAndDetach();
    pwaManager.closeAll();
    for (const picker of [...activeDisplayPickers]) {
      picker.destroy();
    }
    activeDisplayPickers.clear();
    commandPalette.destroy();
    extensionPopup.destroy();
    tabHoverPreview.destroy();
    siteInfoPopover.destroy();
    omniboxSuggestOverlay.destroy();
    omniboxNotch.destroy();
    toolsNotch.destroy();
    autofillPopover.destroy();
    tabPool.stopHibernationSweep();
    appUpdater.stopAutoChecks();
    smtc.dispose();
    if (ytMusicView && !ytMusicView.webContents.isDestroyed()) {
      ytMusicView.webContents.close();
    }
    ytMusicView = null;
    clearInterval(browseTimeInterval);
    if (historyPublishTimer) {
      clearTimeout(historyPublishTimer);
      historyPublishTimer = null;
    }
    shellState.activeRuntimeShutdown = null;
    void appRuntime.shutdown(5_000);
    mainWindow = null;
    uiView = null;
  });
}

function runMainProcess(): void {
  const shellState = createDesktopShellState(extractDeepLinkTargetFromArgv(process.argv));
  if (IS_INCOGNITO_PROCESS) {
    shellState.incognitoBaselineSettings = readIncognitoBaselineSettings(app.getPath("userData"));
    shellState.incognitoTempUserDataDir = fs.mkdtempSync(
      path.join(os.tmpdir(), INCOGNITO_TMP_PREFIX),
    );
    app.setPath("userData", shellState.incognitoTempUserDataDir);
  } else {
    cleanupStaleIncognitoTempDirs();
  }

  const singleLock = IS_INCOGNITO_PROCESS ? true : app.requestSingleInstanceLock();
  if (!singleLock) {
    app.quit();
    return;
  }

  // Capture Electron's authentic UA for YouTube SABR/UMP playback before stripping it globally
  setNativeElectronUserAgent(app.userAgentFallback);
  // Strip Electron/Vizzard from global UA fallback before any session/worker initializes
  const cleanFallbackUa = normalizeUserAgentHeader(app.userAgentFallback);
  if (cleanFallbackUa) {
    app.userAgentFallback = cleanFallbackUa;
  }

  // ── Chromium flags ─────────────────────────────────────────────────────
  // Network / DNS Resiliency: Map Spotify web app and UI asset hosts to verified
  // reachable Anycast IPs. Audio streaming hosts (spclient, audio-sp, Akamai) are
  // resolved naturally via DoH to prevent HTTP 421 Misdirected Request errors.
  app.commandLine.appendSwitch(
    "host-resolver-rules",
    [
      "MAP open.spotify.com 199.232.195.42",
      "MAP www.spotify.com 199.232.195.42",
      "MAP atc.spotify.map.fastly.net 199.232.195.42",
      "MAP pickasso.spotifycdn.com 146.75.118.250",
      "MAP open.spotifycdn.com 146.75.118.250",
      "MAP heads-fa.spotifycdn.com 146.75.118.250",
      "MAP global.tls13.spotifycdn.map.fastly.net 146.75.118.250",
      "MAP tls13.spotifycdn.map.fastly.net 146.75.118.250",
      "MAP tls130rtt.spotifycdn.map.fastly.net 146.75.118.250",
    ].join(", "),
  );
  app.commandLine.appendSwitch("dns-over-https-mode", "automatic");
  app.commandLine.appendSwitch(
    "dns-over-https-templates",
    "https://dns.google/dns-query{?dns} https://cloudflare-dns.com/dns-query{?dns}",
  );

  app.commandLine.appendSwitch("touch-events", "enabled");
  app.commandLine.appendSwitch("enable-smooth-scrolling");
  app.commandLine.appendSwitch("enable-gpu-rasterization");
  app.commandLine.appendSwitch("enable-zero-copy");
  app.commandLine.appendSwitch("ignore-gpu-blocklist");
  app.commandLine.appendSwitch("tls-use-system-ca");
  app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
  app.commandLine.appendSwitch(
    "enable-features",
    [
      "ThreadedScrollPercentBasedScrolling",
      "ScrollableAreaSmoothScroll",
      "CanvasOopRasterization",
      "WebRtcHideLocalIpsWithMdns",
    ].join(","),
  );
  app.commandLine.appendSwitch(
    "disable-features",
    ["HardwareMediaKeyHandling", "Dtls13", "WebRtcPqcForDtls"].join(","),
  );

  app.on("second-instance", (_event, argv) => {
    const target = extractDeepLinkTargetFromArgv(argv);
    if (target) {
      if (shellState.openDeepLinkTarget) {
        shellState.openDeepLinkTarget(target);
      } else {
        shellState.pendingLaunchUrl = target;
      }
      return;
    }
    if (shellState.mainWindow && !shellState.mainWindow.isDestroyed()) {
      if (shellState.mainWindow.isMinimized()) shellState.mainWindow.restore();
      if (!shellState.mainWindow.isVisible()) shellState.mainWindow.show();
      shellState.mainWindow.focus();
    } else if (app.isReady()) {
      createAppWindow(shellState);
    }
  });

  app.on("open-file", (event, filePath) => {
    event.preventDefault();
    const target = extractDeepLinkTargetFromArgv(["vizzard", filePath]);
    if (!target) return;
    if (shellState.openDeepLinkTarget) {
      shellState.openDeepLinkTarget(target);
    } else {
      shellState.pendingLaunchUrl = target;
    }
  });

  app.on("open-url", (event, url) => {
    event.preventDefault();
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
    } catch {
      return;
    }
    if (shellState.openDeepLinkTarget) {
      shellState.openDeepLinkTarget(url);
    } else {
      shellState.pendingLaunchUrl = url;
    }
  });

  app.on("certificate-error", (event, _wc, url, _error, _certificate, callback) => {
    // Only trust self-signed loopback certificates in unpackaged local dev builds.
    if (!app.isPackaged) {
      try {
        const parsed = new URL(url);
        if (parsed.protocol === "https:" && isLoopbackHostname(parsed.hostname)) {
          event.preventDefault();
          callback(true);
          return;
        }
      } catch {
        // Fall through to reject
      }
    }
    callback(false);
  });

  void app.whenReady().then(async () => {
    try {
      app.setAppUserModelId("com.vizzard.browser");
    } catch {
      // Optional on non-Windows platforms
    }
    try {
      const wvc = (electron as unknown as { components?: { whenReady(): Promise<void> } })
        .components;
      if (wvc && typeof wvc.whenReady === "function") {
        await wvc.whenReady().catch((err) => {
          console.warn("[Vizzard] Widevine CDM initialization warning:", err);
        });
      }
    } catch {
      // Continue even if optional CDM initialization fails offline
    }
    createAppWindow(shellState);
    app.on("login", (event, webContents, _details, authInfo, callback) => {
      shellState.activeVpnLoginHandler?.(event, authInfo, callback, webContents?.session);
    });
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createAppWindow(shellState);
    });
  }).catch((err) => {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    console.error("[Vizzard] Fatal startup error:", msg);
    try {
      electron.dialog?.showErrorBox?.("Vizzard Startup Error", msg);
    } catch {
      // Headless / test environment
    }
    app.exit(1);
  });

  let quitFlushDone = false;
  app.on("before-quit", (event) => {
    if (quitFlushDone) return;
    event.preventDefault();
    quitFlushDone = true;
    void Promise.race([
      Promise.allSettled([
        shellState.activeRuntimeShutdown ? shellState.activeRuntimeShutdown() : Promise.resolve(),
        shellState.activeVpnShutdown ? shellState.activeVpnShutdown() : Promise.resolve(),
        flushTouchedWorkspaceSessions(),
        clearAndRotateIncognitoSession(),
      ]),
      new Promise<void>((resolve) => setTimeout(resolve, 650)),
    ]).finally(() => {
      if (shellState.incognitoTempUserDataDir) {
        try {
          fs.rmSync(shellState.incognitoTempUserDataDir, { recursive: true, force: true });
        } catch {
          // Will be swept on next launch if Chromium still holds a lock until exit
        }
      }
      app.quit();
    });
  });

  app.on("will-quit", () => {
    disposeAllPersistentCliSessions();
    if (shellState.incognitoTempUserDataDir) {
      try {
        fs.rmSync(shellState.incognitoTempUserDataDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}

runMainProcess();
