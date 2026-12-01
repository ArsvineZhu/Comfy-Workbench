import type { ApiResult, FrozenPromptDocument } from '../../../contracts/document'
import { freezeDocument, importRawPrompt } from '../document/compile'
import { newId } from '../document/model'
import { requestJson } from '../http'
import type { ComfyApi } from './host'
import type { GenerationRun, PreparedRun, RunPage, RunSummary, SubmissionEvent } from './runTypes'

export type ExecutedOutputFile = { filename: string; subfolder: string; type: 'output' }
export type ExecutedOutputsListener = (files: ExecutedOutputFile[]) => Promise<void> | void

const path = '/prompt-ide/runs'
const listeners = new Set<() => void>()
const outputListeners = new Set<ExecutedOutputsListener>()
const matchingPrompts = new Set<string>()

function changed() { for (const listener of listeners) listener() }

function json(method: string, body: unknown): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
}

export function listRuns(cursor?: string, limit = 50): Promise<ApiResult<RunPage>> {
  const params = new URLSearchParams({ limit: String(limit) })
  if (cursor) params.set('cursor', cursor)
  return requestJson(`${path}?${params}`)
}

export function getRun(id: string): Promise<ApiResult<GenerationRun>> {
  return requestJson(`${path}/${encodeURIComponent(id)}`)
}

export async function prepareRun(id: string, run: PreparedRun): Promise<ApiResult<GenerationRun>> {
  const result = await requestJson<GenerationRun>(`${path}/${id}`, json('PUT', run))
  if (result.ok) changed()
  return result
}

export async function recordSubmission(id: string, event: SubmissionEvent) {
  if (event.kind === 'accepted') matchingPrompts.add(event.promptId)
  const result = await requestJson<GenerationRun>(`${path}/${id}/submission`, json('POST', event))
  changed()
  return result
}

export async function reconcileHistory(): Promise<ApiResult<RunSummary[]>> {
  const result = await requestJson<RunSummary[]>(`${path}/reconcile`, json('POST', {}))
  if (result.ok) {
    for (const run of result.data) if (run.promptId) matchingPrompts.add(run.promptId)
    changed()
  }
  return result
}

export function watchRuns(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function onExecutedOutputs(listener: ExecutedOutputsListener): () => void {
  outputListeners.add(listener)
  return () => { outputListeners.delete(listener) }
}

async function notifyExecutedOutputs(promptId: string, files: ExecutedOutputFile[]) {
  if (!matchingPrompts.has(promptId)) await reconcileHistory()
  if (!matchingPrompts.has(promptId)) return
  for (const listener of outputListeners) {
    await listener(files)
  }
}

export function connectRunEvents(api: ComfyApi) {
  api.addEventListener('reconnected', () => { void reconcileHistory() })
  for (const name of ['execution_start', 'executed', 'execution_success', 'execution_error', 'execution_interrupted']) {
    api.addEventListener(name, event => {
      const detail = (event as CustomEvent<{
        prompt_id?: string
        output?: { images?: Array<{ filename?: unknown; subfolder?: unknown; type?: unknown }> }
      }>).detail
      if (!detail?.prompt_id) return
      if (matchingPrompts.has(detail.prompt_id)) changed()
      if (name !== 'executed' || !Array.isArray(detail.output?.images)) return
      const files = detail.output.images.flatMap(image =>
        image?.type === 'output' && typeof image.filename === 'string' && typeof image.subfolder === 'string'
          ? [{ filename: image.filename, subfolder: image.subfolder, type: 'output' as const }]
          : [])
      if (files.length && outputListeners.size) {
        void notifyExecutedOutputs(detail.prompt_id, files).catch((error) => {
          console.warn('[PromptIDE] Failed to notify executed output listeners:', error)
        })
      }
    })
  }
  void reconcileHistory()
}

export function runSnapshot(run: GenerationRun, nodeExecutionId?: string): FrozenPromptDocument | null {
  const document = nodeExecutionId
    ? run.documents.find(item => item.nodeExecutionId === nodeExecutionId)
    : run.documents.length === 1 ? run.documents[0] : undefined
  if (!document) return null
  const { freeze } = document
  const actual = run.actualPrompt?.[document.nodeExecutionId]?.inputs
  if (!actual || typeof actual.positive !== 'string' || typeof actual.negative !== 'string' ||
      (actual.positive === freeze.positive && actual.negative === freeze.negative)) return freeze
  const origin = { kind: 'import' as const, source: 'generation', workflowId: run.workflowId, nodeId: document.nodeExecutionId }
  return freezeDocument(importRawPrompt({
    positive: actual.positive, negative: actual.negative, origin: {
      positive: { ...origin, field: 'positive' }, negative: { ...origin, field: 'negative' },
    },
  }, { documentId: freeze.document.id, title: freeze.document.title, newId }),
  { freezeId: newId(), createdAt: new Date().toISOString() })
}
