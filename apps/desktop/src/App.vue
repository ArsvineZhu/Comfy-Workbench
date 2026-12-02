<script setup lang="ts">
import { invoke } from '@tauri-apps/api/core'
import { onMounted, onUnmounted, ref } from 'vue'
import { loadBackendConfig, StudioApiClient } from './api/client'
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
const active = ref(0)
const theme = ref(document.documentElement.dataset.pieTheme === 'dark' ? 'dark' : 'light')
const connected = ref(false)
const systemTheme = window.matchMedia('(prefers-color-scheme: dark)')
let timer: ReturnType<typeof setInterval> | undefined
let client: StudioApiClient | undefined
let checking = false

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
  if (checking) return
  checking = true
  try {
    if (window.__TAURI_INTERNALS__) connected.value = await invoke<boolean>('ping_backend')
    else if (client) connected.value = (await client.ping()).ok
  } catch {
    connected.value = false
  } finally {
    checking = false
  }
}

onMounted(async () => {
  systemTheme.addEventListener('change', followSystemTheme)
  try {
    client = new StudioApiClient(await loadBackendConfig())
  } catch {
    connected.value = false
  }
  await checkConnection()
  timer = setInterval(checkConnection, 5000)
})
onUnmounted(() => {
  systemTheme.removeEventListener('change', followSystemTheme)
  if (timer) clearInterval(timer)
})
</script>

<template>
  <div class="studio prompt-ide">
    <aside class="sidebar">
      <div class="brand"><span class="brand-mark" aria-hidden="true">✦</span> ComfyStudio</div>
      <nav aria-label="主导航" class="navigation">
        <button v-for="(section, index) in sections" :key="section.label" type="button"
          class="nav-item" :class="{ selected: active === index }"
          :aria-current="active === index ? 'page' : undefined" @click="active = index">
          <span class="nav-icon" aria-hidden="true">{{ section.icon }}</span>{{ section.label }}
        </button>
      </nav>
      <div class="sidebar-footer">
        <button type="button" class="theme-button" @click="toggleTheme">
          <span aria-hidden="true">{{ theme === 'dark' ? '☾' : '☼' }}</span>
          {{ theme === 'dark' ? '深色' : '浅色' }}
        </button>
        <div class="connection"><span class="connection-dot" :class="{ connected }" aria-hidden="true"></span>
          {{ connected ? '本地服务已连接' : '等待本地服务' }}
        </div>
      </div>
    </aside>
    <main class="content"><KeepAlive><component :is="sections[active].component" /></KeepAlive></main>
  </div>
</template>
