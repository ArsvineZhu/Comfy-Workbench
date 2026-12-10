import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { TagTranslationEntry } from "@/api/vision";
import {
  getCachedDictionaryEntry,
  lookupDictionaryTags,
  subscribeDictionaryCache,
} from "@/lib/dictionary";
import { toDisplayTag } from "@/lib/tagNormalize";

const TagTranslationDisplayContext = createContext<boolean>(true);

export function TagTranslationDisplayProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: ReactNode;
}) {
  return createElement(TagTranslationDisplayContext.Provider, { value: enabled }, children);
}

export function useShowTagTranslations(): boolean {
  return useContext(TagTranslationDisplayContext);
}

export function useTagTranslations(
  tags: readonly string[],
  enabled = true,
): (tag: string) => TagTranslationEntry | undefined {
  const showZh = useShowTagTranslations();
  const [, setVersion] = useState(0);

  const uniqueKeys = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of tags) {
      const key = toDisplayTag(raw);
      if (key && !seen.has(key)) {
        seen.add(key);
        out.push(key);
      }
    }
    return out;
  }, [tags]);

  const keysSignature = uniqueKeys.join("\u0001");

  useEffect(() => {
    if (!enabled || uniqueKeys.length === 0) {
      return;
    }
    const unsubscribe = subscribeDictionaryCache(() => {
      setVersion((v) => v + 1);
    });
    const missing = uniqueKeys.filter((key) => !getCachedDictionaryEntry(key));
    if (missing.length > 0) {
      void lookupDictionaryTags(missing, { deduplicateInFlight: true }).catch(() => {
        // Leave uncached so subsequent retries can succeed when backend recovers.
      });
    }
    return unsubscribe;
  }, [enabled, keysSignature, uniqueKeys]);

  return useCallback(
    (tag: string) => {
      const entry = getCachedDictionaryEntry(tag);
      if (!entry) {
        return undefined;
      }
      return {
        chinese: showZh ? entry.chinese : "",
        isNsfw: entry.isNsfw,
        group: entry.group,
      };
    },
    [showZh],
  );
}
