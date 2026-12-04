<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import type { InstallPhase, LlmSettings, ProviderStatus } from "../../../../contracts/integrations";
import Icon from "../../ui/Icon.vue";
import { fetchCustomTagDictionary, reloadCustomTagDictionary } from "../keyword/keywordClient";
import type { CustomTagOverlay } from "../keyword/keywordIndex";
import { probeLoraManager } from "../loraManager/loraManagerClient";
import { probeMajoor } from "../majoor/majoorClient";
import { getLlmSettings, saveLlmSettings, testLlmConnection } from "../semantic/sceneClient";
import { integrationStatus, saveSemanticSettings, semanticAction, semanticSettings, waitForStatusInterval } from "../semantic/semanticClient";

const emit = defineEmits<{ close: [] }>();

const lifecycle = new AbortController();
const providers = ref<ProviderStatus[]>([]);
const extensions = ref<ProviderStatus[]>([]);
const port = ref<number | "">("");
const message = ref("");
const portMessage = ref("");
const acting = ref(false);
const customTags = ref<CustomTagOverlay | null>(null);
const customTagsStatus = ref("");
const customTagsBusy = ref(false);
const customTagsUnavailable = ref(false);
const llmEnabled = ref(false);
const llmBaseUrl = ref("");
const llmModel = ref("");
const llmApiKey = ref("");
const llmClearKey = ref(false);
const llmHasKey = ref(false);
const llmKeyPreview = ref("");
const llmTimeout = ref(30);
const llmBusy = ref(false);
const llmMessage = ref("");
const llmError = ref("");
const provider = computed(() => providers.value.find(({ id }) => id === "semantic"));

const stateLabels: Record<ProviderStatus["state"], string> = {
  disabled: "已关闭",
  not_installed: "未安装",
  idle: "按需启动",
  loading: "加载中",
  ready: "可用",
  error: "暂不可用",
};

const phaseLabels: Record<InstallPhase, string> = {
  runtime: "安装独立 Python",
  source: "获取语义服务",
  dependencies: "安装 CPU 依赖",
  data: "下载词库",
  model: "下载模型",
  warming: "预热模型",
};

function badgeClass(state?: ProviderStatus["state"]): string {
  if (state === "ready") return "pie-badge-positive";
  if (state === "error") return "pie-badge-danger";
  if (state === "loading") return "pie-badge-accent";
  if (state === "idle") return "pie-badge-warning";
  return "";
}

type Action = "install" | "start" | "stop";
const repairCodes = ["DATASET_INCOMPLETE", "DATASET_MISMATCH", "MODEL_UNAVAILABLE", "INSTALL_FAILED"];
const action = computed<{ kind: Action; label: string } | null>(() => {
  const current = provider.value;
  if (!current) return null;
  if (current.state === "not_installed") return { kind: "install", label: "启用语义检索" };
  if (current.state === "ready" || current.phase === "warming") return { kind: "stop", label: "停止服务" };
  if (current.state === "idle") return { kind: "start", label: "启动服务" };
  if (current.state !== "error") return null;
  return !current.installedRevision || repairCodes.includes(current.error?.code ?? "")
    ? { kind: "install", label: "修复安装" }
    : { kind: "start", label: "重试启动" };
});

async function refresh() {
  const result = await integrationStatus(lifecycle.signal);
  if (result.ok) providers.value = result.data.providers;
  else if (!lifecycle.signal.aborted) message.value = result.error.message;
}

let polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  try {
    await refresh();
    while (!lifecycle.signal.aborted && provider.value?.state === "loading") {
      await waitForStatusInterval(lifecycle.signal);
      await refresh();
    }
  } catch (error) {
    if (!lifecycle.signal.aborted) {
      message.value = error instanceof Error ? error.message : "读取语义服务状态失败。";
    }
  } finally {
    polling = false;
  }
}

async function act(actionKind: Action) {
  message.value = "";
  acting.value = true;
  const result = await semanticAction(actionKind, lifecycle.signal);
  acting.value = false;
  if (!result.ok) {
    if (!lifecycle.signal.aborted) message.value = result.error.message;
    return;
  }
  providers.value = [...providers.value.filter(({ id }) => id !== "semantic"), result.data];
  if (result.data.state === "loading") void poll();
}

async function loadPort(event: Event) {
  if (!(event.currentTarget as HTMLDetailsElement).open || port.value !== "") return;
  const result = await semanticSettings(lifecycle.signal);
  if (result.ok) port.value = result.data.port;
  else if (!lifecycle.signal.aborted) portMessage.value = result.error.message;
}

