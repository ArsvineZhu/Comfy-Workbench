import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type {
  ComputeColabTunnelView,
  ComputeInstanceView,
  ComputeSshKeyView,
  JobOutputLine,
  JobView,
  RemoteExecOutput,
  RemoteSessionState,
} from "@comfy-workbench/protocol";
import { Cloud, RefreshCw } from "lucide-react";
import { subscribeEvents } from "../../infra/ipc";
import { useI18n } from "../../infra/i18n";
import { useOpMutation, useOpQuery } from "../../infra/query";
import { Badge, Button, SegmentedControl } from "../../ui";
import { ComputeColabPanel } from "./ComputeColabPanel";
import { ComputeJobMonitorCard } from "./ComputeJobMonitorCard";
import { ComputeLocalSupervisorPanel } from "./ComputeLocalSupervisorPanel";
import { ComputeModelsPanel } from "./ComputeModelsPanel";
import { ComputePreflightHeader } from "./ComputePreflightHeader";
import { type ComputeSectionTab, type ComputeToast, formatComputeError, resolveLocalInstance, tx } from "./computeTypes";
import "@/styles/domains/compute.css";

const EMPTY_INSTANCES: readonly ComputeInstanceView[] = [];

interface ComputeModelFilterState {
  readonly groupFilter: string;
  readonly tierFilter: string;
  readonly installedOnly: boolean;
}

interface ColabRuntimeViewState {
  readonly sessionState: RemoteSessionState | null;
  readonly sshKeyView: ComputeSshKeyView | null;
  readonly tunnelView: ComputeColabTunnelView | null;
  readonly shareExecOutput: RemoteExecOutput | null;
}

interface ComputeJobMonitorState {
  readonly trackedJob: JobView | null;
  readonly lines: readonly JobOutputLine[];
}

