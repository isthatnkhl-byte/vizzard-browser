import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { CompanionActivity, CompanionPoseMode } from './companionModels';

export type PaintedVariant = 'koda';

const KODA_FLOOR_OFFSET_Y = 1.0013;
const WORLD_Y_SHIFT = -1.12; // Aligns soles (~y=0) & head (~y=1.44..1.96) with Vizzard's companion cameras

interface PaintedAssetCache {
  geometry: THREE.BufferGeometry;
  texture: THREE.Texture | null;
}

export interface PaintedFaceEyeRig {
  group: THREE.Group;
  upperLid: THREE.Mesh;
  upperLash: THREE.Mesh;
  happyLid: THREE.Mesh;
  happyLash: THREE.Mesh;
  catchlight: THREE.Mesh;
  eyeRx: number;
  eyeRy: number;
  catchBaseX: number;
  catchBaseY: number;
  catchBaseZ: number;
}

export interface PaintedFaceRig {
  leftEye: PaintedFaceEyeRig;
  rightEye: PaintedFaceEyeRig;
  blushMat: THREE.MeshBasicMaterial;
  blushL: THREE.Mesh;
  blushR: THREE.Mesh;
  mouthGroup: THREE.Group;
  mouthRim: THREE.Mesh;
  mouthCavity: THREE.Mesh;
  mouthTongue: THREE.Mesh;
}

export interface PaintedMiraRig {
  kind: 'painted_mira';
  variant: PaintedVariant;
  hipsBaseY: number;
  activity: CompanionActivity;
  pose: CompanionPoseMode;
  root: THREE.Group;
  innerGroup: THREE.Group;
  skinnedMesh: THREE.SkinnedMesh;
  bones: Record<string, THREE.Bone>;
  face: PaintedFaceRig;
  magGroup: THREE.Group;
  lensGleam: THREE.Mesh;
  webGroup: THREE.Group;
  webOrbitRing: THREE.Mesh;
  bookGroup: THREE.Group;
  turningPagePivot: THREE.Group;
  turningPageMat: THREE.MeshStandardMaterial;
  keyboardGroup: THREE.Group;
  keyboardKeys: THREE.InstancedMesh;
  sparkleGroup: THREE.Group;
  sparkleStar: THREE.Mesh;
  lastBoneQuats: Record<string, THREE.Quaternion>;
  lastHipsY: number;
  hasInitialPose: boolean;
  wasHovered: boolean;
  prevBounceOffset: number;
  blinkStartAt: number;
  nextBlinkAt: number;
  doubleBlinkQueued: boolean;
  forcedBlink: number | null;
  exprSmoothSquint: number;
  exprSmoothHappy: number;
  exprSmoothThink: number;
  exprSmoothFocus: number;
  exprSmoothBlush: number;
  isSpeaking: boolean;
  speechLevel: number;
  smoothSpeech: number;
  currentYaw: number;
  currentPitch: number;
  headYaw: number;
  headPitch: number;
  bounceVelocity: number;
  bounceOffset: number;
  hoverAmount: number;
  baseY: number;
}

const cachedAssets: Partial<Record<PaintedVariant, PaintedAssetCache>> = {};
const loadPromises: Partial<Record<PaintedVariant, Promise<PaintedAssetCache | null>>> = {};
const readyListeners = new Set<(variant: PaintedVariant) => void>();

export function isPaintedVariant(variant: string): variant is PaintedVariant {
  return variant === 'koda';
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0 || 1e-6)));
  return t * t * (3 - 2 * t);
}

function finalizeWeights(pairs: Array<[number, number]>): { outIdx: number[]; outW: number[] } {
  pairs.sort((a, b) => b[1] - a[1]);
  const outIdx = [0, 0, 0, 0];
  const outW = [0, 0, 0, 0];
  let sum = 0;
  for (let i = 0; i < Math.min(4, pairs.length); i++) {
    outIdx[i] = pairs[i][0];
    outW[i] = pairs[i][1];
    sum += pairs[i][1];
  }
  if (sum <= 1e-6) {
    outIdx[0] = 1;
    outW[0] = 1;
  } else {
    for (let i = 0; i < 4; i++) outW[i] /= sum;
  }
  return { outIdx, outW };
}

function computeKodaSkinWeightsWorld(wx: number, wy: number, wz: number): { outIdx: number[]; outW: number[] } {
  const sx = wx;
  const y = wy - KODA_FLOOR_OFFSET_Y;
  const pairs: Array<[number, number]> = [];
  const add = (bone: number, w: number) => {
    if (w > 1e-4) pairs.push([bone, w]);
  };

  const absX = Math.abs(sx);
  const armRad = Math.hypot(y - 0.054, wz + 0.002);
  const armLim = y <= 0.054 ? 0.102 : absX < 0.335 ? 0.114 : 0.095;
  const isArm =
    (absX >= 0.405 && y >= -0.048 && y <= 0.155 && wz >= -0.115 && wz <= 0.115) ||
    (absX >= 0.195 && absX < 0.405 && y <= 0.165 && armRad <= armLim);
  const isBackOrSideHair =
    y >= 0.045 && (wz < -0.150 || (absX >= 0.205 && !isArm && (wz < -0.055 || y >= 0.135)));

  if (isArm) {
    const isL = sx >= 0;
    const bChest = 3;
    const bSh = isL ? 6 : 10;
    const bUA = isL ? 7 : 11;
    const bFA = isL ? 8 : 12;
    const bHa = isL ? 9 : 13;

    if (absX < 0.315) {
      const t = smoothstep(0.195, 0.315, absX);
      add(bChest, (1 - t) * 0.78);
      add(bSh, (1 - t) * 0.22 + t * 0.56);
      add(bUA, t * 0.44);
    } else if (absX < 0.415) {
      const t = smoothstep(0.315, 0.415, absX);
      add(bSh, (1 - t) * 0.42);
      add(bUA, (1 - t) * 0.58 + t);
    } else if (absX < 0.505) {
      const t = smoothstep(0.415, 0.505, absX);
      add(bUA, 1 - t);
      add(bFA, t);
    } else if (absX < 0.585) {
      add(bFA, 1.0);
    } else if (absX < 0.650) {
      const t = smoothstep(0.585, 0.650, absX);
      add(bFA, 1 - t);
      add(bHa, t);
    } else {
      add(bHa, 1.0);
    }
  } else if (isBackOrSideHair) {
    if (y < 0.145) {
      const t = smoothstep(0.045, 0.145, y);
      add(4, (1 - t) * 0.55 + t * 0.15);
      add(5, (1 - t) * 0.45 + t * 0.85);
    } else {
      add(5, 1.0);
    }
  } else if (y >= 0.152) {
    if (y < 0.225) {
      const t = smoothstep(0.152, 0.225, y);
      add(3, (1 - t) * 0.35);
      add(4, (1 - t) * 0.65 + t * 0.22);
      add(5, t * 0.78);
    } else {
      add(5, 1.0);
    }
  } else if (y <= -0.465) {
    const isL = sx >= 0;
    const bThigh = isL ? 14 : 17;
    const bShin = isL ? 15 : 18;
    const bFoot = isL ? 16 : 19;
    const crotchBlend = 1 - smoothstep(0.0, 0.055, absX);

    if (y > -0.535) {
      const t = smoothstep(-0.465, -0.535, y);
      const hipW = Math.min(0.95, (1 - t) * 0.85 + crotchBlend * 0.38 * (1 - t * 0.45));
      const legW = Math.max(0.05, 1 - hipW);
      add(1, hipW);
      add(bThigh, legW);
    } else if (y > -0.665) {
      add(bThigh, 1.0);
    } else if (y > -0.745) {
      const t = smoothstep(-0.665, -0.745, y);
      add(bThigh, 1 - t);
      add(bShin, t);
    } else if (y > -0.840) {
      add(bShin, 1.0);
    } else if (y > -0.905) {
      const t = smoothstep(-0.840, -0.905, y);
      add(bShin, 1 - t);
      add(bFoot, t);
    } else {
      add(bFoot, 1.0);
    }
  } else {
    if (y < -0.34) {
      const t = smoothstep(-0.465, -0.34, y);
      add(1, 1 - t * 0.52);
      add(2, t * 0.52);
    } else if (y < -0.14) {
      const t = smoothstep(-0.34, -0.14, y);
      add(1, (1 - t) * 0.45);
      add(2, (1 - t) * 0.55 + t * 0.72);
      add(3, t * 0.28);
    } else if (y < 0.08) {
      const t = smoothstep(-0.14, 0.08, y);
      add(2, (1 - t) * 0.72);
      add(3, (1 - t) * 0.28 + t);
    } else {
      const t = smoothstep(0.08, 0.152, y);
      add(3, 1 - t * 0.52);
      add(4, t * 0.52);
    }
  }
  return finalizeWeights(pairs);
}

function buildSkeleton(variant: PaintedVariant): {
  skeleton: THREE.Skeleton;
  bones: Record<string, THREE.Bone>;
  rootBone: THREE.Bone;
} {
  const mkBone = (name: string, x: number, y: number, z: number, parent: THREE.Bone | null) => {
    const b = new THREE.Bone();
    b.name = name;
    b.position.set(x, y, z);
    if (parent) parent.add(b);
    return b;
  };
  const isKoda = variant === 'koda';
  const root = mkBone('Root', 0, 0, 0, null);
  const hips = mkBone('Hips', 0, isKoda ? 0.52 : 0.56, 0, root);
  const spine = mkBone('Spine', 0, isKoda ? 0.16 : 0.14, 0, hips);
  const chest = mkBone('Chest', 0, 0.22, 0, spine);
  const neck = mkBone('Neck', 0, isKoda ? 0.25 : 0.22, isKoda ? 0.005 : 0, chest);
  const head = mkBone('Head', 0, isKoda ? 0.09 : 0.14, 0.01, neck);

  const shoulderL = mkBone('ShoulderL', 0.20, isKoda ? 0.158 : 0.05, isKoda ? -0.004 : 0.01, chest);
  const upperArmL = mkBone('UpperArmL', isKoda ? 0.09 : 0.10, 0.0, 0.0, shoulderL);
  const forearmL = mkBone('ForearmL', isKoda ? 0.17 : 0.21, isKoda ? 0.0 : -0.01, isKoda ? 0.0 : 0.01, upperArmL);
  const handL = mkBone('HandL', isKoda ? 0.16 : 0.17, 0.0, isKoda ? 0.008 : 0.01, forearmL);

  const shoulderR = mkBone('ShoulderR', -0.20, isKoda ? 0.158 : 0.05, isKoda ? -0.004 : 0.01, chest);
  const upperArmR = mkBone('UpperArmR', isKoda ? -0.09 : -0.10, 0.0, 0.0, shoulderR);
  const forearmR = mkBone('ForearmR', isKoda ? -0.17 : -0.21, isKoda ? 0.0 : -0.01, isKoda ? 0.0 : 0.01, upperArmR);
  const handR = mkBone('HandR', isKoda ? -0.16 : -0.17, 0.0, isKoda ? 0.008 : 0.01, forearmR);

  const thighL = mkBone('ThighL', isKoda ? 0.15 : 0.18, isKoda ? -0.03 : -0.04, 0.02, hips);
  const shinL = mkBone('ShinL', isKoda ? 0.03 : 0.02, isKoda ? -0.20 : -0.22, 0.0, thighL);
  const footL = mkBone('FootL', isKoda ? 0.05 : 0.01, isKoda ? -0.18 : -0.16, isKoda ? 0.02 : 0.03, shinL);

  const thighR = mkBone('ThighR', isKoda ? -0.15 : -0.18, isKoda ? -0.03 : -0.04, 0.02, hips);
  const shinR = mkBone('ShinR', isKoda ? -0.03 : -0.02, isKoda ? -0.20 : -0.22, 0.0, thighR);
  const footR = mkBone('FootR', isKoda ? -0.05 : -0.01, isKoda ? -0.18 : -0.16, isKoda ? 0.02 : 0.03, shinR);

  const bones = [
    root, hips, spine, chest, neck, head,
    shoulderL, upperArmL, forearmL, handL,
    shoulderR, upperArmR, forearmR, handR,
    thighL, shinL, footL,
    thighR, shinR, footR,
  ];
  const bonesMap: Record<string, THREE.Bone> = {};
  for (const b of bones) bonesMap[b.name] = b;
  return {
    skeleton: new THREE.Skeleton(bones),
    bones: bonesMap,
    rootBone: root,
  };
}

export function isPaintedCompanionReady(variant: PaintedVariant = 'koda'): boolean {
  return Boolean(cachedAssets[variant]);
}

export function onPaintedCompanionLoaded(listener: (variant: PaintedVariant) => void): () => void {
  if (cachedAssets.koda) listener('koda');
  readyListeners.add(listener);
  void preloadPaintedCompanion('koda');
  return () => {
    readyListeners.delete(listener);
  };
}

