import type { BrowserHandoffInput, ChallengeDetectionResult, HandoffFramePacket } from "./browserHandoff";
import type { SearchSuggestionItem } from "./searchSuggestions";
import type { RoutineRecord } from "./routines";
import type { UserArtifactRecord } from "./artifacts";

export type {
  BrowserHandoffInput,
  ChallengeDetectionResult,
  HandoffFramePacket,
  RoutineRecord,
  UserArtifactRecord,
};

export type PageControl =
  | { kind: "available" }
  | { kind: "agent"; agentId: string }
  | { kind: "paused"; agentId: string }
  | { kind: "user"; agentId: string; requestId: string }
  | { kind: "sign-in"; agentId: string; requestId: string };

export interface TabDrive {
  driver: string; // Root chat session ID owning the tab
  control: Exclude<PageControl, { kind: "available" }>;
}

export type EffectiveControlMode = "agent" | "takeover" | "human";

export type DriveEvent =
  | { kind: "grant"; driver: string; agentId: string; member?: string }
  | { kind: "pause" }
  | { kind: "take-over"; requestId: string }
  | { kind: "hand-back"; requestId?: string }
  | { kind: "begin-sign-in"; requestId: string }
  | { kind: "take-over-sign-in"; requestId: string }
  | { kind: "finish-sign-in"; requestId: string };

export type DriveRefusal =
  | { kind: "held"; by: string }
  | { kind: "protected" }
  | { kind: "unknown-driver" }
  | { kind: "not-allowed" };

export type NextDriveResult =
  | { ok: true; drive: TabDrive }
  | { ok: false; refusal: DriveRefusal };

export type PageMarker = { agentId: string; paused?: true } | null;

export type InternalPageKind =
  | "newtab"
  | "settings"
  | "history"
  | "bookmarks"
  | "downloads"
  | "extensions"
  | "browsetime"
  | "passwords";

export interface WorkspaceFavorite {
  id: string;
  url: string;
  title: string;
  faviconUrl?: string;
  pinnedTabId?: string;
}

export interface VaultEntryView {
  id: string;
  workspaceId: string;
  origin: string;
  username: string;
  updatedAt: number;
  hasTotp?: boolean;
  totpCode?: string;
  totpRemainingSec?: number;
  health?: "strong" | "weak" | "reused" | "old";
  healthReasons?: string[];
}

export interface PendingVaultSavePrompt {
  id: string;
  workspaceId: string;
  origin: string;
  username: string;
  password: string;
  tabId?: string;
}

export interface PeekState {
  isOpen: boolean;
  url: string;
  title: string;
  isLoading: boolean;
  sourceTabId: string | null;
}

export const INCOGNITO_WORKSPACE_ID = "__incognito__";

export function isIncognitoWorkspace(workspaceId?: string | null): boolean {
  return workspaceId === INCOGNITO_WORKSPACE_ID;
}

export interface Workspace {
  id: string;
  name: string;
  accentHex: string;
  isolatedSession?: boolean;
  setupCompleted?: boolean;
  sessionMode?: "isolated" | "synced";
  syncedFromWorkspaceId?: string;
  isIncognito?: boolean;
}

export interface PersistedTabRecord {
  url: string;
  title: string;
  faviconUrl?: string;
  workspaceId: string;
  isPinned?: boolean;
}

export interface PersistedTabGroupRecord {
  tabIndices: number[];
  layout: GroupLayoutPreset;
  ratios: GroupRatios;
  isActive?: boolean;
  workspaceId: string;
}

export interface SavedSessionCollection {
  id: string;
  workspaceId: string;
  name: string;
  createdAt: number;
  tabs: Array<{ url: string; title: string; faviconUrl?: string }>;
  groups?: Array<{
    tabIndices: number[];
    layout: GroupLayoutPreset;
    ratios: GroupRatios;
  }>;
}

export interface RecentClosedTab {
  url: string;
  title: string;
  workspaceId: string;
}

export interface TabCleanupResult {
  duplicatesClosed: number;
  staleArchived: number;
  domainsGrouped: number;
  savedSessionName?: string;
}

export type CursorCompanionActivity =
  | "idle"
  | "thinking"
  | "searching"
  | "reading"
  | "typing"
  | "clicking"
  | "waiting"
  | "greet"
  | "celebrate";

export interface AgentCursorState {
  x: number;
  y: number;
  label: string;
  color?: string;
  clicking?: boolean;
  visible: boolean;
  activity?: CursorCompanionActivity;
}

export const COMPANION_CURSOR_META: Record<string, { name: string; color: string }> = {
  mira: { name: "Mira", color: "#3b82f6" },
  orin: { name: "Orin", color: "#8b5cf6" },
  koda: { name: "Koda", color: "#c26b67" },
  rhea: { name: "Rhea", color: "#2f855a" },
  typist: { name: "Byte", color: "#0284c7" },
  vex: { name: "Vex", color: "#c25e4f" },
  sit: { name: "Luma", color: "#6d5bd0" },
  custom: { name: "Companion", color: "#64748b" },
};

export function resolveCompanionCursorMeta(variant?: string): { name: string; color: string } {
  return COMPANION_CURSOR_META[variant || "mira"] ?? COMPANION_CURSOR_META.mira;
}

export interface PwaCandidate {
  name: string;
  startUrl: string;
  scopeOrigin: string;
  iconUrl?: string;
  themeColor?: string;
  hasManifest: boolean;
}

export interface InstalledWebApp {
  id: string;
  name: string;
  startUrl: string;
  scopeOrigin: string;
  iconUrl?: string;
  themeColor?: string;
  workspaceId: string;
  installedAt: number;
}

export interface TabSnapshot {
  id: string;
  workspaceId: string;
  url: string;
  title: string;
  faviconUrl?: string;
  pwaCandidate?: PwaCandidate;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  isAudioMuted: boolean;
  isAudible?: boolean;
  volume?: number;
  isPinned: boolean;
  isHibernated?: boolean;
  isInPip?: boolean;
  memoryMb?: number;
  isProtectedFromSleep?: boolean;
  lastActiveAt?: number;
  pageControl: PageControl;
  effectiveMode: EffectiveControlMode;
  agentMarker: PageMarker;
  targetFps: number;
  isWaitingForCaptcha: boolean;
  zoomFactor: number;
  errorInfo: NavigationErrorInfo | null;
  agentCursor: AgentCursorState | null;
  onionLocationUrl?: string;
  httpsUpgraded?: boolean;
  topThemeColor?: string | null;
  topThemeIsDark?: boolean | null;
}

export interface NavigationErrorInfo {
  errorCode: string;
  title: string;
  description: string;
  suggestions: string[];
  failedUrl: string;
  httpsOnlyFallbackUrl?: string;
}

export interface FindInPageState {
  activeTabId: string | null;
  query: string;
  activeMatch: number;
  totalMatches: number;
  visible: boolean;
}

export interface ExtensionInfo {
  id: string;
  name: string;
  version: string;
  path: string;
  description?: string;
  iconDataUrl?: string;
  popupPath?: string;
  pinned?: boolean;
  isAdblocker: boolean;
}

export type SitePermissionKind =
  | "media"
  | "geolocation"
  | "notifications"
  | "clipboard-read"
  | "display-capture"
  | "idle-detection"
  | "midi";

export type PermissionDecision = "ask" | "allow" | "block";

export interface PendingPermissionPrompt {
  id: string;
  workspaceId: string;
  origin: string;
  permission: SitePermissionKind;
  tabId?: string;
}

