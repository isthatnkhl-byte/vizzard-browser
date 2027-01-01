import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { createVizzardApplication } from "../electron/main/composition";
import { openVizzardDatabase } from "../electron/main/storage/database";
import { ingestAttachmentPathsAsync } from "../electron/main/agent/attachments";
import { AdblockEngine } from "../electron/main/browser/adblockEngine";
import { AddressBarSelectionStore } from "../electron/main/browser/omniboxFrecency";
import { buildCombinedSuggestions } from "../shared/searchSuggestions";
import { memoryForPrompt } from "../electron/main/agent/sentMemory";

describe("Option A — Deep UI & Live-Loop Wiring", () => {
  it("1. wires ActivityMemoryStore end-to-end into createVizzardApplication -> memoryRecall -> memoryForPrompt", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vz-opt-a-app-"));
    const db = openVizzardDatabase({ inMemory: true });
    const app = createVizzardApplication({
      dataDir: tmpDir,
      adapters: { database: db },
    });
    try {
      expect(app.activityMemory).toBeDefined();
      // Opt-in disabled by default
      expect(app.activityMemory!.isEnabled()).toBe(false);
      expect(
        app.activityMemory!.recordVisit({
          url: "https://docs.example.com/postgres-wal",
          title: "Postgres WAL Internals",
          summary: "Checkpointing and WAL retention tuning guide.",
          dwellMs: 12_000,
        }).recorded,
      ).toBe(false);

      // Owner opts in
      app.activityMemory!.setEnabled(true);
      const rec = app.activityMemory!.recordVisit({
        url: "https://docs.example.com/postgres-wal",
        title: "Postgres WAL Internals",
        summary: "Checkpointing and WAL retention tuning guide.",
        keywords: ["postgres", "wal", "checkpoint"],
        dwellMs: 15_000,
      });
      expect(rec.recorded).toBe(true);

      // Recall surfaces the activity source card automatically even with zero saved notes
      const brief = await app.memoryRecall.recall({
        prompt: "What was that postgres WAL page I read earlier?",
        recentHistory: [],
      });
      expect(brief).toBeDefined();
      expect(brief!.activityCards?.length).toBe(1);
      expect(brief!.activityCards?.[0]?.title).toBe("Postgres WAL Internals");

      // memoryForPrompt preserves activityCards within prompt budget
      const shaped = memoryForPrompt(brief!, 16_000);
      expect(shaped.activityCards?.[0]?.url).toBe("https://docs.example.com/postgres-wal");
    } finally {
      await app.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("2. learns omnibox prefix selections in SQLite and floats chosen URL to #1", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vz-opt-a-omni-"));
    const db = openVizzardDatabase({ inMemory: true });
    const app = createVizzardApplication({
      dataDir: tmpDir,
      adapters: { database: db },
    });
    try {
      const sel = new AddressBarSelectionStore(app.database?.control);
      sel.recordSelection("doc", "https://docs.internal.example/runbook");
      sel.recordSelection("doc", "https://docs.internal.example/runbook");
      sel.recordSelection("doc", "https://docs.internal.example/runbook");

      const boosts = sel.getBoostMapForQuery("doc");
      const ranked = buildCombinedSuggestions({
        query: "doc",
        tabs: [],
        bookmarks: [
          { id: "b1", url: "https://docs.python.org/3/", title: "Python Docs", createdAt: Date.now() },
        ],
        history: [
          {
            id: "h1",
            url: "https://docs.internal.example/runbook",
            title: "Ops Runbook",
            visitedAt: Date.now() - 20_000,
          },
        ],
        adaptiveBoosts: boosts,
      });
      expect(ranked[0]?.targetUrl).toBe("https://docs.internal.example/runbook");
    } finally {
      void app.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("3. routes PDF & PNG attachments through mediaPreprocessorWorker and AdblockEngine through adblockWorker", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vz-opt-a-workers-"));
    try {
      const pdfPath = path.join(tmpDir, "spec.pdf");
      const streamData = zlib.deflateSync(Buffer.from("BT (Quarterly Revenue Summary) Tj ET", "latin1"));
      const pdfBuf = Buffer.concat([
        Buffer.from("%PDF-1.4\n1 0 obj << /Type /Page /Filter /FlateDecode >>\nstream\n", "latin1"),
        streamData,
        Buffer.from("\nendstream\nendobj\n", "latin1"),
      ]);
      fs.writeFileSync(pdfPath, pdfBuf);

      const pngPath = path.join(tmpDir, "chart.png");
      const png = Buffer.alloc(24);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
      png.writeUInt32BE(640, 16);
      png.writeUInt32BE(360, 20);
      fs.writeFileSync(pngPath, png);

      const ingested = await ingestAttachmentPathsAsync([pdfPath, pngPath]);
      expect(ingested.length).toBe(2);
      const pdfItem = ingested.find((a) => a.name === "spec.pdf");
      const pngItem = ingested.find((a) => a.name === "chart.png");
      expect(pdfItem?.textContext).toContain("Quarterly Revenue Summary");
      expect(pdfItem?.summary).toContain("1 page");
      expect(pngItem?.summary).toContain("640x360");

      const engine = new AdblockEngine({
        enabled: true,
        initialBlockedTotal: 0,
        exceptedSites: [],
        dataDir: path.join(tmpDir, "adblock"),
        onChanged: () => {},
      });
      const compiled = await engine.loadSupplementalFilterLists([
        "||telemetry.custom-tracker.test^",
        "@@||safe.custom-tracker.test^",
      ]);
      expect(compiled.ruleCount).toBe(2);
      expect(
        engine.matchNetworkRule("https://telemetry.custom-tracker.test/beacon.js", "https://news.example.com/", "script").blocked,
      ).toBe(true);
      expect(
        engine.matchNetworkRule("https://safe.custom-tracker.test/app.js", "https://news.example.com/", "script").blocked,
      ).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("4. wires live sidebar preview stream & PKCE OAuth UI hooks cleanly", () => {
    const root = path.resolve(__dirname, "..");
    const traceUi = fs.readFileSync(path.join(root, "src/components/AgentTracePrimitives.tsx"), "utf8");
    expect(traceUi).toContain("preview:request-lease");
    expect(traceUi).toContain("chromeMediaSource");
    expect(traceUi).toContain("preview:revoke-lease");

    const extAppsUi = fs.readFileSync(path.join(root, "src/components/ExternalAppsPage.tsx"), "utf8");
    expect(extAppsUi).toContain("mcp:pkce-connect");
    expect(extAppsUi).toContain("pkceConnectorId");

    const settingsUi = fs.readFileSync(path.join(root, "src/components/InternalPages.tsx"), "utf8");
    expect(settingsUi).toContain("activityMemoryEnabled");
    expect(settingsUi).toContain("activity:clear");
  });
});
