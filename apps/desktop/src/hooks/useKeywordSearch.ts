import { useEffect, useState } from "react";
import type { TagCategory } from "@/studio/contracts/intelligence";
import { searchKeywords } from "@/studio/integrations/keyword/keywordClient";
import type { TagCandidate } from "@/studio/integrations/keyword/keywordTypes";

interface UseKeywordSearchOptions {
  enabled?: boolean;
  limit?: number;
  debounceMs?: number;
  categories?: TagCategory[];
}

export function useKeywordSearch(
  rawQuery: string,
  { enabled = true, limit = 16, debounceMs = 90, categories }: UseKeywordSearchOptions = {},
): TagCandidate[] {
  const [hits, setHits] = useState<TagCandidate[]>([]);
  const categoryKey = categories?.join(",") ?? "";

  useEffect(() => {
    const clean = rawQuery.trim();
    if (!enabled || !clean) {
      setHits([]);
      return;
    }
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => {
      void searchKeywords(
        {
          query: clean,
          limit,
          categories: categoryKey ? (categoryKey.split(",") as TagCategory[]) : undefined,
        },
        ctrl.signal,
      )
        .then((items) => {
          if (!ctrl.signal.aborted) {
            setHits(items);
          }
        })
        .catch(() => {
          if (!ctrl.signal.aborted) {
            setHits([]);
          }
        });
    }, debounceMs);

    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [categoryKey, debounceMs, enabled, limit, rawQuery]);

  return hits;
}
