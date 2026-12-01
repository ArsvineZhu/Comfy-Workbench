<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { decimalWeight, inspectWeight } from "../document/raw";
import type { EditCommand, InsertTarget, ItemLocator, NodeLocator, PromptItem, TokenRun } from "../document/types";
import { lookupKeywordTranslations } from "../integrations/keyword/keywordClient";
import Icon from "../ui/Icon.vue";
import TokenInspector from "./TokenInspector.vue";
import { isCompositionKey } from "./keyboard";
import {
  TOKEN_DRAG_MIME, activeTokenDrag, activeTokenDrop, computeRunDropTarget, endTokenDrag, setTokenDrop,
  startTokenDrag, wasRecentlyDragged,
} from "./tokenDrag";

const props = defineProps<{
  item: PromptItem;
  target: ItemLocator;
  run: TokenRun;
  locked: boolean;
  runLocked?: boolean;
  inheritedRedacted?: boolean;
  groups: { label: string; target: InsertTarget }[];
}>();

const emit = defineEmits<{ command: [command: EditCommand]; select: [target: NodeLocator] }>();

const editing = ref(false);
const trigger = ref<HTMLButtonElement>();
const translation = ref<string | null>(null);

const inspection = computed(() => inspectWeight(props.item.raw));
const outerWeight = computed(() => inspection.value.kind === "outer-weight" ? inspection.value.value : null);
const preview = computed(() => {
  const current = inspection.value;
  return current.kind === "outer-weight"
    ? props.item.raw.slice(current.contentRange.start, current.contentRange.end)
    : props.item.raw;
});
const numericOuterWeight = computed(() => outerWeight.value !== null ? decimalWeight(outerWeight.value) : null);
const address = computed(() => ({ ...props.target, kind: "item" as const }));
const order = computed(() => props.run.items.findIndex(({ id }) => id === props.item.id));
const containerLocked = computed(() => props.runLocked ?? props.locked);
const isRedacted = computed(() => Boolean(props.inheritedRedacted || props.item.redacted));
const isDragging = computed(() => {
  const drag = activeTokenDrag.value;
  return Boolean(
    drag && drag.itemId === props.item.id && drag.runId === props.target.runId
    && drag.polarity === props.target.polarity && drag.groupId === props.target.groupId
    && drag.instanceId === props.target.instanceId,
  );
});
const dropPlacement = computed(() => {
  const drop = activeTokenDrop.value;
  return drop?.kind === "item" && drop.itemId === props.item.id && drop.runId === props.target.runId
    && drop.polarity === props.target.polarity && drop.groupId === props.target.groupId
    && drop.instanceId === props.target.instanceId
    ? drop.placement
    : null;
});
const keyword = computed(() => {
  let text = props.item.raw.trim();
  while (text.startsWith("(") && text.endsWith(")")) {
    const weight = inspectWeight(text);
    if (weight.kind === "opaque") break;
    text = (weight.kind === "outer-weight"
      ? text.slice(weight.contentRange.start, weight.contentRange.end)
      : text.slice(1, -1)).trim();
  }
  return text;
});

function edit() {
  if (wasRecentlyDragged()) return;
  emit("select", address.value);
  editing.value = true;
}

function closeInspector() {
  editing.value = false;
  void nextTick(() => trigger.value?.focus());
}

function move(delta: number) {
  const other = order.value + delta;
  if (other < 0 || other >= props.run.items.length || props.locked) return;
  const afterItemId = props.run.items[delta > 0 ? other : other - 1]?.id ?? null;
  emit("command", {
    type: "move-item",
    source: props.target,
    target: {
      instanceId: props.target.instanceId,
      groupId: props.target.groupId,
      polarity: props.target.polarity,
      runId: props.target.runId,
      afterItemId,
    },
  });
  if (!editing.value) void nextTick(() => trigger.value?.focus({ preventScroll: true }));
}

