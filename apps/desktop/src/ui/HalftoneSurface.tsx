import { useCallback, useEffect, useRef, useState } from "react";
import {
  createFullscreenQuadPass,
  DEFAULT_PREVIEW_PALETTE,
  type FullscreenQuadPass,
  type PreviewPalette,
} from "./opticalRevealShader";
import { cn } from "./utils";

export type HalftoneState = "wait" | "progress" | "reveal";

export interface HalftoneUniforms {
  readonly time: number;
  readonly density: number;
  readonly dotRadius: number;
  readonly luminance: number;
  readonly dispersion: number;
}

export interface HalftoneSurfaceProps {
  readonly state?: HalftoneState;
  readonly progress?: number;
  readonly density?: number;
  readonly palette?: PreviewPalette;
  readonly className?: string;
}

const HALFTONE_FS = `#version 300 es
  precision highp float;
  out vec4 fragColor;
  uniform vec2 u_res;
  uniform float u_time, u_density, u_radius, u_luma, u_disp;
  uniform vec3 u_c0, u_c1;

  mat2 rot(float a) { float s = sin(a), c = cos(a); return mat2(c, -s, s, c); }

  float dotGrid(vec2 p, float shift) {
    vec2 q = rot(0.38) * p * u_density + vec2(shift, -shift * 0.65);
    float wave = 0.5 + 0.5 * sin(p.x * 2.4 - p.y * 1.8 + u_time);
    float r = u_radius * mix(0.65, 1.18, wave);
    return smoothstep(r + 0.04, r - 0.04, length(fract(q) - 0.5));
  }

  void main() {
    vec2 uv = gl_FragCoord.xy / max(u_res, vec2(1.0));
    vec2 p = (gl_FragCoord.xy - 0.5 * u_res) / max(1.0, min(u_res.x, u_res.y));
    vec3 tint = mix(u_c0, u_c1, clamp(uv.x * 0.65 + uv.y * 0.35, 0.0, 1.0));
    vec3 dots = vec3(dotGrid(p, u_disp), dotGrid(p, 0.0), dotGrid(p, -u_disp)) * tint * u_luma;
    fragColor = vec4(vec3(0.055, 0.058, 0.072) + dots, 1.0);
  }
`;

export function computeHalftoneUniforms(
  state: HalftoneState,
  rawProgress: number,
  reducedMotion: boolean,
  timeSeconds = 0,
  baseDensity = 36,
): HalftoneUniforms {
  const p = Math.min(1, Math.max(0, Number.isFinite(rawProgress) ? rawProgress : 0));
  const time = reducedMotion ? 1.25 : timeSeconds;
  if (state === "wait") {
    return {
      time,
      density: baseDensity * 0.85,
      dotRadius: 0.16,
      luminance: 0.36,
      dispersion: 0.08,
    };
  }
  if (state === "reveal") {
    return {
      time,
      density: baseDensity * 1.25,
      dotRadius: 0.31,
      luminance: 0.88,
      dispersion: 0.12,
    };
  }
  return {
    time,
    density: baseDensity * (0.9 + p * 0.3),
    dotRadius: 0.17 + p * 0.13,
    luminance: 0.4 + p * 0.44,
    dispersion: 0.08 + p * 0.04,
  };
}

export function HalftoneSurface({
  state = "wait",
  progress = 0,
  density = 36,
  palette = DEFAULT_PREVIEW_PALETTE,
  className,
}: HalftoneSurfaceProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const passRef = useRef<FullscreenQuadPass | null>(null);
  const liveRef = useRef({ state, progress, density, palette });
  const [reduced, setReduced] = useState(false);
  const [renderedFrames, setRenderedFrames] = useState(0);

  const renderDeterministicFrame = useCallback((isReduced: boolean, timeSec: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const cur = liveRef.current;
    const u = computeHalftoneUniforms(cur.state, cur.progress, isReduced, timeSec, cur.density);
    const pass = passRef.current;
    if (pass && !pass.isDisposed()) {
      const w = Math.max(2, Math.floor(canvas.clientWidth || 64));
      const h = Math.max(2, Math.floor(canvas.clientHeight || 64));
      const { gl } = pass;
      gl.useProgram(pass.program);
      gl.uniform2f(pass.uniform("u_res"), w, h);
      gl.uniform1f(pass.uniform("u_time"), u.time);
      gl.uniform1f(pass.uniform("u_density"), u.density);
      gl.uniform1f(pass.uniform("u_radius"), u.dotRadius);
      gl.uniform1f(pass.uniform("u_luma"), u.luminance);
      gl.uniform1f(pass.uniform("u_disp"), u.dispersion);
      gl.uniform3fv(pass.uniform("u_c0"), cur.palette[0]);
      gl.uniform3fv(pass.uniform("u_c1"), cur.palette[1]);
      pass.drawQuad(w, h);
    }
    setRenderedFrames((c) => c + 1);
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    passRef.current?.dispose();
    passRef.current = createFullscreenQuadPass(canvas, HALFTONE_FS);
    const mq =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    let rafId: number | null = null;
    const startAt = performance.now();
    let mounted = true;

    const cancelRaf = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const frameLoop = (now: number) => {
      if (!mounted || document.hidden || mq?.matches) {
        cancelRaf();
        return;
      }
      renderDeterministicFrame(false, (now - startAt) * 0.001);
      if (passRef.current) rafId = window.requestAnimationFrame(frameLoop);
    };

    const sync = () => {
      if (!mounted) return;
      if (mq?.matches) {
        setReduced(true);
        cancelRaf();
        renderDeterministicFrame(true, 1.25);
      } else {
        setReduced(false);
        if (document.hidden) {
          cancelRaf();
          return;
        }
        renderDeterministicFrame(false, (performance.now() - startAt) * 0.001);
        if (passRef.current && rafId === null) {
          rafId = window.requestAnimationFrame(frameLoop);
        }
      }
    };

    sync();
    mq?.addEventListener("change", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      mounted = false;
      cancelRaf();
      mq?.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", sync);
      passRef.current?.dispose();
      passRef.current = null;
    };
  }, [renderDeterministicFrame]);

  const didMountRef = useRef(false);
  useEffect(() => {
    liveRef.current = { state, progress, density, palette };
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    if (
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      renderDeterministicFrame(true, 1.25);
    }
  }, [density, palette, progress, renderDeterministicFrame, state]);

  return (
    <div className={cn("relative overflow-hidden", className)} aria-hidden="true">
      <canvas
        ref={canvasRef}
        data-halftone-state={state}
        data-reduced-motion={reduced ? "true" : "false"}
        data-frame-count={renderedFrames}
        className="halftone-canvas"
      />
    </div>
  );
}
