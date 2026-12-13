import { useEffect, useRef, useState, type CSSProperties } from "react";
import type {
  BatchItemSummary,
  DetailedControlField as WorkflowControlField,
  RunOutputDto,
  RunParamsSnapshot,
} from "@comfy-workbench/protocol";
import { Activity, Eye, ImageIcon, Maximize2, Play, SlidersHorizontal, Square } from "lucide-react";
import type { VisionSource } from "@/api/vision";
import { RunParamsCard, formatCompactParamsSummary } from "@/components/RunParamsCard";
import { ImageViewer, type ViewerImage } from "@/components/ImageViewer";
import { SafeImage } from "@/components/SafeImage";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { useI18n } from "@/i18n";
import { copyText } from "@/lib/platform";
import {
  type ControlValue,
  normalizeOutputStage,
  outputDimensions,
  outputImageUrl,
  outputProtection,
  outputThumbUrl,
} from "@/lib/runOutputs";
import { cn } from "@/lib/utils";
import type { RunTraceState } from "@/studio/hooks/useWorkflowRunner";
import { createPreviewColorContext, samplePreviewPalette, type PreviewPalette } from "@/studio/lib/previewColors";
import { BATCH_SIZES, findWorkflowControl } from "@/studio/lib/workflowControls";
import { isBatchItemCancellable } from "@/studio/lib/workflowRun";
import { OpticalRevealCanvas } from "./OpticalRevealCanvas";
import { WorkflowImageInputDock } from "./WorkflowImageInputCard";
import "@/styles/studio/PreviewStage.css";

const PALETTE_INTERVAL_MS = 160;

