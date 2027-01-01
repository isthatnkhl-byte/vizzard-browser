import type { AgentToolDefinition } from "../ports/agent";

export type LazyToolGroupId =
  | "documents"
  | "workflows"
  | "delegation"
  | "advanced_browser"
  | "memory"
  | "external_mcp";

export const LAZY_TOOL_GROUP_ORDER: readonly LazyToolGroupId[] = [
  "documents",
  "workflows",
  "delegation",
  "advanced_browser",
  "memory",
  "external_mcp",
];

export interface LazyToolGroupMeta {
  id: LazyToolGroupId;
  label: string;
  description: string;
  tools: readonly string[];
}

export const LAZY_TOOL_GROUP_META: Record<LazyToolGroupId, LazyToolGroupMeta> = {
  documents: {
    id: "documents",
    label: "Document Creators",
    description: "Create local Markdown/CSV/JSON/HTML, Word (.docx), PowerPoint (.pptx), and Excel/Sheets (.xlsx) files.",
    tools: ["create_file", "create_document", "create_presentation", "create_spreadsheet"],
  },
  workflows: {
    id: "workflows",
    label: "Workflow Scripts, Skills & Semantic Recipes",
    description:
      "Save, list, and replay reusable tab_run scripts, learned procedural skills, and zero-token compiled semantic recipes.",
    tools: [
      "save_workflow_script",
      "list_workflow_scripts",
      "run_workflow_script",
      "mark_workflow_script",
      "save_agent_skill",
      "learn_procedure_skill",
      "read_learned_skill",
      "compile_semantic_recipe",
      "list_semantic_recipes",
      "run_semantic_recipe",
      "patch_semantic_recipe_step",
    ],
  },
  delegation: {
    id: "delegation",
    label: "Parallel Subagents",
    description: "Spawn isolated parallel or sequential subagent workers across separate tabs.",
    tools: ["delegate_subagents"],
  },
  advanced_browser: {
    id: "advanced_browser",
    label: "Advanced Browser & File I/O",
    description:
      "Low-level mouse/drag/scrollbar gestures, JS evaluate, structured element search, same-origin API response capture, clipboard copy, downloads, and uploads.",
    tools: [
      "tab_mouse",
      "tab_interact_element",
      "tab_drag",
      "tab_evaluate",
      "tab_download",
      "tab_upload",
      "tab_responses",
      "tab_find_elements",
      "tab_copy_from",
    ],
  },
  memory: {
    id: "memory",
    label: "Owner Memory",
    description:
      "Search, save (with verbatim owner quote proof), and forget persistent owner memory notes.",
    tools: ["memory_search", "memory_save", "memory_forget"],
  },
  external_mcp: {
    id: "external_mcp",
    label: "Connected External MCP Apps",
    description: "Discover and call tools on external MCP integrations configured in Settings.",
    tools: ["external_mcp_servers", "external_mcp_tools", "external_mcp_call"],
  },
};

const TOOL_TO_GROUP = new Map<string, LazyToolGroupId>();
for (const groupId of LAZY_TOOL_GROUP_ORDER) {
  for (const toolName of LAZY_TOOL_GROUP_META[groupId].tools) {
    TOOL_TO_GROUP.set(toolName, groupId);
  }
}

export const LOAD_TOOLS_DEFINITION: AgentToolDefinition = {
  name: "load_tools",
  description:
    "Load deferred tool groups on demand before calling their tools: " +
    "documents (create_file, create_document, create_presentation, create_spreadsheet); " +
    "workflows (save_workflow_script, list_workflow_scripts, run_workflow_script, mark_workflow_script, save_agent_skill, learn_procedure_skill, read_learned_skill, compile_semantic_recipe, list_semantic_recipes, run_semantic_recipe, patch_semantic_recipe_step); " +
    "delegation (delegate_subagents); " +
    "advanced_browser (tab_mouse, tab_interact_element, tab_drag, tab_evaluate, tab_download, tab_upload, tab_responses, tab_find_elements, tab_copy_from); " +
    "memory (memory_search, memory_save, memory_forget); " +
    "external_mcp (external_mcp_servers, external_mcp_tools, external_mcp_call).",
  parameters: {
    type: "object",
    properties: {
      groups: {
        type: "array",
        description: "One or more lazy tool group IDs to enable for this session.",
        items: {
          type: "string",
          enum: [...LAZY_TOOL_GROUP_ORDER],
        },
      },
    },
    required: ["groups"],
  },
};

