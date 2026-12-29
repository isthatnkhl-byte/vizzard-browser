import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

export interface CreatedSlideSpec {
  title: string;
  subtitle?: string;
  bullets?: string[];
  table?: { headers: string[]; rows: string[][] };
  notes?: string;
  accentHex?: string;
  backgroundHex?: string;
}

export interface CreatedDocSectionSpec {
  heading?: string;
  level?: 1 | 2 | 3;
  paragraphs?: string[];
  bullets?: string[];
  table?: { headers: string[]; rows: string[][] };
}

export interface CreatedSheetTabSpec {
  name: string;
  rows: Array<Array<string | number | boolean>>;
}

export interface ParsedSlideView {
  index: number;
  title: string;
  bullets: string[];
  tables?: string[][][];
  notes?: string;
  accentHex?: string;
  backgroundHex?: string;
}

export interface ParsedDocxBlock {
  kind: "h1" | "h2" | "h3" | "p" | "li" | "table";
  text?: string;
  runs?: Array<{ text: string; bold?: boolean; italic?: boolean; underline?: boolean; color?: string }>;
  rows?: string[][];
}

export interface ParsedSheetTabView {
  name: string;
  rows: string[][];
  formulas?: Record<string, string>;
}

function escapeXml(raw: string): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Builds a valid ZIP archive in memory (PKZIP 2.0 / deflate) with zero external dependencies.
 */
export function buildZipBuffer(entries: Array<{ name: string; content: Buffer | string }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanName = entry.name.replace(/\\/g, "/").replace(/^\/+/, "");
    const nameBuf = Buffer.from(cleanName, "utf8");
    const rawBuf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, "utf8");
    const checksum = crc32(rawBuf);
    const compressed = zlib.deflateRawSync(rawBuf);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    lh.writeUInt16LE(8, 8); // Deflate
    lh.writeUInt32LE(checksum, 14);
    lh.writeUInt32LE(compressed.length, 18);
    lh.writeUInt32LE(rawBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(checksum, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += 30 + nameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

/**
 * Reads all file entries from a ZIP buffer in memory using central directory headers.
 */
export function readZipEntriesFromBuffer(zipBuf: Buffer): Map<string, Buffer> {
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65558);
  for (let i = zipBuf.length - 22; i >= minOffset; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid Office archive: missing ZIP end-of-central-directory.");
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  if (totalEntries > 2000) {
    throw new Error("Office archive exceeds maximum allowed entry count.");
  }
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const entries = new Map<string, Buffer>();

  let cursor = cdOffset;
  let totalUncompressed = 0;
  const MAX_UNCOMPRESSED = 120 * 1024 * 1024;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > zipBuf.length || zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
      break;
    }
    const method = zipBuf.readUInt16LE(cursor + 10);
    const compressedSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuf.readUInt32LE(cursor + 24);
    const fileNameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(cursor + 42);

    const name = zipBuf
      .toString("utf8", cursor + 46, cursor + 46 + fileNameLen)
      .replace(/\\/g, "/");
    cursor += 46 + fileNameLen + extraLen + commentLen;

    if (!name || name.endsWith("/")) continue;
    if (name.startsWith("/") || name.includes("..") || name.includes("\0")) {
      throw new Error("Office archive contains an unsafe entry path.");
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_UNCOMPRESSED) {
      throw new Error("Archive exceeds safe uncompressed size limit.");
    }

    if (
      localHeaderOffset + 30 > zipBuf.length ||
      zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50
    ) {
      continue;
    }
    const lFileNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lFileNameLen + lExtraLen;
    if (dataStart + compressedSize > zipBuf.length) continue;

    const slice = zipBuf.subarray(dataStart, dataStart + compressedSize);
    const remainingBudget = MAX_UNCOMPRESSED - totalUncompressed + uncompressedSize;
    const entryMaxBytes = Math.min(48 * 1024 * 1024, Math.max(0, remainingBudget));
    let outBuf: Buffer;
    if (method === 0) {
      if (slice.length > entryMaxBytes) {
        throw new Error("Archive exceeds safe uncompressed size limit.");
      }
      outBuf = Buffer.from(slice);
    } else if (method === 8) {
      outBuf = zlib.inflateRawSync(slice, { maxOutputLength: entryMaxBytes });
    } else {
      continue;
    }
    // Track ACTUAL decompressed bytes rather than trusting central directory metadata.
    totalUncompressed = totalUncompressed - uncompressedSize + outBuf.length;
    if (totalUncompressed > MAX_UNCOMPRESSED) {
      throw new Error("Archive exceeds safe uncompressed size limit.");
    }
    entries.set(name, outBuf);
  }
  return entries;
}

// ─── DOCX Generation & Parsing ────────────────────────────────────────────────

