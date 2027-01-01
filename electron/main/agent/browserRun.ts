import { spawn, type ChildProcessByStdio } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { BrowserTargetChangedError } from "../browser/cdpSession";

export const MAX_BROWSER_RUN_STEPS = 20;
export const BROWSER_RUN_TIMEOUT_MS = 60_000;
export const BROWSER_RUN_MAX_OUTPUT_CHARS = 40_000;
export const BROWSER_RUN_MAX_CONSOLE_LOGS = 100;

export const BROWSER_RUN_PAGE_METHODS = [
  "open",
  "snapshot",
  "click",
  "fill",
  "type",
  "press",
  "select",
  "check",
  "uncheck",
  "hover",
  "drag",
  "scroll",
  "scrollUntil",
  "back",
  "forward",
  "reload",
  "wait",
  "evaluate",
  "tabList",
  "tabSwitch",
  "acceptDialog",
  "dismissDialog",
  "screenshot",
] as const;

export type BrowserRunMethodName = (typeof BROWSER_RUN_PAGE_METHODS)[number];

export class BrowserScriptWritesError extends Error {
  readonly code = "browser_script_writes";
  constructor(message = "browser_script_writes: Script modified page state during read-only probe.") {
    super(message);
    this.name = "BrowserScriptWritesError";
  }
}

export class BrowserLockedError extends Error {
  readonly code = "browser_locked";
  constructor(message = "browser_locked: Sealed or private browser surface is active.") {
    super(message);
    this.name = "BrowserLockedError";
  }
}

export interface BrowserRunAction {
  action:
    | "open"
    | "snapshot"
    | "click"
    | "fill"
    | "type"
    | "press"
    | "select"
    | "check"
    | "uncheck"
    | "hover"
    | "drag"
    | "interact"
    | "upload"
    | "scroll"
    | "scrollUntil"
    | "back"
    | "forward"
    | "reload"
    | "wait"
    | "evaluate"
    | "tab_list"
    | "tab_switch"
    | "accept_dialog"
    | "dismiss_dialog";
  url?: string;
  selector?: string;
  role?: string;
  name?: string;
  index?: number;
  targetSelector?: string;
  text?: string;
  key?: string;
  option?: string;
  script?: string;
  tabId?: string;
  x?: number;
  y?: number;
  deltaX?: number;
  deltaY?: number;
  dragByX?: number;
  dragByY?: number;
  toX?: number;
  toY?: number;
  toPercent?: number;
  gesture?: string;
  targetKind?: "element" | "scrollbar" | "slider";
  axis?: "vertical" | "horizontal";
  holdMs?: number;
  matchText?: string;
  extractUntilText?: string;
  maxScrolls?: number;
  useScrollbarDrag?: boolean;
  offset?: number;
  full?: boolean;
  waitMs?: number;
  load?: "load" | "domcontentloaded" | "networkidle";
  readOnly?: boolean;
}

export interface BrowserRunObservation {
  url: string;
  text: string;
  unmet?: boolean;
}

export interface BrowserRunActResult {
  page: BrowserRunObservation;
  choice?: string;
}

export interface BrowserRunHandlers {
  signal: AbortSignal;
  isSealed?: () => boolean;
  act(
    step: BrowserRunAction,
    started?: () => void,
    options?: { observe?: boolean; signal?: AbortSignal },
  ): Promise<BrowserRunActResult | { output: unknown }>;
  record?(
    step: { action: string; text?: string; key?: string },
    page: BrowserRunObservation,
    choice?: string,
  ): void;
  format(page: BrowserRunObservation, full?: boolean): string;
  screenshot(signal?: AbortSignal): Promise<Buffer | undefined>;
}

export interface BrowserRunOptions {
  maxSteps?: number;
  timeoutMs?: number;
  maxOutputChars?: number;
  runner?: "auto" | "electron-renderer" | "node-child";
}

export interface BrowserRunPauseReport {
  paused: true;
  steps: string;
  stopped: string;
  result: unknown;
}

export interface BrowserRunImageResult {
  text: string;
  screenshotBase64: string;
  mimeType: "image/png" | "image/jpeg";
}

interface ApprovalPause {
  stepIndex: number;
  action: string;
  output: unknown;
}

interface WorkerRequest {
  type: "call";
  id: number;
  method: string;
  args: unknown[];
}

interface WorkerDone {
  type: "done";
  result: string;
  hasResult: boolean;
  logs: string[];
}

interface WorkerError {
  type: "error";
  message: string;
  logs: string[];
}

type WorkerMessage = WorkerRequest | WorkerDone | WorkerError;

/**
 * Classifies whether a browser step can commit external/application state transitions
 * and must pass Trust confirmation before execution (`type` commits ONLY when Enter/\r/\n present).
 */
export function stepCommitsState(step: Pick<BrowserRunAction, "action"> & Partial<BrowserRunAction>): boolean {
  switch (step.action) {
    case "click":
    case "press":
    case "select":
    case "check":
    case "uncheck":
    case "drag":
    case "interact":
    case "upload":
    case "accept_dialog":
      return true;
    case "type":
      return typeof step.text === "string" && /[\r\n]/.test(step.text);
    default:
      return false;
  }
}

