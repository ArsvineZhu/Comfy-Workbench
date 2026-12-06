import { useCallback, useEffect, useRef, useState } from "react";
import { isCancelledError, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { computeApi, type ComputeStatus, type StudioInstancesResponse } from "@/api/compute";
import { formatErrorNotice, pingBackend } from "@/api/http";
import { hubKeys, hubQueries } from "@/api/hubQueries";
import { subscribeStudioEvents } from "@/api/studioEvents";
import {
  type AppSpace,
  type HubTab,
  type JobSummary,
  type ModelStatus,
  type StudioSettings,
  type SystemInfo,
  systemApi,
} from "@/api/system";
import { appearanceEquals, saveCachedAppearance } from "@/lib/appearance";
import { getBackendConfig } from "@/lib/platform";
import { type AppearanceSettings, selectAppearance } from "@/lib/settings";
import { invalidateStudioMedia, studioKeys } from "@/studio/queryKeys";

interface UseBackendRuntimeOptions {
  space: AppSpace;
  hubTab: HubTab;
  prefs: AppearanceSettings;
  onPrefsChange: React.Dispatch<React.SetStateAction<AppearanceSettings>>;
  activeJobIdRef: React.RefObject<string | null>;
  onDiscoverRunningJob: (jobId: string) => void;
  onNotify: (msg: string, tone?: "default" | "error", detail?: string) => void;
  messages: {
    modelsDone: string;
    instanceSwitched: (name: string) => string;
    instanceOffline: string;
  };
}

const SYSTEM_QUERY = ["runtime", "system"] as const;
const INSTANCE_QUERY = ["runtime", "instances"] as const;

export function useBackendRuntime({
  space,
  hubTab,
  prefs,
  onPrefsChange,
  activeJobIdRef,
  onDiscoverRunningJob,
  onNotify,
  messages,
}: UseBackendRuntimeOptions) {
  const queryClient = useQueryClient();
  const needsComputeStatus = space === "hub" && hubTab === "compute";
  const [backendOnline, setBackendOnline] = useState(false);
  const [connecting, setConnecting] = useState(true);
  const [spawnError, setSpawnError] = useState<string | null>(null);
  const [systemInfo, setSystemInfo] = useState<SystemInfo | null>(null);
  const [computeStatus, setComputeStatus] = useState<ComputeStatus | null>(null);
  const { data: instancesState = null } = useQuery<StudioInstancesResponse>({ queryKey: INSTANCE_QUERY, enabled: false });
  const [models, setModels] = useState<ModelStatus[]>([]);
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [downloadingModelId, setDownloadingModelId] = useState<string | null>(null);

  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const settingsWrites = useRef({ revision: 0, pending: 0 });
  const confirmedSettings = useRef<StudioSettings | null>(null);
  const { mutateAsync: saveSettings } = useMutation({
    mutationFn: systemApi.updateSettings,
    scope: { id: "workbench-settings" },
  });
  const { mutateAsync: selectInstance } = useMutation({
    mutationFn: computeApi.selectStudioInstance,
    scope: { id: "workbench-instance" },
  });
  const onDiscoverRef = useRef(onDiscoverRunningJob);
  onDiscoverRef.current = onDiscoverRunningJob;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const applyPrefs = useCallback((next: AppearanceSettings) => {
    if (appearanceEquals(prefsRef.current, next)) return;
    prefsRef.current = next;
    saveCachedAppearance(next);
    onPrefsChange(next);
  }, [onPrefsChange]);

  const publishInstances = useCallback((state: StudioInstancesResponse) => {
    void queryClient.cancelQueries({ queryKey: INSTANCE_QUERY });
    queryClient.setQueryData(INSTANCE_QUERY, state);
  }, [queryClient]);

  const refreshInstances = useCallback(async (forceRefresh = false) => {
    try {
      if (forceRefresh) await queryClient.cancelQueries({ queryKey: INSTANCE_QUERY });
      await queryClient.fetchQuery({
        queryKey: INSTANCE_QUERY,
        queryFn: ({ signal }) => computeApi.getStudioInstance(forceRefresh, signal),
        staleTime: forceRefresh ? 0 : 2_000,
      });
    } catch {
      // Backend might still be warming up.
    }
  }, [queryClient]);

  const refreshSystem = useCallback(async () => {
    if (settingsWrites.current.pending > 0) return;
    const revision = settingsWrites.current.revision;
    try {
      const info = await queryClient.fetchQuery({
        queryKey: SYSTEM_QUERY,
        queryFn: systemApi.getSystemInfo,
        staleTime: 0,
      });
      setBackendOnline(true);
      if (settingsWrites.current.pending === 0 && revision === settingsWrites.current.revision) {
        confirmedSettings.current = info.settings;
        applyPrefs(selectAppearance(info.settings));
      }
      setSystemInfo({ ...info, settings: confirmedSettings.current ?? info.settings });
    } catch (err) {
      if (!isCancelledError(err)) setBackendOnline(false);
    } finally {
      setConnecting(false);
    }
  }, [applyPrefs, queryClient]);

  const refreshJobsList = useCallback(async (force = true) => {
    try {
      const { jobs } = await queryClient.fetchQuery({
        queryKey: ["runtime", "jobs"],
        queryFn: systemApi.listJobs,
        staleTime: force ? 0 : 2_000,
      });
      setJobs(jobs);
      const running = jobs.find((job) => job.status === "running");
      if (running && !activeJobIdRef.current) {
        onDiscoverRef.current(running.id);
      }
    } catch {
      // A failed job list must not take the workbench offline.
    }
  }, [activeJobIdRef, queryClient]);

  const refreshModels = useCallback(async (force = false) => {
    try {
      const { models } = await queryClient.fetchQuery({
        queryKey: ["runtime", "local-models"],
        queryFn: systemApi.getModelsStatus,
        staleTime: force ? 0 : 30_000,
      });
      setModels(models);
    } catch {
      // The last successful scan remains useful when a model directory is unavailable.
    }
  }, [queryClient]);

  const refreshCompute = useCallback(async (force = true) => {
    try {
      const options = hubQueries.computeStatus();
      const status = await queryClient.fetchQuery({
        ...options,
        staleTime: force ? 0 : options.staleTime,
      });
      setComputeStatus(status);
    } catch {
      // Studio stays available when compute status cannot be refreshed.
    }
  }, [queryClient]);

  const refreshEnvironment = useCallback(async (force = false) => {
    await Promise.all([
      refreshSystem(), refreshModels(force), refreshInstances(force), refreshJobsList(force),
    ]);
  }, [refreshInstances, refreshJobsList, refreshModels, refreshSystem]);

  useEffect(() => {
    let cancelled = false;
    async function boot() {
      try {
        const cfg = await getBackendConfig();
        if (cancelled) return;
        if (cfg.spawnError) {
          setSpawnError(cfg.spawnError);
          setConnecting(false);
          return;
        }
        for (let attempt = 0; !cfg.baseUrl && attempt < 40 && !cancelled; attempt += 1) {
          if (await pingBackend().catch(() => false)) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        if (!cancelled) {
          void refreshSystem();
          void refreshInstances();
          void refreshJobsList(false);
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
  }, [refreshInstances, refreshJobsList, refreshSystem]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden || connecting || spawnError) {
        return;
      }
      void refreshSystem();
      void refreshInstances();
      if (needsComputeStatus) {
        void refreshCompute();
      }
      if (activeJobIdRef.current || needsComputeStatus) {
        void refreshJobsList(false);
      }
    }, 15000);
    return () => window.clearInterval(timer);
  }, [activeJobIdRef, connecting, needsComputeStatus, refreshCompute, refreshInstances, refreshJobsList, refreshSystem, spawnError]);

  useEffect(() => {
    if (needsComputeStatus && backendOnline) {
      void refreshCompute(false);
    }
  }, [backendOnline, needsComputeStatus, refreshCompute]);

  useEffect(() => {
    return subscribeStudioEvents({
      onInstanceStatus: publishInstances,
      onBatchStatus: ({ outputChanged }) => {
        void queryClient.invalidateQueries({ queryKey: studioKeys.batches }, { cancelRefetch: false });
        if (outputChanged) {
          void queryClient.invalidateQueries({ queryKey: hubKeys.runs });
          void invalidateStudioMedia(queryClient, "output");
        }
      },
    });
  }, [publishInstances, queryClient]);

  const handleSelectInstance = useCallback(async (url: string | null) => {
    try {
      const res = await selectInstance(url);
      publishInstances(res);
      onNotifyRef.current(
        res.active.online ? messagesRef.current.instanceSwitched(res.active.name) : messagesRef.current.instanceOffline,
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
      const { settings } = await saveSettings(patch);
      confirmedSettings.current = settings;
      setSystemInfo((prev) => (prev ? { ...prev, settings } : prev));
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
        await systemApi.downloadModel(id);
        await refreshModels(true);
        onNotifyRef.current(messagesRef.current.modelsDone);
      } catch (err) {
        const notice = formatErrorNotice(err);
        onNotifyRef.current(notice.message, "error", notice.detail);
      } finally {
        setDownloadingModelId(null);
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
    refreshEnvironment,
    refreshCompute,
    refreshJobsList,
    handleSelectInstance,
    handlePrefsPatch,
    handleUpdateSettings,
    handleDownloadModel,
  };
}
