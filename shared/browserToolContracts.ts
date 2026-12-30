/**
 * Single source-of-truth mapping between Vizzard's external MCP browser-control
 * tool names (43 registered in `electron/main/mcp/browserControlServer.ts`) and
 * internal agent tool names (`electron/main/agent/toolExecutor.ts`).
 *
 * Explicitly captures the two historical naming aliases (`browser_tabs` <-> `tab_list`
 * and `browser_find` <-> `tab_find_by_text`) so docs, CLI, MCP, and contract tests
 * cannot drift silently.
 */
export const MCP_TO_INTERNAL_TOOL_MAP = {
  // Read-only (11)
  browser_tabs: "tab_list",
  browser_read: "tab_read",
  browser_screenshot: "tab_screenshot",
  browser_diff: "tab_diff",
  browser_read_markdown: "tab_read_markdown",
  browser_find: "tab_find_by_text",
  browser_wait: "tab_wait",
  browser_webmcp_list: "tab_webmcp_list",
  web_search: "web_search",
  fetch_content: "fetch_content",
  list_workflow_scripts: "list_workflow_scripts",

  // Drive mode (29)
  browser_open: "tab_open",
  browser_navigate: "tab_navigate",
  browser_focus: "tab_focus",
  browser_close: "tab_close",
  browser_click: "tab_click",
  browser_mouse: "tab_mouse",
  browser_type: "tab_type",
  browser_edit_text: "tab_edit_text",
  browser_select: "tab_select",
  browser_check: "tab_check",
  browser_hover: "tab_hover",
  browser_scroll: "tab_scroll",
  browser_scroll_until: "tab_scroll_until",
  browser_interact_element: "tab_interact_element",
  browser_press_key: "tab_press_key",
  browser_evaluate: "tab_evaluate",
  browser_run: "tab_run",
  browser_drag: "tab_drag",
  browser_accept_dialog: "tab_accept_dialog",
  browser_dismiss_dialog: "tab_dismiss_dialog",
  browser_download: "tab_download",
  browser_upload: "tab_upload",
  browser_request_takeover: "tab_request_takeover",
  browser_request_sign_in: "tab_request_sign_in",
  browser_request_payment: "tab_request_payment",
  browser_webmcp_call: "tab_webmcp_call",
  save_workflow_script: "save_workflow_script",
  run_workflow_script: "run_workflow_script",
  mark_workflow_script: "mark_workflow_script",
  save_agent_skill: "save_agent_skill",

  // External MCP bridge (3)
  external_mcp_servers: "external_mcp_servers",
  external_mcp_tools: "external_mcp_tools",
  external_mcp_call: "external_mcp_call",
} as const;

export type McpBrowserToolName = keyof typeof MCP_TO_INTERNAL_TOOL_MAP;
export type InternalMappedToolName = (typeof MCP_TO_INTERNAL_TOOL_MAP)[McpBrowserToolName];

export const INTERNAL_TO_MCP_TOOL_MAP: Readonly<Record<string, McpBrowserToolName>> = Object.freeze(
  Object.fromEntries(
    Object.entries(MCP_TO_INTERNAL_TOOL_MAP).map(([mcpName, internalName]) => [
      internalName,
      mcpName as McpBrowserToolName,
    ]),
  ),
);

export const MCP_TOOL_NAMES = Object.freeze(
  Object.keys(MCP_TO_INTERNAL_TOOL_MAP) as McpBrowserToolName[],
);

export const DIVERGENT_TOOL_ALIASES = Object.freeze({
  browser_tabs: "tab_list",
  browser_find: "tab_find_by_text",
} as const);

export function resolveInternalToolName(mcpOrInternalName: string): string {
  if (Object.prototype.hasOwnProperty.call(MCP_TO_INTERNAL_TOOL_MAP, mcpOrInternalName)) {
    return MCP_TO_INTERNAL_TOOL_MAP[mcpOrInternalName as McpBrowserToolName];
  }
  return mcpOrInternalName;
}

export function resolveMcpToolName(internalOrMcpName: string): string {
  if (Object.prototype.hasOwnProperty.call(INTERNAL_TO_MCP_TOOL_MAP, internalOrMcpName)) {
    return INTERNAL_TO_MCP_TOOL_MAP[internalOrMcpName]!;
  }
  return internalOrMcpName;
}
