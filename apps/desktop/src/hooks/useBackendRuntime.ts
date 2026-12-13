import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ComputeStatusSummary, ErrorCode, ModelEntry } from "@comfy-workbench/protocol";
import { establishBrowserAuthSession, formatErrorNotice, pingBackend, workbenchApi } from "@/api/http";
import { runtimeKeys } from "@/api/hubQueries";
import { invalidateRuntimeQueryKeysForEvent, subscribeStudioEvents } from "@/api/studioEvents";
import {
  type AppSpace,
  fetchSystemInfo,
  type HubTab,
  type JobSummary,
  type StudioSettings,
  type SystemInfo,
  updateStudioSettings,
} from "@/api/system";
import { type MessageKey, type Translate, useI18n } from "@/i18n";
import { appearanceEquals, type AppearanceSettings, saveCachedAppearance, selectAppearance } from "@/lib/appearance";
import { getBackendConfig, restartBackend } from "@/lib/platform";

export interface NotifyErrorMeta {
  code?: ErrorCode;
  traceId?: string;
  retryable?: boolean;
}

interface UseBackendRuntimeOptions {
  space: AppSpace;
  hubTab: HubTab;
  prefs: AppearanceSettings;
  onPrefsChange: React.Dispatch<React.SetStateAction<AppearanceSettings>>;
  activeJobIdRef: React.RefObject<string | null>;
  onDiscoverRunningJob: (jobId: string) => void;
  onStartJob?: (job: JobSummary) => void;
  onNotify: (msg: string, tone?: "default" | "error", detail?: string, meta?: NotifyErrorMeta) => void;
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

const NO_MODELS: ModelEntry[] = [];
const NO_JOBS: JobSummary[] = [];

const SIDECAR_ERROR_KEYS: Record<string, MessageKey> = {
  E_SIDECAR_LOCK: "runtime.error.sidecarLock",
  E_SIDECAR_STOPPING: "runtime.error.sidecarStopping",
  E_SIDECAR_START: "runtime.error.sidecarSpawnFailed",
  E_SIDECAR_EXITED: "runtime.error.sidecarExited",
  E_SIDECAR_TIMEOUT: "runtime.error.sidecarTimeout",
  E_SIDECAR_BINARY: "runtime.error.serverBinaryMissing",
  E_SIDECAR_TOKEN: "runtime.error.sidecarToken",
  E_SIDECAR_DATA_DIR: "runtime.error.sidecarDataDir",
  E_SIDECAR_HOME: "runtime.error.sidecarHome",
};

function localizeSidecarError(raw: string, t: Translate): string {
  const code = raw.trim().match(/^([A-Z0-9_]+)/)?.[1] ?? "";
  return t(SIDECAR_ERROR_KEYS[code] ?? "runtime.error.sidecarSpawnFailed");
}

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
  const { t } = useI18n();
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
  const tRef = useRef(t);
  tRef.current = t;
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
    queryKey: runtimeKeys.system,
    queryFn: fetchSystemInfo,
    enabled: bootReady && !spawnError,
    staleTime: 30_000,
  });

  const schemaRef = useRef(systemQuery.data?.schema);
  schemaRef.current = systemQuery.data?.schema;

  const instancesQuery = useQuery<ComputeStatusSummary>({
    queryKey: runtimeKeys.instances,
    queryFn: ({ signal }) => workbenchApi.compute.status(signal),
    enabled: bootReady && !spawnError,
    staleTime: 10_000,
  });

  const jobsQuery = useQuery<JobSummary[]>({
    queryKey: runtimeKeys.jobs,
    queryFn: ({ signal }) => workbenchApi.jobs.listJobs(100, signal),
    enabled: bootReady && !spawnError,
    staleTime: 10_000,
  });

  const modelsQuery = useQuery<ModelEntry[]>({
    queryKey: runtimeKeys.localModels,
    queryFn: async ({ signal }) => (await workbenchApi.models.listModels(signal)).entries,
    enabled: bootReady && !spawnError,
    staleTime: 30_000,
  });

  const backendOnline = bootReady && !spawnError && !systemQuery.isError && Boolean(systemQuery.data);
  const systemInfo = systemQuery.data
    ? { ...systemQuery.data, settings: confirmedSettings.current ?? systemQuery.data.settings }
    : null;
  const instancesState = instancesQuery.data ?? null;
  const models = modelsQuery.data ?? NO_MODELS;
  const jobs = jobsQuery.data ?? NO_JOBS;
  const computeStatus = instancesState;

  const { mutateAsync: saveSettings } = useMutation({
    mutationFn: (patch: Partial<StudioSettings>) => updateStudioSettings(patch, schemaRef.current),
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
      applyPrefs(selectAppearance(serverSettings, systemQuery.data?.schema));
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

  const publishInstances = useCallback((state: ComputeStatusSummary) => {
    void queryClient.cancelQueries({ queryKey: runtimeKeys.instances });
    queryClient.setQueryData(runtimeKeys.instances, state);
  }, [queryClient]);

  const refreshInstances = useCallback(async (forceRefresh = false) => {
    try {
      if (forceRefresh) await queryClient.cancelQueries({ queryKey: runtimeKeys.instances });
      await queryClient.fetchQuery({
        queryKey: runtimeKeys.instances,
        queryFn: ({ signal }) => workbenchApi.compute.status(signal),
        staleTime: forceRefresh ? 0 : 2_000,
      });
    } catch {
      // Backend might still be warming up.
    }
  }, [queryClient]);

  const refreshSystem = useCallback(async () => {
    if (settingsWrites.current.pending > 0) return;
    await queryClient.invalidateQueries({ queryKey: runtimeKeys.system });
  }, [queryClient]);

  const refreshJobsList = useCallback(async (force = true) => {
    try {
      await queryClient.fetchQuery({
        queryKey: runtimeKeys.jobs,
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
        queryKey: runtimeKeys.localModels,
        queryFn: async ({ signal }) => (await workbenchApi.models.listModels(signal)).entries,
        staleTime: force ? 0 : 30_000,
      });
    } catch {
      // Keep last successful scan visible when directory is unavailable.
    }
  }, [queryClient]);

  const refreshCompute = useCallback(async (force = true) => {
    await refreshInstances(force);
  }, [refreshInstances]);

  useEffect(() => {
    if (bootReady && !spawnError && needsComputeStatus) {
      void queryClient.invalidateQueries({ queryKey: runtimeKeys.instances });
    }
  }, [bootReady, needsComputeStatus, queryClient, spawnError]);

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
          setSpawnError(localizeSidecarError(cfg.spawnError, tRef.current));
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
            setSpawnError(tRef.current("runtime.error.unreachable"));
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
          setSpawnError(formatErrorNotice(err, tRef.current).message);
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
          void queryClient.invalidateQueries({ queryKey: runtimeKeys.instances });
          void queryClient.invalidateQueries({ queryKey: runtimeKeys.jobs });
        }
      },
      onDomainEvent: (tagged) => {
        invalidateRuntimeQueryKeysForEvent(queryClient, tagged.event, {
          hasPendingSettingsWrite: settingsWrites.current.pending > 0,
        });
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
      const notice = formatErrorNotice(err, tRef.current);
      onNotifyRef.current(notice.message, "error", notice.detail, notice);
    }
  }, [publishInstances, selectInstance]);

  const handleUpdateSettings = useCallback(async (patch: Partial<StudioSettings>) => {
    settingsWrites.current.revision++;
    settingsWrites.current.pending++;
    void queryClient.cancelQueries({ queryKey: runtimeKeys.system });
    try {
      const settings = await saveSettings(patch);
      confirmedSettings.current = settings;
      queryClient.setQueryData<SystemInfo>(runtimeKeys.system, (prev) => (prev ? { ...prev, settings } : prev));
    } catch (err) {
      const notice = formatErrorNotice(err, tRef.current);
      onNotifyRef.current(notice.message, "error", notice.detail, notice);
    } finally {
      settingsWrites.current.pending--;
      if (settingsWrites.current.pending === 0 && confirmedSettings.current) {
        applyPrefs(selectAppearance(confirmedSettings.current, schemaRef.current));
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
        const notice = formatErrorNotice(err, tRef.current);
        onNotifyRef.current(notice.message, "error", notice.detail, notice);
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
        const notice = formatErrorNotice(err, tRef.current);
        onNotifyRef.current(notice.message, "error", notice.detail, notice);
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
