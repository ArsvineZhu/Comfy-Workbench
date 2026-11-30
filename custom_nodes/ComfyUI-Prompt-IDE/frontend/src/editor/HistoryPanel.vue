<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { getRun, listRuns, reconcileHistory, runSnapshot, watchRuns } from "../comfy/history";
import type { GenerationRun, RunOutput, RunState, RunSummary } from "../comfy/runTypes";
import { resolveNode } from "../document/model";
import type { DocumentSession, FrozenPromptDocument, NodeLocator, Polarity } from "../document/types";
import { assetUrl, pathWithQuery } from "../integrations/upstream";
import Icon from "../ui/Icon.vue";

const props = defineProps<{ session: DocumentSession; active: boolean }>();
const emit = defineEmits<{ restore: [snapshot: FrozenPromptDocument, mode: "current" | "new"]; locate: [address: NodeLocator] }>();

const states: Record<RunState, string> = {
  prepared: "等待提交",
  submission_unknown: "状态待确认",
  queued: "已排队",
  running: "运行中",
  succeeded: "已完成",
  failed: "失败",
  interrupted: "已中断",
  removed: "已移除",
};

function stateBadgeClass(state: RunState): string {
  if (state === "succeeded") return "pie-badge-positive";
  if (state === "failed") return "pie-badge-danger";
  if (state === "running" || state === "queued") return "pie-badge-accent";
  if (state === "submission_unknown" || state === "interrupted") return "pie-badge-warning";
  return "";
}

const list = shallowRef<RunSummary[]>([]);
const selected = shallowRef<GenerationRun | null>(null);
const unavailableOutputs = ref(new Set<string>());
const node = ref("");
const cursor = ref<string | null>(null);
const error = ref("");
const loading = ref(false);
let request = 0;
let selection = 0;

const detail = computed(() => selected.value ? runSnapshot(selected.value, node.value || undefined) : null);
const sides: { side: Polarity; label: string }[] = [
  { side: "positive", label: "正面" },
  { side: "negative", label: "负面" },
];

const changes = computed(() => sides.map(({ side, label }) => {
  const before = detail.value;
  if (!before) return { side, label, added: [], removed: [] };
  const rows = (freeze: FrozenPromptDocument) => freeze.sourceMap[side]
    .filter(({ part }) => part === "raw")
    .map(({ owner, start, end }) => ({
      owner,
      text: freeze[side].slice(start, end),
      title: resolveNode(freeze.document, owner)?.group?.title,
    }));
  const previous = rows(before);
  const current = rows(props.session.frozen);
  function unmatched(first: ReturnType<typeof rows>, second: ReturnType<typeof rows>) {
    const available = new Set(second.keys());
    return first.filter((row) => {
      const index = second.findIndex((entry, candidate) => available.has(candidate)
        && row.text === entry.text && JSON.stringify(row.owner) === JSON.stringify(entry.owner));
      if (index < 0) return true;
      available.delete(index);
      return false;
    });
  }
  return { side, label, added: unmatched(current, previous), removed: unmatched(previous, current) };
}));

async function refresh(append = false) {
  const epoch = ++request;
  loading.value = true;
  const result = await listRuns(append ? cursor.value ?? undefined : undefined);
  if (epoch !== request) return;
  loading.value = false;
  if (!result.ok) { error.value = result.error.message; return; }
  const currentWorkflow = result.data.items.filter((entry) => entry.workflowId === props.session.binding.workflowId);
  list.value = append ? [...list.value, ...currentWorkflow] : currentWorkflow;
  cursor.value = result.data.nextCursor;
}

async function choose(id: string) {
  const epoch = ++selection;
  const result = await getRun(id);
  if (selection !== epoch) return;
  if (!result.ok) { error.value = result.error.message; return; }
  const switchingRun = selected.value?.submissionId !== id;
  if (switchingRun) unavailableOutputs.value.clear();
  if (switchingRun || !result.data.documents.some((entry) => entry.nodeExecutionId === node.value)) {
    node.value = result.data.documents.find((entry) => entry.freeze.document.id === props.session.document.id)?.nodeExecutionId
      ?? result.data.documents[0]?.nodeExecutionId ?? "";
  }
  selected.value = result.data;
}

