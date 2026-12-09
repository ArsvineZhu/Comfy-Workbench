import { describe, expect, it } from "vitest";
import {
  adaptAuditSummary,
  adaptCalibrationWorkspace,
  adaptColabReadiness,
  adaptProjectDetail,
} from "@/api/loraAdapters";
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

  it("adapts DatasetAuditReport, ColorCalibrationWorkspace, ColabReadinessReport, and LoraProjectDetail", () => {
    const audit = adaptAuditSummary({
      projectName: "hero_v1",
      summary: {
        totalRaw: 10,
        excludedCount: 2,
        corruptCount: 0,
        activeCount: 8,
        goldResCount: 6,
        mediumResCount: 2,
        lowResCount: 0,
        downscaleCount: 1,
        duplicateClusterCount: 1,
        untaggedCount: 1,
        taggedCount: 7,
        lightingCoveredCount: 5,
        uniqueTagCount: 2,
        avgTagsPerImage: 12.5,
        charQuotaWarnPct: 40,
        minShortSideWarn: 512,
        maxLongSide: 1536,
        dhashMaxDistance: 6,
      },
      corruptFiles: [],
      lowResFiles: [],
      buckets: [{ width: 1024, height: 1024, label: "1024x1024", count: 8, percent: 100 }],
      folders: [{ folder: "main", count: 8, percent: 100, warn: false }],
      duplicateClusters: [
        {
          index: 0,
          members: [{ sha256: "a".repeat(64), relPath: "main/a.png", width: 1024, height: 1024, minDistance: 0 }],
        },
      ],
      characters: [],
      styles: [],
      lighting: [{ name: "sunlight", count: 5, percent: 71 }],
      tagStats: [
        { name: "1girl", count: 8, percent: 100 },
        { name: "smile", count: 4, percent: 50 },
      ],
      noLightingFiles: ["main/a.png"],
      tagOutliers: [],
      triggerWordCoverage: 0.75,
      topTags: { "1girl": 8, smile: 4 },
      issues: [],
    });
    expect(audit.summary.activeCount).toBe(8);
    expect(audit.summary.goldResCount).toBe(6);
    expect(audit.summary.minShortSideWarn).toBe(512);
    expect(audit.buckets[0]?.label).toBe("1024x1024");
    expect(audit.folders[0]?.folder).toBe("main");
    expect(audit.tagStats?.[0]).toEqual({ name: "1girl", count: 8, percent: 100 });

    const cal = adaptCalibrationWorkspace({
      profile: {
        version: 1,
        name: "Warm Daylight",
        strategy: "semantic",
        clusterCount: 3,
        createdAt: "2026-01-01T00:00:00Z",
        sourceCount: 12,
        usedCount: 11,
        skippedCount: 1,
        overrideCount: 0,
        regimes: [
          {
            id: "sunlit_day",
            label: "室外强光",
            sampleCount: 11,
            lowConfidence: false,
            centroid: {
              bgL50: 70,
              bgL90: 88,
              highlightRatio: 0.14,
              ambientA: 1,
              ambientB: 6,
              skinL50: 76,
              skinContrast: 18,
            },
            skinAnchors: {
              quantiles: [0.1, 0.3, 0.51, 0.73, 0.92],
              luma: [65, 70, 76, 82, 88],
              chroma: [14, 15, 16, 14, 12],
              hueDeg: [42, 43, 44, 45, 46],
              swatches: ["#A87C6A", "#BE907D", "#D1A390", "#E2B8A6", "#F0CEC0"],
            },
            filmic: {
              blackFloorL: 6,
              highlightCeilingL: 96,
              shadowFloor: 6,
              highlightRolloff: 0.85,
              sunHalation: 0.2,
            },
          },
        ],
      },
      availableRegimes: [{ id: "sunlit_day", label: "室外强光" }],
      items: [
        {
          relPath: "main/a.png",
          sha256: "a".repeat(64),
          autoRegime: "sunlit_day",
          effectiveRegime: "sunlit_day",
          overridden: false,
          reason: "日照特征",
          skipped: false,
          skinCoverage: 0.25,
          bgL50: 70,
          ambientB: 6,
          skinL50: 76,
        },
      ],
      publishedPaths: ["/tmp/color_profiles/Warm_Daylight.json"],
    });
    expect(cal.profile.name).toBe("Warm Daylight");
    expect(cal.profile.regimes).toHaveLength(1);
    expect(cal.profile.regimes[0]?.skinAnchors.swatches).toHaveLength(5);
    expect(cal.availableRegimes[0]?.label).toBe("室外强光");
    expect(cal.items).toHaveLength(1);

    const detail = adaptProjectDetail({
      summary: {
        name: "hero_v1",
        preset: "locon",
        baseModel: "base.safetensors",
        predictionType: "eps",
        triggerWord: "hero",
        itemCount: 1,
        excludedCount: 0,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      config: {},
      items: [
        {
          sha256: "a".repeat(64),
          groupFolder: "main",
          width: 1024,
          height: 1024,
          effectiveCaption: "hero, 1girl, smile",
          autoTags: ["1girl", "smile"],
          rating: "general",
          watermarkCandidates: 1,
          excluded: false,
          maskRects: [],
          isNsfw: false,
          redacted: false,
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
      redacted: false,
    });
    expect(detail.items[0]?.autoTags).toEqual(["1girl", "smile"]);
    expect(detail.items[0]?.rating).toBe("general");
    expect(detail.items[0]?.watermarkCandidates).toBe(1);

    const ready = adaptColabReadiness({
      projectName: "hero_v1",
      rawItemCount: 12,
      activeItemCount: 10,
      authenticated: true,
      sessionAvailable: true,
      sessionName: "comfy-l4",
      sessions: ["comfy-l4"],
      driveMounted: true,
      venvReady: true,
      sdScriptsReady: true,
      baseModelReady: true,
      baseModelPath: "/content/base.safetensors",
      gpuName: "NVIDIA L4",
      vramUsedMib: 2048,
      vramFreeMib: 20986,
      vramTotalMib: 23034,
      comfyRunning: false,
      comfyQueueRunning: 0,
      trainRunning: false,
      remoteCheckpoints: ["hero-000010.safetensors", "hero.safetensors"],
      detail: "ok",
    });
    expect(ready.remote?.baseModelReady).toBe(true);
    expect(ready.remote?.vramFreeMiB).toBe(20986);
    expect(ready.remote?.remoteCheckpoints).toEqual(["hero-000010.safetensors", "hero.safetensors"]);
  });
});
