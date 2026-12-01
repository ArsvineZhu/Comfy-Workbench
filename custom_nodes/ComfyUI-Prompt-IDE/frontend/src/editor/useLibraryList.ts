import { nextTick, onBeforeUnmount, ref, shallowRef } from "vue";
import type { ApiResult, Id, ListResult, Revision, TrashResult } from "../document/types";
import { libraryClient } from "../library/client";

export interface LibraryListEntry {
  id: Id;
  title: string;
  revision: Revision;
}

export interface LibraryListOptions<Summary extends LibraryListEntry, Query> {
  kind: "asset" | "work";
  isBrowseActive: () => boolean;
  readQuery: () => Query;
  isUnfiltered: (query: Query) => boolean;
  fetchPage: (query: Query, cursor?: string) => Promise<ApiResult<ListResult<Summary>>>;
  onRefreshed?: (items: Summary[]) => void;
  onRemoved?: (item: Summary) => void;
}

export function useLibraryList<Summary extends LibraryListEntry, Query>(options: LibraryListOptions<Summary, Query>) {
  const items = shallowRef<Summary[]>([]);
  const cursor = ref<string | null>(null);
  const hasSearch = ref(false);
  const loaded = ref(false);
  const loading = ref(false);
  const unreadable = ref(0);
  const error = ref("");
  const confirming = ref<string | null>(null);
  const pending = ref<string | null>(null);
  const removed = shallowRef<{ title: string; undoToken: string } | null>(null);
  let undoEl: HTMLButtonElement | undefined;

  function setUndoButton(element: unknown): void {
    undoEl = element instanceof HTMLButtonElement ? element : undefined;
  }

  let requestEpoch = 0;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;

  async function refresh(append = false): Promise<void> {
    if (!options.isBrowseActive()) return;
    clearTimeout(searchTimer);
    const epoch = ++requestEpoch;
    const query = options.readQuery();
    loading.value = true;
    error.value = "";
    const result = await options.fetchPage(query, append ? cursor.value ?? undefined : undefined);
    if (epoch !== requestEpoch) return;
    loading.value = false;
    if (!result.ok) {
      error.value = result.error.message;
      return;
    }
    items.value = append ? [...items.value, ...result.data.items] : result.data.items;
    cursor.value = result.data.nextCursor;
    unreadable.value = result.data.unreadable?.length ?? 0;
    loaded.value = true;
    if (options.isUnfiltered(query)) {
      hasSearch.value = items.value.length > 1 || cursor.value !== null;
    }
    options.onRefreshed?.(items.value);
  }

  function scheduleSearch(beforeSchedule?: () => void): void {
    clearTimeout(searchTimer);
    if (!options.isBrowseActive()) return;
    requestEpoch++;
    loading.value = true;
    beforeSchedule?.();
    searchTimer = setTimeout(() => { void refresh(); }, 180);
  }

  function pauseBrowse(): void {
    clearTimeout(searchTimer);
    confirming.value = null;
  }

  async function remove(item: Summary): Promise<void> {
    if (pending.value || confirming.value !== item.id) return;
    pending.value = item.id;
    error.value = "";
    const result: ApiResult<TrashResult> = await libraryClient.trash(options.kind, item.id, item.revision);
    pending.value = null;
    if (!result.ok) {
      error.value = result.error.message;
      return;
    }
    confirming.value = null;
    options.onRemoved?.(item);
    removed.value = { title: item.title, undoToken: result.data.undoToken };
    items.value = items.value.filter(({ id }) => id !== item.id);
    if (options.isUnfiltered(options.readQuery())) {
      hasSearch.value = items.value.length > 1 || cursor.value !== null;
    }
    if (loading.value) await refresh();
    await nextTick();
    undoEl?.focus();
  }

  async function restore(): Promise<void> {
    if (!removed.value || pending.value) return;
    const section = undoEl?.closest("section");
    pending.value = removed.value.undoToken;
    const result = await libraryClient.restore(removed.value.undoToken);
    pending.value = null;
    if (!result.ok) {
      error.value = result.error.message;
      return;
    }
    await refresh();
    removed.value = null;
    await nextTick();
    (section?.querySelector<HTMLButtonElement>(`[data-library-id="${result.data.id}"]`) ?? section?.querySelector("input"))?.focus();
  }

  onBeforeUnmount(() => clearTimeout(searchTimer));

  return {
    items,
    cursor,
    hasSearch,
    loaded,
    loading,
    unreadable,
    error,
    confirming,
    pending,
    removed,
    setUndoButton,
    refresh,
    scheduleSearch,
    pauseBrowse,
    remove,
    restore,
  };
}
