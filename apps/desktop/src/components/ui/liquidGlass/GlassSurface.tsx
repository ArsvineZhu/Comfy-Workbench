import type { CSSProperties, RefObject } from 'react';
import { Material } from './vendor/adapted/Material';
import { useGlassMotion } from './useGlassMotion';
import '@/styles/components/ui/liquidGlass/vendor/leonard/liquid-glass.css';
import styles from '@/styles/components/ui/liquidGlass/GlassSurface.module.css';
import { glassOptics } from './optics';

interface Props {
  controlRef: RefObject<HTMLElement | null>;
  actorRef?: RefObject<HTMLElement | null>;
  disabled?: boolean;
  slider?: boolean;
  handle?: boolean;
  handleExpansion?: number;
  className?: string;
  radius?: number;
  cornerK?: number;
}

/** Decorative LeonardSEO material; the native control retains all input semantics. */
export function GlassSurface({
  controlRef,
  actorRef,
  disabled,
  slider,
  handle = false,
  handleExpansion,
  className,
  radius = 12,
  cornerK = 1,
}: Props) {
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
  const k = globalThis.CSS?.supports('corner-shape', 'superellipse(1.15)') ? cornerK : 1;
  return (
    <Material
      materialRef={ref}
      radius={radius}
      cornerK={k}
      ior={glass.ior}
      refraction={glass.refraction}
      dispersion={handle ? glass.dispersion * 1.5 : glass.dispersion}
      blur={handle ? 0 : 3}
      saturation={handle ? 1 + (glass.saturation - 1) * 0.2 : glass.saturation}
      specular={handle ? 0.25 * glass.specular : glass.specular}
      {...(handle
        ? {
            handle: true,
            tint: 'transparent',
            bezel: Math.max(2, radius * 0.3),
            thickness: radius * 0.3,
            rimGlow: 0.5,
          }
        : {})}
      aria-hidden="true"
      className={`${styles.surface} ${actorRef ? styles.external : styles.actor} ${className ?? ''}`}
      style={
        {
          cornerShape: `superellipse(${k})`,
          transition: 'transform var(--motion-duration, 0.2s) ease-out, box-shadow 0.3s ease',
        } as CSSProperties
      }
    />
  );
}
