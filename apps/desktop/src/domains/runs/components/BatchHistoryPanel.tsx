import { ArrowUpRight, Layers, Square } from "lucide-react";
import type { BatchView, JobView } from "@comfy-workbench/protocol";
import { Badge, Button, Card, JobProgressBar, JobStatusBadge, cn } from "../../../ui";
import { formatRunTimestamp, useRunsText } from "../model/runModels";

export interface BatchHistoryPanelProps {
  readonly batches: readonly BatchView[];
  readonly selectedBatch: BatchView | null;
  readonly jobsByResourceId: ReadonlyMap<string, JobView>;
  readonly mutating: boolean;
  readonly onSelectBatch: (id: string) => void;
  readonly onCancelBatch: (id: string) => void;
  readonly onSelectScene?: (collectionId: string, sceneId: string) => void;
}

export function BatchHistoryPanel({
  batches,
  selectedBatch,
  jobsByResourceId,
  mutating,
  onSelectBatch,
  onCancelBatch,
  onSelectScene,
}: BatchHistoryPanelProps): React.JSX.Element {
  const { locale, tr } = useRunsText();
  if (batches.length === 0) {
    return (<Card className="runs-empty-card">{tr("studio.batchEmpty", "No generation batches yet.")}</Card>);
  }
  const batchJob = selectedBatch ? jobsByResourceId.get(selectedBatch.id) ?? null : null;
  const succeededCount = selectedBatch?.items.filter((i) => i.status === "succeeded").length ?? 0;
  const failedCount = selectedBatch?.items.filter((i) => i.status === "failed").length ?? 0;
  const activeCount =
    selectedBatch?.items.filter((i) => i.status === "queued" || i.status === "running")
      .length ?? 0;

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
              className={cn(
                "runs-row-btn",
                active && "runs-row-btn--active",
              )}
            >
              <div className="runs-batch-icon">
                <Layers className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="truncate text-xs font-semibold">{batch.title}</div>
                <div className="runs-row-badges">
                  <Badge variant={batch.kind === "collection" ? "blue" : "outline"}>{batch.kind}</Badge>
                  <Badge variant={running ? "blue" : done === batch.items.length ? "green" : "amber"}>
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
                {selectedBatch.instanceName} ({selectedBatch.instanceKind}) ·{" "}
                {formatRunTimestamp(selectedBatch.updatedAt, locale)}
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
                  <span>{tr("studio.batchCancel", "Cancel batch")}</span>
                </Button>
              ) : null}
            </div>
          </div>
          {batchJob ? <JobProgressBar job={batchJob} /> : null}
          <div className="runs-batch-summary-bar">
            <Badge variant="green">Succeeded: {succeededCount}</Badge>
            {activeCount > 0 ? <Badge variant="blue">Active: {activeCount}</Badge> : null}
            {failedCount > 0 ? <Badge variant="red">Failed: {failedCount}</Badge> : null}
            <span className="font-mono text-[11px] text-[var(--fg-muted)]">
              Total items: {selectedBatch.items.length}
            </span>
          </div>
          <div className="runs-batch-table">
            {selectedBatch.items.map((item) => (
              <div key={item.id} className="runs-batch-table__row">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium">{item.title}</div>
                  <div className="font-mono text-[11px] text-[var(--fg-muted)]">
                    #{item.position + 1} · {item.workflowName}
                    {item.seed !== undefined ? ` · seed ${item.seed}` : ""}
                    {item.attempts > 1 ? ` · ${item.attempts} attempts` : ""}
                    {item.errorCode ? ` · ${item.errorCode}` : ""}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {onSelectScene && selectedBatch.collectionId && item.sceneId ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => onSelectScene(selectedBatch.collectionId!, item.sceneId) }
                    >
                      <span>Scene</span>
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
                    {item.status}
                  </Badge>
                </div>
              </div>
            ))}
          </div>
        </Card>
      ) : null}
    </div>
  );
}
