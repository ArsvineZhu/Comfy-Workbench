import { studioApi } from "@/studio/api";
import type { GalleryItem, StagedInputResponse } from "@/studio/contracts/media";

export async function stageGalleryItem(item: GalleryItem): Promise<StagedInputResponse> {
  if (item.localSha256) {
    return studioApi.stageAssetToInput(item.localSha256, item.filename);
  }
  return studioApi.stageOutputToInput(item.scope, item.relativePath);
}
