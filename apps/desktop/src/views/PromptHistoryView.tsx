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
    added: Array.from(curSet).filter((t) => !prevSet.has(t)),
    removed: Array.from(prevSet).filter((t) => !curSet.has(t)),
  };
}

export function PromptHistoryView({ instances, onNotify }: PromptHistoryViewProps) {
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
    setDraftTitle("未命名作品");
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
      onNotify(`已同步 ${res.syncedWorks} 份作品，${res.syncedRuns} 条运行，缓存 ${res.cachedImages} 张图片`);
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
        title: draftTitle.trim() || "未命名作品",
        positive: draftPositive,
        negative: draftNegative,
        notes: draftNotes,
        linkedAssets: [],
      });
      await loadAll();
      selectWork(work);
      onNotify("作品已保存");
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setSaving(false);
    }
  };

  const handlePush = async (positive: string, negative: string, title: string) => {
    if (!targetUrl) {
      onNotify("没有在线的 ComfyUI 实例", "error");
      return;
    }
    try {
      const res = await api.pushPrompt({ instanceUrl: targetUrl, positive, negative, title, mode: "new" });
      if (!res.ok) {
        onNotify(res.detail || "推送失败", "error");
        return;
      }
      onNotify("已推送到 PromptIDE");
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  const handleArchiveRunAsWork = async (run: ArchivedRun) => {
    try {
      const { work } = await api.saveWork({
        title: run.title || "运行归档作品",
        positive: run.positive,
        negative: run.negative,
        notes: `来自 ${run.instanceName} (${run.submissionId})`,
        linkedAssets: [],
      });
      await loadAll();
      selectWork(work);
      setSubTab("works");
      onNotify("已保存为本地作品");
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
        onNotify("运行归档已删除");
      } else {
        await api.deleteWork(target.id);
        if (selectedWorkId === target.id) {
          setSelectedWorkId(null);
        }
        await loadAll();
        onNotify("作品已删除");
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
            <h1 className="text-sm font-semibold tracking-tight">提示词与历史</h1>
            <InfoTip text="跨实例归档 PromptIDE 生成记录、离线缓存出图，并将提示词作品推送至在线 ComfyUI。" />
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
              运行历史 ({runs.length})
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
              本地作品 ({works.length})
            </button>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {onlineInstances.length > 0 ? (
            <div className="w-44">
              <Select value={targetUrl} onValueChange={setTargetUrl}>
                <SelectTrigger>
                  <SelectValue placeholder="选择在线实例" />
                </SelectTrigger>
                <SelectContent>
                  {onlineInstances.map((inst) => (
                    <SelectItem key={inst.url} value={inst.url}>
                      {inst.name} ({inst.kind === "colab" ? "云端" : "本机"})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : (
            <Badge variant="outline">无在线实例</Badge>
          )}

          <Button size="sm" variant="primary" disabled={syncing || onlineInstances.length === 0} onClick={handleSync}>
            {syncing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            同步记录
          </Button>
          <Button size="sm" variant="secondary" onClick={createNewWork}>
            <Plus className="h-3.5 w-3.5" />
            新建作品
          </Button>
        </div>
      </header>

      {subTab === "runs" ? (
        runs.length === 0 ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <Card className="w-full max-w-md border-dashed">
              <CardContent className="py-10 text-center text-xs text-[var(--fg-muted)]">
                尚无归档运行记录，连接 ComfyUI 后点击右上角「同步记录」即可保存出图与提示词对照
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
                      {run.title || run.workflowId || "未命名运行"}
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      <Badge variant={run.instanceKind === "colab" ? "blue" : "default"}>
                        {run.instanceKind === "colab" ? "云端" : "本机"}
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
                        <CardTitle className="truncate">{selectedRun.title || "未命名运行"}</CardTitle>
                        <Badge variant="outline">{selectedRun.instanceName}</Badge>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button size="sm" variant="secondary" onClick={() => void handleArchiveRunAsWork(selectedRun)}>
                          <BookmarkPlus className="h-3.5 w-3.5" />
                          存为作品
                        </Button>
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={!targetUrl}
                          onClick={() => void handlePush(selectedRun.positive, selectedRun.negative, selectedRun.title)}
                        >
                          <Send className="h-3.5 w-3.5" />
                          推送到 ComfyUI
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
                          aria-label="删除运行记录"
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
                          <span className="text-[11px] font-medium text-[var(--fg-secondary)]">正向提示词</span>
                          <div className="max-h-40 overflow-y-auto rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5 text-xs leading-relaxed whitespace-pre-wrap">
                            {selectedRun.positive || "空"}
                          </div>
                        </div>
                        <div className="space-y-1">
                          <span className="text-[11px] font-medium text-[var(--fg-secondary)]">负向提示词</span>
                          <div className="max-h-40 overflow-y-auto rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5 text-xs leading-relaxed whitespace-pre-wrap">
                            {selectedRun.negative || "空"}
                          </div>
                        </div>
                      </div>

                      {posDiff && (posDiff.added.length > 0 || posDiff.removed.length > 0) ? (
                        <div className="space-y-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5">
                          <div className="text-[11px] font-medium text-[var(--fg-secondary)]">相比上一次运行变化</div>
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
              <div className="py-8 text-center text-xs text-[var(--fg-muted)]">暂无保存的作品</div>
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
                  <div className="truncate text-xs font-medium text-[var(--fg-primary)]">{work.title || "未命名作品"}</div>
                  <div className="tabular-mono text-[10px] text-[var(--fg-muted)]">{formatTime(work.updatedAt)}</div>
                </button>
              ))
            )}
          </aside>

          <section className="overflow-y-auto p-4">
            <div className="mx-auto max-w-[820px]">
              <Card>
                <CardHeader className="py-2.5 border-b border-[var(--border-hairline)]">
                  <CardTitle>{selectedWorkId ? "编辑作品" : "创建新作品"}</CardTitle>
                  <div className="flex items-center gap-1.5">
                    <Button size="sm" variant="primary" disabled={saving} onClick={handleSaveWork}>
                      <Save className="h-3.5 w-3.5" />
                      保存
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!targetUrl}
                      onClick={() => void handlePush(draftPositive, draftNegative, draftTitle)}
                    >
                      <Send className="h-3.5 w-3.5" />
                      推送
                    </Button>
                    {selectedWorkId ? (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label="删除作品"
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
                    <label className="text-[11px] text-[var(--fg-secondary)]">标题</label>
                    <Input
                      value={draftTitle}
                      onChange={(e) => setDraftTitle(e.target.value)}
                      placeholder="作品名称"
                      className="max-w-sm"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-[var(--fg-secondary)]">正向提示词</label>
                    <Textarea
                      rows={4}
                      value={draftPositive}
                      onChange={(e) => setDraftPositive(e.target.value)}
                      placeholder="描述画面主体、构图与光影"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-[var(--fg-secondary)]">负向提示词</label>
                    <Textarea
                      rows={3}
                      value={draftNegative}
                      onChange={(e) => setDraftNegative(e.target.value)}
                      placeholder="要排除的画面元素"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-[var(--fg-secondary)]">备注</label>
                    <Textarea
                      rows={2}
                      value={draftNotes}
                      onChange={(e) => setDraftNotes(e.target.value)}
                      placeholder="记录采样器或参数备注"
                    />
                  </div>

                  <div className="space-y-2 border-t border-[var(--border-hairline)] pt-3">
                    <div className="relative max-w-md">
                      <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[var(--fg-muted)]" />
                      <Input
                        value={tagSearchQuery}
                        onChange={(e) => handleTagSearchChange(e.target.value)}
                        placeholder="检索中英文标签并点击追加到正向提示词"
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
        title={confirmDelete?.kind === "run" ? "确认删除运行记录？" : "确认删除本地作品？"}
        description={
          confirmDelete
            ? `将从本地数据库永久删除「${confirmDelete.label}」，该操作无法撤销。`
            : ""
        }
        confirmLabel="确认删除"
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
