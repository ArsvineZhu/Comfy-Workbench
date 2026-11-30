<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { defaultPromptSeparators, partitionSelection, previewPartition } from "../document/raw";
import type { EditCommand, InsertTarget, NodeLocator, PartitionOptions, Polarity, PromptGroup, PromptRun, TextRange } from "../document/types";
import ActionMenu, { type ActionMenuItem } from "../ui/ActionMenu.vue";
import Icon from "../ui/Icon.vue";
import SegmentedControl from "../ui/SegmentedControl.vue";
import RawFragmentEditor from "./RawFragmentEditor.vue";
import { activeTokenDrag, activeTokenDrop, computeLaneAppendTarget, endTokenDrag, setTokenDrop } from "./tokenDrag";
import TokenItem from "./TokenItem.vue";

const props = defineProps<{
  group: PromptGroup;
  instanceId: string;
  inheritedLock: boolean;
  active: boolean;
  asset: boolean;
  working: boolean;
  selected: boolean;
  order: number;
  groupIds: string[];
  destinations: { label: string; target: InsertTarget }[];
}>();

const emit = defineEmits<{
  command: [command: EditCommand, coalesceKey?: string];
  select: [target: NodeLocator];
}>();

const groupAddress = computed(() => ({ kind: "group", instanceId: props.instanceId, groupId: props.group.id } as const));
const locked = computed(() => props.inheritedLock || props.group.locked);
const directions = [
  { side: "positive", label: "正面提示词", shortLabel: "正面" },
  { side: "negative", label: "负面提示词", shortLabel: "负面" },
] as const;

const mobileSideFilter = ref<"both" | Polarity>("both");
const snippets = ref({ positive: "", negative: "" });
const appending = ref({ positive: false, negative: false });
const activeRuns = ref<Record<Polarity, string | null>>({ positive: null, negative: null });
const snippetFields = new Map<Polarity, HTMLInputElement>();

const splitting = ref<{ side: Polarity; runId: string } | null>(null);
const separators = ref<PartitionOptions["separators"]>([...defaultPromptSeparators]);
const manual = ref(false);
const ranges = ref<TextRange[]>([]);
const currentRange = ref<TextRange | null>(null);

const preview = computed(() => {
  const target = splitting.value;
  if (!target) return null;
  const run = props.group.lanes[target.side].runs.find(({ id }) => id === target.runId);
  if (run?.kind !== "opaque") return null;
  return manual.value ? partitionSelection(run.raw, ranges.value) : previewPartition(run.raw, { separators: separators.value });
});

const lanes = computed(() => directions.map(({ side, label, shortLabel }) => {
  const lane = props.group.lanes[side];
  const optionRun = lane.runs.find((run) => run.id === activeRuns.value[side]) ?? lane.runs[0];
  const tokenCount = lane.runs.reduce((sum, run) => sum + (run.kind === "tokens" ? run.items.length : 0), 0);
  const charCount = lane.runs.reduce((sum, run) => {
    if (run.kind === "opaque") return sum + run.raw.length;
    return sum + run.items.reduce((acc, item) => acc + item.raw.length, 0);
  }, 0);
  return { side, label, shortLabel, lane, optionRun, tokenCount, charCount };
}));

function laneAddress(polarity: Polarity) {
  return { ...groupAddress.value, kind: "lane" as const, polarity };
}

function runAddress(polarity: Polarity, run: PromptRun) {
  return { ...laneAddress(polarity), kind: "run" as const, runId: run.id };
}

function focusRun(side: Polarity, run: PromptRun, target: NodeLocator = runAddress(side, run)) {
  activeRuns.value[side] = run.id;
  emit("select", target);
}

function isLaneDropTarget(side: Polarity): boolean {
  const drop = activeTokenDrop.value;
  return drop?.kind === "lane" && drop.instanceId === props.instanceId && drop.groupId === props.group.id && drop.polarity === side;
}

