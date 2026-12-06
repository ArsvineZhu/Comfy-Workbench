import * as React from "react";
import { cn } from "@/lib/utils";
import "./segmented-control.css";

export interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  disabled?: boolean;
}

interface SegmentedControlProps<T extends string> {
  value: T;
  onValueChange: (value: T) => void;
  options: readonly SegmentedOption<T>[];
  size?: "sm" | "md";
  variant?: "default" | "toolbar";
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
  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const enabled = options.filter((opt) => !opt.disabled);
    if (enabled.length < 2) {
      return;
    }
    const idx = enabled.findIndex((opt) => opt.value === value);
    if (idx < 0) {
      return;
    }
    const nextIndex = event.key === "ArrowRight" ? (idx + 1) % enabled.length
      : event.key === "ArrowLeft" ? (idx - 1 + enabled.length) % enabled.length
        : event.key === "Home" ? 0
          : event.key === "End" ? enabled.length - 1 : -1;
    const next = enabled[nextIndex];
    if (!next) return;
    event.preventDefault();
    onValueChange(next.value);
    const optionIndex = options.findIndex((option) => option.value === next.value);
    event.currentTarget.querySelectorAll<HTMLButtonElement>("button")[optionIndex]?.focus();
  };

  return (
    <div
      role={kind === "tabs" ? "tablist" : "group"}
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
      className={cn(
        "segmented-control",
        size === "sm" ? "segmented-control--sm" : "segmented-control--md",
        variant === "toolbar" && "segmented-control--toolbar",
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
            onClick={() => onValueChange(opt.value)}
            className={cn(
              "segmented-control__tab",
            )}
          >
            {opt.icon}
            <span className="truncate">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}
