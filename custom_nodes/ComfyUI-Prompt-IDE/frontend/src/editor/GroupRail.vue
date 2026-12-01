<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { blockDisplayLabel, effectiveContent } from "../document/model";
import type { EditCommand, GroupLocator, NodeLocator, Polarity, PromptBlock, PromptGroup } from "../document/types";
import Icon from "../ui/Icon.vue";
import AddGroupMenu from "./AddGroupMenu.vue";
import {
  GROUP_DRAG_MIME, activeGroupDrag, activeGroupDrop, computeAdjacentGroupMove,
  computeGroupDropCommand, endGroupDrag, setGroupDrop, startGroupDrag, wasGroupRecentlyDragged,
  type GroupDropPlacement,
} from "./groupDrag";
import { activeTokenDrag, activeTokenDrop, computeLaneAppendTarget, endTokenDrag, setTokenDrop } from "./tokenDrag";

const props = defineProps<{
  blocks: PromptBlock[];
  activeBlock: PromptBlock | undefined;
  activeGroup: PromptGroup | undefined;
  side: Polarity;
  composing: boolean;
}>();

const emit = defineEmits<{
  select: [target: NodeLocator];
  command: [command: EditCommand];
  "add-all-presets": [];
}>();

const railRef = ref<HTMLElement>();
const canScrollLeft = ref(false);
const canScrollRight = ref(false);
const railOverflows = computed(() => canScrollLeft.value || canScrollRight.value);

const totalGroups = computed(() =>
  props.blocks.reduce((sum, block) => sum + effectiveContent(block).groups.length, 0),
);

const activeGroupsInBlock = computed(() =>
  props.activeBlock ? effectiveContent(props.activeBlock).groups : [],
);

const activeGroupIndex = computed(() =>
  props.activeGroup ? activeGroupsInBlock.value.findIndex((g) => g.id === props.activeGroup!.id) : -1,
);

const groupSignature = computed(() =>
  props.blocks
    .map((block) => `${block.id}:${effectiveContent(block).groups.map((group) => `${group.id}:${group.title}`).join(",")}`)
    .join("|"),
);

function updateRailScroll() {
  const el = railRef.value;
  if (!el) {
    canScrollLeft.value = false;
    canScrollRight.value = false;
    return;
  }
  const maxScroll = el.scrollWidth - el.clientWidth;
  canScrollLeft.value = el.scrollLeft > 2;
  canScrollRight.value = maxScroll > 2 && el.scrollLeft < maxScroll - 2;
}

function scrollRail(direction: -1 | 1) {
  const el = railRef.value;
  if (!el) return;
  const distance = Math.max(120, Math.round(el.clientWidth * 0.65));
  if (typeof el.scrollBy === "function") {
    el.scrollBy({ left: direction * distance, behavior: "smooth" });
  } else {
    el.scrollLeft += direction * distance;
  }
  updateRailScroll();
}

function onRailWheel(event: WheelEvent) {
  const el = railRef.value;
  if (!el || event.ctrlKey) return;
  if (el.scrollWidth <= el.clientWidth + 1) return;
  const primaryDelta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : 0;
  if (!primaryDelta) return;
  event.preventDefault();
  event.stopPropagation();
  const scale = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? el.clientWidth * 0.8 : 1;
  el.scrollLeft += primaryDelta * scale;
  updateRailScroll();
}

function onRailDragOver(event: DragEvent) {
  if (!activeGroupDrag.value && !activeTokenDrag.value) return;
  const el = railRef.value;
  if (!el || el.scrollWidth <= el.clientWidth + 1) return;
  event.preventDefault();
  const rect = el.getBoundingClientRect();
  const edge = 36;
  if (event.clientX < rect.left + edge) {
    el.scrollLeft -= 14;
    updateRailScroll();
  } else if (event.clientX > rect.right - edge) {
    el.scrollLeft += 14;
    updateRailScroll();
  }
}

function scrollActiveIntoView() {
  const rail = railRef.value;
  const blockId = props.activeBlock?.id;
  const groupId = props.activeGroup?.id;
  if (!rail || !blockId || !groupId) return;
  const pill = rail.querySelector<HTMLElement>(`[data-group-pill="${blockId}:${groupId}"]`);
  pill?.scrollIntoView?.({ behavior: "smooth", inline: "nearest", block: "nearest" });
}

