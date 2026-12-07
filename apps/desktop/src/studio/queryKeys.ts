import type { QueryClient } from "@tanstack/react-query";
import { hubKeys } from "@/api/hubQueries";
import type { GalleryItem } from "@/studio/contracts/media";

export const studioKeys = {
  batches: ["studio", "batches"] as const,
  media: (scope: GalleryItem["scope"]) => ["studio", "media", scope] as const,
};

export async function invalidateStudioMedia(queryClient: QueryClient, scope: GalleryItem["scope"]) {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: studioKeys.media(scope) }),
    queryClient.invalidateQueries({ queryKey: hubKeys.assets }),
    queryClient.invalidateQueries({ queryKey: hubKeys.storedAssets }),
  ]);
}
