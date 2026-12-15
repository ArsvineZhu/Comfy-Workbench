import { useState } from "react";
import { AlertOctagon, Check, ChevronDown, ChevronRight, Copy, Cpu } from "lucide-react";
import type { APIError } from "@comfy-workbench/protocol";
import { Badge, Button } from "../../../ui";
import { copyRunsText, useRunsText, type ComfyNodeErrorDetail } from "../model/runModels";

export interface NodeErrorBreakdownCardProps {
  readonly nodeError: ComfyNodeErrorDetail | null;
  readonly apiError: APIError | null;
  readonly onNotify: (message: string) => void;
}

export function NodeErrorBreakdownCard({
  nodeError,
  apiError,
  onNotify,
}: NodeErrorBreakdownCardProps): React.JSX.Element | null {
  const { t } = useRunsText();
  const [tracebackOpen, setTracebackOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  if (!nodeError && !apiError) return null;

  const tracebackLines = nodeError?.traceback ?? [];
  const headline =
    nodeError?.exceptionMessage ||
    apiError?.message ||
    nodeError?.exceptionType ||
    apiError?.code ||
    t("studio.generationFailed");

  const buildDiagnosticReport = () => {
    const lines: string[] = [];
    if (nodeError?.exceptionType) lines.push(`Exception: ${nodeError.exceptionType}`);
    if (nodeError?.nodeId || nodeError?.nodeType) {
      lines.push(
        `Node: #${nodeError.nodeId ?? "?"}${nodeError.nodeType ? ` (${nodeError.nodeType})` : ""}`,
      );
    }
    if (nodeError?.promptId) lines.push(`Prompt ID: ${nodeError.promptId}`);
    if (apiError?.code) lines.push(`Error Code: ${apiError.code}`);
    if (apiError?.traceId) lines.push(`Trace ID: ${apiError.traceId}`);
    lines.push(`Message: ${headline}`);
    if (tracebackLines.length > 0) lines.push("", "Traceback:", ...tracebackLines);
    return lines.join("\n");
  };

  const handleCopy = async () => {
    const ok = await copyRunsText(buildDiagnosticReport());
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }
    onNotify(t("common.copied"));
  };

  return (
    <section role="alert" data-testid="node-error-breakdown-card" className="runs-node-error-card">
      <div className="runs-node-error-card__head">
        <div className="runs-node-error-card__title-row">
          <AlertOctagon className="h-4 w-4 shrink-0 text-[var(--geist-red)]" />
          <span className="runs-node-error-card__heading">
            {nodeError?.exceptionType || apiError?.code || t("error.dialogTitle")}
          </span>
          {nodeError?.nodeId ? (
            <Badge variant="red" className="font-mono">
              {t("run.gallery.nodeBadge", { id: nodeError.nodeId })}
            </Badge>
          ) : null}
          {nodeError?.nodeType ? (
            <Badge variant="outline" className="font-mono">
              <Cpu className="mr-1 h-3 w-3" />
              {nodeError.nodeType}
            </Badge>
          ) : null}
          {apiError?.code ? <Badge variant="outline">{apiError.code}</Badge> : null}
        </div>
        <Button size="sm" variant="secondary" onClick={() => void handleCopy()}>
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          <span>{copied ? t("studio.copied") : t("studio.copyErrorDetails")}</span>
        </Button>
      </div>
      <div className="runs-node-error-card__message">{headline}</div>
      {apiError?.suggestion ? (
        <div className="runs-node-error-card__suggestion">{apiError.suggestion}</div>
      ) : null}
      {nodeError?.promptId || apiError?.traceId ? (
        <div className="runs-node-error-card__meta">
          {nodeError?.promptId ? (
            <span>
              {t("run.error.promptId")}: <code>{nodeError.promptId}</code>
            </span>
          ) : null}
          {apiError?.traceId ? (
            <span>
              {t("error.traceIdLabel")}: <code>{apiError.traceId}</code>
            </span>
          ) : null}
        </div>
      ) : null}
      {tracebackLines.length > 0 ? (
        <div className="runs-node-error-card__traceback-wrap">
          <button
            type="button"
            aria-expanded={tracebackOpen}
            onClick={() => setTracebackOpen((v) => !v)}
            className="runs-node-error-card__traceback-toggle"
          >
            {tracebackOpen ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
            <span>{t("run.error.tracebackLines", { count: tracebackLines.length })}</span>
          </button>
          {tracebackOpen ? (
            <pre className="runs-node-error-card__traceback">
              {tracebackLines.map((line, idx) => (
                <span key={idx} className="runs-node-error-card__trace-line">
                  <span className="runs-node-error-card__line-no">{idx + 1}</span>
                  <span>{line}</span>
                </span>
              ))}
            </pre>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
