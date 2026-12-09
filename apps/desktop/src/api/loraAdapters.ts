import type {
  ColabReadinessReport,
  ColorCalibrationWorkspace,
  DatasetAuditReport,
  LoraProjectDetail as ProtocolLoraProjectDetail,
  LoraProjectSummary as ProtocolLoraProjectSummary,
  TrainingPlanConfig,
} from "@comfy-workbench/protocol";
import type { ComputePreflight } from "./compute";
import type { LoraRemoteTrainProgress } from "./system";
import type { ImageRegion } from "./vision";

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
  publishedPaths?: string[];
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

function toUiPrediction(pred: string): "eps" | "v_prediction" {
  return pred === "vpred" || pred === "v_prediction" ? "v_prediction" : "eps";
}

export function toProtocolPrediction(pred?: "eps" | "v_prediction"): "eps" | "vpred" {
  return pred === "v_prediction" ? "vpred" : "eps";
}

export function adaptProjectSummary(
  summary: ProtocolLoraProjectSummary,
  configObj?: Record<string, unknown>,
): LoraProject {
  const cfg = configObj ?? {};
  return {
    name: summary.name,
    preset: summary.preset,
    baseModel: summary.baseModel,
    predictionType: toUiPrediction(summary.predictionType),
    triggerWord: summary.triggerWord,
    targetSteps: typeof cfg.targetSteps === "number" ? cfg.targetSteps : undefined,
    generalThreshold: typeof cfg.generalThreshold === "number" ? cfg.generalThreshold : undefined,
    extraBlacklist: Array.isArray(cfg.extraBlacklist) ? (cfg.extraBlacklist as string[]) : undefined,
    keepTags: Array.isArray(cfg.keepTags) ? (cfg.keepTags as string[]) : undefined,
    quickTagGroups: Array.isArray(cfg.quickTagGroups) ? (cfg.quickTagGroups as LoraQuickTagGroup[]) : undefined,
    networkDim: typeof cfg.networkDim === "number" ? cfg.networkDim : undefined,
    networkAlpha: typeof cfg.networkAlpha === "number" ? cfg.networkAlpha : undefined,
    convDim: typeof cfg.convDim === "number" ? cfg.convDim : undefined,
    convAlpha: typeof cfg.convAlpha === "number" ? cfg.convAlpha : undefined,
    unetLr: typeof cfg.unetLr === "number" ? cfg.unetLr : undefined,
    itemCount: summary.itemCount,
    updatedAt: summary.updatedAt,
  };
}

export function adaptProjectDetail(detail: ProtocolLoraProjectDetail): LoraProjectDetail {
  const configObj =
    detail.config !== null && typeof detail.config === "object" && !Array.isArray(detail.config)
      ? (detail.config as Record<string, unknown>)
      : {};
  return {
    project: adaptProjectSummary(detail.summary, configObj),
    paths: { root: "", rawDir: "", datasetDir: "", reportsDir: "", outputDir: "" },
    items: detail.items.map((item) => {
      const tags = item.effectiveCaption
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      return {
        sha256: item.sha256,
        relPath: `${item.groupFolder}/${item.sha256.slice(0, 12)}`,
        groupFolder: item.groupFolder,
        captionOverride: item.captionOverride ?? null,
        excluded: item.excluded,
        rating: item.rating ?? null,
        imageUrl: item.thumbUrl ?? item.mediaUrl ?? "",
        tagsPreview: tags.slice(0, 12),
        tags,
        autoTags: item.autoTags,
        maskRects: item.maskRects,
        watermarkCandidates: item.watermarkCandidates,
      };
    }),
    auditData: detail.auditData ? adaptAuditSummary(detail.auditData) : null,
    planSummary: detail.planSummary ? adaptPlan(detail.planSummary) : null,
    calibration: detail.calibration ? adaptCalibrationWorkspace(detail.calibration) : null,
  };
}

export function adaptPlan(plan: TrainingPlanConfig): LoraPlan {
  return {
    preset: plan.preset,
    imageCount: plan.imageCount,
    batchSize: plan.batchSize,
    gradAccum: plan.gradAccum,
    stepsPerEpoch: plan.stepsPerEpoch,
    maxTrainEpochs: plan.epochs,
    totalSteps: plan.maxTrainSteps,
    lrWarmupSteps: plan.lrWarmupSteps,
    saveEveryNEpochs: plan.saveEveryNEpochs,
    trainConfigPath: "train_config.toml",
    networkDim: plan.networkDim,
    networkAlpha: plan.networkAlpha,
    convDim: plan.convDim ?? null,
    convAlpha: plan.convAlpha ?? null,
    unetLr: plan.learningRate,
    maskedLoss: plan.maskedLoss,
    gradientCheckpointing: plan.gradientCheckpointing,
    optimizerType: plan.optimizer,
    scaleVPredLoss: plan.scaleVPredLoss,
  };
}

