// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SafeImage, SafeMediaFrame } from "./SafeImage";

vi.mock("@/hooks/useNsfwGuard", () => ({
  useNsfwGuard: () => ({ blurEnabled: true, store: { seedVerdict: vi.fn(), requestCheck: vi.fn() } }),
  useNsfwVerdict: () => undefined,
}));
vi.mock("@/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

it("scales blur with the displayed media size and stops observing when revealed", async () => {
  const observers: FakeResizeObserver[] = [];
  class FakeResizeObserver {
    targets = new Set<Element>();
    constructor(private callback: ResizeObserverCallback) { observers.push(this); }
    observe(target: Element) { this.targets.add(target); }
    unobserve(target: Element) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
    emit(target: Element, width: number, height: number) {
      if (this.targets.has(target)) this.callback([{ target, contentRect: { width, height } } as ResizeObserverEntry], this);
    }
  }
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<>
      <SafeImage src="small.png" alt="small" explicitHint allowReveal />
      <SafeImage src="large.png" alt="large" explicitHint />
      <SafeMediaFrame explicitHint><img src="frame.png" alt="frame" /></SafeMediaFrame>
    </>));
    const small = container.querySelector<HTMLImageElement>('img[alt="small"]')!;
    const large = container.querySelector<HTMLImageElement>('img[alt="large"]')!;
    const frame = container.querySelector<HTMLImageElement>('img[alt="frame"]')!;
    await act(async () => {
      for (const observer of observers) {
        observer.emit(small, 80, 80);
        observer.emit(large, 800, 1200);
        observer.emit(frame, 500, 700);
      }
    });
    const frameContent = frame.closest<HTMLElement>(".safe-media__content")!;
    expect(Number.parseFloat(small.style.getPropertyValue("--nsfw-blur"))).toBeLessThan(8);
    expect(Number.parseFloat(large.style.getPropertyValue("--nsfw-blur"))).toBeGreaterThan(24);
    expect(Number.parseFloat(frameContent.style.getPropertyValue("--nsfw-blur"))).toBeGreaterThan(18);
    await act(async () => { for (const observer of observers) observer.emit(large, 300, 450); });
    expect(Number.parseFloat(large.style.getPropertyValue("--nsfw-blur"))).toBeGreaterThan(24);
    const reveal = container.querySelector<HTMLButtonElement>('button[aria-label="nsfw.reveal"]')!;
    await act(async () => reveal.click());
    expect(small.classList.contains("safe-media__content--explicit")).toBe(false);
    expect(observers.every((observer) => !observer.targets.has(small))).toBe(true);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("shows the sensitive-content notice only on featured media and lets it be revealed and hidden again", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<>
      <SafeImage src="large.png" alt="large" explicitHint allowReveal presentation="featured" wrapperClassName="featured" />
      <SafeMediaFrame explicitHint presentation="featured" className="frame"><img src="frame.png" alt="frame" /></SafeMediaFrame>
      <SafeImage src="small.png" alt="small" explicitHint allowReveal wrapperClassName="compact" />
    </>));
    const featured = container.querySelector<HTMLElement>(".featured")!;
    const frame = container.querySelector<HTMLElement>(".frame")!;
    const compact = container.querySelector<HTMLElement>(".compact")!;
    expect(featured.querySelector(".safe-media__notice")?.getAttribute("data-visible")).toBe("true");
    expect(frame.textContent).toContain("nsfw.imageWarning");
    expect(compact.querySelector(".safe-media__notice")).toBeNull();
    expect(compact.textContent).toContain("nsfw.badge");
    const reveal = featured.querySelector<HTMLButtonElement>(".safe-media__notice-button")!;
    reveal.focus();
    await act(async () => reveal.click());
    expect(featured.querySelector(".safe-media__notice")?.getAttribute("data-visible")).toBe("false");
    expect(featured.querySelector(".safe-media__notice")?.hasAttribute("inert")).toBe(true);
    expect(featured.querySelector("img")?.classList.contains("safe-media__content--explicit")).toBe(false);
    const rehide = featured.querySelector<HTMLButtonElement>('button[aria-label="nsfw.rehide"]')!;
    expect(document.activeElement).toBe(rehide);
    await act(async () => rehide.click());
    expect(document.activeElement).toBe(reveal);
    expect(featured.querySelector(".safe-media__notice")?.getAttribute("data-visible")).toBe("true");
    expect(featured.querySelector("img")?.classList.contains("safe-media__content--explicit")).toBe(true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
