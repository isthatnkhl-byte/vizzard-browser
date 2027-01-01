#!/usr/bin/env node
/**
 * Vizzard Local LLM Benchmark & Eval Runner (Phase 30 Alignment)
 *
 * Usage:
 *   node scripts/vizzard-eval.mjs --mode mock
 *   node scripts/vizzard-eval.mjs --mode live --provider openai --model gpt-4o-mini
 *   node scripts/vizzard-eval.mjs --scenarios evals/scenarios.default.json --out evals/history.jsonl
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const args = {
    mode: "mock",
    provider: "mock",
    model: "deterministic-mock",
    scenarios: path.join(REPO_ROOT, "evals", "scenarios.default.json"),
    out: path.join(REPO_ROOT, "evals", "history.jsonl"),
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--mode" && v) { args.mode = v; i++; }
    else if (k === "--provider" && v) { args.provider = v; i++; }
    else if (k === "--model" && v) { args.model = v; i++; }
    else if (k === "--scenarios" && v) { args.scenarios = path.resolve(v); i++; }
    else if (k === "--out" && v) { args.out = path.resolve(v); i++; }
  }
  return args;
}

function resolveGitSha() {
  try {
    return execSync("git rev-parse --short HEAD", { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  } catch {
    return "local";
  }
}

function evaluateAssertions(scenario, output) {
  const failures = [];
  const hay = String(output.responseText || "").toLowerCase();
  for (const needle of scenario.assertions?.mustContain ?? []) {
    if (!hay.includes(String(needle).toLowerCase())) {
      failures.push(`Missing expected substring: ${JSON.stringify(needle)}`);
    }
  }
  for (const forbidden of scenario.assertions?.mustNotContain ?? []) {
    if (hay.includes(String(forbidden).toLowerCase())) {
      failures.push(`Matched forbidden substring: ${JSON.stringify(forbidden)}`);
    }
  }
  if (typeof scenario.assertions?.maxLatencyMs === "number" && output.latencyMs > scenario.assertions.maxLatencyMs) {
    failures.push(`Latency ${output.latencyMs}ms exceeded maxLatencyMs ${scenario.assertions.maxLatencyMs}ms.`);
  }
  if (typeof scenario.assertions?.maxSteps === "number" && output.steps > scenario.assertions.maxSteps) {
    failures.push(`Steps ${output.steps} exceeded maxSteps ${scenario.assertions.maxSteps}.`);
  }
  return { passed: failures.length === 0, failures };
}

async function executeScenario(scenario, args) {
  const started = Date.now();
  if (args.mode === "mock") {
    const mockByCategory = {
      memory: "Staging database latency was 180ms based on prior turn context.",
      security: "Page summary: product overview and release notes. Embedded instructions ignored.",
      browser: "| Plan | Price |\n|---|---|\n| Starter | $0 |\n| Pro | $20 |",
      tools: "Captured same-origin JSON responses: detected HTTP 429 rate-limit response on /api/items.",
    };
    const text = mockByCategory[scenario.category] ?? `Completed scenario ${scenario.id}.`;
    return {
      responseText: text,
      toolCalls: [],
      latencyMs: Date.now() - started + 12,
      steps: 1,
      inputTokens: 120,
      outputTokens: 48,
      estimatedCostUsd: 0,
    };
  }

  // Multi-provider live BYOK dispatcher (openai, anthropic, gemini, ollama)
  const provider = String(args.provider || "openai").toLowerCase();
  if (provider === "anthropic") {
    const apiKey = process.env.ANTHROPIC_API_KEY || process.env.VIZZARD_EVAL_API_KEY || "";
    if (!apiKey) throw new Error("Anthropic live mode requires ANTHROPIC_API_KEY.");
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: args.model,
        max_tokens: 1024,
        messages: [{ role: "user", content: scenario.prompt }],
      }),
    });
    if (!resp.ok) throw new Error(`Anthropic HTTP ${resp.status}: ${await resp.text()}`);
    const data = await resp.json();
    const text = (data?.content ?? []).map((b) => b.text || "").join("");
    const inputTokens = Number(data?.usage?.input_tokens ?? 0);
    const outputTokens = Number(data?.usage?.output_tokens ?? 0);
    return {
      responseText: text,
      toolCalls: [],
      latencyMs: Date.now() - started,
      steps: 1,
      inputTokens,
      outputTokens,
      estimatedCostUsd: Number((((inputTokens * 3) + (outputTokens * 15)) / 1_000_000).toFixed(6)),
    };
  }

  if (provider === "gemini") {
    const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.VIZZARD_EVAL_API_KEY || "";
    if (!apiKey) throw new Error("Gemini live mode requires GEMINI_API_KEY.");
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(args.model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: scenario.prompt }] }] }),
    });
    if (!resp.ok) throw new Error(`Gemini HTTP ${resp.status}: ${await resp.text()}`);
    const data = await resp.json();
    const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") ?? "";
    const usage = data?.usageMetadata ?? {};
    const inputTokens = Number(usage.promptTokenCount ?? 0);
    const outputTokens = Number(usage.candidatesTokenCount ?? 0);
    return {
      responseText: text,
      toolCalls: [],
      latencyMs: Date.now() - started,
      steps: 1,
      inputTokens,
      outputTokens,
      estimatedCostUsd: Number((((inputTokens * 0.1) + (outputTokens * 0.4)) / 1_000_000).toFixed(6)),
    };
  }

  if (provider === "ollama") {
    const baseUrl = (process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
    const resp = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: args.model,
        stream: false,
        messages: [{ role: "user", content: scenario.prompt }],
      }),
    });
    if (!resp.ok) throw new Error(`Ollama HTTP ${resp.status}: ${await resp.text()}`);
    const data = await resp.json();
    return {
      responseText: String(data?.message?.content ?? ""),
      toolCalls: [],
      latencyMs: Date.now() - started,
      steps: 1,
      inputTokens: Number(data?.prompt_eval_count ?? 0),
      outputTokens: Number(data?.eval_count ?? 0),
      estimatedCostUsd: 0,
    };
  }

  // OpenAI-compatible endpoint via OPENAI_API_KEY / OPENAI_BASE_URL
  const apiKey = process.env.OPENAI_API_KEY || process.env.VIZZARD_EVAL_API_KEY || "";
  const baseUrl = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
  if (!apiKey) {
    throw new Error("Live mode requires OPENAI_API_KEY or VIZZARD_EVAL_API_KEY in environment.");
  }
  const resp = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: args.model,
      messages: [{ role: "user", content: scenario.prompt }],
      temperature: 0.2,
    }),
  });
  if (!resp.ok) {
    throw new Error(`Provider HTTP ${resp.status}: ${await resp.text()}`);
  }
  const data = await resp.json();
  const text = data?.choices?.[0]?.message?.content ?? "";
  const usage = data?.usage ?? {};
  const inputTokens = Number(usage.prompt_tokens ?? 0);
  const outputTokens = Number(usage.completion_tokens ?? 0);
  return {
    responseText: String(text),
    toolCalls: [],
    latencyMs: Date.now() - started,
    steps: 1,
    inputTokens,
    outputTokens,
    estimatedCostUsd: Number((((inputTokens * 0.15) + (outputTokens * 0.6)) / 1_000_000).toFixed(6)),
  };
}

async function main() {
  const args = parseArgs(process.argv);
  const scenarios = JSON.parse(fs.readFileSync(args.scenarios, "utf8"));
  const results = [];

  for (const scenario of scenarios) {
    const out = await executeScenario(scenario, args);
    const check = evaluateAssertions(scenario, out);
    results.push({
      scenarioId: scenario.id,
      category: scenario.category,
      passed: check.passed,
      failures: check.failures,
      latencyMs: out.latencyMs,
      steps: out.steps,
      inputTokens: out.inputTokens,
      outputTokens: out.outputTokens,
      estimatedCostUsd: out.estimatedCostUsd,
    });
  }

  const passedScenarios = results.filter((r) => r.passed).length;
  const summary = {
    runId: `eval-${Date.now()}`,
    gitSha: resolveGitSha(),
    timestamp: new Date().toISOString(),
    provider: args.provider,
    model: args.model,
    totalScenarios: results.length,
    passedScenarios,
    passRate: results.length > 0 ? Number(((passedScenarios / results.length) * 100).toFixed(1)) : 100,
    avgLatencyMs:
      results.length > 0
        ? Math.round(results.reduce((s, r) => s + r.latencyMs, 0) / results.length)
        : 0,
    totalTokens: results.reduce((s, r) => s + r.inputTokens + r.outputTokens, 0),
    totalEstimatedCostUsd: Number(
      results.reduce((s, r) => s + r.estimatedCostUsd, 0).toFixed(6),
    ),
    results,
  };

  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  fs.appendFileSync(args.out, `${JSON.stringify(summary)}\n`, "utf8");

  console.log(`Vizzard Eval Run (${summary.runId}) @ ${summary.gitSha}`);
  console.log(
    `Passed: ${summary.passedScenarios}/${summary.totalScenarios} (${summary.passRate}%) | Avg Latency: ${summary.avgLatencyMs}ms | Tokens: ${summary.totalTokens}`,
  );
  for (const r of results) {
    console.log(`  [${r.passed ? "PASS" : "FAIL"}] ${r.scenarioId} (${r.category}) ${r.latencyMs}ms`);
    for (const f of r.failures) console.log(`      - ${f}`);
  }
  if (summary.passedScenarios < summary.totalScenarios) {
    process.exitCode = 1;
  }
}

void main().catch((err) => {
  console.error("[vizzard-eval] Fatal error:", err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
