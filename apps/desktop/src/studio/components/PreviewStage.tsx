import { useState } from "react";
import { Activity, ImageIcon, Maximize2, Play, SlidersHorizontal, Square, X } from "lucide-react";
import type { ControlValue, RunParamsSnapshot } from "@/api/history";
import { resolveBackendUrl } from "@/api/http";
import { RunParamsCard, formatCompactParamsSummary } from "@/components/RunParamsCard";
import { SafeImage } from "@/components/SafeImage";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { nsfwCheckForStudioMedia } from "@/lib/nsfw";
import { copyText } from "@/lib/platform";
import { cn } from "@/lib/utils";
import type { WorkflowControlField, WorkflowSummary } from "@/studio/contracts/workflow";
import type { CompletedPreviewItem, RunTraceState } from "@/studio/hooks/useWorkflowRunner";
import { BATCH_SIZES } from "@/studio/lib/workflowControls";
import type { ApplyWorkflowPatchOptions } from "@/studio/lib/workflowState";
import { QuickModelPopover } from "./QuickModelPopover";
import { QuickParamsPopover } from "./QuickParamsPopover";
import { WorkflowImageInputDock } from "./WorkflowImageInputCard";

interface PreviewStageProps {
  workflows: WorkflowSummary[];
  selectedWorkflow: string;
  onSelectWorkflow: (name: string) => void;
  controls: WorkflowControlField[];
  values: Record<string, ControlValue>;
  inputAssets?: Record<string, string>;
  onPatchValues: (patch: Record<string, ControlValue>, opts?: ApplyWorkflowPatchOptions) => void;
  onPatchImage: (key: string, val: string, sha256?: string | null) => void;
  onApplyParamsToCollectionDefaults?: () => void;
  randomSeed: boolean;
  onChangeRandomSeed: (val: boolean) => void;
  batchSize: number;
  onChangeBatchSize: (val: number) => void;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  submitting: boolean;
  running: boolean;
  sseConnected: boolean;
  progress: { value: number; max: number } | null;
  livePreviewUrl: string | null;
  completedImages: CompletedPreviewItem[];
  onRun: () => void;
  onInterrupt: () => void;
  onInsertTriggerWord?: (tag: string) => void;
  compiledPositive?: string;
  lastRunTrace?: RunTraceState | null;
  onPinSeed?: (seed: number) => void;
  onRestoreRun?: (params: RunParamsSnapshot, meta: { submissionId: string }) => void;
  onNotify?: (msg: string, tone?: "default" | "error", detail?: string) => void;
}

