import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "@/api/client";
import type { TagTranslationEntry } from "@/api/types";

const TRANSLATION_CACHE = new Map<string, TagTranslationEntry>();
const IN_FLIGHT_KEYS = new Set<string>();

function normalizeTagKey(raw: string): string {
  return raw.trim().toLowerCase();
}

export function useTagTranslations(
  tags: readonly string[],
  enabled = true,
): (tag: string) => TagTranslationEntry | undefined {
  const [, setVersion] = useState(0);

  const uniqueKeys = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of tags) {
      const key = normalizeTagKey(raw);
      if (key && !seen.has(key)) {
        seen.add(key);
        out.push(key);
      }
    }
    return out;
  }, [tags]);

  useEffect(() => {
    if (!enabled || uniqueKeys.length === 0) {
      return;
    }
    const missing = uniqueKeys.filter((key) => !TRANSLATION_CACHE.has(key) && !IN_FLIGHT_KEYS.has(key));
    if (missing.length === 0) {
      return;
    }
    for (const key of missing) {
      IN_FLIGHT_KEYS.add(key);
    }
    let cancelled = false;
    api
      .translateTags(missing)
      .then((res) => {
        for (const key of missing) {
          const entry = res.translations[key] ?? { chinese: "", isNsfw: false };
          TRANSLATION_CACHE.set(key, entry);
        }
        if (!cancelled) {
          setVersion((v) => v + 1);
        }
      })
      .catch(() => {
        // Leave uncached so subsequent retries can succeed when backend recovers.
      })
      .finally(() => {
        for (const key of missing) {
          IN_FLIGHT_KEYS.delete(key);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, uniqueKeys]);

  return useCallback((tag: string) => TRANSLATION_CACHE.get(normalizeTagKey(tag)), []);
}
