import fs from "node:fs";
import path from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import {
  importBrowserProfileBundle,
  type BrowserImportRequest,
  type BrowserProfileImportBundle,
} from "./importer";

if (!isMainThread && parentPort) {
  try {
    const req = workerData as BrowserImportRequest;
    const bundle = importBrowserProfileBundle(req);
    parentPort.postMessage({ ok: true, bundle });
  } catch (err) {
    parentPort.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Offloads multi-browser profile parsing (SQLite history/places copy, SNSS sessions,
 * Arc sidebar JSON, and zoom preferences) onto a dedicated `worker_threads` Worker
 * when the compiled worker JS exists, falling back cleanly to in-process async execution
 * during Vitest / uncompiled TypeScript runs.
 */
export async function runBrowserImportInWorker(
  request: BrowserImportRequest,
  opts?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<BrowserProfileImportBundle> {
  if (opts?.signal?.aborted) {
    throw new Error("Browser import cancelled.");
  }
  const timeoutMs = Math.max(2_000, Math.min(120_000, opts?.timeoutMs ?? 45_000));
  const compiledWorkerPath = path.join(__dirname, "browserImportWorker.js");

  if (!fs.existsSync(compiledWorkerPath)) {
    return await Promise.resolve().then(() => importBrowserProfileBundle(request));
  }

  return await new Promise<BrowserProfileImportBundle>((resolve, reject) => {
    let settled = false;
    const worker = new Worker(compiledWorkerPath, { workerData: request });
    const cleanup = () => {
      clearTimeout(timer);
      opts?.signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      void worker.terminate().catch(() => {});
      reject(new Error("Browser import cancelled."));
    };
    opts?.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      void worker.terminate().catch(() => {});
      reject(new Error(`Browser import worker timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    worker.on("message", (msg: { ok?: boolean; bundle?: BrowserProfileImportBundle; error?: string }) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (msg?.ok && msg.bundle) {
        resolve(msg.bundle);
      } else {
        reject(new Error(msg?.error || "Browser import worker failed."));
      }
    });

    worker.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    worker.on("exit", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== 0) {
        reject(new Error(`Browser import worker exited with code ${code}.`));
      }
    });
  });
}