export function ComputeWorkspaceView(): React.JSX.Element {
  const { locale, t } = useI18n();
  const queryClient = useQueryClient();
  const toastSeqRef = useRef(0);

  const [section, setSection] = useState<ComputeSectionTab>("overview");
  const [modelFilters, setModelFilters] = useState<ComputeModelFilterState>({
    groupFilter: "all",
    tierFilter: "all",
    installedOnly: false,
  });
  const [colabRuntime, setColabRuntime] = useState<ColabRuntimeViewState>({
    sessionState: null,
    sshKeyView: null,
    tunnelView: null,
    shareExecOutput: null,
  });
  const [jobMonitor, setJobMonitor] = useState<ComputeJobMonitorState>({
    trackedJob: null,
    lines: [],
  });
  const [toast, setToast] = useState<ComputeToast | null>(null);

  const { groupFilter, tierFilter, installedOnly } = modelFilters;

  const pushToast = useCallback((message: string, tone: "default" | "error" = "default", traceId?: string) => {
    toastSeqRef.current += 1;
    setToast({ id: toastSeqRef.current, message, tone, traceId });
  }, []);

  const reportError = useCallback(
    (err: unknown) => {
      const formatted = formatComputeError(err);
      pushToast(formatted.message, "error", formatted.traceId);
    },
    [pushToast],
  );

  const invalidateComputeAndModels = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["compute"] });
    void queryClient.invalidateQueries({ queryKey: ["models"] });
  }, [queryClient]);

  useEffect(() => {
    return subscribeEvents((ev) => {
      if (ev.domains.includes("compute") || ev.domains.includes("models") || ev.event.kind === "computeUpdated") {
        invalidateComputeAndModels();
      }
      if (ev.event.kind === "jobUpdated") {
        const incoming = ev.event.job;
        setJobMonitor((prev) => {
          if (prev.trackedJob && prev.trackedJob.id === incoming.id) {
            return { ...prev, trackedJob: incoming };
          }
          if (incoming.domain === "remoteSession" || incoming.domain === "network") {
            return { trackedJob: incoming, lines: prev.trackedJob?.id === incoming.id ? prev.lines : [] };
          }
          return prev;
        });
        invalidateComputeAndModels();
      } else if (ev.event.kind === "jobOutput") {
        const line = ev.event.output;
        setJobMonitor((prev) =>
          prev.trackedJob && prev.trackedJob.id === line.jobId
            ? { ...prev, lines: [...prev.lines.slice(-199), line] }
            : prev,
        );
      } else if (ev.event.kind === "jobPrompt") {
        const { jobId, prompt } = ev.event;
        setJobMonitor((prev) =>
          prev.trackedJob && prev.trackedJob.id === jobId
            ? { ...prev, trackedJob: { ...prev.trackedJob, status: "waitingInput", pendingPrompt: prompt } }
            : prev,
        );
      }
    });
  }, [invalidateComputeAndModels]);

  const statusQuery = useOpQuery("compute.status", {});
  const preflightQuery = useOpQuery("compute.preflight", {});

  const modelsListInput = useMemo(
    () => ({
      ...(groupFilter !== "all" ? { group: groupFilter } : {}),
      ...(tierFilter !== "all" ? { tier: tierFilter } : {}),
      ...(installedOnly ? { installedOnly: true } : {}),
    }),
    [groupFilter, installedOnly, tierFilter],
  );
  const modelsQuery = useOpQuery("models.list", modelsListInput);
  const stageProfilesQuery = useOpQuery("models.stageProfiles", {});
  const visionSpecsQuery = useOpQuery("models.visionSpecs", {});

  const setActiveMut = useOpMutation("compute.setActive");
  const localStartMut = useOpMutation("compute.local.start");
  const localStopMut = useOpMutation("compute.local.stop");
  const authStartMut = useOpMutation("compute.colab.authStart");
  const authCompleteMut = useOpMutation("compute.colab.authComplete");
  const createSshKeyMut = useOpMutation("compute.colab.createSshKey");
  const colabUpMut = useOpMutation("compute.colab.up");
  const colabStageMut = useOpMutation("compute.colab.stage");
  const colabTunnelMut = useOpMutation("compute.colab.tunnel");
  const colabShareMut = useOpMutation("compute.colab.share");
  const colabStopMut = useOpMutation("compute.colab.stop");
  const scanModelsMut = useOpMutation("models.scan");
  const verifyModelMut = useOpMutation("models.verify");
  const downloadModelMut = useOpMutation("models.download");
  const deleteModelMut = useOpMutation("models.delete");
  const jobApproveMut = useOpMutation("job.approve");
  const jobRejectMut = useOpMutation("job.reject");
  const jobInputMut = useOpMutation("job.input");
  const jobCancelMut = useOpMutation("job.cancel");

  const anyBusy =
    setActiveMut.isPending || localStartMut.isPending || localStopMut.isPending ||
    authStartMut.isPending || authCompleteMut.isPending || createSshKeyMut.isPending ||
    colabUpMut.isPending || colabStageMut.isPending || colabTunnelMut.isPending ||
    colabShareMut.isPending || colabStopMut.isPending || scanModelsMut.isPending ||
    verifyModelMut.isPending || downloadModelMut.isPending || deleteModelMut.isPending ||
    jobApproveMut.isPending || jobRejectMut.isPending || jobInputMut.isPending || jobCancelMut.isPending;

  const instances = statusQuery.data?.instances ?? EMPTY_INSTANCES;
  const activeId = statusQuery.data?.activeId ?? "";
  const preflight = preflightQuery.data;
  const localInstance = useMemo(() => resolveLocalInstance(instances, t("compute.localTitle")), [instances, t]);
  const colabInstances = useMemo(() => instances.filter((inst) => inst.kind === "colab"), [instances]);

  const registerJob = (job: JobView, msg: string) => {
    setJobMonitor({ trackedJob: job, lines: [] });
    pushToast(job.status === "awaitingApproval" ? `${msg} — awaiting owner approval` : msg);
  };

  const handleCopyText = (value: string, label: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(value).catch(() => undefined);
    }
    pushToast(`${t("common.copied")}: ${label}`);
  };

  const tabOptions: readonly { value: ComputeSectionTab; label: string }[] = [
    { value: "overview", label: tx(locale, "总览与本机监管", "Overview & Local") },
    { value: "colab", label: tx(locale, "Colab 云端与 SSH 隧道", "Colab & SSH Tunnel") },
    { value: "models", label: tx(locale, "模型库存与预热档位", "Models & Stage Profiles") },
  ];

  return (
    <div className="compute-workspace">
      <header className="compute-topbar">
        <div className="compute-topbar__title-wrap">
          <Cloud className="h-4 w-4 text-[var(--geist-blue)]" />
          <h1 className="compute-topbar__title">{t("compute.title")}</h1>
          <Badge variant={preflight?.colabAuthed ? "green" : "outline"}>
            {preflight?.colabAuthed ? t("compute.quotaPillAuthOnly") : t("compute.quotaPillMissing")}
          </Badge>
          <SegmentedControl size="sm" value={section} onValueChange={setSection} options={tabOptions} aria-label="Compute workspace tabs" />
        </div>
        <Button size="sm" variant="outline" disabled={anyBusy} onClick={invalidateComputeAndModels}>
          <RefreshCw className="h-3.5 w-3.5" />
          <span>{t("common.refresh")}</span>
        </Button>
      </header>
      {toast ? (
        <div className="compute-toast" data-tone={toast.tone} role="status">
          <span>{toast.message}{toast.traceId ? ` [trace: ${toast.traceId}]` : ""}</span>
          <Button size="sm" variant="ghost" onClick={() => setToast(null)}>{t("common.close")}</Button>
        </div>
      ) : null}
      <div className="compute-scroll">
        <div className="compute-container">
          {jobMonitor.trackedJob ? (
            <ComputeJobMonitorCard
              job={jobMonitor.trackedJob}
              lines={[...jobMonitor.lines]}
              busy={anyBusy}
              onApprove={async (jobId) => {
                try {
                  const updated = await jobApproveMut.mutateAsync({ id: jobId });
                  setJobMonitor((prev) => ({ ...prev, trackedJob: updated }));
                  invalidateComputeAndModels();
                  pushToast(t("agent.approvedToast"));
                } catch (err) {
                  reportError(err);
                }
              }}
              onReject={async (jobId) => {
                try {
                  const updated = await jobRejectMut.mutateAsync({ id: jobId });
                  setJobMonitor((prev) => ({ ...prev, trackedJob: updated }));
                  invalidateComputeAndModels();
                  pushToast(t("agent.rejectedToast"));
                } catch (err) {
                  reportError(err);
                }
              }}
              onSubmitPromptInput={async (jobId, promptId, value) => {
                try {
                  await jobInputMut.mutateAsync({ id: jobId, ...(promptId ? { promptId } : {}), value });
                } catch (err) {
                  reportError(err);
                }
              }}
              onCancel={async (jobId) => {
                try {
                  const updated = await jobCancelMut.mutateAsync({ id: jobId });
                  setJobMonitor((prev) => ({ ...prev, trackedJob: updated }));
                  invalidateComputeAndModels();
                } catch (err) {
                  reportError(err);
                }
              }}
              onDismiss={() => setJobMonitor({ trackedJob: null, lines: [] })}
            />
          ) : null}
          {section === "overview" ? (
            <>
              <ComputePreflightHeader
                preflight={preflight}
                activeId={activeId}
                instances={instances}
                busy={anyBusy}
                onSetActive={async (payload) => {
                  try {
                    const selected = await setActiveMut.mutateAsync(payload);
                    invalidateComputeAndModels();
                    pushToast(t("instance.switched", { name: selected.name || selected.id }));
                  } catch (err) {
                    reportError(err);
                  }
                }}
              />
              <ComputeLocalSupervisorPanel
                localInstance={localInstance}
                localGpuAvailable={Boolean(preflight?.localGpuAvailable)}
                busy={anyBusy}
                onStartLocal={async (input) => {
                  try {
                    const inst = await localStartMut.mutateAsync(input);
                    invalidateComputeAndModels();
                    pushToast(t("compute.localStarted", { url: inst.baseUrl }));
                  } catch (err) {
                    reportError(err);
                  }
                }}
                onStopLocal={async () => {
                  try {
                    await localStopMut.mutateAsync({});
                    invalidateComputeAndModels();
                    pushToast(t("compute.localStopped"));
                  } catch (err) {
                    reportError(err);
                  }
                }}
                onSetActive={async () => {
                  try {
                    const inst = await setActiveMut.mutateAsync({ id: localInstance.id, kind: "local", name: localInstance.name, baseUrl: localInstance.baseUrl });
                    invalidateComputeAndModels();
                    pushToast(t("instance.switched", { name: inst.name || inst.id }));
                  } catch (err) {
                    reportError(err);
                  }
                }}
              />
            </>
          ) : null}
          {section === "colab" ? (
            <ComputeColabPanel
              colabAuthed={Boolean(preflight?.colabAuthed)}
              colabInstances={colabInstances}
              stageProfiles={stageProfilesQuery.data?.profiles ?? []}
              sessionState={colabRuntime.sessionState}
              sshKeyView={colabRuntime.sshKeyView}
              tunnelView={colabRuntime.tunnelView}
              shareExecOutput={colabRuntime.shareExecOutput}
              busy={anyBusy}
              onAuthStart={async () => {
                try {
                  return await authStartMut.mutateAsync({});
                } catch (err) {
                  reportError(err);
                  throw err;
                }
              }}
              onAuthComplete={async (flowId, code) => {
                try {
                  const sessionState = await authCompleteMut.mutateAsync({ flowId, code });
                  setColabRuntime((prev) => ({ ...prev, sessionState }));
                  invalidateComputeAndModels();
                  pushToast(t("auth.success"));
                } catch (err) {
                  reportError(err);
                }
              }}
              onCreateSshKey={async (keyName, overwrite) => {
                try {
                  const sshKeyView = await createSshKeyMut.mutateAsync({ keyName, overwrite });
                  setColabRuntime((prev) => ({ ...prev, sshKeyView }));
                  pushToast(t("compute.sshCreated"));
                } catch (err) {
                  reportError(err);
                }
              }}
              onColabUp={async (input) => {
                try {
                  const job = await colabUpMut.mutateAsync(input);
                  invalidateComputeAndModels();
                  registerJob(job, `Started Colab runtime (${input.gpu ?? "GPU"})`);
                } catch (err) {
                  reportError(err);
                }
              }}
              onColabStage={async (input) => {
                try {
                  const job = await colabStageMut.mutateAsync(input);
                  invalidateComputeAndModels();
                  registerJob(job, `Submitted Colab model stage (${input.stageProfile})`);
                } catch (err) {
                  reportError(err);
                }
              }}
              onColabTunnel={async (input) => {
                try {
                  const tunnelView = await colabTunnelMut.mutateAsync(input);
                  setColabRuntime((prev) => ({ ...prev, tunnelView }));
                  invalidateComputeAndModels();
                  pushToast(t("compute.tunnelOnline", { url: tunnelView.baseUrl }));
                } catch (err) {
                  reportError(err);
                }
              }}
              onColabShare={async (sessionName, shareUrl) => {
                try {
                  const shareExecOutput = await colabShareMut.mutateAsync({ ...(sessionName ? { sessionName } : {}), shareUrl });
                  setColabRuntime((prev) => ({ ...prev, shareExecOutput }));
                  pushToast(t("compute.shareCreated"));
                } catch (err) {
                  reportError(err);
                }
              }}
              onColabStop={async (sessionName) => {
                try {
                  await colabStopMut.mutateAsync(sessionName ? { sessionName } : {});
                  invalidateComputeAndModels();
                  pushToast(t("compute.downStopped", { sessions: sessionName ?? "colab" }));
                } catch (err) {
                  reportError(err);
                }
              }}
              onCopyText={handleCopyText}
            />
          ) : null}
          {section === "models" ? (
            <ComputeModelsPanel
              models={modelsQuery.data?.items ?? []}
              stageProfiles={stageProfilesQuery.data?.profiles ?? []}
              visionSpecs={visionSpecsQuery.data?.specs ?? []}
              groupFilter={groupFilter}
              tierFilter={tierFilter}
              installedOnly={installedOnly}
              busy={anyBusy}
              onGroupFilterChange={(next) => setModelFilters((prev) => ({ ...prev, groupFilter: next }))}
              onTierFilterChange={(next) => setModelFilters((prev) => ({ ...prev, tierFilter: next }))}
              onInstalledOnlyChange={(next) => setModelFilters((prev) => ({ ...prev, installedOnly: next }))}
              onScanInventory={async () => {
                try {
                  const out = await scanModelsMut.mutateAsync({});
                  invalidateComputeAndModels();
                  pushToast(`Disk scan complete: ${out.items.length} model entries`);
                } catch (err) {
                  reportError(err);
                }
              }}
              onVerifyModel={async (id) => {
                try {
                  const entry = await verifyModelMut.mutateAsync({ id });
                  invalidateComputeAndModels();
                  pushToast(entry.spec.verified ? `SHA-256 verified: ${id}` : `Verification failed: ${id}`, entry.spec.verified ? "default" : "error");
                } catch (err) {
                  reportError(err);
                }
              }}
              onDownloadModel={async (payload) => {
                try {
                  const job = await downloadModelMut.mutateAsync(payload);
                  invalidateComputeAndModels();
                  registerJob(job, `Started resumable download: ${payload.id}`);
                } catch (err) {
                  reportError(err);
                }
              }}
              onDeleteModel={async (id, removeFile) => {
                try {
                  await deleteModelMut.mutateAsync({ id, removeFile });
                  invalidateComputeAndModels();
                  pushToast(`Removed model entry: ${id}`);
                } catch (err) {
                  reportError(err);
                }
              }}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
