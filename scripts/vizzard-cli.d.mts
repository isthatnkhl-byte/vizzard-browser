export interface ParsedCliArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

export interface RunCliDeps {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs;
export function resolveTarget(
  rawTarget: string,
  mode?: "click" | "type",
): Record<string, unknown>;
export function extractInteractiveSnapshot(rawText: string): string;
export function parseMcpHttpResponse(contentType: string, bodyText: string): unknown;
export function parseRectFlag(rawRect: string): {
  x: number;
  y: number;
  width: number;
  height: number;
};
export function pickTabIdFromTabsOutput(text: string): string | null;
export function createMcpClient(opts: {
  endpoint: string;
  token: string;
  fetchImpl?: typeof fetch;
}): {
  connect(): Promise<void>;
  listTools(): Promise<Array<{ name: string; description?: string }>>;
  callTool(name: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
};
export function runCli(argv: string[], deps?: RunCliDeps): Promise<number>;
