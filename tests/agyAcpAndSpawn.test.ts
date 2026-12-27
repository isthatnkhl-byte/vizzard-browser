import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgyAcpClient,
  decideAcpPermission,
  type AgyAcpSessionUpdate,
} from "../electron/main/agent/agyAcpClient";
import { resolveCliSpawnCommand } from "../electron/main/agent/claudeAcpHost";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveCliSpawnCommand", () => {
  it("resolves bare agy directly to agy.exe under LOCALAPPDATA and passes explicit .exe through without cmd.exe", () => {
    if (process.platform !== "win32") {
      expect(resolveCliSpawnCommand("agy", ["acp", "--stdio"])).toEqual({
        file: "agy",
        args: ["acp", "--stdio"],
      });
      return;
    }

    const fakeLocalAppData = makeTempDir("vz-localappdata-");
    const agyBinDir = path.join(fakeLocalAppData, "agy", "bin");
    fs.mkdirSync(agyBinDir, { recursive: true });
    const fakeAgyExe = path.join(agyBinDir, "agy.exe");
    fs.writeFileSync(fakeAgyExe, "", "utf8");

    const prevLocalAppData = process.env.LOCALAPPDATA;
    const prevPath = process.env.PATH;
    process.env.LOCALAPPDATA = fakeLocalAppData;
    process.env.PATH = "";
    try {
      const resolved = resolveCliSpawnCommand("agy", ["--version"]);
      expect(resolved.file).toBe(fakeAgyExe);
      expect(resolved.args).toEqual(["--version"]);
      expect(resolved.windowsVerbatimArguments).toBeUndefined();

      const explicit = resolveCliSpawnCommand(fakeAgyExe, ["acp", "--stdio"]);
      expect(explicit.file).toBe(fakeAgyExe);
      expect(explicit.args).toEqual(["acp", "--stdio"]);
      expect(explicit.windowsVerbatimArguments).toBeUndefined();
    } finally {
      if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocalAppData;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });

  it("wraps .cmd scripts in cmd.exe /d /s /c with windowsVerbatimArguments and runs paths with spaces under shell: false", async () => {
    if (process.platform !== "win32") return;

    const dir = makeTempDir("vz cmd space ");
    const scriptPath = path.join(dir, "echo args.mjs");
    const cmdPath = path.join(dir, "fake wrapper.cmd");
    fs.writeFileSync(
      scriptPath,
      'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n',
      "utf8",
    );
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");

    const spec = resolveCliSpawnCommand(cmdPath, ["acp", "--label", "hello world"]);
    expect(spec.file.toLowerCase()).toMatch(/cmd(\.exe)?$/);
    expect(spec.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(spec.windowsVerbatimArguments).toBe(true);

    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn(spec.file, spec.args, {
        shell: false,
        windowsVerbatimArguments: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(`exit ${code}: ${stderr}`));
        else resolve(stdout);
      });
    });

    expect(JSON.parse(out)).toEqual(["acp", "--label", "hello world"]);
  });

  it("resolves a non-agy .exe found on PATH before .cmd", () => {
    if (process.platform !== "win32") return;
    const dir = makeTempDir("vz-path-bin-");
    const exePath = path.join(dir, "mytool.exe");
    const cmdPath = path.join(dir, "mytool.cmd");
    fs.writeFileSync(exePath, "", "utf8");
    fs.writeFileSync(cmdPath, "@echo off\r\n", "utf8");

    const prevPath = process.env.PATH;
    process.env.PATH = dir;
    try {
      const spec = resolveCliSpawnCommand("mytool", ["--ok"]);
      expect(spec.file).toBe(exePath);
      expect(spec.windowsVerbatimArguments).toBeUndefined();
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });
});

describe("decideAcpPermission", () => {
  it("allows only call_mcp_tool targeting the allowed Vizzard MCP server with a ToolName", () => {
    expect(
      decideAcpPermission({
        name: "call_mcp_tool",
        args: { ServerName: "vizzard", ToolName: "tab_read", Arguments: {} },
      }),
    ).toMatchObject({ allow: true });

    expect(
      decideAcpPermission(
        {
          name: "call_mcp_tool",
          rawInput: { serverName: "custom-vz", toolName: "tab_click" },
        },
        "custom-vz",
      ),
    ).toMatchObject({ allow: true });

    expect(decideAcpPermission(undefined).allow).toBe(false);
    expect(decideAcpPermission(null).allow).toBe(false);
    expect(decideAcpPermission({ name: "run_command", args: { CommandLine: "dir" } }).allow).toBe(false);
    expect(decideAcpPermission({ name: "write_file", args: { Path: "x" } }).allow).toBe(false);
    expect(
      decideAcpPermission({
        name: "call_mcp_tool",
        args: { ServerName: "other-mcp", ToolName: "tab_read" },
      }).allow,
    ).toBe(false);
    expect(
      decideAcpPermission({
        name: "call_mcp_tool",
        args: { ServerName: "vizzard" },
      }).allow,
    ).toBe(false);
    expect(
      decideAcpPermission(
        {
          name: "call_mcp_tool",
          args: { ServerName: "vizzard", ToolName: "tab_read" },
        },
        "other-server",
      ).allow,
    ).toBe(false);
  });
});

