<script setup lang="ts">
import { invoke } from '@tauri-apps/api/core'
import { computed, ref, watch } from 'vue'
import type { Asset, ModelStatus, Tag } from '../api/types'
import { api, errorText, sendToLora, sendToPrompt, studio } from '../state/studio'
import ScreenCropModal from '../components/ScreenCropModal.vue'

const assets = ref<Asset[]>([])
const models = ref<ModelStatus[]>([])
const tagThreshold = ref(0.26)
const subjectThreshold = ref(0.5)
const colorCount = ref(5)
const subject = ref(true)
const underscores = ref(false)
const dragging = ref(false)
const busy = ref(false)
const message = ref('')
const fileInput = ref<HTMLInputElement | null>(null)
const screenshot = ref('')
const missingModels = computed(() => models.value.filter(model => ['pixai_onnx', 'pixai_config', 'u2net'].includes(model.id) && !model.installed))
const groups = computed(() => {
  const result: Record<string, Tag[]> = {}
  for (const tag of studio.asset?.tags ?? []) {
    if (tag.score < tagThreshold.value) continue
    ;(result[tag.category] ??= []).push(tag)
  }
  return result
})
const labels: Record<string, string> = { general: '通用', character: '角色', copyright: '作品', artist: '画师', rating: '分级', meta: '其他' }
function formatted(tag: string) { return underscores.value ? tag.replaceAll(' ', '_') : tag.replaceAll('_', ' ') }
async function refresh() {
  try {
    const [library, status] = await Promise.all([api().assets(), api().models()])
    assets.value = library.assets; models.value = status.models
  } catch (error) { message.value = errorText(error) }
}
async function selectAsset(sha256: string) {
  try {
    studio.asset = await api().asset(sha256)
    studio.selectedTags = []; studio.selectedColors = []; message.value = ''
  } catch (error) { message.value = errorText(error) }
}
async function importImage(imageBase64: string, filename: string) {
  busy.value = true; message.value = ''
  try {
    const result = await api().importAsset({ imageBase64, filename })
    await refresh(); await selectAsset(result.asset.sha256)
  } catch (error) { message.value = errorText(error) }
  finally { busy.value = false }
}
function loadFile(file?: File) {
  if (!file) return
  if (!file.type.startsWith('image/')) { message.value = '请选择图片文件'; return }
  const reader = new FileReader()
  reader.onload = () => {
    if (typeof reader.result === 'string') void importImage(reader.result.split(',')[1]!, file.name)
  }
  reader.onerror = () => { message.value = '无法读取图片' }
  reader.readAsDataURL(file)
}
function onFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  loadFile(input.files?.[0]); input.value = ''
}
async function readClipboard() {
  try {
    const image = await invoke<string | null>('read_clipboard_image_png')
    if (image) await importImage(image, 'clipboard.png')
    else message.value = '剪贴板中没有图片'
  } catch (error) { message.value = errorText(error) }
}
async function capture() {
  try {
    const image = await invoke<string | null>('capture_screen_png')
    if (image) screenshot.value = `data:image/png;base64,${image}`
    else message.value = '没有可用的显示器'
  } catch (error) { message.value = errorText(error) }
}
async function analyze() {
  if (!studio.asset) return
  busy.value = true; message.value = ''
  try {
    studio.asset = await api().analyze(studio.asset.asset.sha256, { threshold: subjectThreshold.value, colorCount: colorCount.value, useSubjectMask: subject.value })
    studio.selectedTags = []; studio.selectedColors = []
  } catch (error) { message.value = errorText(error) }
  finally { busy.value = false }
}
async function downloadModels() {
  busy.value = true; message.value = ''
  try {
    for (const model of models.value.filter(model => !model.installed && ['pixai_onnx', 'pixai_config', 'u2net'].includes(model.id))) {
      message.value = `正在下载 ${model.name}…`
      await api().downloadModel(model.id)
    }
    await refresh(); message.value = '模型已准备好'
  } catch (error) { message.value = errorText(error) }
  finally { busy.value = false }
}
function toggle(list: string[], value: string) {
  const index = list.indexOf(value)
  if (index >= 0) list.splice(index, 1); else list.push(value)
}
async function copy(text: string) {
  try {
    if (window.__TAURI_INTERNALS__) await invoke('write_clipboard_text', { text })
    else await navigator.clipboard.writeText(text)
    message.value = '已复制'
  }
  catch (error) { message.value = errorText(error) }
}
async function removeAsset() {
  if (!studio.asset || !window.confirm('删除这张素材？')) return
  try {
    await api().deleteAsset(studio.asset.asset.sha256); studio.asset = null
    studio.selectedTags = []; studio.selectedColors = []; await refresh()
  } catch (error) { message.value = errorText(error) }
}
watch(() => [studio.connected, studio.activeTab], ([connected, tab]) => {
  if (connected && tab === 0) void refresh()
}, { immediate: true })
</script>

