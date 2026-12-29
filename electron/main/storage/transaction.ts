import { AsyncLocalStorage } from "node:async_hooks";
import type {
  DatabaseClientPort,
  TransactionMode,
  TransactionOptions,
} from "../ports/storage";

interface HookFrame {
  commitCallbacks: Array<() => void>;
  rollbackCallbacks: Array<() => void>;
}

interface PriorityWaiter {
  resolve: () => void;
  reject: (reason?: unknown) => void;
}

class PriorityAsyncWriteCoordinator {
  private locked = false;
  private disposed = false;
  private readonly controlQueue: PriorityWaiter[] = [];
  private readonly normalQueue: PriorityWaiter[] = [];

  async acquire(
    priority: "control" | "normal",
    signal?: AbortSignal,
  ): Promise<() => void> {
    if (this.disposed) {
      throw new Error("Database write coordinator is disposed.");
    }
    signal?.throwIfAborted();
    if (!this.locked) {
      this.locked = true;
      return () => this.release();
    }

    await new Promise<void>((resolve, reject) => {
      const queue = priority === "control" ? this.controlQueue : this.normalQueue;
      const waiter: PriorityWaiter = {
        resolve: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        reject: (reason) => {
          signal?.removeEventListener("abort", onAbort);
          reject(reason);
        },
      };
      const onAbort = () => {
        const idx = queue.indexOf(waiter);
        if (idx >= 0) queue.splice(idx, 1);
        reject(signal?.reason);
      };
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(waiter);
    });

    if (this.disposed || signal?.aborted) {
      this.release();
      signal?.throwIfAborted();
      throw new Error("Database write coordinator is disposed.");
    }
    return () => this.release();
  }

  dispose(): void {
    this.disposed = true;
    const err = new Error("Database connection closed while waiting for write lock.");
    while (this.controlQueue.length > 0) {
      this.controlQueue.shift()!.reject(err);
    }
    while (this.normalQueue.length > 0) {
      this.normalQueue.shift()!.reject(err);
    }
  }

  private release(): void {
    if (this.disposed) {
      this.locked = false;
      return;
    }
    const next = this.controlQueue.shift() ?? this.normalQueue.shift();
    if (next) {
      next.resolve();
      return;
    }
    this.locked = false;
  }
}

const activeClientStorage = new AsyncLocalStorage<DatabaseClientPort>();
const frameStacks = new WeakMap<object, HookFrame[]>();
const connectionQueues = new WeakMap<object, Promise<void>>();
const busyListeners = new WeakMap<object, () => void>();
const txAliases = new WeakMap<object, DatabaseClientPort>();
const writeCoordinators = new Map<string, PriorityAsyncWriteCoordinator>();
const writeCoordinatorRefs = new Map<string, number>();
const clientLockKeys = new WeakMap<object, string>();

let hookErrorListener: ((error: unknown) => void) | null = null;
let savepointSeq = 0;

export function setTransactionHookErrorHandler(
  handler: ((error: unknown) => void) | null,
): void {
  hookErrorListener = handler;
}

export function registerBusyRetryObserver(client: object, listener: () => void): void {
  busyListeners.set(client, listener);
}

export function acquireWriteLockKey(lockKey: string): void {
  writeCoordinatorRefs.set(lockKey, (writeCoordinatorRefs.get(lockKey) ?? 0) + 1);
}

export function bindClientWriteLockKey(client: object, lockKey: string): void {
  clientLockKeys.set(client, lockKey);
}

export function disposeWriteLockKey(lockKey: string): void {
  const remaining = (writeCoordinatorRefs.get(lockKey) ?? 1) - 1;
  if (remaining > 0) {
    writeCoordinatorRefs.set(lockKey, remaining);
    return;
  }
  writeCoordinatorRefs.delete(lockKey);
  const coordinator = writeCoordinators.get(lockKey);
  if (coordinator) {
    coordinator.dispose();
    writeCoordinators.delete(lockKey);
  }
}

function getWriteCoordinator(client: object): PriorityAsyncWriteCoordinator | undefined {
  const key = clientLockKeys.get(client);
  if (!key) return undefined;
  let coordinator = writeCoordinators.get(key);
  if (!coordinator) {
    coordinator = new PriorityAsyncWriteCoordinator();
    writeCoordinators.set(key, coordinator);
  }
  return coordinator;
}

export function isInsideTransaction(): boolean {
  const client = activeClientStorage.getStore();
  if (!client) return false;
  const stack = frameStacks.get(client);
  return Boolean(stack && stack.length > 0);
}

