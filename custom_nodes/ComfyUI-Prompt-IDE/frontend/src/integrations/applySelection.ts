import type { ApiResult, DocumentStore, EditResult, HostInputChange, InsertTarget } from '../../../contracts/document'
import type { HostInputs, HostTarget } from '../../../contracts/host'
import type { ImageCandidate, ModelCandidate, StagedInput } from '../../../contracts/integrations'
import { resolveModelInput, triggerWordDrafts } from './loraManager/modelBinding'
import { stageImage } from './majoor/majoorClient'
import { failure, object, success, text } from './upstream'

export interface IntegrationHostInputs extends HostInputs {
  options(target: HostTarget): string[];
}

export function editResult(result: EditResult): ApiResult<undefined> {
  return result.ok ? success(undefined) : failure(result.reason.code, result.reason.message, { retryable: false })
}

function hostFailure(error: unknown) {
  const details = object(error)
  return failure(text(details?.code) ?? 'PROVIDER_UNAVAILABLE',
    error instanceof Error ? error.message : '当前工作流输入暂时不可用。', { retryable: false })
}

function checkWorkflow(target: HostTarget, store: DocumentStore): ApiResult<never> | undefined {
  if (target.workflowId !== store.session.binding.workflowId) {
    return failure('WORKFLOW_CHANGED', '当前工作流已切换，请重新选择应用目标。', { retryable: false })
  }
  return undefined
}

export function applyTriggerWords(
  store: DocumentStore, target: InsertTarget | null, model: ModelCandidate, selectedWords: string[],
): ApiResult<undefined> {
  if (!target) return failure('INVALID_TARGET', '请在编辑器选择要插入触发词的分组。', { retryable: false })
  return editResult(store.dispatch({ type: 'insert-items', target, items: triggerWordDrafts(model, selectedWords) }))
}

export function applyModelSelection(
  store: DocumentStore,
  host: IntegrationHostInputs,
  selection: {
    model: ModelCandidate;
    target: HostTarget;
    insertTarget: InsertTarget | null;
    words: string[];
    weights: Array<{ target: HostTarget; value: number }>;
  },
): ApiResult<undefined> {
  const { model, target, insertTarget, words, weights } = selection
  const wrongWorkflow = checkWorkflow(target, store) ?? weights.map((weight) => checkWorkflow(weight.target, store)).find(Boolean)
  if (wrongWorkflow) return wrongWorkflow
  if (words.length && !insertTarget) {
    return failure('INVALID_TARGET', '请在编辑器选择要插入触发词的分组。', { retryable: false })
  }
  try {
    const modelInput = resolveModelInput(model, host.options(target))
    if (!modelInput.ok) return modelInput
    const changes: HostInputChange[] = [{ target, before: host.readHostInput(target), after: modelInput.data.value }]
    for (const weight of weights) {
      changes.push({ target: weight.target, before: host.readHostInput(weight.target), after: weight.value })
    }
    return editResult(store.dispatchCombined(words.length && insertTarget
      ? { type: 'insert-items', target: insertTarget, items: triggerWordDrafts(model, words) }
      : null, changes))
  } catch (error) {
    return hostFailure(error)
  }
}

export async function applyReference(
  image: ImageCandidate,
  target: HostTarget,
  store: DocumentStore,
  host: HostInputs,
  signal?: AbortSignal,
): Promise<ApiResult<StagedInput>> {
  const wrongWorkflow = checkWorkflow(target, store)
  if (wrongWorkflow) return wrongWorkflow
  try {
    const before = host.readHostInput(target)
    host.validateHostInput(target, before)
    const staged = await stageImage(image, signal)
    if (!staged.ok) return staged
    if (signal?.aborted) return failure('REQUEST_ABORTED', '请求已取消。', { retryable: false })
    const changedWorkflow = checkWorkflow(target, store)
    if (changedWorkflow) return changedWorkflow
    host.readHostInput(target)
    const applied = editResult(store.dispatchCombined(null, [{ target, before, after: staged.data.widgetValue }]))
    return applied.ok ? staged : applied
  } catch (error) {
    return hostFailure(error)
  }
}
