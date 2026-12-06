import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "@/api/http";
import { type JobSnapshot, systemApi } from "@/api/system";

const POLL_TIMEOUT_MS = 8_000;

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
    let consecutiveErrors = 0;
    let inFlight: AbortController | undefined;
    const attached = attachedJobRef.current;
    let offset = attached?.id === activeJobId ? attached.nextOffset : 0;

    const poll = async () => {
      while (!cancelled) {
        try {
          const requestedOffset = offset;
          const controller = new AbortController();
          inFlight = controller;
          const timer = window.setTimeout(() => controller.abort(), POLL_TIMEOUT_MS);
          let snap: JobSnapshot;
          try {
            snap = await systemApi.getJob(activeJobId, requestedOffset, controller.signal);
          } finally {
            window.clearTimeout(timer);
            if (inFlight === controller) inFlight = undefined;
          }
          if (cancelled) {
            return;
          }
          consecutiveErrors = 0;
          setReconnecting(false);
          setActiveJob((prev) => {
            if (!prev || prev.id !== snap.id || requestedOffset === 0) {
              return snap;
            }
            return { ...snap, lines: snap.lines.length ? [...prev.lines, ...snap.lines] : prev.lines };
          });
          offset = snap.nextOffset;
          if (snap.status !== "running") {
            onJobFinishedRef.current();
            return;
          }
        } catch (error) {
          if (cancelled) return;
          if (error instanceof ApiError && error.status === 404) {
            setReconnecting(false);
            setMissing(true);
            onJobFinishedRef.current();
            return;
          }
          consecutiveErrors += 1;
          setReconnecting(true);
        }
        const backoffMs = consecutiveErrors > 0 ? Math.min(4000, 650 * 2 ** (consecutiveErrors - 1)) : 650;
        await new Promise((r) => setTimeout(r, backoffMs));
      }
    };

    void poll();
    return () => {
      cancelled = true;
      inFlight?.abort();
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