export function adaptAuditSummary(audit: DatasetAuditReport): LoraAuditData {
  return {
    projectName: audit.projectName,
    summary: { ...audit.summary },
    corruptFiles: audit.corruptFiles.map((f) => ({ ...f })),
    lowResFiles: audit.lowResFiles.map((f) => ({ ...f })),
    buckets: audit.buckets.map((b) => ({ ...b })),
    folders: audit.folders.map((f) => ({ ...f })),
    duplicateClusters: audit.duplicateClusters.map((cluster) => ({
      index: cluster.index,
      members: cluster.members.map((m) => ({ ...m })),
    })),
    characters: audit.characters.map((c) => ({ ...c })),
    styles: audit.styles.map((s) => ({ ...s })),
    lighting: audit.lighting.map((l) => ({ ...l })),
    tagStats: audit.tagStats.map((t) => ({ ...t })),
    noLightingFiles: [...audit.noLightingFiles],
    tagOutliers: audit.tagOutliers.map((o) => ({ ...o })),
  };
}

export function adaptCalibrationWorkspace(
  ws: ColorCalibrationWorkspace,
): LoraColorCalibrationWorkspace {
  return {
    profile: {
      version: ws.profile.version,
      name: ws.profile.name,
      strategy: ws.profile.strategy === "cluster" ? "cluster" : "semantic",
      clusterCount: ws.profile.clusterCount,
      createdAt: ws.profile.createdAt,
      sourceCount: ws.profile.sourceCount,
      usedCount: ws.profile.usedCount,
      skippedCount: ws.profile.skippedCount,
      overrideCount: ws.profile.overrideCount,
      regimes: ws.profile.regimes.map((r) => ({
        id: r.id,
        label: r.label,
        sampleCount: r.sampleCount,
        lowConfidence: r.lowConfidence,
        centroid: { ...r.centroid },
        skinAnchors: {
          quantiles: [...r.skinAnchors.quantiles],
          luma: [...r.skinAnchors.luma],
          chroma: [...r.skinAnchors.chroma],
          hueDeg: [...r.skinAnchors.hueDeg],
          swatches: [...r.skinAnchors.swatches],
        },
        filmic: { ...r.filmic },
      })),
    },
    availableRegimes: ws.availableRegimes.map((opt) => ({ ...opt })),
    items: ws.items.map((item) => ({
      relPath: item.relPath,
      sha256: item.sha256,
      autoRegime: item.autoRegime ?? null,
      effectiveRegime: item.effectiveRegime ?? null,
      overridden: item.overridden,
      reason: item.reason,
      skipped: item.skipped,
      skinCoverage: item.skinCoverage,
      bgL50: item.bgL50,
      ambientB: item.ambientB,
      skinL50: item.skinL50,
    })),
    publishedPaths: [...ws.publishedPaths],
  };
}

export function adaptColabReadiness(report: ColabReadinessReport): LoraColabReadiness {
  const trainSnap = report.trainProgress;
  const cumulativeStep = trainSnap?.step ?? 0;
  const totalSteps = trainSnap?.totalSteps ?? 0;
  const percent = totalSteps > 0 ? Math.round((cumulativeStep / totalSteps) * 1000) / 10 : 0;

  return {
    local: {
      rawCount: report.rawItemCount,
      preparedCount: report.activeItemCount,
      preset: "locon",
      baseModel: "",
      predictionType: "eps",
    },
    preflight: {
      colabCli: { ready: true, path: "", error: "" },
      sshClient: { ready: true, path: "" },
      sshKey: { ready: true, path: "" },
      googleAuth: {
        authenticated: report.authenticated,
        source: "colab",
        detail: report.detail,
      },
      hfTokenConfigured: false,
      manifestReady: true,
    },
    session: report.sessionName ?? null,
    sessions: report.sessions,
    remote: report.sessionAvailable
      ? {
          sessionOnline: true,
          driveMounted: report.driveMounted,
          venvReady: report.venvReady,
          sdScriptsReady: report.sdScriptsReady,
          baseModelReady: report.baseModelReady,
          baseModelPath: report.baseModelPath ?? "",
          gpuName: report.gpuName ?? "",
          vramUsedMiB: report.vramUsedMib,
          vramFreeMiB: report.vramFreeMib,
          vramTotalMiB: report.vramTotalMib,
          comfyRunning: report.comfyRunning,
          comfyQueueRunning: report.comfyQueueRunning,
          trainRunning: report.trainRunning,
          trainPid: report.trainPid ?? null,
          remoteCheckpoints: [...report.remoteCheckpoints],
          trainTargetEpochs: trainSnap?.totalEpochs ?? null,
          trainTargetSteps: trainSnap?.totalSteps ?? null,
          trainProgress: trainSnap
            ? {
                resumed: false,
                resumeBaseStep: 0,
                sessionStep: cumulativeStep,
                cumulativeStep,
                totalSteps,
                currentEpoch: trainSnap.epoch ?? null,
                totalEpochs: trainSnap.totalEpochs ?? null,
                percent,
                secPerIt: null,
                avrLoss: trainSnap.loss ?? null,
                etaSeconds: null,
              }
            : null,
        }
      : null,
    probeError: report.sessionAvailable ? "" : report.detail,
  };
}
