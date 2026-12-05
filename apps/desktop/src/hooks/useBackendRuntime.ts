import { useCallback, useEffect, useRef, useState } from "react";
import { computeApi, type ComputeStatus, type StudioInstancesResponse } from "@/api/compute";
import { formatErrorNotice, pingBackend } from "@/api/http";
import { subscribeStudioEvents } from "@/api/studioEvents";
import {
  type AppSpace,
  type JobSummary,
  type ModelStatus,
  type StudioSettings,
  type SystemInfo,
  systemApi,
} from "@/api/system";
import {
  appearanceEquals,
  type AppearanceSettings,
  extractAppearance,
  saveCachedAppearance,
} from "@/lib/appearance";
import { getBackendConfig } from "@/lib/platform";

interface UseBackendRuntimeOptions {
  space: AppSpace;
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

export function useBackendRuntime({
  space,
  prefs,
  onPrefsChange,
  activeJobIdRef,
  onDiscoverRunningJob,
  onNotify,
  messages,
}: UseBackendRuntimeOptions) {
  const [backendOnline, setBackendOnline] = useState(false);
  const [connecting, setConnecting] = useState(true);
  const [spawnError, setSpawnError] = useState<string | null>(null);
  const [systemInfo, setSystemInfo] = useState<SystemInfo | null>(null);
  const [computeStatus, setComputeStatus] = useState<ComputeStatus | null>(null);
  const [instancesState, setInstancesState] = useState<StudioInstancesResponse | null>(null);
  const [models, setModels] = useState<ModelStatus[]>([]);
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [downloadingModelId, setDownloadingModelId] = useState<string | null>(null);

  const spaceRef = useRef<AppSpace>(space);
  spaceRef.current = space;
  const prevSpaceRef = useRef<AppSpace>(space);
  const pollInFlightRef = useRef(false);
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const prefsPatchInFlightRef = useRef(0);
  const onDiscoverRef = useRef(onDiscoverRunningJob);
  onDiscoverRef.current = onDiscoverRunningJob;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const refreshInstances = useCallback(async (forceRefresh = true) => {
    try {
      const next = await computeApi.getStudioInstance(forceRefresh);
      setInstancesState(next);
    } catch {
      // Backend might still be warming up.
    }
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [info, compute, modelList, jobList] = await Promise.all([
        systemApi.getSystemInfo(),
        computeApi.getStatus().catch(() => null),
        systemApi.getModelsStatus(),
        systemApi.listJobs(),
      ]);
      setBackendOnline(true);
      setConnecting(false);
      setSystemInfo(info);
      if (compute) {
        setComputeStatus(compute);
        if (compute.studioInstance) {
          setInstancesState(compute.studioInstance);
        } else {
          void computeApi
            .getStudioInstance(true)
            .then(setInstancesState)
            .catch(() => undefined);
        }
      } else {
        void computeApi
          .getStudioInstance(true)
          .then(setInstancesState)
          .catch(() => undefined);
      }

      if (prefsPatchInFlightRef.current === 0) {
        const nextPrefs = extractAppearance(info.settings);
        if (!appearanceEquals(prefsRef.current, nextPrefs)) {
          saveCachedAppearance(nextPrefs);
          onPrefsChange(nextPrefs);
        }
      }

      setModels(modelList.models);
      setJobs(jobList.jobs);
      const running = jobList.jobs.find((j) => j.status === "running");
      if (running && !activeJobIdRef.current) {
        onDiscoverRef.current(running.id);
      }
    } catch {
      setBackendOnline(false);
    }
  }, [activeJobIdRef, onPrefsChange]);

