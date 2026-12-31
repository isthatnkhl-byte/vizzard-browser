import { ipcRenderer, webFrame } from "electron";

// Minimal WebMCP + UserAgentData subframe preload: exposes zero IPC channels or Node APIs;
// aligns navigator.userAgentData with Chrome client hints and installs WebMCP where permitted.
try {
  const url = typeof location !== "undefined" ? String(location.href || "") : "";
  const host = typeof location !== "undefined" ? location.hostname.toLowerCase() : "";
  const pathname = typeof location !== "undefined" ? location.pathname : "";
  const isBlankFrame = !host || /^about:blank([#?].*)?$/i.test(url);
  const isGoogleAuth =
    isBlankFrame ||
    /^(?:[a-z0-9-]+\.)?accounts\.google\.(?:[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})$/i.test(host) ||
    /^(?:myaccount|gds|ogs|apis)\.google\.(?:[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})$/i.test(host) ||
    host === "accounts.youtube.com" ||
    host.endsWith(".accounts.youtube.com") ||
    host === "clients6.google.com" ||
    host.endsWith(".clients6.google.com") ||
    host === "oauth2.googleapis.com" ||
    host === "identitytoolkit.googleapis.com" ||
    host === "securetoken.googleapis.com" ||
    host === "identity.googleapis.com" ||
    host === "iamcredentials.googleapis.com" ||
    host === "jnn-pa.googleapis.com" ||
    host === "ssl.gstatic.com" ||
    host === "www.gstatic.com" ||
    host === "csp.withgoogle.com" ||
    host === "content.googleapis.com" ||
    host === "challenges.cloudflare.com" ||
    host === "hcaptcha.com" ||
    host.endsWith(".hcaptcha.com") ||
    (host === "play.google.com" && /^\/log(?:\/|$)/i.test(pathname)) ||
    (/^(?:www\.)?(?:google\.(?:[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})|recaptcha\.net)$/i.test(host) &&
      /^\/(?:recaptcha|js\/bg|gsi)(?:\/|$)/i.test(pathname));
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
