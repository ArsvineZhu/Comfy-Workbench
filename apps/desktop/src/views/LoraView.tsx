import { useEffect, useMemo, useRef, useState } from "react";
import { ClipboardCheck, FolderOpen, FolderSync, Layers, Loader2, Plus, Rocket, Sparkles } from "lucide-react";
import { api, openLocalPath } from "@/api/client";
import type { ComfyInstance, GpuPreset, JobSnapshot, LoraItem, VisionComputeMode } from "@/api/types";
import { CreateLoraProjectDialog } from "@/components/CreateLoraProjectDialog";
import { LoraAuditDashboard } from "@/components/LoraAuditDashboard";
import { LoraCapacityBar } from "@/components/LoraCapacityBar";
import { LoraCaptionEditorDialog } from "@/components/LoraCaptionEditorDialog";
import { LoraColabPanel } from "@/components/LoraColabPanel";
import { LoraProjectToolbar } from "@/components/LoraProjectToolbar";
import { LoraQuickTagSettingsCard } from "@/components/LoraQuickTagSettingsCard";
import { type GalleryFilter, LoraRawGallery } from "@/components/LoraRawGallery";
import { LoraTagFilterBar } from "@/components/LoraTagFilterBar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { InfoTip } from "@/components/ui/tooltip";
import { useLoraProject } from "@/hooks/useLoraProject";
import { type MessageKey, useI18n } from "@/i18n";
import { cn, errorMessage } from "@/lib/utils";

type LoraSection = "samples" | "audit" | "train";

const LORA_SECTIONS: Array<{ id: LoraSection; labelKey: MessageKey }> = [
  { id: "samples", labelKey: "lora.section.samples" },
  { id: "audit", labelKey: "lora.section.audit" },
  { id: "train", labelKey: "lora.section.train" },
];

