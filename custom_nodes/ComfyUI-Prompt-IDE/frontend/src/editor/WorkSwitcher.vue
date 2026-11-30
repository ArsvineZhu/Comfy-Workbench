<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { availableDraft, draftChoices, openWork, restoreBindingDraft, watchDraftRecovery } from "../document/registry";
import type { DocumentStore, WorkSummary } from "../document/types";
import { libraryClient } from "../library/client";
import ActionMenu from "../ui/ActionMenu.vue";
import Icon from "../ui/Icon.vue";

const props = defineProps<{ store: DocumentStore; browse: boolean }>();
const emit = defineEmits<{ message: [message: string]; export: [id: string]; opened: [] }>();
const search = ref("");
const items = shallowRef<WorkSummary[]>([]);
const cursor = ref<string | null>(null);
const hasSearch = ref(false);
const loaded = ref(false);
const loading = ref(false);
const error = ref("");
const unreadable = ref(0);
const draft = ref<string | null>(null);
const drafts = shallowRef<Awaited<ReturnType<typeof draftChoices>>>([]);
const failures = computed(() => drafts.value.filter(({ failed }) => failed));
const confirming = ref<string | null>(null);
const pending = ref<string | null>(null);
const removed = shallowRef<{ title: string; undoToken: string } | null>(null);
const undoButton = ref<HTMLButtonElement>();
const updatedDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium" });
let request = 0;
let searchTimer: ReturnType<typeof setTimeout> | undefined;
let unwatch = () => {};

async function refreshDrafts(store = props.store) {
  const records = await draftChoices(store.session.binding);
  if (store === props.store) drafts.value = records.filter(({ id }) => id !== store.session.document.id);
}

async function list(append = false) {
  if (!props.browse) return;
  clearTimeout(searchTimer);
  const sequence = ++request;
  const q = search.value;
  loading.value = true;
  error.value = "";
  const result = await libraryClient.listWorks({ q, cursor: append ? cursor.value ?? undefined : undefined });
  if (request !== sequence) return;
  loading.value = false;
  if (!result.ok) { error.value = result.error.message; return; }
  items.value = append ? [...items.value, ...result.data.items] : result.data.items;
  cursor.value = result.data.nextCursor;
  unreadable.value = result.data.unreadable?.length ?? 0;
  loaded.value = true;
  if (!q) hasSearch.value = items.value.length > 1 || cursor.value !== null;
}

async function discover(store: DocumentStore) {
  draft.value = null;
  const { binding, document, saved } = store.session;
  try {
    const found = await availableDraft(binding, document.id, saved);
    if (props.store === store && found && found.freeze.freezeId !== store.session.frozen.freezeId &&
        found.freeze.createdAt >= store.session.frozen.createdAt) draft.value = document.id;
  } catch { /* A browser without draft storage can still open a saved work. */ }
}

async function open(work: WorkSummary, mode: "bind" | "copy") {
  if (pending.value) return;
  pending.value = work.id;
  error.value = "";
  const result = await openWork(work.id, props.store.session.binding, mode);
  pending.value = null;
  if (!result.ok) { error.value = result.error.message; return; }
  confirming.value = null;
  emit("message", mode === "copy" ? "已创建独立作品。" : "已打开作品。");
  emit("opened");
}

async function useDraft(workId = draft.value) {
  if (!workId || pending.value) return;
  pending.value = workId;
  error.value = "";
  try {
    const store = await restoreBindingDraft(props.store.session.binding, workId);
    if (!store) return;
    draft.value = null;
    emit("opened");
  } catch (reason) { error.value = String(reason); }
  finally { pending.value = null; }
}

async function remove(work: WorkSummary) {
  if (pending.value || confirming.value !== work.id) return;
  pending.value = work.id;
  error.value = "";
  const result = await libraryClient.trash("work", work.id, work.revision);
  pending.value = null;
  if (!result.ok) { error.value = result.error.message; return; }
  confirming.value = null;
  removed.value = { title: work.title, undoToken: result.data.undoToken };
  items.value = items.value.filter(({ id }) => id !== work.id);
  if (!search.value) hasSearch.value = items.value.length > 1 || cursor.value !== null;
  if (loading.value) await list();
  await nextTick();
  undoButton.value?.focus();
}

async function restore() {
  if (!removed.value || pending.value) return;
  const section = undoButton.value?.closest("section");
  pending.value = removed.value.undoToken;
  const result = await libraryClient.restore(removed.value.undoToken);
  pending.value = null;
  if (!result.ok) { error.value = result.error.message; return; }
  await list();
  removed.value = null;
  await nextTick();
  (section?.querySelector<HTMLButtonElement>(`[data-library-id="${result.data.id}"]`) ?? section?.querySelector("input"))?.focus();
}

watch(() => props.store, (store) => {
  unwatch();
  unwatch = watchDraftRecovery(store.session.binding, () => { void refreshDrafts(store); });
  void discover(store);
  void refreshDrafts(store);
}, { immediate: true });

