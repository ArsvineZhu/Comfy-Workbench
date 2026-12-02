<script setup lang="ts">
import { invoke } from '@tauri-apps/api/core'
import { computed, reactive, ref, watch } from 'vue'
import type { Asset, Run, RunInput } from '../api/types'
import { api, errorText, studio } from '../state/studio'

const runs = ref<Run[]>([])
const assets = ref<Asset[]>([])
const message = ref('')
const busy = ref(false)
const form = reactive<RunInput>({ instanceUrl: '', checkpoint: '', positive: '', negative: '', loraName: null,
  loraStrength: 1, width: 1024, height: 1024, steps: 25, cfg: 7, seed: null, promptWorkId: null, inputAssetSha256: null })
const selectedInstance = computed(() => studio.instances.find(instance => instance.url === studio.activeInstanceUrl))
async function refresh() {
  try {
    const [instances, history, library] = await Promise.all([api().instances(), api().runs(), api().assets()])
    studio.instances = instances.instances; runs.value = history.runs; assets.value = library.assets
    if (!instances.instances.some(instance => instance.url === studio.activeInstanceUrl)) {
      studio.activeInstanceUrl = instances.instances.find(instance => instance.online)?.url ?? ''
    }
  } catch (error) { message.value = errorText(error) }
}
async function openUrl(url: string) {
  try {
    if (window.__TAURI_INTERNALS__) await invoke('open_external_url', { url })
    else window.open(url, '_blank', 'noopener,noreferrer')
  } catch (error) { message.value = errorText(error) }
}
async function run() {
  if (!studio.activeInstanceUrl || !form.checkpoint) { message.value = '请选择实例和模型'; return }
  busy.value = true; message.value = '正在生成，请稍候…'
  try {
    const result = await api().runWorkflow({ ...form, instanceUrl: studio.activeInstanceUrl, loraName: form.loraName || null, inputAssetSha256: form.inputAssetSha256 || null })
    message.value = result.outputAsset ? '出图完成' : `任务状态：${result.run.status}`
    await refresh()
  } catch (error) { message.value = errorText(error) }
  finally { busy.value = false }
}
watch(selectedInstance, instance => {
  if (!instance?.checkpoints.includes(form.checkpoint)) form.checkpoint = instance?.checkpoints[0] ?? ''
  if (form.loraName && !instance?.loras.includes(form.loraName)) form.loraName = null
})
watch(() => studio.runPrompt, prompt => {
  if (!prompt) return
  form.positive = prompt.positive; form.negative = prompt.negative; form.promptWorkId = prompt.id
  form.inputAssetSha256 = prompt.linkedAssets[0] ?? null; studio.runPrompt = null
}, { immediate: true })
watch(() => [studio.connected, studio.activeTab], ([connected, tab]) => {
  if (connected && tab === 2) void refresh()
}, { immediate: true })
</script>

<template>
  <section class="view">
    <header class="view-header"><div><h1>实例与出图</h1><p>连接 ComfyUI，生成并查看作品</p></div>
      <button type="button" @click="refresh">刷新实例</button></header>
    <div class="instance-list"><div v-for="instance in studio.instances" :key="instance.id" class="instance-row" :class="{ selected: studio.activeInstanceUrl === instance.url }">
      <button type="button" class="instance-select" @click="studio.activeInstanceUrl = instance.url">
        <span class="connection-dot" :class="{ connected: instance.online }"></span><strong>{{ instance.name }}</strong>
        <small>{{ instance.kind }} · {{ instance.online ? '在线' : '离线' }}</small>
      </button><button type="button" :disabled="!instance.url" @click="openUrl(instance.url)">打开网页端</button>
    </div><p v-if="!studio.instances.length" class="muted">没有发现实例，请启动 ComfyUI 后刷新。</p></div>
    <div class="run-layout">
      <div class="stack panel"><h2>生成设置</h2>
        <label>模型<select v-model="form.checkpoint"><option value="">选择 checkpoint</option>
          <option v-for="checkpoint in selectedInstance?.checkpoints ?? []" :key="checkpoint" :value="checkpoint">{{ checkpoint }}</option></select></label>
        <label>LoRA<select v-model="form.loraName"><option :value="null">不使用</option>
          <option v-for="lora in selectedInstance?.loras ?? []" :key="lora" :value="lora">{{ lora }}</option></select></label>
        <label v-if="form.loraName">LoRA 强度<input v-model.number="form.loraStrength" type="number" step="0.1"></label>
        <div class="field-grid"><label>宽度<input v-model.number="form.width" type="number" min="64" step="8"></label>
          <label>高度<input v-model.number="form.height" type="number" min="64" step="8"></label>
          <label>步数<input v-model.number="form.steps" type="number" min="1"></label><label>CFG<input v-model.number="form.cfg" type="number" step="0.5"></label></div>
        <label>种子<input :value="form.seed ?? ''" type="number" placeholder="留空随机"
          @input="form.seed = ($event.target as HTMLInputElement).value === '' ? null : Number(($event.target as HTMLInputElement).value)"></label>
        <label>参考素材<select v-model="form.inputAssetSha256"><option :value="null">不使用</option>
          <option v-for="asset in assets" :key="asset.sha256" :value="asset.sha256">{{ asset.sha256.slice(0, 12) }} · {{ asset.width }} × {{ asset.height }}</option></select></label>
        <button type="button" class="primary-button" :disabled="busy || !selectedInstance?.online" @click="run">{{ busy ? '正在出图…' : '开始出图' }}</button>
      </div>
      <div class="stack"><label>正向提示词<textarea v-model="form.positive" rows="7"></textarea></label>
        <label>负向提示词<textarea v-model="form.negative" rows="5"></textarea></label>
        <p v-if="message" class="feedback" role="status">{{ message }}</p>
        <section class="result-section"><h2>最近生成</h2><div v-if="runs.length" class="run-strip">
          <div v-for="item in runs" :key="item.runId" class="run-card">
            <img v-if="item.outputImageUrl" :src="api().imageUrl(item.outputImageUrl)" alt="生成结果">
            <div v-else class="run-placeholder">{{ item.status }}</div><small>{{ item.createdAt }}</small>
          </div></div><p v-else class="muted">生成的作品会显示在这里</p></section>
      </div>
    </div>
  </section>
</template>
