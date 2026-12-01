import type { ApiResult, EditorBinding, FrozenPromptDocument, Id, Revision, SaveWorkRequest, StoredWork } from "./types";

export interface StoredBinding {
  workflowId: string;
  nodeLocatorId: string;
  freeze: FrozenPromptDocument;
  savedWorkId: Id | null;
  savedRevision: Revision | null;
  revision: Revision;
  updatedAt: string;
}

export interface LibraryPersistence {
  getWork(id: Id): Promise<ApiResult<StoredWork>>;
  saveWork(request: SaveWorkRequest, revision: Revision | null): Promise<ApiResult<StoredWork>>;
  getBinding(binding: EditorBinding): Promise<ApiResult<StoredBinding>>;
  saveBinding(binding: EditorBinding, freeze: FrozenPromptDocument, saved: StoredWork | null): Promise<ApiResult<StoredBinding>>;
}

let adapter: LibraryPersistence | undefined;

export function configureLibraryPersistence(next: LibraryPersistence): void {
  adapter = next;
}

export function getLibraryPersistence(): LibraryPersistence {
  if (!adapter) {
    throw new Error("Library persistence adapter is not configured.");
  }
  return adapter;
}
