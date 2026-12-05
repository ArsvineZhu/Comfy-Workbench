import { toCanonicalTagKey } from "@/lib/tagNormalize";
import type { TagCategory } from "@/studio/contracts/intelligence";
import type {
  CustomTagOverlay,
  KeywordEntry,
  SpellcheckHit,
  TagDictionary,
} from "./keywordTypes";
import { type SpellCandidateItem, suggestNearestTags } from "./spellcheck";

const VALID_CATEGORIES = new Set<TagCategory>(["General", "Artist", "Copyright", "Character", "Meta", "Unknown"]);

function toTagCategory(value: string | undefined): TagCategory {
  return value && VALID_CATEGORIES.has(value as TagCategory) ? (value as TagCategory) : "Unknown";
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function decodeTagDictionary(raw: unknown): TagDictionary {
  if (!isObjectRecord(raw)) {
    throw new Error("Invalid keyword dictionary format");
  }
  const revision = typeof raw.revision === "string" ? raw.revision : "unknown";
  if (raw.format !== "compact-v1" || !Array.isArray(raw.rows) || !Array.isArray(raw.categories)) {
    throw new Error("Unsupported keyword dictionary format");
  }
  const categories = raw.categories.map((item) => toTagCategory(typeof item === "string" ? item : undefined));
  const entries: KeywordEntry[] = [];
  for (const row of raw.rows) {
    if (!Array.isArray(row) || typeof row[0] !== "string") {
      continue;
    }
    const canonical = row[0];
    const categoryIdx = typeof row[1] === "number" ? row[1] : -1;
    const category = categories[categoryIdx] ?? "Unknown";
    const count = typeof row[2] === "number" && Number.isFinite(row[2]) ? row[2] : 0;
    const rawAliases = row[3];
    const aliases = Array.isArray(rawAliases)
      ? rawAliases.filter((alias): alias is string => typeof alias === "string" && alias.length > 0)
      : [];
    const translation = typeof row[4] === "string" && row[4].length > 0 ? row[4] : undefined;
    const wiki = typeof row[5] === "string" && row[5].length > 0 ? row[5] : undefined;
    entries.push({ canonical, category, count, aliases, translation, wiki });
  }
  return { revision, entries };
}

function pushUniqueAlias(target: KeywordEntry, seen: Set<string>, candidate: string): void {
  const cleaned = candidate.trim();
  if (!cleaned) {
    return;
  }
  const folded = cleaned.toLowerCase();
  if (folded === target.canonical.toLowerCase() || folded === toCanonicalTagKey(target.canonical)) {
    return;
  }
  if (target.translation && folded === target.translation.toLowerCase()) {
    return;
  }
  if (seen.has(folded)) {
    return;
  }
  seen.add(folded);
  target.aliases.push(cleaned);
}

export function mergeCustomTagEntries(
  base: TagDictionary,
  overlay: CustomTagOverlay | null | undefined,
): TagDictionary {
  if (!overlay || overlay.entries.length === 0) {
    return base;
  }
  const entries = base.entries.slice();
  const byKey = new Map<string, number>();
  for (let index = 0; index < entries.length; index += 1) {
    const item = entries[index];
    if (!item) {
      continue;
    }
    const key = toCanonicalTagKey(item.canonical);
    if (!key) {
      continue;
    }
    const existingIndex = byKey.get(key);
    const existingItem = existingIndex === undefined ? undefined : entries[existingIndex];
    if (existingItem === undefined || item.count > existingItem.count) {
      byKey.set(key, index);
    }
  }

  for (const custom of overlay.entries) {
    const canonical = custom.canonical.trim();
    const key = toCanonicalTagKey(canonical);
    if (!key) {
      continue;
    }
    const existingIndex = byKey.get(key);
    if (existingIndex !== undefined) {
      const current = entries[existingIndex];
      if (!current) {
        continue;
      }
      const clone: KeywordEntry = { ...current, aliases: [...current.aliases] };
      const seen = new Set(clone.aliases.map((alias) => alias.toLowerCase()));
      if (custom.translation) {
        const prevTranslation = clone.translation;
        clone.translation = custom.translation;
        if (prevTranslation && prevTranslation.toLowerCase() !== custom.translation.toLowerCase()) {
          pushUniqueAlias(clone, seen, prevTranslation);
        }
      }
      if (custom.category) {
        clone.category = custom.category;
      }
      if (typeof custom.count === "number" && Number.isFinite(custom.count)) {
        clone.count = custom.count;
      }
      if (custom.wiki) {
        clone.wiki = custom.wiki;
      }
      for (const alias of custom.aliases ?? []) {
        pushUniqueAlias(clone, seen, alias);
      }
      entries[existingIndex] = clone;
      continue;
    }

    const added: KeywordEntry = {
      canonical,
      category: custom.category ?? "General",
      count: typeof custom.count === "number" && Number.isFinite(custom.count) ? custom.count : 0,
      aliases: [],
      translation: custom.translation || undefined,
      wiki: custom.wiki || undefined,
    };
    const seen = new Set<string>();
    for (const alias of custom.aliases ?? []) {
      pushUniqueAlias(added, seen, alias);
    }
    byKey.set(key, entries.length);
    entries.push(added);
  }

  return { revision: `${base.revision}+${overlay.revision}`, entries };
}

export interface PreparedLookup {
  exactTags: Map<string, KeywordEntry[]>;
  exactAliases: Map<string, KeywordEntry[]>;
  spellBuckets: Map<number, SpellCandidateItem[]>;
}

export function prepareKeywordLookup(dictionary: TagDictionary): PreparedLookup {
  const exactTags = new Map<string, KeywordEntry[]>();
  const exactAliases = new Map<string, KeywordEntry[]>();
  const spellBuckets = new Map<number, SpellCandidateItem[]>();

  const addLookup = (map: Map<string, KeywordEntry[]>, rawKey: string | undefined, entry: KeywordEntry) => {
    if (!rawKey) {
      return;
    }
    const bucket = map.get(rawKey);
    if (bucket) {
      bucket.push(entry);
    } else {
      map.set(rawKey, [entry]);
    }
  };

  for (const entry of dictionary.entries) {
    const kTag = entry.canonical.trim().toLowerCase();
    const tKey = toCanonicalTagKey(entry.canonical);
    addLookup(exactTags, kTag, entry);
    if (tKey && tKey !== kTag) {
      addLookup(exactTags, tKey, entry);
    }
    for (const alias of entry.aliases) {
      const aKey = alias.trim().toLowerCase();
      addLookup(exactAliases, aKey, entry);
      const aNorm = toCanonicalTagKey(alias);
      if (aNorm && aNorm !== aKey) {
        addLookup(exactAliases, aNorm, entry);
      }
    }
    if (tKey.length >= 2) {
      const list = spellBuckets.get(tKey.length);
      const spellItem: SpellCandidateItem = { key: tKey, canonical: entry.canonical, count: entry.count };
      if (list) {
        list.push(spellItem);
      } else {
        spellBuckets.set(tKey.length, [spellItem]);
      }
    }
  }

  for (const map of [exactTags, exactAliases]) {
    for (const bucket of map.values()) {
      if (bucket.length > 1) {
        bucket.sort((a, b) => b.count - a.count);
      }
    }
  }
  return { exactTags, exactAliases, spellBuckets };
}

export function lookupAndCheckKeys(lookup: PreparedLookup, keys: readonly string[]): SpellcheckHit[] {
  return keys.map((rawKey) => {
    const key = toCanonicalTagKey(rawKey);
    if (!key) {
      return { key: rawKey, known: false, translation: null, suggestions: [] };
    }
    const entry = lookup.exactTags.get(key)?.[0] ?? lookup.exactAliases.get(key)?.[0];
    if (entry) {
      return {
        key: rawKey,
        known: true,
        canonical: entry.canonical,
        translation: entry.translation ?? null,
        category: entry.category,
        suggestions: [],
      };
    }
    return {
      key: rawKey,
      known: false,
      translation: null,
      suggestions: suggestNearestTags(key, lookup.spellBuckets, 4),
    };
  });
}
