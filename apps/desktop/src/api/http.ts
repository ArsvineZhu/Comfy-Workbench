import {
  GrantRequiredError,
  WorkbenchClient,
  WorkbenchHttpError,
  createWorkbenchApi,
  formatErrorNotice as formatClientErrorNotice,
  type ErrorNotice as ClientErrorNotice,
} from "@comfy-workbench/client";
import { getBackendConfig, getCachedBackendConfigSync, isTauriRuntime, readBrowserBootstrapToken } from "@/lib/platform";

export { GrantRequiredError };

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
  readonly details: Record<string, unknown>;

  constructor(
    message: string,
    options: { code?: string; status?: number; retryable?: boolean; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.code = options.code ?? "API_ERROR";
    this.status = options.status ?? 400;
    this.retryable = options.retryable ?? false;
    this.details = options.details ?? {};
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
    const details =
      err.details !== null && typeof err.details === "object" && !Array.isArray(err.details)
        ? (err.details as Record<string, unknown>)
        : {};
    return new ApiError(err.message, {
      code: err.code,
      status: err.status,
      retryable: err.retryable,
      details,
    });
  }
  return err;
}

function prettyFormatUnknown(value: unknown): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return "";
    }
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  if (value === null || value === undefined) {
    return "";
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function readStringField(rec: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
    if (typeof val === "number" && Number.isFinite(val)) {
      return String(val);
    }
  }
  return "";
}

function formatNodeErrorEntry(entry: unknown): string {
  if (typeof entry === "string") {
    return entry.trim();
  }
  if (typeof entry !== "object" || entry === null) {
    return "";
  }
  const rec = entry as Record<string, unknown>;
  const nodeId = readStringField(rec, ["nodeId", "node_id", "id"]);
  const classType = readStringField(rec, ["classType", "class_type", "nodeType", "node_type"]);
  const header = nodeId
    ? classType
      ? `节点 ${nodeId} (${classType})`
      : `节点 ${nodeId}`
    : classType
      ? `节点 (${classType})`
      : "";

  if (Array.isArray(rec.errors) && rec.errors.length > 0) {
    const nested = rec.errors
      .map((item) => {
        if (typeof item === "string") return item.trim();
        if (typeof item !== "object" || item === null) return "";
        const sub = item as Record<string, unknown>;
        const msg = readStringField(sub, ["message", "type", "error"]);
        const det = readStringField(sub, ["details", "detail"]);
        const input = readStringField(sub, ["inputName", "input_name"]);
        return [msg, input ? `${input}: ${det}` : det].filter(Boolean).join(" — ");
      })
      .filter(Boolean);
    if (nested.length > 0) {
      return header ? `${header}: ${nested.join("；")}` : nested.join("；");
    }
  }

  const msg = readStringField(rec, ["message", "error", "type"]);
  const inputName = readStringField(rec, ["inputName", "input_name", "field"]);
  const details = readStringField(rec, ["details", "detail"]);
  const extra =
    typeof rec.extraInfo === "object" && rec.extraInfo !== null
      ? readStringField(rec.extraInfo as Record<string, unknown>, ["input_name", "received_value"])
      : "";
  const bodyParts: string[] = [];
  if (msg) bodyParts.push(msg);
  const detailText =
    inputName && details
      ? details.startsWith(`${inputName}:`)
        ? details
        : `${inputName}: ${details}`
      : details || inputName;
  if (detailText && detailText !== msg) bodyParts.push(detailText);
  if (extra && !bodyParts.some((p) => p.includes(extra))) bodyParts.push(extra);
  const body = bodyParts.join(" — ");
  if (header && body) return `${header}: ${body}`;
  return body || header || prettyFormatUnknown(rec);
}

function formatRichDetails(message: string, details: Record<string, unknown>): ErrorNotice {
  const sections: string[] = [];
  if (Array.isArray(details.nodeErrors) && details.nodeErrors.length > 0) {
    const lines = details.nodeErrors.map(formatNodeErrorEntry).filter(Boolean);
    if (lines.length > 0) sections.push(lines.join("\n"));
  }
  if (details.comfyError !== undefined && details.comfyError !== null) {
    const comfyText = prettyFormatUnknown(details.comfyError);
    if (comfyText && comfyText !== message.trim()) sections.push(`ComfyUI 错误:\n${comfyText}`);
  }
  if (details.rawDetail !== undefined && details.rawDetail !== null) {
    const rawText = prettyFormatUnknown(details.rawDetail);
    if (rawText && rawText !== message.trim() && !sections.some((s) => s.includes(rawText))) {
      sections.push(`原始响应:\n${rawText}`);
    }
  }
  if (sections.length === 0 && Object.keys(details).length > 0) {
    const extraText = prettyFormatUnknown(details);
    if (extraText && extraText !== "{}") sections.push(extraText);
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
    if (err.details !== null && typeof err.details === "object" && !Array.isArray(err.details)) {
      const rich = formatRichDetails(err.message, err.details as Record<string, unknown>);
      return { ...rich, code: err.code };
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

export function uploadImage<T>(path: string, image: Blob): Promise<T> {
  const contentType = image.type.startsWith("image/") ? image.type : "application/octet-stream";
  return workbenchClient.uploadBinary<T>(path, image, contentType).catch((err) => {
    throw toApiError(err);
  });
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
