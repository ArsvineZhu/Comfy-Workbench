import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { LoraProjectItemDto } from "@comfy-workbench/protocol";
import { ClipboardCheck, FolderOpen, Layers, Loader2, Plus, Rocket, ScanSearch, Share2, Sparkles } from "lucide-react";
import { hubKeys, hubQueries } from "@/api/hubQueries";
import { type GpuPreset, isJobActiveStatus, type JobSnapshot, type JobSummary, type VisionComputeMode } from "@/api/system";
import { CreateLoraProjectDialog } from "@/components/CreateLoraProjectDialog";
import { LoraAuditDashboard } from "@/components/LoraAuditDashboard";
import { LoraCapacityBar } from "@/components/LoraCapacityBar";
import { LoraCaptionEditorDialog } from "@/components/LoraCaptionEditorDialog";
import { LoraColabPanel } from "@/components/LoraColabPanel";
import { LoraColorCalibrationPanel } from "@/components/LoraColorCalibrationPanel";
import { LoraProjectToolbar } from "@/components/LoraProjectToolbar";
import { LoraProposalsBanner } from "@/components/LoraProposalsBanner";
import { LoraQuickTagEditor } from "@/components/LoraQuickTagEditor";
import { type GalleryFilter, LoraRawGallery } from "@/components/LoraRawGallery";
import { LoraTagFilterBar } from "@/components/LoraTagFilterBar";
import { ShareWithAgentDialog } from "@/components/ShareWithAgentDialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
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
  onStartJob: (job: JobSummary) => void;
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
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const refreshedScan = useRef<string | null>(null);
  const filesInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const [section, setSection] = useState<LoraSection>("samples");
  const [importGroup, setImportGroup] = useState("default");
  const [galleryFilter, setGalleryFilter] = useState<GalleryFilter>("all");
  const [inspectOrder, setInspectOrder] = useState<string[]>([]);
  const [createOpen, setCreateOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [editingSha, setEditingSha] = useState<string | null>(null);

  const trainingOpen = section === "train";
  const trainingActive = isActive && trainingOpen;
  const compute = useQuery({
    ...hubQueries.computeStatus(),
    enabled: trainingActive,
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
  const taggingProject = activeJob?.kind === "loraTag" && isJobActiveStatus(activeJob.status);
  const scanningWatermarks = activeJob?.kind === "loraWatermarkScan" && isJobActiveStatus(activeJob.status);

  useEffect(() => {
    if (activeJob?.kind !== "loraWatermarkScan" || isJobActiveStatus(activeJob.status) || refreshedScan.current === activeJob.id) return;
    refreshedScan.current = activeJob.id;
    void queryClient.invalidateQueries({ queryKey: hubKeys.loraProjectPrefix });
    void queryClient.invalidateQueries({ queryKey: hubKeys.watermarksPrefix });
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

  const quickTagGroups = detail?.config.quickTagGroups ?? null;

  const navigateInspector = (delta: -1 | 1) => {
    if (editingIndex < 0) {
      return;
    }
    const targetSha = activeOrder[editingIndex + delta];
    if (targetSha) {
      setEditingSha(targetSha);
    }
  };

  const handleDeleteItems = async (targets: LoraProjectItemDto[]) => {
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
          const picked = Array.from(e.target.files ?? []);
          e.target.value = "";
          void lora.batchImport(picked, importGroup);
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          const picked = Array.from(e.target.files ?? []);
          e.target.value = "";
          void lora.batchImport(picked, importGroup);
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
            <Badge variant="blue">{detail.summary.preset.toUpperCase()}</Badge>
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
        {detail ? (
          <Button size="sm" variant="outline" onClick={() => setShareOpen(true)}>
            <Share2 className="h-3.5 w-3.5" />
            {t("agent.shareButton")}
          </Button>
        ) : null}
        {detail && canOpenLocalPath() ? (
          <Button
            size="sm"
            variant="outline"
            disabled={!detail.paths.datasetDir}
            title={detail.paths.datasetDir ?? t("lora.dir.datasetPending")}
            onClick={() => void openDir(detail.paths.datasetDir)}
          >
            <FolderOpen className="h-3 w-3" />
            {t("lora.dir.dataset")}
          </Button>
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
              <LoraProposalsBanner
                projectName={detail.summary.name}
                items={detail.items}
                onNotify={onNotify}
              />

              <Card>
                <CardContent className="py-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={anyBusy || taggingProject || detail.items.length === 0}
                      onClick={() => void lora.tagProject(visionCompute)}
                    >
                      {effectiveBusy === "tag" || taggingProject ? (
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
                  key={`filter:${detail.summary.name}`}
                  generalThreshold={detail.config.generalThreshold}
                  extraBlacklist={detail.config.extraBlacklist}
                  keepTags={detail.config.keepTags}
                  busy={anyBusy}
                  onUpdateConfig={lora.patchConfig}
                />

                <LoraQuickTagEditor
                  key={`quick:${detail.summary.name}`}
                  groups={quickTagGroups}
                  busy={anyBusy}
                  onSave={(next) => lora.patchConfig({ quickTagGroups: next })}
                />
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
                onToggleExclude={(sha256, excluded) => void lora.toggleExclude(sha256, excluded)}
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
                auditData={detail.auditData ?? null}
                items={detail.items}
                onToggleExclude={(sha256, excluded, label) => void lora.toggleExclude(sha256, excluded, label, true)}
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
                planSummary={detail.planSummary ?? null}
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
                  project={detail.summary}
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
                  footer={(
                    <LoraCapacityBar
                      config={detail.config}
                      activePreset={preset}
                      busy={anyBusy}
                      onUpdateConfig={(patch) => void lora.patchConfig(patch)}
                    />
                  )}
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
        onToggleExclude={(sha256, excluded, label) => lora.toggleExclude(sha256, excluded, label, true)}
        onDeleteItem={(target) => handleDeleteItems([target])}
        onAddToBlacklist={lora.addToBlacklist}
        onNotify={onNotify}
      />

      {detail ? (
        <ShareWithAgentDialog
          open={shareOpen}
          onOpenChange={setShareOpen}
          resourceKind="loraProject"
          resourceId={detail.summary.name}
          resourceLabel={detail.summary.name}
          onNotify={onNotify}
        />
      ) : null}
    </div>
  );
}
