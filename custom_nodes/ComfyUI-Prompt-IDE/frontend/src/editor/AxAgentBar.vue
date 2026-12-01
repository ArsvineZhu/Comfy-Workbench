<script setup lang="ts">
import { ref, watch } from "vue";
import {
  axAccessMode, axConnectionState, axNsfwCatalog, axPolicy, getCurrentAgentApi, setAgentMode, setAxAccessMode,
} from "../ax/agentBridge";
import { sendAxPolicy } from "../ax/axRelay";
import { validateRedactionPattern } from "../ax/redactionPolicy";
import type { FrozenPromptDocument, PromptDocument } from "../document/types";
import { dumpYamlPrompt, loadYamlPrompt } from "../document/yamlPrompt";
import Icon from "../ui/Icon.vue";

const props = defineProps<{
  document: PromptDocument;
  restoreYaml: (freeze: FrozenPromptDocument) => boolean;
}>();

const emit = defineEmits<{
  report: [message: string, kind?: "info" | "success"];
  error: [message: string];
}>();

const yamlImportText = ref("");
const showAgentYamlInput = ref(false);
const showAxRules = ref(false);
const axPatternText = ref("");
const axRedactTriggers = ref(false);

watch(axPolicy, (rules) => {
  axPatternText.value = rules.patterns.join("\n");
  axRedactTriggers.value = rules.redactModelTriggers;
}, { immediate: true });

watch(() => props.document.id, () => {
  showAgentYamlInput.value = false;
});

async function copyAgentYaml() {
  try {
    const yaml = getCurrentAgentApi()?.exportYaml() ?? dumpYamlPrompt(props.document);
    await navigator.clipboard.writeText(yaml);
    emit("report", "已复制结构化 YAML。");
  } catch {
    emit("error", "无法访问剪贴板。可在更多编辑操作中导出提示词 YAML。");
  }
}

async function copyAgentJson() {
  try {
    const json = JSON.stringify(getCurrentAgentApi()?.getState() ?? {}, null, 2);
    await navigator.clipboard.writeText(json);
    emit("report", "已复制 JSON 状态。");
  } catch {
    emit("error", "无法访问剪贴板。");
  }
}

function toggleAxFullAccess() {
  const next = axAccessMode.value === "full-access" ? "restricted" : "full-access";
  setAxAccessMode(next);
  sendAxPolicy(next, axPolicy.value);
  const nsfwSummary = axNsfwCatalog.value.loaded
    ? `Tag 库 ${axNsfwCatalog.value.tagCount} 条 NSFW 词条仍会始终遮盖`
    : "当前未检测到带 nsfw 标记的 Tag 库";
  emit(
    "report",
    next === "full-access"
      ? `已开启 AX 完全访问模式（允许读取非 NSFW 保密词条与图片，${nsfwSummary}）。`
      : "已切回 AX 受限协作模式。",
    "info",
  );
}

function saveAxRules() {
  const patterns = axPatternText.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const pattern of patterns) {
    const check = validateRedactionPattern(pattern);
    if (!check.valid) {
      emit("error", `脱敏规则语法无效（${pattern}）：${check.error ?? "非法正则表达式"}`);
      return;
    }
  }
  const rules = { patterns, redactModelTriggers: axRedactTriggers.value };
  sendAxPolicy(axAccessMode.value, rules);
  showAxRules.value = false;
  emit("report", `已保存 AX 脱敏规则（${patterns.length} 条）。`);
}

function applyAgentYaml() {
  if (!yamlImportText.value.trim()) return;
  try {
    const freeze = loadYamlPrompt(yamlImportText.value, "agent-paste.yaml");
    if (props.restoreYaml(freeze)) {
      showAgentYamlInput.value = false;
      yamlImportText.value = "";
      emit("report", "已应用结构化 YAML（可一次撤销）。");
    }
  } catch (reason) {
    emit("error", reason instanceof Error ? reason.message : "YAML 格式无效。");
  }
}
</script>

