<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import type { DocumentStore } from "../../../../contracts/document";
import type { ExternalGeneration, ImageCandidate, ImagePage, ImageQuery, PromptPairCandidate } from "../../../../contracts/integrations";
import ActionMenu from "../../ui/ActionMenu.vue";
import Icon from "../../ui/Icon.vue";
import SegmentedControl from "../../ui/SegmentedControl.vue";
import { generationTextSources } from "../majoor/generationMetadata";
import { customRoots, getGeneration, listImages, probeMajoor } from "../majoor/majoorClient";
import type { IntegrationActions } from "../useIntegrations";

const props = defineProps<{ actions: IntegrationActions; dirty: boolean }>();
const emit = defineEmits<{ openStore: [store: DocumentStore] }>();

const query = ref("");
const scope = ref<ImageQuery["scope"]>("output");
const sort = ref<ImageQuery["sort"]>("mtime_desc");
const rootId = ref("");
const subfolder = ref("");
const roots = shallowRef<Array<{ id: string; label: string }>>([]);
const page = shallowRef<ImagePage>();
const image = shallowRef<ImageCandidate>();
const generation = shallowRef<ExternalGeneration>();
const selectedPair = ref(0);
const positiveSource = ref(-1);
const negativeSource = ref(-1);
const destination = ref("");
const message = ref("");
const loading = ref(false);
const missing = ref(false);
const busy = ref("");
const confirmingLoadWorkflow = ref(false);

const targets = computed(() => props.actions.targets().filter((target) => target.role === "reference"));
const sources = computed(() => generation.value ? generationTextSources(generation.value) : { positive: [], negative: [] });
const pair = computed<PromptPairCandidate | undefined>(() => selectedPair.value >= 0
  ? generation.value?.promptPairs[selectedPair.value]
  : positiveSource.value >= 0 || negativeSource.value >= 0
    ? {
      label: "手动选择的片段",
      positive: sources.value.positive[positiveSource.value] ?? "",
      negative: sources.value.negative[negativeSource.value] ?? "",
    }
    : undefined);

const lifetime = new AbortController();
let listRequest: AbortController | undefined;
let detailRequest: AbortController | undefined;

async function images(offset = 0) {
  if (missing.value || (scope.value === "custom" && !rootId.value)) {
    page.value = undefined;
    return;
  }
  listRequest?.abort();
  listRequest = new AbortController();
  const signal = listRequest.signal;
  loading.value = true;
  message.value = "";
  const result = await listImages({
    query: query.value,
    scope: scope.value,
    customRootId: rootId.value || undefined,
    subfolder: subfolder.value || undefined,
    sort: sort.value,
    limit: 60,
    offset,
  }, signal);
  if (!signal.aborted) {
    loading.value = false;
    if (result.ok) page.value = result.data;
    else message.value = result.error.message;
  }
}

function select(item: ImageCandidate) {
  if (busy.value) return;
  detailRequest?.abort();
  image.value = item;
  generation.value = undefined;
  destination.value = "";
  selectedPair.value = 0;
  positiveSource.value = negativeSource.value = -1;
  confirmingLoadWorkflow.value = false;
  message.value = "";
}

async function history() {
  const current = image.value;
  if (!current) return;
  detailRequest?.abort();
  detailRequest = new AbortController();
  const signal = detailRequest.signal;
  busy.value = "读取图片生成历史…";
  message.value = "";
  const result = await getGeneration(current, signal);
  if (signal.aborted || current !== image.value) return;
  busy.value = "";
  if (!result.ok) {
    message.value = result.error.message;
    return;
  }
  generation.value = result.data;
  selectedPair.value = result.data.promptPairs.length ? 0 : -1;
}

async function reference() {
  const target = targets.value.find(({ key }) => key === destination.value)?.target;
  if (!image.value || !target) return;
  busy.value = "暂存参考图…";
  const result = await props.actions.reference(image.value, target, lifetime.signal);
  if (lifetime.signal.aborted) return;
  busy.value = "";
  message.value = result.ok ? `已应用 ${result.data.filename}。` : result.error.message;
}

function restore(asNew: boolean) {
  const result = props.actions.restore(generation.value?.promptIdeSnapshot, asNew);
  if (!result.ok) message.value = result.error.message;
  else if (result.data) emit("openStore", result.data);
  else message.value = "已恢复图片中的作品快照。";
}

