import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConversationTurn } from "./models";

export const MAXIMUM_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
export const REBASE_AT_BYTES = 8 * 1024 * 1024;
export const CHECKPOINT_KEPT_IMAGES = 4;
export const REMOVED_IMAGE_TEXT =
  "An earlier image was removed from context. Take a new screenshot or read the file again if you need it.";
export const RECOVERY_CONTEXT_TEXT =
  "Earlier context remains in saved history or workspace files. Read the source before using missing facts. Do not repeat completed or uncertain actions.";
export const INTERRUPTED_TOOL_TEXT =
  "This action was interrupted. Its outcome is unknown; check before doing it again.";

export interface CheckpointContentPart {
  type: "text" | "thinking" | "toolCall" | "image";
  text?: string;
  thinking?: string;
  thinkingSignature?: string;
  redacted?: boolean;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface CheckpointMessage {
  id: string;
  role: "user" | "assistant" | "toolResult" | "compaction";
  content: CheckpointContentPart[] | string;
  stopReason?: "stop" | "toolUse" | "length" | "aborted" | "error";
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  deleted?: boolean;
  timestamp: number;
  summary?: string;
  tokensBefore?: number;
}

export interface CheckpointEntry {
  type: "session" | "message" | "request_start" | "compaction";
  id: string;
  parentId: string | null;
  at: number;
  message?: CheckpointMessage;
  summary?: string;
  tokensBefore?: number;
}

/**
 * Normalizes incomplete or corrupted assistant content blocks, keeping redacted thinking
 * only when a valid `thinkingSignature` is present.
 */
export function completeAssistantMessage<
  T extends { role: string; content: CheckpointContentPart[] | unknown },
>(message: T): T {
  if (message.role !== "assistant") return message;
  if (!Array.isArray(message.content)) {
    return { ...message, content: [] };
  }
  let changed = false;
  const content = message.content.flatMap((part) => {
    if (!part || typeof part !== "object") {
      changed = true;
      return [];
    }
    const block = part as CheckpointContentPart;
    if (block.type === "text" && typeof block.text !== "string") {
      changed = true;
      return [{ ...block, text: "" }];
    }
    if (block.type === "thinking" && typeof block.thinking !== "string") {
      changed = true;
      return block.redacted &&
        typeof block.thinkingSignature === "string" &&
        block.thinkingSignature.length > 0
        ? [{ ...block, thinking: "[Reasoning redacted]" }]
        : [];
    }
    return [block];
  });
  return changed ? { ...message, content } : message;
}

/**
 * Drops trailing failed/orphan turn batches occurring after the last completed assistant
 * answer (`stopReason === 'stop' | 'toolUse' | 'length'`).
 */
export function dropFailedInput(messages: CheckpointMessage[]): {
  messages: CheckpointMessage[];
  droppedCount: number;
} {
  const active = messages.filter((m) => !m.deleted);
  let failedIdx = -1;
  let answeredIdx = -1;

  for (let i = 0; i < active.length; i++) {
    const m = active[i]!;
    if (m.role === "assistant") {
      if (m.stopReason === "error") failedIdx = i;
      if (m.stopReason === "stop" || m.stopReason === "toolUse" || m.stopReason === "length") {
        answeredIdx = i;
      }
    }
  }

  if (failedIdx <= answeredIdx) {
    return { messages: active, droppedCount: 0 };
  }

  let droppedCount = 0;
  let hadCompaction = false;
  const next: CheckpointMessage[] = [];
  for (let i = 0; i < active.length; i++) {
    const m = active[i]!;
    if (i > answeredIdx && i <= failedIdx) {
      if (m.role === "compaction") hadCompaction = true;
      if (m.role === "user" || m.role === "toolResult" || m.role === "assistant") {
        droppedCount++;
        continue;
      }
    }
    next.push(m);
  }

  if (hadCompaction) {
    const prior = active.slice(0, answeredIdx + 1).findLast((m) => m.role === "compaction");
    next.push({
      id: `compaction-recover-${Date.now()}`,
      role: "compaction",
      content: prior?.summary ?? RECOVERY_CONTEXT_TEXT,
      summary: prior?.summary ?? RECOVERY_CONTEXT_TEXT,
      tokensBefore: prior?.tokensBefore ?? 0,
      timestamp: Date.now(),
    });
  }

  return { messages: next, droppedCount };
}

/**
 * Closes any dangling `toolCall` blocks on the last non-aborted/non-error assistant message
 * by synthesizing error `toolResult` messages so resumed provider requests never fail schema validation.
 */
export function closeInterruptedCalls(messages: CheckpointMessage[]): {
  messages: CheckpointMessage[];
  synthesized: CheckpointMessage[];
} {
  const lastAssistantIdx = messages.findLastIndex((m) => m.role === "assistant");
  if (lastAssistantIdx < 0) return { messages, synthesized: [] };

  const assistant = messages[lastAssistantIdx]!;
  if (assistant.stopReason === "aborted" || assistant.stopReason === "error") {
    return { messages, synthesized: [] };
  }

  const parts = Array.isArray(assistant.content) ? assistant.content : [];
  const answered = new Set(
    messages
      .slice(lastAssistantIdx + 1)
      .flatMap((m) => (m.role === "toolResult" && m.toolCallId ? [m.toolCallId] : [])),
  );

  const synthesized: CheckpointMessage[] = [];
  for (const call of parts) {
    if (call.type !== "toolCall" || !call.id || answered.has(call.id)) continue;
    synthesized.push({
      id: `interrupted-${call.id}`,
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name ?? "unknown_tool",
      content: [{ type: "text", text: INTERRUPTED_TOOL_TEXT }],
      isError: true,
      timestamp: Date.now(),
    });
  }

  return {
    messages: synthesized.length ? [...messages, ...synthesized] : messages,
    synthesized,
  };
}

/**
 * Rebases transcript messages, capping retained tool-result images strictly to `keptImages = 4`
 * oldest-first while preserving assistant messages, tool calls, and compaction summaries.
 */
export function rebaseCheckpointMessages(
  messages: CheckpointMessage[],
  kept = CHECKPOINT_KEPT_IMAGES,
): CheckpointMessage[] {
  let images = messages.reduce(
    (count, msg) =>
      msg.role === "toolResult" && Array.isArray(msg.content)
        ? count + msg.content.filter((p) => p.type === "image").length
        : count,
    0,
  );

  return messages.map((msg) => {
    const repaired = completeAssistantMessage(msg);
    if (repaired.role === "toolResult" && Array.isArray(repaired.content)) {
      const nextContent = repaired.content.map((part) => {
        if (part.type === "image" && images-- > kept) {
          return { type: "text" as const, text: REMOVED_IMAGE_TEXT };
        }
        return part;
      });
      return { ...repaired, content: nextContent };
    }
    return repaired;
  });
}

/**
 * Closes any incomplete toolCalls on ConversationTurn[] arrays used inside AiAgentLoop.
 */
export function closeInterruptedConversationTurns(
  turns: ConversationTurn[],
): ConversationTurn[] {
  const lastAssistantIdx = turns.findLastIndex((t) => t.role === "assistant");
  if (lastAssistantIdx < 0) return turns;
  const lastAssistant = turns[lastAssistantIdx]!;
  if (!lastAssistant.toolCalls?.length) return turns;

  const answeredIds = new Set(
    turns
      .slice(lastAssistantIdx + 1)
      .flatMap((t) => (t.role === "user" && t.toolResults ? t.toolResults.map((tr) => tr.id) : [])),
  );

  const missing = lastAssistant.toolCalls.filter((tc) => !answeredIds.has(tc.id));
  if (!missing.length) return turns;

  return [
    ...turns,
    {
      role: "user",
      text: "Interrupted tool execution results attached.",
      toolResults: missing.map((tc) => ({
        id: tc.id,
        name: tc.name,
        output: INTERRUPTED_TOOL_TEXT,
        isError: true,
      })),
    },
  ];
}

/**
 * Atomic JSONL checkpoint manager with >8 MiB rebase & crash recovery guarantees.
 */
export class SessionCheckpointStore {
  private readonly sessionRoot: string;
  private readonly rebaseAtBytes: number;

