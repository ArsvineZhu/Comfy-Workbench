import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { WatermarkCandidateDto, WatermarkRegionRect } from "@comfy-workbench/protocol";
import { workbenchApi } from "@/api/http";
import { hubKeys, hubQueries } from "@/api/hubQueries";
import { useI18n } from "@/i18n";
import { errorMessage } from "@/lib/utils";

function overlaps(a: WatermarkRegionRect, b: WatermarkRegionRect): boolean {
  const area = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return area / (a.w * a.h + b.w * b.h - area) >= 0.45;
}

function uncoveredCandidates(candidates: WatermarkCandidateDto[], rects: WatermarkRegionRect[], minConfidence: number) {
  return candidates.filter((candidate) => candidate.confidence >= minConfidence &&
    !rects.some((region) => overlaps(candidate, region)));
}

export function useWatermarkRegions({ sha256, draft, onChange, minConfidence = 0.25, enabled = true }: {
  sha256: string;
  draft?: WatermarkRegionRect[];
  onChange: (next: WatermarkRegionRect[]) => void;
  minConfidence?: number;
  enabled?: boolean;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const queryKey = hubKeys.watermarks(sha256);
  const cached = useQuery({ ...hubQueries.watermarks(sha256), enabled: enabled && Boolean(sha256) });
  const rects = draft ?? cached.data?.maskRects ?? [];
  const rectsRef = useRef(rects);
  const confidenceRef = useRef(minConfidence);
  rectsRef.current = rects;
  confidenceRef.current = minConfidence;
  const [override, setOverride] = useState<{ sha: string; candidates: WatermarkCandidateDto[] } | null>(null);
  const [detectingShas, setDetectingShas] = useState<Set<string>>(() => new Set());
  const pending = useRef(new Map<string, Promise<WatermarkCandidateDto[]>>());
  const [status, setStatus] = useState<{ sha: string; text: string } | null>(null);
  const allCandidates = override?.sha === sha256 ? override.candidates : cached.data?.candidates ?? [];
  const candidates = uncoveredCandidates(allCandidates, rects, minConfidence);

  const detect = async () => {
    if (!sha256) return [];
    const existing = pending.current.get(sha256);
    if (existing) return existing;
    setDetectingShas((current) => new Set(current).add(sha256));
    setStatus(null);
    const operation = (async () => {
      const result = await workbenchApi.vision.detectWatermarks(sha256);
      setOverride({ sha: sha256, candidates: result.candidates });
      queryClient.setQueryData(queryKey, (current: typeof cached.data) => current ? { ...current, candidates: result.candidates } : current);
      void queryClient.invalidateQueries({ queryKey: hubKeys.loraProjectPrefix });
      if (!result.candidates.length) setStatus({ sha: sha256, text: t("vision.watermark.none") });
      return result.candidates;
    })();
    pending.current.set(sha256, operation);
    try {
      return await operation;
    } catch (error) {
      setStatus({ sha: sha256, text: errorMessage(error) });
      throw error;
    } finally {
      pending.current.delete(sha256);
      setDetectingShas((current) => {
        const next = new Set(current);
        next.delete(sha256);
        return next;
      });
    }
  };

  const accept = (selected: WatermarkCandidateDto[]) => {
    const accepted = selected.slice(0, Math.max(0, 32 - rects.length));
    const additions = accepted.map(({ x, y, w, h }) => ({ x, y, w, h }));
    if (additions.length) onChange([...rects, ...additions]);
  };

  const dismiss = async () => {
    try {
      await workbenchApi.vision.dismissWatermarkSuggestions(sha256);
      setOverride({ sha: sha256, candidates: [] });
      queryClient.setQueryData(queryKey, (current: typeof cached.data) => current ? { ...current, candidates: null } : current);
      void queryClient.invalidateQueries({ queryKey: hubKeys.loraProjectPrefix });
    } catch (error) {
      setStatus({ sha: sha256, text: errorMessage(error) });
    }
  };

  return { cached, rects, candidates, detecting: detectingShas.has(sha256), status: status?.sha === sha256 ? status.text : "",
    detect, accept, dismiss, onChange,
    uncovered: (items: WatermarkCandidateDto[]) => uncoveredCandidates(items, rectsRef.current, confidenceRef.current) };
}

export type WatermarkRegions = ReturnType<typeof useWatermarkRegions>;
