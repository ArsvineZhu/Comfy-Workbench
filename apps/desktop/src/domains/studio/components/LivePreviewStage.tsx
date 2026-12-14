import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle, Cpu, History, Image as ImageIcon, Maximize2, Play, SlidersHorizontal, Square, X,
} from "lucide-react";
import type {
  ComputeInstanceView, ControlField, JobProgress, PromptBasePreset, PromptCollection, PromptScene,
  RunOutputItem, RunView, WorkflowSummary,
} from "@comfy-workbench/protocol";
import { mediaUrl } from "../../../infra/ipc";
import type { WorkspaceTab } from "../../../infra/navigation";
import {
  Badge, Button, Dialog, DialogContent, DialogHeader, DialogTitle, OpticalRevealCanvas, SafeImage,
  SegmentedControl, cn,
} from "../../../ui";
import type { StudioNodeFailure } from "../hooks/useStudioGeneration";
import {
  createPreviewColorContext, extractDominantPreviewPalette, paletteToStageCssVars, rgbTupleToHex,
  type PreviewPalette,
} from "../model/previewPalette";
import { useStudioText } from "../model/studioText";
import { STUDIO_BATCH_COUNTS, resolveDisplayAspectRatio } from "../model/workflowBindings";
import { CollectionBatchDialog } from "./CollectionBatchDialog";

const PALETTE_THROTTLE_MS = 140;

export interface LivePreviewStageProps {
  readonly collection: PromptCollection | null;
  readonly scene: PromptScene | null;
  readonly preset: PromptBasePreset | null;
  readonly workflows: readonly WorkflowSummary[];
  readonly workflowName: string;
  readonly controls: readonly ControlField[];
  readonly effectiveControls: Record<string, unknown>;
  readonly activeComputeTarget: ComputeInstanceView | null;
  readonly batchCount: number;
  readonly inspectorOpen: boolean;
  readonly submitting: boolean;
  readonly isRunning: boolean;
  readonly liveProgress: JobProgress | null;
  readonly livePreviewUrl: string | null;
  readonly latestRun: RunView | null;
  readonly completedOutputs: readonly RunOutputItem[];
  readonly lastNodeFailure: StudioNodeFailure | null;
  readonly onClearNodeFailure: () => void;
  readonly onChangeBatchCount: (count: number) => void;
  readonly onToggleInspector: () => void;
  readonly onRun: () => void;
  readonly onCancel: () => void;
  readonly onNavigateTab?: (tab: WorkspaceTab) => void;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}

