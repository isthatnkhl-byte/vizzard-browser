import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const BLOCK_SIZE = 4 * 1024 * 1024;
const COPY_CHUNK = 4 * 1024 * 1024;

function assertVizzardStopped() {
  if (process.platform === "win32") {
    const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq Vizzard.exe", "/NH"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (/Vizzard\.exe/i.test(out)) {
      throw new Error("Vizzard.exe is currently running; close Vizzard before syncing app.asar.");
    }
  }
}

function readAsarHeader(fd) {
  const pre = Buffer.alloc(16);
  fs.readSync(fd, pre, 0, 16, 0);
  const p0 = pre.readUInt32LE(0);
  const headerSize = pre.readUInt32LE(4);
  const headerObjectSize = pre.readUInt32LE(8);
  const jsonLen = pre.readUInt32LE(12);
  if (p0 !== 4 || headerObjectSize !== headerSize - 4 || jsonLen > headerObjectSize - 4) {
    throw new Error(`Invalid app.asar header pickle (p0=${p0}, headerSize=${headerSize}, jsonLen=${jsonLen})`);
  }
  const jsonBuf = Buffer.alloc(jsonLen);
  fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
  return {
    header: JSON.parse(jsonBuf.toString("utf8")),
    payloadStart: 8 + headerSize,
  };
}

function buildHeaderPickle(headerObj) {
  const jsonBuf = Buffer.from(JSON.stringify(headerObj), "utf8");
  const alignedLen = Math.ceil(jsonBuf.length / 4) * 4;
  const headerObjectSize = 4 + alignedLen;
  const headerSize = 4 + headerObjectSize;
  const buf = Buffer.alloc(8 + headerSize);
  buf.writeUInt32LE(4, 0);
  buf.writeUInt32LE(headerSize, 4);
  buf.writeUInt32LE(headerObjectSize, 8);
  buf.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(buf, 16);
  const headerHash = crypto.createHash("sha256").update(jsonBuf).digest("hex");
  return { buf, headerHash };
}

function patchEmbeddedAsarIntegrity(asarPath, newHeaderHash) {
  const exePath = path.resolve(path.dirname(asarPath), "..", "Vizzard.exe");
  if (!fs.existsSync(exePath)) return false;
  const exeBuf = fs.readFileSync(exePath);
  const prefix = Buffer.from('{"file":"resources\\\\app.asar","alg":"SHA256","value":"', "utf8");
  const idx = exeBuf.indexOf(prefix);
  if (idx < 0) return false;
  const hashStart = idx + prefix.length;
  const hashEnd = hashStart + 64;
  if (hashEnd > exeBuf.length) return false;
  const currentHex = exeBuf.subarray(hashStart, hashEnd).toString("utf8");
  if (!/^[0-9a-f]{64}$/i.test(currentHex)) return false;
  if (currentHex.toLowerCase() === newHeaderHash.toLowerCase()) return true;
  Buffer.from(newHeaderHash, "utf8").copy(exeBuf, hashStart);
  const exeTmp = `${exePath}.sync-tmp`;
  fs.writeFileSync(exeTmp, exeBuf);
  fs.renameSync(exeTmp, exePath);
  return true;
}

function computeIntegrity(data) {
  const hash = crypto.createHash("sha256").update(data).digest("hex");
  const blocks = [];
  if (data.length === 0) {
    blocks.push(hash);
  } else {
    for (let pos = 0; pos < data.length; pos += BLOCK_SIZE) {
      const slice = data.subarray(pos, Math.min(pos + BLOCK_SIZE, data.length));
      blocks.push(crypto.createHash("sha256").update(slice).digest("hex"));
    }
  }
  return {
    algorithm: "SHA256",
    hash,
    blockSize: BLOCK_SIZE,
    blocks,
  };
}

function buildReplacementDir(dirPath, copies) {
  const node = { files: {} };
  const entries = fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      node.files[entry.name] = buildReplacementDir(full, copies);
    } else if (entry.isFile()) {
      const buf = fs.readFileSync(full);
      const entryObj = {
        size: buf.length,
        offset: "0",
        integrity: computeIntegrity(buf),
      };
      node.files[entry.name] = entryObj;
      copies.push({ kind: "buffer", entry: entryObj, buf });
    }
  }
  return node;
}

