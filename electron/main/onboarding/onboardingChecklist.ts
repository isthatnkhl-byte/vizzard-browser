import type { DatabaseSync } from "node:sqlite";
import type { DatabaseClientPort, SqlBindValue, SqlRow } from "../ports/storage";

export type OnboardingDbInput = DatabaseClientPort | DatabaseSync | null | undefined;

interface NormalizedOnboardingDb {
  get<T extends SqlRow = SqlRow>(sql: string, ...params: SqlBindValue[]): T | undefined;
  run(sql: string, ...params: SqlBindValue[]): void;
}

function normalizeOnboardingDb(input: OnboardingDbInput): NormalizedOnboardingDb | null {
  if (!input) return null;
  if ("get" in input && typeof input.get === "function" && "run" in input && typeof input.run === "function") {
    return {
      get: <T extends SqlRow = SqlRow>(sql: string, ...params: SqlBindValue[]) =>
        (input as DatabaseClientPort).get<T>(sql, ...params),
      run: (sql: string, ...params: SqlBindValue[]) => {
        (input as DatabaseClientPort).run(sql, ...params);
      },
    };
  }
  const raw = input as DatabaseSync;
  return {
    get: <T extends SqlRow = SqlRow>(sql: string, ...params: SqlBindValue[]) =>
      raw.prepare(sql).get(...(params as never[])) as T | undefined,
    run: (sql: string, ...params: SqlBindValue[]) => {
      raw.prepare(sql).run(...(params as never[]));
    },
  };
}

export type OnboardingMilestoneId =
  | "import-browser-data"
  | "try-persona"
  | "run-skill"
  | "save-memory"
  | "connect-app"
  | "try-parallel-research";

export interface OnboardingMilestoneDefinition {
  id: OnboardingMilestoneId;
  title: string;
  description: string;
  actionLabel: string;
  actionKind: "open-settings" | "open-personas" | "run-prompt" | "open-apps";
  actionTarget?: string;
  starterPrompt?: string;
}

export interface OnboardingMilestoneState extends OnboardingMilestoneDefinition {
  completed: boolean;
  completedAt?: number;
}

export interface OnboardingChecklistState {
  visible: boolean;
  dismissed: boolean;
  snoozedUntil: number | null;
  completedCount: number;
  totalCount: number;
  allCompleted: boolean;
  items: OnboardingMilestoneState[];
}

export interface OnboardingAutoSignals {
  importedBrowserData?: boolean;
  hasNonDefaultPersona?: boolean;
  hasRunSkill?: boolean;
  hasSavedMemory?: boolean;
  hasConnectedApp?: boolean;
  hasUsedParallelResearch?: boolean;
}

interface StoredChecklistPayload {
  completed: Partial<Record<OnboardingMilestoneId, number>>;
  dismissed: boolean;
  snoozedUntil: number | null;
}

const CHECKLIST_ROW_ID = "vizzard-checklist-v1";
const OWNER_ID = "owner-local";

export const ONBOARDING_MILESTONES: readonly OnboardingMilestoneDefinition[] = [
  {
    id: "import-browser-data",
    title: "Bring your bookmarks & tabs",
    description: "Import bookmarks, history, and open tabs from Chrome, Edge, Brave, Arc, or Firefox.",
    actionLabel: "Import data",
    actionKind: "open-settings",
    actionTarget: "import",
  },
  {
    id: "try-persona",
    title: "Pick a specialist companion mode",
    description: "Switch Koda between Research, Dev & QA, Ops, Analyst, or Writer modes.",
    actionLabel: "Choose mode",
    actionKind: "open-personas",
  },
  {
    id: "run-skill",
    title: "Run a slash skill playbook",
    description: "Type /summarize, /competitor-matrix, or /debug-page directly in the sidebar.",
    actionLabel: "Try /summarize",
    actionKind: "run-prompt",
    starterPrompt: "/summarize Give me a crisp 5-bullet briefing of this page.",
  },
  {
    id: "save-memory",
    title: "Teach Koda one preference",
    description: "Save a working preference so Koda remembers how you like summaries and outputs.",
    actionLabel: "Save preference",
    actionKind: "run-prompt",
    starterPrompt: "Remember that I prefer concise bullet-point summaries with concrete numbers up front.",
  },
  {
    id: "connect-app",
    title: "Connect a workspace app",
    description: "Link GitHub, Notion, Linear, Gmail, Drive, or Slack via External Apps.",
    actionLabel: "Open apps",
    actionKind: "open-apps",
  },
  {
    id: "try-parallel-research",
    title: "Compare sources in parallel",
    description: "Ask Koda to inspect multiple sources side by side and build a decision table.",
    actionLabel: "Try /compare",
    actionKind: "run-prompt",
    starterPrompt: "/compare Compare the key trade-offs of my open tabs in a concise decision table.",
  },
];

function createEmptyPayload(): StoredChecklistPayload {
  return {
    completed: {},
    dismissed: false,
    snoozedUntil: null,
  };
}

