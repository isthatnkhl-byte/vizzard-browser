import { describe, expect, it, vi } from "vitest";
import { runBrowserScript, type BrowserRunAction } from "../electron/main/agent/browserRun";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import { AGENT_TOOL_DEFINITIONS, ToolExecutor } from "../electron/main/agent/toolExecutor";
import { UserRequestsManager } from "../electron/main/agent/userRequests";
import { BrowserTargetChangedError } from "../electron/main/browser/cdpSession";
import type { TabPoolManager } from "../electron/main/browser/tabManager";
import type { BrowserSettings } from "../shared/types";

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
    activeWorkspaceId: "ws-default",
    ai: {
      provider: "antigravity-cli",
      apiKey: "",
      model: "gemini-4-hydrogen",
      effort: "medium",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: false,
      permissionMode: "autopilot",
    },
  } as unknown as BrowserSettings;
}

describe("tab_run signatures (evaluate fn + object targets) and description clarity", () => {
  it("documents page.evaluate(exprOrFn, ...args), page.click(target), and page.snapshot() shape", () => {
    const def = AGENT_TOOL_DEFINITIONS.find((t) => t.name === "tab_run");
    expect(def?.description).toContain("page.evaluate(exprOrFn, ...args)");
    expect(def?.description).toContain("page.click(target)");
    expect(def?.description).toContain("{ role, name, text, selector, elementId, index, x, y }");
    expect(def?.description).toContain("page.snapshot()");
  });

  it("serializes pure functions in page.evaluate and accepts object targets in page.click/fill/hover", async () => {
    const seen: BrowserRunAction[] = [];
    const controller = new AbortController();
    const out = await runBrowserScript(
      `
        await page.evaluate(() => document.title);
        await page.evaluate((prefix, empty) => prefix + String(empty), "id-", undefined);
        await page.click({ role: "button", name: "Load More" });
        await page.click({ text: "Submit" });
        await page.click("button.next");
        await page.fill({ role: "textbox", name: "Code" }, "int x = 1;");
        await page.hover({ role: "link", name: "Docs" });
        return "ok";
      `,
      {
        signal: controller.signal,
        act: async (step) => {
          seen.push(step);
          return { page: { url: "https://example.com/", text: "ok" } };
        },
        format: (p) => p.text,
        screenshot: async () => undefined,
      },
    );
    expect(out).toContain("ok");
    expect(seen).toHaveLength(7);
    expect(seen[0]).toEqual({ action: "evaluate", script: "(() => document.title)()" });
    expect(seen[1]).toEqual({
      action: "evaluate",
      script: '((prefix, empty) => prefix + String(empty))("id-", undefined)',
    });
    expect(seen[2]).toEqual({ action: "click", role: "button", name: "Load More" });
    expect(seen[3]).toEqual({ action: "click", text: "Submit" });
    expect(seen[4]).toEqual({ action: "click", selector: "button.next" });
    expect(seen[5]).toEqual({ action: "fill", role: "textbox", name: "Code", text: "int x = 1;" });
    expect(seen[6]).toEqual({ action: "hover", role: "link", name: "Docs" });
  });

  it("supports object targets on select/check/uncheck and numeric wait(ms) in tab_run", async () => {
    const seen: BrowserRunAction[] = [];
    const controller = new AbortController();
    await runBrowserScript(
      `
      await page.select({ role: "combobox", name: "Country" }, "India");
      await page.check({ role: "checkbox", name: "Agree" });
      await page.uncheck("#newsletter");
      await page.wait(250);
      return "ok";
      `,
      {
        signal: controller.signal,
        act: async (step) => {
          seen.push(step);
          return { page: { url: "https://example.com/", text: "" } };
        },
        format: (p) => p.text,
        screenshot: async () => undefined,
      },
    );
    expect(seen).toEqual([
      { action: "select", role: "combobox", name: "Country", option: "India" },
      { action: "check", role: "checkbox", name: "Agree" },
      { action: "uncheck", selector: "#newsletter" },
      { action: "wait", waitMs: 250 },
    ]);
  });

  it("returns actionable errors for invalid page.evaluate and page.click arguments", async () => {
    const controller = new AbortController();
    await expect(
      runBrowserScript("await page.evaluate(123);", {
        signal: controller.signal,
        act: async () => ({ page: { url: "https://example.com/", text: "" } }),
        format: (p) => p.text,
        screenshot: async () => undefined,
      }),
    ).rejects.toThrow(/Expected string expression or pure function/i);

    await expect(
      runBrowserScript("await page.click({});", {
        signal: controller.signal,
        act: async () => ({ page: { url: "https://example.com/", text: "" } }),
        format: (p) => p.text,
        screenshot: async () => undefined,
      }),
    ).rejects.toThrow(/Expected selector string or target object/i);
  });

  it("routes tab_run object targets and CSS selectors via locateLiveTarget while keeping @eN direct", async () => {
    const clickElement = vi.fn(async () => ({ success: true, message: "Clicked ref" }));
    const clickAtAbsolute = vi.fn(async () => ({ success: true, message: "Clicked abs" }));
    const locateLiveTarget = vi.fn(async () => ({
      found: true,
      x: 200,
      y: 300,
      width: 100,
      height: 36,
      label: "Load More",
      matchCount: 1,
    }));
    const typeText = vi.fn(async () => ({ success: true, message: "Typed" }));
    const fakeTab = {
      id: "tab-run-target",
      workspaceId: "ws-default",
      currentUrl: "https://example.com/",
      isInternalPage: () => false,
      pageControl: { kind: "agent", agentId: "sess-run" },
      driveForAgent: () => true,
      view: {
        webContents: {
          isDestroyed: () => false,
          getURL: () => "https://example.com/",
          getTitle: () => "Example",
        },
      },
      agentDOM: {
        clickElement,
        clickAtAbsolute,
        locateLiveTarget,
        resolveAccessibleTarget: () => {
          throw new BrowserTargetChangedError("no ax match");
        },
        typeText,
        getRef: () => undefined,
        readPage: vi.fn(async () => ({
          url: "https://example.com/",
          title: "Example",
          summaryLines: [],
          formattedSnapshot: "",
          elements: [],
          textSnippet: "",
          focusedElement: null,
          viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
        })),
        resetDiffState: () => {},
      },
    };
    const rateLimiter = new AgentRateLimiter({
      consumeRateAlerts: () => [],
      getAgentVisits: () => [],
      pushAgentVisit: () => {},
      recordAgentVisit: () => {},
    } as never);
    const executor = new ToolExecutor({
      tabPool: {
        getTab: (id: string) => (id === "tab-run-target" ? fakeTab : null),
        listTabs: () => [fakeTab],
        getActiveTabId: () => "tab-run-target",
        setCompanionActivity: () => {},
      } as unknown as TabPoolManager,
      userRequests: new UserRequestsManager(rateLimiter, () => {}),
      rateLimiter,
      getSettings: makeSettings,
    });

    const res = await executor.execute({
      toolCallId: "tc-run-sig",
      sessionId: "sess-run",
      name: "tab_run",
      input: {
        tabId: "tab-run-target",
        code: `
          await page.click("@e12");
          await page.click({ role: "button", name: "Load More" });
          await page.click("button.load-more");
          await page.fill({ role: "textbox", name: "Code" }, "int x = 1;");
          return "done";
        `,
      },
    });
    expect(res.isError, res.output).toBeFalsy();
    expect(clickElement).toHaveBeenCalledWith("@e12", expect.any(Object));
    expect(locateLiveTarget).toHaveBeenCalledTimes(3);
    expect(clickAtAbsolute).toHaveBeenCalledTimes(2);
    expect(typeText).toHaveBeenCalledWith(
      "int x = 1;",
      expect.objectContaining({ x: 200, y: 300, replace: true, autoFastCodeEditor: true }),
    );
  });
});
