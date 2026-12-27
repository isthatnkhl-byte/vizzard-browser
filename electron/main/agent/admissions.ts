import { AsyncLocalStorage } from "node:async_hooks";

export class AdmissionPausedError extends Error {
  readonly code = "ADMISSION_PAUSED";

  constructor(
    message = "Tool call aborted because a parallel step paused for owner confirmation or input.",
  ) {
    super(message);
    this.name = "AdmissionPausedError";
  }
}

export interface AdmissionGate {
  readonly asked: boolean;
  admit(asks: boolean, read?: boolean): Promise<void>;
}

export interface AdmittedCall {
  readonly gate: AdmissionGate;
  readonly signal: AbortSignal;
  settle(): void;
}

export interface StepAdmissionMetrics {
  started: number;
  completed: number;
  abortedByPause: number;
  paused: boolean;
  activeReads: number;
}

const admissionStorage = new AsyncLocalStorage<AdmissionGate>();

/**
 * Returns the active AsyncLocalStorage admission gate inside a tool invocation, if any.
 */
export function getCurrentAdmissionGate(): AdmissionGate | undefined {
  return admissionStorage.getStore();
}

/**
 * Coordinates parallel tool calls within an agent step so that:
 * 1) Read-only calls run concurrently up to `maxConcurrentReads` without tab thrashing;
 * 2) Non-readonly mutating calls serialize cleanly without overlapping side effects; and
 * 3) The moment any sibling call pauses for user approval/takeover/question (`admit(true)`),
 *    all pending/remaining parallel siblings are aborted and rejected immediately.
 */
export class StepAdmissions {
  private asked = false;
  private chain: Promise<void> = Promise.resolve();
  private readonly siblingControllers = new Set<AbortController>();
  private readonly parentSignal?: AbortSignal;
  private readonly maxConcurrentReads: number;
  private activeReads = 0;
  private readonly readWaiters: Array<() => void> = [];
  private startedCount = 0;
  private completedCount = 0;
  private abortedByPauseCount = 0;

  constructor(
    parentSignal?: AbortSignal,
    opts?: { maxConcurrentReads?: number },
  ) {
    this.parentSignal = parentSignal;
    this.maxConcurrentReads = Math.max(1, Math.min(32, opts?.maxConcurrentReads ?? 6));
  }

  wasPaused(): boolean {
    return this.asked;
  }

  metrics(): StepAdmissionMetrics {
    return {
      started: this.startedCount,
      completed: this.completedCount,
      abortedByPause: this.abortedByPauseCount,
      paused: this.asked,
      activeReads: this.activeReads,
    };
  }

  reset(): void {
    this.asked = false;
    while (this.readWaiters.length > 0) {
      this.readWaiters.shift()?.();
    }
    for (const ctrl of this.siblingControllers) {
      if (!ctrl.signal.aborted) {
        ctrl.abort(new AdmissionPausedError());
      }
    }
    this.siblingControllers.clear();
  }

