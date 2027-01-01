import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  INCOGNITO_WORKSPACE_ID,
  isIncognitoWorkspace,
  type BookmarkRecord,
  type BrowseTimeRecord,
  type BrowserSettings,
  type ClearHistoryOptions,
  type DownloadRecord,
  type GoogleProfileAccount,
  type HistoryRecord,
  type InstalledWebApp,
  type PermissionDecision,
  type PersistedTabGroupRecord,
  type PersistedTabRecord,
  type SavedSessionCollection,
  type SitePermissionKind,
  type StorageMigrationStatus,
  type Workspace,
  type WorkspaceFavorite,
} from "../../../shared/types";
import type { VizzardDatabasePort, DatabaseClientPort } from "../ports/storage";
import { openVizzardDatabase } from "./database";
import { logFailure } from "../ports/failureLog";
import { searchHistoryFts } from "./fts";

let warnedPlaintextSecretFallback = false;

export interface AgentVisitEntry {
  url: string;
  domain: string;
  recordedAt: number;
  encounteredCaptcha: boolean;
  canonicalKey: string;
  family: string | null;
  countsTowardFamily: boolean;
}

export interface SpotifyStoredTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  clientId: string;
}

export interface PersistedAppData {
  settings: BrowserSettings;
  workspaceSettings: Record<string, BrowserSettings>;
  workspaces: Workspace[];
  activeWorkspaceId: string;
  bookmarks: BookmarkRecord[];
  workspaceBookmarks: Record<string, BookmarkRecord[]>;
  history: HistoryRecord[];
  workspaceHistory: Record<string, HistoryRecord[]>;
  downloads: DownloadRecord[];
  blockedTotal: number;
  agentVisits: AgentVisitEntry[];
  pendingRateAlerts: Array<{ text: string; timestamp: string }>;
  browseTime: Record<string, BrowseTimeRecord>;
  workspaceBrowseTime: Record<string, Record<string, BrowseTimeRecord>>;
  persistedTabs: PersistedTabRecord[];
  persistedTabGroups: PersistedTabGroupRecord[];
  activeTabIndexByWorkspace: Record<string, number>;
  workspaceFavorites: Record<string, WorkspaceFavorite[]>;
  workspaceSavedSessions: Record<string, SavedSessionCollection[]>;
  workspaceSitePermissions: Record<
    string,
    Record<string, Partial<Record<SitePermissionKind, PermissionDecision>>>
  >;
  extensionPaths?: string[];
  pinnedExtensionIds?: string[];
  installedApps?: InstalledWebApp[];
  spotifyTokens?: SpotifyStoredTokens | null;
  googleAccounts?: GoogleProfileAccount[];
  activeGoogleAccountId?: string | null;
}

const DEFAULT_SETTINGS: BrowserSettings = {
  theme: "dark",
  accentPreset: "violet",
  searchEngine: "google",
  showBookmarksBar: true,
  adblockEnabled: true,
  adBlockExceptedSites: [],
  websiteZoom: {},
  mobileEmulation: "none",
  hibernationTimeoutMinutes: 20,
  askDownloadLocation: false,
  autoTorInIncognito: false,
  antiFingerprint: true,
  httpsOnlyMode: true,
  activityMemoryEnabled: false,
  autoOnionRedirect: false,
  autoPipOnTabSwitch: true,
  mechanicalKeySounds: true,
  tabLayout: "left",
  adblockAllowedHosts: [],
  voice: {
    replyMode: "voice_only",
    voice: "auto",
    rate: 1.0,
    autoSend: true,
  },
  networkConfig: {
    proxyMode: "direct",
    proxyRules: "",
    proxyBypassRules: "localhost,127.0.0.1,<local>",
    dohPreset: "system",
    dohCustomUrl: "",
  },
  ai: {
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    fastModel: "claude-haiku-4-5",
    apiKey: "",
    baseUrl: "",
    effort: "medium",
    backups: [],
    claudeExecutablePath: "",
    cliExecutablePath: "",
    includeActiveTabScreenshot: true,
    rateLimiterEnabled: true,
    permissionMode: "ask_necessary",
  },
};

function cloneSettings(
  raw?: Partial<BrowserSettings>,
  customStorage?: SafeStorageLike | null,
): BrowserSettings {
  const aiRaw = raw?.ai;
  return {
    ...DEFAULT_SETTINGS,
    ...(raw ?? {}),
    adBlockExceptedSites: Array.isArray(raw?.adBlockExceptedSites)
      ? [...raw.adBlockExceptedSites]
      : [],
    adblockAllowedHosts: Array.isArray(raw?.adblockAllowedHosts)
      ? [...raw.adblockAllowedHosts]
      : [],
    networkConfig: raw?.networkConfig
      ? {
          ...DEFAULT_SETTINGS.networkConfig!,
          ...raw.networkConfig,
        }
      : { ...DEFAULT_SETTINGS.networkConfig! },
    websiteZoom:
      raw?.websiteZoom && typeof raw.websiteZoom === "object"
        ? { ...raw.websiteZoom }
        : {},
    voice: {
      ...DEFAULT_SETTINGS.voice!,
      ...(raw?.voice ?? {}),
    },
    companionName:
      typeof raw?.companionName === "string"
        ? raw.companionName.trim().slice(0, 40)
        : undefined,
    ownerProfile:
      raw?.ownerProfile && typeof raw.ownerProfile === "object"
        ? { ...raw.ownerProfile }
        : undefined,
    welcomeStoryCompleted:
      typeof raw?.welcomeStoryCompleted === "boolean"
        ? raw.welcomeStoryCompleted
        : undefined,
    routines: Array.isArray(raw?.routines)
      ? raw.routines.map((r) => ({ ...r }))
      : [],
    artifacts: Array.isArray(raw?.artifacts)
      ? raw.artifacts.map((a) => ({ ...a }))
      : [],
    ai: {
      ...DEFAULT_SETTINGS.ai,
      ...(aiRaw ?? {}),
      apiKey:
        typeof aiRaw?.apiKey === "string"
          ? decryptSecretField(aiRaw.apiKey, customStorage)
          : DEFAULT_SETTINGS.ai.apiKey,
      backups: Array.isArray(aiRaw?.backups)
        ? aiRaw.backups.map((b) => ({
            ...b,
            apiKey: typeof b.apiKey === "string" ? decryptSecretField(b.apiKey, customStorage) : b.apiKey,
          }))
        : DEFAULT_SETTINGS.ai.backups,
    },
  };
}

const DPAPI_PREFIX = "enc:dpapi:";

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(buf: Buffer): string;
}

function getSafeStorageApi(): SafeStorageLike | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electronMod = require("electron") as {
      safeStorage?: {
        isEncryptionAvailable?: () => boolean;
        encryptString?: (v: string) => Buffer;
        decryptString?: (b: Buffer) => string;
      };
    };
    const ss = electronMod?.safeStorage;
    if (
      ss &&
      typeof ss.isEncryptionAvailable === "function" &&
      typeof ss.encryptString === "function" &&
      typeof ss.decryptString === "function"
    ) {
      return ss as SafeStorageLike;
    }
  } catch {
    // Non-Electron Node test environment
  }
  return null;
}

export function encryptSecretField(
  plain: string,
  customStorage?: SafeStorageLike | null,
  options: { requireEncryption?: boolean } = {},
): string {
  if (!plain || plain.startsWith(DPAPI_PREFIX)) return plain;
  const ss = customStorage === undefined ? getSafeStorageApi() : customStorage;
  try {
    if (ss && ss.isEncryptionAvailable()) {
      return `${DPAPI_PREFIX}${ss.encryptString(plain).toString("base64")}`;
    }
  } catch (err) {
    if (options.requireEncryption) {
      throw new Error("OS secret encryption failed; refusing to store API key in plaintext.");
    }
    if (!warnedPlaintextSecretFallback) {
      warnedPlaintextSecretFallback = true;
      logFailure("appstore_secret_plaintext_fallback", err instanceof Error ? err : new Error(String(err)));
    }
    return plain;
  }
  if (options.requireEncryption) {
    throw new Error("OS secret encryption is unavailable; refusing to store API key in plaintext.");
  }
  if (!warnedPlaintextSecretFallback) {
    warnedPlaintextSecretFallback = true;
    logFailure("appstore_secret_plaintext_fallback", new Error("OS safeStorage unavailable"));
  }
  return plain;
}

export function decryptSecretField(stored: string, customStorage?: SafeStorageLike | null): string {
  if (!stored || !stored.startsWith(DPAPI_PREFIX)) return stored;
  const ss = customStorage === undefined ? getSafeStorageApi() : customStorage;
  try {
    if (ss && ss.isEncryptionAvailable()) {
      const buf = Buffer.from(stored.slice(DPAPI_PREFIX.length), "base64");
      return ss.decryptString(buf);
    }
  } catch {
    return "";
  }
  return "";
}

function cloneBookmarks(items?: BookmarkRecord[]): BookmarkRecord[] {
  return Array.isArray(items) ? items.map((b) => ({ ...b })) : [];
}

function cloneHistory(items?: HistoryRecord[]): HistoryRecord[] {
  return Array.isArray(items) ? items.map((h) => ({ ...h })) : [];
}

function cloneBrowseTime(
  raw?: Record<string, BrowseTimeRecord>,
): Record<string, BrowseTimeRecord> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, BrowseTimeRecord> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v && typeof v === "object") {
      out[k] = { ...v };
    }
  }
  return out;
}

