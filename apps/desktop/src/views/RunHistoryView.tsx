import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Copy, History, RefreshCw, Share2, Sparkles, Trash2 } from "lucide-react";
import { type ControlValue, extractControlOverrides, type RunDetail } from "@/api/history";
import type { VisionSource } from "@/api/vision";
import { hubQueries } from "@/api/hubQueries";
import { formatErrorNotice, workbenchApi } from "@/api/http";
import { RunParamsCard, formatCompactParamsSummary } from "@/components/RunParamsCard";
import { SafeImage } from "@/components/SafeImage";
import { ShareWithAgentDialog } from "@/components/ShareWithAgentDialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { SearchInput } from "@/components/ui/search-input";
import { type MessageKey, useI18n } from "@/i18n";
import { copyText } from "@/lib/platform";
import { isProductOutput, orderedRunOutputs, outputImageUrl, outputProtection, outputThumbUrl } from "@/lib/runOutputs";
import { diffTagLists } from "@/lib/tagNormalize";
import { cn, formatTime } from "@/lib/utils";
import { HubPageHeader } from "./HubPageHeader";

import { RunOutputGallery } from "./RunOutputGallery";

const RUN_STATE_LABEL: Readonly<Partial<Record<string, MessageKey>>> = {
  running: "run.state.running",
  succeeded: "run.state.succeeded",
  failed: "run.state.failed",
  interrupted: "run.state.interrupted",
};
const NO_RUNS: RunDetail[] = [];

interface RunHistoryViewProps {
  isActive?: boolean;
  onSendToVision: (source: VisionSource) => Promise<boolean>;
  sendingToVision: boolean;
  onOpenInStudio: (payload: {
    title: string;
    positive: string;
    negative: string;
    workflowId: string;
    overrides?: Record<string, ControlValue>;
    inputAssets?: Record<string, string>;
    seedUsed?: number;
    batchSize?: number;
    collectionId?: string | null;
    sceneId?: string | null;
  }) => void;
  onNotify: (msg: string, tone?: "default" | "error", detail?: string) => void;
}

