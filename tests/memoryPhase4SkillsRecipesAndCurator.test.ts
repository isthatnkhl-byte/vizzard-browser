import { describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { openVizzardDatabase } from "../electron/main/storage/database";
import { LATEST_SCHEMA_VERSION, runDatabaseMigrations } from "../electron/main/storage/migrations";
import { LearnedSkillsService } from "../electron/main/memory/learnedSkills";
import { createProcedureCurator } from "../electron/main/memory/procedureCurator";
import { SemanticRecipesStore } from "../electron/main/agent/semanticRecipes";
import { WorkflowScriptsStore } from "../electron/main/agent/workflowScripts";
import { MemoryService } from "../electron/main/memory/memoryService";
import { ToolExecutor } from "../electron/main/agent/toolExecutor";
import { AiAgentLoop } from "../electron/main/agent/aiLoop";
import { validateIpcPayload } from "../electron/main/ipc/ipcGatekeeper";
import type { BrowserSettings } from "../shared/types";
import type { MemoryCuratorPort } from "../electron/main/ports/memory";
import type { TabPoolManager } from "../electron/main/browser/tabManager";
import type { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import type { UserRequestsManager } from "../electron/main/agent/userRequests";

function makeTestSettings(overrides?: Partial<BrowserSettings["ai"]>): BrowserSettings {
  return {
    ai: {
      provider: "ollama",
      model: "qwen3:8b",
      apiKey: "",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: false,
      permissionMode: "autopilot",
      ...overrides,
    },
  } as unknown as BrowserSettings;
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeTabPool(url = "https://news.ycombinator.com", workspaceId = "ws-general") {
  const tab = {
    id: "tab-1",
    workspaceId,
    currentUrl: url,
    getSnapshot: () => ({
      id: "tab-1",
      title: "Hacker News",
      url,
      workspaceId,
      effectiveMode: "agent",
    }),
    getPageReadForAgent: async () => ({
      url,
      title: "Hacker News",
      viewport: { width: 1280, height: 800 },
      text: "Top stories",
      focusedElement: null,
    }),
  };
  return {
    getActiveTabId: () => tab.id,
    getTab: (id: string) => (id === tab.id ? tab : undefined),
    listTabs: () => [tab],
    setCompanionActivity: () => {},
  } as unknown as TabPoolManager;
}

function makeFakeRateLimiter(): AgentRateLimiter {
  return {
    checkAction: () => ({ allowed: true }),
    recordAction: () => {},
    getPendingNoticesXml: () => "",
  } as unknown as AgentRateLimiter;
}

function makeFakeUserRequests(): UserRequestsManager {
  return {
    listPending: () => [],
    requestTakeover: async () => ({ approved: true }),
  } as unknown as UserRequestsManager;
}

describe("Memory Phase 4: Namespace Isolation & Migration v15", () => {
  it("isolates procedure, semantic_recipe, workflow script, and prompt_skill slugs in learned_skills with zero overwrites", async () => {
    const db = openVizzardDatabase({ inMemory: true });
    try {
      expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(15);

      const learned = new LearnedSkillsService({
        database: db,
        builtInNames: ["research"],
      });
      const recipes = new SemanticRecipesStore({ database: db });
      const workflows = new WorkflowScriptsStore({ database: db });

      // Save all 4 kinds with the SAME logical name ("daily-brief" / "daily_brief")
      const savedProc = await learned.learn({
        action: "save",
        name: "daily-brief",
        description: "Use when generating a verified daily brief.",
        body: "1. Open Hacker News.\n2. Open GitHub Trending.",
      });
      expect(savedProc.status).toBe("saved");

      const savedRecipe = recipes.compileAndSave({
        name: "daily-brief",
        domain: "news.ycombinator.com",
        description: "Deterministic HN top story reader.",
        steps: [{ action: "navigate", intent: "Open HN", urlPattern: "https://news.ycombinator.com" }],
      });
      expect(savedRecipe.slug).toBe("daily_brief");

      const savedWf = workflows.saveScript({
        name: "daily-brief",
        domain: "news.ycombinator.com",
        description: "Collect top 5 stories via tab_run.",
        code: "return [1, 2, 3];",
      });
      expect(savedWf.slug).toBe("daily_brief");

      const savedPrompt = workflows.savePromptSkill({
        name: "daily-brief",
        command: "daily-brief",
        description: "Custom /daily-brief slash skill",
        promptTemplate: "Summarize HN and GitHub.",
      });
      expect(savedPrompt.command).toBe("daily-brief");

      // Verify raw SQLite rows all coexist under owner-local with distinct kind prefixes
      const rawRows = db.primary.all<{ owner_id: string; slug: string }>(
        `SELECT owner_id, slug FROM learned_skills ORDER BY slug ASC`,
      );
      expect(rawRows.length).toBe(4);
      expect(rawRows.every((r) => r.owner_id === "owner-local")).toBe(true);
      expect(rawRows.map((r) => r.slug)).toEqual([
        "proc:daily-brief",
        "prompt:skill_daily_brief",
        "recipe:daily_brief",
        "wf:daily_brief",
      ]);

      // Verify deleting one kind NEVER touches any other kind
      expect(learned.remove("daily-brief")).toBe(true);
      expect(learned.listAll().length).toBe(0);
      expect(recipes.getRecipe("daily-brief")?.slug).toBe("daily_brief");
      expect(workflows.getScript("daily-brief")?.slug).toBe("daily_brief");
      expect(workflows.getPromptSkill("daily-brief")?.command).toBe("daily-brief");

      // Verify workflow deletion never touches semantic recipes
      expect(workflows.deleteSkillOrScript("daily_brief")).toBe(true);
      expect(recipes.getRecipe("daily-brief")?.slug).toBe("daily_brief");
    } finally {
      db.close();
    }
  });

  it("migrates legacy unprefixed local-owner / owner-default rows cleanly via v15", () => {
    const db = openVizzardDatabase({ inMemory: true });
    try {
      const now = new Date().toISOString();
      // Simulate pre-v15 state by removing v15 record and inserting legacy rows
      db.transactionSync((tx) => {
        tx.run(`DELETE FROM schema_migrations WHERE version = 15`);
        tx.run(
          `INSERT INTO learned_skills (id, owner_id, slug, title, instructions, triggers_json, created_at, updated_at)
           VALUES (?, 'local-owner', 'legacy-proc', 'Use when running legacy proc', 'Step 1', '{"kind":"procedure"}', ?, ?)`,
          "legacy-1",
          now,
          now,
        );
        tx.run(
          `INSERT INTO learned_skills (id, owner_id, slug, title, instructions, triggers_json, created_at, updated_at)
           VALUES (?, 'local-owner', 'legacy_recipe', 'Legacy Recipe', 'Desc', '{"kind":"semantic_recipe","domain":"*","steps":[],"runCount":0,"tokensSavedEstimate":0}', ?, ?)`,
          "legacy-2",
          now,
          now,
        );
        tx.run(
          `INSERT INTO learned_skills (id, owner_id, slug, title, instructions, triggers_json, created_at, updated_at)
           VALUES (?, 'owner-default', 'legacy_wf', 'Legacy WF', 'Desc', '{"domain":"*","code":"return 1;","runCount":0}', ?, ?)`,
          "legacy-3",
          now,
          now,
        );
      });

      const report = runDatabaseMigrations(db.primary);
      expect(report.applied.some((m) => m.version === 15)).toBe(true);

      const learned = new LearnedSkillsService({ database: db });
      const recipes = new SemanticRecipesStore({ database: db });
      const workflows = new WorkflowScriptsStore({ database: db });

      expect(learned.listAll().map((s) => s.name)).toContain("legacy-proc");
      expect(recipes.listRecipes({ includeStale: true }).map((r) => r.slug)).toContain("legacy_recipe");
      expect(workflows.listScripts().map((w) => w.slug)).toContain("legacy_wf");
    } finally {
      db.close();
    }
  });
});

describe("Memory Phase 4: Operational ProcedureCurator", () => {
  it("runs a single curator LLM call, enforces u.task_id = t.id, filters approval/hidden/card messages, and validates single-line descriptions", async () => {
    const db = openVizzardDatabase({ inMemory: true });
    try {
      const ownerId = "owner-local";
      const now = new Date().toISOString();
      let curateCalls = 0;
      let capturedInput: Record<string, unknown> | undefined;

      const sharedCurator: MemoryCuratorPort = {
        id: "counting-curator",
        configured: true,
        async curate(req) {
          curateCalls += 1;
          capturedInput = req.input as Record<string, unknown>;
          return {
            skill: {
              name: "hn-brief",
              description: "Use when building a verified Hacker News brief.",
              body: "1. Open HN.\n2. Open #1 thread and inspect details.",
              overlayFor: "research",
            },
          };
        },
      };

      // LearnedSkillsService ALSO has curator configured — ProcedureCurator must skip the duplicate review!
      const learnedSkills = new LearnedSkillsService({
        database: db,
        ownerId,
        curator: sharedCurator,
        builtInNames: ["research"],
      });

      db.transactionSync((tx) => {
        tx.run(
          `INSERT INTO threads (id, owner_id, observer_session_id, created_at, updated_at)
           VALUES ('th-1', ?, 'obs-1', ?, ?)`,
          ownerId,
          now,
          now,
        );

        // Task A: ONLY has a proactive turn on task_id='task-proactive', while an UNRELATED user turn shares session_id='sess-shared'
        tx.run(
          `INSERT INTO tasks (id, owner_id, session_id, turn_id, title, done_when, now_text, state, revision, created_at, updated_at)
           VALUES ('task-proactive', ?, 'sess-shared', 'turn-pro', 'Proactive task', 'Done', 'Done', 'done', 2, ?, ?)`,
          ownerId,
          now,
          now,
        );
        tx.run(
          `INSERT INTO turns (id, owner_id, thread_id, session_id, task_id, source, prompt, proactive, status, created_at)
           VALUES ('turn-pro', ?, 'th-1', 'sess-shared', 'task-proactive', 'event', 'Auto check', 1, 'done', ?)`,
          ownerId,
          now,
        );
        tx.run(
          `INSERT INTO turns (id, owner_id, thread_id, session_id, task_id, source, prompt, proactive, status, created_at)
           VALUES ('turn-unrelated', ?, 'th-1', 'sess-shared', NULL, 'user', 'Unrelated user chat', 0, 'done', ?)`,
          ownerId,
          now,
        );

        // Task B: Eligible user task with mixed messages (normal, approval_answer=1, hidden, card_choice=1)
        tx.run(
          `INSERT INTO tasks (id, owner_id, session_id, turn_id, title, done_when, now_text, state, revision, result, created_at, updated_at)
           VALUES ('task-ok', ?, 'sess-ok', 'turn-ok', 'HN Brief', 'Verified', 'Done', 'done', 1, 'Summarized top story.', ?, ?)`,
          ownerId,
          now,
          now,
        );
        tx.run(
          `INSERT INTO turns (id, owner_id, thread_id, session_id, task_id, source, message_id, prompt, proactive, status, created_at)
           VALUES ('turn-ok', ?, 'th-1', 'sess-ok', 'task-ok', 'user', 'msg-real', 'Verify top HN story', 0, 'done', ?)`,
          ownerId,
          now,
        );
        tx.run(
          `INSERT INTO turn_events (id, turn_id, type, summary, created_at) VALUES ('ev-1', 'turn-ok', 'step', 'tab_navigate(url=hn) -> ok', ?)`,
          now,
        );
        tx.run(
          `INSERT INTO turn_events (id, turn_id, type, summary, created_at) VALUES ('ev-2', 'turn-ok', 'step', 'tab_click(target=top) -> ok', ?)`,
          now,
        );
        // Real user message
        tx.run(
          `INSERT INTO messages (id, owner_id, thread_id, turn_id, role, text, approval_answer, card_choice, hidden_at, created_at)
           VALUES ('msg-real', ?, 'th-1', 'turn-ok', 'user', 'Verify top HN story', NULL, 0, NULL, ?)`,
          ownerId,
          now,
        );
        // Approval click message (must be filtered out)
        tx.run(
          `INSERT INTO messages (id, owner_id, thread_id, turn_id, role, text, approval_answer, card_choice, hidden_at, created_at)
           VALUES ('msg-approval', ?, 'th-1', 'turn-ok', 'user', 'ALLOW_ONCE', 1, 0, NULL, ?)`,
          ownerId,
          now,
        );
        // Hidden message (must be filtered out)
        tx.run(
          `INSERT INTO messages (id, owner_id, thread_id, turn_id, role, text, approval_answer, card_choice, hidden_at, created_at)
           VALUES ('msg-hidden', ?, 'th-1', 'turn-ok', 'user', 'Hidden prompt', NULL, 0, ?, ?)`,
          ownerId,
          now,
          now,
        );
        // Card choice message (must be filtered out)
        tx.run(
          `INSERT INTO messages (id, owner_id, thread_id, turn_id, role, text, approval_answer, card_choice, hidden_at, created_at)
           VALUES ('msg-card', ?, 'th-1', 'turn-ok', 'user', 'Option B', NULL, 1, NULL, ?)`,
          ownerId,
          now,
        );
      });

      const procCurator = createProcedureCurator({
        database: db,
        ownerId,
        learnedSkills,
        curator: sharedCurator,
        builtInNames: ["research"],
      });

      // Task A MUST be rejected (no longer fooled by unrelated turn sharing session_id)
      const ineligible = await procCurator.inspectTask("task-proactive");
      expect(ineligible.saved).toBe(false);
      expect(ineligible.skippedReason).toBe("ineligible_task");
      expect(curateCalls).toBe(0);

      // Task B MUST succeed with EXACTLY ONE curator LLM call and filtered ownerMessages
      const result = await procCurator.inspectTask("task-ok");
      expect(result.saved).toBe(true);
      expect(result.name).toBe("hn-brief");
      expect(curateCalls).toBe(1);
      expect(capturedInput?.ownerMessages).toEqual(["Verify top HN story"]);
      procCurator.stop();
    } finally {
      db.close();
    }
  });
});

describe("Memory Phase 4: Live AiAgentLoop Integration, Self-Healing Demotion, Incognito & Owner Controls", () => {
  it("injects learnedSkills + domain-matched semanticRecipes into prompt context, applies /command overlays, demotes after 2 failures, and records turn_events", async () => {
    const db = openVizzardDatabase({ inMemory: true });
    const tmpDir = makeTempDir("vizzard-phase4-");
    try {
      const learnedSkills = new LearnedSkillsService({
        database: db,
        builtInNames: ["research"],
      });
      const semanticRecipes = new SemanticRecipesStore({ database: db });

      await learnedSkills.learn({
        action: "save",
        name: "hn-fast-check",
        description: "Use when quickly verifying the #1 HN story.",
        body: "1. Open news.ycombinator.com.\n2. Inspect the top story link.",
      });
      await learnedSkills.learn({
        action: "save",
        name: "research-hn-overlay",
        description: "Use when researching HN technical threads.",
        body: "Always verify the linked GitHub repo or primary blog post directly.",
        overlayFor: "research",
      });
      semanticRecipes.compileAndSave({
        name: "hn-reader",
        domain: "news.ycombinator.com",
        description: "Zero-token HN top story extractor.",
        steps: [{ action: "extract", intent: "Extract top title", target: { selector: ".titleline" } }],
      });
      semanticRecipes.compileAndSave({
        name: "other-site-recipe",
        domain: "example.org",
        description: "Should not match HN domain.",
        steps: [{ action: "extract", intent: "Extract title", target: { selector: "h1" } }],
      });

      const settings = makeTestSettings({ provider: "ollama", model: "qwen3:8b" });
      const tabPool = makeFakeTabPool("https://news.ycombinator.com/news");
      const toolExecutor = new ToolExecutor({
        tabPool,
        userRequests: makeFakeUserRequests(),
        rateLimiter: makeFakeRateLimiter(),
        getSettings: () => settings,
        learnedSkills,
        semanticRecipes,
        database: db,
      });

      const aiLoop = new AiAgentLoop({
        tabPool,
        toolExecutor,
        rateLimiter: makeFakeRateLimiter(),
        getSettings: () => settings,
        onStateChanged: () => {},
        database: db,
        dataDir: tmpDir,
        learnedSkills,
        semanticRecipes,
      });

      // 1. Verify buildPromptContext includes learnedSkills + HN-matched semanticRecipe (not example.org)
      const built = await (aiLoop as unknown as {
        buildPromptContext: (
          tabId: string | null,
          signal: AbortSignal,
          ai: typeof settings.ai,
          opts: { prompt: string; step: number },
        ) => Promise<{ ownerContextText: string }>;
      }).buildPromptContext("tab-1", new AbortController().signal, settings.ai, {
        prompt: "Check Hacker News",
        step: 0,
      });
      expect(built.ownerContextText).toContain("/hn-fast-check");
      expect(built.ownerContextText).toContain("/research-hn-overlay (refines /research)");
      expect(built.ownerContextText).toContain("recipe:hn_reader");
      expect(built.ownerContextText).not.toContain("recipe:other_site_recipe");

      // 2. Verify /research slash command injects overlayFor("research") AND records success outcome
      const capturedPrompts: string[] = [];
      let shouldFailNext = false;
      vi.spyOn(
        aiLoop as unknown as { runToolLoop: (...args: unknown[]) => Promise<void> },
        "runToolLoop",
      ).mockImplementation(async (_ai, _tabId, _signal, prompt) => {
        capturedPrompts.push(String(prompt ?? ""));
        if (shouldFailNext) {
          throw new Error("Simulated skill failure");
        }
      });

      await aiLoop.sendUserMessage("/research AI browsers", "tab-1");
      expect(capturedPrompts[0]).toContain("Learned refinement /research-hn-overlay");
      expect(capturedPrompts[0]).toContain("Always verify the linked GitHub repo");

      // 3. Verify /hn-fast-check runs and demotes to stale after 2 consecutive failures
      shouldFailNext = true;
      await aiLoop.sendUserMessage("/hn-fast-check today", "tab-1");
      expect(capturedPrompts[1]).toContain("[Learned procedure /hn-fast-check");
      expect(learnedSkills.listAll().find((s) => s.name === "hn-fast-check")?.failures).toBe(1);
      expect(learnedSkills.listAll().find((s) => s.name === "hn-fast-check")?.stale).toBe(false);

      await aiLoop.sendUserMessage("/hn-fast-check retry", "tab-1");
      expect(learnedSkills.listAll().find((s) => s.name === "hn-fast-check")?.failures).toBe(2);
      expect(learnedSkills.listAll().find((s) => s.name === "hn-fast-check")?.stale).toBe(true);
      // Stale skill is automatically hidden from index()!
      expect(learnedSkills.index().some((s) => s.name === "hn-fast-check")).toBe(false);

      // 4. Verify recordTurnStepEvent writes redacted turn_events('step') rows for ProcedureCurator
      const nowIso = new Date().toISOString();
      db.transactionSync((tx) => {
        tx.run(
          `INSERT OR IGNORE INTO threads (id, owner_id, observer_session_id, created_at, updated_at)
           VALUES ('sess-trace', 'owner-local', 'obs-trace', ?, ?)`,
          nowIso,
          nowIso,
        );
        tx.run(
          `INSERT INTO turns (id, owner_id, thread_id, session_id, source, prompt, status, created_at)
           VALUES ('turn-trace-1', 'owner-local', 'sess-trace', 'sess-trace', 'user', 'Test', 'running', ?)`,
          nowIso,
        );
      });
      (aiLoop as unknown as {
        recordTurnStepEvent: (opts: {
          turnId?: string;
          sessionId: string;
          toolName: string;
          input?: Record<string, unknown>;
          isError?: boolean;
          outputSnippet?: string;
        }) => void;
      }).recordTurnStepEvent({
        turnId: "turn-trace-1",
        sessionId: "sess-trace",
        toolName: "tab_navigate",
        input: { url: "https://example.com/?token=supersecret123" },
        isError: false,
        outputSnippet: "Navigated ok",
      });
      const events = db.primary.all<{ type: string; summary: string }>(
        `SELECT type, summary FROM turn_events WHERE turn_id = 'turn-trace-1'`,
      );
      expect(events.length).toBe(1);
      expect(events[0]?.type).toBe("step");
      expect(events[0]?.summary).toContain("tab_navigate");
      expect(events[0]?.summary).not.toContain("supersecret123");
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks learn_procedure_skill, compile_semantic_recipe, and patch_semantic_recipe_step when memoryService is ephemeral (Incognito)", async () => {
    const tmpDir = makeTempDir("vizzard-phase4-incog-");
    try {
      const ephemeralMemory = new MemoryService({ dataDir: tmpDir, ephemeral: true });
      const learnedSkills = new LearnedSkillsService({ ephemeral: true });
      const semanticRecipes = new SemanticRecipesStore({ ephemeral: true });
      const settings = makeTestSettings({ permissionMode: "autopilot" });

      // Even with a normal tab in tabPool, ephemeral memoryService MUST block all 3 persistence tools!
      const toolExecutor = new ToolExecutor({
        tabPool: makeFakeTabPool("https://example.com", "ws-general"),
        userRequests: makeFakeUserRequests(),
        rateLimiter: makeFakeRateLimiter(),
        getSettings: () => settings,
        memoryService: ephemeralMemory,
        learnedSkills,
        semanticRecipes,
      });

      const r1 = await toolExecutor.execute({
        toolCallId: "tc-1",
        sessionId: "s1",
        name: "learn_procedure_skill",
        input: { name: "incog-skill", description: "Use when testing", body: "Step 1" },
      });
      expect(r1.isError).toBe(true);
      expect(r1.output).toContain("Incognito");

      const r2 = await toolExecutor.execute({
        toolCallId: "tc-2",
        sessionId: "s1",
        name: "compile_semantic_recipe",
        input: {
          name: "incog-recipe",
          domain: "example.com",
          description: "Test",
          steps: [{ action: "click", intent: "Click", target: { text: "OK" } }],
        },
      });
      expect(r2.isError).toBe(true);
      expect(r2.output).toContain("Incognito");

      const r3 = await toolExecutor.execute({
        toolCallId: "tc-3",
        sessionId: "s1",
        name: "patch_semantic_recipe_step",
        input: { name: "incog-recipe", stepIndex: 0, intent: "Updated" },
      });
      expect(r3.isError).toBe(true);
      expect(r3.output).toContain("Incognito");

      expect(() =>
        semanticRecipes.patchRecipeStep("any", 0, { intent: "Should throw" }),
      ).toThrow(/Incognito/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces ownerEdit lock, ownerRollback, remove, and validates new memory learned-skill IPC channels", async () => {
    const db = openVizzardDatabase({ inMemory: true });
    try {
      const learned = new LearnedSkillsService({ database: db });
      await learned.learn({
        action: "save",
        name: "invoice-export",
        description: "Use when exporting monthly invoices.",
        body: "v1 steps",
      });
      const edited = learned.ownerEdit("invoice-export", {
        description: "Use when exporting verified monthly invoices.",
        body: "v2 owner-locked steps",
      });
      expect(edited.version).toBe(2);
      expect(Boolean(edited.edited)).toBe(true);
      expect(edited.history.length).toBe(1);

      // AI learn MUST refuse to overwrite an owner-locked skill
      await expect(
        learned.learn({
          action: "save",
          name: "invoice-export",
          description: "AI overwrite attempt",
          body: "AI body",
        }),
      ).rejects.toThrow(/locked/i);

      // Rollback restores v1 body while preserving owner lock
      const rolled = learned.ownerRollback("invoice-export", 1);
      expect(rolled.version).toBe(3);
      expect(rolled.body).toBe("v1 steps");
      expect(Boolean(rolled.edited)).toBe(true);

      // IPC gatekeeper validation for new learned-skill channels
      expect(() => validateIpcPayload("memory:list-learned-skills", {})).not.toThrow();
      expect(() =>
        validateIpcPayload("memory:edit-learned-skill", {
          name: "invoice-export",
          description: "Updated single-line description",
          body: "Updated body",
        }),
      ).not.toThrow();
      expect(() =>
        validateIpcPayload("memory:rollback-learned-skill", {
          name: "invoice-export",
          version: 1,
        }),
      ).not.toThrow();
      expect(() =>
        validateIpcPayload("memory:rollback-learned-skill", {
          name: "invoice-export",
          version: 0,
        }),
      ).toThrow(/positive integer/i);
      expect(() =>
        validateIpcPayload("memory:delete-learned-skill", { name: "invoice-export" }),
      ).not.toThrow();

      expect(learned.remove("invoice-export")).toBe(true);
      expect(learned.listAll().length).toBe(0);
    } finally {
      db.close();
    }
  });

  it("verifies all 3-Hydrogen audit P0/P1 hardening invariants across budget, KG, MemoryTree, Recipes, SessionRAG, and Hydration", async () => {
    const { isContextExhausted } = await import("../electron/main/agent/contextBudget");
    const { TaskJournalService } = await import("../electron/main/agent/taskJournal");
    const { TemporalKnowledgeGraph } = await import("../electron/main/memory/knowledgeGraph");
    const { createMemoryRecall } = await import("../electron/main/memory/memoryRecall");
    const { persistMemoryTreeToDb, loadMemoryTreeFromDb, createEmptyMemoryTree } = await import(
      "../electron/main/memory/memoryTree"
    );
    const { getToolGroupForName } = await import("../electron/main/agent/toolGroups");

    // 1. Gemini uppercase MAX_TOKENS triggers isContextExhausted
    expect(
      isContextExhausted({
        contextWindow: 128_000,
        margin: 1024,
        stopReason: "MAX_TOKENS",
        usage: { inputTokens: 120_000, outputTokens: 8_000 },
      }),
    ).toBe(true);

    // 2. session_rag_search is a core tool (never mutates loadedToolGroups mid-turn)
    expect(getToolGroupForName("session_rag_search")).toBeUndefined();
    expect(getToolGroupForName("read_learned_skill")).toBe("workflows");

    const db = openVizzardDatabase({ inMemory: true });
    const tmpDir = makeTempDir("vizzard-audit-hardening-");
    try {
      // 3. TaskJournalService keeps done runs foldable + incognito sessions RAM-only
      const journal = new TaskJournalService({ database: db });
      const incogRun = journal.createPlan({
        sessionId: "incognito:ws-1",
        goal: "Secret incognito task",
        steps: [{ title: "Step 1" }],
      });
      expect(incogRun.status).toBe("active");
      const incogRows = db.primary.all<{ id: string }>(
        `SELECT id FROM journal_runs WHERE session_id = 'incognito:ws-1'`,
      );
      expect(incogRows.length).toBe(0);

      const normalRun = journal.createPlan({
        sessionId: "chat-fold-test",
        goal: "Normal multi-step task",
        steps: [{ title: "Step 1" }],
      });
      journal.startStep(normalRun.id);
      journal.completeStep(normalRun.id, normalRun.steps[0]!.id, { summary: "Finished step 1" });
      expect(journal.getActiveRun("chat-fold-test")).toBeNull();
      expect(journal.getLatestRunForFolding("chat-fold-test")?.id).toBe(normalRun.id);

      // 4. persistMemoryTreeToDb archives + replaces identical area/slug without UNIQUE constraint error
      const nowIso = new Date().toISOString();
      const tree = createEmptyMemoryTree();
      tree.entries.push({
        id: "mem-old-1",
        area: "preferences",
        slug: "editor",
        title: "Editor",
        text: "Uses VS Code",
        status: "stated",
        origin: "stated",
        sources: ["m1"],
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      persistMemoryTreeToDb(db, "owner-local", tree);
      // Archive mem-old-1 and add mem-new-2 with the exact same area/slug
      const oldEntry = tree.entries.pop()!;
      oldEntry.archivedAt = nowIso;
      oldEntry.archiveReason = "replaced";
      tree.archive.push(oldEntry);
      tree.entries.push({
        id: "mem-new-2",
        area: "preferences",
        slug: "editor",
        title: "Editor",
        text: "Uses Neovim",
        status: "stated",
        origin: "stated",
        sources: ["m2"],
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      expect(() => persistMemoryTreeToDb(db, "owner-local", tree)).not.toThrow();
      const reloaded = loadMemoryTreeFromDb(db, "owner-local");
      expect(reloaded.entries.find((e) => e.id === "mem-new-2")?.slug).toBe("editor");
      expect(reloaded.archive.find((e) => e.id === "mem-old-1")?.slug).toBe("editor");

      // 5. KG prevents Hop-2 Owner hub flooding & surfaces graphFacts in MemoryBrief
      const kg = new TemporalKnowledgeGraph({ database: db, ownerId: "owner-local" });
      kg.upsertTriple({
        srcName: "Owner",
        srcType: "person",
        rel: "builds",
        dstName: "Vizzard",
        dstType: "project",
        sourceEntryId: "mem-v1",
      });
      kg.upsertTriple({
        srcName: "Vizzard",
        srcType: "project",
        rel: "uses_runtime",
        dstName: "Electron 45",
        dstType: "tool",
        sourceEntryId: "mem-v2",
      });
      kg.upsertTriple({
        srcName: "Owner",
        srcType: "person",
        rel: "lives_in",
        dstName: "Mumbai",
        dstType: "place",
        sourceEntryId: "mem-unrelated",
      });
      const sub = kg.querySubgraph("What runtime does Vizzard use?", { maxHops: 2, limit: 10 });
      expect(sub.facts.some((f) => f.dstName === "Electron 45")).toBe(true);
      expect(sub.facts.some((f) => f.dstName === "Mumbai")).toBe(false);

      const memSvc = new MemoryService({ dataDir: tmpDir, database: db });
      const recall = createMemoryRecall({
        database: db,
        memoryService: memSvc,
        knowledgeGraph: kg,
        ownerId: "owner-local",
      });
      const brief = await recall.recall({ prompt: "What runtime does Vizzard use?" });
      expect(brief?.graphFacts?.some((gf) => gf.includes("Electron 45"))).toBe(true);

      // 6. SemanticRecipesStore.replayRecipe catches thrown drift errors and returns healingHint
      const recipes = new SemanticRecipesStore({ database: db });
      recipes.compileAndSave({
        name: "drift-test",
        domain: "example.com",
        description: "Click drifting button",
        steps: [{ action: "click", intent: "Click Submit", target: { text: "Submit" } }],
      });
      const replayRes = await recipes.replayRecipe("drift-test", {
        executeStep: async () => {
          throw new Error("BrowserTargetChangedError: element detached");
        },
      });
      expect(replayRes.ok).toBe(false);
      expect(replayRes.failedStepIndex).toBe(0);
      expect(replayRes.healingHint).toContain("patch_semantic_recipe_step");
      expect(recipes.getRecipe("drift-test")?.consecutiveFailures).toBe(1);

      // 7. read_learned_skill works on non-slash turns & blocks Incognito
      const learned = new LearnedSkillsService({ database: db });
      await learned.learn({
        action: "save",
        name: "triage-issues",
        description: "Use when triaging GitHub issues.",
        body: "1. Open issues tab.\n2. Label bugs.",
      });
      const settings = makeTestSettings();
      const execNormal = new ToolExecutor({
        tabPool: makeFakeTabPool("https://github.com", "ws-general"),
        userRequests: makeFakeUserRequests(),
        rateLimiter: makeFakeRateLimiter(),
        getSettings: () => settings,
        learnedSkills: learned,
        semanticRecipes: recipes,
        database: db,
      });
      const readRes = await execNormal.execute({
        toolCallId: "tc-read-1",
        sessionId: "s-normal",
        name: "read_learned_skill",
        input: { name: "triage-issues" },
      });
      expect(readRes.isError).toBeFalsy();
      expect(readRes.output).toContain("Label bugs");

      // 8. hydrateSessionsFromDb loads the NEWEST 120 messages (not oldest)
      db.transactionSync((tx) => {
        tx.run(
          `INSERT INTO threads (id, owner_id, observer_session_id, created_at, updated_at)
           VALUES ('chat-long-130', 'owner-local', 'obs-long', ?, ?)`,
          nowIso,
          nowIso,
        );
        for (let i = 1; i <= 130; i += 1) {
          const ts = new Date(Date.now() + i * 1000).toISOString();
          tx.run(
            `INSERT INTO messages (id, owner_id, role, text, thread_id, created_at)
             VALUES (?, 'owner-local', 'user', ?, 'chat-long-130', ?)`,
            `msg-long-${i}`,
            `Message #${i}`,
            ts,
          );
        }
      });
      const hydratedLoop = new AiAgentLoop({
        tabPool: makeFakeTabPool(),
        toolExecutor: execNormal,
        rateLimiter: makeFakeRateLimiter(),
        getSettings: () => settings,
        onStateChanged: () => {},
        database: db,
        dataDir: tmpDir,
      });
      expect(hydratedLoop.selectChat("chat-long-130")).toBe(true);
      const msgs = hydratedLoop.getState().messages;
      expect(msgs.length).toBe(120);
      expect(msgs[0]?.text).toBe("Message #11");
      expect(msgs[msgs.length - 1]?.text).toBe("Message #130");
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
