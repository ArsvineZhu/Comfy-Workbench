<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useId, watch } from "vue";
import { validateAsset } from "../document/validate";
import type { AssetSummary, StoredAsset } from "../document/types";
import { libraryClient } from "../library/client";
import ActionMenu from "../ui/ActionMenu.vue";
import Icon from "../ui/Icon.vue";
import { contentPreview } from "./assetPreview";

const props = withDefaults(defineProps<{ replaceLabel?: string; browse?: boolean }>(), { browse: true });
const emit = defineEmits<{
  insert: [snapshot: StoredAsset];
  replace: [snapshot: StoredAsset];
  export: [id: string];
  message: [message: string];
}>();

const q = ref("");
const scope = ref("");
const category = ref("");
const items = shallowRef<AssetSummary[]>([]);
const selectedId = ref<string | null>(null);
const picked = shallowRef<StoredAsset | null>(null);
const cursor = ref<string | null>(null);
const hasSearch = ref(false);
const loaded = ref(false);
const loading = ref(false);
const unreadable = ref(0);
const error = ref("");
const confirming = ref<string | null>(null);
const pending = ref<string | null>(null);
const removed = shallowRef<{ title: string; undoToken: string } | null>(null);
const undoButton = ref<HTMLButtonElement>();
const id = useId();
const previewId = `asset-preview-${id}`;
const filtered = computed(() => Boolean(q.value || scope.value || category.value));
const preview = computed(() => picked.value ? contentPreview(picked.value.asset.content) : null);
let listEpoch = 0;
let readEpoch = 0;
let searchTimer: ReturnType<typeof setTimeout> | undefined;

async function list(append = false) {
  if (!props.browse) return;
  clearTimeout(searchTimer);
  const epoch = ++listEpoch;
  const query = { q: q.value, scope: scope.value, category: category.value };
  loading.value = true;
  error.value = "";
  const result = await libraryClient.listAssets({ ...query, cursor: append ? cursor.value ?? undefined : undefined });
  if (epoch !== listEpoch) return;
  loading.value = false;
  if (!result.ok) { error.value = result.error.message; return; }
  items.value = append ? [...items.value, ...result.data.items] : result.data.items;
  cursor.value = result.data.nextCursor;
  unreadable.value = result.data.unreadable?.length ?? 0;
  loaded.value = true;
  if (!query.q && !query.scope && !query.category) hasSearch.value = items.value.length > 1 || cursor.value !== null;
  const saved = picked.value && items.value.find(({ id }) => id === picked.value?.asset.id);
  if (saved && saved.revision !== picked.value?.revision) void read(saved.id);
}

function clearPreview() {
  readEpoch++;
  selectedId.value = null;
  picked.value = null;
}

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

async function remove(asset: AssetSummary) {
  if (pending.value || confirming.value !== asset.id) return;
  pending.value = asset.id;
  error.value = "";
  const result = await libraryClient.trash("asset", asset.id, asset.revision);
  pending.value = null;
  if (!result.ok) { error.value = result.error.message; return; }
  confirming.value = null;
  if (selectedId.value === asset.id) clearPreview();
  removed.value = { title: asset.title, undoToken: result.data.undoToken };
  items.value = items.value.filter(({ id }) => id !== asset.id);
  if (!filtered.value) hasSearch.value = items.value.length > 1 || cursor.value !== null;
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

watch(() => props.browse, (browse) => {
  if (browse) void list();
  else {
    clearTimeout(searchTimer);
    confirming.value = null;
  }
}, { immediate: true });

watch([q, scope, category], () => {
  clearTimeout(searchTimer);
  if (!props.browse) return;
  listEpoch++;
  loading.value = true;
  clearPreview();
  searchTimer = setTimeout(() => { void list(); }, 180);
});

onBeforeUnmount(() => clearTimeout(searchTimer));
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
      <button ref="undoButton" type="button" class="pie-tonal" :disabled="Boolean(pending)" @click="restore">撤销移除</button>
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

.pie-search-input-wrap {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 14rem;
  min-inline-size: 0;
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

.pie-filter-popover {
  display: grid;
  gap: var(--pie-space-2);
  padding: var(--pie-space-2);
  inline-size: min(17rem, calc(100vw - 2.5rem));
}

.pie-field {
  display: grid;
  gap: 0.25rem;
  font-size: var(--pie-text-xs);
  color: var(--pie-text-secondary);
}

.pie-library-feedback {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--pie-space-2);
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
  gap: var(--pie-space-2);
  padding: 0.25rem;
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

.pie-dot {
  inline-size: 0.4375rem;
  block-size: 0.4375rem;
  border-radius: 50%;
}

.pie-dot-pos { background: var(--pie-positive-dot); }
.pie-dot-neg { background: var(--pie-negative-dot); }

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

.pie-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--pie-space-2);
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
