<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'

const props = defineProps<{ image: string }>()
const emit = defineEmits<{ close: []; crop: [imageBase64: string] }>()
const dialog = ref<HTMLDialogElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const start = ref<{ x: number; y: number } | null>(null)
const end = ref<{ x: number; y: number } | null>(null)
let source: HTMLImageElement
const rectangle = computed(() => {
  if (!start.value || !end.value) return null
  return { x: Math.min(start.value.x, end.value.x), y: Math.min(start.value.y, end.value.y),
    width: Math.abs(start.value.x - end.value.x), height: Math.abs(start.value.y - end.value.y) }
})
function point(event: PointerEvent) {
  const element = canvas.value!
  const rect = element.getBoundingClientRect()
  return { x: Math.max(0, Math.min(element.width, (event.clientX - rect.left) * element.width / rect.width)),
    y: Math.max(0, Math.min(element.height, (event.clientY - rect.top) * element.height / rect.height)) }
}
function draw() {
  const element = canvas.value!
  const ctx = element.getContext('2d')!
  ctx.drawImage(source, 0, 0)
  const selection = rectangle.value
  if (selection && selection.width > 0 && selection.height > 0) {
    ctx.fillStyle = 'rgba(0,0,0,.42)'
    ctx.fillRect(0, 0, element.width, element.height)
    ctx.drawImage(source, selection.x, selection.y, selection.width, selection.height, selection.x, selection.y, selection.width, selection.height)
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = Math.max(2, element.width / 700)
    ctx.strokeRect(selection.x, selection.y, selection.width, selection.height)
  }
}
function pointerDown(event: PointerEvent) {
  if (!source?.complete || !source.naturalWidth) return
  start.value = point(event); end.value = start.value
  canvas.value?.setPointerCapture(event.pointerId)
  draw()
}
function pointerMove(event: PointerEvent) {
  if (!start.value || !canvas.value?.hasPointerCapture(event.pointerId)) return
  end.value = point(event); draw()
}
function finish() {
  const selection = rectangle.value
  if (!selection || selection.width < 1 || selection.height < 1) return
  const output = document.createElement('canvas')
  output.width = Math.round(selection.width); output.height = Math.round(selection.height)
  output.getContext('2d')!.drawImage(source, selection.x, selection.y, selection.width, selection.height, 0, 0, output.width, output.height)
  emit('crop', output.toDataURL('image/png').split(',')[1]!)
  dialog.value?.close()
}
onMounted(async () => {
  dialog.value?.showModal()
  source = new Image()
  source.onload = async () => {
    await nextTick()
    if (!canvas.value) return
    canvas.value.width = source.naturalWidth; canvas.value.height = source.naturalHeight
    draw()
  }
  source.src = props.image
})
</script>

<template>
  <dialog ref="dialog" class="crop-dialog" aria-labelledby="crop-title" @close="emit('close')">
    <header class="dialog-header"><div><h1 id="crop-title">截取屏幕</h1><p>拖动选择要导入的区域</p></div>
      <button type="button" aria-label="关闭" @click="dialog?.close()">✕</button>
    </header>
    <canvas ref="canvas" class="crop-canvas" aria-label="屏幕截图，拖动选择区域"
      @pointerdown="pointerDown" @pointermove="pointerMove" />
    <div class="actions dialog-actions"><button type="button" @click="dialog?.close()">取消</button>
      <button type="button" class="primary-button" :disabled="!rectangle || rectangle.width < 1 || rectangle.height < 1" @click="finish">导入选区</button>
    </div>
  </dialog>
</template>
