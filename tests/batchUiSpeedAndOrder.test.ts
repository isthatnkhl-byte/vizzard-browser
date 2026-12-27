import { describe, expect, it } from "vitest";
import { MUTATING_TAB_STEPS, planToolCallExecutionLanes } from "../electron/main/agent/aiLoop";
import { systemPrompt } from "../electron/main/agent/prompt";
import {
  AI_EFFORT_OPTIONS,
  getDefaultModelForProvider,
  getModelPresetsForProvider,
} from "../shared/types";

describe("Ordered same-tab UI batching & speed optimizations", () => {
  it("groups ordered UI actions on the same tab into one sequential lane and skips intermediate preview refreshes", () => {
    const plan = planToolCallExecutionLanes(
      [
        { name: "tab_click", input: { ref: "e1" } },
        { name: "tab_type", input: { ref: "e2", text: "alice@example.com" } },
        { name: "tab_select", input: { ref: "e3", value: "INR" } },
        { name: "tab_click", input: { tabId: "tab-1", ref: "e4" } },
      ],
      "tab-1",
    );

    expect(plan.lanes).toEqual([[0, 1, 2, 3]]);
    expect(plan.skipPreviewIndices).toEqual(new Set([0, 1, 2]));
    expect(plan.skipPreviewIndices.has(3)).toBe(false);
  });

  it("keeps distinct explicit tabs and non-tab tools in separate parallel lanes", () => {
    const plan = planToolCallExecutionLanes(
      [
        { name: "web_search", input: { query: "flights delhi chennai" } },
        { name: "tab_click", input: { tabId: "tab-a", ref: "e1" } },
        { name: "tab_type", input: { tabId: "tab-a", ref: "e2", text: "DEL" } },
        { name: "tab_click", input: { tabId: "tab-b", ref: "e5" } },
        { name: "fetch_content", input: { url: "https://example.com" } },
      ],
      "tab-a",
    );

    expect(plan.lanes).toEqual([[0], [1, 2], [3], [4]]);
    expect(plan.skipPreviewIndices).toEqual(new Set([1]));
  });

  it("serializes dynamic focus changes (tab_open) with subsequent implicit tab calls", () => {
    const plan = planToolCallExecutionLanes(
      [
        { name: "tab_open", input: { url: "https://example.com/form" } },
        { name: "tab_click", input: { ref: "e1" } },
        { name: "tab_type", input: { ref: "e2", text: "hello" } },
        { name: "web_search", input: { query: "unrelated lookup" } },
      ],
      "tab-old",
    );

    expect(plan.lanes).toEqual([[0, 1, 2], [3]]);
    expect(plan.skipPreviewIndices).toEqual(new Set([0, 1]));
  });

  it("marks mutating tab tools accurately for failure short-circuiting", () => {
    expect(MUTATING_TAB_STEPS.has("tab_click")).toBe(true);
    expect(MUTATING_TAB_STEPS.has("tab_type")).toBe(true);
    expect(MUTATING_TAB_STEPS.has("tab_select")).toBe(true);
    expect(MUTATING_TAB_STEPS.has("tab_read")).toBe(false);
    expect(MUTATING_TAB_STEPS.has("tab_screenshot")).toBe(false);
  });

  it("keeps deterministic static system prompts while instructing ordered multi-step UI batching", () => {
    const full1 = systemPrompt({ compact: false });
    const full2 = systemPrompt({ compact: false });
    const compact = systemPrompt({ compact: true });

    expect(full1).toBe(full2);
    expect(full1).toContain("chain multiple ordered tool calls in a single turn array");
    expect(compact).toContain("Chain multiple already-visible same-page UI steps in exact order");
  });

  it("exposes preset model catalogs (including gemini-3.5-flash-lite & gemini-4-hydrogen) and effort levels", () => {
    const geminiIds = getModelPresetsForProvider("gemini").map((m) => m.id);
    expect(geminiIds).toContain("gemini-3.5-flash-lite");
    expect(geminiIds).toContain("gemini-4-hydrogen");

    const agyIds = getModelPresetsForProvider("antigravity-cli").map((m) => m.id);
    expect(agyIds).toContain("gemini-4-hydrogen");
    expect(agyIds).toContain("gemini-4-hydrogen-high");
    expect(agyIds).toContain("gemini-helium-medium");
    expect(agyIds).not.toContain("gemini-3.5-flash-lite");

    expect(getDefaultModelForProvider("gemini")).toBe("gemini-3.5-flash-lite");
    expect(AI_EFFORT_OPTIONS.map((o) => o.value)).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });
});
