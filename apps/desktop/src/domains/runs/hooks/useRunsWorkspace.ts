import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BatchView, JobView, RunInputItem, RunView } from "@comfy-workbench/protocol";
import { callOp, subscribeEvents } from "../../../infra/ipc";
import { useOpMutation, useOpQuery } from "../../../infra/query";
import {
  filterOutputsByStage,
  formatRunsError,
  isActiveRunState,
  useRunsText,
  type OutputStageFilter,
  type RunStateFilter,
} from "../model/runModels";

const EMPTY_RUNS: readonly RunView[] = [];
const EMPTY_BATCHES: readonly BatchView[] = [];
const EMPTY_JOBS: readonly JobView[] = [];
const EMPTY_INPUTS: readonly RunInputItem[] = [];

export interface RunsNotice {
  readonly id: number;
  readonly message: string;
  readonly tone: "default" | "error";
}

interface RunsFilterSelectionState {
  readonly viewMode: "runs" | "batches";
  readonly searchQuery: string;
  readonly stageFilter: OutputStageFilter;
  readonly stateFilter: RunStateFilter;
  readonly selectedSubmissionId: string | null;
  readonly selectedBatchId: string | null;
}

function normalizeRunInputsPayload(raw: unknown): readonly RunInputItem[] {
  if (Array.isArray(raw)) return raw as readonly RunInputItem[];
  if (raw && typeof raw === "object") {
    const maybeInputs = (raw as { inputs?: unknown }).inputs;
    if (Array.isArray(maybeInputs)) return maybeInputs as readonly RunInputItem[];
  }
  return EMPTY_INPUTS;
}

