import type { StoredCollection } from "@comfy-workbench/protocol";
import { readStorageJson, writeStorageJson } from "@/lib/storage";
import type {
  CollectionSummary,
  PromptCollection,
  PromptScene,
  StudioInboundDraft,
} from "@/studio/contracts/document";
import { createScene, tokensFromRaw } from "@/studio/document/model";
import type { Translate } from "@/i18n/catalog";

export const ACTIVE_COLLECTION_KEY = "comfystudio.activeCollectionId.v1";

export type CollectionDraft = { document: PromptCollection; revision: string };

function draftKey(id: string): string {
  return `comfystudio.collectionDraft.${id}`;
}

export function readStoredDraft(id: string): CollectionDraft | null {
  const stored = readStorageJson<CollectionDraft | null>(draftKey(id), null);
  return stored?.document?.id === id ? stored : null;
}

export function writeStoredDraft(id: string, draft: CollectionDraft | null): void {
  writeStorageJson(draftKey(id), draft);
}

export function toCollectionSummary(
  collection: PromptCollection,
  revision: string,
  updatedAt: string,
): CollectionSummary {
  return {
    id: collection.id,
    title: collection.title,
    activeSceneId: collection.activeSceneId ?? collection.scenes[0]?.id ?? "",
    sceneCount: collection.scenes.length,
    workflowName: collection.workflowName ?? undefined,
    characterLora: collection.modelBinding?.characterLora?.name,
    revision,
    createdAt: updatedAt,
    updatedAt,
    scenes: collection.scenes.map((scene) => ({
      id: scene.id,
      title: scene.title,
      folderId: scene.folderId,
      workflowName: scene.workflow?.workflowName ?? undefined,
      tagCount: scene.sections.reduce((acc, sec) => acc + sec.tokens.length, 0),
      updatedAt: scene.updatedAt,
    })),
  };
}

export function replaceCollectionSummary(
  prev: CollectionSummary[],
  stored: StoredCollection,
): CollectionSummary[] {
  return prev.map((item) =>
    item.id === stored.collection.id ? toCollectionSummary(stored.collection, stored.revision, stored.updatedAt) : item,
  );
}

export function buildInboundScene(draft: StudioInboundDraft, t: Translate): PromptScene {
  const origin = { kind: "import" as const, source: draft.source, field: "positive" };
  const scene = createScene(draft.title || t("studio.importedScene"), [t("studio.importedTags")], t);
  scene.sections = scene.sections.map((section, index) =>
    index === 0 ? { ...section, tokens: tokensFromRaw(draft.positive, origin) } : section,
  );
  scene.negative = tokensFromRaw(draft.negative, {
    kind: "import",
    source: draft.source,
    field: "negative",
  });
  return scene;
}
