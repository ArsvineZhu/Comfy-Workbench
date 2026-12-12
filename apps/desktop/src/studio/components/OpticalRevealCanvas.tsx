import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import {
  OPTICAL_REVEAL_DEFAULTS,
  createOpticalRevealRenderer,
  type OpticalRevealRenderer,
} from "@/studio/lib/opticalRevealShader";
import { DEFAULT_PREVIEW_PALETTE, type PreviewPalette } from "@/studio/lib/previewColors";

interface OpticalRevealCanvasProps {
  mode: "wait" | "reveal";
  progress: number;
  sampleCanvas: HTMLCanvasElement | null;
  palette: PreviewPalette | null;
  textureVersion: number;
  className?: string;
}

type MutableRgb = [number, number, number];
type MutablePalette = [MutableRgb, MutableRgb, MutableRgb, MutableRgb];

function clonePalette(palette: PreviewPalette): MutablePalette {
  return [
    [...palette[0]],
    [...palette[1]],
    [...palette[2]],
    [...palette[3]],
  ];
}

function stepPalette(current: MutablePalette, target: PreviewPalette, alpha: number): void {
  for (let i = 0; i < 4; i += 1) {
    const cur = current[i]!;
    const dst = target[i]!;
    cur[0] += (dst[0] - cur[0]) * alpha;
    cur[1] += (dst[1] - cur[1]) * alpha;
    cur[2] += (dst[2] - cur[2]) * alpha;
  }
}

export function OpticalRevealCanvas({
  mode,
  progress,
  sampleCanvas,
  palette,
  textureVersion,
  className,
}: OpticalRevealCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<OpticalRevealRenderer | null>(null);
  const uploadedVersionRef = useRef(0);
  const simTimeRef = useRef(1.2);
  const smoothProgressRef = useRef(0);
  const smoothPaletteRef = useRef<MutablePalette>(clonePalette(DEFAULT_PREVIEW_PALETTE));
  const [fallback, setFallback] = useState(false);

  const liveRef = useRef({ mode, progress, sampleCanvas, palette, textureVersion });
  liveRef.current = { mode, progress, sampleCanvas, palette, textureVersion };

  const syncUpload = useCallback((renderer: OpticalRevealRenderer) => {
    const { sampleCanvas: src, textureVersion: version } = liveRef.current;
    if (src && version > 0 && uploadedVersionRef.current !== version) {
      renderer.uploadPreview(src);
      uploadedVersionRef.current = version;
    }
  }, []);

  const drawStaticFrame = useCallback((renderer: OpticalRevealRenderer) => {
    const latest = liveRef.current;
    syncUpload(renderer);
    const clampedProgress = latest.mode === "wait" ? 0 : Math.min(1, Math.max(0, latest.progress));
    smoothProgressRef.current = clampedProgress;
    smoothPaletteRef.current = clonePalette(latest.palette ?? DEFAULT_PREVIEW_PALETTE);
    renderer.draw({
      time: 1.6,
      density: OPTICAL_REVEAL_DEFAULTS.density,
      dispersion: OPTICAL_REVEAL_DEFAULTS.dispersion,
      warp: OPTICAL_REVEAL_DEFAULTS.warp,
      progress: clampedProgress,
      overlayMode: latest.mode === "reveal",
      dotsEnabled: true,
      colorMode: OPTICAL_REVEAL_DEFAULTS.colorMode,
      hasPreview: Boolean(latest.mode === "reveal" && latest.sampleCanvas && latest.textureVersion > 0),
      palette: smoothPaletteRef.current,
    });
  }, [syncUpload]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const motionQuery = typeof window.matchMedia === "function"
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
      if (!active || !renderer || document.hidden || motionQuery?.matches) {
        rafId = null;
        return;
      }
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) * 0.001));
      lastTime = now;
      simTimeRef.current += dt * OPTICAL_REVEAL_DEFAULTS.speed;

      const latest = liveRef.current;
      syncUpload(renderer);

      const targetProgress = latest.mode === "wait" ? 0 : Math.min(1, Math.max(0, latest.progress));
      if (latest.mode === "wait" || targetProgress === 0) {
        smoothProgressRef.current = 0;
      } else {
        smoothProgressRef.current += (targetProgress - smoothProgressRef.current) * Math.min(1, dt * 6);
      }

      const targetPalette = latest.palette ?? DEFAULT_PREVIEW_PALETTE;
      stepPalette(smoothPaletteRef.current, targetPalette, Math.min(1, dt * 5));

      renderer.draw({
        time: simTimeRef.current,
        density: OPTICAL_REVEAL_DEFAULTS.density,
        dispersion: OPTICAL_REVEAL_DEFAULTS.dispersion,
        warp: OPTICAL_REVEAL_DEFAULTS.warp,
        progress: smoothProgressRef.current,
        overlayMode: latest.mode === "reveal",
        dotsEnabled: true,
        colorMode: OPTICAL_REVEAL_DEFAULTS.colorMode,
        hasPreview: Boolean(latest.mode === "reveal" && latest.sampleCanvas && latest.textureVersion > 0),
        palette: smoothPaletteRef.current,
      });

      rafId = window.requestAnimationFrame(tick);
    };

    const startOrRenderStatic = () => {
      const renderer = rendererRef.current;
      if (!renderer || !active) return;
      if (motionQuery?.matches) {
        stopLoop();
        drawStaticFrame(renderer);
      } else if (!document.hidden && rafId === null) {
        lastTime = performance.now();
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const initRenderer = () => {
      rendererRef.current?.dispose();
      uploadedVersionRef.current = 0;
      const next = createOpticalRevealRenderer(canvas);
      rendererRef.current = next;
      if (!next) {
        setFallback(true);
        return;
      }
      setFallback(false);
      startOrRenderStatic();
    };

    initRenderer();

    const resizeObserver = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          const renderer = rendererRef.current;
          if (renderer && motionQuery?.matches) {
            drawStaticFrame(renderer);
          }
        })
      : null;
    resizeObserver?.observe(canvas);

    const handleVisibility = () => {
      if (document.hidden) {
        stopLoop();
      } else {
        startOrRenderStatic();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);

    const handleMotionChange = () => {
      startOrRenderStatic();
    };
    motionQuery?.addEventListener("change", handleMotionChange);

    const handleContextLost = (event: Event) => {
      event.preventDefault();
      stopLoop();
      rendererRef.current?.dispose();
      rendererRef.current = null;
      setFallback(true);
    };

    const handleContextRestored = () => {
      initRenderer();
    };

    canvas.addEventListener("webglcontextlost", handleContextLost);
    canvas.addEventListener("webglcontextrestored", handleContextRestored);

    return () => {
      active = false;
      stopLoop();
      resizeObserver?.disconnect();
      document.removeEventListener("visibilitychange", handleVisibility);
      motionQuery?.removeEventListener("change", handleMotionChange);
      canvas.removeEventListener("webglcontextlost", handleContextLost);
      canvas.removeEventListener("webglcontextrestored", handleContextRestored);
      rendererRef.current?.dispose();
      rendererRef.current = null;
      uploadedVersionRef.current = 0;
    };
  }, [drawStaticFrame, syncUpload]);

  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    if (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      drawStaticFrame(renderer);
    }
  }, [drawStaticFrame, mode, progress, palette, sampleCanvas, textureVersion]);

  return (
    <div className={cn("pointer-events-none", className)} aria-hidden="true">
      <canvas
        ref={canvasRef}
        data-fallback={fallback ? "true" : undefined}
        className="preview-stage__optical-canvas"
      />
    </div>
  );
}
