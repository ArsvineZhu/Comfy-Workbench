export interface BackendConfig { baseUrl: string; token: string }
export interface BackendHealth { ok: boolean; version: string }
export interface ModelStatus { id: string; name: string; installed: boolean; path: string | null; sizeBytes: number; expectedBytes: number }
export interface Asset { sha256: string; sourcePath: string; width: number; height: number; mimeType: string; sizeBytes: number; createdAt: string; updatedAt: string; imageUrl: string }
export interface Tag { category: string; tag: string; score: number; chinese: string; isNsfw: boolean }
export interface SearchTag { tag: string; chinese: string; isNsfw: boolean }
export interface Swatch { hex: string; r: number; g: number; b: number; fraction: number }
export interface Palette { isSubject: boolean; coverage: number; averageHex: string; selectedAverageHex: string; swatches: Swatch[] }
export interface AssetDetail { asset: Asset; tags: Tag[]; palette: Palette | null }
export interface PromptWork { id: string; title: string; positive: string; negative: string; notes: string; linkedAssets: string[]; createdAt: string; updatedAt: string }
export interface PromptInput { id: string | null; title: string; positive: string; negative: string; notes: string; linkedAssets: string[] }
export interface Instance { id: string; kind: string; name: string; url: string; online: boolean; checkpoints: string[]; loras: string[]; hardware: unknown }
export interface RunInput { instanceUrl: string; checkpoint: string; positive: string; negative: string; loraName: string | null; loraStrength: number; width: number; height: number; steps: number; cfg: number; seed: number | null; promptWorkId: string | null; inputAssetSha256: string | null }
export interface Run { runId: string; instanceId: string; workflowName: string; promptWorkId: string | null; inputAssetSha256: string | null; outputAssetSha256: string | null; status: string; createdAt: string; outputImageUrl: string | null }
export interface LoraProject { name: string; preset: 'locon' | 'lora'; baseModel: string; triggerWord: string; itemCount: number; updatedAt: string }
export interface LoraItem { sha256: string; groupFolder: string; captionOverride: string | null; excluded: boolean; imageUrl: string; tagsPreview: string[] | string }
export interface TrainPlan { preset: string; imageCount: number; batchSize: number; gradAccum: number; stepsPerEpoch: number; maxTrainEpochs: number; totalSteps: number; lrWarmupSteps: number; saveEveryNEpochs: number; trainConfigPath: string }
export interface LoraDetail { project: LoraProject; items: LoraItem[]; auditReport: string; planSummary: TrainPlan | null }
export interface LoraItemInput { sha256: string; groupFolder: string; captionOverride: string | null; excluded: boolean }
