const targets = new Map<Element, Set<HTMLElement>>();
let observer: ResizeObserver | undefined;

function updateBlur(target: HTMLElement, width: number, height: number) {
  if (width <= 0 || height <= 0) return;
  const radius = Math.min(64, Math.max(2, Math.min(width, height) * 0.085));
  target.style.setProperty("--nsfw-blur", `${radius.toFixed(2)}px`);
}

export function observeNsfwBlur(media: Element, filtered: HTMLElement): () => void {
  if (typeof ResizeObserver === "undefined") return () => undefined;
  observer ??= new ResizeObserver((entries) => {
    for (const entry of entries) {
      const recipients = targets.get(entry.target);
      if (!recipients) continue;
      for (const target of recipients) updateBlur(target, entry.contentRect.width, entry.contentRect.height);
    }
  });
  let recipients = targets.get(media);
  if (!recipients) {
    recipients = new Set();
    targets.set(media, recipients);
    observer.observe(media);
  }
  recipients.add(filtered);
  return () => {
    const current = targets.get(media);
    current?.delete(filtered);
    if (current?.size === 0) {
      targets.delete(media);
      observer?.unobserve(media);
    }
    if (targets.size === 0) {
      observer?.disconnect();
      observer = undefined;
    }
  };
}
