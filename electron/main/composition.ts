import path from "node:path";
import type * as electron from "electron";
import type {
  BrowserSettings,
  ChatLoopState,
  UserRequestView,
} from "../../shared/types";
import { AiAgentLoop, resolveAdaptiveWorkerConfig } from "./agent/aiLoop";
import { isCliAgentProvider } from "./agent/claudeAcpHost";
import { fetchProviderCatalog, resolveModelSpec, toModelChoice } from "./agent/modelCatalog";
import { collectStreamedTurn, streamProviderTurn, type ConversationTurn } from "./agent/models";
import { AgentRateLimiter } from "./agent/rateLimiter";
import { TaskCoordinator } from "./agent/tasks";
import { ThreadQueue } from "./agent/threadQueue";
import { AGENT_TOOL_DEFINITIONS, ToolExecutor } from "./agent/toolExecutor";
import { UserRequestsManager } from "./agent/userRequests";
import { DocumentStudioStore } from "./browser/documentStudio";
import type { TabPoolManager } from "./browser/tabManager";
import { createTurnLockAdapter } from "./core/locks";
import { TabOperationsGuard } from "./core/tabOperations";
import { createWorkAdmission, createWorkConsumers } from "./core/workAdmission";
import {
  withFailureLog,
  type AdblockPort,
  type AgentLoopPort,
  type AppStorePort,
  type ApprovalPort,
  type ArtifactStorePort,
  type VizzardDatabasePort,
  type ComputerPort,
  type DocumentStudioPort,
  type ExtensionHostPort,
  type FailureLogPort,
  type FailureLogSink,
  type KeepAwakePort,
  type LocalFilesPort,
  type LockPort,
  type McpIntegrationPort,
  type MemoryCuratorPort,
  type MemoryRecallPort,
  type ModelBackendPort,
  type ModelTracesPort,
  type PrivateObjectStore,
  type ProactivityPort,
  type RateLimiterPort,
  type SchedulePort,
  type SpeechPort,
  type TaskPort,
  type ToolExecutorPort,
  type TrashPort,
  type TrustGatePort,
  type UserRequestsPort,
  type VaultPort,
  type VpnTunnelPort,
  type WorkAdmissionMetrics,
  type WorkAdmissionPort,
  type WorkConsumersPort,
} from "./ports";
import {
  createConsoleFailureLog,
  createDesktopKeepAwake,
  createDesktopTrash,
} from "./providers/desktopSystem";
import { AppStore } from "./storage/appStore";
import { createArtifactService } from "./storage/artifacts";
import { openVizzardDatabase } from "./storage/database";
import { createSqliteModelTraces } from "./storage/traces";
import { VaultStore } from "./storage/vaultStore";
import { createKeepOutStore, type KeepOutStore } from "./security/keepOutStore";
import { MemoryService } from "./memory/memoryService";
import { createMemoryRecall } from "./memory/memoryRecall";
import { LearnedSkillsService } from "./memory/learnedSkills";
import { createProcedureCurator, type ProcedureCurator } from "./memory/procedureCurator";
import { SemanticRecipesStore } from "./agent/semanticRecipes";
import { TaskJournalService } from "./agent/taskJournal";
import { SessionRagStore } from "./agent/sessionRag";
import { MemoryVectorStore, createAdaptiveEmbeddingProvider } from "./memory/vectorStore";
import { TemporalKnowledgeGraph } from "./memory/knowledgeGraph";
import { ActivityMemoryStore } from "./memory/activityMemory";
import { BUILTIN_AGENT_SKILLS } from "../../shared/agentSkills";
import { createApprovals, createFailClosedBaselineReview, createTrustGate } from "./trust/trust";

export type ApplicationLifecycleState =
  | "created"
  | "booting"
  | "ready"
  | "draining"
  | "disposed";

export interface BootStageOptions {
  after?: string[];
  critical?: boolean;
  timeoutMs?: number;
}

export interface BootStageResult {
  name: string;
  status: "ok" | "failed";
  critical: boolean;
  durationMs: number;
  error?: string;
}

export interface AppHealthReport {
  state: ApplicationLifecycleState;
  uptimeMs: number;
  pid: number;
  bootStages: BootStageResult[];
  admission: WorkAdmissionMetrics;
  tabOperations: {
    generation: number;
    admission: "open" | "held";
    activeCount: number;
    disposed: boolean;
  };
  agentAttached: boolean;
  registeredAdapters: string[];
  database?: import("../../shared/types").DatabaseHealthSummary;
  shutdownReport: ShutdownReport | null;
}

export interface DesktopShellState {
  mainWindow: electron.BrowserWindow | null;
  uiView: electron.WebContentsView | null;
  ytMusicView: electron.WebContentsView | null;
  ytMusicOpen: boolean;
  pendingLaunchUrl: string | null;
  openDeepLinkTarget: ((targetUrl: string) => void) | null;
  activeVpnShutdown: (() => Promise<void>) | null;
  activeRuntimeShutdown: (() => Promise<unknown>) | null;
  activeVpnLoginHandler:
    | ((
        event: electron.Event,
        authInfo: { isProxy?: boolean; host?: string; port?: number },
        callback: (username?: string, password?: string) => void,
        callerSession?: electron.Session,
      ) => boolean)
    | null;
  incognitoTempUserDataDir: string | null;
  incognitoBaselineSettings: Partial<BrowserSettings> | undefined;
}