function onLaneDragOver(event: DragEvent, side: Polarity, runs: readonly PromptRun[]) {
  const source = activeTokenDrag.value;
  if (!source) return;
  event.preventDefault();
  event.stopPropagation();
  if (locked.value) {
    setTokenDrop(null);
    return;
  }
  const moveTarget = computeLaneAppendTarget(source, { instanceId: props.instanceId, groupId: props.group.id, polarity: side, runs });
  if (moveTarget) {
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    setTokenDrop({ kind: "lane", instanceId: props.instanceId, groupId: props.group.id, polarity: side });
  } else {
    setTokenDrop(null);
  }
}

function onLaneDragLeave(event: DragEvent, side: Polarity) {
  const element = event.currentTarget as HTMLElement;
  if (element.contains(event.relatedTarget as Node | null)) return;
  if (isLaneDropTarget(side)) setTokenDrop(null);
}

function onLaneDrop(event: DragEvent, side: Polarity, runs: readonly PromptRun[]) {
  const source = activeTokenDrag.value;
  if (!source) return;
  event.preventDefault();
  event.stopPropagation();
  const moveTarget = !locked.value
    ? computeLaneAppendTarget(source, { instanceId: props.instanceId, groupId: props.group.id, polarity: side, runs })
    : null;
  endTokenDrag();
  if (moveTarget) emit("command", { type: "move-item", source, target: moveTarget });
}

function runLabel(run: PromptRun, index: number) {
  const raw = run.kind === "opaque" ? run.raw : run.items[0]?.raw ?? "";
  const excerpt = Array.from(raw).slice(0, 24).join("");
  const kind = run.kind === "opaque" ? "原文" : "词条";
  return excerpt ? `${kind} ${index + 1} · ${excerpt}${excerpt.length < raw.length ? "…" : ""}` : `${kind} ${index + 1}`;
}

function laneMenuItems(side: Polarity, lane: PromptGroup["lanes"]["positive"], optionRun: PromptRun | undefined): ActionMenuItem[] {
  const items: ActionMenuItem[] = [
    { id: "target", label: "设为查词插入目标", icon: "locate" },
    { id: "append", label: "追加新词条", icon: "plus", disabled: locked.value || !lane.runs.length },
  ];
  if (optionRun?.kind === "opaque") {
    items.push({
      id: "split",
      label: splitting.value?.runId === optionRun.id ? "关闭拆分预览" : "拆分为词条",
      icon: "split",
      disabled: locked.value || optionRun.locked || !optionRun.raw.trim(),
    });
  }
  items.push({
    id: "toggle-lane",
    label: lane.enabled ? `禁用${side === "positive" ? "正面" : "负面"}侧` : `启用${side === "positive" ? "正面" : "负面"}侧`,
    icon: lane.enabled ? "eye-off" : "eye",
    disabled: locked.value,
    dividerBefore: true,
  });
  if (optionRun) {
    items.push(
      {
        id: "toggle-run",
        label: optionRun.enabled ? "禁用当前片段" : "启用当前片段",
        icon: optionRun.enabled ? "eye-off" : "eye",
        disabled: locked.value || optionRun.locked,
      },
      {
        id: "lock-run",
        label: optionRun.locked ? "解锁当前片段" : "锁定当前片段",
        icon: optionRun.locked ? "unlock" : "lock",
      },
    );
    if (props.asset && props.working) {
      items.push({
        id: "reset-run",
        label: "恢复片段原值",
        icon: "refresh",
        disabled: locked.value || optionRun.locked,
      });
    }
    items.push({
      id: "remove-run",
      label: "删除当前片段",
      icon: "trash",
      danger: true,
      dividerBefore: true,
      disabled: locked.value || optionRun.locked,
    });
  }
  return items;
}

function handleLaneMenu(id: string, side: Polarity, lane: PromptGroup["lanes"]["positive"], optionRun: PromptRun | undefined) {
  switch (id) {
    case "target":
      emit("select", laneAddress(side));
      break;
    case "append":
      showAppend(side);
      break;
    case "split":
      if (optionRun) showSplit(side, optionRun);
      break;
    case "toggle-lane":
      emit("command", { type: "set-enabled", target: laneAddress(side), enabled: !lane.enabled });
      break;
    case "toggle-run":
      if (optionRun) emit("command", { type: "set-enabled", target: runAddress(side, optionRun), enabled: !optionRun.enabled });
      break;
    case "lock-run":
      if (optionRun) emit("command", { type: "set-locked", target: runAddress(side, optionRun), locked: !optionRun.locked });
      break;
    case "reset-run":
      if (optionRun) emit("command", { type: "reset-override", target: runAddress(side, optionRun) });
      break;
    case "remove-run":
      if (optionRun) emit("command", { type: "remove", target: runAddress(side, optionRun) });
      break;
  }
}