export function getTransactionDepth(): number {
  const client = activeClientStorage.getStore();
  if (!client) return 0;
  return frameStacks.get(client)?.length ?? 0;
}

export function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; errcode?: unknown; message?: unknown };
  const code = String(record.code ?? record.errcode ?? "");
  if (
    code === "SQLITE_BUSY" ||
    code === "SQLITE_LOCKED" ||
    code === "5" ||
    code === "6"
  ) {
    return true;
  }
  const msg = typeof record.message === "string" ? record.message : "";
  return /\b(?:SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked)\b/i.test(
    msg,
  );
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, ms);
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function runWithBusyRetrySync<T>(
  op: () => T,
  observerClient?: object,
  maxAttempts = 8,
): T {
  let attempt = 0;
  while (true) {
    try {
      return op();
    } catch (error) {
      attempt += 1;
      if (!isSqliteBusyError(error) || attempt >= maxAttempts) {
        throw error;
      }
      if (observerClient) {
        busyListeners.get(observerClient)?.();
      }
      const backoffMs = Math.min(80, 4 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 6);
      sleepSync(backoffMs);
    }
  }
}

export async function runWithBusyRetry<T>(
  op: () => T | Promise<T>,
  observerClient?: object,
  maxWaitMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + maxWaitMs;
  let attempt = 0;
  while (true) {
    try {
      return await op();
    } catch (error) {
      attempt += 1;
      if (!isSqliteBusyError(error) || Date.now() >= deadline) {
        throw error;
      }
      if (observerClient) {
        busyListeners.get(observerClient)?.();
      }
      const backoffMs = Math.min(25, 2 * attempt) + Math.floor(Math.random() * 4);
      await sleepAsync(backoffMs);
    }
  }
}

function invokeSafe(callbacks: Array<() => void>): void {
  for (const cb of callbacks) {
    try {
      cb();
    } catch (err) {
      try {
        hookErrorListener?.(err);
      } catch {
        // Ignore errors inside diagnostic observer
      }
    }
  }
}

function resolveClientTarget(client: object): object {
  return txAliases.get(client) ?? client;
}

function getCurrentFrame(client: object): HookFrame | undefined {
  const stack = frameStacks.get(resolveClientTarget(client));
  return stack && stack.length > 0 ? stack[stack.length - 1] : undefined;
}

/**
 * Registers a callback that runs strictly after the enclosing transaction commits.
 * Supports both explicit `(client, cb)` calls and ambient `(cb)` calls.
 */
export function afterCommit(callback: () => void): void;
export function afterCommit(client: object, callback: () => void): void;
export function afterCommit(
  clientOrCallback: object | (() => void),
  maybeCallback?: () => void,
): void {
  const isAmbient = typeof maybeCallback !== "function";
  const client = isAmbient ? activeClientStorage.getStore() : clientOrCallback;
  const callback = isAmbient
    ? (clientOrCallback as () => void)
    : maybeCallback;
  if (typeof callback !== "function") return;

  const frame = client ? getCurrentFrame(client) : undefined;
  if (frame) {
    frame.commitCallbacks.push(callback);
  } else {
    callback();
  }
}

/**
 * Registers a callback that runs strictly when the enclosing savepoint or transaction rolls back.
 */
export function afterRollback(callback: () => void): void;
export function afterRollback(client: object, callback: () => void): void;
export function afterRollback(
  clientOrCallback: object | (() => void),
  maybeCallback?: () => void,
): void {
  const isAmbient = typeof maybeCallback !== "function";
  const client = isAmbient ? activeClientStorage.getStore() : clientOrCallback;
  const callback = isAmbient
    ? (clientOrCallback as () => void)
    : maybeCallback;
  if (typeof callback !== "function" || !client) return;

  const frame = getCurrentFrame(client);
  frame?.rollbackCallbacks.push(callback);
}

function sanitizeSavepointName(name: string): string {
  const clean = name.replace(/[^a-zA-Z0-9_]/g, "_").replace(/^[^a-zA-Z_]+/, "");
  const prefix = clean || "sp";
  savepointSeq = (savepointSeq + 1) % 1_000_000_000;
  return `${prefix}_${savepointSeq}`;
}

function beginSql(mode: TransactionMode): string {
  switch (mode) {
    case "deferred":
      return "BEGIN DEFERRED";
    case "exclusive":
      return "BEGIN EXCLUSIVE";
    case "immediate":
    default:
      return "BEGIN IMMEDIATE";
  }
}

