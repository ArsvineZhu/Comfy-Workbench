<script setup lang="ts">
import { invoke } from '@tauri-apps/api/core'
import { ref } from 'vue'

const image = ref('')
const message = ref('')
const fileInput = ref<HTMLInputElement | null>(null)
const dragging = ref(false)

async function readClipboard() {
  message.value = ''
  if (!window.__TAURI_INTERNALS__) {
    message.value = '请在桌面应用中读取剪贴板'
    return
  }
  try {
    const png = await invoke<string | null>('read_clipboard_image_png')
    if (png) image.value = `data:image/png;base64,${png}`
    else message.value = '剪贴板中没有图片'
  } catch {
    message.value = '无法读取剪贴板，请重试'
  }
}

function loadFile(file: File | undefined) {
  if (!file) return
  if (!file.type.startsWith('image/')) {
    message.value = '请选择图片文件'
    return
  }
  const reader = new FileReader()
  reader.onload = () => {
    if (typeof reader.result === 'string') image.value = reader.result
  }
  reader.onerror = () => { message.value = '无法读取图片，请重试' }
  message.value = ''
  reader.readAsDataURL(file)
}

function onFileChange(event: Event) {
  const target = event.target
  if (target instanceof HTMLInputElement) {
    loadFile(target.files?.[0])
    target.value = ''
  }
}

function onDrop(event: DragEvent) {
  dragging.value = false
  loadFile(event.dataTransfer?.files[0])
}
</script>

<template>
  <section class="view">
    <header class="view-header">
      <div><h1>素材与视觉</h1><p>从一张图片开始</p></div>
      <div class="actions">
        <button type="button" @click="fileInput?.click()">选择图片</button>
        <button type="button" class="primary-button" @click="readClipboard">读取剪贴板</button>
        <input ref="fileInput" class="pie-sr-only" type="file" accept="image/*" tabindex="-1"
          aria-label="选择图片" @change="onFileChange">
      </div>
    </header>
    <div class="image-area" :class="{ dragging, 'has-image': image }"
      @dragover.prevent="dragging = true" @dragleave.prevent="dragging = false" @drop.prevent="onDrop">
      <img v-if="image" :src="image" alt="所选图片预览">
      <div v-else class="empty-image">
        <span class="image-symbol" aria-hidden="true">▧</span>
        <p>拖入图片或读取剪贴板开始分析</p>
      </div>
    </div>
    <p v-if="message" class="feedback" role="status">{{ message }}</p>
  </section>
</template>
