import type { ApiResult, FetchApi } from "../../contracts/document";

let hostFetch: FetchApi | undefined;

export function configureHttp(fetchApi: FetchApi): void {
  hostFetch = fetchApi;
}

export async function fetchApi(path: string, init?: RequestInit): Promise<Response> {
  if (!hostFetch) throw new Error("ComfyUI 请求接口尚未连接。");
  return hostFetch(path, init);
}

export async function requestJson<T>(path: string, init?: RequestInit): Promise<ApiResult<T>> {
  try {
    const response = await fetchApi(path, init);
    const result = await response.json().catch(() => null);
    if (result && result.ok === true && response.ok && "data" in result) return result;
    if (result?.ok === false && typeof result.error?.code === "string" && typeof result.error.message === "string") return result;
    return { ok: false, error: {
      code: "INVALID_RESPONSE", message: `ComfyUI 返回了无法读取的响应（HTTP ${response.status}）。`,
      details: { status: response.status }, retryable: response.status >= 500,
    } };
  } catch (error) {
    return { ok: false, error: {
      code: init?.signal?.aborted ? "REQUEST_ABORTED" : "NETWORK_ERROR",
      message: error instanceof Error ? error.message : "无法连接 ComfyUI。",
      retryable: !init?.signal?.aborted,
    } };
  }
}
