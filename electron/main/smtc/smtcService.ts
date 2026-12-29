import path from "node:path";
import fs from "node:fs";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { app } from "electron";
import type { SmtcState } from "../../../shared/types";

const ALLOWED_MEDIA_KEYS = new Set([0xb0, 0xb1, 0xb2, 0xb3]);

function getSystemPowerShellPath(): string {
  if (process.platform !== "win32") return "powershell.exe";
  return path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

function getMinimalPowerShellEnv(): Record<string, string | undefined> {
  return {
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    PATH: process.env.PATH,
    PATHEXT: process.env.PATHEXT,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    USERPROFILE: process.env.USERPROFILE,
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
  };
}

export interface SmtcServiceOptions {
  onStateChanged: (state: SmtcState) => void;
}

const IDLE_STATE: SmtcState = {
  status: "NoSession",
  title: "",
  artist: "",
  album: "",
  appId: "",
  positionMs: 0,
  durationMs: 0,
};

/** Finds smtc-poll.ps1 (even inside app.asar) and materializes it to userData for powershell.exe -File. */
function resolvePs1Path(): string | null {
  const candidates = [
    path.join(app.getAppPath(), "assets", "smtc-poll.ps1"),
    path.join(app.getAppPath(), "..", "assets", "smtc-poll.ps1"),
    path.join(__dirname, "../../../../assets/smtc-poll.ps1"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      // If inside an .asar archive, PowerShell cannot read it directly — copy to userData
      if (c.includes(".asar")) {
        const outPath = path.join(app.getPath("userData"), "smtc-poll.ps1");
        try {
          const st = fs.lstatSync(outPath);
          if (st.isSymbolicLink() || !st.isFile()) return null;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
        }
        fs.writeFileSync(outPath, fs.readFileSync(c, "utf8"), { encoding: "utf8", mode: 0o600 });
        return outPath;
      }
      return c;
    }
  }
  return null;
}

/** Sends an allowlisted virtual media key via PowerShell -EncodedCommand without creating temp files. */
function sendMediaKey(vk: number): void {
  if (process.platform !== "win32" || !ALLOWED_MEDIA_KEYS.has(vk)) return;
  const script = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class VzMediaKey {
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  public static void Send(byte vk) {
    keybd_event(vk, 0, 0, UIntPtr.Zero);
    keybd_event(vk, 0, 2, UIntPtr.Zero);
  }
}
"@ -Language CSharp
[VzMediaKey]::Send(${vk})
`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  execFile(
    getSystemPowerShellPath(),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    { timeout: 5000, windowsHide: true, env: getMinimalPowerShellEnv() },
    () => {},
  );
}

export class SmtcService {
  private ps: ChildProcess | null = null;
  private state: SmtcState = { ...IDLE_STATE };
  private onStateChanged: (state: SmtcState) => void;
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(opts: SmtcServiceOptions) {
    this.onStateChanged = opts.onStateChanged;
    if (process.platform === "win32") {
      // Defer PowerShell SMTC poller until after initial window paint
      this.startTimer = setTimeout(() => {
        this.startTimer = null;
        this.startPoller();
      }, 650);
    }
  }

  private startPoller(): void {
    if (this.disposed) return;
    const ps1 = resolvePs1Path();
    if (!ps1 || !fs.existsSync(ps1)) {
      console.warn("[SMTC] smtc-poll.ps1 not found");
      return;
    }

    this.ps = spawn(getSystemPowerShellPath(), [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy", "Bypass",
      "-File", ps1,
    ], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: getMinimalPowerShellEnv(),
    });

    const MAX_SMTC_BUF_BYTES = 64 * 1024;
    let buf = "";
    this.ps.stdout?.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      if (buf.length > MAX_SMTC_BUF_BYTES) {
        buf = buf.slice(buf.length - MAX_SMTC_BUF_BYTES);
      }
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as SmtcState;
          this.state = parsed;
          this.onStateChanged({ ...this.state });
        } catch {
          // ignore malformed line
        }
      }
    });

    this.ps.stderr?.on("data", (chunk: Buffer) => {
      console.warn("[SMTC] stderr:", chunk.toString("utf8").trim());
    });

    this.ps.on("exit", (code) => {
      this.ps = null;
      if (!this.disposed) {
        console.warn(`[SMTC] poller exited (code ${code}), restarting in 5s`);
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          this.startPoller();
        }, 5000);
      }
    });
  }

  getState(): SmtcState {
    return { ...this.state };
  }

  /** Send Play/Pause media key (VK_MEDIA_PLAY_PAUSE = 0xB3) */
  sendPlayPause(): void {
    sendMediaKey(0xb3);
  }

  /** Send Next Track media key (VK_MEDIA_NEXT_TRACK = 0xB0) */
  sendNext(): void {
    sendMediaKey(0xb0);
  }

  /** Send Prev Track media key (VK_MEDIA_PREV_TRACK = 0xB1) */
  sendPrev(): void {
    sendMediaKey(0xb1);
  }

  /** Send Stop media key (VK_MEDIA_STOP = 0xB2) */
  sendStop(): void {
    sendMediaKey(0xb2);
  }

  dispose(): void {
    this.disposed = true;
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.ps && !this.ps.killed) {
      this.ps.kill("SIGTERM");
      this.ps = null;
    }
  }
}
