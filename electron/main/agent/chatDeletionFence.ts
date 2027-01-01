const MAX_TOMBSTONES = 512;
const TOMBSTONE_TTL_MS = 10 * 60_000;

/**
 * Ref-counted Chat Deletion Fence + LRU Tombstone Guard + Background Abort Registry.
 *
 * Prevents mid-flight turns, SQLite writes, JSONL checkpoints, recall prefetches,
 * and background RAG/journal saves from landing on a session that is actively being
 * deleted or was recently deleted (stopping post-delete ghost resurrection).
 */
export class ChatDeletionFence {
  private readonly pendingDeletions = new Set<string>();
  private readonly activeWrites = new Map<string, number>();
  private readonly drainWaiters = new Map<string, Array<() => void>>();
  private readonly tombstones = new Map<string, number>();
  private readonly sessionAborts = new Map<string, Set<AbortController>>();

  isDeletionPending(sessionId: string): boolean {
    return this.pendingDeletions.has(sessionId);
  }

  isDeleted(sessionId: string, now = Date.now()): boolean {
    const ts = this.tombstones.get(sessionId);
    if (ts === undefined) return false;
    if (now - ts > TOMBSTONE_TTL_MS) {
      this.tombstones.delete(sessionId);
      return false;
    }
    return true;
  }

  /**
   * True whenever `sessionId` is actively deleting OR tombstoned as recently deleted.
   */
  isBlocked(sessionId: string, now = Date.now()): boolean {
    return this.isDeletionPending(sessionId) || this.isDeleted(sessionId, now);
  }

  activeWriteCount(sessionId: string): number {
    return this.activeWrites.get(sessionId) ?? 0;
  }

  private recordTombstone(sessionId: string, now = Date.now()): void {
    this.tombstones.delete(sessionId);
    this.tombstones.set(sessionId, now);
    if (this.tombstones.size > MAX_TOMBSTONES) {
      const oldest = this.tombstones.keys().next().value;
      if (oldest !== undefined) this.tombstones.delete(oldest);
    }
  }

  /**
   * Registers an AbortController tied to background work for `sessionId` (recall prefetch,
   * checkpoint flush, reflection) so deletion cancels it immediately.
   * Returns an unregister callback; if session is already blocked, aborts immediately.
   */
  registerAbortController(sessionId: string, controller: AbortController): () => void {
    if (!sessionId || this.isBlocked(sessionId)) {
      try {
        controller.abort(new Error(`Session ${sessionId} deleted`));
      } catch {}
      return () => {};
    }
    let set = this.sessionAborts.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionAborts.set(sessionId, set);
    }
    set.add(controller);
    return () => {
      set?.delete(controller);
      if (set && set.size === 0) {
        this.sessionAborts.delete(sessionId);
      }
    };
  }

  private abortAllForSession(sessionId: string): void {
    const set = this.sessionAborts.get(sessionId);
    if (!set) return;
    this.sessionAborts.delete(sessionId);
    for (const ctrl of set) {
      try {
        ctrl.abort(new Error(`Session ${sessionId} deleted`));
      } catch {}
    }
  }

  /**
   * Acquires a write lease for `sessionId`. Returns a release callback, or `null`
   * if `sessionId` is pending deletion or tombstoned (callers must abort the write).
   */
  beginWrite(sessionId: string): (() => void) | null {
    if (!sessionId || this.isBlocked(sessionId)) {
      return null;
    }
    this.activeWrites.set(sessionId, (this.activeWrites.get(sessionId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.activeWrites.get(sessionId) ?? 1) - 1;
      if (next <= 0) {
        this.activeWrites.delete(sessionId);
        const waiters = this.drainWaiters.get(sessionId);
        if (waiters) {
          this.drainWaiters.delete(sessionId);
          for (const resolve of waiters) resolve();
        }
      } else {
        this.activeWrites.set(sessionId, next);
      }
    };
  }

  /**
   * Runs a synchronous write guarded by the deletion fence.
   * Returns `undefined` without calling `fn` if deletion is pending or tombstoned.
   */
  withWriteSync<T>(sessionId: string, fn: () => T): T | undefined {
    const release = this.beginWrite(sessionId);
    if (!release) return undefined;
    try {
      return fn();
    } finally {
      release();
    }
  }

  /**
   * Runs an async write guarded by the deletion fence.
   */
  async withWriteAsync<T>(sessionId: string, fn: () => Promise<T>): Promise<T | undefined> {
    const release = this.beginWrite(sessionId);
    if (!release) return undefined;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Marks `sessionId` as pending deletion + tombstoned, aborts all registered
   * background controllers, runs `cleanupSync`, and clears pending state once drained.
   */
  deleteSync(sessionId: string, cleanupSync: () => void): void {
    if (!sessionId) return;
    this.pendingDeletions.add(sessionId);
    this.recordTombstone(sessionId);
    this.abortAllForSession(sessionId);
    try {
      cleanupSync();
    } finally {
      if ((this.activeWrites.get(sessionId) ?? 0) === 0) {
        this.pendingDeletions.delete(sessionId);
      } else {
        const waiters = this.drainWaiters.get(sessionId) ?? [];
        waiters.push(() => {
          this.pendingDeletions.delete(sessionId);
        });
        this.drainWaiters.set(sessionId, waiters);
      }
    }
  }

  /**
   * Async deletion fence: blocks new writes immediately, aborts background tasks,
   * waits up to `waitTimeoutMs` for active writes to drain, then executes `cleanup`.
   */
  async runDeletion<T>(
    sessionId: string,
    cleanup: () => Promise<T> | T,
    waitTimeoutMs = 500,
  ): Promise<T> {
    this.pendingDeletions.add(sessionId);
    this.recordTombstone(sessionId);
    this.abortAllForSession(sessionId);
    try {
      if ((this.activeWrites.get(sessionId) ?? 0) > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.max(20, waitTimeoutMs));
          const waiters = this.drainWaiters.get(sessionId) ?? [];
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
          this.drainWaiters.set(sessionId, waiters);
        });
      }
      return await cleanup();
    } finally {
      this.pendingDeletions.delete(sessionId);
    }
  }
}
