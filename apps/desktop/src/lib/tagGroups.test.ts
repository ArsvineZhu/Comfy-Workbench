import { describe, expect, it } from "vitest";
import { isExplicitRating, resolveTagGroup } from "./tagGroups";

describe("tagGroups helpers", () => {
  it("identifies explicit ratings only for rating:e and rating:explicit", () => {
    expect(isExplicitRating("rating:e")).toBe(true);
    expect(isExplicitRating("RATING:EXPLICIT")).toBe(true);
    expect(isExplicitRating("rating:q")).toBe(false);
    expect(isExplicitRating("rating:s")).toBe(false);
    expect(isExplicitRating("rating:g")).toBe(false);
    expect(isExplicitRating(null)).toBe(false);
    expect(isExplicitRating(undefined)).toBe(false);
  });

  it("resolves tag groups prioritizing isNsfw and falling back to other", () => {
    expect(resolveTagGroup({ chinese: "乳头", isNsfw: true, group: "appearance" })).toBe("nsfw");
    expect(resolveTagGroup({ chinese: "裙子", isNsfw: false, group: "wardrobe" })).toBe("wardrobe");
    expect(resolveTagGroup({ chinese: "", isNsfw: false })).toBe("other");
    expect(resolveTagGroup(undefined)).toBe("other");
  });
});
