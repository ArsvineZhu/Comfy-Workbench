import type { ApiResult } from '../../../../contracts/document'
import type {
  LlmSettings,
  LlmSettingsPatch,
  LlmTestResult,
  ProviderStatus,
  SceneToTagsRequest,
  SceneToTagsResponse,
} from '../../../../contracts/integrations'
import { requestJson } from '../../http'
import { failure, jsonRequest } from '../upstream'
import { ensureSemanticReady, integrationStatus } from './semanticClient'

const prefix = '/prompt-ide/integrations'

export function getLlmSettings(signal?: AbortSignal): Promise<ApiResult<LlmSettings>> {
  return requestJson<LlmSettings>(`${prefix}/llm/settings`, { signal })
}

export function saveLlmSettings(patch: LlmSettingsPatch, signal?: AbortSignal): Promise<ApiResult<LlmSettings>> {
  return requestJson<LlmSettings>(`${prefix}/llm/settings`, jsonRequest(patch, signal))
}

export function testLlmConnection(patch: LlmSettingsPatch = {}, signal?: AbortSignal): Promise<ApiResult<LlmTestResult>> {
  return requestJson<LlmTestResult>(`${prefix}/llm/test`, jsonRequest(patch, signal))
}

export async function convertSceneToTags(
  request: SceneToTagsRequest,
  signal?: AbortSignal,
  update?: (status: ProviderStatus) => void,
): Promise<ApiResult<SceneToTagsResponse>> {
  const statusResult = await integrationStatus(signal)
  if (signal?.aborted) {
    return failure('REQUEST_ABORTED', '请求已取消。', { retryable: false })
  }
  if (statusResult.ok) {
    const semantic = statusResult.data.providers.find(({ id }) => id === 'semantic')
    if (semantic && (semantic.state === 'idle' || semantic.state === 'loading')) {
      const ready = await ensureSemanticReady(signal, update)
      if (!ready.ok && ready.error.code === 'REQUEST_ABORTED') {
        return ready
      }
    }
  }
  return requestJson<SceneToTagsResponse>(`${prefix}/scene-to-tags`, jsonRequest(request, signal))
}
