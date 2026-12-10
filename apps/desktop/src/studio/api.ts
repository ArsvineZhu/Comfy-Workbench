import type { BatchSummary, PromptCollection, StoredCollection } from "@comfy-workbench/protocol";
import { workbenchApi } from "@/api/http";

const MAX_KEEPALIVE_BYTES = 48 * 1024;

export function updateCollectionWithKeepalive(
  id: string,
  collection: PromptCollection,
  expectedRevision?: string,
  keepalive = false,
): Promise<StoredCollection> {
  const safeKeepalive = keepalive && JSON.stringify(collection).length <= MAX_KEEPALIVE_BYTES;
  return workbenchApi.workflows.updateCollection(id, collection, {
    expectedRevision,
    keepalive: safeKeepalive,
  });
}

export async function updateBatchStatus(
  id: string,
  action: "resume" | "cancel",
): Promise<BatchSummary> {
  if (action === "cancel") {
    await workbenchApi.generation.cancelBatch(id);
    return workbenchApi.generation.getBatch(id);
  }
  return (await workbenchApi.generation.resumeBatch(id)).batch;
}