function buildDocxInlineRunsXml(raw: string): string {
  const parts = raw.split(/(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/g).filter(Boolean);
  return parts
    .map((part) => {
      if (part.startsWith("**") && part.endsWith("**")) {
        return `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${escapeXml(part.slice(2, -2))}</w:t></w:r>`;
      }
      if (part.startsWith("*") && part.endsWith("*")) {
        return `<w:r><w:rPr><w:i/></w:rPr><w:t xml:space="preserve">${escapeXml(part.slice(1, -1))}</w:t></w:r>`;
      }
      if (part.startsWith("`") && part.endsWith("`")) {
        return `<w:r><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:color w:val="2563EB"/></w:rPr><w:t xml:space="preserve">${escapeXml(part.slice(1, -1))}</w:t></w:r>`;
      }
      return `<w:r><w:t xml:space="preserve">${escapeXml(part)}</w:t></w:r>`;
    })
    .join("");
}

export function generateDocxFromBlocks(input: {
  title?: string;
  blocks: Array<{ kind: "h1" | "h2" | "h3" | "p" | "li" | "table"; text?: string; rows?: string[][] }>;
}): Buffer {
  const sections: CreatedDocSectionSpec[] = [];
  let title = input.title?.trim() || "";
  const first = input.blocks[0];
  let startIdx = 0;
  if (!title && first?.kind === "h1" && first.text) {
    title = first.text;
    startIdx = 1;
  }
  if (!title) title = "Document";

  for (let i = startIdx; i < input.blocks.length; i += 1) {
    const b = input.blocks[i]!;
    if (b.kind === "h1" || b.kind === "h2" || b.kind === "h3") {
      sections.push({
        heading: b.text || "",
        level: b.kind === "h1" ? 1 : b.kind === "h3" ? 3 : 2,
      });
    } else if (b.kind === "li" && b.text) {
      sections.push({ bullets: [b.text] });
    } else if (b.kind === "table" && b.rows && b.rows.length > 0) {
      sections.push({
        table: { headers: b.rows[0]!, rows: b.rows.slice(1) },
      });
    } else if (b.text) {
      sections.push({ paragraphs: [b.text] });
    }
  }
  return generateDocxBuffer({ title, sections });
}

export function generateDocxBuffer(input: {
  title: string;
  subtitle?: string;
  sections?: CreatedDocSectionSpec[];
  markdownBody?: string;
}): Buffer {
  const bodyXml: string[] = [];

  bodyXml.push(
    `<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="44"/><w:color w:val="111827"/></w:rPr><w:t>${escapeXml(input.title)}</w:t></w:r></w:p>`,
  );
  if (input.subtitle?.trim()) {
    bodyXml.push(
      `<w:p><w:pPr><w:pStyle w:val="Subtitle"/></w:pPr><w:r><w:rPr><w:color w:val="4B5563"/><w:sz w:val="24"/></w:rPr><w:t>${escapeXml(input.subtitle.trim())}</w:t></w:r></w:p>`,
    );
  }

  const sections: CreatedDocSectionSpec[] = [...(input.sections ?? [])];
  if (input.markdownBody?.trim() && sections.length === 0) {
    const lines = input.markdownBody.replace(/\r\n/g, "\n").split("\n");
    let current: CreatedDocSectionSpec = { paragraphs: [], bullets: [] };
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      const hm = /^(#{1,3})\s+(.+)$/.exec(t);
      if (hm) {
        if (current.heading || current.paragraphs?.length || current.bullets?.length) {
          sections.push(current);
        }
        current = {
          heading: hm[2],
          level: hm[1]!.length as 1 | 2 | 3,
          paragraphs: [],
          bullets: [],
        };
      } else if (/^[-*]\s+/.test(t)) {
        current.bullets = [...(current.bullets ?? []), t.replace(/^[-*]\s+/, "")];
      } else {
        current.paragraphs = [...(current.paragraphs ?? []), t];
      }
    }
    if (current.heading || current.paragraphs?.length || current.bullets?.length) {
      sections.push(current);
    }
  }

  for (const sec of sections) {
    if (sec.heading?.trim()) {
      const lvl = sec.level === 1 ? "Heading1" : sec.level === 3 ? "Heading3" : "Heading2";
      const sz = sec.level === 1 ? 34 : sec.level === 3 ? 24 : 28;
      bodyXml.push(
        `<w:p><w:pPr><w:pStyle w:val="${lvl}"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="${sz}"/><w:color w:val="1D4ED8"/></w:rPr><w:t>${escapeXml(sec.heading.trim())}</w:t></w:r></w:p>`,
      );
    }
    for (const p of sec.paragraphs ?? []) {
      if (p.trim()) {
        bodyXml.push(`<w:p>${buildDocxInlineRunsXml(p.trim())}</w:p>`);
      }
    }
    for (const b of sec.bullets ?? []) {
      if (b.trim()) {
        bodyXml.push(
          `<w:p><w:pPr><w:pStyle w:val="ListBullet"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>${buildDocxInlineRunsXml(b.trim())}</w:p>`,
        );
      }
    }
    if (sec.table && sec.table.headers.length > 0) {
      const allRows = [sec.table.headers, ...sec.table.rows];
      const rowsXml = allRows
        .map((row, rIdx) => {
          const cellsXml = row
            .map((cell) => {
              const runPr = rIdx === 0 ? "<w:rPr><w:b/></w:rPr>" : "";
              return `<w:tc><w:tcPr>${rIdx === 0 ? '<w:shd w:val="clear" w:color="auto" w:fill="EEF2FF"/>' : ""}</w:tcPr><w:p><w:r>${runPr}<w:t xml:space="preserve">${escapeXml(cell)}</w:t></w:r></w:p></w:tc>`;
            })
            .join("");
          return `<w:tr>${cellsXml}</w:tr>`;
        })
        .join("");
      bodyXml.push(
        `<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="4" w:color="CBD5E1"/><w:insideH w:val="single" w:sz="4" w:color="E2E8F0"/><w:left w:val="single" w:sz="4" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:color="CBD5E1"/><w:insideV w:val="single" w:sz="4" w:color="E2E8F0"/></w:tblBorders></w:tblPr>${rowsXml}</w:tbl>`,
      );
    }
  }

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bodyXml.join("\n    ")}
    <w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
  </w:body>
</w:document>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style>
  <w:style w:type="paragraph" w:styleId="Subtitle"><w:name w:val="Subtitle"/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/></w:style>
  <w:style w:type="paragraph" w:styleId="ListBullet"><w:name w:val="List Bullet"/></w:style>
</w:styles>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const docRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  return buildZipBuffer([
    { name: "[Content_Types].xml", content: contentTypesXml },
    { name: "_rels/.rels", content: relsXml },
    { name: "word/_rels/document.xml.rels", content: docRelsXml },
    { name: "word/styles.xml", content: stylesXml },
    { name: "word/document.xml", content: documentXml },
  ]);
}

