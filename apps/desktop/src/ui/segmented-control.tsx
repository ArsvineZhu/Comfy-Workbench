import * as React from "react";
import { GlassSelection } from "./liquidGlass/GlassSelection";
import { useSegmentedDrag } from "./useSegmentedDrag";
import { cn } from "./utils";
import "@/styles/ui/segmented-control.css";

export interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  disabled?: boolean;
  title?: string;
}

export interface SegmentedControlProps<T extends string> {
  value: T;
  onValueChange: (value: T) => void;
  options: readonly SegmentedOption<T>[];
  size?: "sm" | "md";
  variant?: "default" | "glass";
  kind?: "tabs" | "selection";
  className?: string;
  "aria-label"?: string;
}

export function SegmentedControl<T extends string>({
  value,
  onValueChange,
  options,
  size = "md",
  variant = "default",
  kind = "tabs",
  className,
  "aria-label": ariaLabel,
}: SegmentedControlProps<T>) {
  const selectedIndex = options.findIndex((option) => option.value === value);
  const glass = variant === "glass";
  const enabledIndices = options.flatMap((option, index) => (option.disabled ? [] : [index]));

  const select = (index: number) => {
    const option = options[index];
    if (option) onValueChange(option.value);
  };

  const drag = useSegmentedDrag(selectedIndex, glass, enabledIndices, select);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (enabledIndices.length < 2) return;
    const idx = enabledIndices.indexOf(selectedIndex);
    if (idx < 0) return;
    const nextIndex =
      event.key === "ArrowRight"
        ? (idx + 1) % enabledIndices.length
        : event.key === "ArrowLeft"
          ? (idx - 1 + enabledIndices.length) % enabledIndices.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? enabledIndices.length - 1
              : -1;
    const next = enabledIndices[nextIndex];
    if (next === undefined) return;
    event.preventDefault();
    select(next);
    event.currentTarget.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
  };

  return (
    <div
      role={kind === "tabs" ? "tablist" : "toolbar"}
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
      style={
        glass
          ? ({
              "--segment-count": options.length,
              "--segment-index": Math.max(0, selectedIndex),
            } as React.CSSProperties)
          : undefined
      }
      onPointerDown={glass ? drag.start : undefined}
      onPointerMove={glass ? drag.move : undefined}
      onPointerUp={glass ? (event) => drag.finish(event, true) : undefined}
      onPointerCancel={glass ? (event) => drag.finish(event, false) : undefined}
      onLostPointerCapture={glass ? (event) => drag.finish(event, false) : undefined}
      onClickCapture={
        glass
          ? (event) => {
              if (drag.suppressClick.current && event.detail > 0) {
                event.stopPropagation();
              }
              drag.suppressClick.current = false;
            }
          : undefined
      }
      className={cn(
        "segmented-control",
        size === "sm" ? "segmented-control--sm" : "segmented-control--md",
        variant !== "default" && `segmented-control--${variant}`,
        className,
      )}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role={kind === "tabs" ? "tab" : undefined}
            aria-selected={kind === "tabs" ? active : undefined}
            aria-pressed={kind === "selection" ? active : undefined}
            tabIndex={kind === "tabs" ? (active ? 0 : -1) : undefined}
            disabled={opt.disabled}
            title={opt.title}
            onClick={() => onValueChange(opt.value)}
            className="segmented-control__tab"
          >
            {opt.icon}
            <span className="truncate">{opt.label}</span>
          </button>
        );
      })}
      {glass && selectedIndex >= 0 ? (
        <div className="segmented-control__glass-indicator" aria-hidden="true">
          <GlassSelection />
        </div>
      ) : null}
    </div>
  );
}
