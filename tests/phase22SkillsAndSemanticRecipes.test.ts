import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createVizzardApplication } from "../electron/main/composition";
import { openVizzardDatabase } from "../electron/main/storage/database";
import {
  LearnedSkillsService,
  MAX_LEARNED_SKILLS,
  MAX_SKILL_HISTORY,
  STALE_FAILURE_THRESHOLD,
} from "../electron/main/memory/learnedSkills";
import { createProcedureCurator } from "../electron/main/memory/procedureCurator";
import {
  ESTIMATED_TOKENS_PER_STEP,
  SEMANTIC_RECIPE_STALE_THRESHOLD,
  SemanticRecipesStore,
  type SemanticRecipeStep,
} from "../electron/main/agent/semanticRecipes";
import type { MemoryCuratorPort } from "../electron/main/ports/memory";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
    } catch {
      // ignore Windows transient lock on temp cleanup
    }
  }
});

describe("Phase 22: LearnedSkillsService", () => {
  it("saves, patches with bounded history (max 5), enforces owner-edit locks, and rejects secrets", async () => {
    const db = openVizzardDatabase({ inMemory: true });
    try {
      const service = new LearnedSkillsService({
        database: db,
        builtInNames: ["summarize", "research", "extract"],
      });

      // Secret rejection
      await expect(
        service.learn(
          {
            action: "save",
            name: "bad-secret-skill",
            description: "Use when deploying",
            body: "Use key sk-proj-1234567890abcdefghijklmnop1234567890 to deploy.",
          },
          "turn-1",
        ),
      ).rejects.toThrow(/passwords, keys, tokens/i);

      // Valid save
      const saved = await service.learn(
        {
          action: "save",
          name: "triage-github-prs",
          description: "Use when triaging open GitHub pull requests.",
          body: "Step 1: open PR list.\nStep 2: check CI status.",
          overlayFor: "research",
        },
        "turn-2",
      );
      expect(saved.status).toBe("saved");
      expect(saved.name).toBe("triage-github-prs");

      // Exact overlayFor match
      expect(service.overlayFor("research")[0]?.name).toBe("triage-github-prs");
      expect(service.overlayFor("summarize")).toHaveLength(0);
      expect(service.overlayFor("res")).toHaveLength(0);

      // Patch 7 times -> version history capped at MAX_SKILL_HISTORY (5)
      for (let i = 1; i <= 7; i += 1) {
        const prev = i === 1 ? "Step 2: check CI status." : `Step 2: check CI status v${i - 1}.`;
        const next = `Step 2: check CI status v${i}.`;
        const patched = await service.learn(
          { action: "patch", name: "triage-github-prs", old: prev, new: next },
          `turn-patch-${i}`,
        );
        expect(patched.status).toBe("updated");
      }

      const full = service.listAll().find((s) => s.name === "triage-github-prs");
      expect(full).toBeDefined();
      expect(full!.history.length).toBe(MAX_SKILL_HISTORY);
      expect(full!.body).toContain("v7");

      // Owner edit locks AI from overwriting
      const edited = service.ownerEdit("triage-github-prs", {
        body: "Owner canonical procedure: review diff then run tests.",
      });
      expect(Boolean(edited.edited)).toBe(true);

      await expect(
        service.learn(
          {
            action: "save",
            name: "triage-github-prs",
            description: "AI overwrite attempt",
            body: "AI trying to overwrite owner edit",
          },
          "turn-ai-overwrite",
        ),
      ).rejects.toThrow(/owner edited skill/i);

      // Owner rollback restores prior body
      const priorVersion = edited.history[edited.history.length - 1]!.version;
      const rolled = service.ownerRollback("triage-github-prs", priorVersion);
      expect(rolled.body).toContain("v7");
      expect(Boolean(rolled.edited)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("auto-demotes to stale at 2 consecutive failures, hides from index/overlayFor, and heals on success", async () => {
    const db = openVizzardDatabase({ inMemory: true });
    try {
      const service = new LearnedSkillsService({
        database: db,
        builtInNames: ["extract"],
      });

      await service.learn(
        {
          action: "save",
          name: "invoice-csv-export",
          description: "Use when exporting monthly invoice tables.",
          body: "Open billing page, filter by month, click Export CSV.",
          overlayFor: "extract",
        },
        "turn-1",
      );

      expect(service.index().map((s) => s.name)).toContain("invoice-csv-export");
      expect(service.overlayFor("extract")[0]?.name).toBe("invoice-csv-export");

      // Failure 1 -> still active
      const fail1 = service.recordOutcome("invoice-csv-export", false);
      expect(fail1?.failures).toBe(1);
      expect(fail1?.stale).toBe(false);

      // Failure 2 -> demoted to stale, hidden from index and overlayFor
      const fail2 = service.recordOutcome("invoice-csv-export", false);
      expect(fail2?.failures).toBe(STALE_FAILURE_THRESHOLD);
      expect(fail2?.stale).toBe(true);
      expect(service.index().map((s) => s.name)).not.toContain("invoice-csv-export");
      expect(service.overlayFor("extract")).toHaveLength(0);

      // Re-learning heals stale skill back to active
      const healed = await service.learn(
        {
          action: "save",
          name: "invoice-csv-export",
          description: "Use when exporting monthly invoice tables.",
          body: "Open billing -> Statements -> Export CSV.",
          overlayFor: "extract",
        },
        "turn-heal",
      );
      expect(healed.status).toBe("updated");
      const healedSkill = service.listAll().find((s) => s.name === "invoice-csv-export");
      expect(healedSkill?.stale).toBe(false);
      expect(healedSkill?.failures).toBe(0);
      expect(service.overlayFor("extract")[0]?.name).toBe("invoice-csv-export");
    } finally {
      db.close();
    }
  });

  it("enforces MAX_LEARNED_SKILLS = 40 via 2-pass eviction while preserving owner-edited skills", async () => {
    const db = openVizzardDatabase({ inMemory: true });
    try {
      const service = new LearnedSkillsService({ database: db });

      // Save 1 owner-edited skill first (oldest)
      await service.learn(
        {
          action: "save",
          name: "pinned-owner-skill",
          description: "Owner protected skill",
          body: "Always keep this skill.",
        },
        "turn-0",
      );
      service.ownerEdit("pinned-owner-skill", { description: "Owner protected skill" });

      // Fill up to 42 skills
      for (let i = 1; i <= MAX_LEARNED_SKILLS + 2; i += 1) {
        await service.learn(
          {
            action: "save",
            name: `skill-slot-${String(i).padStart(2, "0")}`,
            description: `Procedure ${i}`,
            body: `Step ${i}: execute workflow cleanly.`,
          },
          `turn-${i}`,
        );
      }

      const all = service.listAll();
      expect(all.length).toBeLessThanOrEqual(MAX_LEARNED_SKILLS);
      // Owner-edited skill must survive eviction
      expect(all.some((s) => s.name === "pinned-owner-skill")).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe("Phase 22: ProcedureCurator", () => {
  it("skips ineligible tasks and curates eligible multi-step tasks, healing matching stale skills", async () => {
    const db = openVizzardDatabase({ inMemory: true });
    try {
      const ownerId = "owner-local";
      const now = new Date().toISOString();

      const learnedSkills = new LearnedSkillsService({
        database: db,
        builtInNames: ["research"],
      });

      // Pre-seed a stale skill that the curator should heal
      await learnedSkills.learn(
        {
          action: "save",
          name: "hn-github-brief",
          description: "Use for daily HN + GitHub briefs.",
          body: "Old steps",
        },
        "turn-old",
      );
      learnedSkills.recordOutcome("hn-github-brief", false);
      learnedSkills.recordOutcome("hn-github-brief", false);
      expect(learnedSkills.listAll().find((s) => s.name === "hn-github-brief")?.stale).toBe(true);

      // Seed DB with 2 tasks:
      // (A) ineligible task (only 1 step, revision 1)
      // (B) eligible task (2 steps, state='done', non-proactive user turn)
      db.transactionSync((tx) => {
        tx.run(
          `INSERT INTO threads (id, owner_id, observer_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
          "thread-1",
          ownerId,
          "obs-1",
          now,
          now,
        );
        tx.run(
          `INSERT INTO tasks (id, owner_id, session_id, turn_id, title, done_when, now_text, state, revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'done', 1, ?, ?)`,
          "task-short",
          ownerId,
          "sess-short",
          "turn-short",
          "Quick lookup",
          "Checked one page",
          "Done",
          now,
          now,
        );
        tx.run(
          `INSERT INTO turns (id, owner_id, thread_id, session_id, task_id, source, prompt, proactive, status, created_at)
           VALUES (?, ?, ?, ?, ?, 'user', ?, 0, 'done', ?)`,
          "turn-short",
          ownerId,
          "thread-1",
          "sess-short",
          "task-short",
          "Check HN",
          now,
        );
        tx.run(
          `INSERT INTO turn_events (id, turn_id, type, summary, created_at) VALUES (?, ?, 'step', ?, ?)`,
          "ev-short-1",
          "turn-short",
          "Read one page",
          now,
        );

        tx.run(
          `INSERT INTO tasks (id, owner_id, session_id, turn_id, title, done_when, now_text, state, revision, result, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'done', 1, ?, ?, ?)`,
          "task-multi",
          ownerId,
          "sess-multi",
          "turn-multi",
          "Daily HN & GitHub Brief",
          "Verified top stories and repos",
          "Done",
          "Verified top stories and repos.",
          now,
          now,
        );
        tx.run(
          `INSERT INTO turns (id, owner_id, thread_id, session_id, task_id, source, prompt, proactive, status, created_at)
           VALUES (?, ?, ?, ?, ?, 'user', ?, 0, 'done', ?)`,
          "turn-multi",
          ownerId,
          "thread-1",
          "sess-multi",
          "task-multi",
          "Open HN and GitHub Trending, verify #1 inside each link, and summarize.",
          now,
        );
        tx.run(
          `INSERT INTO turn_events (id, turn_id, type, summary, created_at) VALUES (?, ?, 'step', ?, ?)`,
          "ev-multi-1",
          "turn-multi",
          "Opened Hacker News and read top stories",
          now,
        );
        tx.run(
          `INSERT INTO turn_events (id, turn_id, type, summary, created_at) VALUES (?, ?, 'step', ?, ?)`,
          "ev-multi-2",
          "turn-multi",
          "Opened GitHub Trending and inspected #1 README",
          now,
        );
        tx.run(
          `INSERT INTO messages (id, owner_id, thread_id, turn_id, role, text, approval_answer, created_at)
           VALUES (?, ?, ?, ?, 'user', ?, 0, ?)`,
          "msg-multi-1",
          ownerId,
          "thread-1",
          "turn-multi",
          "Open HN and GitHub Trending, verify #1 inside each link, and summarize.",
          now,
        );
      });

      const fakeCurator: MemoryCuratorPort = {
        id: "test-procedure-curator",
        configured: true,
        async curate() {
          return {
            skill: {
              name: "hn-github-brief",
              description: "Use when generating a verified daily HN and GitHub Trending brief.",
              body: "1. Open HN and GitHub Trending in separate tabs.\n2. Click into #1 thread and #1 repo to verify details.",
              overlayFor: "research",
            },
          };
        },
      };

      const curator = createProcedureCurator({
        database: db,
        ownerId,
        learnedSkills,
        curator: fakeCurator,
        builtInNames: ["research"],
      });

      const skipped = await curator.inspectTask("task-short");
      expect(skipped.saved).toBe(false);
      expect(skipped.skippedReason).toBe("below_complexity_threshold");

      const curated = await curator.inspectTask("task-multi");
      expect(curated.saved).toBe(true);
      expect(curated.name).toBe("hn-github-brief");

      const healed = learnedSkills.listAll().find((s) => s.name === "hn-github-brief");
      expect(healed?.stale).toBe(false);
      expect(healed?.failures).toBe(0);
      expect(healed?.overlayFor).toBe("research");
      expect(healed?.body).toContain("Click into #1 thread");
      curator.stop();
    } finally {
      db.close();
    }
  });
});

describe("Future Feature #07: Compiled Semantic Recipes (Zero-Token Replay & Single-Step Self-Healing)", () => {
  it("compiles semantic recipes, replays for 0 LLM tokens, marks stale on drift, and self-heals a single step", async () => {
    const db = openVizzardDatabase({ inMemory: true });
    try {
      const store = new SemanticRecipesStore({ database: db });

      const steps: SemanticRecipeStep[] = [
        {
          action: "navigate",
          intent: "Open GitHub Trending",
          urlPattern: "https://github.com/trending",
        },
        {
          action: "click",
          intent: "Open language filter dropdown",
          target: { role: "button", name: "Language: Any" },
        },
        {
          action: "extract",
          intent: "Read top trending repositories",
        },
      ];

      // Refuse secrets in recipes
      expect(() =>
        store.compileAndSave({
          name: "secret-recipe",
          domain: "github.com",
          description: "Bad recipe",
          steps: [
            {
              action: "type",
              intent: "Enter token",
              target: { role: "textbox", name: "Token" },
              value: "ghp_1234567890abcdefghijklmnopqrstuvwxyz12",
            },
          ],
        }),
      ).toThrow(/secret/i);

      const compiled = store.compileAndSave({
        name: "github-trending-scan",
        domain: "github.com",
        description: "Deterministically scan GitHub Trending repositories for $0 tokens.",
        steps,
      });
      expect(compiled.slug).toBe("github_trending_scan");
      expect(compiled.steps.length).toBe(3);

      // 1. Successful zero-token replay
      const okReplay = await store.replayRecipe("github-trending-scan", {
        async executeStep(step) {
          return { ok: true, output: `done:${step.action}` };
        },
      });
      expect(okReplay.ok).toBe(true);
      expect(okReplay.tokensUsed).toBe(0);
      expect(okReplay.estimatedTokensSaved).toBe(3 * ESTIMATED_TOKENS_PER_STEP);
      expect(okReplay.completedSteps).toBe(3);

      // 2. Simulate UI drift on step 1 twice -> auto-stale + single-step healingHint
      for (let attempt = 1; attempt <= SEMANTIC_RECIPE_STALE_THRESHOLD; attempt += 1) {
        const failed = await store.replayRecipe("github-trending-scan", {
          async executeStep(step, idx) {
            if (idx === 1) {
              return { ok: false, error: 'Target role="button" name="Language: Any" not found' };
            }
            return { ok: true, output: `done:${step.action}` };
          },
        });
        expect(failed.ok).toBe(false);
        expect(failed.failedStepIndex).toBe(1);
        expect(failed.healingHint).toContain("stepIndex: 1");
      }

      const staleRecipe = store.getRecipe("github-trending-scan");
      expect(staleRecipe?.stale).toBe(true);
      expect(store.listRecipes({ domain: "github.com", includeStale: false })).toHaveLength(0);
      expect(store.listRecipes({ domain: "github.com", includeStale: true })).toHaveLength(1);

      // 3. Single-step self-healing patches ONLY step 1 and clears stale status
      const patched = store.patchRecipeStep("github-trending-scan", 1, {
        target: { role: "button", name: "Spoken Language" },
      });
      expect(patched.stale).toBe(false);
      expect(patched.steps[1].target?.name).toBe("Spoken Language");
      expect(patched.steps[1].lastStatus).toBe("patched");
      expect(patched.steps[0].urlPattern).toBe("https://github.com/trending");

      // 4. Re-replay succeeds after single-step patch
      const healedReplay = await store.replayRecipe("github-trending-scan", {
        async executeStep(step) {
          return { ok: true, output: `healed:${step.target?.name ?? step.action}` };
        },
      });
      expect(healedReplay.ok).toBe(true);
      expect(healedReplay.outputs[1].output).toBe("healed:Spoken Language");

      // 5. Portable JSON export
      const exported = JSON.parse(store.exportPortableJson()) as {
        format: string;
        recipes: Array<{ slug: string }>;
      };
      expect(exported.format).toBe("vizzard-semantic-recipes/v1");
      expect(exported.recipes.some((r) => r.slug === "github_trending_scan")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("wires learnedSkills, procedureCurator, and semanticRecipes live inside createVizzardApplication", async () => {
    const dataDir = makeTempDir("vizzard-phase22-wiring-");
    const app = createVizzardApplication({ dataDir });
    try {
      await app.boot();
      expect(app.learnedSkills).toBeDefined();
      expect(app.procedureCurator).toBeDefined();
      expect(app.semanticRecipes).toBeDefined();

      const saved = await app.learnedSkills.learn(
        {
          action: "save",
          name: "wired-procedure-check",
          description: "Use when verifying Phase 22 live wiring.",
          body: "Check SQLite persistence and index visibility.",
        },
        "turn-wired",
      );
      expect(saved.status).toBe("saved");
      expect(app.learnedSkills.index().some((s) => s.name === "wired-procedure-check")).toBe(true);

      const recipe = app.semanticRecipes.compileAndSave({
        name: "wired-recipe-check",
        domain: "example.com",
        description: "Verify live recipe wiring",
        steps: [{ action: "navigate", intent: "Open example", urlPattern: "https://example.com" }],
      });
      expect(recipe.slug).toBe("wired_recipe_check");
      expect(app.semanticRecipes.listRecipes({ domain: "example.com" })).toHaveLength(1);
    } finally {
      await app.shutdown();
    }
  });
});
