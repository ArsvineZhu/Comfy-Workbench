<script setup lang="ts">
import { blockDisplayLabel, effectiveContent } from "../document/model";
import type { NodeLocator, Polarity, PromptBlock, PromptGroup } from "../document/types";
import ActionMenu from "../ui/ActionMenu.vue";
import { laneLabel } from "./laneHelpers";

const props = defineProps<{
  blocks: PromptBlock[];
  activeBlock: PromptBlock;
  activeGroup: PromptGroup;
  side: Polarity;
  hasMultipleDestinations: boolean;
}>();

const emit = defineEmits<{ select: [target: NodeLocator] }>();

function selectGroup(value: string) {
  const [instanceId, groupId] = value.split("/");
  if (instanceId && groupId) emit("select", { kind: "lane", instanceId, groupId, polarity: props.side });
}

function selectPolarity(value: string) {
  if (value === "positive" || value === "negative") {
    emit("select", { kind: "lane", instanceId: props.activeBlock.id, groupId: props.activeGroup.id, polarity: value });
  }
}
</script>

<template>
  <ActionMenu
    :label="`插入到 ${activeGroup.title} · ${laneLabel(side)}`"
    icon="locate"
    tonal
    compact
    align="start"
  >
    <div class="pie-target-popover">
      <label v-if="hasMultipleDestinations" class="pie-field">
        <span>目标分组</span>
        <select :value="`${activeBlock.id}/${activeGroup.id}`" @change="selectGroup(($event.target as HTMLSelectElement).value)">
          <optgroup v-for="block in blocks" :key="block.id" :label="blockDisplayLabel(block)">
            <option v-for="group in effectiveContent(block).groups" :key="group.id" :value="`${block.id}/${group.id}`">{{ group.title }}</option>
          </optgroup>
        </select>
      </label>
      <label class="pie-field">
        <span>插入方向</span>
        <select :value="side" @change="selectPolarity(($event.target as HTMLSelectElement).value)">
          <option value="positive">正面提示词</option>
          <option value="negative">负面提示词</option>
        </select>
      </label>
    </div>
  </ActionMenu>
</template>
