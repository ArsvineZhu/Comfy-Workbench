<script setup lang="ts">
import { computed } from "vue";
import { agentMode } from "../ax/agentBridge";
import ActionMenu, { type ActionMenuItem } from "../ui/ActionMenu.vue";
import Icon from "../ui/Icon.vue";

const props = defineProps<{
  title: string;
  dirty: boolean;
  saving: boolean;
  composing: boolean;
  canUndo: boolean;
  canRedo: boolean;
  organizing: boolean;
  syntaxIssueCount: number;
  canSaveAsset: boolean;
  showGenerate: boolean;
  expanded: boolean;
  surface?: "app";
  openEditor?: () => void;
  closeEditor?: () => void;
}>();

const emit = defineEmits<{
  "rename-work": [title: string];
  undo: [];
  redo: [];
  action: [actionId: string];
  save: [];
  generate: [];
}>();

const overflowMenuItems = computed<ActionMenuItem[]>(() => [
  { id: "organize", label: "按用途整理分组", icon: "sparkles", disabled: props.organizing },
  { id: "syntax", label: props.syntaxIssueCount ? `语法检查 (${props.syntaxIssueCount})` : "检查语法", icon: "alert" },
  { id: "save-asset", label: "保存选中分组为资产", icon: "bookmark", disabled: !props.canSaveAsset, dividerBefore: true },
  { id: "fork", label: "复制为新作品", icon: "copy" },
  { id: "export-yaml", label: "导出提示词 YAML", icon: "download" },
  { id: "replace", label: "整段自由文本替换", icon: "sliders" },
  { id: "agent-mode", label: "Agent 模式 (AX)", icon: "bot", checked: agentMode.value, dividerBefore: true },
]);
</script>

<template>
  <header class="pie-header">
    <div class="pie-identity">
      <input
        class="pie-title"
        aria-label="作品名称"
        :value="title"
        @change="emit('rename-work', ($event.target as HTMLInputElement).value)"
      >
      <span
        class="pie-badge pie-status-pill"
        :class="saving ? 'pie-badge-accent' : dirty ? 'pie-badge-warning' : 'pie-badge-positive'"
        aria-live="polite"
      >
        <span class="pie-dot" />
        {{ saving ? "正在保存…" : dirty ? "未保存" : "已保存" }}
      </span>
    </div>

    <div class="pie-header-actions">
      <div class="pie-history-btns">
        <button
          type="button"
          class="pie-quiet pie-icon-btn"
          aria-label="撤销"
          title="撤销 (Ctrl/Cmd+Z)"
          :disabled="!canUndo"
          @click="emit('undo')"
        >
          <Icon name="undo" :size="15" />
        </button>
        <button
          type="button"
          class="pie-quiet pie-icon-btn"
          aria-label="重做"
          title="重做 (Ctrl/Cmd+Shift+Z)"
          :disabled="!canRedo"
          @click="emit('redo')"
        >
          <Icon name="redo" :size="15" />
        </button>
      </div>

      <ActionMenu
        label="更多编辑操作"
        :show-label="false"
        :items="overflowMenuItems"
        align="end"
        @select="id => emit('action', id)"
      />

      <button
        type="button"
        :class="dirty ? 'pie-tonal' : 'pie-quiet'"
        :disabled="saving"
        data-ax-action="save-work"
        @click="emit('save')"
      >
        <Icon name="save" :size="14" />
        <span>保存</span>
      </button>

      <button
        v-if="showGenerate"
        type="button"
        class="pie-primary"
        :disabled="composing"
        data-ax-action="generate"
        @click="emit('generate')"
      >
        <Icon name="play" :size="12" />
        <span>生成</span>
      </button>

      <button
        v-if="!expanded && surface !== 'app' && openEditor"
        type="button"
        class="pie-quiet pie-icon-btn"
        aria-label="扩大编辑"
        title="扩大编辑"
        @click="openEditor()"
      >
        <Icon name="expand" :size="15" />
      </button>

      <button
        v-if="closeEditor"
        type="button"
        class="pie-quiet pie-icon-btn"
        aria-label="关闭编辑器"
        title="关闭"
        :disabled="composing"
        @click="closeEditor()"
      >
        <Icon name="close" :size="15" />
      </button>
    </div>
  </header>
</template>
