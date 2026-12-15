import { useState } from "react";
import type { APIError, HostStatus } from "@comfy-workbench/protocol";
import {
  AlertOctagon,
  Check,
  Copy,
  Database,
  FolderLock,
  HardDrive,
  RefreshCw,
} from "lucide-react";
import { useI18n } from "@/infra/i18n";
import { Badge, Button, copyToClipboard } from "@/ui";

type BootFailureClass =
  | "DATA_DIR_LOCKED"
  | "DATA_SCHEMA_MISMATCH"
  | "DATA_SCHEMA_INCOMPATIBLE"
  | "DATA_DIR_UNUSABLE"
  | "HOST_BOOT";

export interface BootFailureScreenProps {
  readonly status: HostStatus;
  readonly bootError?: APIError;
  readonly onRetry: () => void;
  readonly retrying?: boolean;
}

function classifyBootFailure(bootError?: APIError): BootFailureClass {
  const rawCode = String(bootError?.code ?? "");
  if (rawCode === "DATA_DIR_LOCKED") return "DATA_DIR_LOCKED";
  if (rawCode === "DATA_SCHEMA_INCOMPATIBLE") return "DATA_SCHEMA_INCOMPATIBLE";
  if (rawCode === "DATA_SCHEMA_MISMATCH") {
    const msg = (bootError?.message ?? "").toLowerCase();
    const reason = String(bootError?.params?.reason ?? "").toLowerCase();
    return msg.includes("incompatible") || msg.includes("newer") || reason === "incompatible"
      ? "DATA_SCHEMA_INCOMPATIBLE"
      : "DATA_SCHEMA_MISMATCH";
  }
  if (rawCode === "DATA_DIR_UNUSABLE") return "DATA_DIR_UNUSABLE";
  return "HOST_BOOT";
}

export function BootFailureScreen({
  status,
  bootError,
  onRetry,
  retrying = false,
}: BootFailureScreenProps) {
  const { t } = useI18n();
  const [copiedTrace, setCopiedTrace] = useState(false);
  const [copiedDiag, setCopiedDiag] = useState(false);
  const err = bootError ?? status.error;
  const failureClass = classifyBootFailure(err);

  const Icon =
    failureClass === "DATA_DIR_LOCKED"
      ? FolderLock
      : failureClass === "DATA_SCHEMA_MISMATCH" || failureClass === "DATA_SCHEMA_INCOMPATIBLE"
        ? Database
        : failureClass === "DATA_DIR_UNUSABLE"
          ? HardDrive
          : AlertOctagon;

  const handleCopyTrace = async () => {
    if (err?.traceId && (await copyToClipboard(err.traceId))) {
      setCopiedTrace(true);
      window.setTimeout(() => setCopiedTrace(false), 1500);
    }
  };

  const handleCopyDiagnostics = async () => {
    const payload = JSON.stringify(
      { failureClass, build: status.build, dataDir: status.dataDir, error: err },
      null,
      2,
    );
    if (await copyToClipboard(payload)) {
      setCopiedDiag(true);
      window.setTimeout(() => setCopiedDiag(false), 1500);
    }
  };

  return (
    <main
      data-testid="boot-failure-screen"
      data-failure-class={failureClass}
      className="boot-failure"
    >
      <div className="boot-failure__card space-y-4">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--geist-red-soft)] text-[var(--geist-red)]">
            <Icon className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-base font-semibold">{t(`boot.code.${failureClass}.title`)}</h1>
              <Badge variant="red" className="tabular-mono">
                {failureClass}
              </Badge>
            </div>
            <p className="mt-1 text-xs text-[var(--fg-secondary)]">
              {t(`boot.code.${failureClass}.desc`)}
            </p>
          </div>
        </div>

        <div className="space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-app)] p-3 text-xs">
          <p className="font-medium text-[var(--fg-primary)]">
            {t(`boot.code.${failureClass}.action`)}
          </p>
          {err?.suggestion ? <p className="text-[var(--fg-secondary)]">{err.suggestion}</p> : null}
          {err?.message ? (
            <p className="tabular-mono text-[11px] text-[var(--fg-muted)]">{err.message}</p>
          ) : null}
        </div>

        <dl className="space-y-1.5 text-xs">
          {status.dataDir ? (
            <div className="flex items-center justify-between gap-2">
              <dt className="text-[var(--fg-muted)]">{t("boot.dataDir")}</dt>
              <dd className="tabular-mono truncate text-[var(--fg-primary)]">{status.dataDir}</dd>
            </div>
          ) : null}
          {err?.traceId ? (
            <div className="flex items-center justify-between gap-2">
              <dt className="text-[var(--fg-muted)]">{t("error.traceIdLabel")}</dt>
              <dd>
                <button
                  type="button"
                  onClick={() => void handleCopyTrace()}
                  className="tabular-mono inline-flex items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2 py-0.5 text-[11px] hover:border-[var(--border-strong)]"
                >
                  {copiedTrace ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  <span>{err.traceId}</span>
                </button>
              </dd>
            </div>
          ) : null}
        </dl>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-hairline)] pt-2">
          <Button size="sm" variant="outline" onClick={() => void handleCopyDiagnostics()}>
            {copiedDiag ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            <span>{t("boot.copyDiag")}</span>
          </Button>
          <Button size="sm" variant="primary" disabled={retrying} onClick={onRetry}>
            <RefreshCw className="h-3.5 w-3.5" />
            <span>{t("boot.retry")}</span>
          </Button>
        </div>
      </div>
    </main>
  );
}
