import { describe, expect, it } from "vitest";
import { adaptAuditSummary, adaptCalibrationWorkspace } from "@/api/loraAdapters";
import {
  adaptGalleryListResponse,
  adaptImageMetadataResponse,
  adaptModelCatalogResponse,
  adaptStagedInputResponse,
  adaptSyncGalleryResponse,
} from "./mediaAdapters";

describe("studio media & LoRA wire adapters", () => {
  it("adapts StudioMediaItem list into GalleryListResponse with signed URLs and nextOffset", () => {
    const sha = "a".repeat(64);
    const res = adaptGalleryListResponse(
      {
        items: [
          {
            source: "stored",
            scope: "output",
            name: "aaaaaaaaaaaa.png",
            sha256: sha,
            width: 1024,
            height: 1536,
            mimeType: "image/png",
            isNsfw: true,
            redacted: false,
            mediaUrl: `/api/media/blob/${sha}?exp=9&sig=x`,
            thumbUrl: `/api/media/thumb/${sha}?exp=9&sig=y`,
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ],
        total: 10,
        offset: 0,
        limit: 1,
        hasMore: true,
      },
      "output",
    );

    expect(res.nextOffset).toBe(1);
    expect(res.total).toBe(10);
    expect(res.items[0]).toMatchObject({
      id: sha,
      filename: "aaaaaaaaaaaa.png",
      relativePath: "aaaaaaaaaaaa.png",
      localSha256: sha,
      hasMetadata: true,
      thumbUrl: `/api/media/thumb/${sha}?exp=9&sig=y`,
      imageUrl: `/api/media/blob/${sha}?exp=9&sig=x`,
      nsfw: { isNsfw: true, level: "explicit", score: 1, source: "server" },
    });
  });

  it("adapts model catalog, staged input, sync summary, and PNG metadata payloads", () => {
    const models = adaptModelCatalogResponse(
      {
        kind: "lora",
        items: [{ name: "style_v1.safetensors", kind: "lora", source: "comfy" }],
        online: true,
      },
      "lora",
    );
    expect(models.total).toBe(1);
    expect(models.items[0]?.relativePath).toBe("style_v1.safetensors");
    expect(models.items[0]?.availableOnActive).toBe(true);

    const staged = adaptStagedInputResponse({
      name: "wb_1234.png",
      subfolder: "refs",
      sha256: "b".repeat(64),
      mediaUrl: "/api/media/blob/b?sig=1",
      thumbUrl: "/api/media/thumb/b?sig=2",
    });
    expect(staged.widgetValue).toBe("refs/wb_1234.png");
    expect(staged.assetThumbUrl).toBe("/api/media/thumb/b?sig=2");

    const synced = adaptSyncGalleryResponse({ synced: 3, total: 5 });
    expect(synced).toEqual({ syncedCount: 3, skippedCount: 2, totalRemote: 5 });

    const meta = adaptImageMetadataResponse(
      {
        sha256: "c".repeat(64),
        parameters: "1girl, smile\nNegative prompt: lowres\nSteps: 28, CFG scale: 5.5",
        rawText: {},
      },
      "output",
      "out.png",
    );
    expect(meta.positive).toBe("1girl, smile");
    expect(meta.negative).toBe("lowres");
    expect(meta.parameters.Steps).toBe(28);
  });

  it("adapts DatasetAuditSummary and ColorCalibrationProfile into UI structures", () => {
    const audit = adaptAuditSummary({
      projectName: "hero_v1",
      totalItems: 10,
      includedItems: 8,
      excludedItems: 2,
      duplicateGroups: [["a".repeat(64), "b".repeat(64)]],
      triggerWordCoverage: 0.75,
      topTags: { "1girl": 8, smile: 4 },
      issues: [{ severity: "warning", code: "MISSING_CAPTION", message: "No tags", sha256s: ["c".repeat(64)] }],
    });
    expect(audit.summary.activeCount).toBe(8);
    expect(audit.summary.duplicateClusterCount).toBe(1);
    expect(audit.summary.untaggedCount).toBe(1);
    expect(audit.tagStats?.[0]).toEqual({ name: "1girl", count: 8, percent: 100 });

    const cal = adaptCalibrationWorkspace({
      schemaVersion: 1,
      name: "Warm Daylight",
      sampleCount: 12,
      targetLMean: 55,
      targetAMean: 4,
      targetBMean: 8,
      targetLStd: 10,
      targetAStd: 2,
      targetBStd: 3,
      sourceLMean: 52,
      sourceAMean: 3,
      sourceBMean: 6,
      sourceLStd: 9,
      sourceAStd: 2,
      sourceBStd: 2,
      lShift: 3,
      aShift: 1,
      bShift: 2,
      lScale: 1.05,
      aScale: 1,
      bScale: 1,
      createdAt: "2026-01-01T00:00:00Z",
    });
    expect(cal.profile.name).toBe("Warm Daylight");
    expect(cal.profile.regimes).toHaveLength(1);
    expect(cal.availableRegimes[0]?.label).toBe("Warm Daylight");
  });
});
