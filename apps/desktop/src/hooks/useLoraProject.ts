import { useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import type {
  LoraBaseModelOption,
  LoraColabReadiness,
  LoraItem,
  LoraMaskRect,
  LoraProject,
  LoraProjectDetail,
  LoraQuickTagGroup,
} from "@/api/types";
import { useAsyncAction } from "@/hooks/useAsyncAction";
import { useI18n } from "@/i18n";
import { isSupportedImageFile, readFileAsDataUrl } from "@/lib/files";
import { normalizeTag } from "@/lib/tags";
import { errorMessage } from "@/lib/utils";

export function useLoraProject({
  editingPaused,
  onNotify,
}: {
  editingPaused: boolean;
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
  const [localBusy, setLocalBusy] = useState<string | null>(null);
  const [preset, setPreset] = useState<"lora" | "locon">("locon");
  const [targetSteps, setTargetSteps] = useState(1600);

  const { busyKey, isBusy, run } = useAsyncAction((msg) => onNotify(msg, "error"));
  const effectiveBusy = busyKey ?? localBusy;
  const anyBusy = effectiveBusy !== null || isBusy;

  const loadReadiness = async (name: string) => {
    if (!name) {
      setReadiness(null);
      return;
    }
    setReadinessLoading(true);
    try {
      const res = await api.getLoraColabReadiness(name);
      setReadiness(res);
    } catch {
      setReadiness(null);
    } finally {
      setReadinessLoading(false);
    }
  };

  const reloadDetailOnly = async (name: string, syncForm = true) => {
    const loaded = await api.getLoraProject(name);
    setDetail(loaded);
    if (syncForm) {
      setPreset(loaded.project.preset);
      setTargetSteps(loaded.project.targetSteps ?? 1600);
    }
  };

  const loadProjects = async (preferName?: string) => {
    try {
      const { projects: list } = await api.listLoraProjects();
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
    void api.listLoraBaseModels().then((res) => setBaseModels(res.models)).catch(() => undefined);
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
      const { project } = await api.createLoraProject(payload);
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
      await api.updateLoraConfig(selectedName, patch);
      await reloadDetailOnly(selectedName, true);
      onNotify(t("lora.toast.configUpdated"));
    });
  };

  const saveCaption = async (sha256: string, captionOverride: string | null) => {
    if (!selectedName) {
      return;
    }
    setLocalBusy("caption");
    try {
      await api.updateLoraCaption(selectedName, { sha256, captionOverride });
      await reloadDetailOnly(selectedName, false);
      onNotify(captionOverride === null ? t("lora.toast.captionReverted") : t("lora.toast.captionSaved"));
    } catch (err) {
      onNotify(errorMessage(err), "error");
      throw err;
    } finally {
      setLocalBusy(null);
    }
  };

  const batchUpdateTags = async (sha256s: string[], addTags: string[], removeTags: string[]) => {
    if (!selectedName || sha256s.length === 0) {
      return;
    }
    await run("batch-tags", async () => {
      const res = await api.batchUpdateLoraTags(selectedName, { sha256s, addTags, removeTags });
      await reloadDetailOnly(selectedName, false);
      onNotify(t("lora.toast.batchTagsUpdated", { updated: res.updatedCount }));
    });
  };

  const saveMasks = async (sha256: string, maskRects: LoraMaskRect[]) => {
    if (!selectedName) {
      return;
    }
    setLocalBusy("masks");
    try {
      const res = await api.updateLoraMasks(selectedName, { sha256, maskRects });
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
    } catch (err) {
      onNotify(errorMessage(err), "error");
      throw err;
    } finally {
      setLocalBusy(null);
    }
  };

  const deleteItems = async (targets: LoraItem[], onRemoved?: () => void) => {
    if (!selectedName || targets.length === 0) {
      return;
    }
    await run("delete-items", async () => {
      const res = await api.deleteLoraItems(selectedName, {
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
      await api.excludeLoraRelPath(selectedName, relPath, excluded);
      await reloadDetailOnly(selectedName, false);
      if (announce) {
        onNotify(excluded ? t("lora.toast.itemExcluded", { relPath }) : t("lora.toast.itemRestored", { relPath }));
      }
    });

  const addToBlacklist = async (tag: string) => {
    const normalized = normalizeTag(tag);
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
      const res = await api.importLoraBatch(selectedName, batch);
      await reloadDetailOnly(selectedName, false);
      void loadReadiness(selectedName);
      onNotify(t("lora.toast.batchImported", { count: res.importedCount }));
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
    run,
    loadReadiness,
    reloadDetailOnly,
    selectProject,
    createProject,
    patchConfig,
    saveCaption,
    batchUpdateTags,
    saveMasks,
    deleteItems,
    toggleExclude,
    addToBlacklist,
    batchImport,
  };
}
