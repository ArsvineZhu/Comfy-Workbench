import * as React from "react";
import { useState } from "react";
import {
  ArrowUpRight,
  History,
  Layers,
  RefreshCw,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import type { RunView } from "@comfy-workbench/protocol";
import { useWorkspaceNavigation } from "../../../infra/navigation";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  ErrorCard,
  HubPageHeader,
  JobProgressBar,
  JobStatusBadge,
  SafeImage,
  SearchInput,
  SegmentedControl,
  TooltipProvider,
  cn,
} from "../../../ui";
import { useRunsWorkspace } from "../hooks/useRunsWorkspace";
import {
  buildStudioDraftFromRun,
  extractRunApiError,
  extractRunNodeError,
  extractStructuredRunParams,
  formatCompactRunMeta,
  formatRunTimestamp,
  isActiveRunState,
  resolveLivePreviewUrl,
  runStateMessageKey,
  sortRunOutputs,
  useRunsText,
  type RunStateFilter,
} from "../model/runModels";
import { BatchHistoryPanel } from "./BatchHistoryPanel";
import { NodeErrorBreakdownCard } from "./NodeErrorBreakdownCard";
import { RunOutputCompareGallery } from "./RunOutputCompareGallery";
import { RunPromptParamsCard } from "./RunPromptParamsCard";
import "@/styles/domains/runs.css";

export interface RunsWorkspaceViewProps {
  onSelectScene?: (collectionId: string, sceneId: string) => void;
}

