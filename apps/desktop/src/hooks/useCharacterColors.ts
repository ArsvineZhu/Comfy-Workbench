import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { workbenchApi } from "@/api/http";
import { hubQueries } from "@/api/hubQueries";
import { errorMessage } from "@/lib/utils";

export function useCharacterColors(sha: string, enabled: boolean) {
  const client = useQueryClient();
  const options = hubQueries.characterColors(sha);
  const cached = useQuery({ ...options, enabled: enabled && Boolean(sha) });
  const [pendingShas, setPendingShas] = useState<Set<string>>(() => new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const pending = useRef(new Map<string, Promise<string[]>>());

  const extract = async (reuseCached = false) => {
    if (!sha) return;
    const existing = pending.current.get(sha);
    if (existing) return existing;
    setPendingShas((current) => new Set(current).add(sha));
    setErrors((current) => {
      const next = { ...current };
      delete next[sha];
      return next;
    });
    const operation = (async () => {
      const result = await workbenchApi.vision.extractCharacterColors(sha, reuseCached);
      await client.cancelQueries({ queryKey: options.queryKey });
      client.setQueryData(options.queryKey, result);
      return result.colors;
    })();
    pending.current.set(sha, operation);
    try {
      return await operation;
    } catch (error) {
      setErrors((current) => ({ ...current, [sha]: errorMessage(error) }));
      throw error;
    } finally {
      pending.current.delete(sha);
      setPendingShas((current) => {
        const next = new Set(current);
        next.delete(sha);
        return next;
      });
    }
  };

  return { cached, colors: cached.data?.colors ?? null, extracting: pendingShas.has(sha), error: errors[sha] ?? "", extract };
}
