import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type {
  ControlField,
  JobProgress,
  JobView,
  PreviewCompileOutput,
  PromptBasePreset,
  PromptCollection,
  PromptScene,
  RunOutputItem,
  RunView,
} from "@comfy-workbench/protocol";
import { callOp, subscribeEvents } from "../../../infra/ipc";
import {
  opQueryKey,
  selectActiveComputeInstance,
  useOpMutation,
  useOpQuery,
} from "../../../infra/query";
import { formatWorkbenchErrorMessage, resolveLivePreviewUrl } from "../model/studioText";
import {
  findWorkflowControl,
  resolveEffectiveInputAssets,
  resolveMergedOverridesForSubmit,
} from "../model/workflowBindings";

export interface StudioNodeFailure {
  readonly promptId?: string;
  readonly nodeId?: string;
  readonly nodeType?: string;
  readonly exceptionType?: string;
  readonly exceptionMessage?: string;
  readonly traceback?: readonly string[];
}

function parseNodeFailureFromRecord(raw: unknown): StudioNodeFailure | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const nodeId = typeof obj["nodeId"] === "string" ? obj["nodeId"] : undefined;
  const nodeType = typeof obj["nodeType"] === "string" ? obj["nodeType"] : undefined;
  const exceptionType = typeof obj["exceptionType"] === "string" ? obj["exceptionType"] : undefined;
  const exceptionMessage =
    typeof obj["exceptionMessage"] === "string" ? obj["exceptionMessage"] : undefined;
  const promptId = typeof obj["promptId"] === "string" ? obj["promptId"] : undefined;
  const traceback = Array.isArray(obj["traceback"])
    ? obj["traceback"].filter((line): line is string => typeof line === "string")
    : undefined;
  if (!nodeId && !nodeType && !exceptionType && !exceptionMessage) return null;
  return {
    ...(promptId ? { promptId } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(nodeType ? { nodeType } : {}),
    ...(exceptionType ? { exceptionType } : {}),
    ...(exceptionMessage ? { exceptionMessage } : {}),
    ...(traceback && traceback.length > 0 ? { traceback } : {}),
  };
}

function extractJobNodeFailure(job: JobView | null, run: RunView | null): StudioNodeFailure | null {
  const fromRun = parseNodeFailureFromRecord(run?.nodeError);
  if (fromRun) return fromRun;
  const fromJob = parseNodeFailureFromRecord(job?.error?.params?.["nodeError"]);
  if (fromJob) return fromJob;
  if (run?.error?.message) {
    return {
      ...(run.error.code ? { exceptionType: run.error.code } : {}),
      exceptionMessage: run.error.message,
    };
  }
  return null;
}

const STAGE_ORDER: Readonly<Record<string, number>> = {
  final: 0,
  hires: 1,
  refined: 2,
  base: 3,
  saved: 4,
  wash: 5,
  pose: 6,
  preview: 7,
};

function orderOutputs(outputs: readonly RunOutputItem[]): RunOutputItem[] {
  return [...outputs].sort((a, b) => {
    const ra = STAGE_ORDER[a.stage] ?? 9;
    const rb = STAGE_ORDER[b.stage] ?? 9;
    return ra !== rb ? ra - rb : a.position - b.position;
  });
}

interface StudioRunParamsState {
  readonly selectedWorkflowOverride: string;
  readonly randomSeed: boolean;
  readonly pinnedSeed: number | null;
  readonly batchCount: number;
}

interface StudioExecutionState {
  readonly submitting: boolean;
  readonly activeSubmissionId: string | null;
  readonly activeBatchId: string | null;
  readonly liveJob: JobView | null;
  readonly liveProgress: JobProgress | null;
  readonly livePreviewSha: string | null;
  readonly latestRun: RunView | null;
  readonly lastNodeFailure: StudioNodeFailure | null;
}

