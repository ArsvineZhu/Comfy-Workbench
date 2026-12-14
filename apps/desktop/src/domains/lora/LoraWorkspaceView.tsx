import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type {
  ColorCalibrationReport,
  DatasetAuditReport,
  JobOutputLine,
  JobView,
  LoraColabSyncOutput,
  LoraPreparedDatasetView,
  LoraProjectSummary,
  RemoteExecOutput,
  TrainingPlanView,
} from "@comfy-workbench/protocol";
import { Layers, Plus, RefreshCw, Sparkles } from "lucide-react";
import { subscribeEvents } from "../../infra/ipc";
import { useI18n } from "../../infra/i18n";
import { useOpMutation, useOpQuery } from "../../infra/query";
import { Badge, Button, Card, SegmentedControl, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui";
import { LoraAuditSection, LoraCalibrationSection } from "./LoraAuditAndCalibrationPanel";
import { LoraCaptionModal } from "./LoraCaptionModal";
import { LoraDatasetGallery } from "./LoraDatasetGallery";
import { LoraProjectHeader } from "./LoraProjectHeader";
import { LoraProposalsBanner } from "./LoraProposalsBanner";
import { LoraTrainAndColabPanel } from "./LoraTrainAndColabPanel";
import { type LoraSectionTab, type LoraToast, blobToBase64, formatLoraError, isProposalIntercept, tx } from "./loraTypes";
import "@/styles/domains/lora.css";

const EMPTY_PROJECTS: readonly LoraProjectSummary[] = [];

interface LoraCaptionEditorState {
  readonly editingSha: string | null;
  readonly order: readonly string[];
}

interface LoraProjectArtifactsState {
  readonly projectName: string;
  readonly auditReport: DatasetAuditReport | null;
  readonly calibrationReport: ColorCalibrationReport | null;
  readonly preparedView: LoraPreparedDatasetView | null;
  readonly planView: TrainingPlanView | null;
  readonly syncOutput: LoraColabSyncOutput | null;
  readonly fetchOutput: RemoteExecOutput | null;
}

interface LoraJobMonitorState {
  readonly activeJob: JobView | null;
  readonly lines: readonly JobOutputLine[];
}

function emptyProjectArtifacts(projectName: string): LoraProjectArtifactsState {
  return {
    projectName,
    auditReport: null,
    calibrationReport: null,
    preparedView: null,
    planView: null,
    syncOutput: null,
    fetchOutput: null,
  };
}

export function LoraWorkspaceView(): React.JSX.Element {
  const { locale, t } = useI18n();
  const queryClient = useQueryClient();
  const fileUploadRef = useRef<HTMLInputElement | null>(null);
  const toastSeqRef = useRef(0);

  const [section, setSection] = useState<LoraSectionTab>("samples");
  const [preferredProject, setPreferredProject] = useState<string>("");
  const [createOpen, setCreateOpen] = useState(false);
  const [captionEditor, setCaptionEditor] = useState<LoraCaptionEditorState>({
    editingSha: null,
    order: [],
  });
  const [projectArtifacts, setProjectArtifacts] = useState<LoraProjectArtifactsState>(() =>
    emptyProjectArtifacts(""),
  );
  const [jobMonitor, setJobMonitor] = useState<LoraJobMonitorState>({
    activeJob: null,
    lines: [],
  });
  const [toast, setToast] = useState<LoraToast | null>(null);

  const pushToast = useCallback((message: string, tone: "default" | "error" = "default", traceId?: string) => {
    toastSeqRef.current += 1;
    setToast({ id: toastSeqRef.current, message, tone, traceId });
  }, []);

  const reportError = useCallback(
    (err: unknown) => {
      const formatted = formatLoraError(err);
      pushToast(formatted.message, "error", formatted.traceId);
    },
    [pushToast],
  );

  const invalidateLoraQueries = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["lora"] });
    void queryClient.invalidateQueries({ queryKey: ["proposal"] });
  }, [queryClient]);

  useEffect(() => {
    return subscribeEvents((ev) => {
      if (
        ev.domains.includes("lora") || ev.domains.includes("training") ||
        ev.domains.includes("proposal") || ev.resource?.kind === "loraProject" ||
        ev.event.kind === "proposalUpdated"
      ) {
        invalidateLoraQueries();
      }
      if (ev.event.kind === "jobUpdated") {
        const incoming = ev.event.job;
        setJobMonitor((prev) =>
          (prev.activeJob && prev.activeJob.id === incoming.id) || incoming.resource?.kind === "loraProject"
            ? { ...prev, activeJob: incoming }
            : prev,
        );
        invalidateLoraQueries();
      } else if (ev.event.kind === "jobOutput") {
        const line = ev.event.output;
        setJobMonitor((prev) =>
          prev.activeJob && prev.activeJob.id === line.jobId
            ? { ...prev, lines: [...prev.lines.slice(-199), line] }
            : prev,
        );
      } else if (ev.event.kind === "jobPrompt") {
        const { jobId, prompt } = ev.event;
        setJobMonitor((prev) =>
          prev.activeJob && prev.activeJob.id === jobId
            ? { ...prev, activeJob: { ...prev.activeJob, status: "waitingInput", pendingPrompt: prompt } }
            : prev,
        );
      }
    });
  }, [invalidateLoraQueries]);

  const projectsListQuery = useOpQuery("lora.projects.list", {});
  const baseModelsQuery = useOpQuery("lora.baseModels", {});
  const proposalsQuery = useOpQuery("proposal.list", { status: "open" });

  const projects = projectsListQuery.data ?? EMPTY_PROJECTS;
  const activeProjectName = useMemo(
    () => (preferredProject && projects.some((p) => p.name === preferredProject) ? preferredProject : projects[0]?.name ?? ""),
    [preferredProject, projects],
  );

  const currentArtifacts =
    projectArtifacts.projectName === activeProjectName
      ? projectArtifacts
      : emptyProjectArtifacts(activeProjectName);

  const patchArtifacts = (patch: Partial<Omit<LoraProjectArtifactsState, "projectName">>) => {
    setProjectArtifacts((prev) => ({
      ...(prev.projectName === activeProjectName ? prev : emptyProjectArtifacts(activeProjectName)),
      ...patch,
    }));
  };

  const detailQuery = useOpQuery("lora.projects.get", { projectName: activeProjectName }, { enabled: Boolean(activeProjectName) });
  const readinessQuery = useOpQuery("lora.colab.readiness", { projectName: activeProjectName }, { enabled: Boolean(activeProjectName) && section === "train" });

  const createProjectMut = useOpMutation("lora.projects.create");
  const updateConfigMut = useOpMutation("lora.projects.updateConfig");
  const deleteProjectMut = useOpMutation("lora.projects.delete");
  const uploadAssetMut = useOpMutation("assets.upload");
  const importAssetsMut = useOpMutation("assets.import");
  const batchUpsertMut = useOpMutation("lora.items.batchUpsert");
  const updateItemMut = useOpMutation("lora.items.update");
  const batchTagMut = useOpMutation("lora.items.batchTag");
  const deleteItemsMut = useOpMutation("lora.items.delete");
  const autoTagMut = useOpMutation("lora.tag");
  const wmScanMut = useOpMutation("lora.watermarkScan");
  const auditMut = useOpMutation("lora.audit");
  const calibrateMut = useOpMutation("lora.calibrate");
  const calOverrideMut = useOpMutation("lora.calibrationOverride");
  const prepareMut = useOpMutation("lora.prepare");
  const planMut = useOpMutation("lora.plan");
  const colabTrainMut = useOpMutation("lora.colab.train");
  const colabSyncMut = useOpMutation("lora.colab.sync");
  const colabFetchMut = useOpMutation("lora.colab.fetchModels");
  const proposalMergeMut = useOpMutation("proposal.merge");
  const proposalCloseMut = useOpMutation("proposal.close");
  const jobApproveMut = useOpMutation("job.approve");
  const jobRejectMut = useOpMutation("job.reject");
  const jobInputMut = useOpMutation("job.input");
  const jobCancelMut = useOpMutation("job.cancel");

  const anyBusy =
    createProjectMut.isPending || updateConfigMut.isPending || deleteProjectMut.isPending ||
    uploadAssetMut.isPending || importAssetsMut.isPending || batchUpsertMut.isPending ||
    updateItemMut.isPending || batchTagMut.isPending || deleteItemsMut.isPending ||
    autoTagMut.isPending || wmScanMut.isPending || auditMut.isPending ||
    calibrateMut.isPending || calOverrideMut.isPending || prepareMut.isPending ||
    planMut.isPending || colabTrainMut.isPending || colabSyncMut.isPending ||
    colabFetchMut.isPending || proposalMergeMut.isPending || proposalCloseMut.isPending;

  const detail = detailQuery.data;
  const items = detail?.items ?? [];
  const editingItem = items.find((i) => i.sha256 === captionEditor.editingSha) ?? null;
  const editingIdx = captionEditor.editingSha ? captionEditor.order.indexOf(captionEditor.editingSha) : -1;

  const handleOutcome = (res: unknown, okMessage: string) => {
    invalidateLoraQueries();
    if (isProposalIntercept(res) && res.proposal) {
      pushToast(`Staged proposal #${res.proposal.number}`);
    } else {
      pushToast(okMessage);
    }
  };

  const handleUploadSampleFiles = async (files: readonly File[]) => {
    if (!activeProjectName || files.length === 0) return;
    try {
      const seeds = [];
      for (const f of files) {
        const dataB64 = await blobToBase64(f);
        const uploaded = await uploadAssetMut.mutateAsync({ dataB64, sourceName: f.name, originKind: "lora" });
        seeds.push({ sha256: uploaded.summary.sha256, groupFolder: "default", excluded: false });
      }
      const res = await batchUpsertMut.mutateAsync({ projectName: activeProjectName, items: seeds });
      handleOutcome(res, `Added ${seeds.length} samples`);
    } catch (err) {
      reportError(err);
    }
  };

  const sectionTabs: readonly { value: LoraSectionTab; label: string }[] = [
    { value: "samples", label: t("lora.section.samples") },
    { value: "audit", label: t("lora.section.audit") },
    { value: "calibration", label: t("lora.section.calibration") },
    { value: "train", label: t("lora.section.train") },
  ];

  return (
    <div className="lora-workspace">
      <input
        ref={fileUploadRef}
        type="file"
        multiple
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const picked = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = "";
          if (picked.length > 0) void handleUploadSampleFiles(picked);
        }}
      />
      <header className="lora-topbar">
        <div className="lora-topbar__left">
          <Sparkles className="h-4 w-4 text-[var(--geist-blue)]" />
          <h1 className="lora-topbar__title">{t("lora.title")}</h1>
          {projects.length > 0 ? (
            <div className="w-48">
              <Select value={activeProjectName} onValueChange={setPreferredProject}>
                <SelectTrigger aria-label={t("lora.selectProject")}><SelectValue placeholder={t("lora.selectProject")} /></SelectTrigger>
                <SelectContent>
                  {projects.map((proj) => <SelectItem key={proj.name} value={proj.name}>{proj.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          {detail ? <Badge variant="outline">{t("lora.itemCount", { count: items.length })}</Badge> : null}
          {detail ? <SegmentedControl size="sm" value={section} onValueChange={setSection} options={sectionTabs} aria-label={t("lora.section.label")} /> : null}
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" disabled={anyBusy} onClick={invalidateLoraQueries}>
            <RefreshCw className="h-3.5 w-3.5" />
            <span>{t("common.refresh")}</span>
          </Button>
          <Button size="sm" variant="primary" disabled={anyBusy} onClick={() => setCreateOpen(true)}>
            <Plus className="h-3.5 w-3.5" />
            <span>{t("lora.newProject")}</span>
          </Button>
        </div>
      </header>
      {toast ? (
        <div className="lora-toast" data-tone={toast.tone} role="status">
          <span>{toast.message}{toast.traceId ? ` [trace: ${toast.traceId}]` : ""}</span>
          <Button size="sm" variant="ghost" onClick={() => setToast(null)}>{t("common.close")}</Button>
        </div>
      ) : null}
      <div className="lora-scroll">
        <div className="lora-container">
          <LoraProjectHeader
            detail={detail}
            baseModels={baseModelsQuery.data ?? []}
            plan={currentArtifacts.planView}
            createOpen={createOpen}
            busy={anyBusy}
            onCreateOpenChange={setCreateOpen}
            onCreateProject={async (input) => {
              try {
                const created = await createProjectMut.mutateAsync(input);
                setPreferredProject(created.summary.name);
                invalidateLoraQueries();
                pushToast(`Created project ${created.summary.name}`);
              } catch (err) {
                reportError(err);
              }
            }}
            onUpdateConfig={async (input) => {
              try {
                handleOutcome(await updateConfigMut.mutateAsync(input), "Saved LoRA project configuration");
              } catch (err) {
                reportError(err);
              }
            }}
            onDeleteProject={async (projectName) => {
              try {
                await deleteProjectMut.mutateAsync({ projectName });
                setPreferredProject("");
                invalidateLoraQueries();
                pushToast(`Deleted project ${projectName}`);
              } catch (err) {
                reportError(err);
              }
            }}
          />
          {!detail ? (
            <Card className="flex flex-col items-center justify-center gap-3 border-dashed p-12 text-center">
              <Layers className="h-8 w-8 text-[var(--fg-muted)]" />
              <div className="text-xs font-medium">{t("lora.emptyProjects")}</div>
              <Button size="sm" variant="primary" onClick={() => setCreateOpen(true)}>{t("lora.newProject")}</Button>
            </Card>
          ) : (
            <>
              <LoraProposalsBanner
                projectName={detail.summary.name}
                proposals={proposalsQuery.data ?? []}
                busy={anyBusy}
                onMergeProposal={async (id) => {
                  try {
                    await proposalMergeMut.mutateAsync({ id });
                    invalidateLoraQueries();
                    pushToast(t("agent.proposalApplied"));
                  } catch (err) {
                    reportError(err);
                  }
                }}
                onCloseProposal={async (id) => {
                  try {
                    await proposalCloseMut.mutateAsync({ id });
                    invalidateLoraQueries();
                    pushToast(t("agent.proposalDiscarded"));
                  } catch (err) {
                    reportError(err);
                  }
                }}
              />
              {section === "samples" ? (
                <LoraDatasetGallery
                  projectName={detail.summary.name}
                  items={items}
                  quickTagGroups={detail.config.quickTagGroups ?? []}
                  busy={anyBusy}
                  onTriggerFileUpload={() => fileUploadRef.current?.click()}
                  onImportPathsToProject={async (paths, groupFolder) => {
                    try {
                      const imported = await importAssetsMut.mutateAsync(paths.length === 1 ? { path: paths[0], originKind: "lora" } : { paths, originKind: "lora" });
                      const seeds = imported.items.map((a) => ({ sha256: a.summary.sha256, groupFolder, excluded: false }));
                      if (seeds.length > 0) {
                        handleOutcome(await batchUpsertMut.mutateAsync({ projectName: detail.summary.name, items: seeds }), `Imported ${seeds.length} samples`);
                      }
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                  onBatchUpsertSeeds={async (seeds) => {
                    try {
                      handleOutcome(await batchUpsertMut.mutateAsync({ projectName: detail.summary.name, items: seeds }), `Upserted ${seeds.length} samples`);
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                  onAutoTagProject={async () => {
                    try {
                      await autoTagMut.mutateAsync({ projectName: detail.summary.name });
                      invalidateLoraQueries();
                      pushToast("Completed project auto-tagging");
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                  onWatermarkScanProject={async () => {
                    try {
                      await wmScanMut.mutateAsync({ projectName: detail.summary.name });
                      invalidateLoraQueries();
                      pushToast("Completed project watermark scan");
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                  onBatchTag={async (input) => {
                    try {
                      handleOutcome(await batchTagMut.mutateAsync({ projectName: detail.summary.name, ...input }), "Applied batch tag update");
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                  onToggleExclude={async (sha256, excluded) => {
                    try {
                      handleOutcome(await updateItemMut.mutateAsync({ projectName: detail.summary.name, sha256, excluded }), excluded ? "Excluded item" : "Included item");
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                  onDeleteItems={async (sha256s) => {
                    try {
                      handleOutcome(await deleteItemsMut.mutateAsync({ projectName: detail.summary.name, sha256s }), `Removed ${sha256s.length} samples`);
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                  onSaveQuickGroups={async (quickTagGroups) => {
                    try {
                      handleOutcome(await updateConfigMut.mutateAsync({ projectName: detail.summary.name, config: { ...detail.config, quickTagGroups } }), "Updated quick-tag groups");
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                  onOpenItemEditor={(sha, order) => setCaptionEditor({ editingSha: sha, order })}
                />
              ) : null}
              {section === "audit" ? (
                <LoraAuditSection
                  audit={currentArtifacts.auditReport}
                  busy={anyBusy}
                  onRunAudit={async () => {
                    try {
                      patchArtifacts({ auditReport: await auditMut.mutateAsync({ projectName: detail.summary.name }) });
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                  onExcludeSha={async (sha256) => {
                    try {
                      handleOutcome(await updateItemMut.mutateAsync({ projectName: detail.summary.name, sha256, excluded: true }), "Excluded flagged sample");
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                />
              ) : null}
              {section === "calibration" ? (
                <LoraCalibrationSection
                  calibration={currentArtifacts.calibrationReport}
                  persistedOverride={detail.calibrationOverride}
                  busy={anyBusy}
                  onRunCalibrate={async () => {
                    try {
                      patchArtifacts({ calibrationReport: await calibrateMut.mutateAsync({ projectName: detail.summary.name }) });
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                  onSaveOverride={async (override) => {
                    try {
                      const res = await calOverrideMut.mutateAsync({ projectName: detail.summary.name, override });
                      if (!isProposalIntercept(res)) patchArtifacts({ calibrationReport: res });
                      handleOutcome(res, "Updated CIE Lab calibration override");
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                />
              ) : null}
              {section === "train" ? (
                <LoraTrainAndColabPanel
                  projectName={detail.summary.name}
                  predictionType={detail.summary.predictionType}
                  prepared={currentArtifacts.preparedView}
                  plan={currentArtifacts.planView}
                  readiness={readinessQuery.data}
                  syncOutput={currentArtifacts.syncOutput}
                  fetchOutput={currentArtifacts.fetchOutput}
                  activeJob={jobMonitor.activeJob}
                  jobLines={[...jobMonitor.lines]}
                  busy={anyBusy}
                  onPrepareDataset={async (vramMib, outputDir) => {
                    try {
                      const prep = await prepareMut.mutateAsync({ projectName: detail.summary.name, vramMib, ...(outputDir ? { outputDir } : {}) });
                      patchArtifacts({ preparedView: prep });
                      pushToast(`Prepared ${prep.activeImages} images`);
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                  onGeneratePlan={async (vramMib) => {
                    try {
                      patchArtifacts({ planView: await planMut.mutateAsync({ projectName: detail.summary.name, vramMib }) });
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                  onRefreshReadiness={() => void readinessQuery.refetch()}
                  onStartColabTrain={async ({ sessionName, vramMib, resume }) => {
                    try {
                      const job = await colabTrainMut.mutateAsync({ projectName: detail.summary.name, ...(sessionName ? { sessionName } : {}), vramMib, resume });
                      setJobMonitor({ activeJob: job, lines: [] });
                      pushToast(job.status === "awaitingApproval" ? tx(locale, "云端训练作业待批准", "Cloud training awaiting approval") : "Started detached Colab training");
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                  onSyncColab={async (sessionName) => {
                    try {
                      patchArtifacts({ syncOutput: await colabSyncMut.mutateAsync({ projectName: detail.summary.name, ...(sessionName ? { sessionName } : {}) }) });
                      invalidateLoraQueries();
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                  onFetchCheckpoints={async (sessionName, modelNames) => {
                    try {
                      patchArtifacts({ fetchOutput: await colabFetchMut.mutateAsync({ projectName: detail.summary.name, ...(sessionName ? { sessionName } : {}), ...(modelNames ? { modelNames } : {}) }) });
                      pushToast("Fetched remote checkpoints");
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                  onApproveJob={async (jobId) => {
                    try {
                      const updated = await jobApproveMut.mutateAsync({ id: jobId });
                      setJobMonitor((prev) => ({ ...prev, activeJob: updated }));
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                  onRejectJob={async (jobId) => {
                    try {
                      const updated = await jobRejectMut.mutateAsync({ id: jobId });
                      setJobMonitor((prev) => ({ ...prev, activeJob: updated }));
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                  onSubmitJobInput={async (jobId, promptId, value) => {
                    try { await jobInputMut.mutateAsync({ id: jobId, ...(promptId ? { promptId } : {}), value }); } catch (err) { reportError(err); }
                  }}
                  onCancelJob={async (jobId) => {
                    try {
                      const updated = await jobCancelMut.mutateAsync({ id: jobId });
                      setJobMonitor((prev) => ({ ...prev, activeJob: updated }));
                    } catch (err) {
                      reportError(err);
                    }
                  }}
                />
              ) : null}
              <LoraCaptionModal
                open={editingItem !== null}
                projectName={detail.summary.name}
                item={editingItem}
                itemIndex={editingIdx}
                totalCount={captionEditor.order.length}
                quickTagGroups={detail.config.quickTagGroups ?? []}
                busy={anyBusy}
                onOpenChange={(open) => !open && setCaptionEditor((prev) => ({ ...prev, editingSha: null }))}
                onNavigate={(delta) => {
                  const next = captionEditor.order[editingIdx + delta];
                  if (next) setCaptionEditor((prev) => ({ ...prev, editingSha: next }));
                }}
                onSaveItem={async (payload) => {
                  try {
                    const res = await updateItemMut.mutateAsync({
                      projectName: detail.summary.name,
                      sha256: payload.sha256,
                      groupFolder: payload.groupFolder,
                      captionOverride: payload.captionOverride,
                      excluded: payload.excluded,
                      maskRects: payload.maskRects,
                      replaceMasks: true,
                    });
                    setCaptionEditor((prev) => ({ ...prev, editingSha: null }));
                    handleOutcome(res, "Saved sample caption and masks");
                  } catch (err) {
                    reportError(err);
                  }
                }}
              />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
