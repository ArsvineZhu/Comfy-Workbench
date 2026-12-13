import type { HealthResponse } from "@comfy-workbench/protocol";
import { WorkbenchHttpError, parseHttpError } from "./errors";
import { WorkbenchEventStream, type WorkbenchEventStreamOptions } from "./events";
import {
  type QueryParamValue,
  type QueryParams,
  type ResolvedAuthContext,
  buildRequestUrl,
  createTraceId,
} from "./transport";

export { buildRequestUrl, createTraceId, type QueryParamValue, type QueryParams, type ResolvedAuthContext };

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

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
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

function isSameOriginUrl(targetUrl: string, baseUrl: string): boolean {
  try {
    const originBase =
      baseUrl ||
      (typeof globalThis.location?.origin === "string" && globalThis.location.origin !== "null"
        ? globalThis.location.origin
        : "");
    return originBase ? new URL(targetUrl, originBase).origin === new URL(originBase).origin : false;
  } catch {
    return false;
  }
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
    const requestTraceId = headers.get("x-trace-id")?.trim() || createTraceId();
    headers.set("x-trace-id", requestTraceId);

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

    const responseTraceId = response.headers.get("x-trace-id")?.trim() || requestTraceId;
    const text = await response.text();
    if (!response.ok) {
      throw parseHttpError(response.status, text, responseTraceId);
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
        traceId: responseTraceId,
      });
    }
  }

  private sendJson<T>(
    method: "POST" | "PUT" | "PATCH",
    path: string,
    json?: unknown,
    init?: Omit<WorkbenchRequestInit, "method" | "body" | "json">,
  ): Promise<T> {
    return this.request<T>(path, { ...init, method, ...(json !== undefined ? { json } : {}) });
  }

  get<T>(path: string, init?: Omit<WorkbenchRequestInit, "method" | "body" | "json">): Promise<T> {
    return this.request<T>(path, { ...init, method: "GET" });
  }

  post<T>(path: string, json?: unknown, init?: Omit<WorkbenchRequestInit, "method" | "body" | "json">): Promise<T> {
    return this.sendJson<T>("POST", path, json, init);
  }

  put<T>(path: string, json?: unknown, init?: Omit<WorkbenchRequestInit, "method" | "body" | "json">): Promise<T> {
    return this.sendJson<T>("PUT", path, json, init);
  }

  patch<T>(path: string, json?: unknown, init?: Omit<WorkbenchRequestInit, "method" | "body" | "json">): Promise<T> {
    return this.sendJson<T>("PATCH", path, json, init);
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

  async getBlob(urlOrPath: string, signal?: AbortSignal): Promise<Blob> {
    const ctx = await this.resolveAuthContext();
    const target = urlOrPath.trim();
    if (target.startsWith("data:") || target.startsWith("blob:")) {
      const response = await ctx.fetchImpl(target, { signal });
      if (!response.ok) {
        throw parseHttpError(response.status, await response.text().catch(() => ""));
      }
      return response.blob();
    }

    const isNetworkUrl = /^https?:\/\//i.test(target) || target.startsWith("//");
    const url = isNetworkUrl ? target : buildRequestUrl(ctx.baseUrl, target);
    const sameOrigin = !isNetworkUrl || isSameOriginUrl(target, ctx.baseUrl);
    const headers = new Headers(sameOrigin ? ctx.defaultHeaders : undefined);
    const requestTraceId = sameOrigin
      ? (headers.get("x-trace-id")?.trim() || createTraceId())
      : undefined;
    if (sameOrigin) {
      if (requestTraceId) headers.set("x-trace-id", requestTraceId);
      if (ctx.token) headers.set("Authorization", `Bearer ${ctx.token}`);
    } else {
      headers.delete("Authorization");
    }

    const response = await ctx.fetchImpl(url, {
      method: "GET",
      headers,
      credentials: sameOrigin ? ctx.credentials : "omit",
      signal,
    });
    if (!response.ok) {
      const responseTraceId = response.headers.get("x-trace-id")?.trim() || requestTraceId;
      throw parseHttpError(response.status, await response.text().catch(() => ""), responseTraceId);
    }
    return response.blob();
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
