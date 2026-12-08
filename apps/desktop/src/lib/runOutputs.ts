import type { ArchivedRunOutput, RunOutputStage } from "@/api/history";
import { resolveBackendUrl } from "@/api/http";
import { nsfwCheckForAsset, nsfwCheckForAssetPixels } from "@/lib/nsfw";
import { formatBytes } from "@/lib/utils";

const OUTPUT_ORDER: Record<RunOutputStage, number> = { final: 0, base: 1, saved: 2, pose: 3, wash: 4, refined: 5, preview: 6 };

export function orderedRunOutputs(outputs: ArchivedRunOutput[]): ArchivedRunOutput[] {
  return [...outputs].sort((a, b) => OUTPUT_ORDER[a.stage] - OUTPUT_ORDER[b.stage]);
}

export function isProductOutput(output: ArchivedRunOutput) {
  return output.stage === "final" || output.stage === "base" || output.stage === "saved";
}

export function outputImageUrl(output: ArchivedRunOutput) {
  const url = output.localImageUrl ?? output.localThumbUrl ?? null;
  return url ? resolveBackendUrl(url) : null;
}

export function outputThumbUrl(output: ArchivedRunOutput) {
  const url = output.localThumbUrl ?? output.localImageUrl ?? null;
  return url ? resolveBackendUrl(url) : null;
}

export function outputProtection(output: ArchivedRunOutput, prompt: string | undefined) {
  if (output.stage === "pose") {
    const check = output.localSha256 ? nsfwCheckForAssetPixels(output.localSha256) : undefined;
    return { check, nsfwKey: check?.id };
  }
  const check = output.localSha256 ? nsfwCheckForAsset(output.localSha256, prompt) : undefined;
  return { check, nsfwKey: check?.id, knownVerdict: output.nsfw, promptHint: prompt };
}

export function outputDimensions(output: ArchivedRunOutput) {
  return [
    output.width && output.height ? `${output.width} × ${output.height}` : null,
    output.sizeBytes ? formatBytes(output.sizeBytes) : null,
  ].filter(Boolean).join(" · ");
}
