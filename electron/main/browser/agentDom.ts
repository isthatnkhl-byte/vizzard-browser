import crypto from "node:crypto";
import type { WebContents } from "electron";
import type { BrowserHandoffInput } from "../../../shared/browserHandoff";
import type { AgentCursorState } from "../../../shared/types";
import type { TabOperationsGuard } from "../core/tabOperations";
import {
  computeBrowserTargetKey,
  verifyBrowserTargetBinding,
  type BrowserTargetBindingProof,
} from "../trust/approvalTargets";
import {
  BrowserScriptWritesError,
} from "../agent/browserRun";
import {
  waitForPageCondition,
  type TabWaitOptions,
  type TabWaitResult,
} from "../agent/browserWatch";
import { BrowserActionError } from "../ports/computer";
import {
  createCdpPrivateTransport,
  createDevtoolsPrivateController,
  normalizeExactOrigin,
  type DevtoolsPrivateController,
} from "./devtoolsPrivate";
import {
  createPageDiffer,
  filterSnapshotLines,
  type PageDifferFormatResult,
} from "./pageDiff";
import {
  ACTION_SNAPSHOT_MAX_CHARS,
  BrowserTargetChangedError,
  CdpSessionController,
  SNAPSHOT_MAX_CHARS,
  SPECIAL_VALUE_INPUT_TYPES,
  clipBrowserOutput,
  formatOpenDialogMessage,
  parseKeyComboString,
  parseModifierFlags,
  redactBrowserText,
  redactBrowserUrl,
  resolveCdpKeySpec,
  type CdpAXNode,
  type CdpAccessibilityTreeBundle,
  type CdpDebuggerLike,
} from "./cdpSession";

export {
  ACTION_SNAPSHOT_MAX_CHARS,
  BrowserTargetChangedError,
  SNAPSHOT_MAX_CHARS,
  clipBrowserOutput,
  redactBrowserText,
  redactBrowserUrl,
};

export class BrowserLockedError extends Error {
  readonly statusCode = 423;
  constructor(message = "Browser observations are paused while a private document is active.") {
    super(message);
    this.name = "BrowserLockedError";
  }
}

export interface HandoffTypedLogin {
  origin: string;
  username: string;
  password: string;
}

export interface IndexedElement {
  elementId: string;
  refVersion?: number;
  tag: string;
  role?: string;
  name?: string;
  placeholder?: string;
  href?: string;
  type?: string;
  isSensitive?: boolean;
  isContentEditable?: boolean;
  disabled?: boolean;
  checked?: boolean | "mixed";
  expanded?: boolean;
  focused?: boolean;
  selected?: boolean;
  isNew?: boolean;
  valuePreview?: string;
  scroll?: { x: number; y: number; maxX: number; maxY: number };
  bounds: { x: number; y: number; width: number; height: number };
}

export interface SemanticRefEntry {
  ref: string;
  version: number;
  backendNodeId?: number;
  sessionId?: string;
  frameId: string;
  loaderId: string;
  role: string;
  name: string;
  value?: string;
  checked?: boolean | "mixed";
  disabled?: boolean;
  expanded?: boolean;
  focused?: boolean;
  selected?: boolean;
  isSensitive?: boolean;
  controlBox?: { x: number; y: number; width: number; height: number };
  fallbackKey?: string;
}

export type AutoScreenshotReason =
  | "sparse_ax"
  | "canvas_dominant"
  | "iframe_dominant"
  | "visual_content_image"
  | "visual_prompt";

export interface AutoScreenshotDecisionInput {
  elements: ReadonlyArray<{
    role?: string;
    tag: string;
    bounds?: { x: number; y: number; width: number; height: number };
  }>;
  viewport: { width: number; height: number };
  prompt?: string;
  /** When true (selector-scoped reads), skip sparse_ax auto-screenshots unless visual/canvas triggers. */
  isScoped?: boolean;
  /** Largest viewport-area ratio of any visible unlabeled content <img> (width>=140, height>=100). */
  unlabeledImageRatio?: number;
  /** Visible body text length for distinguishing visual-centric pages (quizzes, photos, charts) from long articles. */
  textLength?: number;
}

export function promptRequestsVisualInspection(prompt: string | undefined): boolean {
  if (!prompt) return false;
  return /\b(screenshot|screen\s*shot|look(?:s|ing)?\s+like|how\s+(?:does|do)\s+(?:it|this|the\s+page|the\s+ui|the\s+site|that)\s+look|visual(?:ly)?|layout|design|color|colour|theme|style|css|overlap(?:ping)?|aligned|alignment|cropped|cutoff|cut\s+off|broken\s+ui|render(?:ed|ing)?|canvas|game|chart|graph|diagram|image|picture|photo|icon|logo|thumbnail|see\s+(?:the\s+|this\s+)?(?:page|screen|tab|button|image))\b/i.test(
    prompt,
  );
}

/**
 * Pure AXTree-first decision helper: skips screenshots on normal semantic DOM pages
 * and enables vision only when visual inspection is requested, a <canvas> or game
 * <iframe> dominates the viewport, or the AX tree is sparse (<5 interactive controls).
 */
export function shouldAutoCaptureScreenshot(
  input: AutoScreenshotDecisionInput,
): { capture: boolean; reason?: AutoScreenshotReason } {
  if (promptRequestsVisualInspection(input.prompt)) {
    return { capture: true, reason: "visual_prompt" };
  }
  const vpW = Math.max(1, input.viewport.width || 1280);
  const vpH = Math.max(1, input.viewport.height || 800);
  const vpArea = vpW * vpH;

  let controlCount = 0;
  let maxCanvasRatio = 0;
  let maxIframeRatio = 0;

  for (const el of input.elements) {
    const tag = (el.tag || "").toLowerCase();
    const role = (el.role || "").toLowerCase();
    const isCanvas = tag === "canvas" || role === "canvas";
    const isIframe = tag === "iframe" || role === "iframe";
    const b = el.bounds;
    if (b && b.width > 0 && b.height > 0) {
      const visW = Math.max(0, Math.min(vpW, b.x + b.width) - Math.max(0, b.x));
      const visH = Math.max(0, Math.min(vpH, b.y + b.height) - Math.max(0, b.y));
      const ratio = (visW * visH) / vpArea;
      if (isCanvas) {
        if (ratio > maxCanvasRatio) maxCanvasRatio = ratio;
        continue;
      }
      if (isIframe) {
        if (ratio > maxIframeRatio) maxIframeRatio = ratio;
        continue;
      }
    } else if (isCanvas || isIframe) {
      continue;
    }
    controlCount += 1;
  }

  if (maxCanvasRatio >= 0.25) {
    return { capture: true, reason: "canvas_dominant" };
  }
  if (maxIframeRatio >= 0.35) {
    return { capture: true, reason: "iframe_dominant" };
  }
  if (
    !input.isScoped &&
    (input.unlabeledImageRatio ?? 0) >= 0.06 &&
    (input.textLength ?? 0) < 600
  ) {
    return { capture: true, reason: "visual_content_image" };
  }
  if (!input.isScoped && controlCount < 5) {
    return { capture: true, reason: "sparse_ax" };
  }
  return { capture: false };
}

export interface ScreenshotCaptureOptions {
  selector?: string;
  rect?: { x: number; y: number; width: number; height: number };
  annotate?: boolean;
  /** Refresh live DOM interactive elements before annotating so Set-of-Mark badges never use stale refs. Defaults to true. */
  refreshRefs?: boolean;
}

export interface ScreenshotMarkEntry {
  mark: number;
  elementId: string;
  role: string;
  name: string;
  centerX: number;
  centerY: number;
  box: { x: number; y: number; width: number; height: number };
}

export interface ScreenshotCaptureResult {
  base64: string;
  width: number;
  height: number;
  cropOffset?: { x: number; y: number };
  marks?: ScreenshotMarkEntry[];
}

export interface PageReadResult {
  url: string;
  title: string;
  loaderId?: string;
  summaryLines: string[];
  formattedSnapshot?: string;
  diffResult?: PageDifferFormatResult;
  truncated?: boolean;
  elements: IndexedElement[];
  textSnippet: string;
  focusedElement: Record<string, unknown> | null;
  viewport: { width: number; height: number; deviceScaleFactor: number };
  screenshotBase64?: string;
  autoScreenshotReason?: AutoScreenshotReason;
}

export interface AgentDomHost {
  id: string;
  webContents: WebContents;
  agentOperations: TabOperationsGuard;
  isControlActiveForAgent(): boolean;
  setAgentCursor(cursor: AgentCursorState | null): void;
  getViewportBounds(): { width: number; height: number };
  getControlPopupPos?: () => { x: number; y: number } | null;
}

const INTERACTIVE_AX_ROLES = new Set<string>([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "slider",
  "spinbutton",
  "treeitem",
  "listbox",
  "scrollbar",
]);

const SKIPPED_AX_ROLES = new Set<string>([
  "none",
  "generic",
  "StaticText",
  "InlineTextBox",
  "LineBreak",
  "RootWebArea",
  "Ignored",
]);

function getAxProperty(node: CdpAXNode, propName: string): unknown {
  const prop = node.properties?.find((p) => p.name === propName);
  return prop?.value?.value;
}

function isSensitiveAxNode(node: CdpAXNode, role: string, name: string): boolean {
  if (getAxProperty(node, "protected") === true) return true;
  if (role === "textbox" && /password|passcode|otp|cvv|card number|secret/i.test(name)) {
    return true;
  }
  return false;
}

/**
 * Pure extractor turning CDP `Accessibility.getFullAXTree` bundles (main + child frames)
 * into semantic refs (`@e1..@eN`) and concise formatted lines without touching DOM attributes.
 */
