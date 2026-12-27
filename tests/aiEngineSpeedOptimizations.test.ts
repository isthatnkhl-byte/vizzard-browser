import { describe, expect, it, vi } from "vitest";
import { AiAgentLoop, selectStepModelConfig } from "../electron/main/agent/aiLoop";
import { collapseSupersededTabSnapshots } from "../electron/main/agent/contextBudget";
import { resolveModelSpec } from "../electron/main/agent/modelCatalog";
import {
  appendDynamicSuffixToGeminiContents,
  appendDynamicSuffixToOpenAIMessages,
  attachAnthropicToolsCacheControl,
  collectStreamedTurn,
  enforceAnthropicCacheBreakpointLimit,
  getCloudKeepAliveDispatcher,
  streamAnthropicTurn,
  streamGeminiTurn,
  streamOpenAiChatTurn,
} from "../electron/main/agent/models";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import { ToolExecutor } from "../electron/main/agent/toolExecutor";
import { UserRequestsManager } from "../electron/main/agent/userRequests";
import { AgentDomService } from "../electron/main/browser/agentDom";
import {
  shouldDisableBackgroundThrottling,
  type TabPoolManager,
} from "../electron/main/browser/tabManager";
import { TabOperationsGuard } from "../electron/main/core/tabOperations";
import type { BrowserSettings } from "../shared/types";

function makeSettings(provider: "openai" | "anthropic" | "gemini" = "openai"): BrowserSettings {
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
    vpn: {
      enabled: false,
      mode: "system",
      killSwitch: false,
      webrtcStrict: false,
      torBridgeMode: "none",
      antiFingerprint: false,
      autoOnionRedirect: false,
      profiles: [],
    },
    ai: {
      provider,
      apiKey: "test-key",
      model:
        provider === "anthropic"
          ? "claude-sonnet-4-5"
          : provider === "gemini"
            ? "gemini-2.5-flash"
            : "gpt-4o-mini",
      effort: "off",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: false,
    },
  } as unknown as BrowserSettings;
}

