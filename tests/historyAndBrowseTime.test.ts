import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AppStore } from "../electron/main/storage/appStore";

const tempDirs: string[] = [];

function createTempStore(): AppStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-hist-bt-"));
  tempDirs.push(dir);
  return new AppStore(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup races on Windows
      }
    }
  }
});

describe("History & Browse Time backend logic", () => {
  it("rolls over yesterday's browse time to 0 on read while keeping all-time totals", () => {
    const store = createTempStore();
    store.recordBrowseTime("github.com", 45_000, undefined, "default");
    store.recordBrowseVisit("github.com", undefined, "default");

    const rawMap = store.getBrowseTime("default");
    expect(rawMap["github.com"].todayMs).toBe(45_000);
    expect(rawMap["github.com"].totalMs).toBe(45_000);

    // Simulate the record belonging to yesterday
    const yesterdayMs = Date.now() - 26 * 60 * 60 * 1000;
    rawMap["github.com"].lastVisit = yesterdayMs;

    const listAfterMidnight = store.getBrowseTimeList("default");
    const entry = listAfterMidnight.find((r) => r.domain === "github.com");
    expect(entry).toBeDefined();
    expect(entry?.todayMs).toBe(0);
    expect(entry?.todayVisits).toBe(0);
    expect(entry?.totalMs).toBe(45_000);
    expect(entry?.totalVisits).toBeGreaterThanOrEqual(1);
  });

  it("filters internal bundle and OAuth bounce URLs from history and retains >1000 entries", () => {
    const store = createTempStore();
    store.recordHistory("file:///C:/Program%20Files/Vizzard/resources/app.asar/dist/index.html", "Vizzard");
    store.recordHistory("https://accounts.google.com/CheckCookie?continue=foo", "Redirect");
    store.recordHistory("https://github.com/trending", "Trending repositories on GitHub");

    const initial = store.getHistory();
    expect(initial).toHaveLength(1);
    expect(initial[0].url).toBe("https://github.com/trending");

    // Verify cap exceeds legacy 1000-entry limit
    for (let i = 0; i < 1050; i++) {
      store.recordHistory(`https://example.com/page-${i}`, `Page ${i}`);
    }
    const afterMany = store.getHistory();
    expect(afterMany.length).toBeGreaterThan(1000);
    expect(afterMany[0].url).toBe("https://example.com/page-1049");
  });
});
