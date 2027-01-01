import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

export interface CompiledAdblockRuleIndex {
  listHash: string;
  blockedDomains: string[];
  allowDomains: string[];
  urlSubstrings: string[];
  ruleCount: number;
  compiledAt: number;
}

export function computeFilterListHash(rawLists: readonly string[]): string {
  const h = crypto.createHash("sha256");
  for (const list of rawLists) {
    h.update(list || "");
    h.update("\0");
  }
  return h.digest("hex").slice(0, 16);
}

let cachedCompiledIndex: CompiledAdblockRuleIndex | null = null;

/**
 * Compiles ABP / EasyList / hosts filter text into a compact normalized domain &
 * substring index suitable for instant O(1) lookup on the Electron main thread.
 */
export function compileAdblockFilterLists(rawLists: readonly string[]): CompiledAdblockRuleIndex {
  const blocked = new Set<string>();
  const allowed = new Set<string>();
  const substrings = new Set<string>();
  let ruleCount = 0;

  for (const list of rawLists) {
    if (!list) continue;
    const lines = list.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("!") || line.startsWith("[") || line.startsWith("#")) continue;
      // Ignore cosmetic rules here (handled separately)
      if (line.includes("##") || line.includes("#@#")) continue;
      ruleCount += 1;

      const isException = line.startsWith("@@");
      const body = isException ? line.slice(2) : line;
      const dollarIdx = body.indexOf("$");
      const cleanBody = (dollarIdx >= 0 ? body.slice(0, dollarIdx) : body).trim();
      const optionsPart = dollarIdx >= 0 ? body.slice(dollarIdx + 1).toLowerCase() : "";
      if (!cleanBody) continue;
      // Skip domain-scoped rules (`$domain=...`) from global host index to prevent over-blocking unrelated sites
      if (/\bdomain=/.test(optionsPart)) continue;

      // Domain anchor: ||example.com^
      const domainMatch = /^\|\|([a-z0-9.-]+\.[a-z]{2,})\^?$/i.exec(cleanBody);
      if (domainMatch) {
        const domain = domainMatch[1]!.toLowerCase();
        if (isException) allowed.add(domain);
        else blocked.add(domain);
        continue;
      }

      // Hosts file format: 0.0.0.0 tracker.example.com
      const hostsMatch = /^(?:0\.0\.0\.0|127\.0\.0\.1)\s+([a-z0-9.-]+\.[a-z]{2,})$/i.exec(cleanBody);
      if (hostsMatch) {
        blocked.add(hostsMatch[1]!.toLowerCase());
        continue;
      }

      if (!isException && cleanBody.length >= 6 && cleanBody.length <= 120 && !cleanBody.includes("*")) {
        substrings.add(cleanBody.toLowerCase());
      }
    }
  }

  return {
    listHash: computeFilterListHash(rawLists),
    blockedDomains: [...blocked],
    allowDomains: [...allowed],
    urlSubstrings: [...substrings].slice(0, 5_000),
    ruleCount,
    compiledAt: Date.now(),
  };
}

if (!isMainThread && parentPort) {
  try {
    const rawLists = (workerData as { lists?: string[] })?.lists ?? [];
    const index = compileAdblockFilterLists(rawLists);
    parentPort.postMessage({ ok: true, index });
  } catch (err) {
    parentPort.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Offloads EasyList / custom filter compilation off the Electron main thread into
 * a dedicated worker thread, with transparent in-process fallback during tests.
 */
export async function compileAdblockRulesInWorker(
  rawLists: readonly string[],
  opts?: { timeoutMs?: number },
): Promise<CompiledAdblockRuleIndex> {
  const hash = computeFilterListHash(rawLists);
  if (cachedCompiledIndex && cachedCompiledIndex.listHash === hash) {
    return cachedCompiledIndex;
  }
  const timeoutMs = Math.max(1_000, Math.min(30_000, opts?.timeoutMs ?? 15_000));
  const compiledWorkerPath = path.join(__dirname, "adblockWorker.js");

  if (!fs.existsSync(compiledWorkerPath)) {
    const idx = await Promise.resolve().then(() => compileAdblockFilterLists(rawLists));
    cachedCompiledIndex = idx;
    return idx;
  }

  const idx = await new Promise<CompiledAdblockRuleIndex>((resolve, reject) => {
    let settled = false;
    const worker = new Worker(compiledWorkerPath, { workerData: { lists: [...rawLists] } });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void worker.terminate().catch(() => {});
      reject(new Error(`Adblock worker timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    worker.on("message", (msg: { ok?: boolean; index?: CompiledAdblockRuleIndex; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (msg?.ok && msg.index) resolve(msg.index);
      else reject(new Error(msg?.error || "Adblock worker failed."));
    });
    worker.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    worker.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`Adblock worker exited with code ${code}.`));
    });
  });
  cachedCompiledIndex = idx;
  return idx;
}