export interface DetectedBrowserSource {
  id: string;
  name: string;
  bookmarkCount: number;
  path: string;
}

export interface ImportResult {
  bookmarksAdded: number;
  passwordsAdded: number;
  sourceName: string;
  cancelled?: boolean;
  error?: string;
}

export interface BookmarkRecord {
  id: string;
  url: string;
  title: string;
  folder?: string;
  pinnedToSpeedDial?: boolean;
  createdAt: number;
}

export interface HistoryRecord {
  id: string;
  url: string;
  title: string;
  visitedAt: number;
}

export interface ClearHistoryOptions {
  beforeTimestamp?: number;
  sinceTimestamp?: number;
  host?: string;
}

export interface DiskStorageEntry {
  id: string;
  label: string;
  category: "cache" | "workspace" | "profile" | "extensions";
  path: string;
  bytes: number;
  description: string;
  workspaceId?: string;
}

export interface DiskStorageReport {
  userDataDir: string;
  dataDir: string;
  totalBytes: number;
  cacheBytes: number;
  workspaceBytes: number;
  profileBytes: number;
  entries: DiskStorageEntry[];
  scannedAt: number;
}

export interface FreeDiskStorageOptions {
  clearCaches?: boolean;
  workspaceIds?: string[];
  clearHistoryOlderThanDays?: number;
}

export interface FreeDiskStorageResult {
  freedBytes: number;
  report: DiskStorageReport;
}

export interface DownloadRecord {
  id: string;
  filename: string;
  url: string;
  savePath: string;
  receivedBytes: number;
  totalBytes: number;
  state: "progressing" | "completed" | "cancelled" | "interrupted";
  isPaused?: boolean;
  speedBytesPerSec?: number;
  etaSeconds?: number;
  startedAt: number;
}

/** Per-domain browse-time record. `date` is ISO date string "YYYY-MM-DD". */
export interface BrowseTimeRecord {
  domain: string;
  /** favicon URL for the domain, if available */
  faviconUrl?: string;
  /** total milliseconds spent on this domain today (UTC date) */
  todayMs: number;
  /** total milliseconds spent on this domain all-time */
  totalMs: number;
  /** last time the user visited this domain (unix ms) */
  lastVisit: number;
  /** number of distinct visits today */
  todayVisits: number;
  /** number of distinct visits all-time */
  totalVisits: number;
}

export type DohPreset = "system" | "cloudflare" | "quad9" | "google" | "nextdns" | "custom";

export type VpnBackendKind = "off" | "warp" | "wireguard" | "tor";

export type VpnConnectionPhase =
  | "disconnected"
  | "downloading-engine"
  | "bootstrapping"
  | "connected"
  | "reconnecting"
  | "kill-switch-blocked"
  | "error";

export type TorBridgeMode = "none" | "snowflake" | "obfs4";

export interface VpnProfile {
  id: string;
  name: string;
  backend: "warp" | "wireguard";
  endpointHost: string;
  exitLabel: string;
  hasPresharedKey?: boolean;
  createdAt: number;
}

export interface VpnLeakCheckResult {
  exitIp?: string;
  country?: string;
  org?: string;
  latencyMs?: number;
  isTorVerified?: boolean;
  proxyActive: boolean;
  proxyRule?: string;
  dnsIsolated: boolean;
  webrtcStrict: boolean;
  killSwitchArmed: boolean;
  loopbackAuthActive: boolean;
  passed: boolean;
  checkedAt: number;
  warnings: string[];
}

export interface VpnWorkspaceStatus {
  workspaceId: string;
  backend: VpnBackendKind;
  phase: VpnConnectionPhase;
  profileId?: string;
  exitLabel?: string;
  exitCountry?: string;
  bootstrapProgress?: number;
  localSocksPort?: number;
  latencyMs?: number;
  killSwitchActive: boolean;
  killSwitchBlockedCount: number;
  webrtcStrict: boolean;
  antiFingerprintActive?: boolean;
  circuitEpoch: number;
  error?: string;
  lastLeakCheck?: VpnLeakCheckResult;
}

export interface VpnStateSnapshot {
  activeWorkspaceId: string;
  workspaces: Record<string, VpnWorkspaceStatus>;
  profiles: VpnProfile[];
  autoTorInIncognito: boolean;
  antiFingerprintEnabled?: boolean;
  httpsOnlyMode?: boolean;
  autoOnionRedirect?: boolean;
  engines: {
    wireproxyInstalled: boolean;
    torInstalled: boolean;
    encryptionAvailable: boolean;
  };
}

export interface WorkspaceNetworkConfig {
  proxyMode: "direct" | "manual";
  proxyRules?: string;
  proxyBypassRules?: string;
  dohPreset: DohPreset;
  dohCustomUrl?: string;
  vpnMode?: VpnBackendKind;
  vpnProfileId?: string;
  vpnKillSwitch?: boolean;
  vpnWebRtcStrict?: boolean;
  vpnExitCountry?: string;
  torBridgeMode?: TorBridgeMode;
}

export interface BlockedRequestLogEntry {
  id: string;
  url: string;
  host: string;
  resourceType: string;
  rule: string;
  timestamp: number;
}

export interface AdblockStats {
  enabled: boolean;
  statusKind: "active" | "disabled" | "updating" | "stale";
  blockedTotal: number;
  blockedOnActiveTab: number;
  blockedHostsOnActiveTab: string[];
  blockedLogsOnActiveTab?: BlockedRequestLogEntry[];
  exceptedSites: string[];
  isActiveTabExcepted: boolean;
  ruleCount: number;
  cosmeticRulesCount: number;
  scriptletsCount: number;
  detectedAdblockExtensions: Array<{ id: string; name: string }>;
  lastUpdated: string;
}

export type UserRequestPurpose = "handoff" | "sign-in" | "payment" | "question" | "captcha";

export type UserRequestStage =
  | { kind: "waiting" }
  | { kind: "user"; returnBlocked?: boolean; signInHelp?: string }
  | { kind: "signing-in" }
  | { kind: "verifying" };

export interface QuestionItem {
  id: string;
  prompt: string;
  options: string[];
  multiSelect?: boolean;
}

export interface UserRequestView {
  id: string;
  sessionId: string;
  toolCallId?: string;
  pageId?: string;
  origin?: string;
  purpose: UserRequestPurpose;
  reason: string;
  stage: UserRequestStage;
  questions?: QuestionItem[];
  screenshotDataUrl?: string;
  challenge?: ChallengeDetectionResult;
  createdAt: number;
}

export type UserRequestAnswer =
  | { action: "take-over" }
  | { action: "return" }
  | { action: "failed" }
  | { action: "cancel" }
  | { action: "skip" }
  | { action: "reply"; reply: string | string[] };

export type CliAgentProviderKind =
  | "antigravity-cli"
  | "claude-acp"
  | "codex-cli"
  | "gemini-cli"
  | "opencode-cli"
  | "custom-cli";

export interface CliAgentBotMeta {
  readonly id: CliAgentProviderKind;
  readonly label: string;
  readonly shortLabel: string;
  readonly defaultExecutable: string;
  readonly defaultModel: string;
}

