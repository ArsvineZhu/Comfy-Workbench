<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { availableDraft, draftChoices, openWork, restoreBindingDraft, watchDraftRecovery } from "../document/registry";
import type { DocumentStore, WorkSummary } from "../document/types";
import { libraryClient } from "../library/client";
import ActionMenu from "../ui/ActionMenu.vue";
import Icon from "../ui/Icon.vue";
import { useLibraryList } from "./useLibraryList";

const props = defineProps<{ store: DocumentStore; browse: boolean }>();
const emit = defineEmits<{ message: [message: string]; export: [id: string]; opened: [] }>();

const search = ref("");
const draft = ref<string | null>(null);
const drafts = shallowRef<Awaited<ReturnType<typeof draftChoices>>>([]);
const failures = computed(() => drafts.value.filter(({ failed }) => failed));
const updatedDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium" });
let unwatch = () => {};

const {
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
  refresh: list,
  scheduleSearch,
  pauseBrowse,
  remove,
  restore,
} = useLibraryList<WorkSummary, string>({
  kind: "work",
  isBrowseActive: () => props.browse,
  readQuery: () => search.value,
  isUnfiltered: (query) => !query,
  fetchPage: (q, nextCursor) => libraryClient.listWorks({ q, cursor: nextCursor }),
});

async function refreshDrafts(store = props.store) {
  const records = await draftChoices(store.session.binding);
  if (store === props.store) drafts.value = records.filter(({ id }) => id !== store.session.document.id);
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
    pauseBrowse();
  }
}, { immediate: true });

watch(search, () => {
  scheduleSearch();
});

onBeforeUnmount(() => unwatch());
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
        <label class="pie-search-input-wrap pie-work-search">
          <Icon name="search" :size="15" class="pie-search-icon" />
          <input v-model="search" class="pie-library-search" type="search" aria-label="搜索作品" placeholder="搜索作品名称…">
        </label>
      </div>

      <div v-if="removed" class="pie-card pie-library-feedback">
        <span role="status">已将「{{ removed.title }}」移至回收站</span>
        <button :ref="setUndoButton" type="button" class="pie-tonal" :disabled="Boolean(pending)" @click="restore">撤销移除</button>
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
          class="pie-library-row pie-work-row pie-card"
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

.pie-draft-banner {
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

.pie-work-search {
  inline-size: min(100%, 26rem);
}

.pie-work-row {
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  padding: 0.25rem 0.5rem 0.25rem 0.25rem;
  transition: border-color var(--pie-duration-fast) var(--pie-ease);
}

.pie-work-row.is-current {
  border-color: var(--pie-accent-border);
  background: color-mix(in srgb, var(--pie-accent-surface) 35%, var(--pie-surface));
}

.pie-library-row-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--pie-space-2);
  max-inline-size: 100%;
}
</style>