const DEFAULT_WORKSPACES: Workspace[] = [
  {
    id: "ws-general",
    name: "General",
    accentHex: "#8b5cf6",
    isolatedSession: true,
    setupCompleted: true,
    sessionMode: "isolated",
  },
  {
    id: "ws-research",
    name: "Research",
    accentHex: "#3b82f6",
    isolatedSession: true,
    setupCompleted: false,
  },
  {
    id: "ws-work",
    name: "Engineering",
    accentHex: "#10b981",
    isolatedSession: true,
    setupCompleted: false,
  },
];

interface StoredGlobalPayload {
  activeWorkspaceId: string;
  blockedTotal: number;
  persistedTabs: PersistedTabRecord[];
  persistedTabGroups: PersistedTabGroupRecord[];
  activeTabIndexByWorkspace: Record<string, number>;
  agentVisits: AgentVisitEntry[];
  pendingRateAlerts: Array<{ text: string; timestamp: string }>;
  extensionPaths: string[];
  pinnedExtensionIds: string[];
  installedApps: InstalledWebApp[];
  spotifyTokens: SpotifyStoredTokens | null;
  googleAccounts: GoogleProfileAccount[];
  activeGoogleAccountId: string | null;
}

interface StoredSettingsPayload {
  settings: BrowserSettings;
  workspaceSettings: Record<string, BrowserSettings>;
}

const ALL_CORE_DOMAINS = [
  "global",
  "settings",
  "workspaces",
  "downloads",
] as const;

export class AppStore {
  private readonly dataDir: string;
  private readonly legacyJsonPath: string;
  private readonly legacyBackupPath: string;
  private readonly secretStorage?: SafeStorageLike | null;
  private readonly ephemeral: boolean;
  private readonly initialSettings?: Partial<BrowserSettings>;
  private readonly injectedDatabase?: VizzardDatabasePort;
  private data: PersistedAppData;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private dirtyDomains = new Set<string>();
  private closed = false;
  private migrationStatus: StorageMigrationStatus = {
    schemaVersion: 0,
    appliedCount: 0,
    migratedLegacyJson: false,
  };

  constructor(
    dataDir: string,
    opts?: {
      safeStorage?: SafeStorageLike | null;
      ephemeral?: boolean;
      initialSettings?: Partial<BrowserSettings>;
      database?: VizzardDatabasePort;
    },
  ) {
    this.dataDir = dataDir;
    this.ephemeral = Boolean(opts?.ephemeral);
    this.initialSettings = opts?.initialSettings;
    this.injectedDatabase = opts?.database;
    this.secretStorage = opts?.safeStorage;
    this.legacyJsonPath = path.join(dataDir, "vizzard-store.json");
    this.legacyBackupPath = path.join(dataDir, "vizzard-store.json.migrated.bak");

    if (!this.ephemeral) {
      fs.mkdirSync(dataDir, { recursive: true });
    }

    this.data = this.loadOrInit();
  }

  private buildDefaultData(initialOverride?: Partial<BrowserSettings>): PersistedAppData {
    const initialWsId = DEFAULT_WORKSPACES[0].id;
    const initialSettings = cloneSettings(
      { welcomeStoryCompleted: false, ...(initialOverride ?? {}) },
      this.secretStorage,
    );
    return {
      settings: initialSettings,
      workspaceSettings: { [initialWsId]: cloneSettings(initialSettings, this.secretStorage) },
      workspaces: DEFAULT_WORKSPACES.map((w) => ({ ...w })),
      activeWorkspaceId: initialWsId,
      bookmarks: [],
      workspaceBookmarks: {},
      history: [],
      workspaceHistory: {},
      downloads: [],
      blockedTotal: 0,
      agentVisits: [],
      pendingRateAlerts: [],
      browseTime: {},
      workspaceBrowseTime: {},
      persistedTabs: [],
      persistedTabGroups: [],
      activeTabIndexByWorkspace: {},
      workspaceFavorites: {},
      workspaceSavedSessions: {},
      workspaceSitePermissions: {},
      spotifyTokens: null,
      googleAccounts: [],
      activeGoogleAccountId: null,
    };
  }

  private normalizeParsedLegacyData(parsed: Partial<PersistedAppData>): PersistedAppData {
    const legacySettings = cloneSettings(parsed.settings, this.secretStorage);
    const persistedTabs: PersistedTabRecord[] = Array.isArray(parsed.persistedTabs)
      ? parsed.persistedTabs.filter(
          (t): t is PersistedTabRecord =>
            Boolean(
              t &&
                typeof t.url === "string" &&
                typeof t.workspaceId === "string" &&
                !isIncognitoWorkspace(t.workspaceId),
            ),
        )
      : [];
    const rawWorkspaces =
      Array.isArray(parsed.workspaces) && parsed.workspaces.length > 0
        ? parsed.workspaces.filter((w) => !isIncognitoWorkspace(w.id))
        : DEFAULT_WORKSPACES.map((w) => ({ ...w }));
    if (rawWorkspaces.length === 0) {
      rawWorkspaces.unshift({ ...DEFAULT_WORKSPACES[0] });
    }
    const activeWorkspaceId =
      parsed.activeWorkspaceId &&
      !isIncognitoWorkspace(parsed.activeWorkspaceId) &&
      rawWorkspaces.some((w) => w.id === parsed.activeWorkspaceId)
        ? parsed.activeWorkspaceId
        : rawWorkspaces[0].id;

    const workspaces: Workspace[] = rawWorkspaces.map((w) => {
      const isGeneral = w.id === "ws-general";
      const hasTabs = persistedTabs.some((t) => t.workspaceId === w.id);
      const setupCompleted = isGeneral
        ? true
        : typeof w.setupCompleted === "boolean"
          ? w.setupCompleted
          : w.id === activeWorkspaceId || hasTabs;
      return {
        ...w,
        isolatedSession: w.isolatedSession !== false,
        setupCompleted,
        sessionMode: w.sessionMode ?? (setupCompleted ? "isolated" : undefined),
      };
    });

    const workspaceSettings: Record<string, BrowserSettings> = {};
    if (parsed.workspaceSettings && typeof parsed.workspaceSettings === "object") {
      for (const [wsId, wsSet] of Object.entries(parsed.workspaceSettings)) {
        workspaceSettings[wsId] = cloneSettings(wsSet, this.secretStorage);
      }
    }
    if (!workspaceSettings[activeWorkspaceId]) {
      workspaceSettings[activeWorkspaceId] = cloneSettings(legacySettings, this.secretStorage);
    }

    const legacyBookmarks = cloneBookmarks(parsed.bookmarks);
    const workspaceBookmarks: Record<string, BookmarkRecord[]> = {};
    if (parsed.workspaceBookmarks && typeof parsed.workspaceBookmarks === "object") {
      for (const [wsId, list] of Object.entries(parsed.workspaceBookmarks)) {
        workspaceBookmarks[wsId] = cloneBookmarks(list);
      }
    } else if (legacyBookmarks.length > 0) {
      workspaceBookmarks[activeWorkspaceId] = legacyBookmarks;
    }

    const legacyHistory = cloneHistory(parsed.history);
    const workspaceHistory: Record<string, HistoryRecord[]> = {};
    if (parsed.workspaceHistory && typeof parsed.workspaceHistory === "object") {
      for (const [wsId, list] of Object.entries(parsed.workspaceHistory)) {
        workspaceHistory[wsId] = cloneHistory(list);
      }
    } else if (legacyHistory.length > 0) {
      workspaceHistory[activeWorkspaceId] = legacyHistory;
    }

    const legacyBrowseTime = cloneBrowseTime(parsed.browseTime);
    const workspaceBrowseTime: Record<string, Record<string, BrowseTimeRecord>> = {};
    if (parsed.workspaceBrowseTime && typeof parsed.workspaceBrowseTime === "object") {
      for (const [wsId, rec] of Object.entries(parsed.workspaceBrowseTime)) {
        workspaceBrowseTime[wsId] = cloneBrowseTime(rec);
      }
    } else if (Object.keys(legacyBrowseTime).length > 0) {
      workspaceBrowseTime[activeWorkspaceId] = legacyBrowseTime;
    }

    const activeTabIndexByWorkspace: Record<string, number> =
      parsed.activeTabIndexByWorkspace && typeof parsed.activeTabIndexByWorkspace === "object"
        ? { ...parsed.activeTabIndexByWorkspace }
        : {};

    return {
      settings: workspaceSettings[activeWorkspaceId],
      workspaceSettings,
      workspaces,
      activeWorkspaceId,
      bookmarks: workspaceBookmarks[activeWorkspaceId] ?? [],
      workspaceBookmarks,
      history: workspaceHistory[activeWorkspaceId] ?? [],
      workspaceHistory,
      downloads: Array.isArray(parsed.downloads) ? parsed.downloads : [],
      blockedTotal: typeof parsed.blockedTotal === "number" ? parsed.blockedTotal : 0,
      agentVisits: Array.isArray(parsed.agentVisits) ? parsed.agentVisits : [],
      pendingRateAlerts: Array.isArray(parsed.pendingRateAlerts)
        ? parsed.pendingRateAlerts
        : [],
      browseTime: workspaceBrowseTime[activeWorkspaceId] ?? {},
      workspaceBrowseTime,
      persistedTabs,
      persistedTabGroups: Array.isArray(parsed.persistedTabGroups)
        ? parsed.persistedTabGroups
        : [],
      activeTabIndexByWorkspace,
      workspaceFavorites:
        parsed.workspaceFavorites && typeof parsed.workspaceFavorites === "object"
          ? parsed.workspaceFavorites
          : {},
      workspaceSavedSessions:
        parsed.workspaceSavedSessions && typeof parsed.workspaceSavedSessions === "object"
          ? parsed.workspaceSavedSessions
          : {},
      workspaceSitePermissions:
        parsed.workspaceSitePermissions && typeof parsed.workspaceSitePermissions === "object"
          ? parsed.workspaceSitePermissions
          : {},
      extensionPaths: Array.isArray(parsed.extensionPaths) ? [...parsed.extensionPaths] : undefined,
      pinnedExtensionIds: Array.isArray(parsed.pinnedExtensionIds)
        ? [...parsed.pinnedExtensionIds]
        : undefined,
      installedApps: Array.isArray(parsed.installedApps) ? [...parsed.installedApps] : undefined,
      spotifyTokens:
        parsed.spotifyTokens && typeof parsed.spotifyTokens === "object"
          ? {
              ...parsed.spotifyTokens,
              accessToken: decryptSecretField(
                parsed.spotifyTokens.accessToken || "",
                this.secretStorage,
              ),
              refreshToken: decryptSecretField(
                parsed.spotifyTokens.refreshToken || "",
                this.secretStorage,
              ),
            }
          : null,
      googleAccounts: Array.isArray(parsed.googleAccounts)
        ? parsed.googleAccounts
            .filter(
              (a): a is GoogleProfileAccount =>
                Boolean(a && typeof a.id === "string" && typeof a.email === "string" && a.email.includes("@")),
            )
            .map((a) => ({ ...a }))
        : [],
      activeGoogleAccountId:
        typeof parsed.activeGoogleAccountId === "string" ? parsed.activeGoogleAccountId : null,
    };
  }

