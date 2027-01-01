import crypto from "node:crypto";
import {
  BUILTIN_AGENT_SKILLS,
  type AgentSkillCategory,
  type AgentSkillItem,
} from "../../../shared/agentSkills";
import type { VizzardDatabasePort } from "../ports";

export interface LearnedWorkflowScript {
  id: string;
  slug: string;
  name: string;
  domain: string;
  description: string;
  code: string;
  version: number;
  runCount: number;
  consecutiveFailures: number;
  staleReason?: string;
  lastUsedAt?: string;
  updatedAt: string;
}

export interface StoredPromptSkill {
  id: string;
  slug: string;
  command: string;
  name: string;
  description: string;
  promptTemplate: string;
  category: AgentSkillCategory;
  modeHint?: "converse" | "research" | "automate";
  domain: string;
  runCount: number;
  updatedAt: string;
}

interface StoredTriggerPayload {
  kind?: "script" | "prompt_skill";
  domain?: string;
  code?: string;
  command?: string;
  promptTemplate?: string;
  category?: AgentSkillCategory;
  modeHint?: "converse" | "research" | "automate";
  runCount?: number;
  staleReason?: string;
}

export const MAX_SAVED_SCRIPT_FAILURES = 2;
const WF_SLUG_PREFIX = "wf:";
const PROMPT_SLUG_PREFIX = "prompt:";

function toWorkflowDbSlug(slug: string): string {
  return slug.startsWith(WF_SLUG_PREFIX) ? slug : `${WF_SLUG_PREFIX}${slug}`;
}

function fromWorkflowDbSlug(dbSlug: string): string {
  return dbSlug.startsWith(WF_SLUG_PREFIX) ? dbSlug.slice(WF_SLUG_PREFIX.length) : dbSlug;
}

function toPromptDbSlug(slug: string): string {
  return slug.startsWith(PROMPT_SLUG_PREFIX) ? slug : `${PROMPT_SLUG_PREFIX}${slug}`;
}

function fromPromptDbSlug(dbSlug: string): string {
  return dbSlug.startsWith(PROMPT_SLUG_PREFIX) ? dbSlug.slice(PROMPT_SLUG_PREFIX.length) : dbSlug;
}

export function normalizeWorkflowSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
}

export function normalizeDomainPattern(raw?: string): string {
  const cleaned = String(raw ?? "").trim().toLowerCase();
  if (!cleaned || cleaned === "*") return "*";
  try {
    const withScheme = /^[a-z]+:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
    return new URL(withScheme).hostname.replace(/^www\./, "") || "*";
  } catch {
    return cleaned.replace(/^www\./, "").replace(/[/\s].*$/, "") || "*";
  }
}

export class WorkflowScriptsStore {
  private readonly database?: VizzardDatabasePort;
  private readonly ownerId: string;
  private readonly memoryFallback = new Map<string, LearnedWorkflowScript>();
  private readonly promptSkillMemoryFallback = new Map<string, StoredPromptSkill>();

  constructor(opts: { database?: VizzardDatabasePort; ownerId?: string } = {}) {
    this.database = opts.database;
    this.ownerId = opts.ownerId ?? "owner-local";
  }

  private hasDb(): boolean {
    return Boolean(this.database && !this.database.isClosed());
  }

