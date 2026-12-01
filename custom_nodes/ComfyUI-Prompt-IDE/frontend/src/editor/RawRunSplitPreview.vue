<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { defaultPromptSeparators, partitionSelection, previewPartition } from "../document/raw";
import type { LosslessPartition, OpaqueRun, PartitionOptions, TextRange } from "../document/types";

const props = defineProps<{
  run: OpaqueRun;
  selectedRange: TextRange | null;
}>();

const emit = defineEmits<{
  split: [partition: LosslessPartition];
  close: [];
  "clear-selection": [];
}>();

const separators = ref<PartitionOptions["separators"]>([...defaultPromptSeparators]);
const manual = ref(false);
const ranges = ref<TextRange[]>([]);

const preview = computed(() =>
  manual.value
    ? partitionSelection(props.run.raw, ranges.value)
    : previewPartition(props.run.raw, { separators: separators.value }),
);

function toggleSeparator(sep: "," | ";" | "newline") {
  separators.value = separators.value.includes(sep)
    ? separators.value.filter((item) => item !== sep)
    : [...separators.value, sep];
}

function markRange() {
  const range = props.selectedRange;
  if (!range || range.start === range.end) return;
  ranges.value = [...ranges.value, range];
  emit("clear-selection");
}

function applySplit() {
  if (preview.value.kind !== "partition") return;
  emit("split", preview.value.partition);
}

watch(() => props.run.raw, () => {
  ranges.value = [];
});
</script>

<template>
  <section class="group-split" aria-label="拆分预览">
    <header class="group-split-header">
      <h4>拆分预览</h4>
      <label class="pie-check-inline">
        <input v-model="manual" type="checkbox"> 手动选区
      </label>
    </header>

    <div v-if="manual" class="group-split-range">
      <p class="group-split-hint">在上方文本框选中片段后点“标记”。</p>
      <div class="group-split-tools">
        <button
          class="pie-tonal pie-compact-btn pie-split-pill-btn"
          type="button"
          :disabled="!selectedRange || selectedRange.start === selectedRange.end"
          @click="markRange"
        >
          标记所选文字
        </button>
        <button
          class="pie-quiet pie-compact-btn pie-split-pill-btn"
          type="button"
          :disabled="!ranges.length"
          @click="ranges = []"
        >
          清除 ({{ ranges.length }})
        </button>
      </div>
    </div>
    <div v-else class="group-split-tools" role="group" aria-label="分隔符">
      <button type="button" class="pie-sep-pill" :aria-pressed="separators.includes(',')" @click="toggleSeparator(',')">逗号 ,</button>
      <button type="button" class="pie-sep-pill" :aria-pressed="separators.includes(';')" @click="toggleSeparator(';')">分号 ;</button>
      <button type="button" class="pie-sep-pill" :aria-pressed="separators.includes('newline')" @click="toggleSeparator('newline')">换行 ↵</button>
    </div>

    <p v-if="preview.kind === 'opaque'" class="group-split-hint">{{ preview.reason }}</p>
    <ol v-else class="group-split-chips" aria-label="拆分后词条" tabindex="0">
      <li v-for="part in preview.partition.items" :key="part.raw.start" class="pie-mono">
        {{ run.raw.slice(part.raw.start, part.raw.end) }}
      </li>
    </ol>

    <footer class="group-split-footer">
      <button class="pie-quiet pie-compact-btn pie-split-pill-btn" type="button" @click="emit('close')">取消拆分</button>
      <button v-if="preview.kind === 'partition'" class="pie-primary pie-compact-btn pie-split-pill-btn" type="button" @click="applySplit">
        应用拆分 ({{ preview.partition.items.length }})
      </button>
    </footer>
  </section>
</template>

<style scoped>
.group-split {
  display: grid;
  gap: var(--pie-space-2);
  padding: var(--pie-space-3);
  border-radius: var(--pie-radius-sm);
  background: var(--pie-well);
  border: 1px solid var(--pie-border);
}

.group-split-header,
.group-split-tools,
.group-split-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.375rem;
}

.group-split-header {
  justify-content: space-between;
}

.group-split-header h4 {
  font-size: var(--pie-text-sm);
  font-weight: 600;
}

.pie-check-inline {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  font-size: var(--pie-text-xs);
  color: var(--pie-text-secondary);
  cursor: pointer;
}

button.pie-split-pill-btn {
  border-radius: var(--pie-radius-pill);
  padding-inline: 0.625rem;
}

button.pie-sep-pill {
  min-block-size: 1.75rem;
  padding: 0.125rem 0.5625rem;
  border-radius: var(--pie-radius-pill);
  font-size: var(--pie-text-xs);
}

button.pie-sep-pill[aria-pressed="true"] {
  background: var(--pie-accent-surface);
  border-color: var(--pie-accent-border);
  color: var(--pie-accent-text);
  font-weight: 600;
}

.group-split-hint {
  font-size: var(--pie-text-xs);
  color: var(--pie-text-secondary);
}

.group-split-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3125rem;
  list-style: none;
  padding: var(--pie-space-2);
  margin: 0;
  max-block-size: 11rem;
  overflow: auto;
  border-radius: var(--pie-radius-xs);
  background: var(--pie-surface);
  border: 1px solid var(--pie-border);
}

.group-split-chips li {
  padding: 0.1875rem 0.5rem;
  border-radius: var(--pie-radius-xs);
  background: var(--pie-well);
  border: 1px solid var(--pie-border);
  font-size: var(--pie-text-xs);
  overflow-wrap: anywhere;
}

.group-split-footer {
  justify-content: end;
  padding-block-start: var(--pie-space-2);
  border-block-start: 1px solid var(--pie-border);
}
</style>