  private withDatabase<T>(fn: (db: VizzardDatabasePort) => T): T {
    if (this.injectedDatabase) {
      return fn(this.injectedDatabase);
    }
    const db = openVizzardDatabase({ dataDir: this.dataDir });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  private collectAllDomainKeys(data: PersistedAppData): string[] {
    const keys = new Set<string>(ALL_CORE_DOMAINS);
    const wsIds = new Set<string>([
      ...data.workspaces.map((w) => w.id),
      ...Object.keys(data.workspaceBookmarks),
      ...Object.keys(data.workspaceHistory),
      ...Object.keys(data.workspaceBrowseTime),
      ...Object.keys(data.workspaceFavorites),
      ...Object.keys(data.workspaceSavedSessions),
      ...Object.keys(data.workspaceSitePermissions),
    ]);
    for (const wsId of wsIds) {
      if (!wsId || isIncognitoWorkspace(wsId)) continue;
      keys.add(`bookmarks:${wsId}`);
      keys.add(`history:${wsId}`);
      keys.add(`browse_time:${wsId}`);
      keys.add(`favorites:${wsId}`);
      keys.add(`saved_sessions:${wsId}`);
      keys.add(`site_permissions:${wsId}`);
    }
    return [...keys];
  }

  private serializeDomainPayload(domainKey: string, data: PersistedAppData): string {
    if (domainKey === "global") {
      const globalPayload: StoredGlobalPayload = {
        activeWorkspaceId: data.activeWorkspaceId,
        blockedTotal: data.blockedTotal,
        persistedTabs: data.persistedTabs,
        persistedTabGroups: data.persistedTabGroups,
        activeTabIndexByWorkspace: data.activeTabIndexByWorkspace,
        agentVisits: data.agentVisits,
        pendingRateAlerts: data.pendingRateAlerts,
        extensionPaths: data.extensionPaths ?? [],
        pinnedExtensionIds: data.pinnedExtensionIds ?? [],
        installedApps: data.installedApps ?? [],
        spotifyTokens: data.spotifyTokens
          ? {
              ...data.spotifyTokens,
              accessToken: encryptSecretField(
                data.spotifyTokens.accessToken,
                this.secretStorage,
              ),
              refreshToken: encryptSecretField(
                data.spotifyTokens.refreshToken,
                this.secretStorage,
              ),
            }
          : null,
        googleAccounts: data.googleAccounts ?? [],
        activeGoogleAccountId: data.activeGoogleAccountId ?? null,
      };
      return JSON.stringify(globalPayload);
    }

    if (domainKey === "settings") {
      const encryptedWorkspaceSettings: Record<string, BrowserSettings> = {};
      for (const [wsId, wsSet] of Object.entries(data.workspaceSettings)) {
        encryptedWorkspaceSettings[wsId] = {
          ...wsSet,
          ai: {
            ...wsSet.ai,
            apiKey: encryptSecretField(wsSet.ai.apiKey, this.secretStorage),
            backups: Array.isArray(wsSet.ai.backups)
              ? wsSet.ai.backups.map((b) => ({
                  ...b,
                  apiKey: typeof b.apiKey === "string" ? encryptSecretField(b.apiKey, this.secretStorage) : b.apiKey,
                }))
              : [],
          },
        };
      }
      const settingsPayload: StoredSettingsPayload = {
        settings: {
          ...data.settings,
          ai: {
            ...data.settings.ai,
            apiKey: encryptSecretField(data.settings.ai.apiKey, this.secretStorage),
            backups: Array.isArray(data.settings.ai.backups)
              ? data.settings.ai.backups.map((b) => ({
                  ...b,
                  apiKey: typeof b.apiKey === "string" ? encryptSecretField(b.apiKey, this.secretStorage) : b.apiKey,
                }))
              : [],
          },
        },
        workspaceSettings: encryptedWorkspaceSettings,
      };
      return JSON.stringify(settingsPayload);
    }

    if (domainKey === "workspaces") {
      return JSON.stringify(data.workspaces);
    }

    if (domainKey === "downloads") {
      return JSON.stringify(data.downloads);
    }

    const colon = domainKey.indexOf(":");
    if (colon > 0) {
      const prefix = domainKey.slice(0, colon);
      const wsId = domainKey.slice(colon + 1);
      switch (prefix) {
        case "bookmarks":
          return JSON.stringify(data.workspaceBookmarks[wsId] ?? []);
        case "history":
          return JSON.stringify(data.workspaceHistory[wsId] ?? []);
        case "browse_time":
          return JSON.stringify(data.workspaceBrowseTime[wsId] ?? {});
        case "favorites":
          return JSON.stringify(data.workspaceFavorites[wsId] ?? []);
        case "saved_sessions":
          return JSON.stringify(data.workspaceSavedSessions[wsId] ?? []);
        case "site_permissions":
          return JSON.stringify(data.workspaceSitePermissions[wsId] ?? {});
      }
    }

    return "{}";
  }

  private writeDomainToTx(
    tx: DatabaseClientPort,
    domainKey: string,
    data: PersistedAppData,
    nowIso: string,
  ): void {
    const payloadJson = this.serializeDomainPayload(domainKey, data);
    tx.run(
      `INSERT INTO browser_store_domains(domain_key, payload_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(domain_key) DO UPDATE SET
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at`,
      domainKey,
      payloadJson,
      nowIso,
    );

    if (domainKey === "workspaces") {
      tx.run("DELETE FROM browser_workspaces");
      data.workspaces.forEach((ws, idx) => {
        tx.run(
          `INSERT INTO browser_workspaces(
             id, sort_order, name, accent_hex, isolated_session,
             setup_completed, session_mode, synced_from_workspace_id, is_active
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ws.id,
          idx,
          ws.name,
          ws.accentHex,
          ws.isolatedSession === false ? 0 : 1,
          ws.setupCompleted ? 1 : 0,
          ws.sessionMode ?? null,
          ws.syncedFromWorkspaceId ?? null,
          ws.id === data.activeWorkspaceId ? 1 : 0,
        );
      });
    } else if (domainKey === "downloads") {
      tx.run("DELETE FROM browser_downloads");
      data.downloads.forEach((d, idx) => {
        tx.run(
          "INSERT INTO browser_downloads(id, sort_order, payload_json, updated_at) VALUES (?, ?, ?, ?)",
          d.id,
          idx,
          JSON.stringify(d),
          d.startedAt ?? Date.now(),
        );
      });
    } else if (domainKey.startsWith("bookmarks:")) {
      const wsId = domainKey.slice("bookmarks:".length);
      tx.run("DELETE FROM browser_bookmarks WHERE workspace_id = ?", wsId);
      const list = data.workspaceBookmarks[wsId] ?? [];
      list.forEach((b, idx) => {
        tx.run(
          `INSERT INTO browser_bookmarks(
             id, workspace_id, sort_order, url, title, folder, pinned_to_speed_dial, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          b.id,
          wsId,
          idx,
          b.url,
          b.title,
          b.folder ?? null,
          b.pinnedToSpeedDial ? 1 : 0,
          b.createdAt,
        );
      });
    } else if (domainKey.startsWith("history:")) {
      const wsId = domainKey.slice("history:".length);
      tx.run("DELETE FROM browser_history WHERE workspace_id = ?", wsId);
      const list = data.workspaceHistory[wsId] ?? [];
      list.forEach((h, idx) => {
        tx.run(
          `INSERT INTO browser_history(id, workspace_id, sort_order, url, title, visited_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          h.id,
          wsId,
          idx,
          h.url,
          h.title,
          h.visitedAt,
        );
      });
    }
  }

  private readDataFromDatabase(db: VizzardDatabasePort): PersistedAppData | null {
    const rows = db.primary.all<{ domain_key: string; payload_json: string }>(
      "SELECT domain_key, payload_json FROM browser_store_domains",
    );
    if (rows.length === 0) return null;

    const byKey = new Map<string, string>();
    for (const row of rows) {
      byKey.set(row.domain_key, row.payload_json);
    }

    const globalRaw = byKey.get("global");
    const settingsRaw = byKey.get("settings");
    const workspacesRaw = byKey.get("workspaces");
    if (!globalRaw || !settingsRaw || !workspacesRaw) return null;

    const globalParsed = JSON.parse(globalRaw) as Partial<StoredGlobalPayload>;
    const settingsParsed = JSON.parse(settingsRaw) as Partial<StoredSettingsPayload>;
    const workspacesParsed = JSON.parse(workspacesRaw) as Workspace[];

    const workspaceBookmarks: Record<string, BookmarkRecord[]> = {};
    const workspaceHistory: Record<string, HistoryRecord[]> = {};
    const workspaceBrowseTime: Record<string, Record<string, BrowseTimeRecord>> = {};
    const workspaceFavorites: Record<string, WorkspaceFavorite[]> = {};
    const workspaceSavedSessions: Record<string, SavedSessionCollection[]> = {};
    const workspaceSitePermissions: Record<
      string,
      Record<string, Partial<Record<SitePermissionKind, PermissionDecision>>>
    > = {};

    for (const [k, raw] of byKey.entries()) {
      const colon = k.indexOf(":");
      if (colon <= 0) continue;
      const prefix = k.slice(0, colon);
      const wsId = k.slice(colon + 1);
      switch (prefix) {
        case "bookmarks":
          workspaceBookmarks[wsId] = JSON.parse(raw) as BookmarkRecord[];
          break;
        case "history":
          workspaceHistory[wsId] = JSON.parse(raw) as HistoryRecord[];
          break;
        case "browse_time":
          workspaceBrowseTime[wsId] = JSON.parse(raw) as Record<string, BrowseTimeRecord>;
          break;
        case "favorites":
          workspaceFavorites[wsId] = JSON.parse(raw) as WorkspaceFavorite[];
          break;
        case "saved_sessions":
          workspaceSavedSessions[wsId] = JSON.parse(raw) as SavedSessionCollection[];
          break;
        case "site_permissions":
          workspaceSitePermissions[wsId] = JSON.parse(raw) as Record<
            string,
            Partial<Record<SitePermissionKind, PermissionDecision>>
          >;
          break;
      }
    }

    const downloadsRaw = byKey.get("downloads");
    return this.normalizeParsedLegacyData({
      settings: settingsParsed.settings,
      workspaceSettings: settingsParsed.workspaceSettings,
      workspaces: workspacesParsed,
      activeWorkspaceId: globalParsed.activeWorkspaceId,
      blockedTotal: globalParsed.blockedTotal,
      persistedTabs: globalParsed.persistedTabs,
      persistedTabGroups: globalParsed.persistedTabGroups,
      activeTabIndexByWorkspace: globalParsed.activeTabIndexByWorkspace,
      agentVisits: globalParsed.agentVisits,
      pendingRateAlerts: globalParsed.pendingRateAlerts,
      extensionPaths: globalParsed.extensionPaths,
      pinnedExtensionIds: globalParsed.pinnedExtensionIds,
      installedApps: globalParsed.installedApps,
      spotifyTokens: globalParsed.spotifyTokens,
      googleAccounts: globalParsed.googleAccounts,
      activeGoogleAccountId: globalParsed.activeGoogleAccountId,
      downloads: downloadsRaw ? (JSON.parse(downloadsRaw) as DownloadRecord[]) : [],
      workspaceBookmarks,
      workspaceHistory,
      workspaceBrowseTime,
      workspaceFavorites,
      workspaceSavedSessions,
      workspaceSitePermissions,
    });
  }

  private archiveLegacyJson(): void {
    try {
      if (!fs.existsSync(this.legacyJsonPath)) return;
      if (fs.existsSync(this.legacyBackupPath)) {
        fs.unlinkSync(this.legacyJsonPath);
        return;
      }
      fs.renameSync(this.legacyJsonPath, this.legacyBackupPath);
    } catch {
      try {
        if (fs.existsSync(this.legacyJsonPath) && !fs.existsSync(this.legacyBackupPath)) {
          fs.copyFileSync(this.legacyJsonPath, this.legacyBackupPath);
          fs.unlinkSync(this.legacyJsonPath);
        }
      } catch {
        // Non-fatal backup move error; SQLite meta flag still prevents double import
      }
    }
  }

  private loadOrInit(): PersistedAppData {
    if (this.ephemeral) {
      return this.buildDefaultData(this.initialSettings);
    }

    return this.withDatabase((db) => {
      const schemaVersion = db.schemaVersion;
      const migratedRow = db.primary.get<{ value: string }>(
        "SELECT value FROM browser_store_meta WHERE key = 'legacy_json_migrated_at'",
      );

      // 1. Existing SQLite store takes precedence once populated
      const fromSql = this.readDataFromDatabase(db);
      if (fromSql) {
        this.migrationStatus = {
          schemaVersion,
          appliedCount: 0,
          migratedLegacyJson: Boolean(migratedRow),
          legacyBackupPath: fs.existsSync(this.legacyBackupPath)
            ? this.legacyBackupPath
            : undefined,
        };
        return fromSql;
      }

      // 2. Atomic one-time migration from legacy vizzard-store.json -> SQLite
      let migratedLegacy = false;
      let initialData: PersistedAppData | null = null;
      if (!migratedRow && fs.existsSync(this.legacyJsonPath)) {
        try {
          const parsed = JSON.parse(
            fs.readFileSync(this.legacyJsonPath, "utf8"),
          ) as Partial<PersistedAppData>;
          initialData = this.normalizeParsedLegacyData(parsed);
          migratedLegacy = true;
        } catch {
          initialData = null;
        }
      }

      const resolved = initialData ?? this.buildDefaultData(this.initialSettings);
      const nowIso = new Date().toISOString();
      const domainKeys = this.collectAllDomainKeys(resolved);

      db.transactionSync((tx) => {
        for (const key of domainKeys) {
          this.writeDomainToTx(tx, key, resolved, nowIso);
        }
        if (migratedLegacy) {
          tx.run(
            `INSERT INTO browser_store_meta(key, value, updated_at)
             VALUES ('legacy_json_migrated_at', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
            nowIso,
            nowIso,
          );
        }
      }, "immediate");

      if (migratedLegacy) {
        this.archiveLegacyJson();
      }

      this.migrationStatus = {
        schemaVersion,
        appliedCount: domainKeys.length,
        migratedLegacyJson: migratedLegacy,
        legacyBackupPath: migratedLegacy && fs.existsSync(this.legacyBackupPath)
          ? this.legacyBackupPath
          : undefined,
      };
      return resolved;
    });
  }

  private resolveWorkspaceId(workspaceId?: string): string {
    return workspaceId || this.data.activeWorkspaceId;
  }

  private syncActiveMirrors(): void {
    const activeId = this.data.activeWorkspaceId;
    this.data.settings = this.getSettings(activeId);
    this.data.bookmarks = this.getBookmarks(activeId);
    this.data.history = this.getHistory(activeId);
    this.data.browseTime = this.getBrowseTime(activeId);
  }

  isSqlBacked(): boolean {
    return !this.ephemeral || Boolean(this.injectedDatabase);
  }

  getMigrationStatus(): StorageMigrationStatus {
    return { ...this.migrationStatus };
  }

  /**
   * Full-text search across workspace browsing history powered by `browser_history_fts`.
   */
  searchHistory(query: string, workspaceId?: string, limit = 25): HistoryRecord[] {
    const clean = query.trim();
    if (!clean) return [];
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return [];
    const capped = Math.max(1, Math.min(200, Math.floor(limit)));

    if (this.ephemeral && !this.injectedDatabase) {
      const lower = clean.toLowerCase();
      return this.getHistory(wsId)
        .filter((h) => h.title.toLowerCase().includes(lower) || h.url.toLowerCase().includes(lower))
        .slice(0, capped);
    }

    return this.withDatabase((db) =>
      searchHistoryFts(db.primary, wsId, clean, capped),
    );
  }

  getSettings(workspaceId?: string): BrowserSettings {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) {
      const base = this.data.workspaceSettings[this.data.activeWorkspaceId] ?? this.data.settings;
      return {
        ...cloneSettings(base),
        theme: "dark",
      };
    }
    if (!this.data.workspaceSettings[wsId]) {
      this.data.workspaceSettings[wsId] = cloneSettings();
    }
    const wsSettings = this.data.workspaceSettings[wsId];
    if (!wsSettings.ai.apiKey?.trim()) {
      const targetProvider = wsSettings.ai.provider;
      const fallbackKey =
        (this.data.workspaceSettings["ws-general"]?.ai.provider === targetProvider
          ? this.data.workspaceSettings["ws-general"]?.ai.apiKey
          : "") ||
        (this.data.settings?.ai.provider === targetProvider ? this.data.settings.ai.apiKey : "") ||
        Object.values(this.data.workspaceSettings).find(
          (s) => s?.ai?.provider === targetProvider && Boolean(s.ai.apiKey?.trim()),
        )?.ai.apiKey ||
        "";
      if (fallbackKey.trim()) {
        return {
          ...wsSettings,
          ai: {
            ...wsSettings.ai,
            apiKey: fallbackKey,
          },
        };
      }
    }
    return wsSettings;
  }

