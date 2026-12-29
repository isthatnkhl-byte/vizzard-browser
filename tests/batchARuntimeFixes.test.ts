import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiAgentLoop } from "../electron/main/agent/aiLoop";
import { streamOpenAiChatTurn, streamOpenAiResponsesTurn } from "../electron/main/agent/models";
import { ThreadQueue } from "../electron/main/agent/threadQueue";
import { ToolExecutor } from "../electron/main/agent/toolExecutor";
import { BrowserTargetChangedError } from "../electron/main/browser/cdpSession";
import { openVizzardDatabase } from "../electron/main/storage/database";
import { ensureSqliteThread } from "../electron/main/storage/traces";
import { runTransaction, runTransactionSync } from "../electron/main/storage/transaction";
import { createApprovals } from "../electron/main/trust/approvals";
import { createFailClosedBaselineReview } from "../electron/main/trust/trust";
import { isOpenAction, opensContent } from "../electron/main/trust/trustBasis";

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

describe("Batch A — Core Runtime P1 Fixes", () => {
  it("A1: fails closed when approvals.confirm returns false, cleans pending row on prompt throw, and rejects 409", async () => {
    const dataDir = makeTempDir("vz-ba-appr-");
    const db = openVizzardDatabase({ dataDir });
    try {
      ensureSqliteThread(db, "owner-local", "thr-a");
      db.primary.run(
        `INSERT INTO turns(id, owner_id, thread_id, source, prompt, status)
         VALUES ('turn-a', 'owner-local', 'thr-a', 'user', 'submit', 'running')`,
      );
      const approvals = createApprovals({ database: db });
      const baseTab = {
        id: "tab-1",
        currentUrl: "https://shop.example/checkout",
        agentDOM: { inspectTarget: async () => null },
      };

      // 1) confirm() returning false MUST fail closed (never approved: true)
      const denyConfirmApprovals = {
        ...approvals,
        confirm: vi.fn(async () => false),
      };
      const execDeny = new ToolExecutor({
        tabPool: {} as never,
        userRequests: {
          requestQuestion: vi.fn(async () => ({ status: "answered", reply: "Allow action" })),
        } as never,
        rateLimiter: {} as never,
        getSettings: () => ({ ai: { permissionMode: "ask_before_action" } }) as never,
        approvals: denyConfirmApprovals,
      });
      const vDeny = (
        execDeny as unknown as {
          verifyCommit: (
            t: unknown,
            step: { action: string; selector?: string },
            sessionId: string,
            readOnlyFailed: boolean,
            turnContext?: { turnId?: string; toolCallId?: string },
          ) => Promise<{ approved: boolean; output?: unknown }>;
        }
      ).verifyCommit.bind(execDeny);

      const deniedRes = await vDeny(baseTab, { action: "click", selector: "#buy" }, "s-1", false, {
        turnId: "turn-a",
        toolCallId: "tc-deny",
      });
      expect(deniedRes.approved).toBe(false);
      expect(
        db.primary.all<{ status: string }>("SELECT status FROM approvals").map((r) => r.status),
      ).toEqual(["expired"]);

      // 2) requestQuestion throwing cleans up pending row (next commit in same turn does NOT 409)
      const execAbort = new ToolExecutor({
        tabPool: {} as never,
        userRequests: {
          requestQuestion: vi.fn(async () => {
            throw new Error("prompt aborted");
          }),
        } as never,
        rateLimiter: {} as never,
        getSettings: () => ({ ai: { permissionMode: "ask_before_action" } }) as never,
        approvals,
      });
      const vAbort = (execAbort as unknown as { verifyCommit: typeof vDeny }).verifyCommit.bind(execAbort);
      await expect(
        vAbort(baseTab, { action: "click", selector: "#buy" }, "s-1", false, {
          turnId: "turn-a",
          toolCallId: "tc-abort",
        }),
      ).rejects.toThrow("prompt aborted");
      expect(
        db.primary.get<{ c: number }>("SELECT COUNT(*) AS c FROM approvals WHERE status = 'pending'")?.c,
      ).toBe(0);

      // 3) 409 from propose() fails closed (no silent bypass)
      const execConflict = new ToolExecutor({
        tabPool: {} as never,
        userRequests: {
          requestQuestion: vi.fn(async () => ({ status: "answered", reply: "Allow action" })),
        } as never,
        rateLimiter: {} as never,
        getSettings: () => ({ ai: { permissionMode: "ask_before_action" } }) as never,
        approvals: {
          propose: vi.fn(async () => {
            throw Object.assign(new Error("Already pending"), { statusCode: 409 });
          }),
          transition: vi.fn(async () => true),
        },
      });
      const vConflict = (execConflict as unknown as { verifyCommit: typeof vDeny }).verifyCommit.bind(execConflict);
      const conflictRes = await vConflict(baseTab, { action: "click", selector: "#buy" }, "s-1", false, {
        turnId: "turn-a",
        toolCallId: "tc-409",
      });
      expect(conflictRes.approved).toBe(false);
      expect(String(conflictRes.output)).toContain("Already pending");

      // 4) origin/URL drift is caught even when inspectTarget returns null
      let currentUrl = "https://shop.example/checkout";
      const driftTab = {
        id: "tab-drift",
        get currentUrl() {
          return currentUrl;
        },
        agentDOM: { inspectTarget: async () => null },
      };
      const execDrift = new ToolExecutor({
        tabPool: {} as never,
        userRequests: {
          requestQuestion: vi.fn(async () => {
            currentUrl = "https://evil.example/phish";
            return { status: "answered", reply: "Allow action" };
          }),
        } as never,
        rateLimiter: {} as never,
        getSettings: () => ({ ai: { permissionMode: "ask_before_action" } }) as never,
        approvals,
      });
      const vDrift = (execDrift as unknown as { verifyCommit: typeof vDeny }).verifyCommit.bind(execDrift);
      await expect(
        vDrift(driftTab, { action: "evaluate", selector: undefined }, "s-1", true, {
          turnId: "turn-a",
          toolCallId: "tc-drift",
        }),
      ).rejects.toThrow(BrowserTargetChangedError);
    } finally {
      db.close();
    }
  });

  it("A1: holds approval row in 'executing' during real DOM action and marks 'uncertain' on mid-flight throw", async () => {
    const dataDir = makeTempDir("vz-ba-exec-");
    const db = openVizzardDatabase({ dataDir });
    try {
      ensureSqliteThread(db, "owner-local", "thr-e");
      db.primary.run(
        `INSERT INTO turns(id, owner_id, thread_id, source, prompt, status)
         VALUES ('turn-e', 'owner-local', 'thr-e', 'user', 'click pay', 'running')`,
      );
      const approvals = createApprovals({ database: db });
      let statusDuringClick: string | undefined;
      const tab = {
        id: "tab-e",
        workspaceId: "ws-A",
        currentUrl: "https://shop.example/pay",
        isInternalPage: () => false,
        pageControl: { kind: "agent" as const, agentId: "s-e" },
        driveForAgent: () => true,
        getSnapshot: () => ({ id: "tab-e", workspaceId: "ws-A", url: "https://shop.example/pay", errorInfo: null }),
        view: { webContents: { isDestroyed: () => false } },
        agentDOM: {
          getRef: (ref: string) => ({ ref, version: 1, role: "button", name: "Pay", frameId: "main", loaderId: "" }),
          inspectTarget: async () => ({
            controls: [{ role: "button", name: "Pay" }],
            identity: { backendNodeId: 1, frameId: "main", loaderId: "l-1" },
          }),
          clickElement: vi.fn(async () => {
            statusDuringClick = db.primary.get<{ status: string }>(
              "SELECT status FROM approvals ORDER BY created_at DESC LIMIT 1",
            )?.status;
            throw new Error("socket closed mid-click");
          }),
        },
      };

      const executor = new ToolExecutor({
        tabPool: { getTab: () => tab, listTabs: () => [tab], focusTab: () => {} } as never,
        userRequests: {
          requestQuestion: vi.fn(async () => ({ status: "answered", reply: "Allow action" })),
        } as never,
        rateLimiter: {
          waitForTurn: async () => ({ release: () => {} }),
          recordRateLimitSuccess: () => {},
        } as never,
        getSettings: () => ({ ai: { permissionMode: "ask_before_action", rateLimiterEnabled: true } }) as never,
        approvals,
      });

      const res = await executor.execute({
        toolCallId: "tc-pay",
        sessionId: "s-e",
        turnId: "turn-e",
        name: "tab_click",
        input: { tabId: "tab-e", elementId: "@e1", observe: false },
      });
      expect(statusDuringClick).toBe("executing");
      expect(res.isError).toBe(true);
      expect(
        db.primary.get<{ status: string }>("SELECT status FROM approvals ORDER BY created_at DESC LIMIT 1")?.status,
      ).toBe("uncertain");
    } finally {
      db.close();
    }
  });

  it("A2: targets exact threadId across multiple active threads in ThreadQueue and protects foreign tab drives in AiAgentLoop.stop()", async () => {
    const dataDir = makeTempDir("vz-ba-tq-");
    const db = openVizzardDatabase({ dataDir });
    try {
      ensureSqliteThread(db, "owner-local", "chat-a", "2027-01-01T00:00:00.000Z");
      ensureSqliteThread(db, "owner-local", "chat-b", "2027-01-01T00:01:00.000Z");
      db.primary.run(
        `INSERT INTO turns(id, owner_id, thread_id, session_id, source, prompt, status)
         VALUES
           ('t-a', 'owner-local', 'chat-a', 'chat-a', 'user', 'keep running', 'running'),
           ('t-b', 'owner-local', 'chat-b', 'chat-b', 'user', 'stop me', 'running')`,
      );
      const tq = new ThreadQueue({ database: db });
      expect(tq.hasBatchConsumer()).toBe(false);

      await tq.stopAll("chat-b", "chat-b");
      expect(db.primary.get<{ status: string }>("SELECT status FROM turns WHERE id = 't-a'")?.status).toBe("running");
      expect(db.primary.get<{ status: string }>("SELECT status FROM turns WHERE id = 't-b'")?.status).toBe("cancelled");

      const releaseOwn = vi.fn();
      const releaseTask = vi.fn();
      const releaseUser = vi.fn();
      const loop = new AiAgentLoop({
        tabPool: {
          getActiveTab: () => null,
          getActiveTabId: () => null,
          listTabs: () => [
            { id: "own", pageControl: { kind: "agent", agentId: "chat-a" }, releaseAgentDrive: releaseOwn },
            { id: "task", pageControl: { kind: "agent", agentId: "task-99" }, releaseAgentDrive: releaseTask },
            { id: "user", pageControl: { kind: "user", requestId: "req-1" }, releaseAgentDrive: releaseUser },
          ],
        } as never,
        toolExecutor: { execute: async () => ({ output: "ok" }) } as never,
        rateLimiter: {} as never,
        getSettings: () => ({ ai: {} }) as never,
        onStateChanged: () => {},
        database: db,
        dataDir,
        threadQueue: tq,
      });
      (loop as unknown as { sessionId: string }).sessionId = "chat-a";
      loop.stop();
      expect(releaseOwn).toHaveBeenCalledTimes(1);
      expect(releaseTask).not.toHaveBeenCalled();
      expect(releaseUser).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("A3: ref-counts shared write coordinator across dual DB handles and rolls back when COMMIT throws", async () => {
    const dataDir = makeTempDir("vz-ba-db-");
    const db1 = openVizzardDatabase({ dataDir });
    const db2 = openVizzardDatabase({ dataDir });
    try {
      // Closing temp handle db2 must NOT dispose coordinator used by db1
      db2.close();
      const val = await db1.transaction((tx) => {
        tx.run(
          "INSERT INTO browser_store_meta(key, value) VALUES ('k1', 'v1') ON CONFLICT(key) DO UPDATE SET value = 'v1'",
        );
        return tx.get<{ value: string }>("SELECT value FROM browser_store_meta WHERE key = 'k1'")?.value;
      });
      expect(val).toBe("v1");
    } finally {
      db1.close();
    }

    // Fake client where COMMIT throws must still execute ROLLBACK and invoke rollback hooks
    const execs: string[] = [];
    const fakeClient = {
      exec(sql: string) {
        execs.push(sql);
        if (sql === "COMMIT") throw new Error("disk full on commit");
      },
      prepare: () => ({
        run: () => ({ changes: 1, lastInsertRowid: 1 }),
        get: () => undefined,
        all: () => [],
      }),
      run: () => ({ changes: 1, lastInsertRowid: 1 }),
      get: () => undefined,
      all: () => [],
      isClosed: () => false,
    };
    expect(() => runTransactionSync(fakeClient, () => "ok")).toThrow("disk full on commit");
    expect(execs).toEqual(["BEGIN IMMEDIATE", "COMMIT", "ROLLBACK"]);

    execs.length = 0;
    await expect(runTransaction(fakeClient, async () => "ok")).rejects.toThrow("disk full on commit");
    expect(execs).toEqual(["BEGIN IMMEDIATE", "COMMIT", "ROLLBACK"]);
  });

  it("A4: syncs trustBasis with real Vizzard tools and fixes createFailClosedBaselineReview rules & tools", async () => {
    expect(opensContent("tab_download")).toBe(true);
    expect(opensContent("save_workflow_script")).toBe(true);
    expect(opensContent("local_files_read")).toBe(false);
    expect(isOpenAction("computer_open", {})).toBe(false);
    expect(isOpenAction("tab_request_payment", {})).toBe(true);

    const review = createFailClosedBaselineReview();
    expect(
      await review("", { action: { name: "tab_find_by_text", arguments: {} } }),
    ).toEqual({ run: true, source: "read", rule: false });
    expect(
      await review("", { action: { name: "tab_read_markdown", arguments: {} } }),
    ).toEqual({ run: true, source: "read", rule: false });
    expect(
      await review("", { action: { name: "external_mcp_tools", arguments: {} } }),
    ).toEqual({ run: false, source: null, rule: false });
    // Strict fail-closed: any non-empty userRules blocks automated execution under baseline review.
    expect(
      await review("", { userRules: "Avoid reading external sites", action: { name: "tab_read", arguments: {} } }),
    ).toEqual({ run: false, rule: true, source: null });
    expect(await review("", {}, undefined, { name: "answer" } as never)).toEqual({ answer: "other" });
    expect(await review("", {}, undefined, { name: "retiredReply" } as never)).toEqual({
      retiredReply: "stale",
      probability: 1,
    });
    expect(await review("", {}, undefined, { name: "repeatedAction" } as never)).toEqual({
      repeatedAction: "same",
      probability: 1,
    });
  });

  it("A5: omits reasoning effort when thinkingLevelMap explicitly maps to null and guards CLI stream cleanup", async () => {
    let chatBody: Record<string, unknown> = {};
    let respBody: Record<string, unknown> = {};
    const sse = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
    const respSse = 'data: {"type":"response.completed","response":{"output":[]}}\n\n';

    for await (const _ev of streamOpenAiChatTurn({
      ai: { provider: "openai", model: "m-null", apiKey: "k", effort: "low" } as never,
      spec: {
        id: "m-null",
        provider: "openai",
        label: "m-null",
        contextWindow: 128_000,
        maxTokens: 4096,
        reasoning: true,
        supportsVision: false,
        supportsTools: true,
        compat: { thinkingLevelMap: { low: null } },
      } as never,
      systemText: "sys",
      turns: [{ role: "user", text: "hi" }],
      tools: [],
      fetchFn: async (_u, init) => {
        chatBody = JSON.parse(String(init?.body ?? "{}"));
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    })) {
      // drain
    }
    expect(chatBody).not.toHaveProperty("reasoning_effort");

    for await (const _ev of streamOpenAiResponsesTurn({
      ai: { provider: "openai", model: "m-resp", apiKey: "k", effort: "low" } as never,
      spec: {
        id: "m-resp",
        provider: "openai",
        label: "m-resp",
        contextWindow: 128_000,
        maxTokens: 4096,
        reasoning: true,
        supportsVision: false,
        supportsTools: true,
        compat: { thinkingLevelMap: { low: null } },
      } as never,
      systemText: "sys",
      turns: [{ role: "user", text: "hi" }],
      tools: [],
      fetchFn: async (_u, init) => {
        respBody = JSON.parse(String(init?.body ?? "{}"));
        return new Response(respSse, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    })) {
      // drain
    }
    expect(respBody).not.toHaveProperty("reasoning");

    const acpSrc = fs.readFileSync(
      path.join(process.cwd(), "electron/main/agent/claudeAcpHost.ts"),
      "utf8",
    );
    expect(acpSrc).toContain("killCliProcess(child, false);");
    // Only the fallback inside killCliProcess() itself may call child.kill() directly.
    expect(acpSrc.match(/^\s*child\.kill\(\);/gm) ?? []).toHaveLength(1);
    expect(acpSrc).toContain("CLI stream closed early");
  });
});
