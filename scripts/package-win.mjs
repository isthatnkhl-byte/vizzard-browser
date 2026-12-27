import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { packager } from "@electron/packager";

const rootDir = process.cwd();
const outDir = path.join(rootDir, "release");
const iconPath = path.join(rootDir, "assets", "vizzard.ico");

function findCachedZipDir(version, platform, arch) {
  const filename = `electron-v${version}-${platform}-${arch}.zip`;
  const roots = [
    process.env.electron_config_cache,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "electron", "Cache") : null,
    path.join(os.homedir(), ".cache", "electron"),
  ].filter(Boolean);

  for (const base of roots) {
    if (!fs.existsSync(base)) continue;
    if (fs.existsSync(path.join(base, filename))) return base;
    try {
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const sub = path.join(base, entry.name);
        if (fs.existsSync(path.join(sub, filename))) return sub;
      }
    } catch {
      // Ignore unreadable cache dirs
    }
  }
  return undefined;
}

async function main() {
  const electronPkgPath = path.join(rootDir, "node_modules", "electron", "package.json");
  const electronVersion = fs.existsSync(electronPkgPath)
    ? JSON.parse(fs.readFileSync(electronPkgPath, "utf8")).version
    : undefined;
  const cachedZipDir = electronVersion
    ? findCachedZipDir(electronVersion, "win32", "x64")
    : undefined;
  const appPaths = await packager({
    dir: rootDir,
    name: "Vizzard",
    platform: "win32",
    arch: "x64",
    out: outDir,
    electronVersion,
    electronZipDir: cachedZipDir,
    overwrite: true,
    asar: true,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    prune: true,
    ignore: [
      /^\/src($|\/)/,
      /^\/electron($|\/)/,
      /^\/tests($|\/)/,
      /^\/scripts($|\/)/,
      /^\/release($|\/)/,
      /^\/\.git($|\/)/,
      /^\/vite\.config\.m?ts$/,
      /^\/vitest\.config\.m?ts$/,
      /^\/tsconfig.*\.json$/,
      /^\/node_modules\/\.vite($|\/)/,
      /^\/node_modules\/\.vitest-cache($|\/)/,
    ],
  });
  console.log("Packaged output:", appPaths);
}

main().catch((err) => {
  console.error("Failed to package Vizzard:", err);
  process.exit(1);
});
