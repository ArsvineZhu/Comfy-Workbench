import { useState } from "react";
import type { InteractivePrompt, JobView } from "@comfy-workbench/protocol";
import { Check, ExternalLink, Eye, EyeOff, KeyRound, ShieldAlert, X } from "lucide-react";
import { useI18n } from "@/infra/i18n";
import { useLiveJobPrompt, useOpMutation } from "@/infra/query";
import { Badge } from "./badge";
import { Button } from "./button";
import { Input } from "./input";
import { cn } from "./utils";

export interface InteractivePromptBannerProps {
  readonly job: JobView;
  readonly promptOverride?: InteractivePrompt;
  readonly className?: string;
}

export function InteractivePromptBanner({
  job,
  promptOverride,
  className,
}: InteractivePromptBannerProps) {
  const { t } = useI18n();
  const livePrompt = useLiveJobPrompt(job.id);
  const prompt = promptOverride ?? livePrompt ?? job.pendingPrompt;
  const [inputValue, setInputValue] = useState("");
  const [revealSecret, setRevealSecret] = useState(false);

  const approveMut = useOpMutation("job.approve", { invalidateDomains: ["jobs"] });
  const rejectMut = useOpMutation("job.reject", { invalidateDomains: ["jobs"] });
  const inputMut = useOpMutation("job.input", {
    invalidateDomains: ["jobs"],
    onSuccess: () => {
      setInputValue("");
      setRevealSecret(false);
    },
  });

  if (job.status === "awaitingApproval") {
    const busy = approveMut.isPending || rejectMut.isPending;
    return (
      <div
        data-testid="job-approval-banner"
        data-job-id={job.id}
        className={cn(
          "flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--geist-amber)]/40 bg-[var(--geist-amber-soft)] px-3.5 py-2.5 text-xs",
          className,
        )}
      >
        <div className="flex min-w-0 items-start gap-2.5">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[var(--geist-amber)]" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-[var(--fg-primary)]">
                {t("prompt.approval.title")}
              </span>
              <Badge variant="amber">{t("prompt.approval.riskBadge")}</Badge>
              <span className="tabular-mono truncate text-[11px] text-[var(--fg-secondary)]">
                {job.label || job.kind}
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-[var(--fg-secondary)]">
              {t("prompt.approval.desc")}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => rejectMut.mutate({ id: job.id })}
          >
            <X className="h-3.5 w-3.5" />
            <span>{t("prompt.approval.reject")}</span>
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() => approveMut.mutate({ id: job.id })}
          >
            <Check className="h-3.5 w-3.5" />
            <span>{t("prompt.approval.approve")}</span>
          </Button>
        </div>
      </div>
    );
  }

  if (job.status !== "waitingInput" && !prompt) return null;

  const isSecret = Boolean(prompt?.secret);
  const confirmOnly = Boolean(prompt?.confirmOnly);
  const promptUrl = prompt?.url?.trim() || "";
  const submitValue = (val: string) => {
    if (confirmOnly || val.trim()) {
      inputMut.mutate({ id: job.id, promptId: prompt?.promptId, value: val });
    }
  };

  return (
    <div
      data-testid="interactive-prompt-banner"
      data-job-id={job.id}
      className={cn(
        "flex flex-col gap-2 rounded-xl border border-[var(--accent)]/40 bg-[var(--geist-blue-soft)] px-3.5 py-2.5 text-xs",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 shrink-0 text-[var(--geist-blue)]" />
          <span className="font-semibold text-[var(--fg-primary)]">
            {prompt?.title || t("prompt.waitingInput.title")}
          </span>
          <span className="tabular-mono text-[11px] text-[var(--fg-secondary)]">
            {job.label || job.kind}
          </span>
        </div>
        {isSecret ? (
          <span className="text-[11px] text-[var(--fg-muted)]">
            {t("prompt.waitingInput.secretHint")}
          </span>
        ) : null}
      </div>
      {prompt?.message ? <p className="text-[var(--fg-primary)]">{prompt.message}</p> : null}
      {promptUrl ? (
        <div className="flex flex-wrap items-center gap-2">
          <a
            href={promptUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface-2)] px-2.5 text-xs font-medium text-[var(--geist-blue)] hover:bg-[var(--bg-surface-hover)]"
          >
            <ExternalLink className="h-3.5 w-3.5 shrink-0" />
            <span>{t("prompt.waitingInput.openAuthUrl")}</span>
          </a>
        </div>
      ) : null}
      {confirmOnly ? (
        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="primary"
            disabled={inputMut.isPending}
            onClick={() => submitValue("")}
          >
            <Check className="h-3.5 w-3.5" />
            <span>{t("prompt.waitingInput.confirmContinue")}</span>
          </Button>
        </div>
      ) : (
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            submitValue(inputValue);
          }}
        >
          <Input
            type={isSecret && !revealSecret ? "password" : "text"}
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            placeholder={t("prompt.waitingInput.placeholder")}
            aria-label={prompt?.message || prompt?.title || t("prompt.waitingInput.title")}
            autoComplete="off"
            className="flex-1"
          />
          {isSecret ? (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t(
                revealSecret ? "prompt.waitingInput.hideSecret" : "prompt.waitingInput.showSecret",
              )}
              onClick={() => setRevealSecret((v) => !v)}
            >
              {revealSecret ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            </Button>
          ) : null}
          <Button
            type="submit"
            size="sm"
            variant="primary"
            disabled={inputMut.isPending || !inputValue.trim()}
          >
            {t("prompt.waitingInput.submit")}
          </Button>
        </form>
      )}
    </div>
  );
}
