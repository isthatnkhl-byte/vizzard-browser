import { ipcRenderer, webFrame } from "electron";

// 0. Per-session Anti-Fingerprinting Shield & W3C WebMCP bridge injected synchronously into Main World before page scripts parse.
// Skip entirely on Google Sign-In hosts so BotGuard never sees patched NavigatorUAData prototypes or injected globals.
const isGoogleAuthOrigin = (() => {
  try {
    const href = typeof location !== "undefined" ? String(location.href || "") : "";
    const host = typeof location !== "undefined" ? location.hostname.toLowerCase() : "";
    const pathname = typeof location !== "undefined" ? location.pathname : "";
    if (!host || /^about:blank([#?].*)?$/i.test(href)) {
      return true;
    }
    if (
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
      host.endsWith(".hcaptcha.com")
    ) {
      return true;
    }
    if (host === "play.google.com" && /^\/log(?:\/|$)/i.test(pathname)) {
      return true;
    }
    if (
      /^(?:www\.)?(?:google\.(?:[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})|recaptcha\.net)$/i.test(host) &&
      /^\/(?:recaptcha|js\/bg|gsi)(?:\/|$)/i.test(pathname)
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
})();

if (!isGoogleAuthOrigin) {
  try {
    const fpScript = ipcRenderer.sendSync("vizzard:get-fingerprint-script") as string;
    if (typeof fpScript === "string" && fpScript.length > 0) {
      void webFrame.executeJavaScript(fpScript, false).catch(() => {});
    }
  } catch {
    // Ignore if main handler is unavailable
  }

  try {
    const webMcpScript = ipcRenderer.sendSync("vizzard:get-webmcp-script") as string;
    if (typeof webMcpScript === "string" && webMcpScript.length > 0) {
      void webFrame.executeJavaScript(webMcpScript, false).catch(() => {});
    }
  } catch {
    // Ignore if main handler is unavailable
  }

  // Native-blocker interception: while a tab is actively driven by Vizzard's agent,
  // short-circuit modal OS pickers (window.print / File System Access pickers) so
  // autonomous turns never deadlock waiting on an unclickable native OS dialog.
  let nativeBlockerShimInstalled = false;
  const installNativeBlockerShim = () => {
    if (nativeBlockerShimInstalled) return;
    nativeBlockerShimInstalled = true;
    const shimCode = `(() => {
      if (window.__vzNativeBlockerShim) return;
      Object.defineProperty(window, "__vzNativeBlockerShim", { value: true, configurable: false });
      const origPrint = typeof window.print === "function" ? window.print.bind(window) : null;
      if (origPrint) {
        window.print = function vzGuardedPrint() {
          if (window.__vzAgentControlled === true) {
            window.dispatchEvent(new CustomEvent("__vz_native_blocker", { detail: { kind: "print" } }));
            return undefined;
          }
          return origPrint();
        };
      }
      for (const apiName of ["showOpenFilePicker", "showSaveFilePicker", "showDirectoryPicker"]) {
        const orig = typeof window[apiName] === "function" ? window[apiName].bind(window) : null;
        if (!orig) continue;
        window[apiName] = function vzGuardedPicker(...args) {
          if (window.__vzAgentControlled === true) {
            window.dispatchEvent(new CustomEvent("__vz_native_blocker", { detail: { kind: apiName } }));
            return Promise.reject(new DOMException("Blocked native picker during automated tab control.", "AbortError"));
          }
          return orig(...args);
        };
      }
      // Suppress fullscreen hijacks while agent-controlled
      if (typeof Element !== "undefined" && Element.prototype) {
        const origFs = typeof Element.prototype.requestFullscreen === "function"
          ? Element.prototype.requestFullscreen
          : null;
        if (origFs) {
          Element.prototype.requestFullscreen = function vzGuardedFullscreen(...args) {
            if (window.__vzAgentControlled === true) {
              window.dispatchEvent(new CustomEvent("__vz_native_blocker", { detail: { kind: "requestFullscreen" } }));
              return Promise.reject(new DOMException("Blocked fullscreen during automated tab control.", "NotAllowedError"));
            }
            return origFs.apply(this, args);
          };
        }
      }
      // Short-circuit blocking Notification permission prompts while agent-controlled
      if (typeof Notification !== "undefined" && typeof Notification.requestPermission === "function") {
        const origNotif = Notification.requestPermission.bind(Notification);
        Notification.requestPermission = function vzGuardedNotificationPermission(...args) {
          if (window.__vzAgentControlled === true) {
            window.dispatchEvent(new CustomEvent("__vz_native_blocker", { detail: { kind: "Notification.requestPermission" } }));
            return Promise.resolve("denied");
          }
          return origNotif(...args);
        };
      }
      // Prevent beforeunload modal confirmation dialogs from deadlocking agent navigation
      window.addEventListener("beforeunload", (ev) => {
        if (window.__vzAgentControlled === true) {
          ev.stopImmediatePropagation();
          try { Object.defineProperty(ev, "returnValue", { value: undefined, writable: true }); } catch {}
          window.dispatchEvent(new CustomEvent("__vz_native_blocker", { detail: { kind: "beforeunload" } }));
        }
      }, true);
    })();`;
    void webFrame.executeJavaScript(shimCode, false).catch(() => {});
  };

  window.addEventListener("__vz_native_blocker", (evt) => {
    try {
      const detail = (evt as CustomEvent<{ kind?: string }>).detail;
      ipcRenderer.send("vizzard:native-blocker-intercepted", {
        kind: typeof detail?.kind === "string" ? detail.kind : "unknown",
      });
    } catch {
      // Ignore if channel is unavailable
    }
  });

  ipcRenderer.on("vizzard:agent-controlled-changed", (_event, controlled: unknown) => {
    const active = controlled === true;
    if (active) installNativeBlockerShim();
    void webFrame
      .executeJavaScript(`window.__vzAgentControlled = ${active ? "true" : "false"};`, false)
      .catch(() => {});
  });
}

// Notify main process when user clicks/taps inside any frame of a managed web tab
// so floating chrome popovers/notches collapse cleanly without needing blur transitions.
if (!isGoogleAuthOrigin) {
  window.addEventListener(
    "pointerdown",
    () => {
      try {
        ipcRenderer.send("vizzard:tab-pointerdown");
      } catch {
        // Ignore if channel is torn down
      }
    },
    true,
  );

  if (process.isMainFrame) {
    let lastScrollSignalAt = 0;
    let trailingScrollTimer: ReturnType<typeof setTimeout> | null = null;
    const emitScrollSignal = () => {
      lastScrollSignalAt = Date.now();
      try {
        ipcRenderer.send("vizzard:tab-scrolled");
      } catch {
        // Ignore if channel is torn down
      }
    };
    const onScrollOrViewportChange = () => {
      const now = Date.now();
      if (now - lastScrollSignalAt >= 110) {
        if (trailingScrollTimer) {
          clearTimeout(trailingScrollTimer);
          trailingScrollTimer = null;
        }
        emitScrollSignal();
      } else if (!trailingScrollTimer) {
        trailingScrollTimer = setTimeout(() => {
          trailingScrollTimer = null;
          emitScrollSignal();
        }, 160);
      }
    };
    window.addEventListener("scroll", onScrollOrViewportChange, { passive: true, capture: true });
    window.addEventListener("resize", onScrollOrViewportChange, { passive: true });
  }
}

// Top-frame-only vault / peek / autofill hooks below (subframes only receive fingerprint + WebMCP bridge above)
const isTopFrame = (() => {
  try {
    return typeof window !== "undefined" && window === window.top;
  } catch {
    return false;
  }
})();

function initTopFrameWebTabHooks(): void {

// 1. Shift+Click Link Peek
window.addEventListener(
  "click",
  (e) => {
    if (!e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!anchor) return;
    const href = anchor.href;
    if (!href || (!href.startsWith("http://") && !href.startsWith("https://"))) return;
    e.preventDefault();
    e.stopPropagation();
    ipcRenderer.send("vizzard:peek-open", { url: href });
  },
  true,
);

// 2. Password Vault capture, multi-step tracking & inline autofill
let lastFocusedInput: HTMLInputElement | null = null;
let lastCapturedSignature = "";

function isUsernameCandidate(el: HTMLInputElement): boolean {
  if (el.disabled || el.readOnly || el.offsetParent === null) return false;
  const type = (el.type || "text").toLowerCase();
  if (type === "email") return true;
  if (type !== "text" && type !== "tel") return false;
  const hint = `${el.name} ${el.id} ${el.autocomplete} ${el.placeholder}`.toLowerCase();
  return /email|user|login|account|identifier|handle|phone/.test(hint);
}

function classifyAutofillInput(el: HTMLInputElement): "username" | "password" | "new-password" | "otp" | null {
  if (el.disabled || el.readOnly || el.offsetParent === null) return null;
  const type = (el.type || "text").toLowerCase();
  const ac = (el.autocomplete || "").toLowerCase();
  const hint = `${el.name} ${el.id} ${el.placeholder}`.toLowerCase();
  if (type === "password") {
    if (ac === "new-password" || /new[-_]?pass|confirm|repeat|create|signup|register/.test(hint)) {
      return "new-password";
    }
    return "password";
  }
  if (ac === "one-time-code" || /\b(otp|totp|2fa|mfa|auth[_-]?code|token|passcode)\b/.test(hint)) {
    return "otp";
  }
  if (isUsernameCandidate(el)) return "username";
  return null;
}

function isUsableVisibleInput(el: HTMLInputElement): boolean {
  if (el.disabled || el.readOnly || el.offsetParent === null) return false;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return false;
  const style = window.getComputedStyle(el);
  return style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
}

function findLoginInputs(root: ParentNode = document): {
  userInput: HTMLInputElement | null;
  passInput: HTMLInputElement | null;
} {
  const passInputs = Array.from(
    root.querySelectorAll<HTMLInputElement>('input[type="password"]'),
  ).filter(isUsableVisibleInput);
  const passInput = passInputs[0] ?? null;
  if (!passInput) {
    const userOnly = Array.from(
      root.querySelectorAll<HTMLInputElement>('input[type="email"], input[type="text"], input:not([type])'),
    ).find((el) => isUsernameCandidate(el)) ?? null;
    return { userInput: userOnly, passInput: null };
  }

  const scope: ParentNode = passInput.form ?? root;
  const candidates = Array.from(
    scope.querySelectorAll<HTMLInputElement>(
      'input[type="email"], input[type="text"], input:not([type])',
    ),
  ).filter((el) => !el.disabled && el !== passInput && el.offsetParent !== null);

  const preferred =
    candidates.find((el) =>
      /email|user|login|account|id/i.test(`${el.name} ${el.id} ${el.autocomplete} ${el.placeholder}`),
    ) ?? candidates[candidates.length - 1] ?? null;

  return { userInput: preferred, passInput };
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const proto = window.HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
  if (descriptor?.set) {
    descriptor.set.call(input, value);
  } else {
    input.value = value;
  }
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function emitCaptureFromScope(scope: ParentNode): void {
  const origin = window.location.origin;
  if (!origin.startsWith("http://") && !origin.startsWith("https://")) return;
  const { userInput, passInput } = findLoginInputs(scope);
  if (userInput && userInput.value.trim()) {
    ipcRenderer.send("vizzard:username-observed", {
      origin,
      username: userInput.value.trim(),
    });
  }
  if (!passInput || !passInput.value) return;
  const uname = userInput?.value?.trim() || "";
  const sig = `${origin}|${uname}|${passInput.value}`;
  if (sig === lastCapturedSignature) return;
  lastCapturedSignature = sig;
  ipcRenderer.send("vizzard:vault-capture", {
    origin,
    username: uname,
    password: passInput.value,
  });
}

window.addEventListener(
  "focusin",
  (e) => {
    const target = e.target as HTMLElement | null;
    if (!target || target.tagName !== "INPUT") return;
    const input = target as HTMLInputElement;
    const kind = classifyAutofillInput(input);
    if (!kind) return;
    const origin = window.location.origin;
    if (!origin.startsWith("http://") && !origin.startsWith("https://")) return;
    lastFocusedInput = input;
    const r = input.getBoundingClientRect();
    ipcRenderer.send("vizzard:autofill-focus", {
      origin,
      inputKind: kind,
      rect: {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
      },
    });
  },
  true,
);

window.addEventListener(
  "focusout",
  (e) => {
    const target = e.target as HTMLElement | null;
    if (!target || target.tagName !== "INPUT") return;
    const input = target as HTMLInputElement;
    if (isUsernameCandidate(input) && input.value.trim()) {
      const origin = window.location.origin;
      if (origin.startsWith("http://") || origin.startsWith("https://")) {
        ipcRenderer.send("vizzard:username-observed", {
          origin,
          username: input.value.trim(),
        });
      }
    }
    ipcRenderer.send("vizzard:autofill-blur", {});
  },
  true,
);

window.addEventListener(
  "submit",
  (e) => {
    const form = e.target as HTMLFormElement | null;
    if (!form) return;
    emitCaptureFromScope(form);
  },
  true,
);

window.addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "Enter") return;
    const target = e.target as HTMLElement | null;
    if (target?.tagName === "INPUT" && (target as HTMLInputElement).type === "password") {
      const form = (target as HTMLInputElement).form ?? document;
      emitCaptureFromScope(form);
    }
  },
  true,
);

window.addEventListener(
  "click",
  (e) => {
    const target = e.target as HTMLElement | null;
    const btn = target?.closest?.('button, input[type="submit"]') as HTMLElement | null;
    if (!btn) return;
    const form = (btn as HTMLButtonElement).form ?? btn.closest("form") ?? document;
    emitCaptureFromScope(form);
  },
  true,
);

ipcRenderer.on(
  "vizzard:vault-fill",
  (
    _event,
    payload: { username: string; password: string; focusPassword?: boolean; expectedOrigin?: string },
  ) => {
    if (payload.expectedOrigin && window.location.origin !== payload.expectedOrigin) return;
    const scope =
      lastFocusedInput && document.contains(lastFocusedInput) && lastFocusedInput.form
        ? lastFocusedInput.form
        : document;
    const { userInput, passInput } = findLoginInputs(scope);
    if (userInput && payload.username) {
      setNativeInputValue(userInput, payload.username);
    }
    if (passInput && payload.password) {
      setNativeInputValue(passInput, payload.password);
    } else if (passInput && payload.focusPassword) {
      passInput.focus();
    }
  },
);

ipcRenderer.on(
  "vizzard:otp-fill",
  (_event, payload: { code: string; expectedOrigin?: string }) => {
    if (!payload?.code) return;
    if (payload.expectedOrigin && window.location.origin !== payload.expectedOrigin) return;
    const target =
      lastFocusedInput && document.contains(lastFocusedInput)
        ? lastFocusedInput
        : (document.activeElement as HTMLInputElement | null);
    if (target && target.tagName === "INPUT" && isUsableVisibleInput(target)) {
      setNativeInputValue(target, payload.code);
    }
  },
);

// Lightweight form-dirty signal so Smart Memory Saver avoids hibernating active unsaved forms.
let formDirtySent = false;
window.addEventListener(
  "input",
  (e) => {
    const el = e.target as HTMLElement | null;
    if (!el || (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA")) return;
    if (el.tagName === "INPUT" && (el as HTMLInputElement).type === "search") return;
    const val = ((el as HTMLInputElement | HTMLTextAreaElement).value || "").trim();
    if (val.length > 0 && !formDirtySent) {
      formDirtySent = true;
      ipcRenderer.send("vizzard:form-dirty", { dirty: true });
    }
  },
  true,
);

window.addEventListener(
  "submit",
  () => {
    if (formDirtySent) {
      formDirtySent = false;
      ipcRenderer.send("vizzard:form-dirty", { dirty: false });
    }
  },
  true,
);

// Per-key mechanical keyboard acoustics triggers when typing inside webpage inputs (including Shadow DOM).
const IGNORED_SOUND_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Escape",
]);
function isSoundEditableNode(node: unknown): boolean {
  const el = node as HTMLElement | null;
  if (!el || typeof el.tagName !== "string") return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName.toUpperCase();
  if (tag === "TEXTAREA") return !(el as HTMLTextAreaElement).readOnly && !(el as HTMLTextAreaElement).disabled;
  if (tag === "INPUT") {
    const inp = el as HTMLInputElement;
    if (inp.readOnly || inp.disabled) return false;
    const t = (inp.type || "text").toLowerCase();
    return t !== "checkbox" && t !== "radio" && t !== "button" && t !== "submit" && t !== "reset" && t !== "range" && t !== "color" && t !== "file";
  }
  const role = typeof el.getAttribute === "function" ? el.getAttribute("role") : null;
  if (role === "textbox" || role === "combobox" || role === "searchbox") {
    return el.getAttribute("aria-readonly") !== "true";
  }
  return false;
}
function isEditableForKeySound(e: KeyboardEvent): boolean {
  if (isSoundEditableNode(e.target)) return true;
  if (typeof e.composedPath === "function") {
    for (const node of e.composedPath()) {
      if (isSoundEditableNode(node)) return true;
    }
  }
  let active: Element | null = document.activeElement;
  for (let i = 0; i < 8 && active; i += 1) {
    if (isSoundEditableNode(active)) return true;
    const sr = (active as HTMLElement).shadowRoot;
    if (!sr?.activeElement) break;
    active = sr.activeElement;
  }
  return false;
}
window.addEventListener(
  "keydown",
  (e) => {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || IGNORED_SOUND_KEYS.has(e.key)) return;
    if (/^F\d{1,2}$/.test(e.key)) return;
    if (!isEditableForKeySound(e)) return;
    ipcRenderer.send("vizzard:keystroke-sound", { phase: "down", key: e.key, code: e.code });
  },
  true,
);
window.addEventListener(
  "keyup",
  (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || IGNORED_SOUND_KEYS.has(e.key)) return;
    if (/^F\d{1,2}$/.test(e.key)) return;
    if (!isEditableForKeySound(e)) return;
    ipcRenderer.send("vizzard:keystroke-sound", { phase: "up", key: e.key, code: e.code });
  },
  true,
);

ipcRenderer.on(
  "vizzard:vault-fill-generated",
  (_event, payload: { password: string; expectedOrigin?: string }) => {
    if (!payload?.password) return;
    if (payload.expectedOrigin && window.location.origin !== payload.expectedOrigin) return;
    const scope =
      lastFocusedInput && document.contains(lastFocusedInput) && lastFocusedInput.form
        ? lastFocusedInput.form
        : document;
    const passInputs = Array.from(
      scope.querySelectorAll<HTMLInputElement>('input[type="password"]'),
    ).filter(isUsableVisibleInput);
    const targets =
      lastFocusedInput && lastFocusedInput.type === "password" && isUsableVisibleInput(lastFocusedInput)
        ? passInputs.length > 0
          ? passInputs
          : [lastFocusedInput]
        : passInputs;
    for (const el of targets) {
      setNativeInputValue(el, payload.password);
    }
    emitCaptureFromScope(scope);
  },
);

// 3. Per-Tab Volume Mixer
let tabVolume = 1.0;
let volumeObserver: MutationObserver | null = null;

function applyVolumeToMediaElements(): void {
  const media = document.querySelectorAll<HTMLMediaElement>("video, audio");
  media.forEach((el) => {
    try {
      if (Math.abs(el.volume - tabVolume) > 0.005) {
        el.volume = tabVolume;
      }
    } catch {
      // Ignore locked media elements
    }
  });
}

window.addEventListener(
  "play",
  (e) => {
    if (tabVolume >= 0.999) return;
    const target = e.target as HTMLMediaElement | null;
    if (target && typeof target.volume === "number") {
      try {
        target.volume = tabVolume;
      } catch {
        // Ignore
      }
    }
  },
  true,
);

ipcRenderer.on("vizzard:set-volume", (_event, payload: { volume: number }) => {
  const next = Math.max(0, Math.min(1, Number(payload?.volume ?? 1)));
  tabVolume = next;
  applyVolumeToMediaElements();
  if (tabVolume < 0.999 && !volumeObserver && document.documentElement) {
    volumeObserver = new MutationObserver(() => {
      applyVolumeToMediaElements();
    });
    volumeObserver.observe(document.documentElement, { childList: true, subtree: true });
  }
});

window.addEventListener(
  "error",
  () => {
    // Reserved for future tab error reporting without leaking page secrets
  },
  { passive: true },
);

// 4. Login & Google SSO auto-detection + Quick "Continue with <Google ID>" assistant
function isVisibleElement(el: HTMLElement | null): boolean {
  if (!el) return false;
  if ((el as HTMLButtonElement).disabled) return false;
  const r = el.getBoundingClientRect();
  return r.width > 8 && r.height > 8;
}

function isExactGoogleSsoUrl(rawHref: string): boolean {
  try {
    const parsed = new URL(rawHref, window.location.href);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase() === "accounts.google.com" &&
      (parsed.pathname.startsWith("/o/oauth2") ||
        parsed.pathname.startsWith("/signin") ||
        parsed.pathname.startsWith("/gsi"))
    );
  } catch {
    return false;
  }
}