export function RunsWorkspaceView(props: RunsWorkspaceViewProps): React.JSX.Element {
  const { onSelectScene } = props;
  const { locale, t } = useRunsText();
  const { sendDraftToStudio, sendToVision } = useWorkspaceNavigation();
  const ws = useRunsWorkspace();
  const [confirmDeleteTarget, setConfirmDeleteTarget] = useState<RunView | null>(null);

  const stateFilterOptions: ReadonlyArray<{
    readonly value: RunStateFilter;
    readonly label: string;
  }> = [
    { value: "all", label: t("run.filter.all") },
    { value: "active", label: t("run.state.running") },
    { value: "succeeded", label: t("run.state.succeeded") },
    { value: "failed", label: t("run.state.failed") },
  ];

  const selectedRun = ws.selectedRun;
  const selectedJob = selectedRun
    ? (ws.jobsByResourceId.get(selectedRun.submissionId) ?? null)
    : null;
  const selectedNodeError = selectedRun ? extractRunNodeError(selectedRun, selectedJob) : null;
  const selectedApiError = selectedRun ? extractRunApiError(selectedRun, selectedJob) : null;
  const selectedActive = selectedRun ? isActiveRunState(selectedRun.state) : false;
  const selectedStateKey = selectedRun ? runStateMessageKey(selectedRun.state) : null;

  const handleOpenRunInStudio = (run: RunView) => {
    const draft = buildStudioDraftFromRun(run, ws.selectedRunInputs, t("prompts.unnamedRun"));
    sendDraftToStudio(draft);
    if (onSelectScene && draft.collectionId && draft.sceneId) {
      onSelectScene(draft.collectionId, draft.sceneId);
    }
  };

  const handleOpenBatchScene = (
    collectionId: string,
    sceneId: string,
    title: string,
    workflowName: string,
  ) => {
    sendDraftToStudio({
      title,
      positive: "",
      negative: "",
      workflowName: workflowName || null,
      collectionId,
      sceneId,
      source: "history",
    });
    onSelectScene?.(collectionId, sceneId);
  };

  return (
    <TooltipProvider>
      <div className="runs-workspace-root">
        {ws.notice ? (
          <div
            role="status"
            className={cn("runs-toast", ws.notice.tone === "error" && "runs-toast--error")}
          >
            <span>{ws.notice.message}</span>
            <button
              type="button"
              aria-label={t("studio.dismissNotice")}
              onClick={ws.dismissNotice}
              className="runs-toast__close"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ) : null}

        <HubPageHeader
          icon={History}
          title={t("prompts.title")}
          tip={t("prompts.tip")}
          className="runs-header"
          actionsClassName="runs-header__controls"
          badge={
            <Badge variant="outline" className="font-mono">
              {ws.viewMode === "runs" ? ws.runs.length : ws.batches.length}
            </Badge>
          }
        >
          <SegmentedControl
            size="sm"
            value={ws.viewMode}
            onValueChange={ws.setViewMode}
            options={[
              {
                value: "runs",
                label: t("run.mode.runs", { count: ws.runs.length }),
                icon: <History className="h-3.5 w-3.5" />,
              },
              {
                value: "batches",
                label: t("run.mode.batches", { count: ws.batches.length }),
                icon: <Layers className="h-3.5 w-3.5" />,
              },
            ]}
            aria-label={t("run.mode.aria")}
          />
          {ws.viewMode === "runs" ? (
            <>
              <SegmentedControl
                size="sm"
                value={ws.stateFilter}
                onValueChange={ws.setStateFilter}
                options={stateFilterOptions}
                aria-label={t("run.filter.statusAria")}
              />
              <div className="w-56">
                <SearchInput
                  value={ws.searchQuery}
                  onValueChange={ws.setSearchQuery}
                  placeholder={t("prompts.searchPlaceholder")}
                />
              </div>
            </>
          ) : null}
          <Button
            size="sm"
            variant="secondary"
            disabled={ws.loading}
            onClick={() => void ws.refetchAll()}
          >
            <RefreshCw className={cn("h-3.5 w-3.5", ws.loading && "animate-spin")} />
            <span>{t("common.refresh")}</span>
          </Button>
        </HubPageHeader>

        <div className="runs-body">
          {ws.activeGenerationJobs.length > 0 ? (
            <div className="runs-live-jobs-strip">
              {ws.activeGenerationJobs.map((job) => (
                <div key={job.id} className="runs-live-job-card">
                  <div className="runs-live-job-card__head">
                    <span className="truncate font-mono text-xs font-medium">{job.label}</span>
                    <JobStatusBadge status={job.status} />
                  </div>
                  <JobProgressBar job={job} />
                </div>
              ))}
            </div>
          ) : null}

          {ws.error ? (
            <ErrorCard error={ws.error.api} onRetry={() => void ws.refetchAll()} />
          ) : null}

          {ws.viewMode === "batches" ? (
            <BatchHistoryPanel
              batches={ws.batches}
              selectedBatch={ws.selectedBatch}
              jobsByResourceId={ws.jobsByResourceId}
              mutating={ws.mutating}
              onSelectBatch={ws.setSelectedBatchId}
              onCancelBatch={ws.cancelBatch}
              onOpenBatchScene={handleOpenBatchScene}
            />
          ) : ws.runs.length === 0 && !ws.loading ? (
            <Card className="runs-empty-card">{t("prompts.emptyRuns")}</Card>
          ) : (
            <div className="runs-master-detail">
              <div className="runs-list-pane">
                {ws.filteredRuns.map((run) => {
                  const active = selectedRun?.submissionId === run.submissionId;
                  const job = ws.jobsByResourceId.get(run.submissionId);
                  const heroOut = sortRunOutputs(run.outputs).find((o) => Boolean(o.assetSha256));
                  const thumbSha = heroOut?.assetSha256 ?? job?.progress?.previewSha;
                  const thumbSrc = resolveLivePreviewUrl(thumbSha, "thumb");
                  const compactMeta = formatCompactRunMeta(extractStructuredRunParams(run));
                  const rowStateKey = runStateMessageKey(run.state);

                  return (
                    <button
                      key={run.submissionId}
                      type="button"
                      onClick={() => ws.setSelectedSubmissionId(run.submissionId)}
                      className={cn("runs-row-btn", active && "runs-row-btn--active")}
                    >
                      <div className="runs-row-thumb">
                        {thumbSrc ? (
                          <SafeImage
                            allowReveal={false}
                            src={thumbSrc}
                            alt={run.title || t("prompts.unnamedRun")}
                            safety={heroOut?.safety}
                            loading="lazy"
                            className="h-full w-full object-cover"
                          />
                        ) : null}
                      </div>
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="truncate text-xs font-semibold">
                          {run.title || t("prompts.unnamedRun")}
                        </div>
                        <div className="runs-row-badges">
                          <Badge variant={run.instanceKind === "colab" ? "blue" : "default"}>
                            {run.instanceKind === "colab"
                              ? t("prompts.instanceCloud")
                              : t("prompts.instanceLocal")}
                          </Badge>
                          <Badge
                            variant={
                              run.state === "succeeded"
                                ? "green"
                                : run.state === "failed"
                                  ? "red"
                                  : isActiveRunState(run.state)
                                    ? "blue"
                                    : "amber"
                            }
                          >
                            {rowStateKey ? t(rowStateKey) : run.state}
                          </Badge>
                          {run.workflowId ? (
                            <span className="truncate font-mono text-[10px] text-[var(--fg-muted)]">
                              {run.workflowId.replace(/\.json$/i, "")}
                            </span>
                          ) : null}
                        </div>
                        {compactMeta ? (
                          <div className="truncate font-mono text-[10px] text-[var(--fg-secondary)]">
                            {compactMeta}
                          </div>
                        ) : null}
                      </div>
                    </button>
                  );
                })}
              </div>

              {selectedRun ? (
                <Card className="runs-detail-pane">
                  <div className="runs-detail-header">
                    <div>
                      <div className="runs-detail-title">
                        {selectedRun.title || t("prompts.unnamedRun")}
                      </div>
                      <div className="runs-detail-sub">
                        {selectedRun.instanceName} ·{" "}
                        {selectedStateKey ? t(selectedStateKey) : selectedRun.state} ·{" "}
                        {formatRunTimestamp(selectedRun.updatedAt, locale)}
                      </div>
                    </div>
                    <div className="runs-detail-actions">
                      {selectedJob ? <JobStatusBadge status={selectedJob.status} /> : null}
                      <Button
                        size="sm"
                        variant="primary"
                        shape="pill"
                        onClick={() => handleOpenRunInStudio(selectedRun)}
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        <span>{t("prompts.openInStudio")}</span>
                        <ArrowUpRight className="h-3.5 w-3.5" />
                      </Button>
                      {selectedActive ? (
                        <Button
                          size="sm"
                          variant="destructive"
                          disabled={ws.mutating}
                          onClick={() => ws.cancelRun(selectedRun.submissionId)}
                        >
                          <Square className="h-3.5 w-3.5" />
                          <span>{t("studio.stopGeneration")}</span>
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="destructive"
                          aria-label={t("common.delete")}
                          disabled={ws.mutating}
                          onClick={() => setConfirmDeleteTarget(selectedRun)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      )}
                    </div>
                  </div>

                  {selectedJob && selectedActive ? <JobProgressBar job={selectedJob} /> : null}

                  {selectedRun.state === "failed" || selectedNodeError || selectedApiError ? (
                    <NodeErrorBreakdownCard
                      nodeError={selectedNodeError}
                      apiError={selectedApiError}
                      onNotify={(msg) => ws.notify(msg)}
                    />
                  ) : null}

                  <RunOutputCompareGallery
                    outputs={selectedRun.outputs}
                    livePreviewSha={selectedJob?.progress?.previewSha}
                    stageFilter={ws.stageFilter}
                    onChangeStageFilter={ws.setStageFilter}
                    onSendToVision={sendToVision}
                  />

                  <RunPromptParamsCard
                    run={selectedRun}
                    previousRun={ws.previousRun}
                    inputs={ws.selectedRunInputs}
                    onOpenInStudio={() => handleOpenRunInStudio(selectedRun)}
                    onNotify={(msg) => ws.notify(msg)}
                  />
                </Card>
              ) : null}
            </div>
          )}
        </div>

        <ConfirmDialog
          open={confirmDeleteTarget !== null}
          onOpenChange={(open) => {
            if (!open) setConfirmDeleteTarget(null);
          }}
          title={t("prompts.delete.runTitle")}
          description={t("prompts.delete.desc", {
            label:
              confirmDeleteTarget?.title ||
              confirmDeleteTarget?.submissionId ||
              t("prompts.unnamedRun"),
          })}
          confirmLabel={t("common.delete")}
          onConfirm={() => {
            if (confirmDeleteTarget) {
              ws.deleteRun(confirmDeleteTarget.submissionId);
              setConfirmDeleteTarget(null);
            }
          }}
        />
      </div>
    </TooltipProvider>
  );
}
