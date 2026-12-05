import { describe, expect, it } from "vitest";
import { toCanonicalTagKey } from "@/lib/tagNormalize";
import {
  decodeTagDictionary,
  lookupAndCheckKeys,
  mergeCustomTagEntries,
  prepareKeywordLookup,
} from "./keywordIndex";
import { createKeywordSearcher } from "./keywordSearch";
import type { CompactTagDictionary, TagCandidate } from "./keywordTypes";

const SAMPLE_COMPACT: CompactTagDictionary = {
  format: "compact-v1",
  revision: "test-r1",
  categories: ["General", "Artist", "Copyright", "Character", "Meta", "Unknown"],
  rows: [
    ["1girl", 0, 5000000, ["girl"], "一个女孩", "Single female character"],
    ["long_hair", 0, 4000000, ["long hair"], "长发", ""],
    ["blue_eyes", 0, 2800000, ["blue eyes"], "蓝瞳", ""],
    ["looking_at_viewer", 0, 3200000, ["looking at viewer"], "看向镜头", ""],
    ["smile", 0, 2600000, [], "微笑", ""],
  ],
};

describe("keyword normalization and dictionary decoding", () => {
  it("normalizes parentheses and whitespace consistently", () => {
    expect(toCanonicalTagKey("  Long_Hair ")).toBe("long_hair");
    expect(toCanonicalTagKey("miku \\(vocaloid\\)")).toBe("miku_(vocaloid)");
    expect(toCanonicalTagKey("long   hair")).toBe("long_hair");
  });

  it("decodes compact-v1 rows and merges custom whitelist overlay entries", () => {
    const decoded = decodeTagDictionary(SAMPLE_COMPACT);
    expect(decoded.entries).toHaveLength(5);
    expect(decoded.entries[0]?.translation).toBe("一个女孩");

    const merged = mergeCustomTagEntries(decoded, {
      directory: "/tmp/tags",
      revision: "custom-1",
      entries: [
        { canonical: "long_hair", translation: "及腰长发" },
        { canonical: "my_lora_trigger", translation: "专属角色触发词", category: "Character" },
      ],
    });
    expect(merged.revision).toBe("test-r1+custom-1");
    expect(merged.entries).toHaveLength(6);
    const updatedHair = merged.entries.find((e) => e.canonical === "long_hair");
    expect(updatedHair?.translation).toBe("及腰长发");
    expect(updatedHair?.aliases).toContain("长发");
  });

  it("searches English/Chinese terms and returns spellcheck typo suggestions", () => {
    const decoded = decodeTagDictionary(SAMPLE_COMPACT);
    const lookup = prepareKeywordLookup(decoded);
    const search = createKeywordSearcher(decoded.entries);

    const enHits = search({ query: "blue eyes", limit: 5 });
    expect(enHits[0]?.canonical).toBe("blue_eyes");

    const zhHits = search({ query: "微笑", limit: 5 });
    expect(zhHits[0]?.canonical).toBe("smile");

    const checked = lookupAndCheckKeys(lookup, ["1girl", "long hair", "missing_tag", "1gril", "smile"]);
    expect(checked[0]?.translation).toBe("一个女孩");
    expect(checked[1]?.translation).toBe("长发");
    expect(checked[2]?.translation).toBeNull();
    expect(checked[3]?.known).toBe(false);
    expect(checked[3]?.suggestions).toContain("1girl");
    expect(checked[4]?.known).toBe(true);
    expect(checked[4]?.translation).toBe("微笑");
  });

  it("ranks whole-word, multi-word, bilingual, alias, abbreviation, and typo matches by relevance and popularity", () => {
    const richDict: CompactTagDictionary = {
      format: "compact-v1",
      revision: "test-rich",
      categories: ["General", "Artist", "Copyright", "Character", "Meta", "Unknown"],
      rows: [
        ["1girl", 0, 5000000, ["girl"], "一个女孩", ""],
        ["against_wall", 0, 19651, [], "靠着墙", ""],
        ["brick_wall", 0, 15910, [], "砖墙", ""],
        ["wall", 0, 7947, [], "墙壁", ""],
        ["hand_on_wall", 0, 2354, ["touching wall"], "手扶墙", ""],
        ["official_wallpaper", 4, 10474, [], "官方壁纸", ""],
        ["wallet", 0, 1546, [], "钱包", ""],
        ["swallowing", 0, 1000, [], "吞咽", ""],
        ["detached_collar", 0, 45000, [], "分离式衣领", ""],
        ["amiya_(arknights)", 3, 35000, ["amiya"], "", ""],
        ["wlop", 1, 22000, [], "", ""],
      ],
    };
    const decoded = decodeTagDictionary(richDict);
    const search = createKeywordSearcher(decoded.entries);

    const wallTags = search({ query: "wall", limit: 10 }).map((item: TagCandidate) => item.canonical);
    expect(wallTags[0]).toBe("wall");
    expect(wallTags.indexOf("hand_on_wall")).toBeGreaterThan(-1);
    expect(wallTags.indexOf("hand_on_wall")).toBeLessThan(wallTags.indexOf("wallet"));
    expect(wallTags.indexOf("hand_on_wall")).toBeLessThan(wallTags.indexOf("official_wallpaper"));
    expect(wallTags.indexOf("against_wall")).toBeLessThan(wallTags.indexOf("swallowing"));

    expect(search({ query: "hand wall", limit: 5 })[0]?.canonical).toBe("hand_on_wall");
    expect(search({ query: "wall hand", limit: 5 })[0]?.canonical).toBe("hand_on_wall");
    expect(search({ query: "hand wa", limit: 5 })[0]?.canonical).toBe("hand_on_wall");

    const aliasHit = search({ query: "touching", limit: 5 })[0];
    expect(aliasHit?.canonical).toBe("hand_on_wall");
    expect(aliasHit?.aliasFrom).toBe("touching wall");

    expect(search({ query: "扶墙", limit: 5 })[0]?.canonical).toBe("hand_on_wall");
    expect(search({ query: "手 墙", limit: 5 })[0]?.canonical).toBe("hand_on_wall");

    expect(search({ query: "1gril", limit: 5 })[0]?.canonical).toBe("1girl");
    expect(search({ query: "hand on wll", limit: 5 })[0]?.canonical).toBe("hand_on_wall");

    expect(search({ query: "detco", limit: 5 })[0]?.canonical).toBe("detached_collar");
    expect(search({ query: "brickwall", limit: 5 })[0]?.canonical).toBe("brick_wall");

    expect(search({ query: "@wl", limit: 5 }).map((item: TagCandidate) => item.canonical)).toEqual(["wlop"]);
    expect(search({ query: "amiya", limit: 5 })[0]?.canonical).toBe("amiya_(arknights)");
  });
});
