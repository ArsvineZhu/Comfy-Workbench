import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ComputeInstanceView,
  ControlField,
  JobProgress,
  JobView,
  PreviewCompileOutput,
  PromptBasePreset,
  PromptCollection,
  PromptScene,
  RunOutputItem,
  RunView,
  WorkflowSummary,
} from "@comfy-workbench/protocol";
import { callOp, subscribeEvents } from "../../../infra/ipc";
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
  const fromJob = parseNodeFailureFromRecord(job?.error?.params?.["nodeError"]);
  if (fromJob) return fromJob;
  const fromRun = parseNodeFailureFromRecord(run?.params?.["nodeError"]);
  return fromRun;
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

interface StudioCatalogSnapshot {
  readonly workflows?: readonly WorkflowSummary[];
  readonly checkpointChoices: readonly string[];
  readonly loraChoices: readonly string[];
  readonly computeInstances?: readonly ComputeInstanceView[];
  readonly activeComputeId?: string;
}

async function fetchStudioCatalogSnapshot(): Promise<StudioCatalogSnapshot> {
  const [wfRes, mediaModelsRes, modelCatalogRes, computeRes] = await Promise.allSettled([
    callOp("workflows.list", {}),
    callOp("assets.studioMedia.models", {}),
    callOp("models.list", {}),
    callOp("compute.status", {}),
  ]);
  const ckpts = new Set<string>();
  const loras = new Set<string>();
  if (mediaModelsRes.status === "fulfilled") {
    for (const c of mediaModelsRes.value?.checkpoints ?? []) ckpts.add(c);
    for (const l of mediaModelsRes.value?.loras ?? []) loras.add(l);
  }
  if (modelCatalogRes.status === "fulfilled") {
    for (const item of modelCatalogRes.value?.items ?? []) {
      const dest = item.spec.dest.toLowerCase();
      if (dest.includes("checkpoint")) {
        ckpts.add(item.spec.saveAs);
      } else if (dest.includes("lora")) {
        loras.add(item.spec.saveAs);
      }
    }
  }
  return {
    ...(wfRes.status === "fulfilled"
      ? { workflows: Array.isArray(wfRes.value?.workflows) ? wfRes.value.workflows : [] }
      : {}),
    checkpointChoices: [...ckpts].sort(),
    loraChoices: [...loras].sort(),
    ...(computeRes.status === "fulfilled"
      ? {
          computeInstances: Array.isArray(computeRes.value?.instances)
            ? computeRes.value.instances
            : [],
          activeComputeId: computeRes.value?.activeId ?? "",
        }
      : {}),
  };
}

interface StudioCatalogState {
  readonly workflows: readonly WorkflowSummary[];
  readonly controlsByWorkflow: Readonly<Record<string, readonly ControlField[]>>;
  readonly checkpointChoices: readonly string[];
  readonly loraChoices: readonly string[];
  readonly computeInstances: readonly ComputeInstanceView[];
  readonly activeComputeId: string;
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
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  const [catalog, setCatalog] = useState<StudioCatalogState>({
    workflows: [],
    controlsByWorkflow: {},
    checkpointChoices: [],
    loraChoices: [],
    computeInstances: [],
    activeComputeId: "",
  });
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

  const {
    workflows,
    controlsByWorkflow,
    checkpointChoices,
    loraChoices,
    computeInstances,
    activeComputeId,
  } = catalog;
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

