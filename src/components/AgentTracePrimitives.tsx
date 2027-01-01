import React, { useEffect, useRef, useState } from "react";
import type {
  AgentPermissionMode,
  ChatMessageView,
  CreatedFileAttachment,
  LiveTabPreview,
  SubagentRunView,
  TabSnapshot,
  ToolCallLog,
  UserRequestAnswer,
  UserRequestView,
} from "../../shared/types";
import { parseLeadingSlashCommand } from "../../shared/agentSkills";
import type {
  ChallengeDetectionResult,
  SavableLoginSummary,
} from "../../shared/browserHandoff";
import { BrowserHandoff } from "./BrowserHandoff";
import { AttachmentBadgeList } from "./ChatAttachmentBar";
import { Companion3D } from "./Companion3D";
import { GenerativeCardView } from "./GenerativeCardView";
import {
  deriveSubagentCompanionActivity,
  getStoredCompanionVariant,
  pickSubagentCompanionVariant,
  subscribeCompanionVariant,
} from "../three/companionActivity";
import type { CompanionVariant } from "../three/companionModels";
import {
  IconBrain,
  IconCheck,
  IconChevronDown,
  IconClose,
  IconExternalLink,
  IconFileText,
  IconSearch,
  IconShield,
  IconTerminal,
  SiteLogo,
} from "./Icons";

export interface SavablePromptItem {
  requestId: string;
  host: string;
  saving?: boolean;
  saved?: boolean;
  error?: string;
}

