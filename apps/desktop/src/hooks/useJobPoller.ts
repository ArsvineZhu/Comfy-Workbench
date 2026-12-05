import { useCallback, useEffect, useRef, useState } from "react";
import { type JobSnapshot, systemApi } from "@/api/system";

const MAX_TRANSIENT_ERRORS = 5;

export function useJobPoller(onJobFinished: () => void) {
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [activeJob, setActiveJob] = useState<JobSnapshot | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  activeJobIdRef.current = activeJobId;

  const jobOffsetRef = useRef(0);
  const onJobFinishedRef = useRef(onJobFinished);
  onJobFinishedRef.current = onJobFinished;

  useEffect(() => {
    if (!activeJobId) {
      return;
    }
    let cancelled = false;
    let consecutiveErrors = 0;
    jobOffsetRef.current = 0;

    const poll = async () => {
      while (!cancelled) {
        try {
          const snap = await systemApi.getJob(activeJobId, jobOffsetRef.current);
          if (cancelled) {
            return;
          }
          consecutiveErrors = 0;
          setActiveJob((prev) => {
            if (!prev || prev.id !== snap.id || jobOffsetRef.current === 0) {
              return snap;
            }
            return { ...snap, lines: [...prev.lines, ...snap.lines] };
          });
          jobOffsetRef.current = snap.nextOffset;
          if (snap.status !== "running") {
            onJobFinishedRef.current();
            return;
          }
        } catch {
          consecutiveErrors += 1;
          if (consecutiveErrors >= MAX_TRANSIENT_ERRORS) {
            return;
          }
        }
        const backoffMs = consecutiveErrors > 0 ? Math.min(4000, 650 * 2 ** (consecutiveErrors - 1)) : 650;
        await new Promise((r) => setTimeout(r, backoffMs));
      }
    };

    void poll();
    return () => {
      cancelled = true;
    };
  }, [activeJobId]);

  const attachJob = useCallback((job: JobSnapshot) => {
    jobOffsetRef.current = job.nextOffset;
    setActiveJobId(job.id);
    setActiveJob(job);
  }, []);

  return {
    activeJobId,
    activeJobIdRef,
    activeJob,
    selectJobId: setActiveJobId,
    attachJob,
  };
}
