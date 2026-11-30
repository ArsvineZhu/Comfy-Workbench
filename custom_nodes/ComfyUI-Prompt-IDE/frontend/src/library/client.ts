import { requestJson } from "../http";
import type {
  ApiResult, AssetSummary, EditorBinding, FrozenPromptDocument, Id, ImportBundle, ImportBundleRequest,
  ImportBundleResult, ListResult, Revision, SaveAssetRequest, SaveWorkRequest, StoredAsset, StoredWork,
  TrashResult, WorkSummary,
} from "../document/types";

type WorksQuery = { q?: string; cursor?: string; limit?: number };
type AssetsQuery = WorksQuery & { scope?: string; category?: string };

export interface StoredBinding {
  workflowId: string;
  nodeLocatorId: string;
  freeze: FrozenPromptDocument;
  savedWorkId: Id | null;
  savedRevision: Revision | null;
  revision: Revision;
  updatedAt: string;
}

export interface LibraryClient {
  listAssets(query: AssetsQuery): Promise<ApiResult<ListResult<AssetSummary>>>;
  getAsset(id: Id): Promise<ApiResult<StoredAsset>>;
  saveAsset(request: SaveAssetRequest, revision: Revision | null): Promise<ApiResult<StoredAsset>>;
  listWorks(query: WorksQuery): Promise<ApiResult<ListResult<WorkSummary>>>;
  getWork(id: Id): Promise<ApiResult<StoredWork>>;
  saveWork(request: SaveWorkRequest, revision: Revision | null): Promise<ApiResult<StoredWork>>;
  trash(kind: "asset" | "work", id: Id, revision: Revision): Promise<ApiResult<TrashResult>>;
  restore(undoToken: Id): Promise<ApiResult<{ kind: "asset" | "work"; id: Id }>>;
  exportBundle(assetIds: Id[], workIds: Id[]): Promise<ApiResult<ImportBundle>>;
  importBundle(request: ImportBundleRequest): Promise<ApiResult<ImportBundleResult>>;
  getBinding(binding: EditorBinding): Promise<ApiResult<StoredBinding>>;
  saveBinding(binding: EditorBinding, freeze: FrozenPromptDocument, saved: StoredWork | null): Promise<ApiResult<StoredBinding>>;
  deleteBinding(binding: EditorBinding): Promise<ApiResult<{ deleted: boolean }>>;
}

const base = "/prompt-ide";
const entry = (kind: "asset" | "work", id: string) => `${base}/${kind}s/${encodeURIComponent(id)}`;
const bindingPath = (binding: EditorBinding) => {
  const query = new URLSearchParams({ workflowId: binding.workflowId, nodeLocatorId: binding.nodeLocatorId });
  return `${base}/bindings?${query}`;
};

function listing(kind: "asset" | "work", options: AssetsQuery): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(options)) if (value !== undefined && value !== "") query.set(name, String(value));
  return `${base}/${kind}s?${query}`;
}

function json(method: "POST" | "PUT", value: unknown, revision?: Revision | null): RequestInit {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (revision === null) headers.set("If-None-Match", "*");
  if (typeof revision === "string") headers.set("If-Match", `"${revision}"`);
  return { method, headers, body: JSON.stringify(value) };
}

export const libraryClient: LibraryClient = {
  listAssets: (query) => requestJson(listing("asset", query)),
  getAsset: (id) => requestJson(entry("asset", id)),
  saveAsset: (request, revision) => requestJson(entry("asset", request.asset.id), json("PUT", request, revision)),
  listWorks: (query) => requestJson(listing("work", query)),
  getWork: (id) => requestJson(entry("work", id)),
  saveWork: (request, revision) => requestJson(entry("work", request.freeze.document.id), json("PUT", request, revision)),
  trash: (kind, id, revision) => requestJson(entry(kind, id), { method: "DELETE", headers: { "If-Match": `"${revision}"` } }),
  restore: (token) => requestJson(`${base}/trash/${encodeURIComponent(token)}/restore`, json("POST", {})),
  exportBundle: (assetIds, workIds) => requestJson(`${base}/library/export`, json("POST", { assetIds, workIds })),
  importBundle: (request) => requestJson(`${base}/library/import`, json("POST", request)),
  getBinding: (binding) => requestJson(bindingPath(binding)),
  saveBinding: (binding, freeze, saved) => requestJson(`${base}/bindings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      workflowId: binding.workflowId,
      nodeLocatorId: binding.nodeLocatorId,
      freeze,
      savedWorkId: saved ? saved.freeze.document.id : null,
      savedRevision: saved ? saved.revision : null,
    }),
  }),
  deleteBinding: (binding) => requestJson(bindingPath(binding), { method: "DELETE" }),
};