  saveScript(input: {
    name: string;
    domain?: string;
    description: string;
    code: string;
  }): LearnedWorkflowScript {
    const name = input.name.trim().slice(0, 80);
    if (!name) throw new Error("Workflow script name is required.");
    const slug = normalizeWorkflowSlug(name);
    if (!slug) throw new Error("Workflow script name must include letters or digits.");
    const code = input.code.trim();
    if (!code || code.length > 32_000) {
      throw new Error("Workflow script code must be between 1 and 32,000 characters.");
    }
    const domain = normalizeDomainPattern(input.domain);
    const description = input.description.trim().slice(0, 400) || `Reusable workflow for ${domain}`;
    const nowIso = new Date().toISOString();

    if (!this.hasDb()) {
      const prev = this.memoryFallback.get(slug);
      const next: LearnedWorkflowScript = {
        id: prev?.id ?? crypto.randomUUID(),
        slug,
        name,
        domain,
        description,
        code,
        version: (prev?.version ?? 0) + 1,
        runCount: prev?.runCount ?? 0,
        consecutiveFailures: 0,
        lastUsedAt: prev?.lastUsedAt,
        updatedAt: nowIso,
      };
      this.memoryFallback.set(slug, next);
      return next;
    }

    const dbSlug = toWorkflowDbSlug(slug);
    const triggersJson = JSON.stringify({
      kind: "script",
      domain,
      code,
      runCount: 0,
    } satisfies StoredTriggerPayload);

    const existing = this.database!.primary.get<{
      id: string;
      slug: string;
      version: number;
      triggers_json: string;
      last_used_at: string | null;
    }>(
      `SELECT id, slug, version, triggers_json, last_used_at
         FROM learned_skills
        WHERE owner_id = ? AND (slug = ? OR slug = ?)
          AND COALESCE(json_extract(triggers_json, '$.kind'), 'script') = 'script'
        LIMIT 1`,
      this.ownerId,
      dbSlug,
      slug,
    );

    if (existing) {
      let prevRunCount = 0;
      try {
        prevRunCount = (JSON.parse(existing.triggers_json) as StoredTriggerPayload).runCount ?? 0;
      } catch {
        prevRunCount = 0;
      }
      const nextVersion = existing.version + 1;
      const mergedTriggers = JSON.stringify({
        kind: "script",
        domain,
        code,
        runCount: prevRunCount,
      } satisfies StoredTriggerPayload);
      this.database!.transactionSync((tx) => {
        tx.run(
          `UPDATE learned_skills
              SET slug = ?,
                  title = ?,
                  instructions = ?,
                  triggers_json = ?,
                  version = ?,
                  status = 'active',
                  consecutive_failures = 0,
                  updated_at = ?
            WHERE id = ?`,
          dbSlug,
          name,
          description,
          mergedTriggers,
          nextVersion,
          nowIso,
          existing.id,
        );
      });
      return {
        id: existing.id,
        slug,
        name,
        domain,
        description,
        code,
        version: nextVersion,
        runCount: prevRunCount,
        consecutiveFailures: 0,
        lastUsedAt: existing.last_used_at ?? undefined,
        updatedAt: nowIso,
      };
    }

    const id = crypto.randomUUID();
    this.database!.transactionSync((tx) => {
      tx.run(
        `INSERT INTO learned_skills
           (id, owner_id, slug, title, instructions, triggers_json, version, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, 'active', ?, ?)`,
        id,
        this.ownerId,
        dbSlug,
        name,
        description,
        triggersJson,
        nowIso,
        nowIso,
      );
    });
    return {
      id,
      slug,
      name,
      domain,
      description,
      code,
      version: 1,
      runCount: 0,
      consecutiveFailures: 0,
      updatedAt: nowIso,
    };
  }

  listScripts(domainFilter?: string): LearnedWorkflowScript[] {
    const filterHost = domainFilter ? normalizeDomainPattern(domainFilter) : undefined;
    let items: LearnedWorkflowScript[] = [];

    if (!this.hasDb()) {
      items = [...this.memoryFallback.values()];
    } else {
      const rows = this.database!.primary.all<{
        id: string;
        slug: string;
        title: string;
        instructions: string;
        triggers_json: string;
        version: number;
        consecutive_failures: number;
        last_used_at: string | null;
        updated_at: string;
      }>(
        `SELECT id, slug, title, instructions, triggers_json, version, consecutive_failures, last_used_at, updated_at
           FROM learned_skills
          WHERE owner_id = ? AND status = 'active'
          ORDER BY COALESCE(last_used_at, updated_at) DESC
          LIMIT 100`,
        this.ownerId,
      );
      for (const row of rows) {
        let meta: StoredTriggerPayload = {};
        try {
          meta = JSON.parse(row.triggers_json) as StoredTriggerPayload;
        } catch {
          meta = {};
        }
        if (!meta.code || (meta.kind && meta.kind !== "script")) continue;
        items.push({
          id: row.id,
          slug: fromWorkflowDbSlug(row.slug),
          name: row.title,
          domain: normalizeDomainPattern(meta.domain),
          description: row.instructions,
          code: meta.code,
          version: row.version,
          runCount: meta.runCount ?? 0,
          consecutiveFailures: row.consecutive_failures,
          lastUsedAt: row.last_used_at ?? undefined,
          updatedAt: row.updated_at,
        });
      }
    }

    if (filterHost && filterHost !== "*") {
      return items.filter(
        (s) =>
          s.domain === "*" ||
          filterHost === s.domain ||
          filterHost.endsWith(`.${s.domain}`),
      );
    }
    return items;
  }