async function updatePort() {
  if (typeof port.value !== "number") return;
  const result = await saveSemanticSettings(port.value, lifecycle.signal);
  if (!lifecycle.signal.aborted) {
    portMessage.value = result.ok ? `本机端口已设为 ${result.data.port}。` : result.error.message;
    if (result.ok) void refresh();
  }
}

async function loadCustomTags(reload = false) {
  customTagsBusy.value = true;
  if (reload) customTagsStatus.value = "";
  const result = reload
    ? await reloadCustomTagDictionary(lifecycle.signal)
    : await fetchCustomTagDictionary(lifecycle.signal);
  if (lifecycle.signal.aborted) return;
  customTagsBusy.value = false;
  if (result.ok) {
    customTagsUnavailable.value = false;
    customTags.value = result.data;
    if (reload) {
      customTagsStatus.value = result.data.entries.length
        ? `已重新加载 ${result.data.entries.length.toLocaleString()} 条自定义词条。`
        : "未发现自定义 CSV 文件，当前仅使用内置中文词库。";
    }
  } else if (result.error.details?.status === 404) {
    customTagsUnavailable.value = true;
  } else if (reload) {
    customTagsStatus.value = result.error.message;
  }
}

function applyLlmState(data: LlmSettings) {
  llmEnabled.value = data.enabled;
  llmBaseUrl.value = data.baseUrl;
  llmModel.value = data.model;
  llmTimeout.value = data.timeoutSeconds;
  llmHasKey.value = data.hasApiKey;
  llmKeyPreview.value = data.apiKeyPreview;
  llmApiKey.value = "";
  llmClearKey.value = false;
}

async function loadLlmConfig() {
  const result = await getLlmSettings(lifecycle.signal);
  if (lifecycle.signal.aborted) return;
  if (result.ok) applyLlmState(result.data);
  else llmError.value = result.error.message;
}

async function saveLlmConfig() {
  llmBusy.value = true;
  llmMessage.value = "";
  llmError.value = "";
  const result = await saveLlmSettings({
    enabled: llmEnabled.value,
    baseUrl: llmBaseUrl.value,
    model: llmModel.value,
    timeoutSeconds: Number(llmTimeout.value) || 30,
    ...(llmApiKey.value.trim() ? { apiKey: llmApiKey.value.trim() } : {}),
    ...(llmClearKey.value ? { clearApiKey: true } : {}),
  }, lifecycle.signal);
  if (lifecycle.signal.aborted) return;
  llmBusy.value = false;
  if (result.ok) {
    applyLlmState(result.data);
    llmMessage.value = "LLM 接口配置已保存。";
  } else {
    llmError.value = result.error.message;
  }
}

async function pingLlm() {
  llmBusy.value = true;
  llmMessage.value = "";
  llmError.value = "";
  const result = await testLlmConnection({
    baseUrl: llmBaseUrl.value,
    model: llmModel.value,
    timeoutSeconds: Number(llmTimeout.value) || 30,
    ...(llmApiKey.value.trim() ? { apiKey: llmApiKey.value.trim() } : {}),
    ...(llmClearKey.value ? { clearApiKey: true } : {}),
  }, lifecycle.signal);
  if (lifecycle.signal.aborted) return;
  llmBusy.value = false;
  if (result.ok) {
    llmMessage.value = `${result.data.message} (${result.data.latencyMs} ms)`;
  } else {
    llmError.value = result.error.message;
  }
}

void poll();
void loadCustomTags(false);
void loadLlmConfig();
void Promise.all([probeMajoor(lifecycle.signal), probeLoraManager(lifecycle.signal)]).then((results) => {
  if (!lifecycle.signal.aborted) extensions.value = results;
});
onBeforeUnmount(() => lifecycle.abort());
</script>

