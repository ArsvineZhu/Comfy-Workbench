import type { ApiResult } from '../../../../contracts/document'
import type { ExternalGeneration, ImageCandidate, ImagePage, ImageQuery, MajoorFileLocator, ProviderStatus, StagedInput } from '../../../../contracts/integrations'
import { assetUrl, pathWithQuery, viewFileUrl } from '../../http'
import { failure, finite, jsonRequest, object, success, text, textList, upstreamJson } from '../upstream'
import { decodeGeneration } from './generationMetadata'

const prefix = '/mjr/am'
const majoorRevision = 'd89b3e89e5fc90a08bd0b262b012d2aeb92663ad'
const securityHeaders = { 'X-Requested-With': 'XMLHttpRequest' }
let writeToken: string | undefined
let bootstrap: Promise<ApiResult<unknown>> | undefined

export function decodeMajoorResult(response: Pick<Response, 'ok' | 'status'>, payload: unknown): ApiResult<unknown> {
  const data = object(payload)
  const upstreamCode = text(data?.code)
  if (response.ok && data?.ok === true && 'data' in data) return success(data.data)
  if (upstreamCode === 'RATE_LIMITED' || response.status === 429) {
    return failure('UPSTREAM_RATE_LIMITED', 'Majoor 请求过于频繁，请稍后再试。', {
      upstreamCode, details: { retryAfter: finite(object(data?.meta)?.retry_after) },
    })
  }
  if (response.status === 404 || upstreamCode === 'NOT_FOUND') {
    return failure('ASSET_NOT_FOUND', 'Majoor 找不到这个资源。', { upstreamCode })
  }
  if (response.status === 401 || response.status === 403 || upstreamCode === 'AUTH_REQUIRED' || upstreamCode === 'FORBIDDEN') {
    return failure('UPSTREAM_REJECTED', '请在 Majoor 完成授权后重试。', { upstreamCode })
  }
  if (data?.ok === false) {
    const code = upstreamCode === 'STAGE_FAILED' ? 'ASSET_STAGE_FAILED' : 'UPSTREAM_REJECTED'
    return failure(code, text(data.error) ?? 'Majoor 拒绝了操作。', { upstreamCode })
  }
  return failure('UPSTREAM_INVALID_RESPONSE', 'Majoor 返回了无法读取的响应。', {
    upstreamCode, details: { status: response.status, upstreamRevision: majoorRevision },
  })
}

async function request(path: string, options?: RequestInit) {
  const result = await upstreamJson(path, options)
  if (!result.ok) return result
  return decodeMajoorResult(result.data.response, result.data.data)
}

export async function probeMajoor(signal?: AbortSignal): Promise<ProviderStatus> {
  const capabilities = ['list', 'stage', 'metadata']
  const result = await upstreamJson(`${prefix}/version`, { signal })
  if (!result.ok) return { id: 'majoor', state: 'error', capabilities, error: result.error }
  const { response, data } = result.data
  if (response.status === 404) return { id: 'majoor', state: 'not_installed', capabilities }
  const decoded = decodeMajoorResult(response, data)
  if (!decoded.ok) return { id: 'majoor', state: 'error', capabilities, error: decoded.error }
  return {
    id: 'majoor', state: 'ready', capabilities,
    installedRevision: text(object(decoded.data)?.version) ?? text(decoded.data),
  }
}

function locatorQuery(file: MajoorFileLocator) {
  return { filename: file.filename, subfolder: file.subfolder, type: file.type, root_id: file.rootId }
}

function previewFor(file: MajoorFileLocator, id?: number) {
  if (id !== undefined) return assetUrl(`${prefix}/viewer/asset/${id}`)
  if (file.type === 'custom') return assetUrl(pathWithQuery(`${prefix}/custom-view`, locatorQuery(file)))
  return viewFileUrl(file)
}

function decodeImage(value: unknown, query: ImageQuery): ImageCandidate | undefined {
  const item = object(value)
  const filename = text(item?.filename)
  if (!item || !filename || item.kind === 'folder') return
  const type = item.type === 'input' || item.type === 'output' || item.type === 'temp' || item.type === 'custom'
    ? item.type
    : query.scope
  const rootId = type === 'custom' ? text(item.root_id) ?? query.customRootId : undefined
  if (type === 'custom' && !rootId) return
  const file: MajoorFileLocator = { filename, subfolder: text(item.subfolder) ?? '', type, rootId }
  const id = finite(item.id)
  const filepath = text(item.filepath)
  const previewUrl = previewFor(file, id)
  return {
    provider: 'majoor', id, file, name: filename, filepath, previewUrl,
    thumbnailUrl: filepath ? assetUrl(pathWithQuery(`${prefix}/thumbnail`, { filepath, size: 384 })) : previewUrl,
    width: finite(item.width), height: finite(item.height), modifiedAt: finite(item.mtime),
    rating: finite(item.rating), tags: textList(item.tags), hasWorkflow: Boolean(item.has_workflow),
  }
}