<template>
  <section class="view">
    <header class="view-header"><div><h1>素材与视觉</h1><p>收集图片，提取色彩与标签</p></div>
      <div class="actions wrap"><button type="button" @click="fileInput?.click()">选择图片</button>
        <button type="button" @click="readClipboard">读取剪贴板</button><button type="button" @click="capture">屏幕截取</button>
        <input ref="fileInput" hidden type="file" accept="image/*" tabindex="-1" aria-label="选择图片" @change="onFileChange">
      </div>
    </header>
    <div v-if="missingModels.length" class="notice"><span>分析需要模型：{{ missingModels.map(model => model.name).join('、') }}</span>
      <button type="button" :disabled="busy" @click="downloadModels">一键下载模型</button></div>
    <div class="asset-layout">
      <div>
        <div class="image-area" :class="{ dragging, 'has-image': studio.asset }"
          @dragover.prevent="dragging = true" @dragleave.prevent="dragging = false" @drop.prevent="dragging = false; loadFile($event.dataTransfer?.files[0])">
          <img v-if="studio.asset" :src="api().imageUrl(studio.asset.asset.imageUrl)" alt="当前素材">
          <div v-else class="empty-image"><span class="image-symbol" aria-hidden="true">▧</span><p>拖入图片或选择图片</p></div>
        </div>
        <div v-if="assets.length" class="thumbnail-strip" aria-label="素材库">
          <button v-for="asset in assets" :key="asset.sha256" type="button" class="thumbnail" :class="{ selected: studio.asset?.asset.sha256 === asset.sha256 }"
            :aria-label="`选择素材 ${asset.sha256.slice(0, 8)}`" @click="selectAsset(asset.sha256)">
            <img :src="api().imageUrl(asset.imageUrl)" alt="">
          </button>
        </div>
      </div>
      <div class="panel stack">
        <h2>图像分析</h2>
        <label><span class="label-row"><span>标签阈值</span><span class="value">{{ tagThreshold.toFixed(2) }}</span></span><input v-model.number="tagThreshold" type="range" min="0.05" max="0.95" step="0.01"></label>
        <label><span class="label-row"><span>色彩数量</span><span class="value">{{ colorCount }}</span></span><input v-model.number="colorCount" type="range" min="2" max="8" step="1"></label>
        <label class="check"><input v-model="subject" type="checkbox">提取主体色彩</label>
        <label v-if="subject"><span class="label-row"><span>主体阈值</span><span class="value">{{ subjectThreshold.toFixed(2) }}</span></span><input v-model.number="subjectThreshold" type="range" min="0.10" max="0.90" step="0.05"></label>
        <button type="button" class="primary-button" :disabled="busy || !studio.asset" @click="analyze">{{ busy ? '处理中…' : '分析图像' }}</button>
        <div v-if="studio.asset" class="actions wrap"><button type="button" @click="sendToLora(studio.asset.asset.sha256)">加入 LoRA 项目</button>
          <button type="button" @click="removeAsset">删除素材</button></div>
      </div>
    </div>
    <p v-if="message" class="feedback" role="status">{{ message }}</p>
    <template v-if="studio.asset">
      <section v-if="studio.asset.palette?.swatches.length" class="result-section"><h2>色彩</h2>
        <div class="swatches"><button v-for="swatch in studio.asset.palette.swatches" :key="swatch.hex" type="button" class="swatch"
          :class="{ selected: studio.selectedColors.includes(swatch.hex) }" :aria-pressed="studio.selectedColors.includes(swatch.hex)"
          @click="toggle(studio.selectedColors, swatch.hex); copy(swatch.hex)"><span :style="{ background: swatch.hex }"></span><b>{{ swatch.hex }}</b></button></div>
      </section>
      <section v-if="studio.asset.tags.length" class="result-section"><div class="section-heading"><h2>标签</h2>
        <label class="check"><input v-model="underscores" type="checkbox">下划线</label></div>
        <div v-for="(tags, category) in groups" :key="category" class="tag-group"><h3>{{ labels[category] || category }}</h3>
          <div class="tag-list"><button v-for="tag in tags" :key="tag.tag" type="button" class="tag"
            :class="{ selected: studio.selectedTags.includes(tag.tag) }" :aria-pressed="studio.selectedTags.includes(tag.tag)" @click="toggle(studio.selectedTags, tag.tag)">
            <span>{{ formatted(tag.tag) }}</span><small v-if="tag.chinese">{{ tag.chinese }}</small><em v-if="tag.isNsfw" class="nsfw">NSFW</em></button></div>
        </div>
        <div class="actions wrap"><button type="button" :disabled="!studio.selectedTags.length" @click="copy(studio.selectedTags.map(formatted).join(', '))">复制选中标签</button>
          <button type="button" class="primary-button" :disabled="!studio.selectedTags.length && !studio.selectedColors.length"
            @click="sendToPrompt(studio.selectedTags.map(formatted), studio.selectedColors)">送入提示词</button></div>
      </section>
    </template>
    <ScreenCropModal v-if="screenshot" :image="screenshot" @close="screenshot = ''" @crop="importImage($event, 'capture.png')" />
  </section>
</template>