const SANDBOX_WORKER_SOURCE = `'use strict';
const { createContext, Script } = require('node:vm');
const readline = require('node:readline');
const net = require('node:net');
const tls = require('node:tls');
const http = require('node:http');
const https = require('node:https');
const dgram = require('node:dgram');
const dns = require('node:dns');

const networkBlocked = () => {
  throw new Error('Network access is disabled inside tab_run.');
};
net.Socket.prototype.connect = networkBlocked;
net.connect = networkBlocked;
net.createConnection = networkBlocked;
tls.connect = networkBlocked;
http.request = networkBlocked;
http.get = networkBlocked;
https.request = networkBlocked;
https.get = networkBlocked;
dgram.createSocket = networkBlocked;
dns.lookup = networkBlocked;
dns.resolve = networkBlocked;
if (dns.promises) {
  dns.promises.lookup = networkBlocked;
  dns.promises.resolve = networkBlocked;
}
Object.defineProperty(globalThis, 'fetch', { value: undefined, writable: false, configurable: false });
Object.defineProperty(globalThis, 'WebSocket', { value: undefined, writable: false, configurable: false });

const send = (msg, done) => {
  process.stdout.write(JSON.stringify(msg) + '\\n', done);
};

let nextId = 1;
const pending = new Map();
const logs = [];
const maxLogs = ${BROWSER_RUN_MAX_CONSOLE_LOGS};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === 'start') {
    void runScript(String(msg.code || ''));
    return;
  }
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  if (msg.ok) entry.resolve(msg.value);
  else entry.reject(new Error(msg.error));
});

function invoke(method, args) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    send({ type: 'call', id, method, args });
  });
}

function safeSerialize(value) {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    const json = JSON.stringify(value, null, 2);
    if (typeof json === 'string') return json;
  } catch {}
  try {
    return String(value);
  } catch {
    return '[unserializable]';
  }
}

const context = createContext(Object.create(null), {
  codeGeneration: { strings: false, wasm: false },
});

const bridge = new Script(\`
(function(invokeJson, logJson) {
  function safeString(value) {
    if (value === undefined) return '';
    if (typeof value === 'string') return value;
    try {
      const json = JSON.stringify(value, null, 2);
      if (typeof json === 'string') return json;
    } catch {}
    try {
      return String(value);
    } catch {
      return '[unserializable]';
    }
  }
  function call(method, args) {
    return new Promise(function(resolve, reject) {
      let serializedArgs;
      try {
        let finalArgs = args;
        if (method === 'evaluate' && typeof args[0] === 'function') {
          const fnSrc = Function.prototype.toString.call(args[0]);
          const callArgs = [];
          for (let i = 1; i < args.length; i++) {
            callArgs.push(args[i] === undefined ? 'undefined' : JSON.stringify(args[i]));
          }
          finalArgs = ['(' + fnSrc + ')(' + callArgs.join(', ') + ')'];
        }
        serializedArgs = JSON.stringify(finalArgs);
      } catch (err) {
        reject(new Error(safeString(err && err.message ? err.message : err)));
        return;
      }
      invokeJson(String(method), serializedArgs, function(err, raw) {
        if (err) {
          reject(new Error(String(err)));
          return;
        }
        try {
          resolve(raw === undefined ? undefined : JSON.parse(String(raw)));
        } catch (parseErr) {
          reject(new Error(safeString(parseErr && parseErr.message ? parseErr.message : parseErr)));
        }
      });
    });
  }
  function makeArgs() {
    var out = [];
    for (var i = 0; i < arguments.length; i++) out.push(arguments[i]);
    return out;
  }
  function formatLog() {
    var parts = [];
    for (var i = 0; i < arguments.length; i++) parts.push(safeString(arguments[i]));
    return parts.join(' ').slice(0, 4000);
  }
  const methods = ${JSON.stringify(BROWSER_RUN_PAGE_METHODS)};
  const page = Object.create(null);
  for (let i = 0; i < methods.length; i++) {
    const name = methods[i];
    page[name] = function() {
      return call(name, makeArgs.apply(null, arguments));
    };
  }
  Object.freeze(page);
  const consoleObj = Object.freeze({
    log: function() { logJson(formatLog.apply(null, arguments)); },
    warn: function() { logJson(formatLog.apply(null, arguments)); },
    error: function() { logJson(formatLog.apply(null, arguments)); },
  });
  Object.defineProperty(globalThis, 'page', {
    value: page,
    writable: false,
    configurable: false,
    enumerable: true,
  });
  Object.defineProperty(globalThis, 'console', {
    value: consoleObj,
    writable: false,
    configurable: false,
    enumerable: true,
  });
})
\`).runInContext(context);

bridge(
  (method, rawArgs, done) => {
    try {
      let args = [];
      try {
        args = JSON.parse(typeof rawArgs === 'string' ? rawArgs : '[]');
        if (!Array.isArray(args)) args = [];
      } catch {
        args = [];
      }
      invoke(typeof method === 'string' ? method : '', args).then(
        (val) => {
          try {
            done(null, val === undefined ? undefined : JSON.stringify(val));
          } catch {}
        },
        (err) => {
          try {
            done(err && typeof err.message === 'string' ? err.message : 'Browser action failed.');
          } catch {}
        },
      );
    } catch {
      try {
        done('Browser action failed.');
      } catch {}
    }
  },
  (line) => {
    try {
      if (logs.length >= maxLogs) return;
      if (typeof line === 'string') logs.push(line.slice(0, 4000));
    } catch {}
  },
);

async function runScript(code) {
  let payload;
  try {
    const script = new Script('(async () => {\\n' + code + '\\n})()', {
      filename: 'tab_run.js',
      importModuleDynamically: () => {
        throw new Error('Dynamic import() is disabled inside tab_run.');
      },
    });
    const value = await script.runInContext(context);
    const hasResult = value !== undefined;
    const result = hasResult ? safeSerialize(value) : '';
    payload = { type: 'done', result, hasResult, logs };
  } catch (error) {
    const message = error && typeof error.message === 'string' ? error.message : safeSerialize(error);
    payload = { type: 'error', message, logs };
  }
  rl.close();
  send(payload, () => {
    process.exit(0);
  });
}
`;

function optObj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`Expected string for ${field}.`);
  return value;
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseTargetArg(
  raw: unknown,
  optsObj?: Record<string, unknown>,
  allowTextField = true,
): Pick<BrowserRunAction, "selector" | "role" | "name" | "text" | "index" | "x" | "y"> {
  if (typeof raw === "string") {
    if (!raw.trim()) {
      throw new Error("Expected non-empty selector string or target object ({ role, name, text, selector, elementId, x, y }).");
    }
    return { selector: raw };
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const t = raw as Record<string, unknown>;
    const selector = asOptionalString(t.elementId) ?? asOptionalString(t.selector);
    const role = asOptionalString(t.role);
    const name = asOptionalString(t.name);
    const text = allowTextField ? asOptionalString(t.text) : undefined;
    const index = asOptionalNumber(t.index);
    const x = asOptionalNumber(t.x);
    const y = asOptionalNumber(t.y);
    const hasCoords = x !== undefined && y !== undefined;
    if (selector || role || name || text || hasCoords) {
      return {
        ...(selector ? { selector } : {}),
        ...(role ? { role } : {}),
        ...(name !== undefined ? { name } : {}),
        ...(text ? { text } : {}),
        ...(index !== undefined ? { index } : {}),
        ...(hasCoords ? { x, y } : {}),
      };
    }
  }
  void optsObj;
  throw new Error(
    "Expected selector string or target object ({ role, name, text, selector, elementId, x, y }).",
  );
}

