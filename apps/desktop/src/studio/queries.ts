import { queryOptions, skipToken } from "@tanstack/react-query";
import { workbenchApi } from "@/api/http";
import {
  GALLERY_PAGE_SIZE,
  mediaItemId,
  mediaItemPath,
  mediaItemScope,
  mediaQueries,
  studioKeys,
  type StudioMediaItem,
} from "@/api/media";

const models = ["studio", "models"] as const;
export { GALLERY_PAGE_SIZE };

export const studioQueries = {
  collections: () => queryOptions({
    queryKey: studioKeys.collections,
    queryFn: ({ signal }) => workbenchApi.workflows.listCollections(signal),
  }),
  batches: () => queryOptions({
    queryKey: studioKeys.batches,
    queryFn: ({ signal }) => workbenchApi.generation.listBatches(signal),
    staleTime: 0,
  }),
  lintRules: () => queryOptions({
    queryKey: ["studio", "lint-rules"],
    queryFn: ({ signal }) => workbenchApi.dictionary.getLintRules(signal),
  }),
  llmSettings: () => queryOptions({
    queryKey: ["studio", "llm-settings"],
    queryFn: ({ signal }) => workbenchApi.studioIntelligence.getLlmSettings(signal),
  }),
  preset: (id: string) => queryOptions({
    queryKey: ["studio", "preset", id],
    queryFn: ({ signal }) => workbenchApi.workflows.getPreset(id, signal),
    staleTime: 60_000,
  }),
  workflows: () => queryOptions({
    queryKey: ["studio", "workflows"],
    queryFn: ({ signal }) => workbenchApi.workflows.listWorkflows(signal),
    staleTime: 60_000,
  }),
  workflowSchema: (name: string, instanceUrl = "") => queryOptions({
    queryKey: ["studio", "workflow-schema", instanceUrl, name],
    queryFn: ({ signal }) => workbenchApi.workflows.getWorkflowSchema(name, instanceUrl || undefined, signal),
    staleTime: 60_000,
  }),
  models: (kind: "lora" | "checkpoint", instanceUrl = "") => queryOptions({
    queryKey: [...models, instanceUrl, kind],
    queryFn: ({ signal }) => workbenchApi.studioMedia.listModels({ kind, q: "", refresh: false, instance: instanceUrl }, signal),
  }),
  recentReferences: mediaQueries.recentReferences,
  gallery: mediaQueries.gallery,
  metadata: (item: StudioMediaItem | null, instanceUrl: string) => queryOptions({
    queryKey: ["studio", "metadata", item?.source === "remote" ? instanceUrl : "", item ? mediaItemId(item) : "", item?.updatedAt, item?.sha256],
    queryFn: item
      ? ({ signal }) => workbenchApi.studioMedia.getMetadata(
        {
          scope: mediaItemScope(item),
          path: mediaItemPath(item),
          sha256: item.sha256,
          instance: item.source === "remote" ? instanceUrl || undefined : undefined,
        },
        signal,
      )
      : skipToken,
  }),
};
