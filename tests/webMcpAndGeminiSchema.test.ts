import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  buildGeminiContents,
  buildGeminiThinkingConfig,
  collectStreamedTurn,
  sanitizeGeminiParametersSchema,
  streamGeminiTurn,
} from "../electron/main/agent/models";
import {
  AGENT_TOOL_DEFINITIONS,
  EXTERNAL_MCP_TOOL_DEFINITIONS,
} from "../electron/main/agent/toolExecutor";
import { resolveModelSpec } from "../electron/main/agent/modelCatalog";
import {
  buildWebMcpPageBridgeScript,
  discoverTabWebMcpTools,
  formatWebMcpPromptSummary,
  formatWebMcpResultText,
  getWebMcpHostKey,
  invokeTabWebMcpTool,
  validateWebMcpArguments,
  type WebMcpToolDescriptor,
} from "../electron/main/browser/webMcp";

function createWebMcpDomSandbox() {
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  const makeControl = (cfg: {
    tagName: string;
    name: string;
    type?: string;
    required?: boolean;
    min?: string;
    max?: string;
    description?: string;
    options?: string[];
  }) => {
    const attrs = new Map<string, string>();
    attrs.set("name", cfg.name);
    if (cfg.type) attrs.set("type", cfg.type);
    if (cfg.required) attrs.set("required", "");
    if (cfg.min !== undefined) attrs.set("min", cfg.min);
    if (cfg.max !== undefined) attrs.set("max", cfg.max);
    if (cfg.description) attrs.set("toolparamdescription", cfg.description);
    const ctrl: {
      tagName: string;
      value: string;
      checked: boolean;
      getAttribute: (k: string) => string | null;
      hasAttribute: (k: string) => boolean;
      dispatchEvent: () => boolean;
      querySelectorAll: (sel: string) => Array<{ value: string }>;
      closest: () => null;
    } = {
      tagName: cfg.tagName.toUpperCase(),
      value: "",
      checked: false,
      getAttribute: (k: string) => (attrs.has(k) ? attrs.get(k)! : null),
      hasAttribute: (k: string) => attrs.has(k),
      dispatchEvent: () => true,
      querySelectorAll: (sel: string) =>
        sel === "option" && cfg.options
          ? cfg.options.map((v) => ({ value: v }))
          : [],
      closest: () => null,
    };
    return ctrl;
  };

  const formControls = [
    makeControl({ tagName: "input", name: "query", type: "text", required: true, description: "Search term" }),
    makeControl({ tagName: "input", name: "maxPrice", type: "number", min: "10", max: "500" }),
    makeControl({ tagName: "input", name: "nonstop", type: "checkbox" }),
    makeControl({ tagName: "select", name: "cabin", options: ["economy", "business"] }),
  ];

  const formListeners = new Set<(ev: Record<string, unknown>) => void>();
  const formEl: Record<string, unknown> = {
    getAttribute: (k: string) => {
      if (k === "toolname") return "search_flights_form";
      if (k === "tooldescription") return "Search available flights with filters";
      if (k === "method") return "get";
      if (k === "action") return "/flights";
      return null;
    },
    hasAttribute: (k: string) => k === "toolautosubmit",
    querySelectorAll: (sel: string) => {
      if (sel === "input, select, textarea") return formControls;
      const m = /^\[name="([^"]+)"\]$/.exec(sel);
      if (m) return formControls.filter((c) => c.getAttribute("name") === m[1]);
      return [];
    },
    requestSubmit: () => {
      const ev = { target: formEl, bubbles: true, cancelable: true };
      for (const fn of listeners.get("submit") ?? []) fn(ev);
      for (const fn of formListeners) fn(ev);
    },
    addSubmitListener: (fn: (ev: Record<string, unknown>) => void) => formListeners.add(fn),
  };

  const documentObj: Record<string, unknown> = {
    querySelectorAll: (sel: string) => (sel === "form[toolname]" ? [formEl] : []),
    querySelector: (sel: string) =>
      sel.includes('form[toolname="search_flights_form"]') ? formEl : null,
    addEventListener: (name: string, fn: (ev: unknown) => void) => {
      const set = listeners.get(name) ?? new Set();
      set.add(fn);
      listeners.set(name, set);
    },
    removeEventListener: (name: string, fn: (ev: unknown) => void) => {
      listeners.get(name)?.delete(fn);
    },
  };

  const sandbox: Record<string, unknown> = {
    window: undefined,
    document: documentObj,
    navigator: {},
    location: { href: "https://travel.example.com/" },
    Event: class MockEvent {
      type: string;
      bubbles: boolean;
      constructor(type: string, init?: { bubbles?: boolean }) {
        this.type = type;
        this.bubbles = Boolean(init?.bubbles);
      }
    },
    CustomEvent: class MockCustomEvent {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    HTMLInputElement: class {},
    HTMLTextAreaElement: class {},
    HTMLSelectElement: class {},
    AbortController,
    AbortSignal,
    Map,
    Set,
    Promise,
    Object,
    Array,
    Number,
    String,
    Boolean,
    TypeError,
    Error,
    JSON,
    formEl,
    formControls,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = {
    dispatchEvent: () => true,
    HTMLInputElement: sandbox.HTMLInputElement,
    HTMLTextAreaElement: sandbox.HTMLTextAreaElement,
    HTMLSelectElement: sandbox.HTMLSelectElement,
  };
  return vm.createContext(sandbox);
}

describe("WebMCP runtime & Gemini HTTP 400 payload hardening", () => {
  it("eliminates schema-less nested OBJECT nodes and omits empty root parameters for Gemini declarations", () => {
    const assertNoEmptyObjects = (node: unknown, path: string, isRoot = false) => {
      if (Array.isArray(node)) {
        node.forEach((x, idx) => assertNoEmptyObjects(x, `${path}[${idx}]`, false));
        return;
      }
      if (!node || typeof node !== "object") return;
      const obj = node as Record<string, unknown>;
      if (obj.type === "object" && !isRoot) {
        const props = obj.properties as Record<string, unknown> | undefined;
        expect(Boolean(props && Object.keys(props).length > 0), `Empty object at ${path}`).toBe(true);
      }
      for (const [k, v] of Object.entries(obj)) {
        if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
          for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
            assertNoEmptyObjects(pv, `${path}.properties.${pk}`, false);
          }
        } else {
          assertNoEmptyObjects(v, `${path}.${k}`, false);
        }
      }
    };

    for (const def of [...AGENT_TOOL_DEFINITIONS, ...EXTERNAL_MCP_TOOL_DEFINITIONS]) {
      const sanitized = sanitizeGeminiParametersSchema(def.parameters);
      assertNoEmptyObjects(sanitized, def.name, true);
    }

    const defNames = AGENT_TOOL_DEFINITIONS.map((d) => d.name);
    expect(defNames).toContain("tab_webmcp_list");
    expect(defNames).toContain("tab_webmcp_call");
  });

  it("clamps Gemini thinkingConfig per model family, prevents empty content parts, and auto-retries 400 INVALID_ARGUMENT without thinkingConfig", async () => {
    expect(buildGeminiThinkingConfig("gemini-2.0-flash", "medium")).toBeUndefined();
    expect(buildGeminiThinkingConfig("gemini-2.5-pro", "off")).toEqual({
      thinkingBudget: 128,
      includeThoughts: false,
    });
    expect(buildGeminiThinkingConfig("gemini-2.5-pro", "minimal")?.thinkingBudget).toBe(128);
    expect(buildGeminiThinkingConfig("gemini-3.5-flash-lite", "minimal")).toEqual({
      thinkingBudget: 0,
      includeThoughts: true,
    });

    const contents = buildGeminiContents([
      { role: "user", text: "" },
      { role: "assistant", text: "ok" },
    ]);
    expect(contents[0]!.parts.length).toBeGreaterThan(0);

    const requestBodies: Array<Record<string, unknown>> = [];
    const fetchMock: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      requestBodies.push(body);
      if (requestBodies.length === 1) {
        return new Response(
          JSON.stringify({
            error: { code: 400, message: "Request contains an invalid argument.", status: "INVALID_ARGUMENT" },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      const sse =
        'data: {"candidates":[{"content":{"parts":[{"text":"Done cleanly"}]},"finishReason":"STOP"}]}\n\n';
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    };

    const res = await collectStreamedTurn(
      streamGeminiTurn({
        ai: {
          provider: "gemini",
          model: "gemini-3.5-flash-lite",
          apiKey: "test-key",
          effort: "minimal",
          includeActiveTabScreenshot: false,
          rateLimiterEnabled: false,
        },
        spec: resolveModelSpec({ provider: "gemini", model: "gemini-3.5-flash-lite" }),
        systemText: "Be concise.",
        turns: [{ role: "user", text: "hi" }],
        tools: [{ name: "tab_list", description: "List tabs", parameters: { type: "object", properties: {} } }],
        fetchFn: fetchMock,
      }),
    );

    expect(requestBodies).toHaveLength(2);
    expect(requestBodies[0]!.generationConfig).toBeTruthy();
    expect(requestBodies[1]!.generationConfig).toBeUndefined();
    const decls = (requestBodies[0]!.tools as Array<{ functionDeclarations: Array<Record<string, unknown>> }>)[0]!.functionDeclarations;
    expect(decls[0]!.parameters).toBeUndefined();
    expect(res.text).toBe("Done cleanly");
  });

  it("installs document.modelContext + navigator.modelContext, supports imperative registerTool/AbortSignal and declarative HTML form[toolname] with SubmitEvent.agentInvoked/respondWith", async () => {
    const ctx = createWebMcpDomSandbox();
    const mockFrame = {
      url: "https://travel.example.com/",
      executeJavaScript: async (code: string) => vm.runInContext(code, ctx),
    };
    const mockWebContents = {
      isDestroyed: () => false,
      mainFrame: { ...mockFrame, framesInSubtree: [mockFrame] },
    } as unknown as Parameters<typeof discoverTabWebMcpTools>[0];
    vm.runInContext(buildWebMcpPageBridgeScript(getWebMcpHostKey(mockWebContents as never)), ctx);

    // 1. Register imperative tool via document.modelContext + abortable tool via navigator.modelContext
    await vm.runInContext(
      `(async () => {
        const ac = new AbortController();
        await document.modelContext.registerTool({
          name: "add_to_cart",
          description: "Add item SKU to shopping cart",
          inputSchema: {
            type: "object",
            properties: { sku: { type: "string" }, qty: { type: "integer", minimum: 1 } },
            required: ["sku"]
          },
          annotations: { readOnlyHint: false },
          execute: async ({ sku, qty }) => ({ content: [{ type: "text", text: "Added " + (qty || 1) + "x " + sku }] })
        });
        await navigator.modelContext.registerTool({
          name: "ephemeral_lookup",
          description: "Temp read tool",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true },
          execute: async () => "ok"
        }, { signal: ac.signal });
        let activatedEventSeen = false;
        document.modelContext.addEventListener("toolactivated", () => { activatedEventSeen = true; });
        document.modelContext.dispatchEvent(new Event("toolactivated"));
        globalThis.__activatedEventSeen = activatedEventSeen;
        globalThis.__abortTempTool = () => ac.abort();
      })()`,
      ctx,
    );
    expect(vm.runInContext(`globalThis.__activatedEventSeen`, ctx)).toBe(true);

    // Attach WebMCP SubmitEvent handler on declarative form
    vm.runInContext(
      `formEl.addSubmitListener((ev) => {
        ev.respondWith(Promise.resolve({ agentInvoked: Boolean(ev.agentInvoked), query: formControls[0].value, cabin: formControls[3].value }));
      });`,
      ctx,
    );

    const discovered = await discoverTabWebMcpTools(mockWebContents);
    expect(discovered.map((t) => t.name)).toEqual([
      "add_to_cart",
      "ephemeral_lookup",
      "search_flights_form",
    ]);

    const formDescriptor = discovered.find((t) => t.name === "search_flights_form")!;
    expect(formDescriptor.source).toBe("declarative");
    expect(formDescriptor.autoSubmit).toBe(true);
    expect(formDescriptor.inputSchema.required).toEqual(["query"]);

    // AbortSignal automatically removes ephemeral_lookup
    vm.runInContext(`globalThis.__abortTempTool()`, ctx);
    const afterAbort = await discoverTabWebMcpTools(mockWebContents);
    expect(afterAbort.map((t) => t.name)).toEqual(["add_to_cart", "search_flights_form"]);

    // Argument schema validation rejects bad input before calling page execute
    const impDescriptor = afterAbort.find((t) => t.name === "add_to_cart")!;
    expect(validateWebMcpArguments(impDescriptor, {})).toContain("Missing required WebMCP argument");

    const impRes = await invokeTabWebMcpTool(mockWebContents, impDescriptor, { sku: "ABC-1", qty: 2 });
    expect(impRes.ok).toBe(true);
    expect(impRes.output).toBe("Added 2x ABC-1");

    const formRes = await invokeTabWebMcpTool(
      mockWebContents,
      formDescriptor,
      { query: "DEL to MAA", maxPrice: 120, nonstop: true, cabin: "business" },
      { allowSubmit: true },
    );
    expect(formRes.ok).toBe(true);
    expect(JSON.parse(formRes.output)).toEqual({
      agentInvoked: true,
      query: "DEL to MAA",
      cabin: "business",
    });

    expect(formatWebMcpPromptSummary(afterAbort)).toContain("add_to_cart(sku, qty)");
    expect(formatWebMcpResultText({ content: [{ type: "text", text: "hi" }] })).toBe("hi");
    const dummy: WebMcpToolDescriptor = impDescriptor;
    expect(dummy.annotations?.readOnlyHint).toBe(false);
  });
});
