<script setup lang="ts">
import { computed, ref } from "vue";
import { effectiveContent } from "../document/model";
import { promptGroupPresets } from "../document/organize";
import type { EditCommand, GroupLocator, NodeLocator, Polarity, PromptBlock, PromptGroup } from "../document/types";
import ActionMenu from "../ui/ActionMenu.vue";
import Icon from "../ui/Icon.vue";
import { activeTokenDrag, activeTokenDrop, computeLaneAppendTarget, endTokenDrag, setTokenDrop } from "./tokenDrag";

const props = defineProps<{
  blocks: PromptBlock[];
  activeBlock: PromptBlock | undefined;
  activeGroup: PromptGroup | undefined;
  side: Polarity;
  checkedGroups: GroupLocator[];
  composing: boolean;
  assetBusy: boolean;
  assetMessage: string;
}>();

const emit = defineEmits<{
  select: [target: NodeLocator];
  command: [command: EditCommand];
  "toggle-asset": [group: GroupLocator];
  "check-asset": [mode: "adopt" | "conflict"];
  "update-asset": [];
  "browse-assets": [];
}>();

const addMenuRef = ref<InstanceType<typeof ActionMenu>>();
const settingsMenuRef = ref<InstanceType<typeof ActionMenu>>();
const customGroupName = ref("");

const blockLabel = (block: PromptBlock): string =>
  block.label || (block.kind === "asset" ? block.pinned.asset.title : "本地分组");

const totalGroups = computed(() =>
  props.blocks.reduce((sum, block) => sum + effectiveContent(block).groups.length, 0),
);

const activeGroupsInBlock = computed(() =>
  props.activeBlock ? effectiveContent(props.activeBlock).groups : [],
);

const activeGroupIndex = computed(() =>
  props.activeGroup ? activeGroupsInBlock.value.findIndex((g) => g.id === props.activeGroup!.id) : -1,
);

const activeBlockIndex = computed(() =>
  props.activeBlock ? props.blocks.findIndex((b) => b.id === props.activeBlock!.id) : -1,
);

const activeGroupChecked = computed(() => {
  if (!props.activeBlock || !props.activeGroup) return false;
  return props.checkedGroups.some(
    (item) => item.instanceId === props.activeBlock!.id && item.groupId === props.activeGroup!.id,
  );
});

function isGroupDropTarget(instanceId: string, groupId: string): boolean {
  const drop = activeTokenDrop.value;
  return drop?.kind === "group" && drop.instanceId === instanceId && drop.groupId === groupId;
}

function onGroupDragOver(event: DragEvent, block: PromptBlock, group: PromptGroup) {
  const source = activeTokenDrag.value;
  if (!source) return;
  event.preventDefault();
  event.stopPropagation();
  if (block.locked || group.locked || (block.id === source.instanceId && group.id === source.groupId)) {
    setTokenDrop(null);
    return;
  }
  const moveTarget = computeLaneAppendTarget(source, {
    instanceId: block.id,
    groupId: group.id,
    polarity: source.polarity,
    runs: group.lanes[source.polarity].runs,
  });
  if (moveTarget) {
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    setTokenDrop({ kind: "group", instanceId: block.id, groupId: group.id });
  } else {
    setTokenDrop(null);
  }
}

function onGroupDragLeave(event: DragEvent, blockId: string, groupId: string) {
  const element = event.currentTarget as HTMLElement;
  if (element.contains(event.relatedTarget as Node | null)) return;
  if (isGroupDropTarget(blockId, groupId)) setTokenDrop(null);
}

function onGroupDrop(event: DragEvent, block: PromptBlock, group: PromptGroup) {
  const source = activeTokenDrag.value;
  if (!source) return;
  event.preventDefault();
  event.stopPropagation();
  const canDrop = !block.locked && !group.locked && (block.id !== source.instanceId || group.id !== source.groupId);
  const moveTarget = canDrop
    ? computeLaneAppendTarget(source, {
      instanceId: block.id,
      groupId: group.id,
      polarity: source.polarity,
      runs: group.lanes[source.polarity].runs,
    })
    : null;
  endTokenDrag();
  if (moveTarget) emit("command", { type: "move-item", source, target: moveTarget });
}

const existingTitles = computed(() =>
  new Set(props.blocks.flatMap((block) => effectiveContent(block).groups.map((group) => group.title))),
);

const groupLocked = computed(() => Boolean(props.activeBlock?.locked || props.activeGroup?.locked));

function hasContent(group: PromptGroup, polarity: Polarity): boolean {
  return group.lanes[polarity].runs.some((run) =>
    run.kind === "opaque" ? run.raw.trim().length > 0 : run.items.some((item) => item.raw.trim().length > 0),
  );
}

function selectGroup(blockId: string, groupId: string) {
  emit("select", { kind: "lane", instanceId: blockId, groupId, polarity: props.side });
}

