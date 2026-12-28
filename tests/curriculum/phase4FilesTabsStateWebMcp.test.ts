import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DownloadQuarantine,
  MAX_BROWSER_DOWNLOAD_BYTES,
  readMarkOfTheWeb,
} from "../../electron/main/agent/browserWatch";
import { createContextOutput } from "../../electron/main/agent/contextOutput";
import { AgentRateLimiter } from "../../electron/main/agent/rateLimiter";
import { ToolExecutor } from "../../electron/main/agent/toolExecutor";
import { UserRequestsManager } from "../../electron/main/agent/userRequests";
import { BrowserControlMcpServer } from "../../electron/main/mcp/browserControlServer";
import { formatWebMcpPromptSummary, type WebMcpToolDescriptor } from "../../electron/main/browser/webMcp";
import type { TabPoolManager, TabRuntime } from "../../electron/main/browser/tabManager";
import type { BrowserSettings } from "../../shared/types";
import { estimateTokens } from "./fixtures/telemetry";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeSettings(): BrowserSettings {
  return {
    searchEngine: "google",
    homeUrl: "vizzard://home",
    theme: "dark",
    adblockEnabled: true,
    httpsOnlyMode: false,
    privacyMode: "standard",
    restoreSessionOnStartup: false,
    downloadsDir: "",
    activeWorkspaceId: "ws-A",
    ai: {
      provider: "gemini",
      apiKey: "test-key",
      model: "gemini-2.5-flash",
      effort: "medium",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: false,
      permissionMode: "autopilot",
    },
  } as unknown as BrowserSettings;
}

function makeRateLimiter(): AgentRateLimiter {
  return new AgentRateLimiter({
    consumeRateAlerts: () => [],
    getAgentVisits: () => [],
    pushAgentVisit: () => {},
    recordAgentVisit: () => {},
  } as never);
}