async function reconcile() {
  error.value = "";
  const result = await reconcileHistory();
  if (!result.ok) error.value = result.error.message;
  else await refresh();
}

function outputUrl(output: RunOutput): string {
  return assetUrl(pathWithQuery("/view", { filename: output.filename, subfolder: output.subfolder, type: output.type }));
}

const unwatch = watchRuns(() => {
  if (!props.active) return;
  void refresh();
  if (selected.value) void choose(selected.value.submissionId);
});

watch(() => props.active, (active) => { if (active) void refresh(); }, { immediate: true });
onBeforeUnmount(unwatch);
</script>

<template>
  <section class="pie-history" aria-label="生成对照" data-ax-region="history">
    <header class="pie-history-header">
      <div>
        <h3>生成对照</h3>
        <p class="pie-history-subtitle">对比每次运行的实际提示词、生成图片与执行快照。</p>
      </div>
      <button type="button" class="pie-quiet" @click="reconcile">
        <Icon name="refresh" :size="14" /> 同步记录
      </button>
    </header>

    <p v-if="error" class="pie-inline-error" role="alert">{{ error }}</p>
    <div v-if="loading && !list.length" class="pie-empty-state" role="status">正在载入生成历史…</div>
    <div v-else-if="!list.length" class="pie-empty-state">
      <Icon name="history" :size="24" />
      <p>此工作流暂无生成记录</p>
      <span class="pie-muted-note">提交生成任务后，提示词快照与输出成图会自动归档到这里。</span>
    </div>

    <ul v-if="list.length" class="pie-run-list">
      <li v-for="run in list" :key="run.submissionId">
        <button
          type="button"
          class="pie-run-card pie-card"
          :class="{ 'is-selected': selected?.submissionId === run.submissionId }"
          :aria-pressed="selected?.submissionId === run.submissionId"
          @click="choose(run.submissionId)"
        >
          <span class="pie-run-time pie-num">{{ new Date(run.createdAt).toLocaleString() }}</span>
          <span class="pie-run-badges">
            <span class="pie-badge" :class="stateBadgeClass(run.state)">{{ states[run.state] }}</span>
            <span v-if="run.outputs.length" class="pie-badge pie-num">{{ run.outputs.length }} 张</span>
          </span>
        </button>
      </li>
    </ul>

    <button v-if="cursor" type="button" class="pie-quiet" @click="refresh(true)">加载更多记录</button>

    <section v-if="selected" class="pie-card pie-history-detail" aria-label="生成详情">
      <p v-if="selected.error" class="pie-inline-error" role="alert">{{ selected.error.message }}</p>

      <label v-if="selected.documents.length > 1" class="pie-field">
        <span>提示词节点</span>
        <select v-model="node">
          <option v-for="snapshot in selected.documents" :key="snapshot.nodeExecutionId" :value="snapshot.nodeExecutionId">
            {{ snapshot.freeze.document.title }} · {{ snapshot.nodeExecutionId }}
          </option>
        </select>
      </label>

      <template v-if="detail">
        <div class="pie-history-actions">
          <button type="button" class="pie-primary" @click="emit('restore', detail, 'current')">只还原提示词</button>
          <button type="button" class="pie-tonal" @click="emit('restore', detail, 'new')">从这版新建提示词</button>
        </div>

        <details class="pie-history-disclosure" open>
          <summary>与当前提示词对比</summary>
          <div class="pie-diff-grid">
            <div v-for="{ side, label, added, removed } in changes" :key="side" class="pie-diff-col">
              <h4><span class="pie-dot" :class="side === 'positive' ? 'pie-dot-pos' : 'pie-dot-neg'" /> {{ label }}</h4>
              <p v-if="!added.length && !removed.length" class="pie-muted-note">
                {{ detail[side] === session.frozen[side] ? "文字完全一致" : "顺序或分隔符已变化" }}
              </p>
              <ul v-else class="pie-diff-list">
                <li v-for="entry in removed" :key="JSON.stringify(entry.owner)" class="pie-diff-item is-removed">
                  <span class="pie-diff-sign">−</span>
                  <span class="pie-diff-body">
                    <small v-if="entry.title">{{ entry.title }}</small>
                    <span class="pie-mono">{{ entry.text }}</span>
                  </span>
                </li>
                <li v-for="entry in added" :key="JSON.stringify(entry.owner)" class="pie-diff-item is-added">
                  <button type="button" class="pie-diff-locate" @click="emit('locate', entry.owner)">
                    <span class="pie-diff-sign">+</span>
                    <span class="pie-diff-body">
                      <small v-if="entry.title">{{ entry.title }}</small>
                      <span class="pie-mono">{{ entry.text }}</span>
                    </span>
                    <Icon name="locate" :size="13" />
                  </button>
                </li>
              </ul>
            </div>
          </div>
        </details>

        <details class="pie-history-disclosure">
          <summary>当时的完整提示词</summary>
          <div class="pie-full-pair">
            <div v-for="{ side, label } in sides" :key="side" class="pie-full-pane">
              <strong>{{ label }}</strong>
              <pre class="pie-mono">{{ detail[side] || "（空）" }}</pre>
            </div>
          </div>
        </details>
      </template>

      <details v-if="selected.outputs.length" class="pie-history-disclosure" open>
        <summary>参考输出 · {{ selected.outputs.length }} 张</summary>
        <div class="pie-output-grid">
          <figure v-for="image in selected.outputs" :key="`${image.nodeExecutionId}/${image.subfolder}/${image.filename}`" class="pie-output-card">
            <div v-if="unavailableOutputs.has(outputUrl(image))" class="pie-output-missing">
              <Icon name="image" :size="18" class="pie-output-missing-icon" />
              <span>{{ image.type === "temp" ? "临时预览已清理" : "图片已不可用" }}</span>
            </div>
            <a v-else :href="outputUrl(image)" target="_blank" rel="noopener">
              <img :src="outputUrl(image)" :alt="image.filename" loading="lazy" @error="unavailableOutputs.add(outputUrl(image))">
            </a>
            <figcaption>
              <span class="pie-output-name" :title="image.filename">{{ image.filename }}</span>
              <span v-if="image.cached" class="pie-badge">缓存</span>
            </figcaption>
          </figure>
        </div>
      </details>

      <details class="pie-history-disclosure">
        <summary>实际执行参数 (JSON)</summary>
        <pre class="pie-json-dump pie-mono">{{ JSON.stringify(selected.actualPrompt ?? selected.normalizedPrompt ?? selected.submittedPrompt, null, 2) }}</pre>
      </details>
    </section>
  </section>