let resizeObserver: ResizeObserver | null = null;
onMounted(() => {
  void nextTick(() => {
    updateRailScroll();
    scrollActiveIntoView();
  });
  if (typeof ResizeObserver !== "undefined" && railRef.value) {
    resizeObserver = new ResizeObserver(() => updateRailScroll());
    resizeObserver.observe(railRef.value);
  } else if (typeof window !== "undefined") {
    window.addEventListener("resize", updateRailScroll);
  }
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (typeof window !== "undefined") {
    window.removeEventListener("resize", updateRailScroll);
  }
});

watch(groupSignature, () => {
  void nextTick(() => {
    updateRailScroll();
    scrollActiveIntoView();
  });
});

watch(() => [props.activeBlock?.id, props.activeGroup?.id, activeGroupIndex.value], () => {
  void nextTick(() => {
    scrollActiveIntoView();
    updateRailScroll();
  });
});

function groupDropPlacementForEvent(event: DragEvent, element: HTMLElement): GroupDropPlacement {
  const rect = element.getBoundingClientRect();
  return event.clientX < rect.left + rect.width / 2 ? "before" : "after";
}

function isGroupDragging(instanceId: string, groupId: string): boolean {
  const drag = activeGroupDrag.value;
  return Boolean(drag && drag.instanceId === instanceId && drag.groupId === groupId);
}

function groupDropPlacement(instanceId: string, groupId: string): GroupDropPlacement | null {
  const drop = activeGroupDrop.value;
  return drop && drop.instanceId === instanceId && drop.groupId === groupId ? drop.placement : null;
}

function isGroupDropTarget(instanceId: string, groupId: string): boolean {
  const drop = activeTokenDrop.value;
  return drop?.kind === "group" && drop.instanceId === instanceId && drop.groupId === groupId;
}

function onGroupDragStart(event: DragEvent, block: PromptBlock, group: PromptGroup) {
  if (block.locked || props.composing) {
    event.preventDefault();
    return;
  }
  const source: GroupLocator = { instanceId: block.id, groupId: group.id };
  startGroupDrag(source);
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(GROUP_DRAG_MIME, JSON.stringify(source));
    event.dataTransfer.setData("text/plain", group.title || "未命名");
  }
}

function onGroupDragOver(event: DragEvent, block: PromptBlock, group: PromptGroup) {
  const groupSource = activeGroupDrag.value;
  if (groupSource) {
    event.preventDefault();
    event.stopPropagation();
    const placement = groupDropPlacementForEvent(event, event.currentTarget as HTMLElement);
    const moveCmd = computeGroupDropCommand(props.blocks, groupSource, {
      instanceId: block.id,
      groupId: group.id,
      placement,
    });
    if (moveCmd) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      setGroupDrop({ instanceId: block.id, groupId: group.id, placement });
    } else {
      setGroupDrop(null);
    }
    return;
  }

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
  if (groupDropPlacement(blockId, groupId) !== null) setGroupDrop(null);
  if (isGroupDropTarget(blockId, groupId)) setTokenDrop(null);
}

