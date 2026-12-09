import {
  GrantRequiredError,
  WorkbenchClient,
  WorkbenchHttpError,
  createWorkbenchApi,
  formatErrorNotice as formatClientErrorNotice,
  type ErrorNotice as ClientErrorNotice,
} from "@comfy-workbench/client";
import type { ApiErrorDetails, ComfyNodeErrorDetail } from "@comfy-workbench/protocol";
import { getBackendConfig, getCachedBackendConfigSync, isTauriRuntime, readBrowserBootstrapToken } from "@/lib/platform";

export { GrantRequiredError };

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
  readonly details?: ApiErrorDetails;

  constructor(
    message: string,
    options: { code?: string; status?: number; retryable?: boolean; details?: ApiErrorDetails } = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.code = options.code ?? "API_ERROR";
    this.status = options.status ?? 400;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
  }
}

export interface ErrorNotice extends ClientErrorNotice {
  message: string;
  detail?: string;
}

export const workbenchClient = new WorkbenchClient({
  baseUrl: async () => (await getBackendConfig()).baseUrl,
  getToken: async () => (await getBackendConfig()).token || null,
  fetch: (...args) => globalThis.fetch(...args),
});

export const workbenchApi = createWorkbenchApi(workbenchClient);

let browserSessionToken = "";

/** Exchange a `#token=` bootstrap token for an `HttpOnly; SameSite=Strict` cookie in browser mode. */
export async function establishBrowserAuthSession(): Promise<void> {
  if (isTauriRuntime()) {
    return;
  }
  const token = readBrowserBootstrapToken();
  if (!token || token === browserSessionToken) {
    return;
  }
  browserSessionToken = token;
  try {
    await workbenchClient.request("/api/auth/session", {
      method: "POST",
      json: { token },
      credentials: "include",
    });
  } catch {
    // Bearer headers remain active even if cookie exchange is unavailable (e.g. unit tests).
  }
}

function toApiError(err: unknown): unknown {
  if (err instanceof GrantRequiredError) {
    return err;
  }
  if (err instanceof WorkbenchHttpError) {
    return new ApiError(err.message, {
      code: err.code,
      status: err.status,
      retryable: err.retryable,
      details: err.details,
    });
  }
  return err;
}

function formatNodeErrorEntry(entry: ComfyNodeErrorDetail): string {
  const header = entry.classType
    ? `节点 ${entry.nodeId} (${entry.classType})`
    : `节点 ${entry.nodeId}`;
  const bodyParts: string[] = [];
  if (entry.message.trim()) bodyParts.push(entry.message.trim());
  if (entry.details?.trim() && entry.details.trim() !== entry.message.trim()) {
    bodyParts.push(entry.details.trim());
  }
  const body = bodyParts.join(" — ");
  return body ? `${header}: ${body}` : header;
}

function formatRichDetails(message: string, details?: ApiErrorDetails): ErrorNotice {
  const sections: string[] = [];
  if (details) {
    switch (details.kind) {
      case "comfyNodeErrors": {
        const lines = details.nodeErrors.map(formatNodeErrorEntry).filter(Boolean);
        if (lines.length > 0) sections.push(lines.join("\n"));
        break;
      }
      case "workflowModeError": {
        const parts = [details.modeErrorCode];
        if (details.field) parts.push(`field: ${details.field}`);
        sections.push(parts.join(" — "));
        break;
      }
      case "grantRequired": {
        sections.push(
          `${details.resourceKind}:${details.resourceId} (${details.suggestedAccess})`,
        );
        break;
      }
    }
  }
  const detail = sections.length > 0 ? sections.join("\n\n") : message.length > 80 ? message : undefined;
  return { message, ...(detail ? { detail } : {}) };
}

export function formatErrorNotice(err: unknown): ErrorNotice {
  if (err instanceof GrantRequiredError) {
    return formatClientErrorNotice(err);
  }
  if (err instanceof ApiError) {
    return formatRichDetails(err.message, err.details);
  }
  if (err instanceof WorkbenchHttpError) {
    if (err.details) {
      return { ...formatRichDetails(err.message, err.details), code: err.code };
    }
    return formatClientErrorNotice(err);
  }
  return formatClientErrorNotice(err);
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  try {
    const headers = new Headers(init?.headers);
    if (init?.body !== undefined && !(init.body instanceof FormData) && !(init.body instanceof Blob) && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    return await workbenchClient.request<T>(path, {
      ...init,
      headers,
    });
  } catch (err) {
    throw toApiError(err);
  }
}

/** Prepend the Tauri backend origin for relative `/api/...` paths. Never appends `?token=`. */
export function resolveBackendUrl(path: string): string {
  if (
    !path ||
    path.startsWith("http://") ||
    path.startsWith("https://") ||
    path.startsWith("data:") ||
    path.startsWith("blob:")
  ) {
    return path;
  }
  const cfg = getCachedBackendConfigSync();
  return path.startsWith("/") && cfg?.baseUrl ? `${cfg.baseUrl}${path}` : path;
}

export async function fetchBlob(url: string, init?: RequestInit): Promise<Blob> {
  const response = await fetch(url, init);
  if (!response.ok) {
    throw new ApiError(`HTTP ${response.status}: ${url}`, { status: response.status });
  }
  return response.blob();
}

export function pingBackend(signal?: AbortSignal): Promise<boolean> {
  return workbenchClient.ping(signal);
}
