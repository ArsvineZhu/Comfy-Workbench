import { useEffect, useState } from "react";
import { Copy, ExternalLink, KeyRound, Loader2 } from "lucide-react";
import { workbenchApi } from "@/api/http";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/i18n";
import { copyText, openExternalUrl } from "@/lib/platform";
import { errorMessage } from "@/lib/utils";

interface GoogleAuthDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAuthenticated: () => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

export function GoogleAuthDialog({ open, onOpenChange, onAuthenticated, onNotify }: GoogleAuthDialogProps) {
  const { t } = useI18n();
  const [flowId, setFlowId] = useState("");
  const [authUrl, setAuthUrl] = useState("");
  const [code, setCode] = useState("");
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) {
      setFlowId("");
      setAuthUrl("");
      setCode("");
      return;
    }
    let cancelled = false;
    setLoading(true);
    void workbenchApi.compute
      .colabAuthStart()
      .then((res) => {
        if (!cancelled) {
          setFlowId(res.flowId);
          setAuthUrl(res.authUrl);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          onNotify(errorMessage(err), "error");
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, onNotify]);

  const handleComplete = async () => {
    if (!flowId || !code.trim()) {
      return;
    }
    setSubmitting(true);
    try {
      await workbenchApi.compute.colabAuthComplete({ flowId, code: code.trim() });
      onNotify(t("auth.success"));
      onOpenChange(false);
      onAuthenticated();
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md space-y-3">
        <DialogTitle className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-[var(--fg-secondary)]" />
          <span>{t("auth.title")}</span>
        </DialogTitle>

        {loading ? (
          <div className="flex items-center gap-2 py-6 text-xs text-[var(--fg-muted)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>{t("auth.generating")}</span>
          </div>
        ) : (
          <div className="space-y-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="primary" disabled={!authUrl} onClick={() => authUrl && void openExternalUrl(authUrl)}>
                <ExternalLink className="h-3.5 w-3.5" />
                {t("auth.openLogin")}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={!authUrl}
                onClick={() => authUrl && void copyText(authUrl).then(() => onNotify(t("auth.linkCopied")))}
              >
                <Copy className="h-3.5 w-3.5" />
                {t("auth.copyLink")}
              </Button>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-[var(--fg-secondary)]">{t("auth.codeLabel")}</label>
              <Input
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="4/0A..."
                className="tabular-mono"
              />
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <Button variant="ghost" onClick={() => onOpenChange(false)}>
                {t("common.cancel")}
              </Button>
              <Button variant="primary" disabled={submitting || !flowId || !code.trim()} onClick={() => void handleComplete()}>
                {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                {t("auth.submitCode")}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