function keys(event: KeyboardEvent) {
  if (event.target !== trigger.value || isCompositionKey(event) || props.locked) return;
  if (event.altKey && (event.key === "ArrowDown" || event.key === "ArrowRight" || event.key === "ArrowUp" || event.key === "ArrowLeft")) {
    event.preventDefault();
    event.stopPropagation();
    move(event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1);
  } else if (event.key === "Delete" || event.key === "Backspace") {
    event.preventDefault();
    event.stopPropagation();
    emit("command", { type: "remove", target: address.value });
  }
}

function dropPlacementForEvent(event: DragEvent, element: HTMLElement): "before" | "after" {
  const rect = element.getBoundingClientRect();
  return event.clientX < rect.left + rect.width / 2 ? "before" : "after";
}

function onDragStart(event: DragEvent) {
  if (editing.value || props.locked) {
    event.preventDefault();
    return;
  }
  startTokenDrag(props.target);
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(TOKEN_DRAG_MIME, JSON.stringify(props.target));
    event.dataTransfer.setData("text/plain", props.item.raw);
  }
}

function onDragOver(event: DragEvent) {
  const source = activeTokenDrag.value;
  if (!source) return;
  event.preventDefault();
  event.stopPropagation();
  if (editing.value || containerLocked.value) {
    setTokenDrop(null);
    return;
  }
  const placement = dropPlacementForEvent(event, event.currentTarget as HTMLElement);
  const moveTarget = computeRunDropTarget(
    source,
    { instanceId: props.target.instanceId, groupId: props.target.groupId, polarity: props.target.polarity, run: props.run },
    props.item.id,
    placement,
  );
  if (moveTarget) {
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    setTokenDrop({
      kind: "item",
      instanceId: props.target.instanceId,
      groupId: props.target.groupId,
      polarity: props.target.polarity,
      runId: props.target.runId,
      itemId: props.item.id,
      placement,
    });
  } else {
    setTokenDrop(null);
  }
}

function onDragLeave(event: DragEvent) {
  const element = event.currentTarget as HTMLElement;
  if (element.contains(event.relatedTarget as Node | null)) return;
  if (dropPlacement.value !== null) setTokenDrop(null);
}

function onDrop(event: DragEvent) {
  const source = activeTokenDrag.value;
  if (!source) return;
  event.preventDefault();
  event.stopPropagation();
  const placement = dropPlacementForEvent(event, event.currentTarget as HTMLElement);
  const moveTarget = !editing.value && !containerLocked.value
    ? computeRunDropTarget(
      source,
      { instanceId: props.target.instanceId, groupId: props.target.groupId, polarity: props.target.polarity, run: props.run },
      props.item.id,
      placement,
    )
    : null;
  endTokenDrag();
  if (moveTarget) emit("command", { type: "move-item", source, target: moveTarget });
}

watch(keyword, async (tag, _, cleanup) => {
  translation.value = null;
  if (!tag) return;
  let current = true;
  cleanup(() => { current = false; });
  const result = await lookupKeywordTranslations([tag]).catch(() => null);
  if (current) translation.value = result?.get(tag) ?? null;
}, { immediate: true });
</script>

