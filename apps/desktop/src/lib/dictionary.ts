import type { DictionaryEntryDto, TagGroupId, TagLookupItem } from "@comfy-workbench/protocol";
import { workbenchApi } from "@/api/http";
import { toCanonicalTagKey } from "@/lib/tagNormalize";

export type TagCategory = "General" | "Artist" | "Copyright" | "Character" | "Meta" | "Unknown";

export interface TagCandidate {
  id: string;
  canonical: string;
  displayText: string;
  translation?: string;
  aliasFrom?: string;
  category: TagCategory;
  count: number;
  aliases?: string[];
}

export interface KeywordRequest {
  query: string;
  limit?: number;
  categories?: TagCategory[];
}

export interface SpellcheckHit {
  key: string;
  known: boolean;
  canonical?: string;
  translation: string | null;
  category?: TagCategory;
  suggestions: string[];
}

export interface DictionaryTagEntry {
  key: string;
  known: boolean;
  canonical?: string;
  chinese: string;
  isNsfw: boolean;
  group: TagGroupId;
  category: TagCategory;
}

const SEARCH_CACHE_LIMIT = 120;
const LOOKUP_CACHE_LIMIT = 1000;

const searchCache = new Map<string, TagCandidate[]>();
const lookupCache = new Map<string, DictionaryTagEntry>();
const inFlightKeys = new Set<string>();
const listeners = new Set<() => void>();

const CATEGORY_ID_MAP: Record<number, TagCategory> = {
  0: "General",
  1: "Artist",
  3: "Copyright",
  4: "Character",
  5: "Meta",
};

const VALID_GROUPS = new Set<TagGroupId>([
  "nsfw",
  "subject",
  "appearance",
  "wardrobe",
  "pose",
  "composition",
  "scene",
  "other",
]);

function toTagCategory(raw: number): TagCategory {
  return CATEGORY_ID_MAP[raw] ?? "Unknown";
}

function toTagGroup(raw: string): TagGroupId {
  return VALID_GROUPS.has(raw as TagGroupId) ? (raw as TagGroupId) : "other";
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

function notifyDictionaryListeners(): void {
  for (const fn of listeners) {
    fn();
  }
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

function toDictionaryEntry(item: TagLookupItem): DictionaryTagEntry {
  const canonical = item.canonical ?? undefined;
  return {
    key: toCanonicalTagKey(item.query),
    known: item.found || Boolean(canonical),
    ...(canonical ? { canonical } : {}),
    chinese: item.zh || "",
    isNsfw: Boolean(item.isNsfw),
    group: toTagGroup(item.group),
    category: toTagCategory(item.category),
  };
}

function toSpellcheckHit(entry: DictionaryTagEntry): SpellcheckHit {
  return {
    key: entry.key,
    known: entry.known,
    ...(entry.canonical ? { canonical: entry.canonical } : {}),
    translation: entry.chinese || null,
    category: entry.category,
    suggestions: [],
  };
}

export function subscribeDictionaryCache(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCachedDictionaryEntry(rawTag: string): DictionaryTagEntry | undefined {
  const key = toCanonicalTagKey(rawTag);
  return key ? lookupCache.get(key) : undefined;
}

export function invalidateDictionaryCaches(): void {
  searchCache.clear();
  lookupCache.clear();
  notifyDictionaryListeners();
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

export async function lookupDictionaryTags(
  tags: Iterable<string>,
  options: { deduplicateInFlight?: boolean } = {},
): Promise<Map<string, DictionaryTagEntry>> {
  const keys = [...new Set([...tags].map((t) => toCanonicalTagKey(t)).filter(Boolean))];
  const out = new Map<string, DictionaryTagEntry>();
  if (keys.length === 0) {
    return out;
  }

  const missing: string[] = [];
  for (const key of keys) {
    const cached = lruGet(lookupCache, key);
    if (cached) {
      out.set(key, cached);
    } else if (!options.deduplicateInFlight || !inFlightKeys.has(key)) {
      missing.push(key);
    }
  }

  if (missing.length > 0) {
    for (const key of missing) {
      inFlightKeys.add(key);
    }
    try {
      const res = await workbenchApi.dictionary.lookup(missing);
      const returned = new Map<string, DictionaryTagEntry>();
      for (const item of res.items) {
        const entry = toDictionaryEntry(item);
        returned.set(entry.key, entry);
        lruSet(lookupCache, entry.key, entry, LOOKUP_CACHE_LIMIT);
      }
      for (const key of missing) {
        if (!returned.has(key)) {
          lruSet(
            lookupCache,
            key,
            { key, known: false, chinese: "", isNsfw: false, group: "other", category: "Unknown" },
            LOOKUP_CACHE_LIMIT,
          );
        }
      }
      notifyDictionaryListeners();
    } finally {
      for (const key of missing) {
        inFlightKeys.delete(key);
      }
    }
  }

  for (const key of keys) {
    const entry = lruGet(lookupCache, key);
    if (entry) {
      out.set(key, entry);
    }
  }
  return out;
}

export async function lookupAndCheckTags(tags: Iterable<string>): Promise<SpellcheckHit[]> {
  const keys = [...new Set([...tags].map((t) => toCanonicalTagKey(t)).filter(Boolean))];
  if (keys.length === 0) {
    return [];
  }
  const entries = await lookupDictionaryTags(keys);
  return keys.map((key) => {
    const entry = entries.get(key);
    return entry
      ? toSpellcheckHit(entry)
      : { key, known: false, translation: null, suggestions: [] };
  });
}
