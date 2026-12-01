<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import type { FrozenPromptDocument, NodeLocator, Polarity } from "../document/types";
import Icon from "../ui/Icon.vue";
import SegmentedControl from "../ui/SegmentedControl.vue";
import { projectTextarea } from "./textareaProjection";

const props = withDefaults(defineProps<{
  freeze: FrozenPromptDocument;
  initialSide?: Polarity;
  issueCount?: number;
}>(), {
  initialSide: "positive",
  issueCount: 0,
});

const emit = defineEmits<{
  locate: [address: NodeLocator];
  message: [message: string];
  "toggle-syntax": [];
}>();

const expanded = ref(false);
const side = ref<Polarity>(props.initialSide);
const copiedSide = ref<Polarity | null>(null);
const preview = ref<HTMLTextAreaElement>();
let copyTimer: ReturnType<typeof setTimeout> | undefined;

onBeforeUnmount(() => clearTimeout(copyTimer));

watch(() => props.initialSide, (polarity) => { side.value = polarity; });

const posLen = computed(() => props.freeze.positive.length);
const negLen = computed(() => props.freeze.negative.length);

function locate() {
  const value = preview.value;
  if (!value) return;
  const text = props.freeze[side.value];
  const index = projectTextarea(text).rawBoundaries[value.selectionStart];
  if (index === undefined) return;
  const segments = props.freeze.sourceMap[side.value];
  const segment = segments.find(({ start, end }) => index >= start && index < end) ?? segments.at(-1);
  if (segment) emit("locate", segment.owner);
}

async function copy(targetSide: Polarity = side.value) {
  try {
    await navigator.clipboard.writeText(props.freeze[targetSide]);
    copiedSide.value = targetSide;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { if (copiedSide.value === targetSide) copiedSide.value = null; }, 1600);
    emit("message", `已复制${targetSide === "positive" ? "正面" : "负面"}输出。`);
  } catch {
    expanded.value = true;
    side.value = targetSide;
    await nextTick();
    preview.value?.focus();
    preview.value?.select();
    emit("message", "已选中文字，可以使用系统复制。");
  }
}
</script>

<template>
  <section class="pie-preview-dock pie-card" aria-label="编译输出预览" data-ax-region="compiled-output">
    <div class="pie-preview-strip">
      <div class="pie-preview-metrics">
        <span class="pie-preview-label">发送给 ComfyUI</span>
        <span class="pie-badge pie-badge-positive pie-num">正面 {{ posLen }} 字</span>
        <span class="pie-badge pie-badge-negative pie-num">负面 {{ negLen }} 字</span>
        <button
          v-if="issueCount > 0"
          type="button"
          class="pie-badge pie-badge-warning pie-syntax-pill"
          @click="emit('toggle-syntax')"
        >
          <Icon name="alert" :size="12" />
          {{ issueCount }} 处语法提示
        </button>
      </div>

      <div class="pie-preview-actions">
        <button type="button" class="pie-quiet pie-preview-btn" :disabled="!posLen" @click="copy('positive')">
          <Icon :name="copiedSide === 'positive' ? 'check' : 'copy'" :size="13" />
          <span>{{ copiedSide === 'positive' ? '已复制正面' : '复制正面' }}</span>
        </button>
        <button type="button" class="pie-quiet pie-preview-btn" :disabled="!negLen" @click="copy('negative')">
          <Icon :name="copiedSide === 'negative' ? 'check' : 'copy'" :size="13" />
          <span>{{ copiedSide === 'negative' ? '已复制负面' : '复制负面' }}</span>
        </button>
        <button
          type="button"
          class="pie-quiet pie-preview-btn"
          :aria-expanded="expanded"
          @click="expanded = !expanded"
        >
          <Icon :name="expanded ? 'chevron-down' : 'chevron-right'" :size="13" />
          <span>{{ expanded ? "收起输出" : "查看输出" }}</span>
        </button>
      </div>
    </div>

    <div v-if="expanded" class="pie-preview-drawer">
      <div class="pie-preview-drawer-bar">
        <SegmentedControl
          v-model="side"
          size="sm"
          role-mode="group"
          label="输出方向"
          :options="[
            { id: 'positive', label: '正面', dot: 'positive' },
            { id: 'negative', label: '负面', dot: 'negative' },
          ]"
        />
        <div class="pie-preview-actions">
          <button type="button" class="pie-quiet pie-preview-btn" @click="copy(side)">
            <Icon :name="copiedSide === side ? 'check' : 'copy'" :size="13" /> 复制
          </button>
          <button type="button" class="pie-tonal pie-preview-btn" :disabled="!freeze.sourceMap[side].length" @click="locate">
            <Icon name="locate" :size="13" /> 定位来源
          </button>
        </div>
      </div>
      <textarea
        ref="preview"
        class="pie-preview-text pie-mono"
        readonly
        :value="freeze[side]"
        :aria-label="side === 'positive' ? '正面最终输出' : '负面最终输出'"
        rows="4"
        @dblclick="locate"
      />
    </div>
  </section>
</template>

<style scoped>
.pie-preview-dock {
  display: grid;
  gap: var(--pie-space-3);
  padding: var(--pie-space-2) var(--pie-space-3);
  background: var(--pie-surface);
}

.pie-preview-strip,
.pie-preview-drawer-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--pie-space-2);
}

.pie-preview-metrics,
.pie-preview-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.375rem;
}

.pie-preview-label {
  font-size: var(--pie-text-xs);
  font-weight: 600;
  color: var(--pie-text-secondary);
  margin-inline-end: 0.25rem;
}

button.pie-preview-btn {
  min-block-size: var(--pie-control-h-sm);
  padding-inline: 0.5625rem;
  font-size: var(--pie-text-xs);
  border-radius: var(--pie-radius-pill);
}

button.pie-syntax-pill {
  min-block-size: auto;
  border: 1px solid var(--pie-warning-border);
}

.pie-preview-drawer {
  display: grid;
  gap: var(--pie-space-2);
  padding-block-start: var(--pie-space-2);
  border-block-start: 1px solid var(--pie-border);
}

.pie-preview-text {
  background: var(--pie-well);
  font-size: var(--pie-text-sm);
  line-height: 1.6;
}
</style>
