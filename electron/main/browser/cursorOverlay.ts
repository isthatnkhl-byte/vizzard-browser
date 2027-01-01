import type { CursorCompanionActivity } from "../../../shared/types";

export interface CursorOverlayScriptOptions {
  x: number;
  y: number;
  color: string;
  clicking: boolean;
  activity: CursorCompanionActivity;
  variant: string;
  companionName?: string;
  frames?: Record<string, string[]>;
}

export interface ControlPopupScriptOptions {
  visible: boolean;
  mode: "agent" | "takeover" | "human";
  companionName: string;
  color: string;
  variant: string;
  activity: CursorCompanionActivity;
  statusText: string;
  pos?: { x: number; y: number } | null;
}

export function inferCursorActivity(
  label?: string,
  clicking?: boolean,
  explicitActivity?: CursorCompanionActivity,
): CursorCompanionActivity {
  const lower = (label || "").toLowerCase();
  if (/type|typing|edit|fill|input|write|key/.test(lower)) return "typing";
  if (/search|find|query|lookup/.test(lower)) return "searching";
  if (/read|scroll|scan|inspect|snapshot/.test(lower)) return "reading";
  if (/think|plan|analy|reason|wait/.test(lower)) return "thinking";
  if (explicitActivity && explicitActivity !== "idle") {
    if (clicking && explicitActivity !== "typing") return "clicking";
    return explicitActivity;
  }
  if (clicking || /click|select|drag|press|check|hover/.test(lower)) return "clicking";
  return "idle";
}

function resolveActivityFrames(
  framesMap: Record<string, string[]> | undefined,
  activity: CursorCompanionActivity,
): string[] {
  if (!framesMap) return [];
  const mappedAct = activity === "clicking" ? "typing" : activity === "waiting" ? "idle" : activity;
  const direct = framesMap[mappedAct];
  if (Array.isArray(direct) && direct.length > 0) return direct;
  const idle = framesMap.idle;
  if (Array.isArray(idle) && idle.length > 0) return idle;
  for (const list of Object.values(framesMap)) {
    if (Array.isArray(list) && list.length > 0) return list;
  }
  return [];
}

