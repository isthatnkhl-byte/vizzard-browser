import crypto from "node:crypto";
import { z } from "zod";
import type { VizzardDatabasePort } from "../ports/storage";
import { unsafeMemoryText } from "../memory/memoryTree";
import { normalizeDomainPattern, normalizeWorkflowSlug } from "./workflowScripts";

export const SEMANTIC_RECIPE_STALE_THRESHOLD = 2;
export const SEMANTIC_RECIPE_MAX_STEPS = 30;
export const ESTIMATED_TOKENS_PER_STEP = 1_800;
const RECIPE_SLUG_PREFIX = "recipe:";

function toRecipeDbSlug(slug: string): string {
  return slug.startsWith(RECIPE_SLUG_PREFIX) ? slug : `${RECIPE_SLUG_PREFIX}${slug}`;
}

function fromRecipeDbSlug(dbSlug: string): string {
  return dbSlug.startsWith(RECIPE_SLUG_PREFIX) ? dbSlug.slice(RECIPE_SLUG_PREFIX.length) : dbSlug;
}

export const semanticTargetSchema = z
  .object({
    role: z.string().trim().min(1).max(64).optional(),
    name: z.string().trim().min(1).max(200).optional(),
    text: z.string().trim().min(1).max(200).optional(),
    selector: z.string().trim().min(1).max(300).optional(),
    index: z.number().int().min(0).max(50).optional(),
  })
  .refine(
    (t) => Boolean(t.role || t.name || t.text || t.selector),
    "Semantic target requires at least one of role, name, text, or selector.",
  );

export type SemanticTarget = z.infer<typeof semanticTargetSchema>;

export const semanticRecipeStepSchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  action: z.enum(["navigate", "click", "type", "select", "press_key", "scroll", "wait", "extract"]),
  intent: z.string().trim().min(1).max(200),
  urlPattern: z.string().trim().min(1).max(300).optional(),
  target: semanticTargetSchema.optional(),
  value: z.string().max(2000).optional(),
  key: z.string().max(64).optional(),
  direction: z.enum(["up", "down", "left", "right"]).optional(),
  waitMs: z.number().int().min(0).max(15_000).optional(),
  driftCount: z.number().int().min(0).optional(),
  lastStatus: z.enum(["worked", "patched", "stale"]).optional(),
});

export type SemanticRecipeStep = z.infer<typeof semanticRecipeStepSchema>;

export interface CompiledSemanticRecipe {
  id: string;
  slug: string;
  name: string;
  domain: string;
  description: string;
  steps: SemanticRecipeStep[];
  version: number;
  runCount: number;
  tokensSavedEstimate: number;
  consecutiveFailures: number;
  stale: boolean;
  staleReason?: string;
  lastUsedAt?: string;
  updatedAt: string;
}

interface StoredRecipePayload {
  kind: "semantic_recipe";
  domain: string;
  steps: SemanticRecipeStep[];
  runCount: number;
  tokensSavedEstimate: number;
  staleReason?: string;
}

export interface SemanticStepExecutor {
  executeStep(
    step: SemanticRecipeStep,
    index: number,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; output?: string; error?: string; pageUrl?: string }>;
}

export interface SemanticRecipeReplayResult {
  ok: boolean;
  recipeSlug: string;
  tokensUsed: 0;
  estimatedTokensSaved: number;
  durationMs: number;
  completedSteps: number;
  totalSteps: number;
  outputs: Array<{ stepIndex: number; intent: string; output?: string }>;
  failedStepIndex?: number;
  failedStep?: SemanticRecipeStep;
  failureError?: string;
  healingHint?: string;
}

/**
 * Future Feature #07 — Zero-Token Compiled Semantic Recipes.
 * Stores role + accessible-name + URL-pattern action chains in SQLite (`learned_skills`,
 * `triggers_json.kind = 'semantic_recipe'`), replays them deterministically for $0 LLM tokens,
 * and supports single-step self-healing (`patchStep`) when a target drifts.
 */
export class SemanticRecipesStore {
  private readonly database?: VizzardDatabasePort | null;
  private readonly ownerId: string;
  private readonly ephemeral: boolean;
  private readonly memoryFallback = new Map<string, CompiledSemanticRecipe>();

  constructor(opts: { database?: VizzardDatabasePort | null; ownerId?: string; ephemeral?: boolean } = {}) {
    this.database = opts.database;
    this.ownerId = opts.ownerId ?? "owner-local";
    this.ephemeral = Boolean(opts.ephemeral);
  }

  private hasDb(): boolean {
    return !this.ephemeral && Boolean(this.database && !this.database.isClosed());
  }

