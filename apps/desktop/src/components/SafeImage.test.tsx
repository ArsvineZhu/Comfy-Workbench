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
