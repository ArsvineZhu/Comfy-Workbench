<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import type { InsertTarget } from "../../../../contracts/document";
import type { ModelCandidate, ModelDetails, ModelKind, ModelPage } from "../../../../contracts/integrations";
import ActionMenu from "../../ui/ActionMenu.vue";
import Icon from "../../ui/Icon.vue";
import SegmentedControl from "../../ui/SegmentedControl.vue";
import { getModelDetails, listModels, probeLoraManager } from "../loraManager/loraManagerClient";
import type { IntegrationActions } from "../useIntegrations";

const props = defineProps<{ actions: IntegrationActions; insertTarget: InsertTarget | null }>();
const emit = defineEmits<{ showPrompt: [] }>();

const kind = ref<ModelKind>("lora");
const query = ref("");
const baseModel = ref("");
const page = shallowRef<ModelPage>();
const selected = shallowRef<ModelCandidate>();
const details = shallowRef<ModelDetails>();
const words = ref<string[]>([]);
const destination = ref("");
const weightDrafts = ref<Record<string, number | "">>({});
const message = ref("");
const inserted = ref(false);
const missing = ref(false);
const loading = ref(false);
const loadingDetails = ref(false);

let listRequest: AbortController | undefined;
let detailRequest: AbortController | undefined;

const targets = computed(() => props.actions.targets());
const modelTargets = computed(() => targets.value.filter((target) => target.role === kind.value));
const weightBindings: Record<string, string[]> = {
  characterLora: ["characterStrength"],
  styleLora: ["styleStrength"],
  washLora: ["washStrengthModel", "washStrengthClip"],
};
const weightTargets = computed(() => {
  const keys = weightBindings[destination.value] ?? [];
  return targets.value.filter((target) => target.role === "weight" && keys.includes(target.key));
});
const triggerWordList = computed(() => Array.from(new Set(details.value?.triggerWords ?? selected.value?.triggerWords ?? [])));

async function models(number = 1) {
  listRequest?.abort();
  listRequest = new AbortController();
  const signal = listRequest.signal;
  loading.value = true;
  message.value = "";
  inserted.value = false;
  const status = await probeLoraManager(signal, kind.value);
  if (signal.aborted) return;
  if (status.state !== "ready") {
    loading.value = false;
    missing.value = status.state === "not_installed";
    message.value = status.error?.message ?? "";
    return;
  }
  const result = await listModels({ kind: kind.value, page: number, pageSize: 40, query: query.value, baseModel: baseModel.value }, signal);
  if (signal.aborted) return;
  loading.value = false;
  if (result.ok) {
    page.value = result.data;
    missing.value = false;
  } else {
    missing.value = result.error.code === "PROVIDER_NOT_INSTALLED";
    if (!missing.value) message.value = result.error.message;
  }
}

async function select(item: ModelCandidate) {
  detailRequest?.abort();
  detailRequest = new AbortController();
  const signal = detailRequest.signal;
  selected.value = item;
  details.value = undefined;
  destination.value = "";
  words.value = [];
  message.value = "";
  inserted.value = false;
  loadingDetails.value = true;
  const result = await getModelDetails(item, signal);
  if (signal.aborted) return;
  loadingDetails.value = false;
  if (result.ok) details.value = result.data;
  else message.value = result.error.message;
}

function toggleTrigger(word: string) {
  if (words.value.includes(word)) words.value = words.value.filter((item) => item !== word);
  else words.value = [...words.value, word];
}

function insert() {
  if (!selected.value || !words.value.length) return;
  const result = props.actions.triggers(props.insertTarget, selected.value, words.value);
  inserted.value = result.ok;
  message.value = result.ok ? "已插入触发词。" : result.error.message;
}

function apply() {
  const model = selected.value;
  const target = modelTargets.value.find(({ key }) => key === destination.value)?.target;
  if (!model || !target) return;
  const weights = weightTargets.value.flatMap(({ key, target }) => {
    const value = weightDrafts.value[key];
    return typeof value === "number" ? [{ target, value }] : [];
  });
  const result = props.actions.model({ model, target, insertTarget: props.insertTarget, words: words.value, weights });
  inserted.value = result.ok && words.value.length > 0;
  message.value = result.ok ? "已应用模型与所选内容。" : result.error.message;
}

watch(kind, () => {
  detailRequest?.abort();
  selected.value = undefined;
  page.value = undefined;
  void models();
});
watch(destination, () => { weightDrafts.value = {}; });
void models();
onBeforeUnmount(() => { detailRequest?.abort(); listRequest?.abort(); });
</script>

