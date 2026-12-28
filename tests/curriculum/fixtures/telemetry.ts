export interface ToolTelemetryRecord {
  phase: string;
  testId: string;
  toolName: string;
  durationMs: number;
  inputChars: number;
  outputChars: number;
  estInputTokens: number;
  estOutputTokens: number;
  screenshotsSent: number;
  isError: boolean;
  slowFlag: boolean;
}

export const CURRICULUM_BUDGETS = {
  staticSystemPromptTokens: 2_200,
  compactSystemPromptTokens: 1_100,
  coreActiveToolsTokens: 4_500,
  standardDomSnapshotTokens: 2_500,
  observeAutoDiffTokens: 600,
  observeAutoNoOpTokens: 60,
  unchangedDiffTokens: 40,
  slowToolThresholdMs: 1_500,
} as const;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export class CurriculumTelemetryRecorder {
  private readonly records: ToolTelemetryRecord[] = [];

  record(entry: {
    phase: string;
    testId: string;
    toolName: string;
    durationMs: number;
    input: unknown;
    output: string;
    screenshotsSent?: number;
    isError?: boolean;
  }): ToolTelemetryRecord {
    const inputStr = typeof entry.input === "string" ? entry.input : JSON.stringify(entry.input ?? {});
    const isWaitOrDownload =
      entry.toolName === "tab_wait" ||
      entry.toolName === "tab_download" ||
      entry.toolName === "browser_wait";
    const rec: ToolTelemetryRecord = {
      phase: entry.phase,
      testId: entry.testId,
      toolName: entry.toolName,
      durationMs: Math.round(entry.durationMs),
      inputChars: inputStr.length,
      outputChars: entry.output.length,
      estInputTokens: estimateTokens(inputStr),
      estOutputTokens: estimateTokens(entry.output),
      screenshotsSent: entry.screenshotsSent ?? 0,
      isError: Boolean(entry.isError),
      slowFlag: !isWaitOrDownload && entry.durationMs > CURRICULUM_BUDGETS.slowToolThresholdMs,
    };
    this.records.push(rec);
    return rec;
  }

  getRecords(): ToolTelemetryRecord[] {
    return [...this.records];
  }

  summary(): {
    totalCalls: number;
    errorCount: number;
    slowTools: ToolTelemetryRecord[];
    totalScreenshots: number;
    totalEstOutputTokens: number;
    byTest: Record<string, { calls: number; estOutputTokens: number; screenshots: number; maxMs: number }>;
  } {
    const byTest: Record<string, { calls: number; estOutputTokens: number; screenshots: number; maxMs: number }> = {};
    let errorCount = 0;
    let totalScreenshots = 0;
    let totalEstOutputTokens = 0;
    const slowTools: ToolTelemetryRecord[] = [];
    for (const r of this.records) {
      if (r.isError) errorCount += 1;
      if (r.slowFlag) slowTools.push(r);
      totalScreenshots += r.screenshotsSent;
      totalEstOutputTokens += r.estOutputTokens;
      const bucket = byTest[r.testId] ?? { calls: 0, estOutputTokens: 0, screenshots: 0, maxMs: 0 };
      bucket.calls += 1;
      bucket.estOutputTokens += r.estOutputTokens;
      bucket.screenshots += r.screenshotsSent;
      bucket.maxMs = Math.max(bucket.maxMs, r.durationMs);
      byTest[r.testId] = bucket;
    }
    return {
      totalCalls: this.records.length,
      errorCount,
      slowTools,
      totalScreenshots,
      totalEstOutputTokens,
      byTest,
    };
  }
}
