import { useEffect, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { GalleryItem } from "@/studio/contracts/media";
import { studioQueries } from "@/studio/queries";

export const REFERENCE_GALLERY_LIMIT = 24;

export function useReferenceGallery(open: boolean, scope: GalleryItem["scope"], instanceUrl?: string) {
  const queryClient = useQueryClient();
  const showRemote = scope === "output" && Boolean(instanceUrl);
  const stored = useQuery({
    ...studioQueries.recentReferences(scope, "stored", REFERENCE_GALLERY_LIMIT),
    enabled: open,
  });
  const remote = useQuery({
    ...studioQueries.recentReferences("output", "remote", REFERENCE_GALLERY_LIMIT, instanceUrl),
    enabled: open && showRemote,
  });

  const storedReady = stored.isSuccess;
  useEffect(() => {
    if (open && scope === "output" && storedReady) {
      void queryClient.prefetchQuery(studioQueries.recentReferences("input", "stored", REFERENCE_GALLERY_LIMIT));
    }
  }, [open, queryClient, scope, storedReady]);

  const localItems = stored.data?.items;
  const remoteItems = showRemote ? remote.data?.items : undefined;
  const items = useMemo(() => {
    const seen = new Set(localItems?.map((item) => item.relativePath));
    return [...(localItems ?? []), ...(remoteItems ?? []).filter((item) => !seen.has(item.relativePath))]
      .sort((a, b) => b.modifiedAt - a.modifiedAt)
      .slice(0, REFERENCE_GALLERY_LIMIT);
  }, [localItems, remoteItems]);

  return {
    items,
    loading: items.length === 0 && stored.isLoading,
    loadingRemote: showRemote && remote.isLoading,
    unavailable: stored.isError || (showRemote && remote.isError),
  };
}
