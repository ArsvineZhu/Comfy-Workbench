import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ClipboardCheck, FolderOpen, FolderSync, Layers, Loader2, Plus, Rocket, ScanSearch, Sparkles, Tags } from "lucide-react";
import { hubQueries } from "@/api/hubQueries";
import type { LoraItem } from "@/api/lora";
import type { GpuPreset, JobSnapshot, VisionComputeMode } from "@/api/system";
import { CreateLoraProjectDialog } from "@/components/CreateLoraProjectDialog";
import { LoraAuditDashboard } from "@/components/LoraAuditDashboard";
import { LoraCapacityBar } from "@/components/LoraCapacityBar";
import { LoraCaptionEditorDialog } from "@/components/LoraCaptionEditorDialog";
import { LoraColabPanel } from "@/components/LoraColabPanel";
import { LoraColorCalibrationPanel } from "@/components/LoraColorCalibrationPanel";
import { LoraProjectToolbar } from "@/components/LoraProjectToolbar";
import { LoraQuickTagEditor, resolveProjectQuickTagGroups } from "@/components/LoraQuickTagEditor";
import { type GalleryFilter, LoraRawGallery } from "@/components/LoraRawGallery";
import { LoraTagFilterBar } from "@/components/LoraTagFilterBar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useLoraProject } from "@/hooks/useLoraProject";
import { type MessageKey, useI18n } from "@/i18n";
import { canOpenLocalPath, openLocalPath } from "@/lib/platform";
import { errorMessage } from "@/lib/utils";
import { HubPageHeader } from "./HubPageHeader";

type LoraSection = "samples" | "audit" | "calibration" | "train";

const LORA_SECTIONS: Array<{ id: LoraSection; labelKey: MessageKey }> = [
  { id: "samples", labelKey: "lora.section.samples" },
  { id: "audit", labelKey: "lora.section.audit" },
  { id: "calibration", labelKey: "lora.section.calibration" },
  { id: "train", labelKey: "lora.section.train" },
];