function onGroupDrop(event: DragEvent, block: PromptBlock, group: PromptGroup) {
  const groupSource = activeGroupDrag.value;
  if (groupSource) {
    event.preventDefault();
    event.stopPropagation();
    const placement = groupDropPlacementForEvent(event, event.currentTarget as HTMLElement);
    const moveCmd = computeGroupDropCommand(props.blocks, groupSource, {
      instanceId: block.id,
      groupId: group.id,
      placement,
    });
    endGroupDrag();
    if (moveCmd) emit("command", moveCmd);
    return;
  }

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

function hasContent(group: PromptGroup, polarity: Polarity): boolean {
  return group.lanes[polarity].runs.some((run) =>
    run.kind === "opaque" ? run.raw.trim().length > 0 : run.items.some((item) => item.raw.trim().length > 0),
  );
}

function onGroupClick(blockId: string, groupId: string) {
  if (wasGroupRecentlyDragged()) return;
  emit("select", { kind: "lane", instanceId: blockId, groupId, polarity: props.side });
}

function onGroupKeydown(event: KeyboardEvent, block: PromptBlock, group: PromptGroup) {
  if (!event.altKey || props.composing) return;
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  const moveCmd = computeAdjacentGroupMove(
    props.blocks,
    { instanceId: block.id, groupId: group.id },
    event.key === "ArrowLeft" ? -1 : 1,
  );
  if (!moveCmd) return;
  event.preventDefault();
  event.stopPropagation();
  emit("command", moveCmd);
}
</script>

<template>
  <section class="pie-group-rail-wrap" aria-label="提示词分组导航" data-ax-region="group-rail">
    <div class="pie-group-rail-row">
      <button
        v-if="railOverflows"
        type="button"
        class="pie-quiet pie-icon-btn pie-rail-scroll-btn"
        :disabled="!canScrollLeft"
        aria-label="向左滚动分组"
        title="向左滚动分组（也可直接在分组栏滚动鼠标滚轮）"
        @click="scrollRail(-1)"
      >
        <Icon name="chevron-left" :size="14" />
      </button>

      <div
        ref="railRef"
        class="pie-group-rail"
        role="tablist"
        aria-label="用途分组"
        @scroll="updateRailScroll"
        @wheel="onRailWheel"
        @dragover="onRailDragOver"
      >
        <template v-for="(block, bIndex) in blocks" :key="block.id">
          <span v-if="blocks.length > 1 && bIndex > 0" class="pie-rail-divider" aria-hidden="true" />
          <span v-if="blocks.length > 1" class="pie-rail-block-tag" :title="blockDisplayLabel(block)">
            {{ blockDisplayLabel(block) }}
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
              'pie-group-pill-dragging': isGroupDragging(block.id, group.id),
              'pie-drop-before': groupDropPlacement(block.id, group.id) === 'before',
              'pie-drop-after': groupDropPlacement(block.id, group.id) === 'after',
            }"
            :draggable="!block.locked && !composing"
            :data-group-pill="`${block.id}:${group.id}`"
            :aria-selected="activeBlock?.id === block.id && activeGroup?.id === group.id"
            :title="block.locked ? '分组所在组合已锁定' : `${group.title || '未命名'} · 拖动可调整位置（Alt+左右方向键亦可移动）`"
            :data-ax-action="`select-group:${group.title}`"
            @click="onGroupClick(block.id, group.id)"
            @keydown="onGroupKeydown($event, block, group)"
            @dragstart="onGroupDragStart($event, block, group)"
            @dragend="endGroupDrag()"
            @dragover="onGroupDragOver($event, block, group)"
            @dragleave="onGroupDragLeave($event, block.id, group.id)"
            @drop="onGroupDrop($event, block, group)"
          >
            <span class="pie-pill-dots" aria-hidden="true">
              <span class="pie-pill-dot pie-pill-dot-pos" :class="{ 'is-filled': hasContent(group, 'positive') }" />
              <span class="pie-pill-dot pie-pill-dot-neg" :class="{ 'is-filled': hasContent(group, 'negative') }" />
            </span>
            <span class="pie-pill-title">{{ group.title || "未命名" }}</span>
            <Icon v-if="block.redacted || group.redacted" name="shield" :size="12" class="pie-pill-redact" />
            <Icon v-if="block.locked || group.locked" name="lock" :size="12" class="pie-pill-lock" />
          </button>
        </template>
      </div>

      <button
        v-if="railOverflows"
        type="button"
        class="pie-quiet pie-icon-btn pie-rail-scroll-btn"
        :disabled="!canScrollRight"
        aria-label="向右滚动分组"
        title="向右滚动分组（也可直接在分组栏滚动鼠标滚轮）"
        @click="scrollRail(1)"
      >
        <Icon name="chevron-right" :size="14" />
      </button>

      <AddGroupMenu
        :blocks="blocks"
        :active-block="activeBlock"
        :total-groups="totalGroups"
        :composing="composing"
        @command="emit('command', $event)"
        @add-all-presets="emit('add-all-presets')"
      />
    </div>
  </section>
</template>

<style scoped>
.pie-group-rail-wrap {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-inline-size: 0;
}

.pie-group-rail-row {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  min-inline-size: 0;
}

.pie-rail-scroll-btn {
  inline-size: var(--pie-control-h-sm);
  block-size: var(--pie-control-h-sm);
  min-inline-size: var(--pie-control-h-sm);
  min-block-size: var(--pie-control-h-sm);
  padding: 0;
  border-radius: var(--pie-radius-pill);
  flex: none;
}

.pie-group-rail {
  flex: 1 1 auto;
  min-inline-size: 0;
  display: flex;
  align-items: center;
  gap: 0.375rem;
  overflow-x: auto;
  padding-block: 0.1875rem;
  padding-inline: 0.25rem;
  scrollbar-width: none;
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
  position: relative;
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

button.pie-group-pill[draggable="true"] {
  cursor: grab;
}

button.pie-group-pill[draggable="true"]:active {
  cursor: grabbing;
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

button.pie-group-pill.pie-group-pill-dragging {
  opacity: 0.38;
  transform: scale(0.97);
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

.pie-pill-redact {
  color: var(--pie-warning);
}
</style>
