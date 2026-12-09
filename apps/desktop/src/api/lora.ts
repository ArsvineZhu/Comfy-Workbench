import type { CreateLoraProjectInput } from "@comfy-workbench/client";
import type {
  BatchTagsPayload,
  BatchTagsResponse,
  CalibrateLoraProjectPayload,
  CalibrationOverridePayload,
  ColabReadinessReport,
  ColabTrainPayload,
  ColorCalibrationItem,
  ColorCalibrationProfile,
  ColorCalibrationRegime,
  ColorCalibrationWorkspace,
  DatasetAuditReport,
  DeleteLoraItemsResponse,
  LoraBaseModelEntry,
  LoraConfigPatch,
  LoraPreset,
  LoraProjectConfig,
  LoraProjectDetail,
  LoraProjectItemDto,
  LoraProjectSummary,
  PlanLoraProjectPayload,
  PredictionType,
  PrepareLoraProjectSummary,
  QuickTagGroup,
  TagProjectPayload,
  TagProjectResponse,
  TrainingPlanConfig,
  WatermarkRegionRect,
} from "@comfy-workbench/protocol";
import { workbenchApi } from "./http";
import { type JobSnapshot, withJobLogs } from "./system";

export type {
  CalibrationOverridePayload,
  ColabReadinessReport,
  ColorCalibrationItem,
  ColorCalibrationProfile,
  ColorCalibrationRegime,
  ColorCalibrationWorkspace,
  CreateLoraProjectInput,
  DatasetAuditReport,
  LoraBaseModelEntry,
  LoraConfigPatch,
  LoraPreset,
  LoraProjectConfig,
  LoraProjectDetail,
  LoraProjectItemDto,
  LoraProjectSummary,
  PredictionType,
  QuickTagGroup,
  TrainingPlanConfig,
};

export function loraItemLabel(item: Pick<LoraProjectItemDto, "groupFolder" | "sha256">): string {
  const shortSha = item.sha256.slice(0, 12);
  return item.groupFolder && item.groupFolder !== "_root" ? `${item.groupFolder}/${shortSha}` : shortSha;
}

