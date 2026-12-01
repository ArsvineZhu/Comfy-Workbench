<script setup lang="ts">
import Icon from "../ui/Icon.vue";
import type { OrganizationPlan } from "./useAssetWorkflow";

defineProps<{
  organizationHint: string;
  organization: OrganizationPlan | undefined;
}>();

const emit = defineEmits<{
  "organize-empty": [];
  "dismiss-hint": [];
  cancel: [];
  apply: [];
}>();
</script>

<template>
  <section v-if="organizationHint" class="pie-card pie-callout" aria-label="用途整理选项">
    <p>{{ organizationHint }}</p>
    <div class="pie-actions">
      <button type="button" class="pie-tonal" @click="emit('organize-empty')">添加常用空白分组</button>
      <button type="button" class="pie-quiet" @click="emit('dismiss-hint')">关闭</button>
    </div>
  </section>

  <section v-if="organization" class="pie-card pie-callout" aria-label="用途分组预览">
    <header class="pie-callout-header">
      <strong><Icon name="sparkles" :size="15" /> 用途分组预览</strong>
      <span class="pie-muted-note">正负提示词的最终输出文字与顺序保持不变</span>
    </header>
    <ol class="pie-group-plan">
      <li v-for="(title, index) in organization.groupTitles" :key="index">{{ title }}</li>
    </ol>
    <div class="pie-actions">
      <button type="button" class="pie-quiet" @click="emit('cancel')">取消</button>
      <button type="button" class="pie-primary" @click="emit('apply')">应用分组</button>
    </div>
  </section>
</template>
