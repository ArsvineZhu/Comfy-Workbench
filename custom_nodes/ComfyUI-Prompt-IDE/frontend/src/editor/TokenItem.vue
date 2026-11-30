<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { decimalWeight, inspectWeight, replaceOuterWeight } from "../document/raw";
import type { EditCommand, InsertTarget, ItemLocator, NodeLocator, PromptItem, TokenRun } from "../document/types";
import { lookupKeywordTranslations } from "../integrations/keyword/keywordClient";
import Icon from "../ui/Icon.vue";
import { isCompositionKey } from "./keyboard";
import RawFragmentEditor from "./RawFragmentEditor.vue";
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
  groups: { label: string; target: InsertTarget }[];
}>();

const emit = defineEmits<{ command: [command: EditCommand]; select: [target: NodeLocator] }>();

const editing = ref(false);
const raw = ref("");
const composing = ref(false);
const outerValue = ref("");
const wrapValue = ref("");
const weightError = ref("");
const moveTarget = ref("");
const trigger = ref<HTMLButtonElement>();
const translation = ref<string | null>(null);

const inspection = computed(() => inspectWeight(editing.value ? raw.value : props.item.raw));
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
  raw.value = props.item.raw;
  outerValue.value = outerWeight.value ?? "";
  wrapValue.value = "";
  moveTarget.value = "";
  weightError.value = "";
  editing.value = true;
}

function checkWeight(value: string): boolean {
  if (decimalWeight(value) !== null) return true;
  weightError.value = "请输入有限的非负十进制数。";
  return false;
}

function refreshDraft() {
  if (!editing.value) return;
  raw.value = props.item.raw;
  outerValue.value = outerWeight.value ?? "";
}

function commitEdits(): boolean {
  if (props.locked) return true;
  const current = inspection.value;
  const updateWeight = current.kind === "outer-weight" && outerValue.value !== current.value;
  if (updateWeight && !checkWeight(outerValue.value)) return false;
  const updateRaw = raw.value !== props.item.raw;
  if (updateRaw) {
    const wholeEdit = updateWeight && current.kind === "outer-weight"
      ? replaceOuterWeight(raw.value, current, outerValue.value)
      : raw.value;
    emit("command", { type: "edit-raw", target: address.value, raw: wholeEdit });
  } else if (updateWeight) {
    emit("command", { type: "set-weight", target: props.target, mode: "edit-outer", value: outerValue.value });
  }
  if (updateRaw || updateWeight) void nextTick(refreshDraft);
  return true;
}

function stop(commit: boolean) {
  if (composing.value || (commit && !commitEdits())) return;
  editing.value = false;
  void nextTick(() => trigger.value?.focus());
}

