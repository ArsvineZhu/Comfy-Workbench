import type { TagCategory } from "@/studio/contracts/intelligence";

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
