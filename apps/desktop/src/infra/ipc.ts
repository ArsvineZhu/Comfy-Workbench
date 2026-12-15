import { Call, Events } from "@wailsio/runtime";
import type {
  APIError,
  ErrorCode,
  FileDialogOpts,
  HostStatus,
  MediaVariant,
  OperationInput,
  OperationName,
  OperationOutput,
  TaggedEvent,
} from "@comfy-workbench/protocol";

export interface TestTransportMock {
  callOp?: (name: string, input: unknown) => Promise<unknown>;
  bootStatus?: () => Promise<{ status: HostStatus; bootError?: APIError }>;
  pickFiles?: (opts: FileDialogOpts) => Promise<readonly string[]>;
  pickDirectory?: (title?: string) => Promise<string>;
}

const VALID_CODES = new Set<string>([
  "UNAUTHORIZED",
  "FORBIDDEN",
  "GRANT_REQUIRED",
  "NOT_FOUND",
  "CONFLICT",
  "VALIDATION_ERROR",
  "TIMEOUT",
  "CANCELLED",
  "UPSTREAM_ERROR",
  "WORKER_UNAVAILABLE",
  "MODEL_NOT_READY",
  "GPU_UNAVAILABLE",
  "DATA_DIR_LOCKED",
  "DATA_DIR_UNUSABLE",
  "DATA_SCHEMA_MISMATCH",
  "HOST_BOOT",
  "INTERNAL_ERROR",
]);

let activeTestTransport: TestTransportMock | undefined;
const eventSubscribers = new Set<(ev: TaggedEvent) => void>();

export class WorkbenchError extends Error {
  readonly api: APIError;
  constructor(api: APIError) {
    super(api.message || api.code);
    this.name = "WorkbenchError";
    this.api = api;
  }
}

export function isWorkbenchError(err: unknown): err is WorkbenchError {
  return err instanceof WorkbenchError;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null;
}

function coerceAPIError(candidate: unknown): APIError | null {
  if (Array.isArray(candidate) && candidate.length === 1) return coerceAPIError(candidate[0]);
  if (typeof candidate === "string") {
    const t = candidate.trim();
    if (t.startsWith("{") && t.endsWith("}")) {
      try {
        return coerceAPIError(JSON.parse(t));
      } catch {
        return null;
      }
    }
    return null;
  }
  if (!isRecord(candidate) || typeof candidate.code !== "string") return null;
  const code = (VALID_CODES.has(candidate.code) ? candidate.code : "INTERNAL_ERROR") as ErrorCode;
  return {
    code,
    message: typeof candidate.message === "string" ? candidate.message : undefined,
    params: isRecord(candidate.params) ? candidate.params : undefined,
    retryable: typeof candidate.retryable === "boolean" ? candidate.retryable : false,
    traceId: typeof candidate.traceId === "string" ? candidate.traceId : "",
    missingPermission:
      typeof candidate.missingPermission === "string" ? candidate.missingPermission : undefined,
    suggestion: typeof candidate.suggestion === "string" ? candidate.suggestion : undefined,
  };
}

function normalizeError(err: unknown): WorkbenchError {
  if (isWorkbenchError(err)) return err;
  const direct = coerceAPIError(err);
  if (direct) return new WorkbenchError(direct);
  if (isRecord(err)) {
    const nested = coerceAPIError(err.api) ?? coerceAPIError(err.cause);
    if (nested) return new WorkbenchError(nested);
    if (typeof err.message === "string") {
      const parsed = coerceAPIError(err.message);
      if (parsed) return new WorkbenchError(parsed);
      return new WorkbenchError({
        code: "INTERNAL_ERROR",
        message: err.message,
        retryable: false,
        traceId: "",
      });
    }
  }
  return new WorkbenchError({
    code: "INTERNAL_ERROR",
    message: err instanceof Error ? err.message : String(err),
    retryable: false,
    traceId: "",
  });
}

function parseBridgePayload<T>(raw: unknown): T {
  if (typeof raw !== "string") return raw as T;
  const trimmed = raw.trim();
  if (!trimmed) return undefined as T;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    return raw as T;
  }
}

