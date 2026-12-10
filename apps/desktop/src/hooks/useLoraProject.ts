import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { workbenchApi } from "@/api/http";
import { hubKeys, hubQueries } from "@/api/hubQueries";
import type {
  CreateLoraProjectInput,
  LoraConfigPatch,
  LoraPreset,
  LoraProjectDetail,
  LoraProjectItemDto,
} from "@/api/lora";
import type { ImageRegion } from "@/api/vision";
import type { JobSummary, VisionComputeMode } from "@/api/system";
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
  onStartJob: (job: JobSummary) => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const projectsQuery = useQuery({ ...hubQueries.loraProjects(), enabled: active });
  const projects = projectsQuery.data ?? [];
  const [preferredName, setSelectedName] = useState("");
  const selectedName = projects.find((project) => project.name === preferredName)?.name ?? projects[0]?.name ?? "";
  const projectQuery = useQuery({ ...hubQueries.loraProject(selectedName), enabled: active && Boolean(selectedName) });
  const detail: LoraProjectDetail | null = projectQuery.data ?? null;
  const { data: baseModels } = useQuery({ ...hubQueries.loraBaseModels(), enabled: active && baseModelsNeeded });
  const readinessQuery = useQuery({ ...hubQueries.loraReadiness(selectedName), enabled: active && trainingOpen && Boolean(selectedName) });
  const [form, setForm] = useState<{ name: string; preset: LoraPreset; targetSteps: number } | null>(null);
  const selectedForm = form?.name === selectedName ? form : null;
  const preset = selectedForm?.preset ?? detail?.summary.preset ?? "locon";
  const targetSteps = selectedForm?.targetSteps ?? detail?.config.targetSteps ?? 1600;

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

  const createProject = async (payload: CreateLoraProjectInput) => {
    try {
      const project = await workbenchApi.training.createProject(payload);
      const queryKey = hubQueries.loraProjects().queryKey;
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, (prev) => [
        ...(prev ?? []).filter((item) => item.name !== project.name),
        project,
      ]);
      selectProject(project.name);
      void queryClient.invalidateQueries({ queryKey });
      onNotify(t("lora.toast.created", { name: project.name }));
    } catch (err) {
      onNotify(errorMessage(err), "error");
      throw err;
    }
  };

  const updateDetailFor = (name: string, update: (previous: LoraProjectDetail) => LoraProjectDetail) => {
    queryClient.setQueryData(hubQueries.loraProject(name).queryKey, (previous) => previous && update(previous));
  };

  const updateDetail = (update: (previous: LoraProjectDetail) => LoraProjectDetail) => {
    updateDetailFor(selectedName, update);
  };

  const patchConfig = async (patch: LoraConfigPatch): Promise<boolean> => {
    if (!selectedName) {
      return false;
    }
    const saved = await run("config", async () => {
      await workbenchApi.training.patchProject(selectedName, patch);
      await reloadDetailOnly(selectedName, true);
      onNotify(t("lora.toast.configUpdated"));
      return true;
    });
    return saved === true;
  };

  const tagProject = (visionCompute: VisionComputeMode) =>
    run("tag", async () => {
      const res = await workbenchApi.training.tagProject(selectedName, { preferCloud: visionCompute === "cloud" });
      await reloadDetailOnly(selectedName, false);
      const backendTag = visionCompute === "cloud" ? t("prompts.instanceCloud") : t("prompts.instanceLocal");
      onNotify(t("lora.toast.tagged", { backend: backendTag, added: res.newlyTagged, cached: res.cachedHits }));
    });

  const scanWatermarks = () => run("watermark-scan", async () => {
    onStartJob(await workbenchApi.training.watermarkScan(selectedName));
  });

  const prepareProject = () =>
    run("prepare", async () => {
      const targetName = selectedName;
      const summary = await workbenchApi.training.prepareProject(targetName);
      const auditData = await workbenchApi.training.auditProject(targetName);
      await reloadDetailOnly(targetName, false);
      updateDetailFor(targetName, (prev) => ({ ...prev, auditData }));
      void loadReadiness(targetName);
      onNotify(t("lora.toast.prepared", { prepared: summary.preparedCount, skipped: summary.skippedExcluded }));
    });

  const auditProject = () =>
    run("audit", async () => {
      const targetName = selectedName;
      const auditData = await workbenchApi.training.auditProject(targetName);
      await reloadDetailOnly(targetName, false);
      updateDetailFor(targetName, (prev) => ({ ...prev, auditData }));
      onNotify(t("lora.toast.audited"));
    });

  const planProject = () =>
    run("plan", async () => {
      const targetName = selectedName;
      if (detail && targetSteps !== detail.config.targetSteps) {
        await workbenchApi.training.patchProject(targetName, { targetSteps });
      }
      const plan = await workbenchApi.training.planProject(targetName, { preset, targetSteps });
      await reloadDetailOnly(targetName, true);
      updateDetailFor(targetName, (prev) => ({ ...prev, planSummary: plan }));
      onNotify(t("lora.toast.planned", { steps: plan.maxTrainSteps }));
    });

  const startAutoTrain = (payload: {
    gpu?: string;
    session?: string;
    preset?: LoraPreset;
    targetSteps?: number;
    resume?: boolean;
  }) =>
    run("colab-auto-train", async () => {
      onStartJob(await workbenchApi.training.colabAction(selectedName, "auto-train", payload));
    });

  const attachTrain = (session: string) =>
    run("colab-attach", async () => {
      onStartJob(await workbenchApi.training.colabAction(selectedName, "attach", { session }));
    });

  const triggerColabAction = (
    action: "push" | "setup" | "train" | "deploy",
    payload: {
      session: string;
      preset?: LoraPreset;
      targetSteps?: number;
      resume?: boolean;
      checkpointName?: string;
    },
  ) =>
    run(`colab-${action}`, async () => {
      onStartJob(await workbenchApi.training.colabAction(selectedName, action, payload));
    });

  const saveCaption = async (sha256: string, captionOverride: string | null) => {
    if (!selectedName) {
      return;
    }
    await run(
      "caption",
      async () => {
        await workbenchApi.training.updateProjectItem(selectedName, sha256, { captionOverride });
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
      const res = await workbenchApi.training.batchTags(selectedName, { sha256s, addTags, removeTags });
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
        await workbenchApi.training.updateProjectItem(selectedName, sha256, { maskRects });
        updateDetail((prev) => ({ ...prev, items: prev.items.map((it) => it.sha256 === sha256 ? { ...it, maskRects } : it) }));
        void queryClient.invalidateQueries({ queryKey: hubQueries.loraProject(selectedName).queryKey });
        onNotify(
          maskRects.length > 0
            ? t("lora.toast.masksSaved", { count: maskRects.length })
            : t("lora.toast.masksCleared"),
        );
      },
      { rethrow: true },
    );
  };

  const deleteItems = async (targets: LoraProjectItemDto[], onRemoved?: () => void) => {
    if (!selectedName || targets.length === 0) {
      return;
    }
    await run("delete-items", async () => {
      const res = await workbenchApi.training.deleteItems(
        selectedName,
        targets.map((item) => item.sha256),
      );
      onRemoved?.();
      await reloadDetailOnly(selectedName, false);
      onNotify(t("lora.toast.itemsDeleted", { deleted: res.deletedCount, remaining: res.remainingCount }));
    });
  };

  const toggleExclude = (sha256: string, excluded: boolean, label?: string, announce = false) =>
    run("exclude", async () => {
      const targetName = selectedName;
      await workbenchApi.training.updateProjectItem(targetName, sha256, { excluded });
      const auditData = await workbenchApi.training.auditProject(targetName);
      await reloadDetailOnly(targetName, false);
      updateDetailFor(targetName, (prev) => ({ ...prev, auditData }));
      if (announce) {
        const display = label || sha256.slice(0, 12);
        onNotify(excluded ? t("lora.toast.itemExcluded", { relPath: display }) : t("lora.toast.itemRestored", { relPath: display }));
      }
    });

  const addToBlacklist = async (tag: string) => {
    const normalized = toDisplayTag(tag).toLowerCase();
    const existing = detail?.config.extraBlacklist ?? [];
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
      const items: Array<{ sha256: string; groupFolder: string; excluded: boolean }> = [];
      for (const file of imageFiles) {
        const rel = file.webkitRelativePath;
        const segments = rel ? rel.split("/").filter(Boolean) : [];
        const inferredGroup = segments.length >= 2 ? segments[segments.length - 2] ?? importGroup : importGroup;
        items.push({
          sha256: (await workbenchApi.assets.importAsset(file)).sha256,
          groupFolder: inferredGroup || "default",
          excluded: false,
        });
      }
      const res = await workbenchApi.training.batchUpsertItems(selectedName, { items });
      void queryClient.invalidateQueries({ queryKey: hubKeys.storedAssets });
      await reloadDetailOnly(selectedName, false);
      void loadReadiness(selectedName);
      onNotify(t("lora.toast.batchImported", { count: res.updatedCount }));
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
      const calibration = await workbenchApi.training.calibrateProject(targetName, {
        strategy: payload.strategy,
        clusterCount: payload.clusterCount,
        force: Boolean(payload.force),
        recompute: true,
        resetOverrides: Boolean(payload.resetOverrides),
      });
      updateDetailFor(targetName, (prev) => ({ ...prev, calibration }));
      onNotify(
        t("lora.toast.calibrated", {
          regimes: calibration.profile.regimes.length,
          name: calibration.profile.name,
        }),
      );
    });
  };

  const overrideCalibration = async (sha256: string, relPath: string, regime: string | null) => {
    if (!selectedName) {
      return;
    }
    await run("calibration-override", async () => {
      const targetName = selectedName;
      const calibration = await workbenchApi.training.overrideCalibration(targetName, {
        sha256,
        relPath,
        ...(regime !== null ? { regime } : {}),
      });
      updateDetailFor(targetName, (prev) => ({ ...prev, calibration }));
      onNotify(t("lora.toast.calibrationUpdated"));
    });
  };

  return {
    projects,
    selectedName,
    detail,
    baseModels: baseModels ?? [],
    readiness: readinessQuery.data ?? null,
    readinessLoading: readinessQuery.isFetching,
    effectiveBusy,
    anyBusy,
    preset,
    setPreset: (value: LoraPreset) => setForm({ name: selectedName, preset: value, targetSteps }),
    targetSteps,
    setTargetSteps: (value: number) => setForm({ name: selectedName, preset, targetSteps: value }),
    loadReadiness,
    selectProject,
    createProject,
    patchConfig,
    tagProject,
    scanWatermarks,
    prepareProject,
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