function findGoogleSsoTrigger(): HTMLElement | null {
  const candidates = Array.from(
    document.querySelectorAll<HTMLElement>(
      'a[href], button, [role="button"], [data-provider="google"], [data-client_id]',
    ),
  );
  for (const el of candidates) {
    if (!isVisibleElement(el)) continue;
    const rawHref = el.getAttribute("href") || "";
    if (rawHref && isExactGoogleSsoUrl(rawHref)) {
      return el;
    }
    const label = `${el.innerText || ""} ${el.getAttribute("aria-label") || ""} ${el.getAttribute("title") || ""}`
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    if (
      /(?:continue|sign\s*in|log\s*in|login|signup|sign\s*up|connect|auth)\s+with\s+google/.test(label) ||
      (el.dataset?.provider || "").toLowerCase() === "google"
    ) {
      return el;
    }
  }
  const gsiFrame = Array.from(document.querySelectorAll<HTMLIFrameElement>("iframe[src]")).find(
    (f) => isExactGoogleSsoUrl(f.getAttribute("src") || "") && isVisibleElement(f),
  );
  if (gsiFrame) return gsiFrame;
  const gsiDiv = document.querySelector<HTMLElement>('[id*="g_id_onload"], .g_id_signin');
  return gsiDiv && isVisibleElement(gsiDiv) ? gsiDiv : null;
}

