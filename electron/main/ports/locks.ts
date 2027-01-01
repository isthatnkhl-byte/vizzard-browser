export type WorkLane = "interactive" | "background" | "maintenance";

export const TURN_LEASE_MS = 60_000;
export const TURN_HEARTBEAT_MS = 20_000;
export const TURN_MAX_WALL_CLOCK_MS = 30 * 60_000;
export const BURST_COALESCE_MS = 900;

export const HANDED_OFF_TOOLS: ReadonlySet<string> = new Set([
  "ask_user",
  "send_message",
  "share_file",
  "create_audio",
  "memory",
  "memory_search",
  "memory_save",
  "memory_forget",
  "vizzard",
  "react_to_message",
  "skills",
  "task",
  "tool_search",
]);

export interface WorkAdmissionMetrics {
  pending: number;
  completed: number;
  rejected: number;
  byLane: Record<WorkLane, number>;
  pausedLanes: WorkLane[];
}

export interface WorkEnterOptions {
  lane?: WorkLane;
  signal?: AbortSignal;
}

export interface WorkAdmissionPort {
  enter(options?: WorkEnterOptions): (() => void) | undefined;
  run<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    options?: WorkEnterOptions,
  ): Promise<T> | undefined;
  pause(lane?: WorkLane): void;
  resume(lane?: WorkLane): void;
  close(): void;
  drain(deadline: number): Promise<void>;
  metrics(): WorkAdmissionMetrics;
  readonly paused: boolean;
  readonly closed: boolean;
  readonly pending: number;
}

export interface WorkConsumersPort {
  register(input: { start(): Promise<string>; stop(id: string): Promise<void> }): Promise<void>;
  close(): Promise<void>;
}

export interface TurnLeaseHandle {
  readonly turnId: string;
  readonly ownerId: string;
  readonly fenceToken: number;
  readonly signal: AbortSignal;
  readonly leaseExpiresAt: string;
  isLost(): boolean;
  isTimedOut(): boolean;
  renew(): boolean;
  release(status?: "succeeded" | "failed" | "cancelled", errorText?: string): void;
}

export interface TurnLockOptions {
  turnId: string;
  ownerId?: string;
  leaseMs?: number;
  heartbeatMs?: number;
  maxWallClockMs?: number;
  preClaimedFenceToken?: number;
  signal?: AbortSignal;
  onLeaseLost?: (reason: "fence_mismatch" | "expired" | "wall_clock" | "aborted") => void;
}

export interface CoalescedTurnBatch {
  leaderTurnId: string;
  threadId: string;
  sessionId: string;
  fenceToken: number;
  combinedPrompt: string;
  messageIds: string[];
  batch: {
    total: number;
    entries: Array<{
      turnId: string;
      messageId: string;
      text: string;
      index: number;
    }>;
  };
}

export interface LockPort {
  withLock?<T>(key: string, fn: () => Promise<T>): Promise<T>;
  withTurnLock<T>(
    turnId: string,
    fn: (fenceToken: number, signal?: AbortSignal) => Promise<T>,
  ): Promise<T>;
  lockProactivity?<T>(fn: () => Promise<T>): Promise<T>;
  lockSetup?<T>(fn: () => Promise<T>): Promise<T>;
}
