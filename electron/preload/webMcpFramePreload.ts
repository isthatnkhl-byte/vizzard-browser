import { ipcRenderer, webFrame } from "electron";

// Minimal WebMCP + UserAgentData subframe preload: exposes zero IPC channels or Node APIs;
// aligns navigator.userAgentData with Chrome client hints and installs WebMCP where permitted.
try {
  const url = typeof location !== "undefined" ? location.href : "";
  const host = typeof location !== "undefined" ? location.hostname.toLowerCase() : "";
  const isGoogleAuth =
    host === "accounts.google.com" ||
    host.endsWith(".accounts.google.com") ||
    host === "accounts.youtube.com";
  if (url && !url.startsWith("vizzard://") && !isGoogleAuth) {
    const fpScript = ipcRenderer.sendSync("vizzard:get-fingerprint-script") as string;
    if (typeof fpScript === "string" && fpScript.length > 0) {
      void webFrame.executeJavaScript(fpScript, false).catch(() => {});
    }
    const webMcpScript = ipcRenderer.sendSync("vizzard:get-webmcp-script") as string;
    if (typeof webMcpScript === "string" && webMcpScript.length > 0) {
      void webFrame.executeJavaScript(webMcpScript, false).catch(() => {});
    }
  }
} catch {
  // Ignore if main handler is unavailable
}