export const CLI_AGENT_BOT_PRESETS: readonly CliAgentBotMeta[] = [
  {
    id: "antigravity-cli",
    label: "Antigravity CLI (agy)",
    shortLabel: "Antigravity CLI",
    defaultExecutable: "agy",
    defaultModel: "gemini-2.5-pro",
  },
  {
    id: "claude-acp",
    label: "Claude Code CLI (claude)",
    shortLabel: "Claude CLI",
    defaultExecutable: "claude",
    defaultModel: "claude-sonnet-4-5",
  },
  {
    id: "codex-cli",
    label: "OpenAI Codex CLI (codex)",
    shortLabel: "Codex CLI",
    defaultExecutable: "codex",
    defaultModel: "gpt-5",
  },
  {
    id: "gemini-cli",
    label: "Google Gemini CLI (gemini)",
    shortLabel: "Gemini CLI",
    defaultExecutable: "gemini",
    defaultModel: "gemini-2.5-pro",
  },
  {
    id: "opencode-cli",
    label: "OpenCode CLI (opencode)",
    shortLabel: "OpenCode CLI",
    defaultExecutable: "opencode",
    defaultModel: "anthropic/claude-sonnet-4-5",
  },
  {
    id: "custom-cli",
    label: "Custom Local CLI Bot",
    shortLabel: "Custom CLI",
    defaultExecutable: "",
    defaultModel: "default",
  },
];

export function isCliAgentProviderId(provider: string): provider is CliAgentProviderKind {
  return CLI_AGENT_BOT_PRESETS.some((p) => p.id === provider);
}

export function getCliAgentBotMeta(provider: string): CliAgentBotMeta | undefined {
  return CLI_AGENT_BOT_PRESETS.find((p) => p.id === provider);
}

export type AiProviderKind =
  | "anthropic"
  | "openai"
  | "gemini"
  | "ollama"
  | "openrouter"
  | "groq"
  | "compatible"
  | CliAgentProviderKind;

export type AiEffortLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface AiEffortOption {
  value: AiEffortLevel;
  label: string;
  shortLabel: string;
}

export const AI_EFFORT_OPTIONS: readonly AiEffortOption[] = [
  { value: "off", label: "Off", shortLabel: "Off" },
  { value: "minimal", label: "Minimal", shortLabel: "Minimal" },
  { value: "low", label: "Low", shortLabel: "Low" },
  { value: "medium", label: "Medium", shortLabel: "Medium" },
  { value: "high", label: "High", shortLabel: "High" },
  { value: "xhigh", label: "Extra High", shortLabel: "XHigh" },
  { value: "max", label: "Max", shortLabel: "Max" },
];

export interface AiModelPreset {
  id: string;
  label: string;
}