let lastLoginSignalSig = "";
function emitLoginDetection(): void {
  try {
    const origin = window.location.origin;
    if (!origin.startsWith("http://") && !origin.startsWith("https://")) return;
    const ssoEl = findGoogleSsoTrigger();
    const { userInput, passInput } = findLoginInputs(document);
    const hasEmailField = Boolean(userInput);
    const hasPassField = Boolean(passInput);
    const onAuthRoute = /login|signin|sign-in|auth|oauth|sso|account/i.test(
      `${window.location.pathname} ${document.title}`,
    );
    const hasGoogleSso = Boolean(ssoEl);
    const hasLoginForm = Boolean(hasPassField || (hasEmailField && onAuthRoute));
    if (!hasGoogleSso && !hasLoginForm) return;
    const sig = `${origin}|${hasGoogleSso}|${hasLoginForm}`;
    if (sig === lastLoginSignalSig) return;
    lastLoginSignalSig = sig;
    ipcRenderer.send("vizzard:login-detected", {
      origin,
      title: document.title || origin,
      hasGoogleSso,
      hasLoginForm,
    });
  } catch {
    // Ignore restricted DOM states
  }
}

let loginDetectTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleLoginDetection(delayMs = 350): void {
  if (loginDetectTimer) clearTimeout(loginDetectTimer);
  loginDetectTimer = setTimeout(() => {
    loginDetectTimer = null;
    emitLoginDetection();
  }, delayMs);
}

