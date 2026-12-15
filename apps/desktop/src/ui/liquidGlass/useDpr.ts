import { useSyncExternalStore } from "react";

function subscribe(changed: () => void) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  let media = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
  const update = () => {
    media.removeEventListener("change", update);
    media = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    media.addEventListener("change", update);
    changed();
  };
  media.addEventListener("change", update);
  window.addEventListener("resize", update);
  return () => {
    media.removeEventListener("change", update);
    window.removeEventListener("resize", update);
  };
}

export function useDpr(): number {
  return useSyncExternalStore(
    subscribe,
    () => Math.min(2, (typeof window !== "undefined" ? window.devicePixelRatio : 1) || 1),
    () => 1,
  );
}
