<script setup lang="ts">
import { computed } from "vue";
import { resolveGroupGuide } from "../document/groupCatalog";
import { blockDisplayLabel } from "../document/model";
import type { EditCommand, GroupLocator, PromptBlock, PromptGroup } from "../document/types";
import Icon from "../ui/Icon.vue";
import { computeAdjacentGroupMove } from "./groupDrag";
import GroupSettingsMenu from "./GroupSettingsMenu.vue";

const props = defineProps<{
  blocks: PromptBlock[];
  activeBlock: PromptBlock;
  activeGroup: PromptGroup;
  totalGroups: number;
  checkedGroups: GroupLocator[];
  composing: boolean;
  assetBusy: boolean;
  assetMessage: string;
}>();

const emit = defineEmits<{
  command: [command: EditCommand];
  "toggle-asset": [group: GroupLocator];
  "check-asset": [mode: "adopt" | "conflict"];
  "update-asset": [];
  "browse-assets": [];
}>();

const groupLocked = computed(() => Boolean(props.activeBlock.locked || props.activeGroup.locked));
const groupRedacted = computed(() => Boolean(props.activeBlock.redacted || props.activeGroup.redacted));

const activeGroupGuide = computed(() => resolveGroupGuide(props.activeGroup));
const activeGroupHintText = computed(() =>
  props.activeGroup.note?.trim() || activeGroupGuide.value?.summary || "",
);

const activeGroupHintTooltip = computed(() => {
  const note = props.activeGroup.note?.trim();
  const guide = activeGroupGuide.value;
  if (!guide) return note ?? "";
  const examples = `正面示例：${guide.positiveHint}\n负面示例：${guide.negativeHint}`;
  return note ? `${note}\n${examples}` : `${guide.summary}\n${examples}`;
});

const activeLeftMove = computed(() =>
  computeAdjacentGroupMove(props.blocks, { instanceId: props.activeBlock.id, groupId: props.activeGroup.id }, -1),
);

const activeRightMove = computed(() =>
  computeAdjacentGroupMove(props.blocks, { instanceId: props.activeBlock.id, groupId: props.activeGroup.id }, 1),
);

function moveActiveGroup(delta: -1 | 1) {
  const moveCmd = delta < 0 ? activeLeftMove.value : activeRightMove.value;
  if (moveCmd) emit("command", moveCmd);
}
</script>

<template>
  <div class="pie-active-group-bar">
    <div class="pie-active-group-meta">
      <span class="pie-active-group-name">{{ activeGroup.title || "未命名" }}</span>
      <span v-if="activeGroup.scope.label" class="pie-badge">{{ activeGroup.scope.label }}</span>
      <span v-if="activeBlock.kind === 'asset'" class="pie-badge pie-badge-accent">
        <Icon name="bookmark" :size="11" />
        {{ blockDisplayLabel(activeBlock) }}
      </span>
      <span v-if="activeBlock.kind === 'asset' && activeBlock.working" class="pie-badge pie-badge-warning">
        本作品已修改
      </span>
      <span v-if="groupLocked" class="pie-badge">
        <Icon name="lock" :size="11" />
        已锁定
      </span>
      <span v-if="groupRedacted" class="pie-badge pie-badge-warning">
        <Icon name="shield" :size="11" />
        保密
      </span>
      <span v-if="!activeBlock.enabled || !activeGroup.enabled" class="pie-badge">
        已禁用
      </span>
      <span v-if="activeGroupHintText" class="pie-active-group-note" :title="activeGroupHintTooltip">
        {{ activeGroupHintText }}
      </span>
    </div>

    <div class="pie-active-group-controls">
      <button
        v-if="totalGroups > 1"
        type="button"
        class="pie-quiet pie-icon-btn pie-compact-btn"
        :disabled="composing || !activeLeftMove"
        aria-label="前移分组"
        title="前移分组（或直接拖动顶部标签）"
        @click="moveActiveGroup(-1)"
      >
        <Icon name="arrow-left" :size="14" />
      </button>
      <button
        v-if="totalGroups > 1"
        type="button"
        class="pie-quiet pie-icon-btn pie-compact-btn"
        :disabled="composing || !activeRightMove"
        aria-label="后移分组"
        title="后移分组（或直接拖动顶部标签）"
        @click="moveActiveGroup(1)"
      >
        <Icon name="arrow-right" :size="14" />
      </button>
      <button
        type="button"
        class="pie-quiet pie-icon-btn pie-compact-btn"
        :aria-pressed="activeGroup.locked"
        :aria-label="activeGroup.locked ? '解锁分组' : '锁定分组'"
        :title="activeGroup.locked ? '解锁分组' : '锁定分组'"
        @click="emit('command', { type: 'set-locked', target: { kind: 'group', instanceId: activeBlock.id, groupId: activeGroup.id }, locked: !activeGroup.locked })"
      >
        <Icon :name="activeGroup.locked ? 'lock' : 'unlock'" :size="14" />
      </button>
      <button
        type="button"
        class="pie-quiet pie-icon-btn pie-compact-btn"
        :class="{ 'pie-is-redacted': activeGroup.redacted }"
        :aria-pressed="Boolean(activeGroup.redacted)"
        :aria-label="activeGroup.redacted ? '取消分组保密' : '设为保密分组'"
        :title="activeGroup.redacted ? '取消分组保密' : '对 Agent 隐藏此分组，显示为 Tag [REDACTED]'"
        @click="emit('command', { type: 'set-redacted', target: { kind: 'group', instanceId: activeBlock.id, groupId: activeGroup.id }, redacted: !activeGroup.redacted })"
      >
        <Icon name="shield" :size="14" />
      </button>
      <button
        type="button"
        class="pie-quiet pie-icon-btn pie-compact-btn"
        :disabled="groupLocked"
        :aria-pressed="!activeGroup.enabled"
        :aria-label="activeGroup.enabled ? '禁用分组' : '启用分组'"
        :title="activeGroup.enabled ? '禁用分组' : '启用分组'"
        @click="emit('command', { type: 'set-enabled', target: { kind: 'group', instanceId: activeBlock.id, groupId: activeGroup.id }, enabled: !activeGroup.enabled })"
      >
        <Icon :name="activeGroup.enabled ? 'eye' : 'eye-off'" :size="14" />
      </button>

      <GroupSettingsMenu
        :blocks="blocks"
        :active-block="activeBlock"
        :active-group="activeGroup"
        :total-groups="totalGroups"
        :checked-groups="checkedGroups"
        :composing="composing"
        :group-locked="groupLocked"
        :active-left-move="activeLeftMove"
        :active-right-move="activeRightMove"
        :asset-busy="assetBusy"
        :asset-message="assetMessage"
        @command="emit('command', $event)"
        @toggle-asset="emit('toggle-asset', $event)"
        @check-asset="emit('check-asset', $event)"
        @update-asset="emit('update-asset')"
        @browse-assets="emit('browse-assets')"
      />
    </div>
  </div>
</template>

<style scoped>
.pie-active-group-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--pie-space-2);
  padding-inline: 0.125rem;
  min-block-size: 1.875rem;
}

.pie-active-group-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.375rem;
  min-inline-size: 0;
  flex: 1 1 12rem;
}

.pie-active-group-name {
  font-size: var(--pie-text-xs);
  font-weight: 600;
  color: var(--pie-text-secondary);
}

.pie-active-group-note {
  color: var(--pie-text-secondary);
  font-size: var(--pie-text-xs);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-inline-size: 42ch;
}

.pie-active-group-controls {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  flex: none;
}
</style>
