import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const rootDir = process.cwd();
const releaseDir = path.join(rootDir, "release");
const appDir = path.join(releaseDir, "Vizzard-win32-x64");
const zipPath = path.join(releaseDir, "Vizzard-win32-x64.zip");
const setupCs = path.join(rootDir, "installer", "VizzardSetup.cs");
const setupOut = path.join(releaseDir, "VizzardSetup.exe");
const iconPath = path.join(rootDir, "assets", "vizzard.ico");

if (!fs.existsSync(appDir) || !fs.existsSync(path.join(appDir, "Vizzard.exe"))) {
  console.error("Missing release/Vizzard-win32-x64/Vizzard.exe. Run `npm run package:exe` first.");
  process.exit(1);
}

console.log("Creating distributable archive:", zipPath);
if (fs.existsSync(zipPath)) {
  fs.unlinkSync(zipPath);
}

execFileSync(
  "powershell.exe",
  [
    "-NoProfile",
    "-Command",
    `Compress-Archive -Path '${appDir.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -CompressionLevel Optimal -Force`,
  ],
  { stdio: "inherit" },
);

const cscCandidates = [
  "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
  "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe",
];
const cscPath = cscCandidates.find((p) => fs.existsSync(p));
if (!cscPath) {
  console.error("Could not find .NET Framework csc.exe compiler on Windows.");
  process.exit(1);
}

console.log("Compiling standalone GUI installer:", setupOut);
execFileSync(
  cscPath,
  [
    "/nologo",
    "/target:winexe",
    "/optimize+",
    ...(fs.existsSync(iconPath) ? [`/win32icon:${iconPath}`] : []),
    "/r:System.dll",
    "/r:System.Drawing.dll",
    "/r:System.Windows.Forms.dll",
    "/r:System.IO.Compression.dll",
    "/r:System.IO.Compression.FileSystem.dll",
    "/r:System.Web.Extensions.dll",
    `/out:${setupOut}`,
    setupCs,
  ],
  { stdio: "inherit" },
);

const setupKb = (fs.statSync(setupOut).size / 1024).toFixed(1);
const zipMb = (fs.statSync(zipPath).size / (1024 * 1024)).toFixed(1);
console.log(`Installer ready: ${setupOut} (${setupKb} KB)`);
console.log(`Release archive ready: ${zipPath} (${zipMb} MB)`);