/**
 * Allocates process-scoped Electron shell state inside the composition layer
 * so `electron/main/index.ts` requires zero module-level mutable singletons.
 */
export function createDesktopShellState(initialLaunchUrl: string | null = null): DesktopShellState {
  return {
    mainWindow: null,
    uiView: null,
    ytMusicView: null,
    ytMusicOpen: false,
    pendingLaunchUrl: initialLaunchUrl,
    openDeepLinkTarget: null,
    activeVpnShutdown: null,
    activeRuntimeShutdown: null,
    activeVpnLoginHandler: null,
    incognitoTempUserDataDir: null,
    incognitoBaselineSettings: undefined,
  };
}

export interface VizzardApplicationAdapters<
  TStore extends AppStorePort = AppStore,
  TVault extends VaultPort = VaultStore,
  TDocStudio extends DocumentStudioPort = DocumentStudioStore,
  TRateLimiter extends RateLimiterPort = AgentRateLimiter,
  TUserRequests extends UserRequestsPort = UserRequestsManager,
> {
  store: TStore;
  vault: TVault;
  docStudioStore: TDocStudio;
  database: VizzardDatabasePort;
  threadQueue: ThreadQueue;
  rateLimiter: TRateLimiter;
  userRequests: TUserRequests;
  workAdmission: WorkAdmissionPort;
  workConsumers: WorkConsumersPort;
  tabOperations: TabOperationsGuard;
  trash: TrashPort;
  keepAwake: KeepAwakePort;
  failureLog: FailureLogPort & { getSink?: () => FailureLogSink };
  computer: ComputerPort;
  modelBackend: ModelBackendPort;
  trustGate: TrustGatePort;
  approvals: ApprovalPort;
  memoryCurator: MemoryCuratorPort;
  memoryRecall: MemoryRecallPort;
  artifacts: ArtifactStorePort;
  objectStore: PrivateObjectStore;
  localFiles: LocalFilesPort;
  tasks: TaskPort;
  schedules: SchedulePort;
  proactivity: ProactivityPort;
  integrations: McpIntegrationPort;
  speech: SpeechPort;
  traces: ModelTracesPort;
  locks: LockPort;
  vpn: VpnTunnelPort;
  adblock: AdblockPort;
  extensions: ExtensionHostPort;
  keepOutStore: KeepOutStore;
  isVpnActive: () => boolean;
  createToolExecutor: (deps: {
    tabPool: TabPoolManager;
    userRequests: TUserRequests;
    rateLimiter: TRateLimiter;
    getSettings: () => BrowserSettings;
    integrations?: McpIntegrationPort;
    keepOutStore?: KeepOutStore;
    isVpnActive?: () => boolean;
  }) => ToolExecutorPort;
  createAiLoop: (deps: {
    tabPool: TabPoolManager;
    toolExecutor: ToolExecutorPort;
    rateLimiter: TRateLimiter;
    getSettings: () => BrowserSettings;
    onStateChanged: (state: ChatLoopState) => void;
    onStreamDelta?: (delta: {
      sessionId: string;
      messageId: string;
      text: string;
      thinkingText?: string;
    }) => void;
    integrations?: McpIntegrationPort;
    keepOutStore?: KeepOutStore;
  }) => AgentLoopPort;
}

export interface VizzardApplicationOptions<
  TStore extends AppStorePort = AppStore,
  TVault extends VaultPort = VaultStore,
  TDocStudio extends DocumentStudioPort = DocumentStudioStore,
  TRateLimiter extends RateLimiterPort = AgentRateLimiter,
  TUserRequests extends UserRequestsPort = UserRequestsManager,
> {
  dataDir: string;
  ephemeral?: boolean;
  initialSettings?: Partial<BrowserSettings>;
  onUserRequestsChanged?: (requests: UserRequestView[]) => void;
  onLifecycleChanged?: (state: ApplicationLifecycleState) => void;
  adapters?: Partial<
    VizzardApplicationAdapters<TStore, TVault, TDocStudio, TRateLimiter, TUserRequests>
  >;
}

export interface AttachedAgentRuntime {
  toolExecutor: ToolExecutorPort;
  aiLoop: AgentLoopPort;
}

export interface ShutdownReport {
  drained: boolean;
  errors: Array<{ name: string; error: string }>;
}

export interface VizzardApplication<
  TStore extends AppStorePort = AppStore,
  TVault extends VaultPort = VaultStore,
  TDocStudio extends DocumentStudioPort = DocumentStudioStore,
  TRateLimiter extends RateLimiterPort = AgentRateLimiter,
  TUserRequests extends UserRequestsPort = UserRequestsManager,
