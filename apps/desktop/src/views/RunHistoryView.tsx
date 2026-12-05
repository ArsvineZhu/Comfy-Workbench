import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowUpRight, Copy, History, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import { type ArchivedRun, type ControlValue, historyApi } from "@/api/history";
import { formatErrorNotice, resolveBackendUrl } from "@/api/http";
import { RunParamsCard, formatCompactParamsSummary } from "@/components/RunParamsCard";
import { SafeImage } from "@/components/SafeImage";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { SearchInput } from "@/components/ui/search-input";
import { InfoTip } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import { nsfwCheckForAsset } from "@/lib/nsfw";
import { copyText } from "@/lib/platform";
import { diffTagLists } from "@/lib/tagNormalize";
import { cn, formatTime } from "@/lib/utils";

interface RunHistoryViewProps {
  isActive?: boolean;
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

export function RunHistoryView({ isActive = true, onOpenInStudio, onNotify }: RunHistoryViewProps) {
  const { locale, t } = useI18n();
  const [runs, setRuns] = useState<ArchivedRun[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [confirmDeleteRun, setConfirmDeleteRun] = useState<ArchivedRun | null>(null);

  const loadRuns = useCallback(async () => {
    setLoading(true);
    try {
      const res = await historyApi.listRuns(150);
      setRuns(res.runs);
      setSelectedId((prev) => {
        if (prev && res.runs.some((r) => r.submissionId === prev)) {
          return prev;
        }
        return res.runs[0]?.submissionId ?? null;
      });
    } catch (err) {
      const notice = formatErrorNotice(err);
      onNotify(notice.message, "error", notice.detail);
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    if (isActive) {
      void loadRuns();
    }
  }, [isActive, loadRuns]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      return runs;
    }
    return runs.filter(
      (r) =>
        r.title.toLowerCase().includes(q) ||
        r.submissionId.toLowerCase().includes(q) ||
        r.positive.toLowerCase().includes(q) ||
        r.workflowId.toLowerCase().includes(q) ||
        r.instanceName.toLowerCase().includes(q) ||
        String(r.params?.seedUsed ?? "").includes(q) ||
        (r.params?.summary?.checkpoint ?? "").toLowerCase().includes(q) ||
        (r.params?.summary?.loras ?? []).some((l) => l.toLowerCase().includes(q)),
    );
  }, [query, runs]);

  const activeIndex = filtered.findIndex((r) => r.submissionId === selectedId);
  const selectedRun = (activeIndex >= 0 ? filtered[activeIndex] : filtered[0]) ?? null;
  const previousRun = activeIndex >= 0 ? filtered[activeIndex + 1] ?? null : filtered[1] ?? null;

  const positiveDiff = useMemo(() => {
    if (!selectedRun || !previousRun) {
      return null;
    }
    return diffTagLists(previousRun.positive, selectedRun.positive);
  }, [previousRun, selectedRun]);

  const handleDelete = async (run: ArchivedRun) => {
    try {
      await historyApi.deleteRun(run.submissionId);
      setRuns((prev) => prev.filter((item) => item.submissionId !== run.submissionId));
      onNotify(t("prompts.toast.runDeleted"));
    } catch (err) {
      const notice = formatErrorNotice(err);
      onNotify(notice.message, "error", notice.detail);
    }
  };

  return (
    <div className="flex flex-1 flex-col min-h-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2">
          <History className="h-4 w-4 text-[var(--geist-blue)]" />
          <h1 className="text-sm font-semibold tracking-tight">{t("prompts.title")}</h1>
          <InfoTip text={t("prompts.tip")} />
          <Badge className="tabular-mono">{runs.length}</Badge>
        </div>
        <div className="flex items-center gap-2">
          <div className="w-56">
            <SearchInput value={query} onValueChange={setQuery} placeholder={t("prompts.searchPlaceholder")} />
          </div>
          <Button size="sm" variant="secondary" disabled={loading} onClick={() => void loadRuns()}>
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
            {t("common.refresh")}
          </Button>
        </div>
      </div>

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
              const active = selectedRun?.submissionId === run.submissionId;
              const thumb = run.outputs[0];
              const thumbSrc = thumb?.localSha256
                ? resolveBackendUrl(`/api/assets/${encodeURIComponent(thumb.localSha256)}/thumb?w=160`)
                : thumb?.localImageUrl
                  ? resolveBackendUrl(thumb.localImageUrl)
                  : null;
              const thumbCheck = thumb?.localSha256 ? nsfwCheckForAsset(thumb.localSha256, run.positive) : undefined;
              return (
                <button
                  key={run.submissionId}
                  type="button"
                  onClick={() => setSelectedId(run.submissionId)}
                  className={cn(
                    "flex w-full items-start gap-2.5 rounded-xl border p-2.5 text-left transition-colors cursor-pointer",
                    active
                      ? "border-[var(--geist-blue)]/50 bg-[var(--sidebar-active)]"
                      : "border-[var(--border-hairline)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]",
                  )}
                >
                  <div className="h-12 w-12 shrink-0 overflow-hidden rounded-lg bg-[var(--bg-stage)] border border-[var(--border-hairline)]">
                    {thumbSrc ? (
                      <SafeImage
                        src={thumbSrc}
                        alt={run.title}
                        nsfwKey={thumbCheck?.id}
                        check={thumbCheck}
                        knownVerdict={thumb?.nsfw ?? null}
                        promptHint={run.positive}
                        showBadge={false}
                        className="h-full w-full object-cover"
                      />
                    ) : null}
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="truncate text-xs font-semibold text-[var(--fg-primary)]">
                      {run.title || t("prompts.unnamedRun")}
                    </div>
                    <div className="flex flex-wrap items-center gap-1 text-[10px] text-[var(--fg-muted)]">
                      <Badge variant={run.instanceKind === "colab" ? "blue" : "default"}>
                        {run.instanceKind === "colab" ? t("prompts.instanceCloud") : t("prompts.instanceLocal")}
                      </Badge>
                      {run.state === "failed" ? <Badge variant="red">{t("run.state.failed")}</Badge> : null}
                      {run.state === "running" ? <Badge variant="blue">{t("run.state.running")}</Badge> : null}
                      {run.state === "interrupted" ? <Badge variant="amber">{t("run.state.interrupted")}</Badge> : null}
                      {run.workflowId ? (
                        <span className="truncate font-mono">{run.workflowId.replace(/\.json$/i, "")}</span>
                      ) : null}
                    </div>
                    {formatCompactParamsSummary(run.params) ? (
                      <div className="truncate tabular-mono text-[10px] text-[var(--fg-secondary)]">
                        {formatCompactParamsSummary(run.params)}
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
                      {selectedRun.title || t("prompts.unnamedRun")}
                    </div>
                    <div className="text-[11px] tabular-mono text-[var(--fg-muted)]">
                      {selectedRun.instanceName} · {selectedRun.state} · {formatTime(selectedRun.updatedAt, locale)}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="primary"
                      shape="pill"
                      onClick={() =>
                        onOpenInStudio({
                          title: selectedRun.title || t("prompts.unnamedRun"),
                          positive: selectedRun.positive,
                          negative: selectedRun.negative,
                          workflowId: selectedRun.workflowId,
                          overrides: selectedRun.params?.overrides,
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
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                    {selectedRun.outputs.map((out, idx) => {
                      const imgUrl = out.localImageUrl
                        ? resolveBackendUrl(out.localImageUrl)
                        : out.localSha256
                          ? resolveBackendUrl(`/api/assets/${encodeURIComponent(out.localSha256)}/image`)
                          : null;
                      const outCheck = out.localSha256
                        ? nsfwCheckForAsset(out.localSha256, selectedRun.positive)
                        : undefined;
                      return (
                        <div
                          key={`${out.filename}:${idx}`}
                          className="surface-stage aspect-square overflow-hidden rounded-xl border border-[var(--border-hairline)] flex items-center justify-center"
                        >
                          {imgUrl ? (
                            <SafeImage
                              src={imgUrl}
                              alt={out.filename}
                              nsfwKey={outCheck?.id}
                              check={outCheck}
                              knownVerdict={out.nsfw ?? null}
                              promptHint={selectedRun.positive}
                              allowReveal
                              className="h-full w-full object-contain"
                            />
                          ) : (
                            <span className="text-[10px] text-white/50">{out.filename}</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : null}

                <RunParamsCard
                  params={selectedRun.params}
                  submissionId={selectedRun.submissionId}
                  state={selectedRun.state}
                  instanceName={selectedRun.instanceName}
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
        description={t("prompts.delete.desc", { label: confirmDeleteRun?.title || t("prompts.unnamedRun") })}
        confirmLabel={t("common.delete")}
        onConfirm={() => {
          if (confirmDeleteRun) {
            void handleDelete(confirmDeleteRun);
          }
        }}
      />
    </div>
  );
}
