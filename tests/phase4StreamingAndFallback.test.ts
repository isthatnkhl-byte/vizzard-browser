import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AiProviderConfig } from "../shared/types";
import {
  ClaudeAcpHost,
  formatVizzardMcpToolAppendix,
} from "../electron/main/agent/claudeAcpHost";
import {
  describeModelFailure,
  failureWindow,
  ModelCooldownTracker,
  modelFailure,
  redactSecretText,
} from "../electron/main/agent/failureTaxonomy";
import {
  candidateFitsRequest,
  streamWithFallback,
} from "../electron/main/agent/fallback";
import {
  EFFORT_LADDER,
  fetchProviderCatalog,
  lighterEffort,
  probeOllamaCapabilities,
  resolveModelSpec,
  supportedModel,
} from "../electron/main/agent/modelCatalog";
import {
  __setAllowLoopbackModelEndpointsForTests,
  collectStreamedTurn,
  extractTransportCause,
  localModelSilenceMs,
  modelFirstEventMs,
  modelStreamSilenceMs,
  normalizeTextContentParts,
  streamProviderTurn,
} from "../electron/main/agent/models";
import { AGENT_TOOL_DEFINITIONS } from "../electron/main/agent/toolExecutor";
import type { ModelStreamEvent } from "../electron/main/ports";

let server: http.Server;
let baseUrl = "";
const capturedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];

function writeSseChunk(res: http.ServerResponse, payload: unknown, eventName?: string): void {
  if (eventName) {
    res.write(`event: ${eventName}\n`);
  }
  const line = typeof payload === "string" ? payload : JSON.stringify(payload);
  res.write(`data: ${line}\n\n`);
}

