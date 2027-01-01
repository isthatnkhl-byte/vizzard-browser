export type UserArtifactKind =
  | "website"
  | "document"
  | "spreadsheet"
  | "presentation"
  | "markdown"
  | "code"
  | "pdf"
  | "image"
  | "file";

export interface UserArtifactRecord {
  id: string;
  title: string;
  fileName: string;
  filePath: string;
  previewUrl: string;
  kind: UserArtifactKind;
  mimeType?: string;
  sizeBytes?: number;
  description?: string;
  sourceTool?: string;
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
}

export function classifyArtifactKind(
  fileName: string,
  toolName?: string,
): UserArtifactKind {
  const lower = String(fileName || "").toLowerCase();
  const extMatch = /\.([a-z0-9]+)$/.exec(lower);
  const ext = extMatch?.[1] || "";

  if (ext === "html" || ext === "htm") return "website";
  if (toolName === "create_document" || ext === "docx" || ext === "doc") return "document";
  if (toolName === "create_presentation" || ext === "pptx" || ext === "ppt")
    return "presentation";
  if (toolName === "create_spreadsheet" || ext === "xlsx" || ext === "xls" || ext === "csv")
    return "spreadsheet";
  if (ext === "md" || ext === "markdown") return "markdown";
  if (ext === "pdf") return "pdf";
  if (["png", "jpg", "jpeg", "webp", "gif", "svg"].includes(ext)) return "image";
  if (
    ["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "css", "json", "xml", "yaml", "yml", "sql"].includes(
      ext,
    )
  ) {
    return "code";
  }
  return "file";
}

export function inferArtifactMimeType(fileName: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(fileName || "")?.[1]?.toLowerCase() || "";
  switch (ext) {
    case "html":
    case "htm":
      return "text/html";
    case "md":
    case "markdown":
      return "text/markdown";
    case "json":
      return "application/json";
    case "csv":
      return "text/csv";
    case "css":
      return "text/css";
    case "js":
    case "mjs":
      return "text/javascript";
    case "ts":
    case "tsx":
      return "text/typescript";
    case "svg":
      return "image/svg+xml";
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "pdf":
      return "application/pdf";
    case "docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case "pptx":
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    case "xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    default:
      return "text/plain";
  }
}

export function findArtifactByQuery(
  artifacts: readonly UserArtifactRecord[],
  query: string,
): UserArtifactRecord | undefined {
  const trimmed = String(query || "").trim().toLowerCase();
  if (!trimmed || artifacts.length === 0) return undefined;

  const exact = artifacts.find(
    (a) =>
      a.id.toLowerCase() === trimmed ||
      a.fileName.toLowerCase() === trimmed ||
      a.title.toLowerCase() === trimmed,
  );
  if (exact) return exact;

  const sorted = [...artifacts].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return sorted.find(
    (a) =>
      a.title.toLowerCase().includes(trimmed) ||
      a.fileName.toLowerCase().includes(trimmed) ||
      (a.description || "").toLowerCase().includes(trimmed),
  );
}

export function formatArtifactBytes(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