</template>

<style scoped>
.pie-history {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--pie-space-3);
  min-inline-size: 0;
}

.pie-history-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--pie-space-2);
}

.pie-history-header h3 {
  font-size: var(--pie-text-md);
  font-weight: 600;
}

.pie-history-subtitle,
.pie-muted-note {
  font-size: var(--pie-text-xs);
  color: var(--pie-text-secondary);
}

.pie-run-list {
  display: grid;
  gap: var(--pie-space-2);
  list-style: none;
  padding: 0;
  margin: 0;
  max-block-size: 16rem;
  overflow: auto;
}

button.pie-run-card {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--pie-space-2);
  inline-size: 100%;
  padding: var(--pie-space-2) var(--pie-space-3);
  background: var(--pie-surface);
  text-align: start;
}

button.pie-run-card.is-selected {
  border-color: var(--pie-accent-border);
  background: var(--pie-accent-surface);
}

.pie-run-time {
  font-size: var(--pie-text-sm);
  font-weight: 500;
}

.pie-run-badges {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
}

.pie-history-detail {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--pie-space-3);
  min-inline-size: 0;
}

.pie-history-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--pie-space-2);
}

.pie-history-disclosure {
  border-block-start: 1px solid var(--pie-border);
  padding-block-start: var(--pie-space-2);
}

.pie-history-disclosure summary {
  display: flex;
  align-items: center;
  gap: var(--pie-space-2);
  min-block-size: 2rem;
  cursor: pointer;
  font-size: var(--pie-text-sm);
  font-weight: 600;
  color: var(--pie-text-secondary);
  list-style: none;
}

