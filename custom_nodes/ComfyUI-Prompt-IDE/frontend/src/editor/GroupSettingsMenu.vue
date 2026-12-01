<script setup lang="ts">
import { computed, ref } from "vue";
import type { EditCommand, GroupLocator, PromptBlock, PromptGroup } from "../document/types";
import ActionMenu from "../ui/ActionMenu.vue";
import Icon from "../ui/Icon.vue";

const props = defineProps<{
  blocks: PromptBlock[];
  activeBlock: PromptBlock;
  activeGroup: PromptGroup;
  totalGroups: number;
  checkedGroups: GroupLocator[];
  composing: boolean;
  groupLocked: boolean;
  activeLeftMove: EditCommand | null;
  activeRightMove: EditCommand | null;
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

const settingsMenuRef = ref<InstanceType<typeof ActionMenu>>();

const activeBlockIndex = computed(() =>
  props.blocks.findIndex((block) => block.id === props.activeBlock.id),
);

const activeGroupChecked = computed(() =>
  props.checkedGroups.some(
    (item) => item.instanceId === props.activeBlock.id && item.groupId === props.activeGroup.id,
  ),
);

function moveBlock(delta: number) {
  const afterInstanceId = props.blocks[activeBlockIndex.value + (delta > 0 ? 1 : -2)]?.id ?? null;
  emit("command", { type: "move-block", instanceId: props.activeBlock.id, afterInstanceId });
}

function updateGroupMetadata(field: "title" | "scope" | "categories" | "note", value: string) {
  emit("command", {
    type: "set-metadata",
    target: { kind: "group", instanceId: props.activeBlock.id, groupId: props.activeGroup.id },
    title: field === "title" ? value : props.activeGroup.title,
    scope: field === "scope" && value ? { key: value, label: value } : props.activeGroup.scope,
    categories: field === "categories"
      ? value.split("、").filter(Boolean).map((label) => ({ key: label, label }))
      : props.activeGroup.categories,
    ...(field === "note" ? { note: value } : {}),
  });
}
</script>

<template>
  <ActionMenu ref="settingsMenuRef" label="分组设置" icon="sliders" compact align="end">
    <div class="pie-group-settings-popover">
      <p class="pie-popover-section-title">分组属性</p>
      <div class="pie-settings-grid">
        <label class="pie-field">
          <span>组名</span>
          <input :value="activeGroup.title" :readonly="groupLocked" @change="updateGroupMetadata('title', ($event.target as HTMLInputElement).value)">
        </label>
        <label class="pie-field">
          <span>作用域</span>
          <input :value="activeGroup.scope.label" :readonly="groupLocked" @change="updateGroupMetadata('scope', ($event.target as HTMLInputElement).value)">
        </label>
        <label class="pie-field pie-field-wide">
          <span>分类（顿号分隔）</span>
          <input :value="activeGroup.categories.map(({ label }) => label).join('、')" :readonly="groupLocked"
            @change="updateGroupMetadata('categories', ($event.target as HTMLInputElement).value)">
        </label>
        <label class="pie-field pie-field-wide">
          <span>备注</span>
          <textarea :value="activeGroup.note ?? ''" :readonly="groupLocked" rows="2"
            @change="updateGroupMetadata('note', ($event.target as HTMLTextAreaElement).value)" />
        </label>
      </div>
      <label class="pie-check-row">
        <input
          type="checkbox"
          :checked="activeGroupChecked"
          @change="emit('toggle-asset', { instanceId: activeBlock.id, groupId: activeGroup.id })"
        />
        <span>选入新资产（已选 {{ checkedGroups.length }}）</span>
      </label>

      <div class="pie-popover-actions-row">
        <button
          v-if="totalGroups > 1"
          type="button"
          class="pie-quiet pie-compact-btn"
          :disabled="composing || !activeLeftMove"
          @click="activeLeftMove && emit('command', activeLeftMove)"
        >
          <Icon name="arrow-left" :size="13" /> 前移分组
        </button>
        <button
          v-if="totalGroups > 1"
          type="button"
          class="pie-quiet pie-compact-btn"
          :disabled="composing || !activeRightMove"
          @click="activeRightMove && emit('command', activeRightMove)"
        >
          后移分组 <Icon name="arrow-right" :size="13" />
        </button>
        <button
          v-if="activeBlock.kind === 'asset' && activeBlock.working"
          type="button"
          class="pie-quiet pie-compact-btn"
          :disabled="groupLocked"
          @click="emit('command', { type: 'reset-override', target: { kind: 'group', instanceId: activeBlock.id, groupId: activeGroup.id } })"
        >
          恢复资产原值
        </button>
        <button
          type="button"
          class="pie-danger pie-compact-btn"
          :disabled="groupLocked"
          @click="emit('command', { type: 'remove', target: { kind: 'group', instanceId: activeBlock.id, groupId: activeGroup.id } }); settingsMenuRef?.close()"
        >
          <Icon name="trash" :size="13" /> 删除分组
        </button>
      </div>

      <div class="pie-popover-divider" />
      <p class="pie-popover-section-title">
        {{ activeBlock.kind === "asset" ? "资产组合管理" : "本地组合管理" }}
      </p>
      <div class="pie-settings-grid">
        <label class="pie-field">
          <span>组合名称</span>
          <input :value="activeBlock.label ?? ''"
            @change="emit('command', { type: 'set-metadata', target: { kind: 'block', instanceId: activeBlock.id }, label: ($event.target as HTMLInputElement).value || null, slot: activeBlock.slot })">
        </label>
        <label v-if="activeBlock.kind === 'asset'" class="pie-field">
          <span>预设位置</span>
          <input :value="activeBlock.slot ?? ''"
            @change="emit('command', { type: 'set-metadata', target: { kind: 'block', instanceId: activeBlock.id }, slot: ($event.target as HTMLInputElement).value || null, label: activeBlock.label })">
        </label>
      </div>

      <div class="pie-popover-actions-row">
        <button
          type="button"
          class="pie-quiet pie-compact-btn"
          @click="emit('command', { type: 'set-locked', target: { kind: 'block', instanceId: activeBlock.id }, locked: !activeBlock.locked })"
        >
          {{ activeBlock.locked ? "解锁组合" : "锁定组合" }}
        </button>
        <button
          type="button"
          class="pie-quiet pie-compact-btn"
          :class="{ 'pie-is-redacted': activeBlock.redacted }"
          @click="emit('command', { type: 'set-redacted', target: { kind: 'block', instanceId: activeBlock.id }, redacted: !activeBlock.redacted })"
        >
          {{ activeBlock.redacted ? "取消组合保密" : "保密组合" }}
        </button>
        <button
          type="button"
          class="pie-quiet pie-compact-btn"
          :disabled="activeBlock.locked"
          @click="emit('command', { type: 'set-enabled', target: { kind: 'block', instanceId: activeBlock.id }, enabled: !activeBlock.enabled })"
        >
          {{ activeBlock.enabled ? "禁用组合" : "启用组合" }}
        </button>
        <button
          v-if="blocks.length > 1"
          type="button"
          class="pie-quiet pie-compact-btn"
          :disabled="activeBlock.locked || activeBlockIndex === 0"
          @click="moveBlock(-1)"
        >
          前移组合
        </button>
        <button
          v-if="blocks.length > 1"
          type="button"
          class="pie-quiet pie-compact-btn"
          :disabled="activeBlock.locked || activeBlockIndex === blocks.length - 1"
          @click="moveBlock(1)"
        >
          后移组合
        </button>
        <button
          type="button"
          class="pie-danger pie-compact-btn"
          :disabled="activeBlock.locked"
          @click="emit('command', { type: 'remove', target: { kind: 'block', instanceId: activeBlock.id } }); settingsMenuRef?.close()"
        >
          删除组合
        </button>
      </div>

      <template v-if="activeBlock.kind === 'asset'">
        <div class="pie-popover-divider" />
        <p class="pie-asset-source">
          固定来源 · {{ activeBlock.pinned.asset.title }}
          <code class="pie-mono">{{ activeBlock.pinned.revision.slice(0, 8) }}</code>
        </p>
        <div class="pie-popover-actions-row">
          <button type="button" class="pie-quiet pie-compact-btn" @click="emit('check-asset', 'adopt'); settingsMenuRef?.close()">比较资产版本</button>
          <button v-if="activeBlock.working" type="button" class="pie-tonal pie-compact-btn" :disabled="activeBlock.locked || assetBusy" @click="emit('update-asset'); settingsMenuRef?.close()">更新这个资产</button>
          <button v-if="activeBlock.working" type="button" class="pie-quiet pie-compact-btn" :disabled="activeBlock.locked" @click="emit('command', { type: 'reset-override', target: { kind: 'block', instanceId: activeBlock.id } }); settingsMenuRef?.close()">恢复整组原值</button>
          <button type="button" class="pie-quiet pie-compact-btn" @click="emit('browse-assets'); settingsMenuRef?.close()">替换预设</button>
        </div>
        <p v-if="assetMessage" class="pie-asset-status" role="status">{{ assetMessage }}</p>
      </template>
    </div>
  </ActionMenu>
</template>

<style scoped>
.pie-group-settings-popover {
  display: grid;
  gap: var(--pie-space-3);
  padding: var(--pie-space-2);
  inline-size: min(23rem, calc(100vw - 2.5rem));
}

.pie-settings-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--pie-space-2);
}

.pie-check-row {
  display: flex;
  align-items: center;
  gap: var(--pie-space-2);
  font-size: var(--pie-text-sm);
  cursor: pointer;
}

.pie-asset-source,
.pie-asset-status {
  font-size: var(--pie-text-xs);
  color: var(--pie-text-secondary);
}
</style>
