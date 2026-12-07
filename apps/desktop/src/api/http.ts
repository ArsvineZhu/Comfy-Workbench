import { getBackendConfig, getCachedBackendConfigSync } from "@/lib/platform";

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

export interface ErrorNotice {
  message: string;
  detail?: string;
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
        if (typeof item === "string") {
          return item.trim();
        }
        if (typeof item !== "object" || item === null) {
          return "";
        }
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
  if (msg) {
    bodyParts.push(msg);
  }
  const detailText =
    inputName && details
      ? details.startsWith(`${inputName}:`)
        ? details
        : `${inputName}: ${details}`
      : details || inputName;
  if (detailText && detailText !== msg) {
    bodyParts.push(detailText);
  }
  if (extra && !bodyParts.some((p) => p.includes(extra))) {
    bodyParts.push(extra);
  }
  const body = bodyParts.join(" — ");
  if (header && body) {
    return `${header}: ${body}`;
  }
  return body || header || prettyFormatUnknown(rec);
}

export function formatErrorNotice(err: unknown): ErrorNotice {
  if (err instanceof ApiError) {
    const sections: string[] = [];
    const details = err.details;

    if (Array.isArray(details.nodeErrors) && details.nodeErrors.length > 0) {
      const lines = details.nodeErrors.map(formatNodeErrorEntry).filter(Boolean);
      if (lines.length > 0) {
        sections.push(lines.join("\n"));
      }
    }

    if (details.comfyError !== undefined && details.comfyError !== null) {
      const comfyText = prettyFormatUnknown(details.comfyError);
      if (comfyText && comfyText !== err.message.trim()) {
        sections.push(`ComfyUI 错误:\n${comfyText}`);
      }
    }

    if (details.rawDetail !== undefined && details.rawDetail !== null) {
      const rawText = prettyFormatUnknown(details.rawDetail);
      if (rawText && rawText !== err.message.trim() && !sections.some((s) => s.includes(rawText))) {
        sections.push(`原始响应:\n${rawText}`);
      }
    }

    if (sections.length === 0 && Object.keys(details).length > 0) {
      const extraText = prettyFormatUnknown(details);
      if (extraText && extraText !== "{}") {
        sections.push(extraText);
      }
    }

    const detail = sections.length > 0 ? sections.join("\n\n") : err.message.length > 80 ? err.message : undefined;
    return {
      message: err.message,
      ...(detail ? { detail } : {}),
    };
  }

  const message = err instanceof Error ? err.message : String(err);
  return message.length > 80 ? { message, detail: message } : { message };
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const cfg = await getBackendConfig();
  const headers = new Headers(init?.headers);
  if (cfg.token) {
    headers.set("Authorization", `Bearer ${cfg.token}`);
  }
  if (init?.body !== undefined && !(init.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const response = await fetch(`${cfg.baseUrl}${path}`, {
    ...init,
    headers,
    credentials: "same-origin",
  });
  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      if (!response.ok) {
        throw new ApiError(text || `Request failed (${response.status})`, { status: response.status });
      }
      throw new ApiError(`Invalid JSON response: ${path}`, { status: response.status });
    }
  }
  if (!response.ok) {
    const message =
      typeof parsed.message === "string"
        ? parsed.message
        : typeof parsed.error === "string"
          ? parsed.error
          : typeof parsed.detail === "string"
            ? parsed.detail
            : `Request failed (${response.status})`;
    throw new ApiError(message, {
      code: typeof parsed.code === "string" ? parsed.code : "HTTP_ERROR",
      status: response.status,
      retryable: Boolean(parsed.retryable),
      details:
        typeof parsed.details === "object" && parsed.details !== null
          ? (parsed.details as Record<string, unknown>)
          : {},
    });
  }
  return parsed as T;
}

export function appendAuthToken(url: string): string {
  const cfg = getCachedBackendConfigSync();
  if (!cfg?.token || !url.includes("/api/") || /[?&]token=/.test(url)) {
    return url;
  }
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}token=${encodeURIComponent(cfg.token)}`;
}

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
  const full = path.startsWith("/") && cfg ? `${cfg.baseUrl}${path}` : path;
  return appendAuthToken(full);
}

export function uploadImage<T>(path: string, image: Blob): Promise<T> {
  return request<T>(path, {
    method: "POST",
    body: image,
    headers: { "Content-Type": image.type.startsWith("image/") ? image.type : "application/octet-stream" },
  });
}

export async function fetchBlob(url: string, init?: RequestInit): Promise<Blob> {
  const response = await fetch(url, init);
  if (!response.ok) {
    throw new ApiError(`HTTP ${response.status}: ${url}`, { status: response.status });
  }
  return response.blob();
}

export async function fetchStaticJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new ApiError(`HTTP ${response.status}: ${url}`, { status: response.status });
  }
  return (await response.json()) as T;
}

export async function pingBackend(): Promise<boolean> {
  try {
    const resp = await fetch("/health", { cache: "no-store" });
    return resp.ok;
  } catch {
    return false;
  }
}