export function LivePreviewStage({
  collection,
  scene,
  preset,
  workflows,
  workflowName,
  controls,
  effectiveControls,
  activeComputeTarget,
  batchCount,
  inspectorOpen,
  submitting,
  isRunning,
  liveProgress,
  livePreviewUrl,
  latestRun,
  completedOutputs,
  lastNodeFailure,
  onClearNodeFailure,
  onChangeBatchCount,
  onToggleInspector,
  onRun,
  onCancel,
  onNavigateTab,
  onNotify,
}: LivePreviewStageProps): React.JSX.Element {
  const { tr } = useStudioText();
  const [selectedPosition, setSelectedPosition] = useState<number>(0);
  const [lightboxSrc, setLightboxSrc] = useState<{ src: string; alt: string } | null>(null);
  const [sampledFrame, setSampledFrame] = useState<{
    palette: PreviewPalette | null;
    textureId: number;
  }>({
    palette: null,
    textureId: 0,
  });
  const colorCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const lastSampleTsRef = useRef(-Infinity);
  const sampleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isLiveSampling = Boolean(isRunning && livePreviewUrl);
  const previewPalette = isLiveSampling ? sampledFrame.palette : null;
  const textureId = isLiveSampling ? sampledFrame.textureId : 0;

  useEffect(() => {
    if (!isLiveSampling) {
      lastSampleTsRef.current = -Infinity;
    }
    return () => {
      if (sampleTimerRef.current !== null) {
        clearTimeout(sampleTimerRef.current);
        sampleTimerRef.current = null;
      }
    };
  }, [isLiveSampling]);

  const handleLiveImageLoaded = (img: HTMLImageElement) => {
    if (!isLiveSampling) return;
    if (sampleTimerRef.current !== null) clearTimeout(sampleTimerRef.current);
    const sampleNow = () => {
      sampleTimerRef.current = null;
      if (!img.complete || img.naturalWidth <= 0) return;
      const ctx = (colorCtxRef.current ??= createPreviewColorContext());
      if (!ctx) return;
      lastSampleTsRef.current = Date.now();
      try {
        const next = extractDominantPreviewPalette(ctx, img);
        if (next) {
          setSampledFrame((prev) => ({ palette: next, textureId: prev.textureId + 1 }));
        }
      } catch {
        // Ignore canvas security exceptions in restricted environments.
      }
    };
    const remaining = PALETTE_THROTTLE_MS - (Date.now() - lastSampleTsRef.current);
    if (remaining > 0) sampleTimerRef.current = setTimeout(sampleNow, remaining);
    else sampleNow();
  };
  const activeCompleted =
    completedOutputs.find((o) => o.position === selectedPosition) ?? completedOutputs[0] ?? null;
  const shownCompleted = isRunning ? null : activeCompleted;
  const completedBlobUrl = shownCompleted?.assetSha256 ? mediaUrl("blob", shownCompleted.assetSha256) : null;
  const displayUrl = livePreviewUrl ?? completedBlobUrl;
  const progressFraction =
    liveProgress && liveProgress.total > 0 ? Math.min(1, Math.max(0, liveProgress.step / liveProgress.total)) : 0;
  const progressPct = Math.round(progressFraction * 100);
  const aspectRatio = resolveDisplayAspectRatio(controls, effectiveControls, collection, scene);
  const phaseLabel = !liveProgress
    ? tr("studio.waitingSampling", "Waiting for sampling…")
    : liveProgress.phase === "sampling" && liveProgress.total > 0
      ? tr("studio.samplingProgress", "Sampling {value}/{max}", { value: liveProgress.step, max: liveProgress.total })
      : liveProgress.phase === "harvest" || liveProgress.phase === "decoding"
        ? tr("studio.receivingOutput", "Receiving results…")
        : `${liveProgress.phase} (${liveProgress.step}/${liveProgress.total})`;
  const stageStyle = {
    ...paletteToStageCssVars(previewPalette),
    "--studio-target-aspect": String(aspectRatio),
  } as React.CSSProperties;

  return (
    <section
      aria-label={tr("studio.livePreview", "Live preview stage")}
      style={stageStyle}
      className="studio-stage"
    >
      <div className="studio-stage__topbar">
        <div className="studio-stage__target">
          <button
            type="button"
            onClick={() => onNavigateTab?.("compute")}
            title="Compute backend status"
            className="studio-compute-pill"
          >
            <Cpu className="h-3 w-3" />
            <span>{activeComputeTarget ? activeComputeTarget.name : tr("instance.auto", "Auto Target")}</span>
            <span className={cn("studio-status-dot", activeComputeTarget?.online && "studio-status-dot--online")} />
          </button>
          {previewPalette ? (
            <div className="studio-palette-dots" aria-label="Dominant preview palette">
              {previewPalette.map((swatch, idx) => {
                const hex = rgbTupleToHex(swatch);
                return <span key={`${hex}:${idx}`} title={hex} style={{ backgroundColor: hex }} className="studio-palette-dot" />;
              })}
            </div>
          ) : null}
        </div>
        <div className="studio-stage__topbar-actions">
          <CollectionBatchDialog
            collection={collection}
            scene={scene}
            preset={preset}
            workflows={workflows}
            workflowName={workflowName}
            controls={controls}
            onNavigateTab={onNavigateTab}
            onNotify={onNotify}
          />
          {latestRun && onNavigateTab ? (
            <Button size="sm" variant="ghost" onClick={() => onNavigateTab("runs")} title={tr("nav.history", "Open Run History")}>
              <History className="h-3.5 w-3.5" />
              <span>{tr("studio.runRecord", "Runs")}</span>
            </Button>
          ) : null}
        </div>
      </div>
      {lastNodeFailure ? (
        <div role="alert" data-testid="studio-node-error-banner" className="studio-node-failure">
          <div className="studio-node-failure__head">
            <span className="studio-node-failure__title">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>
                {lastNodeFailure.exceptionType || "NodeExecutionError"}
                {lastNodeFailure.nodeId ? ` · Node #${lastNodeFailure.nodeId}` : ""}
                {lastNodeFailure.nodeType ? ` (${lastNodeFailure.nodeType})` : ""}
              </span>
            </span>
            <button type="button" aria-label="Dismiss node error" onClick={onClearNodeFailure} className="studio-icon-btn studio-icon-btn--tiny">
              <X className="h-3 w-3" />
            </button>
          </div>
          {lastNodeFailure.exceptionMessage ? <div className="studio-node-failure__msg">{lastNodeFailure.exceptionMessage}</div> : null}
        </div>
      ) : null}
      <div
        className="studio-stage__viewport"
        data-running={isRunning ? "true" : "false"}
        data-has-palette={previewPalette ? "true" : "false"}
      >
        {displayUrl ? (
          <div className="studio-stage__canvas-wrap">
            <div className="studio-stage__media-box">
              <SafeImage
                src={displayUrl}
                alt={shownCompleted ? `${shownCompleted.stage} · ${shownCompleted.filename}` : tr("studio.livePreview", "Live preview")}
                safety={shownCompleted?.safety}
                onLoad={isLiveSampling ? (e) => handleLiveImageLoaded(e.currentTarget) : undefined}
                onClick={() => setLightboxSrc({ src: displayUrl, alt: shownCompleted?.filename ?? "Preview" })}
                className="studio-stage__image"
              />
              {isLiveSampling ? (
                <OpticalRevealCanvas
                  mode="reveal"
                  progress={progressFraction}
                  sampleCanvas={colorCtxRef.current?.canvas ?? null}
                  palette={previewPalette}
                  textureId={textureId}
                  className="studio-stage__optical-overlay"
                />
              ) : null}
            </div>
            <button
              type="button"
              aria-label={tr("studio.fullScreen", "View fullscreen")}
              onClick={() => setLightboxSrc({ src: displayUrl, alt: shownCompleted?.filename ?? "Preview" })}
              className="studio-stage__zoom-btn"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : isRunning ? (
          <div className="studio-stage__wait-frame">
            <OpticalRevealCanvas
              mode="wait"
              progress={progressFraction}
              sampleCanvas={null}
              palette={previewPalette}
              textureId={textureId}
              className="studio-stage__wait-canvas"
            />
          </div>
        ) : (
          <div className="studio-stage__empty">
            <ImageIcon className="h-8 w-8 opacity-40" />
            <span>{tr("studio.readyGenerate", "Ready to generate")}</span>
          </div>
        )}
        {isRunning ? (
          <div className="studio-stage__hud" role="status">
            <div className="studio-stage__hud-row">
              <span>{phaseLabel}</span>
              {liveProgress && liveProgress.total > 0 ? <span>{progressPct}%</span> : null}
            </div>
            <div className="studio-stage__progress-track">
              <div
                className="studio-stage__progress-fill"
                style={{ width: `${liveProgress && liveProgress.total > 0 ? progressPct : 18}%` }}
              />
            </div>
          </div>
        ) : null}
      </div>
      {shownCompleted ? (
        <div className="studio-stage__caption">
          <Badge variant={shownCompleted.stage === "final" ? "green" : "outline"}>{shownCompleted.stage}</Badge>
          <span className="truncate font-mono text-[11px]" title={shownCompleted.filename}>{shownCompleted.filename}</span>
        </div>
      ) : null}
      {completedOutputs.length > 1 && !isRunning ? (
        <div className="studio-stage__filmstrip">
          {completedOutputs.map((out) => {
            if (!out.assetSha256) return null;
            const active = activeCompleted?.position === out.position;
            return (
              <button
                key={`${out.nodeId}:${out.position}`}
                type="button"
                aria-pressed={active}
                onClick={() => setSelectedPosition(out.position)}
                className={cn("studio-stage__thumb", active && "studio-stage__thumb--active")}
              >
                <SafeImage
                  src={mediaUrl("thumb", out.assetSha256)}
                  alt={`${out.stage} ${out.filename}`}
                  safety={out.safety}
                  className="h-12 w-12 rounded object-cover"
                />
                <span className="studio-stage__thumb-stage">{out.stage}</span>
              </button>
            );
          })}
        </div>
      ) : null}
      <div className="studio-stage__footer">
        <div className="studio-stage__batch-picker">
          <span>{tr("studio.batch", "Batch")}</span>
          <SegmentedControl
            size="sm"
            kind="selection"
            aria-label={tr("studio.batch", "Batch count")}
            value={String(batchCount)}
            onValueChange={(val) => onChangeBatchCount(Number(val))}
            options={STUDIO_BATCH_COUNTS.map((n) => ({ value: String(n), label: `${n}×` }))}
          />
        </div>
        <div className="studio-stage__cta-group">
          <Button
            size="icon-sm"
            variant={inspectorOpen ? "secondary" : "ghost"}
            aria-label={tr("studio.workflowInspector", "Workflow inspector")}
            aria-pressed={inspectorOpen}
            title={tr("studio.workflowInspector", "Workflow inspector")}
            onClick={onToggleInspector}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
          </Button>
          {isRunning ? (
            <Button size="md" variant="destructive" shape="pill" onClick={onCancel}>
              <Square className="h-3.5 w-3.5" />
              <span>{tr("studio.stopGeneration", "Stop generation")}</span>
            </Button>
          ) : (
            <Button size="md" variant="primary" shape="pill" disabled={submitting || !workflowName} onClick={onRun}>
              <Play className="h-3.5 w-3.5" />
              <span>{submitting ? tr("studio.submitting", "Submitting…") : tr("studio.generate", "Generate")}</span>
            </Button>
          )}
        </div>
      </div>
      <Dialog
        open={lightboxSrc !== null}
        onOpenChange={(open) => {
          if (!open) setLightboxSrc(null);
        }}
      >
        <DialogContent className="studio-lightbox-dialog">
          <DialogHeader>
            <DialogTitle>{lightboxSrc?.alt ?? "Preview"}</DialogTitle>
          </DialogHeader>
          {lightboxSrc ? (
            <div className="studio-lightbox-dialog__body">
              <SafeImage src={lightboxSrc.src} alt={lightboxSrc.alt} className="max-h-[78dvh] w-auto rounded-lg object-contain" />
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </section>
  );
}
