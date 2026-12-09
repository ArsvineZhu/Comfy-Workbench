import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { StoredCollection } from "@comfy-workbench/protocol";
import { ApiError } from "@/api/http";
import { useDebouncedKeepaliveSave } from "@/hooks/useDebouncedKeepaliveSave";
import { readStorage, writeStorage } from "@/lib/storage";
import { errorMessage } from "@/lib/utils";
import { studioApi } from "@/studio/api";
import {
  ACTIVE_COLLECTION_KEY,
  type CollectionDraft,
  buildInboundScene,
  readStoredDraft,
  replaceCollectionSummary,
  toCollectionSummary,
  writeStoredDraft,
} from "./studioDraftHelpers";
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
  updateSceneInCollection,
} from "@/studio/document/model";
import { type RestoreRunPayload, buildRestoredRunScene } from "@/studio/lib/workflowState";
import { studioQueries } from "@/studio/queries";
import { useI18n } from "@/i18n";

export function useStudioState(onNotify: (msg: string, tone?: "default" | "error") => void) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const tRef = useRef(t);
  tRef.current = t;
  const [collections, setCollections] = useState<CollectionSummary[]>([]);
  const [presetSummaries, setPresetSummaries] = useState<PresetSummary[]>([]);

  const [history, setHistory] = useState<EditHistory<PromptCollection> | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingCollection, setLoadingCollection] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [conflictId, setConflictId] = useState<string | null>(null);

  const historyRef = useRef<EditHistory<PromptCollection> | null>(null);
  const collectionRequestRef = useRef(0);
  const collectionSelectionRef = useRef(0);
  const latestRevisionRef = useRef<string>("");
  const drafts = useRef(new Map<string, CollectionDraft>());
  const conflicts = useRef(new Set<string>());
  const recovered = useRef<PromptCollection | null>(null);
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  const activeCollection = history?.present ?? null;
  const activePresetId = activeCollection?.basePresetId ?? "";
  const presetQuery = useQuery({ ...studioQueries.preset(activePresetId), enabled: Boolean(activePresetId) });
  const activePreset = presetQuery.data?.preset ?? null;
  const loadingPreset = presetQuery.isLoading;
  const activeScene = useMemo(
    () => (activeCollection ? getActiveScene(activeCollection) : null),
    [activeCollection],
  );
  const compiled = useMemo(
    () => (activeCollection && !loadingPreset ? compileCollectionScene(activeCollection, activePreset, activeScene, t) : null),
    [activeCollection, activePreset, activeScene, loadingPreset, t],
  );

  const setLoadedDocument = useCallback((doc: PromptCollection, revision: string) => {
    const draft = drafts.current.get(doc.id) ?? readStoredDraft(doc.id);
    if (draft) drafts.current.set(doc.id, draft);
    const current = historyRef.current;
    recovered.current = draft && draft.revision === revision && current?.present !== draft.document
      ? draft.document : null;
    const nextHistory = draft && current?.present === draft.document ? current : createHistory(draft?.document ?? doc);
    historyRef.current = nextHistory;
    latestRevisionRef.current = draft?.revision ?? revision;
    writeStorage(ACTIVE_COLLECTION_KEY, doc.id);
    setHistory(nextHistory);
    setDirty(Boolean(draft));
    if (draft && draft.revision !== revision) {
      conflicts.current.add(doc.id);
      setConflictId(doc.id);
      onNotifyRef.current(tRef.current("studio.revisionChanged"), "error");
    } else {
      setConflictId((prev) => (prev === doc.id ? null : prev));
    }
  }, []);

  const refreshPresets = useCallback(async () => {
    const res = await queryClient.fetchQuery({
      queryKey: ["studio", "presets"],
      queryFn: () => studioApi.listPresets("", 200),
      staleTime: 0,
    });
    setPresetSummaries(res.items);
  }, [queryClient]);

  const loadCollectionById = useCallback(
    async (id: string) => {
      const request = ++collectionRequestRef.current;
      const res = await studioApi.getCollection(id);
      if (request === collectionRequestRef.current) {
        setLoadedDocument(res.collection, res.revision);
      }
    },
    [setLoadedDocument],
  );

  const refreshCollectionsAndSelect = useCallback(
    async (preferredId?: string) => {
      const listRes = await studioApi.listCollections("", 200);
      if (listRes.items.length === 0) {
        const tr = tRef.current;
        const starter = createCollection({ title: tr("studio.starterCollection"), sceneTitle: tr("studio.starterScene") }, tr);
        const created = await studioApi.createCollection(starter);
        setCollections([toCollectionSummary(created.collection, created.revision, created.updatedAt)]);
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
      const draft = drafts.current.get(target.id);
      if (!draft) return;
      writeStoredDraft(target.id, draft);
      setSaving(true);
      try {
        const saved = await studioApi.updateCollection(target.id, target, draft.revision, keepalive);
        conflicts.current.delete(target.id);
        setConflictId((prev) => (prev === target.id ? null : prev));
        const newer = drafts.current.get(target.id);
        if (newer && newer.document !== target) {
          newer.revision = saved.revision;
          writeStoredDraft(target.id, newer);
        } else {
          drafts.current.delete(target.id);
          writeStoredDraft(target.id, null);
        }
        if (historyRef.current?.present.id === target.id) {
          latestRevisionRef.current = saved.revision;
          setDirty(historyRef.current.present !== target);
        }
        setCollections((prev) => replaceCollectionSummary(prev, saved));
      } catch (err) {
        if (err instanceof ApiError && (err.code === "REVISION_MISMATCH" || err.code === "CONFLICT" || err.status === 409)) {
          conflicts.current.add(target.id);
          setConflictId(target.id);
          onNotifyRef.current(tRef.current("studio.revisionChanged"), "error");
        } else {
          onNotifyRef.current(errorMessage(err), "error");
        }
      } finally {
        setSaving(false);
      }
    },
    [],
  );

  const debouncedSave = useDebouncedKeepaliveSave<PromptCollection>(480, persistCollection);
  useEffect(() => {
    if (recovered.current && recovered.current === history?.present) {
      debouncedSave.schedule(recovered.current);
      recovered.current = null;
    }
  }, [debouncedSave, history]);
  const scheduleDraft = useCallback((document: PromptCollection) => {
    const revision = drafts.current.get(document.id)?.revision ?? latestRevisionRef.current;
    drafts.current.set(document.id, { document, revision });
    debouncedSave.schedule(document);
  }, [debouncedSave]);
  useEffect(() => {
    const preserve = () => {
      for (const [id, draft] of drafts.current) writeStoredDraft(id, draft);
    };
    window.addEventListener("pagehide", preserve);
    return () => {
      window.removeEventListener("pagehide", preserve);
      preserve();
    };
  }, []);
  const loadingRequestRef = useRef<Promise<void> | null>(null);

  const reload = useCallback(() => {
    if (loadingRequestRef.current) {
      return loadingRequestRef.current;
    }
    setLoading(true);
    const task = Promise.allSettled([refreshPresets(), refreshCollectionsAndSelect()]).then((results) => {
      for (const result of results) {
        if (result.status === "rejected") {
          const err: unknown = result.reason;
          onNotifyRef.current(errorMessage(err), "error");
        }
      }
    }).finally(() => {
      loadingRequestRef.current = null;
      setLoading(false);
    });
    loadingRequestRef.current = task;
    return task;
  }, [refreshCollectionsAndSelect, refreshPresets]);

  useEffect(() => {
    void reload();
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
      scheduleDraft(nextDoc);
    },
    [scheduleDraft],
  );

  const applyServerCollection = useCallback(
    (stored: StoredCollection) => {
      const id = stored.collection.id;
      const cur = historyRef.current;
      if (!cur || cur.present.id === id) {
        debouncedSave.cancel();
        const next = cur ? pushHistory(cur, stored.collection) : createHistory(stored.collection);
        historyRef.current = next;
        latestRevisionRef.current = stored.revision;
        setHistory(next);
        setDirty(false);
      }
      drafts.current.delete(id);
      writeStoredDraft(id, null);
      conflicts.current.delete(id);
      setConflictId((prev) => (prev === id ? null : prev));
      setCollections((prev) => replaceCollectionSummary(prev, stored));
    },
    [debouncedSave],
  );

  const undo = useCallback(() => {
    const currentHistory = historyRef.current;
    if (!currentHistory || currentHistory.past.length === 0) return;
    const nextHistory = undoHistory(currentHistory);
    historyRef.current = nextHistory;
    setHistory(nextHistory);
    setDirty(true);
    scheduleDraft(nextHistory.present);
    void debouncedSave.flush();
  }, [debouncedSave, scheduleDraft]);

  const redo = useCallback(() => {
    const currentHistory = historyRef.current;
    if (!currentHistory || currentHistory.future.length === 0) return;
    const nextHistory = redoHistory(currentHistory);
    historyRef.current = nextHistory;
    setHistory(nextHistory);
    setDirty(true);
    scheduleDraft(nextHistory.present);
    void debouncedSave.flush();
  }, [debouncedSave, scheduleDraft]);

  const importInboundScene = useCallback(
    async (draft: StudioInboundDraft) => {
      const tr = tRef.current;
      const scene = buildInboundScene(draft, tr);

      if (!historyRef.current) {
        const fresh = createCollection({
          title: draft.title || tr("studio.importCollection"),
          workflowName: draft.workflowName ?? null,
        }, tr);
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
      onNotifyRef.current(tr("studio.importedPrompt"));
    },
    [commitCollectionChange, refreshCollectionsAndSelect],
  );

  const selectCollection = useCallback(
    async (id: string) => {
      const selection = ++collectionSelectionRef.current;
      setLoadingCollection(true);
      try {
        await debouncedSave.flush(false);
        if (selection === collectionSelectionRef.current) {
          await loadCollectionById(id);
        }
      } catch (err) {
        if (selection === collectionSelectionRef.current) {
          onNotifyRef.current(errorMessage(err), "error");
        }
      } finally {
        if (selection === collectionSelectionRef.current) {
          setLoadingCollection(false);
        }
      }
    },
    [debouncedSave, loadCollectionById],
  );

  const createNewCollection = useCallback(
    async (title: string, workflowName: string | null = null) => {
      await debouncedSave.flush(false);
      const created = await studioApi.createCollection(createCollection({ title, workflowName }, tRef.current));
      setCollections((prev) => [toCollectionSummary(created.collection, created.revision, created.updatedAt), ...prev]);
      setLoadedDocument(created.collection, created.revision);
    },
    [debouncedSave, setLoadedDocument],
  );

  const createCustomCollection = useCallback(
    async (collection: PromptCollection) => {
      await debouncedSave.flush(false);
      const created = await studioApi.createCollection(collection);
      setCollections((prev) => [toCollectionSummary(created.collection, created.revision, created.updatedAt), ...prev]);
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
      const tr = tRef.current;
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
          title: payload.title || tr("studio.restoreCollection"),
          workflowName: payload.workflowName ?? null,
        }, tr);
        const scene = buildRestoredRunScene(fresh, null, controls, payload, tr);
        fresh.scenes = [scene];
        fresh.activeSceneId = scene.id;
        const created = await studioApi.createCollection(fresh);
        await refreshCollectionsAndSelect(created.collection.id);
      } else {
        const preset = latest.basePresetId
          ? await queryClient.fetchQuery(studioQueries.preset(latest.basePresetId)).then((res) => res.preset).catch(() => null)
          : null;
        if (historyRef.current?.present.id !== latest.id) {
          return;
        }
        const scene = buildRestoredRunScene(latest, preset, controls, payload, tr);
        commitCollectionChange((cur) => ({
          ...cur,
          activeSceneId: scene.id,
          scenes: [scene, ...cur.scenes],
        }));
      }
      onNotifyRef.current(tr("studio.restoredScene"));
    },
    [commitCollectionChange, queryClient, refreshCollectionsAndSelect],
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
    if (conflicts.current.has(current.id) && drafts.current.get(current.id)?.document === current) {
      conflicts.current.delete(current.id);
      drafts.current.delete(current.id);
      writeStoredDraft(current.id, null);
    }
    await refreshCollectionsAndSelect(created.collection.id);
    onNotifyRef.current(tRef.current("studio.duplicatedCollection"));
  }, [debouncedSave, refreshCollectionsAndSelect]);

  const removeCollection = useCallback(
    async (id: string) => {
      debouncedSave.cancel();
      await studioApi.deleteCollection(id);
      drafts.current.delete(id);
      writeStoredDraft(id, null);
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
        const tr = tRef.current;
        const scene = createScene(title.trim() || tr("studio.numberedScene", { count: col.scenes.length + 1 }), col.defaultSceneSections, tr);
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
    async (preset: PromptBasePreset, revision?: string) => {
      const saved = revision ? await studioApi.updatePreset(preset.id, preset, revision) : await studioApi.createPreset(preset);
      queryClient.setQueryData(studioQueries.preset(saved.preset.id).queryKey, saved);
      await refreshPresets();
      return saved;
    },
    [queryClient, refreshPresets],
  );

  const removePreset = useCallback(
    async (id: string) => {
      await studioApi.deletePreset(id);
      if (historyRef.current?.present.basePresetId === id) {
        commitCollectionChange((c) => ({ ...c, basePresetId: null }));
      }
      queryClient.removeQueries({ queryKey: studioQueries.preset(id).queryKey, exact: true });
      await refreshPresets();
    },
    [commitCollectionChange, queryClient, refreshPresets],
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

  const reloadFromServer = useCallback(async () => {
    const id = historyRef.current?.present.id;
    if (!id) return;
    debouncedSave.cancel();
    conflicts.current.delete(id);
    drafts.current.delete(id);
    writeStoredDraft(id, null);
    setConflictId(null);
    const res = await studioApi.getCollection(id);
    setLoadedDocument(res.collection, res.revision);
  }, [debouncedSave, setLoadedDocument]);

  const forceSaveOverwrite = useCallback(async () => {
    const current = historyRef.current?.present;
    if (!current) return;
    debouncedSave.cancel();
    setSaving(true);
    try {
      const remote = await studioApi.getCollection(current.id);
      const saved = await studioApi.updateCollection(current.id, current, remote.revision, false);
      conflicts.current.delete(current.id);
      drafts.current.delete(current.id);
      writeStoredDraft(current.id, null);
      latestRevisionRef.current = saved.revision;
      setConflictId(null);
      setDirty(false);
      setCollections((prev) => replaceCollectionSummary(prev, saved));
    } catch (err) {
      onNotifyRef.current(errorMessage(err), "error");
    } finally {
      setSaving(false);
    }
  }, [debouncedSave]);

  return {
    collections, presetSummaries, activeCollection, activePreset, activeScene, compiled,
    loadingPreset, loadingCollection, loading, saving, dirty,
    revisionConflict: Boolean(activeCollection && conflictId === activeCollection.id),
    reloadFromServer, forceSaveOverwrite,
    canUndo: Boolean(history && history.past.length > 0),
    canRedo: Boolean(history && history.future.length > 0),
    reload, selectCollection, createNewCollection, createCustomCollection, duplicateCollection, removeCollection,
    updateCollection: commitCollectionChange, applyServerCollection,
    importInboundScene, restoreRunAsScene, undo, redo,
    updateSceneById, updateActiveScene, addScene, duplicateScene, deleteScene,
    savePresetItem, removePreset, exportBundle, importBundle,
  };
}
