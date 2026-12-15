import { useEffect, useRef, type PointerEvent } from "react";

interface Drag {
  host: HTMLDivElement;
  handle: HTMLButtonElement;
  pointerId: number;
  x: number;
  y: number;
  origin: number;
  step: number;
  position: number;
  dragging: boolean;
}

function clearDrag({ host }: Drag): void {
  host.removeAttribute("data-segment-held");
  host.removeAttribute("data-segment-dragging");
  host.style.removeProperty("--segment-drag-x");
}

export function useSegmentedDrag(
  selectedIndex: number,
  enabled: boolean,
  enabledIndices: readonly number[],
  select: (index: number) => void,
) {
  const drag = useRef<Drag | null>(null);
  const suppressClick = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    function cancel() {
      const current = drag.current;
      if (!current) return;
      drag.current = null;
      clearDrag(current);
      if (current.handle.hasPointerCapture?.(current.pointerId)) {
        current.handle.releasePointerCapture?.(current.pointerId);
      }
    }
    window.addEventListener("blur", cancel);
    return () => window.removeEventListener("blur", cancel);
  }, [enabled]);

  function start(event: PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0 || !event.isPrimary) return;
    suppressClick.current = false;
    if (!enabled || enabledIndices.length < 2) return;
    const host = event.currentTarget;
    const handle = (event.target as Element).closest<HTMLButtonElement>(".segmented-control__tab");
    if (!handle || handle !== host.children[selectedIndex] || handle.disabled) return;
    const direction = getComputedStyle(host).direction === "rtl" ? -1 : 1;
    const step = (handle.getBoundingClientRect().width || handle.offsetWidth || 64) * direction;
    drag.current = {
      host,
      handle,
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      origin: selectedIndex * step,
      step,
      position: selectedIndex,
      dragging: false,
    };
    host.setAttribute("data-segment-held", "");
    handle.setPointerCapture?.(event.pointerId);
  }

  function move(event: PointerEvent<HTMLDivElement>): void {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const dx = event.clientX - current.x;
    if (!current.dragging) {
      const dy = event.clientY - current.y;
      if (Math.abs(dx) < 3 || Math.abs(dx) <= Math.abs(dy)) return;
      current.dragging = true;
      current.host.setAttribute("data-segment-dragging", "");
    }
    const first = enabledIndices[0] ?? selectedIndex;
    const last = enabledIndices.at(-1) ?? selectedIndex;
    current.position = Math.max(first, Math.min(last, (current.origin + dx) / current.step));
    current.host.style.setProperty("--segment-drag-x", `${current.position * current.step}px`);
  }

  function finish(event: PointerEvent<HTMLDivElement>, commit: boolean): void {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    if (commit) move(event);
    drag.current = null;
    suppressClick.current = current.dragging;
    clearDrag(current);
    if (current.handle.hasPointerCapture?.(current.pointerId)) {
      current.handle.releasePointerCapture?.(current.pointerId);
    }
    if (commit && current.dragging) {
      const nearest = enabledIndices.reduce(
        (best, index) =>
          Math.abs(index - current.position) < Math.abs(best - current.position) ? index : best,
        selectedIndex,
      );
      if (nearest !== selectedIndex) {
        select(nearest);
        if (document.activeElement === current.handle) {
          (current.host.children[nearest] as HTMLButtonElement | undefined)?.focus();
        }
      }
    }
  }

  return { start, move, finish, suppressClick };
}
