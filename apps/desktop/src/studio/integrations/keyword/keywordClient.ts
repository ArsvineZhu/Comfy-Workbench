import type { DictionaryEntryDto, TagLookupItem } from "@comfy-workbench/protocol";
import { workbenchApi } from "@/api/http";
import { toCanonicalTagKey } from "@/lib/tagNormalize";
import type { CustomTagsResponse, TagCategory } from "@/studio/contracts/intelligence";
import type { KeywordRequest, SpellcheckHit, TagCandidate } from "./keywordTypes";

const SEARCH_CACHE_LIMIT = 120;
const LOOKUP_CACHE_LIMIT = 600;

const searchCache = new Map<string, TagCandidate[]>();
const lookupCache = new Map<string, SpellcheckHit>();

const CATEGORY_ID_MAP: Record<number, TagCategory> = {
  0: "General",
  1: "Artist",
  3: "Copyright",
  4: "Character",
  5: "Meta",
};

function toTagCategory(raw: number): TagCategory {
  return CATEGORY_ID_MAP[raw] ?? "Unknown";
}

function lruGet<K, V>(cache: Map<K, V>, key: K): V | undefined {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function lruSet<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= limit) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function toCandidate(entry: DictionaryEntryDto): TagCandidate {
  const canonical = entry.tag;
  const displayText = canonical.replaceAll("_", " ");
  return {
    id: canonical,
    canonical,
    displayText,
    ...(entry.zh ? { translation: entry.zh } : {}),
    category: toTagCategory(entry.category),
    count: entry.postCount,
    aliases: entry.aliases,
  };
}

function toSpellcheckHit(item: TagLookupItem): SpellcheckHit {
  const canonical = item.canonical ?? undefined;
  return {
    key: toCanonicalTagKey(item.query),
    known: item.found || Boolean(canonical),
    ...(canonical ? { canonical } : {}),
    translation: item.zh || null,
    category: toTagCategory(item.category),
    suggestions: [],
  };
}

export function clearKeywordCaches(): void {
  searchCache.clear();
  lookupCache.clear();
}

export async function applyCustomTags(_data: CustomTagsResponse): Promise<void> {
  clearKeywordCaches();
}

export async function searchKeywords(
  request: KeywordRequest,
  signal?: AbortSignal,
): Promise<TagCandidate[]> {
  signal?.throwIfAborted();
  const query = request.query.trim();
  if (!query) {
    return [];
  }
  const limit = request.limit ?? 20;
  const singleCategory =
    request.categories && request.categories.length === 1
      ? request.categories[0]?.toLowerCase()
      : undefined;
  const cacheKey = `${query.toLowerCase()}|${limit}|${request.categories?.join(",") ?? ""}`;
  const cached = lruGet(searchCache, cacheKey);
  if (cached) {
    return cached;
  }

  const res = await workbenchApi.dictionary.search(
    { q: query, limit, category: singleCategory },
    signal,
  );
  signal?.throwIfAborted();
  let candidates = res.entries.map(toCandidate);
  if (request.categories && request.categories.length > 1) {
    const allowed = new Set(request.categories);
    candidates = candidates.filter((item) => allowed.has(item.category));
  }
  lruSet(searchCache, cacheKey, candidates, SEARCH_CACHE_LIMIT);
  return candidates;
}

export async function lookupAndCheckTags(tags: Iterable<string>): Promise<SpellcheckHit[]> {
  const keys = [...new Set([...tags].map((t) => toCanonicalTagKey(t)).filter(Boolean))];
  if (keys.length === 0) {
    return [];
  }
  const missing: string[] = [];
  for (const key of keys) {
    if (!lruGet(lookupCache, key)) {
      missing.push(key);
    }
  }
  if (missing.length > 0) {
    const res = await workbenchApi.dictionary.lookup(missing);
    const returned = new Map<string, SpellcheckHit>();
    for (const item of res.items) {
      const hit = toSpellcheckHit(item);
      returned.set(hit.key, hit);
      lruSet(lookupCache, hit.key, hit, LOOKUP_CACHE_LIMIT);
    }
    for (const key of missing) {
      if (!returned.has(key)) {
        lruSet(
          lookupCache,
          key,
          { key, known: false, translation: null, suggestions: [] },
          LOOKUP_CACHE_LIMIT,
        );
      }
    }
  }
  return keys.map(
    (key) =>
      lruGet(lookupCache, key) ?? {
        key,
        known: false,
        translation: null,
        suggestions: [],
      },
  );
}