  updateSettings(
    patch: Partial<BrowserSettings>,
    workspaceId?: string,
    opts?: { persist?: boolean },
  ): BrowserSettings {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const current = this.getSettings(wsId);
    const updated: BrowserSettings = {
      ...current,
      ...patch,
      adBlockExceptedSites: Array.isArray(patch.adBlockExceptedSites)
        ? [...patch.adBlockExceptedSites]
        : current.adBlockExceptedSites,
      websiteZoom: patch.websiteZoom ? { ...patch.websiteZoom } : current.websiteZoom,
      ownerProfile:
        patch.ownerProfile !== undefined
          ? patch.ownerProfile
            ? { ...(current.ownerProfile ?? {}), ...patch.ownerProfile }
            : undefined
          : current.ownerProfile,
      routines: Array.isArray(patch.routines)
        ? patch.routines.map((r) => ({ ...r }))
        : current.routines,
      artifacts: Array.isArray(patch.artifacts)
        ? patch.artifacts.map((a) => ({ ...a }))
        : current.artifacts,
      ai: patch.ai ? { ...current.ai, ...patch.ai } : current.ai,
    };
    if (isIncognitoWorkspace(wsId)) {
      return updated;
    }
    this.data.workspaceSettings[wsId] = updated;
    if (wsId === this.data.activeWorkspaceId) {
      this.data.settings = updated;
    }
    if (opts?.persist !== false) {
      this.scheduleFlush("settings");
    }
    return updated;
  }

