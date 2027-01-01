import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AiAgentLoop } from "../electron/main/agent/aiLoop";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import { TaskJournalService } from "../electron/main/agent/taskJournal";
import { openVizzardDatabase } from "../electron/main/storage/database";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
    } catch {
      // ignore Windows transient lock
    }
  }
});

describe("Memory Phase 2: Multi-Chat Isolation, Restart Hydration & Journal Stop Cleanup", () => {
  it("hydrates previous chat threads and messages from SQLite on app restart", async () => {
    const dataDir = makeTempDir("vizzard-phase2-hydrate-");
    const db = openVizzardDatabase({ dataDir });
    try {
      const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
      const loop1 = new AiAgentLoop({
        tabPool: { listTabs: () => [], getActiveTabId: () => null } as never,
        toolExecutor: { clearCache: () => {} } as never,
        rateLimiter,
        database: db,
        dataDir,
        getSettings: () =>
          ({
            ai: {
              provider: "openai",
              model: "gpt-4o",
              apiKey: "",
              includeActiveTabScreenshot: false,
              rateLimiterEnabled: false,
            },
          }) as never,
        onStateChanged: () => {},
      });

      const chat1 = loop1.newChat();
      await loop1.sendUserMessage("Persist this conversation across restart");

      // Simulate app restart: fresh AiAgentLoop pointed at the same SQLite DB
      const loop2 = new AiAgentLoop({
        tabPool: { listTabs: () => [], getActiveTabId: () => null } as never,
        toolExecutor: { clearCache: () => {} } as never,
        rateLimiter,
        database: db,
        dataDir,
        getSettings: () =>
          ({
            ai: {
              provider: "openai",
              model: "gpt-4o",
              apiKey: "",
              includeActiveTabScreenshot: false,
              rateLimiterEnabled: false,
            },
          }) as never,
        onStateChanged: () => {},
      });

      const sessions = loop2.getState().sessions ?? [];
      expect(sessions.some((s) => s.id === chat1.sessionId)).toBe(true);
      expect(loop2.selectChat(chat1.sessionId)).toBe(true);
      expect(loop2.getState().messages[0]?.text).toBe("Persist this conversation across restart");
    } finally {
      db.close();
    }
  });

  it("isolates per-session continuePrompt/retryCountdownSec and aborts active journal step cleanly on stop", () => {
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const taskJournal = new TaskJournalService({ ephemeral: true });
    const loop = new AiAgentLoop({
      tabPool: { listTabs: () => [], getActiveTabId: () => null } as never,
      toolExecutor: { clearCache: () => {} } as never,
      rateLimiter,
      taskJournal,
      getSettings: () =>
        ({
          ai: {
            provider: "openai",
            model: "gpt-4o",
            apiKey: "",
            includeActiveTabScreenshot: false,
            rateLimiterEnabled: false,
          },
        }) as never,
      onStateChanged: () => {},
    });

    const chatA = loop.newChat();
    const run = taskJournal.createPlan({
      sessionId: chatA.sessionId,
      goal: "Multi-step run",
      steps: [{ id: "s1", title: "Step 1" }],
    });
    const started = taskJournal.startStep(run.id, "s1", "Working on Step 1.");
    expect(started.step.status).toBe("running");

    // Set retry countdown + continuePrompt strictly on chatA
    const stateA = (loop as unknown as {
      getSessionState: (id: string) => {
        retryCountdownSec: number;
        retryTotalSec: number;
        retryReason?: string;
        continuePrompt: { promptId: string; startedAt: number; elapsedMs: number; stepCount: number; message: string } | null;
      };
    }).getSessionState(chatA.sessionId);
    stateA.retryCountdownSec = 10;
    stateA.retryTotalSec = 10;
    stateA.retryReason = "Model quota exhausted";
    stateA.continuePrompt = {
      promptId: "cont-chatA",
      startedAt: Date.now(),
      elapsedMs: 300_000,
      stepCount: 5,
      message: "Continue?",
    };

    // Switch to chatB -> chatB must NOT see chatA's retry banner or continuePrompt!
    const chatB = loop.newChat();
    expect(chatB.retryCountdownSec).toBeUndefined();
    expect(chatB.continuePrompt).toBeNull();

    // Resolving chatA's continuePrompt with false stops ONLY chatA and marks chatA's journal step unfinished!
    expect(loop.resolveContinuePrompt("cont-chatA", false)).toBe(true);
    const updatedRun = taskJournal.getRun(run.id)!;
    expect(updatedRun.steps[0].status).toBe("unfinished");
  });
});
