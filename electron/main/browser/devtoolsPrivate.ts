// Portions adapted from n8n-io/nod (Copyright 2026 n8n GmbH, Apache-2.0).
// Modified for Vizzard Browser (SQLite / Electron WebContentsView runtime). See NOTICE.

import { BrowserActionError } from "../ports/computer";
import type { CdpSessionController } from "./cdpSession";

export const PRIVATE_WORLD_NAME = "vz-private";
const ROOTS_OBJECT_GROUP = "vz-roots";
const MAX_COPIED_SELECTION_BYTES = 262_144;

export interface PrivateFrameInfo {
  id: string;
  loaderId?: string;
  securityOrigin?: string;
  url?: string;
}

interface FrameTreeNode {
  frame: PrivateFrameInfo;
  childFrames?: FrameTreeNode[];
}

interface DomNode {
  backendNodeId: number;
  frameId?: string;
  shadowRootType?: string;
  children?: DomNode[];
  shadowRoots?: DomNode[];
  contentDocument?: DomNode;
}

export interface FocusedPrivateField {
  origin: string;
  sessionId: string | undefined;
  frameId: string;
  loaderId: string;
  topOrigin: string;
  topLoaderId: string;
  contextId: number;
  tagName: string;
}

interface CachedWorld {
  contextId: number;
  loaderId: string;
}

export interface DevtoolsPrivateTransport {
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T>;
  listChildSessionIds?(): string[];
}

export function createCdpPrivateTransport(
  cdp: CdpSessionController,
  listChildSessionIds?: () => string[],
): DevtoolsPrivateTransport {
  return {
    send: <T = Record<string, unknown>>(
      method: string,
      params?: Record<string, unknown>,
      sessionId?: string,
      timeoutMs?: number,
      signal?: AbortSignal,
    ) => cdp.send<T>(method, params ?? {}, sessionId, timeoutMs, signal),
    listChildSessionIds: listChildSessionIds ?? (() => cdp.getChildSessionIds()),
  };
}

/**
 * Normalizes a URL or securityOrigin string to an exact origin, rejecting opaque `"null"`
 * and non-HTTP(S) origins.
 */