function collectPreservedTree(srcNode, copies, oldPayloadStart, skipNames = new Set()) {
  const out = { files: {} };
  for (const [name, value] of Object.entries(srcNode.files ?? {})) {
    if (skipNames.has(name)) continue;
    if (value && typeof value === "object" && value.files) {
      out.files[name] = collectPreservedTree(value, copies, oldPayloadStart);
    } else if (value && typeof value === "object") {
      const cloned = structuredClone(value);
      out.files[name] = cloned;
      if (!cloned.unpacked && !cloned.link && typeof cloned.offset === "string" && typeof cloned.size === "number") {
        copies.push({
          kind: "range",
          entry: cloned,
          srcOffset: oldPayloadStart + Number(cloned.offset),
          size: cloned.size,
        });
      }
    }
  }
  return out;
}

function main() {
  const repoDir = process.cwd();
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) {
    throw new Error("LOCALAPPDATA is not set.");
  }
  const asarPath = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.join(localAppData, "Programs", "Vizzard", "resources", "app.asar");
  if (!fs.existsSync(asarPath)) {
    throw new Error(`Installed app.asar not found at ${asarPath}`);
  }
  if (!fs.existsSync(path.join(repoDir, "dist", "index.html"))) {
    throw new Error("dist/index.html is missing; run npm run build first.");
  }
  if (!fs.existsSync(path.join(repoDir, "dist-electron"))) {
    throw new Error("dist-electron is missing; run npm run build first.");
  }

  assertVizzardStopped();

  const t0 = Date.now();
  const tmpPath = `${asarPath}.sync-tmp`;
  fs.rmSync(tmpPath, { force: true });

  const oldFd = fs.openSync(asarPath, "r");
  let newFd = -1;
  try {
    const { header: oldHeader, payloadStart: oldPayloadStart } = readAsarHeader(oldFd);
    const copies = [];
    const newHeader = collectPreservedTree(
      oldHeader,
      copies,
      oldPayloadStart,
      new Set(["dist", "dist-electron", "package.json"]),
    );

    // Strip stale dev caches if present in an older archive.
    const nmFiles = newHeader.files.node_modules?.files;
    if (nmFiles) {
      delete nmFiles[".vite"];
      delete nmFiles[".vitest-cache"];
    }
    // Re-filter copies so removed .vite/.vitest-cache ranges are not written.
    const liveEntries = new Set();
    const markLive = (node) => {
      for (const v of Object.values(node.files ?? {})) {
        if (v.files) markLive(v);
        else liveEntries.add(v);
      }
    };
    markLive(newHeader);
    const activeCopies = copies.filter((c) => liveEntries.has(c.entry));

    newHeader.files.dist = buildReplacementDir(path.join(repoDir, "dist"), activeCopies);
    newHeader.files["dist-electron"] = buildReplacementDir(path.join(repoDir, "dist-electron"), activeCopies);
    const compatSrc = path.join(repoDir, "assets", "compat-rules.txt");
    if (fs.existsSync(compatSrc) && newHeader.files.assets?.files) {
      const oldCompat = newHeader.files.assets.files["compat-rules.txt"];
      if (oldCompat) {
        const oldIdx = activeCopies.findIndex((c) => c.entry === oldCompat);
        if (oldIdx >= 0) activeCopies.splice(oldIdx, 1);
      }
      const compatBuf = fs.readFileSync(compatSrc);
      const compatEntry = {
        size: compatBuf.length,
        offset: "0",
        integrity: computeIntegrity(compatBuf),
      };
      newHeader.files.assets.files["compat-rules.txt"] = compatEntry;
      activeCopies.push({ kind: "buffer", entry: compatEntry, buf: compatBuf });
    }

    const pkgBuf = Buffer.from(fs.readFileSync(path.join(repoDir, "package.json"), "utf8").replace(/^\uFEFF/, ""), "utf8");
    const pkgEntry = {
      size: pkgBuf.length,
      offset: "0",
      integrity: computeIntegrity(pkgBuf),
    };
    newHeader.files["package.json"] = pkgEntry;
    activeCopies.push({ kind: "buffer", entry: pkgEntry, buf: pkgBuf });

    // Assign sequential offsets before serializing header pickle.
    let nextOffset = 0;
    for (const item of activeCopies) {
      item.entry.offset = String(nextOffset);
      nextOffset += item.kind === "buffer" ? item.buf.length : item.size;
    }

    const { buf: headerPickle, headerHash } = buildHeaderPickle(newHeader);
    newFd = fs.openSync(tmpPath, "w");
    fs.writeSync(newFd, headerPickle, 0, headerPickle.length, 0);

    // Stream contiguous old-archive ranges together so the 8,000+ untouched node_modules files copy in a few large reads.
    let writePos = headerPickle.length;
    const copyBuf = Buffer.allocUnsafe(COPY_CHUNK);
    let i = 0;
    while (i < activeCopies.length) {
      const item = activeCopies[i];
      if (item.kind === "buffer") {
        if (item.buf.length > 0) {
          let written = 0;
          while (written < item.buf.length) {
            written += fs.writeSync(newFd, item.buf, written, item.buf.length - written, writePos + written);
          }
          writePos += item.buf.length;
        }
        i += 1;
        continue;
      }
      const runStart = item.srcOffset;
      let runEnd = item.srcOffset + item.size;
      i += 1;
      while (i < activeCopies.length) {
        const next = activeCopies[i];
        if (next.kind === "range" && next.srcOffset === runEnd) {
          runEnd += next.size;
          i += 1;
        } else {
          break;
        }
      }
      let remaining = runEnd - runStart;
      let readPos = runStart;
      while (remaining > 0) {
        const chunkLen = remaining > COPY_CHUNK ? COPY_CHUNK : remaining;
        const bytesRead = fs.readSync(oldFd, copyBuf, 0, chunkLen, readPos);
        if (bytesRead <= 0) {
          throw new Error(`Short read from existing app.asar at ${readPos} (wanted ${chunkLen}, got ${bytesRead})`);
        }
        let written = 0;
        while (written < bytesRead) {
          written += fs.writeSync(newFd, copyBuf, written, bytesRead - written, writePos + written);
        }
        readPos += bytesRead;
        writePos += bytesRead;
        remaining -= bytesRead;
      }
    }

    const expectedBytes = headerPickle.length + nextOffset;
    if (writePos !== expectedBytes) {
      throw new Error(`app.asar size mismatch (wrote ${writePos}, expected ${expectedBytes})`);
    }
    fs.closeSync(newFd);
    newFd = -1;
    fs.closeSync(oldFd);

    // Quick header self-verify before swapping into place.
    const verifyFd = fs.openSync(tmpPath, "r");
    try {
      const verified = readAsarHeader(verifyFd);
      if (!verified.header.files?.dist?.files?.["index.html"]) {
        throw new Error("Self-verify failed: dist/index.html missing in new app.asar.");
      }
      if (!verified.header.files?.["package.json"]) {
        throw new Error("Self-verify failed: package.json missing in new app.asar.");
      }
    } finally {
      fs.closeSync(verifyFd);
    }

    assertVizzardStopped();
    fs.renameSync(tmpPath, asarPath);
    const patchedIntegrity = patchEmbeddedAsarIntegrity(asarPath, headerHash);

    const pkgJson = JSON.parse(pkgBuf.toString("utf8"));
    const finalSize = fs.statSync(asarPath).size;
    console.log(
      `Synced v${pkgJson.version} (dist + dist-electron + package.json) into ${asarPath} in ${Date.now() - t0}ms (${(finalSize / (1024 * 1024)).toFixed(1)} MiB)${patchedIntegrity ? " [updated Vizzard.exe ASAR integrity hash]" : ""}`,
    );
  } catch (err) {
    try {
      if (newFd >= 0) fs.closeSync(newFd);
    } catch {}
    try {
      fs.closeSync(oldFd);
    } catch {}
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

main();
