import type {
  DatasetAuditSummary,
  JobSnapshot,
  JsonValue,
  LoraPreset,
  LoraProjectDetail,
  LoraProjectItemDto,
  LoraProjectSummary,
  PredictionType,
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

export function createTrainingEndpoints(client: WorkbenchClient) {
  return {
    listProjects(signal?: AbortSignal): Promise<LoraProjectSummary[]> {
      return client.get<LoraProjectSummary[]>("/api/lora/projects", { signal });
    },

    createProject(
      payload: CreateLoraProjectPayload,
      signal?: AbortSignal,
    ): Promise<LoraProjectDetail> {
      return client.post<LoraProjectDetail>("/api/lora/projects", payload, { signal });
    },

    getProject(name: string, signal?: AbortSignal): Promise<LoraProjectDetail> {
      return client.get<LoraProjectDetail>(`/api/lora/projects/${encodeURIComponent(name)}`, {
        signal,
      });
    },

    updateProjectItem(
      name: string,
      sha256: string,
      payload: UpdateLoraProjectItemPayload,
      signal?: AbortSignal,
    ): Promise<LoraProjectItemDto> {
      return client.put<LoraProjectItemDto>(
        `/api/lora/projects/${encodeURIComponent(name)}/items/${encodeURIComponent(sha256)}`,
        payload,
        { signal },
      );
    },

    auditProject(name: string, signal?: AbortSignal): Promise<DatasetAuditSummary> {
      return client.post<DatasetAuditSummary>(
        `/api/lora/projects/${encodeURIComponent(name)}/audit`,
        undefined,
        { signal },
      );
    },

    prepareProject(name: string, signal?: AbortSignal): Promise<JsonValue> {
      return client.post<JsonValue>(
        `/api/lora/projects/${encodeURIComponent(name)}/prepare`,
        undefined,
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