function sseResponse(payload: string): Response {
  return new Response(payload, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("AI Engine Speed Optimizations (Items 1-4)", () => {
  it("1. keeps OpenAI and Gemini system prefixes byte-identical when dynamic suffix changes, and freezes turnTimeIso across steps", async () => {
    const oaiBodies: Array<Record<string, unknown>> = [];
    const oaiFetch: typeof fetch = async (_url, init) => {
      oaiBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return sseResponse(
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      );
    };

    const oaiAi = makeSettings("openai").ai;
    const oaiSpec = resolveModelSpec(oaiAi);
    for (const suffix of ["<browser_context>Step 1 URL A</browser_context>", "<browser_context>Step 2 URL B</browser_context>"]) {
      await collectStreamedTurn(
        streamOpenAiChatTurn({
          ai: oaiAi,
          spec: oaiSpec,
          systemText: "STATIC_RULES",
          ownerContextText: "OWNER_CTX",
          systemDynamicSuffix: suffix,
          turns: [{ role: "user", text: "Go" }],
          tools: [],
          fetchFn: oaiFetch,
        }),
      );
    }
    const oaiMsgs0 = oaiBodies[0]!.messages as Array<{ role: string; content: string }>;
    const oaiMsgs1 = oaiBodies[1]!.messages as Array<{ role: string; content: string }>;
    expect(oaiMsgs0[0]).toEqual(oaiMsgs1[0]);
    expect(oaiMsgs0[0]!.content).toBe("STATIC_RULES\nOWNER_CTX");
    expect(oaiMsgs1[1]!.content).toContain("Step 2 URL B");

    // Trailing tool message gets separate trailing user context message
    const withTool = appendDynamicSuffixToOpenAIMessages(
      [
        { role: "system", content: "S" },
        { role: "tool", tool_call_id: "c1", content: "done" },
      ],
      "DYN",
    );
    expect(withTool.at(-1)).toEqual({ role: "user", content: "DYN" });

    // Gemini systemInstruction stays strictly invariant across changing dynamic suffixes
    const gemBodies: Array<Record<string, unknown>> = [];
    const gemFetch: typeof fetch = async (_url, init) => {
      gemBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return sseResponse(
        'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n',
      );
    };
    const gemAi = makeSettings("gemini").ai;
    const gemSpec = resolveModelSpec(gemAi);
    for (const suffix of ["<browser_context>A</browser_context>", "<browser_context>B</browser_context>"]) {
      await collectStreamedTurn(
        streamGeminiTurn({
          ai: gemAi,
          spec: gemSpec,
          systemText: "STATIC_RULES",
          ownerContextText: "OWNER_CTX",
          systemDynamicSuffix: suffix,
          turns: [{ role: "user", text: "Hi" }],
          tools: [],
          fetchFn: gemFetch,
        }),
      );
    }
    expect(gemBodies[0]!.systemInstruction).toEqual(gemBodies[1]!.systemInstruction);
    expect(JSON.stringify(gemBodies[0]!.systemInstruction)).not.toContain("<browser_context>");
    expect(JSON.stringify(gemBodies[1]!.contents)).toContain("<browser_context>B</browser_context>");
    expect(
      appendDynamicSuffixToGeminiContents([{ role: "model", parts: [{ text: "x" }] }], "DYN").at(
        -1,
      ),
    ).toEqual({ role: "user", parts: [{ text: "DYN" }] });

    // AiAgentLoop freezes turnTimeIso to minute precision across steps in the same turn
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    const tabPool = {
      listTabs: () => [],
      getActiveTabId: () => null,
      setCompanionActivity: () => {},
    } as unknown as TabPoolManager;
    const toolExecutor = new ToolExecutor({
      tabPool,
      userRequests,
      rateLimiter,
      getSettings: () => makeSettings("openai"),
    });
    const loop = new AiAgentLoop({
      tabPool,
      toolExecutor,
      rateLimiter,
      getSettings: () => makeSettings("openai"),
      onStateChanged: () => {},
    });

    const suffixes: string[] = [];
    let step = 0;
    vi.spyOn(
      loop as unknown as { callProvider: (...args: unknown[]) => Promise<unknown> },
      "callProvider",
    ).mockImplementation(async (_ai, _sys, _owner, dyn) => {
      step += 1;
      suffixes.push(String(dyn ?? ""));
      if (step === 1) {
        await new Promise((r) => setTimeout(r, 40));
        return { text: "", toolCalls: [{ id: "tl-1", name: "tab_list", input: {} }] };
      }
      return { text: "Done", toolCalls: [] };
    });

    await loop.sendUserMessage("Check tabs");
    const t0 = /Current local time: ([^\n]+)/.exec(suffixes[0]!)?.[1];
    const t1 = /Current local time: ([^\n]+)/.exec(suffixes[1]!)?.[1];
    expect(t0).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00Z$/);
    expect(t1).toBe(t0);
    expect(suffixes[0]!.indexOf("Open tabs:")).toBeLessThan(
      suffixes[0]!.indexOf("Current local time:"),
    );
  });

  it("2. caches Anthropic tool definitions on the last tool and enforces the 4-breakpoint cap", async () => {
    const cachedTools = attachAnthropicToolsCacheControl(
      [
        { name: "a", description: "first", input_schema: { type: "object", properties: {} } },
        { name: "b", description: "second", input_schema: { type: "object", properties: {} } },
      ],
      "long",
    ) as Array<Record<string, unknown>>;
    expect(cachedTools[0]!.cache_control).toBeUndefined();
    expect(cachedTools[1]!.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });

    const overLimit = {
      tools: [{ name: "t", cache_control: { type: "ephemeral", ttl: "1h" } }],
      system: [
        { type: "text", text: "L1", cache_control: { type: "ephemeral", ttl: "1h" } },
        { type: "text", text: "L2", cache_control: { type: "ephemeral", ttl: "1h" } },
      ],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "owner", cache_control: { type: "ephemeral", ttl: "1h" } },
            { type: "text", text: "rolling", cache_control: { type: "ephemeral" } },
          ],
        },
      ],
    };
    enforceAnthropicCacheBreakpointLimit(overLimit, 4);
    const countAll = (b: typeof overLimit) =>
      b.tools.filter((t) => t.cache_control).length +
      b.system.filter((s) => s.cache_control).length +
      b.messages.flatMap((m) => m.content).filter((c) => c.cache_control).length;
    expect(countAll(overLimit)).toBe(4);
    expect(overLimit.tools[0]!.cache_control).toBeDefined();
    expect(overLimit.system[0]!.cache_control).toBeDefined();
    expect(overLimit.messages[0]!.content[1]!.cache_control).toBeUndefined();

    // Live streamAnthropicTurn payload verification
    let sentBody: Record<string, unknown> | undefined;
    const antFetch: typeof fetch = async (_url, init) => {
      sentBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return sseResponse(
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n' +
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
      );
    };
    await collectStreamedTurn(
      streamAnthropicTurn({
        ai: makeSettings("anthropic").ai,
        spec: resolveModelSpec(makeSettings("anthropic").ai),
        systemText: "Layer1",
        ownerContextText: "Layer2",
        systemDynamicSuffix: "Layer3",
        cacheRetention: "long",
        stableCache: { owner: "Layer2", stable: ["stable-prefix"] },
        moveOwnerFirst: true,
        turns: [
          { role: "user", text: "stable-prefix tail" },
          { role: "user", text: "Layer2" },
        ],
        tools: [
          { name: "tab_list", description: "list", parameters: { type: "object", properties: {} } },
          { name: "tab_read", description: "read", parameters: { type: "object", properties: {} } },
        ],
        fetchFn: antFetch,
      }),
    );
    const bodyTools = sentBody?.tools as Array<Record<string, unknown>>;
    const bodySystem = sentBody?.system as Array<Record<string, unknown>>;
    const bodyMessages = sentBody?.messages as Array<{ content: Array<Record<string, unknown>> }>;
    expect(bodyTools[0]!.cache_control).toBeUndefined();
    expect(bodyTools[1]!.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    const totalBreakpoints =
      bodyTools.filter((t) => t.cache_control).length +
      bodySystem.filter((s) => s.cache_control).length +
      bodyMessages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.cache_control).length;
    expect(totalBreakpoints).toBeLessThanOrEqual(4);
  });

  it("3. does not block next LLM step on mid-loop preview screenshots while still awaiting final preview", async () => {
    let previewCalls = 0;
    const captureDelayMs = 260;
    const fakeTab = {
      id: "tab-fast",
      workspaceId: "ws-default",
      currentUrl: "https://example.com/",
      pageControl: { kind: "agent", agentId: "chat-test" },
      isInternalPage: () => false,
      getSnapshot: () => ({
        id: "tab-fast",
        title: "Example",
        url: "https://example.com/",
        effectiveMode: "agent",
      }),
      driveForAgent: () => true,
      agentDOM: {
        clickElement: async () => ({ ok: true, summary: "Clicked" }),
        captureScreenshotWithHiddenFallback: async () => {
          previewCalls += 1;
          await new Promise((r) => setTimeout(r, captureDelayMs));
          return { base64: `SHOT_${previewCalls}`, width: 800, height: 600 };
        },
      },
    };
    const tabPool = {
      listTabs: () => [fakeTab],
      getTab: (id: string) => (id === "tab-fast" ? fakeTab : undefined),
      getActiveTabId: () => "tab-fast",
      setCompanionActivity: () => {},
    } as unknown as TabPoolManager;
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    const toolExecutor = new ToolExecutor({
      tabPool,
      userRequests,
      rateLimiter,
      getSettings: () => makeSettings("openai"),
    });
    let toolDoneAt = 0;
    let step2StartAt = 0;
    let step = 0;
    vi.spyOn(toolExecutor, "execute").mockImplementation(async () => {
      toolDoneAt = Date.now();
      return { output: "Clicked @e1" };
    });

    const loop = new AiAgentLoop({
      tabPool,
      toolExecutor,
      rateLimiter,
      getSettings: () => makeSettings("openai"),
      onStateChanged: () => {},
    });

    vi.spyOn(
      loop as unknown as { callProvider: (...args: unknown[]) => Promise<unknown> },
      "callProvider",
    ).mockImplementation(async () => {
      step += 1;
      if (step === 1) {
        return {
          text: "",
          toolCalls: [{ id: "c1", name: "tab_click", input: { tabId: "tab-fast", elementId: "@e1" } }],
        };
      }
      step2StartAt = Date.now();
      return { text: "All done", toolCalls: [] };
    });

    await loop.sendUserMessage("Click button on tab-fast");

    expect(step).toBe(2);
    // Mid-loop preview must NOT have blocked step 2 for the 260ms capture latency
    expect(step2StartAt - toolDoneAt).toBeLessThan(120);
    // Turn-end awaited final preview so the redirect screenshot card is populated
    expect(previewCalls).toBeGreaterThanOrEqual(1);
    const lastMsg = loop.getState().messages.at(-1);
    expect(lastMsg?.tabPreview?.screenshotDataUrl).toContain("SHOT_");
  });

  it("4. runs readPage AXTree and DOM snapshot concurrently after masking sensitive fields", async () => {
    const order: string[] = [];
    const fakeCdp = {
      isAttached: () => true,
      ensureAttached: async () => {},
      maskSensitiveDom: async () => {
        order.push("mask_start");
        await new Promise((r) => setTimeout(r, 15));
        order.push("mask_done");
      },
      unmaskSensitiveDom: async () => {},
      restoreSensitiveDom: async () => {},
      fetchAllAccessibilityTrees: async () => {
        order.push("ax_start");
        await new Promise((r) => setTimeout(r, 140));
        order.push("ax_done");
        return [
          {
            frameId: "main",
            loaderId: "l1",
            nodes: [
              {
                nodeId: "1",
                backendDOMNodeId: 10,
                role: { value: "button" },
                name: { value: "Go" },
              },
            ],
          },
        ];
      },
      querySelectorBackendNode: async () => {
        order.push("scope_start");
        await new Promise((r) => setTimeout(r, 80));
        order.push("scope_done");
        return 10;
      },
      getViewportSize: async () => [1280, 800] as [number, number],
      getBoxForBackendNode: async () => null,
      getActiveDialog: () => null,
      send: async () => ({}),
    };

    const fakeWc = {
      isDestroyed: () => false,
      getURL: () => "https://example.com/",
      getTitle: () => "Example",
      executeJavaScript: async (expr: string) => {
        if (expr.startsWith("([Math.round(window.innerWidth")) return [1280, 800];
        order.push("dom_start");
        await new Promise((r) => setTimeout(r, 140));
        order.push("dom_done");
        return {
          elements: [],
          bodyText: "Hello",
          scroll: { x: 0, y: 0, maxX: 0, maxY: 0 },
          viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
        };
      },
    };

    const dom = new AgentDomService({
      id: "tab-par",
      webContents: fakeWc as never,
      agentOperations: new TabOperationsGuard(),
      isControlActiveForAgent: () => true,
      getViewportBounds: () => ({ width: 1280, height: 800 }),
      setAgentCursor: () => {},
    });
    (dom as unknown as { cdp: unknown }).cdp = fakeCdp;

    const t0 = Date.now();
    const res = await dom.readPage(false);
    const elapsedMs = Date.now() - t0;

    expect(res.url).toBe("https://example.com/");
    expect(order.indexOf("mask_done")).toBeLessThan(order.indexOf("ax_start"));
    expect(order.indexOf("mask_done")).toBeLessThan(order.indexOf("dom_start"));
    // Both 140ms calls run in parallel (~155ms total including 15ms mask), well under serial ~295ms
    expect(elapsedMs).toBeLessThan(240);

    // Also verify scoped selector runs querySelectorBackendNode concurrently with AXTree + DOM
    order.length = 0;
    const t1 = Date.now();
    await dom.readPage(false, undefined, { selector: "#main" });
    const scopedElapsedMs = Date.now() - t1;
    expect(order).toContain("scope_start");
    expect(scopedElapsedMs).toBeLessThan(240);
  });

  it("5. caches MCP connections per turn and exposes a singleton cloud keep-alive dispatcher lookup", async () => {
    const firstDisp = getCloudKeepAliveDispatcher();
    const secondDisp = getCloudKeepAliveDispatcher();
    expect(secondDisp).toBe(firstDisp);

    const listConnections = vi.fn(async () => []);
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    const tabPool = {
      listTabs: () => [],
      getActiveTabId: () => null,
      setCompanionActivity: () => {},
    } as unknown as TabPoolManager;
    const toolExecutor = new ToolExecutor({
      tabPool,
      userRequests,
      rateLimiter,
      getSettings: () => makeSettings("openai"),
    });
    const loop = new AiAgentLoop({
      tabPool,
      toolExecutor,
      rateLimiter,
      getSettings: () => makeSettings("openai"),
      integrations: {
        listConnectedServers: async () => [],
        listConnections,
        listTools: async () => [],
        callTool: async () => ({}),
        close: async () => {},
      },
      onStateChanged: () => {},
    });

    let step = 0;
    vi.spyOn(
      loop as unknown as { callProvider: (...args: unknown[]) => Promise<unknown> },
      "callProvider",
    ).mockImplementation(async () => {
      step += 1;
      if (step <= 2) {
        return { text: "", toolCalls: [{ id: `tl-${step}`, name: "tab_list", input: {} }] };
      }
      return { text: "Done", toolCalls: [] };
    });

    await loop.sendUserMessage("List tabs repeatedly");
    expect(step).toBe(3);
    // 3 LLM steps inside 1 turn -> listConnections called only ONCE
    expect(listConnections).toHaveBeenCalledTimes(1);

    // Next user turn fetches fresh connections once
    await loop.sendUserMessage("Check again");
    expect(listConnections).toHaveBeenCalledTimes(2);
  });

  it("6. applies safe tiered routing, collapses superseded same-tab snapshots, and selectively throttles idle tabs", () => {
    const baseAi = { ...makeSettings("openai").ai, effort: "high" as const };
    const efforts = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

    // Step 0 keeps primary model and effort
    expect(selectStepModelConfig(baseAi, [...efforts], { step: 0 }).model).toBe(baseAi.model);
    expect(selectStepModelConfig(baseAi, [...efforts], { step: 0 }).effort).toBe("high");

    // Routine error-free follow-up step lowers effort without switching model (keeps KV cache warm)
    const light = selectStepModelConfig(baseAi, [...efforts], {
      step: 1,
      previousStepRoutineOk: true,
    });
    expect(light.model).toBe(baseAi.model);
    expect(light.effort).toBe("low");

    // Explicit fastModel swaps model + lowers effort
    const withFast = selectStepModelConfig(
      { ...baseAi, fastModel: "gpt-4.1-mini" },
      [...efforts],
      { step: 1, previousStepRoutineOk: true },
    );
    expect(withFast.model).toBe("gpt-4.1-mini");

    // Error or explicit max effort escalates back to full primary config
    expect(
      selectStepModelConfig(baseAi, [...efforts], {
        step: 1,
        previousStepRoutineOk: true,
        previousStepHadError: true,
      }),
    ).toBe(baseAi);
    const maxAi = { ...baseAi, effort: "max" as const };
    expect(
      selectStepModelConfig(maxAi, [...efforts], { step: 1, previousStepRoutineOk: true }),
    ).toBe(maxAi);

    // Superseded snapshot pruning collapses old tab-a read while keeping tab-b and newest tab-a read
    const bigA1 = "A1".repeat(300);
    const bigB = "BB".repeat(300);
    const bigA2 = "A2".repeat(300);
    const { turns: collapsed, collapsedCount } = collapseSupersededTabSnapshots([
      {
        role: "assistant",
        text: "",
        toolCalls: [
          { id: "r-a1", name: "tab_read", input: { tabId: "tab-a" } },
          { id: "r-b", name: "tab_read", input: { tabId: "tab-b" } },
        ],
      },
      {
        role: "user",
        text: "",
        toolResults: [
          { id: "r-a1", name: "tab_read", output: bigA1 },
          { id: "r-b", name: "tab_read", output: bigB },
        ],
      },
      {
        role: "assistant",
        text: "",
        toolCalls: [{ id: "nav-a", name: "tab_navigate", input: { tabId: "tab-a", url: "https://x.test" } }],
      },
      {
        role: "user",
        text: "",
        toolResults: [{ id: "nav-a", name: "tab_navigate", output: "Navigated" }],
      },
      {
        role: "assistant",
        text: "",
        toolCalls: [{ id: "r-a2", name: "tab_read", input: { tabId: "tab-a" } }],
      },
      {
        role: "user",
        text: "",
        toolResults: [{ id: "r-a2", name: "tab_read", output: bigA2 }],
      },
    ]);
    expect(collapsedCount).toBe(1);
    expect(collapsed[1]!.toolResults![0]!.output).toContain("superseded");
    expect(collapsed[1]!.toolResults![1]!.output).toBe(bigB);
    expect(collapsed[5]!.toolResults![0]!.output).toBe(bigA2);

    // Selective background throttling
    expect(
      shouldDisableBackgroundThrottling({
        visible: false,
        inPip: false,
        audible: false,
        agentControlled: false,
        loading: false,
      }),
    ).toBe(false);
    expect(
      shouldDisableBackgroundThrottling({
        visible: false,
        inPip: false,
        audible: true,
        agentControlled: false,
        loading: false,
      }),
    ).toBe(true);
    expect(
      shouldDisableBackgroundThrottling({
        visible: false,
        inPip: false,
        audible: false,
        agentControlled: true,
        loading: false,
      }),
    ).toBe(true);
    expect(
      shouldDisableBackgroundThrottling({
        visible: true,
        inPip: false,
        audible: false,
        agentControlled: false,
        loading: false,
      }),
    ).toBe(true);
  });
});
