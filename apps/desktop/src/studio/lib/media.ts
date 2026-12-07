import { studioApi } from "@/studio/api";
import type { GalleryItem, StagedInputResponse } from "@/studio/contracts/media";
import type { VisionSource } from "@/api/vision";
import { nsfwCheckForAssetPixels, nsfwCheckForStudioMedia } from "@/lib/nsfw";

export function galleryImageCheck(item: GalleryItem) {
  return item.stage === "pose" && item.localSha256
    ? nsfwCheckForAssetPixels(item.localSha256)
    : nsfwCheckForStudioMedia(item.scope, item.relativePath, item.localSha256, item.remote);
}

export function galleryVisionSource(item: GalleryItem): VisionSource {
  return item.localSha256
    ? { sha256: item.localSha256 }
    : { scope: item.scope, path: item.relativePath, ...(item.remote?.instance ? { instance: item.remote.instance } : {}) };
}

export async function stageGalleryItem(item: GalleryItem, targetInstance?: string): Promise<StagedInputResponse> {
  if (item.localSha256) {
    return studioApi.stageAssetToInput(item.localSha256, targetInstance);
  }
  return studioApi.stageOutputToInput(item.scope, item.relativePath, item.remote?.instance, targetInstance);
}
