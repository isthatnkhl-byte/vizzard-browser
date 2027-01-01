import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { AgentDomService, type AgentDomHost } from "../electron/main/browser/agentDom";

function makeFakeHost(overrides?: {
  executeJs?: (code: string) => unknown;
  cdpOverrides?: Record<string, unknown>;
}) {
  const clicks: Array<{ x: number; y: number }> = [];
  const domFallbacks: number[] = [];
  const scrollAligns: Array<string | undefined> = [];
  const cursorMoves: Array<{ x: number; y: number; clicking?: boolean }> = [];

  const fakeCdp = {
    isAttached: () => true,
    getActiveDialog: () => null,
    getViewportSize: async () => [1280, 720] as [number, number],
    getViewportMetrics: async () => ({ width: 1280, height: 720, dpr: 1 }),
    scrollIntoViewAndGetBox: vi.fn(async (_id: number, opts?: { align?: string }) => {
      scrollAligns.push(opts?.align);
      return { x: 400, y: 300, width: 120, height: 44, centerX: 460, centerY: 322 };
    }),
    findClickablePointForBackendNode: vi.fn(async () => ({
      isClickable: true,
      x: 460,
      y: 322,
      location: "center",
      isContentEditable: false,
      label: "Submit",
    })),
    clickAndFocusBackendNodeFallback: vi.fn(async (id: number) => {
      domFallbacks.push(id);
      return { clicked: true, label: "Submit" };
    }),
    ensureBackendNodeFocused: vi.fn(async () => {}),
    dispatchTrustedMouseClick: vi.fn(async (x: number, y: number) => {
      clicks.push({ x, y });
      return {};
    }),
    resolveControlsAtPoint: vi.fn(async () => ({ controls: [] })),
    ...(overrides?.cdpOverrides ?? {}),
  };

  const host = {
    id: "tab-test",
    agentOperations: {
      getGeneration: () => 1,
      run: async <T>(_rev: number, fn: () => Promise<T>): Promise<T> => fn(),
    },
    isControlActiveForAgent: () => true,
    getViewportBounds: () => ({ width: 1280, height: 720 }),
    webContents: {
      isDestroyed: () => false,
      getURL: () => "https://example.com/app",
      getTitle: () => "Example App",
      executeJavaScript: vi.fn(async (code: string) => overrides?.executeJs?.(code) ?? null),
    },
    setAgentCursor: vi.fn((pos: { x: number; y: number; clicking?: boolean } | null) => {
      if (pos) cursorMoves.push({ x: pos.x, y: pos.y, clicking: pos.clicking });
    }),
    getControlPopupPos: () => null,
  } as unknown as AgentDomHost;

  const bridge = new AgentDomService(host);
  (bridge as unknown as { cdp: unknown }).cdp = fakeCdp;
  // Seed a live @e1 ref backed by backendNodeId 101
  (
    bridge as unknown as {
      refs: Map<string, Record<string, unknown>>;
      snapshotVersion: number;
      resolveAndValidateTarget: (id: string) => Promise<Record<string, unknown>>;
    }
  ).resolveAndValidateTarget = async () => ({
    ref: "@e1",
    role: "button",
    name: "",
    backendNodeId: 101,
    frameId: "main",
  });

  return { bridge, fakeCdp, clicks, domFallbacks, scrollAligns, cursorMoves };
}

