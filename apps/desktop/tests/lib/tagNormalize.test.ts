import { describe, expect, it } from "vitest";
import {
  diffTagLists,
  mergeUniqueTags,
  splitTags,
  toCanonicalTagKey,
  toDisplayTag,
} from "@/lib/tagNormalize";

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
});
