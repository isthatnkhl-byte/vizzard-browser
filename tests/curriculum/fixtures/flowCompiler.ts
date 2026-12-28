export type FlowReach = "Public" | "Local" | "Loopback";

export interface RecordedHttpCall {
  method: string;
  url: string;
  status: number;
  mimeType: string;
  requestHeaders: Record<string, string>;
}

export interface CompiledFlowStep {
  method: string;
  urlTemplate: string;
  headers: Record<string, string>;
  reach: FlowReach;
}

const NOISE_PATH_RE = /\/(?:analytics|telemetry|collect|sentry|metrics|beacon|track)(?:\/|$)/i;
const PRIVATE_HEADER_RE = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-csrf-token|x-xsrf-token|x-api-key|x-auth-token)$/i;
const PUBLISHABLE_HEADER_RE = /^x-algolia-api-key$/i;

export function classifyReach(rawUrl: string): FlowReach {
  const u = new URL(rawUrl);
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return "Loopback";
  if (
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    /^172\.(?:1[6-9]|2\d|3[01])\./.test(host) ||
    host.startsWith("169.254.") ||
    host.endsWith(".local")
  ) {
    return "Local";
  }
  return "Public";
}

/**
 * Prototype T23 compiler mirroring vercel-labs/agent-browser/cli/src/native/flow/:
 * drops analytics/telemetry noise, strips secrets while keeping publishable keys,
 * templates user query values (>= 3 chars), and pins Reach for replay safety.
 */
export function compileHttpFlow(
  recorded: RecordedHttpCall[],
  opts: { queryTerm?: string; reach?: FlowReach } = {},
): CompiledFlowStep[] {
  const term = (opts.queryTerm ?? "").trim();
  const out: CompiledFlowStep[] = [];
  for (const call of recorded) {
    if (call.status < 200 || call.status >= 300) continue;
    if (!call.mimeType.toLowerCase().includes("json")) continue;
    let parsed: URL;
    try {
      parsed = new URL(call.url);
    } catch {
      continue;
    }
    if (NOISE_PATH_RE.test(parsed.pathname)) continue;

    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(call.requestHeaders)) {
      if (PUBLISHABLE_HEADER_RE.test(k)) {
        headers[k] = v;
        continue;
      }
      if (PRIVATE_HEADER_RE.test(k)) continue;
      headers[k] = v;
    }

    if (term.length >= 3) {
      for (const [qk, qv] of [...parsed.searchParams.entries()]) {
        if (qv === term) {
          parsed.searchParams.set(qk, "{{query}}");
        }
      }
    }

    const urlTemplate = parsed.href.replace(/%7B%7Bquery%7D%7D/gi, "{{query}}");
    out.push({
      method: call.method.toUpperCase(),
      urlTemplate,
      headers,
      reach: opts.reach ?? classifyReach(call.url),
    });
  }
  return out;
}

export function assertFlowReplayReach(step: CompiledFlowStep, targetUrl: string): void {
  const targetReach = classifyReach(targetUrl);
  if (step.reach === "Public" && targetReach !== "Public") {
    throw new Error(`flow_reach_blocked: Public-pinned flow refused ${targetReach} host (${targetUrl}).`);
  }
}