export function PreviewStage({
  workflows,
  selectedWorkflow,
  onSelectWorkflow,
  controls,
  values,
  inputAssets,
  onPatchValues,
  onPatchImage,
  onApplyParamsToCollectionDefaults,
  randomSeed,
  onChangeRandomSeed,
  batchSize,
  onChangeBatchSize,
  inspectorOpen,
  onToggleInspector,
  submitting,
  running,
  sseConnected,
  progress,
  livePreviewUrl,
  completedImages,
  onRun,
  onInterrupt,
  onInsertTriggerWord,
  compiledPositive,
  lastRunTrace,
  onPinSeed,
  onRestoreRun,
  onNotify,
}: PreviewStageProps) {
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const showingLive = Boolean(livePreviewUrl);
  const activeCompleted = completedImages[selectedIdx] ?? completedImages[0];
  const completedItem = showingLive ? undefined : activeCompleted;
  const displaySrc = livePreviewUrl ?? activeCompleted?.url ?? null;
  const displayCheck =
    !showingLive && completedItem
      ? nsfwCheckForStudioMedia(completedItem.scope, completedItem.relativePath, completedItem.localSha256)
      : undefined;
  const displayNsfwKey = showingLive ? `live:${selectedWorkflow}` : displayCheck?.id;
  const pct = progress && progress.max > 0 ? Math.min(100, Math.round((progress.value / progress.max) * 100)) : 0;

  return (
    <div className="flex h-full flex-col bg-[var(--bg-surface)] border-l border-[var(--border-hairline)] min-h-0">
      <div className="@container border-b border-[var(--border-hairline)] px-2.5 py-2 shrink-0">
        <div className="flex flex-col gap-1.5 @[560px]:flex-row @[560px]:items-center">
          <div className="flex min-w-0 items-center gap-1.5 @[560px]:contents">
            <div className="min-w-0 flex-1 @[560px]:w-36 @[560px]:flex-none">
              <Select value={selectedWorkflow} onValueChange={onSelectWorkflow}>
                <SelectTrigger className="h-7 rounded-full bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium">
                  <SelectValue placeholder="选择工作流" />
                </SelectTrigger>
                <SelectContent>
                  {workflows.map((wf) => (
                    <SelectItem key={wf.name} value={wf.name}>
                      {wf.title}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <QuickParamsPopover
              controls={controls}
              values={values}
              randomSeed={randomSeed}
              onChangeRandomSeed={onChangeRandomSeed}
              onPatchValues={onPatchValues}
              onApplyToCollectionDefaults={onApplyParamsToCollectionDefaults}
            />
          </div>

          <div className="flex min-w-0 items-center gap-1.5 @[560px]:flex-1">
            <QuickModelPopover
              controls={controls}
              values={values}
              onPatchValues={onPatchValues}
              onInsertTriggerWord={onInsertTriggerWord}
              className="min-w-0 flex-1"
            />
            <Button
              size="icon-sm"
              variant={inspectorOpen ? "secondary" : "ghost"}
              aria-label="展开工作流检查器"
              title="工作流检查器"
              className="h-7 w-7 shrink-0"
              onClick={onToggleInspector}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
        {lastRunTrace?.params ? (
          <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] text-[var(--fg-muted)]">
            <span className="truncate tabular-mono">
              最近一次：{formatCompactParamsSummary(lastRunTrace.params) || `#${lastRunTrace.submissionId.slice(0, 8)}`}
            </span>
            <Popover>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10px] font-medium text-[var(--fg-primary)] hover:border-[var(--border-strong)] cursor-pointer"
                >
                  <Activity className="h-3 w-3 text-[var(--geist-blue)]" />
                  生成记录
                </button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-[420px] max-w-[92vw] p-3">
                <RunParamsCard
                  params={lastRunTrace.params}
                  submissionId={lastRunTrace.submissionId}
                  state={lastRunTrace.state}
                  compact
                  onRestoreRun={
                    onRestoreRun
                      ? () => onRestoreRun(lastRunTrace.params, { submissionId: lastRunTrace.submissionId })
                      : undefined
                  }
                  onPinSeed={(seed) => {
                    onPinSeed?.(seed);
                    onNotify?.(`已固定 Seed: ${seed}`);
                  }}
                  onCopyText={(txt) => {
                    void copyText(txt);
                    onNotify?.(`已复制 ${txt}`);
                  }}
                />
              </PopoverContent>
            </Popover>
          </div>
        ) : null}
      </div>

      <div className="surface-stage relative flex-1 min-h-[260px] flex items-center justify-center overflow-hidden p-3">
        {displaySrc ? (
          <>
            <SafeImage
              src={displaySrc}
              nsfwKey={displayNsfwKey}
              check={displayCheck}
              promptHint={compiledPositive}
              allowReveal
              alt="实时预览"
              wrapperClassName="flex h-full w-full items-center justify-center"
              onClick={() => setLightboxOpen(true)}
              className="max-h-full max-w-full object-contain rounded-lg cursor-zoom-in shadow-[var(--shadow-overlay)]"
            />
            <button
              type="button"
              onClick={() => setLightboxOpen(true)}
              aria-label="全屏查看"
              className="absolute right-3 top-3 rounded-full bg-black/60 p-1.5 text-white/80 hover:text-white cursor-pointer"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          </>
        ) : (
          <div className="flex flex-col items-center gap-2 text-xs text-white/50">
            <ImageIcon className="h-8 w-8 opacity-40" strokeWidth={1.3} />
            <span>{running ? "正在初始化采样预览…" : "就绪，点击下方生成图像"}</span>
          </div>
        )}

        {running ? (
          <div className="absolute left-3 right-3 bottom-3 rounded-xl bg-black/75 px-3 py-2 backdrop-blur-md border border-white/10">
            <div className="flex items-center justify-between text-[11px] tabular-mono text-white/85 mb-1">
              <span>{progress && progress.max > 0 ? `采样 ${progress.value}/${progress.max}` : "执行中…"}</span>
              <span>{pct}%</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/15">
              <div
                className="h-full bg-[#2997ff] transition-[width] duration-150"
                style={{ width: `${Math.max(4, pct)}%` }}
              />
            </div>
          </div>
        ) : null}
      </div>

      {completedImages.length > 1 ? (
        <div className="flex items-center gap-1.5 overflow-x-auto border-t border-[var(--border-hairline)] bg-[var(--bg-stage)] px-3 py-2">
          {completedImages.map((img, i) => {
            const thumbCheck = nsfwCheckForStudioMedia(img.scope, img.relativePath, img.localSha256);
            return (
            <button
              key={img.relativePath}
              type="button"
              onClick={() => setSelectedIdx(i)}
              className={cn(
                "h-12 w-12 shrink-0 overflow-hidden rounded-md border-2 cursor-pointer",
                selectedIdx === i ? "border-[#2997ff]" : "border-transparent opacity-70 hover:opacity-100",
              )}
            >
              <SafeImage
                src={resolveBackendUrl(
                  `/api/studio/media/thumb?scope=${img.scope}&path=${encodeURIComponent(img.relativePath)}&w=160`,
                )}
                nsfwKey={thumbCheck.id}
                check={thumbCheck}
                promptHint={compiledPositive}
                showBadge={false}
                alt={img.filename}
                className="h-full w-full object-cover"
              />
            </button>
            );
          })}
        </div>
      ) : null}

      <WorkflowImageInputDock
        controls={controls}
        values={values}
        inputAssets={inputAssets}
        onPatchImage={onPatchImage}
        onNotify={onNotify}
      />

      <div className="flex items-center justify-between gap-2 border-t border-[var(--border-hairline)] px-3 py-2.5 shrink-0">
        <div className="flex items-center gap-2 text-[11px] text-[var(--fg-secondary)]">
          <span
            className={cn(
              "h-2 w-2 rounded-full",
              sseConnected ? "bg-[var(--geist-green)]" : "bg-[var(--fg-quaternary)]",
            )}
            title={sseConnected ? "实时事件流已连接" : "事件流重连中"}
          />
          <span className="tabular-mono">批量 {batchSize}</span>
          <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--bg-elevated)]">
            {BATCH_SIZES.map((n) => (
              <button
                key={n}
                type="button"
                onClick={() => onChangeBatchSize(n)}
                className={cn(
                  "px-2 py-0.5 text-[10px] tabular-mono cursor-pointer",
                  batchSize === n ? "bg-[var(--bg-surface)] text-[var(--geist-blue)] font-semibold" : "text-[var(--fg-muted)]",
                )}
              >
                {n}
              </button>
            ))}
          </div>
        </div>

        {running ? (
          <Button size="md" variant="destructive" shape="pill" onClick={onInterrupt}>
            <Square className="h-3.5 w-3.5" />
            中断生成
          </Button>
        ) : (
          <Button size="md" variant="primary" shape="pill" disabled={submitting || !selectedWorkflow} onClick={onRun}>
            <Play className="h-3.5 w-3.5" />
            {submitting ? "提交中…" : "生成图像"}
          </Button>
        )}
      </div>

      {lightboxOpen && displaySrc ? (
        <div
          className="surface-stage fixed inset-0 z-50 flex items-center justify-center p-6"
          onClick={() => setLightboxOpen(false)}
        >
          <button
            type="button"
            aria-label="关闭大图"
            onClick={() => setLightboxOpen(false)}
            className="absolute right-5 top-5 rounded-full bg-white/15 p-2 text-white hover:bg-white/25 cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
          <SafeImage
            src={displaySrc}
            nsfwKey={displayNsfwKey}
            check={displayCheck}
            promptHint={compiledPositive}
            allowReveal
            alt="预览大图"
            wrapperClassName="flex max-h-full max-w-full items-center justify-center"
            className="max-h-full max-w-full object-contain rounded-lg"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      ) : null}
    </div>
  );
}
