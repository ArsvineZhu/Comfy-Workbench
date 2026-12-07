import { infiniteQueryOptions, queryOptions, skipToken } from "@tanstack/react-query";
import { studioApi } from "@/studio/api";
import type { GalleryItem } from "@/studio/contracts/media";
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
  recentReferences: (scope: GalleryItem["scope"], source: "stored" | "remote", limit: number, instanceUrl = "") => queryOptions({
    queryKey: [...studioKeys.media(scope), "recent", source, limit, instanceUrl],
    queryFn: () => studioApi.listRecentReferenceImages(scope, source, limit, instanceUrl),
    staleTime: 5_000,
  }),
  gallery: (scope: GalleryItem["scope"], search: string, instanceUrl: string, source: "all" | "stored" | "remote" = "all") => infiniteQueryOptions({
    queryKey: [...studioKeys.media(scope), "gallery", instanceUrl, search, source],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => studioApi.listGalleryImages(scope, search, pageParam, GALLERY_PAGE_SIZE, { signal, source, instance: instanceUrl }),
    getNextPageParam: (lastPage) => lastPage.nextOffset,
  }),
  metadata: (item: GalleryItem | null, instanceUrl: string) => queryOptions({
    queryKey: ["studio", "metadata", item?.source === "remote" ? instanceUrl : "", item?.id, item?.modifiedAt, item?.localSha256],
    queryFn: item
      ? ({ signal }) => studioApi.getImageMetadata(item.scope, item.relativePath, {
        sha256: item.localSha256,
        instance: item.remote?.instance,
        signal,
      })
      : skipToken,
  }),
};
