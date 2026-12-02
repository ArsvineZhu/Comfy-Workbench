import { reactive } from 'vue'
import { StudioApiClient } from '../api/client'
import type { AssetDetail, Instance, PromptInput } from '../api/types'

export const studio = reactive({
  client: null as StudioApiClient | null,
  connected: false,
  activeTab: 0,
  asset: null as AssetDetail | null,
  selectedTags: [] as string[],
  selectedColors: [] as string[],
  draft: null as PromptInput | null,
  runPrompt: null as PromptInput | null,
  activeInstanceUrl: '',
  instances: [] as Instance[],
  loraAssetSha256: '',
})

export function api(): Pick<StudioApiClient, keyof StudioApiClient> {
  if (!studio.client) throw new Error('本地服务尚未连接')
  return studio.client
}

export function sendToPrompt(tags: string[], colors: string[]) {
  const parts = [...tags, ...colors]
  studio.draft = { id: null, title: '', positive: parts.join(', '), negative: '', notes: '', linkedAssets: studio.asset ? [studio.asset.asset.sha256] : [] }
  studio.activeTab = 1
}

export function sendToRun(prompt: PromptInput) {
  studio.runPrompt = { ...prompt }
  studio.activeTab = 2
}

export function sendToLora(sha256: string) {
  studio.loraAssetSha256 = sha256
  studio.activeTab = 3
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