export function useStudioGeneration(options: {
  collection: PromptCollection | null;
  scene: PromptScene | null;
  preset: PromptBasePreset | null;
  compiled: PreviewCompileOutput;
  workflowMissingMessage: string;
  onNotify: (message: string, tone?: "default" | "error") => void;
}) {
  const { collection, scene, preset, compiled, workflowMissingMessage, onNotify } = options;
  const queryClient = useQueryClient();
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  const [runParams, setRunParams] = useState<StudioRunParamsState>({
    selectedWorkflowOverride: "",
    randomSeed: true,
    pinnedSeed: null,
    batchCount: 1,
  });
  const [execution, setExecution] = useState<StudioExecutionState>({
    submitting: false,
    activeSubmissionId: null,
    activeBatchId: null,
    liveJob: null,
    liveProgress: null,
    livePreviewSha: null,
    latestRun: null,
    lastNodeFailure: null,
  });

  const { selectedWorkflowOverride, randomSeed, pinnedSeed, batchCount } = runParams;
  const {
    submitting,
    activeSubmissionId,
    activeBatchId,
    liveJob,
    liveProgress,
    livePreviewSha,
    latestRun,
    lastNodeFailure,
  } = execution;

  const activeSubIdRef = useRef<string | null>(null);
  activeSubIdRef.current = activeSubmissionId;
  const activeBatchIdRef = useRef<string | null>(null);
  activeBatchIdRef.current = activeBatchId;
  const liveJobIdRef = useRef<string | null>(null);

  const workflowsQuery = useOpQuery("workflows.list", {});
  const mediaModelsQuery = useOpQuery("assets.studioMedia.models", {});
  const modelCatalogQuery = useOpQuery("models.list", {});
  const computeStatusQuery = useOpQuery("compute.status", {});

  const submitSingleMut = useOpMutation("runs.submit", {
    invalidateDomains: ["runs", "jobs"],
  });
  const submitBatchMut = useOpMutation("runs.submitBatch", {
    invalidateDomains: ["runs", "jobs"],
  });
  const cancelRunMut = useOpMutation("runs.cancel", {
    invalidateDomains: ["runs", "jobs"],
  });
  const cancelBatchMut = useOpMutation("runs.cancelBatch", {
    invalidateDomains: ["runs", "jobs"],
  });

  const workflows = useMemo(
    () => (Array.isArray(workflowsQuery.data?.workflows) ? workflowsQuery.data.workflows : []),
    [workflowsQuery.data?.workflows],
  );

  const { checkpointChoices, loraChoices } = useMemo(() => {
    const ckpts = new Set<string>();
    const loras = new Set<string>();
    for (const c of mediaModelsQuery.data?.checkpoints ?? []) ckpts.add(c);
    for (const l of mediaModelsQuery.data?.loras ?? []) loras.add(l);
    for (const item of modelCatalogQuery.data?.items ?? []) {
      const dest = item.spec.dest.toLowerCase();
      if (dest.includes("checkpoint")) {
        ckpts.add(item.spec.saveAs);
      } else if (dest.includes("lora")) {
        loras.add(item.spec.saveAs);
      }
    }
    return {
      checkpointChoices: [...ckpts].sort(),
      loraChoices: [...loras].sort(),
    };
  }, [mediaModelsQuery.data, modelCatalogQuery.data]);

  const setSelectedWorkflowOverride = useCallback((next: string) => {
    setRunParams((prev) => ({ ...prev, selectedWorkflowOverride: next }));
  }, []);
  const setRandomSeed = useCallback((next: boolean) => {
    setRunParams((prev) => ({ ...prev, randomSeed: next }));
  }, []);
  const setPinnedSeed = useCallback((next: number | null) => {
    setRunParams((prev) => ({ ...prev, pinnedSeed: next }));
  }, []);
  const setBatchCount = useCallback((next: number) => {
    setRunParams((prev) => ({ ...prev, batchCount: next }));
  }, []);

  const effectiveWorkflowName = useMemo(() => {
    if (collection?.workflowName) return collection.workflowName;
    if (selectedWorkflowOverride && workflows.some((w) => w.name === selectedWorkflowOverride)) {
      return selectedWorkflowOverride;
    }
    return workflows[0]?.name ?? "";
  }, [collection?.workflowName, selectedWorkflowOverride, workflows]);

  const activeWorkflowDetailQuery = useOpQuery(
    "workflows.detail",
    { name: effectiveWorkflowName },
    { enabled: Boolean(effectiveWorkflowName) },
  );

  const controls = useMemo<readonly ControlField[]>(
    () =>
      effectiveWorkflowName && Array.isArray(activeWorkflowDetailQuery.data?.controls)
        ? activeWorkflowDetailQuery.data.controls
        : [],
    [activeWorkflowDetailQuery.data?.controls, effectiveWorkflowName],
  );

  const fetchControlsForWorkflow = useCallback(
    async (name: string): Promise<readonly ControlField[]> => {
      if (!name) return [];
      try {
        const detail = await queryClient.fetchQuery({
          queryKey: opQueryKey("workflows.detail", { name }),
          queryFn: () => callOp("workflows.detail", { name }),
        });
        return Array.isArray(detail?.controls) ? detail.controls : [];
      } catch {
        return [];
      }
    },
    [queryClient],
  );

  const refreshModelsCatalog = useCallback(async () => {
    await Promise.all([
      workflowsQuery.refetch(),
      mediaModelsQuery.refetch(),
      modelCatalogQuery.refetch(),
      computeStatusQuery.refetch(),
    ]);
  }, [computeStatusQuery, mediaModelsQuery, modelCatalogQuery, workflowsQuery]);

  const fetchAndApplyRunSnapshot = useCallback(
    async (submissionId: string, terminalJob?: JobView) => {
      try {
        const run = await queryClient.fetchQuery({
          queryKey: opQueryKey("runs.get", { submissionId }),
          queryFn: () => callOp("runs.get", { submissionId }),
          staleTime: 0,
        });
        if (!run || typeof run.submissionId !== "string") return;
        const failure = extractJobNodeFailure(terminalJob ?? null, run);
        const isTerminalRun =
          run.state === "succeeded" || run.state === "failed" || run.state === "cancelled";
        if (run.state === "failed" && !terminalJob?.error?.message && run.error?.message) {
          onNotifyRef.current(run.error.message, "error");
        }
        setExecution((prev) => ({
          ...prev,
          latestRun: run,
          ...(failure ? { lastNodeFailure: failure } : {}),
          ...(isTerminalRun && activeSubIdRef.current === submissionId
            ? { activeSubmissionId: null, liveProgress: null, livePreviewSha: null }
            : {}),
        }));
      } catch {
        // Run record may have been deleted.
      }
    },
    [queryClient],
  );

  useEffect(() => {
    return subscribeEvents((ev) => {
      if (ev.event.kind === "jobUpdated") {
        const job = ev.event.job;
        const isRunJob =
          job.resource?.kind === "run" ||
          job.kind === "generation.run" ||
          job.kind === "generation.run.remote" ||
          job.kind === "generation.batch";
        if (!isRunJob) return;
        const resId = job.resource?.id ?? "";
        const matchesActive =
          (liveJobIdRef.current !== null && job.id === liveJobIdRef.current) ||
          (activeSubIdRef.current !== null && resId === activeSubIdRef.current) ||
          (activeBatchIdRef.current !== null && resId === activeBatchIdRef.current) ||
          (activeSubIdRef.current === null &&
            activeBatchIdRef.current === null &&
            (job.status === "running" || job.status === "queued"));
        if (!matchesActive) return;

        const isTerminal =
          job.status === "succeeded" ||
          job.status === "failed" ||
          job.status === "cancelled" ||
          job.status === "interrupted";
        liveJobIdRef.current = isTerminal ? null : job.id;
        const nodeFail =
          isTerminal && job.status === "failed" ? extractJobNodeFailure(job, null) : null;
        const clearActiveBatch = Boolean(
          isTerminal && activeBatchIdRef.current && resId === activeBatchIdRef.current,
        );
        const clearActiveRun = Boolean(
          isTerminal &&
          ((activeSubIdRef.current !== null && resId === activeSubIdRef.current) ||
            (activeSubIdRef.current === null && !activeBatchIdRef.current)),
        );

        setExecution((prev) => ({
          ...prev,
          liveJob: job,
          ...(job.progress && !isTerminal ? { liveProgress: job.progress } : {}),
          ...(job.progress?.previewSha && !isTerminal
            ? { livePreviewSha: job.progress.previewSha }
            : {}),
          ...(nodeFail ? { lastNodeFailure: nodeFail } : {}),
          ...(clearActiveBatch
            ? { activeBatchId: null, liveProgress: null, livePreviewSha: null }
            : {}),
          ...(clearActiveRun
            ? { activeSubmissionId: null, liveProgress: null, livePreviewSha: null }
            : {}),
        }));

        if (isTerminal) {
          if (job.status === "failed" && job.error?.message) {
            onNotifyRef.current(job.error.message, "error");
          }
          const targetSubId =
            job.resource?.kind === "run" && resId ? resId : activeSubIdRef.current;
          if (targetSubId) {
            void fetchAndApplyRunSnapshot(targetSubId, job);
          }
        }
        return;
      }
      if (ev.event.kind === "resourceChanged" && ev.event.resource.kind === "run") {
        const subId = ev.event.resource.id;
        if (activeSubIdRef.current && subId === activeSubIdRef.current) {
          void fetchAndApplyRunSnapshot(subId);
        }
      }
    });
  }, [fetchAndApplyRunSnapshot]);

  const submitSingleOrQuickSweep = useCallback(async () => {
    if (!effectiveWorkflowName) {
      onNotifyRef.current(workflowMissingMessage, "error");
      return null;
    }
    liveJobIdRef.current = null;
    setExecution((prev) => ({
      ...prev,
      submitting: true,
      lastNodeFailure: null,
      livePreviewSha: null,
      liveProgress: null,
    }));
    try {
      const overrides = resolveMergedOverridesForSubmit(collection, scene);
      const inputAssets = resolveEffectiveInputAssets(collection, scene, controls);
      const title =
        collection && scene
          ? `${collection.title} · ${scene.title}`
          : (collection?.title ?? effectiveWorkflowName);
      let explicitSeed: number | undefined;
      if (!randomSeed) {
        if (pinnedSeed !== null) {
          explicitSeed = pinnedSeed;
        } else {
          const seedCtrl = findWorkflowControl(controls, "seed");
          const rawSeed = seedCtrl ? compiled.effectiveControls[seedCtrl.key] : undefined;
          if (typeof rawSeed === "number" && Number.isFinite(rawSeed)) {
            explicitSeed = Math.trunc(rawSeed);
          }
        }
      }
      if (batchCount > 1) {
        const batch = await submitBatchMut.mutateAsync({
          kind: "single",
          workflowName: effectiveWorkflowName,
          ...(collection ? { collectionId: collection.id, collection } : {}),
          ...(scene ? { sceneId: scene.id, scene } : {}),
          ...(preset ? { preset } : {}),
          title,
          positive: compiled.positive,
          negative: compiled.negative,
          overrides,
          inputAssets,
          count: batchCount,
        });
        setExecution((prev) => ({ ...prev, activeBatchId: batch.id }));
        return batch;
      }
      const run = await submitSingleMut.mutateAsync({
        workflowName: effectiveWorkflowName,
        ...(collection ? { collectionId: collection.id, collection } : {}),
        ...(scene ? { sceneId: scene.id, scene } : {}),
        ...(preset ? { preset } : {}),
        title,
        positive: compiled.positive,
        negative: compiled.negative,
        overrides,
        inputAssets,
        ...(explicitSeed !== undefined ? { seed: explicitSeed } : {}),
      });
      activeSubIdRef.current = run.submissionId;
      const isTerminalRun =
        run.state === "succeeded" || run.state === "failed" || run.state === "cancelled";
      setExecution((prev) => ({
        ...prev,
        activeSubmissionId: isTerminalRun ? null : run.submissionId,
        latestRun: run,
        ...(isTerminalRun ? { liveProgress: null, livePreviewSha: null } : {}),
      }));
      void fetchAndApplyRunSnapshot(run.submissionId);
      return run;
    } catch (err) {
      setExecution((prev) => ({ ...prev, liveProgress: null, livePreviewSha: null }));
      onNotifyRef.current(formatWorkbenchErrorMessage(err), "error");
      return null;
    } finally {
      setExecution((prev) => ({ ...prev, submitting: false }));
    }
  }, [
    batchCount,
    collection,
    compiled.effectiveControls,
    compiled.negative,
    compiled.positive,
    controls,
    effectiveWorkflowName,
    fetchAndApplyRunSnapshot,
    pinnedSeed,
    preset,
    randomSeed,
    scene,
    submitBatchMut,
    submitSingleMut,
    workflowMissingMessage,
  ]);

  const cancelActiveGeneration = useCallback(async () => {
    try {
      if (activeBatchId) {
        await cancelBatchMut.mutateAsync({ id: activeBatchId });
        setExecution((prev) => ({
          ...prev,
          activeBatchId: null,
          liveProgress: null,
          livePreviewSha: null,
        }));
      } else if (activeSubmissionId) {
        const cancelled = await cancelRunMut.mutateAsync({ submissionId: activeSubmissionId });
        setExecution((prev) => ({
          ...prev,
          latestRun: cancelled,
          activeSubmissionId: null,
          liveProgress: null,
          livePreviewSha: null,
        }));
      } else {
        setExecution((prev) => ({ ...prev, liveProgress: null, livePreviewSha: null }));
      }
    } catch (err) {
      onNotifyRef.current(formatWorkbenchErrorMessage(err), "error");
    }
  }, [activeBatchId, activeSubmissionId, cancelBatchMut, cancelRunMut]);

  const completedOutputs = useMemo(
    () =>
      latestRun && Array.isArray(latestRun.outputs)
        ? orderOutputs(latestRun.outputs).filter((o) => Boolean(o.assetSha256))
        : [],
    [latestRun],
  );
  const livePreviewUrl = useMemo(
    () => resolveLivePreviewUrl(livePreviewSha, "blob"),
    [livePreviewSha],
  );
  const activeComputeTarget = useMemo(
    () => selectActiveComputeInstance(computeStatusQuery.data),
    [computeStatusQuery.data],
  );
  const isRunning = Boolean(
    activeSubmissionId ||
    activeBatchId ||
    (liveJob && (liveJob.status === "running" || liveJob.status === "queued")),
  );

  return {
    workflows,
    effectiveWorkflowName,
    setSelectedWorkflowOverride,
    controls,
    fetchControlsForWorkflow,
    checkpointChoices,
    loraChoices,
    activeComputeTarget,
    refreshModelsCatalog,
    randomSeed,
    setRandomSeed,
    pinnedSeed,
    setPinnedSeed,
    batchCount,
    setBatchCount,
    submitting,
    isRunning,
    activeSubmissionId,
    activeBatchId,
    liveJob,
    liveProgress,
    livePreviewSha,
    livePreviewUrl,
    latestRun,
    completedOutputs,
    lastNodeFailure,
    clearNodeFailure: () => setExecution((prev) => ({ ...prev, lastNodeFailure: null })),
    submitSingleOrQuickSweep,
    cancelActiveGeneration,
  };
}
