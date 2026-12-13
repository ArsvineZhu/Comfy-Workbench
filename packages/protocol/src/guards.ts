import type {
  AccessLevel,
  ApiError,
  ErrorCode,
  GrantRequiredDetails,
  ResourceKind,
  Sensitivity,
  TaggedEvent,
} from "./generated";

const ERROR_CODE_SET: ReadonlySet<string> = new Set<ErrorCode>([
  "GRANT_REQUIRED",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "VALIDATION_ERROR",
  "BAD_REQUEST",
  "RATE_LIMITED",
  "UPSTREAM_ERROR",
  "TIMEOUT",
  "CANCELLED",
  "INTERNAL_ERROR",
]);

const RESOURCE_KIND_SET: ReadonlySet<string> = new Set<ResourceKind>([
  "collection",
  "scene",
  "run",
  "asset",
  "loraProject",
]);

const ACCESS_LEVEL_SET: ReadonlySet<string> = new Set<AccessLevel>(["read", "propose", "run"]);

const SENSITIVITY_SET: ReadonlySet<string> = new Set<Sensitivity>([
  "public",
  "userContent",
  "sensitiveMedia",
]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && ERROR_CODE_SET.has(value);
}

export function isResourceKind(value: unknown): value is ResourceKind {
  return typeof value === "string" && RESOURCE_KIND_SET.has(value);
}

export function isAccessLevel(value: unknown): value is AccessLevel {
  return typeof value === "string" && ACCESS_LEVEL_SET.has(value);
}

export function isSensitivity(value: unknown): value is Sensitivity {
  return typeof value === "string" && SENSITIVITY_SET.has(value);
}

export function isApiErrorEnvelope(value: unknown): value is ApiError {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isErrorCode(value.code) &&
    typeof value.message === "string" &&
    typeof value.retryable === "boolean" &&
    (value.messageKey === undefined || typeof value.messageKey === "string") &&
    (value.traceId === undefined || typeof value.traceId === "string")
  );
}

export function isGrantRequiredDetails(value: unknown): value is GrantRequiredDetails {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isResourceKind(value.resourceKind) &&
    typeof value.resourceId === "string" &&
    value.resourceId.length > 0 &&
    isAccessLevel(value.suggestedAccess)
  );
}

export function isTaggedEvent(value: unknown): value is TaggedEvent {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.id === "number" &&
    Number.isFinite(value.id) &&
    typeof value.timestampMs === "number" &&
    Number.isFinite(value.timestampMs) &&
    (value.traceId === undefined || typeof value.traceId === "string") &&
    isSensitivity(value.sensitivity) &&
    isRecord(value.event) &&
    typeof value.event.type === "string"
  );
}
