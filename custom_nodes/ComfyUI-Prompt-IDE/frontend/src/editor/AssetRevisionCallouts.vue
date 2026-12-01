<script setup lang="ts">
import { computed } from "vue";
import { blockDisplayLabel, effectiveContent } from "../document/model";
import type { AssetBlock, AssetComparison, AssetSnapshot, FrozenPromptDocument, StoredWork } from "../document/types";
import Icon from "../ui/Icon.vue";
import { contentPreview } from "./assetPreview";

const props = defineProps<{
  workConflict?: StoredWork | null;
  sessionFrozen?: FrozenPromptDocument;
  comparison?: AssetComparison | null;
  assetMode?: "adopt" | "conflict";
  assetBusy?: boolean;
  activeAsset?: AssetBlock | null;
  replacementSnapshot?: AssetSnapshot | null;
}>();

const emit = defineEmits<{
  "save-conflict": [revision: string];
  "begin-fork": [];
  "dismiss-conflict": [];
  "update-asset": [revision: string];
  adopt: [snapshot: AssetSnapshot | null];
  "begin-asset": [];
  "dismiss-comparison": [];
  "dismiss-replacement": [];
}>();

const assetComparison = computed(() => {
  if (!props.comparison) return [];
  return [
    { label: "已固定版本", text: contentPreview(props.comparison.base.asset.content) },
    { label: "本作品当前", text: contentPreview(props.comparison.local) },
    { label: "资产库最新", text: contentPreview(props.comparison.incoming.asset.content) },
  ];
});

const presetPreview = computed(() => {
  if (!props.activeAsset || !props.replacementSnapshot) return null;
  return {
    current: contentPreview(effectiveContent(props.activeAsset)),
    incoming: contentPreview(props.replacementSnapshot.asset.content),
  };
});
</script>

<template>
  <section v-if="workConflict && sessionFrozen" class="pie-card pie-callout" aria-label="作品冲突">
    <header class="pie-callout-header">
      <strong><Icon name="alert" :size="15" /> 作品已在其他窗口更新</strong>
    </header>
    <div class="pie-pair">
      <div class="pie-compare-pane"><strong>库中正面</strong><pre class="pie-mono">{{ workConflict.freeze.positive }}</pre></div>
      <div class="pie-compare-pane"><strong>库中负面</strong><pre class="pie-mono">{{ workConflict.freeze.negative }}</pre></div>
      <div class="pie-compare-pane"><strong>本作品正面</strong><pre class="pie-mono">{{ sessionFrozen.positive }}</pre></div>
      <div class="pie-compare-pane"><strong>本作品负面</strong><pre class="pie-mono">{{ sessionFrozen.negative }}</pre></div>
    </div>
    <div class="pie-actions">
      <button type="button" class="pie-primary" @click="emit('save-conflict', workConflict.revision)">以当前内容覆盖保存</button>
      <button type="button" class="pie-tonal" @click="emit('begin-fork')">另存为新作品</button>
      <button type="button" class="pie-quiet" @click="emit('dismiss-conflict')">保留当前编辑</button>
    </div>
  </section>

  <section v-if="comparison && comparison.instanceId === activeAsset?.id" class="pie-card pie-callout" aria-label="资产版本比较">
    <header class="pie-callout-header"><strong>资产版本比较</strong></header>
    <div class="pie-compare-grid">
      <article v-for="version in assetComparison" :key="version.label" class="pie-compare-pane">
        <h4>{{ version.label }}</h4>
        <strong class="pie-compare-side">正面</strong><pre class="pie-mono">{{ version.text.positive }}</pre>
        <strong class="pie-compare-side">负面</strong><pre class="pie-mono">{{ version.text.negative }}</pre>
      </article>
    </div>
    <div class="pie-actions">
      <button v-if="assetMode === 'conflict'" type="button" class="pie-primary" :disabled="assetBusy" @click="emit('update-asset', comparison.incoming.revision)">
        以当前内容更新资产
      </button>
      <button v-else type="button" class="pie-primary" @click="emit('adopt', comparison.incoming)">采用资产最新内容</button>
      <button type="button" class="pie-tonal" @click="emit('begin-asset')">另存资产</button>
      <button type="button" class="pie-quiet" @click="emit('dismiss-comparison')">保持本作品</button>
    </div>
  </section>

  <section v-if="presetPreview && activeAsset" class="pie-card pie-callout" aria-label="预设替换">
    <header class="pie-callout-header"><strong>替换 {{ blockDisplayLabel(activeAsset) }}</strong></header>
    <div class="pie-pair">
      <div class="pie-compare-pane"><strong>当前正面</strong><pre class="pie-mono">{{ presetPreview.current.positive }}</pre></div>
      <div class="pie-compare-pane"><strong>新预设正面</strong><pre class="pie-mono">{{ presetPreview.incoming.positive }}</pre></div>
      <div class="pie-compare-pane"><strong>当前负面</strong><pre class="pie-mono">{{ presetPreview.current.negative }}</pre></div>
      <div class="pie-compare-pane"><strong>新预设负面</strong><pre class="pie-mono">{{ presetPreview.incoming.negative }}</pre></div>
    </div>
    <div class="pie-actions">
      <button type="button" class="pie-quiet" @click="emit('dismiss-replacement')">取消</button>
      <button type="button" class="pie-primary" @click="emit('adopt', null)">替换正负两侧</button>
    </div>
  </section>
</template>
