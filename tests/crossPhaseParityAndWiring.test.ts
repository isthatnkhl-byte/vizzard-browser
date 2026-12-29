import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { BrowserSettings } from "../shared/types";
import { AiAgentLoop } from "../electron/main/agent/aiLoop";
import { __setAllowLoopbackModelEndpointsForTests } from "../electron/main/agent/models";
import { localResultTimes } from "../electron/main/agent/prompt";
import type { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import type { ToolExecutor } from "../electron/main/agent/toolExecutor";
import { summarizeDocumentWithAi } from "../electron/main/browser/documentStudio";
import type { TabPoolManager } from "../electron/main/browser/tabManager";
import { createVizzardApplication } from "../electron/main/composition";
import { openVizzardDatabase } from "../electron/main/storage/database";
import { createSqliteModelTraces } from "../electron/main/storage/traces";

interface MockRequest {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

let server: http.Server;
let baseUrl = "";
const requests: MockRequest[] = [];
let mode:
  | "simple_chat"
  | "handoff_guard"
  | "long_chain_14"
  | "compaction_trigger"
  | "doc_studio_fallback" = "simple_chat";
let chainStep = 0;

function writeSse(res: http.ServerResponse, payload: unknown, eventName?: string): void {
  if (eventName) {
    res.write(`event: ${eventName}\n`);
  }
  const line = typeof payload === "string" ? payload : JSON.stringify(payload);
  res.write(`data: ${line}\n\n`);
}

function sendOpenAiText(res: http.ServerResponse, text: string): void {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  writeSse(res, {
    id: "cmpl-text",
    model: "test-model",
    choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
  });
  writeSse(res, {
    id: "cmpl-text",
    model: "test-model",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 120, completion_tokens: 24, total_tokens: 144 },
  });
  writeSse(res, "[DONE]");
  res.end();
}

function sendOpenAiToolCalls(
  res: http.ServerResponse,
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
  opts: { promptTokens?: number; finishReason?: string } = {},
): void {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  calls.forEach((tc, idx) => {
    writeSse(res, {
      id: "cmpl-tc",
      model: "test-model",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: idx,
                id: tc.id,
                type: "function",
                function: {
                  name: tc.name,
                  arguments: JSON.stringify(tc.args),
                },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
  });
  const promptTokens = opts.promptTokens ?? 160;
  writeSse(res, {
    id: "cmpl-tc",
    model: "test-model",
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: opts.finishReason ?? "tool_calls",
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: 32,
      total_tokens: promptTokens + 32,
    },
  });
  writeSse(res, "[DONE]");
  res.end();
}

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const url = req.url || "/";
    requests.push({ url, headers: req.headers, body: parsed });

    if (url.startsWith("/anthropic/v1/messages")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      writeSse(
        res,
        {
          type: "message_start",
          message: {
            id: "msg_backup",
            model: "claude-sonnet-4-20250514",
            usage: { input_tokens: 90, output_tokens: 0 },
          },
        },
        "message_start",
      );
      writeSse(
        res,
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        "content_block_start",
      );
      writeSse(
        res,
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "## Backup Summary\nVerified multi-page scan." },
        },
        "content_block_delta",
      );
      writeSse(
        res,
        { type: "content_block_stop", index: 0 },
        "content_block_stop",
      );
      writeSse(
        res,
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 18 },
        },
        "message_delta",
      );
      writeSse(res, { type: "message_stop" }, "message_stop");
      res.end();
      return;
    }

    if (mode === "doc_studio_fallback" && url.startsWith("/primary/")) {
      res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "1" });
      res.end(
        JSON.stringify({
          error: {
            message: "Rate limit exceeded; retry later",
            type: "rate_limit",
          },
        }),
      );
      return;
    }

    if (mode === "simple_chat") {
      sendOpenAiText(res, "Indexed quantum-lattice calibration notes ready.");
      return;
    }

    if (mode === "handoff_guard") {
      chainStep += 1;
      if (chainStep === 1) {
        sendOpenAiToolCalls(res, [
          { id: "tc-task", name: "task", args: { action: "start", goal: "Monitor deployment" } },
          { id: "tc-blocked", name: "tab_read", args: { tabId: "tab-1" } },
        ]);
      } else {
        sendOpenAiText(res, "Handed off deployment monitor to background task cleanly.");
      }
      return;
    }

    if (mode === "long_chain_14") {
      chainStep += 1;
      if (chainStep <= 14) {
        sendOpenAiToolCalls(res, [
          { id: `tc-step-${chainStep}`, name: "tab_read", args: { step: chainStep } },
        ]);
      } else {
        sendOpenAiText(res, `Completed ${chainStep - 1} multi-step browser tool hops.`);
      }
      return;
    }

    if (mode === "compaction_trigger") {
      const msgs = Array.isArray(parsed.messages)
        ? (parsed.messages as Array<{ role?: string; content?: unknown }>)
        : [];
      const isUtilityCompaction =
        msgs.length === 2 &&
        typeof msgs[0]?.content === "string" &&
        msgs[0].content.includes("Summarize earlier agent browser steps");
      if (isUtilityCompaction) {
        sendOpenAiText(res, "Earlier steps inspected target URL and gathered timestamps.");
        return;
      }

      chainStep += 1;
      if (chainStep <= 3) {
        sendOpenAiToolCalls(
          res,
          [{ id: `tc-cmp-${chainStep}`, name: "tab_read", args: { round: chainStep } }],
          {
            promptTokens: chainStep === 3 ? 7500 : 1200,
            finishReason: chainStep === 3 ? "length" : "tool_calls",
          },
        );
      } else {
        sendOpenAiText(res, "Continued seamlessly after automatic compaction.");
      }
      return;
    }

    sendOpenAiText(res, "ok");
  });

  __setAllowLoopbackModelEndpointsForTests(true);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  __setAllowLoopbackModelEndpointsForTests(false);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("Cross-Phase Architecture & Runtime Wiring", () => {
  it("wires SQLite model_call_traces by default in composition and supports 14-day retention pruning", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-traces-comp-"));
    try {
      const app = createVizzardApplication({ dataDir: tmpDir, ephemeral: true });
      expect(app.traces).toBeDefined();
      expect(app.traces?.active()).toBe(true);

      const db = openVizzardDatabase({ inMemory: true });
      const traces = createSqliteModelTraces({ database: db, retentionDays: 14 });
      const recentId = "trace-recent-1";
      const oldId = "trace-expired-1";

      traces.record({
        id: recentId,
        name: "agent_turn",
        provider: "anthropic",
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        messages: [{ role: "user", text: "Hello" }],
        tools: ["tab_read"],
        output: { text: "World", toolCalls: [] },
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null },
        metadata: { model: "claude-sonnet-4-6", sessionId: "chat-abc", turnId: "turn-abc" },
      });

      const oldIso = new Date(Date.now() - 20 * 86_400_000).toISOString();
      traces.record({
        id: oldId,
        name: "agent_turn",
        provider: "openai",
        startedAt: oldIso,
        endedAt: oldIso,
        messages: [],
        tools: [],
        output: { text: "stale", toolCalls: [] },
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null },
        metadata: { sessionId: "chat-old" },
      });

      expect(traces.readTrace(recentId)?.output).toEqual({ text: "World", toolCalls: [] });
      expect(traces.listRecent(10).length).toBe(2);

      const pruned = traces.pruneExpired();
      expect(pruned).toBe(1);
      expect(traces.readTrace(oldId)).toBeUndefined();
      expect(traces.readTrace(recentId)?.metadata?.turnId).toBe("turn-abc");

      db.close();
      await app.shutdown();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("extracts up to 32 ISO UTC timestamps cleanly into local time hints via localResultTimes", () => {
    const sample = {
      events: Array.from({ length: 40 }, (_, i) => ({
        id: `evt-${i}`,
        at: `2026-06-${String((i % 28) + 1).padStart(2, "0")}T12:30:00Z`,
      })),
    };
    const hint = localResultTimes([JSON.stringify(sample)], "Asia/Kolkata", true);
    expect(hint).toContain("Local times in Asia/Kolkata:");
    const parsedMap = JSON.parse(
      hint.replace("Local times in Asia/Kolkata: ", ""),
    ) as Record<string, string>;
    const values = Object.values(parsedMap);
    expect(Object.keys(parsedMap).length).toBeLessThanOrEqual(32);
    expect(values.some((v) => v.endsWith("T18:00:00"))).toBe(true);
    expect(localResultTimes(["no iso dates here"], "UTC", false)).toBe("");
  });

  it("persists AiAgentLoop chat to SQLite FTS5, enforces CoordinatorHandoffGuard, appends localResultTimes, and supports 14+ steps", async () => {
    const db = openVizzardDatabase({ inMemory: true });
    const traces = createSqliteModelTraces({ database: db });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-loop-"));
    const states: string[] = [];

    const executeSpy = vi.fn(async (req: { name: string; input: Record<string, unknown> }) => {
      if (req.name === "task") {
        return { output: JSON.stringify({ started: true, createdAt: "2026-06-15T12:00:00Z" }) };
      }
      return { output: JSON.stringify({ ok: true, step: req.input.step ?? 0, at: "2026-06-15T12:00:00Z" }) };
    });

    const loop = new AiAgentLoop({
      tabPool: {
        getActiveTabId: () => null,
        getTab: () => undefined,
        listTabs: () => [],
      } as unknown as TabPoolManager,
      toolExecutor: {
        execute: executeSpy,
        clearCache: () => {},
      } as unknown as ToolExecutor,
      rateLimiter: { getPendingNoticesXml: () => "" } as unknown as AgentRateLimiter,
      getSettings: () =>
        ({
          ai: {
            provider: "compatible",
            apiKey: "test-key",
            model: "openrouter/free",
            baseUrl: `${baseUrl}/v1`,
            effort: "medium",
            backups: [],
          },
        }) as unknown as BrowserSettings,
      onStateChanged: (st) => states.push(st.status),
      database: db,
      traces,
      dataDir,
    });

    try {
      // 1) Simple turn + SQLite FTS5 persistence & search
      mode = "simple_chat";
      requests.length = 0;
      await loop.sendUserMessage("Summarize quantum-lattice telemetry findings");
      const page1 = loop.searchChatHistory("quantum-lattice");
      expect(page1.totalMatches).toBe(2);
      expect(page1.hits.some((h) => h.role === "user")).toBe(true);
      expect(page1.hits.some((h) => h.role === "assistant")).toBe(true);

      const savedTraces = traces.listRecent(10);
      expect(savedTraces.length).toBeGreaterThanOrEqual(1);
      const latestTrace = traces.readTrace(savedTraces[0]!.id);
      expect(latestTrace?.metadata?.sessionId).toBe(loop.getState().sessionId);
      expect(typeof latestTrace?.metadata?.turnId).toBe("string");

      // 2) CoordinatorHandoffGuard locks non-control tools after task start within the same revision
      mode = "handoff_guard";
      chainStep = 0;
      executeSpy.mockClear();
      requests.length = 0;
      await loop.sendUserMessage("Start background deploy monitor and read page");
      expect(executeSpy.mock.calls.map((c) => c[0].name)).toEqual(["task"]);
      // Next model turn receives CoordinatorHandoffLockedError on blocked tab_read + Local times hint on task
      const secondTurnMessages = JSON.stringify(requests[1]?.body.messages ?? []);
      expect(secondTurnMessages).toContain("already handed to a task");
      expect(secondTurnMessages).toContain("Local times in");

      // 3) New user message increments revision and unlocks 14+ multi-step execution (> old 12 cap)
      mode = "long_chain_14";
      chainStep = 0;
      executeSpy.mockClear();
      await loop.sendUserMessage("Run a 14-step multi-tab inspection pipeline");
      expect(executeSpy).toHaveBeenCalledTimes(14);
      const lastMsg = loop.getState().messages[loop.getState().messages.length - 1];
      expect(lastMsg?.text).toContain("Completed 14 multi-step browser tool hops");
    } finally {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("triggers automatic scratch compaction when token usage crosses reserve threshold / stopReason length", async () => {
    const db = openVizzardDatabase({ inMemory: true });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-compact-"));
    const loop = new AiAgentLoop({
      tabPool: {
        getActiveTabId: () => null,
        getTab: () => undefined,
        listTabs: () => [],
      } as unknown as TabPoolManager,
      toolExecutor: {
        execute: async () => ({ output: "Step ok" }),
        clearCache: () => {},
      } as unknown as ToolExecutor,
      rateLimiter: { getPendingNoticesXml: () => "" } as unknown as AgentRateLimiter,
      getSettings: () =>
        ({
          ai: {
            provider: "openrouter",
            apiKey: "sk-or-test",
            model: "openrouter/free",
            baseUrl: `${baseUrl}/v1`,
            effort: "medium",
            backups: [],
          },
        }) as unknown as BrowserSettings,
      onStateChanged: () => {},
      database: db,
      dataDir,
    });

    try {
      mode = "compaction_trigger";
      chainStep = 0;
      requests.length = 0;
      await loop.sendUserMessage("Inspect long multi-page history");

      // Should contain the utility compaction request + final step seeing <compacted_history>
      const sawCompactionUtilityCall = requests.some((r) =>
        JSON.stringify(r.body.messages ?? []).includes("Summarize earlier agent browser steps"),
      );
      const finalAgentReq = requests[requests.length - 1];
      expect(sawCompactionUtilityCall).toBe(true);
      expect(JSON.stringify(finalAgentReq?.body.messages ?? [])).toContain("<compacted_history");
      const lastMsg = loop.getState().messages[loop.getState().messages.length - 1];
      expect(lastMsg?.text).toContain("Continued seamlessly after automatic compaction");
    } finally {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("streams Document Studio summarizeDocumentWithAi via fallback chain on 429 and sends multi-page images", async () => {
    mode = "doc_studio_fallback";
    requests.length = 0;
    const summary = await summarizeDocumentWithAi(
      {
        provider: "openai",
        apiKey: "sk-primary-test",
        model: "gpt-4o",
        baseUrl: `${baseUrl}/primary/v1`,
        effort: "high",
        includeActiveTabScreenshot: false,
        rateLimiterEnabled: true,
        backups: [
          {
            provider: "anthropic",
            apiKey: "sk-ant-backup-test",
            model: "claude-sonnet-4-20250514",
            baseUrl: `${baseUrl}/anthropic`,
          },
        ],
      },
      "quarterly-report.pdf",
      "Revenue rose 42% YoY across desktop browser sessions.",
      "Summarize charts and revenue metrics.",
      [
        { page: 1, mimeType: "image/png", base64: "iVBORw0KGgo=" },
        { page: 2, mimeType: "image/jpeg", base64: "/9j/4AAQSkZJRg==" },
      ],
    );

    expect(summary).toContain("Verified multi-page scan.");
    const antReq = requests.find((r) => r.url.startsWith("/anthropic/v1/messages"));
    expect(antReq).toBeDefined();
    expect(antReq?.headers["x-api-key"]).toBe("sk-ant-backup-test");
    const userMsg = (antReq?.body.messages as Array<{ content: Array<{ type: string }> }>)?.[0];
    const imageBlocks = userMsg?.content.filter((b) => b.type === "image") ?? [];
    expect(imageBlocks.length).toBe(2);
  });

  it("Quantitative Cross-Phase Benchmark: 1,000x localResultTimes & 500x SQLite ModelTrace writes", () => {
    const db = openVizzardDatabase({ inMemory: true });
    const traces = createSqliteModelTraces({ database: db });
    const jsonSample = JSON.stringify({
      createdAt: "2026-07-01T08:15:00Z",
      updatedAt: "2026-07-01T14:45:30Z",
    });

    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) {
      localResultTimes([jsonSample], "America/New_York", true);
    }
    const timeHintMs = performance.now() - t0;

    const t1 = performance.now();
    for (let i = 0; i < 500; i++) {
      traces.record({
        id: `bench-tr-${i}`,
        name: "bench_turn",
        provider: "openai",
        startedAt: "2026-07-01T08:15:00Z",
        endedAt: "2026-07-01T08:15:01Z",
        messages: [],
        tools: [],
        output: { text: "ok", toolCalls: [] },
        usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null },
        metadata: { sessionId: "bench-session", turnId: `bench-turn-${i % 20}` },
      });
    }
    const traceWriteMs = performance.now() - t1;

    console.log(
      `[BENCHMARK][Cross-Phase] 1,000x localResultTimes: ${timeHintMs.toFixed(1)}ms | 500x SQLite ModelTrace writes: ${traceWriteMs.toFixed(1)}ms`,
    );

    expect(timeHintMs).toBeLessThan(2000);
    expect(traceWriteMs).toBeLessThan(5000);
    db.close();
  });
});
