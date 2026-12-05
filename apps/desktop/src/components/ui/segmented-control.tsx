import * as React from "react";
import { cn } from "@/lib/utils";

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
  className?: string;
  "aria-label"?: string;
}

export function SegmentedControl<T extends string>({
  value,
  onValueChange,
  options,
  size = "md",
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
    if (event.key === "ArrowRight") {
      event.preventDefault();
      const next = enabled[(idx + 1) % enabled.length];
      if (next) {
        onValueChange(next.value);
      }
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      const prev = enabled[(idx - 1 + enabled.length) % enabled.length];
      if (prev) {
        onValueChange(prev.value);
      }
    }
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
      className={cn(
        "relative inline-flex items-center rounded-full border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-0.5 select-none",
        size === "sm" ? "h-7 text-[11px]" : "h-8 text-xs",
        className,
      )}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={opt.disabled}
            onClick={() => onValueChange(opt.value)}
            className={cn(
              "relative inline-flex items-center justify-center gap-1.5 rounded-full font-medium transition-all duration-150 cursor-pointer disabled:pointer-events-none disabled:opacity-45",
              size === "sm" ? "px-2.5 h-6" : "px-3.5 h-7",
              active
                ? "bg-[var(--bg-surface)] border border-[var(--border-hairline)] shadow-[var(--shadow-card)] text-[var(--fg-primary)]"
                : "border border-transparent text-[var(--fg-muted)] hover:text-[var(--fg-primary)]",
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
