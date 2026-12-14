import { useMemo } from "react";
import { ArrowUpRight, Copy, Image as ImageIcon, Sparkles } from "lucide-react";
import type { RunInputItem, RunView } from "@comfy-workbench/protocol";
import { mediaUrl } from "../../../infra/ipc";
import { Badge, Button, Disclosure, SafeImage } from "../../../ui";
import { copyRunsText, diffPromptTags, extractStructuredRunParams, useRunsText } from "../model/runModels";

export interface RunPromptParamsCardProps {
  readonly run: RunView;
  readonly previousRun: RunView | null;
  readonly inputs: readonly RunInputItem[];
  readonly onSelectScene?: (collectionId: string, sceneId: string) => void;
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
  onSelectScene,
  onNotify,
}: RunPromptParamsCardProps): React.JSX.Element {
  const { tr } = useRunsText();
  const structured = useMemo(() => extractStructuredRunParams(run), [run]);
  const promptDiff = useMemo(
    () => (previousRun ? diffPromptTags(previousRun.positive, run.positive) : null),
    [previousRun, run.positive],
  );
  const metricCells: Array<{ label: string; value: string; copyable?: boolean }> = [];
  if (structured.seed !== null) {
    metricCells.push({ label: "Seed", value: String(structured.seed), copyable: true });
  }
  if (structured.checkpoint) {
    metricCells.push({
      label: tr("run.params.checkpoint", "Checkpoint"),
      value: shortAssetLabel(structured.checkpoint),
    });
  }
  if (structured.width && structured.height) {
    metricCells.push({
      label: tr("run.params.resolution", "Resolution"),
      value: `${structured.width}×${structured.height}`,
    });
  }
  if (structured.steps !== null || structured.cfg !== null) {
    const bits = [
      structured.steps !== null ? `${structured.steps} steps` : "",
      structured.cfg !== null ? `CFG ${structured.cfg}` : "",
      structured.denoise !== null ? `Denoise ${structured.denoise}` : "",
    ].filter(Boolean);
    metricCells.push({
      label: tr("run.params.steps", "Sampling"),
      value: bits.join(" · "),
    });
  }
  if (structured.sampler || structured.scheduler) {
    metricCells.push({
      label: tr("run.params.sampler", "Sampler"),
      value: [structured.sampler, structured.scheduler].filter(Boolean).join(" / "),
    });
  }
  if (structured.workflowName) {
    metricCells.push({
      label: "Workflow",
      value: structured.workflowName,
    });
  }

  return (
    <section className="runs-params-section">
      <div className="runs-params-card">
        <div className="runs-params-card__head">
          <div className="runs-params-card__title">
            <Sparkles className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
            <span>{tr("run.params.title", "Run Parameters")}</span>
            <Badge variant="outline" className="font-mono">#{run.submissionId.slice(0, 10)}</Badge>
            {structured.promptNodeCount > 0 ? (
              <Badge variant="default" className="font-mono">{structured.promptNodeCount} nodes</Badge>
            ) : null}
          </div>
          {onSelectScene && structured.collectionId && structured.sceneId ? (
            <Button
              size="sm"
              variant="primary"
              shape="pill"
              onClick={() => onSelectScene(structured.collectionId!, structured.sceneId!) }
            >
              <span>{tr("prompts.openInStudio", "Open Scene in Studio")}</span>
              <ArrowUpRight className="h-3.5 w-3.5" />
            </Button>
          ) : null}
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
                      aria-label={`Copy ${cell.label}`}
                      onClick={() => {
                        void copyRunsText(cell.value);
                        onNotify(tr("common.copied", "Copied to clipboard"));
                      }}
                      className="runs-inline-copy"
                    >
                      <Copy className="h-3 w-3" />
                    </button>
                  ) : null}
                </div>
                <div className="runs-metric-cell__val" title={cell.value}>{cell.value}</div>
              </div>
            ))}
          </div>
        ) : null}
        {structured.loras.length > 0 ? (
          <div className="runs-lora-row">
            <span className="runs-sub-label">LoRA</span>
            {structured.loras.map((lora) => (
              <Badge key={lora} variant="blue" className="font-mono">{shortAssetLabel(lora)}</Badge>
            ))}
          </div>
        ) : null}
        {inputs.length > 0 ? (
          <div className="runs-inputs-block">
            <div className="runs-sub-label">
              {tr("run.params.refImages", "Input Reference Assets")} ({inputs.length})
            </div>
            <div className="runs-inputs-strip">
              {inputs.map((inp) => (
                <div key={`${inp.nodeId}:${inp.position}`} className="runs-input-chip">
                  <div className="runs-input-chip__thumb">
                    {inp.assetSha256 ? (
                      <SafeImage
                        src={mediaUrl("thumb", inp.assetSha256)}
                        alt={inp.bindingKey || inp.filename}
                        loading="lazy"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <ImageIcon className="h-3.5 w-3.5 opacity-50" />)}</div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[11px] font-medium">{inp.bindingKey || inp.inputName}</div>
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
            title={tr("run.params.controlsSnapshot", "Effective Workflow Controls")}
            badge={ <span className="font-mono text-[10px]">{structured.effectiveControls.length}</span> }
          >
            <dl className="runs-controls-dl">
              {structured.effectiveControls.map(([k, v]) => (
                <div key={k} className="runs-controls-dl__row">
                  <dt className="truncate" title={k}>{k}</dt>
                  <dd className="truncate font-mono" title={v}>{v}</dd>
                </div>
              ))}
            </dl>
          </Disclosure>
        ) : null}
      </div>
      <div className="runs-prompt-block">
        <div className="runs-prompt-block__head">
          <span>{tr("prompts.positiveLabel", "Positive Prompt")}</span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void copyRunsText(run.positive);
              onNotify(tr("common.copied", "Copied positive prompt"));
            }}
          >
            <Copy className="h-3 w-3" />
            <span>{tr("common.copy", "Copy")}</span>
          </Button>
        </div>
        <pre className="runs-prompt-pre">{run.positive || tr("prompts.emptyValue", "(empty)")}</pre>
      </div>
      <div className="runs-prompt-block">
        <div className="runs-prompt-block__head">
          <span>{tr("prompts.negativeLabel", "Negative Prompt")}</span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void copyRunsText(run.negative);
              onNotify(tr("common.copied", "Copied negative prompt"));
            }}
          >
            <Copy className="h-3 w-3" />
            <span>{tr("common.copy", "Copy")}</span>
          </Button>
        </div>
        <pre className="runs-prompt-pre runs-prompt-pre--muted">
          {run.negative || tr("prompts.emptyValue", "(empty)")}
        </pre>
      </div>
      {promptDiff && (promptDiff.added.length > 0 || promptDiff.removed.length > 0) ? (
        <div className="runs-diff-block">
          <div className="runs-sub-label">{tr("prompts.diffTitle", "Diff from Previous Run")}</div>
          <div className="runs-diff-tags">
            {promptDiff.added.map((tag) => (
              <Badge key={`add:${tag}`} variant="green" className="font-mono">+ {tag}</Badge>
            ))}
            {promptDiff.removed.map((tag) => (
              <Badge key={`rem:${tag}`} variant="red" className="font-mono">− {tag}</Badge>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}
