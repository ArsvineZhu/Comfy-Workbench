import type { JsonValue } from "@comfy-workbench/protocol";
import { workbenchApi } from "./http";
import {
  adaptAuditSummary,
  adaptCalibrationWorkspace,
  adaptColabReadiness,
  adaptPlan,
  adaptProjectDetail,
  adaptProjectSummary,
  toProtocolPrediction,
  type LoraAuditData,
  type LoraBaseModelOption,
  type LoraColabReadiness,
  type LoraColorCalibrationItem,
  type LoraColorCalibrationProfile,
  type LoraColorCalibrationWorkspace,
  type LoraColorRegime,
  type LoraConfigPatch,
  type LoraItem,
  type LoraPlan,
  type LoraProject,
  type LoraProjectDetail,
  type LoraQuickTagGroup,
} from "./loraAdapters";
import { adaptProtocolJob, type JobSnapshot } from "./system";
import type { ComputeReceipt, ImageRegion } from "./vision";

export type {
  LoraAuditData,
  LoraBaseModelOption,
  LoraColabReadiness,
  LoraColorCalibrationItem,
  LoraColorCalibrationProfile,
  LoraColorCalibrationWorkspace,
  LoraColorRegime,
  LoraConfigPatch,
  LoraItem,
  LoraPlan,
  LoraProject,
  LoraProjectDetail,
  LoraQuickTagGroup,
};

