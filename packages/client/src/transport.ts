export type QueryParamValue = string | number | boolean | null | undefined;
export type QueryParams = Record<string, QueryParamValue>;

export interface ResolvedAuthContext {
  baseUrl: string;
  token: string | null;
  credentials: RequestCredentials;
  fetchImpl: typeof globalThis.fetch;
  defaultHeaders?: HeadersInit;
}

export function buildRequestUrl(baseUrl: string, path: string, query?: QueryParams): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const fullPath = `${baseUrl}${normalizedPath}`;
  if (!query) {
    return fullPath;
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) {
      params.set(key, String(value));
    }
  }
  const encoded = params.toString();
  if (!encoded) {
    return fullPath;
  }
  return fullPath.includes("?") ? `${fullPath}&${encoded}` : `${fullPath}?${encoded}`;
}
