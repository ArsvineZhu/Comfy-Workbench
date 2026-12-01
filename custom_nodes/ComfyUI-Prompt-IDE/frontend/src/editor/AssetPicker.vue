<script setup lang="ts">
import { computed, ref, shallowRef, useId, watch } from "vue";
import { validateAsset } from "../document/validate";
import type { AssetSummary, StoredAsset } from "../document/types";
import { libraryClient } from "../library/client";
import ActionMenu from "../ui/ActionMenu.vue";
import Icon from "../ui/Icon.vue";
import { contentPreview } from "./assetPreview";
import { useLibraryList } from "./useLibraryList";

const props = withDefaults(defineProps<{ replaceLabel?: string; browse?: boolean }>(), { browse: true });
const emit = defineEmits<{
  insert: [snapshot: StoredAsset];
  replace: [snapshot: StoredAsset];
  export: [id: string];
}>();

const q = ref("");
const scope = ref("");
const category = ref("");
const selectedId = ref<string | null>(null);
const picked = shallowRef<StoredAsset | null>(null);
const id = useId();
const previewId = `asset-preview-${id}`;
const filtered = computed(() => Boolean(q.value || scope.value || category.value));
const preview = computed(() => picked.value ? contentPreview(picked.value.asset.content) : null);
let readEpoch = 0;

function clearPreview() {
  readEpoch++;
  selectedId.value = null;
  picked.value = null;
}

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
} = useLibraryList<AssetSummary, { q: string; scope: string; category: string }>({
  kind: "asset",
  isBrowseActive: () => props.browse,
  readQuery: () => ({ q: q.value, scope: scope.value, category: category.value }),
  isUnfiltered: (query) => !query.q && !query.scope && !query.category,
  fetchPage: (query, nextCursor) => libraryClient.listAssets({ ...query, cursor: nextCursor }),
  onRefreshed: (nextItems) => {
    const saved = picked.value && nextItems.find(({ id: entryId }) => entryId === picked.value?.asset.id);
    if (saved && saved.revision !== picked.value?.revision) void read(saved.id);
  },
  onRemoved: (asset) => {
    if (selectedId.value === asset.id) clearPreview();
  },
});

function selectAsset(assetId: string) {
  if (selectedId.value === assetId) clearPreview();
  else void read(assetId);
}

async function read(assetId: string) {
  const epoch = ++readEpoch;
  selectedId.value = assetId;
  picked.value = null;
  error.value = "";
  const result = await libraryClient.getAsset(assetId);
  if (epoch !== readEpoch) return;
  if (!result.ok) {
    clearPreview();
    error.value = result.error.message;
    return;
  }
  try {
    validateAsset(result.data.asset);
    picked.value = result.data;
  } catch (reason) {
    clearPreview();
    error.value = String(reason);
  }
}

watch(() => props.browse, (browse) => {
  if (browse) void list();
  else pauseBrowse();
}, { immediate: true });

watch([q, scope, category], () => {
  scheduleSearch(clearPreview);
});

defineExpose({ refresh: () => list() });
</script>