function buildAction(
  method: string,
  args: unknown[],
): { step: BrowserRunAction; observe: boolean } | "screenshot" {
  if (method === "screenshot") return "screenshot";
  switch (method) {
    case "open": {
      const url = asString(args[0], "url").trim();
      if (!url) throw new Error("Expected non-empty URL for open().");
      const opts = optObj(args[1]);
      const waitMs = asOptionalNumber(opts.waitMs);
      return {
        step: { action: "open", url, ...(waitMs !== undefined ? { waitMs } : {}) },
        observe: false,
      };
    }
    case "snapshot": {
      const opts = optObj(args[0]);
      const selector = asOptionalString(opts.selector);
      const offset = asOptionalNumber(opts.offset);
      return {
        step: {
          action: "snapshot",
          ...(selector ? { selector } : {}),
          ...(offset !== undefined ? { offset } : {}),
        },
        observe: true,
      };
    }
    case "click": {
      const opts = optObj(args[1]);
      const target = parseTargetArg(args[0], opts, true);
      const waitMs = asOptionalNumber(opts.waitMs);
      return {
        step: { action: "click", ...target, ...(waitMs !== undefined ? { waitMs } : {}) },
        observe: false,
      };
    }
    case "fill": {
      const target = parseTargetArg(args[0], undefined, false);
      const text = asString(args[1], "text");
      const opts = optObj(args[2]);
      const waitMs = asOptionalNumber(opts.waitMs);
      return {
        step: { action: "fill", ...target, text, ...(waitMs !== undefined ? { waitMs } : {}) },
        observe: false,
      };
    }
    case "type": {
      const target = parseTargetArg(args[0], undefined, false);
      const text = asString(args[1], "text");
      const opts = optObj(args[2]);
      const waitMs = asOptionalNumber(opts.waitMs);
      return {
        step: { action: "type", ...target, text, ...(waitMs !== undefined ? { waitMs } : {}) },
        observe: false,
      };
    }
    case "press": {
      const key = asString(args[0], "key");
      const opts = optObj(args[1]);
      const selector = asOptionalString(opts.selector);
      return {
        step: { action: "press", key, ...(selector ? { selector } : {}) },
        observe: false,
      };
    }
    case "select": {
      const target = parseTargetArg(args[0], undefined, false);
      const option =
        typeof args[1] === "number" && Number.isFinite(args[1])
          ? String(args[1])
          : asString(args[1], "option");
      return {
        step: { action: "select", ...target, option },
        observe: false,
      };
    }
    case "check": {
      const target = parseTargetArg(args[0], undefined, false);
      return { step: { action: "check", ...target }, observe: false };
    }
    case "uncheck": {
      const target = parseTargetArg(args[0], undefined, false);
      return { step: { action: "uncheck", ...target }, observe: false };
    }
    case "hover": {
      const target = parseTargetArg(args[0], undefined, true);
      return { step: { action: "hover", ...target }, observe: false };
    }
    case "drag": {
      const source = parseTargetArg(args[0], undefined, false);
      const dest = parseTargetArg(args[1], undefined, false);
      const targetSelector = dest.selector;
      if (!source.selector || !targetSelector) {
        throw new Error("Expected source and target selectors or elementId objects for drag().");
      }
      return { step: { action: "drag", selector: source.selector, targetSelector }, observe: false };
    }
    case "interact": {
      const opts = optObj(args[0]);
      const gesture = asString(opts.gesture, "gesture");
      const selector = asOptionalString(opts.selector) ?? asOptionalString(opts.elementId);
      const targetSelector = asOptionalString(opts.targetSelector) ?? asOptionalString(opts.targetElementId);
      const text = asOptionalString(opts.text);
      const targetKind =
        opts.targetKind === "scrollbar" || opts.targetKind === "slider" || opts.targetKind === "element"
          ? opts.targetKind
          : undefined;
      const axis = opts.axis === "horizontal" || opts.axis === "vertical" ? opts.axis : undefined;
      return {
        step: {
          action: "interact",
          gesture,
          ...(targetKind ? { targetKind } : {}),
          ...(axis ? { axis } : {}),
          ...(selector ? { selector } : {}),
          ...(targetSelector ? { targetSelector } : {}),
          ...(text ? { text } : {}),
          ...(asOptionalNumber(opts.x) !== undefined ? { x: asOptionalNumber(opts.x) } : {}),
          ...(asOptionalNumber(opts.y) !== undefined ? { y: asOptionalNumber(opts.y) } : {}),
          ...(asOptionalNumber(opts.toX) !== undefined ? { toX: asOptionalNumber(opts.toX) } : {}),
          ...(asOptionalNumber(opts.toY) !== undefined ? { toY: asOptionalNumber(opts.toY) } : {}),
          ...(asOptionalNumber(opts.dragByX) !== undefined ? { dragByX: asOptionalNumber(opts.dragByX) } : {}),
          ...(asOptionalNumber(opts.dragByY) !== undefined ? { dragByY: asOptionalNumber(opts.dragByY) } : {}),
          ...(asOptionalNumber(opts.toPercent) !== undefined ? { toPercent: asOptionalNumber(opts.toPercent) } : {}),
          ...(asOptionalNumber(opts.holdMs) !== undefined ? { holdMs: asOptionalNumber(opts.holdMs) } : {}),
        },
        observe: false,
      };
    }
    case "scrollUntil": {
      const opts = optObj(args[0]);
      const matchText = asOptionalString(opts.matchText);
      const extractUntilText = asOptionalString(opts.extractUntilText);
      const selector = asOptionalString(opts.selector);
      const maxScrolls = asOptionalNumber(opts.maxScrolls);
      const toPercent = asOptionalNumber(opts.startPercent);
      return {
        step: {
          action: "scrollUntil",
          ...(matchText ? { matchText } : {}),
          ...(extractUntilText ? { extractUntilText } : {}),
          ...(selector ? { selector } : {}),
          ...(maxScrolls !== undefined ? { maxScrolls } : {}),
          ...(toPercent !== undefined ? { toPercent } : {}),
          ...(opts.useScrollbarDrag === true ? { useScrollbarDrag: true } : {}),
        },
        observe: false,
      };
    }
    case "scroll": {
      let deltaX = 0;
      let deltaY = 0;
      let selector: string | undefined;
      if (args[0] === "up" || args[0] === "down" || args[0] === "left" || args[0] === "right") {
        const opts = optObj(args[1]);
        const mag = Math.abs(asOptionalNumber(opts.amount) ?? 400);
        if (args[0] === "up") deltaY = -mag;
        else if (args[0] === "down") deltaY = mag;
        else if (args[0] === "left") deltaX = -mag;
        else deltaX = mag;
        selector = asOptionalString(opts.selector);
      } else if (typeof args[0] === "number" && Number.isFinite(args[0])) {
        deltaY = args[0];
        selector = asOptionalString(optObj(args[1]).selector);
      } else {
        const opts = optObj(args[0]);
        selector = asOptionalString(opts.selector);
        if (opts.direction === "up" || opts.direction === "down" || opts.direction === "left" || opts.direction === "right") {
          const mag = Math.abs(asOptionalNumber(opts.amount) ?? asOptionalNumber(opts.deltaX) ?? asOptionalNumber(opts.deltaY) ?? 400);
          if (opts.direction === "up") deltaY = -mag;
          else if (opts.direction === "down") deltaY = mag;
          else if (opts.direction === "left") deltaX = -mag;
          else deltaX = mag;
        } else {
          deltaX = asOptionalNumber(opts.deltaX) ?? 0;
          deltaY = asOptionalNumber(opts.deltaY) ?? (deltaX === 0 ? asOptionalNumber(opts.amount) ?? 400 : 0);
        }
      }
      return {
        step: {
          action: "scroll",
          ...(deltaX ? { deltaX } : {}),
          deltaY,
          ...(selector ? { selector } : {}),
        },
        observe: false,
      };
    }
    case "back":
      return { step: { action: "back" }, observe: false };
    case "forward":
      return { step: { action: "forward" }, observe: false };
    case "reload":
      return { step: { action: "reload" }, observe: false };
    case "wait": {
      if (typeof args[0] === "number" && Number.isFinite(args[0])) {
        return {
          step: { action: "wait", waitMs: Math.max(0, Math.min(30_000, Math.round(args[0]))) },
          observe: false,
        };
      }
      const opts = optObj(args[0]);
      const text = asOptionalString(opts.text);
      const url = asOptionalString(opts.url);
      const selector = asOptionalString(opts.selector);
      const load =
        opts.load === "load" || opts.load === "domcontentloaded" || opts.load === "networkidle"
          ? opts.load
          : undefined;
      const waitMs = asOptionalNumber(opts.waitMs);
      return {
        step: {
          action: "wait",
          ...(text ? { text } : {}),
          ...(url ? { url } : {}),
          ...(selector ? { selector } : {}),
          ...(load ? { load } : {}),
          ...(waitMs !== undefined ? { waitMs } : {}),
        },
        observe: false,
      };
    }
    case "evaluate":
      if (typeof args[0] !== "string") {
        throw new Error(
          "Expected string expression or pure function (no VM closures) for script.",
        );
      }
      return { step: { action: "evaluate", script: args[0] }, observe: true };
    case "tabList":
      return { step: { action: "tab_list" }, observe: true };
    case "tabSwitch":
      return { step: { action: "tab_switch", tabId: asString(args[0], "tabId") }, observe: false };
    case "acceptDialog": {
      const text = asOptionalString(args[0]);
      return {
        step: { action: "accept_dialog", ...(text !== undefined ? { text } : {}) },
        observe: false,
      };
    }
    case "dismissDialog":
      return { step: { action: "dismiss_dialog" }, observe: false };
    default:
      throw new Error(`Unknown page method: ${method}`);
  }
}

