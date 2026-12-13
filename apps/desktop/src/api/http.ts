import { QueryClient } from "@tanstack/react-query";
import {
  GrantRequiredError,
  WorkbenchClient,
  WorkbenchHttpError,
  createWorkbenchApi,
  formatErrorNotice as formatClientErrorNotice,
  type ErrorNotice as ClientErrorNotice,
} from "@comfy-workbench/client";
import type { ApiErrorDetails, ComfyNodeErrorDetail } from "@comfy-workbench/protocol";
import { defaultTranslate, isMessageKey, type Translate } from "@/i18n";
import { getBackendConfig, getCachedBackendConfigSync, isTauriRuntime, readBrowserBootstrapToken } from "@/lib/platform";

export { WorkbenchHttpError };

export interface ErrorNotice extends ClientErrorNotice {
  message: string;
  detail?: string;
}

export function createWorkbenchQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        refetchOnWindowFocus: false,
        retry: false,
      },
    },
  });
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
  try {
    await workbenchApi.auth.loginSession({ token });
    browserSessionToken = token;
  } catch {
    // Bearer headers remain active even if cookie exchange is unavailable (e.g. unit tests).
  }
}

function formatNodeErrorEntry(entry: ComfyNodeErrorDetail, t: Translate): string {
  const nodeLabel = t("error.nodeLabel", { nodeId: entry.nodeId });
  const header = entry.classType ? `${nodeLabel} (${entry.classType})` : nodeLabel;
  const bodyParts: string[] = [];
  if (entry.message.trim()) bodyParts.push(entry.message.trim());
  if (entry.details?.trim() && entry.details.trim() !== entry.message.trim()) {
    bodyParts.push(entry.details.trim());
  }
  const body = bodyParts.join(" — ");
  return body ? `${header}: ${body}` : header;
}

function formatRichDetails(message: string, details: ApiErrorDetails | undefined, t: Translate): ErrorNotice {
  const sections: string[] = [];
  if (details) {
    switch (details.kind) {
      case "comfyNodeErrors": {
        const lines = details.nodeErrors.map((entry) => formatNodeErrorEntry(entry, t)).filter(Boolean);
        if (lines.length > 0) sections.push(lines.join("\n"));
        break;
      }
      case "workflowModeError": {
        const parts = [details.modeErrorCode];
        if (details.field) parts.push(`${t("error.fieldLabel")}: ${details.field}`);
        sections.push(parts.join(" — "));
        break;
      }
      case "grantRequired": {
        sections.push(
          `${t("error.resourceLabel")}: ${details.resourceKind}:${details.resourceId} (${details.suggestedAccess})`,
        );
        break;
      }
    }
  }
  const detail = sections.length > 0 ? sections.join("\n\n") : message.length > 80 ? message : undefined;
  return { message, ...(detail ? { detail } : {}) };
}

function resolveLocalizedHttpMessage(err: WorkbenchHttpError, t: Translate): string {
  if (err.messageKey && isMessageKey(err.messageKey)) {
    return t(err.messageKey);
  }
  const trimmed = err.message.trim();
  if (trimmed) {
    return trimmed;
  }
  return t(`error.code.${err.code}` as const);
}

export function formatErrorNotice(err: unknown, t: Translate = defaultTranslate): ErrorNotice {
  if (err instanceof GrantRequiredError) {
    const base = formatClientErrorNotice(err);
    return {
      ...base,
      message: resolveLocalizedHttpMessage(err, t),
    };
  }
  if (err instanceof WorkbenchHttpError) {
    const localizedMessage = resolveLocalizedHttpMessage(err, t);
    const meta = {
      code: err.code,
      ...(err.messageKey ? { messageKey: err.messageKey } : {}),
      ...(err.traceId ? { traceId: err.traceId } : {}),
      ...(err.retryable ? { retryable: true } : {}),
    };
    if (err.details) {
      return { ...formatRichDetails(localizedMessage, err.details, t), ...meta };
    }
    return { ...formatClientErrorNotice(err), message: localizedMessage };
  }
  return formatClientErrorNotice(err);
}

export function notifyApiError(
  onNotify:
    | ((msg: string, tone?: "default" | "error", detail?: string, meta?: Omit<ErrorNotice, "message" | "detail">) => void)
    | undefined,
  t: Translate,
  err: unknown,
): void {
  if (!onNotify) return;
  const notice = formatErrorNotice(err, t);
  onNotify(notice.message, "error", notice.detail, notice);
}

/** Prepend the Tauri backend origin for relative `/api/...` paths. Never appends `?token=`. */
export function resolveBackendUrl(path: string): string {
  if (
    !path ||
    path.startsWith("http://") ||
    path.startsWith("https://") ||
    path.startsWith("data:") ||
    path.startsWith("blob:") ||
    path.startsWith("//")
  ) {
    return path;
  }
  const cfg = getCachedBackendConfigSync();
  return path.startsWith("/") && cfg?.baseUrl ? `${cfg.baseUrl}${path}` : path;
}

export function fetchBlob(url: string, signal?: AbortSignal): Promise<Blob> {
  return workbenchClient.getBlob(url, signal);
}

export function pingBackend(signal?: AbortSignal): Promise<boolean> {
  return workbenchClient.ping(signal);
}
