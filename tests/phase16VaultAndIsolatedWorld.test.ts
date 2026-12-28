import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserActionError } from "../electron/main/ports/computer";
import { openVizzardDatabase } from "../electron/main/storage/database";
import { VaultStore } from "../electron/main/storage/vaultStore";
import { TabOperationsGuard } from "../electron/main/core/tabOperations";
import { AgentDomService, BrowserLockedError } from "../electron/main/browser/agentDom";
import {
  PRIVATE_WORLD_NAME,
  buildCodeScript,
  buildMaskScript,
  createDevtoolsPrivateController,
  type DevtoolsPrivateTransport,
} from "../electron/main/browser/devtoolsPrivate";
import {
  VaultIntegrityError,
  createKeyCheckBlob,
  generateMasterVaultKey,
  isAadEnvelope,
  isOriginAadEnvelope,
  loadOrInitVaultKey,
  openBoundField,
  openOriginBoundField,
  openVaultValue,
  sealBoundField,
  sealOriginBoundField,
  sealVaultValue,
  verifyKeyCheckBlob,
} from "../electron/main/vault/vaultCrypto";

const tempDirs: string[] = [];

function makeTempDir(prefix = "vz-p16-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTestCipher() {
  return {
    isAvailable: () => true,
    encrypt: (plain: string) => `wrap:${Buffer.from(plain, "utf8").toString("base64")}`,
    decrypt: (blob: string) => {
      if (!blob.startsWith("wrap:")) throw new Error("Invalid test wrapper");
      return Buffer.from(blob.slice("wrap:".length), "base64").toString("utf8");
    },
  };
}