function parseDocxRuns(pInner: string): NonNullable<ParsedDocxBlock["runs"]> {
  const runs: NonNullable<ParsedDocxBlock["runs"]> = [];
  const rRegex = /<w:r(?:\s[^>]*)?>([\s\S]*?)<\/w:r>/g;
  const tRegex = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
  let rMatch: RegExpExecArray | null;
  while ((rMatch = rRegex.exec(pInner)) !== null) {
    const rBody = rMatch[1] ?? "";
    const parts: string[] = [];
    let tMatch: RegExpExecArray | null;
    tRegex.lastIndex = 0;
    while ((tMatch = tRegex.exec(rBody)) !== null) {
      parts.push(decodeXmlEntities(tMatch[1] ?? ""));
    }
    const text = parts.join("");
    if (!text) continue;
    const bold = /<w:b(?:\s|\/|>)/i.test(rBody) && !/<w:b\s+w:val="(?:0|false)"/i.test(rBody);
    const italic = /<w:i(?:\s|\/|>)/i.test(rBody) && !/<w:i\s+w:val="(?:0|false)"/i.test(rBody);
    const underline = /<w:u\s+w:val="(?!none)[^"]+"/i.test(rBody);
    const colorMatch = /<w:color\s+w:val="([0-9a-fA-F]{6})"/i.exec(rBody);
    runs.push({
      text,
      ...(bold ? { bold } : {}),
      ...(italic ? { italic } : {}),
      ...(underline ? { underline } : {}),
      ...(colorMatch?.[1] && colorMatch[1].toLowerCase() !== "000000"
        ? { color: `#${colorMatch[1]}` }
        : {}),
    });
  }
  return runs;
}

