import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CollectionBundle,
  CollectionSummary,
  PromptBasePreset,
  PromptCollection,
  PromptScene,
  StoredCollection,
  StoredPreset,
} from "@comfy-workbench/protocol";
import { callOp, isWorkbenchError, subscribeEvents } from "../../../infra/ipc";
import {
  canRedoDraft,
  canUndoDraft,
  createDraftHistory,
  pushDraftHistory,
  redoDraftHistory,
  undoDraftHistory,
  type DraftHistory,
} from "../model/draftHistory";
import {
  cloneSceneWithFreshIds,
  createPromptScene,
  createStarterCollection,
  duplicateCollectionWithFreshIds,
  getActiveScene,
  reorderSceneWithinCollection,
  toCollectionSummary,
  updateSceneInCollection,
} from "../model/studioDocument";
import { formatWorkbenchErrorMessage } from "../model/studioText";

const AUTOSAVE_DEBOUNCE_MS = 380;

export interface StudioNotice {
  readonly id: number;
  readonly message: string;
  readonly tone: "default" | "error";
}

interface HierarchySyncState {
  readonly loading: boolean;
  readonly loadingCollection: boolean;
  readonly saving: boolean;
  readonly dirty: boolean;
  readonly revisionConflict: boolean;
}

function normalizeStoredCollection(
  candidate: StoredCollection | undefined | null,
  fallback: PromptCollection,
): StoredCollection {
  if (candidate && candidate.collection && Array.isArray(candidate.collection.scenes)) {
    return candidate;
  }
  const now = new Date().toISOString();
  return {
    collection: fallback,
    revision: "rev_0",
    createdAt: now,
    updatedAt: now,
  };
}

