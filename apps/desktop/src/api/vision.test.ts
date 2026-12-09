import { describe, expect, it, vi } from "vitest";
import { workbenchApi } from "./http";
import { visionApi } from "./vision";

describe("visionApi.checkMediaNsfw", () => {
  it("maps bare-sha responses onto canonical item ids and omits null verdicts without fabricating shims", async () => {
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
    });

    try {
      const res = await visionApi.checkMediaNsfw([
        { id: `asset:${cachedSha}`, sha256: cachedSha },
        { id: `asset-visual:${cachedSha}`, sha256: cachedSha, imageOnly: true },
        { id: `asset:${pendingSha}`, sha256: pendingSha },
      ]);

      expect(spy).toHaveBeenCalledWith([cachedSha, pendingSha]);
      expect(res.results[`asset:${cachedSha}`]).toEqual({
        isNsfw: true,
        level: "explicit",
        score: 0.94,
        source: "pixai",
        updatedAt: "2026-12-08T00:00:00Z",
      });
      expect(res.results[`asset-visual:${cachedSha}`]).toEqual({
        isNsfw: true,
        level: "explicit",
        score: 0.94,
        source: "pixai",
        updatedAt: "2026-12-08T00:00:00Z",
      });
      expect(res.results[`asset:${pendingSha}`]).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
});
