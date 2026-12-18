import { useCallback, useEffect, useRef, useState } from "react";
import { Layers, Plus, RefreshCw } from "lucide-react";
import type {
  ColorCalibrationReport,
  DatasetAuditReport,
  JobView,
  LoraItemSeed,
  LoraPreparedDatasetView,
  LoraProjectConfig,
  LoraProjectDetail,
  QuickTagGroup,
  TaggedEvent,
  TrainingPlanView,
} from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import { subscribeEvents } from "../../infra/ipc";
import { useWorkspaceNavigation } from "../../infra/navigation";
import { useLiveJobOutputs, useOpMutation, useOpQuery } from "../../infra/query";
import {
  Badge,
  Button,
  HubPageHeader,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  blobToBase64,
  formatWorkbenchError,
  isProposalIntercept,
} from "../../ui";
import "../../styles/domains/lora.css";
import { LoraAuditPanel, LoraCalibrationPanel } from "./LoraAuditAndCalibrationPanel";
import { LoraCaptionModal } from "./LoraCaptionModal";
import { LoraDatasetGallery } from "./LoraDatasetGallery";
import { LoraProjectHeader } from "./LoraProjectHeader";
import { LoraProposalsBanner } from "./LoraProposalsBanner";
import { LoraTrainAndColabPanel } from "./LoraTrainAndColabPanel";
import { type LoraSectionTab } from "./loraTypes";

export interface LoraWorkspaceViewProps {
  readonly initialProjectName?: string | null;
}

function fileStemLower(name: string): string {
  return name.replace(/\.[^.]+$/, "").toLowerCase();
}

function buildImportItemSeed(
  detail: LoraProjectDetail,
  sha256: string,
  groupFolder: string,
  sidecarCaption?: string,
): LoraItemSeed {
  const existing = detail.items.find((item) => item.sha256 === sha256);
  const captionOverride =
    sidecarCaption && sidecarCaption.trim() !== ""
      ? sidecarCaption.trim()
      : existing?.captionOverride;
  return {
    sha256,
    groupFolder,
    excluded: existing?.excluded ?? false,
    ...(captionOverride ? { captionOverride } : {}),
    ...(existing?.maskRects && existing.maskRects.length > 0
      ? { maskRects: existing.maskRects }
      : {}),
  };
}