function showAppend(side: Polarity) {
  appending.value[side] = true;
  void nextTick(() => snippetFields.get(side)?.focus());
}

function hideAppend(side: Polarity) {
  appending.value[side] = false;
}

function submit(polarity: Polarity) {
  if (!snippets.value[polarity] || locked.value) return;
  const lane = props.group.lanes[polarity];
  const lastRun = lane.runs.at(-1);
  const target: InsertTarget = lastRun?.kind === "tokens"
    ? {
      instanceId: props.instanceId,
      groupId: props.group.id,
      polarity,
      runId: lastRun.id,
      afterItemId: lastRun.items.at(-1)?.id ?? null,
    }
    : {
      instanceId: props.instanceId,
      groupId: props.group.id,
      polarity,
      runId: null,
      afterItemId: null,
    };
  emit("command", { type: "insert-items", target, items: [{ raw: snippets.value[polarity] }] });
  snippets.value[polarity] = "";
  appending.value[polarity] = false;
}

function rawChange(raw: string, kind: "typing" | "boundary", typingGroup: number, polarity: Polarity, run: PromptRun) {
  if (splitting.value?.runId === run.id) {
    ranges.value = [];
    currentRange.value = null;
  }
  const target = { ...runAddress(polarity, run), kind: "opaque-run" as const };
  emit("command", { type: "edit-raw", target, raw }, kind === "typing" ? `${run.id}/${typingGroup}` : undefined);
}

function showSplit(polarity: Polarity, run: PromptRun) {
  splitting.value = splitting.value?.runId === run.id ? null : { side: polarity, runId: run.id };
  manual.value = false;
  ranges.value = [];
  currentRange.value = null;
}

function toggleSeparator(sep: "," | ";" | "newline") {
  if (separators.value.includes(sep)) {
    separators.value = separators.value.filter((item) => item !== sep);
  } else {
    separators.value = [...separators.value, sep];
  }
}

function markRange() {
  const range = currentRange.value;
  if (!range || range.start === range.end) return;
  ranges.value = [...ranges.value, range];
  currentRange.value = null;
}

function split(polarity: Polarity, run: PromptRun) {
  if (preview.value?.kind !== "partition") return;
  emit("command", { type: "split-raw-run", target: runAddress(polarity, run), partition: preview.value.partition });
  splitting.value = null;
}
</script>

