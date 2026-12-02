<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { loadBackendConfig, StudioApiClient } from './api/client'
import { studio } from './state/studio'
import AssetsView from './views/AssetsView.vue'
import PromptsView from './views/PromptsView.vue'
import InstancesView from './views/InstancesView.vue'
import LoraView from './views/LoraView.vue'

const sections = [
  { label: '素材与视觉', icon: '▧', component: AssetsView },
  { label: '提示词', icon: '≡', component: PromptsView },
  { label: '实例与出图', icon: '◫', component: InstancesView },
  { label: 'LoRA 工坊', icon: '◇', component: LoraView },
] as const
const theme = ref(document.documentElement.dataset.pieTheme === 'dark' ? 'dark' : 'light')
const systemTheme = window.matchMedia('(prefers-color-scheme: dark)')
let timer: ReturnType<typeof setTimeout> | undefined
let checking = false
let disposed = false

function toggleTheme() {
  theme.value = theme.value === 'dark' ? 'light' : 'dark'
  document.documentElement.dataset.pieTheme = theme.value
  const preferred = systemTheme.matches ? 'dark' : 'light'
  if (theme.value === preferred) localStorage.removeItem('comfy-studio-theme')
  else localStorage.setItem('comfy-studio-theme', theme.value)
}
function followSystemTheme(event: MediaQueryListEvent) {
  if (localStorage.getItem('comfy-studio-theme')) return
  theme.value = event.matches ? 'dark' : 'light'
  document.documentElement.dataset.pieTheme = theme.value
}
async function checkConnection() {
  if (checking || !studio.client || disposed) return
  checking = true
  try { studio.connected = (await studio.client.ping()).ok }
  catch { studio.connected = false }
  finally { checking = false }
}
function scheduleCheck() {
  if (disposed) return
  timer = setTimeout(async () => {
    await checkConnection()
    scheduleCheck()
  }, studio.connected ? 5000 : 400)
}
onMounted(async () => {
  systemTheme.addEventListener('change', followSystemTheme)
  try { studio.client = new StudioApiClient(await loadBackendConfig()) } catch { studio.connected = false }
  await checkConnection()
  scheduleCheck()
})
onUnmounted(() => {
  disposed = true
  systemTheme.removeEventListener('change', followSystemTheme)
  if (timer) clearTimeout(timer)
})
</script>

<template>
  <div class="studio prompt-ide">
    <aside class="sidebar">
      <div class="brand"><span class="brand-mark" aria-hidden="true">✦</span> ComfyStudio</div>
      <nav aria-label="主导航" class="navigation">
        <button v-for="(section, index) in sections" :key="section.label" type="button"
          class="nav-item" :class="{ selected: studio.activeTab === index }"
          :aria-current="studio.activeTab === index ? 'page' : undefined" @click="studio.activeTab = index">
          <span class="nav-icon" aria-hidden="true">{{ section.icon }}</span>{{ section.label }}
        </button>
      </nav>
      <div class="sidebar-footer">
        <button type="button" class="theme-button" @click="toggleTheme">
          <span aria-hidden="true">{{ theme === 'dark' ? '☾' : '☼' }}</span>{{ theme === 'dark' ? '深色' : '浅色' }}
        </button>
        <div class="connection"><span class="connection-dot" :class="{ connected: studio.connected }" aria-hidden="true"></span>
          {{ studio.connected ? '本地服务已连接' : '等待本地服务' }}
        </div>
      </div>
    </aside>
    <main class="content"><KeepAlive><component :is="sections[studio.activeTab].component" /></KeepAlive></main>
  </div>
</template>
