<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import type { ApiError, DocumentStore, InsertTarget } from "../../../../contracts/document";
import { resolveNode } from "../../document/model";
import Icon from "../../ui/Icon.vue";
import SegmentedControl, { type SegmentOption } from "../../ui/SegmentedControl.vue";
import { editResult } from "../applySelection";
import { useIntegrations } from "../useIntegrations";
import GalleryPicker from "./GalleryPicker.vue";
import ModelPicker from "./ModelPicker.vue";
import SemanticSettings from "./SemanticSettings.vue";
import TagDiscoveryPanel from "./TagDiscoveryPanel.vue";
import "./integrations.css";

const props = defineProps<{ store: DocumentStore; insertTarget: InsertTarget | null; focusRequest?: number }>();
const emit = defineEmits<{ result: [error: ApiError]; showPrompt: [] }>();
defineSlots<{ target?(props: { surface: "tags" | "models" }): unknown }>();

type Surface = "tags" | "images" | "models";
const tab = ref<Surface>("tags");
const settingsOpen = ref(false);
const panel = ref<HTMLElement>();
const tagQuery = ref("");
const session = shallowRef(props.store.session);
const actions = computed(() => useIntegrations(props.store));

const surfaceOptions: SegmentOption[] = [
  { id: "tags", label: "词典查词", icon: "tag" },
  { id: "images", label: "图片图库", icon: "image" },
  { id: "models", label: "模型库", icon: "layers" },
];

let unsubscribe: (() => void) | undefined;
watch(() => props.store, (store) => {
  unsubscribe?.();
  session.value = store.session;
  unsubscribe = store.subscribe((value) => { session.value = value; });
  tab.value = "tags";
  settingsOpen.value = false;
  tagQuery.value = "";
}, { immediate: true });

watch(() => props.focusRequest, async (request) => {
  if (!request) return;
  tab.value = "tags";
  settingsOpen.value = false;
  await nextTick();
  panel.value?.querySelector<HTMLInputElement>("[data-tag-search]")?.focus();
}, { immediate: true });

onBeforeUnmount(() => unsubscribe?.());

const group = computed(() => props.insertTarget
  ? resolveNode(session.value.document, { kind: "group", ...props.insertTarget })?.group
  : undefined);

const targetLabel = computed(() => {
  if (!group.value || !props.insertTarget) return "未选择分组";
  return `${group.value.title} · ${props.insertTarget.polarity === "positive" ? "正面" : "负面"}`;
});

function unlockTarget() {
  if (!props.insertTarget || !group.value?.locked) return;
  const { instanceId, groupId } = props.insertTarget;
  const result = editResult(props.store.dispatch({ type: "set-locked", target: { kind: "group", instanceId, groupId }, locked: false }));
  if (!result.ok) emit("result", result.error);
}

function onSelectSurface(next: string) {
  settingsOpen.value = false;
  if (next === "tags" || next === "images" || next === "models") tab.value = next;
}

async function openSemanticSettings() {
  settingsOpen.value = true;
  await nextTick();
  panel.value?.querySelector<HTMLElement>("[data-semantic-settings]")?.focus();
}
</script>

<template>
  <section ref="panel" class="pi-integrations" aria-label="查词与素材">
    <header class="pi-integration-nav">
      <SegmentedControl
        :model-value="tab"
        size="sm"
        label="查词与素材源"
        :options="surfaceOptions"
        @update:model-value="onSelectSurface"
      />
      <button
        class="pie-quiet pie-icon-btn pi-settings-toggle"
        type="button"
        :aria-pressed="settingsOpen"
        :aria-expanded="settingsOpen"
        :aria-label="settingsOpen ? '关闭集成设置' : '集成设置'"
        :title="settingsOpen ? '关闭集成设置' : '集成设置'"
        @click="settingsOpen = !settingsOpen"
      >
        <Icon name="settings" :size="15" />
      </button>
    </header>

    <TagDiscoveryPanel
      v-show="!settingsOpen && tab === 'tags'"
      v-model:query="tagQuery"
      :actions="actions"
      :insert-target="insertTarget"
      @settings="openSemanticSettings"
      @show-prompt="emit('showPrompt')"
    >
      <template #target>
        <slot name="target" surface="tags"><span class="pi-target-pill">{{ targetLabel }}</span></slot>
        <button v-if="group?.locked" class="pie-tonal pi-compact-btn" type="button" @click="unlockTarget">解锁分组</button>
      </template>
    </TagDiscoveryPanel>

    <GalleryPicker v-if="!settingsOpen && tab === 'images'" :actions="actions" :dirty="session.dirty" />

    <ModelPicker
      v-else-if="!settingsOpen && tab === 'models'"
      :actions="actions"
      :insert-target="insertTarget"
      @show-prompt="emit('showPrompt')"
    >
      <template #target>
        <slot name="target" surface="models"><span class="pi-target-pill">{{ targetLabel }}</span></slot>
        <button v-if="group?.locked" class="pie-tonal pi-compact-btn" type="button" @click="unlockTarget">解锁分组</button>
      </template>
    </ModelPicker>

    <SemanticSettings v-if="settingsOpen" @close="settingsOpen = false" />
  </section>
</template>
