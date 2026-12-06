import type { ComputePreflight } from "./compute";
import { request } from "./http";
import type { JobSnapshot, LoraRemoteTrainProgress } from "./system";
import type { ComputeReceipt, ImageRegion } from "./vision";

export interface LoraQuickTagGroup {
  name: string;
  tags: string[];
}

export interface LoraProject {
  name: string;
  preset: "lora" | "locon";
  baseModel: string;
  predictionType?: "eps" | "v_prediction";
  triggerWord: string;
  targetSteps?: number;
  generalThreshold?: number;
  extraBlacklist?: string[];
  keepTags?: string[];
  quickTagGroups?: LoraQuickTagGroup[] | null;
  networkDim?: number | null;
  networkAlpha?: number | null;
  convDim?: number | null;
  convAlpha?: number | null;
  unetLr?: number | null;
  itemCount: number;
  updatedAt: string;
}

interface LoraProjectPaths {
  root: string;
  rawDir: string;
  datasetDir: string;
  reportsDir: string;
  outputDir: string;
}

export interface LoraItem {
  sha256: string;
  relPath: string;
  groupFolder: string;
  captionOverride: string | null;
  excluded: boolean;
  rating?: string | null;
  imageUrl: string;
  tagsPreview: string[];
  tags?: string[];
  autoTags?: string[];
  tagCount?: number;
  maskRects?: ImageRegion[];
  watermarkCandidates?: number;
}

interface LoraAuditSummary {
  totalRaw: number;
  excludedCount: number;
  corruptCount: number;
  activeCount: number;
  goldResCount: number;
  mediumResCount: number;
  lowResCount: number;
  downscaleCount: number;
  duplicateClusterCount: number;
  untaggedCount: number;
  taggedCount: number;
  lightingCoveredCount: number;
  uniqueTagCount?: number;
  avgTagsPerImage?: number;
  charQuotaWarnPct: number;
  minShortSideWarn: number;
  maxLongSide: number;
  dhashMaxDistance: number;
}

export interface LoraAuditData {
  projectName: string;
  summary: LoraAuditSummary;
  corruptFiles: Array<{ relPath: string; error: string }>;
  lowResFiles: Array<{ relPath: string; width: number; height: number }>;
  buckets: Array<{ width: number; height: number; label: string; count: number; percent: number }>;
  folders: Array<{ folder: string; count: number; percent: number; warn: boolean }>;
  duplicateClusters: Array<{
    index: number;
    members: Array<{
      sha256: string;
      relPath: string;
      width: number;
      height: number;
      minDistance: number;
    }>;
  }>;
  characters: Array<{ name: string; count: number; percent: number; warn: boolean }>;
  styles: Array<{ name: string; count: number; percent: number }>;
  lighting: Array<{ name: string; count: number; percent: number }>;
  tagStats?: Array<{ name: string; count: number; percent: number }>;
  noLightingFiles: string[];
  tagOutliers: Array<{ relPath: string; count: number }>;
}

export interface LoraPlan {
  preset: "lora" | "locon";
  imageCount: number;
  batchSize: number;
  gradAccum: number;
  stepsPerEpoch: number;
  maxTrainEpochs: number;
  totalSteps: number;
  lrWarmupSteps: number;
  saveEveryNEpochs: number;
  trainConfigPath: string;
  networkDim?: number;
  networkAlpha?: number;
  convDim?: number | null;
  convAlpha?: number | null;
  unetLr?: number;
  maskedLoss?: boolean;
  gradientCheckpointing?: boolean;
  optimizerType?: string;
  scaleVPredLoss?: boolean;
}

export interface LoraColorRegime {
  id: string;
  label: string;
  sampleCount: number;
  lowConfidence: boolean;
  centroid: {
    bgL50: number;
    bgL90: number;
    highlightRatio: number;
    ambientA: number;
    ambientB: number;
    skinL50: number;
    skinContrast: number;
  };
  skinAnchors: {
    quantiles: number[];
    luma: number[];
    chroma: number[];
    hueDeg: number[];
    swatches: string[];
  };
  filmic: {
    blackFloorL: number;
    highlightCeilingL: number;
    shadowFloor: number;
    highlightRolloff: number;
    sunHalation: number;
  };
}

