/**
 * Prompt IDE 的持久化与模块交界契约。
 * 实现位于 frontend/src/document/ 与 prompt_ide/。
 * 字符串始终保存原文。位置均为 UTF-16 code unit 的半开区间。
 */
import type { HostInputs, HostInputValue, HostTarget } from "./host";

export type Id = string; // 新对象由 crypto.randomUUID() 创建；文件中为 UUID。
export type Revision = string; // 服务端签发的不透明 ETag，不参与提示词编译。
export type ISODateTime = string;
export type Polarity = "positive" | "negative";
export type Pair<T> = { positive: T; negative: T };
export interface TextRange { start: number; end: number }

export interface ApiError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  retryable: boolean;
  upstreamCode?: string | number;
}
export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };
export type FetchApi = (path: string, init?: RequestInit) => Promise<Response>;
export declare function configureHttp(fetchApi: FetchApi): void;
export declare function fetchApi(path: string, init?: RequestInit): Promise<Response>;
export declare function requestJson<T>(path: string, init?: RequestInit): Promise<ApiResult<T>>;

/** 软分类：key 可自定义；label 为用户显示文本，不进入输出。 */
export interface Facet { key: string; label: string }
export interface Scope extends Facet { subjectId?: string }

/** 上游对象的引用。实际图像、模型文件及加载参数归原工具和工作流所有。 */
export interface ExternalReference {
  kind: "image" | "model" | "workflow";
  provider: string;
  id: string;
  name?: string;
  fileName?: string;
}

export type ItemOrigin =
  | { kind: "manual" }
  | {
      kind: "import";
      source: string;
      workflowId?: string;
      nodeId?: string;
      field?: string;
      originalRange?: TextRange;
    }
  | {
      kind: "search";
      provider: string;
      query?: string;
      externalId?: string;
    }
  | { kind: "model-trigger"; provider: string; modelId: string };

export type ItemInterpretation =
  | { kind: "opaque" }
  | { kind: "tag"; canonical?: string };

export interface ItemDraft {
  raw: string;
  interpretation?: ItemInterpretation;
  origin?: ItemOrigin;
  categories?: Facet[];
}

export interface PromptItem {
  id: Id;
  /** 本词条拥有前分隔符。null 使用所属 TokenRun.separator；首个输出项忽略它。 */
  before: string | null;
  raw: string;
  enabled: boolean;
  locked: boolean;
  redacted?: boolean;
  interpretation: ItemInterpretation;
  origin: ItemOrigin;
  categories: Facet[];
}

export interface RunBase {
  id: Id;
  before: string | null;
  enabled: boolean;
  locked: boolean;
  redacted?: boolean;
  origin: ItemOrigin;
}

/** 导入、未知语法、自然语言都可以只用这一种片段。 */
export interface OpaqueRun extends RunBase { kind: "opaque"; raw: string }

/** 唯一的结构化层，不允许递归嵌套。括号等语法仍在 item.raw 中。 */
export interface TokenRun extends RunBase {
  kind: "tokens";
  prefix: string;
  suffix: string;
  separator: string;
  items: PromptItem[];
}
export type PromptRun = OpaqueRun | TokenRun;

export interface PromptLane {
  enabled: boolean;
  separator: string;
  runs: PromptRun[];
}

export interface PromptGroup {
  id: Id;
  title: string;
  note?: string;
  scope: Scope;
  categories: Facet[];
  enabled: boolean;
  locked: boolean;
  redacted?: boolean;
  before: Pair<string | null>;
  lanes: Pair<PromptLane>;
}

export interface PromptContent {
  groupSeparator: Pair<string>;
  groups: PromptGroup[];
}

export interface PromptAsset {
  kind: "prompt-ide.asset";
  id: Id;
  title: string;
  description: string;
  tags: string[];
  content: PromptContent;
  references: ExternalReference[];
}

export interface AssetSnapshot { revision: Revision; asset: PromptAsset }
export interface BlockBase {
  id: Id; // 文档内的实例 ID；同一资产可有多个实例。
  label: string | null;
  slot: string | null; // 用户可命名，例如 camera；只用于选择替换目标。
  enabled: boolean;
  locked: boolean;
  redacted?: boolean;
  before: Pair<string | null>;
}
export interface LocalBlock extends BlockBase { kind: "local"; content: PromptContent }
export interface AssetBlock extends BlockBase {
  kind: "asset";
  pinned: AssetSnapshot;
  /** 本作品当前内容的物化副本。null 表示使用 pinned.asset.content。 */
  working: PromptContent | null;
}
export type PromptBlock = LocalBlock | AssetBlock;

