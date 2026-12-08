import type {
  ColabReadinessReport,
  ColorCalibrationProfile,
  DatasetAuditSummary,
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
        imageUrl: item.thumbUrl ?? item.mediaUrl ?? "",
        tagsPreview: tags.slice(0, 12),
        tags,
        maskRects: item.maskRects,
      };
    }),
    auditData: null,
    planSummary: null,
    calibration: null,
  };
}

export function adaptPlan(plan: TrainingPlanConfig): LoraPlan {
  const stepsPerEpoch = plan.epochs > 0 ? Math.max(1, Math.round(plan.maxTrainSteps / plan.epochs)) : plan.maxTrainSteps;
  return {
    preset: plan.preset,
    imageCount: stepsPerEpoch * plan.batchSize,
    batchSize: plan.batchSize,
    gradAccum: 1,
    stepsPerEpoch,
    maxTrainEpochs: plan.epochs,
    totalSteps: plan.maxTrainSteps,
    lrWarmupSteps: Math.round(plan.maxTrainSteps * 0.05),
    saveEveryNEpochs: plan.saveEveryNEpochs,
    trainConfigPath: "train_config.toml",
    networkDim: plan.networkDim,
    networkAlpha: plan.networkAlpha,
    convDim: plan.convDim ?? null,
    convAlpha: plan.convAlpha ?? null,
    unetLr: plan.learningRate,
    optimizerType: plan.optimizer,
    scaleVPredLoss: plan.predictionType === "vpred",
  };
}

export function adaptAuditSummary(audit: DatasetAuditSummary): LoraAuditData {
  const activeCount = audit.includedItems;
  const tagEntries = Object.entries(audit.topTags)
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => ({
      name,
      count,
      percent: activeCount > 0 ? Math.round((count / activeCount) * 100) : 0,
    }));

  const untaggedIssues = audit.issues.filter((issue) => issue.code === "MISSING_CAPTION");
  const corruptIssues = audit.issues.filter((issue) => issue.code === "CORRUPT_IMAGE");
  const lowResIssues = audit.issues.filter((issue) => issue.code === "LOW_RESOLUTION");

  return {
    projectName: audit.projectName,
    summary: {
      totalRaw: audit.totalItems,
      excludedCount: audit.excludedItems,
      corruptCount: corruptIssues.length,
      activeCount,
      goldResCount: Math.max(0, activeCount - lowResIssues.length),
      mediumResCount: 0,
      lowResCount: lowResIssues.length,
      downscaleCount: 0,
      duplicateClusterCount: audit.duplicateGroups.length,
      untaggedCount: untaggedIssues.length,
      taggedCount: Math.max(0, activeCount - untaggedIssues.length),
      lightingCoveredCount: activeCount,
      uniqueTagCount: tagEntries.length,
      charQuotaWarnPct: 40,
      minShortSideWarn: 768,
      maxLongSide: 1536,
      dhashMaxDistance: 6,
    },
    corruptFiles: corruptIssues.map((issue) => ({
      relPath: issue.sha256s[0] ?? issue.message,
      error: issue.message,
    })),
    lowResFiles: lowResIssues.map((issue) => ({
      relPath: issue.sha256s[0] ?? issue.message,
      width: 0,
      height: 0,
    })),
    buckets: [],
    folders: [],
    duplicateClusters: audit.duplicateGroups.map((group, index) => ({
      index,
      members: group.map((sha) => ({
        sha256: sha,
        relPath: sha.slice(0, 12),
        width: 0,
        height: 0,
        minDistance: 0,
      })),
    })),
    characters: [],
    styles: [],
    lighting: [],
    tagStats: tagEntries,
    noLightingFiles: [],
    tagOutliers: [],
  };
}

export function adaptCalibrationWorkspace(
  profile: ColorCalibrationProfile,
): LoraColorCalibrationWorkspace {
  const regimeId = "default";
  return {
    profile: {
      version: profile.schemaVersion,
      name: profile.name,
      strategy: "semantic",
      clusterCount: 1,
      createdAt: profile.createdAt,
      sourceCount: profile.sampleCount,
      usedCount: profile.sampleCount,
      skippedCount: 0,
      overrideCount: 0,
      regimes: [
        {
          id: regimeId,
          label: profile.name || "Balanced",
          sampleCount: profile.sampleCount,
          lowConfidence: profile.sampleCount < 4,
          centroid: {
            bgL50: profile.targetLMean,
            bgL90: Math.min(100, profile.targetLMean + profile.targetLStd),
            highlightRatio: profile.lScale,
            ambientA: profile.targetAMean,
            ambientB: profile.targetBMean,
            skinL50: profile.sourceLMean,
            skinContrast: profile.sourceLStd,
          },
          skinAnchors: {
            quantiles: [],
            luma: [],
            chroma: [],
            hueDeg: [],
            swatches: [],
          },
          filmic: {
            blackFloorL: Math.max(0, profile.targetLMean - profile.targetLStd * 2),
            highlightCeilingL: Math.min(100, profile.targetLMean + profile.targetLStd * 2),
            shadowFloor: profile.lShift,
            highlightRolloff: profile.lScale,
            sunHalation: 0,
          },
        },
      ],
    },
    availableRegimes: [{ id: regimeId, label: profile.name || "Balanced" }],
    items: [],
  };
}

export function adaptColabReadiness(report: ColabReadinessReport): LoraColabReadiness {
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
          baseModelReady: false,
          baseModelPath: "",
          gpuName: report.gpuName ?? "",
          vramUsedMiB: 0,
          vramFreeMiB: report.vramTotalMib,
          vramTotalMiB: report.vramTotalMib,
          comfyRunning: false,
          comfyQueueRunning: 0,
          trainRunning: false,
          trainPid: null,
          remoteCheckpoints: [],
        }
      : null,
    probeError: report.sessionAvailable ? "" : report.detail,
  };
}
