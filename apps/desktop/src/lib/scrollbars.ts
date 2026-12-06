import { isTauriRuntime } from "@/lib/platform";

const IDLE_DELAY_MS = 1_500;
const EDGE_SIZE_PX = 16;

function usesNativeOverlay(): boolean {
  if (!isTauriRuntime() || !navigator.userAgent.includes("Windows")) return false;
  const version = Number(/\bEdg\/(\d+)/.exec(navigator.userAgent)?.[1] ?? 0);
  return version >= 125;
}

export function initializeScrollbars(): () => void {
  if (usesNativeOverlay()) return () => undefined;

  const root = document.documentElement;
  const timers = new Map<Element, number>();
  let lastPointerCheck = -Infinity;
  root.classList.add("auto-hide-scrollbars");

  const reveal = (element: Element) => {
    element.setAttribute("data-scrollbar-active", "");
    const previous = timers.get(element);
    if (previous !== undefined) window.clearTimeout(previous);
    timers.set(element, window.setTimeout(() => {
      element.removeAttribute("data-scrollbar-active");
      timers.delete(element);
    }, IDLE_DELAY_MS));
  };

  const onScroll = (event: Event) => {
    const target = event.target === document ? document.scrollingElement : event.target;
    if (target instanceof Element) reveal(target);
  };

  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType !== "mouse" || event.timeStamp - lastPointerCheck < 80) return;
    lastPointerCheck = event.timeStamp;
    let element = event.target instanceof Element ? event.target : null;
    while (element) {
      const vertical = element.scrollHeight > element.clientHeight;
      const horizontal = element.scrollWidth > element.clientWidth;
      if (vertical || horizontal) {
        const rect = element.getBoundingClientRect();
        const inside = event.clientX >= rect.left && event.clientX <= rect.right
          && event.clientY >= rect.top && event.clientY <= rect.bottom;
        if (inside && ((vertical && event.clientX >= rect.right - EDGE_SIZE_PX)
          || (horizontal && event.clientY >= rect.bottom - EDGE_SIZE_PX))) {
          reveal(element);
        }
      }
      element = element.parentElement;
    }
  };

  document.addEventListener("scroll", onScroll, { capture: true, passive: true });
  document.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
  return () => {
    document.removeEventListener("scroll", onScroll, true);
    document.removeEventListener("pointermove", onPointerMove, true);
    for (const [element, timer] of timers) {
      window.clearTimeout(timer);
      element.removeAttribute("data-scrollbar-active");
    }
    root.classList.remove("auto-hide-scrollbars");
  };
}
