import { useEffect, useRef, useState } from "react";
import {
  type LoraBaseModelOption,
  type LoraColabReadiness,
  type LoraItem,
  type LoraMaskRect,
  type LoraProject,
  type LoraProjectDetail,
  type LoraQuickTagGroup,
  loraApi,
} from "@/api/lora";
import type { JobSnapshot, VisionComputeMode } from "@/api/system";
import { useAsyncAction } from "@/hooks/useAsyncAction";
import { useI18n } from "@/i18n";
import { isSupportedImageFile, readFileAsDataUrl } from "@/lib/files";
import { toDisplayTag } from "@/lib/tagNormalize";
import { errorMessage } from "@/lib/utils";

export function useLoraProject({
  editingPaused,
  onStartJob,
  onNotify,
}: {
  editingPaused: boolean;
  onStartJob: (job: JobSnapshot) => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}) {
  const { t } = useI18n();
  const lastFocusSyncRef = useRef(0);
  const [projects, setProjects] = useState<LoraProject[]>([]);
  const [selectedName, setSelectedName] = useState("");
  const [detail, setDetail] = useState<LoraProjectDetail | null>(null);
  const [baseModels, setBaseModels] = useState<LoraBaseModelOption[]>([]);
  const [readiness, setReadiness] = useState<LoraColabReadiness | null>(null);
  const [readinessLoading, setReadinessLoading] = useState(false);
  const [preset, setPreset] = useState<"lora" | "locon">("locon");
  const [targetSteps, setTargetSteps] = useState(1600);

  const { busyKey: effectiveBusy, isBusy: anyBusy, run } = useAsyncAction((msg) => onNotify(msg, "error"));

  const loadReadiness = async (name: string) => {
    if (!name) {
      setReadiness(null);
      return;
    }
    setReadinessLoading(true);
    try {
      const res = await loraApi.getColabReadiness(name);
      setReadiness(res);
    } catch {
      setReadiness(null);
    } finally {
      setReadinessLoading(false);
    }
  };

  const reloadDetailOnly = async (name: string, syncForm = true) => {
    const loaded = await loraApi.getProject(name);
    setDetail(loaded);
    if (syncForm) {
      setPreset(loaded.project.preset);
      setTargetSteps(loaded.project.targetSteps ?? 1600);
    }
  };

  const loadProjects = async (preferName?: string) => {
    try {
      const { projects: list } = await loraApi.listProjects();
      setProjects(list);
      const next = preferName ?? (list.some((p) => p.name === selectedName) ? selectedName : list[0]?.name ?? "");
      setSelectedName(next);
      if (next) {
        await reloadDetailOnly(next, true);
        void loadReadiness(next);
      } else {
        setDetail(null);
        setReadiness(null);
      }
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  useEffect(() => {
    void loraApi.listBaseModels().then((res) => setBaseModels(res.models)).catch(() => undefined);
    void loadProjects();
  }, []);

  useEffect(() => {
    const syncOnFocus = () => {
      if (document.visibilityState === "hidden" || !selectedName || anyBusy || editingPaused) {
        return;
      }
      const nowMs = Date.now();
      if (nowMs - lastFocusSyncRef.current < 2000) {
        return;
      }
      lastFocusSyncRef.current = nowMs;
      void reloadDetailOnly(selectedName, false).catch(() => undefined);
    };
    window.addEventListener("focus", syncOnFocus);
    document.addEventListener("visibilitychange", syncOnFocus);
    return () => {
      window.removeEventListener("focus", syncOnFocus);
      document.removeEventListener("visibilitychange", syncOnFocus);
    };
  }, [selectedName, anyBusy, editingPaused]);

  const selectProject = async (name: string) => {
    setSelectedName(name);
    try {
      await reloadDetailOnly(name, true);
      void loadReadiness(name);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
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
      await loadProjects(project.name);
      onNotify(t("lora.toast.created", { name: project.name }));
    } catch (err) {
      onNotify(errorMessage(err), "error");
      throw err;
    }
  };

  const patchConfig = async (patch: {
    preset?: "lora" | "locon";
    baseModel?: string;
    predictionType?: "eps" | "v_prediction";
    targetSteps?: number;
    generalThreshold?: number;
    extraBlacklist?: string[];
    keepTags?: string[];
    quickTagGroups?: LoraQuickTagGroup[] | null;
    networkDim?: number | null;
    networkAlpha?: number | null;
    convDim?: number | null;
    convAlpha?: number | null;
    unetLr?: number | null;
  }) => {
    if (!selectedName) {
      return;
    }
    await run("config", async () => {
      await loraApi.updateConfig(selectedName, patch);
      await reloadDetailOnly(selectedName, true);
      onNotify(t("lora.toast.configUpdated"));
    });
  };

  const tagProject = (visionCompute: VisionComputeMode) =>
    run("tag", async () => {
      const res = await loraApi.tagProject(selectedName, { visionCompute });
      await reloadDetailOnly(selectedName, false);
      const backendTag = res.compute?.backend === "cloud" ? t("prompts.instanceCloud") : t("prompts.instanceLocal");
      onNotify(t("lora.toast.tagged", { backend: backendTag, added: res.newlyTagged, cached: res.cachedHits }));
    });

  const prepareProject = () =>
    run("prepare", async () => {
      const res = await loraApi.prepareProject(selectedName);
      await reloadDetailOnly(selectedName, false);
      void loadReadiness(selectedName);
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
      await loraApi.auditProject(selectedName);
      await reloadDetailOnly(selectedName, false);
      onNotify(t("lora.toast.audited"));
    });

  const planProject = () =>
    run("plan", async () => {
      if (detail && targetSteps !== detail.project.targetSteps) {
        await loraApi.updateConfig(selectedName, { targetSteps });
      }
      const { plan } = await loraApi.planProject(selectedName, { preset, targetSteps });
      await reloadDetailOnly(selectedName, true);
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

  const saveMasks = async (sha256: string, maskRects: LoraMaskRect[]) => {
    if (!selectedName) {
      return;
    }
    await run(
      "masks",
      async () => {
        const res = await loraApi.updateMasks(selectedName, { sha256, maskRects });
        setDetail((prev) =>
          prev
            ? { ...prev, items: prev.items.map((it) => (it.sha256 === sha256 ? { ...it, maskRects: res.maskRects } : it)) }
            : prev,
        );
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
      await loraApi.excludeRelPath(selectedName, relPath, excluded);
      await reloadDetailOnly(selectedName, false);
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
      const batch: Array<{ filename: string; groupFolder: string; imageBase64: string }> = [];
      for (const file of imageFiles) {
        const rel = file.webkitRelativePath;
        const segments = rel ? rel.split("/").filter(Boolean) : [];
        const inferredGroup = segments.length >= 2 ? segments[segments.length - 2] ?? importGroup : importGroup;
        batch.push({
          filename: file.name,
          groupFolder: inferredGroup || "default",
          imageBase64: await readFileAsDataUrl(file),
        });
      }
      const res = await loraApi.importBatch(selectedName, batch);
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
      const res = await loraApi.calibrateProject(selectedName, payload);
      setDetail((prev) => (prev ? { ...prev, calibration: res.calibration } : prev));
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
      const res = await loraApi.overrideCalibration(selectedName, { relPath, regime });
      setDetail((prev) => (prev ? { ...prev, calibration: res.calibration } : prev));
      onNotify(t("lora.toast.calibrationUpdated"));
    });
  };

  return {
    projects,
    selectedName,
    detail,
    baseModels,
    readiness,
    readinessLoading,
    effectiveBusy,
    anyBusy,
    preset,
    setPreset,
    targetSteps,
    setTargetSteps,
    loadReadiness,
    selectProject,
    createProject,
    patchConfig,
    tagProject,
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