export const PROVIDER_MODEL_PRESETS: Record<AiProviderKind, readonly AiModelPreset[]> = {
  gemini: [
    { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash Lite" },
    { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
    { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
    { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
    { id: "gemini-2.0-flash", label: "Gemini 2.0 Flash" },
  ],
  anthropic: [
    { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" },
    { id: "claude-opus-4-1", label: "Claude Opus 4.1" },
    { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
    { id: "claude-sonnet-4-0", label: "Claude Sonnet 4.0" },
  ],
  openai: [
    { id: "gpt-5", label: "GPT-5" },
    { id: "gpt-4o", label: "GPT-4o" },
    { id: "gpt-4o-mini", label: "GPT-4o Mini" },
    { id: "o3-mini", label: "o3-mini" },
  ],
  openrouter: [
    { id: "anthropic/claude-sonnet-4.5", label: "Claude Sonnet 4.5 (OpenRouter)" },
    { id: "google/gemini-2.5-flash", label: "Gemini 2.5 Flash (OpenRouter)" },
    { id: "google/gemini-2.5-pro", label: "Gemini 2.5 Pro (OpenRouter)" },
    { id: "openai/gpt-5", label: "GPT-5 (OpenRouter)" },
    { id: "openai/gpt-4o-mini", label: "GPT-4o Mini (OpenRouter)" },
    { id: "deepseek/deepseek-chat", label: "DeepSeek Chat (OpenRouter)" },
  ],
  groq: [
    { id: "llama-3.3-70b-versatile", label: "Llama 3.3 70B Versatile" },
    { id: "llama-3.1-8b-instant", label: "Llama 3.1 8B Instant" },
    { id: "mixtral-8x7b-32768", label: "Mixtral 8x7B" },
  ],
  ollama: [
    { id: "llama3.2", label: "Llama 3.2" },
    { id: "qwen2.5:14b", label: "Qwen 2.5 14B" },
    { id: "qwen3:8b", label: "Qwen 3 8B" },
    { id: "gemma3:12b", label: "Gemma 3 12B" },
    { id: "mistral", label: "Mistral" },
    { id: "deepseek-r1:8b", label: "DeepSeek R1 8B" },
  ],
  compatible: [
    { id: "gpt-4o", label: "GPT-4o Compatible" },
    { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5 Compatible" },
    { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash Lite" },
  ],
  "antigravity-cli": [
    { id: "gemini-4-hydrogen", label: "Gemini Hydrogen (Auto Effort)" },
    { id: "gemini-4-hydrogen-low", label: "Gemini Hydrogen (Low)" },
    { id: "gemini-4-hydrogen-medium", label: "Gemini Hydrogen (Medium)" },
    { id: "gemini-4-hydrogen-high", label: "Gemini Hydrogen (High)" },
    { id: "gemini-4-hydrogen-xhigh", label: "Gemini Hydrogen (XHigh)" },
    { id: "gemini-helium-low", label: "Gemini Helium (Low)" },
    { id: "gemini-helium-medium", label: "Gemini Helium (Medium)" },
    { id: "gemini-helium-high", label: "Gemini Helium (High)" },
    { id: "gemini-helium-xhigh", label: "Gemini Helium (XHigh)" },
  ],
  "claude-acp": [
    { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" },
    { id: "claude-opus-4-1", label: "Claude Opus 4.1" },
    { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
  ],
  "codex-cli": [
    { id: "gpt-5", label: "GPT-5" },
    { id: "gpt-4o", label: "GPT-4o" },
    { id: "o3-mini", label: "o3-mini" },
  ],
  "gemini-cli": [
    { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
    { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
    { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash Lite" },
    { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
  ],
  "opencode-cli": [
    { id: "anthropic/claude-sonnet-4-5", label: "Claude Sonnet 4.5" },
    { id: "openai/gpt-5", label: "GPT-5" },
    { id: "google/gemini-2.5-pro", label: "Gemini 2.5 Pro" },
  ],
  "custom-cli": [
    { id: "default", label: "CLI Default Model" },
  ],
};

export function getModelPresetsForProvider(provider: AiProviderKind): readonly AiModelPreset[] {
  return PROVIDER_MODEL_PRESETS[provider] ?? PROVIDER_MODEL_PRESETS.gemini;
}

export function getDefaultModelForProvider(provider: AiProviderKind): string {
  const presets = PROVIDER_MODEL_PRESETS[provider];
  if (presets && presets.length > 0) return presets[0]!.id;
  return getCliAgentBotMeta(provider)?.defaultModel || "claude-sonnet-4-5";
}

export interface AiBackupModelConfig {
  provider: AiProviderKind;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  effort?: AiEffortLevel;
  contextWindow?: number;
  images?: boolean;
}

export type AgentPermissionMode =
  | "ask_before_action"
  | "ask_necessary"
  | "autopilot";

export interface AiProviderConfig {
  provider: AiProviderKind;
  model: string;
  fastModel?: string;
  apiKey: string;
  baseUrl?: string;
  effort?: AiEffortLevel;
  backups?: AiBackupModelConfig[];
  contextWindow?: number;
  claudeExecutablePath?: string;
  cliExecutablePath?: string;
  includeActiveTabScreenshot: boolean;
  rateLimiterEnabled: boolean;
  permissionMode?: AgentPermissionMode;
  /** Active functional companion persona ID (e.g. 'koda-general', 'koda-research', 'koda-dev') */
  activePersonaId?: string;
  /** Optional per-persona owner customization notes appended to the persona system prompt */
  customPersonaInstructions?: Record<string, string>;
}

export interface ToolCallLog {
  id: string;
  name: string;
  input: Record<string, unknown>;
  status: "running" | "waiting_feedback" | "complete" | "error" | "stopped";
  output?: string;
  startedAt: number;
  finishedAt?: number;
}

import type { GenerativePresentation } from "./presentation";
export type { GenerativePresentation };

export type ChatAttachmentKind = "file" | "image" | "folder" | "zip";

export interface ChatAttachmentSummary {
  id: string;
  kind: ChatAttachmentKind;
  name: string;
  path?: string;
  sizeBytes: number;
  mimeType?: string;
  summary?: string;
  imageBase64?: string;
  fileCount?: number;
  textContext?: string;
}

export interface SubagentWorkingTab {
  tabId: string;
  url?: string;
  title?: string;
  faviconUrl?: string;
}

export interface SubagentRunView {
  id: string;
  batchId?: string;
  role: string;
  objective: string;
  introText: string;
  status: "running" | "complete" | "error";
  stepsUsed: number;
  maxSteps: number;
  activeAction?: string;
  resultSummary?: string;
  toolCalls?: ToolCallLog[];
  tabId?: string;
  tabUrl?: string;
  tabTitle?: string;
  tabFaviconUrl?: string;
  workingTabs?: SubagentWorkingTab[];
  screenshotDataUrl?: string;
  screenshotUpdatedAt?: number;
  color?: string;
  readOnly?: boolean;
  startedAt: number;
  finishedAt?: number;
}

export interface CreatedFileAttachment {
  filePath: string;
  fileName: string;
  sizeBytes?: number;
  previewUrl: string;
  kind?: "markdown" | "docx" | "pptx" | "sheet" | "pdf" | "file";
  slideCount?: number;
  sheetCount?: number;
}

export type JournalStepStatus =
  | "pending"
  | "running"
  | "done"
  | "failed"
  | "unfinished"
  | "blocked";

export interface JournalStepView {
  runId: string;
  stepId: string;
  seq: number;
  totalSteps: number;
  title: string;
  status: JournalStepStatus;
  attempts: number;
  maxRetries: number;
  summary?: string;
  lastError?: string;
}

export interface ChatMessageView {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  thinkingText?: string;
  isAck?: boolean;
  journalStep?: JournalStepView;
  reaction?: "thumbs_up" | "salute";
  modelUsed?: string;
  streaming?: boolean;
  screenshotPreview?: string;
  tabPreview?: LiveTabPreview;
  tabPreviews?: LiveTabPreview[];
  createdFiles?: CreatedFileAttachment[];
  attachments?: ChatAttachmentSummary[];
  toolCalls?: ToolCallLog[];
  subagents?: SubagentRunView[];
  presentation?: GenerativePresentation;
  timestamp: number;
}

export interface ChatSessionSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  preview?: string;
  status: "idle" | "running" | "waiting_user" | "error";
}

export interface LiveTabPreview {
  tabId?: string;
  url?: string;
  title?: string;
  faviconUrl?: string;
  statusText?: string;
  screenshotDataUrl?: string;
  updatedAt: number;
}

export interface LongTaskContinuePrompt {
  promptId: string;
  startedAt: number;
  elapsedMs: number;
  stepCount: number;
  message: string;
}

export interface ChatLoopState {
  sessionId: string;
  status: "idle" | "running" | "waiting_user" | "error";
  error?: string;
  retryCountdownSec?: number;
  retryTotalSec?: number;
  retryReason?: string;
  activeTabId: string | null;
  messages: ChatMessageView[];
  sessions?: ChatSessionSummary[];
  liveTabPreview?: LiveTabPreview;
  continuePrompt?: LongTaskContinuePrompt | null;
  rateNotices: string[];
}

export interface GoogleProfileAccount {
  id: string;
  email: string;
  displayName?: string;
  avatarColor: string;
  addedAt: number;
  lastUsedAt: number;
  isActive: boolean;
}

export interface QuickGoogleLoginPrompt {
  tabId: string;
  origin: string;
  title: string;
  hasGoogleSso: boolean;
  hasLoginForm: boolean;
}

export interface ProfileStateSnapshot {
  accounts: GoogleProfileAccount[];
  activeAccountId: string | null;
  quickLoginPrompt: QuickGoogleLoginPrompt | null;
}

export type SpeechReplyMode = "off" | "voice_only" | "always";

export interface VoiceModeConfig {
  /** Whether to read assistant replies aloud: 'voice_only' (auto on mic turns), 'always', or 'off' */
  replyMode: SpeechReplyMode;
  /** Voice id ('auto' picks best available system/neural voice) */
  voice: string;
  /** Speaking rate multiplier (0.75 - 1.5, default 1.0) */
  rate: number;
  /** Automatically submit prompt on push-to-talk release instead of placing into draft */
  autoSend: boolean;
}

export interface SpeechVoiceOption {
  id: string;
  name: string;
  language?: string;
  engine: "edge" | "openai" | "system";
}

export interface SpeechStatusResult {
  available: boolean;
  sttEngine: string;
  ttsEngine: string;
  voices: SpeechVoiceOption[];
}

export interface SpeechTranscribeResult {
  text: string;
  engine: string;
  durationMs?: number;
}

export interface SpeechSynthesizeResult {
  audioBase64: string;
  mimeType: string;
  engine: string;
}

export interface OwnerCompanionProfile {
  /** Preferred name the companion uses to address the owner formally. */
  ownerName: string;
  /** User-assigned name for the companion (e.g. "Nova", "Atlas", "Aria"). */
  companionName: string;
  /** What the owner does (role, profession, or primary craft). */
  roleOrWork: string;
  /** Top goals or projects in this workspace. */
  primaryGoals: string;
  /** Preferred tone and level of detail in responses. */
  communicationStyle: string;
  /** Peak focus hours or typical schedule rhythm. */
  workingHours: string;
  /** Daily tools, apps, and platforms the owner relies on. */
  preferredTools: string;
  /** Topics, markets, or domains to track closely. */
  favoriteTopics: string;
  /** Preferred autonomy level for routine actions. */
  autonomyPreference: string;
  /** Personal rules, boundaries, or things to always respect. */
  boundaries: string;
  /** Timestamp when the welcome onboarding story was completed. */
  completedAt?: number;
}

export interface BrowserSettings {
  theme: "dark" | "light";
  accentPreset:
    | "violet"
    | "cobalt"
    | "emerald"
    | "indigo"
    | "amber"
    | "rose"
    | "teal"
    | "crimson"
    | "slate"
    | "sage"
    | "lavender"
    | "copper"
    | "aurora"
    | "sunset"
    | "ocean"
    | "prism";
  /** Optional custom accent color hex picked via the circular theme color wheel. */
  customAccentHex?: string;
  searchEngine: "google" | "duckduckgo" | "bing";
  showBookmarksBar: boolean;
  adblockEnabled: boolean;
  adBlockExceptedSites: string[];
  websiteZoom: Record<string, number>;
  /** Mobile emulation UA — switches all tabs to Android or iOS user agent */
  mobileEmulation: "none" | "android" | "ios";
  /** Auto-sleep inactive background tabs after N minutes (0 = disabled) */
  hibernationTimeoutMinutes: number;
  /** Prompt for download location instead of auto-saving to Downloads */
  askDownloadLocation?: boolean;
  /** Per-workspace HTTP/SOCKS5 proxy and DNS-over-HTTPS configuration */
  networkConfig?: WorkspaceNetworkConfig;
  /** Hosts explicitly allowlisted in the Live Shield Inspector */
  adblockAllowedHosts?: string[];
  /** Hostnames exempt from Smart Tab Hibernation ("Never Sleep") */
  neverSleepHosts?: string[];
  /** Automatically route Incognito windows through the Onion (Tor) engine */
  autoTorInIncognito?: boolean;
  /** Per-session Canvas/Audio noise and WebGL/hardware spoofing for Tor & Incognito */
  antiFingerprint?: boolean;
  /** Upgrade plain http:// navigations to https:// with a downgrade warning gate */
  httpsOnlyMode?: boolean;
  /** Opt-in local SQLite FTS5 activity source cards (excluded in Incognito & Keep-Out) */
  activityMemoryEnabled?: boolean;
  /** Automatically navigate to Onion-Location .onion mirrors when Tor is active */
  autoOnionRedirect?: boolean;
  /** Automatically pop out playing video tabs into floating PiP when switching tabs */
  autoPipOnTabSwitch?: boolean;
  /** Play subtle mechanical keyboard click-clack audio when typing in inputs */
  mechanicalKeySounds?: boolean;
  /** Position of workspaces and tabs navigation bar */
  tabLayout?: "left" | "top";
  /** Automatically offer "Continue with <Google Email>" popup when sites show login/Google SSO */
  quickGoogleLoginEnabled?: boolean;
  /** Voice Mode (push-to-talk transcription + spoken companion replies) */
  voice?: VoiceModeConfig;
  /** User-assigned companion display name for this workspace */
  companionName?: string;
  /** Personalized 10-question owner & companion onboarding profile */
  ownerProfile?: OwnerCompanionProfile;
  /** Whether the full-screen Welcome Story onboarding has been completed or dismissed in this workspace */
  welcomeStoryCompleted?: boolean;
  /** Workspace-scoped saved /routine automations */
  routines?: RoutineRecord[];
  /** Workspace-scoped saved /artifact user-created files, websites, and documents */
  artifacts?: UserArtifactRecord[];
  ai: AiProviderConfig;
}

export interface UpdateState {
  currentVersion: string;
  status:
    | "idle"
    | "checking"
    | "available"
    | "up-to-date"
    | "downloading"
    | "ready"
    | "installing"
    | "error";
  latestVersion?: string;
  releaseName?: string;
  releaseNotes?: string;
  releaseUrl?: string;
  publishedAt?: string;
  assetUrl?: string;
  assetName?: string;
  assetSize?: number;
  downloadedBytes?: number;
  progressPercent?: number;
  error?: string;
  lastCheckedAt?: number;
  dismissedVersion?: string;
}

export interface SmtcState {
  status: "Playing" | "Paused" | "Stopped" | "NoSession" | "Error" | string;
  title: string;
  artist: string;
  album: string;
  appId: string;
  positionMs: number;
  durationMs: number;
}

export interface SpotifyDevice {
  id: string;
  is_active: boolean;
  name: string;
  type: string;
  volume_percent: number | null;
}

export interface SpotifyTrack {
  id: string;
  name: string;
  artists: string[];
  albumName: string;
  albumArtUrl: string;
  durationMs: number;
  uri: string;
}

export interface SpotifyState {
  isAuthenticated: boolean;
  isPlaying: boolean;
  progressMs: number;
  track: SpotifyTrack | null;
  device: SpotifyDevice | null;
  devices: SpotifyDevice[];
  shuffleState: boolean;
  repeatState: "off" | "track" | "context";
  clientIdConfigured: boolean;
}

export type GroupLayoutPreset =
  | "auto"
  | "columns"
  | "rows"
  | "grid-2x2"
  | "focus-left"
  | "focus-right"
  | "focus-top";

export interface GroupRatios {
  col: number;
  row: number;
}

export interface TabGroupRecord {
  id: string;
  tabIds: string[];
  layout: GroupLayoutPreset;
  ratios: GroupRatios;
}

export interface LayoutViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface IPCStateSnapshotMap {
  "tabs.state": {
    tabs: TabSnapshot[];
    activeTabId: string | null;
    splitTabId: string | null;
    groupedTabIds: string[];
    groupLayout: GroupLayoutPreset;
    groupRatios: GroupRatios;
    tabGroups: TabGroupRecord[];
    activeGroupId: string | null;
    recentClosedTabs?: RecentClosedTab[];
    workspaces: Workspace[];
    activeWorkspaceId: string;
    incognitoActive?: boolean;
    favorites?: WorkspaceFavorite[];
    pendingWorkspaceSetup?: {
      workspaceId: string;
      previousWorkspaceId: string;
    } | null;
  };
  "peek.state": PeekState;
  "vault.state": {
    entries: VaultEntryView[];
    pendingSave: PendingVaultSavePrompt | null;
    encryptionAvailable: boolean;
  };
  "memory.state": MemoryStateSnapshot;
  "permissions.state": {
    originPermissions: Record<string, Partial<Record<SitePermissionKind, PermissionDecision>>>;
    pendingPrompt: PendingPermissionPrompt | null;
  };
  "sessions.state": {
    collections: SavedSessionCollection[];
  };
  "apps.state": {
    apps: InstalledWebApp[];
  };
  "chat.state": ChatLoopState;
  "chat.delta": {
    sessionId: string;
    messageId: string;
    text: string;
    thinkingText?: string;
  };
  "chat.userRequests": { requests: UserRequestView[] };
  "handoff.frame": HandoffFramePacket;
  "adblock.state": AdblockStats;
  "vpn.state": VpnStateSnapshot;
  "find.state": FindInPageState;
  "extensions.state": { extensions: ExtensionInfo[] };
  "downloads.state": { downloads: DownloadRecord[] };
  "bookmarks.state": { bookmarks: BookmarkRecord[] };
  "history.state": { history: HistoryRecord[] };
  "settings.state": BrowserSettings;
  "profile.state": ProfileStateSnapshot;
  "window.state": { isFullscreen: boolean; isHtmlFullscreen: boolean; isMaximized: boolean };
  "ui.command": {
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
  };
  "ui.keysound": { seq: number; phase: "down" | "up"; key: string; code?: string };
  "update.state": UpdateState;
  "browsetime.state": { records: BrowseTimeRecord[]; todayTotalMs: number; allTimeTotalMs: number };
  "spotify.state": SpotifyState;
  "smtc.state": SmtcState;
  "ytmusic.state": { isOpen: boolean };
  "mcp.connections": {
    connections: Array<{
      id: string;
      name: string;
      endpoint: string;
      transport?: "http" | "stdio";
      authType: "none" | "bearer" | "oauth";
      status: string;
      toolCount: number;
      error?: string;
    }>;
    updatedAt: number;
  };
}

export type IPCStateTopic = keyof IPCStateSnapshotMap;

export interface KeepOutRuleView {
  id: string;
  pattern: string;
  kind: "host" | "origin" | "prefix";
  note: string;
  strict?: boolean;
  createdAt: string;
}

export interface DendriteInvokeMap {
  "keep-out:list": Record<string, never>;
  "keep-out:add": { pattern: string; note?: string; strict?: boolean };
  "keep-out:remove": { pattern: string };
  "mcp:browser-status": Record<string, never>;
  "mcp:browser-start": { allowActions: boolean; allowExternalActions?: boolean; publicUrl?: string };
  "mcp:browser-stop": Record<string, never>;
  "mcp:connections-list": Record<string, never>;
  "mcp:connections-tools": { id: string; refresh?: boolean };
  "mcp:connections-add": {
    id?: string;
    name: string;
    transport?: "http" | "stdio";
    endpoint?: string;
    authType: "none" | "bearer" | "oauth";
    token?: string;
    scopes?: string;
    clientId?: string;
    clientSecret?: string;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;
  };
  "mcp:connections-remove": { id: string };
  "mcp:connections-cancel": Record<string, never>;
  "mcp:probe-local-n8n": Record<string, never>;
  "mcp:pick-json-file": { title?: string };
  "tabs:create": { url?: string; workspaceId?: string; focus?: boolean; controlledByAgent?: boolean };
  "tabs:close": { tabId: string };
  "tabs:reopen-closed": Record<string, never>;
  "tabs:reopen-closed-at": { index: number };
  "tabs:duplicate": { tabId: string };
  "tabs:close-others": { tabId: string };
  "tabs:focus": { tabId: string };
  "tabs:toggle-split": { tabId?: string };
  "tabs:navigate": { tabId: string; input: string };
  "tabs:back": { tabId: string };
  "tabs:forward": { tabId: string };
  "tabs:reload": { tabId: string };
  "tabs:print": { tabId: string };
  "tabs:take-over": { tabId: string };
  "tabs:hand-back": { tabId: string };
  "tabs:toggle-pin": { tabId: string };
  "tabs:toggle-mute": { tabId: string };
  "tabs:open-devtools": { tabId: string };
  "tabs:find": { tabId: string; query: string; forward?: boolean; findNext?: boolean };
  "tabs:find-stop": { tabId: string; visible?: boolean };
  "tabs:zoom": { tabId: string; action: "in" | "out" | "reset" };
  "tabs:copy-highlight-link": { tabId: string };
  "tabs:read-markdown": { tabId: string };
  "tabs:set-viewport": {
    primary: LayoutViewportRect;
    secondary?: LayoutViewportRect | null;
    panes?: LayoutViewportRect[];
    hidden?: boolean;
  };
  "tabs:group-add": {
    tabId: string;
    targetSlot?: number;
    position?: "left" | "right" | "top" | "bottom";
  };
  "tabs:group-remove": { tabId: string };
  "tabs:group-swap": { slotA: number; slotB: number };
  "tabs:group-set-layout": { layout: GroupLayoutPreset };
  "tabs:group-resize": { col?: number; row?: number };
  "tabs:group-focus": { groupId: string };
  "tabs:group-close": { groupId: string };
  "tabs:drag-preview-start": Record<string, never>;
  "tabs:drag-preview-end": Record<string, never>;
  "tabs:hover-preview-show": {
    tabId?: string;
    groupId?: string;
    anchorRect: LayoutViewportRect;
    placement?: "right" | "bottom";
  };
  "tabs:hover-preview-hide": Record<string, never>;
  "tabs:reorder": { tabId: string; targetTabId: string; position: "before" | "after" };
  "tabs:move-to-workspace": { tabId: string; targetWorkspaceId: string };
  "tabs:show-context-menu": { tabId: string };
  "tabs:hibernate": { tabId: string };
  "tabs:wake": { tabId: string };
  "tabs:set-volume": { tabId: string; volume: number };
  "tabs:toggle-pip": { tabId: string };
  "tabs:media-play-pause": { tabId: string };
  "tabs:cleanup-workspace": {
    deduplicate?: boolean;
    groupByDomain?: boolean;
    archiveStaleMinutes?: number;
  };
  "sessions:save-current": { name: string };
  "sessions:restore": { collectionId: string };
  "sessions:delete": { collectionId: string };
  "command-palette:open": Record<string, never>;
  "command-palette:close": Record<string, never>;
  "favorites:pin-tab": { tabId: string };
  "favorites:add": { url: string; title: string; faviconUrl?: string; workspaceId?: string };
  "favorites:remove": { favoriteId: string; workspaceId?: string };
  "favorites:open": { favoriteId: string };
  "peek:set-bounds": { rect: LayoutViewportRect };
  "peek:close": Record<string, never>;
  "peek:promote": Record<string, never>;
  "vault:save-pending": { promptId: string };
  "vault:dismiss-pending": { promptId: string };
  "vault:delete": { entryId: string };
  "vault:copy-password": { entryId: string };
  "vault:fill-active": { entryId: string };
  "vault:set-totp": { entryId: string; totpSecretOrUri: string };
  "vault:copy-totp": { entryId: string };
  "vault:export-encrypted": { passphrase: string };
  "vault:import-encrypted": { passphrase: string };
  "onboarding:get-state": Record<string, never>;
  "onboarding:complete-item": { id: string };
  "onboarding:snooze": { hours?: number };
  "onboarding:dismiss": Record<string, never>;
  "onboarding:reset": Record<string, never>;
  "overlay:tooltip-show": {
    text: string;
    subtitle?: string;
    screenX: number;
    screenY: number;
    theme?: "dark" | "light";
    delayMs?: number;
  };
  "overlay:tooltip-hide": Record<string, never>;
  "overlay:peek-open": { url: string };
  "overlay:peek-close": Record<string, never>;
  "preview:request-lease": { tabId: string };
  "preview:renew-lease": { tabId: string };
  "preview:revoke-lease": { tabId: string };
  "activity:search": { query: string; workspaceId?: string; limit?: number };
  "activity:clear": Record<string, never>;
  "omnibox:record-selection": { query: string; url: string };
  "omnibox:get-boosts": { query: string; limit?: number };
  "mcp:pkce-connect": {
    connectorId: "gmail" | "google_calendar" | "google_drive" | "slack";
    clientId?: string;
    clientSecret?: string;
  };
  "mcp:pkce-status": Record<string, never>;
  "mcp:pkce-disconnect": {
    connectorId: "gmail" | "google_calendar" | "google_drive" | "slack";
  };
  "memory:get-state": Record<string, never>;
  "memory:add": {
    area: MemoryAreaView;
    title?: string;
    slug?: string;
    abstract?: string;
    text: string;
    status?: MemoryStatusView;
    expires?: string;
  };
  "memory:update": {
    id: string;
    area?: MemoryAreaView;
    title?: string;
    abstract?: string;
    text?: string;
    expires?: string | null;
  };
  "memory:confirm": { id: string };
  "memory:archive": { id: string };
  "memory:restore": { id: string };
  "memory:delete": { id: string };
  "memory:lint": Record<string, never>;
  "memory:export-markdown": Record<string, never>;
  "memory:import-markdown": Record<string, never>;
  "memory:reflect-now": Record<string, never>;
  "memory:list-learned-skills": Record<string, never>;
  "memory:edit-learned-skill": {
    name: string;
    description?: string;
    body?: string;
  };
  "memory:rollback-learned-skill": {
    name: string;
    version: number;
  };
  "memory:delete-learned-skill": {
    name: string;
  };
  "os:get-default-status": Record<string, never>;
  "os:set-default-browser": Record<string, never>;
  "os:open-default-apps": Record<string, never>;
  "os:open-local-file": Record<string, never>;
  "workspaces:create": { name: string; accentHex: string };
  "workspaces:select": { workspaceId: string };
  "workspaces:complete-setup": {
    workspaceId: string;
    mode: "isolated" | "sync";
    sourceWorkspaceId?: string;
  };
  "workspaces:cancel-setup": { workspaceId: string; previousWorkspaceId: string };
  "workspaces:clear-data": { workspaceId: string };
  "workspaces:rename": { workspaceId: string; name: string };
  "workspaces:duplicate": { workspaceId: string };
  "workspaces:close-tabs": { workspaceId: string };
  "workspaces:delete": { workspaceId: string };
  "routines:list": Record<string, never>;
  "routines:save": {
    routine: Partial<RoutineRecord> & { name: string; prompt: string };
  };
  "routines:delete": { id: string };
  "routines:run": { id: string; tabId?: string };
  "profile:complete-welcome-story": {
    profile: OwnerCompanionProfile;
    skipped?: boolean;
  };
  "artifacts:list": Record<string, never>;
  "artifacts:create": {
    title: string;
    fileName: string;
    content: string;
    description?: string;
    openPreview?: boolean;
  };
  "artifacts:read": { id: string };
  "artifacts:open": { id: string; mode?: "tab" | "reader" | "folder" };
  "artifacts:toggle-pin": { id: string };
  "artifacts:delete": { id: string; deleteFile?: boolean };
  "incognito:open": Record<string, never>;
  "incognito:close": Record<string, never>;
  "search:suggest": { query: string; engine: BrowserSettings["searchEngine"] };
  "bookmarks:toggle": { url: string; title: string; folder?: string };
  "bookmarks:remove": { url: string };
  "bookmarks:update": {
    url: string;
    title?: string;
    folder?: string;
    pinnedToSpeedDial?: boolean;
  };
  "bookmarks:rename-folder": { from: string; to: string };
  "import:detect-browsers": Record<string, never>;
  "import:from-browser": { sourceId: string };
  "import:bookmarks-html": Record<string, never>;
  "import:passwords-csv": Record<string, never>;
  "permissions:respond": { promptId: string; allow: boolean; remember: boolean };
  "permissions:set": {
    origin: string;
    permission: SitePermissionKind;
    decision: PermissionDecision;
  };
  "permissions:clear-site-data": { origin: string };
  "siteinfo:open": { anchorRect: LayoutViewportRect };
  "siteinfo:close": Record<string, never>;
  "omnibox:suggest-show": {
    anchorRect: LayoutViewportRect;
    items: SearchSuggestionItem[];
    selectedIndex: number;
    isIncognito?: boolean;
  };
  "omnibox:suggest-hide": Record<string, never>;
  "vault:generate-password": Record<string, never>;
  "history:clear": ClearHistoryOptions & { workspaceId?: string };
  "storage:inspect": Record<string, never>;
  "storage:free": FreeDiskStorageOptions;
  "downloads:clear": Record<string, never>;
  "downloads:cancel": { id: string };
  "downloads:pause": { id: string };
  "downloads:resume": { id: string };
  "downloads:open-file": { savePath: string };
  "downloads:open-folder": { savePath: string };
  "adblock:toggle": { enabled?: boolean };
  "adblock:toggle-site": { url: string; blocked?: boolean };
  "adblock:allow-host": { host: string; allow?: boolean };
  "adblock:clear-logs": Record<string, never>;
  "adblock:update-lists": Record<string, never>;
  "network:apply-workspace": { config: WorkspaceNetworkConfig };
  "vpn:connect": {
    mode: VpnBackendKind;
    profileId?: string;
    exitCountry?: string;
    killSwitch?: boolean;
    webrtcStrict?: boolean;
    torBridgeMode?: TorBridgeMode;
  };
  "vpn:disconnect": Record<string, never>;
  "vpn:new-identity": Record<string, never>;
  "vpn:import-wireguard": { rawConfig?: string; name?: string };
  "vpn:delete-profile": { profileId: string };
  "vpn:register-warp": Record<string, never>;
  "vpn:check-leaks": Record<string, never>;
  "vpn:set-incognito-tor": { enabled: boolean };
  "vpn:set-privacy-options": {
    antiFingerprint?: boolean;
    httpsOnlyMode?: boolean;
    autoOnionRedirect?: boolean;
  };
  "tabs:allow-http-once": { tabId: string; url: string };
  "tabs:open-onion-location": { tabId: string };
  "extensions:load-unpacked": Record<string, never>;
  "extensions:remove": { extensionId: string };
  "extensions:toggle-pin": { extensionId: string };
  "extensions:open-popup": { extensionId: string; anchorRect: LayoutViewportRect };
  "extensions:close-popup": Record<string, never>;
  "extensions:install-crx": Record<string, never>;
  "extensions:install-webstore": { urlOrId: string };
  "apps:install-active": { name?: string; workspaceId?: string };
  "apps:install-url": { url: string; name?: string; workspaceId?: string };
  "apps:launch": { appId: string };
  "apps:remove": { appId: string };
  "settings:update": Partial<BrowserSettings>;
  "profile:add-google": { email: string; displayName?: string; password?: string; makeActive?: boolean };
  "profile:connect-google-interactive": Record<string, never>;
  "profile:set-active": { accountId: string };
  "profile:remove": { accountId: string };
  "profile:continue-with-google": { tabId?: string; accountId?: string };
  "profile:dismiss-quick-login": { origin?: string };
  "update:check": Record<string, never>;
  "update:download-and-install": Record<string, never>;
  "update:dismiss": { version: string };
  "update:open-release": Record<string, never>;
  "chat:send": { prompt: string; tabId?: string | null; attachments?: ChatAttachmentSummary[] };
  "chat:pick-attachments": { mode: "files" | "folder" | "zip" };
  "chat:ingest-paths": { paths: string[] };
  "chat:steer": { instruction: string };
  "chat:stop": Record<string, never>;
  "chat:stop-subagent": { subagentId: string };
  "chat:continue-decision": { promptId: string; continueRunning: boolean };
  "chat:clear": Record<string, never>;
  "chat:new": { openWindow?: boolean; workspaceId?: string } | Record<string, never>;
  "chat:select": { sessionId: string; openWindow?: boolean; workspaceId?: string };
  "chat:delete": { sessionId: string };
  "skills:list": Record<string, never> | { domain?: string };
  "skills:save": {
    name: string;
    command?: string;
    description: string;
    promptTemplate: string;
    category?: "reading" | "research" | "automation" | "scripts" | "session";
    modeHint?: "converse" | "research" | "automate";
    domain?: string;
  };
  "skills:delete": { idOrSlug: string };
  "companion:set-active": { variant: string };
  "companion:set-frames": { variant: string; frames: Record<string, string[]> };
  "userRequests:answer": { requestId: string; answer: UserRequestAnswer };
  "handoff:start": { requestId: string; viewId: string };
  "handoff:stop": { requestId: string; viewId: string };
  "handoff:frame-ack": { requestId: string; viewId: string; seq?: number };
  "handoff:input": { requestId: string; inputs: BrowserHandoffInput[] };
  "handoff:navigate": { requestId: string; action: "back" | "reload" };
  "handoff:save-login": { requestId: string };
  "browsetime:reset": Record<string, never>;
  "window:minimize": Record<string, never>;
  "window:maximize-toggle": Record<string, never>;
  "window:toggle-fullscreen": Record<string, never>;
  "window:set-fullscreen": { fullscreen: boolean };
  "window:close": Record<string, never>;
  "spotify:login": { clientId?: string };
  "spotify:logout": Record<string, never>;
  "spotify:set-client-id": { clientId: string };
  "spotify:play-pause": Record<string, never>;
  "spotify:next": Record<string, never>;
  "spotify:prev": Record<string, never>;
  "spotify:seek": { positionMs: number };
  "spotify:set-volume": { volumePercent: number };
  "spotify:transfer-playback": { deviceId: string };
  "spotify:get-state": Record<string, never>;
  "smtc:play-pause": Record<string, never>;
  "smtc:next": Record<string, never>;
  "smtc:prev": Record<string, never>;
  "smtc:stop": Record<string, never>;
  "ytmusic:toggle": Record<string, never>;
  "favicons:resolve": { url?: string; pageUrl?: string; workspaceId?: string };
  "ytmusic:open": Record<string, never>;
  "ytmusic:close": Record<string, never>;
  "doc-studio:pick-file": Record<string, never>;
  "doc-studio:load": { source: string };
  "doc-studio:save-state": {
    source: string;
    fileName: string;
    kind: string;
    bookmarkedPages: number[];
    notes: string;
    marks: Array<{
      id: string;
      page: number;
      tool: "highlight" | "pen" | "underline" | "rect" | "note";
      color: string;
      strokeWidth: number;
      points?: Array<{ x: number; y: number }>;
      rect?: { x: number; y: number; w: number; h: number };
      text?: string;
      createdAt: number;
    }>;
  };
  "doc-studio:list-recent": Record<string, never>;
  "doc-studio:export-notes": { fileName: string; markdown: string };
  "doc-studio:summarize-ai": {
    fileName: string;
    content: string;
    question?: string;
    pageImages?: Array<{ page: number; mimeType: "image/jpeg" | "image/png"; base64: string }>;
  };
  "reader:pick-file": Record<string, never>;
  "reader:load": { source: string };
  "reader:list-recent": Record<string, never>;
  "reader:save-markdown": { filePath: string; content: string };
  "reader:save-structured": {
    filePath: string;
    kind: "docx" | "pptx" | "xlsx" | "csv";
    title?: string;
    docxBlocks?: Array<{
      kind: "h1" | "h2" | "h3" | "p" | "li" | "table";
      text?: string;
      rows?: string[][];
    }>;
    slides?: Array<{
      index?: number;
      title: string;
      subtitle?: string;
      bullets: string[];
      tables?: string[][][];
      notes?: string;
      accentHex?: string;
      backgroundHex?: string;
    }>;
    sheets?: Array<{
      name: string;
      rows: Array<Array<string | number | boolean>>;
      formulas?: Record<string, string>;
    }>;
  };
  "reader:export-google": {
    target: "sheets" | "docs" | "slides";
    filePath?: string;
    fileName?: string;
    kind: "markdown" | "docx" | "pptx" | "sheet" | "json" | "text";
    textContent?: string;
    docxBlocks?: Array<{ kind: string; text?: string; rows?: string[][] }>;
    slides?: Array<{ title: string; bullets: string[]; notes?: string }>;
    sheets?: Array<{ name: string; rows: string[][]; formulas?: Record<string, string> }>;
    oauthToken?: string;
  };
  "reader:set-google-token": { token: string };
  "reader:get-google-token-status": Record<string, never>;
  "reader:create-file": {
    kind: "markdown" | "docx" | "pptx" | "xlsx" | "csv";
    fileName: string;
    title?: string;
    content?: string;
    sheets?: Array<{ name: string; rows: Array<Array<string | number | boolean>> }>;
  };
  "notch:omnibox-show": {
    anchorRect: LayoutViewportRect;
    focus?: boolean;
    selectAll?: boolean;
  };
  "notch:omnibox-hide": Record<string, never>;
  "notch:omnibox-hover": { hovered: boolean };
  "notch:tools-show": {
    anchorRect: LayoutViewportRect;
    pin?: boolean;
    toggle?: boolean;
    readerActive?: boolean;
    focusMode?: boolean;
  };
  "notch:tools-hide": Record<string, never>;
  "notch:tools-hover": { hovered: boolean };
  "speech:status": Record<string, never>;
  "speech:transcribe": {
    audioBase64: string;
    mimeType: string;
    fileName?: string;
    language?: string;
  };
  "speech:synthesize": {
    text: string;
    voice?: string;
    rate?: number;
  };
}

export type DendriteInvokeChannel = keyof DendriteInvokeMap;

export interface PreloadBridgeAPI {
  invoke<K extends DendriteInvokeChannel>(
    channel: K,
    payload: DendriteInvokeMap[K],
  ): Promise<unknown>;
  subscribeState<T extends IPCStateTopic>(
    topic: T,
    callback: (state: IPCStateSnapshotMap[T]) => void,
  ): () => void;
  getStateSnapshot<T extends IPCStateTopic>(topic: T): Promise<IPCStateSnapshotMap[T]>;
  platform: string;
}

export interface StorageMigrationStatus {
  schemaVersion: number;
  appliedCount: number;
  migratedLegacyJson: boolean;
  legacyBackupPath?: string;
}

export interface DatabaseHealthSummary {
  dbPath: string;
  walMode: boolean;
  fts5Enabled: boolean;
  schemaVersion: number;
  tableCount: number;
  busyRetries: number;
  controlQueueDepth: number;
  closed: boolean;
  statementCacheSize?: number;
  walSizeBytes?: number;
}

export type MemoryAreaView = "about" | "preferences" | "people" | "routines" | "lessons";
export type MemoryStatusView = "tentative" | "observed" | "stated";
export type MemoryOriginView = "inferred" | "stated" | "edited";

export interface MemoryEntryView {
  id: string;
  area: MemoryAreaView;
  slug: string;
  title: string;
  abstract?: string;
  text: string;
  status: MemoryStatusView;
  origin: MemoryOriginView;
  sources: string[];
  quote?: string;
  expires?: string;
  createdAt: string;
  updatedAt: string;
  editedAt?: string;
  archivedAt?: string;
  archiveReason?: string;
  supersededBy?: string;
}

export interface MemoryLintReportView {
  expiredCount: number;
  staleCount: number;
  duplicateCount: number;
  totalChanges: number;
  archivedIds: string[];
}

export interface LearnedSkillHistoryView {
  version: number;
  description: string;
  body: string;
  updatedAt: string;
}

export interface LearnedSkillView {
  id: string;
  name: string;
  description: string;
  body: string;
  overlayFor?: string;
  failures: number;
  stale: boolean;
  edited?: string;
  learned: string;
  used: string;
  updated: string;
  version: number;
  history: LearnedSkillHistoryView[];
}

export interface MemoryStateSnapshot {
  entries: MemoryEntryView[];
  archive: MemoryEntryView[];
  byteSize: number;
  liveByteSize: number;
  maxBytes: number;
  curatorConfigured: boolean;
  lastLintReport?: MemoryLintReportView;
  skills: Array<{
    name: string;
    description: string;
    source: "builtin" | "workflow";
  }>;
  learnedSkills?: LearnedSkillView[];
}
