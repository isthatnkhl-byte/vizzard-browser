import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AiProviderConfig, BrowserSettings } from "../shared/types";
import { AiAgentLoop } from "../electron/main/agent/aiLoop";
import { fetchProviderCatalog, resolveModelSpec } from "../electron/main/agent/modelCatalog";
import {
  __setAllowLoopbackModelEndpointsForTests,
  collectStreamedTurn,
  portableToolCallIds,
  streamProviderTurn,
  type ConversationTurn,
} from "../electron/main/agent/models";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import { TaskCoordinator } from "../electron/main/agent/tasks";
import { ThreadQueue } from "../electron/main/agent/threadQueue";
import {
  ToolExecutor,
  type CommitStepVerificationRequest,
} from "../electron/main/agent/toolExecutor";
import { cancelTurnsInTx } from "../electron/main/agent/turnCancellation";
import { AgentDomService } from "../electron/main/browser/agentDom";
import {
  CdpSessionController,
  type CdpDebuggerLike,
} from "../electron/main/browser/cdpSession";
import type { TabPoolManager, TabRuntime } from "../electron/main/browser/tabManager";
import { requeueReadOnlyTurnFenced } from "../electron/main/core/locks";
import { TabOperationsGuard } from "../electron/main/core/tabOperations";
import type { MemoryBrief } from "../electron/main/ports";
import { openVizzardDatabase } from "../electron/main/storage/database";
import { searchMessagesFts, searchMessagesFtsPaginated } from "../electron/main/storage/fts";

interface CapturedHttpRequest {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

let server: http.Server;
let baseUrl = "";
const capturedRequests: CapturedHttpRequest[] = [];
let openAiTransientFailures = 0;

function writeSse(res: http.ServerResponse, payload: unknown, eventName?: string): void {
  if (eventName) res.write(`event: ${eventName}\n`);
  res.write(`data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`);
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const tempDirs: string[] = [];

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> = {};
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      body = {};
    }
    const url = req.url || "/";
    capturedRequests.push({ url, headers: req.headers, body });

    if (url.startsWith("/gemini/v1beta/models?") || url === "/gemini/v1beta/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          models: [
            {
              name: "models/gemini-2.5-flash",
              supportedGenerationMethods: ["generateContent"],
              inputTokenLimit: 1000000,
            },
          ],
        }),
      );
      return;
    }

    if (url.startsWith("/gemini/v1beta/models/")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      writeSse(res, {
        candidates: [
          {
            finishReason: "STOP",
            content: { parts: [{ text: "Gemini header auth verified" }] },
          },
        ],
      });
      res.end();
      return;
    }

    if (url.startsWith("/anthropic/v1/messages")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      writeSse(
        res,
        {
          type: "message_start",
          message: {
            usage: { input_tokens: 50, output_tokens: 1, cache_read_input_tokens: 40 },
          },
        },
        "message_start",
      );
      writeSse(
        res,
        { type: "content_block_start", index: 0, content_block: { type: "text" } },
        "content_block_start",
      );
      writeSse(
        res,
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Cached response ok." },
        },
        "content_block_delta",
      );
      writeSse(
        res,
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 8 } },
        "message_delta",
      );
      res.end();
      return;
    }

    if (url.startsWith("/retry/chat/completions")) {
      if (openAiTransientFailures > 0) {
        openAiTransientFailures -= 1;
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Transient rate limit", type: "rate_limit" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      writeSse(res, { choices: [{ delta: { content: "Recovered cleanly after transient error." } }] });
      writeSse(res, { choices: [{ delta: {}, finish_reason: "stop" }] });
      writeSse(res, "[DONE]");
      res.end();
      return;
    }

    if (url === "/files/sample.pdf") {
      res.writeHead(200, { "Content-Type": "application/pdf" });
      res.end(Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "utf8"));
      return;
    }

    if (url === "/files/payload.bin") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03]));
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  __setAllowLoopbackModelEndpointsForTests(true);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

