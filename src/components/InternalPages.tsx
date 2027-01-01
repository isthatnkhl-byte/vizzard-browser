import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  buildCombinedSuggestions,
  type SearchSuggestionItem,
} from "../../shared/searchSuggestions";
import {
  AI_EFFORT_OPTIONS,
  CLI_AGENT_BOT_PRESETS,
  getCliAgentBotMeta,
  getDefaultModelForProvider,
  getModelPresetsForProvider,
  isCliAgentProviderId,
  type AdblockStats,
  type BookmarkRecord,
  type BrowseTimeRecord,
  type BrowserSettings,
  type ChatAttachmentSummary,
  type ChatLoopState,
  type ClearHistoryOptions,
  type DetectedBrowserSource,
  type DiskStorageReport,
  type DownloadRecord,
  type ExtensionInfo,
  type FreeDiskStorageResult,
  type HistoryRecord,
  type ImportResult,
  type InstalledWebApp,
  type ProfileStateSnapshot,
  type SpeechReplyMode,
  type SpeechStatusResult,
  type TabSnapshot,
  type UpdateState,
  type UserRequestAnswer,
  type UserRequestView,
  type VaultEntryView,
  type VpnWorkspaceStatus,
  type Workspace,
} from "../../shared/types";
import type { SavableLoginSummary } from "../../shared/browserHandoff";
import { ModelPresetSelect } from "./AiModelControls";
import {
  IconAppWindow,
  IconArrowRight,
  IconBarChart,
  IconBot,
  IconChevronLeft,
  IconChevronRight,
  IconClock,
  IconDownload,
  IconFileText,
  IconGoogle,
  IconHistory,
  IconIncognito,
  IconKey,
  IconLayers,
  IconMoon,
  IconMusic,
  IconPlus,
  IconPuzzle,
  IconSearch,
  IconSettings,
  IconShield,
  IconSliders,
  IconStar,
  IconUser,
  SiteLogo,
} from "./Icons";
import vizzardWordmark from "../assets/vizzard-wordmark.png";
import { AgentChatStage } from "./AgentChatStage";
import { DocumentStudio } from "./DocumentStudio";
import { FileReaderPreviewer } from "./FileReaderPreviewer";
import { ExternalAppsPage, type McpConnectionSummaryUi } from "./ExternalAppsPage";
import { MemoryPage } from "./MemoryPage";
import { RoutinesPage } from "./RoutinesPage";
import { ArtifactsPage } from "./ArtifactsPage";
import { resolveCompanionDisplayName } from "../../shared/companionPersonas";
import { OnboardingChecklistCard } from "./OnboardingChecklistCard";
import { ParticleWordmark } from "./ParticleWordmark";
import { SuggestionList } from "./SuggestionList";
import { playMechanicalKeySound } from "../audio/mechanicalSound";

const TYPEWRITER_SUGGESTIONS: readonly string[] = [
  "Compare specs across open tabs...",
  "Summarize a research paper or PDF...",
  "Search GitHub, docs, or trending news...",
  "Open a private Tor research session...",
  "Draft a reply or automate a workflow...",
];

const AnimatedTypewriterPlaceholder: React.FC<{ active: boolean }> = ({ active }) => {
  const [phraseIndex, setPhraseIndex] = useState(0);
  const [charCount, setCharCount] = useState(0);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (!active) return;
    const current = TYPEWRITER_SUGGESTIONS[phraseIndex % TYPEWRITER_SUGGESTIONS.length]!;
    let delay = deleting ? 26 : 48;
    if (!deleting && charCount >= current.length) {
      delay = 1450;
    } else if (deleting && charCount <= 0) {
      delay = 280;
    }

    const timer = window.setTimeout(() => {
      if (!deleting) {
        if (charCount < current.length) {
          setCharCount((c) => c + 1);
        } else {
          setDeleting(true);
        }
      } else if (charCount > 0) {
        setCharCount((c) => c - 1);
      } else {
        setDeleting(false);
        setPhraseIndex((i) => (i + 1) % TYPEWRITER_SUGGESTIONS.length);
      }
    }, delay);

    return () => window.clearTimeout(timer);
  }, [active, phraseIndex, charCount, deleting]);

  if (!active) return null;
  const currentPhrase = TYPEWRITER_SUGGESTIONS[phraseIndex % TYPEWRITER_SUGGESTIONS.length]!;
  const visibleText = currentPhrase.slice(0, charCount);

  return (
    <span className="uxp-typewriter-overlay" aria-hidden="true">
      <span className="uxp-typewriter-text">{visibleText}</span>
      <span className="uxp-typewriter-caret">|</span>
    </span>
  );
};

const SettingsSwitch: React.FC<{
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (next: boolean) => void;
}> = ({ checked, disabled, label, onChange }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    className="settings-switch"
    onClick={() => onChange(!checked)}
  >
    <span className="settings-switch-thumb" />
  </button>
);

