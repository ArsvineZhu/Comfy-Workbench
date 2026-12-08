import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "@/api/http";
import { subscribeStudioEvents } from "@/api/studioEvents";
import { type JobSnapshot, systemApi } from "@/api/system";

const HYDRATE_TIMEOUT_MS = 8_000;
const TERMINAL_STATUSES = new Set<JobSnapshot["status"]>(["succeeded", "failed", "cancelled"]);

export function useJobPoller(onJobFinished: () => void) {
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [activeJob, setActiveJob] = useState<JobSnapshot | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [missing, setMissing] = useState(false);
  const activeJobIdRef = useRef<string | null>(null);
  const attachedJobRef = useRef<JobSnapshot | null>(null);
  const onJobFinishedRef = useRef(onJobFinished);
  onJobFinishedRef.current = onJobFinished;

  useEffect(() => {
    if (!activeJobId) {
      return;
    }
    let cancelled = false;
    let finishedNotified = false;
    let inFlight: AbortController | undefined;
    const attached = attachedJobRef.current;
    let offset = attached?.id === activeJobId ? attached.nextOffset : 0;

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
        const snap = await systemApi.getJob(activeJobId, requestedOffset, controller.signal);
        if (cancelled) return;
        setReconnecting(false);
        setActiveJob((prev) => {
          if (!prev || prev.id !== snap.id || requestedOffset === 0) {
            return snap;
          }
          return {
            ...snap,
            lines: snap.lines.length ? [...prev.lines, ...snap.lines] : prev.lines,
          };
        });
        offset = snap.nextOffset;
        if (TERMINAL_STATUSES.has(snap.status)) {
          notifyFinishedOnce();
        }
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ApiError && error.status === 404) {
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

    void hydrate(offset);

    const unsubscribe = subscribeStudioEvents({
      onStatusChange: (connected) => {
        if (cancelled) return;
        if (!connected) {
          setReconnecting(true);
        } else if (!finishedNotified) {
          setReconnecting(false);
          void hydrate(offset);
        }
      },
      onJobLog: (entry) => {
        if (cancelled || entry.jobId !== activeJobId) return;
        setActiveJob((prev) => {
          if (!prev || prev.id !== activeJobId) return prev;
          const nextLines = [...prev.lines, entry.message];
          offset = Math.max(offset, nextLines.length);
          return { ...prev, lines: nextLines, nextOffset: offset };
        });
      },
      onJobState: (ev) => {
        if (cancelled || ev.jobId !== activeJobId) return;
        setActiveJob((prev) => {
          if (!prev || prev.id !== activeJobId) return prev;
          return {
            ...prev,
            status: ev.status,
            error: ev.error ?? prev.error,
            waitingInput: ev.status === "waitingInput" || Boolean(ev.pendingPrompt),
            inputPrompt: ev.pendingPrompt?.prompt ?? (ev.status === "waitingInput" ? prev.inputPrompt : null),
            pendingPromptId: ev.pendingPrompt?.promptId ?? (ev.status === "waitingInput" ? prev.pendingPromptId : null),
            actionUrl: ev.pendingPrompt?.url ?? (ev.status === "waitingInput" ? prev.actionUrl : null),
          };
        });
        if (TERMINAL_STATUSES.has(ev.status)) {
          void hydrate(offset);
          notifyFinishedOnce();
        }
      },
    });

    return () => {
      cancelled = true;
      inFlight?.abort();
      unsubscribe();
    };
  }, [activeJobId]);

  const attachJob = useCallback((job: JobSnapshot) => {
    attachedJobRef.current = job;
    activeJobIdRef.current = job.id;
    setActiveJobId(job.id);
    setActiveJob(job);
    setReconnecting(false);
    setMissing(false);
  }, []);

  const selectJobId = useCallback((jobId: string | null) => {
    if (activeJobIdRef.current === jobId) return;
    attachedJobRef.current = null;
    activeJobIdRef.current = jobId;
    setActiveJob(null);
    setActiveJobId(jobId);
    setReconnecting(false);
    setMissing(false);
  }, []);

  return {
    activeJobId,
    activeJobIdRef,
    activeJob,
    reconnecting,
    missing,
    selectJobId,
    attachJob,
  };
}
