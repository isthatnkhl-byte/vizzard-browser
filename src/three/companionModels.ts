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

export type CoreCompanionActivity =
  | 'idle'
  | 'thinking'
  | 'searching'
  | 'reading'
  | 'typing'
  | 'waiting'
  | 'greet'
  | 'celebrate';

export type CustomCompanionAnimationId =
  | 'wave_double'
  | 'bow'
  | 'happy_dance'
  | 'twirl'
  | 'salute'
  | 'heart_hands'
  | 'stretch'
  | 'shrug'
  | 'nod_yes'
  | 'head_shake'
  | 'clap'
  | 'peace_pose'
  | 'peek_a_boo'
  | 'meditate'
  | 'superhero'
  | 'jazz_hands'
  | 'dj_groove'
  | 'tiptoe_sneak'
  | 'sleepy_yawn'
  | 'star_jump';

export type CompanionActivity = CoreCompanionActivity | CustomCompanionAnimationId;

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
  description: string;
  category: 'core' | 'welcome' | 'expressive' | 'playful' | 'focus';
}

export const CORE_COMPANION_ANIMATIONS: readonly CompanionAnimationMeta[] = [
  { id: 'idle', label: 'Stand', description: 'Upright neutral standing posture with subtle breathing and cursor eye tracking.', category: 'core' },
  { id: 'greet', label: 'Greet', description: 'Friendly wave and welcoming posture.', category: 'core' },
  { id: 'thinking', label: 'Think', description: 'Chin-ponder gesture synced to live reasoning and thought streams.', category: 'core' },
  { id: 'searching', label: 'Search', description: 'Magnifying glass sweep active during web and memory search.', category: 'core' },
  { id: 'reading', label: 'Read', description: 'Open book with turning pages active while reading or analyzing sources.', category: 'core' },
  { id: 'typing', label: 'Type', description: 'Mechanical keyboard strokes active while writing text, UI inputs, or files.', category: 'core' },
  { id: 'celebrate', label: 'Cheer', description: 'Joyful grounded cheer with happy eyes, warm sway, and expressive hand waves.', category: 'core' },
];

export const CUSTOM_COMPANION_ANIMATIONS: readonly CompanionAnimationMeta[] = [
  { id: 'wave_double', label: 'Double Wave', description: 'Cheerful two-handed overhead welcome wave with a friendly side sway.', category: 'welcome' },
  { id: 'bow', label: 'Polite Bow', description: 'Formal courteous bow from the waist with serene posture.', category: 'welcome' },
  { id: 'happy_dance', label: 'Happy Dance', description: 'Upbeat rhythmic bounce with alternating knee bends and swinging arms.', category: 'playful' },
  { id: 'twirl', label: 'Joyful Twirl', description: 'Graceful 360-degree spin with outstretched arms and sparkling joy.', category: 'playful' },
  { id: 'salute', label: 'Ready Salute', description: 'Crisp playful salute showing readiness to take on any workspace task.', category: 'welcome' },
  { id: 'heart_hands', label: 'Warm Heart', description: 'Both arms arched gently overhead into a warm heart frame with blush.', category: 'welcome' },
  { id: 'stretch', label: 'Morning Stretch', description: 'Refreshing overhead reach with a gentle back arch and tiptoe lift.', category: 'expressive' },
  { id: 'shrug', label: 'Curious Shrug', description: 'Palms-up shoulder raise with inquisitive head tilt.', category: 'expressive' },
  { id: 'nod_yes', label: 'Warm Nod', description: 'Encouraging affirmative nods with open welcoming gesture.', category: 'expressive' },
  { id: 'head_shake', label: 'Polite Decline', description: 'Calm side-to-side head shake respecting boundaries and limits.', category: 'expressive' },
  { id: 'clap', label: 'Applause', description: 'Joyful two-hand rhythmic clapping with an upbeat mini bounce.', category: 'playful' },
  { id: 'peace_pose', label: 'Victory Pose', description: 'Confident hip-tilt victory stance with celebratory raised arm.', category: 'playful' },
  { id: 'peek_a_boo', label: 'Peek-a-Boo', description: 'Playful hands-over-eyes hide followed by a delighted surprise hop.', category: 'playful' },
  { id: 'meditate', label: 'Zen Float', description: 'Calm levitating focus hover with steady mindful breathing.', category: 'focus' },
  { id: 'superhero', label: 'Hero Stance', description: 'Bold hands-on-hips confidence pose ready to ship big goals.', category: 'focus' },
  { id: 'jazz_hands', label: 'Sparkle Hands', description: 'Energetic flutter-wrist jazz hands framed by orbiting sparkles.', category: 'playful' },
  { id: 'dj_groove', label: 'Focus Groove', description: 'Head-bobbing musical rhythm for deep creative sprints.', category: 'focus' },
  { id: 'tiptoe_sneak', label: 'Stealth Sleuth', description: 'Detective tiptoe step with peering eyes scanning carefully.', category: 'focus' },
  { id: 'sleepy_yawn', label: 'Cozy Yawn', description: 'Cute late-night drowsy stretch and gentle sway.', category: 'expressive' },
  { id: 'star_jump', label: 'Star Jump', description: 'High-energy jumping-jack star leap celebrating major milestones.', category: 'playful' },
];

export const COMPANION_ANIMATION_SETS: readonly CompanionAnimationMeta[] = [
  ...CORE_COMPANION_ANIMATIONS,
  ...CUSTOM_COMPANION_ANIMATIONS,
];

export const COMPANION_PRESETS: readonly CompanionPresetMeta[] = [
  { id: 'koda', name: 'Companion', tagline: 'Web detective', accentHex: '#c26b67' },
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