interface LoraViewProps {
  instances: ComfyInstance[];
  visionCompute: VisionComputeMode;
  defaultGpu: GpuPreset;
  activeJob: JobSnapshot | null;
  onStartJob: (job: JobSnapshot) => void;
  onOpenConsole: () => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

export function LoraView({
  instances,
  visionCompute,
  defaultGpu,
  activeJob,
  onStartJob,
  onOpenConsole,
  onNotify,
}: LoraViewProps) {
  const { t } = useI18n();
  const filesInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const [section, setSection] = useState<LoraSection>("samples");
  const [importGroup, setImportGroup] = useState("default");
  const [galleryFilter, setGalleryFilter] = useState<GalleryFilter>("all");
  const [inspectOrder, setInspectOrder] = useState<string[]>([]);
  const [createOpen, setCreateOpen] = useState(false);
  const [editingSha, setEditingSha] = useState<string | null>(null);

  const lora = useLoraProject({ editingPaused: editingSha !== null, onNotify });
  const { detail, selectedName, effectiveBusy, anyBusy, preset, targetSteps } = lora;

  useEffect(() => {
    folderInputRef.current?.setAttribute("webkitdirectory", "");
    folderInputRef.current?.setAttribute("directory", "");
  }, []);

  const colabInstances = instances.filter((i) => i.kind === "colab");
  const allItemShas = useMemo(() => new Set(detail?.items.map((i) => i.sha256) ?? []), [detail?.items]);
  const activeOrder = useMemo(() => {
    const kept = inspectOrder.filter((s) => allItemShas.has(s));
    return kept.length > 0 ? kept : (detail?.items.map((i) => i.sha256) ?? []);
  }, [inspectOrder, allItemShas, detail?.items]);
  const editingItem = detail?.items.find((i) => i.sha256 === editingSha) ?? null;
  const editingIndex = editingSha ? activeOrder.indexOf(editingSha) : -1;

  const navigateInspector = (delta: -1 | 1) => {
    if (editingIndex < 0) {
      return;
    }
    const targetSha = activeOrder[editingIndex + delta];
    if (targetSha) {
      setEditingSha(targetSha);
    }
  };

  const handleDeleteItems = async (targets: LoraItem[]) => {
    const removedSet = new Set(targets.map((item) => item.sha256));
    let nextSha: string | null = editingSha;
    if (editingSha && removedSet.has(editingSha)) {
      const curIdx = activeOrder.indexOf(editingSha);
      nextSha =
        activeOrder.slice(Math.max(0, curIdx + 1)).find((s) => !removedSet.has(s)) ??
        [...activeOrder.slice(0, Math.max(0, curIdx))].reverse().find((s) => !removedSet.has(s)) ??
        null;
    }
    await lora.deleteItems(targets, () => {
      setInspectOrder((prev) => prev.filter((sha) => !removedSet.has(sha)));
      if (editingSha && removedSet.has(editingSha)) {
        setEditingSha(nextSha);
      }
    });
  };

  const openDir = async (dirPath: string | undefined) => {
    if (!dirPath) return;
    try {
      await openLocalPath(dirPath);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <input
        ref={filesInputRef}
        type="file"
        multiple
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          void lora.batchImport(e.target.files, importGroup);
          e.target.value = "";
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          void lora.batchImport(e.target.files, importGroup);
          e.target.value = "";
        }}
      />

      <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)]/80 px-4">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="flex items-center gap-1.5 shrink-0">
            <h1 className="text-sm font-semibold tracking-tight">{t("lora.title")}</h1>
            <InfoTip text={t("lora.tip")} />
          </div>

          {lora.projects.length > 0 ? (
            <div className="w-40 shrink-0">
              <Select value={selectedName} onValueChange={(v) => void lora.selectProject(v)}>
                <SelectTrigger>
                  <SelectValue placeholder={t("lora.selectProject")} />
                </SelectTrigger>
                <SelectContent>
                  {lora.projects.map((p) => (
                    <SelectItem key={p.name} value={p.name}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}

          {detail ? (
            <div className="hidden xl:flex items-center gap-1 shrink-0">
              <Badge variant="blue">{detail.project.preset.toUpperCase()}</Badge>
              <Badge variant="outline">{t("lora.itemCount", { count: detail.items.length })}</Badge>
            </div>
          ) : null}

          {detail ? (
            <div className="inline-flex items-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-0.5 ml-1">
              {LORA_SECTIONS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSection(item.id)}
                  className={cn(
                    "rounded px-2.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
                    section === item.id
                      ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                      : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                  )}
                >
                  {t(item.labelKey)}
                </button>
              ))}
            </div>
          ) : null}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {detail ? (
            <>
              {(
                [
                  [t("lora.dir.raw"), detail.paths.rawDir],
                  [t("lora.dir.dataset"), detail.paths.datasetDir],
                  [t("lora.dir.output"), detail.paths.outputDir],
                ] as const
              ).map(([label, dir]) => (
                <Button key={label} size="sm" variant="outline" onClick={() => void openDir(dir)}>
                  <FolderOpen className="h-3 w-3" />
                  {label}
                </Button>
              ))}
            </>
          ) : null}
          <Button size="sm" variant="primary" onClick={() => setCreateOpen(true)}>
            <Plus className="h-3.5 w-3.5" />
            {t("lora.newProject")}
          </Button>
        </div>
      </header>

      {!detail ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <Card className="w-full max-w-md border-dashed">
            <CardContent className="flex flex-col items-center justify-center gap-3 py-12 text-center">
              <Layers className="h-7 w-7 text-[var(--fg-muted)]" strokeWidth={1.4} />
              <div className="text-xs font-medium text-[var(--fg-primary)]">{t("lora.emptyProjects")}</div>
              <Button size="sm" variant="primary" onClick={() => setCreateOpen(true)}>
                {t("lora.newProject")}
              </Button>
            </CardContent>
          </Card>
        </div>
      ) : (
        <div className="flex-1 min-h-0 overflow-y-auto p-4">
          {section === "samples" ? (
            <div className="mx-auto max-w-[1280px] space-y-3">
              <Card>
                <CardContent className="py-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={anyBusy}
                      onClick={() =>
                        void lora.run("tag", async () => {
                          const res = await api.tagLoraProject(selectedName, { visionCompute });
                          await lora.reloadDetailOnly(selectedName, false);
                          const backendTag = res.compute?.backend === "cloud" ? t("prompts.instanceCloud") : t("prompts.instanceLocal");
                          onNotify(t("lora.toast.tagged", { backend: backendTag, added: res.newlyTagged, cached: res.cachedHits }));
                        })
                      }
                    >
                      {effectiveBusy === "tag" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                      {t("lora.samples.tagIncremental")}
                    </Button>

                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={anyBusy}
                      onClick={() =>
                        void lora.run("prepare", async () => {
                          const res = await api.prepareLoraProject(selectedName);
                          await lora.reloadDetailOnly(selectedName, false);
                          void lora.loadReadiness(selectedName);
                          onNotify(t("lora.toast.prepared", { prepared: res.preparedCount, skipped: res.skippedExcluded }));
                        })
                      }
                    >
                      <Layers className="h-3.5 w-3.5" />
                      {t("lora.samples.prepare")}
                    </Button>

                    <Button
                      size="sm"
                      variant="outline"
                      disabled={anyBusy}
                      onClick={() =>
                        void lora.run("sync", async () => {
                          const res = await api.syncLoraRaw(selectedName);
                          await lora.reloadDetailOnly(selectedName, false);
                          void lora.loadReadiness(selectedName);
                          onNotify(t("lora.toast.syncedRaw", { count: res.count }));
                        })
                      }
                    >
                      <FolderSync className="h-3.5 w-3.5" />
                      {t("lora.samples.scanDisk")}
                    </Button>
                  </div>

                  <div className="flex items-center gap-2 text-[11px] text-[var(--fg-secondary)]">
                    <span>{t("lora.samples.hint")}</span>
                    <Button size="sm" variant="ghost" onClick={() => setSection("train")}>
                      <Rocket className="h-3.5 w-3.5" />
                      {t("lora.samples.goTrain")}
                    </Button>
                  </div>
                </CardContent>
              </Card>

              <LoraTagFilterBar
                generalThreshold={detail.project.generalThreshold ?? 0.26}
                extraBlacklist={detail.project.extraBlacklist ?? []}
                keepTags={detail.project.keepTags ?? []}
                busy={anyBusy}
                onUpdateConfig={lora.patchConfig}
              />

              <LoraQuickTagSettingsCard
                quickTagGroups={detail.project.quickTagGroups ?? null}
                busy={anyBusy}
                onSaveQuickTagGroups={(next) => lora.patchConfig({ quickTagGroups: next })}
              />

              <LoraRawGallery
                items={detail.items}
                filter={galleryFilter}
                importGroup={importGroup}
                busy={anyBusy}
                onFilterChange={setGalleryFilter}
                onChangeImportGroup={setImportGroup}
                onPickFiles={() => filesInputRef.current?.click()}
                onPickFolder={() => folderInputRef.current?.click()}
                onToggleExclude={(relPath, excluded) => void lora.toggleExclude(relPath, excluded)}
                onDeleteItems={handleDeleteItems}
                onBatchUpdateTags={lora.batchUpdateTags}
                onSelectItem={(item, visibleItems) => {
                  setInspectOrder(visibleItems.map((i) => i.sha256));
                  setEditingSha(item.sha256);
                }}
              />
            </div>
          ) : null}

          {section === "audit" ? (
            <div className="mx-auto max-w-[1280px] space-y-3">
              <Card>
                <CardContent className="py-2.5 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-[var(--fg-secondary)]">{t("lora.audit.hint")}</span>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={anyBusy}
                    onClick={() =>
                      void lora.run("audit", async () => {
                        await api.auditLoraProject(selectedName);
                        await lora.reloadDetailOnly(selectedName, false);
                        onNotify(t("lora.toast.audited"));
                      })
                    }
                  >
                    <ClipboardCheck className="h-3.5 w-3.5" />
                    {t("lora.audit.generate")}
                  </Button>
                </CardContent>
              </Card>

              <LoraAuditDashboard
                auditData={detail.auditData}
                auditReport={detail.auditReport}
                items={detail.items}
                onToggleExclude={(relPath, excluded) => void lora.toggleExclude(relPath, excluded, true)}
              />
            </div>
          ) : null}

          {section === "train" ? (
            <div className="mx-auto max-w-[1280px] grid gap-4 xl:grid-cols-[minmax(0,1fr)_330px] items-start">
              <LoraColabPanel
                preset={preset}
                targetSteps={targetSteps}
                gpu={defaultGpu}
                planSummary={detail.planSummary}
                colabInstances={colabInstances}
                readiness={lora.readiness}
                readinessLoading={lora.readinessLoading}
                activeJob={activeJob}
                onOpenConsole={onOpenConsole}
                onAutoTrain={(payload) =>
                  void lora.run("colab-auto-train", async () => {
                    const { job } = await api.startLoraAutoTrain(selectedName, payload);
                    onStartJob(job);
                  })
                }
                onAttachTrain={(sess) =>
                  void lora.run("colab-attach", async () => {
                    const { job } = await api.attachLoraTrain(selectedName, { session: sess });
                    onStartJob(job);
                  })
                }
                onRefreshReadiness={() => void lora.loadReadiness(selectedName)}
                onTriggerAction={(action, payload) =>
                  void lora.run(`colab-${action}`, async () => {
                    const { job } = await api.loraColabAction(selectedName, action, payload);
                    onStartJob(job);
                  })
                }
              />

              <div className="space-y-4">
                <LoraProjectToolbar
                  project={detail.project}
                  baseModels={lora.baseModels}
                  preset={preset}
                  targetSteps={targetSteps}
                  busyAction={effectiveBusy}
                  onPresetChange={lora.setPreset}
                  onTargetStepsChange={lora.setTargetSteps}
                  onPlan={() =>
                    void lora.run("plan", async () => {
                      if (targetSteps !== detail.project.targetSteps) {
                        await api.updateLoraConfig(selectedName, { targetSteps });
                      }
                      const { plan } = await api.planLoraProject(selectedName, { preset, targetSteps });
                      await lora.reloadDetailOnly(selectedName, true);
                      onNotify(t("lora.toast.planned", { steps: plan.totalSteps }));
                    })
                  }
                  onPatchConfig={(patch) => void lora.patchConfig(patch)}
                />

                <LoraCapacityBar
                  project={detail.project}
                  activePreset={preset}
                  busy={anyBusy}
                  onUpdateConfig={lora.patchConfig}
                />
              </div>
            </div>
          ) : null}
        </div>
      )}

      <CreateLoraProjectDialog open={createOpen} onOpenChange={setCreateOpen} baseModels={lora.baseModels} onCreate={lora.createProject} />

      <LoraCaptionEditorDialog
        open={editingItem !== null}
        item={editingItem}
        itemIndex={editingIndex}
        totalCount={activeOrder.length}
        busy={anyBusy}
        quickTagGroups={detail?.project.quickTagGroups ?? null}
        onOpenChange={(open) => !open && setEditingSha(null)}
        onNavigate={navigateInspector}
        onSaveCaption={lora.saveCaption}
        onSaveMasks={lora.saveMasks}
        onSaveQuickTagGroups={(next) => lora.patchConfig({ quickTagGroups: next })}
        onToggleExclude={(relPath, excluded) => lora.toggleExclude(relPath, excluded, true)}
        onDeleteItem={(target) => handleDeleteItems([target])}
        onAddToBlacklist={lora.addToBlacklist}
      />
    </div>
  );
}