function importText() {
  if (!pair.value || !image.value) return;
  const result = props.actions.importText(pair.value, image.value);
  message.value = result.ok ? "已导入正负提示词片段。" : result.error.message;
}

async function loadGraph(confirmed = false) {
  if (!generation.value?.workflow) return;
  if (props.dirty && !confirmed) {
    confirmingLoadWorkflow.value = true;
    return;
  }
  confirmingLoadWorkflow.value = false;
  const result = await props.actions.loadWorkflow(generation.value.workflow);
  if (!result.ok) message.value = result.error.message;
}

async function initialize() {
  const status = await probeMajoor(lifetime.signal);
  if (lifetime.signal.aborted) return;
  missing.value = status.state === "not_installed";
  if (status.error) message.value = status.error.message;
  if (status.state === "ready") void images();
}

watch(scope, async (value) => {
  if (value !== "custom") {
    rootId.value = "";
    void images();
    return;
  }
  page.value = undefined;
  const result = await customRoots(lifetime.signal);
  if (lifetime.signal.aborted || scope.value !== "custom") return;
  if (result.ok) roots.value = result.data;
  else message.value = result.error.message;
});

watch([rootId, sort], () => { void images(); });
void initialize();
onBeforeUnmount(() => { lifetime.abort(); detailRequest?.abort(); listRequest?.abort(); });
</script>

