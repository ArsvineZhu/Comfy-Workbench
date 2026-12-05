import { describe, expect, it } from "vitest";
import {
  assetNsfwKey,
  hasExplicitPromptTags,
  modelNsfwKey,
  nsfwCheckForAsset,
  nsfwCheckForModel,
  nsfwCheckForStudioMedia,
  shouldSupersedeNsfwVerdict,
  studioMediaNsfwKey,
} from "./nsfw";

describe("nsfw canonical keys, prompt hints, and verdict priority", () => {
  it("builds canonical keys matching backend SSE format", () => {
    expect(assetNsfwKey("abc123")).toBe("asset:abc123");
    expect(modelNsfwKey("lora", "style/demo.safetensors")).toBe("model:lora:style/demo.safetensors");
    expect(studioMediaNsfwKey("input", "ref.png")).toBe("studio:input:ref.png");
    expect(studioMediaNsfwKey("output", "\\sub\\img.png")).toBe("studio:output:sub/img.png");

    expect(nsfwCheckForAsset("abc123", "1girl")).toEqual({
      id: "asset:abc123",
      sha256: "abc123",
      promptText: "1girl",
    });
    expect(nsfwCheckForModel("checkpoint", "base.safetensors")).toEqual({
      id: "model:checkpoint:base.safetensors",
      modelKind: "checkpoint",
      modelPath: "base.safetensors",
    });
    expect(nsfwCheckForStudioMedia("output", "a.png", "sha99")).toEqual({
      id: "asset:sha99",
      sha256: "sha99",
    });
    expect(nsfwCheckForStudioMedia("input", "in.png", null)).toEqual({
      id: "studio:input:in.png",
      scope: "input",
      path: "in.png",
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
