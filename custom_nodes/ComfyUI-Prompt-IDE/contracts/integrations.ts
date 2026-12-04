/**
 * Prompt IDE 的集成契约。
 * 定义本地词库、语义搜索、Majoor 图库与 LoRA Manager 适配层共享的接口。
 */
import type { ApiError, ApiResult, DocumentStore, ItemDraft, InsertItemsCommand } from './document';
import type { HostTarget } from './host';

export type ProviderId = 'keyword' | 'semantic' | 'majoor' | 'lora-manager';
export type ProviderState = 'disabled' | 'not_installed' | 'idle' | 'loading' | 'ready' | 'error';
export type InstallPhase = 'runtime' | 'source' | 'dependencies' | 'data' | 'model' | 'warming';

export interface ProviderStatus {
  id: ProviderId;
  state: ProviderState;
  capabilities: string[];
  installedRevision?: string;
  phase?: InstallPhase;
  /** 下载时才给出；无法确定总量时仅显示阶段。 */
  progress?: { completedBytes: number; totalBytes?: number };
  error?: ApiError;
}

export interface IntegrationStatus {
  providers: ProviderStatus[];
}

export type IntegrationErrorCode =
  | 'PROVIDER_NOT_INSTALLED'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_LOADING'
  | 'INSTALL_FAILED'
  | 'DATASET_INCOMPLETE'
  | 'DATASET_MISMATCH'
  | 'MODEL_UNAVAILABLE'
  | 'SEMANTIC_TIMEOUT'
  | 'UPSTREAM_INVALID_RESPONSE'
  | 'UPSTREAM_REJECTED'
  | 'UPSTREAM_RATE_LIMITED'
  | 'NO_VALID_SEED_TAGS'
  | 'ASSET_NOT_FOUND'
  | 'ASSET_STAGE_FAILED'
  | 'MODEL_NOT_IN_HOST'
  | 'MODEL_AMBIGUOUS'
  | 'WORKFLOW_CHANGED';

export type TagCategory = 'General' | 'Artist' | 'Copyright' | 'Character' | 'Meta' | 'Unknown';
export type SemanticCategory = Exclude<TagCategory, 'Unknown'>;
export type TagProvider = 'keyword' | 'danbooru-semantic' | 'danbooru-related' | 'scene-to-tags';

export interface TagCandidate {
  /** provider 与 canonical 组成的候选 ID；插入后另生成作品词条 ID。 */
  id: string;
  canonical: string;
  displayText: string;
  translation?: string;
  category: TagCategory;
  aliases?: string[];
  aliasFrom?: string;
  count?: number;
  score?: number;
  wiki?: string;
  source: {
    provider: TagProvider;
    upstreamRevision: string;
    query?: string;
  };
}

export interface KeywordRequest {
  query: string;
  limit?: number;
  categories?: TagCategory[];
}

export interface SemanticRequest {
  query: string;
  limit?: number;
  includeSensitive?: boolean;
  categories?: SemanticCategory[];
}

export interface RelatedRequest {
  tags: string[];
  limit?: number;
  includeSensitive?: boolean;
  categories?: SemanticCategory[];
}

export interface CandidatePage {
  items: TagCandidate[];
  keywords?: string[];
  corrections?: Record<string, string>;
  /** 上游 search/related 没有分页 cursor。 */
  moreAvailable: false;
}

export interface CandidateSelection {
  candidate: TagCandidate;
  /** 用户显式编辑插入文案时提供；未提供则逐字使用 canonical。 */
  insertionText?: string;
}

export interface TagDiscovery {
  searchKeywords(request: KeywordRequest, signal?: AbortSignal): Promise<TagCandidate[]>;
  searchSemantic(request: SemanticRequest, signal?: AbortSignal): Promise<ApiResult<CandidatePage>>;
  relatedTags(request: RelatedRequest, signal?: AbortSignal): Promise<ApiResult<CandidatePage>>;
  toItemDraft(selection: CandidateSelection): ItemDraft;
  createInsertCommand(
    target: InsertItemsCommand['target'],
    selections: CandidateSelection[],
  ): InsertItemsCommand;
}

export interface MajoorFileLocator {
  filename: string;
  subfolder: string;
  type: 'input' | 'output' | 'temp' | 'custom';
  /** custom 必填；仅浏览 Majoor 已注册的素材根目录。 */
  rootId?: string;
}

export interface ImageCandidate {
  provider: 'majoor';
  id?: number;
  file: MajoorFileLocator;
  name: string;
  filepath?: string;
  thumbnailUrl: string;
  previewUrl: string;
  width?: number;
  height?: number;
  modifiedAt?: number;
  rating?: number;
  tags: string[];
  hasWorkflow: boolean;
}