function move(delta: number) {
  const other = order.value + delta;
  if (other < 0 || other >= props.run.items.length || props.locked || composing.value) return;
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

function inspectorKeys(event: KeyboardEvent) {
  if (isCompositionKey(event) || props.locked || composing.value) return;
  if (event.altKey && (event.key === "ArrowDown" || event.key === "ArrowRight" || event.key === "ArrowUp" || event.key === "ArrowLeft")) {
    event.preventDefault();
    event.stopPropagation();
    if (commitEdits()) move(event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1);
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

async function setWeight(mode: "wrap" | "edit-outer", value: string | null) {
  if (props.locked || composing.value || (value !== null && !checkWeight(value)) || !commitEdits()) return;
  weightError.value = "";
  emit("command", { type: "set-weight", target: props.target, mode, value });
  await nextTick();
  refreshDraft();
  if (mode === "wrap") wrapValue.value = "";
}

async function stepOuterWeight(delta: number) {
  if (props.locked || composing.value) return;
  const base = decimalWeight(outerValue.value) ?? 1.0;
  const next = Math.max(0, Math.round((base + delta) * 100) / 100);
  const formatted = next.toFixed(2).replace(/\.?0+$/, "");
  outerValue.value = formatted;
  await setWeight("edit-outer", formatted);
}

function weightKeys(event: KeyboardEvent) {
  if (isCompositionKey(event) || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  if (event.key !== "Enter" && event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  stop(event.key === "Enter");
}

function moveTo() {
  const destination = props.groups[Number(moveTarget.value)];
  if (moveTarget.value && destination && !props.locked && !composing.value && commitEdits()) {
    emit("command", { type: "move-item", source: props.target, target: destination.target });
  }
}

function toggleLock() {
  if (!composing.value && commitEdits()) {
    emit("command", { type: "set-locked", target: address.value, locked: !props.item.locked });
  }
}

watch(outerWeight, (value) => { outerValue.value = value ?? ""; });
watch(() => props.item.raw, (next, previous) => {
  if (editing.value && !composing.value && raw.value === previous) raw.value = next;
});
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
      'pie-token-drop-before': dropPlacement === 'before',
      'pie-token-drop-after': dropPlacement === 'after',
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
      :class="{ 'token-chip-weighted': inspection.kind === 'outer-weight', 'token-chip-locked': locked }"
      :aria-label="`词条 ${item.raw || '空词条'}${translation ? `，${translation}` : ''}${locked ? '，已锁定' : ''}`"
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
    </button>

    <div v-else class="token-inspector pie-card" role="region" :aria-label="`编辑词条 ${item.raw}`" @keydown="inspectorKeys">
      <div class="token-inspector-top">
        <label class="token-field token-raw-field">
          <span class="token-field-label">词条原文</span>
          <RawFragmentEditor
            class="token-raw-input pie-mono"
            :raw="raw"
            label="词条原文"
            :locked="locked"
            single-line
            autofocus
            @raw-change="raw = $event"
            @composition-start="composing = true"
            @composition-end="composing = false"
            @accept="stop(true)"
            @cancel="stop(false)"
          />
          <span v-if="translation && raw === item.raw" class="token-inspector-zh" lang="zh-Hans">
            {{ translation }}
          </span>
        </label>

        <div v-if="inspection.kind === 'outer-weight'" class="token-field token-weight-field">
          <span class="token-field-label">外层权重</span>
          <div class="token-stepper">
            <button type="button" class="pie-quiet pie-icon-btn token-step-btn" aria-label="降低权重" :disabled="locked" @click="stepOuterWeight(-0.05)">
              <Icon name="minus" :size="13" />
            </button>
            <input
              v-model="outerValue"
              class="token-weight-input pie-mono pie-num"
              aria-label="权重"
              :readonly="locked"
              inputmode="decimal"
              @input="weightError = ''"
              @keydown="weightKeys"
            />
            <button type="button" class="pie-quiet pie-icon-btn token-step-btn" aria-label="提高权重" :disabled="locked" @click="stepOuterWeight(0.05)">
              <Icon name="plus" :size="13" />
            </button>
          </div>
          <button
            v-if="!locked"
            type="button"
            class="pie-quiet token-unweight-btn"
            @click="setWeight('edit-outer', null)"
          >
            移除权重
          </button>
        </div>

        <form v-else-if="!locked" class="token-field token-wrap-field" @submit.prevent="setWeight('wrap', wrapValue)">
          <span class="token-field-label">整体加权</span>
          <div class="token-wrap-row">
            <input v-model="wrapValue" class="token-weight-input pie-mono pie-num" inputmode="decimal" placeholder="1.2" aria-label="整体加权数值" />
            <button type="submit" class="pie-tonal token-compact-btn" :disabled="!wrapValue || composing">加权</button>
          </div>
          <div class="token-quick-weights">
            <button v-for="preset in ['0.85', '1.1', '1.2', '1.35']" :key="preset" type="button"
              class="pie-quiet token-preset-btn pie-mono pie-num" @click="setWeight('wrap', preset)">
              {{ preset }}×
            </button>
          </div>
        </form>
      </div>

      <p v-if="weightError" class="token-error" role="alert">{{ weightError }}</p>

      <div class="token-inspector-meta">
        <div class="token-meta-group">
          <button type="button" class="pie-quiet token-compact-btn" :disabled="locked || composing"
            @click="emit('command', { type: 'set-enabled', target: address, enabled: !item.enabled })">
            <Icon :name="item.enabled ? 'eye-off' : 'eye'" :size="13" />
            {{ item.enabled ? "停用" : "启用" }}
          </button>
          <button type="button" class="pie-quiet token-compact-btn" :disabled="composing" @click="toggleLock">
            <Icon :name="item.locked ? 'unlock' : 'lock'" :size="13" />
            {{ item.locked ? "解锁" : "锁定" }}
          </button>
        </div>

        <form v-if="!locked && groups.length > 1" class="token-move-form" @submit.prevent="moveTo">
          <select v-model="moveTarget" aria-label="移到目标分组">
            <option value="">移到分组…</option>
            <option v-for="(group, index) in groups" :key="index" :value="String(index)">{{ group.label }}</option>
          </select>
          <button type="submit" class="pie-quiet token-compact-btn" :disabled="!moveTarget || composing">移动</button>
        </form>

        <label class="token-cat-field">
          <span class="pie-sr-only">分类</span>
          <input
            :value="item.categories.map(({ label }) => label).join('、')"
            placeholder="分类标签（顿号分隔）"
            aria-label="词条分类"
            :readonly="locked"
            @change="emit('command', {
              type: 'set-metadata',
              target: address,
              categories: ($event.target as HTMLInputElement).value.split('、').filter(Boolean).map(label => ({ key: label, label })),
            })"
          />
        </label>
      </div>

      <footer class="token-inspector-footer">
        <button
          type="button"
          class="pie-danger token-compact-btn"
          :disabled="locked || composing"
          @click="emit('command', { type: 'remove', target: address })"
        >
          <Icon name="trash" :size="13" /> 删除词条
        </button>
        <div class="token-footer-right">
          <button type="button" class="pie-quiet token-compact-btn" :disabled="composing" @click="stop(false)">
            {{ locked ? "收起" : "取消" }}
          </button>
          <button v-if="!locked" type="button" class="pie-primary token-compact-btn" :disabled="composing" @click="stop(true)">
            <Icon name="check" :size="13" /> 完成
          </button>
        </div>
      </footer>
    </div>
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

.pie-token.pie-token-drop-before::before,
.pie-token.pie-token-drop-after::after {
  content: "";
  position: absolute;
  inset-block: 0.0625rem;
  inline-size: 2.5px;
  border-radius: 999px;
  background: var(--pie-accent-fill);
  box-shadow: 0 0 0 2px var(--pie-accent-surface);
  pointer-events: none;
  z-index: 2;
}

.pie-token.pie-token-drop-before::before {
  inset-inline-start: -0.28125rem;
}

.pie-token.pie-token-drop-after::after {
  inset-inline-end: -0.28125rem;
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

/* Inspector Card */
.token-inspector {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--pie-space-3);
  padding: var(--pie-space-3);
  border-color: var(--pie-accent-border);
  background: var(--pie-surface-elevated);
  min-inline-size: 0;
}

.token-inspector-top {
  display: flex;
  flex-wrap: wrap;
  align-items: start;
  gap: var(--pie-space-3);
  min-inline-size: 0;
}

.token-field {
  display: grid;
  gap: 0.25rem;
  min-inline-size: 0;
}

.token-raw-field {
  flex: 1 1 12rem;
}

.token-weight-field,
.token-wrap-field {
  flex: 0 1 12.5rem;
  max-inline-size: 100%;
}

.token-field-label {
  font-size: var(--pie-text-xs);
  font-weight: 500;
  color: var(--pie-text-secondary);
}

.token-inspector-zh {
  font-size: var(--pie-text-xs);
  color: var(--pie-text-secondary);
}

.token-stepper {
  display: grid;
  grid-template-columns: auto minmax(3.25rem, 1fr) auto;
  align-items: center;
  border: 1px solid var(--pie-border-strong);
  border-radius: var(--pie-radius-sm);
  background: var(--pie-well);
  overflow: hidden;
}

button.token-step-btn {
  min-inline-size: 2rem;
  min-block-size: 2rem;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
}

.token-stepper input.token-weight-input {
  border: 0;
  border-radius: 0;
  background: transparent;
  text-align: center;
  min-block-size: 2rem;
  padding-inline: 0.25rem;
  box-shadow: none;
}

.token-wrap-row {
  display: grid;
  grid-template-columns: minmax(4rem, 1fr) auto;
  gap: 0.375rem;
}

.token-wrap-row .token-weight-input {
  min-block-size: 2rem;
  padding-inline: 0.5rem;
}

.token-quick-weights {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem;
}

button.token-preset-btn,
button.token-unweight-btn {
  min-block-size: 1.625rem;
  padding: 0.125rem 0.5rem;
  font-size: 0.6875rem;
  justify-self: start;
  border-color: var(--pie-border);
  background: var(--pie-control);
}

.token-error {
  color: var(--pie-danger);
  font-size: var(--pie-text-xs);
}

.token-inspector-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--pie-space-2);
  padding-block-start: var(--pie-space-2);
  border-block-start: 1px solid var(--pie-border);
  min-inline-size: 0;
}

.token-meta-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem;
  min-inline-size: 0;
}

.token-move-form {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  flex: 1 1 10rem;
  min-inline-size: 0;
  max-inline-size: 17rem;
}

.token-move-form select {
  flex: 1 1 auto;
  min-inline-size: 0;
  min-block-size: 1.875rem;
  padding-block: 0.25rem;
  font-size: var(--pie-text-xs);
}

.token-move-form button.token-compact-btn {
  border-color: var(--pie-border);
  background: var(--pie-control);
  flex: none;
}

.token-cat-field {
  flex: 1 1 9rem;
  min-inline-size: 0;
}

.token-cat-field input {
  inline-size: 100%;
  min-block-size: 1.875rem;
  padding-block: 0.25rem;
  font-size: var(--pie-text-xs);
}

.token-inspector-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--pie-space-2);
  padding-block-start: var(--pie-space-2);
  border-block-start: 1px solid var(--pie-border);
}

.token-footer-right {
  display: flex;
  align-items: center;
  gap: 0.375rem;
}

button.token-compact-btn {
  min-block-size: 1.875rem;
  padding-inline: 0.5625rem;
  font-size: var(--pie-text-xs);
}
</style>