export function normalizeExactOrigin(raw: string | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "null") return null;
  try {
    const parsed = new URL(trimmed);
    if (!parsed.origin || parsed.origin === "null") return null;
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

const ACTIVE_ELEMENT_EXPR = `(() => {
  if (!document.hasFocus()) return null;
  let node = document.activeElement;
  for (;;) {
    const root = node && (node.shadowRoot ?? (globalThis.__vzRoots ?? []).find((r) => r.host === node));
    if (!root || !root.activeElement) break;
    node = root.activeElement;
  }
  return node && !['IFRAME', 'FRAME', 'BODY', 'HTML'].includes(node.tagName) ? node : null;
})()`;

export function buildFocusScript(): string {
  return `(() => {
    const node = ${ACTIVE_ELEMENT_EXPR};
    globalThis.__vzFocused = node;
    return node ? node.tagName : '';
  })()`;
}

export function buildBlurScript(): string {
  return `(() => {
    const node = document.activeElement;
    if (node && node !== document.body && typeof node.blur === 'function') node.blur();
    return '';
  })()`;
}

const PRIVATE_VISIBLE_GUARD = `(node) => {
  if (!node || node.disabled || node.readOnly) return false;
  const r = node.getBoundingClientRect ? node.getBoundingClientRect() : null;
  if (!r || r.width <= 0 || r.height <= 0) return false;
  const st = window.getComputedStyle ? window.getComputedStyle(node) : null;
  if (st && (st.visibility === 'hidden' || st.display === 'none' || st.opacity === '0')) return false;
  return true;
}`;

const PRIVATE_OTP_GUARD = `(node) => {
  if (node.tagName !== 'INPUT') return false;
  const t = (node.getAttribute('type') || 'text').toLowerCase();
  if (!['text', 'tel', 'number', 'password', ''].includes(t)) return false;
  const ac = (node.getAttribute('autocomplete') || '').toLowerCase();
  if (ac.includes('one-time-code')) return true;
  if ((node.getAttribute('inputmode') || '').toLowerCase() === 'numeric') return true;
  const maxLen = Number(node.getAttribute('maxlength'));
  if (Number.isInteger(maxLen) && maxLen >= 1 && maxLen <= 8) return true;
  const meta = ((node.getAttribute('name') || '') + ' ' + (node.getAttribute('id') || '') + ' ' + (node.getAttribute('aria-label') || '') + ' ' + (node.getAttribute('placeholder') || '')).toLowerCase();
  return /(?:otp|totp|2fa|mfa|verif|auth[-_]?code|one[-_]?time|pin|code)/.test(meta);
}`;

export function buildArmScript(
  privateValue: boolean,
  requirePasswordField = false,
  requireOtpField = false,
): string {
  return `(() => {
    const node = ${ACTIVE_ELEMENT_EXPR};
    if (!node || node !== globalThis.__vzFocused) return '';
    const isVis = ${PRIVATE_VISIBLE_GUARD};
    const isOtp = ${PRIVATE_OTP_GUARD};
    if (${Boolean(requirePasswordField)} && (node.tagName !== 'INPUT' || (node.getAttribute('type') || '').toLowerCase() !== 'password' || !isVis(node))) return '';
    if (${Boolean(requireOtpField)} && (!isVis(node) || !isOtp(node))) return '';
    globalThis.__vzField = node;
    if (${Boolean(privateValue)}) (globalThis.__vzPrivateFields ??= new Set()).add(node);
    node.setAttribute('autocomplete', 'off');
    if (node.tagName !== 'SELECT') {
      if (typeof node.select === 'function') node.select();
      else document.execCommand('selectAll');
      document.execCommand('delete');
    }
    return node.tagName;
  })()`;
}

export function buildInsertScript(
  text: string,
  requirePasswordField = false,
  requireOtpField = false,
): string {
  return `(() => {
    const node = ${ACTIVE_ELEMENT_EXPR};
    if (!node || node !== globalThis.__vzField || node.tagName === 'SELECT') return false;
    const isVis = ${PRIVATE_VISIBLE_GUARD};
    const isOtp = ${PRIVATE_OTP_GUARD};
    if (${Boolean(requirePasswordField)} && (node.tagName !== 'INPUT' || (node.getAttribute('type') || '').toLowerCase() !== 'password' || !isVis(node))) return false;
    if (${Boolean(requireOtpField)} && (!isVis(node) || !isOtp(node))) return false;
    for (const character of ${JSON.stringify(text)}) {
      if (!node.isConnected || ${ACTIVE_ELEMENT_EXPR} !== node || !document.execCommand('insertText', false, character)) {
        return false;
      }
    }
    return true;
  })()`;
}

export function buildCodeScript(selector: string, value: string): string {
  const nodesExpr = selector.startsWith("@")
    ? "[active]"
    : `Array.from(document.querySelectorAll(${JSON.stringify(selector)}))`;
  return `(() => {
    const active = ${ACTIVE_ELEMENT_EXPR};
    const nodes = [...new Set(${nodesExpr})];
    const secret = ${JSON.stringify(value)};
    if (!secret.length || !active || active !== globalThis.__vzFocused || !nodes.includes(active) || !nodes.length || nodes.length > secret.length) {
      return false;
    }
    const values = nodes.length === 1 ? [secret] : Array.from(secret);
    if (nodes.length !== values.length) return false;
    for (let index = 0; index < nodes.length; index++) {
      const node = nodes[index];
      (globalThis.__vzPrivateFields ??= new Set()).add(node);
      node.setAttribute('autocomplete', 'off');
      node.focus();
      if (!node.isConnected || ${ACTIVE_ELEMENT_EXPR} !== node) return false;
      if (typeof node.select === 'function') node.select();
      else document.execCommand('selectAll');
      document.execCommand('delete');
      for (const character of values[index]) {
        if (!node.isConnected || ${ACTIVE_ELEMENT_EXPR} !== node || !document.execCommand('insertText', false, character)) {
          return false;
        }
      }
    }
    return true;
  })()`;
}

export function buildChooseScript(choices: readonly string[]): string {
  return `(() => {
    const node = ${ACTIVE_ELEMENT_EXPR};
    const choices = ${JSON.stringify(choices)};
    if (!node || node !== globalThis.__vzField || node.tagName !== 'SELECT') return false;
    const options = [...node.options];
    const option =
      options.find((item) => choices.includes(item.value) || choices.includes(item.text.trim())) ??
      options.find((item) =>
        choices.some(
          (choice) =>
            choice.toLocaleLowerCase() === item.value.toLocaleLowerCase() ||
            choice.toLocaleLowerCase() === item.text.trim().toLocaleLowerCase()
        )
      );
    if (!option) return false;
    node.value = option.value;
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`;
}

export function buildHoldingScript(): string {
  return `[...(globalThis.__vzPrivateFields ?? [])].some((node) => node.isConnected && (node.value || (node.isContentEditable && node.textContent)))`;
}

/**
 * Full Phase 16 secret masking script evaluated strictly inside the `vz-private` isolated world.
 * - Disconnects any prior `__vzMaskObserver`, restores `__vzMaskedTypes` and `__vzMaskedStyles`
 *   with a `getComputedStyle(node).opacity` reflow before reverting `transition-property`.
 * - Walks `document`, pierced closed shadow roots (`globalThis.__vzRoots`), and all open
 *   `.shadowRoot` subtrees.
 * - Matches exact secret substrings AND `/^\d{12,19}$/` digit runs ignoring punctuation/spaces.
 * - Uses `type="password"` + `visibility: hidden !important` when `snapshot = true` (AXTree),
 *   and `transition-property: none !important; opacity: 0 !important` + `MutationObserver`
 *   when `snapshot = false` (live captures).
 */
export function buildMaskScript(
  on: boolean,
  secrets: readonly string[],
  allFields: boolean,
  snapshot: boolean,
): string {
  return `(() => {
    globalThis.__vzMaskObserver?.disconnect();
    delete globalThis.__vzMaskObserver;
    const privateFields = [...(globalThis.__vzPrivateFields ?? [])].filter((node) => node.isConnected);
    const types = globalThis.__vzMaskedTypes ??= new Map();
    for (const [node, type] of types) {
      if (type === null) node.removeAttribute('type');
      else node.setAttribute('type', type);
    }
    types.clear();
    const styles = globalThis.__vzMaskedStyles ??= new Map();
    for (const [node, [hadStyle, properties]] of styles) {
      for (const [property, value, priority] of properties.slice().reverse()) {
        if (property === 'transition-property') getComputedStyle(node).opacity;
        if (value) node.style.setProperty(property, value, priority);
        else node.style.removeProperty(property);
      }
      if (!hadStyle && node.getAttribute('style') === '') node.removeAttribute('style');
    }
    styles.clear();
    if (!${Boolean(on)}) return '';
    const hide = (node) => {
      const property = ${Boolean(snapshot)} ? 'visibility' : 'opacity';
      if (!styles.has(node)) {
        styles.set(node, [
          node.hasAttribute('style'),
          ['transition-property', property].map((name) => [
            name,
            node.style.getPropertyValue(name),
            node.style.getPropertyPriority(name),
          ]),
        ]);
      }
      if (
        node.style.getPropertyValue('transition-property') !== 'none' ||
        node.style.getPropertyPriority('transition-property') !== 'important'
      ) {
        node.style.setProperty('transition-property', 'none', 'important');
      }
      const value = ${Boolean(snapshot)} ? 'hidden' : '0';
      if (
        node.style.getPropertyValue(property) !== value ||
        node.style.getPropertyPriority(property) !== 'important'
      ) {
        node.style.setProperty(property, value, 'important');
      }
    };
    const secrets = ${JSON.stringify(secrets)};
    const scan = ${Boolean(allFields)} || secrets.length > 0;
    let roots = [];
    const apply = () => {
      roots = [
        ...new Set([
          document,
          ...(scan ? globalThis.__vzRoots ?? [] : []),
          ...privateFields.map((node) => node.getRootNode()),
        ]),
      ];
      if (scan) {
        for (let index = 0; index < roots.length; index++) {
          for (const node of roots[index].querySelectorAll('*')) {
            if (node.shadowRoot) roots.push(node.shadowRoot);
          }
        }
      }
      const numbers = [...new Set(
        secrets
          .map((secret) => (typeof secret === 'string' && /^[0-9 -]+$/.test(secret) ? secret.replace(/[ -]/g, '') : ''))
          .filter((digits) => /^\\d{12,19}$/.test(digits))
      )];
      const matches = (value) =>
        typeof value === 'string' &&
        (secrets.some((secret) => secret.length > 0 && value.includes(secret)) ||
          numbers.some((secret) => value.replace(/\\D/g, '').includes(secret)));
      for (const root of roots) {
        const fields = privateFields.filter((node) => node.getRootNode() === root);
        for (const node of new Set([
          ...(scan ? root.querySelectorAll('input,textarea,select') : []),
          ...fields,
        ])) {
          if (
            !${Boolean(allFields)} &&
            !(fields.includes(node) && (node.value || node.textContent)) &&
            !matches(node.value)
          ) {
            continue;
          }
          if (${Boolean(snapshot)} && node.tagName === 'INPUT') {
            types.set(node, node.getAttribute('type'));
            node.setAttribute('type', 'password');
          } else {
            hide(node);
          }
        }
        if (secrets.length) {
          const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          while (walk.nextNode()) {
            if (matches(walk.currentNode.textContent) && walk.currentNode.parentElement) {
              hide(walk.currentNode.parentElement);
            }
          }
        }
      }
    };
    apply();
    if (!${Boolean(snapshot)}) {
      const observer = new MutationObserver(() => {
        observer.disconnect();
        apply();
        watch();
      });
      const watch = () =>
        roots.forEach((root) =>
          observer.observe(root, {
            subtree: true,
            childList: true,
            characterData: true,
            attributes: true,
          }),
        );
      watch();
      globalThis.__vzMaskObserver = observer;
    }
    return '';
  })()`;
}

export interface DevtoolsPrivateControllerOptions {
  onNavigationShift?: (newLoaderId: string, newOrigin: string) => void;
  fallbackCopySelection?: (signal?: AbortSignal) => Promise<string>;
}

export interface DevtoolsPrivateController {
  readonly worldName: string;
  getWorldCacheSize(): number;
  clearWorlds(): void;
  invalidateSession(sessionId?: string): void;
  getTopFrame(signal?: AbortSignal): Promise<PrivateFrameInfo | undefined>;
  document(signal?: AbortSignal): Promise<string>;
  getWorldId(sessionId: string | undefined, frameId: string, loaderId?: string, signal?: AbortSignal): Promise<number>;
  focused(signal?: AbortSignal): Promise<FocusedPrivateField | undefined>;
  blur(signal?: AbortSignal): Promise<void>;
  holding(signal?: AbortSignal): Promise<boolean>;
  mask(
    on: boolean,
    secrets?: readonly string[],
    allFields?: boolean,
    snapshot?: boolean,
    signal?: AbortSignal,
  ): Promise<void>;
  arm(
    field: FocusedPrivateField,
    expectedOrigin: string,
    privateValue?: boolean,
    signal?: AbortSignal,
    requirePasswordField?: boolean,
    requireOtpField?: boolean,
  ): Promise<string>;
  insert(
    field: FocusedPrivateField,
    expectedOrigin: string,
    text: string,
    signal?: AbortSignal,
    requirePasswordField?: boolean,
    requireOtpField?: boolean,
  ): Promise<boolean>;
  code(
    field: FocusedPrivateField,
    expectedOrigin: string,
    selector: string,
    value: string,
    signal?: AbortSignal,
  ): Promise<boolean>;
  choose(
    field: FocusedPrivateField,
    expectedOrigin: string,
    choices: readonly string[],
    signal?: AbortSignal,
  ): Promise<boolean>;
  scripted(mark?: boolean, signal?: AbortSignal): Promise<boolean>;
  copySelection(signal?: AbortSignal): Promise<string | undefined>;
}

export function createDevtoolsPrivateController(
  transport: DevtoolsPrivateTransport,
  options: DevtoolsPrivateControllerOptions = {},
): DevtoolsPrivateController {
  const worlds = new Map<string, CachedWorld>();
  let lastTopLoaderId: string | undefined;

  const sessionKey = (sessionId: string | undefined) => sessionId ?? "root";
  const allSessions = (): Array<string | undefined> => [
    undefined,
    ...(transport.listChildSessionIds?.() ?? []),
  ];

  const flattenFrameTree = (root: FrameTreeNode | undefined): PrivateFrameInfo[] => {
    const out: PrivateFrameInfo[] = [];
    const walk = (node: FrameTreeNode | undefined) => {
      if (!node?.frame) return;
      out.push(node.frame);
      for (const child of node.childFrames ?? []) walk(child);
    };
    walk(root);
    return out;
  };

  const getFrames = async (
    sessionId: string | undefined,
    signal?: AbortSignal,
  ): Promise<PrivateFrameInfo[]> => {
    const res = await transport.send<{ frameTree?: FrameTreeNode }>(
      "Page.getFrameTree",
      {},
      sessionId,
      5_000,
      signal,
    );
    const frames = flattenFrameTree(res?.frameTree);
    const sk = sessionKey(sessionId);

    // Flush any frame entry whose loaderId shifted on navigation (or upgraded from unknown).
    for (const frame of frames) {
      const key = `${sk}:${frame.id}`;
      const cached = worlds.get(key);
      if (cached && frame.loaderId && cached.loaderId !== frame.loaderId) {
        worlds.delete(key);
      }
    }

    if (sessionId === undefined && frames[0]) {
      const top = frames[0];
      if (lastTopLoaderId && top.loaderId && lastTopLoaderId !== top.loaderId) {
        worlds.clear();
        options.onNavigationShift?.(top.loaderId, top.securityOrigin ?? top.url ?? "");
      }
      if (top.loaderId) {
        lastTopLoaderId = top.loaderId;
      }
    }
    return frames;
  };

  const frameOriginOf = (frame: PrivateFrameInfo | undefined): string | null => {
    // Opaque sandboxed iframes report securityOrigin === "null" — never fall back to frame.url.
    if (typeof frame?.securityOrigin === "string" && frame.securityOrigin.trim().toLowerCase() === "null") {
      return null;
    }
    return normalizeExactOrigin(frame?.securityOrigin) ?? normalizeExactOrigin(frame?.url);
  };

  const getWorldId = async (
    sessionId: string | undefined,
    frameId: string,
    loaderId?: string,
    signal?: AbortSignal,
  ): Promise<number> => {
    const key = `${sessionKey(sessionId)}:${frameId}`;
    const known = worlds.get(key);
    if (known && (!loaderId || known.loaderId === loaderId)) {
      return known.contextId;
    }
    if (known) {
      worlds.delete(key);
    }
    const res = await transport.send<{ executionContextId?: number }>(
      "Page.createIsolatedWorld",
      { frameId, worldName: PRIVATE_WORLD_NAME },
      sessionId,
      5_000,
      signal,
    );
    const executionContextId = res?.executionContextId;
    if (typeof executionContextId !== "number" || !Number.isFinite(executionContextId)) {
      throw new Error("The browser isolated world could not be created.");
    }
    worlds.set(key, { contextId: executionContextId, loaderId: loaderId ?? "" });
    return executionContextId;
  };

  const evalInWorld = async (
    sessionId: string | undefined,
    contextId: number,
    expression: string,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const res = await transport.send<{
      result?: { value?: unknown };
      exceptionDetails?: unknown;
    }>(
      "Runtime.evaluate",
      { contextId, expression, returnByValue: true },
      sessionId,
      8_000,
      signal,
    );
    if (res?.exceptionDetails) {
      throw new Error("The private browser script check failed.");
    }
    return res?.result?.value;
  };

  const snapshotDocuments = async (signal?: AbortSignal): Promise<string> => {
    const state = await Promise.all(
      allSessions().map(async (sid) =>
        (await getFrames(sid, signal).catch(() => [])).map((f) => `${f.id}:${f.loaderId ?? ""}`),
      ),
    );
    return JSON.stringify(state);
  };

  const inspectFrames = async (
    expression: string,
    shadows: "document" | "focus" | undefined,
    strict: boolean,
    signal?: AbortSignal,
  ): Promise<
    Array<{
      origin: string;
      sessionId: string | undefined;
      frameId: string;
      loaderId: string;
      topOrigin: string;
      topLoaderId: string;
      contextId: number;
      value: unknown;
    }>
  > => {
    const results: Array<{
      origin: string;
      sessionId: string | undefined;
      frameId: string;
      loaderId: string;
      topOrigin: string;
      topLoaderId: string;
      contextId: number;
      value: unknown;
    }> = [];

    const topFrames = await getFrames(undefined, signal).catch((error) => {
      if (strict) throw error;
      return [] as PrivateFrameInfo[];
    });
    const topFrame = topFrames[0];
    const topOrigin = frameOriginOf(topFrame) ?? "";
    const topLoaderId = topFrame?.loaderId ?? "";

    const collectClosedRoots = (node: DomNode | undefined, frameId: string, out: Map<string, number[]>) => {
      if (!node) return;
      if (node.shadowRootType === "closed") {
        const list = out.get(frameId) ?? [];
        list.push(node.backendNodeId);
        out.set(frameId, list);
      }
      for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
        collectClosedRoots(child, frameId, out);
      }
      if (node.contentDocument) {
        collectClosedRoots(node.contentDocument, node.frameId ?? frameId, out);
      }
    };

    const sessions = allSessions();
    for (const sid of sessions) {
      const frames =
        sid === undefined
          ? topFrames
          : await getFrames(sid, signal).catch((error) => {
              if (strict) throw error;
              return [] as PrivateFrameInfo[];
            });
      const rootsByFrame = new Map<string, number[]>();

      if (shadows === "document" && frames.length > 0) {
        const docRes = await transport
          .send<{ root?: DomNode }>(
            "DOM.getDocument",
            { depth: -1, pierce: true },
            sid,
            8_000,
            signal,
          )
          .catch((error) => {
            if (strict) throw error;
            return null;
          });
        if (docRes?.root) {
          collectClosedRoots(docRes.root, frames[0]!.id, rootsByFrame);
        }
      }

      try {
        for (const frame of frames) {
          try {
            const contextId = await getWorldId(sid, frame.id, frame.loaderId, signal);
            if (shadows === "focus") {
              const focusRes = await transport.send<{ result?: { objectId?: string } }>(
                "Runtime.evaluate",
                {
                  contextId,
                  expression: `globalThis.__vzRoots = []; ${ACTIVE_ELEMENT_EXPR}`,
                  objectGroup: ROOTS_OBJECT_GROUP,
                },
                sid,
                5_000,
                signal,
              );
              if (focusRes?.result?.objectId) {
                const described = await transport.send<{ node?: DomNode }>(
                  "DOM.describeNode",
                  { objectId: focusRes.result.objectId, depth: -1, pierce: true },
                  sid,
                  5_000,
                  signal,
                );
                if (described?.node) {
                  collectClosedRoots(described.node, frame.id, rootsByFrame);
                }
              }
            }
            if (shadows) {
              const backendIds = rootsByFrame.get(frame.id) ?? [];
              if (backendIds.length > 0) {
                const resolvedArgs: Array<{ objectId: string }> = [];
                for (const backendNodeId of backendIds) {
                  const resolved = await transport
                    .send<{ object?: { objectId?: string } }>(
                      "DOM.resolveNode",
                      {
                        backendNodeId,
                        executionContextId: contextId,
                        objectGroup: ROOTS_OBJECT_GROUP,
                      },
                      sid,
                      5_000,
                      signal,
                    )
                    .catch(() => null);
                  if (resolved?.object?.objectId) {
                    resolvedArgs.push({ objectId: resolved.object.objectId });
                  }
                }
                if (resolvedArgs.length > 0) {
                  const callRes = await transport.send<{ exceptionDetails?: unknown }>(
                    "Runtime.callFunctionOn",
                    {
                      executionContextId: contextId,
                      functionDeclaration: "function(...roots) { globalThis.__vzRoots = roots; }",
                      arguments: resolvedArgs,
                    },
                    sid,
                    5_000,
                    signal,
                  );
                  if (callRes?.exceptionDetails) {
                    throw new Error("Could not attach closed shadow roots to isolated world.");
                  }
                } else if (shadows === "document") {
                  await evalInWorld(sid, contextId, "globalThis.__vzRoots = [];", signal);
                }
              } else if (shadows === "document") {
                await evalInWorld(sid, contextId, "globalThis.__vzRoots = [];", signal);
              }
            }
            results.push({
              origin: frameOriginOf(frame) ?? "",
              sessionId: sid,
              frameId: frame.id,
              loaderId: frame.loaderId ?? "",
              topOrigin,
              topLoaderId,
              contextId,
              value: await evalInWorld(sid, contextId, expression, signal),
            });
          } catch (error) {
            worlds.delete(`${sessionKey(sid)}:${frame.id}`);
            if (strict) throw error;
          }
        }
      } finally {
        if (shadows) {
          await transport
            .send("Runtime.releaseObjectGroup", { objectGroup: ROOTS_OBJECT_GROUP }, sid, 3_000)
            .catch(() => {});
        }
      }
    }

    if (strict && results.length === 0) {
      throw new Error("The browser inspector is unavailable.");
    }
    return results;
  };

  const everyFrame = async (
    expression: string,
    shadows?: "document" | "focus",
    strict = Boolean(shadows),
    signal?: AbortSignal,
  ) => {
    const before = await snapshotDocuments(signal);
    const first = await inspectFrames(expression, shadows, strict, signal).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const after = await snapshotDocuments(signal);
    if (after === before) {
      if (!first.ok) throw first.error;
      return first.value;
    }
    worlds.clear();
    return inspectFrames(expression, shadows, strict, signal);
  };

  /**
   * Asserts BOTH top-level document origin AND focused frame origin strictly equal
   * `expectedOrigin`, and asserts neither `topLoaderId` nor `frame.loaderId` shifted.
   */
  const assertOriginAndLoader = async (
    field: FocusedPrivateField,
    expectedOrigin: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    const normalizedExpected = normalizeExactOrigin(expectedOrigin);
    if (!normalizedExpected) {
      throw new BrowserActionError(
        "browser_target_changed",
        "Credential origin must be a valid HTTP(S) origin.",
      );
    }

    const topFrames = await getFrames(undefined, signal);
    const topFrame = topFrames[0];
    if (!topFrame) {
      throw new BrowserActionError("browser_target_changed", "Top-level document is unavailable.");
    }
    const topOrigin = frameOriginOf(topFrame);
    if (!topOrigin || topOrigin !== normalizedExpected) {
      throw new BrowserActionError(
        "browser_target_changed",
        `Top-level origin (${topOrigin ?? "opaque"}) does not match credential origin (${normalizedExpected}).`,
      );
    }
    if (field.topLoaderId && topFrame.loaderId && topFrame.loaderId !== field.topLoaderId) {
      worlds.clear();
      throw new BrowserActionError(
        "browser_target_changed",
        "Top-level document navigated before private entry finished.",
      );
    }

    const targetFrames = field.sessionId === undefined ? topFrames : await getFrames(field.sessionId, signal);
    const targetFrame = targetFrames.find((f) => f.id === field.frameId);
    if (!targetFrame) {
      worlds.delete(`${sessionKey(field.sessionId)}:${field.frameId}`);
      throw new BrowserActionError(
        "browser_target_changed",
        "Focused frame is no longer attached.",
      );
    }
    const focusedOrigin = frameOriginOf(targetFrame);
    if (!focusedOrigin || focusedOrigin !== normalizedExpected) {
      throw new BrowserActionError(
        "browser_target_changed",
        `Focused frame origin (${focusedOrigin ?? "opaque"}) does not match credential origin (${normalizedExpected}).`,
      );
    }
    if (field.loaderId && targetFrame.loaderId && targetFrame.loaderId !== field.loaderId) {
      worlds.delete(`${sessionKey(field.sessionId)}:${field.frameId}`);
      throw new BrowserActionError(
        "browser_target_changed",
        "Focused frame navigated before private entry finished.",
      );
    }
  };

  return {
    worldName: PRIVATE_WORLD_NAME,
    getWorldCacheSize: () => worlds.size,
    clearWorlds: () => worlds.clear(),
    invalidateSession: (sessionId?: string) => {
      const prefix = `${sessionKey(sessionId)}:`;
      for (const key of worlds.keys()) {
        if (key.startsWith(prefix)) worlds.delete(key);
      }
    },
    getTopFrame: async (signal?: AbortSignal) => (await getFrames(undefined, signal))[0],
    document: async (signal?: AbortSignal) => {
      const [main] = await getFrames(undefined, signal);
      if (!main?.loaderId) {
        throw new Error("The page document loaderId could not be identified.");
      }
      return main.loaderId;
    },
    getWorldId,
    async focused(signal?: AbortSignal): Promise<FocusedPrivateField | undefined> {
      const hits = (await everyFrame(buildFocusScript(), "focus", true, signal)).filter(
        (item) => typeof item.value === "string" && item.value.length > 0,
      );
      if (hits.length !== 1) return undefined;
      const hit = hits[0]!;
      return {
        origin: hit.origin,
        sessionId: hit.sessionId,
        frameId: hit.frameId,
        loaderId: hit.loaderId,
        topOrigin: hit.topOrigin,
        topLoaderId: hit.topLoaderId,
        contextId: hit.contextId,
        tagName: String(hit.value),
      };
    },
    async blur(signal?: AbortSignal): Promise<void> {
      await everyFrame(buildBlurScript(), undefined, false, signal);
    },
    async holding(signal?: AbortSignal): Promise<boolean> {
      const hits = await everyFrame(buildHoldingScript(), undefined, true, signal);
      return hits.some((item) => item.value === true);
    },
    async mask(
      on: boolean,
      secrets: readonly string[] = [],
      allFields = true,
      snapshot = false,
      signal?: AbortSignal,
    ): Promise<void> {
      await everyFrame(
        buildMaskScript(on, secrets, allFields, snapshot),
        on && (allFields || secrets.length > 0) ? "document" : undefined,
        true,
        signal,
      );
    },
    async arm(
      field: FocusedPrivateField,
      expectedOrigin: string,
      privateValue = true,
      signal?: AbortSignal,
      requirePasswordField = false,
      requireOtpField = false,
    ): Promise<string> {
      await assertOriginAndLoader(field, expectedOrigin, signal);
      try {
        const value = String(
          (await evalInWorld(
            field.sessionId,
            field.contextId,
            buildArmScript(privateValue, requirePasswordField, requireOtpField),
            signal,
          )) ?? "",
        );
        await assertOriginAndLoader(field, expectedOrigin, signal);
        return value;
      } catch (error) {
        worlds.delete(`${sessionKey(field.sessionId)}:${field.frameId}`);
        throw error;
      }
    },
    async insert(
      field: FocusedPrivateField,
      expectedOrigin: string,
      text: string,
      signal?: AbortSignal,
      requirePasswordField = false,
      requireOtpField = false,
    ): Promise<boolean> {
      await assertOriginAndLoader(field, expectedOrigin, signal);
      try {
        const ok =
          (await evalInWorld(
            field.sessionId,
            field.contextId,
            buildInsertScript(text, requirePasswordField, requireOtpField),
            signal,
          )) === true;
        await assertOriginAndLoader(field, expectedOrigin, signal);
        return ok;
      } catch (error) {
        worlds.delete(`${sessionKey(field.sessionId)}:${field.frameId}`);
        throw error;
      }
    },
    async code(
      field: FocusedPrivateField,
      expectedOrigin: string,
      selector: string,
      value: string,
      signal?: AbortSignal,
    ): Promise<boolean> {
      await assertOriginAndLoader(field, expectedOrigin, signal);
      try {
        const ok =
          (await evalInWorld(
            field.sessionId,
            field.contextId,
            buildCodeScript(selector, value),
            signal,
          )) === true;
        await assertOriginAndLoader(field, expectedOrigin, signal);
        return ok;
      } catch (error) {
        worlds.delete(`${sessionKey(field.sessionId)}:${field.frameId}`);
        throw error;
      }
    },
    async choose(
      field: FocusedPrivateField,
      expectedOrigin: string,
      choices: readonly string[],
      signal?: AbortSignal,
    ): Promise<boolean> {
      await assertOriginAndLoader(field, expectedOrigin, signal);
      try {
        const ok =
          (await evalInWorld(
            field.sessionId,
            field.contextId,
            buildChooseScript(choices),
            signal,
          )) === true;
        await assertOriginAndLoader(field, expectedOrigin, signal);
        return ok;
      } catch (error) {
        worlds.delete(`${sessionKey(field.sessionId)}:${field.frameId}`);
        throw error;
      }
    },
    async scripted(mark = false, signal?: AbortSignal): Promise<boolean> {
      const [main] = await getFrames(undefined, signal);
      if (!main) throw new Error("The browser document is unavailable.");
      const contextId = await getWorldId(undefined, main.id, main.loaderId, signal);
      return (
        (await evalInWorld(
          undefined,
          contextId,
          mark ? "(globalThis.__vzScripted = true)" : "Boolean(globalThis.__vzScripted)",
          signal,
        )) === true
      );
    },
    async copySelection(signal?: AbortSignal): Promise<string | undefined> {
      let browserContextId: string | undefined;
      let clipboardTouched = false;
      try {
        const created = await transport.send<{ browserContextId?: string }>(
          "Target.createBrowserContext",
          { disposeOnDetach: true },
          undefined,
          5_000,
          signal,
        );
        browserContextId = created?.browserContextId;
        if (!browserContextId) {
          throw new Error("Incognito browser context unavailable.");
        }
        const target = await transport.send<{ targetId?: string }>(
          "Target.createTarget",
          { url: "chrome://newtab/", browserContextId, background: true },
          undefined,
          5_000,
          signal,
        );
        if (!target?.targetId) {
          throw new Error("Trusted clipboard helper target unavailable.");
        }
        const attached = await transport.send<{ sessionId?: string }>(
          "Target.attachToTarget",
          { targetId: target.targetId, flatten: true },
          undefined,
          5_000,
          signal,
        );
        const trustedSession = attached?.sessionId;
        if (!trustedSession) {
          throw new Error("Trusted clipboard session unavailable.");
        }
        await transport.send(
          "Emulation.setFocusEmulationEnabled",
          { enabled: true },
          trustedSession,
          5_000,
          signal,
        );
        const trustedEvaluate = async (expression: string, cleanup = false) => {
          const res = await transport.send<{
            result?: { value?: unknown };
            exceptionDetails?: unknown;
          }>(
            "Runtime.evaluate",
            { expression, awaitPromise: true, returnByValue: true },
            trustedSession,
            5_000,
            cleanup ? undefined : signal,
          );
          if (res?.exceptionDetails) {
            throw new Error("The browser clipboard is unavailable.");
          }
          return res?.result?.value;
        };

        const origin = await trustedEvaluate("location.origin");
        if (origin !== "chrome://newtab" && origin !== "chrome://new-tab-page") {
          throw new Error("The browser clipboard helper origin is untrusted.");
        }
        await transport.send(
          "Browser.grantPermissions",
          {
            browserContextId,
            origin,
            permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
          },
          undefined,
          5_000,
          signal,
        );
        const modifier =
          (await trustedEvaluate("navigator.platform.startsWith('Mac')")) === true ? 4 : 2;
        const prepared = await trustedEvaluate(`(async () => {
          let previousItems;
          try {
            previousItems = await Promise.all((await navigator.clipboard.read()).map(async (item) => {
              if (!item.types.every((type) => ClipboardItem.supports(type))) {
                throw new Error('Unsupported clipboard data');
              }
              const entries = await Promise.all(item.types.map(async (type) => [type, await item.getType(type)]));
              return new ClipboardItem(Object.fromEntries(entries));
            }));
          } catch {}
          let previousText;
          try {
            previousText = await navigator.clipboard.readText();
          } catch (error) {
            if (error?.name !== 'NotFoundError') throw error;
            previousText = '';
          }
          const restorable = Boolean(previousItems?.length) &&
            (!previousText || previousItems.some((item) => item.types.includes('text/plain')));
          if (previousText && !restorable) throw new Error('Clipboard snapshot unavailable');
          const marker = restorable ? crypto.randomUUID() : null;
          globalThis.__vzClipboard = { previousText, previousItems, marker };
          return { mark: Boolean(marker), restorable };
        })()`);
        if (
          !prepared ||
          typeof prepared !== "object" ||
          !("mark" in prepared) ||
          typeof prepared.mark !== "boolean" ||
          !("restorable" in prepared) ||
          typeof prepared.restorable !== "boolean"
        ) {
          throw new Error("The browser clipboard is unavailable.");
        }
        let restore = prepared.restorable;
        clipboardTouched = true;
        try {
          if (prepared.mark) {
            if (
              (await trustedEvaluate(
                "navigator.clipboard.writeText(globalThis.__vzClipboard.marker).then(() => true)",
              )) !== true
            ) {
              throw new Error("The browser clipboard is unavailable.");
            }
          }
          const key = {
            key: "c",
            code: "KeyC",
            windowsVirtualKeyCode: 67,
            modifiers: modifier,
          };
          try {
            await transport.send(
              "Input.dispatchKeyEvent",
              { ...key, type: "keyDown", commands: ["copy"] },
              undefined,
              5_000,
              signal,
            );
          } finally {
            await transport.send(
              "Input.dispatchKeyEvent",
              { ...key, type: "keyUp" },
              undefined,
              5_000,
            );
          }
          const outcome = await trustedEvaluate(`(async () => {
            let text;
            try {
              text = await navigator.clipboard.readText();
            } catch (error) {
              if (error?.name !== 'NotFoundError') throw error;
              text = '';
            }
            const { previousText, marker } = globalThis.__vzClipboard;
            if (!text || (marker ? text === marker : text === previousText)) {
              return { status: 'unchanged' };
            }
            if (text.length > ${MAX_COPIED_SELECTION_BYTES}) return { status: 'too_large' };
            return { status: 'copied', text };
          })()`);
          if (!outcome || typeof outcome !== "object" || !("status" in outcome)) {
            throw new Error("The browser clipboard is unavailable.");
          }
          if (outcome.status === "too_large") {
            throw new Error("The copied text is too long.");
          }
          if (outcome.status === "unchanged") {
            if (!prepared.mark) restore = false;
            return undefined;
          }
          if (
            outcome.status !== "copied" ||
            !("text" in outcome) ||
            typeof outcome.text !== "string"
          ) {
            throw new Error("The browser clipboard is unavailable.");
          }
          signal?.throwIfAborted();
          return outcome.text;
        } finally {
          if (
            restore &&
            (await trustedEvaluate(
              "navigator.clipboard.write(globalThis.__vzClipboard.previousItems).then(() => true)",
              true,
            )) !== true
          ) {
            throw new Error("The browser clipboard could not be restored.");
          }
        }
      } catch (error) {
        if (!clipboardTouched && options.fallbackCopySelection) {
          return options.fallbackCopySelection(signal);
        }
        throw error;
      } finally {
        if (browserContextId) {
          await transport
            .send("Target.disposeBrowserContext", { browserContextId }, undefined, 5_000)
            .catch(() => {});
        }
      }
    },
  };
}
