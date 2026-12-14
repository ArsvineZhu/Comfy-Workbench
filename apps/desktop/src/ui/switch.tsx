import { useRef } from "react";
import { GlassHandle } from "./GlassSurface";
import { cn } from "./utils";

export interface SwitchProps {
  checked: boolean;
  disabled?: boolean;
  id?: string;
  className?: string;
  "aria-label"?: string;
  onCheckedChange: (checked: boolean) => void;
}

export function Switch({
  checked,
  disabled,
  id,
  className,
  "aria-label": label,
  onCheckedChange,
}: SwitchProps) {
  const ref = useRef<HTMLSpanElement>(null);
  return (
    <span
      ref={ref}
      className={cn("ui-switch", className)}
      data-disabled={disabled || undefined}
      data-glass-host
    >
      <input
        id={id}
        className="ui-switch__input"
        type="checkbox"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onCheckedChange(event.currentTarget.checked)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.click();
          }
        }}
      />
      <span className="ui-switch__track" aria-hidden="true">
        <span className="ui-switch__thumb">
          <GlassHandle controlRef={ref} disabled={disabled} radius={6.5} />
        </span>
      </span>
    </span>
  );
}