export function RunHistoryView({ isActive = true, onOpenInStudio, onSendToVision, sendingToVision, onNotify }: RunHistoryViewProps) {
  const { locale, t } = useI18n();
  const queryClient = useQueryClient();
  const options = hubQueries.runs(150);
  const history = useQuery({ ...options, enabled: isActive });
  const runs = history.data ?? NO_RUNS;
  const loading = history.isFetching;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [confirmDeleteRun, setConfirmDeleteRun] = useState<RunDetail | null>(null);
  const [shareRun, setShareRun] = useState<RunDetail | null>(null);

  const queryError = history.error;
  useEffect(() => {
    if (isActive && queryError) {
      const notice = formatErrorNotice(queryError);
      onNotify(notice.message, "error", notice.detail);
    }
  }, [isActive, onNotify, queryError]);

  const rowMetaById = useMemo(() => {
    const map = new Map<
      string,
      {
        thumb: RunDetail["outputs"][number] | undefined;
        thumbSrc: string | null;
        compactSummary: string;
      }
    >();
    for (const run of runs) {
      const thumb = orderedRunOutputs(run.outputs).find((output) => isProductOutput(output) && outputImageUrl(output));
      map.set(run.summary.submissionId, {
        thumb,
        thumbSrc: thumb ? outputThumbUrl(thumb) : null,
        compactSummary: formatCompactParamsSummary(run.params),
      });
    }
    return map;
  }, [runs]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      return runs;
    }
    return runs.filter(
      (r) =>
        r.summary.title.toLowerCase().includes(q) ||
        r.summary.submissionId.toLowerCase().includes(q) ||
        r.positive.toLowerCase().includes(q) ||
        r.summary.workflowId.toLowerCase().includes(q) ||
        r.summary.instanceName.toLowerCase().includes(q) ||
        String(r.params?.seedUsed ?? "").includes(q) ||
        (r.params?.summary.checkpoint ?? "").toLowerCase().includes(q) ||
        (r.params?.summary.loras ?? []).some((l) => l.toLowerCase().includes(q)),
    );
  }, [query, runs]);

  const activeIndex = filtered.findIndex((r) => r.summary.submissionId === selectedId);
  const selectedRun = (activeIndex >= 0 ? filtered[activeIndex] : filtered[0]) ?? null;
  const selectedStateLabel = selectedRun ? RUN_STATE_LABEL[selectedRun.summary.state] : undefined;
  const previousRun = activeIndex >= 0 ? filtered[activeIndex + 1] ?? null : filtered[1] ?? null;

  const positiveDiff = useMemo(() => {
    if (!selectedRun || !previousRun) {
      return null;
    }
    return diffTagLists(previousRun.positive, selectedRun.positive);
  }, [previousRun, selectedRun]);

  const handleDelete = async (run: RunDetail) => {
    try {
      await workbenchApi.generation.deleteRun(run.summary.submissionId);
      await queryClient.cancelQueries({ queryKey: options.queryKey });
      queryClient.setQueryData(options.queryKey, (prev) =>
        prev?.filter((item) => item.summary.submissionId !== run.summary.submissionId),
      );
      onNotify(t("prompts.toast.runDeleted"));
    } catch (err) {
      const notice = formatErrorNotice(err);
      onNotify(notice.message, "error", notice.detail);
    }
  };

  return (
    <div className="flex flex-1 flex-col gap-4 min-h-0">
      <HubPageHeader icon={History} title={t("prompts.title")} tip={t("prompts.tip")} badge={<Badge className="tabular-mono">{runs.length}</Badge>}>
        <div className="w-56">
          <SearchInput value={query} onValueChange={setQuery} placeholder={t("prompts.searchPlaceholder")} />
        </div>
        <Button size="sm" variant="secondary" disabled={loading} onClick={() => void history.refetch()}>
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          {t("common.refresh")}
        </Button>
      </HubPageHeader>

      {runs.length === 0 && !loading ? (
        <Card className="border-dashed">
          <CardContent className="py-12 text-center text-xs text-[var(--fg-muted)]">
            {t("prompts.emptyRuns")}
          </CardContent>
        </Card>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-[300px_1fr] lg:grid-rows-[minmax(0,1fr)] gap-4 flex-1 min-h-0">
          <div className="space-y-1.5 overflow-y-auto pr-1 min-h-0 max-h-[42vh] lg:max-h-none">
            {filtered.map((run) => {
              const active = selectedRun?.summary.submissionId === run.summary.submissionId;
              const meta = rowMetaById.get(run.summary.submissionId);
              const thumb = meta?.thumb;
              const thumbSrc = meta?.thumbSrc ?? null;
              const compactSummary = meta?.compactSummary ?? "";
              return (
                <button
                  key={run.summary.submissionId}
                  type="button"
                  onClick={() => setSelectedId(run.summary.submissionId)}
                  className={cn(
                    "cv-auto-row flex w-full items-start gap-2.5 rounded-xl border p-2.5 text-left transition-colors cursor-pointer",
                    active
                      ? "border-[var(--geist-blue)]/50 bg-[var(--sidebar-active)]"
                      : "border-[var(--border-hairline)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]",
                  )}
                >
                  <div className="h-12 w-12 shrink-0 overflow-hidden rounded-lg bg-[var(--bg-stage)] border border-[var(--border-hairline)]">
                    {thumbSrc ? (
                      <SafeImage
                        src={thumbSrc}
                        alt={run.summary.title}
                        {...(thumb ? outputProtection(thumb, run.positive) : {})}
                        showBadge={false}
                        className="h-full w-full object-cover"
                      />
                    ) : null}
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="truncate text-xs font-semibold text-[var(--fg-primary)]">
                      {run.summary.title || t("prompts.unnamedRun")}
                    </div>
                    <div className="flex flex-wrap items-center gap-1 text-[10px] text-[var(--fg-muted)]">
                      <Badge variant={run.summary.instanceKind === "colab" ? "blue" : "default"}>
                        {run.summary.instanceKind === "colab" ? t("prompts.instanceCloud") : t("prompts.instanceLocal")}
                      </Badge>
                      {run.summary.state === "failed" ? <Badge variant="red">{t("run.state.failed")}</Badge> : null}
                      {run.summary.state === "running" ? <Badge variant="blue">{t("run.state.running")}</Badge> : null}
                      {run.summary.state === "interrupted" ? <Badge variant="amber">{t("run.state.interrupted")}</Badge> : null}
                      {run.summary.workflowId ? (
                        <span className="truncate font-mono">{run.summary.workflowId.replace(/\.json$/i, "")}</span>
                      ) : null}
                    </div>
                    {compactSummary ? (
                      <div className="truncate tabular-mono text-[10px] text-[var(--fg-secondary)]">
                        {compactSummary}
                      </div>
                    ) : null}
                  </div>
                </button>
              );
            })}
          </div>

          {selectedRun ? (
            <Card className="min-h-0 overflow-y-auto">
              <CardContent className="p-4 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-3">
                  <div>
                    <div className="text-sm font-semibold text-[var(--fg-primary)]">
                      {selectedRun.summary.title || t("prompts.unnamedRun")}
                    </div>
                    <div className="text-[11px] tabular-mono text-[var(--fg-muted)]">
                      {selectedRun.summary.instanceName} · {selectedStateLabel ? t(selectedStateLabel) : selectedRun.summary.state} · {formatTime(selectedRun.summary.updatedAt, locale)}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button size="sm" variant="secondary" onClick={() => setShareRun(selectedRun)}>
                      <Share2 className="h-3.5 w-3.5" />
                      {t("agent.shareButton")}
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      shape="pill"
                      onClick={() =>
                        onOpenInStudio({
                          title: selectedRun.summary.title || t("prompts.unnamedRun"),
                          positive: selectedRun.positive,
                          negative: selectedRun.negative,
                          workflowId: selectedRun.summary.workflowId,
                          overrides: selectedRun.params ? extractControlOverrides(selectedRun.params.overrides) : undefined,
                          inputAssets: selectedRun.params?.inputAssets,
                          seedUsed:
                            typeof selectedRun.params?.seedUsed === "number" ? selectedRun.params.seedUsed : undefined,
                          batchSize: selectedRun.params?.batchSize,
                          collectionId: selectedRun.params?.collectionId ?? null,
                          sceneId: selectedRun.params?.sceneId ?? null,
                        })
                      }
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      {t("prompts.openInStudio")}
                      <ArrowUpRight className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="sm" variant="destructive" onClick={() => setConfirmDeleteRun(selectedRun)}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>

                {selectedRun.outputs.length > 0 ? (
                  <RunOutputGallery key={selectedRun.summary.submissionId} outputs={selectedRun.outputs} prompt={selectedRun.positive}
                    onSendToVision={onSendToVision} sendingToVision={sendingToVision} />
                ) : null}

                <RunParamsCard
                  params={selectedRun.params}
                  submissionId={selectedRun.summary.submissionId}
                  state={selectedRun.summary.state}
                  instanceName={selectedRun.summary.instanceName}
                  onCopyText={(txt) => {
                    void copyText(txt);
                    onNotify(t("common.copied"));
                  }}
                />

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-[var(--fg-secondary)]">
                      {t("prompts.positiveLabel")}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        void copyText(selectedRun.positive);
                        onNotify(t("common.copied"));
                      }}
                    >
                      <Copy className="h-3 w-3" />
                      {t("common.copy")}
                    </Button>
                  </div>
                  <pre className="whitespace-pre-wrap break-words rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-3 text-xs font-mono text-[var(--fg-primary)]">
                    {selectedRun.positive || t("prompts.emptyValue")}
                  </pre>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-[var(--fg-secondary)]">
                      {t("prompts.negativeLabel")}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        void copyText(selectedRun.negative);
                        onNotify(t("common.copied"));
                      }}
                    >
                      <Copy className="h-3 w-3" />
                      {t("common.copy")}
                    </Button>
                  </div>
                  <pre className="whitespace-pre-wrap break-words rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-3 text-xs font-mono text-[var(--fg-secondary)]">
                    {selectedRun.negative || t("prompts.emptyValue")}
                  </pre>
                </div>

                {positiveDiff && (positiveDiff.added.length > 0 || positiveDiff.removed.length > 0) ? (
                  <div className="space-y-2 border-t border-[var(--border-hairline)] pt-3">
                    <div className="text-[11px] font-semibold text-[var(--fg-secondary)]">{t("prompts.diffTitle")}</div>
                    <div className="flex flex-wrap gap-1.5">
                      {positiveDiff.added.map((tag) => (
                        <Badge key={`add:${tag}`} variant="green" className="font-mono">
                          + {tag}
                        </Badge>
                      ))}
                      {positiveDiff.removed.map((tag) => (
                        <Badge key={`rem:${tag}`} variant="red" className="font-mono">
                          - {tag}
                        </Badge>
                      ))}
                    </div>
                  </div>
                ) : null}
              </CardContent>
            </Card>
          ) : null}
        </div>
      )}

      <ConfirmDialog
        open={confirmDeleteRun !== null}
        onOpenChange={(open) => !open && setConfirmDeleteRun(null)}
        title={t("prompts.delete.runTitle")}
        description={t("prompts.delete.desc", { label: confirmDeleteRun?.summary.title || t("prompts.unnamedRun") })}
        confirmLabel={t("common.delete")}
        onConfirm={() => {
          if (confirmDeleteRun) {
            void handleDelete(confirmDeleteRun);
          }
        }}
      />

      {shareRun ? (
        <ShareWithAgentDialog
          open={shareRun !== null}
          onOpenChange={(open) => !open && setShareRun(null)}
          resourceKind="run"
          resourceId={shareRun.summary.submissionId}
          resourceLabel={shareRun.summary.title || shareRun.summary.submissionId}
          onNotify={onNotify}
        />
      ) : null}
    </div>
  );
}
