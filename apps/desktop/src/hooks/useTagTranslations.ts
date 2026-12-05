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
import { type TagTranslationEntry, visionApi } from "@/api/vision";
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

const TRANSLATION_CACHE = new Map<string, TagTranslationEntry>();
const IN_FLIGHT_KEYS = new Set<string>();
const CACHE_LISTENERS = new Set<() => void>();

function notifyListeners(): void {
  for (const fn of CACHE_LISTENERS) {
    fn();
  }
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
    const listener = () => {
      setVersion((v) => v + 1);
    };
    const hasPending = uniqueKeys.some((key) => !TRANSLATION_CACHE.has(key));
    if (hasPending) {
      CACHE_LISTENERS.add(listener);
    }

    const missing = uniqueKeys.filter((key) => !TRANSLATION_CACHE.has(key) && !IN_FLIGHT_KEYS.has(key));
    if (missing.length > 0) {
      for (const key of missing) {
        IN_FLIGHT_KEYS.add(key);
      }
      visionApi
        .translateTags(missing)
        .then((res) => {
          for (const key of missing) {
            const entry = res.translations[key] ?? { chinese: "", isNsfw: false, group: "other" };
            TRANSLATION_CACHE.set(key, entry);
          }
          notifyListeners();
        })
        .catch(() => {
          // Leave uncached so subsequent retries can succeed when backend recovers.
        })
        .finally(() => {
          for (const key of missing) {
            IN_FLIGHT_KEYS.delete(key);
          }
        });
    }

    return () => {
      CACHE_LISTENERS.delete(listener);
    };
  }, [enabled, keysSignature, uniqueKeys]);

  return useCallback(
    (tag: string) => {
      const entry = TRANSLATION_CACHE.get(toDisplayTag(tag));
      if (!entry || showZh) {
        return entry;
      }
      return { ...entry, chinese: "" };
    },
    [showZh],
  );
}
