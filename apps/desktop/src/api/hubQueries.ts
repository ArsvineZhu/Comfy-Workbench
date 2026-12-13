import { queryOptions } from "@tanstack/react-query";
import { workbenchApi } from "./http";
import { fetchAssetDetail } from "./vision";

export const runtimeKeys = {
  system: ["runtime", "system"] as const,
  instances: ["runtime", "instances"] as const,
  jobs: ["runtime", "jobs"] as const,
  localModels: ["runtime", "local-models"] as const,
  compute: ["runtime", "instances"] as const,
};

export const hubKeys = {
  runs: ["history", "runs"] as const,
  assets: ["vision", "assets"] as const,
  storedAssets: ["vision", "stored-assets"] as const,
  watermarksPrefix: ["vision", "watermarks"] as const,
  watermarks: (sha: string) => ["vision", "watermarks", sha] as const,
  loraProjectPrefix: ["lora", "project"] as const,
  loraProject: (name: string) => ["lora", "project", name] as const,
};

export const hubQueries = {
  runs: (limit: number) => queryOptions({
    queryKey: [...hubKeys.runs, limit],
    queryFn: () => workbenchApi.generation.listRunsDetail(limit),
  }),
  assets: () => queryOptions({
    queryKey: hubKeys.assets,
    queryFn: ({ signal }) => workbenchApi.vision.listWorkspace(signal),
  }),
  storedAssets: () => queryOptions({
    queryKey: hubKeys.storedAssets,
    queryFn: ({ signal }) => workbenchApi.assets.listAssets(500, signal),
    staleTime: 15_000,
  }),
  asset: (sha: string) => queryOptions({
    queryKey: ["vision", "asset", sha],
    queryFn: () => fetchAssetDetail(sha),
  }),
  watermarks: (sha: string) => queryOptions({
    queryKey: hubKeys.watermarks(sha),
    queryFn: ({ signal }) => workbenchApi.vision.getWatermarks(sha, signal),
  }),
  characterColors: (sha: string) => queryOptions({
    queryKey: ["vision", "character-colors", sha],
    queryFn: ({ signal }) => workbenchApi.vision.getCharacterColors(sha, signal),
  }),
  loraProjects: () => queryOptions({
    queryKey: ["lora", "projects"],
    queryFn: ({ signal }) => workbenchApi.training.listProjects(signal),
  }),
  loraBaseModels: () => queryOptions({
    queryKey: ["lora", "base-models"],
    queryFn: ({ signal }) => workbenchApi.training.listBaseModels(signal),
  }),
  loraProject: (name: string) => queryOptions({
    queryKey: hubKeys.loraProject(name),
    queryFn: ({ signal }) => workbenchApi.training.getProject(name, signal),
  }),
  loraReadiness: (name: string) => queryOptions({
    queryKey: ["lora", "readiness", name],
    queryFn: ({ signal }) => workbenchApi.training.getColabReadiness(name, undefined, signal),
  }),
  preflight: () => queryOptions({
    queryKey: ["compute", "preflight"],
    queryFn: ({ signal }) => workbenchApi.compute.preflight(signal),
  }),
  computeStatus: () => queryOptions({
    queryKey: runtimeKeys.instances,
    queryFn: ({ signal }) => workbenchApi.compute.status(signal),
    staleTime: 10_000,
  }),
};
