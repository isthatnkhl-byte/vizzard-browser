import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { TabOperationsGuard } from "../electron/main/core/tabOperations";
import { AgentDomService } from "../electron/main/browser/agentDom";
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
});