/**
 * Creates a scoped view over a transaction client so stale continuations firing
 * after COMMIT/ROLLBACK/ABORT are fenced cleanly instead of executing outside transaction boundaries.
 */
function createScopedTxClient(
  base: DatabaseClientPort,
  isEnded: () => boolean,
  signal?: AbortSignal,
): { txView: DatabaseClientPort; closeScope: () => void } {
  let locallyClosed = false;
  const assertActive = () => {
    signal?.throwIfAborted();
    if (locallyClosed || isEnded() || base.isClosed()) {
      throw new Error("Transaction scope is already closed or rolled back.");
    }
  };
  const txView: DatabaseClientPort = {
    exec(sql) {
      assertActive();
      base.exec(sql);
    },
    run(sql, ...params) {
      assertActive();
      return base.run(sql, ...params);
    },
    get(sql, ...params) {
      assertActive();
      return base.get(sql, ...params);
    },
    all(sql, ...params) {
      assertActive();
      return base.all(sql, ...params);
    },
    isClosed: () => locallyClosed || isEnded() || base.isClosed(),
  };
  txAliases.set(txView, base);
  return {
    txView,
    closeScope: () => {
      locallyClosed = true;
    },
  };
}

async function serializeOnConnection<T>(
  client: object,
  signal: AbortSignal | undefined,
  task: () => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const previous = connectionQueues.get(client);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous ? previous.then(() => current) : current;
  connectionQueues.set(client, tail);

  try {
    if (previous) {
      if (!signal) {
        await previous;
      } else {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const finish = (error?: unknown, failed = false) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", onAbort);
            if (failed) reject(error);
            else resolve();
          };
          const onAbort = () => finish(signal.reason, true);
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) {
            onAbort();
            return;
          }
          previous.then(() => finish(), (error) => finish(error, true));
        });
      }
    }
    signal?.throwIfAborted();
    return await task();
  } finally {
    release();
    if (connectionQueues.get(client) === tail) {
      connectionQueues.delete(client);
    }
  }
}

function runWithAbortRace<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Executes a synchronous ACID transaction with savepoint-aware `afterCommit` and `afterRollback`.
 */
export function runTransactionSync<T>(
  rawClient: DatabaseClientPort,
  fn: (tx: DatabaseClientPort) => T,
  mode: TransactionMode = "immediate",
): T {
  const client = (txAliases.get(rawClient) ?? rawClient);
  const existingStack = frameStacks.get(client);
  if (existingStack && existingStack.length > 0) {
    return runSavepointSync(rawClient, "nested", () => fn(rawClient));
  }

  const rootFrame: HookFrame = { commitCallbacks: [], rollbackCallbacks: [] };
  const stack: HookFrame[] = [rootFrame];
  frameStacks.set(client, stack);
  let ended = false;
  let committed = false;
  const { txView, closeScope } = createScopedTxClient(client, () => ended);

  try {
    runWithBusyRetrySync(() => client.exec(beginSql(mode)), client);
    const result = activeClientStorage.run(client, () => fn(txView));
    closeScope();
    ended = true;
    runWithBusyRetrySync(() => client.exec("COMMIT"), client);
    committed = true;
    frameStacks.delete(client);
    invokeSafe(rootFrame.commitCallbacks);
    return result;
  } catch (error) {
    closeScope();
    ended = true;
    frameStacks.delete(client);
    if (!committed && !client.isClosed()) {
      try {
        client.exec("ROLLBACK");
      } catch {
        // Connection already auto-rolled back or closed
      }
      invokeSafe(rootFrame.rollbackCallbacks);
    }
    throw error;
  }
}

/**
 * Executes an async-capable ACID transaction with priority write coordination (`control` > `normal`),
 * per-connection serialization, `SQLITE_BUSY` retry, post-abort tx fencing, and `AbortSignal` rollback.
 */
