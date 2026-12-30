import React, { useEffect, useRef, useState } from "react";
import * as THREE from "three";

export interface SampledParticle {
  nx: number;
  ny: number;
  z: number;
  r: number;
  g: number;
  b: number;
  lum: number;
  size: number;
  phase: number;
}

/**
 * Sample luminous non-transparent pixels from an RGBA buffer into 3D depth-layered points.
 * Uses adaptive grid striding so the WebGL point cloud stays crisp and fluid at high FPS.
 */
export function sampleParticlesFromRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  maxParticles = 5200
): SampledParticle[] {
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) return [];

  const litOffsets: number[] = [];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const a = rgba[idx + 3];
      if (a <= 36) continue;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const lum = Math.max(r, g, b);
      if (lum > 28) {
        litOffsets.push(y * width + x);
      }
    }
  }

  if (litOffsets.length === 0) return [];

  const stride = Math.max(1, Math.ceil(litOffsets.length / maxParticles));
  const out: SampledParticle[] = [];

  for (let i = 0; i < litOffsets.length; i += stride) {
    const pixelIndex = litOffsets[i];
    const x = pixelIndex % width;
    const y = Math.floor(pixelIndex / width);
    const idx = pixelIndex * 4;
    const r = rgba[idx];
    const g = rgba[idx + 1];
    const b = rgba[idx + 2];
    const a = rgba[idx + 3] / 255;
    const lumNorm = (0.299 * r + 0.587 * g + 0.114 * b) / 255;

    // Deterministic pseudo-random per pixel so 3D depth stratification stays consistent across reloads.
    const hash = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
    const rand = hash - Math.floor(hash);
    const hash2 = Math.sin(x * 39.346 + y * 11.135) * 24634.6345;
    const rand2 = hash2 - Math.floor(hash2);

    // Depth factor in [0.45, 1.35] (tested) weighted by pixel luminance for 3D volumetric relief.
    const z = Number((0.45 + 0.58 * lumNorm + 0.32 * rand).toFixed(3));
    const size = Number((2.3 + 2.9 * Math.pow(lumNorm, 0.78) + 1.05 * rand2).toFixed(2));

    out.push({
      nx: x / width,
      ny: y / height,
      z,
      r: Math.min(255, Math.round(r * (0.9 + 0.25 * a))),
      g: Math.min(255, Math.round(g * (0.92 + 0.2 * a))),
      b: Math.min(255, Math.round(b * (0.9 + 0.25 * a))),
      lum: lumNorm,
      size,
      phase: rand * Math.PI * 2
    });
  }

  return out;
}

export interface SearchWrapLayout {
  logoWidth: number;
  logoHeight: number;
  searchLeft: number;
  searchTop: number;
  searchWidth: number;
  searchHeight: number;
  cornerRadius?: number;
  trailStartNormX?: number;
  trailStartNormY?: number;
}

export const SEARCH_TRAIL_PARTICLE_COUNT = 280;
export const SEARCH_WRAP_PARTICLE_COUNT = 920;

function detHash(seedA: number, seedB: number): number {
  const h = Math.sin(seedA * 17.31 + seedB * 43.17) * 43758.5453;
  return h - Math.floor(h);
}

/**
 * Generate the tapered particle flourish descending from lowercase "a"'s right-side stem
 * down into a slim, crisp particle perimeter wrapping the homepage search bar.
 */
