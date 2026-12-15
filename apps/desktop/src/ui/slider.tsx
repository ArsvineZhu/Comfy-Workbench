import { useEffect, useRef, type CSSProperties } from "react";
import { GlassHandle } from "./liquidGlass/GlassHandle";
import { cn } from "./utils";
import "@/styles/ui/slider.css";

export interface SliderProps {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-valuetext"?: string;
  onValueChange: (value: number) => void;
  onValueCommit?: (value: number) => void;
  onPointerCancel?: () => void;
}

export function Slider({
  value,
  min = 0,
  max = 100,
  step = 1,
  disabled,
  className,
  "aria-label": label,
  "aria-valuetext": valueText,
  onValueChange,
  onValueCommit,
  onPointerCancel,
}: SliderProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const commitRef = useRef(onValueCommit);
  commitRef.current = onValueCommit;
  const range = max - min;
  const fraction = range > 0 ? Math.min(1, Math.max(0, (value - min) / range)) : 0;
  const steps = step > 0 ? Math.round(range / step) : 0;
  const stops =
    steps > 0 && steps <= 7 ? Array.from({ length: steps + 1 }, (_, index) => index / steps) : [];

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const commit = () => commitRef.current?.(input.valueAsNumber);
    input.addEventListener("change", commit);
    return () => input.removeEventListener("change", commit);
  }, []);

  return (
    <div
      className={cn("ui-slider", className)}
      data-glass-host
      data-disabled={disabled || undefined}
      style={{ "--slider-fraction": fraction } as CSSProperties}
    >
      <div className="ui-slider__track" aria-hidden="true">
        <span className="ui-slider__range" />
      </div>
      {stops.length ? (
        <div className="ui-slider__stops" aria-hidden="true">
          {stops.map((stop) => (
            <span key={stop} style={{ insetInlineStart: `${stop * 100}%` }} />
          ))}
        </div>
      ) : null}
      <input
        ref={inputRef}
        className="ui-slider__input"
        type="range"
        aria-label={label}
        aria-valuetext={valueText}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(event) => onValueChange(event.currentTarget.valueAsNumber)}
        onPointerCancel={onPointerCancel}
      />
      <span className="ui-slider__thumb" aria-hidden="true">
        <GlassHandle controlRef={inputRef} disabled={disabled} radius={8} cornerK={1.15} slider />
      </span>
    </div>
  );
}
