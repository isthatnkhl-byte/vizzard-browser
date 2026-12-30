import * as THREE from 'three';
import {
  applyRigActivityProps,
  buildCompanionRig,
  type BuiltCompanion,
  type CompanionActivity,
  type CompanionVariant,
  triggerCompanionHop,
  updateCompanionAnimation,
} from './companionModels';
import { onPaintedCompanionLoaded, preloadPaintedCompanion, type PaintedVariant } from './paintedMiraRig';

export type CompanionPose = 'full' | 'bust';

export interface CompanionViewportHandle {
  setHover: (hovered: boolean) => void;
  setDrag: (yaw: number, pitch: number, dragging?: boolean) => void;
  hop: () => void;
  setTheme: (isDark: boolean) => void;
  setActivity: (activity: CompanionActivity) => void;
  setVariant: (variant: CompanionVariant) => void;
  dispose: () => void;
}

interface RegisteredViewport {
  id: number;
  canvas: HTMLCanvasElement;
  ctx2d: CanvasRenderingContext2D;
  variant: CompanionVariant;
  pose: CompanionPose;
  activity: CompanionActivity;
  scene: THREE.Scene | null;
  camera: THREE.PerspectiveCamera | null;
  built: BuiltCompanion | null;
  keyLight: THREE.DirectionalLight | null;
  ambientLight: THREE.AmbientLight | null;
  visible: boolean;
  isHovered: boolean;
  isDragging: boolean;
  isDark: boolean;
  targetYaw: number;
  targetPitch: number;
  cssWidth: number;
  cssHeight: number;
  centerX: number;
  centerY: number;
  width: number;
  height: number;
}

const MAX_BUFFER_DIM = 360;
const IDLE_FRAME_MS = 48;
const SOFTWARE_GL_FRAME_MS = 28;
const POINTER_ACTIVE_WINDOW_MS = 1200;

/**
 * Shared WebGLRenderer Pool for Vizzard 3D companions:
 * - Single shared WebGL context & grow-only FBO (up to 360px) using scissor/viewport blits
 * - Zero getBoundingClientRect() calls inside RAF
 * - Pauses completely when document.hidden or no stage is intersecting
 * - Throttles idle stages to ~20fps when no pointer/task/hover activity is occurring
 */
class SharedCompanionRendererPool {
  private renderer: THREE.WebGLRenderer | null = null;
  private isSoftwareGl = false;
  private webglSupported = true;
  private viewports = new Map<number, RegisteredViewport>();
  private nextId = 1;
  private rafId: number | null = null;
  private timeoutId: number | null = null;
  private idleDisposeTimer: ReturnType<typeof setTimeout> | null = null;
  private lastTime = 0;
  private lastPointerMoveAt = 0;
  private pointerX = 0;
  private pointerY = 0;
  private reducedMotion = false;
  private intersectionObserver: IntersectionObserver | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private canvasToId = new WeakMap<Element, number>();
  private globalListenersAttached = false;
  private contextLost = false;
  private currentBufferW = 0;
  private currentBufferH = 0;
  private bakedVariantFrames = new Map<CompanionVariant, Partial<Record<CompanionActivity, string[]>>>();
  private winW = 1280;
  private winH = 800;
  private rectRefreshTimer: number | null = null;
  private paintedMiraUnsub: (() => void) | null = null;
  private speechLevel = 0;
  private isSpeaking = false;

  public setSpeechLevel(level: number, speaking: boolean): void {
    const clamped = Math.max(0, Math.min(1, level));
    const wasSpeaking = this.isSpeaking;
    this.speechLevel = speaking ? clamped : 0;
    this.isSpeaking = speaking;
    if (speaking || (wasSpeaking && !speaking)) {
      this.wakeLoop();
    }
  }

  public isWebGLSupported(): boolean {
    if (!this.webglSupported) return false;
    if (this.renderer) return true;
    return this.initRenderer();
  }

