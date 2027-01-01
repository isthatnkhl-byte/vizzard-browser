<div align="center">

# Vizzard

### Local-First Autonomous AI Desktop Browser — Built on Electron, Chromium `WebContentsView`, CDP AgentDOM, Hybrid Local Memory & Verified Security Boundaries

[![Version](https://img.shields.io/badge/release-v1.5.12-8b5cf6?style=for-the-badge)](https://github.com/isthatnkhl-byte/vizzard-browser/releases)
[![Electron](https://img.shields.io/badge/Electron-45-47848F?style=for-the-badge&logo=electron&logoColor=white)](https://www.electronjs.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?style=for-the-badge&logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Tests](https://img.shields.io/badge/Vitest-110%20Suites%20%7C%20625%20Tests-22c55e?style=for-the-badge)](#reproducible-audit--verification)
[![Fuses](https://img.shields.io/badge/Electron%20Fuses-Hardened-0d9488?style=for-the-badge)](#security-threat-model--proof-matrix)

[**Download Windows Installer (`VizzardSetup.exe`)**](https://github.com/isthatnkhl-byte/vizzard-browser/releases/latest/download/VizzardSetup.exe) · [**Releases**](https://github.com/isthatnkhl-byte/vizzard-browser/releases/latest) · [**Benchmarks**](#measured-production-benchmarks) · [**Security Proof Matrix**](#security-threat-model--proof-matrix) · [**MCP Guide**](docs/browser-mcp.md)

</div>

---

Vizzard is an engineering-first desktop AI browser combining cookie-isolated Chromium workspaces (`WebContentsView`), a deterministic CDP browser automation engine (`AgentDOM`), a 100% local hybrid memory & activity recall stack, native W3C WebMCP (`document.modelContext`), bidirectional MCP + RFC 7636 PKCE OAuth integrations, an AES-256-GCM AAD credential vault, and fail-closed WireGuard / Cloudflare WARP / Tor privacy tunnels.

Every claim in this README maps directly to implemented source modules, automated test suites, and locally reproducible benchmarks.

---

## Audit Transparency: What Is Verified vs. Explicit Scope

Rather than marketing claims, this table documents what is cryptographically or programmatically verified today alongside explicit boundaries and non-claims:

| Area | Verified Implementation | Explicit Boundary / Scope |
| :--- | :--- | :--- |
| **Test Coverage** | **110 Vitest suites / 625 passing tests** (41,973 test LOC) covering 225 production source files (172,594 LOC). | Benchmarks run against compiled `dist-electron/` modules on Node 24; full visual UI interaction still benefits from live manual QA on target OS builds. |
| **Credential Storage** | Passwords, 2FA TOTP seeds, and PKCE OAuth tokens are encrypted with **AES-256-GCM bound via AAD to `(row_id, origin)`**, wrapped by OS keychain (`safeStorage`). Fails closed if OS encryption is unavailable. | Chat transcripts, `MEMORY.md`, and opt-in Activity Source Cards are stored locally in SQLite WAL on disk (never uploaded to any Vizzard cloud); rely on OS disk encryption (BitLocker/FileVault) for at-rest chat confidentiality. |
| **Prompt-Injection Defense** | Every untrusted tool/page block is wrapped with a per-process 256-bit **HMAC-SHA256 boundary nonce** verified via `crypto.timingSafeEqual`, with spoofed tags scrubbed before injection. | Boundary tagging raises the bar significantly against structural spoofing, but no prompt-level defense is 100% immune to semantic LLM persuasion — mutating actions therefore still pass through `TrustGate` and owner approval gates. |
| **Sandboxed Scripting (`tab_run`)** | Packaged builds disable `RunAsNode` (`@electron/fuses`); `tab_run` executes inside an isolated hidden sandboxed renderer with strict RPC preload and network disabled. | Untrusted page scripts cannot invoke Electron APIs; scripts are bounded by hard step/time budgets and abort on human takeover. |
| **Platform Packaging** | `npm start` runs on Windows, macOS, and Linux for development; `VizzardSetup.exe` and hardened Electron fuse packaging (`scripts/package-win.mjs`) target **Windows x64**. | Signed macOS `.dmg` notarization and Linux AppImage installers are not yet shipped in CI releases. |

---

## Measured Production Benchmarks

All numbers below were measured directly against compiled `dist-electron/` modules using [`scripts/vizzard-benchmark.mjs`](scripts/vizzard-benchmark.mjs) and `npx vitest run --maxWorkers=4` on **Windows x64 · Intel Core Ultra 5 125H (18 logical cores, 15 GB RAM) · Node v24.22.3**:

| Subsystem | Workload | Measured Result | Source / Proof |
| :--- | :--- | :---: | :--- |
| **Turn-0 Memory Recall Prefetch** | 1,000 follow-up hits + unrelated command check | **13.8 µs p50** / 50.6 µs p95 *(100% false-hit rejection)* | [`memoryRecall.ts`](electron/main/memory/memoryRecall.ts) |
| **Multilingual Anaphora Carryover** | 500 EN + Hindi Devanagari follow-ups | **35.7 µs p50** / 96.0 µs p95 | [`memoryRecall.ts`](electron/main/memory/memoryRecall.ts) |
| **Activity Source Cards (SQLite FTS5)** | 1,000 canonicalized pages + 200 temporal queries | **4,361 cards/s** index · **0.341 ms p50** search | [`activityMemory.ts`](electron/main/memory/activityMemory.ts) |
| **SQLite WAL + FTS5 Concurrency** | 1,000 bulk inserts + 50× primary/control preemption | **22.8k–33.0k rows/s** · **11–19 ms** *(0 busy retries)* | [`phase2SqliteAndTransactions.test.ts`](tests/phase2SqliteAndTransactions.test.ts) |
| **HMAC-256 Untrusted Boundaries** | 2,000 wrap + constant-time verify ops | **80,078 ops/s** *(12.49 µs/op, 100% KV invariant)* | [`prompt.ts`](electron/main/agent/prompt.ts) |
| **AES-256-GCM AAD Vault** | 200 encrypt + 200 decrypt + origin-swap test | **22,988 enc/s** · **35,343 dec/s** *(100% tamper block)* | [`vaultStore.ts`](electron/main/storage/vaultStore.ts) |
| **Network Shield / Adblocker** | 2,500 custom rules compile + 10,000 URL matches | **1.62 ms compile** · **120,002 req/s** *(8.33 µs/req)* | [`adblockEngine.ts`](electron/main/browser/adblockEngine.ts) |
| **Weighted Frecency Omnibox** | 3,200-URL corpus + typo (`"githbu"`) + adaptive boost | **18.83 ms p50** / 31.21 ms p95 *(Top-1 typo match)* | [`omniboxFrecency.ts`](electron/main/browser/omniboxFrecency.ts) |
| **PDF FlateDecode Preprocessor** | 200 compressed PDF text extractions (4 MB bomb cap) | **17,678 docs/s** *(0.057 ms avg)* | [`mediaPreprocessorWorker.ts`](electron/main/agent/mediaPreprocessorWorker.ts) |
| **Multi-Browser Bookmark Parser** | 5,000 Chromium bookmarks JSON | **1.61 ms** *(~3.1M bookmarks/s)* | [`importer.ts`](electron/main/browser/importer.ts) |
| **ChatDeletionFence Guard** | 10,000 fenced write leases | **3,747,564 ops/s** | [`chatDeletionFence.ts`](electron/main/agent/chatDeletionFence.ts) |
| **RFC 1928/1929 SOCKS5 Tunnel** | 2 MB live authenticated data-plane echo | **118.4 MB/s** *(16.9 ms)* | [`phase2BenchmarksAndHardening.test.ts`](tests/phase2BenchmarksAndHardening.test.ts) |
| **Production Renderer Build** | Cold Vite 8 build (`dist/`) | **~0.90 s** *(539 KB JS + 53 KB CSS gzipped)* | [`package.json`](package.json) |

Reproduce these exact measurements on your own hardware:

```bash
npm run build && node scripts/vizzard-benchmark.mjs
```

---

## System Architecture

```mermaid
flowchart TB
    subgraph Shell["Zero-Flash Desktop Shell (React 19 + Three.js + Native Overlays)"]
        Win["Win32 BrowserWindow (Shared Theme Chrome Color)"]
        UI["App Shell, Omnibox, Companion Personas & Onboarding"]
        Chat["AiSidebar (1-Click Persona Switcher + Live 720p Tab Video)"]
        Overlays["NativeTooltipWindow, WindowPeek & Floating Notches"]
        Studio["PDF Studio, Office Readers & Document Studio"]
    end

    subgraph IPC["IPC Gatekeeper & Concurrency Plane"]
        Gate["IpcGatekeeper + Capability Tokens + Settings Security"]
        Fence["ChatDeletionFence (LRU Tombstones + Abort Registry)"]
        SQLite["SQLite WAL (Primary + Preemptive Control Connection)"]
        Vault["AES-256-GCM AAD VaultStore + TOTP"]
    end

    subgraph Agent["Autonomous Agent & Hybrid Memory Runtime"]
        Loop["Multi-Session AiAgentLoop (Isolated SessionRuntimeState)"]
        Router["Multi-Provider Router (Gemini / Anthropic / OpenAI / Ollama / CLI Bots)"]
        Memory["Hybrid Recall (14us Prefetch + FTS5 + Int8 Vec + Temporal KG + Activity Cards)"]
        Skills["32 Curated Playbooks + Learned Procedures + Compiled Semantic Recipes"]
        Trust["TrustGate + HMAC-256 Boundaries + Approval Policies"]
    end

    subgraph Browser["Browser Control, Workers & Privacy Network"]
        DOM["CDP AgentDOM (Anti-Shift Click Guard, tab_responses, tab_find_elements)"]
        Preload["Hardened tabPreload (WebMCP + Agent Native-Blocker Guards)"]
        Workers["worker_threads (7-Browser Importer, PDF/EXIF, Adblock Compiler)"]
        MCP["Bidirectional MCP + RFC 7636 PKCE OAuth Connectors"]
        Net["DNS-Time SSRF Guard, Keep-Out Firewall, WireGuard / WARP / Tor"]
    end

    Shell <--> IPC
    IPC <--> Agent
    Agent --> Browser
    Browser --> SQLite
    Agent --> SQLite
    Agent --> Vault
    MCP --> Vault
```

---

## Core Subsystems

### 1. Autonomous Agent Runtime & Specialist Personas
- **Multi-Provider & CLI Bot Routing**: Native streaming adapters for **Google Gemini**, **Anthropic**, **OpenAI**, **OpenRouter**, **Groq**, **Ollama**, OpenAI-compatible endpoints, and local headless CLI bots (`agy`, `claude`, `codex`, `gemini`, `opencode`) with automatic fallback chains and Gemini `thoughtSignature` preservation.
- **6 Functional Companion Personas** ([`shared/companionPersonas.ts`](shared/companionPersonas.ts)): Switchable in 1 click directly from the `AiSidebar` header or `CompanionProfileModal`:
  - **General**, **Research**, **Dev & QA**, **Ops & Inbox**, **Analyst**, and **Writer** — each carrying dedicated system instructions, default reasoning effort, auto-preloaded tool groups, custom owner overrides, and `/` slash-command skill ranking affinity (`rankSkillsForPersona`).
  - Default `koda-general` preserves byte-identical Layer-1 prompt prefixes for maximum KV prompt-cache hit rates across turns.
- **32 Curated Role Playbooks & Domain Recommender** ([`shared/agentSkills.ts`](shared/agentSkills.ts)): Built-in slash commands (`/summarize`, `/research`, `/competitor-matrix`, `/pr-triage`, `/debug-page`, `/api-inspect`, `/inbox-triage`, `/web-to-sheet`, `/draft-brief`, `/create-deck`, `/seo-audit`, `/fact-check`, and more) plus context-aware domain recommendations (`recommendSkillsForContext`).
- **True Multi-Session Concurrency & Deletion Safety**: Each chat thread runs in an isolated `SessionRuntimeState` so switching or opening new chats never aborts running background turns. [`ChatDeletionFence`](electron/main/agent/chatDeletionFence.ts) enforces ref-counted write leases, a 512-entry LRU tombstone guard, immediate `AbortController` teardown for in-flight background work, and SQLite row cleanup to prevent ghost resurrection.
- **Task Journal DAG & Compiled Semantic Recipes**: Long multi-phase tasks fold context through backend `task_journal` checkpoints while showing concise live status cards; repetitive deterministic site workflows compile into zero-token replayable recipes ([`semanticRecipes.ts`](electron/main/agent/semanticRecipes.ts)) with single-step drift self-healing.

### 2. Hybrid Local Memory & Activity Recall
- **Zero-Latency Turn-0 Prefetch & Multilingual Anaphora** ([`memoryRecall.ts`](electron/main/memory/memoryRecall.ts)):
  - Populates memory context asynchronously right after an assistant reply finishes so follow-up turns resolve in **~13.8 µs** instead of stalling Turn 0.
  - Extracts high-salience entities (ticket IDs like `PROJ-142`, domains, quoted terms, proper nouns) for English, Hindi Devanagari, European, and CJK anaphoric follow-ups while explicitly rejecting self-contained imperative commands (`"Open YouTube"`) from stale hits.
  - Monotonic memory epoch counters (`bumpEpoch()`) invalidate stale prefetches across all sessions the instant memory changes.
- **3-Way Hybrid Retrieval**: Combines deterministic `Intl.Segmenter` lexical scoring, local Int8 cosine vector similarity ([`vectorStore.ts`](electron/main/memory/vectorStore.ts)), 2-hop Temporal Knowledge Graph facts with hub-flooding guards ([`knowledgeGraph.ts`](electron/main/memory/knowledgeGraph.ts)), and SQLite FTS5 BM25 history search.
- **Owner-Only Memory Firewall**: Only owner-authored messages can trigger learning; `memory_save` enforces verbatim owner quote verification (`verifyVerbatimQuote`); inferred notes cannot overwrite stated facts; detected secrets are rejected before storage.
- **Opt-In Local Activity Source Cards** ([`activityMemory.ts`](electron/main/memory/activityMemory.ts)): Disabled by default and toggleable in Settings; strictly excluded in Incognito and Keep-Out domains. Strips tracking/secret query parameters (`canonicalizeActivityUrl`), coalesces 5-minute dwell windows, auto-prunes after 30 days, and parses relative temporal queries (`"what did I read yesterday?"`, `"past 3 days"`) into exact SQLite timestamp bounds fed directly into memory recall.

### 3. CDP AgentDOM, Click-Guard Engine & Browser Shell
- **Anti-Shift Click Guard & Resilient Locators** ([`cdpSession.ts`](electron/main/browser/cdpSession.ts), [`agentDom.ts`](electron/main/browser/agentDom.ts)): Viewport-relative `DOM.getContentQuads`, nested-scroll-container reveal with 2-rAF paint settling, 9-point shadow-piercing hit probes, `<label>` proxy resolution for zero-size checkboxes, pre-dispatch anti-shift verification, and exact-target repeat-click loop breaking.
- **Deep Web App Inspection Tools**:
  - `tab_responses`: Same-origin JSON + `401`/`403`/`429` CDP network response capture with 2-minute TTL auto-stop, cross-origin navigation auto-stop, GraphQL `operationName` extraction, JSON top-level key summaries, and JWT/Bearer/secret scrubbing.
  - `tab_find_elements`: Shadow-DOM-piercing paginated locator (`role`, `name`, `text`, `testId`, `selector`, `within`, `attr`) that auto-registers live actionable `@eN` refs + `inViewport` flags.
  - `tab_copy_from`: Clicks site copy controls, captures redacted clipboard deltas, and **restores the owner's original clipboard in `finally`**.
- **Preload Native-Blocker Interception** ([`tabPreload.ts`](electron/preload/tabPreload.ts)): While a tab is actively agent-controlled (and outside protected auth hosts), short-circuits blocking OS dialogs (`window.print`, `showOpenFilePicker`, `showSaveFilePicker`, `showDirectoryPicker`, `requestFullscreen`, `Notification.requestPermission`, and `beforeunload` locks) while leaving human browsing untouched.
- **True 0ms Win32-to-DOM Zero-Flash Theme** ([`shared/themeTokens.ts`](shared/themeTokens.ts), [`index.html`](index.html)): Single mathematical palette function shared by the native Win32 `BrowserWindow({ backgroundColor })`, synchronous `<head>` bootstrap script (with first-launch `prefers-color-scheme` fallback), and live React CSS variables.
- **OS-Native Overlay Primitives**: Click-through display-clamped [`NativeTooltipWindow`](electron/main/browser/nativeTooltipWindow.ts), popup/SSRF-hardened [`WindowPeekController`](electron/main/browser/windowPeek.ts), and zero-copy 720p `getMediaSourceId` live sidebar previews ([`TabVideoPreviewCoordinator`](electron/main/browser/tabVideoPreviews.ts)) enforcing max-4 LRU leases, 20s TTL, and immediate mid-stream revocation upon navigating to auth, payment, Keep-Out, or Incognito URLs.

### 4. Off-Thread Workers, 7-Browser Importer & Frecency Omnibox
- **Worker-Threaded Multi-Browser Importer** ([`importer.ts`](electron/main/browser/importer.ts), [`browserImportWorker.ts`](electron/main/browser/browserImportWorker.ts)): Multi-profile discovery across **Chrome, Edge, Brave, Arc, Vivaldi, Opera, and Firefox** — WAL/SHM-safe temp SQLite copies for live running browsers, Chromium `SNSS` open tabs (latest nav per tab + `TabClosed` pruning), Arc `StorableSidebar.json`, Firefox `places.sqlite` + pure-JS `mozLz40` session decompression, per-site zoom, and opt-in CSV passwords into Vault.
- **Off-Thread Media & Adblock Workers**:
  - [`mediaPreprocessorWorker.ts`](electron/main/agent/mediaPreprocessorWorker.ts): FlateDecode PDF text extraction (4 MB/stream zip-bomb cap, literal/hex/UTF-16BE BOM strings) and PNG/JPEG/GIF/WebP header + EXIF orientation inspection.
  - [`adblockWorker.ts`](electron/main/browser/adblockWorker.ts): SHA-256 hash-cached ABP/EasyList/hosts compilation with `$domain=` over-block protection.
- **Weighted Frecency Omnibox** ([`omniboxFrecency.ts`](electron/main/browser/omniboxFrecency.ts), [`searchSuggestions.ts`](shared/searchSuggestions.ts)): Recency-bucket decay (`<4d` / `<14d` / `<31d` / `<90d`), bounded Damerau-Levenshtein typo matching, `fts5vocab` support, and bidirectional SQLite `address_bar_selections` learning with 30-day decay.

### 5. WebMCP, Bidirectional MCP & Zero-Friction PKCE OAuth
- **Native W3C WebMCP** ([`webMcp.ts`](electron/main/browser/webMcp.ts)): Cross-frame `document.modelContext` / `navigator.modelContext` bridge + declarative `<form toolname>` JSON Schema parsing + `SubmitEvent.agentInvoked` / `respondWith()`.
- **25 External MCP Apps + 4 Native PKCE OAuth Connectors** ([`pkceConnectors.ts`](electron/main/mcp/pkceConnectors.ts), [`shared/externalApps.ts`](shared/externalApps.ts)):
  - RFC 7636 `S256` PKCE loopback flows for **Gmail, Google Calendar, Google Drive, and Slack** launched in the OS browser via `systemBrowserOAuth.ts`, with anti-DNS-rebinding `Host` verification, constant-time `state` validation, `Cache-Control: no-store`, Vault-encrypted token storage, **single-flight automatic token refresh**, and upstream token revocation on disconnect.
- **Built-In Loopback Browser MCP Server** ([`docs/browser-mcp.md`](docs/browser-mcp.md)): Loopback-only (`127.0.0.1`), random bearer token with constant-time comparison, browser-origin rejection, and Trust-gated actions.

---

## Security Threat Model & Proof Matrix

| Threat Vector | Mitigation Implemented | Source Module | Verifying Test Suite |
| :--- | :--- | :--- | :--- |
| **Prompt Injection / Tag Spoofing** | Per-process 256-bit HMAC-SHA256 nonces, constant-time `verifyUntrustedBoundary()`, tag/comment neutralization | [`prompt.ts`](electron/main/agent/prompt.ts) | [`wave1AgentAndShellUpgrades.test.ts`](tests/wave1AgentAndShellUpgrades.test.ts) |
| **SQLite Vault Row / Origin Swap** | AES-256-GCM AAD bound to `(row_id, origin, field)`, OS-keychain wrapped master key, fail-closed integrity errors | [`vaultStore.ts`](electron/main/storage/vaultStore.ts) | [`phase16VaultAndIsolatedWorld.test.ts`](tests/phase16VaultAndIsolatedWorld.test.ts) |
| **SSRF & Cloud Metadata Access** | Pre-socket DNS resolution IP checks blocking loopback, RFC1918, `169.254.169.254`, IPv6 ULA/NAT64, credentials | [`ssrfGuard.ts`](electron/main/network/ssrfGuard.ts) | [`phase11SsrfAndKeepOut.test.ts`](tests/phase11SsrfAndKeepOut.test.ts) |
| **Indirect Memory Poisoning** | Owner-only SQL firewall, verbatim quote proof on `memory_save`, Incognito exclusion, secret rejection | [`memoryService.ts`](electron/main/memory/memoryService.ts) | [`phase19MemoryFirewall.test.ts`](tests/phase19MemoryFirewall.test.ts) |
| **VPN / Tor IP & DNS Leaks** | Fail-closed Kill Switch on tunnel connect/crash, isolated Tor circuits (`SIGNAL NEWNYM`), encrypted WireGuard KeyStore | [`adblockEngine.ts`](electron/main/browser/adblockEngine.ts) | [`vpnPrivacyAndAnonymity.test.ts`](tests/vpnPrivacyAndAnonymity.test.ts) |
| **Post-Delete Chat Resurrection** | `ChatDeletionFence` ref-counted leases, 512-entry LRU tombstones, immediate `AbortController` teardown | [`chatDeletionFence.ts`](electron/main/agent/chatDeletionFence.ts) | [`wave1AgentAndShellUpgrades.test.ts`](tests/wave1AgentAndShellUpgrades.test.ts) |
| **PDF / ZIP Decompression Bombs** | Hard 4 MB/stream `maxOutputLength` on `zlib.inflateSync`, 200-stream cap, central-directory zip-slip & size checks | [`mediaPreprocessorWorker.ts`](electron/main/agent/mediaPreprocessorWorker.ts) | [`p1SecurityFixesWave2.test.ts`](tests/p1SecurityFixesWave2.test.ts) |
| **OAuth Loopback Hijack / Replay** | RFC 7636 `S256` PKCE, `GET`-only, loopback `Host` header check, `timingSafeEqual` state check, `no-store` headers | [`pkceConnectors.ts`](electron/main/mcp/pkceConnectors.ts) | [`wave2WorkersOverlaysMemoryEvalsOAuth.test.ts`](tests/wave2WorkersOverlaysMemoryEvalsOAuth.test.ts) |
| **Live Preview Credential Exposure** | Hard blocks & immediate mid-stream `enforceNavigationSafety` revocation on Auth, Vault, Payment, Keep-Out, Incognito | [`tabVideoPreviews.ts`](electron/main/browser/tabVideoPreviews.ts) | [`wave2WorkersOverlaysMemoryEvalsOAuth.test.ts`](tests/wave2WorkersOverlaysMemoryEvalsOAuth.test.ts) |
| **Unverified Binary / Fuse Tampering** | `@electron/fuses` (`RunAsNode: false`, `EnableEmbeddedAsarIntegrityValidation: true`), Ed25519 release signing tooling | [`package-win.mjs`](scripts/package-win.mjs) | [`codeStudyFixesAndWiring.test.ts`](tests/codeStudyFixesAndWiring.test.ts) |

---

## Internal `vizzard://` Surfaces

| Route | Capabilities |
| :--- | :--- |
| `vizzard://newtab` | Volumetric WebGL particle wordmark, interactive onboarding checklist, orbiting omnibox, favourites & recent visits |
| `vizzard://chat` | Full-page Companion Chat Studio with multi-session sidebar, persona modes, attachments, subagent trees & live tab previews |
| `vizzard://settings` | Single-wheel matte theme customizer, Privacy & Activity Source Cards opt-in, VPN/Tor/Keep-Out, AI providers, fallback chains & browser import |
| `vizzard://memory` | Live owner memory tree inspector, learned procedure skills editor/version rollback, archive & lint health |
| `vizzard://external-apps` | 25-app MCP catalog, 1-click PKCE OAuth (Gmail/Calendar/Drive/Slack), stdio presets & JSON config import |
| `vizzard://passwords` | AES-256-GCM AAD Password Vault, 2FA TOTP generator, password health audit & encrypted export/import |
| `vizzard://tools` & `vizzard://reader` | Interactive `pdfjs-dist` PDF Studio (merge/split/annotate/rotate) & `.md`/`.docx`/`.pptx`/`.xlsx` reader studio |
| `vizzard://history`, `vizzard://bookmarks`, `vizzard://downloads`, `vizzard://browsetime` | Searchable timeline, bookmark manager, MOTW quarantined downloads & real-time screen-time analytics |

---

## Quick Start & Packaging

### Prerequisites
- **Node.js 22+ / 24 LTS** (built-in `node:sqlite`) and **npm**
- **Windows 10/11 (x64)** for `.exe` / installer packaging (`npm start` runs cross-platform in development)

```bash
git clone https://github.com/isthatnkhl-byte/vizzard-browser.git
cd vizzard-browser
npm install
npm start
```

### Build & Local Sync

```bash
# Strict renderer + Electron main TypeScript check
npm run typecheck

# Build production renderer (dist/) and main process (dist-electron/)
npm run build

# Sync build into an existing local Windows Vizzard.exe install (re-computes ASAR integrity hash)
npm run sync:local

# Package standalone Windows app & installer
npm run package:exe
npm run package:installer
```

---

## Reproducible Audit & Verification

Run every verification gate locally with zero cloud credentials required:

```bash
# 1. Strict TypeScript check across renderer, main process, and shared contracts
npm run typecheck

# 2. Full automated verification suite (110 suites / 625 tests)
npx vitest run --maxWorkers=4

# 3. Reproducible production subsystem benchmarks (outputs structured JSON)
npm run build && node scripts/vizzard-benchmark.mjs

# 4. Local agent eval harness (deterministic mock mode, or live BYOK with --mode live --provider openai|anthropic|gemini|ollama)
node scripts/vizzard-eval.mjs --mode mock
```

<div align="center">
<sub>Built with Electron 45, React 19, TypeScript, Three.js, PDF.js, Node SQLite WAL/FTS5, Ghostery Adblocker, and the Model Context Protocol SDK.</sub>
</div>
