import { beforeEach, describe, expect, it, vi } from "vitest";
import { toCanonicalTagKey } from "@/lib/tagNormalize";
import {
  invalidateDictionaryCaches,
  lookupAndCheckTags,
  searchKeywords,
  subscribeDictionaryCache,
} from "@/lib/dictionary";

const { search, lookup } = vi.hoisted(() => ({
  search: vi.fn(),
  lookup: vi.fn(),
}));

vi.mock("@/api/http", () => ({
  workbenchApi: {
    dictionary: { search, lookup },
  },
}));

describe("unified server-backed dictionary cache", () => {
  beforeEach(() => {
    invalidateDictionaryCaches();
    search.mockReset();
    lookup.mockReset();
  });

  it("normalizes parentheses and whitespace consistently", () => {
    expect(toCanonicalTagKey("  Long_Hair ")).toBe("long_hair");
    expect(toCanonicalTagKey("miku \\(vocaloid\\)")).toBe("miku_(vocaloid)");
    expect(toCanonicalTagKey("long   hair")).toBe("long_hair");
  });

  it("queries /api/dictionary/search and serves repeated queries from bounded LRU cache", async () => {
    search.mockResolvedValue({
      query: "blue eyes",
      total: 1,
      entries: [
        {
          tag: "blue_eyes",
          zh: "蓝瞳",
          category: 0,
          postCount: 2_800_000,
          aliases: ["blue eyes"],
          isNsfw: false,
          group: "appearance",
        },
      ],
    });

    const first = await searchKeywords({ query: "blue eyes", limit: 5 });
    const second = await searchKeywords({ query: "blue eyes", limit: 5 });
    expect(first).toHaveLength(1);
    expect(first[0]?.canonical).toBe("blue_eyes");
    expect(first[0]?.translation).toBe("蓝瞳");
    expect(first[0]?.category).toBe("General");
    expect(second).toEqual(first);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("shares lookup cache and notifies subscribers on invalidation", async () => {
    lookup.mockResolvedValueOnce({
      items: [
        {
          query: "1girl",
          canonical: "1girl",
          zh: "一个女孩",
          category: 0,
          postCount: 5_000_000,
          isNsfw: false,
          group: "subject",
          found: true,
        },
        {
          query: "1gril",
          canonical: undefined,
          zh: "",
          category: 0,
          postCount: 0,
          isNsfw: false,
          group: "other",
          found: false,
        },
      ],
    });

    const notified = vi.fn();
    const unsub = subscribeDictionaryCache(notified);
    try {
      const hits = await lookupAndCheckTags(["1girl", "1gril"]);
      expect(hits[0]).toMatchObject({ key: "1girl", known: true, translation: "一个女孩" });
      expect(hits[1]).toMatchObject({ key: "1gril", known: false });

      const cachedHits = await lookupAndCheckTags(["1girl"]);
      expect(cachedHits[0]?.translation).toBe("一个女孩");
      expect(lookup).toHaveBeenCalledTimes(1);

      invalidateDictionaryCaches();
      expect(notified).toHaveBeenCalled();
    } finally {
      unsub();
    }
  });
});
