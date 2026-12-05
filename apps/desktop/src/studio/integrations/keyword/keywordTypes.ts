import type { CustomTagEntry, TagCategory } from "@/studio/contracts/intelligence";

export interface KeywordEntry {
  canonical: string;
  category: TagCategory;
  count: number;
  aliases: string[];
  translation?: string;
  wiki?: string;
}

export interface TagDictionary {
  revision: string;
  entries: KeywordEntry[];
}

type CompactTagRow = readonly (string | number | readonly string[])[];

export interface CompactTagDictionary {
  format: "compact-v1";
  revision: string;
  categories: readonly string[];
  rows: readonly CompactTagRow[];
}

export interface CustomTagOverlay {
  directory: string;
  revision: string;
  entries: CustomTagEntry[];
}

export interface KeywordRequest {
  query: string;
  limit?: number;
  categories?: TagCategory[];
}

export interface TagCandidate {
  id: string;
  canonical: string;
  displayText: string;
  translation?: string;
  wiki?: string;
  category: TagCategory;
  count: number;
  aliases: string[];
  aliasFrom?: string;
  score?: number;
}

export interface SpellcheckHit {
  key: string;
  known: boolean;
  canonical?: string;
  translation: string | null;
  category?: TagCategory;
  suggestions: string[];
}
