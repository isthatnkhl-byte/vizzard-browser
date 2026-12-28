# Third-Party Notices

Vizzard Browser is open-source software licensed under the **Apache License, Version 2.0** (see [LICENSE](./LICENSE) and [NOTICE](./NOTICE)).

## Upstream Open-Source Projects Adapted Under Apache-2.0

### Nod (`n8n-io/nod`)
- **Copyright:** Copyright 2026 n8n GmbH (`https://n8n.io/`)
- **License:** Apache License, Version 2.0
- **Components included or adapted in Vizzard:**
  - Modified/adapted modules: `electron/main/trust/{trustBasis,approvals,approvalTargets}.ts` (trust basis, single-use SQLite approvals, HMAC browser target binding), `electron/main/vault/vaultCrypto.ts` (AES-256-GCM AAD helpers), `electron/main/security/redaction.ts` (multi-layer secret/URL/card redaction), and `electron/main/browser/devtoolsPrivate.ts` (isolated-world injection, `buildMaskScript`, incognito `copySelection`).
  - Design/architectural patterns adapted for Vizzard's embedded SQLite (`node:sqlite`) and Electron `WebContentsView` runtime across Phases 01–18.
  - Unused SaaS/server-side/Composio modules (`trustJev*`, `trustJevModel.json`, `payments.ts`, `PrivateCheckoutSheet.tsx`, `vaultUses.ts`, `vaultAccess.ts`, `communication.ts`, `ownerStarted.ts`, `actionPresentation.ts`, `createApprovalTargetVerifier`, `bugReport.ts`, `feedbackLog.ts`, `feedbackRedaction.ts`, `personalData.ts`) were audited and removed to keep Vizzard lean and desktop-native.
- **Excluded components:** Vizzard does **not** include Nod's GPL-3.0-or-later local speech phonemizer (`src/providers/local-speech/phonemizer-worker.ts`, `Spellophone`, or `eSpeak NG`).

---

## Direct Runtime & Build Dependencies (`package.json`)

| Package | Version | License | Notes |
| :--- | :---: | :---: | :--- |
| `@ghostery/adblocker` | `2.20.3` | MPL-2.0 | Ghostery (file-level copyleft on modified MPL files; unmodified npm dependency). |
| `@modelcontextprotocol/sdk` | `1.32.2` | MIT | Anthropic, PBC |
| `@types/three` | `0.187.0` | MIT | TypeScript definitions |
| `msedge-tts` | `2.1.1` | MIT | Migushthe2nd (note: connects to Microsoft Edge TTS endpoint; verify ToS before commercial redistribution). |
| `pdfjs-dist` | `6.5.438` | Apache-2.0 | Mozilla PDF.js |
| `react` | `19.3.1` | MIT | Meta Platforms, Inc. |
| `react-dom` | `19.3.1` | MIT | Meta Platforms, Inc. |
| `three` | `0.187.0` | MIT | mrdoob |
| `zod` | `4.6.7` | MIT | Colin McDonnell |
| `electron` *(dev/runtime)* | `45.6.1` | MIT | Electron Community (bundles Chromium, Node.js, and respective third-party licenses in `LICENSES.chromium.html`). |
| `@electron/packager` *(dev)* | `20.3.1` | BSD-2-Clause | Mark Lee |
| `@types/react` *(dev)* | `19.3.3` | MIT | TypeScript definitions |
| `@types/react-dom` *(dev)* | `19.3.0` | MIT | TypeScript definitions |
| `@vitejs/plugin-react` *(dev)* | `6.3.1` | MIT | Evan You |
| `typescript` *(dev)* | `7.0.2` | Apache-2.0 | Microsoft Corp. |
| `vite` *(dev)* | `8.4.1` | MIT | Evan You |
| `vitest` *(dev)* | `5.1.2` | MIT | Anthony Fu |