  private initRenderer(): boolean {
    if (this.renderer) return true;
    if (typeof window === 'undefined') return false;

    try {
      const probeCanvas = document.createElement('canvas');
      const probeGl =
        (probeCanvas.getContext('webgl2') as WebGL2RenderingContext | null) ||
        (probeCanvas.getContext('webgl') as WebGLRenderingContext | null);
      if (!probeGl) {
        this.webglSupported = false;
        return false;
      }
      const debugExt = probeGl.getExtension('WEBGL_debug_renderer_info');
      const rendererStr = debugExt
        ? String(probeGl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) || '')
        : '';
      this.isSoftwareGl = /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(rendererStr);

      this.renderer = new THREE.WebGLRenderer({
        alpha: true,
        antialias: !this.isSoftwareGl,
        powerPreference: 'default',
        preserveDrawingBuffer: false,
      });
      this.renderer.setClearColor(0x000000, 0);
      this.renderer.outputColorSpace = THREE.SRGBColorSpace;
      this.renderer.toneMapping = THREE.NoToneMapping;
      this.renderer.setPixelRatio(1);
      this.renderer.setScissorTest(true);

      this.currentBufferW = 360;
      this.currentBufferH = 360;
      this.renderer.setSize(this.currentBufferW, this.currentBufferH, false);

      this.renderer.domElement.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        this.contextLost = true;
      });
      this.renderer.domElement.addEventListener('webglcontextrestored', () => {
        this.contextLost = false;
        this.ensureLoop();
      });

      this.attachGlobalListeners();
      void preloadPaintedCompanion('koda');
      if (!this.paintedMiraUnsub) {
        this.paintedMiraUnsub = onPaintedCompanionLoaded((variant) => this.handlePaintedCompanionReady(variant));
      }
      return true;
    } catch {
      this.webglSupported = false;
      return false;
    }
  }

  private refreshVisibleCenters(): void {
    this.winW = window.innerWidth || 1280;
    this.winH = window.innerHeight || 800;
    this.viewports.forEach((vp) => {
      if (!vp.visible) return;
      const rect = vp.canvas.getBoundingClientRect();
      vp.cssWidth = rect.width;
      vp.cssHeight = rect.height;
      vp.centerX = rect.left + rect.width * 0.5;
      vp.centerY = rect.top + rect.height * 0.45;
    });
  }

  private scheduleRectRefresh = (): void => {
    if (this.rectRefreshTimer !== null) return;
    this.rectRefreshTimer = window.setTimeout(() => {
      this.rectRefreshTimer = null;
      this.refreshVisibleCenters();
    }, 110);
  };

  private attachGlobalListeners(): void {
    if (this.globalListenersAttached || typeof window === 'undefined') return;
    this.globalListenersAttached = true;

    // Explicit companion animations (reading, searching, typing, greeting, cheering)
    // stay active; use subtle attenuation only during passive standby sway if OS reduces motion.
    const motionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    this.reducedMotion = Boolean(motionQuery?.matches);
    motionQuery?.addEventListener?.('change', (evt) => {
      this.reducedMotion = evt.matches;
    });

    this.winW = window.innerWidth || 1280;
    this.winH = window.innerHeight || 800;

    window.addEventListener(
      'pointermove',
      (e) => {
        const w = this.winW || 1;
        const h = this.winH || 1;
        this.pointerX = (e.clientX / w) * 2 - 1;
        this.pointerY = -((e.clientY / h) * 2 - 1);
        this.lastPointerMoveAt = performance.now();
      },
      { passive: true }
    );

    window.addEventListener('scroll', this.scheduleRectRefresh, { passive: true });
    window.addEventListener('resize', this.scheduleRectRefresh, { passive: true });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.stopLoop();
      } else {
        this.lastTime = performance.now();
        this.ensureLoop();
      }
    });

    if ('ResizeObserver' in window) {
      this.resizeObserver = new ResizeObserver((entries) => {
        let shouldWake = false;
        for (const entry of entries) {
          const id = this.canvasToId.get(entry.target);
          if (id !== undefined) {
            const vp = this.viewports.get(id);
            if (vp) {
              vp.cssWidth = entry.contentRect.width;
              vp.cssHeight = entry.contentRect.height;
              if (vp.cssWidth >= 4 && vp.cssHeight >= 4) {
                const rect = vp.canvas.getBoundingClientRect();
                vp.centerX = rect.left + rect.width * 0.5;
                vp.centerY = rect.top + rect.height * 0.45;
                if (rect.width >= 4 && rect.height >= 4 && rect.bottom >= -180 && rect.top <= (this.winH || 900) + 180) {
                  vp.visible = true;
                  shouldWake = true;
                }
              }
            }
          }
        }
        this.scheduleRectRefresh();
        if (shouldWake) this.wakeLoop();
      });
    }

    if ('IntersectionObserver' in window) {
      this.intersectionObserver = new IntersectionObserver(
        (entries) => {
          let anyVisibleNow = false;
          for (const entry of entries) {
            const id = this.canvasToId.get(entry.target);
            if (id !== undefined) {
              const vp = this.viewports.get(id);
              if (vp) {
                vp.visible = entry.isIntersecting;
                if (entry.isIntersecting) {
                  const rect = entry.boundingClientRect;
                  vp.cssWidth = rect.width;
                  vp.cssHeight = rect.height;
                  vp.centerX = rect.left + rect.width * 0.5;
                  vp.centerY = rect.top + rect.height * 0.45;
                  anyVisibleNow = true;
                }
              }
            }
          }
          if (anyVisibleNow) {
            this.ensureLoop();
          }
        },
        { rootMargin: '140px 240px' }
      );
    }
  }

  private handlePaintedCompanionReady(variant: PaintedVariant): void {
    this.bakedVariantFrames.delete(variant);
    let rebuiltAny = false;
    this.viewports.forEach((vp) => {
      if (vp.variant !== variant) return;
      if (vp.built) {
        vp.built.dispose();
        vp.built = null;
      }
      vp.scene = null;
      vp.camera = null;
      vp.keyLight = null;
      vp.ambientLight = null;
      if (vp.visible && vp.cssWidth >= 4 && vp.cssHeight >= 4) {
        this.ensureViewportScene(vp);
        rebuiltAny = true;
      }
    });
    if (rebuiltAny) {
      this.wakeLoop();
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('vizzard:painted-companion-ready', { detail: { variant } }));
    }
  }

  private ensureViewportScene(vp: RegisteredViewport): void {
    if (vp.built && vp.scene && vp.camera && vp.keyLight && vp.ambientLight) return;

    const scene = new THREE.Scene();
    const ambientLight = new THREE.AmbientLight(0xffffff, vp.isDark ? 0.58 : 0.62);
    scene.add(ambientLight);

    const keyLight = new THREE.DirectionalLight(0xffffff, vp.isDark ? 0.92 : 0.88);
    keyLight.position.set(1.8, 2.8, 4.2);
    scene.add(keyLight);

    const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 20);
    if (vp.pose === 'bust') {
      // Strictly above-waist portrait framing inside circular hero/dock medallions
      camera.position.set(0, 0.36, 3.05);
      camera.lookAt(0, 0.28, 0);
    } else {
      camera.position.set(0, 0.06, 4.95);
      camera.lookAt(0, 0.0, 0);
    }

    const built = buildCompanionRig(vp.variant, vp.activity, vp.pose);
    scene.add(built.group);

    vp.scene = scene;
    vp.camera = camera;
    vp.built = built;
    vp.keyLight = keyLight;
    vp.ambientLight = ambientLight;
  }

  public bakeVariantFrames(
    variant: CompanionVariant
  ): Partial<Record<CompanionActivity, string[]>> {
    const cached = this.bakedVariantFrames.get(variant);
    if (cached && Object.keys(cached).length > 0) {
      return cached;
    }
    if (!this.initRenderer() || !this.renderer || typeof document === 'undefined') {
      return {};
    }

    const SIZE = 128;
    const outCanvas = document.createElement('canvas');
    outCanvas.width = SIZE;
    outCanvas.height = SIZE;
    const ctx2d = outCanvas.getContext('2d', { alpha: true });
    if (!ctx2d) return {};

    if (this.currentBufferW < SIZE || this.currentBufferH < SIZE) {
      this.currentBufferW = Math.max(this.currentBufferW, SIZE);
      this.currentBufferH = Math.max(this.currentBufferH, SIZE);
      this.renderer.setSize(this.currentBufferW, this.currentBufferH, false);
    }

    const scene = new THREE.Scene();
    const ambientLight = new THREE.AmbientLight(0xffffff, 0.72);
    scene.add(ambientLight);
    const keyLight = new THREE.DirectionalLight(0xffffff, 0.98);
    keyLight.position.set(1.8, 2.8, 4.2);
    scene.add(keyLight);
    const rimLight = new THREE.DirectionalLight(0xc7d2fe, 0.42);
    rimLight.position.set(-2.2, 1.4, -2.5);
    scene.add(rimLight);

    const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 20);
    camera.position.set(0, 0.34, 2.86);
    camera.lookAt(0, 0.27, 0);

    const built = buildCompanionRig(variant, 'idle', 'bust');
    if (built.isPending) {
      built.dispose();
      return {};
    }
    scene.add(built.group);

    const activities: CompanionActivity[] = [
      'idle',
      'thinking',
      'searching',
      'reading',
      'typing',
      'celebrate',
    ];
    const loopPeriods: Record<CompanionActivity, number> = {
      idle: (2 * Math.PI) / 1.4,
      waiting: (2 * Math.PI) / 2.0,
      greet: (2 * Math.PI) / 2.2,
      thinking: 3.6,
      searching: (2 * Math.PI) / 1.65,
      reading: 3.2,
      typing: 2.8,
      celebrate: (2 * Math.PI) / 5.2,
    };
    const frameCount = 10;
    const result: Partial<Record<CompanionActivity, string[]>> = {};

    try {
      for (const act of activities) {
        applyRigActivityProps(built.rig, act);
        const period = loopPeriods[act] ?? 2.4;
        const frames: string[] = [];
        for (let i = 0; i < frameCount; i++) {
          const t = (i / frameCount) * period;
          updateCompanionAnimation(built.rig, t, 0, 0, 0, 0, 0, true, false);
          this.renderer.setViewport(0, 0, SIZE, SIZE);
          this.renderer.setScissor(0, 0, SIZE, SIZE);
          this.renderer.clear();
          this.renderer.render(scene, camera);

          const srcY = this.currentBufferH - SIZE;
          ctx2d.clearRect(0, 0, SIZE, SIZE);
          ctx2d.drawImage(this.renderer.domElement, 0, srcY, SIZE, SIZE, 0, 0, SIZE, SIZE);
          const webpUrl = outCanvas.toDataURL('image/webp', 0.86);
          frames.push(webpUrl.startsWith('data:image/webp') ? webpUrl : outCanvas.toDataURL('image/png'));
        }
        result[act] = frames;
      }
      this.bakedVariantFrames.set(variant, result);
      return result;
    } catch {
      return {};
    } finally {
      built.dispose();
    }
  }

  public register(
    canvas: HTMLCanvasElement,
    variant: CompanionVariant,
    pose: CompanionPose,
    isDark: boolean,
    activity: CompanionActivity = 'idle'
  ): CompanionViewportHandle | null {
    if (this.idleDisposeTimer) {
      clearTimeout(this.idleDisposeTimer);
      this.idleDisposeTimer = null;
    }
    if (!this.initRenderer() || !this.renderer) return null;

    const ctx2d = canvas.getContext('2d', { alpha: true });
    if (!ctx2d) return null;

    const id = this.nextId++;
    const rect = canvas.getBoundingClientRect();
    const initiallyNearViewport =
      rect.width > 0 && rect.bottom >= -180 && rect.top <= (this.winH || 900) + 180;

    const vp: RegisteredViewport = {
      id,
      canvas,
      ctx2d,
      variant,
      pose,
      activity,
      scene: null,
      camera: null,
      built: null,
      keyLight: null,
      ambientLight: null,
      visible: initiallyNearViewport,
      isHovered: false,
      isDragging: false,
      isDark,
      targetYaw: 0,
      targetPitch: 0,
      cssWidth: rect.width,
      cssHeight: rect.height,
      centerX: rect.left + rect.width * 0.5,
      centerY: rect.top + rect.height * 0.45,
      width: 0,
      height: 0,
    };

    if (initiallyNearViewport) {
      this.ensureViewportScene(vp);
    }

    this.viewports.set(id, vp);
    this.canvasToId.set(canvas, id);
    this.intersectionObserver?.observe(canvas);
    this.resizeObserver?.observe(canvas);

    if (initiallyNearViewport) {
      this.wakeLoop();
    } else if (typeof requestAnimationFrame !== 'undefined') {
      // Modals or flex containers may resolve layout on the next animation frame.
      requestAnimationFrame(() => {
        if (!this.viewports.has(id)) return;
        const r = canvas.getBoundingClientRect();
        if (r.width >= 4 && r.height >= 4 && r.bottom >= -180 && r.top <= (this.winH || 900) + 180) {
          vp.visible = true;
          vp.cssWidth = r.width;
          vp.cssHeight = r.height;
          vp.centerX = r.left + r.width * 0.5;
          vp.centerY = r.top + r.height * 0.45;
          this.ensureViewportScene(vp);
          this.wakeLoop();
        }
      });
    }

    return {
      setHover: (hovered: boolean) => {
        vp.isHovered = hovered;
        if (hovered) this.wakeLoop();
      },
      setDrag: (yaw: number, pitch: number, dragging = false) => {
        vp.targetYaw = yaw;
        vp.targetPitch = pitch;
        vp.isDragging = dragging;
        this.wakeLoop();
      },
      hop: () => {
        if (vp.built) {
          triggerCompanionHop(vp.built.rig);
          this.wakeLoop();
        }
      },
      setTheme: (dark: boolean) => {
        vp.isDark = dark;
        if (vp.ambientLight && vp.keyLight) {
          vp.ambientLight.intensity = dark ? 0.58 : 0.62;
          vp.keyLight.intensity = dark ? 0.92 : 0.88;
        }
      },
      setActivity: (nextActivity: CompanionActivity) => {
        if (vp.activity === nextActivity) return;
        vp.activity = nextActivity;
        if (vp.built) {
          applyRigActivityProps(vp.built.rig, nextActivity);
        }
        this.wakeLoop();
      },
      setVariant: (nextVariant: CompanionVariant) => {
        if (vp.variant === nextVariant) return;
        vp.variant = nextVariant;
        vp.built?.dispose();
        vp.built = null;
        vp.scene = null;
        vp.camera = null;
        vp.keyLight = null;
        vp.ambientLight = null;
        if (vp.visible && vp.cssWidth >= 4 && vp.cssHeight >= 4) {
          try {
            this.ensureViewportScene(vp);
            this.wakeLoop();
          } catch {
            vp.visible = false;
          }
        }
      },
      dispose: () => {
        this.intersectionObserver?.unobserve(canvas);
        this.resizeObserver?.unobserve(canvas);
        this.canvasToId.delete(canvas);
        vp.built?.dispose();
        vp.built = null;
        vp.scene = null;
        this.viewports.delete(id);
        if (this.viewports.size === 0) {
          this.stopLoop();
          if (this.idleDisposeTimer) clearTimeout(this.idleDisposeTimer);
          this.idleDisposeTimer = setTimeout(() => {
            this.idleDisposeTimer = null;
            if (this.viewports.size === 0) {
              this.disposeIdleRenderer();
            }
          }, 15_000);
        }
      },
    };
  }

  private disposeIdleRenderer(): void {
    if (!this.renderer) return;
    try {
      this.renderer.dispose();
      this.renderer.forceContextLoss?.();
    } catch {
      // Ignore WebGL context teardown errors
    }
    this.renderer = null;
    this.currentBufferW = 0;
    this.currentBufferH = 0;
    this.contextLost = false;
  }

  private hasAnyVisibleViewport(): boolean {
    for (const vp of this.viewports.values()) {
      if (vp.visible) return true;
    }
    return false;
  }

  private needsHighFrameRate(now: number): boolean {
    if (this.isSpeaking || this.speechLevel > 0.02) {
      return true;
    }
    if (now - this.lastPointerMoveAt < POINTER_ACTIVE_WINDOW_MS) {
      return true;
    }
    for (const vp of this.viewports.values()) {
      if (!vp.visible) continue;
      if (vp.activity !== 'idle' || vp.isHovered || vp.isDragging) return true;
      if (vp.built) {
        if (vp.built.rig.bounceOffset > 0 || vp.built.rig.bounceVelocity !== 0) return true;
        if ('smoothSpeech' in vp.built.rig && vp.built.rig.smoothSpeech > 0.02) return true;
      }
    }
    return false;
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.timeoutId !== null) {
      clearTimeout(this.timeoutId);
      this.timeoutId = null;
    }
  }

  private wakeLoop(): void {
    if (this.timeoutId !== null) {
      clearTimeout(this.timeoutId);
      this.timeoutId = null;
    }
    if (this.rafId !== null || document.hidden || !this.hasAnyVisibleViewport()) {
      return;
    }
    this.lastTime = performance.now();
    this.rafId = requestAnimationFrame(this.tick);
  }

  private ensureLoop(): void {
    if (
      this.rafId !== null ||
      this.timeoutId !== null ||
      document.hidden ||
      !this.hasAnyVisibleViewport()
    ) {
      return;
    }
    this.lastTime = performance.now();
    this.scheduleNextTick(this.lastTime);
  }

  private scheduleNextTick(now = performance.now()): void {
    if (this.viewports.size === 0 || document.hidden || !this.hasAnyVisibleViewport()) {
      this.rafId = null;
      this.timeoutId = null;
      return;
    }

    if (this.isSoftwareGl) {
      this.timeoutId = window.setTimeout(() => {
        this.timeoutId = null;
        this.rafId = requestAnimationFrame(this.tick);
      }, SOFTWARE_GL_FRAME_MS);
      return;
    }

    if (!this.needsHighFrameRate(now)) {
      this.timeoutId = window.setTimeout(() => {
        this.timeoutId = null;
        this.rafId = requestAnimationFrame(this.tick);
      }, IDLE_FRAME_MS);
      return;
    }

    this.rafId = requestAnimationFrame(this.tick);
  }

  private tick = (now: number): void => {
    this.rafId = null;
    if (!this.renderer || this.contextLost || this.viewports.size === 0 || document.hidden) {
      return;
    }

    const delta = Math.min((now - this.lastTime) / 1000, 0.05);
    this.lastTime = now;
    const elapsed = now / 1000;

    const maxDpr = this.isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 1.5);
    const w = this.winW || 1280;
    const h = this.winH || 800;
    const mousePxX = (this.pointerX + 1) * 0.5 * w;
    const mousePxY = (1 - this.pointerY) * 0.5 * h;

    let renderedAny = false;

    this.viewports.forEach((vp) => {
      if (!vp.visible) return;
      if (vp.cssWidth < 4 || vp.cssHeight < 4) return;
      try {
        this.ensureViewportScene(vp);
        if (!vp.built || vp.built.isPending || !vp.scene || !vp.camera || !vp.ambientLight || !vp.keyLight) return;

        renderedAny = true;

        const targetW = Math.min(Math.max(Math.round(vp.cssWidth * maxDpr), 4), MAX_BUFFER_DIM);
        const targetH = Math.min(Math.max(Math.round(vp.cssHeight * maxDpr), 4), MAX_BUFFER_DIM);

        if (vp.canvas.width !== targetW || vp.canvas.height !== targetH) {
          vp.canvas.width = targetW;
          vp.canvas.height = targetH;
          vp.width = targetW;
          vp.height = targetH;
          vp.camera.aspect = targetW / targetH;
          vp.camera.updateProjectionMatrix();
        }

        if (targetW > this.currentBufferW || targetH > this.currentBufferH) {
          this.currentBufferW = Math.min(Math.max(this.currentBufferW, targetW), MAX_BUFFER_DIM);
          this.currentBufferH = Math.min(Math.max(this.currentBufferH, targetH), MAX_BUFFER_DIM);
          this.renderer!.setSize(this.currentBufferW, this.currentBufferH, false);
        }

        const localX = THREE.MathUtils.clamp((mousePxX - vp.centerX) / Math.max(w * 0.35, 220), -1, 1);
        const localY = THREE.MathUtils.clamp(-(mousePxY - vp.centerY) / Math.max(h * 0.35, 220), -1, 1);

        vp.built.rig.isSpeaking = this.isSpeaking;
        vp.built.rig.speechLevel = this.isSpeaking ? this.speechLevel : 0;

        updateCompanionAnimation(
          vp.built.rig,
          elapsed,
          delta,
          localX,
          localY,
          vp.targetYaw,
          vp.targetPitch,
          vp.isHovered,
          this.reducedMotion
        );

        const hGlow = vp.built.rig.hoverAmount;
        const baseAmbient = vp.isDark ? 0.58 : 0.62;
        const baseKey = vp.isDark ? 0.92 : 0.88;
        vp.ambientLight.intensity = baseAmbient + hGlow * 0.15;
        vp.keyLight.intensity = baseKey + hGlow * 0.16;

        this.renderer!.setViewport(0, 0, targetW, targetH);
        this.renderer!.setScissor(0, 0, targetW, targetH);
        this.renderer!.clear();
        this.renderer!.render(vp.scene, vp.camera);

        const srcY = this.currentBufferH - targetH;
        vp.ctx2d.clearRect(0, 0, targetW, targetH);
        vp.ctx2d.drawImage(
          this.renderer!.domElement,
          0,
          srcY,
          targetW,
          targetH,
          0,
          0,
          targetW,
          targetH
        );
      } catch {
        vp.visible = false;
      }
    });

    if (renderedAny || this.hasAnyVisibleViewport()) {
      this.scheduleNextTick(now);
    }
  };
}

export const companionRendererPool = new SharedCompanionRendererPool();