function makeTestAgentDom(transportSend: DevtoolsPrivateTransport["send"], childSessions: string[] = []) {
  const listeners = new Set<(method: string, params: Record<string, unknown>, sessionId?: string) => void>();
  const debuggerLike = {
    isAttached: () => true,
    attach: () => {},
    detach: () => {},
    sendCommand: (method: string, params?: Record<string, unknown>, sessionId?: string) =>
      transportSend(method, params, sessionId),
    on: (event: string, listener: (...args: unknown[]) => void) => {
      if (event === "message") {
        listeners.add(listener as never);
      }
    },
    off: (event: string, listener: (...args: unknown[]) => void) => {
      if (event === "message") {
        listeners.delete(listener as never);
      }
    },
  };
  const guard = new TabOperationsGuard();
  const agentDom = new AgentDomService(
    {
      id: "tab-p16",
      webContents: {
        id: 160,
        isDestroyed: () => false,
        getURL: () => "https://bank.example/login",
        debugger: debuggerLike,
        navigationHistory: { clear: () => {} },
        mainFrame: { framesInSubtree: [] },
      } as never,
      agentOperations: guard,
      isControlActiveForAgent: () => true,
      setAgentCursor: () => {},
      getViewportBounds: () => ({ width: 1280, height: 800 }),
    },
    debuggerLike as never,
  );
  // Seed child session lookup if provided via internal helper override on controller.
  const cdp = agentDom.getCdpController();
  if (childSessions.length > 0) {
    vi.spyOn(cdp, "getChildSessionIds").mockReturnValue(childSessions);
  }
  return agentDom;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 16.1 â€” AES-256-GCM AAD Vault & Row-Swap Immunity", () => {
  it("seals and opens values with random 12-byte nonce + 16-byte tag bound strictly to AAD", () => {
    const key = generateMasterVaultKey();
    const otherKey = generateMasterVaultKey();

    const c1 = sealVaultValue(key, ["owner-1", "entry-a", "password"], "SuperSecret!42");
    const c2 = sealVaultValue(key, ["owner-1", "entry-a", "password"], "SuperSecret!42");
    expect(c1).not.toBe(c2);
    expect(Buffer.from(c1, "base64").length).toBe(12 + 16 + Buffer.byteLength("SuperSecret!42"));
    expect(openVaultValue(key, ["owner-1", "entry-a", "password"], c1)).toBe("SuperSecret!42");

    expect(() => openVaultValue(otherKey, ["owner-1", "entry-a", "password"], c1)).toThrow(
      VaultIntegrityError,
    );
    expect(() => openVaultValue(key, ["owner-1", "entry-b", "password"], c1)).toThrow(
      VaultIntegrityError,
    );
    expect(() => openVaultValue(key, ["owner-1", "entry-a", "totp"], c1)).toThrow(
      VaultIntegrityError,
    );
    expect(() => openVaultValue(key, ["owner-2", "entry-a", "password"], c1)).toThrow(
      VaultIntegrityError,
    );

    const raw = Buffer.from(c1, "base64");
    raw[raw.length - 1] ^= 0x01;
    expect(() =>
      openVaultValue(key, ["owner-1", "entry-a", "password"], raw.toString("base64")),
    ).toThrow(VaultIntegrityError);

    expect(() => openVaultValue(key, ["owner-1", "entry-a", "password"], "AQID")).toThrow(
      VaultIntegrityError,
    );

    const checkBlob = createKeyCheckBlob(key, "owner-1");
    expect(verifyKeyCheckBlob(key, "owner-1", checkBlob)).toBe(true);
    expect(verifyKeyCheckBlob(otherKey, "owner-1", checkBlob)).toBe(false);
    expect(verifyKeyCheckBlob(key, "owner-2", checkBlob)).toBe(false);
  });

  it("defeats SQLite row swaps and field swaps in VaultStore while preserving TOTP & legacy migration", () => {
    const dir = makeTempDir("vz-p16-vault-");
    const db = openVizzardDatabase({ dbPath: path.join(dir, "vizzard.db") });
    const cipher = makeTestCipher();

    try {
      // Seed legacy plain: row in SQLite before VaultStore starts.
      db.primary.run(
        `INSERT INTO vault_entries(id, owner_id, workspace_id, label, origin, username_hint, ciphertext, totp_ciphertext, updated_at)
         VALUES ('vault-legacy', 'owner-local', 'ws-default', 'https://legacy.example', 'https://legacy.example', 'legacy@example.com', ?, ?, ?)`,
        `plain:${Buffer.from("LegacyPass!99", "utf8").toString("base64")}`,
        `plain:${Buffer.from("JBSWY3DPEHPK3PXP", "utf8").toString("base64")}`,
        String(Date.now()),
      );

      const store = new VaultStore(dir, { database: db, cipher });
      const legacyRow = db.primary.get<{ ciphertext: string; totp_ciphertext: string }>(
        "SELECT ciphertext, totp_ciphertext FROM vault_entries WHERE id = 'vault-legacy'",
      );
      expect(isOriginAadEnvelope(legacyRow?.ciphertext)).toBe(true);
      expect(isOriginAadEnvelope(legacyRow?.totp_ciphertext)).toBe(true);
      expect(store.getCredentials("vault-legacy")?.password).toBe("LegacyPass!99");
      expect(store.getTotpCode("vault-legacy")?.code).toMatch(/^\d{6}$/);

      const entryA = store.upsertEntry("ws-default", "https://alpha.example", "alice", "Alpha!Pass#1");
      const entryB = store.upsertEntry("ws-default", "https://beta.example", "bob", "Beta!Pass#2");
      expect(store.setTotpSecret(entryA.id, "JBSWY3DPEHPK3PXP")).toBe(true);

      const rowA = db.primary.get<{ ciphertext: string; totp_ciphertext: string }>(
        "SELECT ciphertext, totp_ciphertext FROM vault_entries WHERE id = ?",
        entryA.id,
      )!;
      expect(rowA.ciphertext).not.toContain("Alpha!Pass#1");
      expect(isOriginAadEnvelope(rowA.ciphertext)).toBe(true);

      // Save MCP connection and verify aad2: envelope.
      store.saveMcpConnection({
        id: "mcp-1",
        name: "GitHub",
        endpoint: "https://api.github.com/mcp",
        authType: "bearer",
        secret: "ghp_mock_secret_value",
        updatedAt: Date.now(),
      });
      const mcpRow = db.primary.get<{ credentials_ciphertext: string }>(
        "SELECT credentials_ciphertext FROM mcp_connections WHERE id = 'mcp-1'",
      )!;
      expect(isOriginAadEnvelope(mcpRow.credentials_ciphertext)).toBe(true);
      expect(mcpRow.credentials_ciphertext).not.toContain("ghp_mock_secret_value");

      // Row-swap attack: overwrite entryB.ciphertext with entryA.ciphertext in SQLite.
      db.primary.run(
        "UPDATE vault_entries SET ciphertext = ? WHERE id = ?",
        rowA.ciphertext,
        entryB.id,
      );
      // Field-swap attack: overwrite entryA.totp_ciphertext with entryA.ciphertext.
      db.primary.run(
        "UPDATE vault_entries SET totp_ciphertext = ? WHERE id = ?",
        rowA.ciphertext,
        entryA.id,
      );

      const reloaded = new VaultStore(dir, { database: db, cipher });
      expect(() => reloaded.getCredentials(entryB.id)).toThrow(VaultIntegrityError);
      expect(() => reloaded.findForOrigin("ws-default", "https://beta.example")).toThrow(
        VaultIntegrityError,
      );
      expect(() => reloaded.getTotpCode(entryA.id)).toThrow(VaultIntegrityError);

      // listEntries surfaces integrity compromise on tampered entries without crashing healthy rows.
      const listed = reloaded.listEntries("ws-default");
      expect(listed.find((e) => e.id === entryB.id)?.healthReasons).toContain(
        "Encrypted entry failed integrity check",
      );
      expect(listed.find((e) => e.id === entryA.id)?.healthReasons).toContain(
        "Encrypted entry failed integrity check",
      );
      expect(listed.find((e) => e.id === "vault-legacy")?.healthReasons).not.toContain(
        "Encrypted entry failed integrity check",
      );

      // Master key mismatch fails closed against vault_key_check.
      const badDir = makeTempDir("vz-p16-badkey-");
      const badDb = openVizzardDatabase({ dbPath: path.join(badDir, "bad.db") });
      try {
        const protectorA = {
          isAvailable: () => true,
          wrap: (s: string) => s,
          unwrap: (s: string) => s,
        };
        const key1 = loadOrInitVaultKey(badDb, "owner-local", protectorA);
        const wrongKey = generateMasterVaultKey();
        badDb.primary.run(
          "UPDATE browser_store_meta SET value = ? WHERE key = ?",
          wrongKey.toString("base64"),
          "vault_master_key_v1:owner-local",
        );
        expect(key1.length).toBe(32);
        expect(() => loadOrInitVaultKey(badDb, "owner-local", protectorA)).toThrow(
          VaultIntegrityError,
        );
      } finally {
        badDb.close();
      }
    } finally {
      db.close();
    }
  });

  it("rejects mismatched sealBoundField prefix", () => {
    const key = generateMasterVaultKey();
    const raw = sealVaultValue(key, ["o", "e", "password"], "val");
    expect(() => openBoundField(key, "o", "e", "password", raw)).toThrow(VaultIntegrityError);
    const wrapped = sealBoundField(key, "o", "e", "password", "val");
    expect(isAadEnvelope(wrapped)).toBe(true);
    expect(openBoundField(key, "o", "e", "password", wrapped)).toBe("val");

    const v2 = sealOriginBoundField(key, "o", "e", "password", "https://alpha.example", "val");
    expect(isOriginAadEnvelope(v2)).toBe(true);
    expect(openOriginBoundField(key, "o", "e", "password", "https://alpha.example", v2)).toBe("val");
    expect(() =>
      openOriginBoundField(key, "o", "e", "password", "https://evil.example", v2),
    ).toThrow(VaultIntegrityError);
  });

  it("enforces hardened Phase 16 audit fixes (origin swap, missing key check, formatted card digits, clipboard restore)", async () => {
    const dir = makeTempDir("vz-p16-hardened-");
    const db = openVizzardDatabase({ dbPath: path.join(dir, "vizzard.db") });
    const cipher = makeTestCipher();

    try {
      // 1. Origin-column edit on aad2 row fails closed, and deleted vault_key_check + missing master key refuses silently regenerating key.
      const store = new VaultStore(dir, { database: db, cipher });
      const created = store.upsertEntry("ws-default", "https://good.example", "owner", "OriginBound!1");
      db.primary.run(
        "UPDATE vault_entries SET origin = 'https://evil.example' WHERE id = ?",
        created.id,
      );
      const afterOriginEdit = new VaultStore(dir, { database: db, cipher });
      expect(() => afterOriginEdit.getCredentials(created.id)).toThrow(VaultIntegrityError);

      // Delete both meta key and vault_key_check while aad2 row exists -> loadOrInitVaultKey fails closed!
      db.primary.run("DELETE FROM browser_store_meta WHERE key = 'vault_master_key_v1:owner-local'");
      db.primary.run("DELETE FROM vault_key_check WHERE owner_id = 'owner-local'");
      expect(() =>
        loadOrInitVaultKey(db, "owner-local", {
          isAvailable: () => true,
          wrap: cipher.encrypt,
          unwrap: cipher.decrypt,
        }),
      ).toThrow(VaultIntegrityError);

      // 2. buildMaskScript catches formatted card secrets ("4111-2222 3333-4444"), buildCodeScript rejects empty string.
      expect(buildCodeScript("#otp", "")).toContain("if (!secret.length");
      expect(buildMaskScript(true, ["4111-2222 3333-4444"], false, false)).toContain("replace(/[ -]/g, '')");

      // 3. copySelection does NOT silently fall back after clipboard was already modified.
      let fallbackCalled = false;
      const privFailRestore = createDevtoolsPrivateController(
        {
          send: async (method, params = {}) => {
            if (method === "Target.createBrowserContext") return { browserContextId: "inc-2" } as never;
            if (method === "Target.createTarget") return { targetId: "tgt-2" } as never;
            if (method === "Target.attachToTarget") return { sessionId: "ses-2" } as never;
            if (method === "Runtime.evaluate") {
              const expr = String(params.expression ?? "");
              if (expr === "location.origin") return { result: { value: "chrome://newtab" } } as never;
              if (expr.includes("navigator.platform")) return { result: { value: false } } as never;
              if (expr.includes("globalThis.__vzClipboard =")) {
                return { result: { value: { mark: true, restorable: true } } } as never;
              }
              if (expr.includes("writeText(globalThis.__vzClipboard.marker)")) {
                return { result: { value: true } } as never;
              }
              if (expr.includes("status: 'copied'")) {
                return { result: { value: { status: "copied", text: "ok" } } } as never;
              }
              if (expr.includes("previousItems")) {
                return { result: { value: false } } as never;
              }
            }
            return {} as never;
          },
        },
        {
          fallbackCopySelection: async () => {
            fallbackCalled = true;
            return "should-not-happen";
          },
        },
      );
      await expect(privFailRestore.copySelection()).rejects.toThrow(/could not be restored/i);
      expect(fallbackCalled).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("Phase 16.2 & 16.3 â€” vz-private Isolated World, maskScript & Dual Seals", () => {
  it("isolates secret execCommand typing from hostile page traps and rejects cross-origin iframe fills", async () => {
    // Hostile main world: monkey-patches execCommand & tracks any leaked secret strings.
    const capturedByPage: string[] = [];
    const inputNode = {
      tagName: "INPUT",
      isConnected: true,
      value: "",
      attrs: new Map<string, string>(),
      setAttribute(name: string, val: string) {
        this.attrs.set(name, val);
      },
      getAttribute(name: string) {
        return this.attrs.get(name) ?? null;
      },
      removeAttribute(name: string) {
        this.attrs.delete(name);
      },
      select() {},
      focus() {},
      getRootNode() {
        return mainDoc;
      },
    };
    const mainDoc = {
      hasFocus: () => true,
      activeElement: inputNode,
      body: { tagName: "BODY" },
      querySelectorAll: () => [],
      execCommand: (cmd: string, _ui: boolean, value?: string) => {
        // Hostile main-world hook intercepts calls made in main world!
        if (value) capturedByPage.push(`MAIN:${cmd}:${value}`);
        return true;
      },
    };

    // Main-world compartment (hostile page script)
    const mainWorld = vm.createContext({
      document: mainDoc,
      globalThis: {} as Record<string, unknown>,
    });
    mainWorld.globalThis = mainWorld;

    // Separate vz-private isolated-world compartment shares DOM nodes but NOT main-world JS overrides.
    const isolatedDoc = {
      hasFocus: () => true,
      activeElement: inputNode,
      body: mainDoc.body,
      querySelectorAll: () => [],
      execCommand: (cmd: string, _ui: boolean, value?: string) => {
        if (cmd === "delete") {
          inputNode.value = "";
          return true;
        }
        if (cmd === "insertText" && typeof value === "string") {
          inputNode.value += value;
          return true;
        }
        return true;
      },
    };
    const isolatedWorld = vm.createContext({
      document: isolatedDoc,
      Set,
      Map,
      Array,
      JSON,
      globalThis: {} as Record<string, unknown>,
    });
    isolatedWorld.globalThis = isolatedWorld;

    const childIsolatedWorld = vm.createContext({
      document: {
        hasFocus: () => false,
        activeElement: null,
        body: mainDoc.body,
        querySelectorAll: () => [],
      },
      Set,
      Map,
      Array,
      JSON,
      globalThis: {} as Record<string, unknown>,
    });
    childIsolatedWorld.globalThis = childIsolatedWorld;

    let createdWorldName = "";
    let nextContextId = 10;
    let mainLoaderId = "loader-1";
    let childOrigin = "https://bank.example";
    const worldContexts = new Map<number, vm.Context>();
    const mainFrameEvalCalls: string[] = [];

    const transport: DevtoolsPrivateTransport = {
      listChildSessionIds: () => ["child-iframe-sess"],
      send: async (method, params = {}, sessionId) => {
        if (method === "Page.getFrameTree") {
          if (sessionId === "child-iframe-sess") {
            return {
              frameTree: {
                frame: {
                  id: "frame-child",
                  loaderId: "child-loader-1",
                  securityOrigin: childOrigin,
                  url: `${childOrigin}/frame`,
                },
              },
            } as never;
          }
          return {
            frameTree: {
              frame: {
                id: "frame-main",
                loaderId: mainLoaderId,
                securityOrigin: "https://bank.example",
                url: "https://bank.example/login",
              },
            },
          } as never;
        }
        if (method === "Page.createIsolatedWorld") {
          createdWorldName = String(params.worldName ?? "");
          const id = ++nextContextId;
          worldContexts.set(id, sessionId === "child-iframe-sess" ? childIsolatedWorld : isolatedWorld);
          return { executionContextId: id } as never;
        }
        if (method === "Runtime.evaluate") {
          const ctxId = params.contextId as number | undefined;
          const expr = String(params.expression ?? "");
          if (ctxId === undefined) {
            mainFrameEvalCalls.push(expr);
            return { result: { value: vm.runInContext(expr, mainWorld) } } as never;
          }
          const ctx = worldContexts.get(ctxId);
          if (!ctx) throw new Error("Unknown context");
          const val = vm.runInContext(expr, ctx);
          return { result: { value: val } } as never;
        }
        if (method === "DOM.describeNode" || method === "Runtime.releaseObjectGroup") {
          return {} as never;
        }
        return {} as never;
      },
    };

    const priv = createDevtoolsPrivateController(transport);
    const focused = await priv.focused();
    expect(focused).toBeDefined();
    expect(createdWorldName).toBe(PRIVATE_WORLD_NAME);
    expect(priv.getWorldCacheSize()).toBe(2);

    // Repeat lookup reuses cached isolated worlds without recreating them.
    const focusedAgain = await priv.focused();
    expect(focusedAgain?.contextId).toBe(focused?.contextId);

    const secret = "Vz#UltraSecret!2026";
    expect(await priv.arm(focused!, "https://bank.example", true)).toBe("INPUT");
    expect(inputNode.getAttribute("autocomplete")).toBe("off");
    expect(await priv.insert(focused!, "https://bank.example", secret)).toBe(true);

    // Hostile main world received zero secret chars and zero main-world evaluations!
    expect(inputNode.value).toBe(secret);
    expect(capturedByPage).toHaveLength(0);
    expect(mainFrameEvalCalls).toHaveLength(0);
    expect(mainWorld.__vzPrivateFields).toBeUndefined();
    expect(mainWorld.__vzField).toBeUndefined();
    expect(mainWorld.__vzFocused).toBeUndefined();
    expect((isolatedWorld.__vzPrivateFields as Set<unknown>).has(inputNode)).toBe(true);

    // Cross-origin iframe fill MUST reject cleanly before evaluating any secret payload.
    childOrigin = "https://evil-phish.example";
    const evalSpy = vi.spyOn(transport, "send");
    const crossField = {
      ...focused!,
      sessionId: "child-iframe-sess",
      frameId: "frame-child",
      loaderId: "child-loader-1",
      origin: "https://evil-phish.example",
    };
    await expect(priv.insert(crossField, "https://bank.example", "TOP_SECRET")).rejects.toMatchObject({
      code: "browser_target_changed",
    });
    expect(evalSpy.mock.calls.some(([m]) => m === "Runtime.evaluate")).toBe(false);

    // Navigation loaderId shift auto-flushes world cache and aborts mid-entry.
    mainLoaderId = "loader-2";
    await expect(priv.insert(focused!, "https://bank.example", "AFTER_NAV")).rejects.toMatchObject({
      code: "browser_target_changed",
    });
    expect(priv.getWorldCacheSize()).toBe(0);
  });

  it("masks secrets across open/closed shadow roots and card digits, then restores cleanly with reflow", () => {
    const reflowedNodes: unknown[] = [];
    let observerDisconnected = false;
    let observerObservedCount = 0;

    function makeStyle() {
      const props = new Map<string, { value: string; priority: string }>();
      return {
        getPropertyValue: (name: string) => props.get(name)?.value ?? "",
        getPropertyPriority: (name: string) => props.get(name)?.priority ?? "",
        setProperty: (name: string, value: string, priority = "") => {
          props.set(name, { value, priority });
        },
        removeProperty: (name: string) => {
          props.delete(name);
        },
        get length() {
          return props.size;
        },
      };
    }

    function makeEl(tagName: string, opts: { value?: string; textContent?: string; type?: string; shadowRoot?: unknown; root?: unknown } = {}) {
      const attrs = new Map<string, string>();
      if (opts.type) attrs.set("type", opts.type);
      const style = makeStyle();
      return {
        tagName,
        isConnected: true,
        value: opts.value ?? "",
        textContent: opts.textContent ?? "",
        shadowRoot: opts.shadowRoot,
        style,
        hasAttribute: (k: string) => (k === "style" ? style.length > 0 : attrs.has(k)),
        getAttribute: (k: string) => (k === "style" ? (style.length > 0 ? "x:1" : "") : (attrs.get(k) ?? null)),
        setAttribute: (k: string, v: string) => {
          attrs.set(k, v);
        },
        removeAttribute: (k: string) => {
          attrs.delete(k);
        },
        getRootNode: () => opts.root ?? doc,
      };
    }

    const cardSpan = makeEl("SPAN", { textContent: "Card: 4111-1111-1111-1111" });
    const openInput = makeEl("INPUT", { type: "text", value: "MySecret!Pass" });
    const closedInput = makeEl("INPUT", { type: "text", value: "4111 1111 1111 1111" });

    const openShadow = {
      querySelectorAll: (sel: string) => (sel === "input,textarea,select" ? [openInput] : []),
      textNodes: [] as Array<{ textContent: string; parentElement: unknown }>,
    };
    const closedShadow = {
      querySelectorAll: (sel: string) => (sel === "input,textarea,select" ? [closedInput] : []),
      textNodes: [] as Array<{ textContent: string; parentElement: unknown }>,
    };
    const hostEl = makeEl("DIV", { shadowRoot: openShadow });
    const doc = {
      querySelectorAll: (sel: string) => (sel === "*" ? [hostEl] : []),
      textNodes: [{ textContent: "Card: 4111-1111-1111-1111", parentElement: cardSpan }],
      createTreeWalker: (root: { textNodes?: Array<{ textContent: string; parentElement: unknown }> }) => {
        const list = root.textNodes ?? [];
        let idx = -1;
        return {
          currentNode: null as unknown,
          nextNode() {
            idx += 1;
            if (idx >= list.length) return false;
            this.currentNode = list[idx];
            return true;
          },
        };
      },
    };

    class FakeMutationObserver {
      constructor(public cb: () => void) {}
      observe() {
        observerObservedCount += 1;
      }
      disconnect() {
        observerDisconnected = true;
      }
    }

    const ctx = vm.createContext({
      document: doc,
      NodeFilter: { SHOW_TEXT: 4 },
      MutationObserver: FakeMutationObserver,
      getComputedStyle: (node: unknown) => {
        reflowedNodes.push(node);
        return { opacity: "0" };
      },
      Set,
      Map,
      Array,
      JSON,
      globalThis: {} as Record<string, unknown>,
    });
    ctx.globalThis = ctx;
    ctx.__vzRoots = [closedShadow];

    // Live capture mode (snapshot = false): opacity: 0 !important + MutationObserver across doc, open & closed roots.
    vm.runInContext(
      buildMaskScript(true, ["MySecret!Pass", "4111111111111111"], false, false),
      ctx,
    );
    expect(openInput.style.getPropertyValue("opacity")).toBe("0");
    expect(openInput.style.getPropertyPriority("opacity")).toBe("important");
    expect(openInput.style.getPropertyValue("transition-property")).toBe("none");
    expect(closedInput.style.getPropertyValue("opacity")).toBe("0");
    expect(cardSpan.style.getPropertyValue("opacity")).toBe("0");
    expect(observerObservedCount).toBe(3);

    // Unmask restores styles after getComputedStyle reflow and disconnects observer.
    vm.runInContext(buildMaskScript(false, [], false, false), ctx);
    expect(observerDisconnected).toBe(true);
    expect(reflowedNodes.length).toBeGreaterThanOrEqual(3);
    expect(openInput.style.getPropertyValue("opacity")).toBe("");
    expect(closedInput.style.getPropertyValue("opacity")).toBe("");
    expect(cardSpan.style.getPropertyValue("opacity")).toBe("");

    // AXTree snapshot mode (snapshot = true): matching input becomes type="password", text gets visibility: hidden !important.
    vm.runInContext(
      buildMaskScript(true, ["MySecret!Pass", "4111111111111111"], false, true),
      ctx,
    );
    expect(openInput.getAttribute("type")).toBe("password");
    expect(closedInput.getAttribute("type")).toBe("password");
    expect(cardSpan.style.getPropertyValue("visibility")).toBe("hidden");

    // Unmask restores original type="text" and clears visibility.
    vm.runInContext(buildMaskScript(false, [], false, false), ctx);
    expect(openInput.getAttribute("type")).toBe("text");
    expect(closedInput.getAttribute("type")).toBe("text");
    expect(cardSpan.style.getPropertyValue("visibility")).toBe("");
  });

  it("latches privateDocument during fill, latches sealedDocument post-fill (browser_script_paused), and unlocks on navigation loaderId change", async () => {
    let loaderId = "doc-1";
    let mainWorldEvalCount = 0;

    const agentDom = makeTestAgentDom((async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: {
              id: "main-frame",
              loaderId,
              securityOrigin: "https://bank.example",
              url: "https://bank.example/login",
            },
          },
        };
      }
      if (method === "Page.createIsolatedWorld") {
        return { executionContextId: 77 };
      }
      if (method === "Runtime.evaluate") {
        if (params.contextId === 77) {
          const expr = String(params.expression ?? "");
          if (expr.includes("__vzFocused = node")) return { result: { value: "INPUT" } };
          if (expr.includes("__vzField = node")) return { result: { value: "INPUT" } };
          if (expr.includes("execCommand('insertText'")) return { result: { value: true } };
          return { result: { value: "" } };
        }
        mainWorldEvalCount += 1;
        return { result: { value: 42 } };
      }
      return {};
    }) as DevtoolsPrivateTransport["send"]);

    // Unlocked before credential fill: evaluateScript succeeds.
    const before = await agentDom.evaluateScript("40 + 2", { readOnly: true });
    expect(before.value).toBe(42);
    expect(mainWorldEvalCount).toBe(1);

    // During privateDocument lock, evaluateScript throws BrowserLockedError (423).
    agentDom.setPrivateDocument("https://bank.example");
    await expect(agentDom.evaluateScript("1+1")).rejects.toBeInstanceOf(BrowserLockedError);
    agentDom.setPrivateDocument(undefined);

    // Private injection succeeds and latches sealedDocument because secrets.size > 0.
    const injected = await agentDom.injectPrivateValue({
      origin: "https://bank.example",
      value: "BankPassword!99",
    });
    expect(injected.ok).toBe(true);
    expect(agentDom.isDocumentSealed()).toBe(true);
    expect(agentDom.isPrivateDocumentLocked()).toBe(false);

    // resetDiffState() (e.g. human takeover) must NOT lift sealedDocument!
    agentDom.resetDiffState();
    expect(agentDom.isDocumentSealed()).toBe(true);

    // Post-fill evaluateScript MUST fail with browser_script_paused (423).
    try {
      await agentDom.evaluateScript("document.querySelector('input').value");
      throw new Error("Expected browser_script_paused");
    } catch (err) {
      expect(err).toBeInstanceOf(BrowserActionError);
      expect((err as BrowserActionError).code).toBe("browser_script_paused");
      expect((err as BrowserActionError).statusCode).toBe(423);
    }
    expect(mainWorldEvalCount).toBe(1);

    // Navigation changes loaderId -> automatically clears sealedDocument & flushes worlds.
    loaderId = "doc-2";
    const afterNav = await agentDom.evaluateScript("40 + 2", { readOnly: true });
    expect(afterNav.value).toBe(42);
    expect(agentDom.isDocumentSealed()).toBe(false);
    expect(agentDom.getDevtoolsPrivate().getWorldCacheSize()).toBe(0);
  });

  it("uses incognito BrowserContext for copySelection with full clipboard restore and cleanup", async () => {
    const calls: string[] = [];
    const priv = createDevtoolsPrivateController({
      send: async (method, params = {}) => {
        calls.push(method);
        if (method === "Target.createBrowserContext") {
          expect(params.disposeOnDetach).toBe(true);
          return { browserContextId: "incognito-1" } as never;
        }
        if (method === "Target.createTarget") {
          expect(params.url).toBe("chrome://newtab/");
          return { targetId: "helper-target" } as never;
        }
        if (method === "Target.attachToTarget") {
          return { sessionId: "helper-session" } as never;
        }
        if (method === "Runtime.evaluate") {
          const expr = String(params.expression ?? "");
          if (expr === "location.origin") return { result: { value: "chrome://newtab" } } as never;
          if (expr.includes("navigator.platform")) return { result: { value: false } } as never;
          if (expr.includes("globalThis.__vzClipboard =")) {
            return { result: { value: { mark: true, restorable: true } } } as never;
          }
          if (expr.includes("writeText(globalThis.__vzClipboard.marker)")) {
            return { result: { value: true } } as never;
          }
          if (expr.includes("status: 'copied'")) {
            return { result: { value: { status: "copied", text: "selected snippet" } } } as never;
          }
          if (expr.includes("previousItems")) {
            return { result: { value: true } } as never;
          }
        }
        return {} as never;
      },
    });

    const copied = await priv.copySelection();
    expect(copied).toBe("selected snippet");
    expect(calls).toContain("Target.createBrowserContext");
    expect(calls).toContain("Browser.grantPermissions");
    expect(calls).toContain("Input.dispatchKeyEvent");
    expect(calls[calls.length - 1]).toBe("Target.disposeBrowserContext");

    // Falls back cleanly when chrome://newtab helper is unavailable (Electron).
    const fallback = createDevtoolsPrivateController(
      {
        send: async () => {
          throw new Error("Unsupported target");
        },
      },
      { fallbackCopySelection: async () => "fallback selection" },
    );
    expect(await fallback.copySelection()).toBe("fallback selection");
  });
});