export function buildCursorOverlayScript(opts: CursorOverlayScriptOptions): string {
  const x = Math.round(opts.x);
  const y = Math.round(opts.y);
  const color = opts.color || "#3b82f6";
  const clicking = Boolean(opts.clicking);
  const activity = opts.activity || "idle";
  const companionName = (opts.companionName || "Companion").trim() || "Companion";
  const initialLetter = companionName.charAt(0).toUpperCase();
  const activeFrames = resolveActivityFrames(opts.frames, activity);

  const cssRules = `
    @keyframes __vzRipple{0%{transform:translate(-50%,-50%) scale(0.32);opacity:0.9;}100%{transform:translate(-50%,-50%) scale(2.35);opacity:0;}}
    @keyframes __vzOrbitSpin{from{transform:rotate(0deg);}to{transform:rotate(360deg);}}
    @keyframes __vzClickBounce{0%{transform:scale(0.9);}55%{transform:scale(1.08);}100%{transform:scale(1);}}
    @keyframes __vzAvatarFloat{0%,100%{transform:translateY(0);}50%{transform:translateY(-1.5px);}}
    #__vz-ai-cursor-root{position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;will-change:transform;}
    #__vz-ai-cursor-root .__vz-ripple{position:absolute;left:2px;top:2px;width:28px;height:28px;border-radius:999px;opacity:0;pointer-events:none;}
    #__vz-ai-cursor-root .__vz-pointer-svg{display:block;filter:drop-shadow(0 2px 6px rgba(0,0,0,0.48));}
    #__vz-ai-cursor-root .__vz-avatar{position:absolute;left:16px;top:18px;width:56px;height:56px;border-radius:999px;display:flex;align-items:center;justify-content:center;background:#ffffff;border:2.5px solid var(--vz-c,#3b82f6);box-shadow:0 8px 22px rgba(0,0,0,0.34),0 0 0 1px rgba(15,23,42,0.12);overflow:hidden;transform-origin:center;transition:background-color 140ms ease,box-shadow 140ms ease;animation:__vzAvatarFloat 2.4s ease-in-out infinite;}
    #__vz-ai-cursor-root .__vz-avatar[data-surface="dark"]{background:#ffffff;box-shadow:0 8px 24px rgba(0,0,0,0.52),0 0 0 1px rgba(255,255,255,0.22);}
    #__vz-ai-cursor-root .__vz-avatar[data-surface="light"]{background:#f8fafc;box-shadow:0 8px 20px rgba(15,23,42,0.2),0 0 0 1px rgba(15,23,42,0.14);}
    #__vz-ai-cursor-root .__vz-avatar[data-activity="clicking"]{animation:__vzClickBounce 0.34s cubic-bezier(0.22,1,0.36,1);}
    #__vz-ai-cursor-root .__vz-orbit-ring{position:absolute;inset:2px;border-radius:999px;border:1.5px dashed transparent;pointer-events:none;opacity:0;}
    #__vz-ai-cursor-root .__vz-avatar[data-activity="thinking"] .__vz-orbit-ring,
    #__vz-ai-cursor-root .__vz-avatar[data-activity="searching"] .__vz-orbit-ring,
    #__vz-ai-cursor-root .__vz-avatar[data-activity="typing"] .__vz-orbit-ring,
    #__vz-ai-cursor-root .__vz-avatar[data-activity="reading"] .__vz-orbit-ring{opacity:0.75;border-top-color:var(--vz-c,#3b82f6);border-right-color:rgba(15,23,42,0.22);animation:__vzOrbitSpin 1.8s linear infinite;}
    #__vz-ai-cursor-root .__vz-3d-frame{width:100%;height:100%;object-fit:cover;object-position:center 38%;transform:scale(1.12);display:block;pointer-events:none;border-radius:999px;}
    #__vz-ai-cursor-root .__vz-fallback-orb{font:700 19px/1 system-ui,-apple-system,sans-serif;color:#0f172a;letter-spacing:-0.02em;}
  `.replace(/\s+/g, " ").trim();

  return `(() => {
    const ROOT_ID = '__vz-ai-cursor-root';
    const STYLE_ID = '__vz-ai-cursor-style';
    const tx = ${x};
    const ty = ${y};
    const col = ${JSON.stringify(color)};
    const act = ${JSON.stringify(activity)};
    const clicking = ${clicking};
    const nextFrames = ${JSON.stringify(activeFrames)};
    const initialLetter = ${JSON.stringify(initialLetter)};

    let st = document.getElementById(STYLE_ID);
    if (!st) {
      try {
        st = document.createElement('style');
        st.id = STYLE_ID;
        st.textContent = ${JSON.stringify(cssRules)};
        (document.head || document.documentElement).appendChild(st);
      } catch {}
    }

    let root = document.getElementById(ROOT_ID);
    if (!root) {
      // 100% Trusted-Types & strict style-src CSP-safe DOM construction:
      // never uses innerHTML, and sets critical layout via CSSOM .style.* so
      // sites blocking <style> injection (Google, GitHub, YouTube, Discord) still render the live cursor at (tx, ty).
      root = document.createElement('div');
      root.id = ROOT_ID;
      root.setAttribute('aria-hidden', 'true');
      root.setAttribute('data-vz-overlay', '1');
      Object.assign(root.style, {
        position: 'fixed',
        left: '0px',
        top: '0px',
        width: '26px',
        height: '26px',
        zIndex: '2147483647',
        pointerEvents: 'none',
        overflow: 'visible',
        willChange: 'transform',
        margin: '0',
        padding: '0',
      });

      const rippleEl = document.createElement('div');
      rippleEl.className = '__vz-ripple';
      Object.assign(rippleEl.style, {
        position: 'absolute',
        left: '2px',
        top: '2px',
        width: '28px',
        height: '28px',
        borderRadius: '999px',
        opacity: '0',
        pointerEvents: 'none',
        boxSizing: 'border-box',
      });
      root.appendChild(rippleEl);

      const svgNS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNS, 'svg');
      svg.setAttribute('class', '__vz-pointer-svg');
      svg.setAttribute('width', '26');
      svg.setAttribute('height', '26');
      svg.setAttribute('viewBox', '0 0 24 24');
      Object.assign(svg.style, {
        display: 'block',
        position: 'absolute',
        left: '0px',
        top: '0px',
        width: '26px',
        height: '26px',
        overflow: 'visible',
        filter: 'drop-shadow(0 2px 6px rgba(0,0,0,0.52))',
        pointerEvents: 'none',
      });
      const path = document.createElementNS(svgNS, 'path');
      path.setAttribute('class', '__vz-arrow');
      path.setAttribute('d', 'M3.5 2.5 L19.5 11.5 L12.0 13.7 L9.0 21.0 Z');
      path.setAttribute('stroke', '#ffffff');
      path.setAttribute('stroke-width', '1.8');
      path.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(path);
      root.appendChild(svg);

      const av = document.createElement('div');
      av.className = '__vz-avatar';
      av.setAttribute('data-activity', act);
      Object.assign(av.style, {
        position: 'absolute',
        left: '18px',
        top: '20px',
        width: '48px',
        height: '48px',
        borderRadius: '999px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: '#ffffff',
        border: '2.5px solid ' + col,
        boxShadow: '0 8px 22px rgba(0,0,0,0.36), 0 0 0 1px rgba(15,23,42,0.14)',
        overflow: 'hidden',
        boxSizing: 'border-box',
        pointerEvents: 'none',
      });
      const orbit = document.createElement('div');
      orbit.className = '__vz-orbit-ring';
      Object.assign(orbit.style, {
        position: 'absolute',
        inset: '2px',
        borderRadius: '999px',
        pointerEvents: 'none',
      });
      av.appendChild(orbit);
      const img = document.createElement('img');
      img.className = '__vz-3d-frame';
      img.alt = '';
      Object.assign(img.style, {
        width: '100%',
        height: '100%',
        objectFit: 'cover',
        objectPosition: 'center 38%',
        transform: 'scale(1.12)',
        display: 'none',
        pointerEvents: 'none',
        borderRadius: '999px',
      });
      av.appendChild(img);
      const orb = document.createElement('span');
      orb.className = '__vz-fallback-orb';
      orb.textContent = initialLetter;
      Object.assign(orb.style, {
        fontFamily: 'system-ui,-apple-system,sans-serif',
        fontWeight: '700',
        fontSize: '18px',
        lineHeight: '1',
        color: '#0f172a',
        letterSpacing: '-0.02em',
      });
      av.appendChild(orb);
      root.appendChild(av);

      (document.documentElement || document.body).appendChild(root);
    } else if (!root.isConnected) {
      (document.documentElement || document.body).appendChild(root);
    }

    root.style.setProperty('--vz-c', col);
    const arrow = root.querySelector('.__vz-arrow');
    if (arrow) arrow.setAttribute('fill', col);

    const avatar = root.querySelector('.__vz-avatar');
    const parseColorLum = (raw) => {
      if (!raw || raw === 'transparent') return null;
      const m = raw.match(/rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:[,\\s/]+([\\d.]+))?/i);
      if (!m) return null;
      const a = m[4] === undefined ? 1 : Number(m[4]);
      if (!Number.isFinite(a) || a < 0.15) return null;
      const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    };
    const sampleSurface = (px, py) => {
      try {
        const vw = Math.max(1, window.innerWidth || 1);
        const vh = Math.max(1, window.innerHeight || 1);
        const radius = 28;
        const pts = [
          [px, py],
          [px - radius, py],
          [px + radius, py],
          [px, py - radius],
          [px, py + radius],
        ];
        const samples = [];
        for (let i = 0; i < pts.length; i++) {
          const sx = Math.max(0, Math.min(vw - 1, Math.round(pts[i][0])));
          const sy = Math.max(0, Math.min(vh - 1, Math.round(pts[i][1])));
          const stack = typeof document.elementsFromPoint === 'function' ? document.elementsFromPoint(sx, sy) : [];
          let found = null;
          for (let j = 0; j < stack.length; j++) {
            const el = stack[j];
            if (!el || el.id === ROOT_ID || el.id === '__vz-control-popup-host' || (el.closest && el.closest('#' + ROOT_ID + ', #__vz-control-popup-host'))) continue;
            let cur = el;
            while (cur && cur.nodeType === 1) {
              const lum = parseColorLum(window.getComputedStyle(cur).backgroundColor);
              if (lum !== null) { found = lum; break; }
              cur = cur.parentElement;
            }
            if (found !== null) break;
          }
          if (found !== null) samples.push(found);
        }
        if (samples.length === 0) {
          const rootBg = parseColorLum(window.getComputedStyle(document.body || document.documentElement).backgroundColor);
          if (rootBg !== null) return rootBg < 0.45 ? 'dark' : 'light';
          return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
        }
        const avg = samples.reduce((acc, v) => acc + v, 0) / samples.length;
        return avg < 0.45 ? 'dark' : 'light';
      } catch {
        return 'light';
      }
    };
    if (avatar) {
      avatar.style.borderColor = col;
      avatar.setAttribute('data-activity', act);
      avatar.setAttribute('data-surface', sampleSurface(tx, ty));
    }

    const w = window;
    if (!w.__vzCursorMotion) {
      const initX = Math.max(14, tx - 68);
      const initY = Math.max(14, ty - 42);
      w.__vzCursorMotion = {
        curX: initX,
        curY: initY,
        startX: initX,
        startY: initY,
        targetX: tx,
        targetY: ty,
        startTime: performance.now(),
        duration: 180,
        rafId: 0,
        frames: [],
        frameSig: '',
        frameIdx: 0,
        frameTimer: 0
      };
      root.style.transform = 'translate3d(' + initX + 'px,' + initY + 'px,0)';
    }

    const m = w.__vzCursorMotion;
    const imgEl = root.querySelector('.__vz-3d-frame');
    const orbEl = root.querySelector('.__vz-fallback-orb');
    const nextSig = Array.isArray(nextFrames) && nextFrames.length > 0 ? nextFrames[0].slice(0, 64) + ':' + nextFrames.length : '';
    if (nextFrames && nextFrames.length > 0 && imgEl) {
      if (m.frameSig !== nextSig) {
        m.frames = nextFrames;
        m.frameSig = nextSig;
        m.frameIdx = 0;
        imgEl.src = nextFrames[0];
      }
      imgEl.style.display = 'block';
      if (orbEl) orbEl.style.display = 'none';
      if (!m.frameTimer && nextFrames.length > 1) {
        m.frameTimer = window.setInterval(() => {
          const curRoot = document.getElementById(ROOT_ID);
          if (!curRoot) {
            window.clearInterval(m.frameTimer);
            m.frameTimer = 0;
            return;
          }
          const curImg = curRoot.querySelector('.__vz-3d-frame');
          if (!curImg || !m.frames || m.frames.length === 0) return;
          m.frameIdx = (m.frameIdx + 1) % m.frames.length;
          curImg.src = m.frames[m.frameIdx];
        }, 135);
      }
    } else if (imgEl && orbEl) {
      imgEl.style.display = 'none';
      orbEl.style.display = 'inline';
    }

    const dx = tx - m.curX;
    const dy = ty - m.curY;
    const dist = Math.hypot(dx, dy);
    if (dist >= 1.5 || m.targetX !== tx || m.targetY !== ty) {
      m.startX = m.curX;
      m.startY = m.curY;
      m.targetX = tx;
      m.targetY = ty;
      m.startTime = performance.now();
      m.duration = dist < 4 ? 0 : Math.min(180, Math.max(55, Math.round(48 + dist * 0.12)));
    }

    const step = (now) => {
      const liveRoot = document.getElementById(ROOT_ID);
      if (!liveRoot) {
        m.rafId = 0;
        return;
      }
      const elapsed = now - m.startTime;
      const t = m.duration <= 0 ? 1 : Math.min(1, elapsed / m.duration);
      const ease = 1 - Math.pow(1 - t, 3);
      const segDx = m.targetX - m.startX;
      const segDy = m.targetY - m.startY;
      const segDist = Math.hypot(segDx, segDy);
      const arc = segDist > 30 ? Math.sin(t * Math.PI) * Math.min(16, segDist * 0.05) : 0;
      const nx = segDist > 0 ? (-segDy / segDist) * arc : 0;
      const ny = segDist > 0 ? (segDx / segDist) * arc : 0;
      m.curX = m.startX + segDx * ease + nx;
      m.curY = m.startY + segDy * ease + ny;
      liveRoot.style.transform = 'translate3d(' + m.curX.toFixed(1) + 'px,' + m.curY.toFixed(1) + 'px,0)';
      if (t < 1) {
        m.rafId = requestAnimationFrame(step);
      } else {
        m.curX = m.targetX;
        m.curY = m.targetY;
        liveRoot.style.transform = 'translate3d(' + m.targetX + 'px,' + m.targetY + 'px,0)';
        m.rafId = 0;
      }
    };

    if (!m.rafId) {
      m.rafId = requestAnimationFrame(step);
    }

    const ripple = root.querySelector('.__vz-ripple');
    const pointerSvg = root.querySelector('.__vz-pointer-svg');
    if (clicking) {
      if (ripple) {
        ripple.style.border = '2.5px solid ' + col;
        if (typeof ripple.animate === 'function') {
          ripple.animate(
            [
              { transform: 'translate(-50%,-50%) scale(0.32)', opacity: 0.95 },
              { transform: 'translate(-50%,-50%) scale(2.4)', opacity: 0 },
            ],
            { duration: 420, easing: 'ease-out', fill: 'forwards' },
          );
        } else {
          ripple.style.animation = 'none';
          void ripple.offsetWidth;
          ripple.style.animation = '__vzRipple 420ms ease-out forwards';
        }
      }
      if (pointerSvg && typeof pointerSvg.animate === 'function') {
        pointerSvg.animate(
          [
            { transform: 'scale(1)' },
            { transform: 'scale(0.82)' },
            { transform: 'scale(1.06)' },
            { transform: 'scale(1)' },
          ],
          { duration: 240, easing: 'cubic-bezier(0.22,1,0.36,1)' },
        );
      }
    }
  })()`;
}