export interface PromptDocument {
  kind: "prompt-ide.document";
  id: Id;
  title: string;
  blockSeparator: Pair<string>;
  blocks: PromptBlock[];
  references: ExternalReference[];
}

export interface BlockLocator { instanceId: Id }
export interface GroupLocator extends BlockLocator { groupId: Id }
export interface LaneLocator extends GroupLocator { polarity: Polarity }
export interface RunLocator extends LaneLocator { runId: Id }
export interface ItemLocator extends RunLocator { itemId: Id }
export type EditableLocator =
  | ({ kind: "opaque-run" } & RunLocator)
  | ({ kind: "item" } & ItemLocator);
export type NodeLocator =
  | ({ kind: "block" } & BlockLocator)
  | ({ kind: "group" } & GroupLocator)
  | ({ kind: "lane" } & LaneLocator)
  | ({ kind: "run" } & RunLocator)
  | ({ kind: "item" } & ItemLocator);

export interface SourceMapSegment extends TextRange {
  owner: NodeLocator;
  part: "raw" | "before" | "prefix" | "suffix" | "default-separator";
  /** raw 字段内的位置；分隔符片段可省略。 */
  rawRange?: TextRange;
  origin?: ItemOrigin;
}
export type PromptSourceMap = Pair<SourceMapSegment[]>;
export interface DocumentDiagnostic {
  code: "DUPLICATE_TEXT" | "POSITIVE_NEGATIVE_TEXT" | "POSSIBLE_CONFLICT" | "OPAQUE_SYNTAX"
    | "UNMATCHED_DELIMITER" | "MISMATCHED_DELIMITER" | "POSSIBLE_LITERAL_PARENTHESIS";
  severity: "info" | "warning";
  message: string;
  targets: NodeLocator[];
  /** Optional UTF-16 range in the exact compiled text of the affected side. */
  location?: { polarity: Polarity; outputRange: TextRange };
}
export interface CompiledPrompt {
  positive: string;
  negative: string;
  sourceMap: PromptSourceMap;
  diagnostics: DocumentDiagnostic[];
}
export interface FreezeContext { freezeId: Id; createdAt: ISODateTime }
export interface FrozenPromptDocument extends FreezeContext {
  document: PromptDocument;
  positive: string;
  negative: string;
  sourceMap: PromptSourceMap;
}

/** runId=null 表示在目标侧末尾创建 TokenRun。afterItemId=null 表示在现有 run 首部插入。 */
export interface InsertTarget extends LaneLocator { runId: Id | null; afterItemId: Id | null }
export interface InsertItemsCommand { type: "insert-items"; target: InsertTarget; items: ItemDraft[] }
export interface EditRawCommand { type: "edit-raw"; target: EditableLocator; raw: string }
export interface SetWeightCommand {
  type: "set-weight";
  target: ItemLocator;
  mode: "edit-outer" | "wrap";
  value: string | null; // 十进制、有限、>=0；null 仅用于移除已识别的最外层权重。
}
export interface SetEnabledCommand { type: "set-enabled"; target: NodeLocator; enabled: boolean }
export interface SetLockedCommand {
  type: "set-locked";
  target: Exclude<NodeLocator, { kind: "lane" }>;
  locked: boolean;
}
export interface SetRedactedCommand {
  type: "set-redacted";
  target: Exclude<NodeLocator, { kind: "lane" }>;
  redacted: boolean;
}
export interface RemoveCommand {
  type: "remove";
  target: Exclude<NodeLocator, { kind: "lane" }>;
}
export interface MoveItemCommand { type: "move-item"; source: ItemLocator; target: InsertTarget }
export interface MoveGroupCommand {
  type: "move-group";
  target: GroupLocator;
  afterGroupId: Id | null;
  destinationInstanceId?: Id;
}
export interface MoveBlockCommand { type: "move-block"; instanceId: Id; afterInstanceId: Id | null }

export interface GroupDraft {
  title: string;
  scope: Scope;
  categories: Facet[];
  items: Pair<ItemDraft[]>;
}
export interface InsertBlockCommand {
  type: "insert-block";
  afterInstanceId: Id | null;
  payload:
    | { kind: "asset"; snapshot: AssetSnapshot; slot?: string }
    | { kind: "local"; label: string; groups: GroupDraft[] };
}
export interface InsertGroupCommand {
  type: "insert-group";
  instanceId: Id;
  afterGroupId: Id | null;
  group: GroupDraft;
}
export type SetMetadataCommand =
  | { type: "set-metadata"; target: { kind: "document" }; title: string }
  | { type: "set-metadata"; target: { kind: "block" } & BlockLocator; label: string | null; slot: string | null }
  | { type: "set-metadata"; target: { kind: "group" } & GroupLocator; title: string; scope: Scope; categories: Facet[]; note?: string }
  | { type: "set-metadata"; target: { kind: "item" } & ItemLocator; categories: Facet[] };

