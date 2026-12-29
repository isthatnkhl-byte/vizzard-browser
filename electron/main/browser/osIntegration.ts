import path from "node:path";
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { buildStudioUrl, isStudioSupportedDocument } from "./documentStudio";
import { buildReaderUrl, isReaderSupportedDocument } from "../documents/filePreview";

export const WINDOWS_BROWSER_ASSOC_EXTENSIONS = [
  ".html",
  ".htm",
  ".pdf",
  ".svg",
  ".webp",
  ".md",
  ".markdown",
  ".mdx",
  ".pptx",
  ".docx",
  ".xlsx",
  ".csv",
  ".txt",
  ".json",
  ".png",
  ".jpg",
  ".jpeg",
] as const;

const SUPPORTED_LOCAL_EXTS = new Set<string>([
  ...WINDOWS_BROWSER_ASSOC_EXTENSIONS,
  ".tsv",
]);

/**
 * Registers per-user HKCU Capabilities, ProgID, SupportedTypes, and OpenWithProgids
 * on Windows so Vizzard appears in Windows Default Apps, link pickers (`https`/`http`),
 * and Open With menus for `.pdf`, `.md`, `.html`, and office files.
 */
export async function registerWindowsBrowserCapabilities(exePath: string): Promise<boolean> {
  if (process.platform !== "win32" || !exePath) return false;
  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  const psExe = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const extArrayLiteral = WINDOWS_BROWSER_ASSOC_EXTENSIONS.map((e) => `'${e}'`).join(",");
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$exe = $env:VIZZARD_ASSOC_EXE
if (-not $exe) { exit 1 }
$progId = 'VizzardHTML'
$openCmd = '"' + $exe + '" "%1"'
$iconVal = '"' + $exe + '",0'

$progBase = 'HKCU:\\Software\\Classes\\' + $progId
New-Item -Path ($progBase + '\\DefaultIcon') -Force | Out-Null
New-Item -Path ($progBase + '\\shell\\open\\command') -Force | Out-Null
New-Item -Path ($progBase + '\\Application') -Force | Out-Null
Set-ItemProperty -Path $progBase -Name '(Default)' -Value 'Vizzard Document'
Set-ItemProperty -Path ($progBase + '\\DefaultIcon') -Name '(Default)' -Value $iconVal
Set-ItemProperty -Path ($progBase + '\\shell\\open\\command') -Name '(Default)' -Value $openCmd
Set-ItemProperty -Path ($progBase + '\\Application') -Name 'ApplicationName' -Value 'Vizzard'
Set-ItemProperty -Path ($progBase + '\\Application') -Name 'ApplicationIcon' -Value $iconVal
Set-ItemProperty -Path ($progBase + '\\Application') -Name 'ApplicationDescription' -Value 'Fast workspace-isolated browser powered by Electron & WebContentsView.'

$appExeBase = 'HKCU:\\Software\\Classes\\Applications\\Vizzard.exe'
New-Item -Path ($appExeBase + '\\DefaultIcon') -Force | Out-Null
New-Item -Path ($appExeBase + '\\shell\\open\\command') -Force | Out-Null
New-Item -Path ($appExeBase + '\\SupportedTypes') -Force | Out-Null
Set-ItemProperty -Path $appExeBase -Name 'FriendlyAppName' -Value 'Vizzard'
Set-ItemProperty -Path ($appExeBase + '\\DefaultIcon') -Name '(Default)' -Value $iconVal
Set-ItemProperty -Path ($appExeBase + '\\shell\\open\\command') -Name '(Default)' -Value $openCmd

$capBase = 'HKCU:\\Software\\Clients\\StartMenuInternet\\Vizzard\\Capabilities'
New-Item -Path ($capBase + '\\URLAssociations') -Force | Out-Null
New-Item -Path ($capBase + '\\FileAssociations') -Force | Out-Null
Set-ItemProperty -Path $capBase -Name 'ApplicationName' -Value 'Vizzard'
Set-ItemProperty -Path $capBase -Name 'ApplicationDescription' -Value 'Fast workspace-isolated browser powered by Electron & WebContentsView.'
Set-ItemProperty -Path $capBase -Name 'ApplicationIcon' -Value $iconVal
Set-ItemProperty -Path ($capBase + '\\URLAssociations') -Name 'http' -Value $progId
Set-ItemProperty -Path ($capBase + '\\URLAssociations') -Name 'https' -Value $progId

$exts = @(${extArrayLiteral})
foreach ($ext in $exts) {
  Set-ItemProperty -Path ($capBase + '\\FileAssociations') -Name $ext -Value $progId
  Set-ItemProperty -Path ($appExeBase + '\\SupportedTypes') -Name $ext -Value ''
  $owp = 'HKCU:\\Software\\Classes\\' + $ext + '\\OpenWithProgids'
  New-Item -Path $owp -Force | Out-Null
  Set-ItemProperty -Path $owp -Name $progId -Value ''
}

foreach ($proto in @('http', 'https')) {
  $pOwp = 'HKCU:\\Software\\Classes\\' + $proto + '\\OpenWithProgids'
  New-Item -Path $pOwp -Force | Out-Null
  Set-ItemProperty -Path $pOwp -Name $progId -Value ''
}

New-Item -Path 'HKCU:\\Software\\RegisteredApplications' -Force | Out-Null
Set-ItemProperty -Path 'HKCU:\\Software\\RegisteredApplications' -Name 'Vizzard' -Value 'Software\\Clients\\StartMenuInternet\\Vizzard\\Capabilities'
`;
  return new Promise((resolve) => {
    execFile(
      psExe,
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
      {
        timeout: 10_000,
        windowsHide: true,
        env: { ...process.env, VIZZARD_ASSOC_EXE: exePath },
      },
      (err) => resolve(!err),
    );
  });
}

/**
 * Extracts a launch URL or supported local file target from OS CLI arguments
 * (cold start or Windows `second-instance` handoff).
 */
export function extractDeepLinkTargetFromArgv(argv: string[]): string | null {
  if (!Array.isArray(argv)) return null;

  for (let i = 1; i < argv.length; i += 1) {
    const raw = (argv[i] || "").trim().replace(/^"(.*)"$/, "$1");
    if (!raw || raw.startsWith("-") || raw.startsWith("--")) continue;
    // Skip electron main script entrypoint passed in dev mode (do not drop user PDFs like electron-guide.pdf)
    if (
      /^electron(?:\.exe)?$/i.test(path.basename(raw)) ||
      /[\\/]dist-electron[\\/]/i.test(raw) ||
      raw === "."
    ) {
      continue;
    }
    if (/^(https?:\/\/|file:\/\/)/i.test(raw)) {
      return raw;
    }
    const ext = path.extname(raw).toLowerCase();
    if (SUPPORTED_LOCAL_EXTS.has(ext)) {
      try {
        const resolved = path.resolve(raw);
        if (isStudioSupportedDocument(resolved)) {
          return buildStudioUrl(resolved);
        }
        if (isReaderSupportedDocument(resolved)) {
          return buildReaderUrl(resolved);
        }
        return pathToFileURL(resolved).href;
      } catch {
        // Ignore unresolvable path
      }
    }
  }
  return null;
}

export function normalizeNeverSleepHost(rawOrUrl: string): string | null {
  const trimmed = (rawOrUrl || "").trim().toLowerCase();
  if (!trimmed) return null;
  try {
    const parsed = /^https?:\/\//i.test(trimmed)
      ? new URL(trimmed)
      : new URL(`https://${trimmed}`);
    return parsed.hostname || null;
  } catch {
    return null;
  }
}

export function buildIncognitoSpawnSpec(opts: {
  isPackaged: boolean;
  execPath: string;
  appPath: string;
}): { command: string; args: string[] } {
  if (opts.isPackaged) {
    return {
      command: opts.execPath,
      args: ["--incognito"],
    };
  }
  return {
    command: opts.execPath,
    args: [opts.appPath, "--incognito"],
  };
}