export function useCollectionHierarchy(options: {
  onNotify: (message: string, tone?: "default" | "error") => void;
  starterTitle: string;
  starterSceneTitle: string;
  defaultSectionTitles: readonly string[];
}) {
  const { onNotify } = options;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const defaultsRef = useRef({
    starterTitle: options.starterTitle,
    starterSceneTitle: options.starterSceneTitle,
    sectionTitles: options.defaultSectionTitles,
  });
  defaultsRef.current = {
    starterTitle: options.starterTitle,
    starterSceneTitle: options.starterSceneTitle,
    sectionTitles: options.defaultSectionTitles,
  };

  const [collections, setCollections] = useState<readonly CollectionSummary[]>([]);
  const [storedPresets, setStoredPresets] = useState<readonly StoredPreset[]>([]);
  const [history, setHistory] = useState<DraftHistory<PromptCollection> | null>(null);
  const [syncState, setSyncState] = useState<HierarchySyncState>({
    loading: true,
    loadingCollection: false,
    saving: false,
    dirty: false,
    revisionConflict: false,
  });

  const historyRef = useRef<DraftHistory<PromptCollection> | null>(null);
  const serverRevisionRef = useRef<string>("");
  const dirtyRef = useRef(false);
  const inFlightSaveCountRef = useRef(0);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadSeqRef = useRef(0);

  const clearSaveTimer = useCallback(() => {
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
  }, []);

  const replaceSummaryInList = useCallback((stored: StoredCollection) => {
    const nextSummary = toCollectionSummary(stored);
    setCollections((prev) => {
      const exists = prev.some((c) => c.id === nextSummary.id);
      if (!exists) return [nextSummary, ...prev];
      return prev.map((c) => (c.id === nextSummary.id ? nextSummary : c));
    });
  }, []);

  const persistActiveDraft = useCallback(
    async (docToSave: PromptCollection, expectedRev?: string) => {
      inFlightSaveCountRef.current += 1;
      setSyncState((prev) => ({ ...prev, saving: true }));
      try {
        const rev = expectedRev !== undefined ? expectedRev : serverRevisionRef.current;
        const rawSaved = await callOp("collections.save", {
          collection: docToSave,
          ...(rev ? { expectedRevision: rev } : {}),
        });
        const saved = normalizeStoredCollection(rawSaved, docToSave);
        replaceSummaryInList(saved);
        if (historyRef.current?.present.id === saved.collection.id) {
          serverRevisionRef.current = saved.revision;
          const stillModified = historyRef.current.present !== docToSave;
          dirtyRef.current = stillModified;
          setSyncState((prev) => ({
            ...prev,
            revisionConflict: false,
            dirty: stillModified,
          }));
        }
        return saved;
      } catch (err) {
        if (isWorkbenchError(err) && err.api.code === "CONFLICT") {
          setSyncState((prev) => ({ ...prev, revisionConflict: true }));
        } else {
          onNotifyRef.current(formatWorkbenchErrorMessage(err), "error");
        }
        return null;
      } finally {
        inFlightSaveCountRef.current = Math.max(0, inFlightSaveCountRef.current - 1);
        setSyncState((prev) => ({ ...prev, saving: inFlightSaveCountRef.current > 0 }));
      }
    },
    [replaceSummaryInList],
  );

  const flushPendingSave = useCallback(async () => {
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
      if (historyRef.current && dirtyRef.current) {
        await persistActiveDraft(historyRef.current.present);
      }
    }
  }, [persistActiveDraft]);

  const scheduleAutosave = useCallback(
    (nextDoc: PromptCollection) => {
      clearSaveTimer();
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        void persistActiveDraft(nextDoc);
      }, AUTOSAVE_DEBOUNCE_MS);
    },
    [clearSaveTimer, persistActiveDraft],
  );

  useEffect(() => {
    return () => {
      clearSaveTimer();
    };
  }, [clearSaveTimer]);

  const adoptLoadedCollection = useCallback(
    (stored: StoredCollection, preserveHistory = false) => {
      clearSaveTimer();
      const cur = historyRef.current;
      const nextHistory =
        preserveHistory && cur && cur.present.id === stored.collection.id
          ? pushDraftHistory(cur, stored.collection)
          : createDraftHistory(stored.collection);
      historyRef.current = nextHistory;
      serverRevisionRef.current = stored.revision;
      dirtyRef.current = false;
      setHistory(nextHistory);
      setSyncState((prev) => ({ ...prev, dirty: false, revisionConflict: false }));
      replaceSummaryInList(stored);
    },
    [clearSaveTimer, replaceSummaryInList],
  );

  const refreshPresets = useCallback(async () => {
    const res = await callOp("presets.list", {});
    const list = Array.isArray(res?.presets) ? res.presets : [];
    setStoredPresets(list);
    return list;
  }, []);

  const refreshCollectionsList = useCallback(async () => {
    const res = await callOp("collections.list", {});
    const list = Array.isArray(res?.collections) ? res.collections : [];
    setCollections(list);
    return list;
  }, []);

  const loadCollectionById = useCallback(
    async (id: string, preserveHistory = false) => {
      const seq = ++loadSeqRef.current;
      setSyncState((prev) => ({ ...prev, loadingCollection: true }));
      try {
        const stored = await callOp("collections.get", { id });
        if (seq === loadSeqRef.current && stored?.collection) {
          adoptLoadedCollection(stored, preserveHistory);
        }
      } finally {
        if (seq === loadSeqRef.current) {
          setSyncState((prev) => ({ ...prev, loadingCollection: false }));
        }
      }
    },
    [adoptLoadedCollection],
  );

  const hydrateWorkspaceAsync = useCallback(
    async (preferredCollectionId?: string) => {
      try {
        const [, items] = await Promise.all([refreshPresets(), refreshCollectionsList()]);
        if (items.length === 0) {
          const starter = createStarterCollection({
            title: defaultsRef.current.starterTitle,
            sceneTitle: defaultsRef.current.starterSceneTitle,
            sectionTitles: defaultsRef.current.sectionTitles,
          });
          const rawCreated = await callOp("collections.save", { collection: starter });
          const created = normalizeStoredCollection(rawCreated, starter);
          setCollections([toCollectionSummary(created)]);
          adoptLoadedCollection(created, false);
          return;
        }
        const targetId =
          preferredCollectionId && items.some((i) => i.id === preferredCollectionId)
            ? preferredCollectionId
            : items[0]?.id;
        if (targetId) {
          const seq = ++loadSeqRef.current;
          const stored = await callOp("collections.get", { id: targetId });
          if (seq === loadSeqRef.current && stored?.collection) {
            adoptLoadedCollection(stored, false);
          }
        }
      } catch (err) {
        onNotifyRef.current(formatWorkbenchErrorMessage(err), "error");
      } finally {
        setSyncState((prev) => ({ ...prev, loading: false, loadingCollection: false }));
      }
    },
    [adoptLoadedCollection, refreshCollectionsList, refreshPresets],
  );

  const reloadWorkspace = useCallback(
    async (preferredCollectionId?: string) => {
      setSyncState((prev) => ({ ...prev, loading: true }));
      await hydrateWorkspaceAsync(preferredCollectionId);
    },
    [hydrateWorkspaceAsync],
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      void hydrateWorkspaceAsync();
    }, 0);
    return () => {
      clearTimeout(timer);
    };
  }, [hydrateWorkspaceAsync]);

  useEffect(() => {
    return subscribeEvents((ev) => {
      if (ev.event.kind === "resourceChanged" && ev.event.resource.kind === "collection") {
        const resId = ev.event.resource.id;
        if (resId.startsWith("preset:")) {
          void refreshPresets().catch(() => undefined);
          return;
        }
        void refreshCollectionsList().catch(() => undefined);
        const currentId = historyRef.current?.present.id;
        if (currentId && resId === currentId) {
          if (inFlightSaveCountRef.current > 0) return;
          if (dirtyRef.current) {
            setSyncState((prev) => ({ ...prev, revisionConflict: true }));
          } else {
            void loadCollectionById(resId, true).catch(() => undefined);
          }
        }
      } else if (ev.event.kind === "resourceDeleted" && ev.event.resource.kind === "collection") {
        const resId = ev.event.resource.id;
        if (resId.startsWith("preset:")) {
          void refreshPresets().catch(() => undefined);
        } else {
          void refreshCollectionsList().catch(() => undefined);
        }
      }
    });
  }, [loadCollectionById, refreshCollectionsList, refreshPresets]);

  const updateCollection = useCallback(
    (updater: (current: PromptCollection) => PromptCollection) => {
      const cur = historyRef.current;
      if (!cur) return;
      const nextDoc = updater(cur.present);
      if (nextDoc === cur.present) return;
      const nextHistory = pushDraftHistory(cur, nextDoc);
      historyRef.current = nextHistory;
      dirtyRef.current = true;
      setHistory(nextHistory);
      setSyncState((prev) => ({ ...prev, dirty: true }));
      scheduleAutosave(nextDoc);
    },
    [scheduleAutosave],
  );

  const undo = useCallback(() => {
    const cur = historyRef.current;
    if (!cur || !canUndoDraft(cur)) return;
    const nextHistory = undoDraftHistory(cur);
    historyRef.current = nextHistory;
    dirtyRef.current = true;
    setHistory(nextHistory);
    setSyncState((prev) => ({ ...prev, dirty: true }));
    scheduleAutosave(nextHistory.present);
  }, [scheduleAutosave]);

  const redo = useCallback(() => {
    const cur = historyRef.current;
    if (!cur || !canRedoDraft(cur)) return;
    const nextHistory = redoDraftHistory(cur);
    historyRef.current = nextHistory;
    dirtyRef.current = true;
    setHistory(nextHistory);
    setSyncState((prev) => ({ ...prev, dirty: true }));
    scheduleAutosave(nextHistory.present);
  }, [scheduleAutosave]);

  const selectCollection = useCallback(
    async (id: string) => {
      if (historyRef.current?.present.id === id) return;
      await flushPendingSave();
      try {
        await loadCollectionById(id, false);
      } catch (err) {
        onNotifyRef.current(formatWorkbenchErrorMessage(err), "error");
      }
    },
    [flushPendingSave, loadCollectionById],
  );

  const saveCustomCollection = useCallback(
    async (collection: PromptCollection) => {
      await flushPendingSave();
      const rawCreated = await callOp("collections.save", { collection });
      const created = normalizeStoredCollection(rawCreated, collection);
      adoptLoadedCollection(created, false);
      return created;
    },
    [adoptLoadedCollection, flushPendingSave],
  );

  const createNewCollection = useCallback(
    async (title: string, workflowName?: string) => {
      const doc = createStarterCollection({
        title,
        sceneTitle: defaultsRef.current.starterSceneTitle,
        workflowName,
        sectionTitles: defaultsRef.current.sectionTitles,
      });
      return saveCustomCollection(doc);
    },
    [saveCustomCollection],
  );

  const duplicateActiveCollection = useCallback(
    async (copyTitle: string) => {
      const cur = historyRef.current?.present;
      if (!cur) return null;
      await flushPendingSave();
      const copy = duplicateCollectionWithFreshIds(cur, copyTitle);
      return saveCustomCollection(copy);
    },
    [flushPendingSave, saveCustomCollection],
  );

  const deleteCollectionById = useCallback(
    async (id: string) => {
      clearSaveTimer();
      await callOp("collections.delete", { id });
      const items = await refreshCollectionsList();
      if (historyRef.current?.present.id === id) {
        const nextId = items[0]?.id;
        if (nextId) {
          await loadCollectionById(nextId, false);
        } else {
          await reloadWorkspace();
        }
      }
    },
    [clearSaveTimer, loadCollectionById, refreshCollectionsList, reloadWorkspace],
  );

  const applyServerCollection = useCallback(
    (stored: StoredCollection) => {
      adoptLoadedCollection(stored, true);
    },
    [adoptLoadedCollection],
  );

  const reloadFromServer = useCallback(async () => {
    const id = historyRef.current?.present.id;
    if (!id) return;
    clearSaveTimer();
    try {
      await loadCollectionById(id, false);
    } catch (err) {
      onNotifyRef.current(formatWorkbenchErrorMessage(err), "error");
    }
  }, [clearSaveTimer, loadCollectionById]);

  const forceSaveOverwrite = useCallback(async () => {
    const cur = historyRef.current?.present;
    if (!cur) return;
    clearSaveTimer();
    try {
      const remote = await callOp("collections.get", { id: cur.id });
      await persistActiveDraft(cur, remote.revision);
    } catch (err) {
      onNotifyRef.current(formatWorkbenchErrorMessage(err), "error");
    }
  }, [clearSaveTimer, persistActiveDraft]);

  const activeCollection = history?.present ?? null;
  const activeScene = useMemo(
    () => (activeCollection ? getActiveScene(activeCollection) : null),
    [activeCollection],
  );
  const activePreset = useMemo(() => {
    if (!activeCollection?.basePresetId) return null;
    return (
      storedPresets.find((sp) => sp.preset.id === activeCollection.basePresetId)?.preset ?? null
    );
  }, [activeCollection?.basePresetId, storedPresets]);

  const updateActiveScene = useCallback(
    (updater: (scene: PromptScene) => PromptScene) => {
      updateCollection((col) => {
        const target = getActiveScene(col);
        return target ? updateSceneInCollection(col, target.id, updater) : col;
      });
    },
    [updateCollection],
  );

  const selectScene = useCallback(
    (sceneId: string) => {
      updateCollection((col) =>
        col.activeSceneId === sceneId ? col : { ...col, activeSceneId: sceneId },
      );
    },
    [updateCollection],
  );

  const addScene = useCallback(
    (title: string, folderId?: string) => {
      updateCollection((col) => {
        const nextScene = createPromptScene({
          title,
          folderId,
          sectionTitles: defaultsRef.current.sectionTitles,
        });
        return { ...col, activeSceneId: nextScene.id, scenes: [...col.scenes, nextScene] };
      });
    },
    [updateCollection],
  );

  const duplicateScene = useCallback(
    (sceneId: string, copyTitle: string) => {
      updateCollection((col) => {
        const source = col.scenes.find((s) => s.id === sceneId);
        if (!source) return col;
        const cloned = cloneSceneWithFreshIds(source, copyTitle);
        const sourceIdx = col.scenes.findIndex((s) => s.id === sceneId);
        const nextScenes = [...col.scenes];
        nextScenes.splice(sourceIdx + 1, 0, cloned);
        return { ...col, activeSceneId: cloned.id, scenes: nextScenes };
      });
    },
    [updateCollection],
  );

  const deleteScene = useCallback(
    (sceneId: string) => {
      updateCollection((col) => {
        if (col.scenes.length <= 1) return col;
        const remaining = col.scenes.filter((s) => s.id !== sceneId);
        const nextActive = col.activeSceneId === sceneId ? remaining[0]?.id : col.activeSceneId;
        return {
          ...col,
          ...(nextActive ? { activeSceneId: nextActive } : {}),
          scenes: remaining,
        };
      });
    },
    [updateCollection],
  );

  const reorderScene = useCallback(
    (sceneId: string, direction: -1 | 1) => {
      updateCollection((col) => reorderSceneWithinCollection(col, sceneId, direction));
    },
    [updateCollection],
  );

  const savePreset = useCallback(
    async (preset: PromptBasePreset, expectedRevision?: string) => {
      const saved = await callOp("presets.save", {
        preset,
        ...(expectedRevision ? { expectedRevision } : {}),
      });
      await refreshPresets();
      return saved;
    },
    [refreshPresets],
  );

  const deletePreset = useCallback(
    async (id: string) => {
      await callOp("presets.delete", { id });
      if (historyRef.current?.present.basePresetId === id) {
        updateCollection((col) => {
          const { basePresetId: _removed, ...rest } = col;
          return rest;
        });
      }
      await refreshPresets();
    },
    [refreshPresets, updateCollection],
  );

  const exportBundle = useCallback(async (ids?: readonly string[]): Promise<CollectionBundle> => {
    return callOp("collections.export", ids && ids.length > 0 ? { ids } : {});
  }, []);

  const importBundle = useCallback(
    async (bundle: CollectionBundle) => {
      const res = await callOp("collections.import", { bundle });
      await reloadWorkspace(res.collections[0]?.collection.id);
      return res;
    },
    [reloadWorkspace],
  );

  return {
    collections,
    storedPresets,
    activeCollection,
    activeScene,
    activePreset,
    loading: syncState.loading,
    loadingCollection: syncState.loadingCollection,
    saving: syncState.saving,
    dirty: syncState.dirty,
    revisionConflict: syncState.revisionConflict,
    canUndo: canUndoDraft(history),
    canRedo: canRedoDraft(history),
    undo,
    redo,
    reloadWorkspace,
    selectCollection,
    createNewCollection,
    saveCustomCollection,
    duplicateActiveCollection,
    deleteCollectionById,
    updateCollection,
    updateActiveScene,
    selectScene,
    addScene,
    duplicateScene,
    deleteScene,
    reorderScene,
    applyServerCollection,
    reloadFromServer,
    forceSaveOverwrite,
    savePreset,
    deletePreset,
    exportBundle,
    importBundle,
  };
}