export function buildSearchWrapParticles(layout: SearchWrapLayout): SampledParticle[] {
  const {
    logoWidth,
    logoHeight,
    searchLeft,
    searchTop,
    searchWidth,
    searchHeight,
    cornerRadius = 13,
    trailStartNormX = 0.6243,
    trailStartNormY = 0.7188
  } = layout;
  if (logoWidth < 40 || logoHeight < 20 || searchWidth < 40 || searchHeight < 20) {
    return [];
  }

  const out: SampledParticle[] = [];
  const ax = logoWidth * trailStartNormX;
  const ay = logoHeight * trailStartNormY;
  const sy = Math.max(ay + 12, searchTop);
  const r = Math.min(cornerRadius, searchWidth * 0.25, searchHeight * 0.48);
  const entryX = Math.min(
    searchLeft + searchWidth - r - 12,
    ax + Math.max(18, logoWidth * 0.028)
  );

  const cubic = (t: number, p0: number, p1: number, p2: number, p3: number): number => {
    const u = 1 - t;
    return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
  };

  for (let k = 0; k < SEARCH_TRAIL_PARTICLE_COUNT; k += 1) {
    const t = k / Math.max(1, SEARCH_TRAIL_PARTICLE_COUNT - 1);
    const bx = cubic(t, ax, ax - 5, ax + 4, entryX);
    const by = cubic(t, ay, ay + (sy - ay) * 0.46, sy, sy);
    // Thicker exiting lowercase "a", tapering smoothly into the thin perimeter line.
    const spread = (1 - Math.pow(t, 0.55)) * 9.5 + 1.15;
    const hA = detHash(k + 1, 1.9);
    const hB = detHash(k + 1, 7.3);
    const hC = detHash(k + 1, 13.7);
    const ang = hA * Math.PI * 2;
    const rad = Math.sqrt(hB) * spread;
    const px = bx + Math.cos(ang) * rad;
    const py = by + Math.sin(ang) * rad * 0.55;
    const lumNorm =
      hC < 0.18
        ? 0.84 + 0.12 * hA
        : (1 - t) * (0.42 + 0.24 * hC) + t * (0.34 + 0.24 * hC);
    const size = Number(((1 - Math.pow(t, 0.65)) * 2.1 + 1.45 + hC * 0.7).toFixed(2));
    const lumByte = Math.min(255, Math.round(lumNorm * 255));

    out.push({
      nx: px / logoWidth,
      ny: py / logoHeight,
      z: Number((0.72 + lumNorm * 0.24 + hB * 0.08).toFixed(3)),
      r: lumByte,
      g: lumByte,
      b: lumByte,
      lum: lumNorm,
      size,
      phase: hA * Math.PI * 2
    });
  }

  const straightW = Math.max(0, searchWidth - 2 * r);
  const straightH = Math.max(0, searchHeight - 2 * r);
  const cornerLen = Math.PI * 0.5 * r;
  const perim = Math.max(1, 2 * straightW + 2 * straightH + 4 * cornerLen);

  const pointOnRect = (d: number): [number, number] => {
    let rem = ((d % perim) + perim) % perim;
    if (rem < straightW) return [searchLeft + r + rem, searchTop];
    rem -= straightW;
    if (rem < cornerLen) {
      const a = -Math.PI / 2 + (rem / cornerLen) * (Math.PI / 2);
      return [searchLeft + searchWidth - r + Math.cos(a) * r, searchTop + r + Math.sin(a) * r];
    }
    rem -= cornerLen;
    if (rem < straightH) return [searchLeft + searchWidth, searchTop + r + rem];
    rem -= straightH;
    if (rem < cornerLen) {
      const a = (rem / cornerLen) * (Math.PI / 2);
      return [
        searchLeft + searchWidth - r + Math.cos(a) * r,
        searchTop + searchHeight - r + Math.sin(a) * r
      ];
    }
    rem -= cornerLen;
    if (rem < straightW) return [searchLeft + searchWidth - r - rem, searchTop + searchHeight];
    rem -= straightW;
    if (rem < cornerLen) {
      const a = Math.PI / 2 + (rem / cornerLen) * (Math.PI / 2);
      return [searchLeft + r + Math.cos(a) * r, searchTop + searchHeight - r + Math.sin(a) * r];
    }
    rem -= cornerLen;
    if (rem < straightH) return [searchLeft, searchTop + searchHeight - r - rem];
    rem -= straightH;
    const a = Math.PI + (rem / cornerLen) * (Math.PI / 2);
    return [searchLeft + r + Math.cos(a) * r, searchTop + r + Math.sin(a) * r];
  };

  for (let k = 0; k < SEARCH_WRAP_PARTICLE_COUNT; k += 1) {
    const dist = (k / SEARCH_WRAP_PARTICLE_COUNT) * perim;
    const [rx, ry] = pointOnRect(dist);
    const hA = detHash(k + 501, 4.1);
    const hB = detHash(k + 501, 9.7);
    const jitter = (hA - 0.5) * 2.1;
    const px = rx + Math.cos(hB * Math.PI * 2) * jitter;
    const py = ry + Math.sin(hB * Math.PI * 2) * jitter;
    const lumNorm = hB < 0.18 ? 0.84 + 0.12 * hA : 0.36 + 0.26 * hA;
    const size = Number((1.4 + hA * 1.05).toFixed(2));
    const lumByte = Math.min(255, Math.round(lumNorm * 255));

    out.push({
      nx: px / logoWidth,
      ny: py / logoHeight,
      z: Number((0.81 + lumNorm * 0.1).toFixed(3)),
      r: lumByte,
      g: lumByte,
      b: lumByte,
      lum: lumNorm,
      size,
      phase: hA * Math.PI * 2
    });
  }

  return out;
}

const VERTEX_SHADER = `
  attribute float aSize;
  attribute float aEnergy;
  attribute float aPhase;
  attribute float aNormX;
  attribute vec3 aColor;
  uniform float uPixelRatio;
  uniform float uCamDist;
  uniform float uIsLight;
  varying vec3 vColor;
  varying float vEnergy;
  varying float vPhase;
  varying float vNormX;

  void main() {
    vColor = aColor;
    vEnergy = aEnergy;
    vPhase = aPhase;
    vNormX = aNormX;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    float perspective = uCamDist / max(90.0, -mvPosition.z);
    float themeScale = 1.0 + uIsLight * 0.44;
    gl_PointSize = clamp(aSize * themeScale * uPixelRatio * perspective * (0.94 + aEnergy * 0.32), 1.3, 24.0);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const FRAGMENT_SHADER = `
  uniform vec3 uAccentColor;
  uniform vec3 uSecondaryColor;
  uniform float uIsLight;
  varying vec3 vColor;
  varying float vEnergy;
  varying float vPhase;
  varying float vNormX;

  void main() {
    vec2 uv = gl_PointCoord - vec2(0.5);
    float d = length(uv);
    if (d > 0.5) discard;

    // Sharp discrete circular dots without additive washout between white & theme colors.
    float dotMask = smoothstep(0.50, 0.30, d);
    float luma = clamp(dot(vColor, vec3(0.299, 0.587, 0.114)), 0.0, 1.0);
    float bodyRamp = smoothstep(0.10, 0.72, luma);
    float isWhiteOutliner = smoothstep(0.75, 0.82, luma);

    if (uIsLight > 0.5) {
      // High-contrast rich jewel shading for light backgrounds: deep vibrant accent contour + saturated body + clean pearl highlights (no charcoal soot).
      vec3 deepJewel = uAccentColor * (0.64 + 0.36 * bodyRamp);
      vec3 contourRich = mix(uAccentColor * 0.42, uSecondaryColor * 0.48, 0.24);
      vec3 sheenHighlight = mix(uAccentColor * 0.92, vec3(1.0, 1.0, 1.0), 0.34);
      float shineSplit = smoothstep(0.35, 0.85, 0.5 + 0.5 * sin(vPhase * 3.1 + vNormX * 6.0));
      vec3 accentVariant = mix(contourRich, sheenHighlight, shineSplit * 0.42);
      vec3 finalCol = mix(deepJewel, accentVariant, isWhiteOutliner);
      float hoverLift = vEnergy * 0.16 * (1.0 - isWhiteOutliner);
      finalCol = mix(finalCol, uAccentColor * 1.12, hoverLift);
      float alpha = clamp(dotMask * mix(0.86 + 0.12 * bodyRamp, 0.97, isWhiteOutliner), 0.0, 1.0);
      gl_FragColor = vec4(finalCol, alpha);
    } else {
      // Pure saturated theme accent dots (no secondary-hue bleed or milky white centers)
      // strictly separated from crisp pure white outliner/highlight dots.
      vec3 pureTheme = uAccentColor * (0.68 + 0.52 * bodyRamp);
      pureTheme += uAccentColor * (vEnergy * 0.18);
      vec3 finalCol = mix(pureTheme, vec3(1.0, 1.0, 1.0), isWhiteOutliner);
      float alpha = clamp(
        dotMask * mix(0.78 + 0.22 * bodyRamp + vEnergy * 0.12, 0.98, isWhiteOutliner),
        0.0,
        1.0
      );
      gl_FragColor = vec4(finalCol, alpha);
    }
  }
