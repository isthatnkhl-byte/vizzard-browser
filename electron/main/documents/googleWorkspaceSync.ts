import crypto from "node:crypto";
import { readResponseTextBounded } from "../mcp/safeRemoteFetch";
import { redactSecretText } from "../security/redaction";

const MIME_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const DRIVE_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;
const ALLOWED_DRIVE_HOSTS = new Set(["docs.google.com", "drive.google.com"]);

function escapeHtml(text: string): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function validateSafeDriveLaunchUrl(rawUrl: string | undefined, target: GoogleWorkspaceTarget, fileId: string | undefined): string {
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (
        parsed.protocol === "https:" &&
        !parsed.username &&
        !parsed.password &&
        ALLOWED_DRIVE_HOSTS.has(parsed.hostname.toLowerCase())
      ) {
        return parsed.toString();
      }
    } catch {
      // Fall back to canonical Docs/Drive URL below
    }
  }
  if (!fileId || !DRIVE_ID_RE.test(fileId)) {
    return GOOGLE_NEW_URLS[target];
  }
  const safeId = encodeURIComponent(fileId);
  return target === "sheets"
    ? `https://docs.google.com/spreadsheets/d/${safeId}/edit`
    : target === "slides"
      ? `https://docs.google.com/presentation/d/${safeId}/edit`
      : `https://docs.google.com/document/d/${safeId}/edit`;
}

export type GoogleWorkspaceTarget = "sheets" | "docs" | "slides";

const GOOGLE_MIME_MAP: Record<GoogleWorkspaceTarget, string> = {
  sheets: "application/vnd.google-apps.spreadsheet",
  docs: "application/vnd.google-apps.document",
  slides: "application/vnd.google-apps.presentation",
};

export const GOOGLE_NEW_URLS: Record<GoogleWorkspaceTarget, string> = {
  sheets: "https://sheets.new",
  docs: "https://docs.new",
  slides: "https://slides.new",
};

export interface DriveUploadResult {
  mode: "drive_api" | "clipboard_handoff";
  target: GoogleWorkspaceTarget;
  launchUrl: string;
  fileId?: string;
  clipboardText?: string;
  clipboardHtml?: string;
  message: string;
}