watch(() => props.browse, (browse, previous) => {
  if (browse) {
    void list();
    if (previous !== undefined) void refreshDrafts();
  } else {
    clearTimeout(searchTimer);
    confirming.value = null;
  }
}, { immediate: true });

watch(search, () => {
  clearTimeout(searchTimer);
  if (!props.browse) return;
  request++;
  loading.value = true;
  searchTimer = setTimeout(() => { void list(); }, 180);
});

onBeforeUnmount(() => { unwatch(); clearTimeout(searchTimer); });
defineExpose({ refresh: () => list() });
</script>

<template>
  <div v-if="browse || draft || failures.length" class="pie-work-library" data-ax-region="works-library">
    <div v-if="draft" class="pie-card pie-draft-banner" role="status">
      <div class="pie-draft-copy">
        <Icon name="history" :size="16" />
        <span>此作品有一份未保存的浏览器草稿。</span>
      </div>
      <div class="pie-actions">
        <button type="button" class="pie-tonal" :disabled="Boolean(pending)" @click="useDraft()">继续未保存编辑</button>
        <button type="button" class="pie-quiet" @click="draft = null">忽略草稿</button>
      </div>
    </div>

    <div v-if="!browse && failures.length" class="pie-card pie-draft-banner" role="status">
      <p>浏览器未能保存以下草稿，可恢复继续编辑：</p>
      <div class="pie-actions">
        <button v-for="record in failures" :key="record.id" type="button" class="pie-tonal" :disabled="Boolean(pending)" @click="useDraft(record.id)">
          {{ record.title }}
        </button>
      </div>
    </div>

    <p v-if="!browse && error" class="pie-inline-error" role="alert">{{ error }}</p>

    <section v-if="browse" class="pie-library-section" aria-label="作品" :aria-busy="loading">
      <div v-if="hasSearch || search" class="pie-library-header">
        <label class="pie-search-input-wrap">
          <Icon name="search" :size="15" class="pie-search-icon" />
          <input v-model="search" class="pie-library-search" type="search" aria-label="搜索作品" placeholder="搜索作品名称…">
        </label>
      </div>

      <div v-if="removed" class="pie-card pie-library-feedback">
        <span role="status">已将「{{ removed.title }}」移至回收站</span>
        <button ref="undoButton" type="button" class="pie-tonal" :disabled="Boolean(pending)" @click="restore">撤销移除</button>
      </div>

      <p v-if="error" class="pie-inline-error" role="alert">{{ error }}</p>
      <p v-if="unreadable" class="pie-muted-note" role="status">有 {{ unreadable }} 项作品无法读取。</p>

      <div v-if="loading && !loaded" class="pie-empty-state" role="status">
        <span>正在载入作品…</span>
      </div>
      <div v-else-if="loaded && !items.length && !drafts.length && !loading" class="pie-empty-state">
        <Icon name="folder" :size="24" />
        <p>{{ search ? "没有匹配的作品" : "还没有已保存的作品" }}</p>
        <span class="pie-muted-note">在顶部点击“保存提示词”即可归档当前作品。</span>
      </div>

      <ul v-if="drafts.length || items.length" class="pie-library-list">
        <li v-for="record in drafts" :key="`draft:${record.id}`" class="pie-library-row pie-card">
          <button type="button" class="pie-library-row-main" :disabled="Boolean(pending)" @click="useDraft(record.id)">
            <span class="pie-library-row-head">
              <bdi class="pie-library-row-title">{{ record.title }}</bdi>
              <span class="pie-badge pie-badge-warning">{{ record.failed ? "草稿待恢复" : "未保存草稿" }}</span>
            </span>
          </button>
        </li>

        <li
          v-for="work in items"
          :key="work.id"
          class="pie-library-row pie-card"
          :class="{ 'is-current': store.session.document.id === work.id }"
        >
          <button
            type="button"
            class="pie-library-row-main"
            :data-library-id="work.id"
            :aria-current="store.session.document.id === work.id ? 'true' : undefined"
            :aria-busy="pending === work.id"
            :disabled="Boolean(pending)"
            @click="open(work, 'bind')"
          >
            <span class="pie-library-row-head">
              <bdi class="pie-library-row-title">{{ work.title }}</bdi>
              <span v-if="store.session.document.id === work.id" class="pie-badge pie-badge-accent">当前作品</span>
            </span>
            <time class="pie-library-row-meta pie-num" :datetime="work.updatedAt">{{ updatedDate.format(new Date(work.updatedAt)) }}</time>
          </button>

          <ActionMenu
            :label="`${work.title}的操作`"
            :show-label="false"
            compact
            @close="confirming === work.id && (confirming = null)"
          >
            <template #default="{ close }">
              <div v-if="confirming === work.id" class="pie-confirm-popover">
                <p>将「{{ work.title }}」移至回收站？</p>
                <div class="pie-actions">
                  <button type="button" class="pie-quiet" @click="confirming = null; close()">取消</button>
                  <button type="button" class="pie-danger" :disabled="Boolean(pending)" @click="remove(work); close()">移至回收站</button>
                </div>
              </div>
              <template v-else>
                <button type="button" role="menuitem" class="pie-popover-item" :disabled="Boolean(pending)" @click="open(work, 'copy'); close()">
                  <Icon name="copy" :size="14" />
                  <span class="pie-popover-item-label">作为新作品打开</span>
                </button>
                <button type="button" role="menuitem" class="pie-popover-item" @click="emit('export', work.id); close()">
                  <Icon name="download" :size="14" />
                  <span class="pie-popover-item-label">导出为 JSON</span>
                </button>
                <div class="pie-popover-divider" role="separator" />
                <button type="button" role="menuitem" class="pie-popover-item pie-danger" :disabled="Boolean(pending)" @click="confirming = work.id">
                  <Icon name="trash" :size="14" />
                  <span class="pie-popover-item-label">移至回收站</span>
                </button>
              </template>
            </template>
          </ActionMenu>
        </li>
      </ul>

      <button v-if="cursor" type="button" class="pie-quiet" :disabled="loading" @click="list(true)">加载更多</button>
    </section>
  </div>