export function parseDocxBuffer(buf: Buffer): { blocks: ParsedDocxBlock[]; textContent: string } {
  const entries = readZipEntriesFromBuffer(buf);
  const docXml = entries.get("word/document.xml")?.toString("utf8") ?? "";
  if (!docXml) {
    throw new Error("Invalid .docx file: missing word/document.xml.");
  }

  const blocks: ParsedDocxBlock[] = [];
  const allText: string[] = [];
  const blockRegex = /(<w:tbl(?:\s[^>]*)?>[\s\S]*?<\/w:tbl>)|(<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>)/g;
  let m: RegExpExecArray | null;

  while ((m = blockRegex.exec(docXml)) !== null) {
    if (m[1]) {
      // Parse table rows
      const tblXml = m[1];
      const rows: string[][] = [];
      const trRegex = /<w:tr(?:\s[^>]*)?>([\s\S]*?)<\/w:tr>/g;
      let trM: RegExpExecArray | null;
      while ((trM = trRegex.exec(tblXml)) !== null) {
        const rowCells: string[] = [];
        const tcRegex = /<w:tc(?:\s[^>]*)?>([\s\S]*?)<\/w:tc>/g;
        let tcM: RegExpExecArray | null;
        while ((tcM = tcRegex.exec(trM[1] ?? "")) !== null) {
          const texts: string[] = [];
          const wtRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
          let wtM: RegExpExecArray | null;
          while ((wtM = wtRe.exec(tcM[1] ?? "")) !== null) {
            texts.push(decodeXmlEntities(wtM[1] ?? ""));
          }
          rowCells.push(texts.join(" ").replace(/\s+/g, " ").trim());
        }
        if (rowCells.length > 0) rows.push(rowCells);
      }
      if (rows.length > 0) {
        blocks.push({ kind: "table", rows });
        allText.push(rows.map((r) => `| ${r.join(" | ")} |`).join("\n"));
      }
      continue;
    }

    const pXml = m[2] ?? "";
    const runs = parseDocxRuns(pXml);
    const text = runs.map((r) => r.text).join("").replace(/\s+/g, " ").trim();
    if (!text) continue;

    const styleMatch = pXml.match(/<w:pStyle\s+w:val="([^"]+)"/i);
    const style = (styleMatch?.[1] ?? "").toLowerCase();
    const isList = /<w:numPr[\s/>]/i.test(pXml) || style.includes("list");

    let kind: ParsedDocxBlock["kind"] = "p";
    if (style.includes("heading1") || style === "title") kind = "h1";
    else if (style.includes("heading2") || style === "subtitle") kind = "h2";
    else if (style.includes("heading3") || style.includes("heading4")) kind = "h3";
    else if (isList) kind = "li";

    blocks.push({ kind, text, ...(runs.length > 0 ? { runs } : {}) });
    allText.push(kind === "li" ? `- ${text}` : text);
  }

  return { blocks, textContent: allText.join("\n") };
}

// ─── PPTX Generation & Parsing ────────────────────────────────────────────────

