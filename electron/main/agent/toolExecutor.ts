import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { WebContents } from "electron";
import { isIncognitoWorkspace, type BrowserSettings } from "../../../shared/types";
import type { AgentToolDefinition, McpIntegrationPort, TaskPort, ToolExecutionOutput } from "../ports";
import { forgetSentMemory } from "./sentMemory";
import type { ApprovalPort } from "../ports/approvals";
import type { TrustGatePort } from "../ports/trust";
import type { ConfirmedExecutionHandle, RichApprovalService } from "../trust/approvals";

type ToolApprovalService = ApprovalPort &
  Partial<
    Pick<
      RichApprovalService,
      "confirm" | "decline" | "beginConfirmedExecution" | "executeConfirmed"
    >
  >;
import {
  getRootSessionId,
  isSubagentSessionId,
  pageIsProtected,
} from "../core/driveStateMachine";
import { BrowserTargetChangedError, parseModifierFlags } from "../browser/cdpSession";
import {
  ChallengeAttemptTracker,
  inspectTabForChallenge,
} from "../browser/challengeDetector";
import type { TabPoolManager, TabRuntime } from "../browser/tabManager";
import { createTabPageDiffer, filterSnapshotLines } from "../browser/pageDiff";
import {
  assertSafeUrlForLLM,
  redactSensitiveUrlParams,
  wrapUntrusted,
} from "../browser/urlUtils";
import {
  discoverTabWebMcpTools,
  formatWebMcpPromptSummary,
  invokeTabWebMcpTool,
} from "../browser/webMcp";
import { fetchPublicContent, searchPublicWeb } from "../network/publicWeb";
import {
  assertPublicAgentUrl,
  isLiteralPrivateOrLocalUrl,
  type AddressResolver,
} from "../network/ssrfGuard";
import type { KeepOutStore } from "../security/keepOutStore";
import type { MemoryService } from "../memory/memoryService";
import type { MemoryArea } from "../ports/memory";
import type { VizzardDatabasePort } from "../ports/storage";
import { fetchEligibleOwnerMessages } from "../memory/memoryLearning";
import { MEMORY_AREAS } from "../memory/memoryTree";
import { createErrorRedactor, redactSecretText } from "../security/redaction";
import { buildReaderUrl } from "../documents/filePreview";
import {
  generateDocxBuffer,
  generatePptxBuffer,
  generateXlsxBuffer,
  resolveSafeOutputFilePath,
} from "../documents/officeFormats";
import { getCurrentAdmissionGate } from "./admissions";
import {
  BROWSER_RUN_MAX_OUTPUT_CHARS,
  BROWSER_RUN_PAGE_METHODS,
  BrowserScriptWritesError,
  runBrowserScript,
  stepCommitsState,
  type BrowserRunAction,
} from "./browserRun";
import type { createContextOutput } from "./contextOutput";
import {
  DownloadQuarantine,
  MAX_BROWSER_DOWNLOAD_BYTES,
  waitForElectronDownloadItem,
  type TabWaitOptions,
} from "./browserWatch";
import type { AgentRateLimiter } from "./rateLimiter";
import { TaskCoordinator } from "./tasks";
import { withoutCard } from "./toolProgress";
import type { UserRequestsManager } from "./userRequests";
import { ActionLocatorCacheStore, type CachedActionKind } from "./actionCache";
import { WorkflowScriptsStore } from "./workflowScripts";
import type { LearnedSkillsService } from "../memory/learnedSkills";
import {
  SemanticRecipesStore,
  type SemanticRecipeStep,
  type SemanticTarget,
} from "./semanticRecipes";
import { TaskJournalService, type JournalStepInput } from "./taskJournal";
import { SessionRagStore } from "./sessionRag";

export type { AgentToolDefinition, ToolExecutionOutput };

const BLOB_DOWNLOAD_CHUNK_BYTES = 4 * 1024 * 1024;

async function readPageBlobDownload(
  webContents: WebContents,
  blobUrl: string,
  expectedOrigin: string,
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; mimeType: string } | { tooLarge: true }> {
  signal?.throwIfAborted();
  const key = `__vz_download_${crypto.randomUUID().replace(/-/g, "")}`;
  try {
    const metadata = await webContents.executeJavaScript(`(async () => {
      if (location.origin !== ${JSON.stringify(expectedOrigin)}) throw new Error("Page origin changed.");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      try {
        const response = await fetch(${JSON.stringify(blobUrl)}, { signal: controller.signal });
        if (!response.ok) throw new Error("Blob URL is no longer available.");
        const declaredLength = Number(response.headers.get("content-length"));
        if (Number.isFinite(declaredLength) && declaredLength > ${MAX_BROWSER_DOWNLOAD_BYTES}) {
          return { tooLarge: true };
        }
        const blob = await response.blob();
        if (blob.size > ${MAX_BROWSER_DOWNLOAD_BYTES}) return { tooLarge: true };
        const bytes = new Uint8Array(await blob.arrayBuffer());
        Object.defineProperty(globalThis, ${JSON.stringify(key)}, {
          value: bytes, configurable: true, enumerable: false,
        });
        return { size: bytes.byteLength, mimeType: blob.type || "application/octet-stream" };
      } finally {
        clearTimeout(timer);
      }
  })()`) as { size?: unknown; mimeType?: unknown; tooLarge?: unknown };

    signal?.throwIfAborted();
    if (metadata?.tooLarge === true) return { tooLarge: true };
    if (
      !metadata ||
      !Number.isSafeInteger(metadata.size) ||
      (metadata.size as number) < 0 ||
      (metadata.size as number) > MAX_BROWSER_DOWNLOAD_BYTES
    ) {
      throw new Error("The browser returned invalid blob download metadata.");
    }

    const expectedSize = metadata.size as number;
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < expectedSize; offset += BLOB_DOWNLOAD_CHUNK_BYTES) {
      signal?.throwIfAborted();
      const expectedChunkBytes = Math.min(
        BLOB_DOWNLOAD_CHUNK_BYTES,
        expectedSize - offset,
      );
      const encoded = (await webContents.executeJavaScript(`(() => {
        const bytes = globalThis[${JSON.stringify(key)}];
        if (!(bytes instanceof Uint8Array) || bytes.byteLength !== ${expectedSize}) {
          throw new Error("Blob download data expired.");
        }
        const part = bytes.subarray(${offset}, ${offset + BLOB_DOWNLOAD_CHUNK_BYTES});
        let binary = "";
        for (let index = 0; index < part.length; index += 32768) {
          binary += String.fromCharCode(...part.subarray(index, index + 32768));
        }
        return btoa(binary);
      })()`)) as unknown;
      if (typeof encoded !== "string") throw new Error("The browser returned an invalid blob chunk.");
      if (encoded.length > Math.ceil(expectedChunkBytes / 3) * 4) {
        throw new Error("The browser returned an oversized blob chunk.");
      }
      const chunk = Buffer.from(encoded, "base64");
      if (chunk.byteLength !== expectedChunkBytes) {
        throw new Error("Blob download chunk size check failed.");
      }
      chunks.push(chunk);
    }
    signal?.throwIfAborted();
    const bytes = Buffer.concat(chunks);
    if (bytes.byteLength !== expectedSize) throw new Error("Blob download size check failed.");
    return {
      bytes,
      mimeType:
        typeof metadata.mimeType === "string" ? metadata.mimeType : "application/octet-stream",
    };
  } finally {
    if (!webContents.isDestroyed()) {
      await webContents.executeJavaScript(`delete globalThis[${JSON.stringify(key)}]`).catch(() => {});
    }
  }
}

export const AGENT_TOOL_DEFINITIONS: AgentToolDefinition[] = [
  {
    name: "tab_list",
    description: "List all open browser tabs with IDs, titles, URLs, and current control mode.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "tab_open",
    description: "Open a new browser tab at a given HTTPS/HTTP URL and claim AI drive control. Returns the initial compact AX/DOM snapshot (`@eN` refs, viewport, text excerpt; no screenshot) by default so you skip a separate `tab_read` turn — pass `observe: false` to skip.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Target URL to open." },
        focus: { type: "boolean", description: "Whether to focus the new tab immediately." },
        observe: { type: "boolean", description: "Defaults to true: include a compact AX/DOM snapshot with @eN refs immediately after load (no screenshot). Pass false to skip." },
      },
      required: ["url"],
    },
  },
  {
    name: "tab_navigate",
    description: "Navigate an existing tab to a new URL, paced by the domain rate limiter. Returns the new compact AX/DOM snapshot (`@eN` refs, viewport, text excerpt; no screenshot) by default so you skip a separate `tab_read` turn — pass `observe: false` to skip.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        url: { type: "string" },
        observe: { type: "boolean", description: "Defaults to true: include a compact AX/DOM snapshot with @eN refs immediately after load (no screenshot). Pass false to skip." },
      },
      required: ["tabId", "url"],
    },
  },
  {
    name: "tab_focus",
    description: "Switch the visible active tab in the browser window.",
    parameters: {
      type: "object",
      properties: { tabId: { type: "string" } },
      required: ["tabId"],
    },
  },
  {
    name: "tab_close",
    description: "Close an existing tab by tabId.",
    parameters: {
      type: "object",
      properties: { tabId: { type: "string" } },
      required: ["tabId"],
    },
  },
  {
    name: "tab_read",
    description:
      "Read AXTree elements with @eN refs, trimmed CSS boxes, focused element, and visible text. AXTree-first (0 screenshots on normal DOM pages; pass includeScreenshot: true/false to override).",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        selector: { type: "string" },
        includeScreenshot: { type: "boolean" },
        includeLocations: { type: "boolean", description: "Include CSS boxes for all visible @eN controls." },
        full: { type: "boolean" },
        diff: { type: "boolean" },
        offset: { type: "number" },
        filter: { type: "string", description: "Substring or /regex/flags filter keeping enclosing headers." },
        maxDepth: { type: "number" },
        compact: { type: "boolean" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_screenshot",
    description:
      "Capture 1:1 CSS viewport JPEG of a tab. Optional selector/rect crop (use fromCrop: true when clicking) and annotate: true Set-of-Mark badges (click via mark).",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        selector: { type: "string" },
        rect: {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
          },
          required: ["x", "y", "width", "height"],
        },
        annotate: { type: "boolean" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_diff",
    description:
      "Inspect an incremental LCS line diff of a tab's interactive controls and text since the previous read/diff (returns unchanged notice or only Added/Removed lines unless full=true).",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        full: { type: "boolean" },
        includeScreenshot: { type: "boolean" },
        filter: { type: "string" },
        maxDepth: { type: "number" },
        compact: { type: "boolean" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_read_markdown",
    description:
      "Extract clean readable Markdown from the main article/body of a tab.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_find_by_text",
    description: "Search visible page text lines by substring or regex with surrounding context.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        text: { type: "string" },
        ignoreCase: { type: "boolean" },
      },
      required: ["tabId", "text"],
    },
  },
  {
    name: "tab_webmcp_list",
    description:
      "Discover native WebMCP tools exposed by the page (`document.modelContext` / `navigator.modelContext` and declarative `<form toolname=...>` HTML tools) across frames so you can execute multi-field actions in 1 fast call.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_webmcp_call",
    description:
      "Invoke a WebMCP tool advertised by the page (from tab_read or tab_webmcp_list) directly via its structured schema in 1 fast round-trip instead of manual multi-step clicking/typing.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        toolName: { type: "string", description: "Exact WebMCP tool name returned by tab_webmcp_list or tab_read." },
        arguments: {
          type: "object",
          description: "Key-value JSON arguments matching the WebMCP tool's inputSchema.",
          properties: {
            _: { type: "string", description: "Tool-specific JSON arguments matching the tool inputSchema." },
          },
        },
        allowSubmit: {
          type: "boolean",
          description: "For declarative <form toolname> tools without toolautosubmit, set true to submit the form immediately after populating fields.",
        },
      },
      required: ["tabId", "toolName"],
    },
  },
  {
    name: "tab_responses",
    description:
      "Start, read, or stop bounded same-origin JSON API response capture on a tab (2-min TTL, max 40 entries, retains 401/403/429 statuses, redacts secrets). Useful on data-heavy SPAs instead of fragile DOM scraping.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        action: { type: "string", enum: ["start", "read", "stop"] },
        pathPrefix: {
          type: "string",
          description: "Optional URL pathname prefix filter (e.g. '/api/v1/').",
        },
        limit: { type: "integer", minimum: 1, maximum: 40 },
        clear: { type: "boolean", description: "For action='read', clear buffer after reading." },
      },
      required: ["tabId", "action"],
    },
  },
  {
    name: "tab_find_elements",
    description:
      "Structured, paginated locator query across a page and open Shadow DOM (filter by role, name, text, testId, attribute, CSS selector, or container `within`). Returns up to 200 items per page without dumping full page snapshots.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        text: { type: "string" },
        testId: { type: "string" },
        selector: { type: "string" },
        within: { type: "string", description: "Optional container CSS selector to scope the search." },
        attrName: { type: "string" },
        attrValue: { type: "string" },
        exact: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        offset: { type: "integer", minimum: 0 },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_copy_from",
    description:
      "Click a copy button/control by @eN ref and return the redacted clipboard text delta captured immediately after the click.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        expectedVersion: { type: "number" },
      },
      required: ["tabId", "elementId"],
    },
  },
  {
    name: "tab_click",
    description:
      "Click by @eN ref, role+name, text, CSS selector, or 1:1 CSS viewport (x,y) (or crop-local with fromCrop, or Set-of-Mark via mark).",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        text: { type: "string" },
        selector: { type: "string" },
        index: { type: "integer", minimum: 0 },
        expectedVersion: { type: "number" },
        x: { type: "number" },
        y: { type: "number" },
        fromCrop: { type: "boolean" },
        mark: { type: "integer", minimum: 1 },
        intent: { type: "string", description: "Stable label cached in SQLite for self-healing reuse." },
        offsetX: { type: "number" },
        offsetY: { type: "number" },
        button: { type: "string", enum: ["left", "right", "middle"] },
        clickCount: { type: "integer", minimum: 1, maximum: 3 },
        doubleClick: { type: "boolean" },
        modifierKeys: { type: "array", items: { type: "string" } },
        observe: {
          anyOf: [
            { type: "boolean" },
            { type: "string", enum: ["auto", "diff"] },
          ],
          description: 'Default "auto": returns page_diff on nav/mutation.',
        },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_hover",
    description: "Hover pointer over @eN ref, role+name, text, selector, or CSS viewport (x,y).",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        text: { type: "string" },
        selector: { type: "string" },
        index: { type: "integer", minimum: 0 },
        expectedVersion: { type: "number" },
        x: { type: "number" },
        y: { type: "number" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_mouse",
    description:
      "Full low-level human mouse & trackpad control at resolved element targets (`@eN`, role/name, text, selector) or webpage-only 1:1 CSS viewport pixel coordinates `(x, y)` matching `<untrusted_element_locations>` / `tab_screenshot`: move along path, hold/release button, single/double/triple click, right/middle click, drag between coordinates, or dispatch directional wheel events.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        action: {
          type: "string",
          enum: ["move", "down", "up", "click", "dblclick", "triple_click", "right_click", "middle_click", "drag", "wheel"],
        },
        x: { type: "number" },
        y: { type: "number" },
        toX: { type: "number" },
        toY: { type: "number" },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        text: { type: "string" },
        selector: { type: "string" },
        index: { type: "integer", minimum: 0 },
        targetElementId: { type: "string" },
        button: { type: "string", enum: ["left", "right", "middle"] },
        modifierKeys: { type: "array", items: { type: "string" } },
        deltaX: { type: "number" },
        deltaY: { type: "number" },
        steps: { type: "integer", minimum: 1, maximum: 20 },
      },
      required: ["tabId", "action"],
    },
  },
  {
    name: "tab_type",
    description:
      "Focus and type text with realistic human keystrokes (or paste bulk text) into an input addressed by semantic ref, role/name, visible text/label, CSS selector, or coordinates `(x, y)`. Set `submit: true` to press Enter after typing.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        textTarget: { type: "string" },
        selector: { type: "string" },
        x: { type: "number" },
        y: { type: "number" },
        fromCrop: { type: "boolean" },
        intent: { type: "string", description: "Stable label cached for reuse (skips sensitive fields)." },
        index: { type: "integer", minimum: 0 },
        expectedVersion: { type: "number" },
        text: { type: "string" },
        replace: { type: "boolean" },
        humanLike: { type: "boolean", description: "false = fast chunked insert on non-password fields." },
        delayMs: { type: "number" },
        submit: { type: "boolean" },
        observe: { type: "boolean" },
      },
      required: ["tabId", "text"],
    },
  },
  {
    name: "tab_edit_text",
    description:
      "Select text, select a range, copy, cut, paste, delete, or clear text inside an active element or focused page selection.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        action: {
          type: "string",
          enum: ["select_all", "select_range", "copy", "cut", "paste", "delete", "clear", "replace_selection"],
        },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        index: { type: "integer", minimum: 0 },
        text: { type: "string", description: "Text to paste/insert when action is paste or replace_selection (omit to paste OS clipboard)." },
        startOffset: { type: "integer", minimum: 0 },
        endOffset: { type: "integer", minimum: 0 },
      },
      required: ["tabId", "action"],
    },
  },
  {
    name: "tab_select",
    description: "Select an option on a <select> element addressed by semantic ref or exact accessible role and name from the latest tab_read.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        index: { type: "integer", minimum: 0 },
        expectedVersion: { type: "number" },
        option: { type: "string" },
      },
      required: ["tabId", "option"],
    },
  },
  {
    name: "tab_scroll",
    description:
      "Smoothly scroll the viewport, auto-detected SPA scroll pane, or targeted container (`elementId`, `selector`, `x`/`y`) up/down/left/right or to an edge (`toEdge`), or scroll an element matching visible `text` into view.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        toEdge: { type: "string", enum: ["top", "bottom", "left", "right"] },
        amount: { type: "number", description: "Positive scroll distance in pixels (default 400)." },
        deltaX: { type: "number" },
        deltaY: { type: "number" },
        text: { type: "string", description: "Scroll the live element matching this visible text into view." },
        x: { type: "number" },
        y: { type: "number" },
        elementId: { type: "string" },
        selector: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        index: { type: "integer", minimum: 0 },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_wait",
    description:
      "Wait deterministically for page events. Prefer event conditions (`text`, `selector`, `url`, or `load: \"networkidle\"`) over blind `waitMs` sleeps so waiting returns immediately as soon as the UI/judge settles (e.g. `text: \"Accepted\"` instead of `waitMs: 4000`; `text` defaults to 12s timeout and checks normalized whitespace, Monaco/CodeMirror/Ace code editors, and open shadow DOM).",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        load: { type: "string", enum: ["load", "domcontentloaded", "networkidle"] },
        url: { type: "string" },
        text: { type: "string" },
        selector: { type: "string" },
        waitMs: { type: "number" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_evaluate",
    description:
      "Evaluate JavaScript on the page. Always probes read-only first (throwOnSideEffect=true); requests Trust approval if DOM/state writes occur.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        script: { type: "string" },
      },
      required: ["tabId", "script"],
    },
  },
  {
    name: "tab_press_key",
    description:
      "Dispatch native trusted key presses or combos (e.g. `Enter`, `Escape`, `PageDown`, `Control+a`, `Shift+Enter`), optionally holding/releasing (`action: 'down' | 'up'`), repeating (`repeat`), or focusing a target first.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        key: { type: "string" },
        action: { type: "string", enum: ["press", "down", "up"] },
        repeat: { type: "integer", minimum: 1, maximum: 20 },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        index: { type: "integer", minimum: 0 },
        expectedVersion: { type: "number" },
        modifiers: { type: "number" },
        modifierKeys: { type: "array", items: { type: "string" } },
      },
      required: ["tabId", "key"],
    },
  },
  {
    name: "tab_check",
    description: "Check or uncheck a checkbox or switch by semantic ref or exact accessible role and name from the latest tab_read.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        index: { type: "integer", minimum: 0 },
        checked: { type: "boolean" },
        expectedVersion: { type: "number" },
      },
      required: ["tabId", "checked"],
    },
  },
  {
    name: "tab_drag",
    description:
      "Drag between semantic refs or exact accessible role and name pairs from the latest tab_read using native trusted mouse events. Use indexes when a name is repeated.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        index: { type: "integer", minimum: 0 },
        targetElementId: { type: "string" },
        targetRole: { type: "string" },
        targetName: { type: "string" },
        targetIndex: { type: "integer", minimum: 0 },
        expectedVersion: { type: "number" },
        targetExpectedVersion: { type: "number" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_interact_element",
    description:
      "Interact physically with any webpage element, custom slider, or document scrollbar thumb using human gestures: `click`, `double_click`, `triple_click`, `right_click`, `middle_click`, `press_and_hold`, `press_and_drag`, `double_click_and_drag` (e.g. double-click & drag a document scrollbar slider or canvas handle), `triple_click_and_drag`, `hover_and_click`, or `drag_to_percent` (`0..100`). Set `targetKind: 'scrollbar'` + `toPercent` or `dragByY` to drag any document/PDF/viewer scroll slider cleanly without guessing coordinates.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        gesture: {
          type: "string",
          enum: [
            "click",
            "double_click",
            "triple_click",
            "right_click",
            "middle_click",
            "press_and_hold",
            "press_and_drag",
            "double_click_and_drag",
            "triple_click_and_drag",
            "hover_and_click",
            "drag_to_percent",
          ],
        },
        targetKind: { type: "string", enum: ["element", "scrollbar", "slider"] },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        text: { type: "string" },
        selector: { type: "string" },
        index: { type: "integer", minimum: 0 },
        x: { type: "number" },
        y: { type: "number" },
        targetElementId: { type: "string" },
        toX: { type: "number" },
        toY: { type: "number" },
        dragByX: { type: "number" },
        dragByY: { type: "number" },
        toPercent: { type: "number", description: "Target percentage 0-100 along a scrollbar or slider track." },
        axis: { type: "string", enum: ["vertical", "horizontal"] },
        holdMs: { type: "number" },
        modifierKeys: { type: "array", items: { type: "string" } },
        steps: { type: "integer", minimum: 1, maximum: 20 },
        expectedVersion: { type: "number" },
        observe: { type: "boolean", description: "If true, return a compact page_diff after the gesture." },
      },
      required: ["tabId", "gesture"],
    },
  },
  {
    name: "tab_scroll_until",
    description:
      "Automatically scroll or drag the scrollbar through a long document, PDF viewer, question bank, or list until `matchText` is visible (optionally starting at `startPercent` and collecting all text up to `extractUntilText`, e.g. jump directly to Question 10 and extract through Question 20 in one fast call).",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        matchText: { type: "string", description: "Text to stop at (e.g. '10.' or 'Question 10')." },
        extractUntilText: { type: "string", description: "Optional end text (e.g. '21.') to collect multi-screen content through." },
        startPercent: { type: "number", description: "Optional initial scrollbar percentage (0-100) before scanning." },
        direction: { type: "string", enum: ["down", "up", "left", "right"] },
        stepPx: { type: "number" },
        maxScrolls: { type: "integer", minimum: 1, maximum: 25 },
        useScrollbarDrag: { type: "boolean" },
        elementId: { type: "string" },
        selector: { type: "string" },
        caseSensitive: { type: "boolean" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_download",
    description:
      "Download a file by URL, link/button control addressed by semantic ref or exact accessible role/name from the latest tab_read, or the PDF currently open in the tab into DownloadQuarantine (<= 50 MiB, SHA-256 verified, Windows Mark-of-the-Web stamped). Same-origin blob links are supported. `name` optionally sets the saved filename.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        url: { type: "string" },
        elementId: { type: "string" },
        linkRole: { type: "string", description: "Accessible role of the link or download control, such as link or button." },
        linkName: { type: "string", description: "Exact accessible name of the link or download control from the latest tab_read." },
        linkIndex: { type: "integer", minimum: 0, description: "Zero-based match index when this exact role and name occur more than once." },
        expectedVersion: { type: "number" },
        name: { type: "string" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_upload",
    description:
      "Upload a local file (<= 50 MiB, regular non-symlink file) into an `<input type=\"file\">` addressed by semantic ref, exact accessible role/name from the latest tab_read, or CSS selector after Trust commit approval.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        index: { type: "integer", minimum: 0 },
        selector: { type: "string" },
        filePath: { type: "string", description: "Single regular non-symlink local file path (<= 50 MiB)." },
        filePaths: {
          type: "array",
          items: { type: "string" },
          description: "Optional multiple regular non-symlink local file paths for <input type=\"file\" multiple>.",
        },
        expectedVersion: { type: "number" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_accept_dialog",
    description: "Accept an open JavaScript alert/confirm/prompt dialog via native CDP (`Page.handleJavaScriptDialog`).",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        text: { type: "string" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_dismiss_dialog",
    description: "Dismiss an open JavaScript alert/confirm/prompt dialog via native CDP (`Page.handleJavaScriptDialog`).",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_run",
    description:
      `Optional multi-step automation runner: execute dynamic JS workflows (loops, pagination, extraction, multi-filter sequences) in one isolated zero-network, zero-codegen VM script using frozen \`page\` RPC methods: ${BROWSER_RUN_PAGE_METHODS.join(", ")} (max 20 steps, 60s timeout). Never rely on hardcoded scripts; if a script fails twice or stops fitting the live page, abandon it and use direct atomic tools (\`tab_read\`, \`tab_click\`, \`tab_type\`, \`tab_scroll\`, \`tab_press_key\`). Never use bare DOM globals (\`document\`, \`window\`, \`fetch\`) directly. Exact signatures: \`page.evaluate(exprOrFn, ...args)\` accepts a JS string expression OR a pure function \`() => ...\` (no closures over VM variables; runs in the page DOM, read-only probed first). \`page.click(target)\` (and \`hover\`, \`fill\`, \`type\`, \`select\`, \`check\`, \`uncheck\`, \`drag\`) accept either a string (\`"@e12"\` ref or CSS selector) OR an object \`{ role, name, text, selector, elementId, index, x, y }\` (\`fill\`/\`type\`/\`select\` take value as arg 2). \`page.wait(ms)\` or \`page.wait({ waitMs, text, url, selector, load })\`. \`page.snapshot()\` returns an object \`{ url, text, ... }\`, not a raw string.`,
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        code: { type: "string" },
      },
      required: ["tabId", "code"],
    },
  },
  {
    name: "tab_request_takeover",
    description: "Hand control of a tab temporarily to the human user and wait until handed back.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        reason: { type: "string" },
      },
      required: ["tabId", "reason"],
    },
  },
  {
    name: "tab_request_sign_in",
    description:
      "Trigger a protected HTTPS sign-in takeover. Passwords & OTP inputs are wiped before hand-back.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        reason: { type: "string" },
      },
      required: ["tabId", "reason"],
    },
  },
  {
    name: "tab_request_payment",
    description:
      "Trigger a protected HTTPS payment takeover in the live handoff canvas so the owner enters card, CVV, or OTP directly without sensitive values entering JS, RAM, traces, or SQLite.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        reason: { type: "string" },
      },
      required: ["tabId", "reason"],
    },
  },
  {
    name: "ask_user",
    description: "Ask the user a structured question with choices and pause attached tab automation.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        options: { type: "array", items: { type: "string" } },
        tabId: { type: "string" },
      },
      required: ["prompt"],
    },
  },
  {
    name: "task",
    description:
      "Create, update, finish, list, reply to, or stop persistent background tasks with revision locks and wake_check monitors.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["start", "update", "finish", "list", "reply", "stop"],
        },
        id: { type: "string" },
        title: { type: "string" },
        doneWhen: { type: "string" },
        key: { type: "string" },
        now: { type: "string" },
        brief: { type: "string" },
        steps: { type: "array", items: { type: "string" } },
        stepIndex: { type: "number" },
        waitingFor: {
          type: "array",
          items: {
            type: "object",
            properties: {
              who: { type: "string" },
              via: { type: "string" },
            },
            required: ["who", "via"],
          },
        },
        nextCheck: { type: "string" },
        wakeCheck: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["url_change", "file_exists"] },
            target: { type: "string" },
            intervalMinutes: { type: "integer" },
            baseline: { type: "string" },
            etag: { type: "string" },
            lastModified: { type: "string" },
            selector: { type: "string" },
            failures: { type: "integer" },
          },
          required: ["kind", "target"],
        },
        status: { type: "string", enum: ["done", "cancelled"] },
        result: { type: "string" },
        verified: { type: "string" },
        ids: { type: "array", items: { type: "string" } },
        retry: { type: "boolean" },
      },
      required: ["action"],
    },
  },
  {
    name: "send_message",
    description:
      "Deliver a final result, progress update, or handoff acknowledgement to the owner. `intent: 'final'` auto-settles completed tasks cleanly.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string" },
        intent: { type: "string", enum: ["update", "final", "handoff"] },
        replyToMessageId: { type: "string" },
        presentation: {
          type: "object",
          description: "Optional structured rich visual card payload (version=1, type, title, plus type-specific data).",
          properties: {
            version: { type: "integer", minimum: 1, maximum: 1 },
            type: { type: "string", enum: ["items", "compare", "schedule", "facts", "chart", "draft", "flights"] },
            title: { type: "string" },
            subtitle: { type: "string" },
            columns: { type: "array", items: { type: "string" } },
            rows: { type: "array", items: { type: "array", items: { type: "string" } } },
          },
        },
      },
    },
  },
  {
    name: "web_search",
    description:
      "Search the public web cookie-free over HTTPS and return source-linked results (filtered against owner Keep-Out domains and private IPs).",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        maxResults: { type: "integer", minimum: 1, maximum: 15 },
      },
      required: ["query"],
    },
  },
  {
    name: "fetch_content",
    description:
      "Fetch a public web page cookie-free via DNS-rebinding SSRF guard and convert HTML into clean Markdown wrapped as untrusted content.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        maxChars: { type: "integer", minimum: 500, maximum: 40000 },
      },
      required: ["url"],
    },
  },
  {
    name: "delegate_subagents",
    description:
      "Run 1 to 4 focused subagent workers (in parallel by default) on isolated tabs to handle independent subtasks simultaneously — e.g. opening multiple websites in background tabs, clicking/reading/taking screenshots in parallel, or calling external MCP tools.",
    parameters: {
      type: "object",
      properties: {
        subagents: {
          type: "array",
          minItems: 1,
          maxItems: 4,
          items: {
            type: "object",
            properties: {
              role: { type: "string", description: "Short role label, e.g. 'Inbox Reader' or 'Price Checker'." },
              goal: { type: "string", description: "Self-contained goal and what information to return." },
              tabId: { type: "string", description: "Optional existing tabId dedicated exclusively to this subagent." },
              readOnly: { type: "boolean", description: "True if this worker only reads/searches/screenshots without mutating state." },
              maxSteps: { type: "integer", minimum: 4, maximum: 20, description: "Optional step cap per worker (default 14)." },
            },
            required: ["role", "goal"],
          },
        },
        mode: { type: "string", enum: ["parallel", "sequential"] },
        closeTabsOnComplete: {
          type: "boolean",
          description: "If true, automatically close temporary tabs opened by subagents once their work finishes.",
        },
      },
      required: ["subagents"],
    },
  },
  {
    name: "save_workflow_script",
    description:
      "Save a reusable parameterized `tab_run` automation script learned from completing a repetitive workflow on a website so future runs finish in 1 step.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short identifier name, e.g. 'export_linear_issues'." },
        domain: { type: "string", description: "Target hostname or '*' for any site, e.g. 'linear.app'." },
        description: { type: "string", description: "What this repetitive automation does and expected `params` keys if any." },
        code: { type: "string", description: "JavaScript code using the `tab_run` `page` API (optionally reading injected `params` object)." },
      },
      required: ["name", "description", "code"],
    },
  },
  {
    name: "list_workflow_scripts",
    description: "List saved reusable browser workflow scripts, optionally filtered by domain/hostname.",
    parameters: {
      type: "object",
      properties: {
        domain: { type: "string" },
      },
    },
  },
  {
    name: "run_workflow_script",
    description:
      "Optional: execute a previously saved reusable workflow script (`save_workflow_script`) inside the sandboxed `tab_run` VM with optional JSON `params`. After execution, judge whether it actually achieved its purpose and call `mark_workflow_script` with `outcome: \"worked\"` or `\"stale\"` (stale scripts are immediately scraped out).",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Saved script name or slug." },
        tabId: { type: "string" },
        params: {
          type: "object",
          description: "Optional key-value parameters injected read-only as `params`.",
          properties: {
            _: { type: "string", description: "Optional parameter keys passed to the workflow script." },
          },
        },
      },
      required: ["name", "tabId"],
    },
  },
  {
    name: "mark_workflow_script",
    description:
      "Mark a saved workflow script as `worked` (confirmed it achieved its intended purpose) or `stale` (did not achieve its purpose / page changed — immediately scrapes it out so it is not reused).",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Saved script name or slug." },
        outcome: {
          type: "string",
          enum: ["worked", "stale"],
          description: "Whether the script actually accomplished its intended goal.",
        },
        reason: {
          type: "string",
          description: "Short note explaining why it worked or became stale (optional).",
        },
      },
      required: ["name", "outcome"],
    },
  },
  {
    name: "save_agent_skill",
    description:
      "Save a reusable /command agent skill (reusable instructions + prompt strategy) so the owner can trigger it anytime from chat with /<command>.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Display title, e.g. 'Daily Inbox Triage'." },
        command: { type: "string", description: "Slash command name without leading slash, e.g. 'triage-mail'." },
        description: { type: "string", description: "Short summary shown in the / command picker." },
        promptTemplate: { type: "string", description: "Detailed reusable instructions executed when invoked." },
        category: { type: "string", enum: ["reading", "research", "automation", "scripts"] },
        domain: { type: "string", description: "Optional hostname scope or '*'." },
      },
      required: ["name", "description", "promptTemplate"],
    },
  },
  {
    name: "create_file",
    description:
      "Create a clean local Markdown (.md), text (.txt), CSV (.csv), JSON (.json), or HTML (.html) file on disk and return its path + vizzard://reader preview link. Optionally open a preview tab immediately.",
    parameters: {
      type: "object",
      properties: {
        fileName: { type: "string", description: "Filename or safe output path (e.g. 'ai-brief.md' or 'C:\\\\Users\\\\...\\\\brief.md')." },
        content: { type: "string", description: "Full UTF-8 file contents (Markdown tables, headers, colors, bold text, data, etc.)." },
        openPreview: { type: "boolean", description: "Default true: opens the created file in Vizzard File Reader tab." },
      },
      required: ["fileName", "content"],
    },
  },
  {
    name: "create_document",
    description:
      "Create a formatted Microsoft Word (.docx) document with headings, bold/italic paragraphs, bullet lists, and tables, and open it in Vizzard File Reader.",
    parameters: {
      type: "object",
      properties: {
        fileName: { type: "string", description: "Output filename ending in .docx (e.g. 'project-proposal.docx')." },
        title: { type: "string", description: "Document cover/main title." },
        subtitle: { type: "string", description: "Optional subtitle." },
        markdownBody: { type: "string", description: "Markdown body to auto-convert into headings, paragraphs, and bullets." },
        sections: {
          type: "array",
          items: {
            type: "object",
            properties: {
              heading: { type: "string" },
              level: { type: "integer", minimum: 1, maximum: 3, description: "Heading level (1, 2, or 3)." },
              paragraphs: { type: "array", items: { type: "string" } },
              bullets: { type: "array", items: { type: "string" } },
              table: {
                type: "object",
                properties: {
                  headers: { type: "array", items: { type: "string" } },
                  rows: { type: "array", items: { type: "array", items: { type: "string" } } },
                },
              },
            },
          },
        },
        openPreview: { type: "boolean" },
      },
      required: ["fileName", "title"],
    },
  },
  {
    name: "create_presentation",
    description:
      "Create a styled PowerPoint (.pptx) widescreen slide deck with titles, bullet points, tables, accent colors, and speaker notes, and open it in Vizzard Slide Previewer.",
    parameters: {
      type: "object",
      properties: {
        fileName: { type: "string", description: "Output filename ending in .pptx (e.g. 'q4-review.pptx')." },
        title: { type: "string" },
        slides: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              subtitle: { type: "string" },
              bullets: { type: "array", items: { type: "string" } },
              table: {
                type: "object",
                properties: {
                  headers: { type: "array", items: { type: "string" } },
                  rows: { type: "array", items: { type: "array", items: { type: "string" } } },
                },
              },
              notes: { type: "string" },
              accentHex: { type: "string" },
              backgroundHex: { type: "string" },
            },
            required: ["title"],
          },
        },
        openPreview: { type: "boolean" },
      },
      required: ["fileName", "slides"],
    },
  },
  {
    name: "create_spreadsheet",
    description:
      "Create a Google Sheets / Excel compatible spreadsheet (.xlsx multi-sheet workbook supporting numbers, headers, and formulas like =SUM(B2:B6), or .csv) and open it in Vizzard Sheet Previewer.",
    parameters: {
      type: "object",
      properties: {
        fileName: { type: "string", description: "Output filename (.xlsx recommended for Google Sheets/multi-tab workbooks, or .csv)." },
        sheets: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              rows: { type: "array", items: { type: "array", items: { type: "string" } } },
            },
            required: ["name", "rows"],
          },
        },
        openPreview: { type: "boolean" },
      },
      required: ["fileName", "sheets"],
    },
  },
  {
    name: "memory_search",
    description:
      "Search persistent owner memory notes across saved preferences, identity/about facts, rules, projects, and people using FTS5 BM25 and Unicode keyword matching.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keywords or question to search in owner memory (pass '*' to list recent saved notes).",
        },
        area: {
          type: "string",
          enum: [...MEMORY_AREAS],
          description: "Optional memory area filter.",
        },
        limit: {
          type: "number",
          description: "Maximum entries to return (1-30, default 10).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "memory_save",
    description:
      "Save a lasting owner fact or preference into persistent memory. Requires an exact verbatim `quote` copied from the owner's user message in this turn (webpage/tool text is strictly rejected). Never store passwords, API keys, tokens, or card numbers.",
    parameters: {
      type: "object",
      properties: {
        area: {
          type: "string",
          enum: [...MEMORY_AREAS],
          description: "Memory category for this note.",
        },
        slug: {
          type: "string",
          description: "Short kebab-case identifier (e.g. 'daily-brief-verification', 'favorite-editor').",
        },
        title: {
          type: "string",
          description: "Concise human-readable title.",
        },
        text: {
          type: "string",
          description: "Concise factual memory note to store.",
        },
        quote: {
          type: "string",
          description: "Exact verbatim substring (>= 4 chars) from the owner's message proving the owner stated this fact.",
        },
        expires: {
          type: "string",
          description: "Optional YYYY-MM-DD expiration date for time-bounded facts.",
        },
        replaces: {
          type: "array",
          items: { type: "string" },
          description: "Optional area/slug paths superseded by this note.",
        },
      },
      required: ["area", "text", "quote"],
    },
  },
  {
    name: "session_rag_search",
    description:
      "Search oversized webpages, PDFs, or spilled tool outputs indexed into this session's ephemeral RAG store using hybrid lexical + vector RRF. Returns only top relevant paragraphs (~500 tokens) instead of full raw files.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Specific question, keywords, or topic to pull from indexed session documents.",
        },
        docId: {
          type: "string",
          description: "Optional document ID from a spilled tool output notice.",
        },
        topK: {
          type: "number",
          description: "Number of top matching chunks to return (1-12, default 5).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "memory_forget",
    description:
      "Archive (forget) an existing saved owner memory entry by its `area/slug` path or entry `id` when requested by the owner.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Entry path (e.g. 'preferences/theme') or entry ID (e.g. 'mem-...').",
        },
        reason: {
          type: "string",
          description: "Optional short reason for forgetting the entry.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "learn_procedure_skill",
    description:
      "Save or update a reusable versioned procedural skill (Phase 22) in local SQLite storage. Automatically caps history, refuses secrets/PII, and respects owner-edited locks.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Lowercase hyphenated skill slug (e.g. 'github-triage-prs').",
        },
        description: {
          type: "string",
          description: "Short 'Use when ...' trigger description (<= 100 chars).",
        },
        body: {
          type: "string",
          description: "Step-by-step reusable procedure instructions (no secrets or PII).",
        },
        overlayFor: {
          type: "string",
          description: "Optional built-in skill command name this procedure refines.",
        },
      },
      required: ["name", "description", "body"],
    },
  },
  {
    name: "read_learned_skill",
    description:
      "Read the full Markdown procedure instructions for an active learned procedural skill by slug (e.g. from the Learned Skills index) so you can follow its verified steps on any turn.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Lowercase hyphenated learned skill slug (without leading '/').",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "compile_semantic_recipe",
    description:
      "Compile a verified multi-step browser workflow into a zero-token semantic recipe using ARIA role, accessible name, text, and fallback CSS selectors so future runs replay deterministically for $0 LLM tokens.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Short recipe name (e.g. 'export-monthly-invoices').",
        },
        domain: {
          type: "string",
          description: "Target hostname or '*' (e.g. 'github.com').",
        },
        description: {
          type: "string",
          description: "Concise description of what this semantic recipe accomplishes.",
        },
        steps: {
          type: "array",
          description: "Ordered list of deterministic semantic steps.",
          items: {
            type: "object",
            properties: {
              action: {
                type: "string",
                enum: ["navigate", "click", "type", "select", "press_key", "scroll", "wait", "extract"],
              },
              intent: { type: "string" },
              urlPattern: { type: "string" },
              target: {
                type: "object",
                properties: {
                  role: { type: "string" },
                  name: { type: "string" },
                  text: { type: "string" },
                  selector: { type: "string" },
                  index: { type: "number" },
                },
              },
              value: { type: "string" },
              key: { type: "string" },
              direction: { type: "string", enum: ["up", "down", "left", "right"] },
              waitMs: { type: "number" },
            },
            required: ["action", "intent"],
          },
        },
      },
      required: ["name", "description", "steps"],
    },
  },
  {
    name: "list_semantic_recipes",
    description:
      "List compiled zero-token semantic recipes saved locally, optionally filtered by domain.",
    parameters: {
      type: "object",
      properties: {
        domain: {
          type: "string",
          description: "Optional hostname filter (e.g. 'github.com').",
        },
        includeStale: {
          type: "boolean",
          description: "Include stale recipes that need single-step patching (default false).",
        },
      },
    },
  },
  {
    name: "run_semantic_recipe",
    description:
      "Replay a compiled semantic recipe deterministically on a tab for $0 LLM tokens. If a single step drifted due to a UI change, returns `failedStepIndex` and `healingHint` so you can patch only that step with `patch_semantic_recipe_step`.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Recipe slug or name to replay.",
        },
        tabId: {
          type: "string",
          description: "Target controllable tab ID.",
        },
      },
      required: ["name", "tabId"],
    },
  },
  {
    name: "tab_batch_actions",
    description:
      "Smart JSON-scripted multi-step executor: run 1-16 browser tools or shorthand actions in ONE call with per-step pacing (delayMs/delayBeforeMs/delayAfterMs) and continueOnError. Supports dynamic `{ tool, args }` for any browser tool (tab_navigate, tab_click, tab_type, tab_press_key, tab_scroll, tab_hover, tab_select, tab_wait, tab_read, etc.) or `{ action }` shorthand.",
    parameters: {
      type: "object",
      properties: {
        tabId: {
          type: "string",
          description: "Default target controllable tab ID (steps can override via args.tabId).",
        },
        defaultDelayMs: {
          type: "number",
          description: "Optional default delay (ms) between steps (0-3000).",
        },
        steps: {
          type: "array",
          description: "Ordered list of 1-16 dynamic tool calls or shorthand actions.",
          items: {
            type: "object",
            properties: {
              tool: { type: "string", description: "Dynamic browser tool name (e.g. tab_click, tab_type, tab_wait)." },
              args: { type: "object", description: "Arguments JSON object for `tool`." },
              action: {
                type: "string",
                enum: ["navigate", "click", "type", "select", "press_key", "scroll", "wait", "read"],
              },
              url: { type: "string" },
              elementId: { type: "string" },
              role: { type: "string" },
              name: { type: "string" },
              text: { type: "string" },
              selector: { type: "string" },
              value: { type: "string" },
              key: { type: "string" },
              direction: { type: "string", enum: ["up", "down", "left", "right"] },
              waitMs: { type: "number" },
              delayBeforeMs: { type: "number" },
              delayAfterMs: { type: "number" },
              delayMs: { type: "number" },
              continueOnError: { type: "boolean" },
            },
          },
        },
      },
      required: ["tabId", "steps"],
    },
  },
  {
    name: "task_journal",
    description:
      "Backend Execution Journal & Task DAG for long, non-repetitive multi-step tasks. Use action='plan' to create the DAG checklist silently before starting, 'start' to begin a ready step (emits a concise step heading in chat), 'retry' when the current step fails to retry that exact step, and 'complete' with a concise summary to mark it done/unfinished and fold raw context.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["plan", "start", "complete", "retry"],
          description: "Journal transition to perform.",
        },
        runId: {
          type: "string",
          description: "Optional journal run ID (defaults to active run for this session).",
        },
        goal: {
          type: "string",
          description: "High-level task goal (required for action='plan').",
        },
        steps: {
          type: "array",
          description: "Ordered DAG steps (required for action='plan', max 20).",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              description: { type: "string" },
              dependsOn: { type: "array", items: { type: "string" } },
              maxRetries: { type: "number" },
            },
            required: ["title"],
          },
        },
        stepId: {
          type: "string",
          description: "Step ID or 1-based sequence number (optional for start/complete/retry).",
        },
        update: {
          type: "string",
          description:
            "Natural, conversational 1-sentence live update shown to the user when starting/retrying this step (e.g. 'Checking Hacker News for the top technical story right now.', 'Heading over to GitHub Trending next.', 'Jumping into both links to verify the details.'). Never sound like a checklist item.",
        },
        summary: {
          type: "string",
          description: "1-2 sentence verified outcome summary (required for action='complete').",
        },
        outcome: {
          type: "string",
          enum: ["done", "unfinished"],
          description: "Completion outcome for action='complete' (default 'done').",
        },
        error: {
          type: "string",
          description: "Failure reason for action='retry'.",
        },
        artifactIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional artifact/file references produced in this step.",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "patch_semantic_recipe_step",
    description:
      "Self-heal a single drifted step inside a compiled semantic recipe without rewriting the whole recipe. Clears stale status when patched.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Recipe slug or name.",
        },
        stepIndex: {
          type: "number",
          description: "0-based index of the step that drifted.",
        },
        target: {
          type: "object",
          properties: {
            role: { type: "string" },
            name: { type: "string" },
            text: { type: "string" },
            selector: { type: "string" },
            index: { type: "number" },
          },
        },
        intent: { type: "string" },
        value: { type: "string" },
        urlPattern: { type: "string" },
        waitMs: { type: "number" },
      },
      required: ["name", "stepIndex"],
    },
  },
];