`;

const FIELD_FOV_DEG = 38;
const BLEED_X = 140;
const BASE_BLEED_Y = 100;

export const ParticleWordmark: React.FC<{
  src: string;
  alt?: string;
  accentHex?: string;
  secondaryHex?: string;
  theme?: "dark" | "light";
  wrapTargetRef?: React.RefObject<HTMLDivElement | null>;
}> = ({
  src,
  alt = "Vizzard",
  accentHex = "#10b981",
  secondaryHex = "#38bdf8",
  theme = "dark",
  wrapTargetRef
}) => {
  const wrapRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const materialRef = useRef<THREE.ShaderMaterial | null>(null);
  const accentRef = useRef(accentHex);
  const secondaryRef = useRef(secondaryHex);
  const themeRef = useRef(theme);
  const [webglReady, setWebglReady] = useState(false);

  accentRef.current = accentHex;
  secondaryRef.current = secondaryHex;
  themeRef.current = theme;

  useEffect(() => {
    const mat = materialRef.current;
    if (!mat) return;
    try {
      (mat.uniforms.uAccentColor.value as THREE.Color).set(accentHex);
    } catch {
      // Keep existing uniform on malformed color
    }
    try {
      (mat.uniforms.uSecondaryColor.value as THREE.Color).set(secondaryHex);
    } catch {
      // Keep existing uniform on malformed color
    }
    const isLight = theme === "light";
    mat.uniforms.uIsLight.value = isLight ? 1 : 0;
    if (mat.blending !== THREE.NormalBlending) {
      mat.blending = THREE.NormalBlending;
      mat.needsUpdate = true;
    }
  }, [accentHex, secondaryHex, theme]);

  useEffect(() => {
    const wrap = wrapRef.current;
    const host = hostRef.current;
    if (!wrap || !host) return;

    let cancelled = false;
    let rafId = 0;
    let initializedParticles = false;
    let contextLostListener: ((e: Event) => void) | null = null;
    let visibilityListener: (() => void) | null = null;
    let renderer: THREE.WebGLRenderer | null = null;
    let geometry: THREE.BufferGeometry | null = null;
    let material: THREE.ShaderMaterial | null = null;
    let resizeObserver: ResizeObserver | null = null;

    let wordmarkCount = 0;
    let trailCount = 0;
    let count = 0;
    let wrapOffset = 0;
    let wrapCount = 0;
    let trailAnchorX = 0.6243;
    let trailAnchorY = 0.7188;
    let boxW = Math.max(320, wrap.clientWidth || 680);
    let boxH = Math.max(100, wrap.clientHeight || 200);
    let bleedY = BASE_BLEED_Y;
    let wrapExtendBottom = 0;
    let canvasW = boxW + BLEED_X * 2;
    let canvasH = boxH + bleedY * 2;
    let camDist = (canvasH * 0.5) / Math.tan(THREE.MathUtils.degToRad(FIELD_FOV_DEG * 0.5));
    let normXAttr: THREE.BufferAttribute | null = null;
    let wrapGeometry: THREE.BufferGeometry | null = null;
    let wrapPosAttr: THREE.BufferAttribute | null = null;
    let wrapPosArr = new Float32Array(0);
    let wrapNormX = new Float32Array(0);
    let wrapNormY = new Float32Array(0);
    let wrapNormXAttr: THREE.BufferAttribute | null = null;

    // Typed physics arrays populated after decoding the wordmark PNG.
    let homeX = new Float32Array(0);
    let homeY = new Float32Array(0);
    let homeZ = new Float32Array(0);
    let posArr = new Float32Array(0);
    let velX = new Float32Array(0);
    let velY = new Float32Array(0);
    let velZ = new Float32Array(0);
    let energyArr = new Float32Array(0);
    let zDepthArr = new Float32Array(0);
    let phaseArr = new Float32Array(0);
    let normX = new Float32Array(0);
    let normY = new Float32Array(0);

    const pointer = {
      active: false,
      x: 0,
      y: 0,
      lastX: 0,
      lastY: 0,
      speed: 0,
      ndcX: 0,
      ndcY: 0
    };

    try {
      renderer = new THREE.WebGLRenderer({
        alpha: true,
        antialias: true,
        powerPreference: "default"
      });
    } catch {
      try {
        renderer = new THREE.WebGLRenderer({
          alpha: true,
          antialias: false
        });
      } catch {
        return;
      }
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    renderer.setPixelRatio(dpr);
    renderer.setClearColor(0x000000, 0);
    renderer.setSize(canvasW, canvasH, false);
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = "100%";
    renderer.domElement.style.display = "block";
    const onContextLost = (ev: Event) => {
      ev.preventDefault();
    };
    contextLostListener = onContextLost;
    renderer.domElement.addEventListener("webglcontextlost", onContextLost);
    host.replaceChildren(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(FIELD_FOV_DEG, canvasW / canvasH, 1, 4000);
    camera.position.set(0, 0, camDist);

    const cloudGroup = new THREE.Group();
    scene.add(cloudGroup);

    const recomputeHomePositions = (logoRect?: DOMRect) => {
      const lr = logoRect ?? wrap.getBoundingClientRect();
      const targetEl = wrapTargetRef?.current;
      if ((trailCount > 0 || wrapCount > 0) && targetEl && lr.width >= 40 && lr.height >= 20) {
        const sr = targetEl.getBoundingClientRect();
        if (sr.width >= 40 && sr.height >= 20) {
          const allWrap = buildSearchWrapParticles({
            logoWidth: lr.width,
            logoHeight: lr.height,
            searchLeft: sr.left - lr.left,
            searchTop: sr.top - lr.top,
            searchWidth: sr.width,
            searchHeight: sr.height,
            trailStartNormX: trailAnchorX,
            trailStartNormY: trailAnchorY
          });
          const tLim = Math.min(trailCount, allWrap.length);
          for (let k = 0; k < tLim; k += 1) {
            const idx = wordmarkCount + k;
            normX[idx] = allWrap[k].nx;
            normY[idx] = allWrap[k].ny;
          }
          if (normXAttr) normXAttr.needsUpdate = true;

          const wLim = Math.min(wrapCount, Math.max(0, allWrap.length - wrapOffset));
          for (let k = 0; k < wLim; k += 1) {
            const src = allWrap[wrapOffset + k];
            wrapNormX[k] = src.nx;
            wrapNormY[k] = src.ny;
            wrapPosArr[k * 3] = (src.nx - 0.5) * boxW;
            wrapPosArr[k * 3 + 1] = (0.5 - src.ny) * boxH;
            wrapPosArr[k * 3 + 2] = 0;
          }
          if (wrapPosAttr) wrapPosAttr.needsUpdate = true;
          if (wrapNormXAttr) wrapNormXAttr.needsUpdate = true;
        }
      }

      if (count === 0) return;
      for (let i = 0; i < count; i += 1) {
        const isTrail = i >= wordmarkCount;
        const hx = (normX[i] - 0.5) * boxW;
        const hy = (0.5 - normY[i]) * boxH;
        const hz = (zDepthArr[i] - 0.85) * (isTrail ? 22 : 64);
        homeX[i] = hx;
        homeY[i] = hy;
        homeZ[i] = hz;
      }
    };

    const syncMetrics = () => {
      const rect = wrap.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 20) return;
      boxW = rect.width;
      boxH = rect.height;

      let neededBleedY = BASE_BLEED_Y;
      wrapExtendBottom = 0;
      const targetEl = wrapTargetRef?.current;
      if (targetEl) {
        const sr = targetEl.getBoundingClientRect();
        if (sr.width >= 40 && sr.height >= 20) {
          wrapExtendBottom = Math.max(0, Math.ceil(sr.bottom - rect.bottom));
          neededBleedY = Math.max(BASE_BLEED_Y, wrapExtendBottom + 56);
        }
      }
      bleedY = neededBleedY;
      host.style.top = `-${bleedY}px`;
      host.style.height = `${boxH + bleedY * 2}px`;

      canvasW = boxW + BLEED_X * 2;
      canvasH = boxH + bleedY * 2;
      camDist = (canvasH * 0.5) / Math.tan(THREE.MathUtils.degToRad(FIELD_FOV_DEG * 0.5));

      camera.aspect = canvasW / canvasH;
      camera.position.z = camDist;
      camera.updateProjectionMatrix();
      renderer?.setSize(canvasW, canvasH, false);
      if (material) {
        material.uniforms.uCamDist.value = camDist;
      }
      recomputeHomePositions(rect);
    };

    const onPointerMove = (e: PointerEvent) => {
      const rect = wrap.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const cx = rect.left + rect.width * 0.5;
      const cy = rect.top + rect.height * 0.5;
      const wx = e.clientX - cx;
      const wy = -(e.clientY - cy);

      const insideField = Math.abs(wx) <= rect.width * 0.62 && Math.abs(wy) <= rect.height * 0.78;

      if (insideField) {
        const dx = pointer.active ? wx - pointer.x : 0;
        const dy = pointer.active ? wy - pointer.y : 0;
        pointer.speed = Math.min(48, Math.hypot(dx, dy));
        pointer.lastX = pointer.x;
        pointer.lastY = pointer.y;
        pointer.x = wx;
        pointer.y = wy;
        pointer.active = true;
      } else {
        pointer.active = false;
        pointer.speed = 0;
      }

      pointer.ndcX = THREE.MathUtils.clamp((e.clientX - cx) / (window.innerWidth * 0.5), -1, 1);
      pointer.ndcY = THREE.MathUtils.clamp((e.clientY - cy) / (window.innerHeight * 0.5), -1, 1);
    };

    const onPointerLeave = () => {
      pointer.active = false;
      pointer.speed = 0;
      pointer.ndcX = 0;
      pointer.ndcY = 0;
    };

    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("pointerleave", onPointerLeave);
    window.addEventListener("blur", onPointerLeave);

    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(syncMetrics);
      resizeObserver.observe(wrap);
      if (wrapTargetRef?.current) {
        resizeObserver.observe(wrapTargetRef.current);
      }
    }
    window.addEventListener("resize", syncMetrics, { passive: true });

    const img = new Image();
    img.crossOrigin = "anonymous";

    const initParticlesFromImage = () => {
      if (cancelled || !renderer || initializedParticles) return;
      initializedParticles = true;
      const sampleW = 400;
      const sampleH = Math.max(54, Math.round((img.height / Math.max(1, img.width)) * sampleW));
      const off = document.createElement("canvas");
      off.width = sampleW;
      off.height = sampleH;
      const octx = off.getContext("2d");
      if (!octx) return;

      octx.drawImage(img, 0, 0, sampleW, sampleH);
      const imageData = octx.getImageData(0, 0, sampleW, sampleH);
      const pix = imageData.data;
      const wordmarkSampled = sampleParticlesFromRgba(pix, sampleW, sampleH, 6800);
      if (wordmarkSampled.length === 0) return;

      // Measure actual opaque ink horizontal bounds so italic wordmark sits visually dead-center & larger.
      let minX = sampleW;
      let maxX = 0;
      for (let y = 0; y < sampleH; y += 1) {
        for (let x = 0; x < sampleW; x += 1) {
          if (pix[(y * sampleW + x) * 4 + 3] > 36) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
          }
        }
      }
      const inkCenterNorm = ((minX + maxX) * 0.5) / sampleW;
      const inkSpanNorm = Math.max(0.2, (maxX - minX) / sampleW);
      // Stretch horizontally to cleanly fill full search bar width with balanced inter-letter breathing room.
      const expandScaleX = 0.96 / inkSpanNorm;
      const expandScaleY = 1.07;
      const opticalCenterX = 0.496;
      const transformNormX = (nx: number) => opticalCenterX + (nx - inkCenterNorm) * expandScaleX;
      const transformNormY = (ny: number) => 0.5 + (ny - 0.5) * expandScaleY;
      trailAnchorX = transformNormX(0.624);
      trailAnchorY = transformNormY(0.704);

      // Pure theme color letters with crisp white outside outliners AND subtle inner white ridge sparkles.
      const isOpaqueAt = (px: number, py: number): boolean =>
        px >= 0 &&
        px < sampleW &&
        py >= 0 &&
        py < sampleH &&
        pix[(py * sampleW + px) * 4 + 3] > 110;

      for (let i = 0; i < wordmarkSampled.length; i += 1) {
        const p = wordmarkSampled[i];
        const px = Math.round(p.nx * sampleW);
        const py = Math.round(p.ny * sampleH);
        const rawNx = p.nx;
        const rawNy = p.ny;
        const deepInside =
          isOpaqueAt(px - 3, py) &&
          isOpaqueAt(px + 3, py) &&
          isOpaqueAt(px, py - 3) &&
          isOpaqueAt(px, py + 3);
        const nearATrail = Math.abs(rawNx - 0.624) < 0.018 && rawNy > 0.67;
        const nearEdge = !deepInside && !nearATrail;

        const randA = detHash(i + 1, px * 0.73 + 1.1);
        const randB = detHash(i + 1, py * 1.17 + 3.7);
        const randC = detHash(i + 1, px * 0.41 + py * 0.93);

        const spreadPx = nearEdge ? 2.0 : 2.7;
        let outX = 0;
        let outY = 0;
        if (nearEdge) {
          if (!isOpaqueAt(px - 2, py)) outX -= 1.2;
          if (!isOpaqueAt(px + 2, py)) outX += 1.2;
          if (!isOpaqueAt(px, py - 2)) outY -= 1.2;
          if (!isOpaqueAt(px, py + 2)) outY += 1.2;
        }
        p.nx = transformNormX((px + outX + (randA - 0.5) * spreadPx) / sampleW);
        p.ny = transformNormY((py + outY + (randB - 0.5) * spreadPx * 0.85) / sampleH);

        const isWhite = nearEdge ? randC < 0.58 : !nearATrail && randC < 0.24;
        const lumNorm = isWhite
          ? 0.86 + 0.13 * randA
          : nearEdge
            ? 0.36 + 0.26 * randB
            : 0.42 + 0.3 * randB;
        const lumByte = Math.round(lumNorm * 255);
        p.r = lumByte;
        p.g = lumByte;
        p.b = lumByte;
        p.lum = lumNorm;
        p.size = Number(
          (isWhite
            ? nearEdge
              ? 1.9 + 0.95 * randB
              : 1.85 + 1.15 * randB
            : 1.85 + 1.55 * randB
          ).toFixed(2)
        );
      }

      // Soft outer letter-halo mist + wide ambient backdrop scatter so Vizzard blends naturally into the canvas.
      const baseLen = wordmarkSampled.length;
      const haloCount = 240;
      for (let h = 0; h < haloCount; h += 1) {
        const srcIdx = Math.floor(detHash(h + 91, 3.3) * baseLen);
        const base = wordmarkSampled[srcIdx];
        const ang = detHash(h + 91, 7.9) * Math.PI * 2;
        const rad = 0.012 + Math.pow(detHash(h + 91, 11.7), 0.8) * 0.038;
        const rBright = detHash(h + 91, 17.1);
        const lumNorm = rBright < 0.14 ? 0.84 + 0.12 * rBright : 0.26 + 0.28 * rBright;
        const lumByte = Math.round(lumNorm * 255);
        wordmarkSampled.push({
          nx: base.nx + Math.cos(ang) * rad,
          ny: base.ny + Math.sin(ang) * rad * 1.4,
          z: Number((0.45 + detHash(h + 91, 23.3) * 0.85).toFixed(3)),
          r: lumByte,
          g: lumByte,
          b: lumByte,
          lum: lumNorm,
          size: Number((1.05 + rBright * 0.8).toFixed(2)),
          phase: detHash(h + 91, 29.9) * Math.PI * 2
        });
      }

      const ambientCount = 340;
      for (let a = 0; a < ambientCount; a += 1) {
        const r1 = detHash(a + 701, 2.7);
        const r2 = detHash(a + 701, 6.1);
        const r3 = detHash(a + 701, 13.3);
        const r4 = detHash(a + 701, 19.7);
        // Slightly denser near center backdrop, fading cleanly outward past edges.
        const sx = (r1 - 0.5) * 2;
        const sy = (r2 - 0.5) * 2;
        const nx = 0.5 + Math.sign(sx) * Math.pow(Math.abs(sx), 0.72) * 0.62;
        const ny = 0.44 + Math.sign(sy) * Math.pow(Math.abs(sy), 0.75) * 0.68;
        const lumNorm = r3 < 0.12 ? 0.85 + 0.11 * r4 : 0.22 + 0.3 * r4;
        const lumByte = Math.round(lumNorm * 255);
        wordmarkSampled.push({
          nx,
          ny,
          z: Number((0.35 + r4 * 1.1).toFixed(3)),
          r: lumByte,
          g: lumByte,
          b: lumByte,
          lum: lumNorm,
          size: Number((0.95 + r3 * 0.85).toFixed(2)),
          phase: r4 * Math.PI * 2
        });
      }

      wordmarkCount = wordmarkSampled.length;
      let extraSampled: SampledParticle[] = [];
      const targetEl = wrapTargetRef?.current;
      if (targetEl) {
        const lr = wrap.getBoundingClientRect();
        const sr = targetEl.getBoundingClientRect();
        if (lr.width >= 40 && lr.height >= 20 && sr.width >= 40 && sr.height >= 20) {
          extraSampled = buildSearchWrapParticles({
            logoWidth: lr.width,
            logoHeight: lr.height,
            searchLeft: sr.left - lr.left,
            searchTop: sr.top - lr.top,
            searchWidth: sr.width,
            searchHeight: sr.height,
            trailStartNormX: trailAnchorX,
            trailStartNormY: trailAnchorY
          });
        }
      }

      const trailSlice = extraSampled.slice(0, SEARCH_TRAIL_PARTICLE_COUNT);
      const wrapSlice = extraSampled.slice(SEARCH_TRAIL_PARTICLE_COUNT);
      trailCount = trailSlice.length;
      wrapOffset = trailCount;
      wrapCount = wrapSlice.length;

      const sampled = wordmarkSampled.concat(trailSlice);
      count = sampled.length;
      homeX = new Float32Array(count);
      homeY = new Float32Array(count);
      homeZ = new Float32Array(count);
      posArr = new Float32Array(count * 3);
      velX = new Float32Array(count);
      velY = new Float32Array(count);
      velZ = new Float32Array(count);
      energyArr = new Float32Array(count);
      zDepthArr = new Float32Array(count);
      phaseArr = new Float32Array(count);
      normX = new Float32Array(count);
      normY = new Float32Array(count);

      const colors = new Float32Array(count * 3);
      const sizes = new Float32Array(count);

      wrapPosArr = new Float32Array(wrapCount * 3);
      wrapNormX = new Float32Array(wrapCount);
      wrapNormY = new Float32Array(wrapCount);
      const wrapColors = new Float32Array(wrapCount * 3);
      const wrapSizes = new Float32Array(wrapCount);
      const wrapEnergies = new Float32Array(wrapCount);
      const wrapPhases = new Float32Array(wrapCount);

      syncMetrics();

      for (let i = 0; i < count; i += 1) {
        const p = sampled[i];
        const isTrail = i >= wordmarkCount;
        normX[i] = p.nx;
        normY[i] = p.ny;
        zDepthArr[i] = p.z;
        phaseArr[i] = p.phase;
        sizes[i] = p.size;

        colors[i * 3] = p.r / 255;
        colors[i * 3 + 1] = p.g / 255;
        colors[i * 3 + 2] = p.b / 255;

        const hx = (p.nx - 0.5) * boxW;
        const hy = (0.5 - p.ny) * boxH;
        const hz = (p.z - 0.85) * (isTrail ? 22 : 64);

        homeX[i] = hx;
        homeY[i] = hy;
        homeZ[i] = hz;

        const coalesceScale = isTrail ? 0.45 : 1;
        posArr[i * 3] = hx + Math.cos(p.phase) * 18 * coalesceScale;
        posArr[i * 3 + 1] = hy + Math.sin(p.phase) * 14 * coalesceScale;
        posArr[i * 3 + 2] = hz + (p.z - 0.9) * 52 * coalesceScale;
      }

      for (let k = 0; k < wrapCount; k += 1) {
        const p = wrapSlice[k];
        wrapNormX[k] = p.nx;
        wrapNormY[k] = p.ny;
        wrapPosArr[k * 3] = (p.nx - 0.5) * boxW;
        wrapPosArr[k * 3 + 1] = (0.5 - p.ny) * boxH;
        wrapPosArr[k * 3 + 2] = 0;
        wrapColors[k * 3] = p.r / 255;
        wrapColors[k * 3 + 1] = p.g / 255;
        wrapColors[k * 3 + 2] = p.b / 255;
        wrapSizes[k] = p.size;
        wrapPhases[k] = p.phase;
        wrapEnergies[k] = 0.08;
      }

      geometry = new THREE.BufferGeometry();
      const posAttr = new THREE.BufferAttribute(posArr, 3);
      posAttr.setUsage(THREE.DynamicDrawUsage);
      const energyAttr = new THREE.BufferAttribute(energyArr, 1);
      energyAttr.setUsage(THREE.DynamicDrawUsage);
      normXAttr = new THREE.BufferAttribute(normX, 1);
      normXAttr.setUsage(THREE.DynamicDrawUsage);

      geometry.setAttribute("position", posAttr);
      geometry.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
      geometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
      geometry.setAttribute("aEnergy", energyAttr);
      geometry.setAttribute("aPhase", new THREE.BufferAttribute(phaseArr, 1));
      geometry.setAttribute("aNormX", normXAttr);

      const initialAccent = new THREE.Color("#10b981");
      try {
        initialAccent.set(accentRef.current);
      } catch {
        // Fallback to emerald
      }
      const initialSecondary = new THREE.Color("#38bdf8");
      try {
        initialSecondary.set(secondaryRef.current);
      } catch {
        // Fallback to cyan
      }
      const isLightInit = themeRef.current === "light";

      material = new THREE.ShaderMaterial({
        uniforms: {
          uPixelRatio: { value: dpr },
          uCamDist: { value: camDist },
          uAccentColor: { value: initialAccent },
          uSecondaryColor: { value: initialSecondary },
          uIsLight: { value: isLightInit ? 1 : 0 }
        },
        vertexShader: VERTEX_SHADER,
        fragmentShader: FRAGMENT_SHADER,
        transparent: true,
        depthWrite: false,
        blending: THREE.NormalBlending
      });
      materialRef.current = material;

      const points = new THREE.Points(geometry, material);
      cloudGroup.add(points);

      // Stationary still search-bar perimeter particles live directly in unrotated scene space.
      if (wrapCount > 0) {
        wrapGeometry = new THREE.BufferGeometry();
        wrapPosAttr = new THREE.BufferAttribute(wrapPosArr, 3);
        wrapPosAttr.setUsage(THREE.DynamicDrawUsage);
        wrapNormXAttr = new THREE.BufferAttribute(wrapNormX, 1);
        wrapNormXAttr.setUsage(THREE.DynamicDrawUsage);
        wrapGeometry.setAttribute("position", wrapPosAttr);
        wrapGeometry.setAttribute("aColor", new THREE.BufferAttribute(wrapColors, 3));
        wrapGeometry.setAttribute("aSize", new THREE.BufferAttribute(wrapSizes, 1));
        wrapGeometry.setAttribute("aEnergy", new THREE.BufferAttribute(wrapEnergies, 1));
        wrapGeometry.setAttribute("aPhase", new THREE.BufferAttribute(wrapPhases, 1));
        wrapGeometry.setAttribute("aNormX", wrapNormXAttr);
        const staticWrapPoints = new THREE.Points(wrapGeometry, material);
        scene.add(staticWrapPoints);
      }

      setWebglReady(true);

      let t = 0;
      let isInViewport = true;
      let lastRenderTs = 0;
      let ioObserver: IntersectionObserver | null = null;
      const animate = (now?: number) => {
        if (cancelled || !renderer || !geometry) return;
        if (document.hidden || !isInViewport) {
          rafId = 0;
          return;
        }
        const ts = now ?? performance.now();
        const isIdle = !pointer.active && pointer.speed < 0.08;
        // Throttle gentle idle breathing to ~30fps to cut idle CPU/GPU load in half;
        // jump immediately back to full 60/120fps on pointer interaction.
        if (isIdle && ts - lastRenderTs < 32) {
          rafId = window.requestAnimationFrame(animate);
          return;
        }
        const dt = lastRenderTs ? Math.min(0.05, Math.max(0.008, (ts - lastRenderTs) / 1000)) : 0.016;
        lastRenderTs = ts;
        t += dt;
        pointer.speed *= 0.85;

        // Gentle 3D depth parallax tilt toward pointer across the Vizzard wordmark.
        const targetRotY = pointer.ndcX * 0.055;
        const targetRotX = -pointer.ndcY * 0.038;
        cloudGroup.rotation.y += (targetRotY - cloudGroup.rotation.y) * 0.07;
        cloudGroup.rotation.x += (targetRotX - cloudGroup.rotation.x) * 0.07;

        const influenceRadius = Math.max(68, boxH * 0.46);
        const radiusSq = influenceRadius * influenceRadius;
        const speedBoost = 1 + Math.min(0.45, pointer.speed * 0.015);

        for (let i = 0; i < count; i += 1) {
          const idx3 = i * 3;
          let x = posArr[idx3];
          let y = posArr[idx3 + 1];
          let z = posArr[idx3 + 2];

          const hx = homeX[i];
          const hy = homeY[i];
          const hz = homeZ[i];
          const phase = phaseArr[i];
          const depth = zDepthArr[i];
          const flowPhase = normX[i] * 7.5 + normY[i] * 3.5;

          let vx = velX[i];
          let vy = velY[i];
          let vz = velZ[i];

          // Anchor the bottom tip of lowercase "a"'s trail smoothly onto the still search bar rim.
          const isTrail = i >= wordmarkCount;
          const trailT = isTrail && trailCount > 1 ? (i - wordmarkCount) / (trailCount - 1) : 0;
          const motionWeight = isTrail ? 1 - trailT : 1;

          const wave = Math.sin(t * 1.35 - flowPhase);
          const orbitX = (Math.cos(t * 1.1 + phase) * 0.85 + Math.cos(t * 0.8 - flowPhase) * 0.4) * motionWeight;
          const orbitY = (Math.sin(t * 1.0 + phase * 1.1) * 0.72 + wave * 0.55) * motionWeight;
          const orbitZ = Math.sin(t * 1.25 + phase * 0.9 - flowPhase * 0.6) * 6.5 * motionWeight;

          const idleX = orbitX * depth;
          const idleY = orbitY * depth;
          const idleZ = orbitZ * depth;

          let targetEnergy =
            0.06 + 0.12 * (0.5 + 0.5 * Math.sin(t * 1.65 - flowPhase + phase * 0.4));

          if (pointer.active) {
            const dx = x - pointer.x;
            const dy = y - pointer.y;
            const dSq = dx * dx + dy * dy;

            if (dSq < radiusSq) {
              const dist = Math.sqrt(dSq) || 0.001;
              const falloff = 1 - dist / influenceRadius;
              const power = falloff * falloff * speedBoost;
              const nx = dx / dist;
              const ny = dy / dist;

              // Low-turbulence parting with smooth depth separation and gentle gravity drift.
              const swirlSign = Math.sin(phase) >= 0 ? 1 : -1;
              const curlX = -ny * swirlSign * 0.28;
              const curlY = nx * swirlSign * 0.28;
              const zDrift = Math.sin(phase * 2.1) * 2.4 * power * depth;

              vx += (nx * 2.85 * power + curlX * 0.9 * power) * depth;
              vy += (ny * 2.75 * power + curlY * 0.9 * power - 1.1 * falloff) * depth;
              vz += zDrift;
              targetEnergy = Math.max(targetEnergy, 0.25 + falloff * 0.6);
            }
          }

          const dispX = x - hx;
          const dispY = y - hy;
          const dispZ = z - hz;
          const disp = Math.hypot(dispX, dispY, dispZ * 0.5);

          // Soft gravity settle when drifting outside the continuous letterform orbit.
          if (disp > 6) {
            vy -= Math.min(0.22, disp * 0.004);
            targetEnergy = Math.max(targetEnergy, Math.min(0.85, disp / 95));
          }

          // Smooth spring keeping particles flowing inside their cohesive letterforms.
          const spring = pointer.active ? 0.088 : 0.11;
          vx += (hx + idleX - x) * spring;
          vy += (hy + idleY - y) * spring;
          vz += (hz + idleZ - z) * (spring * 0.9);

          vx *= 0.855;
          vy *= 0.855;
          vz *= 0.865;

          x += vx;
          y += vy;
          z += vz;

          posArr[idx3] = x;
          posArr[idx3 + 1] = y;
          posArr[idx3 + 2] = z;

          velX[i] = vx;
          velY[i] = vy;
          velZ[i] = vz;

          energyArr[i] += (targetEnergy - energyArr[i]) * 0.14;
        }

        posAttr.needsUpdate = true;
        energyAttr.needsUpdate = true;

        renderer.render(scene, camera);
        rafId = window.requestAnimationFrame(animate);
      };

      const onVisibilityChange = () => {
        if (document.hidden || !isInViewport) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        } else if (!cancelled && rafId === 0) {
          lastRenderTs = 0;
          rafId = window.requestAnimationFrame(animate);
        }
      };
      visibilityListener = onVisibilityChange;
      document.addEventListener("visibilitychange", onVisibilityChange);
      if (typeof IntersectionObserver !== "undefined") {
        ioObserver = new IntersectionObserver(
          (entries) => {
            const visible = entries.some((entry) => entry.isIntersecting);
            if (visible === isInViewport) return;
            isInViewport = visible;
            if (!visible && rafId) {
              window.cancelAnimationFrame(rafId);
              rafId = 0;
            } else if (visible && !document.hidden && !cancelled && rafId === 0) {
              lastRenderTs = 0;
              rafId = window.requestAnimationFrame(animate);
            }
          },
          { threshold: 0.01 },
        );
        ioObserver.observe(wrap);
      }
      if (!document.hidden && isInViewport) {
        rafId = window.requestAnimationFrame(animate);
      }
      window.requestAnimationFrame(() => syncMetrics());
      // Keep reference alive for cleanup closure
      (wrap as HTMLElement & { __vzParticleIo?: IntersectionObserver | null }).__vzParticleIo = ioObserver;
    };

    img.onload = initParticlesFromImage;
    img.src = src;
    if (img.complete && img.naturalWidth > 0) {
      initParticlesFromImage();
    }

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
      if (contextLostListener && renderer) {
        renderer.domElement.removeEventListener("webglcontextlost", contextLostListener);
      }
      if (visibilityListener) {
        document.removeEventListener("visibilitychange", visibilityListener);
      }
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerleave", onPointerLeave);
      window.removeEventListener("blur", onPointerLeave);
      window.removeEventListener("resize", syncMetrics);
      resizeObserver?.disconnect();
      const wrapWithIo = wrap as HTMLElement & { __vzParticleIo?: IntersectionObserver | null };
      wrapWithIo.__vzParticleIo?.disconnect();
      wrapWithIo.__vzParticleIo = null;
      materialRef.current = null;
      geometry?.dispose();
      wrapGeometry?.dispose();
      material?.dispose();
      renderer?.dispose();
      host.replaceChildren();
    };
  }, [src]);

  return (
    <div ref={wrapRef} className="uxp-logo-wrap uxp-particle-logo">
      <img
        src={src}
        alt={alt}
        className={webglReady ? "uxp-logo-img uxp-logo-img-hidden" : "uxp-logo-img"}
        draggable={false}
      />
      <div ref={hostRef} className="uxp-particle-canvas" aria-hidden="true" />
    </div>
  );
};
