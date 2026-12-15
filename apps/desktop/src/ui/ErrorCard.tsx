import { useState } from "react";
import type { APIError, Event as DiagEvent } from "@comfy-workbench/protocol";
import { AlertCircle, Check, ChevronDown, ChevronUp, Copy, RefreshCw } from "lucide-react";
import { isMessageKey, useI18n } from "@/infra/i18n";
import { callOp, isWorkbenchError } from "@/infra/ipc";
import { Badge } from "./badge";
import { Button } from "./button";
import { cn, copyToClipboard, formatTime } from "./utils";

export interface ErrorCardProps {
  readonly error: APIError | unknown;
  readonly title?: string;
  readonly onRetry?: () => void;
  readonly enableTraceDrawer?: boolean;
  readonly className?: string;
}

export function toAPIError(error: APIError | unknown): APIError {
  if (isWorkbenchError(error)) return error.api;
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code: unknown }).code === "string"
  ) {
    const raw = error as Partial<APIError> & { code: APIError["code"] };
    return {
      code: raw.code,
      message: raw.message,
      params: raw.params,
      retryable: Boolean(raw.retryable),
      traceId: raw.traceId ?? "",
      missingPermission: raw.missingPermission,
      suggestion: raw.suggestion,
    };
  }
  return {
    code: "INTERNAL_ERROR",
    message: error instanceof Error ? error.message : error != null ? String(error) : undefined,
    retryable: false,
    traceId: "",
  };
}

export function ErrorCard({
  error,
  title,
  onRetry,
  enableTraceDrawer = true,
  className,
}: ErrorCardProps) {
  const { t } = useI18n();
  const api = toAPIError(error);
  const [copied, setCopied] = useState(false);
  const [traceOpen, setTraceOpen] = useState(false);
  const [traceLoading, setTraceLoading] = useState(false);
  const [traceEvents, setTraceEvents] = useState<readonly DiagEvent[] | null>(null);

  const codeKey = `error.code.${api.code}`;
  const localizedSummary = isMessageKey(codeKey) ? t(codeKey) : (api.message ?? t("error.unknown"));

  const handleCopyTrace = async () => {
    if (api.traceId && (await copyToClipboard(api.traceId))) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }
  };

  const handleToggleTrace = async () => {
    if (!api.traceId) return;
    const next = !traceOpen;
    setTraceOpen(next);
    if (next && traceEvents === null && !traceLoading) {
      setTraceLoading(true);
      try {
        setTraceEvents(await callOp("diag.show", { traceId: api.traceId }));
      } catch {
        setTraceEvents([]);
      } finally {
        setTraceLoading(false);
      }
    }
  };

  return (
    <div
      role="alert"
      data-error-code={api.code}
      className={cn(
        "rounded-xl border border-[var(--geist-red)]/35 bg-[var(--geist-red-soft)] p-3.5 text-xs text-[var(--fg-primary)]",
        className,
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-start gap-2.5">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--geist-red)]" />
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold">{title ?? t("error.dialogTitle")}</span>
              <Badge variant="red" className="tabular-mono">
                {api.code}
              </Badge>
            </div>
            <p className="text-[var(--fg-primary)]">{localizedSummary}</p>
            {api.message && api.message !== localizedSummary ? (
              <p className="tabular-mono text-[11px] text-[var(--fg-secondary)]">{api.message}</p>
            ) : null}
            {api.suggestion ? (
              <p className="text-[11px] text-[var(--fg-secondary)]">{api.suggestion}</p>
            ) : api.retryable ? (
              <p className="text-[11px] text-[var(--fg-secondary)]">{t("error.retryableHint")}</p>
            ) : null}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {api.traceId ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => void handleCopyTrace()}
              aria-label={t("error.copyTraceId")}
              className="tabular-mono"
            >
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              <span>{api.traceId}</span>
            </Button>
          ) : null}
          {enableTraceDrawer && api.traceId ? (
            <Button size="sm" variant="ghost" onClick={() => void handleToggleTrace()}>
              {traceOpen ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
              <span>{t(traceOpen ? "error.hideDiag" : "error.showDiag")}</span>
            </Button>
          ) : null}
          {onRetry ? (
            <Button size="sm" variant="secondary" onClick={onRetry}>
              <RefreshCw className="h-3.5 w-3.5" />
              <span>{t("common.retry")}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {api.params && Object.keys(api.params).length > 0 ? (
        <dl className="mt-2.5 grid grid-cols-2 gap-1.5 rounded-lg bg-[var(--bg-surface)]/80 p-2 text-[11px]">
          {Object.entries(api.params).map(([k, v]) => (
            <div key={k} className="truncate">
              <dt className="inline font-medium text-[var(--fg-muted)]">{k}: </dt>
              <dd className="tabular-mono inline text-[var(--fg-primary)]">{String(v)}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      {traceOpen ? (
        <div className="mt-2.5 max-h-48 overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2.5">
          {traceLoading ? (
            <p className="text-[11px] text-[var(--fg-muted)]">{t("common.loading")}</p>
          ) : traceEvents?.length ? (
            <ul className="space-y-1.5 text-[11px]">
              {traceEvents.map((ev, idx) => (
                <li key={`${ev.at}-${idx}`} className="tabular-mono flex flex-wrap gap-2">
                  <span className="text-[var(--fg-muted)]">{formatTime(ev.at)}</span>
                  <span className="font-semibold text-[var(--geist-blue)]">{ev.name}</span>
                  <span className="text-[var(--fg-secondary)]">[{ev.level}]</span>
                  <span>{ev.source}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[11px] text-[var(--fg-muted)]">{t("error.noDiagEvents")}</p>
          )}
        </div>
      ) : null}
    </div>
  );
}