<template>
  <div class="pi-integration-stack" data-ax-region="model-picker">
    <div v-if="missing" class="pie-card pi-missing-card">
      <strong>未检测到 LoRA Manager 插件</strong>
      <p>
        请将 <a href="https://github.com/willmiao/ComfyUI-Lora-Manager" target="_blank" rel="noreferrer">ComfyUI LoRA Manager</a>
        安装到 <code>custom_nodes</code> 后重启 ComfyUI。
      </p>
    </div>

    <template v-else>
      <form class="pi-integration-stack" @submit.prevent="models()">
        <div class="pi-search-form">
          <label class="pi-search-input-wrap">
            <Icon name="search" :size="15" class="pi-search-icon" />
            <input v-model="query" type="search" aria-label="查找模型" placeholder="查找模型名称或路径…" enterkeyhint="search" />
          </label>
          <button class="pie-tonal" type="submit" :disabled="loading">搜索</button>
        </div>

        <div class="pi-gallery-bar">
          <SegmentedControl
            :model-value="kind"
            size="sm"
            role-mode="group"
            label="模型类型"
            :options="[
              { id: 'lora', label: 'LoRA' },
              { id: 'checkpoint', label: 'Checkpoint' },
            ]"
            @update:model-value="val => kind = val as ModelKind"
          />
          <ActionMenu label="模型家族" icon="sliders" compact align="end">
            <div class="pi-popover-form">
              <label class="pi-integration-field">
                <span>模型家族（如 SDXL / Illustrious）</span>
                <input v-model="baseModel" type="text" placeholder="留空表示全部" />
              </label>
            </div>
          </ActionMenu>
        </div>
      </form>

      <p v-if="loading" class="pi-muted-note" role="status">正在加载模型…</p>
      <p v-else-if="page && !page.items.length" class="pi-empty-hint">没有匹配的模型。</p>

      <ul v-if="page?.items.length" class="pi-model-list" role="list">
        <li v-for="item in page.items" :key="item.id">
          <button class="pi-model-option" type="button" :aria-pressed="selected?.id === item.id" @click="select(item)">
            <img v-if="item.previewUrl" :src="item.previewUrl" alt="" loading="lazy" />
            <span v-else class="pi-model-placeholder"><Icon name="layers" :size="18" /></span>
            <span class="pi-model-info">
              <strong>{{ item.name }}</strong>
              <small>{{ item.relativePath }}<template v-if="item.baseModel"> · {{ item.baseModel }}</template></small>
            </span>
          </button>
        </li>
      </ul>

      <div v-if="page && page.totalPages > 1" class="pi-pagination">
        <button type="button" class="pie-quiet pi-compact-btn" :disabled="loading || page.page <= 1" @click="models(page.page - 1)">上一页</button>
        <span class="pie-num pi-muted-note">{{ page.page }} / {{ page.totalPages }}</span>
        <button type="button" class="pie-quiet pi-compact-btn" :disabled="loading || page.page >= page.totalPages" @click="models(page.page + 1)">下一页</button>
      </div>

      <section v-if="selected" class="pie-card pi-inspector-card" aria-label="所选模型">
        <header class="pi-inspector-head">
          <h3>{{ selected.name }}</h3>
          <span v-if="selected.baseModel" class="pie-badge">{{ selected.baseModel }}</span>
        </header>

        <p v-if="loadingDetails" class="pi-muted-note" role="status">正在读取模型说明…</p>
        <p v-else-if="details?.description" class="pi-model-description">{{ details.description }}</p>

        <fieldset v-if="triggerWordList.length" class="pi-model-triggers">
          <legend>触发词（点击选择）</legend>
          <div class="pi-trigger-pills">
            <button
              v-for="word in triggerWordList"
              :key="word"
              type="button"
              class="pi-filter-pill pie-mono"
              :aria-pressed="words.includes(word)"
              @click="toggleTrigger(word)"
            >
              {{ word }}
            </button>
          </div>
          <div v-if="words.length" class="pie-card pi-selection-dock">
            <div class="pi-insertion-target"><slot name="target" /></div>
            <button class="pie-tonal pi-compact-btn" type="button" :disabled="!insertTarget" @click="insert">
              <Icon name="plus" :size="13" /> 仅插入触发词 ({{ words.length }})
            </button>
          </div>
        </fieldset>

        <label class="pi-integration-field">
          <span>应用到工作流加载器</span>
          <select v-model="destination" :disabled="!modelTargets.length">
            <option value="" disabled>{{ modelTargets.length ? "选择加载器槽位" : "工作流未绑定此类模型输入" }}</option>
            <option v-for="target in modelTargets" :key="target.key" :value="target.key">{{ target.label }}</option>
          </select>
        </label>

        <label v-for="target in weightTargets" :key="target.key" class="pi-integration-field">
          <span>{{ target.label }}</span>
          <input
            v-model.number="weightDrafts[target.key]"
            class="pie-num"
            type="number"
            step="any"
            :placeholder="`保留当前值 ${props.actions.readWeight(target.target) ?? ''}`"
          />
        </label>

        <div class="pi-inline-actions">
          <button
            class="pie-primary"
            type="button"
            :disabled="!destination || (words.length > 0 && !insertTarget)"
            @click="apply"
          >
            {{ words.length ? "应用模型与触发词" : "应用模型" }}
          </button>
        </div>
      </section>
    </template>

    <div v-if="message" class="pie-card pi-feedback-card">
      <p class="pi-feedback-text" role="status">{{ message }}</p>
      <button v-if="inserted" class="pie-tonal pi-compact-btn" type="button" @click="emit('showPrompt')">查看提示词</button>
    </div>
  </div>
</template>
