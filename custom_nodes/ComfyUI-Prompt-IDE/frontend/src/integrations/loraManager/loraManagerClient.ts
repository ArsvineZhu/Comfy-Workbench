import type { ApiResult } from '../../../../contracts/document'
import type { ModelCandidate, ModelDetails, ModelKind, ModelPage, ModelQuery, ProviderStatus } from '../../../../contracts/integrations'
import { pathWithQuery } from '../../http'
import { failure, finite, object, sameOriginUrl, success, text, textList, upstreamJson } from '../upstream'

function prefix(kind: ModelKind) {
  return kind === 'lora' ? '/api/lm/loras' : '/api/lm/checkpoints'
}

function decodeModel(value: unknown, kind: ModelKind): ModelCandidate | undefined {
  const item = object(value)
  const filePath = text(item?.file_path)
  const fileName = filePath?.replaceAll('\\', '/').split('/').at(-1)
  if (!item || !filePath || !fileName) return
  const folder = text(item.folder) ?? ''
  const preview = text(item.preview_url)
  return {
    provider: 'lora-manager', id: `${kind}:${filePath}`, kind,
    name: text(item.model_name) ?? text(item.file_name) ?? fileName,
    fileName, folder, filePath, relativePath: folder ? `${folder}/${fileName}` : fileName,
    previewUrl: preview === undefined ? undefined : sameOriginUrl(preview),
    baseModel: text(item.base_model), sha256: text(item.sha256),
    triggerWords: textList(object(item.civitai)?.trainedWords), tags: textList(item.tags),
    favorite: item.favorite === true,
  }
}

export async function listModels(query: ModelQuery, signal?: AbortSignal): Promise<ApiResult<ModelPage>> {
  const path = pathWithQuery(`${prefix(query.kind)}/list`, {
    page: Math.max(1, query.page), page_size: Math.min(100, Math.max(1, query.pageSize)),
    search: query.query || undefined, sort_by: 'name', base_model: query.baseModel || undefined,
    search_filename: true, search_modelname: true, search_trigger_words: true,
  })
  const result = await upstreamJson(path, { signal })
  if (!result.ok) return result
  const { data, response } = result.data
  if (response.status === 404) {
    return failure('PROVIDER_NOT_INSTALLED', '请将 ComfyUI LoRA Manager 安装到 custom_nodes，再重启 ComfyUI。')
  }
  if (response.status === 503) {
    return failure('PROVIDER_LOADING', 'LoRA Manager 正在初始化模型列表。')
  }
  if (!response.ok || data?.error) {
    return failure('UPSTREAM_REJECTED', 'LoRA Manager 无法读取模型列表。', { upstreamCode: response.status })
  }
  const page = finite(data?.page)
  const pageSize = finite(data?.page_size)
  const total = finite(data?.total)
  const totalPages = finite(data?.total_pages)
  if (!Array.isArray(data?.items) || page === undefined || pageSize === undefined || total === undefined || totalPages === undefined) {
    return failure('UPSTREAM_INVALID_RESPONSE', 'LoRA Manager 返回了无法读取的模型列表。')
  }
  return success({ items: data.items.flatMap((item) => decodeModel(item, query.kind) ?? []), page, pageSize, total, totalPages })
}

export async function probeLoraManager(signal?: AbortSignal, kind: ModelKind = 'lora'): Promise<ProviderStatus> {
  const capabilities = ['lora', 'checkpoint', 'metadata']
  const result = await upstreamJson(pathWithQuery('/api/lm/init-status', {
    page: kind === 'lora' ? 'loras' : 'checkpoints',
  }), { signal })
  if (!result.ok) return { id: 'lora-manager', state: 'error', capabilities, error: result.error }
  const { response, data } = result.data
  if (response.status === 404) return { id: 'lora-manager', state: 'not_installed', capabilities }
  if (response.ok && data?.status === 'complete') return { id: 'lora-manager', state: 'ready', capabilities }
  if (response.ok && (data?.status === 'awaiting_first_scan' || data?.status === 'initializing')) {
    const message = data.status === 'awaiting_first_scan'
      ? '请在 LoRA Manager 确认首次扫描后重试。'
      : 'LoRA Manager 正在扫描模型。'
    return { id: 'lora-manager', state: 'loading', capabilities,
      error: { code: 'PROVIDER_LOADING', message, retryable: true } }
  }
  return { id: 'lora-manager', state: 'error', capabilities,
    error: { code: 'PROVIDER_UNAVAILABLE', message: 'LoRA Manager 暂时无法读取模型。', retryable: true } }
}

export async function getModelDetails(model: ModelCandidate, signal?: AbortSignal): Promise<ApiResult<ModelDetails>> {
  const result = await upstreamJson(pathWithQuery(`${prefix(model.kind)}/metadata`, { file_path: model.filePath }), { signal })
  if (!result.ok) return result
  const { response, data } = result.data
  if (response.status === 404 && data?.success === false) {
    return success({ model, triggerWords: model.triggerWords, partial: false, offline: false })
  }
  if (!response.ok || data?.success === false) {
    return failure('UPSTREAM_REJECTED', 'LoRA Manager 无法读取这个模型的元数据。', { upstreamCode: response.status })
  }
  const metadata = object(data?.metadata)
  if (data?.success !== true || !metadata) {
    return failure('UPSTREAM_INVALID_RESPONSE', 'LoRA Manager 返回了无法读取的模型元数据。')
  }
  return success({
    model, description: text(metadata.description),
    triggerWords: [...new Set([...model.triggerWords, ...textList(metadata.trainedWords)])],
    partial: data.partial === true, offline: data.offline === true,
  })
}
