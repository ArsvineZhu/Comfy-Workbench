import { queryOptions } from "@tanstack/react-query";
import { computeApi } from "./compute";
import { historyApi } from "./history";
import { loraApi } from "./lora";
import { visionApi } from "./vision";

export const hubKeys = {
  runs: ["history", "runs"] as const,
  assets: ["vision", "assets"] as const,
  storedAssets: ["vision", "stored-assets"] as const,
  loraProject: (name: string) => ["lora", "project", name] as const,
};

export const hubQueries = {
  runs: (limit: number) => queryOptions({
    queryKey: [...hubKeys.runs, limit],
    queryFn: () => historyApi.listRuns(limit),
  }),
  assets: () => queryOptions({ queryKey: hubKeys.assets, queryFn: visionApi.listAssets }),
  storedAssets: () => queryOptions({ queryKey: hubKeys.storedAssets, queryFn: visionApi.listStoredAssets, staleTime: 15_000 }),
  asset: (sha: string) => queryOptions({
    queryKey: ["vision", "asset", sha],
    queryFn: () => visionApi.getAssetDetail(sha),
  }),
  characterColors: (sha: string) => queryOptions({
    queryKey: ["vision", "character-colors", sha],
    queryFn: () => visionApi.getCharacterColors(sha),
  }),
  loraProjects: () => queryOptions({ queryKey: ["lora", "projects"], queryFn: loraApi.listProjects }),
  loraBaseModels: () => queryOptions({ queryKey: ["lora", "base-models"], queryFn: loraApi.listBaseModels }),
  loraProject: (name: string) => queryOptions({
    queryKey: hubKeys.loraProject(name),
    queryFn: () => loraApi.getProject(name),
  }),
  loraReadiness: (name: string) => queryOptions({
    queryKey: ["lora", "readiness", name],
    queryFn: () => loraApi.getColabReadiness(name),
  }),
  preflight: () => queryOptions({
    queryKey: ["compute", "preflight"],
    queryFn: ({ signal }) => computeApi.getPreflight(signal),
  }),
  computeStatus: () => queryOptions({
    queryKey: ["runtime", "compute"],
    queryFn: ({ signal }) => computeApi.getStatus(signal),
    staleTime: 15_000,
  }),
};