export interface LoraColorCalibrationItem {
  relPath: string;
  sha256: string;
  autoRegime: string | null;
  effectiveRegime: string | null;
  overridden: boolean;
  reason: string;
  skipped: boolean;
  skinCoverage: number;
  bgL50: number;
  ambientB: number;
  skinL50: number;
}

export interface LoraColorCalibrationProfile {
  version: number;
  name: string;
  strategy: "semantic" | "cluster";
  clusterCount: number;
  createdAt: string;
  sourceCount: number;
  usedCount: number;
  skippedCount: number;
  overrideCount: number;
  regimes: LoraColorRegime[];
}

export interface LoraColorCalibrationWorkspace {
  profile: LoraColorCalibrationProfile;
  availableRegimes: Array<{ id: string; label: string }>;
  items: LoraColorCalibrationItem[];
}

export interface LoraProjectDetail {
  project: LoraProject;
  paths: LoraProjectPaths;
  items: LoraItem[];
  auditData: LoraAuditData | null;
  planSummary: LoraPlan | null;
  calibration?: LoraColorCalibrationWorkspace | null;
}

export interface LoraBaseModelOption {
  id: string;
  filename: string;
  group: string;
  predictionType: "eps" | "v_prediction";
  sizeHint: string;
  url: string;
}

interface LoraColabRemoteReadiness {
  sessionOnline: boolean;
  driveMounted: boolean;
  venvReady: boolean;
  sdScriptsReady: boolean;
  baseModelReady: boolean;
  baseModelPath: string;
  gpuName: string;
  vramUsedMiB: number;
  vramFreeMiB: number;
  vramTotalMiB: number;
  comfyRunning: boolean;
  comfyQueueRunning: number;
  trainRunning: boolean;
  trainPid: number | null;
  remoteCheckpoints: string[];
  trainTargetEpochs?: number | null;
  trainTargetSteps?: number | null;
  trainProgress?: LoraRemoteTrainProgress | null;
}

export interface LoraColabReadiness {
  local: {
    rawCount: number;
    preparedCount: number;
    preset: "lora" | "locon";
    baseModel: string;
    predictionType: "eps" | "v_prediction";
  };
  preflight: ComputePreflight;
  session: string | null;
  sessions: string[];
  remote: LoraColabRemoteReadiness | null;
  probeError: string;
}

export interface LoraConfigPatch {
  preset?: "lora" | "locon";
  baseModel?: string;
  predictionType?: "eps" | "v_prediction";
  triggerWord?: string;
  targetSteps?: number;
  generalThreshold?: number;
  extraBlacklist?: string[];
  keepTags?: string[];
  quickTagGroups?: LoraQuickTagGroup[] | null;
  networkDim?: number | null;
  networkAlpha?: number | null;
  convDim?: number | null;
  convAlpha?: number | null;
  unetLr?: number | null;
}

