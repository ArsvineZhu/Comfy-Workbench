import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Cloud, RefreshCw } from "lucide-react";
import { type ComputeStatusSummary, computeApi } from "@/api/compute";
import { hubQueries } from "@/api/hubQueries";
import { type ComputeTarget, type GpuPreset, isJobActiveStatus, isLoraJobKind, type JobSnapshot, type StudioSettings } from "@/api/system";
import { ActiveJobBanner } from "@/components/ActiveJobBanner";
import { ComputeColabCard } from "@/components/ComputeColabCard";
import { ComputeSidebarCards } from "@/components/ComputeLocalCard";
import { ComputeOverviewCard } from "@/components/ComputeOverviewCard";
import { GoogleAuthDialog } from "@/components/GoogleAuthDialog";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useAsyncAction } from "@/hooks/useAsyncAction";
import { type MessageKey, useI18n } from "@/i18n";
import { openExternalUrl } from "@/lib/platform";
import { DEFAULT_COMPUTE } from "@/lib/settings";
import { errorMessage } from "@/lib/utils";
import { HubPageHeader } from "./HubPageHeader";

interface ComputeViewProps {
  status: ComputeStatusSummary | null;
  settings: StudioSettings | null;
  activeJob: JobSnapshot | null;
  onRefreshStatus: () => Promise<void>;
  onUpdateSettings: (patch: Partial<StudioSettings>) => Promise<void>;
  onStartJob: (job: JobSnapshot) => void;
  onOpenConsole: () => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

const TARGET_OPTIONS: Array<{ value: ComputeTarget; labelKey: MessageKey }> = [
  { value: "cloud", labelKey: "compute.target.cloud" },
  { value: "local", labelKey: "compute.target.local" },
];

export function ComputeView({
  status,
  settings,
  activeJob,
  onRefreshStatus,
  onUpdateSettings,
  onStartJob,
  onOpenConsole,
  onNotify,
}: ComputeViewProps) {
  const { t } = useI18n();
  const [gpu, setGpu] = useState<GpuPreset>(settings?.defaultGpu ?? DEFAULT_COMPUTE.defaultGpu);
  const [profile, setProfile] = useState(settings?.defaultStageProfile ?? DEFAULT_COMPUTE.defaultStageProfile);
  const [sessionName, setSessionName] = useState("");
  const sessionTouchedRef = useRef(false);
  const profileTouchedRef = useRef(false);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const preflightQuery = useQuery(hubQueries.preflight());
  const preflight = preflightQuery.data ?? null;
  const [authOpen, setAuthOpen] = useState(false);
  const [confirmAction, setConfirmAction] = useState<"down" | "logout" | null>(null);

  const { busyKey: busy, isBusy, run } = useAsyncAction((msg) => onNotify(msg, "error"));

  const loadPreflight = () => {
    void preflightQuery.refetch();
  };

  useEffect(() => {
    if (settings) {
      setGpu(settings.defaultGpu);
      if (!profileTouchedRef.current) {
        setProfile(settings.defaultStageProfile);
      }
    }
    if (status && !sessionTouchedRef.current) {
      const firstColab = status.instances.find((i) => i.kind === "colab");
      if (firstColab) {
        setSessionName(firstColab.sessionName || firstColab.name);
      }
    }
  }, [settings, status]);

  const effectiveSession = sessionName.trim() || `comfy-${gpu.toLowerCase()}`;
  const colabInstances = (status?.instances ?? []).filter((i) => i.kind === "colab");
  const localInstances = (status?.instances ?? []).filter((i) => i.kind === "local");
  const isJobRunning = isJobActiveStatus(activeJob?.status);

  const runAction = (key: string, fn: () => Promise<void>) =>
    run(key, async () => {
      await fn();
      await onRefreshStatus();
      loadPreflight();
    });

  const openUrl = async (url: string) => {
    try {
      await openExternalUrl(url);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  return (
    <div className="flex flex-1 flex-col gap-4 min-h-0 overflow-hidden">
      <HubPageHeader icon={Cloud} title={t("compute.title")} tip={t("compute.tip")}>
        <SegmentedControl
          size="sm"
          variant="toolbar"
          kind="selection"
          aria-label={t("compute.target.label")}
          value={settings?.computeTarget ?? DEFAULT_COMPUTE.computeTarget}
          onValueChange={(value) => void onUpdateSettings({ computeTarget: value })}
          options={TARGET_OPTIONS.map((option) => ({ value: option.value, label: t(option.labelKey) }))}
        />

        <Button
          size="sm"
          variant="secondary"
          disabled={isBusy}
          onClick={() => void runAction("refresh", onRefreshStatus)}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${busy === "refresh" ? "animate-spin" : ""}`} />
          {t("common.refresh")}
        </Button>
      </HubPageHeader>

      <div className="flex-1 min-h-0 overflow-y-auto p-4">
        <div className="mx-auto max-w-[1160px] space-y-4">
          <ComputeOverviewCard
            preflight={preflight}
            status={status}
            colabCount={colabInstances.filter((i) => i.online).length}
            busy={isBusy}
            jobRunning={isJobRunning}
            onAuthAction={(authOk) => (authOk ? setConfirmAction("logout") : setAuthOpen(true))}
            onCreateSshKey={() =>
              void runAction("ssh-key", async () => {
                await computeApi.createSshKey();
                onNotify(t("compute.sshCreated"));
              })
            }
            onFetchModels={() =>
              void runAction("fetch-models", async () => {
                const { job } = await computeApi.colabFetchModels({});
                onStartJob(job);
              })
            }
          />

          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px] items-start">
            <div className="space-y-4 min-w-0">
              <ComputeColabCard
                status={status}
                gpu={gpu}
                profile={profile}
                sessionName={sessionName}
                shareUrl={shareUrl}
                busyKey={busy}
                isBusy={isBusy}
                isJobRunning={isJobRunning}
                hasColabInstances={colabInstances.length > 0}
                onChangeGpu={setGpu}
                onChangeProfile={(val) => {
                  profileTouchedRef.current = true;
                  setProfile(val);
                }}
                onCommitProfile={() => {
                  profileTouchedRef.current = false;
                  if (profile.trim()) {
                    void onUpdateSettings({ defaultStageProfile: profile.trim() });
                  }
                }}
                onChangeSessionName={(val) => {
                  sessionTouchedRef.current = true;
                  setSessionName(val);
                }}
                onUpdateSettings={onUpdateSettings}
                onStartColab={() =>
                  void runAction("up", async () => {
                    const { job } = await computeApi.colabUp({
                      gpu,
                      session: effectiveSession,
                      profile: profile.trim() || undefined,
                    });
                    onStartJob(job);
                  })
                }
                onReconnectTunnel={() =>
                  void runAction("tunnel", async () => {
                    const res = await computeApi.colabTunnel({ session: effectiveSession });
                    const url = res.url ?? "";
                    onNotify(
                      res.online
                        ? t("compute.tunnelOnline", { url })
                        : t("compute.tunnelPending", { url }),
                    );
                  })
                }
                onHotSync={() =>
                  void runAction("sync", async () => {
                    const { job } = await computeApi.colabSync({ session: effectiveSession });
                    onStartJob(job);
                  })
                }
                onCreateShare={() =>
                  void runAction("share", async () => {
                    const res = await computeApi.colabShare({ session: effectiveSession });
                    setShareUrl(res.url);
                    onNotify(t("compute.shareCreated"));
                  })
                }
                onRequestRelease={() => setConfirmAction("down")}
                onOpenUrl={(url) => void openUrl(url)}
                onNotify={(msg) => onNotify(msg)}
              />

              {activeJob && !isLoraJobKind(activeJob.kind) ? (
                <ActiveJobBanner job={activeJob} onOpenConsole={onOpenConsole} className="bg-[var(--bg-surface)] px-3.5 py-2.5" />
              ) : null}
            </div>

            <ComputeSidebarCards
              status={status}
              instances={[...colabInstances, ...localInstances]}
              isBusy={isBusy}
              isJobRunning={isJobRunning}
              onOpenUrl={(url) => void openUrl(url)}
              onStartLocal={() =>
                void runAction("local-start", async () => {
                  const res = await computeApi.localStart();
                  onNotify(
                    res.online
                      ? t("compute.localStarted", { url: res.url })
                      : t("compute.localRunning", { url: res.url }),
                  );
                })
              }
              onStopLocal={() =>
                void runAction("local-stop", async () => {
                  await computeApi.localStop();
                  onNotify(t("compute.localStopped"));
                })
              }
              onSyncLocal={() =>
                void runAction("local-sync", async () => {
                  const { job } = await computeApi.localSync();
                  onStartJob(job);
                })
              }
            />
          </div>
        </div>
      </div>

      <GoogleAuthDialog
        open={authOpen}
        onOpenChange={setAuthOpen}
        onAuthenticated={() => {
          loadPreflight();
          void onRefreshStatus();
        }}
        onNotify={onNotify}
      />

      <ConfirmDialog
        open={confirmAction !== null}
        onOpenChange={(open) => !open && setConfirmAction(null)}
        title={confirmAction === "down" ? t("compute.confirmDownTitle") : t("compute.confirmLogoutTitle")}
        description={
          confirmAction === "down"
            ? t("compute.confirmDownDesc", { session: effectiveSession })
            : t("compute.confirmLogoutDesc")
        }
        confirmLabel={confirmAction === "down" ? t("compute.confirmDownBtn") : t("compute.confirmLogoutBtn")}
        onConfirm={() => {
          if (confirmAction === "down") {
            void runAction("down", async () => {
              const res = await computeApi.colabStop({ session: effectiveSession });
              onNotify(
                res.stopped
                  ? t("compute.downStopped", { sessions: effectiveSession })
                  : t("compute.downNone"),
              );
            });
          } else if (confirmAction === "logout") {
            void runAction("auth-logout", async () => {
              await computeApi.authLogout();
              setAuthOpen(true);
            });
          }
        }}
      />
    </div>
  );
}