  private parseRow(row: {
    id: string;
    slug: string;
    title: string;
    instructions: string;
    triggers_json: string;
    version: number;
    status: string;
    consecutive_failures: number;
    last_used_at: string | null;
    updated_at: string;
  }): CompiledSemanticRecipe | null {
    let payload: Partial<StoredRecipePayload> = {};
    try {
      payload = JSON.parse(row.triggers_json || "{}") as Partial<StoredRecipePayload>;
    } catch {
      return null;
    }
    if (payload.kind !== "semantic_recipe" || !Array.isArray(payload.steps)) return null;
    return {
      id: row.id,
      slug: fromRecipeDbSlug(row.slug),
      name: row.title,
      domain: normalizeDomainPattern(payload.domain),
      description: row.instructions,
      steps: payload.steps,
      version: Math.max(1, Number(row.version) || 1),
      runCount: Number(payload.runCount) || 0,
      tokensSavedEstimate: Number(payload.tokensSavedEstimate) || 0,
      consecutiveFailures: Number(row.consecutive_failures) || 0,
      stale: row.status === "stale" || Number(row.consecutive_failures) >= SEMANTIC_RECIPE_STALE_THRESHOLD,
      ...(payload.staleReason ? { staleReason: payload.staleReason } : {}),
      ...(row.last_used_at ? { lastUsedAt: row.last_used_at } : {}),
      updatedAt: row.updated_at,
    };
  }

  private persist(recipe: CompiledSemanticRecipe): void {
    if (this.ephemeral) return;
    if (!this.hasDb()) {
      this.memoryFallback.set(recipe.slug, { ...recipe, steps: recipe.steps.map((s) => ({ ...s })) });
      return;
    }
    const payload: StoredRecipePayload = {
      kind: "semantic_recipe",
      domain: recipe.domain,
      steps: recipe.steps,
      runCount: recipe.runCount,
      tokensSavedEstimate: recipe.tokensSavedEstimate,
      ...(recipe.staleReason ? { staleReason: recipe.staleReason } : {}),
    };
    const dbSlug = toRecipeDbSlug(recipe.slug);
    this.database!.transactionSync((tx) => {
      tx.run(
        `DELETE FROM learned_skills
          WHERE owner_id = ? AND slug = ? AND slug != ?
            AND json_extract(triggers_json, '$.kind') = 'semantic_recipe'`,
        this.ownerId,
        recipe.slug,
        dbSlug,
      );
      tx.run(
        `INSERT INTO learned_skills (
           id, owner_id, slug, title, instructions, triggers_json, version,
           status, consecutive_failures, edited_by_owner, last_used_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
         ON CONFLICT(owner_id, slug) DO UPDATE SET
           title = excluded.title,
           instructions = excluded.instructions,
           triggers_json = excluded.triggers_json,
           version = excluded.version,
           status = excluded.status,
           consecutive_failures = excluded.consecutive_failures,
           last_used_at = excluded.last_used_at,
           updated_at = excluded.updated_at`,
        recipe.id,
        this.ownerId,
        dbSlug,
        recipe.name,
        recipe.description,
        JSON.stringify(payload),
        recipe.version,
        recipe.stale ? "stale" : "active",
        recipe.consecutiveFailures,
        recipe.lastUsedAt ?? null,
        recipe.updatedAt,
        recipe.updatedAt,
      );
    });
  }

  compileAndSave(input: {
    name: string;
    domain?: string;
    description: string;
    steps: SemanticRecipeStep[];
  }): CompiledSemanticRecipe {
    if (this.ephemeral) {
      throw new Error("Semantic recipes cannot be persisted in Incognito.");
    }
    const name = input.name.trim().slice(0, 80);
    const slug = normalizeWorkflowSlug(name);
    if (!slug) throw new Error("Recipe name must include letters or digits.");
    const description = input.description.trim().slice(0, 400);
    if (!description) throw new Error("Recipe description is required.");
    if (!Array.isArray(input.steps) || input.steps.length === 0) {
      throw new Error("Recipe requires at least one semantic step.");
    }
    if (input.steps.length > SEMANTIC_RECIPE_MAX_STEPS) {
      throw new Error(`Recipe cannot exceed ${SEMANTIC_RECIPE_MAX_STEPS} steps.`);
    }

    const validatedSteps = input.steps.map((rawStep, idx) => {
      const parsed = semanticRecipeStepSchema.parse(rawStep);
      if (unsafeMemoryText(parsed.intent, parsed.value, parsed.urlPattern)) {
        throw new Error(`Step ${idx + 1} contains a potential secret or card number and was refused.`);
      }
      return {
        ...parsed,
        id: parsed.id ?? `step-${idx + 1}`,
        driftCount: parsed.driftCount ?? 0,
        lastStatus: parsed.lastStatus ?? ("worked" as const),
      };
    });

    if (unsafeMemoryText(name, description)) {
      throw new Error("Recipe name or description contains a potential secret and was refused.");
    }

    const existing = this.getRecipe(slug);
    const nowIso = new Date().toISOString();
    const next: CompiledSemanticRecipe = {
      id: existing?.id ?? `recipe-${crypto.randomUUID().slice(0, 12)}`,
      slug,
      name,
      domain: normalizeDomainPattern(input.domain),
      description,
      steps: validatedSteps,
      version: (existing?.version ?? 0) + 1,
      runCount: existing?.runCount ?? 0,
      tokensSavedEstimate: existing?.tokensSavedEstimate ?? 0,
      consecutiveFailures: 0,
      stale: false,
      lastUsedAt: existing?.lastUsedAt,
      updatedAt: nowIso,
    };

    this.persist(next);
    return next;
  }

