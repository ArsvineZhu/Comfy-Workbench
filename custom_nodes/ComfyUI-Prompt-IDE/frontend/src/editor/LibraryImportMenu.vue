<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { DocumentStore, FrozenPromptDocument } from "../document/types";
import { loadYamlPrompt } from "../document/yamlPrompt";
import { libraryClient } from "../library/client";
import ActionMenu from "../ui/ActionMenu.vue";

const props = defineProps<{
  store: DocumentStore;
  hasYamlPreview: boolean;
}>();

const emit = defineEmits<{
  "preview-yaml": [freeze: FrozenPromptDocument];
  imported: [message: string];
  error: [message: string];
}>();

const importFile = ref<File | null>(null);
const importInput = ref<HTMLInputElement>();
const importBusy = ref(false);
const collision = ref<"copy" | "skip">("copy");
const yamlFile = computed(() => /\.ya?ml$/i.test(importFile.value?.name ?? ""));

watch(() => props.store, () => {
  importFile.value = null;
  if (importInput.value) importInput.value.value = "";
});

async function importBundle() {
  const file = importFile.value;
  if (!file || importBusy.value) return;
  const isYaml = yamlFile.value;
  const store = props.store;
  const current = () => store === props.store && importFile.value === file;
  importBusy.value = true;
  try {
    const text = await file.text();
    if (!current()) return;
    if (isYaml) {
      if (current()) emit("preview-yaml", loadYamlPrompt(text, file.name));
      return;
    }
    const result = await libraryClient.importBundle({ bundle: JSON.parse(text), collisions: collision.value });
    if (!result.ok) { emit("error", result.error.message); return; }
    emit("imported", `已导入 ${result.data.imported.length} 项，跳过 ${result.data.skipped.length} 项。`);
  } catch (reason) {
    if (current()) emit("error", isYaml && reason instanceof Error ? reason.message : "无法读取所选的库文件。");
  } finally {
    importBusy.value = false;
  }
}
</script>

<template>
  <ActionMenu label="导入 YAML / 库" icon="upload" compact align="end">
    <form class="pie-import-popover" @submit.prevent="importBundle">
      <label class="pie-field">
        <span>选择 `.yaml` / `.yml` 或 `.json` 库文件</span>
        <input
          ref="importInput"
          type="file"
          accept=".yaml,.yml,.json"
          @change="importFile = ($event.target as HTMLInputElement).files?.[0] ?? null"
        >
      </label>
      <label v-if="importFile && !yamlFile" class="pie-field">
        <span>已有同 ID 记录</span>
        <select v-model="collision">
          <option value="copy">创建副本</option>
          <option value="skip">跳过</option>
        </select>
      </label>
      <button type="submit" class="pie-primary" :disabled="!importFile || importBusy || hasYamlPreview">
        {{ importBusy ? "读取中…" : yamlFile ? "预览 YAML" : "开始导入" }}
      </button>
    </form>
  </ActionMenu>
</template>
