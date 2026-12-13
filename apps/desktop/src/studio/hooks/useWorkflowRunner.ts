import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  BatchItemSummary,
  DetailedControlField as WorkflowControlField,
  RunOutputDto,
  RunParamsSnapshot,
  WorkflowSummary,
} from "@comfy-workbench/protocol";
import { formatErrorNotice, workbenchApi, WorkbenchHttpError } from "@/api/http";
import { hubKeys } from "@/api/hubQueries";
import { invalidateStudioMedia } from "@/api/media";
import { subscribeStudioEvents } from "@/api/studioEvents";
import type { NotifyErrorMeta } from "@/hooks/useBackendRuntime";
import { useI18n } from "@/i18n";
import { type ControlValue, isProductOutput, orderedRunOutputs, outputImageUrl } from "@/lib/runOutputs";
import type { PromptCollection, PromptScene } from "@/studio/contracts/document";
import { studioQueries } from "@/studio/queries";
import { useSamplingPreview } from "@/studio/hooks/useSamplingPreview";
import { findWorkflowControl } from "@/studio/lib/workflowControls";
import {
  buildWorkflowRunRequest,
  resolveWorkflowName,
  updateBatchStatus,
  type WorkflowRunPrompt,
} from "@/studio/lib/workflowRun";
import {
  type ApplyWorkflowPatchOptions,
  applyWorkflowPatchToCollection,
  promoteControlToCollection as promoteControlOverride,
  resetControlOverride,
  resolveEffectiveWorkflowValues,
} from "@/studio/lib/workflowState";

export interface RunTraceState {
  submissionId: string;
  promptId: string;
  state: string;
  createdAt: string;
  updatedAt?: string;
  title?: string;
  positive?: string;
  negative?: string;
  params: RunParamsSnapshot;
}

const NO_WORKFLOWS: WorkflowSummary[] = [];
const NO_CONTROLS: WorkflowControlField[] = [];

