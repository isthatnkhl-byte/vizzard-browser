import * as THREE from 'three';
import {
  applyPaintedMiraActivityProps,
  createPaintedCompanionViewportRig,
  isPaintedCompanionReady,
  preloadPaintedCompanion,
  updatePaintedMiraAnimation,
  type PaintedMiraRig,
} from './paintedMiraRig';

export type CompanionVariant = 'koda';

export type CompanionActivity =
  | 'idle'
  | 'thinking'
  | 'searching'
  | 'reading'
  | 'typing'
  | 'waiting'
  | 'greet'
  | 'celebrate';

export type CompanionPoseMode = 'full' | 'bust';

export interface CompanionPresetMeta {
  id: CompanionVariant;
  name: string;
  tagline: string;
  accentHex: string;
}

export interface CompanionAnimationMeta {
  id: CompanionActivity;
  label: string;
}

export const COMPANION_ANIMATION_SETS: readonly CompanionAnimationMeta[] = [
  { id: 'idle', label: 'Stand' },
  { id: 'greet', label: 'Greet' },
  { id: 'thinking', label: 'Think' },
  { id: 'searching', label: 'Search' },
  { id: 'reading', label: 'Read' },
  { id: 'typing', label: 'Type' },
  { id: 'celebrate', label: 'Cheer' },
];

export const COMPANION_PRESETS: readonly CompanionPresetMeta[] = [
  { id: 'koda', name: 'Koda', tagline: 'Web detective', accentHex: '#c26b67' },
];

export function normalizeCompanionVariant(_raw?: string | null): CompanionVariant {
  return 'koda';
}

export interface PendingCompanionRig {
  kind: 'pending_companion';
  variant: CompanionVariant;
  activity: CompanionActivity;
  pose: CompanionPoseMode;
  currentYaw: number;
  currentPitch: number;
  headYaw: number;
  headPitch: number;
  bounceVelocity: number;
  bounceOffset: number;
  hoverAmount: number;
  isSpeaking: boolean;
  speechLevel: number;
  baseY: number;
}

export type AnyCompanionRig = PaintedMiraRig | PendingCompanionRig;

export interface BuiltCompanion {
  group: THREE.Group;
  rig: AnyCompanionRig;
  isPending?: boolean;
  dispose: () => void;
}

function isPaintedRig(rig: AnyCompanionRig): rig is PaintedMiraRig {
  return rig.kind === 'painted_mira';
}

export function applyRigActivityProps(rig: AnyCompanionRig, activity: CompanionActivity): void {
  if (isPaintedRig(rig)) {
    applyPaintedMiraActivityProps(rig, activity);
    return;
  }
  rig.activity = activity;
}

export function buildCompanionRig(
  _variant: CompanionVariant = 'koda',
  initialActivity: CompanionActivity = 'idle',
  pose: CompanionPoseMode = 'full',
): BuiltCompanion {
  if (isPaintedCompanionReady('koda')) {
    const builtPainted = createPaintedCompanionViewportRig('koda', initialActivity, pose);
    if (builtPainted) {
      return builtPainted;
    }
  } else {
    void preloadPaintedCompanion('koda');
  }

  // Empty placeholder until `koda.glb` finishes decoding so older procedural meshes never flash on startup.
  const emptyGroup = new THREE.Group();
  const pendingRig: PendingCompanionRig = {
    kind: 'pending_companion',
    variant: 'koda',
    activity: initialActivity,
    pose,
    currentYaw: 0,
    currentPitch: 0,
    headYaw: 0,
    headPitch: 0,
    bounceVelocity: 0,
    bounceOffset: 0,
    hoverAmount: 0,
    isSpeaking: false,
    speechLevel: 0,
    baseY: 0,
  };
  return {
    group: emptyGroup,
    rig: pendingRig,
    isPending: true,
    dispose: () => {},
  };
}

export function triggerCompanionHop(rig: AnyCompanionRig): void {
  rig.bounceVelocity = 2.65;
}

export function updateCompanionAnimation(
  rig: AnyCompanionRig,
  elapsed: number,
  delta: number,
  pointerX: number,
  pointerY: number,
  targetDragYaw: number,
  targetDragPitch: number,
  isHovered: boolean,
  reducedMotion: boolean,
): void {
  if (isPaintedRig(rig)) {
    updatePaintedMiraAnimation(
      rig,
      elapsed,
      delta,
      pointerX,
      pointerY,
      targetDragYaw,
      targetDragPitch,
      isHovered,
      reducedMotion,
    );
  }
}