function formatActionCount(count: number): string {
  return `${count} ${count === 1 ? "action" : "actions"}`;
}

const localRequire = typeof require === "function" ? require : createRequire(__filename);
const configuredSandboxSessions = new WeakSet<object>();
const allowedSandboxMainFrameUrls = new Set<string>();

export function resolveTabRunSandboxPreloadPath(): string {
  const candidates = [
    path.join(__dirname, "../../preload/tabRunSandboxPreload.js"),
    path.resolve(__dirname, "../../../dist-electron/electron/preload/tabRunSandboxPreload.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

interface ElectronSandboxRuntime {
  app: { isReady?: () => boolean };
  BrowserWindow: new (opts: Record<string, unknown>) => {
    isDestroyed: () => boolean;
    destroy: () => void;
    loadURL: (url: string) => Promise<void>;
    webContents: {
      id: number;
      isDestroyed: () => boolean;
      setAudioMuted?: (muted: boolean) => void;
      setWindowOpenHandler?: (handler: () => { action: "deny" }) => void;
      on: (event: string, listener: (...args: unknown[]) => void) => void;
      executeJavaScript: (code: string, userGesture?: boolean) => Promise<unknown>;
      forcefullyCrashRenderer?: () => void;
      ipc: {
        handle: (
          channel: string,
          listener: (
            event: { sender: { id: number } },
            payload: unknown,
          ) => Promise<unknown> | unknown,
        ) => void;
        removeHandler: (channel: string) => void;
        on: (
          channel: string,
          listener: (event: { sender: { id: number } }, payload: unknown) => void,
        ) => void;
        removeAllListeners: (channel: string) => void;
      };
    };
  };
  session: {
    fromPartition: (partition: string) => {
      webRequest: {
        onBeforeRequest: (
          listener: (
            details: { url: string; resourceType: string },
            callback: (resp: { cancel: boolean }) => void,
          ) => void,
        ) => void;
      };
      setPermissionRequestHandler: (
        handler: (wc: unknown, permission: string, callback: (allow: boolean) => void) => void,
      ) => void;
      setPermissionCheckHandler: (handler: () => boolean) => void;
    };
  };
}

function tryLoadElectronSandboxRuntime(): ElectronSandboxRuntime | null {
  if (!process.versions.electron) return null;
  try {
    const mod = localRequire("electron") as Partial<ElectronSandboxRuntime> | string;
    if (
      !mod ||
      typeof mod !== "object" ||
      typeof mod.BrowserWindow !== "function" ||
      typeof mod.session?.fromPartition !== "function" ||
      mod.app?.isReady?.() !== true
    ) {
      return null;
    }
    return mod as ElectronSandboxRuntime;
  } catch {
    return null;
  }
}

export function buildRendererSandboxRunnerSource(code: string, claimToken: string): string {
  return `(async function() {
  const claimFn = globalThis.__vizzardTabRunClaim;
  if (typeof claimFn !== "function") {
    return { type: "error", message: "tab_run sandbox preload bridge is unavailable." };
  }
  const rpc = claimFn(${JSON.stringify(claimToken)});
  try {
    Object.defineProperty(globalThis, "fetch", { value: undefined, writable: false, configurable: false });
  } catch {}
  try {
    Object.defineProperty(globalThis, "WebSocket", { value: undefined, writable: false, configurable: false });
  } catch {}
  function safeString(value) {
    if (value === undefined) return "";
    if (typeof value === "string") return value;
    try {
      const json = JSON.stringify(value, null, 2);
      if (typeof json === "string") return json;
    } catch {}
    try {
      return String(value);
    } catch {
      return "[unserializable]";
    }
  }
  function makeArgs() {
    var out = [];
    for (var i = 0; i < arguments.length; i++) out.push(arguments[i]);
    return out;
  }
  function formatLog() {
    var parts = [];
    for (var i = 0; i < arguments.length; i++) parts.push(safeString(arguments[i]));
    return parts.join(" ").slice(0, 4000);
  }
  async function callMethod(method, args) {
    let serializedArgs;
    let finalArgs = args;
    if (method === "evaluate" && typeof args[0] === "function") {
      const fnSrc = Function.prototype.toString.call(args[0]);
      const callArgs = [];
      for (let i = 1; i < args.length; i++) {
        callArgs.push(args[i] === undefined ? "undefined" : JSON.stringify(args[i]));
      }
      finalArgs = ["(" + fnSrc + ")(" + callArgs.join(", ") + ")"];
    }
    serializedArgs = JSON.stringify(finalArgs);
    const resp = await rpc.invoke(String(method), serializedArgs);
    if (!resp || !resp.ok) {
      throw new Error(resp && typeof resp.error === "string" ? resp.error : "Browser action failed.");
    }
    return resp.raw === undefined ? undefined : JSON.parse(String(resp.raw));
  }
  const methods = ${JSON.stringify(BROWSER_RUN_PAGE_METHODS)};
  const page = Object.create(null);
  for (let i = 0; i < methods.length; i++) {
    const name = methods[i];
    page[name] = function() {
      return callMethod(name, makeArgs.apply(null, arguments));
    };
  }
  Object.freeze(page);
  const consoleObj = Object.freeze({
    log: function() { rpc.log(formatLog.apply(null, arguments)); },
    warn: function() { rpc.log(formatLog.apply(null, arguments)); },
    error: function() { rpc.log(formatLog.apply(null, arguments)); },
  });
  const blockedGlobals = new Set([
    "document",
    "window",
    "self",
    "frames",
    "parent",
    "top",
    "navigator",
    "location",
    "history",
    "localStorage",
    "sessionStorage",
    "indexedDB",
    "caches",
    "XMLHttpRequest",
    "EventSource",
    "Worker",
    "SharedWorker",
    "BroadcastChannel",
    "__vizzardTabRunClaim"
  ]);
  const scope = new Proxy(Object.create(null), {
    has(_target, prop) {
      if (prop === Symbol.unscopables) return false;
      return prop === "page" || prop === "console" || blockedGlobals.has(prop);
    },
    get(_target, prop) {
      if (prop === Symbol.unscopables) return undefined;
      if (prop === "page") return page;
      if (prop === "console") return consoleObj;
      if (typeof prop === "string" && blockedGlobals.has(prop)) {
        throw new ReferenceError(prop + " is not defined");
      }
      return undefined;
    },
    set(_target, prop) {
      throw new TypeError("Cannot assign to sandbox global " + String(prop));
    }
  });
  try {
    let value;
    with (scope) {
      value = await (async () => {
${code}
      })();
    }
    const hasResult = value !== undefined;
    const result = hasResult ? safeString(value) : "";
    return { type: "done", result, hasResult };
  } catch (error) {
    const message = error && typeof error.message === "string" ? error.message : safeString(error);
    return { type: "error", message };
  }
})()`;
}

/**
 * Executes an agent multi-step JS snippet inside an isolated child Node/Electron process
 * with `--permission`, `--disallow-code-generation-from-strings`, disabled sockets/fetch,
 * `vm.createContext(Object.create(null))`, hard 20-step / 60s / 40k budgets, serialized
 * `actionQueue`, and clean `ApprovalPause` reporting.
 */
export async function runBrowserScript(
  code: string,
  handlers: BrowserRunHandlers,
  options: BrowserRunOptions = {},
): Promise<string | BrowserRunPauseReport | BrowserRunImageResult> {
  if (!code.trim()) throw new Error("Provide JavaScript code to run.");
  handlers.signal.throwIfAborted();
  if (handlers.isSealed?.()) {
    throw new BrowserLockedError();
  }

  const maxSteps = options.maxSteps ?? MAX_BROWSER_RUN_STEPS;
  const scriptTimeoutMs = options.timeoutMs ?? BROWSER_RUN_TIMEOUT_MS;
  const maxOutputChars = options.maxOutputChars ?? BROWSER_RUN_MAX_OUTPUT_CHARS;

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(handlers.signal.reason);
  handlers.signal.addEventListener("abort", onOuterAbort, { once: true });

  const actions: string[] = [];
  const env: NodeJS.ProcessEnv = {
    ELECTRON_RUN_AS_NODE: "1",
    ...(process.platform === "win32"
      ? { SystemRoot: process.env.SystemRoot || "C:\\Windows" }
      : {}),
  };

  let reserved = 0;
  let lastPage: BrowserRunObservation | undefined;
  let lastObservedText = "";
  let lastWasSnapshot = false;
  let capturedImage: Buffer | undefined;
  let paused: ApprovalPause | undefined;
  let timedOut = false;
  let actionQueue = Promise.resolve();
  let inFlight: { index: number; action: string; started: boolean } | undefined;
  let interrupted: { index: number; action: string; started: boolean } | undefined;

  const withActionSummary = (message: string) => {
    const prefix: string[] = [];
    if (actions.length) {
      prefix.push(`Ran ${formatActionCount(actions.length)}: ${actions.join(", ")}.`);
    }
    const active = interrupted ?? inFlight;
    if (active) {
      const status = active.started
        ? "was still running and may have taken effect"
        : "did not run";
      prefix.push(`Action ${active.index + 1} (${active.action}) ${status}.`);
    }
    return prefix.length ? `${prefix.join(" ")} ${message}` : message;
  };

  const stopError = () => {
    if (handlers.isSealed?.()) return new BrowserLockedError();
    if (paused) return new Error("Browser run paused for approval.");
    if (timedOut) return new Error(`tab_run timed out after ${scriptTimeoutMs / 1000}s.`);
    if (controller.signal.aborted) {
      return controller.signal.reason instanceof Error
        ? controller.signal.reason
        : new Error("Browser run aborted.");
    }
    return undefined;
  };

  const reserveSlot = () => {
    const err = stopError();
    if (err) throw err;
    if (reserved >= maxSteps) {
      throw new Error(`tab_run reached the ${maxSteps}-action limit.`);
    }
    return reserved++;
  };

  const executeMethod = async (method: string, args: unknown[]): Promise<unknown> => {
    const built = buildAction(method, args);
    const index = reserveSlot();
    let result: unknown;
    let failure: unknown;

    const run = async () => {
      const err = stopError();
      if (err) throw err;

      if (built === "screenshot") {
        const image = await handlers.screenshot(controller.signal);
        actions.push("screenshot");
        capturedImage = image;
        return Boolean(image);
      }

      const { step, observe } = built;
      if (
        ["snapshot", "open", "back", "forward", "reload"].includes(step.action) &&
        actions.length > 0 &&
        ["click", "press", "select", "check", "uncheck"].includes(actions[actions.length - 1])
      ) {
        await handlers
          .act({ action: "wait", load: "domcontentloaded", waitMs: 3000 }, undefined, {
            observe: false,
            signal: controller.signal,
          })
          .catch(() => {});
      }

      const current = { index, action: step.action, started: false };
      inFlight = current;
      let done: BrowserRunActResult | { output: unknown };
      try {
        done = await handlers.act(
          step,
          () => {
            current.started = true;
          },
          { observe, signal: controller.signal },
        );
      } catch (error) {
        inFlight = undefined;
        if (controller.signal.aborted) {
          interrupted ??= {
            index: current.index,
            action: current.action,
            started: current.started,
          };
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        const ran = actions.length
          ? `Ran ${formatActionCount(actions.length)}: ${actions.join(", ")}. `
          : "";
        const status = current.started ? "failed and may have taken effect" : "did not run";
        const isTargetChanged =
          error instanceof BrowserTargetChangedError ||
          (error instanceof Error && error.message.includes("browser_target_changed"));
        const staleRefHint =
          isTargetChanged &&
          actions.some((a) =>
            ["open", "back", "forward", "reload", "click", "tab_switch"].includes(a),
          )
            ? " Refs from before navigation or page change are stale; call await page.snapshot() after open/back/click before using @eN refs."
            : "";
        throw new Error(`${ran}Action ${index + 1} (${step.action}) ${status}. ${message}${staleRefHint}`, {
          cause: error,
        });
      }

      inFlight = undefined;
      if ("output" in done) {
        paused = { stepIndex: index, action: step.action, output: done.output };
        controller.abort(new Error("Browser run paused for approval."));
        throw new Error("Browser run paused for approval.");
      }

      actions.push(step.action);
      handlers.record?.(step, done.page, done.choice);
      lastPage = done.page;
      lastWasSnapshot = step.action === "snapshot";
      if (done.page.text) lastObservedText = done.page.text;

      if (step.action === "evaluate") {
        const prefix = "Script result (JSON):\n";
        if (done.page.text.startsWith(prefix)) {
          try {
            return JSON.parse(done.page.text.slice(prefix.length));
          } catch {
            return done.page.text.slice(prefix.length);
          }
        }
        return done.page.text;
      }
      if (step.action === "tab_list") return done.page.text;
      if (step.action === "wait") {
        return { url: done.page.url, text: done.page.text, unmet: done.page.unmet ?? false };
      }
      return { url: done.page.url, text: done.page.text };
    };

    const queued = actionQueue.then(
      () => run(),
      () => run(),
    );
    actionQueue = queued.then(
      (value) => {
        result = value;
      },
      (error) => {
        failure = error;
      },
    );
    await actionQueue;
    if (failure !== undefined) throw failure;
    return result;
  };

  const electronRuntime =
    options.runner === "node-child" ? null : tryLoadElectronSandboxRuntime();
  if (options.runner === "electron-renderer" && !electronRuntime) {
    throw new Error("Electron renderer sandbox requested, but Electron runtime is not ready.");
  }

  let logs: string[] = [];
  let stderrSnippet = "";
  let serialized = "";
  let hasResult = false;
  let child: ChildProcessByStdio<Writable, Readable, Readable> | undefined;
  let terminateSandbox = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let runFailure:
    | { kind: "timeout" }
    | { kind: "abort"; reason: unknown }
    | { kind: "script"; message: string }
    | { kind: "worker"; error: unknown }
    | { kind: "exit"; exitCode: number | null; signal: NodeJS.Signals | null }
    | undefined;

  const terminateChild = () => {
    terminateSandbox();
    const current = child;
    child = undefined;
    if (!current) return;
    try {
      current.stdin.destroy();
      current.kill("SIGKILL");
    } catch {
      // Ignore already exited child process
    }
  };

  try {
    if (electronRuntime) {
      const preloadPath = resolveTabRunSandboxPreloadPath();
      if (!fs.existsSync(preloadPath)) {
        throw new Error(`tab_run sandbox preload is missing at ${preloadPath}.`);
      }
      const ses = electronRuntime.session.fromPartition("vizzard-tab-run-sandbox");
      if (!configuredSandboxSessions.has(ses)) {
        configuredSandboxSessions.add(ses);
        ses.webRequest.onBeforeRequest((details, callback) => {
          if (
            details.resourceType === "mainFrame" &&
            allowedSandboxMainFrameUrls.has(details.url)
          ) {
            callback({ cancel: false });
            return;
          }
          callback({ cancel: true });
        });
        ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
        ses.setPermissionCheckHandler(() => false);
      }

      const nonce = crypto.randomBytes(16).toString("hex");
      const claimToken = crypto.randomBytes(32).toString("hex");
      const sandboxHtmlUrl =
        "data:text/html;charset=utf-8," +
        encodeURIComponent(
          `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none';"><!--${nonce}-->`,
        );
      allowedSandboxMainFrameUrls.add(sandboxHtmlUrl);

      await new Promise<void>((resolve) => {
        let settled = false;
        let sandboxWin: InstanceType<ElectronSandboxRuntime["BrowserWindow"]> | undefined;

        const cleanupWin = (forceCrash = false) => {
          allowedSandboxMainFrameUrls.delete(sandboxHtmlUrl);
          const win = sandboxWin;
          sandboxWin = undefined;
          if (!win) return;
          try {
            if (!win.isDestroyed()) {
              if (!win.webContents.isDestroyed()) {
                win.webContents.ipc.removeHandler("vizzard:tab-run-call");
                win.webContents.ipc.removeAllListeners("vizzard:tab-run-log");
                if (forceCrash) {
                  win.webContents.forcefullyCrashRenderer?.();
                }
              }
              win.destroy();
            }
          } catch {
            // Ignore cleanup errors on destroyed sandbox window
          }
        };

        terminateSandbox = () => cleanupWin(true);

        const finish = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          controller.signal.removeEventListener("abort", onAbort);
          cleanupWin(Boolean(timedOut || controller.signal.aborted));
          resolve();
        };

        const onAbort = () => {
          if (!paused) {
            if (timedOut) runFailure ??= { kind: "timeout" };
            else runFailure ??= { kind: "abort", reason: controller.signal.reason };
          }
          finish();
        };

        controller.signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort(new Error(`tab_run timed out after ${scriptTimeoutMs / 1000}s.`));
        }, scriptTimeoutMs);

        void (async () => {
          try {
            sandboxWin = new electronRuntime.BrowserWindow({
              show: false,
              width: 320,
              height: 240,
              webPreferences: {
                sandbox: true,
                contextIsolation: true,
                nodeIntegration: false,
                webSecurity: true,
                backgroundThrottling: false,
                session: ses,
                preload: preloadPath,
              },
            });
            const wc = sandboxWin.webContents;
            const ownerWcId = wc.id;
            wc.setAudioMuted?.(true);
            wc.setWindowOpenHandler?.(() => ({ action: "deny" }));
            wc.on("will-navigate", (ev: unknown) => {
              (ev as { preventDefault?: () => void })?.preventDefault?.();
            });
            wc.on("render-process-gone", (_ev: unknown, details: unknown) => {
              if (settled) return;
              const reason =
                (details as { reason?: string } | null)?.reason ?? "renderer-gone";
              if (!paused) {
                if (timedOut) runFailure ??= { kind: "timeout" };
                else runFailure ??= { kind: "worker", error: new Error(`tab_run sandbox exited (${reason}).`) };
              }
              finish();
            });

            wc.ipc.on("vizzard:tab-run-log", (event: { sender: { id: number } }, rawPayload: unknown) => {
              if (settled || event.sender.id !== ownerWcId) return;
              const payload = rawPayload as { token?: string; line?: string } | null;
              if (!payload || payload.token !== claimToken) return;
              if (logs.length < BROWSER_RUN_MAX_CONSOLE_LOGS && typeof payload.line === "string") {
                logs.push(payload.line.slice(0, 4000));
              }
            });

            wc.ipc.handle("vizzard:tab-run-call", async (event: { sender: { id: number } }, rawPayload: unknown) => {
              if (settled || event.sender.id !== ownerWcId) {
                return { ok: false, error: "Sandbox session closed." };
              }
              const payload = rawPayload as {
                token?: string;
                method?: string;
                argsJson?: string;
              } | null;
              if (!payload || payload.token !== claimToken) {
                return { ok: false, error: "Invalid tab_run capability token." };
              }
              let args: unknown[] = [];
              try {
                const parsed = JSON.parse(
                  typeof payload.argsJson === "string" ? payload.argsJson : "[]",
                );
                if (Array.isArray(parsed)) args = parsed;
              } catch {
                args = [];
              }
              try {
                const value = await executeMethod(
                  typeof payload.method === "string" ? payload.method : "",
                  args,
                );
                return {
                  ok: true,
                  raw: value === undefined ? undefined : JSON.stringify(value),
                };
              } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                return { ok: false, error: message };
              }
            });

            await sandboxWin.loadURL(sandboxHtmlUrl);
            if (settled) return;

            const runnerSource = buildRendererSandboxRunnerSource(code, claimToken);
            const outcome = (await wc.executeJavaScript(runnerSource, false)) as
              | { type: "done"; result: string; hasResult: boolean }
              | { type: "error"; message: string }
              | undefined;
            if (settled) return;

            if (outcome?.type === "done") {
              serialized = outcome.result;
              hasResult = outcome.hasResult;
              finish();
              return;
            }
            const errMessage =
              outcome?.type === "error"
                ? outcome.message
                : "tab_run sandbox failed without returning a result.";
            if (!paused) {
              runFailure ??= { kind: "script", message: errMessage };
              if (!controller.signal.aborted) controller.abort(new Error(errMessage));
            }
            finish();
          } catch (err) {
            if (!settled && !paused) {
              if (timedOut) runFailure ??= { kind: "timeout" };
              else if (controller.signal.aborted) {
                runFailure ??= { kind: "abort", reason: controller.signal.reason };
              } else {
                runFailure ??= { kind: "worker", error: err };
                controller.abort(err);
              }
            }
            finish();
          }
        })();
      });
    } else {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          controller.signal.removeEventListener("abort", onAbort);
          resolve();
        };

        const onAbort = () => {
          terminateChild();
          if (!paused) {
            if (timedOut) runFailure ??= { kind: "timeout" };
            else runFailure ??= { kind: "abort", reason: controller.signal.reason };
          }
          finish();
        };

        controller.signal.addEventListener("abort", onAbort, { once: true });

        timer = setTimeout(() => {
          timedOut = true;
          controller.abort(new Error(`tab_run timed out after ${scriptTimeoutMs / 1000}s.`));
        }, scriptTimeoutMs);

        child = spawn(
          process.execPath,
          [
            "--permission",
            "--disallow-code-generation-from-strings",
            "--max-old-space-size=64",
            "-e",
            SANDBOX_WORKER_SOURCE,
          ],
          { env, stdio: ["pipe", "pipe", "pipe"] },
        );

        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
          if (stderrSnippet.length < 2_000) {
            stderrSnippet = (stderrSnippet + chunk).slice(0, 2_000);
          }
        });

        const sendToChild = (msg: Record<string, unknown>) => {
          if (settled || !child || child.stdin.destroyed) return;
          try {
            child.stdin.write(`${JSON.stringify(msg)}\n`);
          } catch {
            // Child closed stdin
          }
        };

        const stdoutLines: string[] = [];
        let stdoutBuffer = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          stdoutBuffer += chunk;
          for (let end = stdoutBuffer.indexOf("\n"); end >= 0; end = stdoutBuffer.indexOf("\n")) {
            const line = stdoutBuffer.slice(0, end);
            stdoutBuffer = stdoutBuffer.slice(end + 1);
            if (line) stdoutLines.push(line);
          }
          const pendingCalls: WorkerRequest[] = [];
          let terminal: WorkerDone | WorkerError | undefined;
          for (const line of stdoutLines.splice(0)) {
            let msg: WorkerMessage;
            try {
              msg = JSON.parse(line) as WorkerMessage;
            } catch {
              continue;
            }
            if (msg.type === "done" || msg.type === "error") {
              terminal = msg;
              break;
            }
            if (msg.type === "call") pendingCalls.push(msg);
          }
          if (terminal) {
            if (terminal.type === "done") {
              logs = terminal.logs;
              serialized = terminal.result;
              hasResult = terminal.hasResult;
              finish();
              return;
            }
            logs = terminal.logs;
            runFailure ??= { kind: "script", message: terminal.message };
            if (!controller.signal.aborted) controller.abort(new Error(terminal.message));
            finish();
            return;
          }
          for (const msg of pendingCalls) {
            void executeMethod(msg.method, msg.args).then(
              (value) => {
                sendToChild({ id: msg.id, ok: true, value });
              },
              (error: unknown) => {
                const message = error instanceof Error ? error.message : String(error);
                sendToChild({ id: msg.id, ok: false, error: message });
              },
            );
          }
        });

        child.stdin.on("error", () => {});

        child.on("error", (error) => {
          runFailure ??= { kind: "worker", error };
          if (!controller.signal.aborted) controller.abort(error);
          finish();
        });

        child.on("close", (exitCode, exitSignal) => {
          if (settled) return;
          const tailLine = stdoutBuffer.trim();
          stdoutBuffer = "";
          if (tailLine) {
            try {
              const tailMsg = JSON.parse(tailLine) as WorkerMessage;
              if (tailMsg.type === "done") {
                logs = tailMsg.logs;
                serialized = tailMsg.result;
                hasResult = tailMsg.hasResult;
                finish();
                return;
              }
              if (tailMsg.type === "error") {
                logs = tailMsg.logs;
                runFailure ??= { kind: "script", message: tailMsg.message };
                if (!controller.signal.aborted) controller.abort(new Error(tailMsg.message));
                finish();
                return;
              }
            } catch {
              // Ignore non-JSON trailing output
            }
          }
          if (!paused) {
            if (timedOut) runFailure ??= { kind: "timeout" };
            else runFailure ??= { kind: "exit", exitCode, signal: exitSignal };
            const detail = exitSignal
              ? `signal ${exitSignal}`
              : `exit code ${exitCode ?? "unknown"}`;
            const errDetail = stderrSnippet.trim()
              ? ` (${stderrSnippet.trim().slice(0, 400)})`
              : "";
            if (!controller.signal.aborted) {
              controller.abort(new Error(`tab_run exited unexpectedly (${detail})${errDetail}.`));
            }
          }
          finish();
        });

        sendToChild({ type: "start", code });
      });
    }
  } finally {
    if (timer) clearTimeout(timer);
    handlers.signal.removeEventListener("abort", onOuterAbort);
    terminateChild();
    await actionQueue.catch(() => {});
  }

  if (paused) {
    const pause: ApprovalPause = paused;
    return {
      paused: true,
      steps: actions.length
        ? `Ran ${formatActionCount(actions.length)}: ${actions.join(", ")}.`
        : "Ran 0 actions.",
      stopped: `Action ${pause.stepIndex + 1} (${pause.action}) paused for confirmation and the code after it did not run.`,
      result: pause.output,
    };
  }

  if (runFailure) {
    if (runFailure.kind === "timeout") {
      throw new Error(
        withActionSummary(`tab_run timed out after ${scriptTimeoutMs / 1000}s.`),
      );
    }
    if (runFailure.kind === "abort") {
      if (runFailure.reason instanceof Error) throw runFailure.reason;
      throw new Error(withActionSummary("Browser run aborted."));
    }
    if (runFailure.kind === "script") {
      const domGlobalHint = /\b(document|window|navigator|location|fetch)\s+is\s+not\s+defined\b/.test(
        runFailure.message,
      )
        ? ` Hint: \`tab_run\` runs in an isolated sandbox without DOM globals; use frozen \`page.*\` RPC methods (${BROWSER_RUN_PAGE_METHODS.join(", ")}) and put DOM queries inside \`await page.evaluate("...")\`.`
        : "";
      const baseMsg =
        runFailure.message.startsWith("Ran ") || runFailure.message.startsWith("Action ")
          ? runFailure.message
          : withActionSummary(runFailure.message);
      throw new Error(`${baseMsg}${domGlobalHint}`);
    }
    if (runFailure.kind === "worker") {
      throw runFailure.error instanceof Error
        ? runFailure.error
        : new Error(withActionSummary(String(runFailure.error)));
    }
    const detail = runFailure.signal
      ? `signal ${runFailure.signal}`
      : `exit code ${runFailure.exitCode ?? "unknown"}`;
    const errDetail = stderrSnippet.trim()
      ? ` (${stderrSnippet.trim().slice(0, 400)})`
      : "";
    throw new Error(
      withActionSummary(
        `tab_run exited unexpectedly (${detail})${errDetail}. Stop retrying this script if it cannot run here and use direct tab_read / tab_click / tab_type tools instead.`,
      ),
    );
  }

  handlers.signal.throwIfAborted();

  let finalPageText = "";
  if (actions.length > 0 && !capturedImage) {
    if (
      lastPage &&
      lastPage.text.startsWith("A ") &&
      lastPage.text.includes("dialog blocks the page")
    ) {
      finalPageText = `URL: ${lastPage.url}\n${lastPage.text}`;
    } else if (!hasResult) {
      if (lastPage && lastObservedText && lastWasSnapshot) {
        finalPageText = lastObservedText;
      } else {
        if (
          actions.length > 0 &&
          ["click", "press", "select", "check", "uncheck"].includes(actions[actions.length - 1])
        ) {
          await handlers
            .act({ action: "wait", load: "domcontentloaded", waitMs: 3000 }, undefined, {
              observe: false,
              signal: handlers.signal,
            })
            .catch(() => {});
        }
        const done = await handlers.act({ action: "snapshot" }, undefined, {
          observe: true,
          signal: handlers.signal,
        });
        if (!("output" in done)) {
          handlers.record?.({ action: "snapshot" }, done.page);
          finalPageText = handlers.format(done.page, false);
        }
      }
    }
  }

  const parts: string[] = [];
  if (actions.length) {
    parts.push(`Ran ${formatActionCount(actions.length)}: ${actions.join(", ")}.`);
  }
  if (logs.length) parts.push(`Console:\n${logs.join("\n")}`);
  if (serialized) parts.push(`Result:\n${serialized}`);
  if (finalPageText) parts.push(finalPageText);

  let text = parts.join("\n\n") || "Done.";
  if (text.length > maxOutputChars) {
    text = `${text.slice(0, maxOutputChars)}\n... (truncated)`;
  }

  if (capturedImage) {
    return {
      text,
      screenshotBase64: capturedImage.toString("base64"),
      mimeType: "image/jpeg",
    };
  }

  return text;
}
