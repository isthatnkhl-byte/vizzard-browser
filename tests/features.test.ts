import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { mockViews, mockSafeStorage } = vi.hoisted(() => {
  const mockViews: Array<{
    bounds: { x: number; y: number; width: number; height: number } | null;
    visible: boolean;
    closed: boolean;
    muted: boolean;
    loadedUrls: string[];
    sentMessages: Array<{ channel: string; payload: unknown }>;
    emitEvent: (ev: string, ...args: unknown[]) => void;
  }> = [];

  const mockSafeStorage = {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((plain: string) => Buffer.from(`ENC:${plain}`, "utf8")),
    decryptString: vi.fn((buf: Buffer) => {
      const s = buf.toString("utf8");
      if (!s.startsWith("ENC:")) throw new Error("Invalid encrypted buffer");
      return s.slice(4);
    }),
  };

  return { mockViews, mockSafeStorage };
});

vi.mock("electron", () => {
  class MockWebContents {
    id = Math.floor(Math.random() * 100000);
    private listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    private destroyed = false;
    private muted = false;
    private currentUrl = "about:blank";
    private currentTitle = "New Tab";
    navigationHistory = {
      canGoBack: () => false,
      canGoForward: () => false,
    };
    session = {};
    mainFrame = {
      framesInSubtree: [] as Array<{ send: (ch: string, payload: unknown) => void }>,
    };
    private record: (typeof mockViews)[number];

    constructor(record: (typeof mockViews)[number]) {
      this.record = record;
      this.mainFrame.framesInSubtree = [
        {
          send: (channel: string, payload: unknown) => {
            this.record.sentMessages.push({ channel, payload });
          },
        },
      ];
    }

    on(ev: string, fn: (...args: unknown[]) => void) {
      const arr = this.listeners.get(ev) ?? [];
      arr.push(fn);
      this.listeners.set(ev, arr);
      return this;
    }
    once(ev: string, fn: (...args: unknown[]) => void) {
      return this.on(ev, fn);
    }
    emit(ev: string, ...args: unknown[]) {
      for (const fn of this.listeners.get(ev) ?? []) fn(...args);
    }
    isDestroyed() {
      return this.destroyed;
    }
    isLoadingMainFrame() {
      return false;
    }
    close() {
      this.destroyed = true;
      this.record.closed = true;
    }
    setUserAgent() {}
    getUserAgent() {
      return "Mozilla/5.0 Chrome/134.0.0.0";
    }
    setZoomFactor() {}
    setAudioMuted(m: boolean) {
      this.muted = m;
      this.record.muted = m;
    }
    isAudioMuted() {
      return this.muted;
    }
    setWindowOpenHandler() {}
    async loadURL(url: string) {
      this.currentUrl = url;
      this.record.loadedUrls.push(url);
    }
    getURL() {
      return this.currentUrl;
    }
    getTitle() {
      return this.currentTitle;
    }
    send(channel: string, payload: unknown) {
      this.record.sentMessages.push({ channel, payload });
    }
    async executeJavaScript() {
      return undefined;
    }
    stopFindInPage() {}
    findInPage() {}
    focus() {}
    reload() {}
    print() {}
    goBack() {}
    goForward() {}
    capturePage() {
      return Promise.resolve({ resize: () => ({ toJPEG: () => Buffer.from("") }) });
    }
  }

  class MockWebContentsView {
    webContents: MockWebContents;
    private record: (typeof mockViews)[number];

    constructor() {
      const rec: (typeof mockViews)[number] = {
        bounds: null,
        visible: true,
        closed: false,
        muted: false,
        loadedUrls: [],
        sentMessages: [],
        emitEvent: (ev, ...args) => this.webContents.emit(ev, ...args),
      };
      mockViews.push(rec);
      this.record = rec;
      this.webContents = new MockWebContents(rec);
    }

    setBounds(rect: { x: number; y: number; width: number; height: number }) {
      this.record.bounds = rect;
    }
    setVisible(v: boolean) {
      this.record.visible = v;
    }
  }

  return {
    app: { getPath: () => os.tmpdir() },
    BrowserWindow: class {},
    WebContentsView: MockWebContentsView,
    safeStorage: mockSafeStorage,
    clipboard: { writeText: vi.fn(), readText: vi.fn(() => ""), clear: vi.fn() },
    dialog: {},
    Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
    net: {},
    screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    shell: {},
  };
});