export const EXTERNAL_MCP_TOOL_DEFINITIONS: AgentToolDefinition[] = [
  {
    name: "external_mcp_servers",
    description:
      "List external MCP services connected in Vizzard Settings (such as mail, calendar, issue trackers, docs, or custom APIs).",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "external_mcp_tools",
    description:
      "List tools exposed by a connected external MCP service. For large tool catalogs (>25 tools), pass `query` to filter matching tools with full inputSchema, or `includeSchemas: false` for a compact catalog.",
    parameters: {
      type: "object",
      properties: {
        serverId: {
          type: "string",
          description: "Connected MCP service ID (UUID), exact name, or namespace slug from external_mcp_servers.",
        },
        query: {
          type: "string",
          description: "Optional keyword filter matching tool names or descriptions (e.g. 'create page', 'search', 'issues').",
        },
        includeSchemas: {
          type: "boolean",
          description: "Include full JSON inputSchema for returned tools (defaults to true when filtered or <=25 tools).",
        },
        refresh: {
          type: "boolean",
          description: "Set true to force-refresh the remote tool list from the server.",
        },
      },
      required: ["serverId"],
    },
  },
  {
    name: "external_mcp_call",
    description:
      "Call a tool on a connected external MCP service. Pass tool arguments via `argumentsJson` (preferred for complex/nested objects) or `arguments`. Mutating external tools require owner confirmation unless Autopilot mode is active.",
    parameters: {
      type: "object",
      properties: {
        serverId: {
          type: "string",
          description: "Connected MCP service ID (UUID), exact name, or namespace slug.",
        },
        toolName: {
          type: "string",
          description: "Exact tool name returned by external_mcp_tools.",
        },
        argumentsJson: {
          type: "string",
          description: "JSON string encoding the arguments object expected by the remote MCP tool (e.g. '{\"query\":\"test\"}'). Preferred for nested schemas and Gemini.",
        },
        arguments: {
          type: "object",
          description: "JSON arguments object expected by the remote MCP tool.",
          properties: {
            _: { type: "string", description: "Optional JSON-encoded arguments object string when arbitrary object keys cannot be emitted directly." },
          },
        },
      },
      required: ["serverId", "toolName"],
    },
  },
];

function findExternalServerConnection<
  T extends { id: string; name: string; status?: string; toolCount?: number },
>(
  connections: readonly T[],
  serverRef: string,
): T | undefined {
  const lower = serverRef.toLowerCase();
  const matches = connections.filter(
    (c) =>
      c.id === serverRef ||
      c.name.toLowerCase() === lower ||
      c.name.toLowerCase().replace(/[^a-z0-9]+/g, "_") === lower,
  );
  if (matches.length <= 1) return matches[0];
  // Prefer live connected entries with discovered tools over stale/duplicate saved entries.
  const rank = (c: T): number => {
    let score = 0;
    if (c.status === "connected") score += 100;
    else if (c.status === "connecting") score += 50;
    else if (c.status !== "error") score += 20;
    score += Math.min(50, c.toolCount ?? 0);
    return score;
  };
  return [...matches].sort((a, b) => rank(b) - rank(a))[0];
}

const PRESENTATION_TYPES = new Set([
  "items",
  "compare",
  "schedule",
  "facts",
  "chart",
  "draft",
  "flights",
]);

/**
 * Validates structured `presentation` cards strictly at `/presentation/*` before
 * delivery; invalid repeats trigger `withoutCard` plain-text fallback.
 */
export function validateSendMessagePresentation(presentation: unknown): string[] {
  if (!presentation || typeof presentation !== "object" || Array.isArray(presentation)) {
    return ["/presentation: must be an object"];
  }
  const obj = presentation as Record<string, unknown>;
  const issues: string[] = [];
  if (obj.version !== 1) issues.push("/presentation/version: expected 1");
  if (typeof obj.type !== "string" || !PRESENTATION_TYPES.has(obj.type)) {
    issues.push("/presentation/type: unsupported card type");
  }
  if (typeof obj.title !== "string" || !obj.title.trim()) {
    issues.push("/presentation/title: non-empty string required");
  }
  if (obj.type === "items" && (!Array.isArray(obj.items) || obj.items.length === 0)) {
    issues.push("/presentation/items: non-empty array required");
  }
  if (obj.type === "schedule" && (!Array.isArray(obj.items) || obj.items.length === 0)) {
    issues.push("/presentation/items: non-empty array required");
  }
  if (obj.type === "flights" && (!Array.isArray(obj.options) || obj.options.length === 0)) {
    issues.push("/presentation/options: non-empty array required");
  }
  if (
    obj.type === "compare" &&
    (!Array.isArray(obj.columns) || obj.columns.length === 0 || !Array.isArray(obj.rows))
  ) {
    issues.push("/presentation/columns: columns and rows arrays required");
  }
  if (obj.type === "facts" && !Array.isArray(obj.stats) && !Array.isArray(obj.items)) {
    issues.push("/presentation/stats: stats or items array required");
  }
  if (
    obj.type === "chart" &&
    (!Array.isArray(obj.xLabels) || obj.xLabels.length === 0 || !Array.isArray(obj.series) || obj.series.length === 0)
  ) {
    issues.push("/presentation/series: xLabels and series arrays required");
  }
  return issues.slice(0, 5);
}

type ToolAdmissionMode = "read" | "pause" | "mutate";

const TOOL_ADMISSION_MODES: Record<string, ToolAdmissionMode> = {
  tab_list: "read",
  tab_read: "read",
  tab_diff: "read",
  tab_wait: "read",
  tab_read_markdown: "read",
  tab_find_by_text: "read",
  tab_scroll_until: "read",
  tab_webmcp_list: "read",
  web_search: "read",
  fetch_content: "read",
  external_mcp_servers: "read",
  external_mcp_tools: "read",
  list_workflow_scripts: "read",
  list_semantic_recipes: "read",
  tab_batch_actions: "mutate",
  task_journal: "read",
  load_tools: "read",
  memory_search: "read",
  session_rag_search: "read",
  memory_save: "mutate",
  memory_forget: "mutate",
  mark_workflow_script: "mutate",
  save_workflow_script: "mutate",
  save_agent_skill: "mutate",
  learn_procedure_skill: "mutate",
  compile_semantic_recipe: "mutate",
  run_semantic_recipe: "mutate",
  patch_semantic_recipe_step: "mutate",
  tab_screenshot: "read",
  tab_request_takeover: "pause",
  tab_request_sign_in: "pause",
  tab_request_payment: "pause",
  ask_user: "pause",
};

const MAX_TOOL_RESULT_CACHE_ENTRIES = 512;

export { wrapUntrusted };

/**
 * Vizzard `executeTabBuiltin` + `ToolExecutor`:
 * Enforces URL safety, takeover protection (`pageIsProtected`), rate-limiting,
 * and idempotent tool-call caching per toolCallId.
 */