</template>

<style scoped>
.pie-work-library,
.pie-library-section {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--pie-space-3);
  min-inline-size: 0;
}

.pie-draft-banner,
.pie-library-feedback {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--pie-space-2);
}

.pie-draft-copy {
  display: inline-flex;
  align-items: center;
  gap: var(--pie-space-2);
  color: var(--pie-warning);
  font-weight: 500;
}

.pie-search-input-wrap {
  position: relative;
  display: flex;
  align-items: center;
  inline-size: min(100%, 26rem);
}

.pie-search-icon {
  position: absolute;
  inset-inline-start: 0.75rem;
  color: var(--pie-text-tertiary);
  pointer-events: none;
}

.pie-search-input-wrap input.pie-library-search {
  inline-size: 100%;
  padding-inline-start: 2.25rem;
}

.pie-library-list {
  display: grid;
  gap: var(--pie-space-2);
  list-style: none;
  padding: 0;
  margin: 0;
}

.pie-library-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--pie-space-2);
  padding: 0.25rem 0.5rem 0.25rem 0.25rem;
  transition: border-color var(--pie-duration-fast) var(--pie-ease);
}

.pie-library-row.is-current {
  border-color: var(--pie-accent-border);
  background: color-mix(in srgb, var(--pie-accent-surface) 35%, var(--pie-surface));
}

button.pie-library-row-main {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  justify-content: start;
  justify-items: start;
  gap: 0.1875rem;
  inline-size: 100%;
  min-inline-size: 0;
  padding: 0.5rem 0.625rem;
  border-color: transparent;
  background: transparent;
  text-align: start;
}

button.pie-library-row-main:hover:not(:disabled) {
  background: var(--pie-well);
}

.pie-library-row-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--pie-space-2);
  max-inline-size: 100%;
}

.pie-library-row-title {
  font-size: var(--pie-text-md);
  font-weight: 600;
  overflow-wrap: anywhere;
}

.pie-library-row-meta,
.pie-muted-note {
  font-size: var(--pie-text-xs);
  color: var(--pie-text-secondary);
}

.pie-empty-state {
  display: grid;
  justify-items: center;
  gap: var(--pie-space-2);
  padding: var(--pie-space-6);
  text-align: center;
  color: var(--pie-text-secondary);
  border: 1px dashed var(--pie-border-strong);
  border-radius: var(--pie-radius-md);
}

.pie-inline-error {
  color: var(--pie-danger);
  font-size: var(--pie-text-sm);
}

.pie-confirm-popover {
  display: grid;
  gap: var(--pie-space-2);
  padding: var(--pie-space-2);
  font-size: var(--pie-text-sm);
}

.pie-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--pie-space-2);
}

button.pie-popover-item {
  inline-size: 100%;
  min-block-size: 2rem;
  justify-content: flex-start;
  padding: 0.375rem 0.625rem;
  border-color: transparent;
  background: transparent;
  border-radius: var(--pie-radius-xs);
  font-size: var(--pie-text-sm);
  font-weight: 400;
  text-align: start;
}

button.pie-popover-item:hover:not(:disabled) {
  background: var(--pie-accent-fill);
  color: var(--pie-on-accent);
}

button.pie-popover-item.pie-danger:hover:not(:disabled) {
  background: var(--pie-danger);
  color: #ffffff;
}

.pie-popover-item-label {
  flex: 1 1 auto;
}

.pie-popover-divider {
  block-size: 1px;
  margin: 0.25rem 0.375rem;
  background: var(--pie-border);
}
</style>