function addGroup(title: string) {
  const name = title.trim();
  if (!name || props.composing) return;
  const draft = { title: name, scope: { key: "work", label: "作品" }, categories: [], items: { positive: [], negative: [] } };
  const block = props.activeBlock;
  if (block?.kind === "local" && !block.locked) {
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

function moveGroup(delta: number) {
  if (!props.activeBlock || !props.activeGroup) return;
  const list = activeGroupsInBlock.value;
  const afterGroupId = list[activeGroupIndex.value + (delta > 0 ? 1 : -2)]?.id ?? null;
  emit("command", {
    type: "move-group",
    target: { instanceId: props.activeBlock.id, groupId: props.activeGroup.id },
    afterGroupId,
  });
}

function moveBlock(delta: number) {
  if (!props.activeBlock) return;
  const afterInstanceId = props.blocks[activeBlockIndex.value + (delta > 0 ? 1 : -2)]?.id ?? null;
  emit("command", { type: "move-block", instanceId: props.activeBlock.id, afterInstanceId });
}

function updateGroupMetadata(field: "title" | "scope" | "categories" | "note", value: string) {
  if (!props.activeBlock || !props.activeGroup) return;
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
  <section class="pie-group-rail-wrap" aria-label="提示词分组导航" data-ax-region="group-rail">
    <div class="pie-group-rail-row">
      <div class="pie-group-rail" role="tablist" aria-label="用途分组">
      <template v-for="(block, bIndex) in blocks" :key="block.id">
        <span v-if="blocks.length > 1 && bIndex > 0" class="pie-rail-divider" aria-hidden="true" />
        <span v-if="blocks.length > 1" class="pie-rail-block-tag" :title="blockLabel(block)">
          {{ blockLabel(block) }}
        </span>
        <button
          v-for="group in effectiveContent(block).groups"
          :key="group.id"
          type="button"
          role="tab"
          class="pie-group-pill"
          :class="{
            'pie-group-pill-active': activeBlock?.id === block.id && activeGroup?.id === group.id,
            'pie-group-pill-muted': !block.enabled || !group.enabled,
            'pie-group-pill-drop-target': isGroupDropTarget(block.id, group.id),
          }"
          :aria-selected="activeBlock?.id === block.id && activeGroup?.id === group.id"
          :data-ax-action="`select-group:${group.title}`"
          @click="selectGroup(block.id, group.id)"
          @dragover="onGroupDragOver($event, block, group)"
          @dragleave="onGroupDragLeave($event, block.id, group.id)"
          @drop="onGroupDrop($event, block, group)"
        >
          <span class="pie-pill-dots" aria-hidden="true">
            <span class="pie-pill-dot pie-pill-dot-pos" :class="{ 'is-filled': hasContent(group, 'positive') }" />
            <span class="pie-pill-dot pie-pill-dot-neg" :class="{ 'is-filled': hasContent(group, 'negative') }" />
          </span>
          <span class="pie-pill-title">{{ group.title || "未命名" }}</span>
          <Icon v-if="block.locked || group.locked" name="lock" :size="12" class="pie-pill-lock" />
        </button>
      </template>
    </div>

      <ActionMenu ref="addMenuRef" label="添加分组" icon="plus" :show-label="totalGroups <= 1" :tonal="totalGroups <= 1" compact align="end">
        <div class="pie-add-group-popover">
          <p class="pie-popover-section-title">常用用途分区</p>
          <div class="pie-preset-chips">
            <button
              v-for="title in promptGroupPresets"
              :key="title"
              type="button"
              class="pie-preset-chip"
              :class="{ 'is-existing': existingTitles.has(title) }"
              :disabled="composing"
              @click="addGroup(title)"
            >
              {{ title }}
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
    </div>

    <div v-if="activeBlock && activeGroup" class="pie-active-group-bar">
      <div class="pie-active-group-meta">
        <span class="pie-active-group-name">{{ activeGroup.title || "未命名" }}</span>
        <span v-if="activeGroup.scope.label" class="pie-badge">{{ activeGroup.scope.label }}</span>
        <span v-if="activeBlock.kind === 'asset'" class="pie-badge pie-badge-accent">
          <Icon name="bookmark" :size="11" />
          {{ blockLabel(activeBlock) }}
        </span>
        <span v-if="activeBlock.kind === 'asset' && activeBlock.working" class="pie-badge pie-badge-warning">
          本作品已修改
        </span>
        <span v-if="groupLocked" class="pie-badge">
          <Icon name="lock" :size="11" />
          已锁定
        </span>
        <span v-if="!activeBlock.enabled || !activeGroup.enabled" class="pie-badge">
          已禁用
        </span>
        <span v-if="activeGroup.note" class="pie-active-group-note" :title="activeGroup.note">
          {{ activeGroup.note }}
        </span>
      </div>

      <div class="pie-active-group-controls">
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
          :disabled="groupLocked"
          :aria-pressed="!activeGroup.enabled"
          :aria-label="activeGroup.enabled ? '禁用分组' : '启用分组'"
          :title="activeGroup.enabled ? '禁用分组' : '启用分组'"
          @click="emit('command', { type: 'set-enabled', target: { kind: 'group', instanceId: activeBlock.id, groupId: activeGroup.id }, enabled: !activeGroup.enabled })"
        >
          <Icon :name="activeGroup.enabled ? 'eye' : 'eye-off'" :size="14" />
        </button>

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
                v-if="activeGroupsInBlock.length > 1"
                type="button"
                class="pie-quiet pie-compact-btn"
                :disabled="groupLocked || activeGroupIndex === 0"
                @click="moveGroup(-1)"
              >
                <Icon name="arrow-left" :size="13" /> 前移分组
              </button>
              <button
                v-if="activeGroupsInBlock.length > 1"
                type="button"
                class="pie-quiet pie-compact-btn"
                :disabled="groupLocked || activeGroupIndex === activeGroupsInBlock.length - 1"
                @click="moveGroup(1)"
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
      </div>
    </div>
  </section>
</template>

<style scoped>
.pie-group-rail-wrap {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--pie-space-2);
  min-inline-size: 0;
}

.pie-group-rail-row {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  min-inline-size: 0;
}

.pie-group-rail {
  flex: 1 1 auto;
  min-inline-size: 0;
  display: flex;
  align-items: center;
  gap: 0.375rem;
  overflow-x: auto;
  padding-block: 0.125rem;
  scrollbar-width: none;
}

.pie-active-group-name {
  font-size: var(--pie-text-xs);
  font-weight: 600;
  color: var(--pie-text-secondary);
}

.pie-group-rail::-webkit-scrollbar {
  display: none;
}

.pie-rail-divider {
  inline-size: 1px;
  block-size: 1.25rem;
  background: var(--pie-border-strong);
  flex: none;
  margin-inline: 0.125rem;
}

.pie-rail-block-tag {
  font-size: var(--pie-text-xs);
  font-weight: 500;
  color: var(--pie-text-tertiary);
  white-space: nowrap;
  padding-inline: 0.25rem;
  flex: none;
}

button.pie-group-pill {
  flex: 0 0 auto;
  min-block-size: var(--pie-control-h-sm);
  padding: 0.25rem 0.6875rem;
  border-radius: var(--pie-radius-pill);
  border: 1px solid var(--pie-border);
  background: var(--pie-surface);
  color: var(--pie-text-secondary);
  font-size: var(--pie-text-sm);
  font-weight: 500;
}

button.pie-group-pill:hover:not(:disabled) {
  background: var(--pie-control);
  color: var(--pie-text);
}

button.pie-group-pill.pie-group-pill-active {
  background: var(--pie-accent-surface);
  border-color: var(--pie-accent-border);
  color: var(--pie-accent-text);
  font-weight: 600;
}

button.pie-group-pill.pie-group-pill-muted {
  opacity: 0.56;
}

button.pie-group-pill.pie-group-pill-drop-target {
  border-color: var(--pie-accent-fill);
  background: var(--pie-accent-surface);
  color: var(--pie-accent-text);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--pie-accent-surface) 80%, transparent);
}

