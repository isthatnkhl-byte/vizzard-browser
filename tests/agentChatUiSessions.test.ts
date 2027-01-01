import { describe, expect, it } from "vitest";
import { AiAgentLoop } from "../electron/main/agent/aiLoop";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import { AgentDomService } from "../electron/main/browser/agentDom";
import { TabOperationsGuard } from "../electron/main/core/tabOperations";
import { validateIpcPayload } from "../electron/main/ipc/ipcGatekeeper";
import { resolveCompanionCursorMeta, type AgentCursorState, type ChatLoopState } from "../shared/types";

describe("Companion Chat Sessions & Left Sidebar Chat Switching", () => {
  it("creates, auto-titles, switches, and deletes isolated companion chat sessions", async () => {
    const snapshots: ChatLoopState[] = [];
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const loop = new AiAgentLoop({
      tabPool: { listTabs: () => [], getActiveTabId: () => "tab-1" } as never,
      toolExecutor: { clearCache: () => {} } as never,
      rateLimiter,
      getSettings: () =>
        ({
          ai: {
            provider: "openai",
            model: "gpt-4o",
            apiKey: "",
            includeActiveTabScreenshot: false,
            rateLimiterEnabled: false,
          },
        }) as never,
      onStateChanged: (s) => snapshots.push(s),
    });

    const first = loop.newChat();
    expect(first.sessionId).toMatch(/^chat-/);
    expect(first.sessions?.[0]?.title).toBe("New Chat");

    await loop.sendUserMessage("Compare pricing tiers across my open tabs cleanly");
    const afterPrompt = loop.getState();
    expect(afterPrompt.sessions?.find((s) => s.id === first.sessionId)?.title).toBe(
      "Compare pricing tiers across my open tabs cl...",
    );

    const second = loop.newChat();
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(second.messages).toHaveLength(0);
    expect(second.sessions).toHaveLength(2);

    await loop.sendUserMessage("Summarize release notes");
    expect(loop.selectChat(first.sessionId)).toBe(true);
    expect(loop.getState().sessionId).toBe(first.sessionId);
    expect(loop.getState().messages[0]?.text).toContain("Compare pricing tiers");

    loop.deleteChat(first.sessionId);
    expect(loop.getState().sessionId).toBe(second.sessionId);
    expect(loop.getState().sessions).toHaveLength(1);
    expect(snapshots.length).toBeGreaterThanOrEqual(4);
  });

  it("keeps a live running chat working in the background when opening a new chat or switching chats", async () => {
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const loop = new AiAgentLoop({
      tabPool: { listTabs: () => [], getActiveTabId: () => "tab-1" } as never,
      toolExecutor: { clearCache: () => {} } as never,
      rateLimiter,
      getSettings: () =>
        ({
          ai: {
            provider: "openai",
            model: "gpt-4o",
            apiKey: "",
            includeActiveTabScreenshot: false,
            rateLimiterEnabled: false,
          },
        }) as never,
      onStateChanged: () => {},
    });

    const chatA = loop.newChat();
    const acA = new AbortController();
    // Simulate chatA actively running a live turn
    (loop as unknown as {
      sessionRuns: Map<
        string,
        {
          sessionId: string;
          turnId: string;
          abort: AbortController;
          messages: unknown[];
          pendingSteer: string | null;
          status: string;
        }
      >;
    }).sessionRuns.set(chatA.sessionId, {
      sessionId: chatA.sessionId,
      turnId: "turn-a",
      abort: acA,
      messages: loop.getState().messages,
      pendingSteer: null,
      status: "running",
    });

    // Opening a brand-new chatB must NOT abort chatA, and chatB can send its own message independently!
    const chatB = loop.newChat();
    expect(acA.signal.aborted).toBe(false);
    expect(chatB.sessionId).not.toBe(chatA.sessionId);
    expect(chatB.status).toBe("idle");
    expect(chatB.sessions?.find((s) => s.id === chatA.sessionId)?.status).toBe("running");

    await loop.sendUserMessage("Independent prompt in Chat B");
    expect(acA.signal.aborted).toBe(false);

    // Switching back to chatA restores its live "running" status without stopping it
    expect(loop.selectChat(chatA.sessionId)).toBe(true);
    expect(acA.signal.aborted).toBe(false);
    expect(loop.getState().status).toBe("running");

    // Switching back to chatB and pressing Stop stops ONLY chatB, leaving chatA alive
    expect(loop.selectChat(chatB.sessionId)).toBe(true);
    loop.stop();
    expect(acA.signal.aborted).toBe(false);

    // Stopping all on shutdown aborts chatA cleanly
    loop.stop({ all: true });
    expect(acA.signal.aborted).toBe(true);
  });

  it("validates chat:new, chat:select, and chat:delete IPC payloads cleanly", () => {
    expect(() =>
      validateIpcPayload("chat:new", { openWindow: true, workspaceId: "ws-general" }),
    ).not.toThrow();
    expect(() =>
      validateIpcPayload("chat:select", { sessionId: "chat-123", openWindow: true }),
    ).not.toThrow();
    expect(() =>
      validateIpcPayload("chat:delete", { sessionId: "chat-123" }),
    ).not.toThrow();
    expect(() => validateIpcPayload("chat:select", { sessionId: "" })).toThrow();
    expect(() =>
      validateIpcPayload("chat:delete", { sessionId: "bad\u0000id" }),
    ).toThrow(/control/i);
    expect(() =>
      validateIpcPayload("companion:set-active", { variant: "orin" }),
    ).not.toThrow();
    expect(() =>
      validateIpcPayload("companion:set-active", { variant: "" }),
    ).toThrow();
  });

  it("maps companion variants to cursor colors and auto-syncs cursor movement on click & scroll", async () => {
    expect(resolveCompanionCursorMeta("mira")).toEqual({ name: "Mira", color: "#3b82f6" });
    expect(resolveCompanionCursorMeta("orin")).toEqual({ name: "Orin", color: "#8b5cf6" });
    expect(resolveCompanionCursorMeta("rhea")).toEqual({ name: "Rhea", color: "#2f855a" });

    const cursorEvents: Array<AgentCursorState | null> = [];
    const sentInputs: Array<{ type: string; x?: number; y?: number }> = [];
    const fakeWc = {
      isDestroyed: () => false,
      getURL: () => "https://example.com/",
      sendInputEvent: (ev: { type: string; x?: number; y?: number }) => {
        sentInputs.push(ev);
      },
      debugger: {
        attach: () => {},
        detach: () => {},
        isAttached: () => false,
        on: () => {},
        removeListener: () => {},
        sendCommand: async () => ({}),
      },
    };
    const ops = new TabOperationsGuard();
    const dom = new AgentDomService({
      id: "tab-cursor",
      webContents: fakeWc as never,
      agentOperations: ops,
      isControlActiveForAgent: () => true,
      setAgentCursor: (c) => cursorEvents.push(c),
      getViewportBounds: () => ({ width: 1000, height: 700 }),
    });

    await dom.clickAtAbsolute(320, 240);
    expect(cursorEvents.some((c) => c?.visible && c.x === 320 && c.y === 240 && c.clicking === true)).toBe(true);
    expect(sentInputs.some((i) => i.type === "mouseDown" && i.x === 320 && i.y === 240)).toBe(true);

    cursorEvents.length = 0;
    await dom.scrollSmooth(350);
    expect(cursorEvents.some((c) => c?.visible && c.label === "Scroll down" && c.x === 500 && c.y === 350)).toBe(true);
  });
});