<template>
  <div
    class="pie-card pie-agent-bar"
    :class="{ 'is-full-access': axAccessMode === 'full-access' }"
    role="region"
    aria-label="Agent 协作控制条"
    data-ax-region="agent-bar"
  >
    <div class="pie-agent-info">
      <span class="pie-badge" :class="axAccessMode === 'full-access' ? 'pie-badge-warning' : 'pie-badge-accent'">
        <Icon :name="axAccessMode === 'full-access' ? 'shield-alert' : 'bot'" :size="12" />
        {{ axAccessMode === "full-access" ? "AX 完全访问" : "AX 受限协作" }}
      </span>
      <span class="pie-badge" :class="axConnectionState === 'connected' ? 'pie-badge-positive' : undefined">
        {{ axConnectionState === "connected" ? "实时桥接已连接" : axConnectionState === "connecting" ? "正在连接桥接…" : "仅页面桥接" }}
      </span>
      <code class="pie-mono pie-agent-id">work:{{ document.id.slice(0, 8) }}</code>
      <span class="pie-agent-hint">
        <template v-if="axAccessMode === 'full-access'">
          {{
            axNsfwCatalog.loaded
              ? `已开放非 NSFW 保密词条与图片 · NSFW 词条始终遮盖（Tag 库 ${axNsfwCatalog.tagCount} 条）`
              : "已开放非 NSFW 保密词条与图片 · 未检测到带 nsfw 标记的 Tag 库（可在 user/prompt-ide/tags/ 添加含 nsfw 列的 CSV）"
          }}
        </template>
        <template v-else>
          {{
            axNsfwCatalog.loaded
              ? `保密与 NSFW 词条显示为 [REDACTED]（Tag 库 ${axNsfwCatalog.tagCount} 条）· 默认禁止读图`
              : "保密词条显示为 [REDACTED] · 未检测到带 nsfw 标记的 Tag 库 · 默认禁止读图"
          }}
        </template>
      </span>
    </div>
    <div class="pie-agent-actions">
      <button
        type="button"
        class="pie-compact-btn"
        :class="axAccessMode === 'full-access' ? 'pie-tonal' : 'pie-quiet'"
        @click="toggleAxFullAccess"
      >
        <Icon :name="axAccessMode === 'full-access' ? 'shield' : 'shield-alert'" :size="13" />
        {{ axAccessMode === "full-access" ? "切回受限模式" : "开启完全访问" }}
      </button>
      <button
        type="button"
        class="pie-quiet pie-compact-btn"
        :aria-expanded="showAxRules"
        @click="showAxRules = !showAxRules"
      >
        <Icon name="shield" :size="13" /> 脱敏规则
      </button>
      <button type="button" class="pie-quiet pie-compact-btn" @click="copyAgentYaml">
        <Icon name="copy" :size="13" /> 复制 YAML
      </button>
      <button type="button" class="pie-quiet pie-compact-btn" @click="copyAgentJson">
        <Icon name="copy" :size="13" /> 复制 JSON 状态
      </button>
      <button type="button" class="pie-tonal pie-compact-btn" :aria-expanded="showAgentYamlInput" @click="showAgentYamlInput = !showAgentYamlInput">
        应用 YAML
      </button>
      <button type="button" class="pie-quiet pie-compact-btn" @click="setAgentMode(false)">退出 AX</button>
    </div>
    <form v-if="showAxRules" class="pie-agent-rules-form" @submit.prevent="saveAxRules">
      <label class="pie-field">
        <span>自动脱敏词条或正则（每行一条，支持 /pattern/i，保存至服务端并在受限模式下自动隐藏）</span>
        <textarea
          v-model="axPatternText"
          class="pie-mono"
          rows="3"
          placeholder="例如：si_endfield&#10;/lora:.*/i"
          aria-label="自动脱敏规则"
        />
      </label>
      <div class="pie-agent-rules-footer">
        <label class="pie-check-row">
          <input v-model="axRedactTriggers" type="checkbox">
          <span>自动隐藏模型触发词与触发分组</span>
        </label>
        <div class="pie-actions">
          <button type="button" class="pie-quiet pie-compact-btn" @click="showAxRules = false">取消</button>
          <button type="submit" class="pie-primary pie-compact-btn">保存规则</button>
        </div>
      </div>
    </form>
    <form v-if="showAgentYamlInput" class="pie-agent-yaml-form" @submit.prevent="applyAgentYaml">
      <textarea
        v-model="yamlImportText"
        class="pie-mono"
        rows="5"
        placeholder="粘贴结构化 YAML（title / groups）直接更新当前作品…"
        aria-label="YAML 内容"
      />
      <div class="pie-actions">
        <button type="button" class="pie-quiet" @click="showAgentYamlInput = false">取消</button>
        <button type="submit" class="pie-primary" :disabled="!yamlImportText.trim()">应用到当前作品</button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.pie-agent-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--pie-space-2);
  border-color: var(--pie-accent-border);
  background: color-mix(in srgb, var(--pie-accent-surface) 38%, var(--pie-surface));
}

.pie-agent-bar.is-full-access {
  border-color: var(--pie-warning-border);
  background: color-mix(in srgb, var(--pie-warning-surface) 44%, var(--pie-surface));
}

.pie-agent-info,
.pie-agent-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--pie-space-2);
}

.pie-agent-id,
.pie-agent-hint {
  font-size: var(--pie-text-xs);
  color: var(--pie-text-secondary);
}

.pie-agent-rules-form,
.pie-agent-yaml-form {
  flex: 1 0 100%;
  display: grid;
  gap: var(--pie-space-2);
  padding-block-start: var(--pie-space-2);
  border-block-start: 1px solid var(--pie-border);
}

.pie-agent-rules-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--pie-space-2);
}

.pie-check-row {
  display: inline-flex;
  align-items: center;
  gap: var(--pie-space-2);
  font-size: var(--pie-text-xs);
  color: var(--pie-text-secondary);
  cursor: pointer;
}
</style>
