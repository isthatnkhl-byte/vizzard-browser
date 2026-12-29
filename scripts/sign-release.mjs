#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function printUsage() {
  console.error(
    [
      "Usage:",
      "  node scripts/sign-release.mjs --keygen --out-dir <external-dir>",
      "  node scripts/sign-release.mjs --sign <artifact-path> --key <private-key-pem-path>",
      "",
      "Outputs for --sign:",
      "  <artifact-path>.sha256  (SHA-256 hex + filename matching AppUpdater parser)",
      "  <artifact-path>.sig     (raw detached Ed25519 signature bytes)",
    ].join("\n"),
  );
}

function parseArg(args, flag) {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function isInsideDir(candidate, dir) {
  const rel = path.relative(path.resolve(dir), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function runKeygen(outDirRaw) {
  if (!outDirRaw) {
    throw new Error("--out-dir is required for --keygen.");
  }
  const outDir = path.resolve(outDirRaw);
  if (isInsideDir(outDir, REPO_ROOT)) {
    throw new Error("Refusing to write release signing private key inside the repository directory.");
  }
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const privPath = path.join(outDir, "vizzard-release-private.pem");
  const pubPath = path.join(outDir, "vizzard-release-public.pem");
  if (fs.existsSync(privPath) || fs.existsSync(pubPath)) {
    throw new Error(`Key files already exist in ${outDir}; refusing to overwrite.`);
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const privPem = privateKey.export({ format: "pem", type: "pkcs8" });
  const pubPem = publicKey.export({ format: "pem", type: "spki" });
  fs.writeFileSync(privPath, privPem, { encoding: "utf8", mode: 0o600 });
  fs.writeFileSync(pubPath, pubPem, { encoding: "utf8", mode: 0o644 });
  console.log(`Private key written (keep offline and secret): ${privPath}`);
  console.log(`Public key written (pin in VIZZARD_UPDATE_PUBLIC_KEY_PEM): ${pubPath}`);
  console.log(pubPem.trim());
}

function runSign(artifactRaw, keyRaw) {
  if (!artifactRaw || !keyRaw) {
    throw new Error("--sign <artifact-path> and --key <private-key-pem-path> are required.");
  }
  const artifactPath = path.resolve(artifactRaw);
  const keyPath = path.resolve(keyRaw);
  const artifactStat = fs.lstatSync(artifactPath);
  if (!artifactStat.isFile() || artifactStat.isSymbolicLink()) {
    throw new Error("Artifact must be a regular non-symlink file.");
  }
  const keyStat = fs.lstatSync(keyPath);
  if (!keyStat.isFile() || keyStat.isSymbolicLink()) {
    throw new Error("Private key must be a regular non-symlink file.");
  }
  const fileData = fs.readFileSync(artifactPath);
  const privPem = fs.readFileSync(keyPath, "utf8");
  const privateKey = crypto.createPrivateKey(privPem);
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Signing key must be an Ed25519 private key.");
  }
  const digest = crypto.createHash("sha256").update(fileData).digest("hex");
  const sigBytes = crypto.sign(null, fileData, privateKey);
  const fileName = path.basename(artifactPath);
  const shaPath = `${artifactPath}.sha256`;
  const sigPath = `${artifactPath}.sig`;
  fs.writeFileSync(shaPath, `${digest}  ${fileName}\n`, { encoding: "utf8", mode: 0o644 });
  fs.writeFileSync(sigPath, sigBytes, { mode: 0o644 });
  console.log(`Wrote checksum: ${shaPath}`);
  console.log(`Wrote Ed25519 signature: ${sigPath}`);
}

const args = process.argv.slice(2);
try {
  if (args.includes("--keygen")) {
    runKeygen(parseArg(args, "--out-dir"));
  } else if (args.includes("--sign")) {
    runSign(parseArg(args, "--sign"), parseArg(args, "--key"));
  } else {
    printUsage();
    process.exitCode = 1;
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
