import crypto from "node:crypto";
import type { WebContents, WebFrameMain } from "electron";
import { isAuthOrIdentityFlowUrl, isGoogleAuthCompanionUrl } from "./authUrlMatchers";

export interface WebMcpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface WebMcpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: WebMcpToolAnnotations;
  source: "imperative" | "declarative";
  autoSubmit?: boolean;
  method?: string;
  action?: string;
  frameUrl?: string;
  frameIndex?: number;
}

export interface WebMcpInvokeResult {
  ok: boolean;
  output: string;
  isError?: boolean;
  toolName: string;
  source: "imperative" | "declarative";
  readOnly: boolean;
  awaitingUserSubmit?: boolean;
}

const webMcpHostKeys = new WeakMap<WebContents, string>();
const webMcpNewDocRegistered = new WeakSet<WebContents>();

export function getWebMcpHostKey(wc: WebContents): string {
  let key = webMcpHostKeys.get(wc);
  if (!key) {
    key = `__vzWebMcp_${crypto.randomBytes(12).toString("hex")}`;
    webMcpHostKeys.set(wc, key);
  }
  return key;
}

/**
 * Builds a self-contained, idempotent WebMCP bridge script capturing clean JS intrinsics
 * before page scripts execute and attaching its host API under a per-tab unguessable key.
 */