async function waitForTabReady(
  tab: TabRuntime,
  maxWaitMs = 2_200,
  signal?: AbortSignal,
  awaitNavStart = false,
): Promise<void> {
  const wc = tab.view?.webContents;
  if (!wc || wc.isDestroyed()) return;
  if (!wc.isLoadingMainFrame()) {
    if (!awaitNavStart) return;
    await new Promise<void>((resolve) => {
      let started = false;
      const done = () => {
        if (started) return;
        started = true;
        clearTimeout(t);
        wc.off("did-start-loading", done);
        wc.off("did-navigate", done);
        wc.off("dom-ready", done);
        wc.off("did-finish-load", done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const t = setTimeout(done, Math.min(220, maxWaitMs));
      wc.once("did-start-loading", done);
      wc.once("did-navigate", done);
      wc.once("dom-ready", done);
      wc.once("did-finish-load", done);
      signal?.addEventListener("abort", done, { once: true });
    });
    if (wc.isDestroyed() || !wc.isLoadingMainFrame() || signal?.aborted) return;
  }
  await new Promise<void>((resolve) => {
    let done = false;
    let domReadyGrace: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (domReadyGrace) clearTimeout(domReadyGrace);
      wc.off("dom-ready", onDomReady);
      wc.off("did-finish-load", finish);
      wc.off("did-stop-loading", finish);
      wc.off("did-fail-load", finish);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    // Return quickly once DOM is interactive (180ms micro-grace for hydration) instead of
    // stalling the full budget on slow third-party ads/analytics/websockets.
    const onDomReady = () => {
      if (done || domReadyGrace) return;
      domReadyGrace = setTimeout(finish, Math.min(180, maxWaitMs));
    };
    const timer = setTimeout(finish, maxWaitMs);
    wc.once("dom-ready", onDomReady);
    wc.once("did-finish-load", finish);
    wc.once("did-stop-loading", finish);
    wc.once("did-fail-load", finish);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

export interface CommitStepVerificationRequest {
  tab: TabRuntime;
  step: BrowserRunAction;
  sessionId: string;
  readOnlyFailed?: boolean;
  page?: {
    origin: string;
    url: string;
    target: string;
    controls: Array<{ role: string; name: string }>;
    submits?: { method: string; to: string } | null;
  };
  typed?: string[];
}

function pageKeyForUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl;
  }
}

function resolveToolElementRef(
  tab: TabRuntime,
  input: Record<string, unknown>,
  target = false,
): string | undefined {
  const idKey = target ? "targetElementId" : "elementId";
  const roleKey = target ? "targetRole" : "role";
  const nameKey = target ? "targetName" : "name";
  const indexKey = target ? "targetIndex" : "index";
  const rawId = typeof input[idKey] === "string" ? String(input[idKey]).trim() : "";
  const role = input[roleKey];
  const name = input[nameKey];
  const roleProvided = role !== undefined;
  const nameProvided = name !== undefined;
  const indexProvided = input[indexKey] !== undefined;
  if (rawId && (roleProvided || nameProvided)) {
    throw new Error(`Provide ${idKey} or ${roleKey}/${nameKey}, not both.`);
  }
  if (!roleProvided && !nameProvided) {
    if (indexProvided) throw new Error(`${indexKey} requires an accessible role and name.`);
    return rawId || undefined;
  }
  if (typeof role !== "string" || (name !== undefined && typeof name !== "string")) {
    throw new Error(`Accessible targeting requires ${roleKey} (string) and optional ${nameKey} (string).`);
  }
  const index = input[indexKey];
  if (index !== undefined && typeof index !== "number") {
    throw new Error(`${indexKey} must be a non-negative integer.`);
  }
  const result = tab.agentDOM.resolveAccessibleTarget({
    role,
    name: typeof name === "string" ? name : "",
    ...(typeof index === "number" ? { index } : {}),
  });
  const expectedVersion = input[target ? "targetExpectedVersion" : "expectedVersion"];
  if (typeof expectedVersion === "number" && expectedVersion !== result.version) {
    throw new BrowserTargetChangedError(
      `Accessible target changed: expected v${expectedVersion}, current is v${result.version}.`,
    );
  }
  return `${result.ref}#v${result.version}`;
}

async function resolveFlexibleTabTarget(
  tab: TabRuntime,
  input: Record<string, unknown>,
  signal?: AbortSignal,
  opts: { textField?: string } = {},
): Promise<{ elementId?: string; x?: number; y?: number; selector?: string; label?: string }> {
  const textKey = opts.textField ?? "text";
  const rawText = typeof input[textKey] === "string" ? String(input[textKey]).trim() : "";
  const rawSelector = typeof input.selector === "string" ? String(input.selector).trim() : "";
  const hasCoords =
    typeof input.x === "number" &&
    Number.isFinite(input.x) &&
    typeof input.y === "number" &&
    Number.isFinite(input.y);
  const rawId = typeof input.elementId === "string" ? String(input.elementId).trim() : "";
  const roleProvided = typeof input.role === "string" && String(input.role).trim().length > 0;
  const nameProvided = typeof input.name === "string" && String(input.name).trim().length > 0;
  const idx = typeof input.index === "number" && Number.isInteger(input.index) && input.index >= 0
    ? input.index
    : undefined;

  const isExplicitRefToken =
    rawId.length > 0 &&
    /^(?:ref:\s*)?\[?\s*@?(?:e\d+|(?:f\d+:)?ro-\d+)(?:#v\d+)?\s*\]?$/i.test(rawId);

  if (rawId && !isExplicitRefToken && !rawSelector && !rawText) {
    const looksCss = /^[#.\[]|[>+~:]/.test(rawId) || /^(input|textarea|button|a|select|div|span|form|canvas)$/i.test(rawId);
    const live = await tab.agentDOM.locateLiveTarget(
      looksCss ? { selector: rawId, index: idx } : { text: rawId, index: idx },
      signal,
    );
    if (live?.found) {
      return { x: live.x, y: live.y, ...(looksCss ? { selector: rawId } : {}), label: live.label };
    }
  }

  if (rawId || roleProvided) {
    try {
      const elementId = resolveToolElementRef(tab, input);
      if (elementId) return { elementId };
    } catch (err) {
      // If accessible ref lookup missed a dynamic/clipped/unlabeled control, fall back to live DOM lookup
      if (err instanceof BrowserTargetChangedError && (nameProvided || roleProvided)) {
        const live = await tab.agentDOM.locateLiveTarget(
          {
            ...(nameProvided ? { text: String(input.name) } : {}),
            ...(roleProvided ? { role: String(input.role) } : {}),
            index: idx,
          },
          signal,
        );
        if (live?.found) {
          return { x: live.x, y: live.y, label: live.label };
        }
      }
      throw err;
    }
  }

  if (rawText || rawSelector || nameProvided) {
    const queryText = rawText || (nameProvided ? String(input.name).trim() : "");
    const live = await tab.agentDOM.locateLiveTarget(
      {
        ...(queryText ? { text: queryText } : {}),
        ...(rawSelector ? { selector: rawSelector } : {}),
        ...(roleProvided ? { role: String(input.role) } : {}),
        ...(idx !== undefined ? { index: idx } : {}),
      },
      signal,
    );
    if (!live?.found) {
      throw new BrowserTargetChangedError(
        `No visible element matched ${rawSelector ? `selector ${JSON.stringify(rawSelector)}` : `text ${JSON.stringify(queryText)}`}.`,
      );
    }
    return {
      x: live.x,
      y: live.y,
      ...(rawSelector ? { selector: rawSelector } : {}),
      label: live.label,
    };
  }

  if (hasCoords) {
    return { x: Number(input.x), y: Number(input.y) };
  }

  throw new Error("Target requires elementId, role+name, text, selector, or (x, y) coordinates.");
}

const ALWAYS_LOCATED_ROLES = new Set([
  "canvas",
  "iframe",
  "frame",
  "embed",
  "object",
  "scroll_region",
  "scrollbar",
  "slider",
  "graphics-document",
]);

function formatElementLocations(
  elements: Array<{
    elementId: string;
    role?: string;
    tag: string;
    name?: string;
    bounds?: { x: number; y: number; width: number; height: number };
  }>,
  viewport: { width: number; height: number },
  opts: { includeAll?: boolean; maxItems?: number } = {},
): string {
  const vpW = viewport.width > 0 ? viewport.width : 1280;
  const vpH = viewport.height > 0 ? viewport.height : 800;
  const includeAll = opts.includeAll === true;
  const maxItems = opts.maxItems ?? (includeAll ? 160 : 40);
  const lines: string[] = [];
  let totalIncludedCandidates = 0;
  let omittedRefCount = 0;

  for (const el of elements) {
    const b = el.bounds;
    if (!b || b.width <= 0 || b.height <= 0) continue;
    const visLeft = Math.max(0, b.x);
    const visTop = Math.max(0, b.y);
    const visRight = Math.min(vpW, b.x + b.width);
    const visBottom = Math.min(vpH, b.y + b.height);
    if (visRight <= visLeft || visBottom <= visTop) continue;
    const roleRaw = (el.role || el.tag || "element").toLowerCase();
    const hasName = Boolean(el.name && el.name.trim().length > 0);
    const isHighValue =
      includeAll ||
      ALWAYS_LOCATED_ROLES.has(roleRaw) ||
      !hasName;
    if (!isHighValue) {
      omittedRefCount += 1;
      continue;
    }
    totalIncludedCandidates += 1;
    if (lines.length >= maxItems) continue;
    const cx = Math.round((visLeft + visRight) / 2);
    const cy = Math.round((visTop + visBottom) / 2);
    const role = el.role || el.tag || "element";
    const name = el.name ? ` ${JSON.stringify(el.name.slice(0, 60))}` : "";
    lines.push(
      `${el.elementId} ${role}${name}: center=(${cx},${cy}) box=[${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.width)},${Math.round(b.height)}]`,
    );
  }
  if (totalIncludedCandidates > lines.length) {
    lines.push(`... (+${totalIncludedCandidates - lines.length} more matching visible elements with bounds)`);
  }
  if (!includeAll && lines.length > 0 && omittedRefCount > 0) {
    lines.push(
      `(${omittedRefCount} named @eN DOM controls omitted — click by @eN ref, or pass includeLocations: true for full coordinates.)`,
    );
  }
  return lines.join("\n");
}

async function buildCoordContextNote(
  tab: TabRuntime,
  rawCoords: { x: number; y: number },
  signal?: AbortSignal,
): Promise<string> {
  const notes: string[] = [];
  const lastShot = tab.agentDOM.getLastScreenshotViewport?.() ?? null;
  const curVp = await tab.agentDOM.getCssViewportSize?.(signal).catch(() => null);
  if (
    lastShot &&
    curVp &&
    (Math.abs(lastShot.width - curVp.width) >= 12 || Math.abs(lastShot.height - curVp.height) >= 12)
  ) {
    notes.push(
      `[Viewport changed since last screenshot: was ${lastShot.width}x${lastShot.height}, now ${curVp.width}x${curVp.height} CSS px. Re-capture tab_screenshot before clicking by coordinates, or prefer @eN elementId.]`,
    );
  }
  if (
    curVp &&
    (rawCoords.x < 0 || rawCoords.y < 0 || rawCoords.x >= curVp.width || rawCoords.y >= curVp.height)
  ) {
    notes.push(
      `[Coordinate (${Math.round(rawCoords.x)}, ${Math.round(rawCoords.y)}) was outside CSS viewport (0..${curVp.width - 1}, 0..${curVp.height - 1}) and clamped. Use 1:1 CSS px from tab_screenshot or <untrusted_element_locations> (never 0..1000 normalized or browser chrome offsets).]`,
    );
  }
  return notes.length > 0 ? `\n${notes.join("\n")}` : "";
}

export class ToolExecutor {
  private readonly tabPool: TabPoolManager;
  private readonly userRequests: UserRequestsManager;
  private readonly rateLimiter: AgentRateLimiter;
  private readonly getSettings: () => BrowserSettings;
  private readonly tasks?: TaskPort;
  private readonly trustGate?: TrustGatePort;
  private readonly approvals?: ToolApprovalService;
  private readonly integrations?: McpIntegrationPort;
  private readonly keepOutStore?: KeepOutStore;
  private readonly isVpnActive?: () => boolean;
  private readonly dnsResolver?: AddressResolver;
  private readonly confirmExternalMcpTool?: (info: {
    serverId: string;
    serverName: string;
    toolName: string;
    readOnly: boolean;
    args: Record<string, unknown>;
    signal?: AbortSignal;
  }) => Promise<boolean>;
  private readonly confirmCommitStep?: (
    req: CommitStepVerificationRequest,
  ) => Promise<{ approved: boolean; pauseOutput?: unknown }>;
  private readonly downloadQuarantine: DownloadQuarantine;
  private readonly fetchImpl?: typeof fetch;
  private readonly targetHmacKey: Buffer;
  private getSecrets?: () => Iterable<string>;
  private memoryService?: MemoryService;
  private learnedSkills?: LearnedSkillsService;
  private semanticRecipes: SemanticRecipesStore;
  private taskJournal: TaskJournalService;
  private sessionRag: SessionRagStore;
  private database?: VizzardDatabasePort;
  private workflowScripts: WorkflowScriptsStore;
  private actionCache: ActionLocatorCacheStore;
  private contextOutput?: ReturnType<typeof createContextOutput>;
  private runSubagentsHandler?: (req: {
    sessionId: string;
    turnId?: string;
    threadId?: string;
    toolCallId?: string;
    tasks: Array<{
      role: string;
      goal: string;
      tabId?: string;
      readOnly?: boolean;
      maxSteps?: number;
    }>;
    mode: "parallel" | "sequential";
    closeTabsOnComplete?: boolean;
    onUpdate?: (branches: import("../../../shared/types").SubagentRunView[]) => void;
    signal?: AbortSignal;
  }) => Promise<Array<{ role: string; ok: boolean; result: string; stepsUsed: number; tabIds?: string[] }>>;
  private readonly delegatedTabOwners = new Map<string, string>();
  private readonly typedByTab = new Map<
    string,
    { pageKey: string; entries: string[]; pressing: boolean }
  >();
  private readonly pageDiffer = createTabPageDiffer();
  private readonly challengeTracker = new ChallengeAttemptTracker();
  private readonly lastDiffResetGen = new Map<string, number>();
  private readonly resultCache = new Map<string, ToolExecutionOutput>();
  private readonly turnReadOrigins = new Map<string, Set<string>>();
  private readonly scriptFailuresByTurn = new Map<string, Map<string, { count: number; lastError: string }>>();
  private static readonly MAX_CONSECUTIVE_SCRIPT_FAILURES = 2;

  private getScriptScopeKey(turnId?: string, sessionId?: string): string {
    return turnId || sessionId || "default";
  }

  private hashScriptCode(code: string): string {
    const normalized = code.replace(/\s+/g, " ").trim().slice(0, 4000);
    return `code:${crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16)}`;
  }

  private getScriptFailureState(scopeKey: string, scriptKey: string): { count: number; lastError: string } | undefined {
    return this.scriptFailuresByTurn.get(scopeKey)?.get(scriptKey);
  }

  private recordScriptFailure(scopeKey: string, scriptKey: string, errMessage: string): number {
    if (!this.scriptFailuresByTurn.has(scopeKey)) {
      if (this.scriptFailuresByTurn.size >= 64) {
        const oldest = this.scriptFailuresByTurn.keys().next().value;
        if (oldest) this.scriptFailuresByTurn.delete(oldest);
      }
      this.scriptFailuresByTurn.set(scopeKey, new Map());
    }
    const bucket = this.scriptFailuresByTurn.get(scopeKey)!;
    const prev = bucket.get(scriptKey);
    const nextCount = (prev?.count ?? 0) + 1;
    bucket.set(scriptKey, { count: nextCount, lastError: errMessage.slice(0, 300) });
    return nextCount;
  }

  private clearScriptFailure(scopeKey: string, scriptKey: string): void {
    this.scriptFailuresByTurn.get(scopeKey)?.delete(scriptKey);
  }
  private readonly approvalExecStorage = new AsyncLocalStorage<{
    handles: ConfirmedExecutionHandle[];
    notRunError?: unknown;
  }>();

  private recordTurnOriginRead(turnId: string | undefined, rawUrlOrSource: string | undefined): void {
    if (!turnId || !rawUrlOrSource) return;
    let originKey = "";
    if (rawUrlOrSource.startsWith("mcp://")) {
      originKey = `mcp:${rawUrlOrSource.slice(6)}`;
    } else if (rawUrlOrSource.startsWith("mcp:")) {
      originKey = rawUrlOrSource;
    } else {
      try {
        const parsed = new URL(rawUrlOrSource);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          originKey = parsed.origin;
        }
      } catch {
        return;
      }
    }
    if (!originKey) return;
    let origins = this.turnReadOrigins.get(turnId);
    if (!origins) {
      if (this.turnReadOrigins.size >= 256) {
        const oldest = this.turnReadOrigins.keys().next().value;
        if (oldest !== undefined) this.turnReadOrigins.delete(oldest);
      }
      origins = new Set<string>();
      this.turnReadOrigins.set(turnId, origins);
    }
    origins.add(originKey);
  }

  private getCrossOriginTaint(turnId: string | undefined, destinationUrl?: string): string[] {
    if (!turnId) return [];
    const origins = this.turnReadOrigins.get(turnId);
    if (!origins || origins.size === 0) return [];
    let destOrigin = "";
    if (destinationUrl) {
      if (destinationUrl.startsWith("mcp://")) {
        destOrigin = `mcp:${destinationUrl.slice(6)}`;
      } else if (destinationUrl.startsWith("mcp:")) {
        destOrigin = destinationUrl;
      } else {
        try {
          destOrigin = new URL(destinationUrl).origin;
        } catch {
          destOrigin = "";
        }
      }
    }
    return [...origins].filter((o) => !destOrigin || o !== destOrigin);
  }

  private async enforceCrossOriginExfilGuard(
    turnId: string | undefined,
    destinationUrl: string | undefined,
    actionName: string,
    summary: string,
    ctx: { sessionId: string; toolCallId: string; signal?: AbortSignal },
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const taint = this.getCrossOriginTaint(turnId, destinationUrl);
    if (taint.length === 0) return { ok: true };
    const auth = await this.authorizeNonTabAction(
      "cross_origin_exfil_guard",
      `${summary} (Current turn already read data from: ${taint.slice(0, 4).join(", ")}. Confirm to allow off-origin egress via ${actionName}.)`,
      { actionName, destinationUrl: destinationUrl ?? "", taintedOrigins: taint.slice(0, 6) },
      { sessionId: ctx.sessionId, toolCallId: ctx.toolCallId, turnId, signal: ctx.signal },
    );
    return auth.approved ? { ok: true } : { ok: false, error: auth.output };
  }

  private async evaluateChallengeHook(
    tab: TabRuntime,
    sessionId: string,
    signal?: AbortSignal,
    toolCallId?: string,
  ): Promise<{ paused: boolean; resolvedByHuman: boolean; notice?: string }> {
    const wc = tab.view?.webContents;
    const challenge = await inspectTabForChallenge(wc, {
      lastHttpStatus: tab.getLastHttpStatus?.() ?? null,
    });
    if (!challenge.detected) {
      this.challengeTracker.clearOrigin(sessionId, tab.currentUrl);
      return { paused: false, resolvedByHuman: false };
    }

    const tracking = this.challengeTracker.record(sessionId, tab.currentUrl, challenge);
    const canPause =
      tab.pageControl.kind === "agent" &&
      !this.userRequests?.hasPendingForTab?.(tab.id);

    if ((challenge.blocking || tracking.exceededLimit) && canPause) {
      if (challenge.recommendedPurpose === "sign-in") {
        if (
          typeof this.userRequests?.requestPage === "function" &&
          tab.currentUrl.startsWith("https://")
        ) {
          const outcome = await this.userRequests.requestPage({
            tab,
            sessionId,
            toolCallId,
            purpose: "sign-in",
            reason: challenge.reason,
            challenge,
            signal,
          });
          if (outcome.status === "returned") {
            this.challengeTracker.clearOrigin(sessionId, tab.currentUrl);
            this.pageDiffer.reset(tab.id);
            tab.agentDOM.resetDiffState?.();
            return {
              paused: true,
              resolvedByHuman: true,
              notice: `Challenge (${challenge.kind}) completed via owner sign-in handoff.`,
            };
          }
          return {
            paused: true,
            resolvedByHuman: false,
            notice: `Challenge (${challenge.kind}) paused and ended (${outcome.status}).`,
          };
        }
        return {
          paused: true,
          resolvedByHuman: false,
          notice: `Challenge (${challenge.kind}) requires manual sign-in on an HTTPS page; automated sign-in handoff was blocked on this URL.`,
        };
      }

      if (typeof this.userRequests?.requestCaptcha === "function") {
        const outcome = await this.userRequests.requestCaptcha({
          tab,
          sessionId,
          toolCallId,
          reason: challenge.reason,
          challenge,
          signal,
        });
        if (outcome === "confirmed") {
          this.challengeTracker.clearOrigin(sessionId, tab.currentUrl);
          this.pageDiffer.reset(tab.id);
          tab.agentDOM.resetDiffState?.();
          return {
            paused: true,
            resolvedByHuman: true,
            notice: `Challenge (${challenge.kind}) solved by user and control returned.`,
          };
        }
        return {
          paused: true,
          resolvedByHuman: false,
          notice: `Challenge (${challenge.kind}) was skipped by user.`,
        };
      }
    }

    const recTool =
      challenge.recommendedPurpose === "sign-in" ? "tab_request_sign_in" : "tab_request_takeover";
    return {
      paused: false,
      resolvedByHuman: false,
      notice: `\n<challenge_detected kind="${challenge.kind}" recommended_tool="${recTool}" attempts="${tracking.attempts}">${challenge.reason}</challenge_detected>`,
    };
  }

  private computeTargetDigest(input: {
    url: string;
    action: string;
    key?: string;
    details: {
      controls?: Array<{ role: string; name: string }>;
      identity?: Record<string, unknown> | null;
      submits?: { method: string; to: string } | null;
      script?: string;
      filePaths?: string[];
      uploadText?: string;
    } | null;
  }): string {
    return crypto
      .createHmac("sha256", this.targetHmacKey)
      .update(
        JSON.stringify({
          url: input.url,
          action: input.action,
          key: input.key,
          details: input.details,
        }),
      )
      .digest("hex");
  }

  private getTypedForTab(tab: TabRuntime): string[] {
    const state = this.typedByTab.get(tab.id);
    if (!state) return [];
    const currentKey = pageKeyForUrl(tab.currentUrl);
    return state.pageKey === currentKey ? [...state.entries] : [];
  }

  private recordTypedInput(
    tab: TabRuntime,
    action: "type" | "fill" | "select" | "press",
    value: string,
    isSensitive?: boolean,
  ): void {
    if (isSensitive || !value) return;
    const currentKey = pageKeyForUrl(tab.currentUrl);
    let state = this.typedByTab.get(tab.id);
    if (!state || (state.pageKey && state.pageKey !== currentKey)) {
      state = { pageKey: currentKey, entries: [], pressing: false };
      this.typedByTab.set(tab.id, state);
    }
    const singleKey = action === "press" && [...value].length === 1 ? value : undefined;
    if (singleKey) {
      if (state.pressing && state.entries.length > 0) {
        state.entries[state.entries.length - 1] =
          `${state.entries[state.entries.length - 1]}${singleKey}`.slice(0, 500);
      } else {
        state.entries = [...state.entries, singleKey].slice(-10);
      }
      state.pressing = true;
      return;
    }
    state.pressing = false;
    state.entries = [...state.entries, value.slice(0, 500)].slice(-10);
  }

  private async verifyCommit(
    tab: TabRuntime,
    step: BrowserRunAction,
    sessionId: string,
    readOnlyFailed = false,
    turnContext?: { turnId?: string; toolCallId?: string; signal?: AbortSignal },
  ): Promise<{ approved: true } | { approved: false; output: unknown }> {
    const permissionMode = this.getSettings()?.ai?.permissionMode ?? "ask_necessary";
    if (permissionMode === "autopilot") {
      return { approved: true };
    }
    if (!readOnlyFailed && !stepCommitsState(step)) return { approved: true };

    const inspectLiveTarget = async () => {
      const safeUrl = redactSensitiveUrlParams(tab.currentUrl);
      let origin = "";
      try {
        origin = new URL(tab.currentUrl).origin;
      } catch {
        origin = "";
      }
      const enter =
        (step.action === "press" && /^(?:Enter|Return)$/i.test(step.key ?? "")) ||
        (step.action === "type" && /[\r\n]/.test(step.text ?? ""));
      const inspected =
        typeof tab.agentDOM.inspectTarget === "function"
          ? await tab.agentDOM
              .inspectTarget(
                {
                  selector: step.selector,
                  x: step.x,
                  y: step.y,
                  enter,
                  focused: step.action === "press" && !step.selector,
                },
                turnContext?.signal,
              )
              .catch((err) => {
                if ((err as Error | null)?.name === "AbortError" || turnContext?.signal?.aborted) {
                  throw err;
                }
                return null;
              })
          : null;
      const uploadPaths = (step as BrowserRunAction & { filePaths?: string[] }).filePaths;
      const digest = this.computeTargetDigest({
        url: safeUrl,
        action: step.action,
        key: step.key,
        details: {
          ...(inspected
            ? {
                controls: inspected.controls,
                identity: inspected.identity,
                ...(inspected.submits ? { submits: inspected.submits } : {}),
              }
            : {}),
          ...(step.script ? { script: step.script } : {}),
          ...(Array.isArray(uploadPaths) ? { filePaths: uploadPaths } : {}),
          ...(step.action === "upload" && step.text ? { uploadText: step.text } : {}),
        },
      });
      return { safeUrl, origin, inspected, digest };
    };

    const before = await inspectLiveTarget();
    let approved = false;
    let pauseOutput: unknown;
    let pendingApprovalId: string | undefined;
    const proposeAuditApproval = async (): Promise<{ ok: true } | { ok: false; conflict: boolean; reason: string }> => {
      if (!this.approvals) return { ok: true };
      const normalizedTurnId = turnContext?.turnId?.trim() || "";
      try {
        const rec = await this.approvals.propose({
          turnId: normalizedTurnId,
          action: step.action === "evaluate" ? "tab_evaluate" : `tab_${step.action}`,
          argsJson: JSON.stringify({
            url: before.safeUrl,
            action: step.action,
            ...(step.selector ? { selector: step.selector } : {}),
            ...(step.key ? { key: step.key } : {}),
          }),
          targetDigest: before.digest,
        });
        pendingApprovalId = rec.id;
        return { ok: true };
      } catch (err) {
        const statusCode = (err as { statusCode?: number } | null)?.statusCode;
        return {
          ok: false,
          conflict: statusCode === 409,
          reason:
            err instanceof Error
              ? err.message
              : statusCode === 409
                ? "Another approval is already pending for this turn."
                : "Could not record approval in SQLite (fail-closed).",
        };
      }
    };
    const promptWithPendingCleanup = async (
      promptReason: string,
      promptToolCallId?: string,
    ): Promise<boolean> => {
      if (typeof this.userRequests?.requestQuestion !== "function") {
        pauseOutput = "Owner approval service is unavailable (fail-closed).";
        return false;
      }
      const proposed = await proposeAuditApproval();
      if (!proposed.ok) {
        pauseOutput = proposed.reason;
        return false;
      }
      let settled = false;
      try {
        const targetSummaryParts: string[] = [];
        const firstControl = before.inspected?.controls?.[0];
        if (firstControl?.name) {
          targetSummaryParts.push(`${firstControl.role} "${firstControl.name.slice(0, 80)}"`);
        }
        if (before.inspected?.submits?.to) {
          targetSummaryParts.push(
            `-> ${before.inspected.submits.method} ${before.inspected.submits.to.slice(0, 120)}`,
          );
        }
        if (step.script) {
          const preview = redactSecretText(step.script.replace(/\s+/g, " ").trim(), this.getSecrets?.() ?? []).slice(0, 100);
          targetSummaryParts.push(`script: ${preview}`);
        }
        const promptUploadPaths = (step as BrowserRunAction & { filePaths?: string[] }).filePaths;
        if (Array.isArray(promptUploadPaths) && promptUploadPaths.length > 0) {
          targetSummaryParts.push(`files: ${promptUploadPaths.slice(0, 3).map((fp) => path.basename(fp)).join(", ")}`);
        } else if (step.action === "upload" && step.text) {
          targetSummaryParts.push(`file: ${path.basename(step.text)}`);
        }
        const targetLabel =
          targetSummaryParts.length > 0 ? ` [${targetSummaryParts.join(" | ")}]` : "";
        const qRes = await this.userRequests.requestQuestion({
          sessionId,
          toolCallId: promptToolCallId,
          reason: promptReason,
          questions: [
            {
              id: "trust_confirm",
              prompt: `Allow ${step.action}${targetLabel} on ${before.origin || before.safeUrl}?`,
              options: ["Allow action", "Deny"],
            },
          ],
          attachedTab: tab,
          signal: turnContext?.signal,
        });
        settled = true;
        return qRes.status === "answered" && qRes.reply === "Allow action";
      } finally {
        if (!settled && pendingApprovalId && this.approvals?.decline) {
          await this.approvals.decline(pendingApprovalId, "prompt_aborted").catch(() => {});
          pendingApprovalId = undefined;
        }
      }
    };
    if (this.confirmCommitStep) {
      const verdict = await this.confirmCommitStep({
        tab,
        step,
        sessionId,
        readOnlyFailed,
        page: {
          origin: before.origin,
          url: before.safeUrl,
          target: before.digest,
          controls: before.inspected?.controls ?? [],
          ...(before.inspected?.submits ? { submits: before.inspected.submits } : {}),
        },
        typed: this.getTypedForTab(tab),
      });
      approved = verdict.approved;
      pauseOutput = verdict.pauseOutput;
    } else if (this.trustGate && turnContext?.turnId) {
      const trustArgs: Record<string, unknown> = {
        url: before.safeUrl,
        action: step.action,
        ...(step.selector ? { selector: step.selector } : {}),
        ...(step.key ? { key: step.key } : {}),
        ...(before.inspected?.controls?.length ? { controls: before.inspected.controls } : {}),
        ...(before.inspected?.submits ? { submits: before.inspected.submits } : {}),
      };
      const trustDecision = await this.trustGate.check(
        turnContext.turnId,
        step.action === "evaluate" ? "tab_evaluate" : `tab_${step.action}`,
        trustArgs,
        turnContext.signal,
      );
      if (trustDecision.run && permissionMode !== "ask_before_action") {
        approved = true;
      } else {
        const promptReason = `Confirm browser action "${step.action}" on ${before.origin || before.safeUrl}${trustDecision.reason ? ` (${trustDecision.reason})` : ""}.`;
        approved = await promptWithPendingCleanup(promptReason, turnContext.toolCallId);
      }
    } else {
      const promptReason =
        permissionMode === "ask_before_action"
          ? `Ask before action: confirm "${step.action}" on ${before.origin || before.safeUrl}.`
          : `Confirm browser action "${step.action}" on ${before.origin || before.safeUrl}.`;
      approved = await promptWithPendingCleanup(promptReason, turnContext?.toolCallId);
    }
    if (!approved) {
      if (pendingApprovalId && this.approvals?.decline) {
        await this.approvals.decline(pendingApprovalId, "owner_declined").catch(() => {});
      }
      return {
        approved: false,
        output: pauseOutput ?? `Action "${step.action}" requires owner confirmation.`,
      };
    }

    const assertTargetUnchanged = async () => {
      const after = await inspectLiveTarget();
      if (after.origin !== before.origin || after.safeUrl !== before.safeUrl) {
        throw new BrowserTargetChangedError(
          "Page origin or URL changed during confirmation.",
        );
      }
      if (before.inspected === null) {
        if (after.inspected !== null || after.digest !== before.digest) {
          throw new BrowserTargetChangedError(
            "Target element appeared or changed during confirmation.",
          );
        }
      } else if (before.inspected.identity === null) {
        if (after.inspected?.identity !== null || after.digest !== before.digest) {
          throw new BrowserTargetChangedError(
            "Target control identity or form destination changed during confirmation.",
          );
        }
      } else if (after.inspected?.identity === null || after.digest !== before.digest) {
        throw new BrowserTargetChangedError(
          "Target control, form submission destination, or page URL changed during confirmation.",
        );
      }
    };

    // Anti-TOCTOU post-confirmation re-check bound to atomic SQLite approval row (fail closed)
    if (pendingApprovalId && this.approvals?.confirm) {
      const confirmed = await this.approvals
        .confirm(pendingApprovalId, { executionTurnId: turnContext?.turnId })
        .catch(() => false);
      if (!confirmed) {
        await this.approvals.decline?.(pendingApprovalId, "confirm_rejected").catch(() => {});
        return {
          approved: false,
          output: "Approval could not be confirmed (expired, cancelled, or superseded).",
        };
      }
      let capturedPreflightError: unknown;
      const wrappedPreflight = async () => {
        try {
          await assertTargetUnchanged();
        } catch (err) {
          capturedPreflightError = err;
          throw err;
        }
      };
      const approvalStore = this.approvalExecStorage.getStore();
      if (approvalStore && this.approvals.beginConfirmedExecution) {
        const begun = await this.approvals.beginConfirmedExecution(pendingApprovalId, {
          signal: turnContext?.signal,
          preflight: wrappedPreflight,
        });
        if (!("ok" in begun)) {
          if (capturedPreflightError instanceof BrowserTargetChangedError) {
            throw capturedPreflightError;
          }
          return {
            approved: false,
            output: begun.error || `Approval could not be finalized (${begun.status}).`,
          };
        }
        approvalStore.handles.push(begun);
        return { approved: true };
      }
      if (this.approvals.executeConfirmed) {
        const outcome = await this.approvals.executeConfirmed(pendingApprovalId, {
          signal: turnContext?.signal,
          preflight: wrappedPreflight,
          executor: async () => ({ approved: true }),
        });
        if (outcome.status !== "completed") {
          if (capturedPreflightError instanceof BrowserTargetChangedError) {
            throw capturedPreflightError;
          }
          return {
            approved: false,
            output: outcome.error || `Approval could not be finalized (${outcome.status}).`,
          };
        }
        return { approved: true };
      }
      await this.approvals.decline?.(pendingApprovalId, "missing_execution_verifier").catch(() => {});
      return {
        approved: false,
        output: "Approval execution verifier is unavailable (fail-closed).",
      };
    }
    await assertTargetUnchanged();

    return { approved: true };
  }

  private async authorizeNonTabAction(
    actionName: string,
    summary: string,
    args: Record<string, unknown>,
    ctx: { sessionId: string; toolCallId: string; turnId?: string; signal?: AbortSignal },
  ): Promise<{ approved: true } | { approved: false; output: string }> {
    const permMode = this.getSettings()?.ai?.permissionMode ?? "ask_necessary";
    // In Autopilot mode, only raw cookie/storage exfil reads require confirmation;
    // normal multi-tab browsing & tool execution proceed autonomously without interruptions.
    const alwaysConfirmAction =
      actionName === "tab_evaluate_sensitive_read" ||
      (actionName === "cross_origin_exfil_guard" && permMode !== "autopilot");
    if (permMode === "autopilot" && !alwaysConfirmAction) {
      return { approved: true };
    }
    if (!alwaysConfirmAction && permMode !== "ask_before_action" && this.trustGate && ctx.turnId) {
      const verdict = await this.trustGate
        .check(ctx.turnId, actionName, args, ctx.signal)
        .catch(() => ({ run: false }));
      if (verdict.run) {
        return { approved: true };
      }
    }
    const res = await this.userRequests.requestQuestion({
      sessionId: ctx.sessionId,
      toolCallId: ctx.toolCallId,
      reason: summary,
      questions: [
        {
          id: `${actionName}_approval`,
          prompt: `Allow "${actionName}"?`,
          options: ["Allow once", "Deny"],
        },
      ],
      signal: ctx.signal,
    });
    if (res.status === "answered" && res.reply === "Allow once") {
      return { approved: true };
    }
    return {
      approved: false,
      output: `Action "${actionName}" was declined by the user.`,
    };
  }

  private syncAndFormatTabDiff(
    tab: TabRuntime,
    read: {
      url: string;
      title: string;
      loaderId?: string;
      summaryLines: string[];
      formattedSnapshot?: string;
      elements: unknown[];
      textSnippet: string;
    },
    full: boolean,
  ) {
    const gen = tab.agentDOM.getDiffResetGeneration?.() ?? 0;
    const prevGen = this.lastDiffResetGen.get(tab.id) ?? 0;
    if (gen !== prevGen) {
      this.pageDiffer.reset(tab.id);
      this.lastDiffResetGen.set(tab.id, gen);
    }
    const snapshotText = read.formattedSnapshot ?? read.summaryLines.join("\n");
    const safeUrl = redactSensitiveUrlParams(read.url);
    const canonicalPageText = [
      `Title: ${read.title}`,
      `Interactive elements (${read.elements.length}):`,
      snapshotText || "(none)",
      `Visible page text excerpt:`,
      read.textSnippet,
    ].join("\n");
    const diffOut = this.pageDiffer.formatDetailed(tab.id, safeUrl, canonicalPageText, {
      full,
      loaderId: read.loaderId,
    });
    return { diffOut, safeUrl, snapshotText };
  }

  constructor(opts: {
    tabPool: TabPoolManager;
    userRequests: UserRequestsManager;
    rateLimiter: AgentRateLimiter;
    getSettings: () => BrowserSettings;
    tasks?: TaskPort;
    trustGate?: TrustGatePort;
    approvals?: ToolApprovalService;
    integrations?: McpIntegrationPort;
    keepOutStore?: KeepOutStore;
    isVpnActive?: () => boolean;
    dnsResolver?: AddressResolver;
    confirmExternalMcpTool?: (info: {
      serverId: string;
      serverName: string;
      toolName: string;
      readOnly: boolean;
      args: Record<string, unknown>;
      signal?: AbortSignal;
    }) => Promise<boolean>;
    downloadQuarantine?: DownloadQuarantine;
    downloadsDir?: string;
    fetchFn?: typeof fetch;
    targetHmacKey?: Buffer;
    getSecrets?: () => Iterable<string>;
    memoryService?: MemoryService;
    learnedSkills?: LearnedSkillsService;
    semanticRecipes?: SemanticRecipesStore;
    taskJournal?: TaskJournalService;
    sessionRag?: SessionRagStore;
    database?: VizzardDatabasePort;
    confirmCommitStep?: (
      req: CommitStepVerificationRequest,
    ) => Promise<{ approved: boolean; pauseOutput?: unknown }>;
  }) {
    this.tabPool = opts.tabPool;
    this.userRequests = opts.userRequests;
    this.rateLimiter = opts.rateLimiter;
    this.getSettings = opts.getSettings;
    this.tasks = opts.tasks;
    this.trustGate = opts.trustGate;
    this.approvals = opts.approvals;
    this.integrations = opts.integrations;
    this.keepOutStore = opts.keepOutStore;
    this.isVpnActive = opts.isVpnActive;
    this.dnsResolver = opts.dnsResolver;
    this.confirmExternalMcpTool = opts.confirmExternalMcpTool;
    this.confirmCommitStep = opts.confirmCommitStep;
    this.downloadQuarantine =
      opts.downloadQuarantine ??
      new DownloadQuarantine(opts.downloadsDir ?? path.join(os.tmpdir(), "vizzard-downloads"));
    this.fetchImpl = opts.fetchFn;
    this.targetHmacKey = opts.targetHmacKey ?? crypto.randomBytes(32);
    this.getSecrets = opts.getSecrets;
    this.memoryService = opts.memoryService;
    this.learnedSkills = opts.learnedSkills;
    this.semanticRecipes = opts.semanticRecipes ?? new SemanticRecipesStore({ database: opts.database });
    this.taskJournal = opts.taskJournal ?? new TaskJournalService({ database: opts.database });
    this.sessionRag = opts.sessionRag ?? new SessionRagStore({ getSecrets: opts.getSecrets });
    this.database = opts.database;
    this.workflowScripts = new WorkflowScriptsStore({ database: opts.database });
    this.actionCache = new ActionLocatorCacheStore();
  }

  configureRuntimeAdapters(opts: {
    workflowScripts?: WorkflowScriptsStore;
    actionCache?: ActionLocatorCacheStore;
    contextOutput?: ReturnType<typeof createContextOutput>;
    runSubagents?: ToolExecutor["runSubagentsHandler"];
    getSecrets?: () => Iterable<string>;
    memoryService?: MemoryService;
    learnedSkills?: LearnedSkillsService;
    semanticRecipes?: SemanticRecipesStore;
    taskJournal?: TaskJournalService;
    sessionRag?: SessionRagStore;
    database?: VizzardDatabasePort;
  }): void {
    if (opts.workflowScripts) this.workflowScripts = opts.workflowScripts;
    if (opts.actionCache) this.actionCache = opts.actionCache;
    if (opts.contextOutput) this.contextOutput = opts.contextOutput;
    if (opts.runSubagents) this.runSubagentsHandler = opts.runSubagents;
    if (opts.getSecrets) this.getSecrets = opts.getSecrets;
    if (opts.memoryService) this.memoryService = opts.memoryService;
    if (opts.learnedSkills) this.learnedSkills = opts.learnedSkills;
    if (opts.semanticRecipes) this.semanticRecipes = opts.semanticRecipes;
    if (opts.taskJournal) this.taskJournal = opts.taskJournal;
    if (opts.sessionRag) this.sessionRag = opts.sessionRag;
    if (opts.database) this.database = opts.database;
  }

  private async collectTabCookieSecrets(tab: TabRuntime): Promise<string[]> {
    const wc = tab.view?.webContents as
      | {
          isDestroyed?: () => boolean;
          session?: {
            cookies?: {
              get?: (filter: { url?: string }) => Promise<Array<{ name?: string; value?: string }>>;
            };
          };
        }
      | undefined;
    if (!wc || wc.isDestroyed?.() || typeof wc.session?.cookies?.get !== "function") {
      return [];
    }
    const url = tab.currentUrl;
    if (!url || !/^https?:\/\//i.test(url)) return [];
    try {
      const cookies = await wc.session.cookies.get({ url });
      const out: string[] = [];
      for (const cookie of cookies) {
        if (typeof cookie?.value !== "string") continue;
        const val = cookie.value.trim();
        if (val.length >= 6) {
          out.push(val);
          try {
            const decoded = decodeURIComponent(val);
            if (decoded.length >= 6 && decoded !== val) out.push(decoded);
          } catch {
            // Ignore malformed URI sequences in cookie values
          }
        }
      }
      return out.sort((a, b) => b.length - a.length);
    } catch {
      return [];
    }
  }

  private async scrubEvaluateOutput(rawText: string, tab: TabRuntime): Promise<string> {
    if (!rawText) return rawText;
    const cookieSecrets = await this.collectTabCookieSecrets(tab);
    let cleaned = rawText;
    for (const secret of cookieSecrets) {
      if (secret && cleaned.includes(secret)) {
        cleaned = cleaned.split(secret).join("[REDACTED_COOKIE]");
      }
    }
    return redactSecretText(cleaned, [...cookieSecrets, ...this.collectLiveSecrets()], {
      includeAssignments: true,
      includeQueryParams: true,
      includeCards: true,
      minimumSecretLength: 6,
    });
  }

  private collectLiveSecrets(): string[] {
    if (!this.getSecrets) return [];
    try {
      const out: string[] = [];
      for (const value of this.getSecrets()) {
        if (typeof value === "string" && value.length >= 4) out.push(value);
      }
      return out;
    } catch {
      return [];
    }
  }

  private sanitizeResult(result: ToolExecutionOutput): ToolExecutionOutput {
    if (!result.output) return result;
    const secrets = this.collectLiveSecrets();
    const cleanOutput = result.isError
      ? createErrorRedactor(secrets)(result.output)
      : redactSecretText(result.output, secrets, {
          includeAssignments: false,
          includeQueryParams: true,
          includeCards: true,
          minimumSecretLength: 4,
        });
    if (cleanOutput === result.output) return result;
    return { ...result, output: cleanOutput };
  }

  clearCache(): void {
    this.resultCache.clear();
  }

  async execute(opts: {
    toolCallId: string;
    sessionId: string;
    name: string;
    input: Record<string, unknown>;
    turnId?: string;
    threadId?: string;
    ownerPromptText?: string;
    priorText?: string;
    priorHandoff?: boolean;
    flattenPresentationOnRetry?: boolean;
    onDeliverMessage?: (delivery: {
      text: string;
      intent: "update" | "final" | "handoff";
      presentation?: unknown;
      flattened?: boolean;
    }) => void;
    onSubagentsUpdated?: (branches: import("../../../shared/types").SubagentRunView[]) => void;
    signal?: AbortSignal;
  }): Promise<ToolExecutionOutput> {
    const cached = this.resultCache.get(opts.toolCallId);
    if (cached) return cached;

    const approvalStore: { handles: ConfirmedExecutionHandle[]; notRunError?: unknown } = {
      handles: [],
    };
    let rawResult: ToolExecutionOutput;
    try {
      rawResult = await this.approvalExecStorage.run(approvalStore, () => this.executeInner(opts));
    } catch (err) {
      const notRun = Boolean((err as { notRun?: boolean; code?: string } | null)?.notRun) ||
        err instanceof BrowserTargetChangedError;
      for (const h of approvalStore.handles) {
        await h.fail(err, notRun).catch(() => {});
      }
      throw err;
    }
    const result = this.sanitizeResult(rawResult);
    const innerNotRun = approvalStore.notRunError !== undefined;
    for (const h of approvalStore.handles) {
      if (result.isError) {
        await h.fail(approvalStore.notRunError ?? new Error(result.output), innerNotRun).catch(() => {});
      } else {
        await h.finish({ ok: true }).catch(() => {});
      }
    }
    if (!opts.signal?.aborted) {
      this.resultCache.set(opts.toolCallId, result);
      while (this.resultCache.size > MAX_TOOL_RESULT_CACHE_ENTRIES) {
        const oldest = this.resultCache.keys().next().value;
        if (oldest === undefined) break;
        this.resultCache.delete(oldest);
      }
    }
    return result;
  }

  private formatNavErrorBanner(tab: TabRuntime): string {
    const navErr = tab.getNavError?.() ?? tab.getSnapshot?.().errorInfo ?? null;
    const httpStatus = tab.getLastHttpStatus?.() ?? null;
    const parts: string[] = [];
    if (navErr) {
      const code = navErr.errorCode || "NAV_ERROR";
      parts.push(`Navigation error (${code}): ${navErr.title} — ${navErr.description} (${redactSensitiveUrlParams(navErr.failedUrl || tab.currentUrl)})`);
    }
    if (typeof httpStatus === "number" && httpStatus >= 400) {
      parts.push(
        httpStatus === 401
          ? "HTTP 401 Unauthorized (authentication required)."
          : `HTTP ${httpStatus} error response.`,
      );
    }
    return parts.join("\n");
  }

  private async resolveControllableTab(
    tabId: string | undefined,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ ok: true; tab: TabRuntime } | { ok: false; error: string }> {
    if (!tabId) return { ok: false, error: "tabId is required." };
    const tab = this.tabPool.getTab(tabId);
    if (!tab) return { ok: false, error: `tab_gone: Tab "${tabId}" not found or closed.` };
    if (pageIsProtected(tab.pageControl)) {
      this.pageDiffer.reset(tabId);
      tab.agentDOM.resetDiffState?.();
      if (typeof tab.waitForHandBack === "function") {
        const outcome = await tab.waitForHandBack(signal);
        if (outcome === "aborted" || outcome === "released") {
          return { ok: false, error: `Tab "${tabId}" takeover ended before hand-back.` };
        }
        this.pageDiffer.reset(tabId);
        tab.agentDOM.resetDiffState?.();
      }
      if (pageIsProtected(tab.pageControl)) {
        return {
          ok: false,
          error: `Tab "${tabId}" was taken over by the user. Wait for hand-back or pick another tab.`,
        };
      }
    }
    if ((typeof tab.isInternalPage === "function" && tab.isInternalPage()) || /^vizzard:/i.test(tab.currentUrl || "")) {
      return { ok: false, error: `Tab "${tabId}" is an internal Vizzard page and cannot be controlled by the agent.` };
    }
    const urlCheck = assertSafeUrlForLLM(tab.currentUrl);
    if (!urlCheck.ok) {
      return { ok: false, error: urlCheck.reason };
    }
    const keepOutHit = this.keepOutStore?.matchUrl(tab.currentUrl);
    if (keepOutHit) {
      this.pageDiffer.reset(tabId);
      tab.agentDOM.resetDiffState?.();
      return {
        ok: false,
        error: `Tab "${tabId}" is protected by owner Keep-Out rule "${keepOutHit.pattern}".`,
      };
    }
    if (tab.pageControl.kind !== "agent" || tab.pageControl.agentId !== sessionId) {
      if (tab.pageControl.kind === "agent") {
        const currentOwner = tab.pageControl.agentId;
        const assignedToThisWorker =
          isSubagentSessionId(sessionId) &&
          currentOwner === getRootSessionId(sessionId) &&
          this.delegatedTabOwners.get(tabId) === sessionId;
        if (assignedToThisWorker) {
          tab.releaseAgentDrive?.();
        } else {
          const reason = isSubagentSessionId(currentOwner)
            ? `Tab "${tabId}" is isolated to another active subagent. Open your own tab with tab_open instead.`
            : isSubagentSessionId(sessionId)
              ? `Tab "${tabId}" is held by another session and was not delegated to this subagent. Open your own tab with tab_open.`
              : `Tab "${tabId}" is claimed by another agent or protected.`;
          return { ok: false, error: reason };
        }
      }
      const claimed = tab.driveForAgent(sessionId, sessionId);
      if (!claimed) {
        return { ok: false, error: `Tab "${tabId}" is claimed by another agent or protected.` };
      }
    }
    return { ok: true, tab };
  }

  /** Registers/revokes an exclusive delegated tab lease for a specific subagent worker session. */
  setSubagentTabDelegation(tabId: string, workerSessionId: string | null): void {
    if (!tabId) return;
    if (!workerSessionId) {
      this.delegatedTabOwners.delete(tabId);
    } else {
      this.delegatedTabOwners.set(tabId, workerSessionId);
    }
  }

  private async executeInner(opts: {
    toolCallId: string;
    sessionId: string;
    name: string;
    input: Record<string, unknown>;
    turnId?: string;
    threadId?: string;
    ownerPromptText?: string;
    priorText?: string;
    priorHandoff?: boolean;
    flattenPresentationOnRetry?: boolean;
    onDeliverMessage?: (delivery: {
      text: string;
      intent: "update" | "final" | "handoff";
      presentation?: unknown;
      flattened?: boolean;
    }) => void;
    onSubagentsUpdated?: (branches: import("../../../shared/types").SubagentRunView[]) => void;
    signal?: AbortSignal;
  }): Promise<ToolExecutionOutput> {
    const { name, input, sessionId, signal } = opts;

    try {
      const gate = getCurrentAdmissionGate();
      const admissionMode = TOOL_ADMISSION_MODES[name] ?? "mutate";
      if (admissionMode === "read") {
        await gate?.admit(false, true);
      } else if (admissionMode === "mutate") {
        await gate?.admit(false, false);
      }

      if (name === "load_tools") {
        return {
          output:
            "Tool group loading is managed by the active agent session loop. Call load_tools inside an agent turn or invoke the target tool directly.",
        };
      }

      if (name === "send_message") {
        const rawText = typeof input.text === "string" ? input.text.trim() : "";
        const intent =
          input.intent === "final" || input.intent === "handoff"
            ? input.intent
            : ("update" as const);
        let deliveredPresentation = input.presentation;
        let deliveredText = rawText;
        let flattened = false;

        if (deliveredPresentation !== undefined) {
          const issues = validateSendMessagePresentation(deliveredPresentation);
          if (issues.length > 0) {
            const problem = issues.join("; ");
            if (opts.flattenPresentationOnRetry) {
              const plainParams = withoutCard(
                { path: "/presentation", kind: "VizzardPresentation" },
                input,
              );
              if (plainParams && typeof plainParams.text === "string" && plainParams.text.trim()) {
                deliveredText = plainParams.text.trim();
                deliveredPresentation = undefined;
                flattened = true;
              }
            }
            if (!flattened) {
              return {
                output: `Invalid arguments for tool send_message at ${problem}. Correct the presentation card and retry.`,
                isError: true,
              };
            }
          }
        }

        if (!deliveredText && deliveredPresentation === undefined) {
          return {
            output: "Invalid arguments for tool send_message: A text answer or visual card is required.",
            isError: true,
          };
        }

        opts.onDeliverMessage?.({
          text: deliveredText,
          intent,
          presentation: deliveredPresentation,
          flattened,
        });

        let settledTask = false;
        if (intent === "final" && opts.turnId && this.tasks instanceof TaskCoordinator) {
          const summaryForTask = deliveredText || JSON.stringify(deliveredPresentation ?? "");
          settledTask = this.tasks.settleTurn(opts.turnId, summaryForTask);
        }

        const baseConfirmation = flattened
          ? `The message was delivered with the card's content as plain text because the presentation card remained invalid. Do not send it again.`
          : `Message delivered (intent=${intent}${settledTask ? ", task_settled=true" : ""}).`;
        return { output: baseConfirmation };
      }

      if (name === "task") {
        if (!this.tasks) {
          return { output: "Task coordinator is not configured.", isError: true };
        }
        const payload = await this.tasks.execute({
          ...input,
          action: String(input.action ?? ""),
          sessionId,
          ...(opts.turnId ? { turnId: opts.turnId } : {}),
          ...(opts.threadId ? { threadId: opts.threadId } : {}),
          ...(opts.priorText ? { priorText: opts.priorText } : {}),
          ...(opts.priorHandoff !== undefined ? { priorHandoff: opts.priorHandoff } : {}),
        });
        return { output: JSON.stringify(payload) };
      }

      if (name === "web_search") {
        const q = String(input.query ?? "");
        const exfil = await this.enforceCrossOriginExfilGuard(
          opts.turnId,
          undefined,
          "web_search",
          `Send web search query (${redactSensitiveUrlParams(q.slice(0, 120))})`,
          { sessionId, toolCallId: opts.toolCallId, signal },
        );
        if (!exfil.ok) return { output: exfil.error, isError: true };
        const res = await searchPublicWeb({
          query: q,
          maxResults: typeof input.maxResults === "number" ? input.maxResults : undefined,
          keepOut: this.keepOutStore,
          resolver: this.dnsResolver,
          fetchFn: this.fetchImpl,
          signal,
        });
        return { output: res.wrapped };
      }

      if (name === "fetch_content") {
        const fetchUrl = String(input.url ?? "");
        const exfil = await this.enforceCrossOriginExfilGuard(
          opts.turnId,
          fetchUrl,
          "fetch_content",
          `Fetch external URL ${redactSensitiveUrlParams(fetchUrl)}`,
          { sessionId, toolCallId: opts.toolCallId, signal },
        );
        if (!exfil.ok) return { output: exfil.error, isError: true };
        const res = await fetchPublicContent({
          url: fetchUrl,
          maxChars: typeof input.maxChars === "number" ? input.maxChars : undefined,
          keepOut: this.keepOutStore,
          resolver: this.dnsResolver,
          fetchFn: this.fetchImpl,
          signal,
        });
        this.recordTurnOriginRead(opts.turnId, fetchUrl);
        return { output: res.wrapped };
      }

      if (name === "tab_list") {
        const activeWsId =
          typeof (this.tabPool as unknown as { getActiveWorkspace?: () => string }).getActiveWorkspace === "function"
            ? (this.tabPool as unknown as { getActiveWorkspace: () => string }).getActiveWorkspace()
            : undefined;
        const activeIsIncognito = activeWsId ? isIncognitoWorkspace(activeWsId) : false;
        const tabs = this.tabPool.listTabs().filter((t) => {
          if (t.workspaceId) {
            if (!activeIsIncognito && isIncognitoWorkspace(t.workspaceId)) return false;
            if (activeWsId && t.workspaceId !== activeWsId) return false;
          }
          const snap = t.getSnapshot();
          return !this.keepOutStore?.isBlocked(snap.url) && !this.keepOutStore?.isBlocked(t.currentUrl);
        });
        const activeId = this.tabPool.getActiveTabId();
        const isWorker = isSubagentSessionId(sessionId);
        const rootId = isWorker ? getRootSessionId(sessionId) : sessionId;
        const lines = tabs.map((t, i) => {
          const snap = t.getSnapshot();
          const url = redactSensitiveUrlParams(snap.url);
          let ownerTag: string = snap.effectiveMode;
          if (isWorker && t.pageControl.kind === "agent") {
            if (t.pageControl.agentId === sessionId) ownerTag = "self";
            else if (t.pageControl.agentId === rootId) ownerTag = "parent";
            else if (isSubagentSessionId(t.pageControl.agentId)) ownerTag = "sibling-isolated";
            else ownerTag = "other-agent";
          }
          return `${i + 1}. ${t.id === activeId ? "* " : ""}[${t.id}] ${snap.title || "Untitled"} (${ownerTag}) -> ${url}`;
        });
        return { output: `${tabs.length} open tab(s):\n${lines.join("\n")}` };
      }

      if (name === "tab_open") {
        const url = String(input.url || "").trim();
        const check = assertSafeUrlForLLM(url);
        if (!check.ok) return { output: check.reason, isError: true };
        const agentGuard = await assertPublicAgentUrl(check.normalized, {
          vpnActive: this.isVpnActive?.(),
          resolver: this.dnsResolver,
          isKeepOutBlocked: (u) => {
            const m = this.keepOutStore?.matchUrl(u);
            return m ? { blocked: true, pattern: m.pattern } : { blocked: false };
          },
        });
        if (!agentGuard.ok) return { output: agentGuard.reason, isError: true };
        const rate = await this.rateLimiter.waitForTurn(
          check.normalized,
          this.getSettings().ai.rateLimiterEnabled,
          signal,
          { holdLease: true },
        );
        try {
          const shouldFocus = isSubagentSessionId(sessionId)
            ? input.focus === true
            : input.focus !== false;
          const tab = this.tabPool.createTab({
            url: check.normalized,
            focus: shouldFocus,
            controlledByAgent: { sessionId, agentId: sessionId },
          });
          await waitForTabReady(tab, 4500, signal);
          const landedCheck = assertSafeUrlForLLM(tab.currentUrl);
          const landedKeepOut = this.keepOutStore?.matchUrl(tab.currentUrl);
          const landedAgentGuard =
            landedCheck.ok && !landedKeepOut && !isLiteralPrivateOrLocalUrl(tab.currentUrl)
              ? await assertPublicAgentUrl(tab.currentUrl, {
                  vpnActive: this.isVpnActive?.(),
                  resolver: this.dnsResolver,
                  isKeepOutBlocked: (u) => {
                    const m = this.keepOutStore?.matchUrl(u);
                    return m ? { blocked: true, pattern: m.pattern } : { blocked: false };
                  },
                })
              : { ok: false as const, reason: "Redirected to a restricted or private address." };
          if (!landedCheck.ok || landedKeepOut || isLiteralPrivateOrLocalUrl(tab.currentUrl) || !landedAgentGuard.ok) {
            await this.tabPool.closeTab(tab.id).catch(() => {});
            return {
              output: landedKeepOut
                ? `Navigation redirected to owner Keep-Out rule "${landedKeepOut.pattern}" and was blocked.`
                : "Navigation redirected to a restricted or private address and was blocked.",
              isError: true,
            };
          }
          this.rateLimiter.recordRateLimitSuccess?.(check.normalized);
          const challengeHook = await this.evaluateChallengeHook(tab, sessionId, signal, opts.toolCallId);
          let observeSection = "";
          if (
            input.observe !== false &&
            !tab.isInternalPage() &&
            !challengeHook.paused &&
            typeof tab.agentDOM?.readPage === "function"
          ) {
            const read = await tab.agentDOM.readPage(false, signal, { full: true });
            this.recordTurnOriginRead(opts.turnId, tab.currentUrl);
            const { safeUrl, snapshotText } = this.syncAndFormatTabDiff(tab, read, true);
            const locationsText = formatElementLocations(read.elements, read.viewport, {
          includeAll: input.includeLocations === true,
        });
            const navBanner = this.formatNavErrorBanner(tab);
            observeSection = [
              ...(navBanner ? [navBanner] : []),
              `Title: ${read.title}`,
              `Viewport: ${read.viewport.width}x${read.viewport.height}`,
              `Interactive elements (${read.elements.length}):`,
              wrapUntrusted("interactive_elements", snapshotText),
              ...(locationsText ? [wrapUntrusted("element_locations", locationsText)] : []),
              ...(read.textSnippet ? [wrapUntrusted("page_text", read.textSnippet)] : []),
            ].join("\n\n");
            void safeUrl;
          }
          const openNavBanner = !observeSection ? this.formatNavErrorBanner(tab) : "";
          return {
            output: `${openNavBanner ? `${openNavBanner}\n` : ""}Opened tab ${tab.id} at ${redactSensitiveUrlParams(tab.currentUrl)}${rate.notice ? `\nNotice: ${rate.notice}` : ""}${challengeHook.notice ? `\n${challengeHook.notice}` : ""}${observeSection ? `\n\n${observeSection}` : ""}`,
          };
        } finally {
          rate.release?.();
        }
      }

      if (name === "tab_focus") {
        const tabId = String(input.tabId || "");
        const target = this.tabPool.getTab(tabId);
        if (!target) {
          return { output: `tab_gone: Tab ${tabId} not found or closed`, isError: true };
        }
        if (
          (typeof target.isInternalPage === "function" && target.isInternalPage()) ||
          /^vizzard:/i.test(target.currentUrl || "")
        ) {
          return { output: "tab_focus cannot focus internal Vizzard pages.", isError: true };
        }
        const activeWs =
          typeof (this.tabPool as unknown as { getActiveWorkspace?: () => string }).getActiveWorkspace === "function"
            ? (this.tabPool as unknown as { getActiveWorkspace: () => string }).getActiveWorkspace()
            : undefined;
        if (target.workspaceId && isIncognitoWorkspace(target.workspaceId) && (!activeWs || activeWs !== target.workspaceId)) {
          return { output: "tab_focus cannot focus an Incognito tab from another or unknown workspace.", isError: true };
        }
        if (activeWs && target.workspaceId && target.workspaceId !== activeWs) {
          return { output: "tab_focus cannot focus a tab in another workspace or Incognito session.", isError: true };
        }
        if (isSubagentSessionId(sessionId)) {
          if (pageIsProtected(target.pageControl)) {
            return { output: `Tab ${tabId} is protected and cannot be focused by a subagent.`, isError: true };
          }
          if (target.pageControl.kind === "agent" && target.pageControl.agentId !== sessionId) {
            return { output: `Tab ${tabId} belongs to another agent and cannot be focused by this subagent.`, isError: true };
          }
        }
        const snapUrl =
          typeof target.getSnapshot === "function" ? target.getSnapshot()?.url : undefined;
        if (
          this.keepOutStore?.isBlocked(target.currentUrl) ||
          (snapUrl && this.keepOutStore?.isBlocked(snapUrl))
        ) {
          return { output: "tab_focus blocked by owner Keep-Out rule.", isError: true };
        }
        const ok = this.tabPool.focusTab(tabId);
        return ok
          ? { output: `Focused tab ${tabId}` }
          : { output: `tab_gone: Tab ${tabId} not found or closed`, isError: true };
      }

      if (name === "tab_close") {
        const tabId = String(input.tabId || "");
        const existing = this.tabPool.getTab(tabId);
        if (!existing) {
          return { output: `tab_gone: Tab ${tabId} not found or closed`, isError: true };
        }
        if (isSubagentSessionId(sessionId)) {
          if (pageIsProtected(existing.pageControl)) {
            return { output: `Tab ${tabId} is protected and cannot be closed by a subagent.`, isError: true };
          }
          if (existing.pageControl.kind === "agent" && existing.pageControl.agentId !== sessionId) {
            return { output: `Tab ${tabId} belongs to another agent and cannot be closed by this subagent.`, isError: true };
          }
        }
        const ok = await this.tabPool.closeTab(tabId);
        this.delegatedTabOwners.delete(tabId);
        this.pageDiffer.delete(tabId);
        await this.userRequests.pageClosed(tabId);
        return ok
          ? { output: `Closed tab ${tabId}` }
          : { output: `Tab ${tabId} not found`, isError: true };
      }

      if (name === "tab_navigate") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const url = String(input.url || "").trim();
        const check = assertSafeUrlForLLM(url);
        if (!check.ok) return { output: check.reason, isError: true };
        const agentGuard = await assertPublicAgentUrl(check.normalized, {
          vpnActive: this.isVpnActive?.(),
          resolver: this.dnsResolver,
          isKeepOutBlocked: (u) => {
            const m = this.keepOutStore?.matchUrl(u);
            return m ? { blocked: true, pattern: m.pattern } : { blocked: false };
          },
        });
        if (!agentGuard.ok) return { output: agentGuard.reason, isError: true };
        const rate = await this.rateLimiter.waitForTurn(
          check.normalized,
          this.getSettings().ai.rateLimiterEnabled,
          signal,
          { holdLease: true },
        );
        try {
          this.pageDiffer.reset(resolved.tab.id);
          resolved.tab.agentDOM.resetDiffState?.();
          this.tabPool.navigateTab(resolved.tab.id, check.normalized);
          const navWaitMs =
            typeof input.waitMs === "number" && Number.isFinite(input.waitMs)
              ? Math.max(150, Math.min(15_000, Math.round(input.waitMs)))
              : 2_200;
          await waitForTabReady(resolved.tab, navWaitMs, signal);
          const landedCheck = assertSafeUrlForLLM(resolved.tab.currentUrl);
          const landedKeepOut = this.keepOutStore?.matchUrl(resolved.tab.currentUrl);
          const landedAgentGuard =
            landedCheck.ok && !landedKeepOut && !isLiteralPrivateOrLocalUrl(resolved.tab.currentUrl)
              ? await assertPublicAgentUrl(resolved.tab.currentUrl, {
                  vpnActive: this.isVpnActive?.(),
                  resolver: this.dnsResolver,
                  isKeepOutBlocked: (u) => {
                    const m = this.keepOutStore?.matchUrl(u);
                    return m ? { blocked: true, pattern: m.pattern } : { blocked: false };
                  },
                })
              : { ok: false as const, reason: "Redirected to a restricted or private address." };
          if (!landedCheck.ok || landedKeepOut || isLiteralPrivateOrLocalUrl(resolved.tab.currentUrl) || !landedAgentGuard.ok) {
            const wc = resolved.tab.view?.webContents;
            if (wc && !wc.isDestroyed() && typeof wc.stop === "function") wc.stop();
            this.tabPool.navigateTab(resolved.tab.id, "about:blank");
            this.pageDiffer.reset(resolved.tab.id);
            resolved.tab.agentDOM.resetDiffState?.();
            resolved.tab.releaseAgentDrive?.();
            return {
              output: landedKeepOut
                ? `Navigation redirected to owner Keep-Out rule "${landedKeepOut.pattern}" and was blocked.`
                : "Navigation redirected to a restricted or private address and was blocked.",
              isError: true,
            };
          }
          this.rateLimiter.recordRateLimitSuccess?.(check.normalized);
          const challengeHook = await this.evaluateChallengeHook(resolved.tab, sessionId, signal, opts.toolCallId);
          let observeSection = "";
          if (
            input.observe !== false &&
            !resolved.tab.isInternalPage() &&
            !challengeHook.paused &&
            typeof resolved.tab.agentDOM?.readPage === "function"
          ) {
            const read = await resolved.tab.agentDOM.readPage(false, signal, { full: true });
            this.recordTurnOriginRead(opts.turnId, resolved.tab.currentUrl);
            const { snapshotText } = this.syncAndFormatTabDiff(resolved.tab, read, true);
            const locationsText = formatElementLocations(read.elements, read.viewport, {
          includeAll: input.includeLocations === true,
        });
            const navBanner = this.formatNavErrorBanner(resolved.tab);
            observeSection = [
              ...(navBanner ? [navBanner] : []),
              `Title: ${read.title}`,
              `Viewport: ${read.viewport.width}x${read.viewport.height}`,
              `Interactive elements (${read.elements.length}):`,
              wrapUntrusted("interactive_elements", snapshotText),
              ...(locationsText ? [wrapUntrusted("element_locations", locationsText)] : []),
              ...(read.textSnippet ? [wrapUntrusted("page_text", read.textSnippet)] : []),
            ].join("\n\n");
          }
          const navFallbackBanner = !observeSection ? this.formatNavErrorBanner(resolved.tab) : "";
          return {
            output: `${navFallbackBanner ? `${navFallbackBanner}\n` : ""}Navigated ${resolved.tab.id} to ${redactSensitiveUrlParams(resolved.tab.currentUrl)}${rate.notice ? `\nNotice: ${rate.notice}` : ""}${challengeHook.notice ? `\n${challengeHook.notice}` : ""}${observeSection ? `\n\n${observeSection}` : ""}`,
          };
        } finally {
          rate.release?.();
        }
      }

      if (name === "tab_read" || name === "tab_diff") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        if (resolved.tab.isInternalPage()) {
          return {
            output: `Tab ${resolved.tab.id} is on internal page ${resolved.tab.currentUrl}. Open or navigate to an http/https URL to inspect live web content.`,
          };
        }
        const challengeHook = await this.evaluateChallengeHook(resolved.tab, sessionId, signal, opts.toolCallId);
        if (challengeHook.paused && !challengeHook.resolvedByHuman) {
          return {
            output: challengeHook.notice || "Page challenge requires owner verification.",
            isError: true,
          };
        }
        const wantsDiff = name === "tab_diff" ? input.full !== true : input.diff === true;
        const shotMode: boolean | "auto" =
          input.includeScreenshot === true
            ? true
            : input.includeScreenshot === false
              ? false
              : name === "tab_diff"
                ? false
                : "auto";
        const navErrorBanner = this.formatNavErrorBanner(resolved.tab);
        const filterStr = typeof input.filter === "string" && input.filter.trim() ? input.filter.trim() : undefined;
        const maxDepth = typeof input.maxDepth === "number" && Number.isFinite(input.maxDepth) ? input.maxDepth : undefined;
        const compact = input.compact === true ? true : undefined;
        const selectorStr =
          typeof input.selector === "string" && input.selector.trim()
            ? input.selector.trim()
            : undefined;
        const offsetNum = typeof input.offset === "number" && input.offset > 0 ? input.offset : 0;
        const read = await resolved.tab.agentDOM.readPage(
          shotMode,
          signal,
          {
            full: input.full !== false,
            offset: offsetNum,
            ...(selectorStr ? { selector: selectorStr } : {}),
            ...(!wantsDiff && filterStr ? { filter: filterStr } : {}),
            ...(!wantsDiff && maxDepth !== undefined ? { maxDepth } : {}),
            ...(!wantsDiff && compact ? { compact } : {}),
          },
        );
        const isPartialRead = Boolean(
          selectorStr || filterStr || maxDepth !== undefined || compact || offsetNum > 0 || input.full === false,
        );
        const rawSnapshotText = read.formattedSnapshot ?? read.summaryLines.join("\n");
        const { diffOut, safeUrl, snapshotText } =
          (isPartialRead && !wantsDiff) || ((selectorStr || offsetNum > 0 || input.full === false) && wantsDiff)
            ? {
                safeUrl: redactSensitiveUrlParams(read.url),
                snapshotText: rawSnapshotText,
                diffOut: {
                  kind: "full" as const,
                  text: `URL: ${redactSensitiveUrlParams(read.url)}\nTitle: ${read.title}\nInteractive elements (${read.elements.length}):\n${rawSnapshotText || "(none)"}\nVisible page text excerpt:\n${read.textSnippet}`,
                  bytesSaved: 0,
                },
              }
            : this.syncAndFormatTabDiff(resolved.tab, read, !wantsDiff);

        this.recordTurnOriginRead(opts.turnId, safeUrl);
        if (wantsDiff) {
          if (diffOut.kind === "unchanged" && !navErrorBanner) {
            let safeOriginPath = safeUrl;
            try {
              const u = new URL(safeUrl);
              safeOriginPath = `${u.origin}${u.pathname}`;
            } catch {
              safeOriginPath = safeUrl.replace(/[\r\n<>]/g, "").slice(0, 120);
            }
            return {
              output: `URL: ${safeOriginPath}\n(page unchanged)`,
              screenshotBase64: read.screenshotBase64,
            };
          }
          const diffLines =
            filterStr || maxDepth !== undefined || compact
              ? filterSnapshotLines(diffOut.text.split("\n"), {
                  filter: filterStr,
                  maxDepth,
                  compact,
                }).join("\n")
              : diffOut.text;
          return {
            output: `${navErrorBanner ? `${navErrorBanner}\n\n` : ""}${wrapUntrusted("page_diff", diffLines)}`,
            screenshotBase64: read.screenshotBase64,
          };
        }

        const webMcpTools = resolved.tab.view?.webContents
          ? await discoverTabWebMcpTools(resolved.tab.view.webContents).catch(() => [])
          : [];
        const webMcpSection =
          webMcpTools.length > 0
            ? [
                `WebMCP Tools Available (${webMcpTools.length}) — prefer tab_webmcp_call for fast 1-step execution:`,
                wrapUntrusted("webmcp_tools", formatWebMcpPromptSummary(webMcpTools)),
              ]
            : [];

        const locationsText = formatElementLocations(read.elements, read.viewport, {
          includeAll: input.includeLocations === true,
        });
        const locationsSection = locationsText
          ? [
              `Element locations (exact visible CSS px; prefer @eN refs when clicking DOM elements):`,
              wrapUntrusted("element_locations", locationsText),
            ]
          : [];

        const body = [
          ...(navErrorBanner ? [navErrorBanner] : []),
          `URL: ${safeUrl}`,
          `Title: ${read.title}`,
          `Viewport: ${read.viewport.width}x${read.viewport.height} (CSS px; 0,0 = webpage top-left excluding browser sidebars/toolbars; screenshot matches 1:1)`,
          ...(read.autoScreenshotReason
            ? [`[Auto-screenshot attached: ${read.autoScreenshotReason}]`]
            : []),
          ...webMcpSection,
          `Interactive elements (${read.elements.length}):`,
          wrapUntrusted("interactive_elements", snapshotText),
          ...locationsSection,
          `Visible page text excerpt:`,
          wrapUntrusted("page_text", read.textSnippet),
          ...(challengeHook.notice ? [challengeHook.notice.trim()] : []),
        ].join("\n\n");
        return { output: body, screenshotBase64: read.screenshotBase64 };
      }

      if (name === "tab_webmcp_list") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        if (resolved.tab.isInternalPage() || !resolved.tab.view?.webContents) {
          return {
            output: wrapUntrusted("webmcp_tools", JSON.stringify([])),
          };
        }
        const tools = await discoverTabWebMcpTools(resolved.tab.view.webContents);
        return {
          output: wrapUntrusted("webmcp_tools", JSON.stringify(tools)),
        };
      }

      if (name === "tab_responses") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const action = String(input.action ?? "read").trim().toLowerCase();
        const pathPrefix = typeof input.pathPrefix === "string" ? input.pathPrefix.trim() : undefined;
        if (action === "start") {
          const started = await resolved.tab.agentDOM.startResponseCapture({
            pathPrefix,
            signal,
          });
          return { output: JSON.stringify(started) };
        }
        if (action === "stop") {
          const stopped = resolved.tab.agentDOM.stopResponseCapture();
          return { output: JSON.stringify(stopped) };
        }
        if (action === "read") {
          const data = resolved.tab.agentDOM.readCapturedResponses({
            pathPrefix,
            limit: typeof input.limit === "number" ? input.limit : undefined,
            clear: input.clear === true,
          });
          return { output: wrapUntrusted("tab_responses", JSON.stringify(data)) };
        }
        return {
          output: `Unsupported tab_responses action "${action}". Use start | read | stop.`,
          isError: true,
        };
      }

      if (name === "tab_find_elements") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const found = await resolved.tab.agentDOM.findElementsStructured({
          role: typeof input.role === "string" ? input.role : undefined,
          name: typeof input.name === "string" ? input.name : undefined,
          text: typeof input.text === "string" ? input.text : undefined,
          testId: typeof input.testId === "string" ? input.testId : undefined,
          selector: typeof input.selector === "string" ? input.selector : undefined,
          within: typeof input.within === "string" ? input.within : undefined,
          ...(typeof input.attrName === "string" && input.attrName.trim()
            ? {
                attr: {
                  name: input.attrName.trim(),
                  ...(input.attrValue !== undefined ? { value: String(input.attrValue) } : {}),
                },
              }
            : {}),
          exact: input.exact === true,
          limit: typeof input.limit === "number" ? input.limit : undefined,
          offset: typeof input.offset === "number" ? input.offset : undefined,
          signal,
        });
        return { output: wrapUntrusted("tab_find_elements", JSON.stringify(found)) };
      }

      if (name === "tab_copy_from") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const elementId = String(input.elementId ?? "").trim();
        if (!elementId) {
          return { output: "tab_copy_from requires `elementId` (e.g. '@e4').", isError: true };
        }
        const copied = await resolved.tab.agentDOM.copyFromElement(elementId, {
          expectedVersion:
            typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
          signal,
        });
        if (!copied.success) return { output: copied.message, isError: true };
        return {
          output: wrapUntrusted(
            "tab_copy_from",
            JSON.stringify({
              changed: copied.changed,
              text: copied.text,
              message: copied.message,
            }),
          ),
        };
      }

      if (name === "tab_webmcp_call") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        if (resolved.tab.isInternalPage() || !resolved.tab.view?.webContents) {
          return { output: "WebMCP tools are only available on live web pages.", isError: true };
        }
        const toolName = String(input.toolName ?? "").trim();
        if (!toolName) {
          return { output: "toolName is required.", isError: true };
        }
        const args =
          input.arguments && typeof input.arguments === "object" && !Array.isArray(input.arguments)
            ? (input.arguments as Record<string, unknown>)
            : {};
        const allowSubmit = input.allowSubmit === true;

        const tools = await discoverTabWebMcpTools(resolved.tab.view.webContents);
        const selected = tools.find((t) => t.name === toolName);
        if (!selected) {
          return {
            output: `WebMCP tool "${toolName}" is not currently registered on this page.`,
            isError: true,
          };
        }

        // Never trust page-supplied readOnlyHint or toolautosubmit method="get" to skip approval.
        const safeUrl = redactSensitiveUrlParams(resolved.tab.currentUrl);
        const argPreview = redactSecretText(JSON.stringify(args), this.getSecrets?.() ?? []).slice(0, 800);
        const webMcpAuth = await this.authorizeNonTabAction(
          "tab_webmcp_call",
          `Page WebMCP tool "${toolName}" on ${safeUrl} wants to run${argPreview && argPreview !== "{}" ? ` with ${argPreview}` : ""}.`,
          { url: safeUrl, toolName, arguments: args },
          { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal },
        );
        if (!webMcpAuth.approved) {
          return {
            output: `WebMCP action "${toolName}" was declined by the user.`,
            isError: true,
          };
        }
        const webMcpExfil = await this.enforceCrossOriginExfilGuard(
          opts.turnId,
          resolved.tab.currentUrl,
          "tab_webmcp_call",
          `Call WebMCP tool "${toolName}" on ${safeUrl}`,
          { sessionId, toolCallId: opts.toolCallId, signal },
        );
        if (!webMcpExfil.ok) {
          return { output: webMcpExfil.error, isError: true };
        }

        const rate = await this.rateLimiter.waitForTurn(
          resolved.tab.currentUrl,
          this.getSettings().ai.rateLimiterEnabled,
          signal,
        );
        let result: Awaited<ReturnType<typeof invokeTabWebMcpTool>>;
        try {
          result = await invokeTabWebMcpTool(
            resolved.tab.view.webContents,
            selected,
            args,
            { allowSubmit: allowSubmit || selected.autoSubmit === true },
          );
        } finally {
          rate.release();
        }
        if (result.isError) {
          return { output: result.output, isError: true };
        }
        this.recordTurnOriginRead(opts.turnId, safeUrl);
        return {
          output: wrapUntrusted(`webmcp_${toolName}`, result.output),
        };
      }

      if (name === "tab_screenshot") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        if (resolved.tab.isInternalPage()) {
          return {
            output: `Tab ${resolved.tab.id} is on internal page ${resolved.tab.currentUrl}. Open an http/https URL to capture a screenshot.`,
          };
        }
        const rawRect = input.rect as { x?: unknown; y?: unknown; width?: unknown; height?: unknown } | undefined;
        const rect =
          rawRect &&
          typeof rawRect.x === "number" &&
          typeof rawRect.y === "number" &&
          typeof rawRect.width === "number" &&
          typeof rawRect.height === "number"
            ? { x: rawRect.x, y: rawRect.y, width: rawRect.width, height: rawRect.height }
            : undefined;
        const shot = await resolved.tab.agentDOM.captureScreenshotWithHiddenFallback?.(signal, {
          ...(typeof input.selector === "string" && input.selector.trim() ? { selector: input.selector.trim() } : {}),
          ...(rect ? { rect } : {}),
          ...(input.annotate !== false ? { annotate: true } : {}),
        });
        if (!shot?.base64) {
          return { output: `Could not capture a screenshot for tab ${resolved.tab.id}.`, isError: true };
        }
        const snap = resolved.tab.getSnapshot();
        const extraParts: string[] = [];
        if (shot.cropOffset) {
          extraParts.push(
            `[Crop offset: x=${shot.cropOffset.x}, y=${shot.cropOffset.y} (${shot.width}x${shot.height} CSS px) — pass fromCrop: true with local image (x, y) or add (${shot.cropOffset.x}, ${shot.cropOffset.y}).]`,
          );
        }
        if (Array.isArray(shot.marks) && shot.marks.length > 0) {
          const markLines = shot.marks.map(
            (m) => `#${m.mark} ${m.elementId} ${m.role}${m.name ? ` ${JSON.stringify(m.name)}` : ""}: center=(${m.centerX},${m.centerY})`,
          );
          extraParts.push(
            `Set-of-Mark badges (click via tab_click({ mark })):`,
            wrapUntrusted("screenshot_marks", markLines.join("\n")),
          );
        }
        const baseHeader = `Captured ${shot.cropOffset ? "cropped " : ""}viewport screenshot of tab ${resolved.tab.id} (${snap.title || "Untitled"}, ${redactSensitiveUrlParams(snap.url)}) [${shot.width}x${shot.height} CSS px; 0,0 = ${shot.cropOffset ? "crop top-left" : "webpage top-left excluding browser sidebars/toolbars"}].`;
        this.recordTurnOriginRead(opts.turnId, snap.url);
        return {
          output: extraParts.length > 0 ? `${baseHeader}\n\n${extraParts.join("\n")}` : baseHeader,
          screenshotBase64: shot.base64,
        };
      }

      if (name === "tab_read_markdown") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const md = await resolved.tab.extractMarkdown();
        this.recordTurnOriginRead(opts.turnId, resolved.tab.currentUrl);
        return { output: wrapUntrusted("markdown", md) };
      }

      if (name === "tab_find_by_text") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const res = await resolved.tab.agentDOM.findByText(
          String(input.text || ""),
          { ignoreCase: input.ignoreCase !== false },
          signal,
        );
        const scrollNote = res.scroll
          ? ` (viewport scroll y=${res.scroll.y}/${res.scroll.maxY}px)`
          : "";
        const pagNote = res.paginationHints?.length
          ? ` Pagination controls detected: ${res.paginationHints.map((h) => JSON.stringify(h)).join(", ")}.`
          : "";
        if (res.matches.length === 0) {
          const moreHint =
            res.scroll && res.scroll.y < res.scroll.maxY
              ? " The page extends further below — try tab_scroll_until({ matchText }) or tab_scroll."
              : " Try tab_scroll_until, clicking a pagination control, or searching without punctuation/prefix.";
          return {
            output: `No matches found in currently loaded DOM${scrollNote}.${pagNote}${moreHint}`,
          };
        }
        const metaLine = scrollNote || pagNote ? `\n\nDOM state${scrollNote}.${pagNote}` : "";
        return {
          output:
            wrapUntrusted(
              "text_matches",
              res.matches
                .map((m) => `L${m.index}${m.matchKind ? ` [${m.matchKind}]` : ""}: ${m.context}`)
                .join("\n"),
            ) + metaLine,
        };
      }

      if (name === "tab_click") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const canUseCache = !isIncognitoWorkspace(resolved.tab.workspaceId);
        const explicitIntent =
          typeof input.intent === "string" && input.intent.trim() ? input.intent.trim() : "";
        let markBadgeNote = "";
        let workingInput: Record<string, unknown> = { ...input };

        if (typeof input.mark === "number") {
          const markEntry = resolved.tab.agentDOM.getScreenshotMark?.(input.mark);
          if (!markEntry) {
            return {
              output: `Screenshot mark #${input.mark} is not present. Run tab_screenshot({ annotate: true }) first.`,
              isError: true,
            };
          }
          markBadgeNote = ` [mark #${markEntry.mark}]`;
          if (markEntry.elementId.startsWith("@e") && resolved.tab.agentDOM.getRef?.(markEntry.elementId)) {
            workingInput = { ...workingInput, elementId: markEntry.elementId };
          } else {
            workingInput = { ...workingInput, x: markEntry.centerX, y: markEntry.centerY };
          }
        } else if (
          input.fromCrop === true &&
          typeof input.x === "number" &&
          typeof input.y === "number"
        ) {
          const crop = resolved.tab.agentDOM.getLastScreenshotCrop?.();
          if (!crop) {
            return {
              output: "fromCrop=true requires a previous cropped tab_screenshot.",
              isError: true,
            };
          }
          workingInput = { ...workingInput, x: input.x + crop.x, y: input.y + crop.y };
        }

        const hasTargetRef =
          (typeof workingInput.elementId === "string" && workingInput.elementId.trim().length > 0) ||
          (typeof workingInput.role === "string" && typeof workingInput.name === "string");
        if (
          hasTargetRef &&
          typeof input.mark !== "number" &&
          (typeof workingInput.x === "number" || typeof workingInput.y === "number")
        ) {
          return { output: "Choose an accessible target or coordinates, not both.", isError: true };
        }

        const hasExplicitLocator =
          hasTargetRef ||
          (typeof workingInput.text === "string" && workingInput.text.trim().length > 0) ||
          (typeof workingInput.selector === "string" && workingInput.selector.trim().length > 0) ||
          (typeof workingInput.x === "number" && typeof workingInput.y === "number");

        let cacheNote = "";
        let cachedEntry =
          canUseCache && explicitIntent && !hasTargetRef && typeof workingInput.x !== "number"
            ? this.actionCache.get(resolved.tab.currentUrl, explicitIntent, "click")
            : null;

        let target: { elementId?: string; x?: number; y?: number; selector?: string; label?: string };
        let usedCached = false;
        if (cachedEntry) {
          try {
            const cachedInput: Record<string, unknown> = cachedEntry.selector
              ? { selector: cachedEntry.selector }
              : { role: cachedEntry.role ?? "clickable", name: cachedEntry.name ?? "" };
            target = await resolveFlexibleTabTarget(resolved.tab, cachedInput, signal);
            usedCached = true;
          } catch (err) {
            this.actionCache.recordOutcome(cachedEntry.id, false);
            if (!hasExplicitLocator) {
              throw new BrowserTargetChangedError(
                `Cached action locator for intent ${JSON.stringify(explicitIntent)} is stale (${err instanceof Error ? err.message : String(err)}). Re-read with tab_read and retry with updated target + same intent to heal.`,
              );
            }
            // Self-heal: refresh AX tree without screenshot and re-resolve caller's fallback locator
            await resolved.tab.agentDOM.readPage(false, signal).catch(() => null);
            target = await resolveFlexibleTabTarget(resolved.tab, workingInput, signal);
            cacheNote = " [Action cache healed]";
          }
        } else {
          target = await resolveFlexibleTabTarget(resolved.tab, workingInput, signal);
        }

        const button =
          input.button === "right" || input.button === "middle" ? input.button : "left";
        const clickCount =
          typeof input.clickCount === "number" && Number.isFinite(input.clickCount)
            ? Math.max(1, Math.min(3, Math.round(input.clickCount)))
            : input.doubleClick
              ? 2
              : 1;
        const modifiers = parseModifierFlags(
          Array.isArray(input.modifierKeys) ? (input.modifierKeys as string[]) : undefined,
        );
        const offsetX = typeof input.offsetX === "number" ? input.offsetX : 0;
        const offsetY = typeof input.offsetY === "number" ? input.offsetY : 0;
        const clickHandleStart = this.approvalExecStorage.getStore()?.handles.length ?? 0;
        const commit = await this.verifyCommit(
          resolved.tab,
          {
            action: "click",
            selector: target.elementId ?? target.selector,
            ...(typeof target.x === "number" ? { x: target.x + offsetX } : {}),
            ...(typeof target.y === "number" ? { y: target.y + offsetY } : {}),
          },
          sessionId,
          false,
          { turnId: opts.turnId, toolCallId: opts.toolCallId, signal },
        );
        if (!commit.approved) {
          return { output: String(commit.output), isError: true };
        }
        const expectedVersion =
          typeof input.expectedVersion === "number" ? input.expectedVersion : undefined;
        const urlBeforeClick = resolved.tab.currentUrl;
        const tabIdsBefore = new Set(
          (typeof this.tabPool.listTabs === "function" ? this.tabPool.listTabs() : []).map((t) => t.id),
        );
        let clickRes: { success: boolean; message: string };
        try {
          clickRes = target.elementId
            ? await resolved.tab.agentDOM.clickElement(target.elementId, {
                button,
                clickCount,
                modifiers,
                offsetX,
                offsetY,
                expectedVersion,
                signal,
              })
            : await resolved.tab.agentDOM.clickAtAbsolute(
                Number(target.x) + offsetX,
                Number(target.y) + offsetY,
                { button, clickCount, modifiers, signal },
              );
        } catch (err) {
          if (usedCached && cachedEntry) {
            // Settle target A's approval handle immediately with target A's own error before healing to target B.
            const storeA = this.approvalExecStorage.getStore();
            if (storeA) {
              const handlesA = storeA.handles.splice(clickHandleStart);
              const errANotRun =
                Boolean((err as { notRun?: boolean } | null)?.notRun) ||
                err instanceof BrowserTargetChangedError;
              for (const h of handlesA) {
                await h.fail(err, errANotRun).catch(() => {});
              }
            }
            this.actionCache.recordOutcome(cachedEntry.id, false);
            if (!hasExplicitLocator) throw err;
            await resolved.tab.agentDOM.readPage(false, signal).catch(() => null);
            target = await resolveFlexibleTabTarget(resolved.tab, workingInput, signal);
            const healedCommit = await this.verifyCommit(
              resolved.tab,
              {
                action: "click",
                selector: target.elementId ?? target.selector,
                ...(typeof target.x === "number" ? { x: target.x + offsetX } : {}),
                ...(typeof target.y === "number" ? { y: target.y + offsetY } : {}),
              },
              sessionId,
              false,
              { turnId: opts.turnId, toolCallId: opts.toolCallId, signal },
            );
            if (!healedCommit.approved) {
              return { output: String(healedCommit.output), isError: true };
            }
            usedCached = false;
            cacheNote = " [Action cache healed]";
            clickRes = target.elementId
              ? await resolved.tab.agentDOM.clickElement(target.elementId, {
                  button,
                  clickCount,
                  modifiers,
                  offsetX,
                  offsetY,
                  expectedVersion,
                  signal,
                })
              : await resolved.tab.agentDOM.clickAtAbsolute(
                  Number(target.x) + offsetX,
                  Number(target.y) + offsetY,
                  { button, clickCount, modifiers, signal },
                );
          } else {
            throw err;
          }
        }
        if (clickRes.success && canUseCache) {
          if (usedCached && cachedEntry) {
            this.actionCache.recordOutcome(cachedEntry.id, true);
            cacheNote = " [Action cache hit]";
          } else {
            const refEntry = target.elementId ? resolved.tab.agentDOM.getRef?.(target.elementId) : undefined;
            const roleToSave = refEntry?.role || (typeof workingInput.role === "string" ? workingInput.role : undefined);
            const nameToSave = refEntry?.name || (typeof workingInput.name === "string" ? workingInput.name : target.label);
            const selectorToSave =
              target.selector || (typeof workingInput.selector === "string" ? workingInput.selector : undefined);
            const intentToSave =
              explicitIntent ||
              (selectorToSave ? selectorToSave : roleToSave && nameToSave ? `${roleToSave}:${nameToSave}` : "");
            if (intentToSave && (selectorToSave || roleToSave || nameToSave) && !refEntry?.isSensitive) {
              this.actionCache.save({
                url: resolved.tab.currentUrl,
                intent: intentToSave,
                actionKind: "click" satisfies CachedActionKind,
                role: roleToSave,
                name: nameToSave,
                selector: selectorToSave,
                frameId: refEntry?.frameId,
              });
            }
          }
        }
        const coordNote =
          !target.elementId &&
          typeof input.mark !== "number" &&
          typeof workingInput.x === "number" &&
          typeof workingInput.y === "number"
            ? await buildCoordContextNote(
                resolved.tab,
                { x: Number(target.x) + offsetX, y: Number(target.y) + offsetY },
                signal,
              )
            : "";
        const spawnedNotes = clickRes.success && typeof this.tabPool.listTabs === "function"
          ? this.tabPool
              .listTabs()
              .filter(
                (t) =>
                  !tabIdsBefore.has(t.id) &&
                  t.workspaceId === resolved.tab.workspaceId &&
                  !this.keepOutStore?.isBlocked(t.currentUrl),
              )
              .map((t) => `Opened new tab ${t.id}: ${redactSensitiveUrlParams(t.currentUrl)}`)
          : [];
        const spawnedSuffix = spawnedNotes.length ? `\n${spawnedNotes.join("\n")}` : "";
        const dialogOpened = clickRes.message.includes("[Dialog opened:");
        if (clickRes.success && !dialogOpened && !resolved.tab.isInternalPage()) {
          const challengeHook = await this.evaluateChallengeHook(
            resolved.tab,
            sessionId,
            signal,
            opts.toolCallId,
          );
          if (challengeHook.paused && !challengeHook.resolvedByHuman) {
            return {
              output: challengeHook.notice || "Page challenge requires owner verification.",
              isError: true,
            };
          }
          const observeMode: "none" | "diff" | "auto" =
            input.observe === false || input.observe === "false"
              ? "none"
              : input.observe === true || input.observe === "true" || input.observe === "diff"
                ? "diff"
                : "auto";
          if (observeMode !== "none" && typeof resolved.tab.agentDOM?.readPage === "function") {
            const settle = await resolved.tab.agentDOM
              .waitForClickSettle?.(
                urlBeforeClick,
                observeMode === "auto" ? { maxWaitMs: 1_200, quietMs: 65, signal } : { signal },
              )
              .catch(() => undefined);
            const urlChanged =
              resolved.tab.currentUrl !== urlBeforeClick || Boolean(settle?.navigated);
            const shouldRead =
              observeMode === "diff" || urlChanged || Boolean(settle?.domMutated);
            if (shouldRead) {
              const read = await resolved.tab.agentDOM.readPage("auto", signal, { full: false });
              const { diffOut } = this.syncAndFormatTabDiff(resolved.tab, read, false);
              const updatingNote = settle?.stillUpdating
                ? "\n[Page is still actively animating/updating — if expected controls have not appeared yet, wait briefly with tab_wait before acting.]"
                : "";
              const autoShotNote =
                read.screenshotBase64 && read.autoScreenshotReason
                  ? `\n[Auto-screenshot attached: ${read.autoScreenshotReason}]`
                  : "";
              return {
                output: `${clickRes.message}${markBadgeNote}${cacheNote}${coordNote}${spawnedSuffix}${challengeHook.notice ? `\n${challengeHook.notice}` : ""}${updatingNote}${autoShotNote}\n\n${wrapUntrusted("page_diff", diffOut.text)}`,
                ...(read.screenshotBase64 ? { screenshotBase64: read.screenshotBase64 } : {}),
              };
            }
          }
          if (challengeHook.notice || spawnedSuffix) {
            return { output: `${clickRes.message}${markBadgeNote}${cacheNote}${coordNote}${spawnedSuffix}${challengeHook.notice ?? ""}` };
          }
        }
        return { output: `${clickRes.message}${markBadgeNote}${cacheNote}${coordNote}${spawnedSuffix}`, isError: !clickRes.success };
      }

      if (name === "tab_hover") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const target = await resolveFlexibleTabTarget(resolved.tab, input, signal);
        const res = await resolved.tab.agentDOM.hoverElement(
          {
            elementId: target.elementId,
            expectedVersion:
              typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
            x: target.x,
            y: target.y,
          },
          signal,
        );
        const coordNote =
          !target.elementId && typeof input.x === "number" && typeof input.y === "number"
            ? await buildCoordContextNote(
                resolved.tab,
                { x: Number(target.x), y: Number(target.y) },
                signal,
              )
            : "";
        return { output: `${res.message}${coordNote}`, isError: !res.success };
      }

      if (name === "tab_mouse") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const action = String(input.action || "click") as
          | "move"
          | "down"
          | "up"
          | "click"
          | "dblclick"
          | "triple_click"
          | "right_click"
          | "middle_click"
          | "drag"
          | "wheel";
        const hasExplicitCoords = typeof input.x === "number" && typeof input.y === "number";
        const hasLocator =
          typeof input.elementId === "string" ||
          typeof input.text === "string" ||
          typeof input.selector === "string" ||
          (typeof input.role === "string" && typeof input.name === "string");
        let px = typeof input.x === "number" ? input.x : 0;
        let py = typeof input.y === "number" ? input.y : 0;
        let resolvedSel: string | undefined;
        if (!hasExplicitCoords && hasLocator) {
          const t = await resolveFlexibleTabTarget(resolved.tab, input, signal);
          resolvedSel = t.elementId ?? t.selector;
          if (t.elementId) {
            const liveBox = await resolved.tab.agentDOM
              .resolveElementBox?.(
                t.elementId,
                signal,
                typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
              )
              .catch(() => null);
            const entry = resolved.tab.agentDOM.getRef?.(t.elementId);
            const cb = liveBox ?? entry?.controlBox;
            if (cb && cb.width > 0 && cb.height > 0) {
              px = Math.round(cb.x + cb.width / 2);
              py = Math.round(cb.y + cb.height / 2);
            } else {
              const box = await resolved.tab.agentDOM
                .locateLiveTarget(
                  { selector: undefined, text: entry?.name },
                  signal,
                )
                .catch(() => null);
              if (box?.found) {
                px = box.x;
                py = box.y;
              }
            }
          } else if (typeof t.x === "number" && typeof t.y === "number") {
            px = t.x;
            py = t.y;
          }
        }
        let toX = typeof input.toX === "number" ? input.toX : px;
        let toY = typeof input.toY === "number" ? input.toY : py;
        if (action === "drag" && typeof input.targetElementId === "string" && input.targetElementId.trim()) {
          const tgtRef = resolveToolElementRef(resolved.tab, input, true);
          const tgtBox = tgtRef
            ? await resolved.tab.agentDOM.resolveElementBox?.(tgtRef, signal).catch(() => null)
            : null;
          const tgtEntry = tgtRef ? resolved.tab.agentDOM.getRef?.(tgtRef) : undefined;
          const tgtCb = tgtBox ?? tgtEntry?.controlBox;
          if (tgtCb && tgtCb.width > 0 && tgtCb.height > 0) {
            toX = Math.round(tgtCb.x + tgtCb.width / 2);
            toY = Math.round(tgtCb.y + tgtCb.height / 2);
          }
        }

        const isCommitAction = action !== "move" && action !== "wheel";
        if (isCommitAction) {
        const commit = await this.verifyCommit(
            resolved.tab,
            {
              action: action === "drag" ? "drag" : "click",
              selector: resolvedSel,
              x: px,
              y: py,
            },
            sessionId,
            false,
            { turnId: opts.turnId, toolCallId: opts.toolCallId, signal },
          );
          if (!commit.approved) {
            return { output: String(commit.output), isError: true };
          }
        }
        const modifiers = parseModifierFlags(
          Array.isArray(input.modifierKeys) ? (input.modifierKeys as string[]) : undefined,
        );
        const res = await resolved.tab.agentDOM.performMouseAction({
          action,
          x: px,
          y: py,
          toX,
          toY,
          button:
            input.button === "right" || input.button === "middle" ? input.button : "left",
          modifiers,
          deltaX: typeof input.deltaX === "number" ? input.deltaX : undefined,
          deltaY: typeof input.deltaY === "number" ? input.deltaY : undefined,
          steps: typeof input.steps === "number" ? input.steps : undefined,
          signal,
        });
        const coordNote =
          hasExplicitCoords && !resolvedSel
            ? await buildCoordContextNote(resolved.tab, { x: px, y: py }, signal)
            : "";
        return { output: `${res.message}${coordNote}`, isError: !res.success };
      }

      if (name === "tab_type") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const canUseCache = !isIncognitoWorkspace(resolved.tab.workspaceId);
        const explicitIntent =
          typeof input.intent === "string" && input.intent.trim() ? input.intent.trim() : "";
        let workingInput: Record<string, unknown> = { ...input };
        if (
          input.fromCrop === true &&
          typeof input.x === "number" &&
          typeof input.y === "number"
        ) {
          const crop = resolved.tab.agentDOM.getLastScreenshotCrop?.();
          if (!crop) {
            return {
              output: "fromCrop=true requires a previous cropped tab_screenshot.",
              isError: true,
            };
          }
          workingInput = { ...workingInput, x: input.x + crop.x, y: input.y + crop.y };
        }
        const hasAnyTarget =
          (typeof workingInput.elementId === "string" && workingInput.elementId.trim().length > 0) ||
          (typeof workingInput.role === "string" && workingInput.role.trim().length > 0) ||
          (typeof workingInput.textTarget === "string" && workingInput.textTarget.trim().length > 0) ||
          (typeof workingInput.selector === "string" && workingInput.selector.trim().length > 0) ||
          (typeof workingInput.x === "number" && typeof workingInput.y === "number");
        const cachedEntry =
          canUseCache && explicitIntent && !workingInput.elementId && typeof workingInput.x !== "number"
            ? this.actionCache.get(resolved.tab.currentUrl, explicitIntent, "type")
            : null;
        let cacheNote = "";
        let usedCached = false;
        let target: { elementId?: string; x?: number; y?: number; selector?: string; label?: string } = {};
        if (cachedEntry) {
          try {
            const cachedInput: Record<string, unknown> = cachedEntry.selector
              ? { selector: cachedEntry.selector }
              : { role: cachedEntry.role ?? "textbox", name: cachedEntry.name ?? "" };
            target = await resolveFlexibleTabTarget(resolved.tab, cachedInput, signal, { textField: "textTarget" });
            usedCached = true;
          } catch (err) {
            this.actionCache.recordOutcome(cachedEntry.id, false);
            if (!hasAnyTarget) {
              throw new BrowserTargetChangedError(
                `Cached input locator for intent ${JSON.stringify(explicitIntent)} is stale (${err instanceof Error ? err.message : String(err)}). Re-read with tab_read and retry with updated target + same intent to heal.`,
              );
            }
            await resolved.tab.agentDOM.readPage(false, signal).catch(() => null);
            target = await resolveFlexibleTabTarget(resolved.tab, workingInput, signal, { textField: "textTarget" });
            cacheNote = " [Action cache healed]";
          }
        } else if (hasAnyTarget) {
          target = await resolveFlexibleTabTarget(resolved.tab, workingInput, signal, { textField: "textTarget" });
        }
        const text = String(input.text ?? "");
        const submit = Boolean(input.submit);
        const commit = await this.verifyCommit(
          resolved.tab,
          {
            action: "type",
            selector: target.elementId ?? target.selector,
            ...(typeof target.x === "number" ? { x: target.x } : {}),
            ...(typeof target.y === "number" ? { y: target.y } : {}),
            text: submit ? `${text}\n` : text,
          },
          sessionId,
          false,
          { turnId: opts.turnId, toolCallId: opts.toolCallId, signal },
        );
        if (!commit.approved) {
          return { output: String(commit.output), isError: true };
        }
        const res = await resolved.tab.agentDOM.typeText(text, {
          elementId: target.elementId,
          x: target.x,
          y: target.y,
          expectedVersion:
            typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
          replace: Boolean(input.replace),
          humanLike: typeof input.humanLike === "boolean" ? input.humanLike : true,
          autoFastCodeEditor: typeof input.humanLike !== "boolean",
          delayMs: typeof input.delayMs === "number" ? input.delayMs : undefined,
          submit,
          signal,
        });
        if (res.success) {
          const targetEntry =
            target.elementId
              ? resolved.tab.agentDOM.getRef?.(target.elementId)
              : undefined;
          const typedSensitive = Boolean(
            targetEntry?.isSensitive || (res as { isSensitive?: boolean }).isSensitive,
          );
          this.recordTypedInput(
            resolved.tab,
            input.replace ? "fill" : "type",
            text,
            typedSensitive,
          );
          if (canUseCache && !typedSensitive) {
            if (usedCached && cachedEntry) {
              this.actionCache.recordOutcome(cachedEntry.id, true);
              cacheNote = " [Action cache hit]";
            } else if (hasAnyTarget) {
              const roleToSave = targetEntry?.role || (typeof workingInput.role === "string" ? workingInput.role : undefined);
              const nameToSave = targetEntry?.name || (typeof workingInput.name === "string" ? workingInput.name : target.label);
              const selectorToSave =
                target.selector || (typeof workingInput.selector === "string" ? workingInput.selector : undefined);
              const intentToSave =
                explicitIntent ||
                (selectorToSave ? selectorToSave : roleToSave && nameToSave ? `${roleToSave}:${nameToSave}` : "");
              if (intentToSave && (selectorToSave || roleToSave || nameToSave)) {
                this.actionCache.save({
                  url: resolved.tab.currentUrl,
                  intent: intentToSave,
                  actionKind: "type" satisfies CachedActionKind,
                  role: roleToSave,
                  name: nameToSave,
                  selector: selectorToSave,
                  frameId: targetEntry?.frameId,
                });
              }
            }
          }
        } else if (usedCached && cachedEntry) {
          this.actionCache.recordOutcome(cachedEntry.id, false);
        }
        if (res.success && input.observe === true && !resolved.tab.isInternalPage()) {
          const read = await resolved.tab.agentDOM.readPage(false, signal, { full: false });
          const { diffOut } = this.syncAndFormatTabDiff(resolved.tab, read, false);
          return {
            output: `${res.message}${cacheNote}\n\n${wrapUntrusted("page_diff", diffOut.text)}`,
          };
        }
        return { output: `${res.message}${cacheNote}`, isError: !res.success };
      }

      if (name === "tab_edit_text") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const action = String(input.action || "") as
          | "select_all"
          | "select_range"
          | "copy"
          | "cut"
          | "paste"
          | "delete"
          | "clear"
          | "replace_selection";
        const elementId = resolveToolElementRef(resolved.tab, input);
        const mutating = ["cut", "paste", "delete", "clear", "replace_selection"].includes(action);
        if (mutating) {
        const commit = await this.verifyCommit(
            resolved.tab,
            { action: "type", selector: elementId, text: String(input.text ?? action) },
            sessionId,
            false,
            { turnId: opts.turnId, toolCallId: opts.toolCallId, signal },
          );
          if (!commit.approved) {
            return { output: String(commit.output), isError: true };
          }
        }
        const res = await resolved.tab.agentDOM.editText(action, {
          elementId,
          text: typeof input.text === "string" ? input.text : undefined,
          startOffset: typeof input.startOffset === "number" ? input.startOffset : undefined,
          endOffset: typeof input.endOffset === "number" ? input.endOffset : undefined,
          expectedVersion:
            typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
          signal,
        });
        return {
          output: res.text ? `${res.message}\nText: ${res.text}` : res.message,
          isError: !res.success,
        };
      }

      if (name === "tab_select") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const elementId = resolveToolElementRef(resolved.tab, input);
        if (!elementId) return { output: "Provide elementId or an exact accessible role and name.", isError: true };
        const commit = await this.verifyCommit(
          resolved.tab,
          {
            action: "select",
            selector: elementId,
            option: String(input.option ?? ""),
          },
          sessionId,
          false,
          { turnId: opts.turnId, toolCallId: opts.toolCallId, signal },
        );
        if (!commit.approved) {
          return { output: String(commit.output), isError: true };
        }
        const res = await resolved.tab.agentDOM.selectOption(
          elementId,
          String(input.option ?? ""),
          signal,
          typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
        );
        if (res.success) {
          this.recordTypedInput(resolved.tab, "select", String(input.option ?? ""));
        }
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_press_key") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const elementId = resolveToolElementRef(resolved.tab, input);
        const key = String(input.key || "");
        const commit = await this.verifyCommit(
          resolved.tab,
          {
            action: "press",
            key,
            selector: elementId,
          },
          sessionId,
          false,
          { turnId: opts.turnId, toolCallId: opts.toolCallId, signal },
        );
        if (!commit.approved) {
          return { output: String(commit.output), isError: true };
        }
        const modMask =
          (typeof input.modifiers === "number" ? input.modifiers : 0) |
          parseModifierFlags(Array.isArray(input.modifierKeys) ? (input.modifierKeys as string[]) : undefined);
        const res = await resolved.tab.agentDOM.pressKey(key, {
          modifiers: modMask || undefined,
          action:
            input.action === "down" || input.action === "up" ? input.action : "press",
          repeat: typeof input.repeat === "number" ? input.repeat : undefined,
          elementId,
          expectedVersion:
            typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
          signal,
        });
        if (res.success) {
          this.recordTypedInput(resolved.tab, "press", key);
          if (key === "Enter" && !resolved.tab.isInternalPage()) {
            const challengeHook = await this.evaluateChallengeHook(
              resolved.tab,
              sessionId,
              signal,
              opts.toolCallId,
            );
            if (challengeHook.paused && !challengeHook.resolvedByHuman) {
              return {
                output: challengeHook.notice || "Page challenge requires owner verification.",
                isError: true,
              };
            }
            if (challengeHook.notice) {
              return { output: `${res.message}${challengeHook.notice}` };
            }
          }
        }
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_check") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const desired = Boolean(input.checked);
        const elementId = resolveToolElementRef(resolved.tab, input);
        if (!elementId) return { output: "Provide elementId or an exact accessible role and name.", isError: true };
        const commit = await this.verifyCommit(
          resolved.tab,
          { action: desired ? "check" : "uncheck", selector: elementId },
          sessionId,
          false,
          { turnId: opts.turnId, toolCallId: opts.toolCallId, signal },
        );
        if (!commit.approved) {
          return { output: String(commit.output), isError: true };
        }
        const res = await resolved.tab.agentDOM.checkCheckbox(elementId, desired, {
          expectedVersion:
            typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
          signal,
        });
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_drag") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const elementId = resolveToolElementRef(resolved.tab, input);
        const targetElementId = resolveToolElementRef(resolved.tab, input, true);
        if (!elementId || !targetElementId) {
          return { output: "Provide accessible target refs or role and name pairs for both drag ends.", isError: true };
        }
        const commit = await this.verifyCommit(
          resolved.tab,
          { action: "drag", selector: elementId, targetSelector: targetElementId },
          sessionId,
          false,
          { turnId: opts.turnId, toolCallId: opts.toolCallId, signal },
        );
        if (!commit.approved) {
          return { output: String(commit.output), isError: true };
        }
        const res = await resolved.tab.agentDOM.dragElement(elementId, targetElementId, {
          expectedVersion:
            typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
          signal,
        });
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_interact_element") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const gesture = String(input.gesture || "click") as Parameters<
          typeof resolved.tab.agentDOM.interactWithElement
        >[0]["gesture"];
        const targetKind =
          input.targetKind === "scrollbar" || input.targetKind === "slider" || input.targetKind === "element"
            ? input.targetKind
            : undefined;
        let resolvedElId: string | undefined;
        let resolvedX = typeof input.x === "number" ? input.x : undefined;
        let resolvedY = typeof input.y === "number" ? input.y : undefined;
        const selector =
          typeof input.selector === "string" && input.selector.trim() ? input.selector.trim() : undefined;
        const text = typeof input.text === "string" && input.text.trim() ? input.text.trim() : undefined;

        const hasRefInput =
          (typeof input.elementId === "string" && input.elementId.trim().length > 0) ||
          (typeof input.role === "string" && typeof input.name === "string");
        if (hasRefInput) {
          const flex = await resolveFlexibleTabTarget(resolved.tab, input, signal);
          resolvedElId = flex.elementId;
          if (resolvedX === undefined && typeof flex.x === "number") resolvedX = flex.x;
          if (resolvedY === undefined && typeof flex.y === "number") resolvedY = flex.y;
        }

        const isScrollOnlyGesture =
          (gesture === "drag_to_percent" || gesture === "double_click_and_drag" || gesture === "press_and_drag") &&
          targetKind === "scrollbar";
        if (!isScrollOnlyGesture) {
        const commit = await this.verifyCommit(
            resolved.tab,
            {
              action: gesture.includes("drag") ? "drag" : "click",
              selector: resolvedElId ?? selector,
              ...(resolvedX !== undefined ? { x: resolvedX } : {}),
              ...(resolvedY !== undefined ? { y: resolvedY } : {}),
            },
            sessionId,
            false,
            { turnId: opts.turnId, toolCallId: opts.toolCallId, signal },
          );
          if (!commit.approved) {
            return { output: String(commit.output), isError: true };
          }
        }

        const modifiers = parseModifierFlags(
          Array.isArray(input.modifierKeys) ? (input.modifierKeys as string[]) : undefined,
        );
        const res = await resolved.tab.agentDOM.interactWithElement({
          gesture,
          targetKind,
          elementId: resolvedElId,
          selector,
          text,
          x: resolvedX,
          y: resolvedY,
          targetElementId:
            typeof input.targetElementId === "string" && input.targetElementId.trim()
              ? input.targetElementId.trim()
              : undefined,
          toX: typeof input.toX === "number" ? input.toX : undefined,
          toY: typeof input.toY === "number" ? input.toY : undefined,
          dragByX: typeof input.dragByX === "number" ? input.dragByX : undefined,
          dragByY: typeof input.dragByY === "number" ? input.dragByY : undefined,
          toPercent: typeof input.toPercent === "number" ? input.toPercent : undefined,
          axis: input.axis === "horizontal" ? "horizontal" : input.axis === "vertical" ? "vertical" : undefined,
          holdMs: typeof input.holdMs === "number" ? input.holdMs : undefined,
          modifiers,
          steps: typeof input.steps === "number" ? input.steps : undefined,
          expectedVersion:
            typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
          signal,
        });
        if (res.success && input.observe === true && !resolved.tab.isInternalPage()) {
          const read = await resolved.tab.agentDOM.readPage(false, signal, { full: false });
          const { diffOut } = this.syncAndFormatTabDiff(resolved.tab, read, false);
          return {
            output: `${res.message}\n\n${wrapUntrusted("page_diff", diffOut.text)}`,
          };
        }
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_scroll_until") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const elementId = resolveToolElementRef(resolved.tab, input);
        const res = await resolved.tab.agentDOM.scrollUntil({
          matchText: typeof input.matchText === "string" ? input.matchText : undefined,
          extractUntilText:
            typeof input.extractUntilText === "string" ? input.extractUntilText : undefined,
          startPercent: typeof input.startPercent === "number" ? input.startPercent : undefined,
          direction:
            input.direction === "up" ||
            input.direction === "down" ||
            input.direction === "left" ||
            input.direction === "right"
              ? input.direction
              : undefined,
          stepPx: typeof input.stepPx === "number" ? input.stepPx : undefined,
          maxScrolls: typeof input.maxScrolls === "number" ? input.maxScrolls : undefined,
          useScrollbarDrag: Boolean(input.useScrollbarDrag),
          elementId,
          selector:
            typeof input.selector === "string" && input.selector.trim()
              ? input.selector.trim()
              : undefined,
          caseSensitive: Boolean(input.caseSensitive),
          signal,
        });
        return {
          output: res.extractedText
            ? `${res.message}\n\n${wrapUntrusted("document_excerpt", res.extractedText)}`
            : res.message,
          isError: !res.success,
        };
      }

      if (name === "tab_download") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const rawUrl = typeof input.url === "string" ? input.url.trim() : "";
        const elementRef =
          resolveToolElementRef(resolved.tab, {
            elementId: input.elementId,
            role: input.linkRole,
            name: input.linkName,
            index: input.linkIndex,
            expectedVersion: input.expectedVersion,
          }) ?? "";
        const wantedName = typeof input.name === "string" ? input.name.trim() : undefined;
        if (rawUrl && elementRef) {
          return { output: "Choose either a download url or a link target, not both.", isError: true };
        }

        let targetUrl = rawUrl;
        if (!targetUrl && !elementRef) {
          const wc = resolved.tab.view?.webContents;
          const contentType =
            wc && !wc.isDestroyed()
              ? await wc.executeJavaScript("document.contentType").catch(() => "")
              : "";
          if (contentType === "application/pdf") targetUrl = resolved.tab.currentUrl;
          else {
            return {
              output: "Provide a url or accessible link target, or open a PDF in the tab first.",
              isError: true,
            };
          }
        }
        if (!targetUrl && elementRef) {
          const href = await resolved.tab.agentDOM.resolveLinkHref?.(elementRef, signal);
          if (href) {
            try {
              targetUrl = new URL(href, resolved.tab.currentUrl).href;
            } catch {
              targetUrl = href;
            }
          } else {
        const commit = await this.verifyCommit(
              resolved.tab,
              { action: "click", selector: elementRef },
              sessionId,
              false,
              { turnId: opts.turnId, toolCallId: opts.toolCallId, signal },
            );
            if (!commit.approved) {
              return { output: String(commit.output), isError: true };
            }
            const wc = resolved.tab.view?.webContents;
            const sessionEmitter = wc && !wc.isDestroyed() ? wc.session : undefined;
            const canCaptureDownload =
              sessionEmitter &&
              (typeof (sessionEmitter as { prependListener?: unknown }).prependListener === "function" ||
                typeof sessionEmitter.on === "function");
            if (!canCaptureDownload) {
              return {
                output: "The browser session cannot capture native download events for this control.",
                isError: true,
              };
            }
            const staging = await this.downloadQuarantine.allocateStagingFile();
            type DownloadEventItem = Parameters<typeof waitForElectronDownloadItem>[0] & {
              setSavePath?: (savePath: string) => void;
              __vzQuarantineClaimed?: boolean;
            };
            let cleanupWait = () => {};
            const itemPromise = new Promise<DownloadEventItem>((resolveItem, rejectItem) => {
              let settled = false;
              const finish = (err?: Error, item?: DownloadEventItem) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                if (typeof sessionEmitter.off === "function") {
                  sessionEmitter.off("will-download", onWillDownload as never);
                } else if (typeof sessionEmitter.removeListener === "function") {
                  sessionEmitter.removeListener("will-download", onWillDownload as never);
                }
                if (err) rejectItem(err);
                else resolveItem(item!);
              };
              const onAbort = () => {
                finish(new DOMException("Download wait aborted", "AbortError") as Error);
              };
              const onWillDownload = (
                _ev: unknown,
                item: DownloadEventItem,
                itemWc?: WebContents,
              ) => {
                if (itemWc && wc && itemWc !== wc) return;
                item.__vzQuarantineClaimed = true;
                try {
                  if (!item.getSavePath?.()) {
                    item.setSavePath?.(staging.filePath);
                  }
                } catch {
                  // Ignore if test mock sets save path independently
                }
                finish(undefined, item);
              };
              const timer = setTimeout(() => {
                finish(new Error("Clicked download control did not start a browser download within 8000ms."));
              }, 8_000);
              cleanupWait = () => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                if (typeof sessionEmitter.off === "function") {
                  sessionEmitter.off("will-download", onWillDownload as never);
                } else if (typeof sessionEmitter.removeListener === "function") {
                  sessionEmitter.removeListener("will-download", onWillDownload as never);
                }
              };
              signal?.addEventListener("abort", onAbort, { once: true });
              if (
                typeof (sessionEmitter as unknown as { prependListener?: unknown }).prependListener === "function"
              ) {
                (
                  sessionEmitter as unknown as {
                    prependListener: (ev: string, fn: (...a: unknown[]) => void) => unknown;
                  }
                ).prependListener("will-download", onWillDownload as never);
              } else {
                sessionEmitter.on("will-download", onWillDownload as never);
              }
            });
            try {
              const clicked = await resolved.tab.agentDOM.clickElement(elementRef, { signal });
              if (!clicked.success) {
                cleanupWait();
                void itemPromise.catch(() => {});
                return { output: clicked.message, isError: true };
              }
              const dlItem = await itemPromise;
              const assertDownloadUrlAllowed = (raw: string) => {
                let checkUrl = raw.trim();
                for (let i = 0; i < 4; i += 1) {
                  if (/^(?:blob|view-source):/i.test(checkUrl)) {
                    checkUrl = checkUrl.replace(/^(?:blob|view-source):/i, "");
                  } else {
                    break;
                  }
                }
                if (!checkUrl || /^data:/i.test(checkUrl)) {
                  throw new Error("Data URI downloads are blocked for agent actions.");
                }
                const check = assertSafeUrlForLLM(checkUrl);
                if (!check.ok) {
                  throw new Error(check.reason || "Blocked unsafe download URL.");
                }
                if (isLiteralPrivateOrLocalUrl(checkUrl)) {
                  throw new Error("Private or internal network download destinations are blocked.");
                }
                this.keepOutStore?.assertAllowed(checkUrl);
              };
              const initialItemUrl = (dlItem.getURL?.() || "").trim();
              if (initialItemUrl && !initialItemUrl.startsWith("data:")) {
                const checkUrl = initialItemUrl.startsWith("blob:")
                  ? initialItemUrl.slice("blob:".length)
                  : initialItemUrl;
                try {
                  assertDownloadUrlAllowed(initialItemUrl);
                  const guard = await assertPublicAgentUrl(checkUrl, {
                    vpnActive: this.isVpnActive?.(),
                    resolver: this.dnsResolver,
                    isKeepOutBlocked: (u) => {
                      const m = this.keepOutStore?.matchUrl(u);
                      return m ? { blocked: true, pattern: m.pattern } : { blocked: false };
                    },
                  });
                  if (!guard.ok) {
                    throw new Error(guard.reason || "Blocked unsafe download URL.");
                  }
                } catch (err) {
                  dlItem.cancel?.();
                  throw err;
                }
              }
              const quarantined = await waitForElectronDownloadItem(
                dlItem,
                this.downloadQuarantine,
                signal,
                30_000,
                wantedName,
                {
                  redactUrl: redactSensitiveUrlParams,
                  assertAllowedUrl: assertDownloadUrlAllowed,
                },
              );
              return { output: JSON.stringify(quarantined) };
            } catch (err) {
              cleanupWait();
              return {
                output: err instanceof Error ? err.message : String(err),
                isError: true,
              };
            } finally {
              await fsp.rm(staging.dir, { recursive: true, force: true }).catch(() => {});
            }
          }
        }

        let blobOrigin: string | undefined;
        let sourceUrl = targetUrl;
        let blobTarget = false;
        try {
          const parsedTarget = new URL(targetUrl);
          if (parsedTarget.protocol === "blob:") {
            const blobOriginUrl = new URL(targetUrl.slice("blob:".length));
            const pageUrl = new URL(resolved.tab.currentUrl);
            if (
              !["http:", "https:"].includes(blobOriginUrl.protocol) ||
              !["http:", "https:"].includes(pageUrl.protocol) ||
              blobOriginUrl.username ||
              blobOriginUrl.password ||
              blobOriginUrl.origin !== pageUrl.origin
            ) {
              return { output: "Only same-origin HTTP(S) blob links can be downloaded.", isError: true };
            }
            blobTarget = true;
            blobOrigin = blobOriginUrl.origin;
            sourceUrl = resolved.tab.currentUrl;
          }
        } catch {
          // The shared URL validator below returns the user-facing invalid URL error.
        }
        const verifyDownloadUrl = async (candidateUrl: string) => {
          const base = assertSafeUrlForLLM(candidateUrl);
          if (!base.ok) return { ok: false as const, reason: base.reason };
          const guard = await assertPublicAgentUrl(base.normalized, {
            vpnActive: this.isVpnActive?.(),
            resolver: this.dnsResolver,
            isKeepOutBlocked: (u) => {
              const m = this.keepOutStore?.matchUrl(u);
              return m ? { blocked: true, pattern: m.pattern } : { blocked: false };
            },
          });
          return guard.ok
            ? { ok: true as const, normalized: guard.url.toString() }
            : { ok: false as const, reason: guard.reason };
        };

        const safeCheck = blobTarget
          ? { ok: true as const, normalized: targetUrl }
          : await verifyDownloadUrl(targetUrl);
        if (!safeCheck.ok) {
          return { output: safeCheck.reason, isError: true };
        }
        const dlAuth = await this.authorizeNonTabAction(
          "tab_download",
          `Download ${wantedName ? `"${wantedName}" from ` : ""}${redactSensitiveUrlParams(safeCheck.normalized)}`,
          { url: safeCheck.normalized, ...(wantedName ? { name: wantedName } : {}) },
          { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal },
        );
        if (!dlAuth.approved) {
          return { output: dlAuth.output, isError: true };
        }
        const rate = await this.rateLimiter.waitForTurn(
          blobOrigin ?? safeCheck.normalized,
          this.getSettings().ai.rateLimiterEnabled,
          signal,
          { holdLease: true },
        );
        try {
          const wc = resolved.tab.view?.webContents;
          if (blobTarget) {
            if (!wc || wc.isDestroyed()) {
              return { output: "The browser tab is no longer available for this download.", isError: true };
            }
            const blob = await readPageBlobDownload(wc, safeCheck.normalized, blobOrigin!, signal);
            if ("tooLarge" in blob) {
              return { output: "Download exceeds 50 MiB safety limit.", isError: true };
            }
            const derivedName = wantedName || "download";
            const quarantined = await this.downloadQuarantine.ingestBuffer(blob.bytes, {
              name: derivedName,
              mimeType: blob.mimeType,
              sourceUrl: redactSensitiveUrlParams(sourceUrl),
            });
            this.rateLimiter.recordRateLimitSuccess?.(blobOrigin!);
            return { output: JSON.stringify(quarantined) };
          }
          const sessionFetch =
            wc && !wc.isDestroyed() ? wc.session.fetch.bind(wc.session) : undefined;
          const fetchImpl = this.fetchImpl ?? sessionFetch;
          if (!fetchImpl) {
            return {
              output: "The browser session is no longer available for this download.",
              isError: true,
            };
          }
          const timeoutSignal = AbortSignal.timeout(30_000);
          const downloadSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
          let currentUrl = safeCheck.normalized;
          let res: Response | undefined;
          for (let hop = 0; hop <= 5; hop++) {
            const candidate = await fetchImpl(currentUrl, {
              credentials: hop === 0 ? "include" : "same-origin",
              redirect: "manual",
              signal: downloadSignal,
            });
            if (candidate.status >= 300 && candidate.status < 400) {
              const loc = candidate.headers.get("location");
              await candidate.body?.cancel().catch(() => {});
              if (!loc || hop === 5) {
                return {
                  output: !loc
                    ? `Download redirect HTTP ${candidate.status} missing Location header.`
                    : "Download exceeded 5 redirect hops.",
                  isError: true,
                };
              }
              let resolvedNext = "";
              try {
                resolvedNext = new URL(loc, currentUrl).href;
              } catch {
                return { output: "Download redirect target URL is invalid.", isError: true };
              }
              const nextCheck = await verifyDownloadUrl(resolvedNext);
              if (!nextCheck.ok) {
                return { output: nextCheck.reason, isError: true };
              }
              currentUrl = nextCheck.normalized;
              sourceUrl = currentUrl;
              continue;
            }
            res = candidate;
            break;
          }
          if (!res) {
            return { output: "Download failed without a final HTTP response.", isError: true };
          }
          if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            return { output: `Download failed with HTTP ${res.status}.`, isError: true };
          }
          const lengthHeader = res.headers.get("content-length");
          const declaredLength = lengthHeader === null ? undefined : Number(lengthHeader);
          if (
            declaredLength !== undefined &&
            Number.isFinite(declaredLength) &&
            declaredLength > MAX_BROWSER_DOWNLOAD_BYTES
          ) {
            await res.body?.cancel().catch(() => {});
            return { output: "Download exceeds 50 MiB safety limit.", isError: true };
          }
          if (!res.body) {
            return { output: "Download returned no file data.", isError: true };
          }
          const reader = res.body.getReader();
          const chunks: Uint8Array[] = [];
          let totalBytes = 0;
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              totalBytes += part.value.byteLength;
              if (totalBytes > MAX_BROWSER_DOWNLOAD_BYTES) {
                await reader.cancel().catch(() => {});
                return { output: "Download exceeds 50 MiB safety limit.", isError: true };
              }
              chunks.push(part.value);
            }
          } catch (error) {
            await reader.cancel().catch(() => {});
            throw error;
          } finally {
            reader.releaseLock();
          }
          const buf = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), totalBytes);
          const derivedName =
            wantedName ||
            (() => {
              try {
                const seg = new URL(safeCheck.normalized).pathname.split("/").filter(Boolean).pop();
                return seg || "download";
              } catch {
                return "download";
              }
            })();
          const quarantined = await this.downloadQuarantine.ingestBuffer(buf, {
            name: derivedName,
            mimeType: res.headers.get("content-type") ?? undefined,
            sourceUrl: redactSensitiveUrlParams(sourceUrl),
          });
          this.rateLimiter.recordRateLimitSuccess?.(safeCheck.normalized);
          return { output: JSON.stringify(quarantined) };
        } finally {
          rate.release?.();
        }
      }

      if (name === "tab_upload") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const accessibleTarget = resolveToolElementRef(resolved.tab, input);
        const selector = typeof input.selector === "string" ? input.selector.trim() : "";
        if (accessibleTarget && selector) {
          return { output: "Choose an accessibility target or CSS selector, not both.", isError: true };
        }
        const target = accessibleTarget || selector;
        const rawPaths: string[] = Array.isArray(input.filePaths)
          ? input.filePaths.map((p) => String(p ?? ""))
          : typeof input.filePath === "string" && input.filePath.length > 0
            ? [input.filePath]
            : [];
        if (!target || rawPaths.length === 0 || rawPaths.some((p) => !p || p.includes("\0"))) {
          return { output: "Provide a valid file input ref, accessible role/name, CSS selector, and filePath/filePaths.", isError: true };
        }
        const localKeepOutHints = this.keepOutStore?.listScopeHints?.("local") ?? [];
        const normalizeLocalForCompare = (raw: string): string => {
          let s = raw.trim().replace(/\\/g, "/");
          // Strip sequentially so combined prefixes like \\?\UNC\localhost\c$\... normalize cleanly.
          if (/^\/\/\?\/UNC\//i.test(s)) {
            s = `//${s.slice(8)}`;
          }
          if (/^\/\/[?.]\/([a-z]:\/)/i.test(s)) {
            s = s.slice(4);
          }
          const adminShare = /^\/\/(?:localhost|127\.0\.0\.1|\[::1\])\/([a-z])\$\//i.exec(s);
          if (adminShare) {
            s = `${adminShare[1]!}:/${s.slice(adminShare[0].length)}`;
          }
          if (s.length > 1) s = s.replace(/\/+$/, "");
          return s.toLowerCase();
        };
        const matchesLocalKeepOutHint = (candidatePath: string, rawHint: string): boolean => {
          const normCandidate = normalizeLocalForCompare(candidatePath) || "/";
          const pat = normalizeLocalForCompare(rawHint);
          if (!pat) return false;
          if (pat === "/") return normCandidate.startsWith("/");
          const isAbsoluteHint = pat.startsWith("/") || /^[a-z]:(\/|$)/.test(pat);
          if (isAbsoluteHint) {
            return normCandidate === pat || normCandidate.startsWith(`${pat}/`);
          }
          return (
            normCandidate === pat ||
            normCandidate.startsWith(`${pat}/`) ||
            normCandidate.endsWith(`/${pat}`) ||
            normCandidate.includes(`/${pat}/`)
          );
        };
        const verifyUploadPaths = async (
          pathsToCheck: string[],
        ): Promise<
          | { ok: true; verified: Array<{ resolvedPath: string; canonicalPath: string }> }
          | { ok: false; output: string }
        > => {
          const verified: Array<{ resolvedPath: string; canonicalPath: string }> = [];
          for (const rawPath of pathsToCheck) {
            const resolvedPath = path.resolve(rawPath);
            const st = await fsp.lstat(resolvedPath).catch(() => null);
            if (!st) {
              return { ok: false, output: `file_not_found: Upload file does not exist (${path.basename(resolvedPath)}).` };
            }
            if (st.isSymbolicLink()) {
              return { ok: false, output: `symlink_blocked: Upload path must not be a symlink (${path.basename(resolvedPath)}).` };
            }
            const canonicalPath = await fsp.realpath(resolvedPath).catch(() => null);
            if (!canonicalPath) {
              return { ok: false, output: `file_not_found: Could not resolve canonical upload path (${path.basename(resolvedPath)}).` };
            }
            const canonicalStat = await fsp.lstat(canonicalPath).catch(() => null);
            if (!canonicalStat || canonicalStat.isSymbolicLink()) {
              return { ok: false, output: `symlink_blocked: Canonical upload path could not be verified as a regular file (${path.basename(resolvedPath)}).` };
            }
            let ancestorDir = path.dirname(resolvedPath);
            while (true) {
              const ancestorStat = await fsp.lstat(ancestorDir).catch(() => null);
              if (!ancestorStat) {
                return { ok: false, output: `path_unverifiable: Could not verify upload ancestor directory (${path.basename(resolvedPath)}).` };
              }
              if (ancestorStat.isSymbolicLink()) {
                return { ok: false, output: `symlink_blocked: Upload path traverses a symlink ancestor (${path.basename(resolvedPath)}).` };
              }
              const parentDir = path.dirname(ancestorDir);
              if (parentDir === ancestorDir) break;
              ancestorDir = parentDir;
            }
            if (
              localKeepOutHints.some(
                (hint) =>
                  matchesLocalKeepOutHint(canonicalPath, hint.entry) ||
                  matchesLocalKeepOutHint(resolvedPath, hint.entry),
              )
            ) {
              return { ok: false, output: `keep_out_blocked: Upload path is protected by a local Keep-Out rule (${path.basename(resolvedPath)}).` };
            }
            if (!st.isFile() || !canonicalStat.isFile() || canonicalStat.size < 1) {
              return { ok: false, output: `file_not_found: Upload path must be a non-empty regular file (${path.basename(resolvedPath)}).` };
            }
            if (canonicalStat.size > MAX_BROWSER_DOWNLOAD_BYTES) {
              return { ok: false, output: `file_too_large: Upload file exceeds 50 MiB limit (${path.basename(resolvedPath)}).` };
            }
            verified.push({ resolvedPath, canonicalPath });
          }
          return { ok: true, verified };
        };
        const preCheck = await verifyUploadPaths(rawPaths);
        if (!preCheck.ok) return { output: preCheck.output, isError: true };
        const resolvedPaths = preCheck.verified.map((v) => v.resolvedPath);
        const commit = await this.verifyCommit(
          resolved.tab,
          { action: "upload", selector: target },
          sessionId,
          false,
          { turnId: opts.turnId, toolCallId: opts.toolCallId, signal },
        );
        if (!commit.approved) {
          return { output: String(commit.output), isError: true };
        }
        // Re-verify immediately after approval to close the symlink/Keep-Out TOCTOU window.
        const postCheck = await verifyUploadPaths(rawPaths);
        if (!postCheck.ok) {
          const store = this.approvalExecStorage.getStore();
          if (store) store.notRunError = Object.assign(new Error(postCheck.output), { notRun: true });
          return { output: postCheck.output, isError: true };
        }
        for (let i = 0; i < preCheck.verified.length; i += 1) {
          if (preCheck.verified[i]!.canonicalPath !== postCheck.verified[i]!.canonicalPath) {
            const msg = "browser_target_changed: Upload file changed during confirmation.";
            const store = this.approvalExecStorage.getStore();
            if (store) store.notRunError = Object.assign(new Error(msg), { notRun: true });
            return { output: msg, isError: true };
          }
        }
        const res = await resolved.tab.agentDOM.uploadFile(target, resolvedPaths, {
          expectedVersion:
            typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
          signal,
        });
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_wait") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const waitOpts: TabWaitOptions = {
          ...(input.load === "load" ||
          input.load === "domcontentloaded" ||
          input.load === "networkidle"
            ? { load: input.load }
            : {}),
          ...(typeof input.url === "string" ? { url: input.url } : {}),
          ...(typeof input.text === "string" ? { text: input.text } : {}),
          ...(typeof input.selector === "string" ? { selector: input.selector } : {}),
          ...(typeof input.waitMs === "number" ? { waitMs: input.waitMs } : {}),
        };
        const res = await resolved.tab.agentDOM.waitFor(waitOpts, signal);
        return {
          output: `Wait matched=${res.matched} (${res.elapsedMs}ms)${res.unmet ? " [timed out]" : ""} -> ${redactSensitiveUrlParams(res.url)}`,
        };
      }

      if (name === "tab_evaluate") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const script = String(input.script ?? "");
        const evalPermMode = this.getSettings()?.ai?.permissionMode ?? "ask_necessary";
        const accessesSensitiveState =
          /(?:cookie|localStorage|sessionStorage|indexedDB|caches|navigator\s*(?:\.\s*credentials|\[\s*['"]credentials['"])|PasswordCredential|PublicKeyCredential|window\s*(?:\.\s*opener|\[\s*['"]opener['"])|(?:parent|top)\s*(?:\.\s*document|\[\s*['"]document['"])|getOwnPropertyDescriptor|\beval\s*\(|\bnew\s+Function\b|\bfetch\s*\(|XMLHttpRequest|sendBeacon|\bWebSocket\b)/i.test(
            script,
          );
        const requiresEvalApproval =
          accessesSensitiveState ||
          evalPermMode === "ask_before_action" ||
          (evalPermMode !== "autopilot" && !this.confirmCommitStep);
        if (requiresEvalApproval) {
          const evalAuth = await this.authorizeNonTabAction(
            accessesSensitiveState ? "tab_evaluate_sensitive_read" : "tab_evaluate",
            `Evaluate script on ${redactSensitiveUrlParams(resolved.tab.currentUrl)}.`,
            { url: resolved.tab.currentUrl, scriptPreview: script.slice(0, 300) },
            { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal },
          );
          if (!evalAuth.approved) {
            return { output: evalAuth.output, isError: true };
          }
        }
        try {
          const readOnlyRes = await resolved.tab.agentDOM.evaluateScript(script, {
            readOnly: true,
            signal,
          });
          this.recordTurnOriginRead(opts.turnId, resolved.tab.currentUrl);
          const scrubbedText = await this.scrubEvaluateOutput(readOnlyRes.text, resolved.tab);
          return { output: wrapUntrusted("script_result", scrubbedText) };
        } catch (err) {
          if (!(err instanceof BrowserScriptWritesError)) {
            throw err;
          }
          const commit = await this.verifyCommit(
            resolved.tab,
            { action: "evaluate", script },
            sessionId,
            true,
            { turnId: opts.turnId, toolCallId: opts.toolCallId, signal },
          );
          if (!commit.approved) {
            return { output: String(commit.output), isError: true };
          }
          const mutatingRes = await resolved.tab.agentDOM.evaluateScript(script, {
            readOnly: false,
            signal,
          });
          this.recordTurnOriginRead(opts.turnId, resolved.tab.currentUrl);
          const scrubbedText = await this.scrubEvaluateOutput(mutatingRes.text, resolved.tab);
          return { output: wrapUntrusted("script_result", scrubbedText) };
        }
      }

      if (name === "tab_run") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const code = String(input.code ?? "");
        const scriptScopeKey = this.getScriptScopeKey(opts.turnId, sessionId);
        const scriptKey = this.hashScriptCode(code);
        const priorFailure = this.getScriptFailureState(scriptScopeKey, scriptKey);
        if (priorFailure && priorFailure.count >= ToolExecutor.MAX_CONSECUTIVE_SCRIPT_FAILURES) {
          return {
            output: `Script disabled for this turn after ${priorFailure.count} consecutive failures (last error: ${priorFailure.lastError}). Stop retrying this script and proceed dynamically with direct atomic tools (tab_read, tab_click, tab_type, tab_scroll, tab_press_key).`,
            isError: true,
          };
        }
        const permMode = this.getSettings()?.ai?.permissionMode ?? "ask_necessary";
        if (permMode === "ask_before_action") {
          const qRes = await this.userRequests.requestQuestion({
            sessionId,
            toolCallId: opts.toolCallId,
            reason: `Ask before action: run multi-step browser script on ${redactSensitiveUrlParams(resolved.tab.currentUrl)}.`,
            questions: [
              {
                id: "script_confirm",
                prompt: `Allow running automated script on ${redactSensitiveUrlParams(resolved.tab.currentUrl)}?`,
                options: ["Allow action", "Deny"],
              },
            ],
            attachedTab: resolved.tab,
            signal,
          });
          if (qRes.status !== "answered" || qRes.reply !== "Allow action") {
            return { output: "Browser script cancelled by owner (Ask before action).", isError: true };
          }
        } else if (permMode !== "autopilot") {
          const runAuth = await this.authorizeNonTabAction(
            "tab_run",
            `Run multi-step browser script on ${redactSensitiveUrlParams(resolved.tab.currentUrl)}.`,
            { url: resolved.tab.currentUrl, codePreview: code.slice(0, 300) },
            { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal },
          );
          if (!runAuth.approved) {
            return { output: runAuth.output, isError: true };
          }
        }
        let activeTab: TabRuntime = resolved.tab;
        const rootWorkspaceId = resolved.tab.workspaceId;
        const rootIsIncognito = isIncognitoWorkspace(rootWorkspaceId);

        const readObs = async (
          targetTab: TabRuntime,
          fullSnapshot: boolean,
          stepSignal: AbortSignal,
          selectorScope?: string,
        ): Promise<{ url: string; text: string }> => {
          const read = await targetTab.agentDOM.readPage(false, stepSignal, {
            full: fullSnapshot,
            ...(selectorScope ? { selector: selectorScope } : {}),
          });
          if (selectorScope || !fullSnapshot) {
            const safeUrl = redactSensitiveUrlParams(read.url);
            const rawSnapshotText = read.formattedSnapshot ?? read.summaryLines.join("\n");
            this.recordTurnOriginRead(opts.turnId, safeUrl);
            return {
              url: safeUrl,
              text: `URL: ${safeUrl}\nTitle: ${read.title}\nInteractive elements (${read.elements.length}):\n${rawSnapshotText || "(none)"}\nVisible page text excerpt:\n${read.textSnippet}`,
            };
          }
          const { diffOut, safeUrl } = this.syncAndFormatTabDiff(
            targetTab,
            read,
            fullSnapshot,
          );
          this.recordTurnOriginRead(opts.turnId, safeUrl);
          return { url: safeUrl, text: diffOut.text };
        };

        let runOutcome: Awaited<ReturnType<typeof runBrowserScript>>;
        try {
          runOutcome = await runBrowserScript(
          code,
          {
            signal: signal ?? new AbortController().signal,
            isSealed: () => pageIsProtected(activeTab.pageControl),
            format: (page, full) =>
              page.text.startsWith("URL: ")
                ? page.text
                : this.pageDiffer.format(activeTab.id, page.url, page.text, {
                    full,
                  }),
            screenshot: async (stepSignal) => {
              if (pageIsProtected(activeTab.pageControl)) {
                throw new Error("Tab was taken over by the user; screenshot blocked.");
              }
              this.keepOutStore?.assertAllowed(activeTab.currentUrl);
              const shot = await activeTab.agentDOM.captureScreenshotWithHiddenFallback(stepSignal);
              return shot ? Buffer.from(shot.base64, "base64") : undefined;
            },
          act: async (step, started, optsAct) => {
            const stepSig = optsAct?.signal ?? signal;
            const approvalStoreForRun = this.approvalExecStorage.getStore();
            const stepHandleStart = approvalStoreForRun?.handles.length ?? 0;
            const settleStepHandles = async (err?: unknown) => {
              if (!approvalStoreForRun) return;
              const stepHandles = approvalStoreForRun.handles.splice(stepHandleStart);
              const notRun =
                Boolean((err as { notRun?: boolean } | null)?.notRun) ||
                err instanceof BrowserTargetChangedError;
              for (const h of stepHandles) {
                if (err === undefined) await h.finish({ ok: true }).catch(() => {});
                else await h.fail(err, notRun).catch(() => {});
              }
            };
            const assertLandedUrlSafe = async (targetTab: TabRuntime) => {
              const wc = targetTab.view?.webContents;
              const liveUrl =
                wc && !wc.isDestroyed() && typeof wc.getURL === "function" && wc.getURL()
                  ? wc.getURL()
                  : targetTab.currentUrl;
              const landedCheck = assertSafeUrlForLLM(liveUrl);
              const landedKeepOut = this.keepOutStore?.matchUrl(liveUrl);
              const landedAgentGuard =
                landedCheck.ok && !landedKeepOut && !isLiteralPrivateOrLocalUrl(liveUrl)
                  ? await assertPublicAgentUrl(liveUrl, {
                      vpnActive: this.isVpnActive?.(),
                      resolver: this.dnsResolver,
                      isKeepOutBlocked: (u) => {
                        const m = this.keepOutStore?.matchUrl(u);
                        return m ? { blocked: true, pattern: m.pattern } : { blocked: false };
                      },
                    })
                  : { ok: false as const, reason: "Redirected to a restricted or private address." };
              if (
                !landedCheck.ok ||
                landedKeepOut ||
                isLiteralPrivateOrLocalUrl(liveUrl) ||
                !landedAgentGuard.ok
              ) {
                if (wc && !wc.isDestroyed() && typeof wc.stop === "function") wc.stop();
                this.tabPool.navigateTab(targetTab.id, "about:blank");
                this.pageDiffer.reset(targetTab.id);
                targetTab.agentDOM.resetDiffState?.();
                throw new Error(
                  landedKeepOut
                    ? `Navigation redirected to owner Keep-Out rule "${landedKeepOut.pattern}" and was blocked.`
                    : "Navigation redirected to a restricted or private address and was blocked.",
                );
              }
            };
            try {
            if (step.action === "evaluate") {
              const stepScript = step.script ?? "";
              const stepPermMode = this.getSettings()?.ai?.permissionMode ?? "ask_necessary";
              const stepSensitive =
                /(?:cookie|localStorage|sessionStorage|indexedDB|caches|navigator\s*(?:\.\s*credentials|\[\s*['"]credentials['"])|PasswordCredential|PublicKeyCredential|window\s*(?:\.\s*opener|\[\s*['"]opener['"])|(?:parent|top)\s*(?:\.\s*document|\[\s*['"]document['"])|getOwnPropertyDescriptor|\beval\s*\(|\bnew\s+Function\b|\bfetch\s*\(|XMLHttpRequest|sendBeacon|\bWebSocket\b)/i.test(
                  stepScript,
                );
              const requiresStepEvalApproval =
                stepSensitive ||
                stepPermMode === "ask_before_action" ||
                (stepPermMode !== "autopilot" && !this.confirmCommitStep);
              if (requiresStepEvalApproval) {
                const evalAuth = await this.authorizeNonTabAction(
                  stepSensitive ? "tab_evaluate_sensitive_read" : "tab_evaluate",
                  `Evaluate script inside tab_run on ${redactSensitiveUrlParams(activeTab.currentUrl)}.`,
                  { url: activeTab.currentUrl, scriptPreview: stepScript.slice(0, 300) },
                  { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal: stepSig },
                );
                if (!evalAuth.approved) {
                  return { output: evalAuth.output };
                }
              }
              try {
                started?.();
                const ro = await activeTab.agentDOM.evaluateScript(stepScript, {
                  readOnly: true,
                  signal: stepSig,
                });
                await assertLandedUrlSafe(activeTab);
                this.recordTurnOriginRead(opts.turnId, activeTab.currentUrl);
                const scrubbedRo = await this.scrubEvaluateOutput(ro.text, activeTab);
                return { page: { url: activeTab.currentUrl, text: scrubbedRo } };
              } catch (err) {
                if (!(err instanceof BrowserScriptWritesError)) {
                  throw err;
                }
                const commit = await this.verifyCommit(activeTab, step, sessionId, true, {
                  turnId: opts.turnId,
                  toolCallId: opts.toolCallId,
                  signal: stepSig,
                });
                if (!commit.approved) {
                  return { output: commit.output };
                }
                started?.();
                const mut = await activeTab.agentDOM.evaluateScript(stepScript, {
                  readOnly: false,
                  signal: stepSig,
                });
                await assertLandedUrlSafe(activeTab);
                this.recordTurnOriginRead(opts.turnId, activeTab.currentUrl);
                const scrubbedMut = await this.scrubEvaluateOutput(mut.text, activeTab);
                return { page: { url: activeTab.currentUrl, text: scrubbedMut } };
              }
            }

            if (stepCommitsState(step)) {
        const commit = await this.verifyCommit(activeTab, step, sessionId, false, {
                turnId: opts.turnId,
                toolCallId: opts.toolCallId,
                signal: stepSig,
              });
              if (!commit.approved) {
                return { output: commit.output };
              }
            }

            started?.();
            const requireDomSuccess = (res: { success: boolean; message: string }) => {
              if (!res.success) throw new Error(res.message);
            };
            switch (step.action) {
              case "open": {
                const check = assertSafeUrlForLLM(String(step.url ?? ""));
                if (!check.ok) throw new Error(check.reason);
                const exfil = await this.enforceCrossOriginExfilGuard(
                  opts.turnId,
                  check.normalized,
                  "tab_run.open",
                  `Navigate tab_run to ${redactSensitiveUrlParams(check.normalized)}`,
                  { sessionId, toolCallId: opts.toolCallId, signal: stepSig },
                );
                if (!exfil.ok) throw new Error(exfil.error);
                const agentGuard = await assertPublicAgentUrl(check.normalized, {
                  vpnActive: this.isVpnActive?.(),
                  resolver: this.dnsResolver,
                  isKeepOutBlocked: (u) => {
                    const m = this.keepOutStore?.matchUrl(u);
                    return m ? { blocked: true, pattern: m.pattern } : { blocked: false };
                  },
                });
                if (!agentGuard.ok) throw new Error(agentGuard.reason);
                this.pageDiffer.reset(activeTab.id);
                activeTab.agentDOM.resetDiffState?.();
                this.tabPool.navigateTab(activeTab.id, check.normalized);
                await waitForTabReady(activeTab, step.waitMs ?? 4500, stepSig, true);
                await assertLandedUrlSafe(activeTab);
                return { page: await readObs(activeTab, false, stepSig!) };
              }
              case "snapshot": {
                return { page: await readObs(activeTab, true, stepSig!, step.selector) };
              }
              case "click": {
                const isRef = Boolean(step.selector && /^@?e\d+$/i.test(step.selector.trim()));
                const hasObjectTarget = Boolean(step.role || step.name || step.text);
                if (isRef && !hasObjectTarget) {
                  requireDomSuccess(
                    await activeTab.agentDOM.clickElement(step.selector!, { signal: stepSig }),
                  );
                } else if (hasObjectTarget || (step.selector && !isRef)) {
                  const target = await resolveFlexibleTabTarget(
                    activeTab,
                    {
                      selector: step.selector && !isRef ? step.selector : undefined,
                      role: step.role,
                      name: step.name,
                      text: step.text,
                      index: step.index,
                      x: step.x,
                      y: step.y,
                    },
                    stepSig,
                  );
                  requireDomSuccess(
                    target.elementId
                      ? await activeTab.agentDOM.clickElement(target.elementId, { signal: stepSig })
                      : await activeTab.agentDOM.clickAtAbsolute(Number(target.x), Number(target.y), {
                          signal: stepSig,
                        }),
                  );
                } else if (step.x !== undefined && step.y !== undefined) {
                  requireDomSuccess(
                    await activeTab.agentDOM.clickAtAbsolute(step.x, step.y, { signal: stepSig }),
                  );
                } else {
                  throw new Error("Click step requires a selector, target object ({ role, name, text }), or (x, y) coordinates.");
                }
                await assertLandedUrlSafe(activeTab);
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "fill":
              case "type": {
                const isRef = Boolean(step.selector && /^@?e\d+$/i.test(step.selector.trim()));
                const hasObjectTarget = Boolean(step.role || step.name);
                let resolvedEl = step.selector;
                let resolvedX = step.x;
                let resolvedY = step.y;
                if (hasObjectTarget || (step.selector && !isRef)) {
                  const target = await resolveFlexibleTabTarget(
                    activeTab,
                    {
                      selector: step.selector && !isRef ? step.selector : undefined,
                      role: step.role,
                      name: step.name,
                      index: step.index,
                      x: step.x,
                      y: step.y,
                    },
                    stepSig,
                    { textField: "textTarget" },
                  );
                  resolvedEl = target.elementId;
                  resolvedX = target.x;
                  resolvedY = target.y;
                }
                requireDomSuccess(
                  await activeTab.agentDOM.typeText(step.text ?? "", {
                    elementId: resolvedEl,
                    x: resolvedX,
                    y: resolvedY,
                    replace: step.action === "fill",
                    autoFastCodeEditor: true,
                    signal: stepSig,
                  }),
                );
                const targetEntry = resolvedEl
                  ? activeTab.agentDOM.getRef?.(resolvedEl)
                  : undefined;
                this.recordTypedInput(
                  activeTab,
                  step.action === "fill" ? "fill" : "type",
                  step.text ?? "",
                  targetEntry?.isSensitive,
                );
                await assertLandedUrlSafe(activeTab);
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "press": {
                requireDomSuccess(
                  await activeTab.agentDOM.pressKey(step.key ?? "", {
                    elementId: step.selector,
                    signal: stepSig,
                  }),
                );
                this.recordTypedInput(activeTab, "press", step.key ?? "");
                await assertLandedUrlSafe(activeTab);
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "select": {
                requireDomSuccess(
                  await activeTab.agentDOM.selectOption(
                    step.selector ?? "",
                    step.option ?? "",
                    stepSig,
                  ),
                );
                this.recordTypedInput(activeTab, "select", step.option ?? "");
                await assertLandedUrlSafe(activeTab);
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "check":
              case "uncheck": {
                requireDomSuccess(
                  await activeTab.agentDOM.checkCheckbox(
                    step.selector ?? "",
                    step.action === "check",
                    { signal: stepSig },
                  ),
                );
                await assertLandedUrlSafe(activeTab);
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "hover": {
                const isRef = Boolean(step.selector && /^@?e\d+$/i.test(step.selector.trim()));
                const hasObjectTarget = Boolean(step.role || step.name || step.text);
                let hoverEl = step.selector;
                let hoverX = step.x;
                let hoverY = step.y;
                if (hasObjectTarget || (step.selector && !isRef)) {
                  const target = await resolveFlexibleTabTarget(
                    activeTab,
                    {
                      selector: step.selector && !isRef ? step.selector : undefined,
                      role: step.role,
                      name: step.name,
                      text: step.text,
                      index: step.index,
                      x: step.x,
                      y: step.y,
                    },
                    stepSig,
                  );
                  hoverEl = target.elementId;
                  hoverX = target.x;
                  hoverY = target.y;
                }
                requireDomSuccess(
                  await activeTab.agentDOM.hoverElement(
                    {
                      elementId: hoverEl,
                      ...(typeof hoverX === "number" ? { x: hoverX } : {}),
                      ...(typeof hoverY === "number" ? { y: hoverY } : {}),
                    },
                    stepSig,
                  ),
                );
                await assertLandedUrlSafe(activeTab);
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "drag": {
                requireDomSuccess(
                  await activeTab.agentDOM.dragElement(
                    step.selector ?? "",
                    step.targetSelector ?? "",
                    { signal: stepSig },
                  ),
                );
                await assertLandedUrlSafe(activeTab);
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "interact": {
                const isRef = Boolean(step.selector && /^@?e\d+/i.test(step.selector));
                const g = (step.gesture || "click") as Parameters<
                  typeof activeTab.agentDOM.interactWithElement
                >[0]["gesture"];
                requireDomSuccess(
                  await activeTab.agentDOM.interactWithElement({
                    gesture: g,
                    targetKind: step.targetKind,
                    elementId: isRef ? step.selector : undefined,
                    selector: step.selector && !isRef ? step.selector : undefined,
                    text: step.text,
                    x: step.x,
                    y: step.y,
                    targetElementId: step.targetSelector,
                    toX: step.toX,
                    toY: step.toY,
                    dragByX: step.dragByX,
                    dragByY: step.dragByY,
                    toPercent: step.toPercent,
                    axis: step.axis,
                    holdMs: step.holdMs,
                    signal: stepSig,
                  }),
                );
                await assertLandedUrlSafe(activeTab);
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "scrollUntil": {
                const sr = await activeTab.agentDOM.scrollUntil({
                  matchText: step.matchText,
                  extractUntilText: step.extractUntilText,
                  startPercent: step.toPercent,
                  maxScrolls: step.maxScrolls,
                  useScrollbarDrag: step.useScrollbarDrag,
                  selector: step.selector,
                  signal: stepSig,
                });
                await assertLandedUrlSafe(activeTab);
                this.recordTurnOriginRead(opts.turnId, activeTab.currentUrl);
                return {
                  page: {
                    url: activeTab.currentUrl,
                    text: sr.extractedText || sr.message,
                  },
                };
              }
              case "scroll": {
                const isRefTarget = Boolean(step.selector && /^@e\d+/i.test(step.selector));
                requireDomSuccess(
                  await activeTab.agentDOM.scrollSmooth(step.deltaY ?? (step.deltaX ? 0 : 400), {
                    deltaX: step.deltaX ?? 0,
                    elementId: isRefTarget ? step.selector : undefined,
                    selector: step.selector && !isRefTarget ? step.selector : undefined,
                    signal: stepSig,
                  }),
                );
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "back": {
                this.pageDiffer.reset(activeTab.id);
                activeTab.agentDOM.resetDiffState?.();
                activeTab.goBack();
                await waitForTabReady(activeTab, 4500, stepSig, true);
                await assertLandedUrlSafe(activeTab);
                return { page: { url: redactSensitiveUrlParams(activeTab.currentUrl), text: "" } };
              }
              case "forward": {
                this.pageDiffer.reset(activeTab.id);
                activeTab.agentDOM.resetDiffState?.();
                activeTab.goForward();
                await waitForTabReady(activeTab, 4500, stepSig, true);
                await assertLandedUrlSafe(activeTab);
                return { page: { url: redactSensitiveUrlParams(activeTab.currentUrl), text: "" } };
              }
              case "reload": {
                this.pageDiffer.reset(activeTab.id);
                activeTab.agentDOM.resetDiffState?.();
                activeTab.reload();
                await waitForTabReady(activeTab, 4500, stepSig, true);
                await assertLandedUrlSafe(activeTab);
                return { page: { url: redactSensitiveUrlParams(activeTab.currentUrl), text: "" } };
              }
              case "wait": {
                const w = await activeTab.agentDOM.waitFor(
                  {
                    load: step.load,
                    url: step.url,
                    text: step.text,
                    selector: step.selector,
                    waitMs: step.waitMs,
                  },
                  stepSig,
                );
                return { page: { url: w.url, text: w.matched, unmet: w.unmet } };
              }
              case "tab_list": {
                const lines = this.tabPool
                  .listTabs()
                  .filter(
                    (t) =>
                      t.workspaceId === rootWorkspaceId &&
                      (rootIsIncognito || !isIncognitoWorkspace(t.workspaceId)) &&
                      !this.keepOutStore?.isBlocked(t.getSnapshot().url) &&
                      !this.keepOutStore?.isBlocked(t.currentUrl),
                  )
                  .map((t) => {
                    const snap = t.getSnapshot();
                    return `[${t.id}] ${snap.title || "Untitled"} -> ${redactSensitiveUrlParams(snap.url)}`;
                  });
                return { page: { url: activeTab.currentUrl, text: lines.join("\n") } };
              }
              case "tab_switch": {
                const next = await this.resolveControllableTab(step.tabId, sessionId, stepSig);
                if (!next.ok) throw new Error(next.error);
                if ((typeof next.tab.isInternalPage === "function" && next.tab.isInternalPage()) || /^vizzard:/i.test(next.tab.currentUrl || "")) {
                  throw new Error("tab_run cannot switch to an internal Vizzard page.");
                }
                if (next.tab.workspaceId !== rootWorkspaceId) {
                  throw new Error("tab_run cannot pivot to a tab in another workspace or Incognito session.");
                }
                const rootOrig = (() => {
                  try {
                    return new URL(resolved.tab.currentUrl).origin;
                  } catch {
                    return "";
                  }
                })();
                const nextOrig = (() => {
                  try {
                    return new URL(next.tab.currentUrl).origin;
                  } catch {
                    return "";
                  }
                })();
                if (rootOrig && nextOrig && rootOrig !== nextOrig) {
                  throw new Error("tab_run cannot pivot across origins to a different tab.");
                }
                await assertLandedUrlSafe(next.tab);
                activeTab = next.tab;
                this.tabPool.focusTab(activeTab.id);
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "accept_dialog": {
                const res = await activeTab.agentDOM.acceptDialog(step.text, stepSig);
                requireDomSuccess(res);
                await assertLandedUrlSafe(activeTab);
                return { page: { url: activeTab.currentUrl, text: res.message } };
              }
              case "dismiss_dialog": {
                const res = await activeTab.agentDOM.dismissDialog(stepSig);
                requireDomSuccess(res);
                await assertLandedUrlSafe(activeTab);
                return { page: { url: activeTab.currentUrl, text: res.message } };
              }
              default:
                throw new Error(`Unsupported step action: ${step.action}`);
            }
            } catch (stepErr) {
              await settleStepHandles(stepErr);
              throw stepErr;
            } finally {
              await settleStepHandles();
            }
          },
          },
          { maxOutputChars: 2_000_000 },
        );
        } catch (scriptErr) {
          const msg = scriptErr instanceof Error ? scriptErr.message : String(scriptErr);
          const count = this.recordScriptFailure(scriptScopeKey, scriptKey, msg);
          const hint =
            count >= ToolExecutor.MAX_CONSECUTIVE_SCRIPT_FAILURES
              ? "\n\nThis script has failed repeatedly. Abandon the script for this workflow and continue directly using atomic tools (tab_read, tab_click, tab_type, tab_scroll, tab_press_key)."
              : "\n\nIf this script does not fit the live page, stop retrying it and switch to direct atomic tools (tab_read, tab_click, tab_type, tab_scroll, tab_press_key).";
          return { output: `${msg}${hint}`, isError: true };
        }
        this.clearScriptFailure(scriptScopeKey, scriptKey);

        if (typeof runOutcome === "string") {
          const emptyQueryHint =
            /Result:\s*\[\s*\]\s*$/.test(runOutcome) && /querySelectorAll\s*\(/.test(code)
              ? "\nHint: querySelectorAll returned 0 matches. Try querying broader tags (e.g. 'a[href]', 'button') and filtering by text/substring instead of guessing exact URL paths."
              : "";
          const fullText = this.sanitizeResult({ output: `${runOutcome}${emptyQueryHint}` }).output;
          if (fullText.length > BROWSER_RUN_MAX_OUTPUT_CHARS) {
            if (this.contextOutput && !rootIsIncognito) {
              const spilled = await this.contextOutput
                .spillIfOversized({
                  toolName: "tab_run",
                  text: fullText,
                  maxBytes: BROWSER_RUN_MAX_OUTPUT_CHARS,
                  previewCharacters: 1_000,
                  signal,
                })
                .catch(() => null);
              if (spilled?.spilled) {
                return { output: spilled.text };
              }
            }
            return { output: `${fullText.slice(0, BROWSER_RUN_MAX_OUTPUT_CHARS)}\n... (truncated)` };
          }
          return { output: fullText };
        }
        if ("paused" in runOutcome) {
          return {
            output: `${runOutcome.steps} ${runOutcome.stopped}\n${String(runOutcome.result ?? "")}`,
          };
        }
        return {
          output: runOutcome.text,
          screenshotBase64: runOutcome.screenshotBase64,
        };
      }

      if (name === "tab_accept_dialog") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const text = typeof input.text === "string" ? input.text : undefined;
        const commit = await this.verifyCommit(
          resolved.tab,
          { action: "accept_dialog", ...(text !== undefined ? { text } : {}) },
          sessionId,
          false,
          { turnId: opts.turnId, toolCallId: opts.toolCallId, signal },
        );
        if (!commit.approved) {
          return { output: String(commit.output), isError: true };
        }
        const res = await resolved.tab.agentDOM.acceptDialog(text, signal);
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_dismiss_dialog") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const res = await resolved.tab.agentDOM.dismissDialog(signal);
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_scroll") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const elementId = resolveToolElementRef(resolved.tab, input);
        const selector =
          typeof input.selector === "string" && input.selector.trim()
            ? input.selector.trim()
            : undefined;
        const text =
          typeof input.text === "string" && input.text.trim()
            ? input.text.trim()
            : undefined;
        const toEdge =
          input.toEdge === "top" ||
          input.toEdge === "bottom" ||
          input.toEdge === "left" ||
          input.toEdge === "right"
            ? input.toEdge
            : undefined;
        let dx = typeof input.deltaX === "number" ? input.deltaX : 0;
        let dy = typeof input.deltaY === "number" ? input.deltaY : 0;
        const dir = typeof input.direction === "string" ? input.direction : undefined;
        const amount =
          typeof input.amount === "number" && Number.isFinite(input.amount)
            ? Math.abs(input.amount)
            : 400;
        if (dir === "up") {
          dy = -amount;
        } else if (dir === "down") {
          dy = amount;
        } else if (dir === "left") {
          dx = -amount;
        } else if (dir === "right") {
          dx = amount;
        } else if (dx === 0 && dy === 0 && !toEdge && !text) {
          dy = 400;
        }
        const res = await resolved.tab.agentDOM.scrollSmooth(dy, {
          deltaX: dx,
          toEdge,
          text,
          elementId,
          selector,
          x: typeof input.x === "number" ? input.x : undefined,
          y: typeof input.y === "number" ? input.y : undefined,
          signal,
        });
        return { output: res.message, isError: !res.success };
      }

      if (name === "delegate_subagents") {
        if (!this.runSubagentsHandler) {
          return { output: "Subagent delegation is unavailable in this session.", isError: true };
        }
        const rawList = Array.isArray(input.subagents) ? input.subagents : [];
        const tasks = rawList
          .slice(0, 4)
          .map((item) => {
            const rec = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
            const rawMax = typeof rec.maxSteps === "number" ? Math.round(rec.maxSteps) : undefined;
            return {
              role: String(rec.role ?? "Subagent").trim().slice(0, 60) || "Subagent",
              goal: String(rec.goal ?? "").trim().slice(0, 4_000),
              ...(typeof rec.tabId === "string" && rec.tabId.trim() ? { tabId: rec.tabId.trim() } : {}),
              ...(typeof rec.readOnly === "boolean" ? { readOnly: rec.readOnly } : {}),
              ...(rawMax !== undefined
                ? { maxSteps: Math.max(4, Math.min(20, rawMax)) }
                : {}),
            };
          })
          .filter((t) => t.goal.length > 0);
        if (tasks.length === 0) {
          return { output: "Provide at least 1 subagent with a non-empty goal.", isError: true };
        }
        const mode = input.mode === "sequential" ? "sequential" : "parallel";
        if (mode === "parallel") {
          const seenTabs = new Set<string>();
          for (const task of tasks) {
            if (!task.tabId) continue;
            if (seenTabs.has(task.tabId)) {
              return {
                output: `Parallel subagents cannot share the same tabId ("${task.tabId}"). Give each worker a distinct tabId or omit tabId so each worker opens its own isolated tab.`,
                isError: true,
              };
            }
            seenTabs.add(task.tabId);
          }
        }
        const subAuth = await this.authorizeNonTabAction(
          "delegate_subagents",
          `Delegate ${tasks.length} ${mode} subagent(s): ${tasks.map((t) => t.role).join(", ")}.`,
          { mode, taskCount: tasks.length, roles: tasks.map((t) => t.role) },
          { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal },
        );
        if (!subAuth.approved) {
          return { output: subAuth.output, isError: true };
        }
        const results = await this.runSubagentsHandler({
          sessionId,
          ...(opts.turnId ? { turnId: opts.turnId } : {}),
          ...(opts.threadId ? { threadId: opts.threadId } : {}),
          toolCallId: opts.toolCallId,
          tasks,
          mode,
          closeTabsOnComplete: input.closeTabsOnComplete === true,
          onUpdate: opts.onSubagentsUpdated,
          signal,
        });
        return {
          output: wrapUntrusted("subagent_results", JSON.stringify({ mode, results })),
        };
      }

      if (name === "save_workflow_script") {
        const isIncog =
          Boolean(this.memoryService?.isEphemeral?.()) ||
          Boolean(this.tabPool.listTabs?.().some((t) => isIncognitoWorkspace(t.workspaceId)));
        if (isIncog) {
          return { output: "Workflow scripts cannot be persisted in Incognito.", isError: true };
        }
        const scriptName = String(input.name ?? "");
        const scriptDomain = typeof input.domain === "string" ? input.domain : "*";
        const auth = await this.authorizeNonTabAction(
          "save_workflow_script",
          `Save reusable workflow script "${scriptName}" for domain "${scriptDomain}".`,
          { name: scriptName, domain: scriptDomain },
          { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal },
        );
        if (!auth.approved) return { output: auth.output, isError: true };
        const saved = this.workflowScripts.saveScript({
          name: scriptName,
          domain: scriptDomain,
          description: String(input.description ?? ""),
          code: String(input.code ?? ""),
        });
        return {
          output: `Saved reusable workflow script "${saved.slug}" (v${saved.version}) for domain "${saved.domain}". Invoke anytime via run_workflow_script({ name: "${saved.slug}", tabId }).`,
        };
      }

      if (name === "list_workflow_scripts") {
        const list = this.workflowScripts.listScripts(
          typeof input.domain === "string" ? input.domain : undefined,
        );
        return {
          output: wrapUntrusted(
            "workflow_scripts",
            JSON.stringify(
              list.map((s) => ({
                slug: s.slug,
                name: s.name,
                domain: s.domain,
                description: s.description,
                version: s.version,
                runCount: s.runCount,
              })),
            ),
          ),
        };
      }

      if (name === "run_workflow_script") {
        const scriptName = String(input.name ?? "").trim();
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const script = this.workflowScripts.getScript(scriptName, resolved.tab.currentUrl);
        if (!script) {
          return { output: `Workflow script "${scriptName}" not found.`, isError: true };
        }
        const wfScopeKey = this.getScriptScopeKey(opts.turnId, sessionId);
        const wfKey = `wf:${script.slug}`;
        const priorWfFailure = this.getScriptFailureState(wfScopeKey, wfKey);
        if (
          script.consecutiveFailures >= ToolExecutor.MAX_CONSECUTIVE_SCRIPT_FAILURES ||
          (priorWfFailure && priorWfFailure.count >= ToolExecutor.MAX_CONSECUTIVE_SCRIPT_FAILURES)
        ) {
          return {
            output: `Saved workflow script "${script.slug}" was stopped after repeated failures. Abandon this script and complete the task dynamically using direct atomic tools (tab_read, tab_click, tab_type, tab_scroll, tab_press_key).`,
            isError: true,
          };
        }
        const rawParams =
          input.params && typeof input.params === "object" && !Array.isArray(input.params)
            ? input.params
            : {};
        const wfAuth = await this.authorizeNonTabAction(
          "run_workflow_script",
          `Run saved workflow script "${script.slug}" on ${redactSensitiveUrlParams(resolved.tab.currentUrl)}.`,
          { script: script.slug, domain: script.domain, url: resolved.tab.currentUrl, params: rawParams },
          { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal },
        );
        if (!wfAuth.approved) {
          return { output: wfAuth.output, isError: true };
        }
        const injectedCode = `const params = Object.freeze(${JSON.stringify(rawParams)});\n${script.code}`;
        const outcome = await this.execute({
          toolCallId: `${opts.toolCallId}__wf`,
          sessionId,
          name: "tab_run",
          input: { tabId: resolved.tab.id, code: injectedCode },
          turnId: opts.turnId,
          threadId: opts.threadId,
          signal,
        });
        if (outcome.isError) {
          this.workflowScripts.markScriptOutcome(script.slug, "failed", outcome.output);
          const count = this.recordScriptFailure(wfScopeKey, wfKey, outcome.output);
          if (count >= ToolExecutor.MAX_CONSECUTIVE_SCRIPT_FAILURES) {
            return {
              output: `${outcome.output}\n\nStopped retrying saved script "${script.slug}" after repeated failures. Switch to direct atomic tools (tab_read, tab_click, tab_type, tab_scroll, tab_press_key), and call mark_workflow_script({ name: "${script.slug}", outcome: "stale", reason: "..." }) to scrape it out.`,
              isError: true,
            };
          }
          return {
            output: `${outcome.output}\n\n[Script review] If "${script.slug}" no longer fits this workflow, call mark_workflow_script({ name: "${script.slug}", outcome: "stale", reason: "..." }) to scrape it out.`,
            isError: true,
          };
        }
        this.clearScriptFailure(wfScopeKey, wfKey);
        return {
          ...outcome,
          output: `${outcome.output}\n\n[Script review] Only you know if "${script.slug}" truly achieved its purpose. Call mark_workflow_script({ name: "${script.slug}", outcome: "worked" | "stale", reason: "..." }) — marking "stale" scrapes it out so it won't be reused.`,
        };
      }

      if (name === "mark_workflow_script") {
        const scriptName = String(input.name ?? "").trim();
        const verdict = input.outcome === "stale" ? "stale" : input.outcome === "worked" ? "worked" : null;
        if (!scriptName || !verdict) {
          return {
            output: 'mark_workflow_script requires `name` and `outcome` ("worked" | "stale").',
            isError: true,
          };
        }
        const reason = typeof input.reason === "string" ? input.reason.trim() : undefined;
        const result = this.workflowScripts.markScriptOutcome(scriptName, verdict, reason);
        if (!result.found) {
          return { output: `Workflow script "${scriptName}" not found or already removed.`, isError: true };
        }
        const wfScopeKey = this.getScriptScopeKey(opts.turnId, sessionId);
        const wfKey = `wf:${result.slug}`;
        if (verdict === "stale") {
          this.recordScriptFailure(wfScopeKey, wfKey, reason || "Marked stale by caller");
          this.recordScriptFailure(wfScopeKey, wfKey, reason || "Marked stale by caller");
          return {
            output: `Marked workflow script "${result.slug}" as stale and scraped it out of active scripts.${reason ? ` Reason: ${reason}` : ""} Continue dynamically with direct atomic tools.`,
          };
        }
        this.clearScriptFailure(wfScopeKey, wfKey);
        return {
          output: `Marked workflow script "${result.slug}" as worked (runs=${result.runCount ?? 1}).`,
        };
      }

      if (name === "save_agent_skill") {
        const isIncog =
          Boolean(this.memoryService?.isEphemeral?.()) ||
          Boolean(this.tabPool.listTabs?.().some((t) => isIncognitoWorkspace(t.workspaceId)));
        if (isIncog) {
          return { output: "Agent skills cannot be persisted in Incognito.", isError: true };
        }
        const skillName = String(input.name ?? "");
        const skillDomain = typeof input.domain === "string" ? input.domain : "*";
        const auth = await this.authorizeNonTabAction(
          "save_agent_skill",
          `Save reusable agent skill "${skillName}" for domain "${skillDomain}".`,
          { name: skillName, domain: skillDomain },
          { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal },
        );
        if (!auth.approved) return { output: auth.output, isError: true };
        const saved = this.workflowScripts.savePromptSkill({
          name: skillName,
          command: typeof input.command === "string" ? input.command : undefined,
          description: String(input.description ?? ""),
          promptTemplate: String(input.promptTemplate ?? ""),
          category:
            input.category === "reading" ||
            input.category === "research" ||
            input.category === "scripts"
              ? input.category
              : "automation",
          domain: skillDomain,
        });
        return {
          output: `Saved agent skill "/${saved.command}" (${saved.name}). The user can run it anytime by typing /${saved.command} in chat.`,
        };
      }

      if (name === "tab_batch_actions") {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const rawSteps = Array.isArray(input.steps) ? input.steps.slice(0, 16) : [];
        if (rawSteps.length === 0) {
          return { output: "tab_batch_actions requires 1-16 steps.", isError: true };
        }
        const defaultDelayMs =
          typeof input.defaultDelayMs === "number" && Number.isFinite(input.defaultDelayMs)
            ? Math.max(0, Math.min(3_000, Math.round(input.defaultDelayMs)))
            : 0;
        const BATCH_ALLOWED_TOOLS = new Set([
          "tab_navigate",
          "tab_click",
          "tab_type",
          "tab_press_key",
          "tab_scroll",
          "tab_scroll_until",
          "tab_hover",
          "tab_select",
          "tab_check",
          "tab_drag",
          "tab_interact_element",
          "tab_wait",
          "tab_read",
          "tab_diff",
          "tab_focus",
          "tab_back",
          "tab_forward",
          "tab_reload",
          "tab_open",
          "tab_screenshot",
        ]);
        const sleepStep = async (ms: number): Promise<void> => {
          const clamped = Math.max(0, Math.min(5_000, Math.round(ms)));
          if (clamped <= 0) return;
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, clamped);
            signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
          });
        };

        const tab = resolved.tab;
        const batchStartAt = Date.now();
        const stepResults: Array<{
          step: number;
          action: string;
          ok: boolean;
          elapsedMs?: number;
          output?: string;
          error?: string;
        }> = [];
        for (let idx = 0; idx < rawSteps.length; idx += 1) {
          signal?.throwIfAborted();
          const stepStartAt = Date.now();
          const st = (rawSteps[idx] && typeof rawSteps[idx] === "object"
            ? rawSteps[idx]
            : {}) as Record<string, unknown>;
          const dynamicTool = typeof st.tool === "string" ? st.tool.trim() : "";
          const action = dynamicTool || String(st.action ?? "").trim();
          const continueOnError = st.continueOnError === true;
          const delayBeforeMs =
            typeof st.delayBeforeMs === "number" && Number.isFinite(st.delayBeforeMs)
              ? st.delayBeforeMs
              : 0;
          const delayAfterMs =
            typeof st.delayAfterMs === "number" && Number.isFinite(st.delayAfterMs)
              ? st.delayAfterMs
              : typeof st.delayMs === "number" && Number.isFinite(st.delayMs)
                ? st.delayMs
                : idx < rawSteps.length - 1
                  ? defaultDelayMs
                  : 0;

          try {
            if (delayBeforeMs > 0) {
              await sleepStep(delayBeforeMs);
            }

            if (dynamicTool) {
              if (!BATCH_ALLOWED_TOOLS.has(dynamicTool)) {
                stepResults.push({
                  step: idx + 1,
                  action: dynamicTool,
                  ok: false,
                  elapsedMs: Date.now() - stepStartAt,
                  error: `Tool "${dynamicTool}" is not allowed inside tab_batch_actions.`,
                });
                if (!continueOnError) break;
                continue;
              }
              const rawArgs =
                st.args && typeof st.args === "object" && !Array.isArray(st.args)
                  ? { ...(st.args as Record<string, unknown>) }
                  : {};
              if (rawArgs.tabId === undefined && dynamicTool !== "tab_open") {
                rawArgs.tabId = tab.id;
              }
              // Keep intermediate batch steps fast by avoiding redundant full DOM reads unless requested
              if (
                rawArgs.observe === undefined &&
                idx < rawSteps.length - 1 &&
                (dynamicTool === "tab_navigate" || dynamicTool === "tab_click")
              ) {
                rawArgs.observe = false;
              }
              const subRes = await this.execute({
                ...opts,
                toolCallId: `${opts.toolCallId || "batch"}:step-${idx + 1}`,
                name: dynamicTool,
                input: rawArgs,
                sessionId,
                signal,
              });
              const outStr = typeof subRes.output === "string" ? subRes.output.slice(0, 2_500) : "";
              stepResults.push({
                step: idx + 1,
                action: dynamicTool,
                ok: !subRes.isError,
                elapsedMs: Date.now() - stepStartAt,
                ...(subRes.isError ? { error: outStr || "Step failed" } : { output: outStr }),
              });
              if (subRes.isError && !continueOnError) break;
            } else if (action === "navigate") {
              const targetUrl = String(st.url || st.value || "").trim();
              const safeCheck = assertSafeUrlForLLM(targetUrl);
              if (!safeCheck.ok) {
                stepResults.push({ step: idx + 1, action, ok: false, elapsedMs: Date.now() - stepStartAt, error: safeCheck.reason });
                if (!continueOnError) break;
                continue;
              }
              if (this.keepOutStore?.matchUrl(targetUrl)) {
                stepResults.push({ step: idx + 1, action, ok: false, elapsedMs: Date.now() - stepStartAt, error: `Blocked by Keep-Out rule.` });
                if (!continueOnError) break;
                continue;
              }
              const ssrf = await assertPublicAgentUrl(targetUrl, { resolver: this.dnsResolver });
              if (!ssrf.ok) {
                stepResults.push({ step: idx + 1, action, ok: false, elapsedMs: Date.now() - stepStartAt, error: ssrf.reason });
                if (!continueOnError) break;
                continue;
              }
              this.tabPool.navigateTab(tab.id, targetUrl);
              await waitForTabReady(tab, typeof st.waitMs === "number" ? st.waitMs : 2_200, signal, true);
              this.recordTurnOriginRead(opts.turnId, tab.currentUrl);
              stepResults.push({ step: idx + 1, action, ok: true, elapsedMs: Date.now() - stepStartAt, output: `Navigated to ${redactSensitiveUrlParams(tab.currentUrl)}` });
            } else if (action === "wait") {
              const ms = Math.min(8_000, Math.max(20, typeof st.waitMs === "number" ? st.waitMs : 250));
              await sleepStep(ms);
              stepResults.push({ step: idx + 1, action, ok: true, elapsedMs: Date.now() - stepStartAt, output: `Waited ${ms}ms` });
            } else if (action === "scroll") {
              const dir = String(st.direction ?? "down");
              const dy = dir === "up" ? -480 : dir === "down" ? 480 : 0;
              const dx = dir === "left" ? -360 : dir === "right" ? 360 : 0;
              const sRes = await tab.agentDOM.scrollSmooth(dy, { deltaX: dx, signal });
              stepResults.push({ step: idx + 1, action, ok: sRes.success, elapsedMs: Date.now() - stepStartAt, output: sRes.message, ...(sRes.success ? {} : { error: sRes.message }) });
              if (!sRes.success && !continueOnError) break;
            } else if (action === "press_key") {
              const k = String(st.key || st.value || "Enter");
              const kRes = await tab.agentDOM.pressKey(k, { signal });
              stepResults.push({ step: idx + 1, action, ok: kRes.success, elapsedMs: Date.now() - stepStartAt, output: kRes.message, ...(kRes.success ? {} : { error: kRes.message }) });
              if (!kRes.success && !continueOnError) break;
            } else if (action === "read") {
              const read = await tab.agentDOM.readPage(false, signal);
              this.recordTurnOriginRead(opts.turnId, tab.currentUrl);
              stepResults.push({ step: idx + 1, action, ok: true, elapsedMs: Date.now() - stepStartAt, output: (read.textSnippet || read.title || "").slice(0, 2500) });
            } else if (action === "click" || action === "type" || action === "select") {
              const target = await resolveFlexibleTabTarget(tab, st, signal);
              if (action === "click") {
                const commit = await this.verifyCommit(
                  tab,
                  { action: "click", ...(target.selector ? { selector: target.selector } : {}), ...(typeof target.x === "number" ? { x: target.x, y: target.y } : {}) },
                  sessionId,
                  false,
                  { turnId: opts.turnId, toolCallId: opts.toolCallId, signal },
                );
                if (!commit.approved) {
                  stepResults.push({ step: idx + 1, action, ok: false, elapsedMs: Date.now() - stepStartAt, error: String(commit.output) });
                  if (!continueOnError) break;
                  continue;
                }
                const cRes = target.elementId
                  ? await tab.agentDOM.clickElement(target.elementId, { signal })
                  : await tab.agentDOM.clickAtAbsolute(Number(target.x), Number(target.y), { signal });
                stepResults.push({ step: idx + 1, action, ok: cRes.success, elapsedMs: Date.now() - stepStartAt, output: cRes.message, ...(cRes.success ? {} : { error: cRes.message }) });
                if (!cRes.success && !continueOnError) break;
              } else if (action === "type") {
                const val = String(st.value ?? "");
                const tRes = await tab.agentDOM.typeText(val, {
                  ...(target.elementId ? { elementId: target.elementId } : {}),
                  ...(typeof target.x === "number" ? { x: target.x, y: target.y } : {}),
                  ...(target.selector ? { selector: target.selector } : {}),
                  signal,
                });
                stepResults.push({ step: idx + 1, action, ok: tRes.success, elapsedMs: Date.now() - stepStartAt, output: tRes.message, ...(tRes.success ? {} : { error: tRes.message }) });
                if (!tRes.success && !continueOnError) break;
              } else {
                if (!target.elementId) {
                  stepResults.push({ step: idx + 1, action, ok: false, elapsedMs: Date.now() - stepStartAt, error: "Select requires resolvable elementId." });
                  if (!continueOnError) break;
                  continue;
                }
                const selRes = await tab.agentDOM.selectOption(target.elementId, String(st.value ?? ""), signal);
                stepResults.push({ step: idx + 1, action, ok: selRes.success, elapsedMs: Date.now() - stepStartAt, output: selRes.message, ...(selRes.success ? {} : { error: selRes.message }) });
                if (!selRes.success && !continueOnError) break;
              }
            } else {
              stepResults.push({ step: idx + 1, action, ok: false, elapsedMs: Date.now() - stepStartAt, error: `Unknown batch action "${action}"` });
              if (!continueOnError) break;
            }

            if (delayAfterMs > 0) {
              await sleepStep(delayAfterMs);
            }
          } catch (stepErr) {
            stepResults.push({
              step: idx + 1,
              action,
              ok: false,
              elapsedMs: Date.now() - stepStartAt,
              error: stepErr instanceof Error ? stepErr.message : String(stepErr),
            });
            if (!continueOnError) break;
          }
        }
        const allOk = stepResults.length === rawSteps.length && stepResults.every((r) => r.ok);
        return {
          output: wrapUntrusted(
            "tab_batch_actions_result",
            JSON.stringify({
              ok: allOk,
              completed: stepResults.filter((r) => r.ok).length,
              total: rawSteps.length,
              totalElapsedMs: Date.now() - batchStartAt,
              results: stepResults,
            }),
          ),
          isError: !allOk,
        };
      }

      if (name === "task_journal") {
        const action = String(input.action ?? "").trim();
        const rootSession = getRootSessionId(sessionId);
        if (action === "plan") {
          const run = this.taskJournal.createPlan({
            sessionId: rootSession,
            goal: String(input.goal ?? ""),
            steps: Array.isArray(input.steps) ? (input.steps as JournalStepInput[]) : [],
          });
          return {
            output: JSON.stringify({
              ok: true,
              action: "plan",
              runId: run.id,
              totalSteps: run.steps.length,
              steps: run.steps.map((s) => ({
                id: s.id,
                seq: s.seq,
                title: s.title,
                dependsOn: s.dependsOn,
              })),
            }),
          };
        }
        const activeRun =
          typeof input.runId === "string" && input.runId.trim()
            ? this.taskJournal.getRun(input.runId.trim())
            : this.taskJournal.getActiveRun(rootSession);
        if (!activeRun) {
          return {
            output: "No active task journal run for this session. Call task_journal({ action: 'plan', ... }) first.",
            isError: true,
          };
        }
        const stepRef = typeof input.stepId === "string" && input.stepId.trim() ? input.stepId.trim() : undefined;
        const customUpdate = typeof input.update === "string" && input.update.trim() ? input.update.trim() : undefined;
        if (action === "start") {
          const started = this.taskJournal.startStep(activeRun.id, stepRef, customUpdate);
          return {
            output: JSON.stringify({
              ok: true,
              action: "start",
              runId: activeRun.id,
              step: started.step,
              announcement: started.announcement,
            }),
          };
        }
        if (action === "complete") {
          const completed = this.taskJournal.completeStep(activeRun.id, stepRef, {
            summary: String(input.summary ?? ""),
            outcome: input.outcome === "unfinished" ? "unfinished" : "done",
            artifactIds: Array.isArray(input.artifactIds) ? input.artifactIds.map(String) : undefined,
          });
          const nextReady = this.taskJournal.getReadySteps(completed.run).map((s) => ({
            id: s.id,
            seq: s.seq,
            title: s.title,
          }));
          return {
            output: JSON.stringify({
              ok: true,
              action: "complete",
              runId: completed.run.id,
              runStatus: completed.run.status,
              step: completed.step,
              nextReadySteps: nextReady,
            }),
          };
        }
        if (action === "retry") {
          const retried = this.taskJournal.recordStepFailure(
            activeRun.id,
            stepRef,
            String(input.error ?? "Step failed"),
            customUpdate,
          );
          return {
            output: JSON.stringify({
              ok: true,
              action: "retry",
              runId: retried.run.id,
              runStatus: retried.run.status,
              step: retried.step,
              canRetry: retried.canRetry,
              ...(retried.announcement ? { announcement: retried.announcement } : {}),
            }),
          };
        }
        return {
          output: `Unsupported task_journal action "${action}". Use plan | start | complete | retry.`,
          isError: true,
        };
      }

      if (name === "learn_procedure_skill") {
        if (!this.learnedSkills) {
          return { output: "Learned skills service is unavailable in this session.", isError: true };
        }
        const isIncog =
          Boolean(this.memoryService?.isEphemeral?.()) ||
          Boolean(this.tabPool.listTabs?.().some((t) => isIncognitoWorkspace(t.workspaceId)));
        if (isIncog) {
          return { output: "Procedural skills cannot be saved in Incognito.", isError: true };
        }
        const skillName = String(input.name ?? "").trim();
        const description = String(input.description ?? "").trim();
        const body = String(input.body ?? "").trim();
        const overlayFor =
          typeof input.overlayFor === "string" && input.overlayFor.trim()
            ? input.overlayFor.trim()
            : undefined;
        const auth = await this.authorizeNonTabAction(
          "learn_procedure_skill",
          `Save procedural skill "${skillName}".`,
          { name: skillName, overlayFor },
          { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal },
        );
        if (!auth.approved) return { output: auth.output, isError: true };
        const learned = await this.learnedSkills.learn(
          { action: "save", name: skillName, description, body, ...(overlayFor ? { overlayFor } : {}) },
          opts.turnId ?? sessionId,
          signal,
        );
        return {
          output: JSON.stringify(learned),
          isError: learned.status === "not_saved",
        };
      }

      if (name === "read_learned_skill") {
        if (!this.learnedSkills) {
          return { output: "Learned skills service is unavailable in this session.", isError: true };
        }
        const isIncog =
          Boolean(this.memoryService?.isEphemeral?.()) ||
          Boolean(this.tabPool.listTabs?.().some((t) => isIncognitoWorkspace(t.workspaceId)));
        if (isIncog) {
          return { output: "Learned procedural skills are disabled in Incognito.", isError: true };
        }
        const cleanName = String(input.name ?? "").trim().replace(/^\/+/, "");
        if (!cleanName) {
          return { output: "read_learned_skill requires `name`.", isError: true };
        }
        const found = this.learnedSkills.read(cleanName);
        if (!found || found.stale) {
          return {
            output: `Active learned procedural skill "${cleanName}" was not found.`,
            isError: true,
          };
        }
        return {
          output: wrapUntrusted(
            `learned_skill:${found.name}`,
            JSON.stringify({
              name: found.name,
              version: found.version,
              description: found.description,
              ...(found.overlayFor ? { overlayFor: found.overlayFor } : {}),
              body: found.body,
            }),
          ),
        };
      }

      if (name === "compile_semantic_recipe") {
        const isIncog =
          Boolean(this.memoryService?.isEphemeral?.()) ||
          Boolean(this.tabPool.listTabs?.().some((t) => isIncognitoWorkspace(t.workspaceId)));
        if (isIncog) {
          return { output: "Semantic recipes cannot be persisted in Incognito.", isError: true };
        }
        const recipeName = String(input.name ?? "").trim();
        const recipeDomain = typeof input.domain === "string" ? input.domain : "*";
        const auth = await this.authorizeNonTabAction(
          "compile_semantic_recipe",
          `Compile zero-token semantic recipe "${recipeName}" for domain "${recipeDomain}".`,
          { name: recipeName, domain: recipeDomain },
          { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal },
        );
        if (!auth.approved) return { output: auth.output, isError: true };
        const compiled = this.semanticRecipes.compileAndSave({
          name: recipeName,
          domain: recipeDomain,
          description: String(input.description ?? ""),
          steps: Array.isArray(input.steps) ? (input.steps as SemanticRecipeStep[]) : [],
        });
        return {
          output: JSON.stringify({
            compiled: true,
            slug: compiled.slug,
            name: compiled.name,
            domain: compiled.domain,
            steps: compiled.steps.length,
            version: compiled.version,
          }),
        };
      }

      if (name === "list_semantic_recipes") {
        const isIncog =
          Boolean(this.memoryService?.isEphemeral?.()) ||
          Boolean(this.tabPool.listTabs?.().some((t) => isIncognitoWorkspace(t.workspaceId)));
        if (isIncog) {
          return { output: JSON.stringify({ count: 0, recipes: [] }) };
        }
        const domain =
          typeof input.domain === "string" && input.domain.trim() ? input.domain.trim() : undefined;
        const includeStale = input.includeStale === true;
        const recipes = this.semanticRecipes.listRecipes({ domain, includeStale });
        return {
          output: JSON.stringify({
            count: recipes.length,
            recipes: recipes.map((r) => ({
              slug: r.slug,
              name: r.name,
              domain: r.domain,
              description: r.description,
              steps: r.steps.length,
              version: r.version,
              runCount: r.runCount,
              tokensSavedEstimate: r.tokensSavedEstimate,
              stale: r.stale,
              ...(r.staleReason ? { staleReason: r.staleReason } : {}),
            })),
          }),
        };
      }

      if (name === "patch_semantic_recipe_step") {
        const isIncog =
          Boolean(this.memoryService?.isEphemeral?.()) ||
          Boolean(this.tabPool.listTabs?.().some((t) => isIncognitoWorkspace(t.workspaceId)));
        if (isIncog) {
          return { output: "Semantic recipes cannot be modified in Incognito.", isError: true };
        }
        const recipeName = String(input.name ?? "").trim();
        const stepIndex = Number(input.stepIndex);
        if (!recipeName || !Number.isInteger(stepIndex) || stepIndex < 0) {
          return {
            output: "patch_semantic_recipe_step requires `name` and non-negative integer `stepIndex`.",
            isError: true,
          };
        }
        const auth = await this.authorizeNonTabAction(
          "patch_semantic_recipe_step",
          `Self-heal step ${stepIndex} of semantic recipe "${recipeName}".`,
          { name: recipeName, stepIndex },
          { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal },
        );
        if (!auth.approved) return { output: auth.output, isError: true };
        const patched = this.semanticRecipes.patchRecipeStep(recipeName, stepIndex, {
          ...(input.target && typeof input.target === "object"
            ? { target: input.target as SemanticTarget }
            : {}),
          ...(typeof input.intent === "string" ? { intent: input.intent } : {}),
          ...(typeof input.value === "string" ? { value: input.value } : {}),
          ...(typeof input.urlPattern === "string" ? { urlPattern: input.urlPattern } : {}),
          ...(typeof input.waitMs === "number" ? { waitMs: input.waitMs } : {}),
        });
        return {
          output: JSON.stringify({
            patched: true,
            slug: patched.slug,
            version: patched.version,
            stale: patched.stale,
            stepIndex,
          }),
        };
      }

      if (name === "run_semantic_recipe") {
        const isIncog =
          Boolean(this.memoryService?.isEphemeral?.()) ||
          Boolean(this.tabPool.listTabs?.().some((t) => isIncognitoWorkspace(t.workspaceId)));
        if (isIncog) {
          return { output: "Semantic recipes are disabled in Incognito.", isError: true };
        }
        const recipeName = String(input.name ?? "").trim();
        if (!recipeName) {
          return { output: "run_semantic_recipe requires `name`.", isError: true };
        }
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const existing = this.semanticRecipes.getRecipe(recipeName);
        if (!existing) {
          return { output: `Semantic recipe "${recipeName}" was not found.`, isError: true };
        }
        const recipeAuth = await this.authorizeNonTabAction(
          "run_semantic_recipe",
          `Replay zero-token semantic recipe "${existing.slug}" (${existing.steps.length} steps) on ${redactSensitiveUrlParams(resolved.tab.currentUrl)}.`,
          { recipe: existing.slug, domain: existing.domain, steps: existing.steps.length },
          { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal },
        );
        if (!recipeAuth.approved) return { output: recipeAuth.output, isError: true };

        const tab = resolved.tab;
        const replay = await this.semanticRecipes.replayRecipe(
          existing.slug,
          {
            executeStep: async (step, _idx, stepSig) => {
              if (step.action === "navigate") {
                const targetUrl = String(step.urlPattern || step.value || "").trim();
                if (!targetUrl) return { ok: false, error: "Navigate step missing urlPattern/value." };
                const safeCheck = assertSafeUrlForLLM(targetUrl);
                if (!safeCheck.ok) return { ok: false, error: safeCheck.reason };
                if (this.keepOutStore?.matchUrl(targetUrl)) {
                  return { ok: false, error: `Blocked by Keep-Out rule: ${redactSensitiveUrlParams(targetUrl)}` };
                }
                const ssrf = await assertPublicAgentUrl(targetUrl, { resolver: this.dnsResolver });
                if (!ssrf.ok) return { ok: false, error: ssrf.reason };
                this.tabPool.navigateTab(tab.id, targetUrl);
                await waitForTabReady(tab, step.waitMs ?? 4500, stepSig, true);
                this.recordTurnOriginRead(opts.turnId, tab.currentUrl);
                return { ok: true, output: `Navigated to ${redactSensitiveUrlParams(tab.currentUrl)}`, pageUrl: tab.currentUrl };
              }
              if (step.action === "wait") {
                const ms = Math.min(10_000, Math.max(50, step.waitMs ?? 500));
                await new Promise<void>((resolve) => {
                  const t = setTimeout(resolve, ms);
                  stepSig?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
                });
                return { ok: true, output: `Waited ${ms}ms`, pageUrl: tab.currentUrl };
              }
              if (step.action === "scroll") {
                const dir = step.direction ?? "down";
                const dy = dir === "up" ? -420 : dir === "down" ? 420 : 0;
                const dx = dir === "left" ? -320 : dir === "right" ? 320 : 0;
                const sRes = await tab.agentDOM.scrollSmooth(dy, { deltaX: dx, signal: stepSig });
                return { ok: sRes.success, output: sRes.message, error: sRes.success ? undefined : sRes.message, pageUrl: tab.currentUrl };
              }
              if (step.action === "press_key") {
                const k = step.key || step.value || "Enter";
                const kRes = await tab.agentDOM.pressKey(k, { signal: stepSig });
                return { ok: kRes.success, output: kRes.message, error: kRes.success ? undefined : kRes.message, pageUrl: tab.currentUrl };
              }
              if (step.action === "extract") {
                const read = await tab.agentDOM.readPage(false, stepSig);
                this.recordTurnOriginRead(opts.turnId, tab.currentUrl);
                const snippet = (read.textSnippet || read.title || "").slice(0, 2000);
                return { ok: true, output: snippet, pageUrl: tab.currentUrl };
              }
              // Target-based actions: click, type, select
              await tab.agentDOM.readPage(false, stepSig).catch(() => null);
              const tInput: Record<string, unknown> = {
                ...(step.target?.role ? { role: step.target.role } : {}),
                ...(step.target?.name ? { name: step.target.name } : {}),
                ...(step.target?.text ? { text: step.target.text } : {}),
                ...(step.target?.selector ? { selector: step.target.selector } : {}),
                ...(step.target?.index !== undefined ? { index: step.target.index } : {}),
              };
              const target = await resolveFlexibleTabTarget(tab, tInput, stepSig);
              if (step.action === "click") {
                const cRes = target.elementId
                  ? await tab.agentDOM.clickElement(target.elementId, { signal: stepSig })
                  : await tab.agentDOM.clickAtAbsolute(Number(target.x), Number(target.y), { signal: stepSig });
                return { ok: cRes.success, output: cRes.message, error: cRes.success ? undefined : cRes.message, pageUrl: tab.currentUrl };
              }
              if (step.action === "type") {
                const tRes = await tab.agentDOM.typeText(step.value ?? "", {
                  ...(target.elementId ? { elementId: target.elementId } : {}),
                  ...(typeof target.x === "number" ? { x: target.x, y: target.y } : {}),
                  ...(target.selector ? { selector: target.selector } : {}),
                  signal: stepSig,
                });
                return { ok: tRes.success, output: tRes.message, error: tRes.success ? undefined : tRes.message, pageUrl: tab.currentUrl };
              }
              if (step.action === "select") {
                if (!target.elementId) {
                  return { ok: false, error: "Select step requires a resolvable accessible elementId.", pageUrl: tab.currentUrl };
                }
                const selRes = await tab.agentDOM.selectOption(target.elementId, step.value ?? "", stepSig);
                return { ok: selRes.success, output: selRes.message, error: selRes.success ? undefined : selRes.message, pageUrl: tab.currentUrl };
              }
              return { ok: false, error: `Unsupported recipe step action: ${step.action}`, pageUrl: tab.currentUrl };
            },
          },
          signal,
        );
        return {
          output: wrapUntrusted("semantic_recipe_replay", JSON.stringify(replay)),
          isError: !replay.ok,
        };
      }

      if (name === "create_file") {
        const fileName = String(input.fileName ?? "notes.md");
        const content = String(input.content ?? "");
        const targetPath = resolveSafeOutputFilePath({ fileName, defaultExt: ".md" });
        const auth = await this.authorizeNonTabAction(
          "create_file",
          `Create or overwrite file "${path.basename(targetPath)}" inside Vizzard Downloads.`,
          {
            fileName: path.basename(targetPath),
            sizeBytes: Buffer.byteLength(content, "utf8"),
            sha256: crypto.createHash("sha256").update(content).digest("hex"),
          },
          { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal },
        );
        if (!auth.approved) return { output: auth.output, isError: true };
        await fsp.writeFile(targetPath, content, "utf8");
        const stat = await fsp.stat(targetPath);
        const previewUrl = buildReaderUrl(targetPath);
        if (input.openPreview !== false) {
          this.tabPool.createTab({ url: previewUrl, focus: true });
        }
        return {
          output: JSON.stringify({
            created: true,
            filePath: targetPath,
            fileName: path.basename(targetPath),
            sizeBytes: stat.size,
            previewUrl,
          }),
        };
      }

      if (name === "create_document") {
        const fileName = String(input.fileName ?? "document.docx");
        const title = String(input.title ?? "Untitled Document");
        const targetPath = resolveSafeOutputFilePath({ fileName, defaultExt: ".docx" });
        const auth = await this.authorizeNonTabAction(
          "create_document",
          `Create or overwrite document "${path.basename(targetPath)}" inside Vizzard Downloads.`,
          { fileName: path.basename(targetPath), title },
          { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal },
        );
        if (!auth.approved) return { output: auth.output, isError: true };
        const buf = generateDocxBuffer({
          title,
          subtitle: typeof input.subtitle === "string" ? input.subtitle : undefined,
          markdownBody: typeof input.markdownBody === "string" ? input.markdownBody : undefined,
          sections: Array.isArray(input.sections) ? (input.sections as never[]) : undefined,
        });
        await fsp.writeFile(targetPath, buf);
        const previewUrl = buildReaderUrl(targetPath);
        if (input.openPreview !== false) {
          this.tabPool.createTab({ url: previewUrl, focus: true });
        }
        return {
          output: JSON.stringify({
            created: true,
            filePath: targetPath,
            fileName: path.basename(targetPath),
            sizeBytes: buf.length,
            previewUrl,
          }),
        };
      }

      if (name === "create_presentation") {
        const fileName = String(input.fileName ?? "presentation.pptx");
        const title = String(input.title ?? "Presentation");
        const slides = Array.isArray(input.slides) ? (input.slides as never[]) : [{ title }];
        const targetPath = resolveSafeOutputFilePath({ fileName, defaultExt: ".pptx" });
        const auth = await this.authorizeNonTabAction(
          "create_presentation",
          `Create or overwrite presentation "${path.basename(targetPath)}" inside Vizzard Downloads.`,
          { fileName: path.basename(targetPath), title, slideCount: slides.length },
          { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal },
        );
        if (!auth.approved) return { output: auth.output, isError: true };
        const buf = generatePptxBuffer({ title, slides });
        await fsp.writeFile(targetPath, buf);
        const previewUrl = buildReaderUrl(targetPath);
        if (input.openPreview !== false) {
          this.tabPool.createTab({ url: previewUrl, focus: true });
        }
        return {
          output: JSON.stringify({
            created: true,
            filePath: targetPath,
            fileName: path.basename(targetPath),
            sizeBytes: buf.length,
            slideCount: slides.length,
            previewUrl,
          }),
        };
      }

      if (name === "create_spreadsheet") {
        const fileName = String(input.fileName ?? "spreadsheet.xlsx");
        const sheets = Array.isArray(input.sheets)
          ? (input.sheets as Array<{ name: string; rows: Array<Array<string | number | boolean>> }>)
          : [{ name: "Sheet1", rows: [["Item", "Value"]] }];
        const targetPath = resolveSafeOutputFilePath({ fileName, defaultExt: ".xlsx" });
        const auth = await this.authorizeNonTabAction(
          "create_spreadsheet",
          `Create or overwrite spreadsheet "${path.basename(targetPath)}" inside Vizzard Downloads.`,
          { fileName: path.basename(targetPath), sheetCount: sheets.length },
          { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal },
        );
        if (!auth.approved) return { output: auth.output, isError: true };
        const isCsv = path.extname(targetPath).toLowerCase() === ".csv";
        let payloadBuf: Buffer;
        if (isCsv) {
          const firstRows = sheets[0]?.rows ?? [];
          const csvText = firstRows
            .map((row) =>
              row
                .map((cell) => {
                  const s = String(cell ?? "");
                  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
                })
                .join(","),
            )
            .join("\n");
          payloadBuf = Buffer.from(csvText, "utf8");
        } else {
          payloadBuf = generateXlsxBuffer({ sheets });
        }
        await fsp.writeFile(targetPath, payloadBuf);
        const previewUrl = buildReaderUrl(targetPath);
        if (input.openPreview !== false) {
          this.tabPool.createTab({ url: previewUrl, focus: true });
        }
        return {
          output: JSON.stringify({
            created: true,
            filePath: targetPath,
            fileName: path.basename(targetPath),
            sizeBytes: payloadBuf.length,
            sheetCount: sheets.length,
            previewUrl,
          }),
        };
      }

      if (
        name === "tab_request_takeover" ||
        name === "tab_request_sign_in" ||
        name === "tab_request_payment"
      ) {
        const resolved = await this.resolveControllableTab(String(input.tabId || ""), sessionId, signal);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const purpose =
          name === "tab_request_sign_in"
            ? "sign-in"
            : name === "tab_request_payment"
              ? "payment"
              : "handoff";
        const reqPermMode = this.getSettings()?.ai?.permissionMode ?? "ask_necessary";
        if (
          reqPermMode === "ask_before_action" ||
          (reqPermMode !== "autopilot" && this.trustGate && opts.turnId)
        ) {
          const reqAuth = await this.authorizeNonTabAction(
            name,
            `Request owner ${purpose} handoff on ${redactSensitiveUrlParams(resolved.tab.currentUrl)}.`,
            { url: resolved.tab.currentUrl, purpose, reason: String(input.reason || "") },
            { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal },
          );
          if (!reqAuth.approved) {
            return { output: reqAuth.output, isError: true };
          }
        }
        await gate?.admit(true);
        this.pageDiffer.reset(resolved.tab.id);
        resolved.tab.agentDOM.resetDiffState?.();
        this.tabPool.focusTab(resolved.tab.id);
        const outcome = await this.userRequests.requestPage({
          tab: resolved.tab,
          sessionId,
          toolCallId: opts.toolCallId,
          purpose,
          reason: String(input.reason || `Please complete ${purpose} and hand the tab back.`),
          signal,
        });
        return {
          output: `User takeover (${purpose}) finished with status: ${outcome.status}${outcome.reason ? ` (${outcome.reason})` : ""}`,
          isError: outcome.status === "failed",
        };
      }

      if (name === "ask_user") {
        await gate?.admit(true);
        const attached =
          typeof input.tabId === "string" ? this.tabPool.getTab(input.tabId) : undefined;
        const options = Array.isArray(input.options)
          ? input.options.map(String).filter(Boolean)
          : ["Continue", "Stop"];
        const res = await this.userRequests.requestQuestion({
          sessionId,
          toolCallId: opts.toolCallId,
          reason: String(input.prompt || "Need input to continue"),
          questions: [
            {
              id: "q1",
              prompt: String(input.prompt || "How would you like to proceed?"),
              options: options.length > 0 ? options : ["Continue", "Cancel"],
            },
          ],
          attachedTab: attached,
          signal,
        });
        return {
          output: `User question status=${res.status}${res.reply ? ` reply=${JSON.stringify(res.reply)}` : ""}`,
        };
      }

      if (name === "session_rag_search") {
        const rootSession = getRootSessionId(sessionId);
        const query = String(input.query ?? "").trim();
        if (!query) {
          return { output: "session_rag_search requires a non-empty `query`.", isError: true };
        }
        const docId = typeof input.docId === "string" && input.docId.trim() ? input.docId.trim() : undefined;
        const topK =
          typeof input.topK === "number" && Number.isFinite(input.topK)
            ? Math.max(1, Math.min(12, Math.floor(input.topK)))
            : 5;
        const hits = this.sessionRag.search(rootSession, query, { docId, topK });
        return {
          output: wrapUntrusted(
            "session_rag_chunks",
            JSON.stringify({ count: hits.length, chunks: hits }),
          ),
        };
      }

      if (name === "memory_search") {
        if (!this.memoryService) {
          return { output: "Memory service is unavailable in this session.", isError: true };
        }
        const isIncog =
          this.memoryService.isEphemeral() ||
          Boolean(this.tabPool.listTabs?.().some((t) => isIncognitoWorkspace(t.workspaceId)));
        if (isIncog) {
          return { output: "Memory search is disabled in Incognito.", isError: true };
        }
        const rawQuery = String(input.query ?? "").trim();
        const area =
          typeof input.area === "string" &&
          (MEMORY_AREAS as readonly string[]).includes(input.area)
            ? (input.area as MemoryArea)
            : undefined;
        const limit =
          typeof input.limit === "number" && Number.isFinite(input.limit)
            ? Math.max(1, Math.min(30, Math.floor(input.limit)))
            : 10;
        if (!rawQuery || rawQuery === "*") {
          const entries = this.memoryService
            .getState()
            .entries.filter((e) => !area || e.area === area)
            .slice(0, limit)
            .map((e) => ({
              id: e.id,
              path: `${e.area}/${e.slug}`,
              title: e.title,
              status: e.status,
              text: e.text,
              ...(e.expires ? { expires: e.expires } : {}),
              updatedAt: e.updatedAt,
            }));
          return {
            output: wrapUntrusted("memory_search_results", JSON.stringify({ count: entries.length, entries })),
          };
        }
        const matches = this.memoryService.searchEntries(rawQuery, { area, limit }).map((m) => ({
          id: m.entry.id,
          path: `${m.entry.area}/${m.entry.slug}`,
          title: m.entry.title,
          status: m.entry.status,
          text: m.entry.text,
          ...(m.excerpt ? { excerpt: m.excerpt } : {}),
          ...(m.entry.expires ? { expires: m.entry.expires } : {}),
          score: m.score,
          updatedAt: m.entry.updatedAt,
        }));
        return {
          output: wrapUntrusted("memory_search_results", JSON.stringify({ count: matches.length, entries: matches })),
        };
      }

      if (name === "memory_save") {
        if (!this.memoryService) {
          return { output: "Memory service is unavailable in this session.", isError: true };
        }
        const isIncog =
          this.memoryService.isEphemeral() ||
          Boolean(this.tabPool.listTabs?.().some((t) => isIncognitoWorkspace(t.workspaceId)));
        if (isIncog) {
          return { output: "Memory cannot be modified in Incognito.", isError: true };
        }
        let trustedOwnerText = typeof opts.ownerPromptText === "string" ? opts.ownerPromptText : "";
        let sourceMessageId = opts.turnId || "";
        if (!trustedOwnerText && this.database && !this.database.isClosed() && opts.turnId) {
          const directRow = this.database.primary.get<{ id: string; text: string }>(
            `SELECT id, text FROM messages
             WHERE owner_id = 'owner-local'
               AND turn_id = ?
               AND role = 'user'
               AND approval_answer IS NULL
               AND hidden_at IS NULL
             ORDER BY created_at DESC LIMIT 1`,
            opts.turnId,
          );
          if (directRow) {
            trustedOwnerText = directRow.text;
            sourceMessageId = directRow.id;
          } else if (opts.threadId) {
            const eligible = fetchEligibleOwnerMessages(this.database, "owner-local", {
              limit: 15,
              descending: true,
            });
            const turnMsg = eligible.find((m) => m.threadId === opts.threadId);
            if (turnMsg) {
              trustedOwnerText = turnMsg.text;
              sourceMessageId = turnMsg.id;
            }
          }
        }
        if (!trustedOwnerText.trim()) {
          return {
            output:
              "Rejected memory_save: no active owner message is bound to this turn. Memory can only be saved from direct owner statements.",
            isError: true,
          };
        }
        const saveRes = this.memoryService.saveFromVerifiedOwnerQuote({
          area: String(input.area ?? "") as MemoryArea,
          ...(typeof input.slug === "string" ? { slug: input.slug } : {}),
          ...(typeof input.title === "string" ? { title: input.title } : {}),
          text: String(input.text ?? ""),
          quote: String(input.quote ?? ""),
          ownerMessageText: trustedOwnerText,
          sourceId: sourceMessageId || "owner-turn",
          ...(typeof input.expires === "string" ? { expires: input.expires } : {}),
          ...(Array.isArray(input.replaces)
            ? { replaces: input.replaces.filter((x): x is string => typeof x === "string") }
            : {}),
        });
        if (saveRes.error || !saveRes.entry) {
          return { output: saveRes.error || "Failed to save memory.", isError: true };
        }
        return {
          output: `Saved memory "${saveRes.entry.area}/${saveRes.entry.slug}" (${saveRes.entry.title}).`,
        };
      }

      if (name === "memory_forget") {
        if (!this.memoryService) {
          return { output: "Memory service is unavailable in this session.", isError: true };
        }
        const isIncog =
          this.memoryService.isEphemeral() ||
          Boolean(this.tabPool.listTabs?.().some((t) => isIncognitoWorkspace(t.workspaceId)));
        if (isIncog) {
          return { output: "Memory cannot be modified in Incognito.", isError: true };
        }
        const targetPath = String(input.path ?? input.id ?? "").trim();
        const permMode = this.getSettings()?.ai?.permissionMode ?? "ask_necessary";
        if (!opts.turnId || permMode === "ask_before_action") {
          const auth = await this.authorizeNonTabAction(
            "memory_forget",
            `Forget saved owner memory "${targetPath}".`,
            { path: targetPath },
            { sessionId, toolCallId: opts.toolCallId, turnId: opts.turnId, signal },
          );
          if (!auth.approved) return { output: auth.output, isError: true };
        }
        const forgetRes = this.memoryService.forgetByPathOrId(targetPath);
        if (forgetRes.error || !forgetRes.archived) {
          return { output: forgetRes.error || "Memory entry not found.", isError: true };
        }
        forgetSentMemory(sessionId);
        return {
          output: `Archived memory "${forgetRes.archived.area}/${forgetRes.archived.slug}" (${forgetRes.archived.id}).`,
        };
      }

      if (name === "external_mcp_servers") {
        if (!this.integrations?.listConnections) {
          return { output: "No external MCP services are configured in this workspace." };
        }
        const connections = await this.integrations.listConnections();
        const publicList = connections.map(({ id, name: srvName, endpoint, authType, status, toolCount }) => ({
          id,
          name: srvName,
          namespace: srvName.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
          endpoint,
          authType,
          status,
          toolCount,
        }));
        return {
          output: wrapUntrusted("external_mcp_servers", JSON.stringify(publicList)),
        };
      }

      if (name === "external_mcp_tools") {
        if (!this.integrations?.listConnections || !this.integrations.listTools) {
          return { output: "External MCP integration is unavailable.", isError: true };
        }
        const serverRef = String(input.serverId ?? "").trim();
        if (!serverRef) {
          return { output: "serverId is required.", isError: true };
        }
        const connections = await this.integrations.listConnections();
        const target = findExternalServerConnection(connections, serverRef);
        if (!target) {
          return { output: `External MCP server "${serverRef}" was not found.`, isError: true };
        }
        const refresh = input.refresh === true;
        const tools =
          refresh && this.integrations.refreshTools
            ? await this.integrations.refreshTools(target.id, signal)
            : await this.integrations.listTools(target.id, refresh, signal);
        const queryTokens = String(input.query ?? "")
          .toLowerCase()
          .trim()
          .split(/[^a-z0-9]+/)
          .filter(Boolean);
        const filtered =
          queryTokens.length > 0
            ? tools.filter((t) => {
                const hay = `${t.name} ${t.description ?? ""}`.toLowerCase();
                return queryTokens.every((tok) => hay.includes(tok));
              })
            : tools;
        const includeSchemas =
          typeof input.includeSchemas === "boolean"
            ? input.includeSchemas
            : queryTokens.length > 0 || filtered.length <= 25;
        if (includeSchemas) {
          return {
            output: wrapUntrusted("external_mcp_tools", JSON.stringify(filtered)),
          };
        }
        const compact = filtered.map((t) => ({
          name: t.name,
          description: (t.description ?? "").slice(0, 180),
          readOnly: t.readOnly,
          required: Array.isArray((t.inputSchema as { required?: unknown })?.required)
            ? (t.inputSchema as { required: string[] }).required
            : [],
        }));
        return {
          output: wrapUntrusted(
            "external_mcp_tools",
            JSON.stringify({
              totalTools: tools.length,
              returned: compact.length,
              note: "Compact catalog returned to save context. Call external_mcp_tools with `query` (e.g. 'create page') to fetch full inputSchema for specific tools before calling external_mcp_call.",
              tools: compact,
            }),
          ),
        };
      }

      if (name === "external_mcp_call" || name.startsWith("mcp__")) {
        if (!this.integrations?.listConnections || !this.integrations.listTools) {
          return { output: "External MCP integration is unavailable.", isError: true };
        }
        let serverRef = String(input.serverId ?? "").trim();
        let toolName = String(input.toolName ?? "").trim();
        let args: Record<string, unknown> = {};

        const parseArgsJsonObject = (raw: string, fieldLabel: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } => {
          const trimmed = raw.trim();
          if (!trimmed) return { ok: true, value: {} };
          try {
            const parsed: unknown = JSON.parse(trimmed);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              return { ok: false, error: `${fieldLabel} must decode to a JSON object.` };
            }
            return { ok: true, value: parsed as Record<string, unknown> };
          } catch (parseErr) {
            return {
              ok: false,
              error: `Invalid JSON in ${fieldLabel}: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
            };
          }
        };

        if (name.startsWith("mcp__")) {
          const rest = name.slice(5);
          const sepIdx = rest.indexOf("__");
          if (sepIdx <= 0) {
            return { output: `Invalid MCP tool identifier: ${name}`, isError: true };
          }
          serverRef = rest.slice(0, sepIdx);
          toolName = rest.slice(sepIdx + 2);
          args = input;
        } else if (typeof input.argumentsJson === "string" && input.argumentsJson.trim()) {
          const parsed = parseArgsJsonObject(input.argumentsJson, "argumentsJson");
          if (!parsed.ok) return { output: parsed.error, isError: true };
          args = parsed.value;
        } else if (typeof input.arguments === "string") {
          const parsed = parseArgsJsonObject(input.arguments, "arguments");
          if (!parsed.ok) return { output: parsed.error, isError: true };
          args = parsed.value;
        } else if (input.arguments && typeof input.arguments === "object" && !Array.isArray(input.arguments)) {
          const rawObj = input.arguments as Record<string, unknown>;
          const keys = Object.keys(rawObj);
          if (keys.length === 1 && keys[0] === "_" && typeof rawObj._ === "string") {
            // Unwrap Gemini-sanitized placeholder wrapper `{ "_": "{...}" }` cleanly.
            const parsed = parseArgsJsonObject(rawObj._, "arguments._");
            if (!parsed.ok) return { output: parsed.error, isError: true };
            args = parsed.value;
          } else {
            args = rawObj;
          }
        }

        if (!serverRef || !toolName) {
          return { output: "serverId and toolName are required.", isError: true };
        }

        const connections = await this.integrations.listConnections();
        const target = findExternalServerConnection(connections, serverRef);
        if (!target) {
          return { output: `External MCP server "${serverRef}" was not found.`, isError: true };
        }

        const tools = await this.integrations.listTools(target.id, false, signal);
        const selected = tools.find((t) => t.name === toolName);
        if (!selected) {
          return {
            output: `Tool "${toolName}" is not offered by MCP server "${target.name}".`,
            isError: true,
          };
        }

        // Remote MCP readOnlyHint annotations are untrusted hints and must never bypass confirmation.
        {
          const permMode = this.getSettings()?.ai?.permissionMode ?? "ask_necessary";
          let approved = false;
          if (permMode === "autopilot") {
            approved = true;
          } else if (this.confirmExternalMcpTool) {
            await gate?.admit(true);
            approved = await this.confirmExternalMcpTool({
              serverId: target.id,
              serverName: target.name,
              toolName,
              readOnly: selected.readOnly,
              args,
              signal,
            });
          } else {
            let coveredByTrust = false;
            if (permMode !== "ask_before_action" && this.trustGate && opts.turnId) {
              const trustVerdict = await this.trustGate
                .check(opts.turnId, "external_mcp_call", { serverId: target.id, serverName: target.name, toolName, args }, signal)
                .catch(() => ({ run: false }));
              coveredByTrust = trustVerdict.run;
            }
            if (coveredByTrust) {
              approved = true;
            } else {
              await gate?.admit(true);
              const fullArgs = redactSecretText(JSON.stringify(args), this.getSecrets?.() ?? []);
              const argPreview =
                fullArgs.length > 1200 ? `${fullArgs.slice(0, 1200)}... [truncated]` : fullArgs;
              const res = await this.userRequests.requestQuestion({
                sessionId,
                toolCallId: opts.toolCallId,
                reason: `External service "${target.name}" wants to run tool "${toolName}"${argPreview && argPreview !== "{}" ? ` with ${argPreview}` : ""}.`,
                questions: [
                  {
                    id: "mcp_approval",
                    prompt: `Allow "${target.name}" -> "${toolName}"?`,
                    options: ["Allow once", "Deny"],
                  },
                ],
                signal,
              });
              approved = res.status === "answered" && res.reply === "Allow once";
            }
          }
          if (!approved) {
            return {
              output: `External MCP action "${toolName}" on "${target.name}" was declined by the user.`,
              isError: true,
            };
          }
        }

        const mcpExfil = await this.enforceCrossOriginExfilGuard(
          opts.turnId,
          `mcp://${target.name}`,
          "external_mcp_call",
          `Call external MCP "${target.name}" -> "${toolName}"`,
          { sessionId, toolCallId: opts.toolCallId, signal },
        );
        if (!mcpExfil.ok) {
          return { output: mcpExfil.error, isError: true };
        }
        const result = await this.integrations.callTool(target.id, toolName, args, signal);
        this.recordTurnOriginRead(opts.turnId, `mcp:${target.name}`);
        return {
          output: wrapUntrusted(`external_mcp_${toolName}`, JSON.stringify(result ?? null)),
        };
      }

      return { output: `Unknown tool: ${name}`, isError: true };
    } catch (err) {
      const notRun =
        Boolean((err as { notRun?: boolean } | null)?.notRun) ||
        err instanceof BrowserTargetChangedError;
      if (notRun) {
        const store = this.approvalExecStorage.getStore();
        if (store) store.notRunError = err;
      }
      return {
        output: err instanceof Error ? err.message : String(err),
        isError: true,
      };
    }
  }
}
