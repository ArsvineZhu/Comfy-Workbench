import MiniSearch from 'minisearch'
import type { KeywordRequest, TagCandidate, TagCategory } from '../../../../contracts/integrations'
import { keywordKey, keywordTokens, translationKey } from './normalization'

export interface KeywordEntry {
  canonical: string
  category: TagCategory
  count: number
  aliases: string[]
  translation?: string
  wiki?: string
}

export interface TagDictionary {
  revision: string
  entries: KeywordEntry[]
}

export type CompactTagRow = readonly (string | number | readonly string[])[]

export interface CompactTagDictionary {
  format: 'compact-v1'
  revision: string
  categories: readonly string[]
  rows: readonly CompactTagRow[]
}

export type RawTagDictionary = TagDictionary | CompactTagDictionary

export interface CustomTagFileSummary {
  filename: string
  entries: number
  skipped: number
  bytes: number
  error?: string
}

export interface CustomTagEntry {
  canonical: string
  translation?: string
  category?: TagCategory
  count?: number
  aliases?: string[]
  wiki?: string
}

export interface CustomTagOverlay {
  directory: string
  revision: string
  files: CustomTagFileSummary[]
  entries: CustomTagEntry[]
}

const VALID_CATEGORIES = new Set<TagCategory>(['General', 'Artist', 'Copyright', 'Character', 'Meta', 'Unknown'])

