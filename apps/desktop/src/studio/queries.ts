import { infiniteQueryOptions, queryOptions, skipToken } from "@tanstack/react-query";
import { studioApi } from "@/studio/api";
import type { StudioMediaItem } from "@/studio/contracts/media";
import { mediaItemId, mediaItemPath, mediaItemScope } from "@/studio/lib/media";
import { studioKeys } from "@/studio/queryKeys";

const models = ["studio", "models"] as const;
export const GALLERY_PAGE_SIZE = 80;

export const studioQueries = {
  batches: () => queryOptions({
    queryKey: studioKeys.batches,
    queryFn: ({ signal }) => studioApi.listBatches(signal),
    staleTime: 0,
  }),
  lintRules: () => queryOptions({ queryKey: ["studio", "lint-rules"], queryFn: studioApi.getLintRules }),
  llmSettings: () => queryOptions({ queryKey: ["studio", "llm-settings"], queryFn: studioApi.getLlmSettings }),
  preset: (id: string) => queryOptions({
    queryKey: ["studio", "preset", id],
    queryFn: () => studioApi.getPreset(id),
    staleTime: 60_000,
  }),
  workflows: () => queryOptions({
    queryKey: ["studio", "workflows"],
    queryFn: () => studioApi.listWorkflows(),
    staleTime: 60_000,
  }),
  workflowSchema: (name: string, instanceUrl = "") => queryOptions({
    queryKey: ["studio", "workflow-schema", instanceUrl, name],
    queryFn: () => studioApi.getWorkflowSchema(name, instanceUrl),
    staleTime: 60_000,
  }),
  models: (kind: "lora" | "checkpoint", instanceUrl = "") => queryOptions({
    queryKey: [...models, instanceUrl, kind],
    queryFn: () => studioApi.listModels(kind, "", false, instanceUrl),
  }),
  recentReferences: (scope: "output" | "input", source: "stored" | "remote", limit: number, instanceUrl = "") => queryOptions({
    queryKey: [...studioKeys.media(scope), "recent", source, limit, instanceUrl],
    queryFn: () => studioApi.listRecentReferenceImages(scope, source, limit, instanceUrl),
    staleTime: 5_000,
  }),
  gallery: (scope: "output" | "input", search: string, instanceUrl: string, source: "all" | "stored" | "remote" = "all") => infiniteQueryOptions({
    queryKey: [...studioKeys.media(scope), "gallery", instanceUrl, search, source],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => studioApi.listGalleryImages(scope, search, pageParam, GALLERY_PAGE_SIZE, { signal, source, instance: instanceUrl }),
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.offset + lastPage.limit : undefined),
  }),
  metadata: (item: StudioMediaItem | null, instanceUrl: string) => queryOptions({
    queryKey: ["studio", "metadata", item?.source === "remote" ? instanceUrl : "", item ? mediaItemId(item) : "", item?.updatedAt, item?.sha256],
    queryFn: item
      ? ({ signal }) => studioApi.getImageMetadata(mediaItemScope(item), mediaItemPath(item), {
        sha256: item.sha256,
        instance: item.source === "remote" ? instanceUrl || undefined : undefined,
        signal,
      })
      : skipToken,
  }),
};
