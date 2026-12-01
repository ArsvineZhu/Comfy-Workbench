import { forkDocument } from "./assets";
import { freezeDocument, importRawPrompt } from "./compile";
import { flushDraft, listDrafts, readDraft, writeDraft, type DraftRecord } from "./drafts";
import { createPresetGroup, promptGroupCatalog } from "./groupCatalog";
import { newId, pair, same } from "./model";
import { getLibraryPersistence } from "./persistence";
import { createDocumentStore } from "./store";
import { validateFreeze } from "./validate";
import type { ApiResult, DocumentOpenSource, DocumentStore, EditorBinding, FrozenPromptDocument, HostInputs, StoredWork } from "./types";

type Listener = (store: DocumentStore) => void;
type BindingSyncState = {
  timer: ReturnType<typeof setTimeout> | null;
  store: DocumentStore;
  binding: EditorBinding;
  inFlight?: Promise<void>;
  pending?: boolean;
};
const stores = new Map<string, DocumentStore>();
const listeners = new Map<string, Set<Listener>>();
const retained = new Map<string, Map<string, DocumentStore>>();
const recoveryListeners = new Map<string, Set<() => void>>();
const failedRecoveries = new WeakSet<DocumentStore>();
const hydratedStores = new WeakSet<DocumentStore>();
const starterStores = new WeakSet<DocumentStore>();
const bindingSyncs = new Map<string, BindingSyncState>();
const activeHydrations = new Map<string, { workflowId: string; promise: Promise<void> }>();
let host: HostInputs | undefined;

const keyOf = (binding: EditorBinding) => JSON.stringify([binding.workflowId, binding.nodeLocatorId]);

export function currentStoreForBinding(binding: EditorBinding): DocumentStore | undefined {
  return stores.get(keyOf(binding));
}

export function frozenForBinding(binding: EditorBinding): FrozenPromptDocument | null {
  return stores.get(keyOf(binding))?.session.frozen ?? null;
}

export function isHydratedBindingStore(store: DocumentStore): boolean {
  return hydratedStores.has(store);
}

export function isStarterBindingStore(store: DocumentStore): boolean {
  return starterStores.has(store);
}

async function runBindingSync(key: string): Promise<void> {
  const state = bindingSyncs.get(key);
  if (!state) return;
  if (state.inFlight) {
    state.pending = true;
    return state.inFlight;
  }
  const task = (async () => {
    do {
      state.pending = false;
      if (stores.get(key) !== state.store) break;
      const { freezeId } = state.store.session.frozen;
      const { saved } = state.store.session;
      try {
        await getLibraryPersistence().saveBinding(state.binding, state.store.session.frozen, saved);
      } catch (error) {
        console.warn("[PromptIDE] Failed to persist workflow binding:", error);
      }
      if (stores.get(key) === state.store && state.store.session.frozen.freezeId !== freezeId) {
        state.pending = true;
      }
    } while (state.pending);
  })().finally(() => {
    state.inFlight = undefined;
    if (!state.timer && !state.pending && bindingSyncs.get(key) === state) {
      bindingSyncs.delete(key);
    }
  });
  state.inFlight = task;
  return task;
}

export function scheduleBindingSync(binding: EditorBinding, store: DocumentStore, immediate = false): void {
  const key = keyOf(binding);
  const existing = bindingSyncs.get(key);
  if (existing?.timer) clearTimeout(existing.timer);
  const state: BindingSyncState = existing ?? {
    timer: null,
    store,
    binding: { ...binding },
  };
  state.timer = null;
  state.store = store;
  state.binding = { ...binding };
  if (state.inFlight) state.pending = true;
  bindingSyncs.set(key, state);
  if (immediate) {
    void runBindingSync(key);
    return;
  }
  state.timer = setTimeout(() => {
    state.timer = null;
    void runBindingSync(key);
  }, 500);
}

async function flushBindingState(key: string, state: BindingSyncState): Promise<void> {
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
    await runBindingSync(key);
    return;
  }
  if (state.inFlight) {
    await state.inFlight;
    return;
  }
  await runBindingSync(key);
}

export async function flushWorkflowBindings(workflowId: string): Promise<void> {
  const entries = [...bindingSyncs.entries()].filter(([, state]) => state.binding.workflowId === workflowId);
  await Promise.all(entries.map(([key, state]) => flushBindingState(key, state)));
}

