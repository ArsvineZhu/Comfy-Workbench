import type { CSSProperties, HTMLAttributes, ReactNode, RefObject } from "react";
import { glassOptics } from "./optics";
import { useGlassMotion } from "./useGlassMotion";
import { Material } from "./vendor/adapted/Material";
import type { SurfaceProfile } from "./vendor/adapted/maps";
import "@/styles/ui/liquidGlass/vendor/leonard/liquid-glass.css";
import styles from "@/styles/ui/liquidGlass/GlassSurface.module.css";

export interface GlassSurfaceProps extends HTMLAttributes<HTMLDivElement> {
  readonly children?: ReactNode;
  readonly controlRef?: RefObject<HTMLElement | null>;
  readonly actorRef?: RefObject<HTMLElement | null>;
  readonly disabled?: boolean;
  readonly slider?: boolean;
  readonly handle?: boolean;
  readonly handleExpansion?: number;
  readonly className?: string;
  readonly radius?: number;
  readonly cornerK?: number;
  readonly ior?: number;
  readonly refraction?: number;
  readonly dispersion?: number;
  readonly blur?: number;
  readonly saturation?: number;
  readonly specular?: number;
  readonly rimGlow?: number;
  readonly tint?: "light" | "dark" | (string & {});
  readonly profile?: SurfaceProfile;
}

/** Decorative LeonardSEO material; the native control retains all input semantics. */
export function GlassSurface({
  children,
  controlRef,
  actorRef,
  disabled,
  slider,
  handle = false,
  handleExpansion,
  className,
  radius = 12,
  cornerK = 1,
  ior,
  refraction,
  dispersion,
  blur,
  saturation,
  specular,
  rimGlow,
  tint,
  profile,
  style,
  ...rest
}: GlassSurfaceProps) {
  const glass = glassOptics;
  const ref = useGlassMotion({
    controlRef,
    actorRef,
    enabled: !disabled,
    slider,
    handle,
    handleExpansion,
    dragDeformation: true,
    elasticity: glass.elasticity,
  });
  const k = globalThis.CSS?.supports?.("corner-shape", "superellipse(1.15)") ? cornerK : 1;
  const overlayLayer = Boolean(controlRef || actorRef);

  return (
    <Material
      materialRef={ref}
      radius={radius}
      cornerK={k}
      ior={ior ?? glass.ior}
      refraction={refraction ?? glass.refraction}
      dispersion={dispersion ?? (handle ? glass.dispersion * 1.5 : glass.dispersion)}
      blur={blur ?? (handle ? 0 : 3)}
      saturation={saturation ?? (handle ? 1 + (glass.saturation - 1) * 0.2 : glass.saturation)}
      specular={specular ?? (handle ? 0.25 * glass.specular : glass.specular)}
      profile={profile}
      {...(handle
        ? {
            handle: true,
            tint: tint ?? "transparent",
            bezel: Math.max(2, radius * 0.3),
            thickness: radius * 0.3,
            rimGlow: rimGlow ?? 0.5,
          }
        : {
            ...(tint !== undefined ? { tint } : {}),
            ...(rimGlow !== undefined ? { rimGlow } : {}),
          })}
      aria-hidden={overlayLayer ? "true" : rest["aria-hidden"]}
      className={[
        overlayLayer && styles.surface,
        actorRef ? styles.external : styles.actor,
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      style={
        {
          ...style,
          cornerShape: `superellipse(${k})`,
          transition: "transform var(--motion-duration, 0.2s) ease-out, box-shadow 0.3s ease",
        } as CSSProperties
      }
      {...rest}
    >
      {children}
    </Material>
  );
}