  getScript(nameOrSlug: string, domainHint?: string): LearnedWorkflowScript | undefined {
    const slug = normalizeWorkflowSlug(nameOrSlug);
    const all = this.listScripts();
    const matches = all.filter(
      (s) => s.slug === slug || s.name.toLowerCase() === nameOrSlug.trim().toLowerCase(),
    );
    if (matches.length === 0) return undefined;
    if (domainHint) {
      const host = normalizeDomainPattern(domainHint);
      const exactDomain = matches.find(
        (m) => host === m.domain || host.endsWith(`.${m.domain}`),
      );
      if (exactDomain) return exactDomain;
    }
    return matches[0];
  }

  markScriptOutcome(
    slugOrId: string,
    verdict: "worked" | "stale" | "failed",
    reason?: string,
  ): {
    found: boolean;
    slug?: string;
    status?: "active" | "stale";
    runCount?: number;
    consecutiveFailures?: number;
    staleReason?: string;
  } {
    const normalized = normalizeWorkflowSlug(slugOrId);
    const script = this.listScripts().find(
      (s) => s.slug === slugOrId || s.slug === normalized || s.id === slugOrId,
    );
    if (!script) return { found: false };
    const nowIso = new Date().toISOString();
    const cleanReason = typeof reason === "string" ? reason.trim().slice(0, 300) || undefined : undefined;
    const nextRuns = verdict === "worked" ? script.runCount + 1 : script.runCount;
    const nextFailures =
      verdict === "worked"
        ? 0
        : verdict === "failed"
          ? script.consecutiveFailures + 1
          : script.consecutiveFailures;
    const nextStatus: "active" | "stale" =
      verdict === "stale" || nextFailures >= MAX_SAVED_SCRIPT_FAILURES ? "stale" : "active";
    const nextStaleReason = verdict === "worked" ? undefined : cleanReason ?? script.staleReason;

    if (!this.hasDb()) {
      script.runCount = nextRuns;
      script.consecutiveFailures = nextFailures;
      script.lastUsedAt = nowIso;
      script.updatedAt = nowIso;
      if (nextStaleReason) script.staleReason = nextStaleReason;
      else delete script.staleReason;
      if (nextStatus === "stale") {
        this.memoryFallback.delete(script.slug);
      } else {
        this.memoryFallback.set(script.slug, script);
      }
      return {
        found: true,
        slug: script.slug,
        status: nextStatus,
        runCount: nextRuns,
        consecutiveFailures: nextFailures,
        staleReason: nextStaleReason,
      };
    }

    const mergedTriggers = JSON.stringify({
      kind: "script",
      domain: script.domain,
      code: script.code,
      runCount: nextRuns,
      ...(nextStaleReason ? { staleReason: nextStaleReason } : {}),
    } satisfies StoredTriggerPayload);
    this.database!.transactionSync((tx) => {
      tx.run(
        `UPDATE learned_skills
            SET triggers_json = ?,
                consecutive_failures = ?,
                status = ?,
                last_used_at = ?,
                updated_at = ?
          WHERE id = ?`,
        mergedTriggers,
        nextFailures,
        nextStatus,
        nowIso,
        nowIso,
        script.id,
      );
    });
    return {
      found: true,
      slug: script.slug,
      status: nextStatus,
      runCount: nextRuns,
      consecutiveFailures: nextFailures,
      staleReason: nextStaleReason,
    };
  }

  recordOutcome(slugOrId: string, success: boolean): void {
    this.markScriptOutcome(slugOrId, success ? "worked" : "failed");
  }

