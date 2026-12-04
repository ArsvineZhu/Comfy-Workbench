export type StudioTab = "vision" | "prompts" | "lora" | "compute";

export type ComputeTarget = "cloud" | "local";
export type VisionComputeMode = "auto" | "cloud" | "local";
export type GpuPreset = "L4" | "A100" | "T4";
export type Locale = "zh-CN" | "en-US";
export type AppearanceMode = "dark" | "light" | "system";
export type PalettePreset = "graphite" | "slate" | "warm" | "oled";
export type AccentPreset = "blue" | "indigo" | "emerald" | "amber" | "rose";
export type UiFontPreset = "system" | "inter" | "noto" | "serif" | "custom";
export type MonoFontPreset = "system" | "jetbrains" | "cascadia" | "fira" | "sarasa" | "custom";
export type TagFontPreset = "ui" | "mono" | "inter" | "jetbrains" | "cascadia" | "fira" | "sarasa" | "custom";
export type UiFontSize = "compact" | "normal" | "comfortable";
export type MonoFontSize = "11" | "12" | "13" | "14";
export type TagFontSize = "10" | "11" | "12" | "13" | "14";

export interface BackendConfig {
  baseUrl: string;
  token: string;
  spawnError?: string | null;
}

export interface StudioSettings {
  computeTarget: ComputeTarget;
  visionCompute: VisionComputeMode;
  defaultGpu: GpuPreset;
  defaultStageProfile: string;
  locale: Locale;
  appearance: AppearanceMode;
  palette: PalettePreset;
  accent: AccentPreset;
  uiFont: UiFontPreset;
  uiFontCustom: string;
  monoFont: MonoFontPreset;
  monoFontCustom: string;
  uiFontSize: UiFontSize;
  monoFontSize: MonoFontSize;
  tagFont: TagFontPreset;
  tagFontCustom: string;
  tagFontSize: TagFontSize;
}

export interface SystemInfo {
  dataDir: string;
  repoRoot: string;
  loraProjectsDir: string;
  blobsDir: string;
  settings: StudioSettings;
}

export interface JobSummary {
  id: string;
  kind: string;
  label: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  startedAt: string;
  finishedAt: string | null;
  lineCount: number;
  error: string | null;
}

export interface JobSnapshot {
  id: string;
  kind: string;
  label: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  startedAt: string;
  finishedAt: string | null;
  lines: string[];
  nextOffset: number;
  trainProgress?: LoraRemoteTrainProgress | null;
  waitingInput?: boolean;
  inputPrompt?: string | null;
  actionUrl?: string | null;
  result: Record<string, unknown> | null;
  error: string | null;
}

export interface ModelStatus {
  id: string;
  name: string;
  installed: boolean;
  path: string;
  sizeBytes: number;
  expectedBytes: number | null;
}

export interface AssetSummary {
  sha256: string;
  sourcePath: string;
  resolvedPath?: string;
  width: number;
  height: number;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  updatedAt: string;
  imageUrl: string;
  maskUrl: string | null;
}

export interface AssetTag {
  category: string;
  tag: string;
  score: number;
  chinese: string;
  isNsfw: boolean;
}

export interface PaletteSwatch {
  hex: string;
  r: number;
  g: number;
  b: number;
  fraction: number;
}

export interface AssetPalette {
  isSubject: boolean;
  coverage: number;
  averageHex: string;
  selectedAverageHex: string;
  swatches: PaletteSwatch[];
}

export interface ComputeReceipt {
  backend: "cloud" | "local" | "cached";
  session: string | null;
  fallbackReason: string | null;
}

export interface AssetDetail {
  asset: AssetSummary;
  tags: AssetTag[];
  palette: AssetPalette | null;
  compute?: ComputeReceipt;
}

export interface TagSearchHit {
  tag: string;
  chinese: string;
  isNsfw: boolean;
}

export interface TagTranslationEntry {
  chinese: string;
  isNsfw: boolean;
}

export interface PromptWork {
  id: string;
  title: string;
  positive: string;
  negative: string;
  notes: string;
  linkedAssets: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ArchivedRunOutput {
  filename: string;
  subfolder: string;
  type: string;
  nodeExecutionId: string;
  cached: boolean;
  localSha256: string | null;
  localImageUrl?: string | null;
}

export interface ArchivedRun {
  submissionId: string;
  instanceKind: string;
  instanceName: string;
  workflowId: string;
  state: string;
  createdAt: string;
  updatedAt: string;
  title: string;
  positive: string;
  negative: string;
  documents: Record<string, unknown>[];
  outputs: ArchivedRunOutput[];
}

export interface ComfyInstance {
  id: string;
  kind: "colab" | "local";
  name: string;
  url: string;
  online: boolean;
  checkpoints: string[];
  loras: string[];
  hardware: unknown;
}

export interface ComputeUsage {
  balance: number;
  rateHourly: number;
  activeAssignments: number;
  estimatedHours: number | null;
}

export interface LocalConfigInfo {
  mode: string;
  comfyRoot: string;
  port: number;
  listen: string;
  installed: boolean;
}

export interface ComputeStatus {
  defaultTarget: ComputeTarget;
  defaultGpu: GpuPreset;
  defaultStageProfile: string;
  colabAvailable: boolean;
  usage: ComputeUsage | null;
  usageError: string;
  instances: ComfyInstance[];
  activeComfyUrl: string;
  localConfig: LocalConfigInfo | null;
}

export interface LoraMaskRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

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

export interface LoraProjectPaths {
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
  imageUrl: string;
  tagsPreview: string[];
  tags?: string[];
  tagCount?: number;
  maskRects?: LoraMaskRect[];
}

export interface LoraAuditSummary {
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

export interface LoraProjectDetail {
  project: LoraProject;
  paths: LoraProjectPaths;
  items: LoraItem[];
  auditReport: string | null;
  auditData: LoraAuditData | null;
  planSummary: LoraPlan | null;
}

export interface ComputePreflight {
  colabCli: { ready: boolean; path: string; error: string };
  sshClient: { ready: boolean; path: string };
  sshKey: { ready: boolean; path: string };
  googleAuth: { authenticated: boolean; source: string; detail: string };
  hfTokenConfigured: boolean;
  manifestReady: boolean;
}

export interface LoraBaseModelOption {
  id: string;
  filename: string;
  group: string;
  predictionType: "eps" | "v_prediction";
  sizeHint: string;
  url: string;
}

export interface LoraRemoteTrainProgress {
  resumed: boolean;
  resumeBaseStep: number;
  sessionStep: number;
  cumulativeStep: number;
  totalSteps: number;
  currentEpoch: number | null;
  totalEpochs: number | null;
  percent: number;
  secPerIt: number | null;
  avrLoss: number | null;
  etaSeconds: number | null;
}

export interface LoraColabRemoteReadiness {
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