  useEffect(() => {
    let cancelled = false;
    async function boot() {
      const cfg = await getBackendConfig();
      if (cfg.spawnError && !cancelled) {
        setSpawnError(cfg.spawnError);
        setConnecting(false);
        return;
      }
      for (let attempt = 0; attempt < 40 && !cancelled; attempt += 1) {
        const up = await pingBackend().catch(() => false);
        if (up) {
          if (!cancelled) {
            setBackendOnline(true);
            setConnecting(false);
            await refreshAll();
          }
          return;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!cancelled) {
        await refreshAll();
      }
    }
    void boot();
    return () => {
      cancelled = true;
    };
  }, [refreshAll]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) {
        return;
      }
      if (pollInFlightRef.current) {
        return;
      }
      pollInFlightRef.current = true;
      const task = spaceRef.current === "studio" ? refreshInstances(false) : refreshAll();
      void task.finally(() => {
        pollInFlightRef.current = false;
      });
    }, 15000);
    return () => window.clearInterval(timer);
  }, [refreshAll, refreshInstances]);

  useEffect(() => {
    const prev = prevSpaceRef.current;
    prevSpaceRef.current = space;
    if (prev !== "hub" && space === "hub" && backendOnline && !pollInFlightRef.current) {
      pollInFlightRef.current = true;
      void refreshAll().finally(() => {
        pollInFlightRef.current = false;
      });
    }
  }, [backendOnline, refreshAll, space]);

  useEffect(() => {
    return subscribeStudioEvents({
      onInstanceStatus: (state) => {
        setInstancesState(state);
      },
    });
  }, []);

  const handleSelectInstance = useCallback(async (url: string | null) => {
    try {
      const res = await computeApi.selectStudioInstance(url);
      setInstancesState(res);
      onNotifyRef.current(
        res.active.online ? messagesRef.current.instanceSwitched(res.active.name) : messagesRef.current.instanceOffline,
      );
    } catch (err) {
      const notice = formatErrorNotice(err);
      onNotifyRef.current(notice.message, "error", notice.detail);
    }
  }, []);

  const handlePrefsPatch = useCallback(
    (patch: Partial<AppearanceSettings>) => {
      const next = { ...prefsRef.current, ...patch };
      prefsRef.current = next;
      saveCachedAppearance(next);
      onPrefsChange(next);
      prefsPatchInFlightRef.current += 1;
      void systemApi
        .updateSettings(patch)
        .then((res) => {
          setSystemInfo((prev) => (prev ? { ...prev, settings: res.settings } : prev));
        })
        .catch(() => undefined)
        .finally(() => {
          prefsPatchInFlightRef.current = Math.max(0, prefsPatchInFlightRef.current - 1);
        });
    },
    [onPrefsChange],
  );

  const handleUpdateSettings = useCallback(async (patch: Partial<StudioSettings>) => {
    prefsPatchInFlightRef.current += 1;
    try {
      const res = await systemApi.updateSettings(patch);
      setSystemInfo((prev) => (prev ? { ...prev, settings: res.settings } : prev));
    } catch (err) {
      const notice = formatErrorNotice(err);
      onNotifyRef.current(notice.message, "error", notice.detail);
    } finally {
      prefsPatchInFlightRef.current = Math.max(0, prefsPatchInFlightRef.current - 1);
    }
  }, []);

  const handleDownloadModel = useCallback(
    async (id: string) => {
      setDownloadingModelId(id);
      try {
        await systemApi.downloadModel(id);
        await refreshAll();
        onNotifyRef.current(messagesRef.current.modelsDone);
      } catch (err) {
        const notice = formatErrorNotice(err);
        onNotifyRef.current(notice.message, "error", notice.detail);
      } finally {
        setDownloadingModelId(null);
      }
    },
    [refreshAll],
  );

  const refreshJobsList = useCallback(() => {
    void systemApi
      .listJobs()
      .then((res) => setJobs(res.jobs))
      .catch(() => undefined);
  }, []);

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
    refreshAll,
    refreshInstances,
    refreshJobsList,
    handleSelectInstance,
    handlePrefsPatch,
    handleUpdateSettings,
    handleDownloadModel,
  };
}