function toTagCategory(value: string | undefined): TagCategory {
  return value && VALID_CATEGORIES.has(value as TagCategory) ? value as TagCategory : 'Unknown'
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function decodeTagDictionary(raw: unknown): TagDictionary {
  if (!isObjectRecord(raw)) throw new Error('关键词词典格式无效')
  const revision = typeof raw.revision === 'string' ? raw.revision : 'unknown'
  if (Array.isArray(raw.entries)) {
    return { revision, entries: raw.entries as KeywordEntry[] }
  }
  if (raw.format !== 'compact-v1' || !Array.isArray(raw.rows) || !Array.isArray(raw.categories)) {
    throw new Error('不支持的关键词词典格式')
  }
  const categories = raw.categories.map((item) => toTagCategory(typeof item === 'string' ? item : undefined))
  const entries: KeywordEntry[] = []
  for (const row of raw.rows) {
    if (!Array.isArray(row) || typeof row[0] !== 'string') continue
    const canonical = row[0]
    const categoryIdx = typeof row[1] === 'number' ? row[1] : -1
    const category = categories[categoryIdx] ?? 'Unknown'
    const count = typeof row[2] === 'number' && Number.isFinite(row[2]) ? row[2] : 0
    const rawAliases = row[3]
    const aliases = Array.isArray(rawAliases)
      ? rawAliases.filter((alias): alias is string => typeof alias === 'string' && alias.length > 0)
      : []
    const translation = typeof row[4] === 'string' && row[4].length > 0 ? row[4] : undefined
    const wiki = typeof row[5] === 'string' && row[5].length > 0 ? row[5] : undefined
    entries.push({ canonical, category, count, aliases, translation, wiki })
  }
  return { revision, entries }
}

function pushUniqueAlias(
  target: KeywordEntry,
  seen: Set<string>,
  candidate: string,
): void {
  const cleaned = candidate.trim()
  if (!cleaned) return
  const folded = cleaned.toLowerCase()
  if (folded === target.canonical.toLowerCase() || folded === translationKey(target.canonical)) return
  if (target.translation && folded === target.translation.toLowerCase()) return
  if (seen.has(folded)) return
  seen.add(folded)
  target.aliases.push(cleaned)
}

export function mergeCustomTagEntries(
  baseInput: RawTagDictionary,
  overlay: CustomTagOverlay | null | undefined,
): TagDictionary {
  const base = decodeTagDictionary(baseInput)
  if (!overlay || !overlay.entries.length) return base

  const entries = base.entries.slice()
  const byKey = new Map<string, number>()
  for (let index = 0; index < entries.length; index += 1) {
    const item = entries[index]
    if (!item) continue
    const key = translationKey(item.canonical)
    if (!key) continue
    const existingIndex = byKey.get(key)
    const existingItem = existingIndex === undefined ? undefined : entries[existingIndex]
    if (existingItem === undefined || item.count > existingItem.count) {
      byKey.set(key, index)
    }
  }

  for (const custom of overlay.entries) {
    const canonical = custom.canonical.trim()
    const key = translationKey(canonical)
    if (!key) continue

    const existingIndex = byKey.get(key)
    if (existingIndex !== undefined) {
      const current = entries[existingIndex]
      if (!current) continue
      const clone: KeywordEntry = {
        ...current,
        aliases: [...current.aliases],
      }
      const seen = new Set(clone.aliases.map((alias) => alias.toLowerCase()))
      if (custom.translation) {
        if (clone.translation && clone.translation.toLowerCase() !== custom.translation.toLowerCase()) {
          pushUniqueAlias(clone, seen, clone.translation)
        }
        clone.translation = custom.translation
      }
      if (custom.category) clone.category = custom.category
      if (typeof custom.count === 'number' && Number.isFinite(custom.count)) clone.count = custom.count
      if (custom.wiki) clone.wiki = custom.wiki
      for (const alias of custom.aliases ?? []) pushUniqueAlias(clone, seen, alias)
      entries[existingIndex] = clone
      continue
    }

    const added: KeywordEntry = {
      canonical,
      category: custom.category ?? 'General',
      count: typeof custom.count === 'number' && Number.isFinite(custom.count) ? custom.count : 0,
      aliases: [],
      translation: custom.translation || undefined,
      wiki: custom.wiki || undefined,
    }
    const seen = new Set<string>()
    for (const alias of custom.aliases ?? []) pushUniqueAlias(added, seen, alias)
    byKey.set(key, entries.length)
    entries.push(added)
  }

  return { revision: `${base.revision}+${overlay.revision}`, entries }
}

export function prepareKeywordLookup(input: RawTagDictionary) {
  const dictionary = decodeTagDictionary(input)
  const exactTags = new Map<string, KeywordEntry[]>()
  const exactAliases = new Map<string, KeywordEntry[]>()
  const exactTranslations = new Map<string, KeywordEntry[]>()
  const addLookup = (map: Map<string, KeywordEntry[]>, name: string | undefined, entry: KeywordEntry) => {
    if (!name) return
    const key = keywordKey(name)
    if (!key) return
    const values = map.get(key)
    if (values) values.push(entry)
    else map.set(key, [entry])
  }
  for (const entry of dictionary.entries) {
    addLookup(exactTags, entry.canonical, entry)
    addLookup(exactTranslations, entry.translation, entry)
    for (const alias of entry.aliases) addLookup(exactAliases, alias, entry)
  }
  const sortBucket = (map: Map<string, KeywordEntry[]>) => {
    for (const bucket of map.values()) {
      if (bucket.length > 1) bucket.sort((a, b) => b.count - a.count)
    }
  }
  sortBucket(exactTags)
  sortBucket(exactTranslations)
  sortBucket(exactAliases)
  return { exactTags, exactAliases, exactTranslations }
}

export function exactKeywordTranslations(lookup: ReturnType<typeof prepareKeywordLookup>, keys: readonly string[]): Array<string | null> {
  const { exactTags, exactAliases } = lookup
  return keys.map((key) => (exactTags.get(key) ?? exactAliases.get(key))?.[0]?.translation || null)
}

export async function buildKeywordIndex(
  input: RawTagDictionary,
  lookup: ReturnType<typeof prepareKeywordLookup> = prepareKeywordLookup(input),
) {
  const dictionary = decodeTagDictionary(input)
  const { exactTags, exactAliases, exactTranslations } = lookup
  const index = new MiniSearch({
    fields: ['canonical', 'aliases', 'translation'],
    tokenize: keywordTokens,
    extractField: (entry: KeywordEntry & { id: number }, field: string) => {
      if (field === 'aliases') return entry.aliases.join(' ')
      if (field === 'translation') return entry.translation ?? ''
      return field === 'id' ? entry.id : entry.canonical
    },
  })
  const entries = dictionary.entries.map((entry, id) => ({ id, ...entry }))
  await index.addAllAsync(entries, { chunkSize: 2000 })

  return ({ query, limit = 40, categories }: KeywordRequest): TagCandidate[] => {
    const key = keywordKey(query)
    if (!key || limit <= 0) return []
    const accepted = categories?.length ? new Set(categories) : undefined
    const results = new Map<string, TagCandidate>()
    const addResult = (entry: KeywordEntry, score?: number, aliasFrom?: string) => {
      if (accepted && !accepted.has(entry.category) || results.has(entry.canonical)) return
      results.set(entry.canonical, {
        id: `keyword:${entry.canonical}`,
        canonical: entry.canonical,
        displayText: entry.canonical,
        translation: entry.translation,
        wiki: entry.wiki,
        category: entry.category,
        count: entry.count,
        aliases: entry.aliases,
        aliasFrom,
        score,
        source: { provider: 'keyword', upstreamRevision: dictionary.revision, query },
      })
    }
    for (const entry of exactTags.get(key) ?? []) addResult(entry)
    for (const entry of exactTranslations.get(key) ?? []) addResult(entry)
    for (const entry of exactAliases.get(key) ?? []) {
      addResult(entry, undefined, entry.aliases.find((alias) => keywordKey(alias) === key))
    }
    if (results.size < limit) {
      const matches = index.search(key, {
        boost: { canonical: 4, translation: 3, aliases: 2 },
        prefix: true,
        fuzzy: (term) => /^[a-z]{4,}$/i.test(term) ? 0.2 : false,
        filter: accepted ? (result) => {
          const entry = entries[Number(result.id)]
          return entry ? accepted.has(entry.category) : false
        } : undefined,
      })
      for (const match of matches) {
        const entry = entries[Number(match.id)]
        if (!entry) continue
        const aliasFrom = entry.aliases.find((alias) => keywordKey(alias).startsWith(key))
        addResult(entry, match.score, aliasFrom)
        if (results.size >= limit) break
      }
    }
    return [...results.values()].slice(0, limit)
  }
}
