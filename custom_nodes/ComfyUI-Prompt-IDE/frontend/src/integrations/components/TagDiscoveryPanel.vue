<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import type { InsertTarget } from "../../../../contracts/document";
import type { ProviderStatus, SemanticCategory, TagCandidate, TagCategory } from "../../../../contracts/integrations";
import Icon from "../../ui/Icon.vue";
import SegmentedControl, { type SegmentOption } from "../../ui/SegmentedControl.vue";
import { categoryLabels } from "../candidates";
import { searchKeywords } from "../keyword/keywordClient";
import { relatedTags, searchSemantic } from "../semantic/semanticClient";
import type { IntegrationActions } from "../useIntegrations";
import SceneToTagsPanel from "./SceneToTagsPanel.vue";

const props = defineProps<{ actions: IntegrationActions; insertTarget: InsertTarget | null }>();
const emit = defineEmits<{ settings: []; showPrompt: [] }>();
const query = defineModel<string>("query", { required: true });

const panelMode = ref<"lookup" | "scene">("lookup");
const panelModeOptions: readonly SegmentOption[] = [
  { id: "lookup", label: "查词与关联", icon: "search" },
  { id: "scene", label: "描述转标签", icon: "bot" },
];

const keywordCategory = ref<TagCategory | "">("");
const candidates = ref<TagCandidate[]>([]);
const selected = ref<Record<string, string>>({});
const message = ref("");
const loading = ref("");
const showSetup = ref(false);
const inserted = ref(false);
const mode = ref<"keyword" | "semantic" | "related">("keyword");
const includeSensitive = ref(true);
const semanticCategories = ref<SemanticCategory[]>(["General", "Character", "Copyright"]);
const composing = ref(false);

const filterPills: Array<{ id: TagCategory | ""; label: string }> = [
  { id: "", label: "全部" },
  { id: "General", label: categoryLabels.General },
  { id: "Character", label: categoryLabels.Character },
  { id: "Copyright", label: categoryLabels.Copyright },
  { id: "Artist", label: categoryLabels.Artist },
  { id: "Meta", label: categoryLabels.Meta },
];

const choices = computed(() => candidates.value.flatMap((candidate) => candidate.id in selected.value
  ? [{ candidate, insertionText: selected.value[candidate.id] }]
  : []));

let active: AbortController | undefined;

function begin(label: string) {
  active?.abort();
  active = new AbortController();
  loading.value = label;
  message.value = "";
  showSetup.value = false;
  inserted.value = false;
  return active.signal;
}

function display(items: TagCandidate[]) {
  candidates.value = items;
  selected.value = {};
}

async function keywords() {
  if (!query.value.trim()) {
    cancel();
    mode.value = "keyword";
    message.value = "";
    showSetup.value = false;
    inserted.value = false;
    display([]);
    return;
  }
  const signal = begin("搜索本地词典…");
  mode.value = "keyword";
  try {
    const items = await searchKeywords({
      query: query.value,
      categories: keywordCategory.value ? [keywordCategory.value] : undefined,
    }, signal);
    if (!signal.aborted) display(items);
  } catch (error) {
    if (!signal.aborted) message.value = error instanceof Error ? error.message : "关键词检索失败。";
  } finally {
    if (!signal.aborted) loading.value = "";
  }
}

async function semantics(related: boolean) {
  if (composing.value || (!related && !query.value.trim())) return;
  const tags = choices.value.map(({ candidate }) => candidate.canonical);
  if (related && !tags.length) return;
  const targetCategories: SemanticCategory[] = keywordCategory.value && keywordCategory.value !== "Unknown"
    ? [keywordCategory.value]
    : semanticCategories.value;
  if (!targetCategories.length) {
    message.value = "至少选择一个语义检索类别。";
    return;
  }
  const signal = begin(related ? "查找关联词…" : "语义检索中…");
  const filters = { categories: targetCategories, includeSensitive: includeSensitive.value };
  const update = (status: ProviderStatus) => {
    if (signal.aborted) return;
    if (status.state === "loading") loading.value = "语义服务预热中…";
  };
  const result = related
    ? await relatedTags({ tags, ...filters }, signal, update)
    : await searchSemantic({ query: query.value, ...filters }, signal, update);
  if (signal.aborted) return;
  loading.value = "";
  if (result.ok) {
    mode.value = related ? "related" : "semantic";
    display(result.data.items);
    if (result.data.corrections && Object.keys(result.data.corrections).length) {
      message.value = Object.entries(result.data.corrections)
        .map(([from, to]) => `${from} → ${to}`).join(" · ");
    }
  } else {
    message.value = result.error.message;
    showSetup.value = result.error.code === "PROVIDER_NOT_INSTALLED";
  }
}

function select(candidate: TagCandidate, checked: boolean) {
  if (checked) selected.value[candidate.id] = candidate.canonical;
  else delete selected.value[candidate.id];
}

function insert() {
  const count = choices.value.length;
  const result = props.actions.insertCandidates(props.insertTarget, choices.value);
  inserted.value = result.ok;
  if (result.ok) {
    message.value = `已插入 ${count} 个标签。`;
    selected.value = {};
  } else {
    message.value = result.error.message;
  }
}

function cancel() {
  active?.abort();
  loading.value = "";
}

function onSelectPanelMode(next: string) {
  if (next === "lookup" || next === "scene") panelMode.value = next;
}

watch([query, keywordCategory], keywords, { immediate: true });
onBeforeUnmount(cancel);
</script>