export function generatePptxBuffer(input: {
  title: string;
  slides: CreatedSlideSpec[];
}): Buffer {
  const slides =
    input.slides.length > 0
      ? input.slides
      : [{ title: input.title || "Untitled Presentation", bullets: [] }];

  const files: Array<{ name: string; content: string }> = [];
  const slideOverrides: string[] = [];
  const slideRelsInPres: string[] = [];
  const slideIdEntries: string[] = [];

  for (let i = 0; i < slides.length; i += 1) {
    const idx = i + 1;
    const sl = slides[i]!;
    const bgHex = (sl.backgroundHex || "0F172A").replace(/^#/, "").toUpperCase();
    const accentHex = (sl.accentHex || "8B5CF6").replace(/^#/, "").toUpperCase();

    const bulletsParas = (sl.bullets ?? [])
      .filter((b) => b.trim().length > 0)
      .map(
        (b) =>
          `<a:p><a:pPr marL="342900" indent="-228600"><a:buChar char="•"/></a:pPr><a:r><a:rPr lang="en-US" sz="2000"><a:solidFill><a:srgbClr val="E2E8F0"/></a:solidFill></a:rPr><a:t>${escapeXml(b.trim())}</a:t></a:r></a:p>`,
      )
      .join("");

    const subtitleShape = sl.subtitle?.trim()
      ? `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Subtitle"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="914400" y="1350000"/><a:ext cx="10363200" cy="450000"/></p:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="1600"><a:solidFill><a:srgbClr val="94A3B8"/></a:solidFill></a:rPr><a:t>${escapeXml(sl.subtitle.trim())}</a:t></a:r></a:p></p:txBody></p:sp>`
      : "";

    let tableXml = "";
    if (sl.table && sl.table.headers.length > 0) {
      const colW = Math.floor(10200000 / sl.table.headers.length);
      const gridCols = sl.table.headers.map(() => `<a:gridCol w="${colW}"/>`).join("");
      const allTblRows = [sl.table.headers, ...sl.table.rows.slice(0, 6)];
      const trs = allTblRows
        .map((row, rIdx) => {
          const tcs = row
            .map(
              (cell) =>
                `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="1300" b="${rIdx === 0 ? "1" : "0"}"><a:solidFill><a:srgbClr val="F8FAFC"/></a:solidFill></a:rPr><a:t>${escapeXml(cell)}</a:t></a:r></a:p></a:txBody><a:tcPr><a:solidFill><a:srgbClr val="${rIdx === 0 ? "1E293B" : "0F172A"}"/></a:solidFill></a:tcPr></a:tc>`,
            )
            .join("");
          return `<a:tr h="360000">${tcs}</a:tr>`;
        })
        .join("");
      tableXml = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="5" name="Table"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="914400" y="3800000"/><a:ext cx="10363200" cy="2200000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblGrid>${gridCols}</a:tblGrid>${trs}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
    }

    const slideXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="${bgHex}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="9" name="AccentBar"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="914400" y="520000"/><a:ext cx="900000" cy="60000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="${accentHex}"/></a:solidFill></p:spPr>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="914400" y="640000"/><a:ext cx="10363200" cy="700000"/></p:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="3200" b="1"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>${escapeXml(sl.title)}</a:t></a:r></a:p></p:txBody>
      </p:sp>
      ${subtitleShape}
      <p:sp>
        <p:nvSpPr><p:cNvPr id="4" name="Content"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="914400" y="1850000"/><a:ext cx="10363200" cy="4000000"/></p:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${bulletsParas || "<a:p><a:r><a:t></a:t></a:r></a:p>"}</p:txBody>
      </p:sp>
      ${tableXml}
    </p:spTree>
  </p:cSld>
</p:sld>`;

    files.push({ name: `ppt/slides/slide${idx}.xml`, content: slideXml });
    slideOverrides.push(
      `<Override PartName="/ppt/slides/slide${idx}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
    );

    const slideRelTargets = [
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`,
    ];

    if (sl.notes?.trim()) {
      const notesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>
    <p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${escapeXml(sl.notes.trim())}</a:t></a:r></a:p></p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:notes>`;
      files.push({ name: `ppt/notesSlides/notesSlide${idx}.xml`, content: notesXml });
      slideOverrides.push(
        `<Override PartName="/ppt/notesSlides/notesSlide${idx}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`,
      );
      slideRelTargets.push(
        `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${idx}.xml"/>`,
      );
    }

    files.push({
      name: `ppt/slides/_rels/slide${idx}.xml.rels`,
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slideRelTargets.join("")}</Relationships>`,
    });

    slideRelsInPres.push(
      `<Relationship Id="rId${idx + 10}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${idx}.xml"/>`,
    );
    slideIdEntries.push(`<p:sldId id="${255 + idx}" r:id="rId${idx + 10}"/>`);
  }

  files.push({
    name: "[Content_Types].xml",
    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
  ${slideOverrides.join("\n  ")}
</Types>`,
  });
  files.push({
    name: "_rels/.rels",
    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`,
  });
  files.push({
    name: "ppt/presentation.xml",
    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slideIdEntries.join("")}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000" type="screen16x9"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
  });
  files.push({
    name: "ppt/_rels/presentation.xml.rels",
    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>${slideRelsInPres.join("")}</Relationships>`,
  });
  files.push({
    name: "ppt/slideMasters/slideMaster1.xml",
    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`,
  });
  files.push({
    name: "ppt/slideMasters/_rels/slideMaster1.xml.rels",
    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`,
  });
  files.push({
    name: "ppt/slideLayouts/slideLayout1.xml",
    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>`,
  });
  files.push({
    name: "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`,
  });

  return buildZipBuffer(files);
}

function extractParagraphsFromXml(xml: string, pTag: string, tTag: string): string[] {
  const out: string[] = [];
  const pRegex = new RegExp(`<${pTag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${pTag}>`, "g");
  const tRegex = new RegExp(`<${tTag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tTag}>`, "g");
  let pMatch: RegExpExecArray | null;
  while ((pMatch = pRegex.exec(xml)) !== null) {
    const inner = pMatch[1] ?? "";
    const parts: string[] = [];
    let tMatch: RegExpExecArray | null;
    tRegex.lastIndex = 0;
    while ((tMatch = tRegex.exec(inner)) !== null) {
      parts.push(decodeXmlEntities(tMatch[1] ?? ""));
    }
    const line = parts.join("").replace(/\s+/g, " ").trim();
    if (line) out.push(line);
  }
  return out;
}

export function parsePptxBuffer(buf: Buffer): { slides: ParsedSlideView[]; textContent: string } {
  const entries = readZipEntriesFromBuffer(buf);
  const slideKeys = [...entries.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)\.xml/i)?.[1] ?? 0);
      const nb = Number(b.match(/slide(\d+)\.xml/i)?.[1] ?? 0);
      return na - nb;
    });

  const slides: ParsedSlideView[] = [];
  const allText: string[] = [];

  for (const key of slideKeys) {
    const num = Number(key.match(/slide(\d+)\.xml/i)?.[1] ?? slides.length + 1);
    const xml = entries.get(key)?.toString("utf8") ?? "";

    const tables: string[][][] = [];
    const tblRegex = /<a:tbl(?:\s[^>]*)?>([\s\S]*?)<\/a:tbl>/g;
    let tblMatch: RegExpExecArray | null;
    while ((tblMatch = tblRegex.exec(xml)) !== null) {
      const rows: string[][] = [];
      const trRegex = /<a:tr(?:\s[^>]*)?>([\s\S]*?)<\/a:tr>/g;
      let trM: RegExpExecArray | null;
      while ((trM = trRegex.exec(tblMatch[1] ?? "")) !== null) {
        const row: string[] = [];
        const tcRegex = /<a:tc(?:\s[^>]*)?>([\s\S]*?)<\/a:tc>/g;
        let tcM: RegExpExecArray | null;
        while ((tcM = tcRegex.exec(trM[1] ?? "")) !== null) {
          row.push(extractParagraphsFromXml(tcM[1] ?? "", "a:p", "a:t").join(" "));
        }
        if (row.length > 0) rows.push(row);
      }
      if (rows.length > 0) tables.push(rows);
    }

    const xmlWithoutTables = xml.replace(/<a:tbl(?:\s[^>]*)?>[\s\S]*?<\/a:tbl>/g, "");
    const paragraphs = extractParagraphsFromXml(xmlWithoutTables, "a:p", "a:t");
    const title = paragraphs[0] ?? `Slide ${num}`;
    const bullets = paragraphs.slice(1);

    const bgMatch = /<p:bg>[\s\S]*?<a:srgbClr\s+val="([0-9a-fA-F]{6})"/i.exec(xml);
    const accentMatch = /name="AccentBar"[\s\S]*?<a:srgbClr\s+val="([0-9a-fA-F]{6})"/i.exec(xml);

    const notesKey = `ppt/notesSlides/notesSlide${num}.xml`;
    const notesXml = entries.get(notesKey)?.toString("utf8");
    const notes = notesXml
      ? extractParagraphsFromXml(notesXml, "a:p", "a:t")
          .filter((line) => line !== String(num))
          .join("\n")
      : undefined;

    slides.push({
      index: num,
      title,
      bullets,
      ...(tables.length > 0 ? { tables } : {}),
      ...(notes ? { notes } : {}),
      ...(bgMatch?.[1] ? { backgroundHex: `#${bgMatch[1]}` } : {}),
      ...(accentMatch?.[1] ? { accentHex: `#${accentMatch[1]}` } : {}),
    });
    allText.push(`# Slide ${num}: ${title}`);
    for (const b of bullets) allText.push(`- ${b}`);
    if (notes) allText.push(`Notes: ${notes}`);
  }

  return { slides, textContent: allText.join("\n") };
}

