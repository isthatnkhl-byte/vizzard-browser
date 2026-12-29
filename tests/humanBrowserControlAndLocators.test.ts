import os from "node:os";
import path from "node:path";
import fsp from "node:fs/promises";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { TabOperationsGuard } from "../electron/main/core/tabOperations";
import { AgentDomService, shouldAutoCaptureScreenshot } from "../electron/main/browser/agentDom";
import { ActionLocatorCacheStore, normalizeActionCacheUrl } from "../electron/main/agent/actionCache";
import { openVizzardDatabase } from "../electron/main/storage/database";
import {
  parseKeyComboString,
  resolveCdpKeySpec,
  type CdpDebuggerLike,
} from "../electron/main/browser/cdpSession";
import { AGENT_TOOL_DEFINITIONS, ToolExecutor } from "../electron/main/agent/toolExecutor";

class HumanControlMockDebugger extends EventEmitter implements CdpDebuggerLike {
  attached = true;
  calls: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];

  attach(): void {
    this.attached = true;
  }
  detach(): void {
    this.attached = false;
  }
  isAttached(): boolean {
    return this.attached;
  }
  async sendCommand(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<unknown> {
    this.calls.push({ method, params, sessionId });
    if (method === "Page.getLayoutMetrics") {
      return {
        cssVisualViewport: { clientWidth: 1280, clientHeight: 800 },
        cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 },
      };
    }
    if (method === "Page.getFrameTree") {
      return { frameTree: { frame: { id: "main", loaderId: "loader-1" }, childFrames: [] } };
    }
    if (method === "Page.createIsolatedWorld") {
      return { executionContextId: 1 };
    }
    if (method === "Runtime.evaluate") {
      return { result: { value: 0 } };
    }
    if (method === "Accessibility.getFullAXTree") {
      return {
        nodes: [
          {
            nodeId: "ax-1",
            backendDOMNodeId: 101,
            role: { value: "link" },
            name: { value: "pdf practiceset_ETE.pdf 1.4 MB" },
          },
          {
            nodeId: "ax-2",
            backendDOMNodeId: 102,
            role: { value: "textbox" },
            name: { value: "Message composer" },
          },
        ],
      };
    }
    if (method === "DOM.describeNode") {
      return { node: { backendNodeId: params.backendNodeId } };
    }
    if (method === "DOM.getBoxModel") {
      const id = Number(params.backendNodeId);
      const y = id === 101 ? 640 : 720;
      return { model: { content: [400, y, 620, y, 620, y + 40, 400, y + 40] } };
    }
    if (method === "DOM.getNodeForLocation") {
      return { backendNodeId: 505 };
    }
    if (method === "Accessibility.getPartialAXTree") {
      return {
        nodes: [{ nodeId: "pt-1", backendDOMNodeId: 505, role: { value: "button" }, name: { value: "Open PDF" } }],
      };
    }
    return {};
  }
}

function makeAgentDomHost(dbg: HumanControlMockDebugger, executeMock: (script: string) => unknown) {
  const wc = {
    isDestroyed: () => false,
    getURL: () => "https://example.com/app",
    getTitle: () => "App",
    debugger: dbg,
    executeJavaScript: vi.fn(async (script: string) => executeMock(script)),
    sendInputEvent: vi.fn(),
    insertText: vi.fn(async () => {}),
    capturePage: vi.fn(async () => ({ getSize: () => ({ width: 0, height: 0 }) })),
  };
  const guard = new TabOperationsGuard();
  return {
    id: "tab-1",
    webContents: wc as unknown as Electron.WebContents,
    agentOperations: guard,
    isControlActiveForAgent: () => true,
    getViewportBounds: () => ({ width: 1280, height: 800 }),
    setAgentCursor: vi.fn(),
  };
}

