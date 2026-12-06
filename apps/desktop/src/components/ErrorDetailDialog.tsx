import { useEffect, useRef, useState } from "react";
import { AlertCircle, Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { copyText } from "@/lib/platform";
import { useI18n } from "@/i18n";

interface ErrorDetailDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  message: string;
  detail?: string;
}

export function ErrorDetailDialog({
  open,
  onOpenChange,
  title = "错误详情",
  message,
  detail,
}: ErrorDetailDialogProps) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setCopied(false);
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [detail, message, open]);

  const trimmedDetail = detail?.trim() ?? "";
  const trimmedMessage = message.trim();
  const hasSeparateDetail = Boolean(trimmedDetail && trimmedDetail !== trimmedMessage);
  const fullText = hasSeparateDetail ? `${trimmedMessage}\n\n${trimmedDetail}` : trimmedMessage;

  const handleCopy = async () => {
    if (!fullText) {
      return;
    }
    try {
      await copyText(fullText);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl max-h-[85vh] flex flex-col gap-3.5 overflow-hidden">
        <div className="shrink-0 space-y-1">
          <DialogTitle className="flex items-center gap-2 text-[var(--geist-red)]">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{title}</span>
          </DialogTitle>
          <DialogDescription>{t("studio.errorDetailsDescription")}</DialogDescription>
        </div>

        <div className="flex-1 overflow-y-auto space-y-3 pr-0.5">
          <div className="select-text whitespace-pre-wrap break-words rounded-lg border border-[var(--geist-red)]/30 bg-[var(--geist-red-soft)]/50 px-3 py-2.5 text-xs leading-relaxed text-[var(--fg-primary)]">
            {trimmedMessage || t("studio.unknownError")}
          </div>

          {hasSeparateDetail ? (
            <pre className="max-h-72 overflow-y-auto select-text whitespace-pre-wrap break-words rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-3 font-mono text-[11px] leading-relaxed text-[var(--fg-secondary)]">
              {trimmedDetail}
            </pre>
          ) : null}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-hairline)] pt-3 shrink-0">
          <Button size="sm" variant="secondary" onClick={() => void handleCopy()}>
            {copied ? <Check className="h-3.5 w-3.5 text-[var(--geist-green)]" /> : <Copy className="h-3.5 w-3.5" />}
            <span>{copied ? t("studio.copied") : t("studio.copyErrorDetails")}</span>
          </Button>
          <Button size="sm" variant="primary" shape="pill" onClick={() => onOpenChange(false)}>
            {t("studio.close")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
