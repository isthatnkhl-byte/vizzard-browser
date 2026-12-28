import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiAgentLoop } from "../electron/main/agent/aiLoop";
import { runBrowserScript } from "../electron/main/agent/browserRun";
import {
  DownloadQuarantine,
  MAX_BROWSER_DOWNLOAD_BYTES,
  waitForElectronDownloadItem,
} from "../electron/main/agent/browserWatch";
import { validateWakeCheck } from "../electron/main/agent/tasks";
import {
  AGENT_TOOL_DEFINITIONS,
  ToolExecutor,
} from "../electron/main/agent/toolExecutor";
import { UserRequestsManager } from "../electron/main/agent/userRequests";
import { redactSensitiveUrlParams } from "../electron/main/browser/urlUtils";
import { safeRemoteFetch } from "../electron/main/mcp/safeRemoteFetch";
import { isLiteralPrivateOrLocalUrl } from "../electron/main/network/ssrfGuard";
import { createKeepOutStore } from "../electron/main/security/keepOutStore";
import { openVizzardDatabase } from "../electron/main/storage/database";
import { LATEST_SCHEMA_VERSION } from "../electron/main/storage/migrations";
import { ensureSqliteThread } from "../electron/main/storage/traces";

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

describe("Tier 1 Audit Fixes", () => {
  it("drops threads_active_owner in migration v9 and keeps multiple desktop threads active", () => {
    const dataDir = makeTempDir("vz-t1-threads-");
    const db = openVizzardDatabase({ dataDir });
    try {
      expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(9);
      const idx = db.primary.get<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'threads_active_owner'",
      );
      expect(idx).toBeUndefined();

      ensureSqliteThread(db, "owner-local", "chat-a", "2027-01-01T00:00:00.000Z");
      ensureSqliteThread(db, "owner-local", "chat-b", "2027-01-01T00:01:00.000Z");
      const rows = db.primary.all<{ id: string; archived_at: string | null }>(
        "SELECT id, archived_at FROM threads WHERE id IN ('chat-a', 'chat-b') ORDER BY id ASC",
      );
      expect(rows).toEqual([
        { id: "chat-a", archived_at: null },
        { id: "chat-b", archived_at: null },
      ]);
    } finally {
      db.close();
    }
  });

  it("persists user turns with source='user', prompt, and message_id while isolating task turns", () => {
    const dataDir = makeTempDir("vz-t1-loop-");
    const db = openVizzardDatabase({ dataDir });
    try {
      const loop = new AiAgentLoop({
        tabPool: { getActiveTab: () => null, listTabs: () => [] } as never,
        toolExecutor: { execute: async () => ({ output: "ok" }) } as never,
        rateLimiter: {} as never,
        getSettings: () => ({ ai: {} }) as never,
        onStateChanged: () => {},
        database: db,
        dataDir,
      });

      const persist = (
        loop as unknown as {
          persistSqlMessage: (entry: {
            id: string;
            role: "user" | "assistant" | "system";
            text: string;
            turnId?: string;
            threadId?: string;
            source?: "user" | "chat" | "task";
            createdAt?: number;
          }) => void;
        }
      ).persistSqlMessage.bind(loop);

      persist({
        id: "msg-user-1",
        role: "user",
        text: "Please check my open PRs before deploying",
        turnId: "turn-user-1",
        createdAt: Date.now(),
      });
      persist({
        id: "msg-task-1",
        role: "user",
        text: "Background wake condition fired",
        turnId: "turn-task-1",
        threadId: "task-thread-1",
        source: "task",
        createdAt: Date.now(),
      });

      const userTurn = db.primary.get<{
        source: string;
        prompt: string;
        message_id: string | null;
      }>("SELECT source, prompt, message_id FROM turns WHERE id = 'turn-user-1'");
      expect(userTurn).toEqual({
        source: "user",
        prompt: "Please check my open PRs before deploying",
        message_id: "msg-user-1",
      });

      const taskTurn = db.primary.get<{
        thread_id: string;
        source: string;
      }>("SELECT thread_id, source FROM turns WHERE id = 'turn-task-1'");
      expect(taskTurn).toEqual({
        thread_id: "task-thread-1",
        source: "task",
      });
    } finally {
      db.close();
    }
  });

  it("fails closed on sign-in return when any subframe scrub throws or returns false", async () => {
    const mockWc = {
      isDestroyed: () => false,
      navigationHistory: { clear: vi.fn() },
      getURL: () => "https://accounts.example.com/login",
      mainFrame: {
        framesInSubtree: [
          { executeJavaScript: vi.fn(async () => true) },
          { executeJavaScript: vi.fn(async () => { throw new Error("frame detached"); }) },
        ],
      },
    };
    const mockTab = {
      id: "tab-signin-fail",
      currentUrl: "https://accounts.example.com/login",
      pageControl: { kind: "agent" },
      beginPrivateSignIn: () => true,
      takeOverPrivateSignIn: () => true,
      resumeDriveAfterUserTakeover: async (_id: string, sanitize?: () => Promise<boolean>) =>
        sanitize ? sanitize() : true,
      endPrivateSignIn: () => {},
      agentDOM: {
        isPrivateDocumentLocked: () => false,
        captureScreenshotWithHiddenFallback: async () => null,
        clearTypedLogin: () => {},
      },
      view: { webContents: mockWc },
    };
    let latestRequests: Array<{ id: string; stage: { kind: string; returnBlocked?: boolean } }> = [];
    const manager = new UserRequestsManager(
      { clearOrigin: vi.fn() } as never,
      (reqs) => {
        latestRequests = reqs;
      },
    );
    const ac = new AbortController();
    const pending = manager.requestPage({
      tab: mockTab as never,
      sessionId: "s-scrub",
      purpose: "sign-in",
      reason: "Sign in required",
      signal: ac.signal,
    });
    await new Promise((r) => setImmediate(r));
    expect(latestRequests.length).toBe(1);
    const reqId = latestRequests[0]!.id;
    const ret = await manager.answer(reqId, { action: "return" });
    expect(ret).toBe(false);
    expect(latestRequests[0]!.stage.returnBlocked).toBe(true);
    // Cancel via abort after mock sanitize throws (or replace subframe mock to allow clean teardown)
    mockWc.mainFrame.framesInSubtree[1].executeJavaScript = vi.fn(async () => true);
    await manager.answer(reqId, { action: "cancel" });
    ac.abort();
    await pending;
  });

  it("blocks trailing-dot loopback/local/internal hosts in ssrfGuard and wakeCheck", () => {
    for (const bad of [
      "http://localhost./api",
      "https://printer.local./status",
      "https://metadata.google.internal./computeMetadata/v1/",
      "https://db.internal./query",
    ]) {
      expect(isLiteralPrivateOrLocalUrl(bad), bad).toBe(true);
    }
    expect(() =>
      validateWakeCheck({ kind: "url_change", target: "https://localhost./health" }),
    ).toThrow(/public host/i);
    expect(() =>
      validateWakeCheck({ kind: "url_change", target: "https://service.internal./v1" }),
    ).toThrow(/public host/i);
  });

  it("aligns task tool schema with waitingFor/wakeCheck contracts", () => {
    const taskTool = AGENT_TOOL_DEFINITIONS.find((t) => t.name === "task");
    expect(taskTool).toBeDefined();
    const props = (taskTool!.parameters as { properties: Record<string, unknown> }).properties;
    const waitingFor = props.waitingFor as {
      type: string;
      items: { required?: string[]; properties: Record<string, unknown> };
    };
    expect(waitingFor.type).toBe("array");
    expect(waitingFor.items.required).toEqual(["who", "via"]);

    const wakeCheck = props.wakeCheck as {
      type: string;
      required?: string[];
      properties: { kind: { enum?: string[] } };
    };
    expect(wakeCheck.type).toBe("object");
    expect(wakeCheck.required).toEqual(["kind", "target"]);
    expect(wakeCheck.properties.kind.enum).toEqual(["url_change", "file_exists"]);
  });

  it("honors redirect: 'manual' in safeRemoteFetch without auto-following", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/hop") {
        res.writeHead(302, { Location: "/final" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("reached-final");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const hopUrl = `http://127.0.0.1:${addr.port}/hop`;
    try {
      const manual = await safeRemoteFetch(hopUrl, { redirect: "manual" });
      expect(manual.status).toBe(302);
      expect(manual.headers.get("location")).toBe("/final");

      const followed = await safeRemoteFetch(hopUrl);
      expect(followed.status).toBe(200);
      expect(await followed.text()).toBe("reached-final");
    } finally {
      server.close();
    }
  });

  it("anchors urlUtils param/hash redaction and redacts unparseable secret strings", () => {
    const benign =
      "https://docs.example.com/guide?author=alice&country_code=IN&hotkey=ctrl-k&accessLevel=read#section-code-examples";
    expect(redactSensitiveUrlParams(benign)).toBe(benign);

    const sensitive =
      "https://user:pass@app.example.com/cb?access_token=tok99&code=c99&page=2#id_token=id99";
    const redacted = redactSensitiveUrlParams(sensitive);
    expect(redacted).toBe("https://app.example.com/cb?page=2");

    const broken = "not a url sk-proj-1234567890abcdefghijklmnop";
    const redactedBroken = redactSensitiveUrlParams(broken);
    expect(redactedBroken).not.toContain("1234567890abcdefghijklmnop");
  });

  it("redacts sourceUrl, enforces assertAllowedUrl, and aborts oversized streams in waitForElectronDownloadItem", async () => {
    const dataDir = makeTempDir("vz-t1-dl-");
    const quarantine = new DownloadQuarantine(path.join(dataDir, "downloads"));
    const srcFile = path.join(dataDir, "report.txt");
    fs.writeFileSync(srcFile, "hello download");

    const okItem = Object.assign(new EventEmitter(), {
      getFilename: () => "report.txt",
      getSavePath: () => srcFile,
      getTotalBytes: () => 14,
      getReceivedBytes: () => 14,
      getURL: () => "https://cdn.example.com/report.txt?access_token=secret123&v=1",
      getMimeType: () => "text/plain",
      cancel: vi.fn(),
    });
    const okPromise = waitForElectronDownloadItem(okItem, quarantine, undefined, 5000, undefined, {
      redactUrl: redactSensitiveUrlParams,
      assertAllowedUrl: () => {},
    });
    setImmediate(() => okItem.emit("done", {}, "completed"));
    const adopted = await okPromise;
    expect(adopted.sourceUrl).toBe("https://cdn.example.com/report.txt?v=1");

    const blockedItem = Object.assign(new EventEmitter(), {
      getURL: () => "https://secret.corp.local./dump.zip",
      cancel: vi.fn(),
    });
    await expect(
      waitForElectronDownloadItem(blockedItem, quarantine, undefined, 5000, undefined, {
        assertAllowedUrl: (u) => {
          if (isLiteralPrivateOrLocalUrl(u)) throw new Error("blocked_private");
        },
      }),
    ).rejects.toThrow("blocked_private");
    expect(blockedItem.cancel).toHaveBeenCalledTimes(1);

    const streamItem = Object.assign(new EventEmitter(), {
      getURL: () => "https://cdn.example.com/huge.bin",
      getTotalBytes: () => 0,
      getReceivedBytes: () => MAX_BROWSER_DOWNLOAD_BYTES + 1,
      cancel: vi.fn(),
    });
    const streamPromise = waitForElectronDownloadItem(streamItem, quarantine, undefined, 5000);
    setImmediate(() => streamItem.emit("updated"));
    await expect(streamPromise).rejects.toThrow(/50 MiB/i);
    expect(streamItem.cancel).toHaveBeenCalledTimes(1);
  });

  it("does not double-format tab_run output when the final action is already a snapshot", async () => {
    const formatSpy = vi.fn((page: { url: string; text: string }) => `URL: ${page.url}\n${page.text}`);
    const out = await runBrowserScript(
      "await page.snapshot();",
      {
        signal: new AbortController().signal,
        isSealed: () => false,
        format: formatSpy,
        screenshot: async () => undefined,
        act: async () => ({
          page: { url: "https://example.com/", text: "URL: https://example.com/\n[button 'OK' @e1]" },
        }),
      },
    );
    expect(formatSpy).toHaveBeenCalledTimes(0);
    expect(typeof out).toBe("string");
    expect(((out as string).match(/URL: https:\/\/example\.com\//g) ?? []).length).toBe(1);
  });

  it("keeps pageDiffer baseline intact across filtered tab_read and blocks local Keep-Out tab_upload", async () => {
    const dataDir = makeTempDir("vz-t1-exec-");
    const db = openVizzardDatabase({ dataDir });
    const protectedDir = path.join(dataDir, "private-keys");
    fs.mkdirSync(protectedDir, { recursive: true });
    const secretFile = path.join(protectedDir, "id.txt");
    fs.writeFileSync(secretFile, "not for upload");

    const keepOutStore = createKeepOutStore({ database: db });
    keepOutStore.addScopeHint("local", "private-keys", "Never upload keys");

    try {
      const mockTab = {
        id: "tab-1",
        workspaceId: "ws-A",
        currentUrl: "https://app.example.com/list",
        pageControl: { kind: "agent" as const, agentId: "s-1" },
        driveForAgent: () => true,
        getSnapshot: () => ({
          id: "tab-1",
          workspaceId: "ws-A",
          url: "https://app.example.com/list",
          errorInfo: null,
        }),
        isInternalPage: () => false,
        view: { webContents: { isDestroyed: () => false } },
        agentDOM: {
          getDiffResetGeneration: () => 0,
          readPage: async (_shot: unknown, _sig: unknown, opts?: { filter?: string }) => {
            if (opts?.filter) {
              return {
                url: "https://app.example.com/list",
                title: "List",
                loaderId: "l-1",
                summaryLines: ["@e1 [button 'Save']"],
                formattedSnapshot: "@e1 [button 'Save']",
                elements: [{ ref: "@e1", role: "button", name: "Save" }],
                textSnippet: "Save",
                viewport: { width: 1280, height: 720 },
              };
            }
            return {
              url: "https://app.example.com/list",
              title: "List",
              loaderId: "l-1",
              summaryLines: ["@e1 [button 'Save']", "@e2 [link 'Docs']", "@e3 [button 'Cancel']"],
              elements: [
                { ref: "@e1", role: "button", name: "Save" },
                { ref: "@e2", role: "link", name: "Docs" },
                { ref: "@e3", role: "button", name: "Cancel" },
              ],
              textSnippet: "Save Docs Cancel",
              viewport: { width: 1280, height: 720 },
            };
          },
          getRef: () => ({ ref: "@e4", role: "textbox", name: "File" }),
          captureScreenshotWithHiddenFallback: async () => null,
          uploadFile: vi.fn(async () => ({ success: true, message: "Uploaded" })),
        },
      };

      const executor = new ToolExecutor({
        tabPool: {
          getTab: () => mockTab,
          listTabs: () => [mockTab],
          focusTab: () => {},
        } as never,
        userRequests: {} as never,
        rateLimiter: {
          waitForTurn: async () => ({ release: () => {} }),
          recordRateLimitSuccess: () => {},
        } as never,
        getSettings: () => ({ ai: { rateLimiterEnabled: true } }) as never,
        keepOutStore,
        downloadsDir: path.join(dataDir, "downloads"),
      });

      // Establish baseline with full tab_read
      const fullRead = await executor.execute({
        toolCallId: "tc-full",
        sessionId: "s-1",
        name: "tab_read",
        input: { tabId: "tab-1" },
      });
      expect(fullRead.isError, fullRead.output).toBeUndefined();
      expect(fullRead.output).toContain("Docs");

      // Filtered tab_read must return filtered elements WITHOUT polluting pageDiffer baseline
      const filteredRead = await executor.execute({
        toolCallId: "tc-filt",
        sessionId: "s-1",
        name: "tab_read",
        input: { tabId: "tab-1", filter: "Save" },
      });
      expect(filteredRead.isError).toBeUndefined();
      expect(filteredRead.output).toContain("Save");
      expect(filteredRead.output).not.toContain("Cancel");

      // Subsequent tab_diff on unchanged page must report unchanged (not Docs/Cancel re-added!)
      const diffRes = await executor.execute({
        toolCallId: "tc-diff",
        sessionId: "s-1",
        name: "tab_diff",
        input: { tabId: "tab-1" },
      });
      expect(diffRes.isError).toBeUndefined();
      expect(diffRes.output).toContain("page unchanged");

      // Local Keep-Out upload block
      const uploadRes = await executor.execute({
        toolCallId: "tc-up",
        sessionId: "s-1",
        name: "tab_upload",
        input: { tabId: "tab-1", elementId: "@e4", filePath: secretFile },
      });
      expect(uploadRes.isError).toBe(true);
      expect(uploadRes.output).toContain("keep_out_blocked");

      // Symlink/junction ancestor upload block (Windows junction works without admin)
      const realTargetDir = path.join(dataDir, "real-dir");
      fs.mkdirSync(realTargetDir, { recursive: true });
      const insideReal = path.join(realTargetDir, "doc.txt");
      fs.writeFileSync(insideReal, "upload body");
      const junctionDir = path.join(dataDir, "link-dir");
      let createdLink = false;
      try {
        fs.symlinkSync(realTargetDir, junctionDir, process.platform === "win32" ? "junction" : "dir");
        createdLink = true;
      } catch {
        // Skip only if OS policy disallows creating directory links
      }
      if (createdLink) {
        const linkedUpload = await executor.execute({
          toolCallId: "tc-up-link",
          sessionId: "s-1",
          name: "tab_upload",
          input: { tabId: "tab-1", elementId: "@e4", filePath: path.join(junctionDir, "doc.txt") },
        });
        expect(linkedUpload.isError).toBe(true);
        expect(linkedUpload.output).toContain("symlink_blocked");
      }
    } finally {
      db.close();
    }
  });

  it("blocks http:// sign-in challenge from falling through to requestCaptcha", async () => {
    const requestCaptcha = vi.fn(async () => "confirmed" as const);
    const requestPage = vi.fn(async () => ({ status: "returned" as const }));
    const executor = new ToolExecutor({
      tabPool: {} as never,
      userRequests: { requestCaptcha, requestPage } as never,
      rateLimiter: {} as never,
      getSettings: () => ({ ai: {} }) as never,
    });
    const tab = {
      id: "tab-http",
      currentUrl: "http://legacy.example.com/login",
      pageControl: { kind: "agent" },
      getLastHttpStatus: () => 401,
      view: {
        webContents: {
          isDestroyed: () => false,
          getURL: () => "http://legacy.example.com/login",
          getTitle: () => "Sign in",
          executeJavaScript: async () => ({
            url: "http://legacy.example.com/login",
            title: "Sign in",
            frameUrls: [],
            bodyText: "Sign in with your password to continue",
            hasPasswordInput: true,
            hasOtpInput: false,
            hasTurnstileDom: false,
            hasRecaptchaDom: false,
            hasHcaptchaDom: false,
            hasBotBlockDom: false,
          }),
        },
      },
      agentDOM: {
        resetDiffState: () => {},
      },
    };
    const evalHook = (
      executor as unknown as {
        evaluateChallengeHook: (
          t: unknown,
          sessionId: string,
        ) => Promise<{ paused: boolean; resolvedByHuman: boolean; notice?: string }>;
      }
    ).evaluateChallengeHook.bind(executor);
    // Repeated non-blocking sign-in wall hits challenge retry limit and triggers sign-in pause path
    let res = await evalHook(tab, "s-http");
    for (let i = 0; i < 4 && !res.paused; i++) {
      res = await evalHook(tab, "s-http");
    }
    expect(requestPage).not.toHaveBeenCalled();
    expect(requestCaptcha).not.toHaveBeenCalled();
    expect(res.paused).toBe(true);
    expect(res.resolvedByHuman).toBe(false);
    expect(res.notice).toMatch(/HTTPS/i);
  });
});
