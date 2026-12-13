import { describe, expect, it, vi } from "vitest";
import { workbenchApi } from "@/api/http";
import { checkMediaNsfw, fetchAssetDetail } from "@/api/vision";

describe("checkMediaNsfw", () => {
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
      const res = await checkMediaNsfw([
        { id: `asset:${cachedSha}`, sha256: cachedSha },
        { id: `asset-visual:${cachedSha}`, sha256: cachedSha },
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

describe("fetchAssetDetail", () => {
  it("uses AssetDetail.maskUrl directly without issuing a redundant getSignedUrls call", async () => {
    const sha = "c".repeat(64);
    const getAssetSpy = vi.spyOn(workbenchApi.assets, "getAsset").mockResolvedValueOnce({
      summary: {
        sha256: sha,
        width: 512,
        height: 512,
        mimeType: "image/png",
        sizeBytes: 1234,
        createdAt: "2026-12-09T00:00:00Z",
        updatedAt: "2026-12-09T00:00:00Z",
        inVisionWorkspace: true,
      },
      tags: [],
      userTags: [],
      palettes: [],
      characterColors: [],
      redacted: false,
      mediaUrl: `/api/media/blob/${sha}?sig=1`,
      thumbUrl: `/api/media/thumb/${sha}?sig=1`,
      maskUrl: `/api/media/mask/${sha}?sig=1`,
    });
    const signedSpy = vi.spyOn(workbenchApi.assets, "getSignedUrls");

    try {
      const detail = await fetchAssetDetail(sha);
      expect(getAssetSpy).toHaveBeenCalledWith(sha);
      expect(signedSpy).not.toHaveBeenCalled();
      expect(detail.asset.maskUrl).toBe(`/api/media/mask/${sha}?sig=1`);
      expect(detail.asset.imageUrl).toBe(`/api/media/blob/${sha}?sig=1`);
      expect(detail.asset.thumbUrl).toBe(`/api/media/thumb/${sha}?sig=1`);
    } finally {
      getAssetSpy.mockRestore();
      signedSpy.mockRestore();
    }
  });
});