/** 使用原文偏移表达分段，不用重新拼写 raw；各范围加分隔符必须完整覆盖输入。 */
export interface LosslessPartition {
  sourceRaw: string;
  prefix: TextRange;
  items: Array<{ before: TextRange; raw: TextRange; interpretation: ItemInterpretation }>;
  suffix: TextRange;
}
export interface SplitRawRunCommand {
  type: "split-raw-run";
  target: RunLocator;
  partition: LosslessPartition;
}
export interface ReplacePresetCommand { type: "replace-preset"; instanceId: Id; snapshot: AssetSnapshot }
export interface ResetOverrideCommand {
  type: "reset-override";
  target:
    | ({ kind: "block" } & BlockLocator)
    | ({ kind: "group" } & GroupLocator)
    | ({ kind: "run" } & RunLocator)
    | ({ kind: "item" } & ItemLocator);
}
/** 明确的整段替换，保留作品 ID、标题与外部引用；一次撤销恢复整套结构。 */
export interface ReplaceEntirePromptCommand {
  type: "replace-entire-prompt";
  positive: string;
  negative: string;
}
export type EditCommand =
  | InsertItemsCommand | EditRawCommand | SetWeightCommand | SetEnabledCommand
  | SetLockedCommand | SetRedactedCommand | RemoveCommand | MoveItemCommand | MoveGroupCommand
  | MoveBlockCommand | InsertBlockCommand | InsertGroupCommand | SetMetadataCommand
  | SplitRawRunCommand | ReplacePresetCommand | ResetOverrideCommand | ReplaceEntirePromptCommand;

export interface EditContext { newId: () => Id }
export interface DocumentChange {
  document: PromptDocument;
  changed: boolean;
  affected: NodeLocator[];
  focus?: NodeLocator;
}
export interface EditRejection {
  code: "LOCKED_TARGET" | "REDACTED_TARGET" | "TARGET_MISSING" | "TARGET_NOT_TOKEN_RUN" | "INVALID_PARTITION"
    | "INVALID_WEIGHT" | "SOURCE_IS_LOCAL" | "INVALID_DOCUMENT"
    | "HOST_INPUT_CHANGED" | "HOST_INPUT_UNAVAILABLE" | "HOST_WRITE_FAILED";
  message: string;
  targets: NodeLocator[];
  hostTargets?: HostTarget[];
}
export type EditResult = { ok: true; change: DocumentChange } | { ok: false; reason: EditRejection };

export interface RawPromptInput {
  positive: string;
  negative: string;
  origin: Pair<ItemOrigin>;
}
export interface ImportContext extends EditContext { documentId: Id; title: string }
export interface PartitionOptions { separators: Array<"," | ";" | "newline"> }
export type PartitionPreview =
  | { kind: "partition"; partition: LosslessPartition }
  | { kind: "opaque"; reason: string };
export type WeightInspection =
  | { kind: "outer-weight"; value: string; numericValue: number; numberRange: TextRange; contentRange: TextRange }
  | { kind: "unweighted" }
  | { kind: "opaque" };

export interface AssetDifference {
  path: string;
  kind: "added" | "removed" | "changed" | "moved";
  base: unknown;
  local: unknown;
  incoming: unknown;
}
export interface AssetComparison {
  instanceId: Id;
  base: AssetSnapshot;
  local: PromptContent;
  incoming: AssetSnapshot;
  differences: AssetDifference[];
}

export interface StoredAsset extends AssetSnapshot { updatedAt: ISODateTime }
export interface StoredWork { revision: Revision; updatedAt: ISODateTime; freeze: FrozenPromptDocument }
export interface AssetSummary {
  id: Id; title: string; description: string; tags: string[]; revision: Revision; updatedAt: ISODateTime;
}
export interface WorkSummary { id: Id; title: string; revision: Revision; updatedAt: ISODateTime }
export interface UnreadableEntry { id: string; code: string; message: string }
export interface ListResult<T> { items: T[]; nextCursor: string | null; unreadable?: UnreadableEntry[] }
export interface SaveAssetRequest { asset: PromptAsset }
export interface SaveWorkRequest { freeze: FrozenPromptDocument }
export interface TrashResult { kind: "asset" | "work"; id: Id; undoToken: Id }
export interface ImportBundle {
  kind: "prompt-ide.bundle";
  assets: AssetSnapshot[];
  works: FrozenPromptDocument[];
}
export interface ImportBundleRequest { bundle: ImportBundle; collisions: "copy" | "skip" }
export interface ImportBundleResult {
  imported: Array<{ kind: "asset" | "work"; sourceId: Id; id: Id }>;
  skipped: Array<{ kind: "asset" | "work"; id: Id }>;
}