  getWorkspaces(): { workspaces: Workspace[]; activeWorkspaceId: string } {
    return {
      workspaces: this.data.workspaces,
      activeWorkspaceId: this.data.activeWorkspaceId,
    };
  }

  getWorkspace(workspaceId: string): Workspace | undefined {
    return this.data.workspaces.find((w) => w.id === workspaceId);
  }

  createWorkspace(name: string, accentHex: string): Workspace {
    const ws: Workspace = {
      id: `ws-${crypto.randomUUID().slice(0, 8)}`,
      name: name.trim() || "Workspace",
      accentHex: accentHex || "#8b5cf6",
      isolatedSession: true,
      setupCompleted: false,
    };
    this.data.workspaces.push(ws);
    this.data.activeWorkspaceId = ws.id;
    this.syncActiveMirrors();
    this.scheduleFlush("workspaces", "global", "settings");
    return ws;
  }

  selectWorkspace(workspaceId: string): boolean {
    if (!this.data.workspaces.some((w) => w.id === workspaceId)) return false;
    this.data.activeWorkspaceId = workspaceId;
    this.syncActiveMirrors();
    this.scheduleFlush("global", "workspaces", "settings");
    return true;
  }

  renameWorkspace(workspaceId: string, newName: string): Workspace | null {
    if (typeof newName !== "string") return null;
    const ws = this.data.workspaces.find((w) => w.id === workspaceId);
    const cleaned = newName.trim().slice(0, 40);
    if (!ws || !cleaned) return null;
    ws.name = cleaned;
    this.scheduleFlush("workspaces", "global");
    return { ...ws };
  }

  deleteWorkspace(workspaceId: string): { ok: boolean; newActiveId: string | null } {
    const idx = this.data.workspaces.findIndex((w) => w.id === workspaceId);
    if (idx < 0) return { ok: false, newActiveId: null };
    if (this.data.workspaces.length <= 1) return { ok: false, newActiveId: null };
    this.data.workspaces.splice(idx, 1);
    let newActiveId: string | null = null;
    if (this.data.activeWorkspaceId === workspaceId) {
      const next = this.data.workspaces[Math.min(idx, this.data.workspaces.length - 1)];
      if (next) {
        this.data.activeWorkspaceId = next.id;
        newActiveId = next.id;
      }
    }
    this.syncActiveMirrors();
    this.scheduleFlush("workspaces", "global", "settings");
    return { ok: true, newActiveId };
  }

  markWorkspaceIsolated(workspaceId: string, resetData = true): Workspace | null {
    const idx = this.data.workspaces.findIndex((w) => w.id === workspaceId);
    if (idx < 0) return null;
    const updated: Workspace = {
      ...this.data.workspaces[idx],
      isolatedSession: true,
      setupCompleted: true,
      sessionMode: "isolated",
      syncedFromWorkspaceId: undefined,
    };
    this.data.workspaces[idx] = updated;
    if (resetData) {
      this.data.workspaceSettings[workspaceId] = cloneSettings({
        welcomeStoryCompleted: false,
      });
      this.data.workspaceBookmarks[workspaceId] = [];
      this.data.workspaceHistory[workspaceId] = [];
      this.data.workspaceBrowseTime[workspaceId] = {};
      this.data.workspaceFavorites[workspaceId] = [];
      this.data.workspaceSitePermissions[workspaceId] = {};
    } else if (!this.data.workspaceSettings[workspaceId]) {
      this.data.workspaceSettings[workspaceId] = cloneSettings({
        welcomeStoryCompleted: false,
      });
    }
    if (workspaceId === this.data.activeWorkspaceId) {
      this.syncActiveMirrors();
    }
    this.scheduleFlush(
      "workspaces",
      "settings",
      `bookmarks:${workspaceId}`,
      `history:${workspaceId}`,
      `browse_time:${workspaceId}`,
      `favorites:${workspaceId}`,
      `site_permissions:${workspaceId}`,
    );
    return updated;
  }

  syncWorkspaceSettingsAndData(sourceWorkspaceId: string, targetWorkspaceId: string): Workspace | null {
    const targetIdx = this.data.workspaces.findIndex((w) => w.id === targetWorkspaceId);
    if (targetIdx < 0) return null;
    if (!this.data.workspaces.some((w) => w.id === sourceWorkspaceId)) return null;

    const sourceSettings = this.getSettings(sourceWorkspaceId);
    const clonedSyncedSettings = cloneSettings(sourceSettings);
    clonedSyncedSettings.welcomeStoryCompleted =
      sourceSettings.welcomeStoryCompleted ?? true;
    this.data.workspaceSettings[targetWorkspaceId] = clonedSyncedSettings;
    this.data.workspaceBookmarks[targetWorkspaceId] = cloneBookmarks(
      this.getBookmarks(sourceWorkspaceId),
    );
    this.data.workspaceHistory[targetWorkspaceId] = cloneHistory(
      this.getHistory(sourceWorkspaceId),
    );
    this.data.workspaceBrowseTime[targetWorkspaceId] = cloneBrowseTime(
      this.getBrowseTime(sourceWorkspaceId),
    );
    this.data.workspaceFavorites[targetWorkspaceId] = this.getFavorites(sourceWorkspaceId).map(
      (f) => ({ ...f, pinnedTabId: undefined }),
    );
    const srcPerms = this.getSitePermissions(sourceWorkspaceId);
    const clonedPerms: Record<string, Partial<Record<SitePermissionKind, PermissionDecision>>> = {};
    for (const [origin, map] of Object.entries(srcPerms)) {
      clonedPerms[origin] = { ...map };
    }
    this.data.workspaceSitePermissions[targetWorkspaceId] = clonedPerms;

    const updated: Workspace = {
      ...this.data.workspaces[targetIdx],
      isolatedSession: true,
      setupCompleted: true,
      sessionMode: "synced",
      syncedFromWorkspaceId: sourceWorkspaceId,
    };
    this.data.workspaces[targetIdx] = updated;
    if (targetWorkspaceId === this.data.activeWorkspaceId) {
      this.syncActiveMirrors();
    }
    this.scheduleFlush(
      "workspaces",
      "settings",
      `bookmarks:${targetWorkspaceId}`,
      `history:${targetWorkspaceId}`,
      `browse_time:${targetWorkspaceId}`,
      `favorites:${targetWorkspaceId}`,
      `site_permissions:${targetWorkspaceId}`,
    );
    return updated;
  }

  getPersistedTabs(): {
    tabs: PersistedTabRecord[];
    tabGroups: PersistedTabGroupRecord[];
    activeTabIndexByWorkspace: Record<string, number>;
  } {
    return {
      tabs: this.data.persistedTabs ?? [],
      tabGroups: this.data.persistedTabGroups ?? [],
      activeTabIndexByWorkspace: this.data.activeTabIndexByWorkspace ?? {},
    };
  }

  setPersistedTabs(
    tabs: PersistedTabRecord[],
    activeTabIndexByWorkspace: Record<string, number>,
    tabGroups: PersistedTabGroupRecord[] = [],
  ): void {
    this.data.persistedTabs = tabs
      .filter((t) => !isIncognitoWorkspace(t.workspaceId))
      .map((t) => ({ ...t }));
    this.data.persistedTabGroups = tabGroups
      .filter((g) => !isIncognitoWorkspace(g.workspaceId))
      .map((g) => ({
        ...g,
        tabIndices: [...g.tabIndices],
        ratios: { ...g.ratios },
      }));
    const filteredActiveIndex = { ...activeTabIndexByWorkspace };
    delete filteredActiveIndex[INCOGNITO_WORKSPACE_ID];
    this.data.activeTabIndexByWorkspace = filteredActiveIndex;
    this.scheduleFlush("global");
  }

  getSavedSessions(workspaceId?: string): SavedSessionCollection[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return [];
    if (!this.data.workspaceSavedSessions[wsId]) {
      this.data.workspaceSavedSessions[wsId] = [];
    }
    return this.data.workspaceSavedSessions[wsId];
  }

