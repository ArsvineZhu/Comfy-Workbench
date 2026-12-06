import { studioApi } from "@/studio/api";
import type { GalleryItem, StagedInputResponse } from "@/studio/contracts/media";
import type { VisionSource } from "@/api/vision";

export function galleryVisionSource(item: GalleryItem): VisionSource {
  return item.localSha256
    ? { sha256: item.localSha256 }
    : { scope: item.scope, path: item.relativePath, ...(item.remote?.instance ? { instance: item.remote.instance } : {}) };
}

export async function stageGalleryItem(item: GalleryItem): Promise<StagedInputResponse> {
  if (item.localSha256) {
    return studioApi.stageAssetToInput(item.localSha256, item.filename);
  }
  return studioApi.stageOutputToInput(item.scope, item.relativePath, item.remote?.instance);
}
