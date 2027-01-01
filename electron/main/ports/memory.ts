import type { ModelEffort } from "./models";

export type MemoryArea = "about" | "preferences" | "people" | "routines" | "lessons";
export type MemoryStatus = "tentative" | "observed" | "stated";

export type CuratorTaskKind =
  | "reflect"
  | "remember"
  | "recall"
  | "review"
  | "access"
  | "style"
  | "skill"
  | "plan"
  | "ideas"
  | "brief"
  | "vision"
  | "classify"
  | "activity"
  | "attention"
  | "check";

export interface MemoryNote {
  id: string;
  area: MemoryArea;
  slug: string;
  text: string;
  abstract?: string;
  status: MemoryStatus;
  sources: string[];
  quote?: string;
  updatedAt: string;
  expires?: string;
}

export interface MemoryBrief {
  mode: "personalize" | "recall" | "aggregate";
  facts: MemoryNote[];
  messages: Array<{
    id: string;
    role: string;
    text: string;
    at: string;
    shortened: boolean;
  }>;
  searches: Array<{
    query: string;
    totalMatches: number;
    complete: boolean;
    nextCursor: string | null;
  }>;
  graphFacts?: string[];
  activityCards?: Array<{
    url: string;
    title: string;
    summary: string;
    visitedAt: string;
  }>;
  truncated?: boolean;
}

export interface CuratorImage {
  data: string;
  mimeType: string;
}

export interface MemoryCuratorPort {
  id: string;
  configured: boolean;
  curate(
    request: {
      task: CuratorTaskKind;
      instructions: string;
      input: object;
      responseSchema?: Record<string, unknown>;
      images?: CuratorImage[];
      automatic?: boolean;
      effort?: ModelEffort;
    },
    signal?: AbortSignal,
  ): Promise<unknown>;
}

export interface MemoryRecallPort {
  recall(
    context: {
      prompt: string;
      currentMessageId?: string;
      background?: boolean;
      proactivity?: boolean;
      taskContext?: boolean;
      timeZone?: string;
      recentHistory?: Array<{ role: string; text: string; at?: string }>;
    },
    signal?: AbortSignal,
  ): Promise<MemoryBrief | undefined>;
}
