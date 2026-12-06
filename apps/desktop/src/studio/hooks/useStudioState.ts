import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "@/api/http";
import { useDebouncedKeepaliveSave } from "@/hooks/useDebouncedKeepaliveSave";
import { readStorage, writeStorage } from "@/lib/storage";
import { errorMessage } from "@/lib/utils";
import { studioApi } from "@/studio/api";
import type {
  CollectionBundle,
  CollectionSummary,
  ImportBundleResult,
  PresetSummary,
  PromptBasePreset,
  PromptCollection,
  PromptScene,
  StudioInboundDraft,
} from "@/studio/contracts/document";
import type { WorkflowControlField } from "@/studio/contracts/workflow";
import { compileCollectionScene } from "@/studio/document/compile";
import { type EditHistory, createHistory, pushHistory, redoHistory, undoHistory } from "@/studio/document/history";
import {
  createCollection,
  createScene,
  createUuid,
  getActiveScene,
  nowIso,
  tokensFromRaw,
  updateSceneInCollection,
} from "@/studio/document/model";
import { type RestoreRunPayload, buildRestoredRunScene } from "@/studio/lib/workflowState";
import { useI18n } from "@/i18n";

const ACTIVE_COLLECTION_KEY = "comfystudio.activeCollectionId.v1";

function toSummary(collection: PromptCollection, revision: string, updatedAt: string): CollectionSummary {
  return {
    id: collection.id,
    title: collection.title,
    sceneCount: collection.scenes.length,
    workflowName: collection.workflowName,
    characterLora: collection.modelBinding?.characterLora?.name ?? null,
    revision,
    updatedAt,
  };
}

