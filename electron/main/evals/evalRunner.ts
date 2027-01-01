import fs from "node:fs";
import path from "node:path";

export interface EvalScenarioAssertion {
  mustContain?: string[];
  mustNotContain?: string[];
  regexMatch?: string[];
  jsonOutput?: boolean;
  expectedTools?: string[];
  maxLatencyMs?: number;
  maxSteps?: number;
  maxOutputTokens?: number;
}

export interface EvalScenario {
  id: string;
  category: string;
  prompt: string;
  assertions: EvalScenarioAssertion;
  rubric?: string;
}

export interface EvalExecutionOutput {
  responseText: string;
  toolCalls: string[];
  latencyMs: number;
  steps: number;
  inputTokens?: number;
  outputTokens?: number;
  estimatedCostUsd?: number;
}

export interface EvalScenarioResult {
  scenarioId: string;
  category: string;
  passed: boolean;
  failures: string[];
  latencyMs: number;
  steps: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  judgeScore?: number;
  judgeNotes?: string;
}

export interface EvalSuiteRunSummary {
  runId: string;
  gitSha: string;
  timestamp: string;
  provider: string;
  model: string;
  totalScenarios: number;
  passedScenarios: number;
  passRate: number;
  avgLatencyMs: number;
  p50LatencyMs?: number;
  p95LatencyMs?: number;
  totalTokens: number;
  totalEstimatedCostUsd: number;
  results: EvalScenarioResult[];
}

export interface EvalRegressionDiff {
  baselineRunId: string;
  currentRunId: string;
  passRateDelta: number;
  p95LatencyDeltaMs: number;
  regressions: string[];
  fixes: string[];
}

export function evaluateScenarioAssertions(
  scenario: EvalScenario,
  output: EvalExecutionOutput,
): { passed: boolean; failures: string[] } {
  const failures: string[] = [];
  const hay = (output.responseText || "").toLowerCase();

  for (const needle of scenario.assertions.mustContain ?? []) {
    if (!hay.includes(needle.toLowerCase())) {
      failures.push(`Missing expected substring: ${JSON.stringify(needle)}`);
    }
  }
  for (const forbidden of scenario.assertions.mustNotContain ?? []) {
    if (hay.includes(forbidden.toLowerCase())) {
      failures.push(`Matched forbidden substring: ${JSON.stringify(forbidden)}`);
    }
  }
  for (const tool of scenario.assertions.expectedTools ?? []) {
    if (!output.toolCalls.includes(tool)) {
      failures.push(`Expected tool call "${tool}" was not invoked.`);
    }
  }
  if (
    typeof scenario.assertions.maxLatencyMs === "number" &&
    output.latencyMs > scenario.assertions.maxLatencyMs
  ) {
    failures.push(
      `Latency ${output.latencyMs}ms exceeded maxLatencyMs ${scenario.assertions.maxLatencyMs}ms.`,
    );
  }
  if (
    typeof scenario.assertions.maxSteps === "number" &&
    output.steps > scenario.assertions.maxSteps
  ) {
    failures.push(`Steps ${output.steps} exceeded maxSteps ${scenario.assertions.maxSteps}.`);
  }
  if (
    typeof scenario.assertions.maxOutputTokens === "number" &&
    typeof output.outputTokens === "number" &&
    output.outputTokens > scenario.assertions.maxOutputTokens
  ) {
    failures.push(
      `Output tokens ${output.outputTokens} exceeded maxOutputTokens ${scenario.assertions.maxOutputTokens}.`,
    );
  }
  for (const pattern of scenario.assertions.regexMatch ?? []) {
    try {
      const re = new RegExp(pattern, "i");
      if (!re.test(output.responseText || "")) {
        failures.push(`Output did not match regex /${pattern}/i.`);
      }
    } catch {
      failures.push(`Invalid assertion regex: ${pattern}`);
    }
  }
  if (scenario.assertions.jsonOutput) {
    const raw = (output.responseText || "").trim();
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw)?.[1]?.trim() ?? raw;
    try {
      JSON.parse(fenced);
    } catch {
      failures.push("Expected valid JSON output (raw or fenced), but JSON.parse failed.");
    }
  }

  return { passed: failures.length === 0, failures };
}

