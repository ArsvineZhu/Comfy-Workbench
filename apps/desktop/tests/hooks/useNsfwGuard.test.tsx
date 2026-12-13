// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { AssetNsfwVerdict } from "@comfy-workbench/protocol";
import { describe, expect, it, vi } from "vitest";
import type { NsfwCheckItem } from "@/lib/nsfw";
import { NsfwGuardProvider, NsfwVerdictStore, useNsfwGuard } from "@/hooks/useNsfwGuard";

vi.mock("@/api/studioEvents", () => ({ subscribeStudioEvents: () => () => undefined }));

function verdict(
  fields: Omit<AssetNsfwVerdict, "updatedAt"> & { updatedAt?: string },
): AssetNsfwVerdict {
  return { updatedAt: "", ...fields };
}

describe("NsfwVerdictStore", () => {
  it("does not permanently stall after StrictMode pause -> activate cycle", async () => {
    vi.useFakeTimers();
    try {
      const checkBatch = vi.fn(async (items: NsfwCheckItem[]) => {
        const results: Record<string, AssetNsfwVerdict> = {};
        for (const item of items) {
          results[item.id] = verdict({ isNsfw: false, level: "safe", score: 0.05, source: "fast_visual" });
        }
        return { results };
      });
      const store = new NsfwVerdictStore(checkBatch);

      store.requestCheck({ id: "asset:1", sha256: "1" });
      store.pause();
      store.activate();

      await vi.advanceTimersByTimeAsync(25);
      expect(checkBatch).toHaveBeenCalledTimes(1);
      expect(store.getVerdict("asset:1")?.source).toBe("fast_visual");
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes items queued while another batch is already in flight", async () => {
    vi.useFakeTimers();
    try {
      let releaseFirst!: () => void;
      const firstPromise = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const calls: string[][] = [];
      const checkBatch = vi.fn(async (items: NsfwCheckItem[]) => {
        calls.push(items.map((i) => i.id));
        if (calls.length === 1) {
          await firstPromise;
        }
        const results: Record<string, AssetNsfwVerdict> = {};
        for (const item of items) {
          results[item.id] = verdict({ isNsfw: false, level: "safe", score: 0.02, source: "fast_visual" });
        }
        return { results };
      });

      const store = new NsfwVerdictStore(checkBatch);
      store.requestCheck({ id: "asset:first", sha256: "first" });
      await vi.advanceTimersByTimeAsync(20);
      expect(calls).toEqual([["asset:first"]]);

      store.requestCheck({ id: "asset:second", sha256: "second" });
      releaseFirst();
      await vi.advanceTimersByTimeAsync(30);

      expect(calls).toEqual([["asset:first"], ["asset:second"]]);
      expect(store.getVerdict("asset:second")?.level).toBe("safe");
    } finally {
      vi.useRealTimers();
    }
  });

  it("never caches error verdicts so items can retry cleanly", async () => {
    vi.useFakeTimers();
    try {
      let attempt = 0;
      const checkBatch = vi.fn(async (items: NsfwCheckItem[]) => {
        attempt += 1;
        const results: Record<string, AssetNsfwVerdict> = {};
        for (const item of items) {
          results[item.id] =
            attempt === 1
              ? verdict({ isNsfw: false, level: "safe", score: 0, source: "error" })
              : verdict({ isNsfw: true, level: "explicit", score: 0.9, source: "pixai" });
        }
        return { results };
      });

      const store = new NsfwVerdictStore(checkBatch);
      store.requestCheck({ id: "asset:retry", sha256: "retry" });
      await vi.advanceTimersByTimeAsync(25);
      expect(store.getVerdict("asset:retry")).toBeUndefined();

      store.requestCheck({ id: "asset:retry", sha256: "retry" });
      await vi.advanceTimersByTimeAsync(25);
      expect(store.getVerdict("asset:retry")?.isNsfw).toBe(true);
      expect(checkBatch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caches pending verdict with source and level pending when backend returns no verdict", async () => {
    vi.useFakeTimers();
    try {
      const checkBatch = vi.fn(async () => ({ results: {} }));
      const store = new NsfwVerdictStore(checkBatch);

      store.requestCheck({ id: "asset:unscanned", sha256: "unscanned" });
      await vi.advanceTimersByTimeAsync(25);
      expect(checkBatch).toHaveBeenCalledTimes(1);
      expect(store.getVerdict("asset:unscanned")).toEqual(verdict({
        isNsfw: false,
        level: "pending",
        score: 0,
        source: "pending",
      }));

      // fast_visual and pixai supersede pending smoothly
      store.seedVerdict("asset:unscanned", verdict({
        isNsfw: false,
        level: "safe",
        score: 0.05,
        source: "fast_visual",
      }));
      expect(store.getVerdict("asset:unscanned")?.source).toBe("fast_visual");
    } finally {
      vi.useRealTimers();
    }
  });

  it("upgrades pending -> fast_visual -> pixai -> manual and preserves manual overrides", () => {
    const store = new NsfwVerdictStore(async () => ({ results: {} }));
    const listener = vi.fn();
    store.subscribeKey("asset:live", listener);

    store.seedVerdict("asset:live", verdict({ isNsfw: false, level: "pending", score: 0, source: "pending" }));
    expect(store.getVerdict("asset:live")?.source).toBe("pending");

    store.seedVerdict("asset:live", verdict({ isNsfw: false, level: "safe", score: 0.1, source: "fast_visual" }));
    expect(store.getVerdict("asset:live")?.source).toBe("fast_visual");

    store.seedVerdict("asset:live", verdict({ isNsfw: true, level: "explicit", score: 0.98, source: "pixai" }));
    expect(store.getVerdict("asset:live")?.isNsfw).toBe(true);
    expect(listener).toHaveBeenCalledTimes(3);

    // Lower-confidence verdict must NOT downgrade pixai verdict
    store.seedVerdict("asset:live", verdict({ isNsfw: false, level: "safe", score: 0.1, source: "fast_visual" }));
    expect(store.getVerdict("asset:live")?.isNsfw).toBe(true);
    expect(listener).toHaveBeenCalledTimes(3);

    // Manual override supersedes pixai and cannot be overwritten by subsequent pixai scans
    store.seedVerdict("asset:live", verdict({ isNsfw: false, level: "safe", score: 1.0, source: "manual" }));
    expect(store.getVerdict("asset:live")?.isNsfw).toBe(false);
    expect(store.getVerdict("asset:live")?.source).toBe("manual");
    expect(listener).toHaveBeenCalledTimes(4);

    store.seedVerdict("asset:live", verdict({ isNsfw: true, level: "explicit", score: 0.99, source: "pixai" }));
    expect(store.getVerdict("asset:live")?.isNsfw).toBe(false);
    expect(store.getVerdict("asset:live")?.source).toBe("manual");
    expect(listener).toHaveBeenCalledTimes(4);
  });
});

describe("NsfwGuardProvider", () => {
  it("defaults blurEnabled to true and toggles purely in session state without settings API calls", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    function Probe() {
      const { blurEnabled, toggleBlur } = useNsfwGuard();
      return (
        <button type="button" data-blur={String(blurEnabled)} onClick={toggleBlur}>
          {blurEnabled ? "on" : "off"}
        </button>
      );
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <NsfwGuardProvider>
            <Probe />
          </NsfwGuardProvider>,
        );
      });

      const button = host.querySelector("button");
      expect(button?.getAttribute("data-blur")).toBe("true");

      await act(async () => {
        button?.click();
      });
      expect(button?.getAttribute("data-blur")).toBe("false");

      await act(async () => {
        button?.click();
      });
      expect(button?.getAttribute("data-blur")).toBe("true");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});
