// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { SafeImage, SafeMediaFrame } from "@/components/SafeImage";
import { NsfwGuardProvider } from "@/hooks/useNsfwGuard";
import { I18nProvider } from "@/i18n";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("shows the sensitive-content notice only on featured media and lets it be revealed and hidden again", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <I18nProvider locale="en-US">
        <NsfwGuardProvider enabled={false}>
          <SafeImage src="large.png" alt="large" explicitHint allowReveal presentation="featured" wrapperClassName="featured" />
          <SafeMediaFrame explicitHint presentation="featured" className="frame"><img src="frame.png" alt="frame" /></SafeMediaFrame>
          <SafeImage src="small.png" alt="small" explicitHint allowReveal wrapperClassName="compact" />
        </NsfwGuardProvider>
      </I18nProvider>,
    ));
    const featured = container.querySelector<HTMLElement>(".featured")!;
    const frame = container.querySelector<HTMLElement>(".frame")!;
    const compact = container.querySelector<HTMLElement>(".compact")!;
    expect(featured.querySelector(".safe-media__notice")?.getAttribute("data-visible")).toBe("true");
    expect(frame.textContent).toContain("This image may contain sensitive content");
    expect(compact.querySelector(".safe-media__notice")).toBeNull();
    expect(compact.textContent).toContain("R18");
    const reveal = featured.querySelector<HTMLButtonElement>(".safe-media__notice-button")!;
    reveal.focus();
    await act(async () => reveal.click());
    expect(featured.querySelector(".safe-media__notice")?.getAttribute("data-visible")).toBe("false");
    expect(featured.querySelector(".safe-media__notice")?.hasAttribute("inert")).toBe(true);
    expect(featured.querySelector("img")?.classList.contains("safe-media__content--explicit")).toBe(false);
    const rehide = featured.querySelector<HTMLButtonElement>('button[aria-label="Hide again"]')!;
    expect(document.activeElement).toBe(rehide);
    await act(async () => rehide.click());
    expect(document.activeElement).toBe(reveal);
    expect(featured.querySelector(".safe-media__notice")?.getAttribute("data-visible")).toBe("true");
    expect(featured.querySelector("img")?.classList.contains("safe-media__content--explicit")).toBe(true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("blurs unverified or pending checkable images fail-closed and unblurs once verified safe", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ results: {} }), { status: 200 })));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <I18nProvider locale="en-US">
        <NsfwGuardProvider enabled={false}>
          <SafeImage
            src="unverified.png"
            alt="unverified"
            check={{ id: "asset:unverified", sha256: "unverified" }}
            wrapperClassName="unverified"
          />
          <SafeImage
            src="pending.png"
            alt="pending"
            check={{ id: "asset:pending", sha256: "pending" }}
            knownVerdict={{ isNsfw: false, level: "pending", score: 0, source: "pending", updatedAt: "" }}
            allowReveal
            wrapperClassName="pending"
          />
          <SafeImage
            src="verified.png"
            alt="verified"
            check={{ id: "asset:verified", sha256: "verified" }}
            knownVerdict={{ isNsfw: false, level: "safe", score: 0.05, source: "fast_visual", updatedAt: "" }}
            wrapperClassName="verified"
          />
        </NsfwGuardProvider>
      </I18nProvider>,
    ));
    const unverified = container.querySelector<HTMLElement>(".unverified")!;
    const pending = container.querySelector<HTMLElement>(".pending")!;
    const verified = container.querySelector<HTMLElement>(".verified")!;
    expect(unverified.querySelector("img")?.classList.contains("safe-media__content--checking")).toBe(true);
    expect(pending.querySelector("img")?.classList.contains("safe-media__content--checking")).toBe(true);
    expect(pending.querySelector('button[aria-label="Temporarily reveal"]')).not.toBeNull();
    expect(verified.querySelector("img")?.classList.contains("safe-media__content--checking")).toBe(false);
    expect(verified.querySelector("img")?.classList.contains("safe-media__content--explicit")).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
