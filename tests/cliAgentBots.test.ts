import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveEffectiveFastModel, selectStepModelConfig } from "../electron/main/agent/aiLoop";
import {
  ClaudeAcpHost,
  CLI_AGENT_PRESETS,
  extractCliStreamEvent,
  formatVizzardCliToolsSection,
  isCliAgentProvider,
  parseCliToolCallsFromText,
} from "../electron/main/agent/claudeAcpHost";
import {
  defaultBaseUrlForProvider,
  defaultModelForProvider,
  resolveModelSpec,
} from "../electron/main/agent/modelCatalog";
import { modelFailure } from "../electron/main/agent/failureTaxonomy";
import { collectStreamedTurn, streamProviderTurn } from "../electron/main/agent/models";
import {
  CLI_AGENT_BOT_PRESETS,
  getCliAgentBotMeta,
  isCliAgentProviderId,
} from "../shared/types";

describe("CLI Agent Bot Options (Antigravity, Claude, Codex, Gemini, OpenCode, Custom)", () => {
  it("registers all 6 CLI agent presets consistently across shared metadata and modelCatalog", () => {
    const ids = CLI_AGENT_BOT_PRESETS.map((p) => p.id);
    expect(ids).toEqual([
      "antigravity-cli",
      "claude-acp",
      "codex-cli",
      "gemini-cli",
      "opencode-cli",
      "custom-cli",
    ]);

    for (const meta of CLI_AGENT_BOT_PRESETS) {
      expect(isCliAgentProviderId(meta.id)).toBe(true);
      expect(isCliAgentProvider(meta.id)).toBe(true);
      expect(getCliAgentBotMeta(meta.id)?.label).toBe(CLI_AGENT_PRESETS[meta.id].label);
      expect(defaultBaseUrlForProvider(meta.id)).toBe("");
      expect(defaultModelForProvider(meta.id)).toBe(meta.defaultModel);

      const spec = resolveModelSpec({ provider: meta.id, model: "" });
      expect(spec.api).toBe(meta.id === "claude-acp" ? "claude-acp" : "cli-agent");
      expect(spec.id).toBe(meta.defaultModel);
    }
  });

  it("builds accurate non-interactive CLI args and guards against shell metacharacters", () => {
    const host = new ClaudeAcpHost();

    expect(
      host.buildCliArgs({
        agentProvider: "antigravity-cli",
        model: "gemini-2.5-pro",
        effort: "high",
        streamEvents: true,
        prompt: "Inspect page",
      }),
    ).toEqual([
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--model",
      "gemini-2.5-pro",
      "--effort",
      "high",
      "--disable-slash-commands",
      "-p=",
    ]);

    // Suffixed agy models already encode effort; omit redundant --effort flag
    expect(
      host.buildCliArgs({
        agentProvider: "antigravity-cli",
        model: "gemini-4-hydrogen-high",
        effort: "low",
        streamEvents: true,
        prompt: "Inspect page",
      }),
    ).toEqual([
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--model",
      "gemini-4-hydrogen-high",
      "--disable-slash-commands",
      "-p=",
    ]);

    // Stale cross-provider fastModel (gemini-3.5-flash-lite) is ignored on antigravity-cli
    const agyCfg = {
      provider: "antigravity-cli" as const,
      model: "gemini-4-hydrogen",
      fastModel: "gemini-3.5-flash-lite",
      apiKey: "",
      effort: "medium" as const,
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: false,
    };
    expect(resolveEffectiveFastModel(agyCfg)).toBeUndefined();
    expect(
      selectStepModelConfig(agyCfg, ["off", "low", "medium", "high"], {
        step: 1,
        previousStepRoutineOk: true,
      }).model,
    ).toBe("gemini-4-hydrogen");
    expect(
      resolveEffectiveFastModel({ ...agyCfg, fastModel: "gemini-helium-low" }),
    ).toBe("gemini-helium-low");

    expect(
      host.buildCliArgs({
        agentProvider: "claude-acp",
        model: "claude-sonnet-4-5",
        streamEvents: true,
        mcpServer: { command: "node", args: ["mcp.js"] },
        prompt: "Inspect page",
      }),
    ).toEqual(
      expect.arrayContaining(["-p", "--output-format", "stream-json", "--verbose", "--mcp-config"]),
    );

    expect(
      host.buildCliArgs({
        agentProvider: "codex-cli",
        model: "gpt-5",
        streamEvents: true,
        prompt: "Analyze",
      }),
    ).toEqual([
      "exec",
      "-s",
      "read-only",
      "-a",
      "never",
      "--skip-git-repo-check",
      "--json",
      "-c",
      'model="gpt-5"',
      "-",
    ]);

    expect(
      host.buildCliArgs({
        agentProvider: "gemini-cli",
        model: "gemini-2.5-pro",
        streamEvents: true,
        prompt: "Summarize",
      }),
    ).toEqual(["--output-format", "stream-json", "--model", "gemini-2.5-pro", "-p="]);

    expect(
      host.buildCliArgs({
        agentProvider: "opencode-cli",
        model: "anthropic/claude-sonnet-4-5",
        streamEvents: true,
        prompt: "Review",
      }),
    ).toEqual(["run", "--auto", "--format", "json", "--model", "anthropic/claude-sonnet-4-5"]);

    expect(() =>
      host.resolveExecutable({
        agentProvider: "antigravity-cli",
        executablePath: "agy & calc.exe",
        prompt: "test",
      }),
    ).toThrow(/Invalid CLI executable path/);

    expect(() =>
      host.resolveExecutable({
        agentProvider: "custom-cli",
        executablePath: "   ",
        prompt: "test",
      }),
    ).toThrow(/No CLI executable path configured/);
  });

  it("normalizes Antigravity, Claude, Codex, Gemini, OpenCode, and plain-text stdout streams", () => {
    expect(
      extractCliStreamEvent(
        JSON.stringify({
          event: "step_update",
          step_update: { step_type: "agent_response", text_delta: "Agy token" },
        }),
      ),
    ).toEqual({ delta: "Agy token" });

    expect(
      extractCliStreamEvent(
        JSON.stringify({
          event: "result",
          result: { status: "SUCCESS", response: "Done" },
        }),
      ),
    ).toEqual({ finalResult: "Done" });

    expect(
      extractCliStreamEvent(
        JSON.stringify({ event: { delta: { type: "text_delta", text: "Hello " } } }),
      ),
    ).toEqual({ delta: "Hello " });

    expect(
      extractCliStreamEvent(
        JSON.stringify({ type: "message", role: "assistant", content: "Gemini token" }),
      ),
    ).toEqual({ delta: "Gemini token" });

    expect(
      extractCliStreamEvent(
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Codex done" } }),
      ),
    ).toEqual({ finalResult: "Codex done" });

    expect(
      extractCliStreamEvent(
        JSON.stringify({ type: "text", part: { type: "text", text: "OpenCode chunk" } }),
      ),
    ).toEqual({ delta: "OpenCode chunk" });

    expect(extractCliStreamEvent("plain custom cli line")).toEqual({
      delta: "plain custom cli line\n",
    });
  });

  it("spawns CLI subprocess over stdin, streams JSONL deltas, redacts secrets on error, and integrates with streamProviderTurn", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-cli-bot-"));
    const scriptPath = path.join(tmpDir, "mock-agy.js");
    const wrapperPath =
      process.platform === "win32"
        ? path.join(tmpDir, "mock-agy.cmd")
        : path.join(tmpDir, "mock-agy.sh");

    fs.writeFileSync(
      scriptPath,
      [
        "let buf = '';",
        "process.stdin.on('data', (c) => { buf += c.toString(); });",
        "process.stdin.on('end', () => {",
        "  let promptText = buf.trim();",
        "  try { const parsed = JSON.parse(promptText); if (parsed?.message?.content) promptText = parsed.message.content; } catch {}",
        "  if (promptText.includes('TRIGGER_FAIL')) {",
        "    process.stderr.write('Auth error with key ' + (process.env.GEMINI_API_KEY || ''));",
        "    process.exit(1);",
        "  }",
        "  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'c1' }) + '\\n');",
        "  process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Antigravity reply: ' } }) + '\\n');",
        "  process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: promptText } }) + '\\n');",
        "  process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Antigravity reply: ' + promptText } }) + '\\n');",
        "});",
      ].join("\n"),
      "utf8",
    );

    if (process.platform === "win32") {
      fs.writeFileSync(
        wrapperPath,
        `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
        "utf8",
      );
    } else {
      fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, {
        mode: 0o755,
      });
    }

    try {
      const host = new ClaudeAcpHost();
      const deltas: string[] = [];
      const output = await host.runPrompt({
        agentProvider: "antigravity-cli",
        executablePath: wrapperPath,
        model: "gemini-2.5-pro",
        effort: "high",
        prompt: "Check live DOM",
        streamEvents: true,
        onDelta: (d) => deltas.push(d),
      });

      expect(output).toBe("Antigravity reply: Check live DOM");
      expect(deltas).toEqual(["Antigravity reply: ", "Check live DOM"]);

      // Secret redaction on CLI subprocess error
      await expect(
        host.runPrompt({
          agentProvider: "antigravity-cli",
          executablePath: wrapperPath,
          apiKey: "super-secret-agy-token-123",
          prompt: "TRIGGER_FAIL",
          streamEvents: true,
        }),
      ).rejects.not.toThrow(/super-secret-agy-token-123/);

      // Integration with streamProviderTurn
      const spec = resolveModelSpec({ provider: "antigravity-cli", model: "gemini-2.5-pro" });
      const turn = await collectStreamedTurn(
        streamProviderTurn({
          ai: {
            provider: "antigravity-cli",
            model: "gemini-2.5-pro",
            apiKey: "",
            cliExecutablePath: wrapperPath,
            effort: "medium",
            includeActiveTabScreenshot: false,
            rateLimiterEnabled: true,
          },
          spec,
          systemText: "System",
          turns: [{ role: "user", text: "Stream check" }],
          tools: [],
        }),
      );
      expect(turn.provider).toBe("antigravity-cli");
      expect(turn.text).toContain("Antigravity reply:");
      expect(turn.text).toContain("Stream check");

      expect(
        extractCliStreamEvent(
          JSON.stringify({
            event: "result",
            result: { status: "ERROR", error: "Your AI credits balance is too low to continue." },
          }),
        ),
      ).toEqual({ error: "Your AI credits balance is too low to continue." });
      expect(modelFailure("Your AI credits balance is too low to continue.").kind).toBe(
        "quota_exhausted",
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("advertises Vizzard browser tools to CLI bots, extracts vizzard_tool_call blocks into toolCalls, and passes toolResults back across turns", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-cli-tools-"));
    const scriptPath = path.join(tmpDir, "mock-agy-tools.js");
    const wrapperPath =
      process.platform === "win32"
        ? path.join(tmpDir, "mock-agy-tools.cmd")
        : path.join(tmpDir, "mock-agy-tools.sh");

    fs.writeFileSync(
      scriptPath,
      [
        "let buf = '';",
        "process.stdin.on('data', (c) => { buf += c.toString(); });",
        "process.stdin.on('end', () => {",
        "  let promptText = buf.trim();",
        "  try { const parsed = JSON.parse(promptText); if (parsed?.message?.content) promptText = parsed.message.content; } catch {}",
        "  const hasToolResult = promptText.includes('<vizzard_tool_result tool_call_id=');",
        "  const delta = hasToolResult",
        "    ? 'Opened Maps and found 4.6 rated dining spots.'",
        "    : 'Opening Google Maps...\\n```vizzard_tool_call\\n{\"name\":\"tab_open\",\"input\":{\"url\":\"https://maps.google.com\"}}\\n```';",
        "  process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: delta } }) + '\\n');",
        "  process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: delta } }) + '\\n');",
        "});",
      ].join("\n"),
      "utf8",
    );

    if (process.platform === "win32") {
      fs.writeFileSync(
        wrapperPath,
        `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
        "utf8",
      );
    } else {
      fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, {
        mode: 0o755,
      });
    }

    try {
      const sampleTools = [
        {
          name: "tab_open",
          description: "Open a URL in a new browser tab",
          parameters: {
            type: "object" as const,
            properties: { url: { type: "string" } },
            required: ["url"],
          },
        },
        {
          name: "tab_read",
          description: "Read the active tab DOM",
          parameters: { type: "object" as const, properties: {} },
        },
      ];
      expect(formatVizzardCliToolsSection(sampleTools)).toContain("tab_open");

      const parsedInline = parseCliToolCallsFromText(
        'Checking tab...\n```vizzard_tool_call\n{"name":"tab_read","input":{}}\n```',
        new Set(["tab_open", "tab_read"]),
      );
      expect(parsedInline.cleanText).toBe("Checking tab...");
      expect(parsedInline.toolCalls).toHaveLength(1);
      expect(parsedInline.toolCalls[0].name).toBe("tab_read");

      const spec = resolveModelSpec({ provider: "antigravity-cli", model: "gemini-4-hydrogen" });
      const streamedDeltas: string[] = [];
      const turn1 = await collectStreamedTurn(
        streamProviderTurn({
          ai: {
            provider: "antigravity-cli",
            model: "gemini-4-hydrogen",
            apiKey: "",
            cliExecutablePath: wrapperPath,
            effort: "medium",
            includeActiveTabScreenshot: false,
            rateLimiterEnabled: true,
          },
          spec,
          systemText: "System",
          turns: [{ role: "user", text: "Open Google Maps and find top spots" }],
          tools: sampleTools,
        }),
        { onTextDelta: (_acc, d) => streamedDeltas.push(d) },
      );

      expect(turn1.stopReason).toBe("tool_use");
      expect(turn1.toolCalls).toHaveLength(1);
      expect(turn1.toolCalls[0].name).toBe("tab_open");
      expect(turn1.toolCalls[0].input).toEqual({ url: "https://maps.google.com" });
      expect(streamedDeltas.join("")).not.toContain("vizzard_tool_call");

      const turn2 = await collectStreamedTurn(
        streamProviderTurn({
          ai: {
            provider: "antigravity-cli",
            model: "gemini-4-hydrogen",
            apiKey: "",
            cliExecutablePath: wrapperPath,
            effort: "medium",
            includeActiveTabScreenshot: false,
            rateLimiterEnabled: true,
          },
          spec,
          systemText: "System",
          turns: [
            { role: "user", text: "Open Google Maps and find top spots" },
            { role: "assistant", text: turn1.text, toolCalls: turn1.toolCalls },
            {
              role: "user",
              text: "",
              toolResults: [
                {
                  id: turn1.toolCalls[0].id,
                  name: "tab_open",
                  output: "Opened tab tab-2 at https://maps.google.com",
                },
              ],
            },
          ],
          tools: sampleTools,
        }),
      );

      expect(turn2.toolCalls).toEqual([]);
      expect(turn2.text).toContain("Opened Maps and found 4.6 rated dining spots.");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("recovers from agy headless denied_actions and unsupported --effort errors instead of returning empty text", async () => {
    expect(
      extractCliStreamEvent(
        JSON.stringify({
          event: "step_update",
          step_update: {
            step_type: "tool",
            state: "ERROR",
            tool_name: "run_command",
            tool_info: {
              name: "run_command",
              error: { type: "TOOL_ERROR", message: "headless permission denied" },
            },
          },
        }),
      ),
    ).toEqual({
      toolError: { toolName: "run_command", message: "headless permission denied" },
    });

    expect(
      extractCliStreamEvent(
        JSON.stringify({
          event: "result",
          result: {
            status: "SUCCESS",
            response: "",
            denied_actions: [{ action: "command", display_name: "Bash" }],
          },
        }),
      ),
    ).toEqual({
      finalResult: "",
      deniedActions: ["Bash"],
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-agy-recovery-"));
    const scriptPath = path.join(tmpDir, "mock-agy-recover.js");
    const wrapperPath =
      process.platform === "win32"
        ? path.join(tmpDir, "mock-agy-recover.cmd")
        : path.join(tmpDir, "mock-agy-recover.sh");

    fs.writeFileSync(
      scriptPath,
      [
        "let buf = '';",
        "const args = process.argv.slice(2);",
        "process.stdin.on('data', (c) => { buf += c.toString(); });",
        "process.stdin.on('end', () => {",
        "  if (args.includes('--effort')) {",
        "    process.stderr.write('invalid model selection (--model \"gemini-2.5-pro\" --effort \"high\"): --effort is not supported');",
        "    process.exit(1);",
        "  }",
        "  let promptText = buf.trim();",
        "  try { const parsed = JSON.parse(promptText); if (parsed?.message?.content) promptText = parsed.message.content; } catch {}",
        "  if (promptText.includes('PERSIST_DENIED')) {",
        "    process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', denied_actions: [{ action: 'command', display_name: 'Bash' }] } }) + '\\n');",
        "    process.stderr.write('jetski: no output produced — headless permission denied');",
        "    process.exit(0);",
        "  }",
        "  if (!promptText.includes('[HEADLESS TOOL RECOVERY]')) {",
        "    process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'ERROR', tool_name: 'read_browser_page', tool_info: { name: 'read_browser_page', error: { type: 'TOOL_ERROR', message: 'auto-denied' } } } }) + '\\n');",
        "    process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', denied_actions: [{ action: 'browser', display_name: 'Read Page' }] } }) + '\\n');",
        "    process.stderr.write('jetski: no output produced — headless permission denied');",
        "    process.exit(0);",
        "  }",
        "  const reply = '```vizzard_tool_call\\n{\"name\":\"tab_read\",\"input\":{}}\\n```';",
        "  process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: reply } }) + '\\n');",
        "  process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: reply } }) + '\\n');",
        "});",
      ].join("\n"),
      "utf8",
    );

    if (process.platform === "win32") {
      fs.writeFileSync(
        wrapperPath,
        `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
        "utf8",
      );
    } else {
      fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, {
        mode: 0o755,
      });
    }

    try {
      const host = new ClaudeAcpHost();
      const recovered = await host.runPrompt({
        agentProvider: "antigravity-cli",
        executablePath: wrapperPath,
        model: "gemini-2.5-pro",
        effort: "high",
        prompt: "Solve questions 10 to 20 on this telegram pdf",
        tools: [
          {
            name: "tab_read",
            description: "Read tab",
            parameters: { type: "object", properties: {} },
          },
        ],
      });
      expect(recovered).toContain('"tab_read"');

      await expect(
        host.runPrompt({
          agentProvider: "antigravity-cli",
          executablePath: wrapperPath,
          model: "gemini-2.5-pro",
          effort: "off",
          prompt: "PERSIST_DENIED",
          tools: [
            {
              name: "tab_read",
              description: "Read tab",
              parameters: { type: "object", properties: {} },
            },
          ],
        }),
      ).rejects.toThrow(/denied in headless mode/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