<template>
  <article
    v-if="active"
    class="pie-group-stage"
    :class="{ 'pie-muted': !group.enabled }"
    :data-prompt-id="group.id"
    data-ax-region="group-editor"
  >
    <div class="pie-narrow-side-toggle">
      <SegmentedControl
        v-model="mobileSideFilter"
        size="sm"
        fill
        label="显示提示词方向"
        :options="[
          { id: 'both', label: '全部' },
          { id: 'positive', label: '正面', dot: 'positive' },
          { id: 'negative', label: '负面', dot: 'negative' },
        ]"
      />
    </div>

    <div class="pie-lanes">
      <section
        v-for="{ side, label, shortLabel, lane, optionRun, tokenCount, charCount } in lanes"
        v-show="mobileSideFilter === 'both' || mobileSideFilter === side"
        :key="side"
        class="pie-lane pie-card"
        :class="{ 'pie-lane-disabled': !lane.enabled, 'pie-lane-drop-target': isLaneDropTarget(side) }"
        :aria-label="label"
        :data-ax-region="`lane-${side}`"
        @dragover="onLaneDragOver($event, side, lane.runs)"
        @dragleave="onLaneDragLeave($event, side)"
        @drop="onLaneDrop($event, side, lane.runs)"
      >
        <header class="pie-lane-header">
          <div class="pie-lane-title-wrap">
            <span class="pie-lane-dot" :class="side === 'positive' ? 'is-pos' : 'is-neg'" aria-hidden="true" />
            <h3>{{ label }}</h3>
            <span class="pie-badge pie-num">
              {{ tokenCount ? `${tokenCount} 词` : `${charCount} 字` }}
            </span>
            <span v-if="!lane.enabled" class="pie-badge">已禁用</span>
          </div>

          <div class="pie-lane-header-actions">
            <button
              v-if="optionRun?.kind === 'opaque' && optionRun.raw.trim() && !locked && !optionRun.locked"
              type="button"
              class="pie-tonal pie-lane-pill-btn"
              :aria-expanded="splitting?.runId === optionRun.id"
              @click="showSplit(side, optionRun)"
            >
              <Icon name="split" :size="13" />
              <span>{{ splitting?.runId === optionRun.id ? "收起拆分" : "拆分为词条" }}</span>
            </button>
            <button
              v-if="lane.runs.length && !locked"
              type="button"
              class="pie-quiet pie-icon-btn pie-lane-icon-btn"
              aria-label="追加词条"
              title="追加词条"
              @click="showAppend(side)"
            >
              <Icon name="plus" :size="14" />
            </button>
            <ActionMenu
              :label="`${label}选项`"
              :show-label="false"
              compact
              :items="laneMenuItems(side, lane, optionRun)"
              @select="id => handleLaneMenu(id, side, lane, optionRun)"
            >
              <template v-if="lane.runs.length > 1" #header>
                <label class="pie-lane-run-picker">
                  <span>活动片段</span>
                  <select :value="optionRun?.id" @change="activeRuns[side] = ($event.target as HTMLSelectElement).value">
                    <option v-for="(run, index) in lane.runs" :key="run.id" :value="run.id">{{ runLabel(run, index) }}</option>
                  </select>
                </label>
                <div class="pie-popover-divider" />
              </template>
            </ActionMenu>
          </div>
        </header>

        <div class="pie-lane-body">
          <div
            v-for="(run, index) in lane.runs"
            :key="run.id"
            class="pie-run"
            :class="{ 'pie-run-direct': run.kind === 'opaque' && lane.runs.length === 1, 'pie-muted': !run.enabled }"
            :data-prompt-id="run.id"
          >
            <div v-if="lane.runs.length > 1 || !run.enabled || run.locked" class="pie-run-label">
              <span v-if="lane.runs.length > 1" class="pie-badge">{{ run.kind === "opaque" ? "原文" : "词条" }} {{ index + 1 }}</span>
              <span v-if="!run.enabled" class="pie-badge">已禁用</span>
              <span v-if="run.locked" class="pie-badge"><Icon name="lock" :size="11" /> 已锁定</span>
            </div>

            <template v-if="run.kind === 'opaque'">
              <RawFragmentEditor
                class="pie-raw-textarea pie-mono"
                :raw="run.raw"
                :label="`${group.title} · ${label}${lane.runs.length > 1 ? ` ${index + 1}` : ''}`"
                :locked="locked || run.locked"
                @focus="focusRun(side, run)"
                @raw-change="(raw, kind, typingGroup) => rawChange(raw, kind, typingGroup, side, run)"
                @selection-change="range => { if (splitting?.runId === run.id) currentRange = range; }"
              />

              <section v-if="splitting?.runId === run.id && preview" class="group-split" aria-label="拆分预览">
                <header class="group-split-header">
                  <h4>拆分预览</h4>
                  <label class="pie-check-inline">
                    <input v-model="manual" type="checkbox"> 手动选区
                  </label>
                </header>

                <div v-if="manual" class="group-split-range">
                  <p class="group-split-hint">在上方文本框选中片段后点“标记”。</p>
                  <div class="group-split-tools">
                    <button class="pie-tonal pie-lane-pill-btn" type="button"
                      :disabled="!currentRange || currentRange.start === currentRange.end" @click="markRange">
                      标记所选文字
                    </button>
                    <button class="pie-quiet pie-lane-pill-btn" type="button" :disabled="!ranges.length" @click="ranges = []">
                      清除 ({{ ranges.length }})
                    </button>
                  </div>
                </div>
                <div v-else class="group-split-tools" role="group" aria-label="分隔符">
                  <button type="button" class="pie-sep-pill" :aria-pressed="separators.includes(',')" @click="toggleSeparator(',')">逗号 ,</button>
                  <button type="button" class="pie-sep-pill" :aria-pressed="separators.includes(';')" @click="toggleSeparator(';')">分号 ;</button>
                  <button type="button" class="pie-sep-pill" :aria-pressed="separators.includes('newline')" @click="toggleSeparator('newline')">换行 ↵</button>
                </div>

                <p v-if="preview.kind === 'opaque'" class="group-split-hint">{{ preview.reason }}</p>
                <ol v-else class="group-split-chips" aria-label="拆分后词条" tabindex="0">
                  <li v-for="part in preview.partition.items" :key="part.raw.start" class="pie-mono">
                    {{ run.raw.slice(part.raw.start, part.raw.end) }}
                  </li>
                </ol>

                <footer class="group-split-footer">
                  <button class="pie-quiet pie-lane-pill-btn" type="button" @click="splitting = null">取消拆分</button>
                  <button v-if="preview.kind === 'partition'" class="pie-primary pie-lane-pill-btn" type="button" @click="split(side, run)">
                    应用拆分 ({{ preview.partition.items.length }})
                  </button>
                </footer>
              </section>
            </template>

            <ul v-else class="pie-token-cloud">
              <TokenItem
                v-for="item in run.items"
                :key="item.id"
                :item="item"
                :run="run"
                :target="{ instanceId, groupId: group.id, polarity: side, runId: run.id, itemId: item.id }"
                :locked="locked || run.locked || item.locked"
                :run-locked="locked || run.locked"
                :groups="destinations"
                @select="focusRun(side, run, $event)"
                @command="emit('command', $event)"
              />
            </ul>
          </div>

          <form v-if="!lane.runs.length || appending[side]" class="pie-append-bar" @submit.prevent="submit(side)">
            <input
              v-model="snippets[side]"
              class="pie-mono"
              :aria-label="`添加${shortLabel}描述`"
              :placeholder="`输入${shortLabel}标签或片段，Enter 添加…`"
              :readonly="locked"
              :ref="element => { if (element) snippetFields.set(side, element as HTMLInputElement); else snippetFields.delete(side); }"
            />
            <button type="submit" class="pie-tonal pie-lane-pill-btn" :disabled="locked || !snippets[side].trim()">添加</button>
            <button v-if="lane.runs.length" type="button" class="pie-quiet pie-lane-pill-btn" @click="hideAppend(side)">取消</button>
          </form>
        </div>
      </section>
    </div>
  </article>