  saveSessionCollection(
    workspaceId: string,
    input: {
      name: string;
      tabs: Array<{ url: string; title: string; faviconUrl?: string }>;
      groups?: SavedSessionCollection["groups"];
    },
  ): SavedSessionCollection {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const list = this.getSavedSessions(wsId);
    const created: SavedSessionCollection = {
      id: `sess-${crypto.randomUUID().slice(0, 8)}`,
      workspaceId: wsId,
      name: input.name.trim() || `Session ${list.length + 1}`,
      createdAt: Date.now(),
      tabs: input.tabs.map((t) => ({ ...t })),
      groups: input.groups?.map((g) => ({
        ...g,
        tabIndices: [...g.tabIndices],
        ratios: { ...g.ratios },
      })),
    };
    if (isIncognitoWorkspace(wsId)) return created;
    list.unshift(created);
    if (list.length > 40) list.length = 40;
    this.scheduleFlush(`saved_sessions:${wsId}`);
    return created;
  }

  deleteSavedSession(workspaceId: string, collectionId: string): SavedSessionCollection[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const next = this.getSavedSessions(wsId).filter((s) => s.id !== collectionId);
    this.data.workspaceSavedSessions[wsId] = next;
    this.scheduleFlush(`saved_sessions:${wsId}`);
    return next;
  }