export function runTransaction<T>(
  rawClient: DatabaseClientPort,
  fn: (tx: DatabaseClientPort) => T | Promise<T>,
  options: TransactionOptions & { lane?: "control" | "normal" } = {},
): Promise<T> {
  const client = txAliases.get(rawClient) ?? rawClient;
  const { mode = "immediate", signal, lane = "normal" } = options;

  if (activeClientStorage.getStore() === client) {
    const stack = frameStacks.get(client);
    if (stack && stack.length > 0) {
      return runSavepoint(rawClient, "nested", () => fn(rawClient));
    }
  }

  return serializeOnConnection(client, signal, async () => {
    signal?.throwIfAborted();
    const coordinator = getWriteCoordinator(client);
    const releaseWrite = coordinator
      ? await coordinator.acquire(lane, signal)
      : undefined;

    const rootFrame: HookFrame = { commitCallbacks: [], rollbackCallbacks: [] };
    frameStacks.set(client, [rootFrame]);
    let ended = false;
    let committed = false;
    const { txView, closeScope } = createScopedTxClient(
      client,
      () => ended,
      signal,
    );

    try {
      await runWithBusyRetry(() => client.exec(beginSql(mode)), client);
      signal?.throwIfAborted();
      const value = await runWithAbortRace(
        Promise.resolve().then(() => activeClientStorage.run(client, () => fn(txView))),
        signal,
      );
      signal?.throwIfAborted();
      closeScope();
      ended = true;
      await runWithBusyRetry(() => client.exec("COMMIT"), client);
      committed = true;
      frameStacks.delete(client);
      invokeSafe(rootFrame.commitCallbacks);
      return value;
    } catch (error) {
      closeScope();
      ended = true;
      frameStacks.delete(client);
      if (!committed && !client.isClosed()) {
        try {
          client.exec("ROLLBACK");
        } catch {
          // Connection already auto-rolled back or closed
        }
        invokeSafe(rootFrame.rollbackCallbacks);
      }
      throw error;
    } finally {
      releaseWrite?.();
    }
  });
}

function prepareSavepointFrame(client: DatabaseClientPort): {
  stack: HookFrame[];
  createdRootStack: boolean;
  childFrame: HookFrame;
} {
  let stack = frameStacks.get(client);
  let createdRootStack = false;
  if (!stack) {
    stack = [];
    frameStacks.set(client, stack);
    createdRootStack = true;
  }
  const childFrame: HookFrame = { commitCallbacks: [], rollbackCallbacks: [] };
  stack.push(childFrame);
  return { stack, createdRootStack, childFrame };
}

function finishSavepointSuccess(
  client: DatabaseClientPort,
  spName: string,
  stack: HookFrame[],
  createdRootStack: boolean,
  childFrame: HookFrame,
): void {
  client.exec(`RELEASE SAVEPOINT ${spName}`);
  stack.pop();
  if (createdRootStack) {
    frameStacks.delete(client);
  }
  const parent = stack[stack.length - 1];
  if (parent) {
    parent.commitCallbacks.push(...childFrame.commitCallbacks);
    parent.rollbackCallbacks.push(...childFrame.rollbackCallbacks);
    return;
  }
  invokeSafe(childFrame.commitCallbacks);
}

function finishSavepointRollback(
  client: DatabaseClientPort,
  spName: string,
  stack: HookFrame[],
  createdRootStack: boolean,
  childFrame: HookFrame,
): void {
  try {
    client.exec(`ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName};`);
  } catch {
    // Savepoint already cleared on connection abort
  }
  stack.pop();
  if (createdRootStack) {
    frameStacks.delete(client);
  }
  invokeSafe(childFrame.rollbackCallbacks);
}

/**
 * Executes a synchronous nested SQLite SAVEPOINT with isolated commit/rollback hook frames.
 */
export function runSavepointSync<T>(
  rawClient: DatabaseClientPort,
  name: string,
  fn: () => T,
): T {
  const client = txAliases.get(rawClient) ?? rawClient;
  const { stack, createdRootStack, childFrame } = prepareSavepointFrame(client);
  const spName = sanitizeSavepointName(name);

  client.exec(`SAVEPOINT ${spName}`);
  try {
    const value = createdRootStack
      ? activeClientStorage.run(client, fn)
      : fn();
    finishSavepointSuccess(client, spName, stack, createdRootStack, childFrame);
    return value;
  } catch (error) {
    finishSavepointRollback(client, spName, stack, createdRootStack, childFrame);
    throw error;
  }
}

/**
 * Executes an async nested SQLite SAVEPOINT with isolated commit/rollback hook frames.
 */
export async function runSavepoint<T>(
  rawClient: DatabaseClientPort,
  name: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  const client = txAliases.get(rawClient) ?? rawClient;
  const { stack, createdRootStack, childFrame } = prepareSavepointFrame(client);
  const spName = sanitizeSavepointName(name);

  client.exec(`SAVEPOINT ${spName}`);
  try {
    const value = createdRootStack
      ? await activeClientStorage.run(client, fn)
      : await fn();
    finishSavepointSuccess(client, spName, stack, createdRootStack, childFrame);
    return value;
  } catch (error) {
    finishSavepointRollback(client, spName, stack, createdRootStack, childFrame);
    throw error;
  }
}