export function registerPaintedCompanionGeometry(
  variant: PaintedVariant,
  geometry: THREE.BufferGeometry,
  texture: THREE.Texture | null = null,
): PaintedAssetCache {
  const geo = geometry.clone();
  const posAttr = geo.attributes.position;
  const vCount = posAttr.count;
  const skinIdx = new Uint16Array(vCount * 4);
  const skinW = new Float32Array(vCount * 4);

  for (let v = 0; v < vCount; v++) {
    const { outIdx, outW } = computeKodaSkinWeightsWorld(posAttr.getX(v), posAttr.getY(v), posAttr.getZ(v));
    skinIdx.set(outIdx, v * 4);
    skinW.set(outW, v * 4);
  }
  geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIdx, 4));
  geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinW, 4));

  if (texture) {
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.needsUpdate = true;
  }

  const asset: PaintedAssetCache = { geometry: geo, texture };
  cachedAssets[variant] = asset;
  for (const cb of readyListeners) {
    try { cb(variant); } catch { /* ignore listener failures */ }
  }
  return asset;
}

export function registerPaintedCompanionAssetFromGltfScene(
  variant: PaintedVariant,
  scene: THREE.Object3D,
): PaintedAssetCache | null {
  let srcMesh: THREE.Mesh | null = null;
  scene.traverse((o) => {
    if ((o as THREE.Mesh).isMesh && !srcMesh) srcMesh = o as THREE.Mesh;
  });
  const resolvedMesh = srcMesh as THREE.Mesh | null;
  if (!resolvedMesh) return null;

  const srcMat = resolvedMesh.material as THREE.MeshStandardMaterial | undefined;
  return registerPaintedCompanionGeometry(variant, resolvedMesh.geometry, srcMat?.map || null);
}

export async function preloadPaintedCompanion(variant: PaintedVariant = 'koda'): Promise<PaintedAssetCache | null> {
  const existing = cachedAssets[variant];
  if (existing) return existing;
  if (typeof window === 'undefined') return null;
  const inflight = loadPromises[variant];
  if (inflight) return inflight;

  const promise = (async () => {
    try {
      const loader = new GLTFLoader();
      const gltf = await loader.loadAsync('./companions/koda.glb');
      return registerPaintedCompanionAssetFromGltfScene(variant, gltf.scene);
    } catch {
      return null;
    }
  })();

  loadPromises[variant] = promise;
  return promise;
}

const KEY_PALETTE = [0x7c9fe4, 0x99b6f0, 0x678ad6, 0xb2c9f7, 0x7c9fe4, 0x5c7ec9];
const _dummy = new THREE.Object3D();
const _keyCol = new THREE.Color();
const _whiteCol = new THREE.Color(0xffffff);
const _magEuler = new THREE.Euler();
const _magQuat = new THREE.Quaternion();
const _desiredQuat = new THREE.Quaternion();
const _handQuat = new THREE.Quaternion();
const _palmWorld = new THREE.Vector3();
const _tmpQuat = new THREE.Quaternion();

function createWebSearchTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    const fallback = new THREE.DataTexture(new Uint8Array([56, 189, 248, 255]), 1, 1);
    fallback.needsUpdate = true;
    return fallback;
  }
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  // Synchronous crisp vector globe fallback (visible on frame 0 even before SVG img.onload)
  if (ctx) {
    const cx = 256, cy = 256;
    const g = ctx.createRadialGradient(cx, cy, 24, cx, cy, 238);
    g.addColorStop(0, 'rgba(224, 242, 254, 0.92)');
    g.addColorStop(0.45, 'rgba(56, 189, 248, 0.45)');
    g.addColorStop(0.78, 'rgba(14, 165, 233, 0.16)');
    g.addColorStop(1, 'rgba(14, 165, 233, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, 238, 0, Math.PI * 2);
    ctx.fill();

    // Soft glass backdrop so white lines pop cleanly on light & dark themes
    const badge = ctx.createRadialGradient(cx, cy, 10, cx, cy, 148);
    badge.addColorStop(0, 'rgba(14, 116, 194, 0.72)');
    badge.addColorStop(1, 'rgba(56, 189, 248, 0.34)');
    ctx.fillStyle = badge;
    ctx.beginPath();
    ctx.arc(cx, cy, 144, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 10;
    ctx.beginPath();
    ctx.arc(cx, cy, 134, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.ellipse(cx, cy, 66, 134, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx - 134, cy);
    ctx.lineTo(cx + 134, cy);
    ctx.moveTo(cx - 114, cy - 64);
    ctx.lineTo(cx + 114, cy - 64);
    ctx.moveTo(cx - 114, cy + 64);
    ctx.lineTo(cx + 114, cy + 64);
    ctx.stroke();
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;

  // Upgrade cleanly with crisp SVG vector artwork
  const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
    <defs>
      <radialGradient id="halo" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#ffffff" stop-opacity="0.95"/>
        <stop offset="42%" stop-color="#7dd3fc" stop-opacity="0.55"/>
        <stop offset="76%" stop-color="#38bdf8" stop-opacity="0.20"/>
        <stop offset="100%" stop-color="#0284c7" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="core" cx="42%" cy="38%" r="58%">
        <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.88"/>
        <stop offset="65%" stop-color="#0284c7" stop-opacity="0.72"/>
        <stop offset="100%" stop-color="#0369a1" stop-opacity="0.62"/>
      </radialGradient>
      <filter id="glow" x="-25%" y="-25%" width="150%" height="150%">
        <feGaussianBlur stdDeviation="7" result="blur"/>
        <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>
      </filter>
    </defs>
    <circle cx="256" cy="256" r="240" fill="url(#halo)"/>
    <circle cx="256" cy="256" r="172" fill="none" stroke="#bae6fd" stroke-width="5" stroke-dasharray="18 14" opacity="0.85"/>
    <circle cx="256" cy="256" r="142" fill="url(#core)" stroke="#e0f2fe" stroke-width="6" filter="url(#glow)"/>
    <g fill="none" stroke="#ffffff" stroke-linecap="round" filter="url(#glow)">
      <circle cx="256" cy="256" r="124" stroke-width="9"/>
      <ellipse cx="256" cy="256" rx="64" ry="124" stroke-width="8" stroke="#e0f2fe"/>
      <line x1="256" y1="132" x2="256" y2="380" stroke-width="7" stroke="#bae6fd"/>
      <line x1="132" y1="256" x2="380" y2="256" stroke-width="8"/>
      <path d="M148 196 Q256 222 364 196" stroke-width="7" stroke="#e0f2fe"/>
      <path d="M148 316 Q256 290 364 316" stroke-width="7" stroke="#e0f2fe"/>
    </g>
    <ellipse cx="256" cy="256" rx="188" ry="62" transform="rotate(-24 256 256)" fill="none" stroke="#ffffff" stroke-width="6" opacity="0.85" filter="url(#glow)"/>
    <circle cx="406" cy="184" r="11" fill="#ffffff" filter="url(#glow)"/>
    <circle cx="116" cy="318" r="9" fill="#e0f2fe" filter="url(#glow)"/>
  </svg>`;

  if (typeof Image !== 'undefined') {
    const img = new Image();
    img.onload = () => {
      if (ctx) {
        ctx.clearRect(0, 0, size, size);
        ctx.drawImage(img, 0, 0, size, size);
        texture.needsUpdate = true;
      }
    };
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;
  }
  return texture;
}

function buildPaintedProps(
  trackGeo: <T extends THREE.BufferGeometry>(g: T) => T,
  trackMat: <T extends THREE.Material>(m: T) => T
) {
  // Hand Magnifying Glass (high-contrast metallic frame + brushed silver bezel + clear icy lens)
  const magGroup = new THREE.Group();
  const magFrameMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: 0x1e293b,
      roughness: 0.34,
      metalness: 0.45,
      emissive: 0x0f172a,
      emissiveIntensity: 0.15,
    })
  );
  const magSilverMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: 0xe2e8f0,
      roughness: 0.24,
      metalness: 0.65,
      emissive: 0x94a3b8,
      emissiveIntensity: 0.12,
    })
  );
  const magGripMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: 0x334155,
      roughness: 0.55,
      metalness: 0.18,
    })
  );

  // Ergonomic handle + metallic collar ferrule joining handle to lens ring
  const magHandle = new THREE.Mesh(trackGeo(new THREE.CapsuleGeometry(0.032, 0.24, 8, 12)), magGripMat);
  magHandle.position.set(0, -0.04, 0);
  const magFerrule = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.038, 0.035, 0.052, 16)), magSilverMat);
  magFerrule.position.set(0, 0.095, 0);

  // Outer charcoal rim + crisp silver inner rim highlight so it never blends with blue glasses
  const magRing = new THREE.Mesh(trackGeo(new THREE.TorusGeometry(0.172, 0.026, 16, 36)), magFrameMat);
  magRing.position.set(0, 0.278, 0);
  const magInnerBezel = new THREE.Mesh(trackGeo(new THREE.TorusGeometry(0.152, 0.010, 12, 36)), magSilverMat);
  magInnerBezel.position.set(0, 0.278, 0.012);

  const magLens = new THREE.Mesh(
    trackGeo(new THREE.CircleGeometry(0.152, 32)),
    trackMat(
      new THREE.MeshBasicMaterial({
        color: 0xdff5ff,
        transparent: true,
        opacity: 0.34,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    )
  );
  magLens.position.set(0, 0.278, 0.004);

  const lensGleam = new THREE.Mesh(
    trackGeo(new THREE.PlaneGeometry(0.042, 0.19)),
    trackMat(
      new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.72,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    )
  );
  lensGleam.position.set(-0.04, 0.278, 0.016);
  lensGleam.rotation.z = -0.52;
  magGroup.add(magHandle, magFerrule, magRing, magInnerBezel, magLens, lensGleam);

  // Open Book w/ curved animated Turning Page
  const bookGroup = new THREE.Group();
  const coverMat = trackMat(new THREE.MeshStandardMaterial({ color: 0x4f70ba, roughness: 0.78 }));
  const spineMat = trackMat(new THREE.MeshStandardMaterial({ color: 0x395292, roughness: 0.8 }));
  const pageMat = trackMat(new THREE.MeshStandardMaterial({ color: 0xfdf9f0, roughness: 0.85 }));
  const lineMat = trackMat(new THREE.MeshStandardMaterial({ color: 0x86a2d2, roughness: 0.85 }));
  const spine = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.025, 0.025, 0.42, 12)), spineMat);
  spine.rotation.x = Math.PI * 0.5;
  spine.position.set(0, -0.008, 0);
  bookGroup.add(spine);
  const coverGeo = trackGeo(new THREE.BoxGeometry(0.36, 0.022, 0.42));
  const pageGeo = trackGeo(new THREE.BoxGeometry(0.33, 0.036, 0.39));
  const lineGeo = trackGeo(new THREE.BoxGeometry(0.22, 0.005, 0.015));
  [-1, 1].forEach((side) => {
    const wing = new THREE.Group();
    wing.rotation.z = side * 0.24;
    const cover = new THREE.Mesh(coverGeo, coverMat);
    cover.position.set(side * 0.18, 0, 0);
    const pages = new THREE.Mesh(pageGeo, pageMat);
    pages.position.set(side * 0.168, 0.024, 0);
    wing.add(cover, pages);
    [-0.11, -0.04, 0.03, 0.1].forEach((lz, i) => {
      const line = new THREE.Mesh(lineGeo, lineMat);
      line.scale.x = i === 3 ? 0.62 : 1;
      line.position.set(side * 0.168 + (i === 3 ? -side * 0.035 : 0), 0.044, lz);
      wing.add(line);
    });
    bookGroup.add(wing);
  });
  const turningPagePivot = new THREE.Group();
  turningPagePivot.position.set(0, 0.045, 0);
  const turnGeo = trackGeo(new THREE.PlaneGeometry(0.32, 0.37, 14, 2));
  turnGeo.rotateX(-Math.PI * 0.5);
  turnGeo.translate(0.16, 0, 0);
  const tPos = turnGeo.attributes.position;
  for (let i = 0; i < tPos.count; i++) {
    const u = tPos.getX(i) / 0.32;
    tPos.setY(i, Math.sin(u * Math.PI) * 0.03);
  }
  turnGeo.computeVertexNormals();
  const turnPageMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: 0xfffdf7,
      roughness: 0.82,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 1,
    })
  );
  turningPagePivot.add(new THREE.Mesh(turnGeo, turnPageMat));
  bookGroup.add(turningPagePivot);

  // Holographic Glowing Bluish-White SVG Web Search Emblem
  const webGroup = new THREE.Group();
  const webTex = createWebSearchTexture();
  const webDisc = new THREE.Mesh(
    trackGeo(new THREE.CircleGeometry(0.22, 48)),
    trackMat(
      new THREE.MeshBasicMaterial({
        map: webTex,
        transparent: true,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    )
  );
  const webOrbitRing = new THREE.Mesh(
    trackGeo(new THREE.TorusGeometry(0.185, 0.006, 12, 48)),
    trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xe0f2fe,
        emissive: 0x7dd3fc,
        emissiveIntensity: 0.95,
        roughness: 0.2,
        transparent: true,
        opacity: 0.82,
      })
    )
  );
  webOrbitRing.position.z = 0.008;
  webGroup.add(webDisc, webOrbitRing);

  // Mechanical Keyboard
  const keyboardGroup = new THREE.Group();
  const trayShape = new THREE.Shape();
  const hw = 0.44, hh = 0.15, rad = 0.04;
  trayShape.moveTo(-hw + rad, -hh);
  trayShape.lineTo(hw - rad, -hh);
  trayShape.quadraticCurveTo(hw, -hh, hw, -hh + rad);
  trayShape.lineTo(hw, hh - rad);
  trayShape.quadraticCurveTo(hw, hh, hw - rad, hh);
  trayShape.lineTo(-hw + rad, hh);
  trayShape.quadraticCurveTo(-hw, hh, -hw, hh - rad);
  trayShape.lineTo(-hw, -hh + rad);
  trayShape.quadraticCurveTo(-hw, -hh, -hw + rad, -hh);
  const trayGeo = trackGeo(
    new THREE.ExtrudeGeometry(trayShape, {
      depth: 0.042,
      bevelEnabled: true,
      bevelThickness: 0.01,
      bevelSize: 0.01,
      bevelSegments: 2,
    })
  );
  trayGeo.center();
  trayGeo.rotateX(Math.PI * 0.5);
  keyboardGroup.add(new THREE.Mesh(trayGeo, trackMat(new THREE.MeshStandardMaterial({ color: 0xdce6f7, roughness: 0.65 }))));
  const keyGeo = trackGeo(new THREE.BoxGeometry(0.115, 0.036, 0.092));
  const keyMat = trackMat(new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.58 }));
  const keyboardKeys = new THREE.InstancedMesh(keyGeo, keyMat, 12);
  let idx = 0;
  for (let r = 0; r < 2; r++) {
    for (let c = 0; c < 6; c++) {
      _dummy.position.set(-0.325 + c * 0.13, 0.036, -0.056 + r * 0.112);
      _dummy.updateMatrix();
      keyboardKeys.setMatrixAt(idx, _dummy.matrix);
      _keyCol.setHex(KEY_PALETTE[(r * 3 + c) % KEY_PALETTE.length]);
      keyboardKeys.setColorAt(idx, _keyCol);
      idx++;
    }
  }
  keyboardKeys.instanceMatrix.needsUpdate = true;
  if (keyboardKeys.instanceColor) keyboardKeys.instanceColor.needsUpdate = true;
  keyboardGroup.add(keyboardKeys);

  // Thinking / Celebration Idea Sparkle
  const sparkleGroup = new THREE.Group();
  const sparkleStar = new THREE.Mesh(
    trackGeo(new THREE.OctahedronGeometry(0.068, 0)),
    trackMat(new THREE.MeshBasicMaterial({ color: 0xf7d774 }))
  );
  sparkleStar.scale.set(0.75, 1.35, 0.75);
  sparkleStar.position.set(0.45, 1.86, 0.12);
  sparkleGroup.add(sparkleStar);

  return {
    magGroup,
    lensGleam,
    webGroup,
    webOrbitRing,
    bookGroup,
    turningPagePivot,
    turningPageMat: turnPageMat,
    keyboardGroup,
    keyboardKeys,
    sparkleGroup,
    sparkleStar,
  };
}

interface FaceSpec {
  skinHex: number;
  browHex: number;
  lashHex: number;
  eyeX: number;
  eyeY: number;
  eyeZ: number;
  eyeRx: number;
  eyeRy: number;
  eyeYaw: number;
  eyeRoll: number;
  catchX: number;
  catchY: number;
  catchR: number;
  catchOpacity: number;
  browX: number;
  browY: number;
  browZ: number;
  browW: number;
  cheekX: number;
  cheekY: number;
  cheekZ: number;
  mouthY: number;
  mouthZ: number;
  mouthW: number;
  mouthH: number;
  mouthWrapZ: number;
  mouthSmileLift: number;
  mouthRimHex: number;
  mouthCavityHex: number;
}

const FACE_SPECS: Record<PaintedVariant, FaceSpec> = {
  koda: {
    skinHex: 0xb46f63,
    browHex: 0x1e1616,
    lashHex: 0x1e1616,
    eyeX: 0.126,
    eyeY: 0.296,
    eyeZ: 0.252,
    eyeRx: 0.078,
    eyeRy: 0.058,
    eyeYaw: 0.16,
    eyeRoll: -0.05,
    catchX: 0.005,
    catchY: 0.010,
    catchR: 0.0055,
    catchOpacity: 0.58,
    browX: 0.134,
    browY: 0.408,
    browZ: 0.289,
    browW: 0.105,
    cheekX: 0.168,
    cheekY: 0.205,
    cheekZ: 0.268,
    mouthY: 0.104,
    mouthZ: 0.320,
    mouthW: 0.080,
    mouthH: 0.025,
    mouthWrapZ: 0.032,
    mouthSmileLift: 0.001,
    mouthRimHex: 0x8c2e2c,
    mouthCavityHex: 0x260b0c,
  },
};

function createMouthShellGeo(wrapZ: number, smileLift: number, scaleW: number, baseW: number): THREE.BufferGeometry {
  const geo = new THREE.PlaneGeometry(2, 2, 22, 8);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const u = pos.getX(i); // [-1..1]
    const v = pos.getY(i); // [-1..1]
    const pinch = Math.pow(Math.max(0, 1 - u * u), 0.54);
    const x = u * scaleW;
    // Parameterize Z curvature in physical world X (x / baseW) so inner cavity & outer rim stay strictly parallel
    const nx = x / (baseW || scaleW || 1);
    const y = v * pinch + smileLift * (nx * nx);
    const z = -wrapZ * (nx * nx) + 0.002 * pinch;
    pos.setXYZ(i, x, y, z);
  }
  geo.computeVertexNormals();
  return geo;
}

function createEyelidShellGeo(topAnchored: boolean): THREE.BufferGeometry {
  if (topAnchored) {
    // Upper descending eyelid curtain: full-width (no side corner pinch!) anchored above top eye rim (y=0 -> -1)
    // with a gentle downward smile/blink arch along the lower closing edge so zero side sclera peeks out.
    const geo = new THREE.PlaneGeometry(2, 1, 14, 6);
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const u = pos.getX(i); // [-1..1]
      const v = pos.getY(i) - 0.5; // [-1..0] (0 at top rim, -1 at bottom closing rim)
      const t = -v; // [0..1]
      const dx = u * (1.10 - 0.04 * t);
      const arch = 1.0 - 0.16 * u * u;
      const ySpan = -t * arch;
      const bulge = 0.007 * Math.max(0, 1 - 0.55 * u * u) * (0.45 + 0.55 * t);
      pos.setXYZ(i, dx, ySpan, bulge);
    }
    geo.computeVertexNormals();
    return geo;
  }

  // Lower rising cheek curtain (for happy ^ ^ / smile eyes): flat-bottomed full-width cheek fill
  // anchored cleanly below the eye rim (y=0 -> +1 arched top rim) so zero eye sclera leaks below it!
  const geo = new THREE.PlaneGeometry(2, 1, 14, 6);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const u = pos.getX(i); // [-1..1]
    const v = pos.getY(i) + 0.5; // [0..1]
    const dx = u * (1.06 - 0.06 * v);
    const arch = 1.0 - 0.28 * u * u;
    const ySpan = v * arch;
    const bulge = 0.007 * Math.max(0, 1 - 0.65 * dx * dx) * (0.45 + 0.55 * v);
    pos.setXYZ(i, dx, ySpan, bulge);
  }
  geo.computeVertexNormals();
  return geo;
}

function createBlushTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    const fallback = new THREE.DataTexture(new Uint8Array([251, 113, 133, 180]), 1, 1);
    fallback.needsUpdate = true;
    return fallback;
  }
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const g = ctx.createRadialGradient(64, 64, 4, 64, 64, 60);
    g.addColorStop(0, 'rgba(251, 113, 133, 0.78)');
    g.addColorStop(0.55, 'rgba(244, 63, 94, 0.35)');
    g.addColorStop(1, 'rgba(244, 63, 94, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function buildPaintedFaceRig(
  variant: PaintedVariant,
  headBone: THREE.Bone,
  trackGeo: <T extends THREE.BufferGeometry>(g: T) => T,
  trackMat: <T extends THREE.Material>(m: T) => T
): PaintedFaceRig {
  const spec = FACE_SPECS[variant];
  const skinMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: spec.skinHex,
      roughness: 0.84,
      metalness: 0.0,
      emissive: spec.skinHex,
      emissiveIntensity: 0.14,
      side: THREE.DoubleSide,
    })
  );
  const lashMat = trackMat(
    new THREE.MeshBasicMaterial({
      color: spec.lashHex,
      side: THREE.DoubleSide,
    })
  );
  const catchMat = trackMat(
    new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: spec.catchOpacity,
      depthWrite: false,
    })
  );
  const blushMat = trackMat(
    new THREE.MeshBasicMaterial({
      map: createBlushTexture(),
      transparent: true,
      opacity: 0,
      depthWrite: false,
    })
  );

  const upperShellGeo = trackGeo(createEyelidShellGeo(true));
  const lowerShellGeo = trackGeo(createEyelidShellGeo(false));

  const upperLashCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-spec.eyeRx * 1.02, 0.008, 0.006),
    new THREE.Vector3(0, -0.004, 0.016),
    new THREE.Vector3(spec.eyeRx * 1.02, 0.008, 0.006),
  ]);
  const upperLashGeo = trackGeo(new THREE.TubeGeometry(upperLashCurve, 12, 0.0055, 8, false));

  const happyLashCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-spec.eyeRx * 0.94, -0.017, 0.008),
    new THREE.Vector3(0, 0.0, 0.016),
    new THREE.Vector3(spec.eyeRx * 0.94, -0.017, 0.008),
  ]);
  const happyLashGeo = trackGeo(new THREE.TubeGeometry(happyLashCurve, 12, 0.0055, 8, false));

  const catchGeo = trackGeo(new THREE.CircleGeometry(spec.catchR, 16));

  const buildEye = (side: 1 | -1): PaintedFaceEyeRig => {
    const group = new THREE.Group();
    group.position.set(side * spec.eyeX, spec.eyeY, spec.eyeZ);
    group.rotation.set(0, side * spec.eyeYaw, side * spec.eyeRoll);

    const upperLid = new THREE.Mesh(upperShellGeo, skinMat);
    upperLid.position.set(0, spec.eyeRy * 1.04, 0.002);
    upperLid.scale.set(spec.eyeRx * 1.06, spec.eyeRy * 0.04, 1);
    upperLid.visible = false;

    const upperLash = new THREE.Mesh(upperLashGeo, lashMat);
    upperLash.position.set(0, spec.eyeRy * 1.04, 0.004);
    upperLash.visible = false;

    const happyLid = new THREE.Mesh(lowerShellGeo, skinMat);
    happyLid.position.set(0, -spec.eyeRy * 1.18, 0.002);
    happyLid.scale.set(spec.eyeRx, spec.eyeRy * 0.04, 1);
    happyLid.visible = false;

    const happyLash = new THREE.Mesh(happyLashGeo, lashMat);
    happyLash.position.set(0, -spec.eyeRy, 0.005);
    happyLash.visible = false;

    const catchlight = new THREE.Mesh(catchGeo, catchMat);
    const cbX = spec.catchX;
    const cbY = spec.catchY;
    const cbZ = 0.005;
    catchlight.position.set(cbX, cbY, cbZ);

    group.add(upperLid, upperLash, happyLid, happyLash, catchlight);
    headBone.add(group);
    return {
      group,
      upperLid,
      upperLash,
      happyLid,
      happyLash,
      catchlight,
      eyeRx: spec.eyeRx,
      eyeRy: spec.eyeRy,
      catchBaseX: cbX,
      catchBaseY: cbY,
      catchBaseZ: cbZ,
    };
  };

  const leftEye = buildEye(1);
  const rightEye = buildEye(-1);

  const blushGeo = trackGeo(new THREE.PlaneGeometry(0.095, 0.068));
  const blushL = new THREE.Mesh(blushGeo, blushMat);
  blushL.position.set(spec.cheekX, spec.cheekY, spec.cheekZ);
  blushL.rotation.y = spec.eyeYaw * 1.1;
  const blushR = new THREE.Mesh(blushGeo, blushMat);
  blushR.position.set(-spec.cheekX, spec.cheekY, spec.cheekZ);
  blushR.rotation.y = -spec.eyeYaw * 1.1;
  headBone.add(blushL, blushR);

  // Calibrated curved almond mouth overlay wrapping full mouth corners (hidden when silent)
  const mouthGroup = new THREE.Group();
  mouthGroup.position.set(0, spec.mouthY, spec.mouthZ);
  mouthGroup.visible = false;

  const mouthRimGeo = trackGeo(createMouthShellGeo(spec.mouthWrapZ, spec.mouthSmileLift, spec.mouthW * 1.04, spec.mouthW));
  const mouthRimMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: spec.mouthRimHex,
      roughness: 0.84,
      metalness: 0.0,
      emissive: spec.mouthRimHex,
      emissiveIntensity: 0.14,
      side: THREE.DoubleSide,
    })
  );
  const mouthRim = new THREE.Mesh(mouthRimGeo, mouthRimMat);
  mouthRim.scale.set(1, spec.mouthH, 1);

  const mouthCavityGeo = trackGeo(createMouthShellGeo(spec.mouthWrapZ, spec.mouthSmileLift, spec.mouthW * 0.92, spec.mouthW));
  const mouthCavityMat = trackMat(
    new THREE.MeshBasicMaterial({
      color: spec.mouthCavityHex,
      side: THREE.DoubleSide,
    })
  );
  const mouthCavity = new THREE.Mesh(mouthCavityGeo, mouthCavityMat);
  mouthCavity.position.z = 0.003;
  mouthCavity.scale.set(1, spec.mouthH * 0.68, 1);

  const mouthTongueGeo = trackGeo(new THREE.CircleGeometry(0.64, 16, 0, Math.PI));
  const mouthTongueMat = trackMat(
    new THREE.MeshBasicMaterial({
      color: 0xe27b8f,
      side: THREE.DoubleSide,
    })
  );
  const mouthTongue = new THREE.Mesh(mouthTongueGeo, mouthTongueMat);
  mouthTongue.position.set(0, -spec.mouthH * 0.28, 0.006);
  mouthTongue.scale.set(spec.mouthW * 0.62, spec.mouthH * 0.42, 1);
  mouthGroup.add(mouthRim, mouthCavity, mouthTongue);
  headBone.add(mouthGroup);

  return {
    leftEye,
    rightEye,
    blushMat,
    blushL,
    blushR,
    mouthGroup,
    mouthRim,
    mouthCavity,
    mouthTongue,
  };
}

function updatePaintedFaceExpression(
  rig: PaintedMiraRig,
  elapsed: number,
  dt: number,
  pointerX: number,
  pointerY: number,
  gazeOffsetX: number,
  gazeOffsetY: number
): void {
  const { face, activity, variant } = rig;
  const spec = FACE_SPECS[variant];

  // Trigger natural welcome blink when hover starts or celebration bounce launches
  const hoverStarted = rig.hoverAmount > 0.35 && !rig.wasHovered;
  const bounceStarted = rig.bounceOffset > 0.025 && rig.prevBounceOffset <= 0.025;
  rig.wasHovered = rig.hoverAmount > 0.35;
  rig.prevBounceOffset = rig.bounceOffset;

  if ((hoverStarted || bounceStarted) && elapsed - rig.blinkStartAt > 0.45) {
    rig.blinkStartAt = elapsed;
    rig.doubleBlinkQueued = false;
  }

  // Automatic non-robotic biological blink scheduler (~3.2s..5.2s interval + occasional double-blink)
  if (rig.forcedBlink === null && dt > 0.0005) {
    if (elapsed >= rig.nextBlinkAt) {
      rig.blinkStartAt = elapsed;
      const hash = Math.abs(Math.sin(elapsed * 12.9898) * 43758.5453) % 1;
      rig.doubleBlinkQueued = hash < 0.20;
      rig.nextBlinkAt = elapsed + 3.0 + (hash * 2.2);
    }
  }

  // Compute instantaneous blink curve [0..1] (close 70ms -> hold 35ms -> open 105ms)
  let blinkVal = 0;
  if (rig.forcedBlink !== null) {
    blinkVal = THREE.MathUtils.clamp(rig.forcedBlink, 0, 1);
  } else {
    const sinceBlink = elapsed - rig.blinkStartAt;
    const evalCurve = (t: number): number => {
      if (t < 0 || t > 0.21) return 0;
      if (t < 0.07) return smoothstep(0, 0.07, t);
      if (t < 0.105) return 1;
      return 1 - smoothstep(0.105, 0.21, t);
    };
    blinkVal = evalCurve(sinceBlink);
    if (rig.doubleBlinkQueued && sinceBlink >= 0.27 && sinceBlink <= 0.48) {
      blinkVal = Math.max(blinkVal, evalCurve(sinceBlink - 0.27));
    }
  }

  // Smooth expression targets per activity & hover/bounce state
  const isCelebrate =
    activity === 'celebrate' ||
    activity === 'happy_dance' ||
    activity === 'twirl' ||
    activity === 'clap' ||
    activity === 'jazz_hands' ||
    activity === 'star_jump';
  const isGreet =
    activity === 'greet' ||
    activity === 'wave_double' ||
    activity === 'heart_hands' ||
    activity === 'peace_pose' ||
    activity === 'peek_a_boo' ||
    activity === 'nod_yes' ||
    activity === 'dj_groove' ||
    activity === 'bow';
  const isThinking =
    activity === 'thinking' ||
    activity === 'shrug' ||
    activity === 'head_shake';
  const isSearching =
    activity === 'searching' ||
    activity === 'tiptoe_sneak' ||
    activity === 'salute' ||
    activity === 'superhero';
  const isReading = activity === 'reading';
  const isSereneClosed = activity === 'meditate' || activity === 'sleepy_yawn';

  const targetHappy = isCelebrate
    ? 0.88 + 0.10 * Math.sin(elapsed * 4.2)
    : isGreet
      ? 0.56 + rig.hoverAmount * 0.22
      : activity === 'stretch'
        ? 0.36
        : rig.hoverAmount * 0.28;
  const targetFocus = isSearching ? 0.72 : isReading ? 0.35 : 0;
  const targetThink = isThinking ? 1.0 : 0;
  const targetSquint = isSereneClosed
    ? 0.62
    : isSearching
      ? 0.18
      : isThinking
        ? 0.16
        : isReading
          ? 0.14
          : 0;
  const targetBlush = Math.min(
    0.62,
    (activity === 'heart_hands'
      ? 0.55
      : isCelebrate
        ? 0.42
        : isGreet
          ? 0.34
          : 0) +
      rig.hoverAmount * 0.24,
  );

  const smoothRate = dt > 0.0005 ? 1 - Math.exp(-12 * dt) : 1;
  rig.exprSmoothHappy = THREE.MathUtils.lerp(rig.exprSmoothHappy, targetHappy, smoothRate);
  rig.exprSmoothFocus = THREE.MathUtils.lerp(rig.exprSmoothFocus, targetFocus, smoothRate);
  rig.exprSmoothThink = THREE.MathUtils.lerp(rig.exprSmoothThink, targetThink, smoothRate);
  rig.exprSmoothSquint = THREE.MathUtils.lerp(rig.exprSmoothSquint, targetSquint, smoothRate);
  rig.exprSmoothBlush = THREE.MathUtils.lerp(rig.exprSmoothBlush, targetBlush, smoothRate);

  // Upper eyelid drop combines blink + focused squint (+ asymmetric thoughtful squint during thinking),
  // while joyful celebrate/greet peaks lift the bottom ^ ^ happy cheek arcs
  const happyArcLift = Math.max(0, rig.exprSmoothHappy - 0.32) * 0.75 * (1 - blinkVal * 0.7);
  const eyeTargets: Array<[PaintedFaceEyeRig, number]> = [
    [
      face.leftEye,
      THREE.MathUtils.clamp(
        Math.max(blinkVal, (rig.exprSmoothSquint * (1 - rig.exprSmoothThink * 0.55)) * (1 - happyArcLift * 0.8)),
        0,
        1
      ),
    ],
    [
      face.rightEye,
      THREE.MathUtils.clamp(
        Math.max(blinkVal, (rig.exprSmoothSquint + rig.exprSmoothThink * 0.14) * (1 - happyArcLift * 0.8)),
        0,
        1
      ),
    ],
  ];

  // Apply to both eyes with subtle gaze tracking on catchlights
  const gazeX = THREE.MathUtils.clamp(pointerX * 0.010 + gazeOffsetX * 0.014, -0.022, 0.022);
  const gazeY = THREE.MathUtils.clamp(pointerY * 0.008 + gazeOffsetY * 0.012, -0.018, 0.018);

  for (const [eye, upperDrop] of eyeTargets) {
    const catchScale =
      (1 + rig.hoverAmount * 0.24 + rig.exprSmoothHappy * 0.18) *
      (1 - smoothstep(0.35, 0.65, Math.max(upperDrop, happyArcLift)));
    const showUpper = upperDrop > 0.025;
    eye.upperLid.visible = showUpper;
    eye.upperLash.visible = showUpper;
    if (showUpper) {
      const hSpan = eye.eyeRy * (0.24 + 1.88 * upperDrop) * (1 - happyArcLift * 0.18);
      eye.upperLid.scale.set(eye.eyeRx * 1.06, hSpan, 1);
      eye.upperLash.position.y = eye.eyeRy * 1.04 - hSpan;
      eye.upperLash.scale.set(1, 0.72 + upperDrop * 0.45, 1);
    }

    const showHappy = happyArcLift > 0.04;
    eye.happyLid.visible = showHappy;
    eye.happyLash.visible = showHappy;
    if (showHappy) {
      // Base sits at -1.18*eyeRy (below full painted eye); height rises smoothly so ZERO eye peeks below!
      const riseH = eye.eyeRy * (0.24 + 1.08 * happyArcLift);
      eye.happyLid.scale.set(eye.eyeRx * 1.04, riseH, 1);
      eye.happyLash.position.y = -eye.eyeRy * 1.18 + riseH;
      eye.happyLash.scale.set(1, 0.72 + happyArcLift * 0.45, 1);
    }

    eye.catchlight.visible = catchScale > 0.08;
    if (eye.catchlight.visible) {
      eye.catchlight.position.set(eye.catchBaseX + gazeX, eye.catchBaseY + gazeY, eye.catchBaseZ);
      eye.catchlight.scale.setScalar(catchScale);
    }
  }

  // Cheek blush opacity
  face.blushMat.opacity = rig.exprSmoothBlush;
  face.blushL.visible = rig.exprSmoothBlush > 0.01;
  face.blushR.visible = rig.exprSmoothBlush > 0.01;
  const _blushScale = 0.94 + rig.exprSmoothBlush * 0.16;
  face.blushL.scale.setScalar(_blushScale);
  face.blushR.scale.setScalar(_blushScale);

  // Continuous expressive mouth-moving loop while TTS is talking back, modulated by live audio RMS
  const talkLoop = rig.isSpeaking
    ? 0.26 +
      0.34 * (0.5 + 0.5 * Math.sin(elapsed * 13.8)) +
      0.20 * (0.5 + 0.5 * Math.sin(elapsed * 22.6 + 0.7))
    : 0;
  const targetSpeech = THREE.MathUtils.clamp(
    Math.max(rig.speechLevel, talkLoop * (0.72 + 0.28 * rig.speechLevel)),
    0,
    1
  );
  const speechRate = dt > 0.0005 ? 1 - Math.exp((targetSpeech > rig.smoothSpeech ? -26 : -14) * dt) : 1;
  rig.smoothSpeech = THREE.MathUtils.lerp(rig.smoothSpeech, targetSpeech, speechRate);
  const showMouth = rig.isSpeaking || rig.smoothSpeech > 0.03;
  face.mouthGroup.visible = showMouth;
  if (showMouth) {
    const syllableRipple = 0.82 + 0.18 * Math.sin(elapsed * 21.0);
    const open = THREE.MathUtils.clamp(rig.smoothSpeech * syllableRipple, 0, 1);
    const widthScale = 0.94 + 0.08 * open;
    const rimH = spec.mouthH * (0.76 + 0.56 * open);
    const cavH = spec.mouthH * (0.28 + 0.84 * open);
    face.mouthRim.scale.set(widthScale, rimH, 1);
    face.mouthCavity.scale.set(widthScale, cavH, 1);
    face.mouthTongue.visible = open > 0.26;
    face.mouthTongue.position.y = -cavH * 0.42;
    face.mouthTongue.scale.set(
      spec.mouthW * (0.50 + 0.14 * open),
      spec.mouthH * (0.18 + 0.28 * open),
      1
    );
  }
}

export function createPaintedCompanionViewportRig(
  variant: PaintedVariant,
  initialActivity: CompanionActivity,
  pose: CompanionPoseMode
): { group: THREE.Group; rig: PaintedMiraRig; dispose: () => void } | null {
  const asset = cachedAssets[variant];
  if (!asset) return null;

  const localGeos: THREE.BufferGeometry[] = [];
  const localMats: THREE.Material[] = [];
  const trackGeo = <T extends THREE.BufferGeometry>(g: T): T => {
    localGeos.push(g);
    return g;
  };
  const trackMat = <T extends THREE.Material>(m: T): T => {
    localMats.push(m);
    return m;
  };

  const mat = trackMat(
    new THREE.MeshStandardMaterial({
      map: asset.texture,
      roughness: 0.84,
      metalness: 0.0,
      flatShading: variant === 'koda',
      emissive: 0xffffff,
      emissiveMap: asset.texture,
      emissiveIntensity: 0.14,
    })
  );

  const hipsBaseY = variant === 'koda' ? 0.52 : 0.56;
  const { skeleton, bones, rootBone } = buildSkeleton(variant);
  const skinnedMesh = new THREE.SkinnedMesh(asset.geometry, mat);
  skinnedMesh.frustumCulled = false;
  skinnedMesh.add(rootBone);
  skinnedMesh.bind(skeleton);

  const root = new THREE.Group();
  const innerGroup = new THREE.Group();
  innerGroup.position.set(0, WORLD_Y_SHIFT, 0);
  root.add(innerGroup);
  innerGroup.add(skinnedMesh);

  if (variant === 'koda') {
    const wireMat = trackMat(
      new THREE.MeshBasicMaterial({
        color: 0x1e293b,
        wireframe: true,
        transparent: true,
        opacity: 0.16,
      })
    );
    const wireMesh = new THREE.SkinnedMesh(asset.geometry, wireMat);
    wireMesh.frustumCulled = false;
    wireMesh.bind(skeleton);
    innerGroup.add(wireMesh);
  }

  if (pose === 'full' && typeof document !== 'undefined') {
    const shadowCanvas = document.createElement('canvas');
    shadowCanvas.width = 96;
    shadowCanvas.height = 96;
    const ctx = shadowCanvas.getContext('2d');
    if (ctx) {
      const grad = ctx.createRadialGradient(48, 48, 6, 48, 48, 44);
      grad.addColorStop(0, 'rgba(20, 20, 22, 0.22)');
      grad.addColorStop(0.6, 'rgba(20, 20, 22, 0.08)');
      grad.addColorStop(1, 'rgba(20, 20, 22, 0)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 96, 96);
      const tex = new THREE.CanvasTexture(shadowCanvas);
      tex.colorSpace = THREE.SRGBColorSpace;
      const shMat = trackMat(new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }));
      const sh = new THREE.Mesh(trackGeo(new THREE.PlaneGeometry(1.25, 1.25)), shMat);
      sh.rotation.x = -Math.PI / 2;
      sh.position.y = -1.13;
      root.add(sh);
    }
  }

  const props = buildPaintedProps(trackGeo, trackMat);
  bones.HandL.add(props.magGroup);
  innerGroup.add(props.webGroup, props.bookGroup, props.keyboardGroup, props.sparkleGroup);
  const face = buildPaintedFaceRig(variant, bones.Head, trackGeo, trackMat);

  const lastBoneQuats: Record<string, THREE.Quaternion> = {};
  for (const [bName, b] of Object.entries(bones)) {
    lastBoneQuats[bName] = b.quaternion.clone();
  }

  const rig: PaintedMiraRig = {
    kind: 'painted_mira',
    variant,
    hipsBaseY,
    activity: initialActivity,
    pose,
    root,
    innerGroup,
    skinnedMesh,
    bones,
    face,
    magGroup: props.magGroup,
    lensGleam: props.lensGleam,
    webGroup: props.webGroup,
    webOrbitRing: props.webOrbitRing,
    bookGroup: props.bookGroup,
    turningPagePivot: props.turningPagePivot,
    turningPageMat: props.turningPageMat,
    keyboardGroup: props.keyboardGroup,
    keyboardKeys: props.keyboardKeys,
    sparkleGroup: props.sparkleGroup,
    sparkleStar: props.sparkleStar,
    lastBoneQuats,
    lastHipsY: hipsBaseY,
    hasInitialPose: false,
    wasHovered: false,
    prevBounceOffset: 0,
    blinkStartAt: -1,
    nextBlinkAt: 2.2,
    doubleBlinkQueued: false,
    forcedBlink: null,
    exprSmoothSquint: 0,
    exprSmoothHappy: 0,
    exprSmoothThink: 0,
    exprSmoothFocus: 0,
    exprSmoothBlush: 0,
    isSpeaking: false,
    speechLevel: 0,
    smoothSpeech: 0,
    currentYaw: 0,
    currentPitch: 0,
    headYaw: 0,
    headPitch: 0,
    bounceVelocity: 0,
    bounceOffset: 0,
    hoverAmount: 0,
    baseY: WORLD_Y_SHIFT,
  };

  applyPaintedMiraActivityProps(rig, initialActivity);
  updatePaintedMiraAnimation(rig, 0, 0, 0, 0, 0, 0, false, false);

  const dispose = () => {
    for (const g of localGeos) g.dispose();
    for (const m of localMats) m.dispose();
  };

  return { group: root, rig, dispose };
}

export function applyPaintedMiraActivityProps(rig: PaintedMiraRig, activity: CompanionActivity): void {
  rig.activity = activity;
  rig.magGroup.visible = activity === 'searching';
  rig.webGroup.visible = activity === 'searching';
  rig.bookGroup.visible = activity === 'reading';
  rig.keyboardGroup.visible = activity === 'typing';
  rig.sparkleGroup.visible = false;
}

export function updatePaintedMiraAnimation(
  rig: PaintedMiraRig,
  elapsed: number,
  delta: number,
  pointerX: number,
  pointerY: number,
  targetDragYaw: number,
  targetDragPitch: number,
  isHovered: boolean,
  reducedMotion: boolean
): void {
  const dt = Math.min(delta, 0.05);
  rig.currentYaw = THREE.MathUtils.damp(rig.currentYaw, targetDragYaw, 8, dt);
  rig.currentPitch = THREE.MathUtils.damp(rig.currentPitch, targetDragPitch, 8, dt);
  rig.hoverAmount = THREE.MathUtils.damp(rig.hoverAmount, isHovered ? 1 : 0, 7, dt);

  rig.root.rotation.y = rig.currentYaw;
  rig.root.rotation.x = rig.currentPitch;

  if (rig.bounceOffset > 0 || rig.bounceVelocity !== 0) {
    rig.bounceOffset += rig.bounceVelocity * dt;
    rig.bounceVelocity -= 12.0 * dt;
    if (rig.bounceOffset <= 0) {
      rig.bounceOffset = 0;
      rig.bounceVelocity = 0;
    }
  }

  const { bones } = rig;
  for (const b of Object.values(bones)) b.rotation.set(0, 0, 0);
  bones.Root.position.set(0, 0, 0);
  bones.Hips.position.set(0, rig.hipsBaseY, 0);
  const isKoda = rig.variant === 'koda';

  const idleScale = reducedMotion ? 0.35 : 1;
  const breathe = Math.sin(elapsed * 2.8) * idleScale;
  rig.innerGroup.position.y =
    rig.baseY + breathe * 0.015 + rig.hoverAmount * 0.022 + rig.bounceOffset;
  rig.innerGroup.scale.setScalar(1 + rig.hoverAmount * 0.02);

  const desiredHeadYaw = THREE.MathUtils.clamp(pointerX * 0.36, -0.4, 0.4);
  const desiredHeadPitch = THREE.MathUtils.clamp(-pointerY * 0.2, -0.22, 0.22);
  rig.headYaw = THREE.MathUtils.damp(rig.headYaw, desiredHeadYaw, 7, dt);
  rig.headPitch = THREE.MathUtils.damp(rig.headPitch, desiredHeadPitch, 7, dt);

  const mode = rig.activity;
  const bustLift = rig.pose === 'bust' ? 0.08 : 0;

  // Base cursor head follow
  bones.Head.rotation.set(
    rig.headPitch + Math.sin(elapsed * 1.4) * 0.02 * idleScale,
    rig.headYaw + Math.sin(elapsed * 1.4) * 0.022 * idleScale,
    Math.sin(elapsed * 1.4) * 0.014 * idleScale
  );

  let magScanNorm = 0;
  if (mode === 'searching') {
    // Seamless detective web search: face lowered looking down at glowing bluish-white SVG web sign at stomach height,
    // holding the magnifying glass low over the web globe as it sweeps continuously left-to-right (period = 2*PI/1.65).
    const scanT = elapsed * 1.65;
    const scanX = Math.sin(scanT) + 0.14 * Math.sin(scanT * 2.0);
    const scanNorm = THREE.MathUtils.clamp(scanX / 1.1, -1, 1);
    magScanNorm = scanNorm;
    const scanArc = Math.cos(scanT * 2.0) * 0.04;
    const stepBob = (0.5 - 0.5 * Math.cos(scanT * 2.0)) * 0.014;

    bones.Spine.rotation.set(0.11, scanNorm * 0.07, -scanNorm * 0.018);
    bones.Chest.rotation.set(0.06, scanNorm * 0.04, 0);
    rig.innerGroup.position.y += stepBob;

    // Keep glowing bluish-white SVG web sign completely still & facing straight forward cleanly at stomach height
    rig.webGroup.position.set(0.0, 0.68 + bustLift * 0.65, 0.44);
    rig.webGroup.rotation.set(0, 0, 0);
    rig.webOrbitRing.rotation.set(0.28, -0.32, 0);

    if (isKoda) {
      bones.ShoulderR.rotation.z = 0.14;
      bones.UpperArmR.rotation.set(0.14 - scanNorm * 0.05, 0.20, 1.06);
      bones.ForearmR.rotation.set(0.08, 0.42, 0.18);

      // Left arm holds magnifying glass right below eyes at forward distance, clearly above static web sign
      bones.ShoulderL.rotation.set(0, -0.26, 0.08);
      bones.UpperArmL.rotation.set(-0.04, -1.22 + scanNorm * 0.14, -0.06 + bustLift * 0.18 + scanArc);
      bones.ForearmL.rotation.set(0.04, -0.14, 0.36 + bustLift * 0.10);
      bones.HandL.rotation.set(0, 0, 0);
    } else {
      bones.ShoulderR.rotation.z = 0.16;
      bones.UpperArmR.rotation.set(0.20 - scanNorm * 0.05, 0.36, 1.04);
      bones.ForearmR.rotation.set(0.10, 0.86, 0.22);

      bones.ShoulderL.rotation.set(0, -0.26, 0.08);
      bones.UpperArmL.rotation.set(-0.04, -1.22 + scanNorm * 0.14, -0.04 + bustLift * 0.18 + scanArc);
      bones.ForearmL.rotation.set(0.04, -0.14, 0.36 + bustLift * 0.12);
      bones.HandL.rotation.set(0, 0, 0);
    }

    // Head tilts forward-down looking through the magnifying glass toward the static web emblem
    bones.Head.rotation.set(
      rig.headPitch * 0.14 + 0.30 + scanArc * 0.40,
      rig.headYaw * 0.14 + scanNorm * 0.16,
      -scanNorm * 0.04
    );
  } else if (mode === 'reading') {
    const cycle = elapsed % 3.2;
    const isTurning = cycle > 1.85;
    const turnT = isTurning ? (cycle - 1.85) / 1.35 : 0;
    const flipFrac = Math.min(1, turnT / 0.66);
    const flipSmooth = flipFrac * flipFrac * (3 - 2 * flipFrac);
    const returnFrac = Math.max(0, (turnT - 0.66) / 0.34);
    const returnSmooth = returnFrac * returnFrac * (3 - 2 * returnFrac);
    const handSweep = isTurning ? (turnT <= 0.66 ? flipSmooth : 1 - returnSmooth) : 0;
    const handArc = isTurning ? Math.sin(Math.min(1, turnT / 0.72) * Math.PI) : 0;
    // Smooth connected periodic head scan (-0.20 at cycle=0 -> +0.20 at cycle=1.85 -> -0.20 at turnT>=0.66 -> wraps seamlessly)
    const readScan = isTurning
      ? THREE.MathUtils.lerp(0.20, -0.20, flipSmooth)
      : THREE.MathUtils.lerp(-0.20, 0.20, smoothstep(0, 1.85, cycle));

    // Smooth opacity fade on settled page while invisible reset happens at 0.78..0.85, then fades in flush on right wing
    let pageOpacity = 1;
    let pageAngle = 0.24;
    if (isTurning) {
      if (turnT <= 0.66) {
        pageAngle = THREE.MathUtils.lerp(0.24, Math.PI - 0.24, flipSmooth);
        pageOpacity = 1;
      } else if (turnT <= 0.80) {
        pageAngle = Math.PI - 0.24;
        pageOpacity = 1 - smoothstep(0.66, 0.80, turnT);
      } else {
        pageAngle = 0.24;
        pageOpacity = smoothstep(0.84, 1.0, turnT);
      }
    }

    rig.bookGroup.position.set(0, (isKoda ? 0.74 : 0.78) + bustLift * 1.1, isKoda ? 0.43 : 0.44);
    rig.bookGroup.rotation.x = isKoda ? 0.46 : 0.50;
    rig.turningPagePivot.rotation.z = pageAngle;
    rig.turningPagePivot.position.y = 0.045 + handArc * 0.032;
    rig.turningPageMat.opacity = pageOpacity;

    bones.Spine.rotation.x = 0.08;
    bones.Head.rotation.set(
      rig.headPitch * 0.15 + (isKoda ? 0.30 : 0.34) + Math.sin((cycle / 3.2) * Math.PI * 2) * 0.025 + handArc * 0.04,
      rig.headYaw * 0.15 + readScan,
      -handArc * 0.07
    );

    if (isKoda) {
      bones.ShoulderR.rotation.z = 0.04;
      bones.UpperArmR.rotation.set(0.18, 0.94, 0.74 - bustLift * 0.45);
      bones.ForearmR.rotation.set(0.08, 0.44, 0.04);

      bones.ShoulderL.rotation.z = -0.04;
      bones.UpperArmL.rotation.set(0.15 - handArc * 0.22, -0.88 - handSweep * 0.26, -0.74 + handArc * 0.26 + bustLift * 0.45);
      bones.ForearmL.rotation.set(0.08, -0.54 - handArc * 0.26, 0.12 + handSweep * 0.22);
    } else {
      bones.ShoulderR.rotation.z = 0.08;
      bones.UpperArmR.rotation.set(0.22, 0.85, 0.74 - bustLift * 0.5);
      bones.ForearmR.rotation.set(0.1, 0.52, -0.12);

      bones.ShoulderL.rotation.z = -0.05;
      bones.UpperArmL.rotation.set(0.18 - handArc * 0.22, -0.82 - handSweep * 0.28, -0.68 + handArc * 0.25 + bustLift * 0.5);
      bones.ForearmL.rotation.set(0.1, -0.65 - handArc * 0.28, 0.18 + handSweep * 0.22);
    }
  } else if (mode === 'typing') {
    const cycle = elapsed % 2.8;
    // Continuous periodic burst & enter-hit envelopes so typing loops seamlessly with zero angle snap
    const burstEnv = smoothstep(0.0, 0.24, cycle) * (1 - smoothstep(2.02, 2.26, cycle));
    const enterHit = cycle >= 2.22 && cycle <= 2.76 ? Math.sin(((cycle - 2.22) / 0.54) * Math.PI) : 0;
    const leftTap = Math.sin(elapsed * 15) * 0.16 * burstEnv;
    const rightTap = Math.sin(elapsed * 15 + Math.PI * 0.9) * 0.16 * burstEnv;

    bones.Spine.rotation.x = 0.08;
    bones.Head.rotation.set(
      rig.headPitch * 0.2 + 0.22 + Math.abs(leftTap) * 0.08,
      rig.headYaw * 0.2 + Math.sin((cycle / 2.8) * Math.PI * 2) * 0.075,
      0
    );

    rig.keyboardGroup.position.set(0, (isKoda ? 0.67 : 0.69) + bustLift * 1.15 - enterHit * 0.015, isKoda ? 0.35 : 0.38);
    rig.keyboardGroup.rotation.x = isKoda ? 0.18 : 0.20;

    if (isKoda) {
      bones.ShoulderR.rotation.set(0, 0.18, 0.02);
      bones.UpperArmR.rotation.set(0.06, 1.04, 0.62 - bustLift * 0.40);
      bones.ForearmR.rotation.set(0.04 + rightTap - enterHit * 0.16, 0.54, -0.10);
      bones.HandR.rotation.set(0, 0, -0.16);

      bones.ShoulderL.rotation.set(0, -0.18, -0.02);
      bones.UpperArmL.rotation.set(0.06, -1.04, -0.62 + bustLift * 0.40);
      bones.ForearmL.rotation.set(0.04 + leftTap, -0.54, 0.10);
      bones.HandL.rotation.set(0, 0, 0.16);
    } else {
      bones.ShoulderR.rotation.set(0, 0.16, 0.04);
      bones.UpperArmR.rotation.set(0.08, 0.94, 0.62 - bustLift * 0.40);
      bones.ForearmR.rotation.set(0.06 + rightTap - enterHit * 0.16, 0.55, -0.12);
      bones.HandR.rotation.set(0, 0, -0.14);

      bones.ShoulderL.rotation.set(0, -0.16, -0.04);
      bones.UpperArmL.rotation.set(0.08, -0.94, -0.62 + bustLift * 0.40);
      bones.ForearmL.rotation.set(0.06 + leftTap, -0.55, 0.12);
      bones.HandL.rotation.set(0, 0, 0.14);
    }

    const activeLeftCol = Math.floor((elapsed * 5.8) % 3);
    const activeLeftRow = Math.floor((elapsed * 2.9) % 2);
    const activeRightCol = enterHit > 0.18 ? 5 : 3 + Math.floor((elapsed * 6.2) % 3);
    const activeRightRow = enterHit > 0.18 ? 1 : Math.floor((elapsed * 3.3 + 1) % 2);
    let idx = 0;
    for (let r = 0; r < 2; r++) {
      for (let c = 0; c < 6; c++) {
        let press = 0;
        if (burstEnv > 0.05 && c === activeLeftCol && r === activeLeftRow && leftTap > 0.02) {
          press = leftTap * 0.14;
        } else if (((burstEnv > 0.05 && rightTap > 0.02) || enterHit > 0.18) && c === activeRightCol && r === activeRightRow) {
          press = Math.max(burstEnv > 0.05 ? rightTap : 0, enterHit * 0.18) * 0.15;
        }
        _dummy.position.set(-0.325 + c * 0.13, 0.036 - press, -0.056 + r * 0.112);
        _dummy.updateMatrix();
        rig.keyboardKeys.setMatrixAt(idx, _dummy.matrix);
        _keyCol.setHex(KEY_PALETTE[(r * 3 + c) % KEY_PALETTE.length]);
        if (press > 0.006) _keyCol.lerp(_whiteCol, Math.min(press * 26, 0.78));
        rig.keyboardKeys.setColorAt(idx, _keyCol);
        idx++;
      }
    }
    rig.keyboardKeys.instanceMatrix.needsUpdate = true;
    if (rig.keyboardKeys.instanceColor) rig.keyboardKeys.instanceColor.needsUpdate = true;
  } else if (mode === 'thinking') {
    const cycle = elapsed % 3.6;
    const isAha = cycle > 2.55;
    const ahaEnv = isAha ? Math.sin(((cycle - 2.55) / 1.05) * Math.PI) : 0;
    const pulse = Math.sin((cycle / 3.6) * Math.PI * 2);

    bones.Spine.rotation.set(0.03, 0.06, 0);
    bones.Head.rotation.set(
      rig.headPitch * 0.25 + 0.06 + (isAha ? Math.sin(((cycle - 2.55) / 1.05) * Math.PI * 2) * 0.08 * ahaEnv : 0),
      rig.headYaw * 0.25 + 0.11,
      0.06 + (1 - ahaEnv) * Math.sin((cycle / 3.6) * Math.PI * 2) * 0.05
    );
    rig.innerGroup.position.y += ahaEnv * 0.032;

    // Right arm folded forward CLEAR OF TORSO (z >= 0.24) with right wrist directly below left elbow
    bones.ShoulderR.rotation.set(0, 0.95, 0.04);
    bones.UpperArmR.rotation.set(0.10, 1.15, 0.50);
    bones.ForearmR.rotation.set(-0.05, 0.72, -0.15);
    bones.HandR.rotation.set(-0.10, 0.10, 0.10);

    // Left elbow sits above folded right wrist outside sweater front, forearm rises & wrist faces chin
    bones.ShoulderL.rotation.set(0, -1.05, -0.05);
    bones.UpperArmL.rotation.set(0.05 + pulse * 0.02 - ahaEnv * 0.08, -1.05, -0.62);
    bones.ForearmL.rotation.set(0.25, -0.80, 1.48);
    bones.HandL.rotation.set(-1.15, -0.45, 0.10);
    rig.sparkleGroup.visible = false;
  } else if (mode === 'greet') {
    const waveEnv = 0.65 + 0.35 * Math.sin(elapsed * 2.2);
    const waveOsc = Math.sin(elapsed * 8.5) * 0.28 * waveEnv;

    bones.Spine.rotation.z = -0.04;
    bones.Head.rotation.set(-0.04, 0.08 + Math.sin(elapsed * 4.2) * 0.07, -0.09);

    if (isKoda) {
      bones.ShoulderR.rotation.z = 0.14;
      bones.UpperArmR.rotation.set(0.10, 0.14, 1.10);
      bones.ForearmR.rotation.set(0.06, 0.32, 0.14);

      bones.ShoulderL.rotation.set(0, -0.05, 0.12);
      bones.UpperArmL.rotation.set(-0.12, -0.18, 0.36 + waveOsc * 0.24);
      bones.ForearmL.rotation.set(0.0, -0.18, 0.56 + waveOsc * 0.42);
      bones.HandL.rotation.set(0, 0, waveOsc * 0.22);
    } else {
      bones.ShoulderR.rotation.z = 0.18;
      bones.UpperArmR.rotation.set(0.22, 0.38, 1.06);
      bones.ForearmR.rotation.set(0.10, 0.90, 0.22);

      bones.ShoulderL.rotation.z = 0.16;
      bones.UpperArmL.rotation.set(-0.22, -0.24, 0.54 + waveOsc * 0.3);
      bones.ForearmL.rotation.set(0.0, -0.18, 0.52 + waveOsc * 0.6);
    }
  } else if (mode === 'waiting') {
    const beckon = Math.sin(elapsed * 4.0) * 0.14;
    bones.Head.rotation.z += 0.06 + Math.sin(elapsed * 2.0) * 0.04;
    if (isKoda) {
      bones.ShoulderR.rotation.z = 0.14;
      bones.UpperArmR.rotation.set(0.10, 0.14, 1.10);
      bones.ForearmR.rotation.set(0.06, 0.34, 0.14);
      bones.ShoulderL.rotation.set(0, -0.04, 0.10);
      bones.UpperArmL.rotation.set(-0.12, -0.18, 0.30 + beckon * 0.22);
      bones.ForearmL.rotation.set(0, -0.16, 0.52 + beckon);
    } else {
      bones.ShoulderR.rotation.z = 0.18;
      bones.UpperArmR.rotation.set(0.22, 0.38, 1.06);
      bones.ForearmR.rotation.set(0.10, 0.90, 0.22);
      bones.ShoulderL.rotation.z = 0.14;
      bones.UpperArmL.rotation.set(-0.22, -0.22, 0.44 + beckon * 0.3);
      bones.ForearmL.rotation.set(0, -0.16, 0.48 + beckon);
    }
  } else if (mode === 'celebrate') {
    // Grounded, expressive joy/cheer: no jumping — feet stay planted while torso sways warmly,
    // head tilts & nods happily with joyful ^ ^ eyes, and both hands wave rhythmically with excitement.
    const sway = Math.sin(elapsed * 3.6);
    const waveL = Math.sin(elapsed * 7.2);
    const waveR = Math.sin(elapsed * 7.2 + 0.65);
    const happyPulse = 0.5 + 0.5 * Math.sin(elapsed * 3.6 * 2);

    bones.Hips.position.y = rig.hipsBaseY;
    bones.Hips.rotation.set(0, sway * 0.08, sway * 0.035);
    bones.Spine.rotation.set(-0.04 - happyPulse * 0.025, sway * 0.07, sway * 0.055);
    bones.Chest.rotation.set(-0.03, sway * 0.04, 0);
    bones.Head.rotation.set(
      rig.headPitch * 0.25 - 0.05 + Math.sin(elapsed * 7.2) * 0.045,
      rig.headYaw * 0.25 + sway * 0.14,
      -sway * 0.10
    );

    if (isKoda) {
      bones.ShoulderL.rotation.set(0, -0.08, 0.20 + waveL * 0.05);
      bones.UpperArmL.rotation.set(-0.14, -0.24, 0.34 + waveL * 0.16);
      bones.ForearmL.rotation.set(0.06, -0.20, 0.48 + waveL * 0.26);
      bones.HandL.rotation.set(0, 0, waveL * 0.24);

      bones.ShoulderR.rotation.set(0, 0.08, -0.20 - waveR * 0.05);
      bones.UpperArmR.rotation.set(-0.14, 0.24, -0.34 - waveR * 0.16);
      bones.ForearmR.rotation.set(0.06, 0.20, -0.48 - waveR * 0.26);
      bones.HandR.rotation.set(0, 0, -waveR * 0.24);
    } else {
      bones.ShoulderL.rotation.z = 0.18;
      bones.UpperArmL.rotation.set(-0.16, -0.20, 0.48 + waveL * 0.16);
      bones.ForearmL.rotation.set(0, -0.14, 0.42 + waveL * 0.24);
      bones.ShoulderR.rotation.z = -0.18;
      bones.UpperArmR.rotation.set(-0.16, 0.20, -0.48 - waveR * 0.16);
      bones.ForearmR.rotation.set(0, 0.14, -0.42 - waveR * 0.24);
    }
    rig.sparkleGroup.visible = false;
  } else if (mode === 'wave_double') {
    // 1. Cheerful two-handed overhead welcome wave with side-to-side hip sway
    const sway = Math.sin(elapsed * 3.0);
    const wave = Math.sin(elapsed * 9.0) * 0.26;
    bones.Hips.position.y = rig.hipsBaseY + Math.abs(sway) * 0.025;
    bones.Spine.rotation.set(-0.04, sway * 0.06, sway * 0.06);
    bones.Head.rotation.set(-0.05, sway * 0.12, -sway * 0.09);
    bones.ShoulderL.rotation.z = 0.22;
    bones.UpperArmL.rotation.set(-0.14, -0.22, 0.48 + wave * 0.4);
    bones.ForearmL.rotation.set(0, -0.14, 0.42 + wave * 0.65);
    bones.HandL.rotation.set(0, 0, wave * 0.35);
    bones.ShoulderR.rotation.z = -0.22;
    bones.UpperArmR.rotation.set(-0.14, 0.22, -0.48 - wave * 0.4);
    bones.ForearmR.rotation.set(0, 0.14, -0.42 - wave * 0.65);
    bones.HandR.rotation.set(0, 0, -wave * 0.35);
  } else if (mode === 'bow') {
    // 2. Formal courteous welcome bow from the waist
    const cycle = elapsed % 3.4;
    const bowDepth = Math.sin(Math.min(1, cycle / 2.4) * Math.PI);
    const smoothBow = bowDepth * bowDepth * (3 - 2 * bowDepth);
    bones.Spine.rotation.set(0.34 * smoothBow, 0, 0);
    bones.Chest.rotation.set(0.16 * smoothBow, 0, 0);
    bones.Head.rotation.set(0.22 * smoothBow, rig.headYaw * 0.25, 0);
    bones.ShoulderL.rotation.z = -0.10;
    bones.UpperArmL.rotation.set(0.16 + 0.22 * smoothBow, -0.35 - 0.25 * smoothBow, -0.95);
    bones.ForearmL.rotation.set(0.10, -0.55 - 0.25 * smoothBow, -0.12);
    bones.ShoulderR.rotation.z = 0.10;
    bones.UpperArmR.rotation.set(0.16 + 0.22 * smoothBow, 0.35 + 0.25 * smoothBow, 0.95);
    bones.ForearmR.rotation.set(0.10, 0.55 + 0.25 * smoothBow, 0.12);
  } else if (mode === 'happy_dance') {
    // 3. Upbeat rhythmic bounce with alternating knee bends & swinging forearms
    const beat = elapsed * 6.0;
    const bounce = 0.5 - 0.5 * Math.cos(beat * 2);
    const side = Math.sin(beat);
    bones.Hips.position.y = rig.hipsBaseY + bounce * 0.065;
    bones.Hips.rotation.set(0, side * 0.14, side * 0.06);
    bones.Spine.rotation.set(-0.04, -side * 0.10, side * 0.08);
    bones.Head.rotation.set(-0.04 + bounce * 0.05, side * 0.12, -side * 0.10);
    bones.ShoulderL.rotation.z = 0.12 + side * 0.12;
    bones.UpperArmL.rotation.set(0.12 - side * 0.22, -0.35, -0.25 + side * 0.42);
    bones.ForearmL.rotation.set(0.08, -0.55, 0.52 + side * 0.25);
    bones.ShoulderR.rotation.z = -0.12 + side * 0.12;
    bones.UpperArmR.rotation.set(0.12 + side * 0.22, 0.35, 0.25 + side * 0.42);
    bones.ForearmR.rotation.set(0.08, 0.55, -0.52 + side * 0.25);
    bones.ThighL.rotation.set(Math.max(0, side) * -0.24, 0, 0.04);
    bones.ShinL.rotation.set(Math.max(0, side) * 0.34, 0, 0);
    bones.ThighR.rotation.set(Math.max(0, -side) * -0.24, 0, -0.04);
    bones.ShinR.rotation.set(Math.max(0, -side) * 0.34, 0, 0);
  } else if (mode === 'twirl') {
    // 4. Graceful 360-degree spin with outstretched arms and light mid-spin lift
    const spinCycle = (elapsed % 2.8) / 2.8;
    const smoothSpin = spinCycle < 0.72
      ? smoothstep(0, 0.72, spinCycle) * Math.PI * 2
      : Math.PI * 2;
    const lift = spinCycle < 0.72 ? Math.sin((spinCycle / 0.72) * Math.PI) : 0;
    bones.Root.rotation.y = smoothSpin;
    bones.Hips.position.y = rig.hipsBaseY + lift * 0.08;
    bones.Spine.rotation.set(-0.05 * lift, 0, Math.sin(elapsed * 3) * 0.04);
    bones.Head.rotation.set(-0.06 * lift, 0, 0.06 * lift);
    bones.ShoulderL.rotation.z = 0.14;
    bones.UpperArmL.rotation.set(-0.06, -0.18, -0.14 + lift * 0.44);
    bones.ForearmL.rotation.set(0, -0.16, 0.18 + lift * 0.16);
    bones.ShoulderR.rotation.z = -0.14;
    bones.UpperArmR.rotation.set(-0.06, 0.18, 0.14 - lift * 0.44);
    bones.ForearmR.rotation.set(0, 0.16, -0.18 - lift * 0.16);
    bones.ThighL.rotation.set(-0.14 * lift, 0, 0.06 * lift);
    bones.ShinL.rotation.set(0.24 * lift, 0, 0);
  } else if (mode === 'salute') {
    // 5. Crisp formal salute showing workspace readiness
    const pulse = 0.5 + 0.5 * Math.sin(elapsed * 2.4);
    bones.Spine.rotation.set(-0.04, 0.04, 0);
    bones.Head.rotation.set(-0.06, rig.headYaw * 0.25, -0.02);
    bones.ShoulderL.rotation.z = -0.14;
    bones.UpperArmL.rotation.set(0.08, -0.12, -1.08);
    bones.ForearmL.rotation.set(0.04, -0.28, -0.12);
    bones.ShoulderR.rotation.set(0, 0.12, -0.16);
    bones.UpperArmR.rotation.set(-0.22, 0.52, -0.18 - pulse * 0.06);
    bones.ForearmR.rotation.set(0.16, 0.92, -1.28);
    bones.HandR.rotation.set(0.05, 0.12, -0.15);
  } else if (mode === 'heart_hands') {
    // 6. Both arms arched overhead forming a warm heart frame
    const heartbeat = 0.5 - 0.5 * Math.cos(elapsed * 4.4);
    bones.Hips.position.y = rig.hipsBaseY + heartbeat * 0.024;
    bones.Spine.rotation.set(-0.04, 0, Math.sin(elapsed * 2.2) * 0.04);
    bones.Head.rotation.set(-0.04, rig.headYaw * 0.3, Math.sin(elapsed * 2.2) * 0.07);
    bones.ShoulderL.rotation.z = 0.26;
    bones.UpperArmL.rotation.set(-0.12, -0.26, 0.72 + heartbeat * 0.06);
    bones.ForearmL.rotation.set(0.08, -0.35, 1.05);
    bones.HandL.rotation.set(0, 0, 0.32);
    bones.ShoulderR.rotation.z = -0.26;
    bones.UpperArmR.rotation.set(-0.12, 0.26, -0.72 - heartbeat * 0.06);
    bones.ForearmR.rotation.set(0.08, 0.35, -1.05);
    bones.HandR.rotation.set(0, 0, -0.32);
  } else if (mode === 'stretch') {
    // 7. Refreshing overhead morning stretch with tiptoe rise
    const stretchEnv = 0.5 - 0.5 * Math.cos(elapsed * 1.9);
    bones.Hips.position.y = rig.hipsBaseY + stretchEnv * 0.055;
    bones.Spine.rotation.set(-0.14 * stretchEnv, 0, Math.sin(elapsed * 1.9) * 0.05);
    bones.Chest.rotation.set(-0.08 * stretchEnv, 0, 0);
    bones.Head.rotation.set(-0.18 * stretchEnv, rig.headYaw * 0.2, 0.04 * Math.sin(elapsed * 1.9));
    bones.ShoulderL.rotation.z = 0.24 * stretchEnv;
    bones.UpperArmL.rotation.set(-0.18 * stretchEnv, -0.14, -0.82 + 1.65 * stretchEnv);
    bones.ForearmL.rotation.set(0, -0.12, 0.14 * stretchEnv);
    bones.ShoulderR.rotation.z = -0.24 * stretchEnv;
    bones.UpperArmR.rotation.set(-0.18 * stretchEnv, 0.14, 0.82 - 1.65 * stretchEnv);
    bones.ForearmR.rotation.set(0, 0.12, -0.14 * stretchEnv);
    bones.FootL.rotation.set(0.24 * stretchEnv, 0, 0);
    bones.FootR.rotation.set(0.24 * stretchEnv, 0, 0);
  } else if (mode === 'shrug') {
    // 8. Expressive curious shrug with palms-up forearms and head tilt
    const shrugEnv = 0.5 - 0.5 * Math.cos(elapsed * 2.8);
    const tilt = Math.sin(elapsed * 1.4);
    bones.Spine.rotation.set(0.03, tilt * 0.05, tilt * 0.04);
    bones.Head.rotation.set(0.04, rig.headYaw * 0.35 + tilt * 0.08, 0.16 * shrugEnv * (tilt >= 0 ? 1 : -1));
    bones.ShoulderL.rotation.z = 0.26 * shrugEnv;
    bones.UpperArmL.rotation.set(0.14, -0.45, -0.78 + 0.36 * shrugEnv);
    bones.ForearmL.rotation.set(0.10, -0.68, 0.54 * shrugEnv);
    bones.HandL.rotation.set(-0.25 * shrugEnv, 0, 0.30 * shrugEnv);
    bones.ShoulderR.rotation.z = -0.26 * shrugEnv;
    bones.UpperArmR.rotation.set(0.14, 0.45, 0.78 - 0.36 * shrugEnv);
    bones.ForearmR.rotation.set(0.10, 0.68, -0.54 * shrugEnv);
    bones.HandR.rotation.set(-0.25 * shrugEnv, 0, -0.30 * shrugEnv);
  } else if (mode === 'nod_yes') {
    // 9. Warm affirmative nod with open welcoming hand gesture
    const nod = Math.sin(elapsed * 6.4);
    bones.Spine.rotation.set(0.04 + Math.max(0, nod) * 0.05, 0, 0);
    bones.Head.rotation.set(0.14 * nod + 0.06, rig.headYaw * 0.3, 0);
    bones.ShoulderL.rotation.z = -0.10;
    bones.UpperArmL.rotation.set(0.16, -0.56, -0.78);
    bones.ForearmL.rotation.set(0.12, -0.52, 0.30 + nod * 0.06);
    bones.ShoulderR.rotation.z = 0.10;
    bones.UpperArmR.rotation.set(0.16, 0.56, 0.78);
    bones.ForearmR.rotation.set(0.12, 0.52, -0.30 - nod * 0.06);
  } else if (mode === 'head_shake') {
    // 10. Polite side-to-side decline with calm palms-forward boundary hands
    const shake = Math.sin(elapsed * 5.6);
    bones.Spine.rotation.set(0.02, -shake * 0.04, 0);
    bones.Head.rotation.set(0.02, shake * 0.28, -shake * 0.05);
    bones.ShoulderL.rotation.z = -0.06;
    bones.UpperArmL.rotation.set(0.18, -0.82, -0.68);
    bones.ForearmL.rotation.set(0.08, -0.42, 0.64 + shake * 0.08);
    bones.ShoulderR.rotation.z = 0.06;
    bones.UpperArmR.rotation.set(0.18, 0.82, 0.68);
    bones.ForearmR.rotation.set(0.08, 0.42, -0.64 + shake * 0.08);
  } else if (mode === 'clap') {
    // 11. Joyful rhythmic two-hand applause with happy bounce
    const clapWave = 0.5 - 0.5 * Math.cos(elapsed * 10.5);
    const bounce = 0.5 - 0.5 * Math.cos(elapsed * 5.25);
    bones.Hips.position.y = rig.hipsBaseY + bounce * 0.036;
    bones.Spine.rotation.set(-0.03, 0, Math.sin(elapsed * 2.6) * 0.04);
    bones.Head.rotation.set(-0.04 + bounce * 0.04, rig.headYaw * 0.25, Math.sin(elapsed * 2.6) * 0.06);
    bones.ShoulderL.rotation.set(0, -0.22, -0.04);
    bones.UpperArmL.rotation.set(0.16, -0.86 - clapWave * 0.22, -0.66);
    bones.ForearmL.rotation.set(0.10, -0.62 - clapWave * 0.24, 0.44);
    bones.ShoulderR.rotation.set(0, 0.22, 0.04);
    bones.UpperArmR.rotation.set(0.16, 0.86 + clapWave * 0.22, 0.66);
    bones.ForearmR.rotation.set(0.10, 0.62 + clapWave * 0.24, -0.44);
  } else if (mode === 'peace_pose') {
    // 12. Cute confident hip-tilt victory stance
    const sway = Math.sin(elapsed * 2.6);
    bones.Hips.rotation.set(0, -0.14, 0.06);
    bones.Spine.rotation.set(-0.04, 0.12, -0.07 + sway * 0.03);
    bones.Head.rotation.set(-0.04, 0.06 + rig.headYaw * 0.25, -0.11 + sway * 0.04);
    bones.ShoulderL.rotation.z = 0.20;
    bones.UpperArmL.rotation.set(-0.14, -0.24, 0.48 + sway * 0.08);
    bones.ForearmL.rotation.set(0.06, -0.22, 0.64);
    bones.ShoulderR.rotation.z = 0.12;
    bones.UpperArmR.rotation.set(0.12, 0.22, 0.82);
    bones.ForearmR.rotation.set(0.14, 0.72, 0.62);
    bones.ThighL.rotation.set(-0.08, 0, 0.08);
    bones.ThighR.rotation.set(0.04, 0, -0.06);
  } else if (mode === 'peek_a_boo') {
    // 13. Playful hands-over-eyes hide followed by a delighted surprise hop
    const cycle = elapsed % 3.2;
    const hideEnv = cycle < 1.5 ? smoothstep(0.0, 0.35, cycle) * (1 - smoothstep(1.2, 1.5, cycle)) : 0;
    const popEnv = cycle >= 1.45 && cycle < 2.6 ? Math.sin(((cycle - 1.45) / 1.15) * Math.PI) : 0;
    bones.Hips.position.y = rig.hipsBaseY + popEnv * 0.09;
    bones.Spine.rotation.set(0.08 * hideEnv - 0.06 * popEnv, 0, 0);
    bones.Head.rotation.set(0.08 * hideEnv - 0.08 * popEnv, rig.headYaw * 0.25, popEnv * 0.08);
    bones.ShoulderL.rotation.z = 0.12 * popEnv;
    bones.UpperArmL.rotation.set(-0.16 * hideEnv, -0.88 * hideEnv - 0.22 * popEnv, -0.42 + 0.88 * popEnv);
    bones.ForearmL.rotation.set(0.16 * hideEnv, -0.86 * hideEnv - 0.16 * popEnv, 1.18 * hideEnv + 0.22 * popEnv);
    bones.ShoulderR.rotation.z = -0.12 * popEnv;
    bones.UpperArmR.rotation.set(-0.16 * hideEnv, 0.88 * hideEnv + 0.22 * popEnv, 0.42 - 0.88 * popEnv);
    bones.ForearmR.rotation.set(0.16 * hideEnv, 0.86 * hideEnv + 0.16 * popEnv, -1.18 * hideEnv - 0.22 * popEnv);
  } else if (mode === 'meditate') {
    // 14. Calm levitating zen float with steady mindful breath
    const hover = Math.sin(elapsed * 1.8);
    bones.Hips.position.y = rig.hipsBaseY + 0.12 + hover * 0.045;
    bones.Spine.rotation.set(0.02 * hover, 0, 0);
    bones.Head.rotation.set(0.05 + 0.02 * hover, rig.headYaw * 0.15, 0);
    bones.ShoulderL.rotation.z = -0.10;
    bones.UpperArmL.rotation.set(0.14, -0.46, -0.82);
    bones.ForearmL.rotation.set(0.12, -0.78, 0.26);
    bones.ShoulderR.rotation.z = 0.10;
    bones.UpperArmR.rotation.set(0.14, 0.46, 0.82);
    bones.ForearmR.rotation.set(0.12, 0.78, -0.26);
    bones.ThighL.rotation.set(-0.56, 0.28, 0.34);
    bones.ShinL.rotation.set(0.95, 0, -0.26);
    bones.ThighR.rotation.set(-0.56, -0.28, -0.34);
    bones.ShinR.rotation.set(0.95, 0, 0.26);
  } else if (mode === 'superhero') {
    // 15. Bold hands-on-hips hero power stance
    const breathHero = Math.sin(elapsed * 2.2);
    bones.Spine.rotation.set(-0.08 - breathHero * 0.02, 0, 0);
    bones.Chest.rotation.set(-0.06, 0, 0);
    bones.Head.rotation.set(-0.08, rig.headYaw * 0.35, 0);
    bones.ShoulderL.rotation.z = -0.06;
    bones.UpperArmL.rotation.set(0.10, -0.22, -0.76);
    bones.ForearmL.rotation.set(0.12, -0.76, -0.66);
    bones.ShoulderR.rotation.z = 0.06;
    bones.UpperArmR.rotation.set(0.10, 0.22, 0.76);
    bones.ForearmR.rotation.set(0.12, 0.76, 0.66);
    bones.ThighL.rotation.set(0, 0, 0.10);
    bones.ThighR.rotation.set(0, 0, -0.10);
  } else if (mode === 'jazz_hands') {
    // 16. Upbeat flutter-wrist jazz hands with orbiting sparkle star
    const flutter = Math.sin(elapsed * 16.0);
    const groove = Math.sin(elapsed * 4.0);
    bones.Hips.position.y = rig.hipsBaseY + Math.abs(groove) * 0.032;
    bones.Spine.rotation.set(-0.05, groove * 0.08, groove * 0.06);
    bones.Head.rotation.set(-0.06, groove * 0.10, -groove * 0.08);
    bones.ShoulderL.rotation.z = 0.16;
    bones.UpperArmL.rotation.set(-0.10, -0.45, 0.18 + groove * 0.14);
    bones.ForearmL.rotation.set(0.08, -0.36, 0.68);
    bones.HandL.rotation.set(0, flutter * 0.32, flutter * 0.28);
    bones.ShoulderR.rotation.z = -0.16;
    bones.UpperArmR.rotation.set(-0.10, 0.45, -0.18 + groove * 0.14);
    bones.ForearmR.rotation.set(0.08, 0.36, -0.68);
    bones.HandR.rotation.set(0, -flutter * 0.32, -flutter * 0.28);
  } else if (mode === 'dj_groove') {
    // 17. Cool musical focus groove with rhythmic head bob
    const beat = elapsed * 5.4;
    const bob = 0.5 - 0.5 * Math.cos(beat);
    const sway = Math.sin(beat * 0.5);
    bones.Hips.position.y = rig.hipsBaseY - bob * 0.035;
    bones.Spine.rotation.set(0.05 * bob, sway * 0.10, sway * 0.05);
    bones.Head.rotation.set(0.14 * bob - 0.04, sway * 0.12, -sway * 0.08);
    bones.ShoulderL.rotation.z = 0.12;
    bones.UpperArmL.rotation.set(-0.10, -0.48, -0.05);
    bones.ForearmL.rotation.set(0.16, -0.78, 1.15);
    bones.ShoulderR.rotation.z = 0.06;
    bones.UpperArmR.rotation.set(0.16 + bob * 0.10, 0.72, 0.66);
    bones.ForearmR.rotation.set(0.10 + Math.sin(beat * 2) * 0.16, 0.48, -0.12);
    bones.ThighL.rotation.set(-0.14 * bob, 0, 0.04);
    bones.ShinL.rotation.set(0.24 * bob, 0, 0);
    bones.ThighR.rotation.set(-0.14 * bob, 0, -0.04);
    bones.ShinR.rotation.set(0.24 * bob, 0, 0);
  } else if (mode === 'tiptoe_sneak') {
    // 18. Playful detective stealth tiptoe step with peering scan
    const step = elapsed * 3.4;
    const s = Math.sin(step);
    bones.Hips.position.y = rig.hipsBaseY - 0.04 + Math.abs(s) * 0.03;
    bones.Spine.rotation.set(0.22, s * 0.10, 0);
    bones.Head.rotation.set(-0.10, Math.sin(elapsed * 1.7) * 0.34, 0);
    bones.ShoulderL.rotation.z = -0.04;
    bones.UpperArmL.rotation.set(0.26 - s * 0.18, -0.52, -0.62);
    bones.ForearmL.rotation.set(0.14, -0.64, 0.42);
    bones.ShoulderR.rotation.z = 0.04;
    bones.UpperArmR.rotation.set(0.26 + s * 0.18, 0.52, 0.62);
    bones.ForearmR.rotation.set(0.14, 0.64, -0.42);
    bones.ThighL.rotation.set(-0.32 * Math.max(0, s) - 0.10, 0, 0.04);
    bones.ShinL.rotation.set(0.54 * Math.max(0, s) + 0.18, 0, 0);
    bones.ThighR.rotation.set(-0.32 * Math.max(0, -s) - 0.10, 0, -0.04);
    bones.ShinR.rotation.set(0.54 * Math.max(0, -s) + 0.18, 0, 0);
  } else if (mode === 'sleepy_yawn') {
    // 19. Cozy late-night sleepy sway and gentle yawn stretch
    const yawn = 0.5 - 0.5 * Math.cos(elapsed * 1.5);
    const sway = Math.sin(elapsed * 1.1) * 0.06;
    bones.Spine.rotation.set(0.06 - 0.10 * yawn, 0, sway);
    bones.Head.rotation.set(0.14 - 0.22 * yawn, rig.headYaw * 0.2, sway * 1.5);
    bones.ShoulderL.rotation.z = -0.08 + 0.14 * yawn;
    bones.UpperArmL.rotation.set(0.10, -0.66 * yawn - 0.12, -0.96 + 0.88 * yawn);
    bones.ForearmL.rotation.set(0.12, -0.78 * yawn - 0.28, 0.92 * yawn);
    bones.ShoulderR.rotation.z = 0.12;
    bones.UpperArmR.rotation.set(0.10, 0.14, 1.06 - 0.22 * yawn);
    bones.ForearmR.rotation.set(0.06, 0.34, 0.14);
  } else if (mode === 'star_jump') {
    // 20. High-energy celebratory star jump
    const jump = 0.5 - 0.5 * Math.cos(elapsed * 5.6);
    bones.Hips.position.y = rig.hipsBaseY + jump * 0.18;
    bones.Spine.rotation.set(-0.08 * jump, 0, 0);
    bones.Head.rotation.set(-0.10 * jump, 0, Math.sin(elapsed * 5.6) * 0.06);
    bones.ShoulderL.rotation.z = 0.28 * jump;
    bones.UpperArmL.rotation.set(-0.10, -0.14, -0.92 + 1.62 * jump);
    bones.ForearmL.rotation.set(0, -0.10, 0.12 * jump);
    bones.ShoulderR.rotation.z = -0.28 * jump;
    bones.UpperArmR.rotation.set(-0.10, 0.14, 0.92 - 1.62 * jump);
    bones.ForearmR.rotation.set(0, 0.10, -0.12 * jump);
    bones.ThighL.rotation.set(-0.08 * jump, 0, 0.36 * jump);
    bones.ShinL.rotation.set(0.12 * jump, 0, 0);
    bones.ThighR.rotation.set(-0.08 * jump, 0, -0.36 * jump);
    bones.ShinR.rotation.set(0.12 * jump, 0, 0);
  } else {
    const gentleSway = Math.sin(elapsed * 1.4) * 0.025 * idleScale;
    if (isKoda) {
      bones.ShoulderL.rotation.z = -0.14;
      bones.UpperArmL.rotation.set(0.08 + gentleSway, -0.12, -1.10);
      bones.ForearmL.rotation.set(0.06, -0.34, -0.14);
      bones.HandL.rotation.set(0, 0, -0.08);
      bones.ShoulderR.rotation.z = 0.14;
      bones.UpperArmR.rotation.set(0.08 - gentleSway, 0.12, 1.10);
      bones.ForearmR.rotation.set(0.06, 0.34, 0.14);
      bones.HandR.rotation.set(0, 0, 0.08);
    } else {
      bones.ShoulderL.rotation.z = -0.18;
      bones.UpperArmL.rotation.set(0.22 + gentleSway, -0.38, -1.06);
      bones.ForearmL.rotation.set(0.10, -0.90, -0.22);
      bones.ShoulderR.rotation.z = 0.18;
      bones.UpperArmR.rotation.set(0.22 - gentleSway, 0.38, 1.06);
      bones.ForearmR.rotation.set(0.10, 0.90, 0.22);
    }
  }

  // Subtle conversational head cadence while audio output is playing
  if (rig.smoothSpeech > 0.04 && mode !== 'searching' && mode !== 'reading') {
    bones.Head.rotation.x += Math.sin(elapsed * 9.5) * 0.024 * rig.smoothSpeech;
    bones.Head.rotation.z += Math.sin(elapsed * 4.4) * 0.018 * rig.smoothSpeech;
  }

  // Smooth connected transition blending between activities & loops (slerps live playback, snaps initial/still frames)
  const shouldBlend = rig.hasInitialPose && dt > 0.0005;
  const poseBlend = shouldBlend ? 1 - Math.exp(-10.5 * dt) : 1;
  for (const [bName, b] of Object.entries(bones)) {
    _tmpQuat.setFromEuler(b.rotation);
    const prevQ = rig.lastBoneQuats[bName];
    if (shouldBlend && prevQ) {
      prevQ.slerp(_tmpQuat, poseBlend);
      b.quaternion.copy(prevQ);
    } else {
      if (prevQ) prevQ.copy(_tmpQuat);
      else rig.lastBoneQuats[bName] = _tmpQuat.clone();
      b.quaternion.copy(_tmpQuat);
    }
  }
  if (shouldBlend) {
    rig.lastHipsY = THREE.MathUtils.damp(rig.lastHipsY, bones.Hips.position.y, 10.5, dt);
    bones.Hips.position.y = rig.lastHipsY;
  } else {
    rig.lastHipsY = bones.Hips.position.y;
  }
  rig.hasInitialPose = true;

  // Update procedural blinking, living iris catchlights, reactive brows & blush before final matrix flush
  const gazeX = mode === 'searching' ? magScanNorm : mode === 'reading' ? Math.sin((elapsed % 3.2) * Math.PI * 0.625) * 0.6 : 0;
  const gazeY = mode === 'searching' ? -0.65 : mode === 'reading' || mode === 'typing' ? -0.55 : mode === 'celebrate' ? 0.35 : 0;
  updatePaintedFaceExpression(rig, elapsed, dt, pointerX, pointerY, gazeX, gazeY);

  rig.skinnedMesh.updateMatrixWorld(true);

  // Solve magGroup after blended HandL matrixWorld so the glass hovers right below eyes & cleanly above static web sign
  if (mode === 'searching') {
    _magEuler.set(0.70 - bustLift * 0.12, magScanNorm * 0.18 + 0.10, 1.05, 'YXZ');
    _desiredQuat.copy(rig.root.quaternion).multiply(_magQuat.setFromEuler(_magEuler));
    bones.HandL.getWorldQuaternion(_handQuat);
    rig.magGroup.quaternion.copy(_handQuat).invert().multiply(_desiredQuat);
    _palmWorld.set(0.065, 0.0, 0.025).applyMatrix4(bones.HandL.matrixWorld);
    rig.magGroup.position.copy(bones.HandL.worldToLocal(_palmWorld));
    rig.magGroup.scale.setScalar(1.0);
    rig.lensGleam.position.x = magScanNorm * 0.07;
    (rig.lensGleam.material as THREE.MeshBasicMaterial).opacity = 0.48 + 0.32 * (1 - Math.abs(magScanNorm));
  }
}
