import type { ArchivedRun, RunOutputStage } from "@/api/history";
import type { NsfwVerdict, RemoteStudioMedia } from "@/lib/nsfw";

type GallerySourceKind = "local" | "remote" | "archived";
export type ModelSourceKind = "local" | "remote" | "remote_cached" | "lora_output";

export interface GalleryItem {
  id: string;
  scope: "output" | "input";
  filename: string;
  subfolder: string;
  relativePath: string;
  sizeBytes: number;
  modifiedAt: number;
  thumbUrl: string;
  imageUrl: string;
  hasMetadata: boolean;
  width?: number;
  height?: number;
  source?: GallerySourceKind;
  localSha256?: string;
  remote?: RemoteStudioMedia;
  nsfw?: NsfwVerdict | null;
  stage?: RunOutputStage;
}

interface GallerySourceInfo {
  localDir: string | null;
  localCount: number;
  archivedCount: number;
  remoteCount: number;
  activeInstance: {
    name: string;
    kind: string;
    online: boolean;
  } | null;
}

export interface GalleryListResponse {
  items: GalleryItem[];
  total: number;
  offset: number;
  limit: number;
  nextOffset: number | null;
  sourceInfo?: GallerySourceInfo;
}

export interface SyncGalleryOutputsResponse {
  syncedCount: number;
  skippedCount: number;
  totalRemote: number;
}

export interface ImageMetadataResponse {
  item: GalleryItem;
  positive: string;
  negative: string;
  parameters: Record<string, string | number | boolean>;
  collectionId?: string;
  sceneId?: string;
  workflowName?: string;
  submissionId?: string;
  runRecord?: ArchivedRun | null;
}

export interface StagedInputResponse {
  filename: string;
  subfolder: string;
  relativePath: string;
  widgetValue: string;
  imageUrl: string;
  thumbUrl: string;
  sha256?: string;
  assetThumbUrl?: string;
  assetImageUrl?: string;
}

interface ModelTagCount {
  tag: string;
  count: number;
}

interface ModelCatalogItem {
  id: string;
  kind: "lora" | "checkpoint";
  name: string;
  relativePath: string;
  triggerWords: string[];
  topTags: ModelTagCount[];
  sizeBytes: number;
  modifiedAt: number;
  baseModel?: string;
  previewUrl?: string;
  sources?: ModelSourceKind[];
  availableOnActive?: boolean;
  projectName?: string;
  nsfw?: NsfwVerdict | null;
}

interface ModelSourceInfo {
  localDir: string | null;
  localCount: number;
  loraOutputCount: number;
  activeInstance: {
    name: string;
    kind: string;
    online: boolean;
    count: number;
  } | null;
  remoteCache: {
    instanceName: string;
    updatedAt: string;
    count: number;
  } | null;
}

export interface ModelCatalogResponse {
  items: ModelCatalogItem[];
  total: number;
  sourceInfo?: ModelSourceInfo;
}