  constructor(sessionRoot: string, rebaseAtBytes = REBASE_AT_BYTES) {
    this.sessionRoot = sessionRoot;
    this.rebaseAtBytes = rebaseAtBytes;
  }

  fileForThread(threadId: string): string {
    const hash = createHash("sha256").update(threadId).digest("hex").slice(0, 24);
    return join(this.sessionRoot, `${hash}.jsonl`);
  }

  deleteThread(threadId: string): void {
    try {
      const target = this.fileForThread(threadId);
      if (existsSync(target)) {
        unlinkSync(target);
      }
    } catch {
      // Non-fatal cleanup error
    }
  }

  saveMessages(threadId: string, messages: CheckpointMessage[]): {
    rebased: boolean;
    bytes: number;
    path: string;
  } {
    if (threadId.startsWith("incognito:") || threadId === "__incognito__") {
      return { rebased: false, bytes: 0, path: "" };
    }
    mkdirSync(this.sessionRoot, { recursive: true, mode: 0o700 });
    const filePath = this.fileForThread(threadId);
    const cleaned = closeInterruptedCalls(
      dropFailedInput(messages.map((m) => completeAssistantMessage(m))).messages,
    ).messages;

    const lines = [
      JSON.stringify({ type: "session", id: threadId, at: Date.now() }),
      ...cleaned.map((m) => JSON.stringify({ type: "message", message: m })),
    ];
    let payload = `${lines.join("\n")}\n`;
    let rebased = false;

    if (Buffer.byteLength(payload, "utf8") > this.rebaseAtBytes) {
      rebased = true;
      const compacted = rebaseCheckpointMessages(cleaned, CHECKPOINT_KEPT_IMAGES);
      const rebasedLines = [
        JSON.stringify({ type: "session", id: threadId, at: Date.now() }),
        ...compacted.map((m) => JSON.stringify({ type: "message", message: m })),
      ];
      payload = `${rebasedLines.join("\n")}\n`;
    }

    const tmpPath = `${filePath}.tmp`;
    writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, filePath);
    return {
      rebased,
      bytes: Buffer.byteLength(payload, "utf8"),
      path: filePath,
    };
  }

