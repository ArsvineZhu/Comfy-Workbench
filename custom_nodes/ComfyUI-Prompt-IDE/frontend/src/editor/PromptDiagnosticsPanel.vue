<script setup lang="ts">
import type { DocumentDiagnostic, FrozenPromptDocument, NodeLocator, TextRange } from "../document/types";
import Icon from "../ui/Icon.vue";
import { laneLabel } from "./laneHelpers";
import { projectTextarea } from "./textareaProjection";

const props = defineProps<{
  checkingSyntax: boolean;
  syntaxIssues: DocumentDiagnostic[];
  otherDiagnostics: DocumentDiagnostic[];
  frozen: FrozenPromptDocument;
}>();

const emit = defineEmits<{
  "close-syntax": [];
  locate: [target: NodeLocator, highlight?: TextRange];
}>();

function syntaxPosition(diagnostic: DocumentDiagnostic): string {
  const location = diagnostic.location;
  if (!location) return "";
  const preceding = props.frozen[location.polarity].slice(0, location.outputRange.start);
  const lines = projectTextarea(preceding).value.split("\n");
  return `${laneLabel(location.polarity)} · 第 ${lines.length} 行第 ${(lines.at(-1)?.length ?? 0) + 1} 列`;
}

function locateSyntax(diagnostic: DocumentDiagnostic) {
  const { location, targets: [source] } = diagnostic;
  if (!location || !source) return;
  const { start, end } = location.outputRange;
  const segment = props.frozen.sourceMap[location.polarity].find(
    (part) => part.part === "raw" && part.start <= start && start < part.end,
  );
  if (!segment || segment.owner.kind !== "run") {
    emit("locate", source);
    return;
  }
  const prompt = props.frozen[location.polarity];
  emit("locate", segment.owner, {
    start: projectTextarea(prompt.slice(segment.start, start)).value.length,
    end: projectTextarea(prompt.slice(segment.start, Math.min(end, segment.end))).value.length,
  });
}
</script>

<template>
  <section v-if="checkingSyntax" class="pie-card pie-callout pie-syntax-panel" aria-label="语法检查">
    <header class="pie-callout-header">
      <strong>
        <Icon :name="syntaxIssues.length ? 'alert' : 'check'" :size="15" />
        {{ syntaxIssues.length ? `发现 ${syntaxIssues.length} 处语法提醒` : "语法检查通过" }}
      </strong>
      <button type="button" class="pie-quiet pie-icon-btn" aria-label="关闭语法检查" @click="emit('close-syntax')">
        <Icon name="close" :size="14" />
      </button>
    </header>
    <p v-if="!syntaxIssues.length" class="pie-muted-note" role="status">未发现括号未配对或字面括号转义问题。</p>
    <ul v-else class="pie-diagnostics">
      <li v-for="(diagnostic, index) in syntaxIssues" :key="index">
        <div class="pie-diagnostic-copy">
          <span class="pie-badge pie-badge-warning pie-num">{{ syntaxPosition(diagnostic) }}</span>
          <small>{{ diagnostic.message }}</small>
        </div>
        <button v-if="diagnostic.targets[0]" type="button" class="pie-tonal pie-compact-btn" @click="locateSyntax(diagnostic)">
          <Icon name="locate" :size="13" /> 定位
        </button>
      </li>
    </ul>
  </section>

  <details v-if="otherDiagnostics.length" class="pie-card pie-other-diagnostics">
    <summary>重复或冲突建议 ({{ otherDiagnostics.length }})</summary>
    <ul class="pie-diagnostics">
      <li v-for="(diagnostic, index) in otherDiagnostics" :key="index">
        <span>{{ diagnostic.message }}</span>
        <div class="pie-actions">
          <button v-for="(target, source) in diagnostic.targets" :key="source" type="button" class="pie-quiet pie-compact-btn" @click="emit('locate', target)">
            定位
          </button>
        </div>
      </li>
    </ul>
  </details>
</template>