export function hydrateBinding(binding: EditorBinding, placeholder: DocumentStore): Promise<void> {
  const key = keyOf(binding);
  const placeholderFreezeId = placeholder.session.frozen.freezeId;
  const canApply = () =>
    stores.get(key) === placeholder
    && placeholder.session.past.length === 0
    && placeholder.session.frozen.freezeId === placeholderFreezeId;

  const promise = (async () => {
    try {
      const persistence = getLibraryPersistence();
      const remote = await persistence.getBinding(binding).catch((error) => {
        console.warn("[PromptIDE] Failed to fetch workflow binding:", error);
        return null;
      });
      if (!canApply()) return;
      if (remote?.ok) {
        validateFreeze(remote.data.freeze);
        let savedWork: StoredWork | null = null;
        if (remote.data.savedWorkId) {
          const workRes = await persistence.getWork(remote.data.savedWorkId).catch((error) => {
            console.warn("[PromptIDE] Failed to fetch bound saved work:", error);
            return null;
          });
          if (workRes?.ok) savedWork = workRes.data;
        }
        if (!canApply()) return;
        const hydrated = createDocumentStore(remote.data.freeze, savedWork, binding, host);
        hydratedStores.add(hydrated);
        publish(binding, hydrated);
        return;
      }
      const drafts = await listDrafts(binding).catch((error) => {
        console.warn("[PromptIDE] Failed to read browser drafts:", error);
        return [] as DraftRecord[];
      });
      if (!canApply() || !drafts.length) return;
      const latest = [...drafts].sort((a, b) => b.freeze.createdAt.localeCompare(a.freeze.createdAt))[0];
      if (!latest) return;
      validateFreeze(latest.freeze);
      if (!canApply()) return;
      const restored = createDocumentStore(latest.freeze, latest.saved, binding, host);
      hydratedStores.add(restored);
      publish(binding, restored);
      scheduleBindingSync(binding, restored, true);
    } catch (error) {
      console.warn("[PromptIDE] Ignored invalid binding or draft during hydration:", error);
    }
  })().finally(() => {
    if (activeHydrations.get(key)?.promise === promise) activeHydrations.delete(key);
  });
  activeHydrations.set(key, { workflowId: binding.workflowId, promise });
  return promise;
}

export async function waitForWorkflowHydration(workflowId: string): Promise<void> {
  const pendingHydrations = [...activeHydrations.values()]
    .filter((entry) => entry.workflowId === workflowId)
    .map((entry) => entry.promise);
  if (pendingHydrations.length) await Promise.all(pendingHydrations);
}

export function configureEditorHost(hostInputs: HostInputs): void {
  host = hostInputs;
}

export function subscribeBinding(binding: EditorBinding, listener: Listener): () => void {
  const key = keyOf(binding);
  const active = listeners.get(key) ?? new Set();
  listeners.set(key, active);
  active.add(listener);
  return () => {
    active.delete(listener);
    if (!active.size) listeners.delete(key);
  };
}

function publish(binding: EditorBinding, store: DocumentStore): DocumentStore {
  const key = keyOf(binding);
  stores.set(key, store);
  for (const listener of listeners.get(key) ?? []) listener(store);
  return store;
}

async function persist(binding: EditorBinding, store: DocumentStore | undefined): Promise<void> {
  if (!store) return;
  await flushDraft(binding);
  if (store.session.dirty) await writeDraft(binding, { freeze: store.session.frozen, saved: store.session.saved });
}

function keepUntilSaved(binding: EditorBinding, store: DocumentStore | undefined) {
  if (!store) return;
  const workId = store.session.document.id;
  const key = keyOf(binding);
  const entries = retained.get(key) ?? new Map();
  retained.set(key, entries);
  entries.set(workId, store);
  void persist(binding, store).then(() => {
    if (entries.get(workId) === store) entries.delete(workId);
    if (!entries.size && retained.get(key) === entries) retained.delete(key);
  }).catch(() => {
    failedRecoveries.add(store);
    for (const listener of recoveryListeners.get(key) ?? []) listener();
  });
}

function fork(freeze: FrozenPromptDocument, title: string): FrozenPromptDocument {
  return freezeDocument(forkDocument(freeze.document, { documentId: newId(), title }),
    { freezeId: newId(), createdAt: new Date().toISOString() });
}

export function openFrozenDocument(frozen: FrozenPromptDocument, source: DocumentOpenSource, binding: EditorBinding): DocumentStore {
  validateFreeze(frozen);
  const current = stores.get(keyOf(binding));
  if (source === "workflow" && current?.session.frozen.freezeId === frozen.freezeId) return current;
  const selected = source === "generation" ? fork(frozen, `${frozen.document.title} · 继续创作`) : frozen;
  const store = createDocumentStore(selected, null, binding, host);
  keepUntilSaved(binding, current);
  return publish(binding, store);
}

