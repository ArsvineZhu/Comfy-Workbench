import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { type ComputePreflight, type ComputeStatus, computeApi } from "@/api/compute";
import type { ComputeTarget, GpuPreset, JobSnapshot, StudioSettings } from "@/api/system";
import { ActiveJobBanner } from "@/components/ActiveJobBanner";
import { ComputeColabCard } from "@/components/ComputeColabCard";
import { ComputeSidebarCards } from "@/components/ComputeLocalCard";
import { ComputeOverviewCard } from "@/components/ComputeOverviewCard";
import { GoogleAuthDialog } from "@/components/GoogleAuthDialog";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { InfoTip } from "@/components/ui/tooltip";
import { useAsyncAction } from "@/hooks/useAsyncAction";
import { type MessageKey, useI18n } from "@/i18n";
import { openExternalUrl } from "@/lib/platform";
import { cn, errorMessage } from "@/lib/utils";

interface ComputeViewProps {
  status: ComputeStatus | null;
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
  activeJob,
  onRefreshStatus,
  onUpdateSettings,
  onStartJob,
  onOpenConsole,
  onNotify,
}: ComputeViewProps) {
  const { t } = useI18n();
  const [gpu, setGpu] = useState<GpuPreset>(status?.defaultGpu ?? "L4");
  const [profile, setProfile] = useState(status?.defaultStageProfile ?? "cunnylite");
  const [sessionName, setSessionName] = useState("");
  const sessionTouchedRef = useRef(false);
  const profileTouchedRef = useRef(false);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [preflight, setPreflight] = useState<ComputePreflight | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [confirmAction, setConfirmAction] = useState<"down" | "logout" | null>(null);

  const { busyKey: busy, isBusy, run } = useAsyncAction((msg) => onNotify(msg, "error"));

  const loadPreflight = () => {
    void computeApi
      .getPreflight()
      .then((res) => setPreflight(res))
      .catch(() => undefined);
  };

  useEffect(() => {
    loadPreflight();
  }, []);

  useEffect(() => {
    if (!status) {
      return;
    }
    setGpu(status.defaultGpu);
    if (!profileTouchedRef.current) {
      setProfile(status.defaultStageProfile);
    }
    if (!sessionTouchedRef.current) {
      const firstColab = status.instances.find((i) => i.kind === "colab");
      if (firstColab) {
        setSessionName(firstColab.name);
      }
    }
  }, [status]);

  const effectiveSession = sessionName.trim() || `comfy-${gpu.toLowerCase()}`;
  const colabInstances = (status?.instances ?? []).filter((i) => i.kind === "colab");
  const localInstances = (status?.instances ?? []).filter((i) => i.kind === "local");
  const isJobRunning = activeJob?.status === "running";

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
    <div className="flex flex-1 flex-col min-h-0 overflow-hidden">
      <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)]/80 px-4">
        <div className="flex items-center gap-2">
          <h1 className="text-sm font-semibold tracking-tight">{t("compute.title")}</h1>
          <InfoTip text={t("compute.tip")} />
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex items-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-0.5">
            {TARGET_OPTIONS.map((opt) => {
              const active = (status?.defaultTarget ?? "cloud") === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => void onUpdateSettings({ computeTarget: opt.value })}
                  className={cn(
                    "rounded px-2.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
                    active
                      ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                      : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                  )}
                >
                  {t(opt.labelKey)}
                </button>
              );
            })}
          </div>

          <Button
            size="sm"
            variant="secondary"
            disabled={isBusy}
            onClick={() => void runAction("refresh", onRefreshStatus)}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy === "refresh" ? "animate-spin" : ""}`} />
            {t("common.refresh")}
          </Button>
        </div>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto p-4">
        <div className="mx-auto max-w-[1160px] space-y-4">
          <ComputeOverviewCard
            preflight={preflight}
            status={status}
            colabCount={colabInstances.length}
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
                    onNotify(
                      res.online
                        ? t("compute.tunnelOnline", { url: res.url })
                        : t("compute.tunnelPending", { url: res.url }),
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

              {activeJob && !activeJob.kind.startsWith("lora-") ? (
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
                    res.alreadyRunning
                      ? t("compute.localRunning", { url: res.url })
                      : t("compute.localStarted", { url: res.url }),
                  );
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
              const res = await computeApi.colabDown({ session: effectiveSession });
              onNotify(
                res.stopped.length > 0
                  ? t("compute.downStopped", { sessions: res.stopped.join(", ") })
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