export async function listImages(query: ImageQuery, signal?: AbortSignal): Promise<ApiResult<ImagePage>> {
  if (query.scope === 'custom' && !query.customRootId) {
    return failure('ASSET_NOT_FOUND', '请选择 Majoor 已注册的素材目录。', { retryable: false })
  }
  const limit = Math.max(1, Math.min(query.limit, 100))
  const path = pathWithQuery(`${prefix}/list`, {
    q: query.query || '*', scope: query.scope, kind: 'image', sort: query.sort,
    limit, offset: query.offset, custom_root_id: query.customRootId, subfolder: query.subfolder,
  })
  const result = await request(path, { signal })
  if (!result.ok) return result
  const data = object(result.data)
  const total = finite(data?.total)
  if (total === undefined || !Array.isArray(data?.assets)) {
    return failure('UPSTREAM_INVALID_RESPONSE', 'Majoor 返回了无法读取的图片列表。')
  }
  const items = data.assets.flatMap((item) => decodeImage(item, query) ?? [])
  const offset = query.offset + data.assets.length
  return success({ items, total, limit, offset: query.offset, nextOffset: data.assets.length && offset < total ? offset : null })
}

export async function customRoots(signal?: AbortSignal): Promise<ApiResult<Array<{ id: string; label: string }>>> {
  const result = await request(`${prefix}/custom-roots`, { signal })
  if (!result.ok) return result
  const roots = object(result.data)?.roots ?? result.data
  if (!Array.isArray(roots)) return failure('UPSTREAM_INVALID_RESPONSE', 'Majoor 返回了无法读取的素材目录。')
  return success(roots.flatMap((value) => {
    const root = object(value)
    const id = text(root?.id)
    return id ? [{ id, label: text(root?.label) ?? text(root?.name) ?? text(root?.path) ?? id }] : []
  }))
}

export async function getGeneration(image: ImageCandidate, signal?: AbortSignal): Promise<ApiResult<ExternalGeneration>> {
  const path = image.id !== undefined
    ? `${prefix}/asset/${image.id}`
    : pathWithQuery(`${prefix}/metadata`, locatorQuery(image.file))
  const result = await request(path, { signal })
  if (!result.ok) return result
  const data = object(result.data)
  if (!data) return failure('UPSTREAM_INVALID_RESPONSE', 'Majoor 返回了无法读取的图片详情。')
  return success(decodeGeneration(image, data))
}

async function ensureWriteToken(signal?: AbortSignal): Promise<ApiResult<unknown>> {
  if (writeToken) return success(undefined)
  if (!bootstrap) {
    bootstrap = request(`${prefix}/settings/security/bootstrap-token`, jsonRequest({}, undefined, securityHeaders))
      .then((result) => {
        if (result.ok) writeToken = text(object(result.data)?.token)
        return result
      }).finally(() => { bootstrap = undefined })
  }
  const result = await bootstrap
  if (signal?.aborted) return failure('REQUEST_ABORTED', '请求已取消。', { retryable: false })
  return result
}

async function write(path: string, body: unknown, signal?: AbortSignal) {
  const boot = await ensureWriteToken(signal)
  if (!boot.ok) return boot
  const headers = writeToken ? { ...securityHeaders, 'X-MJR-Token': writeToken } : securityHeaders
  const result = await request(path, jsonRequest(body, signal, headers))
  if (!result.ok && (result.error.upstreamCode === 'AUTH_REQUIRED' || result.error.upstreamCode === 'FORBIDDEN')) {
    writeToken = undefined
  }
  return result
}

export async function stageImage(image: ImageCandidate, signal?: AbortSignal): Promise<ApiResult<StagedInput>> {
  if (image.file.type === 'custom' && !image.file.rootId) {
    return failure('ASSET_STAGE_FAILED', '这张图片缺少已注册的素材目录。')
  }
  const result = await write(`${prefix}/stage-to-input`, {
    files: [{ ...locatorQuery(image.file), dest_subfolder: 'prompt-ide' }],
    purpose: 'node_drop', index: false,
  }, signal)
  if (!result.ok) return result
  const data = object(result.data)
  const staged = Array.isArray(data?.staged) && data.staged.length === 1 ? object(data.staged[0]) : undefined
  const filename = text(staged?.name)
  const subfolder = typeof staged?.subfolder === 'string' ? staged.subfolder.replaceAll('\\', '/') : undefined
  if (!filename || subfolder === undefined || !Array.isArray(data?.errors) || data.errors.length) {
    return failure('ASSET_STAGE_FAILED', 'Majoor 未完成这张图片的暂存。')
  }
  return success({ filename, subfolder, type: 'input', widgetValue: `${subfolder ? subfolder + '/' : ''}${filename} [input]` })
}

export function indexOutputFiles(items: Array<{ filename: string; subfolder: string; type: 'output' }>, signal?: AbortSignal) {
  return write(`${prefix}/integration/send-from-node`, { items }, signal)
}
