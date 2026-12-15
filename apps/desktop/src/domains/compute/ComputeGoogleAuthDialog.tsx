import { useCallback, useEffect, useRef, useState } from "react";
import { Copy, ExternalLink, KeyRound, Loader2, RefreshCw } from "lucide-react";
import type { ComputeColabAuthStartOutput } from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import { Badge, Button, Dialog, DialogContent, DialogTitle, ErrorCard, Input } from "../../ui";

interface GoogleAuthDialogProps {
  readonly open: boolean;
  readonly colabAuthed?: boolean;
  readonly authFlow: ComputeColabAuthStartOutput | null;
  readonly busy: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onStartAuth: () => Promise<void>;
  readonly onResetAuthFlow?: () => void;
  readonly onCompleteAuth: (flowId: string, code: string) => Promise<void>;
  readonly onCopyText: (value: string) => void;
}

export function GoogleAuthDialog({
  open,
  colabAuthed = false,
  authFlow,
  busy,
  onOpenChange,
  onStartAuth,
  onResetAuthFlow,
  onCompleteAuth,
  onCopyText,
}: GoogleAuthDialogProps) {
  const { t } = useI18n();
  const [code, setCode] = useState("");
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<unknown>(null);
  const startedRef = useRef(false);
  const onStartAuthRef = useRef(onStartAuth);
  onStartAuthRef.current = onStartAuth;

  const [prevOpen, setPrevOpen] = useState(open);
  if (prevOpen !== open) {
    setPrevOpen(open);
    if (!open) {
      setStarting(false);
      setStartError(null);
      setCode("");
    }
  }

  const triggerStart = useCallback(async () => {
    startedRef.current = true;
    setStartError(null);
    setStarting(true);
    try {
      await onStartAuthRef.current();
    } catch (err) {
      setStartError(err);
    } finally {
      setStarting(false);
    }
  }, []);

  useEffect(() => {
    if (!open) {
      startedRef.current = false;
      onResetAuthFlow?.();
      return;
    }
    if (!colabAuthed && !authFlow && !startedRef.current) {
      void triggerStart();
    }
  }, [authFlow, colabAuthed, onResetAuthFlow, open, triggerStart]);

  const showAuthorizedSummary = colabAuthed && !authFlow && !starting && !startError;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          startedRef.current = false;
          setStarting(false);
          setStartError(null);
          setCode("");
        }
        onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-md space-y-3">
        <DialogTitle className="flex items-center gap-2 text-sm">
          <KeyRound className="h-4 w-4 text-[var(--geist-blue)]" />
          <span>{t("auth.title")}</span>
          {colabAuthed ? <Badge variant="green">{t("compute.authorized")}</Badge> : null}
        </DialogTitle>

        {showAuthorizedSummary ? (
          <div className="space-y-3 text-xs">
            <p className="text-[var(--fg-secondary)]">{t("compute.createColabDesc")}</p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => onOpenChange(false)}>
                {t("common.close")}
              </Button>
              <Button
                variant="primary"
                disabled={busy || starting}
                onClick={() => void triggerStart()}
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{t("compute.switchAccount")}</span>
              </Button>
            </div>
          </div>
        ) : startError && !authFlow ? (
          <ErrorCard error={startError} onRetry={() => void triggerStart()} />
        ) : !authFlow ? (
          <div className="flex items-center gap-2 py-4 text-xs text-[var(--fg-muted)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>{t("auth.generating")}</span>
          </div>
        ) : (
          <div className="space-y-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="primary"
                onClick={() => window.open(authFlow.authUrl, "_blank", "noopener,noreferrer")}
              >
                <ExternalLink className="h-3.5 w-3.5" />
                <span>{t("auth.openLogin")}</span>
              </Button>
              <Button size="sm" variant="secondary" onClick={() => onCopyText(authFlow.authUrl)}>
                <Copy className="h-3.5 w-3.5" />
                <span>{t("auth.copyLink")}</span>
              </Button>
            </div>

            <div className="space-y-1">
              <span className="text-[11px] text-[var(--fg-secondary)]">{t("auth.codeLabel")}</span>
              <Input
                value={code}
                onChange={(e) => setCode(e.currentTarget.value)}
                placeholder={t("compute.authCodePlaceholder")}
                aria-label={t("auth.codeLabel")}
                className="font-mono"
              />
            </div>

            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => onOpenChange(false)}>
                {t("common.cancel")}
              </Button>
              <Button
                variant="primary"
                disabled={busy || !code.trim()}
                onClick={() =>
                  void onCompleteAuth(authFlow.flowId, code.trim()).then(() => {
                    setCode("");
                    onOpenChange(false);
                  })
                }
              >
                {t("auth.submitCode")}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