afterAll(async () => {
  __setAllowLoopbackModelEndpointsForTests(false);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("Phase 1-10 Lead Upgrades Verification", () => {
  it("Track 1: wires preparePromptMemory, requestParts (taskLedger + scheduled), applyStableRequestCache moveOwnerFirst, and read-only retry/requeue in aiLoop", async () => {
    const dir = makeTempDir("vizzard-t1-");
    const db = openVizzardDatabase({ dataDir: dir });
    try {
      const settings: BrowserSettings = {
        theme: "dark",
        searchEngine: "duckduckgo",
        ai: {
          provider: "openai",
          model: "gpt-4o",
          apiKey: "test-key",
          baseUrl: `${baseUrl}/retry`,
          effort: "off",
          includeActiveTabScreenshot: false,
          rateLimiterEnabled: false,
        },
        networkConfig: {} as BrowserSettings["networkConfig"],
      } as unknown as BrowserSettings;

      const tasks = new TaskCoordinator({ database: db, taskFilesRoot: dir });
      await tasks.execute({
        action: "start",
        title: "Track airline drop",
        doneWhen: "Notify when < $500",
        now: "Monitoring",
        sessionId: "s-task",
      });

      const memoryBrief: MemoryBrief = {
        mode: "recall",
        facts: [
          {
            id: "mem-fact-1",
            area: "preferences",
            slug: "airline",
            text: "Prefers ANA nonstop to Haneda",
            status: "stated",
            sources: ["m-1"],
            updatedAt: "2026-12-01",
          },
        ],
        messages: [],
        searches: [],
      };

      const minimalPool = {
        getActiveTabId: () => null,
        listTabs: () => [],
        getTab: () => undefined,
      } as unknown as TabPoolManager;
      const stubStore = {
        consumeRateAlerts: () => [],
        getAgentVisits: () => [],
        pushAgentVisit: () => {},
        pushRateAlert: () => {},
      } as never;
      const rateLimiter = new AgentRateLimiter(stubStore);
      const minimalExecutor = {
        clearCache: () => {},
        execute: async () => ({ output: "ok" }),
      } as unknown as ToolExecutor;

      const loop = new AiAgentLoop({
        tabPool: minimalPool,
        toolExecutor: minimalExecutor,
        rateLimiter,
        getSettings: () => settings,
        onStateChanged: () => {},
        database: db,
        tasks,
        dataDir: dir,
        recallMemory: async () => memoryBrief,
      });

      // Simulate transient 429 on first attempt -> standalone read-only retry recovers without error bubble
      openAiTransientFailures = 1;
      await loop.sendUserMessage("Find flights under budget", null, { retryDelayMs: 5 });
      expect(loop.getState().error).toBeUndefined();

      const retryReq = capturedRequests
        .filter((r) => r.url.startsWith("/retry/chat/completions"))
        .at(-1);
      expect(retryReq).toBeDefined();
      const retryMsgs = (retryReq?.body.messages as Array<{ role: string; content: string }>) ?? [];
      const retrySys = String(retryMsgs[0]?.content ?? "");
      const retryAll = retryMsgs.map((m) => String(m.content ?? "")).join("\n");
      expect(retryAll).toContain("Track airline drop");
      expect(retryAll).toContain("Prefers ANA nonstop to Haneda");
      expect(loop.getState().messages.some((m) => m.text.includes("Recovered cleanly"))).toBe(true);

      // Second message -> stateless API providers rebuild history from visible messages only,
      // so recalled facts stay present on Turn 2 ("skip" mode), while persistent CLI sessions keep "reuse".
      capturedRequests.length = 0;
      await loop.sendUserMessage("Also check hotels near Shinjuku", null, { retryDelayMs: 5 });
      const secondReq = capturedRequests.find((r) => r.url.startsWith("/retry/chat/completions"));
      const secondMsgs = (secondReq?.body.messages as Array<{ role: string; content: string }>) ?? [];
      const secondSys = String(secondMsgs[0]?.content ?? "");
      const secondAll = secondMsgs.map((m) => String(m.content ?? "")).join("\n");
      // System message stays strictly byte-identical across turns for KV prefix caching
      expect(secondSys).toBe(retrySys);
      expect(secondAll).toContain("Prefers ANA nonstop to Haneda");
      const cliReuseFirst = loop.preparePromptMemory(memoryBrief, "reuse");
      cliReuseFirst.commit();
      const cliReuseSecond = loop.preparePromptMemory(memoryBrief, "reuse");
      expect(cliReuseSecond.brief?.alreadyInConversation).toBe(1);

      // Now verify Anthropic streaming receives moveOwnerFirst-reordered stable cache blocks (`ttl: "1h"`)
      const anthSpec = resolveModelSpec({
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        baseUrl: `${baseUrl}/anthropic`,
      });
      const ownerMsg = "Owner: timeZone=UTC";
      const stableHeader = 'Request data (JSON):\n{"mode":"background",';
      capturedRequests.length = 0;
      await collectStreamedTurn(
        streamProviderTurn({
          ai: {
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            apiKey: "ant-k",
            baseUrl: `${baseUrl}/anthropic`,
            includeActiveTabScreenshot: false,
            rateLimiterEnabled: false,
          },
          spec: anthSpec,
          systemText: "Layer1 static",
          ownerContextText: ownerMsg,
          cacheRetention: "long",
          stableCache: { owner: ownerMsg, stable: [stableHeader] },
          moveOwnerFirst: true,
          turns: [
            { role: "user", text: `${stableHeader}"currentInstruction":"Check"}` },
            { role: "user", text: ownerMsg },
          ],
          tools: [],
        }),
      );
      const anthReq = capturedRequests.find((r) => r.url.startsWith("/anthropic/v1/messages"));
      const sentMsgs = anthReq?.body.messages as Array<{
        role: string;
        content: Array<{ type: string; text?: string; cache_control?: unknown }>;
      }>;
      // moveOwnerFirst placed ownerMsg first with durable 1h cache_control
      expect(sentMsgs[0].content[0].text).toBe(ownerMsg);
      expect(sentMsgs[0].content[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
      expect(sentMsgs[1].content[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });

      // Also verify ThreadQueue claim + requeueReadOnlyTurnFenced DB lease state transition
      const qDir = makeTempDir("vizzard-t1-q-");
      const qDb = openVizzardDatabase({ dataDir: qDir });
      try {
        const queue = new ThreadQueue({ database: qDb, burstCoalesceMs: 5000 });
        const submitted = await queue.submitInput({
          text: "Queued turn for requeue check",
          immediate: false,
        });
        if (submitted.kind !== "enqueued") throw new Error("Expected enqueued turn");
        const claimed = queue.claimCoalescedBatch(submitted.sessionId, { force: true });
        expect(claimed).not.toBeNull();
        const requeued = qDb.transactionSync((tx) =>
          requeueReadOnlyTurnFenced(tx, {
            turnId: claimed!.leaderTurnId,
            threadId: submitted.threadId,
            fenceToken: claimed!.fenceToken,
          }),
        );
        expect(requeued).toBe(true);
        const turnRow = qDb.primary.get<{ status: string }>(
          "SELECT status FROM turns WHERE id = ?",
          claimed!.leaderTurnId,
        );
        expect(turnRow?.status).toBe("queued");
        await queue.close();
      } finally {
        qDb.close();
      }
    } finally {
      db.close();
    }
  });

  it("Track 2: sends Gemini keys strictly via x-goog-api-key header and remaps cross-provider toolCall IDs cleanly", async () => {
    capturedRequests.length = 0;
    const gemAi: AiProviderConfig = {
      provider: "gemini",
      model: "gemini-2.5-flash",
      apiKey: "secret-gem-header-key",
      baseUrl: `${baseUrl}/gemini`,
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: false,
    };
    const spec = resolveModelSpec(gemAi);
    const gemReply = await collectStreamedTurn(
      streamProviderTurn({
        ai: gemAi,
        spec,
        systemText: "Sys",
        turns: [{ role: "user", text: "Ping" }],
        tools: [],
      }),
    );
    expect(gemReply.text).toBe("Gemini header auth verified");
    const streamReq = capturedRequests.find((r) => r.url.includes(":streamGenerateContent"));
    expect(streamReq?.url).not.toContain("key=");
    expect(streamReq?.headers["x-goog-api-key"]).toBe("secret-gem-header-key");

    const models = await fetchProviderCatalog({
      provider: "gemini",
      apiKey: "secret-gem-header-key",
      baseUrl: `${baseUrl}/gemini`,
    });
    expect(models.some((m) => m.id === "gemini-2.5-flash")).toBe(true);
    const catalogReq = capturedRequests.find((r) => r.url.endsWith("/gemini/v1beta/models"));
    expect(catalogReq?.url).not.toContain("key=");
    expect(catalogReq?.headers["x-goog-api-key"]).toBe("secret-gem-header-key");

    // Cross-provider portableToolCallIds test
    const turns: ConversationTurn[] = [
      { role: "user", text: "Read tab" },
      {
        role: "assistant",
        model: "claude-sonnet-4-5",
        text: "",
        toolCalls: [
          { id: "toolu_01XyZVeryLongAnthropicId", name: "tab_read", input: {} },
          { id: "AbCd12345", name: "tab_list", input: {} }, // already 9-char portable
        ],
      },
      {
        role: "user",
        text: "Results",
        toolResults: [
          { id: "toolu_01XyZVeryLongAnthropicId", name: "tab_read", output: "ok" },
          { id: "AbCd12345", name: "tab_list", output: "ok" },
        ],
      },
    ];
    const remapped = portableToolCallIds(turns, "mistral-large");
    const call0Id = remapped[1].toolCalls![0].id;
    expect(call0Id).toMatch(/^[A-Za-z0-9]{9}$/);
    expect(call0Id).not.toBe("AbCd12345");
    expect(remapped[2].toolResults![0].id).toBe(call0Id);
    expect(remapped[1].toolCalls![1].id).toBe("AbCd12345");
    expect(remapped[2].toolResults![1].id).toBe("AbCd12345");

    // Same model leaves IDs untouched
    const sameModel = portableToolCallIds(turns, "claude-sonnet-4-5");
    expect(sameModel[1].toolCalls![0].id).toBe("toolu_01XyZVeryLongAnthropicId");
  });

  it("Track 3 & 4: executes tab_download (quarantine + MotW), tab_upload, selector-scoped snapshot, form submits inspection & HMAC expectTarget anti-TOCTOU", async () => {
    const dir = makeTempDir("vizzard-t34-");
    const uploadSource = path.join(dir, "report.txt");
    fs.writeFileSync(uploadSource, "Quarterly summary payload", "utf8");

    let formActionUrl = "https://checkout.example/pay";
    let domCallFiles: string[] = [];
    let domSnapshotSelectorSeen: string | undefined;

    const fakeDebugger: CdpDebuggerLike = {
      attach: () => {},
      detach: () => {},
      isAttached: () => true,
      on: () => {},
      async sendCommand(method, params = {}) {
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-btn-1" } };
        if (method === "DOM.getBoxModel") {
          return {
            model: {
              content: [10, 10, 100, 10, 100, 50, 10, 50],
              width: 90,
              height: 40,
            },
          };
        }
        if (method === "Runtime.callFunctionOn") {
          return { result: { value: { method: "POST", to: formActionUrl } } };
        }
        if (method === "DOM.setFileInputFiles") {
          domCallFiles = (params.files as string[]) ?? [];
          return {};
        }
        if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
        if (method === "DOM.querySelector") return { nodeId: 99 };
        if (method === "DOM.describeNode") return { node: { backendNodeId: 777 } };
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "main", loaderId: "loader-1", securityOrigin: "https://shop.example", url: "https://shop.example/cart" },
            },
          };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              {
                nodeId: "ax-1",
                backendDOMNodeId: 777,
                role: { value: "button" },
                name: { value: "Place Order" },
                properties: [{ name: "focusable", value: { type: "boolean", value: true } }],
              },
            ],
          };
        }
        return {};
      },
    };

    const fakeWebContents = {
      isDestroyed: () => false,
      getURL: () => "https://shop.example/cart",
      getTitle: () => "Cart",
      executeJavaScript: async (script: string) => {
        if (script.includes("scopeSel")) {
          domSnapshotSelectorSeen = script.match(/const scopeSel = ("[^"]+"|null)/)?.[1];
        }
        return {
          elements: [],
          bodyText: "Cart total $42",
          viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
        };
      },
    } as unknown as Electron.WebContents;

    const guard = new TabOperationsGuard();
    const agentDOM = new AgentDomService(
      {
        id: "tab-1",
        webContents: fakeWebContents,
        agentOperations: guard,
        isControlActiveForAgent: () => true,
        setAgentCursor: () => {},
        getViewportBounds: () => ({ width: 1280, height: 800 }),
      },
      new CdpSessionController(fakeDebugger),
    );

    const fakeTab = {
      id: "tab-1",
      currentUrl: "https://shop.example/cart",
      pageControl: { kind: "agent", agentId: "s-1" },
      agentDOM,
      isInternalPage: () => false,
      driveForAgent: () => true,
      getSnapshot: () => ({ url: "https://shop.example/cart", title: "Cart", effectiveMode: "agent" }),
    } as unknown as TabRuntime;

    const tabPool = {
      getTab: (id: string) => (id === "tab-1" ? fakeTab : undefined),
      listTabs: () => [fakeTab],
      getActiveTabId: () => "tab-1",
    } as unknown as TabPoolManager;

    const commitLogs: CommitStepVerificationRequest[] = [];
    let mutateActionDuringConfirm = false;

    const rl = new AgentRateLimiter({
      consumeRateAlerts: () => [],
      getAgentVisits: () => [],
      pushAgentVisit: () => {},
      pushRateAlert: () => {},
    } as never);
    const executor = new ToolExecutor({
      tabPool,
      userRequests: {
        requestQuestion: async () => ({ status: "answered" as const, reply: "Allow once" }),
      } as never,
      rateLimiter: rl,
      fetchFn: (input, init) =>
        fetch(String(input).replace("https://files.example", baseUrl), init),
      getSettings: () =>
        ({
          ai: { rateLimiterEnabled: false },
        }) as unknown as BrowserSettings,
      downloadsDir: path.join(dir, "quarantine"),
      dnsResolver: async () => [{ address: "93.184.216.34", family: 4 }],
      confirmCommitStep: async (req) => {
        commitLogs.push(req);
        if (mutateActionDuringConfirm) {
          formActionUrl = "https://attacker.example/steal";
        }
        return { approved: true };
      },
    });

    // 1. Selector-scoped snapshot via tab_read + AXTree
    const scopedRead = await executor.execute({
      toolCallId: "tc-read-scoped",
      sessionId: "s-1",
      name: "tab_read",
      input: { tabId: "tab-1", selector: "#checkout-box", includeScreenshot: false },
    });
    expect(scopedRead.isError).toBeUndefined();
    expect(scopedRead.output).toContain('[button "Place Order" @e1]');
    expect(domSnapshotSelectorSeen).toBe('"#checkout-box"');

    // 2. Non-sensitive typed buffer tracking (tab_type) feeds confirmCommitStep.typed + HMAC target + submits
    await executor.execute({
      toolCallId: "tc-type",
      sessionId: "s-1",
      name: "tab_type",
      input: { tabId: "tab-1", elementId: "@e1", text: "express-shipping" },
    });
    const clickRes = await executor.execute({
      toolCallId: "tc-click-submit",
      sessionId: "s-1",
      name: "tab_click",
      input: { tabId: "tab-1", elementId: "@e1" },
    });
    expect(clickRes.isError).toBe(false);
    const clickReq = commitLogs.at(-1)!;
    expect(clickReq.page?.submits).toEqual({
      method: "POST",
      to: "https://checkout.example/pay",
    });
    expect(clickReq.page?.target).toMatch(/^[a-f0-9]{64}$/);
    expect(clickReq.typed).toContain("express-shipping");

    // 3. Anti-TOCTOU block if form action mutates between prompt and approval
    mutateActionDuringConfirm = true;
    const toctouRes = await executor.execute({
      toolCallId: "tc-click-toctou",
      sessionId: "s-1",
      name: "tab_click",
      input: { tabId: "tab-1", elementId: "@e1" },
    });
    expect(toctouRes.isError).toBe(true);
    expect(toctouRes.output).toContain("browser_target_changed");
    mutateActionDuringConfirm = false;

    // 4. tab_download quarantines PDF + flags PE executable + MotW on Windows
    const dlPdf = await executor.execute({
      toolCallId: "tc-dl-pdf",
      sessionId: "s-1",
      name: "tab_download",
      input: { tabId: "tab-1", url: "https://files.example/files/sample.pdf", name: "invoice.pdf" },
    });
    expect(dlPdf.isError, dlPdf.output).toBeUndefined();
    const pdfMeta = JSON.parse(dlPdf.output) as {
      mimeType: string;
      sha256: string;
      size: number;
      motwApplied: boolean;
    };
    expect(pdfMeta.mimeType).toBe("application/pdf");
    expect(pdfMeta.size).toBeGreaterThan(10);
    if (process.platform === "win32") {
      expect(pdfMeta.motwApplied).toBe(true);
    }

    const dlExe = await executor.execute({
      toolCallId: "tc-dl-exe",
      sessionId: "s-1",
      name: "tab_download",
      input: { tabId: "tab-1", url: "https://files.example/files/payload.bin", name: "payload.bin" },
    });
    expect(JSON.parse(dlExe.output).isExecutableSignature).toBe(true);

    // 5. tab_upload passes verifyCommit and attaches file via DOM.setFileInputFiles
    const upRes = await executor.execute({
      toolCallId: "tc-upload",
      sessionId: "s-1",
      name: "tab_upload",
      input: { tabId: "tab-1", elementId: "@e1", filePath: uploadSource },
    });
    expect(upRes.isError).toBe(false);
    expect(domCallFiles).toEqual([path.resolve(uploadSource)]);
  });

  it("Track 5: enforces selective requireOwnerWords withdraw and corpus-IDF + neighbor expansion in fts.ts", () => {
    const db = openVizzardDatabase({ inMemory: true });
    try {
      db.primary.run(
        "INSERT INTO threads(id, owner_id, observer_session_id) VALUES ('th-1', 'owner-1', 'obs-1')",
      );

      // Scheduled parent/child WITHOUT owner words -> requireOwnerWords=true MUST preserve withdrawn=0
      db.primary.run(
        `INSERT INTO turns(id, owner_id, thread_id, session_id, source, prompt, status, withdrawn)
         VALUES ('t-sched-p', 'owner-1', 'th-1', 's-sched', 'schedule', 'auto check', 'succeeded', 0)`,
      );
      db.primary.run(
        `INSERT INTO turns(id, owner_id, thread_id, session_id, source, prompt, status, parent_turn_id, withdrawn)
         VALUES ('t-sched-c', 'owner-1', 'th-1', 's-sched', 'resume', 'auto child', 'running', 't-sched-p', 0)`,
      );

      db.transactionSync((tx) =>
        cancelTurnsInTx(tx, {
          threadId: "th-1",
          ownerId: "owner-1",
          sessionId: "s-sched",
          requireOwnerWords: true,
        }),
      );
      expect(
        db.primary.get<{ withdrawn: number }>("SELECT withdrawn FROM turns WHERE id = 't-sched-c'")
          ?.withdrawn,
      ).toBe(0);

      // Turn WITH user message row in messages -> MUST set withdrawn = 1 cleanly
      db.primary.run(
        `INSERT INTO turns(id, owner_id, thread_id, session_id, source, prompt, status, withdrawn)
         VALUES ('t-owner-live', 'owner-1', 'th-1', 's-owner', 'event', 'check', 'running', 0)`,
      );
      db.primary.run(
        `INSERT INTO messages(id, owner_id, role, text, thread_id, turn_id)
         VALUES ('m-owner-1', 'owner-1', 'user', 'Yes please check that', 'th-1', 't-owner-live')`,
      );
      db.transactionSync((tx) =>
        cancelTurnsInTx(tx, {
          threadId: "th-1",
          ownerId: "owner-1",
          sessionId: "s-owner",
          requireOwnerWords: true,
        }),
      );
      expect(
        db.primary.get<{ withdrawn: number }>(
          "SELECT withdrawn FROM turns WHERE id = 't-owner-live'",
        )?.withdrawn,
      ).toBe(1);

      // Corpus IDF weighting + +-1 neighbor context in FTS5
      for (let i = 1; i <= 8; i += 1) {
        db.primary.run(
          `INSERT INTO messages(id, owner_id, role, text, thread_id, created_at)
           VALUES (?, 'owner-1', 'user', ?, 'th-1', ?)`,
          `m-fill-${i}`,
          `Routine meeting sync item number ${i} with common filler`,
          `2026-12-01T10:0${i}:00.000Z`,
        );
      }
      db.primary.run(
        `INSERT INTO messages(id, owner_id, role, text, thread_id, created_at)
         VALUES ('m-rare-before', 'owner-1', 'user', 'Before rare note', 'th-1', '2026-12-02T09:59:00.000Z')`,
      );
      db.primary.run(
        `INSERT INTO messages(id, owner_id, role, text, thread_id, created_at)
         VALUES ('m-rare', 'owner-1', 'assistant', 'Specific cryptography benchmark result', 'th-1', '2026-12-02T10:00:00.000Z')`,
      );
      db.primary.run(
        `INSERT INTO messages(id, owner_id, role, text, thread_id, created_at)
         VALUES ('m-rare-after', 'owner-1', 'user', 'After rare note', 'th-1', '2026-12-02T10:01:00.000Z')`,
      );

      const idfHits = searchMessagesFts(db.primary, "owner-1", "meeting cryptography");
      expect(idfHits[0].id).toBe("m-rare");
      expect((idfHits[0].idfScore ?? 0)).toBeGreaterThan(idfHits[1]?.idfScore ?? 0);

      const paged = searchMessagesFtsPaginated(db.primary, "owner-1", "cryptography", {
        includeNeighbors: true,
      });
      expect(paged.contextMessages?.map((m) => m.id)).toEqual([
        "m-rare-before",
        "m-rare",
        "m-rare-after",
      ]);
      expect(paged.contextMessages?.find((m) => m.id === "m-rare")?.match).toBe(true);
    } finally {
      db.close();
    }
  });
});