describe("Click Guard, Multi-Alignment Sticky-Header Avoidance, DOM Fallback & Off-Viewport Auto-Scroll", () => {
  it("slides out from behind a sticky header by cycling alignments (undefined -> center -> start)", async () => {
    let probeCall = 0;
    const { bridge, clicks, scrollAligns } = makeFakeHost({
      cdpOverrides: {
        findClickablePointForBackendNode: vi.fn(async (_id: number, opts?: { dispatchPoint?: { x: number; y: number } }) => {
          if (opts?.dispatchPoint) {
            return { isClickable: true, x: opts.dispatchPoint.x, y: opts.dispatchPoint.y, location: "dispatch-point" };
          }
          probeCall += 1;
          if (probeCall <= 2) {
            return {
              isClickable: false,
              x: null,
              y: null,
              location: null,
              blocker: '<header "Top Nav">',
              blockerInteractive: true,
            };
          }
          return { isClickable: true, x: 510, y: 180, location: "center", label: "Next Question" };
        }),
      },
    });

    const res = await bridge.clickElement("@e1");
    expect(res.success).toBe(true);
    expect(res.message).toContain('"Next Question"');
    expect(scrollAligns).toEqual([undefined, "center", "start"]);
    expect(clicks).toEqual([{ x: 510, y: 180 }]);
  });

  it("aborts stale coordinate when element shifts during cursor animation and retries cleanly on fresh point", async () => {
    let attempt = 0;
    const { bridge, clicks } = makeFakeHost({
      cdpOverrides: {
        findClickablePointForBackendNode: vi.fn(async (_id: number, opts?: { dispatchPoint?: { x: number; y: number } }) => {
          if (opts?.dispatchPoint) {
            // First attempt: element shifted right before dispatch!
            if (opts.dispatchPoint.y === 322) {
              return { isClickable: false, x: null, y: null, location: null, blocker: "shifted" };
            }
            return { isClickable: true, x: opts.dispatchPoint.x, y: opts.dispatchPoint.y, location: "dispatch-point" };
          }
          attempt += 1;
          if (attempt === 1) {
            return { isClickable: true, x: 460, y: 322, location: "center", label: "Answer A" };
          }
          return { isClickable: true, x: 460, y: 410, location: "center", label: "Answer A" };
        }),
      },
    });

    const res = await bridge.clickElement("@e1");
    expect(res.success).toBe(true);
    // MUST NOT have clicked the stale (460, 322) point — only the re-verified (460, 410) point!
    expect(clicks).toEqual([{ x: 460, y: 410 }]);
  });

  it("uses guarded DOM click+focus fallback for non-interactive decorative overlays, but refuses interactive blockers", async () => {
    // Case A: decorative non-interactive overlay -> safe DOM click fallback
    const { bridge: bridgeDeco, clicks: clicksDeco, domFallbacks } = makeFakeHost({
      cdpOverrides: {
        findClickablePointForBackendNode: vi.fn(async () => ({
          isClickable: false,
          x: null,
          y: null,
          location: null,
          blocker: "<span.ripple>",
          blockerInteractive: false,
          label: "Play Quiz",
        })),
      },
    });
    const resDeco = await bridgeDeco.clickElement("@e1");
    expect(resDeco.success).toBe(true);
    expect(domFallbacks).toEqual([101]);
    expect(clicksDeco.length).toBe(0);

    // Case B: interactive modal/drawer button covering target -> MUST refuse (never misfire!)
    const { bridge: bridgeBlocked, clicks: clicksBlocked, domFallbacks: fbBlocked } = makeFakeHost({
      cdpOverrides: {
        findClickablePointForBackendNode: vi.fn(async () => ({
          isClickable: false,
          x: null,
          y: null,
          location: null,
          blocker: '<button "Close settings">',
          blockerInteractive: true,
          label: "Skip",
        })),
      },
    });
    const resBlocked = await bridgeBlocked.clickElement("@e1");
    expect(resBlocked.success).toBe(false);
    expect(resBlocked.message).toContain("Close settings");
    expect(clicksBlocked.length).toBe(0);
    expect(fbBlocked.length).toBe(0);
  });

  it("auto-scrolls off-viewport coordinates in clickAtAbsolute before moving cursor and clicking", async () => {
    const { bridge, clicks } = makeFakeHost({
      executeJs: (code: string) => {
        if (code.includes("window.scrollTo")) {
          // Simulates scrolling down by 840px so y=1200 becomes viewport y=360
          return { dx: 0, dy: 840 };
        }
        return { snapped: false };
      },
    });

    const res = await bridge.clickAtAbsolute(500, 1200);
    expect(res.success).toBe(true);
    expect(res.message).toContain("auto-scrolled");
    expect(clicks).toEqual([{ x: 500, y: 360 }]);
  });

  it("contains zero syntax errors in injected cdpSession Runtime.callFunctionOn scripts and zero external brand leaks", () => {
    const cdpSrc = fs.readFileSync(
      path.resolve("electron/main/browser/cdpSession.ts"),
      "utf8",
    );
    const agentDomSrc = fs.readFileSync(
      path.resolve("electron/main/browser/agentDom.ts"),
      "utf8",
    );
    const disallowedBrand = ["straw", "berry"].join("");
    const disallowedShort = ["st", "rw"].join("");
    expect(cdpSrc.toLowerCase()).not.toContain(disallowedBrand);
    expect(agentDomSrc.toLowerCase()).not.toContain(disallowedBrand);
    expect(cdpSrc).not.toContain(disallowedShort);
    expect(agentDomSrc).not.toContain(disallowedShort);

    // Verify the 4 newly added functionDeclaration blocks compile cleanly as valid JS
    const declMatches = [...cdpSrc.matchAll(/functionDeclaration:\s*`((?:async\s+)?function\([\s\S]*?\n\s*\})`(?=,)/g)];
    expect(declMatches.length).toBeGreaterThanOrEqual(4);
    for (const m of declMatches) {
      const fnSource = m[1]!.replace(/\\\\/g, "\\");
      expect(() => new Function(`return (${fnSource});`)).not.toThrow();
    }
  });
});
