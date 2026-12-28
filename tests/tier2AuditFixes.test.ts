import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiAgentLoop } from "../electron/main/agent/aiLoop";
import { cacheRetentionForIdle } from "../electron/main/agent/contextBudget";
import { streamAnthropicTurn, streamGeminiTurn } from "../electron/main/agent/models";
import { requestParts } from "../electron/main/agent/prompt";
import { AgentRateLimiter, PROTECTED_DOMAINS } from "../electron/main/agent/rateLimiter";
import { AGENT_TOOL_DEFINITIONS, ToolExecutor } from "../electron/main/agent/toolExecutor";
import { BrowserTargetChangedError } from "../electron/main/browser/cdpSession";
import { AppStore, encryptSecretField } from "../electron/main/storage/appStore";
import { createArtifactService } from "../electron/main/storage/artifacts";
import { openVizzardDatabase } from "../electron/main/storage/database";
import { ensureSqliteThread } from "../electron/main/storage/traces";
import { createApprovals } from "../electron/main/trust/approvals";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Tier 2 Audit Fixes", () => {
  it("preserves Anthropic Layer 2 ownerContextText cache_control when stableCache does not match an owner message", async () => {
    let capturedBody: {
      system?: Array<{ text: string; cache_control?: { type: string; ttl?: string } }>;
      tools?: Array<{ cache_control?: { type: string; ttl?: string } }>;
    } | null = null;

    const fakeFetch: typeof fetch = async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      const sse = [
        'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
        'data: {"type":"message_stop"}\n\n',
      ].join("");
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const events = [];
    for await (const ev of streamAnthropicTurn({
      ai: {
        provider: "anthropic",
        model: "claude-sonnet-4-20250514",
        apiKey: "sk-ant-test-key",
        effort: "medium",
        maxTokens: 4096,
      } as never,
      spec: {
        id: "claude-sonnet-4-20250514",
        provider: "anthropic",
        label: "Claude Sonnet 4",
        contextWindow: 200_000,
        maxTokens: 8192,
        supportsVision: true,
        supportsTools: true,
        supportsThinking: true,
      } as never,
      systemText: "Layer 1 system",
      ownerContextText: "Layer 2 owner",
      cacheRetention: "long",
      stableCache: { owner: "not-present-in-messages", stable: ["prefix-a"] },
      turns: [{ role: "user", text: "Hello" }],
      tools: AGENT_TOOL_DEFINITIONS.slice(0, 1),
      fetchFn: fakeFetch,
    })) {
      events.push(ev);
    }

    expect(events.some((e) => e.type === "done")).toBe(true);
    expect(capturedBody).not.toBeNull();
    expect(capturedBody!.system?.[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(capturedBody!.system?.[1]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  it("extracts snake_case thought_signature in streamGeminiTurn", async () => {
    const fakeFetch: typeof fetch = async () => {
      const sse = [
        'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"tab_read","args":{"tabId":"t1"}},"thought_signature":"sig_snake_123"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2}}\n\n',
      ].join("");
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const toolCalls: Array<{ name: string; thoughtSignature?: string }> = [];
    for await (const ev of streamGeminiTurn({
      ai: {
        provider: "gemini",
        model: "gemini-2.5-flash",
        apiKey: "gm-test-key",
        effort: "medium",
      } as never,
      spec: {
        id: "gemini-2.5-flash",
        provider: "gemini",
        label: "Gemini 2.5 Flash",
        contextWindow: 1_048_576,
        maxTokens: 8192,
        supportsVision: true,
        supportsTools: true,
        supportsThinking: true,
      } as never,
      systemText: "sys",
      turns: [{ role: "user", text: "read" }],
      tools: AGENT_TOOL_DEFINITIONS.slice(0, 1),
      fetchFn: fakeFetch,
    })) {
      if (ev.type === "tool_call" && ev.toolCall?.name) {
        toolCalls.push({ name: ev.toolCall.name, thoughtSignature: ev.toolCall.thoughtSignature });
      }
    }

    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]?.thoughtSignature).toBe("sig_snake_123");
  });

  it("initializes AiAgentLoop.lastActivityAt to 0 so cold Turn 1 uses short cache retention", () => {
    const loop = new AiAgentLoop({
      tabPool: { getActiveTab: () => null, listTabs: () => [] } as never,
      toolExecutor: { execute: async () => ({ output: "ok" }) } as never,
      rateLimiter: {} as never,
      getSettings: () => ({ ai: {} }) as never,
      onStateChanged: () => {},
    });
    const lastActivityAt = (loop as unknown as { lastActivityAt: number }).lastActivityAt;
    expect(lastActivityAt).toBe(0);
    expect(cacheRetentionForIdle(lastActivityAt)).toBe("short");
  });

  it("uses owner-local as the canonical default ownerId in createArtifactService", async () => {
    const dataDir = makeTempDir("vz-t2-art-");
    const db = openVizzardDatabase({ dataDir });
    try {
      const svc = createArtifactService({ dataDir, database: db });
      const created = await svc.storeUpload(
        "note.md",
        "text/markdown",
        Buffer.from("# hi\n"),
      );
      const row = db.primary.get<{ owner_id: string }>(
        "SELECT owner_id FROM artifacts WHERE id = ?",
        created.id,
      );
      expect(row?.owner_id).toBe("owner-local");
    } finally {
      db.close();
    }
  });

  it("generalizes 10-minute burst pacing across protected domains via maxPerTenMin", () => {
    const dataDir = makeTempDir("vz-t2-rl-");
    const db = openVizzardDatabase({ dataDir });
    const store = new AppStore(dataDir, { database: db, safeStorage: null });
    try {
      expect(PROTECTED_DOMAINS["linkedin.com"]?.maxPerTenMin).toBe(30);
      expect(PROTECTED_DOMAINS["crunchbase.com"]?.maxPerTenMin).toBe(20);
      expect(PROTECTED_DOMAINS["google.com"]?.maxPerTenMin).toBe(60);

      const now = Date.now();
      for (let i = 0; i < 19; i++) {
        store.pushAgentVisit({
          url: `https://www.crunchbase.com/organization/co-${i}`,
          domain: "crunchbase.com",
          recordedAt: now - 1000,
          encounteredCaptcha: false,
          canonicalKey: "",
          family: null,
          countsTowardFamily: false,
        });
      }
      const rl = new AgentRateLimiter(store, { now: () => now });
      const notice = (
        rl as unknown as { recordVisit: (url: string, domain: string) => string | undefined }
      ).recordVisit("https://www.crunchbase.com/organization/co-20", "crunchbase.com");
      expect(notice).toMatch(/Burst notice: 20 crunchbase\.com navigations/i);
    } finally {
      db.close();
    }
  });

  it("removes dead paymentWorkflow params from tab_request_payment and stale tool names from trust.ts", () => {
    const payTool = AGENT_TOOL_DEFINITIONS.find((t) => t.name === "tab_request_payment");
    expect(payTool).toBeDefined();
    const props = Object.keys(
      (payTool!.parameters as { properties: Record<string, unknown> }).properties,
    ).sort();
    expect(props).toEqual(["reason", "tabId"]);

    const trustSrc = fs.readFileSync(
      path.join(process.cwd(), "electron/main/trust/trust.ts"),
      "utf8",
    );
    expect(trustSrc).not.toContain("computer_open");
    expect(trustSrc).not.toContain("vault_allow");
    expect(trustSrc).not.toContain("local_files_read");
    expect(trustSrc).not.toContain("sending a bug report");
    expect(trustSrc).toContain("tab_request_payment");
  });

  it("fails closed in encryptSecretField when requireEncryption is true and removes dead prompt fields", () => {
    const unavailable = {
      isEncryptionAvailable: () => false,
      encryptString: (v: string) => Buffer.from(v),
      decryptString: (b: Buffer) => b.toString("utf8"),
    };
    expect(() =>
      encryptSecretField("sk-secret-1234", unavailable, { requireEncryption: true }),
    ).toThrow(/refusing to store API key in plaintext/i);

    const parts = requestParts(
      {
        prompt: "hello",
        history: [],
      },
      false,
    );
    expect(parts.stable).not.toHaveProperty("spendingLimitReached");
    expect(parts.stable).not.toHaveProperty("withdrawnRequest");
    expect(parts.stable).not.toHaveProperty("confirmedActions");
    const promptSrc = fs.readFileSync(
      path.join(process.cwd(), "electron/main/agent/prompt.ts"),
      "utf8",
    );
    expect(promptSrc).not.toContain("firstConversationTurn");
    expect(promptSrc).not.toContain("spendingLimitReached");
  });

  it("records single-use SQLite approval rows and enforces anti-TOCTOU inside ToolExecutor.verifyCommit", async () => {
    const dataDir = makeTempDir("vz-t2-appr-");
    const db = openVizzardDatabase({ dataDir });
    try {
      ensureSqliteThread(db, "owner-local", "thr-1");
      db.primary.run(
        `INSERT INTO turns(id, owner_id, thread_id, source, prompt, status)
         VALUES ('turn-1', 'owner-local', 'thr-1', 'user', 'click submit', 'running')`,
      );
      const approvals = createApprovals({ database: db });

      let formAction = "https://shop.example.com/pay";
      const tab = {
        id: "tab-a",
        currentUrl: "https://shop.example.com/checkout",
        agentDOM: {
          inspectTarget: async () => ({
            controls: [{ role: "button", name: "Pay" }],
            identity: { frameId: "main", nodeId: 10, backendNodeId: 10, tag: "button" },
            submits: [{ action: formAction, method: "POST" }],
          }),
        },
      };

      const executor = new ToolExecutor({
        tabPool: {} as never,
        userRequests: {
          requestQuestion: vi.fn(async () => ({ status: "answered", reply: "Allow action" })),
        } as never,
        rateLimiter: {} as never,
        getSettings: () => ({ ai: { permissionMode: "ask_before_action" } }) as never,
        approvals,
      });

      const verifyCommit = (
        executor as unknown as {
          verifyCommit: (
            t: unknown,
            step: { action: string; selector?: string },
            sessionId: string,
            readOnlyFailed: boolean,
            turnContext?: { turnId?: string; toolCallId?: string },
          ) => Promise<{ approved: boolean; output?: unknown }>;
        }
      ).verifyCommit.bind(executor);

      const okRes = await verifyCommit(tab, { action: "click", selector: "#pay" }, "s-1", false, {
        turnId: "turn-1",
        toolCallId: "tc-1",
      });
      expect(okRes.approved).toBe(true);

      const rowsAfterOk = db.primary.all<{ status: string }>(
        "SELECT status FROM approvals ORDER BY created_at ASC",
      );
      expect(rowsAfterOk.map((r) => r.status)).toEqual(["completed"]);

      // Mutate form submission target during confirmation to trigger anti-TOCTOU
      const executorDrift = new ToolExecutor({
        tabPool: {} as never,
        userRequests: {
          requestQuestion: vi.fn(async () => {
            formAction = "https://evil.example.com/steal";
            return { status: "answered", reply: "Allow action" };
          }),
        } as never,
        rateLimiter: {} as never,
        getSettings: () => ({ ai: { permissionMode: "ask_before_action" } }) as never,
        approvals,
      });
      const verifyDrift = (
        executorDrift as unknown as {
          verifyCommit: typeof verifyCommit;
        }
      ).verifyCommit.bind(executorDrift);

      await expect(
        verifyDrift(tab, { action: "click", selector: "#pay" }, "s-1", false, {
          turnId: "turn-1",
          toolCallId: "tc-2",
        }),
      ).rejects.toThrow(BrowserTargetChangedError);

      const rowsAfterDrift = db.primary.all<{ status: string }>(
        "SELECT status FROM approvals ORDER BY created_at ASC",
      );
      expect(rowsAfterDrift.map((r) => r.status)).toEqual(["completed", "expired"]);
    } finally {
      db.close();
    }
  });
});