function resolveNumericControlValue(
  controls: readonly WorkflowControlField[],
  values: Record<string, ControlValue>,
  key: string,
): number | null {
  const control = findWorkflowControl(controls, key);
  const raw = control ? (values[control.key] ?? control.value) : values[key];
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function resolveTargetAspectRatio(
  controls: readonly WorkflowControlField[],
  values: Record<string, ControlValue>,
): number {
  const width = resolveNumericControlValue(controls, values, "width");
  const height = resolveNumericControlValue(controls, values, "height");
  if (!width || !height) return 1;
  return Math.min(2.2, Math.max(0.45, width / height));
}

interface PreviewStageProps {
  onSendToVision: (source: VisionSource) => Promise<boolean>;
  sendingToVision: boolean;
  selectedWorkflow: string;
  controls: WorkflowControlField[];
  values: Record<string, ControlValue>;
  inputAssets?: Record<string, string>;
  activeInstanceUrl?: string;
  onPatchImage: (key: string, val: string, sha256?: string | null) => void;
  batchSize: number;
  onChangeBatchSize: (val: number) => void;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  submitting: boolean;
  running: boolean;
  receiving: boolean;
  sseConnected: boolean;
  progress: { value: number; max: number } | null;
  livePreviewUrl: string | null;
  completedImages: RunOutputDto[];
  task?: BatchItemSummary | null;
  onRun: () => void;
  onInterrupt: () => void;
  onResume: () => void;
  compiledPositive?: string;
  lastRunTrace?: RunTraceState | null;
  onPinSeed?: (seed: number) => void;
  onRestoreRun?: (params: RunParamsSnapshot, meta: { submissionId: string }) => void;
  onNotify?: (msg: string, tone?: "default" | "error", detail?: string) => void;
}

export function PreviewStage({
  onSendToVision,
  sendingToVision,
  selectedWorkflow,
  controls,
  values,
  inputAssets,
  activeInstanceUrl,
  onPatchImage,
  batchSize,
  onChangeBatchSize,
  inspectorOpen,
  onToggleInspector,
  submitting,
  running,
  receiving,
  sseConnected,
  progress,
  livePreviewUrl,
  completedImages,
  task,
  onRun,
  onInterrupt,
  onResume,
  compiledPositive,
  lastRunTrace,
  onPinSeed,
  onRestoreRun,
  onNotify,
}: PreviewStageProps) {
  const { t } = useI18n();
  const [selectedOutput, setSelectedOutput] = useState<RunOutputDto | null>(null);
  const [viewer, setViewer] = useState<ViewerImage | null>(null);
  const [recordOpen, setRecordOpen] = useState(false);
  const [previewPalette, setPreviewPalette] = useState<PreviewPalette | null>(null);
  const [textureVersion, setTextureVersion] = useState(0);
  const previewContext = useRef<CanvasRenderingContext2D | null>(null);
  const lastSample = useRef(-Infinity);
  const pendingSample = useRef<number | null>(null);
  const liveFlow = Boolean(running && livePreviewUrl);

  useEffect(() => {
    if (!liveFlow) {
      lastSample.current = -Infinity;
      setPreviewPalette(null);
      setTextureVersion(0);
    }
    return () => {
      if (pendingSample.current !== null) window.clearTimeout(pendingSample.current);
      pendingSample.current = null;
    };
  }, [liveFlow]);

  const updatePreviewColors = (image: HTMLImageElement) => {
    if (!liveFlow) return;
    if (pendingSample.current !== null) window.clearTimeout(pendingSample.current);
    const sample = () => {
      pendingSample.current = null;
      if (!image.isConnected || !image.complete || !image.naturalWidth) return;
      const context = previewContext.current ??= createPreviewColorContext();
      if (!context) return;
      lastSample.current = performance.now();
      try {
        const nextPalette = samplePreviewPalette(context, image);
        if (nextPalette) {
          setPreviewPalette(nextPalette);
          setTextureVersion((version) => version + 1);
        }
      } catch (error) {
        if (!(error instanceof DOMException)) throw error;
      }
    };
    const delay = PALETTE_INTERVAL_MS - (performance.now() - lastSample.current);
    if (delay > 0) {
      pendingSample.current = window.setTimeout(sample, delay);
    } else {
      sample();
    }
  };

  const activeCompleted = selectedOutput && completedImages.includes(selectedOutput) ? selectedOutput : completedImages[0];
  const completedItem = running ? undefined : activeCompleted;
  const displaySrc = livePreviewUrl ?? (completedItem ? outputImageUrl(completedItem) : null);
  const displayImage = displaySrc ? {
    src: displaySrc,
    alt: completedItem ? t(`prompts.output.${normalizeOutputStage(completedItem.stage)}`) : t("studio.livePreview"),
    ...(completedItem
      ? outputProtection(completedItem, lastRunTrace?.positive ?? compiledPositive)
      : { nsfwKey: `live:${selectedWorkflow}`, promptHint: compiledPositive }),
  } : null;
  const dimensions = completedItem ? outputDimensions(completedItem) : "";
  const progressRatio = progress && progress.max > 0 ? Math.min(1, Math.max(0, progress.value / progress.max)) : 0;
  const pct = Math.round(progressRatio * 100);
  const targetAspectRatio = resolveTargetAspectRatio(controls, values);
  const runStatus = task?.status === "needs_review" ? t("studio.batchNeedsReview")
    : task?.status === "reconnecting" ? t("studio.batchReconnecting")
      : receiving ? t("studio.receivingOutput")
        : progress ? t("studio.samplingProgress", progress) : t("studio.waitingSampling");

  return (
    <div className="flex h-full flex-col bg-[var(--bg-surface)] border-l border-[var(--border-hairline)] min-h-0">
      {lastRunTrace?.params ? (
        <div className="studio-navigation-row preview-stage__record-row">
          <span className="truncate tabular-mono">
            {t("studio.lastRun")}{formatCompactParamsSummary(lastRunTrace.params) || `#${lastRunTrace.submissionId.slice(0, 8)}`}
          </span>
          <Dialog open={recordOpen} onOpenChange={setRecordOpen}>
            <DialogTrigger asChild>
              <Button size="sm" variant="secondary" className="shrink-0">
                <Activity className="h-3 w-3 text-[var(--geist-blue)]" />
                {t("studio.runRecord")}
              </Button>
            </DialogTrigger>
            <DialogContent
              aria-describedby={undefined}
              className="flex max-h-[calc(100dvh-2rem)] w-[min(94vw,42rem)] max-w-none flex-col overflow-hidden bg-[var(--bg-surface)] p-0"
            >
              <DialogTitle className="border-b border-[var(--border-hairline)] px-4 py-3">{t("studio.runRecord")}</DialogTitle>
              <div tabIndex={0} role="region" aria-label={t("studio.runArchive")}
                className="min-h-0 overflow-y-auto overscroll-contain p-4">
                <RunParamsCard
                  params={lastRunTrace.params}
                  submissionId={lastRunTrace.submissionId}
                  state={lastRunTrace.state}
                  onRestoreRun={onRestoreRun ? () => {
                    setRecordOpen(false);
                    onRestoreRun(lastRunTrace.params, { submissionId: lastRunTrace.submissionId });
                  } : undefined}
                  onPinSeed={(seed) => {
                    onPinSeed?.(seed);
                    onNotify?.(t("studio.seedPinned", { seed }));
                  }}
                  onCopyText={(txt) => {
                    void copyText(txt);
                    onNotify?.(t("studio.copiedValue", { value: txt }));
                  }}
                />
              </div>
            </DialogContent>
          </Dialog>
        </div>
      ) : null}

      <div className="preview-stage__viewport" data-running={running}>
        {displayImage ? (
          <>
            <div className="preview-stage__image-slot">
              <div className="preview-stage__image" data-live={liveFlow}>
                <SafeImage
                  {...displayImage}
                  decoded={liveFlow}
                  fetchPriority="high"
                  allowReveal
                  presentation="featured"
                  wrapperClassName="rounded-lg"
                  onClick={() => setViewer(displayImage)}
                  onLoad={liveFlow ? (event) => updatePreviewColors(event.currentTarget) : undefined}
                  className="block h-auto w-auto max-w-[100cqw] max-h-[100cqh] cursor-zoom-in"
                />
                {liveFlow ? (
                  <OpticalRevealCanvas
                    mode="reveal"
                    progress={progressRatio}
                    sampleCanvas={previewContext.current?.canvas ?? null}
                    palette={previewPalette}
                    textureVersion={textureVersion}
                    className="preview-stage__optical-overlay"
                  />
                ) : null}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setViewer(displayImage)}
              aria-label={t("studio.fullScreen")}
              className="absolute right-3 top-3 rounded-full bg-black/60 p-1.5 text-white/80 hover:text-white cursor-pointer"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          </>
        ) : running ? (
          <div className="preview-stage__image-slot">
            <div
              className="preview-stage__optical-wait"
              style={{ "--optical-aspect-ratio": String(targetAspectRatio) } as CSSProperties}
            >
              <OpticalRevealCanvas
                mode="wait"
                progress={0}
                sampleCanvas={null}
                palette={null}
                textureVersion={0}
                className="preview-stage__optical-wait-canvas"
              />
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2 text-xs text-[var(--fg-muted)]">
            <ImageIcon className="h-8 w-8 opacity-40" strokeWidth={1.3} />
            <span>{t("studio.readyGenerate")}</span>
          </div>
        )}

        {running ? (
          <div className="absolute left-3 right-3 bottom-3 rounded-xl bg-black/75 px-3 py-2 backdrop-blur-md border border-white/10">
            <div className="flex items-center justify-between text-[11px] tabular-mono text-white/85 mb-1">
              <span>{runStatus}</span>
              {progress ? <span>{pct}%</span> : null}
            </div>
            {progress ? (
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/15">
                <div
                  className="preview-stage__progress-fill"
                  style={{ width: `${pct}%` }}
                />
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {completedItem ? (
        <div className="flex flex-wrap items-center gap-x-2 border-t border-[var(--border-hairline)] px-3 py-1.5 text-[11px]">
          <span className="font-medium">{t(`prompts.output.${normalizeOutputStage(completedItem.stage)}`)}</span>
          {dimensions ? <span className="tabular-mono text-[var(--fg-muted)]">{dimensions}</span> : null}
          <span className="truncate text-[var(--fg-muted)]" title={completedItem.filename}>{completedItem.filename}</span>
          {completedItem.assetSha256 ? (
            <Button size="sm" variant="ghost" className="ml-auto" disabled={sendingToVision}
              onClick={() => void onSendToVision({ sha256: completedItem.assetSha256! })}>
              <Eye className="h-3 w-3" /> {t("studio.sendToVision")}
            </Button>
          ) : null}
        </div>
      ) : null}

      {completedImages.length > 1 ? (
        <div className="flex items-start gap-2 overflow-x-auto border-t border-[var(--border-hairline)] px-3 py-2">
          {completedImages.map((img, index) => {
            const src = outputThumbUrl(img);
            const label = t(`prompts.output.${normalizeOutputStage(img.stage)}`);
            return (
              <button
                key={`${img.nodeExecutionId}:${img.filename}:${index}`}
                type="button"
                onClick={() => setSelectedOutput(img)}
                aria-pressed={activeCompleted === img}
                className={cn(
                  "w-18 shrink-0 rounded-md border p-1 text-start text-[10px] cursor-pointer",
                  activeCompleted === img ? "border-[var(--geist-blue)]" : "border-transparent",
                )}
                title={`${label} · ${img.filename}`}
              >
                {src ? (
                  <SafeImage
                    {...outputProtection(img, lastRunTrace?.positive ?? compiledPositive)}
                    src={src}
                    showBadge={false}
                    alt={label}
                    wrapperClassName="rounded"
                    className="block h-auto w-full"
                  />
                ) : null}
                <span className="mt-1 block truncate">{label}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      <WorkflowImageInputDock
        controls={controls}
        values={values}
        inputAssets={inputAssets}
        activeInstanceUrl={activeInstanceUrl}
        onPatchImage={onPatchImage}
        onNotify={onNotify}
      />

      <div className="studio-footer-row flex items-center justify-between gap-2 border-t border-[var(--border-hairline)] px-3 py-2 shrink-0">
        <div className="flex items-center gap-2 text-[11px] text-[var(--fg-secondary)]">
          <span
            className={cn(
              "h-2 w-2 rounded-full",
              sseConnected ? "bg-[var(--geist-green)]" : "bg-[var(--fg-quaternary)]",
            )}
            title={sseConnected ? t("studio.liveConnected") : t("studio.liveReconnecting")}
          />
          <span className="tabular-mono">{t("studio.batch")}</span>
          <SegmentedControl kind="selection" size="sm" aria-label={t("studio.batch")} value={String(batchSize)}
            onValueChange={(value) => onChangeBatchSize(Number(value))}
            options={BATCH_SIZES.map((n) => ({ value: String(n), label: n }))} />
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button
            size="icon-sm"
            variant={inspectorOpen ? "secondary" : "ghost"}
            aria-label={t("studio.workflowInspector")}
            aria-pressed={inspectorOpen}
            title={t("studio.workflowInspector")}
            onClick={onToggleInspector}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
          </Button>
          {running ? (
            <>
              {task?.status === "needs_review" && (
                <Button size="md" variant="primary" shape="pill" onClick={onResume} title={task.error ?? undefined}>
                  {t("studio.resumeGeneration")}
                </Button>
              )}
              {task && isBatchItemCancellable(task.status) && (
                <Button size="md" variant="destructive" shape="pill" onClick={onInterrupt}>
                  <Square className="h-3.5 w-3.5" />
                  {t("studio.stopGeneration")}
                </Button>
              )}
            </>
          ) : (
            <Button size="md" variant="primary" shape="pill" disabled={submitting || !selectedWorkflow} onClick={onRun}>
              <Play className="h-3.5 w-3.5" />
              {submitting ? t("studio.submitting") : t("studio.generate")}
            </Button>
          )}
        </div>
      </div>

      {viewer ? <ImageViewer image={viewer} onClose={() => setViewer(null)} /> : null}
    </div>
  );
}