</template>

<style scoped>
.pie-group-stage {
  display: grid;
  gap: var(--pie-space-3);
  min-inline-size: 0;
}

.pie-narrow-side-toggle {
  display: none;
}

@container prompt-editor (max-width: 30rem) {
  .pie-narrow-side-toggle {
    display: block;
  }
}

.pie-lanes {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--pie-space-3);
  align-items: start;
}

@container prompt-editor (min-width: 44rem) {
  .pie-lanes {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

.pie-lane {
  display: grid;
  gap: var(--pie-space-3);
  padding: var(--pie-space-3);
  min-inline-size: 0;
}

.pie-lane.pie-lane-disabled {
  opacity: 0.62;
}

.pie-lane.pie-lane-drop-target {
  border-color: var(--pie-accent-fill);
  background: color-mix(in srgb, var(--pie-accent-surface) 38%, var(--pie-surface));
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--pie-accent-surface) 75%, transparent);
}

.pie-lane-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--pie-space-2);
  flex-wrap: wrap;
}

.pie-lane-title-wrap {
  display: flex;
  align-items: center;
  gap: 0.4375rem;
  min-inline-size: 0;
}

.pie-lane-title-wrap h3 {
  font-size: var(--pie-text-base);
  font-weight: 600;
  white-space: nowrap;
}

.pie-lane-dot {
  inline-size: 0.5rem;
  block-size: 0.5rem;
  border-radius: 50%;
  flex: none;
}

