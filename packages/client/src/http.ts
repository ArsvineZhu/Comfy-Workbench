import type { HealthResponse } from "@comfy-workbench/protocol";
import { WorkbenchHttpError, parseHttpError } from "./errors";
import { WorkbenchEventStream, type WorkbenchEventStreamOptions } from "./events";

export type QueryParamValue = string | number | boolean | null | undefined;
export type QueryParams = Record<string, QueryParamValue>;

export interface WorkbenchClientOptions {
  baseUrl?: string | (() => string | Promise<string>);
  getToken?: () => string | null | undefined | Promise<string | null | undefined>;
  credentials?: RequestCredentials;
  fetch?: typeof globalThis.fetch;
  defaultHeaders?: HeadersInit;
}

export interface WorkbenchRequestInit extends Omit<RequestInit, "body"> {
  query?: QueryParams;
  json?: unknown;
  body?: BodyInit | null;
  timeoutMs?: number;
}

export interface ResolvedAuthContext {
  baseUrl: string;
  token: string | null;
  credentials: RequestCredentials;
  fetchImpl: typeof globalThis.fetch;
  defaultHeaders?: HeadersInit;
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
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

function composeSignal(signal?: AbortSignal | null, timeoutMs?: number): AbortSignal | undefined {
  if (signal && timeoutMs !== undefined) {
    return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  }
  if (timeoutMs !== undefined) {
    return AbortSignal.timeout(timeoutMs);
  }
  return signal ?? undefined;
}

export class WorkbenchClient {
  private readonly options: WorkbenchClientOptions;

  constructor(options: WorkbenchClientOptions = {}) {
    this.options = options;
  }

  async resolveAuthContext(): Promise<ResolvedAuthContext> {
    const rawBase =
      typeof this.options.baseUrl === "function"
        ? await this.options.baseUrl()
        : (this.options.baseUrl ?? "");
    const rawToken = this.options.getToken ? await this.options.getToken() : null;
    const token = rawToken?.trim() ? rawToken.trim() : null;
    const credentials = this.options.credentials ?? (token ? "same-origin" : "include");
    const fetchImpl = this.options.fetch ?? globalThis.fetch.bind(globalThis);
    return {
      baseUrl: normalizeBaseUrl(rawBase),
      token,
      credentials,
      fetchImpl,
      defaultHeaders: this.options.defaultHeaders,
    };
  }

  async request<T>(path: string, init: WorkbenchRequestInit = {}): Promise<T> {
    const ctx = await this.resolveAuthContext();
    const { query, json, body: rawBody, timeoutMs, signal, headers: initHeaders, ...rest } = init;
    const headers = new Headers(ctx.defaultHeaders);
    if (initHeaders) {
      new Headers(initHeaders).forEach((value, key) => {
        headers.set(key, value);
      });
    }
    if (ctx.token) {
      headers.set("Authorization", `Bearer ${ctx.token}`);
    }

    let body: BodyInit | null | undefined = rawBody;
    if (json !== undefined) {
      body = JSON.stringify(json);
      if (!headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
      }
    }

    const url = buildRequestUrl(ctx.baseUrl, path, query);
    const response = await ctx.fetchImpl(url, {
      ...rest,
      headers,
      body,
      credentials: init.credentials ?? ctx.credentials,
      signal: composeSignal(signal, timeoutMs),
    });

    const text = await response.text();
    if (!response.ok) {
      throw parseHttpError(response.status, text);
    }
    if (response.status === 204 || text.trim() === "") {
      return undefined as T;
    }

    try {
      return JSON.parse(text) as T;
    } catch {
      throw new WorkbenchHttpError(`Invalid JSON response: ${path}`, {
        code: "UPSTREAM_ERROR",
        status: response.status,
        retryable: false,
        details: null,
      });
    }
  }

  get<T>(path: string, init?: Omit<WorkbenchRequestInit, "method" | "body" | "json">): Promise<T> {
    return this.request<T>(path, { ...init, method: "GET" });
  }

  post<T>(
    path: string,
    json?: unknown,
    init?: Omit<WorkbenchRequestInit, "method" | "body" | "json">,
  ): Promise<T> {
    return this.request<T>(path, { ...init, method: "POST", ...(json !== undefined ? { json } : {}) });
  }

  put<T>(
    path: string,
    json?: unknown,
    init?: Omit<WorkbenchRequestInit, "method" | "body" | "json">,
  ): Promise<T> {
    return this.request<T>(path, { ...init, method: "PUT", ...(json !== undefined ? { json } : {}) });
  }

  patch<T>(
    path: string,
    json?: unknown,
    init?: Omit<WorkbenchRequestInit, "method" | "body" | "json">,
  ): Promise<T> {
    return this.request<T>(path, { ...init, method: "PATCH", ...(json !== undefined ? { json } : {}) });
  }

  delete<T>(path: string, init?: Omit<WorkbenchRequestInit, "method" | "body" | "json">): Promise<T> {
    return this.request<T>(path, { ...init, method: "DELETE" });
  }

  uploadBinary<T>(
    path: string,
    payload: Blob | ArrayBuffer | Uint8Array,
    contentType?: string,
    init?: Omit<WorkbenchRequestInit, "method" | "body" | "json">,
  ): Promise<T> {
    const resolvedType =
      contentType ??
      (payload instanceof Blob && payload.type ? payload.type : "application/octet-stream");
    const headers = new Headers(init?.headers);
    if (!headers.has("Content-Type")) {
      headers.set("Content-Type", resolvedType);
    }
    const body: BodyInit =
      payload instanceof Uint8Array
        ? new Blob([payload.slice()])
        : payload;
    return this.request<T>(path, {
      ...init,
      method: "POST",
      headers,
      body,
    });
  }

  health(signal?: AbortSignal): Promise<HealthResponse> {
    return this.get<HealthResponse>("/health", { cache: "no-store", signal });
  }

  async ping(signal?: AbortSignal): Promise<boolean> {
    try {
      const result = await this.health(signal);
      return Boolean(result.ok);
    } catch {
      return false;
    }
  }

  events(options: Omit<WorkbenchEventStreamOptions, "resolveAuth"> = {}): WorkbenchEventStream {
    return new WorkbenchEventStream({
      ...options,
      resolveAuth: () => this.resolveAuthContext(),
    });
  }
}
