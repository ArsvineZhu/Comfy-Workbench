import type { ApiResult, ItemDraft } from '../../../../contracts/document'
import type { ModelCandidate } from '../../../../contracts/integrations'
import { failure, success } from '../upstream'

export function resolveModelInput(model: ModelCandidate, options: string[]): ApiResult<{ value: string }> {
  const normalPath = (path: string) => path.replaceAll('\\', '/')
  const path = normalPath(model.relativePath)
  const matches = options.filter((option) => normalPath(option) === path)
  if (matches.length > 1) {
    return failure('MODEL_AMBIGUOUS', '当前加载器中有多个同路径选项。', { retryable: false })
  }
  const value = matches[0]
  return value === undefined
    ? failure('MODEL_NOT_IN_HOST', `当前加载器没有 ${model.relativePath}。`, { retryable: false })
    : success({ value })
}

export function triggerWordDrafts(model: ModelCandidate, selectedWords: string[]): ItemDraft[] {
  return selectedWords.map((raw) => ({
    raw,
    interpretation: { kind: 'opaque' },
    origin: { kind: 'model-trigger', provider: model.provider, modelId: model.id },
  }))
}