export function buildControlPopupScript(opts: ControlPopupScriptOptions): string {
  if (!opts.visible || opts.mode === "human") {
    return `(() => {
      const host = document.getElementById('__vz-control-popup-host');
      if (host) host.remove();
    })()`;
  }

  const color = opts.color || "#3b82f6";
  const companionName = (opts.companionName || "Companion").trim() || "Companion";
  const isAgent = opts.mode === "agent";
  const headerTitle = isAgent ? `Controlled by ${companionName}` : "Handed over to you";
  const statusText = opts.statusText || (isAgent ? "Working on task" : "Automation paused — your turn");
  const posJson = JSON.stringify(opts.pos ?? null);

  const shadowCss = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    @keyframes popEnter {
      from { opacity: 0; transform: translateY(-6px) scale(0.97); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    @keyframes statusGlow {
      0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--c) 45%, transparent); }
      50% { box-shadow: 0 0 0 5px color-mix(in srgb, var(--c) 0%, transparent); }
    }
    .shell {
      position: fixed;
      z-index: 2147483647;
      min-width: 296px;
      max-width: 420px;
      border-radius: 18px;
      padding: 3px;
      background: linear-gradient(145deg, color-mix(in srgb, var(--c) 82%, #1e293b), color-mix(in srgb, var(--c) 56%, #0f172a));
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.44), 0 0 0 1px rgba(255, 255, 255, 0.16);
      font-family: "Inter", "Segoe UI", system-ui, -apple-system, sans-serif;
      color: #f8fafc;
      user-select: none;
      animation: popEnter 180ms cubic-bezier(0.22, 1, 0.36, 1);
      backdrop-filter: blur(14px);
    }
    .hdr {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 4px 12px 6px;
      font-size: 11.5px;
      font-weight: 600;
      letter-spacing: 0.01em;
      color: rgba(255, 255, 255, 0.96);
      cursor: grab;
      position: relative;
    }
    .hdr.dragging { cursor: grabbing; }
    .grip {
      position: absolute;
      right: 10px;
      top: 50%;
      transform: translateY(-50%);
      opacity: 0.6;
      display: inline-flex;
      align-items: center;
    }
    .card {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 8px 10px 8px 12px;
      border-radius: 15px;
      background: rgba(15, 17, 23, 0.94);
      border: 1px solid rgba(255, 255, 255, 0.08);
    }
    .status-beacon {
      width: 9px;
      height: 9px;
      border-radius: 999px;
      flex-shrink: 0;
      background: var(--c);
      animation: statusGlow 1.8s ease-in-out infinite;
    }
    .status {
      flex: 1;
      min-width: 0;
      font-size: 12.5px;
      font-weight: 500;
      color: #e2e8f0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .btn {
      appearance: none;
      border: none;
      border-radius: 999px;
      padding: 6px 12px;
      font-size: 12px;
      font-weight: 600;
      font-family: inherit;
      cursor: pointer;
      transition: transform 120ms ease, filter 120ms ease, opacity 120ms ease;
    }
    .btn:hover { filter: brightness(1.06); transform: translateY(-0.5px); }
    .btn:active { transform: translateY(0.5px) scale(0.98); }
    .btn-takeover {
      background: #ffffff;
      color: #0f172a;
    }
    .btn-handback {
      background: var(--c);
      color: #ffffff;
    }
    .btn-stop {
      background: #ef4444;
      color: #ffffff;
    }
  `.replace(/\s+/g, " ").trim();

  const innerMarkup = `
    <style>${shadowCss}</style>
    <div class="shell" part="shell">
      <div class="hdr" part="drag-handle" title="Drag to reposition">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M4 3 L19 11.5 L11.8 13.6 L9 20.5 Z"/>
        </svg>
        <span class="hdr-label"></span>
        <span class="grip" aria-hidden="true">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
            <circle cx="5" cy="4" r="1.2"/><circle cx="11" cy="4" r="1.2"/>
            <circle cx="5" cy="8" r="1.2"/><circle cx="11" cy="8" r="1.2"/>
            <circle cx="5" cy="12" r="1.2"/><circle cx="11" cy="12" r="1.2"/>
          </svg>
        </span>
      </div>
      <div class="card">
        <span class="status-beacon" aria-hidden="true"></span>
        <div class="status"></div>
        <div class="actions">
          <button type="button" class="btn btn-primary"></button>
          <button type="button" class="btn btn-stop">Stop</button>
        </div>
      </div>
    </div>
  `.replace(/\s+/g, " ").trim();

  return `(() => {
    const HOST_ID = '__vz-control-popup-host';
    const col = ${JSON.stringify(color)};
    const isAgent = ${isAgent};
    const headerTitle = ${JSON.stringify(headerTitle)};
    const statusText = ${JSON.stringify(statusText)};
    const savedPos = ${posJson};

    const sendAction = (payload) => {
      if (typeof globalThis.__vzOverlayAction === 'function') {
        try { globalThis.__vzOverlayAction(JSON.stringify(payload)); } catch {}
      }
    };

    let host = document.getElementById(HOST_ID);
    let shadow = host ? host.__vzShadow : null;
    if (!host) {
      host = document.createElement('div');
      host.id = HOST_ID;
      shadow = host.attachShadow({ mode: 'closed' });
      host.__vzShadow = shadow;
      shadow.innerHTML = ${JSON.stringify(innerMarkup)};
      (document.body || document.documentElement).appendChild(host);

      const shell = shadow.querySelector('.shell');
      const hdr = shadow.querySelector('.hdr');
      const primaryBtn = shadow.querySelector('.btn-primary');
      const stopBtn = shadow.querySelector('.btn-stop');

      primaryBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const act = primaryBtn.getAttribute('data-action');
        if (act) sendAction({ type: act });
      });
      stopBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        sendAction({ type: 'stop' });
      });

      let dragState = null;
      hdr.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const rect = shell.getBoundingClientRect();
        dragState = {
          offsetX: e.clientX - rect.left,
          offsetY: e.clientY - rect.top
        };
        hdr.classList.add('dragging');
        const onMove = (ev) => {
          if (!dragState) return;
          const maxX = Math.max(8, window.innerWidth - shell.offsetWidth - 8);
          const maxY = Math.max(8, window.innerHeight - shell.offsetHeight - 8);
          const nx = Math.max(8, Math.min(maxX, Math.round(ev.clientX - dragState.offsetX)));
          const ny = Math.max(8, Math.min(maxY, Math.round(ev.clientY - dragState.offsetY)));
          shell.style.left = nx + 'px';
          shell.style.top = ny + 'px';
          shell.style.transform = 'none';
          host.__vzDragged = { x: nx, y: ny };
        };
        const onUp = () => {
          hdr.classList.remove('dragging');
          window.removeEventListener('pointermove', onMove, true);
          window.removeEventListener('pointerup', onUp, true);
          if (dragState && host.__vzDragged) {
            sendAction({ type: 'drag', x: host.__vzDragged.x, y: host.__vzDragged.y });
          }
          dragState = null;
        };
        window.addEventListener('pointermove', onMove, true);
        window.addEventListener('pointerup', onUp, true);
      });
    }

    const shell = shadow.querySelector('.shell');
    const hdrLabel = shadow.querySelector('.hdr-label');
    const statusEl = shadow.querySelector('.status');
    const primaryBtn = shadow.querySelector('.btn-primary');

    shell.style.setProperty('--c', col);
    hdrLabel.textContent = headerTitle;
    statusEl.textContent = statusText;
    primaryBtn.textContent = isAgent ? 'Take over' : 'Hand back';
    primaryBtn.setAttribute('data-action', isAgent ? 'take-over' : 'hand-back');
    primaryBtn.className = 'btn btn-primary ' + (isAgent ? 'btn-takeover' : 'btn-handback');

    if (!host.__vzDragged) {
      if (savedPos && typeof savedPos.x === 'number' && typeof savedPos.y === 'number') {
        const maxX = Math.max(8, window.innerWidth - 340);
        const maxY = Math.max(8, window.innerHeight - 90);
        shell.style.left = Math.max(8, Math.min(maxX, savedPos.x)) + 'px';
        shell.style.top = Math.max(8, Math.min(maxY, savedPos.y)) + 'px';
        shell.style.transform = 'none';
      } else {
        shell.style.left = '50%';
        shell.style.top = '12px';
        shell.style.transform = 'translateX(-50%)';
      }
    }
    host.setAttribute('aria-hidden', 'true');
  })()`;
}
