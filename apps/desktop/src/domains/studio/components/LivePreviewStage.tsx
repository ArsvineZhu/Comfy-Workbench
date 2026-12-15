import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Copy,
  Cpu,
  Eye,
  History,
  Image as ImageIcon,
  Maximize2,
  Pin,
  Play,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import type {
  ComputeInstanceView,
  ControlField,
  JobProgress,
  PromptBasePreset,
  PromptCollection,
  PromptScene,
  RunOutputItem,
  RunView,
  SafetyView,
  WorkflowSummary,
} from "@comfy-workbench/protocol";
import { mediaUrl } from "../../../infra/ipc";
import type { WorkspaceTab } from "../../../infra/navigation";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  ImageLightbox,
  OpticalRevealCanvas,
  SafeImage,
  SegmentedControl,
  cn,
  copyToClipboard,
} from "../../../ui";
import type { StudioNodeFailure } from "../hooks/useStudioGeneration";
import {
  createPreviewColorContext,
  extractDominantPreviewPalette,
  paletteToStageCssVars,
  rgbTupleToHex,
  type PreviewPalette,
} from "../model/previewPalette";
import { outputStageMessageKey, shortModelLabel, useStudioText } from "../model/studioText";
import {
  STUDIO_BATCH_COUNTS,
  findWorkflowControl,
  resolveControlEffectiveValue,
  resolveDisplayAspectRatio,
} from "../model/workflowBindings";
import { CollectionBatchDialog } from "./CollectionBatchDialog";
import { WorkflowImageInputDock } from "./WorkflowImageInputCard";

const PALETTE_THROTTLE_MS = 140;

function extractLatestRunSeed(run: RunView): number | null {
  const raw = run.params["seed"] ?? run.params["seedUsed"];
  return typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : null;
}

