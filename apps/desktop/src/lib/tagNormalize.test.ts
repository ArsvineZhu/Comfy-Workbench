import { describe, expect, it } from "vitest";
import {
  diffTagLists,
  formatTagCount,
  mergeUniqueTags,
  splitTags,
  toCanonicalTagKey,
  toDisplayTag,
} from "./tagNormalize";

describe("tagNormalize helpers", () => {
  it("normalizes canonical keys and display tags consistently", () => {
    expect(toCanonicalTagKey("  Long   Hair ")).toBe("long_hair");
    expect(toCanonicalTagKey("miku \\(vocaloid\\)")).toBe("miku_(vocaloid)");
    expect(toCanonicalTagKey("__1girl__")).toBe("1girl");

    expect(toDisplayTag("  long_hair  ")).toBe("long hair");
    expect(toDisplayTag("Miku_\\(Vocaloid\\)")).toBe("miku (vocaloid)");
  });

  it("splits bilingual comma/newline lists and optionally normalizes", () => {
    expect(splitTags("1girl, long_hair，blue eyes\nsmile")).toEqual(["1girl", "long_hair", "blue eyes", "smile"]);
    expect(splitTags("1girl, Long_Hair，BLUE  eyes", true)).toEqual(["1girl", "long hair", "blue eyes"]);
  });

  it("merges unique tags preserving order", () => {
    expect(mergeUniqueTags(["1girl", "smile"], ["smile", "solo", "1girl"])).toEqual(["1girl", "smile", "solo"]);
  });

  it("diffs two raw tag strings cleanly", () => {
    expect(diffTagLists("1girl, long_hair, smile", "1girl, long hair, blue eyes")).toEqual({
      added: ["blue eyes"],
      removed: ["smile"],
    });
  });

  it("formats tag popularity counts", () => {
    expect(formatTagCount(42)).toBe("42");
    expect(formatTagCount(1250)).toBe("1.3k");
    expect(formatTagCount(2000)).toBe("2k");
    expect(formatTagCount(45600)).toBe("46k");
    expect(formatTagCount(2500000)).toBe("2.5M");
    expect(formatTagCount(5000000)).toBe("5M");
  });
});
