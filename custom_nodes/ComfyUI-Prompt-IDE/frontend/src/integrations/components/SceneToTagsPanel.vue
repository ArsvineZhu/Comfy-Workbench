<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import type { Polarity } from "../../../../contracts/document";
import type {
  CandidateSelection,
  LlmSettings,
  ProviderStatus,
  SceneTagAlternative,
  SceneTagGroup,
  SceneTagMatch,
  SceneToTagsResponse,
  TagCandidate,
} from "../../../../contracts/integrations";
import Icon from "../../ui/Icon.vue";
import { categoryLabels } from "../candidates";
import { convertSceneToTags, getLlmSettings } from "../semantic/sceneClient";
import type { IntegrationActions } from "../useIntegrations";

const props = defineProps<{ actions: IntegrationActions }>();
const emit = defineEmits<{ settings: []; showPrompt: [] }>();

const description = ref("");
const includeSensitive = ref(true);
const useLlm = ref(true);
const llmConfig = ref<LlmSettings | null>(null);
const loading = ref("");
const message = ref("");
const inserted = ref(false);
const result = ref<SceneToTagsResponse | null>(null);
const selected = ref<Record<string, boolean>>({});
const expandedAltId = ref<string | null>(null);

const matchKindLabels: Record<SceneTagMatch["matchKind"], string> = {
  exact: "精确",
  alias: "别名",
  semantic: "语义",
};

const engineLabels: Record<string, string> = {
  "llm+semantic": "LLM + 语义",
  "llm+lexicon": "LLM + 词库",
  "offline+semantic": "本地规则 + 语义",
  offline: "本地规则 + 词库",
};

const lifecycle = new AbortController();
let active: AbortController | undefined;

void getLlmSettings(lifecycle.signal).then((res) => {
  if (res.ok && !lifecycle.signal.aborted) llmConfig.value = res.data;
});

const allSections = computed<Array<{ key: string; title: string; polarity: Polarity; items: SceneTagMatch[] }>>(() => {
  if (!result.value) return [];
  const sections = result.value.groups.map((group: SceneTagGroup) => ({
    key: `pos:${group.groupKey}`,
    title: group.groupTitle,
    polarity: "positive" as Polarity,
    items: group.items,
  }));
  if (result.value.negative.length) {
    sections.push({
      key: "neg:style-quality",
      title: "负面排除（写入 画风与画质 · 负面）",
      polarity: "negative" as Polarity,
      items: result.value.negative,
    });
  }
  return sections;
});

const selectedCount = computed(() => {
  let count = 0;
  for (const section of allSections.value) {
    for (const item of section.items) {
      if (selected.value[item.id]) count += 1;
    }
  }
  return count;
});

function cancel() {
  active?.abort();
  loading.value = "";
}

async function runConvert() {
  const trimmed = description.value.trim();
  if (!trimmed) return;
  active?.abort();
  active = new AbortController();
  const signal = active.signal;
  loading.value = "正在拆解并检索 Danbooru 标签…";
  message.value = "";
  inserted.value = false;
  expandedAltId.value = null;

  const res = await convertSceneToTags(
    { description: trimmed, includeSensitive: includeSensitive.value, useLlm: useLlm.value },
    signal,
    (status: ProviderStatus) => {
      if (!signal.aborted && status.state === "loading") loading.value = "语义服务预热中…";
    },
  );
  if (signal.aborted) return;
  loading.value = "";
  if (!res.ok) {
    message.value = res.error.message;
    return;
  }
  result.value = res.data;
  const initialSelected: Record<string, boolean> = {};
  for (const group of res.data.groups) {
    for (const item of group.items) initialSelected[item.id] = true;
  }
  for (const item of res.data.negative) initialSelected[item.id] = true;
  selected.value = initialSelected;
  const total = Object.keys(initialSelected).length;
  if (total === 0) message.value = "未提取到匹配的 Danbooru 标签，请换个说法或启用 LLM 拆解。";
}

function toggleAll(checked: boolean) {
  const next: Record<string, boolean> = {};
  for (const section of allSections.value) {
    for (const item of section.items) next[item.id] = checked;
  }
  selected.value = next;
}

function swapAlternative(item: SceneTagMatch, alt: SceneTagAlternative) {
  const wasChecked = Boolean(selected.value[item.id]);
  const prevAlt: SceneTagAlternative = {
    canonical: item.canonical,
    translation: item.translation,
    category: item.category,
    count: item.count,
    score: item.score,
  };
  const nextAlts = item.alternatives.filter((entry) => entry.canonical !== alt.canonical);
  nextAlts.unshift(prevAlt);

  delete selected.value[item.id];
  item.id = `scene-to-tags:${alt.canonical}`;
  item.canonical = alt.canonical;
  item.displayText = alt.canonical;
  item.translation = alt.translation;
  item.category = alt.category;
  item.count = alt.count;
  item.score = alt.score;
  item.alternatives = nextAlts.slice(0, 3);
  if (wasChecked) selected.value[item.id] = true;
  expandedAltId.value = null;
}