  listRecipes(opts: { domain?: string; includeStale?: boolean } = {}): CompiledSemanticRecipe[] {
    if (this.ephemeral) return [];
    const targetDomain = opts.domain ? normalizeDomainPattern(opts.domain) : undefined;
    let items: CompiledSemanticRecipe[];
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
        status: string;
        consecutive_failures: number;
        last_used_at: string | null;
        updated_at: string;
      }>(
        `SELECT id, slug, title, instructions, triggers_json, version, status,
                consecutive_failures, last_used_at, updated_at
         FROM learned_skills
         WHERE owner_id = ?
         ORDER BY updated_at DESC`,
        this.ownerId,
      );
      items = rows
        .map((r) => this.parseRow(r))
        .filter((r): r is CompiledSemanticRecipe => Boolean(r));
    }

    return items.filter((r) => {
      if (!opts.includeStale && r.stale) return false;
      if (targetDomain && targetDomain !== "*" && r.domain !== "*" && r.domain !== targetDomain) {
        return false;
      }
      return true;
    });
  }

  getRecipe(slugOrName: string): CompiledSemanticRecipe | undefined {
    const slug = normalizeWorkflowSlug(slugOrName);
    if (!slug) return undefined;
    return this.listRecipes({ includeStale: true }).find((r) => r.slug === slug);
  }

  /**
   * Replays a compiled recipe deterministically for $0 LLM tokens.
   * If a single step fails, stops cleanly and returns `healingHint` so the LLM can patch ONLY that step.
   */
  async replayRecipe(
    slugOrName: string,
    executor: SemanticStepExecutor,
    signal?: AbortSignal,
  ): Promise<SemanticRecipeReplayResult> {
    const recipe = this.getRecipe(slugOrName);
    if (!recipe) {
      throw new Error(`Compiled semantic recipe "${slugOrName}" not found.`);
    }
    const started = Date.now();
    const outputs: Array<{ stepIndex: number; intent: string; output?: string }> = [];

    for (let i = 0; i < recipe.steps.length; i += 1) {
      signal?.throwIfAborted();
      const step = recipe.steps[i]!;
      let res: { ok: boolean; output?: string; error?: string; pageUrl?: string };
      try {
        res = await executor.executeStep(step, i, signal);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") throw err;
        if (signal?.aborted) throw err;
        res = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!res.ok) {
        recipe.consecutiveFailures += 1;
        step.driftCount = (step.driftCount ?? 0) + 1;
        step.lastStatus = "stale";
        if (recipe.consecutiveFailures >= SEMANTIC_RECIPE_STALE_THRESHOLD) {
          recipe.stale = true;
          recipe.staleReason = `Step ${i + 1} ("${step.intent}") failed ${recipe.consecutiveFailures} times: ${res.error || "target not found"}`;
        }
        recipe.updatedAt = new Date().toISOString();
        this.persist(recipe);
        return {
          ok: false,
          recipeSlug: recipe.slug,
          tokensUsed: 0,
          estimatedTokensSaved: i * ESTIMATED_TOKENS_PER_STEP,
          durationMs: Date.now() - started,
          completedSteps: i,
          totalSteps: recipe.steps.length,
          outputs,
          failedStepIndex: i,
          failedStep: step,
          failureError: res.error || "Target could not be matched on live page.",
          healingHint: `Step ${i + 1}/${recipe.steps.length} ("${step.intent}") drifted. Inspect the live page once, complete this step, and call patch_semantic_recipe_step({ slug: "${recipe.slug}", stepIndex: ${i}, target: ... }) to self-heal the recipe.`,
        };
      }
      step.lastStatus = "worked";
      outputs.push({ stepIndex: i, intent: step.intent, ...(res.output ? { output: res.output } : {}) });
    }

    const nowIso = new Date().toISOString();
    const savedTokens = recipe.steps.length * ESTIMATED_TOKENS_PER_STEP;
    recipe.runCount += 1;
    recipe.tokensSavedEstimate += savedTokens;
    recipe.consecutiveFailures = 0;
    recipe.stale = false;
    delete recipe.staleReason;
    recipe.lastUsedAt = nowIso;
    recipe.updatedAt = nowIso;
    this.persist(recipe);

    return {
      ok: true,
      recipeSlug: recipe.slug,
      tokensUsed: 0,
      estimatedTokensSaved: savedTokens,
      durationMs: Date.now() - started,
      completedSteps: recipe.steps.length,
      totalSteps: recipe.steps.length,
      outputs,
    };
  }

  /**
   * Single-step self-healing: patches ONLY step `stepIndex` with a refreshed semantic target,
   * increments version, marks the step `patched`, and restores the recipe to active status.
   */
  patchRecipeStep(
    slugOrName: string,
    stepIndex: number,
    patch: { target?: SemanticTarget; value?: string; urlPattern?: string; intent?: string; waitMs?: number },
  ): CompiledSemanticRecipe {
    if (this.ephemeral) {
      throw new Error("Semantic recipes cannot be modified in Incognito.");
    }
    const recipe = this.getRecipe(slugOrName);
    if (!recipe) throw new Error(`Compiled semantic recipe "${slugOrName}" not found.`);
    if (stepIndex < 0 || stepIndex >= recipe.steps.length) {
      throw new Error(`Invalid stepIndex ${stepIndex} for recipe "${recipe.slug}".`);
    }
    const current = recipe.steps[stepIndex]!;
    const nextTarget = patch.target ? semanticTargetSchema.parse(patch.target) : current.target;
    const nextValue = patch.value !== undefined ? patch.value : current.value;
    const nextUrl = patch.urlPattern !== undefined ? patch.urlPattern : current.urlPattern;
    const nextIntent = patch.intent !== undefined ? patch.intent.trim() : current.intent;
    const nextWaitMs =
      typeof patch.waitMs === "number" && Number.isFinite(patch.waitMs)
        ? Math.max(0, Math.min(15_000, Math.round(patch.waitMs)))
        : current.waitMs;

    if (unsafeMemoryText(nextIntent, nextValue, nextUrl)) {
      throw new Error("Refused to patch recipe step with potential secret or card number.");
    }

    recipe.steps[stepIndex] = {
      ...current,
      intent: nextIntent || current.intent,
      ...(nextTarget ? { target: nextTarget } : {}),
      ...(nextValue !== undefined ? { value: nextValue } : {}),
      ...(nextUrl !== undefined ? { urlPattern: nextUrl } : {}),
      ...(nextWaitMs !== undefined ? { waitMs: nextWaitMs } : {}),
      lastStatus: "patched",
    };
    recipe.version += 1;
    recipe.consecutiveFailures = 0;
    recipe.stale = false;
    delete recipe.staleReason;
    recipe.updatedAt = new Date().toISOString();
    this.persist(recipe);
    return recipe;
  }

  removeRecipe(slugOrName: string): boolean {
    if (this.ephemeral) return false;
    const slug = normalizeWorkflowSlug(slugOrName);
    if (!slug) return false;
    if (!this.hasDb()) {
      return this.memoryFallback.delete(slug);
    }
    let removed = false;
    const dbSlug = toRecipeDbSlug(slug);
    this.database!.transactionSync((tx) => {
      const res = tx.run(
        `DELETE FROM learned_skills
          WHERE owner_id = ?
            AND (slug = ? OR slug = ?)
            AND json_extract(triggers_json, '$.kind') = 'semantic_recipe'`,
        this.ownerId,
        dbSlug,
        slug,
      );
      removed = res.changes > 0;
    });
    return removed;
  }

  /**
   * Open portable JSON export of all compiled recipes (Future Feature #10 compatibility).
   */
  exportPortableJson(): string {
    const recipes = this.listRecipes({ includeStale: true }).filter(
      (r) => !unsafeMemoryText(r.name, r.description),
    );
    return JSON.stringify(
      {
        format: "vizzard-semantic-recipes/v1",
        exportedAt: new Date().toISOString(),
        recipes,
      },
      null,
      2,
    );
  }
}
