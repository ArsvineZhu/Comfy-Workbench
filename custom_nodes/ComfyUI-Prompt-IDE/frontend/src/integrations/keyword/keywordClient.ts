import type { ApiResult } from '../../../../contracts/document'
import type { KeywordRequest, TagCandidate } from '../../../../contracts/integrations'
import { requestJson } from '../../http'
import type { KeywordCommand, KeywordReply } from './keyword.worker'
import type { CustomTagOverlay } from './keywordIndex'
import { translationKey } from './normalization'

let worker: Worker | undefined
let nextId = 0
let customSyncedRevision: string | undefined
let customSyncAttempted = false
let customSyncPromise: Promise<void> | undefined
const pending = new Map<number, (reply: KeywordReply) => void>()
type Translation = string | null
type TranslationCallbacks = { resolve: (value: Translation) => void; reject: (reason: unknown) => void }
const translationCache = new Map<string, Promise<Translation>>()
const queuedTranslations = new Map<string, TranslationCallbacks>()

function keywordWorker(): Worker {
  if (worker) return worker
  const index = new Worker(new URL('./keyword.worker.ts', import.meta.url), { type: 'module' })
  index.onmessage = ({ data }: MessageEvent<KeywordReply>) => pending.get(data.id)?.(data)
  index.onerror = (event) => {
    if (worker !== index) return
    index.terminate()
    worker = undefined
    customSyncedRevision = undefined
    for (const [id, reply] of pending) reply({ id, error: event.message || '关键词词典加载失败' })
  }
  worker = index
  return worker
}

async function requestKeywordWorker(command: KeywordCommand, signal?: AbortSignal): Promise<Exclude<KeywordReply, { error: string }>> {
  signal?.throwIfAborted()
  const index = keywordWorker()
  const id = ++nextId
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      signal?.removeEventListener('abort', abort)
      pending.delete(id)
    }
    const abort = () => {
      cleanup()
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', abort, { once: true })
    pending.set(id, (reply) => {
      cleanup()
      if ('error' in reply) reject(new Error(reply.error))
      else resolve(reply)
    })
    try {
      index.postMessage({ id, ...command })
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}

export function fetchCustomTagDictionary(signal?: AbortSignal): Promise<ApiResult<CustomTagOverlay>> {
  return requestJson<CustomTagOverlay>('/prompt-ide/integrations/tags/custom', { signal })
}

async function ensureCustomOverlaySynced(signal?: AbortSignal): Promise<void> {
  if (customSyncAttempted) return
  customSyncPromise ??= (async () => {
    try {
      const result = await fetchCustomTagDictionary()
      if (!result.ok) return
      if (!result.data.entries.length) {
        customSyncAttempted = true
        return
      }
      if (customSyncedRevision === result.data.revision) {
        customSyncAttempted = true
        return
      }
      await requestKeywordWorker({ kind: 'set-custom', overlay: result.data })
      customSyncedRevision = result.data.revision
      customSyncAttempted = true
    } catch {
      // Allow subsequent lookups to retry custom tag overlay sync after transient worker/network errors.
    } finally {
      customSyncPromise = undefined
    }
  })()
  await customSyncPromise
  signal?.throwIfAborted()
}

export async function reloadCustomTagDictionary(signal?: AbortSignal): Promise<ApiResult<CustomTagOverlay>> {
  const result = await fetchCustomTagDictionary(signal)
  if (!result.ok) return result
  customSyncAttempted = true
  const overlay = result.data.entries.length ? result.data : null
  const reply = await requestKeywordWorker({ kind: 'set-custom', overlay }, signal)
  if (reply.kind !== 'set-custom') throw new Error('关键词词典响应无效')
  customSyncedRevision = overlay?.revision
  translationCache.clear()
  return result
}

export async function searchKeywords(request: KeywordRequest, signal?: AbortSignal): Promise<TagCandidate[]> {
  await ensureCustomOverlaySynced(signal)
  const reply = await requestKeywordWorker({ kind: 'search', request }, signal)
  if (reply.kind !== 'search') throw new Error('关键词词典响应无效')
  return reply.candidates
}

async function flushTranslations() {
  const batch = [...queuedTranslations]
  queuedTranslations.clear()
  try {
    await ensureCustomOverlaySynced()
    const reply = await requestKeywordWorker({ kind: 'translations', keys: batch.map(([key]) => key) })
    if (reply.kind !== 'translations' || reply.values.length !== batch.length) throw new Error('关键词释义响应无效')
    batch.forEach(([, callback], index) => callback.resolve(reply.values[index] ?? null))
  } catch (error) {
    for (const [key, callback] of batch) {
      translationCache.delete(key)
      callback.reject(error)
    }
  }
}

function lookupTranslation(tag: string): Promise<Translation> {
  const key = translationKey(tag)
  if (!key) return Promise.resolve(null)
  const known = translationCache.get(key)
  if (known) return known
  const awaiting = new Promise<Translation>((resolve, reject) => {
    queuedTranslations.set(key, { resolve, reject })
    if (queuedTranslations.size === 1) queueMicrotask(() => { void flushTranslations() })
  })
  translationCache.set(key, awaiting)
  return awaiting
}

export async function lookupKeywordTranslations(tags: Iterable<string>): Promise<ReadonlyMap<string, Translation>> {
  const entries = await Promise.all([...new Set(tags)].map(async (tag) => [tag, await lookupTranslation(tag)] as const))
  return new Map(entries)
}
