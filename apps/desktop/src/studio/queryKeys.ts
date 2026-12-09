import type { QueryClient } from "@tanstack/react-query";
import { hubKeys } from "@/api/hubQueries";

export const studioKeys = {
  batches: ["studio", "batches"] as const,
  media: (scope: "output" | "input") => ["studio", "media", scope] as const,
};

export async function invalidateStudioMedia(queryClient: QueryClient, scope: "output" | "input") {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: studioKeys.media(scope) }),
    queryClient.invalidateQueries({ queryKey: hubKeys.assets }),
    queryClient.invalidateQueries({ queryKey: hubKeys.storedAssets }),
  ]);
}
