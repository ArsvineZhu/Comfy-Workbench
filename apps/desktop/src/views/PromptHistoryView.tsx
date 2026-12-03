import { useEffect, useMemo, useRef, useState } from "react";
import { Archive, BookmarkPlus, Loader2, Plus, RefreshCw, Save, Search, Send, Trash2 } from "lucide-react";
import { api, resolveBackendUrl } from "@/api/client";
import type { ArchivedRun, ComfyInstance, PromptWork, TagSearchHit } from "@/api/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input, Textarea } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { InfoTip } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import { splitTags } from "@/lib/tags";
import { cn, errorMessage, formatTime } from "@/lib/utils";

interface PromptHistoryViewProps {
  instances: ComfyInstance[];
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

function computeTokenDiff(current: string, previous: string): { added: string[]; removed: string[] } {
  const curSet = new Set(splitTags(current));
  const prevSet = new Set(splitTags(previous));
  return {
    added: Array.from(curSet).filter((tag) => !prevSet.has(tag)),
    removed: Array.from(prevSet).filter((tag) => !curSet.has(tag)),
  };
}

export function PromptHistoryView({ instances, onNotify }: PromptHistoryViewProps) {
  const { t } = useI18n();
  const [subTab, setSubTab] = useState<"runs" | "works">("runs");
  const [works, setWorks] = useState<PromptWork[]>([]);
  const [runs, setRuns] = useState<ArchivedRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [selectedWorkId, setSelectedWorkId] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<{ kind: "run" | "work"; id: string; label: string } | null>(null);

  const onlineInstances = useMemo(() => instances.filter((i) => i.online && i.url), [instances]);
  const [targetUrl, setTargetUrl] = useState("");

  const [draftTitle, setDraftTitle] = useState("");
  const [draftPositive, setDraftPositive] = useState("");
  const [draftNegative, setDraftNegative] = useState("");
  const [draftNotes, setDraftNotes] = useState("");
  const [saving, setSaving] = useState(false);

  const [tagSearchQuery, setTagSearchQuery] = useState("");
  const [tagHits, setTagHits] = useState<TagSearchHit[]>([]);
  const searchTimer = useRef<number | null>(null);
  const searchSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      if (searchTimer.current !== null) {
        window.clearTimeout(searchTimer.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!targetUrl || !onlineInstances.some((i) => i.url === targetUrl)) {
      const preferred = onlineInstances.find((i) => i.kind === "colab") ?? onlineInstances[0];
      setTargetUrl(preferred?.url ?? "");
    }
  }, [onlineInstances, targetUrl]);

  const selectWork = (work: PromptWork) => {
    setSelectedWorkId(work.id);
    setDraftTitle(work.title);
    setDraftPositive(work.positive);
    setDraftNegative(work.negative);
    setDraftNotes(work.notes);
  };