export class OnboardingChecklistService {
  private readonly db: NormalizedOnboardingDb | null;
  private cache: StoredChecklistPayload;

  constructor(db: OnboardingDbInput) {
    this.db = normalizeOnboardingDb(db);
    this.cache = this.loadFromDb();
  }

  private loadFromDb(): StoredChecklistPayload {
    if (!this.db) return createEmptyPayload();
    try {
      const row = this.db.get<{ suggestions_json?: string }>(
        "SELECT suggestions_json FROM onboarding_suggestions WHERE id = ?",
        CHECKLIST_ROW_ID,
      );
      if (row?.suggestions_json) {
        const parsed = JSON.parse(row.suggestions_json) as Partial<StoredChecklistPayload>;
        return {
          completed:
            parsed.completed && typeof parsed.completed === "object"
              ? { ...parsed.completed }
              : {},
          dismissed: parsed.dismissed === true,
          snoozedUntil:
            typeof parsed.snoozedUntil === "number" && Number.isFinite(parsed.snoozedUntil)
              ? parsed.snoozedUntil
              : null,
        };
      }
      const acct = this.db.get<{ onboarding_completed?: number }>(
        "SELECT onboarding_completed FROM account_settings WHERE owner_id = ?",
        OWNER_ID,
      );
      if (acct?.onboarding_completed === 1) {
        return {
          completed: {},
          dismissed: true,
          snoozedUntil: null,
        };
      }
    } catch {
      // Fallback to in-memory default if tables are not yet initialized
    }
    return createEmptyPayload();
  }

  private persist(): void {
    if (!this.db) return;
    const nowIso = new Date().toISOString();
    const json = JSON.stringify(this.cache);
    try {
      this.db.run(
        `INSERT INTO onboarding_suggestions (id, owner_id, suggestions_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET suggestions_json = excluded.suggestions_json, updated_at = excluded.updated_at`,
        CHECKLIST_ROW_ID,
        OWNER_ID,
        json,
        nowIso,
      );

      const allDone =
        this.cache.dismissed ||
        ONBOARDING_MILESTONES.every((m) => Boolean(this.cache.completed[m.id]));
      this.db.run(
        `INSERT INTO account_settings (owner_id, onboarding_completed, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(owner_id) DO UPDATE SET onboarding_completed = excluded.onboarding_completed, updated_at = excluded.updated_at`,
        OWNER_ID,
        allDone ? 1 : 0,
        nowIso,
      );
    } catch {
      // Non-fatal persistence guard
    }
  }

  syncSignals(signals: OnboardingAutoSignals, now = Date.now()): boolean {
    let changed = false;
    const mark = (id: OnboardingMilestoneId, condition?: boolean) => {
      if (condition && !this.cache.completed[id]) {
        this.cache.completed[id] = now;
        changed = true;
      }
    };
    mark("import-browser-data", signals.importedBrowserData);
    mark("try-persona", signals.hasNonDefaultPersona);
    mark("run-skill", signals.hasRunSkill);
    mark("save-memory", signals.hasSavedMemory);
    mark("connect-app", signals.hasConnectedApp);
    mark("try-parallel-research", signals.hasUsedParallelResearch);
    if (changed) this.persist();
    return changed;
  }

  completeItem(id: OnboardingMilestoneId, now = Date.now()): OnboardingChecklistState {
    if (ONBOARDING_MILESTONES.some((m) => m.id === id) && !this.cache.completed[id]) {
      this.cache.completed[id] = now;
      this.persist();
    }
    return this.getState(now);
  }

  snooze(hours = 24, now = Date.now()): OnboardingChecklistState {
    const safeHours = Math.max(1, Math.min(24 * 14, Number(hours) || 24));
    this.cache.snoozedUntil = now + safeHours * 60 * 60 * 1000;
    this.persist();
    return this.getState(now);
  }

  dismiss(now = Date.now()): OnboardingChecklistState {
    this.cache.dismissed = true;
    this.persist();
    return this.getState(now);
  }

  reset(now = Date.now()): OnboardingChecklistState {
    this.cache = createEmptyPayload();
    this.persist();
    return this.getState(now);
  }

  getState(now = Date.now()): OnboardingChecklistState {
    const items: OnboardingMilestoneState[] = ONBOARDING_MILESTONES.map((def) => {
      const ts = this.cache.completed[def.id];
      return {
        ...def,
        completed: Boolean(ts),
        ...(ts ? { completedAt: ts } : {}),
      };
    });
    const completedCount = items.filter((i) => i.completed).length;
    const allCompleted = completedCount >= items.length;
    const snoozedActive =
      typeof this.cache.snoozedUntil === "number" && this.cache.snoozedUntil > now;
    const visible = !this.cache.dismissed && !allCompleted && !snoozedActive;
    return {
      visible,
      dismissed: this.cache.dismissed,
      snoozedUntil: this.cache.snoozedUntil,
      completedCount,
      totalCount: items.length,
      allCompleted,
      items,
    };
  }
}