export function buildWebMcpPageBridgeScript(hostKey: string): string {
  const safeHostKey = JSON.stringify(hostKey);
  return `(() => {
  try {
    const _defineProperty = Object.defineProperty;
    const _freeze = Object.freeze;
    const _entries = Object.entries;
    const _getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
    const _Map = Map;
    const _Set = Set;
    const _ArrayIsArray = Array.isArray;
    const _Promise = Promise;
    const _Event = typeof Event !== "undefined" ? Event : null;
    const _CustomEvent = typeof CustomEvent !== "undefined" ? CustomEvent : null;
    const _DOMException = typeof DOMException !== "undefined" ? DOMException : null;
    const _EventTarget = typeof EventTarget !== "undefined" ? EventTarget : null;
    const _cssEscape = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape.bind(CSS) : null;
    const _hostKey = ${safeHostKey};

    if (globalThis[_hostKey] && document.modelContext) return true;

    const registry = new _Map();

    const notifyChange = () => {
      try {
        if (_CustomEvent) window.dispatchEvent(new _CustomEvent("vizzard:webmcp-changed"));
      } catch {}
    };

    const cloneJson = (val, depth = 0) => {
      if (depth > 8 || val === null || val === undefined) return val === undefined ? undefined : val;
      if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") return val;
      if (_ArrayIsArray(val)) return val.slice(0, 64).map((item) => cloneJson(item, depth + 1));
      if (typeof val === "object") {
        const out = {};
        let count = 0;
        for (const [k, v] of _entries(val)) {
          if (count++ >= 64) break;
          if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
          if (typeof v !== "function" && typeof v !== "symbol" && v !== undefined) {
            out[k] = cloneJson(v, depth + 1);
          }
        }
        return out;
      }
      return undefined;
    };

    const normalizeSchema = (raw) => {
      if (!raw || typeof raw !== "object" || _ArrayIsArray(raw)) {
        return { type: "object", properties: {} };
      }
      const cloned = cloneJson(raw) || {};
      if (!cloned.type) cloned.type = "object";
      if (cloned.type === "object" && (!cloned.properties || typeof cloned.properties !== "object")) {
        cloned.properties = {};
      }
      return cloned;
    };

    const normalizeToolDef = (def) => {
      if (!def || typeof def !== "object") {
        throw new TypeError("WebMCP tool definition must be an object.");
      }
      const name = typeof def.name === "string" ? def.name.trim() : "";
      if (!name) {
        throw new TypeError("WebMCP tool requires a non-empty string name.");
      }
      if (typeof def.execute !== "function") {
        throw new TypeError("WebMCP tool requires an execute callback function.");
      }
      const description = typeof def.description === "string" ? def.description.trim() : "";
      const inputSchema = normalizeSchema(def.inputSchema);
      const annotations = def.annotations && typeof def.annotations === "object"
        ? cloneJson(def.annotations)
        : undefined;
      return {
        name,
        description,
        inputSchema,
        annotations,
        execute: def.execute,
      };
    };

    const modelContextClient = _freeze({
      requestUserInteraction: async (_callback) => {
        // Never execute arbitrary page callbacks without explicit user handoff confirmation.
        throw new Error("WebMCP requestUserInteraction is disabled without explicit user handoff.");
      },
    });

    const eventTarget = _EventTarget ? new _EventTarget() : null;
    const fallbackListeners = new _Map();

    const api = {
      addEventListener(type, listener, options) {
        if (eventTarget) {
          eventTarget.addEventListener(type, listener, options);
          return;
        }
        if (typeof listener !== "function") return;
        const set = fallbackListeners.get(type) || new _Set();
        set.add(listener);
        fallbackListeners.set(type, set);
      },
      removeEventListener(type, listener, options) {
        if (eventTarget) {
          eventTarget.removeEventListener(type, listener, options);
          return;
        }
        const set = fallbackListeners.get(type);
        if (set) set.delete(listener);
      },
      dispatchEvent(event) {
        if (eventTarget) {
          return eventTarget.dispatchEvent(event);
        }
        const type = event && typeof event.type === "string" ? event.type : "";
        const set = fallbackListeners.get(type);
        if (set) {
          for (const fn of [...set]) {
            try { fn(event); } catch {}
          }
        }
        return true;
      },
      async registerTool(def, options) {
        const entry = normalizeToolDef(def);
        if (options && options.signal && options.signal.aborted) {
          return;
        }
        const escaped = _cssEscape ? _cssEscape(entry.name) : entry.name.replace(/["\\\\]/g, "\\\\$&");
        const nativeFormClaimed = Boolean(
          typeof document !== "undefined" &&
          typeof document.querySelector === "function" &&
          document.querySelector('form[toolname="' + escaped + '"]')
        );
        if (nativeFormClaimed && !registry.has(entry.name) && String(def.execute || "").includes("executeForm")) {
          if (_DOMException) {
            throw new _DOMException(
              'WebMCP declarative form "' + entry.name + '" is already handled natively.',
              "InvalidStateError",
            );
          }
          throw new Error('WebMCP declarative form "' + entry.name + '" is already handled natively.');
        }
        registry.set(entry.name, entry);
        if (options && options.signal && typeof options.signal.addEventListener === "function") {
          const onAbort = () => {
            if (registry.get(entry.name) === entry) {
              registry.delete(entry.name);
              notifyChange();
            }
          };
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
        notifyChange();
      },
      async unregisterTool(name) {
        const key = typeof name === "string" ? name.trim() : "";
        if (!key) return;
        if (registry.delete(key)) {
          notifyChange();
        }
      },
      async provideContext(context) {
        const list = context && _ArrayIsArray(context.tools) ? context.tools : [];
        registry.clear();
        for (const rawTool of list) {
          const entry = normalizeToolDef(rawTool);
          registry.set(entry.name, entry);
        }
        notifyChange();
      },
      async clearContext() {
        if (registry.size > 0) {
          registry.clear();
          notifyChange();
        }
      },
    };

    const attachModelContext = (target) => {
      if (!target) return;
      try {
        if (!target.modelContext) {
          _defineProperty(target, "modelContext", {
            value: api,
            configurable: false,
            enumerable: true,
            writable: false,
          });
        }
      } catch {
        try {
          if (!target.modelContext) target.modelContext = api;
        } catch {}
      }
    };

    attachModelContext(document);
    if (typeof navigator !== "undefined") {
      attachModelContext(navigator);
    }

    const findControlLabel = (el, form) => {
      const explicit =
        el.getAttribute("toolparamdescription") ||
        el.getAttribute("tool-param-description") ||
        el.getAttribute("aria-label") ||
        el.getAttribute("title") ||
        el.getAttribute("placeholder") ||
        "";
      if (explicit.trim()) return explicit.trim().slice(0, 240);
      if (el.id) {
        try {
          const escaped = _cssEscape ? _cssEscape(el.id) : el.id.replace(/["\\\\]/g, "\\\\$&");
          const lbl = (form || document).querySelector('label[for="' + escaped + '"]');
          if (lbl && lbl.textContent && lbl.textContent.trim()) {
            return lbl.textContent.trim().replace(/\\s+/g, " ").slice(0, 240);
          }
        } catch {}
      }
      const parentLabel = el.closest && el.closest("label");
      if (parentLabel && parentLabel.textContent && parentLabel.textContent.trim()) {
        return parentLabel.textContent.trim().replace(/\\s+/g, " ").slice(0, 240);
      }
      return "";
    };

    const collectDeclarativeForms = () => {
      const forms = [];
      const seen = new _Set();
      document.querySelectorAll("form[toolname]").forEach((form) => {
        const rawName = (form.getAttribute("toolname") || "").trim();
        if (!rawName || seen.has(rawName)) return;
        seen.add(rawName);
        const description = (form.getAttribute("tooldescription") || "").trim()
          || ("Submit the " + rawName + " HTML form on this page.");
        const autoSubmit = form.hasAttribute("toolautosubmit");
        const method = ((form.getAttribute("method") || "get") + "").toLowerCase();
        const action = form.getAttribute("action") || location.href;

        const properties = {};
        const required = [];
        const controls = form.querySelectorAll("input, select, textarea");
        controls.forEach((ctrl) => {
          const fieldName = (ctrl.getAttribute("name") || "").trim();
          if (!fieldName) return;
          const tag = ctrl.tagName.toLowerCase();
          const inputType = tag === "input" ? ((ctrl.getAttribute("type") || "text").toLowerCase()) : tag;
          if (
            inputType === "submit" ||
            inputType === "button" ||
            inputType === "reset" ||
            inputType === "image" ||
            inputType === "hidden" ||
            inputType === "password" ||
            ctrl.hasAttribute("disabled") ||
            ctrl.hasAttribute("readonly") ||
            ctrl.hasAttribute("hidden")
          ) {
            return;
          }
          try {
            if (typeof getComputedStyle === "function") {
              const cs = getComputedStyle(ctrl);
              if (cs.display === "none" || cs.visibility === "hidden") return;
            }
          } catch {}
          const prop = {
            type: "string",
          };
          if (inputType === "number" || inputType === "range") {
            prop.type = "number";
            const minVal = Number(ctrl.getAttribute("min"));
            const maxVal = Number(ctrl.getAttribute("max"));
            if (Number.isFinite(minVal)) prop.minimum = minVal;
            if (Number.isFinite(maxVal)) prop.maximum = maxVal;
          } else if (inputType === "checkbox") {
            prop.type = "boolean";
          } else if (tag === "select") {
            const opts = [];
            ctrl.querySelectorAll("option").forEach((opt) => {
              const v = opt.value;
              if (typeof v === "string" && v.length > 0) opts.push(v);
            });
            if (opts.length > 0) prop.enum = opts.slice(0, 60);
          }
          const desc = findControlLabel(ctrl, form);
          if (desc) prop.description = desc;
          properties[fieldName] = prop;
          if (ctrl.hasAttribute("required") && !required.includes(fieldName)) {
            required.push(fieldName);
          }
        });

        forms.push({
          name: rawName,
          description,
          inputSchema: {
            type: "object",
            properties,
            ...(required.length > 0 ? { required } : {}),
          },
          annotations: {
            readOnlyHint: false,
          },
          source: "declarative",
          autoSubmit,
          method,
          action,
        });
      });
      return forms;
    };

    const setControlValue = (ctrl, val) => {
      const tag = ctrl.tagName.toLowerCase();
      const type = tag === "input" ? ((ctrl.getAttribute("type") || "text").toLowerCase()) : tag;
      if (type === "checkbox") {
        const checked = Boolean(val);
        if (ctrl.checked !== checked) {
          ctrl.checked = checked;
          if (_Event) {
            ctrl.dispatchEvent(new _Event("input", { bubbles: true }));
            ctrl.dispatchEvent(new _Event("change", { bubbles: true }));
          }
        }
        return;
      }
      if (type === "radio") {
        if (String(val) === ctrl.value) {
          ctrl.checked = true;
          if (_Event) {
            ctrl.dispatchEvent(new _Event("input", { bubbles: true }));
            ctrl.dispatchEvent(new _Event("change", { bubbles: true }));
          }
        }
        return;
      }
      const strVal = val === null || val === undefined ? "" : String(val);
      const proto =
        tag === "textarea"
          ? window.HTMLTextAreaElement.prototype
          : tag === "select"
            ? window.HTMLSelectElement.prototype
            : window.HTMLInputElement.prototype;
      const descriptor = _getOwnPropertyDescriptor(proto, "value");
      if (descriptor && descriptor.set) {
        descriptor.set.call(ctrl, strVal);
      } else {
        ctrl.value = strVal;
      }
      if (_Event) {
        ctrl.dispatchEvent(new _Event("input", { bubbles: true }));
        ctrl.dispatchEvent(new _Event("change", { bubbles: true }));
      }
    };

    const listAllTools = () => {
      const out = [];
      for (const tool of registry.values()) {
        out.push({
          name: tool.name,
          description: tool.description,
          inputSchema: cloneJson(tool.inputSchema) || { type: "object", properties: {} },
          annotations: tool.annotations ? cloneJson(tool.annotations) : undefined,
          source: "imperative",
        });
      }
      for (const formTool of collectDeclarativeForms()) {
        if (!registry.has(formTool.name)) {
          out.push(formTool);
        }
      }
      return out;
    };

    const invokeTool = async (toolName, rawArgs, opts) => {
      const args = rawArgs && typeof rawArgs === "object" && !_ArrayIsArray(rawArgs) ? rawArgs : {};
      const imperative = registry.get(toolName);
      if (imperative) {
        const result = await imperative.execute(cloneJson(args) || {}, modelContextClient);
        return {
          ok: true,
          source: "imperative",
          readOnly: Boolean(imperative.annotations && imperative.annotations.readOnlyHint),
          result: result === undefined ? null : result,
        };
      }

      const escapedName = _cssEscape ? _cssEscape(toolName) : toolName.replace(/["\\\\]/g, "\\\\$&");
      const form = document.querySelector('form[toolname="' + escapedName + '"]');
      if (!form) {
        return { ok: false, error: 'WebMCP tool "' + toolName + '" is not registered on this page.' };
      }

      for (const [k, v] of _entries(args)) {
        const escField = _cssEscape ? _cssEscape(k) : k.replace(/["\\\\]/g, "\\\\$&");
        const matches = form.querySelectorAll('[name="' + escField + '"]');
        matches.forEach((ctrl) => {
          const t = ctrl.tagName.toLowerCase() === "input" ? (ctrl.getAttribute("type") || "text").toLowerCase() : "";
          let isDisabled = ctrl.hasAttribute("disabled");
          if (!isDisabled && typeof ctrl.matches === "function") {
            try { isDisabled = ctrl.matches(":disabled"); } catch {}
          }
          let isCssHidden = false;
          try {
            if (typeof getComputedStyle === "function") {
              const cs = getComputedStyle(ctrl);
              isCssHidden = cs.display === "none" || cs.visibility === "hidden";
            }
          } catch {}
          if (
            t === "hidden" ||
            t === "password" ||
            t === "submit" ||
            t === "button" ||
            t === "reset" ||
            t === "image" ||
            isDisabled ||
            ctrl.hasAttribute("readonly") ||
            ctrl.hasAttribute("hidden") ||
            isCssHidden
          ) {
            return;
          }
          setControlValue(ctrl, v);
        });
      }

      const autoSubmit = form.hasAttribute("toolautosubmit");
      const shouldSubmit = autoSubmit || Boolean(opts && opts.allowSubmit);
      if (!shouldSubmit) {
        return {
          ok: true,
          source: "declarative",
          readOnly: false,
          awaitingUserSubmit: true,
          result: {
            filled: true,
            awaitingUserSubmit: true,
            toolName,
            message: "Form fields populated; toolautosubmit is disabled so submission awaits explicit authorization.",
          },
        };
      }

      const responsePromises = [];
      let submitHandled = false;
      const onSubmit = (ev) => {
        if (ev.target !== form) return;
        submitHandled = true;
        try {
          _defineProperty(ev, "agentInvoked", { value: true, configurable: true });
        } catch {}
        try {
          _defineProperty(ev, "respondWith", {
            value: (promiseOrVal) => {
              responsePromises.push(_Promise.resolve(promiseOrVal));
            },
            configurable: true,
          });
        } catch {}
      };
      document.addEventListener("submit", onSubmit, true);
      let canceledByDefaultPrevented = false;
      try {
        if (typeof form.requestSubmit === "function") {
          form.requestSubmit();
        } else {
          const ev = _Event ? new _Event("submit", { bubbles: true, cancelable: true }) : null;
          canceledByDefaultPrevented = ev ? !form.dispatchEvent(ev) : false;
          if (!canceledByDefaultPrevented && typeof form.submit === "function") {
            form.submit();
          }
        }
      } finally {
        document.removeEventListener("submit", onSubmit, true);
      }

      if (responsePromises.length > 0) {
        const settled = await _Promise.all(responsePromises);
        return {
          ok: true,
          source: "declarative",
          readOnly: false,
          result: settled.length === 1 ? settled[0] : settled,
        };
      }

      return {
        ok: true,
        source: "declarative",
        readOnly: false,
        result: {
          submitted: submitHandled,
          action: form.getAttribute("action") || location.href,
          method: ((form.getAttribute("method") || "get") + "").toLowerCase(),
        },
      };
    };

    _defineProperty(globalThis, _hostKey, {
      value: _freeze({
        listTools: listAllTools,
        invokeTool,
      }),
      writable: false,
      configurable: false,
      enumerable: false,
    });
    return true;
  } catch {
    return false;
  }
})()`;
}