  const loadAll = async () => {
    try {
      const [{ works: wList }, { runs: rList }] = await Promise.all([api.listWorks(), api.listRuns()]);
      setWorks(wList);
      setRuns(rList);
      if (rList[0] && (!selectedRunId || !rList.some((r) => r.submissionId === selectedRunId))) {
        setSelectedRunId(rList[0].submissionId);
      }
      if (wList[0] && !selectedWorkId) {
        selectWork(wList[0]);
      }
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  const createNewWork = () => {
    setSelectedWorkId(null);
    setDraftTitle(t("prompts.unnamedWork"));
    setDraftPositive("");
    setDraftNegative("");
    setDraftNotes("");
    setSubTab("works");
  };

  const handleSync = async () => {
    const inst = onlineInstances.find((i) => i.url === targetUrl) ?? onlineInstances[0];
    setSyncing(true);
    try {
      const res = await api.syncPromptHub(
        inst ? { instanceUrl: inst.url, instanceKind: inst.kind, instanceName: inst.name } : {},
      );
      await loadAll();
      onNotify(t("prompts.toast.synced", { works: res.syncedWorks, runs: res.syncedRuns, images: res.cachedImages }));
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setSyncing(false);
    }
  };

  const handleSaveWork = async () => {
    setSaving(true);
    try {
      const { work } = await api.saveWork({
        id: selectedWorkId ?? undefined,
        title: draftTitle.trim() || t("prompts.unnamedWork"),
        positive: draftPositive,
        negative: draftNegative,
        notes: draftNotes,
        linkedAssets: [],
      });
      await loadAll();
      selectWork(work);
      onNotify(t("prompts.toast.workSaved"));
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setSaving(false);
    }
  };

  const handlePush = async (positive: string, negative: string, title: string) => {
    if (!targetUrl) {
      onNotify(t("prompts.toast.noOnlinePush"), "error");
      return;
    }
    try {
      const res = await api.pushPrompt({ instanceUrl: targetUrl, positive, negative, title, mode: "new" });
      if (!res.ok) {
        onNotify(res.detail || t("prompts.toast.pushFailed"), "error");
        return;
      }
      onNotify(t("prompts.toast.pushed"));
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  const handleArchiveRunAsWork = async (run: ArchivedRun) => {
    try {
      const { work } = await api.saveWork({
        title: run.title || t("prompts.archivedWorkDefaultTitle"),
        positive: run.positive,
        negative: run.negative,
        notes: t("prompts.fromRunNote", { instance: run.instanceName, id: run.submissionId }),
        linkedAssets: [],
      });
      await loadAll();
      selectWork(work);
      setSubTab("works");
      onNotify(t("prompts.toast.archivedAsWork"));
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  const performConfirmedDelete = async (target: { kind: "run" | "work"; id: string }) => {
    try {
      if (target.kind === "run") {
        await api.deleteRun(target.id);
        setSelectedRunId(null);
        await loadAll();
        onNotify(t("prompts.toast.runDeleted"));
      } else {
        await api.deleteWork(target.id);
        if (selectedWorkId === target.id) {
          setSelectedWorkId(null);
        }
        await loadAll();
        onNotify(t("prompts.toast.workDeleted"));
      }
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  const handleTagSearchChange = (q: string) => {
    setTagSearchQuery(q);
    if (searchTimer.current !== null) {
      window.clearTimeout(searchTimer.current);
      searchTimer.current = null;
    }
    const seq = ++searchSeqRef.current;
    if (!q.trim()) {
      setTagHits([]);
      return;
    }
    searchTimer.current = window.setTimeout(async () => {
      try {
        const res = await api.searchTags(q.trim(), 24);
        if (seq === searchSeqRef.current) {
          setTagHits(res.items);
        }
      } catch {
        if (seq === searchSeqRef.current) {
          setTagHits([]);
        }
      }
    }, 180);
  };

  const selectedRunIndex = runs.findIndex((r) => r.submissionId === selectedRunId);
  const selectedRun = selectedRunIndex >= 0 ? runs[selectedRunIndex] ?? null : null;
  const previousRun = selectedRunIndex >= 0 ? runs[selectedRunIndex + 1] ?? null : null;

  const posDiff = useMemo(
    () => (selectedRun && previousRun ? computeTokenDiff(selectedRun.positive, previousRun.positive) : null),
    [selectedRun, previousRun],
  );

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)]/80 px-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex items-center gap-1.5 shrink-0">
            <h1 className="text-sm font-semibold tracking-tight">{t("prompts.title")}</h1>
            <InfoTip text={t("prompts.tip")} />
          </div>

          <div className="inline-flex items-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-0.5">
            <button
              type="button"
              onClick={() => setSubTab("runs")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded px-2.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
                subTab === "runs"
                  ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                  : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
              )}
            >
              <Archive className="h-3 w-3" />
              {t("prompts.tab.runs", { count: runs.length })}
            </button>
            <button
              type="button"
              onClick={() => setSubTab("works")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded px-2.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
                subTab === "works"
                  ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                  : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
              )}
            >
              <BookmarkPlus className="h-3 w-3" />
              {t("prompts.tab.works", { count: works.length })}
            </button>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {onlineInstances.length > 0 ? (
            <div className="w-44">
              <Select value={targetUrl} onValueChange={setTargetUrl}>
                <SelectTrigger>
                  <SelectValue placeholder={t("prompts.selectInstance")} />
                </SelectTrigger>
                <SelectContent>
                  {onlineInstances.map((inst) => (
                    <SelectItem key={inst.url} value={inst.url}>
                      {inst.name} ({inst.kind === "colab" ? t("prompts.instanceCloud") : t("prompts.instanceLocal")})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : (
            <Badge variant="outline">{t("prompts.noOnlineInstance")}</Badge>
          )}

          <Button size="sm" variant="primary" disabled={syncing || onlineInstances.length === 0} onClick={handleSync}>
            {syncing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            {t("prompts.sync")}
          </Button>
          <Button size="sm" variant="secondary" onClick={createNewWork}>
            <Plus className="h-3.5 w-3.5" />
            {t("prompts.newWork")}
          </Button>
        </div>
      </header>

      {subTab === "runs" ? (
        runs.length === 0 ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <Card className="w-full max-w-md border-dashed">
              <CardContent className="py-10 text-center text-xs text-[var(--fg-muted)]">
                {t("prompts.emptyRuns")}
              </CardContent>
            </Card>
          </div>
        ) : (
          <div className="flex-1 min-h-0 grid lg:grid-cols-[276px_minmax(0,1fr)] overflow-hidden">
            <aside className="overflow-y-auto border-r border-[var(--border-hairline)] bg-[var(--bg-sidebar)]/40 p-2 space-y-1">
              {runs.map((run) => {
                const active = run.submissionId === selectedRun?.submissionId;
                return (
                  <button
                    key={run.submissionId}
                    type="button"
                    onClick={() => setSelectedRunId(run.submissionId)}
                    className={cn(
                      "w-full rounded-md border p-2.5 text-left transition-colors cursor-pointer space-y-1.5",
                      active
                        ? "border-[var(--geist-blue)] bg-[var(--geist-blue-soft)]"
                        : "border-transparent hover:border-[var(--border-hairline)] hover:bg-[var(--bg-elevated)]",
                    )}
                  >
                    <div className="truncate text-xs font-medium text-[var(--fg-primary)]">
                      {run.title || run.workflowId || t("prompts.unnamedRun")}
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      <Badge variant={run.instanceKind === "colab" ? "blue" : "default"}>
                        {run.instanceKind === "colab" ? t("prompts.instanceCloud") : t("prompts.instanceLocal")}
                      </Badge>
                      {run.state ? (
                        <Badge variant={run.state === "succeeded" ? "green" : run.state === "failed" ? "red" : "outline"}>
                          {run.state}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="tabular-mono text-[10px] text-[var(--fg-muted)]">{formatTime(run.createdAt)}</div>
                  </button>
                );
              })}
            </aside>

            <section className="overflow-y-auto p-4">
              {selectedRun ? (
                <div className="mx-auto max-w-[820px]">
                  <Card>
                    <CardHeader className="py-2.5 border-b border-[var(--border-hairline)] flex-wrap gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <CardTitle className="truncate">{selectedRun.title || t("prompts.unnamedRun")}</CardTitle>
                        <Badge variant="outline">{selectedRun.instanceName}</Badge>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button size="sm" variant="secondary" onClick={() => void handleArchiveRunAsWork(selectedRun)}>
                          <BookmarkPlus className="h-3.5 w-3.5" />
                          {t("prompts.saveAsWork")}
                        </Button>
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={!targetUrl}
                          onClick={() => void handlePush(selectedRun.positive, selectedRun.negative, selectedRun.title)}
                        >
                          <Send className="h-3.5 w-3.5" />
                          {t("prompts.pushToComfy")}
                        </Button>
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          onClick={() =>
                            setConfirmDelete({
                              kind: "run",
                              id: selectedRun.submissionId,
                              label: selectedRun.title || selectedRun.submissionId,
                            })
                          }
                          aria-label={t("prompts.delete.runTitle")}
                        >
                          <Trash2 className="h-3.5 w-3.5 text-[var(--geist-red)]" />
                        </Button>
                      </div>
                    </CardHeader>

                    <CardContent className="pt-3 space-y-3">
                      {selectedRun.outputs.some((o) => o.localImageUrl) ? (
                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                          {selectedRun.outputs
                            .filter((o) => o.localImageUrl)
                            .map((out, idx) => (
                              <div
                                key={`${out.filename}-${idx}`}
                                className="overflow-hidden rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)]"
                              >
                                <img
                                  src={resolveBackendUrl(out.localImageUrl ?? "")}
                                  alt={out.filename}
                                  className="h-44 w-full object-contain"
                                />
                              </div>
                            ))}
                        </div>
                      ) : null}

                      <div className="grid gap-3 md:grid-cols-2">
                        <div className="space-y-1">
                          <span className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("prompts.positiveLabel")}</span>
                          <div className="max-h-40 overflow-y-auto rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5 text-xs leading-relaxed whitespace-pre-wrap">
                            {selectedRun.positive || t("prompts.emptyValue")}
                          </div>
                        </div>
                        <div className="space-y-1">
                          <span className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("prompts.negativeLabel")}</span>
                          <div className="max-h-40 overflow-y-auto rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5 text-xs leading-relaxed whitespace-pre-wrap">
                            {selectedRun.negative || t("prompts.emptyValue")}
                          </div>
                        </div>
                      </div>

                      {posDiff && (posDiff.added.length > 0 || posDiff.removed.length > 0) ? (
                        <div className="space-y-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5">
                          <div className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("prompts.diffTitle")}</div>
                          <div className="flex flex-wrap gap-1.5">
                            {posDiff.added.map((token) => (
                              <Badge key={`add-${token}`} variant="green">
                                + {token}
                              </Badge>
                            ))}
                            {posDiff.removed.map((token) => (
                              <Badge key={`del-${token}`} variant="red">
                                - {token}
                              </Badge>
                            ))}
                          </div>
                        </div>
                      ) : null}
                    </CardContent>
                  </Card>
                </div>
              ) : null}
            </section>
          </div>
        )
      ) : (
        <div className="flex-1 min-h-0 grid lg:grid-cols-[276px_minmax(0,1fr)] overflow-hidden">
          <aside className="overflow-y-auto border-r border-[var(--border-hairline)] bg-[var(--bg-sidebar)]/40 p-2 space-y-1">
            {works.length === 0 ? (
              <div className="py-8 text-center text-xs text-[var(--fg-muted)]">{t("prompts.emptyWorks")}</div>
            ) : (
              works.map((work) => (
                <button
                  key={work.id}
                  type="button"
                  onClick={() => selectWork(work)}
                  className={cn(
                    "w-full rounded-md border p-2.5 text-left transition-colors cursor-pointer space-y-1",
                    work.id === selectedWorkId
                      ? "border-[var(--geist-blue)] bg-[var(--geist-blue-soft)]"
                      : "border-transparent hover:border-[var(--border-hairline)] hover:bg-[var(--bg-elevated)]",
                  )}
                >
                  <div className="truncate text-xs font-medium text-[var(--fg-primary)]">
                    {work.title || t("prompts.unnamedWork")}
                  </div>
                  <div className="tabular-mono text-[10px] text-[var(--fg-muted)]">{formatTime(work.updatedAt)}</div>
                </button>
              ))
            )}
          </aside>

          <section className="overflow-y-auto p-4">
            <div className="mx-auto max-w-[820px]">
              <Card>
                <CardHeader className="py-2.5 border-b border-[var(--border-hairline)]">
                  <CardTitle>{selectedWorkId ? t("prompts.editWork") : t("prompts.createWork")}</CardTitle>
                  <div className="flex items-center gap-1.5">
                    <Button size="sm" variant="primary" disabled={saving} onClick={handleSaveWork}>
                      <Save className="h-3.5 w-3.5" />
                      {t("common.save")}
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!targetUrl}
                      onClick={() => void handlePush(draftPositive, draftNegative, draftTitle)}
                    >
                      <Send className="h-3.5 w-3.5" />
                      {t("prompts.pushButton")}
                    </Button>
                    {selectedWorkId ? (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={t("prompts.delete.workTitle")}
                        onClick={() =>
                          setConfirmDelete({ kind: "work", id: selectedWorkId, label: draftTitle || selectedWorkId })
                        }
                      >
                        <Trash2 className="h-3.5 w-3.5 text-[var(--geist-red)]" />
                      </Button>
                    ) : null}
                  </div>
                </CardHeader>

                <CardContent className="pt-3 space-y-3">
                  <div className="space-y-1">
                    <label className="text-[11px] text-[var(--fg-secondary)]">{t("prompts.field.title")}</label>
                    <Input
                      value={draftTitle}
                      onChange={(e) => setDraftTitle(e.target.value)}
                      placeholder={t("prompts.field.titlePlaceholder")}
                      className="max-w-sm"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-[var(--fg-secondary)]">{t("prompts.positiveLabel")}</label>
                    <Textarea
                      rows={4}
                      value={draftPositive}
                      onChange={(e) => setDraftPositive(e.target.value)}
                      placeholder={t("prompts.field.positivePlaceholder")}
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-[var(--fg-secondary)]">{t("prompts.negativeLabel")}</label>
                    <Textarea
                      rows={3}
                      value={draftNegative}
                      onChange={(e) => setDraftNegative(e.target.value)}
                      placeholder={t("prompts.field.negativePlaceholder")}
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-[var(--fg-secondary)]">{t("prompts.field.notes")}</label>
                    <Textarea
                      rows={2}
                      value={draftNotes}
                      onChange={(e) => setDraftNotes(e.target.value)}
                      placeholder={t("prompts.field.notesPlaceholder")}
                    />
                  </div>

                  <div className="space-y-2 border-t border-[var(--border-hairline)] pt-3">
                    <div className="relative max-w-md">
                      <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[var(--fg-muted)]" />
                      <Input
                        value={tagSearchQuery}
                        onChange={(e) => handleTagSearchChange(e.target.value)}
                        placeholder={t("prompts.searchPlaceholder")}
                        className="pl-8"
                      />
                    </div>
                    {tagHits.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5 max-h-36 overflow-y-auto">
                        {tagHits.map((hit) => (
                          <button
                            key={hit.tag}
                            type="button"
                            onClick={() => {
                              const cleaned = hit.tag.replaceAll("_", " ");
                              setDraftPositive((prev) => (prev.trim() ? `${prev.trim()}, ${cleaned}` : cleaned));
                            }}
                            className="inline-flex items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2 py-0.5 text-[11px] hover:border-[var(--geist-blue)] cursor-pointer"
                          >
                            <span className="font-medium">{hit.tag}</span>
                            {hit.chinese ? <span className="text-[var(--fg-muted)]">{hit.chinese}</span> : null}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </CardContent>
              </Card>
            </div>
          </section>
        </div>
      )}

      <ConfirmDialog
        open={confirmDelete !== null}
        onOpenChange={(open) => !open && setConfirmDelete(null)}
        title={confirmDelete?.kind === "run" ? t("prompts.delete.runTitle") : t("prompts.delete.workTitle")}
        description={confirmDelete ? t("prompts.delete.desc", { label: confirmDelete.label }) : ""}
        confirmLabel={t("common.delete")}
        variant="destructive"
        onConfirm={() => {
          if (confirmDelete) {
            void performConfirmedDelete(confirmDelete);
          }
        }}
      />
    </div>
  );
}
