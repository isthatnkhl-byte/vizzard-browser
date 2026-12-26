import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const repoRoot = path.resolve(import.meta.dirname, "..");
const outDir = path.join(repoRoot, "dist-extension");
const extDir = path.join(repoRoot, "extension");

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const name = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])), 0);
  return Buffer.concat([len, name, data, crc]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function drawBadgePng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const radius = size * 0.22;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const dx = Math.max(0, Math.abs(x - (size - 1) / 2) - ((size - 1) / 2 - radius));
      const dy = Math.max(0, Math.abs(y - (size - 1) / 2) - ((size - 1) / 2 - radius));
      const inside = dx * dx + dy * dy <= radius * radius;
      if (!inside) continue;
      const t = (x + y) / (2 * size);
      rgba[idx] = Math.round(14 + t * 8);
      rgba[idx + 1] = Math.round(150 + t * 35);
      rgba[idx + 2] = Math.round(135 + t * 90);
      rgba[idx + 3] = 255;

      // Crisp white "V" glyph
      const nx = x / size;
      const ny = y / size;
      const leftLeg = ny >= 0.24 && ny <= 0.78 && Math.abs((nx - 0.25) - (ny - 0.24) * 0.46) < 0.09;
      const rightLeg = ny >= 0.24 && ny <= 0.78 && Math.abs((0.75 - nx) - (ny - 0.24) * 0.46) < 0.09;
      if (leftLeg || rightLeg) {
        rgba[idx] = 248;
        rgba[idx + 1] = 250;
        rgba[idx + 2] = 252;
      }
    }
  }
  return encodePng(size, size, rgba);
}

fs.mkdirSync(path.join(outDir, "icons"), { recursive: true });
fs.copyFileSync(path.join(extDir, "manifest.json"), path.join(outDir, "manifest.json"));
for (const size of [16, 48, 128]) {
  fs.writeFileSync(path.join(outDir, "icons", `icon-${size}.png`), drawBadgePng(size));
}

console.log("[build-extension] Prepared MV3 bundle at:", outDir);