function toCandidate(item: SceneTagMatch): TagCandidate {
  return {
    id: item.id,
    canonical: item.canonical,
    displayText: item.displayText,
    translation: item.translation,
    category: item.category,
    count: item.count,
    score: item.score,
    source: {
      provider: "scene-to-tags",
      upstreamRevision: result.value?.engine ?? "offline",
      query: item.sourceQuery,
    },
  };
}

function applyGroupedInsert() {
  if (!result.value) return;
  const entries: Array<{ groupKey: string; polarity: Polarity; selections: CandidateSelection[] }> = [];
  for (const group of result.value.groups) {
    const picked = group.items.filter((item) => selected.value[item.id]);
    if (picked.length) {
      entries.push({
        groupKey: group.groupKey,
        polarity: "positive",
        selections: picked.map((item) => ({ candidate: toCandidate(item) })),
      });
    }
  }
  const negPicked = result.value.negative.filter((item) => selected.value[item.id]);
  if (negPicked.length) {
    entries.push({
      groupKey: "style-quality",
      polarity: "negative",
      selections: negPicked.map((item) => ({ candidate: toCandidate(item) })),
    });
  }
  const outcome = props.actions.insertGroupedCandidates(entries);
  if (!outcome.ok) {
    message.value = outcome.error.message;
    inserted.value = false;
    return;
  }
  inserted.value = outcome.data.inserted > 0;
  if (outcome.data.inserted === 0) {
    message.value = "所选标签均已存在于对应分组，无需重复写入。";
    return;
  }
  const groupNote = outcome.data.createdGroups ? `（新建 ${outcome.data.createdGroups} 个分组）` : "";
  message.value = `已按分组写入 ${outcome.data.inserted} 个标签${groupNote}，支持 Ctrl+Z 一步撤销。`;
}

onBeforeUnmount(() => {
  cancel();
  lifecycle.abort();
});
</script>

