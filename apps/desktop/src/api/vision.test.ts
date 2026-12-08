import { describe, expect, it, vi } from "vitest";
import { workbenchApi } from "./http";
import { visionApi } from "./vision";

describe("visionApi.checkMediaNsfw", () => {
  it("maps bare-sha responses onto canonical item ids and keeps pending scans non-cached", async () => {
    const cachedSha = "a".repeat(64);
    const pendingSha = "b".repeat(64);
    const spy = vi.spyOn(workbenchApi.vision, "checkNsfw").mockResolvedValueOnce({
      results: {
        [cachedSha]: {
          isNsfw: true,
          level: "explicit",
          score: 0.94,
          source: "pixai",
          updatedAt: "2026-12-08T00:00:00Z",
        },
        [pendingSha]: null,
      },
      enqueuedJobId: "job-123",
    });

    try {
      const res = await visionApi.checkMediaNsfw([
        { id: `asset:${cachedSha}`, sha256: cachedSha },
        { id: `asset-visual:${cachedSha}`, sha256: cachedSha, imageOnly: true },
        { id: `asset:${pendingSha}`, sha256: pendingSha },
      ]);

      expect(spy).toHaveBeenCalledWith({
        shas: [cachedSha, pendingSha],
        items: [
          { id: `asset:${cachedSha}`, sha256: cachedSha },
          { id: `asset-visual:${cachedSha}`, sha256: cachedSha, imageOnly: true },
          { id: `asset:${pendingSha}`, sha256: pendingSha },
        ],
      });
      expect(res.results[`asset:${cachedSha}`]).toEqual({
        isNsfw: true,
        level: "explicit",
        score: 0.94,
        source: "pixai",
      });
      expect(res.results[`asset-visual:${cachedSha}`]).toEqual({
        isNsfw: true,
        level: "explicit",
        score: 0.94,
        source: "pixai",
      });
      expect(res.results[`asset:${pendingSha}`]).toEqual({
        isNsfw: false,
        level: "safe",
        score: 0,
        source: "unavailable",
      });
    } finally {
      spy.mockRestore();
    }
  });
});
