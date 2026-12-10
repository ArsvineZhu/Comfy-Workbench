import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Layers, Loader2, RefreshCw } from "lucide-react";
import { formatErrorNotice, workbenchApi } from "@/api/http";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { type MessageKey, useI18n } from "@/i18n";
import { cn, formatTime } from "@/lib/utils";
import { updateBatchStatus } from "@/studio/api";
import {
  type BatchItemStatus,
  type BatchItemSummary,
  type BatchSummary,
  isBatchItemCancellable,
  STOPPED_BATCH_STATUSES,
} from "@/studio/contracts/batch";
import type { PromptBasePreset, PromptCollection, PromptScene } from "@/studio/contracts/document";
import type { WorkflowControlField, WorkflowSummary } from "@/studio/contracts/workflow";
import { createUuid } from "@/studio/document/model";
import { buildBatchScenes } from "@/studio/lib/workflowRun";
import { studioQueries } from "@/studio/queries";

const STATUS_LABELS: Record<BatchItemStatus, MessageKey> = {
  queued: "studio.batchQueued",
  preparing: "studio.batchPreparing",
  submitting: "studio.batchSubmitting",
  waiting: "studio.batchWaiting",
  running: "studio.batchRunning",
  downloading: "studio.batchDownloading",
  reconnecting: "studio.batchReconnecting",
  needs_review: "studio.batchNeedsReview",
  completed: "studio.batchCompleted",
  failed: "studio.batchFailed",
  cancelled: "studio.batchCancelled",
};

function statusLabelKey(status: string): MessageKey {
  return status in STATUS_LABELS ? STATUS_LABELS[status as BatchItemStatus] : "studio.batchQueued";
}

function isIncomplete(item: BatchItemSummary): boolean {
  return item.expectedOutputs > item.archivedOutputs;
}