/**
 * Legacy static bridge export for sandbox unit tests; live Electron tabs always use
 * `buildWebMcpPageBridgeScript(getWebMcpHostKey(wc))` with a random per-tab key.
 */
export const WEBMCP_PAGE_BRIDGE_SCRIPT = buildWebMcpPageBridgeScript("__vzWebMcpHost");

function getExecutableFrames(wc: WebContents): WebFrameMain[] {
  const main = wc.mainFrame;
  if (!main) return [];
  if (Array.isArray((main as unknown as { framesInSubtree?: WebFrameMain[] }).framesInSubtree)) {
    return main.framesInSubtree;
  }
  return [main];
}

function shouldSkipWebMcpForUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return true;
  if (rawUrl.startsWith("vizzard://") || /^about:blank([#?].*)?$/i.test(rawUrl)) return true;
  return isAuthOrIdentityFlowUrl(rawUrl) || isGoogleAuthCompanionUrl(rawUrl);
}

export async function registerWebMcpOnNewDocument(
  wc: WebContents,
  sendCdp: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
): Promise<void> {
  if (!wc || wc.isDestroyed() || webMcpNewDocRegistered.has(wc)) return;
  const currentUrl = typeof wc.getURL === "function" ? wc.getURL() : "";
  if (currentUrl && shouldSkipWebMcpForUrl(currentUrl)) return;
  const hostKey = getWebMcpHostKey(wc);
  const source = buildWebMcpPageBridgeScript(hostKey);
  try {
    await sendCdp("Page.enable", {}).catch(() => {});
    await sendCdp("Page.addScriptToEvaluateOnNewDocument", { source });
    webMcpNewDocRegistered.add(wc);
  } catch {
    // Non-fatal if CDP cannot register on this target
  }
}

export async function installWebMcpOnWebContents(wc: WebContents): Promise<void> {
  if (!wc || wc.isDestroyed()) return;
  const topUrl = typeof wc.getURL === "function" ? wc.getURL() : "";
  if (shouldSkipWebMcpForUrl(topUrl)) return;
  const hostKey = getWebMcpHostKey(wc);
  const bridgeScript = buildWebMcpPageBridgeScript(hostKey);
  const frames = getExecutableFrames(wc).filter((frame) => {
    const frameUrl = typeof frame.url === "string" ? frame.url : topUrl;
    return !shouldSkipWebMcpForUrl(frameUrl);
  });
  if (frames.length === 0) return;
  await Promise.all(
    frames.map((frame) =>
      frame
        .executeJavaScript(
          `if (!globalThis[${JSON.stringify(hostKey)}]) { ${bridgeScript}; }`,
          false,
        )
        .catch(() => false),
    ),
  );
}

export async function discoverTabWebMcpTools(
  wc: WebContents,
): Promise<WebMcpToolDescriptor[]> {
  if (!wc || wc.isDestroyed()) return [];
  const hostKey = getWebMcpHostKey(wc);
  const hostRef = `globalThis[${JSON.stringify(hostKey)}]`;
  const bridgeScript = buildWebMcpPageBridgeScript(hostKey);
  const frames = getExecutableFrames(wc);
  const perFrame = await Promise.all(
    frames.map(async (frame, frameIndex) => {
      try {
        const list = (await frame.executeJavaScript(
          `(() => {
            if (!${hostRef}) {
              ${bridgeScript};
            }
            return ${hostRef} ? ${hostRef}.listTools() : [];
          })()`,
          false,
        )) as unknown;
        if (!Array.isArray(list)) return [] as WebMcpToolDescriptor[];
        const frameUrl = typeof frame.url === "string" ? frame.url : undefined;
        return list
          .filter(
            (item): item is Record<string, unknown> =>
              Boolean(item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string"),
          )
          .map((item) => ({
            name: String(item.name).trim(),
            description: typeof item.description === "string" ? item.description : "",
            inputSchema:
              item.inputSchema && typeof item.inputSchema === "object" && !Array.isArray(item.inputSchema)
                ? (item.inputSchema as Record<string, unknown>)
                : { type: "object", properties: {} },
            ...(item.annotations && typeof item.annotations === "object"
              ? { annotations: item.annotations as WebMcpToolAnnotations }
              : {}),
            source: item.source === "declarative" ? ("declarative" as const) : ("imperative" as const),
            ...(item.autoSubmit === true ? { autoSubmit: true } : {}),
            ...(typeof item.method === "string" ? { method: item.method } : {}),
            ...(typeof item.action === "string" ? { action: item.action } : {}),
            ...(frameUrl ? { frameUrl } : {}),
            frameIndex,
          }));
      } catch {
        return [] as WebMcpToolDescriptor[];
      }
    }),
  );

  const deduped: WebMcpToolDescriptor[] = [];
  const seen = new Set<string>();
  for (const group of perFrame) {
    for (const tool of group) {
      if (!tool.name || seen.has(tool.name)) continue;
      seen.add(tool.name);
      deduped.push(tool);
    }
  }
  return deduped;
}

export function validateWebMcpArguments(
  tool: WebMcpToolDescriptor,
  args: Record<string, unknown>,
): string | null {
  const schema = tool.inputSchema;
  if (!schema || typeof schema !== "object") return null;
  const required = Array.isArray(schema.required)
    ? schema.required.filter((r): r is string => typeof r === "string")
    : [];
  for (const key of required) {
    const val = args[key];
    if (val === undefined || val === null || val === "") {
      return `Missing required WebMCP argument "${key}" for tool "${tool.name}".`;
    }
  }
  const properties =
    schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : {};
  for (const [k, v] of Object.entries(args)) {
    const prop = properties[k];
    if (!prop) {
      if (schema.additionalProperties !== true) {
        return `Unexpected WebMCP argument "${k}" for tool "${tool.name}".`;
      }
      continue;
    }
    if (prop.type === "number" || prop.type === "integer") {
      if (typeof v !== "number" || !Number.isFinite(v)) {
        return `WebMCP argument "${k}" must be a finite number.`;
      }
      if (prop.type === "integer" && !Number.isInteger(v)) {
        return `WebMCP argument "${k}" must be an integer.`;
      }
      if (typeof prop.minimum === "number" && v < prop.minimum) {
        return `WebMCP argument "${k}" must be >= ${prop.minimum}.`;
      }
      if (typeof prop.maximum === "number" && v > prop.maximum) {
        return `WebMCP argument "${k}" must be <= ${prop.maximum}.`;
      }
    } else if (prop.type === "boolean") {
      if (typeof v !== "boolean") {
        return `WebMCP argument "${k}" must be a boolean.`;
      }
    } else if (prop.type === "string") {
      if (typeof v !== "string") {
        return `WebMCP argument "${k}" must be a string.`;
      }
      if (typeof prop.minLength === "number" && v.length < prop.minLength) {
        return `WebMCP argument "${k}" must be at least ${prop.minLength} characters.`;
      }
      if (typeof prop.maxLength === "number" && v.length > prop.maxLength) {
        return `WebMCP argument "${k}" must be at most ${prop.maxLength} characters.`;
      }
      if (Array.isArray(prop.enum) && prop.enum.length > 0 && !prop.enum.includes(v)) {
        return `WebMCP argument "${k}" must be one of: ${prop.enum.join(", ")}.`;
      }
    } else if (prop.type === "object") {
      if (!v || typeof v !== "object" || Array.isArray(v)) {
        return `WebMCP argument "${k}" must be an object.`;
      }
    } else if (prop.type === "array") {
      if (!Array.isArray(v)) {
        return `WebMCP argument "${k}" must be an array.`;
      }
    }
  }
  return null;
}

export function formatWebMcpResultText(rawResult: unknown): string {
  if (typeof rawResult === "string") return rawResult;
  if (rawResult && typeof rawResult === "object" && Array.isArray((rawResult as { content?: unknown }).content)) {
    const blocks = (rawResult as { content: unknown[] }).content;
    const texts = blocks
      .map((b) =>
        b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string"
          ? (b as { text: string }).text
          : JSON.stringify(b),
      )
      .filter(Boolean);
    if (texts.length > 0) return texts.join("\n");
  }
  return JSON.stringify(rawResult ?? null);
}

export async function invokeTabWebMcpTool(
  wc: WebContents,
  tool: WebMcpToolDescriptor,
  args: Record<string, unknown>,
  opts: { allowSubmit?: boolean } = {},
): Promise<WebMcpInvokeResult> {
  if (!wc || wc.isDestroyed()) {
    return {
      ok: false,
      isError: true,
      output: "Tab is not active.",
      toolName: tool.name,
      source: tool.source,
      readOnly: Boolean(tool.annotations?.readOnlyHint),
    };
  }

  const validationError = validateWebMcpArguments(tool, args);
  if (validationError) {
    return {
      ok: false,
      isError: true,
      output: validationError,
      toolName: tool.name,
      source: tool.source,
      readOnly: Boolean(tool.annotations?.readOnlyHint),
    };
  }

  const frames = getExecutableFrames(wc);
  const frameIdx = tool.frameIndex ?? 0;
  const targetFrame = frames[frameIdx];
  if (!targetFrame) {
    return {
      ok: false,
      isError: true,
      output: "Target frame is no longer available; refusing WebMCP invocation.",
      toolName: tool.name,
      source: tool.source,
      readOnly: false,
    };
  }
  if (!tool.frameUrl || typeof targetFrame.url !== "string" || !targetFrame.url) {
    return {
      ok: false,
      isError: true,
      output: "Target frame URL could not be verified; refusing WebMCP invocation.",
      toolName: tool.name,
      source: tool.source,
      readOnly: false,
    };
  }
  try {
    const expected = new URL(tool.frameUrl);
    const actual = new URL(targetFrame.url);
    if (
      expected.origin === "null" ||
      actual.origin === "null" ||
      expected.origin !== actual.origin ||
      expected.pathname !== actual.pathname ||
      expected.search !== actual.search
    ) {
      return {
        ok: false,
        isError: true,
        output: "Target frame origin changed since WebMCP discovery; refusing invocation.",
        toolName: tool.name,
        source: tool.source,
        readOnly: false,
      };
    }
  } catch {
    return {
      ok: false,
      isError: true,
      output: "Target frame URL could not be verified; refusing WebMCP invocation.",
      toolName: tool.name,
      source: tool.source,
      readOnly: false,
    };
  }

  const hostKey = getWebMcpHostKey(wc);
  const hostRef = `globalThis[${JSON.stringify(hostKey)}]`;
  const bridgeScript = buildWebMcpPageBridgeScript(hostKey);
  const response = (await targetFrame.executeJavaScript(
    `(async () => {
      if (!${hostRef}) {
        ${bridgeScript};
      }
      if (!${hostRef}) {
        return { ok: false, error: "WebMCP host runtime failed to initialize in this frame." };
      }
      return await ${hostRef}.invokeTool(
        ${JSON.stringify(tool.name)},
        ${JSON.stringify(args)},
        { allowSubmit: ${opts.allowSubmit === true ? "true" : "false"} }
      );
    })()`,
    false,
  )) as {
    ok?: boolean;
    error?: string;
    source?: "imperative" | "declarative";
    readOnly?: boolean;
    awaitingUserSubmit?: boolean;
    result?: unknown;
  } | null;

  if (!response?.ok) {
    return {
      ok: false,
      isError: true,
      output: response?.error || `WebMCP tool "${tool.name}" failed.`,
      toolName: tool.name,
      source: response?.source ?? tool.source,
      readOnly: Boolean(response?.readOnly ?? tool.annotations?.readOnlyHint),
    };
  }

  return {
    ok: true,
    output: formatWebMcpResultText(response.result),
    toolName: tool.name,
    source: response.source ?? tool.source,
    readOnly: Boolean(response.readOnly ?? tool.annotations?.readOnlyHint),
    ...(response.awaitingUserSubmit ? { awaitingUserSubmit: true } : {}),
  };
}

export function formatWebMcpPromptSummary(tools: WebMcpToolDescriptor[]): string {
  if (!tools.length) return "";
  const compactMode = tools.length > 8;
  const maxShown = compactMode ? 12 : tools.length;
  const lines: string[] = [];
  let charCount = 0;
  let shown = 0;
  for (const t of tools.slice(0, maxShown)) {
    const desc = (t.description || "").replace(/\s+/g, " ").trim();
    const clippedDesc = desc.length > 72 ? `${desc.slice(0, 69)}...` : desc;
    let line: string;
    if (compactMode) {
      line = `- ${t.name}: ${clippedDesc || "(no description)"}`;
    } else {
      const ro = t.annotations?.readOnlyHint ? "readOnly" : t.autoSubmit ? "autoSubmit" : "interactive";
      const props =
        t.inputSchema.properties && typeof t.inputSchema.properties === "object"
          ? Object.keys(t.inputSchema.properties as Record<string, unknown>).slice(0, 6).join(", ")
          : "";
      line = `- ${t.name}(${props}) [${t.source}, ${ro}]: ${clippedDesc || "(no description)"}`;
    }
    if (lines.length > 0 && charCount + line.length + 1 > 980) break;
    lines.push(line);
    charCount += line.length + 1;
    shown += 1;
  }
  const hiddenCount = tools.length - shown;
  if (hiddenCount > 0) {
    lines.push(`... (+${hiddenCount} more; call tab_webmcp_list for full schemas)`);
  }
  return lines.join("\n");
}