> {
  readonly dataDir: string;
  readonly database?: VizzardDatabasePort;
  readonly threadQueue?: ThreadQueue;
  readonly store: TStore;
  readonly vault: TVault;
  readonly docStudioStore: TDocStudio;
  readonly rateLimiter: TRateLimiter;
  readonly userRequests: TUserRequests;
  readonly workAdmission: WorkAdmissionPort;
  readonly workConsumers: WorkConsumersPort;
  readonly tabOperations: TabOperationsGuard;
  readonly trash: TrashPort;
  readonly keepAwake: KeepAwakePort;
  readonly failureLog: FailureLogPort;
  readonly computer?: ComputerPort;
  readonly modelBackend?: ModelBackendPort;
  readonly trustGate?: TrustGatePort;
  readonly approvals?: ApprovalPort;
  readonly memoryCurator?: MemoryCuratorPort;
  readonly memoryRecall: MemoryRecallPort;
  readonly memoryService: MemoryService;
  readonly learnedSkills: LearnedSkillsService;
  readonly procedureCurator: ProcedureCurator;
  readonly semanticRecipes: SemanticRecipesStore;
  readonly taskJournal: TaskJournalService;
  readonly memoryVectorStore: MemoryVectorStore;
  readonly knowledgeGraph: TemporalKnowledgeGraph;
  readonly activityMemory?: ActivityMemoryStore;
  readonly sessionRag: SessionRagStore;
  readonly artifacts?: ArtifactStorePort;
  readonly objectStore?: PrivateObjectStore;
  readonly localFiles?: LocalFilesPort;
  readonly tasks?: TaskPort;
  readonly schedules?: SchedulePort;
  readonly proactivity?: ProactivityPort;
  readonly integrations?: McpIntegrationPort;
  readonly speech?: SpeechPort;
  readonly traces?: ModelTracesPort;
  readonly locks?: LockPort;
  readonly vpn?: VpnTunnelPort;
  readonly adblock?: AdblockPort;
  readonly extensions?: ExtensionHostPort;
  readonly keepOutStore: KeepOutStore;
  getState(): ApplicationLifecycleState;
  getHealthReport(): AppHealthReport;
  getAgentRuntime(): AttachedAgentRuntime | null;
  registerBootStage(
    name: string,
    hook: (signal: AbortSignal) => Promise<void> | void,
    options?: BootStageOptions,
  ): void;
  boot(): Promise<void>;
  attachAgent(deps: {
    tabPool: TabPoolManager;
    onChatStateChanged: (state: ChatLoopState) => void;
    onStreamDelta?: (delta: {
      sessionId: string;
      messageId: string;
      text: string;
      thinkingText?: string;
    }) => void;
  }): AttachedAgentRuntime;
  registerTeardown(name: string, hook: () => Promise<void> | void): void;
  shutdown(timeoutMs?: number): Promise<ShutdownReport>;
  isDisposed(): boolean;
}

interface RegisteredBootStage {
  name: string;
  hook: (signal: AbortSignal) => Promise<void> | void;
  after: string[];
  critical: boolean;
  timeoutMs: number;
}

function resolveBootOrder(stages: RegisteredBootStage[]): RegisteredBootStage[] {
  const byName = new Map<string, RegisteredBootStage>();
  for (const s of stages) {
    if (byName.has(s.name)) {
      throw new Error(`Duplicate boot stage "${s.name}".`);
    }
    byName.set(s.name, s);
  }
  for (const s of stages) {
    for (const dep of s.after) {
      if (!byName.has(dep)) {
        throw new Error(`Boot stage "${s.name}" depends on unknown stage "${dep}".`);
      }
    }
  }

  const ordered: RegisteredBootStage[] = [];
  const visitState = new Map<string, "visiting" | "done">();
  function visit(stage: RegisteredBootStage, chain: string[]): void {
    const state = visitState.get(stage.name);
    if (state === "visiting") {
      throw new Error(`Circular boot stage dependency: ${[...chain, stage.name].join(" -> ")}.`);
    }
    if (state === "done") return;
    visitState.set(stage.name, "visiting");
    for (const depName of stage.after) {
      visit(byName.get(depName)!, [...chain, stage.name]);
    }
    visitState.set(stage.name, "done");
    ordered.push(stage);
  }
  for (const s of stages) {
    visit(s, []);
  }
  return ordered;
}

/**
 * Single Composition Root for Vizzard's main process.
 * Implements a DAG topological `boot()` scheduler,
 * priority-lane WorkAdmission, non-critical stage isolation, and live `getHealthReport()`.
 */
export function createVizzardApplication<
  TStore extends AppStorePort = AppStore,
  TVault extends VaultPort = VaultStore,
  TDocStudio extends DocumentStudioPort = DocumentStudioStore,
  TRateLimiter extends RateLimiterPort = AgentRateLimiter,
  TUserRequests extends UserRequestsPort = UserRequestsManager,