beforeAll(async () => {
  __setAllowLoopbackModelEndpointsForTests(true);
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    const url = req.url || "/";
    capturedBodies.push({ url, body: parsedBody });

    if (url === "/api/show") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          capabilities: ["completion", "tools", "vision", "thinking"],
          model_info: { "llama.context_length": 131072 },
          parameters: "temperature 0.7\nnum_ctx 32768\nstop <|eot_id|>",
          thinking: { values: [false, "low", "medium", "high"] },
        }),
      );
      return;
    }

    if (url.startsWith("/anthropic/v1/messages")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      writeSseChunk(
        res,
        {
          type: "message_start",
          message: {
            usage: {
              input_tokens: 120,
              output_tokens: 1,
              cache_read_input_tokens: 80,
              cache_creation_input_tokens: 40,
            },
          },
        },
        "message_start",
      );
      writeSseChunk(
        res,
        { type: "content_block_start", index: 0, content_block: { type: "thinking" } },
        "content_block_start",
      );
      writeSseChunk(
        res,
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Checking page state." },
        },
        "content_block_delta",
      );
      writeSseChunk(
        res,
        { type: "content_block_start", index: 1, content_block: { type: "text" } },
        "content_block_start",
      );
      writeSseChunk(
        res,
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hello " } },
        "content_block_delta",
      );
      writeSseChunk(
        res,
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "world!" } },
        "content_block_delta",
      );
      writeSseChunk(
        res,
        {
          type: "content_block_start",
          index: 2,
          content_block: { type: "tool_use", id: "tool_1", name: "tab_read" },
        },
        "content_block_start",
      );
      writeSseChunk(
        res,
        {
          type: "content_block_delta",
          index: 2,
          delta: { type: "input_json_delta", partial_json: '{"inclu' },
        },
        "content_block_delta",
      );
      writeSseChunk(
        res,
        {
          type: "content_block_delta",
          index: 2,
          delta: { type: "input_json_delta", partial_json: 'deScreenshot":true}' },
        },
        "content_block_delta",
      );
      writeSseChunk(res, { type: "content_block_stop", index: 2 }, "content_block_stop");
      writeSseChunk(
        res,
        {
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: { output_tokens: 45 },
        },
        "message_delta",
      );
      res.end();
      return;
    }

    if (url.startsWith("/gemini/v1beta/models/")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      writeSseChunk(res, {
        candidates: [
          {
            content: {
              parts: [
                { text: "Plan step 1", thought: true, thoughtSignature: "sig_thought_1" },
                { text: "Opening link" },
              ],
            },
          },
        ],
      });
      writeSseChunk(res, {
        candidates: [
          {
            finishReason: "STOP",
            content: {
              parts: [
                {
                  functionCall: { name: "tab_click", args: { elementId: 42 } },
                  thoughtSignature: "sig_fc_999",
                },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 200,
          candidatesTokenCount: 30,
          totalTokenCount: 230,
        },
      });
      res.end();
      return;
    }

    if (url.startsWith("/openai/responses")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      writeSseChunk(
        res,
        { type: "response.reasoning_summary_text.delta", delta: "Analyzing form" },
        "response.reasoning_summary_text.delta",
      );
      writeSseChunk(
        res,
        { type: "response.output_text.delta", delta: "Done!" },
        "response.output_text.delta",
      );
      writeSseChunk(
        res,
        {
          type: "response.output_item.added",
          item: { id: "item_1", type: "function_call", call_id: "call_r1", name: "tab_list" },
        },
        "response.output_item.added",
      );
      writeSseChunk(
        res,
        { type: "response.function_call_arguments.delta", item_id: "item_1", delta: "{}" },
        "response.function_call_arguments.delta",
      );
      writeSseChunk(
        res,
        {
          type: "response.output_item.done",
          item: { id: "item_1", type: "function_call", call_id: "call_r1", name: "tab_list" },
        },
        "response.output_item.done",
      );
      writeSseChunk(
        res,
        {
          type: "response.completed",
          response: {
            status: "completed",
            usage: {
              input_tokens: 100,
              output_tokens: 25,
              input_tokens_details: { cached_tokens: 60 },
              total_tokens: 125,
            },
          },
        },
        "response.completed",
      );
      res.end();
      return;
    }

    if (url.startsWith("/rate-limited/chat/completions")) {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: { message: "Rate limit exceeded (RPM)", type: "rate_limit_error" },
        }),
      );
      return;
    }

    if (url.startsWith("/backup-ok/chat/completions")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      writeSseChunk(res, {
        choices: [{ delta: { content: "Backup answered " } }],
      });
      writeSseChunk(res, {
        choices: [{ delta: { content: "cleanly." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 },
      });
      writeSseChunk(res, "[DONE]");
      res.end();
      return;
    }

    if (url.startsWith("/stall-first-event/chat/completions")) {
      // Keep socket open without sending headers/body until client watchdog aborts
      req.on("close", () => {
        if (!res.writableEnded) res.end();
      });
      return;
    }

    if (url.startsWith("/stall-mid-stream/chat/completions")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      writeSseChunk(res, { choices: [{ delta: { content: "partial " } }] });
      req.on("close", () => {
        if (!res.writableEnded) res.end();
      });
      return;
    }

    if (url.startsWith("/array-parts/chat/completions")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      writeSseChunk(res, {
        choices: [
          {
            delta: {
              content: [{ type: "text", text: "PartA " }, { type: "text", text: "PartB" }],
            },
            finish_reason: "stop",
          },
        ],
      });
      writeSseChunk(res, "[DONE]");
      res.end();
      return;
    }

    if (url.startsWith("/openrouter/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "anthropic/claude-sonnet-4.5", context_length: 200000, architecture: { input_modalities: ["text", "image"] } },
            { id: "openai/gpt-image-1", context_length: 128000 },
            { id: "openai/whisper-large-v3", context_length: 32000 },
            { id: "xiaomi/mimo-v2.6-flash", context_length: 65536 },
          ],
        }),
      );
      return;
    }

    if (url === "/api/tags") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          models: [{ name: "llama3.1:latest" }, { name: "nomic-embed-text:latest" }],
        }),
      );
      return;
    }

    if (url.startsWith("/secret-fail/")) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(`{"error":{"message":"Invalid key for ${req.url}"}}`);
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  __setAllowLoopbackModelEndpointsForTests(false);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("Phase 4: Streaming Multi-Provider Router, Fallback Chains & Watchdogs", () => {
  it("streams Anthropic Messages with explicit cache_control, thinking deltas, and chunked tool calls", async () => {
    const ai: AiProviderConfig = {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      apiKey: "test-key",
      baseUrl: `${baseUrl}/anthropic`,
      effort: "medium",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: true,
    };
    const spec = resolveModelSpec(ai);
    const deltaChunks: string[] = [];

    const reply = await collectStreamedTurn(
      streamProviderTurn({
        ai,
        spec,
        systemText: "Static preamble instructions",
        systemDynamicSuffix: "Volatile tab state",
        turns: [{ role: "user", text: "Read current tab" }],
        tools: AGENT_TOOL_DEFINITIONS,
      }),
      {
        onTextDelta: (_acc, delta) => deltaChunks.push(delta),
      },
    );

    expect(deltaChunks).toEqual(["Hello ", "world!"]);
    expect(reply.text).toBe("Hello world!");
    expect(reply.thinkingText).toBe("Checking page state.");
    expect(reply.toolCalls).toHaveLength(1);
    expect(reply.toolCalls[0]).toMatchObject({
      id: "tool_1",
      name: "tab_read",
      input: { includeScreenshot: true },
    });
    expect(reply.usage).toMatchObject({
      inputTokens: 120,
      outputTokens: 45,
      cacheReadTokens: 80,
      cacheWriteTokens: 40,
    });

    const sentReq = capturedBodies.find((r) => r.url === "/anthropic/v1/messages");
    expect(sentReq?.body.system).toEqual([
      {
        type: "text",
        text: "Static preamble instructions",
        cache_control: { type: "ephemeral" },
      },
      {
        type: "text",
        text: "Volatile tab state",
      },
    ]);
  });

  it("streams Gemini SSE chunks and preserves thoughtSignature verbatim inside rawGeminiParts", async () => {
    const ai: AiProviderConfig = {
      provider: "gemini",
      model: "gemini-2.5-flash",
      apiKey: "gemini-key",
      baseUrl: `${baseUrl}/gemini`,
      effort: "low",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: true,
    };
    const spec = resolveModelSpec(ai);

    const reply = await collectStreamedTurn(
      streamProviderTurn({
        ai,
        spec,
        systemText: "Browser system prompt",
        turns: [{ role: "user", text: "Click link 42" }],
        tools: AGENT_TOOL_DEFINITIONS,
      }),
    );

    expect(reply.text).toBe("Opening link");
    expect(reply.thinkingText).toBe("Plan step 1");
    expect(reply.toolCalls).toHaveLength(1);
    expect(reply.toolCalls[0].name).toBe("tab_click");
    expect(reply.toolCalls[0].thoughtSignature).toBe("sig_fc_999");
    expect(reply.rawGeminiParts).toEqual([
      { text: "Plan step 1", thought: true, thoughtSignature: "sig_thought_1" },
      { text: "Opening link" },
      {
        functionCall: { name: "tab_click", args: { elementId: 42 } },
        thoughtSignature: "sig_fc_999",
      },
    ]);
  });

  it("streams OpenAI Responses API for gpt-5 with prompt_cache_breakpoint", async () => {
    const ai: AiProviderConfig = {
      provider: "openai",
      model: "gpt-5",
      apiKey: "oai-key",
      baseUrl: `${baseUrl}/openai`,
      effort: "high",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: true,
    };
    const spec = resolveModelSpec(ai);
    expect(spec.api).toBe("openai-responses");

    const reply = await collectStreamedTurn(
      streamProviderTurn({
        ai,
        spec,
        systemText: "System instructions",
        turns: [{ role: "user", text: "List tabs" }],
        tools: AGENT_TOOL_DEFINITIONS,
      }),
    );

    expect(reply.text).toBe("Done!");
    expect(reply.thinkingText).toBe("Analyzing form");
    expect(reply.toolCalls[0]).toMatchObject({
      id: "call_r1",
      name: "tab_list",
      input: {},
    });
    expect(reply.usage?.cacheReadTokens).toBe(60);

    const sentReq = capturedBodies.find((r) => r.url === "/openai/responses");
    const input = sentReq?.body.input as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(input[0].role).toBe("developer");
    expect(input[0].content[0].prompt_cache_breakpoint).toEqual({ mode: "explicit" });
  });

  it("enforces watchdog constants and aborts hanging streams cleanly as timeout failures", async () => {
    expect(modelFirstEventMs).toBe(90_000);
    expect(modelStreamSilenceMs).toBe(600_000);
    expect(localModelSilenceMs).toBe(1_800_000);

    const stallAi: AiProviderConfig = {
      provider: "openai",
      model: "gpt-4o",
      apiKey: "k",
      baseUrl: `${baseUrl}/stall-first-event`,
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: true,
    };
    await expect(
      collectStreamedTurn(
        streamProviderTurn({
          ai: stallAi,
          spec: resolveModelSpec(stallAi),
          systemText: "sys",
          turns: [{ role: "user", text: "hi" }],
          tools: AGENT_TOOL_DEFINITIONS,
          timeouts: { firstEventMs: 80, streamSilenceMs: 120 },
        }),
      ),
    ).rejects.toThrow(/sent no response.*timed out/i);

    const midStallAi: AiProviderConfig = {
      ...stallAi,
      baseUrl: `${baseUrl}/stall-mid-stream`,
    };
    const seen: string[] = [];
    await expect(
      collectStreamedTurn(
        streamProviderTurn({
          ai: midStallAi,
          spec: resolveModelSpec(midStallAi),
          systemText: "sys",
          turns: [{ role: "user", text: "hi" }],
          tools: AGENT_TOOL_DEFINITIONS,
          timeouts: { firstEventMs: 150, streamSilenceMs: 80 },
        }),
        { onTextDelta: (_acc, d) => seen.push(d) },
      ),
    ).rejects.toThrow(/stopped responding.*timed out/i);
    expect(seen).toEqual(["partial "]);
  });

  it("executes 6-gate pre-answer HTTP 429 fallback without duplicate partial replies and honors exponential cooldowns", async () => {
    const cooldowns = new ModelCooldownTracker();
    const events: ModelStreamEvent[] = [];

    const ai: AiProviderConfig = {
      provider: "openai",
      model: "gpt-4o",
      apiKey: "k1",
      baseUrl: `${baseUrl}/rate-limited`,
      backups: [
        {
          provider: "openai",
          model: "gpt-4o-mini",
          apiKey: "k2",
          baseUrl: `${baseUrl}/backup-ok`,
        },
      ],
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: true,
    };

    const reply = await collectStreamedTurn(
      (async function* () {
        for await (const ev of streamWithFallback({
          ai,
          needsImages: false,
          estimatedTokens: 500,
          cooldowns,
          streamCandidate: (candidate, sig) =>
            streamProviderTurn({
              ai: candidate.config,
              spec: candidate.spec,
              systemText: "sys",
              turns: [{ role: "user", text: "hello" }],
              tools: AGENT_TOOL_DEFINITIONS,
              signal: sig,
            }),
        })) {
          events.push(ev);
          yield ev;
        }
      })(),
    );

    expect(reply.text).toBe("Backup answered cleanly.");
    // Start event buffered during failed primary and emitted only once on backup success
    expect(events.filter((e) => e.type === "start")).toHaveLength(1);
    expect(cooldowns.isCoolingDown("openai", "gpt-4o")).toBe(true);
    expect(cooldowns.isCoolingDown("openai", "gpt-4o-mini")).toBe(false);

    // Exponential cooldown backoff ladder: 2m -> 6m -> 18m -> 54m -> 162m -> 6h ceiling
    expect(failureWindow(1)).toBe(120_000);
    expect(failureWindow(2)).toBe(360_000);
    expect(failureWindow(3)).toBe(1_080_000);
    expect(failureWindow(6)).toBe(21_600_000);
  });

  it("blocks fallback when partial content already streamed, on primary context overflow, or missing image capability", async () => {
    const cooldowns = new ModelCooldownTracker();

    // 1. Candidate capability & 90% context threshold check
    const noImageSpec = resolveModelSpec({
      provider: "openai",
      model: "o3-mini",
      baseUrl: "",
      images: false,
      contextWindow: 100_000,
    });
    expect(candidateFitsRequest(noImageSpec, true, 1000)).toBe(false);
    expect(candidateFitsRequest(noImageSpec, false, 90_000)).toBe(false);
    expect(candidateFitsRequest(noImageSpec, false, 89_999)).toBe(true);

    // 2. Primary index 0 context overflow must NOT fall back to backup (triggers compaction instead)
    const overflowAi: AiProviderConfig = {
      provider: "openai",
      model: "gpt-4o",
      apiKey: "k",
      backups: [{ provider: "anthropic", model: "claude-sonnet-4-5" }],
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: true,
    };
    let attempts = 0;
    await expect(
      collectStreamedTurn(
        streamWithFallback({
          ai: overflowAi,
          needsImages: false,
          estimatedTokens: 1000,
          cooldowns,
          streamCandidate: async function* () {
            attempts++;
            yield {
              type: "error",
              error: new Error("HTTP 413: prompt is too long, context_length_exceeded"),
            };
          },
        }),
      ),
    ).rejects.toThrow(/context_length_exceeded/);
    expect(attempts).toBe(1);

    // 3. Partial answer already emitted -> must NOT stitch/switch to backup
    let partialAttempts = 0;
    await expect(
      collectStreamedTurn(
        streamWithFallback({
          ai: overflowAi,
          needsImages: false,
          estimatedTokens: 1000,
          cooldowns,
          streamCandidate: async function* () {
            partialAttempts++;
            yield { type: "start", provider: "openai", model: "gpt-4o" };
            yield { type: "text_delta", textDelta: "Already sent token" };
            yield { type: "error", error: new Error("HTTP 503: upstream terminated") };
          },
        }),
      ),
    ).rejects.toThrow(/503/);
    expect(partialAttempts).toBe(1);
  });

  it("enforces effort ladder, lighterEffort, provider quirks, and Ollama /api/show capability probing", async () => {
    expect(EFFORT_LADDER).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(lighterEffort(["off", "minimal", "low", "medium", "high"], "high")).toBe("low");
    expect(lighterEffort(["minimal", "medium", "high"], "medium")).toBe("minimal");
    expect(lighterEffort(["off", "low", "medium", "high"], "high", "compaction")).toBe("off");

    const groqQwen = supportedModel(
      resolveModelSpec({ provider: "groq", model: "qwen/qwen-2.5-32b" }),
    );
    expect(groqQwen.compat?.supportsDeveloperRole).toBe(false);

    const mimo = supportedModel(
      resolveModelSpec({ provider: "openrouter", model: "xiaomi/mimo-v2.6-flash" }),
    );
    expect(mimo.compat?.supportsStrictMode).toBe(false);

    const openrouterFree = supportedModel(
      resolveModelSpec({ provider: "openrouter", model: "openrouter/free" }),
    );
    expect(openrouterFree.compat?.thinkingLevelMap?.off).toBeNull();
    expect(openrouterFree.efforts).toContain("minimal");

    const localTrueFix = supportedModel({
      id: "local-qwen",
      name: "local-qwen",
      provider: "compatible",
      api: "openai-completions",
      reasoning: true,
      images: false,
      contextWindow: 32768,
      maxTokens: 4096,
      efforts: ["off", "low", "high"],
      compat: { thinkingLevelMap: { high: "true" } },
    });
    expect(localTrueFix.compat?.thinkingLevelMap?.high).toBe("high");

    const ollamaCaps = await probeOllamaCapabilities(baseUrl, "llama3.1");
    expect(ollamaCaps).toMatchObject({
      usable: true,
      images: true,
      contextWindow: 32768,
      thinkingLevelMap: {
        off: "none",
        minimal: null,
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: null,
        max: null,
      },
    });
  });

  it("classifies ModelFailure kinds and constructs MCP-aware ClaudeAcpHost args cleanly", () => {
    expect(modelFailure("Anthropic API HTTP 401: invalid_api_key").kind).toBe("authentication");
    expect(modelFailure("HTTP 403: Permission denied").kind).toBe("permission");
    expect(modelFailure("HTTP 429: too many requests").kind).toBe("rate_limited");
    expect(modelFailure("HTTP 429: Your prepayment credits are depleted").kind).toBe(
      "quota_exhausted",
    );
    expect(
      modelFailure("This model does not support tools / function calling").kind,
    ).toBe("tools_unsupported");
    expect(modelFailure("OpenAI sent no response for 90 seconds, timeout").kind).toBe("timeout");
    expect(modelFailure("HTTP 503: Service unavailable").kind).toBe("unavailable");
    expect(modelFailure("HTTP 413: request too large").kind).toBe("context_too_large");

    const summary = describeModelFailure(
      'openrouter/foo: {"error":{"message":"Your prepayment credits are depleted","code":402}}',
    );
    expect(summary?.kind).toBe("credits_depleted");

    const acp = new ClaudeAcpHost();
    const args = acp.buildCliArgs({
      prompt: "hello",
      model: "claude-sonnet-4-5",
      streamEvents: true,
      mcpServer: { command: "node", args: ["mcp.js"] },
      tools: AGENT_TOOL_DEFINITIONS,
    });
    expect(args).toContain("--output-format");
    expect(args).toContain("stream-json");
    expect(args).toContain("--mcp-config");
    expect(args).toContain("--allowedTools");
    expect(formatVizzardMcpToolAppendix(AGENT_TOOL_DEFINITIONS)).toContain(
      "mcp__vizzard__tab_click",
    );
  });

  it("redacts secrets in failures, normalizes array delta content, discovers live assistant catalogs, and meets Phase 4 benchmarks", async () => {
    // 1. Secret redaction across Gemini query param keys, Bearer tokens, and raw keys
    expect(
      redactSecretText(
        "POST https://generativelanguage.googleapis.com/v1beta/models/g?key=AIzaSecret123 Authorization: Bearer sk-live-987654",
        ["AIzaSecret123", "sk-live-987654"],
      ),
    ).not.toContain("AIzaSecret123");

    await expect(
      collectStreamedTurn(
        streamProviderTurn({
          ai: {
            provider: "gemini",
            model: "gemini-2.5-flash",
            apiKey: "AIzaSecretTestKey999",
            baseUrl: `${baseUrl}/secret-fail`,
            includeActiveTabScreenshot: false,
            rateLimiterEnabled: true,
          },
          spec: resolveModelSpec({ provider: "gemini", model: "gemini-2.5-flash" }),
          systemText: "sys",
          turns: [{ role: "user", text: "hi" }],
          tools: AGENT_TOOL_DEFINITIONS,
        }),
      ),
    ).rejects.not.toThrow(/AIzaSecretTestKey999/);

    // 2. Transport cause walker + array-typed OpenAI delta content normalization
    const nestedErr = Object.assign(new Error("fetch failed"), {
      cause: Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }),
    });
    expect(extractTransportCause(nestedErr)).toBe("ECONNREFUSED");
    expect(
      normalizeTextContentParts([{ type: "text", text: "Hello " }, "world"]),
    ).toBe("Hello world");

    const arrayReply = await collectStreamedTurn(
      streamProviderTurn({
        ai: {
          provider: "openai",
          model: "gpt-4o",
          apiKey: "k",
          baseUrl: `${baseUrl}/array-parts`,
          includeActiveTabScreenshot: false,
          rateLimiterEnabled: true,
        },
        spec: resolveModelSpec({ provider: "openai", model: "gpt-4o" }),
        systemText: "sys",
        turns: [{ role: "user", text: "hi" }],
        tools: AGENT_TOOL_DEFINITIONS,
      }),
    );
    expect(arrayReply.text).toBe("PartA PartB");

    // 3. Live catalog discovery filters specialist models & applies provider quirks
    const orCatalog = await fetchProviderCatalog({
      provider: "openrouter",
      apiKey: "or-key",
      baseUrl: `${baseUrl}/openrouter`,
    });
    expect(orCatalog.map((m) => m.id)).toEqual([
      "anthropic/claude-sonnet-4.5",
      "xiaomi/mimo-v2.6-flash",
    ]);
    expect(
      orCatalog.find((m) => m.id === "xiaomi/mimo-v2.6-flash")?.compat?.supportsStrictMode,
    ).toBe(false);

    const ollamaCatalog = await fetchProviderCatalog({
      provider: "ollama",
      baseUrl,
    });
    expect(ollamaCatalog.map((m) => m.id)).toEqual(["llama3.1:latest"]);
    expect(ollamaCatalog[0].contextWindow).toBe(32768);
    expect(ollamaCatalog[0].reasoning).toBe(true);

    // 4. Quantitative Benchmark: ModelFailure classification + 6-gate fallback throughput
    const t0 = performance.now();
    for (let i = 0; i < 2000; i++) {
      modelFailure(
        i % 2 === 0
          ? "HTTP 429: rate_limit_exceeded retryDelay: 5s"
          : "HTTP 503: upstream terminated (transport cause: ECONNRESET) [request phase: stream]",
      );
    }
    const elapsedClassifyMs = performance.now() - t0;
    console.log(
      `[BENCHMARK][Phase 4] 2,000x ModelFailure taxonomy classifications: ${elapsedClassifyMs.toFixed(1)}ms`,
    );
    expect(elapsedClassifyMs).toBeLessThan(1500);
  });
});
