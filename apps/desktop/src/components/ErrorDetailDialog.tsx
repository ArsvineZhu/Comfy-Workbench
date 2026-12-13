import { useEffect, useRef, useState } from "react";
import type { ErrorCode } from "@comfy-workbench/protocol";
import { AlertCircle, Check, Copy } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useI18n, type MessageKey } from "@/i18n";
import { copyText } from "@/lib/platform";
import "@/styles/components/ErrorDetailDialog.css";

interface ErrorDetailDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  message: string;
  code?: ErrorCode;
  traceId?: string;
  retryable?: boolean;
  detail?: string;
}

export function ErrorDetailDialog({ open, onOpenChange, title, message, code, traceId, retryable, detail }: ErrorDetailDialogProps) {
  const { t } = useI18n();
  const [copiedKind, setCopiedKind] = useState<"all" | "trace" | null>(null);
  const timerRef = useRef<number | null>(null);

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => {
    setCopiedKind(null);
    return clearTimer;
  }, [code, detail, message, open, traceId]);

  const trimmedDetail = detail?.trim() ?? "";
  const trimmedMessage = message.trim();
  const trimmedTraceId = traceId?.trim() ?? "";
  const codeGuidance = code ? t(`error.code.${code}` as MessageKey) : "";
  const hasSeparateDetail = Boolean(trimmedDetail && trimmedDetail !== trimmedMessage);
  const guidanceText = [
    codeGuidance && codeGuidance !== trimmedMessage ? codeGuidance : "",
    retryable ? t("error.retryableHint") : "",
  ].filter(Boolean).join(" ");

  const fullText = [
    trimmedMessage || codeGuidance,
    code ? `Code: ${code}` : "",
    trimmedTraceId ? `${t("error.traceIdLabel")}: ${trimmedTraceId}` : "",
    hasSeparateDetail ? trimmedDetail : "",
  ].filter(Boolean).join("\n\n");

  const copyValue = async (kind: "all" | "trace", value: string) => {
    if (!value) return;
    try {
      await copyText(value);
      setCopiedKind(kind);
      clearTimer();
      timerRef.current = window.setTimeout(() => {
        setCopiedKind(null);
        timerRef.current = null;
      }, 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="error-detail-dialog">
        <div className="error-detail-dialog__header">
          <DialogTitle className="error-detail-dialog__title">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{title ?? t("error.dialogTitle")}</span>
          </DialogTitle>
          <DialogDescription>{t("studio.errorDetailsDescription")}</DialogDescription>
        </div>

        <div className="error-detail-dialog__body">
          <div className="error-detail-dialog__summary">{trimmedMessage || codeGuidance || t("studio.unknownError")}</div>

          {guidanceText ? <p className="error-detail-dialog__guidance">{guidanceText}</p> : null}

          {code || trimmedTraceId ? (
            <div className="error-detail-dialog__meta">
              {code ? <Badge variant="outline">{code}</Badge> : <span />}
              {trimmedTraceId ? (
                <div className="error-detail-dialog__trace">
                  <span className="error-detail-dialog__trace-label">{t("error.traceIdLabel")}:</span>
                  <code className="error-detail-dialog__trace-id">{trimmedTraceId}</code>
                  <button
                    type="button"
                    aria-label={t("error.copyTraceId")}
                    title={t("error.copyTraceId")}
                    onClick={() => void copyValue("trace", trimmedTraceId)}
                    className="error-detail-dialog__trace-copy"
                  >
                    {copiedKind === "trace" ? <Check className="h-3.5 w-3.5 text-[var(--geist-green)]" /> : <Copy className="h-3.5 w-3.5" />}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          {hasSeparateDetail ? <pre className="error-detail-dialog__details">{trimmedDetail}</pre> : null}
        </div>

        <div className="error-detail-dialog__footer">
          <Button size="sm" variant="secondary" onClick={() => void copyValue("all", fullText)}>
            {copiedKind === "all" ? <Check className="h-3.5 w-3.5 text-[var(--geist-green)]" /> : <Copy className="h-3.5 w-3.5" />}
            <span>{copiedKind === "all" ? t("studio.copied") : t("studio.copyErrorDetails")}</span>
          </Button>
          <Button size="sm" variant="primary" shape="pill" onClick={() => onOpenChange(false)}>
            {t("studio.close")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