  getBookmarks(workspaceId?: string): BookmarkRecord[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) {
      return this.data.workspaceBookmarks[this.data.activeWorkspaceId] ?? [];
    }
    if (!this.data.workspaceBookmarks[wsId]) {
      this.data.workspaceBookmarks[wsId] = [];
    }
    return this.data.workspaceBookmarks[wsId];
  }

  toggleBookmark(
    url: string,
    title: string,
    workspaceId?: string,
    folder?: string,
  ): { added: boolean; bookmarks: BookmarkRecord[] } {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) {
      return { added: false, bookmarks: this.getBookmarks(wsId) };
    }
    const list = this.getBookmarks(wsId);
    const existingIdx = list.findIndex((b) => b.url === url);
    if (existingIdx >= 0) {
      list.splice(existingIdx, 1);
      if (wsId === this.data.activeWorkspaceId) this.data.bookmarks = list;
      this.scheduleFlush(`bookmarks:${wsId}`);
      return { added: false, bookmarks: list };
    }
    list.unshift({
      id: crypto.randomUUID(),
      url,
      title: title || url,
      folder: folder?.trim() || undefined,
      createdAt: Date.now(),
    });
    if (wsId === this.data.activeWorkspaceId) this.data.bookmarks = list;
    this.scheduleFlush(`bookmarks:${wsId}`);
    return { added: true, bookmarks: list };
  }

  updateBookmark(
    url: string,
    patch: { title?: string; folder?: string; pinnedToSpeedDial?: boolean },
    workspaceId?: string,
  ): BookmarkRecord[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const list = this.getBookmarks(wsId);
    const item = list.find((b) => b.url === url);
    if (item) {
      if (typeof patch.title === "string" && patch.title.trim()) {
        item.title = patch.title.trim();
      }
      if (patch.folder !== undefined) {
        item.folder = patch.folder.trim() || undefined;
      }
      if (typeof patch.pinnedToSpeedDial === "boolean") {
        item.pinnedToSpeedDial = patch.pinnedToSpeedDial;
      }
      if (wsId === this.data.activeWorkspaceId) this.data.bookmarks = list;
      this.scheduleFlush(`bookmarks:${wsId}`);
    }
    return list;
  }

  renameBookmarkFolder(from: string, to: string, workspaceId?: string): BookmarkRecord[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const list = this.getBookmarks(wsId);
    const cleanFrom = from.trim();
    const cleanTo = to.trim() || undefined;
    let changed = false;
    for (const b of list) {
      if ((b.folder || "") === cleanFrom) {
        b.folder = cleanTo;
        changed = true;
      }
    }
    if (changed) {
      if (wsId === this.data.activeWorkspaceId) this.data.bookmarks = list;
      this.scheduleFlush(`bookmarks:${wsId}`);
    }
    return list;
  }

  importBookmarks(
    items: Array<{ url: string; title: string; folder?: string }>,
    workspaceId?: string,
  ): { added: number; bookmarks: BookmarkRecord[] } {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const list = this.getBookmarks(wsId);
    const seen = new Set(list.map((b) => b.url));
    let added = 0;
    for (const item of items) {
      const cleanUrl = (item.url || "").trim();
      if (!cleanUrl || (!cleanUrl.startsWith("http://") && !cleanUrl.startsWith("https://"))) {
        continue;
      }
      if (seen.has(cleanUrl)) continue;
      seen.add(cleanUrl);
      list.push({
        id: crypto.randomUUID(),
        url: cleanUrl,
        title: (item.title || cleanUrl).trim(),
        folder: item.folder?.trim() || undefined,
        createdAt: Date.now(),
      });
      added += 1;
    }
    if (added > 0) {
      if (wsId === this.data.activeWorkspaceId) this.data.bookmarks = list;
      this.scheduleFlush(`bookmarks:${wsId}`);
    }
    return { added, bookmarks: list };
  }

  getSitePermissions(
    workspaceId?: string,
  ): Record<string, Partial<Record<SitePermissionKind, PermissionDecision>>> {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return {};
    if (!this.data.workspaceSitePermissions[wsId]) {
      this.data.workspaceSitePermissions[wsId] = {};
    }
    return this.data.workspaceSitePermissions[wsId];
  }

  getSitePermission(
    origin: string,
    permission: SitePermissionKind,
    workspaceId?: string,
  ): PermissionDecision {
    const map = this.getSitePermissions(workspaceId);
    return map[origin]?.[permission] ?? "ask";
  }

  setSitePermission(
    origin: string,
    permission: SitePermissionKind,
    decision: PermissionDecision,
    workspaceId?: string,
  ): Record<string, Partial<Record<SitePermissionKind, PermissionDecision>>> {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return {};
    const map = this.getSitePermissions(wsId);
    if (!map[origin]) {
      map[origin] = {};
    }
    if (decision === "ask") {
      delete map[origin][permission];
      if (Object.keys(map[origin]).length === 0) {
        delete map[origin];
      }
    } else {
      map[origin][permission] = decision;
    }
    this.scheduleFlush(`site_permissions:${wsId}`);
    return map;
  }

  clearSitePermissionsForOrigin(origin: string, workspaceId?: string): void {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return;
    const map = this.getSitePermissions(wsId);
    if (map[origin]) {
      delete map[origin];
      this.scheduleFlush(`site_permissions:${wsId}`);
    }
  }

  removeBookmark(url: string, workspaceId?: string): BookmarkRecord[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return this.getBookmarks(wsId);
    const next = this.getBookmarks(wsId).filter((b) => b.url !== url);
    this.data.workspaceBookmarks[wsId] = next;
    if (wsId === this.data.activeWorkspaceId) this.data.bookmarks = next;
    this.scheduleFlush(`bookmarks:${wsId}`);
    return next;
  }

  private isInternalOrNoiseHistoryUrl(url: string): boolean {
    const lower = url.toLowerCase();
    if (lower.startsWith("about:") || lower.startsWith("vizzard:")) return true;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "file:") {
        const p = parsed.pathname.toLowerCase();
        if (p.includes("app.asar") || p.endsWith("/dist/index.html")) return true;
      }
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        const host = parsed.hostname.toLowerCase();
        const pathLower = parsed.pathname.toLowerCase();
        if (
          (host === "accounts.google.com" || host === "accounts.youtube.com") &&
          (pathLower.includes("/checkcookie") ||
            pathLower.includes("/setsid") ||
            pathLower.includes("/rotatecookies"))
        ) {
          return true;
        }
      }
    } catch {
      return true;
    }
    return false;
  }

  getHistory(workspaceId?: string): HistoryRecord[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return [];
    if (!this.data.workspaceHistory[wsId]) {
      this.data.workspaceHistory[wsId] = [];
    }
    const raw = this.data.workspaceHistory[wsId];
    const filtered = raw.filter(
      (entry) =>
        entry &&
        typeof entry.url === "string" &&
        !this.isInternalOrNoiseHistoryUrl(entry.url),
    );
    if (filtered.length !== raw.length) {
      this.data.workspaceHistory[wsId] = filtered;
      if (wsId === this.data.activeWorkspaceId) this.data.history = filtered;
      this.scheduleFlush(`history:${wsId}`);
    }
    const activeList = this.data.workspaceHistory[wsId];
    // Guarantee newest-first order so older entries are never mixed ahead of recent visits.
    activeList.sort((a, b) => (b.visitedAt || 0) - (a.visitedAt || 0));
    return activeList;
  }

  recordHistory(url: string, title: string, workspaceId?: string): HistoryRecord[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return [];
    const list = this.getHistory(wsId);
    if (
      typeof url !== "string" ||
      !url ||
      url.length > 16_384 ||
      typeof title !== "string" ||
      title.length > 2_048 ||
      this.isInternalOrNoiseHistoryUrl(url)
    ) {
      return list;
    }
    let protocol: string;
    try {
      protocol = new URL(url).protocol;
    } catch {
      return list;
    }
    // Keep browser history to restorable pages. Data/blob/extension/internal URLs can
    // contain private content, be enormous, or stop working as soon as the tab closes.
    if (protocol !== "http:" && protocol !== "https:" && protocol !== "file:") return list;
    const now = Date.now();
    const latest = list[0];
    if (latest) {
      const sameUrlQuick = latest.url === url && now - latest.visitedAt < 5000;
      const sameRouteQuick = (() => {
        if (now - latest.visitedAt >= 12000) return false;
        try {
          const prev = new URL(latest.url);
          const next = new URL(url);
          return (
            prev.origin === next.origin &&
            prev.pathname === next.pathname &&
            (!title ||
              !latest.title ||
              title === latest.title ||
              prev.searchParams.get("q") === next.searchParams.get("q"))
          );
        } catch {
          return false;
        }
      })();
      if (sameUrlQuick || sameRouteQuick) {
        latest.url = url;
        if (title && title !== url) {
          latest.title = title;
        }
        latest.visitedAt = now;
        if (wsId === this.data.activeWorkspaceId) this.data.history = list;
        this.scheduleFlush(`history:${wsId}`);
        return list;
      }
    }
    list.unshift({
      id: crypto.randomUUID(),
      url,
      title: title || url,
      visitedAt: now,
    });
    if (list.length > 5000) {
      list.length = 5000;
    }
    if (wsId === this.data.activeWorkspaceId) this.data.history = list;
    this.scheduleFlush(`history:${wsId}`);
    return list;
  }

  clearHistory(workspaceId?: string, opts?: ClearHistoryOptions): HistoryRecord[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const list = this.data.workspaceHistory[wsId] ?? [];
    const hasFilter = Boolean(
      opts &&
        (typeof opts.beforeTimestamp === "number" ||
          typeof opts.sinceTimestamp === "number" ||
          Boolean(opts.host?.trim())),
    );

    let next: HistoryRecord[] = [];
    if (hasFilter && opts) {
      const targetHost = opts.host?.trim().toLowerCase().replace(/^www\./, "") || "";
      next = list.filter((entry) => {
        let hostMatch = true;
        if (targetHost) {
          try {
            const parsed = new URL(entry.url);
            const h = (
              parsed.hostname.replace(/^www\./, "") || parsed.protocol.replace(":", "")
            ).toLowerCase();
            hostMatch = h === targetHost;
          } catch {
            hostMatch = entry.url.toLowerCase().includes(targetHost);
          }
        }
        const matchesBefore =
          typeof opts.beforeTimestamp === "number" ? entry.visitedAt <= opts.beforeTimestamp : true;
        const matchesSince =
          typeof opts.sinceTimestamp === "number" ? entry.visitedAt >= opts.sinceTimestamp : true;
        const shouldRemove = hostMatch && matchesBefore && matchesSince;
        return !shouldRemove;
      });
    }

    this.data.workspaceHistory[wsId] = next;
    if (wsId === this.data.activeWorkspaceId) this.data.history = next;
    this.scheduleFlush(`history:${wsId}`);
    return next;
  }

  getDownloads(): DownloadRecord[] {
    return this.data.downloads;
  }

  upsertDownload(record: DownloadRecord): DownloadRecord[] {
    const idx = this.data.downloads.findIndex((d) => d.id === record.id);
    if (idx >= 0) {
      this.data.downloads[idx] = record;
    } else {
      this.data.downloads.unshift(record);
    }
    if (this.data.downloads.length > 200) {
      this.data.downloads.length = 200;
    }
    this.scheduleFlush("downloads");
    return this.data.downloads;
  }

  updateDownload(id: string, patch: Partial<DownloadRecord>): DownloadRecord[] {
    const idx = this.data.downloads.findIndex((d) => d.id === id);
    if (idx >= 0) {
      this.data.downloads[idx] = { ...this.data.downloads[idx], ...patch };
      this.scheduleFlush("downloads");
    }
    return this.data.downloads;
  }

  clearDownloads(): DownloadRecord[] {
    this.data.downloads = this.data.downloads.filter((d) => d.state === "progressing");
    this.scheduleFlush("downloads");
    return this.data.downloads;
  }

  getSavedExtensionPaths(): string[] {
    return Array.isArray(this.data.extensionPaths) ? [...this.data.extensionPaths] : [];
  }

  addExtensionPath(dirPath: string): string[] {
    const clean = path.resolve(dirPath);
    const list = new Set(this.getSavedExtensionPaths().map((p) => path.resolve(p)));
    list.add(clean);
    this.data.extensionPaths = [...list];
    this.scheduleFlush("global");
    return this.data.extensionPaths;
  }

  removeExtensionPath(dirPath: string): string[] {
    const clean = path.resolve(dirPath).toLowerCase();
    this.data.extensionPaths = this.getSavedExtensionPaths().filter(
      (p) => path.resolve(p).toLowerCase() !== clean,
    );
    this.scheduleFlush("global");
    return this.data.extensionPaths;
  }

  getPinnedExtensionIds(): string[] {
    return Array.isArray(this.data.pinnedExtensionIds) ? [...this.data.pinnedExtensionIds] : [];
  }

  togglePinnedExtension(extensionId: string): boolean {
    const set = new Set(this.getPinnedExtensionIds());
    let pinned: boolean;
    if (set.has(extensionId)) {
      set.delete(extensionId);
      pinned = false;
    } else {
      set.add(extensionId);
      pinned = true;
    }
    this.data.pinnedExtensionIds = [...set];
    this.scheduleFlush("global");
    return pinned;
  }

  getInstalledApps(): InstalledWebApp[] {
    return Array.isArray(this.data.installedApps) ? [...this.data.installedApps] : [];
  }

  installWebApp(input: {
    name: string;
    startUrl: string;
    scopeOrigin: string;
    iconUrl?: string;
    themeColor?: string;
    workspaceId: string;
  }): InstalledWebApp {
    if (!Array.isArray(this.data.installedApps)) {
      this.data.installedApps = [];
    }
    const wsId = this.resolveWorkspaceId(input.workspaceId);
    const existing = this.data.installedApps.find(
      (a) => a.scopeOrigin === input.scopeOrigin && a.workspaceId === wsId,
    );
    if (existing) {
      existing.name = input.name.trim() || existing.name;
      existing.startUrl = input.startUrl;
      if (input.iconUrl) existing.iconUrl = input.iconUrl;
      if (input.themeColor) existing.themeColor = input.themeColor;
      this.scheduleFlush("global");
      return { ...existing };
    }
    const created: InstalledWebApp = {
      id: `app-${crypto.randomUUID().slice(0, 8)}`,
      name: input.name.trim() || input.scopeOrigin,
      startUrl: input.startUrl,
      scopeOrigin: input.scopeOrigin,
      iconUrl: input.iconUrl,
      themeColor: input.themeColor,
      workspaceId: wsId,
      installedAt: Date.now(),
    };
    this.data.installedApps.unshift(created);
    this.scheduleFlush("global");
    return { ...created };
  }

  removeInstalledApp(appId: string): InstalledWebApp[] {
    if (!Array.isArray(this.data.installedApps)) return [];
    this.data.installedApps = this.data.installedApps.filter((a) => a.id !== appId);
    this.scheduleFlush("global");
    return this.getInstalledApps();
  }

  getBlockedTotal(): number {
    return this.data.blockedTotal;
  }

  incrementBlockedTotal(delta = 1): number {
    this.data.blockedTotal += delta;
    this.scheduleFlush("global");
    return this.data.blockedTotal;
  }

  getAgentVisits(): AgentVisitEntry[] {
    return this.data.agentVisits;
  }

  pushAgentVisit(entry: AgentVisitEntry): void {
    const cutoff = Date.now() - 35 * 24 * 60 * 60 * 1000;
    this.data.agentVisits.push(entry);
    if (this.data.agentVisits.length > 5000) {
      this.data.agentVisits = this.data.agentVisits.filter((v) => v.recordedAt >= cutoff);
    }
    this.scheduleFlush("global");
  }

  getPendingRateAlerts(): Array<{ text: string; timestamp: string }> {
    return this.data.pendingRateAlerts;
  }

  pushRateAlert(text: string): void {
    this.data.pendingRateAlerts.push({
      text,
      timestamp: new Date().toLocaleTimeString(),
    });
    this.scheduleFlush("global");
  }

  consumeRateAlerts(): Array<{ text: string; timestamp: string }> {
    const copy = [...this.data.pendingRateAlerts];
    if (copy.length > 0) {
      this.data.pendingRateAlerts = [];
      this.scheduleFlush("global");
    }
    return copy;
  }

  private todayKey(): string {
    return this.localDayKey(new Date());
  }

  private localDayKey(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  getBrowseTime(workspaceId?: string): Record<string, BrowseTimeRecord> {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return {};
    if (!this.data.workspaceBrowseTime[wsId]) {
      this.data.workspaceBrowseTime[wsId] = {};
    }
    const map = this.data.workspaceBrowseTime[wsId];
    const today = this.todayKey();
    let rolledOver = false;
    for (const [domain, entry] of Object.entries(map)) {
      if (!entry) continue;
      const entryDay = entry.lastVisit
        ? this.localDayKey(new Date(entry.lastVisit))
        : "";
      if (entryDay !== today && (entry.todayMs > 0 || entry.todayVisits > 0)) {
        map[domain] = {
          ...entry,
          todayMs: 0,
          todayVisits: 0,
        };
        rolledOver = true;
      }
    }
    if (rolledOver) {
      if (wsId === this.data.activeWorkspaceId) this.data.browseTime = map;
      this.scheduleFlush(`browse_time:${wsId}`);
    }
    return map;
  }

  getBrowseTimeList(workspaceId?: string): BrowseTimeRecord[] {
    return Object.values(this.getBrowseTime(workspaceId)).sort(
      (a, b) => b.todayMs - a.todayMs || b.totalMs - a.totalMs,
    );
  }

  recordBrowseTime(
    domain: string,
    durationMs: number,
    faviconUrl?: string,
    workspaceId?: string,
  ): void {
    if (!domain || durationMs <= 0) return;
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return;
    const map = this.getBrowseTime(wsId);
    const cleanFavicon = faviconUrl && faviconUrl.length < 65_536 ? faviconUrl : undefined;
    const today = this.todayKey();
    const existing = map[domain];
    const now = Date.now();

    if (existing) {
      const storedDate = existing.lastVisit
        ? this.localDayKey(new Date(existing.lastVisit))
        : "";
      const isNewDay = storedDate !== today;
      map[domain] = {
        ...existing,
        todayMs: isNewDay ? durationMs : existing.todayMs + durationMs,
        totalMs: existing.totalMs + durationMs,
        lastVisit: now,
        todayVisits: isNewDay ? 1 : existing.todayVisits,
        totalVisits: existing.totalVisits,
        faviconUrl: cleanFavicon || existing.faviconUrl,
      };
    } else {
      map[domain] = {
        domain,
        faviconUrl: cleanFavicon,
        todayMs: durationMs,
        totalMs: durationMs,
        lastVisit: now,
        todayVisits: 1,
        totalVisits: 1,
      };
    }
    if (wsId === this.data.activeWorkspaceId) this.data.browseTime = map;
    this.scheduleFlush(`browse_time:${wsId}`);
  }

  recordBrowseVisit(domain: string, faviconUrl?: string, workspaceId?: string): void {
    if (!domain) return;
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return;
    const map = this.getBrowseTime(wsId);
    const cleanFavicon = faviconUrl && faviconUrl.length < 65_536 ? faviconUrl : undefined;
    const today = this.todayKey();
    const existing = map[domain];
    const now = Date.now();
    if (existing) {
      const storedDate = existing.lastVisit
        ? this.localDayKey(new Date(existing.lastVisit))
        : "";
      const isNewDay = storedDate !== today;
      map[domain] = {
        ...existing,
        lastVisit: now,
        todayVisits: isNewDay ? 1 : existing.todayVisits + 1,
        totalVisits: existing.totalVisits + 1,
        todayMs: isNewDay ? 0 : existing.todayMs,
        faviconUrl: cleanFavicon || existing.faviconUrl,
      };
    } else {
      map[domain] = {
        domain,
        faviconUrl: cleanFavicon,
        todayMs: 0,
        totalMs: 0,
        lastVisit: now,
        todayVisits: 1,
        totalVisits: 1,
      };
    }
    if (wsId === this.data.activeWorkspaceId) this.data.browseTime = map;
    this.scheduleFlush(`browse_time:${wsId}`);
  }

  resetBrowseTime(workspaceId?: string): void {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return;
    this.data.workspaceBrowseTime[wsId] = {};
    if (wsId === this.data.activeWorkspaceId) this.data.browseTime = {};
    this.scheduleFlush(`browse_time:${wsId}`);
  }

  getSpotifyTokens(): SpotifyStoredTokens | null {
    return this.data.spotifyTokens ?? null;
  }

  getFavorites(workspaceId?: string): WorkspaceFavorite[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return [];
    return this.data.workspaceFavorites[wsId] ?? [];
  }

  addFavorite(
    workspaceId: string,
    fav: { url: string; title: string; faviconUrl?: string; pinnedTabId?: string },
  ): WorkspaceFavorite[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return [];
    const list = [...(this.data.workspaceFavorites[wsId] ?? [])];
    const existing = list.find((f) => f.url === fav.url);
    if (existing) {
      existing.title = fav.title || existing.title;
      existing.faviconUrl = fav.faviconUrl || existing.faviconUrl;
      if (fav.pinnedTabId) existing.pinnedTabId = fav.pinnedTabId;
    } else {
      list.push({
        id: `fav-${crypto.randomUUID().slice(0, 8)}`,
        url: fav.url,
        title: fav.title || fav.url,
        faviconUrl: fav.faviconUrl,
        pinnedTabId: fav.pinnedTabId,
      });
    }
    this.data.workspaceFavorites[wsId] = list.slice(0, 12);
    this.scheduleFlush(`favorites:${wsId}`);
    return this.data.workspaceFavorites[wsId];
  }

  removeFavorite(workspaceId: string, favoriteId: string): WorkspaceFavorite[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const list = (this.data.workspaceFavorites[wsId] ?? []).filter((f) => f.id !== favoriteId);
    this.data.workspaceFavorites[wsId] = list;
    this.scheduleFlush(`favorites:${wsId}`);
    return list;
  }

  linkFavoriteTab(workspaceId: string, favoriteId: string, tabId: string | undefined): void {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const list = this.data.workspaceFavorites[wsId];
    if (!list) return;
    const item = list.find((f) => f.id === favoriteId);
    if (item) {
      item.pinnedTabId = tabId;
      this.scheduleFlush(`favorites:${wsId}`);
    }
  }

  setSpotifyTokens(tokens: SpotifyStoredTokens | null): void {
    this.data.spotifyTokens = tokens;
    this.scheduleFlush("global");
  }

  getGoogleProfileState(): { accounts: GoogleProfileAccount[]; activeAccountId: string | null } {
    const raw = this.data.googleAccounts ?? [];
    const activeId =
      this.data.activeGoogleAccountId && raw.some((a) => a.id === this.data.activeGoogleAccountId)
        ? this.data.activeGoogleAccountId
        : (raw[0]?.id ?? null);
    this.data.activeGoogleAccountId = activeId;
    return {
      accounts: raw.map((a) => ({ ...a, isActive: a.id === activeId })),
      activeAccountId: activeId,
    };
  }

  addGoogleAccount(input: {
    email: string;
    displayName?: string;
    makeActive?: boolean;
  }): GoogleProfileAccount {
    const email = input.email.trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error("Please enter a valid Google email address.");
    }
    const now = Date.now();
    const list = this.data.googleAccounts ?? (this.data.googleAccounts = []);
    const palette = ["#8b5cf6", "#3b82f6", "#10b981", "#f59e0b", "#ec4899", "#06b6d4"];
    const color = palette[Math.abs([...email].reduce((h, c) => h * 31 + c.charCodeAt(0), 7)) % palette.length];
    const existing = list.find((a) => a.email === email);
    let target: GoogleProfileAccount;
    if (existing) {
      if (input.displayName?.trim()) existing.displayName = input.displayName.trim();
      existing.lastUsedAt = now;
      target = existing;
    } else {
      target = {
        id: `g-${crypto.randomUUID().slice(0, 8)}`,
        email,
        displayName: input.displayName?.trim() || email.split("@")[0],
        avatarColor: color,
        addedAt: now,
        lastUsedAt: now,
        isActive: false,
      };
      list.push(target);
    }
    if (input.makeActive !== false || !this.data.activeGoogleAccountId) {
      this.data.activeGoogleAccountId = target.id;
    }
    this.scheduleFlush("global");
    return { ...target, isActive: this.data.activeGoogleAccountId === target.id };
  }

  setActiveGoogleAccount(accountId: string): boolean {
    const list = this.data.googleAccounts ?? [];
    const found = list.find((a) => a.id === accountId);
    if (!found) return false;
    found.lastUsedAt = Date.now();
    this.data.activeGoogleAccountId = found.id;
    this.scheduleFlush("global");
    return true;
  }

  removeGoogleAccount(accountId: string): boolean {
    const list = this.data.googleAccounts ?? [];
    const before = list.length;
    this.data.googleAccounts = list.filter((a) => a.id !== accountId);
    if (this.data.googleAccounts.length === before) return false;
    if (this.data.activeGoogleAccountId === accountId) {
      this.data.activeGoogleAccountId = this.data.googleAccounts[0]?.id ?? null;
    }
    this.scheduleFlush("global");
    return true;
  }

  flushSync(): void {
    if (this.closed) return;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.ephemeral && !this.injectedDatabase) return;
    if (this.injectedDatabase?.isClosed()) return;

    const keys =
      this.dirtyDomains.size > 0
        ? [...this.dirtyDomains]
        : this.collectAllDomainKeys(this.data);
    this.dirtyDomains.clear();

    if (!this.ephemeral) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }
    const nowIso = new Date().toISOString();
    this.withDatabase((db) => {
      db.transactionSync((tx) => {
        for (const key of keys) {
          this.writeDomainToTx(tx, key, this.data, nowIso);
        }
      }, "immediate");
    });
  }

  close(): void {
    if (this.closed) return;
    try {
      this.flushSync();
    } catch {
      // Best-effort final flush on close
    }
    this.closed = true;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private scheduleFlush(...domains: string[]): void {
    for (const d of domains) {
      this.dirtyDomains.add(d);
    }
    if (this.closed) return;
    if (this.ephemeral && !this.injectedDatabase) return;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (this.closed) return;
      if (!this.ephemeral && !fs.existsSync(this.dataDir)) {
        // Temp directory already torn down by short-lived test
        this.dirtyDomains.clear();
        return;
      }
      try {
        this.flushSync();
      } catch {
        // Non-fatal background flush error
      }
    }, 150);
    this.flushTimer.unref?.();
  }
}
