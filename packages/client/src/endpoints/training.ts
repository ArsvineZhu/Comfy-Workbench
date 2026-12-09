import type {
  ColabReadinessReport,
  ColorCalibrationWorkspace,
  DatasetAuditReport,
  JobSnapshot,
  JsonValue,
  LoraPreset,
  LoraProjectDetail,
  LoraProjectSummary,
  PredictionType,
  TrainingPlanConfig,
  WatermarkRegionRect,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export interface CreateLoraProjectPayload {
  name: string;
  preset: LoraPreset;
  baseModel: string;
  predictionType?: PredictionType;
  triggerWord?: string;
}

export interface UpdateLoraProjectItemPayload {
  groupFolder?: string;
  captionOverride?: string | null;
  excluded?: boolean;
  maskRects?: WatermarkRegionRect[] | null;
}

export interface UpsertLoraProjectItemResponse {
  updated: boolean;
  project: string;
  sha256: string;
}

export interface PrepareLoraProjectSummary {
  preparedCount: number;
  skippedExcluded: number;
  skippedCorrupt: number;
  downscaledCount: number;
  maskedCount: number;
  hasAlphaMasks: boolean;
  datasetDir: string;
  manifestPath: string;
}

export function createTrainingEndpoints(client: WorkbenchClient) {
  return {
    listBaseModels(signal?: AbortSignal): Promise<JsonValue> {
      return client.get<JsonValue>("/api/lora/base-models", { signal });
    },

    listProjects(signal?: AbortSignal): Promise<LoraProjectSummary[]> {
      return client.get<LoraProjectSummary[]>("/api/lora/projects", { signal });
    },

    createProject(
      payload: CreateLoraProjectPayload,
      signal?: AbortSignal,
    ): Promise<LoraProjectSummary> {
      return client.post<LoraProjectSummary>("/api/lora/projects", payload, { signal });
    },

    getProject(name: string, signal?: AbortSignal): Promise<LoraProjectDetail> {
      return client.get<LoraProjectDetail>(`/api/lora/projects/${encodeURIComponent(name)}`, {
        signal,
      });
    },

    patchProject(name: string, patch: JsonValue, signal?: AbortSignal): Promise<LoraProjectDetail> {
      return client.patch<LoraProjectDetail>(
        `/api/lora/projects/${encodeURIComponent(name)}`,
        patch,
        { signal },
      );
    },

    updateProjectItem(
      name: string,
      sha256: string,
      payload: UpdateLoraProjectItemPayload,
      signal?: AbortSignal,
    ): Promise<UpsertLoraProjectItemResponse> {
      return client.put<UpsertLoraProjectItemResponse>(
        `/api/lora/projects/${encodeURIComponent(name)}/items/${encodeURIComponent(sha256)}`,
        payload,
        { signal },
      );
    },

    deleteItems(
      name: string,
      sha256s: string[],
      signal?: AbortSignal,
    ): Promise<{ ok: boolean; deletedCount: number; remainingCount: number }> {
      return client.post<{ ok: boolean; deletedCount: number; remainingCount: number }>(
        `/api/lora/projects/${encodeURIComponent(name)}/delete-items`,
        { sha256s },
        { signal },
      );
    },

    batchTags(
      name: string,
      payload: { sha256s: string[]; addTags?: string[]; removeTags?: string[] },
      signal?: AbortSignal,
    ): Promise<{ ok: boolean; updatedCount: number }> {
      return client.post<{ ok: boolean; updatedCount: number }>(
        `/api/lora/projects/${encodeURIComponent(name)}/batch-tags`,
        payload,
        { signal },
      );
    },

    tagProject(
      name: string,
      payload?: { force?: boolean; visionCompute?: string; preferCloud?: boolean },
      signal?: AbortSignal,
    ): Promise<{ newlyTagged: number; cachedHits: number; failed: number }> {
      return client.post<{ newlyTagged: number; cachedHits: number; failed: number }>(
        `/api/lora/projects/${encodeURIComponent(name)}/tag`,
        payload ?? {},
        { signal },
      );
    },

    auditProject(name: string, signal?: AbortSignal): Promise<DatasetAuditReport> {
      return client.post<DatasetAuditReport>(
        `/api/lora/projects/${encodeURIComponent(name)}/audit`,
        undefined,
        { signal },
      );
    },

    prepareProject(name: string, signal?: AbortSignal): Promise<PrepareLoraProjectSummary> {
      return client.post<PrepareLoraProjectSummary>(
        `/api/lora/projects/${encodeURIComponent(name)}/prepare`,
        undefined,
        { signal },
      );
    },

    planProject(
      name: string,
      payload?: { preset?: LoraPreset; targetSteps?: number | null; vramGb?: number },
      signal?: AbortSignal,
    ): Promise<TrainingPlanConfig> {
      return client.post<TrainingPlanConfig>(
        `/api/lora/projects/${encodeURIComponent(name)}/plan`,
        payload ?? {},
        { signal },
      );
    },

    watermarkScan(name: string, signal?: AbortSignal): Promise<JobSnapshot> {
      return client.post<JobSnapshot>(
        `/api/lora/projects/${encodeURIComponent(name)}/watermark-scan`,
        {},
        { signal },
      );
    },

    calibrateProject(
      name: string,
      payload?: {
        profileName?: string;
        strategy?: "semantic" | "cluster";
        clusterCount?: number;
        force?: boolean;
        recompute?: boolean;
        resetOverrides?: boolean;
      },
      signal?: AbortSignal,
    ): Promise<ColorCalibrationWorkspace> {
      return client.post<ColorCalibrationWorkspace>(
        `/api/lora/projects/${encodeURIComponent(name)}/calibration`,
        payload ?? {},
        { signal },
      );
    },

    overrideCalibration(
      name: string,
      payload: {
        relPath: string;
        regime?: string | null;
        strategy?: "semantic" | "cluster";
        clusterCount?: number;
      },
      signal?: AbortSignal,
    ): Promise<ColorCalibrationWorkspace> {
      return client.post<ColorCalibrationWorkspace>(
        `/api/lora/projects/${encodeURIComponent(name)}/calibration/override`,
        payload,
        { signal },
      );
    },

    getColabReadiness(
      name: string,
      session?: string,
      signal?: AbortSignal,
    ): Promise<ColabReadinessReport> {
      return client.get<ColabReadinessReport>(
        `/api/lora/projects/${encodeURIComponent(name)}/colab/readiness`,
        { query: session ? { session } : undefined, signal },
      );
    },

    colabAction(
      name: string,
      action: "push" | "setup" | "train" | "deploy" | "auto-train" | "attach",
      payload?: JsonValue,
      signal?: AbortSignal,
    ): Promise<JobSnapshot> {
      return client.post<JobSnapshot>(
        `/api/lora/projects/${encodeURIComponent(name)}/colab/${action}`,
        payload ?? {},
        { signal },
      );
    },

    trainProject(
      name: string,
      payload?: JsonValue,
      signal?: AbortSignal,
    ): Promise<JobSnapshot> {
      return client.post<JobSnapshot>(
        `/api/lora/projects/${encodeURIComponent(name)}/train`,
        payload ?? {},
        { signal },
      );
    },
  };
}
