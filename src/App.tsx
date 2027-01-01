import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  isIncognitoWorkspace,
  resolveCompanionCursorMeta,
  type AdblockStats,
  type BookmarkRecord,
  type BrowseTimeRecord,
  type BrowserSettings,
  type ChatLoopState,
  type DownloadRecord,
  type ExtensionInfo,
  type FindInPageState,
  type GroupLayoutPreset,
  type GroupRatios,
  type HistoryRecord,
  type InstalledWebApp,
  type IPCStateSnapshotMap,
  type LayoutViewportRect,
  type PeekState,
  type PendingPermissionPrompt,
  type PendingVaultSavePrompt,
  type PermissionDecision,
  type ProfileStateSnapshot,
  type SavedSessionCollection,
  type SitePermissionKind,
  type TabGroupRecord,
  type TabSnapshot,
  type UpdateState,
  type UserRequestAnswer,
  type UserRequestView,
  type VaultEntryView,
  type VpnBackendKind,
  type VpnLeakCheckResult,
  type VpnStateSnapshot,
  type TorBridgeMode,
  type Workspace,
  type WorkspaceFavorite,
  type SmtcState,
} from "../shared/types";
import {
  buildCombinedSuggestions,
  type SearchSuggestionItem,
} from "../shared/searchSuggestions";
import { computeVizzardThemeTokens } from "../shared/themeTokens";
import { AiSidebar } from "./components/AiSidebar";
import { CompanionSlot } from "./components/CompanionSlot";
import {
  getStoredCompanionVariant,
  subscribeCompanionVariant,
  syncCompanionFramesToMain,
} from "./three/companionActivity";
import {
  formatRelativeAge,
} from "./components/AgentTracePrimitives";
import {
  GroupedTabsOverlay,
  computeSnapTargets,
} from "./components/GroupedTabsOverlay";
import { SmtcController } from "./components/SmtcController";
import {
  VizzardEmblem,
  IconAppWindow,
  IconBack,
  IconBrain,
  IconChatMessage,
  IconChevronDown,
  IconClock,
  IconClose,
  IconDownload,
  IconExpand,
  IconHistory,
  IconExternal,
  IconForward,
  IconGoogle,
  IconHome,
  IconIncognito,
  IconKey,
  IconLayers,
  IconLayoutCols,
  IconLayoutFocusLeft,
  IconLayoutFocusRight,
  IconLayoutFocusTop,
  IconLayoutMultiCols,
  IconLayoutRows,
  IconLeaf,
  IconLock,
  IconMediaGrid,
  IconMoon,
  IconPause,
  IconPin,
  IconPip,
  IconPlay,
  IconPlug,
  IconPlus,
  IconPuzzle,
  IconReload,
  IconSearch,
  IconSettings,
  IconShield,
  IconSidebar,
  IconStar,
  IconSwap,
  IconUser,
  IconVolume,
  IconWinMaximize,
  IconWinMinimize,
  IconYtMusic,
  SiteLogo,
  WorkspaceBadge,
} from "./components/Icons";
import { InternalPages } from "./components/InternalPages";
import { WorkspaceSetupModal } from "./components/WorkspaceSetupModal";
import { WelcomeStoryOverlay } from "./components/WelcomeStoryOverlay";
import { resolveCompanionDisplayName } from "../shared/companionPersonas";
import kodaBustOpen from "./assets/koda-bust-open.png";
import kodaBustHalf from "./assets/koda-bust-half.png";
import kodaBustClosed from "./assets/koda-bust-closed.png";
import {
  isEditableInputElement,
  isTypingKeyForSound,
  playMechanicalKeySound,
  warmUpMechanicalAudio,
} from "./audio/mechanicalSound";

const ACCENT_TOKENS: Record<
  BrowserSettings["accentPreset"],
  { hex: string; rgb: string; secondary: string; secondaryRgb: string; gradient?: string }
> = {
  violet: { hex: "#8b5cf6", rgb: "139, 92, 246", secondary: "#c084fc", secondaryRgb: "192, 132, 252" },
  cobalt: { hex: "#3b82f6", rgb: "59, 130, 246", secondary: "#38bdf8", secondaryRgb: "56, 189, 248" },
  emerald: { hex: "#10b981", rgb: "16, 185, 129", secondary: "#00e5ff", secondaryRgb: "0, 229, 255" },
  indigo: { hex: "#6366f1", rgb: "99, 102, 241", secondary: "#818cf8", secondaryRgb: "129, 140, 248" },
  amber: { hex: "#f59e0b", rgb: "245, 158, 11", secondary: "#fde047", secondaryRgb: "253, 224, 71" },
  rose: { hex: "#ec4899", rgb: "236, 72, 153", secondary: "#fb7185", secondaryRgb: "251, 113, 133" },
  teal: { hex: "#14b8a6", rgb: "20, 184, 166", secondary: "#2dd4bf", secondaryRgb: "45, 212, 191" },
  crimson: { hex: "#e11d48", rgb: "225, 29, 72", secondary: "#fb7185", secondaryRgb: "251, 113, 133" },
  slate: { hex: "#64748b", rgb: "100, 116, 139", secondary: "#94a3b8", secondaryRgb: "148, 163, 184" },
  sage: { hex: "#65a30d", rgb: "101, 163, 13", secondary: "#a3e635", secondaryRgb: "163, 230, 53" },
  lavender: { hex: "#a78bfa", rgb: "167, 139, 250", secondary: "#c4b5fd", secondaryRgb: "196, 181, 253" },
  copper: { hex: "#c2410c", rgb: "194, 65, 12", secondary: "#fb923c", secondaryRgb: "251, 146, 60" },
  aurora: {
    hex: "#6366f1",
    rgb: "99, 102, 241",
    secondary: "#22d3ee",
    secondaryRgb: "34, 211, 238",
    gradient: "linear-gradient(135deg, #6366f1 0%, #a855f7 50%, #22d3ee 100%)",
  },
  sunset: {
    hex: "#f97316",
    rgb: "249, 115, 22",
    secondary: "#ec4899",
    secondaryRgb: "236, 72, 153",
    gradient: "linear-gradient(135deg, #f97316 0%, #ef4444 48%, #ec4899 100%)",
  },
  ocean: {
    hex: "#0ea5e9",
    rgb: "14, 165, 233",
    secondary: "#10b981",
    secondaryRgb: "16, 185, 129",
    gradient: "linear-gradient(135deg, #2563eb 0%, #0ea5e9 52%, #10b981 100%)",
  },
  prism: {
    hex: "#8b5cf6",
    rgb: "139, 92, 246",
    secondary: "#f43f5e",
    secondaryRgb: "244, 63, 94",
    gradient: "linear-gradient(135deg, #3b82f6 0%, #8b5cf6 35%, #ec4899 70%, #f59e0b 100%)",
  },
};

function formatSpeed(bytesPerSec?: number): string {
  if (!bytesPerSec || bytesPerSec <= 0) return "";
  if (bytesPerSec < 1024) return `${bytesPerSec} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
}

function formatEta(seconds?: number): string {
  if (!seconds || seconds <= 0) return "";
  if (seconds < 60) return `${seconds}s left`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${secs}s left`;
}

const api = window.vizzardAPI;

