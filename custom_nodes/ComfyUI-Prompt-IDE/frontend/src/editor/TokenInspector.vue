<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { decimalWeight, inspectWeight, replaceOuterWeight } from "../document/raw";
import type { EditCommand, InsertTarget, ItemLocator, PromptItem } from "../document/types";
import Icon from "../ui/Icon.vue";
import { isCompositionKey } from "./keyboard";
import RawFragmentEditor from "./RawFragmentEditor.vue";

const props = defineProps<{
  item: PromptItem;
  target: ItemLocator;
  address: ItemLocator & { kind: "item" };
  locked: boolean;
  groups: { label: string; target: InsertTarget }[];
  translation: string | null;
}>();

const emit = defineEmits<{
  command: [command: EditCommand];
  move: [delta: number];
  close: [];
}>();

const raw = ref(props.item.raw);
const composing = ref(false);
const inspection = computed(() => inspectWeight(raw.value));
const outerWeight = computed(() => inspection.value.kind === "outer-weight" ? inspection.value.value : null);
const outerValue = ref(outerWeight.value ?? "");
const wrapValue = ref("");
const weightError = ref("");
const moveTarget = ref("");

function checkWeight(value: string): boolean {
  if (decimalWeight(value) !== null) return true;
  weightError.value = "请输入有限的非负十进制数。";
  return false;
}

function refreshDraft() {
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
    emit("command", { type: "edit-raw", target: props.address, raw: wholeEdit });
  } else if (updateWeight) {
    emit("command", { type: "set-weight", target: props.target, mode: "edit-outer", value: outerValue.value });
  }
  if (updateRaw || updateWeight) void nextTick(refreshDraft);
  return true;
}

function stop(commit: boolean) {
  if (composing.value || (commit && !commitEdits())) return;
  emit("close");
}

function inspectorKeys(event: KeyboardEvent) {
  if (isCompositionKey(event) || props.locked || composing.value) return;
  if (event.altKey && (event.key === "ArrowDown" || event.key === "ArrowRight" || event.key === "ArrowUp" || event.key === "ArrowLeft")) {
    event.preventDefault();
    event.stopPropagation();
    if (commitEdits()) emit("move", event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1);
  }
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
    emit("command", { type: "set-locked", target: props.address, locked: !props.item.locked });
  }
}

function toggleRedacted() {
  if (!composing.value && commitEdits()) {
    emit("command", { type: "set-redacted", target: props.address, redacted: !props.item.redacted });
  }
}

watch(outerWeight, (value) => { outerValue.value = value ?? ""; });
watch(() => props.item.raw, (next, previous) => {
  if (!composing.value && raw.value === previous) raw.value = next;
});
</script>

<template>
  <div class="token-inspector pie-card" role="region" :aria-label="`编辑词条 ${item.raw}`" @keydown="inspectorKeys">
    <div class="token-inspector-top">
      <label class="pie-field token-raw-field">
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

      <div v-if="inspection.kind === 'outer-weight'" class="pie-field token-weight-field">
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
        <button v-if="!locked" type="button" class="pie-quiet token-unweight-btn" @click="setWeight('edit-outer', null)">
          移除权重
        </button>
      </div>

      <form v-else-if="!locked" class="pie-field token-wrap-field" @submit.prevent="setWeight('wrap', wrapValue)">
        <span class="token-field-label">整体加权</span>
        <div class="token-wrap-row">
          <input v-model="wrapValue" class="token-weight-input pie-mono pie-num" inputmode="decimal" placeholder="1.2" aria-label="整体加权数值" />
          <button type="submit" class="pie-tonal pie-compact-btn" :disabled="!wrapValue || composing">加权</button>
        </div>
        <div class="token-quick-weights">
          <button v-for="preset in ['0.85', '1.1', '1.2', '1.35']" :key="preset" type="button"
            class="pie-quiet token-preset-btn pie-mono pie-num" @click="setWeight('wrap', preset)">
            {{ preset }}×
          </button>
        </div>
      </form>
    </div>

    <p v-if="weightError" class="pie-inline-error token-error" role="alert">{{ weightError }}</p>

    <div class="token-inspector-meta">
      <div class="token-meta-group">
        <button type="button" class="pie-quiet pie-compact-btn" :disabled="locked || composing"
          @click="emit('command', { type: 'set-enabled', target: address, enabled: !item.enabled })">
          <Icon :name="item.enabled ? 'eye-off' : 'eye'" :size="13" />
          {{ item.enabled ? "停用" : "启用" }}
        </button>
        <button type="button" class="pie-quiet pie-compact-btn" :disabled="composing" @click="toggleLock">
          <Icon :name="item.locked ? 'unlock' : 'lock'" :size="13" />
          {{ item.locked ? "解锁" : "锁定" }}
        </button>
        <button
          type="button"
          class="pie-quiet pie-compact-btn"
          :class="{ 'pie-is-redacted': item.redacted }"
          :disabled="composing"
          title="保密后的词条在 AX 受限模式下对 Agent 显示为 Tag [REDACTED]"
          @click="toggleRedacted"
        >
          <Icon name="shield" :size="13" />
          {{ item.redacted ? "取消保密" : "保密" }}
        </button>
      </div>

      <form v-if="!locked && groups.length > 1" class="token-move-form" @submit.prevent="moveTo">
        <select v-model="moveTarget" aria-label="移到目标分组">
          <option value="">移到分组…</option>
          <option v-for="(group, index) in groups" :key="index" :value="String(index)">{{ group.label }}</option>
        </select>
        <button type="submit" class="pie-quiet pie-compact-btn" :disabled="!moveTarget || composing">移动</button>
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
        class="pie-danger pie-compact-btn"
        :disabled="locked || composing"
        @click="emit('command', { type: 'remove', target: address })"
      >
        <Icon name="trash" :size="13" /> 删除词条
      </button>
      <div class="token-footer-right">
        <button type="button" class="pie-quiet pie-compact-btn" :disabled="composing" @click="stop(false)">
          {{ locked ? "收起" : "取消" }}
        </button>
        <button v-if="!locked" type="button" class="pie-primary pie-compact-btn" :disabled="composing" @click="stop(true)">
          <Icon name="check" :size="13" /> 完成
        </button>
      </div>
    </footer>
  </div>
</template>

<style scoped>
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

.token-raw-field {
  flex: 1 1 12rem;
}

.token-weight-field,
.token-wrap-field {
  flex: 0 1 12.5rem;
  max-inline-size: 100%;
}

.token-field-label {
  font-weight: 500;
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

.token-move-form button.pie-compact-btn {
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
</style>
