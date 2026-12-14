import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/infra/i18n";
import { callOp, configureTestTransport, emitTestEvent, getBootStatus, isWorkbenchError, mediaUrl } from "@/infra/ipc";
import { createWorkbenchQueryClient, liveJobStreamStore, useLiveJobOutputs, useOpQuery, WorkbenchEventSync } from "@/infra/query";
import { computeHalftoneUniforms, HalftoneSurface, OpticalRevealCanvas, SafeImage, SafetyShieldProvider } from "@/ui";

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  configureTestTransport(undefined);
  liveJobStreamStore.reset();
  vi.restoreAllMocks();
});

describe("infra IPC, event-driven query cache, fail-closed safety, and reduced-motion surfaces", () => {
  it("normalizes mediaUrl variants and unwraps structured WorkbenchError payloads", async () => {
    expect(mediaUrl("original", "sha/123")).toBe("/_wb/media/blob/sha%2F123");
    expect(mediaUrl("thumb", "abc", 7)).toBe("/_wb/media/thumb/abc?v=7");
    expect(mediaUrl("mask", "abc")).toBe("/_wb/media/mask/abc");

    configureTestTransport({
      bootStatus: async () => ({
        status: { kind: "ready", build: "test-build", runningJobs: 0, openProposals: 1, pendingApprovals: 0, pendingLogins: 0 },
      }),
      callOp: async (name) => {
        if (name === "status") {
          throw { cause: JSON.stringify({ code: "CONFLICT", message: "revision mismatch", retryable: true, traceId: "tr-99" }) };
        }
        return { fonts: ["Inter"] };
      },
    });

    expect((await getBootStatus()).status.kind).toBe("ready");
    expect((await callOp("system.fonts", {})).fonts).toEqual(["Inter"]);
    await expect(callOp("status", {})).rejects.toSatisfy(
      (err: unknown) => isWorkbenchError(err) && err.api.code === "CONFLICT" && err.api.traceId === "tr-99",
    );
  });

  it("invalidates domain queries and streams jobOutput via WorkbenchEventSync without polling", async () => {
    let statusCalls = 0;
    configureTestTransport({
      callOp: async (name) => (name === "compute.status" ? { activeId: `inst-${++statusCalls}`, instances: [] } : {}),
    });

    const qc = createWorkbenchQueryClient();
    const host = document.createElement("div");
    const root = createRoot(host);

    function Probe() {
      const q = useOpQuery("compute.status");
      const lines = useLiveJobOutputs("job-1");
      return (
        <div>
          <span data-testid="active-id">{q.data?.activeId ?? "loading"}</span>
          <span data-testid="line-count">{lines.length}</span>
        </div>
      );
    }

    await act(async () => {
      root.render(<QueryClientProvider client={qc}><WorkbenchEventSync /><Probe /></QueryClientProvider>);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(host.querySelector("[data-testid='active-id']")?.textContent).toBe("inst-1");

    await act(async () => {
      emitTestEvent({
        seq: 1, at: "2026-12-14T00:00:00Z", traceId: "t1", domains: ["compute"], sensitivity: "metadata",
        event: { kind: "computeUpdated", activeTarget: "inst-2", state: "online" },
      });
      emitTestEvent({
        seq: 2, at: "2026-12-14T00:00:01Z", traceId: "t2", domains: ["jobs"], sensitivity: "metadata",
        event: { kind: "jobOutput", output: { jobId: "job-1", seq: 1, at: "2026-12-14T00:00:01Z", stream: "stdout", line: "epoch 1/10" } },
      });
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    expect(host.querySelector("[data-testid='active-id']")?.textContent).toBe("inst-2");
    expect(host.querySelector("[data-testid='line-count']")?.textContent).toBe("1");
    await act(async () => root.unmount());
  });

  it("enforces Fail-Closed SafeImage shielding on unknown safety and static single-frame reduced motion", async () => {
    const rafSpy = vi.spyOn(window, "requestAnimationFrame");
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("prefers-reduced-motion"), media: query, onchange: null,
        addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
      })),
    });

    try {
      expect(computeHalftoneUniforms("progress", 0.5, true, 10).time).toBe(computeHalftoneUniforms("progress", 0.5, true, 999).time);
      const host = document.createElement("div");
      const root = createRoot(host);
      await act(async () => {
        root.render(
          <QueryClientProvider client={createWorkbenchQueryClient()}>
            <I18nProvider locale="en-US">
              <SafetyShieldProvider initialPolicy="blur">
                <SafeImage sha256="deadbeef" safety={{ level: "unknown", blurred: false, score: 0, source: "none" }} />
                <SafeImage sha256="cafebabe" safety={{ level: "safe", blurred: false, score: 0.01, source: "fast" }} />
                <HalftoneSurface state="progress" progress={0.4} />
                <OpticalRevealCanvas mode="reveal" progress={0.6} />
              </SafetyShieldProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      const cards = host.querySelectorAll("[data-testid='safe-image']");
      expect(cards[0]?.getAttribute("data-safety-shielded")).toBe("true");
      expect(cards[1]?.getAttribute("data-safety-shielded")).toBe("false");
      expect(host.querySelector(".halftone-canvas")?.getAttribute("data-reduced-motion")).toBe("true");
      expect(host.querySelector(".optical-canvas")?.getAttribute("data-static-frame")).toBe("true");
      expect(rafSpy).not.toHaveBeenCalled();
      await act(async () => root.unmount());
    } finally {
      Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: originalMatchMedia });
    }
  });
});