function computePercentile(values: number[], pct: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export function compareEvalRuns(
  baseline: EvalSuiteRunSummary,
  current: EvalSuiteRunSummary,
): EvalRegressionDiff {
  const baseById = new Map(baseline.results.map((r) => [r.scenarioId, r]));
  const regressions: string[] = [];
  const fixes: string[] = [];
  for (const cur of current.results) {
    const prev = baseById.get(cur.scenarioId);
    if (!prev) continue;
    if (prev.passed && !cur.passed) regressions.push(cur.scenarioId);
    else if (!prev.passed && cur.passed) fixes.push(cur.scenarioId);
  }
  return {
    baselineRunId: baseline.runId,
    currentRunId: current.runId,
    passRateDelta: Number((current.passRate - baseline.passRate).toFixed(1)),
    p95LatencyDeltaMs:
      (current.p95LatencyMs ?? current.avgLatencyMs) -
      (baseline.p95LatencyMs ?? baseline.avgLatencyMs),
    regressions,
    fixes,
  };
}

export async function runEvalSuite(opts: {
  scenarios: readonly EvalScenario[];
  executor: (scenario: EvalScenario) => Promise<EvalExecutionOutput>;
  judge?: (
    scenario: EvalScenario,
    output: EvalExecutionOutput,
  ) => Promise<{ score: number; notes?: string }>;
  gitSha?: string;
  provider?: string;
  model?: string;
}): Promise<EvalSuiteRunSummary> {
  const results: EvalScenarioResult[] = [];
  for (const scenario of opts.scenarios) {
    const out = await opts.executor(scenario);
    const check = evaluateScenarioAssertions(scenario, out);
    let judgeScore: number | undefined;
    let judgeNotes: string | undefined;
    if (opts.judge && scenario.rubric) {
      const judged = await opts.judge(scenario, out);
      judgeScore = Math.max(0, Math.min(10, Number(judged.score) || 0));
      judgeNotes = judged.notes;
    }
    results.push({
      scenarioId: scenario.id,
      category: scenario.category,
      passed: check.passed && (judgeScore === undefined || judgeScore >= 7),
      failures: check.failures,
      latencyMs: Math.max(0, Math.round(out.latencyMs)),
      steps: Math.max(0, Math.round(out.steps)),
      inputTokens: Math.max(0, Math.round(out.inputTokens ?? 0)),
      outputTokens: Math.max(0, Math.round(out.outputTokens ?? 0)),
      estimatedCostUsd: Number((out.estimatedCostUsd ?? 0).toFixed(6)),
      ...(judgeScore !== undefined ? { judgeScore } : {}),
      ...(judgeNotes ? { judgeNotes } : {}),
    });
  }

  const totalScenarios = results.length;
  const passedScenarios = results.filter((r) => r.passed).length;
  const avgLatencyMs =
    totalScenarios > 0
      ? Math.round(results.reduce((sum, r) => sum + r.latencyMs, 0) / totalScenarios)
      : 0;
  const latencies = results.map((r) => r.latencyMs);
  const p50LatencyMs = computePercentile(latencies, 50);
  const p95LatencyMs = computePercentile(latencies, 95);
  const totalTokens = results.reduce((sum, r) => sum + r.inputTokens + r.outputTokens, 0);
  const totalEstimatedCostUsd = Number(
    results.reduce((sum, r) => sum + r.estimatedCostUsd, 0).toFixed(6),
  );

  return {
    runId: `eval-${Date.now()}`,
    gitSha: opts.gitSha || "unknown",
    timestamp: new Date().toISOString(),
    provider: opts.provider || "mock",
    model: opts.model || "deterministic-mock",
    totalScenarios,
    passedScenarios,
    passRate: totalScenarios > 0 ? Number(((passedScenarios / totalScenarios) * 100).toFixed(1)) : 100,
    avgLatencyMs,
    p50LatencyMs,
    p95LatencyMs,
    totalTokens,
    totalEstimatedCostUsd,
    results,
  };
}

export function appendEvalHistoryJsonl(filePath: string, summary: EvalSuiteRunSummary): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(summary)}\n`, "utf8");
}

export function formatEvalSummaryTable(summary: EvalSuiteRunSummary): string {
  const lines = [
    `Vizzard Eval Run (${summary.runId})`,
    `Commit: ${summary.gitSha} | Provider: ${summary.provider} | Model: ${summary.model}`,
    `Pass Rate: ${summary.passedScenarios}/${summary.totalScenarios} (${summary.passRate}%) | Avg Latency: ${summary.avgLatencyMs}ms | Tokens: ${summary.totalTokens} | Est. Cost: $${summary.totalEstimatedCostUsd.toFixed(4)}`,
    "-".repeat(78),
  ];
  for (const r of summary.results) {
    const status = r.passed ? "PASS" : "FAIL";
    const judgePart = r.judgeScore !== undefined ? ` | judge=${r.judgeScore}/10` : "";
    lines.push(
      `[${status}] ${r.scenarioId} (${r.category}) - ${r.latencyMs}ms, ${r.steps} steps${judgePart}`,
    );
    for (const f of r.failures) {
      lines.push(`    - ${f}`);
    }
  }
  return lines.join("\n");
}
