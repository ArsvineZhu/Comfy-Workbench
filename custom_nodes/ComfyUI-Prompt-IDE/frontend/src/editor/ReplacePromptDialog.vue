<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, useId, watch } from "vue";
import type { Pair } from "../document/types";
import Icon from "../ui/Icon.vue";
import { installDialogLightDismiss } from "../ui/dialogHelpers";
import { applyTheme } from "../ui/theme";
import RawFragmentEditor from "./RawFragmentEditor.vue";

const props = defineProps<{ source: Pair<string> }>();
const emit = defineEmits<{ replace: [value: Pair<string>]; close: [] }>();
const dialog = ref<HTMLDialogElement>();
const draft = ref({ positive: props.source.positive, negative: props.source.negative });
const composing = ref(false);
const titleId = useId();
let cleanupLightDismiss: (() => void) | undefined;

watch(dialog, async (element) => {
  cleanupLightDismiss?.();
  if (!element) return;
  applyTheme(element);
  cleanupLightDismiss = installDialogLightDismiss(element, close);
  await nextTick();
  if (element.isConnected && !element.open) element.showModal();
});

onBeforeUnmount(() => cleanupLightDismiss?.());

function close() {
  if (composing.value) return;
  emit("close");
}

function replace() {
  if (composing.value) return;
  emit("replace", { positive: draft.value.positive, negative: draft.value.negative });
}
</script>

<template>
  <dialog ref="dialog" class="pie-subdialog pie-replace-dialog" :aria-labelledby="titleId" @cancel.prevent="close">
    <header class="pie-dialog-header">
      <div>
        <h1 :id="titleId">整段替换</h1>
        <p class="pie-dialog-subtitle">替换后将转为自由文本分组；资产库保持原样，可随时撤销。</p>
      </div>
      <button type="button" class="pie-quiet pie-icon-btn" aria-label="关闭" :disabled="composing" @click="close">
        <Icon name="close" :size="16" />
      </button>
    </header>

    <div class="pie-dialog-body">
      <label class="pie-dialog-field">
        <span class="pie-dialog-field-label"><span class="pie-dot pie-dot-pos" /> 正面提示词</span>
        <RawFragmentEditor
          class="pie-mono"
          :raw="draft.positive"
          label="新的正面提示词"
          autofocus
          @raw-change="draft.positive = $event"
          @composition-start="composing = true"
          @composition-end="composing = false"
        />
      </label>
      <label class="pie-dialog-field">
        <span class="pie-dialog-field-label"><span class="pie-dot pie-dot-neg" /> 负面提示词</span>
        <RawFragmentEditor
          class="pie-mono"
          :raw="draft.negative"
          label="新的负面提示词"
          @raw-change="draft.negative = $event"
          @composition-start="composing = true"
          @composition-end="composing = false"
        />
      </label>
    </div>

    <footer class="pie-dialog-footer">
      <button type="button" class="pie-quiet" :disabled="composing" @click="close">取消</button>
      <button type="button" class="pie-primary" :disabled="composing" @click="replace">替换正负文本</button>
    </footer>
  </dialog>
</template>

<style scoped>
.pie-replace-dialog {
  inline-size: min(46rem, calc(100vw - 2rem));
  max-block-size: min(46rem, calc(100dvh - 2rem));
}

.pie-replace-dialog[open] {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
}

.pie-dialog-header {
  display: flex;
  align-items: start;
  justify-content: space-between;
  gap: var(--pie-space-3);
  padding: var(--pie-space-4);
  border-block-end: 1px solid var(--pie-border);
}

.pie-dialog-header h1 {
  font-size: var(--pie-text-lg);
  font-weight: 600;
}

.pie-dialog-subtitle {
  margin-block-start: 0.25rem;
  font-size: var(--pie-text-sm);
  color: var(--pie-text-secondary);
}

.pie-dialog-body {
  display: grid;
  gap: var(--pie-space-3);
  padding: var(--pie-space-4);
  overflow: auto;
}

.pie-dialog-field {
  display: grid;
  gap: 0.375rem;
}

.pie-dialog-field-label {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  font-size: var(--pie-text-sm);
  font-weight: 500;
}

.pie-dot {
  inline-size: 0.5rem;
  block-size: 0.5rem;
  border-radius: 50%;
}

.pie-dot-pos { background: var(--pie-positive-dot); }
.pie-dot-neg { background: var(--pie-negative-dot); }

.pie-dialog-footer {
  display: flex;
  justify-content: end;
  gap: var(--pie-space-2);
  padding: var(--pie-space-3) var(--pie-space-4);
  border-block-start: 1px solid var(--pie-border);
}
</style>