.pie-history-disclosure summary::before {
  content: "";
  inline-size: 0.375rem;
  block-size: 0.375rem;
  border-inline-end: 1.5px solid currentColor;
  border-block-end: 1.5px solid currentColor;
  transform: rotate(-45deg);
  transition: transform var(--pie-duration-fast) var(--pie-ease);
}

.pie-history-disclosure[open] > summary::before {
  transform: rotate(45deg);
}

.pie-diff-grid,
.pie-full-pair {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(14rem, 100%), 1fr));
  gap: var(--pie-space-3);
  margin-block-start: var(--pie-space-2);
}

.pie-diff-col,
.pie-full-pane {
  display: grid;
  gap: var(--pie-space-2);
  align-content: start;
  min-inline-size: 0;
}

.pie-diff-col h4 {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  font-size: var(--pie-text-sm);
  font-weight: 600;
}

.pie-dot {
  inline-size: 0.4375rem;
  block-size: 0.4375rem;
  border-radius: 50%;
}

.pie-dot-pos { background: var(--pie-positive-dot); }
.pie-dot-neg { background: var(--pie-negative-dot); }

.pie-diff-list {
  display: grid;
  gap: 0.375rem;
  list-style: none;
  padding: 0;
  margin: 0;
}

.pie-diff-item {
  border-radius: var(--pie-radius-xs);
  font-size: var(--pie-text-xs);
}

.pie-diff-item.is-removed {
  display: flex;
  gap: 0.375rem;
  padding: 0.375rem 0.5rem;
  background: var(--pie-negative-surface);
  color: var(--pie-negative);
}

button.pie-diff-locate {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.375rem;
  inline-size: 100%;
  min-block-size: auto;
  padding: 0.375rem 0.5rem;
  border-color: var(--pie-positive-border);
  background: var(--pie-positive-surface);
  color: var(--pie-positive);
  text-align: start;
  white-space: normal;
}

.pie-diff-sign {
  font-weight: 700;
  flex: none;
}

.pie-diff-body {
  display: grid;
  justify-items: start;
  flex: 1 1 auto;
  min-inline-size: 0;
  overflow-wrap: anywhere;
}

.pie-full-pane pre,
.pie-json-dump {
  margin-block-start: var(--pie-space-2);
  padding: var(--pie-space-2);
  border-radius: var(--pie-radius-xs);
  background: var(--pie-well);
  border: 1px solid var(--pie-border);
  font-size: var(--pie-text-xs);
  line-height: 1.55;
  max-block-size: 13rem;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.pie-output-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(7.5rem, 1fr));
  gap: var(--pie-space-2);
  margin-block-start: var(--pie-space-2);
  min-inline-size: 0;
}

.pie-output-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-content: start;
  gap: 0.375rem;
  min-inline-size: 0;
  overflow: hidden;
  padding: 0.375rem;
  border-radius: var(--pie-radius-sm);
  background: var(--pie-well);
  border: 1px solid var(--pie-border);
}

.pie-output-card a {
  display: block;
  min-inline-size: 0;
  overflow: hidden;
  border-radius: var(--pie-radius-xs);
}

.pie-output-card img {
  display: block;
  inline-size: 100%;
  aspect-ratio: 1;
  object-fit: cover;
  border-radius: var(--pie-radius-xs);
}

.pie-output-card figcaption {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.25rem;
  min-inline-size: 0;
  font-size: 0.6875rem;
  color: var(--pie-text-secondary);
}

.pie-output-card figcaption .pie-badge {
  flex: none;
}

.pie-output-name {
  flex: 1 1 auto;
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pie-output-missing {
  display: grid;
  place-content: center;
  justify-items: center;
  gap: 0.375rem;
  inline-size: 100%;
  aspect-ratio: 1;
  padding: var(--pie-space-2);
  border-radius: var(--pie-radius-xs);
  background: var(--pie-surface);
  border: 1px dashed var(--pie-border);
  font-size: var(--pie-text-xs);
  color: var(--pie-text-tertiary);
  text-align: center;
}

.pie-output-missing-icon {
  opacity: 0.65;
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

.pie-field {
  display: grid;
  gap: 0.25rem;
  font-size: var(--pie-text-xs);
  color: var(--pie-text-secondary);
}
</style>
