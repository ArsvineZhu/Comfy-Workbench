import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppearanceProvider, DEFAULT_APPEARANCE } from "@/infra/appearance";
import { I18nProvider } from "@/infra/i18n";
import {
  callOp,
  configureTestTransport,
  emitTestEvent,
  getBootStatus,
  isWorkbenchError,
  mediaUrl,
} from "@/infra/ipc";
import {
  createWorkbenchQueryClient,
  liveJobStreamStore,
  setJobLogMaxLines,
  useLiveJobOutputs,
  useOpQuery,
  WorkbenchEventSync,
} from "@/infra/query";
import { initializeScrollbars } from "@/infra/scrollbars";
import {
  canonicalTagName,
  diffPromptTags,
  formatWeightedTag,
  parseTagWeight,
  splitCommaTags,
} from "@/infra/tagSyntax";
import {
  buildDisplacementMap,
  cachedCornerField,
  computeHalftoneUniforms,
  GlassSurface,
  HalftoneSurface,
  handleLensMap,
  InteractivePromptBanner,
  OpticalRevealCanvas,
  rdevResponse,
  refractionProfile,
  resolveSafeMediaSrc,
  SafeImage,
  SafetyShieldProvider,
  SegmentedControl,
  Slider,
  Switch,
  TagChip,
} from "@/ui";

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  configureTestTransport(undefined);
  liveJobStreamStore.reset();
  vi.restoreAllMocks();
});