interface LoraViewProps {
  isActive?: boolean;
  visionCompute: VisionComputeMode;
  defaultGpu: GpuPreset;
  activeJob: JobSnapshot | null;
  onStartJob: (job: JobSnapshot) => void;
  onOpenConsole: () => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

export function LoraView({
  isActive = true,
  visionCompute,
  defaultGpu,
  activeJob,
  onStartJob,
  onOpenConsole,
  onNotify,
}: LoraViewProps) {
  const { locale, t } = useI18n();
  const queryClient = useQueryClient();
  const refreshedScan = useRef<string | null>(null);
  const filesInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const [section, setSection] = useState<LoraSection>("samples");
  const [importGroup, setImportGroup] = useState("default");
  const [galleryFilter, setGalleryFilter] = useState<GalleryFilter>("all");
  const [inspectOrder, setInspectOrder] = useState<string[]>([]);
  const [createOpen, setCreateOpen] = useState(false);
  const [editingSha, setEditingSha] = useState<string | null>(null);

  const trainingOpen = section === "train";
  const trainingActive = isActive && trainingOpen;
  const compute = useQuery({
    ...hubQueries.computeStatus(),
    enabled: trainingActive,
    refetchInterval: trainingActive ? 15_000 : false,
  });
  const lora = useLoraProject({
    active: isActive,
    trainingOpen,
    baseModelsNeeded: createOpen || trainingOpen,
    editingPaused: editingSha !== null,
    onStartJob,
    onNotify,
  });
  const { detail, selectedName, effectiveBusy, anyBusy, preset, targetSteps } = lora;
  const scanningWatermarks = activeJob?.kind === "lora-watermark-scan" && activeJob.status === "running";

  useEffect(() => {
    if (activeJob?.kind !== "lora-watermark-scan" || activeJob.status === "running" || refreshedScan.current === activeJob.id) return;
    refreshedScan.current = activeJob.id;
    void queryClient.invalidateQueries({ queryKey: ["lora", "project"] });
    void queryClient.invalidateQueries({ queryKey: ["vision", "watermarks"] });
  }, [activeJob, queryClient]);

  useEffect(() => {
    folderInputRef.current?.setAttribute("webkitdirectory", "");
    folderInputRef.current?.setAttribute("directory", "");
  }, []);

  const colabInstances = (compute.data?.instances ?? []).filter((i) => i.kind === "colab");
  const allItemShas = useMemo(() => new Set(detail?.items.map((i) => i.sha256) ?? []), [detail?.items]);
  const activeOrder = useMemo(() => {
    const kept = inspectOrder.filter((s) => allItemShas.has(s));
    return kept.length > 0 ? kept : (detail?.items.map((i) => i.sha256) ?? []);
  }, [inspectOrder, allItemShas, detail?.items]);
  const editingItem = detail?.items.find((i) => i.sha256 === editingSha) ?? null;
  const editingIndex = editingSha ? activeOrder.indexOf(editingSha) : -1;

  const quickTagGroups = detail?.project.quickTagGroups ?? null;
  const effectiveQuickGroups = useMemo(
    () => resolveProjectQuickTagGroups(quickTagGroups, locale),
    [quickTagGroups, locale],
  );
  const totalQuickTags = useMemo(
    () => effectiveQuickGroups.reduce((acc, group) => acc + group.tags.length, 0),
    [effectiveQuickGroups],
  );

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
    if (!dirPath || !canOpenLocalPath()) {
      return;
    }
    try {
      await openLocalPath(dirPath);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  return (
    <div className="flex flex-1 flex-col gap-4 min-h-0 overflow-hidden">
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

      <HubPageHeader icon={Sparkles} title={t("lora.title")} tip={t("lora.tip")} context={(
        <>
        {lora.projects.length > 0 ? (
          <div className="w-36 shrink-0 xl:w-40">
            <Select value={selectedName} onValueChange={lora.selectProject}>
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
          <SegmentedControl
            size="sm"
            variant="toolbar"
            aria-label={t("lora.section.label")}
            value={section}
            onValueChange={setSection}
            options={LORA_SECTIONS.map((item) => ({ value: item.id, label: t(item.labelKey) }))}
          />
        ) : null}
        </>
      )}>
        {detail && canOpenLocalPath() ? (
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
      </HubPageHeader>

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
            <div className="mx-auto max-w-[1440px] space-y-4 pb-8">
              <Card>
                <CardContent className="py-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={anyBusy}
                      onClick={() => void lora.tagProject(visionCompute)}
                    >
                      {effectiveBusy === "tag" ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="h-3.5 w-3.5" />
                      )}
                      {t("lora.samples.tagIncremental")}
                    </Button>

                    <Button size="sm" variant="secondary" disabled={anyBusy} onClick={() => void lora.prepareProject()}>
                      <Layers className="h-3.5 w-3.5" />
                      {t("lora.samples.prepare")}
                    </Button>

                    <Button size="sm" variant="outline" disabled={anyBusy || scanningWatermarks || detail.items.length === 0}
                      onClick={() => void lora.scanWatermarks()}>
                      {scanningWatermarks ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ScanSearch className="h-3.5 w-3.5" />}
                      {t(scanningWatermarks ? "lora.mask.scanningProject" : "lora.mask.scanProject")}
                    </Button>

                    <Button size="sm" variant="outline" disabled={anyBusy} onClick={() => void lora.syncRaw()}>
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

              <div className="grid gap-4 lg:grid-cols-2 items-start">
                <LoraTagFilterBar
                  generalThreshold={detail.project.generalThreshold ?? 0.26}
                  extraBlacklist={detail.project.extraBlacklist ?? []}
                  keepTags={detail.project.keepTags ?? []}
                  busy={anyBusy}
                  onUpdateConfig={lora.patchConfig}
                />

                <Card>
                  <CardHeader className="py-2.5 border-b border-[var(--border-hairline)] flex-wrap gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <Tags className="h-3.5 w-3.5 text-[var(--fg-secondary)] shrink-0" />
                      <CardTitle>{t("lora.quickTags.title")}</CardTitle>
                    </div>
                    <span className="tabular-mono text-[11px] text-[var(--fg-muted)]">
                      {t("lora.quickTags.summaryBadge", {
                        groups: effectiveQuickGroups.length,
                        tags: totalQuickTags,
                      })}
                    </span>
                  </CardHeader>
                  <CardContent className="pt-3">
                    <LoraQuickTagEditor
                      groups={quickTagGroups}
                      busy={anyBusy}
                      compact
                      onSave={(next) => lora.patchConfig({ quickTagGroups: next })}
                    />
                  </CardContent>
                </Card>
              </div>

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
            <div className="mx-auto max-w-[1440px] space-y-4 pb-8">
              <Card>
                <CardContent className="py-2.5 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-[var(--fg-secondary)]">{t("lora.audit.hint")}</span>
                  <Button size="sm" variant="primary" disabled={anyBusy} onClick={() => void lora.auditProject()}>
                    <ClipboardCheck className="h-3.5 w-3.5" />
                    {t("lora.audit.generate")}
                  </Button>
                </CardContent>
              </Card>

              <LoraAuditDashboard
                auditData={detail.auditData}
                items={detail.items}
                onToggleExclude={(relPath, excluded) => void lora.toggleExclude(relPath, excluded, true)}
              />
            </div>
          ) : null}

          {section === "calibration" ? (
            <div className="mx-auto max-w-[1440px] pb-8">
              <LoraColorCalibrationPanel
                projectName={selectedName}
                calibration={detail.calibration}
                items={detail.items}
                busy={anyBusy}
                calibrating={effectiveBusy === "calibration"}
                onRunCalibration={lora.runCalibration}
                onOverrideItem={lora.overrideCalibration}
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
                onAutoTrain={(payload) => void lora.startAutoTrain(payload)}
                onAttachTrain={(sess) => void lora.attachTrain(sess)}
                onRefreshReadiness={() => void lora.loadReadiness(selectedName)}
                onTriggerAction={(action, payload) => void lora.triggerColabAction(action, payload)}
              />

              <div className="space-y-4">
                <LoraProjectToolbar
                  project={detail.project}
                  baseModels={lora.baseModels}
                  preset={preset}
                  targetSteps={targetSteps}
                  busyAction={effectiveBusy}
                  onPresetChange={(next) => {
                    lora.setPreset(next);
                    void lora.patchConfig({ preset: next });
                  }}
                  onTargetStepsChange={lora.setTargetSteps}
                  onPlan={() => void lora.planProject()}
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

      <CreateLoraProjectDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        baseModels={lora.baseModels}
        onCreate={lora.createProject}
      />

      <LoraCaptionEditorDialog
        open={editingItem !== null}
        item={editingItem}
        itemIndex={editingIndex}
        totalCount={activeOrder.length}
        busy={anyBusy}
        quickTagGroups={quickTagGroups}
        onOpenChange={(open) => !open && setEditingSha(null)}
        onNavigate={navigateInspector}
        onSaveCaption={lora.saveCaption}
        onSaveMasks={lora.saveMasks}
        onSaveQuickTagGroups={(next) => lora.patchConfig({ quickTagGroups: next })}
        onToggleExclude={(relPath, excluded) => lora.toggleExclude(relPath, excluded, true)}
        onDeleteItem={(target) => handleDeleteItems([target])}
        onAddToBlacklist={lora.addToBlacklist}
        onNotify={onNotify}
      />
    </div>
  );
}
