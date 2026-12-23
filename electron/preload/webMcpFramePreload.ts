import { ipcRenderer, webFrame } from "electron";

// Minimal WebMCP subframe preload: exposes zero IPC channels or Node APIs;
// synchronously installs `document.modelContext` / `navigator.modelContext` where permitted.
try {
  const url = typeof location !== "undefined" ? location.href : "";
  if (url && !url.startsWith("vizzard://")) {
    const webMcpScript = ipcRenderer.sendSync("vizzard:get-webmcp-script") as string;
    if (typeof webMcpScript === "string" && webMcpScript.length > 0) {
      void webFrame.executeJavaScript(webMcpScript, false).catch(() => {});
    }
  }
} catch {
  // Ignore if main handler is unavailable
}
