import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ComputeInstanceView, ControlField, JobProgress, JobView, PreviewCompileOutput, PromptBasePreset,
  PromptCollection, PromptScene, RunOutputItem, RunView, WorkflowSummary,
} from "@comfy-workbench/protocol";
import { callOp, mediaUrl, subscribeEvents } from "../../../infra/ipc";
import { formatWorkbenchErrorMessage } from "../model/studioText";
import {
  findWorkflowControl, resolveEffectiveInputAssets, resolveMergedOverridesForSubmit,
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
  const exceptionMessage = typeof obj["exceptionMessage"] === "string" ? obj["exceptionMessage"] : undefined;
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

export function useStudioGeneration(options: {
  collection: PromptCollection | null;
  scene: PromptScene | null;
  preset: PromptBasePreset | null;
  compiled: PreviewCompileOutput;
  onNotify: (message: string, tone?: "default" | "error") => void;
}) {
  const { collection, scene, preset, compiled, onNotify } = options;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const [workflows, setWorkflows] = useState<readonly WorkflowSummary[]>([]);
  const [selectedWorkflowOverride, setSelectedWorkflowOverride] = useState<string>("");
  const [controlsByWorkflow, setControlsByWorkflow] = useState<
    Readonly<Record<string, readonly ControlField[]>>
  >({});
  const [checkpointChoices, setCheckpointChoices] = useState<readonly string[]>([]);
  const [loraChoices, setLoraChoices] = useState<readonly string[]>([]);
  const [computeInstances, setComputeInstances] = useState<readonly ComputeInstanceView[]>([]);
  const [activeComputeId, setActiveComputeId] = useState<string>("");
  const [randomSeed, setRandomSeed] = useState(true);
  const [pinnedSeed, setPinnedSeed] = useState<number | null>(null);
  const [batchCount, setBatchCount] = useState<number>(1);
  const [submitting, setSubmitting] = useState(false);
  const [activeSubmissionId, setActiveSubmissionId] = useState<string | null>(null);
  const [activeBatchId, setActiveBatchId] = useState<string | null>(null);
  const [liveJob, setLiveJob] = useState<JobView | null>(null);
  const [liveProgress, setLiveProgress] = useState<JobProgress | null>(null);
  const [livePreviewSha, setLivePreviewSha] = useState<string | null>(null);
  const [latestRun, setLatestRun] = useState<RunView | null>(null);
  const [lastNodeFailure, setLastNodeFailure] = useState<StudioNodeFailure | null>(null);
  const activeSubIdRef = useRef<string | null>(null);
  activeSubIdRef.current = activeSubmissionId;
  const activeBatchIdRef = useRef<string | null>(null);
  activeBatchIdRef.current = activeBatchId;
  const effectiveWorkflowName = useMemo(() => {
    if (collection?.workflowName) return collection.workflowName;
    if (selectedWorkflowOverride && workflows.some((w) => w.name === selectedWorkflowOverride)) {
      return selectedWorkflowOverride;
    }
    return workflows[0]?.name ?? "";
  }, [collection?.workflowName, selectedWorkflowOverride, workflows]);
  const loadWorkflowsAndModels = useCallback(async () => {
    const [wfRes, mediaModelsRes, modelCatalogRes, computeRes] = await Promise.allSettled([
      callOp("workflows.list", {}),
      callOp("assets.studioMedia.models", {}),
      callOp("models.list", {}),
      callOp("compute.status", {}),
    ]);
    if (wfRes.status === "fulfilled") setWorkflows(Array.isArray(wfRes.value?.workflows) ? wfRes.value.workflows : []);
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
    setCheckpointChoices([...ckpts].sort());
    setLoraChoices([...loras].sort());
    if (computeRes.status === "fulfilled") {
      setComputeInstances(Array.isArray(computeRes.value?.instances) ? computeRes.value.instances : []);
      setActiveComputeId(computeRes.value?.activeId ?? "");
    }
  }, []);
  useEffect(() => {
    void loadWorkflowsAndModels();
  }, [loadWorkflowsAndModels]);
  const fetchControlsForWorkflow = useCallback(
    async (name: string): Promise<readonly ControlField[]> => {
      if (!name) return [];
      const cached = controlsByWorkflow[name];
      if (cached) return cached;
      const detail = await callOp("workflows.detail", { name });
      setControlsByWorkflow((prev) => ({ ...prev, [name]: detail.controls }));
      return detail.controls;
    },
    [controlsByWorkflow],
  );
  useEffect(() => {
    if (!effectiveWorkflowName || controlsByWorkflow[effectiveWorkflowName]) return;
    void fetchControlsForWorkflow(effectiveWorkflowName).catch(() => undefined);
  }, [controlsByWorkflow, effectiveWorkflowName, fetchControlsForWorkflow]);
  const controls = useMemo(
    () => (effectiveWorkflowName ? controlsByWorkflow[effectiveWorkflowName] ?? [] : []),
    [controlsByWorkflow, effectiveWorkflowName],
  );
  const fetchAndApplyRunSnapshot = useCallback(async (submissionId: string, terminalJob?: JobView) => {
    try {
      const run = await callOp("runs.get", { submissionId });
      setLatestRun(run);
      const failure = extractJobNodeFailure(terminalJob ?? null, run);
      if (failure) setLastNodeFailure(failure);
      if (run.state === "succeeded" || run.state === "failed" || run.state === "cancelled") {
        if (activeSubIdRef.current === submissionId) {
          setActiveSubmissionId(null);
          setLiveProgress(null);
          setLivePreviewSha(null);
        }
      }
    } catch {
      // Run record may have been deleted.
    }
  }, []);
  useEffect(() => {
    return subscribeEvents((ev) => {
      if (ev.event.kind === "computeUpdated") {
        void callOp("compute.status", {})
          .then((res) => {
            setComputeInstances(res.instances);
            setActiveComputeId(res.activeId);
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
        setLiveJob(job);
        if (job.progress) {
          setLiveProgress(job.progress);
          if (job.progress.previewSha) setLivePreviewSha(job.progress.previewSha);
        }
        const isTerminal =
          job.status === "succeeded" ||
          job.status === "failed" ||
          job.status === "cancelled" ||
          job.status === "interrupted";
        if (isTerminal) {
          if (job.status === "failed") {
            const nodeFail = extractJobNodeFailure(job, null);
            if (nodeFail) setLastNodeFailure(nodeFail);
            if (job.error?.message) onNotifyRef.current(job.error.message, "error");
          }
          if (resId && resId.startsWith("run")) {
            void fetchAndApplyRunSnapshot(resId, job);
          } else if (activeSubIdRef.current) {
            void fetchAndApplyRunSnapshot(activeSubIdRef.current, job);
          }
          if (activeBatchIdRef.current && resId === activeBatchIdRef.current) {
            setActiveBatchId(null);
            setLiveProgress(null);
            setLivePreviewSha(null);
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
      onNotifyRef.current("Select a workflow before generating.", "error");
      return null;
    }
    setSubmitting(true);
    setLastNodeFailure(null);
    setLivePreviewSha(null);
    setLiveProgress(null);
    try {
      const overrides = resolveMergedOverridesForSubmit(collection, scene);
      const inputAssets = resolveEffectiveInputAssets(collection, scene, controls);
      const title =
        collection && scene
          ? `${collection.title} / ${scene.title}`
          : collection?.title ?? effectiveWorkflowName;
      let explicitSeed: number | undefined;
      if (!randomSeed) {
        if (pinnedSeed !== null) {
          explicitSeed = pinnedSeed;
        } else {
          const seedCtrl = findWorkflowControl(controls, "seed");
          const rawSeed = seedCtrl ? compiled.effectiveControls[seedCtrl.key] : undefined;
          if (typeof rawSeed === "number" && Number.isFinite(rawSeed)) explicitSeed = Math.trunc(rawSeed);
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
        setActiveBatchId(batch.id);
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
      setActiveSubmissionId(run.submissionId);
      setLatestRun(run);
      return run;
    } catch (err) {
      onNotifyRef.current(formatWorkbenchErrorMessage(err), "error");
      return null;
    } finally {
      setSubmitting(false);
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
  ]);
  const cancelActiveGeneration = useCallback(async () => {
    try {
      if (activeBatchId) {
        await callOp("runs.cancelBatch", { id: activeBatchId });
        setActiveBatchId(null);
      } else if (activeSubmissionId) {
        const cancelled = await callOp("runs.cancel", { submissionId: activeSubmissionId });
        setLatestRun(cancelled);
        setActiveSubmissionId(null);
      }
      setLiveProgress(null);
      setLivePreviewSha(null);
    } catch (err) {
      onNotifyRef.current(formatWorkbenchErrorMessage(err), "error");
    }
  }, [activeBatchId, activeSubmissionId]);
  const completedOutputs = useMemo(
    () => (latestRun ? orderOutputs(latestRun.outputs).filter((o) => Boolean(o.assetSha256)) : []),
    [latestRun],
  );
  const livePreviewUrl = useMemo(
    () => (livePreviewSha ? mediaUrl("blob", livePreviewSha) : null),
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
    clearNodeFailure: () => setLastNodeFailure(null),
    submitSingleOrQuickSweep,
    cancelActiveGeneration,
  };
}