<template>
  <div class="pi-discovery" data-ax-region="scene-to-tags">
    <form class="pi-scene-form" @submit.prevent="runConvert">
      <textarea
        v-model="description"
        class="pi-scene-input"
        rows="4"
        aria-label="画面自然语言描述"
        placeholder="用中文或英文描述完整画面，例如：黑长直少女站在夕阳下的教室窗边，穿着白色衬衫和百褶裙，没穿鞋，仰拍全身，不看镜头，逆光，不要模糊"
        @keydown.ctrl.enter.prevent="runConvert"
      />
      <div class="pi-scene-controls">
        <div class="pi-inline-actions">
          <label class="pi-sensitive-toggle pi-scene-check">
            <input v-model="useLlm" type="checkbox" />
            <span>LLM 拆解</span>
          </label>
          <label class="pi-sensitive-toggle pi-scene-check">
            <input v-model="includeSensitive" type="checkbox" />
            <span>敏感词</span>
          </label>
          <button
            v-if="llmConfig && !llmConfig.enabled"
            class="pie-quiet pi-compact-btn"
            type="button"
            @click="emit('settings')"
          >
            配置 LLM
          </button>
        </div>
        <button class="pie-primary pi-compact-btn" type="submit" :disabled="!description.trim() || Boolean(loading)">
          <Icon name="sparkles" :size="13" />
          <span>转换标签</span>
        </button>
      </div>
    </form>

    <div v-if="loading || message || result?.fallbackReason" class="pie-card pi-feedback-card">
      <div class="pi-scene-status-stack">
        <span v-if="loading || message" class="pi-feedback-text" role="status">{{ loading || message }}</span>
        <span v-if="result?.fallbackReason" class="pi-scene-fallback">
          LLM 不可用，已自动回退离线拆解：{{ result.fallbackReason }}
        </span>
      </div>
      <div class="pi-inline-actions">
        <button v-if="loading" class="pie-quiet pi-compact-btn" type="button" @click="cancel">取消</button>
        <button v-if="inserted" class="pie-tonal pi-compact-btn" type="button" @click="emit('showPrompt')">查看提示词</button>
      </div>
    </div>

    <div v-if="!result && !loading && !message" class="pi-empty-hint">
      <Icon name="bot" :size="20" />
      <p>输入完整画面描写（Ctrl+Enter 提交），自动拆分主客体、外貌、服饰、动作、构图、场景与负面词并按分组写入。</p>
    </div>

    <section v-if="result && allSections.length" class="pi-candidates" aria-label="分组标签结果">
      <div class="pie-card pi-selection-dock">
        <div class="pi-inline-actions">
          <span class="pie-badge pie-badge-accent">{{ engineLabels[result.engine] ?? result.engine }}</span>
          <button class="pie-quiet pi-compact-btn" type="button" @click="toggleAll(true)">全选</button>
          <button class="pie-quiet pi-compact-btn" type="button" @click="toggleAll(false)">清空</button>
        </div>
        <button class="pie-primary pi-compact-btn" type="button" :disabled="selectedCount === 0" @click="applyGroupedInsert">
          <Icon name="plus" :size="13" />
          <span>按分组写入提示词 ({{ selectedCount }})</span>
        </button>
      </div>

      <div class="pi-scene-groups">
        <section v-for="section in allSections" :key="section.key" class="pie-card pi-scene-group">
          <header class="pi-scene-group-head">
            <strong>{{ section.title }}</strong>
            <span class="pie-badge pie-num">{{ section.items.length }}</span>
          </header>
          <ul class="pi-scene-tag-list" role="list">
            <li v-for="item in section.items" :key="item.id" class="pi-scene-tag-item">
              <div class="pi-scene-tag-row" :class="{ 'is-selected': Boolean(selected[item.id]) }">
                <label class="pi-scene-tag-check">
                  <input
                    :checked="Boolean(selected[item.id])"
                    type="checkbox"
                    @change="selected[item.id] = ($event.target as HTMLInputElement).checked"
                  />
                  <span class="pi-candidate-head">
                    <strong class="pie-mono">{{ item.canonical }}</strong>
                    <span v-if="item.translation" class="pi-candidate-zh">{{ item.translation }}</span>
                  </span>
                </label>
                <span class="pi-candidate-meta">
                  <span class="pie-badge">{{ matchKindLabels[item.matchKind] }}</span>
                  <span class="pie-badge">{{ categoryLabels[item.category] }}</span>
                  <span v-if="item.count" class="pie-meta-count pie-num">{{ item.count.toLocaleString() }}</span>
                  <button
                    v-if="item.alternatives.length"
                    type="button"
                    class="pie-quiet pi-compact-btn"
                    :aria-expanded="expandedAltId === item.id"
                    @click="expandedAltId = expandedAltId === item.id ? null : item.id"
                  >
                    换词 ({{ item.alternatives.length }})
                  </button>
                </span>
              </div>
              <div v-if="expandedAltId === item.id && item.alternatives.length" class="pi-scene-alts">
                <button
                  v-for="alt in item.alternatives"
                  :key="alt.canonical"
                  type="button"
                  class="pi-filter-pill"
                  @click="swapAlternative(item, alt)"
                >
                  <span class="pie-mono">{{ alt.canonical }}</span>
                  <span v-if="alt.translation"> · {{ alt.translation }}</span>
                  <span v-if="alt.count" class="pie-num"> ({{ alt.count.toLocaleString() }})</span>
                </button>
              </div>
            </li>
          </ul>
        </section>
      </div>
    </section>
  </div>
</template>

<style scoped>
.pi-scene-form,
.pi-scene-groups,
.pi-scene-status-stack {
  display: grid;
  gap: var(--pie-space-2);
  min-inline-size: 0;
}

.pi-scene-input {
  inline-size: 100%;
  resize: vertical;
  min-block-size: 5.5rem;
  font-size: var(--pie-text-sm);
  line-height: 1.5;
}

.pi-scene-controls,
.pi-scene-group-head,
.pi-scene-tag-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--pie-space-2);
}

.pi-scene-check {
  margin-inline-start: 0;
}

.pi-scene-fallback {
  font-size: var(--pie-text-xs);
  color: var(--pie-warning-text);
}

.pi-scene-group {
  display: grid;
  gap: var(--pie-space-2);
  padding: var(--pie-space-2) var(--pie-space-3);
}

.pi-scene-group-head strong {
  font-size: var(--pie-text-xs);
  color: var(--pie-text-secondary);
}

.pi-scene-tag-list {
  display: grid;
  gap: 0.375rem;
  list-style: none;
  margin: 0;
  padding: 0;
}

.pi-scene-tag-item {
  display: grid;
  gap: 0.25rem;
}

.pi-scene-tag-row {
  padding: 0.375rem 0.5rem;
  border-radius: var(--pie-radius-xs);
  border: 1px solid var(--pie-border);
  background: var(--pie-surface);
}

.pi-scene-tag-row.is-selected {
  border-color: var(--pie-accent-border);
  background: color-mix(in srgb, var(--pie-accent-surface) 40%, var(--pie-surface));
}

.pi-scene-tag-check {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  cursor: pointer;
  min-inline-size: 0;
}

.pi-scene-alts {
  display: flex;
  flex-wrap: wrap;
  gap: 0.375rem;
  padding-inline-start: 1.25rem;
}
</style>
