import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { agentKeys } from "@/api/agentQueries";
import type { StudioInstancesResponse } from "@/api/compute";
import { establishBrowserAuthSession, formatErrorNotice, pingBackend, workbenchApi } from "@/api/http";
import { hubKeys, hubQueries } from "@/api/hubQueries";
import { invalidateStudioMedia, studioKeys } from "@/api/media";
import { subscribeStudioEvents } from "@/api/studioEvents";
import {
  type AppSpace,
  fetchSystemInfo,
  type HubTab,
  type JobSummary,
  type ModelEntry,
  type StudioSettings,
  type SystemInfo,
  updateStudioSettings,
} from "@/api/system";
import { appearanceEquals, saveCachedAppearance } from "@/lib/appearance";
import { getBackendConfig, restartBackend } from "@/lib/platform";
import { type AppearanceSettings, selectAppearance } from "@/lib/settings";

interface UseBackendRuntimeOptions {
  space: AppSpace;
  hubTab: HubTab;
  prefs: AppearanceSettings;
  onPrefsChange: React.Dispatch<React.SetStateAction<AppearanceSettings>>;
  activeJobIdRef: React.RefObject<string | null>;
  onDiscoverRunningJob: (jobId: string) => void;
  onStartJob?: (job: JobSummary) => void;
  onNotify: (msg: string, tone?: "default" | "error", detail?: string) => void;
  pingDelaysMs?: readonly number[];
  messages: {
    modelsDone: string;
    modelVerifyOk: (name: string) => string;
    modelVerifyFailed: (name: string, status: string) => string;
    instanceSwitched: (name: string) => string;
    instanceOffline: string;
  };
}

const DEFAULT_PING_DELAYS_MS = [300, 300, 300, 500, 500, 500, 1000, 1000, 1000, 1000, 1000, 1000] as const;

const SYSTEM_QUERY = ["runtime", "system"] as const;
const INSTANCE_QUERY = ["runtime", "instances"] as const;
const JOBS_QUERY = ["runtime", "jobs"] as const;
const MODELS_QUERY = ["runtime", "local-models"] as const;
const NO_MODELS: ModelEntry[] = [];
const NO_JOBS: JobSummary[] = [];

