import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { hubQueries } from "@/api/hubQueries";
import { visionApi } from "@/api/vision";

export function useCharacterColors(sha: string, enabled: boolean) {
  const client = useQueryClient();
  const options = hubQueries.characterColors(sha);
  const cached = useQuery({ ...options, enabled: enabled && Boolean(sha) });
  const [pendingShas, setPendingShas] = useState<Set<string>>(() => new Set());
  const pending = useRef(new Map<string, Promise<string[]>>());

  const extract = async () => {
    if (!sha) return;
    const existing = pending.current.get(sha);
    if (existing) return existing;
    setPendingShas((current) => new Set(current).add(sha));
    const operation = (async () => {
      const result = await visionApi.extractCharacterColors(sha);
      await client.cancelQueries({ queryKey: options.queryKey });
      client.setQueryData(options.queryKey, result);
      return result.colors;
    })();
    pending.current.set(sha, operation);
    try {
      return await operation;
    } finally {
      pending.current.delete(sha);
      setPendingShas((current) => {
        const next = new Set(current);
        next.delete(sha);
        return next;
      });
    }
  };

  return { cached, colors: cached.data?.colors ?? null, extracting: pendingShas.has(sha), extract };
}
