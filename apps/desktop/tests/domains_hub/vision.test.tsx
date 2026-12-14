import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssetDetail, AssetSummary } from "@comfy-workbench/protocol";
import * as ipc from "../../src/infra/ipc";
import { VisionWorkspaceView } from "../../src/domains/vision";
import { mountDomainView } from "./testHarness";

const SAMPLE_SHA = "a".repeat(64);
const SUMMARY: AssetSummary = {
  sha256: SAMPLE_SHA, width: 1024, height: 1536, mimeType: "image/png", sizeBytes: 2_097_152,
  originKind: "imported", blobMissing: false,
  safety: { level: "unknown", blurred: true, score: 0, source: "none" },
  createdAt: "2026-12-14T00:00:00Z", updatedAt: "2026-12-14T00:00:00Z",
};
const DETAIL: AssetDetail = {
  summary: SUMMARY,
  autoTags: [{ category: "general", tag: "1girl", score: 0.94 }],
  userTags: [],
  effectiveTags: ["1girl"],
  palettes: [{ isSubject: true, coverage: 0.62, averageHex: "#445566", selectedAverageHex: "#557799", swatches: [{ hex: "#557799", ratio: 0.62 }] }],
  characterColors: [{ role: "hair", hex: "#2f3b52", ratio: 0.34 }],
  watermarks: [],
  watermarkCandidates: [{ x: 0.75, y: 0.85, w: 0.2, h: 0.1, confidence: 0.91 }],
  hasMask: true,
};

describe("VisionWorkspaceView behavioral integration", () => {
  afterEach(() => vi.restoreAllMocks());

  it("enforces fail-closed NSFW occlusion and dispatches safety override, analyze, watermark, palette, and unload ops", async () => {
    const callSpy = vi.spyOn(ipc, "callOp").mockImplementation(async (name, input) => {
      switch (name) {
        case "assets.list": return { items: [SUMMARY] };
        case "assets.get": return DETAIL;
        case "assets.tags.get": return { sha256: SAMPLE_SHA, autoTags: DETAIL.autoTags, userTags: [], effectiveTags: ["1girl"] };
        case "dictionary.lookup": return { entries: { "1girl": { tag: "1girl", category: 0, count: 1000, zh: "1个女孩" } } };
        case "vision.nsfw.setOverride": return { level: "safe", blurred: false, score: 0, source: "manual" };
        case "vision.analyze": return { sha256: SAMPLE_SHA, provider: "CPUExecutionProvider", autoTags: DETAIL.autoTags, palettes: DETAIL.palettes, hasMask: true };
        case "vision.watermarks.detect": return { sha256: SAMPLE_SHA, confirmed: [], candidates: DETAIL.watermarkCandidates };
        case "vision.palette.recompute": return { sha256: SAMPLE_SHA, palettes: DETAIL.palettes };
        case "vision.unload": return { unloaded: ["watermark"] };
        default: throw new Error(`Unexpected op ${name}: ${JSON.stringify(input)}`);
      }
    });

    const view = await mountDomainView(<VisionWorkspaceView initialAssetSha={SAMPLE_SHA} />);
    try {
      expect(view.container.querySelector('[data-testid="vision-failclosed-shield"]')).not.toBeNull();
      await view.clickText("Always Mark Safe");
      expect(callSpy).toHaveBeenCalledWith("vision.nsfw.setOverride", { sha256: SAMPLE_SHA, level: "safe" });

      await view.clickText("Analyze");
      expect(callSpy).toHaveBeenCalledWith("vision.analyze", { sha256: SAMPLE_SHA, preferGpu: true, force: false, targetMode: "auto" });

      await view.clickText("Check for watermarks");
      await view.clickText("Recompute Palette from Mask");
      await view.clickText("Unload ONNX");
      await view.clickText("Watermark Detector ONNX");
      expect(callSpy).toHaveBeenCalledWith("vision.watermarks.detect", { sha256: SAMPLE_SHA, preferGpu: true });
      expect(callSpy).toHaveBeenCalledWith("vision.palette.recompute", { sha256: SAMPLE_SHA, maskThreshold: 0.5, colorCount: 6, useSubjectMask: true });
      expect(callSpy).toHaveBeenCalledWith("vision.unload", { modelKind: "watermark" });
    } finally {
      await view.unmount();
    }
  });
});