export const loraApi = {
  listBaseModels: () => request<{ models: LoraBaseModelOption[] }>("/api/lora/base-models"),
  listProjects: () => request<{ projects: LoraProject[] }>("/api/lora/projects"),
  createProject: (payload: {
    name: string;
    preset: "lora" | "locon";
    triggerWord: string;
    baseModel?: string;
    predictionType?: "eps" | "v_prediction";
  }) => request<{ project: LoraProject }>("/api/lora/projects", { method: "POST", body: JSON.stringify(payload) }),
  updateConfig: (name: string, payload: LoraConfigPatch) =>
    request<{ project: LoraProject }>(`/api/lora/projects/${encodeURIComponent(name)}/config`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateCaption: (name: string, payload: { sha256: string; captionOverride: string | null }) =>
    request<{ ok: boolean; sha256: string; captionOverride: string | null }>(
      `/api/lora/projects/${encodeURIComponent(name)}/caption`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  batchUpdateTags: (name: string, payload: { sha256s: string[]; addTags?: string[]; removeTags?: string[] }) =>
    request<{ ok: boolean; updatedCount: number; skippedCount: number }>(
      `/api/lora/projects/${encodeURIComponent(name)}/batch-tags`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  updateMasks: (name: string, payload: { sha256: string; maskRects: ImageRegion[] }) =>
    request<{ ok: boolean; sha256: string; maskRects: ImageRegion[] }>(
      `/api/lora/projects/${encodeURIComponent(name)}/masks`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  scanWatermarks: (name: string) => request<{ job: JobSnapshot }>(
    `/api/lora/projects/${encodeURIComponent(name)}/watermark-scan`, { method: "POST", body: "{}" },
  ),
  deleteItems: (name: string, payload: { relPaths?: string[]; sha256s?: string[] }) =>
    request<{ ok: boolean; deletedCount: number; remainingCount: number }>(
      `/api/lora/projects/${encodeURIComponent(name)}/delete-items`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  getProject: (name: string) => request<LoraProjectDetail>(`/api/lora/projects/${encodeURIComponent(name)}`),
  addItem: (
    name: string,
    payload: { sha256: string; groupFolder?: string; excluded?: boolean; captionOverride?: string | null },
  ) =>
    request<{ ok: boolean }>(`/api/lora/projects/${encodeURIComponent(name)}/items`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  syncRaw: (name: string) =>
    request<{ count: number }>(`/api/lora/projects/${encodeURIComponent(name)}/sync-raw`, {
      method: "POST",
      body: "{}",
    }),
  importBatch: (name: string, files: Array<{ filename: string; groupFolder: string; imageBase64: string }>) =>
    request<{ importedCount: number }>(`/api/lora/projects/${encodeURIComponent(name)}/import-batch`, {
      method: "POST",
      body: JSON.stringify({ files }),
    }),
  excludeRelPath: (name: string, relPath: string, excluded: boolean) =>
    request<{ auditData: LoraAuditData }>(`/api/lora/projects/${encodeURIComponent(name)}/exclude`, {
      method: "POST",
      body: JSON.stringify({ relPath, excluded }),
    }),
  tagProject: (name: string, payload: { force?: boolean; visionCompute?: string } = {}) =>
    request<{ newlyTagged: number; cachedHits: number; failed: number; compute?: ComputeReceipt }>(
      `/api/lora/projects/${encodeURIComponent(name)}/tag`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  auditProject: (name: string) =>
    request<{ auditData: LoraAuditData }>(`/api/lora/projects/${encodeURIComponent(name)}/audit`, {
      method: "POST",
      body: "{}",
    }),
  prepareProject: (name: string) =>
    request<{
      preparedCount: number;
      downscaledCount: number;
      skippedExcluded: number;
      skippedCorrupt: number;
      auditData: LoraAuditData;
    }>(`/api/lora/projects/${encodeURIComponent(name)}/prepare`, { method: "POST", body: "{}" }),
  planProject: (name: string, payload: { preset: "lora" | "locon"; targetSteps: number | null }) =>
    request<{ plan: LoraPlan }>(`/api/lora/projects/${encodeURIComponent(name)}/plan`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  calibrateProject: (
    name: string,
    payload: { strategy?: "semantic" | "cluster"; clusterCount?: number; force?: boolean; resetOverrides?: boolean } = {},
  ) =>
    request<{ calibration: LoraColorCalibrationWorkspace; publishedPaths: string[] }>(
      `/api/lora/projects/${encodeURIComponent(name)}/calibration`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  overrideCalibration: (
    name: string,
    payload: {
      relPath?: string;
      regime?: string | null;
      overrides?: Record<string, string | null>;
      strategy?: "semantic" | "cluster";
      clusterCount?: number;
    },
  ) =>
    request<{ calibration: LoraColorCalibrationWorkspace; publishedPaths: string[] }>(
      `/api/lora/projects/${encodeURIComponent(name)}/calibration/override`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  colabAction: (
    name: string,
    action: "push" | "setup" | "train" | "deploy",
    payload: { session: string; preset?: string; targetSteps?: number | null; resume?: boolean; checkpointName?: string },
  ) =>
    request<{ job: JobSnapshot }>(`/api/lora/projects/${encodeURIComponent(name)}/colab/${action}`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  getColabReadiness: (name: string, session?: string) =>
    request<LoraColabReadiness>(
      `/api/lora/projects/${encodeURIComponent(name)}/colab/readiness${session ? `?session=${encodeURIComponent(session)}` : ""}`,
    ),
  startAutoTrain: (
    name: string,
    payload: { gpu?: string; session?: string; preset?: string; targetSteps?: number | null; resume?: boolean; autoDeploy?: boolean } = {},
  ) =>
    request<{ job: JobSnapshot }>(`/api/lora/projects/${encodeURIComponent(name)}/colab/auto-train`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  attachTrain: (name: string, payload: { session: string }) =>
    request<{ job: JobSnapshot }>(`/api/lora/projects/${encodeURIComponent(name)}/colab/attach`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
};
