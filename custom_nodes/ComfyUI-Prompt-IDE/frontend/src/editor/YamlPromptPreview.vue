<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId } from "vue";
import { effectiveContent } from "../document/model";
import type { FrozenPromptDocument } from "../document/types";
import Icon from "../ui/Icon.vue";
import { installDialogLightDismiss } from "../ui/dialogHelpers";
import { applyTheme } from "../ui/theme";

const props = defineProps<{ freeze: FrozenPromptDocument }>();
const emit = defineEmits<{ open: []; cancel: [] }>();
const groups = computed(() => props.freeze.document.blocks.flatMap((block) =>
  effectiveContent(block).groups.map((group) => ({
    id: `${block.id}/${group.id}`,
    title: group.title,
    note: group.note,
    enabled: block.enabled && group.enabled,
  })),
));
const dialog = ref<HTMLDialogElement>();
const heading = ref<HTMLHeadingElement>();
const titleId = useId();
let cleanupLightDismiss: (() => void) | undefined;

onMounted(() => {
  if (dialog.value) {
    applyTheme(dialog.value);
    cleanupLightDismiss = installDialogLightDismiss(dialog.value, () => emit("cancel"));
    dialog.value.showModal();
  }
  heading.value?.focus({ preventScroll: true });
});

onBeforeUnmount(() => cleanupLightDismiss?.());
</script>

<template>
  <dialog ref="dialog" class="yaml-review" :aria-labelledby="titleId" @cancel.prevent="emit('cancel')">
    <header class="yaml-header">
      <div>
        <h1 :id="titleId" ref="heading" tabindex="-1">YAML 导入预览</h1>
        <p class="yaml-subtitle">{{ freeze.document.title }} · <span class="pie-num">{{ groups.length }} 个分组</span></p>
      </div>
      <button type="button" class="pie-quiet pie-icon-btn" aria-label="关闭" @click="emit('cancel')">
        <Icon name="close" :size="16" />
      </button>
    </header>

    <div class="yaml-scroll" role="region" aria-label="预览内容" tabindex="0">
      <div class="yaml-content">
        <section class="yaml-section" aria-label="分组">
          <h2>分组结构</h2>
          <ul class="yaml-groups" aria-label="导入分组">
            <li v-for="group in groups" :key="group.id" class="yaml-group-card">
              <div class="yaml-group-heading">
                <strong>{{ group.title }}</strong>
                <span class="pie-badge" :class="group.enabled ? 'pie-badge-positive' : ''">
                  {{ group.enabled ? "已启用" : "已禁用" }}
                </span>
              </div>
              <p v-if="group.note" class="yaml-note">{{ group.note }}</p>
            </li>
          </ul>
        </section>

        <div class="yaml-outputs">
          <section class="yaml-section" aria-label="正面提示词">
            <h2><span class="pie-dot pie-dot-pos" /> 正面提示词</h2>
            <pre class="yaml-output pie-mono">{{ freeze.positive || "（空）" }}</pre>
          </section>
          <section class="yaml-section" aria-label="负面提示词">
            <h2><span class="pie-dot pie-dot-neg" /> 负面提示词</h2>
            <pre class="yaml-output pie-mono">{{ freeze.negative || "（空）" }}</pre>
          </section>
        </div>
      </div>
    </div>

    <footer class="yaml-actions">
      <button class="pie-quiet" type="button" @click="emit('cancel')">取消</button>
      <button class="pie-primary" type="button" @click="emit('open')">打开为新提示词</button>
    </footer>
  </dialog>
</template>

<style scoped>
.yaml-review {
  inline-size: min(56rem, calc(100vw - 1.5rem));
  max-block-size: min(48rem, calc(100dvh - 1.5rem));
}

.yaml-review[open] {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
}

.yaml-header {
  display: flex;
  align-items: start;
  justify-content: space-between;
  gap: var(--pie-space-3);
  padding: var(--pie-space-4);
  border-block-end: 1px solid var(--pie-border);
}

.yaml-header h1 {
  font-size: var(--pie-text-lg);
  font-weight: 600;
}

.yaml-subtitle {
  margin-block-start: 0.25rem;
  font-size: var(--pie-text-sm);
  color: var(--pie-text-secondary);
}

.yaml-scroll {
  overflow: auto;
  container: yaml-preview / inline-size;
}

.yaml-content {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--pie-space-4);
  padding: var(--pie-space-4);
}

@container yaml-preview (min-width: 39rem) {
  .yaml-content {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.5fr);
  }
}

.yaml-section {
  display: grid;
  gap: var(--pie-space-2);
  align-content: start;
  min-inline-size: 0;
}

.yaml-section h2 {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  font-size: var(--pie-text-sm);
  font-weight: 600;
  color: var(--pie-text-secondary);
}

.yaml-dot {
  inline-size: 0.5rem;
  block-size: 0.5rem;
  border-radius: 50%;
}

.pie-dot {
  inline-size: 0.5rem;
  block-size: 0.5rem;
  border-radius: 50%;
}

.pie-dot-pos { background: var(--pie-positive-dot); }
.pie-dot-neg { background: var(--pie-negative-dot); }

.yaml-groups {
  display: grid;
  gap: var(--pie-space-2);
  list-style: none;
  padding: 0;
  margin: 0;
}

.yaml-group-card {
  padding: var(--pie-space-2) var(--pie-space-3);
  border-radius: var(--pie-radius-sm);
  background: var(--pie-well);
  border: 1px solid var(--pie-border);
  min-inline-size: 0;
}

.yaml-group-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--pie-space-2);
}

.yaml-group-heading strong,
.yaml-note {
  overflow-wrap: anywhere;
}

.yaml-note {
  margin-block-start: 0.25rem;
  font-size: var(--pie-text-xs);
  color: var(--pie-text-secondary);
  white-space: pre-wrap;
}

.yaml-outputs {
  display: grid;
  align-content: start;
  gap: var(--pie-space-3);
  min-inline-size: 0;
}

.yaml-output {
  margin: 0;
  padding: var(--pie-space-3);
  border-radius: var(--pie-radius-sm);
  background: var(--pie-well);
  border: 1px solid var(--pie-border);
  font-size: var(--pie-text-sm);
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.yaml-actions {
  display: flex;
  justify-content: end;
  gap: var(--pie-space-2);
  padding: var(--pie-space-3) var(--pie-space-4);
  border-block-start: 1px solid var(--pie-border);
}
</style>