<template>
  <div class="pi-discovery" data-ax-region="tag-discovery">
    <SegmentedControl
      :model-value="panelMode"
      size="sm"
      fill
      label="查词模式"
      :options="panelModeOptions"
      @update:model-value="onSelectPanelMode"
    />

    <SceneToTagsPanel
      v-if="panelMode === 'scene'"
      :actions="actions"
      @settings="emit('settings')"
      @show-prompt="emit('showPrompt')"
    />

    <template v-else>
    <form class="pi-search-form" @submit.prevent="semantics(false)">
      <label class="pi-search-input-wrap">
        <Icon name="search" :size="15" class="pi-search-icon" />
        <input
          v-model="query"
          data-tag-search
          type="search"
          aria-label="查找标签"
          placeholder="输入英文、中文或别名（回车启用语义检索）"
          enterkeyhint="search"
          :data-prompt-ide-composing="composing ? '' : undefined"
          @compositionstart="composing = true"
          @compositionend="composing = false"
          @keydown.enter="(event) => { if (event.isComposing || composing) event.preventDefault(); }"
        />
      </label>
      <button class="pie-tonal" type="submit" :disabled="!query.trim()">
        <Icon name="sparkles" :size="14" />
        <span>语义搜索</span>
      </button>
    </form>

    <div class="pi-filter-strip" role="group" aria-label="标签类别筛选">
      <button
        v-for="pill in filterPills"
        :key="pill.id || 'all'"
        type="button"
        class="pi-filter-pill"
        :aria-pressed="keywordCategory === pill.id"
        @click="keywordCategory = pill.id"
      >
        {{ pill.label }}
      </button>
      <label class="pi-sensitive-toggle">
        <input v-model="includeSensitive" type="checkbox" />
        <span>敏感词</span>
      </label>
    </div>

    <div v-if="loading || message" class="pie-card pi-feedback-card">
      <span class="pi-feedback-text" role="status">{{ loading || message }}</span>
      <div class="pi-inline-actions">
        <button v-if="loading" class="pie-quiet pi-compact-btn" type="button" @click="cancel">取消</button>
        <button v-if="showSetup" class="pie-tonal pi-compact-btn" type="button" @click="emit('settings')">配置本地语义</button>
        <button v-if="inserted" class="pie-tonal pi-compact-btn" type="button" @click="emit('showPrompt')">查看提示词</button>
      </div>
    </div>

    <div v-if="!query.trim()" class="pi-empty-hint">
      <Icon name="tag" :size="20" />
      <p>支持 15 万+ Danbooru 中英双语标签、别名与释义瞬时检索，或按“语义搜索”用自然语言描述画面。</p>
    </div>
    <p v-else-if="!loading && !candidates.length && !message" class="pi-empty-hint">
      {{ mode === "keyword" ? "本地词典暂无匹配，可点击“语义搜索”扩展查找。" : "没有找到相关标签。" }}
    </p>

    <section v-if="candidates.length" class="pi-candidates" :aria-busy="Boolean(loading)" :aria-label="mode === 'keyword' ? '词典候选' : '语义候选'">
      <div v-if="choices.length || mode !== 'keyword'" class="pie-card pi-selection-dock">
        <div class="pi-insertion-target">
          <slot name="target" />
          <button v-if="mode !== 'keyword'" class="pie-quiet pi-compact-btn" type="button" @click="keywords">返回词典</button>
        </div>
        <div v-if="choices.length" class="pi-inline-actions">
          <button class="pie-primary pi-compact-btn" type="button" :disabled="!insertTarget || Boolean(loading)" @click="insert">
            <Icon name="plus" :size="13" /> 插入所选 ({{ choices.length }})
          </button>
          <button class="pie-tonal pi-compact-btn" type="button" :disabled="Boolean(loading)" @click="semantics(true)">
            <Icon name="sparkles" :size="13" /> 关联词
          </button>
        </div>
      </div>

      <ul class="pi-candidate-list" role="list">
        <li v-for="item in candidates" :key="item.id" class="pi-candidate-row" :class="{ 'is-selected': item.id in selected }">
          <label class="pi-candidate-label">
            <input
              :checked="item.id in selected"
              type="checkbox"
              @change="select(item, ($event.target as HTMLInputElement).checked)"
            />
            <span class="pi-candidate-main">
              <span class="pi-candidate-head">
                <strong class="pie-mono">{{ item.canonical }}</strong>
                <span v-if="item.translation" class="pi-candidate-zh">{{ item.translation }}</span>
              </span>
              <span class="pi-candidate-meta">
                <span class="pie-badge">{{ categoryLabels[item.category] }}</span>
                <span v-if="item.aliasFrom" class="pi-meta-alias">别名 {{ item.aliasFrom }}</span>
                <span v-if="item.count" class="pie-meta-count pie-num">{{ item.count.toLocaleString() }}</span>
              </span>
              <span v-if="item.wiki" class="pi-candidate-wiki" :title="item.wiki">{{ item.wiki }}</span>
            </span>
          </label>
          <div v-if="item.id in selected" class="pi-candidate-edit">
            <input
              v-model="selected[item.id]"
              class="pie-mono"
              type="text"
              :aria-label="`插入文本 · ${item.canonical}`"
              placeholder="自定义插入文本或权重"
              autocomplete="off"
            />
          </div>
        </li>
      </ul>
    </section>
    </template>
  </div>
</template>
