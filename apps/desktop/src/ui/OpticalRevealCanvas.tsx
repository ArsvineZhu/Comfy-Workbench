import { useCallback, useEffect, useRef, useState } from "react";
import {
  createOpticalRevealRenderer,
  DEFAULT_PREVIEW_PALETTE,
  OPTICAL_REVEAL_DEFAULTS,
  type OpticalRevealRenderer,
  type PreviewPalette,
} from "./opticalRevealShader";
import { cn } from "./utils";

export interface OpticalRevealCanvasProps {
  mode: "wait" | "reveal";
  progress: number;
  sampleCanvas?: HTMLCanvasElement | null;
  palette?: PreviewPalette | null;
  textureId?: number;
  className?: string;
}

type MutableRgb = [number, number, number];
type MutablePalette = [MutableRgb, MutableRgb, MutableRgb, MutableRgb];

function clonePalette(p: PreviewPalette): MutablePalette {
  return [[...p[0]], [...p[1]], [...p[2]], [...p[3]]];
}

function stepPalette(current: MutablePalette, target: PreviewPalette, alpha: number): void {
  for (let i = 0; i < 4; i += 1) {
    current[i]![0] += (target[i]![0] - current[i]![0]) * alpha;
    current[i]![1] += (target[i]![1] - current[i]![1]) * alpha;
    current[i]![2] += (target[i]![2] - current[i]![2]) * alpha;
  }
}

export function OpticalRevealCanvas({
  mode,
  progress,
  sampleCanvas = null,
  palette = null,
  textureId = 0,
  className,
}: OpticalRevealCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<OpticalRevealRenderer | null>(null);
  const uploadedIdRef = useRef(0);
  const simTimeRef = useRef(1.2);
  const smoothProgressRef = useRef(0);
  const smoothPaletteRef = useRef<MutablePalette>(clonePalette(DEFAULT_PREVIEW_PALETTE));
  const [staticMode, setStaticMode] = useState(false);
  const [drawCount, setDrawCount] = useState(0);

  const liveRef = useRef({ mode, progress, sampleCanvas, palette, textureId });

  const syncUpload = useCallback((renderer: OpticalRevealRenderer) => {
    const { sampleCanvas: src, textureId: id } = liveRef.current;
    if (src && id > 0 && uploadedIdRef.current !== id) {
      renderer.uploadPreview(src);
      uploadedIdRef.current = id;
    }
  }, []);

  const drawStaticFrame = useCallback(() => {
    if (!canvasRef.current) return;
    const latest = liveRef.current;
    const clampedProgress = latest.mode === "wait" ? 0 : Math.min(1, Math.max(0, latest.progress));
    smoothProgressRef.current = clampedProgress;
    smoothPaletteRef.current = clonePalette(latest.palette ?? DEFAULT_PREVIEW_PALETTE);
    const renderer = rendererRef.current;
    if (renderer) {
      syncUpload(renderer);
      renderer.draw({
        time: 1.6,
        density: OPTICAL_REVEAL_DEFAULTS.density,
        dispersion: OPTICAL_REVEAL_DEFAULTS.dispersion,
        warp: OPTICAL_REVEAL_DEFAULTS.warp,
        progress: clampedProgress,
        overlayMode: latest.mode === "reveal",
        dotsEnabled: true,
        colorMode: OPTICAL_REVEAL_DEFAULTS.colorMode,
        hasPreview: Boolean(
          latest.mode === "reveal" && latest.sampleCanvas && latest.textureId > 0,
        ),
        palette: smoothPaletteRef.current,
      });
    }
    setDrawCount((n) => n + 1);
  }, [syncUpload]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const mq =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    let rafId: number | null = null;
    let lastTime = performance.now();
    let active = true;

    const stopLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const tick = (now: number) => {
      const renderer = rendererRef.current;
      if (!active || !renderer || document.hidden || mq?.matches) {
        stopLoop();
        return;
      }
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) * 0.001));
      lastTime = now;
      simTimeRef.current += dt * OPTICAL_REVEAL_DEFAULTS.speed;
      const latest = liveRef.current;
      syncUpload(renderer);
      const targetProgress = latest.mode === "wait" ? 0 : Math.min(1, Math.max(0, latest.progress));
      smoothProgressRef.current =
        latest.mode === "wait" || targetProgress === 0
          ? 0
          : smoothProgressRef.current +
            (targetProgress - smoothProgressRef.current) * Math.min(1, dt * 6);
      stepPalette(
        smoothPaletteRef.current,
        latest.palette ?? DEFAULT_PREVIEW_PALETTE,
        Math.min(1, dt * 5),
      );
      renderer.draw({
        time: simTimeRef.current,
        density: OPTICAL_REVEAL_DEFAULTS.density,
        dispersion: OPTICAL_REVEAL_DEFAULTS.dispersion,
        warp: OPTICAL_REVEAL_DEFAULTS.warp,
        progress: smoothProgressRef.current,
        overlayMode: latest.mode === "reveal",
        dotsEnabled: true,
        colorMode: OPTICAL_REVEAL_DEFAULTS.colorMode,
        hasPreview: Boolean(
          latest.mode === "reveal" && latest.sampleCanvas && latest.textureId > 0,
        ),
        palette: smoothPaletteRef.current,
      });
      rafId = window.requestAnimationFrame(tick);
    };

    const syncMotion = () => {
      if (!active) return;
      if (mq?.matches) {
        setStaticMode(true);
        stopLoop();
        drawStaticFrame();
      } else {
        setStaticMode(false);
        if (!rendererRef.current) drawStaticFrame();
        else if (!document.hidden && rafId === null) {
          lastTime = performance.now();
          rafId = window.requestAnimationFrame(tick);
        }
      }
    };

    rendererRef.current?.dispose();
    uploadedIdRef.current = 0;
    rendererRef.current = createOpticalRevealRenderer(canvas);
    syncMotion();

    const onVis = () => (document.hidden ? stopLoop() : syncMotion());
    document.addEventListener("visibilitychange", onVis);
    mq?.addEventListener("change", syncMotion);
    return () => {
      active = false;
      stopLoop();
      document.removeEventListener("visibilitychange", onVis);
      mq?.removeEventListener("change", syncMotion);
      rendererRef.current?.dispose();
      rendererRef.current = null;
    };
  }, [drawStaticFrame, syncUpload]);

  const didMountRef = useRef(false);
  useEffect(() => {
    liveRef.current = { mode, progress, sampleCanvas, palette, textureId };
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    if (
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      drawStaticFrame();
    }
  }, [drawStaticFrame, mode, palette, progress, sampleCanvas, textureId]);

  return (
    <div className={cn("pointer-events-none", className)} aria-hidden="true">
      <canvas
        ref={canvasRef}
        data-static-frame={staticMode ? "true" : "false"}
        data-static-draws={drawCount}
        className="optical-canvas preview-stage__optical-canvas"
      />
    </div>
  );
}