  const loadWorkflowsAndModels = useCallback(async () => {
    const snapshot = await fetchStudioCatalogSnapshot();
    setCatalog((prev) => ({ ...prev, ...snapshot }));
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchStudioCatalogSnapshot().then((snapshot) => {
      if (!cancelled) {
        setCatalog((prev) => ({ ...prev, ...snapshot }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const fetchControlsForWorkflow = useCallback(
    async (name: string): Promise<readonly ControlField[]> => {
      if (!name) return [];
      const cached = controlsByWorkflow[name];
      if (cached) return cached;
      try {
        const detail = await callOp("workflows.detail", { name });
        const list = Array.isArray(detail?.controls) ? detail.controls : [];
        setCatalog((prev) => ({
          ...prev,
          controlsByWorkflow: { ...prev.controlsByWorkflow, [name]: list },
        }));
        return list;
      } catch {
        return [];
      }
    },
    [controlsByWorkflow],
  );

  const hasControlsForActive = Boolean(
    effectiveWorkflowName && controlsByWorkflow[effectiveWorkflowName],
  );

  useEffect(() => {
    if (!effectiveWorkflowName || hasControlsForActive) return;
    let cancelled = false;
    void callOp("workflows.detail", { name: effectiveWorkflowName })
      .then((detail) => {
        if (!cancelled) {
          const list = Array.isArray(detail?.controls) ? detail.controls : [];
          setCatalog((prev) => ({
            ...prev,
            controlsByWorkflow: {
              ...prev.controlsByWorkflow,
              [effectiveWorkflowName]: list,
            },
          }));
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [effectiveWorkflowName, hasControlsForActive]);

  const controls = useMemo(
    () => (effectiveWorkflowName ? (controlsByWorkflow[effectiveWorkflowName] ?? []) : []),
    [controlsByWorkflow, effectiveWorkflowName],
  );

  const fetchAndApplyRunSnapshot = useCallback(
    async (submissionId: string, terminalJob?: JobView) => {
      try {
        const run = await callOp("runs.get", { submissionId });
        if (!run || typeof run.submissionId !== "string") return;
        const failure = extractJobNodeFailure(terminalJob ?? null, run);
        const isTerminalRun =
          run.state === "succeeded" || run.state === "failed" || run.state === "cancelled";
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
    [],
  );

  useEffect(() => {
    return subscribeEvents((ev) => {
      if (ev.event.kind === "computeUpdated") {
        void callOp("compute.status", {})
          .then((res) => {
            setCatalog((prev) => ({
              ...prev,
              computeInstances: Array.isArray(res?.instances) ? res.instances : [],
              activeComputeId: res?.activeId ?? "",
            }));
          })
          .catch(() => undefined);
        return;
      }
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
        const nodeFail =
          isTerminal && job.status === "failed" ? extractJobNodeFailure(job, null) : null;
        const clearActiveBatch = Boolean(
          isTerminal && activeBatchIdRef.current && resId === activeBatchIdRef.current,
        );

        setExecution((prev) => ({
          ...prev,
          liveJob: job,
          ...(job.progress ? { liveProgress: job.progress } : {}),
          ...(job.progress?.previewSha ? { livePreviewSha: job.progress.previewSha } : {}),
          ...(nodeFail ? { lastNodeFailure: nodeFail } : {}),
          ...(clearActiveBatch
            ? { activeBatchId: null, liveProgress: null, livePreviewSha: null }
            : {}),
        }));

        if (isTerminal) {
          if (job.status === "failed" && job.error?.message) {
            onNotifyRef.current(job.error.message, "error");
          }
          if (resId && resId.startsWith("run")) {
            void fetchAndApplyRunSnapshot(resId, job);
          } else if (activeSubIdRef.current) {
            void fetchAndApplyRunSnapshot(activeSubIdRef.current, job);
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
        const batch = await callOp("runs.submitBatch", {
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
      const run = await callOp("runs.submit", {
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
      setExecution((prev) => ({
        ...prev,
        activeSubmissionId: run.submissionId,
        latestRun: run,
      }));
      return run;
    } catch (err) {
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
    pinnedSeed,
    preset,
    randomSeed,
    scene,
    workflowMissingMessage,
  ]);

  const cancelActiveGeneration = useCallback(async () => {
    try {
      if (activeBatchId) {
        await callOp("runs.cancelBatch", { id: activeBatchId });
        setExecution((prev) => ({
          ...prev,
          activeBatchId: null,
          liveProgress: null,
          livePreviewSha: null,
        }));
      } else if (activeSubmissionId) {
        const cancelled = await callOp("runs.cancel", { submissionId: activeSubmissionId });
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
  }, [activeBatchId, activeSubmissionId]);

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
    () =>
      computeInstances.find((inst) => inst.id === activeComputeId || inst.active) ??
      computeInstances[0] ??
      null,
    [activeComputeId, computeInstances],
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
    refreshModelsCatalog: loadWorkflowsAndModels,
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
