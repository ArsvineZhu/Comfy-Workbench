import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ArchivedRunOutput, type ControlValue, type RunParamsSnapshot, historyApi } from "@/api/history";
import { ApiError, formatErrorNotice } from "@/api/http";
import { hubKeys } from "@/api/hubQueries";
import { subscribeStudioEvents } from "@/api/studioEvents";
import { useI18n } from "@/i18n";
import { isProductOutput, orderedRunOutputs, outputImageUrl } from "@/lib/runOutputs";
import { studioApi } from "@/studio/api";
import type { PromptCollection, PromptScene } from "@/studio/contracts/document";
import type { WorkflowControlField, WorkflowSummary } from "@/studio/contracts/workflow";
import { studioQueries } from "@/studio/queries";
import { invalidateStudioMedia } from "@/studio/queryKeys";
import { findWorkflowControl } from "@/studio/lib/workflowControls";
import { buildWorkflowRunRequest, resolveWorkflowName, type WorkflowRunPrompt } from "@/studio/lib/workflowRun";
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
  onNotify: (msg: string, tone?: "default" | "error", detail?: string) => void;
}) {
  const { locale, t } = useI18n();
  const queryClient = useQueryClient();
  const tRef = useRef(t);
  tRef.current = t;
  const workflowsQuery = useQuery(studioQueries.workflows());
  const workflows = workflowsQuery.data?.workflows ?? NO_WORKFLOWS;

  const [submitting, setSubmitting] = useState(false);
  const [activeRun, setActiveRun] = useState<{ submissionId: string; promptId: string } | null>(null);
  const [receiving, setReceiving] = useState(false);
  const activeRunRef = useRef(activeRun);
  const submittingRef = useRef(false);
  const [sseConnected, setSseConnected] = useState(false);
  const [progress, setProgress] = useState<{ value: number; max: number } | null>(null);
  const [livePreviewUrl, setLivePreviewUrl] = useState<string | null>(null);
  const [completedImages, setCompletedImages] = useState<ArchivedRunOutput[]>([]);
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
      const notice = formatErrorNotice(queryError);
      onNotifyRef.current(notice.message, "error", notice.detail);
    }
  }, [queryError]);

  const getControlsForWorkflow = useCallback(async (workflowName: string): Promise<WorkflowControlField[]> => {
    if (!workflowName) {
      return [];
    }
    const query = studioQueries.workflowSchema(workflowName, activeInstanceUrl);
    const res = queryClient.getQueryData(query.queryKey) ?? await queryClient.fetchQuery(query);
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
        if (event.type === "instance") {
          return;
        }
        const promptId = event.type === "preview" ? event.promptId : event.data.prompt_id;
        if (!activeRunRef.current || promptId !== activeRunRef.current.promptId) {
          return;
        }
        if (event.type === "preview") {
          setLivePreviewUrl(event.dataUrl);
        } else if (event.type === "progress") {
          const { value, max } = event.data;
          if (typeof value === "number" && typeof max === "number" && max > 0) {
            setProgress({ value, max });
          }
        } else if (event.type === "executing") {
          setReceiving(event.data.node === null);
          setProgress(null);
        }
      },
    });
  }, [queryClient]);

  useEffect(() => {
    if (!activeRun) {
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const finish = () => {
      activeRunRef.current = null;
      setActiveRun(null);
      setReceiving(false);
      setProgress(null);
      setLivePreviewUrl(null);
    };
    const poll = async () => {
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
        const run = await historyApi.getRun(activeRun.submissionId, signal);
        if (controller.signal.aborted) {
          return;
        }
        if (run.state !== "running") {
          finish();
          void queryClient.invalidateQueries({ queryKey: hubKeys.runs });
          if (run.params) {
            setLastRunTrace({ ...run, promptId: activeRun.promptId, params: run.params });
          }
          const images = orderedRunOutputs(run.outputs).filter(outputImageUrl);
          if (images.length > 0) {
            setCompletedImages(images);
            void invalidateStudioMedia(queryClient, "output");
          }
          if (run.state === "succeeded") {
            const productCount = images.some((image) => image.stage === "final")
              ? images.filter((image) => image.stage === "final").length
              : images.filter(isProductOutput).length;
            onNotifyRef.current(productCount ? tRef.current("studio.generationCompleted", { count: productCount }) : tRef.current("studio.generationCompletedNoCount"));
          } else if (run.state === "interrupted") {
            onNotifyRef.current(tRef.current("studio.generationInterrupted"));
          } else {
            onNotifyRef.current(run.params?.errorMessage || tRef.current("studio.generationFailed"), "error");
          }
          return;
        }
      } catch (err) {
        if (controller.signal.aborted) {
          return;
        }
        if (err instanceof ApiError && err.status === 404) {
          finish();
          onNotifyRef.current(err.message, "error");
          return;
        }
      }
      timer = setTimeout(() => void poll(), 1500);
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [activeRun, queryClient]);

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
      const targetSceneId = args.sceneId ?? activeSceneRef.current?.id ?? null;
      const collection = activeCollectionRef.current;
      const scene = activeSceneRef.current;

      submittingRef.current = true;
      setSubmitting(true);
      setLivePreviewUrl(null);
      try {
        const runControls = await getControlsForWorkflow(wfName);
        const res = await studioApi.runWorkflow(wfName, buildWorkflowRunRequest(args, runControls, collection, scene));
        const nextRun = { submissionId: res.submissionId, promptId: res.promptId };
        activeRunRef.current = nextRun;
        setActiveRun(nextRun);
        if (res.params) {
          setLastRunTrace({
            submissionId: res.submissionId,
            promptId: res.promptId,
            state: "running",
            createdAt: new Date().toISOString(),
            title: args.title,
            positive: args.positive,
            negative: args.negative,
            params: res.params,
          });
        }

        if (targetSceneId) {
          const seedControl = findWorkflowControl(runControls, "seed");
          const newInputAssets: Record<string, string> = {};
          const stagedImageOverrides: Record<string, ControlValue> = {};
          for (const [k, sha] of Object.entries(res.inputAssets ?? {})) {
            if (typeof sha === "string" && sha.trim()) {
              newInputAssets[k] = sha.trim();
              const stagedVal = res.params?.overrides?.[k];
              if (typeof stagedVal === "string" && stagedVal.trim()) {
                stagedImageOverrides[k] = stagedVal;
              }
            }
          }
          const hasSeedWrite = res.seedUsed !== undefined && Boolean(seedControl);
          const hasAssetWrite = Object.keys(newInputAssets).length > 0;
          if (hasSeedWrite || hasAssetWrite) {
            onUpdateSceneByIdRef.current(targetSceneId, (scene) => {
              const baseWf = scene.workflow ?? { overrides: {}, inputAssets: {}, randomSeed: true, batchSize: 1 };
              const nextOverrides: Record<string, ControlValue> = {
                ...baseWf.overrides,
                ...stagedImageOverrides,
              };
              if (res.seedUsed !== undefined && seedControl) {
                nextOverrides[seedControl.key] = res.seedUsed;
              }
              return {
                ...scene,
                workflow: {
                  ...baseWf,
                  overrides: nextOverrides,
                  inputAssets: {
                    ...(baseWf.inputAssets ?? {}),
                    ...newInputAssets,
                  },
                },
              };
            });
          }
        }
        return res;
      } catch (err) {
        const notice = formatErrorNotice(err);
        onNotifyRef.current(notice.message, "error", notice.detail);
        return null;
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    },
    [getControlsForWorkflow],
  );

  const interrupt = useCallback(async () => {
    const run = activeRunRef.current;
    if (!run) {
      return;
    }
    try {
      await studioApi.interruptWorkflow(run.submissionId);
    } catch (err) {
      const notice = formatErrorNotice(err);
      onNotifyRef.current(notice.message, "error", notice.detail);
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
    receiving,
    sseConnected,
    progress,
    livePreviewUrl,
    completedImages,
    lastRunTrace,
    runPrompt,
    interrupt,
  };
}
