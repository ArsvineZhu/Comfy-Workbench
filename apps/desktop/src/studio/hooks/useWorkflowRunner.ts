import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ControlValue, RunParamsSnapshot } from "@/api/history";
import { formatErrorNotice, resolveBackendUrl } from "@/api/http";
import { subscribeStudioEvents } from "@/api/studioEvents";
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

export interface CompletedPreviewItem {
  url: string;
  filename: string;
  subfolder: string;
  scope: "output" | "input";
  relativePath: string;
  localSha256?: string | null;
}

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
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [fallbackWorkflowName, setFallbackWorkflowName] = useState<string>("");
  const [controls, setControls] = useState<WorkflowControlField[]>([]);

  const [submitting, setSubmitting] = useState(false);
  const [running, setRunning] = useState(false);
  const [sseConnected, setSseConnected] = useState(false);
  const [progress, setProgress] = useState<{ value: number; max: number } | null>(null);
  const [livePreviewUrl, setLivePreviewUrl] = useState<string | null>(null);
  const [completedImages, setCompletedImages] = useState<CompletedPreviewItem[]>([]);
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

  const setSelectedWorkflow = useCallback((nextName: string) => {
    setFallbackWorkflowName(nextName);
    if (!activeCollectionRef.current) {
      return;
    }
    const activeSceneId = activeSceneRef.current?.id ?? null;
    onUpdateCollectionRef.current((cur) => ({
      ...cur,
      workflowName: nextName || null,
      scenes: cur.scenes.map((scene) => {
        if (scene.id !== activeSceneId || !scene.workflow?.workflowName) {
          return scene;
        }
        const nextWorkflow = { ...scene.workflow };
        delete nextWorkflow.workflowName;
        return { ...scene, workflow: nextWorkflow };
      }),
    }));
  }, []);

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
        if (event.type === "preview") {
          setLivePreviewUrl(event.dataUrl);
          return;
        }
        if (event.type === "progress") {
          const val = typeof event.data.value === "number" ? event.data.value : 0;
          const max = typeof event.data.max === "number" ? event.data.max : 0;
          if (max > 0) {
            setProgress({ value: val, max });
            setRunning(true);
          }
          return;
        }
        if (event.type === "executing") {
          if (typeof event.data.node === "string") {
            setRunning(true);
          }
          return;
        }
        if (event.type === "execution_error") {
          setRunning(false);
          setProgress(null);
          const msg = event.data.exception_message || "工作流执行出错";
          const detailLines: string[] = [];
          if (event.data.node_id || event.data.node_type) {
            detailLines.push(
              `节点: ${[event.data.node_id, event.data.node_type].filter(Boolean).join(" · ")}`,
            );
          }
          if (event.data.exception_type) {
            detailLines.push(`异常类型: ${event.data.exception_type}`);
          }
          if (event.data.exception_message) {
            detailLines.push(event.data.exception_message);
          }
          if (Array.isArray(event.data.traceback) && event.data.traceback.length > 0) {
            detailLines.push("", ...event.data.traceback);
          }
          onNotifyRef.current(msg, "error", detailLines.length > 0 ? detailLines.join("\n") : undefined);
          return;
        }
        if (event.type === "execution_interrupted") {
          setRunning(false);
          setProgress(null);
          onNotifyRef.current("生成已中断");
          return;
        }
        if (event.type === "run_finished") {
          setRunning(false);
          setProgress(null);
          setLivePreviewUrl(null);
          if (event.data.params) {
            const finishedParams = event.data.params;
            setLastRunTrace((prev) => ({
              submissionId: event.data.submissionId,
              promptId: event.data.promptId,
              state: event.data.state,
              createdAt: event.data.createdAt ?? prev?.createdAt ?? new Date().toISOString(),
              updatedAt: event.data.updatedAt ?? new Date().toISOString(),
              title: prev?.submissionId === event.data.submissionId ? prev.title : undefined,
              positive: prev?.submissionId === event.data.submissionId ? prev.positive : undefined,
              negative: prev?.submissionId === event.data.submissionId ? prev.negative : undefined,
              params: finishedParams,
            }));
          }
          if (event.data.state === "succeeded" && Array.isArray(event.data.outputs)) {
            const imgs: CompletedPreviewItem[] = event.data.outputs.map((out) => {
              const rel = out.subfolder ? `${out.subfolder}/${out.filename}` : out.filename;
              const rawUrl = out.localSha256
                ? `/api/assets/${encodeURIComponent(out.localSha256)}/image`
                : `/api/studio/media/view?scope=output&path=${encodeURIComponent(rel)}`;
              return {
                url: resolveBackendUrl(rawUrl),
                filename: out.filename,
                subfolder: out.subfolder,
                scope: "output",
                relativePath: rel,
                localSha256: out.localSha256,
              };
            });
            if (imgs.length > 0) {
              setCompletedImages(imgs);
            }
            onNotifyRef.current(`生成完成 (${imgs.length} 张输出)`);
          }
        }
      },
    });
  }, [loadWorkflowsList]);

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
      const wfName = activeWorkflowRef.current;
      if (!wfName) {
        onNotifyRef.current("尚未选择可用工作流", "error");
        return null;
      }
      const targetSceneId = args.sceneId ?? activeSceneRef.current?.id ?? null;
      const runEffective = effectiveRef.current;
      const runControls = controlsRef.current;

      setSubmitting(true);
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
        setRunning(true);
        setProgress({ value: 0, max: 1 });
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
        setSubmitting(false);
      }
    },
    [],
  );

  const interrupt = useCallback(async () => {
    try {
      await studioApi.interruptWorkflow();
      setRunning(false);
    } catch (err) {
      const notice = formatErrorNotice(err);
      onNotifyRef.current(notice.message, "error", notice.detail);
    }
  }, []);

  return {
    workflows,
    selectedWorkflow,
    setSelectedWorkflow,
    controls,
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
    running,
    sseConnected,
    progress,
    livePreviewUrl,
    completedImages,
    lastRunTrace,
    runPrompt,
    interrupt,
  };
}