export function buildSemanticRefsFromAXTrees(
  bundles: CdpAccessibilityTreeBundle[],
  secrets: Iterable<string> = [],
): {
  refs: SemanticRefEntry[];
  summaryLines: string[];
  focusedIndex?: number;
} {
  const refs: SemanticRefEntry[] = [];
  const summaryLines: string[] = [];
  const seenKeys = new Set<string>();
  let seq = 0;
  let focusedIndex: number | undefined;

  for (const bundle of bundles) {
    for (const node of bundle.nodes) {
      if (node.ignored) continue;
      const role = String(node.role?.value ?? "").trim();
      if (!role || SKIPPED_AX_ROLES.has(role)) continue;

      const focusable = getAxProperty(node, "focusable") === true;
      if (!INTERACTIVE_AX_ROLES.has(role) && !focusable) continue;
      if (!node.backendDOMNodeId) continue;

      const dedupeKey = `${bundle.sessionId ?? "root"}:${node.backendDOMNodeId}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      const rawName = String(node.name?.value ?? "").replace(/\s+/g, " ").trim();
      const safeName = redactBrowserText(rawName, secrets).slice(0, 120);
      const sensitive = isSensitiveAxNode(node, role, safeName);

      const rawVal = node.value?.value !== undefined ? String(node.value.value) : undefined;
      const safeVal =
        rawVal !== undefined && rawVal !== ""
          ? sensitive
            ? "[REDACTED]"
            : redactBrowserText(rawVal.replace(/\s+/g, " "), secrets).slice(0, 80)
          : undefined;

      const checkedProp = getAxProperty(node, "checked");
      const checked: boolean | "mixed" | undefined =
        checkedProp === "mixed"
          ? "mixed"
          : checkedProp === "true" || checkedProp === true
            ? true
            : checkedProp === "false" || checkedProp === false
              ? false
              : undefined;
      const disabled = getAxProperty(node, "disabled") === true ? true : undefined;
      const expandedProp = getAxProperty(node, "expanded");
      const expanded = typeof expandedProp === "boolean" ? expandedProp : undefined;
      const focused = getAxProperty(node, "focused") === true ? true : undefined;
      const selected = getAxProperty(node, "selected") === true ? true : undefined;
      const required = getAxProperty(node, "required") === true ? true : undefined;
      const readonly = getAxProperty(node, "readonly") === true ? true : undefined;

      const resolvedFrameId = node.frameId ?? bundle.frameId;
      const resolvedLoaderId =
        bundle.frameLoaderById?.get(resolvedFrameId) ?? bundle.loaderId;

      seq += 1;
      const ref = `@e${seq}`;

      const entry: SemanticRefEntry = {
        ref,
        version: seq,
        backendNodeId: node.backendDOMNodeId,
        sessionId: bundle.sessionId,
        frameId: resolvedFrameId,
        loaderId: resolvedLoaderId,
        role,
        name: safeName,
        value: safeVal,
        checked,
        disabled,
        expanded,
        focused,
        selected,
        isSensitive: sensitive || undefined,
      };
      refs.push(entry);
      if (focused) {
        focusedIndex = refs.length - 1;
      }

      const attrs: string[] = [role];
      if (safeName) attrs.push(JSON.stringify(safeName));
      if (safeVal !== undefined) attrs.push(`value=${JSON.stringify(safeVal)}`);
      if (checked === true) attrs.push("checked");
      else if (checked === "mixed") attrs.push("checked=mixed");
      if (expanded !== undefined) attrs.push(expanded ? "expanded" : "collapsed");
      if (selected) attrs.push("selected");
      if (required) attrs.push("required");
      if (readonly) attrs.push("readonly");
      if (disabled) attrs.push("disabled");
      if (focused) attrs.push("focused");
      attrs.push(ref);

      summaryLines.push(`[${attrs.join(" ")}]`);
      if (seq >= 360) break;
    }
    if (seq >= 360) break;
  }

  return { refs, summaryLines, focusedIndex };
}

/**
 * Read-only non-mutating fallback indexer (used ONLY when CDP Accessibility tree is
 * unavailable or for non-ARIA canvas widgets). Stores element references inside an
 * in-page Map/WeakRef lookup — ZERO DOM `vz-*` attributes written onto React/Vue nodes!
 */
function buildReadonlyDomSnapshotScript(scopeSelector?: string): string {
  const scopeLiteral = scopeSelector ? JSON.stringify(scopeSelector) : "null";
  return `(() => {
  const scopeSel = ${scopeLiteral};
  let scopeEl = document;
  if (scopeSel) {
    try {
      scopeEl = document.querySelector(scopeSel);
    } catch (err) {
      return { selectorError: 'Invalid selector ' + JSON.stringify(scopeSel) + ': SyntaxError: ' + String(err && err.message || err) };
    }
    if (!scopeEl) {
      return { selectorError: 'Selector ' + JSON.stringify(scopeSel) + ' did not match any element' };
    }
  }
  const roots = [scopeEl];
  for (let i = 0; i < roots.length; i++) {
    const r = roots[i];
    if (!r || !r.querySelectorAll) continue;
    for (const el of r.querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
    }
  }
  const store = scopeSel && globalThis.__vzReadonlyNodes instanceof Map
    ? globalThis.__vzReadonlyNodes
    : (globalThis.__vzReadonlyNodes = new Map());
  let seq = store.size + 1;
  const clip = (txt, max = 90) => {
    const flat = String(txt || '').replace(/\\s+/g, ' ').trim();
    return flat.length > max ? flat.slice(0, max - 1) + '...' : flat;
  };
  const isSensitiveInput = (el) => {
    const t = (el.getAttribute('type') || '').toLowerCase();
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    return t === 'password' || ac.includes('one-time-code') || ac.includes('cc-');
  };
  const interactiveSelector = [
    'a[href]', 'a[download]', 'button', 'input', 'textarea', 'select', 'summary', 'details',
    'label[for]', 'video[controls]', 'audio[controls]', 'canvas', 'iframe', '[draggable="true"]',
    '[onclick]', '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]',
    '[role="option"]', '[role="treeitem"]', '[role="gridcell"]', '[role="row"]',
    '[role="checkbox"]', '[role="radio"]', '[role="switch"]', '[role="combobox"]',
    '[role="slider"]', '[role="scrollbar"]', '[role="spinbutton"]', '[contenteditable="true"]', '[contenteditable=""]',
    '[tabindex]', 'input[type="range"]'
  ].join(',');

  const seen = new Set();
  const elements = [];
  const hiddenControlNames = [];
  const vpW = window.innerWidth || 1280;
  const vpH = window.innerHeight || 800;
  const isElementVisible = (el) => {
    if (!el || el.nodeType !== 1) return true;
    const t = el.tagName ? el.tagName.toLowerCase() : '';
    if (t === 'script' || t === 'style' || t === 'noscript' || t === 'template') return false;
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 32) {
      depth += 1;
      const st = getComputedStyle(cur);
      if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
      if (parseFloat(st.opacity || '1') === 0) return false;
      if (st.display !== 'contents') {
        if (typeof cur.checkVisibility === 'function') {
          try {
            if (!cur.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
          } catch {}
        }
        if (typeof cur.getBoundingClientRect === 'function') {
          const r = cur.getBoundingClientRect();
          if (r && (r.width > 0 || r.height > 0) && (r.right < -500 || r.left > Math.max(vpW * 4, 5000))) return false;
        }
      }
      cur = cur.parentElement;
    }
    return true;
  };
  const pushDomEl = (el, opts) => {
    if (seen.has(el)) return;
    seen.add(el);
    const rect = el.getBoundingClientRect();
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'hidden') return;
    if (!isElementVisible(el) || rect.width <= 0 || rect.height <= 0) {
      const hiddenName = clip(el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '', 120).toLowerCase();
      if (hiddenName && hiddenControlNames.length < 200) hiddenControlNames.push(hiddenName);
      return;
    }
    if (tag === 'iframe' && (rect.width < 40 || rect.height < 40)) return;
    if (tag === 'canvas' && (rect.width < 24 || rect.height < 24)) return;
    const fallbackKey = (scopeSel ? 'ro-s-' : 'ro-') + (seq++);
    store.set(fallbackKey, el);
    const sensitive = isSensitiveInput(el);
    const role = opts.forceRole || el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag === 'input' ? 'textbox' : tag);
    const inferFallbackName = (node) => {
      const attrs = ['data-tooltip', 'data-tip', 'data-label', 'data-title', 'data-action', 'data-testid'];
      for (const a of attrs) {
        const v = (node.getAttribute(a) || '').trim();
        if (v) return v.replace(/[-_]+/g, ' ');
      }
      const descId = (node.getAttribute('aria-describedby') || '').trim().split(/\\s+/)[0];
      if (descId) {
        const descEl = document.getElementById(descId);
        const dt = (descEl && (descEl.innerText || descEl.textContent) || '').trim();
        if (dt) return dt;
      }
      const img = node.querySelector && node.querySelector('img[alt]');
      if (img && (img.getAttribute('alt') || '').trim()) return img.getAttribute('alt').trim();
      const svgTitle = node.querySelector && node.querySelector('svg title');
      if (svgTitle && (svgTitle.textContent || '').trim()) return svgTitle.textContent.trim();
      const iconEl = node.querySelector && node.querySelector('svg, i, [class*="icon"]');
      if (iconEl) {
        const cls = typeof iconEl.className === 'string' ? iconEl.className : (iconEl.getAttribute && iconEl.getAttribute('class')) || '';
        const m = cls.match(/(?:lucide|fa|bi|ri|ti|icon|heroicon|tabler)-([a-z0-9-]{2,28})/i);
        if (m && m[1]) return m[1].replace(/-/g, ' ');
        const iconTestId = (iconEl.getAttribute && (iconEl.getAttribute('data-icon') || iconEl.getAttribute('data-testid'))) || '';
        if (iconTestId.trim()) return iconTestId.trim().replace(/[-_]+/g, ' ');
      }
      return '';
    };
    const rawName = (el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || el.getAttribute('placeholder') || el.innerText || el.textContent || '').trim() || inferFallbackName(el);
    const val = (tag === 'input' || tag === 'textarea' || tag === 'select') && !sensitive ? (el.value ?? '') : '';
    const selectOptions = tag === 'select' && el.options
      ? Array.from(el.options).slice(0, 12).map((o) => {
          const lbl = clip((o.text || o.value || '').trim(), 28);
          return o.disabled ? lbl + ' (disabled)' : lbl;
        }).filter(Boolean)
      : undefined;
    const isPortalOption = Boolean(el.closest && el.closest('[role="listbox"], [role="menu"], [role="dialog"]'));
    const inViewport = rect.bottom >= 0 && rect.top <= vpH && rect.right >= 0 && rect.left <= vpW;
    elements.push({
      fallbackKey,
      tag,
      role,
      name: clip(rawName, 100) || undefined,
      type: el.getAttribute('type') || undefined,
      isSensitive: sensitive || undefined,
      isContentEditable: el.isContentEditable || undefined,
      disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true' || undefined,
      checked: typeof el.checked === 'boolean' ? el.checked : undefined,
      valuePreview: sensitive ? (el.value ? '[REDACTED]' : undefined) : (val ? clip(val, 60) : undefined),
      selectOptions: selectOptions && selectOptions.length ? selectOptions : undefined,
      isPortalOption: isPortalOption || undefined,
      scrollHint: opts.scrollHint || undefined,
      inViewport,
      bounds: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      }
    });
  };

  for (const root of roots) {
    for (const el of root.querySelectorAll(interactiveSelector)) {
      const canScrollX = el.scrollWidth > el.clientWidth + 6 && el !== document.documentElement && el !== document.body;
      const canScrollY = el.scrollHeight > el.clientHeight + 6 && el !== document.documentElement && el !== document.body;
      const parts = [];
      if (canScrollX) parts.push('scrollX=' + Math.round(el.scrollLeft) + '/' + Math.max(0, el.scrollWidth - el.clientWidth));
      if (canScrollY) {
        const maxY = Math.max(0, el.scrollHeight - el.clientHeight);
        const pct = maxY > 0 ? Math.round((el.scrollTop / maxY) * 100) : 0;
        const r = el.getBoundingClientRect();
        const th = Math.max(24, Math.round(r.height * Math.min(1, el.clientHeight / Math.max(1, el.scrollHeight))));
        const ty = Math.round(r.top + th / 2 + Math.max(0, r.height - th) * (maxY > 0 ? el.scrollTop / maxY : 0));
        parts.push('scrollY=' + Math.round(el.scrollTop) + '/' + maxY + '(' + pct + '%) thumb=(' + Math.round(r.right - 7) + ',' + ty + ')');
      }
      pushDomEl(el, { scrollHint: parts.length ? parts.join(' ') : undefined });
      if (elements.length >= 360) break;
    }
    if (elements.length >= 360) break;
  }

  for (const root of roots) {
    if (!root.querySelectorAll) continue;
    for (const el of root.querySelectorAll('div, span, ul, ol, li, td, section, aside, nav, main, article, form')) {
      if (elements.length >= 460) break;
      if (seen.has(el) || el === document.documentElement || el === document.body) continue;
      const canScrollX = el.scrollWidth > el.clientWidth + 12;
      const canScrollY = el.scrollHeight > el.clientHeight + 12;
      const style = getComputedStyle(el);
      const textVal = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
      const childCount = el.children ? el.children.length : 0;
      const elRect = el.getBoundingClientRect();
      const isIconOnlyClick =
        style.cursor === 'pointer' &&
        childCount <= 6 &&
        !textVal &&
        elRect.width >= 16 &&
        elRect.width <= 96 &&
        elRect.height >= 16 &&
        elRect.height <= 96 &&
        Boolean(el.querySelector('svg, img, i')) &&
        !(el.closest && el.closest('button, a[href], [role="button"]'));
      const isCursorClick =
        (style.cursor === 'pointer' && childCount <= 18 && textVal.length > 0 && rectValid(el)) ||
        isIconOnlyClick;
      const isOverflowScroller = (canScrollX && (style.overflowX === 'auto' || style.overflowX === 'scroll' || style.overflowX === 'overlay')) || (canScrollY && (style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay'));
      if (!isCursorClick && !isOverflowScroller) continue;
      const parts = [];
      if (canScrollX) parts.push('scrollX=' + Math.round(el.scrollLeft) + '/' + Math.max(0, el.scrollWidth - el.clientWidth));
      if (canScrollY) {
        const maxY = Math.max(0, el.scrollHeight - el.clientHeight);
        const pct = maxY > 0 ? Math.round((el.scrollTop / maxY) * 100) : 0;
        const r = el.getBoundingClientRect();
        const th = Math.max(24, Math.round(r.height * Math.min(1, el.clientHeight / Math.max(1, el.scrollHeight))));
        const ty = Math.round(r.top + th / 2 + Math.max(0, r.height - th) * (maxY > 0 ? el.scrollTop / maxY : 0));
        parts.push('scrollY=' + Math.round(el.scrollTop) + '/' + maxY + '(' + pct + '%) thumb=(' + Math.round(r.right - 7) + ',' + ty + ')');
      }
      pushDomEl(el, {
        forceRole: isOverflowScroller && !isCursorClick ? 'scroll_region' : 'clickable',
        scrollHint: parts.length ? parts.join(' ') : undefined,
      });
    }
    if (elements.length >= 460) break;
  }

  function rectValid(el) {
    const r = el.getBoundingClientRect();
    return r.width >= 8 && r.height >= 8 && r.width < vpW * 0.98 && r.height < vpH * 0.98;
  }

  elements.sort((a, b) => {
    const portalDiff = Number(!!b.isPortalOption) - Number(!!a.isPortalOption);
    if (portalDiff !== 0) return portalDiff;
    return Number(!!b.inViewport) - Number(!!a.inViewport);
  });

  const docEl = document.documentElement || document.body;
  const maxX = docEl ? Math.max(0, Math.round((docEl.scrollWidth || 0) - window.innerWidth)) : 0;
  const maxY = docEl ? Math.max(0, Math.round((docEl.scrollHeight || 0) - window.innerHeight)) : 0;

  let focused = null;
  const ae = document.activeElement;
  if (ae && ae !== document.body && ae !== document.documentElement) {
    const sens = isSensitiveInput(ae);
    focused = {
      tag: ae.tagName.toLowerCase(),
      role: ae.getAttribute('role') || undefined,
      label: clip(ae.getAttribute('aria-label') || ae.getAttribute('placeholder') || ae.textContent || ''),
      sensitive: sens || undefined
    };
  }

  const textRoot = scopeSel && scopeEl && scopeEl !== document ? scopeEl : document.body;
  let rawBodyText = '';
  const visibleNameChunks = [];
  if (textRoot && typeof document.createTreeWalker === 'function' && typeof NodeFilter !== 'undefined') {
    const visCache = new WeakMap();
    const checkCached = (node) => {
      if (!node || node.nodeType !== 1) return true;
      if (visCache.has(node)) return visCache.get(node);
      const ok = isElementVisible(node);
      visCache.set(node, ok);
      return ok;
    };
    const walker = document.createTreeWalker(textRoot, NodeFilter.SHOW_TEXT);
    const chunks = [];
    let walked = 0;
    let totalLen = 0;
    let tnode;
    while ((tnode = walker.nextNode()) && walked < 6000) {
      walked += 1;
      const val = (tnode.nodeValue || '').trim();
      if (!val) continue;
      if (!checkCached(tnode.parentElement)) continue;
      chunks.push(val);
      totalLen += val.length + 1;
      if (visibleNameChunks.length < 4000) visibleNameChunks.push(val.toLowerCase());
      if (totalLen > 120000) break;
    }
    rawBodyText = chunks.join(' ');
  } else {
    rawBodyText = textRoot ? (textRoot.innerText || textRoot.textContent || '') : '';
  }
  const bodyText = clip(rawBodyText, 12000);
  const visibleFoldedText = (visibleNameChunks.length ? visibleNameChunks.join(' ') : rawBodyText.toLowerCase()).replace(/\\s+/g, ' ');
  let unlabeledImageRatio = 0;
  try {
    const vpArea = Math.max(1, window.innerWidth * window.innerHeight);
    for (const img of document.querySelectorAll('img')) {
      if (!isElementVisible(img)) continue;
      const r = img.getBoundingClientRect();
      if (r.width < 140 || r.height < 100 || r.bottom <= 0 || r.top >= window.innerHeight || r.right <= 0 || r.left >= window.innerWidth) continue;
      const alt = (img.getAttribute('alt') || '').trim().toLowerCase();
      const genericAlt = !alt || /^(image|photo|picture|img|thumbnail|avatar|banner|icon|slide|question)$/.test(alt);
      if (!genericAlt) continue;
      const visW = Math.max(0, Math.min(window.innerWidth, r.right) - Math.max(0, r.left));
      const visH = Math.max(0, Math.min(window.innerHeight, r.bottom) - Math.max(0, r.top));
      const ratio = (visW * visH) / vpArea;
      if (ratio > unlabeledImageRatio) unlabeledImageRatio = ratio;
    }
  } catch {}
  return {
    elements,
    hiddenControlNames,
    visibleFoldedText: visibleFoldedText.slice(0, 24000),
    domElementsTruncated: elements.length >= 360,
    unlabeledImageRatio,
    focused,
    bodyText,
    bodyTextLength: rawBodyText.length,
    scroll: {
      x: Math.round(window.scrollX || 0),
      y: Math.round(window.scrollY || 0),
      maxX,
      maxY,
    },
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
      deviceScaleFactor: window.devicePixelRatio || 1
    }
  };
})()`;
}

function filterAxBundlesBySubtree(
  bundles: CdpAccessibilityTreeBundle[],
  rootBackendNodeId: number,
): CdpAccessibilityTreeBundle[] {
  const out: CdpAccessibilityTreeBundle[] = [];
  for (const bundle of bundles) {
    const rootNode = bundle.nodes.find((n) => n.backendDOMNodeId === rootBackendNodeId);
    if (!rootNode) continue;
    const byId = new Map(bundle.nodes.map((n) => [n.nodeId, n]));
    const allowed = new Set<string>();
    const stack = [rootNode.nodeId];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (allowed.has(id)) continue;
      allowed.add(id);
      const node = byId.get(id);
      if (node?.childIds?.length) {
        for (const cid of node.childIds) stack.push(cid);
      } else {
        for (const candidate of bundle.nodes) {
          if (candidate.parentId === id) stack.push(candidate.nodeId);
        }
      }
    }
    const filteredNodes = bundle.nodes.filter((n) => allowed.has(n.nodeId));
    if (filteredNodes.length > 0) {
      out.push({ ...bundle, nodes: filteredNodes });
    }
  }
  return out;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Execution stopped", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Execution stopped", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Vizzard Native CDP Accessibility & Semantic `@eN` Engine:
 * - Zero DOM attribute mutation (`Accessibility.getFullAXTree` across main + OOP iframes)
 * - Main-process `@eN` ref map with monotonic `refVersions` & `browser_target_changed` guard
 * - Native trusted `DOM.scrollIntoViewIfNeeded`, `DOM.getBoxModel`, `Input.dispatch*` events
 * - Reversible pre-snapshot secret masking & deterministic `40,000` / `10,000` clipping + redaction
 */
export class AgentDomService {
  private readonly host: AgentDomHost;
  private readonly cdp: CdpSessionController;
  private readonly refs = new Map<string, SemanticRefEntry>();
  private readonly refVersions = new Map<string, number>();
  private readonly secrets = new Set<string>();
  private readonly differ = createPageDiffer();
  private diffResetGeneration = 0;
  private refSequence = 0;
  private prevNodeSignatures = new Set<string>();
  private hasSnapshotHistory = false;
  private lastCursorPos: { x: number; y: number } | null = null;
  private lastScreenshotViewport: { width: number; height: number } | null = null;
  private lastScreenshotCrop: { x: number; y: number; width: number; height: number } | null = null;
  private lastScreenshotMarks = new Map<number, ScreenshotMarkEntry>();
  private fileChooserInterceptEnabled = false;
  private responseCaptureActive = false;
  private responseCaptureOrigin = "";
  private responseCapturePathPrefix = "";
  private responseCaptureUnsub: (() => void) | null = null;
  private responseCaptureTtlTimer: ReturnType<typeof setTimeout> | null = null;
  private nativeBlockerNotices: Array<{ kind: string; at: number }> = [];
  private capturedResponses: Array<{
    requestId: string;
    url: string;
    method: string;
    status: number;
    mimeType: string;
    capturedAt: number;
    operationName?: string;
    jsonKeys?: string[];
    bodyPreview?: string;
    truncated?: boolean;
    authOrRateLimit?: boolean;
    failedReason?: string;
  }> = [];
  private readonly pendingResponseMeta = new Map<
    string,
    {
      url: string;
      method: string;
      status: number;
      mimeType: string;
      authOrRateLimit: boolean;
      operationName?: string;
    }
  >();

  getLastScreenshotViewport(): { width: number; height: number } | null {
    return this.lastScreenshotViewport ? { ...this.lastScreenshotViewport } : null;
  }

  getLastScreenshotCrop(): { x: number; y: number; width: number; height: number } | null {
    return this.lastScreenshotCrop ? { ...this.lastScreenshotCrop } : null;
  }

  getScreenshotMark(mark: number): ScreenshotMarkEntry | undefined {
    const entry = this.lastScreenshotMarks.get(Math.floor(mark));
    return entry ? { ...entry, box: { ...entry.box } } : undefined;
  }

  async getCssViewportSize(
    signal?: AbortSignal,
  ): Promise<{ width: number; height: number } | null> {
    const cdpSize = await this.cdp.getViewportSize(signal).catch(() => null);
    if (Array.isArray(cdpSize) && cdpSize[0] > 0 && cdpSize[1] > 0) {
      return { width: Math.round(cdpSize[0]), height: Math.round(cdpSize[1]) };
    }
    const wc = this.host.webContents;
    if (!wc.isDestroyed() && typeof wc.executeJavaScript === "function") {
      const inner = (await withTimeout(
        wc.executeJavaScript(
          "([Math.round(window.innerWidth || 0), Math.round(window.innerHeight || 0)])",
          true,
        ),
        500,
        "innerViewport",
      ).catch(() => null)) as [number, number] | null;
      if (Array.isArray(inner) && inner[0] > 0 && inner[1] > 0) {
        return { width: Math.round(inner[0]), height: Math.round(inner[1]) };
      }
    }
    const bounds = this.host.getViewportBounds();
    if (bounds && bounds.width > 0 && bounds.height > 0) {
      return { width: Math.round(bounds.width), height: Math.round(bounds.height) };
    }
    return null;
  }

  private computeVisibleBoxCenter(
    box: { x: number; y: number; width: number; height: number; centerX?: number; centerY?: number },
    viewport: { width: number; height: number } | null,
  ): { x: number; y: number } {
    if (!viewport || viewport.width <= 0 || viewport.height <= 0) {
      return {
        x: Math.round(box.centerX ?? box.x + box.width / 2),
        y: Math.round(box.centerY ?? box.y + box.height / 2),
      };
    }
    const visLeft = Math.max(0, box.x);
    const visTop = Math.max(0, box.y);
    const visRight = Math.min(viewport.width, box.x + box.width);
    const visBottom = Math.min(viewport.height, box.y + box.height);
    if (visRight > visLeft && visBottom > visTop) {
      return {
        x: Math.round((visLeft + visRight) / 2),
        y: Math.round((visTop + visBottom) / 2),
      };
    }
    return {
      x: Math.round(box.centerX ?? box.x + box.width / 2),
      y: Math.round(box.centerY ?? box.y + box.height / 2),
    };
  }

  async resolveElementBox(
    elementId: string,
    signal?: AbortSignal,
    expectedVersion?: number,
  ): Promise<{ x: number; y: number; width: number; height: number; centerX: number; centerY: number } | null> {
    const entry = await this.resolveAndValidateTarget(elementId, { expectedVersion, signal });
    if (entry.backendNodeId && this.cdp.isAttached()) {
      const box = await this.cdp.scrollIntoViewAndGetBox(entry.backendNodeId, {
        sessionId: entry.sessionId,
        frameId: entry.frameId,
        signal,
      });
      if (box) {
        entry.controlBox = { x: box.x, y: box.y, width: box.width, height: box.height };
        return box;
      }
    }
    if (entry.fallbackKey && !this.host.webContents.isDestroyed()) {
      const r = (await withTimeout(
        this.host.webContents.executeJavaScript(
          `(() => {
            const el = globalThis.__vzReadonlyNodes?.get(${JSON.stringify(entry.fallbackKey)});
            if (!el || !el.isConnected) return null;
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            const rect = el.getBoundingClientRect();
            return { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) };
          })()`,
          true,
        ),
        1_500,
        "resolveElementBox",
      ).catch(() => null)) as { x: number; y: number; width: number; height: number } | null;
      if (r && r.width > 0 && r.height > 0) {
        entry.controlBox = r;
        return {
          ...r,
          centerX: Math.round(r.x + r.width / 2),
          centerY: Math.round(r.y + r.height / 2),
        };
      }
    }
    if (entry.controlBox && entry.controlBox.width > 0 && entry.controlBox.height > 0) {
      return {
        ...entry.controlBox,
        centerX: Math.round(entry.controlBox.x + entry.controlBox.width / 2),
        centerY: Math.round(entry.controlBox.y + entry.controlBox.height / 2),
      };
    }
    return null;
  }

  private async hydrateControlBoxes(
    entries: SemanticRefEntry[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.cdp.isAttached() || entries.length === 0) return;
    const targets = entries.filter(
      (e) => e.backendNodeId && (!e.controlBox || e.controlBox.width <= 0 || e.controlBox.height <= 0),
    );
    if (targets.length === 0) return;

    const maxNodes = Math.min(targets.length, 160);
    const batch = targets.slice(0, maxNodes);
    const frameOffsetCache = new Map<string, { x: number; y: number }>();

    // Resolve each distinct OOPIF/nested frame owner offset once per readPage snapshot.
    for (const entry of batch) {
      if (signal?.aborted) return;
      if (!entry.frameId || (!entry.sessionId && entry.frameId === "main")) continue;
      const cacheKey = `${entry.sessionId ?? "root"}:${entry.frameId}`;
      if (!frameOffsetCache.has(cacheKey)) {
        const offset = await this.cdp
          .getAccumulatedFrameOffset(entry.frameId, entry.sessionId, signal)
          .catch(() => ({ x: 0, y: 0 }));
        frameOffsetCache.set(cacheKey, offset);
      }
    }

    const deadline = Date.now() + 900;
    const concurrency = 16;
    for (let i = 0; i < batch.length; i += concurrency) {
      if (signal?.aborted || Date.now() > deadline) break;
      const chunk = batch.slice(i, i + concurrency);
      await Promise.all(
        chunk.map(async (entry) => {
          if (!entry.backendNodeId) return;
          const cacheKey = `${entry.sessionId ?? "root"}:${entry.frameId}`;
          const frameOffset = frameOffsetCache.get(cacheKey) ?? { x: 0, y: 0 };
          const box = await this.cdp
            .getBoxForBackendNode(entry.backendNodeId, {
              sessionId: entry.sessionId,
              frameId: entry.frameId,
              frameOffset,
              timeoutMs: 600,
              signal,
            })
            .catch(() => null);
          if (box && box.width > 0 && box.height > 0) {
            entry.controlBox = {
              x: box.x,
              y: box.y,
              width: box.width,
              height: box.height,
            };
          }
        }),
      );
    }
  }

  isCdpAttached(): boolean {
    return this.cdp.isAttached();
  }

  onCdpEvent(
    listener: (method: string, params: Record<string, unknown>, sessionId?: string) => void,
  ): () => void {
    return this.cdp.onEvent(listener);
  }

  evalInOverlayWorld(
    expression: string,
    bindingName = "__vzOverlayAction",
  ): Promise<number | null> {
    return this.cdp.evalInOverlayWorld(expression, bindingName);
  }
  private privateDocumentOrigin: string | undefined;
  private sealedDocumentState: { loaderId: string; origin: string } | undefined;
  private devtoolsPrivate: DevtoolsPrivateController | undefined;
  private handoffAccounts: Array<{ value: string; origin: string; at: number }> = [];
  private handoffTyped:
    | { value: string; origin: string; field: number; fresh: boolean; at: number }
    | undefined;
  private handoffPageSize: [number, number] | undefined;

  constructor(host: AgentDomHost, cdpController?: CdpSessionController | CdpDebuggerLike) {
    this.host = host;
    if (cdpController instanceof CdpSessionController) {
      this.cdp = cdpController;
    } else if (cdpController) {
      this.cdp = new CdpSessionController(cdpController);
    } else {
      this.cdp = new CdpSessionController(host.webContents);
    }
  }

  getCdpController(): CdpSessionController {
    return this.cdp;
  }

  addSecrets(values: Iterable<string>): void {
    for (const v of values) {
      if (v) this.secrets.add(v);
    }
  }

  getSecrets(): string[] {
    return [...this.secrets];
  }

  clearSecrets(): void {
    this.secrets.clear();
  }

  getDevtoolsPrivate(): DevtoolsPrivateController {
    if (!this.devtoolsPrivate) {
      this.devtoolsPrivate = createDevtoolsPrivateController(
        createCdpPrivateTransport(this.cdp),
        {
          onNavigationShift: (newLoaderId) => {
            if (this.sealedDocumentState && this.sealedDocumentState.loaderId !== newLoaderId) {
              this.sealedDocumentState = undefined;
            }
          },
          fallbackCopySelection: (sig) => this.cdp.copySelectionText(sig),
        },
      );
    }
    return this.devtoolsPrivate;
  }

  sealDocument(loaderId: string, originOrUrl: string): void {
    const normalized = normalizeExactOrigin(originOrUrl) ?? originOrUrl;
    this.sealedDocumentState = { loaderId, origin: normalized };
  }

  isDocumentSealed(): boolean {
    return Boolean(this.sealedDocumentState);
  }

  getSealedDocumentInfo(): { loaderId: string; origin: string } | undefined {
    return this.sealedDocumentState ? { ...this.sealedDocumentState } : undefined;
  }

  clearDocumentSealOnNavigation(newLoaderId?: string): void {
    if (!newLoaderId || this.sealedDocumentState?.loaderId !== newLoaderId) {
      this.sealedDocumentState = undefined;
    }
    this.devtoolsPrivate?.clearWorlds();
  }

  async maskSecrets(
    on: boolean,
    opts: { allFields?: boolean; snapshot?: boolean; signal?: AbortSignal } = {},
  ): Promise<void> {
    await this.cdp.ensureAttached(opts.signal);
    await this.getDevtoolsPrivate().mask(
      on,
      [...this.secrets],
      opts.allFields ?? false,
      opts.snapshot ?? false,
      opts.signal,
    );
  }

  async injectPrivateValue(input: {
    origin: string;
    value: string;
    mode?: "insert" | "code" | "choose";
    selector?: string;
    choices?: readonly string[];
    isSecret?: boolean;
    requirePasswordField?: boolean;
    requireOtpField?: boolean;
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; loaderId: string; origin: string }> {
    const expectedOrigin = normalizeExactOrigin(input.origin);
    if (!expectedOrigin) {
      throw new BrowserActionError(
        "browser_target_changed",
        "Private credential injection requires a valid HTTP(S) origin.",
      );
    }
    const mode = input.mode ?? "insert";
    const isSecret = input.isSecret !== false;
    const prevPrivate = this.privateDocumentOrigin;
    this.privateDocumentOrigin = expectedOrigin;
    try {
      await this.cdp.ensureAttached(input.signal);
      const priv = this.getDevtoolsPrivate();
      const field = await priv.focused(input.signal);
      if (!field) {
        return { ok: false, loaderId: "", origin: expectedOrigin };
      }

      let ok = false;
      if (mode === "code") {
        ok = await priv.code(
          field,
          expectedOrigin,
          input.selector ?? "@focused",
          input.value,
          input.signal,
        );
      } else if (mode === "choose") {
        const tag = await priv.arm(field, expectedOrigin, isSecret, input.signal);
        if (!tag) return { ok: false, loaderId: field.topLoaderId, origin: expectedOrigin };
        ok = await priv.choose(field, expectedOrigin, input.choices ?? [input.value], input.signal);
      } else {
        const requirePassword = Boolean(input.requirePasswordField);
        const requireOtp = Boolean(input.requireOtpField);
        const tag = await priv.arm(field, expectedOrigin, isSecret, input.signal, requirePassword, requireOtp);
        if (!tag) return { ok: false, loaderId: field.topLoaderId, origin: expectedOrigin };
        ok = await priv.insert(field, expectedOrigin, input.value, input.signal, requirePassword, requireOtp);
      }

      if (ok && isSecret && input.value) {
        this.secrets.add(input.value);
      }
      if (this.secrets.size > 0 && field.topLoaderId) {
        this.sealedDocumentState = { loaderId: field.topLoaderId, origin: expectedOrigin };
      }
      return { ok, loaderId: field.topLoaderId, origin: expectedOrigin };
    } finally {
      this.privateDocumentOrigin = prevPrivate;
    }
  }

  setPrivateDocument(originOrUrl?: string): void {
    if (!originOrUrl) {
      this.privateDocumentOrigin = undefined;
      return;
    }
    try {
      this.privateDocumentOrigin = new URL(originOrUrl).origin;
    } catch {
      this.privateDocumentOrigin = originOrUrl;
    }
  }

  isPrivateDocumentLocked(): boolean {
    return Boolean(this.privateDocumentOrigin);
  }

  recordHandoffInputField(read: [string, string, number | null] | null): void {
    if (!read || !read[1]) return;
    const [origin, value, field] = read;
    if (field === null) {
      this.handoffAccounts = [
        ...this.handoffAccounts,
        { value, origin, at: Date.now() },
      ].slice(-5);
      return;
    }
    const earlier = this.handoffTyped;
    if (
      earlier?.fresh &&
      earlier.origin === origin &&
      earlier.field === field &&
      value.startsWith(earlier.value)
    ) {
      this.secrets.delete(earlier.value);
    }
    this.handoffTyped = {
      value,
      origin,
      field,
      fresh: !this.secrets.has(value),
      at: Date.now(),
    };
    this.secrets.add(value);
  }

  getTypedLogin(since: number): HandoffTypedLogin | undefined {
    const typed = this.handoffTyped;
    if (!typed || typed.at < since) return undefined;
    let account: { value: string; origin: string; at: number } | undefined;
    for (let i = this.handoffAccounts.length - 1; i >= 0; i -= 1) {
      const candidate = this.handoffAccounts[i]!;
      if (candidate.origin === typed.origin && candidate.at >= since && candidate.at <= typed.at) {
        account = candidate;
        break;
      }
    }
    return {
      origin: typed.origin,
      username: account?.value ?? "",
      password: typed.value,
    };
  }

  clearTypedLogin(): void {
    this.handoffAccounts = [];
    this.handoffTyped = undefined;
  }

  async dispatchHandoffInput(
    input: BrowserHandoffInput,
    signal?: AbortSignal,
  ): Promise<string | void> {
    if (this.privateDocumentOrigin) {
      throw new BrowserLockedError();
    }
    const wc = this.host.webContents;
    if (wc.isDestroyed()) {
      throw new Error("The browser tab was closed.");
    }
    await this.cdp.ensureAttached(signal);

    if (input.type === "copy") {
      return await this.getDevtoolsPrivate().copySelection(signal);
    }

    const size =
      this.handoffPageSize ??
      (await this.cdp.getViewportSize(signal)) ?? [
        Math.max(1, this.host.getViewportBounds().width || 1280),
        Math.max(1, this.host.getViewportBounds().height || 800),
      ];
    this.handoffPageSize = size;

    if (input.type === "mouse") {
      const px = Math.round(input.x * size[0]);
      const py = Math.round(input.y * size[1]);
      await this.cdp.dispatchHandoffMouse(input.event, px, py, input.button ?? "left", signal);
      return;
    }

    if (input.type === "wheel") {
      const cx = Math.round(size[0] * 0.5);
      const cy = Math.round(size[1] * 0.5);
      await this.cdp.dispatchHandoffWheel(cx, cy, input.deltaX, input.deltaY, signal);
      return;
    }

    if (input.type === "text") {
      await this.cdp.dispatchHandoffText(input.text, signal);
    } else if (input.type === "key") {
      await this.cdp.dispatchHandoffKeyCombo(input.key, signal);
    }

    const activeField = await this.cdp.readActiveInputField(signal).catch(() => null);
    this.recordHandoffInputField(activeField);
  }

  async captureActiveDomInputsForLogin(): Promise<void> {
    const wc = this.host.webContents;
    if (wc.isDestroyed()) return;
    const probeScript = `(() => {
      try {
        const origin = location.origin;
        const roots = [document];
        for (let i = 0; i < roots.length; i++) {
          const r = roots[i];
          if (!r || !r.querySelectorAll) continue;
          for (const el of r.querySelectorAll('*')) {
            if (el.shadowRoot) roots.push(el.shadowRoot);
          }
        }
        const accounts = [];
        const passwords = [];
        for (const r of roots) {
          for (const input of r.querySelectorAll('input')) {
            const val = typeof input.value === 'string' ? input.value : '';
            if (!val) continue;
            const type = (input.type || '').toLowerCase();
            if (type === 'password') {
              passwords.push({ val, idx: passwords.length });
              continue;
            }
            const auto = (input.getAttribute('autocomplete') || '').toLowerCase();
            const mode = (input.getAttribute('inputmode') || '').toLowerCase();
            const nameHint = (input.name || input.id || '').toLowerCase();
            if (
              type === 'email' ||
              mode === 'email' ||
              auto.includes('username') ||
              auto.includes('email') ||
              (type === 'text' && /(email|user|login|account|phone)/.test(nameHint))
            ) {
              accounts.push(val);
            }
          }
        }
        return { origin, accounts: accounts.slice(-5), passwords: passwords.slice(-2) };
      } catch {
        return null;
      }
    })()`;

    const frames = wc.mainFrame?.framesInSubtree;
    if (Array.isArray(frames) && frames.length > 0) {
      const topOrigin = normalizeExactOrigin(wc.getURL());
      for (const frame of frames) {
        const fOrigin = normalizeExactOrigin((frame as { url?: string }).url);
        if (!topOrigin || !fOrigin || fOrigin !== topOrigin) continue;
        const probed = (await frame.executeJavaScript(probeScript, true).catch(() => null)) as
          | { origin?: string; accounts?: string[]; passwords?: Array<{ val: string; idx: number }> }
          | null;
        if (!probed?.origin) continue;
        if (normalizeExactOrigin(probed.origin) !== topOrigin) continue;
        for (const acc of probed.accounts ?? []) {
          this.recordHandoffInputField([probed.origin, acc, null]);
        }
        for (const pw of probed.passwords ?? []) {
          this.recordHandoffInputField([probed.origin, pw.val, pw.idx]);
        }
      }
      return;
    }

    const active = await this.cdp.readActiveInputField().catch(() => null);
    if (active) this.recordHandoffInputField(active);
  }

  private buildUnsealedMaskScript(restoreKey: string, on: boolean): string {
    return on
      ? `(() => {
          const store = (globalThis[${JSON.stringify(restoreKey)}] = []);
          const isSensitive = (el) => {
            if (!el) return false;
            const tag = el.tagName;
            const hasValue =
              tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
                ? Boolean(el.value)
                : Boolean(el.isContentEditable && (el.textContent || '').trim());
            if (!hasValue) return false;
            if (tag === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'password') return true;
            const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
            if (/(?:password|one-time-code|cc-)/.test(ac)) return true;
            const meta = [
              el.getAttribute('name') || '',
              el.getAttribute('id') || '',
              el.getAttribute('aria-label') || '',
              el.getAttribute('placeholder') || '',
            ].join(' ');
            const normMeta = meta.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
            return /(?:^|[^a-z0-9])(?:pwd|pw|pass|password|passwd|passcode|secret|token|api_?key|auth_?code|one_?time_?code|otp|totp|mfa|2fa|cvv|cvc|cvn|ssn|iban|card_?number|pin|verification_?code)(?:$|[^a-z0-9])/.test(normMeta);
          };
          const closed = Array.isArray(globalThis.__vzClosedRoots) ? globalThis.__vzClosedRoots : [];
          const roots = [...new Set([document, ...closed])];
          for (let i = 0; i < roots.length; i += 1) {
            const root = roots[i];
            if (!root || typeof root.querySelectorAll !== 'function') continue;
            const all = root.querySelectorAll('*');
            for (const node of all) {
              if (node.shadowRoot && !roots.includes(node.shadowRoot)) roots.push(node.shadowRoot);
              if (isSensitive(node)) {
                store.push([
                  node,
                  node.hasAttribute('style'),
                  node.style.getPropertyValue('transition-property'),
                  node.style.getPropertyPriority('transition-property'),
                  node.style.getPropertyValue('visibility'),
                  node.style.getPropertyPriority('visibility'),
                  node.style.getPropertyValue('color'),
                  node.style.getPropertyPriority('color'),
                  node.style.getPropertyValue('opacity'),
                  node.style.getPropertyPriority('opacity'),
                ]);
                node.style.setProperty('transition-property', 'none', 'important');
                node.style.setProperty('opacity', '0', 'important');
                node.style.setProperty('visibility', 'hidden', 'important');
                node.style.setProperty('color', 'transparent', 'important');
              }
            }
          }
          return store.length;
        })()`
      : `(() => {
          const store = globalThis[${JSON.stringify(restoreKey)}];
          if (!Array.isArray(store)) return 0;
          for (const [node, hadStyle, tr, trPrio, vis, visPrio, col, colPrio, op, opPrio] of store.reverse()) {
            try {
              if (tr) node.style.setProperty('transition-property', tr, trPrio);
              else node.style.removeProperty('transition-property');
              if (vis) node.style.setProperty('visibility', vis, visPrio);
              else node.style.removeProperty('visibility');
              if (col) node.style.setProperty('color', col, colPrio);
              else node.style.removeProperty('color');
              if (op) node.style.setProperty('opacity', op, opPrio);
              else node.style.removeProperty('opacity');
              if (!hadStyle && !node.getAttribute('style')) node.removeAttribute('style');
            } catch {}
          }
          delete globalThis[${JSON.stringify(restoreKey)}];
          return 1;
        })()`;
  }

  async captureHandoffFrame(
    signal?: AbortSignal,
  ): Promise<{ dataUrl: string; width: number; height: number; origin?: string; hash: string } | null> {
    if (this.privateDocumentOrigin) {
      throw new BrowserLockedError();
    }
    const wc = this.host.webContents;
    if (wc.isDestroyed()) return null;

    let origin: string | undefined;
    try {
      const u = new URL(wc.getURL());
      if (u.protocol === "http:" || u.protocol === "https:") origin = u.origin;
    } catch {
      origin = undefined;
    }

    const cssSize =
      (await this.cdp.getViewportSize(signal).catch(() => null)) ??
      (() => {
        const b = this.host.getViewportBounds();
        return b.width > 0 && b.height > 0 ? ([b.width, b.height] as [number, number]) : null;
      })();

    const maskForHandoff = this.secrets.size > 0;
    const restoreKey = `__vzHandoffMask_${crypto.randomUUID().replace(/-/g, "")}`;
    let appliedUnsealedMask = false;
    if (maskForHandoff) {
      try {
        await this.maskSecrets(true, { allFields: false, snapshot: false, signal });
      } catch {
        await this.maskSecrets(false).catch(() => {});
        return null;
      }
    }
    try {
      if (!this.cdp.isAttached()) {
        await this.cdp.ensureAttached(signal).catch(() => {});
      }
      if (!this.cdp.isAttached()) {
        // Fail closed: never stream unmasked handoff pixels when CDP masking cannot attach.
        return null;
      }
      const unsealedOutcome = await this.cdp.evalInOverlayWorldAllFrames(
        this.buildUnsealedMaskScript(restoreKey, true),
        { includeClosedRoots: true, signal },
      );
      if (!unsealedOutcome.ok) {
        return null;
      }
      appliedUnsealedMask = true;
      // Allow compositor frame commit so pre-mask secret pixels (including OOPIFs & closed shadow roots) are not captured.
      if (unsealedOutcome.totalMasked > 0 || maskForHandoff) {
        await this.cdp
          .evalInOverlayWorldResult(
            `new Promise((resolve) => { let done = false; const fin = () => { if (!done) { done = true; resolve(true); } }; setTimeout(fin, 80); if (typeof requestAnimationFrame === 'function') { requestAnimationFrame(() => requestAnimationFrame(fin)); } else { fin(); } })`,
          )
          .catch(() => {});
      }
      try {
        const img = await withTimeout(wc.capturePage(), 2500, "handoffCapture");
        const rawSize = img.getSize();
        if (rawSize.width > 0 && rawSize.height > 0) {
          const resized = rawSize.width > 1200 ? img.resize({ width: 1200 }) : img;
          const size = resized.getSize();
          // Always record logical CSS viewport size so HiDPI mouse mapping stays accurate on 125%-200% displays.
          this.handoffPageSize = cssSize ?? [rawSize.width, rawSize.height];
          const jpeg = resized.toJPEG(72);
          const hash = crypto.createHash("sha1").update(jpeg).digest("hex");
          return {
            dataUrl: `data:image/jpeg;base64,${jpeg.toString("base64")}`,
            width: size.width,
            height: size.height,
            ...(origin ? { origin } : {}),
            hash,
          };
        }
      } catch {
        // Fallback to CDP captureScreenshot
      }

      await this.cdp.ensureAttached(signal);
      const shot = await this.cdp
        .send<{ data?: string }>(
          "Page.captureScreenshot",
          { format: "jpeg", quality: 72 },
          undefined,
          3_500,
          signal,
        )
        .catch(() => null);
      if (!shot?.data) return null;
      const size = cssSize ?? (await this.cdp.getViewportSize(signal));
      if (size) this.handoffPageSize = size;
      const bounds = this.host.getViewportBounds();
      const hash = crypto.createHash("sha1").update(shot.data).digest("hex");
      return {
        dataUrl: `data:image/jpeg;base64,${shot.data}`,
        width: size?.[0] || bounds.width || 1280,
        height: size?.[1] || bounds.height || 800,
        ...(origin ? { origin } : {}),
        hash,
      };
    } finally {
      if (appliedUnsealedMask && this.cdp.isAttached()) {
        await this.cdp
          .evalInOverlayWorldAllFrames(this.buildUnsealedMaskScript(restoreKey, false), {
            includeClosedRoots: true,
          })
          .catch(() => {});
      }
      if (maskForHandoff) {
        await this.maskSecrets(false).catch(() => {});
      }
    }
  }

  getRef(refOrVersioned: string): SemanticRefEntry | undefined {
    const { ref } = this.parseRefToken(refOrVersioned);
    return this.refs.get(ref);
  }

  getRefVersion(refOrVersioned: string): number | undefined {
    const { ref } = this.parseRefToken(refOrVersioned);
    return this.refVersions.get(ref);
  }

  listRefs(): SemanticRefEntry[] {
    return [...this.refs.values()];
  }

  resolveAccessibleTarget(query: {
    role: string;
    name?: string;
    index?: number;
  }): { ref: string; version: number } {
    const rawName = query.name ?? "";
    if (query.role.length > 80 || rawName.length > 120) {
      throw new Error("Accessible target role must be at most 80 characters and name at most 120 characters.");
    }
    const role = query.role.trim().toLowerCase();
    const name = rawName.replace(/\s+/g, " ").trim();
    if (!role) {
      throw new Error("Accessible targets require a valid role.");
    }
    if (query.index !== undefined && (!Number.isInteger(query.index) || query.index < 0)) {
      throw new Error("Accessible target index must be a non-negative integer.");
    }
    const isFlexibleRole = role === "clickable" || role === "generic" || role === "any";
    let matches: SemanticRefEntry[] = [];
    if (!name) {
      // Role-only lookup supports unlabeled inputs such as <input type="number"> (role="spinbutton", name="").
      const roleMatches = [...this.refs.values()].filter(
        (entry) => isFlexibleRole || entry.role.trim().toLowerCase() === role,
      );
      const unlabeled = roleMatches.filter((entry) => !entry.name.trim());
      matches = unlabeled.length > 0 ? unlabeled : roleMatches;
    } else {
      const normalizedName = name.toLowerCase();
      matches = [...this.refs.values()].filter(
        (entry) =>
          entry.role.trim().toLowerCase() === role &&
          entry.name.replace(/\s+/g, " ").trim().toLowerCase() === normalizedName,
      );
      if (matches.length === 0 && isFlexibleRole) {
        matches = [...this.refs.values()].filter(
          (entry) => entry.name.replace(/\s+/g, " ").trim().toLowerCase() === normalizedName,
        );
      }
      if (matches.length === 0) {
        matches = [...this.refs.values()].filter((entry) => {
          const roleOk = isFlexibleRole || entry.role.trim().toLowerCase() === role;
          return roleOk && entry.name.replace(/\s+/g, " ").trim().toLowerCase().includes(normalizedName);
        });
      }
    }
    if (matches.length === 0) {
      throw new BrowserTargetChangedError(
        name
          ? `No current accessibility ref matches role ${JSON.stringify(role)} and name ${JSON.stringify(name)}. Read the page again before retrying.`
          : `No current accessibility ref matches role ${JSON.stringify(role)}. Read the page again before retrying.`,
      );
    }
    if (query.index === undefined && matches.length !== 1) {
      const candidates = matches
        .slice(0, 8)
        .map((entry, index) => `${index}: ${entry.ref}`)
        .join(", ");
      throw new Error(
        `Accessible target is ambiguous (${matches.length} exact matches). Choose a zero-based index from 0 to ${matches.length - 1}; the first matches are: ${candidates}.`,
      );
    }
    const entry = matches[query.index ?? 0];
    if (!entry) {
      throw new Error(`Accessible target index ${query.index} is outside ${matches.length} matches.`);
    }
    return { ref: entry.ref, version: entry.version };
  }

  /**
   * Resolves a live DOM element by visible text, accessible label, or CSS selector (including open shadow roots),
   * scrolls it cleanly into view, picks an unoccluded hit point inside its bounds, and returns its live coordinates.
   */
  async locateLiveTarget(
    query: { text?: string; selector?: string; role?: string; index?: number },
    signal?: AbortSignal,
  ): Promise<{
    found: boolean;
    x: number;
    y: number;
    width: number;
    height: number;
    label: string;
    backendNodeId?: number;
    matchCount: number;
  } | null> {
    this.assertActive(signal);
    const activeDlg = this.cdp.getActiveDialog();
    if (activeDlg) {
      throw new Error(formatOpenDialogMessage(activeDlg));
    }
    const located = (await withTimeout(
      this.host.webContents.executeJavaScript(
        `(async () => {
          const textQ = ${JSON.stringify((query.text ?? "").replace(/\s+/g, " ").trim().toLowerCase())};
          const selQ = ${JSON.stringify((query.selector ?? "").trim())};
          const roleQ = ${JSON.stringify((query.role ?? "").trim().toLowerCase())};
          const wantedIndex = ${typeof query.index === "number" && query.index >= 0 ? Math.floor(query.index) : 0};

          const collectRoots = () => {
            const roots = [document];
            for (let i = 0; i < roots.length; i++) {
              const r = roots[i];
              if (!r || !r.querySelectorAll) continue;
              for (const node of r.querySelectorAll('*')) {
                if (node.shadowRoot) roots.push(node.shadowRoot);
              }
            }
            return roots;
          };

          const isVisible = (el) => {
            if (!el || el.nodeType !== 1) return false;
            const st = getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0) return false;
            const r = el.getBoundingClientRect();
            return r.width >= 2 && r.height >= 2;
          };

          const isClickableLike = (el) => {
            const tag = el.tagName.toLowerCase();
            if (['a', 'button', 'input', 'textarea', 'select', 'summary', 'label', 'option'].includes(tag)) return true;
            if (el.hasAttribute('onclick') || el.getAttribute('role') || el.hasAttribute('tabindex') || el.isContentEditable) return true;
            return getComputedStyle(el).cursor === 'pointer';
          };

          const roots = collectRoots();
          let candidates = [];

          if (selQ) {
            for (const root of roots) {
              if (!root.querySelectorAll) continue;
              try {
                for (const el of root.querySelectorAll(selQ)) {
                  if (!isVisible(el)) continue;
                  if (textQ) {
                    const aria = (el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || el.getAttribute('placeholder') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
                    const ownText = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
                    if (!aria.includes(textQ) && !ownText.includes(textQ)) continue;
                    const exact = aria === textQ || ownText === textQ;
                    candidates.push({ el, score: exact ? 140 : 115 });
                  } else {
                    candidates.push({ el, score: 100 });
                  }
                }
              } catch {}
            }
          }

          if (candidates.length === 0 && textQ) {
            const seen = new Set();
            for (const root of roots) {
              if (!root.querySelectorAll) continue;
              for (const el of root.querySelectorAll('*')) {
                if (!isVisible(el)) continue;
                const tag = el.tagName.toLowerCase();
                if (tag === 'html' || tag === 'body' || tag === 'script' || tag === 'style' || tag === 'svg' || tag === 'path') continue;
                const aria = (el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || el.getAttribute('placeholder') || '').replace(/\\s+/g, ' ').trim();
                const ownText = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
                const ariaLow = aria.toLowerCase();
                const txtLow = ownText.toLowerCase();
                const matchAria = ariaLow && ariaLow.includes(textQ);
                const matchTxt = txtLow && txtLow.includes(textQ);
                if (!matchAria && !matchTxt) continue;

                // Walk up at most 4 ancestors to pick the tightest interactive wrapper if el is plain text inside a card/button
                let target = el;
                if (!isClickableLike(target)) {
                  let cur = target.parentElement;
                  for (let d = 0; d < 4 && cur && cur !== document.body; d++) {
                    if (isClickableLike(cur) && isVisible(cur)) {
                      const cr = cur.getBoundingClientRect();
                      if (cr.width < window.innerWidth * 0.92 && cr.height < window.innerHeight * 0.65) {
                        target = cur;
                        break;
                      }
                    }
                    cur = cur.parentElement;
                  }
                }
                if (seen.has(target)) continue;
                seen.add(target);

                const tRole = (target.getAttribute('role') || target.tagName.toLowerCase()).toLowerCase();
                let score = 0;
                if (matchAria && ariaLow === textQ) score += 120;
                else if (matchTxt && txtLow === textQ) score += 110;
                else if (matchAria) score += 70;
                else score += 45;
                if (isClickableLike(target)) score += 35;
                if (roleQ && roleQ !== 'clickable' && roleQ !== 'any' && tRole === roleQ) score += 25;
                // Prefer compact leaf/card elements over huge outer wrappers
                const rect = target.getBoundingClientRect();
                const area = rect.width * rect.height;
                score -= Math.min(40, Math.floor(area / 25000));
                candidates.push({ el: target, score, label: (aria || ownText).slice(0, 90) });
              }
            }
            candidates.sort((a, b) => b.score - a.score);
          }

          if (candidates.length === 0 && !selQ && !textQ && roleQ) {
            const roleSelectors = {
              spinbutton: 'input[type="number"], [role="spinbutton"]',
              textbox: 'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="file"]):not([type="range"]), textarea, [role="textbox"], [contenteditable="true"]',
              searchbox: 'input[type="search"], [role="searchbox"]',
              combobox: 'select, [role="combobox"]',
              listbox: 'select[multiple], select[size], [role="listbox"]',
              checkbox: 'input[type="checkbox"], [role="checkbox"]',
              radio: 'input[type="radio"], [role="radio"]',
              switch: '[role="switch"]',
              slider: 'input[type="range"], [role="slider"]',
              button: 'button, [role="button"], input[type="submit"], input[type="button"], input[type="reset"]',
              link: 'a[href], [role="link"]',
            };
            const roleSel = roleSelectors[roleQ] || '[role="' + roleQ.replace(/"/g, '') + '"]';
            for (const root of roots) {
              if (!root.querySelectorAll) continue;
              try {
                for (const el of root.querySelectorAll(roleSel)) {
                  if (isVisible(el)) candidates.push({ el, score: 80, label: (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.tagName.toLowerCase()).slice(0, 90) });
                }
              } catch {}
            }
          }

          if (candidates.length === 0) return { found: false, matchCount: 0, x: 0, y: 0, width: 0, height: 0, label: '' };
          const picked = candidates[Math.min(wantedIndex, candidates.length - 1)].el;
          const r0 = picked.getBoundingClientRect();
          if (r0.top < 48 || r0.bottom > window.innerHeight - 24 || r0.left < 0 || r0.right > window.innerWidth) {
            picked.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
          }
          const r = picked.getBoundingClientRect();
          let hitX = Math.round(r.left + r.width / 2);
          let hitY = Math.round(r.top + r.height / 2);

          // Probe elementFromPoint at center and quarter offsets to avoid child overlay gaps or rounded corners
          const probes = [
            [hitX, hitY],
            [Math.round(r.left + r.width * 0.28), Math.round(r.top + r.height * 0.5)],
            [Math.round(r.left + r.width * 0.72), Math.round(r.top + r.height * 0.5)],
            [Math.round(r.left + r.width * 0.5), Math.round(r.top + r.height * 0.3)],
          ];
          for (const [px, py] of probes) {
            if (px < 0 || py < 0 || px >= window.innerWidth || py >= window.innerHeight) continue;
            const atPt = document.elementFromPoint(px, py);
            if (atPt && (atPt === picked || picked.contains(atPt) || atPt.contains(picked))) {
              hitX = px;
              hitY = py;
              break;
            }
          }
          const lbl = (picked.getAttribute('aria-label') || picked.getAttribute('title') || picked.innerText || picked.textContent || selQ || textQ).replace(/\\s+/g, ' ').trim().slice(0, 90);
          return {
            found: true,
            x: hitX,
            y: hitY,
            width: Math.round(r.width),
            height: Math.round(r.height),
            label: lbl,
            matchCount: candidates.length,
          };
        })()`,
        true,
      ),
      4_000,
      "locateLiveTarget",
    ).catch(() => null)) as {
      found: boolean;
      x: number;
      y: number;
      width: number;
      height: number;
      label: string;
      matchCount: number;
    } | null;

    if (!located?.found) return null;
    let backendNodeId: number | undefined;
    if (this.cdp.isAttached()) {
      const resolved = await this.cdp.resolveControlsAtPoint(located.x, located.y, signal).catch(() => null);
      if (resolved?.backendNodeId) backendNodeId = resolved.backendNodeId;
    }
    return { ...located, ...(backendNodeId ? { backendNodeId } : {}) };
  }

  resetDiffState(): void {
    this.diffResetGeneration += 1;
    this.differ.reset();
    this.prevNodeSignatures.clear();
    this.hasSnapshotHistory = false;
    this.lastScreenshotMarks.clear();
    this.lastScreenshotCrop = null;
  }

  getDiffResetGeneration(): number {
    return this.diffResetGeneration;
  }

  getPageDiffer() {
    return this.differ;
  }

  dispose(): void {
    this.stopResponseCapture();
    this.refs.clear();
    this.refVersions.clear();
    this.differ.reset();
    this.sealedDocumentState = undefined;
    this.devtoolsPrivate?.clearWorlds();
    this.cdp.dispose();
  }

  private assertActive(signal?: AbortSignal): void {
    if (signal?.aborted || !this.host.isControlActiveForAgent()) {
      throw new DOMException("Execution stopped by control change or abort.", "AbortError");
    }
    if (this.host.webContents.isDestroyed()) {
      throw new DOMException("Tab WebContents is destroyed.", "AbortError");
    }
  }

  private parseRefToken(token: string): { ref: string; inlineVersion?: number } {
    let cleaned = token.trim();
    if (/^ref:/i.test(cleaned)) cleaned = cleaned.slice(4).trim();
    if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
      cleaned = cleaned.slice(1, -1).trim();
    }
    const match = /^(?:@?(e\d+)|((?:f\d+:)?ro-\d+))(?:#v(\d+))?$/i.exec(cleaned);
    if (match) {
      const normalizedRef = match[1] ? `@${match[1].toLowerCase()}` : match[2]!;
      return {
        ref: normalizedRef,
        inlineVersion: match[3] ? Number(match[3]) : undefined,
      };
    }
    return { ref: cleaned };
  }

  private syncRefsRegistry(entries: SemanticRefEntry[], preserveExisting = false): void {
    const incomingSet = new Set(entries.map((e) => e.ref));
    if (!preserveExisting) {
      for (const staleRef of [...this.refs.keys()]) {
        if (!incomingSet.has(staleRef)) {
          this.refs.delete(staleRef);
          this.refVersions.delete(staleRef);
        }
      }
    }

    for (const entry of entries) {
      const prev = this.refs.get(entry.ref);
      const changed =
        !prev ||
        prev.backendNodeId !== entry.backendNodeId ||
        prev.loaderId !== entry.loaderId ||
        prev.sessionId !== entry.sessionId ||
        prev.role !== entry.role ||
        prev.name !== entry.name;

      if (changed || !this.refVersions.has(entry.ref)) {
        this.refSequence += 1;
        this.refVersions.set(entry.ref, this.refSequence);
      }
      entry.version = this.refVersions.get(entry.ref)!;
      this.refs.set(entry.ref, entry);
    }
  }

  private async resolveAndValidateTarget(
    targetToken: string,
    opts: { expectedVersion?: number; signal?: AbortSignal } = {},
  ): Promise<SemanticRefEntry> {
    const { ref, inlineVersion } = this.parseRefToken(targetToken);
    const expectedVersion = opts.expectedVersion ?? inlineVersion;
    const entry = this.refs.get(ref);

    if (!entry) {
      throw new BrowserTargetChangedError(`Reference ${ref} is not present in current snapshot.`);
    }
    if (expectedVersion !== undefined && entry.version !== expectedVersion) {
      throw new BrowserTargetChangedError(
        `Reference ${ref} expected v${expectedVersion}, current is v${entry.version}.`,
      );
    }

    if (entry.backendNodeId && this.cdp.isAttached()) {
      if (entry.loaderId) {
        const liveFrames = await this.cdp.getAllFrames(opts.signal).catch(() => []);
        if (
          liveFrames.length > 0 &&
          !liveFrames.some((f) => f.loaderId === entry.loaderId)
        ) {
          throw new BrowserTargetChangedError(
            `Frame navigated after ${ref} was captured.`,
          );
        }
      }
      const alive = await this.cdp.verifyBackendNodeLive(
        entry.backendNodeId,
        entry.sessionId,
        opts.signal,
      );
      if (!alive) {
        throw new BrowserTargetChangedError(
          `DOM element for ${ref} was removed or detached.`,
        );
      }
    }

    return entry;
  }

  async captureScreenshotWithHiddenFallback(
    signal?: AbortSignal,
    opts?: ScreenshotCaptureOptions,
  ): Promise<ScreenshotCaptureResult | null> {
    if (this.privateDocumentOrigin) {
      throw new BrowserLockedError();
    }
    this.assertActive(signal);
    const activeDlg = this.cdp.getActiveDialog();
    if (activeDlg) {
      throw new Error(formatOpenDialogMessage(activeDlg));
    }
    const wc = this.host.webContents;
    if (wc.isDestroyed()) return null;

    const hasKnownSecrets = this.secrets.size > 0;
    const maskForSealed = Boolean(hasKnownSecrets);
    const restoreKey = `__vzUnsealedMask_${crypto.randomUUID().replace(/-/g, "")}`;
    let appliedUnsealedMask = false;
    const unsealedMaskScript = (on: boolean): string => this.buildUnsealedMaskScript(restoreKey, on);
    if (maskForSealed) {
      try {
        await this.maskSecrets(true, { allFields: false, snapshot: false, signal });
      } catch {
        // Undo any partial masking applied before failure, then fail closed.
        await this.maskSecrets(false).catch(() => {});
        return null;
      }
    }
    try {
      const maskExpr = unsealedMaskScript(true);
      if (!this.cdp.isAttached()) {
        await this.cdp.ensureAttached(signal).catch(() => {});
      }
      if (!this.cdp.isAttached()) {
        // Fail closed: never capture unmasked pixels when CDP masking cannot attach.
        return null;
      }
      // Isolated overlay world across main frame, subframes, OOPIFs, and closed shadow roots.
      const maskOutcome = await this.cdp.evalInOverlayWorldAllFrames(maskExpr, {
        includeClosedRoots: true,
        signal,
      });
      if (!maskOutcome.ok) {
        return null;
      }
      appliedUnsealedMask = true;
      // Wait up to ~80ms / 2 animation frames (with awaitPromise: true) so masked pixels commit before capturePage().
      if (maskOutcome.totalMasked > 0 || maskForSealed) {
        await this.cdp
          .evalInOverlayWorldResult(
            `new Promise((resolve) => { let done = false; const fin = () => { if (!done) { done = true; resolve(true); } }; setTimeout(fin, 80); if (typeof requestAnimationFrame === 'function') { requestAnimationFrame(() => requestAnimationFrame(fin)); } else { fin(); } })`,
          )
          .catch(() => {});
      }

    const cssSize = await this.getCssViewportSize(signal);
    const vpW = cssSize && cssSize.width > 0 ? cssSize.width : 1280;
    const vpH = cssSize && cssSize.height > 0 ? cssSize.height : 800;

    let cropRect: { x: number; y: number; width: number; height: number } | undefined;
    if (opts?.rect && opts.rect.width > 0 && opts.rect.height > 0) {
      const cx = Math.max(0, Math.min(vpW - 1, Math.round(opts.rect.x)));
      const cy = Math.max(0, Math.min(vpH - 1, Math.round(opts.rect.y)));
      const cw = Math.max(1, Math.min(vpW - cx, Math.round(opts.rect.width)));
      const ch = Math.max(1, Math.min(vpH - cy, Math.round(opts.rect.height)));
      cropRect = { x: cx, y: cy, width: cw, height: ch };
    } else if (opts?.selector?.trim()) {
      const target = await this.locateLiveTarget({ selector: opts.selector.trim() }, signal);
      if (!target?.found || target.width <= 0 || target.height <= 0) {
        throw new Error(`No visible element matched screenshot selector ${JSON.stringify(opts.selector.trim())}.`);
      }
      const rawX = Math.round(target.x - target.width / 2);
      const rawY = Math.round(target.y - target.height / 2);
      const cx = Math.max(0, Math.min(vpW - 1, rawX));
      const cy = Math.max(0, Math.min(vpH - 1, rawY));
      const cw = Math.max(1, Math.min(vpW - cx, Math.round(target.width)));
      const ch = Math.max(1, Math.min(vpH - cy, Math.round(target.height)));
      cropRect = { x: cx, y: cy, width: cw, height: ch };
    }

    let marks: ScreenshotMarkEntry[] | undefined;
    let overlayInjected = false;
    const cleanupSomOverlay = async () => {
      if (!overlayInjected) return;
      const rmExpr = `(() => { const el = document.getElementById('__vz-som-overlay'); if (el) el.remove(); })()`;
      if (this.cdp.isAttached()) {
        await this.cdp.evalInOverlayWorld(rmExpr).catch(() => {});
      }
      if (!wc.isDestroyed() && typeof wc.executeJavaScript === "function") {
        await wc.executeJavaScript(rmExpr, true).catch(() => {});
      }
      overlayInjected = false;
    };

    if (opts?.annotate) {
      const regionX = cropRect ? cropRect.x : 0;
      const regionY = cropRect ? cropRect.y : 0;
      const regionW = cropRect ? cropRect.width : vpW;
      const regionH = cropRect ? cropRect.height : vpH;
      let candidates: SemanticRefEntry[] = [];
      let totalVisibleCandidates = 0;
      // Preserve live cross-origin iframe refs (from CDP AXTree) so embedded widgets/forms/Stripe iframes
      // keep their clickable Set-of-Mark badges even after main-frame DOM rescan.
      const prevSubframeRefs = [...this.refs.values()].filter(
        (e) =>
          (Boolean(e.sessionId) || (Boolean(e.frameId) && e.frameId !== "main")) &&
          e.controlBox &&
          e.controlBox.width >= 4 &&
          e.controlBox.height >= 4,
      );
      // Always rescan live DOM elements unless caller (e.g. readPage) JUST populated this.refs
      // in this exact call — guarantees Set-of-Mark badges reflect 100% of elements currently on screen.
      if (opts.refreshRefs !== false && typeof wc.executeJavaScript === "function") {
        const snap = (await withTimeout(
          wc.executeJavaScript(buildReadonlyDomSnapshotScript(), true),
          2500,
          "somSnapshot",
        ).catch(() => null)) as {
          elements?: Array<{
            fallbackKey: string;
            tag: string;
            role?: string;
            name?: string;
            disabled?: boolean;
            isPortalOption?: boolean;
            inViewport?: boolean;
            bounds: { x: number; y: number; width: number; height: number };
          }>;
        } | null;
        if (Array.isArray(snap?.elements) && snap.elements.length > 0) {
          const hasVisibleIframe = snap.elements.some((el) => el.tag === "iframe");
          this.refs.clear();
          this.refVersions.clear();
          this.refSequence += 1;
          const nextVer = this.refSequence;
          const mainFrameCandidates = snap.elements
            .filter((el) => el.bounds && el.bounds.width >= 4 && el.bounds.height >= 4)
            .slice(0, 140)
            .map((el, i) => {
              const ref = `@e${i + 1}`;
              const entry: SemanticRefEntry = {
                ref,
                version: nextVer,
                frameId: "main",
                loaderId: "",
                role: el.role || el.tag,
                name: el.name ?? "",
                ...(el.disabled ? { disabled: true } : {}),
                controlBox: el.bounds,
                fallbackKey: el.fallbackKey,
              };
              this.refs.set(ref, entry);
              this.refVersions.set(ref, nextVer);
              return entry;
            });
          candidates = [...mainFrameCandidates];
          if (hasVisibleIframe && prevSubframeRefs.length > 0) {
            let subIdx = mainFrameCandidates.length;
            for (const sub of prevSubframeRefs.slice(0, 30)) {
              subIdx += 1;
              const ref = `@e${subIdx}`;
              const entry: SemanticRefEntry = { ...sub, ref, version: nextVer };
              this.refs.set(ref, entry);
              this.refVersions.set(ref, nextVer);
              candidates.push(entry);
            }
          }
        }
      }
      if (candidates.length === 0) {
        candidates = [...this.refs.values()].filter(
          (e) => e.controlBox && e.controlBox.width >= 4 && e.controlBox.height >= 4,
        );
      }

      const collected: ScreenshotMarkEntry[] = [];
      // Dynamic viewport-balanced prioritization:
      // 1) Main-body actionable controls (buttons/inputs/selects/tabs, y >= 64) never get starved by dense top navbars,
      // 2) Real semantic controls take precedence over generic inner spans/divs,
      // 3) Up to 80 crisp deduplicated in-viewport marks.
      const isPrimaryControlRole = (role: string) =>
        /^(button|textbox|searchbox|combobox|checkbox|radio|switch|tab|menuitem|option|select|input|textarea|slider)$/i.test(
          role,
        );
      const isLinkRole = (role: string) => /^(link|a)$/i.test(role);
      const scoreCandidate = (e: SemanticRefEntry): number => {
        const b = e.controlBox;
        if (!b) return -1;
        const inMainBody = b.y >= 64;
        if (isPrimaryControlRole(e.role)) return inMainBody ? 40 : 30;
        if (isLinkRole(e.role)) return inMainBody ? 24 : 14;
        if (e.role === "clickable") return inMainBody ? 20 : 12;
        return inMainBody ? 8 : 4;
      };
      const inRegionCandidates = candidates.filter((entry) => {
        const b = entry.controlBox;
        if (!b || b.width <= 0 || b.height <= 0) return false;
        const visL = Math.max(regionX, b.x);
        const visT = Math.max(regionY, b.y);
        const visR = Math.min(regionX + regionW, b.x + b.width);
        const visB = Math.min(regionY + regionH, b.y + b.height);
        return visR > visL + 2 && visB > visT + 2;
      });
      totalVisibleCandidates = inRegionCandidates.length;
      // On dense pages (>80 controls), prioritize main-body primary controls so top navbars never starve content;
      // on normal/cropped pages (<=80), preserve natural DOM order (only prioritizing semantic controls over generic wrappers).
      const orderedCandidates =
        inRegionCandidates.length > 80
          ? [...inRegionCandidates].sort((a, b) => scoreCandidate(b) - scoreCandidate(a))
          : [...inRegionCandidates].sort(
              (a, b) =>
                Number(isPrimaryControlRole(b.role) || isLinkRole(b.role)) -
                Number(isPrimaryControlRole(a.role) || isLinkRole(a.role)),
            );
      for (const entry of orderedCandidates) {
        if (collected.length >= 80) break;
        const b = entry.controlBox!;
        const visL = Math.max(regionX, b.x);
        const visT = Math.max(regionY, b.y);
        const visR = Math.min(regionX + regionW, b.x + b.width);
        const visB = Math.min(regionY + regionH, b.y + b.height);
        const rx = Math.round(b.x);
        const ry = Math.round(b.y);
        const rw = Math.round(b.width);
        const rh = Math.round(b.height);
        // Deduplicate inner nested boxes (e.g. <span>/<div> inside an already-marked <button>)
        const isNestedDuplicate = collected.some((prev) => {
          const pb = prev.box;
          const insidePrev =
            rx >= pb.x - 4 &&
            ry >= pb.y - 4 &&
            rx + rw <= pb.x + pb.width + 4 &&
            ry + rh <= pb.y + pb.height + 4;
          if (!insidePrev) return false;
          // Keep genuinely smaller independent controls inside a large container (>3x larger)
          const areaRatio = (rw * rh) / Math.max(1, pb.width * pb.height);
          return areaRatio >= 0.25 || !(isPrimaryControlRole(entry.role) || isLinkRole(entry.role));
        });
        if (isNestedDuplicate) continue;
        collected.push({
          mark: collected.length + 1,
          elementId: entry.ref,
          role: entry.role,
          name: redactBrowserText(entry.name || "", this.secrets).slice(0, 60),
          centerX: Math.round((visL + visR) / 2),
          centerY: Math.round((visT + visB) / 2),
          box: {
            x: rx,
            y: ry,
            width: rw,
            height: rh,
          },
        });
      }
      void totalVisibleCandidates;

      if (collected.length > 0) {
        marks = collected;
        const overlayExpr = `(() => {
          const prev = document.getElementById('__vz-som-overlay');
          if (prev) prev.remove();
          const root = document.createElement('div');
          root.id = '__vz-som-overlay';
          root.setAttribute('aria-hidden', 'true');
          root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;overflow:hidden;';
          const items = ${JSON.stringify(collected.map((m) => ({ n: m.mark, b: m.box })))};
          const palette = ['#2563eb','#dc2626','#16a34a','#d97706','#7c3aed','#0891b2'];
          for (const it of items) {
            const c = palette[(it.n - 1) % palette.length];
            const box = document.createElement('div');
            box.style.cssText = 'position:fixed;left:' + it.b.x + 'px;top:' + it.b.y + 'px;width:' + it.b.width + 'px;height:' + it.b.height + 'px;border:2px solid ' + c + ';box-sizing:border-box;border-radius:3px;';
            const tag = document.createElement('span');
            tag.textContent = String(it.n);
            const tagTop = it.b.y >= 18 ? '-16px' : (it.b.height + 2) + 'px';
            tag.style.cssText = 'position:absolute;left:-2px;top:' + tagTop + ';background:' + c + ';color:#fff;font:700 11px/14px ui-monospace,monospace;padding:0 4px;border-radius:3px;box-shadow:0 1px 2px rgba(0,0,0,0.45);';
            box.appendChild(tag);
            root.appendChild(box);
          }
          (document.documentElement || document.body).appendChild(root);
        })()`;
        if (this.cdp.isAttached()) {
          const ctx = await this.cdp.evalInOverlayWorld(overlayExpr).catch(() => null);
          if (typeof ctx !== "number" && !wc.isDestroyed()) {
            await wc.executeJavaScript(overlayExpr, true).catch(() => {});
          }
        } else {
          await wc.executeJavaScript(overlayExpr, true).catch(() => {});
        }
        overlayInjected = true;
        await sleepAbortable(35, signal);
      }
    }

    const quality = cropRect ? 85 : 82;
    const finalizeMarks = (result: ScreenshotCaptureResult): ScreenshotCaptureResult => {
      if (marks && marks.length > 0) {
        this.lastScreenshotMarks = new Map(marks.map((m) => [m.mark, m]));
        result.marks = marks;
      } else if (opts?.annotate) {
        this.lastScreenshotMarks.clear();
      }
      if (cropRect) {
        this.lastScreenshotCrop = { ...cropRect };
        result.cropOffset = { x: cropRect.x, y: cropRect.y };
      } else {
        this.lastScreenshotCrop = null;
      }
      this.lastScreenshotViewport = { width: vpW, height: vpH };
      return result;
    };

    try {
      try {
        const img = await withTimeout(wc.capturePage(), 2500, "capturePage");
        const size = img.getSize();
        if (size.width > 0 && size.height > 0) {
          let workImg = img as typeof img & {
            resize?: (o: { width: number; height: number }) => typeof img;
            crop?: (r: { x: number; y: number; width: number; height: number }) => typeof img;
          };
          let curW = size.width;
          let curH = size.height;
          if (
            cssSize &&
            cssSize.width > 0 &&
            cssSize.height > 0 &&
            (size.width !== cssSize.width || size.height !== cssSize.height) &&
            typeof workImg.resize === "function"
          ) {
            // Windows/macOS HiDPI scaling returns physical pixels from capturePage();
            // normalize 1:1 to CSS layout viewport pixels so screenshot coords match CDP click input.
            workImg = workImg.resize({ width: cssSize.width, height: cssSize.height }) as typeof workImg;
            curW = cssSize.width;
            curH = cssSize.height;
          }
          if (cropRect && typeof workImg.crop === "function") {
            const safeCrop = {
              x: Math.max(0, Math.min(curW - 1, cropRect.x)),
              y: Math.max(0, Math.min(curH - 1, cropRect.y)),
              width: Math.max(1, Math.min(curW - cropRect.x, cropRect.width)),
              height: Math.max(1, Math.min(curH - cropRect.y, cropRect.height)),
            };
            workImg = workImg.crop(safeCrop) as typeof workImg;
            curW = safeCrop.width;
            curH = safeCrop.height;
          }
          return finalizeMarks({
            base64: workImg.toJPEG(quality).toString("base64"),
            width: curW,
            height: curH,
          });
        }
      } catch {
        // Fall back to CDP hidden capture
      }

      try {
        await this.cdp.ensureAttached(signal);
        const metrics = await this.cdp.send<{
          cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
        }>("Page.getLayoutMetrics", {}, undefined, 2500, signal);
        const vp = metrics?.cssLayoutViewport;
        const bounds = this.host.getViewportBounds();
        if (!vp || !vp.clientWidth || !vp.clientHeight) {
          await this.cdp.send(
            "Emulation.setDeviceMetricsOverride",
            {
              width: bounds.width || 1280,
              height: bounds.height || 800,
              deviceScaleFactor: 1,
              mobile: false,
            },
            undefined,
            2000,
            signal,
          );
        }
        await this.cdp
          .send("Emulation.setFocusEmulationEnabled", { enabled: true }, undefined, 2000, signal)
          .catch(() => {});
        const cdpShotParams: Record<string, unknown> = {
          format: "jpeg",
          quality: cropRect ? 85 : 80,
          fromSurface: true,
        };
        if (cropRect) {
          cdpShotParams.clip = {
            x: cropRect.x,
            y: cropRect.y,
            width: cropRect.width,
            height: cropRect.height,
            scale: 1,
          };
        }
        const shot = await this.cdp.send<{ data?: string }>(
          "Page.captureScreenshot",
          cdpShotParams,
          undefined,
          4000,
          signal,
        );
        if (!shot?.data) return null;
        const outW = cropRect ? cropRect.width : Math.round(vp?.clientWidth || bounds.width || 1280);
        const outH = cropRect ? cropRect.height : Math.round(vp?.clientHeight || bounds.height || 800);
        let outBase64 = shot.data;
        const electronMod = await import("electron").catch(() => null);
        const nativeImage = electronMod?.nativeImage;
        if (nativeImage && typeof nativeImage.createFromBuffer === "function") {
          const decoded = nativeImage.createFromBuffer(Buffer.from(shot.data, "base64"));
          if (!decoded.isEmpty()) {
            const rawSize = decoded.getSize();
            if (rawSize.width > 0 && rawSize.height > 0 && (rawSize.width !== outW || rawSize.height !== outH)) {
              outBase64 = decoded.resize({ width: outW, height: outH }).toJPEG(quality).toString("base64");
            }
          }
        }
        return finalizeMarks({
          base64: outBase64,
          width: outW,
          height: outH,
        });
      } catch {
        return null;
      }
    } finally {
      await cleanupSomOverlay();
    }
    } finally {
      if (appliedUnsealedMask && this.cdp.isAttached()) {
        await this.cdp
          .evalInOverlayWorldAllFrames(unsealedMaskScript(false), { includeClosedRoots: true })
          .catch(() => {});
      }
      if (maskForSealed) {
        await this.maskSecrets(false).catch(() => {});
      }
    }
  }

  async readPage(
    includeScreenshot: boolean | "auto" = false,
    signal?: AbortSignal,
    opts: {
      full?: boolean;
      offset?: number;
      diff?: boolean;
      selector?: string;
      promptHint?: string;
      filter?: string;
      maxDepth?: number;
      compact?: boolean;
    } = {},
  ): Promise<PageReadResult> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(signal);
      const activeDlg = this.cdp.getActiveDialog();
      if (activeDlg) {
        throw new Error(formatOpenDialogMessage(activeDlg));
      }
      const wc = this.host.webContents;
      const scopeSelector = opts.selector?.trim() || undefined;

      // Apply secret masking before Accessibility & screenshot capture, then restore cleanly
      let masked = false;
      try {
        try {
          await this.cdp.ensureAttached(signal);
          await this.cdp.maskSensitiveDom(
            this.secrets,
            { allPasswordFields: true, snapshotMode: true },
            signal,
          );
          masked = true;
        } catch (maskErr) {
          if (this.secrets.size > 0) {
            throw new Error("Refusing to read page while known secrets cannot be masked in an isolated world.");
          }
          void maskErr;
        }

        let entries: SemanticRefEntry[] = [];
        let summaryLines: string[] = [];
        let focusedElement: Record<string, unknown> | null = null;
        let bodyText = "";
        let viewport = {
          width: this.host.getViewportBounds().width || 1280,
          height: this.host.getViewportBounds().height || 800,
          deviceScaleFactor: 1,
        };

        // Primary path: run zero-mutation CDP Accessibility.getFullAXTree (plus optional scope query)
        // concurrently with the readonly DOM/text/scroll snapshot to nearly halve readPage latency.
        const axPromise = this.cdp.isAttached()
          ? Promise.all([
              this.cdp.fetchAllAccessibilityTrees(signal).catch(() => []),
              scopeSelector
                ? this.cdp.querySelectorBackendNode(scopeSelector, undefined, signal).catch(() => null)
                : Promise.resolve(null),
            ]).then(([bundles, rootBackendId]) =>
              scopeSelector && bundles.length > 0
                ? rootBackendId
                  ? filterAxBundlesBySubtree(bundles, rootBackendId)
                  : []
                : bundles,
            )
          : Promise.resolve([]);

        const domSnippetPromise =
          !wc.isDestroyed() && typeof wc.executeJavaScript === "function"
            ? withTimeout(
                wc.executeJavaScript(buildReadonlyDomSnapshotScript(scopeSelector), true),
                8_000,
                "readPage.textSnapshot",
              ).catch(() => null)
            : Promise.resolve(null);

        const [axBundles, domSnippetRaw] = await Promise.all([axPromise, domSnippetPromise]);
        if (axBundles.length > 0) {
          const parsed = buildSemanticRefsFromAXTrees(axBundles, this.secrets);
          entries = parsed.refs;
          summaryLines = parsed.summaryLines;
          if (parsed.focusedIndex !== undefined && entries[parsed.focusedIndex]) {
            const f = entries[parsed.focusedIndex];
            focusedElement = {
              ref: f.ref,
              version: f.version,
              role: f.role,
              label: f.name,
              sensitive: f.isSensitive,
            };
          }
        }

        const domSnippet = domSnippetRaw as {
          selectorError?: string;
          elements?: Array<{
            fallbackKey: string;
            tag: string;
            role?: string;
            name?: string;
            type?: string;
            isSensitive?: boolean;
            isContentEditable?: boolean;
            disabled?: boolean;
            checked?: boolean;
            valuePreview?: string;
            selectOptions?: string[];
            isPortalOption?: boolean;
            scrollHint?: string;
            bounds: { x: number; y: number; width: number; height: number };
          }>;
          focused?: Record<string, unknown> | null;
          bodyText?: string;
          bodyTextLength?: number;
          hiddenControlNames?: string[];
          visibleFoldedText?: string;
          domElementsTruncated?: boolean;
          unlabeledImageRatio?: number;
          scroll?: { x: number; y: number; maxX: number; maxY: number };
          viewport?: { width: number; height: number; deviceScaleFactor: number };
        } | null;

        if (domSnippet?.selectorError) {
          throw new Error(domSnippet.selectorError);
        }

        if (domSnippet?.viewport) {
          viewport = domSnippet.viewport;
        }
        if (domSnippet?.scroll && (domSnippet.scroll.maxX > 0 || domSnippet.scroll.maxY > 0)) {
          const s = domSnippet.scroll;
          const dirs: string[] = [];
          if (s.x > 4) dirs.push("left");
          if (s.x < s.maxX - 4) dirs.push("right");
          if (s.y > 4) dirs.push("up");
          if (s.y < s.maxY - 4) dirs.push("down");
          summaryLines.unshift(
            `[viewport_scroll x=${s.x}/${s.maxX}px y=${s.y}/${s.maxY}px${dirs.length ? ` can_scroll=${dirs.join(",")}` : ""}]`,
          );
        }
        if (domSnippet?.bodyText) {
          bodyText = redactBrowserText(domSnippet.bodyText, this.secrets);
        }

        // Cross-filter CDP AXTree ghost nodes that are hidden via opacity:0 / visibility:hidden / display:none / offscreen decoys
        if (entries.length > 0 && Array.isArray(domSnippet?.hiddenControlNames) && domSnippet.hiddenControlNames.length > 0) {
          const hiddenSet = new Set(domSnippet.hiddenControlNames.map((s) => s.toLowerCase().trim()).filter(Boolean));
          const visibleFolded = (domSnippet.visibleFoldedText ?? "").toLowerCase();
          const visibleDomNames = new Set(
            (domSnippet.elements ?? []).map((e) => (e.name ?? "").toLowerCase().trim()).filter(Boolean),
          );
          const droppedRefs = new Set<string>();
          entries = entries.filter((entry) => {
            const norm = entry.name.toLowerCase().replace(/\s+/g, " ").trim();
            if (!norm) return true;
            if (visibleDomNames.has(norm) || (visibleFolded && visibleFolded.includes(norm))) {
              return true;
            }
            if (hiddenSet.has(norm)) {
              droppedRefs.add(entry.ref);
              return false;
            }
            return true;
          });
          if (droppedRefs.size > 0) {
            summaryLines = summaryLines.filter((line) => {
              const m = /\s(@e\d+)\]$/.exec(line);
              return !m || !droppedRefs.has(m[1]!);
            });
          }
        }

        let elementsCapped = Boolean(domSnippet?.domElementsTruncated);
        // Supplement CDP AXTree with non-ARIA clickable cards and scrollable containers
        if (Array.isArray(domSnippet?.elements)) {
          const existingSignature = new Set(
            entries.map((e) => `${e.role}:${e.name.toLowerCase()}`),
          );
          let seq = 0;
          for (const existing of entries) {
            const match = /^@e(\d+)$/.exec(existing.ref);
            if (match) seq = Math.max(seq, Number(match[1]));
          }
          if (scopeSelector) {
            for (const existingRef of this.refs.keys()) {
              const match = /^@e(\d+)$/.exec(existingRef);
              if (match) seq = Math.max(seq, Number(match[1]));
            }
          }
          for (const el of domSnippet.elements) {
            if (entries.length >= 520 && el.role !== "scroll_region") {
              elementsCapped = true;
              continue;
            }
            if (entries.length >= 560) {
              elementsCapped = true;
              break;
            }
            const role = el.role || el.tag;
            const name = redactBrowserText(el.name ?? "", this.secrets);
            const sig = `${role}:${name.toLowerCase()}`;
            if (
              entries.length > 0 &&
              !el.scrollHint &&
              role !== "clickable" &&
              role !== "scroll_region" &&
              existingSignature.has(sig)
            ) {
              continue;
            }
            if (
              entries.length > 0 &&
              role !== "clickable" &&
              role !== "scroll_region" &&
              !el.scrollHint &&
              el.tag !== "input" &&
              el.tag !== "button" &&
              el.tag !== "a" &&
              el.tag !== "canvas" &&
              el.tag !== "iframe"
            ) {
              continue;
            }
            seq += 1;
            const ref = `@e${seq}`;
            const val =
              el.isSensitive && el.valuePreview
                ? "[REDACTED]"
                : el.valuePreview
                  ? redactBrowserText(el.valuePreview, this.secrets)
                  : undefined;
            const entry: SemanticRefEntry = {
              ref,
              version: seq,
              frameId: "main",
              loaderId: "",
              role,
              name,
              value: val,
              checked: el.checked,
              disabled: el.disabled,
              isSensitive: el.isSensitive,
              controlBox: el.bounds,
              fallbackKey: el.fallbackKey,
            };
            entries.push(entry);
            existingSignature.add(sig);
            const attrs: string[] = [role];
            if (name) attrs.push(JSON.stringify(name));
            if (val !== undefined) attrs.push(`value=${JSON.stringify(val)}`);
            if (el.selectOptions && el.selectOptions.length > 0) {
              const safeOpts = el.isSensitive
                ? el.selectOptions.map(() => "[REDACTED]")
                : el.selectOptions.map((opt) => redactBrowserText(opt, this.secrets));
              attrs.push(`[${safeOpts.join(" | ")}]`);
            }
            if (el.checked) attrs.push("checked");
            if (el.disabled) attrs.push("disabled");
            if (el.scrollHint) attrs.push(el.scrollHint);
            attrs.push(ref);
            summaryLines.push(`[${attrs.join(" ")}]`);
          }
          if (domSnippet.focused && !focusedElement) {
            const rawFocused = domSnippet.focused;
            const isSens = Boolean(rawFocused.sensitive);
            const safeFocused: Record<string, unknown> = { ...rawFocused };
            for (const key of ["label", "name", "title", "placeholder", "value"] as const) {
              if (typeof safeFocused[key] === "string") {
                safeFocused[key] =
                  isSens && key === "value"
                    ? "[REDACTED]"
                    : redactBrowserText(safeFocused[key] as string, this.secrets);
              }
            }
            focusedElement = safeFocused;
          }
        }

        await this.hydrateControlBoxes(entries, signal);
        this.syncRefsRegistry(entries, Boolean(scopeSelector));

        const nextSigs = new Set<string>();
        const newRefs = new Set<string>();
        for (const e of entries) {
          const sig = e.backendNodeId
            ? `ax:${e.sessionId ?? "root"}:${e.backendNodeId}:${e.role}:${e.name}`
            : `dom:${e.role}:${e.name}:${e.value ?? ""}`;
          nextSigs.add(sig);
          if (this.hasSnapshotHistory && !scopeSelector && !this.prevNodeSignatures.has(sig)) {
            newRefs.add(e.ref);
          }
        }
        if (!scopeSelector) {
          this.prevNodeSignatures = nextSigs;
          this.hasSnapshotHistory = true;
        }
        if (newRefs.size > 0) {
          summaryLines = summaryLines.map((line) => {
            const m = /^(.*?\s)(@e\d+)\]$/.exec(line);
            return m && newRefs.has(m[2]!) ? `${m[1]}${m[2]} *]` : line;
          });
        }

        const elements: IndexedElement[] = entries.map((e) => ({
          elementId: e.ref,
          refVersion: e.version,
          tag: e.role,
          role: e.role,
          name: e.name || undefined,
          isSensitive: e.isSensitive,
          disabled: e.disabled,
          checked: e.checked,
          expanded: e.expanded,
          focused: e.focused,
          selected: e.selected,
          isNew: newRefs.has(e.ref) ? true : undefined,
          valuePreview: e.value,
          bounds: e.controlBox ?? { x: 0, y: 0, width: 0, height: 0 },
        }));

        const effectiveSummaryLines =
          opts.filter || opts.maxDepth !== undefined || opts.compact
            ? filterSnapshotLines(summaryLines, {
                filter: opts.filter,
                maxDepth: opts.maxDepth,
                compact: opts.compact,
              })
            : summaryLines;

        const mode = opts.full === false ? "action" : "full";
        const joinedSummary = effectiveSummaryLines.join("\n");
        const clipped = clipBrowserOutput(joinedSummary, mode, opts.offset ?? 0);
        const bodyLimit = mode === "action" ? 4000 : 12000;
        const clippedBody = clipBrowserOutput(bodyText, bodyLimit);
        const totalBodyChars = Math.max(domSnippet?.bodyTextLength ?? 0, bodyText.length);
        const bodyTruncated = clippedBody.truncated || totalBodyChars > bodyLimit;
        const summaryWithNotice = elementsCapped
          ? `${clipped.text}\n[notice: interactive elements hit cap (${elements.length} shown); use tab_find_by_text, tab_scroll_until, tab_read({ selector }), or tab_click({ text }) for off-list items.]`
          : clipped.text;
        const textWithNotice = bodyTruncated
          ? `${clippedBody.text}\n\n[notice: visible text truncated (showing excerpt of ${totalBodyChars} chars); use tab_find_by_text, tab_scroll_until, or tab_read({ selector }) to inspect off-screen or middle sections.]`
          : clippedBody.text;

        const safeUrl = redactBrowserUrl(wc.getURL(), this.secrets);
        const safeTitle = redactBrowserText(wc.getTitle(), this.secrets);
        const loaderId = entries[0]?.loaderId ?? "";
        let diffResult: PageDifferFormatResult | undefined;
        if (opts.diff) {
          const diffSource = [
            `Title: ${safeTitle}`,
            `Interactive elements (${elements.length}):`,
            clipped.text || "(none)",
            ...(clippedBody.text ? [`Visible text:`, clippedBody.text] : []),
          ].join("\n");
          diffResult = this.differ.formatDetailed(safeUrl, diffSource, {
            full: false,
            loaderId,
          });
        }

        this.assertActive(signal);
        let shouldShot = includeScreenshot === true;
        let autoScreenshotReason: AutoScreenshotReason | undefined;
        if (includeScreenshot === "auto") {
          const decision = shouldAutoCaptureScreenshot({
            elements,
            viewport,
            prompt: opts.promptHint,
            isScoped: Boolean(scopeSelector),
            unlabeledImageRatio: domSnippet?.unlabeledImageRatio,
            textLength: textWithNotice.length,
          });
          shouldShot = decision.capture;
          autoScreenshotReason = decision.reason;
        }
        const hasUnlabeledIconButtons =
          elements.filter((e) => !e.name && (e.tag === "button" || e.role === "button")).length >= 2;
        const shot = shouldShot
          ? await this.captureScreenshotWithHiddenFallback(
              signal,
              hasUnlabeledIconButtons ? { annotate: true, refreshRefs: false } : undefined,
            )
          : null;
        const marksNote =
          shot?.marks && shot.marks.length > 0
            ? `\n[Annotated screenshot marks (#N matches @eN): ${shot.marks
                .slice(0, 16)
                .map((m) => `#${m.mark}=${m.elementId}${m.name ? `("${m.name.slice(0, 24)}")` : ""}`)
                .join(", ")}]`
            : "";

        return {
          url: safeUrl,
          title: safeTitle,
          loaderId,
          summaryLines: summaryWithNotice ? summaryWithNotice.split("\n") : [],
          formattedSnapshot: `${summaryWithNotice}${marksNote}`,
          ...(opts.diff ? { diffResult } : {}),
          truncated: clipped.truncated || elementsCapped,
          elements,
          textSnippet: textWithNotice,
          focusedElement,
          viewport,
          screenshotBase64: shot?.base64,
          ...(shot?.base64 && autoScreenshotReason ? { autoScreenshotReason } : {}),
        };
      } finally {
        if (masked) {
          await this.cdp.restoreSensitiveDom().catch(() => {});
        }
      }
    });
  }

  async diffPage(
    opts: { full?: boolean; includeScreenshot?: boolean; offset?: number } = {},
    signal?: AbortSignal,
  ): Promise<{ result: PageReadResult; diff: PageDifferFormatResult }> {
    const result = await this.readPage(Boolean(opts.includeScreenshot), signal, {
      full: Boolean(opts.full),
      offset: opts.offset ?? 0,
      diff: !opts.full,
    });
    const diff: PageDifferFormatResult = result.diffResult ?? {
      text: `URL: ${result.url}\n${result.formattedSnapshot ?? result.summaryLines.join("\n")}`,
      kind: "full",
      reason: opts.full ? "forced_full" : "first_view",
      bytesSaved: 0,
    };
    return { result, diff };
  }

  async findByText(
    query: string,
    opts: { ignoreCase?: boolean; limit?: number; regexp?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<{
    matches: Array<{
      index: number;
      line: string;
      context: string;
      matchKind?: "exact" | "boundary" | "partial";
    }>;
    scroll?: { x: number; y: number; maxX: number; maxY: number };
    paginationHints?: string[];
  }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(signal);
      const rawPayload = (await this.host.webContents.executeJavaScript(
        `(() => {
          const texts = [];
          const paginationHints = [];
          const seenHint = new Set();
          const pushHint = (label) => {
            const clean = String(label || '').replace(/\\s+/g, ' ').trim();
            if (!clean || clean.length > 60) return;
            const key = clean.toLowerCase();
            if (!seenHint.has(key) && paginationHints.length < 4) {
              seenHint.add(key);
              paginationHints.push(clean);
            }
          };
          const roots = [document];
          for (let i = 0; i < roots.length; i++) {
            const r = roots[i];
            if (!r || !r.querySelectorAll) continue;
            for (const el of r.querySelectorAll('*')) {
              if (el.shadowRoot) roots.push(el.shadowRoot);
              if (el.tagName === 'IFRAME') {
                try {
                  if (el.contentDocument) roots.push(el.contentDocument);
                } catch {}
              }
            }
          }
          const cardTexts = [];
          for (const root of roots) {
            if (!root || !root.querySelectorAll) continue;
            const body = root === document ? document.body : root.body;
            if (body && (body.innerText || body.textContent)) {
              texts.push(String(body.innerText || body.textContent || ''));
            }
            for (const btn of root.querySelectorAll('button, a, [role="button"]')) {
              const lbl = String(btn.innerText || btn.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
              if (/\\b(load more|show all|show more|next page|view all|see more)\\b/i.test(lbl)) {
                pushHint(lbl);
              }
            }
            for (const card of root.querySelectorAll('h1, h2, h3, h4, a, button, li, tr, article, section, [role="button"], [role="link"], [role="listitem"], [role="row"], [role="option"], [role="tab"], [role="menuitem"], [aria-label]')) {
              const aria = card.getAttribute?.('aria-label') || '';
              const ttl = card.getAttribute?.('title') || '';
              const raw = String(card.innerText || card.textContent || aria || ttl || '').replace(/\\s+/g, ' ').trim();
              const combined = aria && raw && !raw.toLowerCase().includes(aria.toLowerCase()) ? raw + ' [' + aria + ']' : (raw || aria || ttl);
              if (combined && combined.length <= 320) cardTexts.push(combined);
            }
          }
          const docEl = document.documentElement || document.body;
          const maxX = docEl ? Math.max(0, Math.round((docEl.scrollWidth || 0) - window.innerWidth)) : 0;
          const maxY = docEl ? Math.max(0, Math.round((docEl.scrollHeight || 0) - window.innerHeight)) : 0;
          return {
            bodyText: texts.join('\\n'),
            cardTexts: cardTexts.slice(0, 1800),
            paginationHints,
            scroll: {
              x: Math.round(window.scrollX || 0),
              y: Math.round(window.scrollY || 0),
              maxX,
              maxY,
            },
          };
        })()`,
        true,
      )) as
        | string
        | {
            bodyText?: string;
            cardTexts?: string[];
            paginationHints?: string[];
            scroll?: { x: number; y: number; maxX: number; maxY: number };
          };
      const payload = typeof rawPayload === "string" ? { bodyText: rawPayload } : (rawPayload ?? {});
      const bodyText = redactBrowserText(String(payload.bodyText || ""), this.secrets);
      const lines = bodyText.split(/\r?\n/);
      const flags = opts.ignoreCase !== false ? "i" : "";
      const normalizeSplitTokens = (s: string) =>
        s
          .replace(/\s+/g, " ")
          .replace(/#\s+(?=\d)/g, "#")
          .trim();
      const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const queryNorm = normalizeSplitTokens(query);
      const escapedNorm = escapeRe(queryNorm);
      const hashDigits = !opts.regexp && /^#\d+$/.test(queryNorm);
      const startsWord = /^[A-Za-z0-9]/.test(queryNorm);
      const endsWord = /[A-Za-z0-9]$/.test(queryNorm);
      const re = opts.regexp ? new RegExp(query, flags) : new RegExp(escapeRe(query), flags);
      const splitRe = opts.regexp
        ? re
        : hashDigits
          ? new RegExp(`${escapedNorm}(?!\\d)`, flags)
          : new RegExp(escapedNorm, flags);
      const boundaryRe = opts.regexp
        ? re
        : hashDigits
          ? new RegExp(`${escapedNorm}(?!\\d)`, flags)
          : new RegExp(
              `${startsWord ? "(?<![A-Za-z0-9])" : ""}${escapedNorm}${endsWord ? "(?![A-Za-z0-9])" : ""}`,
              flags,
            );
      const scoreText = (raw: string, exactCandidate?: string): 0 | 1 | 2 | 3 => {
        if (!raw) return 0;
        const norm = normalizeSplitTokens(raw);
        if (!opts.regexp && queryNorm.length > 0) {
          const cmpQ = opts.ignoreCase !== false ? queryNorm.toLowerCase() : queryNorm;
          const cmpCand = opts.ignoreCase !== false ? normalizeSplitTokens(exactCandidate ?? raw).toLowerCase() : normalizeSplitTokens(exactCandidate ?? raw);
          if (cmpCand === cmpQ || cmpCand === `#${cmpQ}`) return 3;
        }
        if (boundaryRe.test(norm)) {
          return opts.regexp ? 2 : 2;
        }
        if (!hashDigits && (re.test(raw) || (queryNorm.length > 0 && splitRe.test(norm)))) {
          return 1;
        }
        return 0;
      };
      const scoreToKind = (s: 1 | 2 | 3): "exact" | "boundary" | "partial" =>
        s === 3 ? "exact" : s === 2 ? "boundary" : "partial";
      const limit = Math.min(50, Math.max(1, opts.limit ?? 20));
      const rankedByKey = new Map<
        string,
        { index: number; line: string; context: string; score: 1 | 2 | 3; matchKind: "exact" | "boundary" | "partial" }
      >();
      const recordCandidate = (index: number, line: string, context: string, score: 0 | 1 | 2 | 3) => {
        if (score === 0) return;
        const key = context.toLowerCase();
        const prev = rankedByKey.get(key);
        if (!prev || score > prev.score) {
          rankedByKey.set(key, { index, line, context, score, matchKind: scoreToKind(score) });
        }
      };
      for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i];
        const joinedPair =
          i + 1 < lines.length ? normalizeSplitTokens(`${lineText} ${lines[i + 1]}`) : "";
        const lineScore = scoreText(lineText, lineText);
        const pairScore = lineScore >= 2 ? 0 : queryNorm.length > 0 ? scoreText(joinedPair) : 0;
        const best = (Math.max(lineScore, pairScore) as 0 | 1 | 2 | 3);
        if (best > 0) {
          const hitSplit = pairScore > lineScore;
          const ctx = lines
            .slice(Math.max(0, i - 1), Math.min(lines.length, i + (hitSplit ? 3 : 2)))
            .join(" | ")
            .trim();
          recordCandidate(i + 1, lineText.trim(), ctx, best);
        }
      }
      if (Array.isArray(payload.cardTexts)) {
        for (let i = 0; i < payload.cardTexts.length; i++) {
          const card = redactBrowserText(normalizeSplitTokens(payload.cardTexts[i]), this.secrets);
          const sc = scoreText(card, card);
          if (sc > 0) {
            recordCandidate(lines.length + i + 1, card, card, sc);
          }
        }
      }
      const matches = [...rankedByKey.values()]
        .sort((a, b) => b.score - a.score || a.index - b.index)
        .slice(0, limit)
        .map(({ index, line, context, matchKind }) => ({ index, line, context, matchKind }));
      return {
        matches,
        ...(payload.scroll ? { scroll: payload.scroll } : {}),
        ...(payload.paginationHints?.length ? { paginationHints: payload.paginationHints } : {}),
      };
    });
  }

  async animateCursorTo(
    x: number,
    y: number,
    label: string,
    signal?: AbortSignal,
    opts: { dispatchMouseMoves?: boolean; steps?: number } = {},
  ): Promise<void> {
    const targetX = Math.round(x);
    const targetY = Math.round(y);
    const start = this.lastCursorPos ?? {
      x: Math.max(14, targetX - 68),
      y: Math.max(14, targetY - 42),
    };
    this.assertActive(signal);
    const dist = Math.hypot(targetX - start.x, targetY - start.y);
    const steps =
      dist < 16
        ? 1
        : Math.min(4, Math.max(2, opts.steps ?? Math.ceil(dist / 260)));
    const stepDelayMs = dist < 16 ? 4 : Math.min(8, Math.max(4, Math.round(24 / steps)));

    for (let i = 1; i <= steps; i += 1) {
      this.assertActive(signal);
      const t = i / steps;
      const ease = 1 - Math.pow(1 - t, 2.2);
      const curX = Math.round(start.x + (targetX - start.x) * ease);
      const curY = Math.round(start.y + (targetY - start.y) * ease);
      this.host.setAgentCursor({ x: curX, y: curY, label, visible: true });
      if (opts.dispatchMouseMoves && this.cdp.isAttached()) {
        await this.cdp.dispatchTrustedMouseMove(curX, curY, signal).catch(() => {});
      }
      if (i < steps) {
        await sleepAbortable(stepDelayMs, signal);
      }
    }
    this.lastCursorPos = { x: targetX, y: targetY };
  }

  private isPointNearControlPopup(x: number, y: number, vpWidth?: number): boolean {
    const saved = this.host.getControlPopupPos?.() ?? null;
    if (saved && typeof saved.x === "number" && typeof saved.y === "number") {
      // Generous padding around popup shell (min 296px, max 420px, ~76px tall)
      return x >= saved.x - 16 && x <= saved.x + 440 && y >= saved.y - 16 && y <= saved.y + 112;
    }
    const width = vpWidth && vpWidth > 0 ? vpWidth : this.host.getViewportBounds().width || 1280;
    const center = width / 2;
    // Default position: top: 12px, left: 50%, transform: translateX(-50%)
    return y >= 0 && y <= 116 && x >= center - 224 && x <= center + 224;
  }

  private async withControlPopupPassThrough<T>(
    hitX: number,
    hitY: number,
    fn: () => Promise<T>,
    vpWidth?: number,
  ): Promise<T> {
    if (!this.isPointNearControlPopup(hitX, hitY, vpWidth)) {
      return await fn();
    }
    const wc = this.host.webContents;
    const canExec = !wc.isDestroyed() && typeof wc.executeJavaScript === "function";
    let hidden = false;
    try {
      if (canExec) {
        hidden = Boolean(
          await withTimeout(
            wc.executeJavaScript(
              `(() => { const h = document.getElementById('__vz-control-popup-host'); if (!h) return false; h.dataset.vzPrevPe = h.style.pointerEvents || ''; h.style.pointerEvents = 'none'; if (h.shadowRoot) { const s = h.shadowRoot.querySelector('.shell'); if (s) { s.dataset.vzPrevPe = s.style.pointerEvents || ''; s.style.pointerEvents = 'none'; } } return true; })()`,
              true,
            ),
            1_000,
            "popupPassThrough.hide",
          ).catch(() => false),
        );
      }
      return await fn();
    } finally {
      if (hidden && canExec && !wc.isDestroyed()) {
        await withTimeout(
          wc.executeJavaScript(
            `(() => { const h = document.getElementById('__vz-control-popup-host'); if (!h) return; h.style.pointerEvents = h.dataset.vzPrevPe || ''; delete h.dataset.vzPrevPe; if (h.shadowRoot) { const s = h.shadowRoot.querySelector('.shell'); if (s) { s.style.pointerEvents = s.dataset.vzPrevPe || ''; delete s.dataset.vzPrevPe; } } })()`,
            true,
          ),
          1_000,
          "popupPassThrough.restore",
        ).catch(() => {});
      }
    }
  }

  /**
   * Brief post-click DOM/URL settle wait (up to `maxWaitMs`, default 420ms) so
   * `observe: true` captures SPA route transitions after clicks without extra `tab_wait` turns.
   */
  async waitForClickSettle(
    urlBefore: string,
    opts: { maxWaitMs?: number; navMaxWaitMs?: number; quietMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ navigated: boolean; domMutated: boolean; stillUpdating?: boolean }> {
    this.assertActive(opts.signal);
    const wc = this.host.webContents;
    if (wc.isDestroyed() || typeof wc.executeJavaScript !== "function") {
      return { navigated: false, domMutated: false };
    }
    const maxWaitMs = Math.max(60, Math.min(2_000, Math.round(opts.maxWaitMs ?? 900)));
    const navMaxWaitMs = Math.max(maxWaitMs, Math.min(2_200, Math.round(opts.navMaxWaitMs ?? 1_500)));
    const quietMs = Math.max(35, Math.min(250, Math.round(opts.quietMs ?? 65)));
    const settleStartedAt = Date.now();
    const inflightDataIds = new Set<string>();
    const unsubscribeNet = this.cdp.isAttached()
      ? this.cdp.onEvent((method, params) => {
          const reqId = typeof params.requestId === "string" ? params.requestId : undefined;
          if (!reqId) return;
          if (method === "Network.requestWillBeSent") {
            const reqType = typeof params.type === "string" ? params.type : "";
            if (reqType === "XHR" || reqType === "Fetch") {
              inflightDataIds.add(reqId);
            }
          } else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
            inflightDataIds.delete(reqId);
          }
        })
      : undefined;
    if (this.cdp.isAttached()) {
      await this.cdp.send("Network.enable", {}, undefined, 500, opts.signal).catch(() => {});
    }
    let settled: unknown;
    try {
      settled = await withTimeout(
        wc.executeJavaScript(
          `new Promise((resolve) => {
            const startUrl = ${JSON.stringify(urlBefore || "")};
            const maxMs = ${maxWaitMs};
            const navMaxMs = ${navMaxWaitMs};
            const quietMs = ${quietMs};
            let done = false;
            let domMutated = false;
            let navExtended = false;
            let shellExtended = false;
            let lastStructuralAddAt = 0;
            let quietTimer;
            let hardTimer;
            let obs;
            const lastStylePulse = new WeakMap();
            const countMainBodyNamedControls = () => {
              let cnt = 0;
              try {
                const nodes = document.querySelectorAll('button:not([disabled]), a[href], input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), select:not([disabled]), [role="button"]:not([aria-disabled="true"])');
                for (let i = 0; i < nodes.length && i < 160; i++) {
                  const el = nodes[i];
                  const r = el.getBoundingClientRect();
                  if (r.width < 12 || r.height < 12 || r.bottom <= 64 || r.top >= window.innerHeight) continue;
                  const lbl = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '').trim();
                  if (lbl.length > 0) cnt += 1;
                }
              } catch {}
              return cnt;
            };
            const hasMainBodyNamedControl = () => countMainBodyNamedControls() > 0;
            const hasRunningEntranceAnim = () => {
              try {
                if (typeof document.getAnimations !== 'function') return false;
                const anims = document.getAnimations();
                for (let i = 0; i < anims.length; i++) {
                  const a = anims[i];
                  if (!a || a.playState !== 'running') continue;
                  const timing = a.effect && typeof a.effect.getTiming === 'function' ? a.effect.getTiming() : null;
                  if (timing && timing.iterations === Infinity) continue;
                  // Ignore tiny overlay animations
                  const tgt = a.effect && a.effect.target;
                  if (tgt && isOverlay(tgt)) continue;
                  return true;
                }
              } catch {}
              return false;
            };
            const isOverlay = (node) => {
              const el = node && node.nodeType === 1 ? node : node && node.parentElement;
              if (!el || !el.closest) return false;
              return Boolean(el.closest('#__vz-cursor-overlay-host, #__vz-control-popup-host, #__vz-watermark-host, [data-vz-overlay]'));
            };
            const isMeaningfulMutation = (m) => {
              if (!m || isOverlay(m.target)) return false;
              if (m.type === 'attributes') {
                const el = m.target;
                const name = m.attributeName || '';
                if (!el || !el.getAttribute) return false;
                const curVal = el.getAttribute(name);
                if (m.oldValue !== null && m.oldValue !== undefined && curVal === m.oldValue) return false;
                if (name === 'style' || name === 'class') {
                  const now = Date.now();
                  const rec = lastStylePulse.get(el) || {};
                  const prev = rec[name] || 0;
                  rec[name] = now;
                  lastStylePulse.set(el, rec);
                  if (prev > 0 && now - prev < 200) return false;
                }
              }
              return true;
            };
            const isPageInActiveTransition = () => {
              try {
                if (typeof document.getAnimations === 'function') {
                  const anims = document.getAnimations();
                  for (let i = 0; i < anims.length; i++) {
                    const a = anims[i];
                    if (a && a.playState === 'running') {
                      const timing = a.effect && typeof a.effect.getTiming === 'function' ? a.effect.getTiming() : null;
                      if (!timing || timing.iterations !== Infinity) return true;
                    }
                  }
                }
                if (document.querySelector('[aria-busy="true"], [role="progressbar"], progress, button[disabled]')) {
                  return true;
                }
              } catch {}
              return false;
            };
            let pollTimer;
            const cleanupTimers = () => {
              if (quietTimer) clearTimeout(quietTimer);
              if (hardTimer) clearTimeout(hardTimer);
              if (pollTimer) clearInterval(pollTimer);
            };
            const finish = (hitDeadline = false) => {
              if (done) return;
              const navigatedNow = location.href !== startUrl;
              const bodyLen = document.body && document.body.innerText ? document.body.innerText.trim().length : 0;
              if (!navExtended && navigatedNow && (document.readyState !== 'complete' || bodyLen < 40)) {
                navExtended = true;
                if (hardTimer) clearTimeout(hardTimer);
                hardTimer = setTimeout(() => { done = true; cleanupTimers(); try { obs?.disconnect(); } catch {} resolve({ navigated: true, domMutated: true, stillUpdating: true }); }, Math.max(120, navMaxMs - maxMs));
                if (quietTimer) clearTimeout(quietTimer);
                quietTimer = setTimeout(() => { done = true; cleanupTimers(); try { obs?.disconnect(); } catch {} resolve({ navigated: true, domMutated: true, stillUpdating: false }); }, Math.max(quietMs, 140));
                return;
              }
              // Dynamic content-aware micro-stability gate:
              // 1) If click mutated DOM into a loading/countdown shell with zero enabled main-body controls yet, OR
              // 2) If new elements / finite entrance animations (staggered buttons, cards, dropdowns) are STILL actively entering:
              // wait dynamically until element count & entrance animations stabilize for ~280ms (capped at 5.2s)
              // so the LLM never receives a half-rendered frame with missing buttons.
              const needsStaggerSettle =
                domMutated &&
                !hitDeadline &&
                (hasRunningEntranceAnim() || (lastStructuralAddAt > 0 && Date.now() - lastStructuralAddAt < 280));
              if (!shellExtended && (domMutated || navigatedNow) && (!hasMainBodyNamedControl() || needsStaggerSettle)) {
                shellExtended = true;
                let idleTicksWithoutTransition = 0;
                let stableControlsTicks = 0;
                let prevCtrlCount = countMainBodyNamedControls();
                if (hardTimer) clearTimeout(hardTimer);
                hardTimer = setTimeout(() => {
                  done = true;
                  cleanupTimers();
                  try { obs?.disconnect(); } catch {}
                  resolve({ navigated: location.href !== startUrl, domMutated: true, stillUpdating: true });
                }, 5200);
                if (quietTimer) clearTimeout(quietTimer);
                pollTimer = setInterval(() => {
                  if (done) return;
                  const curCount = countMainBodyNamedControls();
                  const animActive = hasRunningEntranceAnim();
                  const recentlyAdded = lastStructuralAddAt > 0 && Date.now() - lastStructuralAddAt < 260;
                  if (curCount > 0) {
                    if (curCount === prevCtrlCount && !animActive && !recentlyAdded) {
                      stableControlsTicks += 1;
                      // Controls present AND count unchanged AND entrance animations finished for ~300ms -> settled!
                      if (stableControlsTicks >= 2) {
                        done = true;
                        cleanupTimers();
                        try { obs?.disconnect(); } catch {}
                        resolve({ navigated: location.href !== startUrl, domMutated: true, stillUpdating: false });
                        return;
                      }
                    } else {
                      prevCtrlCount = curCount;
                      stableControlsTicks = 0;
                    }
                    return;
                  }
                  prevCtrlCount = 0;
                  stableControlsTicks = 0;
                  if (isPageInActiveTransition()) {
                    idleTicksWithoutTransition = 0;
                  } else {
                    idleTicksWithoutTransition += 1;
                    // Truly static page (e.g. canvas game) with no animations/busy indicators: exit cleanly after ~600ms
                    if (idleTicksWithoutTransition >= 4) {
                      done = true;
                      cleanupTimers();
                      try { obs?.disconnect(); } catch {}
                      resolve({ navigated: location.href !== startUrl, domMutated: true, stillUpdating: false });
                    }
                  }
                }, 150);
                return;
              }
              done = true;
              cleanupTimers();
              try { obs?.disconnect(); } catch {}
              resolve({ navigated: navigatedNow, domMutated: domMutated || navigatedNow, stillUpdating: Boolean(hitDeadline && domMutated) });
            };
            const bump = () => {
              if (shellExtended) {
                return;
              }
              if (quietTimer) clearTimeout(quietTimer);
              quietTimer = setTimeout(() => finish(false), quietMs);
            };
            hardTimer = setTimeout(() => finish(true), maxMs);
            try {
              obs = new MutationObserver((mutations) => {
                for (const m of mutations) {
                  if (isMeaningfulMutation(m)) {
                    domMutated = true;
                    if (m.type === 'childList' && m.addedNodes && m.addedNodes.length > 0) {
                      lastStructuralAddAt = Date.now();
                    }
                    bump();
                    break;
                  }
                }
              });
              const observedDocs = new Set();
              const attachDoc = (doc) => {
                if (!doc || observedDocs.has(doc) || !doc.body) return;
                observedDocs.add(doc);
                try {
                  obs.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeOldValue: true });
                } catch {}
                try {
                  const frames = doc.querySelectorAll ? doc.querySelectorAll('iframe, frame') : [];
                  for (const fr of frames) {
                    try {
                      if (fr.contentDocument) attachDoc(fr.contentDocument);
                    } catch {}
                  }
                } catch {}
              };
              attachDoc(document);
            } catch {}
            bump();
          })`,
          true,
        ),
        Math.max(navMaxWaitMs, 5_600) + 400,
        "clickSettle",
      ).catch(() => null);

      const base = settled && typeof settled === "object"
        ? (settled as { navigated?: boolean; domMutated?: boolean; stillUpdating?: boolean })
        : { navigated: false, domMutated: false, stillUpdating: false };
      if ((base.navigated || base.domMutated) && inflightDataIds.size > 0) {
        const deadline = settleStartedAt + Math.min(navMaxWaitMs, 480);
        while (inflightDataIds.size > 0 && Date.now() < deadline && !opts.signal?.aborted) {
          await new Promise((r) => setTimeout(r, 25));
        }
        // Let the DOM paint any synchronous render after the XHR settles
        await new Promise((r) => setTimeout(r, 25));
      }
      if (settled && typeof settled === "object") {
        return {
          navigated: Boolean(base.navigated),
          domMutated: Boolean(base.domMutated),
          ...(base.stillUpdating ? { stillUpdating: true } : {}),
        };
      }
      return { navigated: false, domMutated: false };
    } finally {
      unsubscribeNet?.();
    }
  }

  async clickElement(
    elementId: string,
    opts: {
      button?: "left" | "right" | "middle";
      clickCount?: number;
      doubleClick?: boolean;
      rightClick?: boolean;
      modifiers?: number;
      offsetX?: number;
      offsetY?: number;
      expectedVersion?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      const button = opts.button ?? (opts.rightClick ? "right" : "left");
      const clickCount = opts.clickCount ?? (opts.doubleClick ? 2 : 1);
      const modifiers = opts.modifiers ?? 0;
      const target = await this.resolveAndValidateTarget(elementId, {
        expectedVersion: opts.expectedVersion,
        signal: opts.signal,
      });

      const clickLabel =
        button === "right"
          ? "Right click"
          : button === "middle"
            ? "Middle click"
            : clickCount >= 3
              ? "Triple click"
              : clickCount === 2
                ? "Double click"
                : "Click";

      if (target.backendNodeId && this.cdp.isAttached()) {
        const hasOffset = opts.offsetX !== undefined || opts.offsetY !== undefined;
        const supportsRichProbe =
          !hasOffset && typeof this.cdp.findClickablePointForBackendNode === "function";

        // Multi-attempt click pipeline:
        // 1. Multi-alignment reveal (if-needed -> center -> start -> end) to clear sticky headers/footers.
        // 2. 9-point hit probe + <label> proxy for hidden checkbox/radio + brief wait on pointer-events:none animations.
        // 3. Animate live cursor to verified target, then run pre-dispatch anti-shift guard right before clicking.
        // 4. Retry once if element shifted during cursor animation; use guarded DOM click+focus fallback for
        //    contenteditable or non-interactive decorative overlays; never misfire onto an unrelated interactive control.
        const maxClickAttempts = supportsRichProbe ? 2 : 1;
        for (let attempt = 1; attempt <= maxClickAttempts; attempt += 1) {
          this.assertActive(opts.signal);
          let box: { x: number; y: number; width: number; height: number; centerX: number; centerY: number } | null = null;
          let hitX = 0;
          let hitY = 0;
          let useDomFallback = false;
          let probedLabel = "";

          if (supportsRichProbe) {
            const alignments: Array<undefined | "center" | "start" | "end"> = [
              undefined,
              "center",
              "start",
              "end",
            ];
            let lastProbe: Awaited<ReturnType<typeof this.cdp.findClickablePointForBackendNode>> | null = null;
            let resolvedPoint: { x: number; y: number } | null = null;

            for (const align of alignments) {
              box = await this.cdp.scrollIntoViewAndGetBox(target.backendNodeId, {
                sessionId: target.sessionId,
                frameId: target.frameId,
                ...(align ? { align } : {}),
                signal: opts.signal,
              });
              // Brief retry loop when an element is mid-fade-in (pointer-events: none)
              const pointerWaitDeadline = Date.now() + 450;
              for (;;) {
                const probe = await this.cdp.findClickablePointForBackendNode!(target.backendNodeId, {
                  sessionId: target.sessionId,
                  frameId: target.frameId,
                  signal: opts.signal,
                });
                lastProbe = probe;
                if (probe.label) probedLabel = probe.label;
                if (probe.disabled || probe.fileInput) {
                  return {
                    success: false,
                    message: probe.blocker || `Target ${target.ref} is disabled or cannot be clicked.`,
                  };
                }
                if (probe.blocker === "unavailable") {
                  // Transport/mock does not support Runtime.callFunctionOn on this node; fall back to box center.
                  break;
                }
                if (probe.isClickable && probe.x !== null && probe.y !== null) {
                  resolvedPoint = { x: probe.x, y: probe.y };
                  if (probe.isContentEditable && button === "left" && clickCount === 1) {
                    useDomFallback = true;
                  }
                  break;
                }
                if (probe.ignoresPointer && Date.now() < pointerWaitDeadline) {
                  await new Promise((r) => setTimeout(r, 90));
                  this.assertActive(opts.signal);
                  continue;
                }
                break;
              }
              if (resolvedPoint) break;
              if (lastProbe?.blocker === "detached" || lastProbe?.blocker === "unavailable") break;
            }

            if (!resolvedPoint) {
              if (box && lastProbe?.blocker === "unavailable") {
                const basePt = this.computeVisibleBoxCenter(
                  box,
                  await this.getCssViewportSize(opts.signal),
                );
                hitX = Math.round(basePt.x);
                hitY = Math.round(basePt.y);
              } else if (
                box &&
                button === "left" &&
                clickCount === 1 &&
                lastProbe &&
                !lastProbe.disabled &&
                !lastProbe.fileInput &&
                !lastProbe.ignoresPointer &&
                lastProbe.blocker !== "detached" &&
                lastProbe.blockerInteractive === false &&
                typeof this.cdp.clickAndFocusBackendNodeFallback === "function"
              ) {
                hitX = Math.round(box.centerX);
                hitY = Math.round(box.centerY);
                useDomFallback = true;
              } else {
                const blockerDesc = lastProbe?.ignoresPointer
                  ? `Target ${target.ref} currently ignores pointer events (still animating/transitioning). Wait briefly and try again.`
                  : lastProbe?.blocker === "detached"
                    ? `Target ${target.ref} is no longer attached to the page. Re-read the page first.`
                    : `Target ${target.ref} is covered by ${lastProbe?.blocker || "another element"} and could not be clicked safely. Close any overlapping overlay/drawer or inspect the page.`;
                return { success: false, message: blockerDesc };
              }
            } else {
              hitX = Math.round(resolvedPoint.x);
              hitY = Math.round(resolvedPoint.y);
            }
          } else {
            box = await this.cdp.scrollIntoViewAndGetBox(target.backendNodeId, {
              sessionId: target.sessionId,
              frameId: target.frameId,
              signal: opts.signal,
            });
            if (!box) {
              throw new BrowserTargetChangedError(
                `Target ${target.ref} has no visible layout box.`,
              );
            }
            const basePt = hasOffset
              ? { x: box.centerX, y: box.centerY }
              : this.computeVisibleBoxCenter(box, await this.getCssViewportSize(opts.signal));
            hitX = Math.round(basePt.x + (opts.offsetX ?? 0));
            hitY = Math.round(basePt.y + (opts.offsetY ?? 0));
            if (!hasOffset && typeof this.cdp.verifyClickReceiver === "function") {
              const check = await this.cdp.verifyClickReceiver(target.backendNodeId, hitX, hitY, {
                sessionId: target.sessionId,
                frameId: target.frameId,
                signal: opts.signal,
              });
              if (check.blocked) {
                return {
                  success: false,
                  message: check.reason || `Target ${target.ref} is blocked or disabled.`,
                };
              }
            }
          }

          if (box) {
            target.controlBox = { x: box.x, y: box.y, width: box.width, height: box.height };
          }

          await this.animateCursorTo(hitX, hitY, clickLabel, opts.signal);

          // Pre-dispatch anti-shift click guard: verify target is STILL at (hitX, hitY) right after
          // cursor animation before dispatching click so animated shifts never hit an adjacent button.
          if (supportsRichProbe && !useDomFallback) {
            const preGuard = await this.cdp.findClickablePointForBackendNode!(target.backendNodeId, {
              sessionId: target.sessionId,
              frameId: target.frameId,
              dispatchPoint: { x: hitX, y: hitY },
              signal: opts.signal,
            });
            if (!preGuard.isClickable && preGuard.blocker !== "unavailable") {
              if (attempt < maxClickAttempts) {
                await new Promise((r) => setTimeout(r, 80));
                continue;
              }
              return {
                success: false,
                message: `Target ${target.ref} moved or became covered (${preGuard.blocker || "shifted"}) right before click dispatch; no click was sent. Wait briefly or re-read the page.`,
              };
            }
          }

          this.host.setAgentCursor({
            x: hitX,
            y: hitY,
            label: clickLabel,
            clicking: true,
            visible: true,
          });
          let dialogNote = "";
          try {
            if (useDomFallback && typeof this.cdp.clickAndFocusBackendNodeFallback === "function") {
              const fb = await this.cdp.clickAndFocusBackendNodeFallback(target.backendNodeId, {
                sessionId: target.sessionId,
                signal: opts.signal,
              });
              if (fb.label && !probedLabel) probedLabel = fb.label;
              if (!fb.clicked) {
                return {
                  success: false,
                  message: `Target ${target.ref} could not be clicked because it became detached.`,
                };
              }
            } else {
              const outcome = await this.withControlPopupPassThrough(hitX, hitY, () =>
                this.cdp.dispatchTrustedMouseClick(hitX, hitY, {
                  button,
                  clickCount,
                  modifiers,
                  signal: opts.signal,
                }),
              );
              if (outcome?.dialogOpened) {
                dialogNote = ` [Dialog opened: ${outcome.dialogOpened.type} ${JSON.stringify(outcome.dialogOpened.message)} — call tab_accept_dialog/browser_accept_dialog or tab_dismiss_dialog/browser_dismiss_dialog first.]`;
              } else if (typeof this.cdp.ensureBackendNodeFocused === "function") {
                await this.cdp.ensureBackendNodeFocused(target.backendNodeId, {
                  sessionId: target.sessionId,
                  signal: opts.signal,
                });
              }
            }
          } finally {
            this.host.setAgentCursor({
              x: hitX,
              y: hitY,
              label: clickLabel,
              clicking: false,
              visible: true,
            });
          }
          const resolvedName = (target.name?.trim() || probedLabel).slice(0, 60);
          const clickedName = resolvedName ? ` "${resolvedName}"` : "";
          return {
            success: true,
            message: `Clicked ${target.ref}${clickedName} (${button} x${clickCount}) at (${hitX}, ${hitY})${dialogNote}`,
          };
        }
      }

      if (target.fallbackKey) {
        const located = (await withTimeout(
          this.host.webContents.executeJavaScript(
            `(async () => {
              const el = globalThis.__vzReadonlyNodes?.get(${JSON.stringify(target.fallbackKey)});
              if (!el || !el.isConnected) return { found: false };
              const r0 = el.getBoundingClientRect();
              if (r0.top < 48 || r0.bottom > window.innerHeight - 24 || r0.left < 0 || r0.right > window.innerWidth) {
                el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
                await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
              }
              const r = el.getBoundingClientRect();
              return { found: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`,
            true,
          ),
          4_000,
          "clickElement.fallbackLocate",
        )) as { found: boolean; x?: number; y?: number };

        let resolvedX = located?.found ? located.x : undefined;
        let resolvedY = located?.found ? located.y : undefined;
        if ((resolvedX === undefined || resolvedY === undefined) && target.name?.trim()) {
          // Self-heal detached React/SPA DOM nodes by re-locating the live control by role/name
          const healed = await this.locateLiveTarget(
            { text: target.name.trim(), role: target.role },
            opts.signal,
          ).catch(() => null);
          if (healed?.found) {
            resolvedX = healed.x;
            resolvedY = healed.y;
          }
        }
        if (resolvedX === undefined || resolvedY === undefined) {
          throw new BrowserTargetChangedError(`Fallback node ${target.ref} is detached.`);
        }
        const hitX = Math.round(resolvedX + (opts.offsetX ?? 0));
        const hitY = Math.round(resolvedY + (opts.offsetY ?? 0));
        await this.animateCursorTo(hitX, hitY, clickLabel, opts.signal);
        this.host.setAgentCursor({
          x: hitX,
          y: hitY,
          label: clickLabel,
          clicking: true,
          visible: true,
        });
        let dialogNote = "";
        try {
          if (this.cdp.isAttached()) {
            const outcome = await this.withControlPopupPassThrough(hitX, hitY, () =>
              this.cdp.dispatchTrustedMouseClick(hitX, hitY, {
                button,
                clickCount,
                modifiers,
                signal: opts.signal,
              }),
            );
            if (outcome?.dialogOpened) {
              dialogNote = ` [Dialog opened: ${outcome.dialogOpened.type} ${JSON.stringify(outcome.dialogOpened.message)} — call tab_accept_dialog/browser_accept_dialog or tab_dismiss_dialog/browser_dismiss_dialog first.]`;
            }
          } else {
            await this.withControlPopupPassThrough(hitX, hitY, () =>
              this.clickAtAbsoluteInternal(hitX, hitY, {
                button,
                clickCount,
                modifiers,
                signal: opts.signal,
              }),
            );
          }
        } finally {
          this.host.setAgentCursor({
            x: hitX,
            y: hitY,
            label: clickLabel,
            clicking: false,
            visible: true,
          });
        }
        const clickedName = target.name?.trim() ? ` "${target.name.trim().slice(0, 60)}"` : "";
        return {
          success: true,
          message: `Clicked ${target.ref}${clickedName} (${button} x${clickCount}) at (${hitX}, ${hitY})${dialogNote}`,
        };
      }

      throw new BrowserTargetChangedError(`No runnable locator found for ${elementId}`);
    });
  }

  async clickAtAbsolute(
    x: number,
    y: number,
    opts: {
      button?: "left" | "right" | "middle";
      clickCount?: number;
      doubleClick?: boolean;
      rightClick?: boolean;
      modifiers?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      const button = opts.button ?? (opts.rightClick ? "right" : "left");
      const clickCount = opts.clickCount ?? (opts.doubleClick ? 2 : 1);
      const modifiers = opts.modifiers ?? 0;
      const clickLabel =
        button === "right"
          ? "Right click"
          : button === "middle"
            ? "Middle click"
            : clickCount >= 3
              ? "Triple click"
              : clickCount === 2
                ? "Double click"
                : "Click";
      const vp = await this.getCssViewportSize(opts.signal);
      let rawX = Math.round(x);
      let rawY = Math.round(y);

      // If caller targeted a coordinate outside the current viewport (below/above), automatically
      // scroll the page so that coordinate comes visibly into the viewport center BEFORE moving
      // the cursor and clicking.
      let scrollNote = "";
      if (
        vp &&
        vp.height > 0 &&
        (rawY < 0 || rawY >= vp.height || rawX < 0 || rawX >= vp.width) &&
        !this.host.webContents.isDestroyed() &&
        typeof this.host.webContents.executeJavaScript === "function"
      ) {
        const scrollOutcome = (await withTimeout(
          this.host.webContents.executeJavaScript(
            `(async () => {
              const wantX = ${rawX}, wantY = ${rawY};
              const beforeX = window.scrollX || 0;
              const beforeY = window.scrollY || 0;
              const targetScrollY = wantY < 0 || wantY >= window.innerHeight
                ? Math.max(0, beforeY + wantY - Math.round(window.innerHeight * 0.5))
                : beforeY;
              const targetScrollX = wantX < 0 || wantX >= window.innerWidth
                ? Math.max(0, beforeX + wantX - Math.round(window.innerWidth * 0.5))
                : beforeX;
              window.scrollTo({ left: targetScrollX, top: targetScrollY, behavior: 'instant' });
              await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
              const dx = (window.scrollX || 0) - beforeX;
              const dy = (window.scrollY || 0) - beforeY;
              return { dx: Math.round(dx), dy: Math.round(dy) };
            })()`,
            true,
          ),
          1_500,
          "clickAtAbsolute.autoScroll",
        ).catch(() => null)) as { dx?: number; dy?: number } | null;
        if (scrollOutcome && (scrollOutcome.dx || scrollOutcome.dy)) {
          rawX -= scrollOutcome.dx ?? 0;
          rawY -= scrollOutcome.dy ?? 0;
          scrollNote = ` [auto-scrolled by (${scrollOutcome.dx ?? 0}, ${scrollOutcome.dy ?? 0})]`;
        }
      }

      let targetX =
        vp && vp.width > 0
          ? Math.max(0, Math.min(vp.width - 1, rawX))
          : rawX;
      let targetY =
        vp && vp.height > 0
          ? Math.max(0, Math.min(vp.height - 1, rawY))
          : rawY;

      // Magnetic interactive-control snap: if raw coordinates miss onto dead background
      // (within 24px of a visible interactive button/link/input), snap dynamically to the
      // button's exact center so small coordinate estimation drift never wastes turns on [hit: none].
      let snapNote = "";
      if (
        !this.host.webContents.isDestroyed() &&
        typeof this.host.webContents.executeJavaScript === "function"
      ) {
        const snap = (await withTimeout(
          this.host.webContents.executeJavaScript(
            `(() => {
              const px = ${targetX}, py = ${targetY};
              const isInteractive = (el) => {
                if (!el || el.nodeType !== 1) return false;
                const tag = el.tagName.toLowerCase();
                if (tag === 'button' || tag === 'a' || tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'canvas' || tag === 'video' || tag === 'label') return true;
                const role = (el.getAttribute('role') || '').toLowerCase();
                if (role === 'button' || role === 'link' || role === 'menuitem' || role === 'tab' || role === 'option' || role === 'checkbox' || role === 'radio' || role === 'switch') return true;
                if (el.hasAttribute('onclick') || el.getAttribute('tabindex') === '0') return true;
                try { if (window.getComputedStyle(el).cursor === 'pointer') return true; } catch {}
                return false;
              };
              const hit = document.elementFromPoint(px, py);
              let cur = hit;
              while (cur && cur !== document.body && cur !== document.documentElement) {
                if (isInteractive(cur)) return { snapped: false };
                cur = cur.parentElement;
              }
              const candidates = document.querySelectorAll('button:not([disabled]), a[href], input:not([type="hidden"]):not([disabled]), [role="button"]:not([aria-disabled="true"]), [role="link"], [role="tab"], [role="menuitem"]');
              let best = null;
              let bestDist = 24;
              for (let i = 0; i < candidates.length && i < 250; i++) {
                const el = candidates[i];
                const r = el.getBoundingClientRect();
                if (r.width < 8 || r.height < 8 || r.bottom <= 0 || r.top >= window.innerHeight || r.right <= 0 || r.left >= window.innerWidth) continue;
                const dx = px < r.left ? r.left - px : (px > r.right ? px - r.right : 0);
                const dy = py < r.top ? r.top - py : (py > r.bottom ? py - r.bottom : 0);
                const edgeDist = Math.hypot(dx, dy);
                if (edgeDist <= bestDist) {
                  bestDist = edgeDist;
                  const lbl = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().slice(0, 40);
                  best = { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2), tag: el.tagName.toLowerCase(), label: lbl };
                }
              }
              return best ? { snapped: true, ...best } : { snapped: false };
            })()`,
            true,
          ),
          600,
          "clickAtAbsolute.magneticSnap",
        ).catch(() => null)) as {
          snapped?: boolean;
          cx?: number;
          cy?: number;
          tag?: string;
          label?: string;
        } | null;
        if (snap?.snapped && typeof snap.cx === "number" && typeof snap.cy === "number") {
          const origX = targetX;
          const origY = targetY;
          targetX = vp && vp.width > 0 ? Math.max(0, Math.min(vp.width - 1, snap.cx)) : snap.cx;
          targetY = vp && vp.height > 0 ? Math.max(0, Math.min(vp.height - 1, snap.cy)) : snap.cy;
          const lblPart = snap.label ? ` "${snap.label}"` : "";
          snapNote = ` [snapped from (${origX},${origY}) to ${snap.tag || "control"}${lblPart} center]`;
        }
      }
      await this.animateCursorTo(targetX, targetY, clickLabel, opts.signal);
      this.host.setAgentCursor({
        x: targetX,
        y: targetY,
        label: clickLabel,
        clicking: true,
        visible: true,
      });
      let dialogNote = "";
      try {
        if (this.cdp.isAttached()) {
          const outcome = await this.withControlPopupPassThrough(
            targetX,
            targetY,
            () =>
              this.cdp.dispatchTrustedMouseClick(targetX, targetY, {
                button,
                clickCount,
                modifiers,
                signal: opts.signal,
              }),
            vp?.width,
          );
          if (outcome?.dialogOpened) {
            dialogNote = ` [Dialog opened: ${outcome.dialogOpened.type} ${JSON.stringify(outcome.dialogOpened.message)} — call tab_accept_dialog/browser_accept_dialog or tab_dismiss_dialog/browser_dismiss_dialog first.]`;
          }
        } else {
          await this.withControlPopupPassThrough(
            targetX,
            targetY,
            () =>
              this.clickAtAbsoluteInternal(targetX, targetY, {
                button,
                clickCount,
                modifiers,
                signal: opts.signal,
              }),
            vp?.width,
          );
        }
      } finally {
        this.host.setAgentCursor({
          x: targetX,
          y: targetY,
          label: clickLabel,
          clicking: false,
          visible: true,
        });
      }
      let hitHint = "";
      if (this.cdp.isAttached() && !dialogNote && !this.cdp.getActiveDialog()) {
        const hit = await withTimeout(
          this.cdp.resolveControlsAtPoint(targetX, targetY, opts.signal),
          450,
          "hitProbe",
        ).catch(() => null);
        const top = hit?.controls?.[0];
        if (top && top.role) {
          const safeName = top.name ? ` ${JSON.stringify(redactBrowserText(top.name, this.secrets).slice(0, 60))}` : "";
          hitHint = ` [hit: ${top.role}${safeName}]`;
        }
      }
      return {
        success: true,
        message: `Clicked (${button} x${clickCount}) at (${targetX}, ${targetY})${scrollNote}${snapNote}${hitHint}${dialogNote}`,
      };
    });
  }

  private async clickAtAbsoluteInternal(
    x: number,
    y: number,
    opts: {
      button?: "left" | "right" | "middle";
      clickCount?: number;
      doubleClick?: boolean;
      rightClick?: boolean;
      modifiers?: number;
      signal?: AbortSignal;
    },
  ): Promise<void> {
    const wc = this.host.webContents;
    const button = opts.button ?? (opts.rightClick ? "right" : "left");
    const clickCount = opts.clickCount ?? (opts.doubleClick ? 2 : 1);
    const modList: Array<"alt" | "control" | "meta" | "shift"> = [];
    const mask = opts.modifiers ?? 0;
    if (mask & 1) modList.push("alt");
    if (mask & 2) modList.push("control");
    if (mask & 4) modList.push("meta");
    if (mask & 8) modList.push("shift");
    const zoomRaw =
      typeof (wc as { getZoomFactor?: () => number }).getZoomFactor === "function"
        ? (wc as { getZoomFactor: () => number }).getZoomFactor()
        : 1;
    const zoom = Number.isFinite(zoomRaw) && zoomRaw > 0 ? zoomRaw : 1;
    // Electron sendInputEvent operates in DIPs, whereas CSS/CDP coords are scaled by page zoom.
    const dipX = Math.round(x * zoom);
    const dipY = Math.round(y * zoom);
    const bounds = this.host.getViewportBounds();
    const clampedX =
      bounds && bounds.width > 0
        ? Math.max(0, Math.min(Math.round(bounds.width) - 1, dipX))
        : dipX;
    const clampedY =
      bounds && bounds.height > 0
        ? Math.max(0, Math.min(Math.round(bounds.height) - 1, dipY))
        : dipY;
    wc.sendInputEvent({ type: "mouseMove", x: clampedX, y: clampedY, modifiers: modList });
    for (let c = 1; c <= clickCount; c += 1) {
      wc.sendInputEvent({
        type: "mouseDown",
        x: clampedX,
        y: clampedY,
        button,
        clickCount: c,
        modifiers: modList,
      });
      await sleepAbortable(10, opts.signal);
      this.assertActive(opts.signal);
      wc.sendInputEvent({
        type: "mouseUp",
        x: clampedX,
        y: clampedY,
        button,
        clickCount: c,
        modifiers: modList,
      });
    }
  }

  async hoverElement(
    target: { elementId?: string; x?: number; y?: number; expectedVersion?: number },
    signal?: AbortSignal,
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(signal);
      let x = target.x;
      let y = target.y;

      if (target.elementId) {
        const entry = await this.resolveAndValidateTarget(target.elementId, {
          expectedVersion: target.expectedVersion,
          signal,
        });
        if (entry.backendNodeId && this.cdp.isAttached()) {
          const box = await this.cdp.scrollIntoViewAndGetBox(entry.backendNodeId, {
            sessionId: entry.sessionId,
            frameId: entry.frameId,
            signal,
          });
          if (!box) {
            throw new BrowserTargetChangedError(`Target ${entry.ref} is not visible.`);
          }
          x = box.centerX;
          y = box.centerY;
        } else if (entry.fallbackKey) {
          const pt = (await this.host.webContents.executeJavaScript(
            `(() => {
              const el = globalThis.__vzReadonlyNodes?.get(${JSON.stringify(entry.fallbackKey)});
              if (!el || !el.isConnected) return null;
              el.scrollIntoView({ block: 'center', behavior: 'instant' });
              const r = el.getBoundingClientRect();
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`,
            true,
          )) as { x: number; y: number } | null;
          if (!pt) {
            throw new BrowserTargetChangedError(`Fallback target ${entry.ref} detached.`);
          }
          x = pt.x;
          y = pt.y;
        }
      }

      if (x === undefined || y === undefined) {
        return { success: false, message: "Hover requires elementId or x/y coordinates." };
      }

      await this.animateCursorTo(x, y, "Hover", signal);
      if (this.cdp.isAttached()) {
        await this.cdp.dispatchTrustedMouseMove(x, y, signal);
      } else {
        this.host.webContents.sendInputEvent({ type: "mouseMove", x: Math.round(x), y: Math.round(y) });
      }
      return { success: true, message: `Hovered at (${Math.round(x)}, ${Math.round(y)})` };
    });
  }

  private async probeTypingTarget(
    opts: { backendNodeId?: number; sessionId?: string; signal?: AbortSignal } = {},
  ): Promise<{ isPassword: boolean; isCodeEditor: boolean; inputType?: string }> {
    const fnBody = `function() {
      let el = this && this.nodeType === 1 ? this : document.activeElement;
      while (el && el.shadowRoot && el.shadowRoot.activeElement) {
        el = el.shadowRoot.activeElement;
      }
      if (!el || el.nodeType !== 1) return { isPassword: false, isCodeEditor: false };
      const type = String(el.getAttribute?.('type') || el.type || '').toLowerCase();
      const ac = String(el.getAttribute?.('autocomplete') || '').toLowerCase();
      const isPassword =
        type === 'password' ||
        ac.includes('password') ||
        ac.includes('one-time-code') ||
        ac.includes('cc-');
      const cls = String(el.className || '').toLowerCase();
      const isCodeEditor = Boolean(
        !isPassword && (
          el.closest?.('.cm-editor, .cm-content, .monaco-editor, .ace_editor, [role="code"], [data-language]') ||
          (el.tagName === 'TEXTAREA' && (cls.includes('inputarea') || cls.includes('ace_text-input') || el.hasAttribute?.('data-code'))) ||
          (el.tagName === 'PRE' && el.isContentEditable)
        )
      );
      return { isPassword, isCodeEditor, inputType: type || undefined };
    }`;
    if (opts.backendNodeId && this.cdp.isAttached()) {
      try {
        const resolved = await this.cdp.send<{ object?: { objectId?: string } }>(
          "DOM.resolveNode",
          { backendNodeId: opts.backendNodeId },
          opts.sessionId,
          1_500,
          opts.signal,
        );
        const objectId = resolved?.object?.objectId;
        if (objectId) {
          const out = await this.cdp.send<{
            result?: { value?: { isPassword?: boolean; isCodeEditor?: boolean; inputType?: string } };
          }>(
            "Runtime.callFunctionOn",
            { objectId, returnByValue: true, functionDeclaration: fnBody },
            opts.sessionId,
            1_500,
            opts.signal,
          );
          if (out?.result?.value) {
            return {
              isPassword: Boolean(out.result.value.isPassword),
              isCodeEditor: Boolean(out.result.value.isCodeEditor),
              inputType: out.result.value.inputType,
            };
          }
        }
      } catch {
        // Fall through to activeElement probe
      }
    }
    const wc = this.host.webContents;
    if (wc.isDestroyed() || typeof wc.executeJavaScript !== "function") {
      return { isPassword: false, isCodeEditor: false };
    }
    const out = await withTimeout(
      wc.executeJavaScript(`(${fnBody}).call(document.activeElement)`, true),
      1_500,
      "probeTypingTarget",
    ).catch(() => null);
    if (out && typeof out === "object") {
      const v = out as { isPassword?: boolean; isCodeEditor?: boolean; inputType?: string };
      return {
        isPassword: Boolean(v.isPassword),
        isCodeEditor: Boolean(v.isCodeEditor),
        inputType: v.inputType,
      };
    }
    return { isPassword: false, isCodeEditor: false };
  }

  async typeText(
    text: string,
    opts: {
      elementId?: string;
      x?: number;
      y?: number;
      replace?: boolean;
      humanLike?: boolean;
      autoFastCodeEditor?: boolean;
      delayMs?: number;
      submit?: boolean;
      expectedVersion?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ success: boolean; message: string; isSensitive?: boolean }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      if (opts.elementId) {
        const entry = await this.resolveAndValidateTarget(opts.elementId, {
          expectedVersion: opts.expectedVersion,
          signal: opts.signal,
        });
        if (entry.backendNodeId && this.cdp.isAttached()) {
          const box = await this.cdp
            .scrollIntoViewAndGetBox(entry.backendNodeId, {
              sessionId: entry.sessionId,
              frameId: entry.frameId,
              signal: opts.signal,
            })
            .catch(() => null);
          const probe = entry.isSensitive
            ? { isPassword: true, isCodeEditor: false }
            : await this.probeTypingTarget({
                backendNodeId: entry.backendNodeId,
                sessionId: entry.sessionId,
                signal: opts.signal,
              });
          const isSensitiveTarget = entry.isSensitive || probe.isPassword;
          if (!isSensitiveTarget && probe.inputType && SPECIAL_VALUE_INPUT_TYPES.has(probe.inputType)) {
            const setRes = await this.cdp.setSpecialInputValueBackendNode(
              entry.backendNodeId,
              text,
              entry.sessionId,
              opts.signal,
            );
            if (!setRes.ok) {
              return { success: false, message: setRes.error || `Failed to set ${probe.inputType} input.` };
            }
            if (opts.submit) {
              await this.cdp.dispatchTrustedKeyPress("Enter", { signal: opts.signal });
            }
            return {
              success: true,
              message: `Set ${probe.inputType} value ${JSON.stringify(setRes.value ?? text)} on ${entry.ref}${opts.submit ? " and submitted" : ""}`,
            };
          }
          const fastEditor = Boolean(
            !isSensitiveTarget && probe.isCodeEditor && (opts.humanLike === false || opts.autoFastCodeEditor),
          );
          const useChunkedInsert =
            !isSensitiveTarget && (opts.humanLike === false || fastEditor);
          const effectiveHumanLike = isSensitiveTarget || fastEditor ? false : Boolean(opts.humanLike);
          if (box) {
            await this.animateCursorTo(box.centerX, box.centerY, "Typing", opts.signal);
            this.host.setAgentCursor({
              x: box.centerX,
              y: box.centerY,
              label: "Typing",
              clicking: true,
              visible: true,
            });
            // Real mouse click wakes up custom SPA/React/contenteditable inputs that ignore DOM.focus alone
            if (effectiveHumanLike && !isSensitiveTarget && box.width > 4 && box.height > 4) {
              await this.cdp
                .dispatchTrustedMouseClick(box.centerX, box.centerY, {
                  button: "left",
                  clickCount: 1,
                  holdMs: 8,
                  signal: opts.signal,
                })
                .catch(() => {});
            }
          }
          await this.cdp.focusAndTypeBackendNode(entry.backendNodeId, text, {
            replace: opts.replace,
            humanLike: effectiveHumanLike,
            chunkedInsert: useChunkedInsert,
            delayMs: opts.delayMs,
            sessionId: entry.sessionId,
            signal: opts.signal,
          });
          if (opts.submit) {
            await this.cdp.dispatchTrustedKeyPress("Enter", { signal: opts.signal });
          }
          if (box) {
            this.host.setAgentCursor({
              x: box.centerX,
              y: box.centerY,
              label: "Typing",
              clicking: false,
              visible: true,
            });
          }
          return {
            success: true,
            message: `Typed ${text.length} chars into ${entry.ref}${opts.submit ? " and submitted" : ""}`,
            ...(isSensitiveTarget ? { isSensitive: true } : {}),
          };
        }
        if (entry.fallbackKey) {
          const located = (await this.host.webContents.executeJavaScript(
            `(() => {
              const el = globalThis.__vzReadonlyNodes?.get(${JSON.stringify(entry.fallbackKey)});
              if (!el || !el.isConnected) return { ok: false };
              el.scrollIntoView({ block: 'center', behavior: 'instant' });
              el.focus();
              const r = el.getBoundingClientRect();
              if (${Boolean(opts.replace)}) {
                if ('value' in el) el.value = '';
                else if (el.isContentEditable) el.textContent = '';
              }
              return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`,
            true,
          )) as { ok: boolean; x?: number; y?: number };
          if (!located?.ok) {
            throw new BrowserTargetChangedError(`Input ${entry.ref} is detached.`);
          }
          if (typeof located.x === "number" && typeof located.y === "number") {
            await this.animateCursorTo(located.x, located.y, "Typing", opts.signal);
            if (this.cdp.isAttached() && !entry.isSensitive) {
              await this.cdp.dispatchTrustedMouseClick(located.x, located.y, { holdMs: 8, signal: opts.signal }).catch(() => {});
            }
          }
          let fallbackSensitive = Boolean(entry.isSensitive);
          if (this.cdp.isAttached() && text.length > 0) {
            const probe = entry.isSensitive
              ? { isPassword: true, isCodeEditor: false }
              : await this.probeTypingTarget({ signal: opts.signal });
            const isSensitiveTarget = entry.isSensitive || probe.isPassword;
            fallbackSensitive = isSensitiveTarget;
            const fastEditor = Boolean(
              !isSensitiveTarget && probe.isCodeEditor && (opts.humanLike === false || opts.autoFastCodeEditor),
            );
            const useChunkedInsert =
              !isSensitiveTarget && (opts.humanLike === false || fastEditor);
            const effectiveHumanLike = isSensitiveTarget || fastEditor ? false : Boolean(opts.humanLike);
            await this.cdp.typeHumanText(text, {
              humanLike: effectiveHumanLike,
              chunkedInsert: useChunkedInsert,
              delayMs: opts.delayMs,
              signal: opts.signal,
            });
          } else if (text.length > 0) {
            await this.host.webContents.insertText(text);
          }
          if (opts.submit) {
            if (this.cdp.isAttached()) {
              await this.cdp.dispatchTrustedKeyPress("Enter", { signal: opts.signal });
            } else {
              this.host.webContents.sendInputEvent({ type: "keyDown", keyCode: "Return" });
              this.host.webContents.sendInputEvent({ type: "keyUp", keyCode: "Return" });
            }
          }
          return {
            success: true,
            message: `Typed ${text.length} chars into ${entry.ref}${opts.submit ? " and submitted" : ""}`,
            ...(fallbackSensitive ? { isSensitive: true } : {}),
          };
        }
      }

      if (typeof opts.x === "number" && typeof opts.y === "number" && Number.isFinite(opts.x) && Number.isFinite(opts.y)) {
        await this.animateCursorTo(opts.x, opts.y, "Typing", opts.signal);
        if (this.cdp.isAttached()) {
          await this.cdp.dispatchTrustedMouseClick(opts.x, opts.y, { holdMs: 8, signal: opts.signal });
        } else {
          await this.clickAtAbsoluteInternal(opts.x, opts.y, { signal: opts.signal });
        }
      }

      if (this.cdp.isAttached()) {
        if (opts.replace) {
          const mod = process.platform === "darwin" ? 4 : 2;
          await this.cdp.dispatchTrustedKeyPress("a", {
            code: "KeyA",
            windowsVirtualKeyCode: 65,
            modifiers: mod,
            signal: opts.signal,
          });
          await this.cdp.dispatchTrustedKeyPress("Backspace", {
            code: "Backspace",
            windowsVirtualKeyCode: 8,
            signal: opts.signal,
          });
        }
        if (text.length > 0) {
          const probe = await this.probeTypingTarget({ signal: opts.signal });
          const fastEditor = Boolean(
            !probe.isPassword && probe.isCodeEditor && (opts.humanLike === false || opts.autoFastCodeEditor),
          );
          const useChunkedInsert =
            !probe.isPassword && (opts.humanLike === false || fastEditor);
          const effectiveHumanLike = probe.isPassword || fastEditor ? false : Boolean(opts.humanLike);
          await this.cdp.typeHumanText(text, {
            humanLike: effectiveHumanLike,
            chunkedInsert: useChunkedInsert,
            delayMs: opts.delayMs,
            signal: opts.signal,
          });
        }
        if (opts.submit) {
          await this.cdp.dispatchTrustedKeyPress("Enter", { signal: opts.signal });
        }
        return { success: true, message: `Typed ${text.length} chars${opts.submit ? " and submitted" : ""}` };
      }

      const wc = this.host.webContents;
      if (opts.replace) {
        const mod = process.platform === "darwin" ? "meta" : "control";
        wc.sendInputEvent({ type: "keyDown", keyCode: "A", modifiers: [mod] });
        wc.sendInputEvent({ type: "keyUp", keyCode: "A", modifiers: [mod] });
        wc.sendInputEvent({ type: "keyDown", keyCode: "Backspace" });
        wc.sendInputEvent({ type: "keyUp", keyCode: "Backspace" });
      }
      if (text.length > 0) {
        await wc.insertText(text);
      }
      if (opts.submit) {
        wc.sendInputEvent({ type: "keyDown", keyCode: "Return" });
        wc.sendInputEvent({ type: "keyUp", keyCode: "Return" });
      }
      return { success: true, message: `Typed ${text.length} chars${opts.submit ? " and submitted" : ""}` };
    });
  }

  async selectOption(
    elementId: string,
    option: string | number,
    signal?: AbortSignal,
    expectedVersion?: number,
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(signal);
      const entry = await this.resolveAndValidateTarget(elementId, {
        expectedVersion,
        signal,
      });

      if (entry.backendNodeId && this.cdp.isAttached()) {
        const box = await this.cdp
          .scrollIntoViewAndGetBox(entry.backendNodeId, {
            sessionId: entry.sessionId,
            frameId: entry.frameId,
            signal,
          })
          .catch(() => null);
        if (box) {
          await this.animateCursorTo(box.centerX, box.centerY, "Select", signal);
          this.host.setAgentCursor({
            x: box.centerX,
            y: box.centerY,
            label: "Select",
            clicking: true,
            visible: true,
          });
        }
        const res = await this.cdp.selectOptionBackendNode(
          entry.backendNodeId,
          option,
          entry.sessionId,
          signal,
        );
        if (box) {
          this.host.setAgentCursor({
            x: box.centerX,
            y: box.centerY,
            label: "Select",
            clicking: false,
            visible: true,
          });
        }
        return res.ok
          ? { success: true, message: `Selected ${JSON.stringify(redactBrowserText(String(res.selected ?? ""), this.secrets))} on ${entry.ref}` }
          : { success: false, message: redactBrowserText(res.error || "Select failed", this.secrets) };
      }

      if (entry.fallbackKey) {
        const res = (await this.host.webContents.executeJavaScript(
          `(() => {
            const el = globalThis.__vzReadonlyNodes?.get(${JSON.stringify(entry.fallbackKey)});
            if (!el || !el.isConnected || el.tagName.toLowerCase() !== 'select') return { ok: false, error: 'Not a select element' };
            const r = el.getBoundingClientRect();
            const opts = Array.from(el.options);
            const enabledLabels = () => opts.filter((o) => !o.disabled).map((o) => (o.text || o.value || '').trim()).filter(Boolean);
            const wanted = ${JSON.stringify(option)};
            let idx = typeof wanted === 'number' ? wanted : opts.findIndex(o => !o.disabled && (o.value === wanted || o.text.trim() === wanted));
            if (idx < 0 && typeof wanted !== 'number') {
              const lower = String(wanted).toLocaleLowerCase();
              idx = opts.findIndex(o => !o.disabled && (o.value.toLocaleLowerCase() === lower || o.text.trim().toLocaleLowerCase() === lower));
              if (idx < 0) {
                const disabledHit = opts.find(o => o.disabled && (o.value === wanted || o.text.trim() === wanted || o.value.toLocaleLowerCase() === lower || o.text.trim().toLocaleLowerCase() === lower));
                if (disabledHit) return { ok: false, error: 'Option "' + (disabledHit.text || disabledHit.value).trim() + '" is disabled. Available options: ' + enabledLabels().join(', ') };
              }
            }
            if (idx < 0 || idx >= opts.length) return { ok: false, error: 'Option not found. Available options: ' + enabledLabels().join(', ') };
            if (opts[idx].disabled) return { ok: false, error: 'Option "' + (opts[idx].text || opts[idx].value).trim() + '" is disabled. Available options: ' + enabledLabels().join(', ') };
            el.selectedIndex = idx;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true, selected: opts[idx].text, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`,
          true,
        )) as { ok: boolean; error?: string; selected?: string; x?: number; y?: number };
        if (res.ok && typeof res.x === "number" && typeof res.y === "number") {
          await this.animateCursorTo(res.x, res.y, "Select", signal);
        }
        return res.ok
          ? { success: true, message: `Selected "${redactBrowserText(String(res.selected ?? ""), this.secrets)}" on ${entry.ref}` }
          : { success: false, message: redactBrowserText(res.error || "Select failed", this.secrets) };
      }

      throw new BrowserTargetChangedError(`Select target ${elementId} is unavailable.`);
    });
  }

  async scrollSmooth(
    deltaY: number,
    opts: {
      deltaX?: number;
      toEdge?: "top" | "bottom" | "left" | "right";
      text?: string;
      elementId?: string;
      selector?: string;
      x?: number;
      y?: number;
      expectedVersion?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);

      if (opts.text) {
        const found = await this.locateLiveTarget({ text: opts.text }, opts.signal);
        if (found) {
          await this.animateCursorTo(found.x, found.y, "Scroll to text", opts.signal);
          return {
            success: true,
            message: `Scrolled "${found.label || opts.text}" into view at (${found.x}, ${found.y})`,
          };
        }
      }

      const dx = Math.round(opts.deltaX ?? 0);
      const dy = Math.round(deltaY);
      let targetX = opts.x;
      let targetY = opts.y;
      let containerFallbackKey: string | undefined;

      const scrollLabel = opts.toEdge
        ? `Scroll ${opts.toEdge}`
        : Math.abs(dx) > Math.abs(dy)
          ? dx >= 0
            ? "Scroll right"
            : "Scroll left"
          : dy >= 0
            ? "Scroll down"
            : "Scroll up";

      const edgeJumpExpr = (elExpr: string, edge?: "top" | "bottom" | "left" | "right") => {
        if (edge === "top") return `${elExpr}.scrollTo({ top: 0, behavior: 'smooth' })`;
        if (edge === "bottom") return `${elExpr}.scrollTo({ top: ${elExpr}.scrollHeight, behavior: 'smooth' })`;
        if (edge === "left") return `${elExpr}.scrollTo({ left: 0, behavior: 'smooth' })`;
        if (edge === "right") return `${elExpr}.scrollTo({ left: ${elExpr}.scrollWidth, behavior: 'smooth' })`;
        return "";
      };

      if (opts.selector && !opts.elementId) {
        const res = (await this.host.webContents.executeJavaScript(
          `(() => {
            const el = document.querySelector(${JSON.stringify(opts.selector)});
            if (!el) return null;
            const r = el.getBoundingClientRect();
            ${
              opts.toEdge
                ? edgeJumpExpr("el", opts.toEdge)
                : `el.scrollBy({ left: ${dx}, top: ${dy}, behavior: 'smooth' });`
            }
            return {
              x: Math.round(r.left + r.width / 2),
              y: Math.round(r.top + r.height / 2),
              sx: Math.round(el.scrollLeft),
              sy: Math.round(el.scrollTop),
              mx: Math.max(0, Math.round(el.scrollWidth - el.clientWidth)),
              my: Math.max(0, Math.round(el.scrollHeight - el.clientHeight))
            };
          })()`,
          true,
        )) as { x: number; y: number; sx: number; sy: number; mx: number; my: number } | null;
        if (res) {
          await this.animateCursorTo(res.x, res.y, scrollLabel, opts.signal);
          return {
            success: true,
            message: `Scrolled ${opts.selector}${opts.toEdge ? ` to ${opts.toEdge}` : ` by (${dx}, ${dy})px`} [x=${res.sx}/${res.mx}, y=${res.sy}/${res.my}]`,
          };
        }
      }

      if (opts.elementId) {
        const entry = await this.resolveAndValidateTarget(opts.elementId, {
          expectedVersion: opts.expectedVersion,
          signal: opts.signal,
        });
        containerFallbackKey = entry.fallbackKey;
        if (entry.fallbackKey) {
          const info = (await this.host.webContents.executeJavaScript(
            `(() => {
              const el = globalThis.__vzReadonlyNodes?.get(${JSON.stringify(entry.fallbackKey)});
              if (!el || !el.isConnected) return null;
              const r = el.getBoundingClientRect();
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`,
            true,
          )) as { x: number; y: number } | null;
          if (info) {
            targetX = info.x;
            targetY = info.y;
          }
        } else if (entry.backendNodeId && this.cdp.isAttached()) {
          const box = await this.cdp.scrollIntoViewAndGetBox(entry.backendNodeId, {
            sessionId: entry.sessionId,
            frameId: entry.frameId,
            signal: opts.signal,
          });
          if (box) {
            targetX = box.centerX;
            targetY = box.centerY;
          }
        }
      }

      // Auto-detect largest visible scrollable container when viewport/document itself cannot scroll (common in SPAs)
      const bounds = this.host.getViewportBounds();
      const canExecJs = typeof this.host.webContents.executeJavaScript === "function";
      const probe = canExecJs
        ? ((await this.host.webContents
            .executeJavaScript(
              `(() => {
            const docEl = document.scrollingElement || document.documentElement || document.body;
            const docCanY = docEl ? (docEl.scrollHeight - docEl.clientHeight > 6) : false;
            const docCanX = docEl ? (docEl.scrollWidth - docEl.clientWidth > 6) : false;
            const needX = ${Math.abs(dx) > 0 || opts.toEdge === "left" || opts.toEdge === "right"};
            const needY = ${Math.abs(dy) > 0 || opts.toEdge === "top" || opts.toEdge === "bottom"};
            const docHeadroom = (needY && docCanY) || (needX && docCanX);

            let best = null;
            if (!docHeadroom) {
              const all = document.querySelectorAll('div, main, section, aside, nav, ul, ol, article');
              let bestScore = 0;
              for (const el of all) {
                const st = getComputedStyle(el);
                const oy = st.overflowY;
                const ox = st.overflowX;
                const canY = el.scrollHeight > el.clientHeight + 12 && (oy === 'auto' || oy === 'scroll' || oy === 'overlay');
                const canX = el.scrollWidth > el.clientWidth + 12 && (ox === 'auto' || ox === 'scroll' || ox === 'overlay');
                if ((needY && !canY) || (!needY && needX && !canX)) continue;
                const r = el.getBoundingClientRect();
                if (r.width < 120 || r.height < 120 || r.right <= 0 || r.bottom <= 0 || r.left >= window.innerWidth || r.top >= window.innerHeight) continue;
                const area = Math.min(r.width, window.innerWidth) * Math.min(r.height, window.innerHeight);
                if (area > bestScore) {
                  bestScore = area;
                  best = {
                    cx: Math.round(Math.max(4, Math.min(window.innerWidth - 4, r.left + r.width / 2))),
                    cy: Math.round(Math.max(4, Math.min(window.innerHeight - 4, r.top + r.height / 2))),
                    sx: Math.round(el.scrollLeft),
                    sy: Math.round(el.scrollTop),
                    mx: Math.max(0, Math.round(el.scrollWidth - el.clientWidth)),
                    my: Math.max(0, Math.round(el.scrollHeight - el.clientHeight)),
                  };
                }
              }
            }
            const sx = Math.round(docEl ? docEl.scrollLeft : window.scrollX || 0);
            const sy = Math.round(docEl ? docEl.scrollTop : window.scrollY || 0);
            const mx = Math.max(0, Math.round((docEl ? docEl.scrollWidth : 0) - window.innerWidth));
            const my = Math.max(0, Math.round((docEl ? docEl.scrollHeight : 0) - window.innerHeight));
            return {
              docHeadroom,
              doc: { sx, sy, mx, my },
              autoContainer: best,
            };
          })()`,
              true,
            )
            .catch(() => null)) as {
            docHeadroom: boolean;
            doc: { sx: number; sy: number; mx: number; my: number };
            autoContainer: { cx: number; cy: number; sx: number; sy: number; mx: number; my: number } | null;
          } | null)
        : null;

      if (opts.toEdge && !opts.elementId) {
        const cx = targetX ?? probe?.autoContainer?.cx ?? Math.round((bounds.width || 1280) * 0.5);
        const cy = targetY ?? probe?.autoContainer?.cy ?? Math.round((bounds.height || 800) * 0.5);
        await this.animateCursorTo(cx, cy, scrollLabel, opts.signal);
        const edgeRes = (await this.host.webContents.executeJavaScript(
          `(() => {
            const pick = () => {
              const docEl = document.scrollingElement || document.documentElement || document.body;
              const docCanY = docEl && (docEl.scrollHeight - docEl.clientHeight > 6);
              if (docCanY) return docEl;
              let el = document.elementFromPoint(${Math.round(cx)}, ${Math.round(cy)});
              while (el && el !== document.body && el !== document.documentElement) {
                const st = getComputedStyle(el);
                if (el.scrollHeight > el.clientHeight + 12 && (st.overflowY === 'auto' || st.overflowY === 'scroll' || st.overflowY === 'overlay')) return el;
                el = el.parentElement;
              }
              return docEl;
            };
            const target = pick();
            if (!target) return null;
            ${edgeJumpExpr("target", opts.toEdge)}
            return { sx: Math.round(target.scrollLeft), sy: Math.round(target.scrollTop), mx: Math.max(0, Math.round(target.scrollWidth - target.clientWidth)), my: Math.max(0, Math.round(target.scrollHeight - target.clientHeight)) };
          })()`,
          true,
        )) as { sx: number; sy: number; mx: number; my: number } | null;
        return {
          success: true,
          message: `Scrolled to ${opts.toEdge}${edgeRes ? ` [x=${edgeRes.sx}/${edgeRes.mx}, y=${edgeRes.sy}/${edgeRes.my}]` : ""}`,
        };
      }

      const sx = targetX ?? probe?.autoContainer?.cx ?? Math.round((bounds.width || 1280) * 0.5);
      const sy = targetY ?? probe?.autoContainer?.cy ?? Math.round((bounds.height || 800) * 0.5);
      await this.animateCursorTo(sx, sy, scrollLabel, opts.signal);

      const beforeMetric = await this.readScrollPointMetrics(sx, sy, containerFallbackKey);

      if (this.cdp.isAttached()) {
        await this.cdp.dispatchTrustedWheelTicks(sx, sy, dx, dy, { signal: opts.signal });
      } else {
        const wc = this.host.webContents;
        const maxMag = Math.max(Math.abs(dx), Math.abs(dy));
        const steps = Math.min(12, Math.max(3, Math.ceil(maxMag / 120)));
        let remX = dx;
        let remY = dy;
        for (let i = 0; i < steps && (remX !== 0 || remY !== 0); i++) {
          this.assertActive(opts.signal);
          const chunkX = i === steps - 1 ? remX : Math.round(remX / (steps - i));
          const chunkY = i === steps - 1 ? remY : Math.round(remY / (steps - i));
          remX -= chunkX;
          remY -= chunkY;
          wc.sendInputEvent({
            type: "mouseWheel",
            x: sx,
            y: sy,
            deltaX: -chunkX,
            deltaY: -chunkY,
            hasPreciseScrollingDeltas: true,
            canScroll: true,
          });
          await sleepAbortable(16, opts.signal);
        }
      }

      await sleepAbortable(24, opts.signal);
      let afterMetric = await this.readScrollPointMetrics(sx, sy, containerFallbackKey);

      // If wheel event didn't move container (e.g. inner CSS scroller or wheel trap), run clean DOM scrollBy fallback once
      if (
        beforeMetric &&
        afterMetric &&
        afterMetric.sx === beforeMetric.sx &&
        afterMetric.sy === beforeMetric.sy &&
        (afterMetric.mx > 0 || afterMetric.my > 0)
      ) {
        await this.host.webContents
          .executeJavaScript(
            `(() => {
              const fb = ${containerFallbackKey ? `globalThis.__vzReadonlyNodes?.get(${JSON.stringify(containerFallbackKey)})` : "null"};
              let el = fb;
              if (!el) {
                el = document.elementFromPoint(${Math.round(sx)}, ${Math.round(sy)});
                while (el && el !== document.body && el !== document.documentElement) {
                  if ((${dx} !== 0 && el.scrollWidth > el.clientWidth + 6) || (${dy} !== 0 && el.scrollHeight > el.clientHeight + 6)) break;
                  el = el.parentElement;
                }
              }
              const target = el || document.scrollingElement || document.documentElement;
              target?.scrollBy?.({ left: ${dx}, top: ${dy}, behavior: 'smooth' });
            })()`,
            true,
          )
          .catch(() => {});
        await sleepAbortable(60, opts.signal);
        afterMetric = await this.readScrollPointMetrics(sx, sy, containerFallbackKey);
      }

      const posInfo = afterMetric
        ? ` [x=${afterMetric.sx}/${afterMetric.mx}, y=${afterMetric.sy}/${afterMetric.my}${afterMetric.sy >= afterMetric.my - 2 && dy > 0 ? " at-bottom" : afterMetric.sy <= 2 && dy < 0 ? " at-top" : ""}]`
        : "";
      return {
        success: true,
        message: `Scrolled at (${sx}, ${sy}) by (${dx}, ${dy})px${posInfo}`,
      };
    });
  }

  private async readScrollPointMetrics(
    x: number,
    y: number,
    fallbackKey?: string,
  ): Promise<{ sx: number; sy: number; mx: number; my: number } | null> {
    if (typeof this.host.webContents.executeJavaScript !== "function") {
      return null;
    }
    return (await this.host.webContents
      .executeJavaScript(
        `(() => {
          const fb = ${fallbackKey ? `globalThis.__vzReadonlyNodes?.get(${JSON.stringify(fallbackKey)})` : "null"};
          let el = fb;
          if (!el) {
            el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
            while (el && el !== document.body && el !== document.documentElement) {
              const st = getComputedStyle(el);
              if ((el.scrollHeight > el.clientHeight + 6 && (st.overflowY === 'auto' || st.overflowY === 'scroll' || st.overflowY === 'overlay')) ||
                  (el.scrollWidth > el.clientWidth + 6 && (st.overflowX === 'auto' || st.overflowX === 'scroll' || st.overflowX === 'overlay'))) {
                break;
              }
              el = el.parentElement;
            }
          }
          const t = el && el !== document.body ? el : (document.scrollingElement || document.documentElement);
          if (!t) return null;
          return {
            sx: Math.round(t.scrollLeft || 0),
            sy: Math.round(t.scrollTop || 0),
            mx: Math.max(0, Math.round((t.scrollWidth || 0) - (t.clientWidth || 0))),
            my: Math.max(0, Math.round((t.scrollHeight || 0) - (t.clientHeight || 0))),
          };
        })()`,
        true,
      )
      .catch(() => null)) as { sx: number; sy: number; mx: number; my: number } | null;
  }

  async performMouseAction(
    opts: {
      action:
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
      x: number;
      y: number;
      toX?: number;
      toY?: number;
      button?: "left" | "right" | "middle";
      modifiers?: number;
      deltaX?: number;
      deltaY?: number;
      steps?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      const x = Math.round(opts.x);
      const y = Math.round(opts.y);
      const mods = opts.modifiers ?? 0;

      if (opts.action === "move") {
        await this.animateCursorTo(x, y, "Move", opts.signal, {
          dispatchMouseMoves: true,
          steps: opts.steps ?? 6,
        });
        return { success: true, message: `Moved pointer to (${x}, ${y})` };
      }

      if (opts.action === "down" || opts.action === "up") {
        const button = opts.button ?? "left";
        const isDown = opts.action === "down";
        await this.animateCursorTo(x, y, isDown ? "Hold" : "Release", opts.signal, {
          dispatchMouseMoves: true,
        });
        this.host.setAgentCursor({ x, y, label: isDown ? "Hold" : "Release", clicking: isDown, visible: true });
        if (this.cdp.isAttached()) {
          await this.cdp.dispatchTrustedMouseButton(opts.action, x, y, {
            button,
            modifiers: mods,
            signal: opts.signal,
          });
        } else {
          this.host.webContents.sendInputEvent({
            type: isDown ? "mouseDown" : "mouseUp",
            x,
            y,
            button,
            clickCount: 1,
          });
        }
        return { success: true, message: `Mouse ${opts.action} (${button}) at (${x}, ${y})` };
      }

      if (opts.action === "drag") {
        const toX = Math.round(opts.toX ?? x);
        const toY = Math.round(opts.toY ?? y);
        return await this.dragElement({ x, y }, { x: toX, y: toY }, { signal: opts.signal });
      }

      if (opts.action === "wheel") {
        const dx = Math.round(opts.deltaX ?? 0);
        const dy = Math.round(opts.deltaY ?? 0);
        await this.animateCursorTo(x, y, "Wheel", opts.signal, { dispatchMouseMoves: true });
        if (this.cdp.isAttached()) {
          await this.cdp.dispatchTrustedWheelTicks(x, y, dx, dy, {
            modifiers: mods,
            signal: opts.signal,
          });
        } else {
          this.host.webContents.sendInputEvent({
            type: "mouseWheel",
            x,
            y,
            deltaX: -dx,
            deltaY: -dy,
            hasPreciseScrollingDeltas: true,
            canScroll: true,
          });
        }
        return { success: true, message: `Mouse wheel (${dx}, ${dy}) at (${x}, ${y})` };
      }

      const button =
        opts.action === "right_click"
          ? "right"
          : opts.action === "middle_click"
            ? "middle"
            : opts.button ?? "left";
      const clickCount =
        opts.action === "triple_click" ? 3 : opts.action === "dblclick" ? 2 : 1;
      await this.animateCursorTo(x, y, opts.action, opts.signal, { dispatchMouseMoves: true });
      this.host.setAgentCursor({ x, y, label: opts.action, clicking: true, visible: true });
      try {
        if (this.cdp.isAttached()) {
          await this.cdp.dispatchTrustedMouseClick(x, y, {
            button,
            clickCount,
            modifiers: mods,
            signal: opts.signal,
          });
        } else {
          await this.clickAtAbsoluteInternal(x, y, {
            button,
            clickCount,
            modifiers: mods,
            signal: opts.signal,
          });
        }
      } finally {
        this.host.setAgentCursor({ x, y, label: opts.action, clicking: false, visible: true });
      }
      return { success: true, message: `Mouse ${opts.action} at (${x}, ${y})` };
    });
  }

  async pressKey(
    key: string,
    opts: {
      modifiers?: number | string[];
      elementId?: string;
      expectedVersion?: number;
      action?: "press" | "down" | "up";
      repeat?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      let cursorPoint: { x: number; y: number } | null = null;
      if (opts.elementId) {
        const entry = await this.resolveAndValidateTarget(opts.elementId, {
          expectedVersion: opts.expectedVersion,
          signal: opts.signal,
        });
        if (entry.backendNodeId && this.cdp.isAttached()) {
          await this.cdp.send("DOM.focus", { backendNodeId: entry.backendNodeId }, entry.sessionId, 3_000, opts.signal);
          const box = await this.cdp
            .getBoxForBackendNode(entry.backendNodeId, {
              sessionId: entry.sessionId,
              frameId: entry.frameId,
              timeoutMs: 800,
              signal: opts.signal,
            })
            .catch(() => null);
          if (box) cursorPoint = { x: box.centerX, y: box.centerY };
        } else if (entry.fallbackKey) {
          const pt = (await this.host.webContents
            .executeJavaScript(
              `(() => {
                const el = globalThis.__vzReadonlyNodes?.get(${JSON.stringify(entry.fallbackKey)});
                if (!el) return null;
                el.focus?.();
                const r = el.getBoundingClientRect?.();
                return r && r.width > 0 && r.height > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
              })()`,
              true,
            )
            .catch(() => null)) as { x: number; y: number } | null;
          if (pt) cursorPoint = pt;
        }
      } else if (!this.host.webContents.isDestroyed()) {
        const activePt = (await withTimeout(
          this.host.webContents.executeJavaScript(
            `(() => {
              const el = document.activeElement;
              if (!el || el === document.body || el === document.documentElement) return null;
              const r = el.getBoundingClientRect?.();
              return r && r.width > 0 && r.height > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
            })()`,
            true,
          ),
          500,
          "pressKeyCursor",
        ).catch(() => null)) as { x: number; y: number } | null;
        if (activePt) cursorPoint = activePt;
      }
      if (!cursorPoint) {
        cursorPoint = this.lastCursorPos ?? null;
      }
      const keyLabel = `Key: ${key}`;
      if (cursorPoint) {
        await this.animateCursorTo(cursorPoint.x, cursorPoint.y, keyLabel, opts.signal);
        this.host.setAgentCursor({
          x: Math.round(cursorPoint.x),
          y: Math.round(cursorPoint.y),
          label: keyLabel,
          clicking: true,
          visible: true,
        });
      }

      const parsed = parseKeyComboString(key);
      const resolvedKey = parsed.key;
      const resolvedMods = parsed.modifiers | parseModifierFlags(opts.modifiers);
      const repeat = Math.max(1, Math.min(20, Math.floor(opts.repeat ?? 1)));
      const action = opts.action ?? "press";

      let dialogNote = "";
      try {
        for (let i = 0; i < repeat; i += 1) {
          this.assertActive(opts.signal);
          if (this.cdp.isAttached()) {
            const outcome = await this.cdp.dispatchTrustedKeyPress(resolvedKey, {
              modifiers: resolvedMods,
              action,
              signal: opts.signal,
            });
            if (outcome?.dialogOpened) {
              dialogNote = ` [Dialog opened: ${outcome.dialogOpened.type} ${JSON.stringify(outcome.dialogOpened.message)} — call tab_accept_dialog/browser_accept_dialog or tab_dismiss_dialog/browser_dismiss_dialog first.]`;
              break;
            }
          } else {
            const spec = resolveCdpKeySpec(resolvedKey);
            const modList: Array<"alt" | "control" | "meta" | "shift"> = [];
            if (resolvedMods & 1) modList.push("alt");
            if (resolvedMods & 2) modList.push("control");
            if (resolvedMods & 4) modList.push("meta");
            if (resolvedMods & 8) modList.push("shift");
            if (action === "press" || action === "down") {
              this.host.webContents.sendInputEvent({ type: "keyDown", keyCode: spec.key, modifiers: modList });
            }
            if (action === "press" || action === "up") {
              this.host.webContents.sendInputEvent({ type: "keyUp", keyCode: spec.key, modifiers: modList });
            }
          }
          if (i < repeat - 1) {
            await sleepAbortable(22, opts.signal);
          }
        }
      } finally {
        if (cursorPoint) {
          this.host.setAgentCursor({
            x: Math.round(cursorPoint.x),
            y: Math.round(cursorPoint.y),
            label: keyLabel,
            clicking: false,
            visible: true,
          });
        }
      }
      return {
        success: true,
        message: `${action === "down" ? "Held" : action === "up" ? "Released" : "Pressed"} key ${key}${repeat > 1 ? ` x${repeat}` : ""}${dialogNote}`,
      };
    });
  }

  async editText(
    action: "select_all" | "select_range" | "copy" | "cut" | "paste" | "delete" | "clear" | "replace_selection",
    opts: {
      elementId?: string;
      text?: string;
      startOffset?: number;
      endOffset?: number;
      expectedVersion?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ success: boolean; message: string; text?: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      let isSensitive = false;
      if (opts.elementId) {
        const entry = await this.resolveAndValidateTarget(opts.elementId, {
          expectedVersion: opts.expectedVersion,
          signal: opts.signal,
        });
        isSensitive = Boolean(entry.isSensitive);
        if (entry.backendNodeId && this.cdp.isAttached()) {
          const box = await this.cdp
            .scrollIntoViewAndGetBox(entry.backendNodeId, {
              sessionId: entry.sessionId,
              frameId: entry.frameId,
              signal: opts.signal,
            })
            .catch(() => null);
          if (box) {
            await this.animateCursorTo(box.centerX, box.centerY, `Edit: ${action}`, opts.signal);
          }
          await this.cdp.send("DOM.focus", { backendNodeId: entry.backendNodeId }, entry.sessionId, 3_000, opts.signal);
        } else if (entry.fallbackKey) {
          await this.host.webContents.executeJavaScript(
            `(() => { const el = globalThis.__vzReadonlyNodes?.get(${JSON.stringify(entry.fallbackKey)}); el?.scrollIntoView?.({ block: 'center' }); el?.focus?.(); })()`,
            true,
          );
        }
      }

      const wc = this.host.webContents;
      const isElementSensitiveScript = `(() => {
        const ae = document.activeElement;
        if (!ae) return false;
        const type = String(ae.type || '').toLowerCase();
        if (type === 'password') return true;
        const ac = String(ae.getAttribute?.('autocomplete') || '').toLowerCase();
        if (/(?:password|one-time-code|cc-)/.test(ac)) return true;
        const meta = [
          ae.getAttribute?.('name') || '',
          ae.getAttribute?.('id') || '',
          ae.getAttribute?.('aria-label') || '',
          ae.getAttribute?.('placeholder') || '',
        ].join(' ').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
        return /(?:^|[^a-z0-9])(?:pwd|pw|pass|password|passwd|passcode|secret|token|api_?key|auth_?code|one_?time_?code|otp|totp|mfa|2fa|cvv|cvc|cvn|ssn|iban|card_?number|pin|verification_?code)(?:$|[^a-z0-9])/.test(meta);
      })()`;

      if (action === "copy" || action === "cut" || action === "select_range") {
        if (!isSensitive) {
          const domSensitive = await wc.executeJavaScript(isElementSensitiveScript, true).catch(() => false);
          if (domSensitive) isSensitive = true;
        }
        if (!isSensitive) {
          const probe = await this.probeTypingTarget({ signal: opts.signal }).catch(() => ({ isPassword: false, isCodeEditor: false }));
          if (probe.isPassword) isSensitive = true;
        }
        if (isSensitive && (action === "copy" || action === "cut")) {
          return { success: false, message: "Cannot copy or cut from a password/sensitive input." };
        }
      }

      const mod = process.platform === "darwin" ? 4 : 2;

      if (action === "select_all") {
        if (this.cdp.isAttached()) {
          await this.cdp.dispatchTrustedKeyPress("a", {
            code: "KeyA",
            windowsVirtualKeyCode: 65,
            modifiers: mod,
            signal: opts.signal,
          });
        } else {
          await wc.executeJavaScript(`(() => {
            const ae = document.activeElement;
            if (ae && typeof ae.select === 'function') ae.select();
            else document.execCommand?.('selectAll');
          })()`, true);
        }
        return { success: true, message: "Selected all text." };
      }

      if (action === "select_range") {
        const start = Math.max(0, Math.floor(opts.startOffset ?? 0));
        const end = Math.max(start, Math.floor(opts.endOffset ?? start));
        const selected = (await wc.executeJavaScript(
          `(() => {
            const ae = document.activeElement;
            if (ae && typeof ae.setSelectionRange === 'function') {
              ae.setSelectionRange(${start}, ${end});
              return String(ae.value ?? '').slice(${start}, ${end});
            }
            return '';
          })()`,
          true,
        )) as string;
        return {
          success: true,
          message: `Selected range [${start}, ${end}] (${selected.length} chars).`,
          text: isSensitive ? "[REDACTED]" : redactBrowserText(selected, this.secrets),
        };
      }

      if (action === "copy") {
        const copied = (await wc.executeJavaScript(
          `(() => {
            const ae = document.activeElement;
            if (ae && (ae.type || '').toLowerCase() === 'password') return null;
            if (ae && typeof ae.selectionStart === 'number' && typeof ae.selectionEnd === 'number' && typeof ae.value === 'string') {
              return ae.value.slice(ae.selectionStart, ae.selectionEnd);
            }
            return String(window.getSelection?.()?.toString?.() ?? '');
          })()`,
          true,
        )) as string | null;
        if (copied === null) {
          return { success: false, message: "Cannot copy from a password field." };
        }
        const safeCopied = redactBrowserText(copied, this.secrets);
        try {
          const { clipboard } = await import("electron");
          clipboard.writeText(safeCopied);
        } catch {
          // Ignore clipboard unavailable in headless unit tests
        }
        return {
          success: true,
          message: `Copied ${safeCopied.length} chars.`,
          text: safeCopied,
        };
      }

      if (action === "cut") {
        const cutRes = (await wc.executeJavaScript(
          `(() => {
            const ae = document.activeElement;
            if (ae && (ae.type || '').toLowerCase() === 'password') return { blocked: true };
            if (ae && typeof ae.selectionStart === 'number' && typeof ae.selectionEnd === 'number' && typeof ae.value === 'string') {
              const s = ae.selectionStart;
              const e = ae.selectionEnd;
              const text = ae.value.slice(s, e);
              ae.setRangeText('', s, e, 'start');
              ae.dispatchEvent(new Event('input', { bubbles: true }));
              ae.dispatchEvent(new Event('change', { bubbles: true }));
              return { text };
            }
            const sel = window.getSelection?.();
            const text = sel ? sel.toString() : '';
            if (sel && sel.rangeCount > 0) sel.deleteFromDocument();
            return { text };
          })()`,
          true,
        )) as { blocked?: boolean; text?: string };
        if (cutRes.blocked) {
          return { success: false, message: "Cannot cut from a password field." };
        }
        const safeCut = redactBrowserText(cutRes.text ?? "", this.secrets);
        try {
          const { clipboard } = await import("electron");
          clipboard.writeText(safeCut);
        } catch {
          // Ignore clipboard unavailable
        }
        return {
          success: true,
          message: `Cut ${safeCut.length} chars.`,
          text: safeCut,
        };
      }

      if (action === "delete" || action === "clear") {
        if (action === "clear" && this.cdp.isAttached()) {
          await this.cdp.dispatchTrustedKeyPress("a", {
            code: "KeyA",
            windowsVirtualKeyCode: 65,
            modifiers: mod,
            signal: opts.signal,
          });
        }
        if (this.cdp.isAttached()) {
          await this.cdp.dispatchTrustedKeyPress("Backspace", {
            code: "Backspace",
            windowsVirtualKeyCode: 8,
            signal: opts.signal,
          });
        } else {
          await wc.executeJavaScript(`(() => {
            const ae = document.activeElement;
            if (!ae) return;
            if ('value' in ae) {
              if (${action === "clear"}) ae.value = '';
              else if (typeof ae.selectionStart === 'number' && typeof ae.selectionEnd === 'number') {
                ae.setRangeText('', Math.max(0, ae.selectionStart === ae.selectionEnd ? ae.selectionStart - 1 : ae.selectionStart), ae.selectionEnd, 'start');
              }
              ae.dispatchEvent(new Event('input', { bubbles: true }));
            } else if (ae.isContentEditable && ${action === "clear"}) {
              ae.textContent = '';
            }
          })()`, true);
        }
        return {
          success: true,
          message: action === "clear" ? "Cleared text field." : "Deleted selected text.",
        };
      }

      // paste or replace_selection
      let pasteText = opts.text;
      const fromClipboard = pasteText === undefined;
      if (fromClipboard) {
        try {
          const { clipboard } = await import("electron");
          pasteText = await Promise.resolve(clipboard.readText());
        } catch {
          pasteText = "";
        }
      }
      if (!pasteText) {
        return { success: false, message: "No text supplied or available on clipboard to paste." };
      }
      if (fromClipboard) {
        // Block agent-initiated pasting of live vault secrets, Luhn cards, or API token shapes from clipboard.
        const redactedCheck = redactBrowserText(pasteText, this.secrets);
        if (redactedCheck !== pasteText) {
          return {
            success: false,
            message: "Blocked pasting sensitive credential, token, or card value from clipboard.",
          };
        }
      }
      if (this.cdp.isAttached()) {
        await this.cdp.send("Input.insertText", { text: pasteText }, undefined, 4_000, opts.signal);
      } else {
        await wc.insertText(pasteText);
      }
      return {
        success: true,
        message: `Pasted ${pasteText.length} chars.`,
      };
    });
  }

  async resolveControlsAtPoint(
    x: number,
    y: number,
    signal?: AbortSignal,
  ): Promise<{ backendNodeId: number; controls: Array<{ role: string; name: string }> } | null> {
    if (!this.cdp.isAttached()) {
      await this.cdp.ensureAttached(signal);
    }
    const found = await this.cdp.resolveControlsAtPoint(x, y, signal);
    if (!found) return null;
    return {
      backendNodeId: found.backendNodeId,
      controls: found.controls.map((c) => ({
        role: c.role,
        name: redactBrowserText(c.name, this.secrets).slice(0, 300),
      })),
    };
  }

  /**
   * Inspects target semantic control + identity + ancestor `<form>` submission target (`{ method, to }`)
   * before committing actions so `ToolExecutor` can bind and verify HMAC `expectTarget` anti-TOCTOU tokens.
   */
  async inspectTarget(
    query: {
      selector?: string;
      x?: number;
      y?: number;
      enter?: boolean;
      focused?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<{
    controls: Array<{ role: string; name: string }>;
    identity: Record<string, unknown> | null;
    submits?: { method: string; to: string } | null;
    isSensitive?: boolean;
  }> {
    this.assertActive(signal);
    const enter = Boolean(query.enter);

    if (query.selector) {
      const { ref } = this.parseRefToken(query.selector);
      const entry = this.refs.get(ref);
      if (entry) {
        let submits: { method: string; to: string } | null | undefined;
        if (entry.backendNodeId && this.cdp.isAttached()) {
          submits = await this.cdp.inspectFormSubmits(entry.backendNodeId, {
            enter,
            sessionId: entry.sessionId,
            signal,
          });
        }
        return {
          controls: [{ role: entry.role, name: redactBrowserText(entry.name, this.secrets).slice(0, 300) }],
          identity: {
            ref: entry.ref,
            version: entry.version,
            ...(entry.backendNodeId ? { backendNodeId: entry.backendNodeId } : {}),
            ...(entry.loaderId ? { loaderId: entry.loaderId } : {}),
          },
          ...(submits ? { submits: { method: submits.method, to: redactBrowserUrl(submits.to, this.secrets) } } : {}),
          ...(entry.isSensitive ? { isSensitive: true } : {}),
        };
      }
      if (this.cdp.isAttached()) {
        const backendNodeId = await this.cdp
          .querySelectorBackendNode(query.selector, undefined, signal)
          .catch(() => null);
        if (backendNodeId) {
          const submits = await this.cdp.inspectFormSubmits(backendNodeId, { enter, signal });
          return {
            controls: [],
            identity: { selector: query.selector, backendNodeId },
            ...(submits ? { submits: { method: submits.method, to: redactBrowserUrl(submits.to, this.secrets) } } : {}),
          };
        }
      }
      return { controls: [], identity: null };
    }

    if (typeof query.x === "number" && typeof query.y === "number" && Number.isFinite(query.x) && Number.isFinite(query.y)) {
      const found = await this.resolveControlsAtPoint(query.x, query.y, signal).catch(() => null);
      if (!found) return { controls: [], identity: null };
      const submits = await this.cdp.inspectFormSubmits(found.backendNodeId, { enter, signal });
      return {
        controls: found.controls,
        identity: { backendNodeId: found.backendNodeId, x: Math.round(query.x), y: Math.round(query.y) },
        ...(submits ? { submits: { method: submits.method, to: redactBrowserUrl(submits.to, this.secrets) } } : {}),
      };
    }

    if (query.focused) {
      try {
        const wc = this.host.webContents;
        const focusedInfo = (await wc.executeJavaScript(
          `(() => {
            const el = document.activeElement;
            if (!el || el === document.body || el === document.documentElement) return null;
            const role = el.getAttribute("role") || el.tagName.toLowerCase();
            const label = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("name") || el.getAttribute("placeholder") || el.value || "").toString().replace(/\\s+/g, " ").trim().slice(0, 160);
            const form = el.closest && el.closest("form");
            const method = form ? String(form.getAttribute("method") || "GET").toUpperCase() : "";
            const rawAction = form ? String(form.getAttribute("action") || location.href) : "";
            let action = "";
            if (rawAction) {
              try { action = new URL(rawAction, location.href).href; } catch { action = rawAction; }
            }
            const tag = el.tagName.toLowerCase();
            const type = (el.getAttribute("type") || "").toLowerCase();
            const autocomplete = (el.getAttribute("autocomplete") || "").toLowerCase();
            const isSensitive = type === "password" || /cc-|one-time-code|current-password|new-password/i.test(autocomplete);
            return { tag, role, label: isSensitive ? "[sensitive]" : label, id: el.id || "", name: el.getAttribute("name") || "", submits: form && action ? { method, to: action } : null, isSensitive };
          })()`,
          false,
        )) as {
          tag: string;
          role: string;
          label: string;
          id: string;
          name: string;
          submits: { method: string; to: string } | null;
          isSensitive: boolean;
        } | null;
        if (focusedInfo) {
          return {
            controls: [
              {
                role: focusedInfo.role,
                name: redactBrowserText(focusedInfo.label, this.secrets).slice(0, 300),
              },
            ],
            identity: {
              kind: "focused",
              tag: focusedInfo.tag,
              ...(focusedInfo.id ? { id: focusedInfo.id } : {}),
              ...(focusedInfo.name ? { name: focusedInfo.name } : {}),
            },
            ...(focusedInfo.submits
              ? {
                  submits: {
                    method: focusedInfo.submits.method,
                    to: redactBrowserUrl(focusedInfo.submits.to, this.secrets),
                  },
                }
              : {}),
            ...(focusedInfo.isSensitive ? { isSensitive: true } : {}),
          };
        }
      } catch {
        // Fall through to generic page identity
      }
    }

    return { controls: [], identity: { kind: "page" } };
  }

  /**
   * Computes a signed HMAC-SHA256 browser approval binding over the live page URL,
   * semantic target controls, monotonic `refVersion`, and form destination so redirects
   * or DOM swaps between card display and Approve tap abort with `browser_target_changed`.
   */
  async computeApprovalTargetBinding(
    query: {
      selector?: string;
      x?: number;
      y?: number;
      enter?: boolean;
      action: string;
      dialog?: string | null;
      secret?: Buffer | string;
    },
    signal?: AbortSignal,
  ): Promise<BrowserTargetBindingProof> {
    const inspected = await this.inspectTarget(
      { selector: query.selector, x: query.x, y: query.y, enter: query.enter },
      signal,
    );
    const liveUrl = this.host.webContents.getURL();
    const refVersion =
      typeof inspected.identity?.version === "number" ? inspected.identity.version : undefined;
    const key =
      typeof inspected.identity?.ref === "string"
        ? inspected.identity.ref
        : typeof query.selector === "string"
          ? query.selector
          : null;
    return computeBrowserTargetKey(
      {
        url: liveUrl,
        dialog: query.dialog ?? null,
        action: query.action,
        key,
        details: {
          controls: inspected.controls,
          submits: inspected.submits ?? null,
          backendNodeId: inspected.identity?.backendNodeId ?? null,
          loaderId: inspected.identity?.loaderId ?? null,
          sessionId: typeof inspected.identity?.ref === "string" ? (this.refs.get(inspected.identity.ref)?.sessionId ?? null) : null,
          isSensitive: Boolean(inspected.isSensitive),
        },
        refVersion,
      },
      query.secret,
    );
  }

  /**
   * Re-inspects the live page and verifies it still matches the approved HMAC-SHA256 binding.
   */
  async verifyApprovalTargetBinding(
    saved: BrowserTargetBindingProof,
    query: {
      selector?: string;
      x?: number;
      y?: number;
      enter?: boolean;
      action: string;
      dialog?: string | null;
      secret?: Buffer | string;
    },
    signal?: AbortSignal,
  ): Promise<{ valid: true }> {
    const inspected = await this.inspectTarget(
      { selector: query.selector, x: query.x, y: query.y, enter: query.enter },
      signal,
    );
    const liveUrl = this.host.webContents.getURL();
    const refVersion =
      typeof inspected.identity?.version === "number" ? inspected.identity.version : undefined;
    const key =
      typeof inspected.identity?.ref === "string"
        ? inspected.identity.ref
        : typeof query.selector === "string"
          ? query.selector
          : null;
    return verifyBrowserTargetBinding(
      saved,
      {
        url: liveUrl,
        dialog: query.dialog ?? null,
        action: query.action,
        key,
        details: {
          controls: inspected.controls,
          submits: inspected.submits ?? null,
          backendNodeId: inspected.identity?.backendNodeId ?? null,
          loaderId: inspected.identity?.loaderId ?? null,
          sessionId: typeof inspected.identity?.ref === "string" ? (this.refs.get(inspected.identity.ref)?.sessionId ?? null) : null,
          isSensitive: Boolean(inspected.isSensitive),
        },
        refVersion,
      },
      query.secret,
    );
  }

  /**
   * Resolves a link or control `href` safely for `tab_download`, or returns `null` when non-link control.
   */
  async resolveLinkHref(selectorOrRef: string, signal?: AbortSignal): Promise<string | null> {
    this.assertActive(signal);
    const { ref } = this.parseRefToken(selectorOrRef);
    const entry = this.refs.get(ref);
    if (entry?.backendNodeId && this.cdp.isAttached()) {
      const resolved = await this.cdp
        .send<{ object?: { objectId?: string } }>(
          "DOM.resolveNode",
          { backendNodeId: entry.backendNodeId },
          entry.sessionId,
          3_000,
          signal,
        )
        .catch(() => null);
      const objectId = resolved?.object?.objectId;
      if (objectId) {
        const call = await this.cdp
          .send<{ result?: { value?: unknown } }>(
            "Runtime.callFunctionOn",
            {
              objectId,
              returnByValue: true,
              functionDeclaration: `function() { return this && this.href ? String(this.href) : (this && this.getAttribute ? this.getAttribute('href') : null); }`,
            },
            entry.sessionId,
            3_000,
            signal,
          )
          .catch(() => null);
        return typeof call?.result?.value === "string" && call.result.value.trim()
          ? call.result.value.trim()
          : null;
      }
    }
    const raw = (await this.host.webContents
      .executeJavaScript(
        `(() => {
          const el = ${entry?.fallbackKey ? `globalThis.__vzReadonlyNodes?.get(${JSON.stringify(entry.fallbackKey)})` : `document.querySelector(${JSON.stringify(selectorOrRef)})`};
          if (!el) return null;
          return el.href || el.getAttribute?.('href') || null;
        })()`,
        true,
      )
      .catch(() => null)) as unknown;
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  }

  /**
   * Attaches local file(s) onto a `<input type="file">` via CDP `DOM.setFileInputFiles`.
   */
  async uploadFile(
    selectorOrRef: string,
    filePaths: string[],
    opts: { expectedVersion?: number; signal?: AbortSignal } = {},
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      await this.cdp.ensureAttached(opts.signal);
      let backendNodeId: number | undefined;
      let sessionId: string | undefined;

      const parsed = this.parseRefToken(selectorOrRef);
      if (this.refs.has(parsed.ref)) {
        const entry = await this.resolveAndValidateTarget(selectorOrRef, {
          expectedVersion: opts.expectedVersion,
          signal: opts.signal,
        });
        backendNodeId = entry.backendNodeId;
        sessionId = entry.sessionId;
      } else {
        const found = await this.cdp.querySelectorBackendNode(selectorOrRef, undefined, opts.signal);
        if (found) backendNodeId = found;
      }

      if (!backendNodeId) {
        throw new BrowserTargetChangedError(`File upload target ${selectorOrRef} not found.`);
      }
      await this.cdp.setFileInputFiles(backendNodeId, filePaths, sessionId, opts.signal);
      return {
        success: true,
        message: `Attached ${filePaths.length} file(s) to ${selectorOrRef}`,
      };
    });
  }

  async evaluateScript(
    script: string,
    opts: { readOnly?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ value: unknown; text: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      if (this.privateDocumentOrigin) {
        throw new BrowserLockedError();
      }
      const readOnly = opts.readOnly ?? true;
      await this.cdp.ensureAttached(opts.signal);

      const seal = this.sealedDocumentState;
      if (seal) {
        const currentTop = await this.getDevtoolsPrivate()
          .getTopFrame(opts.signal)
          .catch(() => undefined);
        if (!this.sealedDocumentState) {
          // Navigation callback inside getTopFrame already cleared the seal.
        } else if (
          currentTop?.loaderId &&
          seal.loaderId &&
          currentTop.loaderId !== seal.loaderId
        ) {
          this.sealedDocumentState = undefined;
          this.devtoolsPrivate?.clearWorlds();
        } else {
          throw new BrowserActionError(
            "browser_script_paused",
            "JavaScript evaluation is paused after private credential entry until navigation.",
          );
        }
      }

      const res = await this.cdp.send<{
        result?: { subtype?: string; value?: unknown };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(
        "Runtime.evaluate",
        readOnly
          ? {
              expression: script,
              throwOnSideEffect: true,
              returnByValue: true,
              awaitPromise: false,
              timeout: 5_000,
            }
          : {
              expression: script,
              returnByValue: true,
              awaitPromise: true,
              timeout: 15_000,
            },
        undefined,
        readOnly ? 6_000 : 16_000,
        opts.signal,
      );

      if (readOnly && (res?.exceptionDetails || res?.result?.subtype === "promise")) {
        throw new BrowserScriptWritesError(
          "Script modified DOM/state or requires async execution during read-only probe.",
        );
      }
      if (res?.exceptionDetails) {
        const msg =
          res.exceptionDetails.exception?.description ??
          res.exceptionDetails.text ??
          "Script evaluation failed.";
        throw new Error(redactBrowserText(msg, this.secrets));
      }

      let serialized = "null";
      try {
        serialized = JSON.stringify(res?.result?.value ?? null) ?? "null";
      } catch {
        serialized = String(res?.result?.value ?? "null");
      }
      const safe = redactBrowserText(serialized, this.secrets);
      let safeValue: unknown = undefined;
      if (res?.result?.value !== undefined) {
        try {
          safeValue = JSON.parse(safe);
        } catch {
          safeValue = safe;
        }
      }
      return {
        value: safeValue,
        text: `Script result (JSON):\n${safe}`,
      };
    });
  }

  async checkCheckbox(
    elementId: string,
    checked: boolean,
    opts: { expectedVersion?: number; signal?: AbortSignal } = {},
  ): Promise<{ success: boolean; message: string }> {
    const entry = await this.resolveAndValidateTarget(elementId, {
      expectedVersion: opts.expectedVersion,
      signal: opts.signal,
    });
    if (entry.checked === checked) {
      return {
        success: true,
        message: `${entry.ref} is already ${checked ? "checked" : "unchecked"}`,
      };
    }
    const clicked = await this.clickElement(entry.ref, {
      expectedVersion: entry.version,
      signal: opts.signal,
    });
    entry.checked = checked;
    return {
      success: clicked.success,
      message: clicked.success
        ? `${checked ? "Checked" : "Unchecked"} ${entry.ref}`
        : clicked.message,
    };
  }

  async dragElement(
    source: string | { x: number; y: number },
    destination: string | { x: number; y: number },
    opts: { expectedVersion?: number; signal?: AbortSignal } = {},
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      const resolvePoint = async (
        target: string | { x: number; y: number },
        ver?: number,
      ): Promise<{ x: number; y: number; label: string }> => {
        if (typeof target !== "string") {
          return { x: target.x, y: target.y, label: `(${target.x}, ${target.y})` };
        }
        const entry = await this.resolveAndValidateTarget(target, {
          expectedVersion: ver,
          signal: opts.signal,
        });
        if (entry.backendNodeId && this.cdp.isAttached()) {
          const box = await this.cdp.scrollIntoViewAndGetBox(entry.backendNodeId, {
            sessionId: entry.sessionId,
            frameId: entry.frameId,
            signal: opts.signal,
          });
          if (!box) throw new BrowserTargetChangedError(`Drag target ${entry.ref} has no box.`);
          return { x: box.centerX, y: box.centerY, label: entry.ref };
        }
        if (entry.controlBox && entry.controlBox.width > 0) {
          return {
            x: Math.round(entry.controlBox.x + entry.controlBox.width / 2),
            y: Math.round(entry.controlBox.y + entry.controlBox.height / 2),
            label: entry.ref,
          };
        }
        throw new BrowserTargetChangedError(`Drag target ${entry.ref} has no coordinates.`);
      };

      const start = await resolvePoint(source, opts.expectedVersion);
      const end = await resolvePoint(destination);
      await this.animateCursorTo(start.x, start.y, "Drag", opts.signal);
      await this.cdp.ensureAttached(opts.signal).catch(() => {});

      if (this.cdp.isAttached()) {
        await this.cdp.dispatchTrustedMouseMove(start.x, start.y, opts.signal);
        this.host.setAgentCursor({ x: start.x, y: start.y, label: "Drag", clicking: true, visible: true });
        await this.cdp.send(
          "Input.dispatchMouseEvent",
          { type: "mousePressed", x: start.x, y: start.y, button: "left", clickCount: 1, buttons: 1 },
          undefined,
          3_000,
          opts.signal,
        );
        const steps = 10;
        for (let i = 1; i <= steps; i += 1) {
          const mx = Math.round(start.x + ((end.x - start.x) * i) / steps);
          const my = Math.round(start.y + ((end.y - start.y) * i) / steps);
          this.host.setAgentCursor({ x: mx, y: my, label: "Drag", clicking: true, visible: true });
          await this.cdp.send(
            "Input.dispatchMouseEvent",
            { type: "mouseMoved", x: mx, y: my, button: "left", buttons: 1 },
            undefined,
            3_000,
            opts.signal,
          );
        }
        await this.cdp.send(
          "Input.dispatchMouseEvent",
          { type: "mouseReleased", x: end.x, y: end.y, button: "left", clickCount: 1, buttons: 0 },
          undefined,
          3_000,
          opts.signal,
        );
        this.host.setAgentCursor({ x: end.x, y: end.y, label: "Drag", clicking: false, visible: true });
      } else {
        const wc = this.host.webContents;
        this.host.setAgentCursor({ x: start.x, y: start.y, label: "Drag", clicking: true, visible: true });
        wc.sendInputEvent({ type: "mouseMove", x: start.x, y: start.y });
        wc.sendInputEvent({ type: "mouseDown", x: start.x, y: start.y, button: "left", clickCount: 1 });
        this.host.setAgentCursor({ x: end.x, y: end.y, label: "Drag", clicking: true, visible: true });
        wc.sendInputEvent({ type: "mouseMove", x: end.x, y: end.y });
        wc.sendInputEvent({ type: "mouseUp", x: end.x, y: end.y, button: "left", clickCount: 1 });
        this.host.setAgentCursor({ x: end.x, y: end.y, label: "Drag", clicking: false, visible: true });
      }
      return {
        success: true,
        message: `Dragged ${start.label} -> ${end.label}`,
      };
    });
  }

  async waitFor(options: TabWaitOptions, signal?: AbortSignal): Promise<TabWaitResult> {
    this.assertActive(signal);
    return await waitForPageCondition(this.host.webContents, this.cdp, options, signal);
  }

  getActiveDialog(): { type: string; message: string } | null {
    const dlg = this.cdp.getActiveDialog();
    if (!dlg) return null;
    return {
      type: dlg.type,
      message: redactBrowserText(dlg.message, this.secrets),
    };
  }

  async acceptDialog(
    promptText?: string,
    signal?: AbortSignal,
  ): Promise<{ success: boolean; message: string }> {
    this.assertActive(signal);
    await this.cdp.handleJavaScriptDialog(true, promptText, signal);
    return { success: true, message: "Accepted active browser dialog." };
  }

  async dismissDialog(signal?: AbortSignal): Promise<{ success: boolean; message: string }> {
    this.assertActive(signal);
    await this.cdp.handleJavaScriptDialog(false, undefined, signal);
    return { success: true, message: "Dismissed active browser dialog." };
  }

  async enableFileChooserInterception(): Promise<void> {
    if (this.fileChooserInterceptEnabled) return;
    const wc = this.host.webContents;
    if (wc.isDestroyed()) return;
    await this.cdp.ensureAttached();
    await this.cdp.send("Page.setInterceptFileChooserDialog", { enabled: true });
    this.fileChooserInterceptEnabled = true;
  }

  async disableFileChooserInterception(): Promise<void> {
    if (!this.fileChooserInterceptEnabled) return;
    this.fileChooserInterceptEnabled = false;
    const wc = this.host.webContents;
    if (!wc.isDestroyed() && this.cdp.isAttached()) {
      await this.cdp
        .send("Page.setInterceptFileChooserDialog", { enabled: false })
        .catch(() => {});
    }
  }

  async setWithoutPasskeysInitScript(enabled: boolean, source: string): Promise<void> {
    const wc = this.host.webContents;
    if (wc.isDestroyed()) return;
    if (enabled && !this.cdp.isAttached()) {
      await this.cdp.ensureAttached().catch(() => {});
    }
    await this.cdp.setWithoutPasskeysEnabled(enabled, source).catch(() => {});
  }

  async inspectScrollbarOrSlider(
    opts: {
      targetKind?: "scrollbar" | "slider" | "element";
      elementId?: string;
      selector?: string;
      text?: string;
      axis?: "vertical" | "horizontal";
      toPercent?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{
    found: boolean;
    kind: "scrollbar" | "slider";
    axis: "vertical" | "horizontal";
    startX: number;
    startY: number;
    targetX: number;
    targetY: number;
    trackStart: number;
    trackEnd: number;
    currentPercent: number;
    maxScroll: number;
  } | null> {
    this.assertActive(opts.signal);
    if (typeof this.host.webContents.executeJavaScript !== "function") return null;

    let fallbackKey: string | undefined;
    if (opts.elementId) {
      const entry = this.getRef(opts.elementId);
      fallbackKey = entry?.fallbackKey;
    }
    const axis = opts.axis === "horizontal" ? "horizontal" : "vertical";
    const clampedPct =
      typeof opts.toPercent === "number" && Number.isFinite(opts.toPercent)
        ? Math.max(0, Math.min(100, opts.toPercent))
        : undefined;

    return (await this.host.webContents
      .executeJavaScript(
        `(() => {
          const wantKind = ${JSON.stringify(opts.targetKind ?? "scrollbar")};
          const axis = ${JSON.stringify(axis)};
          const toPct = ${clampedPct !== undefined ? clampedPct : "null"};
          const sel = ${JSON.stringify(opts.selector ?? "")};
          const fbKey = ${JSON.stringify(fallbackKey ?? "")};
          const textQ = ${JSON.stringify((opts.text ?? "").trim().toLowerCase())};

          let explicit = fbKey ? globalThis.__vzReadonlyNodes?.get(fbKey) : null;
          if (!explicit && sel) {
            try { explicit = document.querySelector(sel); } catch {}
          }
          if (!explicit && textQ) {
            for (const el of document.querySelectorAll('*')) {
              const txt = (el.getAttribute('aria-label') || el.innerText || '').trim().toLowerCase();
              if (txt && txt.includes(textQ)) {
                const r = el.getBoundingClientRect();
                if (r.width >= 4 && r.height >= 4) { explicit = el; break; }
              }
            }
          }

          // Check explicit range/slider controls first
          if (explicit && (explicit.tagName?.toLowerCase() === 'input' && explicit.type === 'range' || explicit.getAttribute?.('role') === 'slider' || wantKind === 'slider')) {
            const sliderEl = explicit.tagName?.toLowerCase() === 'input' || explicit.getAttribute?.('role') === 'slider'
              ? explicit
              : document.querySelector('input[type="range"], [role="slider"]');
            if (sliderEl) {
              sliderEl.scrollIntoView({ block: 'center', behavior: 'instant' });
              const r = sliderEl.getBoundingClientRect();
              const min = parseFloat(sliderEl.min || sliderEl.getAttribute('aria-valuemin') || '0') || 0;
              const max = parseFloat(sliderEl.max || sliderEl.getAttribute('aria-valuemax') || '100') || 100;
              const val = parseFloat(sliderEl.value ?? sliderEl.getAttribute('aria-valuenow') ?? String(min)) || min;
              const frac = max > min ? Math.max(0, Math.min(1, (val - min) / (max - min))) : 0;
              const isVert = axis === 'vertical' || r.height > r.width * 1.4;
              const pad = 8;
              if (isVert) {
                const trackStart = Math.round(r.top + pad);
                const trackEnd = Math.round(Math.max(trackStart + 4, r.bottom - pad));
                const startY = Math.round(trackEnd - (trackEnd - trackStart) * frac);
                const targetY = toPct !== null ? Math.round(trackEnd - (trackEnd - trackStart) * (toPct / 100)) : startY;
                const cx = Math.round(r.left + r.width / 2);
                return { found: true, kind: 'slider', axis: 'vertical', startX: cx, startY, targetX: cx, targetY, trackStart, trackEnd, currentPercent: Math.round(frac * 100), maxScroll: Math.round(max - min) };
              }
              const trackStart = Math.round(r.left + pad);
              const trackEnd = Math.round(Math.max(trackStart + 4, r.right - pad));
              const startX = Math.round(trackStart + (trackEnd - trackStart) * frac);
              const targetX = toPct !== null ? Math.round(trackStart + (trackEnd - trackStart) * (toPct / 100)) : startX;
              const cy = Math.round(r.top + r.height / 2);
              return { found: true, kind: 'slider', axis: 'horizontal', startX, startY: cy, targetX, targetY: cy, trackStart, trackEnd, currentPercent: Math.round(frac * 100), maxScroll: Math.round(max - min) };
            }
          }

          // Check custom DOM scrollbar thumb or scrollable container (largest visible active scroller if none targeted)
          let scroller = null;
          if (explicit && ((axis === 'vertical' && explicit.scrollHeight > explicit.clientHeight + 8) || (axis === 'horizontal' && explicit.scrollWidth > explicit.clientWidth + 8))) {
            scroller = explicit;
          }
          if (!scroller) {
            let bestArea = 0;
            const candidates = [
              document.scrollingElement,
              ...document.querySelectorAll('div, main, section, aside, nav, ul, ol, article, [role="scrollbar"]'),
            ].filter(Boolean);
            for (const el of candidates) {
              if (el.getAttribute && el.getAttribute('role') === 'scrollbar') continue;
              const maxS = axis === 'vertical' ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth;
              if (maxS <= 10) continue;
              const st = getComputedStyle(el);
              if (el !== document.scrollingElement && el !== document.documentElement) {
                const ov = axis === 'vertical' ? st.overflowY : st.overflowX;
                if (ov !== 'auto' && ov !== 'scroll' && ov !== 'overlay') continue;
              }
              const r = el.getBoundingClientRect();
              const area = Math.min(r.width, window.innerWidth) * Math.min(r.height, window.innerHeight);
              if (area > bestArea && r.width >= 100 && r.height >= 100) {
                bestArea = area;
                scroller = el;
              }
            }
          }
          if (!scroller) return null;

          globalThis.__vzLastScrollbarScroller = scroller;

          // Check for a custom floating scrollbar thumb element inside or beside scroller
          const parentScope = scroller.parentElement || document;
          let customThumb = null;
          for (const node of parentScope.querySelectorAll('[role="scrollbar"], [class*="scrollbar" i], [class*="scroll-thumb" i], [class*="ps__thumb" i], [class*="os-scrollbar-handle" i]')) {
            const nr = node.getBoundingClientRect();
            const nst = getComputedStyle(node);
            if (nst.display === 'none' || nst.visibility === 'hidden') continue;
            if (axis === 'vertical' && nr.width >= 3 && nr.width <= 26 && nr.height >= 14 && nr.height < window.innerHeight * 0.92) {
              customThumb = node;
              break;
            }
            if (axis === 'horizontal' && nr.height >= 3 && nr.height <= 26 && nr.width >= 14 && nr.width < window.innerWidth * 0.92) {
              customThumb = node;
              break;
            }
          }

          const sr = scroller === document.scrollingElement || scroller === document.documentElement
            ? { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight, width: window.innerWidth, height: window.innerHeight }
            : scroller.getBoundingClientRect();
          const maxScroll = axis === 'vertical'
            ? Math.max(0, scroller.scrollHeight - scroller.clientHeight)
            : Math.max(0, scroller.scrollWidth - scroller.clientWidth);
          const curScroll = axis === 'vertical' ? scroller.scrollTop : scroller.scrollLeft;
          const curFrac = maxScroll > 0 ? Math.max(0, Math.min(1, curScroll / maxScroll)) : 0;

          if (axis === 'vertical') {
            const trackTop = Math.round(Math.max(4, sr.top));
            const trackBottom = Math.round(Math.min(window.innerHeight - 4, sr.bottom));
            const trackH = Math.max(40, trackBottom - trackTop);
            const thumbH = Math.max(24, Math.round(trackH * Math.min(1, (scroller.clientHeight || trackH) / Math.max(1, scroller.scrollHeight || trackH))));
            const travel = Math.max(1, trackH - thumbH);
            const computedStartY = Math.round(trackTop + thumbH / 2 + travel * curFrac);
            const thumbRect = customThumb ? customThumb.getBoundingClientRect() : null;
            const startX = thumbRect ? Math.round(thumbRect.left + thumbRect.width / 2) : Math.round(Math.min(window.innerWidth - 5, sr.right - 7));
            const startY = thumbRect ? Math.round(thumbRect.top + thumbRect.height / 2) : computedStartY;
            const targetY = toPct !== null ? Math.round(trackTop + thumbH / 2 + travel * (toPct / 100)) : startY;
            return {
              found: true,
              kind: 'scrollbar',
              axis: 'vertical',
              startX,
              startY,
              targetX: startX,
              targetY,
              trackStart: Math.round(trackTop + thumbH / 2),
              trackEnd: Math.round(trackTop + thumbH / 2 + travel),
              currentPercent: Math.round(curFrac * 100),
              maxScroll: Math.round(maxScroll),
            };
          } else {
            const trackLeft = Math.round(Math.max(4, sr.left));
            const trackRight = Math.round(Math.min(window.innerWidth - 4, sr.right));
            const trackW = Math.max(40, trackRight - trackLeft);
            const thumbW = Math.max(24, Math.round(trackW * Math.min(1, (scroller.clientWidth || trackW) / Math.max(1, scroller.scrollWidth || trackW))));
            const travel = Math.max(1, trackW - thumbW);
            const startY = Math.round(Math.min(window.innerHeight - 5, sr.bottom - 7));
            const startX = Math.round(trackLeft + thumbW / 2 + travel * curFrac);
            const targetX = toPct !== null ? Math.round(trackLeft + thumbW / 2 + travel * (toPct / 100)) : startX;
            return {
              found: true,
              kind: 'scrollbar',
              axis: 'horizontal',
              startX,
              startY,
              targetX,
              targetY: startY,
              trackStart: Math.round(trackLeft + thumbW / 2),
              trackEnd: Math.round(trackLeft + thumbW / 2 + travel),
              currentPercent: Math.round(curFrac * 100),
              maxScroll: Math.round(maxScroll),
            };
          }
        })()`,
        true,
      )
      .catch(() => null)) as {
      found: boolean;
      kind: "scrollbar" | "slider";
      axis: "vertical" | "horizontal";
      startX: number;
      startY: number;
      targetX: number;
      targetY: number;
      trackStart: number;
      trackEnd: number;
      currentPercent: number;
      maxScroll: number;
    } | null;
  }

  /**
   * Executes compound human physical gestures on an element, slider, or scrollbar thumb:
   * click, double_click, triple_click, right_click, middle_click, press_and_hold,
   * press_and_drag, double_click_and_drag, triple_click_and_drag, hover_and_click, or drag_to_percent.
   */
  async interactWithElement(opts: {
    gesture:
      | "click"
      | "double_click"
      | "triple_click"
      | "right_click"
      | "middle_click"
      | "press_and_hold"
      | "press_and_drag"
      | "double_click_and_drag"
      | "triple_click_and_drag"
      | "hover_and_click"
      | "drag_to_percent";
    targetKind?: "element" | "scrollbar" | "slider";
    elementId?: string;
    selector?: string;
    text?: string;
    x?: number;
    y?: number;
    targetElementId?: string;
    toX?: number;
    toY?: number;
    dragByX?: number;
    dragByY?: number;
    toPercent?: number;
    axis?: "vertical" | "horizontal";
    holdMs?: number;
    modifiers?: number;
    steps?: number;
    expectedVersion?: number;
    signal?: AbortSignal;
  }): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      const g = opts.gesture;
      const mods = opts.modifiers ?? 0;

      if (g === "click" || g === "double_click" || g === "triple_click" || g === "right_click" || g === "middle_click") {
        const button = g === "right_click" ? "right" : g === "middle_click" ? "middle" : "left";
        const clickCount = g === "triple_click" ? 3 : g === "double_click" ? 2 : 1;
        if (opts.elementId) {
          return await this.clickElement(opts.elementId, {
            button,
            clickCount,
            modifiers: mods,
            expectedVersion: opts.expectedVersion,
            signal: opts.signal,
          });
        }
        if (typeof opts.x === "number" && typeof opts.y === "number") {
          return await this.clickAtAbsolute(opts.x, opts.y, {
            button,
            clickCount,
            modifiers: mods,
            signal: opts.signal,
          });
        }
        if (opts.text || opts.selector) {
          const live = await this.locateLiveTarget({ text: opts.text, selector: opts.selector }, opts.signal);
          if (!live?.found) throw new BrowserTargetChangedError("No visible target matched interact gesture.");
          return await this.clickAtAbsolute(live.x, live.y, {
            button,
            clickCount,
            modifiers: mods,
            signal: opts.signal,
          });
        }
        throw new Error("Interact click gesture requires a target element, selector, text, or coordinates.");
      }

      let startX = typeof opts.x === "number" ? Math.round(opts.x) : 0;
      let startY = typeof opts.y === "number" ? Math.round(opts.y) : 0;
      let scrollbarGeom: Awaited<ReturnType<AgentDomService["inspectScrollbarOrSlider"]>> = null;
      let hasStart = typeof opts.x === "number" && typeof opts.y === "number";

      if (opts.targetKind === "scrollbar" || opts.targetKind === "slider" || g === "drag_to_percent") {
        scrollbarGeom = await this.inspectScrollbarOrSlider({
          targetKind: opts.targetKind ?? "scrollbar",
          elementId: opts.elementId,
          selector: opts.selector,
          text: opts.text,
          axis: opts.axis,
          toPercent: opts.toPercent,
          signal: opts.signal,
        });
        if (scrollbarGeom?.found) {
          startX = hasStart ? startX : scrollbarGeom.startX;
          startY = hasStart ? startY : scrollbarGeom.startY;
          hasStart = true;
        }
      }

      if (!hasStart && opts.elementId) {
        const entry = await this.resolveAndValidateTarget(opts.elementId, {
          expectedVersion: opts.expectedVersion,
          signal: opts.signal,
        });
        if (entry.backendNodeId && this.cdp.isAttached()) {
          const box = await this.cdp.scrollIntoViewAndGetBox(entry.backendNodeId, {
            sessionId: entry.sessionId,
            frameId: entry.frameId,
            signal: opts.signal,
          });
          if (box) {
            startX = box.centerX;
            startY = box.centerY;
            hasStart = true;
          }
        } else if (entry.controlBox && entry.controlBox.width > 0) {
          startX = Math.round(entry.controlBox.x + entry.controlBox.width / 2);
          startY = Math.round(entry.controlBox.y + entry.controlBox.height / 2);
          hasStart = true;
        }
      }

      if (!hasStart && (opts.text || opts.selector)) {
        const live = await this.locateLiveTarget({ text: opts.text, selector: opts.selector }, opts.signal);
        if (live?.found) {
          startX = live.x;
          startY = live.y;
          hasStart = true;
        }
      }

      if (!hasStart) {
        throw new BrowserTargetChangedError("Could not resolve interactive target coordinates.");
      }

      let endX = startX;
      let endY = startY;
      if (typeof opts.toX === "number" && typeof opts.toY === "number") {
        endX = Math.round(opts.toX);
        endY = Math.round(opts.toY);
      } else if (opts.targetElementId) {
        const tgt = await this.resolveAndValidateTarget(opts.targetElementId, { signal: opts.signal });
        if (tgt.backendNodeId && this.cdp.isAttached()) {
          const tbox = await this.cdp.scrollIntoViewAndGetBox(tgt.backendNodeId, {
            sessionId: tgt.sessionId,
            frameId: tgt.frameId,
            signal: opts.signal,
          });
          if (tbox) {
            endX = tbox.centerX;
            endY = tbox.centerY;
          }
        } else if (tgt.controlBox && tgt.controlBox.width > 0) {
          endX = Math.round(tgt.controlBox.x + tgt.controlBox.width / 2);
          endY = Math.round(tgt.controlBox.y + tgt.controlBox.height / 2);
        }
      } else if (typeof opts.dragByX === "number" || typeof opts.dragByY === "number") {
        endX = Math.round(startX + (opts.dragByX ?? 0));
        endY = Math.round(startY + (opts.dragByY ?? 0));
      } else if (scrollbarGeom && typeof opts.toPercent === "number") {
        endX = scrollbarGeom.targetX;
        endY = scrollbarGeom.targetY;
      }

      const labelMap: Record<string, string> = {
        press_and_hold: "Hold",
        press_and_drag: "Press & drag",
        double_click_and_drag: "Double-click & drag",
        triple_click_and_drag: "Triple-click & drag",
        hover_and_click: "Hover & click",
        drag_to_percent: `Drag slider -> ${Math.round(opts.toPercent ?? scrollbarGeom?.currentPercent ?? 0)}%`,
      };
      const cursorLabel = labelMap[g] ?? "Interact";

      await this.animateCursorTo(startX, startY, cursorLabel, opts.signal, { dispatchMouseMoves: true });

      if (g === "hover_and_click") {
        await sleepAbortable(Math.max(40, Math.min(800, opts.holdMs ?? 110)), opts.signal);
        if (endX !== startX || endY !== startY) {
          await this.animateCursorTo(endX, endY, "Click", opts.signal, { dispatchMouseMoves: true });
        }
        if (this.cdp.isAttached()) {
          await this.cdp.dispatchTrustedMouseClick(endX, endY, { modifiers: mods, signal: opts.signal });
        } else {
          await this.clickAtAbsoluteInternal(endX, endY, { modifiers: mods, signal: opts.signal });
        }
        return { success: true, message: `Hovered (${startX}, ${startY}) and clicked (${endX}, ${endY})` };
      }

      if (g === "press_and_hold") {
        const holdMs = Math.max(80, Math.min(4000, opts.holdMs ?? 450));
        this.host.setAgentCursor({ x: startX, y: startY, label: cursorLabel, clicking: true, visible: true });
        try {
          if (this.cdp.isAttached()) {
            await this.cdp.dispatchTrustedMouseButton("down", startX, startY, { button: "left", modifiers: mods, signal: opts.signal });
            await sleepAbortable(holdMs, opts.signal);
            await this.cdp.dispatchTrustedMouseButton("up", startX, startY, { button: "left", modifiers: mods, signal: opts.signal });
          } else {
            this.host.webContents.sendInputEvent({ type: "mouseDown", x: startX, y: startY, button: "left", clickCount: 1 });
            await sleepAbortable(holdMs, opts.signal);
            this.host.webContents.sendInputEvent({ type: "mouseUp", x: startX, y: startY, button: "left", clickCount: 1 });
          }
        } finally {
          this.host.setAgentCursor({ x: startX, y: startY, label: cursorLabel, clicking: false, visible: true });
        }
        return { success: true, message: `Pressed & held (${startX}, ${startY}) for ${holdMs}ms` };
      }

      const preClicks =
        g === "triple_click_and_drag"
          ? 2
          : g === "double_click_and_drag"
            ? 1
            : 0;
      const holdClickCount = preClicks + 1;
      const steps = Math.max(4, Math.min(18, opts.steps ?? 10));

      const beforeScroll =
        scrollbarGeom?.kind === "scrollbar" && typeof this.host.webContents.executeJavaScript === "function"
          ? ((await this.host.webContents
              .executeJavaScript(
                `(() => { const s = globalThis.__vzLastScrollbarScroller; return s ? { top: Math.round(s.scrollTop || 0), left: Math.round(s.scrollLeft || 0) } : null; })()`,
                true,
              )
              .catch(() => null)) as { top: number; left: number } | null)
          : null;

      this.host.setAgentCursor({ x: startX, y: startY, label: cursorLabel, clicking: true, visible: true });
      try {
        if (this.cdp.isAttached()) {
          for (let c = 1; c <= preClicks; c += 1) {
            await this.cdp.dispatchTrustedMouseButton("down", startX, startY, {
              button: "left",
              clickCount: c,
              modifiers: mods,
              signal: opts.signal,
            });
            await sleepAbortable(12, opts.signal);
            await this.cdp.dispatchTrustedMouseButton("up", startX, startY, {
              button: "left",
              clickCount: c,
              modifiers: mods,
              signal: opts.signal,
            });
            await sleepAbortable(32, opts.signal);
          }

          await this.cdp.dispatchTrustedMouseButton("down", startX, startY, {
            button: "left",
            clickCount: holdClickCount,
            modifiers: mods,
            signal: opts.signal,
          });
          await sleepAbortable(18, opts.signal);
          for (let i = 1; i <= steps; i += 1) {
            this.assertActive(opts.signal);
            const t = i / steps;
            const ease = 1 - Math.pow(1 - t, 2);
            const mx = Math.round(startX + (endX - startX) * ease);
            const my = Math.round(startY + (endY - startY) * ease);
            this.host.setAgentCursor({ x: mx, y: my, label: cursorLabel, clicking: true, visible: true });
            await this.cdp.dispatchTrustedMouseMove(mx, my, opts.signal, { buttons: 1, modifiers: mods });
            if (i < steps) await sleepAbortable(12, opts.signal);
          }
          await this.cdp.dispatchTrustedMouseButton("up", endX, endY, {
            button: "left",
            clickCount: holdClickCount,
            modifiers: mods,
            signal: opts.signal,
          });
          this.lastCursorPos = { x: endX, y: endY };
        } else {
          const wc = this.host.webContents;
          for (let c = 1; c <= preClicks; c += 1) {
            wc.sendInputEvent({ type: "mouseDown", x: startX, y: startY, button: "left", clickCount: c });
            wc.sendInputEvent({ type: "mouseUp", x: startX, y: startY, button: "left", clickCount: c });
          }
          wc.sendInputEvent({ type: "mouseDown", x: startX, y: startY, button: "left", clickCount: holdClickCount });
          wc.sendInputEvent({ type: "mouseMove", x: endX, y: endY, button: "left" });
          wc.sendInputEvent({ type: "mouseUp", x: endX, y: endY, button: "left", clickCount: holdClickCount });
          this.lastCursorPos = { x: endX, y: endY };
        }
      } finally {
        this.host.setAgentCursor({ x: endX, y: endY, label: cursorLabel, clicking: false, visible: true });
      }

      let scrollOutcome = "";
      if (scrollbarGeom?.kind === "scrollbar" && typeof this.host.webContents.executeJavaScript === "function") {
        await sleepAbortable(24, opts.signal);
        const after = (await this.host.webContents
          .executeJavaScript(
            `(() => {
              const s = globalThis.__vzLastScrollbarScroller;
              if (!s) return null;
              const top = Math.round(s.scrollTop || 0);
              const left = Math.round(s.scrollLeft || 0);
              const maxY = Math.max(0, Math.round((s.scrollHeight || 0) - (s.clientHeight || 0)));
              const maxX = Math.max(0, Math.round((s.scrollWidth || 0) - (s.clientWidth || 0)));
              return { top, left, maxY, maxX };
            })()`,
            true,
          )
          .catch(() => null)) as { top: number; left: number; maxY: number; maxX: number } | null;

        if (after && beforeScroll && after.top === beforeScroll.top && after.left === beforeScroll.left) {
          const trackSpan = Math.max(1, scrollbarGeom.trackEnd - scrollbarGeom.trackStart);
          let targetFrac =
            typeof opts.toPercent === "number"
              ? Math.max(0, Math.min(1, opts.toPercent / 100))
              : undefined;
          if (targetFrac === undefined) {
            const deltaAxis = scrollbarGeom.axis === "vertical" ? endY - startY : endX - startX;
            targetFrac = Math.max(
              0,
              Math.min(1, scrollbarGeom.currentPercent / 100 + deltaAxis / trackSpan),
            );
          }
          const synced = (await this.host.webContents
            .executeJavaScript(
              `(() => {
                const s = globalThis.__vzLastScrollbarScroller;
                if (!s) return null;
                if (${JSON.stringify(scrollbarGeom.axis)} === 'vertical') {
                  const maxY = Math.max(0, s.scrollHeight - s.clientHeight);
                  s.scrollTo({ top: Math.round(maxY * ${targetFrac}), behavior: 'smooth' });
                  const pct = maxY > 0 ? Math.round((Math.round(maxY * ${targetFrac}) / maxY) * 100) : 0;
                  return { y: Math.round(maxY * ${targetFrac}), maxY: Math.round(maxY), pct };
                } else {
                  const maxX = Math.max(0, s.scrollWidth - s.clientWidth);
                  s.scrollTo({ left: Math.round(maxX * ${targetFrac}), behavior: 'smooth' });
                  const pct = maxX > 0 ? Math.round((Math.round(maxX * ${targetFrac}) / maxX) * 100) : 0;
                  return { x: Math.round(maxX * ${targetFrac}), maxX: Math.round(maxX), pct };
                }
              })()`,
              true,
            )
            .catch(() => null)) as { y?: number; maxY?: number; x?: number; maxX?: number; pct: number } | null;
          if (synced) {
            scrollOutcome =
              synced.maxY !== undefined
                ? ` [y=${synced.y}/${synced.maxY} (${synced.pct}%)]`
                : ` [x=${synced.x}/${synced.maxX} (${synced.pct}%)]`;
          }
        } else if (after) {
          const pct =
            scrollbarGeom.axis === "vertical"
              ? after.maxY > 0
                ? Math.round((after.top / after.maxY) * 100)
                : 0
              : after.maxX > 0
                ? Math.round((after.left / after.maxX) * 100)
                : 0;
          scrollOutcome =
            scrollbarGeom.axis === "vertical"
              ? ` [y=${after.top}/${after.maxY} (${pct}%)]`
              : ` [x=${after.left}/${after.maxX} (${pct}%)]`;
        }
      }

      return {
        success: true,
        message: `Performed ${g} from (${startX}, ${startY}) to (${endX}, ${endY})${scrollOutcome}`,
      };
    });
  }

  /**
   * Smart document/list finder: jumps or scrolls through a page or scrollable container until `matchText`
   * appears (or reaches edge/budget), optionally capturing all unique visible text up through `extractUntilText`.
   */
  async scrollUntil(opts: {
    matchText?: string;
    extractUntilText?: string;
    startPercent?: number;
    direction?: "down" | "up" | "left" | "right";
    stepPx?: number;
    maxScrolls?: number;
    useScrollbarDrag?: boolean;
    elementId?: string;
    selector?: string;
    caseSensitive?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    success: boolean;
    found: boolean;
    message: string;
    extractedText?: string;
    stepsTaken: number;
  }> {
    this.assertActive(opts.signal);
    if (typeof this.host.webContents.executeJavaScript !== "function") {
      return { success: false, found: false, message: "scrollUntil requires live DOM execution.", stepsTaken: 0 };
    }

    const dir = opts.direction ?? "down";
    const stepPx = Math.max(120, Math.min(1400, Math.round(opts.stepPx ?? 520)));
    const maxScrolls = Math.max(1, Math.min(25, Math.round(opts.maxScrolls ?? 12)));
    const cs = Boolean(opts.caseSensitive);
    const matchNeedle = (opts.matchText ?? "").trim();
    const untilNeedle = (opts.extractUntilText ?? "").trim();
    const cmpMatch = cs ? matchNeedle : matchNeedle.toLowerCase();
    const cmpUntil = cs ? untilNeedle : untilNeedle.toLowerCase();

    if (typeof opts.startPercent === "number" && Number.isFinite(opts.startPercent)) {
      await this.interactWithElement({
        gesture: opts.useScrollbarDrag ? "double_click_and_drag" : "drag_to_percent",
        targetKind: "scrollbar",
        elementId: opts.elementId,
        selector: opts.selector,
        toPercent: opts.startPercent,
        axis: dir === "left" || dir === "right" ? "horizontal" : "vertical",
        signal: opts.signal,
      }).catch(() => {});
      await sleepAbortable(100, opts.signal);
    }

    const readVisibleSlice = async () =>
      (await this.host.webContents
        .executeJavaScript(
          `(() => {
            const sel = ${JSON.stringify(opts.selector ?? "")};
            const el = sel ? document.querySelector(sel) : (globalThis.__vzLastScrollbarScroller || document.body);
            const root = el || document.body;
            const texts = [];
            if (root) texts.push(String(root.innerText || root.textContent || ''));
            const roots = [root || document];
            for (let i = 0; i < roots.length; i++) {
              const r = roots[i];
              if (!r || !r.querySelectorAll) continue;
              for (const n of r.querySelectorAll('*')) {
                if (n.shadowRoot) roots.push(n.shadowRoot);
                if (n.tagName === 'IFRAME') {
                  try { if (n.contentDocument?.body) roots.push(n.contentDocument.body); } catch {}
                }
              }
            }
            for (let i = 1; i < roots.length; i++) {
              const r = roots[i];
              if (r && (r.innerText || r.textContent)) texts.push(String(r.innerText || r.textContent || ''));
            }
            for (const r of roots) {
              if (!r || !r.querySelectorAll) continue;
              for (const ctl of r.querySelectorAll('[aria-label], [title]')) {
                const lbl = String(ctl.getAttribute('aria-label') || ctl.getAttribute('title') || '').trim();
                if (lbl && lbl.length <= 160) texts.push(lbl);
              }
            }
            const text = texts.join('\\n');
            const scroller = el && el !== document.body ? el : (document.scrollingElement || document.documentElement);
            const sy = scroller ? Math.round(scroller.scrollTop || 0) : 0;
            const my = scroller ? Math.max(0, Math.round((scroller.scrollHeight || 0) - (scroller.clientHeight || 0))) : 0;
            return { text, sy, my };
          })()`,
          true,
        )
        .catch(() => ({ text: "", sy: 0, my: 0 }))) as { text: string; sy: number; my: number };

    const seenLines = new Set<string>();
    const collected: string[] = [];
    let foundExact = !cmpMatch;
    let foundEnd = false;
    let partialFallback: { sy: number; my: number; step: number; text: string } | null = null;
    let stepsTaken = 0;
    let lastScrollY = -1;
    let stagnantCount = 0;

    const normalizeSplit = (s: string) =>
      s
        .replace(/\s+/g, " ")
        .replace(/#\s+(?=\d)/g, "#")
        .trim();
    const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const normMatch = normalizeSplit(matchNeedle);
    const escapedMatch = escapeRe(normMatch);
    const hashDigits = /^#\d+$/.test(normMatch);
    const startsWord = /^[A-Za-z0-9]/.test(normMatch);
    const endsWord = /[A-Za-z0-9]$/.test(normMatch);
    const boundaryRe = normMatch
      ? hashDigits
        ? new RegExp(`${escapedMatch}(?!\\d)`, cs ? "" : "i")
        : new RegExp(
            `${startsWord ? "(?<![A-Za-z0-9])" : ""}${escapedMatch}${endsWord ? "(?![A-Za-z0-9])" : ""}`,
            cs ? "" : "i",
          )
      : null;

    for (let step = 0; step <= maxScrolls; step += 1) {
      this.assertActive(opts.signal);
      const slice = await readVisibleSlice();
      const lines = slice.text
        .split(/\r?\n/)
        .map((l) => redactBrowserText(l.trim(), this.secrets))
        .filter(Boolean);

      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const hay = cs ? line : line.toLowerCase();
        const pairNorm =
          i + 1 < lines.length ? normalizeSplit(`${line} ${lines[i + 1]}`) : normalizeSplit(line);
        const pairHay = cs ? pairNorm : pairNorm.toLowerCase();
        if (!foundExact && cmpMatch) {
          const hitBoundary = boundaryRe
            ? boundaryRe.test(normalizeSplit(line)) || boundaryRe.test(pairNorm)
            : false;
          if (hitBoundary) {
            foundExact = true;
          } else if (
            !hashDigits &&
            !partialFallback &&
            (hay.includes(cmpMatch) || pairHay.includes(cmpMatch))
          ) {
            partialFallback = {
              sy: slice.sy,
              my: slice.my,
              step: stepsTaken,
              text: lines.slice(Math.max(0, i - 1), Math.min(lines.length, i + 12)).join("\n").slice(0, 12_000),
            };
          }
        }
        if (foundExact) {
          if (!seenLines.has(line)) {
            seenLines.add(line);
            collected.push(line);
          }
          if (cmpUntil && (hay.includes(cmpUntil) || pairHay.includes(cmpUntil))) {
            foundEnd = true;
          }
        }
      }

      if ((foundExact && !cmpUntil) || foundEnd || step === maxScrolls) {
        const usePartial = !foundExact && Boolean(partialFallback);
        const finalFound = foundExact || usePartial;
        if (finalFound && cmpMatch) {
          await this.locateLiveTarget({ text: matchNeedle }, opts.signal).catch(() => null);
        }
        const pct = slice.my > 0 ? Math.round((slice.sy / slice.my) * 100) : 0;
        const body = collected.join("\n").slice(0, 12_000);
        const partialPct =
          partialFallback && partialFallback.my > 0
            ? Math.round((partialFallback.sy / partialFallback.my) * 100)
            : 0;
        return {
          success: true,
          found: finalFound,
          stepsTaken,
          extractedText:
            body ||
            (usePartial ? partialFallback!.text : slice.text.slice(0, 12_000)),
          message: foundExact
            ? `Found ${cmpMatch ? JSON.stringify(matchNeedle) : "target content"}${foundEnd ? ` through ${JSON.stringify(untilNeedle)}` : ""} after ${stepsTaken} scroll(s) [${slice.sy}/${slice.my} (${pct}%)]`
            : usePartial
              ? `No exact/word-boundary match for ${JSON.stringify(matchNeedle)}; returning earliest partial match seen at scroll ${partialFallback!.step} [${partialFallback!.sy}/${partialFallback!.my} (${partialPct}%)]`
              : `Reached step limit (${stepsTaken} scrolls, ${pct}%) without matching ${JSON.stringify(matchNeedle)}`,
        };
      }

      if (slice.sy === lastScrollY) {
        stagnantCount += 1;
        if (stagnantCount >= 2) break;
      } else {
        stagnantCount = 0;
        lastScrollY = slice.sy;
      }

      stepsTaken += 1;
      const dx = dir === "left" ? -stepPx : dir === "right" ? stepPx : 0;
      const dy = dir === "up" ? -stepPx : dir === "down" ? stepPx : 0;
      if (opts.useScrollbarDrag && stepsTaken % 2 === 1) {
        await this.interactWithElement({
          gesture: "double_click_and_drag",
          targetKind: "scrollbar",
          elementId: opts.elementId,
          selector: opts.selector,
          axis: dx !== 0 ? "horizontal" : "vertical",
          dragByX: dx !== 0 ? (dx > 0 ? 48 : -48) : 0,
          dragByY: dy !== 0 ? (dy > 0 ? 54 : -54) : 0,
          signal: opts.signal,
        });
      } else {
        await this.scrollSmooth(dy, {
          deltaX: dx,
          elementId: opts.elementId,
          selector: opts.selector,
          signal: opts.signal,
        });
      }
      await sleepAbortable(70, opts.signal);
    }

    const usePartial = !foundExact && Boolean(partialFallback);
    const tail = collected.join("\n").slice(0, 12_000);
    return {
      success: true,
      found: foundExact || usePartial,
      stepsTaken,
      extractedText: tail || (usePartial ? partialFallback!.text : ""),
      message: foundExact
        ? `Collected content starting at ${JSON.stringify(matchNeedle)} after ${stepsTaken} scroll(s).`
        : usePartial
          ? `Scrolled to edge; no exact/word-boundary match for ${JSON.stringify(matchNeedle)}, returning earliest partial match seen at scroll ${partialFallback!.step}.`
          : `Scrolled ${stepsTaken} step(s) to container edge without matching ${JSON.stringify(matchNeedle)}.`,
    };
  }

  recordNativeBlockerIntercepted(kind: string): void {
    const clean = String(kind || "dialog").trim().slice(0, 64);
    if (!clean) return;
    this.nativeBlockerNotices.push({ kind: clean, at: Date.now() });
    if (this.nativeBlockerNotices.length > 16) {
      this.nativeBlockerNotices.splice(0, this.nativeBlockerNotices.length - 16);
    }
  }

  drainNativeBlockerNotices(): Array<{ kind: string; at: number }> {
    const out = this.nativeBlockerNotices.slice();
    this.nativeBlockerNotices = [];
    return out;
  }

  /**
   * Starts same-origin JSON + auth/rate-limit (401/403/429) network response capture
   * on the active tab via CDP Network events. Includes automatic 2-minute TTL cleanup,
   * cross-origin navigation auto-stop, GraphQL operationName extraction, JSON top-level
   * key summarization, and strict JWT/Bearer/secret scrubbing.
   */
  async startResponseCapture(opts?: {
    pathPrefix?: string;
    ttlMs?: number;
    signal?: AbortSignal;
  }): Promise<{ active: boolean; origin: string; pathPrefix: string; ttlMs: number; message: string }> {
    this.assertActive(opts?.signal);
    const currentUrl = this.host.webContents.getURL();
    const origin = normalizeExactOrigin(currentUrl);
    const ttlMs = Math.max(5_000, Math.min(300_000, opts?.ttlMs ?? 120_000));
    if (!origin) {
      return {
        active: false,
        origin: "",
        pathPrefix: "",
        ttlMs,
        message: "Cannot start response capture on a non-HTTP(S) page.",
      };
    }

    const prefix = (opts?.pathPrefix ?? "").trim();
    this.stopResponseCapture();
    this.responseCaptureOrigin = origin;
    this.responseCapturePathPrefix = prefix;
    this.responseCaptureActive = true;
    this.capturedResponses = [];
    this.pendingResponseMeta.clear();
    this.responseCaptureTtlTimer = setTimeout(() => {
      this.stopResponseCapture();
    }, ttlMs);
    this.responseCaptureTtlTimer.unref?.();

    await this.cdp.ensureAttached(opts?.signal).catch(() => {});
    await this.cdp.send("Network.enable", { maxPostDataSize: 4096 }).catch(() => {});

    const requestInfo = new Map<string, { method: string; operationName?: string }>();
    const MAX_CAPTURED = 40;
    const MAX_BODY_CHARS = 16_000;
    const SECRET_JSON_KEY_RE =
      /("(?:access_?token|refresh_?token|id_?token|api_?key|secret|password|passwd|session_?id|cookie|authorization|bearer|private_?key|client_?secret|csrf_?token)"\s*:\s*")([^"]*)(")/gi;
    const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
    const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi;

    const pushCaptured = (
      reqId: string,
      meta: {
        url: string;
        method: string;
        status: number;
        mimeType: string;
        authOrRateLimit: boolean;
        operationName?: string;
      },
      rawBody?: string,
      failedReason?: string,
    ) => {
      let bodyPreview: string | undefined;
      let truncated = false;
      let jsonKeys: string[] | undefined;
      if (typeof rawBody === "string" && rawBody.length > 0) {
        try {
          const parsed = JSON.parse(rawBody) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            jsonKeys = Object.keys(parsed as Record<string, unknown>).slice(0, 12);
          }
        } catch {
          // Non-JSON body (e.g. 429 plain text)
        }
        const scrubbed = rawBody
          .replace(SECRET_JSON_KEY_RE, "$1[REDACTED]$3")
          .replace(JWT_RE, "[REDACTED_JWT]")
          .replace(BEARER_RE, "Bearer [REDACTED]");
        const redacted = redactBrowserText(scrubbed, this.secrets);
        if (redacted.length > MAX_BODY_CHARS) {
          bodyPreview = redacted.slice(0, MAX_BODY_CHARS);
          truncated = true;
        } else {
          bodyPreview = redacted;
        }
      }
      this.capturedResponses.push({
        requestId: reqId,
        url: redactBrowserUrl(meta.url, this.secrets),
        method: meta.method,
        status: meta.status,
        mimeType: meta.mimeType,
        capturedAt: Date.now(),
        ...(meta.operationName ? { operationName: meta.operationName } : {}),
        ...(jsonKeys?.length ? { jsonKeys } : {}),
        ...(bodyPreview !== undefined ? { bodyPreview } : {}),
        ...(truncated ? { truncated: true } : {}),
        ...(meta.authOrRateLimit ? { authOrRateLimit: true } : {}),
        ...(failedReason ? { failedReason } : {}),
      });
      if (this.capturedResponses.length > MAX_CAPTURED) {
        this.capturedResponses.splice(0, this.capturedResponses.length - MAX_CAPTURED);
      }
    };

    this.responseCaptureUnsub = this.cdp.onEvent((method, params) => {
      if (!this.responseCaptureActive) return;

      // Auto-stop if top frame navigates to a different origin to prevent cross-site leaks
      if (method === "Page.frameNavigated") {
        const frame = params.frame as { parentId?: string; url?: string } | undefined;
        if (frame && !frame.parentId && frame.url) {
          const nextOrigin = normalizeExactOrigin(frame.url);
          if (nextOrigin && nextOrigin !== this.responseCaptureOrigin) {
            this.stopResponseCapture();
            return;
          }
        }
        return;
      }

      if (method === "Network.requestWillBeSent") {
        const reqId = typeof params.requestId === "string" ? params.requestId : "";
        const req = params.request as { method?: string; url?: string; postData?: string } | undefined;
        if (reqId && req?.method) {
          let operationName: string | undefined;
          if (typeof req.postData === "string" && req.postData.length < 4096 && /graphql/i.test(req.url ?? "")) {
            try {
              const bodyObj = JSON.parse(req.postData) as { operationName?: string };
              if (typeof bodyObj?.operationName === "string" && bodyObj.operationName.trim()) {
                operationName = bodyObj.operationName.trim().slice(0, 80);
              }
            } catch {}
          }
          requestInfo.set(reqId, {
            method: String(req.method).toUpperCase(),
            ...(operationName ? { operationName } : {}),
          });
          if (requestInfo.size > 250) {
            const firstKey = requestInfo.keys().next().value;
            if (firstKey) requestInfo.delete(firstKey);
          }
        }
        return;
      }

      if (method === "Network.responseReceived") {
        const reqId = typeof params.requestId === "string" ? params.requestId : "";
        const response = params.response as
          | { url?: string; status?: number; mimeType?: string }
          | undefined;
        if (!reqId || !response?.url) return;
        const respOrigin = normalizeExactOrigin(response.url);
        if (!respOrigin || respOrigin !== this.responseCaptureOrigin) return;
        if (this.responseCapturePathPrefix) {
          try {
            const parsed = new URL(response.url);
            if (!parsed.pathname.startsWith(this.responseCapturePathPrefix)) return;
          } catch {
            return;
          }
        }
        const status = Number(response.status ?? 0);
        const mimeType = String(response.mimeType ?? "").toLowerCase();
        const isJson = mimeType.includes("json");
        const isAuthOrRateLimit = status === 401 || status === 403 || status === 429;
        if (!isJson && !isAuthOrRateLimit) return;

        const info = requestInfo.get(reqId);
        this.pendingResponseMeta.set(reqId, {
          url: response.url,
          method: info?.method ?? "GET",
          status,
          mimeType,
          authOrRateLimit: isAuthOrRateLimit,
          ...(info?.operationName ? { operationName: info.operationName } : {}),
        });
        return;
      }

      if (method === "Network.loadingFailed") {
        const reqId = typeof params.requestId === "string" ? params.requestId : "";
        const meta = this.pendingResponseMeta.get(reqId);
        if (!meta) return;
        this.pendingResponseMeta.delete(reqId);
        if (meta.authOrRateLimit) {
          pushCaptured(
            reqId,
            meta,
            undefined,
            typeof params.errorText === "string" ? params.errorText : "loading_failed",
          );
        }
        return;
      }

      if (method === "Network.loadingFinished") {
        const reqId = typeof params.requestId === "string" ? params.requestId : "";
        const meta = this.pendingResponseMeta.get(reqId);
        if (!meta) return;
        this.pendingResponseMeta.delete(reqId);

        void this.cdp
          .send<{ body?: string; base64Encoded?: boolean }>("Network.getResponseBody", {
            requestId: reqId,
          })
          .then((res) => {
            if (!res?.body) {
              pushCaptured(reqId, meta, undefined);
              return;
            }
            const decoded = res.base64Encoded
              ? Buffer.from(res.body, "base64").toString("utf8")
              : res.body;
            pushCaptured(reqId, meta, decoded);
          })
          .catch(() => {
            pushCaptured(reqId, meta, undefined);
          });
      }
    });

    return {
      active: true,
      origin,
      pathPrefix: prefix,
      ttlMs,
      message: `Capturing same-origin JSON and 401/403/429 responses on ${origin}${prefix ? ` (path prefix: ${prefix})` : ""} (auto-stops after ${Math.round(ttlMs / 1000)}s).`,
    };
  }

  readCapturedResponses(opts?: {
    pathPrefix?: string;
    limit?: number;
    clear?: boolean;
  }): {
    active: boolean;
    origin: string;
    totalCaptured: number;
    items: Array<{
      requestId: string;
      url: string;
      method: string;
      status: number;
      mimeType: string;
      capturedAt: number;
      operationName?: string;
      jsonKeys?: string[];
      bodyPreview?: string;
      truncated?: boolean;
      authOrRateLimit?: boolean;
      failedReason?: string;
    }>;
  } {
    const filterPrefix = (opts?.pathPrefix ?? "").trim();
    const limit = Math.max(1, Math.min(40, Math.floor(opts?.limit ?? 15)));
    let filtered = this.capturedResponses;
    if (filterPrefix) {
      filtered = filtered.filter((entry) => {
        try {
          return new URL(entry.url).pathname.startsWith(filterPrefix);
        } catch {
          return entry.url.includes(filterPrefix);
        }
      });
    }
    const items = filtered.slice(-limit);
    const totalCaptured = filtered.length;
    if (opts?.clear) {
      this.capturedResponses = [];
    }
    return {
      active: this.responseCaptureActive,
      origin: this.responseCaptureOrigin,
      totalCaptured,
      items,
    };
  }

  stopResponseCapture(): { active: false; clearedCount: number } {
    const clearedCount = this.capturedResponses.length;
    this.responseCaptureActive = false;
    this.responseCaptureOrigin = "";
    this.responseCapturePathPrefix = "";
    if (this.responseCaptureTtlTimer) {
      clearTimeout(this.responseCaptureTtlTimer);
      this.responseCaptureTtlTimer = null;
    }
    if (this.responseCaptureUnsub) {
      try {
        this.responseCaptureUnsub();
      } catch {
        // Ignore teardown races
      }
      this.responseCaptureUnsub = null;
    }
    this.pendingResponseMeta.clear();
    this.capturedResponses = [];
    return { active: false, clearedCount };
  }

  /**
   * Structured paginated element finder across document + open shadow DOM.
   * Supports filtering by role, accessible name, text, data-testid, CSS selector,
   * container (`within`), and arbitrary attribute name/value.
   */
  async findElementsStructured(opts: {
    role?: string;
    name?: string;
    text?: string;
    testId?: string;
    selector?: string;
    within?: string;
    attr?: { name: string; value?: string };
    exact?: boolean;
    limit?: number;
    offset?: number;
    signal?: AbortSignal;
  }): Promise<{
    total: number;
    offset: number;
    limit: number;
    hasMore: boolean;
    items: Array<{
      ref?: string;
      tag: string;
      role: string;
      name: string;
      text: string;
      visible: boolean;
      disabled: boolean;
      bounds: { x: number; y: number; width: number; height: number };
      selectorHint?: string;
    }>;
  }> {
    this.assertActive(opts.signal);
    const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 25)));
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const querySpec = {
      role: opts.role?.trim().toLowerCase() ?? "",
      name: opts.name?.trim() ?? "",
      text: opts.text?.trim() ?? "",
      testId: opts.testId?.trim() ?? "",
      selector: opts.selector?.trim() ?? "",
      within: opts.within?.trim() ?? "",
      attrName: opts.attr?.name?.trim() ?? "",
      attrValue: opts.attr?.value !== undefined ? String(opts.attr.value) : null,
      exact: opts.exact === true,
      limit,
      offset,
    };

    const script = `(() => {
      const q = ${JSON.stringify(querySpec)};
      const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim();
      const matchStr = (candidate, needle) => {
        if (!needle) return true;
        const a = norm(candidate);
        const b = norm(needle);
        return q.exact ? a === b : a.toLowerCase().includes(b.toLowerCase());
      };
      const inferRole = (el) => {
        const explicit = (el.getAttribute("role") || "").trim().toLowerCase();
        if (explicit) return explicit;
        const tag = el.tagName.toLowerCase();
        if (tag === "a" && el.hasAttribute("href")) return "link";
        if (tag === "button") return "button";
        if (tag === "textarea") return "textbox";
        if (tag === "select") return "combobox";
        if (tag === "input") {
          const t = (el.getAttribute("type") || "text").toLowerCase();
          if (t === "checkbox") return "checkbox";
          if (t === "radio") return "radio";
          if (t === "submit" || t === "button" || t === "reset") return "button";
          if (t === "search") return "searchbox";
          return "textbox";
        }
        return tag;
      };
      const inferName = (el) => {
        const aria = el.getAttribute("aria-label");
        if (aria) return norm(aria);
        const labelledBy = el.getAttribute("aria-labelledby");
        if (labelledBy) {
          const parts = labelledBy.split(/\\s+/).map((id) => {
            const refEl = document.getElementById(id);
            return refEl ? norm(refEl.innerText || refEl.textContent) : "";
          }).filter(Boolean);
          if (parts.length) return parts.join(" ");
        }
        if (el.getAttribute("title")) return norm(el.getAttribute("title"));
        if (el.getAttribute("placeholder")) return norm(el.getAttribute("placeholder"));
        if (el.getAttribute("alt")) return norm(el.getAttribute("alt"));
        return norm(el.innerText || el.textContent).slice(0, 140);
      };
      const buildHint = (el) => {
        const tid = el.getAttribute("data-testid") || el.getAttribute("data-test-id");
        if (tid) return '[data-testid="' + tid.replace(/"/g, '\\\\"') + '"]';
        if (el.id) return "#" + el.id;
        return el.tagName.toLowerCase();
      };

      const roots = [];
      if (q.within) {
        try {
          roots.push(...Array.from(document.querySelectorAll(q.within)));
        } catch {}
      }
      if (roots.length === 0) roots.push(document);

      const candidates = [];
      const seen = new Set();
      const collectFromRoot = (root) => {
        let list = [];
        if (q.selector) {
          try {
            list = Array.from(root.querySelectorAll(q.selector));
          } catch {
            list = [];
          }
        } else if (q.testId) {
          list = Array.from(root.querySelectorAll('[data-testid],[data-test-id],[data-cy]'));
        } else {
          list = Array.from(
            root.querySelectorAll(
              'a[href],button,input,textarea,select,[role],[tabindex],[data-testid],[contenteditable="true"],h1,h2,h3,h4,li,tr,article,section',
            ),
          );
        }
        for (const el of list) {
          if (!seen.has(el)) {
            seen.add(el);
            candidates.push(el);
          }
        }
        const all = root.querySelectorAll ? root.querySelectorAll("*") : [];
        for (let i = 0; i < all.length && i < 1200; i++) {
          const sr = all[i] && all[i].shadowRoot;
          if (sr) collectFromRoot(sr);
        }
      };

      for (const r of roots) collectFromRoot(r);

      const matched = [];
      for (const el of candidates) {
        const role = inferRole(el);
        if (q.role && role !== q.role) continue;
        if (q.testId) {
          const tid = el.getAttribute("data-testid") || el.getAttribute("data-test-id") || el.getAttribute("data-cy") || "";
          if (!matchStr(tid, q.testId)) continue;
        }
        if (q.attrName) {
          if (!el.hasAttribute(q.attrName)) continue;
          if (q.attrValue !== null && !matchStr(el.getAttribute(q.attrName) || "", q.attrValue)) continue;
        }
        const name = inferName(el);
        if (q.name && !matchStr(name, q.name)) continue;
        const text = norm(el.innerText || el.textContent).slice(0, 180);
        if (q.text && !matchStr(text, q.text)) continue;

        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        const visible =
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          Number(style.opacity || "1") > 0 &&
          rect.width > 0 &&
          rect.height > 0;
        const disabled = Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true";
        matched.push({
          tag: el.tagName.toLowerCase(),
          role,
          name,
          text,
          visible,
          disabled,
          bounds: {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
          selectorHint: buildHint(el),
        });
      }

      const slice = matched.slice(q.offset, q.offset + q.limit);
      return {
        total: matched.length,
        offset: q.offset,
        limit: q.limit,
        hasMore: q.offset + slice.length < matched.length,
        items: slice,
      };
    })()`;

    const raw = (await this.host.webContents.executeJavaScript(script, true)) as {
      total: number;
      offset: number;
      limit: number;
      hasMore: boolean;
      items: Array<{
        tag: string;
        role: string;
        name: string;
        text: string;
        visible: boolean;
        disabled: boolean;
        bounds: { x: number; y: number; width: number; height: number };
        selectorHint?: string;
      }>;
    };

    const items = (raw?.items ?? []).map((item) => {
      let matchedRef: string | undefined;
      for (const entry of this.refs.values()) {
        if (entry.controlBox) {
          const dx = Math.abs(entry.controlBox.x - item.bounds.x);
          const dy = Math.abs(entry.controlBox.y - item.bounds.y);
          if (dx <= 6 && dy <= 6 && (!item.name || entry.name.toLowerCase() === item.name.toLowerCase())) {
            matchedRef = entry.ref;
            break;
          }
        }
      }
      // Register a live actionable semantic ref so the agent can act on found elements
      // immediately without needing an extra tab_read round-trip.
      if (!matchedRef && item.visible && item.bounds.width > 0 && item.bounds.height > 0) {
        this.refSequence += 1;
        const freshRef = `@e${this.refSequence}`;
        const ver = (this.refVersions.get(freshRef) ?? 0) + 1;
        this.refVersions.set(freshRef, ver);
        this.refs.set(freshRef, {
          ref: freshRef,
          version: ver,
          frameId: "root",
          loaderId: "",
          role: item.role,
          name: redactBrowserText(item.name, this.secrets),
          disabled: item.disabled || undefined,
          controlBox: { ...item.bounds },
          fallbackKey: item.selectorHint,
        });
        matchedRef = freshRef;
      }
      return {
        ...(matchedRef ? { ref: matchedRef } : {}),
        ...item,
        inViewport:
          item.bounds.x + item.bounds.width > 0 &&
          item.bounds.y + item.bounds.height > 0,
        name: redactBrowserText(item.name, this.secrets),
        text: redactBrowserText(item.text, this.secrets),
      };
    });

    return {
      total: Number(raw?.total ?? items.length),
      offset: Number(raw?.offset ?? offset),
      limit: Number(raw?.limit ?? limit),
      hasMore: Boolean(raw?.hasMore),
      items,
    };
  }

  /**
   * Clicks an element (e.g. a site's "Copy" button), captures the resulting clipboard
   * delta safely with secret redaction, and restores the owner's previous clipboard
   * contents afterwards unless `keepInClipboard: true` is requested.
   */
  async copyFromElement(
    elementId: string,
    opts?: {
      expectedVersion?: number;
      signal?: AbortSignal;
      keepInClipboard?: boolean;
      readClipboard?: () => string;
      writeClipboard?: (text: string) => void;
    },
  ): Promise<{
    success: boolean;
    changed: boolean;
    text: string;
    restoredClipboard: boolean;
    message: string;
  }> {
    this.assertActive(opts?.signal);
    const readClip = (): string => {
      if (opts?.readClipboard) return opts.readClipboard();
      try {
        // Lazy require so Node-only Vitest suites run without an Electron binary
        const electronMod = require("electron") as { clipboard?: { readText?: () => string } };
        return String(electronMod?.clipboard?.readText?.() ?? "");
      } catch {
        return "";
      }
    };
    const writeClip = (value: string): boolean => {
      if (opts?.writeClipboard) {
        opts.writeClipboard(value);
        return true;
      }
      try {
        const electronMod = require("electron") as {
          clipboard?: { writeText?: (t: string) => void };
        };
        if (typeof electronMod?.clipboard?.writeText === "function") {
          electronMod.clipboard.writeText(value);
          return true;
        }
      } catch {}
      return false;
    };

    const before = readClip();
    const clickRes = await this.clickElement(elementId, {
      expectedVersion: opts?.expectedVersion,
      signal: opts?.signal,
    });
    if (!clickRes.success) {
      return {
        success: false,
        changed: false,
        text: "",
        restoredClipboard: false,
        message: clickRes.message || `Failed to click ${elementId} to copy.`,
      };
    }

    let after = before;
    let restoredClipboard = false;
    try {
      const deadline = Date.now() + 400;
      while (Date.now() < deadline) {
        after = readClip();
        if (after !== before && after.length > 0) break;
        await sleepAbortable(35, opts?.signal);
      }
    } finally {
      if (!opts?.keepInClipboard && after !== before) {
        restoredClipboard = writeClip(before);
      }
    }

    const changed = after !== before;
    const safeText = redactBrowserText(after, this.secrets).slice(0, 16_000);
    return {
      success: true,
      changed,
      text: safeText,
      restoredClipboard,
      message: changed
        ? `Clicked ${elementId} and captured ${safeText.length} character(s) from clipboard${restoredClipboard ? " (previous clipboard restored)" : ""}.`
        : `Clicked ${elementId}, but clipboard text did not change.`,
    };
  }
}
