import type {
  BatchTagsPayload,
  BatchTagsResponse,
  BatchUpsertLoraItemsPayload,
  BatchUpsertLoraItemsResponse,
  CalibrateLoraProjectPayload,
  CalibrationOverridePayload,
  ColabReadinessReport,
  ColabTrainPayload,
  ColorCalibrationWorkspace,
  CreateLoraProjectPayload,
  DatasetAuditReport,
  DeleteLoraItemsResponse,
  JobSnapshot,
  LoraBaseModelEntry,
  LoraConfigPatch,
  LoraProjectConfig,
  LoraProjectDetail,
  LoraProjectSummary,
  PlanLoraProjectPayload,
  PrepareLoraProjectPayload,
  PrepareLoraProjectSummary,
  TagProjectPayload,
  TagProjectResponse,
  TrainingPlanConfig,
  UpdateLoraProjectItemPayload,
  UpsertLoraProjectItemResponse,
  WatermarkScanPayload,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export type CreateLoraProjectInput = Omit<CreateLoraProjectPayload, "config"> & {
  config?: Partial<LoraProjectConfig>;
};

export function createTrainingEndpoints(client: WorkbenchClient) {
  return {
    listBaseModels(signal?: AbortSignal): Promise<LoraBaseModelEntry[]> {
      return client.get<LoraBaseModelEntry[]>("/api/lora/base-models", { signal });
    },

    listProjects(signal?: AbortSignal): Promise<LoraProjectSummary[]> {
      return client.get<LoraProjectSummary[]>("/api/lora/projects", { signal });
    },

    createProject(
      payload: CreateLoraProjectInput,
      signal?: AbortSignal,
    ): Promise<LoraProjectSummary> {
      return client.post<LoraProjectSummary>("/api/lora/projects", payload, { signal });
    },

    getProject(name: string, signal?: AbortSignal): Promise<LoraProjectDetail> {
      return client.get<LoraProjectDetail>(`/api/lora/projects/${encodeURIComponent(name)}`, {
        signal,
      });
    },

    patchProject(
      name: string,
      patch: LoraConfigPatch,
      signal?: AbortSignal,
    ): Promise<LoraProjectDetail> {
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

    batchUpsertItems(
      name: string,
      payload: BatchUpsertLoraItemsPayload,
      signal?: AbortSignal,
    ): Promise<BatchUpsertLoraItemsResponse> {
      return client.post<BatchUpsertLoraItemsResponse>(
        `/api/lora/projects/${encodeURIComponent(name)}/items/batch`,
        payload,
        { signal },
      );
    },

    deleteItems(
      name: string,
      sha256s: string[],
      signal?: AbortSignal,
    ): Promise<DeleteLoraItemsResponse> {
      return client.post<DeleteLoraItemsResponse>(
        `/api/lora/projects/${encodeURIComponent(name)}/delete-items`,
        { sha256s },
        { signal },
      );
    },

    batchTags(
      name: string,
      payload: Partial<BatchTagsPayload> & { sha256s: string[] },
      signal?: AbortSignal,
    ): Promise<BatchTagsResponse> {
      return client.post<BatchTagsResponse>(
        `/api/lora/projects/${encodeURIComponent(name)}/batch-tags`,
        payload,
        { signal },
      );
    },

    tagProject(
      name: string,
      payload?: Partial<TagProjectPayload>,
      signal?: AbortSignal,
    ): Promise<TagProjectResponse> {
      return client.post<TagProjectResponse>(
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

    prepareProject(
      name: string,
      payload?: Partial<PrepareLoraProjectPayload>,
      signal?: AbortSignal,
    ): Promise<PrepareLoraProjectSummary> {
      return client.post<PrepareLoraProjectSummary>(
        `/api/lora/projects/${encodeURIComponent(name)}/prepare`,
        payload,
        { signal },
      );
    },

    planProject(
      name: string,
      payload?: PlanLoraProjectPayload,
      signal?: AbortSignal,
    ): Promise<TrainingPlanConfig> {
      return client.post<TrainingPlanConfig>(
        `/api/lora/projects/${encodeURIComponent(name)}/plan`,
        payload ?? {},
        { signal },
      );
    },

    watermarkScan(
      name: string,
      payload?: WatermarkScanPayload,
      signal?: AbortSignal,
    ): Promise<JobSnapshot> {
      return client.post<JobSnapshot>(
        `/api/lora/projects/${encodeURIComponent(name)}/watermark-scan`,
        payload ?? {},
        { signal },
      );
    },

    calibrateProject(
      name: string,
      payload?: Partial<CalibrateLoraProjectPayload>,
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
      payload: CalibrationOverridePayload,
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
      payload?: Partial<ColabTrainPayload>,
      signal?: AbortSignal,
    ): Promise<JobSnapshot> {
      return client.post<JobSnapshot>(
        `/api/lora/projects/${encodeURIComponent(name)}/colab/${action}`,
        payload ?? {},
        { signal },
      );
    },
  };
}