export const loraApi = {
  listBaseModels: async (): Promise<{ models: LoraBaseModelEntry[] }> => ({
    models: await workbenchApi.training.listBaseModels(),
  }),

  listProjects: async (): Promise<{ projects: LoraProjectSummary[] }> => ({
    projects: await workbenchApi.training.listProjects(),
  }),

  createProject: async (payload: CreateLoraProjectInput): Promise<{ project: LoraProjectSummary }> => ({
    project: await workbenchApi.training.createProject(payload),
  }),

  updateConfig: async (name: string, patch: LoraConfigPatch): Promise<LoraProjectDetail> =>
    workbenchApi.training.patchProject(name, patch),

  updateCaption: async (
    name: string,
    payload: { sha256: string; captionOverride: string | null },
  ) => {
    const res = await workbenchApi.training.updateProjectItem(name, payload.sha256, {
      captionOverride: payload.captionOverride,
    });
    return { ok: res.updated, sha256: res.sha256, captionOverride: payload.captionOverride };
  },

  batchUpdateTags: (name: string, payload: BatchTagsPayload): Promise<BatchTagsResponse> =>
    workbenchApi.training.batchTags(name, payload),

  updateMasks: async (name: string, payload: { sha256: string; maskRects: WatermarkRegionRect[] }) => {
    const res = await workbenchApi.training.updateProjectItem(name, payload.sha256, {
      maskRects: payload.maskRects,
    });
    return { ok: res.updated, sha256: res.sha256, maskRects: payload.maskRects };
  },

  scanWatermarks: async (name: string): Promise<{ job: JobSnapshot }> => ({
    job: withJobLogs(await workbenchApi.training.watermarkScan(name)),
  }),

  deleteItems: (name: string, sha256s: string[]): Promise<DeleteLoraItemsResponse> =>
    workbenchApi.training.deleteItems(name, sha256s),

  getProject: (name: string): Promise<LoraProjectDetail> =>
    workbenchApi.training.getProject(name),

  addItem: async (
    name: string,
    payload: { sha256: string; groupFolder?: string; excluded?: boolean; captionOverride?: string | null },
  ) => {
    await workbenchApi.training.updateProjectItem(name, payload.sha256, {
      groupFolder: payload.groupFolder ?? "default",
      excluded: payload.excluded ?? false,
      captionOverride: payload.captionOverride ?? null,
    });
    return { ok: true };
  },

  importBatch: async (
    name: string,
    files: Array<{ filename: string; groupFolder: string; sha256: string }>,
  ) => {
    for (const file of files) {
      await workbenchApi.training.updateProjectItem(name, file.sha256, {
        groupFolder: file.groupFolder,
        excluded: false,
      });
    }
    return { importedCount: files.length };
  },

  setItemExcluded: async (
    name: string,
    sha256: string,
    excluded: boolean,
  ): Promise<{ auditData: DatasetAuditReport }> => {
    await workbenchApi.training.updateProjectItem(name, sha256, { excluded });
    return loraApi.auditProject(name);
  },

  tagProject: (name: string, payload: Partial<TagProjectPayload> = {}): Promise<TagProjectResponse> =>
    workbenchApi.training.tagProject(name, payload),

  auditProject: async (name: string): Promise<{ auditData: DatasetAuditReport }> => ({
    auditData: await workbenchApi.training.auditProject(name),
  }),

  prepareProject: async (
    name: string,
  ): Promise<PrepareLoraProjectSummary & { auditData: DatasetAuditReport }> => {
    const summary = await workbenchApi.training.prepareProject(name);
    const { auditData } = await loraApi.auditProject(name);
    return { ...summary, auditData };
  },

  planProject: async (
    name: string,
    payload: PlanLoraProjectPayload,
  ): Promise<{ plan: TrainingPlanConfig }> => ({
    plan: await workbenchApi.training.planProject(name, payload),
  }),

  calibrateProject: async (
    name: string,
    payload: Partial<CalibrateLoraProjectPayload> = {},
  ): Promise<{ calibration: ColorCalibrationWorkspace; publishedPaths: string[] }> => {
    const calibration = await workbenchApi.training.calibrateProject(name, {
      strategy: payload.strategy,
      clusterCount: payload.clusterCount,
      force: Boolean(payload.force),
      recompute: true,
      resetOverrides: Boolean(payload.resetOverrides),
    });
    return { calibration, publishedPaths: [...calibration.publishedPaths] };
  },

  overrideCalibration: async (
    name: string,
    payload: CalibrationOverridePayload,
  ): Promise<{ calibration: ColorCalibrationWorkspace; publishedPaths: string[] }> => {
    const calibration = await workbenchApi.training.overrideCalibration(name, payload);
    return { calibration, publishedPaths: [...calibration.publishedPaths] };
  },

  colabAction: async (
    name: string,
    action: "push" | "setup" | "train" | "deploy",
    payload: Partial<ColabTrainPayload>,
  ): Promise<{ job: JobSnapshot }> => ({
    job: withJobLogs(await workbenchApi.training.colabAction(name, action, payload)),
  }),

  getColabReadiness: (name: string, session?: string): Promise<ColabReadinessReport> =>
    workbenchApi.training.getColabReadiness(name, session),

  startAutoTrain: async (
    name: string,
    payload: Partial<ColabTrainPayload> = {},
  ): Promise<{ job: JobSnapshot }> => ({
    job: withJobLogs(await workbenchApi.training.colabAction(name, "auto-train", payload)),
  }),

  attachTrain: async (name: string, payload: { session: string }): Promise<{ job: JobSnapshot }> => ({
    job: withJobLogs(await workbenchApi.training.colabAction(name, "attach", payload)),
  }),
};