export function useBackendRuntime({
  space,
  hubTab,
  prefs,
  onPrefsChange,
  activeJobIdRef,
  onDiscoverRunningJob,
  onStartJob,
  onNotify,
  pingDelaysMs = DEFAULT_PING_DELAYS_MS,
  messages,
}: UseBackendRuntimeOptions) {
  const queryClient = useQueryClient();
  const needsComputeStatus = space === "hub" && hubTab === "compute";
  const [bootReady, setBootReady] = useState(false);
  const [bootAttempt, setBootAttempt] = useState(0);
  const [connecting, setConnecting] = useState(true);
  const [spawnError, setSpawnError] = useState<string | null>(null);
  const [downloadingModelId, setDownloadingModelId] = useState<string | null>(null);
  const [verifyingModelId, setVerifyingModelId] = useState<string | null>(null);

  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const settingsWrites = useRef({ revision: 0, pending: 0 });
  const confirmedSettings = useRef<StudioSettings | null>(null);
  const onDiscoverRef = useRef(onDiscoverRunningJob);
  onDiscoverRef.current = onDiscoverRunningJob;
  const onStartJobRef = useRef(onStartJob);
  onStartJobRef.current = onStartJob;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const pingDelaysRef = useRef(pingDelaysMs);
  pingDelaysRef.current = pingDelaysMs;

  const systemQuery = useQuery<SystemInfo>({
    queryKey: SYSTEM_QUERY,
    queryFn: fetchSystemInfo,
    enabled: bootReady && !spawnError,
    staleTime: 30_000,
  });

  const instancesQuery = useQuery<StudioInstancesResponse>({
    queryKey: INSTANCE_QUERY,
    queryFn: ({ signal }) => workbenchApi.compute.status(signal),
    enabled: bootReady && !spawnError,
    staleTime: 10_000,
  });

  const jobsQuery = useQuery<JobSummary[]>({
    queryKey: JOBS_QUERY,
    queryFn: ({ signal }) => workbenchApi.jobs.listJobs(100, signal),
    enabled: bootReady && !spawnError,
    staleTime: 10_000,
  });

  const modelsQuery = useQuery<ModelEntry[]>({
    queryKey: MODELS_QUERY,
    queryFn: async ({ signal }) => (await workbenchApi.models.listModels(signal)).entries,
    enabled: bootReady && !spawnError,
    staleTime: 30_000,
  });

  const computeQuery = useQuery({
    ...hubQueries.computeStatus(),
    enabled: bootReady && !spawnError && needsComputeStatus,
  });

  const backendOnline = bootReady && !spawnError && !systemQuery.isError && Boolean(systemQuery.data);
  const systemInfo = systemQuery.data
    ? { ...systemQuery.data, settings: confirmedSettings.current ?? systemQuery.data.settings }
    : null;
  const instancesState = instancesQuery.data ?? null;
  const models = modelsQuery.data ?? NO_MODELS;
  const jobs = jobsQuery.data ?? NO_JOBS;
  const computeStatus = computeQuery.data ?? null;

  const { mutateAsync: saveSettings } = useMutation({
    mutationFn: updateStudioSettings,
    scope: { id: "workbench-settings" },
  });
  const { mutateAsync: selectInstance } = useMutation({
    mutationFn: (url: string | null) => workbenchApi.compute.setActiveInstance(url ?? ""),
    scope: { id: "workbench-instance" },
  });

  const applyPrefs = useCallback((next: AppearanceSettings) => {
    if (appearanceEquals(prefsRef.current, next)) return;
    prefsRef.current = next;
    saveCachedAppearance(next);
    onPrefsChange(next);
  }, [onPrefsChange]);

  useEffect(() => {
    const serverSettings = systemQuery.data?.settings;
    if (!serverSettings) return;
    setConnecting(false);
    if (settingsWrites.current.pending === 0) {
      confirmedSettings.current = serverSettings;
      applyPrefs(selectAppearance(serverSettings));
    }
  }, [applyPrefs, systemQuery.data]);

  useEffect(() => {
    if (systemQuery.isError) {
      setConnecting(false);
    }
  }, [systemQuery.isError]);

  useEffect(() => {
    const running = jobs.find((job) => job.status === "running" || job.status === "waitingInput");
    if (running && !activeJobIdRef.current) {
      onDiscoverRef.current(running.id);
    }
  }, [activeJobIdRef, jobs]);

  const publishInstances = useCallback((state: StudioInstancesResponse) => {
    void queryClient.cancelQueries({ queryKey: INSTANCE_QUERY });
    queryClient.setQueryData(INSTANCE_QUERY, state);
  }, [queryClient]);

  const refreshInstances = useCallback(async (forceRefresh = false) => {
    try {
      if (forceRefresh) await queryClient.cancelQueries({ queryKey: INSTANCE_QUERY });
      await queryClient.fetchQuery({
        queryKey: INSTANCE_QUERY,
        queryFn: ({ signal }) => workbenchApi.compute.status(signal),
        staleTime: forceRefresh ? 0 : 2_000,
      });
    } catch {
      // Backend might still be warming up.
    }
  }, [queryClient]);

  const refreshSystem = useCallback(async () => {
    if (settingsWrites.current.pending > 0) return;
    await queryClient.invalidateQueries({ queryKey: SYSTEM_QUERY });
  }, [queryClient]);

  const refreshJobsList = useCallback(async (force = true) => {
    try {
      await queryClient.fetchQuery({
        queryKey: JOBS_QUERY,
        queryFn: ({ signal }) => workbenchApi.jobs.listJobs(100, signal),
        staleTime: force ? 0 : 2_000,
      });
    } catch {
      // A failed job list must not take the workbench offline.
    }
  }, [queryClient]);

  const refreshModels = useCallback(async (force = false) => {
    try {
      await queryClient.fetchQuery({
        queryKey: MODELS_QUERY,
        queryFn: async ({ signal }) => (await workbenchApi.models.listModels(signal)).entries,
        staleTime: force ? 0 : 30_000,
      });
    } catch {
      // Keep last successful scan visible when directory is unavailable.
    }
  }, [queryClient]);

  const refreshCompute = useCallback(async (force = true) => {
    try {
      const options = hubQueries.computeStatus();
      await queryClient.fetchQuery({
        ...options,
        staleTime: force ? 0 : options.staleTime,
      });
    } catch {
      // Studio stays available when compute status cannot be refreshed.
    }
  }, [queryClient]);

  const refreshEnvironment = useCallback(async (force = false) => {
    await Promise.all([
      refreshSystem(),
      refreshModels(force),
      refreshInstances(force),
      refreshJobsList(force),
    ]);
  }, [refreshInstances, refreshJobsList, refreshModels, refreshSystem]);

  useEffect(() => {
    let cancelled = false;
    async function boot() {
      setConnecting(true);
      setSpawnError(null);
      try {
        const cfg = bootAttempt > 0 ? await restartBackend() : await getBackendConfig();
        if (cancelled) return;
        if (cfg.spawnError) {
          setSpawnError(cfg.spawnError);
          setConnecting(false);
          return;
        }
        if (!cfg.baseUrl) {
          let reachable = false;
          for (const delayMs of pingDelaysRef.current) {
            if (cancelled) return;
            if (await pingBackend().catch(() => false)) {
              reachable = true;
              break;
            }
            if (delayMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
          }
          if (!cancelled && !reachable) {
            reachable = await pingBackend().catch(() => false);
          }
          if (cancelled) return;
          if (!reachable) {
            setSpawnError("无法连接到本地后端服务，请先启动 comfy-workbench-server 或通过桌面端启动");
            setConnecting(false);
            return;
          }
        }
        if (cancelled) return;
        await establishBrowserAuthSession();
        if (!cancelled) {
          setBootReady(true);
        }
      } catch (err) {
        if (!cancelled) {
          setSpawnError(formatErrorNotice(err).message);
          setConnecting(false);
        }
      }
    }
    void boot();
    return () => {
      cancelled = true;
    };
  }, [bootAttempt]);

  const retryBoot = useCallback(() => {
    setBootReady(false);
    setBootAttempt((attempt) => attempt + 1);
  }, []);

  useEffect(() => {
    if (!bootReady || spawnError) return;
    return subscribeStudioEvents({
      onStatusChange: (connected) => {
        if (connected) {
          void queryClient.invalidateQueries({ queryKey: INSTANCE_QUERY });
          void queryClient.invalidateQueries({ queryKey: JOBS_QUERY });
        }
      },
      onInstanceChanged: () => {
        void queryClient.invalidateQueries({ queryKey: INSTANCE_QUERY });
        void queryClient.invalidateQueries({ queryKey: hubQueries.computeStatus().queryKey });
      },
      onSettingsChanged: () => {
        if (settingsWrites.current.pending === 0) {
          void queryClient.invalidateQueries({ queryKey: SYSTEM_QUERY });
        }
      },
      onJobState: (ev) => {
        void queryClient.invalidateQueries({ queryKey: JOBS_QUERY });
        if (ev.status === "succeeded") {
          void queryClient.invalidateQueries({ queryKey: MODELS_QUERY });
        }
        if (ev.status === "succeeded" || ev.status === "failed" || ev.status === "cancelled") {
          void queryClient.invalidateQueries({ queryKey: INSTANCE_QUERY });
          void queryClient.invalidateQueries({ queryKey: hubQueries.computeStatus().queryKey });
          if (ev.kind === "loraTag" || ev.kind === "loraWatermarkScan") {
            void queryClient.invalidateQueries({ queryKey: hubKeys.loraProjectPrefix });
            if (ev.kind === "loraWatermarkScan") {
              void queryClient.invalidateQueries({ queryKey: hubKeys.watermarksPrefix });
            }
          }
        }
      },
      onBatchStatus: ({ outputChanged }) => {
        void queryClient.invalidateQueries({ queryKey: studioKeys.batches }, { cancelRefetch: false });
        if (outputChanged) {
          void queryClient.invalidateQueries({ queryKey: hubKeys.runs });
          void invalidateStudioMedia(queryClient, "output");
        }
      },
      onRunUpdated: () => {
        void queryClient.invalidateQueries({ queryKey: hubKeys.runs });
      },
      onCollectionUpdated: ({ collectionId }) => {
        void queryClient.invalidateQueries({ queryKey: studioKeys.collections });
        void queryClient.invalidateQueries({ queryKey: studioKeys.collection(collectionId) });
      },
      onAgentGrantChanged: () => {
        void queryClient.invalidateQueries({ queryKey: agentKeys.grants() });
        void queryClient.invalidateQueries({ queryKey: agentKeys.tokens });
        void queryClient.invalidateQueries({ queryKey: agentKeys.auditPrefix });
      },
      onAgentProposalCreated: () => {
        void queryClient.invalidateQueries({ queryKey: agentKeys.proposals() });
      },
    });
  }, [bootReady, queryClient, spawnError]);

  const handleSelectInstance = useCallback(async (url: string | null) => {
    try {
      const res = await selectInstance(url);
      publishInstances(res);
      onNotifyRef.current(
        res.active?.online ? messagesRef.current.instanceSwitched(res.active.name) : messagesRef.current.instanceOffline,
      );
    } catch (err) {
      const notice = formatErrorNotice(err);
      onNotifyRef.current(notice.message, "error", notice.detail);
    }
  }, [publishInstances, selectInstance]);

  const handleUpdateSettings = useCallback(async (patch: Partial<StudioSettings>) => {
    settingsWrites.current.revision++;
    settingsWrites.current.pending++;
    void queryClient.cancelQueries({ queryKey: SYSTEM_QUERY });
    try {
      const settings = await saveSettings(patch);
      confirmedSettings.current = settings;
      queryClient.setQueryData<SystemInfo>(SYSTEM_QUERY, (prev) => (prev ? { ...prev, settings } : prev));
    } catch (err) {
      const notice = formatErrorNotice(err);
      onNotifyRef.current(notice.message, "error", notice.detail);
    } finally {
      settingsWrites.current.pending--;
      if (settingsWrites.current.pending === 0 && confirmedSettings.current) {
        applyPrefs(selectAppearance(confirmedSettings.current));
      }
    }
  }, [applyPrefs, queryClient, saveSettings]);

  const handlePrefsPatch = useCallback((patch: Partial<AppearanceSettings>) => {
    applyPrefs({ ...prefsRef.current, ...patch });
    void handleUpdateSettings(patch);
  }, [applyPrefs, handleUpdateSettings]);

  const handleDownloadModel = useCallback(
    async (id: string) => {
      setDownloadingModelId(id);
      try {
        const job = await workbenchApi.models.downloadModel(id);
        if (job.status === "succeeded") {
          await refreshModels(true);
          onNotifyRef.current(messagesRef.current.modelsDone);
        } else {
          onStartJobRef.current?.(job);
        }
      } catch (err) {
        const notice = formatErrorNotice(err);
        onNotifyRef.current(notice.message, "error", notice.detail);
      } finally {
        setDownloadingModelId(null);
      }
    },
    [refreshModels],
  );

  const handleVerifyModel = useCallback(
    async (id: string): Promise<ModelEntry | null> => {
      setVerifyingModelId(id);
      try {
        const verified = await workbenchApi.models.verifyModel(id);
        await refreshModels(true);
        if (verified.status === "OK") {
          onNotifyRef.current(messagesRef.current.modelVerifyOk(verified.name));
        } else {
          onNotifyRef.current(messagesRef.current.modelVerifyFailed(verified.name, verified.status), "error");
        }
        return verified;
      } catch (err) {
        const notice = formatErrorNotice(err);
        onNotifyRef.current(notice.message, "error", notice.detail);
        return null;
      } finally {
        setVerifyingModelId(null);
      }
    },
    [refreshModels],
  );

  return {
    backendOnline,
    connecting,
    spawnError,
    systemInfo,
    computeStatus,
    instancesState,
    models,
    jobs,
    downloadingModelId,
    verifyingModelId,
    refreshEnvironment,
    refreshCompute,
    refreshJobsList,
    retryBoot,
    handleSelectInstance,
    handlePrefsPatch,
    handleUpdateSettings,
    handleDownloadModel,
    handleVerifyModel,
  };
}
