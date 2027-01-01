import { createHash } from "node:crypto";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { neutralised, untrustedBlock, untrustedParts } from "./prompt";
import { redactSecretText } from "../security/redaction";

const imageExtensions: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
};

export type ContextOutputPart =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string };

/**
 * Wraps spilled tool output references in untrusted boundaries, tagging learned-skill payloads explicitly.
 */
export function toolOutputReference(
  name: string,
  content: ContextOutputPart[],
  pointer: string,
): string {
  const isLearnedSkill =
    name === "skills" &&
    content.some(
      (part) =>
        part.type === "text" && part.text.startsWith(untrustedParts("learned skill").open),
    );
  return untrustedBlock(isLearnedSkill ? "learned skill" : name, pointer);
}

export function estimateMessageTokens(textOrContent: string | ContextOutputPart[]): number {
  const chars =
    typeof textOrContent === "string"
      ? textOrContent.length
      : textOrContent.reduce(
          (sum, part) => sum + (part.type === "text" ? part.text.length : 4000),
          0,
        );
  return Math.ceil(chars / 4);
}

/**
 * Persists oversized text or multimodal tool outputs under `<outputsDir>/<sha256>.(txt|json)`
 * and returns a `500`-char head + `500`-char tail preview JSON reference (at default `1000`).
 */
export function createContextOutput(
  outputsDir: string,
  ownerHeader?: string,
  getSecrets?: () => Iterable<string>,
) {
  const files = new Map<string, string>();
  const MAX_SPILL_AGE_MS = 24 * 60 * 60 * 1000;

  // Best-effort background cleanup of spilled outputs older than 24h on boot
  void (async () => {
    try {
      const entries = await readdir(outputsDir);
      const cutoff = Date.now() - MAX_SPILL_AGE_MS;
      for (const entry of entries) {
        const full = join(outputsDir, entry);
        try {
          const st = await stat(full);
          if (st.isFile() && st.mtimeMs < cutoff) {
            await unlink(full).catch(() => {});
          }
        } catch {
          // ignore race
        }
      }
    } catch {
      // directory may not exist yet
    }
  })();

  const save = async (
    content: ContextOutputPart[],
    previewCharacters = 1000,
    signal?: AbortSignal,
  ): Promise<string> => {
    signal?.throwIfAborted();
    const liveSecrets = getSecrets ? [...getSecrets()] : [];
    const safeContent: ContextOutputPart[] = content.map((part) =>
      part.type === "text"
        ? {
            type: "text",
            text: redactSecretText(part.text, liveSecrets, {
              includeAssignments: true,
              includeQueryParams: true,
            }),
          }
        : part,
    );
    const text = safeContent.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
    const key = createHash("sha256").update(JSON.stringify(safeContent)).digest("hex");
    const tail = Math.floor(previewCharacters / 2);
    const preview =
      text.length > previewCharacters ? text.slice(0, previewCharacters - tail) : text;
    const ending =
      tail && text.length > previewCharacters ? { tail: text.slice(-tail) } : {};

    let file = files.get(key);
    if (!file) {
      await mkdir(outputsDir, { recursive: true, mode: 0o700 });
      const hasImages = safeContent.some((part) => part.type === "image");
      if (hasImages) {
        const saved: Array<{ type: string; path: string; mimeType?: string }> = [];
        for (const [index, part] of safeContent.entries()) {
          const mime =
            part.type === "image" ? part.mimeType.toLowerCase().split(";")[0]!.trim() : "";
          const ext = part.type === "image" ? (imageExtensions[mime] ?? "bin") : "txt";
          const fileName = `${key}-${index}.${ext}`;
          const fullPath = join(outputsDir, fileName);
          await writeFile(
            fullPath,
            part.type === "image"
              ? Buffer.from(part.data, "base64")
              : Buffer.from(part.text, "utf8"),
            { signal, mode: 0o600 },
          );
          saved.push(
            part.type === "image"
              ? { type: "image", path: fullPath, mimeType: part.mimeType }
              : { type: "text", path: fullPath },
          );
        }
        file = join(outputsDir, `${key}.json`);
        await writeFile(file, Buffer.from(JSON.stringify({ content: saved }), "utf8"), {
          signal,
          mode: 0o600,
        });
      } else {
        file = join(outputsDir, `${key}.txt`);
        await writeFile(file, Buffer.from(text, "utf8"), { signal, mode: 0o600 });
      }
      if (files.size >= 256) {
        const oldestKey = files.keys().next().value;
        if (oldestKey !== undefined) {
          const evictedPath = files.get(oldestKey);
          files.delete(oldestKey);
          if (evictedPath) {
            void unlink(evictedPath).catch(() => {});
          }
        }
      }
      files.set(key, file);
    }

    const safePreview = neutralised(preview);
    const safeTail = ending.tail ? neutralised(ending.tail) : undefined;
    return JSON.stringify({
      outputFile: file,
      characters: text.length,
      preview: safePreview,
      ...(safeTail ? { tail: safeTail } : {}),
    });
  };

  const spillIfOversized = async (opts: {
    toolName: string;
    text: string;
    maxBytes: number;
    maxTokens?: number;
    previewCharacters?: number;
    isError?: boolean;
    signal?: AbortSignal;
    imageBase64?: string;
  }): Promise<{ text: string; spilled: boolean }> => {
    const parts: ContextOutputPart[] = [{ type: "text", text: opts.text }];
    if (opts.imageBase64) {
      parts.push({ type: "image", mimeType: "image/jpeg", data: opts.imageBase64 });
    }
    const byteLen = Buffer.byteLength(opts.text, "utf8");
    const tokensEst = estimateMessageTokens(parts);
    const exceedsBytes = byteLen > opts.maxBytes;
    const exceedsTokens = opts.maxTokens !== undefined && tokensEst > opts.maxTokens;
    if (!exceedsBytes && !exceedsTokens) {
      const liveSecrets = getSecrets ? [...getSecrets()] : [];
      const safeText = redactSecretText(opts.text, liveSecrets);
      return { text: safeText, spilled: false };
    }
    const pointer = await save(parts, opts.previewCharacters ?? 1000, opts.signal);
    return {
      text: opts.isError ? pointer : toolOutputReference(opts.toolName, parts, pointer),
      spilled: true,
    };
  };

  const bound = async <
    T extends {
      role: string;
      toolName?: string;
      isError?: boolean;
      content: string | ContextOutputPart[];
    },
  >(
    message: T,
    limitTokens: number,
    signal?: AbortSignal,
  ): Promise<T> => {
    if (message.role === "system" || estimateMessageTokens(message.content) <= limitTokens) {
      return message;
    }
    const content: ContextOutputPart[] =
      typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : message.content.filter((p) => p.type === "text" || p.type === "image");
    if (!content.length) return message;
    const pointer = await save(content, 1000, signal);
    const text =
      message.role === "toolResult" && !message.isError
        ? toolOutputReference(message.toolName ?? "tool", content, pointer)
        : (message.role === "user" || message.role === "custom") &&
            ownerHeader &&
            content.some((p) => p.type === "text" && p.text.startsWith(ownerHeader))
          ? `${ownerHeader}\n${pointer}`
          : pointer;
    return estimateMessageTokens(text) < estimateMessageTokens(message.content)
      ? { ...message, content: typeof message.content === "string" ? text : [{ type: "text", text }] }
      : message;
  };

  return { save, spillIfOversized, bound };
}