import { AppStore } from "../electron/main/storage/appStore";
import { openVizzardDatabase } from "../electron/main/storage/database";
import { VaultStore } from "../electron/main/storage/vaultStore";
import { TabPoolManager } from "../electron/main/browser/tabManager";
import type { AdblockEngine } from "../electron/main/browser/adblockEngine";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vizzard-feat-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  mockViews.length = 0;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Workspace Persistence, General Deletion & Favorites", () => {
  it("allows deleting ws-general when another workspace exists, prevents deleting the last workspace, and restores if empty on disk", () => {
    const dir = makeTempDir();
    const store1 = new AppStore(dir);

    // Deleting ws-general succeeds when another workspace exists
    const delRes = store1.deleteWorkspace("ws-general");
    expect(delRes.ok).toBe(true);
    expect(delRes.newActiveId).toBeTruthy();
    expect(store1.getWorkspaces().workspaces.some((w) => w.id === "ws-general")).toBe(false);

    // Deleting down to 1 workspace leaves the last workspace undeletable
    while (store1.getWorkspaces().workspaces.length > 1) {
      const target = store1.getWorkspaces().workspaces[0].id;
      expect(store1.deleteWorkspace(target).ok).toBe(true);
    }
    const lastWs = store1.getWorkspaces().workspaces[0].id;
    expect(store1.deleteWorkspace(lastWs)).toEqual({ ok: false, newActiveId: null });

    // Simulate persisted DB state where workspaces array is completely empty
    store1.flushSync();
    const db = openVizzardDatabase({ dataDir: dir });
    db.primary.run(
      "UPDATE browser_store_domains SET payload_json = ? WHERE domain_key = 'workspaces'",
      JSON.stringify([]),
    );
    db.close();

    const store2 = new AppStore(dir);
    const loaded = store2.getWorkspaces().workspaces;
    expect(loaded[0].id).toBe("ws-general");
    expect(loaded[0].setupCompleted).toBe(true);
    expect(loaded[0].isolatedSession).toBe(true);
  });

  it("persists workspace favorites per workspace and syncs without stale tab links", () => {
    const dir = makeTempDir();
    const store = new AppStore(dir);

    const favs1 = store.addFavorite("ws-general", {
      url: "https://github.com",
      title: "GitHub",
      pinnedTabId: "tab-123",
    });
    expect(favs1).toHaveLength(1);
    expect(favs1[0].pinnedTabId).toBe("tab-123");

    // Deduplicates by URL
    const favs2 = store.addFavorite("ws-general", {
      url: "https://github.com",
      title: "GitHub Enterprise",
    });
    expect(favs2).toHaveLength(1);
    expect(favs2[0].title).toBe("GitHub Enterprise");

    // Isolated from ws-research
    expect(store.getFavorites("ws-research")).toHaveLength(0);

    // Syncing copies favorites but clears pinnedTabId
    store.syncWorkspaceSettingsAndData("ws-general", "ws-research");
    const synced = store.getFavorites("ws-research");
    expect(synced).toHaveLength(1);
    expect(synced[0].url).toBe("https://github.com");
    expect(synced[0].pinnedTabId).toBeUndefined();

    // Persists across restart
    store.flushSync();
    const reloaded = new AppStore(dir);
    expect(reloaded.getFavorites("ws-general")[0].title).toBe("GitHub Enterprise");
    reloaded.removeFavorite("ws-general", favs2[0].id);
    expect(reloaded.getFavorites("ws-general")).toHaveLength(0);
  });
});

describe("VaultStore (Local Encrypted Password Vault)", () => {
  it("encrypts passwords at rest, isolates by workspace, and supports update/delete", () => {
    const dir = makeTempDir();
    const vault = new VaultStore(dir);
    expect(vault.isEncryptionAvailable()).toBe(true);

    const e1 = vault.upsertEntry("ws-general", "https://github.com", "alice", "s3cr3t-pass!");
    vault.upsertEntry("ws-work", "https://github.com", "alice-work", "work-pass-99");

    // Verify raw file on disk does NOT contain plaintext password
    const diskText = fs.readFileSync(path.join(dir, "vizzard.db"), "utf8");
    expect(diskText).not.toContain("s3cr3t-pass!");
    expect(diskText).not.toContain("work-pass-99");

    // Workspace isolation
    expect(vault.listEntries("ws-general")).toHaveLength(1);
    expect(vault.findForOrigin("ws-general", "https://github.com")[0].password).toBe("s3cr3t-pass!");
    expect(vault.findForOrigin("ws-work", "https://github.com")[0].password).toBe("work-pass-99");

    // Update existing entry instead of duplicating
    vault.upsertEntry("ws-general", "https://github.com", "alice", "new-pass-2026");
    expect(vault.listEntries("ws-general")).toHaveLength(1);
    expect(vault.getCredentials(e1.id)?.password).toBe("new-pass-2026");

    // Reload from disk
    const vault2 = new VaultStore(dir);
    expect(vault2.getCredentials(e1.id)?.password).toBe("new-pass-2026");

    // Clear workspace only removes that workspace
    vault2.clearWorkspace("ws-work");
    expect(vault2.listEntries("ws-work")).toHaveLength(0);
    expect(vault2.listEntries("ws-general")).toHaveLength(1);

    expect(vault2.deleteEntry(e1.id)).toBe(true);
    expect(vault2.listEntries("ws-general")).toHaveLength(0);
  });
});