// ─── XLSX (Google Sheets / Excel) Generation & Parsing ────────────────────────

function colIndexToLetters(zeroIdx: number): string {
  let n = zeroIdx + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function lettersToColIndex(colStr: string): number {
  let res = 0;
  for (let i = 0; i < colStr.length; i += 1) {
    res = res * 26 + (colStr.charCodeAt(i) - 64);
  }
  return Math.max(0, res - 1);
}

export function generateXlsxBuffer(input: { sheets: CreatedSheetTabSpec[] }): Buffer {
  const sheets =
    input.sheets.length > 0
      ? input.sheets
      : [{ name: "Sheet1", rows: [["No data"]] }];

  const files: Array<{ name: string; content: string }> = [];
  const sheetOverrides: string[] = [];
  const workbookSheetsXml: string[] = [];
  const workbookRelsXml: string[] = [];

  for (let sIdx = 0; sIdx < sheets.length; sIdx += 1) {
    const num = sIdx + 1;
    const sheet = sheets[sIdx]!;
    const cleanName = (sheet.name || `Sheet${num}`)
      .replace(/[\\/?*[\]:]/g, " ")
      .trim()
      .slice(0, 31) || `Sheet${num}`;

    const rowsXml = sheet.rows
      .map((row, rIdx) => {
        const rowNum = rIdx + 1;
        const styleAttr = rIdx === 0 ? ' s="1"' : "";
        const cellsXml = row
          .map((val, cIdx) => {
            const ref = `${colIndexToLetters(cIdx)}${rowNum}`;
            if (typeof val === "number" && Number.isFinite(val)) {
              return `<c r="${ref}"${styleAttr}><v>${val}</v></c>`;
            }
            if (typeof val === "boolean") {
              return `<c r="${ref}" t="b"${styleAttr}><v>${val ? 1 : 0}</v></c>`;
            }
            const str = String(val ?? "");
            if (str.startsWith("=") && str.length > 1) {
              return `<c r="${ref}"${styleAttr}><f>${escapeXml(str.slice(1))}</f></c>`;
            }
            const maybeNum = str.trim() !== "" && !Number.isNaN(Number(str)) && /^-?\d+(?:\.\d+)?$/.test(str.trim());
            if (maybeNum && rIdx > 0) {
              return `<c r="${ref}"${styleAttr}><v>${Number(str)}</v></c>`;
            }
            return `<c r="${ref}" t="inlineStr"${styleAttr}><is><t xml:space="preserve">${escapeXml(str)}</t></is></c>`;
          })
          .join("");
        return `<row r="${rowNum}">${cellsXml}</row>`;
      })
      .join("\n    ");

    const wsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    ${rowsXml}
  </sheetData>
</worksheet>`;

    files.push({ name: `xl/worksheets/sheet${num}.xml`, content: wsXml });
    sheetOverrides.push(
      `<Override PartName="/xl/worksheets/sheet${num}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    );
    workbookSheetsXml.push(
      `<sheet name="${escapeXml(cleanName)}" sheetId="${num}" r:id="rId${num}"/>`,
    );
    workbookRelsXml.push(
      `<Relationship Id="rId${num}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${num}.xml"/>`,
    );
  }

  files.push({
    name: "[Content_Types].xml",
    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${sheetOverrides.join("\n  ")}
</Types>`,
  });
  files.push({
    name: "_rels/.rels",
    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  });
  files.push({
    name: "xl/workbook.xml",
    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${workbookSheetsXml.join("")}</sheets></workbook>`,
  });
  files.push({
    name: "xl/_rels/workbook.xml.rels",
    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${workbookRelsXml.join("")}<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
  });
  files.push({
    name: "xl/styles.xml",
    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>
  <fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1E293B"/></patternFill></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/></border></borders>
  <cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" applyFont="1" applyFill="1"/></cellXfs>
</styleSheet>`,
  });

  return buildZipBuffer(files);
}

export function parseXlsxBuffer(buf: Buffer): { sheets: ParsedSheetTabView[]; textContent: string } {
  const entries = readZipEntriesFromBuffer(buf);
  const workbookXml = entries.get("xl/workbook.xml")?.toString("utf8") ?? "";
  const wbRelsXml = entries.get("xl/_rels/workbook.xml.rels")?.toString("utf8") ?? "";
  const sharedStringsXml = entries.get("xl/sharedStrings.xml")?.toString("utf8") ?? "";

  const sharedStrings: string[] = [];
  if (sharedStringsXml) {
    const siRe = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g;
    let siM: RegExpExecArray | null;
    while ((siM = siRe.exec(sharedStringsXml)) !== null) {
      const parts: string[] = [];
      const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
      let tM: RegExpExecArray | null;
      while ((tM = tRe.exec(siM[1] ?? "")) !== null) {
        parts.push(decodeXmlEntities(tM[1] ?? ""));
      }
      sharedStrings.push(parts.join(""));
    }
  }

  const relMap = new Map<string, string>();
  const relRe = /<Relationship\s+[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/g;
  let rM: RegExpExecArray | null;
  while ((rM = relRe.exec(wbRelsXml)) !== null) {
    const target = (rM[2] ?? "").replace(/^\//, "");
    relMap.set(rM[1]!, target.startsWith("xl/") ? target : `xl/${target}`);
  }

  const sheetSpecs: Array<{ name: string; path: string }> = [];
  const shRe = /<sheet\s+[^>]*name="([^"]+)"[^>]*r:id="([^"]+)"/g;
  let shM: RegExpExecArray | null;
  while ((shM = shRe.exec(workbookXml)) !== null) {
    const targetPath = relMap.get(shM[2]!);
    if (targetPath && entries.has(targetPath)) {
      sheetSpecs.push({ name: decodeXmlEntities(shM[1]!), path: targetPath });
    }
  }

  if (sheetSpecs.length === 0) {
    const fallbackKeys = [...entries.keys()]
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort();
    for (const k of fallbackKeys) {
      sheetSpecs.push({ name: path.basename(k, ".xml"), path: k });
    }
  }

  const sheets: ParsedSheetTabView[] = [];
  const allText: string[] = [];

  for (const spec of sheetSpecs) {
    const xml = entries.get(spec.path)?.toString("utf8") ?? "";
    const grid = new Map<number, Map<number, string>>();
    const formulas: Record<string, string> = {};
    let maxRow = -1;
    let maxCol = 0;

    const rowRe = /<row\s+[^>]*?r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g;
    let rowM: RegExpExecArray | null;
    while ((rowM = rowRe.exec(xml)) !== null) {
      const rowIdx = Math.max(0, Number(rowM[1]) - 1);
      if (rowIdx > 2000) break;
      maxRow = Math.max(maxRow, rowIdx);
      const rowMap = grid.get(rowIdx) ?? new Map<number, string>();
      grid.set(rowIdx, rowMap);

      const cellRe = /<c\s+([^>]*)>([\s\S]*?)<\/c>/g;
      let cellM: RegExpExecArray | null;
      while ((cellM = cellRe.exec(rowM[2] ?? "")) !== null) {
        const attrs = cellM[1] ?? "";
        const body = cellM[2] ?? "";
        const refMatch = /r="([A-Z]+)(\d+)"/i.exec(attrs);
        const typeMatch = /t="([^"]+)"/i.exec(attrs);
        const colIdx = refMatch ? lettersToColIndex(refMatch[1]!.toUpperCase()) : rowMap.size;
        maxCol = Math.max(maxCol, colIdx);
        const refKey = refMatch ? `${refMatch[1]!.toUpperCase()}${refMatch[2]}` : `${colIndexToLetters(colIdx)}${rowIdx + 1}`;

        const fMatch = /<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/.exec(body);
        if (fMatch?.[1]) {
          formulas[refKey] = `=${decodeXmlEntities(fMatch[1])}`;
        }

        let cellVal = "";
        const cellType = typeMatch?.[1] ?? "";
        if (cellType === "inlineStr") {
          const tParts: string[] = [];
          const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
          let tM: RegExpExecArray | null;
          while ((tM = tRe.exec(body)) !== null) {
            tParts.push(decodeXmlEntities(tM[1] ?? ""));
          }
          cellVal = tParts.join("");
        } else {
          const vMatch = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(body);
          const rawV = vMatch?.[1] ? decodeXmlEntities(vMatch[1]) : "";
          if (cellType === "s") {
            const strIdx = Number(rawV);
            cellVal = Number.isInteger(strIdx) && sharedStrings[strIdx] !== undefined ? sharedStrings[strIdx]! : rawV;
          } else if (cellType === "b") {
            cellVal = rawV === "1" ? "TRUE" : "FALSE";
          } else if (rawV) {
            cellVal = rawV;
          } else if (formulas[refKey]) {
            cellVal = formulas[refKey]!;
          }
        }
        rowMap.set(colIdx, cellVal);
      }
    }

    const rows: string[][] = [];
    for (let r = 0; r <= maxRow; r += 1) {
      const rowMap = grid.get(r);
      const rowArr: string[] = [];
      for (let c = 0; c <= maxCol; c += 1) {
        rowArr.push(rowMap?.get(c) ?? "");
      }
      rows.push(rowArr);
    }

    sheets.push({
      name: spec.name,
      rows,
      ...(Object.keys(formulas).length > 0 ? { formulas } : {}),
    });
    allText.push(`# Sheet: ${spec.name}`);
    for (const r of rows.slice(0, 60)) {
      allText.push(r.join(" | "));
    }
  }

  return { sheets, textContent: allText.join("\n") };
}

export function parseCsvText(raw: string, delimiter: "," | "\t"): string[][] {
  const lines = raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .filter((l) => l.length > 0);
  const parseLine = (line: string): string[] => {
    if (delimiter === "\t") return line.split("\t").map((c) => c.trim());
    const cells: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === delimiter && !inQuotes) {
        cells.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    cells.push(cur.trim());
    return cells;
  };

  return lines.slice(0, 2001).map(parseLine);
}

// ─── Safe File Output Resolution ──────────────────────────────────────────────

const ALLOWED_OUTPUT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".txt",
  ".csv",
  ".tsv",
  ".json",
  ".html",
  ".xml",
  ".docx",
  ".pptx",
  ".xlsx",
]);