>(
  options: VizzardApplicationOptions<
    TStore,
    TVault,
    TDocStudio,
    TRateLimiter,
    TUserRequests
  >,
): VizzardApplication<TStore, TVault, TDocStudio, TRateLimiter, TUserRequests> {
  const createdAt = Date.now();
  const overrides = options.adapters ?? {};
  const failureLog = overrides.failureLog ?? createConsoleFailureLog();
  const sink: FailureLogSink =
    failureLog.getSink?.() ?? ((tag, err, ctx) => failureLog.record(tag, err, ctx));

  const workAdmission = overrides.workAdmission ?? createWorkAdmission();
  const workConsumers = overrides.workConsumers ?? createWorkConsumers();
  const tabOperations = overrides.tabOperations ?? new TabOperationsGuard();
  const trash = overrides.trash ?? createDesktopTrash();
  const keepAwake = overrides.keepAwake ?? createDesktopKeepAwake();

  const database: VizzardDatabasePort | undefined =
    overrides.database ??
    (!overrides.store
      ? openVizzardDatabase({
          dataDir: options.dataDir,
          inMemory: options.ephemeral,
        })
      : options.ephemeral
        ? openVizzardDatabase({ inMemory: true })
        : undefined);
  const ownsDatabase = !overrides.database && database !== undefined;
  const locks = overrides.locks ?? (database ? createTurnLockAdapter(database) : undefined);
  const threadQueue = overrides.threadQueue ?? (database ? new ThreadQueue({ database }) : undefined);
  const ownsThreadQueue = !overrides.threadQueue && threadQueue !== undefined;
  const collectSettingsSecrets = (getSettings?: () => BrowserSettings): string[] => {
    const out: string[] = [];
    const push = (val: unknown) => {
      if (typeof val === "string" && val.trim().length >= 4) out.push(val.trim());
    };
    const settings = getSettings?.();
    if (settings) {
      push(settings.ai?.apiKey);
      if (Array.isArray(settings.ai?.backups)) {
        for (const backup of settings.ai.backups) push(backup?.apiKey);
      }
    }
    const extra = (options.adapters as { collectExtraSecrets?: () => string[] } | undefined)?.collectExtraSecrets?.();
    if (Array.isArray(extra)) {
      for (const secret of extra) push(secret);
    }
    return out;
  };
  const traces =
    overrides.traces ??
    (database
      ? createSqliteModelTraces({
          database,
          getSecrets: () => collectSettingsSecrets(() => store.getSettings()),
        })
      : undefined);
  const keepOutStore = overrides.keepOutStore ?? createKeepOutStore({ database });
  const store = (overrides.store ??
    new AppStore(options.dataDir, {
      ephemeral: options.ephemeral,
      initialSettings: options.initialSettings,
      database,
    })) as TStore;

  const hasUsableCuratorAiConfig = (ai: BrowserSettings["ai"] | undefined): boolean => {
    if (!ai) return false;
    if (isCliAgentProvider(ai.provider)) return true;
    if (ai.provider === "ollama") return true;
    if (ai.provider === "compatible" && Boolean(ai.baseUrl?.trim())) return true;
    if (Boolean(ai.apiKey?.trim())) return true;
    if (
      Array.isArray(ai.backups) &&
      ai.backups.some(
        (b) =>
          isCliAgentProvider(b.provider) ||
          b.provider === "ollama" ||
          Boolean(b.apiKey?.trim()) ||
          (b.provider === "compatible" && Boolean(b.baseUrl?.trim())),
      )
    ) {
      return true;
    }
    return false;
  };

  const defaultMemoryCurator: MemoryCuratorPort = {
    id: "vizzard-default-curator",
    get configured(): boolean {
      if (options.ephemeral || !database) return false;
      return hasUsableCuratorAiConfig(store.getSettings()?.ai);
    },
    async curate(req, signal) {
      const baseAi = store.getSettings()?.ai;
      if (!hasUsableCuratorAiConfig(baseAi)) {
        throw new Error("Memory curator has no configured AI provider.");
      }
      const workerAi = resolveAdaptiveWorkerConfig(baseAi, "background");
      const spec = resolveModelSpec(workerAi);
      const timeoutSignal = AbortSignal.timeout(20_000);
      const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const reply = await collectStreamedTurn(
        streamProviderTurn({
          ai: workerAi,
          spec,
          systemText: `${req.instructions}\nRespond strictly with a single valid JSON object and no extra prose.`,
          turns: [{ role: "user", text: JSON.stringify(req.input) }],
          tools: [],
          signal: combinedSignal,
        }),
      );
      const raw = reply.text.trim();
      const unfenced = raw
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();
      const jsonStart = unfenced.indexOf("{");
      const jsonEnd = unfenced.lastIndexOf("}");
      const candidate =
        jsonStart >= 0 && jsonEnd > jsonStart ? unfenced.slice(jsonStart, jsonEnd + 1) : unfenced;
      return JSON.parse(candidate);
    },
  };

  const resolvedCurator =
    overrides.memoryCurator ?? (options.ephemeral ? undefined : defaultMemoryCurator);
  const memoryService = new MemoryService({
    dataDir: options.dataDir,
    database,
    ephemeral: options.ephemeral,
    curator: resolvedCurator,
  });
  const memoryVectorStore = new MemoryVectorStore({
    database,
    ownerId: "owner-local",
    ephemeral: options.ephemeral,
    embedder: createAdaptiveEmbeddingProvider({
      getSettings: () => store.getSettings(),
      enableRemote: false, // Zero-latency local hybrid embeddings by default; remote optional
    }),
  });
  const knowledgeGraph = new TemporalKnowledgeGraph({
    database,
    ownerId: "owner-local",
    ephemeral: options.ephemeral,
  });
  if (!options.ephemeral) {
    memoryService.subscribe((state) => {
      void memoryVectorStore.syncEntries(state.entries).catch(() => {});
      try {
        knowledgeGraph.syncFromMemoryEntries(state.entries);
      } catch {
        // Non-fatal graph sync error
      }
    });
  }
  const sessionRag = new SessionRagStore({
    getSecrets: () => collectSettingsSecrets(() => store.getSettings()),
  });
  const activityMemory = database
    ? new ActivityMemoryStore(database.primary, {
        enabled: store.getSettings().activityMemoryEnabled === true,
      })
    : undefined;
  const memoryRecall: MemoryRecallPort =
    overrides.memoryRecall ??
    createMemoryRecall({
      database,
      memoryService,
      curator: resolvedCurator,
      vectorStore: memoryVectorStore,
      knowledgeGraph,
      activityMemory,
      ownerId: "owner-local",
    });
  const builtInSkillNames = BUILTIN_AGENT_SKILLS.map((s) => s.command);
  const learnedSkills = new LearnedSkillsService({
    database,
    ownerId: "owner-local",
    curator: resolvedCurator,
    ephemeral: options.ephemeral,
    builtInNames: builtInSkillNames,
  });
  const procedureCurator = createProcedureCurator({
    database,
    ownerId: "owner-local",
    learnedSkills,
    curator: resolvedCurator,
    builtInNames: builtInSkillNames,
  });
  const semanticRecipes = new SemanticRecipesStore({
    database,
    ownerId: "owner-local",
    ephemeral: options.ephemeral,
  });
  const taskJournal = new TaskJournalService({
    database,
    ownerId: "owner-local",
    ephemeral: options.ephemeral,
  });
  const tasks =
    overrides.tasks ??
    (database
      ? new TaskCoordinator({
          database,
          taskFilesRoot: options.dataDir,
          keepOutStore,
          workAdmission,
          onTaskDone: (taskId) => {
            procedureCurator.enqueue(taskId);
          },
        })
      : undefined);

  const vault = (overrides.vault ??
    new VaultStore(options.dataDir, { database })) as TVault;
  const docStudioStore = (overrides.docStudioStore ??
    new DocumentStudioStore(options.dataDir)) as TDocStudio;
  const artifacts =
    overrides.artifacts ??
    createArtifactService({
      dataDir: options.dataDir,
      database,
    });
  const trustGate =
    overrides.trustGate ??
    (database
      ? createTrustGate({
          database,
          review: createFailClosedBaselineReview(),
        })
      : undefined);
  const approvals =
    overrides.approvals ??
    (database
      ? createApprovals({ database, secrets: () => collectSettingsSecrets(() => store.getSettings()) })
      : undefined);

  const rateLimiter = (overrides.rateLimiter ??
    new AgentRateLimiter(store as unknown as AppStore)) as TRateLimiter;

  const userRequests = (overrides.userRequests ??
    new UserRequestsManager(rateLimiter as unknown as AgentRateLimiter, (requests) => {
      options.onUserRequestsChanged?.(requests);
    })) as TUserRequests;

  const createToolExecutor =
    overrides.createToolExecutor ??
    ((deps) =>
      new ToolExecutor({
        tabPool: deps.tabPool,
        userRequests: deps.userRequests as unknown as UserRequestsManager,
        rateLimiter: deps.rateLimiter as unknown as AgentRateLimiter,
        getSettings: deps.getSettings,
        tasks,
        trustGate,
        approvals,
        integrations: deps.integrations ?? overrides.integrations,
        keepOutStore: deps.keepOutStore ?? keepOutStore,
        isVpnActive: deps.isVpnActive ?? overrides.isVpnActive,
        getSecrets: () => collectSettingsSecrets(deps.getSettings),
        memoryService,
        learnedSkills,
        semanticRecipes,
        taskJournal,
        sessionRag,
        database,
        downloadsDir: path.join(options.dataDir, "downloads"),
      }));

  const defaultModelBackend: ModelBackendPort = {
    async catalog(provider, _method, credential) {
      const apiKey =
        credential && (credential.type === "api_key" || credential.type === "endpoint")
          ? credential.key
          : undefined;
      const baseUrl =
        credential && credential.type === "endpoint" ? credential.url : undefined;
      if (apiKey || provider === "ollama" || provider === "compatible") {
        const live = await fetchProviderCatalog({ provider, apiKey, baseUrl }).catch(() => []);
        if (live.length > 0) {
          return live.map((spec) => ({
            choice: toModelChoice(spec),
            spec: spec as unknown as Record<string, unknown>,
          }));
        }
      }
      const defaults =
        provider === "anthropic"
          ? ["claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4-5"]
          : provider === "gemini"
            ? ["gemini-2.5-flash", "gemini-2.5-pro"]
            : provider === "openai"
              ? ["gpt-4o", "gpt-4o-mini", "o3-mini", "gpt-5"]
              : [];
      return defaults.map((id) => {
        const spec = resolveModelSpec({ provider, model: id, baseUrl });
        return {
          choice: toModelChoice(spec),
          spec: spec as unknown as Record<string, unknown>,
        };
      });
    },
    async *streamTurn(access, payload, signal) {
      const cred = await access.read();
      const apiKey =
        cred && (cred.type === "api_key" || cred.type === "endpoint") ? cred.key ?? "" : "";
      const baseUrl =
        cred && cred.type === "endpoint" ? cred.url : undefined;
      const spec = resolveModelSpec({
        provider: access.provider as BrowserSettings["ai"]["provider"],
        model: access.definition.choice.id,
        baseUrl,
        contextWindow: access.definition.choice.contextWindow,
        images: access.definition.choice.images,
      });
      yield* streamProviderTurn({
        ai: {
          provider: access.provider as BrowserSettings["ai"]["provider"],
          model: spec.id,
          apiKey,
          baseUrl,
          effort: access.effort,
          includeActiveTabScreenshot: true,
          rateLimiterEnabled: true,
        },
        spec,
        systemText: typeof payload.systemText === "string" ? payload.systemText : "",
        turns: Array.isArray(payload.turns) ? (payload.turns as ConversationTurn[]) : [],
        tools: Array.isArray(payload.tools)
          ? (payload.tools as typeof AGENT_TOOL_DEFINITIONS)
          : AGENT_TOOL_DEFINITIONS,
        signal,
      });
    },
  };

  const createAiLoop =
    overrides.createAiLoop ??
    ((deps) =>
      new AiAgentLoop({
        tabPool: deps.tabPool,
        toolExecutor: deps.toolExecutor as unknown as ToolExecutor,
        rateLimiter: deps.rateLimiter as unknown as AgentRateLimiter,
        getSettings: deps.getSettings,
        onStateChanged: deps.onStateChanged,
        onStreamDelta: deps.onStreamDelta,
        threadQueue,
        traces,
        tasks,
        taskJournal,
        sessionRag,
        learnedSkills,
        semanticRecipes,
        integrations: deps.integrations ?? overrides.integrations,
        keepOutStore: deps.keepOutStore ?? keepOutStore,
        database,
        dataDir: options.dataDir,
        getSecrets: () => collectSettingsSecrets(deps.getSettings),
        recallMemory: async (query, _sessionId, signal, extra) =>
          (await memoryRecall.recall(
            {
              prompt: query,
              currentMessageId: extra?.currentMessageId,
              recentHistory: extra?.recentHistory,
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            },
            signal,
          )) ?? null,
        getMemoryIndex: () => memoryService.formatOwnerContextIndex(),
        rememberOwnerMessage: (messageId, messageText, signal) =>
          memoryService.rememberFromOwnerMessage(messageId, messageText, signal),
      }));

  let lifecycle: ApplicationLifecycleState = "created";
  let bootPromise: Promise<void> | null = null;
  let attached: AttachedAgentRuntime | null = null;
  let shutdownPromise: Promise<ShutdownReport> | null = null;
  let lastShutdownReport: ShutdownReport | null = null;

  const bootStages: RegisteredBootStage[] = [];
  const bootResults: BootStageResult[] = [];
  const teardownHooks: Array<{ name: string; hook: () => Promise<void> | void }> = [];

  function setLifecycle(next: ApplicationLifecycleState): void {
    if (lifecycle === next) return;
    lifecycle = next;
    options.onLifecycleChanged?.(next);
  }

  if (threadQueue) {
    bootStages.push({
      name: "threadQueue.sweep",
      hook: () => {
        threadQueue.sweepExpiredTurns();
        threadQueue.reconcileQueuedTurns();
      },
      after: [],
      critical: false,
      timeoutMs: 10_000,
    });
  }

  if (tasks?.reconcileOnBoot) {
    bootStages.push({
      name: "tasks.reconcile",
      hook: () => {
        tasks.reconcileOnBoot?.();
      },
      after: threadQueue ? ["threadQueue.sweep"] : [],
      critical: false,
      timeoutMs: 10_000,
    });
  }

  if (database && !options.ephemeral) {
    bootStages.push({
      name: "memory.lintOnBoot",
      hook: () => {
        memoryService.runLint();
        memoryService.startReflectSchedule();
        const liveEntries = memoryService.getTree().entries;
        void memoryVectorStore.syncEntries(liveEntries).catch(() => {});
        knowledgeGraph.syncFromMemoryEntries(liveEntries);
      },
      after: [],
      critical: false,
      timeoutMs: 10_000,
    });
  }

  if (overrides.schedules) {
    bootStages.push({
      name: "schedules.initialize",
      hook: () => overrides.schedules!.initialize(),
      after: [],
      critical: true,
      timeoutMs: 15_000,
    });
  }

  function registerBootStage(
    name: string,
    hook: (signal: AbortSignal) => Promise<void> | void,
    stageOpts?: BootStageOptions,
  ): void {
    if (lifecycle !== "created") {
      throw new Error(`Cannot register boot stage "${name}" while state is "${lifecycle}".`);
    }
    bootStages.push({
      name,
      hook,
      after: stageOpts?.after ? [...stageOpts.after] : [],
      critical: stageOpts?.critical !== false,
      timeoutMs: stageOpts?.timeoutMs ?? 15_000,
    });
  }

  async function runSingleBootStage(stage: RegisteredBootStage): Promise<void> {
    const started = Date.now();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => stage.hook(controller.signal)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const timeoutErr = new Error(
              `Boot stage "${stage.name}" timed out after ${stage.timeoutMs}ms.`,
            );
            controller.abort(timeoutErr);
            reject(timeoutErr);
          }, stage.timeoutMs);
        }),
      ]);
      bootResults.push({
        name: stage.name,
        status: "ok",
        critical: stage.critical,
        durationMs: Date.now() - started,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      bootResults.push({
        name: stage.name,
        status: "failed",
        critical: stage.critical,
        durationMs: Date.now() - started,
        error: msg,
      });
      failureLog.record(`boot:${stage.name}`, err, { critical: stage.critical });
      if (stage.critical) {
        throw err;
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function boot(): Promise<void> {
    if (lifecycle === "draining" || lifecycle === "disposed") {
      return Promise.reject(new Error(`Cannot boot application while state is "${lifecycle}".`));
    }
    if (bootPromise) {
      return bootPromise;
    }
    setLifecycle("booting");
    bootPromise = withFailureLog(sink, async () => {
      const ordered = resolveBootOrder(bootStages);
      for (const stage of ordered) {
        if (lifecycle === "draining" || lifecycle === "disposed") {
          break;
        }
        await runSingleBootStage(stage);
      }
      if (lifecycle === "booting") {
        setLifecycle("ready");
      }
    });
    return bootPromise;
  }

  function attachAgent(deps: {
    tabPool: TabPoolManager;
    onChatStateChanged: (state: ChatLoopState) => void;
    onStreamDelta?: (delta: {
      sessionId: string;
      messageId: string;
      text: string;
      thinkingText?: string;
    }) => void;
  }): AttachedAgentRuntime {
    if (lifecycle === "draining" || lifecycle === "disposed") {
      throw new Error("Cannot attach agent runtime after application shutdown.");
    }
    if (attached) {
      return attached;
    }
    const toolExecutor = createToolExecutor({
      tabPool: deps.tabPool,
      userRequests,
      rateLimiter,
      getSettings: () => store.getSettings(),
      integrations: overrides.integrations,
      keepOutStore,
      isVpnActive: overrides.isVpnActive,
    });
    const aiLoop = createAiLoop({
      tabPool: deps.tabPool,
      toolExecutor,
      rateLimiter,
      getSettings: () => store.getSettings(),
      onStateChanged: deps.onChatStateChanged,
      onStreamDelta: deps.onStreamDelta,
      integrations: overrides.integrations,
      keepOutStore,
    });
    if (tasks instanceof TaskCoordinator && aiLoop.runBackgroundTaskTurn) {
      const runBg = aiLoop.runBackgroundTaskTurn.bind(aiLoop);
      tasks.registerWorker((ctx) => runBg(ctx));
      if (!options.ephemeral) {
        tasks.startScheduler();
      }
      registerTeardown("tasks.scheduler", () => tasks.stopScheduler());
    }
    if (!options.ephemeral) {
      memoryService.startReflectSchedule();
      registerTeardown("memory.reflectSchedule", () => memoryService.stopReflectSchedule());
    }
    attached = { toolExecutor, aiLoop };
    return attached;
  }

  function registerTeardown(name: string, hook: () => Promise<void> | void): void {
    if (lifecycle === "draining" || lifecycle === "disposed") return;
    teardownHooks.push({ name, hook });
  }

  async function shutdown(timeoutMs = 30_000): Promise<ShutdownReport> {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    setLifecycle("draining");
    shutdownPromise = withFailureLog(sink, async () => {
      const errors: Array<{ name: string; error: string }> = [];
      let drained = true;

      try {
        attached?.aiLoop.stop();
      } catch (err) {
        errors.push({ name: "aiLoop.stop", error: err instanceof Error ? err.message : String(err) });
      }

      keepAwake.set(false);
      workAdmission.close();
      const consumersClosing = workConsumers.close().catch((err) => {
        errors.push({
          name: "workConsumers.close",
          error: err instanceof Error ? err.message : String(err),
        });
      });
      const tabOpsDraining = tabOperations.dispose(timeoutMs).then((ok) => {
        if (!ok) {
          drained = false;
          errors.push({
            name: "tabOperations.dispose",
            error: "Timed out waiting for active tab operations.",
          });
        }
      });

      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all([
            consumersClosing,
            tabOpsDraining,
            workAdmission.drain(Date.now() + timeoutMs),
          ]),
          new Promise<never>((_, reject) => {
            drainTimer = setTimeout(
              () => reject(new Error("Work admission drain timed out.")),
              timeoutMs,
            );
          }),
        ]);
      } catch (err) {
        drained = false;
        const msg = err instanceof Error ? err.message : String(err);
        errors.push({ name: "workAdmission.drain", error: msg });
        failureLog.record("shutdown_drain", err);
      } finally {
        if (drainTimer) clearTimeout(drainTimer);
      }

      const adapterClosers: Array<{ name: string; run: () => Promise<void> | void }> = [
        { name: "memory.stopSchedule", run: () => memoryService.stopReflectSchedule() },
        { name: "procedureCurator.stop", run: () => procedureCurator.stop() },
        { name: "sessionRag.clearAll", run: () => sessionRag.clearAll() },
        ...(overrides.schedules ? [{ name: "schedules.close", run: () => overrides.schedules!.close() }] : []),
        ...(overrides.integrations
          ? [{ name: "integrations.close", run: () => overrides.integrations!.close() }]
          : []),
        ...(artifacts.close
          ? [{ name: "artifacts.close", run: () => artifacts.close!() }]
          : []),
        ...(overrides.speech?.close
          ? [{ name: "speech.close", run: () => overrides.speech!.close!() }]
          : []),
        ...(overrides.computer ? [{ name: "computer.dispose", run: () => overrides.computer!.dispose() }] : []),
      ];

      for (const entry of [...teardownHooks].reverse()) {
        try {
          await entry.hook();
        } catch (err) {
          errors.push({
            name: entry.name,
            error: err instanceof Error ? err.message : String(err),
          });
          failureLog.record(`teardown:${entry.name}`, err);
        }
      }

      for (const adapterCloser of adapterClosers) {
        try {
          await adapterCloser.run();
        } catch (err) {
          errors.push({
            name: adapterCloser.name,
            error: err instanceof Error ? err.message : String(err),
          });
          failureLog.record(`teardown:${adapterCloser.name}`, err);
        }
      }

      try {
        store.flushSync();
        store.close?.();
      } catch (err) {
        errors.push({
          name: "store.flushSync",
          error: err instanceof Error ? err.message : String(err),
        });
        failureLog.record("shutdown_flush", err);
      }

      if (ownsThreadQueue && threadQueue) {
        try {
          await threadQueue.close();
        } catch (err) {
          errors.push({
            name: "threadQueue.close",
            error: err instanceof Error ? err.message : String(err),
          });
          failureLog.record("shutdown_thread_queue", err);
        }
      }

      if (ownsDatabase && database) {
        try {
          database.close();
        } catch (err) {
          errors.push({
            name: "database.close",
            error: err instanceof Error ? err.message : String(err),
          });
          failureLog.record("shutdown_database", err);
        }
      }

      try {
        await failureLog.close?.();
      } catch (err) {
        errors.push({
          name: "failureLog.close",
          error: err instanceof Error ? err.message : String(err),
        });
      }

      lastShutdownReport = { drained, errors };
      setLifecycle("disposed");
      return lastShutdownReport;
    });

    return shutdownPromise;
  }

  function getHealthReport(): AppHealthReport {
    return {
      state: lifecycle,
      uptimeMs: Math.max(0, Date.now() - createdAt),
      pid: process.pid,
      bootStages: [...bootResults],
      admission: workAdmission.metrics(),
      tabOperations: {
        generation: tabOperations.getGeneration(),
        admission: tabOperations.getAdmission(),
        activeCount: tabOperations.getActiveCount(),
        disposed: tabOperations.isDisposed(),
      },
      agentAttached: attached !== null,
      registeredAdapters: Object.keys(overrides),
      ...(database ? { database: database.stats() } : {}),
      shutdownReport: lastShutdownReport,
    };
  }

  return {
    dataDir: options.dataDir,
    database,
    threadQueue,
    store,
    vault,
    docStudioStore,
    rateLimiter,
    userRequests,
    workAdmission,
    workConsumers,
    tabOperations,
    trash,
    keepAwake,
    failureLog,
    computer: overrides.computer,
    modelBackend: overrides.modelBackend ?? defaultModelBackend,
    trustGate,
    approvals,
    memoryCurator: resolvedCurator,
    memoryRecall,
    memoryService,
    learnedSkills,
    procedureCurator,
    semanticRecipes,
    taskJournal,
    memoryVectorStore,
    knowledgeGraph,
    activityMemory,
    sessionRag,
    artifacts,
    objectStore: overrides.objectStore,
    localFiles: overrides.localFiles,
    tasks,
    schedules: overrides.schedules,
    proactivity: overrides.proactivity,
    integrations: overrides.integrations,
    speech: overrides.speech,
    traces,
    locks,
    vpn: overrides.vpn,
    adblock: overrides.adblock,
    extensions: overrides.extensions,
    keepOutStore,
    getState: () => lifecycle,
    getHealthReport,
    getAgentRuntime: () => attached,
    registerBootStage,
    boot,
    attachAgent,
    registerTeardown,
    shutdown,
    isDisposed: () => lifecycle === "disposed" || lifecycle === "draining",
  };
}
