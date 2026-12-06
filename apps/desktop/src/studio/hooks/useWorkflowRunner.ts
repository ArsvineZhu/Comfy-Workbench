import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type ArchivedRunOutput, type ControlValue, type RunParamsSnapshot, historyApi } from "@/api/history";
import { ApiError, formatErrorNotice } from "@/api/http";
import { subscribeStudioEvents } from "@/api/studioEvents";
import { useI18n } from "@/i18n";
import { isProductOutput, orderedRunOutputs, outputImageUrl } from "@/lib/runOutputs";
import { studioApi } from "@/studio/api";
import type { PromptCollection, PromptScene } from "@/studio/contracts/document";
import type { WorkflowControlField, WorkflowSummary } from "@/studio/contracts/workflow";
import { findWorkflowControl } from "@/studio/lib/workflowControls";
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

export function useWorkflowRunner(options: {
  activeCollection: PromptCollection | null;
  activeScene: PromptScene | null;
  onUpdateCollection: (updater: (current: PromptCollection) => PromptCollection) => void;
  onUpdateSceneById: (sceneId: string, updater: (scene: PromptScene) => PromptScene) => void;
  onNotify: (msg: string, tone?: "default" | "error", detail?: string) => void;
}) {
  const { locale, t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [fallbackWorkflowName, setFallbackWorkflowName] = useState<string>("");
  const [controls, setControls] = useState<WorkflowControlField[]>([]);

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

  const preferredWorkflow =
    options.activeScene?.workflow?.workflowName ||
    options.activeCollection?.workflowName ||
    fallbackWorkflowName;
  const selectedWorkflow =
    preferredWorkflow && (workflows.length === 0 || workflows.some((w) => w.name === preferredWorkflow))
      ? preferredWorkflow
      : (workflows[0]?.name ?? preferredWorkflow ?? "");

  const effective = useMemo(
    () => resolveEffectiveWorkflowValues(controls, options.activeCollection, options.activeScene),
    [controls, options.activeCollection, options.activeScene],
  );

  const schemaSeqRef = useRef(0);
  const listSeqRef = useRef(0);
  const controlsCacheRef = useRef<Map<string, WorkflowControlField[]>>(new Map());
  const activeWorkflowRef = useRef(selectedWorkflow);
  const workflowsRef = useRef(workflows);
  const controlsRef = useRef(controls);
  const effectiveRef = useRef(effective);
  const activeCollectionRef = useRef(options.activeCollection);
  const activeSceneRef = useRef(options.activeScene);
  const onUpdateCollectionRef = useRef(options.onUpdateCollection);
  const onUpdateSceneByIdRef = useRef(options.onUpdateSceneById);
  const onNotifyRef = useRef(options.onNotify);

  activeWorkflowRef.current = selectedWorkflow;
  workflowsRef.current = workflows;
  controlsRef.current = controls;
  effectiveRef.current = effective;
  activeCollectionRef.current = options.activeCollection;
  activeSceneRef.current = options.activeScene;
  onUpdateCollectionRef.current = options.onUpdateCollection;
  onUpdateSceneByIdRef.current = options.onUpdateSceneById;
  onNotifyRef.current = options.onNotify;

  const loadWorkflowsList = useCallback(async () => {
    const seq = listSeqRef.current + 1;
    listSeqRef.current = seq;
    try {
      const res = await studioApi.listWorkflows();
      if (listSeqRef.current !== seq) {
        return;
      }
      setWorkflows(res.workflows);
      setFallbackWorkflowName((prev) => {
        if (prev && res.workflows.some((w) => w.name === prev)) {
          return prev;
        }
        return res.workflows[0]?.name ?? "";
      });
    } catch (err) {
      if (listSeqRef.current === seq) {
        const notice = formatErrorNotice(err);
        onNotifyRef.current(notice.message, "error", notice.detail);
      }
    }
  }, []);

  useEffect(() => {
    void loadWorkflowsList();
    return () => {
      listSeqRef.current += 1;
    };
  }, [loadWorkflowsList]);

  const loadSchema = useCallback(async (workflowName: string) => {
    if (!workflowName) {
      return;
    }
    const cached = controlsCacheRef.current.get(workflowName);
    if (cached) {
      controlsRef.current = cached;
      setControls(cached);
    }
    const reqSeq = schemaSeqRef.current + 1;
    schemaSeqRef.current = reqSeq;
    try {
      const res = await studioApi.getWorkflowSchema(workflowName);
      controlsCacheRef.current.set(workflowName, res.controls);
      if (schemaSeqRef.current !== reqSeq || activeWorkflowRef.current !== workflowName) {
        return;
      }
      controlsRef.current = res.controls;
      setControls(res.controls);
    } catch (err) {
      if (schemaSeqRef.current === reqSeq) {
        const notice = formatErrorNotice(err);
        onNotifyRef.current(notice.message, "error", notice.detail);
      }
    }
  }, []);

  useEffect(() => {
    if (selectedWorkflow) {
      void loadSchema(selectedWorkflow);
    }
  }, [loadSchema, selectedWorkflow]);

  const getControlsForWorkflow = useCallback(async (workflowName: string): Promise<WorkflowControlField[]> => {
    if (!workflowName) {
      return [];
    }
    if (workflowName === activeWorkflowRef.current && controlsRef.current.length > 0) {
      return controlsRef.current;
    }
    const cached = controlsCacheRef.current.get(workflowName);
    if (cached) {
      return cached;
    }
    const res = await studioApi.getWorkflowSchema(workflowName);
    controlsCacheRef.current.set(workflowName, res.controls);
    return res.controls;
  }, []);

  useEffect(() => {
    return subscribeStudioEvents({
      onStatusChange: (connected) => {
        setSseConnected(connected);
        if (connected && workflowsRef.current.length === 0) {
          void loadWorkflowsList();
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
  }, [loadWorkflowsList]);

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
          if (run.params) {
            setLastRunTrace({ ...run, promptId: activeRun.promptId, params: run.params });
          }
          const images = orderedRunOutputs(run.outputs).filter(outputImageUrl);
          if (images.length > 0) {
            setCompletedImages(images);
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
  }, [activeRun]);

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
    async (args: {
      positive: string;
      negative: string;
      collectionId?: string | null;
      collectionTitle?: string | null;
      sceneId?: string | null;
      sceneTitle?: string | null;
      title?: string;
    }) => {
      if (submittingRef.current || activeRunRef.current) {
        return null;
      }
      const wfName = activeWorkflowRef.current;
      if (!wfName) {
        onNotifyRef.current(tRef.current("studio.workflowNotSelected"), "error");
        return null;
      }
      const targetSceneId = args.sceneId ?? activeSceneRef.current?.id ?? null;
      const runEffective = effectiveRef.current;
      const runControls = controlsRef.current;

      submittingRef.current = true;
      setSubmitting(true);
      setLivePreviewUrl(null);
      try {
        const res = await studioApi.runWorkflow(wfName, {
          positive: args.positive,
          negative: args.negative,
          overrides: { ...runEffective.values },
          inputAssets: { ...runEffective.inputAssets },
          randomSeed: runEffective.randomSeed,
          batchSize: runEffective.batchSize,
          collectionId: args.collectionId ?? null,
          collectionTitle: args.collectionTitle ?? null,
          sceneId: targetSceneId,
          sceneTitle: args.sceneTitle ?? null,
          title: args.title,
        });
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
    [],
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
