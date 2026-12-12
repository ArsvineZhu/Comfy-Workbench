import { useCallback, useEffect, useRef, useState } from "react";
import { WorkbenchHttpError } from "@/api/http";
import { subscribeStudioEvents } from "@/api/studioEvents";
import { fetchJobSnapshot, type JobSnapshot, type JobSummary, withJobLogs } from "@/api/system";
import { JobLogStore } from "./jobLogStore";

const HYDRATE_TIMEOUT_MS = 8_000;
const TERMINAL_STATUSES = new Set<JobSnapshot["status"]>(["succeeded", "failed", "cancelled"]);

function stripJobLines(snap: JobSnapshot): JobSnapshot {
  return snap.lines.length === 0 ? snap : { ...snap, lines: [] };
}

export function useJobPoller(onJobFinished: () => void) {
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [activeJob, setActiveJob] = useState<JobSnapshot | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [missing, setMissing] = useState(false);
  const activeJobIdRef = useRef<string | null>(null);
  const logStoreRef = useRef<JobLogStore | null>(null);
  if (!logStoreRef.current) {
    logStoreRef.current = new JobLogStore();
  }
  const logStore = logStoreRef.current;
  const onJobFinishedRef = useRef(onJobFinished);
  onJobFinishedRef.current = onJobFinished;

  useEffect(() => {
    if (!activeJobId) {
      return;
    }
    let cancelled = false;
    let finishedNotified = false;
    let inFlight: AbortController | undefined;

    const notifyFinishedOnce = () => {
      if (!finishedNotified) {
        finishedNotified = true;
        onJobFinishedRef.current();
      }
    };

    const hydrate = async (requestedOffset: number) => {
      if (cancelled) return;
      inFlight?.abort();
      const controller = new AbortController();
      inFlight = controller;
      const timer = window.setTimeout(() => controller.abort(), HYDRATE_TIMEOUT_MS);
      try {
        const snap = await fetchJobSnapshot(activeJobId, requestedOffset, controller.signal);
        if (cancelled) return;
        setReconnecting(false);
        logStore.mergeHydrated(snap.id, snap.lines, requestedOffset, snap.nextOffset);
        setActiveJob(stripJobLines(snap));
        if (TERMINAL_STATUSES.has(snap.status)) {
          notifyFinishedOnce();
        }
      } catch (error) {
        if (cancelled) return;
        if (error instanceof WorkbenchHttpError && error.status === 404) {
          setReconnecting(false);
          setMissing(true);
          notifyFinishedOnce();
          return;
        }
        setReconnecting(true);
      } finally {
        window.clearTimeout(timer);
        if (inFlight === controller) inFlight = undefined;
      }
    };

    void hydrate(logStore.getOffset(activeJobId));

    const unsubscribe = subscribeStudioEvents({
      onStatusChange: (connected) => {
        if (cancelled) return;
        if (!connected) {
          setReconnecting(true);
        } else if (!finishedNotified) {
          setReconnecting(false);
          void hydrate(logStore.getOffset(activeJobId));
        }
      },
      onJobLog: (entry) => {
        if (cancelled || entry.jobId !== activeJobId) return;
        logStore.appendLive(activeJobId, entry.message);
      },
      onJobProgress: (ev) => {
        if (cancelled || ev.jobId !== activeJobId) return;
        setActiveJob((prev) => (prev && prev.id === activeJobId ? { ...prev, progress: ev.progress } : prev));
      },
      onJobState: (ev) => {
        if (cancelled || ev.jobId !== activeJobId) return;
        setActiveJob((prev) => {
          if (!prev || prev.id !== activeJobId) return prev;
          return {
            ...prev,
            status: ev.status,
            error: ev.error ?? prev.error,
            pendingPrompt: ev.pendingPrompt ?? (ev.status === "waitingInput" ? prev.pendingPrompt : undefined),
          };
        });
        if (TERMINAL_STATUSES.has(ev.status)) {
          logStore.flush();
          void hydrate(logStore.getOffset(activeJobId));
          notifyFinishedOnce();
        }
      },
    });

    return () => {
      cancelled = true;
      inFlight?.abort();
      unsubscribe();
    };
  }, [activeJobId, logStore]);

  const attachJob = useCallback((rawJob: JobSummary | JobSnapshot) => {
    const job = "lines" in rawJob ? rawJob : withJobLogs(rawJob);
    logStore.reset(job.id, job.lines, job.nextOffset);
    activeJobIdRef.current = job.id;
    setActiveJobId(job.id);
    setActiveJob(stripJobLines(job));
    setReconnecting(false);
    setMissing(false);
  }, [logStore]);

  const selectJobId = useCallback((jobId: string | null) => {
    if (activeJobIdRef.current === jobId) return;
    logStore.reset(jobId);
    activeJobIdRef.current = jobId;
    setActiveJob(null);
    setActiveJobId(jobId);
    setReconnecting(false);
    setMissing(false);
  }, [logStore]);

  return {
    activeJobId,
    activeJobIdRef,
    activeJob,
    logStore,
    reconnecting,
    missing,
    selectJobId,
    attachJob,
  };
}
