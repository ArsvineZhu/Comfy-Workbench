import { useCallback, useEffect, useRef } from "react";
import { GlassHandle } from "./liquidGlass/GlassHandle";
import { cn } from "./utils";
import "@/styles/ui/switch.css";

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
  const track = useRef<HTMLSpanElement>(null);
  const thumb = useRef<HTMLSpanElement>(null);
  const gesture = useRef<{
    id: number;
    x: number;
    y: number;
    start: number;
    travel: number;
    direction: number;
    dragging: boolean;
    value: boolean;
  } | null>(null);
  const suppressClick = useRef(false);

  const finish = useCallback(() => {
    if (gesture.current?.dragging) suppressClick.current = true;
    gesture.current = null;
    ref.current?.removeAttribute("data-switch-dragging");
    ref.current?.style.removeProperty("--switch-position");
  }, []);

  useEffect(() => {
    window.addEventListener("blur", finish);
    return () => window.removeEventListener("blur", finish);
  }, [finish]);

  useEffect(() => {
    if (disabled) finish();
  }, [disabled, finish]);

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
        onChange={(event) => {
          if (!event.nativeEvent.defaultPrevented) {
            onCheckedChange(event.currentTarget.checked);
          }
        }}
        onPointerDown={(event) => {
          if (
            disabled ||
            event.button !== 0 ||
            !event.isPrimary ||
            !track.current ||
            !thumb.current
          ) {
            return;
          }
          suppressClick.current = false;
          const style = getComputedStyle(track.current);
          const padL = Number.parseFloat(style.paddingLeft) || 0;
          const padR = Number.parseFloat(style.paddingRight) || 0;
          const rawTravel = track.current.clientWidth - padL - padR - thumb.current.offsetWidth;
          const travel = rawTravel > 0 ? rawTravel : 12;
          gesture.current = {
            id: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            start: checked ? travel : 0,
            travel,
            direction: style.direction === "rtl" ? -1 : 1,
            dragging: false,
            value: checked,
          };
          event.currentTarget.setPointerCapture?.(event.pointerId);
        }}
        onPointerMove={(event) => {
          const current = gesture.current;
          if (!current || current.id !== event.pointerId || disabled) return;
          const dx = (event.clientX - current.x) * current.direction;
          const dy = event.clientY - current.y;
          if (!current.dragging) {
            if (Math.abs(dx) < 3 || Math.abs(dx) <= Math.abs(dy)) return;
            current.dragging = true;
            ref.current?.setAttribute("data-switch-dragging", "");
          }
          const position = Math.max(0, Math.min(current.travel, current.start + dx));
          ref.current?.style.setProperty("--switch-position", `${position * current.direction}px`);
          const midpoint = current.travel / 2;
          const next =
            position > midpoint + 1 ? true : position < midpoint - 1 ? false : current.value;
          if (next !== current.value) {
            current.value = next;
            onCheckedChange(next);
          }
        }}
        onPointerUp={finish}
        onPointerCancel={finish}
        onLostPointerCapture={(event) => {
          if (!(event.buttons & 1)) finish();
        }}
        onClickCapture={(event) => {
          if (suppressClick.current && event.detail > 0) {
            event.preventDefault();
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            suppressClick.current = false;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.click();
          }
        }}
      />
      <span ref={track} className="ui-switch__track" aria-hidden="true">
        <span ref={thumb} className="ui-switch__thumb">
          <GlassHandle controlRef={ref} disabled={disabled} radius={6.5} cornerK={1.15} />
        </span>
      </span>
    </span>
  );
}