export interface LivePreviewStageProps {
  readonly collection: PromptCollection | null;
  readonly scene: PromptScene | null;
  readonly preset: PromptBasePreset | null;
  readonly workflows: readonly WorkflowSummary[];
  readonly workflowName: string;
  readonly controls: readonly ControlField[];
  readonly effectiveControls: Record<string, unknown>;
  readonly inputAssets: Record<string, string>;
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
  readonly onPatchImage: (key: string, filename: string, sha256: string | null) => void;
  readonly onPinSeed: (seed: number) => void;
  readonly onRestoreRun: (run: RunView) => void;
  readonly onSendToVision: (sha256: string) => void;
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
  inputAssets,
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
  onPatchImage,
  onPinSeed,
  onRestoreRun,
  onSendToVision,
  onToggleInspector,
  onRun,
  onCancel,
  onNavigateTab,
  onNotify,
}: LivePreviewStageProps): React.JSX.Element {
  const { t } = useStudioText();
  const [selectedPosition, setSelectedPosition] = useState<number>(0);
  const [lightboxSrc, setLightboxSrc] = useState<{
    src: string;
    alt: string;
    sha256?: string;
    safety?: SafetyView;
  } | null>(null);
  const [recordOpen, setRecordOpen] = useState(false);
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

  const quickSamplingSummary = useMemo(() => {
    const readNum = (name: string): number | null => {
      const ctrl = findWorkflowControl(controls, name);
      const raw = ctrl
        ? resolveControlEffectiveValue(ctrl, effectiveControls, collection, scene)
        : effectiveControls[name];
      const n = Number(raw);
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const w = readNum("width");
    const h = readNum("height");
    const steps = readNum("steps");
    const cfg = readNum("cfg");
    const ckptCtrl = findWorkflowControl(controls, "checkpoint");
    const ckptRaw = ckptCtrl
      ? String(resolveControlEffectiveValue(ckptCtrl, effectiveControls, collection, scene) ?? "")
      : (collection?.modelBinding.checkpoint ?? "");
    const parts: string[] = [];
    if (ckptRaw && ckptRaw !== "None") parts.push(shortModelLabel(ckptRaw));
    if (w && h) parts.push(`${w}×${h}`);
    if (steps) parts.push(t("run.params.stepsUnit", { steps }));
    if (cfg) parts.push(t("run.params.cfgUnit", { cfg }));
    return parts.join(" · ");
  }, [collection, controls, effectiveControls, scene, t]);

  const activeCompleted =
    completedOutputs.find((o) => o.position === selectedPosition) ?? completedOutputs[0] ?? null;
  const shownCompleted = isRunning ? null : activeCompleted;
  const completedBlobUrl = shownCompleted?.assetSha256
    ? mediaUrl("blob", shownCompleted.assetSha256)
    : null;
  const displayUrl = livePreviewUrl ?? completedBlobUrl;
  const progressFraction =
    liveProgress && liveProgress.total > 0
      ? Math.min(1, Math.max(0, liveProgress.step / liveProgress.total))
      : 0;
  const progressPct = Math.round(progressFraction * 100);
  const aspectRatio = resolveDisplayAspectRatio(controls, effectiveControls, collection, scene);
  const phaseLabel = !liveProgress
    ? t("studio.waitingSampling")
    : liveProgress.phase === "sampling" && liveProgress.total > 0
      ? t("studio.samplingProgress", { value: liveProgress.step, max: liveProgress.total })
      : liveProgress.phase === "harvest" || liveProgress.phase === "decoding"
        ? t("studio.receivingOutput")
        : `${liveProgress.phase} (${liveProgress.step}/${liveProgress.total})`;

  const stageStyle = {
    ...paletteToStageCssVars(previewPalette),
    "--studio-target-aspect": String(aspectRatio),
    "--optical-aspect-ratio": String(aspectRatio),
  } as React.CSSProperties;

  const latestRunSeed = latestRun ? extractLatestRunSeed(latestRun) : null;

  return (
    <section aria-label={t("studio.livePreview")} style={stageStyle} className="studio-stage">
      <div className="studio-stage__topbar">
        <div className="studio-stage__target">
          <button
            type="button"
            onClick={() => onNavigateTab?.("compute")}
            title={t("studio.computeStatusTip")}
            className="studio-compute-pill"
          >
            <Cpu className="h-3 w-3" />
            <span>{activeComputeTarget ? activeComputeTarget.name : t("instance.auto")}</span>
            <span
              className={cn(
                "studio-status-dot",
                activeComputeTarget?.online && "studio-status-dot--online",
              )}
            />
          </button>
          {previewPalette ? (
            <div className="studio-palette-dots" aria-label={t("studio.previewPaletteAria")}>
              {previewPalette.map((swatch, idx) => {
                const hex = rgbTupleToHex(swatch);
                return (
                  <span
                    key={`${hex}:${idx}`}
                    title={hex}
                    style={{ backgroundColor: hex }}
                    className="studio-palette-dot"
                  />
                );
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
          {latestRun ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setRecordOpen(true)}
              title={t("studio.runArchive")}
            >
              <Activity className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
              <span>{t("studio.runRecord")}</span>
            </Button>
          ) : onNavigateTab ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onNavigateTab("runs")}
              title={t("nav.history")}
            >
              <History className="h-3.5 w-3.5" />
              <span>{t("nav.history")}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {quickSamplingSummary ? (
        <div className="studio-stage__quick-summary" title={t("studio.quickSamplingTitle")}>
          <span className="truncate font-mono">{quickSamplingSummary}</span>
        </div>
      ) : null}

      {lastNodeFailure ? (
        <div role="alert" data-testid="studio-node-error-banner" className="studio-node-failure">
          <div className="studio-node-failure__head">
            <span className="studio-node-failure__title">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>
                {lastNodeFailure.exceptionType || t("studio.nodeErrorFallback")}
                {lastNodeFailure.nodeId
                  ? ` · ${t("studio.nodeNumber", { id: lastNodeFailure.nodeId })}`
                  : ""}
                {lastNodeFailure.nodeType ? ` (${lastNodeFailure.nodeType})` : ""}
              </span>
            </span>
            <button
              type="button"
              aria-label={t("studio.dismissNodeError")}
              onClick={onClearNodeFailure}
              className="studio-icon-btn studio-icon-btn--tiny"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
          {lastNodeFailure.exceptionMessage ? (
            <div className="studio-node-failure__msg">{lastNodeFailure.exceptionMessage}</div>
          ) : null}
        </div>
      ) : null}

      <div
        className="studio-stage__viewport preview-stage__viewport"
        data-running={isRunning ? "true" : "false"}
        data-has-palette={previewPalette ? "true" : "false"}
      >
        {displayUrl ? (
          <>
            <div className="preview-stage__image-slot studio-stage__canvas-wrap">
              <div
                className="preview-stage__image studio-stage__media-box"
                data-live={isLiveSampling}
              >
                <SafeImage
                  src={displayUrl}
                  alt={
                    shownCompleted
                      ? `${t(outputStageMessageKey(shownCompleted.stage))} · ${shownCompleted.filename}`
                      : t("studio.livePreview")
                  }
                  safety={shownCompleted?.safety}
                  allowReveal
                  wrapperClassName="w-fit max-w-full"
                  onLoad={
                    isLiveSampling ? (e) => handleLiveImageLoaded(e.currentTarget) : undefined
                  }
                  onClick={() =>
                    setLightboxSrc({
                      src: displayUrl,
                      alt: shownCompleted?.filename ?? t("studio.livePreview"),
                      sha256: shownCompleted?.assetSha256,
                      safety: shownCompleted?.safety,
                    })
                  }
                  className="studio-stage__image"
                />
                {isLiveSampling ? (
                  <OpticalRevealCanvas
                    mode="reveal"
                    progress={progressFraction}
                    sampleCanvas={colorCtxRef.current?.canvas ?? null}
                    palette={previewPalette}
                    textureId={textureId}
                    className="studio-stage__optical-overlay preview-stage__optical-overlay"
                  />
                ) : null}
                <div className="safe-media__top-right">
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t("studio.fullScreen")}
                    onClick={() =>
                      setLightboxSrc({
                        src: displayUrl,
                        alt: shownCompleted?.filename ?? t("studio.livePreview"),
                        sha256: shownCompleted?.assetSha256,
                        safety: shownCompleted?.safety,
                      })
                    }
                  >
                    <Maximize2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            </div>
          </>
        ) : isRunning ? (
          <div className="preview-stage__image-slot">
            <div className="studio-stage__wait-frame preview-stage__optical-wait">
              <OpticalRevealCanvas
                mode="wait"
                progress={progressFraction}
                sampleCanvas={null}
                palette={previewPalette}
                textureId={textureId}
                className="studio-stage__wait-canvas preview-stage__optical-wait-canvas"
              />
            </div>
          </div>
        ) : (
          <div className="studio-stage__empty">
            <ImageIcon className="h-8 w-8 opacity-40" />
            <span>{t("studio.readyGenerate")}</span>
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
                className="studio-stage__progress-fill preview-stage__progress-fill"
                style={{
                  width: `${liveProgress && liveProgress.total > 0 ? progressPct : 18}%`,
                }}
              />
            </div>
          </div>
        ) : null}
      </div>

      {shownCompleted ? (
        <div className="studio-stage__caption">
          <Badge variant={shownCompleted.stage === "final" ? "green" : "outline"}>
            {t(outputStageMessageKey(shownCompleted.stage))}
          </Badge>
          <span className="truncate font-mono text-[11px]" title={shownCompleted.filename}>
            {shownCompleted.filename}
          </span>
          {shownCompleted.assetSha256 ? (
            <Button
              size="sm"
              variant="ghost"
              className="ml-auto shrink-0"
              onClick={() => onSendToVision(shownCompleted.assetSha256!)}
            >
              <Eye className="h-3 w-3" />
              <span>{t("studio.sendToVision")}</span>
            </Button>
          ) : null}
        </div>
      ) : null}

      {completedOutputs.length > 1 && !isRunning ? (
        <div className="studio-stage__filmstrip">
          {completedOutputs.map((out) => {
            if (!out.assetSha256) return null;
            const active = activeCompleted?.position === out.position;
            const stageText = t(outputStageMessageKey(out.stage));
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
                  alt={`${stageText} ${out.filename}`}
                  safety={out.safety}
                  allowReveal={false}
                  className="h-12 w-12 rounded object-cover"
                />
                <span className="studio-stage__thumb-stage">{stageText}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      <WorkflowImageInputDock
        controls={controls}
        effectiveControls={effectiveControls}
        inputAssets={inputAssets}
        collection={collection}
        scene={scene}
        onPatchImage={onPatchImage}
        onNotify={onNotify}
      />

      <div className="studio-stage__footer studio-footer-row">
        <div className="studio-stage__batch-picker">
          <span
            className={cn(
              "studio-status-dot",
              activeComputeTarget?.online && "studio-status-dot--online",
            )}
            title={
              activeComputeTarget?.online ? t("studio.liveConnected") : t("studio.liveReconnecting")
            }
          />
          <span>{t("studio.batch")}</span>
          <SegmentedControl
            size="sm"
            kind="selection"
            aria-label={t("studio.batch")}
            value={String(batchCount)}
            onValueChange={(val) => onChangeBatchCount(Number(val))}
            options={STUDIO_BATCH_COUNTS.map((n) => ({ value: String(n), label: `${n}×` }))}
          />
        </div>
        <div className="studio-stage__cta-group">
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
          {isRunning ? (
            <Button size="md" variant="destructive" shape="pill" onClick={onCancel}>
              <Square className="h-3.5 w-3.5" />
              <span>{t("studio.stopGeneration")}</span>
            </Button>
          ) : (
            <Button
              size="md"
              variant="primary"
              shape="pill"
              disabled={submitting || !workflowName}
              onClick={onRun}
            >
              <Play className="h-3.5 w-3.5" />
              <span>{submitting ? t("studio.submitting") : t("studio.generate")}</span>
            </Button>
          )}
        </div>
      </div>

      <Dialog open={recordOpen} onOpenChange={setRecordOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-[var(--geist-blue)]" />
              <span>{t("studio.runArchive")}</span>
            </DialogTitle>
          </DialogHeader>
          {latestRun ? (
            <div className="space-y-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline" className="font-mono">
                    #{latestRun.submissionId.slice(0, 10)}
                  </Badge>
                  <Badge variant="outline">{latestRun.workflowId}</Badge>
                  <Badge variant="default">{latestRun.instanceName}</Badge>
                </div>
                <div className="flex items-center gap-1.5">
                  {onNavigateTab ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setRecordOpen(false);
                        onNavigateTab("runs");
                      }}
                    >
                      <History className="h-3.5 w-3.5" />
                      <span>{t("nav.history")}</span>
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      setRecordOpen(false);
                      onRestoreRun(latestRun);
                    }}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>{t("run.params.restore")}</span>
                  </Button>
                </div>
              </div>

              {latestRunSeed !== null ? (
                <div className="studio-panel-card">
                  <div className="flex items-center justify-between">
                    <span className="font-medium">{t("run.params.seedLabel")}</span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        aria-label={t("run.params.copySeed")}
                        title={t("run.params.copySeed")}
                        onClick={() => {
                          void copyToClipboard(String(latestRunSeed));
                          onNotify(t("studio.copiedValue", { value: String(latestRunSeed) }));
                        }}
                        className="studio-icon-btn studio-icon-btn--tiny"
                      >
                        <Copy className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        aria-label={t("run.params.pinSeed")}
                        title={t("run.params.pinSeed")}
                        onClick={() => {
                          onPinSeed(latestRunSeed);
                          onNotify(t("studio.seedPinned", { seed: latestRunSeed }));
                        }}
                        className="studio-icon-btn studio-icon-btn--tiny text-[var(--geist-blue)]"
                      >
                        <Pin className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                  <div className="font-mono text-xs">{latestRunSeed}</div>
                </div>
              ) : null}

              <div className="space-y-1">
                <div className="studio-compiled-drawer__label">{t("studio.positivePrompt")}</div>
                <pre className="studio-compiled-drawer__pre">
                  {latestRun.positive || t("studio.emptyText")}
                </pre>
              </div>
              {latestRun.negative ? (
                <div className="space-y-1">
                  <div className="studio-compiled-drawer__label">{t("studio.negativePrompt")}</div>
                  <pre className="studio-compiled-drawer__pre studio-compiled-drawer__pre--muted">
                    {latestRun.negative}
                  </pre>
                </div>
              ) : null}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      <ImageLightbox
        open={lightboxSrc !== null}
        onOpenChange={(open) => {
          if (!open) setLightboxSrc(null);
        }}
        src={lightboxSrc?.src ?? ""}
        alt={lightboxSrc?.alt ?? t("studio.livePreview")}
        title={lightboxSrc?.alt ?? t("studio.livePreview")}
        sha256={lightboxSrc?.sha256}
        safety={lightboxSrc?.safety}
        actions={
          lightboxSrc?.sha256 ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                const target = lightboxSrc.sha256!;
                setLightboxSrc(null);
                onSendToVision(target);
              }}
            >
              <Eye className="h-3.5 w-3.5" />
              <span>{t("studio.sendToVision")}</span>
            </Button>
          ) : null
        }
      />
    </section>
  );
}