<template>
  <section v-if="browse" class="pie-library-section pie-assets" aria-label="资产" :aria-busy="loading" data-ax-region="assets-library">
    <div v-if="hasSearch || filtered" class="pie-assets-toolbar">
      <label class="pie-search-input-wrap">
        <Icon name="search" :size="15" class="pie-search-icon" />
        <input v-model="q" class="pie-library-search" type="search" aria-label="搜索资产" placeholder="搜索分组资产…">
      </label>

      <ActionMenu label="筛选" icon="sliders" compact align="end">
        <div class="pie-filter-popover">
          <label class="pie-field">
            <span>作用域</span>
            <input v-model="scope" placeholder="例如 character / work">
          </label>
          <label class="pie-field">
            <span>分类</span>
            <input v-model="category" placeholder="输入分类名称">
          </label>
          <button v-if="scope || category" type="button" class="pie-quiet" @click="scope = ''; category = ''">清空筛选</button>
        </div>
      </ActionMenu>
    </div>

    <div v-if="removed" class="pie-card pie-library-feedback">
      <span role="status">已将「{{ removed.title }}」移至回收站</span>
      <button :ref="setUndoButton" type="button" class="pie-tonal" :disabled="Boolean(pending)" @click="restore">撤销移除</button>
    </div>

    <p v-if="error" class="pie-inline-error" role="alert">{{ error }}</p>
    <p v-if="unreadable" class="pie-muted-note" role="status">有 {{ unreadable }} 项资产无法读取。</p>

    <div v-if="loading && !loaded" class="pie-empty-state" role="status">正在加载资产…</div>
    <div v-else-if="loaded && !items.length && !loading" class="pie-empty-state">
      <Icon name="bookmark" :size="24" />
      <p>{{ filtered ? "没有匹配的分组资产" : "还没有分组资产" }}</p>
      <span class="pie-muted-note">在编辑器“更多操作 → 保存为资产”即可把常用分组保存为复用预设。</span>
    </div>

    <ul v-if="items.length" class="pie-library-list">
      <li v-for="asset in items" :key="asset.id" class="pie-library-row pie-card" :class="{ 'is-selected': selectedId === asset.id }">
        <div class="pie-library-row-bar">
          <button
            type="button"
            class="pie-library-row-main"
            :data-library-id="asset.id"
            :aria-expanded="selectedId === asset.id"
            :aria-controls="selectedId === asset.id ? previewId : undefined"
            :disabled="pending === asset.id"
            @click="selectAsset(asset.id)"
          >
            <bdi class="pie-library-row-title">{{ asset.title }}</bdi>
            <span v-if="asset.description || asset.tags.length" class="pie-library-row-meta">
              {{ asset.description || asset.tags.join(" · ") }}
            </span>
          </button>

          <ActionMenu
            :label="`${asset.title}的操作`"
            :show-label="false"
            compact
            @close="confirming === asset.id && (confirming = null)"
          >
            <template #default="{ close }">
              <div v-if="confirming === asset.id" class="pie-confirm-popover">
                <p>将「{{ asset.title }}」移至回收站？</p>
                <div class="pie-actions">
                  <button type="button" class="pie-quiet" @click="confirming = null; close()">取消</button>
                  <button type="button" class="pie-danger" :disabled="Boolean(pending)" @click="remove(asset); close()">移至回收站</button>
                </div>
              </div>
              <template v-else>
                <button type="button" role="menuitem" class="pie-popover-item" @click="emit('export', asset.id); close()">
                  <Icon name="download" :size="14" />
                  <span class="pie-popover-item-label">导出资产 JSON</span>
                </button>
                <div class="pie-popover-divider" role="separator" />
                <button type="button" role="menuitem" class="pie-popover-item pie-danger" :disabled="Boolean(pending)" @click="confirming = asset.id">
                  <Icon name="trash" :size="14" />
                  <span class="pie-popover-item-label">移至回收站</span>
                </button>
              </template>
            </template>
          </ActionMenu>
        </div>

        <article v-if="selectedId === asset.id" :id="previewId" class="pie-asset-preview" aria-label="资产预览">
          <p v-if="!picked" class="pie-muted-note" role="status">正在读取资产…</p>
          <template v-else-if="preview">
            <div class="pie-asset-pair">
              <div class="pie-asset-pane">
                <strong class="pie-asset-side"><span class="pie-dot pie-dot-pos" /> 正面</strong>
                <pre class="pie-mono">{{ preview.positive || "（空）" }}</pre>
              </div>
              <div class="pie-asset-pane">
                <strong class="pie-asset-side"><span class="pie-dot pie-dot-neg" /> 负面</strong>
                <pre class="pie-mono">{{ preview.negative || "（空）" }}</pre>
              </div>
            </div>
            <div class="pie-actions">
              <button type="button" class="pie-primary" :disabled="Boolean(pending)" @click="emit('insert', picked)">
                <Icon name="plus" :size="14" /> 添加到作品
              </button>
              <button v-if="props.replaceLabel" type="button" class="pie-tonal" :disabled="Boolean(pending)" @click="emit('replace', picked)">
                替换 {{ props.replaceLabel }}
              </button>
            </div>
          </template>
        </article>
      </li>
    </ul>

    <button v-if="cursor" type="button" class="pie-quiet" :disabled="loading" @click="list(true)">加载更多</button>
  </section>
</template>

<style scoped>
.pie-assets {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--pie-space-3);
  min-inline-size: 0;
}

.pie-assets-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--pie-space-2);
}

.pie-filter-popover {
  display: grid;
  gap: var(--pie-space-2);
  padding: var(--pie-space-2);
  inline-size: min(17rem, calc(100vw - 2.5rem));
}

.pie-library-row.is-selected {
  border-color: var(--pie-accent-border);
}

.pie-library-row-bar {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--pie-space-2);
  padding-inline-end: 0.25rem;
}

.pie-asset-preview {
  display: grid;
  gap: var(--pie-space-3);
  padding: var(--pie-space-3);
  margin: 0 0.25rem 0.25rem;
  border-radius: var(--pie-radius-sm);
  background: var(--pie-well);
  border: 1px solid var(--pie-border);
}

.pie-asset-pair {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(13rem, 100%), 1fr));
  gap: var(--pie-space-3);
}

.pie-asset-pane {
  display: grid;
  gap: 0.25rem;
  min-inline-size: 0;
}

.pie-asset-side {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  font-size: var(--pie-text-xs);
  color: var(--pie-text-secondary);
}

.pie-asset-pane pre {
  padding: var(--pie-space-2);
  border-radius: var(--pie-radius-xs);
  background: var(--pie-surface);
  border: 1px solid var(--pie-border);
  font-size: var(--pie-text-xs);
  line-height: 1.55;
  max-block-size: 11rem;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
