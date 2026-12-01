<script setup lang="ts">
import { computed, ref } from "vue";
import { promptGroupCatalog, type PromptGroupPreset } from "../document/groupCatalog";
import { effectiveContent } from "../document/model";
import type { EditCommand, PromptBlock } from "../document/types";
import ActionMenu from "../ui/ActionMenu.vue";

const props = defineProps<{
  blocks: PromptBlock[];
  activeBlock: PromptBlock | undefined;
  totalGroups: number;
  composing: boolean;
}>();

const emit = defineEmits<{
  command: [command: EditCommand];
  "add-all-presets": [];
}>();

const addMenuRef = ref<InstanceType<typeof ActionMenu>>();
const customGroupName = ref("");

const existingTitles = computed(() =>
  new Set(props.blocks.flatMap((block) => effectiveContent(block).groups.map((group) => group.title))),
);

const missingPresetCount = computed(() =>
  promptGroupCatalog.filter((preset) => !existingTitles.value.has(preset.title)).length,
);

function addGroup(title: string, preset?: PromptGroupPreset) {
  const name = title.trim();
  if (!name || props.composing) return;
  const draft = {
    title: name,
    scope: { key: "work", label: "作品" },
    categories: preset ? [{ key: preset.key, label: preset.title }] : [],
    items: { positive: [], negative: [] },
  };
  const block = (props.activeBlock?.kind === "local" && !props.activeBlock.locked)
    ? props.activeBlock
    : props.blocks.find((candidate): candidate is Extract<PromptBlock, { kind: "local" }> =>
      candidate.kind === "local" && !candidate.locked);
  if (block) {
    emit("command", {
      type: "insert-group",
      instanceId: block.id,
      afterGroupId: effectiveContent(block).groups.at(-1)?.id ?? null,
      group: draft,
    });
  } else {
    emit("command", {
      type: "insert-block",
      afterInstanceId: props.blocks.at(-1)?.id ?? null,
      payload: { kind: "local", label: "本地分组", groups: [draft] },
    });
  }
  customGroupName.value = "";
  addMenuRef.value?.close();
}
</script>

<template>
  <ActionMenu ref="addMenuRef" label="添加分组" icon="plus" :show-label="totalGroups <= 1" :tonal="totalGroups <= 1" compact align="end">
    <div class="pie-add-group-popover">
      <div class="pie-popover-header-row">
        <p class="pie-popover-section-title">常用用途分区（按 CLIP 优先级）</p>
        <button
          v-if="missingPresetCount > 0"
          type="button"
          class="pie-tonal pie-compact-btn"
          :disabled="composing"
          @click="emit('add-all-presets'); addMenuRef?.close()"
        >
          一键补齐 ({{ missingPresetCount }})
        </button>
      </div>
      <div class="pie-preset-list">
        <button
          v-for="preset in promptGroupCatalog"
          :key="preset.key"
          type="button"
          class="pie-preset-card"
          :class="{ 'is-existing': existingTitles.has(preset.title) }"
          :disabled="composing"
          @click="addGroup(preset.title, preset)"
        >
          <div class="pie-preset-card-top">
            <span class="pie-preset-card-title">{{ preset.title }}</span>
            <span v-if="existingTitles.has(preset.title)" class="pie-badge">已添加</span>
          </div>
          <p class="pie-preset-card-summary">{{ preset.summary }}</p>
          <p class="pie-preset-card-examples pie-mono">+ {{ preset.positiveHint }}</p>
        </button>
      </div>
      <form class="pie-custom-group-form" @submit.prevent="addGroup(customGroupName)">
        <input
          v-model="customGroupName"
          type="text"
          maxlength="100"
          placeholder="自定义分组名称"
          aria-label="自定义分组名称"
        />
        <button type="submit" class="pie-primary" :disabled="!customGroupName.trim() || composing">添加</button>
      </form>
    </div>
  </ActionMenu>
</template>

<style scoped>
.pie-add-group-popover {
  display: grid;
  gap: var(--pie-space-3);
  padding: var(--pie-space-2);
  inline-size: min(23rem, calc(100vw - 2.5rem));
}

.pie-popover-header-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--pie-space-2);
}

.pie-preset-list {
  display: grid;
  gap: 0.375rem;
}

button.pie-preset-card {
  display: grid;
  justify-items: stretch;
  gap: 0.1875rem;
  inline-size: 100%;
  min-block-size: auto;
  padding: 0.4375rem 0.625rem;
  border-radius: var(--pie-radius-sm);
  border: 1px solid var(--pie-border);
  background: var(--pie-well);
  color: var(--pie-text);
  font-weight: 400;
  text-align: start;
  white-space: normal;
}

button.pie-preset-card:hover:not(:disabled) {
  background: var(--pie-control);
  border-color: var(--pie-border-strong);
}

button.pie-preset-card.is-existing {
  opacity: 0.68;
}

.pie-preset-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.375rem;
}

.pie-preset-card-title {
  font-size: var(--pie-text-sm);
  font-weight: 600;
  color: var(--pie-text);
}

.pie-preset-card-summary {
  margin: 0;
  font-size: var(--pie-text-xs);
  line-height: 1.35;
  color: var(--pie-text-secondary);
}

.pie-preset-card-examples {
  margin: 0;
  font-size: 0.6875rem;
  line-height: 1.35;
  color: var(--pie-text-tertiary);
  overflow-wrap: anywhere;
}

.pie-custom-group-form {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: var(--pie-space-2);
}
</style>
