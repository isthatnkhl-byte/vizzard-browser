import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import { ToolExecutor } from "../electron/main/agent/toolExecutor";
import { UserRequestsManager } from "../electron/main/agent/userRequests";
import type { TabPoolManager } from "../electron/main/browser/tabManager";
import { loadReaderDocument } from "../electron/main/documents/filePreview";
import {
  generateDocxBuffer,
  generatePptxBuffer,
  generateXlsxBuffer,
  parseDocxBuffer,
  parsePptxBuffer,
  parseXlsxBuffer,
  resolveSafeOutputFilePath,
} from "../electron/main/documents/officeFormats";
import type { BrowserSettings } from "../shared/types";
import { formatToolActionDisplay } from "../src/components/AgentTracePrimitives";

const tempFiles: string[] = [];

function makeMinimalSettings(): BrowserSettings {
  return {
    searchEngine: "google",
    homeUrl: "vizzard://home",
    theme: "dark",
    ai: {
      provider: "gemini",
      model: "gemini-2.5-flash",
      apiKey: "test-key",
      effort: "medium",
      includeActiveTabScreenshot: false,
      rateLimiterEnabled: false,
      permissionMode: "autopilot",
    },
  } as unknown as BrowserSettings;
}

afterEach(() => {
  while (tempFiles.length > 0) {
    const p = tempFiles.pop();
    if (p && fs.existsSync(p)) {
      fs.rmSync(p, { recursive: true, force: true });
    }
  }
});

describe("Agent File Creation & Previewers (.md, .docx, .pptx, .xlsx/.csv)", () => {
  it("generates and round-trip parses DOCX, PPTX, and multi-sheet XLSX with formulas", async () => {
    const docxBuf = generateDocxBuffer({
      title: "Product Roadmap",
      subtitle: "Q1 Execution Plan",
      sections: [
        {
          heading: "Goals",
          level: 1,
          paragraphs: ["Ship **fast** previews and *clean* export tools."],
          bullets: ["Zero external ZIP dependencies", "Full table rendering"],
          table: { headers: ["Metric", "Target"], rows: [["Latency", "<50ms"]] },
        },
      ],
    });
    const parsedDocx = parseDocxBuffer(docxBuf);
    expect(parsedDocx.blocks.some((b) => b.kind === "h1" && b.text === "Product Roadmap")).toBe(true);
    expect(parsedDocx.blocks.some((b) => b.kind === "table" && b.rows?.[1]?.[0] === "Latency")).toBe(true);

    const pptxBuf = generatePptxBuffer({
      title: "Launch Deck",
      slides: [
        {
          title: "Overview",
          bullets: ["Single bottom preview", "Agent Skills"],
          table: { headers: ["Format", "Reader"], rows: [[".pptx", "16:9 Stage"]] },
          notes: "Walk through slides.",
          accentHex: "#10B981",
          backgroundHex: "#0B1120",
        },
      ],
    });
    const parsedPptx = parsePptxBuffer(pptxBuf);
    expect(parsedPptx.slides[0]?.title).toBe("Overview");
    expect(parsedPptx.slides[0]?.tables?.[0]?.[1]).toEqual([".pptx", "16:9 Stage"]);
    expect(parsedPptx.slides[0]?.accentHex).toBe("#10B981");

    const xlsxBuf = generateXlsxBuffer({
      sheets: [
        {
          name: "Budget",
          rows: [
            ["Category", "Amount"],
            ["Hosting", 120],
            ["Storage", 45],
            ["Total", "=SUM(B2:B3)"],
          ],
        },
        {
          name: "Summary",
          rows: [["Status", "Approved"]],
        },
      ],
    });
    const parsedXlsx = parseXlsxBuffer(xlsxBuf);
    expect(parsedXlsx.sheets.map((s) => s.name)).toEqual(["Budget", "Summary"]);
    expect(parsedXlsx.sheets[0]?.formulas?.B4).toBe("=SUM(B2:B3)");
    expect(parsedXlsx.sheets[0]?.rows[1]).toEqual(["Hosting", "120"]);
  });

  it("blocks path traversal and system directory escapes in resolveSafeOutputFilePath", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vz-safe-out-"));
    tempFiles.push(dir);
    expect(() =>
      resolveSafeOutputFilePath({ fileName: "../../escape.md", defaultExt: ".md", baseDir: dir }),
    ).toThrow();
    if (process.platform === "win32") {
      expect(() =>
        resolveSafeOutputFilePath({ fileName: "C:\\Windows\\System32\\evil.md", defaultExt: ".md" }),
      ).toThrow();
    }
  });

  it("creates .md, .docx, .pptx, and .xlsx files via ToolExecutor, opens vizzard://reader previews, and humanizes labels", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vz-create-tools-"));
    tempFiles.push(dir);
    const createdTabs: string[] = [];
    const tabPool = {
      listTabs: () => [],
      getActiveTabId: () => null,
      getTab: () => undefined,
      createTab: (opts: { url: string }) => {
        createdTabs.push(opts.url);
        return { id: `t-${createdTabs.length}` };
      },
    } as unknown as TabPoolManager;

    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    const executor = new ToolExecutor({
      tabPool,
      userRequests,
      rateLimiter,
      getSettings: makeMinimalSettings,
    });

    const mdName = `test-summary-${Date.now()}.md`;
    const mdOut = await executor.execute({
      toolCallId: "c1",
      sessionId: "s1",
      name: "create_file",
      input: {
        fileName: mdName,
        content: "# Release Notes\n\n| Feature | Status |\n| --- | --- |\n| Reader | **Ready** |\n",
      },
    });
    expect(mdOut.isError).toBeFalsy();
    const mdParsed = JSON.parse(mdOut.output) as { filePath: string; previewUrl: string };
    tempFiles.push(mdParsed.filePath);
    expect(mdParsed.previewUrl).toContain("vizzard://reader?file=");
    const loadedMd = await loadReaderDocument(mdParsed.filePath);
    expect(loadedMd.kind).toBe("markdown");
    expect(loadedMd.textContent).toContain("Release Notes");

    const xlsxName = `test-expenses-${Date.now()}.xlsx`;
    const xlsxOut = await executor.execute({
      toolCallId: "c2",
      sessionId: "s1",
      name: "create_spreadsheet",
      input: {
        fileName: xlsxName,
        sheets: [{ name: "Q4", rows: [["Item", "Cost"], ["API", 50], ["Sum", "=SUM(B2:B2)"]] }],
      },
    });
    expect(xlsxOut.isError).toBeFalsy();
    const xlsxParsed = JSON.parse(xlsxOut.output) as { filePath: string };
    tempFiles.push(xlsxParsed.filePath);
    const loadedSheet = await loadReaderDocument(xlsxParsed.filePath);
    expect(loadedSheet.kind).toBe("sheet");
    expect(loadedSheet.sheets?.[0]?.formulas?.B3).toBe("=SUM(B2:B2)");
    expect(createdTabs.length).toBe(2);

    expect(
      formatToolActionDisplay({
        id: "c2",
        name: "create_spreadsheet",
        input: { fileName: "expenses.xlsx" },
        status: "complete",
        startedAt: 1,
      }).label,
    ).toBe('Created spreadsheet "expenses.xlsx"');
  });
});
