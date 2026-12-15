import { ArrowUpRight, Layers, Square } from "lucide-react";
import type { BatchView, JobView } from "@comfy-workbench/protocol";
import { Badge, Button, Card, JobProgressBar, JobStatusBadge, cn } from "../../../ui";
import { formatRunTimestamp, runStateMessageKey, useRunsText } from "../model/runModels";

export interface BatchHistoryPanelProps {
  readonly batches: readonly BatchView[];
  readonly selectedBatch: BatchView | null;
  readonly jobsByResourceId: ReadonlyMap<string, JobView>;
  readonly mutating: boolean;
  readonly onSelectBatch: (id: string) => void;
  readonly onCancelBatch: (id: string) => void;
  readonly onOpenBatchScene: (
    collectionId: string,
    sceneId: string,
    title: string,
    workflowName: string,
  ) => void;
}

export function BatchHistoryPanel({
  batches,
  selectedBatch,
  jobsByResourceId,
  mutating,
  onSelectBatch,
  onCancelBatch,
  onOpenBatchScene,
}: BatchHistoryPanelProps): React.JSX.Element {
  const { locale, t } = useRunsText();
  if (batches.length === 0) {
    return <Card className="runs-empty-card">{t("studio.batchEmpty")}</Card>;
  }

  const batchJob = selectedBatch ? (jobsByResourceId.get(selectedBatch.id) ?? null) : null;
  const succeededCount = selectedBatch?.items.filter((i) => i.status === "succeeded").length ?? 0;
  const failedCount = selectedBatch?.items.filter((i) => i.status === "failed").length ?? 0;
  const activeCount =
    selectedBatch?.items.filter((i) => i.status === "queued" || i.status === "running").length ?? 0;

  return (
    <div className="runs-master-detail">
      <div className="runs-list-pane">
        {batches.map((batch) => {
          const active = selectedBatch?.id === batch.id;
          const done = batch.items.filter((i) => i.status === "succeeded").length;
          const running = batch.items.some((i) => i.status === "queued" || i.status === "running");
          return (
            <button
              key={batch.id}
              type="button"
              onClick={() => onSelectBatch(batch.id)}
              className={cn("runs-row-btn", active && "runs-row-btn--active")}
            >
              <div className="runs-batch-icon">
                <Layers className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="truncate text-xs font-semibold">{batch.title}</div>
                <div className="runs-row-badges">
                  <Badge variant={batch.kind === "collection" ? "blue" : "outline"}>
                    {batch.kind === "collection"
                      ? t("studio.collectionScope")
                      : t("studio.sceneScope")}
                  </Badge>
                  <Badge
                    variant={running ? "blue" : done === batch.items.length ? "green" : "amber"}
                  >
                    {done}/{batch.items.length}
                  </Badge>
                  <span className="truncate font-mono text-[10px] text-[var(--fg-muted)]">
                    {batch.instanceName}
                  </span>
                </div>
              </div>
            </button>
          );
        })}
      </div>

      {selectedBatch ? (
        <Card className="runs-detail-pane">
          <div className="runs-detail-header">
            <div>
              <div className="runs-detail-title">{selectedBatch.title}</div>
              <div className="runs-detail-sub">
                {selectedBatch.instanceName} (
                {selectedBatch.instanceKind === "colab"
                  ? t("prompts.instanceCloud")
                  : t("prompts.instanceLocal")}
                ) · {formatRunTimestamp(selectedBatch.updatedAt, locale)}
              </div>
            </div>
            <div className="runs-detail-actions">
              {batchJob ? <JobStatusBadge status={batchJob.status} /> : null}
              {activeCount > 0 ? (
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={mutating}
                  onClick={() => onCancelBatch(selectedBatch.id)}
                >
                  <Square className="h-3.5 w-3.5" />
                  <span>{t("studio.batchCancel")}</span>
                </Button>
              ) : null}
            </div>
          </div>

          {batchJob ? <JobProgressBar job={batchJob} /> : null}

          <div className="runs-batch-summary-bar">
            <Badge variant="green">
              {t("run.batch.succeededCount", { count: succeededCount })}
            </Badge>
            {activeCount > 0 ? (
              <Badge variant="blue">{t("run.batch.activeCount", { count: activeCount })}</Badge>
            ) : null}
            {failedCount > 0 ? (
              <Badge variant="red">{t("run.batch.failedCount", { count: failedCount })}</Badge>
            ) : null}
            <span className="font-mono text-[11px] text-[var(--fg-muted)]">
              {t("run.batch.totalItems", { count: selectedBatch.items.length })}
            </span>
          </div>

          <div className="runs-batch-table">
            {selectedBatch.items.map((item) => {
              const statusKey = runStateMessageKey(item.status);
              return (
                <div key={item.id} className="runs-batch-table__row">
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-medium">{item.title}</div>
                    <div className="font-mono text-[11px] text-[var(--fg-muted)]">
                      #{item.position + 1} · {item.workflowName}
                      {item.seed !== undefined
                        ? ` · ${t("run.batch.seedLabel", { seed: item.seed })}`
                        : ""}
                      {item.attempts > 1
                        ? ` · ${t("run.batch.attemptsCount", { count: item.attempts })}`
                        : ""}
                      {item.errorCode ? ` · ${item.errorCode}` : ""}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {selectedBatch.collectionId && item.sceneId ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          onOpenBatchScene(
                            selectedBatch.collectionId!,
                            item.sceneId,
                            item.title,
                            item.workflowName,
                          )
                        }
                      >
                        <span>{t("run.batch.openScene")}</span>
                        <ArrowUpRight className="h-3 w-3" />
                      </Button>
                    ) : null}
                    <Badge
                      variant={
                        item.status === "succeeded"
                          ? "green"
                          : item.status === "failed"
                            ? "red"
                            : item.status === "running"
                              ? "blue"
                              : "outline"
                      }
                    >
                      {statusKey ? t(statusKey) : item.status}
                    </Badge>
                  </div>
                </div>
              );
            })}
          </div>
        </Card>
      ) : null}
    </div>
  );
}
