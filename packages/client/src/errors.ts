import {
  type ApiError,
  type ErrorCode,
  type GrantRequiredDetails,
  isApiErrorEnvelope,
  isGrantRequiredDetails,
  isRecord,
} from "@comfy-workbench/protocol";

export interface WorkbenchHttpErrorOptions {
  code: ErrorCode;
  status: number;
  retryable: boolean;
  messageKey?: string;
  traceId?: string;
  details?: ApiError["details"];
}

export class WorkbenchHttpError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  readonly messageKey?: string;
  readonly traceId?: string;
  readonly details: ApiError["details"];

  constructor(message: string, options: WorkbenchHttpErrorOptions) {
    super(message);
    this.name = "WorkbenchHttpError";
    this.code = options.code;
    this.status = options.status;
    this.retryable = options.retryable;
    if (options.messageKey) {
      this.messageKey = options.messageKey;
    }
    if (options.traceId) {
      this.traceId = options.traceId;
    }
    this.details = options.details;
  }
}

export class GrantRequiredError extends WorkbenchHttpError {
  readonly grant: GrantRequiredDetails;

  constructor(
    message: string,
    options: Omit<WorkbenchHttpErrorOptions, "code"> & { grant: GrantRequiredDetails },
  ) {
    super(message, { ...options, code: "GRANT_REQUIRED" });
    this.name = "GrantRequiredError";
    this.grant = options.grant;
  }
}

export interface ErrorNotice {
  message: string;
  messageKey?: string;
  detail?: string;
  code?: ErrorCode;
  traceId?: string;
  retryable?: boolean;
  grantRequired?: GrantRequiredDetails;
}

export function statusToErrorCode(status: number): ErrorCode {
  switch (status) {
    case 401:
      return "UNAUTHORIZED";
    case 403:
      return "FORBIDDEN";
    case 404:
      return "NOT_FOUND";
    case 408:
    case 504:
      return "TIMEOUT";
    case 409:
      return "CONFLICT";
    case 422:
      return "VALIDATION_ERROR";
    case 429:
      return "RATE_LIMITED";
    case 502:
    case 503:
      return "UPSTREAM_ERROR";
    default:
      return status >= 500 ? "INTERNAL_ERROR" : "BAD_REQUEST";
  }
}

export function parseHttpError(
  status: number,
  bodyText: string,
  fallbackTraceId?: string,
): WorkbenchHttpError {
  const trimmed = bodyText.trim();
  const normalizedFallbackTraceId = fallbackTraceId?.trim() || undefined;
  if (trimmed) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isApiErrorEnvelope(parsed)) {
        const message = parsed.message.trim() || `Request failed (${status})`;
        const traceId = parsed.traceId?.trim() || normalizedFallbackTraceId;
        const messageKey = parsed.messageKey?.trim() || undefined;
        if (parsed.code === "GRANT_REQUIRED" && isGrantRequiredDetails(parsed.details)) {
          const grant: GrantRequiredDetails = {
            resourceKind: parsed.details.resourceKind,
            resourceId: parsed.details.resourceId,
            suggestedAccess: parsed.details.suggestedAccess,
          };
          return new GrantRequiredError(message, {
            status,
            retryable: parsed.retryable,
            ...(messageKey ? { messageKey } : {}),
            ...(traceId ? { traceId } : {}),
            details: parsed.details,
            grant,
          });
        }
        return new WorkbenchHttpError(message, {
          code: parsed.code,
          status,
          retryable: parsed.retryable,
          ...(messageKey ? { messageKey } : {}),
          ...(traceId ? { traceId } : {}),
          details: parsed.details,
        });
      }
    } catch {
      // Non-JSON error body falls through to status-derived error below.
    }
  }

  const code = statusToErrorCode(status);
  const retryable = status === 408 || status === 429 || status === 502 || status === 503 || status === 504;
  return new WorkbenchHttpError(trimmed || `Request failed (${status})`, {
    code,
    status,
    retryable,
    ...(normalizedFallbackTraceId ? { traceId: normalizedFallbackTraceId } : {}),
  });
}

function prettyDetails(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value) ? value.length === 0 : isRecord(value) && Object.keys(value).length === 0) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function formatErrorNotice(err: unknown): ErrorNotice {
  if (err instanceof WorkbenchHttpError) {
    const formatted = prettyDetails(err.details);
    const detail = formatted || (err.message.length > 80 ? err.message : undefined);
    return {
      message: err.message,
      ...(err.messageKey ? { messageKey: err.messageKey } : {}),
      code: err.code,
      ...(err.traceId ? { traceId: err.traceId } : {}),
      ...(err instanceof GrantRequiredError ? { grantRequired: err.grant } : err.retryable ? { retryable: true } : {}),
      ...(detail ? { detail } : {}),
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return message.length > 80 ? { message, detail: message } : { message };
}
