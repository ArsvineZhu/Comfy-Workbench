export type QueryParamValue = string | number | boolean | null | undefined;
export type QueryParams = Record<string, QueryParamValue>;

export interface ResolvedAuthContext {
  baseUrl: string;
  token: string | null;
  credentials: RequestCredentials;
  fetchImpl: typeof globalThis.fetch;
  defaultHeaders?: HeadersInit;
}

export function createTraceId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  const ts = Date.now().toString(16);
  const rand = Math.random().toString(16).slice(2, 14).padEnd(12, "0");
  return `cw-${ts}-${rand}`;
}

export function buildRequestUrl(baseUrl: string, path: string, query?: QueryParams): string {
  const normalizedPath = `/${path.trim().replace(/^\/+/, "")}`;
  const fullPath = `${baseUrl}${normalizedPath}`;
  if (!query) return fullPath;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) params.set(key, String(value));
  }
  const encoded = params.toString();
  if (!encoded) return fullPath;
  return fullPath.includes("?") ? `${fullPath}&${encoded}` : `${fullPath}?${encoded}`;
}
