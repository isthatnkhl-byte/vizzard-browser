import fs from "node:fs";
import path from "node:path";

export type LiveTraceEvent =
  | {
      type: "run_start";
      ts: string;
      sessionId: string;
      prompt: string;
      provider?: string;
      model?: string;
      permissionMode?: string;
      activeTabId?: string;
      activeTabUrl?: string;
    }
  | {
      type: "llm_turn";
      ts: string;
      sessionId: string;
      step: number;
      durationMs: number;
      toolCallCount: number;
      tools: string[];
      inputTokens?: number;
      outputTokens?: number;
      cachedTokens?: number;
      replyPreview?: string;
      error?: string;
    }
  | {
      type: "tool_call";
      ts: string;
      sessionId: string;
      step: number;
      toolCallId: string;
      tool: string;
      input: Record<string, unknown>;
      durationMs: number;
      isError: boolean;
      outputPreview: string;
      tabUrl?: string;
    }
  | {
      type: "cursor_event";
      ts: string;
      tabId: string;
      x: number;
      y: number;
      clicking: boolean;
      activity: string;
      label?: string;
      path: "cdp" | "executeJS" | "fallback";
      ok: boolean;
      error?: string;
    }
  | {
      type: "run_end";
      ts: string;
      sessionId: string;
      totalMs: number;
      steps: number;
      toolCalls: number;
      failedTools: number;
      finalPreview?: string;
      error?: string;
    };

const MAX_TRACE_BYTES = 5 * 1024 * 1024;

let traceFilePath: string | null = null;
let dirEnsured = false;

export function configureLiveAgentTracePath(dataDir: string): string {
  const logsDir = path.join(dataDir, "logs");
  traceFilePath = path.join(logsDir, "live-agent-trace.jsonl");
  dirEnsured = false;
  return traceFilePath;
}

export function getLiveAgentTracePath(): string | null {
  return traceFilePath;
}

function redactTraceString(raw: string): string {
  return raw
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})\b/g, "[REDACTED]")
    .slice(0, 800);
}

export function recordLiveTraceEvent(event: LiveTraceEvent): void {
  if (!traceFilePath) return;
  try {
    if (!dirEnsured) {
      fs.mkdirSync(path.dirname(traceFilePath), { recursive: true });
      dirEnsured = true;
    }
    try {
      const st = fs.statSync(traceFilePath);
      if (st.size > MAX_TRACE_BYTES) {
        const rotated = `${traceFilePath}.1`;
        try {
          fs.unlinkSync(rotated);
        } catch {
          // ignore
        }
        fs.renameSync(traceFilePath, rotated);
      }
    } catch {
      // file does not exist yet
    }
    const sanitized =
      event.type === "tool_call"
        ? { ...event, outputPreview: redactTraceString(event.outputPreview) }
        : event.type === "run_start"
          ? { ...event, prompt: redactTraceString(event.prompt) }
          : event.type === "llm_turn"
            ? {
                ...event,
                ...(event.replyPreview ? { replyPreview: redactTraceString(event.replyPreview) } : {}),
                ...(event.error ? { error: redactTraceString(event.error) } : {}),
              }
            : event;
    fs.appendFileSync(traceFilePath, `${JSON.stringify(sanitized)}\n`, "utf8");
  } catch {
    // Telemetry must never crash the main process
  }
}