.pie-pill-dots {
  display: inline-flex;
  align-items: center;
  gap: 0.1875rem;
}

.pie-pill-dot {
  inline-size: 0.375rem;
  block-size: 0.375rem;
  border-radius: 50%;
  background: var(--pie-border-strong);
}

.pie-pill-dot-pos.is-filled {
  background: var(--pie-positive-dot);
}

.pie-pill-dot-neg.is-filled {
  background: var(--pie-negative-dot);
}

.pie-pill-lock {
  color: var(--pie-text-tertiary);
}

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

button.pie-compact-btn {
  min-block-size: var(--pie-control-h-sm);
  padding-inline: 0.5625rem;
  font-size: var(--pie-text-xs);
}

button.pie-icon-btn.pie-compact-btn {
  min-inline-size: var(--pie-control-h-sm);
  padding-inline: 0;
}

/* Popover contents */
.pie-add-group-popover,
.pie-group-settings-popover {
  display: grid;
  gap: var(--pie-space-3);
  padding: var(--pie-space-2);
  inline-size: min(22rem, calc(100vw - 2.5rem));
}

.pie-popover-section-title {
  font-size: var(--pie-text-xs);
  font-weight: 600;
  color: var(--pie-text-secondary);
}

.pie-preset-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.375rem;
}

button.pie-preset-chip {
  min-block-size: 1.75rem;
  padding: 0.1875rem 0.5625rem;
  border-radius: var(--pie-radius-pill);
  font-size: var(--pie-text-xs);
}

button.pie-preset-chip.is-existing {
  opacity: 0.65;
}

.pie-custom-group-form {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: var(--pie-space-2);
}

.pie-settings-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--pie-space-2);
}

.pie-field {
  display: grid;
  gap: 0.25rem;
  font-size: var(--pie-text-xs);
  color: var(--pie-text-secondary);
}

.pie-field-wide {
  grid-column: 1 / -1;
}

.pie-check-row {
  display: flex;
  align-items: center;
  gap: var(--pie-space-2);
  font-size: var(--pie-text-sm);
  cursor: pointer;
}

.pie-popover-actions-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.375rem;
}

.pie-popover-divider {
  block-size: 1px;
  background: var(--pie-border);
}

.pie-asset-source,
.pie-asset-status {
  font-size: var(--pie-text-xs);
  color: var(--pie-text-secondary);
}
</style>