<template>
  <div class="pi-integration-settings" data-ax-region="integration-settings">
    <header class="pi-settings-bar">
      <strong>集成与本地服务</strong>
      <button type="button" class="pie-quiet pi-compact-btn" @click="emit('close')">
        <Icon name="arrow-left" :size="13" /> 返回
      </button>
    </header>

    <section class="pie-card pi-integration-setting" aria-label="中文语义检索">
      <header class="pi-setting-header">
        <div class="pi-setting-label">
          <h3 tabindex="-1" data-semantic-settings>中文语义检索</h3>
          <span class="pie-badge" :class="badgeClass(provider?.state)" role="status">
            <span class="pie-dot" />
            {{ provider?.phase ? phaseLabels[provider.phase] : provider ? stateLabels[provider.state] : "读取状态…" }}
          </span>
        </div>
        <button
          v-if="action"
          :class="action.kind === 'stop' ? 'pie-quiet' : 'pie-primary'"
          type="button"
          :disabled="acting"
          @click="act(action.kind)"
        >
          {{ action.label }}
        </button>
      </header>

      <p v-if="action?.kind === 'install'" class="pi-setting-detail">
        下载约 2.80 GB 的 BGE-M3 模型与词库，另需独立 Python 环境。搜索全程在本机 CPU 运行。
      </p>

      <div v-if="provider?.progress" class="pi-setting-progress">
        <progress
          :max="provider.progress.totalBytes"
          :value="provider.progress.totalBytes ? provider.progress.completedBytes : undefined"
          aria-label="下载进度"
        />
        <span class="pi-setting-status pie-num">
          {{ (provider.progress.completedBytes / 1e6).toFixed(1) }} MB
          <template v-if="provider.progress.totalBytes"> / {{ (provider.progress.totalBytes / 1e6).toFixed(1) }} MB</template>
        </span>
      </div>

      <p v-if="provider?.error" class="pie-inline-error pi-inline-error" role="alert">{{ provider.error.message }}</p>
      <p v-if="message" class="pi-muted-note" role="status">{{ message }}</p>

      <details class="pi-advanced" @toggle="loadPort">
        <summary>高级端口与来源</summary>
        <div class="pi-advanced-body">
          <form class="pi-inline-actions" @submit.prevent="updatePort">
            <label class="pi-integration-field">
              <span>本机语义端口</span>
              <input v-model.number="port" class="pie-num" type="number" min="1024" max="65535" required />
            </label>
            <button
              class="pie-tonal"
              type="submit"
              :disabled="port === '' || provider?.state === 'ready' || provider?.phase === 'warming'"
            >
              保存端口
            </button>
          </form>
          <p v-if="portMessage" class="pi-muted-note" role="status">{{ portMessage }}</p>
          <div class="pi-setting-sources">
            <span>上游资源：</span>
            <a href="https://github.com/SuzumiyaAkizuki/DanbooruSearchOnline" target="_blank" rel="noreferrer">语义服务</a>
            <a href="https://huggingface.co/buckets/SAkizuki/DanbooruSearchEmbedding/tree" target="_blank" rel="noreferrer">作者词库</a>
            <a href="https://huggingface.co/BAAI/bge-m3" target="_blank" rel="noreferrer">编码模型</a>
          </div>
        </div>
      </details>
    </section>

    <section class="pie-card pi-integration-setting" aria-label="场景转标签 LLM 接口">
      <header class="pi-setting-header">
        <div class="pi-setting-label">
          <h3>场景转标签 · OpenAI 兼容接口</h3>
          <span class="pie-badge" :class="llmEnabled && llmBaseUrl && llmModel ? 'pie-badge-positive' : 'pie-badge-warning'">
            <span class="pie-dot" />
            {{ llmEnabled && llmBaseUrl && llmModel ? "已启用" : "仅离线规则/语义" }}
          </span>
        </div>
        <label class="pi-inline-actions pi-setting-detail">
          <input v-model="llmEnabled" type="checkbox" :disabled="llmBusy" />
          <span>启用 LLM 语义拆解</span>
        </label>
      </header>
      <p class="pi-setting-detail">
        支持任何 OpenAI 兼容端点（如 DeepSeek、OpenAI、Ollama、vLLM）；未启用或请求失败时自动回退本地规则与 BGE-M3 检索。
      </p>
      <form class="pi-integration-setting" @submit.prevent="saveLlmConfig">
        <label class="pi-integration-field">
          <span>接口 Base URL</span>
          <input v-model="llmBaseUrl" class="pie-mono" type="url" placeholder="https://api.openai.com/v1" :disabled="llmBusy" />
        </label>
        <div class="pi-inline-actions">
          <label class="pi-integration-field pi-grow">
            <span>模型名 (Model)</span>
            <input v-model="llmModel" class="pie-mono" type="text" placeholder="gpt-4o-mini / qwen2.5" :disabled="llmBusy" />
          </label>
          <label class="pi-integration-field">
            <span>超时 (秒)</span>
            <input v-model.number="llmTimeout" class="pie-num" type="number" min="5" max="120" :disabled="llmBusy" />
          </label>
        </div>
        <label class="pi-integration-field">
          <span>
            API Key
            <template v-if="llmHasKey && !llmClearKey">（已保存：{{ llmKeyPreview }}，留空保持不变）</template>
          </span>
          <div class="pi-inline-actions">
            <input
              v-model="llmApiKey"
              class="pie-mono pi-grow"
              type="password"
              autocomplete="off"
              :placeholder="llmHasKey && !llmClearKey ? '已保存密钥（输入新密钥可覆盖）' : 'sk-...（本地 Ollama 可留空）'"
              :disabled="llmBusy"
            />
            <button
              v-if="llmHasKey"
              type="button"
              class="pie-quiet pi-compact-btn"
              :aria-pressed="llmClearKey"
              :disabled="llmBusy"
              @click="llmClearKey = !llmClearKey"
            >
              {{ llmClearKey ? "取消清除" : "清除密钥" }}
            </button>
          </div>
        </label>
        <div class="pi-inline-actions">
          <button class="pie-primary pi-compact-btn" type="submit" :disabled="llmBusy">保存配置</button>
          <button class="pie-tonal pi-compact-btn" type="button" :disabled="llmBusy || !llmBaseUrl.trim() || !llmModel.trim()" @click="pingLlm">
            {{ llmBusy ? "测试中…" : "测试连接" }}
          </button>
        </div>
      </form>
      <p v-if="llmError" class="pie-inline-error" role="alert">{{ llmError }}</p>
      <p v-if="llmMessage" class="pi-muted-note" role="status">{{ llmMessage }}</p>
    </section>

    <section class="pie-card pi-integration-setting" aria-label="离线中文词库与自定义 CSV">
      <header class="pi-setting-header">
        <div class="pi-setting-label">
          <h3>离线中文词库</h3>
          <span class="pie-badge" :class="customTags?.entries.length ? 'pie-badge-positive' : 'pie-badge-accent'">
            <span class="pie-dot" />
            {{ customTags?.entries.length ? `内置 + 自定义 ${customTags.entries.length.toLocaleString()} 条` : "内置双语词典就绪" }}
          </span>
        </div>
        <button
          type="button"
          class="pie-tonal pi-compact-btn"
          :disabled="customTagsBusy"
          @click="loadCustomTags(true)"
        >
          <Icon name="refresh" :size="13" />
          <span>{{ customTagsBusy ? "加载中…" : "重新加载词库" }}</span>
        </button>
      </header>

      <p class="pi-setting-detail">
        内置 Prompt Bridge 与 amenorira（MIT）15 万+ 双语词库，中文译名覆盖 9.4 万+ 词条。将自定义 <code>.csv</code> 放入以下目录即可在本机覆盖或补充译名：
      </p>
      <code v-if="customTags?.directory" class="pie-mono pi-setting-path">{{ customTags.directory }}</code>
      <p class="pi-setting-detail">
        支持标准表头（<code>tag,zh</code> / <code>name,cn_name</code> / <code>tag,category,aliases,zh,count,notes</code>）或无表头两列 <code>英文标签,中文翻译</code> CSV（UTF-8 / GB18030）。
      </p>

      <ul v-if="customTags?.files.length" class="pi-custom-csv-list">
        <li v-for="file in customTags.files" :key="file.filename" class="pi-custom-csv-row">
          <code class="pie-mono">{{ file.filename }}</code>
          <span v-if="file.error" class="pie-badge pie-badge-danger">{{ file.error }}</span>
          <span v-else class="pie-badge pie-num">
            {{ file.entries.toLocaleString() }} 条<template v-if="file.skipped">（跳过 {{ file.skipped }} 行）</template>
          </span>
        </li>
      </ul>
      <p v-else-if="customTagsUnavailable" class="pi-muted-note" role="status">
        重启 ComfyUI 后即可启用自定义 CSV 扩展目录。
      </p>
      <p v-if="customTagsStatus" class="pi-muted-note" role="status">{{ customTagsStatus }}</p>
    </section>

    <section v-for="source in extensions" :key="source.id" class="pie-card pi-integration-setting">
      <header class="pi-setting-header">
        <div>
          <h3>{{ source.id === "majoor" ? "图片图库" : "模型库" }}</h3>
          <p class="pi-setting-detail">{{ source.id === "majoor" ? "Majoor Assets Manager" : "ComfyUI LoRA Manager" }}</p>
        </div>
        <span class="pie-badge" :class="badgeClass(source.state)">
          <span class="pie-dot" />
          {{ stateLabels[source.state] }}
        </span>
      </header>
      <p v-if="source.state === 'not_installed'" class="pi-setting-detail">安装到 <code>custom_nodes</code> 后重启 ComfyUI 即可自动接通。</p>
    </section>
  </div>
</template>
