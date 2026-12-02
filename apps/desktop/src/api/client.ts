import { invoke } from '@tauri-apps/api/core'
import type { Asset, AssetDetail, BackendConfig, BackendHealth, Instance, LoraDetail, LoraItemInput, LoraProject, ModelStatus, PromptInput, PromptWork, Run, RunInput, SearchTag, TrainPlan } from './types'

declare global { interface Window { __TAURI_INTERNALS__?: unknown } }

export async function loadBackendConfig(): Promise<BackendConfig> {
  if (window.__TAURI_INTERNALS__) return invoke<BackendConfig>('get_backend_config')
  return { baseUrl: 'http://127.0.0.1:8765', token: '' }
}

export class StudioApiClient {
  constructor(private readonly config: BackendConfig) {}

  private async request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const headers = new Headers()
    if (this.config.token) headers.set('Authorization', `Bearer ${this.config.token}`)
    if (body !== undefined) headers.set('Content-Type', 'application/json')
    const response = await fetch(`${this.config.baseUrl.replace(/\/$/, '')}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!response.ok) {
      const text = await response.text()
      let detail = text
      try {
        const payload: unknown = JSON.parse(text)
        if (payload && typeof payload === 'object') {
          if ('error' in payload && typeof payload.error === 'string') detail = payload.error
          else if ('detail' in payload && typeof payload.detail === 'string') detail = payload.detail
        }
      } catch { /* Some services return plain text. */ }
      throw new Error(detail || `本地服务返回 ${response.status}`)
    }
    return await response.json() as T
  }

  imageUrl(path: string | null): string {
    if (!path) return ''
    const url = new URL(path, this.config.baseUrl)
    if (this.config.token) url.searchParams.set('token', this.config.token)
    return url.toString()
  }
  ping() { return this.request<BackendHealth>('/health') }
  models() { return this.request<{ models: ModelStatus[] }>('/api/models/status') }
  downloadModel(id: string) { return this.request<{ ok: boolean; model: ModelStatus }>('/api/models/download', 'POST', { id }) }
  assets() { return this.request<{ assets: Asset[] }>('/api/assets') }
  importAsset(input: { imageBase64: string; filename: string } | { path: string }) { return this.request<{ asset: Asset }>('/api/assets/import', 'POST', input) }
  asset(sha256: string) { return this.request<AssetDetail>(`/api/assets/${encodeURIComponent(sha256)}`) }
  deleteAsset(sha256: string) { return this.request<{ ok: boolean }>(`/api/assets/${encodeURIComponent(sha256)}`, 'DELETE') }
  analyze(sha256: string, options: { threshold: number; colorCount: number; useSubjectMask: boolean }) { return this.request<AssetDetail>(`/api/vision/analyze/${encodeURIComponent(sha256)}`, 'POST', options) }
  searchTags(query: string) { return this.request<{ items: SearchTag[] }>(`/api/vision/tags/search?q=${encodeURIComponent(query)}&limit=30`) }
  prompts() { return this.request<{ works: PromptWork[] }>('/api/prompts') }
  savePrompt(work: PromptInput) { return this.request<{ work: PromptWork }>('/api/prompts', 'POST', work) }
  deletePrompt(id: string) { return this.request<{ ok: boolean }>(`/api/prompts/${encodeURIComponent(id)}`, 'DELETE') }
  pushPrompt(input: { instanceUrl: string; positive: string; negative: string; title: string | null }) { return this.request<{ ok: boolean; detail: string }>('/api/prompts/push-comfyui', 'POST', input) }
  instances() { return this.request<{ instances: Instance[] }>('/api/instances') }
  runWorkflow(input: RunInput) { return this.request<{ run: Run; outputAsset: Asset | null }>('/api/workflows/run', 'POST', input) }
  runs() { return this.request<{ runs: Run[] }>('/api/runs') }
  projects() { return this.request<{ projects: LoraProject[] }>('/api/lora/projects') }
  createProject(input: { name: string; preset: 'locon' | 'lora'; triggerWord: string }) { return this.request<{ project: LoraProject }>('/api/lora/projects', 'POST', input) }
  project(name: string) { return this.request<LoraDetail>(`/api/lora/projects/${encodeURIComponent(name)}`) }
  saveItem(name: string, item: LoraItemInput) { return this.request<{ ok: boolean }>(`/api/lora/projects/${encodeURIComponent(name)}/items`, 'POST', item) }
  tagProject(name: string) { return this.request<{ newlyTagged: number; cachedHits: number; failed: number }>(`/api/lora/projects/${encodeURIComponent(name)}/tag`, 'POST', {}) }
  auditProject(name: string) { return this.request<{ auditReport: string }>(`/api/lora/projects/${encodeURIComponent(name)}/audit`, 'POST', {}) }
  prepareProject(name: string) { return this.request<{ preparedCount: number; downscaledCount: number; skippedExcluded: number; skippedCorrupt: number; auditReport: string }>(`/api/lora/projects/${encodeURIComponent(name)}/prepare`, 'POST', {}) }
  planProject(name: string, preset: string, targetSteps: number) { return this.request<{ plan: TrainPlan }>(`/api/lora/projects/${encodeURIComponent(name)}/plan`, 'POST', { preset, targetSteps }) }
}
