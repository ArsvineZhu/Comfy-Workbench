const EDGE_HIT_PX = 16;
const SCROLLBAR_IDLE_MS = 1500;

function isScrollableElement(el: Element): boolean {
  return el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1;
}

function isNearScrollbarEdge(el: Element, clientX: number, clientY: number): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const nearVertical =
    el.scrollHeight > el.clientHeight + 1 &&
    clientX >= rect.right - EDGE_HIT_PX &&
    clientX <= rect.right &&
    clientY >= rect.top &&
    clientY <= rect.bottom;
  const nearHorizontal =
    el.scrollWidth > el.clientWidth + 1 &&
    clientY >= rect.bottom - EDGE_HIT_PX &&
    clientY <= rect.bottom &&
    clientX >= rect.left &&
    clientX <= rect.right;
  return nearVertical || nearHorizontal;
}

export function initializeScrollbars(): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }

  const root = document.documentElement;
  root.classList.add("auto-hide-scrollbars");

  const timers = new Map<Element, number>();
  let draggingTarget: Element | null = null;

  const scheduleHide = (el: Element) => {
    const prev = timers.get(el);
    if (prev !== undefined) window.clearTimeout(prev);
    if (el === draggingTarget) {
      timers.delete(el);
      return;
    }
    const id = window.setTimeout(() => {
      el.removeAttribute("data-scrollbar-active");
      timers.delete(el);
    }, SCROLLBAR_IDLE_MS);
    timers.set(el, id);
  };

  const activate = (el: Element) => {
    el.setAttribute("data-scrollbar-active", "true");
    scheduleHide(el);
  };

  const findEdgeTarget = (start: EventTarget | null, x: number, y: number): Element | null => {
    let cur = start instanceof Element ? start : null;
    while (cur && cur !== root) {
      if (isScrollableElement(cur) && isNearScrollbarEdge(cur, x, y)) {
        return cur;
      }
      cur = cur.parentElement;
    }
    if (isScrollableElement(root) && isNearScrollbarEdge(root, x, y)) {
      return root;
    }
    return null;
  };

  const onScroll = (event: Event) => {
    const target =
      event.target === document ? root : event.target instanceof Element ? event.target : null;
    if (target && isScrollableElement(target)) {
      activate(target);
    }
  };

  let pendingMove: { target: EventTarget | null; x: number; y: number } | null = null;
  let moveRafId = 0;

  const flushPointerMove = () => {
    moveRafId = 0;
    const snap = pendingMove;
    pendingMove = null;
    if (!snap) return;
    const target = findEdgeTarget(snap.target, snap.x, snap.y);
    if (target) activate(target);
  };

  const onPointerMove = (event: PointerEvent) => {
    pendingMove = { target: event.target, x: event.clientX, y: event.clientY };
    if (moveRafId !== 0) return;
    moveRafId = window.requestAnimationFrame(flushPointerMove);
  };

  const onPointerDown = (event: PointerEvent) => {
    const target = findEdgeTarget(event.target, event.clientX, event.clientY);
    if (target) {
      draggingTarget = target;
      activate(target);
    }
  };

  const onPointerUp = () => {
    if (!draggingTarget) return;
    const finished = draggingTarget;
    draggingTarget = null;
    scheduleHide(finished);
  };

  document.addEventListener("scroll", onScroll, { capture: true, passive: true });
  document.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
  document.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
  window.addEventListener("pointerup", onPointerUp, { passive: true });
  window.addEventListener("pointercancel", onPointerUp, { passive: true });

  return () => {
    if (moveRafId !== 0) {
      window.cancelAnimationFrame(moveRafId);
      moveRafId = 0;
    }
    pendingMove = null;
    document.removeEventListener("scroll", onScroll, { capture: true });
    document.removeEventListener("pointermove", onPointerMove, { capture: true });
    document.removeEventListener("pointerdown", onPointerDown, { capture: true });
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerUp);
    for (const [el, timerId] of timers) {
      window.clearTimeout(timerId);
      el.removeAttribute("data-scrollbar-active");
    }
    timers.clear();
    draggingTarget = null;
    root.classList.remove("auto-hide-scrollbars");
  };
}