  savePromptSkill(input: {
    name: string;
    command?: string;
    description?: string;
    promptTemplate: string;
    category?: AgentSkillCategory;
    modeHint?: "converse" | "research" | "automate";
    domain?: string;
  }): StoredPromptSkill {
    const name = input.name.trim().slice(0, 80);
    if (!name) throw new Error("Skill name is required.");
    const rawCommand = (input.command || name).trim().replace(/^\/+/, "");
    const command = rawCommand
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
    if (!command) throw new Error("Skill /command must include letters or digits.");
    const slug = `skill_${normalizeWorkflowSlug(command)}`;
    const promptTemplate = input.promptTemplate.trim().slice(0, 16_000);
    if (!promptTemplate) throw new Error("Skill prompt instructions are required.");
    const domain = normalizeDomainPattern(input.domain);
    const description =
      (input.description || "").trim().slice(0, 400) || `Custom agent skill /${command}`;
    const category: AgentSkillCategory = input.category ?? "automation";
    const modeHint = input.modeHint;
    const nowIso = new Date().toISOString();

    if (!this.hasDb()) {
      const prev = this.promptSkillMemoryFallback.get(command);
      const next: StoredPromptSkill = {
        id: prev?.id ?? crypto.randomUUID(),
        slug,
        command,
        name,
        description,
        promptTemplate,
        category,
        ...(modeHint ? { modeHint } : {}),
        domain,
        runCount: prev?.runCount ?? 0,
        updatedAt: nowIso,
      };
      this.promptSkillMemoryFallback.set(command, next);
      return next;
    }

    const dbSlug = toPromptDbSlug(slug);
    const existing = this.database!.primary.get<{
      id: string;
      version: number;
      triggers_json: string;
    }>(
      `SELECT id, version, triggers_json
         FROM learned_skills
        WHERE owner_id = ? AND (slug = ? OR slug = ?)
          AND json_extract(triggers_json, '$.kind') = 'prompt_skill'
        LIMIT 1`,
      this.ownerId,
      dbSlug,
      slug,
    );

    if (existing) {
      let prevRunCount = 0;
      try {
        prevRunCount = (JSON.parse(existing.triggers_json) as StoredTriggerPayload).runCount ?? 0;
      } catch {
        prevRunCount = 0;
      }
      const triggersJson = JSON.stringify({
        kind: "prompt_skill",
        command,
        promptTemplate,
        category,
        ...(modeHint ? { modeHint } : {}),
        domain,
        runCount: prevRunCount,
      } satisfies StoredTriggerPayload);
      this.database!.transactionSync((tx) => {
        tx.run(
          `UPDATE learned_skills
              SET slug = ?,
                  title = ?,
                  instructions = ?,
                  triggers_json = ?,
                  version = ?,
                  status = 'active',
                  consecutive_failures = 0,
                  updated_at = ?
            WHERE id = ?`,
          dbSlug,
          name,
          description,
          triggersJson,
          existing.version + 1,
          nowIso,
          existing.id,
        );
      });
      return {
        id: existing.id,
        slug,
        command,
        name,
        description,
        promptTemplate,
        category,
        ...(modeHint ? { modeHint } : {}),
        domain,
        runCount: prevRunCount,
        updatedAt: nowIso,
      };
    }

    const id = crypto.randomUUID();
    const triggersJson = JSON.stringify({
      kind: "prompt_skill",
      command,
      promptTemplate,
      category,
      ...(modeHint ? { modeHint } : {}),
      domain,
      runCount: 0,
    } satisfies StoredTriggerPayload);
    this.database!.transactionSync((tx) => {
      tx.run(
        `INSERT INTO learned_skills
           (id, owner_id, slug, title, instructions, triggers_json, version, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, 'active', ?, ?)`,
        id,
        this.ownerId,
        dbSlug,
        name,
        description,
        triggersJson,
        nowIso,
        nowIso,
      );
    });
    return {
      id,
      slug,
      command,
      name,
      description,
      promptTemplate,
      category,
      ...(modeHint ? { modeHint } : {}),
      domain,
      runCount: 0,
      updatedAt: nowIso,
    };
  }

  listPromptSkills(domainFilter?: string): StoredPromptSkill[] {
    const filterHost = domainFilter ? normalizeDomainPattern(domainFilter) : undefined;
    let items: StoredPromptSkill[] = [];
    if (!this.hasDb()) {
      items = [...this.promptSkillMemoryFallback.values()];
    } else {
      const rows = this.database!.primary.all<{
        id: string;
        slug: string;
        title: string;
        instructions: string;
        triggers_json: string;
        updated_at: string;
      }>(
        `SELECT id, slug, title, instructions, triggers_json, updated_at
           FROM learned_skills
          WHERE owner_id = ? AND status = 'active'
          ORDER BY COALESCE(last_used_at, updated_at) DESC
          LIMIT 100`,
        this.ownerId,
      );
      for (const row of rows) {
        let meta: StoredTriggerPayload = {};
        try {
          meta = JSON.parse(row.triggers_json) as StoredTriggerPayload;
        } catch {
          meta = {};
        }
        if (meta.kind !== "prompt_skill" || !meta.promptTemplate || !meta.command) continue;
        items.push({
          id: row.id,
          slug: fromPromptDbSlug(row.slug),
          command: meta.command,
          name: row.title,
          description: row.instructions,
          promptTemplate: meta.promptTemplate,
          category: meta.category ?? "automation",
          ...(meta.modeHint ? { modeHint: meta.modeHint } : {}),
          domain: normalizeDomainPattern(meta.domain),
          runCount: meta.runCount ?? 0,
          updatedAt: row.updated_at,
        });
      }
    }
    if (filterHost && filterHost !== "*") {
      return items.filter(
        (s) =>
          s.domain === "*" ||
          filterHost === s.domain ||
          filterHost.endsWith(`.${s.domain}`),
      );
    }
    return items;
  }

