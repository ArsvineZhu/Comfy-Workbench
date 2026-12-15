import { glassOptics } from "./optics";
import { Material } from "./vendor/adapted/Material";
import styles from "@/styles/ui/liquidGlass/GlassSelection.module.css";
import "@/styles/ui/liquidGlass/vendor/leonard/liquid-glass.css";

export function GlassSelection() {
  return (
    <Material
      aria-hidden="true"
      data-glass-selection
      className={styles.lens}
      handle
      radius={999}
      bezel={3}
      thickness={3}
      rimGlow={0.5}
      dispersion={0}
      saturation={1 + (glassOptics.saturation - 1) * 0.2}
      specular={0.13 * glassOptics.specular}
      blur={0}
      tint="transparent"
    />
  );
}