export const App: React.FC = () => {
  const [tabs, setTabs] = useState<TabSnapshot[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [splitTabId, setSplitTabId] = useState<string | null>(null);
  const [groupedTabIds, setGroupedTabIds] = useState<string[]>([]);
  const [groupLayout, setGroupLayout] = useState<GroupLayoutPreset>("auto");
  const [groupRatios, setGroupRatios] = useState<GroupRatios>({ col: 0.5, row: 0.5 });
  const [modalBackdropThumbs, setModalBackdropThumbs] = useState<Record<string, string> | null>(null);
  const viewportIpcInFlightRef = useRef(false);
  const queuedViewportPayloadRef = useRef<{
    primary: LayoutViewportRect;
    secondary: LayoutViewportRect | null;
    panes: LayoutViewportRect[];
    hidden: boolean;
  } | null>(null);
  const modalOverlayCountRef = useRef(0);
  const [floatingHudPos, setFloatingHudPos] = useState<{ x: number; y: number } | null>(null);
  const [activeCompanionVar, setActiveCompanionVar] = useState(() => getStoredCompanionVariant());
  const [tabGroups, setTabGroups] = useState<TabGroupRecord[]>([]);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string>("ws-general");
  const [incognitoActive, setIncognitoActive] = useState<boolean>(false);
  const [favorites, setFavorites] = useState<WorkspaceFavorite[]>([]);
  const [peekState, setPeekState] = useState<PeekState>({
    isOpen: false,
    url: "",
    title: "",
    isLoading: false,
    sourceTabId: null,
  });
  const [vaultState, setVaultState] = useState<{
    entries: VaultEntryView[];
    pendingSave: PendingVaultSavePrompt | null;
    encryptionAvailable: boolean;
  }>({ entries: [], pendingSave: null, encryptionAvailable: false });
  const [profileState, setProfileState] = useState<ProfileStateSnapshot>({
    accounts: [],
    activeAccountId: null,
    quickLoginPrompt: null,
  });
  const [quickLoginAccountId, setQuickLoginAccountId] = useState<string>("");
  const activeGoogleAccount = useMemo(
    () =>
      profileState.accounts.find((a) => a.id === profileState.activeAccountId) ??
      profileState.accounts[0] ??
      null,
    [profileState.accounts, profileState.activeAccountId],
  );
  const selectedQuickLoginAccount = useMemo(
    () =>
      profileState.accounts.find((a) => a.id === quickLoginAccountId) ??
      activeGoogleAccount,
    [profileState.accounts, quickLoginAccountId, activeGoogleAccount],
  );
  const [permissionsState, setPermissionsState] = useState<{
    originPermissions: Record<string, Partial<Record<SitePermissionKind, PermissionDecision>>>;
    pendingPrompt: PendingPermissionPrompt | null;
  }>({ originPermissions: {}, pendingPrompt: null });
  const [rememberPermission, setRememberPermission] = useState(true);
  const [generatedPwdNote, setGeneratedPwdNote] = useState<string>("");
  const [pendingWorkspaceSetup, setPendingWorkspaceSetup] = useState<{
    workspaceId: string;
    previousWorkspaceId: string;
  } | null>(null);

  const [initialBootTheme] = useState<"dark" | "light">(() => {
    try {
      const q = new URLSearchParams(window.location.search).get("theme");
      if (q === "light" || q === "dark") return q;
    } catch {
      // Ignore query parsing issues
    }
    return "dark";
  });
  const [initialBootAccent] = useState<BrowserSettings["accentPreset"]>(() => {
    try {
      const a = new URLSearchParams(window.location.search).get("accent");
      if (a && a in ACCENT_TOKENS) return a as BrowserSettings["accentPreset"];
    } catch {
      // Ignore query parsing issues
    }
    return "violet";
  });
  const [bootTabsLoaded, setBootTabsLoaded] = useState(false);
  const [bootSettingsLoaded, setBootSettingsLoaded] = useState(false);
  const [bootPhase, setBootPhase] = useState<"playing" | "fading" | "done">("playing");
  const bootStartRef = useRef<number | null>(null);

  const [settings, setSettings] = useState<BrowserSettings>({
    theme: initialBootTheme,
    accentPreset: initialBootAccent,
    searchEngine: "google",
    showBookmarksBar: false,
    adblockEnabled: true,
    adBlockExceptedSites: [],
    websiteZoom: {},
    mobileEmulation: "none",
    hibernationTimeoutMinutes: 20,
    askDownloadLocation: false,
    mechanicalKeySounds: true,
    tabLayout: "left",
    ai: {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      apiKey: "",
      includeActiveTabScreenshot: true,
      rateLimiterEnabled: true,
    },
  });

  const [bookmarks, setBookmarks] = useState<BookmarkRecord[]>([]);
  const [history, setHistory] = useState<HistoryRecord[]>([]);
  const [downloads, setDownloads] = useState<DownloadRecord[]>([]);
  const [savedSessions, setSavedSessions] = useState<SavedSessionCollection[]>([]);
  const [installedApps, setInstalledApps] = useState<InstalledWebApp[]>([]);
  const [mcpConnections, setMcpConnections] = useState<
    IPCStateSnapshotMap["mcp.connections"]["connections"]
  >([]);
  const [memoryCount, setMemoryCount] = useState<number>(0);
  const [wsContextMenu, setWsContextMenu] = useState<{
    workspaceId: string;
    x: number;
    y: number;
  } | null>(null);
  const [wsRenamingId, setWsRenamingId] = useState<string | null>(null);
  const [wsRenameDraft, setWsRenameDraft] = useState<string>("");

  useEffect(() => {
    if (!wsContextMenu) return;
    const closeMenu = () => setWsContextMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeMenu();
    };
    window.addEventListener("pointerdown", closeMenu);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", closeMenu);
      window.removeEventListener("keydown", onKey);
    };
  }, [wsContextMenu]);
  const [sessionNameInput, setSessionNameInput] = useState("");
  const [cleanupStatus, setCleanupStatus] = useState("");
  const [completedDownloadToast, setCompletedDownloadToast] = useState<DownloadRecord | null>(null);
  const prevDownloadsRef = useRef<Map<string, DownloadRecord["state"]>>(new Map());
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [extensions, setExtensions] = useState<ExtensionInfo[]>([]);
  const [browseTime, setBrowseTime] = useState<{
    records: BrowseTimeRecord[];
    todayTotalMs: number;
    allTimeTotalMs: number;
  }>({
    records: [],
    todayTotalMs: 0,
    allTimeTotalMs: 0,
  });
  const [adblock, setAdblock] = useState<AdblockStats>({
    enabled: true,
    statusKind: "active",
    blockedTotal: 0,
    blockedOnActiveTab: 0,
    blockedHostsOnActiveTab: [],
    exceptedSites: [],
    isActiveTabExcepted: false,
    ruleCount: 0,
    cosmeticRulesCount: 0,
    scriptletsCount: 0,
    detectedAdblockExtensions: [],
    lastUpdated: "",
  });
  const [findState, setFindState] = useState<FindInPageState>({
    activeTabId: null,
    query: "",
    activeMatch: 0,
    totalMatches: 0,
    visible: false,
  });
  const [shieldSyncNote, setShieldSyncNote] = useState<string>("");
  const [shieldSubTab, setShieldSubTab] = useState<"log" | "network">("log");
  const [vpnState, setVpnState] = useState<VpnStateSnapshot>({
    activeWorkspaceId: "ws-default",
    workspaces: {},
    profiles: [],
    autoTorInIncognito: false,
    engines: { wireproxyInstalled: false, torInstalled: false, encryptionAvailable: false },
  });
  const [vpnBusy, setVpnBusy] = useState(false);
  const [vpnNote, setVpnNote] = useState("");
  const [vpnKillSwitchDraft, setVpnKillSwitchDraft] = useState(true);
  const [vpnWebRtcStrictDraft, setVpnWebRtcStrictDraft] = useState(true);
  const [vpnExitCountryDraft, setVpnExitCountryDraft] = useState("");
  const [vpnTorBridgeDraft, setVpnTorBridgeDraft] = useState<TorBridgeMode>("none");
  const [vpnLeakReport, setVpnLeakReport] = useState<VpnLeakCheckResult | null>(null);
  const [proxyModeDraft, setProxyModeDraft] = useState<"direct" | "manual">("direct");
  const [proxyRulesDraft, setProxyRulesDraft] = useState("");
  const [proxyBypassDraft, setProxyBypassDraft] = useState("localhost,127.0.0.1,<local>");
  const [dohPresetDraft, setDohPresetDraft] = useState<
    "system" | "cloudflare" | "quad9" | "google" | "nextdns" | "custom"
  >("system");
  const [dohCustomDraft, setDohCustomDraft] = useState("");
  const [networkApplyNote, setNetworkApplyNote] = useState("");
  const [readerMarkdown, setReaderMarkdown] = useState<string | null>(null);
  const [copiedHighlightNote, setCopiedHighlightNote] = useState<string>("");

  const [chat, setChat] = useState<ChatLoopState>({
    sessionId: "",
    status: "idle",
    activeTabId: null,
    messages: [],
    rateNotices: [],
  });
  const [userRequests, setUserRequests] = useState<UserRequestView[]>([]);

  const [sidebarCompact, setSidebarCompact] = useState(true);
  const [chatsExpanded, setChatsExpanded] = useState(true);
  const [showAiSidebar, setShowAiSidebar] = useState(true);
  const [aiSidebarOpenAnim, setAiSidebarOpenAnim] = useState(true);
  const prevAnimLayoutSigRef = useRef<string>("");
  const [kodaBlinkFrame, setKodaBlinkFrame] = useState<0 | 1 | 2>(0);
  const [welcomeStoryManualOpen, setWelcomeStoryManualOpen] = useState(false);
  const [welcomeStoryDismissedWs, setWelcomeStoryDismissedWs] = useState<Record<string, boolean>>({});
  const [showSmtc, setShowSmtc] = useState(false);
  const [smtcState, setSmtcState] = useState<SmtcState>({
    status: "NoSession",
    title: "",
    artist: "",
    album: "",
    appId: "",
    positionMs: 0,
    durationMs: 0,
  });
  const [ytMusicOpen, setYtMusicOpen] = useState(false);
  const [windowState, setWindowState] = useState({
    isFullscreen: false,
    isHtmlFullscreen: false,
    isMaximized: false,
  });
  const [relayoutTick, setRelayoutTick] = useState(0);
  const [focusMode, setFocusMode] = useState(false);
  const prevWindowFullscreenRef = useRef(false);
  const mechanicalSoundEnabledRef = useRef(true);
  mechanicalSoundEnabledRef.current = settings.mechanicalKeySounds !== false;
  const toggleFocusMode = () => {
    setFocusMode((prev) => {
      const next = !prev;
      if (next) {
        setActiveDrawer(null);
        setShowSmtc(false);
        setOmniboxFocused(false);
      }
      void api.invoke("window:set-fullscreen", { fullscreen: next });
      return next;
    });
  };
  const toggleFocusRef = useRef(toggleFocusMode);
  toggleFocusRef.current = toggleFocusMode;
  const [omniboxText, setOmniboxText] = useState("");
  const [omniboxFocused, setOmniboxFocused] = useState(false);
  const omniboxInputRef = useRef<HTMLInputElement | null>(null);
  const omniboxOrbitRef = useRef<HTMLDivElement | null>(null);
  const [remoteSuggestions, setRemoteSuggestions] = useState<string[]>([]);
  const [selectedSuggestIdx, setSelectedSuggestIdx] = useState(-1);
  const toolsNotchRef = useRef<HTMLButtonElement | null>(null);
  const activeTabIdRef = useRef<string | null>(null);
  activeTabIdRef.current = activeTabId;
  const activeDrawerRef = useRef<string | null>(null);
  const toggleReaderRef = useRef<() => void>(() => {});
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const [activeDrawer, setActiveDrawer] = useState<
    null | "vpn" | "shield" | "downloads" | "new-workspace" | "workspaces" | "reader" | "audio-mixer" | "vault" | "sessions" | "extensions"
  >(null);
  activeDrawerRef.current = activeDrawer;
  toggleReaderRef.current = () => {
    if (activeDrawerRef.current === "reader") {
      setActiveDrawer(null);
      return;
    }
    const tid = activeTabIdRef.current;
    if (!tid) return;
    void api.invoke("tabs:read-markdown", { tabId: tid }).then((res) => {
      const data = res as { markdown?: string } | undefined;
      setReaderMarkdown(data?.markdown || "No readable article detected.");
      setActiveDrawer("reader");
    });
  };
  const [newWsName, setNewWsName] = useState("");
  const [updateState, setUpdateState] = useState<UpdateState>({
    currentVersion: "",
    status: "idle",
  });

  const primaryViewportRef = useRef<HTMLDivElement | null>(null);
  const secondaryViewportRef = useRef<HTMLDivElement | null>(null);
  const viewportStageRef = useRef<HTMLDivElement | null>(null);
  const groupedStageRef = useRef<HTMLDivElement | null>(null);
  const paneViewportRefs = useRef<(HTMLDivElement | null)[]>([null, null, null, null]);
  const peekViewportRef = useRef<HTMLDivElement | null>(null);
  const dragGhostRef = useRef<HTMLDivElement | null>(null);
  const colResizerRef = useRef<HTMLDivElement | null>(null);
  const rowResizerRef = useRef<HTMLDivElement | null>(null);
  const prevRenderedGroupRatiosRef = useRef<{ col: number; row: number }>({ col: 0.5, row: 0.5 });
  const prevGroupAnimKeyRef = useRef<string>("");
  const groupSettleTimerRef = useRef<number | null>(null);

  const hoverShowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverPreviewActiveRef = useRef(false);

  const [dragState, setDragState] = useState<{
    tabId: string;
    startX: number;
    startY: number;
    active: boolean;
    thumbnails: Record<string, string>;
    hoveredTargetId: string | null;
    reorderTarget: { targetTabId: string; position: "before" | "after" } | null;
  } | null>(null);
  const dragStateRef = useRef(dragState);
  dragStateRef.current = dragState;
  const dragCoordsRef = useRef({ x: 0, y: 0 });

  // Subscribe to all ipc:state topics
  useEffect(() => {
    const applyTabs = (data: IPCStateSnapshotMap["tabs.state"]) => {
      if (!data) return;
      setTabs(data.tabs);
      setActiveTabId(data.activeTabId);
      setSplitTabId(data.splitTabId);
      setGroupedTabIds(data.groupedTabIds ?? []);
      setGroupLayout(data.groupLayout ?? "auto");
      setGroupRatios(data.groupRatios ?? { col: 0.5, row: 0.5 });
      setTabGroups(data.tabGroups ?? []);
      setActiveGroupId(data.activeGroupId ?? null);
      setWorkspaces(data.workspaces);
      setActiveWorkspaceId(data.activeWorkspaceId);
      setIncognitoActive(Boolean(data.incognitoActive));
      setFavorites(data.favorites ?? []);
      setPendingWorkspaceSetup(data.pendingWorkspaceSetup ?? null);
    };

    void api.getStateSnapshot("tabs.state").then((d) => {
      if (d) applyTabs(d);
      setBootTabsLoaded(true);
    }).catch(() => setBootTabsLoaded(true));
    void api.getStateSnapshot("peek.state").then((d) => d && setPeekState(d));
    void api.getStateSnapshot("vault.state").then((d) => d && setVaultState(d));
    void api.getStateSnapshot("permissions.state").then((d) => d && setPermissionsState(d));
    void api.getStateSnapshot("sessions.state").then((d) => d && setSavedSessions(d.collections));
    void api.getStateSnapshot("apps.state").then((d) => d && setInstalledApps(d.apps));
    void api
      .invoke("mcp:connections-list", {})
      .then((list) => {
        if (Array.isArray(list)) {
          setMcpConnections(list as IPCStateSnapshotMap["mcp.connections"]["connections"]);
        }
      })
      .catch(() => {});
    void api
      .invoke("memory:get-state", {})
      .then((snap) => {
        if (snap && Array.isArray((snap as { entries?: unknown[] }).entries)) {
          setMemoryCount((snap as { entries: unknown[] }).entries.length);
        }
      })
      .catch(() => {});
    void api.getStateSnapshot("settings.state").then((d) => {
      if (d) setSettings(d);
      setBootSettingsLoaded(true);
    }).catch(() => setBootSettingsLoaded(true));
    void api.getStateSnapshot("bookmarks.state").then((d) => d && setBookmarks(d.bookmarks));
    void api.getStateSnapshot("history.state").then((d) => d && setHistory(d.history));
    void api.getStateSnapshot("downloads.state").then((d) => {
      if (!d) return;
      for (const dl of d.downloads) {
        prevDownloadsRef.current.set(dl.id, dl.state);
      }
      setDownloads(d.downloads);
    });
    void api.getStateSnapshot("adblock.state").then((d) => d && setAdblock(d));
    void api.getStateSnapshot("vpn.state").then((d) => d && setVpnState(d));
    void api.getStateSnapshot("find.state").then((d) => d && setFindState(d));
    void api.getStateSnapshot("extensions.state").then((d) => d && setExtensions(d.extensions));
    void api.getStateSnapshot("chat.state").then((d) => d && setChat(d));
    void api.getStateSnapshot("chat.userRequests").then((d) => d && setUserRequests(d.requests));
    const applyWindowState = (d: {
      isFullscreen: boolean;
      isHtmlFullscreen: boolean;
      isMaximized: boolean;
    }) => {
      if (prevWindowFullscreenRef.current && !d.isFullscreen) {
        setFocusMode(false);
      }
      prevWindowFullscreenRef.current = d.isFullscreen;
      lastSentViewportKeyRef.current = "";
      setWindowState(d);
    };

    void api.getStateSnapshot("window.state").then((d) => d && applyWindowState(d));
    void api.getStateSnapshot("browsetime.state").then((d) => d && setBrowseTime(d));
    void api.getStateSnapshot("update.state").then((d) => d && setUpdateState(d));
    void api.getStateSnapshot("profile.state").then((d) => d && setProfileState(d));

    const applyUiCommand = (cmd: {
      seq: number;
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
        | "omnibox-suggest-done";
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
    }) => {
      if (!cmd) return;
      if (cmd.kind === "sync-layout") {
        lastSentViewportKeyRef.current = "";
        setRelayoutTick((n) => n + 1);
      } else if (cmd.kind === "focus-omnibox") {
        setOmniboxFocused(true);
        requestAnimationFrame(() => {
          omniboxInputRef.current?.focus();
          omniboxInputRef.current?.select();
        });
      } else if (cmd.kind === "open-drawer") {
        if (cmd.drawer) {
          setActiveDrawer((d) => (d === cmd.drawer ? null : cmd.drawer!));
        }
      } else if (cmd.kind === "toggle-reader") {
        toggleReaderRef.current();
      } else if (cmd.kind === "open-find") {
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
      } else if (cmd.kind === "toggle-ai") {
        setShowAiSidebar((v) => !v);
      } else if (cmd.kind === "toggle-sidebar") {
        setSidebarCompact((v) => !v);
      } else if (cmd.kind === "toggle-focus") {
        toggleFocusRef.current();
      } else if (cmd.kind === "omnibox-suggest-done") {
        setOmniboxFocused(false);
        setSelectedSuggestIdx(-1);
        setRemoteSuggestions([]);
        omniboxInputRef.current?.blur();
      } else if (cmd.kind === "toggle-tab-layout") {
        setSettings((prev) => {
          const nextLayout = prev.tabLayout === "top" ? "left" : "top";
          void api.invoke("settings:update", { tabLayout: nextLayout });
          return { ...prev, tabLayout: nextLayout };
        });
      }
    };

    let pendingDelta: {
      sessionId: string;
      messageId: string;
      text: string;
      thinkingText?: string;
    } | null = null;
    let deltaRafId: number | null = null;

    const flushDelta = () => {
      deltaRafId = null;
      const delta = pendingDelta;
      pendingDelta = null;
      if (!delta) return;
      setChat((prev) => {
        if (prev.sessionId !== delta.sessionId) return prev;
        const idx = prev.messages.findIndex((m) => m.id === delta.messageId);
        if (idx === -1) return prev;
        const target = prev.messages[idx]!;
        if (
          target.text === delta.text &&
          target.thinkingText === delta.thinkingText
        ) {
          return prev;
        }
        const nextMessages = prev.messages.slice();
        nextMessages[idx] = {
          ...target,
          text: delta.text,
          ...(delta.thinkingText !== undefined
            ? { thinkingText: delta.thinkingText }
            : {}),
        };
        return {
          ...prev,
          messages: nextMessages,
        };
      });
    };

    const unsubs = [
      api.subscribeState("tabs.state", applyTabs),
      api.subscribeState("settings.state", setSettings),
      api.subscribeState("bookmarks.state", (d) => setBookmarks(d.bookmarks)),
      api.subscribeState("history.state", (d) => setHistory(d.history)),
      api.subscribeState("downloads.state", (d) => {
        for (const dl of d.downloads) {
          const prevState = prevDownloadsRef.current.get(dl.id);
          if (dl.state === "completed" && prevState === "progressing") {
            setCompletedDownloadToast(dl);
            if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
            toastTimerRef.current = setTimeout(() => {
              setCompletedDownloadToast(null);
            }, 6000);
          }
          prevDownloadsRef.current.set(dl.id, dl.state);
        }
        setDownloads(d.downloads);
      }),
      api.subscribeState("sessions.state", (d) => setSavedSessions(d.collections)),
      api.subscribeState("apps.state", (d) => setInstalledApps(d.apps)),
      api.subscribeState("mcp.connections", (d) => {
        if (d && Array.isArray(d.connections)) {
          setMcpConnections(d.connections);
        }
      }),
      api.subscribeState("memory.state", (d) => {
        if (d && Array.isArray(d.entries)) {
          setMemoryCount(d.entries.length);
        }
      }),
      api.subscribeState("adblock.state", setAdblock),
      api.subscribeState("vpn.state", setVpnState),
      api.subscribeState("find.state", setFindState),
      api.subscribeState("extensions.state", (d) => setExtensions(d.extensions)),
      api.subscribeState("chat.state", (nextChat) => {
        pendingDelta = null;
        if (deltaRafId !== null) {
          cancelAnimationFrame(deltaRafId);
          deltaRafId = null;
        }
        setChat(nextChat);
      }),
      api.subscribeState("chat.delta", (delta) => {
        pendingDelta = delta;
        if (deltaRafId === null) {
          deltaRafId = requestAnimationFrame(flushDelta);
        }
      }),
      api.subscribeState("chat.userRequests", (d) => setUserRequests(d.requests)),
      api.subscribeState("window.state", applyWindowState),
      api.subscribeState("ui.command", applyUiCommand),
      api.subscribeState("ui.keysound", (ev) => {
        if (mechanicalSoundEnabledRef.current) {
          playMechanicalKeySound(ev.phase, ev.key, ev.code);
        }
      }),
      api.subscribeState("browsetime.state", setBrowseTime),
      api.subscribeState("update.state", setUpdateState),
      api.subscribeState("smtc.state", setSmtcState),
      api.subscribeState("ytmusic.state", (d) => setYtMusicOpen(d.isOpen)),
      api.subscribeState("peek.state", setPeekState),
      api.subscribeState("vault.state", setVaultState),
      api.subscribeState("profile.state", (d) => {
        setProfileState(d);
        if (d.activeAccountId) {
          setQuickLoginAccountId((prev) =>
            prev && d.accounts.some((a) => a.id === prev) ? prev : d.activeAccountId!,
          );
        } else {
          setQuickLoginAccountId("");
        }
      }),
      api.subscribeState("permissions.state", (d) => {
        setPermissionsState(d);
        setRememberPermission(true);
      }),
    ];
    const onGlobalPointerDownCollapseNotches = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('[data-notch-trigger="true"]')) return;
      void api.invoke("notch:tools-hide", {});
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        lastSentViewportKeyRef.current = "";
        setRelayoutTick((n) => n + 1);
      }
    };
    window.addEventListener("pointerdown", onGlobalPointerDownCollapseNotches, true);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      if (deltaRafId !== null) {
        cancelAnimationFrame(deltaRafId);
        deltaRafId = null;
      }
      pendingDelta = null;
      window.removeEventListener("pointerdown", onGlobalPointerDownCollapseNotches, true);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      unsubs.forEach((u) => u());
    };
  }, []);

  // Play tactile mechanical key sounds for Browser UI inputs & pre-warm AudioContext for webpages
  useEffect(() => {
    warmUpMechanicalAudio();
    const onUnlock = () => {
      if (mechanicalSoundEnabledRef.current) warmUpMechanicalAudio();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!mechanicalSoundEnabledRef.current) return;
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      const path = typeof e.composedPath === "function" ? e.composedPath() : undefined;
      if (!isEditableInputElement(e.target, path) || !isTypingKeyForSound(e.key)) return;
      playMechanicalKeySound("down", e.key, e.code);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (!mechanicalSoundEnabledRef.current) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const path = typeof e.composedPath === "function" ? e.composedPath() : undefined;
      if (!isEditableInputElement(e.target, path) || !isTypingKeyForSound(e.key)) return;
      playMechanicalKeySound("up", e.key, e.code);
    };
    window.addEventListener("pointerdown", onUnlock, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    return () => {
      window.removeEventListener("pointerdown", onUnlock, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
    };
  }, []);

  // Smooth, quick theme-aware startup transition synced to first painted frame
  useEffect(() => {
    if (bootPhase !== "playing") return;
    let raf1: number | undefined;
    let raf2: number | undefined;
    let fadeTimer: number | undefined;
    let cancelled = false;

    const triggerFade = () => {
      if (cancelled) return;
      setBootPhase("fading");
    };

    const scheduleAfterPaint = () => {
      if (bootStartRef.current === null) {
        bootStartRef.current = performance.now();
      }
      const elapsed = performance.now() - bootStartRef.current;
      const minHoldMs = 1250;
      if (bootTabsLoaded && bootSettingsLoaded) {
        fadeTimer = window.setTimeout(triggerFade, Math.max(0, minHoldMs - elapsed));
      } else {
        fadeTimer = window.setTimeout(triggerFade, Math.max(minHoldMs, 3000 - elapsed));
      }
    };

    if (bootStartRef.current !== null) {
      scheduleAfterPaint();
    } else {
      raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(scheduleAfterPaint);
      });
    }

    return () => {
      cancelled = true;
      if (raf1 !== undefined) window.cancelAnimationFrame(raf1);
      if (raf2 !== undefined) window.cancelAnimationFrame(raf2);
      if (fadeTimer !== undefined) window.clearTimeout(fadeTimer);
    };
  }, [bootTabsLoaded, bootSettingsLoaded, bootPhase]);

  // Complete the splash fade in its own effect so switching to "fading" never cancels doneTimer.
  useEffect(() => {
    if (bootPhase !== "fading") return;
    const doneTimer = window.setTimeout(() => setBootPhase("done"), 400);
    return () => window.clearTimeout(doneTimer);
  }, [bootPhase]);

  // Theme & Accent synchronization (shared mathematical source of truth with main process + <head>)
  useEffect(() => {
    const root = document.documentElement;
    const tok = computeVizzardThemeTokens({
      theme: settings.theme,
      accentPreset: settings.accentPreset,
      customAccentHex: settings.customAccentHex,
    });
    root.dataset.theme = tok.theme;
    root.dataset.accent = tok.accent;
    root.style.setProperty("--accent", tok.activeHex);
    root.style.setProperty("--accent-rgb", tok.rgb);
    root.style.setProperty("--accent-soft", `rgba(${tok.rgb}, 0.16)`);
    root.style.setProperty("--accent-secondary", tok.secondaryHex);
    root.style.setProperty("--accent-secondary-rgb", tok.srgb);
    root.style.setProperty(
      "--accent-gradient",
      `linear-gradient(135deg, ${tok.activeHex}, ${tok.secondaryHex})`,
    );
    root.style.setProperty("--bg-sidebar", tok.chromeHex);
    root.style.setProperty("--bg-canvas", tok.chromeHex);
    root.style.setProperty("--bg-surface", tok.surfaceHex);
    root.style.setProperty("--uxp-bg-base", tok.chromeHex);
    root.style.setProperty("--uxp-bg-top", tok.chromeHex);
    root.style.setProperty("--uxp-bg-bottom", tok.chromeHex);
    root.style.setProperty("--border-default", tok.borderDefault);
    root.style.backgroundColor = tok.chromeHex;
    root.dataset.accentMode = "solid";
    try {
      window.localStorage.setItem("vizzard:theme-bootstrap-v1", JSON.stringify(tok));
    } catch {
      // Ignore storage quota / private-context write restrictions
    }
  }, [settings.theme, settings.accentPreset, settings.customAccentHex]);

  // Sync workspace network draft fields when settings update
  useEffect(() => {
    const net = settings.networkConfig;
    setProxyModeDraft(net?.proxyMode ?? "direct");
    setProxyRulesDraft(net?.proxyRules ?? "");
    setProxyBypassDraft(net?.proxyBypassRules ?? "localhost,127.0.0.1,<local>");
    setDohPresetDraft(net?.dohPreset ?? "system");
    setDohCustomDraft(net?.dohCustomUrl ?? "");
    if (typeof net?.vpnKillSwitch === "boolean") setVpnKillSwitchDraft(net.vpnKillSwitch);
    if (typeof net?.vpnWebRtcStrict === "boolean") setVpnWebRtcStrictDraft(net.vpnWebRtcStrict);
    setVpnExitCountryDraft(net?.vpnExitCountry ?? "");
    setVpnTorBridgeDraft(net?.torBridgeMode ?? "none");
  }, [
    settings.networkConfig?.proxyMode,
    settings.networkConfig?.proxyRules,
    settings.networkConfig?.proxyBypassRules,
    settings.networkConfig?.dohPreset,
    settings.networkConfig?.dohCustomUrl,
    settings.networkConfig?.vpnKillSwitch,
    settings.networkConfig?.vpnWebRtcStrict,
    settings.networkConfig?.vpnExitCountry,
    settings.networkConfig?.torBridgeMode,
  ]);

  const effectiveWsForVpn = incognitoActive ? "__incognito__" : activeWorkspaceId;
  const activeVpnStatus = vpnState.workspaces[effectiveWsForVpn] ?? {
    workspaceId: effectiveWsForVpn,
    backend: "off" as VpnBackendKind,
    phase: "disconnected" as const,
    killSwitchActive: false,
    killSwitchBlockedCount: 0,
    webrtcStrict: true,
    circuitEpoch: 0,
  };

  const formatVpnError = (err: unknown): string => {
    const raw = err instanceof Error ? err.message : String(err);
    return raw
      .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, "")
      .trim();
  };

  const handleVpnConnect = async (mode: VpnBackendKind, profileId?: string) => {
    setVpnBusy(true);
    setVpnNote("");
    try {
      await api.invoke("vpn:connect", {
        mode,
        profileId,
        exitCountry: mode === "tor" ? vpnExitCountryDraft : undefined,
        killSwitch: vpnKillSwitchDraft,
        webrtcStrict: vpnWebRtcStrictDraft,
        torBridgeMode: mode === "tor" ? vpnTorBridgeDraft : undefined,
      });
      setVpnLeakReport(null);
      setVpnNote(
        mode === "tor"
          ? "Anonymous Tor mode connected."
          : mode === "warp"
            ? "Fast Shield VPN is protecting this workspace."
            : "WireGuard VPN connected.",
      );
    } catch (err) {
      setVpnNote(formatVpnError(err));
    } finally {
      setVpnBusy(false);
    }
  };

  const handleVpnDisconnect = async () => {
    setVpnBusy(true);
    setVpnNote("");
    try {
      await api.invoke("vpn:disconnect", {});
      setVpnLeakReport(null);
      setVpnNote("VPN disconnected.");
    } catch (err) {
      setVpnNote(formatVpnError(err));
    } finally {
      setVpnBusy(false);
    }
  };

  const handleRunLeakCheck = async () => {
    setVpnBusy(true);
    setVpnNote("");
    try {
      const report = (await api.invoke("vpn:check-leaks", {})) as VpnLeakCheckResult;
      setVpnLeakReport(report);
    } catch (err) {
      setVpnNote(formatVpnError(err));
    } finally {
      setVpnBusy(false);
    }
  };

  const renderTabErrorCard = (targetTab: TabSnapshot) => {
    const info = targetTab.errorInfo;
    if (!info) return null;
    const isHttpsGate = info.errorCode === "HTTPS_ONLY_UPGRADE_FAILED" && Boolean(info.httpsOnlyFallbackUrl);
    return (
      <div className="internal-page">
        <div className="card" style={{ borderColor: "rgba(248, 113, 113, 0.45)" }}>
          <div style={{ fontSize: 11, color: "var(--danger)" }}>{info.errorCode}</div>
          <h2>{info.title}</h2>
          <p style={{ color: "var(--text-secondary)", lineHeight: 1.5 }}>{info.description}</p>
          {info.suggestions.length > 0 && (
            <ul style={{ paddingLeft: 18, color: "var(--text-muted)", fontSize: 12 }}>
              {info.suggestions.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
          )}
          <div style={{ display: "flex", gap: 8, marginTop: 6, flexWrap: "wrap" }}>
            {isHttpsGate ? (
              <>
                <button
                  className="pill-btn primary"
                  onClick={() => {
                    if (targetTab.canGoBack) {
                      void api.invoke("tabs:back", { tabId: targetTab.id });
                    } else {
                      navigateActive("vizzard://newtab");
                    }
                  }}
                >
                  Back to Safety
                </button>
                <button
                  className="pill-btn warn"
                  onClick={() =>
                    void api.invoke("tabs:allow-http-once", {
                      tabId: targetTab.id,
                      url: info.httpsOnlyFallbackUrl!,
                    })
                  }
                >
                  Continue to HTTP anyway (Unsafe)
                </button>
              </>
            ) : (
              <>
                <button
                  className="pill-btn primary"
                  onClick={() =>
                    void api.invoke("tabs:navigate", {
                      tabId: targetTab.id,
                      input: info.failedUrl,
                    })
                  }
                >
                  Retry Page
                </button>
                <button
                  className="pill-btn"
                  onClick={() => navigateActive("vizzard://newtab")}
                >
                  Back to New Tab
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    );
  };

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? null,
    [tabs, activeTabId],
  );

  // Sync omnibox text with active tab when unfocused (keep New Tab clean for placeholder)
  useEffect(() => {
    if (!omniboxFocused) {
      if (activeTab) {
        setOmniboxText(activeTab.url === "vizzard://newtab" ? "" : activeTab.url);
      } else {
        setOmniboxText("");
      }
    }
  }, [activeTab?.id, activeTab?.url, omniboxFocused]);

  // Live remote search suggestions debounced cleanly
  useEffect(() => {
    setSelectedSuggestIdx(-1);
    if (!omniboxFocused) {
      setRemoteSuggestions([]);
      return;
    }
    const q = omniboxText.trim();
    if (!q || q.startsWith("vizzard://")) {
      setRemoteSuggestions([]);
      return;
    }
    const timer = setTimeout(() => {
      void api
        .invoke("search:suggest", { query: q, engine: settings.searchEngine })
        .then((res) => {
          if (Array.isArray(res)) setRemoteSuggestions(res as string[]);
        });
    }, 160);
    return () => clearTimeout(timer);
  }, [omniboxText, omniboxFocused, settings.searchEngine]);

  const workspaceTabs = useMemo(
    () => tabs.filter((t) => t.workspaceId === activeWorkspaceId),
    [tabs, activeWorkspaceId],
  );

  // Companion Chat views (`vizzard://chat`) belong in the Chats section rather than the Tabs strip/list
  const visibleWorkspaceTabs = useMemo(
    () => workspaceTabs.filter((t) => !t.url.startsWith("vizzard://chat")),
    [workspaceTabs],
  );

  const tabCountsByWorkspace = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const t of tabs) {
      if (t.url.startsWith("vizzard://chat")) continue;
      counts[t.workspaceId] = (counts[t.workspaceId] ?? 0) + 1;
    }
    return counts;
  }, [tabs]);

  const [omniboxAdaptiveBoosts, setOmniboxAdaptiveBoosts] = useState<Record<string, number>>({});

  useEffect(() => {
    const q = omniboxText.trim();
    if (!omniboxFocused || !q || q.startsWith("vizzard://")) {
      setOmniboxAdaptiveBoosts({});
      return;
    }
    let cancelled = false;
    void api
      .invoke("omnibox:get-boosts", { query: q, limit: 10 })
      .then((res) => {
        if (!cancelled && res && typeof res === "object") {
          setOmniboxAdaptiveBoosts(res as Record<string, number>);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [omniboxFocused, omniboxText]);

  const combinedSuggestions = useMemo(
    () =>
      omniboxFocused
        ? buildCombinedSuggestions({
            query: omniboxText,
            tabs: workspaceTabs,
            activeTabId,
            history,
            bookmarks,
            remoteSuggestions,
            adaptiveBoosts: omniboxAdaptiveBoosts,
            limit: 8,
          })
        : [],
    [omniboxFocused, omniboxText, workspaceTabs, activeTabId, history, bookmarks, remoteSuggestions, omniboxAdaptiveBoosts],
  );

  const isActiveBookmarked = useMemo(
    () => Boolean(activeTab && bookmarks.some((b) => b.url === activeTab.url)),
    [activeTab?.url, bookmarks],
  );

  const groupedTabs = useMemo(
    () =>
      groupedTabIds
        .map((id) => tabs.find((t) => t.id === id))
        .filter((t): t is TabSnapshot => Boolean(t)),
    [groupedTabIds, tabs],
  );
  const isGrouped = groupedTabs.length >= 2;

  const lastSentViewportKeyRef = useRef<string>("");
  const isInternalRoute = Boolean(activeTab?.url.startsWith("vizzard://"));
  const hasSuggestions = combinedSuggestions.length > 0;
  const isTopTabs = settings.tabLayout === "top";
  const updateBannerVisible = Boolean(
    (updateState.status === "available" &&
      updateState.latestVersion &&
      updateState.dismissedVersion !== updateState.latestVersion) ||
      updateState.status === "downloading" ||
      updateState.status === "installing" ||
      (updateState.status === "error" && Boolean(updateState.error)),
  );

  const hasActiveError = Boolean(activeTab?.errorInfo);

  // Preload Koda blink sprite frames once so swapping open/half/closed never flickers
  useEffect(() => {
    for (const src of [kodaBustOpen, kodaBustHalf, kodaBustClosed]) {
      const img = new Image();
      img.src = src;
    }
  }, []);

  // Natural straight-looking blink animation for rendered 3D Koda chat button when sidepanel is closed
  useEffect(() => {
    if (showAiSidebar || windowState.isHtmlFullscreen) {
      setKodaBlinkFrame(0);
      return;
    }
    let cancelled = false;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const scheduleTimeout = (fn: () => void, ms: number) => {
      const id = setTimeout(() => {
        timers.delete(id);
        if (!cancelled) fn();
      }, ms);
      timers.add(id);
    };
    const triggerBlink = () => {
      setKodaBlinkFrame(1);
      scheduleTimeout(() => setKodaBlinkFrame(2), 46);
      scheduleTimeout(() => setKodaBlinkFrame(1), 126);
      scheduleTimeout(() => {
        setKodaBlinkFrame(0);
        scheduleNext();
      }, 172);
    };
    const scheduleNext = () => {
      const waitMs = 3100 + Math.round(Math.random() * 1400);
      scheduleTimeout(triggerBlink, waitMs);
    };
    scheduleNext();
    return () => {
      cancelled = true;
      for (const id of timers) clearTimeout(id);
      timers.clear();
    };
  }, [showAiSidebar, windowState.isHtmlFullscreen]);

  const isWelcomeStoryVisible =
    welcomeStoryManualOpen ||
    (!isIncognitoWorkspace(activeWorkspaceId) &&
      !pendingWorkspaceSetup &&
      settings.welcomeStoryCompleted === false &&
      !welcomeStoryDismissedWs[activeWorkspaceId]);

  useEffect(() => {
    const onOpenWelcome = () => setWelcomeStoryManualOpen(true);
    const onOpenSidebar = () => setShowAiSidebar(true);
    window.addEventListener("vizzard:open-welcome-story", onOpenWelcome);
    window.addEventListener("vizzard:open-ai-sidebar", onOpenSidebar);
    return () => {
      window.removeEventListener("vizzard:open-welcome-story", onOpenWelcome);
      window.removeEventListener("vizzard:open-ai-sidebar", onOpenSidebar);
    };
  }, []);

  // Sync exact WebContentsView bounds with layout without overlapping Chrome chrome
  useEffect(() => {
    let rafId = 0;
    // Reset cached key so bounds are always re-sent when this effect re-runs
    // (e.g. after setup modal closes, pendingWorkspaceSetup changes).
    lastSentViewportKeyRef.current = "";
    const toRect = (r: DOMRect) => ({
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
    });

    const hideViewsForBoot = bootPhase !== "done" || isWelcomeStoryVisible;
    const measureViewportRects = () => {
      if (isGrouped) {
        const panes = groupedTabs
          .map((_, idx) => paneViewportRefs.current[idx]?.getBoundingClientRect())
          .filter((r): r is DOMRect => Boolean(r))
          .map(toRect)
          .filter((r) => r.width >= 40 && r.height >= 40);
        if (panes.length === 0) return null;
        return { primary: panes[0], secondary: panes[1] ?? null, panes };
      }
      const pEl = primaryViewportRef.current;
      if (!pEl) return null;
      const primary = toRect(pEl.getBoundingClientRect());
      if (primary.width < 40 || primary.height < 40) return null;
      const s = secondaryViewportRef.current?.getBoundingClientRect() ?? null;
      const secondary = s ? toRect(s) : null;
      return { primary, secondary, panes: [] as ReturnType<typeof toRect>[] };
    };

    const flushViewportPayload = () => {
      if (viewportIpcInFlightRef.current) return;
      const next = queuedViewportPayloadRef.current;
      if (!next) return;
      queuedViewportPayloadRef.current = null;
      viewportIpcInFlightRef.current = true;
      void api
        .invoke("tabs:set-viewport", next)
        .catch(() => {})
        .finally(() => {
          viewportIpcInFlightRef.current = false;
          if (queuedViewportPayloadRef.current) {
            flushViewportPayload();
          }
        });
    };

    const sendBoundsNow = () => {
      const measured = measureViewportRects();
      if (!measured) return;
      const { primary, secondary, panes } = measured;
      const key = panes.length > 0
        ? `${hideViewsForBoot ? "H" : "V"}|${panes.map((r) => `${r.x},${r.y},${r.width},${r.height}`).join("|")}`
        : `${hideViewsForBoot ? "H" : "V"}|${primary.x},${primary.y},${primary.width},${primary.height}|${secondary ? `${secondary.x},${secondary.y},${secondary.width},${secondary.height}` : "none"}`;
      if (key === lastSentViewportKeyRef.current) return;
      lastSentViewportKeyRef.current = key;
      // Latest-wins IPC coalescing: never queue stale intermediate frames behind a slow paint
      queuedViewportPayloadRef.current = {
        primary,
        secondary,
        panes,
        hidden: hideViewsForBoot,
      };
      flushViewportPayload();
    };

    const scheduleBounds = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        sendBoundsNow();
      });
    };

    // Send initial rect immediately on layout commit
    sendBoundsNow();

    // Track animated shell toggles (aiSidebarOpenAnim fires once when the CSS transition begins)
    const groupRatioKey = `${groupRatios.col.toFixed(3)},${groupRatios.row.toFixed(3)}`;
    const groupIdsKey = groupedTabIds.join(",");
    const groupAnimKey = isGrouped ? `${groupLayout}|${groupIdsKey}|${groupRatioKey}` : "";
    const groupChanged =
      isGrouped &&
      prevGroupAnimKeyRef.current !== "" &&
      prevGroupAnimKeyRef.current !== groupAnimKey;
    const prevGroupRatios = { ...prevRenderedGroupRatiosRef.current };
    const ratioChanged =
      groupChanged &&
      !resizeState &&
      (Math.abs(prevGroupRatios.col - groupRatios.col) > 0.002 ||
        Math.abs(prevGroupRatios.row - groupRatios.row) > 0.002);
    prevGroupAnimKeyRef.current = groupAnimKey;

    const animLayoutSig = [
      sidebarCompact ? 1 : 0,
      aiSidebarOpenAnim ? 1 : 0,
      focusMode ? 1 : 0,
      isGrouped ? 1 : 0,
      groupLayout,
      groupIdsKey,
      groupRatioKey,
      splitTabId ?? "",
      settings.tabLayout,
      settings.showBookmarksBar ? 1 : 0,
      windowState.isHtmlFullscreen ? 1 : 0,
    ].join("|");
    const shouldPump =
      prevAnimLayoutSigRef.current !== "" &&
      prevAnimLayoutSigRef.current !== animLayoutSig;
    prevAnimLayoutSigRef.current = animLayoutSig;

    // Direct 60/120fps rAF loop calling sendBoundsNow() with ZERO nested rAF cancellation
    // so live WebContentsView(s) step smoothly pixel-by-pixel synced with CSS transitions & group resizes.
    let pumpActive = shouldPump;
    let pumpRaf = 0;
    const settleTimers: number[] = [];
    if (groupChanged && groupedStageRef.current) {
      const stageEl = groupedStageRef.current;
      stageEl.classList.remove("is-group-transitioning");
      void stageEl.offsetWidth;
      stageEl.classList.add("is-group-transitioning");
      if (groupSettleTimerRef.current) {
        window.clearTimeout(groupSettleTimerRef.current);
      }
      groupSettleTimerRef.current = window.setTimeout(() => {
        groupedStageRef.current?.classList.remove("is-group-transitioning");
        groupSettleTimerRef.current = null;
      }, 380);
    }
    if (shouldPump) {
      const pumpStart = performance.now();
      const durationMs = groupChanged ? 360 : 420;
      const easeOutQuart = (t: number) => 1 - Math.pow(1 - t, 4);
      const targetCol = groupRatios.col;
      const targetRow = groupRatios.row;
      const applyGroupInterpolatedVars = (progress: number) => {
        if (!ratioChanged) return;
        const stageEl = groupedStageRef.current;
        if (!stageEl) return;
        const eased = easeOutQuart(progress);
        const curCol = prevGroupRatios.col + (targetCol - prevGroupRatios.col) * eased;
        const curRow = prevGroupRatios.row + (targetRow - prevGroupRatios.row) * eased;
        stageEl.style.setProperty("--group-col", `${(curCol * 100).toFixed(2)}%`);
        stageEl.style.setProperty("--group-row", `${(curRow * 100).toFixed(2)}%`);
        if (colResizerRef.current) {
          const isFocusRight = groupLayout === "focus-right";
          const pct = (isFocusRight ? 1 - curCol : curCol) * 100;
          colResizerRef.current.style.left = `calc(${pct.toFixed(2)}% - 5px)`;
        }
        if (rowResizerRef.current) {
          rowResizerRef.current.style.top = `calc(${(curRow * 100).toFixed(2)}% - 5px)`;
        }
        prevRenderedGroupRatiosRef.current = { col: curCol, row: curRow };
      };
      if (ratioChanged) {
        applyGroupInterpolatedVars(0);
      }
      const pumpFrame = () => {
        if (!pumpActive) return;
        const elapsed = performance.now() - pumpStart;
        const progress = Math.min(1, elapsed / durationMs);
        applyGroupInterpolatedVars(progress);
        sendBoundsNow();
        if (elapsed < durationMs) {
          pumpRaf = requestAnimationFrame(pumpFrame);
        } else {
          prevRenderedGroupRatiosRef.current = { col: targetCol, row: targetRow };
        }
      };
      pumpRaf = requestAnimationFrame(pumpFrame);
      settleTimers.push(
        window.setTimeout(() => {
          applyGroupInterpolatedVars(1);
          sendBoundsNow();
        }, 360),
        window.setTimeout(() => {
          prevRenderedGroupRatiosRef.current = { col: targetCol, row: targetRow };
          lastSentViewportKeyRef.current = "";
          sendBoundsNow();
        }, 440),
      );
    } else if (!resizeState) {
      prevRenderedGroupRatiosRef.current = { col: groupRatios.col, row: groupRatios.row };
    }
    const obs = new ResizeObserver(scheduleBounds);
    if (viewportStageRef.current) obs.observe(viewportStageRef.current);
    if (primaryViewportRef.current) obs.observe(primaryViewportRef.current);
    if (secondaryViewportRef.current) obs.observe(secondaryViewportRef.current);
    paneViewportRefs.current.forEach((el) => {
      if (el) obs.observe(el);
    });
    window.addEventListener("resize", scheduleBounds);
    return () => {
      pumpActive = false;
      if (pumpRaf) cancelAnimationFrame(pumpRaf);
      if (rafId) cancelAnimationFrame(rafId);
      for (const timer of settleTimers) window.clearTimeout(timer);
      obs.disconnect();
      window.removeEventListener("resize", scheduleBounds);
    };
  }, [
    sidebarCompact,
    showAiSidebar,
    aiSidebarOpenAnim,
    showSmtc,
    splitTabId,
    isGrouped,
    groupedTabIds,
    groupLayout,
    groupRatios.col,
    groupRatios.row,
    activeDrawer,
    findState.visible,
    hasSuggestions,
    omniboxFocused,
    activeTab?.effectiveMode,
    isInternalRoute,
    hasActiveError,
    settings.showBookmarksBar,
    settings.tabLayout,
    updateBannerVisible,
    windowState.isFullscreen,
    windowState.isMaximized,
    windowState.isHtmlFullscreen,
    relayoutTick,
    focusMode,
    // Re-push bounds when setup modal closes — ResizeObserver won't fire
    // because viewport div size doesn't change, leaving new tab at 0x0.
    pendingWorkspaceSetup,
    isWelcomeStoryVisible,
    vaultState.pendingSave?.id,
    profileState.quickLoginPrompt?.tabId,
    profileState.quickLoginPrompt?.origin,
    activeGoogleAccount?.id,
    permissionsState.pendingPrompt?.id,
    completedDownloadToast?.id,
    activeTab?.isInPip,
    bootPhase,
  ]);

  // Sync Link Peek WebContentsView bounds & Escape-to-close
  useEffect(() => {
    if (!peekState.isOpen) return;
    const syncPeek = () => {
      const el = peekViewportRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      void api.invoke("peek:set-bounds", {
        rect: {
          x: Math.round(r.left),
          y: Math.round(r.top),
          width: Math.round(r.width),
          height: Math.round(r.height),
        },
      });
    };
    const raf = requestAnimationFrame(syncPeek);
    const obs = new ResizeObserver(syncPeek);
    if (peekViewportRef.current) obs.observe(peekViewportRef.current);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        void api.invoke("peek:close", {});
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(raf);
      obs.disconnect();
      window.removeEventListener("keydown", onKey);
    };
  }, [peekState.isOpen]);

  useEffect(() => {
    let previewSeq = 0;
    const onModalOverlay = (ev: Event) => {
      const open = Boolean((ev as CustomEvent<{ open?: boolean }>).detail?.open);
      const prev = modalOverlayCountRef.current;
      const next = Math.max(0, prev + (open ? 1 : -1));
      modalOverlayCountRef.current = next;
      if (prev === 0 && next > 0) {
        const seq = ++previewSeq;
        void api
          ?.invoke("tabs:drag-preview-start", {})
          .then((res) => {
            const thumbs = (res as { thumbnails?: Record<string, string> })?.thumbnails ?? {};
            if (seq === previewSeq && modalOverlayCountRef.current > 0) {
              setModalBackdropThumbs(thumbs);
            }
          })
          .catch(() => {});
      } else if (prev > 0 && next === 0) {
        previewSeq++;
        setModalBackdropThumbs(null);
        void api?.invoke("tabs:drag-preview-end", {}).catch(() => {});
      }
    };
    window.addEventListener("vizzard:modal-overlay", onModalOverlay);
    return () => {
      previewSeq++;
      window.removeEventListener("vizzard:modal-overlay", onModalOverlay);
      if (modalOverlayCountRef.current > 0) {
        modalOverlayCountRef.current = 0;
        setModalBackdropThumbs(null);
        void api?.invoke("tabs:drag-preview-end", {}).catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    syncCompanionFramesToMain(activeCompanionVar);
    return subscribeCompanionVariant((nextVar) => {
      setActiveCompanionVar(nextVar);
      syncCompanionFramesToMain(nextVar);
    });
  }, [activeCompanionVar]);

  const audibleTabs = useMemo(
    () =>
      tabs.filter(
        (t) => t.isAudible || t.isAudioMuted || t.isInPip || (t.volume !== undefined && t.volume < 0.99),
      ),
    [tabs],
  );

  const downloadSummary = useMemo(() => {
    const active = downloads.filter((d) => d.state === "progressing");
    if (active.length === 0) return { activeCount: 0, progress: 0 };
    const total = active.reduce((acc, d) => acc + Math.max(0, d.totalBytes), 0);
    const received = active.reduce((acc, d) => acc + Math.max(0, d.receivedBytes), 0);
    const progress = total > 0 ? Math.min(1, received / total) : 0.35;
    return { activeCount: active.length, progress };
  }, [downloads]);

  const activeOriginVaultEntries = useMemo(() => {
    if (!activeTab || activeTab.url.startsWith("vizzard://")) return [];
    try {
      const origin = new URL(activeTab.url).origin;
      return vaultState.entries.filter((e) => e.origin === origin);
    } catch {
      return [];
    }
  }, [activeTab?.url, vaultState.entries]);

  const hideTabHoverPreviewNow = () => {
    if (hoverShowTimerRef.current) {
      clearTimeout(hoverShowTimerRef.current);
      hoverShowTimerRef.current = null;
    }
    if (hoverHideTimerRef.current) {
      clearTimeout(hoverHideTimerRef.current);
      hoverHideTimerRef.current = null;
    }
    if (hoverPreviewActiveRef.current) {
      hoverPreviewActiveRef.current = false;
      void api.invoke("tabs:hover-preview-hide", {});
    }
  };

  const scheduleTabHoverPreview = (
    target: { tabId?: string; groupId?: string },
    anchorEl: HTMLElement | null,
    placement: "right" | "bottom" = "right",
  ) => {
    if (!anchorEl || dragStateRef.current || peekState.isOpen) return;
    if (hoverHideTimerRef.current) {
      clearTimeout(hoverHideTimerRef.current);
      hoverHideTimerRef.current = null;
    }
    if (hoverShowTimerRef.current) {
      clearTimeout(hoverShowTimerRef.current);
      hoverShowTimerRef.current = null;
    }
    const r = anchorEl.getBoundingClientRect();
    const anchorRect = {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
    const triggerShow = () => {
      if (dragStateRef.current) return;
      hoverPreviewActiveRef.current = true;
      void api.invoke("tabs:hover-preview-show", {
        ...target,
        anchorRect,
        placement,
      });
    };

    if (hoverPreviewActiveRef.current) {
      triggerShow();
    } else {
      hoverShowTimerRef.current = setTimeout(() => {
        hoverShowTimerRef.current = null;
        triggerShow();
      }, 90);
    }
  };

  const cancelTabHoverPreview = () => {
    if (hoverShowTimerRef.current) {
      clearTimeout(hoverShowTimerRef.current);
      hoverShowTimerRef.current = null;
    }
    if (!hoverPreviewActiveRef.current || hoverHideTimerRef.current) return;
    hoverHideTimerRef.current = setTimeout(() => {
      hoverHideTimerRef.current = null;
      if (hoverPreviewActiveRef.current) {
        hoverPreviewActiveRef.current = false;
        void api.invoke("tabs:hover-preview-hide", {});
      }
    }, 65);
  };

  useEffect(() => {
    const onWinBlur = () => hideTabHoverPreviewNow();
    window.addEventListener("blur", onWinBlur);
    return () => {
      window.removeEventListener("blur", onWinBlur);
      hideTabHoverPreviewNow();
    };
  }, []);

  // Sidebar / Pane-header Drag-and-Drop to Reorder Tabs or Group Tabs (up to 4 simultaneous tabs)
  const beginTabDrag = (tabId: string, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    hideTabHoverPreviewNow();
    dragCoordsRef.current = { x: e.clientX, y: e.clientY };
    setDragState({
      tabId,
      startX: e.clientX,
      startY: e.clientY,
      active: false,
      thumbnails: {},
      hoveredTargetId: null,
      reorderTarget: null,
    });
  };

  useEffect(() => {
    if (!dragState) return;
    let previewRequested = false;
    let ghostRaf = 0;

    const hitTestReorderTarget = (
      clientX: number,
      clientY: number,
      draggedTabId: string,
    ): { targetTabId: string; position: "before" | "after" } | null => {
      const stage = viewportStageRef.current;
      if (stage) {
        const sRect = stage.getBoundingClientRect();
        if (isTopTabs) {
          if (clientY >= sRect.top - 4) return null;
        } else if (clientX >= sRect.left - 4) {
          return null;
        }
      }
      const els = Array.from(document.querySelectorAll<HTMLElement>("[data-reorder-tab-id]"));
      for (const el of els) {
        const tid = el.dataset.reorderTabId;
        if (!tid || tid === draggedTabId) continue;
        const r = el.getBoundingClientRect();
        if (isTopTabs) {
          if (
            clientX >= r.left - 4 &&
            clientX <= r.right + 4 &&
            clientY >= r.top - 8 &&
            clientY <= r.bottom + 8
          ) {
            const position = clientX < r.left + r.width / 2 ? "before" : "after";
            return { targetTabId: tid, position };
          }
        } else if (clientY >= r.top - 4 && clientY <= r.bottom + 4) {
          const position = clientY < r.top + r.height / 2 ? "before" : "after";
          return { targetTabId: tid, position };
        }
      }
      return null;
    };

    const hitTestTarget = (clientX: number, clientY: number, tabId: string): string | null => {
      const stage = viewportStageRef.current;
      if (!stage) return null;
      const rect = stage.getBoundingClientRect();
      if (
        clientX < rect.left ||
        clientX > rect.right ||
        clientY < rect.top ||
        clientY > rect.bottom
      ) {
        return null;
      }
      const px = ((clientX - rect.left) / rect.width) * 100;
      const py = ((clientY - rect.top) / rect.height) * 100;
      const inGroup = groupedTabIds.includes(tabId);
      const targets = computeSnapTargets(groupedTabs.length, inGroup);
      const hit = targets.find(
        (t) =>
          px >= t.rectPct.left &&
          px <= t.rectPct.left + t.rectPct.width &&
          py >= t.rectPct.top &&
          py <= t.rectPct.top + t.rectPct.height,
      );
      return hit?.id ?? null;
    };

    const syncGhostPosition = () => {
      ghostRaf = 0;
      const el = dragGhostRef.current;
      if (el) {
        el.style.transform = `translate3d(${dragCoordsRef.current.x + 12}px, ${dragCoordsRef.current.y + 12}px, 0)`;
      }
    };

    const onMove = (ev: PointerEvent) => {
      const cur = dragStateRef.current;
      if (!cur) return;
      dragCoordsRef.current = { x: ev.clientX, y: ev.clientY };
      const dist = Math.hypot(ev.clientX - cur.startX, ev.clientY - cur.startY);
      if (!cur.active && dist < 6) return;

      document.body.classList.add("is-dragging-tab");
      if (!ghostRaf) {
        ghostRaf = requestAnimationFrame(syncGhostPosition);
      }

      const reorderTarget = hitTestReorderTarget(ev.clientX, ev.clientY, cur.tabId);
      const hoveredTargetId = reorderTarget ? null : hitTestTarget(ev.clientX, ev.clientY, cur.tabId);

      if (hoveredTargetId && !previewRequested) {
        previewRequested = true;
        void api.invoke("tabs:drag-preview-start", {}).then((res) => {
          const thumbs = (res as { thumbnails?: Record<string, string> })?.thumbnails ?? {};
          setDragState((prev) => (prev ? { ...prev, thumbnails: thumbs } : null));
        });
      } else if (!hoveredTargetId && previewRequested && reorderTarget) {
        previewRequested = false;
        void api.invoke("tabs:drag-preview-end", {});
      }

      const reorderChanged =
        (reorderTarget?.targetTabId ?? null) !== (cur.reorderTarget?.targetTabId ?? null) ||
        (reorderTarget?.position ?? null) !== (cur.reorderTarget?.position ?? null);

      if (!cur.active || hoveredTargetId !== cur.hoveredTargetId || reorderChanged) {
        setDragState((prev) =>
          prev ? { ...prev, active: true, hoveredTargetId, reorderTarget } : null,
        );
      }
    };

    const finishDrag = (commit: boolean) => {
      if (ghostRaf) {
        cancelAnimationFrame(ghostRaf);
        ghostRaf = 0;
      }
      document.body.classList.remove("is-dragging-tab");
      const cur = dragStateRef.current;
      setDragState(null);
      if (!cur?.active) return;
      if (previewRequested) {
        void api.invoke("tabs:drag-preview-end", {});
      }
      if (commit && cur.reorderTarget) {
        void api.invoke("tabs:reorder", {
          tabId: cur.tabId,
          targetTabId: cur.reorderTarget.targetTabId,
          position: cur.reorderTarget.position,
        });
        return;
      }
      if (commit && cur.hoveredTargetId) {
        const inGroup = groupedTabIds.includes(cur.tabId);
        const targets = computeSnapTargets(groupedTabs.length, inGroup);
        const target = targets.find((t) => t.id === cur.hoveredTargetId);
        if (target) {
          void api.invoke("tabs:group-add", {
            tabId: cur.tabId,
            targetSlot: target.targetSlot,
            position: target.position,
          });
        }
      }
    };

    const onUp = () => finishDrag(true);
    const onCancel = () => finishDrag(false);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") finishDrag(false);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey);
    return () => {
      if (ghostRaf) cancelAnimationFrame(ghostRaf);
      document.body.classList.remove("is-dragging-tab");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey);
    };
  }, [Boolean(dragState), groupedTabIds, groupedTabs.length, isTopTabs]);

  const [resizeState, setResizeState] = useState<{
    axis: "col" | "row";
    thumbnails: Record<string, string>;
  } | null>(null);
  const liveResizeRatiosRef = useRef<{ col: number; row: number }>({ col: 0.5, row: 0.5 });

  const startPaneResize = (axis: "col" | "row", resolvedLayout: string, e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    hideTabHoverPreviewNow();
    const stage = groupedStageRef.current ?? viewportStageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();

    liveResizeRatiosRef.current = { col: groupRatios.col, row: groupRatios.row };
    const targetRatios = { col: groupRatios.col, row: groupRatios.row };
    const renderedRatios = { col: groupRatios.col, row: groupRatios.row };
    setResizeState({ axis, thumbnails: {} });
    document.body.classList.add("is-resizing-panes");

    void api.invoke("tabs:drag-preview-start", {}).then((res) => {
      const thumbs = (res as { thumbnails?: Record<string, string> })?.thumbnails ?? {};
      setResizeState((prev) => (prev ? { ...prev, thumbnails: thumbs } : null));
    });

    let rafId = 0;
    const applyLiveCss = () => {
      rafId = 0;
      const dCol = targetRatios.col - renderedRatios.col;
      const dRow = targetRatios.row - renderedRatios.row;
      // Gradual, silky momentum interpolation instead of harsh 1:1 jumps
      if (Math.abs(dCol) > 0.0005) {
        renderedRatios.col += dCol * 0.34;
      } else {
        renderedRatios.col = targetRatios.col;
      }
      if (Math.abs(dRow) > 0.0005) {
        renderedRatios.row += dRow * 0.34;
      } else {
        renderedRatios.row = targetRatios.row;
      }
      const stageEl = groupedStageRef.current;
      const { col, row } = renderedRatios;
      if (stageEl) {
        stageEl.style.setProperty("--group-col", `${(col * 100).toFixed(2)}%`);
        stageEl.style.setProperty("--group-row", `${(row * 100).toFixed(2)}%`);
      }
      if (axis === "col" && colResizerRef.current) {
        const pct = (resolvedLayout === "focus-right" ? 1 - col : col) * 100;
        colResizerRef.current.style.left = `calc(${pct.toFixed(2)}% - 5px)`;
      }
      if (axis === "row" && rowResizerRef.current) {
        rowResizerRef.current.style.top = `calc(${(row * 100).toFixed(2)}% - 5px)`;
      }
      if (Math.abs(targetRatios.col - renderedRatios.col) > 0.0005 || Math.abs(targetRatios.row - renderedRatios.row) > 0.0005) {
        rafId = requestAnimationFrame(applyLiveCss);
      }
    };

    const onMove = (ev: PointerEvent) => {
      const ratio =
        axis === "col"
          ? (ev.clientX - rect.left) / rect.width
          : (ev.clientY - rect.top) / rect.height;
      const clamped = Math.max(0.2, Math.min(0.8, ratio));
      if (axis === "col") {
        targetRatios.col = clamped;
        liveResizeRatiosRef.current.col = clamped;
      } else {
        targetRatios.row = clamped;
        liveResizeRatiosRef.current.row = clamped;
      }
      if (!rafId) {
        rafId = requestAnimationFrame(applyLiveCss);
      }
    };

    const onUp = () => {
      if (rafId) cancelAnimationFrame(rafId);
      document.body.classList.remove("is-resizing-panes");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      const { col, row } = liveResizeRatiosRef.current;
      prevRenderedGroupRatiosRef.current = { col, row };
      const stageEl = groupedStageRef.current;
      if (stageEl) {
        stageEl.style.setProperty("--group-col", `${(col * 100).toFixed(2)}%`);
        stageEl.style.setProperty("--group-row", `${(row * 100).toFixed(2)}%`);
        stageEl.classList.add("is-group-transitioning");
        if (groupSettleTimerRef.current) {
          window.clearTimeout(groupSettleTimerRef.current);
        }
        groupSettleTimerRef.current = window.setTimeout(() => {
          groupedStageRef.current?.classList.remove("is-group-transitioning");
          groupSettleTimerRef.current = null;
        }, 340);
      }
      setResizeState(null);
      void api
        .invoke("tabs:group-resize", { col, row })
        .then(() => api.invoke("tabs:drag-preview-end", {}));
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const sidebarItems = useMemo(() => {
    const items: Array<
      | { kind: "group"; group: TabGroupRecord; members: TabSnapshot[] }
      | { kind: "tab"; tab: TabSnapshot }
    > = [];
    const seenGroups = new Set<string>();
    for (const t of visibleWorkspaceTabs) {
      const grp = tabGroups.find((g) => g.tabIds.includes(t.id));
      if (grp) {
        if (seenGroups.has(grp.id)) continue;
        seenGroups.add(grp.id);
        const members = grp.tabIds
          .map((id) => tabs.find((x) => x.id === id))
          .filter((x): x is TabSnapshot => Boolean(x && !x.url.startsWith("vizzard://chat")));
        if (members.length >= 2) {
          items.push({ kind: "group", group: grp, members });
        } else {
          items.push({ kind: "tab", tab: t });
        }
      } else {
        items.push({ kind: "tab", tab: t });
      }
    }
    return items;
  }, [visibleWorkspaceTabs, tabGroups, tabs]);

  const isBookmarked = useMemo(
    () => Boolean(activeTab && bookmarks.some((b) => b.url === activeTab.url)),
    [activeTab, bookmarks],
  );

  const navigateActive = (raw: string) => {
    if (activeTab) {
      void api.invoke("tabs:navigate", { tabId: activeTab.id, input: raw });
    } else {
      void api.invoke("tabs:create", { url: raw, focus: true });
    }
  };

  const handleSelectSuggestion = (item: SearchSuggestionItem) => {
    const typedQuery = omniboxText.trim();
    if (typedQuery && item.targetUrl && !item.targetUrl.startsWith("vizzard://")) {
      void api.invoke("omnibox:record-selection", {
        query: typedQuery,
        url: item.targetUrl,
      }).catch(() => {});
    }
    setOmniboxFocused(false);
    setRemoteSuggestions([]);
    setSelectedSuggestIdx(-1);
    if (item.kind === "tab" && item.tabId) {
      void api.invoke("tabs:focus", { tabId: item.tabId });
      return;
    }
    navigateActive(item.targetUrl || item.queryText);
  };

  const isHtmlFullscreenActive = windowState.isHtmlFullscreen && windowState.isFullscreen;
  const hideChromeForFocus = isHtmlFullscreenActive || focusMode;
  const isIncognito = isIncognitoWorkspace(activeWorkspaceId);
  const sidebarDesiredOpen = !hideChromeForFocus && showAiSidebar;

  useEffect(() => {
    setAiSidebarOpenAnim(sidebarDesiredOpen);
  }, [sidebarDesiredOpen]);

  // Float omnibox recommendations cleanly above WebContentsView without collapsing the lower webpage
  useEffect(() => {
    const shouldShow =
      !hideChromeForFocus && omniboxFocused && combinedSuggestions.length > 0;
    const anchorEl = omniboxOrbitRef.current;
    if (!shouldShow || !anchorEl) {
      void api.invoke("omnibox:suggest-hide", {});
      return;
    }
    const r = anchorEl.getBoundingClientRect();
    void api.invoke("omnibox:suggest-show", {
      anchorRect: {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
      },
      items: combinedSuggestions,
      selectedIndex: selectedSuggestIdx,
      isIncognito,
    });
  }, [
    hideChromeForFocus,
    omniboxFocused,
    combinedSuggestions,
    selectedSuggestIdx,
    isIncognito,
    settings.theme,
    settings.accentPreset,
    sidebarCompact,
    showAiSidebar,
    relayoutTick,
  ]);

  useEffect(() => {
    return () => {
      void api.invoke("omnibox:suggest-hide", {});
    };
  }, []);

  return (
    <>
    {bootPhase !== "done" && (
      <div
        className={`boot-splash ${initialBootTheme === "light" ? "light" : "dark"} ${bootPhase === "fading" ? "fading" : ""}`}
        aria-hidden="true"
        style={
          {
            "--boot-accent": ACCENT_TOKENS[initialBootAccent].hex,
            "--boot-accent-rgb": ACCENT_TOKENS[initialBootAccent].rgb,
            "--boot-accent-secondary-rgb": ACCENT_TOKENS[initialBootAccent].secondaryRgb,
            "--boot-gradient":
              ACCENT_TOKENS[initialBootAccent].gradient ??
              `linear-gradient(135deg, ${ACCENT_TOKENS[initialBootAccent].hex}, ${ACCENT_TOKENS[initialBootAccent].secondary})`,
          } as React.CSSProperties
        }
      >
        <div className="boot-bg-layer boot-bg-base" />
        <div className="boot-bg-layer boot-bg-mid" />
        <div className="boot-bg-layer boot-bg-start" />
        <div className="boot-gradient-flare">
          <div className="boot-light boot-light-a" />
          <div className="boot-light boot-light-b" />
          <div className="boot-light boot-light-c" />
        </div>
        <div className="boot-splash-hero">
          <div className="boot-vz-lockup">
            <span className="boot-vz-letter boot-vz-v">V</span>
            <span className="boot-vz-letter boot-vz-z">z</span>
          </div>
        </div>
      </div>
    )}
    <div
      className={`app-shell ${bootPhase === "playing" ? "boot-hidden" : "boot-reveal"} ${focusMode ? "focus-mode" : ""} ${isTopTabs ? "top-tabs" : ""} ${isHtmlFullscreenActive ? "html-fullscreen" : ""}`}
      data-incognito={isIncognito ? "true" : "false"}
    >
      {/* Chrome-inspired Unified Top Tab Strip + Draggable Window Header (when tabLayout === "top") */}
      {!isHtmlFullscreenActive && isTopTabs && (
        <header className="top-tabstrip-header">
          <div className="top-tabstrip-left">
            {!focusMode && (
              <button
                className="top-util-chip"
                title="Expand / Collapse Workspaces Sidebar"
                aria-label="Toggle Workspaces Sidebar Width"
                onClick={() => setSidebarCompact((v) => !v)}
              >
                <IconSidebar size={14} />
              </button>
            )}
            <button
              className={`top-tabsearch-btn ${activeDrawer === "workspaces" ? "active" : ""}`}
              title="Open Tabs, Workspaces & Quick Pages"
              aria-label="Open tabs, workspaces and quick navigation drawer"
              aria-expanded={activeDrawer === "workspaces"}
              onClick={() =>
                setActiveDrawer((d) => (d === "workspaces" ? null : "workspaces"))
              }
            >
              <VizzardEmblem size={16} />
              <IconChevronDown size={13} />
            </button>
            {isIncognito ? (
              <div className="top-incognito-pill active">
                <button
                  className="top-incognito-switch"
                  title="Open another Incognito window (Ctrl+Shift+N)"
                  onClick={() => void api.invoke("incognito:open", {})}
                >
                  <IconIncognito size={13} />
                  <span>Incognito</span>
                </button>
                <button
                  className="top-incognito-exit"
                  title="Close Incognito window & erase all session data"
                  aria-label="Exit Incognito"
                  onClick={() => void api.invoke("incognito:close", {})}
                >
                  <IconClose size={10} />
                </button>
              </div>
            ) : (
              <button
                className="top-util-chip"
                title="Open Separate Incognito Window (Ctrl+Shift+N)"
                aria-label="Open Separate Incognito Window"
                onClick={() => void api.invoke("incognito:open", {})}
              >
                <IconIncognito size={14} />
              </button>
            )}
          </div>

          <div
            className="top-tabs-scroll"
            role="toolbar"
            aria-orientation="horizontal"
            aria-label="Open Browser Tabs"
            onWheel={(e) => {
              if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                e.currentTarget.scrollLeft += e.deltaY;
              }
            }}
          >
            {sidebarItems.map((item) => {
              if (item.kind === "group") {
                const { group, members } = item;
                const isActiveGroup = group.id === activeGroupId;
                const titleSummary = members.map((m) => m.title || m.url).join(" + ");
                return (
                  <div
                    key={group.id}
                    role="group"
                    tabIndex={isActiveGroup ? 0 : -1}
                    aria-current={isActiveGroup ? "page" : undefined}
                    aria-label={`Tab group: ${titleSummary}`}
                    data-top-tab-key
                    className={`top-tab-item group-bundle ${isActiveGroup ? "active" : ""}`}
                    onMouseEnter={(e) =>
                      scheduleTabHoverPreview({ groupId: group.id }, e.currentTarget, "bottom")
                    }
                    onMouseLeave={cancelTabHoverPreview}
                    onClick={() => {
                      hideTabHoverPreviewNow();
                      void api.invoke("tabs:group-focus", { groupId: group.id });
                    }}
                    onKeyDown={(e) => {
                      const strip = e.currentTarget.parentElement;
                      const tabEls = strip
                        ? Array.from(strip.querySelectorAll<HTMLElement>("[data-top-tab-key]"))
                        : [];
                      const idx = tabEls.indexOf(e.currentTarget);
                      if (e.key === "ArrowRight" && tabEls.length > 1) {
                        e.preventDefault();
                        tabEls[(idx + 1) % tabEls.length]?.focus();
                      } else if (e.key === "ArrowLeft" && tabEls.length > 1) {
                        e.preventDefault();
                        tabEls[(idx - 1 + tabEls.length) % tabEls.length]?.focus();
                      } else if (e.key === "Home" && tabEls.length > 0) {
                        e.preventDefault();
                        tabEls[0]?.focus();
                      } else if (e.key === "End" && tabEls.length > 0) {
                        e.preventDefault();
                        tabEls[tabEls.length - 1]?.focus();
                      } else if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        void api.invoke("tabs:group-focus", { groupId: group.id });
                      }
                    }}
                    onMouseDown={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        hideTabHoverPreviewNow();
                        void api.invoke("tabs:group-close", { groupId: group.id });
                      }
                    }}
                  >
                    <div className="tab-group-cluster">
                      {members.slice(0, 4).map((m) => (
                        <SiteLogo key={m.id} faviconUrl={m.faviconUrl} pageUrl={m.url} size={8} />
                      ))}
                    </div>
                    <span className="top-tab-title">{titleSummary}</span>
                    <span className="tab-badge">{members.length}P</span>
                    <button
                      className="top-tab-close"
                      title={`Close all ${members.length} grouped tabs`}
                      aria-label={`Close group ${titleSummary}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void api.invoke("tabs:group-close", { groupId: group.id });
                      }}
                    >
                      <IconClose size={10} />
                    </button>
                  </div>
                );
              }

              const t = item.tab;
              const isTabActive = t.id === activeTabId && !activeGroupId;
              const isAgent = t.effectiveMode === "agent";
              const isTakeover = t.effectiveMode === "takeover";
              const isDraggingThis = Boolean(dragState?.active && dragState.tabId === t.id);
              const dropClass =
                dragState?.active && dragState.reorderTarget?.targetTabId === t.id
                  ? `drop-${dragState.reorderTarget.position}`
                  : "";
              return (
                <div
                  key={t.id}
                  role="group"
                  tabIndex={isTabActive ? 0 : -1}
                  aria-current={isTabActive ? "page" : undefined}
                  aria-label={t.title || t.url}
                  data-top-tab-key
                  data-reorder-tab-id={t.id}
                  className={`top-tab-item ${isTabActive ? "active" : ""} ${
                    isAgent ? "agent-owned" : ""
                  } ${t.isHibernated ? "hibernated" : ""} ${isDraggingThis ? "dragging-source" : ""} ${dropClass}`}
                  onMouseEnter={(e) =>
                    scheduleTabHoverPreview({ tabId: t.id }, e.currentTarget, "bottom")
                  }
                  onMouseLeave={cancelTabHoverPreview}
                  onPointerDown={(e) => beginTabDrag(t.id, e)}
                  onClick={() => {
                    hideTabHoverPreviewNow();
                    void api.invoke("tabs:focus", { tabId: t.id });
                  }}
                  onKeyDown={(e) => {
                    const strip = e.currentTarget.parentElement;
                    if (!strip) return;
                    const tabEls = Array.from(strip.querySelectorAll<HTMLElement>("[data-top-tab-key]"));
                    const idx = tabEls.indexOf(e.currentTarget);
                    if (e.key === "ArrowRight" && tabEls.length > 1) {
                      e.preventDefault();
                      tabEls[(idx + 1) % tabEls.length]?.focus();
                    } else if (e.key === "ArrowLeft" && tabEls.length > 1) {
                      e.preventDefault();
                      tabEls[(idx - 1 + tabEls.length) % tabEls.length]?.focus();
                    } else if (e.key === "Home") {
                      e.preventDefault();
                      tabEls[0]?.focus();
                    } else if (e.key === "End") {
                      e.preventDefault();
                      tabEls[tabEls.length - 1]?.focus();
                    } else if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      void api.invoke("tabs:focus", { tabId: t.id });
                    } else if (e.key === "Delete") {
                      e.preventDefault();
                      void api.invoke("tabs:close", { tabId: t.id });
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    hideTabHoverPreviewNow();
                    void api.invoke("tabs:show-context-menu", { tabId: t.id });
                  }}
                  onMouseDown={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      hideTabHoverPreviewNow();
                      void api.invoke("tabs:close", { tabId: t.id });
                    }
                  }}
                >
                  {t.isLoading ? (
                    <span className="tab-spinner" aria-label="Loading" />
                  ) : (
                    <SiteLogo faviconUrl={t.faviconUrl} pageUrl={t.url} size={14} />
                  )}
                  <span className="top-tab-title">{t.title || t.url}</span>
                  {t.isHibernated && (
                    <span className="tab-badge hibernate" title="Sleeping (RAM saved)">
                      <IconMoon size={9} />
                    </span>
                  )}
                  {t.isInPip && (
                    <span className="tab-badge pip" title="Picture-in-Picture">
                      <IconPip size={9} />
                    </span>
                  )}
                  {(t.isAudible || t.isAudioMuted) && (
                    <button
                      className={`tab-audio-btn ${t.isAudioMuted ? "muted" : ""}`}
                      title={t.isAudioMuted ? "Unmute Tab (Ctrl+M)" : "Mute Tab (Ctrl+M)"}
                      aria-label={t.isAudioMuted ? "Unmute Tab" : "Mute Tab"}
                      onClick={(e) => {
                        e.stopPropagation();
                        void api.invoke("tabs:toggle-mute", { tabId: t.id });
                      }}
                    >
                      <IconVolume size={12} muted={t.isAudioMuted} />
                    </button>
                  )}
                  {(isAgent || isTakeover) && (
                    <span className="tab-badge">{isAgent ? "AI" : "YOU"}</span>
                  )}
                  <button
                    className="top-tab-close"
                    title="Close Tab"
                    aria-label={`Close ${t.title || t.url}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void api.invoke("tabs:close", { tabId: t.id });
                    }}
                  >
                    <IconClose size={10} />
                  </button>
                </div>
              );
            })}

            <button
              className="top-newtab-btn"
              title="New Tab (Ctrl+T)"
              aria-label="Open New Tab"
              onClick={() =>
                void api.invoke("tabs:create", {
                  url: "vizzard://newtab",
                  workspaceId: activeWorkspaceId,
                  focus: true,
                })
              }
            >
              <IconPlus size={14} />
            </button>
          </div>

          <div className="top-tabs-drag-fill" />

          <div className="top-tabs-right">
            {!focusMode && (
              <>
                {(updateState.status === "available" ||
                  updateState.status === "downloading" ||
                  updateState.status === "installing") && (
                  <button
                    className="pill-btn update-banner-pill"
                    style={{ height: 26, padding: "0 9px", fontSize: 11 }}
                    title={`Update to Vizzard v${updateState.latestVersion ?? ""}`}
                    onClick={() => void api.invoke("update:download-and-install", {})}
                  >
                    {updateState.status === "downloading"
                      ? `${updateState.progressPercent ?? 0}%`
                      : updateState.status === "installing"
                        ? "..."
                        : `v${updateState.latestVersion}`}
                  </button>
                )}
                <button
                  className="top-util-chip"
                  title="Switch back to Left Vertical Sidebar"
                  aria-label="Switch to Left Sidebar"
                  onClick={() => void api.invoke("settings:update", { tabLayout: "left" })}
                >
                  <IconSidebar size={14} />
                </button>
              </>
            )}
            <button
              className={`top-util-chip focus-leaf-btn ${focusMode ? "active" : ""}`}
              title={focusMode ? "Exit Focus Mode (Ctrl+Shift+F)" : "Focus Mode (Ctrl+Shift+F)"}
              aria-label={focusMode ? "Exit Focus Mode" : "Enter Focus Mode"}
              onClick={toggleFocusMode}
            >
              <IconLeaf size={14} />
            </button>
            {!focusMode && (
              <div className="window-controls">
                <button
                  className="win-btn"
                  title="Minimize"
                  aria-label="Minimize window"
                  onClick={() => void api.invoke("window:minimize", {})}
                >
                  <IconWinMinimize />
                </button>
                <button
                  className="win-btn"
                  title="Maximize / Restore"
                  aria-label="Maximize or restore window"
                  onClick={() => void api.invoke("window:maximize-toggle", {})}
                >
                  <IconWinMaximize />
                </button>
                <button
                  className="win-btn close"
                  title="Close"
                  aria-label="Close window"
                  onClick={() => void api.invoke("window:close", {})}
                >
                  <IconClose size={12} />
                </button>
              </div>
            )}
          </div>
        </header>
      )}

      {/* Custom Frameless Titlebar (when tabLayout === "left") */}
      {!hideChromeForFocus && !isTopTabs && (
      <header className="titlebar">
        <div className="titlebar-left">
          <div className="brand-pill" title="Vizzard">
            <VizzardEmblem size={18} />
          </div>
          <span className="version-pill">
            {updateState.currentVersion ? `v${updateState.currentVersion}` : "v..."}
          </span>
        </div>
        <div className="titlebar-right">
          {(updateState.status === "available" ||
            updateState.status === "downloading" ||
            updateState.status === "installing") && (
            <button
              className="pill-btn update-banner-pill"
              title={`Update to Vizzard v${updateState.latestVersion ?? ""}`}
              onClick={() => void api.invoke("update:download-and-install", {})}
            >
              {updateState.status === "downloading"
                ? `Updating ${updateState.progressPercent ?? 0}%`
                : updateState.status === "installing"
                  ? "Restarting..."
                  : `Update v${updateState.latestVersion}`}
            </button>
          )}
          <div className="window-controls">
            <button
              className="win-btn"
              title="Minimize"
              onClick={() => void api.invoke("window:minimize", {})}
            >
              <IconWinMinimize />
            </button>
            <button
              className="win-btn"
              title="Maximize / Restore"
              onClick={() => void api.invoke("window:maximize-toggle", {})}
            >
              <IconWinMaximize />
            </button>
            <button
              className="win-btn close"
              title="Close"
              onClick={() => void api.invoke("window:close", {})}
            >
              <IconClose size={12} />
            </button>
          </div>
        </div>
      </header>
      )}

      <div className="workspace-body">
        {/* Left Vertical Rail (always keeps Workspaces & Favorites on left; hides tabs when tabLayout === "top") */}
        {!isHtmlFullscreenActive && (
        <nav className={`left-rail ${sidebarCompact ? "compact" : ""}`}>
          <div
            key={sidebarCompact ? "rail-compact" : "rail-expanded"}
            className={`left-rail-view ${sidebarCompact ? "compact" : "expanded"}`}
          >
          {sidebarCompact ? (
            <>
              {isTopTabs && !isIncognito && (
                <div className="rail-ws-strip" title="Workspaces">
                  {workspaces.map((ws) => (
                    <button
                      key={ws.id}
                      className={`rail-ws-btn ${ws.id === activeWorkspaceId ? "active" : ""}`}
                      title={`Workspace: ${ws.name} (${tabCountsByWorkspace[ws.id] ?? 0} tabs)`}
                      onClick={() =>
                        void api.invoke("workspaces:select", { workspaceId: ws.id })
                      }
                    >
                      <WorkspaceBadge name={ws.name} color={ws.accentHex} size={20} />
                    </button>
                  ))}
                  <button
                    className="rail-util-btn"
                    title="New Workspace"
                    onClick={() =>
                      setActiveDrawer((d) => (d === "new-workspace" ? null : "new-workspace"))
                    }
                  >
                    <IconPlus size={14} />
                  </button>
                  <div className="rail-divider" />
                </div>
              )}
              {favorites.length > 0 && (
                <div className="rail-favorites-strip" title="Workspace Favorites">
                  {favorites.slice(0, 6).map((fav) => {
                    const isFavActive =
                      Boolean(fav.pinnedTabId && fav.pinnedTabId === activeTabId) ||
                      activeTab?.url === fav.url;
                    return (
                      <button
                        key={fav.id}
                        className={`rail-fav-btn ${isFavActive ? "active" : ""}`}
                        title={`${fav.title} (Favorite)`}
                        onClick={() => void api.invoke("favorites:open", { favoriteId: fav.id })}
                      >
                        <SiteLogo faviconUrl={fav.faviconUrl} pageUrl={fav.url} size={15} />
                      </button>
                    );
                  })}
                  <div className="rail-divider" />
                </div>
              )}
              {settings.showBookmarksBar && bookmarks.length > 0 && (
                <div
                  className={`rail-bookmarks-strip ${isTopTabs ? "middle-anchored" : ""}`}
                  title="Bookmarks"
                >
                  {bookmarks.slice(0, 10).map((b) => {
                    const isBmActive = activeTab?.url === b.url;
                    return (
                      <button
                        key={b.id}
                        className={`rail-bm-btn ${isBmActive ? "active" : ""}`}
                        title={`${b.title || b.url}\n${b.url}`}
                        onClick={() => navigateActive(b.url)}
                        onMouseDown={(e) => {
                          if (e.button === 1) {
                            e.preventDefault();
                            void api.invoke("tabs:create", {
                              url: b.url,
                              workspaceId: activeWorkspaceId,
                              focus: false,
                            });
                          }
                        }}
                      >
                        <SiteLogo pageUrl={b.url} size={14} />
                      </button>
                    );
                  })}
                  <div className="rail-divider" />
                </div>
              )}
              {!isTopTabs && (
              <>
              <button
                className={`rail-util-btn rail-chats-btn ${activeTab?.url.startsWith("vizzard://chat") ? "active" : ""}`}
                title="Chats — Open New Companion Chat Window"
                onClick={() =>
                  void api.invoke("chat:new", {
                    openWindow: true,
                    workspaceId: activeWorkspaceId,
                  })
                }
              >
                <IconChatMessage size={15} />
              </button>
              <div className="rail-divider" />
              <div className="rail-tabs">
                {sidebarItems.map((item) => {
                  if (item.kind === "group") {
                    const { group, members } = item;
                    const isActiveGroup = group.id === activeGroupId;
                    return (
                      <div
                        key={group.id}
                        className={`rail-tab-wrap group-bundle ${isActiveGroup ? "active" : ""}`}
                        onMouseEnter={(e) => scheduleTabHoverPreview({ groupId: group.id }, e.currentTarget)}
                        onMouseLeave={cancelTabHoverPreview}
                        onClick={() => {
                          hideTabHoverPreviewNow();
                          void api.invoke("tabs:group-focus", { groupId: group.id });
                        }}
                        onMouseDown={(e) => {
                          if (e.button === 1) {
                            e.preventDefault();
                            hideTabHoverPreviewNow();
                            void api.invoke("tabs:group-close", { groupId: group.id });
                          }
                        }}
                      >
                        <div className="rail-tab-circle group-cluster">
                          {members.slice(0, 4).map((m) => (
                            <SiteLogo key={m.id} faviconUrl={m.faviconUrl} pageUrl={m.url} size={9} />
                          ))}
                        </div>
                        <span className="rail-group-count">{members.length}</span>
                        <button
                          className="rail-tab-close"
                          title={`Close all ${members.length} grouped tabs`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void api.invoke("tabs:group-close", { groupId: group.id });
                          }}
                        >
                          <IconClose size={9} />
                        </button>
                      </div>
                    );
                  }

                  const t = item.tab;
                  const isActive = t.id === activeTabId && !activeGroupId;
                  const isAgent = t.effectiveMode === "agent";
                  const isDraggingThis = Boolean(dragState?.active && dragState.tabId === t.id);
                  const dropClass =
                    dragState?.active && dragState.reorderTarget?.targetTabId === t.id
                      ? `drop-${dragState.reorderTarget.position}`
                      : "";
                  return (
                    <div
                      key={t.id}
                      data-reorder-tab-id={t.id}
                      className={`rail-tab-wrap ${isActive ? "active" : ""} ${isAgent ? "agent" : ""} ${t.isHibernated ? "hibernated" : ""} ${isDraggingThis ? "dragging-source" : ""} ${dropClass}`}
                      onMouseEnter={(e) => scheduleTabHoverPreview({ tabId: t.id }, e.currentTarget)}
                      onMouseLeave={cancelTabHoverPreview}
                      onPointerDown={(e) => beginTabDrag(t.id, e)}
                      onClick={() => {
                        hideTabHoverPreviewNow();
                        void api.invoke("tabs:focus", { tabId: t.id });
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        hideTabHoverPreviewNow();
                        void api.invoke("tabs:show-context-menu", { tabId: t.id });
                      }}
                      onMouseDown={(e) => {
                        if (e.button === 1) {
                          e.preventDefault();
                          hideTabHoverPreviewNow();
                          void api.invoke("tabs:close", { tabId: t.id });
                        }
                      }}
                    >
                      <div className="rail-tab-circle">
                        {t.isLoading ? (
                          <span className="tab-spinner" aria-label="Loading" />
                        ) : (
                          <SiteLogo faviconUrl={t.faviconUrl} pageUrl={t.url} size={17} />
                        )}
                        {t.isHibernated && (
                          <span className="hibernate-badge" title="Sleeping (RAM saved)">
                            <IconMoon size={8} />
                          </span>
                        )}
                        {t.isInPip && (
                          <span className="hibernate-badge" title="Playing in Picture-in-Picture">
                            <IconPip size={8} />
                          </span>
                        )}
                      </div>
                      {(t.isAudible || t.isAudioMuted) && (
                        <button
                          className={`rail-tab-audio ${t.isAudioMuted ? "muted" : ""}`}
                          title={t.isAudioMuted ? "Unmute Tab (Ctrl+M)" : "Mute Tab (Ctrl+M)"}
                          onClick={(e) => {
                            e.stopPropagation();
                            void api.invoke("tabs:toggle-mute", { tabId: t.id });
                          }}
                        >
                          <IconVolume size={9} muted={t.isAudioMuted} />
                        </button>
                      )}
                      <button
                        className="rail-tab-close"
                        title="Close Tab"
                        onClick={(e) => {
                          e.stopPropagation();
                          void api.invoke("tabs:close", { tabId: t.id });
                        }}
                      >
                        <IconClose size={9} />
                      </button>
                    </div>
                  );
                })}
              </div>

              <div className="rail-divider" />

              <button
                className="rail-newtab-btn"
                title="New Tab (Ctrl+T)"
                onClick={() =>
                  void api.invoke("tabs:create", {
                    url: "vizzard://newtab",
                    workspaceId: activeWorkspaceId,
                    focus: true,
                  })
                }
              >
                <IconPlus size={15} />
              </button>
              </>
              )}

              <div className="rail-drag-spacer" />

              <div className="rail-middle-quick-dock" aria-label="Quick Apps">
                <button
                  className="rail-quick-app-btn ytmusic"
                  title="YouTube Music (signed-in YouTube account)"
                  aria-label="Toggle YouTube Music overlay"
                  onClick={() => void api.invoke("ytmusic:toggle", {})}
                >
                  <IconYtMusic size={19} />
                </button>
                <button
                  className={`rail-quick-app-btn ${activeTab?.url.startsWith("https://bingr.st") ? "active" : ""}`}
                  title="Bingr (https://bingr.st/home)"
                  aria-label="Open Bingr"
                  onClick={() => navigateActive("https://bingr.st/home")}
                >
                  <SiteLogo pageUrl="https://bingr.st/home" size={18} />
                </button>
              </div>

              <div className="rail-drag-spacer" />

              <button
                className={`rail-util-btn rail-incognito-btn ${incognitoActive ? "has-session" : ""} ${isIncognito ? "active" : ""}`}
                title={
                  isIncognito
                    ? "Exit Incognito Window & Erase Session"
                    : "Open Separate Incognito Window (Ctrl+Shift+N)"
                }
                onClick={() => {
                  if (isIncognito) {
                    void api.invoke("incognito:close", {});
                  } else {
                    void api.invoke("incognito:open", {});
                  }
                }}
              >
                <IconIncognito size={15} />
              </button>

              <button
                className={`rail-util-btn rail-profile-compact-btn ${
                  activeTab?.url.startsWith("vizzard://profile") ||
                  activeTab?.url.startsWith("vizzard://settings")
                    ? "active"
                    : ""
                }`}
                title={
                  activeGoogleAccount
                    ? `${activeGoogleAccount.email} — Profile & Settings`
                    : "Profile & Settings"
                }
                onClick={() => navigateActive("vizzard://profile")}
              >
                {activeGoogleAccount ? (
                  <span
                    className="rail-profile-avatar small"
                    style={{ background: activeGoogleAccount.avatarColor }}
                  >
                    {(activeGoogleAccount.displayName || activeGoogleAccount.email)
                      .slice(0, 1)
                      .toUpperCase()}
                  </span>
                ) : (
                  <IconUser size={15} />
                )}
              </button>
            </>
          ) : (
            <>
              <div className="sb-spaces-bar">
                <div className="sb-spaces-strip" role="tablist" aria-label="Spaces">
                  {isIncognito ? (
                    <span className="sb-space-tab active incognito">
                      <IconIncognito size={12} />
                      <span>Incognito</span>
                      <button
                        type="button"
                        className="sb-space-exit"
                        title="Close Incognito window and erase all session data"
                        onClick={() => void api.invoke("incognito:close", {})}
                      >
                        <IconClose size={10} />
                      </button>
                    </span>
                  ) : (
                    workspaces.map((ws) => {
                      const isWsActive = ws.id === activeWorkspaceId;
                      const canDelete = workspaces.length > 1;
                      const isRenaming = wsRenamingId === ws.id;
                      const commitRename = () => {
                        const nextName = wsRenameDraft.trim();
                        if (nextName && nextName !== ws.name) {
                          void api.invoke("workspaces:rename", { workspaceId: ws.id, name: nextName });
                        }
                        setWsRenamingId(null);
                        setWsRenameDraft("");
                      };
                      return (
                        <div
                          key={ws.id}
                          className={`sb-space-chip ${isWsActive ? "active" : ""}${canDelete ? " has-action" : ""}`}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setWsContextMenu({
                              workspaceId: ws.id,
                              x: Math.min(window.innerWidth - 210, e.clientX),
                              y: Math.min(window.innerHeight - 280, e.clientY),
                            });
                          }}
                        >
                          {isRenaming ? (
                            <input
                              type="text"
                              autoFocus
                              value={wsRenameDraft}
                              onChange={(e) => setWsRenameDraft(e.target.value)}
                              onBlur={commitRename}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  commitRename();
                                } else if (e.key === "Escape") {
                                  setWsRenamingId(null);
                                  setWsRenameDraft("");
                                }
                              }}
                              aria-label="Rename workspace"
                              style={{
                                width: Math.max(70, Math.min(130, wsRenameDraft.length * 8 + 20)),
                                height: 22,
                                padding: "0 6px",
                                borderRadius: 6,
                                border: "1px solid var(--accent)",
                                background: "var(--bg-surface)",
                                color: "var(--text-primary)",
                                fontSize: 12,
                                outline: "none",
                              }}
                            />
                          ) : (
                            <button
                              type="button"
                              role="tab"
                              aria-selected={isWsActive}
                              className={`sb-space-tab ${isWsActive ? "active" : ""}`}
                              onClick={() => void api.invoke("workspaces:select", { workspaceId: ws.id })}
                              title={`${ws.name}${ws.isolatedSession !== false ? " — Isolated session container" : ""} (Right-click for shortcuts)`}
                            >
                              <span className="sb-space-name">{ws.name}</span>
                            </button>
                          )}
                          {canDelete && !isRenaming && (
                            <button
                              type="button"
                              className="sb-space-action"
                              title={`Delete workspace "${ws.name}"`}
                              aria-label={`Delete workspace ${ws.name}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                const tabCount = tabCountsByWorkspace[ws.id] ?? 0;
                                const msg = tabCount > 0
                                  ? `Delete workspace "${ws.name}"? This will close its ${tabCount} open tab${tabCount !== 1 ? "s" : ""} and clear all session data.`
                                  : `Delete workspace "${ws.name}"? Its session data will be cleared.`;
                                if (confirm(msg)) {
                                  void api.invoke("workspaces:delete", { workspaceId: ws.id });
                                }
                              }}
                            >
                              <IconClose size={10} />
                            </button>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
                {wsContextMenu && (() => {
                  const targetWs = workspaces.find((w) => w.id === wsContextMenu.workspaceId);
                  if (!targetWs) return null;
                  const canDeleteTarget = workspaces.length > 1;
                  const targetTabCount = tabCountsByWorkspace[targetWs.id] ?? 0;
                  return (
                    <div
                      className="vz-choice-menu"
                      role="menu"
                      aria-label={`Workspace shortcuts for ${targetWs.name}`}
                      style={{
                        position: "fixed",
                        left: wsContextMenu.x,
                        top: wsContextMenu.y,
                        minWidth: 196,
                        zIndex: 4000,
                      }}
                      onPointerDown={(e) => e.stopPropagation()}
                    >
                      <div className="vz-choice-menu-title">{targetWs.name}</div>
                      <button
                        type="button"
                        role="menuitem"
                        className="vz-choice-item"
                        onClick={() => {
                          setWsContextMenu(null);
                          void api.invoke("workspaces:select", { workspaceId: targetWs.id });
                          void api.invoke("tabs:create", { url: "vizzard://newtab", workspaceId: targetWs.id });
                        }}
                      >
                        <span className="vz-choice-item-label">New tab in workspace</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="vz-choice-item"
                        onClick={() => {
                          setWsContextMenu(null);
                          setWsRenamingId(targetWs.id);
                          setWsRenameDraft(targetWs.name);
                        }}
                      >
                        <span className="vz-choice-item-label">Rename</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="vz-choice-item"
                        onClick={() => {
                          setWsContextMenu(null);
                          void api.invoke("workspaces:duplicate", { workspaceId: targetWs.id });
                        }}
                      >
                        <span className="vz-choice-item-label">Duplicate</span>
                      </button>
                      <div className="vz-choice-divider" />
                      <button
                        type="button"
                        role="menuitem"
                        className="vz-choice-item"
                        onClick={() => {
                          setWsContextMenu(null);
                          if (confirm(`Clear all browsing history in "${targetWs.name}"?`)) {
                            void api.invoke("history:clear", { workspaceId: targetWs.id });
                          }
                        }}
                      >
                        <span className="vz-choice-item-label">Clear history</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="vz-choice-item"
                        onClick={() => {
                          setWsContextMenu(null);
                          if (confirm(`Clear cookies & session data for "${targetWs.name}"?`)) {
                            void api.invoke("workspaces:clear-data", { workspaceId: targetWs.id });
                          }
                        }}
                      >
                        <span className="vz-choice-item-label">Clear session data</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="vz-choice-item"
                        disabled={targetTabCount === 0}
                        style={targetTabCount === 0 ? { opacity: 0.45, cursor: "not-allowed" } : undefined}
                        onClick={() => {
                          if (targetTabCount === 0) return;
                          setWsContextMenu(null);
                          void api.invoke("workspaces:close-tabs", { workspaceId: targetWs.id });
                        }}
                      >
                        <span className="vz-choice-item-label">
                          Close all tabs{targetTabCount > 0 ? ` (${targetTabCount})` : ""}
                        </span>
                      </button>
                      {canDeleteTarget && (
                        <>
                          <div className="vz-choice-divider" />
                          <button
                            type="button"
                            role="menuitem"
                            className="vz-choice-item"
                            style={{ color: "#dc2626" }}
                            onClick={() => {
                              setWsContextMenu(null);
                              const msg =
                                targetTabCount > 0
                                  ? `Delete workspace "${targetWs.name}"? This will close its ${targetTabCount} open tab${targetTabCount !== 1 ? "s" : ""} and clear all session data.`
                                  : `Delete workspace "${targetWs.name}"? Its session data will be cleared.`;
                              if (confirm(msg)) {
                                void api.invoke("workspaces:delete", { workspaceId: targetWs.id });
                              }
                            }}
                          >
                            <span className="vz-choice-item-label">Delete workspace</span>
                          </button>
                        </>
                      )}
                    </div>
                  );
                })()}
                <div className="sb-spaces-tools">
                  {!isIncognito && (
                    <button
                      type="button"
                      className="sb-top-icon-btn"
                      title="New Space"
                      onClick={() =>
                        setActiveDrawer((d) => (d === "new-workspace" ? null : "new-workspace"))
                      }
                    >
                      <IconPlus size={13} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="sb-top-icon-btn"
                    title={
                      isIncognito
                        ? "Exit Incognito Window & Erase Session"
                        : "New Incognito Window (Ctrl+Shift+N)"
                    }
                    onClick={() => {
                      if (isIncognito) {
                        void api.invoke("incognito:close", {});
                      } else {
                        void api.invoke("incognito:open", {});
                      }
                    }}
                  >
                    <IconIncognito size={13} />
                  </button>
                </div>
              </div>

              <div className="sb-nav-list" role="navigation" aria-label="Browser Library">
                <button
                  type="button"
                  className={`sb-nav-row ${activeTab?.url.startsWith("vizzard://history") ? "active" : ""}`}
                  onClick={() => navigateActive("vizzard://history")}
                >
                  <IconHistory size={15} />
                  <span className="sb-nav-label">History</span>
                </button>
                <button
                  type="button"
                  className={`sb-nav-row ${activeTab?.url.startsWith("vizzard://apps") ? "active" : ""}`}
                  onClick={() => navigateActive("vizzard://apps")}
                >
                  <IconAppWindow size={15} />
                  <span className="sb-nav-label">Installed Apps</span>
                  {installedApps.length > 0 && (
                    <span className="sb-nav-meta">{installedApps.length}</span>
                  )}
                </button>
                <button
                  type="button"
                  className={`sb-nav-row ${activeTab?.url.startsWith("vizzard://external-apps") ? "active" : ""}`}
                  onClick={() => navigateActive("vizzard://external-apps")}
                >
                  <IconPlug size={15} />
                  <span className="sb-nav-label">External Apps</span>
                  {mcpConnections.length > 0 && (
                    <span className="sb-nav-meta">{mcpConnections.length}</span>
                  )}
                </button>
                <button
                  type="button"
                  className={`sb-nav-row ${activeTab?.url.startsWith("vizzard://routines") ? "active" : ""}`}
                  onClick={() => navigateActive("vizzard://routines")}
                >
                  <IconClock size={15} />
                  <span className="sb-nav-label">Routines</span>
                  {(settings.routines?.length ?? 0) > 0 && (
                    <span className="sb-nav-meta">{settings.routines?.length}</span>
                  )}
                </button>
                <button
                  type="button"
                  className={`sb-nav-row ${activeTab?.url.startsWith("vizzard://artifacts") ? "active" : ""}`}
                  onClick={() => navigateActive("vizzard://artifacts")}
                >
                  <IconLayers size={15} />
                  <span className="sb-nav-label">Artifacts</span>
                  {(settings.artifacts?.length ?? 0) > 0 && (
                    <span className="sb-nav-meta">{settings.artifacts?.length}</span>
                  )}
                </button>
                <button
                  type="button"
                  className={`sb-nav-row ${activeTab?.url.startsWith("vizzard://downloads") ? "active" : ""}`}
                  onClick={() => navigateActive("vizzard://downloads")}
                >
                  <IconDownload size={15} />
                  <span className="sb-nav-label">Downloads</span>
                  {downloads.some((d) => d.state === "progressing") && (
                    <span className="sb-nav-dot" aria-label="Active download" />
                  )}
                </button>
                <button
                  type="button"
                  className={`sb-nav-row ${activeTab?.url.startsWith("vizzard://passwords") ? "active" : ""}`}
                  onClick={() => navigateActive("vizzard://passwords")}
                >
                  <IconKey size={15} />
                  <span className="sb-nav-label">Passwords</span>
                </button>
                <button
                  type="button"
                  className={`sb-nav-row ${activeTab?.url.startsWith("vizzard://memory") ? "active" : ""}`}
                  onClick={() => navigateActive("vizzard://memory")}
                >
                  <IconBrain size={15} />
                  <span className="sb-nav-label">Memory</span>
                  {memoryCount > 0 && (
                    <span className="sb-nav-meta">{memoryCount}</span>
                  )}
                </button>
                <button
                  type="button"
                  className={`sb-nav-row ${activeTab?.url.startsWith("vizzard://extensions") ? "active" : ""}`}
                  onClick={() => navigateActive("vizzard://extensions")}
                >
                  <IconPuzzle size={15} />
                  <span className="sb-nav-label">Extensions</span>
                </button>
              </div>

              {favorites.length > 0 && (
                <div className="sb-fav-row" title="Pinned Favorites">
                  {favorites.slice(0, 8).map((fav) => {
                    const isFavActive =
                      Boolean(fav.pinnedTabId && fav.pinnedTabId === activeTabId) ||
                      activeTab?.url === fav.url;
                    return (
                      <div
                        key={fav.id}
                        className={`sb-fav-icon ${isFavActive ? "active" : ""}`}
                        title={`${fav.title}\n${fav.url}`}
                        onClick={() => void api.invoke("favorites:open", { favoriteId: fav.id })}
                      >
                        <SiteLogo faviconUrl={fav.faviconUrl} pageUrl={fav.url} size={16} />
                        <button
                          type="button"
                          className="ws-fav-remove"
                          title="Unpin from Favorites"
                          onClick={(e) => {
                            e.stopPropagation();
                            void api.invoke("favorites:remove", { favoriteId: fav.id });
                          }}
                        >
                          <IconClose size={8} />
                        </button>
                      </div>
                    );
                  })}
                  {activeTab && !activeTab.url.startsWith("vizzard://") && (
                    <button
                      type="button"
                      className="sb-fav-pin-btn"
                      title="Pin active tab"
                      onClick={() => void api.invoke("favorites:pin-tab", { tabId: activeTab.id })}
                    >
                      <IconPlus size={12} />
                    </button>
                  )}
                </div>
              )}
              {settings.showBookmarksBar && (
                <div className="ws-bookmarks-section">
                  <div className="section-label sb-section-label">
                    <span>Bookmarks</span>
                    {activeTab && !activeTab.url.startsWith("vizzard://") && (
                      <button
                        type="button"
                        className="icon-btn"
                        style={{ width: 20, height: 20 }}
                        title={isBookmarked ? "Remove Bookmark" : "Bookmark Active Page"}
                        onClick={() =>
                          void api.invoke("bookmarks:toggle", {
                            url: activeTab.url,
                            title: activeTab.title,
                          })
                        }
                      >
                        <IconStar size={11} filled={isBookmarked} />
                      </button>
                    )}
                  </div>
                  {bookmarks.length > 0 ? (
                    <div className="ws-bookmarks-favicons">
                      {bookmarks.slice(0, 18).map((b) => {
                        const isBmActive = activeTab?.url === b.url;
                        return (
                          <div
                            key={b.id}
                            className={`ws-bm-icon-tile ${isBmActive ? "active" : ""}`}
                            title={`${b.title || b.url}\n${b.url}`}
                            onClick={() => navigateActive(b.url)}
                            onMouseDown={(e) => {
                              if (e.button === 1) {
                                e.preventDefault();
                                void api.invoke("tabs:create", {
                                  url: b.url,
                                  workspaceId: activeWorkspaceId,
                                  focus: false,
                                });
                              }
                            }}
                          >
                            <SiteLogo pageUrl={b.url} size={15} />
                            <button
                              type="button"
                              className="ws-bm-remove"
                              title="Remove Bookmark"
                              onClick={(e) => {
                                e.stopPropagation();
                                void api.invoke("bookmarks:remove", { url: b.url });
                              }}
                            >
                              <IconClose size={8} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="ws-fav-empty">
                      No bookmarks yet
                    </div>
                  )}
                </div>
              )}
              <div className="ws-chats-section">
                <div className="section-label sb-section-label">
                  <button
                    type="button"
                    className="chats-section-toggle"
                    onClick={() => setChatsExpanded((v) => !v)}
                    title={chatsExpanded ? "Collapse Chats" : "Expand Chats"}
                  >
                    <span>Chats</span>
                    <span className={`chats-caret ${chatsExpanded ? "open" : ""}`}>
                      <IconChevronDown size={11} />
                    </span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn sb-add-btn"
                    style={{ width: 20, height: 20 }}
                    title="New Companion Chat Window"
                    onClick={() =>
                      void api.invoke("chat:new", {
                        openWindow: true,
                        workspaceId: activeWorkspaceId,
                      })
                    }
                  >
                    <IconPlus size={12} />
                  </button>
                </div>

                {chatsExpanded && (
                  <div className="chat-list">
                    {(chat.sessions ?? []).map((sess) => {
                      const isActiveChat = sess.id === chat.sessionId;
                      return (
                        <div
                          key={sess.id}
                          className={`chat-item ${isActiveChat ? "active" : ""}`}
                          title={sess.title}
                          onClick={() =>
                            void api.invoke("chat:select", {
                              sessionId: sess.id,
                              openWindow: true,
                              workspaceId: activeWorkspaceId,
                            })
                          }
                        >
                          <CompanionSlot variant="micro" status={sess.status} />
                          <span className="chat-item-title">{sess.title}</span>
                          <span className="chat-item-age">
                            {formatRelativeAge(sess.updatedAt)}
                          </span>
                          {(chat.sessions?.length ?? 0) > 1 && (
                            <button
                              type="button"
                              className="tab-close"
                              title="Close Chat"
                              onClick={(e) => {
                                e.stopPropagation();
                                void api.invoke("chat:delete", { sessionId: sess.id });
                              }}
                            >
                              <IconClose size={10} />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {!isTopTabs ? (
                <>
              <div className="section-label sb-section-label">
                <span>Tabs</span>
                <button
                  type="button"
                  className="icon-btn sb-add-btn"
                  style={{ width: 20, height: 20 }}
                  title="New Tab (Ctrl+T)"
                  onClick={() =>
                    void api.invoke("tabs:create", {
                      url: "vizzard://newtab",
                      workspaceId: activeWorkspaceId,
                      focus: true,
                    })
                  }
                >
                  <IconPlus size={12} />
                </button>
              </div>

              <div className="tab-list">
                {sidebarItems.map((item) => {
                  if (item.kind === "group") {
                    const { group, members } = item;
                    const isActiveGroup = group.id === activeGroupId;
                    const titleSummary = members.map((m) => m.title || m.url).join(" + ");
                    return (
                      <div
                        key={group.id}
                        className={`tab-item group-bundle ${isActiveGroup ? "active" : ""}`}
                        onMouseEnter={(e) => scheduleTabHoverPreview({ groupId: group.id }, e.currentTarget)}
                        onMouseLeave={cancelTabHoverPreview}
                        onClick={() => {
                          hideTabHoverPreviewNow();
                          void api.invoke("tabs:group-focus", { groupId: group.id });
                        }}
                        onMouseDown={(e) => {
                          if (e.button === 1) {
                            e.preventDefault();
                            hideTabHoverPreviewNow();
                            void api.invoke("tabs:group-close", { groupId: group.id });
                          }
                        }}
                      >
                        <div className="tab-group-cluster">
                          {members.slice(0, 4).map((m) => (
                            <SiteLogo key={m.id} faviconUrl={m.faviconUrl} pageUrl={m.url} size={8} />
                          ))}
                        </div>
                        <span className="tab-title">{titleSummary}</span>
                        <span className="tab-badge">{members.length}P</span>
                        <button
                          className="tab-close"
                          title={`Close all ${members.length} grouped tabs`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void api.invoke("tabs:group-close", { groupId: group.id });
                          }}
                        >
                          <IconClose size={11} />
                        </button>
                      </div>
                    );
                  }

                  const t = item.tab;
                  const isAgent = t.effectiveMode === "agent";
                  const isTakeover = t.effectiveMode === "takeover";
                  const isDraggingThis = Boolean(dragState?.active && dragState.tabId === t.id);
                  const dropClass =
                    dragState?.active && dragState.reorderTarget?.targetTabId === t.id
                      ? `drop-${dragState.reorderTarget.position}`
                      : "";
                  return (
                    <div
                      key={t.id}
                      data-reorder-tab-id={t.id}
                      className={`tab-item ${t.id === activeTabId && !activeGroupId ? "active" : ""} ${
                        isAgent ? "agent-owned" : ""
                      } ${t.isHibernated ? "hibernated" : ""} ${isDraggingThis ? "dragging-source" : ""} ${dropClass}`}
                      onMouseEnter={(e) => scheduleTabHoverPreview({ tabId: t.id }, e.currentTarget)}
                      onMouseLeave={cancelTabHoverPreview}
                      onPointerDown={(e) => beginTabDrag(t.id, e)}
                      onClick={() => {
                        hideTabHoverPreviewNow();
                        void api.invoke("tabs:focus", { tabId: t.id });
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        hideTabHoverPreviewNow();
                        void api.invoke("tabs:show-context-menu", { tabId: t.id });
                      }}
                      onMouseDown={(e) => {
                        if (e.button === 1) {
                          e.preventDefault();
                          hideTabHoverPreviewNow();
                          void api.invoke("tabs:close", { tabId: t.id });
                        }
                      }}
                    >
                      {t.isLoading ? (
                        <span className="tab-spinner" aria-label="Loading" />
                      ) : (
                        <SiteLogo faviconUrl={t.faviconUrl} pageUrl={t.url} size={15} />
                      )}
                      <span className="tab-title">{t.title || t.url}</span>
                      {t.isHibernated && (
                        <span className="tab-badge hibernate" title="Sleeping (RAM saved)">
                          <IconMoon size={10} />
                        </span>
                      )}
                      {t.isInPip && (
                        <span className="tab-badge pip" title="Playing in Picture-in-Picture">
                          <IconPip size={10} />
                        </span>
                      )}
                      {(t.isAudible || t.isAudioMuted) && (
                        <button
                          className={`tab-audio-btn ${t.isAudioMuted ? "muted" : ""}`}
                          title={t.isAudioMuted ? "Unmute Tab (Ctrl+M)" : "Mute Tab (Ctrl+M)"}
                          onClick={(e) => {
                            e.stopPropagation();
                            void api.invoke("tabs:toggle-mute", { tabId: t.id });
                          }}
                        >
                          <IconVolume size={13} muted={t.isAudioMuted} />
                        </button>
                      )}
                      {(isAgent || isTakeover) && (
                        <span className="tab-badge">{isAgent ? "AI" : "YOU"}</span>
                      )}
                      <button
                        className="tab-close"
                        title="Close Tab"
                        onClick={(e) => {
                          e.stopPropagation();
                          void api.invoke("tabs:close", { tabId: t.id });
                        }}
                      >
                        <IconClose size={11} />
                      </button>
                    </div>
                  );
                })}

                <button
                  className="ws-item sb-newtab-row"
                  onClick={() =>
                    void api.invoke("tabs:create", {
                      url: "vizzard://newtab",
                      workspaceId: activeWorkspaceId,
                      focus: true,
                    })
                  }
                >
                  <span className="sb-newtab-icon">
                    <IconPlus size={12} />
                  </span>
                  <span>New Tab</span>
                </button>
              </div>
                </>
              ) : (
                <div style={{ flex: 1 }} />
              )}

              <div className="rail-footer rail-footer-clean">
                <button
                  className={`rail-profile-card ${
                    activeTab?.url.startsWith("vizzard://profile") ||
                    activeTab?.url.startsWith("vizzard://settings")
                      ? "active"
                      : ""
                  }`}
                  title="Profile, Google Accounts & All Vizzard Settings"
                  onClick={() => navigateActive("vizzard://profile")}
                >
                  <span
                    className="rail-profile-avatar"
                    style={{
                      background: activeGoogleAccount?.avatarColor ?? "var(--accent-soft)",
                      color: activeGoogleAccount ? "#ffffff" : "var(--text-primary)",
                    }}
                  >
                    {activeGoogleAccount ? (
                      (activeGoogleAccount.displayName || activeGoogleAccount.email)
                        .slice(0, 1)
                        .toUpperCase()
                    ) : (
                      <IconUser size={14} />
                    )}
                  </span>
                  <span className="rail-profile-meta">
                    <span className="rail-profile-name">
                      {activeGoogleAccount?.displayName || "Vizzard Profile"}
                    </span>
                    <span className="rail-profile-sub">
                      {activeGoogleAccount?.email || "Profile & Settings"}
                    </span>
                  </span>
                  <span className="rail-profile-gear">
                    <IconSettings size={14} />
                  </span>
                </button>
              </div>
            </>
          )}
          </div>
        </nav>
        )}

        {/* Center Browser Column */}
        <main
          className="center-column"
          data-nav-theme={
            activeTab && !isInternalRoute && !isIncognito && !hasActiveError && activeTab.topThemeColor
              ? activeTab.topThemeIsDark
                ? "dark"
                : "light"
              : undefined
          }
          style={
            activeTab && !isInternalRoute && !isIncognito && !hasActiveError && activeTab.topThemeColor
              ? ({ "--nav-dynamic-bg": activeTab.topThemeColor } as React.CSSProperties)
              : undefined
          }
        >
          {!isHtmlFullscreenActive && (
          <div className="nav-toolbar">
            <div className="nav-toolbar-left">
              {(!isTopTabs || focusMode) && (
                <button
                  className="icon-btn"
                  title={
                    focusMode
                      ? "Exit Focus Mode (Ctrl+Shift+F)"
                      : "Toggle Workspaces & Expanded Sidebar"
                  }
                  onClick={() => {
                    if (focusMode) {
                      toggleFocusMode();
                    } else {
                      setSidebarCompact((v) => !v);
                    }
                  }}
                >
                  <IconSidebar />
                </button>
              )}
              <button
                className="icon-btn"
                title="Back"
                disabled={!activeTab?.canGoBack}
                onClick={() => activeTab && void api.invoke("tabs:back", { tabId: activeTab.id })}
              >
                <IconBack />
              </button>
              <button
                className="icon-btn"
                title="Forward"
                disabled={!activeTab?.canGoForward}
                onClick={() => activeTab && void api.invoke("tabs:forward", { tabId: activeTab.id })}
              >
                <IconForward />
              </button>
              <button
                className="icon-btn"
                title="Reload"
                onClick={() => activeTab && void api.invoke("tabs:reload", { tabId: activeTab.id })}
              >
                <IconReload />
              </button>
              <button
                className="icon-btn"
                title="Home"
                onClick={() => navigateActive("vizzard://newtab")}
              >
                <IconHome />
              </button>
              {isIncognito && (
                <div className="incognito-nav-pill" title="Nothing you browse is saved after exiting Incognito">
                  <IconIncognito size={12} />
                  <span>Incognito</span>
                  <button
                    type="button"
                    className="incognito-nav-exit"
                    title="Exit Incognito & Erase Session"
                    onClick={() => void api.invoke("incognito:close", {})}
                  >
                    Exit
                  </button>
                </div>
              )}
            </div>

            <div className="nav-toolbar-center">
              <div
                ref={omniboxOrbitRef}
                className={`omnibox-orbit-ring ${omniboxFocused ? "editing" : ""} ${
                  activeTab?.isLoading ? "loading" : ""
                } ${
                  activeTab &&
                  !activeTab.url.startsWith("vizzard://") &&
                  activeTab.url.startsWith("http://")
                    ? "warn"
                    : ""
                }`}
              >
                <form
                  className="omnibox-wrap"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (selectedSuggestIdx >= 0 && combinedSuggestions[selectedSuggestIdx]) {
                      handleSelectSuggestion(combinedSuggestions[selectedSuggestIdx]);
                    } else {
                      navigateActive(omniboxText);
                    }
                  }}
                >
                  <button
                    type="button"
                    className={`omnibox-site-btn ${
                      activeTab?.url.startsWith("https://")
                        ? "secure"
                        : activeTab &&
                            !activeTab.url.startsWith("vizzard://") &&
                            activeTab.url.startsWith("http://")
                          ? "warn"
                          : ""
                    }`}
                    title={
                      activeTab?.httpsUpgraded
                        ? "Upgraded automatically to HTTPS (HTTPS-Only Mode) — Click for Site Permissions"
                        : "Site Information & Permissions"
                    }
                    onClick={(e) => {
                      const r = e.currentTarget.getBoundingClientRect();
                      void api.invoke("siteinfo:open", {
                        anchorRect: {
                          x: Math.round(r.left),
                          y: Math.round(r.top),
                          width: Math.round(r.width),
                          height: Math.round(r.height),
                        },
                      });
                    }}
                  >
                    {activeTab?.url.startsWith("https://") ? (
                      <IconLock size={13} />
                    ) : (
                      <IconSearch size={13} />
                    )}
                  </button>
                  <input
                    ref={omniboxInputRef}
                    className="omnibox-input"
                    value={omniboxText}
                    onFocus={(e) => {
                      setOmniboxFocused(true);
                      e.target.select();
                    }}
                    onBlur={() => {
                      setTimeout(() => setOmniboxFocused(false), 140);
                    }}
                    onChange={(e) => setOmniboxText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Tab" && !e.shiftKey && !omniboxText.trim()) {
                        e.preventDefault();
                        setOmniboxFocused(false);
                        setShowAiSidebar(true);
                        window.dispatchEvent(new CustomEvent("vizzard:focus-chat-input"));
                        return;
                      }
                      if (combinedSuggestions.length === 0) return;
                      if (e.key === "ArrowDown") {
                        e.preventDefault();
                        setSelectedSuggestIdx((i) => (i + 1) % combinedSuggestions.length);
                      } else if (e.key === "ArrowUp") {
                        e.preventDefault();
                        setSelectedSuggestIdx((i) =>
                          i <= 0 ? combinedSuggestions.length - 1 : i - 1,
                        );
                      } else if (e.key === "Escape") {
                        setOmniboxFocused(false);
                        setSelectedSuggestIdx(-1);
                        omniboxInputRef.current?.blur();
                      }
                    }}
                    placeholder="Search or enter URL..."
                  />
                  {!omniboxText.trim() && (
                    <button
                      type="button"
                      className="omnibox-tab-hint"
                      title="Jump to AI Companion Chat (Tab)"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setOmniboxFocused(false);
                        setShowAiSidebar(true);
                        window.dispatchEvent(new CustomEvent("vizzard:focus-chat-input"));
                      }}
                    >
                      <kbd>⇥ Tab</kbd>
                      <span>to chat</span>
                    </button>
                  )}
                  {activeTab && activeTab.onionLocationUrl && (
                    <button
                      type="button"
                      className="onion-available-btn"
                      disabled={vpnBusy}
                      title={`Open private Onion mirror over Tor: ${activeTab.onionLocationUrl}`}
                      onClick={async () => {
                        setVpnBusy(true);
                        try {
                          await api.invoke("tabs:open-onion-location", { tabId: activeTab.id });
                        } catch (err) {
                          setVpnNote(formatVpnError(err));
                        } finally {
                          setVpnBusy(false);
                        }
                      }}
                    >
                      .onion
                    </button>
                  )}
                  {activeTab && !isInternalRoute && (
                    <button
                      type="button"
                      className={`omnibox-star-btn ${isActiveBookmarked ? "starred" : ""}`}
                      title={isActiveBookmarked ? "Remove Bookmark" : "Bookmark This Page"}
                      onClick={() =>
                        void api.invoke("bookmarks:toggle", {
                          url: activeTab.url,
                          title: activeTab.title || activeTab.url,
                        })
                      }
                    >
                      <IconStar size={13} filled={isActiveBookmarked} />
                    </button>
                  )}
                </form>
              </div>
            </div>

            <div className="nav-toolbar-right">
              {(() => {
                const hasActiveTool =
                  activeVpnStatus.phase === "connected" ||
                  downloadSummary.activeCount > 0 ||
                  activeDrawer !== null ||
                  focusMode;
                const rectOf = (el: HTMLButtonElement | null) => {
                  const r = el?.getBoundingClientRect();
                  return r
                    ? {
                        x: Math.round(r.left),
                        y: Math.round(r.top),
                        width: Math.round(r.width),
                        height: Math.round(r.height),
                      }
                    : { x: 1120, y: 36, width: 42, height: 18 };
                };
                return (
                  <div className="nav-actions-dock">
                    <button
                      ref={toolsNotchRef}
                      type="button"
                      data-notch-trigger="true"
                      title="Quick Tools & Extensions"
                      aria-label="Quick Tools Menu"
                      className={`tools-notch-pill ${hasActiveTool ? "has-active" : ""}`}
                      onClick={(e) => {
                        void api.invoke("notch:tools-show", {
                          anchorRect: rectOf(e.currentTarget),
                          pin: true,
                          toggle: true,
                          readerActive: activeDrawer === "reader",
                          focusMode,
                        });
                      }}
                    >
                      <IconChevronDown size={16} />
                      {hasActiveTool && <span className="tools-notch-dot" />}
                    </button>
                    {!showAiSidebar && (
                      <>
                        <span className="nav-actions-divider" aria-hidden="true" />
                        <button
                          type="button"
                          className="agent-chat-pill nav-agent-chat-pill"
                          title={`Open ${resolveCompanionDisplayName(settings.companionName, settings.ownerProfile)} Sidebar (Ctrl+I)`}
                          aria-label={`Open ${resolveCompanionDisplayName(settings.companionName, settings.ownerProfile)} Sidebar`}
                          onClick={() => setShowAiSidebar(true)}
                        >
                          <img
                            src={[kodaBustOpen, kodaBustHalf, kodaBustClosed][kodaBlinkFrame]}
                            alt={`${resolveCompanionDisplayName(settings.companionName, settings.ownerProfile)} Chat`}
                            className="nav-koda-bust-img"
                            draggable={false}
                          />
                        </button>
                      </>
                    )}
                  </div>
                );
              })()}
            </div>
          </div>
          )}

          {/* Non-overlapping Chrome Drawers (automatically resize WebContentsView cleanly) */}
          {!hideChromeForFocus && showSmtc && (
            <SmtcController
              smtcState={smtcState}
              onClose={() => setShowSmtc(false)}
            />
          )}

          {!hideChromeForFocus && updateBannerVisible && (
            <div className="update-banner">
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <span className="pill-btn update-banner-pill" style={{ cursor: "default", height: 24, padding: "0 9px", fontSize: 11 }}>
                  {updateState.status === "downloading"
                    ? "Downloading Update"
                    : updateState.status === "installing"
                      ? "Installing Update"
                      : updateState.status === "error"
                        ? "Update Notice"
                        : "Update Available"}
                </span>
                <span>
                  {updateState.status === "downloading"
                    ? `Downloading Vizzard v${updateState.latestVersion ?? ""} (${updateState.progressPercent ?? 0}%)...`
                    : updateState.status === "installing"
                      ? `Applying update v${updateState.latestVersion ?? ""} and restarting...`
                      : updateState.status === "error"
                        ? updateState.error
                        : `New update available: Vizzard v${updateState.latestVersion} (you are on v${updateState.currentVersion})`}
                </span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                {updateState.status === "downloading" && (
                  <div className="update-progress-track">
                    <div
                      className="update-progress-fill"
                      style={{ width: `${Math.max(4, updateState.progressPercent ?? 0)}%` }}
                    />
                  </div>
                )}
                {(updateState.status === "available" || updateState.status === "error") && (
                  <>
                    <button
                      className="pill-btn primary"
                      onClick={() => void api.invoke("update:download-and-install", {})}
                    >
                      Update &amp; Restart
                    </button>
                    <button
                      className="pill-btn"
                      onClick={() => void api.invoke("update:open-release", {})}
                    >
                      View Notes
                    </button>
                    {updateState.latestVersion && (
                      <button
                        className="pill-btn"
                        onClick={() =>
                          void api.invoke("update:dismiss", {
                            version: updateState.latestVersion!,
                          })
                        }
                      >
                        Later
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          )}

          {activeDrawer === "workspaces" && (
            <div className="drawer-band">
              <div className="row-between" style={{ flexWrap: "wrap", gap: 8 }}>
                <strong>Workspaces &amp; Quick Pages</strong>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <button
                    className="pill-btn"
                    onClick={() => {
                      setActiveDrawer(null);
                      navigateActive("vizzard://history");
                    }}
                  >
                    History &amp; Data
                  </button>
                  <button
                    className="pill-btn"
                    onClick={() => {
                      setActiveDrawer(null);
                      navigateActive("vizzard://bookmarks");
                    }}
                  >
                    Bookmarks
                  </button>
                  <button
                    className="pill-btn"
                    onClick={() => {
                      setActiveDrawer(null);
                      navigateActive("vizzard://downloads");
                    }}
                  >
                    Downloads
                  </button>
                  <button
                    className="pill-btn"
                    onClick={() => {
                      setActiveDrawer(null);
                      navigateActive("vizzard://browsetime");
                    }}
                  >
                    Browse Time
                  </button>
                  <button
                    className="pill-btn"
                    onClick={() => {
                      setActiveDrawer(null);
                      void api.invoke("settings:update", {
                        tabLayout: isTopTabs ? "left" : "top",
                      });
                    }}
                  >
                    Switch to {isTopTabs ? "Left Sidebar" : "Top Tabs"}
                  </button>
                  <button
                    className="pill-btn primary"
                    onClick={() => setActiveDrawer("new-workspace")}
                  >
                    + New Workspace
                  </button>
                  <button
                    className="pill-btn"
                    onClick={() => setActiveDrawer(null)}
                  >
                    Close
                  </button>
                </div>
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {workspaces.map((ws) => (
                  <button
                    key={ws.id}
                    className={`pill-btn ${ws.id === activeWorkspaceId ? "primary" : ""}`}
                    onClick={() => {
                      void api.invoke("workspaces:select", { workspaceId: ws.id });
                      setActiveDrawer(null);
                    }}
                  >
                    <WorkspaceBadge name={ws.name} color={ws.accentHex} />
                    <span>{ws.name}</span>
                  </button>
                ))}
              </div>
              {workspaceTabs.length > 0 && (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", paddingTop: 2 }}>
                  <span style={{ fontSize: 11, color: "var(--text-muted)", marginRight: 4 }}>
                    Open Tabs ({workspaceTabs.length}):
                  </span>
                  {workspaceTabs.slice(0, 10).map((t) => (
                    <button
                      key={t.id}
                      className={`pill-btn ${t.id === activeTabId ? "primary" : ""}`}
                      style={{ maxWidth: 210, overflow: "hidden" }}
                      title={t.title || t.url}
                      onClick={() => {
                        void api.invoke("tabs:focus", { tabId: t.id });
                        setActiveDrawer(null);
                      }}
                    >
                      <SiteLogo faviconUrl={t.faviconUrl} pageUrl={t.url} size={12} />
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                        {t.title || t.url}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeDrawer === "new-workspace" && (
            <div className="drawer-band">
              <form
                className="row-between"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!newWsName.trim()) return;
                  void api.invoke("workspaces:create", {
                    name: newWsName.trim(),
                    accentHex: "#3b82f6",
                  });
                  setNewWsName("");
                  setActiveDrawer(null);
                }}
              >
                <input
                  className="field-input"
                  placeholder="Workspace name…"
                  value={newWsName}
                  onChange={(e) => setNewWsName(e.target.value)}
                />
                <button type="submit" className="pill-btn primary">
                  Create
                </button>
              </form>
            </div>
          )}

          {findState.visible && activeTab && (
            <div className="drawer-band">
              <div className="row-between">
                <input
                  ref={findInputRef}
                  className="field-input"
                  style={{ maxWidth: 320 }}
                  placeholder="Find in page (Enter for next)…"
                  value={findState.query}
                  onChange={(e) =>
                    void api.invoke("tabs:find", {
                      tabId: activeTab.id,
                      query: e.target.value,
                      forward: true,
                      findNext: false,
                    })
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      void api.invoke("tabs:find", {
                        tabId: activeTab.id,
                        query: findState.query,
                        forward: !e.shiftKey,
                        findNext: true,
                      });
                    } else if (e.key === "Escape") {
                      void api.invoke("tabs:find-stop", { tabId: activeTab.id, visible: false });
                    }
                  }}
                  autoFocus
                />
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                    {findState.activeMatch} / {findState.totalMatches}
                  </span>
                  <button
                    className="pill-btn"
                    onClick={() =>
                      void api.invoke("tabs:find", {
                        tabId: activeTab.id,
                        query: findState.query,
                        forward: false,
                        findNext: true,
                      })
                    }
                  >
                    Prev
                  </button>
                  <button
                    className="pill-btn"
                    onClick={() =>
                      void api.invoke("tabs:find", {
                        tabId: activeTab.id,
                        query: findState.query,
                        forward: true,
                        findNext: true,
                      })
                    }
                  >
                    Next
                  </button>
                  <button
                    className="pill-btn"
                    onClick={() =>
                      void api.invoke("tabs:find-stop", { tabId: activeTab.id, visible: false })
                    }
                  >
                    Close
                  </button>
                </div>
              </div>
            </div>
          )}

          {activeDrawer === "vpn" && (
            <div className="drawer-band">
              <div className="vpn-panel">
                <div className="vpn-status-card">
                  <div style={{ flex: 1 }}>
                    <strong style={{ fontSize: 13 }}>
                      {activeVpnStatus.phase === "connected"
                        ? activeVpnStatus.backend === "tor"
                          ? `Protected via Anonymous Tor${activeVpnStatus.exitCountry ? ` (${activeVpnStatus.exitCountry.toUpperCase()})` : ""}`
                          : activeVpnStatus.backend === "warp"
                            ? "Protected via Fast Shield (Cloudflare WARP)"
                            : `Protected via ${activeVpnStatus.exitLabel || "WireGuard VPN"}`
                        : activeVpnStatus.phase === "kill-switch-blocked"
                          ? "Internet Paused for Safety (Kill Switch)"
                          : activeVpnStatus.phase === "downloading-engine"
                            ? "Downloading VPN engine (first-time setup)..."
                            : activeVpnStatus.phase === "bootstrapping"
                              ? activeVpnStatus.backend === "tor"
                                ? `Connecting to Tor network (${activeVpnStatus.bootstrapProgress ?? 0}%)...`
                                : "Starting secure connection..."
                              : "VPN is Off"}
                    </strong>
                    <div style={{ fontSize: 11.5, color: "var(--text-secondary)", marginTop: 2 }}>
                      {activeVpnStatus.phase === "connected"
                        ? "All browsing traffic and DNS queries in this workspace are encrypted and private."
                        : activeVpnStatus.phase === "kill-switch-blocked"
                          ? "The VPN dropped unexpectedly, so requests were blocked to hide your real IP."
                          : "Only protects Vizzard tabs in this workspace without affecting other apps."}
                    </div>
                    {(activeVpnStatus.phase === "downloading-engine" ||
                      activeVpnStatus.phase === "bootstrapping") && (
                      <div className="vpn-progress-track">
                        <div
                          className="vpn-progress-fill"
                          style={{
                            width: `${Math.max(12, activeVpnStatus.bootstrapProgress ?? 20)}%`,
                          }}
                        />
                      </div>
                    )}
                    {activeVpnStatus.error && (
                      <div style={{ fontSize: 11, color: "#ef4444", marginTop: 4 }}>
                        {formatVpnError(activeVpnStatus.error)}
                      </div>
                    )}
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                    {activeVpnStatus.phase === "disconnected" && (
                      <button
                        className="pill-btn primary"
                        disabled={vpnBusy}
                        onClick={() => void handleVpnConnect("warp")}
                      >
                        {vpnBusy ? "Connecting..." : "Connect Fast VPN"}
                      </button>
                    )}
                    {activeVpnStatus.phase === "connected" && activeVpnStatus.backend === "tor" && (
                      <button
                        className="pill-btn"
                        disabled={vpnBusy}
                        onClick={() => void api.invoke("vpn:new-identity", {})}
                      >
                        New Tor IP (#{activeVpnStatus.circuitEpoch})
                      </button>
                    )}
                    {activeVpnStatus.phase === "kill-switch-blocked" && (
                      <button
                        className="pill-btn primary"
                        disabled={vpnBusy}
                        onClick={() =>
                          void handleVpnConnect(
                            activeVpnStatus.backend === "off" ? "warp" : activeVpnStatus.backend,
                            activeVpnStatus.profileId,
                          )
                        }
                      >
                        Reconnect
                      </button>
                    )}
                    {(activeVpnStatus.backend !== "off" || activeVpnStatus.phase !== "disconnected") && (
                      <button
                        className={`pill-btn ${activeVpnStatus.phase === "kill-switch-blocked" ? "" : "warn"}`}
                        disabled={vpnBusy}
                        onClick={() => void handleVpnDisconnect()}
                      >
                        {activeVpnStatus.phase === "downloading-engine" ||
                        activeVpnStatus.phase === "bootstrapping"
                          ? "Cancel"
                          : "Turn Off"}
                      </button>
                    )}
                    <button
                      className="pill-btn"
                      disabled={vpnBusy}
                      onClick={() => void handleRunLeakCheck()}
                    >
                      {activeVpnStatus.phase === "connected" ? "Verify Privacy" : "Check My IP"}
                    </button>
                    <button className="pill-btn" onClick={() => setActiveDrawer(null)}>
                      Close
                    </button>
                  </div>
                </div>

                <div
                  className={`vpn-hop-pulse ${
                    activeVpnStatus.phase === "connected"
                      ? "connected"
                      : activeVpnStatus.phase === "kill-switch-blocked"
                        ? "blocked"
                        : activeVpnStatus.phase === "bootstrapping" ||
                            activeVpnStatus.phase === "downloading-engine"
                          ? "booting"
                          : ""
                  }`}
                >
                  <span className="vpn-hop-node">You</span>
                  <span className="vpn-hop-wire">
                    <span className="vpn-hop-dot" />
                    <span className="vpn-hop-caption">
                      {activeVpnStatus.phase === "connected"
                        ? activeVpnStatus.backend === "tor"
                          ? "3-Hop Onion"
                          : "Encrypted Tunnel"
                        : activeVpnStatus.phase === "kill-switch-blocked"
                          ? "Blocked (Safe)"
                          : activeVpnStatus.phase === "bootstrapping" ||
                              activeVpnStatus.phase === "downloading-engine"
                            ? "Connecting..."
                            : "Direct"}
                    </span>
                  </span>
                  {activeVpnStatus.backend === "tor" && activeVpnStatus.phase === "connected" && (
                    <>
                      <span className="vpn-hop-node">Guard</span>
                      <span className="vpn-hop-wire">
                        <span className="vpn-hop-dot" />
                      </span>
                      <span className="vpn-hop-node">Relay</span>
                      <span className="vpn-hop-wire">
                        <span className="vpn-hop-dot" />
                      </span>
                    </>
                  )}
                  <span className="vpn-hop-node exit">
                    {activeVpnStatus.phase === "connected"
                      ? activeVpnStatus.backend === "tor"
                        ? `Exit${activeVpnStatus.exitCountry ? ` (${activeVpnStatus.exitCountry.toUpperCase()})` : ""}`
                        : activeVpnStatus.backend === "warp"
                          ? "Cloudflare Edge"
                          : activeVpnStatus.exitLabel || "VPN Exit"
                      : "Websites"}
                  </span>
                </div>

                <div className="vpn-modes-grid">
                  <button
                    type="button"
                    disabled={vpnBusy}
                    className={`vpn-mode-card ${activeVpnStatus.backend === "warp" ? "active" : ""}`}
                    onClick={() => void handleVpnConnect("warp")}
                  >
                    <strong>One-Click Fast Shield</strong>
                    <small>
                      Free &amp; full speed (Cloudflare WARP). Hides traffic on public Wi-Fi and from your ISP.
                    </small>
                  </button>
                  <button
                    type="button"
                    disabled={vpnBusy}
                    className={`vpn-mode-card ${activeVpnStatus.backend === "tor" ? "active" : ""}`}
                    onClick={() => void handleVpnConnect("tor")}
                  >
                    <strong>Anonymous Onion (Tor)</strong>
                    <small>
                      Free 3-hop privacy network. Best when anonymity matters more than speed.
                    </small>
                  </button>
                  <button
                    type="button"
                    disabled={vpnBusy}
                    className={`vpn-mode-card ${activeVpnStatus.backend === "wireguard" ? "active" : ""}`}
                    onClick={async () => {
                      const res = (await api.invoke("vpn:import-wireguard", {})) as {
                        imported?: boolean;
                        profile?: { id: string };
                      };
                      if (res?.imported && res.profile?.id) {
                        await handleVpnConnect("wireguard", res.profile.id);
                      }
                    }}
                  >
                    <strong>Custom VPN (.conf)</strong>
                    <small>
                      Import a free Proton VPN, Mullvad, or Work WireGuard `.conf` for fast country switching.
                    </small>
                  </button>
                </div>

                <div className="vpn-toggles-row">
                  <label title="If the VPN drops, pause all tab connections instead of falling back to your real IP">
                    <input
                      type="checkbox"
                      checked={vpnKillSwitchDraft}
                      onChange={(e) => setVpnKillSwitchDraft(e.target.checked)}
                    />
                    <span>Auto-pause if VPN drops (Kill Switch)</span>
                  </label>
                  <label title="Prevents browser video/audio APIs from revealing your local or public IP">
                    <input
                      type="checkbox"
                      checked={vpnWebRtcStrictDraft}
                      onChange={(e) => setVpnWebRtcStrictDraft(e.target.checked)}
                    />
                    <span>Block WebRTC IP leaks</span>
                  </label>
                  <label title="Automatically start 3-hop Tor Onion protection whenever Incognito opens">
                    <input
                      type="checkbox"
                      checked={vpnState.autoTorInIncognito}
                      onChange={(e) => void api.invoke("vpn:set-incognito-tor", { enabled: e.target.checked })}
                    />
                    <span>Auto-Tor in Incognito</span>
                  </label>
                  <label>
                    <span>Tor Country:</span>
                    <select
                      className="field-select"
                      style={{ height: 24, fontSize: 11, padding: "0 6px" }}
                      value={vpnExitCountryDraft}
                      onChange={(e) => setVpnExitCountryDraft(e.target.value)}
                    >
                      <option value="">Auto (Fastest)</option>
                      <option value="us">United States</option>
                      <option value="nl">Netherlands</option>
                      <option value="de">Germany</option>
                      <option value="ch">Switzerland</option>
                      <option value="jp">Japan</option>
                      <option value="gb">United Kingdom</option>
                    </select>
                  </label>
                  <label title="Use Snowflake bridges to bypass Tor blocking in censored networks">
                    <input
                      type="checkbox"
                      checked={vpnTorBridgeDraft === "snowflake"}
                      onChange={(e) => setVpnTorBridgeDraft(e.target.checked ? "snowflake" : "none")}
                    />
                    <span>Censorship bridge</span>
                  </label>
                  <label title="Randomize Canvas/Audio noise and spoof GPU/CPU/screen metrics per session in Tor & Incognito">
                    <input
                      type="checkbox"
                      checked={vpnState.antiFingerprintEnabled !== false}
                      onChange={(e) =>
                        void api.invoke("vpn:set-privacy-options", { antiFingerprint: e.target.checked })
                      }
                    />
                    <span>Anti-fingerprinting (Tor &amp; Incognito)</span>
                  </label>
                  <label title="Upgrade all http:// sites to HTTPS first and warn before sending unencrypted HTTP traffic">
                    <input
                      type="checkbox"
                      checked={vpnState.httpsOnlyMode !== false}
                      onChange={(e) =>
                        void api.invoke("vpn:set-privacy-options", { httpsOnlyMode: e.target.checked })
                      }
                    />
                    <span>HTTPS-Only Mode</span>
                  </label>
                  <label title="Automatically switch to advertised Onion-Location .onion mirrors when Tor is active">
                    <input
                      type="checkbox"
                      checked={Boolean(vpnState.autoOnionRedirect)}
                      onChange={(e) =>
                        void api.invoke("vpn:set-privacy-options", { autoOnionRedirect: e.target.checked })
                      }
                    />
                    <span>Auto-open .onion mirrors</span>
                  </label>
                </div>

                {vpnState.profiles.filter((p) => p.backend === "wireguard").length > 0 && (
                  <div className="vpn-profiles-list">
                    {vpnState.profiles
                      .filter((p) => p.backend === "wireguard")
                      .map((prof) => (
                        <div key={prof.id} className="vpn-profile-row">
                          <div>
                            <strong>{prof.name}</strong>{" "}
                            <span style={{ color: "var(--text-muted)" }}>
                              (WireGuard • {prof.endpointHost})
                            </span>
                          </div>
                          <div style={{ display: "flex", gap: 6 }}>
                            <button
                              className="pill-btn primary"
                              disabled={vpnBusy}
                              onClick={() => void handleVpnConnect(prof.backend, prof.id)}
                            >
                              Connect
                            </button>
                            <button
                              className="pill-btn"
                              disabled={vpnBusy}
                              onClick={() => void api.invoke("vpn:delete-profile", { profileId: prof.id })}
                            >
                              Remove
                            </button>
                          </div>
                        </div>
                      ))}
                  </div>
                )}

                {vpnLeakReport && (
                  <div className="vpn-leak-report">
                    {vpnLeakReport.proxyActive ? (
                      <>
                        <span className="vpn-leak-chip">Tunnel: Active</span>
                        <span className={`vpn-leak-chip ${vpnLeakReport.dnsIsolated ? "" : "warn"}`}>
                          DNS: {vpnLeakReport.dnsIsolated ? "No Leaks" : "Check DNS"}
                        </span>
                        <span className={`vpn-leak-chip ${vpnLeakReport.webrtcStrict ? "" : "warn"}`}>
                          WebRTC: {vpnLeakReport.webrtcStrict ? "Blocked" : "Permitted"}
                        </span>
                        <span className={`vpn-leak-chip ${vpnLeakReport.killSwitchArmed ? "" : "warn"}`}>
                          Kill Switch: {vpnLeakReport.killSwitchArmed ? "Armed" : "Off"}
                        </span>
                      </>
                    ) : (
                      <span className="vpn-leak-chip warn">
                        VPN is Off — Connect a mode above to protect your traffic
                      </span>
                    )}
                    {vpnLeakReport.exitIp && (
                      <span className="vpn-leak-chip">
                        {vpnLeakReport.proxyActive ? "Visible IP" : "Your Public IP"}: {vpnLeakReport.exitIp}
                        {vpnLeakReport.country ? ` (${vpnLeakReport.country})` : ""}
                        {typeof vpnLeakReport.latencyMs === "number" ? ` • ${vpnLeakReport.latencyMs}ms` : ""}
                      </span>
                    )}
                    {vpnLeakReport.isTorVerified && (
                      <span className="vpn-leak-chip">Tor Network Verified</span>
                    )}
                    {activeVpnStatus.antiFingerprintActive && (
                      <span className="vpn-leak-chip">Anti-Fingerprint Active</span>
                    )}
                    {vpnLeakReport.org && !vpnLeakReport.isTorVerified && (
                      <span className="vpn-leak-chip">{vpnLeakReport.org}</span>
                    )}
                    {vpnLeakReport.warnings.length > 0 && vpnLeakReport.proxyActive && (
                      <div style={{ width: "100%", color: "var(--text-muted)" }}>
                        {vpnLeakReport.warnings.join(" ")}
                      </div>
                    )}
                  </div>
                )}

                {vpnNote && (
                  <div style={{ fontSize: 11.5, color: "var(--accent)" }}>{vpnNote}</div>
                )}
              </div>
            </div>
          )}

          {activeDrawer === "shield" && (
            <div className="drawer-band">
              <div className="row-between">
                <div>
                  <strong>
                    Vizzard Shield ({adblock.statusKind})
                  </strong>
                  <div style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                    Tab blocked: {adblock.blockedOnActiveTab} • Total: {adblock.blockedTotal} • Rules: {adblock.ruleCount} ({adblock.cosmeticRulesCount} cosmetic, {adblock.scriptletsCount} scriptlets)
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {activeTab && !activeTab.url.startsWith("vizzard://") && (
                    <button
                      className={`pill-btn ${adblock.isActiveTabExcepted ? "warn" : ""}`}
                      onClick={() =>
                        void api.invoke("adblock:toggle-site", { url: activeTab.url })
                      }
                    >
                      {adblock.isActiveTabExcepted ? "Shield Paused on Site" : "Pause on This Site"}
                    </button>
                  )}
                  <button
                    className="pill-btn"
                    onClick={async () => {
                      const res = (await api.invoke("adblock:update-lists", {})) as {
                        message?: string;
                      };
                      setShieldSyncNote(res?.message || "Filter lists checked.");
                    }}
                  >
                    Update Filters
                  </button>
                  <button
                    className={`pill-btn ${adblock.enabled ? "primary" : ""}`}
                    onClick={() => void api.invoke("adblock:toggle", {})}
                  >
                    {adblock.enabled ? "Global Shield On" : "Global Shield Off"}
                  </button>
                </div>
              </div>
              {adblock.blockedHostsOnActiveTab.length > 0 && (
                <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  Blocked trackers on tab: {adblock.blockedHostsOnActiveTab.slice(0, 8).join(", ")}
                </div>
              )}
              {adblock.detectedAdblockExtensions.length > 0 && (
                <div style={{ fontSize: 11, color: "var(--warn)" }}>
                  Adblocker extension handoff detected:{" "}
                  {adblock.detectedAdblockExtensions.map((e) => e.name).join(", ")}. You can manage or remove conflicts on{" "}
                  <button
                    className="pill-btn"
                    onClick={() => {
                      setActiveDrawer(null);
                      navigateActive("vizzard://extensions");
                    }}
                  >
                    vizzard://extensions
                  </button>
                </div>
              )}
              {shieldSyncNote && (
                <div style={{ fontSize: 11, color: "var(--accent)" }}>{shieldSyncNote}</div>
              )}
              <div className="shield-subtabs">
                <button
                  className={`pill-btn ${shieldSubTab === "log" ? "primary" : ""}`}
                  onClick={() => setShieldSubTab("log")}
                >
                  Live Shield Log ({adblock.blockedLogsOnActiveTab?.length ?? 0})
                </button>
                <button
                  className={`pill-btn ${shieldSubTab === "network" ? "primary" : ""}`}
                  onClick={() => setShieldSubTab("network")}
                >
                  Workspace Proxy &amp; DoH
                </button>
              </div>
              {shieldSubTab === "log" ? (
                <div className="shield-log-panel">
                  <div className="row-between" style={{ fontSize: 11 }}>
                    <span style={{ color: "var(--text-muted)" }}>
                      {(adblock.blockedLogsOnActiveTab?.length ?? 0) > 0
                        ? "Blocked requests on current tab (click Allow Host to unblock)"
                        : "No blocked third-party requests recorded on this tab yet."}
                    </span>
                    {(adblock.blockedLogsOnActiveTab?.length ?? 0) > 0 && (
                      <button
                        className="pill-btn"
                        onClick={() => void api.invoke("adblock:clear-logs", {})}
                      >
                        Clear Log
                      </button>
                    )}
                  </div>
                  {(adblock.blockedLogsOnActiveTab?.length ?? 0) > 0 && (
                    <div className="shield-log-list">
                      {adblock.blockedLogsOnActiveTab!.slice(0, 20).map((entry) => (
                        <div key={entry.id} className="shield-log-row">
                          <span className="shield-log-type">{entry.resourceType}</span>
                          <div className="shield-log-main" title={entry.url}>
                            <strong>{entry.host}</strong>
                            <span>{entry.url}</span>
                          </div>
                          <button
                            className="pill-btn"
                            title={`Allow all requests to ${entry.host} in this workspace`}
                            onClick={() =>
                              void api.invoke("adblock:allow-host", {
                                host: entry.host,
                                allow: true,
                              })
                            }
                          >
                            Allow
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  {(settings.adblockAllowedHosts?.length ?? 0) > 0 && (
                    <div className="shield-allowed-hosts">
                      <span>Allowed hosts:</span>
                      {settings.adblockAllowedHosts!.map((h) => (
                        <button
                          key={h}
                          className="pill-btn"
                          title={`Re-block ${h}`}
                          onClick={() =>
                            void api.invoke("adblock:allow-host", { host: h, allow: false })
                          }
                        >
                          {h} <IconClose size={9} />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <form
                  className="shield-network-form"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    await api.invoke("network:apply-workspace", {
                      config: {
                        proxyMode: proxyModeDraft,
                        proxyRules: proxyRulesDraft.trim(),
                        proxyBypassRules: proxyBypassDraft.trim(),
                        dohPreset: dohPresetDraft,
                        dohCustomUrl: dohCustomDraft.trim(),
                      },
                    });
                    setNetworkApplyNote("Applied proxy & DoH rules to active workspace.");
                    setTimeout(() => setNetworkApplyNote(""), 3000);
                  }}
                >
                  <div className="shield-net-row">
                    <label>
                      <span>Proxy Mode</span>
                      <select
                        className="field-select"
                        value={proxyModeDraft}
                        onChange={(e) => setProxyModeDraft(e.target.value as "direct" | "manual")}
                      >
                        <option value="direct">Direct (System Default)</option>
                        <option value="manual">Manual HTTP / SOCKS5 Proxy</option>
                      </select>
                    </label>
                    <label>
                      <span>DNS-over-HTTPS</span>
                      <select
                        className="field-select"
                        value={dohPresetDraft}
                        onChange={(e) =>
                          setDohPresetDraft(
                            e.target.value as "system" | "cloudflare" | "quad9" | "google" | "nextdns" | "custom",
                          )
                        }
                      >
                        <option value="system">Automatic (Default)</option>
                        <option value="cloudflare">Cloudflare (1.1.1.1)</option>
                        <option value="quad9">Quad9 Security</option>
                        <option value="google">Google Public DNS</option>
                        <option value="nextdns">NextDNS</option>
                        <option value="custom">Custom DoH URL</option>
                      </select>
                    </label>
                  </div>
                  {proxyModeDraft === "manual" && (
                    <div className="shield-net-row">
                      <label style={{ flex: 2 }}>
                        <span>Proxy Server (e.g. socks5://127.0.0.1:9050 or http://127.0.0.1:8080)</span>
                        <input
                          className="field-input"
                          placeholder="socks5://127.0.0.1:9050"
                          value={proxyRulesDraft}
                          onChange={(e) => setProxyRulesDraft(e.target.value)}
                        />
                      </label>
                      <label style={{ flex: 1 }}>
                        <span>Bypass List</span>
                        <input
                          className="field-input"
                          placeholder="localhost,127.0.0.1"
                          value={proxyBypassDraft}
                          onChange={(e) => setProxyBypassDraft(e.target.value)}
                        />
                      </label>
                    </div>
                  )}
                  {dohPresetDraft === "custom" && (
                    <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11 }}>
                      <span>Custom HTTPS DoH Endpoint</span>
                      <input
                        className="field-input"
                        placeholder="https://dns.example.com/dns-query"
                        value={dohCustomDraft}
                        onChange={(e) => setDohCustomDraft(e.target.value)}
                      />
                    </label>
                  )}
                  <div className="row-between">
                    <span style={{ fontSize: 11, color: "var(--ok)" }}>{networkApplyNote}</span>
                    <button type="submit" className="pill-btn primary">
                      Apply Workspace Network
                    </button>
                  </div>
                </form>
              )}
              {activeTab && !activeTab.url.startsWith("vizzard://") && (
                <div className="row-between" style={{ fontSize: 11.5, paddingTop: 4 }}>
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <span>Zoom: {Math.round((activeTab.zoomFactor || 1) * 100)}%</span>
                    <button
                      className="pill-btn"
                      onClick={() => void api.invoke("tabs:zoom", { tabId: activeTab.id, action: "out" })}
                    >
                      -
                    </button>
                    <button
                      className="pill-btn"
                      onClick={() => void api.invoke("tabs:zoom", { tabId: activeTab.id, action: "reset" })}
                    >
                      100%
                    </button>
                    <button
                      className="pill-btn"
                      onClick={() => void api.invoke("tabs:zoom", { tabId: activeTab.id, action: "in" })}
                    >
                      +
                    </button>
                  </div>
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <button
                      className="pill-btn"
                      onClick={async () => {
                        const r = (await api.invoke("tabs:copy-highlight-link", {
                          tabId: activeTab.id,
                        })) as { url?: string };
                        setCopiedHighlightNote(r?.url ? "Highlight link copied!" : "");
                      }}
                    >
                      Copy Link to Selection
                    </button>
                    {copiedHighlightNote && (
                      <span style={{ color: "var(--ok)" }}>{copiedHighlightNote}</span>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {activeDrawer === "reader" && readerMarkdown !== null && (
            <div className="drawer-band" style={{ maxHeight: 260, overflowY: "auto" }}>
              <div className="row-between">
                <strong>Clean Markdown Reader ({activeTab?.title})</strong>
                <button className="pill-btn" onClick={() => setActiveDrawer(null)}>
                  Close Reader
                </button>
              </div>
              <pre
                style={{
                  whiteSpace: "pre-wrap",
                  fontSize: 12,
                  lineHeight: 1.5,
                  color: "var(--text-secondary)",
                  userSelect: "text",
                }}
              >
                {readerMarkdown}
              </pre>
            </div>
          )}

          {activeDrawer === "extensions" && (
            <div className="drawer-band">
              <div className="row-between">
                <strong>Extensions ({extensions.length})</strong>
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    className="pill-btn primary"
                    onClick={() => {
                      setActiveDrawer(null);
                      navigateActive("vizzard://extensions");
                    }}
                  >
                    Manage &amp; Web Store
                  </button>
                  <button className="pill-btn" onClick={() => setActiveDrawer(null)}>
                    Close
                  </button>
                </div>
              </div>
              <div className="session-list">
                {extensions.map((ext) => (
                  <div key={ext.id} className="session-row">
                    <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                      {ext.iconDataUrl ? (
                        <img className="toolbar-ext-icon" src={ext.iconDataUrl} alt="" />
                      ) : (
                        <IconPuzzle size={15} />
                      )}
                      <div className="session-row-info">
                        <strong>{ext.name}</strong>
                        <span className="session-row-meta">
                          v{ext.version}{ext.description ? ` • ${ext.description}` : ""}
                        </span>
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                      {ext.popupPath && (
                        <button
                          className="pill-btn primary"
                          onClick={(e) => {
                            const r = e.currentTarget.getBoundingClientRect();
                            void api.invoke("extensions:open-popup", {
                              extensionId: ext.id,
                              anchorRect: {
                                x: Math.round(r.left),
                                y: Math.round(r.top),
                                width: Math.round(r.width),
                                height: Math.round(r.height),
                              },
                            });
                          }}
                        >
                          Open
                        </button>
                      )}
                      <button
                        className={`pill-btn ${ext.pinned ? "primary" : ""}`}
                        title={ext.pinned ? "Unpin from Toolbar" : "Pin to Toolbar"}
                        onClick={() =>
                          void api.invoke("extensions:toggle-pin", { extensionId: ext.id })
                        }
                      >
                        <IconPin size={11} />
                        <span>{ext.pinned ? "Pinned" : "Pin"}</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {activeDrawer === "sessions" && (
            <div className="drawer-band sessions-drawer">
              <div className="row-between">
                <strong>
                  Saved Sessions ({savedSessions.length})
                </strong>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                  <button
                    className="pill-btn"
                    title="Close duplicate URLs and organize open tabs by domain"
                    onClick={async () => {
                      const res = (await api.invoke("tabs:cleanup-workspace", {
                        deduplicate: true,
                        groupByDomain: true,
                        archiveStaleMinutes: 0,
                      })) as {
                        duplicatesClosed?: number;
                        domainsGrouped?: number;
                      };
                      setCleanupStatus(
                        `Closed ${res?.duplicatesClosed ?? 0} duplicates, grouped ${res?.domainsGrouped ?? 0} domain bundle(s).`,
                      );
                    }}
                  >
                    Clean Up Tabs
                  </button>
                  <button
                    className="pill-btn"
                    title="Archive idle background tabs (>30m) into a Saved Session and deduplicate"
                    onClick={async () => {
                      const res = (await api.invoke("tabs:cleanup-workspace", {
                        deduplicate: true,
                        groupByDomain: true,
                        archiveStaleMinutes: 30,
                      })) as {
                        duplicatesClosed?: number;
                        staleArchived?: number;
                        savedSessionName?: string;
                      };
                      setCleanupStatus(
                        res?.staleArchived
                          ? `Archived ${res.staleArchived} idle tab(s) to "${res.savedSessionName || "Session"}" & closed ${res.duplicatesClosed ?? 0} duplicates.`
                          : `Closed ${res?.duplicatesClosed ?? 0} duplicates; no idle tabs older than 30m.`,
                      );
                    }}
                  >
                    Archive Idle Tabs
                  </button>
                  <button className="pill-btn" onClick={() => setActiveDrawer(null)}>
                    Close
                  </button>
                </div>
              </div>
              {cleanupStatus && (
                <div style={{ fontSize: 11.5, color: "var(--accent)" }}>{cleanupStatus}</div>
              )}
              <form
                className="row-between"
                style={{ gap: 8 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  const wsName =
                    workspaces.find((w) => w.id === activeWorkspaceId)?.name ?? "Workspace";
                  const stamp = new Date().toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  });
                  const name = sessionNameInput.trim() || `${wsName} (${stamp})`;
                  void api.invoke("sessions:save-current", { name });
                  setSessionNameInput("");
                }}
              >
                <input
                  className="field-input"
                  placeholder="Name this workspace snapshot (tabs & split groups)..."
                  value={sessionNameInput}
                  onChange={(e) => setSessionNameInput(e.target.value)}
                />
                <button type="submit" className="pill-btn primary">
                  Save Current Session
                </button>
              </form>
              {savedSessions.length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  No saved sessions yet in this workspace. Save your current open tabs and split layouts to restore them anytime.
                </div>
              ) : (
                <div className="session-list">
                  {savedSessions.map((col) => (
                    <div key={col.id} className="session-row">
                      <div className="session-row-info">
                        <strong>{col.name}</strong>
                        <span className="session-row-meta">
                          {col.tabs.length} tab{col.tabs.length === 1 ? "" : "s"}
                          {(col.groups?.length ?? 0) > 0
                            ? ` • ${col.groups!.length} split group${col.groups!.length === 1 ? "" : "s"}`
                            : ""}
                          {" • "}
                          {new Date(col.createdAt).toLocaleString([], {
                            month: "short",
                            day: "numeric",
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </span>
                      </div>
                      <div style={{ display: "flex", gap: 6 }}>
                        <button
                          className="pill-btn primary"
                          onClick={() => {
                            void api.invoke("sessions:restore", { collectionId: col.id });
                            setActiveDrawer(null);
                          }}
                        >
                          Restore
                        </button>
                        <button
                          className="pill-btn danger"
                          onClick={() =>
                            void api.invoke("sessions:delete", { collectionId: col.id })
                          }
                        >
                          Delete
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeDrawer === "audio-mixer" && (
            <div className="drawer-band audio-mixer-drawer">
              <div className="row-between">
                <strong>Tab Media & Audio Hub</strong>
                <div style={{ display: "flex", gap: 6 }}>
                  {audibleTabs.length > 0 && (
                    <button
                      className="pill-btn"
                      onClick={() => {
                        for (const t of audibleTabs) {
                          if (!t.isAudioMuted) {
                            void api.invoke("tabs:toggle-mute", { tabId: t.id });
                          }
                        }
                      }}
                    >
                      Mute All
                    </button>
                  )}
                  <button className="pill-btn" onClick={() => setActiveDrawer(null)}>
                    Close
                  </button>
                </div>
              </div>
              {audibleTabs.length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  No tabs are currently playing audio or video.
                </div>
              ) : (
                <div className="audio-mixer-list">
                  {audibleTabs.map((t) => {
                    const volPct = Math.round((t.volume ?? 1) * 100);
                    const wsName = workspaces.find((w) => w.id === t.workspaceId)?.name ?? "Tab";
                    return (
                      <div key={t.id} className="audio-mixer-row">
                        <button
                          className="audio-mixer-tab-btn"
                          title="Jump to tab"
                          onClick={() => void api.invoke("tabs:focus", { tabId: t.id })}
                        >
                          <SiteLogo faviconUrl={t.faviconUrl} pageUrl={t.url} size={14} />
                          <span className="audio-mixer-title">{t.title || t.url}</span>
                          <span className="audio-mixer-ws">{wsName}</span>
                        </button>
                        <button
                          className="pill-btn"
                          title="Play / Pause media in tab"
                          onClick={() => void api.invoke("tabs:media-play-pause", { tabId: t.id })}
                        >
                          <IconPlay size={11} />
                        </button>
                        {!t.url.startsWith("vizzard://") && (
                          <button
                            className={`pill-btn ${t.isInPip ? "primary" : ""}`}
                            title={
                              t.isInPip
                                ? "Return tab from Picture-in-Picture"
                                : "Pop out to floating Picture-in-Picture"
                            }
                            onClick={() => void api.invoke("tabs:toggle-pip", { tabId: t.id })}
                          >
                            <IconPip size={12} />
                            <span>{t.isInPip ? "Return" : "PiP"}</span>
                          </button>
                        )}
                        <input
                          type="range"
                          min={0}
                          max={100}
                          value={t.isAudioMuted ? 0 : volPct}
                          className="audio-mixer-slider"
                          onChange={(e) =>
                            void api.invoke("tabs:set-volume", {
                              tabId: t.id,
                              volume: Number(e.target.value) / 100,
                            })
                          }
                        />
                        <span className="audio-mixer-pct">
                          {t.isAudioMuted ? "Muted" : `${volPct}%`}
                        </span>
                        <button
                          className="pill-btn"
                          onClick={() => void api.invoke("tabs:toggle-mute", { tabId: t.id })}
                        >
                          {t.isAudioMuted ? "Unmute" : "Mute"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {activeDrawer === "vault" && (
            <div className="drawer-band vault-drawer">
              <div className="row-between">
                <strong>
                  Workspace Password Vault ({vaultState.entries.length})
                </strong>
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  {generatedPwdNote && (
                    <span style={{ fontSize: 11, color: "var(--ok)" }}>{generatedPwdNote}</span>
                  )}
                  <button
                    className="pill-btn"
                    onClick={async () => {
                      const res = (await api.invoke("vault:generate-password", {})) as {
                        password?: string;
                      };
                      if (res?.password) {
                        await navigator.clipboard.writeText(res.password).catch(() => {});
                        setGeneratedPwdNote("Strong password copied");
                        setTimeout(() => setGeneratedPwdNote(""), 2500);
                      }
                    }}
                  >
                    Generate Password
                  </button>
                  <button
                    className="pill-btn primary"
                    onClick={() => {
                      setActiveDrawer(null);
                      navigateActive("vizzard://passwords");
                    }}
                  >
                    Manage Passwords
                  </button>
                  <button className="pill-btn" onClick={() => setActiveDrawer(null)}>
                    Close
                  </button>
                </div>
              </div>
              {activeOriginVaultEntries.length > 0 ? (
                <div className="vault-quick-list">
                  {activeOriginVaultEntries.map((entry) => (
                    <div key={entry.id} className="vault-quick-row">
                      <span className="vault-quick-user">
                        <strong>{entry.username}</strong>
                        <span className="vault-quick-origin">{entry.origin}</span>
                      </span>
                      <div style={{ display: "flex", gap: 6 }}>
                        <button
                          className="pill-btn primary"
                          onClick={() => {
                            void api.invoke("vault:fill-active", { entryId: entry.id });
                            setActiveDrawer(null);
                          }}
                        >
                          Fill Login
                        </button>
                        <button
                          className="pill-btn"
                          onClick={() =>
                            void api.invoke("vault:copy-password", { entryId: entry.id })
                          }
                        >
                          Copy Password
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  No saved logins for this site in the active workspace. Log in on any site to save credentials locally (OS-encrypted).
                </div>
              )}
            </div>
          )}

          {permissionsState.pendingPrompt && (() => {
            const p = permissionsState.pendingPrompt;
            const permNames: Record<SitePermissionKind, string> = {
              media: "Camera & Microphone",
              geolocation: "Location",
              notifications: "Notifications",
              "clipboard-read": "Clipboard",
              "display-capture": "Screen Sharing",
              "idle-detection": "Activity Status",
              midi: "MIDI Devices",
            };
            return (
              <div className="vault-save-banner">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <IconShield size={14} />
                  <span>
                    <strong>{p.origin}</strong> requests access to{" "}
                    <strong>{permNames[p.permission] ?? p.permission}</strong>
                  </span>
                </span>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5, color: "var(--text-secondary)", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={rememberPermission}
                      onChange={(e) => setRememberPermission(e.target.checked)}
                    />
                    Remember
                  </label>
                  <button
                    className="pill-btn primary"
                    onClick={() =>
                      void api.invoke("permissions:respond", {
                        promptId: p.id,
                        allow: true,
                        remember: rememberPermission,
                      })
                    }
                  >
                    Allow
                  </button>
                  <button
                    className="pill-btn"
                    onClick={() =>
                      void api.invoke("permissions:respond", {
                        promptId: p.id,
                        allow: false,
                        remember: rememberPermission,
                      })
                    }
                  >
                    Block
                  </button>
                </div>
              </div>
            );
          })()}

          {profileState.quickLoginPrompt && selectedQuickLoginAccount && !isIncognito && (
            <div className="quick-login-banner">
              <div className="quick-login-banner-left">
                <span className="quick-login-google-badge">
                  <IconGoogle size={16} />
                </span>
                <div className="quick-login-copy">
                  <span className="quick-login-title">
                    Sign in to{" "}
                    <strong>
                      {(() => {
                        try {
                          return new URL(profileState.quickLoginPrompt.origin).hostname;
                        } catch {
                          return profileState.quickLoginPrompt.origin;
                        }
                      })()}
                    </strong>{" "}
                    with Google
                  </span>
                  <span className="quick-login-sub">
                    {profileState.quickLoginPrompt.hasGoogleSso
                      ? "Google Sign-In detected on this page"
                      : "Login form detected — quick-continue with your saved Google ID"}
                  </span>
                </div>
              </div>
              <div className="quick-login-actions">
                {profileState.accounts.length > 1 && (
                  <select
                    className="quick-login-select"
                    value={selectedQuickLoginAccount.id}
                    aria-label="Choose saved Google account"
                    onChange={(e) => setQuickLoginAccountId(e.target.value)}
                  >
                    {profileState.accounts.map((acc) => (
                      <option key={acc.id} value={acc.id}>
                        {acc.email}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  className="pill-btn primary quick-continue-btn"
                  onClick={() =>
                    void api.invoke("profile:continue-with-google", {
                      tabId: profileState.quickLoginPrompt?.tabId,
                      accountId: selectedQuickLoginAccount.id,
                    })
                  }
                >
                  Continue with {selectedQuickLoginAccount.email}
                </button>
                <button
                  className="icon-btn"
                  title="Dismiss for this site"
                  aria-label="Dismiss quick Google sign-in"
                  onClick={() =>
                    void api.invoke("profile:dismiss-quick-login", {
                      origin: profileState.quickLoginPrompt?.origin,
                    })
                  }
                >
                  <IconClose size={13} />
                </button>
              </div>
            </div>
          )}

          {vaultState.pendingSave && (
            <div className="vault-save-banner">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <IconKey size={14} />
                <span>
                  Save password for <strong>{vaultState.pendingSave.username}</strong> on{" "}
                  <strong>{vaultState.pendingSave.origin}</strong>?
                </span>
              </span>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  className="pill-btn primary"
                  disabled={!vaultState.encryptionAvailable}
                  title={vaultState.encryptionAvailable ? "Save using OS encryption" : "OS encryption is unavailable; password saving is disabled"}
                  onClick={() =>
                    void api.invoke("vault:save-pending", {
                      promptId: vaultState.pendingSave!.id,
                    })
                  }
                >
                  {vaultState.encryptionAvailable ? "Save" : "Encryption unavailable"}
                </button>
                <button
                  className="pill-btn"
                  onClick={() =>
                    void api.invoke("vault:dismiss-pending", {
                      promptId: vaultState.pendingSave!.id,
                    })
                  }
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {completedDownloadToast && (
            <div className="download-toast-banner">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <IconDownload size={14} />
                <span>
                  Download complete: <strong>{completedDownloadToast.filename}</strong>
                </span>
              </span>
              <div style={{ display: "flex", gap: 6 }}>
                {completedDownloadToast.savePath && (
                  <>
                    <button
                      className="pill-btn primary"
                      onClick={() => {
                        void api.invoke("downloads:open-file", {
                          savePath: completedDownloadToast.savePath,
                        });
                        setCompletedDownloadToast(null);
                      }}
                    >
                      Open
                    </button>
                    <button
                      className="pill-btn"
                      onClick={() => {
                        void api.invoke("downloads:open-folder", {
                          savePath: completedDownloadToast.savePath,
                        });
                        setCompletedDownloadToast(null);
                      }}
                    >
                      Show in Folder
                    </button>
                  </>
                )}
                <button
                  className="pill-btn"
                  onClick={() => setCompletedDownloadToast(null)}
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {activeDrawer === "downloads" && (
            <div className="drawer-band">
              <div className="row-between">
                <strong>Recent Downloads ({downloads.length})</strong>
                <button
                  className="pill-btn"
                  onClick={() => {
                    setActiveDrawer(null);
                    navigateActive("vizzard://downloads");
                  }}
                >
                  Open Downloads Page
                </button>
              </div>
              {downloads.slice(0, 4).map((d) => {
                const pct =
                  d.totalBytes > 0 ? Math.min(100, Math.round((d.receivedBytes / d.totalBytes) * 100)) : 0;
                const speedText = formatSpeed(d.speedBytesPerSec);
                const etaText = formatEta(d.etaSeconds);
                return (
                  <div key={d.id} className="download-drawer-item">
                    <div className="row-between" style={{ fontSize: 12 }}>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: 500 }}>
                        {d.filename}
                      </span>
                      <div style={{ display: "flex", gap: 6, alignItems: "center", flexShrink: 0 }}>
                        <span style={{ color: "var(--text-muted)", fontSize: 11 }}>
                          {d.state === "progressing"
                            ? d.isPaused
                              ? `Paused (${pct}%)`
                              : `${pct}%${speedText ? ` • ${speedText}` : ""}${etaText ? ` • ${etaText}` : ""}`
                            : d.state}
                        </span>
                        {d.state === "progressing" && (
                          <>
                            <button
                              className="pill-btn"
                              onClick={() =>
                                void api.invoke(d.isPaused ? "downloads:resume" : "downloads:pause", {
                                  id: d.id,
                                })
                              }
                            >
                              {d.isPaused ? <IconPlay size={11} /> : <IconPause size={11} />}
                              <span>{d.isPaused ? "Resume" : "Pause"}</span>
                            </button>
                            <button
                              className="pill-btn danger"
                              onClick={() => void api.invoke("downloads:cancel", { id: d.id })}
                            >
                              Cancel
                            </button>
                          </>
                        )}
                        {d.state === "completed" && d.savePath && (
                          <button
                            className="pill-btn"
                            onClick={() =>
                              void api.invoke("downloads:open-file", { savePath: d.savePath })
                            }
                          >
                            Open
                          </button>
                        )}
                      </div>
                    </div>
                    {d.state === "progressing" && (
                      <div className="download-progress-track">
                        <div
                          className={`download-progress-bar ${d.isPaused ? "paused" : ""}`}
                          style={{ width: `${Math.max(4, pct)}%` }}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Multi-Pane / Single Viewport Mount Stage */}
          <div ref={viewportStageRef} className="viewport-stage">
            {activeTab &&
              isInternalRoute &&
              activeTab.effectiveMode !== "human" && (() => {
                const cMeta = resolveCompanionCursorMeta(activeCompanionVar);
                const isAgentCtrl = activeTab.effectiveMode === "agent";
                return (
                  <div
                    className={`floating-control-pill ${activeTab.effectiveMode}`}
                    style={
                      {
                        "--fc-accent": cMeta.color,
                        ...(floatingHudPos
                          ? { left: floatingHudPos.x, top: floatingHudPos.y, transform: "none" }
                          : {}),
                      } as React.CSSProperties
                    }
                  >
                    <div
                      className="floating-control-pill-hdr"
                      title="Drag to move"
                      onPointerDown={(e) => {
                        if (e.button !== 0) return;
                        const box = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
                        const stage = viewportStageRef.current?.getBoundingClientRect();
                        const offX = e.clientX - box.left;
                        const offY = e.clientY - box.top;
                        const onMove = (ev: PointerEvent) => {
                          if (!stage) return;
                          const nx = Math.max(8, Math.min(stage.width - box.width - 8, Math.round(ev.clientX - stage.left - offX)));
                          const ny = Math.max(8, Math.min(stage.height - box.height - 8, Math.round(ev.clientY - stage.top - offY)));
                          setFloatingHudPos({ x: nx, y: ny });
                        };
                        const onUp = () => {
                          window.removeEventListener("pointermove", onMove);
                          window.removeEventListener("pointerup", onUp);
                        };
                        window.addEventListener("pointermove", onMove);
                        window.addEventListener("pointerup", onUp);
                      }}
                    >
                      <span>{isAgentCtrl ? `Controlled by ${cMeta.name}` : "Handed over to you"}</span>
                    </div>
                    <div className="floating-control-pill-card">
                      <span className="floating-control-pill-beacon" aria-hidden="true" />
                      <span className="floating-control-pill-status">
                        {isAgentCtrl
                          ? activeTab.agentCursor?.visible
                            ? `${activeTab.agentCursor.label}...`
                            : "Working on task"
                          : "Paused — your turn to interact"}
                      </span>
                      <div className="floating-control-pill-actions">
                        {isAgentCtrl ? (
                          <>
                            <button
                              type="button"
                              className="fc-btn fc-takeover"
                              onClick={() => void api.invoke("tabs:take-over", { tabId: activeTab.id })}
                            >
                              Take over
                            </button>
                            <button
                              type="button"
                              className="fc-btn fc-stop"
                              onClick={() => void api.invoke("chat:stop", {})}
                            >
                              Stop
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="fc-btn fc-handback"
                              onClick={() => void api.invoke("tabs:hand-back", { tabId: activeTab.id })}
                            >
                              Hand back
                            </button>
                            <button
                              type="button"
                              className="fc-btn fc-stop"
                              onClick={() => void api.invoke("chat:stop", {})}
                            >
                              Stop
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })()}
            {activeTab?.isLoading && <div className="nav-loading-bar" aria-hidden="true" />}

            {isGrouped ? (() => {
              const resolvedLayout =
                groupedTabs.length === 2
                  ? groupLayout === "rows"
                    ? "rows"
                    : "cols"
                  : groupedTabs.length === 3
                    ? groupLayout === "columns"
                      ? "cols"
                      : groupLayout === "focus-right"
                        ? "focus-right"
                        : groupLayout === "focus-top"
                          ? "focus-top"
                          : "focus-left"
                    : groupLayout === "focus-left"
                      ? "focus-left"
                      : groupLayout === "focus-top"
                        ? "focus-top"
                        : groupLayout === "columns"
                          ? "cols"
                          : "grid-2x2";

              const effCol = resizeState ? liveResizeRatiosRef.current.col : groupRatios.col;
              const effRow = resizeState ? liveResizeRatiosRef.current.row : groupRatios.row;

              const layoutOptions: Array<{
                id: GroupLayoutPreset;
                icon: React.ReactNode;
                label: string;
                title: string;
              }> =
                groupedTabs.length === 2
                  ? [
                      { id: "columns", icon: <IconLayoutCols size={12} />, label: "Side-by-Side", title: "2 Columns" },
                      { id: "rows", icon: <IconLayoutRows size={12} />, label: "Top / Bottom", title: "2 Rows" },
                    ]
                  : groupedTabs.length === 3
                    ? [
                        { id: "focus-left", icon: <IconLayoutFocusLeft size={12} />, label: "1 Left + 2 Right", title: "1 Primary Left, 2 Secondary Right" },
                        { id: "focus-right", icon: <IconLayoutFocusRight size={12} />, label: "2 Left + 1 Right", title: "2 Secondary Left, 1 Primary Right" },
                        { id: "focus-top", icon: <IconLayoutFocusTop size={12} />, label: "1 Top + 2 Bottom", title: "1 Primary Top, 2 Secondary Bottom" },
                        { id: "columns", icon: <IconLayoutMultiCols size={12} />, label: "3 Columns", title: "3 Equal Columns" },
                      ]
                    : [
                        { id: "grid-2x2", icon: <IconMediaGrid size={12} />, label: "2x2 Grid", title: "2x2 Quadrant Grid" },
                        { id: "focus-left", icon: <IconLayoutFocusLeft size={12} />, label: "1 Left + 3 Right", title: "1 Primary Left, 3 Secondary Right" },
                        { id: "focus-top", icon: <IconLayoutFocusTop size={12} />, label: "1 Top + 3 Bottom", title: "1 Primary Top, 3 Secondary Bottom" },
                        { id: "columns", icon: <IconLayoutMultiCols size={12} />, label: "4 Columns", title: "4 Equal Columns" },
                      ];

              const activeOptionId =
                resolvedLayout === "cols" ? "columns" : resolvedLayout;

              const showColResizer =
                resolvedLayout === "focus-left" ||
                resolvedLayout === "focus-right" ||
                resolvedLayout === "grid-2x2" ||
                (groupedTabs.length === 2 && resolvedLayout === "cols");
              const showRowResizer =
                resolvedLayout === "rows" ||
                resolvedLayout === "focus-top" ||
                resolvedLayout === "grid-2x2" ||
                (groupedTabs.length === 3 &&
                  (resolvedLayout === "focus-left" || resolvedLayout === "focus-right"));

              return (
                <div className="grouped-shell">
                  <div className="group-layout-bar">
                    <span className="group-layout-label">
                      Grouped ({groupedTabs.length})
                    </span>
                    <div className="group-layout-pills">
                      {layoutOptions.map((opt) => (
                        <button
                          key={opt.id}
                          className={`group-layout-btn ${activeOptionId === opt.id ? "active" : ""}`}
                          title={opt.title}
                          onClick={() =>
                            void api.invoke("tabs:group-set-layout", { layout: opt.id })
                          }
                        >
                          {opt.icon}
                          <span>{opt.label}</span>
                        </button>
                      ))}
                    </div>
                    <div className="group-layout-right">
                      <button
                        className="group-layout-btn"
                        title="Reset pane sizes to 50/50"
                        onClick={() =>
                          void api.invoke("tabs:group-resize", { col: 0.5, row: 0.5 })
                        }
                      >
                        50/50
                      </button>
                      <button
                        className="group-layout-btn danger"
                        title="Ungroup all tabs back to single view"
                        onClick={() => void api.invoke("tabs:toggle-split", {})}
                      >
                        Ungroup
                      </button>
                    </div>
                  </div>

                  <div
                    ref={groupedStageRef}
                    className={`grouped-stage count-${groupedTabs.length} layout-${resolvedLayout}${resizeState ? " is-resizing" : ""}`}
                    style={
                      {
                        "--group-col": `${(effCol * 100).toFixed(2)}%`,
                        "--group-row": `${(effRow * 100).toFixed(2)}%`,
                      } as React.CSSProperties
                    }
                  >
                    {groupedTabs.map((paneTab, slotIdx) => {
                      const isFocused = paneTab.id === activeTabId;
                      const nextSlot = (slotIdx + 1) % groupedTabs.length;
                      return (
                        <div
                          key={paneTab.id}
                          className={`grouped-pane slot-${slotIdx} ${isFocused ? "focused" : ""}`}
                        >
                          <div
                            className="grouped-pane-header"
                            onPointerDown={(e) => beginTabDrag(paneTab.id, e)}
                            onClick={() => void api.invoke("tabs:focus", { tabId: paneTab.id })}
                            title="Click to focus • Drag to swap pane position"
                          >
                            <SiteLogo faviconUrl={paneTab.faviconUrl} pageUrl={paneTab.url} size={13} />
                            <span className="grouped-pane-title">{paneTab.title || paneTab.url}</span>
                            <div className="grouped-pane-actions" onClick={(e) => e.stopPropagation()}>
                              <button
                                className="pane-hdr-btn"
                                title={`Swap with pane ${nextSlot + 1}`}
                                onClick={() =>
                                  void api.invoke("tabs:group-swap", {
                                    slotA: slotIdx,
                                    slotB: nextSlot,
                                  })
                                }
                              >
                                <IconSwap size={12} />
                              </button>
                              <button
                                className="pane-hdr-btn"
                                title="Expand tab to full view"
                                onClick={() => {
                                  void api.invoke("tabs:toggle-split", { tabId: paneTab.id });
                                  void api.invoke("tabs:focus", { tabId: paneTab.id });
                                }}
                              >
                                <IconExpand size={11} />
                              </button>
                              <button
                                className="pane-hdr-btn close"
                                title="Remove from group"
                                onClick={() =>
                                  void api.invoke("tabs:group-remove", { tabId: paneTab.id })
                                }
                              >
                                <IconClose size={11} />
                              </button>
                            </div>
                          </div>
                          <div
                            ref={(el) => {
                              paneViewportRefs.current[slotIdx] = el;
                            }}
                            className="viewport-pane-body"
                          >
                            {((resizeState && resizeState.thumbnails[paneTab.id]) ||
                              modalBackdropThumbs?.[paneTab.id]) && (
                              <img
                                src={
                                  resizeState?.thumbnails[paneTab.id] ||
                                  modalBackdropThumbs?.[paneTab.id]
                                }
                                alt=""
                                className="resize-preview-img"
                                draggable={false}
                              />
                            )}
                            {paneTab.isInPip && (
                              <div className="pip-placeholder-card">
                                <IconPip size={24} />
                                <h3>Playing in Picture-in-Picture</h3>
                                <p>{paneTab.title || paneTab.url}</p>
                                <button
                                  className="pill-btn primary"
                                  onClick={() =>
                                    void api.invoke("tabs:toggle-pip", { tabId: paneTab.id })
                                  }
                                >
                                  Return Tab Here
                                </button>
                              </div>
                            )}
                            {!paneTab.isInPip && paneTab.errorInfo && renderTabErrorCard(paneTab)}
                            {!paneTab.errorInfo && paneTab.url.startsWith("vizzard://") && (
                              <InternalPages
                                url={paneTab.url}
                                settings={settings}
                                tabs={workspaceTabs}
                                activeTabId={paneTab.id}
                                bookmarks={bookmarks}
                                history={history}
                                downloads={downloads}
                                adblock={adblock}
                                extensions={extensions}
                                installedApps={installedApps}
                                workspaces={workspaces}
                                updateState={updateState}
                                browseTime={browseTime}
                                vpnStatus={activeVpnStatus}
                                isIncognito={isIncognito}
                                onOpenDrawer={(d) => setActiveDrawer(d)}
                                onExitIncognito={() => void api.invoke("incognito:close", {})}
                                profileState={profileState}
                                onAddGoogleAccount={(input) =>
                                  api.invoke("profile:add-google", input)
                                }
                                onConnectGoogleInteractive={() =>
                                  void api.invoke("profile:connect-google-interactive", {})
                                }
                                onSetActiveGoogleAccount={(accountId) =>
                                  void api.invoke("profile:set-active", { accountId })
                                }
                                onRemoveGoogleAccount={(accountId) =>
                                  void api.invoke("profile:remove", { accountId })
                                }
                                vaultEntries={vaultState.entries}
                                vaultEncryptionAvailable={vaultState.encryptionAvailable}
                                onDeleteVaultEntry={(entryId) =>
                                  void api.invoke("vault:delete", { entryId })
                                }
                                onCopyVaultPassword={(entryId) =>
                                  void api.invoke("vault:copy-password", { entryId })
                                }
                                onOpenMediaController={() => setShowSmtc((v) => !v)}
                                smtcStatus={smtcState.status}
                                ytMusicOpen={ytMusicOpen}
                                onToggleYtMusic={() => void api.invoke("ytmusic:toggle", {})}
                                onToggleFocusMode={toggleFocusMode}
                                chat={chat}
                                userRequests={userRequests}
                                activeWorkspaceId={activeWorkspaceId}
                                onSendChat={(prompt, explicitTabId, attachments) =>
                                  void api.invoke("chat:send", {
                                    prompt,
                                    tabId: explicitTabId ?? activeTabId,
                                    ...(attachments?.length ? { attachments } : {}),
                                  })
                                }
                                onSteerChat={(instruction) =>
                                  void api.invoke("chat:steer", { instruction })
                                }
                                onStopChat={() => void api.invoke("chat:stop", {})}
                                onNewChat={() =>
                                  void api.invoke("chat:new", {
                                    openWindow: true,
                                    workspaceId: activeWorkspaceId,
                                  })
                                }
                                onAnswerRequest={(requestId: string, answer: UserRequestAnswer) =>
                                  api.invoke("userRequests:answer", { requestId, answer }) as Promise<{
                                    handled?: boolean;
                                    savableLogin?: { host: string };
                                  }>
                                }
                                onNavigate={(u) =>
                                  void api.invoke("tabs:navigate", { tabId: paneTab.id, input: u })
                                }
                                onFocusTab={(tabId, fallbackUrl) => {
                                  if (tabId && tabs.some((t) => t.id === tabId)) {
                                    void api.invoke("tabs:focus", { tabId });
                                  } else if (fallbackUrl) {
                                    void api.invoke("tabs:create", {
                                      url: fallbackUrl,
                                      workspaceId: activeWorkspaceId,
                                    });
                                  }
                                }}
                                onSuggestSearch={async (q) => {
                                  const res = await api.invoke("search:suggest", {
                                    query: q,
                                    engine: settings.searchEngine,
                                  });
                                  return Array.isArray(res) ? (res as string[]) : [];
                                }}
                                onUpdateSettings={(patch) => void api.invoke("settings:update", patch)}
                                onRemoveBookmark={(u) => void api.invoke("bookmarks:remove", { url: u })}
                                onClearHistory={(opts) => void api.invoke("history:clear", opts ?? {})}
                                onClearDownloads={() => void api.invoke("downloads:clear", {})}
                                onResetBrowseTime={() => void api.invoke("browsetime:reset", {})}
                                onCancelDownload={(id) => void api.invoke("downloads:cancel", { id })}
                                onPauseDownload={(id) => void api.invoke("downloads:pause", { id })}
                                onResumeDownload={(id) => void api.invoke("downloads:resume", { id })}
                                onOpenDownloadFile={(p) =>
                                  void api.invoke("downloads:open-file", { savePath: p })
                                }
                                onOpenDownloadFolder={(p) =>
                                  void api.invoke("downloads:open-folder", { savePath: p })
                                }
                                onLoadExtension={() => void api.invoke("extensions:load-unpacked", {})}
                                onRemoveExtension={(extensionId) =>
                                  void api.invoke("extensions:remove", { extensionId })
                                }
                                onToggleAdblockSite={(u, blocked) =>
                                  void api.invoke("adblock:toggle-site", { url: u, blocked })
                                }
                              />
                            )}
                          </div>
                        </div>
                      );
                    })}

                    {/* Invisible draggable resize hit zones between grouped panes */}
                    {showColResizer && (
                      <div
                        ref={colResizerRef}
                        className="group-resizer-col"
                        style={{
                          left: `calc(${
                            ((resolvedLayout === "focus-right" ? 1 - effCol : effCol) * 100).toFixed(2)
                          }% - 5px)`,
                        }}
                        onPointerDown={(e) => startPaneResize("col", resolvedLayout, e)}
                        title="Drag to resize columns"
                      />
                    )}
                    {showRowResizer && (
                      <div
                        ref={rowResizerRef}
                        className="group-resizer-row"
                        style={{ top: `calc(${(effRow * 100).toFixed(2)}% - 5px)` }}
                        onPointerDown={(e) => startPaneResize("row", resolvedLayout, e)}
                        title="Drag to resize rows"
                      />
                    )}
                  </div>
                </div>
              );
            })() : (
              <div ref={primaryViewportRef} className="viewport-pane">
                {activeTab && modalBackdropThumbs?.[activeTab.id] && (
                  <img
                    src={modalBackdropThumbs[activeTab.id]}
                    alt=""
                    className="resize-preview-img"
                    draggable={false}
                  />
                )}
                {activeTab && activeTab.isInPip && (
                  <div className="pip-placeholder-card">
                    <IconPip size={28} />
                    <h3>Playing in Picture-in-Picture</h3>
                    <p>{activeTab.title || activeTab.url}</p>
                    <button
                      className="pill-btn primary"
                      onClick={() =>
                        void api.invoke("tabs:toggle-pip", { tabId: activeTab.id })
                      }
                    >
                      Return Tab Here
                    </button>
                  </div>
                )}
                {activeTab && !activeTab.isInPip && activeTab.errorInfo && renderTabErrorCard(activeTab)}
                {activeTab && !activeTab.errorInfo && activeTab.url.startsWith("vizzard://") && (
                  <InternalPages
                    url={activeTab.url}
                    settings={settings}
                    tabs={workspaceTabs}
                    activeTabId={activeTabId}
                    bookmarks={bookmarks}
                    history={history}
                    downloads={downloads}
                    adblock={adblock}
                    extensions={extensions}
                    installedApps={installedApps}
                    workspaces={workspaces}
                    updateState={updateState}
                    browseTime={browseTime}
                    vpnStatus={activeVpnStatus}
                    isIncognito={isIncognito}
                    onOpenDrawer={(d) => setActiveDrawer(d)}
                    onExitIncognito={() => void api.invoke("incognito:close", {})}
                    profileState={profileState}
                    onAddGoogleAccount={(input) => api.invoke("profile:add-google", input)}
                    onConnectGoogleInteractive={() =>
                      void api.invoke("profile:connect-google-interactive", {})
                    }
                    onSetActiveGoogleAccount={(accountId) =>
                      void api.invoke("profile:set-active", { accountId })
                    }
                    onRemoveGoogleAccount={(accountId) =>
                      void api.invoke("profile:remove", { accountId })
                    }
                    onOpenMediaController={() => setShowSmtc((v) => !v)}
                    smtcStatus={smtcState.status}
                    ytMusicOpen={ytMusicOpen}
                    onToggleYtMusic={() => void api.invoke("ytmusic:toggle", {})}
                    onToggleFocusMode={toggleFocusMode}
                    chat={chat}
                    userRequests={userRequests}
                    activeWorkspaceId={activeWorkspaceId}
                    onSendChat={(prompt, explicitTabId, attachments) =>
                      void api.invoke("chat:send", {
                        prompt,
                        tabId: explicitTabId ?? activeTabId,
                        ...(attachments?.length ? { attachments } : {}),
                      })
                    }
                    onSteerChat={(instruction) =>
                      void api.invoke("chat:steer", { instruction })
                    }
                    onStopChat={() => void api.invoke("chat:stop", {})}
                    onNewChat={() =>
                      void api.invoke("chat:new", {
                        openWindow: true,
                        workspaceId: activeWorkspaceId,
                      })
                    }
                    onAnswerRequest={(requestId: string, answer: UserRequestAnswer) =>
                      api.invoke("userRequests:answer", { requestId, answer }) as Promise<{
                        handled?: boolean;
                        savableLogin?: { host: string };
                      }>
                    }
                    onNavigate={navigateActive}
                    onFocusTab={(tabId, fallbackUrl) => {
                      if (tabId && tabs.some((t) => t.id === tabId)) {
                        void api.invoke("tabs:focus", { tabId });
                      } else if (fallbackUrl) {
                        void api.invoke("tabs:create", {
                          url: fallbackUrl,
                          workspaceId: activeWorkspaceId,
                        });
                      }
                    }}
                    onSuggestSearch={async (q) => {
                      const res = await api.invoke("search:suggest", {
                        query: q,
                        engine: settings.searchEngine,
                      });
                      return Array.isArray(res) ? (res as string[]) : [];
                    }}
                    onUpdateSettings={(patch) => void api.invoke("settings:update", patch)}
                    onRemoveBookmark={(u) => void api.invoke("bookmarks:remove", { url: u })}
                    onClearHistory={(opts) => void api.invoke("history:clear", opts ?? {})}
                    onClearDownloads={() => void api.invoke("downloads:clear", {})}
                    onResetBrowseTime={() => void api.invoke("browsetime:reset", {})}
                    onCancelDownload={(id) => void api.invoke("downloads:cancel", { id })}
                    onPauseDownload={(id) => void api.invoke("downloads:pause", { id })}
                    onResumeDownload={(id) => void api.invoke("downloads:resume", { id })}
                    onOpenDownloadFile={(p) =>
                      void api.invoke("downloads:open-file", { savePath: p })
                    }
                    onOpenDownloadFolder={(p) =>
                      void api.invoke("downloads:open-folder", { savePath: p })
                    }
                    onLoadExtension={() => void api.invoke("extensions:load-unpacked", {})}
                    onRemoveExtension={(extensionId) =>
                      void api.invoke("extensions:remove", { extensionId })
                    }
                    vaultEntries={vaultState.entries}
                    vaultEncryptionAvailable={vaultState.encryptionAvailable}
                    onDeleteVaultEntry={(entryId) =>
                      void api.invoke("vault:delete", { entryId })
                    }
                    onCopyVaultPassword={(entryId) =>
                      void api.invoke("vault:copy-password", { entryId })
                    }
                    onToggleAdblockSite={(u, blocked) =>
                      void api.invoke("adblock:toggle-site", { url: u, blocked })
                    }
                  />
                )}
              </div>
            )}

            {/* Windows-Snap-style Drag & Drop Overlay */}
            {dragState?.active && !dragState.reorderTarget && dragState.hoveredTargetId !== undefined && (() => {
              const stage = viewportStageRef.current;
              const inStage = stage
                ? dragCoordsRef.current.x >= stage.getBoundingClientRect().left - 4
                : false;
              if (!inStage) return null;
              const draggedTab = tabs.find((t) => t.id === dragState.tabId);
              if (!draggedTab) return null;
              const visibleTabs = isGrouped
                ? groupedTabs
                : activeTab
                  ? [activeTab]
                  : [];
              const targets = computeSnapTargets(
                groupedTabs.length,
                groupedTabIds.includes(dragState.tabId),
              );
              return (
                <GroupedTabsOverlay
                  draggedTab={draggedTab}
                  visibleTabs={visibleTabs}
                  thumbnails={dragState.thumbnails}
                  targets={targets}
                  hoveredTargetId={dragState.hoveredTargetId}
                />
              );
            })()}
          </div>
        </main>

        {/* Right AI Sidebar — kept mounted so open & close share identical 60fps Gaussian blur transitions */}
        <div
          className={`ai-sidebar-slot ${aiSidebarOpenAnim ? "is-open" : ""}`}
          aria-hidden={!aiSidebarOpenAnim}
          inert={!aiSidebarOpenAnim ? true : undefined}
        >
          <AiSidebar
            chat={chat}
            requests={userRequests}
            activeTab={activeTab}
            tabs={workspaceTabs}
            settings={settings}
            onFocusTab={(tabId, fallbackUrl) => {
              if (tabId && tabs.some((t) => t.id === tabId)) {
                void api.invoke("tabs:focus", { tabId });
              } else if (fallbackUrl) {
                void api.invoke("tabs:create", {
                  url: fallbackUrl,
                  workspaceId: activeWorkspaceId,
                  focus: true,
                });
              }
            }}
            onSend={(prompt, attachments) =>
              void api.invoke("chat:send", {
                prompt,
                tabId: activeTabId,
                ...(attachments?.length ? { attachments } : {}),
              })
            }
            onSteer={(instruction) => void api.invoke("chat:steer", { instruction })}
            onStop={() => void api.invoke("chat:stop", {})}
            onClear={() => void api.invoke("chat:new", {})}
            onSelectChat={(sessionId) =>
              void api.invoke("chat:select", { sessionId, openWindow: false })
            }
            onOpenFullChat={() =>
              void api.invoke("tabs:create", {
                url: "vizzard://chat",
                workspaceId: activeWorkspaceId,
                focus: true,
              })
            }
            onAnswerRequest={(requestId: string, answer: UserRequestAnswer) =>
              api.invoke("userRequests:answer", { requestId, answer }) as Promise<{
                handled?: boolean;
                savableLogin?: { host: string };
              }>
            }
            onUpdateSettings={(patch) => void api.invoke("settings:update", patch)}
            onCloseSidebar={() => setShowAiSidebar(false)}
          />
        </div>
      </div>

      {dragState?.active && (() => {
        const dt = tabs.find((t) => t.id === dragState.tabId);
        if (!dt) return null;
        return (
          <div
            ref={dragGhostRef}
            className="drag-ghost-pill"
            style={{
              transform: `translate3d(${dragCoordsRef.current.x + 12}px, ${dragCoordsRef.current.y + 12}px, 0)`,
            }}
          >
            <SiteLogo faviconUrl={dt.faviconUrl} pageUrl={dt.url} size={14} />
            <span className="drag-ghost-title">{dt.title || dt.url}</span>
          </div>
        );
      })()}

      {peekState.isOpen && (
        <div
          className="peek-backdrop"
          onClick={() => void api.invoke("peek:close", {})}
        >
          <div className="peek-modal" onClick={(e) => e.stopPropagation()}>
            <div className="peek-header">
              <div className="peek-url-wrap">
                {peekState.isLoading && <span className="peek-loading-dot" />}
                <span className="peek-title">{peekState.title || "Link Preview"}</span>
                <span className="peek-url">{peekState.url}</span>
              </div>
              <div className="peek-actions">
                <button
                  className="pill-btn primary"
                  onClick={() => void api.invoke("peek:promote", {})}
                >
                  <span>Expand to Tab</span>
                  <IconExternal size={11} />
                </button>
                <button
                  className="pill-btn"
                  onClick={() => void api.invoke("peek:close", {})}
                >
                  <IconClose size={11} />
                  <span>Esc</span>
                </button>
              </div>
            </div>
            <div ref={peekViewportRef} className="peek-viewport-host" />
          </div>
        </div>
      )}

      {chat.continuePrompt && (
        <div
          className="long-task-checkin-popup"
          role="alertdialog"
          aria-modal="false"
          aria-label="Long running task check-in"
        >
          <div className="long-task-checkin-head">
            <span className="long-task-checkin-badge">
              {Math.max(5, Math.floor(chat.continuePrompt.elapsedMs / 60_000))}m active
            </span>
            <span className="long-task-checkin-step">
              Step {chat.continuePrompt.stepCount}
            </span>
          </div>
          <div className="long-task-checkin-title">Continue running this task?</div>
          <p className="long-task-checkin-desc">{chat.continuePrompt.message}</p>
          <div className="long-task-checkin-actions">
            <button
              type="button"
              className="pill-btn primary"
              onClick={() =>
                void api.invoke("chat:continue-decision", {
                  promptId: chat.continuePrompt!.promptId,
                  continueRunning: true,
                })
              }
            >
              Continue task
            </button>
            <button
              type="button"
              className="pill-btn"
              onClick={() =>
                void api.invoke("chat:continue-decision", {
                  promptId: chat.continuePrompt!.promptId,
                  continueRunning: false,
                })
              }
            >
              Stop &amp; save tokens
            </button>
          </div>
        </div>
      )}

      {pendingWorkspaceSetup && (() => {
        const targetWs = workspaces.find((w) => w.id === pendingWorkspaceSetup.workspaceId);
        if (!targetWs) return null;
        return (
          <WorkspaceSetupModal
            targetWorkspace={targetWs}
            previousWorkspaceId={pendingWorkspaceSetup.previousWorkspaceId}
            workspaces={workspaces}
            tabCountsByWorkspace={tabCountsByWorkspace}
            onStartIsolated={async () => {
              await api.invoke("workspaces:complete-setup", {
                workspaceId: targetWs.id,
                mode: "isolated",
              });
            }}
            onSyncFromWorkspace={async (sourceWorkspaceId) => {
              await api.invoke("workspaces:complete-setup", {
                workspaceId: targetWs.id,
                mode: "sync",
                sourceWorkspaceId,
              });
            }}
            onCancel={async () => {
              await api.invoke("workspaces:cancel-setup", {
                workspaceId: targetWs.id,
                previousWorkspaceId: pendingWorkspaceSetup.previousWorkspaceId,
              });
            }}
          />
        );
      })()}

      {(() => {
        const activeWsObj = workspaces.find((w) => w.id === activeWorkspaceId);
        const shouldAutoOpenWelcome =
          !isIncognito &&
          !pendingWorkspaceSetup &&
          settings.welcomeStoryCompleted === false &&
          !welcomeStoryDismissedWs[activeWorkspaceId];
        const welcomeOpen = welcomeStoryManualOpen || shouldAutoOpenWelcome;
        if (!welcomeOpen) return null;
        return (
          <WelcomeStoryOverlay
            open={welcomeOpen}
            workspaceName={activeWsObj?.name || "Workspace"}
            isIsolatedWorkspace={activeWsObj?.sessionMode === "isolated"}
            initialProfile={settings.ownerProfile ?? null}
            initialCompanionName={settings.companionName || ""}
            onComplete={async (profile, skipped) => {
              await api.invoke("profile:complete-welcome-story", {
                profile,
                skipped: Boolean(skipped),
              });
              setWelcomeStoryManualOpen(false);
              setWelcomeStoryDismissedWs((prev) => ({ ...prev, [activeWorkspaceId]: false }));
            }}
            onDismiss={() => {
              setWelcomeStoryManualOpen(false);
              setWelcomeStoryDismissedWs((prev) => ({ ...prev, [activeWorkspaceId]: true }));
            }}
          />
        );
      })()}
    </div>
    </>
  );
};