describe("Human Browser Control & Resilient Locators", () => {
  it("resolves virtual key codes, special keys, and modifier combos accurately", () => {
    expect(resolveCdpKeySpec("Enter")).toMatchObject({
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      text: "\r",
    });
    expect(resolveCdpKeySpec("PageDown")).toMatchObject({
      key: "PageDown",
      code: "PageDown",
      windowsVirtualKeyCode: 34,
    });
    expect(resolveCdpKeySpec("F5")).toMatchObject({
      key: "F5",
      code: "F5",
      windowsVirtualKeyCode: 116,
    });
    expect(parseKeyComboString("Control+Shift+k")).toEqual({
      key: "k",
      modifiers: 10,
    });
  });

  it("matches partial/flexible accessible names and falls back to live DOM locateLiveTarget", async () => {
    const dbg = new HumanControlMockDebugger();
    let wheelMoved = false;
    const host = makeAgentDomHost(dbg, (script) => {
      if (script.includes("elements") && script.includes("viewport")) {
        return {
          elements: [],
          focused: null,
          bodyText: "practiceset_ETE.pdf",
          scroll: { x: 0, y: 0, maxX: 0, maxY: 0 },
          viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
        };
      }
      if (script.includes("textQ") && script.includes("selQ")) {
        return {
          found: true,
          x: 680,
          y: 660,
          width: 190,
          height: 52,
          label: "practiceset_ETE.pdf",
          matchCount: 1,
        };
      }
      if (script.includes("autoContainer")) {
        return {
          docHeadroom: false,
          doc: { sx: 0, sy: 0, mx: 0, my: 0 },
          autoContainer: { cx: 740, cy: 420, sx: 0, sy: 0, mx: 0, my: 1800 },
        };
      }
      if (script.includes("elementFromPoint")) {
        const currentY = wheelMoved ? 480 : 0;
        wheelMoved = true;
        return { sx: 0, sy: currentY, mx: 0, my: 1800 };
      }
      return null;
    });

    const dom = new AgentDomService(host);
    await dom.readPage(false);

    // 1. Flexible accessible match: guessing role="clickable" and partial filename resolves @e1 cleanly!
    const matched = dom.resolveAccessibleTarget({ role: "clickable", name: "practiceset_ETE.pdf" });
    expect(matched.ref).toBe("@e1");

    // 1b. Missing '@' prefix (e.g. "e2", "[e2]", "ref:e2") normalizes cleanly to "@e2" instead of throwing ref-not-present
    expect(dom.getRef("e2")?.ref).toBe("@e2");
    expect(dom.getRef("[e2]")?.ref).toBe("@e2");
    expect(dom.getRef("ref:e1")?.ref).toBe("@e1");
    await expect(dom.typeText("abc", { elementId: "e2" })).resolves.toMatchObject({ success: true });

    // 2. Live DOM text lookup when selector/text isn't in AX refs
    const live = await dom.locateLiveTarget({ text: "Dynamic Unlisted Card" });
    expect(live).toMatchObject({ found: true, x: 680, y: 660, backendNodeId: 505 });

    // 3. Click supports right-click + Shift modifier + smooth pointer steps
    await dom.clickElement("@e1", { button: "right", clickCount: 1, modifiers: 8 });
    const pressed = dbg.calls.filter(
      (c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed",
    );
    expect(pressed[0]?.params).toMatchObject({ button: "right", clickCount: 1, modifiers: 8 });

    // 4. SPA scroll container auto-detection dispatches multi-tick wheel events
    dbg.calls.length = 0;
    const scrollRes = await dom.scrollSmooth(360);
    const wheelCalls = dbg.calls.filter(
      (c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mouseWheel",
    );
    expect(wheelCalls.length).toBeGreaterThanOrEqual(2);
    expect(wheelCalls[0]?.params).toMatchObject({ x: 740, y: 420 });
    expect(scrollRes.message).toContain("y=480/1800");
  });

  it("dispatches human-like keystrokes with submit, tab_mouse actions, and Gemini-valid schemas", async () => {
    const dbg = new HumanControlMockDebugger();
    const host = makeAgentDomHost(dbg, (script) => {
      if (script.includes("textQ")) {
        return { found: true, x: 510, y: 660, width: 180, height: 48, label: "practiceset_ETE.pdf", matchCount: 1 };
      }
      return {
        elements: [],
        focused: null,
        bodyText: "",
        scroll: { x: 0, y: 0, maxX: 0, maxY: 0 },
        viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      };
    });
    const dom = new AgentDomService(host);
    await dom.readPage(false);

    const mockTab = {
      id: "tab-1",
      currentUrl: "https://example.com/app",
      pageControl: { kind: "agent" as const, agentId: "session-1" },
      driveForAgent: () => true,
      releaseAgentDrive: () => {},
      isInternalPage: () => false,
      getLastHttpStatus: () => 200,
      view: { webContents: host.webContents },
      agentDOM: dom,
    };

    const executor = new ToolExecutor({
      tabPool: { getTab: () => mockTab } as never,
      userRequests: { hasPendingForTab: () => false } as never,
      rateLimiter: { consume: () => ({ allowed: true }) } as never,
      getSettings: () => ({ ai: { permissionMode: "autopilot" } }) as never,
    });

    // Click by text fallback
    const clickRes = await executor.execute({
      toolCallId: "tc-1",
      sessionId: "session-1",
      name: "tab_click",
      input: { tabId: "tab-1", text: "practiceset_ETE.pdf", button: "left", clickCount: 2 },
    });
    expect(clickRes.isError).toBeFalsy();
    expect(clickRes.output).toContain("(left x2)");

    // Human-like typing with submit=true dispatches keyDown+keyUp per char + Enter
    dbg.calls.length = 0;
    const typeRes = await executor.execute({
      toolCallId: "tc-2",
      sessionId: "session-1",
      name: "tab_type",
      input: { tabId: "tab-1", elementId: "@e2", text: "Hi!", submit: true },
    });
    expect(typeRes.isError).toBeFalsy();
    const keyDowns = dbg.calls.filter(
      (c) => c.method === "Input.dispatchKeyEvent" && c.params?.type === "keyDown",
    );
    expect(keyDowns.map((k) => k.params?.key)).toEqual(["H", "i", "!", "Enter"]);

    // tab_mouse supports drag & wheel
    dbg.calls.length = 0;
    const mouseRes = await executor.execute({
      toolCallId: "tc-3",
      sessionId: "session-1",
      name: "tab_mouse",
      input: { tabId: "tab-1", action: "drag", x: 100, y: 200, toX: 300, toY: 260 },
    });
    expect(mouseRes.isError).toBeFalsy();
    expect(
      dbg.calls.some((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mouseReleased"),
    ).toBe(true);

    // Every exposed tool (including tab_mouse, tab_interact_element, tab_scroll_until) exists cleanly
    expect(AGENT_TOOL_DEFINITIONS.some((t) => t.name === "tab_mouse")).toBe(true);
    expect(AGENT_TOOL_DEFINITIONS.some((t) => t.name === "tab_interact_element")).toBe(true);
    expect(AGENT_TOOL_DEFINITIONS.some((t) => t.name === "tab_scroll_until")).toBe(true);
  });

  it("supports tab_interact_element double_click_and_drag on scrollbars and tab_scroll_until document extraction", async () => {
    const dbg = new HumanControlMockDebugger();
    let scrollY = 0;
    const pages = [
      { sy: 0, text: "Q1. What is BFS?\nQ2. What is DFS?\nQ5. Shortest path?" },
      { sy: 600, text: "Q10. Multi-source BFS on 01 Matrix\nQ11. Topological sort" },
      { sy: 1200, text: "Q20. Minimum spanning tree\nQ21. Extra credit" },
    ];
    const host = makeAgentDomHost(dbg, (script) => {
      if (script.includes("wantKind") && script.includes("trackStart")) {
        return {
          found: true,
          kind: "scrollbar",
          axis: "vertical",
          startX: 1084,
          startY: 110,
          targetX: 1084,
          targetY: 420,
          trackStart: 90,
          trackEnd: 740,
          currentPercent: 10,
          maxScroll: 1200,
        };
      }
      if (!script.includes("wantKind") && script.includes("innerText") && script.includes("scrollHeight")) {
        const page = pages.find((p) => p.sy >= scrollY) ?? pages[pages.length - 1]!;
        return { text: page.text, sy: scrollY, my: 1200 };
      }
      if (script.includes("__vzLastScrollbarScroller") && script.includes("scrollTo")) {
        scrollY = 600;
        return { y: 600, maxY: 1200, pct: 50 };
      }
      if (script.includes("__vzLastScrollbarScroller") && script.includes("maxY")) {
        return { top: scrollY, left: 0, maxY: 1200, maxX: 0 };
      }
      if (script.includes("__vzLastScrollbarScroller") && script.includes("scrollTop")) {
        return { top: scrollY, left: 0 };
      }
      if (script.includes("autoContainer")) {
        scrollY = Math.min(1200, scrollY + 600);
        return { docHeadroom: true, doc: { sx: 0, sy: scrollY, mx: 0, my: 1200 }, autoContainer: null };
      }
      if (script.includes("elementFromPoint")) {
        return { sx: 0, sy: scrollY, mx: 0, my: 1200 };
      }
      return {
        elements: [],
        focused: null,
        bodyText: "",
        scroll: { x: 0, y: scrollY, maxX: 0, maxY: 1200 },
        viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      };
    });

    const dom = new AgentDomService(host);
    const mockTab = {
      id: "tab-doc",
      currentUrl: "https://example.com/doc.pdf",
      pageControl: { kind: "agent" as const, agentId: "session-doc" },
      driveForAgent: () => true,
      releaseAgentDrive: () => {},
      isInternalPage: () => false,
      getLastHttpStatus: () => 200,
      view: { webContents: host.webContents },
      agentDOM: dom,
    };

    const executor = new ToolExecutor({
      tabPool: { getTab: () => mockTab } as never,
      userRequests: { hasPendingForTab: () => false } as never,
      rateLimiter: { consume: () => ({ allowed: true }) } as never,
      getSettings: () => ({ ai: { permissionMode: "autopilot" } }) as never,
    });

    // 1. Double-click-and-drag scrollbar slider to 50%
    const interactRes = await executor.execute({
      toolCallId: "tc-doc-1",
      sessionId: "session-doc",
      name: "tab_interact_element",
      input: {
        tabId: "tab-doc",
        targetKind: "scrollbar",
        gesture: "double_click_and_drag",
        toPercent: 50,
      },
    });
    expect(interactRes.output).toContain("double_click_and_drag");
    expect(interactRes.isError).toBeFalsy();
    const heldSecondClick = dbg.calls.filter(
      (c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed",
    );
    expect(heldSecondClick.map((c) => c.params?.clickCount)).toEqual([1, 2]);
    expect(interactRes.output).toContain("y=600/1200 (50%)");

    // 2. Scan document from Q10 through Q21 in a single call
    scrollY = 0;
    const scanRes = await executor.execute({
      toolCallId: "tc-doc-2",
      sessionId: "session-doc",
      name: "tab_scroll_until",
      input: {
        tabId: "tab-doc",
        matchText: "Q10.",
        extractUntilText: "Q21.",
        maxScrolls: 6,
      },
    });
    expect(scanRes.isError).toBeFalsy();
    expect(scanRes.output).toContain("Q10. Multi-source BFS on 01 Matrix");
    expect(scanRes.output).toContain("Q20. Minimum spanning tree");
    expect(scanRes.output).not.toContain("Q1. What is BFS?");
  });

  it("normalizes HiDPI screenshots 1:1 to CSS viewport pixels and warns on stale or out-of-bounds coords", async () => {
    let cssWidth = 1090;
    let cssHeight = 722;
    class HiDpiDebugger extends HumanControlMockDebugger {
      override async sendCommand(
        method: string,
        params: Record<string, unknown> = {},
        sessionId?: string,
      ): Promise<unknown> {
        if (method === "Page.getLayoutMetrics") {
          return {
            cssVisualViewport: { clientWidth: cssWidth, clientHeight: cssHeight },
            cssLayoutViewport: { clientWidth: cssWidth, clientHeight: cssHeight },
          };
        }
        return super.sendCommand(method, params, sessionId);
      }
    }

    const dbg = new HiDpiDebugger();
    const host = makeAgentDomHost(dbg, () => ({
      elements: [],
      focused: null,
      bodyText: "Hangman canvas page",
      scroll: { x: 0, y: 0, maxX: 0, maxY: 0 },
      viewport: { width: cssWidth, height: cssHeight, deviceScaleFactor: 1.25 },
    }));
    const resizeSpy = vi.fn((opts: { width: number; height: number }) => ({
      getSize: () => opts,
      toJPEG: () => Buffer.from("css-normalized-jpeg"),
    }));
    host.webContents.capturePage = vi.fn(async () => ({
      getSize: () => ({ width: 1363, height: 903 }),
      resize: resizeSpy,
      toJPEG: () => Buffer.from("physical-125pct-jpeg"),
    })) as unknown as typeof host.webContents.capturePage;

    const dom = new AgentDomService(host);
    const mockTab = {
      id: "tab-hidpi",
      currentUrl: "https://example.com/game",
      pageControl: { kind: "agent" as const, agentId: "session-hidpi" },
      driveForAgent: () => true,
      releaseAgentDrive: () => {},
      isInternalPage: () => false,
      getLastHttpStatus: () => 200,
      getSnapshot: () => ({ title: "Hangman", url: "https://example.com/game" }),
      view: { webContents: host.webContents },
      agentDOM: dom,
    };

    const executor = new ToolExecutor({
      tabPool: { getTab: () => mockTab } as never,
      userRequests: { hasPendingForTab: () => false } as never,
      rateLimiter: { consume: () => ({ allowed: true }) } as never,
      getSettings: () => ({ ai: { permissionMode: "autopilot" } }) as never,
    });

    const shotRes = await executor.execute({
      toolCallId: "tc-shot-1",
      sessionId: "session-hidpi",
      name: "tab_screenshot",
      input: { tabId: "tab-hidpi" },
    });
    expect(shotRes.isError).toBeFalsy();
    expect(resizeSpy).toHaveBeenCalledWith({ width: 1090, height: 722 });
    expect(shotRes.output).toContain("[1090x722 CSS px;");
    expect(shotRes.screenshotBase64).toBe(Buffer.from("css-normalized-jpeg").toString("base64"));
    expect(dom.getLastScreenshotViewport()).toEqual({ width: 1090, height: 722 });

    // Simulate sidebar collapsing so viewport widens by >12px after screenshot
    cssWidth = 1280;
    const staleClick = await executor.execute({
      toolCallId: "tc-click-stale",
      sessionId: "session-hidpi",
      name: "tab_click",
      input: { tabId: "tab-hidpi", x: 1400, y: 400 },
    });
    expect(staleClick.isError).toBeFalsy();
    expect(staleClick.output).toContain('[hit: button "Open PDF"]');
    expect(staleClick.output).toContain("Viewport changed since last screenshot: was 1090x722, now 1280x722");
    expect(staleClick.output).toContain("outside CSS viewport (0..1279, 0..721)");
  });

  it("hydrates exact AX control boxes in tab_read element_locations and resolves tab_mouse by elementId", async () => {
    const dbg = new HumanControlMockDebugger();
    const host = makeAgentDomHost(dbg, () => ({
      elements: [],
      focused: null,
      bodyText: "File list",
      scroll: { x: 0, y: 0, maxX: 0, maxY: 0 },
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
    }));
    const dom = new AgentDomService(host);
    const mockTab = {
      id: "tab-boxes",
      currentUrl: "https://example.com/files",
      pageControl: { kind: "agent" as const, agentId: "session-boxes" },
      driveForAgent: () => true,
      releaseAgentDrive: () => {},
      isInternalPage: () => false,
      getLastHttpStatus: () => 200,
      getSnapshot: () => ({ title: "Files", url: "https://example.com/files" }),
      view: { webContents: host.webContents },
      agentDOM: dom,
    };
    const executor = new ToolExecutor({
      tabPool: { getTab: () => mockTab } as never,
      userRequests: { hasPendingForTab: () => false } as never,
      rateLimiter: { consume: () => ({ allowed: true }) } as never,
      getSettings: () => ({ ai: { permissionMode: "autopilot" } }) as never,
    });

    const readRes = await executor.execute({
      toolCallId: "tc-read-boxes",
      sessionId: "session-boxes",
      name: "tab_read",
      input: { tabId: "tab-boxes", includeScreenshot: false, includeLocations: true },
    });
    expect(readRes.isError).toBeFalsy();
    // Interactive summary lines remain coordinate-free for stable diffs
    expect(readRes.output).toContain('[link "pdf practiceset_ETE.pdf 1.4 MB" @e1]');
    // Exact center + bounding box appear in <untrusted_element_locations>
    expect(readRes.output).toContain("<untrusted_element_locations>");
    expect(readRes.output).toContain('@e1 link "pdf practiceset_ETE.pdf 1.4 MB": center=(510,660) box=[400,640,220,40]');
    expect(dom.getRef("@e1")?.controlBox).toEqual({ x: 400, y: 640, width: 220, height: 40 });

    const mouseRes = await executor.execute({
      toolCallId: "tc-mouse-ref",
      sessionId: "session-boxes",
      name: "tab_mouse",
      input: { tabId: "tab-boxes", action: "click", elementId: "@e1" },
    });
    expect(mouseRes.isError).toBeFalsy();
    expect(mouseRes.output).toContain("at (510, 660)");
  });

  it("scales non-CDP fallback clicks by zoom factor and clamps to viewport bounds", async () => {
    const dbg = new HumanControlMockDebugger();
    dbg.attached = false;
    const host = makeAgentDomHost(dbg, () => ({}));
    (host.webContents as { getZoomFactor?: () => number }).getZoomFactor = () => 1.25;
    host.getViewportBounds = () => ({ width: 1000, height: 700 });

    const dom = new AgentDomService(host);
    await dom.clickAtAbsolute(400, 900);
    const downCall = (host.webContents.sendInputEvent as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[0]?.type === "mouseDown",
    )?.[0];
    expect(downCall).toMatchObject({ x: 500, y: 699 });
  });

  it("shows and pulses the agent cursor on pressKey and fallbackKey clicks, and retries stale overlay worlds", async () => {
    let evalCalls = 0;
    let createWorldCalls = 0;
    class StaleOverlayDebugger extends HumanControlMockDebugger {
      override async sendCommand(
        method: string,
        params: Record<string, unknown> = {},
        sessionId?: string,
      ): Promise<unknown> {
        if (method === "Page.createIsolatedWorld") {
          createWorldCalls += 1;
          return { executionContextId: 10 + createWorldCalls };
        }
        if (method === "Runtime.evaluate") {
          evalCalls += 1;
          if (evalCalls === 1) {
            throw new Error("Cannot find context with specified id");
          }
          return { result: { value: true } };
        }
        return super.sendCommand(method, params, sessionId);
      }
    }

    const dbg = new StaleOverlayDebugger();
    const cursorEvents: Array<{ x: number; y: number; clicking?: boolean; label?: string }> = [];
    const host = makeAgentDomHost(dbg, (script) => {
      if (script.includes("const el = document.activeElement;")) {
        return { x: 240, y: 310 };
      }
      if (script.includes("globalThis.__vzReadonlyNodes?.get")) {
        return { found: true, x: 320, y: 410 };
      }
      return {
        elements: [
          {
            fallbackKey: "ro-fb-1",
            tag: "button",
            role: "clickable",
            name: "Fallback Go",
            bounds: { x: 280, y: 390, width: 80, height: 40 },
          },
        ],
        focused: null,
        bodyText: "Fallback",
        scroll: { x: 0, y: 0, maxX: 0, maxY: 0 },
        viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      };
    });
    host.setAgentCursor = vi.fn((c) => {
      if (c) cursorEvents.push({ x: c.x, y: c.y, clicking: c.clicking, label: c.label });
    });

    const dom = new AgentDomService(host);

    // 1. Stale isolated world contextId is evicted and retried once cleanly
    const ctxId = await dom.evalInOverlayWorld("void 0");
    expect(ctxId).toBe(12);
    expect(createWorldCalls).toBe(2);
    expect(evalCalls).toBe(2);

    // 2. pressKey animates and pulses cursor at the active element center
    cursorEvents.length = 0;
    const keyRes = await dom.pressKey("Enter");
    expect(keyRes.success).toBe(true);
    expect(cursorEvents.some((e) => e.clicking === true && e.x === 240 && e.y === 310)).toBe(true);
    expect(cursorEvents[cursorEvents.length - 1]?.clicking).toBe(false);

    // 3. clickElement fallbackKey branch sets clicking true then false
    dbg.attached = false;
    await dom.readPage(false);
    const fbRef = dom.listRefs().find((r) => r.name === "Fallback Go")?.ref;
    expect(fbRef).toBeTruthy();
    cursorEvents.length = 0;
    const clickRes = await dom.clickElement(fbRef!);
    expect(clickRes.success).toBe(true);
    expect(cursorEvents.some((e) => e.clicking === true && e.x === 320 && e.y === 410)).toBe(true);
    expect(cursorEvents[cursorEvents.length - 1]?.clicking).toBe(false);
  });

  it("races clicks against JS dialogs without hanging and supports role-only unlabeled targeting", async () => {
    class DialogMockDebugger extends HumanControlMockDebugger {
      override async sendCommand(
        method: string,
        params: Record<string, unknown> = {},
        sessionId?: string,
      ): Promise<unknown> {
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              {
                nodeId: "ax-spin",
                backendDOMNodeId: 201,
                role: { value: "spinbutton" },
                name: { value: "" },
              },
            ],
          };
        }
        if (method === "DOM.getBoxModel") {
          return { model: { content: [100, 100, 220, 100, 220, 140, 100, 140] } };
        }
        if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
          // Simulate synchronous window.alert() firing mid-click and blocking the renderer reply
          this.emit("message", {}, "Page.javascriptDialogOpening", {
            type: "alert",
            message: "I am a JS Alert",
          });
          return new Promise(() => {});
        }
        if (method === "Page.handleJavaScriptDialog") {
          return {};
        }
        return super.sendCommand(method, params, sessionId);
      }
    }

    const dbg = new DialogMockDebugger();
    const host = makeAgentDomHost(dbg, () => ({
      elements: [],
      focused: null,
      bodyText: "Alert page",
      scroll: { x: 0, y: 0, maxX: 0, maxY: 0 },
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
    }));
    const dom = new AgentDomService(host);

    // 1. Role-only lookup resolves unlabeled spinbutton cleanly
    await dom.readPage(false);
    const spinRef = dom.resolveAccessibleTarget({ role: "spinbutton", name: "" });
    expect(spinRef.ref).toBe("@e1");

    // 2. Click opening alert() resolves immediately with dialog info instead of timing out
    const started = Date.now();
    const clickRes = await dom.clickAtAbsolute(150, 120);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(clickRes.success).toBe(true);
    expect(clickRes.message).toContain('[Dialog opened: alert "I am a JS Alert"');

    // 3. Subsequent click fails fast while dialog is open
    const t2 = Date.now();
    await expect(dom.clickAtAbsolute(150, 120)).rejects.toThrow("I am a JS Alert");
    expect(Date.now() - t2).toBeLessThan(500);

    // 4. Accepting the dialog clears the guard cleanly
    await dom.acceptDialog();
    expect(dom.getActiveDialog()).toBeNull();
  });

  it("uses AXTree-first vision-on-demand defaults and triggers auto-screenshots only when needed", async () => {
    const vp = { width: 1280, height: 800 };
    const domControls = Array.from({ length: 6 }, (_, i) => ({
      role: "button",
      tag: "button",
      bounds: { x: 10 + i * 90, y: 10, width: 80, height: 32 },
    }));

    // Normal DOM page -> no screenshot
    expect(shouldAutoCaptureScreenshot({ elements: domControls, viewport: vp })).toEqual({
      capture: false,
    });
    // Sparse AX (<5 controls) -> auto-capture
    expect(
      shouldAutoCaptureScreenshot({ elements: domControls.slice(0, 3), viewport: vp }),
    ).toEqual({ capture: true, reason: "sparse_ax" });
    // Scoped read skips sparse_ax auto-capture
    expect(
      shouldAutoCaptureScreenshot({
        elements: domControls.slice(0, 2),
        viewport: vp,
        isScoped: true,
      }),
    ).toEqual({ capture: false });
    // Dominant <canvas> -> auto-capture
    expect(
      shouldAutoCaptureScreenshot({
        elements: [
          ...domControls,
          { role: "canvas", tag: "canvas", bounds: { x: 100, y: 100, width: 800, height: 500 } },
        ],
        viewport: vp,
      }),
    ).toEqual({ capture: true, reason: "canvas_dominant" });
    // Dominant game <iframe> -> auto-capture
    expect(
      shouldAutoCaptureScreenshot({
        elements: [
          ...domControls,
          { role: "iframe", tag: "iframe", bounds: { x: 100, y: 80, width: 900, height: 520 } },
        ],
        viewport: vp,
      }),
    ).toEqual({ capture: true, reason: "iframe_dominant" });
    // Visual prompt -> auto-capture even on rich DOM
    expect(
      shouldAutoCaptureScreenshot({
        elements: domControls,
        viewport: vp,
        prompt: "Does the layout look broken or cropped?",
      }),
    ).toEqual({ capture: true, reason: "visual_prompt" });

    // ToolExecutor tab_read omits screenshot by default on rich DOM page, captures on sparse/explicit
    const dbg = new HumanControlMockDebugger();
    let axCount = 6;
    const origSend = dbg.sendCommand.bind(dbg);
    dbg.sendCommand = async (method, params, sessionId) => {
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: Array.from({ length: axCount }, (_, i) => ({
            nodeId: `n-${i}`,
            backendDOMNodeId: 300 + i,
            role: { value: "button" },
            name: { value: `Btn ${i}` },
          })),
        };
      }
      return origSend(method, params, sessionId);
    };
    const host = makeAgentDomHost(dbg, () => ({
      elements: [],
      focused: null,
      bodyText: "Dashboard",
      scroll: { x: 0, y: 0, maxX: 0, maxY: 0 },
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
    }));
    const captureSpy = vi.fn(async () => ({
      getSize: () => ({ width: 1280, height: 800 }),
      toJPEG: () => Buffer.from("auto-shot"),
    }));
    host.webContents.capturePage = captureSpy as unknown as typeof host.webContents.capturePage;

    const dom = new AgentDomService(host);
    const mockTab = {
      id: "tab-ax-first",
      currentUrl: "https://example.com/dashboard",
      pageControl: { kind: "agent" as const, agentId: "session-ax" },
      driveForAgent: () => true,
      releaseAgentDrive: () => {},
      isInternalPage: () => false,
      getLastHttpStatus: () => 200,
      getSnapshot: () => ({ title: "Dashboard", url: "https://example.com/dashboard" }),
      view: { webContents: host.webContents },
      agentDOM: dom,
    };
    const executor = new ToolExecutor({
      tabPool: { getTab: () => mockTab } as never,
      userRequests: { hasPendingForTab: () => false } as never,
      rateLimiter: { consume: () => ({ allowed: true }) } as never,
      getSettings: () => ({ ai: { permissionMode: "autopilot" } }) as never,
    });

    // Rich DOM (6 controls), includeScreenshot omitted -> 0 capturePage calls
    const rRich = await executor.execute({
      toolCallId: "tc-ax-1",
      sessionId: "session-ax",
      name: "tab_read",
      input: { tabId: "tab-ax-first" },
    });
    expect(rRich.screenshotBase64).toBeUndefined();
    expect(captureSpy).toHaveBeenCalledTimes(0);

    // Sparse DOM (2 controls), includeScreenshot omitted -> auto-captures with reason note
    axCount = 2;
    const rSparse = await executor.execute({
      toolCallId: "tc-ax-2",
      sessionId: "session-ax",
      name: "tab_read",
      input: { tabId: "tab-ax-first" },
    });
    expect(rSparse.screenshotBase64).toBe(Buffer.from("auto-shot").toString("base64"));
    expect(rSparse.output).toContain("[Auto-screenshot attached: sparse_ax]");
    expect(captureSpy).toHaveBeenCalledTimes(1);

    // Explicit includeScreenshot: false overrides sparse_ax auto-capture
    const rSuppressed = await executor.execute({
      toolCallId: "tc-ax-3",
      sessionId: "session-ax",
      name: "tab_read",
      input: { tabId: "tab-ax-first", includeScreenshot: false },
    });
    expect(rSuppressed.screenshotBase64).toBeUndefined();
    expect(captureSpy).toHaveBeenCalledTimes(1);
  });

  it("supports cropped screenshots with fromCrop mapping and Set-of-Mark annotate + mark clicking", async () => {
    const dbg = new HumanControlMockDebugger();
    const evalScripts: string[] = [];
    const origSend = dbg.sendCommand.bind(dbg);
    dbg.sendCommand = async (method, params, sessionId) => {
      if (method === "Runtime.evaluate" && typeof params?.expression === "string") {
        evalScripts.push(params.expression);
        return { result: { value: true } };
      }
      if (method === "Page.createIsolatedWorld") {
        return { executionContextId: 77 };
      }
      return origSend(method, params, sessionId);
    };
    const host = makeAgentDomHost(dbg, () => ({
      elements: [],
      focused: null,
      bodyText: "Game canvas",
      scroll: { x: 0, y: 0, maxX: 0, maxY: 0 },
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
    }));
    const cropSpy = vi.fn((r: { x: number; y: number; width: number; height: number }) => ({
      getSize: () => ({ width: r.width, height: r.height }),
      toJPEG: () => Buffer.from(`crop-${r.x}-${r.y}-${r.width}x${r.height}`),
    }));
    host.webContents.capturePage = vi.fn(async () => ({
      getSize: () => ({ width: 1280, height: 800 }),
      crop: cropSpy,
      toJPEG: () => Buffer.from("full"),
    })) as unknown as typeof host.webContents.capturePage;

    const dom = new AgentDomService(host);
    const mockTab = {
      id: "tab-crop",
      workspaceId: "ws-default",
      currentUrl: "https://example.com/game",
      pageControl: { kind: "agent" as const, agentId: "session-crop" },
      driveForAgent: () => true,
      releaseAgentDrive: () => {},
      isInternalPage: () => false,
      getLastHttpStatus: () => 200,
      getSnapshot: () => ({ title: "Game", url: "https://example.com/game" }),
      view: { webContents: host.webContents },
      agentDOM: dom,
    };
    const executor = new ToolExecutor({
      tabPool: { getTab: () => mockTab } as never,
      userRequests: { hasPendingForTab: () => false } as never,
      rateLimiter: { consume: () => ({ allowed: true }) } as never,
      getSettings: () => ({ ai: { permissionMode: "autopilot" } }) as never,
    });

    await dom.readPage(false);
    const shotRes = await executor.execute({
      toolCallId: "tc-crop-1",
      sessionId: "session-crop",
      name: "tab_screenshot",
      input: {
        tabId: "tab-crop",
        rect: { x: 200, y: 500, width: 600, height: 280 },
        annotate: true,
      },
    });
    expect(shotRes.isError).toBeFalsy();
    expect(cropSpy).toHaveBeenCalledWith({ x: 200, y: 500, width: 600, height: 280 });
    expect(shotRes.output).toContain("[Crop offset: x=200, y=500 (600x280 CSS px)");
    expect(shotRes.output).toContain("#1 @e1 link");
    expect(evalScripts.some((s) => s.includes("__vz-som-overlay") && s.includes("appendChild"))).toBe(true);
    expect(evalScripts.some((s) => s.includes("__vz-som-overlay") && s.includes("remove()"))).toBe(true);

    // Click local pixel inside crop (50, 40) with fromCrop: true -> maps to (250, 540)
    const cropClick = await executor.execute({
      toolCallId: "tc-crop-2",
      sessionId: "session-crop",
      name: "tab_click",
      input: { tabId: "tab-crop", x: 50, y: 40, fromCrop: true },
    });
    expect(cropClick.isError).toBeFalsy();
    expect(cropClick.output).toContain("at (250, 540)");

    // Click via Set-of-Mark badge #1 -> resolves @e1 cleanly
    const markClick = await executor.execute({
      toolCallId: "tc-crop-3",
      sessionId: "session-crop",
      name: "tab_click",
      input: { tabId: "tab-crop", mark: 1 },
    });
    expect(markClick.isError).toBeFalsy();
    expect(markClick.output).toContain("Clicked @e1");
    expect(markClick.output).toContain("[mark #1]");
  });

  it("persists and self-heals action locators in SQLite across repeated visits", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vz-action-cache-"));
    const db = openVizzardDatabase({ dataDir: tmpDir });
    try {
      expect(normalizeActionCacheUrl("https://app.example.com/issues/4821?tab=comments#top")).toEqual({
        origin: "https://app.example.com",
        pathPattern: "/issues/*",
      });

      const cache = new ActionLocatorCacheStore({ database: db });
      let selectorMode: "old" | "new" = "old";
      const dbg = new HumanControlMockDebugger();
      const host = makeAgentDomHost(dbg, (script) => {
        if (script.includes("const selQ = \"button.old-save\"") && selectorMode === "old") {
          return { found: true, x: 300, y: 200, width: 80, height: 32, label: "Save", matchCount: 1 };
        }
        if (script.includes("const selQ = \"button.new-save\"") && selectorMode === "new") {
          return { found: true, x: 320, y: 210, width: 90, height: 34, label: "Save Changes", matchCount: 1 };
        }
        if (script.includes("const selQ = \"button.old-save\"") && selectorMode === "new") {
          return { found: false, matchCount: 0, x: 0, y: 0, width: 0, height: 0, label: "" };
        }
        return {
          elements: [],
          focused: null,
          bodyText: "Issue editor",
          scroll: { x: 0, y: 0, maxX: 0, maxY: 0 },
          viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
        };
      });
      const dom = new AgentDomService(host);
      let currentUrl = "https://app.example.com/issues/4821";
      const mockTab = {
        id: "tab-cache",
        workspaceId: "ws-default",
        get currentUrl() {
          return currentUrl;
        },
        pageControl: { kind: "agent" as const, agentId: "session-cache" },
        driveForAgent: () => true,
        releaseAgentDrive: () => {},
        isInternalPage: () => false,
        getLastHttpStatus: () => 200,
        getSnapshot: () => ({ title: "Issue", url: currentUrl }),
        view: { webContents: host.webContents },
        agentDOM: dom,
      };
      const executor = new ToolExecutor({
        tabPool: { getTab: () => mockTab } as never,
        userRequests: { hasPendingForTab: () => false } as never,
        rateLimiter: { consume: () => ({ allowed: true }) } as never,
        getSettings: () => ({ ai: { permissionMode: "autopilot" } }) as never,
      });
      executor.configureRuntimeAdapters({ actionCache: cache });

      // 1. First click saves validated selector into SQLite under /issues/*
      const first = await executor.execute({
        toolCallId: "tc-ac-1",
        sessionId: "session-cache",
        name: "tab_click",
        input: { tabId: "tab-cache", intent: "save issue", selector: "button.old-save" },
      });
      expect(first.isError).toBeFalsy();
      expect(cache.get("https://app.example.com/issues/9912", "save issue", "click")?.selector).toBe("button.old-save");

      // 2. Repeat visit on a different record ID hits SQLite cache using intent alone
      currentUrl = "https://app.example.com/issues/9912";
      const hit = await executor.execute({
        toolCallId: "tc-ac-2",
        sessionId: "session-cache",
        name: "tab_click",
        input: { tabId: "tab-cache", intent: "save issue" },
      });
      expect(hit.isError).toBeFalsy();
      expect(hit.output).toContain("[Action cache hit]");
      expect(cache.get(currentUrl, "save issue", "click")?.hits).toBe(1);

      // 3. Site changes selector -> self-heals via fallback selector and updates SQLite cache
      selectorMode = "new";
      const healed = await executor.execute({
        toolCallId: "tc-ac-3",
        sessionId: "session-cache",
        name: "tab_click",
        input: { tabId: "tab-cache", intent: "save issue", selector: "button.new-save" },
      });
      expect(healed.isError).toBeFalsy();
      expect(healed.output).toContain("[Action cache healed]");
      const updated = cache.get(currentUrl, "save issue", "click");
      expect(updated?.selector).toBe("button.new-save");
      expect(updated?.consecutiveFailures).toBe(0);
    } finally {
      db.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
