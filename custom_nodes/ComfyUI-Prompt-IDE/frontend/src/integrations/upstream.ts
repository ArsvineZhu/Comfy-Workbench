import type { ApiError, ApiResult } from '../../../contracts/document'
import { fetchApi } from '../http'

export function success<T>(data: T): ApiResult<T> {
  return { ok: true, data }
}

export function failure(code: string, message: string, options: Partial<Omit<ApiError, 'code' | 'message'>> = {}): ApiResult<never> {
  return { ok: false, error: { code, message, retryable: true, ...options } }
}

export function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length ? value : undefined
}

export function textList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : []
}

export function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function pathWithQuery(path: string, parameters: Record<string, string | number | boolean | undefined>): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(parameters)) {
    if (value !== undefined) query.set(key, String(value))
  }
  return query.size ? `${path}?${query}` : path
}

export function sameOriginUrl(value: string): string | undefined {
  try {
    const url = new URL(value, location.origin)
    if ((url.protocol === 'http:' || url.protocol === 'https:') && url.origin === location.origin) {
      return url.pathname + url.search
    }
  } catch { /* Invalid upstream preview URL. */ }
  return undefined
}

let resolveAssetUrl = (path: string) => path

export function configureAssetUrl(resolve: (path: string) => string) {
  resolveAssetUrl = resolve
}

export function assetUrl(path: string): string {
  return resolveAssetUrl(path)
}

export async function upstreamJson(
  path: string,
  init?: RequestInit,
) {
  try {
    const response = await fetchApi(path, { credentials: 'same-origin', ...init })
    const data = object(await response.json().catch(() => undefined))
    return success({ response, data })
  } catch {
    if (init?.signal?.aborted) return failure('REQUEST_ABORTED', '请求已取消。', { retryable: false })
    return failure('PROVIDER_UNAVAILABLE', '无法连接扩展，请重试。')
  }
}

export function jsonRequest(body: unknown, signal?: AbortSignal, headers?: Record<string, string>): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal,
  }
}