export function useWorkflowRunner(options: {
  activeCollection: PromptCollection | null;
  activeScene: PromptScene | null;
  activeInstanceUrl?: string;
  onUpdateCollection: (updater: (current: PromptCollection) => PromptCollection) => void;
  onUpdateSceneById: (sceneId: string, updater: (scene: PromptScene) => PromptScene) => void;
  onNotify: (msg: string, tone?: "default" | "error", detail?: string, meta?: NotifyErrorMeta) => void;
}) {
  const { locale, t } = useI18n();
  const queryClient = useQueryClient();
  const tRef = useRef(t);
  tRef.current = t;
  const workflowsQuery = useQuery(studioQueries.workflows());
  const workflows = workflowsQuery.data ?? NO_WORKFLOWS;

  const [submitting, setSubmitting] = useState(false);
  const [activeRun, setActiveRun] = useState<{ submissionId: string; promptId: string } | null>(null);
  const [task, setTask] = useState<BatchItemSummary | null>(null);
  const restoringCompleted = useRef(false);
  const submittedScene = useRef<{ scene: PromptScene; controls: WorkflowControlField[] } | null>(null);
  const activeRunRef = useRef(activeRun);
  const submittingRef = useRef(false);
  const [sseConnected, setSseConnected] = useState(false);
  const { progress, livePreviewUrl, onSamplingEvent, resetPreview } = useSamplingPreview();
  const [completedImages, setCompletedImages] = useState<RunOutputDto[]>([]);
  const [lastRunTrace, setLastRunTrace] = useState<RunTraceState | null>(null);

  const selectedWorkflow = resolveWorkflowName(workflows, options.activeCollection, options.activeScene);
  const activeInstanceUrl = options.activeInstanceUrl;
  const schemaQuery = useQuery({
    ...studioQueries.workflowSchema(selectedWorkflow, activeInstanceUrl),
    enabled: Boolean(selectedWorkflow),
  });
  const controls = schemaQuery.data?.controls ?? NO_CONTROLS;

  const effective = useMemo(
    () => resolveEffectiveWorkflowValues(controls, options.activeCollection, options.activeScene),
    [controls, options.activeCollection, options.activeScene],
  );

  const activeWorkflowRef = useRef(selectedWorkflow);
  const controlsRef = useRef(controls);
  const activeCollectionRef = useRef(options.activeCollection);
  const activeSceneRef = useRef(options.activeScene);
  const onUpdateCollectionRef = useRef(options.onUpdateCollection);
  const onUpdateSceneByIdRef = useRef(options.onUpdateSceneById);
  const onNotifyRef = useRef(options.onNotify);

  activeWorkflowRef.current = selectedWorkflow;
  controlsRef.current = controls;
  activeCollectionRef.current = options.activeCollection;
  activeSceneRef.current = options.activeScene;
  onUpdateCollectionRef.current = options.onUpdateCollection;
  onUpdateSceneByIdRef.current = options.onUpdateSceneById;
  onNotifyRef.current = options.onNotify;

  const queryError = schemaQuery.error ?? workflowsQuery.error;
  useEffect(() => {
    if (queryError) {
      const notice = formatErrorNotice(queryError, tRef.current);
      onNotifyRef.current(notice.message, "error", notice.detail, notice);
    }
  }, [queryError]);

  const getControlsForWorkflow = useCallback(async (workflowName: string): Promise<WorkflowControlField[]> => {
    if (!workflowName) {
      return [];
    }
    const query = studioQueries.workflowSchema(workflowName, activeInstanceUrl);
    const res = await queryClient.fetchQuery(query);
    return res.controls;
  }, [activeInstanceUrl, queryClient]);

  useEffect(() => {
    return subscribeStudioEvents({
      onStatusChange: (connected) => {
        setSseConnected(connected);
        const queryKey = studioQueries.workflows().queryKey;
        if (connected && queryClient.getQueryState(queryKey)?.status === "error") {
          void queryClient.invalidateQueries({ queryKey });
        }
      },
      onComfy: (event) => {
        if (!activeRunRef.current || event.promptId !== activeRunRef.current.promptId) {
          return;
        }
        onSamplingEvent(event);
      },
    });
  }, [onSamplingEvent, queryClient]);

  useEffect(() => {
    const controller = new AbortController();
    void workbenchApi.generation.getCurrentBatch(controller.signal).then(async (batch) => {
      if (controller.signal.aborted || activeRunRef.current || submittingRef.current || !batch) return;
      const firstItem = batch.items[0];
      const isTerminal = !firstItem || ["completed", "failed", "cancelled"].includes(firstItem.status);
      if (isTerminal) {
        if ((firstItem?.archivedOutputs ?? 0) > 0) {
          const latest = await workbenchApi.generation.getRun(batch.id, controller.signal).catch(() => null);
          if (controller.signal.aborted || activeRunRef.current || submittingRef.current || !latest) return;
          if (latest.params) {
            setLastRunTrace({
              submissionId: latest.summary.submissionId,
              promptId: batch.id,
              state: latest.summary.state,
              createdAt: latest.summary.createdAt,
              updatedAt: latest.summary.updatedAt,
              title: latest.summary.title,
              positive: latest.positive,
              negative: latest.negative,
              params: latest.params,
            });
          }
          const images = orderedRunOutputs(latest.outputs).filter(outputImageUrl);
          if (images.length) {
            setCompletedImages(images);
          }
        }
        return;
      }
      const run = { submissionId: batch.id, promptId: batch.id };
      activeRunRef.current = run;
      setTask(firstItem);
      setActiveRun(run);
    }).catch(() => undefined);
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!activeRun) return;
    const controller = new AbortController();
    let lastArchived = -1;
    let syncing = false;
    let pendingSync = false;
    const finish = () => {
      activeRunRef.current = null;
      setActiveRun(null);
      setTask(null);
      resetPreview();
    };
    const syncOnce = async () => {
      if (controller.signal.aborted) return;
      if (syncing) {
        pendingSync = true;
        return;
      }
      syncing = true;
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
        const batch = await workbenchApi.generation.getBatch(activeRun.submissionId, signal);
        if (controller.signal.aborted) return;
        const item = batch.items[0];
        if (!item) throw new Error("Missing generation task");
        setTask(item);
        const done = item.status === "completed" || item.status === "failed" || item.status === "cancelled";
        const prepared = !["queued", "preparing", "submitting"].includes(item.status);
        const changed = item.archivedOutputs !== lastArchived;
        if (done || (prepared && changed)) {
          const run = await workbenchApi.generation.getRun(batch.id, signal).catch((err: unknown) => {
            if (err instanceof WorkbenchHttpError && err.status === 404) return null;
            throw err;
          });
          if (controller.signal.aborted) return;
          if (run) {
            lastArchived = item.archivedOutputs;
            if (run.params) {
              setLastRunTrace({
                submissionId: run.summary.submissionId,
                promptId: batch.id,
                state: run.summary.state,
                createdAt: run.summary.createdAt,
                updatedAt: run.summary.updatedAt,
                title: run.summary.title,
                positive: run.positive,
                negative: run.negative,
                params: run.params,
              });
              const source = submittedScene.current;
              if (source) {
                submittedScene.current = null;
                const params = run.params;
                const original = source.scene.workflow;
                const key = findWorkflowControl(source.controls, "seed")?.key;
                onUpdateSceneByIdRef.current(source.scene.id, (scene) => {
                  const overrides = { ...scene.workflow?.overrides };
                  const inputAssets = { ...scene.workflow?.inputAssets };
                  for (const [binding, sha] of Object.entries(params.inputAssets ?? {})) {
                    if (overrides[binding] === original?.overrides[binding] && inputAssets[binding] === original?.inputAssets?.[binding]) {
                      inputAssets[binding] = sha;
                      const staged = params.overrides?.[binding];
                      if (typeof staged === "string" && staged) overrides[binding] = staged;
                    }
                  }
                  if (key && typeof params.seedUsed === "number" && overrides[key] === original?.overrides[key]) {
                    overrides[key] = params.seedUsed;
                  }
                  return { ...scene, workflow: { randomSeed: true, batchSize: 1, ...scene.workflow, overrides, inputAssets } };
                });
              }
            }
            const images = orderedRunOutputs(run.outputs).filter(outputImageUrl);
            if (images.length) {
              setCompletedImages(images);
              void invalidateStudioMedia(queryClient, "output");
            }
          }
          if (done) {
            submittedScene.current = null;
            finish();
            void queryClient.invalidateQueries({ queryKey: hubKeys.runs });
            if (restoringCompleted.current) {
              restoringCompleted.current = false;
              return;
            }
            if (item.status === "completed") {
              const images = run?.outputs.filter(outputImageUrl) ?? [];
              const products = images.filter(image => image.stage === "final").length || images.filter(isProductOutput).length;
              onNotifyRef.current(products ? tRef.current("studio.generationCompleted", { count: products }) : tRef.current("studio.generationCompletedNoCount"));
            } else if (item.status === "cancelled") {
              onNotifyRef.current(tRef.current("studio.generationInterrupted"));
            } else {
              onNotifyRef.current(item.error || tRef.current("studio.generationFailed"), "error");
            }
            return;
          }
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof WorkbenchHttpError && err.status === 404) {
          finish();
          onNotifyRef.current(err.message, "error");
          return;
        }
      } finally {
        syncing = false;
        if (pendingSync && !controller.signal.aborted && activeRunRef.current?.submissionId === activeRun.submissionId) {
          pendingSync = false;
          void syncOnce();
        }
      }
    };

    void syncOnce();
    const unsubscribe = subscribeStudioEvents({
      onBatchStatus: ({ batchId }) => {
        if (batchId === activeRun.submissionId) {
          void syncOnce();
        }
      },
      onRunUpdated: ({ submissionId }) => {
        if (submissionId === activeRun.submissionId) {
          void syncOnce();
        }
      },
      onStatusChange: (connected) => {
        if (connected) {
          void syncOnce();
        }
      },
    });
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [activeRun, queryClient, resetPreview]);

  const patchValues = useCallback((patch: Record<string, ControlValue>, patchOptions?: ApplyWorkflowPatchOptions) => {
    const sceneId = activeSceneRef.current?.id ?? null;
    onUpdateCollectionRef.current((cur) =>
      applyWorkflowPatchToCollection(cur, sceneId, controlsRef.current, patch, patchOptions),
    );
  }, []);

  const patchImageInput = useCallback(
    (key: string, value: string, sha256?: string | null) => {
      patchValues(
        { [key]: value },
        {
          targetScope: "scene",
          inputAssetPatch: { [key]: value.trim() ? (sha256 ?? null) : null },
        },
      );
    },
    [patchValues],
  );

  const setBindingValue = useCallback(
    (bindingKey: string, value: ControlValue, patchOptions?: ApplyWorkflowPatchOptions) => {
      const targetControl = findWorkflowControl(controlsRef.current, bindingKey);
      patchValues({ [targetControl ? targetControl.key : bindingKey]: value }, patchOptions);
    },
    [patchValues],
  );

  const setRandomSeed = useCallback((val: boolean) => {
    const sceneId = activeSceneRef.current?.id;
    if (!sceneId) {
      return;
    }
    onUpdateSceneByIdRef.current(sceneId, (scene) => ({
      ...scene,
      workflow: {
        overrides: {},
        inputAssets: {},
        batchSize: 1,
        ...scene.workflow,
        randomSeed: val,
      },
    }));
  }, []);

  const setBatchSize = useCallback((val: number) => {
    const sceneId = activeSceneRef.current?.id;
    if (!sceneId) {
      return;
    }
    onUpdateSceneByIdRef.current(sceneId, (scene) => ({
      ...scene,
      workflow: {
        overrides: {},
        inputAssets: {},
        randomSeed: true,
        ...scene.workflow,
        batchSize: val,
      },
    }));
  }, []);

  const resetControl = useCallback((key: string, layer: "scene" | "collection") => {
    const sceneId = activeSceneRef.current?.id ?? null;
    onUpdateCollectionRef.current((cur) => resetControlOverride(cur, sceneId, controlsRef.current, key, layer));
  }, []);

  const promoteControlToCollection = useCallback((key: string) => {
    const sceneId = activeSceneRef.current?.id ?? null;
    onUpdateCollectionRef.current((cur) => promoteControlOverride(cur, sceneId, controlsRef.current, key));
  }, []);

  const runPrompt = useCallback(
    async (args: WorkflowRunPrompt) => {
      if (submittingRef.current || activeRunRef.current) {
        return null;
      }
      const wfName = activeWorkflowRef.current;
      if (!wfName) {
        onNotifyRef.current(tRef.current("studio.workflowNotSelected"), "error");
        return null;
      }
      const collection = activeCollectionRef.current;
      const scene = activeSceneRef.current;

      submittingRef.current = true;
      setSubmitting(true);
      resetPreview();
      try {
        const runControls = await getControlsForWorkflow(wfName);
        const req = buildWorkflowRunRequest(args, runControls, collection, scene);
        const { batch: res } = await workbenchApi.generation.submitGeneration({
          requestId: crypto.randomUUID(),
          workflowName: wfName,
          title: req.title,
          collectionId: req.collectionId ?? undefined,
          sceneId: req.sceneId ?? undefined,
          positive: req.positive,
          negative: req.negative,
          overrides: req.overrides ?? {},
          inputAssets: req.inputAssets ?? {},
          randomSeed: req.randomSeed ?? true,
          batchSize: req.batchSize ?? 1,
          instanceUrl: activeInstanceUrl || undefined,
        });
        const nextRun = { submissionId: res.id, promptId: res.id };
        submittedScene.current = scene ? { scene, controls: runControls } : null;
        activeRunRef.current = nextRun;
        setTask(res.items[0] ?? null);
        setActiveRun(nextRun);
        return res;
      } catch (err) {
        const notice = formatErrorNotice(err, tRef.current);
        onNotifyRef.current(notice.message, "error", notice.detail, notice);
        return null;
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    },
    [activeInstanceUrl, getControlsForWorkflow, resetPreview],
  );

  const updateTask = useCallback(async (action: "cancel" | "resume") => {
    const run = activeRunRef.current;
    if (!run) {
      return;
    }
    try {
      const batch = await updateBatchStatus(run.submissionId, action);
      if (activeRunRef.current?.submissionId === batch.id) setTask(batch.items[0] ?? null);
    } catch (err) {
      const notice = formatErrorNotice(err, tRef.current);
      onNotifyRef.current(notice.message, "error", notice.detail, notice);
    }
  }, []);

  const displayControls = useMemo(() => locale === "en-US"
    ? controls.map((control) => ({ ...control, label: control.labelEn ?? control.label }))
    : controls, [controls, locale]);

  return {
    workflows,
    selectedWorkflow,
    controls: displayControls,
    values: effective.values,
    inputAssets: effective.inputAssets,
    provenanceByKey: effective.provenanceByKey,
    patchValues,
    patchImageInput,
    setBindingValue,
    resetControl,
    promoteControlToCollection,
    getControlsForWorkflow,
    randomSeed: effective.randomSeed,
    setRandomSeed,
    batchSize: effective.batchSize,
    setBatchSize,
    submitting,
    running: activeRun !== null,
    receiving: task?.status === "downloading",
    task,
    sseConnected,
    progress,
    livePreviewUrl,
    completedImages,
    lastRunTrace,
    runPrompt,
    interrupt: () => updateTask("cancel"),
    resume: () => updateTask("resume"),
  };
}