.pie-lane-dot.is-pos {
  background: var(--pie-positive-dot);
  box-shadow: 0 0 0 3px var(--pie-positive-surface);
}

.pie-lane-dot.is-neg {
  background: var(--pie-negative-dot);
  box-shadow: 0 0 0 3px var(--pie-negative-surface);
}

.pie-lane-header-actions {
  display: flex;
  align-items: center;
  gap: 0.25rem;
}

button.pie-lane-pill-btn {
  min-block-size: var(--pie-control-h-sm);
  padding-inline: 0.625rem;
  font-size: var(--pie-text-xs);
  border-radius: var(--pie-radius-pill);
}

button.pie-lane-icon-btn {
  min-block-size: var(--pie-control-h-sm);
  min-inline-size: var(--pie-control-h-sm);
  padding: 0;
}

.pie-lane-run-picker {
  display: grid;
  gap: 0.25rem;
  padding: 0.375rem 0.5rem;
  font-size: var(--pie-text-xs);
  color: var(--pie-text-secondary);
}

.pie-lane-run-picker select {
  min-block-size: 1.875rem;
  font-size: var(--pie-text-xs);
}

.pie-popover-divider {
  block-size: 1px;
  margin-block: 0.25rem;
  background: var(--pie-border);
}

.pie-lane-body {
  display: grid;
  gap: var(--pie-space-3);
  min-inline-size: 0;
}

.pie-run {
  display: grid;
  gap: var(--pie-space-2);
  min-inline-size: 0;
}

.pie-run-label {
  display: flex;
  align-items: center;
  gap: 0.375rem;
}

.pie-raw-textarea {
  min-block-size: 8.5rem;
  font-size: var(--pie-text-base);
  line-height: 1.65;
  padding: 0.6875rem 0.75rem;
  background: var(--pie-well);
}

.pie-token-cloud {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4375rem;
  list-style: none;
  padding: 0;
  margin: 0;
}

.pie-append-bar {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  align-items: center;
  gap: var(--pie-space-2);
}

.pie-append-bar input {
  min-block-size: var(--pie-control-h-sm);
  font-size: var(--pie-text-sm);
  padding-block: 0.3125rem;
}

/* Split Preview Inset */
.group-split {
  display: grid;
  gap: var(--pie-space-2);
  padding: var(--pie-space-3);
  border-radius: var(--pie-radius-sm);
  background: var(--pie-well);
  border: 1px solid var(--pie-border);
}

.group-split-header,
.group-split-tools,
.group-split-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.375rem;
}

.group-split-header {
  justify-content: space-between;
}

.group-split-header h4 {
  font-size: var(--pie-text-sm);
  font-weight: 600;
}

.pie-check-inline {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  font-size: var(--pie-text-xs);
  color: var(--pie-text-secondary);
  cursor: pointer;
}

button.pie-sep-pill {
  min-block-size: 1.75rem;
  padding: 0.125rem 0.5625rem;
  border-radius: var(--pie-radius-pill);
  font-size: var(--pie-text-xs);
}

button.pie-sep-pill[aria-pressed="true"] {
  background: var(--pie-accent-surface);
  border-color: var(--pie-accent-border);
  color: var(--pie-accent-text);
  font-weight: 600;
}

.group-split-hint {
  font-size: var(--pie-text-xs);
  color: var(--pie-text-secondary);
}

.group-split-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3125rem;
  list-style: none;
  padding: var(--pie-space-2);
  margin: 0;
  max-block-size: 11rem;
  overflow: auto;
  border-radius: var(--pie-radius-xs);
  background: var(--pie-surface);
  border: 1px solid var(--pie-border);
}

.group-split-chips li {
  padding: 0.1875rem 0.5rem;
  border-radius: var(--pie-radius-xs);
  background: var(--pie-well);
  border: 1px solid var(--pie-border);
  font-size: var(--pie-text-xs);
  overflow-wrap: anywhere;
}

.group-split-footer {
  justify-content: end;
  padding-block-start: var(--pie-space-2);
  border-block-start: 1px solid var(--pie-border);
}
</style>