  getPromptSkill(command: string, domainHint?: string): StoredPromptSkill | undefined {
    const clean = command.trim().replace(/^\/+/, "").toLowerCase();
    if (!clean) return undefined;
    const all = this.listPromptSkills();
    const matches = all.filter(
      (s) => s.command.toLowerCase() === clean || s.slug.toLowerCase() === clean,
    );
    if (matches.length === 0) return undefined;
    if (domainHint) {
      const host = normalizeDomainPattern(domainHint);
      const exactDomain = matches.find(
        (m) => host === m.domain || host.endsWith(`.${m.domain}`),
      );
      if (exactDomain) return exactDomain;
    }
    return matches[0];
  }

  deleteSkillOrScript(idOrSlug: string): boolean {
    const clean = idOrSlug.trim();
    if (!clean) return false;
    let removed = false;
    if (!this.hasDb()) {
      for (const [k, v] of this.memoryFallback.entries()) {
        if (v.id === clean || v.slug === clean || k === clean) {
          this.memoryFallback.delete(k);
          removed = true;
        }
      }
      for (const [k, v] of this.promptSkillMemoryFallback.entries()) {
        if (v.id === clean || v.slug === clean || v.command === clean) {
          this.promptSkillMemoryFallback.delete(k);
          removed = true;
        }
      }
      return removed;
    }
    const norm = normalizeWorkflowSlug(clean);
    const skillSlug = `skill_${norm}`;
    this.database!.transactionSync((tx) => {
      const res = tx.run(
        `UPDATE learned_skills
            SET status = 'disabled',
                updated_at = ?
          WHERE owner_id = ?
            AND COALESCE(json_extract(triggers_json, '$.kind'), 'script') IN ('script', 'prompt_skill')
            AND (id = ? OR slug = ? OR slug = ? OR slug = ? OR slug = ? OR slug = ?)`,
        new Date().toISOString(),
        this.ownerId,
        clean,
        clean,
        toWorkflowDbSlug(norm),
        toPromptDbSlug(skillSlug),
        toPromptDbSlug(clean),
        skillSlug,
      );
      removed = res.changes > 0;
    });
    return removed;
  }

  listAllSkillsCatalog(domainFilter?: string): AgentSkillItem[] {
    const customSkills: AgentSkillItem[] = this.listPromptSkills(domainFilter).map((s) => ({
      id: s.id,
      command: s.command,
      name: s.name,
      category: s.category,
      description: s.description,
      usage: `/${s.command} [details]`,
      promptTemplate: s.promptTemplate,
      ...(s.modeHint ? { modeHint: s.modeHint } : {}),
      builtin: false,
      domain: s.domain,
      runCount: s.runCount,
      kind: "skill" as const,
    }));

    const scriptSkills: AgentSkillItem[] = this.listScripts(domainFilter).map((sc) => ({
      id: sc.id,
      command: sc.slug,
      name: sc.name,
      category: "scripts",
      description: `${sc.description} (${sc.domain})`,
      usage: `/${sc.slug}`,
      promptTemplate: "",
      modeHint: "automate",
      builtin: false,
      domain: sc.domain,
      runCount: sc.runCount,
      kind: "script" as const,
    }));

    return [...customSkills, ...scriptSkills, ...BUILTIN_AGENT_SKILLS];
  }

  forPromptContext(activeUrl?: string): Array<{ name: string; description: string }> {
    const scripts = this.listScripts(activeUrl)
      .filter((s) => s.consecutiveFailures < MAX_SAVED_SCRIPT_FAILURES)
      .slice(0, 8)
      .map((s) => ({
        name: `${s.slug} (${s.domain}, runs=${s.runCount})`,
        description: `${s.description} — optional reusable script; skip it if direct tools fit better or if the page layout changed`,
      }));
    const customSkills = this.listPromptSkills(activeUrl).slice(0, 8).map((sk) => ({
      name: `/${sk.command} (${sk.name})`,
      description: sk.description,
    }));
    return [...customSkills, ...scripts];
  }
}