export function activateDocument(binding: EditorBinding): DocumentStore {
  const active = stores.get(keyOf(binding));
  if (active) return active;
  const document = importRawPrompt({ positive: "", negative: "", origin: pair(() => ({ kind: "manual" })) },
    { title: "新作品", documentId: newId(), newId });
  const group = document.blocks[0];
  if (group?.kind === "local") {
    group.content.groups = promptGroupCatalog.map((preset) => createPresetGroup(preset.key, preset.title));
    group.label = null;
  }
  const store = openFrozenDocument(freezeDocument(document, { freezeId: newId(), createdAt: new Date().toISOString() }), "workflow", binding);
  starterStores.add(store);
  return store;
}

export async function openWork(workId: string, binding: EditorBinding, mode: "bind" | "copy"): Promise<ApiResult<DocumentStore>> {
  const key = keyOf(binding);
  const current = stores.get(key);
  const result = await getLibraryPersistence().getWork(workId);
  if (!result.ok) return result;
  try {
    validateFreeze(result.data.freeze);
    await persist(binding, current);
    if (current !== stores.get(key)) return { ok: false, error: {
      code: "WORK_SELECTION_CHANGED", message: "当前作品已经切换，请重新选择。", retryable: true,
    } };
    const selected = mode === "copy" ? fork(result.data.freeze, `${result.data.freeze.document.title} · 副本`) : result.data.freeze;
    const store = createDocumentStore(selected, mode === "bind" ? result.data : null, binding, host);
    return { ok: true, data: publish(binding, store) };
  } catch (error) {
    return { ok: false, error: { code: "WORK_OPEN_FAILED", message: error instanceof Error ? error.message : "无法打开作品。", retryable: true } };
  }
}

export function forkCurrentDocument(store: DocumentStore, title: string): DocumentStore {
  return openFrozenDocument(fork(store.session.frozen, title), "workflow", store.session.binding);
}

export async function availableDraft(binding: EditorBinding, workId: string, saved: StoredWork | null) {
  const inMemory = retained.get(keyOf(binding))?.get(workId);
  const draft = inMemory
    ? { freeze: inMemory.session.frozen, saved: inMemory.session.saved }
    : await readDraft(binding, workId);
  if (!draft || (saved && same(draft.freeze.document, saved.freeze.document))
      || (draft.saved && same(draft.freeze.document, draft.saved.freeze.document))) return null;
  return draft;
}

export function watchDraftRecovery(binding: EditorBinding, listener: () => void): () => void {
  const key = keyOf(binding);
  const active = recoveryListeners.get(key) ?? new Set();
  recoveryListeners.set(key, active);
  active.add(listener);
  return () => {
    active.delete(listener);
    if (!active.size) recoveryListeners.delete(key);
  };
}

export async function draftChoices(binding: EditorBinding) {
  const drafts = new Map<string, { draft: DraftRecord; failed: boolean }>();
  try {
    for (const draft of await listDrafts(binding)) drafts.set(draft.freeze.document.id, { draft, failed: false });
  } catch { /* The in-memory recovery list remains available. */ }
  const entries = retained.get(keyOf(binding));
  for (const [id, store] of entries ?? []) {
    drafts.set(id, { draft: { freeze: store.session.frozen, saved: store.session.saved }, failed: failedRecoveries.has(store) });
  }
  return [...drafts.values()].filter(({ draft }) => !draft.saved || !same(draft.freeze.document, draft.saved.freeze.document))
    .sort((left, right) => right.draft.freeze.createdAt.localeCompare(left.draft.freeze.createdAt))
    .map(({ draft, failed }) => ({ id: draft.freeze.document.id, title: draft.freeze.document.title, failed }));
}

export async function restoreBindingDraft(binding: EditorBinding, workId: string): Promise<DocumentStore | null> {
  const key = keyOf(binding);
  const current = stores.get(key);
  const saved = current?.session.document.id === workId ? current.session.saved : null;
  const inMemory = retained.get(key)?.get(workId);
  const draft = await availableDraft(binding, workId, saved);
  if (!draft || current !== stores.get(key) || draft.freeze.freezeId === current?.session.frozen.freezeId) return null;
  validateFreeze(draft.freeze);
  if (current && current.session.document.id !== workId) keepUntilSaved(binding, current);
  return publish(binding, inMemory ?? createDocumentStore(draft.freeze, draft.saved, binding, host));
}