export function LoraWorkspaceView({ initialProjectName = null }: LoraWorkspaceViewProps) {
  const { t } = useI18n();
  const { requestOpenTerminal, notify } = useWorkspaceNavigation();

  const [selectedName, setSelectedName] = useState<string | null>(initialProjectName);
  const [activeTab, setActiveTab] = useState<LoraSectionTab>("samples");
  const [modalSha, setModalSha] = useState<string | null>(null);
  const [dialogs, setDialogs] = useState({ createOpen: false, deleteOpen: false });
  const [reports, setReports] = useState<{
    audit: DatasetAuditReport | null;
    calibration: ColorCalibrationReport | null;
    prepare: LoraPreparedDatasetView | null;
    plan: TrainingPlanView | null;
  }>({ audit: null, calibration: null, prepare: null, plan: null });
  const [activeTrainJob, setActiveTrainJob] = useState<JobView | null>(null);

  const reportError = useCallback(
    (err: unknown) => {
      const formatted = formatWorkbenchError(err);
      notify(formatted.message, "error", undefined, { traceId: formatted.traceId });
    },
    [notify],
  );

  const projectsQuery = useOpQuery("lora.projects.list", {});
  const baseModelsQuery = useOpQuery("lora.baseModels", {});
  const proposalsQuery = useOpQuery("proposal.list", { status: "open" });

  const projects = Array.isArray(projectsQuery.data) ? projectsQuery.data : [];
  const activeName =
    selectedName && projects.some((p) => p.name === selectedName)
      ? selectedName
      : (projects[0]?.name ?? null);
  const activeNameRef = useRef<string | null>(activeName);
  activeNameRef.current = activeName;

  const detailQuery = useOpQuery(
    "lora.projects.get",
    { projectName: activeName ?? "" },
    { enabled: Boolean(activeName) },
  );
  const readinessQuery = useOpQuery(
    "lora.colab.readiness",
    { projectName: activeName ?? "" },
    { enabled: Boolean(activeName) && activeTab === "train" },
  );

  useEffect(() => {
    const unsub = subscribeEvents((ev: TaggedEvent) => {
      if (ev.event.kind === "jobUpdated" && ev.event.job.kind.startsWith("lora.")) {
        setActiveTrainJob(ev.event.job);
      }
    });
    return unsub;
  }, []);

  const liveJobOutputs = useLiveJobOutputs(activeTrainJob?.id);
  const jobLogs = liveJobOutputs.map((l) => l.line);

  const createProjectMut = useOpMutation("lora.projects.create", {
    invalidateDomains: ["lora"],
  });
  const updateConfigMut = useOpMutation("lora.projects.updateConfig", {
    invalidateDomains: ["lora", "proposals"],
  });
  const deleteProjectMut = useOpMutation("lora.projects.delete", {
    invalidateDomains: ["lora"],
  });
  const uploadAssetMut = useOpMutation("assets.upload", { invalidateDomains: ["assets"] });
  const importAssetMut = useOpMutation("assets.import", { invalidateDomains: ["assets"] });
  const batchUpsertMut = useOpMutation("lora.items.batchUpsert", {
    invalidateDomains: ["lora", "proposals"],
  });
  const updateItemMut = useOpMutation("lora.items.update", {
    invalidateDomains: ["lora", "proposals"],
  });
  const batchTagMut = useOpMutation("lora.items.batchTag", {
    invalidateDomains: ["lora", "proposals"],
  });
  const deleteItemsMut = useOpMutation("lora.items.delete", {
    invalidateDomains: ["lora", "proposals"],
  });
  const autoTagMut = useOpMutation("lora.tag", { invalidateDomains: ["lora"] });
  const wmScanMut = useOpMutation("lora.watermarkScan", { invalidateDomains: ["lora"] });
  const auditMut = useOpMutation("lora.audit");
  const calibrateMut = useOpMutation("lora.calibrate");
  const calibOverrideMut = useOpMutation("lora.calibrationOverride", {
    invalidateDomains: ["lora", "proposals"],
  });
  const prepareMut = useOpMutation("lora.prepare");
  const planMut = useOpMutation("lora.plan");
  const colabTrainMut = useOpMutation("lora.colab.train");
  const colabSyncMut = useOpMutation("lora.colab.sync", { invalidateDomains: ["lora"] });
  const colabFetchModelsMut = useOpMutation("lora.colab.fetchModels");
  const mergePropMut = useOpMutation("proposal.merge", {
    invalidateDomains: ["proposals", "lora"],
  });
  const closePropMut = useOpMutation("proposal.close", { invalidateDomains: ["proposals"] });
  const jobApproveMut = useOpMutation("job.approve");
  const jobRejectMut = useOpMutation("job.reject");
  const jobCancelMut = useOpMutation("job.cancel");

  const busy = [
    createProjectMut,
    updateConfigMut,
    deleteProjectMut,
    uploadAssetMut,
    importAssetMut,
    batchUpsertMut,
    updateItemMut,
    batchTagMut,
    deleteItemsMut,
    autoTagMut,
    wmScanMut,
    auditMut,
    calibrateMut,
    calibOverrideMut,
    prepareMut,
    planMut,
    colabTrainMut,
    colabSyncMut,
    colabFetchModelsMut,
    mergePropMut,
    closePropMut,
  ].some((m) => m.isPending);

  const guarded = async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      reportError(err);
    }
  };

  const notifyOrProposal = (res: unknown, message?: string) => {
    if (isProposalIntercept(res)) notify(`#${res.proposal?.number ?? ""}`);
    else if (message) notify(message);
  };

  const detail = detailQuery.data ?? null;

  const projectProposals = (Array.isArray(proposalsQuery.data) ? proposalsQuery.data : []).filter(
    (p) => p.resource.kind === "loraProject" && (!activeName || p.resource.id === activeName),
  );

  const modalIndex = detail && modalSha ? detail.items.findIndex((i) => i.sha256 === modalSha) : -1;
  const modalItem = detail && modalIndex >= 0 ? (detail.items[modalIndex] ?? null) : null;

  return (
    <div className="lora-workspace">
      <HubPageHeader
        icon={Layers}
        title={t("lora.title")}
        tip={t("lora.tip")}
        context={
          <>
            {projects.length > 0 ? (
              <Select
                value={activeName ?? ""}
                onValueChange={(next) => {
                  activeNameRef.current = next;
                  setSelectedName(next);
                  setReports({ audit: null, calibration: null, prepare: null, plan: null });
                }}
              >
                <SelectTrigger aria-label={t("lora.selectProject")} className="w-52">
                  <SelectValue placeholder={t("lora.selectProject")} />
                </SelectTrigger>
                <SelectContent>
                  {projects.map((proj) => (
                    <SelectItem key={proj.name} value={proj.name}>
                      {proj.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
            {detail ? (
              <>
                <Badge variant="blue">{detail.summary.preset.toUpperCase()}</Badge>
                <Badge variant={detail.summary.predictionType === "vpred" ? "amber" : "outline"}>
                  {detail.summary.predictionType}
                </Badge>
                <Badge variant="outline">
                  {t("lora.itemCount", { count: detail.summary.itemCount })}
                </Badge>
              </>
            ) : null}
          </>
        }
      >
        <SegmentedControl<LoraSectionTab>
          size="sm"
          kind="tabs"
          value={activeTab}
          onValueChange={setActiveTab}
          aria-label={t("lora.section.label")}
          options={[
            { value: "samples", label: t("lora.section.samples") },
            { value: "audit", label: t("lora.section.audit") },
            { value: "calibration", label: t("lora.section.calibration") },
            { value: "train", label: t("lora.section.train") },
          ]}
        />
        <Button
          size="sm"
          variant="primary"
          onClick={() => setDialogs((prev) => ({ ...prev, createOpen: true }))}
        >
          <Plus className="h-3.5 w-3.5" />
          <span>{t("lora.newProject")}</span>
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            void projectsQuery.refetch();
            void proposalsQuery.refetch();
            if (activeName) void detailQuery.refetch();
          }}
        >
          <RefreshCw className="h-3.5 w-3.5" />
          <span>{t("common.refresh")}</span>
        </Button>
      </HubPageHeader>

      <div className="lora-scroll">
        <div className="lora-container">
          <LoraProjectHeader
            key={detail?.summary.name ?? "empty"}
            detail={detail}
            baseModels={Array.isArray(baseModelsQuery.data) ? baseModelsQuery.data : []}
            latestPlan={reports.plan}
            createOpen={dialogs.createOpen}
            deleteOpen={dialogs.deleteOpen}
            busy={busy}
            onCreateOpenChange={(createOpen) => setDialogs((prev) => ({ ...prev, createOpen }))}
            onDeleteOpenChange={(deleteOpen) => setDialogs((prev) => ({ ...prev, deleteOpen }))}
            onCreateProject={async (form) => {
              try {
                const created = await createProjectMut.mutateAsync({
                  name: form.name,
                  preset: form.preset,
                  baseModel: form.baseModel,
                  predictionType: form.predictionType,
                  ...(form.triggerWord ? { triggerWord: form.triggerWord } : {}),
                });
                activeNameRef.current = created.summary.name;
                setSelectedName(created.summary.name);
                setReports({ audit: null, calibration: null, prepare: null, plan: null });
                notify(t("lora.toast.created", { name: created.summary.name }));
              } catch (err) {
                reportError(err);
              }
            }}
            onUpdateConfig={async (
              config: LoraProjectConfig,
              triggerWord?: string,
              baseModel?: string,
              predictionType?: string,
            ) => {
              if (!detail) return;
              try {
                const res = await updateConfigMut.mutateAsync({
                  projectName: detail.summary.name,
                  config,
                  ...(triggerWord !== undefined ? { triggerWord } : {}),
                  ...(baseModel ? { baseModel } : {}),
                  ...(predictionType ? { predictionType } : {}),
                });
                notifyOrProposal(res, t("lora.toast.configUpdated"));
              } catch (err) {
                reportError(err);
              }
            }}
            onDeleteProject={(projectName) =>
              guarded(async () => {
                await deleteProjectMut.mutateAsync({ projectName });
                if (selectedName === projectName) {
                  setSelectedName(null);
                  setReports({ audit: null, calibration: null, prepare: null, plan: null });
                }
              })
            }
          />

          <LoraProposalsBanner
            proposals={projectProposals}
            busy={busy}
            onMerge={(id) =>
              guarded(async () => {
                await mergePropMut.mutateAsync({ id });
                notify(t("agent.proposalApplied"));
              })
            }
            onClose={(id) =>
              guarded(async () => {
                await closePropMut.mutateAsync({ id });
                notify(t("agent.proposalDiscarded"));
              })
            }
            onMergeAll={(ids) =>
              guarded(async () => {
                for (const id of ids) await mergePropMut.mutateAsync({ id });
                notify(t("agent.proposalApplied"));
              })
            }
            onCloseAll={(ids) =>
              guarded(async () => {
                for (const id of ids) await closePropMut.mutateAsync({ id });
                notify(t("agent.proposalDiscarded"));
              })
            }
          />

          {!detail ? (
            <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-[var(--border-hairline)] p-12 text-center">
              <Layers className="h-8 w-8 text-[var(--fg-muted)]" />
              <p className="text-sm font-medium">{t("lora.emptyProjects")}</p>
              <Button
                size="sm"
                variant="primary"
                onClick={() => setDialogs((prev) => ({ ...prev, createOpen: true }))}
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t("lora.newProject")}</span>
              </Button>
            </div>
          ) : activeTab === "samples" ? (
            <LoraDatasetGallery
              detail={detail}
              busy={busy}
              onOpenItemModal={setModalSha}
              onUploadSampleFiles={(files, groupFolder) =>
                guarded(async () => {
                  const targetProject = detail.summary.name;
                  const allFiles = Array.from(files);
                  const captionMap = new Map<string, string>();
                  for (const txtFile of allFiles.filter((x) =>
                    x.name.toLowerCase().endsWith(".txt"),
                  )) {
                    const text = (await txtFile.text()).replace(/^\ufeff/, "").trim();
                    if (text) captionMap.set(fileStemLower(txtFile.name), text);
                  }
                  const uploaded = new Map<string, string | undefined>();
                  for (const f of allFiles.filter(
                    (x) => x.type.startsWith("image/") || /\.(png|jpe?g|webp)$/i.test(x.name),
                  )) {
                    const up = await uploadAssetMut.mutateAsync({
                      sourceName: f.name,
                      dataB64: await blobToBase64(f),
                      originKind: "lora",
                    });
                    const caption = captionMap.get(fileStemLower(f.name));
                    if (!uploaded.has(up.summary.sha256) || caption) {
                      uploaded.set(up.summary.sha256, caption);
                    }
                  }
                  if (uploaded.size > 0) {
                    const res = await batchUpsertMut.mutateAsync({
                      projectName: targetProject,
                      items: Array.from(uploaded.entries()).map(([sha256, caption]) =>
                        buildImportItemSeed(detail, sha256, groupFolder, caption),
                      ),
                    });
                    notifyOrProposal(res, t("lora.toast.batchImported", { count: uploaded.size }));
                  }
                })
              }
              onImportPathsAndShas={(paths, shas, groupFolder) =>
                guarded(async () => {
                  const targetProject = detail.summary.name;
                  const collected = [...shas];
                  let sidecarCaptions: Record<string, string> = {};
                  if (paths.length > 0) {
                    const imp = await importAssetMut.mutateAsync({ paths, originKind: "lora" });
                    sidecarCaptions = imp.sidecarCaptions ?? {};
                    for (const a of imp.items) collected.push(a.summary.sha256);
                  }
                  const unique = [...new Set(collected)];
                  if (unique.length === 0) return;
                  const res = await batchUpsertMut.mutateAsync({
                    projectName: targetProject,
                    items: unique.map((sha256) =>
                      buildImportItemSeed(detail, sha256, groupFolder, sidecarCaptions[sha256]),
                    ),
                  });
                  notifyOrProposal(res, t("lora.toast.batchImported", { count: unique.length }));
                })
              }
              onAutoTag={() =>
                guarded(async () => {
                  const res = await autoTagMut.mutateAsync({ projectName: detail.summary.name });
                  notify(t("lora.toast.tagged", { count: res.items.length }));
                })
              }
              onWatermarkScan={() =>
                guarded(async () => {
                  const res = await wmScanMut.mutateAsync({ projectName: detail.summary.name });
                  notify(
                    t("lora.toast.masksSaved", {
                      count: res.items.filter((i) => (i.maskRects?.length ?? 0) > 0).length,
                    }),
                  );
                })
              }
              onBatchTag={(sha256s, addTags, removeTags, replaceFrom, replaceTo) =>
                guarded(async () => {
                  const res = await batchTagMut.mutateAsync({
                    projectName: detail.summary.name,
                    sha256s,
                    addTags,
                    removeTags,
                    ...(replaceFrom ? { replaceFrom } : {}),
                    ...(replaceTo ? { replaceTo } : {}),
                  });
                  notifyOrProposal(
                    res,
                    t("lora.toast.batchTagsUpdated", { updated: sha256s.length }),
                  );
                })
              }
              onToggleExclude={(item) =>
                guarded(async () => {
                  const res = await updateItemMut.mutateAsync({
                    projectName: detail.summary.name,
                    sha256: item.sha256,
                    excluded: !item.excluded,
                  });
                  notifyOrProposal(res);
                })
              }
              onDeleteItems={(sha256s) =>
                guarded(async () => {
                  const res = await deleteItemsMut.mutateAsync({
                    projectName: detail.summary.name,
                    sha256s,
                  });
                  notifyOrProposal(
                    res,
                    isProposalIntercept(res)
                      ? undefined
                      : t("lora.toast.itemsDeleted", {
                          deleted: sha256s.length,
                          remaining: res.items.length,
                        }),
                  );
                })
              }
              onUpdateQuickGroups={(quickTagGroups: QuickTagGroup[]) =>
                guarded(async () => {
                  const res = await updateConfigMut.mutateAsync({
                    projectName: detail.summary.name,
                    config: { ...detail.config, quickTagGroups },
                  });
                  notifyOrProposal(res);
                })
              }
            />
          ) : activeTab === "audit" ? (
            <LoraAuditPanel
              audit={reports.audit}
              items={detail.items}
              targetSteps={detail.config.targetSteps ?? 1800}
              busy={busy}
              onRunAudit={() =>
                guarded(async () => {
                  const targetProject = detail.summary.name;
                  const out = await auditMut.mutateAsync({ projectName: targetProject });
                  if (activeNameRef.current !== targetProject) return;
                  setReports((prev) => ({ ...prev, audit: out }));
                  notify(t("lora.toast.audited"));
                })
              }
              onExcludeFindingSha={(sha256) =>
                guarded(async () => {
                  await updateItemMut.mutateAsync({
                    projectName: detail.summary.name,
                    sha256,
                    excluded: true,
                  });
                  notify(t("lora.toast.itemExcluded", { relPath: sha256.slice(0, 12) }));
                })
              }
            />
          ) : activeTab === "calibration" ? (
            <LoraCalibrationPanel
              calibration={reports.calibration}
              busy={busy}
              onRunCalibrate={() =>
                guarded(async () => {
                  const targetProject = detail.summary.name;
                  const out = await calibrateMut.mutateAsync({ projectName: targetProject });
                  if (activeNameRef.current !== targetProject) return;
                  setReports((prev) => ({ ...prev, calibration: out }));
                  notify(
                    t("lora.toast.calibrated", {
                      name: out.projectName,
                      regimes: Object.keys(out.regimeCounts).length,
                    }),
                  );
                })
              }
              onSaveOverride={(override) =>
                guarded(async () => {
                  const targetProject = detail.summary.name;
                  const out = await calibOverrideMut.mutateAsync({
                    projectName: targetProject,
                    override,
                  });
                  if (isProposalIntercept(out)) {
                    notify(`#${out.proposal?.number ?? ""}`);
                  } else {
                    if (activeNameRef.current === targetProject) {
                      setReports((prev) => ({ ...prev, calibration: out }));
                    }
                    notify(t("lora.toast.calibrationUpdated"));
                  }
                })
              }
            />
          ) : (
            <LoraTrainAndColabPanel
              key={`train:${detail.summary.name}`}
              projectName={detail.summary.name}
              activeItemCount={detail.items.filter((i) => !i.excluded).length}
              rawItemCount={detail.items.length}
              readiness={readinessQuery.data ?? null}
              prepareResult={reports.prepare}
              planResult={reports.plan}
              activeTrainJob={activeTrainJob}
              logLines={jobLogs}
              busy={busy}
              onRefreshReadiness={async () => {
                await readinessQuery.refetch();
              }}
              onOpenTerminal={requestOpenTerminal}
              onPrepare={(vramMib, outputDir) =>
                guarded(async () => {
                  const targetProject = detail.summary.name;
                  const totalItems = detail.items.length;
                  const out = await prepareMut.mutateAsync({
                    projectName: targetProject,
                    vramMib,
                    ...(outputDir ? { outputDir } : {}),
                  });
                  if (activeNameRef.current !== targetProject) return;
                  setReports((prev) => ({ ...prev, prepare: out }));
                  notify(
                    t("lora.toast.prepared", {
                      prepared: out.activeImages,
                      skipped: Math.max(0, totalItems - out.activeImages),
                    }),
                  );
                })
              }
              onPlan={(vramMib) =>
                guarded(async () => {
                  const targetProject = detail.summary.name;
                  const out = await planMut.mutateAsync({
                    projectName: targetProject,
                    vramMib,
                  });
                  if (activeNameRef.current !== targetProject) return;
                  setReports((prev) => ({ ...prev, plan: out }));
                  notify(t("lora.toast.planned", { steps: out.totalSteps }));
                })
              }
              onLaunchTrain={(sessionName, vramMib, resume) =>
                guarded(async () => {
                  setActiveTrainJob(
                    await colabTrainMut.mutateAsync({
                      projectName: detail.summary.name,
                      ...(sessionName ? { sessionName } : {}),
                      vramMib,
                      resume,
                    }),
                  );
                  requestOpenTerminal();
                })
              }
              onSyncColab={(sessionName, checkpoint) =>
                guarded(async () => {
                  const out = await colabSyncMut.mutateAsync({
                    projectName: detail.summary.name,
                    ...(sessionName ? { sessionName } : {}),
                    ...(checkpoint ? { checkpoint } : {}),
                  });
                  notify(
                    `${t("lora.trainSyncBtn")}: ${out.syncedCheckpoint || out.remoteCheckpoints.length}`,
                  );
                })
              }
              onFetchColabModels={(sessionName) =>
                guarded(async () => {
                  const out = await colabFetchModelsMut.mutateAsync({
                    projectName: detail.summary.name,
                    ...(sessionName ? { sessionName } : {}),
                  });
                  notify(out.output.slice(0, 80) || t("lora.trainFetchBtn"));
                })
              }
              onApproveJob={(id) =>
                guarded(async () => setActiveTrainJob(await jobApproveMut.mutateAsync({ id })))
              }
              onRejectJob={(id) =>
                guarded(async () => setActiveTrainJob(await jobRejectMut.mutateAsync({ id })))
              }
              onCancelJob={(id) =>
                guarded(async () => {
                  await jobCancelMut.mutateAsync({ id });
                })
              }
            />
          )}
        </div>
      </div>

      <LoraCaptionModal
        key={modalItem?.sha256 ?? "closed"}
        item={modalItem}
        index={Math.max(0, modalIndex)}
        total={detail?.items.length ?? 0}
        quickGroups={detail?.config.quickTagGroups}
        busy={busy}
        onClose={() => setModalSha(null)}
        onNavigate={(delta) => {
          if (!detail || modalIndex < 0) return;
          const next = detail.items[modalIndex + delta];
          if (next) setModalSha(next.sha256);
        }}
        onCopyText={(txt) => {
          if (navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(txt);
          }
          notify(t("common.copied"));
        }}
        onSave={(input) =>
          guarded(async () => {
            if (!detail) return;
            const res = await updateItemMut.mutateAsync({
              projectName: detail.summary.name,
              ...input,
              replaceMasks: true,
            });
            notifyOrProposal(res, t("lora.toast.captionSaved"));
          })
        }
      />
    </div>
  );
}