export function useRunsWorkspace() {
  const { t } = useRunsText();
  const [filterSelection, setFilterSelection] = useState<RunsFilterSelectionState>({
    viewMode: "runs",
    searchQuery: "",
    stageFilter: "all",
    stateFilter: "all",
    selectedSubmissionId: null,
    selectedBatchId: null,
  });
  const [liveJobsByResourceId, setLiveJobsByResourceId] = useState<
    Readonly<Record<string, JobView>>
  >({});
  const [notice, setNotice] = useState<RunsNotice | null>(null);

  const { viewMode, searchQuery, stageFilter, stateFilter, selectedSubmissionId, selectedBatchId } =
    filterSelection;

  const setViewMode = useCallback((next: "runs" | "batches") => {
    setFilterSelection((prev) => ({ ...prev, viewMode: next }));
  }, []);
  const setSearchQuery = useCallback((next: string) => {
    setFilterSelection((prev) => ({ ...prev, searchQuery: next }));
  }, []);
  const setStageFilter = useCallback((next: OutputStageFilter) => {
    setFilterSelection((prev) => ({ ...prev, stageFilter: next }));
  }, []);
  const setStateFilter = useCallback((next: RunStateFilter) => {
    setFilterSelection((prev) => ({ ...prev, stateFilter: next }));
  }, []);
  const setSelectedSubmissionId = useCallback((next: string | null) => {
    setFilterSelection((prev) => ({ ...prev, selectedSubmissionId: next }));
  }, []);
  const setSelectedBatchId = useCallback((next: string | null) => {
    setFilterSelection((prev) => ({ ...prev, selectedBatchId: next }));
  }, []);

  const noticeSeqRef = useRef(0);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const notify = useCallback((message: string, tone: "default" | "error" = "default") => {
    if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
    const id = ++noticeSeqRef.current;
    setNotice({ id, message, tone });
    noticeTimerRef.current = setTimeout(() => {
      setNotice((cur) => (cur?.id === id ? null : cur));
      noticeTimerRef.current = null;
    }, 4000);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  const runsListQuery = useOpQuery("runs.list", { limit: 150 });
  const batchesListQuery = useOpQuery("batches.list", { limit: 60 });
  const jobsListQuery = useOpQuery("job.list", { limit: 100 });

  const runs = Array.isArray(runsListQuery.data?.runs) ? runsListQuery.data.runs : EMPTY_RUNS;
  const batches = Array.isArray(batchesListQuery.data?.batches)
    ? batchesListQuery.data.batches
    : EMPTY_BATCHES;
  const jobs = Array.isArray(jobsListQuery.data) ? jobsListQuery.data : EMPTY_JOBS;

  const jobsByResourceId = useMemo(() => {
    const map = new Map<string, JobView>();
    for (const j of jobs) {
      if (j.resource?.id && !map.has(j.resource.id)) map.set(j.resource.id, j);
    }
    for (const [resId, liveJob] of Object.entries(liveJobsByResourceId)) {
      map.set(resId, liveJob);
    }
    return map;
  }, [jobs, liveJobsByResourceId]);

  const filteredRuns = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return runs.filter((run) => {
      if (stateFilter === "active" && !isActiveRunState(run.state)) return false;
      if (stateFilter === "succeeded" && run.state !== "succeeded") return false;
      if (
        stateFilter === "failed" &&
        run.state !== "failed" &&
        run.state !== "cancelled" &&
        run.state !== "interrupted"
      ) {
        return false;
      }
      if (
        stageFilter !== "all" &&
        run.outputs.length > 0 &&
        filterOutputsByStage(run.outputs, stageFilter).length === 0
      ) {
        return false;
      }
      if (!q) return true;
      return (
        run.title.toLowerCase().includes(q) ||
        run.submissionId.toLowerCase().includes(q) ||
        run.workflowId.toLowerCase().includes(q) ||
        run.instanceName.toLowerCase().includes(q) ||
        run.positive.toLowerCase().includes(q) ||
        String(run.params?.["seed"] ?? "").includes(q)
      );
    });
  }, [runs, searchQuery, stageFilter, stateFilter]);

  const activeRunIndex = filteredRuns.findIndex((r) => r.submissionId === selectedSubmissionId);
  const selectedRunSummary =
    (activeRunIndex >= 0 ? filteredRuns[activeRunIndex] : filteredRuns[0]) ?? null;
  const previousRun =
    (activeRunIndex >= 0 ? filteredRuns[activeRunIndex + 1] : filteredRuns[1]) ?? null;
  const selectedRunId = selectedRunSummary?.submissionId ?? "";

  const selectedRunDetailQuery = useOpQuery(
    "runs.get",
    { submissionId: selectedRunId },
    { enabled: Boolean(selectedRunId) },
  );
  const selectedRunInputsQuery = useOpQuery(
    "runs.inputs",
    { submissionId: selectedRunId },
    { enabled: Boolean(selectedRunId) },
  );

  const selectedRun =
    selectedRunDetailQuery.data &&
    typeof selectedRunDetailQuery.data.submissionId === "string" &&
    Array.isArray(selectedRunDetailQuery.data.outputs)
      ? selectedRunDetailQuery.data
      : selectedRunSummary;
  const selectedRunInputs = normalizeRunInputsPayload(selectedRunInputsQuery.data);

  const activeBatchSummary = batches.find((b) => b.id === selectedBatchId) ?? batches[0] ?? null;
  const activeBatchId = activeBatchSummary?.id ?? "";
  const selectedBatchDetailQuery = useOpQuery(
    "batches.get",
    { id: activeBatchId },
    { enabled: viewMode === "batches" && Boolean(activeBatchId) },
  );
  const selectedBatch =
    selectedBatchDetailQuery.data && Array.isArray(selectedBatchDetailQuery.data.items)
      ? selectedBatchDetailQuery.data
      : activeBatchSummary;

  const refetchAll = useCallback(async () => {
    await Promise.allSettled([
      runsListQuery.refetch(),
      batchesListQuery.refetch(),
      jobsListQuery.refetch(),
      selectedRunId ? selectedRunDetailQuery.refetch() : Promise.resolve(),
      selectedRunId ? selectedRunInputsQuery.refetch() : Promise.resolve(),
      viewMode === "batches" && activeBatchId
        ? selectedBatchDetailQuery.refetch()
        : Promise.resolve(),
    ]);
  }, [
    activeBatchId,
    batchesListQuery,
    jobsListQuery,
    runsListQuery,
    selectedBatchDetailQuery,
    selectedRunDetailQuery,
    selectedRunId,
    selectedRunInputsQuery,
    viewMode,
  ]);

  const refetchAllRef = useRef(refetchAll);
  refetchAllRef.current = refetchAll;

  useEffect(() => {
    return subscribeEvents((ev) => {
      if (ev.event.kind === "jobUpdated") {
        const job = ev.event.job;
        const isGeneration =
          job.resource?.kind === "run" ||
          job.kind === "generation.run" ||
          job.kind === "generation.run.remote" ||
          job.kind === "generation.batch";
        if (!isGeneration) return;
        const key = job.resource?.id ?? job.id;
        setLiveJobsByResourceId((prev) => ({ ...prev, [key]: job }));
        if (
          job.status === "succeeded" ||
          job.status === "failed" ||
          job.status === "cancelled" ||
          job.status === "interrupted"
        ) {
          void refetchAllRef.current();
        }
        return;
      }
      if (
        (ev.event.kind === "resourceChanged" || ev.event.kind === "resourceDeleted") &&
        ev.event.resource.kind === "run"
      ) {
        void refetchAllRef.current();
      }
    });
  }, []);

  const cancelRunMutation = useOpMutation("runs.cancel", {
    invalidateTopics: ["runs"],
    onSuccess: () => {
      void refetchAll();
    },
    onError: (err) => notify(formatRunsError(err), "error"),
  });

  const deleteRunMutation = useOpMutation("runs.delete", {
    invalidateTopics: ["runs"],
    onSuccess: (res) => {
      setFilterSelection((prev) =>
        prev.selectedSubmissionId === res?.submissionId
          ? { ...prev, selectedSubmissionId: null }
          : prev,
      );
      notify(t("prompts.toast.runDeleted"));
      void refetchAll();
    },
    onError: (err) => notify(formatRunsError(err), "error"),
  });

  const cancelBatchMutation = useOpMutation("runs.cancelBatch", {
    invalidateTopics: ["batches", "runs"],
    onSuccess: () => {
      void refetchAll();
    },
    onError: (err) => notify(formatRunsError(err), "error"),
  });

  const refreshSingleRun = useCallback(
    async (submissionId: string) => {
      try {
        await callOp("runs.get", { submissionId });
        await refetchAllRef.current();
      } catch (err) {
        notify(formatRunsError(err), "error");
      }
    },
    [notify],
  );

  const activeGenerationJobs = useMemo(() => {
    const list: JobView[] = [];
    for (const job of jobsByResourceId.values()) {
      if (
        (job.kind.startsWith("generation.") || job.resource?.kind === "run") &&
        (job.status === "running" || job.status === "queued" || job.status === "awaitingApproval")
      ) {
        list.push(job);
      }
    }
    return list;
  }, [jobsByResourceId]);

  return {
    viewMode,
    setViewMode,
    searchQuery,
    setSearchQuery,
    stageFilter,
    setStageFilter,
    stateFilter,
    setStateFilter,
    runs,
    filteredRuns,
    selectedRun,
    previousRun,
    selectedRunInputs,
    setSelectedSubmissionId,
    batches,
    selectedBatch,
    setSelectedBatchId,
    jobsByResourceId,
    activeGenerationJobs,
    loading: runsListQuery.isFetching || batchesListQuery.isFetching,
    error: runsListQuery.error ?? batchesListQuery.error ?? null,
    notice,
    dismissNotice: () => setNotice(null),
    notify,
    refetchAll,
    refreshSingleRun,
    cancelRun: (submissionId: string) => cancelRunMutation.mutate({ submissionId }),
    deleteRun: (submissionId: string) => deleteRunMutation.mutate({ submissionId }),
    cancelBatch: (id: string) => cancelBatchMutation.mutate({ id }),
    mutating:
      cancelRunMutation.isPending || deleteRunMutation.isPending || cancelBatchMutation.isPending,
  };
}
