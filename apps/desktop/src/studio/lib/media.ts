import type { StageOutputResponse, StudioMediaItem, UploadMediaResponse } from "@comfy-workbench/protocol";
import type { VisionSource } from "@/api/vision";
import { nsfwCheckForAsset, nsfwCheckForStudioMedia, type NsfwVerdict } from "@/lib/nsfw";
import { studioApi } from "@/studio/api";

export function mediaItemId(item: StudioMediaItem): string {
  return item.sha256 ?? item.path ?? item.name;
}

export function mediaItemScope(item: StudioMediaItem): "output" | "input" {
  return item.scope === "input" ? "input" : "output";
}

export function mediaItemPath(item: StudioMediaItem): string {
  return item.path ?? item.name;
}

export function mediaItemKnownVerdict(item: StudioMediaItem): NsfwVerdict | null {
  return item.isNsfw
    ? { isNsfw: true, level: "explicit", score: 1, source: "server" }
    : null;
}

export function stagedWidgetValue(
  res: Pick<StageOutputResponse | UploadMediaResponse, "name" | "subfolder" | "sha256">,
): string {
  const filename = res.name ?? (res.sha256 ? `${res.sha256.slice(0, 12)}.png` : "");
  const subfolder = (res.subfolder ?? "").replace(/^\/+|\/+$/g, "");
  return subfolder ? `${subfolder}/${filename}` : filename;
}

export function galleryImageCheck(item: StudioMediaItem) {
  if (item.sha256) {
    return nsfwCheckForAsset(item.sha256);
  }
  return nsfwCheckForStudioMedia(mediaItemScope(item), mediaItemPath(item));
}

export function galleryVisionSource(item: StudioMediaItem, instance?: string): VisionSource {
  if (item.sha256) {
    return { sha256: item.sha256 };
  }
  return {
    scope: mediaItemScope(item),
    path: mediaItemPath(item),
    ...(item.source === "remote" && instance ? { instance } : {}),
  };
}

export async function stageGalleryItem(
  item: StudioMediaItem,
  instance?: string,
  targetInstance?: string,
): Promise<StageOutputResponse> {
  if (item.sha256) {
    return studioApi.stageAssetToInput(item.sha256, targetInstance);
  }
  return studioApi.stageOutputToInput(
    mediaItemScope(item),
    mediaItemPath(item),
    item.source === "remote" ? instance : undefined,
    targetInstance,
  );
}

export function parseA1111Parameters(raw?: string): {
  positive: string;
  negative: string;
  parameters: Record<string, string | number | boolean>;
} {
  if (!raw?.trim()) {
    return { positive: "", negative: "", parameters: {} };
  }
  const negMarker = "\nNegative prompt:";
  const negIdx = raw.indexOf(negMarker);
  let positive = raw;
  let rest = "";
  if (negIdx >= 0) {
    positive = raw.slice(0, negIdx).trim();
    rest = raw.slice(negIdx + negMarker.length).trim();
  }
  let negative = "";
  let paramsLine = "";
  if (rest) {
    const lines = rest.split("\n");
    const last = lines[lines.length - 1] ?? "";
    if (/^[A-Za-z][A-Za-z0-9 _-]+:\s*/.test(last)) {
      paramsLine = last;
      negative = lines.slice(0, -1).join("\n").trim();
    } else {
      negative = rest;
    }
  }
  const parameters: Record<string, string | number | boolean> = {};
  if (paramsLine) {
    for (const part of paramsLine.split(",")) {
      const idx = part.indexOf(":");
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (!k || !v) continue;
      const num = Number(v);
      parameters[k] = Number.isFinite(num) && v !== "" ? num : v === "True" ? true : v === "False" ? false : v;
    }
  }
  return { positive, negative, parameters };
}