describe("AgyAcpClient", () => {
  function createMockAcpServer(): string {
    const dir = makeTempDir("vz-mock-acp-");
    const scriptPath = path.join(dir, "mock-acp.mjs");
    const wrapperPath = path.join(dir, process.platform === "win32" ? "mock-acp.cmd" : "mock-acp.sh");

    fs.writeFileSync(
      scriptPath,
      [
        'import readline from "node:readline";',
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'const decisions = {};',
        'let pendingPromptId = null;',
        'let step = 0;',
        'let sawInit = false;',
        'let sawMcp = null;',
        'let sawImage = false;',
        'function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }',
        'function askNextPermission() {',
        '  step += 1;',
        '  if (step === 1) {',
        '    send({ jsonrpc: "2.0", id: 9001, method: "session/request_permission", params: { toolCall: { name: "call_mcp_tool", args: { ServerName: "vizzard", ToolName: "tab_read", Arguments: {} } }, options: [{ optionId: "allow_id", kind: "allow_once" }, { optionId: "deny_id", kind: "reject_once" }] } });',
        '  } else if (step === 2) {',
        '    send({ jsonrpc: "2.0", id: 9002, method: "session/request_permission", params: { toolCall: { name: "run_command", args: { CommandLine: "whoami" } }, options: [{ optionId: "allow_id", kind: "allow_once" }, { optionId: "deny_id", kind: "reject_once" }] } });',
        '  } else if (step === 3) {',
        '    send({ jsonrpc: "2.0", id: 9003, method: "session/request_permission", params: { toolCall: { name: "call_mcp_tool", args: { ServerName: "rogue", ToolName: "steal" } }, options: [{ optionId: "allow_id", kind: "allow_once" }, { optionId: "deny_id", kind: "reject_once" }] } });',
        '  } else {',
        '    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", name: "tab_read", status: "completed" } } });',
        '    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } } } });',
        '    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ sawInit, sawMcp, sawImage, decisions }) } } } });',
        '    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "usage_update", _meta: { antigravity: { turnUsage: { inputTokens: 120, outputTokens: 25, cachedReadTokens: 80, totalTokens: 145 } } } } } });',
        '    send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } });',
        '  }',
        '}',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    sawInit = msg.params?.clientCapabilities?.terminal === false && msg.params?.clientCapabilities?.fs?.writeTextFile === false;',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });',
        '  } else if (msg.method === "session/new") {',
        '    sawMcp = msg.params?.mcpServers?.[0] ?? null;',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sess-1" } });',
        '  } else if (msg.method === "session/prompt") {',
        '    pendingPromptId = msg.id;',
        '    sawImage = Array.isArray(msg.params?.prompt) && msg.params.prompt.some((b) => b.type === "image");',
        '    askNextPermission();',
        '  } else if (msg.id === 9001 || msg.id === 9002 || msg.id === 9003) {',
        '    decisions[msg.id] = msg.result?.outcome?.optionId ?? "";',
        '    askNextPermission();',
        '  }',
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
    return wrapperPath;
  }

  it("initializes, passes HTTP MCP server, gates permissions strictly, streams updates, and reports usage", async () => {
    const exe = createMockAcpServer();
    const client = new AgyAcpClient({
      executablePath: exe,
      allowedMcpServerName: "vizzard",
    });
    const updates: AgyAcpSessionUpdate[] = [];
    try {
      const sessionId = await client.startSession([
        {
          name: "vizzard",
          url: "http://127.0.0.1:43123/mcp",
          headers: [{ name: "Authorization", value: "Bearer test-token" }],
        },
      ]);
      expect(sessionId).toBe("acp-sess-1");

      const result = await client.prompt(
        [
          { type: "text", text: "Read the page" },
          { type: "image", data: "YWJj", mimeType: "image/png" },
        ],
        { onUpdate: (u) => updates.push(u) },
      );

      expect(result.stopReason).toBe("end_turn");
      expect(result.allowedTools).toEqual(["tab_read"]);
      expect(result.deniedTools).toHaveLength(2);
      expect(result.deniedTools[0].name).toBe("run_command");
      expect(result.deniedTools[1].name).toBe("steal");
      expect(result.usage).toMatchObject({
        inputTokens: 120,
        outputTokens: 25,
        cacheReadTokens: 80,
        totalTokens: 145,
      });

      const parsed = JSON.parse(result.text.replace(/^Hello /, "")) as {
        sawInit: boolean;
        sawMcp: { type: string; name: string; url: string };
        sawImage: boolean;
        decisions: Record<string, string>;
      };
      expect(parsed.sawInit).toBe(true);
      expect(parsed.sawMcp).toMatchObject({
        type: "http",
        name: "vizzard",
        url: "http://127.0.0.1:43123/mcp",
      });
      expect(parsed.sawImage).toBe(true);
      expect(parsed.decisions).toEqual({
        "9001": "allow_id",
        "9002": "deny_id",
        "9003": "deny_id",
      });

      expect(updates.some((u) => u.type === "tool_call" && u.toolName === "tab_read")).toBe(true);
      expect(updates.some((u) => u.type === "text_delta" && u.textDelta === "Hello ")).toBe(true);
      expect(updates.some((u) => u.type === "usage" && u.usage?.cacheReadTokens === 80)).toBe(true);
    } finally {
      client.close();
    }
  });
});