export function buildMultipartDrivePayload(opts: {
  name: string;
  target: GoogleWorkspaceTarget;
  sourceMimeType: string;
  bytes: Buffer;
}): { boundary: string; body: Buffer; contentType: string } {
  const safeMime = String(opts.sourceMimeType || "").trim();
  if (!MIME_TYPE_RE.test(safeMime) || /[\r\n]/.test(safeMime)) {
    throw new Error("Invalid source MIME type for Google Drive upload.");
  }
  const boundary = `vizzard_${crypto.randomUUID().replace(/-/g, "")}`;
  const metadataJson = JSON.stringify({
    name: opts.name,
    mimeType: GOOGLE_MIME_MAP[opts.target],
  });

  const headPart = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadataJson}\r\n` +
      `--${boundary}\r\nContent-Type: ${safeMime}\r\n\r\n`,
    "utf8",
  );
  const tailPart = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    boundary,
    contentType: `multipart/related; boundary=${boundary}`,
    body: Buffer.concat([headPart, opts.bytes, tailPart]),
  };
}

export async function uploadToGoogleDriveWorkspace(opts: {
  oauthToken: string;
  target: GoogleWorkspaceTarget;
  name: string;
  sourceMimeType: string;
  bytes: Buffer;
  fetchFn?: typeof fetch;
}): Promise<DriveUploadResult> {
  const token = String(opts.oauthToken || "").trim();
  if (!token || /[\r\n]/.test(token)) {
    throw new Error("Invalid OAuth token for Google Drive upload.");
  }
  const fetcher = opts.fetchFn ?? fetch;
  const multipart = buildMultipartDrivePayload({
    name: opts.name,
    target: opts.target,
    sourceMimeType: opts.sourceMimeType,
    bytes: opts.bytes,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  timer.unref?.();
  let res: Response;
  try {
    res = await fetcher(
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink",
      {
        method: "POST",
        redirect: "error",
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": multipart.contentType,
        },
        body: new Uint8Array(multipart.body),
      },
    );
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const errText = await readResponseTextBounded(res, 16_384).catch(() => "");
    const safeErr = redactSecretText(errText.slice(0, 220), [], { includeAssignments: true });
    throw new Error(
      `Google Drive sync failed (${res.status}): ${safeErr || res.statusText}`,
    );
  }

  const rawJson = await readResponseTextBounded(res, 256 * 1024);
  const parsedRaw = JSON.parse(rawJson) as unknown;
  const parsed =
    parsedRaw && typeof parsedRaw === "object" && !Array.isArray(parsedRaw)
      ? (parsedRaw as { id?: string; webViewLink?: string; name?: string })
      : {};
  const safeFileId = parsed.id && DRIVE_ID_RE.test(parsed.id) ? parsed.id : undefined;
  const safeName = String(parsed.name || opts.name).replace(/[\r\n\0]/g, " ").slice(0, 200);
  const launchUrl = validateSafeDriveLaunchUrl(parsed.webViewLink, opts.target, safeFileId);

  return {
    mode: "drive_api",
    target: opts.target,
    fileId: safeFileId,
    launchUrl,
    message: `Synced "${safeName}" directly to Google ${opts.target.charAt(0).toUpperCase() + opts.target.slice(1)}.`,
  };
}

export function buildClipboardHandoffForGoogle(opts: {
  target: GoogleWorkspaceTarget;
  fileName: string;
  textContent?: string;
  docxBlocks?: Array<{ kind: string; text?: string; rows?: string[][] }>;
  slides?: Array<{ title: string; bullets: string[]; notes?: string }>;
  sheets?: Array<{ name: string; rows: string[][]; formulas?: Record<string, string> }>;
}): DriveUploadResult {
  const launchUrl = GOOGLE_NEW_URLS[opts.target];

  if (opts.target === "sheets") {
    const first = opts.sheets?.[0];
    const tsv = (first?.rows ?? [])
      .map((row) =>
        row
          .map((cell) => {
            const cleaned = String(cell ?? "").replace(/\t|\r?\n/g, " ");
            return /^[=+\-@\t\r]/.test(cleaned) ? `'${cleaned}` : cleaned;
          })
          .join("\t"),
      )
      .join("\n");
    return {
      mode: "clipboard_handoff",
      target: "sheets",
      launchUrl,
      clipboardText: tsv || opts.textContent || "",
      message: `Sheet rows copied to clipboard — press Ctrl+V in your new Google Sheet tab to paste instantly (or connect a Google Drive OAuth token for 1-click upload).`,
    };
  }

  if (opts.target === "slides") {
    const outline = (opts.slides ?? [])
      .map(
        (sl, idx) =>
          `Slide ${idx + 1}: ${sl.title}\n${sl.bullets.map((b) => `• ${b}`).join("\n")}`,
      )
      .join("\n\n");
    return {
      mode: "clipboard_handoff",
      target: "slides",
      launchUrl,
      clipboardText: outline || opts.textContent || opts.fileName,
      message: `Slide outline copied & opened Google Slides — use File → Import slides (${opts.fileName}) or paste outline directly.`,
    };
  }

  // Docs HTML + plain text handoff
  const htmlParts: string[] = [];
  const textParts: string[] = [];
  if (opts.docxBlocks?.length) {
    for (const b of opts.docxBlocks) {
      if (b.kind === "table" && b.rows?.length) {
        const rowsHtml = b.rows
          .map(
            (r, idx) =>
              `<tr>${r.map((c) => (idx === 0 ? `<th>${escapeHtml(c)}</th>` : `<td>${escapeHtml(c)}</td>`)).join("")}</tr>`,
          )
          .join("");
        htmlParts.push(`<table border="1" cellpadding="6">${rowsHtml}</table>`);
        textParts.push(b.rows.map((r) => r.join("\t")).join("\n"));
      } else if (b.text) {
        const tag = b.kind === "h1" || b.kind === "h2" || b.kind === "h3" ? b.kind : b.kind === "li" ? "li" : "p";
        htmlParts.push(`<${tag}>${escapeHtml(b.text)}</${tag}>`);
        textParts.push(b.kind === "li" ? `• ${b.text}` : b.text);
      }
    }
  } else {
    const raw = (opts.textContent || "").trim();
    textParts.push(raw);
    htmlParts.push(
      raw
        .split(/\r?\n\r?\n/)
        .map((blk) => `<p>${escapeHtml(blk).replace(/\n/g, "<br/>")}</p>`)
        .join(""),
    );
  }

  return {
    mode: "clipboard_handoff",
    target: "docs",
    launchUrl,
    clipboardHtml: `<div>${htmlParts.join("\n")}</div>`,
    clipboardText: textParts.join("\n\n"),
    message: `Formatted document copied to clipboard — press Ctrl+V in Google Docs (or add a Google Drive OAuth token for direct 1-click cloud upload).`,
  };
}