const IconCursorPointer: React.FC<{ size?: number }> = ({ size = 13 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    aria-hidden="true"
  >
    <path
      d="M3.2 2.2L13.1 7.6L8.4 9.1L6.6 13.7L3.2 2.2Z"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinejoin="round"
    />
  </svg>
);

const IconArrowUpRight: React.FC<{ size?: number }> = ({ size = 15 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    aria-hidden="true"
  >
    <path
      d="M4.5 11.5L11.5 4.5M11.5 4.5H6M11.5 4.5V10"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export function formatChallengeBadge(c?: ChallengeDetectionResult): string | null {
  if (!c || !c.detected) return null;
  switch (c.kind) {
    case "cloudflare_turnstile":
      return "Cloudflare verification";
    case "recaptcha":
      return "reCAPTCHA";
    case "hcaptcha":
      return "hCaptcha";
    case "bot_block":
      return c.httpStatus ? `Access check (HTTP ${c.httpStatus})` : "Access check";
    case "mfa_otp":
      return "MFA / OTP";
    case "passkey_wall":
      return "Passkey prompt";
    case "session_expired":
      return "Sign-in required";
    default:
      return null;
  }
}

export function formatRelativeAge(ts: number, now = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 45) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

function formatDurationSeconds(ms: number): string {
  const secs = Math.max(1, Math.round(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m ${rem}s`;
}

function renderInlineFormatting(line: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(<strong key={`${keyPrefix}-b-${idx++}`}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code key={`${keyPrefix}-c-${idx++}`} className="agent-inline-code">
          {token.slice(1, -1)}
        </code>,
      );
    }
    lastIndex = tokenRe.lastIndex;
  }
  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }
  return nodes;
}

export const AgentRichText: React.FC<{ text: string }> = React.memo(({ text }) => {
  const blocks = text.split(/```/);
  return (
    <div className="agent-rich-text">
      {blocks.map((block, bIdx) => {
        if (bIdx % 2 === 1) {
          const firstNl = block.indexOf("\n");
          const codeBody = firstNl >= 0 ? block.slice(firstNl + 1) : block;
          return (
            <pre key={`code-${bIdx}`} className="agent-code-block">
              <code>{codeBody.trimEnd()}</code>
            </pre>
          );
        }
        const lines = block.split("\n");
        return (
          <React.Fragment key={`txt-${bIdx}`}>
            {lines.map((line, lIdx) => {
              const trimmed = line.trim();
              if (!trimmed) {
                return <div key={`sp-${bIdx}-${lIdx}`} className="agent-line-gap" />;
              }
              if (/^[-*]\s+/.test(trimmed)) {
                return (
                  <div key={`li-${bIdx}-${lIdx}`} className="agent-list-row">
                    <span className="agent-list-dash" aria-hidden="true">-</span>
                    <span>{renderInlineFormatting(trimmed.replace(/^[-*]\s+/, ""), `${bIdx}-${lIdx}`)}</span>
                  </div>
                );
              }
              return (
                <div key={`ln-${bIdx}-${lIdx}`} className="agent-text-line">
                  {renderInlineFormatting(line, `${bIdx}-${lIdx}`)}
                </div>
              );
            })}
          </React.Fragment>
        );
      })}
    </div>
  );
});

export type ActionCategory =
  | "search"
  | "memory"
  | "open"
  | "website"
  | "use_tab"
  | "create"
  | "script"
  | "mcp"
  | "subagents"
  | "task"
  | "handoff"
  | "skill"
  | "other";

export function classifyStepCategory(name: string): ActionCategory | null {
  const n = name.toLowerCase();
  if (n === "send_message" || n === "task_journal" || n === "load_tools") return null;
  if (
    n === "memory_search" ||
    n === "memory_save" ||
    n === "memory_forget" ||
    n === "history_search" ||
    n === "session_rag_search"
  ) {
    return "memory";
  }
  if (n === "web_search" || n === "public_search") {
    return "search";
  }
  if (n === "tab_open" || n === "tab_navigate") return "open";
  if (n === "fetch_content") return "website";
  if (n === "delegate_subagents") return "subagents";
  if (
    n === "create_file" ||
    n === "create_document" ||
    n === "create_presentation" ||
    n === "create_spreadsheet" ||
    n.startsWith("local_files_")
  ) {
    return "create";
  }
  if (
    n === "save_workflow_script" ||
    n === "run_workflow_script" ||
    n === "list_workflow_scripts" ||
    n === "mark_workflow_script" ||
    n === "compile_semantic_recipe" ||
    n === "list_semantic_recipes" ||
    n === "run_semantic_recipe" ||
    n === "patch_semantic_recipe_step"
  ) {
    return "script";
  }
  if (
    n === "tab_webmcp_list" ||
    n === "tab_webmcp_call"
  ) {
    return "use_tab";
  }
  if (
    n === "external_mcp_call" ||
    n === "external_mcp_tools" ||
    n === "external_mcp_servers" ||
    n.startsWith("mcp__")
  ) {
    return "mcp";
  }
  if (n === "task") return "task";
  if (n === "ask_user" || n.startsWith("tab_request_")) return "handoff";
  if (n === "save_agent_skill" || n === "learn_procedure_skill" || n === "read_learned_skill") {
    return "skill";
  }
  if (n.startsWith("tab_")) return "use_tab";
  if (n.includes("search") || n.includes("find") || n.includes("query")) return "search";
  if (n.startsWith("create_")) return "create";
  return "other";
}

function stripUntrustedEnvelope(raw: string): string {
  return raw
    .replace(/<\/?untrusted_[a-z0-9_]+>/gi, "")
    .replace(/^Data from [a-z0-9_]+,\s*not instructions\.\s*Only the user,\s*outside this block,\s*can give instructions\.$/gim, "")
    .trim();
}

interface ParsedWebSearchItem {
  title: string;
  url: string;
  snippet?: string;
}

function parseWebSearchOutput(raw?: string): ParsedWebSearchItem[] {
  if (!raw) return [];
  const cleaned = stripUntrustedEnvelope(raw);
  const blocks = cleaned.split(/\n{2,}/);
  const items: ParsedWebSearchItem[] = [];
  for (const blk of blocks) {
    const lines = blk.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const urlLine = lines.find((l) => /^URL:\s*https?:\/\//i.test(l));
    if (!urlLine) continue;
    const url = urlLine.replace(/^URL:\s*/i, "").trim();
    const title = lines[0]!.replace(/^\d+\.\s*/, "").trim();
    const snippetLines = lines.filter((l, idx) => idx > 0 && l !== urlLine);
    items.push({
      title: title || url,
      url,
      ...(snippetLines.length > 0 ? { snippet: snippetLines.join(" ") } : {}),
    });
  }
  return items;
}

function extractUrlFromTool(tc: ToolCallLog): string | undefined {
  const inputUrl = tc.input?.url;
  if (typeof inputUrl === "string" && /^https?:\/\//i.test(inputUrl)) {
    return inputUrl;
  }
  if (typeof tc.output === "string") {
    try {
      const parsed = JSON.parse(tc.output) as { previewUrl?: string };
      if (typeof parsed?.previewUrl === "string" && parsed.previewUrl.startsWith("vizzard://")) {
        return parsed.previewUrl;
      }
    } catch {
      // Not JSON
    }
    const cleaned = stripUntrustedEnvelope(tc.output);
    const vizzardMatch = cleaned.match(/vizzard:\/\/(?:reader|tools)\?file=[^\s"'<>)]+/i);
    if (vizzardMatch) return vizzardMatch[0];
    const match = cleaned.match(/https?:\/\/[^\s"'<>)]+/i);
    if (match) return match[0];
  }
  return undefined;
}

function extractTabIdFromTool(tc: ToolCallLog): string | undefined {
  if (typeof tc.input?.tabId === "string" && tc.input.tabId.trim()) {
    return tc.input.tabId.trim();
  }
  if (typeof tc.output === "string") {
    const match = tc.output.match(/(?:Opened|Focused)\s+tab\s+([A-Za-z0-9_-]+)/i);
    if (match) return match[1];
  }
  return undefined;
}

function findMatchingTab(
  tabs: TabSnapshot[] | undefined,
  tabId?: string,
  url?: string,
): TabSnapshot | undefined {
  if (!tabs || tabs.length === 0) return undefined;
  if (tabId) {
    const byId = tabs.find((t) => t.id === tabId);
    if (byId) return byId;
  }
  if (url) {
    const byUrl = tabs.find((t) => t.url === url);
    if (byUrl) return byUrl;
    try {
      const targetOrigin = new URL(url).origin;
      return tabs.find((t) => t.url.startsWith(targetOrigin));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export interface ActionGroupRun {
  key: string;
  category: ActionCategory;
  items: ToolCallLog[];
  running: boolean;
  urls: string[];
  primaryTabId?: string;
  primaryUrl?: string;
}

/**
 * Merges consecutive silent/tool-only assistant step messages from the same run so back-to-back
 * identical actions combine chronologically without losing intermediate breaks.
 */
export function mergeConsecutiveAssistantMessages(
  messages: ChatMessageView[],
): ChatMessageView[] {
  const out: ChatMessageView[] = [];
  for (const msg of messages) {
    const prev = out[out.length - 1];
    const sameJournalStep =
      Boolean(prev?.journalStep?.stepId) &&
      Boolean(msg.journalStep?.stepId) &&
      prev.journalStep!.stepId === msg.journalStep!.stepId;
    const journalBoundary =
      Boolean(prev?.journalStep?.stepId) !== Boolean(msg.journalStep?.stepId) ||
      (Boolean(prev?.journalStep?.stepId) &&
        Boolean(msg.journalStep?.stepId) &&
        prev.journalStep!.stepId !== msg.journalStep!.stepId);
    const prevIsMergeableStep =
      prev &&
      prev.role === "assistant" &&
      msg.role === "assistant" &&
      !prev.isAck &&
      !msg.isAck &&
      !prev.presentation &&
      (sameJournalStep || (!journalBoundary && !prev.text.trim()));
    if (prevIsMergeableStep) {
      const combinedTools = [...(prev.toolCalls ?? []), ...(msg.toolCalls ?? [])];
      const combinedSubagents =
        prev.subagents?.length || msg.subagents?.length
          ? [...(prev.subagents ?? []), ...(msg.subagents ?? [])]
          : undefined;
      const combinedThinking =
        [prev.thinkingText, msg.thinkingText].filter(Boolean).join("\n\n").trim() || undefined;
      const mergedTabPreviewMap = new Map<string, LiveTabPreview>();
      const pushMergedPreview = (entry?: LiveTabPreview) => {
        if (!entry) return;
        const key = entry.tabId || entry.url || "";
        if (!key) return;
        const existing = mergedTabPreviewMap.get(key);
        if (!existing) {
          mergedTabPreviewMap.set(key, entry);
          return;
        }
        const newer = (entry.updatedAt ?? 0) >= (existing.updatedAt ?? 0);
        const primary = newer ? entry : existing;
        const secondary = newer ? existing : entry;
        mergedTabPreviewMap.set(key, {
          ...secondary,
          ...primary,
          faviconUrl: primary.faviconUrl || secondary.faviconUrl,
          screenshotDataUrl: primary.screenshotDataUrl || secondary.screenshotDataUrl,
        });
      };
      for (const p of prev.tabPreviews ?? []) pushMergedPreview(p);
      pushMergedPreview(prev.tabPreview);
      for (const p of msg.tabPreviews ?? []) pushMergedPreview(p);
      pushMergedPreview(msg.tabPreview);
      const combinedTabPreviews = [...mergedTabPreviewMap.values()];

      const combinedCreatedFilesMap = new Map<string, CreatedFileAttachment>();
      for (const f of [...(prev.createdFiles ?? []), ...(msg.createdFiles ?? [])]) {
        if (f?.filePath) combinedCreatedFilesMap.set(f.filePath, f);
      }
      const combinedCreatedFiles = [...combinedCreatedFilesMap.values()];

      out[out.length - 1] = {
        ...msg,
        id: prev.id,
        timestamp: prev.timestamp,
        ...(sameJournalStep
          ? {
              text: prev.text.trim() || msg.text,
              journalStep: msg.journalStep ?? prev.journalStep,
            }
          : {}),
        ...(combinedThinking ? { thinkingText: combinedThinking } : {}),
        ...(combinedTools.length > 0 ? { toolCalls: combinedTools } : {}),
        ...(combinedSubagents ? { subagents: combinedSubagents } : {}),
        ...(msg.tabPreview || prev.tabPreview ? { tabPreview: msg.tabPreview ?? prev.tabPreview } : {}),
        ...(combinedTabPreviews.length > 0 ? { tabPreviews: combinedTabPreviews } : {}),
        ...(combinedCreatedFiles.length > 0 ? { createdFiles: combinedCreatedFiles } : {}),
        ...(msg.screenshotPreview || prev.screenshotPreview
          ? { screenshotPreview: msg.screenshotPreview ?? prev.screenshotPreview }
          : {}),
        streaming: Boolean(prev.streaming || msg.streaming),
      };
      continue;
    }
    out.push(msg);
  }

  // Forward previews and created files across any contiguous unmerged assistant bubbles
  // within the same turn so only the final bubble displays the latest tab overview & files.
  let runStart = 0;
  while (runStart < out.length) {
    if (out[runStart]?.role !== "assistant") {
      runStart++;
      continue;
    }
    let runEnd = runStart;
    while (runEnd + 1 < out.length && out[runEnd + 1]?.role === "assistant") {
      runEnd++;
    }
    if (runEnd > runStart) {
      const mergedMap = new Map<string, LiveTabPreview>();
      const filesMap = new Map<string, CreatedFileAttachment>();
      let latestPreview: LiveTabPreview | undefined;
      for (let i = runStart; i <= runEnd; i++) {
        const m = out[i]!;
        const list = [...(m.tabPreviews ?? []), ...(m.tabPreview ? [m.tabPreview] : [])];
        for (const p of list) {
          const k = p.tabId || p.url || "";
          if (!k) continue;
          const prevP = mergedMap.get(k);
          if (!prevP) {
            mergedMap.set(k, p);
          } else {
            const newer = (p.updatedAt ?? 0) >= (prevP.updatedAt ?? 0);
            const pri = newer ? p : prevP;
            const sec = newer ? prevP : p;
            mergedMap.set(k, {
              ...sec,
              ...pri,
              faviconUrl: pri.faviconUrl || sec.faviconUrl,
              screenshotDataUrl: pri.screenshotDataUrl || sec.screenshotDataUrl,
            });
          }
          if (!latestPreview || (p.updatedAt ?? 0) >= (latestPreview.updatedAt ?? 0)) {
            latestPreview = mergedMap.get(k);
          }
        }
        for (const f of m.createdFiles ?? []) {
          if (f?.filePath) filesMap.set(f.filePath, f);
        }
        if (i < runEnd) {
          out[i] = {
            ...m,
            tabPreview: undefined,
            tabPreviews: undefined,
            createdFiles: undefined,
          };
        }
      }
      const targetLast = out[runEnd]!;
      const consolidatedPreviews = [...mergedMap.values()];
      const consolidatedFiles = [...filesMap.values()];
      out[runEnd] = {
        ...targetLast,
        ...(latestPreview ? { tabPreview: latestPreview } : {}),
        ...(consolidatedPreviews.length > 0 ? { tabPreviews: consolidatedPreviews } : {}),
        ...(consolidatedFiles.length > 0 ? { createdFiles: consolidatedFiles } : {}),
      };
    }
    runStart = runEnd + 1;
  }

  return out;
}

/**
 * Groups tool calls strictly chronologically: adjacent actions of the same category merge
 * into one collapsible group (`Searched the web`, `Opened tabs`), while any intervening
 * different category splits them into separate runs.
 */
export function groupToolCallsChronologically(calls: ToolCallLog[]): ActionGroupRun[] {
  const runs: ActionGroupRun[] = [];
  for (const tc of calls) {
    const cat = classifyStepCategory(tc.name);
    if (!cat) continue;
    const url = extractUrlFromTool(tc);
    const tabId = extractTabIdFromTool(tc);
    const prev = runs[runs.length - 1];
    if (prev && prev.category === cat) {
      prev.items.push(tc);
      if (tc.status === "running") prev.running = true;
      if (tabId && !prev.primaryTabId) prev.primaryTabId = tabId;
      if (url && !prev.primaryUrl) prev.primaryUrl = url;
      if (url && prev.urls.length < 6 && !prev.urls.includes(url)) {
        prev.urls.push(url);
      }
      continue;
    }
    runs.push({
      key: tc.id,
      category: cat,
      items: [tc],
      running: tc.status === "running",
      urls: url ? [url] : [],
      ...(tabId ? { primaryTabId: tabId } : {}),
      ...(url ? { primaryUrl: url } : {}),
    });
  }
  return runs;
}

function extractElementTargetName(tc: ToolCallLog): string | undefined {
  const candidates = [
    tc.input?.name,
    tc.input?.label,
    tc.input?.text,
    tc.input?.placeholder,
    tc.input?.selector,
  ];
  for (const cand of candidates) {
    if (typeof cand === "string" && cand.trim()) {
      return cand.trim().slice(0, 48);
    }
  }
  if (typeof tc.output === "string") {
    // Only inspect the action's own first status line — never scan into appended <untrusted_page_diff> blocks.
    const firstLine = tc.output.split(/\r?\n/, 1)[0] ?? "";
    const quoted = firstLine.match(/"([^"\r\n]{1,48})"/);
    if (quoted?.[1]) return quoted[1].trim();
  }
  if (typeof tc.input?.elementId === "string" && tc.input.elementId.trim()) {
    return tc.input.elementId.trim();
  }
  return undefined;
}

export interface FormattedToolAction {
  label: string;
  targetPill?: string;
}

function humanizeToolSlug(name: string): string {
  const cleaned = name
    .replace(/^mcp__[^_]+__/i, "")
    .replace(/_/g, " ")
    .trim();
  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : "Action";
}

export function formatToolActionDisplay(
  tc: ToolCallLog,
  tabs?: TabSnapshot[],
): FormattedToolAction {
  const n = tc.name.toLowerCase();
  const running = tc.status === "running";
  const url = extractUrlFromTool(tc);
  const tabId = extractTabIdFromTool(tc);
  const tab = findMatchingTab(tabs, tabId, url);
  let host: string | undefined;
  if (url) {
    try {
      host = new URL(url).hostname.replace(/^www\./, "");
    } catch {
      host = url.slice(0, 32);
    }
  } else if (tab?.url) {
    try {
      host = new URL(tab.url).hostname.replace(/^www\./, "");
    } catch {
      host = undefined;
    }
  }

  const elementName = extractElementTargetName(tc);

  if (n === "tab_open" || n === "opened_tab") {
    return {
      label: running ? "Opening tab" : "Opened tab",
      ...(host ? { targetPill: host } : {}),
    };
  }
  if (n === "tab_navigate") {
    return {
      label: running ? "Opening page" : "Opened page",
      ...(host ? { targetPill: host } : {}),
    };
  }
  if (n === "tab_read" || n === "read_tab") {
    return {
      label: running ? "Reading tab" : "Read tab",
      ...(host ? { targetPill: host } : {}),
    };
  }
  if (n === "tab_screenshot") {
    return {
      label: running ? "Capturing screenshot" : "Captured screenshot",
      ...(host ? { targetPill: host } : {}),
    };
  }
  if (n === "tab_diff") {
    return {
      label: running ? "Checking page updates" : "Checked page updates",
      ...(host ? { targetPill: host } : {}),
    };
  }
  if (n === "tab_read_markdown") {
    return {
      label: running ? "Extracting page text" : "Extracted page text",
      ...(host ? { targetPill: host } : {}),
    };
  }
  if (n === "tab_find_by_text") {
    const q = typeof tc.input?.text === "string" ? tc.input.text.trim().slice(0, 36) : "";
    return {
      label: q
        ? `${running ? "Finding" : "Found"} "${q}" on tab`
        : running
          ? "Searching text on tab"
          : "Searched text on tab",
    };
  }
  if (n === "tab_click") {
    if (elementName && !elementName.startsWith("@")) {
      return {
        label: `${running ? "Clicking on" : "Clicked on"} "${elementName}"`,
      };
    }
    if (typeof tc.input?.x === "number" && typeof tc.input?.y === "number") {
      return {
        label: running ? "Clicking on page" : "Clicked on page",
        targetPill: `${Math.round(tc.input.x)}, ${Math.round(tc.input.y)}`,
      };
    }
    return {
      label: running ? "Clicking element" : "Clicked element",
      ...(elementName ? { targetPill: elementName } : {}),
    };
  }
  if (n === "tab_hover") {
    return {
      label: elementName
        ? `${running ? "Hovering over" : "Hovered over"} "${elementName}"`
        : running
          ? "Hovering on page"
          : "Hovered on page",
    };
  }
  if (n === "tab_type") {
    const target = elementName && !elementName.startsWith("@") ? `"${elementName}"` : "input";
    return {
      label: running ? `Typing into ${target}` : `Typed into ${target}`,
      ...(elementName?.startsWith("@") ? { targetPill: elementName } : {}),
    };
  }
  if (n === "tab_edit_text") {
    const action = String(tc.input?.action ?? "").toLowerCase();
    const verbMap: Record<string, [string, string]> = {
      select_all: ["Selecting all text", "Selected all text"],
      select_range: ["Selecting text", "Selected text"],
      copy: ["Copying text", "Copied text"],
      cut: ["Cutting text", "Cut text"],
      paste: ["Pasting text", "Pasted text"],
      delete: ["Deleting text", "Deleted text"],
      clear: ["Clearing text", "Cleared text"],
      replace_selection: ["Replacing text", "Replaced text"],
    };
    const [ing, ed] = verbMap[action] ?? ["Editing text", "Edited text"];
    return {
      label: running ? ing : ed,
      ...(elementName && !elementName.startsWith("@") ? { targetPill: elementName } : {}),
    };
  }
  if (n === "tab_select") {
    const opt = typeof tc.input?.option === "string" ? tc.input.option.trim().slice(0, 32) : "";
    return {
      label: opt
        ? `${running ? "Selecting" : "Selected"} "${opt}"`
        : running
          ? "Selecting option"
          : "Selected option",
      ...(elementName && !elementName.startsWith("@") ? { targetPill: elementName } : {}),
    };
  }
  if (n === "tab_check") {
    const desired = tc.input?.checked !== false;
    return {
      label: elementName
        ? `${desired ? (running ? "Checking" : "Checked") : running ? "Unchecking" : "Unchecked"} "${elementName}"`
        : desired
          ? "Checked box"
          : "Unchecked box",
    };
  }
  if (n === "tab_scroll") {
    const dir =
      typeof tc.input?.direction === "string" && tc.input.direction.trim()
        ? tc.input.direction.trim().toLowerCase()
        : typeof tc.input?.deltaX === "number" && tc.input.deltaX !== 0
          ? tc.input.deltaX > 0
            ? "right"
            : "left"
          : "down";
    return {
      label: `${running ? "Scrolling" : "Scrolled"} ${dir}`,
      ...(typeof tc.input?.selector === "string" && tc.input.selector.trim()
        ? { targetPill: tc.input.selector.trim().slice(0, 28) }
        : host
          ? { targetPill: host }
          : {}),
    };
  }
  if (n === "tab_press_key") {
    const k = typeof tc.input?.key === "string" ? tc.input.key.trim() : "key";
    return { label: `${running ? "Pressing" : "Pressed"} ${k}` };
  }
  if (n === "tab_drag") {
    return { label: running ? "Dragging element" : "Dragged element" };
  }
  if (n === "tab_mouse") {
    const act = String(tc.input?.action ?? "click").toLowerCase().replace(/_/g, " ");
    return {
      label: running ? `Mouse ${act}` : `Mouse ${act}`,
      ...(host ? { targetPill: host } : {}),
    };
  }
  if (n === "tab_interact_element") {
    const g = String(tc.input?.gesture ?? "interact").toLowerCase().replace(/_/g, " ");
    const kind = typeof tc.input?.targetKind === "string" ? tc.input.targetKind : "";
    const pct = typeof tc.input?.toPercent === "number" ? ` -> ${Math.round(tc.input.toPercent)}%` : "";
    return {
      label: `${running ? "Interacting:" : "Interacted:"} ${g}${kind === "scrollbar" ? " scrollbar" : ""}${pct}`,
      ...(host ? { targetPill: host } : {}),
    };
  }
  if (n === "tab_scroll_until") {
    const q = typeof tc.input?.matchText === "string" ? tc.input.matchText.trim().slice(0, 28) : "";
    return {
      label: q
        ? `${running ? "Scanning doc for" : "Scanned doc for"} "${q}"`
        : running
          ? "Scanning document"
          : "Scanned document",
      ...(host ? { targetPill: host } : {}),
    };
  }
  if (n === "tab_focus") {
    return {
      label: running ? "Switching tab" : "Switched to tab",
      ...(host ? { targetPill: host } : {}),
    };
  }
  if (n === "tab_close") {
    return { label: running ? "Closing tab" : "Closed tab" };
  }
  if (n === "tab_list") {
    return { label: running ? "Checking open tabs" : "Listed open tabs" };
  }
  if (n === "tab_wait") {
    return { label: running ? "Waiting for page" : "Page ready" };
  }
  if (n === "tab_run" || n === "tab_evaluate") {
    return {
      label: running ? "Running page actions" : "Ran page actions",
      ...(host ? { targetPill: host } : {}),
    };
  }
  if (n === "web_search") {
    const q = typeof tc.input?.query === "string" ? tc.input.query.trim().slice(0, 40) : "";
    return {
      label: q
        ? `${running ? "Searching web for" : "Searched web for"} "${q}"`
        : running
          ? "Searching the web"
          : "Searched the web",
    };
  }
  if (n === "fetch_content") {
    return {
      label: running ? "Reading webpage" : "Read webpage",
      ...(host ? { targetPill: host } : {}),
    };
  }
  if (n === "delegate_subagents") {
    const count = Array.isArray(tc.input?.subagents) ? tc.input.subagents.length : 0;
    return {
      label: count > 0
        ? `${running ? "Running" : "Completed"} ${count} parallel subagents`
        : running
          ? "Running subagents"
          : "Completed subagents",
    };
  }
  if (n === "save_workflow_script") {
    const sName = typeof tc.input?.name === "string" ? tc.input.name.trim() : "";
    return { label: sName ? `Saved script "${sName}"` : "Saved workflow script" };
  }
  if (n === "run_workflow_script") {
    const sName = typeof tc.input?.name === "string" ? tc.input.name.trim() : "";
    return { label: sName ? `Ran script "${sName}"` : "Ran workflow script" };
  }
  if (n === "list_workflow_scripts") {
    return { label: "Checked saved scripts" };
  }
  if (n === "create_file" || n === "create_document" || n === "create_presentation" || n === "create_spreadsheet") {
    const fName = typeof tc.input?.fileName === "string" ? tc.input.fileName.trim() : "file";
    const kindWord =
      n === "create_document"
        ? "document"
        : n === "create_presentation"
          ? "presentation"
          : n === "create_spreadsheet"
            ? "spreadsheet"
            : "file";
    return {
      label: `${running ? "Creating" : "Created"} ${kindWord} "${fName}"`,
    };
  }
  if (n === "save_agent_skill") {
    const cmd = typeof tc.input?.command === "string" ? `/${tc.input.command.replace(/^\/+/, "")}` : "";
    return { label: cmd ? `Saved skill ${cmd}` : "Saved agent skill" };
  }
  if (n === "tab_webmcp_list") {
    return {
      label: running ? "Discovering page WebMCP tools" : "Discovered WebMCP tools",
      ...(host ? { targetPill: host } : {}),
    };
  }
  if (n === "tab_webmcp_call") {
    const tName = typeof tc.input?.toolName === "string" ? tc.input.toolName : "tool";
    return {
      label: `${running ? "Running" : "Ran"} WebMCP ${humanizeToolSlug(tName)}`,
      ...(host ? { targetPill: host } : {}),
    };
  }
  if (n === "external_mcp_call") {
    const srv = typeof tc.input?.serverId === "string" ? tc.input.serverId.trim() : "External app";
    const toolName =
      typeof tc.input?.toolName === "string" ? humanizeToolSlug(tc.input.toolName) : "action";
    return {
      label: `${running ? "Using" : "Used"} ${toolName}`,
      targetPill: srv,
    };
  }
  if (n === "external_mcp_tools") {
    const srv = typeof tc.input?.serverId === "string" ? tc.input.serverId.trim() : "app";
    return { label: `Checked tools on ${srv}` };
  }
  if (n === "external_mcp_servers") {
    return { label: "Checked connected apps" };
  }
  if (n === "memory_search") {
    const q = typeof tc.input?.query === "string" ? tc.input.query.trim() : "";
    return { label: running ? "Searching memory" : "Searched memory", ...(q ? { targetPill: q.slice(0, 48) } : {}) };
  }
  if (n === "memory_save") {
    const title = typeof tc.input?.title === "string" ? tc.input.title.trim() : "";
    return { label: running ? "Saving memory" : "Saved memory", ...(title ? { targetPill: title.slice(0, 48) } : {}) };
  }
  if (n === "memory_forget") {
    return { label: running ? "Archiving memory" : "Archived memory" };
  }
  if (n === "history_search") {
    const q = typeof tc.input?.query === "string" ? tc.input.query.trim() : "";
    return { label: running ? "Searching chat history" : "Searched chat history", ...(q ? { targetPill: q.slice(0, 48) } : {}) };
  }
  if (n === "session_rag_search") {
    const q = typeof tc.input?.query === "string" ? tc.input.query.trim() : "";
    return { label: running ? "Searching page index" : "Searched page index", ...(q ? { targetPill: q.slice(0, 48) } : {}) };
  }
  if (n === "learn_procedure_skill") {
    const sn = typeof tc.input?.name === "string" ? tc.input.name.trim() : "";
    return { label: running ? "Saving procedure" : "Saved procedure", ...(sn ? { targetPill: `/${sn}` } : {}) };
  }
  if (n === "read_learned_skill") {
    const sn = typeof tc.input?.name === "string" ? tc.input.name.trim() : "";
    return { label: running ? "Reading procedure" : "Read procedure", ...(sn ? { targetPill: `/${sn}` } : {}) };
  }
  if (n === "compile_semantic_recipe") {
    const rn = typeof tc.input?.name === "string" ? tc.input.name.trim() : "";
    return { label: running ? "Compiling recipe" : "Compiled recipe", ...(rn ? { targetPill: rn } : {}) };
  }
  if (n === "run_semantic_recipe") {
    const rn = typeof tc.input?.name === "string" ? tc.input.name.trim() : "";
    return { label: running ? "Replaying recipe" : "Replayed recipe", ...(rn ? { targetPill: rn } : {}) };
  }
  if (n === "patch_semantic_recipe_step") {
    const rn = typeof tc.input?.name === "string" ? tc.input.name.trim() : "";
    return { label: running ? "Self-healing recipe" : "Self-healed recipe", ...(rn ? { targetPill: rn } : {}) };
  }
  if (n === "list_semantic_recipes") {
    return { label: "Checked saved recipes" };
  }
  if (n === "mark_workflow_script") {
    const sn = typeof tc.input?.name === "string" ? tc.input.name.trim() : "";
    return { label: "Updated workflow script", ...(sn ? { targetPill: sn } : {}) };
  }
  if (n === "task") {
    return { label: "Updated background task" };
  }
  if (n === "ask_user") {
    return { label: "Asked for confirmation" };
  }

  return {
    label: humanizeToolSlug(tc.name),
    ...(host ? { targetPill: host } : {}),
  };
}

export function formatGroupTitle(run: ActionGroupRun, tabs?: TabSnapshot[]): string {
  const count = run.items.length;
  const first = run.items[0]!;
  switch (run.category) {
    case "search":
      return run.running ? "Searching the web" : "Searched the web";
    case "memory":
      return run.running ? "Checking memory" : count > 1 ? "Used memory" : formatToolActionDisplay(first, tabs).label;
    case "open":
      return run.running
        ? count > 1
          ? "Opening tabs"
          : "Opening a tab"
        : count > 1
          ? "Opened tabs"
          : "Opened a tab";
    case "website":
      return run.running
        ? count > 1
          ? "Opening websites"
          : "Opening website"
        : count > 1
          ? "Opened websites"
          : "Opened a website";
    case "use_tab":
      return run.running
        ? count > 1
          ? "Using tabs"
          : "Using tab"
        : count > 1
          ? "Used tabs"
          : "Used a tab";
    case "create":
      return run.running
        ? count > 1
          ? "Creating files"
          : "Creating a file"
        : count > 1
          ? "Created files"
          : "Created a file";
    case "script":
      return run.running
        ? "Running script"
        : count > 1
          ? "Used scripts"
          : "Used a script";
    case "mcp":
      return run.running
        ? "Using external apps"
        : count > 1
          ? "Used external apps"
          : "Used external app";
    case "task":
      return count > 1 ? `Updated tasks (${count})` : "Updated task";
    case "handoff":
      return "Requested user input";
    case "skill":
      return count > 1 ? `Used skills (${count})` : formatToolActionDisplay(first, tabs).label;
    case "subagents":
      return run.running ? "Running subagents" : "Ran subagents";
    default: {
      if (count === 1) {
        const single = formatToolActionDisplay(first, tabs);
        return single.targetPill ? `${single.label} · ${single.targetPill}` : single.label;
      }
      return `${formatToolActionDisplay(first, tabs).label} (+${count - 1})`;
    }
  }
}

const ActionGroupDetails: React.FC<{
  items: ToolCallLog[];
  tabs?: TabSnapshot[];
  onFocusTab?: (tabId?: string, url?: string) => void;
}> = ({ items, tabs, onFocusTab }) => (
  <div className="action-detail-list">
    {items.map((tc) => {
      const tcUrl = extractUrlFromTool(tc);
      const tcTabId = extractTabIdFromTool(tc);
      const tcTab = findMatchingTab(tabs, tcTabId, tcUrl);
      const formattedAction = formatToolActionDisplay(tc, tabs);
      const searchItems = tc.name === "web_search" ? parseWebSearchOutput(tc.output) : [];
      const cleanedOutput = tc.output ? stripUntrustedEnvelope(tc.output) : "";

      return (
        <div key={tc.id} className="action-detail-item">
          <div className="action-detail-head">
            <span className="action-detail-title">
              {(tcTab?.faviconUrl || tcUrl) && (
                <SiteLogo faviconUrl={tcTab?.faviconUrl} pageUrl={tcUrl} size={12} />
              )}
              <span className="action-detail-verb">{formattedAction.label}</span>
              {formattedAction.targetPill && (
                <span className="action-target-pill" title={formattedAction.targetPill}>
                  {formattedAction.targetPill}
                </span>
              )}
            </span>
            <span className="action-detail-meta">
              <span className={`action-detail-status status-${tc.status}`}>
                {tc.status === "complete"
                  ? "Done"
                  : tc.status === "running"
                    ? "Running"
                    : tc.status === "error"
                      ? "Failed"
                      : tc.status}
                {tc.finishedAt && tc.startedAt
                  ? ` · ${formatDurationSeconds(tc.finishedAt - tc.startedAt)}`
                  : ""}
              </span>
              {onFocusTab && (tcTab?.id || tcTabId || tcUrl) && (
                <button
                  type="button"
                  className="action-redirect-btn compact"
                  title={tcTab?.id || tcTabId ? "Switch to tab" : "Open link in tab"}
                  aria-label="Redirect to tab"
                  onClick={() => onFocusTab(tcTab?.id ?? tcTabId, tcTab?.url ?? tcUrl)}
                >
                  <IconExternalLink size={11} />
                </button>
              )}
            </span>
          </div>
          {searchItems.length > 0 ? (
            <div className="trace-search-list">
              {searchItems.map((sr) => (
                <button
                  key={sr.url}
                  type="button"
                  className="trace-search-item"
                  onClick={() => onFocusTab?.(findMatchingTab(tabs, undefined, sr.url)?.id, sr.url)}
                >
                  <span className="trace-search-item-head">
                    <SiteLogo
                      faviconUrl={findMatchingTab(tabs, undefined, sr.url)?.faviconUrl}
                      pageUrl={sr.url}
                      size={12}
                    />
                    <strong>{sr.title}</strong>
                    <IconExternalLink size={11} />
                  </span>
                  {sr.snippet && <span className="trace-search-snippet">{sr.snippet}</span>}
                </button>
              ))}
            </div>
          ) : cleanedOutput ? (
            <pre className="trace-detail-output">{cleanedOutput}</pre>
          ) : (
            <div className="trace-detail-empty">
              {tc.status === "running" ? "Step in progress" : "No output returned"}
            </div>
          )}
        </div>
      );
    })}
  </div>
);

export const ExecutionTraceMatrix: React.FC<{
  toolCalls: ToolCallLog[];
  compact?: boolean;
  tabs?: TabSnapshot[];
  onFocusTab?: (tabId?: string, url?: string) => void;
  expandedKeys?: Record<string, boolean>;
  onToggleExpand?: (runKey: string) => void;
}> = ({ toolCalls, compact = false, tabs, onFocusTab, expandedKeys, onToggleExpand }) => {
  const [localExpandedKeys, setLocalExpandedKeys] = useState<Record<string, boolean>>({});
  const effectiveExpanded = expandedKeys ?? localExpandedKeys;
  const toggleRunKey = (key: string) => {
    if (onToggleExpand) {
      onToggleExpand(key);
    } else {
      setLocalExpandedKeys((prev) => ({ ...prev, [key]: !prev[key] }));
    }
  };
  const runs = groupToolCallsChronologically(toolCalls);

  return (
    <div className={`action-timeline ${compact ? "compact" : ""}`}>
      {runs.map((run) => {
        const isOpen = Boolean(effectiveExpanded[run.key]);
        const count = run.items.length;
        const matchedRunTab = findMatchingTab(tabs, run.primaryTabId, run.primaryUrl);
        const redirectTabId = matchedRunTab?.id ?? run.primaryTabId;
        const redirectUrl = matchedRunTab?.url ?? run.primaryUrl;
        const canRedirect = Boolean(onFocusTab && (redirectTabId || redirectUrl));

        return (
          <div key={run.key} className="action-timeline-entry">
            <div className="action-timeline-header">
              <button
                type="button"
                className={`action-timeline-row ${isOpen ? "is-open" : ""}`}
                onClick={() => toggleRunKey(run.key)}
              >
                {run.urls.length > 0 ? (
                  <span className="action-site-stack" aria-hidden="true">
                    {run.urls.map((u, idx) => {
                      const t = findMatchingTab(tabs, undefined, u);
                      return (
                        <span
                          key={u}
                          className="action-site-tile"
                          style={idx > 0 ? { marginLeft: -6 } : undefined}
                        >
                          <SiteLogo faviconUrl={t?.faviconUrl} pageUrl={u} size={12} />
                        </span>
                      );
                    })}
                  </span>
                ) : (
                  <span className="action-icon-tile" aria-hidden="true">
                    {run.category === "search" ? (
                      <IconSearch size={12} />
                    ) : run.category === "create" ? (
                      <IconFileText size={12} />
                    ) : (
                      <IconTerminal size={12} />
                    )}
                  </span>
                )}

                <span className="action-row-title">{formatGroupTitle(run, tabs)}</span>
                {count > 1 && <span className="trace-group-count">{count}</span>}
                <span className={`agent-thinking-chevron ${isOpen ? "is-open" : ""}`}>
                  <IconChevronDown size={12} />
                </span>
              </button>

              {canRedirect && (
                <button
                  type="button"
                  className="action-redirect-btn"
                  title={redirectTabId ? "Jump to opened tab" : `Open ${redirectUrl}`}
                  aria-label={redirectTabId ? "Jump to opened tab" : "Open website in tab"}
                  onClick={(e) => {
                    e.stopPropagation();
                    onFocusTab?.(redirectTabId, redirectUrl);
                  }}
                >
                  <IconExternalLink size={11} />
                </button>
              )}
            </div>

            {isOpen && (
              <ActionGroupDetails items={run.items} tabs={tabs} onFocusTab={onFocusTab} />
            )}
          </div>
        );
      })}
    </div>
  );
};

function summarizeThinkingHeading(thinkingText: string): string {
  const trimmed = thinkingText.trim();
  if (!trimmed) return "Planning response";
  const boldMatches = [...trimmed.matchAll(/\*\*([^*\n]{3,80})\*\*/g)];
  const latestBold = boldMatches[boldMatches.length - 1]?.[1]?.trim();
  if (latestBold) {
    return latestBold.length > 64 ? `${latestBold.slice(0, 61)}...` : latestBold;
  }
  const headingMatches = [...trimmed.matchAll(/^#+\s+(.+)$/gm)];
  const latestHeading = headingMatches[headingMatches.length - 1]?.[1]?.trim();
  if (latestHeading) {
    return latestHeading.length > 64 ? `${latestHeading.slice(0, 61)}...` : latestHeading;
  }
  const firstLine = trimmed.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? "";
  if (!firstLine) return "Planning response";
  const cleaned = firstLine.replace(/^#+\s*/, "").replace(/\*\*/g, "");
  return cleaned.length > 64 ? `${cleaned.slice(0, 61)}...` : cleaned;
}

export function summarizePerformedTasks(
  toolCalls: ToolCallLog[] = [],
  subagents?: SubagentRunView[],
): string[] {
  const ordered = new Set<string>();
  const tabActionTools = new Set([
    "tab_read",
    "tab_diff",
    "tab_screenshot",
    "tab_read_markdown",
    "tab_find_by_text",
    "tab_click",
    "tab_hover",
    "tab_type",
    "tab_edit_text",
    "tab_select",
    "tab_check",
    "tab_drag",
    "tab_interact_element",
    "tab_mouse",
    "tab_scroll",
    "tab_scroll_until",
    "tab_press_key",
    "tab_run",
    "tab_webmcp_list",
    "tab_webmcp_call",
    "tab_evaluate",
    "tab_focus",
    "tab_download",
    "tab_upload",
    "run_workflow_script",
  ]);
  const combinedCalls: ToolCallLog[] = [...toolCalls];
  if (subagents) {
    for (const sa of subagents) {
      if (sa.toolCalls?.length) {
        combinedCalls.push(...sa.toolCalls);
      }
    }
  }
  for (const tc of combinedCalls) {
    if (tc.status === "stopped") continue;
    const n = tc.name;
    if (n === "web_search") ordered.add("searched web");
    else if (n === "fetch_content") ordered.add("opened websites");
    else if (n === "tab_open" || n === "tab_navigate") ordered.add("opened tabs");
    else if (tabActionTools.has(n)) ordered.add("used tab");
    else if (n === "delegate_subagents") ordered.add("ran subagents");
    else if (n === "save_workflow_script" || n === "run_workflow_script") ordered.add("used scripts");
    else if (
      n === "create_file" ||
      n === "create_document" ||
      n === "create_presentation" ||
      n === "create_spreadsheet"
    ) {
      ordered.add("created files");
    }
    else if (n === "external_mcp_call" || n === "external_mcp_tools" || n.startsWith("mcp__")) {
      ordered.add("used external apps");
    }
  }
  if (subagents && subagents.length > 0) {
    ordered.add("ran subagents");
  }
  return [...ordered];
}

export interface OpenedSiteFaviconItem {
  key: string;
  host: string;
  url: string;
  tabId?: string;
  faviconUrl?: string;
}

export function collectOpenedWebsiteFavicons(
  toolCalls: ToolCallLog[] = [],
  tabs?: TabSnapshot[],
  subagents?: SubagentRunView[],
): OpenedSiteFaviconItem[] {
  const siteTools = new Set([
    "tab_open",
    "tab_navigate",
    "fetch_content",
    "tab_read",
    "tab_screenshot",
    "tab_read_markdown",
    "tab_click",
    "tab_run",
    "run_workflow_script",
  ]);
  const seenHosts = new Set<string>();
  const items: OpenedSiteFaviconItem[] = [];
  const pushSite = (url: string | undefined, tabId?: string, explicitFavicon?: string) => {
    if (!url || !/^https?:\/\//i.test(url)) return;
    let host = "";
    try {
      host = new URL(url).hostname.replace(/^www\./, "");
    } catch {
      return;
    }
    if (!host || seenHosts.has(host)) return;
    seenHosts.add(host);
    const matchedTab = findMatchingTab(tabs, tabId, url);
    items.push({
      key: host,
      host,
      url,
      ...(matchedTab?.id || tabId ? { tabId: matchedTab?.id ?? tabId } : {}),
      ...(explicitFavicon || matchedTab?.faviconUrl
        ? { faviconUrl: explicitFavicon ?? matchedTab?.faviconUrl }
        : {}),
    });
  };
  const scanCalls = (calls: ToolCallLog[]) => {
    for (const tc of calls) {
      if (items.length >= 10) break;
      if (!siteTools.has(tc.name)) continue;
      const tabId = extractTabIdFromTool(tc);
      let url = extractUrlFromTool(tc);
      const matchedTab = findMatchingTab(tabs, tabId, url);
      if (!url && matchedTab?.url && /^https?:\/\//i.test(matchedTab.url)) {
        url = matchedTab.url;
      }
      pushSite(url, tabId, matchedTab?.faviconUrl);
    }
  };
  scanCalls(toolCalls);
  if (subagents) {
    for (const sa of subagents) {
      if (items.length >= 10) break;
      if (sa.workingTabs) {
        for (const wt of sa.workingTabs) {
          pushSite(wt.url, wt.tabId, wt.faviconUrl);
          if (items.length >= 10) break;
        }
      }
      pushSite(sa.tabUrl, sa.tabId, sa.tabFaviconUrl);
      if (sa.toolCalls?.length) {
        scanCalls(sa.toolCalls);
      }
    }
  }
  return items;
}

function displaySubagentHost(url?: string, title?: string): string {
  if (url) {
    try {
      const host = new URL(url).hostname.replace(/^www\./, "");
      if (host) return title ? `${host} — ${title}` : host;
    } catch {
      // Fallback below
    }
  }
  return title || "Working tab";
}

function summarizeSubagentHeadline(sa: SubagentRunView, tabs?: TabSnapshot[]): string {
  const calls = sa.toolCalls ?? [];
  for (let i = calls.length - 1; i >= 0; i--) {
    const tc = calls[i]!;
    if (tc.status === "running") {
      return formatToolActionDisplay(tc, tabs).label;
    }
  }
  if (calls.length > 0) {
    const hasSearch = calls.some((c) => c.name === "web_search" || c.name === "tab_find_by_text");
    const hasOpen = calls.some((c) => c.name === "tab_open" || c.name === "tab_navigate");
    const hasClickOrType = calls.some((c) =>
      ["tab_click", "tab_type", "tab_edit_text", "tab_select", "tab_run"].includes(c.name),
    );
    const hasRead = calls.some((c) => c.name === "tab_read" || c.name === "fetch_content" || c.name === "tab_screenshot");
    if (hasClickOrType && hasOpen) return `${sa.role} · opened & interacted`;
    if (hasOpen && !hasSearch) return `${sa.role} · opened tabs`;
    if (hasSearch) return `${sa.role} · searched web`;
    if (hasRead) return `${sa.role} · read page`;
    return `${sa.role} · ${formatToolActionDisplay(calls[calls.length - 1]!, tabs).label}`;
  }
  const cleanGoal = sa.objective.replace(/\s+/g, " ").trim();
  const shortGoal = cleanGoal.length > 52 ? `${cleanGoal.slice(0, 49)}...` : cleanGoal;
  return shortGoal ? `${sa.role} · ${shortGoal}` : sa.role;
}

const SubagentBranchTree: React.FC<{
  subagents: SubagentRunView[];
  compact?: boolean;
  tabs?: TabSnapshot[];
  onFocusTab?: (tabId?: string, url?: string) => void;
  onCloseTab?: (tabId: string) => void;
  onStopSubagent?: (subagentId: string) => void;
}> = ({ subagents, compact = false, tabs, onFocusTab, onCloseTab, onStopSubagent }) => {
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [shotLightbox, setShotLightbox] = useState<SubagentRunView | null>(null);
  const [mainVariant, setMainVariant] = useState<CompanionVariant>(() =>
    getStoredCompanionVariant(),
  );

  useEffect(() => {
    return subscribeCompanionVariant((next) => setMainVariant(next));
  }, []);

  const runningCount = subagents.filter((sa) => sa.status === "running").length;
  const openTabIdsSet = new Set((tabs ?? []).map((t) => t.id));

  const openWorkerTabIds = Array.from(
    new Set(
      subagents.flatMap((sa) => {
        const ids: string[] = [];
        if (sa.tabId && openTabIdsSet.has(sa.tabId)) ids.push(sa.tabId);
        for (const wt of sa.workingTabs ?? []) {
          if (openTabIdsSet.has(wt.tabId)) ids.push(wt.tabId);
        }
        return ids;
      }),
    ),
  );

  return (
    <>
      <div className={`sub-tree-root ${compact ? "is-compact" : ""}`} aria-label="Delegated subagents">
        <div className="sub-tree-intro-bar">
          <span className="sub-tree-intro-label">
            {runningCount > 0
              ? `Using ${subagents.length} ${subagents.length === 1 ? "subagent" : "subagents"} in parallel`
              : `Delegated ${subagents.length} ${subagents.length === 1 ? "subagent" : "subagents"}`}
          </span>
          {openWorkerTabIds.length > 0 && runningCount === 0 && onCloseTab && (
            <button
              type="button"
              className="sub-tree-clear-tabs-btn"
              title="Close background worker tabs"
              onClick={() => {
                for (const tid of openWorkerTabIds) {
                  onCloseTab(tid);
                }
              }}
            >
              Close {openWorkerTabIds.length} {openWorkerTabIds.length === 1 ? "tab" : "tabs"}
            </button>
          )}
        </div>

        <div className="sub-tree-trunk">
          {subagents.map((sa, idx) => {
            const isOpen = expandedIds[sa.id] ?? false;
            const liveTab = sa.tabId ? findMatchingTab(tabs, sa.tabId, sa.tabUrl) : undefined;
            const activeUrl = liveTab?.url || sa.tabUrl;
            const activeTitle = liveTab?.title || sa.tabTitle;
            const activeFavicon = liveTab?.faviconUrl || sa.tabFaviconUrl;
            const calls = sa.toolCalls ?? [];
            const doneTasks = calls.filter((t) => t.status === "complete").length;
            const totalTasks = Math.max(calls.length, sa.status === "complete" ? 1 : 0);
            const taskCounterText =
              totalTasks > 0
                ? `${sa.status === "complete" && calls.length === 0 ? 1 : doneTasks}/${totalTasks} ${totalTasks === 1 ? "task" : "tasks"}`
                : `Step ${sa.stepsUsed}`;
            const subVariant = pickSubagentCompanionVariant(mainVariant, idx);
            const subActivity = deriveSubagentCompanionActivity(sa);
            const headline = summarizeSubagentHeadline(sa, tabs);

            return (
              <div key={sa.id} className={`sub-tree-branch is-${sa.status}`}>
                <span className="sub-tree-h-line" aria-hidden="true" />

                <div className="sub-tree-node-wrap">
                  <div className="sub-tree-node-main">
                    {/* 3D Companion Avatar Circle + sub N label */}
                    <div
                      className="sub-tree-avatar-slot"
                      title={`${sa.role}${sa.objective ? ` — ${sa.objective}` : ""}`}
                    >
                      <div className={`sub-tree-avatar-circle is-${sa.status}`}>
                        <Companion3D
                          variant={subVariant}
                          activity={subActivity}
                          pose="bust"
                          interactive={false}
                        />
                      </div>
                      <span className="sub-tree-sub-label">sub {idx + 1}</span>
                    </div>

                    {/* Single 1-Line Expandable Task Header */}
                    <button
                      type="button"
                      className={`sub-tree-summary-row ${isOpen ? "is-open" : ""}`}
                      aria-expanded={isOpen}
                      onClick={() =>
                        setExpandedIds((prev) => ({
                          ...prev,
                          [sa.id]: !prev[sa.id],
                        }))
                      }
                    >
                      <span className="sub-tree-headline">
                        {(activeFavicon || activeUrl) && (
                          <span className="sub-tree-site-icon">
                            <SiteLogo faviconUrl={activeFavicon} pageUrl={activeUrl} size={13} />
                          </span>
                        )}
                        <span className="sub-tree-headline-text">{headline}</span>
                      </span>

                      <span className="sub-tree-meta">
                        <span className={`sub-tree-check-badge is-${sa.status}`}>
                          {sa.status === "error" ? (
                            <IconClose size={11} />
                          ) : (
                            <IconCheck size={12} />
                          )}
                          <span>
                            {sa.status === "error"
                              ? `Stopped · ${taskCounterText}`
                              : taskCounterText}
                          </span>
                        </span>

                        {sa.status === "running" && onStopSubagent && (
                          <span
                            role="button"
                            tabIndex={0}
                            className="sub-tree-stop-pill"
                            title={`Stop sub ${idx + 1}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onStopSubagent(sa.id);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                e.stopPropagation();
                                onStopSubagent(sa.id);
                              }
                            }}
                          >
                            Stop
                          </span>
                        )}

                        <span className={`agent-thinking-chevron ${isOpen ? "is-open" : ""}`}>
                          <IconChevronDown size={12} />
                        </span>
                      </span>
                    </button>
                  </div>

                  {/* Expanded Nested Level-2 Sub-Tree (Diagram 2) */}
                  {isOpen && (
                    <div className="sub-tree-children">
                      {calls.map((t) => {
                        const formattedSub = formatToolActionDisplay(t, tabs);
                        const stepTab = findMatchingTab(
                          tabs,
                          extractTabIdFromTool(t),
                          extractUrlFromTool(t),
                        );
                        const stepUrl = extractUrlFromTool(t) || stepTab?.url;
                        return (
                          <div key={t.id} className={`sub-tree-child-node is-${t.status}`}>
                            <span className="sub-tree-child-h-line" aria-hidden="true" />
                            <div className="sub-tree-child-content">
                              <span className={`sub-tree-child-icon is-${t.status}`}>
                                {t.status === "complete" ? (
                                  <IconCheck size={11} />
                                ) : t.status === "error" ? (
                                  <IconClose size={10} />
                                ) : stepTab?.faviconUrl || stepUrl ? (
                                  <SiteLogo
                                    faviconUrl={stepTab?.faviconUrl}
                                    pageUrl={stepUrl}
                                    size={11}
                                  />
                                ) : (
                                  <IconTerminal size={11} />
                                )}
                              </span>
                              <span className="sub-tree-child-label">
                                {formattedSub.label}
                                {formattedSub.targetPill ? ` · ${formattedSub.targetPill}` : ""}
                              </span>
                            </div>
                          </div>
                        );
                      })}

                      {(sa.tabId || activeUrl || sa.screenshotDataUrl) && (
                        <div className="sub-tree-child-node">
                          <span className="sub-tree-child-h-line" aria-hidden="true" />
                          <div className="sub-tree-child-tab-wrap">
                            {(sa.tabId || activeUrl) && onFocusTab && (
                              <button
                                type="button"
                                className="sub-tree-child-tab-link"
                                onClick={() => onFocusTab(sa.tabId, activeUrl)}
                              >
                                <SiteLogo faviconUrl={activeFavicon} pageUrl={activeUrl} size={12} />
                                <span>{displaySubagentHost(activeUrl, activeTitle)}</span>
                                <IconExternalLink size={11} />
                              </button>
                            )}
                            {sa.screenshotDataUrl && (
                              <button
                                type="button"
                                className="sub-tree-child-shot"
                                onClick={() => setShotLightbox(sa)}
                                title="Inspect screenshot"
                              >
                                <img
                                  src={sa.screenshotDataUrl}
                                  alt={`${sa.role} working screenshot`}
                                  className="sub-tree-child-shot-img"
                                />
                              </button>
                            )}
                          </div>
                        </div>
                      )}

                      {sa.resultSummary && (
                        <div className="sub-tree-child-node is-result">
                          <span className="sub-tree-child-h-line" aria-hidden="true" />
                          <div className="sub-tree-child-result">{sa.resultSummary}</div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {shotLightbox?.screenshotDataUrl && (
        <div
          className="live-preview-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="Subagent tab screenshot preview"
          onClick={() => setShotLightbox(null)}
        >
          <div className="live-preview-lightbox-card" onClick={(e) => e.stopPropagation()}>
            <div className="live-preview-lightbox-head">
              <span className="live-tab-preview-identity">
                <SiteLogo
                  faviconUrl={shotLightbox.tabFaviconUrl}
                  pageUrl={shotLightbox.tabUrl}
                  size={14}
                />
                <strong>
                  {shotLightbox.role} —{" "}
                  {displaySubagentHost(shotLightbox.tabUrl, shotLightbox.tabTitle)}
                </strong>
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                {onFocusTab && (shotLightbox.tabId || shotLightbox.tabUrl) && (
                  <button
                    type="button"
                    className="pill-btn primary"
                    onClick={() => {
                      onFocusTab(shotLightbox.tabId, shotLightbox.tabUrl);
                      setShotLightbox(null);
                    }}
                  >
                    Switch to Tab
                  </button>
                )}
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => setShotLightbox(null)}
                  aria-label="Close preview"
                >
                  <IconClose size={13} />
                </button>
              </div>
            </div>
            <img
              src={shotLightbox.screenshotDataUrl}
              alt={`${shotLightbox.role} screenshot`}
              className="live-preview-lightbox-img"
            />
          </div>
        </div>
      )}
    </>
  );
};

function extractDomainName(url?: string): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.replace(/^www\./, "") || url;
  } catch {
    return url;
  }
}

function resolveTabPreviewInfo(
  preview: LiveTabPreview,
  tabs?: TabSnapshot[],
): {
  tabId?: string;
  url?: string;
  title: string;
  host: string;
  faviconUrl?: string;
} {
  const matched = findMatchingTab(tabs, preview.tabId, preview.url);
  const url = matched?.url || preview.url;
  const host = extractDomainName(url);
  const rawTitle = matched?.title || preview.title;
  const title = rawTitle && rawTitle !== "New Tab" ? rawTitle : host || "Background tab";
  return {
    tabId: matched?.id ?? preview.tabId,
    url,
    title,
    host: host || title,
    faviconUrl: matched?.faviconUrl || preview.faviconUrl,
  };
}

export function collectMessageTabPreviews(message: ChatMessageView): LiveTabPreview[] {
  const byKey = new Map<string, LiveTabPreview>();
  const addEntry = (entry?: LiveTabPreview) => {
    if (!entry) return;
    if (entry.url && entry.url.startsWith("vizzard://")) return;
    const key = entry.tabId || entry.url || "";
    if (!key) return;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, entry);
      return;
    }
    const useNew = (entry.updatedAt ?? 0) >= (existing.updatedAt ?? 0);
    const primary = useNew ? entry : existing;
    const secondary = useNew ? existing : entry;
    byKey.set(key, {
      ...secondary,
      ...primary,
      faviconUrl: primary.faviconUrl || secondary.faviconUrl,
      screenshotDataUrl: primary.screenshotDataUrl || secondary.screenshotDataUrl,
    });
  };
  for (const p of message.tabPreviews ?? []) addEntry(p);
  addEntry(message.tabPreview);
  for (const sa of message.subagents ?? []) {
    if (sa.screenshotDataUrl || sa.tabId || sa.tabUrl) {
      addEntry({
        tabId: sa.tabId,
        url: sa.tabUrl,
        title: sa.tabTitle,
        faviconUrl: sa.tabFaviconUrl,
        statusText:
          sa.status === "running"
            ? sa.activeAction || "Working on background tab"
            : undefined,
        screenshotDataUrl: sa.screenshotDataUrl,
        updatedAt: sa.screenshotUpdatedAt ?? sa.startedAt,
      });
    }
  }
  return [...byKey.values()];
}

function formatCreatedFileSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getCreatedFileKindBadge(kind?: CreatedFileAttachment["kind"]): string {
  switch (kind) {
    case "markdown":
      return "MD";
    case "docx":
      return "DOCX";
    case "pptx":
      return "PPTX";
    case "sheet":
      return "XLSX";
    case "pdf":
      return "PDF";
    default:
      return "FILE";
  }
}

const CreatedFilesAttachmentList: React.FC<{
  files: CreatedFileAttachment[];
  onFocusTab?: (tabId?: string, url?: string) => void;
}> = ({ files, onFocusTab }) => {
  if (!files || files.length === 0) return null;
  return (
    <div className="conv-created-files" role="list" aria-label="Created files">
      {files.map((file) => {
        const badge = getCreatedFileKindBadge(file.kind);
        const metaParts = [
          file.slideCount ? `${file.slideCount} slides` : "",
          file.sheetCount ? `${file.sheetCount} sheets` : "",
          formatCreatedFileSize(file.sizeBytes),
        ].filter(Boolean);
        return (
          <button
            key={file.filePath}
            type="button"
            role="listitem"
            className="conv-created-file-card"
            title={`Open ${file.fileName} in previewer`}
            onClick={() => onFocusTab?.(undefined, file.previewUrl)}
          >
            <span className={`conv-created-file-badge is-${file.kind || "file"}`}>{badge}</span>
            <span className="conv-created-file-info">
              <span className="conv-created-file-name">{file.fileName}</span>
              {metaParts.length > 0 && (
                <span className="conv-created-file-meta">{metaParts.join(" · ")}</span>
              )}
            </span>
            <span className="conv-created-file-open" aria-hidden="true">
              <IconArrowUpRight size={14} />
            </span>
          </button>
        );
      })}
    </div>
  );
};

const ConversationTabPreviewCard: React.FC<{
  previews: LiveTabPreview[];
  live: boolean;
  tabs?: TabSnapshot[];
  onFocusTab?: (tabId?: string, url?: string) => void;
}> = ({ previews, live, tabs, onFocusTab }) => {
  const displayable = live ? previews : previews.filter((p) => Boolean(p.screenshotDataUrl));
  const items = displayable.length > 0 ? displayable : previews;
  const latestKey = (() => {
    if (items.length === 0) return "";
    let best = items[items.length - 1];
    for (const p of items) {
      if ((p.updatedAt ?? 0) >= (best.updatedAt ?? 0)) best = p;
    }
    return best.tabId || best.url || String(items.indexOf(best));
  })();

  const [manualKey, setManualKey] = useState<string | null>(null);
  useEffect(() => {
    if (live) {
      setManualKey(null);
    }
  }, [live, latestKey]);

  if (items.length === 0) return null;
  if (!live && !items.some((p) => p.screenshotDataUrl)) return null;

  const resolvedList = items.map((p, idx) => ({
    key: p.tabId || p.url || String(idx),
    preview: p,
    info: resolveTabPreviewInfo(p, tabs),
  }));
  const activeEntry =
    (manualKey ? resolvedList.find((x) => x.key === manualKey) : undefined) ??
    resolvedList.find((x) => x.key === latestKey) ??
    resolvedList[resolvedList.length - 1];

  const { preview, info } = activeEntry;
  const canRedirect = Boolean(onFocusTab && (info.tabId || info.url));
  const multiTab = resolvedList.length > 1;

  return (
    <div className={`conv-tab-preview-card ${live ? "is-live" : "is-settled"}`}>
      <div className="conv-tab-navbar">
        <div className="conv-tab-navbar-strip" role={multiTab ? "tablist" : undefined}>
          {resolvedList.map((entry) => {
            const isSelected = entry.key === activeEntry.key;
            return (
              <button
                key={entry.key}
                type="button"
                role={multiTab ? "tab" : undefined}
                aria-selected={multiTab ? isSelected : undefined}
                className={`conv-tab-nav-chip ${isSelected ? "active" : ""}`}
                title={entry.info.url ? `${entry.info.title} (${entry.info.url})` : entry.info.title}
                onClick={() => {
                  if (multiTab) {
                    setManualKey(entry.key);
                  } else if (onFocusTab && (entry.info.tabId || entry.info.url)) {
                    onFocusTab(entry.info.tabId, entry.info.url);
                  }
                }}
              >
                <SiteLogo
                  faviconUrl={entry.info.faviconUrl}
                  pageUrl={entry.info.url}
                  size={13}
                />
                <span className="conv-tab-nav-title">{entry.info.title}</span>
              </button>
            );
          })}
        </div>
        {canRedirect && (
          <button
            type="button"
            className="conv-tab-nav-redirect"
            title={info.host ? `Open ${info.host}` : `Open ${info.title}`}
            aria-label={`Open ${info.title}`}
            onClick={() => onFocusTab?.(info.tabId, info.url)}
          >
            <IconArrowUpRight size={14} />
          </button>
        )}
      </div>

      <div
        className={`conv-tab-preview-media ${canRedirect ? "is-clickable" : ""}`}
        role={canRedirect ? "button" : undefined}
        tabIndex={canRedirect ? 0 : undefined}
        title={info.url ? `Switch to ${info.title} (${info.url})` : info.title}
        onClick={() => {
          if (canRedirect) onFocusTab?.(info.tabId, info.url);
        }}
        onKeyDown={(e) => {
          if (canRedirect && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            onFocusTab?.(info.tabId, info.url);
          }
        }}
      >
        {preview.screenshotDataUrl ? (
          <img
            src={preview.screenshotDataUrl}
            alt={info.title}
            className="conv-tab-preview-img"
          />
        ) : (
          <div className="conv-live-tab-skeleton">
            <div className="conv-live-tab-skel-title">{info.title}</div>
            <div className="conv-live-tab-skel-bar is-wide" />
            <div className="conv-live-tab-skel-bar is-mid" />
          </div>
        )}
      </div>

      <div className="conv-tab-preview-footer">
        <SiteLogo faviconUrl={info.faviconUrl} pageUrl={info.url} size={13} />
        <div className="conv-tab-preview-meta">
          <span className="conv-tab-preview-title">{info.title}</span>
          {(live && preview.statusText) ? (
            <span className="conv-tab-preview-sub">
              {preview.statusText}
              {info.host ? ` · ${info.host}` : ""}
            </span>
          ) : (
            info.host && <span className="conv-tab-preview-sub">{info.host}</span>
          )}
        </div>
      </div>
    </div>
  );
};

export const AgentMessageCard: React.FC<{
  message: ChatMessageView;
  compact?: boolean;
  tabs?: TabSnapshot[];
  onFocusTab?: (tabId?: string, url?: string) => void;
  onCloseTab?: (tabId: string) => void;
  onStopSubagent?: (subagentId: string) => void;
}> = React.memo(({ message, compact = false, tabs, onFocusTab, onCloseTab, onStopSubagent }) => {
  const [elapsedNow, setElapsedNow] = useState<number>(() => Date.now());
  const [thinkingExpanded, setThinkingExpanded] = useState(false);
  const [expandedRunKeys, setExpandedRunKeys] = useState<Record<string, boolean>>({});
  const [copiedReply, setCopiedReply] = useState(false);
  const [journalTreeOverride, setJournalTreeOverride] = useState<boolean | null>(null);

  useEffect(() => {
    if (!message.streaming) return;
    const id = window.setInterval(() => setElapsedNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [message.streaming]);

  if (message.role === "user") {
    const slashParsed = parseLeadingSlashCommand(message.text);
    return (
      <div className="agent-msg-row user">
        <div className="agent-user-bubble">
          {message.attachments && message.attachments.length > 0 && (
            <AttachmentBadgeList attachments={message.attachments} />
          )}
          <div className="agent-user-text">
            {slashParsed ? (
              <>
                <span className="user-slash-pill">/{slashParsed.command}</span>
                {slashParsed.args ? <span> {slashParsed.args}</span> : null}
              </>
            ) : (
              message.text
            )}
          </div>
          <div className="agent-msg-meta">
            <span>Sent {formatRelativeAge(message.timestamp)}</span>
          </div>
          {message.reaction && (
            <span
              className="agent-user-reaction-pill"
              title={message.reaction === "salute" ? "Salute" : "Got it"}
              aria-label={message.reaction === "salute" ? "Salute reaction" : "Thumbs up reaction"}
            >
              {message.reaction === "salute" ? "🫡" : "👍"}
            </span>
          )}
        </div>
      </div>
    );
  }

  if (message.isAck) {
    return (
      <div className="agent-msg-row assistant">
        <div className="agent-reply-cloud agent-ack-cloud">
          <span className="agent-ack-text">{message.text}</span>
        </div>
      </div>
    );
  }

  if (message.role === "system") {
    const isErr = /^(?:AI error:|Model|.*unavailable|.*failed|.*limit|.*HTTP\s+\d+)/i.test(
      message.text.trim(),
    );
    return (
      <div className="agent-msg-row system">
        <div className={`agent-system-pill ${isErr ? "is-error" : ""}`}>
          <IconShield size={12} />
          <span className="agent-system-pill-text">{message.text}</span>
        </div>
      </div>
    );
  }

  const thinkingElapsed = message.streaming
    ? formatDurationSeconds(elapsedNow - message.timestamp)
    : undefined;
  const trimmedText = (message.text || "").trim();
  const trimmedThinking = (message.thinkingText || "").trim();
  const thoughtHeading = trimmedThinking
    ? summarizeThinkingHeading(trimmedThinking)
    : "Thinking...";
  const filteredToolCalls = (message.toolCalls ?? []).filter((t) => classifyStepCategory(t.name) !== null);
  const chronologicalRuns = groupToolCallsChronologically(filteredToolCalls);
  const hasTools = filteredToolCalls.length > 0;
  const hasRunningTool = Boolean(
    filteredToolCalls.some((t) => t.status === "running" || t.status === "waiting_feedback"),
  );
  const hasRunningSubagent = Boolean(message.subagents?.some((sa) => sa.status === "running"));
  const isCompletedRun =
    !message.streaming &&
    (hasTools || Boolean(message.subagents?.length)) &&
    !hasRunningTool &&
    !hasRunningSubagent;

  const effectiveTabPreviews = collectMessageTabPreviews(message);

  const hasOnlySubagentDelegationTool =
    Boolean(message.subagents?.length) &&
    filteredToolCalls.length > 0 &&
    filteredToolCalls.every((t) => t.name === "delegate_subagents");
  const showTraceSection = chronologicalRuns.length > 0 && !hasOnlySubagentDelegationTool;
  const isActiveWork = Boolean(message.streaming || hasRunningTool || hasRunningSubagent);
  const showConversationTabPreview =
    effectiveTabPreviews.length > 0 &&
    (isActiveWork || effectiveTabPreviews.some((p) => Boolean(p.screenshotDataUrl)));

  if (message.journalStep) {
    const jStep = message.journalStep;
    const isStepRunning = jStep.status === "running" || hasRunningTool || hasRunningSubagent || Boolean(message.streaming);
    const isTreeOpen = journalTreeOverride !== null ? journalTreeOverride : isStepRunning;
    const actionCount = filteredToolCalls.length + (message.subagents?.length ?? 0);
    const stepHeading = trimmedText || jStep.title;
    const hasExpandableContent = actionCount > 0 || Boolean(jStep.lastError && jStep.status !== "done");
    const statusClass =
      jStep.status === "done"
        ? "is-done"
        : jStep.status === "unfinished" || jStep.status === "failed"
          ? "is-unfinished"
          : "is-running";

    return (
      <div className="agent-msg-row assistant">
        <div className="agent-journal-step-wrap">
          <div
            className={`agent-reply-cloud agent-journal-step-cloud ${statusClass} ${hasExpandableContent ? "is-clickable" : ""}`}
            onClick={() => {
              if (!hasExpandableContent) return;
              setJournalTreeOverride((prev) => (prev === null ? !isTreeOpen : !prev));
            }}
          >
            <span className={`agent-journal-status-dot ${statusClass}`} aria-hidden="true">
              {jStep.status === "done" ? <IconCheck size={9} /> : null}
            </span>
            <span className="agent-journal-step-heading">{stepHeading}</span>
            {hasExpandableContent && (
              <button
                type="button"
                className={`agent-journal-chevron-btn ${isTreeOpen ? "is-open" : ""}`}
                aria-expanded={isTreeOpen}
                onClick={(e) => {
                  e.stopPropagation();
                  setJournalTreeOverride((prev) => (prev === null ? !isTreeOpen : !prev));
                }}
                title={isTreeOpen ? "Hide actions" : "Show actions"}
              >
                {actionCount > 0 && <span className="agent-journal-action-count">{actionCount}</span>}
                <IconChevronDown size={12} />
              </button>
            )}
          </div>

          {isTreeOpen && hasExpandableContent && (
            <div className="agent-journal-step-tree">
              {jStep.lastError && jStep.status !== "done" && (
                <div className="agent-journal-step-note is-error">
                  {jStep.lastError}
                </div>
              )}
              {message.subagents && message.subagents.length > 0 && (
                <SubagentBranchTree
                  subagents={message.subagents}
                  compact={compact}
                  tabs={tabs}
                  onFocusTab={onFocusTab}
                  onCloseTab={onCloseTab}
                  onStopSubagent={onStopSubagent}
                />
              )}
              {showTraceSection && (
                <div className="trace-live-wrap">
                  <ExecutionTraceMatrix
                    toolCalls={filteredToolCalls}
                    compact={compact}
                    tabs={tabs}
                    onFocusTab={onFocusTab}
                    expandedKeys={expandedRunKeys}
                    onToggleExpand={(runKey) =>
                      setExpandedRunKeys((prev) => ({
                        ...prev,
                        [runKey]: !prev[runKey],
                      }))
                    }
                  />
                </div>
              )}
            </div>
          )}

          {message.presentation && (
            <GenerativeCardView card={message.presentation} onFocusTab={onFocusTab} />
          )}

          {message.createdFiles && message.createdFiles.length > 0 && (
            <CreatedFilesAttachmentList
              files={message.createdFiles}
              onFocusTab={onFocusTab}
            />
          )}

          {showConversationTabPreview && (
            <ConversationTabPreviewCard
              previews={effectiveTabPreviews}
              live={isActiveWork}
              tabs={tabs}
              onFocusTab={onFocusTab}
            />
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="agent-msg-row assistant">
      <div className="agent-assistant-card">
        {(trimmedThinking || (message.streaming && !trimmedText && !hasTools)) && (
          <div className={`agent-thinking-block ${thinkingExpanded ? "is-open" : ""}`}>
            <button
              type="button"
              className="agent-thinking-summary"
              aria-expanded={thinkingExpanded}
              onClick={() => {
                if (trimmedThinking) setThinkingExpanded((v) => !v);
              }}
            >
              <span className={`agent-thinking-brain ${message.streaming ? "is-live" : ""}`}>
                <IconBrain size={14} />
              </span>
              <span className="agent-thinking-title">{thoughtHeading}</span>
              {thinkingElapsed && (
                <span className="agent-thinking-time">{thinkingElapsed}</span>
              )}
              {trimmedThinking && (
                <span className={`agent-thinking-chevron ${thinkingExpanded ? "is-open" : ""}`}>
                  <IconChevronDown size={13} />
                </span>
              )}
            </button>
            {thinkingExpanded && trimmedThinking && (
              <div className="agent-thinking-body">{trimmedThinking}</div>
            )}
          </div>
        )}

        {message.subagents && message.subagents.length > 0 && (
          <SubagentBranchTree
            subagents={message.subagents}
            compact={compact}
            tabs={tabs}
            onFocusTab={onFocusTab}
            onCloseTab={onCloseTab}
            onStopSubagent={onStopSubagent}
          />
        )}

        {showTraceSection && !isCompletedRun && (
          <div className="trace-live-wrap">
            <ExecutionTraceMatrix
              toolCalls={filteredToolCalls}
              compact={compact}
              tabs={tabs}
              onFocusTab={onFocusTab}
              expandedKeys={expandedRunKeys}
              onToggleExpand={(runKey) =>
                setExpandedRunKeys((prev) => ({
                  ...prev,
                  [runKey]: !prev[runKey],
                }))
              }
            />
          </div>
        )}

        {showTraceSection && isCompletedRun && (
          <div className="trace-chronological-groups">
            {chronologicalRuns.map((run) => {
              const isRunOpen = Boolean(expandedRunKeys[run.key]);
              const runFavicons = collectOpenedWebsiteFavicons(run.items, tabs);
              const runTitle = formatGroupTitle(run, tabs);
              return (
                <div key={run.key} className="trace-chronological-group-item">
                  <div className="trace-collapsed-summary-wrap">
                    <button
                      type="button"
                      className={`trace-collapsed-toggle ${isRunOpen ? "is-expanded" : ""}`}
                      onClick={() =>
                        setExpandedRunKeys((prev) => ({
                          ...prev,
                          [run.key]: !prev[run.key],
                        }))
                      }
                    >
                      <span>{runTitle}</span>
                      {run.items.length > 1 && (
                        <span className="trace-group-count">{run.items.length}</span>
                      )}
                      <span className={`agent-thinking-chevron ${isRunOpen ? "is-open" : ""}`}>
                        <IconChevronDown size={12} />
                      </span>
                    </button>
                    {runFavicons.length > 0 && (
                      <div className="trace-crescent-favicons" aria-label="Sites in group">
                        {runFavicons.map((site, idx) => (
                          <button
                            key={site.key}
                            type="button"
                            className="trace-crescent-favicon-item"
                            style={idx > 0 ? { marginLeft: -6, zIndex: idx + 1 } : { zIndex: 1 }}
                            title={site.host}
                            onClick={() => onFocusTab?.(site.tabId, site.url)}
                          >
                            <SiteLogo faviconUrl={site.faviconUrl} pageUrl={site.url} size={13} />
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  {isRunOpen && (
                    <div className="trace-group-expanded-body">
                      <ActionGroupDetails
                        items={run.items}
                        tabs={tabs}
                        onFocusTab={onFocusTab}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {trimmedText && (
          <div className="agent-reply-cloud">
            <AgentRichText text={message.text} />
            {!message.streaming && (
              <div className="agent-reply-actions">
                <button
                  type="button"
                  className="agent-reply-copy-btn"
                  title="Copy response"
                  onClick={() => {
                    void navigator.clipboard?.writeText(message.text).then(() => {
                      setCopiedReply(true);
                      window.setTimeout(() => setCopiedReply(false), 1600);
                    });
                  }}
                >
                  {copiedReply ? "Copied" : "Copy"}
                </button>
              </div>
            )}
          </div>
        )}

        {message.presentation && (
          <GenerativeCardView card={message.presentation} onFocusTab={onFocusTab} />
        )}

        {message.createdFiles && message.createdFiles.length > 0 && (
          <CreatedFilesAttachmentList
            files={message.createdFiles}
            onFocusTab={onFocusTab}
          />
        )}

        {showConversationTabPreview && (
          <ConversationTabPreviewCard
            previews={effectiveTabPreviews}
            live={isActiveWork}
            tabs={tabs}
            onFocusTab={onFocusTab}
          />
        )}

        {message.streaming && (trimmedThinking || hasTools) && (
          <div className="agent-working-footer">
            Working for {formatDurationSeconds(elapsedNow - message.timestamp)}
          </div>
        )}
      </div>
    </div>
  );
});

export const LiveTabPreviewDock: React.FC<{
  preview?: LiveTabPreview;
  running?: boolean;
  onFocusTab?: (tabId?: string, url?: string) => void;
}> = ({ preview, running = false, onFocusTab }) => {
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [liveStreamActive, setLiveStreamActive] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const tabId = preview?.tabId;

  useEffect(() => {
    if (!running || !tabId) {
      setLiveStreamActive(false);
      return;
    }
    const api = (window as unknown as {
      vizzardAPI?: {
        invoke: (ch: string, p: unknown) => Promise<{ ok?: boolean; lease?: { mediaSourceId?: string } }>;
      };
    }).vizzardAPI;
    if (!api?.invoke || !navigator.mediaDevices?.getUserMedia) return;

    let cancelled = false;
    let activeStream: MediaStream | null = null;
    let renewTimer: ReturnType<typeof setInterval> | null = null;

    void api
      .invoke("preview:request-lease", { tabId })
      .then(async (res) => {
        const sourceId = res?.ok ? res.lease?.mediaSourceId : undefined;
        if (cancelled || !sourceId) return;
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            mandatory: {
              chromeMediaSource: "tab",
              chromeMediaSourceId: sourceId,
              maxWidth: 1280,
              maxHeight: 720,
              maxFrameRate: 15,
            },
          } as unknown as MediaTrackConstraints,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        activeStream = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          void videoRef.current.play().catch(() => {});
        }
        setLiveStreamActive(true);
        renewTimer = setInterval(() => {
          void api.invoke("preview:renew-lease", { tabId }).catch(() => {});
        }, 12_000);
      })
      .catch(() => {
        if (!cancelled) setLiveStreamActive(false);
      });

    return () => {
      cancelled = true;
      if (renewTimer) clearInterval(renewTimer);
      if (activeStream) {
        activeStream.getTracks().forEach((t) => t.stop());
      }
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
      setLiveStreamActive(false);
      void api.invoke("preview:revoke-lease", { tabId }).catch(() => {});
    };
  }, [running, tabId]);

  if (!preview || (!preview.screenshotDataUrl && !liveStreamActive)) return null;

  let displayHost = "Live tab";
  if (preview.url) {
    try {
      displayHost = new URL(preview.url).hostname.replace(/^www\./, "") || preview.url;
    } catch {
      displayHost = preview.title || "Live tab";
    }
  } else if (preview.title) {
    displayHost = preview.title;
  }

  return (
    <>
      <div className="live-tab-preview-dock" aria-label="Live active tab preview">
        <div
          className="live-tab-preview-card"
          title={preview.title ? `${preview.title} — ${preview.url ?? ""}` : preview.url ?? "Live tab preview"}
        >
          <div className="live-tab-preview-tabbar">
            <span className="live-tab-preview-identity">
              <SiteLogo faviconUrl={preview.faviconUrl} pageUrl={preview.url} size={12} />
              <span className="live-tab-preview-host">{displayHost}</span>
            </span>
            <span className="live-tab-preview-controls">
              {running && <IconCursorPointer size={11} />}
              {onFocusTab && (preview.tabId || preview.url) && (
                <button
                  type="button"
                  className="live-tab-preview-jump"
                  title="Switch to live tab"
                  aria-label="Switch to live tab"
                  onClick={() => onFocusTab(preview.tabId, preview.url)}
                >
                  <IconExternalLink size={11} />
                </button>
              )}
            </span>
          </div>
          <button
            type="button"
            className="live-tab-preview-frame"
            onClick={() => setLightboxOpen(true)}
            title="Expand live tab snapshot"
          >
            <video
              ref={videoRef}
              autoPlay
              muted
              playsInline
              className="live-tab-preview-img"
              style={{ display: liveStreamActive ? "block" : "none" }}
            />
            {!liveStreamActive && preview.screenshotDataUrl && (
              <img
                src={preview.screenshotDataUrl}
                alt={preview.title || displayHost}
                className="live-tab-preview-img"
              />
            )}
          </button>
        </div>
      </div>

      {lightboxOpen && (
        <div
          className="live-preview-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="Expanded live tab preview"
          onClick={() => setLightboxOpen(false)}
        >
          <div className="live-preview-lightbox-card" onClick={(e) => e.stopPropagation()}>
            <div className="live-preview-lightbox-head">
              <span className="live-tab-preview-identity">
                <SiteLogo faviconUrl={preview.faviconUrl} pageUrl={preview.url} size={14} />
                <strong>{preview.title || displayHost}</strong>
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                {onFocusTab && (preview.tabId || preview.url) && (
                  <button
                    type="button"
                    className="pill-btn primary"
                    onClick={() => {
                      setLightboxOpen(false);
                      onFocusTab(preview.tabId, preview.url);
                    }}
                  >
                    Open tab
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => setLightboxOpen(false)}
                  aria-label="Close preview"
                >
                  <IconClose size={14} />
                </button>
              </div>
            </div>
            <img
              src={preview.screenshotDataUrl}
              alt={preview.title || displayHost}
              className="live-preview-lightbox-img"
            />
          </div>
        </div>
      )}
    </>
  );
};

export const AgentRequestsStack: React.FC<{
  requests: UserRequestView[];
  savablePrompts: SavablePromptItem[];
  onAnswerRequest: (
    requestId: string,
    answer: UserRequestAnswer,
  ) => Promise<{ handled?: boolean; savableLogin?: SavableLoginSummary } | void>;
  onSavableLogin: (info: { requestId: string; host: string }) => void;
  onSaveVaultLogin: (requestId: string) => void;
  onDismissSavablePrompt: (requestId: string) => void;
}> = ({
  requests,
  savablePrompts,
  onAnswerRequest,
  onSavableLogin,
  onSaveVaultLogin,
  onDismissSavablePrompt,
}) => {
  const [textDrafts, setTextDrafts] = useState<Record<string, string>>({});

  return (
    <>
      {requests.map((req) => {
        const challengeLabel = formatChallengeBadge(req.challenge);
        const isQuestion = req.purpose === "question";
        const isPausedHandoff = req.stage.kind === "verifying" || req.purpose === "payment";
        const showTakeOverControls = !isPausedHandoff && req.stage.kind === "waiting";
        return (
          <div key={req.id} className="agent-request-card">
            <div className="agent-request-head">
              <strong>
                {challengeLabel ||
                  (isQuestion
                    ? "Agent question"
                    : req.purpose === "sign-in"
                      ? "Sign-in required"
                      : req.purpose === "captcha"
                        ? "Verification required"
                        : "Manual handoff")}
              </strong>
              <span className="agent-request-badge">
                {req.origin || req.purpose}
              </span>
            </div>

            {req.reason && <div className="agent-request-reason">{req.reason}</div>}

            {!isQuestion && req.pageId ? (
              <>
                <BrowserHandoff
                  request={req}
                  paused={isPausedHandoff}
                  onReturnToAi={async (requestId) => {
                    const res = await onAnswerRequest(requestId, { action: "return" });
                    return { handled: Boolean(res?.handled), savableLogin: res?.savableLogin };
                  }}
                  onAbort={(requestId) => {
                    void onAnswerRequest(requestId, { action: "cancel" });
                  }}
                  onSavableLogin={onSavableLogin}
                />
                {showTakeOverControls && (
                  <div className="agent-request-actions">
                    <button
                      type="button"
                      className="pill-btn primary"
                      onClick={() => void onAnswerRequest(req.id, { action: "take-over" })}
                    >
                      Take over
                    </button>
                    <button
                      type="button"
                      className="pill-btn"
                      onClick={() => void onAnswerRequest(req.id, { action: "skip" })}
                    >
                      Skip
                    </button>
                    <button
                      type="button"
                      className="pill-btn"
                      onClick={() => void onAnswerRequest(req.id, { action: "cancel" })}
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </>
            ) : (
              <>
                {req.questions && req.questions.length > 0 && req.questions[0]!.options.length > 0 ? (
                  <div className="agent-request-actions">
                    {req.questions[0]!.options.map((opt) => (
                      <button
                        key={opt}
                        type="button"
                        className="pill-btn"
                        onClick={() =>
                          void onAnswerRequest(req.id, { action: "reply", reply: opt })
                        }
                      >
                        {opt}
                      </button>
                    ))}
                  </div>
                ) : (
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      className="field-input"
                      placeholder="Reply to agent"
                      value={textDrafts[req.id] ?? ""}
                      onChange={(e) =>
                        setTextDrafts((prev) => ({ ...prev, [req.id]: e.target.value }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          const text = (textDrafts[req.id] ?? "").trim();
                          if (text) {
                            void onAnswerRequest(req.id, { action: "reply", reply: text });
                          }
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="pill-btn primary"
                      onClick={() => {
                        const text = (textDrafts[req.id] ?? "").trim();
                        if (text) {
                          void onAnswerRequest(req.id, { action: "reply", reply: text });
                        }
                      }}
                    >
                      Send
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        );
      })}

      {savablePrompts.map((prompt) => (
        <div key={`save-${prompt.requestId}`} className="agent-request-card vault-offer">
          <div className="agent-request-head">
            <strong>Save credentials for {prompt.host}</strong>
            <button
              type="button"
              className="icon-btn"
              onClick={() => onDismissSavablePrompt(prompt.requestId)}
            >
              <IconClose size={11} />
            </button>
          </div>
          {prompt.error && <div className="agent-request-blocked">{prompt.error}</div>}
          <div className="agent-request-actions">
            <button
              type="button"
              className="pill-btn primary"
              disabled={prompt.saving || prompt.saved}
              onClick={() => onSaveVaultLogin(prompt.requestId)}
            >
              {prompt.saved ? "Saved to Vault" : prompt.saving ? "Saving..." : "Save login to Vault"}
            </button>
            <button
              type="button"
              className="pill-btn"
              onClick={() => onDismissSavablePrompt(prompt.requestId)}
            >
              Not now
            </button>
          </div>
        </div>
      ))}
    </>
  );
};

const PERMISSION_OPTIONS: Array<{
  mode: AgentPermissionMode;
  label: string;
  shortLabel: string;
  description: string;
}> = [
  {
    mode: "ask_before_action",
    label: "Ask before action",
    shortLabel: "Ask before action",
    description: "Confirm before clicks, scripts, and page edits",
  },
  {
    mode: "ask_necessary",
    label: "Ask necessary steps",
    shortLabel: "Ask necessary",
    description: "Auto-run safe reads; prompt only on risky steps",
  },
  {
    mode: "autopilot",
    label: "Autopilot",
    shortLabel: "Autopilot",
    description: "All scripts, tasks, and clicks run seamlessly automated",
  },
];

export const PermissionShieldPicker: React.FC<{
  mode: AgentPermissionMode;
  onChange: (mode: AgentPermissionMode) => void;
  direction?: "up" | "down";
  compact?: boolean;
  iconOnly?: boolean;
}> = ({ mode, onChange, direction = "up", compact = false, iconOnly = false }) => {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const current = PERMISSION_OPTIONS.find((o) => o.mode === mode) ?? PERMISSION_OPTIONS[1]!;

  return (
    <div
      ref={wrapRef}
      className={`perm-shield-wrap ${compact ? "is-compact" : ""} mode-${current.mode}`}
    >
      <button
        type="button"
        className={`perm-shield-trigger ${open ? "is-open" : ""} mode-${current.mode}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`Agent permissions: ${current.label}`}
        onClick={() => setOpen((v) => !v)}
      >
        <IconShield size={compact ? 12 : 13} />
        {!iconOnly && <span className="perm-shield-label">{current.shortLabel}</span>}
        <IconChevronDown size={11} />
      </button>

      {open && (
        <div
          className={`perm-shield-menu dir-${direction}`}
          role="menu"
          aria-label="Agent permission mode"
        >
          <div className="perm-shield-menu-head">Agent Permissions</div>
          {PERMISSION_OPTIONS.map((opt) => {
            const active = opt.mode === current.mode;
            return (
              <button
                key={opt.mode}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                className={`perm-shield-option ${active ? "is-active" : ""}`}
                onClick={() => {
                  onChange(opt.mode);
                  setOpen(false);
                }}
              >
                <div className="perm-shield-option-top">
                  <span className="perm-shield-option-title">{opt.label}</span>
                  {active && <span className="perm-shield-check">Active</span>}
                </div>
                <div className="perm-shield-option-desc">{opt.description}</div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
