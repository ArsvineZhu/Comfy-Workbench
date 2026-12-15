import { useRef, type CSSProperties, type RefObject } from "react";
import { GlassSurface } from "./GlassSurface";
import styles from "@/styles/ui/liquidGlass/GlassHandle.module.css";
import motion from "@/styles/ui/liquidGlass/GlassSurface.module.css";

export interface GlassHandleProps {
  readonly controlRef: RefObject<HTMLElement | null>;
  readonly disabled?: boolean;
  readonly slider?: boolean;
  readonly radius?: number;
  readonly cornerK?: number;
  readonly expansion?: number;
}

/** A solid resting capsule reveals one clear lens while the native control is held. */
export function GlassHandle({
  controlRef,
  disabled,
  slider = false,
  radius = 8,
  cornerK = 1,
  expansion = 1.45,
}: GlassHandleProps) {
  const actor = useRef<HTMLSpanElement>(null);
  return (
    <span
      ref={actor}
      className={`${styles.handle} ${motion.actor}`}
      data-glass-handle
      aria-hidden="true"
      style={{ borderRadius: radius, "--handle-expansion": expansion } as CSSProperties}
    >
      <GlassSurface
        controlRef={controlRef}
        actorRef={actor}
        disabled={disabled}
        slider={slider}
        handle
        radius={radius * expansion}
        handleExpansion={expansion}
        cornerK={cornerK}
        className={styles.lens}
      />
      <span className={styles.solid} />
    </span>
  );
}