export function isLazyToolGroupId(value: string): value is LazyToolGroupId {
  return Object.prototype.hasOwnProperty.call(LAZY_TOOL_GROUP_META, value);
}

export function getToolGroupForName(toolName: string): LazyToolGroupId | undefined {
  if (toolName.startsWith("mcp__")) return "external_mcp";
  return TOOL_TO_GROUP.get(toolName);
}

export function parseRequestedToolGroups(input: Record<string, unknown>): LazyToolGroupId[] {
  const raw = Array.isArray(input.groups)
    ? input.groups
    : typeof input.group === "string"
      ? [input.group]
      : [];
  const out: LazyToolGroupId[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const normalized = item.trim().toLowerCase();
    if (isLazyToolGroupId(normalized) && !out.includes(normalized)) {
      out.push(normalized);
    }
  }
  return out;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const DOCUMENTS_RE =
  /\b(docx|pptx|xlsx|csv|word\s+doc(?:ument)?|powerpoint|slide\s*deck|slides?|presentation|spreadsheet|workbook|google\s+sheets?|excel|create\s+(?:a\s+)?file|save\s+(?:to|as)\s+(?:a\s+)?file|export\s+(?:to|as)\s+(?:csv|json|md|markdown|docx|pptx|xlsx))\b|\.(docx|pptx|xlsx|csv|md|json|html)\b/i;

const WORKFLOWS_RE =
  /\b(workflows?|save_workflow\w*|run_workflow\w*|list_workflow\w*|reusable\s+scripts?|slash\s+commands?|agent\s+skills?|save_agent_skill|semantic\s+recipes?|compile_semantic_recipe|run_semantic_recipe|patch_semantic_recipe|learn_procedure_skill|zero[- ]token\s+replay)\b|(?:^|\s)\/[a-z][a-z0-9_-]{1,30}\b/i;

const DELEGATION_RE =
  /\b(sub-?agents?|delegate|parallel\s+workers?|in\s+parallel|simultaneously)\b/i;

const ADVANCED_BROWSER_RE =
  /\b(drag(?:ging)?|scrollbars?|sliders?|thumbs?|hover_and_click|press_and_hold|double_click_and_drag|triple_click_and_drag|mouse\s+wheel|right[- ]click|middle[- ]click|downloads?|uploads?|attach\s+(?:a\s+)?file|tab_evaluate|tab_responses|tab_find_elements|tab_copy_from|api\s+responses?|network\s+responses?|json\s+responses?|copy\s+button|clipboard|data-testid|javascript|pdf)\b/i;

const MEMORY_RE =
  /\b(remember|memor(?:y|ies)|forget|recall|preferences?|from\s+now\s+on|my\s+name\s+is|i\s+live\s+in|i\s+prefer|save\s+(?:a\s+)?preference)\b|(?:याद|भूल)/iu;

const EXTERNAL_MCP_RE =
  /\b(mcp|external\s+apps?|connected\s+apps?|integrations?|gmail|emails?|inbox|mail|unread|messages?|notifications?|dms?|tickets?|calendar|github|pull\s+requests?|issues?|slack|notion|linear|google\s+drive)\b/i;

export function detectToolGroupsForPrompt(
  prompt: string,
  opts?: {
    hasExternalMcp?: boolean;
    externalServerNames?: readonly string[];
  },
): LazyToolGroupId[] {
  const text = (prompt || "").trim();
  if (!text) return [];
  const detected: LazyToolGroupId[] = [];
  if (DOCUMENTS_RE.test(text)) detected.push("documents");
  if (WORKFLOWS_RE.test(text)) detected.push("workflows");
  if (DELEGATION_RE.test(text)) detected.push("delegation");
  if (ADVANCED_BROWSER_RE.test(text)) detected.push("advanced_browser");
  if (MEMORY_RE.test(text)) detected.push("memory");
  if (opts?.hasExternalMcp) {
    let matchesServer = false;
    for (const rawName of opts.externalServerNames ?? []) {
      const clean = rawName.trim();
      if (clean.length < 2) continue;
      const re = new RegExp(`\\b${escapeRegex(clean)}\\b`, "i");
      if (re.test(text)) {
        matchesServer = true;
        break;
      }
    }
    if (matchesServer || EXTERNAL_MCP_RE.test(text)) {
      detected.push("external_mcp");
    }
  }
  return detected;
}

export function buildActiveTools(opts: {
  baseTools: readonly AgentToolDefinition[];
  externalTools?: readonly AgentToolDefinition[];
  loadedGroups: ReadonlySet<LazyToolGroupId>;
  hasExternalMcp?: boolean;
  includeLoadTool?: boolean;
  excludeNames?: ReadonlySet<string>;
}): AgentToolDefinition[] {
  const excluded = opts.excludeNames;
  const active: AgentToolDefinition[] = [];
  const seen = new Set<string>();

  for (const tool of opts.baseTools) {
    if (excluded?.has(tool.name) || seen.has(tool.name)) continue;
    const group = TOOL_TO_GROUP.get(tool.name);
    if (!group) {
      active.push(tool);
      seen.add(tool.name);
    }
  }

  if (opts.includeLoadTool !== false && !excluded?.has(LOAD_TOOLS_DEFINITION.name)) {
    active.push(LOAD_TOOLS_DEFINITION);
    seen.add(LOAD_TOOLS_DEFINITION.name);
  }

  for (const groupId of LAZY_TOOL_GROUP_ORDER) {
    if (!opts.loadedGroups.has(groupId)) continue;
    if (groupId === "external_mcp") {
      if (!opts.hasExternalMcp) continue;
      for (const tool of opts.externalTools ?? []) {
        if (excluded?.has(tool.name) || seen.has(tool.name)) continue;
        active.push(tool);
        seen.add(tool.name);
      }
      continue;
    }
    const groupToolSet = new Set(LAZY_TOOL_GROUP_META[groupId].tools);
    for (const tool of opts.baseTools) {
      if (!groupToolSet.has(tool.name) || excluded?.has(tool.name) || seen.has(tool.name)) continue;
      active.push(tool);
      seen.add(tool.name);
    }
  }

  return active;
}

export function formatLoadedToolResult(
  requested: readonly LazyToolGroupId[],
  opts: {
    allTools: readonly AgentToolDefinition[];
    hasExternalMcp?: boolean;
    excludeNames?: ReadonlySet<string>;
  },
): { output: string; loaded: LazyToolGroupId[]; skipped: LazyToolGroupId[] } {
  const loaded: LazyToolGroupId[] = [];
  const skipped: LazyToolGroupId[] = [];
  const toolByName = new Map(opts.allTools.map((t) => [t.name, t]));
  const lines: string[] = [];

  for (const groupId of requested) {
    if (groupId === "external_mcp" && !opts.hasExternalMcp) {
      skipped.push(groupId);
      lines.push(
        `- external_mcp: skipped (no external MCP servers are connected in Vizzard Settings).`,
      );
      continue;
    }
    loaded.push(groupId);
    const meta = LAZY_TOOL_GROUP_META[groupId];
    const summaries = meta.tools
      .filter((name) => !opts.excludeNames?.has(name))
      .map((name) => {
        const def = toolByName.get(name);
        if (!def) return name;
        const required = def.parameters.required ?? [];
        const props = Object.keys(def.parameters.properties ?? {});
        const argList = props.map((p) => (required.includes(p) ? `${p}*` : p)).join(", ");
        return `${name}(${argList})`;
      });
    lines.push(`- ${groupId} (${meta.label}): ${summaries.join("; ")}`);
  }

  if (lines.length === 0) {
    return {
      output: `No valid group IDs provided. Available groups: ${LAZY_TOOL_GROUP_ORDER.join(", ")}.`,
      loaded,
      skipped,
    };
  }

  return {
    output: `Loaded tool group(s) — full schemas are now active for subsequent steps:\n${lines.join("\n")}`,
    loaded,
    skipped,
  };
}
