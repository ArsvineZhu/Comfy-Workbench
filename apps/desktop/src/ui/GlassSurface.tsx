import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
  type RefObject,
} from "react";
import { getRefractiveGlassMaps, type SurfaceProfile } from "./glassMaps";
import { cn } from "./utils";

export interface GlassSurfaceProps extends HTMLAttributes<HTMLDivElement> {
  readonly children?: ReactNode;
  readonly controlRef?: RefObject<HTMLElement | null>;
  readonly disabled?: boolean;
  readonly slider?: boolean;
  readonly handle?: boolean;
  readonly radius?: number;
  readonly cornerK?: number;
  readonly ior?: number;
  readonly refraction?: number;
  readonly dispersion?: number;
  readonly blur?: number;
  readonly saturation?: number;
  readonly specular?: number;
  readonly tint?: "light" | "dark" | (string & {});
  readonly profile?: SurfaceProfile;
}

const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function isReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function supportsSvgBackdrop(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Chrome\/\d+/.test(navigator.userAgent) && !/CriOS|FxiOS|EdgiOS/.test(navigator.userAgent);
}

export function GlassSurface({
  children,
  controlRef,
  disabled = false,
  handle = false,
  slider: _slider,
  radius = 12,
  ior = 1.85,
  refraction = 1.35,
  dispersion = 0.08,
  blur,
  saturation = 1.45,
  specular = 0.9,
  tint = "light",
  profile = "squircle",
  className,
  style,
  ...rest
}: GlassSurfaceProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const filterId = "lg-" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [reducedMotion, setReducedMotion] = useState<boolean>(isReducedMotion);
  const [svgSupported, setSvgSupported] = useState<boolean>(false);

  useIsoLayoutEffect(() => {
    setSvgSupported(supportsSvgBackdrop());
    const el = hostRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.round(el.offsetWidth || 64);
      const h = Math.round(el.offsetHeight || 28);
      setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReducedMotion(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    const control = controlRef?.current;
    const el = hostRef.current;
    if (!control || !el || disabled) return;
    let rafId: number | null = null;
    let targetScale = 1;
    let currentScale = 1;
    const cancelLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };
    if (reducedMotion) {
      cancelLoop();
      el.style.removeProperty("transform");
      return cancelLoop;
    }
    const step = () => {
      if (isReducedMotion()) {
        cancelLoop();
        el.style.removeProperty("transform");
        return;
      }
      currentScale += (targetScale - currentScale) * 0.25;
      el.style.transform = `translateZ(0) scale(${currentScale.toFixed(4)})`;
      rafId = Math.abs(targetScale - currentScale) > 0.002 ? window.requestAnimationFrame(step) : null;
    };
    const onDown = () => {
      if (isReducedMotion()) return;
      targetScale = handle ? 1.08 : 1.02;
      if (rafId === null) rafId = window.requestAnimationFrame(step);
    };
    const onUp = () => {
      targetScale = 1;
      if (!isReducedMotion() && rafId === null) rafId = window.requestAnimationFrame(step);
    };
    control.addEventListener("pointerdown", onDown);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      cancelLoop();
      control.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [controlRef, disabled, handle, reducedMotion]);

  const maps = useMemo(
    () => (size.w < 4 || size.h < 4 ? null : getRefractiveGlassMaps({ width: size.w, height: size.h, radius, ior, refraction, profile })),
    [ior, profile, radius, refraction, size.h, size.w],
  );

  const effectiveBlur = blur ?? (handle ? 0 : 4);
  const useSvg = Boolean(svgSupported && maps?.displacement);
  const backdrop = useSvg
    ? `blur(${effectiveBlur}px) url(#${filterId}) saturate(${saturation}) brightness(${handle ? 1 : 1.04})`
    : `blur(${Math.max(effectiveBlur, 8)}px) saturate(${saturation}) brightness(1.04)`;
  const dispScale = maps?.scale ?? 0;

  return (
    <div
      ref={hostRef}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      className={cn("lg", tint === "dark" && "lg--dark", !useSvg && "lg--fallback", controlRef && "glass-surface-layer", className)}
      style={{
        ...style,
        borderRadius: radius,
        "--lg-specular-opacity": specular,
        ...(tint !== "light" && tint !== "dark" ? { "--lg-tint": tint } : {}),
        backdropFilter: backdrop,
        WebkitBackdropFilter: backdrop,
      } as CSSProperties}
      {...rest}
    >
      <div className="lg__tint" style={maps?.mask ? { maskImage: `url(${maps.mask})`, WebkitMaskImage: `url(${maps.mask})` } : undefined} />
      {maps?.specular ? <div className="lg__specular" style={{ backgroundImage: `url(${maps.specular})` }} /> : null}
      <div className="lg__glow" />
      {children ? <div className="lg__content">{children}</div> : null}
      {useSvg && maps ? (
        <svg className="lg__defs" aria-hidden="true" focusable="false" width="0" height="0">
          <filter id={filterId} x="0" y="0" width={maps.width} height={maps.height} filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
            <feImage href={maps.displacement} x="0" y="0" width={maps.width} height={maps.height} preserveAspectRatio="none" result="map" />
            {dispersion > 0 ? (
              <>
                <feDisplacementMap in="SourceGraphic" in2="map" scale={dispScale * (1 + dispersion)} xChannelSelector="R" yChannelSelector="G" result="dispR" />
                <feColorMatrix in="dispR" type="matrix" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="r" />
                <feDisplacementMap in="SourceGraphic" in2="map" scale={dispScale} xChannelSelector="R" yChannelSelector="G" result="dispG" />
                <feColorMatrix in="dispG" type="matrix" values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" result="g" />
                <feDisplacementMap in="SourceGraphic" in2="map" scale={dispScale * (1 - dispersion)} xChannelSelector="R" yChannelSelector="G" result="dispB" />
                <feColorMatrix in="dispB" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" result="b" />
                <feComposite in="r" in2="g" operator="arithmetic" k2="1" k3="1" result="rg" />
                <feComposite in="rg" in2="b" operator="arithmetic" k2="1" k3="1" />
              </>
            ) : (
              <feDisplacementMap in="SourceGraphic" in2="map" scale={dispScale} xChannelSelector="R" yChannelSelector="G" />
            )}
          </filter>
        </svg>
      ) : null}
    </div>
  );
}

export function GlassHandle({
  controlRef,
  disabled,
  radius = 8,
  slider,
}: {
  controlRef: RefObject<HTMLElement | null>;
  disabled?: boolean;
  radius?: number;
  cornerK?: number;
  slider?: boolean;
}) {
  return (
    <span className="glass-handle-shell">
      <GlassSurface controlRef={controlRef} disabled={disabled} slider={slider} handle radius={radius} tint="transparent" aria-hidden="true" />
    </span>
  );
}

export function GlassSelection() {
  return (
    <span className="glass-selection-pill">
      <GlassSurface radius={999} dispersion={0.05} blur={4} aria-hidden="true" />
    </span>
  );
}