  loadRecovered(threadId: string): {
    messages: CheckpointMessage[];
    rebased: boolean;
  } {
    const filePath = this.fileForThread(threadId);
    if (!existsSync(filePath)) return { messages: [], rebased: false };
    const size = statSync(filePath).size;
    if (size > MAXIMUM_TRANSCRIPT_BYTES) {
      throw new Error(
        "The assistant session exceeded maximum transcript size and cannot be opened safely.",
      );
    }

    const rawLines = readFileSync(filePath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean);
    const parsed: CheckpointMessage[] = [];
    for (const line of rawLines.slice(1)) {
      try {
        const entry = JSON.parse(line) as { type?: string; message?: CheckpointMessage };
        if (entry.type === "message" && entry.message) {
          parsed.push(completeAssistantMessage(entry.message));
        }
      } catch {
        // Ignore truncated final tail line from hard crash
      }
    }

    const repaired = closeInterruptedCalls(dropFailedInput(parsed).messages).messages;
    if (size > this.rebaseAtBytes) {
      const compacted = rebaseCheckpointMessages(repaired, CHECKPOINT_KEPT_IMAGES);
      this.saveMessages(threadId, compacted);
      return { messages: compacted, rebased: true };
    }
    return { messages: repaired, rebased: false };
  }
}