describe("Curriculum Phase 4 (T16-T20): Files, Tabs, MCP Caps, Spill & WebMCP", () => {
  it("T16: validates single/multi uploads and enforces file_not_found:, symlink_blocked:, and file_too_large:", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vz-t16-"));
    tempDirs.push(dir);
    const f1 = path.join(dir, "resume.txt");
    const f2 = path.join(dir, "cover.txt");
    fs.writeFileSync(f1, "resume content");
    fs.writeFileSync(f2, "cover content");
    const huge = path.join(dir, "huge.bin");
    const fd = fs.openSync(huge, "w");
    fs.ftruncateSync(fd, MAX_BROWSER_DOWNLOAD_BYTES + 1024);
    fs.closeSync(fd);

    const linkPath = path.join(dir, "link.txt");
    let createdLink = false;
    try {
      fs.symlinkSync(f1, linkPath);
      createdLink = true;
    } catch {
      // Unprivileged Windows environments without Developer Mode may disallow file symlinks
    }

    const uploadedCalls: string[][] = [];
    const mockTab = {
      id: "tab-up",
      workspaceId: "ws-A",
      currentUrl: "https://example.com/upload",
      isInternalPage: () => false,
      pageControl: { kind: "agent" as const, agentId: "sess-p4" },
      driveForAgent: () => true,
      getSnapshot: () => ({ id: "tab-up", workspaceId: "ws-A", url: "https://example.com/upload", errorInfo: null }),
      agentDOM: {
        getRef: (ref: string) => ({ ref, version: 1, role: "button", name: "Upload", frameId: "main", loaderId: "" }),
        uploadFile: vi.fn(async (_t: string, paths: string[]) => {
          uploadedCalls.push(paths);
          return { success: true, message: `Uploaded ${paths.length} file(s)` };
        }),
      },
      view: { webContents: { isDestroyed: () => false } },
    };
    const rateLimiter = makeRateLimiter();
    const executor = new ToolExecutor({
      tabPool: { getTab: () => mockTab, listTabs: () => [mockTab], getActiveTabId: () => mockTab.id } as unknown as TabPoolManager,
      userRequests: new UserRequestsManager(rateLimiter, () => {}),
      rateLimiter,
      getSettings: makeSettings,
    });

    const okMulti = await executor.execute({
      toolCallId: "u1",
      sessionId: "sess-p4",
      name: "tab_upload",
      input: { tabId: "tab-up", selector: "input[type=file]", filePaths: [f1, f2] },
    });
    expect(okMulti.isError, okMulti.output).toBeFalsy();
    expect(uploadedCalls[0]).toEqual([path.resolve(f1), path.resolve(f2)]);

    const missing = await executor.execute({
      toolCallId: "u2",
      sessionId: "sess-p4",
      name: "tab_upload",
      input: { tabId: "tab-up", selector: "input[type=file]", filePath: path.join(dir, "nope.txt") },
    });
    expect(missing.isError).toBe(true);
    expect(missing.output.startsWith("file_not_found:")).toBe(true);

    const tooBig = await executor.execute({
      toolCallId: "u3",
      sessionId: "sess-p4",
      name: "tab_upload",
      input: { tabId: "tab-up", selector: "input[type=file]", filePath: huge },
    });
    expect(tooBig.isError).toBe(true);
    expect(tooBig.output.startsWith("file_too_large:")).toBe(true);

    if (createdLink) {
      const sym = await executor.execute({
        toolCallId: "u4",
        sessionId: "sess-p4",
        name: "tab_upload",
        input: { tabId: "tab-up", selector: "input[type=file]", filePath: linkPath },
      });
      expect(sym.isError).toBe(true);
      expect(sym.output.startsWith("symlink_blocked:")).toBe(true);
    }
  });

  it("T17: quarantines CSV/PDF, flags MZ executable, blocks traversal, rejects >50 MiB, and stamps NTFS MotW", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vz-t17-"));
    tempDirs.push(dir);
    const q = new DownloadQuarantine(dir);

    const csvBuf = Buffer.from("id,name,city\n1,\"José\",\"Austin, TX\"\n", "utf8");
    const csvRec = await q.ingestBuffer(csvBuf, {
      name: "report.csv",
      mimeType: "text/csv",
      sourceUrl: "https://example.com/downloads/report.csv",
    });
    expect(csvRec.sha256).toBe(crypto.createHash("sha256").update(csvBuf).digest("hex"));
    if (process.platform === "win32") {
      expect(csvRec.motwApplied).toBe(true);
      const ads = await readMarkOfTheWeb(csvRec.path);
      expect(ads).toContain("ZoneId=3");
    }

    const peBuf = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(64)]);
    const peRec = await q.ingestBuffer(peBuf, { name: "probe.bin", mimeType: "application/octet-stream" });
    expect(peRec.isExecutableSignature).toBe(true);

    await expect(
      q.ingestBuffer(Buffer.from("evil"), { name: "../../escape.csv", mimeType: "text/csv" }),
    ).rejects.toThrow();
    await expect(
      q.ingestBuffer(Buffer.alloc(MAX_BROWSER_DOWNLOAD_BYTES + 1), { name: "big.bin" }),
    ).rejects.toThrow();
  });

  it("T18 (F7): enforces MAX_SESSIONS=8, rejects spoofed Origin 403 & bad token 401, reports spawned target=_blank tab", async () => {
    const tabs: TabRuntime[] = [];
    const tab1 = {
      id: "tab-parent",
      workspaceId: "ws-A",
      currentUrl: "https://example.com/index",
      isInternalPage: () => false,
      pageControl: { kind: "human" as const },
      driveForAgent: (sid: string, aid: string) => {
        (tab1 as { pageControl: unknown }).pageControl = { kind: "agent", sessionId: sid, agentId: aid };
        return true;
      },
      releaseAgentDrive: () => {
        (tab1 as { pageControl: unknown }).pageControl = { kind: "human" };
      },
      getSnapshot: () => ({ id: "tab-parent", workspaceId: "ws-A", url: "https://example.com/index", title: "Index", effectiveMode: "human" }),
      agentDOM: {
        getRef: () => undefined,
        locateLiveTarget: vi.fn(async () => ({ found: true, x: 50, y: 50, label: "Item A" })),
        clickAtAbsolute: vi.fn(async () => {
          tabs.push({
            id: "tab-child-blank",
            workspaceId: "ws-A",
            currentUrl: "https://example.com/item-a",
            isInternalPage: () => false,
            pageControl: { kind: "human" },
            getSnapshot: () => ({ id: "tab-child-blank", workspaceId: "ws-A", url: "https://example.com/item-a", title: "Item A", effectiveMode: "human" }),
          } as unknown as TabRuntime);
          return { success: true, message: "Clicked (50, 50)" };
        }),
      },
      view: { webContents: { isDestroyed: () => false } },
    };
    tabs.push(tab1 as unknown as TabRuntime);

    const rateLimiter = makeRateLimiter();
    const executor = new ToolExecutor({
      tabPool: {
        listTabs: () => tabs,
        getTab: (id: string) => tabs.find((t) => t.id === id) ?? null,
        getActiveTabId: () => "tab-parent",
      } as unknown as TabPoolManager,
      userRequests: new UserRequestsManager(rateLimiter, () => {}),
      rateLimiter,
      getSettings: makeSettings,
    });

    // Verify target=_blank spawned note appended directly to tab_click
    const clickRes = await executor.execute({
      toolCallId: "tb-1",
      sessionId: "sess-a",
      name: "tab_click",
      input: { tabId: "tab-parent", text: "Item A", observe: false },
    });
    expect(clickRes.output).toContain("Opened new tab tab-child-blank: https://example.com/item-a");

    // Verify real BrowserControlMcpServer security guards & MAX_SESSIONS=8 (F7)
    const server = new BrowserControlMcpServer({
      port: 0,
      tabPool: {
        listTabs: () => tabs,
        getTab: (id: string) => tabs.find((t) => t.id === id) ?? null,
        getActiveTabId: () => "tab-parent",
      } as unknown as TabPoolManager,
      toolExecutor: executor,
      getActiveWorkspaceId: () => "ws-A",
      getWorkspaces: () => [{ id: "ws-A", name: "Workspace A", color: "#3b82f6", incognito: false } as never],
    });
    const status = await server.start({ allowActions: true });
    try {
      const url = status.endpoint!;
      const token = status.token!;

      // 401 missing token
      const unauth = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(unauth.status).toBe(401);

      // 403 spoofed Origin
      const evil = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          origin: "https://evil.test",
        },
        body: "{}",
      });
      expect(evil.status).toBe(403);

      // Open 8 concurrent sessions -> #9 rejected with 429
      const initBody = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "cap-test", version: "1.0" } },
      });
      const opened: string[] = [];
      for (let i = 0; i < 8; i += 1) {
        const r = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
          },
          body: initBody,
        });
        expect(r.status).toBe(200);
        opened.push(r.headers.get("mcp-session-id") || "");
      }
      expect(opened.filter(Boolean).length).toBe(8);

      const ninth = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
        },
        body: initBody,
      });
      expect(ninth.status).toBe(429);
    } finally {
      await server.stop();
    }
  });

  it("T19 (F6): spills 80,000-char Unicode/quoted-comma directory output losslessly to disk keeping row #125 intact", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vz-t19-"));
    tempDirs.push(dir);
    const store = createContextOutput(dir);
    const rows = Array.from({ length: 125 }, (_, i) => {
      const name = i % 3 === 0 ? "José" : i % 3 === 1 ? "प्रिया" : "田中";
      return `${i + 1},"${name} ${i + 1}","Austin, TX",${(i + 1) * 10},${"padding".repeat(90)}`;
    });
    const big = rows.join("\n");
    expect(big.length).toBeGreaterThan(75_000);

    const spilled = await store.spillIfOversized({
      toolName: "tab_run",
      text: big,
      maxBytes: 40_000,
      previewCharacters: 1_000,
    });
    expect(spilled.spilled).toBe(true);
    expect(estimateTokens(spilled.text)).toBeLessThanOrEqual(450);
    const match = spilled.text.match(/"outputFile":"([^"]+)"/);
    expect(match?.[1]).toBeTruthy();
    const diskText = fs.readFileSync(match![1]!.replace(/\\\\/g, "\\"), "utf8");
    expect(diskText).toBe(big);
    expect(diskText).toContain('125,"प्रिया 125","Austin, TX",1250');
  });

  it("T20: caps inline formatWebMcpPromptSummary compactly (<= 300 tokens) when 25 verbose tools are registered", () => {
    const tools: WebMcpToolDescriptor[] = Array.from({ length: 25 }, (_, i) => ({
      name: `catalog_tool_${i + 1}`,
      description: `Detailed enterprise operation #${i + 1} with lots of verbose schema explanation text repeating over and over`,
      inputSchema: {
        type: "object",
        properties: { a: { type: "string" }, b: { type: "string" }, c: { type: "number" } },
      },
      source: "imperative",
    }));
    const summary = formatWebMcpPromptSummary(tools);
    expect(summary).toMatch(/\+\d+ more; call tab_webmcp_list/);
    expect(estimateTokens(summary)).toBeLessThanOrEqual(300);
  });
});