if (document.readyState === "loading") {
  window.addEventListener("DOMContentLoaded", () => scheduleLoginDetection(250), { once: true });
} else {
  scheduleLoginDetection(250);
}
window.addEventListener("load", () => scheduleLoginDetection(300), { once: true });
window.addEventListener("focusin", () => scheduleLoginDetection(200), true);

try {
  if (document.documentElement) {
    const loginObs = new MutationObserver(() => {
      if (!lastLoginSignalSig) {
        scheduleLoginDetection(450);
      }
    });
    loginObs.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(() => loginObs.disconnect(), 25_000);
  }
} catch {
  // Ignore observer errors
}

ipcRenderer.on(
  "vizzard:trigger-google-continue",
  (_event, payload: { email: string; expectedOrigin?: string }) => {
    const email = (payload?.email || "").trim();
    if (!email || !payload?.expectedOrigin) return;
    if (window.location.protocol !== "https:") return;
    if (window.location.origin !== payload.expectedOrigin) return;
    const host = window.location.hostname.toLowerCase();

    if (host === "accounts.google.com") {
      const chip = document.querySelector<HTMLElement>(
        `[data-identifier="${CSS.escape(email)}"], [data-email="${CSS.escape(email)}"]`,
      );
      if (chip) {
        chip.click();
        return;
      }
      const emailInput =
        document.querySelector<HTMLInputElement>('input[type="email"], input#identifierId') ??
        findLoginInputs(document).userInput;
      if (emailInput) {
        setNativeInputValue(emailInput, email);
        const nextBtn =
          document.querySelector<HTMLElement>("#identifierNext button, #identifierNext") ??
          Array.from(document.querySelectorAll<HTMLElement>("button")).find((b) =>
            /^next$/i.test((b.innerText || "").trim()),
          );
        nextBtn?.click();
        return;
      }
    }

    const ssoTrigger = findGoogleSsoTrigger();
    if (ssoTrigger) {
      if (ssoTrigger.tagName === "IFRAME") {
        const wrapper = ssoTrigger.parentElement;
        wrapper?.click();
      } else {
        ssoTrigger.click();
      }
      return;
    }

    // Never auto-fill passwords over plaintext IPC or non-Google origins.
    const { userInput } = findLoginInputs(document);
    if (userInput && host === "accounts.google.com") {
      setNativeInputValue(userInput, email);
    }
  },
);
}

if (isTopFrame && !isGoogleAuthOrigin) {
  initTopFrameWebTabHooks();
}
