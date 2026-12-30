import { describe, expect, it } from "vitest";
import { AiAgentLoop } from "../electron/main/agent/aiLoop";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import type { ToolExecutor } from "../electron/main/agent/toolExecutor";
import type { TabPoolManager } from "../electron/main/browser/tabManager";
import { INCOGNITO_WORKSPACE_ID, type BrowserSettings } from "../shared/types";
import { shouldUseStrictWebRtc, applyTabWebRtcPolicy } from "../electron/main/network/leakGuard";

describe("Dynamic 10s retry on mid-task rate limits & sudden stops", () => {
  it("retries Gemini HTTP 429 RESOURCE_EXHAUSTED in-place after a committed tool call without replaying the tool", async () => {
    const settings = {
      theme: "light",
      searchEngine: "duckduckgo",
      ai: {
        provider: "gemini",
        model: "gemini-2.5-flash",
        apiKey: "test-key",
        permissionMode: "autopilot",
        effort: "medium",
      },
    } as unknown as BrowserSettings;
    const rateLimiter = new AgentRateLimiter({
      pushRateAlert: () => {},
      consumeRateAlerts: () => [],
      getAgentVisits: () => [],
      pushAgentVisit: () => {},
    } as never);
    const minimalPool = {
      getActiveTabId: () => null,
      listTabs: () => [],
      getActiveTab: () => null,
      getTabs: () => [],
      getAllTabs: () => [],
      getTab: () => null,
      setCompanionActivity: () => {},
    } as unknown as TabPoolManager;

    let toolCallsExecuted = 0;
    const minimalExecutor = {
      clearCache: () => {},
      execute: async () => {
        toolCallsExecuted += 1;
        return { output: "Clicked Start Test" };
      },
    } as unknown as ToolExecutor;

    const loop = new AiAgentLoop({
      tabPool: minimalPool,
      toolExecutor: minimalExecutor,
      rateLimiter,
      getSettings: () => settings,
      onStateChanged: () => {},
    });

    const origCall = (loop as unknown as { callProvider: (...args: unknown[]) => Promise<unknown> }).callProvider;
    let attempt = 0;
    (loop as unknown as { callProvider: (...args: unknown[]) => Promise<unknown> }).callProvider = async () => {
      attempt += 1;
      if (attempt === 1) {
        return {
          text: "",
          model: "gemini-2.5-flash",
          toolCalls: [{ id: "tc-1", name: "tab_click", input: { tabId: "t1", name: "Start" } }],
        };
      }
      if (attempt === 2) {
        throw new Error(
          "Gemini API HTTP 429: You exceeded your current quota, please check your plan and billing details. (RESOURCE_EXHAUSTED) [request phase: response]",
        );
      }
      if (attempt === 3) {
        throw new Error("socket hang up");
      }
      return {
        text: "Finished cleanly after dynamic retries.",
        model: "gemini-2.5-flash",
        toolCalls: [],
      };
    };

    try {
      await loop.sendUserMessage("Complete typing test", null, { retryDelayMs: 5 });
    } finally {
      (loop as unknown as { callProvider: (...args: unknown[]) => Promise<unknown> }).callProvider = origCall;
    }

    expect(attempt).toBe(4);
    expect(toolCallsExecuted).toBe(1);
    expect(loop.getState().error).toBeUndefined();
    expect(loop.getState().status).toBe("idle");
    expect(loop.getState().messages.some((m) => m.text.includes("Finished cleanly after dynamic retries."))).toBe(true);
  });

  it("allows up to 5 progressive retries before failing on the 6th consecutive drop", async () => {
    const settings = {
      theme: "light",
      searchEngine: "duckduckgo",
      ai: {
        provider: "gemini",
        model: "gemini-2.5-flash",
        apiKey: "test-key",
        permissionMode: "autopilot",
        effort: "medium",
      },
    } as unknown as BrowserSettings;
    const rateLimiter = new AgentRateLimiter({
      pushRateAlert: () => {},
      consumeRateAlerts: () => [],
      getAgentVisits: () => [],
      pushAgentVisit: () => {},
    } as never);
    const minimalPool = {
      getActiveTabId: () => null,
      listTabs: () => [],
      getActiveTab: () => null,
      getTabs: () => [],
      getAllTabs: () => [],
      getTab: () => null,
      setCompanionActivity: () => {},
    } as unknown as TabPoolManager;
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
    });

    let attempt = 0;
    (loop as unknown as { callProvider: (...args: unknown[]) => Promise<unknown> }).callProvider = async () => {
      attempt += 1;
      if (attempt <= 5) {
        throw new Error("Gemini API HTTP 429: RESOURCE_EXHAUSTED");
      }
      return {
        text: "Recovered on retry #5.",
        model: "gemini-2.5-flash",
        toolCalls: [],
      };
    };

    await loop.sendUserMessage("Retry 5 times", null, { retryDelayMs: 1 });
    expect(attempt).toBe(6);
    expect(loop.getState().error).toBeUndefined();
    expect(loop.getState().messages.some((m) => m.text.includes("Recovered on retry #5."))).toBe(true);
  });

  it("does not enforce disable_non_proxied_udp on Discord when VPN and manual proxy are off, while staying strict in Incognito/VPN/Tor", () => {
    const directWithDefaultStrictFlag = {
      proxyMode: "direct" as const,
      proxyRules: "",
      proxyBypassRules: "localhost,127.0.0.1,<local>",
      dohPreset: "system" as const,
      dohCustomUrl: "",
      vpnMode: "off" as const,
      vpnKillSwitch: true,
      vpnWebRtcStrict: true,
      torBridgeMode: "none" as const,
    };
    expect(shouldUseStrictWebRtc("ws-general", directWithDefaultStrictFlag)).toBe(false);
    expect(shouldUseStrictWebRtc(INCOGNITO_WORKSPACE_ID, directWithDefaultStrictFlag)).toBe(true);
    expect(shouldUseStrictWebRtc("ws-general", { ...directWithDefaultStrictFlag, vpnMode: "wireguard" })).toBe(true);
    expect(shouldUseStrictWebRtc("ws-general", { ...directWithDefaultStrictFlag, vpnMode: "tor" })).toBe(true);
    expect(shouldUseStrictWebRtc("ws-general", { ...directWithDefaultStrictFlag, proxyMode: "manual" })).toBe(true);

    let appliedPolicy = "";
    const fakeWc = {
      isDestroyed: () => false,
      setWebRTCIPHandlingPolicy: (p: string) => {
        appliedPolicy = p;
      },
    };
    applyTabWebRtcPolicy(fakeWc, {
      workspaceId: "ws-general",
      networkConfig: directWithDefaultStrictFlag,
      url: "https://discord.com/channels/@me",
    });
    expect(appliedPolicy).toBe("default");
  });
});
