import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Cloud, Cpu, KeyRound, Link2, Plus, RefreshCw } from "lucide-react";
import type {
  ComputeColabAuthStartOutput,
  ComputeColabTunnelView,
  ComputeSshKeyView,
  JobView,
  TaggedEvent,
} from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import { subscribeEvents } from "../../infra/ipc";
import { useWorkspaceNavigation } from "../../infra/navigation";
import { useLiveJobOutputs, useOpMutation, useOpQuery } from "../../infra/query";
import {
  Badge,
  Button,
  ConfirmDialog,
  HubPageHeader,
  SegmentedControl,
  formatWorkbenchError,
} from "../../ui";
import "../../styles/domains/compute.css";
import { ComputeColabPanel, ComputeCreateColabDialog } from "./ComputeColabPanel";
import { GoogleAuthDialog } from "./ComputeGoogleAuthDialog";
import { ComputeJobMonitorCard } from "./ComputeJobMonitorCard";
import { ComputeLocalSupervisorPanel } from "./ComputeLocalSupervisorPanel";
import { ComputeModelsPanel } from "./ComputeModelsPanel";
import { ComputePreflightHeader } from "./ComputePreflightHeader";
import { resolveLocalInstance, type ComputeSectionTab } from "./computeTypes";

export function ComputeWorkspaceView() {
  const { t } = useI18n();
  const { notify } = useWorkspaceNavigation();

  const [activeTab, setActiveTab] = useState<ComputeSectionTab>("overview");
  const [dialogs, setDialogs] = useState<{
    authOpen: boolean;
    createColabOpen: boolean;
    extOpen: boolean;
    releaseSession: string | null;
  }>({
    authOpen: false,
    createColabOpen: false,
    extOpen: false,
    releaseSession: null,
  });
  const [colabState, setColabState] = useState<{
    authFlow: ComputeColabAuthStartOutput | null;
    sshKeyInfo: ComputeSshKeyView | null;
    activeTunnel: ComputeColabTunnelView | null;
    shareUrls: Record<string, string>;
  }>({
    authFlow: null,
    sshKeyInfo: null,
    activeTunnel: null,
    shareUrls: {},
  });
  const [monitoredJob, setMonitoredJob] = useState<JobView | null>(null);
  const [downloadingModels, setDownloadingModels] = useState<Readonly<Record<string, JobView>>>({});

  const reportError = useCallback(
    (err: unknown) => {
      const formatted = formatWorkbenchError(err);
      notify(formatted.message, "error", undefined, { traceId: formatted.traceId });
    },
    [notify],
  );

  const statusQuery = useOpQuery("compute.status", {});
  const preflightQuery = useOpQuery("compute.preflight", {});
  const modelsQuery = useOpQuery("models.list", {});
  const stageProfilesQuery = useOpQuery("models.stageProfiles", {});
  const visionSpecsQuery = useOpQuery("models.visionSpecs", {});

  const refetchStatus = statusQuery.refetch;
  const refetchModels = modelsQuery.refetch;
  const refetchVisionSpecs = visionSpecsQuery.refetch;

  useEffect(() => {
    const unsub = subscribeEvents((ev: TaggedEvent) => {
      if (ev.event.kind === "computeUpdated") {
        void refetchStatus();
      } else if (ev.event.kind === "jobUpdated") {
        const job = ev.event.job;
        if (
          job.kind.startsWith("compute.") ||
          job.kind.startsWith("models.") ||
          (monitoredJob && job.id === monitoredJob.id)
        ) {
          setMonitoredJob(job);
          if (job.kind === "models.download") {
            const modelId = job.resource?.id || job.label.replace(/^models\.download:/, "");
            if (modelId) {
              setDownloadingModels((prev) => {
                if (job.status === "queued" || job.status === "running") {
                  return { ...prev, [modelId]: job };
                }
                if (!(modelId in prev)) return prev;
                const next = { ...prev };
                delete next[modelId];
                return next;
              });
            }
          }
          if (job.status === "succeeded") {
            void refetchStatus();
            void refetchModels();
            void refetchVisionSpecs();
          }
        }
      }
    });
    return unsub;
  }, [monitoredJob, refetchModels, refetchStatus, refetchVisionSpecs]);

  const liveOutputs = useLiveJobOutputs(monitoredJob?.id);
  const jobLogLines = liveOutputs.map((l) => l.line);

  const setActiveMut = useOpMutation("compute.setActive", { invalidateDomains: ["compute"] });
  const localStartMut = useOpMutation("compute.local.start", { invalidateDomains: ["compute"] });
  const localStopMut = useOpMutation("compute.local.stop", { invalidateDomains: ["compute"] });
  const authStartMut = useOpMutation("compute.colab.authStart");
  const authStartMutateRef = useRef(authStartMut.mutateAsync);
  authStartMutateRef.current = authStartMut.mutateAsync;
  const reportErrorRef = useRef(reportError);
  reportErrorRef.current = reportError;

  const handleStartAuth = useCallback(async () => {
    try {
      const flow = await authStartMutateRef.current({});
      setColabState((prev) => ({ ...prev, authFlow: flow }));
    } catch (err) {
      reportErrorRef.current(err);
      throw err;
    }
  }, []);

  const handleResetAuthFlow = useCallback(() => {
    setColabState((prev) => (prev.authFlow ? { ...prev, authFlow: null } : prev));
  }, []);
  const authCompleteMut = useOpMutation("compute.colab.authComplete", {
    invalidateDomains: ["compute"],
  });
  const sshKeyMut = useOpMutation("compute.colab.createSshKey");
  const colabUpMut = useOpMutation("compute.colab.up", { invalidateDomains: ["compute"] });
  const colabStageMut = useOpMutation("compute.colab.stage");
  const colabTunnelMut = useOpMutation("compute.colab.tunnel", {
    invalidateDomains: ["compute"],
  });
  const colabShareMut = useOpMutation("compute.colab.share");
  const colabStopMut = useOpMutation("compute.colab.stop", { invalidateDomains: ["compute"] });

  const scanModelsMut = useOpMutation("models.scan", {
    invalidateDomains: ["models", "compute"],
  });
  const verifyModelMut = useOpMutation("models.verify", { invalidateDomains: ["models"] });
  const downloadModelMut = useOpMutation("models.download", { invalidateDomains: ["models"] });
  const deleteModelMut = useOpMutation("models.delete", { invalidateDomains: ["models"] });

  const jobApproveMut = useOpMutation("job.approve");
  const jobRejectMut = useOpMutation("job.reject");
  const jobInputMut = useOpMutation("job.input");
  const jobCancelMut = useOpMutation("job.cancel");

  const busy = [
    setActiveMut,
    localStartMut,
    localStopMut,
    authStartMut,
    authCompleteMut,
    sshKeyMut,
    colabUpMut,
    colabStageMut,
    colabTunnelMut,
    colabShareMut,
    colabStopMut,
    scanModelsMut,
    verifyModelMut,
    downloadModelMut,
    deleteModelMut,
    jobApproveMut,
    jobRejectMut,
    jobInputMut,
    jobCancelMut,
  ].some((m) => m.isPending);

  const guarded = async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      reportError(err);
    }
  };

  const instances = statusQuery.data?.instances ?? [];
  const onlineCount = instances.filter((i) => i.online).length;
  const localInstance = resolveLocalInstance(instances, t("compute.localTitle"));
  const colabAuthed = Boolean(preflightQuery.data?.colabAuthed);

  const handleCopyText = (value: string) => {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(value);
    }
    notify(t("common.copied"));
  };

  return (
    <div className="compute-workspace">
      <HubPageHeader
        icon={Cpu}
        title={t("compute.title")}
        tip={t("compute.tip")}
        badge={
          <Badge variant={onlineCount > 0 ? "green" : "outline"}>
            {t("compute.onlineCount", { count: onlineCount })}
          </Badge>
        }
        context={
          <button
            type="button"
            className="compute-quota-pill"
            onClick={() => setDialogs((prev) => ({ ...prev, authOpen: true }))}
          >
            <span
              className={`compute-instance-card__dot ${
                colabAuthed ? "compute-instance-card__dot--online" : ""
              }`}
            />
            <span>
              {colabAuthed ? t("compute.quotaPillAuthOnly") : t("compute.quotaPillMissing")}
            </span>
          </button>
        }
      >
        <Button
          size="sm"
          variant="outline"
          onClick={() => setDialogs((prev) => ({ ...prev, extOpen: true }))}
        >
          <Link2 className="h-3.5 w-3.5" />
          <span>{t("compute.extConnectBtn")}</span>
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            void statusQuery.refetch();
            void preflightQuery.refetch();
            void modelsQuery.refetch();
            void stageProfilesQuery.refetch();
            void visionSpecsQuery.refetch();
          }}
        >
          <RefreshCw className="h-3.5 w-3.5" />
          <span>{t("common.refresh")}</span>
        </Button>
        <Button
          size="sm"
          variant="primary"
          onClick={() => setDialogs((prev) => ({ ...prev, createColabOpen: true }))}
        >
          <Plus className="h-3.5 w-3.5" />
          <span>{t("compute.newColabBtn")}</span>
        </Button>
      </HubPageHeader>

      <div className="compute-scroll">
        <div className="compute-container">
          {preflightQuery.data && !colabAuthed ? (
            <div className="compute-setup-banner">
              <div className="compute-setup-banner__text">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--geist-amber)]" />
                <div>
                  <div className="compute-setup-banner__title">{t("compute.setupNeededTitle")}</div>
                  <div className="compute-setup-banner__desc">{t("compute.setupNeededDesc")}</div>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => setDialogs((prev) => ({ ...prev, authOpen: true }))}
                >
                  <Cloud className="h-3.5 w-3.5" />
                  <span>{t("compute.login")}</span>
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    void sshKeyMut
                      .mutateAsync({ keyName: "id_ed25519_colab", overwrite: false })
                      .then((out) => {
                        setColabState((prev) => ({ ...prev, sshKeyInfo: out }));
                        notify(t("compute.sshCreated"));
                      })
                      .catch(reportError)
                  }
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  <span>{t("compute.generateKey")}</span>
                </Button>
              </div>
            </div>
          ) : null}

          {monitoredJob ? (
            <ComputeJobMonitorCard
              job={monitoredJob}
              logLines={jobLogLines}
              busy={busy}
              onApprove={async (id) => {
                try {
                  setMonitoredJob(await jobApproveMut.mutateAsync({ id }));
                  notify(t("agent.approvedToast"));
                } catch (err) {
                  reportError(err);
                }
              }}
              onReject={async (id) => {
                try {
                  setMonitoredJob(await jobRejectMut.mutateAsync({ id }));
                  notify(t("agent.rejectedToast"));
                } catch (err) {
                  reportError(err);
                }
              }}
              onReplyInput={async (id, value) => {
                try {
                  await jobInputMut.mutateAsync({ id, value });
                } catch (err) {
                  reportError(err);
                }
              }}
              onCancel={async (id) => {
                try {
                  await jobCancelMut.mutateAsync({ id });
                } catch (err) {
                  reportError(err);
                }
              }}
              onDismiss={() => setMonitoredJob(null)}
            />
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <SegmentedControl<ComputeSectionTab>
              size="sm"
              value={activeTab}
              onValueChange={setActiveTab}
              aria-label={t("compute.tabAria")}
              options={[
                { value: "overview", label: t("compute.tabOverview") },
                { value: "colab", label: t("compute.tabColab") },
                { value: "models", label: t("compute.tabModels") },
              ]}
            />
          </div>

          {activeTab === "overview" ? (
            <div className="space-y-3">
              <ComputePreflightHeader
                status={statusQuery.data}
                preflight={preflightQuery.data}
                shareUrlsBySession={colabState.shareUrls}
                extDialogOpen={dialogs.extOpen}
                busy={busy}
                onExtDialogOpenChange={(extOpen) => setDialogs((prev) => ({ ...prev, extOpen }))}
                onSetActive={(input) =>
                  guarded(async () => {
                    const next = await setActiveMut.mutateAsync(input);
                    notify(t("instance.switched", { name: next.name || next.id }));
                  })
                }
                onReconnectTunnel={(sessionName) =>
                  void guarded(async () => {
                    const out = await colabTunnelMut.mutateAsync({ sessionName, localPort: 8188 });
                    setColabState((prev) => ({ ...prev, activeTunnel: out }));
                    notify(t("compute.tunnelOnline", { url: out.baseUrl }));
                  })
                }
                onCreateShare={() => setActiveTab("colab")}
                onReleaseSession={(releaseSession) =>
                  setDialogs((prev) => ({ ...prev, releaseSession }))
                }
                onStartLocal={() =>
                  void guarded(async () => {
                    const out = await localStartMut.mutateAsync({ host: "127.0.0.1", port: 8188 });
                    notify(t("compute.localStarted", { url: out.baseUrl }));
                  })
                }
                onStopLocal={() =>
                  void guarded(async () => {
                    await localStopMut.mutateAsync({});
                    notify(t("compute.localStopped"));
                  })
                }
                onCopyText={handleCopyText}
              />

              <ComputeLocalSupervisorPanel
                localInstance={localInstance}
                localGpuAvailable={Boolean(preflightQuery.data?.localGpuAvailable)}
                starting={localStartMut.isPending}
                stopping={localStopMut.isPending}
                activating={setActiveMut.isPending}
                onStartLocal={(input) =>
                  guarded(async () => {
                    const out = await localStartMut.mutateAsync(input);
                    notify(t("compute.localStarted", { url: out.baseUrl }));
                  })
                }
                onStopLocal={() =>
                  guarded(async () => {
                    await localStopMut.mutateAsync({});
                    notify(t("compute.localStopped"));
                  })
                }
                onSetActive={() =>
                  guarded(async () => {
                    await setActiveMut.mutateAsync({
                      id: localInstance.id,
                      kind: "local",
                      name: localInstance.name,
                      baseUrl: localInstance.baseUrl,
                    });
                    notify(t("instance.switched", { name: localInstance.name }));
                  })
                }
              />
            </div>
          ) : activeTab === "colab" ? (
            <ComputeColabPanel
              colabAuthed={colabAuthed}
              stageProfiles={stageProfilesQuery.data?.profiles ?? []}
              models={modelsQuery.data?.items ?? []}
              sshKeyInfo={colabState.sshKeyInfo}
              activeTunnel={colabState.activeTunnel}
              busy={busy}
              onOpenAuthDialog={() => setDialogs((prev) => ({ ...prev, authOpen: true }))}
              onCreateSshKey={(keyName, overwrite) =>
                guarded(async () => {
                  const out = await sshKeyMut.mutateAsync({ keyName, overwrite });
                  setColabState((prev) => ({ ...prev, sshKeyInfo: out }));
                  notify(t("compute.sshCreated"));
                })
              }
              onLaunchColab={(input) =>
                guarded(async () => setMonitoredJob(await colabUpMut.mutateAsync(input)))
              }
              onStageColab={(input) =>
                guarded(async () => setMonitoredJob(await colabStageMut.mutateAsync(input)))
              }
              onOpenTunnel={(input) =>
                guarded(async () => {
                  const out = await colabTunnelMut.mutateAsync(input);
                  setColabState((prev) => ({ ...prev, activeTunnel: out }));
                  notify(t("compute.tunnelOnline", { url: out.baseUrl }));
                })
              }
              onShareColab={(sessionName, shareUrl) =>
                guarded(async () => {
                  await colabShareMut.mutateAsync({ sessionName, shareUrl });
                  setColabState((prev) => ({
                    ...prev,
                    shareUrls: { ...prev.shareUrls, [sessionName]: shareUrl },
                  }));
                  notify(t("compute.shareCreated", { session: sessionName }));
                })
              }
              onStopColab={(sessionName) =>
                guarded(async () => {
                  await colabStopMut.mutateAsync(sessionName ? { sessionName } : {});
                  setColabState((prev) => ({ ...prev, activeTunnel: null }));
                  notify(t("compute.downStopped", { sessions: sessionName || "all" }));
                })
              }
              onCopyText={handleCopyText}
            />
          ) : (
            <ComputeModelsPanel
              models={modelsQuery.data?.items ?? []}
              stageProfiles={stageProfilesQuery.data?.profiles ?? []}
              visionSpecs={visionSpecsQuery.data?.specs ?? []}
              downloadingJobs={downloadingModels}
              busy={busy}
              onScanModels={() =>
                guarded(async () => {
                  const out = await scanModelsMut.mutateAsync({});
                  notify(`${out.items.filter((m) => m.spec.installed).length}/${out.items.length}`);
                })
              }
              onVerifyModel={(id) =>
                guarded(async () => {
                  const entry = await verifyModelMut.mutateAsync({ id });
                  notify(`${entry.spec.saveAs}: OK`);
                })
              }
              onDownloadModel={(id, force) =>
                guarded(async () => {
                  const job = await downloadModelMut.mutateAsync({ id, force });
                  setMonitoredJob(job);
                  if (job.status === "queued" || job.status === "running") {
                    setDownloadingModels((prev) => ({ ...prev, [id]: job }));
                  }
                })
              }
              onDeleteModel={(id, removeFile) =>
                guarded(() => deleteModelMut.mutateAsync({ id, removeFile }).then(() => undefined))
              }
              onStageColabProfile={(stageProfile, includeDriveLoras) =>
                guarded(async () =>
                  setMonitoredJob(
                    await colabStageMut.mutateAsync({ stageProfile, includeDriveLoras }),
                  ),
                )
              }
            />
          )}
        </div>
      </div>

      <GoogleAuthDialog
        open={dialogs.authOpen}
        colabAuthed={colabAuthed}
        authFlow={colabState.authFlow}
        busy={busy}
        onOpenChange={(authOpen) => setDialogs((prev) => ({ ...prev, authOpen }))}
        onStartAuth={handleStartAuth}
        onResetAuthFlow={handleResetAuthFlow}
        onCompleteAuth={async (flowId, code) => {
          try {
            const res = await authCompleteMut.mutateAsync({ flowId, code });
            if (res.authenticated) {
              setColabState((prev) => ({ ...prev, authFlow: null }));
              notify(t("auth.success"));
            }
          } catch (err) {
            reportError(err);
          }
        }}
        onCopyText={handleCopyText}
      />

      <ComputeCreateColabDialog
        open={dialogs.createColabOpen}
        profiles={stageProfilesQuery.data?.profiles ?? []}
        models={modelsQuery.data?.items ?? []}
        busy={busy}
        onOpenChange={(createColabOpen) => setDialogs((prev) => ({ ...prev, createColabOpen }))}
        onLaunchColab={async (input) => {
          try {
            setMonitoredJob(await colabUpMut.mutateAsync(input));
          } catch (err) {
            reportError(err);
          }
        }}
      />

      <ConfirmDialog
        open={dialogs.releaseSession !== null}
        onOpenChange={(open) => {
          if (!open) setDialogs((prev) => ({ ...prev, releaseSession: null }));
        }}
        title={t("compute.confirmDownTitle")}
        description={t("compute.confirmDownDesc", {
          session: dialogs.releaseSession ?? "",
        })}
        confirmLabel={t("compute.confirmDownBtn")}
        variant="destructive"
        busy={busy}
        onConfirm={() => {
          const target = dialogs.releaseSession;
          setDialogs((prev) => ({ ...prev, releaseSession: null }));
          if (!target) return;
          void colabStopMut
            .mutateAsync({ sessionName: target })
            .then(() => notify(t("compute.downStopped", { sessions: target })))
            .catch(reportError);
        }}
      />
    </div>
  );
}
