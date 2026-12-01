import type { ApiResult, FetchApi } from "../../contracts/document";

let hostFetch: FetchApi | undefined;
let resolveAssetUrl = (path: string) => path;

export function configureHttp(fetchApi: FetchApi): void {
  hostFetch = fetchApi;
}

export function configureAssetUrl(resolve: (path: string) => string): void {
  resolveAssetUrl = resolve;
}

export function assetUrl(path: string): string {
  return resolveAssetUrl(path);
}

export function pathWithQuery(
  path: string,
  parameters: Record<string, string | number | boolean | undefined>,
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(parameters)) {
    if (value !== undefined) query.set(key, String(value));
  }
  return query.size ? `${path}?${query}` : path;
}

export function viewFileUrl(
  file: { filename: string; subfolder: string; type: string },
): string {
  return assetUrl(pathWithQuery("/view", {
    filename: file.filename,
    subfolder: file.subfolder,
    type: file.type,
  }));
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
