<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { resolveGroupGuide } from "../document/groupCatalog";
import type { EditCommand, InsertTarget, LosslessPartition, NodeLocator, Polarity, PromptGroup, PromptRun, TextRange } from "../document/types";
import ActionMenu, { type ActionMenuItem } from "../ui/ActionMenu.vue";
import Icon from "../ui/Icon.vue";
import SegmentedControl from "../ui/SegmentedControl.vue";
import { buildLaneAppendTarget, lanePlaceholder, laneStats } from "./laneHelpers";
import RawFragmentEditor from "./RawFragmentEditor.vue";
import RawRunSplitPreview from "./RawRunSplitPreview.vue";
import { activeTokenDrag, activeTokenDrop, computeLaneAppendTarget, endTokenDrag, setTokenDrop } from "./tokenDrag";
import TokenItem from "./TokenItem.vue";

const props = defineProps<{
  group: PromptGroup;
  instanceId: string;
  inheritedLock: boolean;
  inheritedRedacted?: boolean;
  asset: boolean;
  working: boolean;
  destinations: { label: string; target: InsertTarget }[];
}>();

const emit = defineEmits<{
  command: [command: EditCommand, coalesceKey?: string];
  select: [target: NodeLocator];
}>();

const groupAddress = computed(() => ({ kind: "group", instanceId: props.instanceId, groupId: props.group.id } as const));
const groupGuide = computed(() => resolveGroupGuide(props.group));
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
const splittingRunId = ref<string | null>(null);
const currentRange = ref<TextRange | null>(null);

const lanes = computed(() => directions.map(({ side, label, shortLabel }) => {
  const lane = props.group.lanes[side];
  const optionRun = lane.runs.find((run) => run.id === activeRuns.value[side]) ?? lane.runs[0];
  const { tokenCount, charCount } = laneStats(lane);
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
      label: splittingRunId.value === optionRun.id ? "关闭拆分预览" : "拆分为词条",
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
      {
        id: "toggle-redact-run",
        label: optionRun.redacted ? "取消保密片段" : "设为保密片段",
        icon: "shield",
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
      if (optionRun) toggleSplit(optionRun);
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
    case "toggle-redact-run":
      if (optionRun) emit("command", { type: "set-redacted", target: runAddress(side, optionRun), redacted: !optionRun.redacted });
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
  const target = buildLaneAppendTarget(props.instanceId, props.group.id, polarity, props.group.lanes[polarity]);
  emit("command", { type: "insert-items", target, items: [{ raw: snippets.value[polarity] }] });
  snippets.value[polarity] = "";
  appending.value[polarity] = false;
}

function rawChange(raw: string, kind: "typing" | "boundary", typingGroup: number, polarity: Polarity, run: PromptRun) {
  if (splittingRunId.value === run.id) currentRange.value = null;
  const target = { ...runAddress(polarity, run), kind: "opaque-run" as const };
  emit("command", { type: "edit-raw", target, raw }, kind === "typing" ? `${run.id}/${typingGroup}` : undefined);
}

function toggleSplit(run: PromptRun) {
  splittingRunId.value = splittingRunId.value === run.id ? null : run.id;
  currentRange.value = null;
}

function applySplit(polarity: Polarity, run: PromptRun, partition: LosslessPartition) {
  emit("command", { type: "split-raw-run", target: runAddress(polarity, run), partition });
  splittingRunId.value = null;
}
</script>

<template>
  <article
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
            <span class="pie-dot pie-lane-dot" :class="side === 'positive' ? 'pie-dot-pos' : 'pie-dot-neg'" aria-hidden="true" />
            <h3 :title="groupGuide ? `${shortLabel}建议：${side === 'positive' ? groupGuide.positiveHint : groupGuide.negativeHint}` : undefined">{{ label }}</h3>
            <span class="pie-badge pie-num">
              {{ tokenCount ? `${tokenCount} 词` : `${charCount} 字` }}
            </span>
            <span v-if="!lane.enabled" class="pie-badge">已禁用</span>
          </div>

          <div class="pie-lane-header-actions">
            <button
              v-if="optionRun?.kind === 'opaque' && optionRun.raw.trim() && !locked && !optionRun.locked"
              type="button"
              class="pie-tonal pie-compact-btn pie-lane-pill-btn"
              :aria-expanded="splittingRunId === optionRun.id"
              @click="toggleSplit(optionRun)"
            >
              <Icon name="split" :size="13" />
              <span>{{ splittingRunId === optionRun.id ? "收起拆分" : "拆分为词条" }}</span>
            </button>
            <button
              v-if="lane.runs.length && !locked"
              type="button"
              class="pie-quiet pie-icon-btn pie-compact-btn"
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
            <div v-if="lane.runs.length > 1 || !run.enabled || run.locked || run.redacted" class="pie-run-label">
              <span v-if="lane.runs.length > 1" class="pie-badge">{{ run.kind === "opaque" ? "原文" : "词条" }} {{ index + 1 }}</span>
              <span v-if="!run.enabled" class="pie-badge">已禁用</span>
              <span v-if="run.locked" class="pie-badge"><Icon name="lock" :size="11" /> 已锁定</span>
              <span v-if="run.redacted" class="pie-badge pie-badge-warning"><Icon name="shield" :size="11" /> 保密</span>
            </div>

            <template v-if="run.kind === 'opaque'">
              <RawFragmentEditor
                class="pie-raw-textarea pie-mono"
                :raw="run.raw"
                :label="`${group.title} · ${label}${lane.runs.length > 1 ? ` ${index + 1}` : ''}`"
                :locked="locked || run.locked"
                @focus="focusRun(side, run)"
                @raw-change="(raw, kind, typingGroup) => rawChange(raw, kind, typingGroup, side, run)"
                @selection-change="range => { if (splittingRunId === run.id) currentRange = range; }"
              />

              <RawRunSplitPreview
                v-if="splittingRunId === run.id"
                :run="run"
                :selected-range="currentRange"
                @split="applySplit(side, run, $event)"
                @close="splittingRunId = null"
                @clear-selection="currentRange = null"
              />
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
                :inherited-redacted="Boolean(inheritedRedacted || group.redacted || run.redacted)"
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
              :placeholder="lanePlaceholder(side, groupGuide)"
              :readonly="locked"
              :ref="element => { if (element) snippetFields.set(side, element as HTMLInputElement); else snippetFields.delete(side); }"
            />
            <button type="submit" class="pie-tonal pie-compact-btn pie-lane-pill-btn" :disabled="locked || !snippets[side].trim()">添加</button>
            <button v-if="lane.runs.length" type="button" class="pie-quiet pie-compact-btn pie-lane-pill-btn" @click="hideAppend(side)">取消</button>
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
}

.pie-lane-dot.pie-dot-pos {
  box-shadow: 0 0 0 3px var(--pie-positive-surface);
}

.pie-lane-dot.pie-dot-neg {
  box-shadow: 0 0 0 3px var(--pie-negative-surface);
}

.pie-lane-header-actions {
  display: flex;
  align-items: center;
  gap: 0.25rem;
}

button.pie-lane-pill-btn {
  border-radius: var(--pie-radius-pill);
  padding-inline: 0.625rem;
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
</style>