function BatchesView({ batches, selectedId, onSelectBatch, onUpdateBatch, updating }: {
  batches: BatchSummary[];
  selectedId: string | null;
  onSelectBatch: (id: string) => void;
  onUpdateBatch: (id: string, action: "resume" | "cancel") => void;
  updating: boolean;
}) {
  const { locale, t } = useI18n();
  const batch = batches.find((item) => item.id === selectedId) ?? batches[0];
  if (!batch) return <p className="text-xs text-[var(--fg-muted)]">{t("studio.batchEmpty")}</p>;

  const done = batch.items.filter(({ status }) => status === "completed").length;
  const progressLabel = t("studio.batchSceneProgress", { done, total: batch.items.length });
  const resumableItems = batch.items.filter((item) => item.status === "needs_review" || item.status === "reconnecting");
  const canCancel = batch.items.some((item) => isBatchItemCancellable(item.status));
  const resumeLabel = batch.cancelRequested ? "studio.batchRecheckCancellation"
    : resumableItems.every(isIncomplete) ? "studio.batchRetryMissing" : "studio.batchResume";

  return (
    <div className="min-w-0 space-y-3">
      <select
        aria-label={t("studio.batchSelectRun")}
        value={batch.id}
        onChange={(event) => onSelectBatch(event.target.value)}
        className="h-8 w-full min-w-0 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2 text-xs"
      >
        {batches.map((entry) => <option key={entry.id} value={entry.id}>{entry.title} · {formatTime(entry.createdAt, locale)}</option>)}
      </select>
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
          <span role="status" className="font-medium tabular-nums">{progressLabel}</span>
          <span className="truncate text-[var(--fg-muted)]" title={batch.instanceUrl}>{batch.instanceName || batch.instanceUrl}</span>
        </div>
        <progress aria-label={progressLabel} value={done} max={batch.items.length} className="block h-2 w-full accent-[var(--geist-blue)]" />
      </div>
      <ul className="max-h-60 divide-y divide-[var(--border-hairline)] overflow-y-auto overscroll-contain rounded-lg border border-[var(--border-hairline)]">
        {batch.items.map((item) => (
          <li key={item.sceneId} className="space-y-1 px-2.5 py-2 text-xs">
            <div className="flex items-start justify-between gap-2">
              <span className="min-w-0 break-words font-medium">{item.title}</span>
              <span className={cn("shrink-0 text-right", item.status === "completed" ? "text-[var(--geist-green)]" :
                item.status === "failed" ? "text-[var(--geist-red)]" : "text-[var(--fg-muted)]")}>
                {t(batch.cancelRequested && !STOPPED_BATCH_STATUSES.has(item.status) ? "studio.batchCancelling" : statusLabelKey(item.status))}
              </span>
            </div>
            {item.expectedOutputs > 0 ? <p className="text-[11px] tabular-nums text-[var(--fg-muted)]">
              {t("studio.batchOutputProgress", { done: item.archivedOutputs, total: item.expectedOutputs })}
            </p> : null}
            {item.error ? <p className="break-words text-[11px] text-[var(--fg-secondary)]">{item.error}</p> : null}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap justify-end gap-2">
        {canCancel ? <Button size="sm" variant="ghost" title={t("studio.batchCancelHint")} disabled={updating}
          onClick={() => onUpdateBatch(batch.id, "cancel")}>
          {t("studio.batchCancel")}
        </Button> : null}
        {resumableItems.length > 0 ? <Button size="sm" disabled={updating} onClick={() => onUpdateBatch(batch.id, "resume")}>
          {t(resumeLabel)}
        </Button> : null}
      </div>
    </div>
  );
}

function SceneSelection({ collection, onSubmit, submitting, ready }: {
  collection: PromptCollection;
  onSubmit: (collection: PromptCollection, scenes: PromptScene[]) => void;
  submitting: boolean;
  ready: boolean;
}) {
  const { t } = useI18n();
  const [selection, setSelection] = useState<Set<string>>(() => new Set(collection.scenes.map((scene) => scene.id)));
  const selected = collection.scenes.filter((scene) => selection.has(scene.id));
  const allSelected = selected.length === collection.scenes.length;
  const folders = new Map(collection.sceneFolders?.map(({ id, title }) => [id, title]));

  return (
    <fieldset className="min-w-0 space-y-3">
      <legend className="mb-1 text-sm font-semibold">{t("studio.batchSceneSelection")}</legend>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <p className="truncate text-xs text-[var(--fg-secondary)]" title={collection.title}>{collection.title}</p>
        <Button size="sm" variant="ghost" disabled={submitting || collection.scenes.length === 0} onClick={() =>
          setSelection(new Set(allSelected ? [] : collection.scenes.map((scene) => scene.id)))}>
          {t(allSelected ? "studio.batchClearSelection" : "studio.batchSelectAll")}
        </Button>
      </div>
      <div className="max-h-60 overflow-y-auto overscroll-contain rounded-lg border border-[var(--border-hairline)]">
        {collection.scenes.map((scene) => (
          <label key={scene.id} className="flex cursor-pointer items-start gap-2 px-2.5 py-2 text-xs hover:bg-[var(--bg-elevated)]">
            <input
              type="checkbox"
              checked={selection.has(scene.id)}
              disabled={submitting}
              onChange={(event) => {
                const checked = event.currentTarget.checked;
                setSelection((previous) => {
                  const next = new Set(previous);
                  if (checked) next.add(scene.id);
                  else next.delete(scene.id);
                  return next;
                });
              }}
              className="mt-0.5 shrink-0 accent-[var(--geist-blue)]"
            />
            <span className="min-w-0 break-words">
              {scene.title}
              {scene.folderId && folders.has(scene.folderId) ? (
                <span className="block text-[11px] text-[var(--fg-muted)]">{folders.get(scene.folderId)}</span>
              ) : null}
            </span>
          </label>
        ))}
      </div>
      {collection.scenes.length === 0 ? <p className="text-xs text-[var(--fg-muted)]">{t("studio.emptySceneFolder")}</p> : null}
      <Button variant="primary" disabled={!ready || submitting || selected.length === 0}
        onClick={() => onSubmit(collection, selected)} className="w-full">
        {submitting ? <Loader2 className="motion-safe:animate-spin" /> : <Layers />}
        {submitting ? t("studio.batchEnqueueing") : t("studio.batchEnqueue", { count: selected.length })}
      </Button>
    </fieldset>
  );
}

export function CollectionBatchDialog({ collection, preset, instanceUrl, ready, workflows, getControls, onNotify }: {
  collection: PromptCollection | null;
  preset: PromptBasePreset | null;
  instanceUrl?: string;
  ready: boolean;
  workflows: WorkflowSummary[];
  getControls: (name: string) => Promise<WorkflowControlField[]>;
  onNotify: (msg: string, tone?: "default" | "error", detail?: string) => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const lastAttempt = useRef<{ signature: string; id: string } | undefined>(undefined);
  const options = studioQueries.batches();
  const queue = useQuery({
    ...options,
    enabled: open,
    refetchOnReconnect: true,
  });

  const saveBatch = async (batch: BatchSummary) => {
    setSelectedId(batch.id);
    await queryClient.cancelQueries({ queryKey: options.queryKey });
    queryClient.setQueryData(options.queryKey, (previous) => [
      batch,
      ...(previous?.filter((entry) => entry.id !== batch.id) ?? []),
    ]);
    void queryClient.invalidateQueries({ queryKey: options.queryKey });
  };
  const showError = (error: unknown) => {
    const notice = formatErrorNotice(error);
    onNotify(notice.message, "error", notice.detail);
  };

  const create = useMutation({
    mutationFn: async ({ targetCollection, scenes }: { targetCollection: PromptCollection; scenes: PromptScene[] }) => {
      const request = { collectionId: targetCollection.id, instanceUrl,
        scenes: await buildBatchScenes(targetCollection, preset, scenes, workflows, getControls, t) };
      const signature = JSON.stringify(request);
      const id = lastAttempt.current?.signature === signature ? lastAttempt.current.id : createUuid();
      lastAttempt.current = { signature, id };
      const res = await workbenchApi.generation.submitBatch({
        requestId: id,
        collectionId: request.collectionId,
        title: request.collectionId,
        instanceUrl: request.instanceUrl,
        scenes: request.scenes.map((scene) => ({
          sceneId: scene.sceneId,
          title: scene.title,
          workflowName: scene.workflowName,
          positive: scene.body.positive,
          negative: scene.body.negative,
          overrides: scene.body.overrides ?? {},
          inputAssets: scene.body.inputAssets ?? {},
          randomSeed: scene.body.randomSeed ?? true,
          batchSize: scene.body.batchSize ?? 1,
        })),
      });
      return res.batch;
    },
    onSuccess: async (batch) => {
      lastAttempt.current = undefined;
      await saveBatch(batch);
      onNotify(t("studio.batchEnqueued"));
    },
    onError: showError,
  });
  const update = useMutation({
    mutationFn: ({ id, action }: { id: string; action: "resume" | "cancel" }) => updateBatchStatus(id, action),
    onSuccess: saveBatch,
    onError: showError,
  });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" variant="ghost" className="shrink-0">
          <Layers />
          {t("studio.batchGenerate")}
        </Button>
      </DialogTrigger>
      <DialogContent aria-describedby={undefined} className="flex max-h-[85dvh] w-[min(94vw,46rem)] max-w-none flex-col gap-4 overflow-hidden">
        <DialogTitle>{t("studio.batchGenerate")}</DialogTitle>
        <div className={cn("grid gap-4 overflow-y-auto overscroll-contain", collection && "sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]")}>
          {collection ? <SceneSelection key={collection.id} collection={collection} ready={ready} submitting={create.isPending}
            onSubmit={(targetCollection, scenes) => create.mutate({ targetCollection, scenes })} /> : null}
          <section className="min-w-0 space-y-2" aria-label={t("studio.batchQueue")}>
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{t("studio.batchQueue")}</h3>
              <Button size="icon-sm" variant="ghost" aria-label={t("common.refresh")} disabled={queue.isFetching}
                onClick={() => void queue.refetch()}>
                <RefreshCw className={cn(queue.isFetching && "motion-safe:animate-spin")} />
              </Button>
            </div>
            {queue.isLoading ? <p role="status" className="text-xs text-[var(--fg-muted)]">{t("studio.batchLoading")}</p> : null}
            {queue.isError ? <p role="status" className="text-xs text-[var(--fg-muted)]">{t("studio.batchQueueUnavailable")}</p> : null}
            {queue.data ? <BatchesView batches={queue.data} selectedId={selectedId} onSelectBatch={setSelectedId}
              onUpdateBatch={(id, action) => update.mutate({ id, action })} updating={update.isPending} /> : null}
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
}
