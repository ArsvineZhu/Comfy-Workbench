import { useMemo } from "react";
import { ArrowUpRight, Copy, Image as ImageIcon, Sparkles } from "lucide-react";
import type { RunInputItem, RunView } from "@comfy-workbench/protocol";
import { mediaUrl } from "../../../infra/ipc";
import { diffPromptTags } from "../../../infra/tagSyntax";
import { Badge, Button, Disclosure, SafeImage } from "../../../ui";
import { copyRunsText, extractStructuredRunParams, useRunsText } from "../model/runModels";

export interface RunPromptParamsCardProps {
  readonly run: RunView;
  readonly previousRun: RunView | null;
  readonly inputs: readonly RunInputItem[];
  readonly onOpenInStudio: () => void;
  readonly onNotify: (message: string) => void;
}

function shortAssetLabel(raw: string): string {
  const clean = raw.replace(/\\/g, "/");
  const idx = clean.lastIndexOf("/");
  const base = idx >= 0 ? clean.slice(idx + 1) : clean;
  return base.replace(/\.(?:safetensors|ckpt|pt|pth)$/i, "");
}

export function RunPromptParamsCard({
  run,
  previousRun,
  inputs,
  onOpenInStudio,
  onNotify,
}: RunPromptParamsCardProps): React.JSX.Element {
  const { t } = useRunsText();
  const structured = useMemo(() => extractStructuredRunParams(run), [run]);
  const promptDiff = useMemo(
    () => (previousRun ? diffPromptTags(previousRun.positive, run.positive) : null),
    [previousRun, run.positive],
  );

  const metricCells: Array<{ label: string; value: string; copyable?: boolean }> = [];
  if (structured.seed !== null) {
    metricCells.push({
      label: t("run.params.seedLabel"),
      value: String(structured.seed),
      copyable: true,
    });
  }
  if (structured.checkpoint) {
    metricCells.push({
      label: t("run.params.checkpoint"),
      value: shortAssetLabel(structured.checkpoint),
    });
  }
  if (structured.width && structured.height) {
    metricCells.push({
      label: t("run.params.resolution"),
      value: `${structured.width}×${structured.height}`,
    });
  }
  if (structured.steps !== null || structured.cfg !== null) {
    const bits = [
      structured.steps !== null ? t("run.params.stepsUnit", { steps: structured.steps }) : "",
      structured.cfg !== null ? t("run.params.cfgUnit", { cfg: structured.cfg }) : "",
      structured.denoise !== null
        ? t("run.params.denoiseUnit", { denoise: structured.denoise })
        : "",
    ].filter(Boolean);
    metricCells.push({
      label: t("run.params.steps"),
      value: bits.join(" · "),
    });
  }
  if (structured.sampler || structured.scheduler) {
    metricCells.push({
      label: t("run.params.sampler"),
      value: [structured.sampler, structured.scheduler].filter(Boolean).join(" / "),
    });
  }
  if (structured.workflowName) {
    metricCells.push({
      label: t("run.params.workflowLabel"),
      value: structured.workflowName,
    });
  }

  return (
    <section className="runs-params-section">
      <div className="runs-params-card">
        <div className="runs-params-card__head">
          <div className="runs-params-card__title">
            <Sparkles className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
            <span>{t("run.params.title")}</span>
            <Badge variant="outline" className="font-mono">
              #{run.submissionId.slice(0, 10)}
            </Badge>
            {structured.promptNodeCount > 0 ? (
              <Badge variant="default" className="font-mono">
                {t("run.params.nodesCount", { count: structured.promptNodeCount })}
              </Badge>
            ) : null}
          </div>
          <Button size="sm" variant="secondary" onClick={onOpenInStudio}>
            <span>{t("prompts.openInStudio")}</span>
            <ArrowUpRight className="h-3.5 w-3.5" />
          </Button>
        </div>

        {metricCells.length > 0 ? (
          <div className="runs-metrics-grid">
            {metricCells.map((cell) => (
              <div key={cell.label} className="runs-metric-cell">
                <div className="runs-metric-cell__head">
                  <span>{cell.label}</span>
                  {cell.copyable ? (
                    <button
                      type="button"
                      aria-label={t("run.params.copyFieldAria", { field: cell.label })}
                      onClick={() => {
                        void copyRunsText(cell.value);
                        onNotify(t("common.copied"));
                      }}
                      className="runs-inline-copy"
                    >
                      <Copy className="h-3 w-3" />
                    </button>
                  ) : null}
                </div>
                <div className="runs-metric-cell__val" title={cell.value}>
                  {cell.value}
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {structured.loras.length > 0 ? (
          <div className="runs-lora-row">
            <span className="runs-sub-label">{t("run.params.loraLabel")}</span>
            {structured.loras.map((lora) => (
              <Badge key={lora} variant="blue" className="font-mono">
                {shortAssetLabel(lora)}
              </Badge>
            ))}
          </div>
        ) : null}

        {inputs.length > 0 ? (
          <div className="runs-inputs-block">
            <div className="runs-sub-label">
              {t("run.params.refImages")} ({inputs.length})
            </div>
            <div className="runs-inputs-strip">
              {inputs.map((inp) => (
                <div key={`${inp.nodeId}:${inp.position}`} className="runs-input-chip">
                  <div className="runs-input-chip__thumb">
                    {inp.assetSha256 ? (
                      <SafeImage
                        src={mediaUrl("thumb", inp.assetSha256)}
                        sha256={inp.assetSha256}
                        alt={inp.bindingKey || inp.filename}
                        allowReveal={false}
                        loading="lazy"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <ImageIcon className="h-3.5 w-3.5 opacity-50" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[11px] font-medium">
                      {inp.bindingKey || inp.inputName}
                    </div>
                    <div className="truncate font-mono text-[10px] text-[var(--fg-muted)]">
                      {inp.uploadedName || inp.filename}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {structured.effectiveControls.length > 0 ? (
          <Disclosure
            defaultOpen={false}
            title={t("run.params.controlsSnapshot")}
            badge={
              <span className="font-mono text-[10px]">
                {t("run.params.itemCount", { count: structured.effectiveControls.length })}
              </span>
            }
          >
            <dl className="runs-controls-dl">
              {structured.effectiveControls.map(([k, v]) => (
                <div key={k} className="runs-controls-dl__row">
                  <dt className="truncate" title={k}>
                    {k}
                  </dt>
                  <dd className="truncate font-mono" title={v}>
                    {v}
                  </dd>
                </div>
              ))}
            </dl>
          </Disclosure>
        ) : null}
      </div>

      <div className="runs-prompt-block">
        <div className="runs-prompt-block__head">
          <span>{t("prompts.positiveLabel")}</span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void copyRunsText(run.positive);
              onNotify(t("common.copied"));
            }}
          >
            <Copy className="h-3 w-3" />
            <span>{t("common.copy")}</span>
          </Button>
        </div>
        <pre className="runs-prompt-pre">{run.positive || t("prompts.emptyValue")}</pre>
      </div>

      <div className="runs-prompt-block">
        <div className="runs-prompt-block__head">
          <span>{t("prompts.negativeLabel")}</span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void copyRunsText(run.negative);
              onNotify(t("common.copied"));
            }}
          >
            <Copy className="h-3 w-3" />
            <span>{t("common.copy")}</span>
          </Button>
        </div>
        <pre className="runs-prompt-pre runs-prompt-pre--muted">
          {run.negative || t("prompts.emptyValue")}
        </pre>
      </div>

      {promptDiff && (promptDiff.added.length > 0 || promptDiff.removed.length > 0) ? (
        <div className="runs-diff-block">
          <div className="runs-sub-label">{t("prompts.diffTitle")}</div>
          <div className="runs-diff-tags">
            {promptDiff.added.map((tag) => (
              <Badge key={`add:${tag}`} variant="green" className="font-mono">
                + {tag}
              </Badge>
            ))}
            {promptDiff.removed.map((tag) => (
              <Badge key={`rem:${tag}`} variant="red" className="font-mono">
                − {tag}
              </Badge>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}
