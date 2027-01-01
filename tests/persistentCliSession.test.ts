import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAdaptiveWorkerConfig, selectStepModelConfig } from "../electron/main/agent/aiLoop";
import {
  disposeAllPersistentCliSessions,
  disposePersistentCliSession,
  getPersistentCliSessionCount,
  hasStandbyCliSession,
  prewarmPersistentCliSession,
} from "../electron/main/agent/claudeAcpHost";
import { resolveModelSpec } from "../electron/main/agent/modelCatalog";
import { collectStreamedTurn, streamProviderTurn } from "../electron/main/agent/models";

function createFakePersistentAgy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vz-persist-cli-"));
  const scriptPath = path.join(dir, "fake-agy.mjs");
  const spawnLogPath = path.join(dir, "spawns.log");
  const payloadLogPath = path.join(dir, "payloads.jsonl");
  const wrapperPath = path.join(dir, process.platform === "win32" ? "fake-agy.cmd" : "fake-agy.sh");

  fs.writeFileSync(
    scriptPath,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      `const spawnLog = ${JSON.stringify(spawnLogPath)};`,
      `const payloadLog = ${JSON.stringify(payloadLogPath)};`,
      'const pid = process.pid;',
      'fs.appendFileSync(spawnLog, JSON.stringify({ pid, args: process.argv.slice(2) }) + "\\n");',
      'process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-" + pid }) + "\\n");',
      'let turn = 0;',
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  let msg; try { msg = JSON.parse(line); } catch { return; }',
      '  const content = String(msg?.message?.content ?? "");',
      '  turn += 1;',
      '  fs.appendFileSync(payloadLog, JSON.stringify({ pid, turn, content }) + "\\n");',
      '  if (content.includes("CRASH_WARM_TURN") && turn >= 2) {',
      '    process.exit(2);',
      '    return;',
      '  }',
      '  const reply = turn === 1 ? "FIRST_OK" : "DELTA_OK:" + turn;',
      '  process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: reply } }) + "\\n");',
      '  process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: reply, usage: { input_tokens: 100 * turn, output_tokens: 10, cache_read_tokens: turn > 1 ? 80 : 0, total_tokens: 100 * turn + 10 } } }) + "\\n");',
      '});',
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

  const readSpawns = () =>
    fs.existsSync(spawnLogPath)
      ? fs
          .readFileSync(spawnLogPath, "utf8")
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { pid: number; args: string[] })
      : [];

  const readPayloads = () =>
    fs.existsSync(payloadLogPath)
      ? fs
          .readFileSync(payloadLogPath, "utf8")
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { pid: number; turn: number; content: string })
      : [];

  return {
    wrapperPath,
    readSpawns,
    readPayloads,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
      } catch {
        // Ignore transient Windows file lock on temp dir cleanup
      }
    },
  };
}

