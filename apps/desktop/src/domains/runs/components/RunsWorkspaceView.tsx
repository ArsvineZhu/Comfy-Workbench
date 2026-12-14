import * as React from "react";
import { useState } from "react";
import { History, Layers, RefreshCw, Square, Trash2, X } from "lucide-react";
import type { RunView } from "@comfy-workbench/protocol";
import { mediaUrl } from "../../../infra/ipc";
import {
  Badge, Button, Card, ConfirmDialog, ErrorCard, JobProgressBar, JobStatusBadge, SafeImage, SearchInput,
  SegmentedControl, cn,
} from "../../../ui";
import { useRunsWorkspace } from "../hooks/useRunsWorkspace";
import {
  extractRunApiError, extractRunNodeError, extractStructuredRunParams, formatCompactRunMeta,
  formatRunTimestamp, isActiveRunState, sortRunOutputs, useRunsText, type RunStateFilter,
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
  const { locale, tr } = useRunsText();
  const ws = useRunsWorkspace();
  const [confirmDeleteTarget, setConfirmDeleteTarget] = useState<RunView | null>(null);
  const stateFilterOptions: ReadonlyArray<{
    readonly value: RunStateFilter;
    readonly label: string;
  }> = [
    { value: "all", label: "All" },
    { value: "active", label: tr("run.state.running", "Active") },
    { value: "succeeded", label: tr("run.state.succeeded", "Done") },
    { value: "failed", label: tr("run.state.failed", "Failed") },
  ];
  const selectedRun = ws.selectedRun;
  const selectedJob = selectedRun
    ? ws.jobsByResourceId.get(selectedRun.submissionId) ?? null
    : null;
  const selectedNodeError = selectedRun
    ? extractRunNodeError(selectedRun, selectedJob)
    : null;
  const selectedApiError = selectedRun
    ? extractRunApiError(selectedRun, selectedJob)
    : null;
  const selectedActive = selectedRun ? isActiveRunState(selectedRun.state) : false;

  return (
    <div className="runs-workspace-root">
      {ws.notice ? (
        <div role="status" className={cn( "runs-toast", ws.notice.tone === "error" && "runs-toast--error", )}>
          <span>{ws.notice.message}</span>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={ws.dismissNotice}
            className="runs-toast__close"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ) : null}
      <header className="runs-header">
        <div className="runs-header__title-group">
          <div className="runs-header__icon">
            <History className="h-4 w-4" />
          </div>
          <div>
            <div className="runs-header__heading-row">
              <h1 className="runs-header__title">{tr("prompts.title", "Runs & Batch History")}</h1>
              <Badge variant="outline" className="font-mono">
                {ws.viewMode === "runs" ? ws.runs.length : ws.batches.length}
              </Badge>
            </div>
            <p className="runs-header__tip">
              {tr("prompts.tip", "Inspect live and archived ComfyUI runs, stage outputs, node errors, and batch sweeps.")}
            </p>
          </div>
        </div>
        <div className="runs-header__controls">
          <SegmentedControl
            size="sm"
            value={ws.viewMode}
            onValueChange={ws.setViewMode}
            options={[
              { value: "runs", label: `Runs (${ws.runs.length})`, icon: <History className="h-3.5 w-3.5" /> },
              {
                value: "batches",
                label: `Batches (${ws.batches.length})`,
                icon: <Layers className="h-3.5 w-3.5" />,
              },
            ]}
            aria-label="History view mode"
          />
          {ws.viewMode === "runs" ? (
            <>
              <SegmentedControl
                size="sm"
                value={ws.stateFilter}
                onValueChange={ws.setStateFilter}
                options={stateFilterOptions}
                aria-label="Run status filter"
              />
              <div className="w-56">
                <SearchInput
                  value={ws.searchQuery}
                  onValueChange={ws.setSearchQuery}
                  placeholder={tr("prompts.searchPlaceholder", "Search title, workflow, prompt, or seed…")}
                />
              </div>
            </>
          ) : null}
          <Button size="sm" variant="secondary" disabled={ws.loading} onClick={() => void ws.refetchAll()}>
            <RefreshCw className={cn("h-3.5 w-3.5", ws.loading && "animate-spin")} />
            <span>{tr("common.refresh", "Refresh")}</span>
          </Button>
        </div>
      </header>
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
      {ws.error ?<ErrorCard error={ws.error.api} onRetry={() => void ws.refetchAll()} /> : null}
      {ws.viewMode === "batches" ? (
        <BatchHistoryPanel
          batches={ws.batches}
          selectedBatch={ws.selectedBatch}
          jobsByResourceId={ws.jobsByResourceId}
          mutating={ws.mutating}
          onSelectBatch={ws.setSelectedBatchId}
          onCancelBatch={ws.cancelBatch}
          onSelectScene={onSelectScene}
        />
      ) : ws.runs.length === 0 && !ws.loading ? (
        <Card className="runs-empty-card">
          {tr("prompts.emptyRuns", "No runs yet. Submit a generation in Studio to track live progress and archive outputs.")}
        </Card>
      ) : (
        <div className="runs-master-detail">
          <div className="runs-list-pane">
            {ws.filteredRuns.map((run) => {
              const active = selectedRun?.submissionId === run.submissionId;
              const job = ws.jobsByResourceId.get(run.submissionId);
              const heroOut = sortRunOutputs(run.outputs).find((o) => Boolean(o.assetSha256));
              const thumbSha = heroOut?.assetSha256 ?? job?.progress?.previewSha;
              const compactMeta = formatCompactRunMeta(extractStructuredRunParams(run));

              return (
                <button
                  key={run.submissionId}
                  type="button"
                  onClick={() => ws.setSelectedSubmissionId(run.submissionId)}
                  className={cn(
                    "runs-row-btn",
                    active && "runs-row-btn--active",
                  )}
                >
                  <div className="runs-row-thumb">
                    {thumbSha ? (
                      <SafeImage
                      allowReveal={false}
                        src={mediaUrl("thumb", thumbSha)}
                        alt={run.title}
                        safety={heroOut?.safety}
                        loading="lazy"
                        className="h-full w-full object-cover"
                      />
                    ) : null}
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="truncate text-xs font-semibold">
                      {run.title || tr("prompts.unnamedRun", "Untitled Run")}
                    </div>
                    <div className="runs-row-badges">
                      <Badge variant={run.instanceKind === "colab" ? "blue" : "default"}>
                        {run.instanceKind === "colab"
                          ? tr("prompts.instanceCloud", "Cloud")
                          : tr("prompts.instanceLocal", "Local")}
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
                        {run.state}
                      </Badge>
                      {run.workflowId ? (
                        <span className="truncate font-mono text-[10px] text-[var(--fg-muted)]">
                          {run.workflowId}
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
                    {selectedRun.title || tr("prompts.unnamedRun", "Untitled Run")}
                  </div>
                  <div className="runs-detail-sub">
                    {selectedRun.instanceName} · {selectedRun.state} ·{" "}
                    {formatRunTimestamp(selectedRun.updatedAt, locale)}
                  </div>
                </div>
                <div className="runs-detail-actions">
                  {selectedJob ? <JobStatusBadge status={selectedJob.status} /> : null}
                  {selectedActive ? (
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={ws.mutating}
                      onClick={() => ws.cancelRun(selectedRun.submissionId)}
                    >
                      <Square className="h-3.5 w-3.5" />
                      <span>{tr("studio.stopGeneration", "Cancel")}</span>
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="destructive"
                      aria-label={tr("common.delete", "Delete run")}
                      disabled={ws.mutating}
                      onClick={() => setConfirmDeleteTarget(selectedRun)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
              </div>
              {selectedJob && selectedActive ? <JobProgressBar job={selectedJob} /> : null}
              {(selectedRun.state === "failed" || selectedNodeError || selectedApiError) ? (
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
              />
              <RunPromptParamsCard
                run={selectedRun}
                previousRun={ws.previousRun}
                inputs={ws.selectedRunInputs}
                onSelectScene={onSelectScene}
                onNotify={(msg) => ws.notify(msg)}
              />
            </Card>
          ) : null}
        </div>
      )}
      <ConfirmDialog
        open={confirmDeleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDeleteTarget(null);
        }}
        title={tr("prompts.delete.runTitle", "Delete Run Record?")}
        description={tr("prompts.delete.desc", 'Permanently deletes "{label}" from local storage.', { label: confirmDeleteTarget?.title || confirmDeleteTarget?.submissionId || "Run" })}
        confirmLabel={tr("common.delete", "Delete")}
        onConfirm={() => {
          if (confirmDeleteTarget) {
            ws.deleteRun(confirmDeleteTarget.submissionId);
            setConfirmDeleteTarget(null);
          }
        }}
      />
    </div>
  );
}