<template>
  <div class="pi-integration-stack" data-ax-region="gallery-picker">
    <div v-if="missing" class="pie-card pi-missing-card">
      <strong>未检测到 Majoor 图库插件</strong>
      <p>
        请将 <a href="https://github.com/MajoorWaldi/ComfyUI-Majoor-AssetsManager" target="_blank" rel="noreferrer">Majoor Assets Manager</a>
        安装到 <code>custom_nodes</code> 后重启 ComfyUI。
      </p>
    </div>

    <template v-else>
      <form class="pi-integration-stack" @submit.prevent="images()">
        <div class="pi-search-form">
          <label class="pi-search-input-wrap">
            <Icon name="search" :size="15" class="pi-search-icon" />
            <input v-model="query" type="search" aria-label="查找图片" placeholder="搜索图片名称或标签…" enterkeyhint="search" />
          </label>
          <button class="pie-tonal" type="submit" :disabled="loading || (scope === 'custom' && !rootId)">搜索</button>
        </div>

        <div class="pi-gallery-bar">
          <SegmentedControl
            :model-value="scope"
            size="sm"
            role-mode="group"
            label="图片目录"
            :options="[
              { id: 'output', label: '输出' },
              { id: 'input', label: '输入' },
              { id: 'custom', label: '自定义' },
            ]"
            @update:model-value="val => scope = val as ImageQuery['scope']"
          />

          <ActionMenu label="排序与目录" icon="sliders" compact align="end">
            <div class="pi-popover-form">
              <label class="pi-integration-field">
                <span>排序方式</span>
                <select v-model="sort">
                  <option value="mtime_desc">最新生成</option>
                  <option value="mtime_asc">最早</option>
                  <option value="name_asc">名称</option>
                  <option value="rating_desc">评分</option>
                </select>
              </label>
              <label class="pi-integration-field">
                <span>子目录路径</span>
                <input v-model="subfolder" type="text" placeholder="可选子目录" />
              </label>
            </div>
          </ActionMenu>
        </div>

        <label v-if="scope === 'custom'" class="pi-integration-field">
          <span>素材根目录</span>
          <select v-model="rootId">
            <option value="" disabled>选择已注册的目录</option>
            <option v-for="root in roots" :key="root.id" :value="root.id">{{ root.label }}</option>
          </select>
        </label>
      </form>

      <p v-if="loading" class="pi-muted-note" role="status">正在加载图片…</p>
      <p v-else-if="page && !page.items.length" class="pi-empty-hint">没有匹配的图片。</p>

      <ul v-if="page?.items.length" class="pi-gallery" role="list">
        <li v-for="item in page.items" :key="item.filepath ?? item.previewUrl">
          <button
            type="button"
            class="pi-gallery-card"
            :aria-pressed="image?.previewUrl === item.previewUrl"
            @click="select(item)"
          >
            <img :src="item.thumbnailUrl" alt="" loading="lazy" />
            <span>{{ item.name }}</span>
          </button>
        </li>
      </ul>

      <div v-if="page && (page.offset > 0 || page.nextOffset !== null)" class="pi-pagination">
        <button type="button" class="pie-quiet pi-compact-btn" :disabled="loading || page.offset === 0" @click="images(Math.max(0, page.offset - page.limit))">
          上一页
        </button>
        <span class="pie-num pi-muted-note">{{ page.offset + 1 }}–{{ page.offset + page.items.length }} / {{ page.total }}</span>
        <button type="button" class="pie-quiet pi-compact-btn" :disabled="loading || page.nextOffset === null" @click="images(page.nextOffset ?? 0)">
          下一页
        </button>
      </div>

      <section v-if="image" class="pie-card pi-inspector-card" aria-label="所选图片">
        <a :href="image.previewUrl" target="_blank" rel="noreferrer" class="pi-preview-link">
          <img class="pi-gallery-preview" :src="image.previewUrl" :alt="image.name" />
        </a>

        <div class="pi-inline-actions">
          <label class="pi-integration-field pi-grow">
            <span>参考图应用到</span>
            <select v-model="destination" :disabled="!targets.length">
              <option value="" disabled>{{ targets.length ? "选择输入槽位" : "工作流未绑定参考图输入" }}</option>
              <option v-for="target in targets" :key="target.key" :value="target.key">{{ target.label }}</option>
            </select>
          </label>
          <button type="button" class="pie-primary" :disabled="!destination || Boolean(busy)" @click="reference">应用参考图</button>
          <button type="button" class="pie-tonal" :disabled="Boolean(busy)" @click="history">读取元数据</button>
        </div>

        <p v-if="busy" class="pi-muted-note" role="status">{{ busy }}</p>

        <template v-if="generation">
          <div v-if="generation.promptIdeSnapshot" class="pi-inline-actions">
            <button type="button" class="pie-primary" @click="restore(false)">恢复到当前作品</button>
            <button type="button" class="pie-tonal" @click="restore(true)">另存为新作品</button>
          </div>

          <label v-if="generation.promptPairs.length || sources.positive.length || sources.negative.length" class="pi-integration-field">
            <span>提示词来源</span>
            <select v-model="selectedPair">
              <option v-for="(item, index) in generation.promptPairs" :key="index" :value="index">{{ item.label }}</option>
              <option v-if="sources.positive.length || sources.negative.length" :value="-1">分别选择正负片段</option>
            </select>
          </label>

          <div v-if="selectedPair === -1" class="pi-inline-actions">
            <label v-if="sources.positive.length" class="pi-integration-field pi-grow">
              <span>正向片段</span>
              <select v-model="positiveSource">
                <option :value="-1">留空</option>
                <option v-for="(value, index) in sources.positive" :key="index" :value="index">{{ value.slice(0, 64) }}</option>
              </select>
            </label>
            <label v-if="sources.negative.length" class="pi-integration-field pi-grow">
              <span>负向片段</span>
              <select v-model="negativeSource">
                <option :value="-1">留空</option>
                <option v-for="(value, index) in sources.negative" :key="index" :value="index">{{ value.slice(0, 64) }}</option>
              </select>
            </label>
          </div>

          <template v-if="pair">
            <label class="pi-integration-field">
              <span>正面预览</span>
              <textarea class="pie-mono" :value="pair.positive" readonly />
            </label>
            <label class="pi-integration-field">
              <span>负面预览</span>
              <textarea class="pie-mono" :value="pair.negative" readonly />
            </label>
            <button type="button" class="pie-tonal" @click="importText">导入为提示词片段</button>
          </template>

          <div v-if="generation.workflow" class="pi-workflow-load">
            <div v-if="confirmingLoadWorkflow" class="pi-confirm-inline" role="alert">
              <span>当前作品有未保存编辑，确认载入图片中的完整工作流？</span>
              <div class="pi-inline-actions">
                <button type="button" class="pie-quiet pi-compact-btn" @click="confirmingLoadWorkflow = false">取消</button>
                <button type="button" class="pie-primary pi-compact-btn" @click="loadGraph(true)">确认载入</button>
              </div>
            </div>
            <button v-else type="button" class="pie-quiet" @click="loadGraph(false)">
              <Icon name="external" :size="14" /> 载入图片中的完整工作流
            </button>
          </div>

          <p v-if="!pair && !generation.promptIdeSnapshot && !generation.workflow && !sources.positive.length && !sources.negative.length" class="pi-muted-note">
            图片没有可读取的生成历史。
          </p>
        </template>
      </section>
    </template>

    <p v-if="message" class="pi-feedback-inline" role="status">{{ message }}</p>
  </div>
</template>
