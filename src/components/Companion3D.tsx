import React, { useEffect, useRef, useState } from 'react';
import type { CompanionActivity, CompanionVariant } from '../three/companionModels';
import {
  type CompanionPose,
  companionRendererPool,
  type CompanionViewportHandle,
} from '../three/companionRendererPool';

interface Companion3DProps {
  variant: CompanionVariant;
  activity: CompanionActivity;
  pose?: CompanionPose;
  className?: string;
  interactive?: boolean;
  label?: string;
  forceLightTheme?: boolean;
  onAvatarClick?: () => void;
}

function readIsDarkTheme(): boolean {
  if (typeof document === 'undefined') return true;
  return document.documentElement.getAttribute('data-theme') !== 'light';
}

class Companion3DBoundary extends React.Component<
  { fallback: React.ReactNode; children: React.ReactNode },
  { hasError: boolean }
> {
  constructor(props: { fallback: React.ReactNode; children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  override componentDidCatch(): void {
    // Graceful degrade to 2D fallback instead of crashing host view
  }

  override render(): React.ReactNode {
    if (this.state.hasError) return this.props.fallback;
    return this.props.children;
  }
}

export const Companion3D: React.FC<Companion3DProps> = React.memo(
  ({
    variant,
    activity,
    pose = 'full',
    className = '',
    interactive = true,
    label,
    forceLightTheme = false,
    onAvatarClick,
  }) => {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const handleRef = useRef<CompanionViewportHandle | null>(null);
    const [fallback, setFallback] = useState(false);

    const dragState = useRef({
      dragging: false,
      startX: 0,
      startY: 0,
      baseYaw: 0,
      basePitch: 0,
      curYaw: 0,
      curPitch: 0,
      moved: false,
    });

    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;

      const resolveIsDark = () => (forceLightTheme ? false : readIsDarkTheme());

      const handle = companionRendererPool.register(
        canvas,
        variant,
        pose,
        resolveIsDark(),
        activity
      );

      if (!handle) {
        setFallback(true);
        return;
      }

      handleRef.current = handle;

      const observer = new MutationObserver(() => {
        handle.setTheme(resolveIsDark());
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'data-theme'],
      });

      return () => {
        observer.disconnect();
        handle.dispose();
        handleRef.current = null;
      };
      // Register once per canvas/pose; variant & activity stream in via zero-alloc setters below
    }, [pose, forceLightTheme]);

    useEffect(() => {
      handleRef.current?.setVariant(variant);
    }, [variant]);

    useEffect(() => {
      handleRef.current?.setActivity(activity);
    }, [activity]);

    const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!interactive) return;
      e.currentTarget.setPointerCapture?.(e.pointerId);
      dragState.current.dragging = true;
      dragState.current.startX = e.clientX;
      dragState.current.startY = e.clientY;
      dragState.current.moved = false;
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!interactive || !dragState.current.dragging) return;
      const dx = e.clientX - dragState.current.startX;
      const dy = e.clientY - dragState.current.startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        dragState.current.moved = true;
      }
      const nextYaw = Math.max(-1.0, Math.min(1.0, dragState.current.baseYaw + dx * 0.012));
      const nextPitch = Math.max(-0.45, Math.min(0.45, dragState.current.basePitch + dy * 0.008));
      dragState.current.curYaw = nextYaw;
      dragState.current.curPitch = nextPitch;
      handleRef.current?.setDrag(nextYaw, nextPitch, true);
    };

    const handlePointerUp = () => {
      if (!interactive) return;
      if (dragState.current.dragging && !dragState.current.moved) {
        handleRef.current?.hop();
        onAvatarClick?.();
      }
      dragState.current.dragging = false;
      dragState.current.baseYaw = dragState.current.curYaw;
      dragState.current.basePitch = dragState.current.curPitch;
      handleRef.current?.setDrag(dragState.current.curYaw, dragState.current.curPitch, false);
    };

    const fallbackNode = (
      <div
        className={`companion-3d-fallback ${className}`.trim()}
        aria-label={label || 'Vizzard 3D Companion'}
        onClick={onAvatarClick}
      >
        <span className="companion-3d-fallback-mark" />
      </div>
    );

    if (fallback) {
      return fallbackNode;
    }

    return (
      <Companion3DBoundary fallback={fallbackNode}>
        <canvas
          ref={canvasRef}
          className={`companion-3d-canvas ${interactive ? 'is-interactive' : ''} ${className}`.trim()}
          aria-label={label || 'Vizzard 3D Companion'}
          onPointerEnter={interactive ? () => handleRef.current?.setHover(true) : undefined}
          onPointerLeave={
            interactive
              ? () => {
                  handleRef.current?.setHover(false);
                  if (dragState.current.dragging) {
                    dragState.current.dragging = false;
                    handleRef.current?.setDrag(
                      dragState.current.curYaw,
                      dragState.current.curPitch,
                      false
                    );
                  }
                }
              : undefined
          }
          onPointerDown={interactive ? handlePointerDown : undefined}
          onPointerMove={interactive ? handlePointerMove : undefined}
          onPointerUp={interactive ? handlePointerUp : undefined}
        />
      </Companion3DBoundary>
    );
  }
);

Companion3D.displayName = 'Companion3D';