  beginCall(callSignal?: AbortSignal): AdmittedCall {
    this.startedCount += 1;
    const controller = new AbortController();
    this.siblingControllers.add(controller);

    const onAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(
          callSignal?.reason ?? this.parentSignal?.reason ?? new AdmissionPausedError(),
        );
      }
    };
    this.parentSignal?.addEventListener("abort", onAbort, { once: true });
    callSignal?.addEventListener("abort", onAbort, { once: true });

    if (this.asked) {
      controller.abort(new AdmissionPausedError());
    }

    const releases: Array<() => void> = [];
    let settled = false;
    let holdsMutateLock = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      holdsMutateLock = false;
      this.completedCount += 1;
      this.siblingControllers.delete(controller);
      this.parentSignal?.removeEventListener("abort", onAbort);
      callSignal?.removeEventListener("abort", onAbort);
      while (releases.length > 0) {
        releases.pop()?.();
      }
    };

    const triggerPause = () => {
      this.asked = true;
      while (this.readWaiters.length > 0) {
        this.readWaiters.shift()?.();
      }
      for (const sibling of this.siblingControllers) {
        if (sibling !== controller && !sibling.signal.aborted) {
          sibling.abort(new AdmissionPausedError());
        }
      }
    };

    const waitForPrevAbortable = (prev: Promise<void>) =>
      new Promise<void>((resolve, reject) => {
        if (controller.signal.aborted) {
          reject(controller.signal.reason ?? new AdmissionPausedError());
          return;
        }
        let done = false;
        const onWaitAbort = () => {
          if (done) return;
          done = true;
          reject(controller.signal.reason ?? new AdmissionPausedError());
        };
        controller.signal.addEventListener("abort", onWaitAbort, { once: true });
        prev.then(
          () => {
            if (done) return;
            done = true;
            controller.signal.removeEventListener("abort", onWaitAbort);
            resolve();
          },
          () => {
            if (done) return;
            done = true;
            controller.signal.removeEventListener("abort", onWaitAbort);
            resolve();
          },
        );
      });

    const gate: AdmissionGate = {
      get asked(): boolean {
        return controller.signal.aborted;
      },
      admit: async (asks: boolean, read = false): Promise<void> => {
        if (this.parentSignal?.aborted) {
          throw this.parentSignal.reason;
        }
        if (this.asked || controller.signal.aborted) {
          this.abortedByPauseCount += 1;
          throw new AdmissionPausedError();
        }
        // Re-entrant call from an invocation that already holds the serialized mutate lock
        // (e.g., external_mcp_call upgrading to pause for owner confirmation): never await our own chain node.
        if (holdsMutateLock) {
          if (asks) triggerPause();
          return;
        }
        if (read && !asks) {
          while (this.activeReads >= this.maxConcurrentReads) {
            await new Promise<void>((resolve, reject) => {
              let settled = false;
              const removeWaiter = () => {
                const index = this.readWaiters.indexOf(wake);
                if (index >= 0) this.readWaiters.splice(index, 1);
              };
              const finish = (error?: unknown, failed = false) => {
                if (settled) return;
                settled = true;
                removeWaiter();
                controller.signal.removeEventListener("abort", onAbort);
                if (failed) reject(error);
                else resolve();
              };
              const wake = () => finish();
              const onAbort = () => finish(controller.signal.reason, true);
              this.readWaiters.push(wake);
              controller.signal.addEventListener("abort", onAbort, { once: true });
              if (controller.signal.aborted) onAbort();
            });
          }
          if (this.parentSignal?.aborted) {
            throw this.parentSignal.reason;
          }
          if (this.asked || controller.signal.aborted) {
            this.abortedByPauseCount += 1;
            throw new AdmissionPausedError();
          }
          this.activeReads += 1;
          let released = false;
          releases.push(() => {
            if (released) return;
            released = true;
            this.activeReads = Math.max(0, this.activeReads - 1);
            this.readWaiters.shift()?.();
          });
          return;
        }

        const prev = this.chain;
        let nextRelease!: () => void;
        this.chain = new Promise<void>((resolve) => {
          nextRelease = resolve;
        });
        releases.push(nextRelease);

        try {
          await waitForPrevAbortable(prev);
          if (this.parentSignal?.aborted) {
            throw this.parentSignal.reason;
          }
          if (this.asked || controller.signal.aborted) {
            this.abortedByPauseCount += 1;
            throw new AdmissionPausedError();
          }
          holdsMutateLock = true;
          if (asks) {
            triggerPause();
          }
        } catch (err) {
          nextRelease();
          throw err;
        }
      },
    };

    return { gate, signal: controller.signal, settle };
  }

  async run<T>(
    operation: (callSignal: AbortSignal) => Promise<T>,
    callSignal?: AbortSignal,
  ): Promise<T> {
    const admitted = this.beginCall(callSignal);
    try {
      return await admissionStorage.run(admitted.gate, () =>
        operation(admitted.signal),
      );
    } finally {
      admitted.settle();
    }
  }
}
