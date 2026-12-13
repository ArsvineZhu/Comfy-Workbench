import { describe, expect, it } from "vitest";
import { mediaItemId, mediaItemKnownVerdict, parseA1111Parameters, stagedWidgetValue } from "@/api/media";

describe("studio media helpers", () => {
  it("formats staged widget values with and without subfolder", () => {
    expect(stagedWidgetValue({ name: "ref.png", subfolder: "refs/", sha256: "a".repeat(64) })).toBe("refs/ref.png");
    expect(stagedWidgetValue({ name: "ref.png", subfolder: "", sha256: "a".repeat(64) })).toBe("ref.png");
    expect(stagedWidgetValue({ sha256: "abcdef0123456789" })).toBe("abcdef012345.png");
  });

  it("prefers sha256 over path and name for mediaItemId", () => {
    expect(mediaItemId({
      source: "stored",
      scope: "output",
      name: "img.png",
      path: "sub/img.png",
      sha256: "deadbeef",
      width: 512,
      height: 512,
      mimeType: "image/png",
      updatedAt: "2026-12-08T00:00:00Z",
      isNsfw: false,
      redacted: false,
    })).toBe("deadbeef");
  });

  it("parses A1111 positive, negative, and scalar generation parameters", () => {
    const parsed = parseA1111Parameters(
      "1girl, masterpiece\nNegative prompt: lowres, blurry\nSteps: 28, CFG scale: 5.5, Refiner: True",
    );
    expect(parsed.positive).toBe("1girl, masterpiece");
    expect(parsed.negative).toBe("lowres, blurry");
    expect(parsed.parameters).toEqual({ Steps: 28, "CFG scale": 5.5, Refiner: true });
  });

  it("preserves exact nsfwVerdict and does not fabricate one from boolean isNsfw", () => {
    const base = {
      source: "stored",
      scope: "output",
      name: "img.png",
      width: 512,
      height: 512,
      mimeType: "image/png",
      updatedAt: "2026-12-08T00:00:00Z",
      redacted: false,
    };
    expect(mediaItemKnownVerdict({ ...base, isNsfw: true })).toBeNull();
    const verdict = { isNsfw: true, level: "suggestive", score: 0.62, source: "pixai", updatedAt: "2026-12-08T00:00:00Z" };
    expect(mediaItemKnownVerdict({ ...base, isNsfw: true, nsfwVerdict: verdict })).toEqual(verdict);
  });
});