/** 以下声明固定调用方契约，交付包不提供产品实现。 */
export declare class DocumentFormatError extends Error {
  readonly issues: Array<{ path: string; message: string }>;
}
export declare function validateDocument(value: unknown): PromptDocument;
export declare function validateAsset(value: unknown): PromptAsset;
export declare function validateFreeze(value: unknown): FrozenPromptDocument;
export declare function effectiveContent(block: PromptBlock): PromptContent;
export declare function importRawPrompt(input: RawPromptInput, context: ImportContext): PromptDocument;
export declare function compileDocument(document: PromptDocument): CompiledPrompt;
export declare function freezeDocument(document: PromptDocument, context: FreezeContext): FrozenPromptDocument;
export declare function applyCommand(document: PromptDocument, command: EditCommand, context: EditContext): EditResult;
export declare function previewPartition(raw: string, options?: PartitionOptions): PartitionPreview;
export declare function inspectWeight(raw: string): WeightInspection;
export declare function compareAssetRevision(document: PromptDocument, instanceId: Id, incoming: AssetSnapshot): AssetComparison;
export declare function forkDocument(document: PromptDocument, context: { documentId: Id; title: string }): PromptDocument;
export declare function extractAsset(document: PromptDocument, selection: GroupLocator[], context: { assetId: Id; title: string }): PromptAsset;

/** textarea 的 LF 展示投影；原文中的 CRLF/CR 仍在唯一 raw 字段内。 */
export interface TextAreaProjection { value: string; rawBoundaries: number[] }
export declare function projectTextarea(raw: string): TextAreaProjection;
export declare function spliceProjectedText(raw: string, displayRange: TextRange, replacementRaw: string): string;

export interface EditorSelection { target: NodeLocator | null; rawSelection?: TextRange }
export interface EditorBinding { workflowId: string; nodeLocatorId: string }
/** 只存在于本次编辑会话，不写入资产、作品或 FrozenPromptDocument。 */
export interface HostInputChange { target: HostTarget; before: HostInputValue; after: HostInputValue }
export interface HistoryFrame {
  freeze: FrozenPromptDocument;
  selection: EditorSelection;
  hostChanges?: HostInputChange[];
}
export type HistoryResult =
  | { ok: true; changed: boolean }
  | { ok: false; reason: EditRejection };
export interface DocumentSession {
  binding: EditorBinding;
  document: PromptDocument;
  frozen: FrozenPromptDocument;
  selection: EditorSelection;
  saved: StoredWork | null;
  past: HistoryFrame[];
  future: HistoryFrame[];
  dirty: boolean;
}
export interface DocumentStore {
  readonly session: DocumentSession;
  dispatch(command: EditCommand, options?: { coalesceKey?: string }): EditResult;
  dispatchCombined(command: EditCommand | null, changes: HostInputChange[]): EditResult;
  setSelection(selection: EditorSelection): void;
  /** 恢复为当前作品的一次可撤销编辑，保留当前作品 ID 与标题。 */
  restoreSnapshot(snapshot: FrozenPromptDocument): EditResult;
  undo(): HistoryResult;
  redo(): HistoryResult;
  save(): Promise<ApiResult<StoredWork>>;
  subscribe(listener: (session: DocumentSession) => void): () => void;
}
export type DocumentOpenSource = "saved-work" | "workflow" | "draft" | "generation";
export declare function createDocumentStore(initial: FrozenPromptDocument, saved: StoredWork | null, binding: EditorBinding, hostInputs?: HostInputs): DocumentStore;
export declare function configureEditorHost(hostInputs: HostInputs): void;
export declare function openWork(workId: Id, binding: EditorBinding, mode: "bind" | "copy"): Promise<ApiResult<DocumentStore>>;
export declare function openFrozenDocument(frozen: FrozenPromptDocument, source: DocumentOpenSource, binding: EditorBinding): DocumentStore;
export declare function activateDocument(binding: EditorBinding): DocumentStore;
export declare function forkCurrentDocument(store: DocumentStore, title: string): DocumentStore;