export const loraApi = {
  listBaseModels: async (): Promise<{ models: LoraBaseModelOption[] }> => {
    const raw = await workbenchApi.training.listBaseModels();
    if (Array.isArray(raw)) return { models: raw as unknown as LoraBaseModelOption[] };
    const rec = raw as Record<string, unknown>;
    return { models: Array.isArray(rec.models) ? (rec.models as LoraBaseModelOption[]) : [] };
  },

  listProjects: async (): Promise<{ projects: LoraProject[] }> => {
    const items = await workbenchApi.training.listProjects();
    return { projects: items.map((s) => adaptProjectSummary(s)) };
  },

  createProject: async (payload: {
    name: string;
    preset: "lora" | "locon";
    triggerWord: string;
    baseModel?: string;
    predictionType?: "eps" | "v_prediction";
  }): Promise<{ project: LoraProject }> => {
    const summary = await workbenchApi.training.createProject({
      name: payload.name,
      preset: payload.preset,
      baseModel: payload.baseModel ?? "waiIllustriousSDXL_v170.safetensors",
      predictionType: toProtocolPrediction(payload.predictionType),
      triggerWord: payload.triggerWord,
    });
    return { project: adaptProjectSummary(summary) };
  },

  updateConfig: async (name: string, payload: LoraConfigPatch): Promise<{ project: LoraProject }> => {
    const wirePatch: Record<string, unknown> = { ...payload };
    if (payload.predictionType) {
      wirePatch.predictionType = toProtocolPrediction(payload.predictionType);
    }
    const detail = await workbenchApi.training.patchProject(name, wirePatch as JsonValue);
    return { project: adaptProjectDetail(detail).project };
  },

  updateCaption: async (
    name: string,
    payload: { sha256: string; captionOverride: string | null },
  ) => {
    const res = await workbenchApi.training.updateProjectItem(name, payload.sha256, {
      captionOverride: payload.captionOverride,
    });
    return { ok: res.updated, sha256: res.sha256, captionOverride: payload.captionOverride };
  },

  batchUpdateTags: async (
    name: string,
    payload: { sha256s: string[]; addTags?: string[]; removeTags?: string[] },
  ) => {
    const res = await workbenchApi.training.batchTags(name, payload);
    return { ok: res.ok, updatedCount: res.updatedCount, skippedCount: 0 };
  },

  updateMasks: async (name: string, payload: { sha256: string; maskRects: ImageRegion[] }) => {
    const res = await workbenchApi.training.updateProjectItem(name, payload.sha256, {
      maskRects: payload.maskRects,
    });
    return { ok: res.updated, sha256: res.sha256, maskRects: payload.maskRects };
  },

  scanWatermarks: async (name: string): Promise<{ job: JobSnapshot }> => ({
    job: adaptProtocolJob(await workbenchApi.training.watermarkScan(name)),
  }),

  deleteItems: async (name: string, payload: { relPaths?: string[]; sha256s?: string[] }) => {
    const res = await workbenchApi.training.deleteItems(name, payload.sha256s ?? []);
    return { ok: res.ok, deletedCount: res.deletedCount, remainingCount: res.remainingCount };
  },

  getProject: async (name: string): Promise<LoraProjectDetail> => {
    const raw = await workbenchApi.training.getProject(name);
    return adaptProjectDetail(raw);
  },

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

  syncRaw: async (name: string) => {
    const detail = await workbenchApi.training.getProject(name);
    return { count: detail.items.length };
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

  excludeRelPath: async (name: string, relPath: string, excluded: boolean) => {
    const detail = await workbenchApi.training.getProject(name);
    const match = detail.items.find(
      (item) => relPath.includes(item.sha256) || relPath.includes(item.sha256.slice(0, 12)),
    );
    if (match) {
      await workbenchApi.training.updateProjectItem(name, match.sha256, { excluded });
    }
    return loraApi.auditProject(name);
  },

  tagProject: async (
    name: string,
    payload: { force?: boolean; visionCompute?: string } = {},
  ): Promise<{ newlyTagged: number; cachedHits: number; failed: number; compute?: ComputeReceipt }> =>
    workbenchApi.training.tagProject(name, {
      force: payload.force,
      preferCloud: payload.visionCompute === "cloud",
    }),

  auditProject: async (name: string): Promise<{ auditData: LoraAuditData }> => {
    const audit = await workbenchApi.training.auditProject(name);
    return { auditData: adaptAuditSummary(audit) };
  },

  prepareProject: async (
    name: string,
  ): Promise<{
    preparedCount: number;
    downscaledCount: number;
    skippedExcluded: number;
    skippedCorrupt: number;
    auditData: LoraAuditData;
  }> => {
    const summary = await workbenchApi.training.prepareProject(name);
    const { auditData } = await loraApi.auditProject(name);
    return {
      preparedCount: summary.preparedCount,
      downscaledCount: summary.downscaledCount,
      skippedExcluded: summary.skippedExcluded,
      skippedCorrupt: summary.skippedCorrupt,
      auditData,
    };
  },

  planProject: async (
    name: string,
    payload: { preset: "lora" | "locon"; targetSteps: number | null },
  ): Promise<{ plan: LoraPlan }> => {
    const plan = await workbenchApi.training.planProject(name, payload);
    return { plan: adaptPlan(plan) };
  },

  calibrateProject: async (
    name: string,
    payload: { strategy?: "semantic" | "cluster"; clusterCount?: number; force?: boolean; resetOverrides?: boolean } = {},
  ): Promise<{ calibration: LoraColorCalibrationWorkspace; publishedPaths: string[] }> => {
    const ws = await workbenchApi.training.calibrateProject(name, {
      strategy: payload.strategy,
      clusterCount: payload.clusterCount,
      force: Boolean(payload.force),
      recompute: true,
      resetOverrides: Boolean(payload.resetOverrides),
    });
    return {
      calibration: adaptCalibrationWorkspace(ws),
      publishedPaths: [...ws.publishedPaths],
    };
  },

  overrideCalibration: async (
    name: string,
    payload: {
      relPath?: string;
      regime?: string | null;
      overrides?: Record<string, string | null>;
      strategy?: "semantic" | "cluster";
      clusterCount?: number;
    },
  ): Promise<{ calibration: LoraColorCalibrationWorkspace; publishedPaths: string[] }> => {
    const saved = await workbenchApi.training.overrideCalibration(name, {
      relPath: payload.relPath ?? "",
      regime: payload.regime ?? null,
      strategy: payload.strategy,
      clusterCount: payload.clusterCount,
    });
    return {
      calibration: adaptCalibrationWorkspace(saved),
      publishedPaths: [...saved.publishedPaths],
    };
  },

  colabAction: async (
    name: string,
    action: "push" | "setup" | "train" | "deploy",
    payload: { session: string; preset?: string; targetSteps?: number | null; resume?: boolean; checkpointName?: string },
  ): Promise<{ job: JobSnapshot }> => ({
    job: adaptProtocolJob(await workbenchApi.training.colabAction(name, action, payload)),
  }),

  getColabReadiness: async (name: string, session?: string): Promise<LoraColabReadiness> =>
    adaptColabReadiness(await workbenchApi.training.getColabReadiness(name, session)),

  startAutoTrain: async (
    name: string,
    payload: { gpu?: string; session?: string; preset?: string; targetSteps?: number | null; resume?: boolean; autoDeploy?: boolean } = {},
  ): Promise<{ job: JobSnapshot }> => ({
    job: adaptProtocolJob(await workbenchApi.training.colabAction(name, "auto-train", payload)),
  }),

  attachTrain: async (name: string, payload: { session: string }): Promise<{ job: JobSnapshot }> => ({
    job: adaptProtocolJob(await workbenchApi.training.colabAction(name, "attach", payload)),
  }),
};