const hexToHue = (hex: string): number => {
  const clean = /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : "#8b5cf6";
  const r = parseInt(clean.slice(1, 3), 16) / 255;
  const g = parseInt(clean.slice(3, 5), 16) / 255;
  const b = parseInt(clean.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (delta === 0) return 260;
  let hue = 0;
  if (max === r) hue = ((g - b) / delta) % 6;
  else if (max === g) hue = (b - r) / delta + 2;
  else hue = (r - g) / delta + 4;
  hue = Math.round(hue * 60);
  return hue < 0 ? hue + 360 : hue;
};

const hslToHex = (h: number, s = 72, l = 52): string => {
  const hue = ((h % 360) + 360) % 360;
  const sat = s / 100;
  const lig = l / 100;
  const c = (1 - Math.abs(2 * lig - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lig - c / 2;
  let r = 0, g = 0, b = 0;
  if (hue < 60) [r, g, b] = [c, x, 0];
  else if (hue < 120) [r, g, b] = [x, c, 0];
  else if (hue < 180) [r, g, b] = [0, c, x];
  else if (hue < 240) [r, g, b] = [0, x, c];
  else if (hue < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const toHex = (v: number) => Math.round((v + m) * 255).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
};

const CircularThemeColorPicker: React.FC<{
  valueHex: string;
  isCustom: boolean;
  onChangeHex: (hex: string) => void;
  onReset: () => void;
}> = ({ valueHex, isCustom, onChangeHex, onReset }) => {
  const hue = hexToHue(valueHex);
  const wheelRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);

  const pickFromClientPoint = (clientX: number, clientY: number) => {
    const el = wheelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const rad = Math.atan2(clientY - cy, clientX - cx);
    const deg = (rad * 180) / Math.PI + 90;
    onChangeHex(hslToHex(deg, 72, 52));
  };

  const angleRad = ((hue - 90) * Math.PI) / 180;
  const knobRadiusPct = 42;
  const knobX = 50 + Math.cos(angleRad) * knobRadiusPct;
  const knobY = 50 + Math.sin(angleRad) * knobRadiusPct;

  return (
    <div className="vz-hue-picker-wrap">
      <div
        ref={wheelRef}
        className="vz-hue-wheel"
        role="slider"
        tabIndex={0}
        aria-label="Custom theme hue wheel"
        aria-valuemin={0}
        aria-valuemax={360}
        aria-valuenow={hue}
        onPointerDown={(e) => {
          draggingRef.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          pickFromClientPoint(e.clientX, e.clientY);
        }}
        onPointerMove={(e) => {
          if (!draggingRef.current) return;
          pickFromClientPoint(e.clientX, e.clientY);
        }}
        onPointerUp={() => {
          draggingRef.current = false;
        }}
        onPointerCancel={() => {
          draggingRef.current = false;
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight" || e.key === "ArrowUp") {
            e.preventDefault();
            onChangeHex(hslToHex(hue + 8, 72, 52));
          } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
            e.preventDefault();
            onChangeHex(hslToHex(hue - 8, 72, 52));
          }
        }}
      >
        <div className="vz-hue-wheel-hole">
          <span className="vz-hue-swatch" style={{ background: valueHex }} />
          <span className="vz-hue-hex">{valueHex.toUpperCase()}</span>
        </div>
        <div
          className="vz-hue-knob"
          style={{
            left: `${knobX}%`,
            top: `${knobY}%`,
            background: valueHex,
          }}
        />
      </div>
      <div className="vz-hue-meta">
        <strong>Color Wheel</strong>
        <span>Drag the circular slider to tint accents across buttons, focus rings, tabs, and highlights.</span>
        <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
          <span className="vz-badge">{isCustom ? "Custom Hue" : "Preset Active"}</span>
          {isCustom && (
            <button type="button" className="vz-btn" style={{ height: 24, fontSize: 11, padding: "0 10px" }} onClick={onReset}>
              Reset to preset
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

const SettingsPageHead: React.FC<{
  title: string;
  subtitle: string;
  badge?: React.ReactNode;
}> = ({ title, subtitle, badge }) => (
  <div className="settings-page-head">
    <div className="settings-page-head-copy">
      <h2>{title}</h2>
      <p>{subtitle}</p>
    </div>
    {badge && <div className="settings-page-head-badge">{badge}</div>}
  </div>
);

const SettingsGroup: React.FC<{ title: string; children: React.ReactNode }> = ({
  title,
  children,
}) => (
  <section className="settings-section">
    <div className="settings-section-title">{title}</div>
    <div className="settings-section-card">{children}</div>
  </section>
);

const SettingsRow: React.FC<{
  title: string;
  description?: string;
  stacked?: boolean;
  children: React.ReactNode;
}> = ({ title, description, stacked = false, children }) => (
  <div className={`settings-row ${stacked ? "is-stacked" : ""}`}>
    <div className="settings-row-copy">
      <div className="settings-row-title">{title}</div>
      {description && <div className="settings-row-desc">{description}</div>}
    </div>
    <div className="settings-row-control">{children}</div>
  </div>
);

interface InternalPagesProps {
  url: string;
  settings: BrowserSettings;
  tabs?: TabSnapshot[];
  activeTabId?: string | null;
  bookmarks: BookmarkRecord[];
  history: HistoryRecord[];
  downloads: DownloadRecord[];
  adblock: AdblockStats;
  extensions: ExtensionInfo[];
  installedApps?: InstalledWebApp[];
  workspaces?: Workspace[];
  updateState?: UpdateState;
  browseTime?: { records: BrowseTimeRecord[]; todayTotalMs: number; allTimeTotalMs: number };
  vpnStatus?: VpnWorkspaceStatus;
  onOpenDrawer?: (drawer: "vpn" | "shield") => void;
  onNavigate: (input: string) => void;
  onFocusTab?: (tabId?: string, fallbackUrl?: string) => void;
  onSuggestSearch?: (query: string) => Promise<string[]>;
  onUpdateSettings: (patch: Partial<BrowserSettings>) => void;
  onRemoveBookmark: (url: string) => void;
  onClearHistory: (opts?: ClearHistoryOptions) => void;
  onClearDownloads: () => void;
  onResetBrowseTime?: () => void;
  onCancelDownload?: (id: string) => void;
  onPauseDownload?: (id: string) => void;
  onResumeDownload?: (id: string) => void;
  onOpenDownloadFile?: (path: string) => void;
  onOpenDownloadFolder: (path: string) => void;
  onLoadExtension: () => void;
  onRemoveExtension: (extensionId: string) => void;
  onToggleAdblockSite: (siteUrl: string, blocked: boolean) => void;
  vaultEntries?: VaultEntryView[];
  vaultEncryptionAvailable?: boolean;
  onDeleteVaultEntry?: (entryId: string) => void;
  onCopyVaultPassword?: (entryId: string) => void;
  isIncognito?: boolean;
  onExitIncognito?: () => void;
  profileState?: ProfileStateSnapshot;
  onAddGoogleAccount?: (input: {
    email: string;
    displayName?: string;
    password?: string;
    makeActive?: boolean;
  }) => Promise<unknown> | void;
  onConnectGoogleInteractive?: () => void;
  onSetActiveGoogleAccount?: (accountId: string) => void;
  onRemoveGoogleAccount?: (accountId: string) => void;
  onOpenMediaController?: () => void;
  smtcStatus?: string;
  ytMusicOpen?: boolean;
  onToggleYtMusic?: () => void;
  onToggleFocusMode?: () => void;
  chat?: ChatLoopState;
  userRequests?: UserRequestView[];
  activeWorkspaceId?: string;
  onSendChat?: (
    prompt: string,
    targetTabId?: string | null,
    attachments?: ChatAttachmentSummary[],
  ) => void;
  onSteerChat?: (instruction: string) => void;
  onStopChat?: () => void;
  onNewChat?: () => void;
  onAnswerRequest?: (
    requestId: string,
    answer: UserRequestAnswer,
  ) => Promise<{ handled?: boolean; savableLogin?: SavableLoginSummary } | void>;
}

interface BrowserMcpUiStatus {
  enabled: boolean;
  endpoint?: string;
  localEndpoint?: string;
  publicEndpoint?: string;
  token?: string;
  allowActions: boolean;
  allowExternalActions?: boolean;
  workspaceName?: string;
  error?: string;
}

export type SettingsHubSectionId =
  | "profile"
  | "passwords"
  | "ai"
  | "memory"
  | "routines"
  | "artifacts"
  | "external-apps"
  | "appearance"
  | "privacy"
  | "performance"
  | "system"
  | "downloads"
  | "history"
  | "bookmarks"
  | "browsetime"
  | "tools"
  | "reader"
  | "extensions"
  | "apps"
  | "media";

const HUB_SECTION_STORAGE_KEY = "vizzard.hubTabSections";
const hubTabSectionCache = new Map<string, { url: string; section: SettingsHubSectionId }>();

function readHubSectionRecord(
  tabKey: string,
): { url: string; section: SettingsHubSectionId } | null {
  const mem = hubTabSectionCache.get(tabKey);
  if (mem) return mem;
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(HUB_SECTION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<
      string,
      { url: string; section: SettingsHubSectionId }
    >;
    const entry = parsed?.[tabKey];
    if (entry?.url && entry?.section) {
      hubTabSectionCache.set(tabKey, entry);
      return entry;
    }
  } catch {
    // Ignore storage access failures
  }
  return null;
}

export function saveHubSectionForTab(
  tabKey: string,
  url: string,
  section: SettingsHubSectionId,
): void {
  const rec = { url, section };
  hubTabSectionCache.set(tabKey, rec);
  if (typeof window === "undefined") return;
  try {
    const raw = window.sessionStorage.getItem(HUB_SECTION_STORAGE_KEY);
    const parsed = raw
      ? (JSON.parse(raw) as Record<string, { url: string; section: SettingsHubSectionId }>)
      : {};
    parsed[tabKey] = rec;
    window.sessionStorage.setItem(HUB_SECTION_STORAGE_KEY, JSON.stringify(parsed));
  } catch {
    // Ignore storage access failures
  }
}

export function resolveHubSectionForTab(
  rawUrl: string,
  tabKey: string,
): SettingsHubSectionId {
  const saved = readHubSectionRecord(tabKey);
  if (saved && saved.url === rawUrl) {
    return saved.section;
  }
  const cleanRoute = rawUrl.replace(/^vizzard:\/\//i, "").split(/[?#]/)[0].toLowerCase();
  const queryIdx = rawUrl.indexOf("?");
  if (queryIdx >= 0) {
    const params = new URLSearchParams(rawUrl.slice(queryIdx + 1));
    const sec = params.get("section")?.toLowerCase() as SettingsHubSectionId | null;
    if (sec) {
      saveHubSectionForTab(tabKey, rawUrl, sec);
      return sec;
    }
  }
  const initial: SettingsHubSectionId = cleanRoute === "profile" ? "profile" : "appearance";
  saveHubSectionForTab(tabKey, rawUrl, initial);
  return initial;
}

const ACCENTS: Array<{
  id: BrowserSettings["accentPreset"];
  label: string;
  hex: string;
  secondaryHex: string;
  gradient?: string;
}> = [
  { id: "violet", label: "Violet", hex: "#8b5cf6", secondaryHex: "#c084fc" },
  { id: "cobalt", label: "Cobalt", hex: "#3b82f6", secondaryHex: "#38bdf8" },
  { id: "emerald", label: "Emerald", hex: "#10b981", secondaryHex: "#00e5ff" },
  { id: "indigo", label: "Indigo", hex: "#6366f1", secondaryHex: "#a855f7" },
  { id: "amber", label: "Amber", hex: "#f59e0b", secondaryHex: "#fb7185" },
  { id: "rose", label: "Rose", hex: "#ec4899", secondaryHex: "#c084fc" },
  { id: "teal", label: "Teal", hex: "#14b8a6", secondaryHex: "#2dd4bf" },
  { id: "crimson", label: "Crimson", hex: "#e11d48", secondaryHex: "#fb7185" },
  { id: "slate", label: "Slate", hex: "#64748b", secondaryHex: "#94a3b8" },
  { id: "sage", label: "Sage", hex: "#65a30d", secondaryHex: "#a3e635" },
  { id: "lavender", label: "Lavender", hex: "#a78bfa", secondaryHex: "#c4b5fd" },
  { id: "copper", label: "Copper", hex: "#c2410c", secondaryHex: "#fb923c" },
  {
    id: "aurora",
    label: "Aurora",
    hex: "#6366f1",
    secondaryHex: "#22d3ee",
    gradient: "linear-gradient(135deg, #6366f1 0%, #a855f7 50%, #22d3ee 100%)",
  },
  {
    id: "sunset",
    label: "Sunset",
    hex: "#f97316",
    secondaryHex: "#ec4899",
    gradient: "linear-gradient(135deg, #f97316 0%, #ef4444 48%, #ec4899 100%)",
  },
  {
    id: "ocean",
    label: "Ocean",
    hex: "#0ea5e9",
    secondaryHex: "#10b981",
    gradient: "linear-gradient(135deg, #2563eb 0%, #0ea5e9 52%, #10b981 100%)",
  },
  {
    id: "prism",
    label: "Prism",
    hex: "#8b5cf6",
    secondaryHex: "#f43f5e",
    gradient: "linear-gradient(135deg, #3b82f6 0%, #8b5cf6 35%, #ec4899 70%, #f59e0b 100%)",
  },
];

function formatUrlParts(rawUrl: string): { host: string; path: string; badge: string } {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^www\./, "") || u.protocol.replace(":", "");
    const pathPart = `${u.pathname === "/" ? "" : u.pathname}${u.search}${u.hash}`;
    return {
      host,
      path: pathPart || "/",
      badge: (host[0] || "B").toUpperCase(),
    };
  } catch {
    return { host: rawUrl, path: "", badge: "B" };
  }
}

function getDayGroupLabel(timestamp: number): string {
  const d = new Date(timestamp);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfItemDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfItemDay) / 86400000);
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

function deduplicateDisplayHistory(items: HistoryRecord[]): HistoryRecord[] {
  const result: HistoryRecord[] = [];
  for (const item of items) {
    const prev = result[result.length - 1];
    if (prev && Math.abs(prev.visitedAt - item.visitedAt) < 15000 && prev.title === item.title) {
      try {
        const a = new URL(prev.url);
        const b = new URL(item.url);
        if (a.origin === b.origin && a.pathname === b.pathname) {
          continue;
        }
      } catch {
        // Keep entry if URL cannot parse
      }
    }
    result.push(item);
  }
  return result;
}

function formatDuration(ms: number): string {
  if (ms <= 0) return "0s";
  const totalSecs = Math.floor(ms / 1000);
  const hours = Math.floor(totalSecs / 3600);
  const minutes = Math.floor((totalSecs % 3600) / 60);
  const seconds = totalSecs % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function toDatetimeLocalValue(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const InternalPages: React.FC<InternalPagesProps> = ({
  url,
  settings,
  tabs = [],
  activeTabId,
  bookmarks,
  history,
  downloads,
  adblock,
  extensions,
  installedApps = [],
  workspaces = [],
  updateState,
  browseTime,
  vpnStatus,
  onOpenDrawer,
  onNavigate,
  onFocusTab,
  onSuggestSearch,
  onUpdateSettings,
  onRemoveBookmark,
  onClearHistory,
  onClearDownloads,
  onResetBrowseTime,
  onCancelDownload,
  onPauseDownload,
  onResumeDownload,
  onOpenDownloadFile,
  onOpenDownloadFolder,
  onLoadExtension,
  onRemoveExtension,
  onToggleAdblockSite,
  vaultEntries = [],
  vaultEncryptionAvailable = true,
  onDeleteVaultEntry,
  onCopyVaultPassword,
  isIncognito = false,
  onExitIncognito,
  profileState,
  onAddGoogleAccount,
  onConnectGoogleInteractive,
  onSetActiveGoogleAccount,
  onRemoveGoogleAccount,
  onOpenMediaController,
  smtcStatus,
  ytMusicOpen = false,
  onToggleYtMusic,
  onToggleFocusMode,
  chat,
  userRequests = [],
  activeWorkspaceId,
  onSendChat,
  onSteerChat,
  onStopChat,
  onNewChat,
  onAnswerRequest,
}) => {
  const [query, setQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [remoteNewtabSuggests, setRemoteNewtabSuggests] = useState<string[]>([]);
  const [selectedNewtabIdx, setSelectedNewtabIdx] = useState(-1);
  const [historyQuery, setHistoryQuery] = useState("");
  const [historyViewMode, setHistoryViewMode] = useState<"cards" | "timeline">("cards");
  const [vaultQuery, setVaultQuery] = useState("");
  const [copiedVaultId, setCopiedVaultId] = useState<string | null>(null);
  const [timeQuery, setTimeQuery] = useState("");
  const [timeSort, setTimeSort] = useState<"today" | "visits" | "total">("today");
  const [detectedBrowsers, setDetectedBrowsers] = useState<DetectedBrowserSource[]>([]);
  const [importStatus, setImportStatus] = useState<string>("");
  const [selectedBookmarkFolder, setSelectedBookmarkFolder] = useState<string>("__all__");
  const [editingFolderUrl, setEditingFolderUrl] = useState<string | null>(null);
  const [folderInputVal, setFolderInputVal] = useState<string>("");
  const [generatedPassword, setGeneratedPassword] = useState<string>("");
  const [webStoreInput, setWebStoreInput] = useState<string>("");
  const [extInstallMsg, setExtInstallMsg] = useState<string>("");
  const [appUrlInput, setAppUrlInput] = useState<string>("");
  const [appNameInput, setAppNameInput] = useState<string>("");
  const heroLockupRef = useRef<HTMLDivElement | null>(null);
  const searchWrapRef = useRef<HTMLDivElement | null>(null);
  const [newtabPanel, setNewtabPanel] = useState<null | "pin" | "customize">(null);
  const [newtabWidgets, setNewtabWidgets] = useState<{
    pulse: boolean;
    jumpBackIn: boolean;
    favourites: boolean;
  }>(() => {
    try {
      const raw = localStorage.getItem("vizzard.newtab.widgets");
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<{ pulse: boolean; jumpBackIn: boolean; favourites: boolean }>;
        return {
          pulse: parsed.pulse !== false,
          jumpBackIn: parsed.jumpBackIn !== false,
          favourites: parsed.favourites !== false,
        };
      }
    } catch {
      // Default visible
    }
    return { pulse: true, jumpBackIn: true, favourites: true };
  });
  const toggleNewtabWidget = (key: "pulse" | "jumpBackIn" | "favourites") => {
    setNewtabWidgets((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      try {
        localStorage.setItem("vizzard.newtab.widgets", JSON.stringify(next));
      } catch {
        // Ignore storage failure
      }
      return next;
    });
  };
  const [pinUrlInput, setPinUrlInput] = useState<string>("");
  const [pinTitleInput, setPinTitleInput] = useState<string>("");
  const [settingsTab, setSettingsTab] = useState<"appearance" | "performance" | "system" | "ai">(
    "appearance",
  );
  const [browserMcpStatus, setBrowserMcpStatus] = useState<BrowserMcpUiStatus>({
    enabled: false,
    allowActions: false,
  });
  const [browserMcpAllowActions, setBrowserMcpAllowActions] = useState<boolean>(false);
  const [browserMcpAllowExternalActions, setBrowserMcpAllowExternalActions] = useState<boolean>(false);
  const [browserMcpPublicUrl, setBrowserMcpPublicUrl] = useState<string>("");
  const [browserMcpBusy, setBrowserMcpBusy] = useState<boolean>(false);
  const [browserMcpError, setBrowserMcpError] = useState<string>("");
  const [browserMcpTokenVisible, setBrowserMcpTokenVisible] = useState<boolean>(false);
  const [apiKeyVisible, setApiKeyVisible] = useState<boolean>(false);
  const [browserMcpCopied, setBrowserMcpCopied] = useState<string>("");
  const [speechStatus, setSpeechStatus] = useState<SpeechStatusResult | null>(null);
  const [mcpConnections, setMcpConnections] = useState<McpConnectionSummaryUi[]>([]);
  const [keepOutRules, setKeepOutRules] = useState<Array<{ id: string; pattern: string; kind: string; note: string; strict?: boolean }>>([]);
  const [keepOutPatternDraft, setKeepOutPatternDraft] = useState<string>("");
  const [keepOutNoteDraft, setKeepOutNoteDraft] = useState<string>("");
  const [keepOutStrictDraft, setKeepOutStrictDraft] = useState<boolean>(false);
  const [keepOutError, setKeepOutError] = useState<string>("");
  const [neverSleepDraft, setNeverSleepDraft] = useState<string>("");
  const [defaultStatus, setDefaultStatus] = useState<{
    isHttpDefault: boolean;
    isHttpsDefault: boolean;
    platform?: string;
  } | null>(null);
  const [vaultHealthFilter, setVaultHealthFilter] = useState<
    "all" | "weak" | "reused" | "old" | "2fa"
  >("all");
  const [editingTotpId, setEditingTotpId] = useState<string | null>(null);
  const [totpDraft, setTotpDraft] = useState<string>("");
  const [copiedTotpId, setCopiedTotpId] = useState<string | null>(null);
  const [backupMode, setBackupMode] = useState<null | "export" | "import">(null);
  const [backupPassphrase, setBackupPassphrase] = useState<string>("");
  const [vaultStatusMsg, setVaultStatusMsg] = useState<string>("");
  const [totpEpochSec, setTotpEpochSec] = useState<number>(() => Math.floor(Date.now() / 1000));
  const [historyDataTab, setHistoryDataTab] = useState<"history" | "data">("history");
  const [clearModalOpen, setClearModalOpen] = useState<boolean>(false);
  const [clearRangePreset, setClearRangePreset] = useState<
    "before-date" | "last-hour" | "last-24h" | "last-7d" | "last-30d" | "all"
  >("last-24h");
  const [clearUntilDate, setClearUntilDate] = useState<string>(() => toDatetimeLocalValue(Date.now()));
  const [clearSiteHost, setClearSiteHost] = useState<string>("");
  const [downloadSearch, setDownloadSearch] = useState<string>("");
  const [historyDisplayLimit, setHistoryDisplayLimit] = useState<number>(200);
  const [browseTimeSortMode, setBrowseTimeSortMode] = useState<"today" | "alltime">("today");
  const [storageReport, setStorageReport] = useState<DiskStorageReport | null>(null);
  const [storageLoading, setStorageLoading] = useState<boolean>(false);
  const [freeCachesChecked, setFreeCachesChecked] = useState<boolean>(true);
  const [freeWorkspaceIds, setFreeWorkspaceIds] = useState<string[]>([]);
  const [freeOldHistoryChecked, setFreeOldHistoryChecked] = useState<boolean>(false);
  const [freeStorageMsg, setFreeStorageMsg] = useState<string>("");
  const route = url.replace(/^vizzard:\/\//i, "").split(/[?#]/)[0].toLowerCase();
  const isHubRoute = route === "profile" || route === "settings";
  type HubSectionId = SettingsHubSectionId;
  const hubTabKey = activeTabId || "__default__";
  const [hubSection, setHubSection] = useState<HubSectionId>(() =>
    resolveHubSectionForTab(url, hubTabKey),
  );
  const selectHubSection = (nextSection: HubSectionId) => {
    setHubSection(nextSection);
    if (isHubRoute) {
      saveHubSectionForTab(hubTabKey, url, nextSection);
    }
  };
  const [hubSearch, setHubSearch] = useState<string>("");
  const [hubSidebarCollapsed, setHubSidebarCollapsed] = useState<boolean>(false);
  const [googleAddOpen, setGoogleAddOpen] = useState<boolean>(false);
  const [googleEmailDraft, setGoogleEmailDraft] = useState<string>("");
  const [googleNameDraft, setGoogleNameDraft] = useState<string>("");
  const [googlePasswordDraft, setGooglePasswordDraft] = useState<string>("");
  const [googleAccountError, setGoogleAccountError] = useState<string>("");
  const activeRoute = isHubRoute ? hubSection : route;
  const api = typeof window !== "undefined" ? window.vizzardAPI : undefined;

  useEffect(() => {
    if (isHubRoute) {
      setHubSection(resolveHubSectionForTab(url, hubTabKey));
    }
  }, [url, hubTabKey, isHubRoute]);

  useEffect(() => {
    if (activeRoute !== "ai" || !api) return;
    let cancelled = false;
    void api
      .invoke("mcp:browser-status", {})
      .then((value) => {
        if (cancelled || !value || typeof value !== "object") return;
        const status = value as BrowserMcpUiStatus;
        setBrowserMcpStatus(status);
        if (status.enabled) {
          setBrowserMcpAllowActions(status.allowActions);
          setBrowserMcpAllowExternalActions(status.allowExternalActions === true);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setBrowserMcpError(error instanceof Error ? error.message : "Could not read MCP status.");
        }
      });
    void api
      .invoke("speech:status", {})
      .then((raw) => {
        if (!cancelled && raw && typeof raw === "object") {
          setSpeechStatus(raw as SpeechStatusResult);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeRoute, api]);

  useEffect(() => {
    if (activeRoute !== "ai" || !api) return;
    let cancelled = false;
    void api
      .invoke("mcp:connections-list", {})
      .then((value) => {
        if (!cancelled && Array.isArray(value)) setMcpConnections(value as McpConnectionSummaryUi[]);
      })
      .catch(() => {});
    const unsubscribeMcp = api.subscribeState?.("mcp.connections", (snap) => {
      if (!cancelled && snap && Array.isArray(snap.connections)) {
        setMcpConnections(snap.connections as McpConnectionSummaryUi[]);
      }
    });
    void api
      .invoke("keep-out:list", {})
      .then((value) => {
        if (!cancelled && Array.isArray(value)) {
          setKeepOutRules(value as Array<{ id: string; pattern: string; kind: string; note: string; strict?: boolean }>);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unsubscribeMcp?.();
    };
  }, [activeRoute, api]);

  const controlBrowserMcp = async (action: "start" | "stop") => {
    if (!api) return;
    setBrowserMcpBusy(true);
    setBrowserMcpError("");
    setBrowserMcpCopied("");
    try {
      const value =
        action === "start"
          ? await api.invoke("mcp:browser-start", {
              allowActions: browserMcpAllowActions,
              allowExternalActions: browserMcpAllowExternalActions,
              ...(browserMcpPublicUrl.trim() ? { publicUrl: browserMcpPublicUrl.trim() } : {}),
            })
          : await api.invoke("mcp:browser-stop", {});
      if (value && typeof value === "object") {
        const status = value as BrowserMcpUiStatus;
        setBrowserMcpStatus(status);
        setBrowserMcpTokenVisible(false);
      }
    } catch (error) {
      setBrowserMcpError(error instanceof Error ? error.message : "MCP server action failed.");
    } finally {
      setBrowserMcpBusy(false);
    }
  };

  const addKeepOutRule = async () => {
    if (!api || !keepOutPatternDraft.trim()) return;
    setKeepOutError("");
    try {
      const updated = await api.invoke("keep-out:add", {
        pattern: keepOutPatternDraft.trim(),
        ...(keepOutNoteDraft.trim() ? { note: keepOutNoteDraft.trim() } : {}),
        ...(keepOutStrictDraft ? { strict: true } : {}),
      });
      if (Array.isArray(updated)) {
        setKeepOutRules(updated as Array<{ id: string; pattern: string; kind: string; note: string; strict?: boolean }>);
        setKeepOutPatternDraft("");
        setKeepOutNoteDraft("");
        setKeepOutStrictDraft(false);
      }
    } catch (error) {
      setKeepOutError(error instanceof Error ? error.message : "Could not add Keep-Out rule.");
    }
  };

  const removeKeepOutRule = async (pattern: string) => {
    if (!api) return;
    setKeepOutError("");
    try {
      const updated = await api.invoke("keep-out:remove", { pattern });
      if (Array.isArray(updated)) {
        setKeepOutRules(updated as Array<{ id: string; pattern: string; kind: string; note: string; strict?: boolean }>);
      }
    } catch (error) {
      setKeepOutError(error instanceof Error ? error.message : "Could not remove Keep-Out rule.");
    }
  };

  const copyBrowserMcpValue = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setBrowserMcpCopied(`${label} copied.`);
      setTimeout(() => setBrowserMcpCopied(""), 2_000);
    } catch {
      setBrowserMcpError(`Could not copy the ${label.toLowerCase()}. Select and copy it manually.`);
    }
  };

  const refreshDiskReport = () => {
    if (!api) return;
    setStorageLoading(true);
    void api
      .invoke("storage:inspect", {})
      .then((res) => {
        if (res && typeof res === "object") {
          setStorageReport(res as DiskStorageReport);
        }
      })
      .finally(() => setStorageLoading(false));
  };

  useEffect(() => {
    if (activeRoute === "history" && historyDataTab === "data") {
      refreshDiskReport();
    }
  }, [activeRoute, historyDataTab]);

  useEffect(() => {
    if (!isHubRoute || !api) return;
    void api.invoke("import:detect-browsers", {}).then((res) => {
      if (Array.isArray(res)) setDetectedBrowsers(res as DetectedBrowserSource[]);
    });
    void api.invoke("os:get-default-status", {}).then((res) => {
      if (res && typeof res === "object") {
        setDefaultStatus(
          res as { isHttpDefault: boolean; isHttpsDefault: boolean; platform?: string },
        );
      }
    });
  }, [isHubRoute]);

  useEffect(() => {
    if (activeRoute !== "passwords") return;
    const timer = setInterval(() => {
      const nextSec = Math.floor(Date.now() / 1000);
      setTotpEpochSec(nextSec);
      if (api && nextSec % 30 === 0) {
        void api.getStateSnapshot("vault.state").catch(() => {});
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [activeRoute, api]);

  useEffect(() => {
    setSelectedNewtabIdx(-1);
    const trimmed = query.trim();
    if (!searchFocused || !trimmed || !onSuggestSearch) {
      setRemoteNewtabSuggests([]);
      return;
    }
    const t = setTimeout(() => {
      void onSuggestSearch(trimmed).then((res) => {
        if (Array.isArray(res)) setRemoteNewtabSuggests(res);
      });
    }, 160);
    return () => clearTimeout(t);
  }, [query, searchFocused, onSuggestSearch]);

  const newtabSuggestions = useMemo(
    () =>
      searchFocused
        ? buildCombinedSuggestions({
            query,
            tabs,
            activeTabId,
            history,
            bookmarks,
            remoteSuggestions: remoteNewtabSuggests,
            limit: 7,
          })
        : [],
    [searchFocused, query, tabs, activeTabId, history, bookmarks, remoteNewtabSuggests],
  );

  const selectNewtabSuggestion = (item: SearchSuggestionItem) => {
    setSearchFocused(false);
    setSelectedNewtabIdx(-1);
    if (item.kind === "tab" && item.tabId && onFocusTab) {
      onFocusTab(item.tabId);
      return;
    }
    onNavigate(item.targetUrl || item.queryText);
  };

  const renderMainRouteContent = (targetRoute: string): React.ReactNode => {
    const accounts = profileState?.accounts ?? [];
    const activeGoogle =
      accounts.find((a) => a.id === profileState?.activeAccountId) ?? accounts[0] ?? null;

    if (targetRoute === "memory") {
      return <MemoryPage isIncognito={isIncognito} onNavigate={onNavigate} />;
    }

    if (targetRoute === "routines") {
      const companionDisplayName = resolveCompanionDisplayName(
        settings.companionName,
        settings.ownerProfile,
      );
      return (
        <RoutinesPage
          routines={settings.routines ?? []}
          companionName={companionDisplayName}
          isIncognito={isIncognito}
          onSaveRoutine={async (routine) => {
            await window.vizzardAPI?.invoke("routines:save", { routine });
          }}
          onDeleteRoutine={async (id) => {
            await window.vizzardAPI?.invoke("routines:delete", { id });
          }}
          onRunRoutine={async (id) => {
            window.dispatchEvent(new CustomEvent("vizzard:open-ai-sidebar"));
            await window.vizzardAPI?.invoke("routines:run", {
              id,
              tabId: activeTabId ?? undefined,
            });
          }}
        />
      );
    }

    if (targetRoute === "artifacts") {
      const companionDisplayName = resolveCompanionDisplayName(
        settings.companionName,
        settings.ownerProfile,
      );
      return (
        <ArtifactsPage
          artifacts={settings.artifacts ?? []}
          companionName={companionDisplayName}
          isIncognito={isIncognito}
          onCreateArtifact={async (input) => {
            await window.vizzardAPI?.invoke("artifacts:create", input);
          }}
          onOpenArtifact={async (id, mode) => {
            await window.vizzardAPI?.invoke("artifacts:open", { id, mode });
          }}
          onReadArtifact={async (id) => {
            const res = await window.vizzardAPI?.invoke("artifacts:read", { id });
            return (res ?? { ok: false }) as {
              ok?: boolean;
              isBinary?: boolean;
              content?: string;
              truncated?: boolean;
              error?: string;
            };
          }}
          onTogglePin={async (id) => {
            await window.vizzardAPI?.invoke("artifacts:toggle-pin", { id });
          }}
          onDeleteArtifact={async (id, deleteFile) => {
            await window.vizzardAPI?.invoke("artifacts:delete", { id, deleteFile });
          }}
          onAskCompanionBuild={(prompt) => {
            window.dispatchEvent(new CustomEvent("vizzard:open-ai-sidebar"));
            if (onSendChat) {
              setTimeout(() => onSendChat(prompt, null), 120);
            }
          }}
        />
      );
    }

    if (targetRoute === "external-apps") {
      return (
        <ExternalAppsPage
          onNavigate={onNavigate}
          isIncognito={isIncognito}
          connectedGoogleEmail={activeGoogle?.email ?? null}
          onLaunchPrompt={(prompt) => {
            onNavigate("vizzard://chat");
            if (onSendChat) {
              setTimeout(() => onSendChat(prompt, null), 120);
            }
          }}
        />
      );
    }

    if (targetRoute === "profile") {
      const submitGoogleAccount = async (e: React.FormEvent) => {
        e.preventDefault();
        const email = googleEmailDraft.trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          setGoogleAccountError("Enter a valid Google email address.");
          return;
        }
        setGoogleAccountError("");
        try {
          if (onAddGoogleAccount) {
            await onAddGoogleAccount({
              email,
              displayName: googleNameDraft.trim() || undefined,
              password: googlePasswordDraft || undefined,
              makeActive: true,
            });
          } else if (api) {
            await api.invoke("profile:add-google", {
              email,
              displayName: googleNameDraft.trim() || undefined,
              password: googlePasswordDraft || undefined,
              makeActive: true,
            });
          }
          setGoogleEmailDraft("");
          setGoogleNameDraft("");
          setGooglePasswordDraft("");
          setGoogleAddOpen(false);
        } catch (err) {
          setGoogleAccountError(
            err instanceof Error ? err.message : "Could not save Google account.",
          );
        }
      };

      return (
        <div className="internal-page hub-page-pane">
          <SettingsPageHead
            title="Account & Profile"
            subtitle="Manage connected Google identities, encrypted Vault access, and automatic sign-in prompts."
            badge={
              <span className={`vz-badge ${activeGoogle ? "vz-badge--ok" : ""}`}>
                <span className="vz-status-dot" />
                {activeGoogle ? "Google Connected" : "Local Profile"}
              </span>
            }
          />

          <div className="vz-profile-hero">
            <div className="vz-profile-identity">
              <div
                className="vz-profile-avatar"
                style={{
                  background: activeGoogle?.avatarColor ?? "var(--set-recessed)",
                  color: activeGoogle ? "#ffffff" : "var(--set-text)",
                }}
              >
                {activeGoogle ? (
                  (activeGoogle.displayName || activeGoogle.email).slice(0, 1).toUpperCase()
                ) : (
                  <IconUser size={20} />
                )}
              </div>
              <div className="vz-profile-meta">
                <div className="vz-profile-name-row">
                  <span className="vz-profile-name">
                    {activeGoogle?.displayName || "Vizzard Local Profile"}
                  </span>
                  {activeGoogle && <span className="vz-badge vz-badge--ok">Active</span>}
                </div>
                <span className="vz-profile-email">
                  {activeGoogle?.email || "No Google account linked yet — connect an account below"}
                </span>
              </div>
            </div>
            <div className="vz-profile-actions">
              {accounts.length > 1 && activeGoogle && (
                <button
                  type="button"
                  className="vz-btn vz-btn--secondary"
                  onClick={() => {
                    const idx = accounts.findIndex((a) => a.id === activeGoogle.id);
                    const next = accounts[(idx + 1) % accounts.length];
                    if (next) onSetActiveGoogleAccount?.(next.id);
                  }}
                >
                  Switch
                </button>
              )}
              <button
                type="button"
                className="vz-btn vz-btn--primary"
                onClick={() => {
                  if (onConnectGoogleInteractive) onConnectGoogleInteractive();
                  else if (api) void api.invoke("profile:connect-google-interactive", {});
                }}
              >
                Connect Google
              </button>
            </div>
          </div>

          <div className="vz-kpi-strip">
            <button
              type="button"
              className="vz-kpi-card"
              onClick={() => selectHubSection("passwords")}
            >
              <span className="vz-kpi-label">Password Vault</span>
              <span className="vz-kpi-value">{vaultEntries.length}</span>
              <span className="vz-kpi-sub">
                Encrypted credential{vaultEntries.length === 1 ? "" : "s"} stored locally
              </span>
            </button>
            <div className="vz-kpi-card">
              <span className="vz-kpi-label">Linked Google IDs</span>
              <span className="vz-kpi-value">{accounts.length}</span>
              <span className="vz-kpi-sub">
                Quick popup {settings.quickGoogleLoginEnabled !== false ? "enabled" : "paused"}
              </span>
            </div>
          </div>

          <SettingsGroup title="Google Accounts">
            {accounts.length === 0 ? (
              <div className="vz-account-row">
                <div className="vz-account-info">
                  <div className="vz-account-icon">
                    <IconGoogle size={16} />
                  </div>
                  <div className="settings-row-copy">
                    <div className="settings-row-title">No saved Google account yet</div>
                    <div className="settings-row-desc">
                      Connect a Google account or add an email ID to enable 1-click sign-in prompts.
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              accounts.map((acc) => (
                <div key={acc.id} className="vz-account-row">
                  <div className="vz-account-info">
                    <div className="vz-account-icon">
                      <IconGoogle size={16} />
                    </div>
                    <div className="settings-row-copy">
                      <div className="settings-row-title">{acc.email}</div>
                      <div className="settings-row-desc">
                        {acc.displayName || "Saved Google account"}
                      </div>
                    </div>
                  </div>
                  <div className="settings-row-control">
                    {acc.isActive ? (
                      <span className="vz-badge vz-badge--ok">
                        <span className="vz-status-dot" />
                        Current
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="vz-btn vz-btn--secondary"
                        onClick={() => {
                          if (onSetActiveGoogleAccount) onSetActiveGoogleAccount(acc.id);
                          else if (api) void api.invoke("profile:set-active", { accountId: acc.id });
                        }}
                      >
                        Set active
                      </button>
                    )}
                    <button
                      type="button"
                      className="vz-btn vz-btn--danger"
                      onClick={() => {
                        if (onRemoveGoogleAccount) onRemoveGoogleAccount(acc.id);
                        else if (api) void api.invoke("profile:remove", { accountId: acc.id });
                      }}
                    >
                      Disconnect
                    </button>
                  </div>
                </div>
              ))
            )}

            <div className="vz-account-row">
              <div className="vz-account-info">
                <div className="vz-account-icon">
                  <IconPlus size={14} />
                </div>
                <div className="settings-row-copy">
                  <div className="settings-row-title">Add another Google account</div>
                  <div className="settings-row-desc">
                    Keep multiple Google IDs ready and pick whichever one a site requires.
                  </div>
                </div>
              </div>
              <div className="settings-row-control">
                <button
                  type="button"
                  className="vz-btn vz-btn--secondary"
                  onClick={() => setGoogleAddOpen((v) => !v)}
                >
                  {googleAddOpen ? "Cancel" : "Add Email ID"}
                </button>
                <button
                  type="button"
                  className="vz-btn vz-btn--primary"
                  onClick={() => {
                    if (onConnectGoogleInteractive) onConnectGoogleInteractive();
                    else if (api) void api.invoke("profile:connect-google-interactive", {});
                  }}
                >
                  Sign In
                </button>
              </div>
            </div>

            {googleAddOpen && (
              <form className="vz-inline-form" onSubmit={submitGoogleAccount}>
                <input
                  className="vz-input"
                  type="email"
                  required
                  placeholder="Google email (e.g. alex@gmail.com)"
                  value={googleEmailDraft}
                  onChange={(e) => setGoogleEmailDraft(e.target.value)}
                />
                <input
                  className="vz-input"
                  placeholder="Display name (optional)"
                  value={googleNameDraft}
                  onChange={(e) => setGoogleNameDraft(e.target.value)}
                />
                <input
                  className="vz-input vz-inline-form-full"
                  type="password"
                  placeholder="Password (optional, stored encrypted in Vault)"
                  value={googlePasswordDraft}
                  onChange={(e) => setGooglePasswordDraft(e.target.value)}
                />
                <div className="vz-inline-form-actions">
                  <span style={{ fontSize: 12, color: "var(--set-danger)" }}>
                    {googleAccountError}
                  </span>
                  <button type="submit" className="vz-btn vz-btn--primary">
                    Save Account
                  </button>
                </div>
              </form>
            )}
          </SettingsGroup>

          <SettingsGroup title="Website Quick Login">
            <SettingsRow
              title={'Automatic "Continue with Google" Popup'}
              description="Show a quick-login banner whenever a website displays a login page or Google Sign-In button."
            >
              <SettingsSwitch
                label="Automatic Continue with Google Popup"
                checked={settings.quickGoogleLoginEnabled !== false}
                onChange={(next) => onUpdateSettings({ quickGoogleLoginEnabled: next })}
              />
            </SettingsRow>
          </SettingsGroup>
        </div>
      );
    }

    if (targetRoute === "privacy") {
      return (
        <div className="internal-page hub-page-pane">
          <SettingsPageHead
            title="Privacy, Shield & VPN"
            subtitle="Per-workspace tracker blocking, transport encryption, anti-fingerprinting, and VPN routing."
            badge={
              <span className={`vz-badge ${settings.adblockEnabled ? "vz-badge--ok" : ""}`}>
                <span className="vz-status-dot" />
                {settings.adblockEnabled ? "Shield Active" : "Shield Paused"}
              </span>
            }
          />

          <div className="vz-kpi-strip">
            <div className="vz-kpi-card">
              <span className="vz-kpi-label">Requests Blocked</span>
              <span className="vz-kpi-value">{adblock.blockedTotal.toLocaleString()}</span>
              <span className="vz-kpi-sub">{adblock.ruleCount.toLocaleString()} active filter rules</span>
            </div>
            <div className="vz-kpi-card">
              <span className="vz-kpi-label">Transport Security</span>
              <span className="vz-kpi-value">{settings.httpsOnlyMode !== false ? "HTTPS-Only" : "Standard"}</span>
              <span className="vz-kpi-sub">Automatic TLS upgrade on navigation</span>
            </div>
            <div className="vz-kpi-card">
              <span className="vz-kpi-label">Private Tunnel</span>
              <span className="vz-kpi-value">
                {vpnStatus?.phase === "connected" ? vpnStatus.backend.toUpperCase() : "Direct"}
              </span>
              <span className="vz-kpi-sub">
                {vpnStatus?.phase === "connected" ? "Encrypted workspace tunnel active" : "No VPN or Tor tunnel active"}
              </span>
            </div>
          </div>

          <SettingsGroup title="Shield & Transport">
            <SettingsRow
              title="Adblock & Tracker Shield"
              description={`${adblock.blockedTotal.toLocaleString()} trackers and ad requests blocked across sessions.`}
            >
              <SettingsSwitch
                label="Adblock and Tracker Shield"
                checked={settings.adblockEnabled}
                onChange={(next) => onUpdateSettings({ adblockEnabled: next })}
              />
            </SettingsRow>
            <SettingsRow
              title="HTTPS-Only Navigation Upgrade"
              description="Upgrades plain http:// requests to https:// before connecting."
            >
              <SettingsSwitch
                label="HTTPS-Only Navigation Upgrade"
                checked={settings.httpsOnlyMode !== false}
                onChange={(next) => onUpdateSettings({ httpsOnlyMode: next })}
              />
            </SettingsRow>
            <SettingsRow
              title="Anti-Fingerprinting Noise"
              description="Applies per-session canvas, audio, and normalized signal protection in Tor & Incognito."
            >
              <SettingsSwitch
                label="Anti-Fingerprinting Noise"
                checked={settings.antiFingerprint !== false}
                onChange={(next) => onUpdateSettings({ antiFingerprint: next })}
              />
            </SettingsRow>
            <SettingsRow
              title="Local Activity Source Cards (Opt-In)"
              description="Indexes pages you spend 5+ seconds reading into local SQLite FTS5 so your companion can recall what you read earlier. Strictly excluded in Incognito and Keep-Out sites; auto-pruned after 30 days."
            >
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <button
                  type="button"
                  className="btn-secondary btn-sm"
                  onClick={() => {
                    const api = (window as unknown as { vizzardAPI?: { invoke?: (ch: string, p?: unknown) => Promise<unknown> } }).vizzardAPI;
                    void api?.invoke?.("activity:clear", {});
                  }}
                >
                  Clear cards
                </button>
                <SettingsSwitch
                  label="Local Activity Source Cards"
                  checked={settings.activityMemoryEnabled === true}
                  onChange={(next) => onUpdateSettings({ activityMemoryEnabled: next })}
                />
              </div>
            </SettingsRow>
          </SettingsGroup>

          <SettingsGroup title="Private Tunnel">
            <SettingsRow
              title="Workspace VPN & Tor Tunnel"
              description={
                vpnStatus?.phase === "connected"
                  ? `Connected via ${vpnStatus.backend.toUpperCase()}`
                  : "Disconnected — connect WireGuard, Cloudflare WARP, or Tor."
              }
            >
              {onOpenDrawer && (
                <>
                  <button
                    type="button"
                    className="vz-btn vz-btn--secondary"
                    onClick={() => onOpenDrawer("shield")}
                  >
                    Site Shield
                  </button>
                  <button
                    type="button"
                    className="vz-btn vz-btn--primary"
                    onClick={() => onOpenDrawer("vpn")}
                  >
                    Open VPN
                  </button>
                </>
              )}
            </SettingsRow>
          </SettingsGroup>
        </div>
      );
    }

    if (targetRoute === "media") {
      return (
        <div className="internal-page hub-page-pane">
          <SettingsPageHead
            title="Media & Focus"
            subtitle="System playback overlays, docked music panel, and distraction-free Focus Mode."
          />
          <SettingsGroup title="Playback & Layout">
            <SettingsRow
              title="Windows Media Controller"
              description={`Control OS-level media playback (${smtcStatus || "Idle"}) from the floating overlay.`}
            >
              <button
                type="button"
                className="primary-btn"
                onClick={() => onOpenMediaController?.()}
              >
                Toggle Media Overlay
              </button>
            </SettingsRow>
            <SettingsRow
              title="YouTube Music Side Panel"
              description="Keep background music docked beside your browsing tabs."
            >
              <button
                type="button"
                className={ytMusicOpen ? "primary-btn" : "secondary-btn"}
                onClick={() => onToggleYtMusic?.()}
              >
                {ytMusicOpen ? "Close Music Panel" : "Open Music Panel"}
              </button>
            </SettingsRow>
            <SettingsRow
              title="Focus Mode (Ctrl+Shift+F)"
              description="Hide navigation bars and sidebars to work cleanly with tabs and split panes."
            >
              <button
                type="button"
                className="secondary-btn"
                onClick={() => onToggleFocusMode?.()}
              >
                Toggle Focus Mode
              </button>
            </SettingsRow>
          </SettingsGroup>
        </div>
      );
    }

    if (
      targetRoute === "settings" ||
      targetRoute === "appearance" ||
      targetRoute === "performance" ||
      targetRoute === "system" ||
      targetRoute === "ai"
    ) {
      const effectiveSettingsTab: "appearance" | "performance" | "system" | "ai" =
        targetRoute === "appearance" ||
        targetRoute === "performance" ||
        targetRoute === "system" ||
        targetRoute === "ai"
          ? targetRoute
          : settingsTab;
      const neverSleepList = settings.neverSleepHosts ?? [];
      const isDefaultBrowser = Boolean(
        defaultStatus?.isHttpDefault && defaultStatus?.isHttpsDefault,
      );
      const addNeverSleepHost = () => {
        const cleaned = neverSleepDraft
          .trim()
          .toLowerCase()
          .replace(/^https?:\/\//, "")
          .split("/")[0]
          .split(":")[0];
        if (!cleaned) return;
        onUpdateSettings({
          neverSleepHosts: Array.from(new Set([...neverSleepList, cleaned])),
        });
        setNeverSleepDraft("");
      };

      const sectionMeta = {
        appearance: {
          title: "Appearance & Layout",
          subtitle: "Color theme, accent palette, navigation bar placement, and browser ergonomics.",
        },
        performance: {
          title: "Memory & Performance",
          subtitle: "Automatic inactive tab sleeping, PiP video docking, and Keep Awake site exemptions.",
        },
        system: {
          title: "Updates & System",
          subtitle: "App updates, default browser registration, downloads, and data import.",
        },
        ai: {
          title: "AI Engine & MCP",
          subtitle: "Model providers, reasoning effort, local CLI bots, MCP bridges, and Keep-Out rules.",
        },
      }[effectiveSettingsTab];

      return (
        <div className="internal-page">
          <SettingsPageHead title={sectionMeta.title} subtitle={sectionMeta.subtitle} />

          {!isHubRoute && (
            <div className="settings-segmented" role="tablist" aria-label="Settings Sections">
              {(
                [
                  { id: "appearance", label: "Appearance" },
                  { id: "performance", label: "Memory" },
                  { id: "system", label: "System" },
                  { id: "ai", label: "AI Engine" },
                ] as const
              ).map((sec) => (
                <button
                  key={sec.id}
                  type="button"
                  role="tab"
                  aria-selected={effectiveSettingsTab === sec.id}
                  className={`settings-segmented-btn ${effectiveSettingsTab === sec.id ? "active" : ""}`}
                  onClick={() => setSettingsTab(sec.id)}
                >
                  {sec.label}
                </button>
              ))}
            </div>
          )}

          {effectiveSettingsTab === "appearance" && (
            <>
              <SettingsGroup title="Theme & Palette">
                <div className="vz-theme-cards" role="group" aria-label="Surface Theme">
                  {(
                    [
                      { id: "dark" as const, label: "Dark", desc: "Obsidian low-glare chrome" },
                      { id: "light" as const, label: "Light", desc: "Crisp paper-white chrome" },
                    ] as const
                  ).map((mode) => {
                    const isActive = settings.theme === mode.id;
                    return (
                      <button
                        key={mode.id}
                        type="button"
                        className={`vz-theme-card ${isActive ? "active" : ""}`}
                        onClick={() => onUpdateSettings({ theme: mode.id })}
                      >
                        <div className={`vz-theme-preview is-${mode.id}`} aria-hidden="true">
                          <div className="vz-theme-preview-rail" />
                          <div className="vz-theme-preview-body">
                            <div className="vz-theme-preview-bar" />
                            <div className="vz-theme-preview-line" />
                            <div className="vz-theme-preview-line" style={{ width: "60%" }} />
                          </div>
                        </div>
                        <div className="vz-theme-card-foot">
                          <span>{mode.label}</span>
                          {isActive && <span className="vz-badge vz-badge--ok">Active</span>}
                        </div>
                        <span className="vz-field-hint">{mode.desc}</span>
                      </button>
                    );
                  })}
                </div>
                <SettingsRow
                  title="Theme Color"
                  description="Drag the circular wheel to set the single unified theme color across all of Vizzard."
                  stacked
                >
                  <CircularThemeColorPicker
                    valueHex={
                      settings.customAccentHex ||
                      ACCENTS.find((a) => a.id === settings.accentPreset)?.hex ||
                      "#8b5cf6"
                    }
                    isCustom={Boolean(settings.customAccentHex)}
                    onChangeHex={(hex) => onUpdateSettings({ customAccentHex: hex })}
                    onReset={() => onUpdateSettings({ customAccentHex: undefined })}
                  />
                </SettingsRow>
              </SettingsGroup>

              <SettingsGroup title="Navigation & Interface">
                <SettingsRow
                  title="Tab Bar Position"
                  description="Choose vertical left rail or horizontal top tabs (toggle via Ctrl+K)."
                >
                  <div className="settings-segmented" role="group" aria-label="Tab Bar Position">
                    <button
                      type="button"
                      className={`settings-segmented-btn ${(settings.tabLayout ?? "left") === "left" ? "active" : ""}`}
                      onClick={() => onUpdateSettings({ tabLayout: "left" })}
                    >
                      Left Sidebar
                    </button>
                    <button
                      type="button"
                      className={`settings-segmented-btn ${settings.tabLayout === "top" ? "active" : ""}`}
                      onClick={() => onUpdateSettings({ tabLayout: "top" })}
                    >
                      Top Tabs
                    </button>
                  </div>
                </SettingsRow>
                <SettingsRow title="Default Search Engine" description="Used by the address bar omnibox.">
                  <select
                    className="field-select settings-control-field"
                    value={settings.searchEngine}
                    onChange={(e) =>
                      onUpdateSettings({
                        searchEngine: e.target.value as BrowserSettings["searchEngine"],
                      })
                    }
                  >
                    <option value="google">Google</option>
                    <option value="duckduckgo">DuckDuckGo</option>
                    <option value="bing">Bing</option>
                  </select>
                </SettingsRow>
                <SettingsRow
                  title="Show Bookmarks in Left Sidebar"
                  description="Display workspace bookmark favicons in the middle of the left sidebar."
                >
                  <SettingsSwitch
                    label="Show Bookmarks in Left Sidebar"
                    checked={settings.showBookmarksBar}
                    onChange={(next) => onUpdateSettings({ showBookmarksBar: next })}
                  />
                </SettingsRow>
                <SettingsRow
                  title="Device Viewport Preset"
                  description="Switch between Desktop, Android, and iOS layouts."
                >
                  <select
                    className="field-select settings-control-field"
                    value={settings.mobileEmulation || "none"}
                    onChange={(e) =>
                      onUpdateSettings({
                        mobileEmulation: e.target.value as "none" | "android" | "ios",
                      })
                    }
                  >
                    <option value="none">Desktop (Default)</option>
                    <option value="android">Android (Pixel)</option>
                    <option value="ios">iOS (iPhone)</option>
                  </select>
                </SettingsRow>
                <SettingsRow
                  title="Mechanical Keyboard Feedback"
                  description="Subtle tactile switch audio when typing in inputs."
                >
                  <button
                    type="button"
                    className="secondary-btn"
                    onClick={() => {
                      const demo: Array<[string, string, number]> = [
                        ["a", "KeyA", 0],
                        [" ", "Space", 115],
                        ["Enter", "Enter", 255],
                      ];
                      for (const [k, c, delay] of demo) {
                        setTimeout(() => playMechanicalKeySound("down", k, c), delay);
                        setTimeout(() => playMechanicalKeySound("up", k, c), delay + 68);
                      }
                    }}
                  >
                    Test
                  </button>
                  <SettingsSwitch
                    label="Mechanical Keyboard Feedback"
                    checked={settings.mechanicalKeySounds !== false}
                    onChange={(next) => onUpdateSettings({ mechanicalKeySounds: next })}
                  />
                </SettingsRow>
              </SettingsGroup>
            </>
          )}

          {effectiveSettingsTab === "performance" && (
            <>
              <SettingsGroup title="Tab Sleep & Media">
                <SettingsRow
                  title="Auto-Hibernate Inactive Tabs"
                  description="Frees RAM from idle background tabs while protecting pinned, media, and dirty-form tabs."
                >
                  <select
                    className="field-select settings-control-field"
                    value={settings.hibernationTimeoutMinutes ?? 20}
                    onChange={(e) =>
                      onUpdateSettings({
                        hibernationTimeoutMinutes: Number(e.target.value),
                      })
                    }
                  >
                    <option value={0}>Off (Never sleep)</option>
                    <option value={5}>After 5 minutes</option>
                    <option value={15}>After 15 minutes</option>
                    <option value={20}>After 20 minutes (Default)</option>
                    <option value={30}>After 30 minutes</option>
                    <option value={60}>After 1 hour</option>
                  </select>
                </SettingsRow>
                <SettingsRow
                  title="Automatic Protections"
                  description="Tabs matching these active states are never hibernated."
                >
                  <div className="settings-inline-tags">
                    <span className="settings-meta-tag">Pinned</span>
                    <span className="settings-meta-tag">Audio &amp; Calls</span>
                    <span className="settings-meta-tag">Unsaved Forms</span>
                  </div>
                </SettingsRow>
                <SettingsRow
                  title="Auto-PiP on Video Switch"
                  description="Pops active video into a floating mini window when switching tabs."
                >
                  <SettingsSwitch
                    label="Auto-PiP on Video Switch"
                    checked={settings.autoPipOnTabSwitch !== false}
                    onChange={(next) => onUpdateSettings({ autoPipOnTabSwitch: next })}
                  />
                </SettingsRow>
              </SettingsGroup>

              <SettingsGroup title="Keep Awake Domains">
                <div className="settings-subpad">
                  <div className="settings-row-desc">
                    Exempt specific domains from tab hibernation (or toggle directly from the URL bar security badge).
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <input
                      className="field-input"
                      value={neverSleepDraft}
                      onChange={(e) => setNeverSleepDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") addNeverSleepHost();
                      }}
                      placeholder="discord.com, localhost, meet.google.com"
                    />
                    <button type="button" className="primary-btn" onClick={addNeverSleepHost}>
                      Add Domain
                    </button>
                  </div>
                  {neverSleepList.length > 0 ? (
                    <div className="settings-inline-tags">
                      {neverSleepList.map((host) => (
                        <button
                          key={host}
                          type="button"
                          className="secondary-btn"
                          title="Remove exemption"
                          onClick={() =>
                            onUpdateSettings({
                              neverSleepHosts: neverSleepList.filter((h) => h !== host),
                            })
                          }
                        >
                          {host} ×
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="settings-row-desc">No custom Keep Awake domains configured.</div>
                  )}
                </div>
              </SettingsGroup>
            </>
          )}

          {effectiveSettingsTab === "system" && (
            <>
              <SettingsGroup title="Application Updates">
                <SettingsRow
                  title={`Installed: ${updateState?.currentVersion ? `v${updateState.currentVersion}` : "Checking..."}`}
                  description={
                    updateState?.status === "available" && updateState.latestVersion
                      ? `Update ready: Vizzard v${updateState.latestVersion}`
                      : updateState?.status === "downloading"
                        ? `Downloading update (${updateState.progressPercent ?? 0}%)...`
                        : updateState?.status === "installing"
                          ? "Applying update and restarting Vizzard..."
                          : updateState?.status === "checking"
                            ? "Checking GitHub Releases..."
                            : updateState?.status === "error"
                              ? `Update check issue: ${updateState.error || "Unknown error"}`
                              : updateState?.status === "up-to-date"
                                ? "Vizzard is up to date."
                                : "Automatically checks GitHub Releases on launch."
                  }
                >
                  {(updateState?.status === "available" || updateState?.status === "ready") && (
                    <button
                      type="button"
                      className="primary-btn"
                      onClick={() => api && void api.invoke("update:download-and-install", {})}
                    >
                      Update &amp; Restart
                    </button>
                  )}
                  <button
                    type="button"
                    className="secondary-btn"
                    disabled={
                      updateState?.status === "checking" ||
                      updateState?.status === "downloading" ||
                      updateState?.status === "installing"
                    }
                    onClick={() => api && void api.invoke("update:check", {})}
                  >
                    {updateState?.status === "checking" ? "Checking..." : "Check Now"}
                  </button>
                  <button
                    type="button"
                    className="secondary-btn"
                    onClick={() => api && void api.invoke("update:open-release", {})}
                  >
                    Release Notes
                  </button>
                </SettingsRow>
              </SettingsGroup>

              <SettingsGroup title="Default Browser & Files">
                <SettingsRow
                  title="Default System Browser"
                  description="Handle external web links and local .html / .pdf files in your active workspace."
                >
                  <span className={`settings-status-tag ${isDefaultBrowser ? "is-ok" : ""}`}>
                    {isDefaultBrowser ? "Default Active" : "Not Default"}
                  </span>
                  <button
                    type="button"
                    className="primary-btn"
                    onClick={async () => {
                      if (!api) return;
                      const next = (await api.invoke("os:set-default-browser", {})) as {
                        isHttpDefault: boolean;
                        isHttpsDefault: boolean;
                        platform?: string;
                      };
                      setDefaultStatus(next);
                    }}
                  >
                    Set Default
                  </button>
                  {defaultStatus?.platform === "win32" && (
                    <button
                      type="button"
                      className="secondary-btn"
                      onClick={() => api && void api.invoke("os:open-default-apps", {})}
                    >
                      Windows Apps
                    </button>
                  )}
                </SettingsRow>
                <SettingsRow
                  title="Open Local Document"
                  description="Open .pdf, .html, .svg, or .md files directly in Vizzard."
                >
                  <button
                    type="button"
                    className="secondary-btn"
                    onClick={() => api && void api.invoke("os:open-local-file", {})}
                  >
                    Choose File...
                  </button>
                </SettingsRow>
              </SettingsGroup>

              <SettingsGroup title="Downloads & Apps">
                <SettingsRow title={`Privacy Shield (${adblock.ruleCount} rules)`}>
                  <SettingsSwitch
                    label="Privacy Adblock Shield"
                    checked={settings.adblockEnabled}
                    onChange={(next) => onUpdateSettings({ adblockEnabled: next })}
                  />
                </SettingsRow>
                <SettingsRow
                  title="Ask Where to Save Downloads"
                  description="Show a file picker dialog instead of saving straight to Downloads."
                >
                  <SettingsSwitch
                    label="Ask where to save downloads"
                    checked={Boolean(settings.askDownloadLocation)}
                    onChange={(next) => onUpdateSettings({ askDownloadLocation: next })}
                  />
                </SettingsRow>
                <SettingsRow
                  title={`Standalone Web Apps (${installedApps.length})`}
                  description="Dedicated windows isolated by workspace session."
                >
                  <button
                    type="button"
                    className="secondary-btn"
                    onClick={() => onNavigate("vizzard://apps")}
                  >
                    Manage Apps
                  </button>
                </SettingsRow>
              </SettingsGroup>

              <SettingsGroup title="Import Data">
                <div className="settings-subpad">
                  <div className="settings-row-desc">
                    Import bookmarks and saved credentials from other browsers into the active workspace.
                  </div>
                  <div className="settings-inline-tags">
                    {detectedBrowsers.map((src) => (
                      <button
                        key={src.id}
                        type="button"
                        className="primary-btn"
                        onClick={async () => {
                          if (!api) return;
                          const res = (await api.invoke("import:from-browser", {
                            sourceId: src.id,
                          })) as ImportResult;
                          if (res?.error) {
                            setImportStatus(`Import failed: ${res.error}`);
                          } else {
                            setImportStatus(
                              `Imported ${res?.bookmarksAdded ?? 0} new bookmarks from ${res?.sourceName ?? src.name}.`,
                            );
                          }
                        }}
                      >
                        Import {src.name} ({src.bookmarkCount})
                      </button>
                    ))}
                    <button
                      type="button"
                      className="secondary-btn"
                      onClick={async () => {
                        if (!api) return;
                        const res = (await api.invoke("import:bookmarks-html", {})) as ImportResult;
                        if (res?.cancelled) return;
                        if (res?.error) setImportStatus(`Import failed: ${res.error}`);
                        else {
                          setImportStatus(
                            `Imported ${res?.bookmarksAdded ?? 0} bookmarks from ${res?.sourceName ?? "HTML"}.`,
                          );
                        }
                      }}
                    >
                      Bookmarks HTML...
                    </button>
                    <button
                      type="button"
                      className="secondary-btn"
                      onClick={async () => {
                        if (!api) return;
                        const res = (await api.invoke("import:passwords-csv", {})) as ImportResult;
                        if (res?.cancelled) return;
                        if (res?.error) setImportStatus(`Import failed: ${res.error}`);
                        else {
                          setImportStatus(
                            `Imported ${res?.passwordsAdded ?? 0} passwords from ${res?.sourceName ?? "CSV"}.`,
                          );
                        }
                      }}
                    >
                      Passwords CSV...
                    </button>
                  </div>
                  {importStatus && (
                    <div style={{ fontSize: 12, color: "var(--ok)" }}>{importStatus}</div>
                  )}
                </div>
              </SettingsGroup>
            </>
          )}

          {effectiveSettingsTab === "ai" && (() => {
            const isCliActive = isCliAgentProviderId(settings.ai.provider);
            const selectProvider = (nextProvider: BrowserSettings["ai"]["provider"]) => {
              const providerPresets = getModelPresetsForProvider(nextProvider);
              const keepCurrent = providerPresets.some(
                (p) => p.id === settings.ai.model.trim(),
              );
              const nextModel = keepCurrent
                ? settings.ai.model
                : getDefaultModelForProvider(nextProvider);
              const keepFast =
                !settings.ai.fastModel?.trim() ||
                providerPresets.some((p) => p.id === settings.ai.fastModel?.trim());
              onUpdateSettings({
                ai: {
                  ...settings.ai,
                  provider: nextProvider,
                  model: nextModel,
                  ...(keepFast ? {} : { fastModel: "" }),
                },
              });
            };
            const apiProviders: Array<{
              id: BrowserSettings["ai"]["provider"];
              label: string;
              tag: string;
              sub: string;
            }> = [
              { id: "anthropic", label: "Anthropic", tag: "API", sub: "Claude Messages" },
              { id: "openai", label: "OpenAI", tag: "API", sub: "Responses & Chat" },
              { id: "gemini", label: "Google Gemini", tag: "API", sub: "Gemini 2.5 / 3" },
              { id: "openrouter", label: "OpenRouter", tag: "API", sub: "Multi-provider gateway" },
              { id: "groq", label: "Groq", tag: "API", sub: "Ultra-low latency" },
              { id: "ollama", label: "Ollama", tag: "Local", sub: "127.0.0.1:11434" },
              { id: "compatible", label: "Custom Endpoint", tag: "API", sub: "OpenAI-compatible" },
            ];
            return (
            <>
              <SettingsGroup title="Provider & Runtime Mode">
                <div className="vz-ai-mode-bar">
                  <div className="settings-segmented" role="tablist" aria-label="AI Runtime Mode">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={!isCliActive}
                      className={`settings-segmented-btn ${!isCliActive ? "active" : ""}`}
                      onClick={() => {
                        if (isCliActive) selectProvider("gemini");
                      }}
                    >
                      Cloud &amp; Local APIs
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isCliActive}
                      className={`settings-segmented-btn ${isCliActive ? "active" : ""}`}
                      onClick={() => {
                        if (!isCliActive) {
                          selectProvider(CLI_AGENT_BOT_PRESETS[0]?.id ?? "claude-acp");
                        }
                      }}
                    >
                      Local CLI Agents
                    </button>
                  </div>
                  <span className={`vz-badge ${isCliActive || settings.ai.apiKey || settings.ai.provider === "ollama" ? "vz-badge--ok" : ""}`}>
                    <span className="vz-status-dot" />
                    {isCliActive
                      ? `${getCliAgentBotMeta(settings.ai.provider)?.shortLabel || "CLI"} Active`
                      : settings.ai.provider === "ollama"
                        ? "Local Ollama"
                        : settings.ai.apiKey
                          ? "API Key Configured"
                          : "API Key Needed"}
                  </span>
                </div>

                <div className="vz-provider-grid" role="radiogroup" aria-label="AI Provider">
                  {!isCliActive
                    ? apiProviders.map((item) => {
                        const active = settings.ai.provider === item.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={`vz-provider-card ${active ? "active" : ""}`}
                            onClick={() => selectProvider(item.id)}
                          >
                            <div className="vz-provider-card-top">
                              <span className="vz-provider-card-name">{item.label}</span>
                              <span className="vz-provider-card-tag">{item.tag}</span>
                            </div>
                            <span className="vz-provider-card-sub">{item.sub}</span>
                          </button>
                        );
                      })
                    : CLI_AGENT_BOT_PRESETS.map((cli) => {
                        const active = settings.ai.provider === cli.id;
                        return (
                          <button
                            key={cli.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={`vz-provider-card ${active ? "active" : ""}`}
                            onClick={() => selectProvider(cli.id)}
                          >
                            <div className="vz-provider-card-top">
                              <span className="vz-provider-card-name">{cli.shortLabel}</span>
                              <span className="vz-provider-card-tag">CLI</span>
                            </div>
                            <span className="vz-provider-card-sub">{cli.defaultExecutable}</span>
                          </button>
                        );
                      })}
                </div>
              </SettingsGroup>

              <SettingsGroup title="Model & Credentials">
                <div className="vz-form-grid-2">
                  <div className="vz-field-block">
                    <label className="vz-field-label">Primary Model</label>
                    <ModelPresetSelect
                      provider={settings.ai.provider}
                      value={settings.ai.model}
                      onChange={(model) =>
                        onUpdateSettings({ ai: { ...settings.ai, model } })
                      }
                      className="field-select"
                      ariaLabel="Primary model preset"
                    />
                    <span className="vz-field-hint">
                      Preconfigured model ID or custom model slug.
                    </span>
                  </div>

                  <div className="vz-field-block">
                    <label className="vz-field-label">Fast Background Model</label>
                    <ModelPresetSelect
                      provider={settings.ai.provider}
                      value={settings.ai.fastModel ?? ""}
                      onChange={(fastModel) =>
                        onUpdateSettings({ ai: { ...settings.ai, fastModel } })
                      }
                      includeEmptyOption
                      emptyOptionLabel="Use primary model (default)"
                      extraPresets={
                        isCliActive
                          ? undefined
                          : [
                              { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash Lite" },
                              { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
                              { id: "gpt-4o-mini", label: "GPT-4o Mini" },
                            ]
                      }
                      className="field-select"
                      ariaLabel="Fast background model preset"
                    />
                    {isCliActive &&
                    settings.ai.fastModel?.trim() &&
                    !getModelPresetsForProvider(settings.ai.provider).some(
                      (p) => p.id === settings.ai.fastModel?.trim(),
                    ) ? (
                      <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, color: "var(--set-warn)" }}>
                        <span>
                          &quot;{settings.ai.fastModel.trim()}&quot; is not in {getCliAgentBotMeta(settings.ai.provider)?.shortLabel} presets.
                        </span>
                        <button
                          type="button"
                          className="vz-btn vz-btn--secondary"
                          style={{ height: 22, padding: "0 8px", fontSize: 11 }}
                          onClick={() =>
                            onUpdateSettings({ ai: { ...settings.ai, fastModel: "" } })
                          }
                        >
                          Reset
                        </button>
                      </div>
                    ) : (
                      <span className="vz-field-hint">
                        Used for memory curation and history compaction.
                      </span>
                    )}
                  </div>

                  <div className="vz-field-block full">
                    <label className="vz-field-label">Reasoning Effort</label>
                    <div className="settings-segmented" role="group" aria-label="Reasoning Effort">
                      {AI_EFFORT_OPTIONS.map((opt) => {
                        const active = (settings.ai.effort ?? "medium") === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            className={`settings-segmented-btn ${active ? "active" : ""}`}
                            onClick={() =>
                              onUpdateSettings({
                                ai: {
                                  ...settings.ai,
                                  effort: opt.value as BrowserSettings["ai"]["effort"],
                                },
                              })
                            }
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {isCliActive ? (
                    <div className="vz-field-block">
                      <label className="vz-field-label">
                        {getCliAgentBotMeta(settings.ai.provider)?.shortLabel} Executable Path
                      </label>
                      <input
                        className="vz-input vz-input-mono"
                        placeholder={
                          getCliAgentBotMeta(settings.ai.provider)?.defaultExecutable ||
                          "/path/to/cli-agent"
                        }
                        value={settings.ai.cliExecutablePath || settings.ai.claudeExecutablePath || ""}
                        onChange={(e) =>
                          onUpdateSettings({
                            ai: {
                              ...settings.ai,
                              cliExecutablePath: e.target.value,
                              ...(settings.ai.provider === "claude-acp"
                                ? { claudeExecutablePath: e.target.value }
                                : {}),
                            },
                          })
                        }
                      />
                      <span className="vz-field-hint">
                        Leave blank to resolve from system PATH automatically.
                      </span>
                    </div>
                  ) : (
                    <div className="vz-field-block">
                      <label className="vz-field-label">Custom Base URL (Optional)</label>
                      <input
                        className="vz-input vz-input-mono"
                        placeholder={
                          settings.ai.provider === "ollama"
                            ? "http://127.0.0.1:11434/v1"
                            : "Default provider endpoint"
                        }
                        value={settings.ai.baseUrl ?? ""}
                        onChange={(e) =>
                          onUpdateSettings({ ai: { ...settings.ai, baseUrl: e.target.value } })
                        }
                      />
                      <span className="vz-field-hint">
                        Override endpoint for proxies or self-hosted gateways.
                      </span>
                    </div>
                  )}

                  <div className="vz-field-block">
                    <label className="vz-field-label">API Key (Stored Locally)</label>
                    <div className="vz-input-with-btn">
                      <input
                        type={apiKeyVisible ? "text" : "password"}
                        className="vz-input vz-input-mono"
                        placeholder={
                          settings.ai.provider === "ollama" || settings.ai.provider === "compatible"
                            ? "Optional for local server"
                            : isCliActive
                              ? "Optional (uses CLI login)"
                              : "Paste provider API key"
                        }
                        value={settings.ai.apiKey}
                        onChange={(e) =>
                          onUpdateSettings({ ai: { ...settings.ai, apiKey: e.target.value } })
                        }
                      />
                      <button
                        type="button"
                        className="vz-btn vz-btn--secondary"
                        onClick={() => setApiKeyVisible((v) => !v)}
                      >
                        {apiKeyVisible ? "Hide" : "Show"}
                      </button>
                    </div>
                    <span className="vz-field-hint">
                      Encrypted via OS keychain when available; never sent to third parties.
                    </span>
                  </div>
                </div>
              </SettingsGroup>

              <SettingsGroup title={`Fallback Chain (${(settings.ai.backups ?? []).length})`}>
                <div className="settings-subpad">
                  {(settings.ai.backups ?? []).length > 0 ? (
                    <div className="settings-backup-list">
                      {(settings.ai.backups ?? []).map((backup, idx) => (
                        <div key={idx} className="vz-backup-card">
                          <div className="vz-backup-top">
                            <span className="vz-backup-idx">
                              {String(idx + 1).padStart(2, "0")}
                            </span>
                            <select
                              className="vz-select"
                              value={backup.provider}
                              onChange={(e) => {
                                const nextProvider = e.target.value as BrowserSettings["ai"]["provider"];
                                const next = [...(settings.ai.backups ?? [])];
                                const presets = getModelPresetsForProvider(nextProvider);
                                const keepModel = presets.some((p) => p.id === backup.model.trim());
                                next[idx] = {
                                  ...backup,
                                  provider: nextProvider,
                                  model: keepModel
                                    ? backup.model
                                    : getDefaultModelForProvider(nextProvider),
                                };
                                onUpdateSettings({ ai: { ...settings.ai, backups: next } });
                              }}
                            >
                              <option value="anthropic">Anthropic</option>
                              <option value="openai">OpenAI</option>
                              <option value="gemini">Gemini</option>
                              <option value="openrouter">OpenRouter</option>
                              <option value="groq">Groq</option>
                              <option value="ollama">Ollama</option>
                              <option value="compatible">Custom</option>
                              {CLI_AGENT_BOT_PRESETS.map((cli) => (
                                <option key={cli.id} value={cli.id}>
                                  {cli.shortLabel}
                                </option>
                              ))}
                            </select>
                            <ModelPresetSelect
                              provider={backup.provider}
                              value={backup.model}
                              onChange={(model) => {
                                const next = [...(settings.ai.backups ?? [])];
                                next[idx] = { ...backup, model };
                                onUpdateSettings({ ai: { ...settings.ai, backups: next } });
                              }}
                              ariaLabel={`Fallback model ${idx + 1}`}
                            />
                            <button
                              type="button"
                              className="vz-btn vz-btn--danger"
                              onClick={() => {
                                const next = (settings.ai.backups ?? []).filter((_, i) => i !== idx);
                                onUpdateSettings({ ai: { ...settings.ai, backups: next } });
                              }}
                            >
                              Remove
                            </button>
                          </div>
                          <div className="vz-backup-bottom">
                            <input
                              type="password"
                              className="vz-input vz-input-mono"
                              placeholder="Optional backup API key"
                              value={backup.apiKey ?? ""}
                              onChange={(e) => {
                                const next = [...(settings.ai.backups ?? [])];
                                next[idx] = { ...backup, apiKey: e.target.value || undefined };
                                onUpdateSettings({ ai: { ...settings.ai, backups: next } });
                              }}
                            />
                            <input
                              className="vz-input vz-input-mono"
                              placeholder="Optional base URL"
                              value={backup.baseUrl ?? ""}
                              onChange={(e) => {
                                const next = [...(settings.ai.backups ?? [])];
                                next[idx] = { ...backup, baseUrl: e.target.value || undefined };
                                onUpdateSettings({ ai: { ...settings.ai, backups: next } });
                              }}
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="settings-row-desc">
                      Add fallback models to recover automatically on upstream rate limits or timeouts.
                    </div>
                  )}
                  <div>
                    <button
                      type="button"
                      className="vz-btn vz-btn--secondary"
                      onClick={() => {
                        const next = [
                          ...(settings.ai.backups ?? []),
                          { provider: "openai" as const, model: "gpt-4o-mini" },
                        ];
                        onUpdateSettings({ ai: { ...settings.ai, backups: next } });
                      }}
                    >
                      Add Fallback Model
                    </button>
                  </div>
                </div>
              </SettingsGroup>

              <SettingsGroup title="Autonomy, Vision & Limits">
                <SettingsRow
                  title="Action Permission Mode"
                  description="Controls when the agent asks for your approval before committing browser or MCP actions."
                >
                  <div className="settings-segmented" role="group" aria-label="Permission Mode">
                    {(
                      [
                        { id: "ask_necessary", label: "Ask Necessary" },
                        { id: "ask_before_action", label: "Ask Always" },
                        { id: "autopilot", label: "Autopilot" },
                      ] as const
                    ).map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        className={`settings-segmented-btn ${(settings.ai.permissionMode ?? "ask_necessary") === m.id ? "active" : ""}`}
                        onClick={() =>
                          onUpdateSettings({
                            ai: { ...settings.ai, permissionMode: m.id },
                          })
                        }
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                </SettingsRow>
                <SettingsRow
                  title="Attach Active-Tab Screenshot"
                  description="Sends current viewport context on browser-targeted steps."
                >
                  <SettingsSwitch
                    label="Attach Active-Tab Screenshot to AI Turns"
                    checked={settings.ai.includeActiveTabScreenshot}
                    onChange={(next) =>
                      onUpdateSettings({
                        ai: { ...settings.ai, includeActiveTabScreenshot: next },
                      })
                    }
                  />
                </SettingsRow>
                <SettingsRow
                  title="Per-Domain Navigation Limiter"
                  description="Enforces concurrency caps and backoff per registrable host."
                >
                  <SettingsSwitch
                    label="Adaptive Per-Domain Navigation Rate Limiter"
                    checked={settings.ai.rateLimiterEnabled}
                    onChange={(next) =>
                      onUpdateSettings({
                        ai: { ...settings.ai, rateLimiterEnabled: next },
                      })
                    }
                  />
                </SettingsRow>
              </SettingsGroup>

              <SettingsGroup title="Voice Mode & Spoken Replies">
                <SettingsRow
                  title="Read Replies Aloud"
                  description={
                    speechStatus
                      ? `STT: ${speechStatus.sttEngine} · TTS: ${speechStatus.ttsEngine}`
                      : "Hold mic to dictate and auto-speak companion replies with live lip-sync."
                  }
                >
                  <select
                    className="field-select settings-control-field"
                    value={settings.voice?.replyMode ?? "voice_only"}
                    onChange={(e) =>
                      onUpdateSettings({
                        voice: {
                          replyMode: e.target.value as SpeechReplyMode,
                          voice: settings.voice?.voice ?? "auto",
                          rate: settings.voice?.rate ?? 1.0,
                          autoSend: settings.voice?.autoSend ?? true,
                        },
                      })
                    }
                  >
                    <option value="voice_only">Auto on voice prompts</option>
                    <option value="always">Always speak replies</option>
                    <option value="off">Muted (STT only)</option>
                  </select>
                </SettingsRow>
                <SettingsRow title="Companion Voice" description="Neural voice (when OpenAI key is set) or installed OS voice.">
                  <select
                    className="field-select settings-control-field"
                    value={settings.voice?.voice ?? "auto"}
                    onChange={(e) =>
                      onUpdateSettings({
                        voice: {
                          replyMode: settings.voice?.replyMode ?? "voice_only",
                          voice: e.target.value,
                          rate: settings.voice?.rate ?? 1.0,
                          autoSend: settings.voice?.autoSend ?? true,
                        },
                      })
                    }
                  >
                    <option value="auto">Auto (Ava Neural Female · Edge)</option>
                    {(speechStatus?.voices ?? []).map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name}
                      </option>
                    ))}
                  </select>
                </SettingsRow>
                <SettingsRow title="Speaking Speed" description="Playback cadence for spoken replies.">
                  <select
                    className="field-select settings-control-field"
                    value={String(settings.voice?.rate ?? 1.0)}
                    onChange={(e) =>
                      onUpdateSettings({
                        voice: {
                          replyMode: settings.voice?.replyMode ?? "voice_only",
                          voice: settings.voice?.voice ?? "auto",
                          rate: Number(e.target.value) || 1.0,
                          autoSend: settings.voice?.autoSend ?? true,
                        },
                      })
                    }
                  >
                    <option value="0.85">0.85x (Relaxed)</option>
                    <option value="1">1.0x (Normal)</option>
                    <option value="1.15">1.15x (Crisp)</option>
                    <option value="1.3">1.3x (Fast)</option>
                  </select>
                </SettingsRow>
                <SettingsRow title="Auto-Send Push-to-Talk" description="Submit transcribed voice prompts immediately on release.">
                  <SettingsSwitch
                    label="Auto-send voice transcripts"
                    checked={settings.voice?.autoSend !== false}
                    onChange={(next) =>
                      onUpdateSettings({
                        voice: {
                          replyMode: settings.voice?.replyMode ?? "voice_only",
                          voice: settings.voice?.voice ?? "auto",
                          rate: settings.voice?.rate ?? 1.0,
                          autoSend: next,
                        },
                      })
                    }
                  />
                </SettingsRow>
              </SettingsGroup>

              <SettingsGroup title="External MCP Browser Control">
                <div className="settings-subpad">
                  <div className="settings-row-desc">
                    Expose the active Vizzard workspace over local loopback MCP (`127.0.0.1:43123`) using an in-memory bearer token.
                  </div>
                </div>
                <SettingsRow title="Allow Browser-Driving Actions" description="Navigate, click, type, and manage tabs.">
                  <SettingsSwitch
                    label="Allow browser-driving actions"
                    checked={browserMcpAllowActions}
                    disabled={browserMcpStatus.enabled || browserMcpBusy}
                    onChange={setBrowserMcpAllowActions}
                  />
                </SettingsRow>
                <SettingsRow title="Allow External Data Writes" description="Permit non-read-only connected app actions.">
                  <SettingsSwitch
                    label="Allow tools that modify external data"
                    checked={browserMcpAllowExternalActions}
                    disabled={browserMcpStatus.enabled || browserMcpBusy}
                    onChange={setBrowserMcpAllowExternalActions}
                  />
                </SettingsRow>
                {!browserMcpStatus.enabled && (
                  <SettingsRow title="HTTPS Tunnel Origin (Optional)">
                    <input
                      className="field-input settings-control-field"
                      placeholder="https://mcp.example.com"
                      value={browserMcpPublicUrl}
                      onChange={(event) => setBrowserMcpPublicUrl(event.target.value)}
                    />
                  </SettingsRow>
                )}
                <SettingsRow
                  title="Listener Status"
                  description={
                    browserMcpStatus.enabled
                      ? `${browserMcpStatus.allowActions ? "Drive mode" : "Read-only"} / ${browserMcpStatus.workspaceName || "Workspace"}`
                      : "Stopped"
                  }
                >
                  <button
                    type="button"
                    className="primary-btn"
                    disabled={browserMcpBusy || browserMcpStatus.enabled}
                    onClick={() => void controlBrowserMcp("start")}
                  >
                    {browserMcpBusy ? "Starting..." : "Start MCP Server"}
                  </button>
                  <button
                    type="button"
                    className="secondary-btn"
                    disabled={browserMcpBusy || !browserMcpStatus.enabled}
                    onClick={() => void controlBrowserMcp("stop")}
                  >
                    Stop
                  </button>
                </SettingsRow>
                {browserMcpStatus.enabled && (
                  <div className="settings-subpad" style={{ borderTop: "1px solid var(--border-subtle)" }}>
                    <div className="settings-row-title">{browserMcpStatus.publicEndpoint ? "Public Endpoint" : "Local Endpoint"}</div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <input className="field-input" readOnly value={browserMcpStatus.endpoint || ""} />
                      <button
                        type="button"
                        className="secondary-btn"
                        onClick={() => void copyBrowserMcpValue("Endpoint", browserMcpStatus.endpoint || "")}
                      >
                        Copy
                      </button>
                    </div>
                    {browserMcpStatus.publicEndpoint && browserMcpStatus.localEndpoint && (
                      <>
                        <div className="settings-row-title">Local Endpoint</div>
                        <input className="field-input" readOnly value={browserMcpStatus.localEndpoint} />
                      </>
                    )}
                    <div className="settings-row-title">Bearer Token</div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <input
                        className="field-input"
                        readOnly
                        type={browserMcpTokenVisible ? "text" : "password"}
                        value={browserMcpStatus.token || ""}
                        autoComplete="off"
                      />
                      <button
                        type="button"
                        className="secondary-btn"
                        onClick={() => setBrowserMcpTokenVisible((visible) => !visible)}
                      >
                        {browserMcpTokenVisible ? "Hide" : "Show"}
                      </button>
                      <button
                        type="button"
                        className="secondary-btn"
                        onClick={() => void copyBrowserMcpValue("Token", browserMcpStatus.token || "")}
                      >
                        Copy
                      </button>
                    </div>
                  </div>
                )}
                {(browserMcpCopied || browserMcpError) && (
                  <div className="settings-subpad" style={{ paddingTop: 0 }}>
                    {browserMcpCopied && <div style={{ fontSize: 12, color: "var(--ok)" }}>{browserMcpCopied}</div>}
                    {browserMcpError && <div style={{ fontSize: 12, color: "var(--danger, #d44)" }}>{browserMcpError}</div>}
                  </div>
                )}
              </SettingsGroup>

              <SettingsGroup title="Connected External Apps">
                <div className="settings-subpad">
                  <div className="row-between" style={{ gap: 12, flexWrap: "wrap" }}>
                    <div className="settings-row-desc">
                      {mcpConnections.length === 0
                        ? "Connect Linear, Notion, HubSpot, GitHub, Gmail, Slack, and custom MCP tools in one click."
                        : `${mcpConnections.length} external ${mcpConnections.length === 1 ? "app" : "apps"} connected for Vizzard AI.`}
                    </div>
                    <button
                      type="button"
                      className="primary-btn"
                      onClick={() =>
                        isHubRoute
                          ? selectHubSection("external-apps")
                          : onNavigate("vizzard://external-apps")
                      }
                    >
                      Manage External Apps
                    </button>
                  </div>
                  {mcpConnections.length > 0 && (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
                      {mcpConnections.map((conn) => (
                        <button
                          key={conn.id}
                          type="button"
                          className="secondary-btn"
                          style={{ fontSize: 12, padding: "4px 10px" }}
                          onClick={() =>
                            isHubRoute
                              ? selectHubSection("external-apps")
                              : onNavigate("vizzard://external-apps")
                          }
                        >
                          {conn.name} ({conn.toolCount} tools)
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </SettingsGroup>

              <SettingsGroup title="Domain Keep-Out Firewall">
                <div className="settings-subpad">
                  <div className="settings-row-desc">
                    Block Vizzard AI and external MCP automation from opening, reading, or screenshotting sensitive sites. Manual browsing tabs remain unrestricted unless Strict mode is enabled.
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: 8 }}>
                    <input
                      className="field-input"
                      placeholder="bank.example.com or https://mail.internal/admin"
                      value={keepOutPatternDraft}
                      onChange={(event) => setKeepOutPatternDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && keepOutPatternDraft.trim()) {
                          void addKeepOutRule();
                        }
                      }}
                    />
                    <input
                      className="field-input"
                      placeholder="Optional note (e.g. Banking)"
                      value={keepOutNoteDraft}
                      onChange={(event) => setKeepOutNoteDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && keepOutPatternDraft.trim()) {
                          void addKeepOutRule();
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="primary-btn"
                      disabled={!keepOutPatternDraft.trim()}
                      onClick={() => void addKeepOutRule()}
                    >
                      Add Rule
                    </button>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <SettingsSwitch
                      label="Strict mode (also block manual tabs on this domain)"
                      checked={keepOutStrictDraft}
                      onChange={setKeepOutStrictDraft}
                    />
                    <span className="settings-row-desc">Strict mode (also block manual tabs on this domain)</span>
                  </div>
                  {keepOutRules.length > 0 ? (
                    <div className="settings-backup-list">
                      {keepOutRules.map((rule) => (
                        <div key={rule.id} className="settings-backup-item" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                          <div style={{ display: "grid", gap: 2 }}>
                            <strong>{rule.pattern}</strong>
                            <span className="settings-row-desc">
                              {rule.kind}{rule.strict ? " / strict" : ""}{rule.note ? ` / ${rule.note}` : ""}
                            </span>
                          </div>
                          <button type="button" className="secondary-btn" onClick={() => void removeKeepOutRule(rule.id)}>
                            Remove
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="settings-row-desc">
                      No custom Keep-Out domains configured. Private LAN and cloud metadata IPs are always blocked for agents.
                    </div>
                  )}
                  {keepOutError && <div style={{ fontSize: 12, color: "var(--danger, #d44)" }}>{keepOutError}</div>}
                </div>
              </SettingsGroup>
            </>
            );
          })()}
        </div>
      );
    }

  if (targetRoute === "browsetime") {
    const records = browseTime?.records ?? [];
    const todayTotalMs = browseTime?.todayTotalMs ?? 0;
    const allTimeTotalMs = browseTime?.allTimeTotalMs ?? 0;
    const todayActive = records.filter((r) => r.todayMs > 0 || r.todayVisits > 0);
    const totalVisitsToday = records.reduce((acc, r) => acc + (r.todayVisits || 0), 0);
    const topDomainToday =
      todayActive.length > 0
        ? [...todayActive].sort((a, b) => b.todayMs - a.todayMs || b.todayVisits - a.todayVisits)[0]
        : null;

    const q = timeQuery.trim().toLowerCase();
    const baseRecords =
      browseTimeSortMode === "today" ? todayActive : records;
    const filteredRecords = baseRecords
      .filter((r) => !q || r.domain.toLowerCase().includes(q))
      .sort((a, b) => {
        if (timeSort === "visits") {
          return browseTimeSortMode === "today"
            ? b.todayVisits - a.todayVisits || b.todayMs - a.todayMs
            : b.totalVisits - a.totalVisits || b.totalMs - a.totalMs;
        }
        if (browseTimeSortMode === "alltime" || timeSort === "total") {
          return b.totalMs - a.totalMs || b.totalVisits - a.totalVisits;
        }
        return b.todayMs - a.todayMs || b.todayVisits - a.todayVisits;
      });

    const denominatorMs = browseTimeSortMode === "today" ? todayTotalMs : allTimeTotalMs;
    const todayDateLabel = new Date().toLocaleDateString(undefined, {
      weekday: "long",
      month: "short",
      day: "numeric",
    });

    return (
      <div className="vz-page-shell">
        <div className="vz-dl-topbar">
          <div className="vz-dl-title-block">
            <h2>Browse Time</h2>
            <span className="vz-dl-sub">
              {todayDateLabel} • Resets automatically at midnight • Active focused tabs only
            </span>
          </div>
          <div className="vz-dl-toolbar">
            <div className="vz-segmented">
              <button
                type="button"
                className={`vz-seg-btn ${browseTimeSortMode === "today" ? "active" : ""}`}
                onClick={() => {
                  setBrowseTimeSortMode("today");
                  if (timeSort === "total") setTimeSort("today");
                }}
              >
                Today ({todayActive.length})
              </button>
              <button
                type="button"
                className={`vz-seg-btn ${browseTimeSortMode === "alltime" ? "active" : ""}`}
                onClick={() => setBrowseTimeSortMode("alltime")}
              >
                All Time ({records.length})
              </button>
            </div>
            {onResetBrowseTime && (
              <button
                type="button"
                className="vz-btn"
                disabled={records.length === 0}
                onClick={() => {
                  if (window.confirm("Reset all recorded browse time statistics for this workspace?")) {
                    onResetBrowseTime();
                  }
                }}
              >
                Reset stats
              </button>
            )}
          </div>
        </div>

        <div className="vz-kpi-grid">
          <div className="vz-kpi-card">
            <span className="vz-kpi-label">Today</span>
            <span className="vz-kpi-value">{formatDuration(todayTotalMs)}</span>
            <span className="vz-kpi-sub">
              {todayActive.length} {todayActive.length === 1 ? "site" : "sites"} • {totalVisitsToday}{" "}
              {totalVisitsToday === 1 ? "visit" : "visits"}
            </span>
          </div>
          <div className="vz-kpi-card">
            <span className="vz-kpi-label">All Time</span>
            <span className="vz-kpi-value">{formatDuration(allTimeTotalMs)}</span>
            <span className="vz-kpi-sub">
              Across {records.length} tracked {records.length === 1 ? "domain" : "domains"}
            </span>
          </div>
          <div className="vz-kpi-card">
            <span className="vz-kpi-label">Top Site Today</span>
            <span
              className="vz-kpi-value"
              style={{ fontSize: 16, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
              title={topDomainToday?.domain || "None yet"}
            >
              {topDomainToday ? topDomainToday.domain : "No activity yet"}
            </span>
            <span className="vz-kpi-sub">
              {topDomainToday
                ? `${formatDuration(topDomainToday.todayMs)} • ${topDomainToday.todayVisits} visits`
                : "Starts automatically as you browse"}
            </span>
          </div>
        </div>

        <div className="vz-dl-toolbar" style={{ justifyContent: "space-between" }}>
          <div className="vz-search-field" style={{ flex: 1 }}>
            <IconSearch size={14} />
            <input
              value={timeQuery}
              onChange={(e) => setTimeQuery(e.target.value)}
              placeholder="Filter domains..."
              aria-label="Filter browse time domains"
            />
            {timeQuery && (
              <button
                type="button"
                className="vz-search-clear"
                onClick={() => setTimeQuery("")}
                title="Clear filter"
              >
                ×
              </button>
            )}
          </div>
          <div className="vz-segmented">
            <button
              type="button"
              className={`vz-seg-btn ${timeSort !== "visits" ? "active" : ""}`}
              onClick={() => setTimeSort(browseTimeSortMode === "today" ? "today" : "total")}
            >
              By Time
            </button>
            <button
              type="button"
              className={`vz-seg-btn ${timeSort === "visits" ? "active" : ""}`}
              onClick={() => setTimeSort("visits")}
            >
              By Visits
            </button>
          </div>
        </div>

        {filteredRecords.length === 0 ? (
          <div className="vz-empty-card">
            <IconClock size={28} />
            <strong>
              {browseTimeSortMode === "today" && records.length > 0 && !q
                ? "No sites visited today yet"
                : records.length === 0
                  ? "No browsing time recorded yet"
                  : "No matching domains"}
            </strong>
            <span>
              {browseTimeSortMode === "today" && records.length > 0 && !q
                ? "Today's counters reset at midnight. Switch to All Time to view previous days."
                : "Active time on focused websites is tracked locally per workspace and pauses when Vizzard is minimized."}
            </span>
          </div>
        ) : (
          <div className="vz-bt-list">
            {filteredRecords.map((item, idx) => {
              const primaryMs = browseTimeSortMode === "today" ? item.todayMs : item.totalMs;
              const primaryVisits = browseTimeSortMode === "today" ? item.todayVisits : item.totalVisits;
              const percent =
                denominatorMs > 0 ? Math.min(100, Math.round((primaryMs / denominatorMs) * 100)) : 0;
              return (
                <div key={item.domain} className="vz-bt-row">
                  <span className="vz-bt-rank">{idx + 1}</span>
                  <span className="vz-bt-icon">
                    <SiteLogo pageUrl={`https://${item.domain}`} size={16} />
                  </span>
                  <div className="vz-bt-body">
                    <div className="vz-bt-head">
                      <button
                        type="button"
                        className="vz-bt-domain-btn"
                        onClick={() => onNavigate(`https://${item.domain}`)}
                        title={`Open https://${item.domain}`}
                      >
                        {item.domain}
                      </button>
                      <div className="vz-bt-metrics">
                        <strong>{formatDuration(primaryMs)}</strong>
                        <span>{percent}%</span>
                        <span>
                          {primaryVisits} {primaryVisits === 1 ? "visit" : "visits"}
                        </span>
                        {browseTimeSortMode === "today" && item.totalMs > item.todayMs && (
                          <span style={{ color: "var(--set-text-muted)" }}>
                            Total {formatDuration(item.totalMs)}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="vz-bt-bar">
                      <div
                        className="vz-bt-bar-fill"
                        style={{ width: `${Math.max(primaryMs > 0 ? 2 : 0, percent)}%` }}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  if (targetRoute === "history") {
    const sortedHistory = [...history].sort((a, b) => (b.visitedAt || 0) - (a.visitedAt || 0));
    const cleanHistory = deduplicateDisplayHistory(sortedHistory);
    const q = historyQuery.trim().toLowerCase();
    const filteredHistory = q
      ? cleanHistory.filter(
          (item) =>
            item.title.toLowerCase().includes(q) || item.url.toLowerCase().includes(q),
        )
      : cleanHistory;

    const allHosts = Array.from(
      new Set(
        history
          .map((it) => formatUrlParts(it.url).host.toLowerCase())
          .filter(Boolean),
      ),
    ).sort();

    const buildClearPayload = (): ClearHistoryOptions => {
      const now = Date.now();
      const hostOpt = clearSiteHost ? { host: clearSiteHost } : {};
      if (clearRangePreset === "all") return { ...hostOpt };
      if (clearRangePreset === "last-hour") return { sinceTimestamp: now - 3600_000, ...hostOpt };
      if (clearRangePreset === "last-24h") return { sinceTimestamp: now - 24 * 3600_000, ...hostOpt };
      if (clearRangePreset === "last-7d") return { sinceTimestamp: now - 7 * 24 * 3600_000, ...hostOpt };
      if (clearRangePreset === "last-30d") return { sinceTimestamp: now - 30 * 24 * 3600_000, ...hostOpt };
      const parsedCutoff = new Date(clearUntilDate).getTime();
      return {
        beforeTimestamp: Number.isFinite(parsedCutoff) ? parsedCutoff + 59_999 : now,
        ...hostOpt,
      };
    };

    const previewPayload = buildClearPayload();
    const matchingClearCount = history.filter((entry) => {
      const targetHost = previewPayload.host?.toLowerCase().replace(/^www\./, "") || "";
      let hostOk = true;
      if (targetHost) {
        hostOk = formatUrlParts(entry.url).host.toLowerCase() === targetHost;
      }
      const beforeOk =
        typeof previewPayload.beforeTimestamp === "number"
          ? entry.visitedAt <= previewPayload.beforeTimestamp
          : true;
      const sinceOk =
        typeof previewPayload.sinceTimestamp === "number"
          ? entry.visitedAt >= previewPayload.sinceTimestamp
          : true;
      return hostOk && beforeOk && sinceOk;
    }).length;

    const openClearDialog = (hostPrefill = "") => {
      setClearSiteHost(hostPrefill.toLowerCase());
      setClearRangePreset(hostPrefill ? "all" : "before-date");
      setClearUntilDate(toDatetimeLocalValue(Date.now()));
      setClearModalOpen(true);
    };

    const visibleHistorySlice = filteredHistory.slice(0, historyDisplayLimit);
    const hasMoreHistory = filteredHistory.length > visibleHistorySlice.length;
    const grouped = new Map<string, HistoryRecord[]>();
    for (const item of visibleHistorySlice) {
      const label = getDayGroupLabel(item.visitedAt);
      const list = grouped.get(label) ?? [];
      list.push(item);
      grouped.set(label, list);
    }

    return (
      <div className="vz-page-shell">
        <div className="vz-dl-topbar">
          <div className="vz-dl-title-block">
            <h2>History &amp; Data Usage</h2>
            <span className="vz-dl-sub">
              {filteredHistory.length} {filteredHistory.length === 1 ? "visit" : "visits"}
              {q ? ` matching "${historyQuery.trim()}"` : " in this workspace"}
            </span>
          </div>
          <div className="vz-segmented" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={historyDataTab === "history"}
              className={`vz-seg-btn ${historyDataTab === "history" ? "active" : ""}`}
              onClick={() => setHistoryDataTab("history")}
            >
              History ({filteredHistory.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={historyDataTab === "data"}
              className={`vz-seg-btn ${historyDataTab === "data" ? "active" : ""}`}
              onClick={() => setHistoryDataTab("data")}
            >
              Data Usage
            </button>
          </div>
        </div>

        <div className="vz-dl-toolbar" style={{ justifyContent: "space-between" }}>
          {historyDataTab === "history" ? (
            <>
              <div className="vz-search-field" style={{ flex: 1 }}>
                <IconSearch size={14} />
                <input
                  value={historyQuery}
                  onChange={(e) => {
                    setHistoryQuery(e.target.value);
                    setHistoryDisplayLimit(200);
                  }}
                  placeholder="Search history by title or URL..."
                  aria-label="Search history"
                />
                {historyQuery && (
                  <button
                    type="button"
                    className="vz-search-clear"
                    onClick={() => {
                      setHistoryQuery("");
                      setHistoryDisplayLimit(200);
                    }}
                    title="Clear search"
                  >
                    ×
                  </button>
                )}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <div className="vz-segmented">
                  <button
                    type="button"
                    className={`vz-seg-btn ${historyViewMode === "timeline" ? "active" : ""}`}
                    onClick={() => setHistoryViewMode("timeline")}
                  >
                    Timeline
                  </button>
                  <button
                    type="button"
                    className={`vz-seg-btn ${historyViewMode === "cards" ? "active" : ""}`}
                    onClick={() => setHistoryViewMode("cards")}
                  >
                    By Site
                  </button>
                </div>
                <button
                  type="button"
                  className="vz-btn"
                  onClick={() => openClearDialog("")}
                  disabled={history.length === 0}
                >
                  Clear browsing data...
                </button>
              </div>
            </>
          ) : (
            <div style={{ marginLeft: "auto" }}>
              <button
                type="button"
                className="vz-btn"
                onClick={refreshDiskReport}
                disabled={storageLoading}
              >
                {storageLoading ? "Scanning Disk..." : "Refresh Scan"}
              </button>
            </div>
          )}
        </div>

        {clearModalOpen && (
          <div
            className="card"
            role="dialog"
            aria-label="Clear History Confirmation"
            style={{
              borderColor: "var(--accent)",
              boxShadow: "0 12px 32px rgba(var(--accent-rgb), 0.16)",
            }}
          >
            <div className="row-between">
              <strong style={{ fontSize: 14 }}>
                Clear History — Choose Cutoff Date &amp; Scope
              </strong>
              <button className="pill-btn" onClick={() => setClearModalOpen(false)}>
                Cancel
              </button>
            </div>

            <div className="row-between">
              <span>Website Scope</span>
              <select
                className="field-select"
                style={{ width: 260 }}
                value={clearSiteHost}
                onChange={(e) => setClearSiteHost(e.target.value)}
              >
                <option value="">All Websites in Active Workspace</option>
                {allHosts.map((h) => (
                  <option key={h} value={h}>
                    Only {h}
                  </option>
                ))}
              </select>
            </div>

            <div className="row-between">
              <span>Time Range</span>
              <select
                className="field-select"
                style={{ width: 260 }}
                value={clearRangePreset}
                onChange={(e) =>
                  setClearRangePreset(
                    e.target.value as
                      | "before-date"
                      | "last-hour"
                      | "last-24h"
                      | "last-7d"
                      | "last-30d"
                      | "all",
                  )
                }
              >
                <option value="before-date">Everything until selected date &amp; time</option>
                <option value="last-hour">Last hour</option>
                <option value="last-24h">Last 24 hours</option>
                <option value="last-7d">Last 7 days</option>
                <option value="last-30d">Last 30 days</option>
                <option value="all">All time</option>
              </select>
            </div>

            {clearRangePreset === "before-date" && (
              <div className="row-between">
                <span>Clear Visits Until</span>
                <input
                  type="datetime-local"
                  className="field-input"
                  style={{ width: 260 }}
                  value={clearUntilDate}
                  onChange={(e) => setClearUntilDate(e.target.value)}
                />
              </div>
            )}

            <div className="row-between" style={{ paddingTop: 4 }}>
              <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                <strong>{matchingClearCount}</strong> of {history.length} visits match and will be removed.
              </span>
              <div style={{ display: "flex", gap: 8 }}>
                <button className="pill-btn" onClick={() => setClearModalOpen(false)}>
                  Cancel
                </button>
                <button
                  className="pill-btn primary"
                  disabled={matchingClearCount === 0}
                  onClick={() => {
                    onClearHistory(buildClearPayload());
                    setClearModalOpen(false);
                  }}
                >
                  Confirm &amp; Clear ({matchingClearCount})
                </button>
              </div>
            </div>
          </div>
        )}

        {historyDataTab === "data" ? (
          <>
            {storageReport ? (
              <>
                <div className="browsetime-kpi-grid">
                  <div className="browsetime-kpi-card">
                    <span className="browsetime-kpi-label">Total Storage Used</span>
                    <span className="browsetime-kpi-value">
                      {formatBytes(storageReport.totalBytes)}
                    </span>
                    <span className="browsetime-kpi-sub" title={storageReport.userDataDir}>
                      On-disk Vizzard profile &amp; cache
                    </span>
                  </div>
                  <div className="browsetime-kpi-card">
                    <span className="browsetime-kpi-label">Disposable Cache Files</span>
                    <span className="browsetime-kpi-value">
                      {formatBytes(storageReport.cacheBytes)}
                    </span>
                    <span className="browsetime-kpi-sub">
                      HTTP, JS Code &amp; GPU caches (safe to clear)
                    </span>
                  </div>
                  <div className="browsetime-kpi-card">
                    <span className="browsetime-kpi-label">Workspaces &amp; Site Data</span>
                    <span className="browsetime-kpi-value">
                      {formatBytes(storageReport.workspaceBytes)}
                    </span>
                    <span className="browsetime-kpi-sub">
                      Cookies, logins, IndexedDB &amp; partitions
                    </span>
                  </div>
                </div>

                <div className="card">
                  <div className="row-between">
                    <strong>Free Disk Storage</strong>
                    <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                      Location: {storageReport.userDataDir}
                    </span>
                  </div>
                  <div className="row-between" style={{ padding: "4px 0" }}>
                    <span>
                      Clear personal cache files ({formatBytes(storageReport.cacheBytes)}) — keeps logins, bookmarks &amp; history
                    </span>
                    <SettingsSwitch
                      label="Clear personal cache files"
                      checked={freeCachesChecked}
                      onChange={setFreeCachesChecked}
                    />
                  </div>
                  <div className="row-between" style={{ padding: "4px 0" }}>
                    <span>Trim browsing history older than 30 days</span>
                    <SettingsSwitch
                      label="Trim browsing history older than 30 days"
                      checked={freeOldHistoryChecked}
                      onChange={setFreeOldHistoryChecked}
                    />
                  </div>
                  {workspaces.length > 0 && (
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                      <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                        Also wipe workspace site cookies/storage:
                      </span>
                      {workspaces.map((ws) => {
                        const checked = freeWorkspaceIds.includes(ws.id);
                        return (
                          <button
                            key={ws.id}
                            className={`pill-btn ${checked ? "primary" : ""}`}
                            onClick={() =>
                              setFreeWorkspaceIds((cur) =>
                                cur.includes(ws.id)
                                  ? cur.filter((id) => id !== ws.id)
                                  : [...cur, ws.id],
                              )
                            }
                          >
                            {ws.name}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  <div className="row-between">
                    <span style={{ fontSize: 12, color: "var(--ok)" }}>
                      {freeStorageMsg || ""}
                    </span>
                    <button
                      className="pill-btn primary"
                      disabled={
                        storageLoading ||
                        (!freeCachesChecked && !freeOldHistoryChecked && freeWorkspaceIds.length === 0)
                      }
                      onClick={async () => {
                        if (!api) return;
                        setStorageLoading(true);
                        setFreeStorageMsg("");
                        try {
                          const res = (await api.invoke("storage:free", {
                            clearCaches: freeCachesChecked,
                            workspaceIds: freeWorkspaceIds,
                            ...(freeOldHistoryChecked ? { clearHistoryOlderThanDays: 30 } : {}),
                          })) as FreeDiskStorageResult;
                          if (res?.report) {
                            setStorageReport(res.report);
                            setFreeWorkspaceIds([]);
                            setFreeStorageMsg(
                              res.freedBytes > 0
                                ? `Freed ${formatBytes(res.freedBytes)} of disk space.`
                                : "Cache cleanup completed.",
                            );
                          }
                        } finally {
                          setStorageLoading(false);
                        }
                      }}
                    >
                      {storageLoading ? "Freeing Storage..." : "Free Storage Now"}
                    </button>
                  </div>
                </div>

                <div className="card">
                  <strong>Stored Data, Caches &amp; Databases on Disk</strong>
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    {storageReport.entries.map((item) => {
                      const pct =
                        storageReport.totalBytes > 0
                          ? Math.min(100, Math.round((item.bytes / storageReport.totalBytes) * 100))
                          : 0;
                      return (
                        <div key={item.id} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                          <div className="row-between">
                            <div>
                              <strong style={{ fontSize: 12.5 }}>{item.label}</strong>
                              <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                                {item.description} • {item.path}
                              </div>
                            </div>
                            <span className="pill-btn" style={{ cursor: "default" }}>
                              {formatBytes(item.bytes)} ({pct}%)
                            </span>
                          </div>
                          <div className="browsetime-bar-wrap">
                            <div
                              className="browsetime-bar-fill"
                              style={{ width: `${Math.max(item.bytes > 0 ? 2 : 0, pct)}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </>
            ) : (
              <div className="card">
                <span style={{ color: "var(--text-muted)" }}>
                  Scanning Vizzard caches and personal storage folders on disk...
                </span>
              </div>
            )}
          </>
        ) : filteredHistory.length === 0 ? (
          <div className="card">
            <span style={{ color: "var(--text-muted)" }}>
              {history.length === 0
                ? "No visited pages recorded yet."
                : "No history entries match your search filter."}
            </span>
          </div>
        ) : historyViewMode === "cards" ? (
          [...grouped.entries()].map(([dayLabel, entries]) => {
            const byDomain = new Map<string, HistoryRecord[]>();
            for (const entry of entries) {
              const host = formatUrlParts(entry.url).host || "other";
              const arr = byDomain.get(host) ?? [];
              arr.push(entry);
              byDomain.set(host, arr);
            }
            return (
              <div key={dayLabel} className="history-group">
                <div className="history-group-header">
                  <span>{dayLabel}</span>
                  <span>
                    {byDomain.size} site{byDomain.size === 1 ? "" : "s"} • {entries.length} visits
                  </span>
                </div>
                <div className="history-cards-grid">
                  {[...byDomain.entries()].map(([host, items]) => (
                    <div key={`${dayLabel}:${host}`} className="history-domain-card">
                      <div className="history-domain-card-hdr">
                        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                          <SiteLogo pageUrl={items[0].url} size={16} />
                          <strong title={host}>{host}</strong>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <span className="history-count-pill">{items.length}</span>
                          <button
                            type="button"
                            className="pill-btn"
                            style={{ padding: "1px 7px", fontSize: 10.5 }}
                            title={`Clear history for ${host}`}
                            onClick={() => openClearDialog(host)}
                          >
                            Clear
                          </button>
                        </div>
                      </div>
                      <div className="history-domain-card-links">
                        {items.slice(0, 6).map((it) => (
                          <button
                            key={it.id}
                            className="history-card-link"
                            title={it.url}
                            onClick={() => onNavigate(it.url)}
                          >
                            <span className="history-card-link-title">
                              {it.title || formatUrlParts(it.url).path || host}
                            </span>
                            <span className="history-card-link-time">
                              {new Date(it.visitedAt).toLocaleTimeString([], {
                                hour: "numeric",
                                minute: "2-digit",
                              })}
                            </span>
                          </button>
                        ))}
                        {items.length > 6 && (
                          <button
                            type="button"
                            className="history-card-link"
                            style={{ color: "var(--set-text-muted)", fontWeight: 500 }}
                            onClick={() => {
                              setHistoryQuery(host);
                              setHistoryViewMode("timeline");
                            }}
                          >
                            <span>View all {items.length} visits on {host}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            );
          })
        ) : (
          [...grouped.entries()].map(([dayLabel, entries]) => (
            <div key={dayLabel} className="history-group">
              <div className="history-group-header">
                <span>{dayLabel}</span>
                <span>{entries.length}</span>
              </div>
              <div className="history-list">
                {entries.map((item) => {
                  const parts = formatUrlParts(item.url);
                  return (
                    <div key={item.id} className="history-row" title={item.url}>
                      <button
                        className="history-btn"
                        onClick={() => onNavigate(item.url)}
                      >
                        <span className="history-badge">
                          <SiteLogo pageUrl={item.url} size={16} />
                        </span>
                        <div className="history-text">
                          <span className="history-title">{item.title || parts.host}</span>
                          <div className="history-url-line">
                            <span className="history-domain">{parts.host}</span>
                            {parts.path && <span className="history-path">{parts.path}</span>}
                          </div>
                        </div>
                      </button>
                      <span className="history-time">
                        {new Date(item.visitedAt).toLocaleTimeString([], {
                          hour: "numeric",
                          minute: "2-digit",
                        })}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          ))
        )}
        {historyDataTab === "history" && hasMoreHistory && (
          <div className="vz-hist-load-more">
            <span style={{ fontSize: 12, color: "var(--set-text-muted)" }}>
              Showing {visibleHistorySlice.length} of {filteredHistory.length} visits
            </span>
            <button
              type="button"
              className="vz-btn"
              onClick={() => setHistoryDisplayLimit((prev) => prev + 250)}
            >
              Load older history
            </button>
          </div>
        )}
      </div>
    );
  }

  if (targetRoute === "bookmarks") {
    const folders = Array.from(
      new Set(bookmarks.map((b) => (b.folder || "").trim()).filter(Boolean)),
    ).sort();
    const hasUnfiled = bookmarks.some((b) => !b.folder?.trim());
    const visibleBookmarks = bookmarks.filter((b) => {
      if (selectedBookmarkFolder === "__all__") return true;
      if (selectedBookmarkFolder === "__unfiled__") return !b.folder?.trim();
      return (b.folder || "").trim() === selectedBookmarkFolder;
    });

    return (
      <div className="internal-page">
        <div className="history-toolbar">
          <h2 style={{ margin: 0 }}>Bookmarks</h2>
          <span style={{ color: "var(--text-muted)", fontSize: 12 }}>
            {visibleBookmarks.length} of {bookmarks.length} saved
          </span>
        </div>
        {bookmarks.length > 0 && (folders.length > 0 || hasUnfiled) && (
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
            <button
              className={`pill-btn ${selectedBookmarkFolder === "__all__" ? "primary" : ""}`}
              onClick={() => setSelectedBookmarkFolder("__all__")}
            >
              All ({bookmarks.length})
            </button>
            {hasUnfiled && (
              <button
                className={`pill-btn ${selectedBookmarkFolder === "__unfiled__" ? "primary" : ""}`}
                onClick={() => setSelectedBookmarkFolder("__unfiled__")}
              >
                Unfiled
              </button>
            )}
            {folders.map((folder) => (
              <button
                key={folder}
                className={`pill-btn ${selectedBookmarkFolder === folder ? "primary" : ""}`}
                onClick={() => setSelectedBookmarkFolder(folder)}
              >
                {folder}
              </button>
            ))}
          </div>
        )}
        {visibleBookmarks.length === 0 ? (
          <div className="card">
            <span style={{ color: "var(--text-muted)" }}>
              {bookmarks.length === 0
                ? "No bookmarks yet. Click the star button in the omnibox or import from Chrome/Edge in Settings."
                : "No bookmarks in this folder."}
            </span>
          </div>
        ) : (
          <div className="history-list">
            {visibleBookmarks.map((b) => {
              const parts = formatUrlParts(b.url);
              const isEditingFolder = editingFolderUrl === b.url;
              return (
                <div key={b.id} className="history-row" title={b.url}>
                  <button
                    className="history-btn"
                    onClick={() => onNavigate(b.url)}
                  >
                    <span className="history-badge">
                      <SiteLogo pageUrl={b.url} size={16} />
                    </span>
                    <div className="history-text">
                      <span className="history-title">
                        {b.title || parts.host}
                        {b.folder ? (
                          <span className="bookmark-folder-tag">{b.folder}</span>
                        ) : null}
                      </span>
                      <div className="history-url-line">
                        <span className="history-domain">{parts.host}</span>
                        {parts.path && <span className="history-path">{parts.path}</span>}
                      </div>
                    </div>
                  </button>
                  <div style={{ display: "flex", gap: 6, alignItems: "center", flexShrink: 0 }}>
                    {isEditingFolder ? (
                      <form
                        style={{ display: "flex", gap: 4 }}
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (api) {
                            void api.invoke("bookmarks:update", {
                              url: b.url,
                              folder: folderInputVal,
                            });
                          }
                          setEditingFolderUrl(null);
                        }}
                      >
                        <input
                          className="field-input"
                          style={{ width: 120, padding: "3px 7px", fontSize: 11.5 }}
                          placeholder="Folder name..."
                          value={folderInputVal}
                          onChange={(e) => setFolderInputVal(e.target.value)}
                          autoFocus
                        />
                        <button type="submit" className="pill-btn primary">
                          Save
                        </button>
                      </form>
                    ) : (
                      <button
                        className="pill-btn"
                        onClick={() => {
                          setEditingFolderUrl(b.url);
                          setFolderInputVal(b.folder || "");
                        }}
                      >
                        {b.folder ? "Move" : "Folder"}
                      </button>
                    )}
                    <button
                      className={`pill-btn ${b.pinnedToSpeedDial ? "primary" : ""}`}
                      title="Pin to New Tab Speed Dial"
                      onClick={() =>
                        api &&
                        void api.invoke("bookmarks:update", {
                          url: b.url,
                          pinnedToSpeedDial: !b.pinnedToSpeedDial,
                        })
                      }
                    >
                      <IconStar size={11} filled={b.pinnedToSpeedDial} />
                      <span>{b.pinnedToSpeedDial ? "Speed Dial" : "Pin"}</span>
                    </button>
                    <button
                      className="pill-btn"
                      onClick={() => onRemoveBookmark(b.url)}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  if (targetRoute === "downloads") {
    const formatBytesPerSec = (bps?: number) => {
      if (!bps || bps <= 0) return "";
      if (bps < 1024) return `${bps} B/s`;
      if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
      return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
    };
    const formatEta = (sec?: number) => {
      if (!sec || sec <= 0) return "";
      if (sec < 60) return `${sec}s left`;
      return `${Math.floor(sec / 60)}m ${sec % 60}s left`;
    };
    const getFileTypeBadge = (filename: string): { ext: string; tone: string } => {
      const idx = filename.lastIndexOf(".");
      const raw = idx > 0 ? filename.slice(idx + 1).toLowerCase().slice(0, 5) : "file";
      if (["zip", "rar", "7z", "tar", "gz"].includes(raw)) return { ext: raw.toUpperCase(), tone: "archive" };
      if (["pdf", "doc", "docx", "txt", "md", "csv", "xls", "xlsx", "ppt", "pptx"].includes(raw)) return { ext: raw.toUpperCase(), tone: "doc" };
      if (["png", "jpg", "jpeg", "webp", "gif", "svg", "bmp", "ico"].includes(raw)) return { ext: raw.toUpperCase(), tone: "media" };
      if (["mp4", "mkv", "webm", "mov", "mp3", "wav", "flac", "ogg"].includes(raw)) return { ext: raw.toUpperCase(), tone: "media" };
      if (["exe", "msi", "dmg", "pkg", "deb", "appimage", "apk"].includes(raw)) return { ext: raw.toUpperCase(), tone: "app" };
      if (["js", "ts", "tsx", "json", "py", "html", "css", "sh", "ps1"].includes(raw)) return { ext: raw.toUpperCase(), tone: "code" };
      return { ext: raw.toUpperCase() || "FILE", tone: "default" };
    };

    const dlQuery = downloadSearch.trim().toLowerCase();
    const filteredDownloads = dlQuery
      ? downloads.filter((d) => {
          const host = formatUrlParts(d.url || "").host.toLowerCase();
          return (
            d.filename.toLowerCase().includes(dlQuery) ||
            host.includes(dlQuery) ||
            (d.url || "").toLowerCase().includes(dlQuery)
          );
        })
      : downloads;

    const groupedDownloads = new Map<string, DownloadRecord[]>();
    for (const item of filteredDownloads) {
      const label = getDayGroupLabel(item.startedAt || Date.now());
      const bucket = groupedDownloads.get(label) ?? [];
      bucket.push(item);
      groupedDownloads.set(label, bucket);
    }

    const activeCount = downloads.filter((d) => d.state === "progressing").length;
    const completedCount = downloads.filter((d) => d.state === "completed").length;

    return (
      <div className="vz-page-shell">
        <div className="vz-dl-topbar">
          <div className="vz-dl-title-block">
            <h2>Downloads</h2>
            <span className="vz-dl-sub">
              {downloads.length} {downloads.length === 1 ? "file" : "files"}
              {activeCount > 0 ? ` • ${activeCount} in progress` : ""}
            </span>
          </div>
          <div className="vz-dl-toolbar">
            <div className="vz-search-field">
              <IconSearch size={14} />
              <input
                type="text"
                value={downloadSearch}
                onChange={(e) => setDownloadSearch(e.target.value)}
                placeholder="Search downloads by file name or site..."
                aria-label="Search downloads"
              />
              {downloadSearch && (
                <button
                  type="button"
                  className="vz-search-clear"
                  onClick={() => setDownloadSearch("")}
                  title="Clear search"
                >
                  ×
                </button>
              )}
            </div>
            <button
              type="button"
              className="vz-btn"
              disabled={completedCount === 0 && downloads.every((d) => d.state === "progressing")}
              onClick={onClearDownloads}
            >
              Clear all
            </button>
          </div>
        </div>

        {filteredDownloads.length === 0 ? (
          <div className="vz-empty-card">
            <IconDownload size={28} />
            <strong>{downloads.length === 0 ? "No downloads yet" : "No matching downloads"}</strong>
            <span>
              {downloads.length === 0
                ? "Files you download in Vizzard will appear here, grouped by date."
                : "Try searching with a different file name or website domain."}
            </span>
          </div>
        ) : (
          <div className="vz-dl-groups">
            {[...groupedDownloads.entries()].map(([dayLabel, items]) => (
              <section key={dayLabel} className="vz-dl-group">
                <div className="vz-dl-group-hdr">
                  <span>{dayLabel}</span>
                  <span>
                    {items.length} {items.length === 1 ? "item" : "items"}
                  </span>
                </div>
                <div className="vz-dl-card-list">
                  {items.map((d) => {
                    const pct =
                      d.totalBytes > 0
                        ? Math.min(100, Math.round((d.receivedBytes / d.totalBytes) * 100))
                        : 0;
                    const spd = formatBytesPerSec(d.speedBytesPerSec);
                    const eta = formatEta(d.etaSeconds);
                    const badge = getFileTypeBadge(d.filename);
                    const sourceParts = formatUrlParts(d.url || "");
                    const isCancelledOrFailed = d.state === "cancelled" || d.state === "interrupted";
                    const canOpen = Boolean(d.savePath && d.state === "completed" && onOpenDownloadFile);
                    const timeStr = d.startedAt
                      ? new Date(d.startedAt).toLocaleTimeString([], {
                          hour: "numeric",
                          minute: "2-digit",
                        })
                      : "";

                    return (
                      <div
                        key={d.id}
                        className={`vz-dl-row ${isCancelledOrFailed ? "muted" : ""}`}
                      >
                        <div className={`vz-dl-file-badge tone-${badge.tone}`}>
                          <span>{badge.ext}</span>
                        </div>
                        <div className="vz-dl-main">
                          <div className="vz-dl-name-row">
                            {canOpen ? (
                              <button
                                type="button"
                                className="vz-dl-filename-btn"
                                onClick={() => onOpenDownloadFile?.(d.savePath)}
                                title={d.savePath}
                              >
                                {d.filename}
                              </button>
                            ) : (
                              <span
                                className={`vz-dl-filename ${isCancelledOrFailed ? "cancelled" : ""}`}
                                title={d.savePath || d.filename}
                              >
                                {d.filename}
                              </span>
                            )}
                            {timeStr && <span className="vz-dl-time">{timeStr}</span>}
                          </div>

                          <div className="vz-dl-source" title={d.url || d.savePath}>
                            {sourceParts.host ? (
                              <>
                                <SiteLogo pageUrl={d.url} size={13} />
                                <span>{sourceParts.host}</span>
                                {sourceParts.path && (
                                  <span className="vz-dl-source-path">{sourceParts.path}</span>
                                )}
                              </>
                            ) : (
                              <span>{d.savePath || "Local download"}</span>
                            )}
                          </div>

                          <div className="vz-dl-meta">
                            {d.state === "progressing" ? (
                              <>
                                <span className={`vz-dl-status ${d.isPaused ? "paused" : "active"}`}>
                                  {d.isPaused ? "Paused" : `${pct}%`}
                                </span>
                                <span>
                                  {formatBytes(d.receivedBytes)}
                                  {d.totalBytes > 0 ? ` of ${formatBytes(d.totalBytes)}` : ""}
                                </span>
                                {!d.isPaused && spd && <span>{spd}</span>}
                                {!d.isPaused && eta && <span>{eta}</span>}
                              </>
                            ) : d.state === "completed" ? (
                              <>
                                <span className="vz-dl-status done">Completed</span>
                                <span>{formatBytes(d.totalBytes || d.receivedBytes)}</span>
                              </>
                            ) : (
                              <span className="vz-dl-status failed">
                                {d.state === "cancelled" ? "Cancelled" : "Interrupted"}
                              </span>
                            )}
                          </div>

                          {d.state === "progressing" && (
                            <div className="vz-dl-progress-track">
                              <div
                                className={`vz-dl-progress-fill ${d.isPaused ? "paused" : ""}`}
                                style={{ width: `${Math.max(4, pct)}%` }}
                              />
                            </div>
                          )}
                        </div>

                        <div className="vz-dl-actions">
                          {d.state === "progressing" &&
                            (d.isPaused
                              ? onResumeDownload && (
                                  <button
                                    type="button"
                                    className="vz-btn primary"
                                    onClick={() => onResumeDownload(d.id)}
                                  >
                                    Resume
                                  </button>
                                )
                              : onPauseDownload && (
                                  <button
                                    type="button"
                                    className="vz-btn"
                                    onClick={() => onPauseDownload(d.id)}
                                  >
                                    Pause
                                  </button>
                                ))}
                          {d.state === "progressing" && onCancelDownload && (
                            <button
                              type="button"
                              className="vz-btn danger"
                              onClick={() => onCancelDownload(d.id)}
                            >
                              Cancel
                            </button>
                          )}
                          {canOpen && (
                            <button
                              type="button"
                              className="vz-btn primary"
                              onClick={() => onOpenDownloadFile?.(d.savePath)}
                            >
                              Open
                            </button>
                          )}
                          {d.savePath && d.state === "completed" && (
                            <button
                              type="button"
                              className="vz-btn"
                              onClick={() => onOpenDownloadFolder(d.savePath)}
                            >
                              Show in folder
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (targetRoute === "tools") {
    return <DocumentStudio url={url} onNavigate={onNavigate} />;
  }

  if (targetRoute === "reader") {
    return <FileReaderPreviewer url={url} onNavigate={onNavigate} />;
  }

  if (targetRoute === "apps") {
    return (
      <div className="internal-page">
        <div className="row-between">
          <div>
            <h2>Standalone Web Apps</h2>
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              Launch any web app in a clean standalone window backed by its workspace container session.
            </div>
          </div>
          <span style={{ color: "var(--text-muted)", fontSize: 12 }}>
            {installedApps.length} installed
          </span>
        </div>
        <div className="card">
          <strong>Install Web App by URL</strong>
          <form
            className="row-between"
            style={{ gap: 8, flexWrap: "wrap" }}
            onSubmit={async (e) => {
              e.preventDefault();
              if (!api || !appUrlInput.trim()) return;
              await api.invoke("apps:install-url", {
                url: appUrlInput.trim(),
                name: appNameInput.trim() || undefined,
              });
              setAppUrlInput("");
              setAppNameInput("");
            }}
          >
            <input
              className="field-input"
              style={{ flex: 2, minWidth: 200 }}
              placeholder="App URL (e.g. https://linear.app or https://app.slack.com)..."
              value={appUrlInput}
              onChange={(e) => setAppUrlInput(e.target.value)}
            />
            <input
              className="field-input"
              style={{ flex: 1, minWidth: 140 }}
              placeholder="App Name (optional)"
              value={appNameInput}
              onChange={(e) => setAppNameInput(e.target.value)}
            />
            <button type="submit" className="pill-btn primary">
              Install App
            </button>
          </form>
        </div>
        <div className="card">
          {installedApps.length === 0 ? (
            <span style={{ color: "var(--text-muted)" }}>
              No standalone web apps installed yet. Open any installable site and click the Install icon in the address bar, right-click a tab, or add a URL above.
            </span>
          ) : (
            installedApps.map((appItem) => {
              const ws = workspaces.find((w) => w.id === appItem.workspaceId);
              return (
                <div key={appItem.id} className="row-between" style={{ padding: "6px 0" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                    <SiteLogo faviconUrl={appItem.iconUrl} pageUrl={appItem.startUrl} size={20} />
                    <div style={{ minWidth: 0 }}>
                      <strong>{appItem.name}</strong>{" "}
                      {ws && (
                        <span className="bookmark-folder-tag">{ws.name}</span>
                      )}
                      <div style={{ color: "var(--text-muted)", fontSize: 11.5 }}>
                        {appItem.startUrl}
                      </div>
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                    {api && (
                      <button
                        className="pill-btn primary"
                        onClick={() => void api.invoke("apps:launch", { appId: appItem.id })}
                      >
                        Launch Window
                      </button>
                    )}
                    <button
                      className="pill-btn"
                      onClick={() => onNavigate(appItem.startUrl)}
                    >
                      Open in Tab
                    </button>
                    {api && (
                      <button
                        className="pill-btn danger"
                        onClick={() => void api.invoke("apps:remove", { appId: appItem.id })}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    );
  }

  if (targetRoute === "extensions") {
    return (
      <div className="internal-page">
        <div className="row-between" style={{ flexWrap: "wrap", gap: 10 }}>
          <div>
            <h2>Extensions &amp; Shield Handoff</h2>
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              Install Chromium MV3 extensions from Chrome Web Store, .crx packages, or unpacked folders.
            </div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              className="pill-btn"
              onClick={() => onNavigate("https://chromewebstore.google.com")}
            >
              Chrome Web Store ↗
            </button>
            <button
              className="pill-btn"
              onClick={async () => {
                if (!api) return;
                const res = (await api.invoke("extensions:install-crx", {})) as {
                  loaded?: boolean;
                  name?: string;
                  error?: string;
                };
                if (res?.loaded) setExtInstallMsg(`Installed ${res.name ?? "extension"}.`);
                else if (res?.error) setExtInstallMsg(res.error);
              }}
            >
              Install .crx / .zip
            </button>
            <button className="pill-btn primary" onClick={onLoadExtension}>
              Load Unpacked
            </button>
          </div>
        </div>
        <div className="card">
          <strong>Install from Chrome Web Store</strong>
          <form
            className="row-between"
            style={{ gap: 8 }}
            onSubmit={async (e) => {
              e.preventDefault();
              if (!api || !webStoreInput.trim()) return;
              setExtInstallMsg("Downloading and unpacking extension...");
              const res = (await api.invoke("extensions:install-webstore", {
                urlOrId: webStoreInput.trim(),
              })) as { loaded?: boolean; name?: string; error?: string };
              if (res?.loaded) {
                setExtInstallMsg(`Installed "${res.name ?? "extension"}" cleanly.`);
                setWebStoreInput("");
              } else {
                setExtInstallMsg(res?.error || "Could not install extension.");
              }
            }}
          >
            <input
              className="field-input"
              placeholder="Paste Chrome Web Store URL or 32-char extension ID..."
              value={webStoreInput}
              onChange={(e) => setWebStoreInput(e.target.value)}
            />
            <button type="submit" className="pill-btn primary">
              Install
            </button>
          </form>
          {extInstallMsg && (
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>{extInstallMsg}</div>
          )}
        </div>
        {adblock.exceptedSites.length > 0 && (
          <div className="card">
            <strong>Shield Site Exceptions ({adblock.exceptedSites.length})</strong>
            {adblock.exceptedSites.map((site) => (
              <div key={site} className="row-between">
                <span>{site}</span>
                <button
                  className="pill-btn"
                  onClick={() => onToggleAdblockSite(`https://${site}`, true)}
                >
                  Re-enable Shield
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="card">
          {extensions.length === 0 ? (
            <span style={{ color: "var(--text-muted)" }}>
              No extensions installed yet.
            </span>
          ) : (
            extensions.map((ext) => (
              <div key={ext.id} className="row-between" style={{ padding: "6px 0" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                  {ext.iconDataUrl && (
                    <img
                      src={ext.iconDataUrl}
                      alt=""
                      style={{ width: 22, height: 22, borderRadius: 4, flexShrink: 0 }}
                    />
                  )}
                  <div style={{ minWidth: 0 }}>
                    <strong>{ext.name}</strong>{" "}
                    <span style={{ color: "var(--text-muted)", fontSize: 11 }}>
                      v{ext.version} ({ext.id})
                    </span>
                    {ext.description && (
                      <div style={{ color: "var(--text-secondary)", fontSize: 11.5 }}>
                        {ext.description}
                      </div>
                    )}
                    {ext.isAdblocker && (
                      <div style={{ color: "var(--warn)", fontSize: 11 }}>
                        External adblocker detected — Vizzard Shield can handle blocking natively.
                      </div>
                    )}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                  {api && (
                    <button
                      className={`pill-btn ${ext.pinned ? "primary" : ""}`}
                      onClick={() =>
                        void api.invoke("extensions:toggle-pin", { extensionId: ext.id })
                      }
                    >
                      {ext.pinned ? "Pinned" : "Pin to Toolbar"}
                    </button>
                  )}
                  {api && ext.popupPath && (
                    <button
                      className="pill-btn"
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
                      Open Popup
                    </button>
                  )}
                  <button className="pill-btn danger" onClick={() => onRemoveExtension(ext.id)}>
                    Remove
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    );
  }

  if (targetRoute === "passwords") {
    const weakCount = vaultEntries.filter((e) => e.health === "weak").length;
    const reusedCount = vaultEntries.filter((e) => e.health === "reused").length;
    const oldCount = vaultEntries.filter((e) => e.health === "old").length;
    const totpCount = vaultEntries.filter((e) => e.hasTotp).length;
    const remainingWindowSec = 30 - (totpEpochSec % 30);

    const filteredVault = vaultEntries.filter((e) => {
      if (vaultHealthFilter === "weak" && e.health !== "weak") return false;
      if (vaultHealthFilter === "reused" && e.health !== "reused") return false;
      if (vaultHealthFilter === "old" && e.health !== "old") return false;
      if (vaultHealthFilter === "2fa" && !e.hasTotp) return false;
      const q = vaultQuery.trim().toLowerCase();
      if (!q) return true;
      return e.origin.toLowerCase().includes(q) || e.username.toLowerCase().includes(q);
    });
    return (
      <div className="internal-page">
        <div className="row-between">
          <div>
            <h2>Workspace Password &amp; 2FA Vault</h2>
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              {vaultEncryptionAvailable
                ? "Encrypted locally using your OS keychain (safeStorage). Scoped per workspace."
                : "OS encryption is unavailable. New passwords and 2FA secrets cannot be saved; older entries may still use the previous unencrypted format."}
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <button
              className="pill-btn"
              onClick={async () => {
                if (!api) return;
                const res = (await api.invoke("vault:generate-password", {})) as {
                  password?: string;
                };
                if (res?.password) {
                  setGeneratedPassword(res.password);
                  await navigator.clipboard.writeText(res.password).catch(() => {});
                }
              }}
            >
              Generate Strong Password
            </button>
            <button
              className={`pill-btn ${backupMode === "export" ? "primary" : ""}`}
              onClick={() => {
                setBackupMode((cur) => (cur === "export" ? null : "export"));
                setVaultStatusMsg("");
              }}
            >
              Export Backup
            </button>
            <button
              className={`pill-btn ${backupMode === "import" ? "primary" : ""}`}
              onClick={() => {
                setBackupMode((cur) => (cur === "import" ? null : "import"));
                setVaultStatusMsg("");
              }}
            >
              Restore Backup
            </button>
            <span className="pill-btn">{vaultEntries.length} saved</span>
          </div>
        </div>

        {backupMode && (
          <div className="card" style={{ gap: 8 }}>
            <div className="row-between">
              <strong style={{ fontSize: 13 }}>
                {backupMode === "export"
                  ? "Export AES-256 Encrypted Vault Backup"
                  : "Restore Encrypted Vault Backup"}
              </strong>
              <button className="pill-btn" onClick={() => setBackupMode(null)}>
                Cancel
              </button>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <input
                type="password"
                className="field-input"
                value={backupPassphrase}
                onChange={(e) => setBackupPassphrase(e.target.value)}
                placeholder="Enter backup passphrase (min 4 characters)..."
              />
              <button
                className="pill-btn primary"
                disabled={backupPassphrase.length < 4}
                onClick={async () => {
                  if (!api) return;
                  if (backupMode === "export") {
                    const res = (await api.invoke("vault:export-encrypted", {
                      passphrase: backupPassphrase,
                    })) as { ok?: boolean; cancelled?: boolean; error?: string };
                    if (res?.cancelled) return;
                    if (res?.ok) {
                      setVaultStatusMsg("Encrypted vault backup saved.");
                      setBackupPassphrase("");
                      setBackupMode(null);
                    } else if (res?.error) {
                      setVaultStatusMsg(`Export failed: ${res.error}`);
                    }
                  } else {
                    const res = (await api.invoke("vault:import-encrypted", {
                      passphrase: backupPassphrase,
                    })) as {
                      ok?: boolean;
                      cancelled?: boolean;
                      added?: number;
                      updated?: number;
                      error?: string;
                    };
                    if (res?.cancelled) return;
                    if (res?.ok) {
                      setVaultStatusMsg(
                        `Restored vault: ${res.added ?? 0} added, ${res.updated ?? 0} updated.`,
                      );
                      setBackupPassphrase("");
                      setBackupMode(null);
                    } else if (res?.error) {
                      setVaultStatusMsg(`Restore failed: ${res.error}`);
                    }
                  }
                }}
              >
                {backupMode === "export" ? "Save Backup..." : "Choose Backup File..."}
              </button>
            </div>
          </div>
        )}

        {vaultStatusMsg && (
          <div className="card" style={{ padding: "8px 12px", fontSize: 12, color: "var(--accent)" }}>
            {vaultStatusMsg}
          </div>
        )}

        {generatedPassword && (
          <div className="card" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: "10px 14px" }}>
            <span style={{ fontSize: 12 }}>
              Generated &amp; copied: <code style={{ fontFamily: "ui-monospace, Consolas, monospace" }}>{generatedPassword}</code>
            </span>
            <button className="pill-btn" onClick={() => setGeneratedPassword("")}>
              Dismiss
            </button>
          </div>
        )}

        {vaultEntries.length > 0 && (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <button
              className={`pill-btn ${vaultHealthFilter === "all" ? "primary" : ""}`}
              onClick={() => setVaultHealthFilter("all")}
            >
              All ({vaultEntries.length})
            </button>
            <button
              className={`pill-btn ${vaultHealthFilter === "2fa" ? "primary" : ""}`}
              onClick={() => setVaultHealthFilter("2fa")}
            >
              2FA Enabled ({totpCount})
            </button>
            <button
              className={`pill-btn ${vaultHealthFilter === "weak" ? "primary" : ""}`}
              style={weakCount > 0 ? { color: "var(--danger)" } : undefined}
              onClick={() => setVaultHealthFilter("weak")}
            >
              Weak ({weakCount})
            </button>
            <button
              className={`pill-btn ${vaultHealthFilter === "reused" ? "primary" : ""}`}
              style={reusedCount > 0 ? { color: "var(--warn)" } : undefined}
              onClick={() => setVaultHealthFilter("reused")}
            >
              Reused ({reusedCount})
            </button>
            <button
              className={`pill-btn ${vaultHealthFilter === "old" ? "primary" : ""}`}
              onClick={() => setVaultHealthFilter("old")}
            >
              Aged ({oldCount})
            </button>
          </div>
        )}

        {vaultEntries.length > 0 && (
          <input
            className="text-input"
            value={vaultQuery}
            onChange={(e) => setVaultQuery(e.target.value)}
            placeholder="Filter saved logins by site or username..."
          />
        )}
        <div className="card">
          {filteredVault.length === 0 ? (
            <div style={{ color: "var(--text-muted)", fontSize: 13 }}>
              {vaultEntries.length === 0
                ? "No saved passwords in this workspace yet. Sign in on any website and click Save on the vault prompt."
                : "No saved logins match your filter."}
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {filteredVault.map((entry) => {
                const healthColor =
                  entry.health === "weak"
                    ? "var(--danger)"
                    : entry.health === "reused" || entry.health === "old"
                      ? "var(--warn)"
                      : "var(--ok)";
                const healthLabel =
                  entry.health === "weak"
                    ? "Weak"
                    : entry.health === "reused"
                      ? "Reused"
                      : entry.health === "old"
                        ? "Old"
                        : "Strong";
                return (
                  <div
                    key={entry.id}
                    style={{
                      padding: "10px 12px",
                      borderRadius: 10,
                      background: "rgba(255,255,255,0.03)",
                      border: "1px solid var(--border-subtle)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                    }}
                  >
                    <div className="row-between">
                      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <strong style={{ fontSize: 13 }}>{entry.origin}</strong>
                          {entry.health && (
                            <span
                              className="pill-btn"
                              title={entry.healthReasons?.join(", ") || "Strong password"}
                              style={{
                                fontSize: 10.5,
                                padding: "1px 7px",
                                color: healthColor,
                                borderColor: healthColor,
                                cursor: "default",
                              }}
                            >
                              {healthLabel}
                            </span>
                          )}
                          {entry.hasTotp && entry.totpCode && (
                            <span
                              className="pill-btn"
                              style={{
                                fontFamily: "ui-monospace, Consolas, monospace",
                                fontSize: 11.5,
                                padding: "2px 8px",
                                borderColor: "var(--accent)",
                                color: "var(--accent)",
                                cursor: "default",
                              }}
                            >
                              2FA: {entry.totpCode} ({remainingWindowSec}s)
                            </span>
                          )}
                        </div>
                        <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                          {entry.username} • Updated {new Date(entry.updatedAt).toLocaleDateString()}
                        </span>
                      </div>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        {entry.hasTotp && api && (
                          <button
                            className="pill-btn primary"
                            onClick={async () => {
                              await api.invoke("vault:copy-totp", { entryId: entry.id });
                              setCopiedTotpId(entry.id);
                              setTimeout(() => {
                                setCopiedTotpId((cur) => (cur === entry.id ? null : cur));
                              }, 2000);
                            }}
                          >
                            {copiedTotpId === entry.id ? "2FA Copied" : "Copy 2FA"}
                          </button>
                        )}
                        <button
                          className="pill-btn"
                          onClick={() => {
                            if (editingTotpId === entry.id) {
                              setEditingTotpId(null);
                              setTotpDraft("");
                            } else {
                              setEditingTotpId(entry.id);
                              setTotpDraft("");
                            }
                          }}
                        >
                          {entry.hasTotp ? "Edit 2FA" : "Add 2FA"}
                        </button>
                        {onCopyVaultPassword && (
                          <button
                            className="pill-btn"
                            onClick={() => {
                              onCopyVaultPassword(entry.id);
                              setCopiedVaultId(entry.id);
                              setTimeout(() => {
                                setCopiedVaultId((cur) => (cur === entry.id ? null : cur));
                              }, 2000);
                            }}
                          >
                            {copiedVaultId === entry.id ? "Copied! (30s)" : "Copy Password"}
                          </button>
                        )}
                        {onDeleteVaultEntry && (
                          <button
                            className="pill-btn"
                            style={{ color: "var(--danger)" }}
                            onClick={() => onDeleteVaultEntry(entry.id)}
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    </div>
                    {editingTotpId === entry.id && (
                      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                        <input
                          className="field-input"
                          value={totpDraft}
                          onChange={(e) => setTotpDraft(e.target.value)}
                          placeholder="Paste otpauth://totp/... URI or Base32 secret (leave empty to remove)"
                        />
                        <button
                          className="pill-btn primary"
                          disabled={!vaultEncryptionAvailable}
                          title={vaultEncryptionAvailable ? "Save 2FA secret using OS encryption" : "OS encryption is unavailable"}
                          onClick={async () => {
                            if (!api) return;
                            const res = (await api.invoke("vault:set-totp", {
                              entryId: entry.id,
                              totpSecretOrUri: totpDraft,
                            })) as { ok?: boolean };
                            if (res?.ok) {
                              setEditingTotpId(null);
                              setTotpDraft("");
                              setVaultStatusMsg("Updated 2FA authenticator secret.");
                            } else {
                              setVaultStatusMsg("Invalid TOTP secret or otpauth:// URI.");
                            }
                          }}
                        >
                          Save 2FA
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    );
  }

  // Default: vizzard://newtab (UX Pilot cyber-green homescreen)
  const formatRelativeAgo = (ts: number): string => {
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return "Just now";
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    return `${Math.floor(diffHr / 24)}d ago`;
  };

  const STARTER_FAVOURITES = [
    { id: "def-github", title: "GitHub", url: "https://github.com", sub: "github.com", pinned: true },
    { id: "def-youtube", title: "YouTube", url: "https://youtube.com", sub: "youtube.com", pinned: true },
    { id: "def-figma", title: "Figma", url: "https://figma.com", sub: "figma.com", pinned: true },
    { id: "def-linear", title: "Linear", url: "https://linear.app", sub: "linear.app", pinned: true },
    { id: "def-hn", title: "HN", url: "https://news.ycombinator.com", sub: "news.ycombinator.com", pinned: true },
    { id: "def-notion", title: "Notion", url: "https://notion.so", sub: "notion.so", pinned: true },
    { id: "def-spotify", title: "Spotify", url: "https://open.spotify.com", sub: "open.spotify.com", pinned: true },
    { id: "def-reddit", title: "Reddit", url: "https://reddit.com", sub: "reddit.com", pinned: true },
  ];

  const pinnedSpeedDial = bookmarks
    .filter((b) => b.pinnedToSpeedDial)
    .map((b) => ({
      id: b.id,
      title: b.title || formatUrlParts(b.url).host,
      url: b.url,
      sub: formatUrlParts(b.url).host,
      pinned: true,
    }));
  const seenDialHosts = new Set(pinnedSpeedDial.map((item) => item.sub));
  const topVisitedDial = (browseTime?.records ?? [])
    .slice()
    .sort((a, b) => b.totalMs - a.totalMs)
    .filter((r) => r.domain && !seenDialHosts.has(r.domain))
    .slice(0, Math.max(0, 8 - pinnedSpeedDial.length))
    .map((r) => ({
      id: `bt-${r.domain}`,
      title: r.domain,
      url: `https://${r.domain}`,
      sub: `${r.totalVisits} visit${r.totalVisits === 1 ? "" : "s"}`,
      pinned: false,
    }));
  const realSpeedDial = [...pinnedSpeedDial, ...topVisitedDial].slice(0, 8);
  const favouriteTiles = realSpeedDial.length > 0 ? realSpeedDial : STARTER_FAVOURITES;

  const recentVisitItems = deduplicateDisplayHistory(history).slice(0, 4);
  const fallbackRecents = [
    { id: "rec-mdn", title: "MDN Web Docs — Web Platform", url: "https://developer.mozilla.org", host: "developer.mozilla.org", ago: "Docs" },
    { id: "rec-vercel", title: "Vercel — Frontend Cloud", url: "https://vercel.com", host: "vercel.com", ago: "Cloud" },
    { id: "rec-dribbble", title: "Dribbble — UI Inspiration", url: "https://dribbble.com", host: "dribbble.com", ago: "Design" },
    { id: "rec-codepen", title: "CodePen — Frontend Sandbox", url: "https://codepen.io", host: "codepen.io", ago: "Code" },
  ];

  const shortcutLabel = api?.platform === "darwin" ? "⌘K" : "Ctrl+K";

  if (isIncognito) {
    return (
      <div className="uxp-newtab incognito-newtab">
        <div className="uxp-page incognito-page">
          <header className="uxp-header">
            <button
              type="button"
              className="uxp-shield-pill"
              title={`${adblock.blockedTotal.toLocaleString()} requests blocked • Click to toggle`}
              onClick={() => api && void api.invoke("adblock:toggle", {})}
            >
              <span className={`uxp-glow-dot ${adblock.enabled ? "active" : "paused"}`} />
              <span>{adblock.enabled ? "Adblock shield active" : "Shield paused"}</span>
            </button>

            <div className="uxp-header-actions">
              {onExitIncognito && (
                <button
                  type="button"
                  className="uxp-pill-btn active"
                  onClick={onExitIncognito}
                >
                  <span>Exit Incognito & Erase Data</span>
                </button>
              )}
            </div>
          </header>

          <main className="incognito-main">
            <div className="incognito-hero">
              <div className="incognito-emblem">
                <IconIncognito size={44} />
              </div>
              <h1>You've gone Incognito</h1>
              <p>
                Now you can browse privately, and other people using this device won't see your
                activity. Your logins, cookies, and open tabs stay active while this session runs,
                then everything is completely erased when you exit Incognito or close the last private tab.
              </p>
            </div>

            <div className="uxp-search-wrap">
              <div className="uxp-search-neon-ring">
                <form
                  className="uxp-search-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (selectedNewtabIdx >= 0 && newtabSuggestions[selectedNewtabIdx]) {
                      selectNewtabSuggestion(newtabSuggestions[selectedNewtabIdx]);
                    } else if (query.trim()) {
                      onNavigate(query.trim());
                    }
                  }}
                >
                  <span className="uxp-search-icon">
                    <IconSearch size={15} />
                  </span>
                  <input
                    value={query}
                    onFocus={() => setSearchFocused(true)}
                    onBlur={() => setTimeout(() => setSearchFocused(false), 160)}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (newtabSuggestions.length === 0) return;
                      if (e.key === "ArrowDown") {
                        e.preventDefault();
                        setSelectedNewtabIdx((i) => (i + 1) % newtabSuggestions.length);
                      } else if (e.key === "ArrowUp") {
                        e.preventDefault();
                        setSelectedNewtabIdx((i) =>
                          i <= 0 ? newtabSuggestions.length - 1 : i - 1,
                        );
                      } else if (e.key === "Escape") {
                        setSearchFocused(false);
                        setSelectedNewtabIdx(-1);
                      }
                    }}
                    placeholder={`Search ${settings.searchEngine === "google" ? "the web" : settings.searchEngine} privately or enter URL...`}
                    aria-label="Private search or URL"
                    autoFocus
                  />
                  <button
                    type="button"
                    className="uxp-kbd-btn"
                    title="Open Command Palette (Ctrl+K)"
                    onClick={() => api && void api.invoke("command-palette:open", {})}
                  >
                    {shortcutLabel}
                  </button>
                  <button type="submit" className="uxp-go-btn" aria-label="Search or Navigate">
                    <IconArrowRight size={14} />
                  </button>
                </form>
              </div>
              {newtabSuggestions.length > 0 && (
                <div className="newtab-suggest-panel uxp-suggest-panel">
                  <SuggestionList
                    items={newtabSuggestions}
                    selectedIndex={selectedNewtabIdx}
                    onSelect={selectNewtabSuggestion}
                  />
                </div>
              )}
            </div>

            <div className="incognito-columns">
              <div className="incognito-info-card">
                <h3>Vizzard won't save:</h3>
                <ul>
                  <li>Your browsing history or browse-time statistics</li>
                  <li>Cookies, cache, localStorage, IndexedDB, or service workers after closure</li>
                  <li>Passkeys, vault passwords, or autofill form entries</li>
                  <li>Closed-tab restore history or persisted session snapshots</li>
                </ul>
              </div>
              <div className="incognito-info-card">
                <h3>Your activity might still be visible to:</h3>
                <ul>
                  <li>Websites you visit and services you sign in to during this run</li>
                  <li>Your employer, school, or network administrator</li>
                  <li>Your internet service provider</li>
                  <li>Files you explicitly save to your Downloads folder remain on disk</li>
                </ul>
              </div>
            </div>
          </main>
        </div>
      </div>
    );
  }

  if (route === "chat" && chat) {
    return (
      <AgentChatStage
        chat={chat}
        requests={userRequests}
        settings={settings}
        tabs={tabs}
        activeTabId={activeTabId}
        workspaces={workspaces}
        activeWorkspaceId={activeWorkspaceId}
        onSend={(prompt, explicitTabId, attachments) =>
          onSendChat?.(prompt, explicitTabId, attachments)
        }
        onSteer={(instruction) => onSteerChat?.(instruction)}
        onStop={() => onStopChat?.()}
        onNewChat={() => onNewChat?.()}
        onUpdateSettings={onUpdateSettings}
        onNavigate={onNavigate}
        onFocusTab={(tabId, fallbackUrl) => {
          if (tabId && tabs?.some((t) => t.id === tabId)) {
            onFocusTab?.(tabId);
          } else if (fallbackUrl) {
            void window.vizzardAPI?.invoke("tabs:create", {
              url: fallbackUrl,
              workspaceId: activeWorkspaceId,
              focus: true,
            });
          }
        }}
        onAnswerRequest={(requestId, answer) =>
          onAnswerRequest ? onAnswerRequest(requestId, answer) : Promise.resolve()
        }
      />
    );
  }

  return (
    <div className="uxp-newtab">
      <div className="uxp-scene" aria-hidden="true" />
      <div className="uxp-grain" aria-hidden="true" />
      <div className="uxp-scanlines" aria-hidden="true" />

      <div className="uxp-page">
        <header className="uxp-header">
          <button
            type="button"
            className="uxp-shield-pill"
            title={`${adblock.blockedTotal.toLocaleString()} requests blocked • Click to toggle`}
            onClick={() => api && void api.invoke("adblock:toggle", {})}
          >
            <span className={`uxp-glow-dot ${adblock.enabled ? "active" : "paused"}`} />
            <span>{adblock.enabled ? "Shield active" : "Shield paused"}</span>
          </button>

          <div className="uxp-header-actions">
            <button
              type="button"
              className={`uxp-pill-btn ${newtabPanel === "pin" ? "active" : ""}`}
              onClick={() => setNewtabPanel((p) => (p === "pin" ? null : "pin"))}
            >
              <IconPlus size={11} />
              <span>Pin site</span>
            </button>
            <button
              type="button"
              aria-label="Customize New Tab & Quick Pages"
              title="Quick Navigation & Customize"
              className={`uxp-icon-btn ${newtabPanel === "customize" ? "active" : ""}`}
              onClick={() => setNewtabPanel((p) => (p === "customize" ? null : "customize"))}
            >
              <IconSliders size={13} />
            </button>
          </div>
        </header>

        {newtabPanel === "pin" && (
          <form
            className="uxp-inline-panel"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!api || !pinUrlInput.trim()) return;
              const raw = pinUrlInput.trim();
              const normalized = raw.includes("://") ? raw : `https://${raw}`;
              let defaultTitle = raw;
              try {
                defaultTitle = new URL(normalized).hostname.replace(/^www\./, "");
              } catch {
                // Keep raw fallback
              }
              const title = pinTitleInput.trim() || defaultTitle;
              const existing = bookmarks.some((b) => b.url === normalized);
              if (!existing) {
                await api.invoke("bookmarks:toggle", { url: normalized, title });
              }
              await api.invoke("bookmarks:update", {
                url: normalized,
                title,
                pinnedToSpeedDial: true,
              });
              setPinUrlInput("");
              setPinTitleInput("");
              setNewtabPanel(null);
            }}
          >
            <input
              className="uxp-panel-input"
              placeholder="Site URL (e.g. github.com)..."
              value={pinUrlInput}
              onChange={(e) => setPinUrlInput(e.target.value)}
              autoFocus
            />
            <input
              className="uxp-panel-input"
              style={{ maxWidth: 180 }}
              placeholder="Label (optional)"
              value={pinTitleInput}
              onChange={(e) => setPinTitleInput(e.target.value)}
            />
            <button type="submit" className="uxp-panel-btn primary">
              Pin to Favourites
            </button>
            <button
              type="button"
              className="uxp-panel-btn"
              onClick={() => setNewtabPanel(null)}
            >
              Cancel
            </button>
          </form>
        )}

        {newtabPanel === "customize" && (
          <div className="uxp-inline-panel" style={{ flexDirection: "column", alignItems: "stretch", gap: 10 }}>
            <div className="uxp-widget-toggles">
              <label>
                <input
                  type="checkbox"
                  checked={newtabWidgets.pulse}
                  onChange={() => toggleNewtabWidget("pulse")}
                />
                <span>Privacy &amp; Tunnel Pulse</span>
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={newtabWidgets.jumpBackIn}
                  onChange={() => toggleNewtabWidget("jumpBackIn")}
                />
                <span>Jump Back In</span>
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={newtabWidgets.favourites}
                  onChange={() => toggleNewtabWidget("favourites")}
                />
                <span>Favourites</span>
              </label>
            </div>
            <div className="uxp-quick-nav">
              <button className="uxp-panel-btn" onClick={() => onNavigate("vizzard://bookmarks")}>
                Bookmarks
              </button>
              <button className="uxp-panel-btn" onClick={() => onNavigate("vizzard://history")}>
                History &amp; Data Usage
              </button>
              <button className="uxp-panel-btn" onClick={() => onNavigate("vizzard://browsetime")}>
                Browse Time
              </button>
              <button className="uxp-panel-btn" onClick={() => onNavigate("vizzard://downloads")}>
                Downloads
              </button>
              <button className="uxp-panel-btn" onClick={() => onNavigate("vizzard://apps")}>
                Apps
              </button>
              <button className="uxp-panel-btn" onClick={() => onNavigate("vizzard://extensions")}>
                Extensions
              </button>
              <button className="uxp-panel-btn" onClick={() => onNavigate("vizzard://passwords")}>
                Passwords
              </button>
              <button className="uxp-panel-btn primary" onClick={() => onNavigate("vizzard://settings")}>
                Settings
              </button>
            </div>
          </div>
        )}

        <main className="uxp-main">
          {(() => {
            const activeAccentMeta = ACCENTS.find((a) => a.id === settings.accentPreset) ?? ACCENTS[2]!;
            const resolvedPrimaryHex =
              typeof settings.customAccentHex === "string" &&
              /^#[0-9a-fA-F]{6}$/.test(settings.customAccentHex)
                ? settings.customAccentHex.toLowerCase()
                : activeAccentMeta.hex;
            const resolvedSecondaryHex = (() => {
              if (!settings.customAccentHex || !/^#[0-9a-fA-F]{6}$/.test(settings.customAccentHex)) {
                return activeAccentMeta.secondaryHex;
              }
              const r = parseInt(resolvedPrimaryHex.slice(1, 3), 16);
              const g = parseInt(resolvedPrimaryHex.slice(3, 5), 16);
              const b = parseInt(resolvedPrimaryHex.slice(5, 7), 16);
              const mix = (v: number) => Math.min(255, Math.round(v + (255 - v) * 0.28)).toString(16).padStart(2, "0");
              return `#${mix(r)}${mix(g)}${mix(b)}`;
            })();
            return (
              <div ref={heroLockupRef} className="uxp-hero-lockup">
                <ParticleWordmark
                  src={vizzardWordmark}
                  alt="Vizzard"
                  accentHex={resolvedPrimaryHex}
                  secondaryHex={resolvedSecondaryHex}
                  theme={settings.theme}
                  wrapTargetRef={searchWrapRef}
                />

                <div
                  ref={searchWrapRef}
                  className="uxp-search-wrap"
                  onPointerMove={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    e.currentTarget.style.setProperty("--mx", `${Math.round(e.clientX - r.left)}px`);
                    e.currentTarget.style.setProperty("--my", `${Math.round(e.clientY - r.top)}px`);
                  }}
                >
            <div className="uxp-search-neon-ring">
              <div className="uxp-search-cursor-glow" aria-hidden="true" />
              <form
                className="uxp-search-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (selectedNewtabIdx >= 0 && newtabSuggestions[selectedNewtabIdx]) {
                    selectNewtabSuggestion(newtabSuggestions[selectedNewtabIdx]);
                  } else if (query.trim()) {
                    onNavigate(query.trim());
                  }
                }}
              >
                <span className="uxp-search-icon">
                  <IconSearch size={15} />
                </span>
                <div className="uxp-input-stage">
                  <AnimatedTypewriterPlaceholder active={query.length === 0} />
                  <input
                    className={query.length === 0 ? "is-empty-placeholder" : ""}
                    value={query}
                    onFocus={() => setSearchFocused(true)}
                    onBlur={() => setTimeout(() => setSearchFocused(false), 160)}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (newtabSuggestions.length === 0) return;
                      if (e.key === "ArrowDown") {
                        e.preventDefault();
                        setSelectedNewtabIdx((i) => (i + 1) % newtabSuggestions.length);
                      } else if (e.key === "ArrowUp") {
                        e.preventDefault();
                        setSelectedNewtabIdx((i) =>
                          i <= 0 ? newtabSuggestions.length - 1 : i - 1,
                        );
                      } else if (e.key === "Escape") {
                        setSearchFocused(false);
                        setSelectedNewtabIdx(-1);
                      }
                    }}
                    placeholder=""
                    aria-label="Search the web or enter URL"
                    autoFocus
                  />
                </div>
                <button
                  type="button"
                  className="uxp-kbd-btn"
                  title="Open Command Palette (Ctrl+K)"
                  onClick={() => api && void api.invoke("command-palette:open", {})}
                >
                  {shortcutLabel}
                </button>
                <button type="submit" className="uxp-go-btn" aria-label="Search or Navigate">
                  <IconArrowRight size={14} />
                </button>
              </form>
            </div>
            {newtabSuggestions.length > 0 && (
              <div className="newtab-suggest-panel uxp-suggest-panel">
                <SuggestionList
                  items={newtabSuggestions}
                  selectedIndex={selectedNewtabIdx}
                  onSelect={selectNewtabSuggestion}
                />
              </div>
            )}
          </div>
              </div>
            );
          })()}

          {newtabWidgets.pulse && (
            <section className="uxp-pulse-strip" aria-label="Privacy and connection summary">
              <button
                type="button"
                className="uxp-pulse-card"
                onClick={() => onOpenDrawer?.("shield")}
                title="Open Vizzard Shield"
              >
                <span className="uxp-pulse-kicker">
                  <span className={`uxp-pulse-dot ${adblock.enabled ? "live" : ""}`} />
                  Trackers Blocked
                </span>
                <strong>{adblock.blockedTotal.toLocaleString()}</strong>
                <span className="uxp-pulse-sub">
                  {adblock.enabled ? "Vizzard Shield active" : "Shield paused"}
                </span>
              </button>
              <button
                type="button"
                className="uxp-pulse-card"
                onClick={() => onNavigate("vizzard://browsetime")}
                title="Open Browse Time & Stats"
              >
                <span className="uxp-pulse-kicker">Est. Bandwidth Saved</span>
                <strong>{formatBytes(adblock.blockedTotal * 32 * 1024)}</strong>
                <span className="uxp-pulse-sub">~32 KB avg per blocked tracker</span>
              </button>
              <button
                type="button"
                className="uxp-pulse-card"
                onClick={() => onOpenDrawer?.("vpn")}
                title="Open Privacy VPN"
              >
                <span className="uxp-pulse-kicker">
                  <span
                    className={`uxp-pulse-dot ${
                      vpnStatus?.phase === "connected" ? "live" : vpnStatus?.phase === "kill-switch-blocked" ? "warn" : ""
                    }`}
                  />
                  Tunnel Pulse
                </span>
                <strong>
                  {vpnStatus?.phase === "connected"
                    ? vpnStatus.backend === "tor"
                      ? "Tor 3-Hop Active"
                      : vpnStatus.backend === "warp"
                        ? "Fast Shield (WARP)"
                        : "WireGuard Active"
                    : vpnStatus?.phase === "kill-switch-blocked"
                      ? "Kill Switch Armed"
                      : "Direct Connection"}
                </strong>
                <span className="uxp-pulse-sub">
                  {vpnStatus?.phase === "connected"
                    ? vpnStatus.lastLeakCheck?.exitIp || "Encrypted & isolated"
                    : "Click to enable VPN or Tor"}
                </span>
              </button>
            </section>
          )}

          {newtabWidgets.favourites && (
            <section className="uxp-section">
              <div className="uxp-section-hdr">
                <h2>
                  <span className="uxp-section-icon">
                    <IconStar size={13} />
                  </span>
                  {realSpeedDial.length > 0 ? "Favourites" : "Suggested Sites"}
                </h2>
                <span className="uxp-mono-meta">
                  {realSpeedDial.length > 0 ? `${realSpeedDial.length} saved` : "Suggested"}
                </span>
              </div>
              <div className="uxp-fav-grid">
                {favouriteTiles.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="uxp-fav-card"
                    title={item.url}
                    onClick={() => onNavigate(item.url)}
                  >
                    <span className="uxp-fav-icon">
                      <SiteLogo pageUrl={item.url} size={20} />
                    </span>
                    <span className="uxp-fav-title">{item.title}</span>
                  </button>
                ))}
              </div>
            </section>
          )}

          <OnboardingChecklistCard
            onNavigate={onNavigate}
            onRunPrompt={(prompt) => onSendChat?.(prompt)}
          />

          {newtabWidgets.jumpBackIn && (
            <section className="uxp-section">
              <div className="uxp-section-hdr">
                <h2>
                  <span className="uxp-section-icon">
                    <IconClock size={13} />
                  </span>
                  Jump Back In
                </h2>
                <button
                  type="button"
                  className="uxp-mono-link"
                  onClick={() => onNavigate("vizzard://history")}
                >
                  {recentVisitItems.length > 0 ? "Recent History" : "Suggested"}
                </button>
              </div>
              <div className="uxp-recent-grid">
                {recentVisitItems.length > 0
                  ? recentVisitItems.map((item) => {
                      const parts = formatUrlParts(item.url);
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className="uxp-recent-card"
                          title={item.url}
                          onClick={() => onNavigate(item.url)}
                        >
                          <span className="uxp-recent-icon">
                            <SiteLogo pageUrl={item.url} size={16} />
                          </span>
                          <span className="uxp-recent-main">
                            <span className="uxp-recent-title">{item.title || parts.host}</span>
                            <span className="uxp-recent-host">{parts.host}</span>
                          </span>
                          <span className="uxp-recent-time">{formatRelativeAgo(item.visitedAt)}</span>
                        </button>
                      );
                    })
                  : fallbackRecents.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className="uxp-recent-card"
                        title={item.url}
                        onClick={() => onNavigate(item.url)}
                      >
                        <span className="uxp-recent-icon">
                          <SiteLogo pageUrl={item.url} size={16} />
                        </span>
                        <span className="uxp-recent-main">
                          <span className="uxp-recent-title">{item.title}</span>
                          <span className="uxp-recent-host">{item.host}</span>
                        </span>
                        <span className="uxp-recent-time">{item.ago}</span>
                      </button>
                    ))}
              </div>
            </section>
          )}
        </main>

        <footer className="uxp-footer">
          <span>
            {updateState?.currentVersion ? `vizzard v${updateState.currentVersion}` : "vizzard v1.5.8"}
          </span>
          <button
            type="button"
            className="uxp-footer-hint"
            onClick={() => api && void api.invoke("command-palette:open", {})}
          >
            Press <span>{shortcutLabel}</span> for command palette
          </button>
        </footer>
      </div>
    </div>
  );
  };

  if (isHubRoute) {
    const navGroups: Array<{
      group: string;
      items: Array<{
        id: HubSectionId;
        label: string;
        keywords: string;
        icon: React.ReactNode;
      }>;
    }> = [
      {
        group: "Personal",
        items: [
          {
            id: "profile",
            label: "Profile & Google Sign-In",
            keywords: "account google login quick sign-in email gmail",
            icon: <IconUser size={15} />,
          },
          {
            id: "passwords",
            label: "Password Vault",
            keywords: "passwords credentials totp 2fa autofill backup",
            icon: <IconKey size={15} />,
          },
        ],
      },
      {
        group: "Intelligence",
        items: [
          {
            id: "ai",
            label: "AI Engine & CLI",
            keywords: "openai anthropic gemini ollama groq antigravity claude codex model effort api cli",
            icon: <IconBot size={15} />,
          },
          {
            id: "memory",
            label: "Owner Memory",
            keywords: "memory facts preferences recall fts5 reflect curator markdown",
            icon: <IconFileText size={15} />,
          },
          {
            id: "routines",
            label: "Routines",
            keywords: "routine routines schedule daily briefing automation slash",
            icon: <IconClock size={15} />,
          },
          {
            id: "artifacts",
            label: "Artifacts",
            keywords: "artifact artifacts files websites html docs sheets decks created",
            icon: <IconLayers size={15} />,
          },
          {
            id: "external-apps",
            label: "External Apps",
            keywords: "mcp external apps oauth linear notion hubspot gmail slack github figma connectors",
            icon: <IconPuzzle size={15} />,
          },
        ],
      },
      {
        group: "Browser",
        items: [
          {
            id: "appearance",
            label: "Appearance & Layout",
            keywords: "theme dark light accent colors top vertical tabs search engine keyboard sound",
            icon: <IconMoon size={15} />,
          },
          {
            id: "privacy",
            label: "Privacy, Shield & VPN",
            keywords: "adblock tracker shield https only vpn wireguard tor fingerprint",
            icon: <IconShield size={15} />,
          },
          {
            id: "performance",
            label: "Memory & Performance",
            keywords: "tab sleep hibernation auto pip startup memory",
            icon: <IconClock size={15} />,
          },
          {
            id: "system",
            label: "Updates & Default App",
            keywords: "updates release version default browser import",
            icon: <IconSettings size={15} />,
          },
        ],
      },
      {
        group: "Workspace & Tools",
        items: [
          {
            id: "downloads",
            label: "Downloads",
            keywords: "downloads files quarantine save folder",
            icon: <IconDownload size={15} />,
          },
          {
            id: "history",
            label: "History & Disk Data",
            keywords: "history visited sites cache storage cleanup disk",
            icon: <IconHistory size={15} />,
          },
          {
            id: "bookmarks",
            label: "Bookmarks",
            keywords: "bookmarks folders saved links",
            icon: <IconStar size={15} />,
          },
          {
            id: "browsetime",
            label: "Browse Time & Stats",
            keywords: "screen time focus analytics browsing stats",
            icon: <IconBarChart size={15} />,
          },
          {
            id: "tools",
            label: "PDF Studio",
            keywords: "pdf annotate highlight summary studio tools",
            icon: <IconSliders size={15} />,
          },
          {
            id: "reader",
            label: "File & Markdown Reader",
            keywords: "md markdown docx pptx xlsx csv sheet slides reader previewer",
            icon: <IconFileText size={15} />,
          },
          {
            id: "extensions",
            label: "Extensions",
            keywords: "chrome web store unpacked crx addons",
            icon: <IconPuzzle size={15} />,
          },
          {
            id: "apps",
            label: "Web Apps",
            keywords: "pwa standalone web applications",
            icon: <IconAppWindow size={15} />,
          },
          {
            id: "media",
            label: "Media & Focus Controls",
            keywords: "spotify youtube music windows media smtc focus mode",
            icon: <IconMusic size={15} />,
          },
        ],
      },
    ];

    const q = hubSearch.trim().toLowerCase();
    const filteredGroups = navGroups
      .map((g) => ({
        ...g,
        items: q
          ? g.items.filter(
              (item) =>
                item.label.toLowerCase().includes(q) ||
                item.keywords.toLowerCase().includes(q) ||
                g.group.toLowerCase().includes(q),
            )
          : g.items,
      }))
      .filter((g) => g.items.length > 0);

    return (
      <div className={`settings-hub-shell ${hubSidebarCollapsed ? "nav-collapsed" : ""}`}>
        <aside className="settings-hub-nav" aria-label="Settings and Features Navigation">
          <div className="settings-hub-nav-head">
            {!hubSidebarCollapsed && (
              <div className="settings-hub-title-wrap">
                <span className="settings-hub-title">Settings</span>
                {updateState?.currentVersion && (
                  <span className="settings-hub-version-tag">v{updateState.currentVersion}</span>
                )}
              </div>
            )}
            <button
              type="button"
              className="icon-btn"
              title={hubSidebarCollapsed ? "Expand Navigation" : "Collapse Navigation"}
              onClick={() => setHubSidebarCollapsed((v) => !v)}
            >
              {hubSidebarCollapsed ? <IconChevronRight size={15} /> : <IconChevronLeft size={15} />}
            </button>
          </div>

          {!hubSidebarCollapsed && (
            <div className="settings-hub-search">
              <IconSearch size={13} />
              <input
                type="text"
                value={hubSearch}
                placeholder="Search settings..."
                onChange={(e) => {
                  const val = e.target.value;
                  setHubSearch(val);
                  const trimmed = val.trim().toLowerCase();
                  if (trimmed) {
                    const first = navGroups
                      .flatMap((g) => g.items)
                      .find(
                        (item) =>
                          item.label.toLowerCase().includes(trimmed) ||
                          item.keywords.toLowerCase().includes(trimmed),
                      );
                    if (first) selectHubSection(first.id);
                  }
                }}
              />
              {hubSearch && (
                <button
                  type="button"
                  className="settings-hub-search-clear"
                  aria-label="Clear search"
                  onClick={() => setHubSearch("")}
                >
                  ×
                </button>
              )}
            </div>
          )}

          <div className="settings-hub-groups">
            {filteredGroups.map((group) => (
              <div key={group.group} className="settings-hub-group">
                {!hubSidebarCollapsed && (
                  <div className="settings-hub-group-label">{group.group}</div>
                )}
                {group.items.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    title={item.label}
                    className={`settings-hub-item ${hubSection === item.id ? "active" : ""}`}
                    onClick={() => selectHubSection(item.id)}
                  >
                    <span className="settings-hub-item-icon">{item.icon}</span>
                    {!hubSidebarCollapsed && (
                      <span className="settings-hub-item-label">{item.label}</span>
                    )}
                  </button>
                ))}
              </div>
            ))}
          </div>
        </aside>

        <main className="settings-hub-main">
          {renderMainRouteContent(hubSection)}
        </main>
      </div>
    );
  }

  return renderMainRouteContent(route);
};
