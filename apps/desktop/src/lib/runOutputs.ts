import type { RunOutputDto, RunOutputStage } from "@/api/history";
import { resolveBackendUrl } from "@/api/http";
import { nsfwCheckForAsset, nsfwCheckForAssetPixels } from "@/lib/nsfw";
import { formatBytes } from "@/lib/utils";

const OUTPUT_ORDER: Record<RunOutputStage, number> = {
  final: 0,
  base: 1,
  saved: 2,
  pose: 3,
  wash: 4,
  refined: 5,
  preview: 6,
};

export function normalizeOutputStage(stage: string): RunOutputStage {
  return stage in OUTPUT_ORDER ? (stage as RunOutputStage) : "saved";
}

export function orderedRunOutputs(outputs: RunOutputDto[]): RunOutputDto[] {
  return [...outputs].sort(
    (a, b) => OUTPUT_ORDER[normalizeOutputStage(a.stage)] - OUTPUT_ORDER[normalizeOutputStage(b.stage)],
  );
}

export function isProductOutput(output: RunOutputDto) {
  const stage = normalizeOutputStage(output.stage);
  return stage === "final" || stage === "base" || stage === "saved";
}

export function outputImageUrl(output: RunOutputDto) {
  const url = output.mediaUrl ?? output.thumbUrl ?? null;
  return url ? resolveBackendUrl(url) : null;
}

export function outputThumbUrl(output: RunOutputDto) {
  const url = output.thumbUrl ?? output.mediaUrl ?? null;
  return url ? resolveBackendUrl(url) : null;
}

export function outputProtection(output: RunOutputDto, prompt: string | undefined) {
  const sha = output.assetSha256;
  if (output.stage === "pose") {
    const check = sha ? nsfwCheckForAssetPixels(sha) : undefined;
    return { check, nsfwKey: check?.id };
  }
  const check = sha ? nsfwCheckForAsset(sha, prompt) : undefined;
  return { check, nsfwKey: check?.id, knownVerdict: output.nsfw ?? null, promptHint: prompt };
}

export function outputDimensions(output: RunOutputDto) {
  return [
    output.width && output.height ? `${output.width} × ${output.height}` : null,
    output.sizeBytes ? formatBytes(output.sizeBytes) : null,
  ].filter(Boolean).join(" · ");
}
