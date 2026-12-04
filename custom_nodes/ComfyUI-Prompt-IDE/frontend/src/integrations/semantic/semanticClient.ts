import type { ApiResult } from '../../../../contracts/document'
import type { CandidatePage, IntegrationStatus, ProviderStatus, RelatedRequest, SemanticRequest } from '../../../../contracts/integrations'
import { requestJson } from '../../http'
import { failure, jsonRequest, success } from '../upstream'

const prefix = '/prompt-ide/integrations'

export function integrationStatus(signal?: AbortSignal) {
  return requestJson<IntegrationStatus>(`${prefix}/status`, { signal })
}

export function semanticAction(action: 'install' | 'start' | 'stop', signal?: AbortSignal) {
  return requestJson<ProviderStatus>(`${prefix}/semantic/${action}`, jsonRequest({}, signal))
}

export function semanticSettings(signal?: AbortSignal) {
  return requestJson<{ port: number }>(`${prefix}/semantic/settings`, { signal })
}

export function saveSemanticSettings(port: number, signal?: AbortSignal) {
  return requestJson<{ port: number }>(`${prefix}/semantic/settings`, jsonRequest({ port }, signal))
}

export function waitForStatusInterval(signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const complete = () => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }
    const abort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(complete, 1000)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

async function providerStatus(signal?: AbortSignal): Promise<ApiResult<ProviderStatus>> {
  const result = await integrationStatus(signal)
  if (!result.ok) return result
  const provider = result.data.providers.find(({ id }) => id === 'semantic')
  return provider ? success(provider) : failure('PROVIDER_UNAVAILABLE', '无法读取中文语义检索状态。')
}

export async function ensureSemanticReady(
  signal?: AbortSignal,
  update?: (status: ProviderStatus) => void,
): Promise<ApiResult<ProviderStatus>> {
  let current = await providerStatus(signal)
  while (current.ok) {
    const { data } = current
    update?.(data)
    if (data.state === 'ready') return current
    if (data.state === 'idle') {
      current = await semanticAction('start', signal)
      continue
    }
    if (data.state === 'error' && data.error) return { ok: false, error: data.error }
    if (data.state !== 'loading' || !data.installedRevision) {
      return failure('PROVIDER_NOT_INSTALLED', '请先启用中文语义检索。')
    }
    try {
      await waitForStatusInterval(signal)
    } catch {
      return failure('REQUEST_ABORTED', '请求已取消。', { retryable: false })
    }
    current = await providerStatus(signal)
    if (current.ok && current.data.state === 'idle') {
      return failure('REQUEST_ABORTED', '语义服务已停止。', { retryable: false })
    }
  }
  return current
}

async function query(
  operation: 'search' | 'related',
  input: SemanticRequest | RelatedRequest,
  signal?: AbortSignal,
  update?: (status: ProviderStatus) => void,
): Promise<ApiResult<CandidatePage>> {
  const ready = await ensureSemanticReady(signal, update)
  if (!ready.ok) return ready
  return requestJson(`${prefix}/${operation}`, jsonRequest(input, signal))
}

export function searchSemantic(request: SemanticRequest, signal?: AbortSignal, update?: (status: ProviderStatus) => void) {
  return query('search', request, signal, update)
}

export function relatedTags(request: RelatedRequest, signal?: AbortSignal, update?: (status: ProviderStatus) => void) {
  return query('related', request, signal, update)
}