describe("TabPoolManager — Per-Tab Volume Mixer & Link Peek Modal", () => {
  function createMockPool() {
    const childViews: unknown[] = [];
    const mockWindow = {
      isDestroyed: () => false,
      once: () => {},
      contentView: {
        addChildView: (v: unknown) => {
          if (!childViews.includes(v)) childViews.push(v);
        },
        removeChildView: (v: unknown) => {
          const i = childViews.indexOf(v);
          if (i >= 0) childViews.splice(i, 1);
        },
      },
    } as unknown as Electron.BrowserWindow;

    const mockAdblock = {
      resetTabCounter: () => {},
      setWebContentsAgentControlled: () => {},
      applyPageProtections: async () => {},
    } as unknown as AdblockEngine;

    const peekStates: Array<{ isOpen: boolean; url: string; isLoading: boolean }> = [];
    let activeWs = "ws-general";

    const pool = new TabPoolManager({
      window: mockWindow,
      tabPreloadPath: "tabPreload.js",
      adblock: mockAdblock,
      getSettings: () => ({
        theme: "dark",
        accentPreset: "violet",
        searchEngine: "google",
        showBookmarksBar: false,
        adblockEnabled: true,
        adBlockExceptedSites: [],
        websiteZoom: {},
        mobileEmulation: "none",
        hibernationTimeoutMinutes: 20,
        ai: {
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          apiKey: "",
          includeActiveTabScreenshot: true,
          rateLimiterEnabled: true,
        },
      }),
      getActiveWorkspaceId: () => activeWs,
      onTabsChanged: () => {},
      onNavigationCommitted: () => {},
      onZoomPersisted: () => {},
      onFoundInPage: () => {},
      onPeekStateChanged: (s) => peekStates.push({ isOpen: s.isOpen, url: s.url, isLoading: s.isLoading }),
    });

    return { pool, peekStates, setActiveWs: (ws: string) => (activeWs = ws) };
  }

  it("clamps per-tab volume 0..1, syncs mute at 0%, and sends preload IPC", () => {
    const { pool } = createMockPool();
    const tab = pool.createTab({ url: "https://youtube.com", focus: true });

    tab.setVolume(0.45);
    expect(tab.getSnapshot().volume).toBeCloseTo(0.45);
    expect(tab.getSnapshot().isAudioMuted).toBe(false);
    expect(mockViews[0].sentMessages.at(-1)).toEqual({
      channel: "vizzard:set-volume",
      payload: { volume: 0.45 },
    });

    tab.setVolume(0);
    expect(tab.getSnapshot().volume).toBe(0);
    expect(tab.getSnapshot().isAudioMuted).toBe(true);

    tab.setVolume(1.5); // Clamps to 1 and unmutes
    expect(tab.getSnapshot().volume).toBe(1);
    expect(tab.getSnapshot().isAudioMuted).toBe(false);
  });

  it("opens Link Peek, updates bounds, promotes to tab, and closes on source tab close", async () => {
    const { pool, peekStates } = createMockPool();
    const source = pool.createTab({ url: "https://news.ycombinator.com", focus: true });

    pool.openPeek("https://example.com/article", source.id);
    expect(pool.getPeekState().isOpen).toBe(true);
    expect(pool.getPeekState().url).toBe("https://example.com/article");

    pool.setPeekBounds({ x: 100, y: 80, width: 900, height: 650 });
    const peekViewRec = mockViews[1];
    expect(peekViewRec.bounds).toEqual({ x: 100, y: 80, width: 900, height: 650 });
    expect(peekViewRec.visible).toBe(true);

    // Promote to full tab
    pool.promotePeekToTab();
    expect(pool.getPeekState().isOpen).toBe(false);
    expect(peekViewRec.closed).toBe(true);
    expect(pool.listTabs()).toHaveLength(2);
    expect(pool.getActiveTab()?.currentUrl).toBe("https://example.com/article");

    // Opening another Peek and closing its source tab auto-closes Peek
    const secondTab = pool.getActiveTab()!;
    pool.openPeek("https://another.example.org", secondTab.id);
    expect(pool.getPeekState().isOpen).toBe(true);
    await pool.closeTab(secondTab.id);
    expect(pool.getPeekState().isOpen).toBe(false);
    expect(peekStates.length).toBeGreaterThanOrEqual(4);
  });
});
