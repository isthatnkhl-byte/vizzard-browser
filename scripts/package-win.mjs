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
  for (const appDir of appPaths) {
    const exePath = path.join(appDir, "Vizzard.exe");
    if (!fs.existsSync(exePath)) continue;
    try {
      const fusesMod = await import("@electron/fuses");
      await fusesMod.flipFuses(exePath, {
        version: fusesMod.FuseVersion.V1,
        [fusesMod.FuseV1Options.RunAsNode]: false,
        [fusesMod.FuseV1Options.EnableCookieEncryption]: true,
        [fusesMod.FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
        [fusesMod.FuseV1Options.EnableNodeCliInspectArguments]: false,
        [fusesMod.FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
        [fusesMod.FuseV1Options.OnlyLoadAppFromAsar]: true,
        // Keep true while uiView loads dist/index.html over file:// inside app.asar (false causes ERR_FILE_NOT_FOUND).
        [fusesMod.FuseV1Options.GrantFileProtocolExtraPrivileges]: true,
      });
      console.log("Applied Electron fuses to:", exePath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/Cannot find package '@electron\/fuses'|ERR_MODULE_NOT_FOUND/i.test(msg)) {
        console.warn("Skipping Electron fuses: @electron/fuses is not installed in devDependencies.");
      } else {
        throw err;
      }
    }
  }
}

main().catch((err) => {
  console.error("Failed to package Vizzard:", err);
  process.exit(1);
});
