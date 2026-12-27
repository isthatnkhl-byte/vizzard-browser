import type { ObservationBatch, ObservationQuery } from "./proactivity";

export class ScheduledAppReadError extends Error {}

export class IntegrationInboxCursorExpired extends Error {}

export class IntegrationInboxTransientError extends Error {
  readonly retryAfterMs: number;
  readonly status?: number;
  readonly code?: string;

  constructor(status?: number, code?: string) {
    super(
      `The inbox check temporarily failed${status ? ` (HTTP ${status})` : ""}${code ? `: ${code}` : ""}.`,
    );
    this.name = "IntegrationInboxTransientError";
    this.status = status;
    this.code = code;
    this.retryAfterMs = code === "public_budget_exceeded" ? 300_000 : 60_000;
  }
}

export class IntegrationPermissionError extends Error {}

export interface SentEmail {
  from: string;
  to: string[];
  automated: boolean;
  text: string;
}

export interface InboxSnippet {
  subject: string;
  snippet: string;
}

export interface InboxThread {
  subject: string;
  from: string;
  received: string;
  messages: number;
  waitingOnYou: boolean;
  flagged: boolean;
  automated: boolean;
  text: string;
}

export interface ActivityReader {
  read(
    accountId: string,
    input: Omit<ObservationQuery, "revision">,
    signal: AbortSignal,
  ): Promise<ObservationBatch>;
  changeToken?(accountId: string, signal: AbortSignal): Promise<string>;
  identity?(accountId: string, email: string | null): string;
}

export interface McpIntegrationPort {
  listConnectedServers(): Promise<Array<{ slug: string; name: string; status: string }>>;
  listTools?(serverSlug: string, forceRefresh?: boolean, signal?: AbortSignal): Promise<Array<{
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
    readOnly: boolean;
  }>>;
  refreshTools?(serverSlug: string, signal?: AbortSignal): Promise<Array<{
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
    readOnly: boolean;
  }>>;
  getCachedTools?(serverSlug: string): Array<{
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
    readOnly: boolean;
  }>;
  callTool(
    serverSlug: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown>;
  listConnections?(): Promise<Array<{
    id: string;
    name: string;
    endpoint: string;
    transport?: "http" | "stdio";
    authType: "none" | "bearer" | "oauth";
    status: string;
    toolCount: number;
    error?: string;
  }>>;
  connectServer?(input: {
    id?: string;
    name: string;
    transport?: "http" | "stdio";
    endpoint?: string;
    authType: "none" | "bearer" | "oauth";
    secret?: string;
    scopes?: string;
    clientId?: string;
    clientSecret?: string;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;
  }): Promise<{
    id: string;
    name: string;
    endpoint: string;
    transport?: "http" | "stdio";
    authType: "none" | "bearer" | "oauth";
    status: string;
    toolCount: number;
  }>;
  removeServer?(id: string): Promise<boolean>;
  cancelPendingOAuth?(): number;
  probeLocalN8n?(): Promise<{ found: boolean; endpoint: string }>;
  activity?: Readonly<Record<string, ActivityReader>>;
  close(): Promise<void>;
}