export function useStudioState(onNotify: (msg: string, tone?: "default" | "error") => void) {
  const { t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const [collections, setCollections] = useState<CollectionSummary[]>([]);
  const [presetSummaries, setPresetSummaries] = useState<PresetSummary[]>([]);
  const [presetsById, setPresetsById] = useState<Map<string, PromptBasePreset>>(() => new Map());
  const [presetRevisions, setPresetRevisions] = useState<Map<string, string>>(() => new Map());

  const [history, setHistory] = useState<EditHistory<PromptCollection> | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  const historyRef = useRef<EditHistory<PromptCollection> | null>(null);
  const presetsByIdRef = useRef<Map<string, PromptBasePreset>>(presetsById);
  presetsByIdRef.current = presetsById;
  const latestRevisionRef = useRef<string>("");
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  const activeCollection = history?.present ?? null;
  const activePreset = useMemo(
    () => (activeCollection?.basePresetId ? (presetsById.get(activeCollection.basePresetId) ?? null) : null),
    [activeCollection?.basePresetId, presetsById],
  );
  const activeScene = useMemo(
    () => (activeCollection ? getActiveScene(activeCollection) : null),
    [activeCollection],
  );
  const compiled = useMemo(
    () => (activeCollection ? compileCollectionScene(activeCollection, activePreset, activeScene, t) : null),
    [activeCollection, activePreset, activeScene, t],
  );

  const setLoadedDocument = useCallback((doc: PromptCollection, revision: string) => {
    const nextHistory = createHistory(doc);
    historyRef.current = nextHistory;
    latestRevisionRef.current = revision;
    writeStorage(ACTIVE_COLLECTION_KEY, doc.id);
    setHistory(nextHistory);
    setDirty(false);
  }, []);

  const refreshPresets = useCallback(async () => {
    const res = await studioApi.listPresets("", 200);
    setPresetSummaries(res.items);
    const full = await Promise.all(
      res.items.map(async (item) => {
        try {
          return await studioApi.getPreset(item.id);
        } catch {
          return null;
        }
      }),
    );
    const map = new Map<string, PromptBasePreset>();
    const revMap = new Map<string, string>();
    for (const stored of full) {
      if (stored) {
        map.set(stored.preset.id, stored.preset);
        revMap.set(stored.preset.id, stored.revision);
      }
    }
    setPresetsById(map);
    setPresetRevisions(revMap);
  }, []);

  const loadCollectionById = useCallback(
    async (id: string) => {
      const res = await studioApi.getCollection(id);
      setLoadedDocument(res.collection, res.revision);
    },
    [setLoadedDocument],
  );

  const refreshCollectionsAndSelect = useCallback(
    async (preferredId?: string) => {
      const listRes = await studioApi.listCollections("", 200);
      if (listRes.items.length === 0) {
        const t = tRef.current;
        const starter = createCollection({ title: t("studio.starterCollection"), sceneTitle: t("studio.starterScene") }, t);
        const created = await studioApi.createCollection(starter);
        setCollections([toSummary(created.collection, created.revision, created.updatedAt)]);
        setLoadedDocument(created.collection, created.revision);
        return;
      }
      setCollections(listRes.items);
      const preferred = preferredId ?? readStorage(ACTIVE_COLLECTION_KEY) ?? undefined;
      const targetId =
        preferred && listRes.items.some((i) => i.id === preferred) ? preferred : listRes.items[0]?.id;
      if (targetId) {
        await loadCollectionById(targetId);
      }
    },
    [loadCollectionById, setLoadedDocument],
  );

  const persistCollection = useCallback(
    async (target: PromptCollection, keepalive: boolean) => {
      if (keepalive) {
        void studioApi
          .updateCollection(target.id, target, latestRevisionRef.current || undefined, true)
          .catch(() => undefined);
        return;
      }
      setSaving(true);
      try {
        const saved = await studioApi.updateCollection(target.id, target, latestRevisionRef.current || undefined);
        latestRevisionRef.current = saved.revision;
        setDirty(false);
        setCollections((prev) =>
          prev.map((item) =>
            item.id === saved.collection.id ? toSummary(saved.collection, saved.revision, saved.updatedAt) : item,
          ),
        );
      } catch (err) {
        if (err instanceof ApiError && err.code === "REVISION_MISMATCH") {
          onNotifyRef.current(tRef.current("studio.revisionChanged"), "error");
          await loadCollectionById(target.id);
        } else {
          onNotifyRef.current(errorMessage(err), "error");
        }
      } finally {
        setSaving(false);
      }
    },
    [loadCollectionById],
  );

  const debouncedSave = useDebouncedKeepaliveSave<PromptCollection>(480, persistCollection);
  const loadSeqRef = useRef(0);

  const reload = useCallback(async () => {
    const seq = loadSeqRef.current + 1;
    loadSeqRef.current = seq;
    setLoading(true);
    try {
      await Promise.all([refreshPresets(), refreshCollectionsAndSelect()]);
    } catch (err) {
      if (loadSeqRef.current === seq) {
        onNotifyRef.current(errorMessage(err), "error");
      }
    } finally {
      if (loadSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [refreshCollectionsAndSelect, refreshPresets]);

  useEffect(() => {
    void reload();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [reload]);

  const commitCollectionChange = useCallback(
    (updater: (current: PromptCollection) => PromptCollection) => {
      const currentHistory = historyRef.current;
      if (!currentHistory) {
        return;
      }
      const nextDoc = updater(currentHistory.present);
      const nextHistory = pushHistory(currentHistory, nextDoc);
      historyRef.current = nextHistory;
      setHistory(nextHistory);
      setDirty(true);
      debouncedSave.schedule(nextDoc);
    },
    [debouncedSave],
  );

  const undo = useCallback(() => {
    const currentHistory = historyRef.current;
    if (!currentHistory || currentHistory.past.length === 0) {
      return;
    }
    const nextHistory = undoHistory(currentHistory);
    historyRef.current = nextHistory;
    setHistory(nextHistory);
    setDirty(true);
    debouncedSave.cancel();
    void persistCollection(nextHistory.present, false);
  }, [debouncedSave, persistCollection]);

  const redo = useCallback(() => {
    const currentHistory = historyRef.current;
    if (!currentHistory || currentHistory.future.length === 0) {
      return;
    }
    const nextHistory = redoHistory(currentHistory);
    historyRef.current = nextHistory;
    setHistory(nextHistory);
    setDirty(true);
    debouncedSave.cancel();
    void persistCollection(nextHistory.present, false);
  }, [debouncedSave, persistCollection]);

  const importInboundScene = useCallback(
    async (draft: StudioInboundDraft) => {
      const t = tRef.current;
      const origin = { kind: "import" as const, source: draft.source, field: "positive" };
      const scene = createScene(draft.title || t("studio.importedScene"), [t("studio.importedTags")], t);
      scene.sections = scene.sections.map((section, index) => index === 0
        ? { ...section, tokens: tokensFromRaw(draft.positive, origin) }
        : section);
      scene.negative = tokensFromRaw(draft.negative, {
        kind: "import",
        source: draft.source,
        field: "negative",
      });

      if (!historyRef.current) {
        const fresh = createCollection({
          title: draft.title || t("studio.importCollection"),
          workflowName: draft.workflowName ?? null,
        }, t);
        fresh.scenes = [scene];
        fresh.activeSceneId = scene.id;
        const created = await studioApi.createCollection(fresh);
        await refreshCollectionsAndSelect(created.collection.id);
      } else {
        commitCollectionChange((cur) => ({
          ...cur,
          ...(draft.workflowName ? { workflowName: draft.workflowName } : {}),
          activeSceneId: scene.id,
          scenes: [scene, ...cur.scenes],
        }));
      }
      onNotifyRef.current(t("studio.importedPrompt"));
    },
    [commitCollectionChange, refreshCollectionsAndSelect],
  );

  const selectCollection = useCallback(
    async (id: string) => {
      await debouncedSave.flush(false);
      await loadCollectionById(id);
    },
    [debouncedSave, loadCollectionById],
  );

  const createNewCollection = useCallback(
    async (title: string, workflowName: string | null = null) => {
      await debouncedSave.flush(false);
      const created = await studioApi.createCollection(createCollection({ title, workflowName }, tRef.current));
      setCollections((prev) => [toSummary(created.collection, created.revision, created.updatedAt), ...prev]);
      setLoadedDocument(created.collection, created.revision);
    },
    [debouncedSave, setLoadedDocument],
  );

  const createCustomCollection = useCallback(
    async (collection: PromptCollection) => {
      await debouncedSave.flush(false);
      const created = await studioApi.createCollection(collection);
      setCollections((prev) => [toSummary(created.collection, created.revision, created.updatedAt), ...prev]);
      setLoadedDocument(created.collection, created.revision);
      return created.collection;
    },
    [debouncedSave, setLoadedDocument],
  );

  const restoreRunAsScene = useCallback(
    async (
      payload: RestoreRunPayload,
      getControlsForWorkflow: (workflowName: string) => Promise<WorkflowControlField[]>,
    ) => {
      const current = historyRef.current?.present ?? null;
      const t = tRef.current;
      const targetWf = payload.workflowName || current?.workflowName || "";
      let controls: WorkflowControlField[] = [];
      if (targetWf) {
        try {
          controls = await getControlsForWorkflow(targetWf);
        } catch {
          controls = [];
        }
      }

      const latest = historyRef.current?.present ?? null;
      if (!latest) {
        const fresh = createCollection({
          title: payload.title || t("studio.restoreCollection"),
          workflowName: payload.workflowName ?? null,
        }, t);
        const scene = buildRestoredRunScene(fresh, null, controls, payload, t);
        fresh.scenes = [scene];
        fresh.activeSceneId = scene.id;
        const created = await studioApi.createCollection(fresh);
        await refreshCollectionsAndSelect(created.collection.id);
      } else {
        const preset = latest.basePresetId ? (presetsByIdRef.current.get(latest.basePresetId) ?? null) : null;
        const scene = buildRestoredRunScene(latest, preset, controls, payload, t);
        commitCollectionChange((cur) => ({
          ...cur,
          activeSceneId: scene.id,
          scenes: [scene, ...cur.scenes],
        }));
      }
      onNotifyRef.current(t("studio.restoredScene"));
    },
    [commitCollectionChange, refreshCollectionsAndSelect],
  );

  const duplicateCollection = useCallback(async () => {
    const current = historyRef.current?.present;
    if (!current) {
      return;
    }
    await debouncedSave.flush(false);
    const cloned = structuredClone(current);
    cloned.id = createUuid();
    cloned.title = tRef.current("studio.collectionCopy", { name: current.title });
    const created = await studioApi.createCollection(cloned);
    await refreshCollectionsAndSelect(created.collection.id);
    onNotifyRef.current(tRef.current("studio.duplicatedCollection"));
  }, [debouncedSave, refreshCollectionsAndSelect]);

  const removeCollection = useCallback(
    async (id: string) => {
      debouncedSave.cancel();
      await studioApi.deleteCollection(id);
      await refreshCollectionsAndSelect();
      onNotifyRef.current(tRef.current("studio.collectionDeleted"));
    },
    [debouncedSave, refreshCollectionsAndSelect],
  );

  const updateSceneById = useCallback(
    (sceneId: string, updater: (scene: PromptScene) => PromptScene) => {
      commitCollectionChange((col) => updateSceneInCollection(col, sceneId, updater));
    },
    [commitCollectionChange],
  );

  const updateActiveScene = useCallback(
    (updater: (scene: PromptScene) => PromptScene) => {
      commitCollectionChange((col) => {
        const scene = getActiveScene(col);
        return scene ? updateSceneInCollection(col, scene.id, updater) : col;
      });
    },
    [commitCollectionChange],
  );

  const addScene = useCallback(
    (title: string, folderId?: string) => {
      commitCollectionChange((col) => {
        const t = tRef.current;
        const scene = createScene(title.trim() || t("studio.numberedScene", { count: col.scenes.length + 1 }), col.defaultSceneSections, t);
        if (folderId && col.sceneFolders?.some((folder) => folder.id === folderId)) {
          scene.folderId = folderId;
        }
        return { ...col, activeSceneId: scene.id, scenes: [...col.scenes, scene] };
      });
    },
    [commitCollectionChange],
  );

  const duplicateScene = useCallback(
    (sceneId: string) => {
      commitCollectionChange((col) => {
        const src = col.scenes.find((s) => s.id === sceneId);
        if (!src) {
          return col;
        }
        const clone: PromptScene = {
          ...structuredClone(src),
          id: createUuid(),
          title: tRef.current("studio.collectionCopy", { name: src.title }),
          updatedAt: nowIso(),
        };
        return { ...col, activeSceneId: clone.id, scenes: [...col.scenes, clone] };
      });
    },
    [commitCollectionChange],
  );

  const deleteScene = useCallback(
    (sceneId: string) => {
      commitCollectionChange((col) => {
        if (col.scenes.length <= 1) {
          return col;
        }
        const remaining = col.scenes.filter((s) => s.id !== sceneId);
        const nextActive = col.activeSceneId === sceneId ? (remaining[0]?.id ?? null) : col.activeSceneId;
        return { ...col, activeSceneId: nextActive, scenes: remaining };
      });
    },
    [commitCollectionChange],
  );

  const savePresetItem = useCallback(
    async (preset: PromptBasePreset, isNew: boolean) => {
      const saved = isNew
        ? await studioApi.createPreset(preset)
        : await studioApi.updatePreset(preset.id, preset, presetRevisions.get(preset.id));
      await refreshPresets();
      return saved.preset;
    },
    [presetRevisions, refreshPresets],
  );

  const removePreset = useCallback(
    async (id: string) => {
      await studioApi.deletePreset(id);
      if (historyRef.current?.present.basePresetId === id) {
        commitCollectionChange((c) => ({ ...c, basePresetId: null }));
      }
      await refreshPresets();
    },
    [commitCollectionChange, refreshPresets],
  );

  const exportBundle = useCallback(
    async (presetIds: string[], collectionIds: string[]): Promise<CollectionBundle> =>
      studioApi.exportBundle(presetIds, collectionIds),
    [],
  );

  const importBundle = useCallback(
    async (bundle: CollectionBundle, collisions: "copy" | "skip"): Promise<ImportBundleResult> => {
      const res = await studioApi.importBundle(bundle, collisions);
      await Promise.all([refreshPresets(), refreshCollectionsAndSelect()]);
      return res;
    },
    [refreshCollectionsAndSelect, refreshPresets],
  );

  return {
    collections,
    presetSummaries,
    presetsById,
    activeCollection,
    activeScene,
    compiled,
    loading,
    saving,
    dirty,
    canUndo: Boolean(history && history.past.length > 0),
    canRedo: Boolean(history && history.future.length > 0),
    reload,
    selectCollection,
    createNewCollection,
    createCustomCollection,
    duplicateCollection,
    removeCollection,
    updateCollection: commitCollectionChange,
    importInboundScene,
    restoreRunAsScene,
    undo,
    redo,
    updateSceneById,
    updateActiveScene,
    addScene,
    duplicateScene,
    deleteScene,
    savePresetItem,
    removePreset,
    exportBundle,
    importBundle,
  };
}