export interface ImageQuery {
  query: string;
  scope: 'input' | 'output' | 'custom';
  customRootId?: string;
  subfolder?: string;
  offset: number;
  limit: number;
  sort: 'mtime_desc' | 'mtime_asc' | 'name_asc' | 'rating_desc';
}

export interface ImagePage {
  items: ImageCandidate[];
  offset: number;
  limit: number;
  total: number;
  nextOffset: number | null;
}

export interface StagedInput {
  filename: string;
  subfolder: string;
  type: 'input';
  /** `${subfolder}/${filename} [input]`；无目录时不加前导斜杠。 */
  widgetValue: string;
}

export interface PromptPairCandidate {
  label: string;
  positive: string;
  negative: string;
  sourceNodeId?: string;
}

export interface ExternalGeneration {
  provider: 'majoor';
  asset: ImageCandidate;
  workflow?: Record<string, unknown>;
  apiPrompt?: Record<string, unknown>;
  /** 多采样阶段分别保留，由用户选择要恢复的一组。 */
  promptPairs: PromptPairCandidate[];
  promptIdeSnapshot?: unknown;
  rawMetadata: Record<string, unknown>;
}

export interface ImageLibrary {
  listImages(query: ImageQuery, signal?: AbortSignal): Promise<ApiResult<ImagePage>>;
  stageImage(image: ImageCandidate, signal?: AbortSignal): Promise<ApiResult<StagedInput>>;
  getGeneration(image: ImageCandidate, signal?: AbortSignal): Promise<ApiResult<ExternalGeneration>>;
  /** 显式传入发起操作的会话，异步暂存完成后仍使用同一 store。 */
  applyReference(image: ImageCandidate, target: HostTarget, store: DocumentStore): Promise<ApiResult<StagedInput>>;
}

export type ModelKind = 'lora' | 'checkpoint';

export interface ModelCandidate {
  provider: 'lora-manager';
  id: string;
  kind: ModelKind;
  name: string;
  fileName: string;
  folder: string;
  filePath: string;
  relativePath: string;
  previewUrl?: string;
  baseModel?: string;
  sha256?: string;
  triggerWords: string[];
  tags: string[];
  favorite: boolean;
}

export interface ModelQuery {
  kind: ModelKind;
  query: string;
  page: number;
  pageSize: number;
  baseModel?: string;
}

export interface ModelPage {
  items: ModelCandidate[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface ModelDetails {
  model: ModelCandidate;
  description?: string;
  triggerWords: string[];
  partial: boolean;
  offline: boolean;
}

export interface ModelLibrary {
  listModels(query: ModelQuery, signal?: AbortSignal): Promise<ApiResult<ModelPage>>;
  getModelDetails(model: ModelCandidate, signal?: AbortSignal): Promise<ApiResult<ModelDetails>>;
  /** 精确匹配宿主 combo 候选，返回待写值；调用方通过 dispatchCombined 应用。 */
  resolveModelInput(model: ModelCandidate, target: HostTarget): Promise<ApiResult<{ value: string }>>;
  triggerWordDrafts(model: ModelCandidate, selectedWords: string[]): ItemDraft[];
}

export interface LlmSettings {
  enabled: boolean;
  baseUrl: string;
  model: string;
  timeoutSeconds: number;
  hasApiKey: boolean;
  apiKeyPreview: string;
}

export interface LlmSettingsPatch {
  enabled?: boolean;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  timeoutSeconds?: number;
}

export interface LlmTestResult {
  ok: boolean;
  latencyMs: number;
  model: string;
  message: string;
}

export interface SceneTagAlternative {
  canonical: string;
  translation?: string;
  category: TagCategory;
  count?: number;
  score: number;
}

export interface SceneTagMatch {
  id: string;
  canonical: string;
  displayText: string;
  translation?: string;
  category: TagCategory;
  count?: number;
  score: number;
  sourceQuery: string;
  matchKind: 'exact' | 'alias' | 'semantic';
  alternatives: SceneTagAlternative[];
}

export interface SceneTagGroup {
  groupKey: string;
  groupTitle: string;
  items: SceneTagMatch[];
}

export interface SceneToTagsRequest {
  description: string;
  includeSensitive?: boolean;
  useLlm?: boolean;
}

export interface SceneToTagsResponse {
  engine: string;
  fallbackReason?: string;
  groups: SceneTagGroup[];
  negative: SceneTagMatch[];
}