<template>
  <li
    class="pie-token"
    :class="{
      'pie-token-editing': editing,
      'pie-token-disabled': !item.enabled,
      'pie-token-dragging': isDragging,
      'pie-drop-before': dropPlacement === 'before',
      'pie-drop-after': dropPlacement === 'after',
    }"
    :data-prompt-id="item.id"
    :data-ax-state="editing ? 'editing' : !item.enabled ? 'disabled' : locked ? 'locked' : 'ready'"
    @dragstart="onDragStart"
    @dragend="endTokenDrag()"
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop="onDrop"
  >
    <button
      v-if="!editing"
      ref="trigger"
      type="button"
      class="token-chip"
      :draggable="!locked"
      :class="{
        'token-chip-weighted': inspection.kind === 'outer-weight',
        'token-chip-locked': locked,
        'token-chip-redacted': isRedacted,
      }"
      :aria-label="`词条 ${item.raw || '空词条'}${translation ? `，${translation}` : ''}${locked ? '，已锁定' : ''}${isRedacted ? '，已保密' : ''}`"
      aria-expanded="false"
      aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown Delete"
      :title="locked ? '点击查看词条（已锁定）' : '点击编辑词条 · 拖动调整顺序或移到其他分组'"
      @keydown="keys"
      @click="edit"
    >
      <span class="token-text pie-mono">{{ preview || "空词条" }}</span>
      <span v-if="translation" class="token-translation" lang="zh-Hans">{{ translation }}</span>
      <span
        v-if="inspection.kind === 'outer-weight'"
        class="token-weight-pill pie-mono pie-num"
        :class="numericOuterWeight !== null && numericOuterWeight < 1 ? 'is-soft' : 'is-boost'"
      >
        {{ inspection.value }}×
      </span>
      <Icon v-if="locked" name="lock" :size="11" class="token-lock-icon" />
      <Icon v-if="isRedacted" name="shield" :size="11" class="token-redact-icon" />
    </button>

    <TokenInspector
      v-else
      :item="item"
      :target="target"
      :address="address"
      :locked="locked"
      :groups="groups"
      :translation="translation"
      @command="emit('command', $event)"
      @move="move"
      @close="closeInspector"
    />
  </li>
</template>

<style scoped>
.pie-token {
  position: relative;
  min-inline-size: 0;
  max-inline-size: 100%;
}

button.token-chip[draggable="true"] {
  cursor: grab;
}

button.token-chip[draggable="true"]:active {
  cursor: grabbing;
}

.pie-token.pie-token-dragging {
  opacity: 0.35;
  transform: scale(0.97);
}

.pie-token.pie-token-editing {
  flex: 1 0 100%;
  inline-size: 100%;
}

.pie-token.pie-token-disabled .token-chip {
  opacity: 0.54;
}

.pie-token.pie-token-disabled .token-text {
  text-decoration: line-through;
}

button.token-chip {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.375rem;
  min-inline-size: 0;
  min-block-size: 1.9375rem;
  max-inline-size: 100%;
  padding: 0.25rem 0.625rem;
  border-radius: var(--pie-radius-sm);
  border: 1px solid var(--pie-border);
  background: var(--pie-well);
  color: var(--pie-text);
  text-align: start;
  white-space: normal;
  font-weight: 400;
}

button.token-chip:hover:not(:disabled) {
  background: var(--pie-control);
  border-color: var(--pie-border-strong);
}

button.token-chip.token-chip-weighted {
  border-color: var(--pie-weight-border);
  background: color-mix(in srgb, var(--pie-weight-surface) 45%, var(--pie-well));
}

.token-text {
  font-size: var(--pie-text-sm);
  line-height: 1.35;
  overflow-wrap: anywhere;
}

.token-translation {
  color: var(--pie-text-secondary);
  font-size: var(--pie-text-xs);
  line-height: 1.3;
  overflow-wrap: anywhere;
}

.token-weight-pill {
  display: inline-flex;
  align-items: center;
  padding: 0.0625rem 0.375rem;
  border-radius: var(--pie-radius-pill);
  font-size: 0.6875rem;
  font-weight: 600;
  line-height: 1.3;
}

.token-weight-pill.is-boost {
  background: var(--pie-weight-surface);
  color: var(--pie-weight);
}

.token-weight-pill.is-soft {
  background: var(--pie-warning-surface);
  color: var(--pie-warning);
}

.token-lock-icon {
  color: var(--pie-text-tertiary);
}

button.token-chip.token-chip-redacted {
  border-color: var(--pie-warning-border);
}

.token-redact-icon {
  color: var(--pie-warning);
}
</style>
