import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { hubKeys, hubQueries } from "@/api/hubQueries";
import {
  type LoraAuditData,
  type LoraColorCalibrationWorkspace,
  type LoraConfigPatch,
  type LoraItem,
  type LoraPlan,
  type LoraProjectDetail,
  loraApi,
} from "@/api/lora";
import { visionApi, type ImageRegion } from "@/api/vision";
import type { JobSnapshot, VisionComputeMode } from "@/api/system";
import { useAsyncAction } from "@/hooks/useAsyncAction";
import { useI18n } from "@/i18n";
import { isSupportedImageFile } from "@/lib/files";
import { toDisplayTag } from "@/lib/tagNormalize";
import { errorMessage } from "@/lib/utils";

export function useLoraProject({
  active,
  trainingOpen,
  baseModelsNeeded,
  editingPaused,
  onStartJob,
  onNotify,
}: {
  active: boolean;
  trainingOpen: boolean;
  baseModelsNeeded: boolean;
  editingPaused: boolean;
  onStartJob: (job: JobSnapshot) => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const projectsQuery = useQuery({ ...hubQueries.loraProjects(), enabled: active });
  const projects = projectsQuery.data?.projects ?? [];
  const [preferredName, setSelectedName] = useState("");
  const selectedName = projects.find((project) => project.name === preferredName)?.name ?? projects[0]?.name ?? "";
  const projectQuery = useQuery({ ...hubQueries.loraProject(selectedName), enabled: active && Boolean(selectedName) });
  const [computedByProject, setComputedByProject] = useState<
    Record<
      string,
      {
        auditData?: LoraAuditData | null;
        planSummary?: LoraPlan | null;
        calibration?: LoraColorCalibrationWorkspace | null;
      }
    >
  >({});
  const rawDetail = projectQuery.data ?? null;
  const computed = selectedName ? computedByProject[selectedName] : undefined;
  const detail: LoraProjectDetail | null = rawDetail
    ? {
        ...rawDetail,
        auditData: computed?.auditData ?? rawDetail.auditData,
        planSummary: computed?.planSummary ?? rawDetail.planSummary,
        calibration: computed?.calibration ?? rawDetail.calibration,
      }
    : null;
  const { data: baseModels } = useQuery({ ...hubQueries.loraBaseModels(), enabled: active && baseModelsNeeded });
  const readinessQuery = useQuery({ ...hubQueries.loraReadiness(selectedName), enabled: active && trainingOpen && Boolean(selectedName) });
  const [form, setForm] = useState<{ name: string; preset: "lora" | "locon"; targetSteps: number } | null>(null);
  const selectedForm = form?.name === selectedName ? form : null;
  const preset = selectedForm?.preset ?? detail?.project.preset ?? "locon";
  const targetSteps = selectedForm?.targetSteps ?? detail?.project.targetSteps ?? 1600;

  const { busyKey: effectiveBusy, isBusy: anyBusy, run } = useAsyncAction((msg) => onNotify(msg, "error"));

  const loadReadiness = async (name: string) => {
    if (name) {
      await queryClient.invalidateQueries({ queryKey: hubQueries.loraReadiness(name).queryKey });
    }
  };

  const reloadDetailOnly = async (name: string, syncForm = true) => {
    const options = hubQueries.loraProject(name);
    await queryClient.cancelQueries({ queryKey: options.queryKey });
    await queryClient.fetchQuery({ ...options, staleTime: 0 });
    if (syncForm) {
      setForm((current) => current?.name === name ? null : current);
    }
  };

  const queryError = projectsQuery.error ?? projectQuery.error;
  useEffect(() => {
    if (active && queryError) {
      onNotify(errorMessage(queryError), "error");
    }
  }, [active, onNotify, queryError]);

  useEffect(() => {
    const syncOnFocus = () => {
      if (!active || document.hidden || !selectedName || anyBusy || editingPaused) {
        return;
      }
      void queryClient.fetchQuery({ ...hubQueries.loraProject(selectedName), staleTime: 2_000 }).catch(() => undefined);
    };
    window.addEventListener("focus", syncOnFocus);
    document.addEventListener("visibilitychange", syncOnFocus);
    return () => {
      window.removeEventListener("focus", syncOnFocus);
      document.removeEventListener("visibilitychange", syncOnFocus);
    };
  }, [active, anyBusy, editingPaused, queryClient, selectedName]);

  const selectProject = (name: string) => {
    setSelectedName(name);
    setForm(null);
  };

  const createProject = async (payload: {
    name: string;
    preset: "lora" | "locon";
    triggerWord: string;
    baseModel: string;
    predictionType: "eps" | "v_prediction";
  }) => {
    try {
      const { project } = await loraApi.createProject(payload);
      const queryKey = hubQueries.loraProjects().queryKey;
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, (prev) => ({
        projects: [...(prev?.projects ?? []).filter((item) => item.name !== project.name), project],
      }));
      selectProject(project.name);
      void queryClient.invalidateQueries({ queryKey });
      onNotify(t("lora.toast.created", { name: project.name }));
    } catch (err) {
      onNotify(errorMessage(err), "error");
      throw err;
    }
  };

  const setProjectComputed = (
    name: string,
    patch: {
      auditData?: LoraAuditData | null;
      planSummary?: LoraPlan | null;
      calibration?: LoraColorCalibrationWorkspace | null;
    },
  ) => {
    setComputedByProject((prev) => ({
      ...prev,
      [name]: { ...prev[name], ...patch },
    }));
  };

  const updateDetail = (update: (previous: LoraProjectDetail) => LoraProjectDetail) => {
    queryClient.setQueryData(hubQueries.loraProject(selectedName).queryKey, (previous) => previous && update(previous));
  };

  const patchConfig = async (patch: LoraConfigPatch): Promise<boolean> => {
    if (!selectedName) {
      return false;
    }
    const saved = await run("config", async () => {
      await loraApi.updateConfig(selectedName, patch);
      await reloadDetailOnly(selectedName, true);
      onNotify(t("lora.toast.configUpdated"));
      return true;
    });
    return saved === true;
  };

  const tagProject = (visionCompute: VisionComputeMode) =>
    run("tag", async () => {
      const res = await loraApi.tagProject(selectedName, { visionCompute });
      await reloadDetailOnly(selectedName, false);
      const backendTag = res.compute?.backend === "cloud" ? t("prompts.instanceCloud") : t("prompts.instanceLocal");
      onNotify(t("lora.toast.tagged", { backend: backendTag, added: res.newlyTagged, cached: res.cachedHits }));
    });

  const scanWatermarks = () => run("watermark-scan", async () => {
    const { job } = await loraApi.scanWatermarks(selectedName);
    onStartJob(job);
  });

  const prepareProject = () =>
    run("prepare", async () => {
      const targetName = selectedName;
      const res = await loraApi.prepareProject(targetName);
      setProjectComputed(targetName, { auditData: res.auditData });
      await reloadDetailOnly(targetName, false);
      void loadReadiness(targetName);
      onNotify(t("lora.toast.prepared", { prepared: res.preparedCount, skipped: res.skippedExcluded }));
    });

  const syncRaw = () =>
    run("sync", async () => {
      const res = await loraApi.syncRaw(selectedName);
      await reloadDetailOnly(selectedName, false);
      void loadReadiness(selectedName);
      onNotify(t("lora.toast.syncedRaw", { count: res.count }));
    });

  const auditProject = () =>
    run("audit", async () => {
      const targetName = selectedName;
      const res = await loraApi.auditProject(targetName);
      setProjectComputed(targetName, { auditData: res.auditData });
      await reloadDetailOnly(targetName, false);
      onNotify(t("lora.toast.audited"));
    });

  const planProject = () =>
    run("plan", async () => {
      const targetName = selectedName;
      if (detail && targetSteps !== detail.project.targetSteps) {
        await loraApi.updateConfig(targetName, { targetSteps });
      }
      const { plan } = await loraApi.planProject(targetName, { preset, targetSteps });
      setProjectComputed(targetName, { planSummary: plan });
      await reloadDetailOnly(targetName, true);
      onNotify(t("lora.toast.planned", { steps: plan.totalSteps }));
    });

  const startAutoTrain = (payload: {
    gpu?: string;
    session?: string;
    preset?: string;
    targetSteps?: number | null;
    resume?: boolean;
  }) =>
    run("colab-auto-train", async () => {
      const { job } = await loraApi.startAutoTrain(selectedName, payload);
      onStartJob(job);
    });

  const attachTrain = (session: string) =>
    run("colab-attach", async () => {
      const { job } = await loraApi.attachTrain(selectedName, { session });
      onStartJob(job);
    });

  const triggerColabAction = (
    action: "push" | "setup" | "train" | "deploy",
    payload: {
      session: string;
      preset?: string;
      targetSteps?: number | null;
      resume?: boolean;
      checkpointName?: string;
    },
  ) =>
    run(`colab-${action}`, async () => {
      const { job } = await loraApi.colabAction(selectedName, action, payload);
      onStartJob(job);
    });

  const saveCaption = async (sha256: string, captionOverride: string | null) => {
    if (!selectedName) {
      return;
    }
    await run(
      "caption",
      async () => {
        await loraApi.updateCaption(selectedName, { sha256, captionOverride });
        await reloadDetailOnly(selectedName, false);
        onNotify(captionOverride === null ? t("lora.toast.captionReverted") : t("lora.toast.captionSaved"));
      },
      { rethrow: true },
    );
  };

  const batchUpdateTags = async (sha256s: string[], addTags: string[], removeTags: string[]) => {
    if (!selectedName || sha256s.length === 0) {
      return;
    }
    await run("batch-tags", async () => {
      const res = await loraApi.batchUpdateTags(selectedName, { sha256s, addTags, removeTags });
      await reloadDetailOnly(selectedName, false);
      onNotify(t("lora.toast.batchTagsUpdated", { updated: res.updatedCount }));
    });
  };

  const saveMasks = async (sha256: string, maskRects: ImageRegion[]) => {
    if (!selectedName) {
      return;
    }
    await run(
      "masks",
      async () => {
        const res = await loraApi.updateMasks(selectedName, { sha256, maskRects });
        updateDetail((prev) => ({ ...prev, items: prev.items.map((it) => it.sha256 === sha256 ? { ...it, maskRects: res.maskRects } : it) }));
        void queryClient.invalidateQueries({ queryKey: hubQueries.loraProject(selectedName).queryKey });
        onNotify(
          res.maskRects.length > 0
            ? t("lora.toast.masksSaved", { count: res.maskRects.length })
            : t("lora.toast.masksCleared"),
        );
      },
      { rethrow: true },
    );
  };

  const deleteItems = async (targets: LoraItem[], onRemoved?: () => void) => {
    if (!selectedName || targets.length === 0) {
      return;
    }
    await run("delete-items", async () => {
      const res = await loraApi.deleteItems(selectedName, {
        relPaths: targets.map((item) => item.relPath).filter(Boolean),
        sha256s: targets.map((item) => item.sha256),
      });
      onRemoved?.();
      await reloadDetailOnly(selectedName, false);
      onNotify(t("lora.toast.itemsDeleted", { deleted: res.deletedCount, remaining: res.remainingCount }));
    });
  };

  const toggleExclude = (relPath: string, excluded: boolean, announce = false) =>
    run("exclude", async () => {
      const targetName = selectedName;
      const res = await loraApi.excludeRelPath(targetName, relPath, excluded);
      setProjectComputed(targetName, { auditData: res.auditData });
      await reloadDetailOnly(targetName, false);
      if (announce) {
        onNotify(excluded ? t("lora.toast.itemExcluded", { relPath }) : t("lora.toast.itemRestored", { relPath }));
      }
    });

  const addToBlacklist = async (tag: string) => {
    const normalized = toDisplayTag(tag).toLowerCase();
    const existing = detail?.project.extraBlacklist ?? [];
    if (normalized && !existing.includes(normalized)) {
      await patchConfig({ extraBlacklist: [...existing, normalized] });
    }
  };

  const batchImport = async (fileList: FileList | null, importGroup: string) => {
    if (!selectedName || !fileList || fileList.length === 0) {
      return;
    }
    const imageFiles = Array.from(fileList).filter(isSupportedImageFile);
    if (imageFiles.length === 0) {
      onNotify(t("lora.toast.noSupportedFiles"), "error");
      return;
    }
    await run("import", async () => {
      const batch: Array<{ filename: string; groupFolder: string; sha256: string }> = [];
      for (const file of imageFiles) {
        const rel = file.webkitRelativePath;
        const segments = rel ? rel.split("/").filter(Boolean) : [];
        const inferredGroup = segments.length >= 2 ? segments[segments.length - 2] ?? importGroup : importGroup;
        batch.push({
          filename: file.name,
          groupFolder: inferredGroup || "default",
          sha256: (await visionApi.importImage(file)).asset.sha256,
        });
      }
      const res = await loraApi.importBatch(selectedName, batch);
      void queryClient.invalidateQueries({ queryKey: hubKeys.storedAssets });
      await reloadDetailOnly(selectedName, false);
      void loadReadiness(selectedName);
      onNotify(t("lora.toast.batchImported", { count: res.importedCount }));
    });
  };

  const runCalibration = async (payload: {
    strategy: "semantic" | "cluster";
    clusterCount: number;
    force?: boolean;
    resetOverrides?: boolean;
  }) => {
    if (!selectedName) {
      return;
    }
    await run("calibration", async () => {
      const targetName = selectedName;
      const res = await loraApi.calibrateProject(targetName, payload);
      setProjectComputed(targetName, { calibration: res.calibration });
      updateDetail((prev) => ({ ...prev, calibration: res.calibration }));
      onNotify(
        t("lora.toast.calibrated", {
          regimes: res.calibration.profile.regimes.length,
          name: res.calibration.profile.name,
        }),
      );
    });
  };

  const overrideCalibration = async (relPath: string, regime: string | null) => {
    if (!selectedName) {
      return;
    }
    await run("calibration-override", async () => {
      const targetName = selectedName;
      const res = await loraApi.overrideCalibration(targetName, { relPath, regime });
      setProjectComputed(targetName, { calibration: res.calibration });
      updateDetail((prev) => ({ ...prev, calibration: res.calibration }));
      onNotify(t("lora.toast.calibrationUpdated"));
    });
  };

  return {
    projects,
    selectedName,
    detail,
    baseModels: baseModels?.models ?? [],
    readiness: readinessQuery.data ?? null,
    readinessLoading: readinessQuery.isFetching,
    effectiveBusy,
    anyBusy,
    preset,
    setPreset: (value: "lora" | "locon") => setForm({ name: selectedName, preset: value, targetSteps }),
    targetSteps,
    setTargetSteps: (value: number) => setForm({ name: selectedName, preset, targetSteps: value }),
    loadReadiness,
    selectProject,
    createProject,
    patchConfig,
    tagProject,
    scanWatermarks,
    prepareProject,
    syncRaw,
    auditProject,
    planProject,
    startAutoTrain,
    attachTrain,
    triggerColabAction,
    saveCaption,
    batchUpdateTags,
    saveMasks,
    deleteItems,
    toggleExclude,
    addToBlacklist,
    batchImport,
    runCalibration,
    overrideCalibration,
  };
}
