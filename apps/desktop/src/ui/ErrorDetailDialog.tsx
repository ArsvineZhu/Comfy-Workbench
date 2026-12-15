import { useEffect, useRef, useState } from "react";
import { AlertCircle, Check, Copy } from "lucide-react";
import { isMessageKey, useI18n } from "@/infra/i18n";
import { Badge } from "./badge";
import { Button } from "./button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./dialog";
import { copyToClipboard } from "./utils";

export interface ErrorDetailDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title?: string;
  readonly message: string;
  readonly code?: string;
  readonly traceId?: string;
  readonly retryable?: boolean;
  readonly detail?: string;
}

export function ErrorDetailDialog({
  open,
  onOpenChange,
  title,
  message,
  code,
  traceId,
  retryable,
  detail,
}: ErrorDetailDialogProps) {
  const { t } = useI18n();
  const sessionKey = `${open}:${code ?? ""}:${traceId ?? ""}:${message}`;
  const [copiedState, setCopiedState] = useState<{
    readonly kind: "all" | "trace";
    readonly key: string;
  } | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    [],
  );

  const copiedKind = copiedState?.key === sessionKey ? copiedState.kind : null;
  const trimmedDetail = detail?.trim() ?? "";
  const trimmedMessage = message.trim();
  const trimmedTraceId = traceId?.trim() ?? "";
  const codeKey = code ? `error.code.${code}` : "";
  const codeGuidance = codeKey && isMessageKey(codeKey) ? t(codeKey) : "";
  const hasSeparateDetail = Boolean(trimmedDetail && trimmedDetail !== trimmedMessage);
  const guidanceText = [
    codeGuidance && codeGuidance !== trimmedMessage ? codeGuidance : "",
    retryable ? t("error.retryableHint") : "",
  ]
    .filter(Boolean)
    .join(" ");

  const fullText = [
    trimmedMessage || codeGuidance,
    code ? `${t("error.codeLabel")}: ${code}` : "",
    trimmedTraceId ? `${t("error.traceIdLabel")}: ${trimmedTraceId}` : "",
    hasSeparateDetail ? trimmedDetail : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const copyValue = async (kind: "all" | "trace", value: string) => {
    if (!value) return;
    if (await copyToClipboard(value)) {
      setCopiedState({ kind, key: sessionKey });
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        setCopiedState(null);
        timerRef.current = null;
      }, 1800);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="error-detail-dialog" data-testid="error-detail-dialog">
        <div className="error-detail-dialog__header">
          <DialogTitle className="error-detail-dialog__title">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{title ?? t("error.dialogTitle")}</span>
          </DialogTitle>
          <DialogDescription>{t("error.detailsDescription")}</DialogDescription>
        </div>

        <div className="error-detail-dialog__body">
          <div className="error-detail-dialog__summary">
            {trimmedMessage || codeGuidance || t("error.unknown")}
          </div>

          {guidanceText ? <p className="error-detail-dialog__guidance">{guidanceText}</p> : null}

          {code || trimmedTraceId ? (
            <div className="error-detail-dialog__meta">
              {code ? <Badge variant="outline">{code}</Badge> : <span />}
              {trimmedTraceId ? (
                <div className="error-detail-dialog__trace">
                  <span className="error-detail-dialog__trace-label">
                    {t("error.traceIdLabel")}:
                  </span>
                  <code className="error-detail-dialog__trace-id">{trimmedTraceId}</code>
                  <button
                    type="button"
                    aria-label={t("error.copyTraceId")}
                    title={t("error.copyTraceId")}
                    onClick={() => void copyValue("trace", trimmedTraceId)}
                    className="error-detail-dialog__trace-copy"
                  >
                    {copiedKind === "trace" ? (
                      <Check className="h-3.5 w-3.5 text-[var(--geist-green)]" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          {hasSeparateDetail ? (
            <pre className="error-detail-dialog__details">{trimmedDetail}</pre>
          ) : null}
        </div>

        <div className="error-detail-dialog__footer">
          <Button size="sm" variant="secondary" onClick={() => void copyValue("all", fullText)}>
            {copiedKind === "all" ? (
              <Check className="h-3.5 w-3.5 text-[var(--geist-green)]" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            <span>{copiedKind === "all" ? t("common.copied") : t("error.copyDetails")}</span>
          </Button>
          <Button size="sm" variant="primary" shape="pill" onClick={() => onOpenChange(false)}>
            {t("common.close")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