describe("infra IPC, tagSyntax, WorkbenchEventSync, Liquid Glass physics, and UI primitives", () => {
  it("parses tag weights, canonical names, comma-delimited tags with nested parens, and prompt diffs", () => {
    expect(parseTagWeight("(blue eyes:1.25)")).toEqual({ text: "blue eyes", weight: 1.25 });
    expect(parseTagWeight("(rating:safe)")).toEqual({ text: "(rating:safe)", weight: null });
    expect(canonicalTagName(" (Pleated Skirt:1.2) ")).toBe("pleated_skirt");
    expect(formatWeightedTag("blue eyes", 1.2)).toBe("(blue eyes:1.20)");
    expect(formatWeightedTag("(blue eyes:1.2)", 1.0)).toBe("blue eyes");
    expect(splitCommaTags("1girl, (sunset, rooftop:1.15)，solo\nblue_sky")).toEqual([
      "1girl",
      "(sunset, rooftop:1.15)",
      "solo",
      "blue_sky",
    ]);
    const diff = diffPromptTags("1girl, rooftop", "1girl, sunset");
    expect(diff).toEqual({
      added: ["sunset"],
      removed: ["rooftop"],
    });
  });

  it("normalizes mediaUrl variants including preview: tokens and unwraps structured WorkbenchError payloads", async () => {
    expect(mediaUrl("original", "sha/123")).toBe("/_wb/media/blob/sha%2F123");
    expect(mediaUrl("thumb", "abc", 7)).toBe("/_wb/media/thumb/abc?v=7");
    expect(mediaUrl("mask", "abc")).toBe("/_wb/media/mask/abc");
    expect(mediaUrl("blob", "preview:step-12")).toBe("/_wb/media/preview/step-12");
    expect(mediaUrl("thumb", "preview:run/frame 3", 9)).toBe(
      "/_wb/media/preview/run%2Fframe%203?v=9",
    );
    expect(mediaUrl("blob", "/_wb/media/preview/tok_42")).toBe("/_wb/media/preview/tok_42");
    expect(resolveSafeMediaSrc(undefined, "preview:live_1")).toBe("/_wb/media/preview/live_1");
    expect(resolveSafeMediaSrc("preview:live_2", undefined)).toBe("/_wb/media/preview/live_2");
    expect(resolveSafeMediaSrc("/_wb/media/preview/live_3", undefined)).toBe(
      "/_wb/media/preview/live_3",
    );

    configureTestTransport({
      bootStatus: async () => ({
        status: {
          kind: "ready",
          build: "test-build",
          runningJobs: 0,
          openProposals: 1,
          pendingApprovals: 0,
          pendingLogins: 0,
        },
      }),
      callOp: async (name) => {
        if (name === "status") {
          throw {
            cause: JSON.stringify({
              code: "CONFLICT",
              message: "revision mismatch",
              retryable: true,
              traceId: "tr-99",
            }),
          };
        }
        return { fonts: ["Inter"] };
      },
    });

    expect((await getBootStatus()).status.kind).toBe("ready");
    expect((await callOp("system.fonts", {})).fonts).toEqual(["Inter"]);
    await expect(callOp("status", {})).rejects.toSatisfy(
      (err: unknown) =>
        isWorkbenchError(err) && err.api.code === "CONFLICT" && err.api.traceId === "tr-99",
    );
  });

  it("invalidates compute, dictionary, model, and configChanged domain queries and caps jobOutput via setJobLogMaxLines", async () => {
    let statusCalls = 0;
    let dictCalls = 0;
    let modelCalls = 0;
    configureTestTransport({
      callOp: async (name) => {
        if (name === "compute.status") return { activeId: `inst-${++statusCalls}`, instances: [] };
        if (name === "dictionary.lintRules.get") {
          return { exemptPatterns: [`p-${++dictCalls}`], rules: [] };
        }
        if (name === "models.list") {
          ++modelCalls;
          return { items: [] };
        }
        return {};
      },
    });

    setJobLogMaxLines(120);
    const qc = createWorkbenchQueryClient();
    const host = document.createElement("div");
    const root = createRoot(host);

    function Probe() {
      const q = useOpQuery("compute.status");
      const dq = useOpQuery("dictionary.lintRules.get");
      const mq = useOpQuery("models.list");
      const lines = useLiveJobOutputs("job-1");
      return (
        <div>
          <span data-testid="active-id">{q.data?.activeId ?? "loading"}</span>
          <span data-testid="dict-ver">{dq.data?.exemptPatterns[0] ?? "loading"}</span>
          <span data-testid="model-count">{mq.data ? modelCalls : 0}</span>
          <span data-testid="line-count">{lines.length}</span>
        </div>
      );
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <WorkbenchEventSync />
          <Probe />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(host.querySelector("[data-testid='active-id']")?.textContent).toBe("inst-1");
    expect(host.querySelector("[data-testid='dict-ver']")?.textContent).toBe("p-1");
    expect(modelCalls).toBe(1);

    await act(async () => {
      emitTestEvent({
        seq: 1,
        at: "2026-12-14T00:00:00Z",
        traceId: "t1",
        domains: ["compute"],
        sensitivity: "metadata",
        event: { kind: "computeUpdated", activeTarget: "inst-2", state: "online" },
      });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(host.querySelector("[data-testid='active-id']")?.textContent).toBe("inst-2");
    expect(modelCalls).toBe(2);

    await act(async () => {
      emitTestEvent({
        seq: 2,
        at: "2026-12-14T00:00:01Z",
        traceId: "t2",
        domains: [],
        sensitivity: "public",
        event: {
          kind: "resourceChanged",
          action: "updated",
          resource: { kind: "dictionary", id: "custom" },
        },
      });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(host.querySelector("[data-testid='dict-ver']")?.textContent).toBe("p-2");

    await act(async () => {
      emitTestEvent({
        seq: 3,
        at: "2026-12-14T00:00:02Z",
        traceId: "t3",
        domains: [],
        sensitivity: "public",
        event: {
          kind: "resourceChanged",
          action: "updated",
          resource: { kind: "model", id: "lora_1" },
        },
      });
      for (let i = 1; i <= 135; i += 1) {
        emitTestEvent({
          seq: 10 + i,
          at: "2026-12-14T00:00:03Z",
          traceId: "t4",
          domains: ["jobs"],
          sensitivity: "metadata",
          event: {
            kind: "jobOutput",
            output: {
              jobId: "job-1",
              seq: i,
              at: "2026-12-14T00:00:03Z",
              stream: "stdout",
              line: `line ${i}`,
            },
          },
        });
      }
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(host.querySelector("[data-testid='active-id']")?.textContent).toBe("inst-3");
    expect(host.querySelector("[data-testid='dict-ver']")?.textContent).toBe("p-3");
    expect(modelCalls).toBe(3);
    expect(host.querySelector("[data-testid='line-count']")?.textContent).toBe("120");
    await act(async () => root.unmount());
  });

  it("computes Snell optics, superellipse contours, rdevResponse pointer physics, and interactive glass controls", async () => {
    const profile = refractionProfile({
      bezel: 12,
      thickness: 18,
      ior: 2,
      profile: "squircle",
    });
    expect(profile.length).toBe(256);
    expect(profile.some((v) => v > 0)).toBe(true);

    const disp = buildDisplacementMap(
      { width: 48, height: 24, radius: 10, cornerK: 1.15, cached: true },
      { bezel: 8, thickness: 12, ior: 2, profile: "squircle" },
    );
    expect(disp.width).toBe(48);
    expect(disp.height).toBe(24);
    expect(disp.scale).toBeGreaterThan(0);

    const lens = handleLensMap(disp, { width: 48, height: 24, radius: 10, cornerK: 1.15 });
    expect(lens.data.length).toBe(48 * 24 * 4);
    expect(lens.scale).toBeGreaterThan(0);

    const field = cachedCornerField(48, 24, 10, 1.15, 1);
    const sample = { dist: 0, nx: 0, ny: 0 };
    field(24, 12, 48, 24, 10, sample);
    expect(sample.dist).toBeGreaterThan(0);

    const rest = rdevResponse(null, { left: 0, top: 0, width: 100, height: 40 }, 0.5, 200, false);
    expect(rest).toEqual({ x: 0, y: 0, scaleX: 1, scaleY: 1, fade: 0 });
    const pressed = rdevResponse(null, { left: 0, top: 0, width: 100, height: 40 }, 0.5, 200, true);
    expect(pressed.scaleX).toBe(0.96);
    const active = rdevResponse(
      { x: 90, y: 20 },
      { left: 0, top: 0, width: 100, height: 40 },
      0.5,
      200,
      false,
    );
    expect(active.x).toBeGreaterThan(0);
    expect(active.scaleX).toBeGreaterThan(1);

    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("any-pointer: fine"),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    try {
      const host = document.createElement("div");
      document.body.appendChild(host);
      const root = createRoot(host);

      function GlassHarness() {
        const [tab, setTab] = useState<"studio" | "hub">("studio");
        const [sliderVal, setSliderVal] = useState(40);
        const [checked, setChecked] = useState(false);
        return (
          <div>
            <SegmentedControl
              variant="glass"
              aria-label="Space switcher"
              value={tab}
              onValueChange={setTab}
              options={[
                { value: "studio", label: "Studio" },
                { value: "hub", label: "Hub" },
              ]}
            />
            <Slider
              aria-label="Strength"
              min={0}
              max={100}
              step={20}
              value={sliderVal}
              onValueChange={setSliderVal}
            />
            <Switch aria-label="Enable" checked={checked} onCheckedChange={setChecked} />
            <GlassSurface data-testid="standalone-glass" radius={16}>
              <span>Glass Content</span>
            </GlassSurface>
          </div>
        );
      }

      await act(async () => {
        root.render(<GlassHarness />);
      });

      expect(host.querySelector("[data-glass-selection]")).not.toBeNull();
      expect(host.querySelectorAll("[data-glass-handle]").length).toBe(2);
      expect(host.querySelectorAll(".ui-slider__stops > span").length).toBe(6);
      expect(
        host.querySelector("[data-testid='standalone-glass']")?.getAttribute("data-reduced-motion"),
      ).toBe("false");

      await act(async () => root.unmount());
      host.remove();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("enforces Fail-Closed SafeImage shielding, preview: URL resolution, and static reduced-motion with zero rAF", async () => {
    const rafSpy = vi.spyOn(window, "requestAnimationFrame");
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("prefers-reduced-motion"),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    try {
      expect(computeHalftoneUniforms("progress", 0.5, true, 10).time).toBe(
        computeHalftoneUniforms("progress", 0.5, true, 999).time,
      );
      const host = document.createElement("div");
      const root = createRoot(host);
      await act(async () => {
        root.render(
          <QueryClientProvider client={createWorkbenchQueryClient()}>
            <I18nProvider locale="en-US">
              <SafetyShieldProvider initialPolicy="blur">
                <SafeImage
                  sha256="deadbeef"
                  safety={{ level: "unknown", blurred: false, score: 0, source: "none" }}
                />
                <SafeImage
                  sha256="preview:ephemeral-step-4"
                  safety={{ level: "safe", blurred: false, score: 0.01, source: "fast" }}
                />
                <SafeImage
                  sha256="cafebabe"
                  safety={{ level: "explicit", blurred: true, score: 0.99, source: "pixai" }}
                />
                <GlassSurface data-testid="reduced-glass" radius={14} />
                <Slider aria-label="Reduced slider" value={50} onValueChange={() => {}} />
                <Switch aria-label="Reduced switch" checked={true} onCheckedChange={() => {}} />
                <HalftoneSurface state="progress" progress={0.4} />
                <OpticalRevealCanvas mode="reveal" progress={0.6} />
              </SafetyShieldProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      const cards = host.querySelectorAll("[data-testid='safe-image']");
      expect(cards[0]?.getAttribute("data-safety-shielded")).toBe("true");
      expect(cards[0]?.getAttribute("data-safety-mode")).toBe("blur");
      expect(cards[0]?.getAttribute("data-safety-presentation")).toBe("compact");
      expect(cards[1]?.getAttribute("data-safety-shielded")).toBe("false");
      expect(cards[1]?.getAttribute("data-safety-mode")).toBe("none");
      expect(cards[2]?.getAttribute("data-safety-shielded")).toBe("true");
      expect(cards[2]?.getAttribute("data-safety-mode")).toBe("blackout");
      expect(
        cards[2]?.querySelector('[data-testid="safe-image-hidden-placeholder"]'),
      ).not.toBeNull();
      expect(cards[1]?.querySelector("img")?.getAttribute("src")).toBe(
        "/_wb/media/preview/ephemeral-step-4",
      );
      expect(
        host.querySelector("[data-testid='reduced-glass']")?.getAttribute("data-reduced-motion"),
      ).toBe("true");
      expect(host.querySelector(".halftone-canvas")?.getAttribute("data-reduced-motion")).toBe(
        "true",
      );
      expect(host.querySelector(".halftone-canvas")?.getAttribute("data-frame-count")).toBe("1");
      expect(host.querySelector(".optical-canvas")?.getAttribute("data-static-frame")).toBe("true");
      expect(host.querySelector(".optical-canvas")?.getAttribute("data-static-draws")).toBe("1");
      expect(rafSpy).not.toHaveBeenCalled();
      await act(async () => root.unmount());
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("initializes auto-hiding scrollbars and clears active attribute after 1500ms idle", () => {
    vi.useFakeTimers();
    const scroller = document.createElement("div");
    Object.defineProperty(scroller, "scrollHeight", { value: 600, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { value: 200, configurable: true });
    Object.defineProperty(scroller, "scrollWidth", { value: 200, configurable: true });
    Object.defineProperty(scroller, "clientWidth", { value: 200, configurable: true });
    document.body.appendChild(scroller);

    const cleanup = initializeScrollbars();
    try {
      expect(document.documentElement.classList.contains("auto-hide-scrollbars")).toBe(true);
      scroller.dispatchEvent(new Event("scroll", { bubbles: false }));
      expect(scroller.getAttribute("data-scrollbar-active")).toBe("true");

      vi.advanceTimersByTime(1400);
      expect(scroller.getAttribute("data-scrollbar-active")).toBe("true");

      vi.advanceTimersByTime(150);
      expect(scroller.getAttribute("data-scrollbar-active")).toBeNull();
    } finally {
      cleanup();
      scroller.remove();
      vi.useRealTimers();
    }
    expect(document.documentElement.classList.contains("auto-hide-scrollbars")).toBe(false);
  });

  it("renders unified TagChip respecting AppearanceProvider showTagTranslations and confirmOnly InteractivePromptBanner", async () => {
    const calls: Array<{ name: string; input: unknown }> = [];
    configureTestTransport({
      callOp: async (name, input) => {
        calls.push({ name, input });
        return { ok: true };
      },
    });
    const qc = createWorkbenchQueryClient();
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <I18nProvider locale="en-US">
            <AppearanceProvider value={{ ...DEFAULT_APPEARANCE, showTagTranslations: false }}>
              <TagChip label="breasts" zh="乳房" nsfw redacted={false} diagnostic="error" />
            </AppearanceProvider>
            <TagChip label="secret_tag" nsfw redacted diagnostic="warning" tone="negative" />
            <InteractivePromptBanner
              job={{
                id: "job_drive_1" as never,
                domain: "remoteSession",
                kind: "compute.colab.up",
                label: "Connect Colab",
                status: "waitingInput",
                callerId: "owner",
                createdAt: "2026-12-15T00:00:00.000Z",
                updatedAt: "2026-12-15T00:00:00.000Z",
                traceId: "tr-drive",
                pendingPrompt: {
                  promptId: "prm_drive_1",
                  title: "Google Drive Authorization",
                  message: "Google Drive access confirmation needed.",
                  secret: false,
                  confirmOnly: true,
                  url: "https://accounts.google.com/o/oauth2/auth?x=1",
                },
              }}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    const chips = host.querySelectorAll(".ui-tag-chip");
    expect(chips.length).toBe(2);
    expect(chips[0]?.textContent).toContain("breasts");
    expect(chips[0]?.textContent).not.toContain("乳房");
    expect(chips[1]?.getAttribute("data-redacted")).toBe("true");
    expect(chips[1]?.textContent).toContain("•••");

    const link = host.querySelector<HTMLAnchorElement>("a[href^='https://accounts.google.com']");
    expect(link?.getAttribute("target")).toBe("_blank");
    const btn = host.querySelector<HTMLButtonElement>(
      "[data-testid='interactive-prompt-banner'] button",
    );
    expect(btn).not.toBeNull();
    await act(async () => {
      btn?.click();
    });
    expect(calls).toEqual([
      {
        name: "job.input",
        input: { id: "job_drive_1", promptId: "prm_drive_1", value: "" },
      },
    ]);
    await act(async () => root.unmount());
  });
});
