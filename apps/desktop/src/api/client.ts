import { invoke } from '@tauri-apps/api/core'

export interface BackendConfig {
  baseUrl: string
  token: string
}

export interface BackendHealth {
  ok: boolean
  version?: string
  activeWorkers?: string[]
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown
  }
}

export async function loadBackendConfig(): Promise<BackendConfig> {
  if (window.__TAURI_INTERNALS__) {
    return invoke<BackendConfig>('get_backend_config')
  }
  return { baseUrl: 'http://127.0.0.1:8765', token: '' }
}

export class StudioApiClient {
  constructor(private readonly config: BackendConfig) {}

  async ping(): Promise<BackendHealth> {
    const headers = new Headers()
    if (this.config.token) headers.set('Authorization', `Bearer ${this.config.token}`)
    const response = await fetch(`${this.config.baseUrl.replace(/\/$/, '')}/health`, { headers })
    if (!response.ok) throw new Error(`Local service returned ${response.status}`)
    return await response.json() as BackendHealth
  }
}