describe("Persistent stream-json CLI session pool", () => {
  afterEach(() => {
    disposeAllPersistentCliSessions();
  });

  it("reuses one subprocess across turns, sends delta-only tool results, and reports usage", async () => {
    const fake = createFakePersistentAgy();
    try {
      const ai = {
        provider: "antigravity-cli" as const,
        model: "gemini-4-hydrogen",
        apiKey: "",
        cliExecutablePath: fake.wrapperPath,
        effort: "medium" as const,
        includeActiveTabScreenshot: false,
        rateLimiterEnabled: false,
      };
      const spec = resolveModelSpec({ provider: "antigravity-cli", model: "gemini-4-hydrogen" });
      const baseTools = [
        { name: "tab_read", description: "Read tab", parameters: { type: "object" as const, properties: {} } },
      ];

      // Turn 1 (cold spawn)
      const r1 = await collectStreamedTurn(
        streamProviderTurn({
          ai,
          spec,
          systemText: "SYSTEM_V1",
          systemDynamicSuffix: "CTX_1",
          promptCacheKey: "sess-reuse-1",
          turns: [{ role: "user", text: "Open example.com" }],
          tools: baseTools,
        }),
      );
      expect(r1.text).toBe("FIRST_OK");
      expect(r1.usage).toMatchObject({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, totalTokens: 110 });
      expect(fake.readSpawns()).toHaveLength(1);
      expect(getPersistentCliSessionCount()).toBe(1);

      // Turn 2 (warm hit: delta only, skips assistant turn, includes changed dynamic suffix)
      const r2 = await collectStreamedTurn(
        streamProviderTurn({
          ai,
          spec,
          systemText: "SYSTEM_V1",
          systemDynamicSuffix: "CTX_2",
          promptCacheKey: "sess-reuse-1",
          turns: [
            { role: "user", text: "Open example.com" },
            { role: "assistant", text: "", toolCalls: [{ id: "tc-1", name: "tab_read", input: { tabId: "t1" } }] },
            { role: "user", text: "Tool results.", toolResults: [{ id: "tc-1", name: "tab_read", output: "PAGE_OK" }] },
          ],
          tools: baseTools,
        }),
      );
      expect(r2.text).toBe("DELTA_OK:2");
      expect(r2.usage).toMatchObject({ inputTokens: 200, outputTokens: 10, cacheReadTokens: 80, totalTokens: 210 });
      expect(fake.readSpawns()).toHaveLength(1);

      const payloads = fake.readPayloads();
      expect(payloads).toHaveLength(2);
      expect(payloads[0].content).toContain("SYSTEM_V1");
      expect(payloads[0].content).toContain("<vizzard_cli_tools>");
      expect(payloads[1].content).not.toContain("SYSTEM_V1");
      expect(payloads[1].content).not.toContain("<vizzard_cli_tools>");
      expect(payloads[1].content).not.toContain("Open example.com");
      expect(payloads[1].content).not.toContain("ASSISTANT:");
      expect(payloads[1].content).toContain("CTX_2");
      expect(payloads[1].content).toContain("PAGE_OK");

      // Changing tools invalidates the session and forces a clean respawn
      await collectStreamedTurn(
        streamProviderTurn({
          ai,
          spec,
          systemText: "SYSTEM_V1",
          systemDynamicSuffix: "CTX_2",
          promptCacheKey: "sess-reuse-1",
          turns: [
            { role: "user", text: "Open example.com" },
            { role: "assistant", text: "", toolCalls: [{ id: "tc-1", name: "tab_read", input: { tabId: "t1" } }] },
            { role: "user", text: "Tool results.", toolResults: [{ id: "tc-1", name: "tab_read", output: "PAGE_OK" }] },
            { role: "assistant", text: "Done." },
            { role: "user", text: "Now load more tools" },
          ],
          tools: [
            ...baseTools,
            { name: "tab_click", description: "Click", parameters: { type: "object" as const, properties: {} } },
          ],
        }),
      );
      expect(fake.readSpawns()).toHaveLength(2);
      expect(fake.readPayloads()[2].content).toContain("<vizzard_cli_tools>");

      disposePersistentCliSession("sess-reuse-1");
      expect(getPersistentCliSessionCount()).toBe(0);
    } finally {
      fake.cleanup();
    }
  });

  it("respawns on history compaction mismatch and recovers if a warm process dies before emitting output", async () => {
    const fake = createFakePersistentAgy();
    try {
      const ai = {
        provider: "antigravity-cli" as const,
        model: "gemini-4-hydrogen",
        apiKey: "",
        cliExecutablePath: fake.wrapperPath,
        effort: "medium" as const,
        includeActiveTabScreenshot: false,
        rateLimiterEnabled: false,
      };
      const spec = resolveModelSpec({ provider: "antigravity-cli", model: "gemini-4-hydrogen" });
      const baseTools = [
        { name: "tab_read", description: "Read tab", parameters: { type: "object" as const, properties: {} } },
      ];

      await collectStreamedTurn(
        streamProviderTurn({
          ai,
          spec,
          systemText: "SYS",
          promptCacheKey: "sess-recover-1",
          turns: [{ role: "user", text: "First prompt" }],
          tools: baseTools,
        }),
      );
      expect(fake.readSpawns()).toHaveLength(1);

      // Warm crash before output -> retries automatically on fresh cold spawn
      const recovered = await collectStreamedTurn(
        streamProviderTurn({
          ai,
          spec,
          systemText: "SYS",
          promptCacheKey: "sess-recover-1",
          turns: [
            { role: "user", text: "First prompt" },
            { role: "assistant", text: "Ack" },
            { role: "user", text: "CRASH_WARM_TURN" },
          ],
          tools: baseTools,
        }),
      );
      expect(recovered.text).toBe("FIRST_OK");
      expect(fake.readSpawns()).toHaveLength(2);

      // Compaction rewrites turns[0] -> forces clean respawn instead of sending stale delta
      const compacted = await collectStreamedTurn(
        streamProviderTurn({
          ai,
          spec,
          systemText: "SYS",
          promptCacheKey: "sess-recover-1",
          turns: [
            { role: "user", text: "COMPACTED SUMMARY" },
            { role: "assistant", text: "Ack" },
            { role: "user", text: "CRASH_WARM_TURN" },
            { role: "user", text: "Next question" },
          ],
          tools: baseTools,
        }),
      );
      expect(compacted.text).toBe("FIRST_OK");
      expect(fake.readSpawns()).toHaveLength(3);
    } finally {
      fake.cleanup();
    }
  });

  it("keeps effort stable across steps for persistent CLI providers so warm sessions stay alive", () => {
    const cfg = {
      provider: "antigravity-cli" as const,
      model: "gemini-4-hydrogen",
      apiKey: "",
      effort: "medium" as const,
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: false,
    };
    expect(
      selectStepModelConfig(cfg, ["off", "low", "medium", "high"], {
        step: 0,
        casualTurn: true,
      }).effort,
    ).toBe("medium");
    expect(
      selectStepModelConfig(cfg, ["off", "low", "medium", "high"], {
        step: 2,
        previousStepRoutineOk: true,
      }).effort,
    ).toBe("medium");
  });

  it("promotes a standby pre-warmed worker into Turn 1 and reuses it on Turn 2 with 1 total spawn", async () => {
    const fake = createFakePersistentAgy();
    try {
      const ai = {
        provider: "antigravity-cli" as const,
        model: "gemini-4-hydrogen",
        apiKey: "",
        cliExecutablePath: fake.wrapperPath,
        effort: "medium" as const,
        includeActiveTabScreenshot: false,
        rateLimiterEnabled: false,
      };
      const spec = resolveModelSpec({ provider: "antigravity-cli", model: "gemini-4-hydrogen" });
      const baseTools = [
        { name: "tab_read", description: "Read tab", parameters: { type: "object" as const, properties: {} } },
      ];

      expect(
        prewarmPersistentCliSession({
          agentProvider: ai.provider,
          executablePath: ai.cliExecutablePath,
          model: ai.model,
          effort: ai.effort,
          streamEvents: true,
        }),
      ).toBe(true);
      expect(hasStandbyCliSession()).toBe(true);
      expect(getPersistentCliSessionCount()).toBe(0);
      // Wait briefly for the spawned child process to write spawns.log
      const deadline = Date.now() + 2_000;
      while (fake.readSpawns().length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(fake.readSpawns()).toHaveLength(1);

      // Calling prewarm again with identical config is a no-op
      expect(
        prewarmPersistentCliSession({
          agentProvider: ai.provider,
          executablePath: ai.cliExecutablePath,
          model: ai.model,
          effort: ai.effort,
          streamEvents: true,
        }),
      ).toBe(false);
      expect(fake.readSpawns()).toHaveLength(1);

      // Turn 1 promotes the standby worker cleanly
      const r1 = await collectStreamedTurn(
        streamProviderTurn({
          ai,
          spec,
          systemText: "SYS",
          promptCacheKey: "sess-standby-1",
          turns: [{ role: "user", text: "Hello" }],
          tools: baseTools,
        }),
      );
      expect(r1.text).toBe("FIRST_OK");
      expect(hasStandbyCliSession()).toBe(false);
      expect(getPersistentCliSessionCount()).toBe(1);
      expect(fake.readSpawns()).toHaveLength(1);

      // Turn 2 reuses the same promoted worker
      const r2 = await collectStreamedTurn(
        streamProviderTurn({
          ai,
          spec,
          systemText: "SYS",
          promptCacheKey: "sess-standby-1",
          turns: [
            { role: "user", text: "Hello" },
            { role: "assistant", text: "FIRST_OK" },
            { role: "user", text: "Follow up" },
          ],
          tools: baseTools,
        }),
      );
      expect(r2.text).toBe("DELTA_OK:2");
      expect(fake.readSpawns()).toHaveLength(1);

      // Non-persistent provider clears standby worker
      prewarmPersistentCliSession({
        agentProvider: ai.provider,
        executablePath: ai.cliExecutablePath,
        model: ai.model,
        effort: ai.effort,
        streamEvents: true,
      });
      expect(hasStandbyCliSession()).toBe(true);
      expect(
        prewarmPersistentCliSession({
          agentProvider: "codex-cli",
          executablePath: ai.cliExecutablePath,
          model: "gpt-5",
          streamEvents: true,
        }),
      ).toBe(false);
      expect(hasStandbyCliSession()).toBe(false);
    } finally {
      fake.cleanup();
    }
  });

  it("uses adaptive low-effort / compatible fastModel for fresh antigravity-cli workers", () => {
    const base = {
      provider: "antigravity-cli" as const,
      apiKey: "",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: false,
    };
    expect(
      resolveAdaptiveWorkerConfig({ ...base, model: "gemini-4-hydrogen-high", effort: "high" }, "delegate"),
    ).toMatchObject({ model: "gemini-4-hydrogen-low", effort: "off" });
    expect(
      resolveAdaptiveWorkerConfig({ ...base, model: "gemini-4-hydrogen", effort: "high" }, "delegate"),
    ).toMatchObject({ model: "gemini-4-hydrogen", effort: "low" });
    expect(
      resolveAdaptiveWorkerConfig(
        { ...base, model: "gemini-4-hydrogen", fastModel: "gemini-3.5-flash-lite", effort: "medium" },
        "background",
      ),
    ).toMatchObject({ model: "gemini-4-hydrogen", effort: "low" });
    expect(
      resolveAdaptiveWorkerConfig(
        { ...base, model: "gemini-4-hydrogen", fastModel: "gemini-helium-low", effort: "high" },
        "delegate",
      ),
    ).toMatchObject({ model: "gemini-helium-low" });
  });
});
