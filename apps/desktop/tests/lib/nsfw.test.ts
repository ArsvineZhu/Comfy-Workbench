import { describe, expect, it } from "vitest";
import {
  assetNsfwKey,
  hasExplicitPromptTags,
  nsfwCheckForAsset,
  nsfwCheckForAssetPixels,
  shouldSupersedeNsfwVerdict,
} from "@/lib/nsfw";

describe("nsfw canonical keys, prompt hints, and verdict priority", () => {
  it("builds canonical asset keys matching backend SSE format", () => {
    expect(assetNsfwKey("abc123")).toBe("asset:abc123");
    expect(nsfwCheckForAsset("abc123")).toEqual({
      id: "asset:abc123",
      sha256: "abc123",
    });
    expect(nsfwCheckForAssetPixels("abc123")).toEqual({
      id: "asset-visual:abc123",
      sha256: "abc123",
    });
  });

  it("detects explicit prompt tags without false positives on safe prompts", () => {
    expect(hasExplicitPromptTags("1girl, (nude:1.2), indoors")).toBe(true);
    expect(hasExplicitPromptTags("1girl, rating:explicit, smile")).toBe(true);
    expect(hasExplicitPromptTags("1girl, long hair, blue dress, sunlight")).toBe(false);
  });

  it("allows higher-confidence sources to supersede lower-confidence verdicts but not vice versa", () => {
    const fastSafe = { isNsfw: false, level: "safe" as const, score: 0.1, source: "fast_visual" };
    const pixaiExplicit = { isNsfw: true, level: "explicit" as const, score: 0.96, source: "pixai" };
    const missing = { isNsfw: false, level: "safe" as const, score: 0, source: "missing" };
    const unavailable = { isNsfw: false, level: "safe" as const, score: 0, source: "unavailable" };

    expect(shouldSupersedeNsfwVerdict(undefined, fastSafe)).toBe(true);
    expect(shouldSupersedeNsfwVerdict(missing, fastSafe)).toBe(true);
    expect(shouldSupersedeNsfwVerdict(unavailable, fastSafe)).toBe(true);
    expect(shouldSupersedeNsfwVerdict(fastSafe, unavailable)).toBe(false);
    expect(shouldSupersedeNsfwVerdict(fastSafe, pixaiExplicit)).toBe(true);
    expect(shouldSupersedeNsfwVerdict(pixaiExplicit, fastSafe)).toBe(false);
    expect(shouldSupersedeNsfwVerdict(pixaiExplicit, pixaiExplicit)).toBe(false);
  });
});