export async function getBootStatus(): Promise<{ status: HostStatus; bootError?: APIError }> {
  try {
    if (activeTestTransport?.bootStatus) return await activeTestTransport.bootStatus();
    const raw = (await Call.ByName("main.DesktopBridge.BootStatus")) as unknown;
    const parsed = parseBridgePayload<{ status: HostStatus; bootError?: APIError }>(raw);
    const bootError = parsed.bootError ?? parsed.status.error;
    return bootError ? { status: parsed.status, bootError } : { status: parsed.status };
  } catch (err) {
    const wbErr = normalizeError(err);
    return {
      status: {
        kind: "failed",
        build: "desktop",
        runningJobs: 0,
        openProposals: 0,
        pendingApprovals: 0,
        pendingLogins: 0,
        error: wbErr.api,
      },
      bootError: wbErr.api,
    };
  }
}

export async function callOp<N extends OperationName>(
  name: N,
  input: OperationInput<N>,
): Promise<OperationOutput<N>> {
  try {
    if (activeTestTransport?.callOp) {
      return parseBridgePayload<OperationOutput<N>>(
        await activeTestTransport.callOp(name, input ?? {}),
      );
    }
    const raw = (await Call.ByName(
      "main.DesktopBridge.Dispatch",
      name,
      JSON.stringify(input ?? {}),
    )) as unknown;
    return parseBridgePayload<OperationOutput<N>>(raw);
  } catch (err) {
    throw normalizeError(err);
  }
}

export function subscribeEvents(listener: (ev: TaggedEvent) => void): () => void {
  eventSubscribers.add(listener);
  let offWails: (() => void) | undefined;
  if (!activeTestTransport) {
    try {
      offWails = Events.On("workbench:event", (wailsEv: unknown) => {
        const unwrapped =
          isRecord(wailsEv) && "data" in wailsEv && "name" in wailsEv ? wailsEv.data : wailsEv;
        const parsed = parseBridgePayload<TaggedEvent>(unwrapped);
        if (isRecord(parsed) && "event" in parsed) listener(parsed);
      });
    } catch {
      offWails = undefined;
    }
  }
  return () => {
    eventSubscribers.delete(listener);
    offWails?.();
  };
}

function appendMediaCacheKey(base: string, cacheKey?: string | number): string {
  if (cacheKey === undefined || cacheKey === "") {
    return base;
  }
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}v=${encodeURIComponent(String(cacheKey))}`;
}

export function mediaUrl(
  variant: MediaVariant | "original" | "preview",
  id: string,
  cacheKey?: string | number,
): string {
  if (id.startsWith("/_wb/media/preview/")) {
    return appendMediaCacheKey(id, cacheKey);
  }
  if (id.startsWith("preview:")) {
    const token = id.slice("preview:".length);
    return appendMediaCacheKey(`/_wb/media/preview/${encodeURIComponent(token)}`, cacheKey);
  }
  if (variant === "preview") {
    return appendMediaCacheKey(`/_wb/media/preview/${encodeURIComponent(id)}`, cacheKey);
  }
  const v = variant === "original" ? "blob" : variant;
  return appendMediaCacheKey(`/_wb/media/${v}/${encodeURIComponent(id)}`, cacheKey);
}

export async function pickFiles(opts: Partial<FileDialogOpts> = {}): Promise<readonly string[]> {
  const normalized: FileDialogOpts = {
    title: opts.title ?? "",
    multiple: opts.multiple ?? false,
    filters: opts.filters,
  };
  try {
    if (activeTestTransport?.pickFiles) return await activeTestTransport.pickFiles(normalized);
    const parsed = parseBridgePayload<readonly string[] | null>(
      await Call.ByName("main.DesktopBridge.PickFiles", normalized),
    );
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    throw normalizeError(err);
  }
}

export async function pickDirectory(title = ""): Promise<string> {
  try {
    if (activeTestTransport?.pickDirectory) return await activeTestTransport.pickDirectory(title);
    const parsed = parseBridgePayload<string | null>(
      await Call.ByName("main.DesktopBridge.PickDirectory", title),
    );
    return typeof parsed === "string" ? parsed : "";
  } catch (err) {
    throw normalizeError(err);
  }
}

export function configureTestTransport(mock?: TestTransportMock): void {
  activeTestTransport = mock;
}

export function emitTestEvent(ev: TaggedEvent): void {
  for (const listener of eventSubscribers) listener(ev);
}