const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i;

export function resolveSafeOutputFilePath(opts: {
  fileName: string;
  defaultExt: string;
  baseDir?: string;
}): string {
  const rawName = (opts.fileName || `document_${crypto.randomUUID().slice(0, 6)}`).trim();
  if (/[\u0000-\u001f\u007f\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/.test(rawName)) {
    throw new Error("File path contains invalid control or bidi characters.");
  }
  if (path.isAbsolute(rawName) || rawName.startsWith("\\\\") || /^[a-zA-Z]:/.test(rawName)) {
    throw new Error("Absolute output paths are not permitted; specify a filename relative to the Vizzard output directory.");
  }
  if (rawName.includes(":")) {
    throw new Error("Output filename must not contain alternate data stream or drive separators.");
  }

  const rootDir = opts.baseDir
    ? path.resolve(opts.baseDir)
    : path.join(os.homedir(), "Downloads", "Vizzard");
  fs.mkdirSync(rootDir, { recursive: true });
  const rootStat = fs.lstatSync(rootDir);
  if (rootStat.isSymbolicLink()) {
    throw new Error("Vizzard output directory must not be a symbolic link.");
  }
  const canonicalRoot = fs.realpathSync(rootDir);

  const normalizedRel = rawName.replace(/^[/\\]+/, "");
  const segments = normalizedRel.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) {
    throw new Error("Output filename cannot be empty.");
  }
  for (const seg of segments) {
    if (seg === "." || seg === ".." || /[. ]$/.test(seg) || WINDOWS_RESERVED_NAME_RE.test(seg)) {
      throw new Error(`Unsafe output path segment: "${seg}".`);
    }
  }

  let targetPath = path.resolve(canonicalRoot, ...segments);
  const rel = path.relative(canonicalRoot, targetPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Relative output path cannot escape the Vizzard output directory.");
  }

  const ext = path.extname(targetPath).toLowerCase();
  if (!ext) {
    const safeDefaultExt = opts.defaultExt.toLowerCase();
    if (!ALLOWED_OUTPUT_EXTENSIONS.has(safeDefaultExt)) {
      throw new Error(`Disallowed output extension: ${safeDefaultExt}`);
    }
    targetPath = `${targetPath}${opts.defaultExt}`;
  } else if (!ALLOWED_OUTPUT_EXTENSIONS.has(ext)) {
    throw new Error(`Disallowed output extension: ${ext}`);
  }

  const parentDir = path.dirname(targetPath);
  fs.mkdirSync(parentDir, { recursive: true });
  const canonicalParent = fs.realpathSync(parentDir);
  const parentRel = path.relative(canonicalRoot, canonicalParent);
  if (parentRel.startsWith("..") || path.isAbsolute(parentRel)) {
    throw new Error("Output parent directory resolves outside the Vizzard output directory.");
  }
  if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isSymbolicLink()) {
    throw new Error("Refusing to overwrite symbolic link output path.");
  }
  return targetPath;
}
