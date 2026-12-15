import { useCallback, useEffect, useMemo, useState, type DragEvent } from "react";
import type { JobView, SafetyLevel, TaggedEvent, WatermarkRect } from "@comfy-workbench/protocol";
import { extractAppearance } from "../../infra/appearance";
import { useI18n } from "../../infra/i18n";
import { subscribeEvents } from "../../infra/ipc";
import { useWorkspaceNavigation } from "../../infra/navigation";
import { readConfigNumber, useOpMutation, useOpQuery } from "../../infra/query";
import { blobToBase64, formatWorkbenchError, isProposalIntercept, useSafetyShield } from "../../ui";
import {
  commitWmDraft,
  emptyWmDraft,
  filterUncoveredCandidates,
  formatSafetyLabel,
  shouldOccludeAsset,
  undoWmDraft,
  type SubjectPreviewMode,
  type VisionAnalysisOpts,
  type VisionResultTab,
  type VisionUnloadTarget,
} from "./visionTypes";

const DEFAULT_GALLERY_PAGE_SIZE = 80;
const DEFAULT_TAG_THRESHOLD = 0.35;
const DEFAULT_WM_CONFIDENCE = 0.25;
const DEFAULT_MAX_COLORS = 6;

export function useVisionWorkspace(initialAssetSha: string | null) {
  const { t } = useI18n();
  const { policy: policyMode } = useSafetyShield();
  const { inboundVisionSha, consumeVisionSelection, sendDraftToStudio, notify } =
    useWorkspaceNavigation();

  const [selectedSha, setSelectedSha] = useState<string | null>(
    inboundVisionSha ?? initialAssetSha,
  );
  const [filters, setFilters] = useState({ tag: "", origin: "all" });
  const [revealedShas, setRevealedShas] = useState<string[]>([]);
  const [analysisOverrides, setAnalysisOverrides] = useState<Partial<VisionAnalysisOpts>>({});
  const [dialogs, setDialogs] = useState({
    galleryOpen: false,
    importOpen: false,
    cropSrc: null as string | null,
    loraOpen: false,
    loraProject: "",
    loraGroup: "default",
  });
  const [workspaceState, setWorkspaceState] = useState({
    canvasMode: "original" as SubjectPreviewMode,
    activeResultTab: "tags" as VisionResultTab,
    dragActive: false,
    wmDraft: emptyWmDraft(""),
    downloadingModels: {} as Readonly<Record<string, JobView>>,
  });

  if (
    inboundVisionSha &&
    (selectedSha !== inboundVisionSha || filters.origin !== "all" || filters.tag !== "")
  ) {
    setSelectedSha(inboundVisionSha);
    if (filters.origin !== "all" || filters.tag !== "") {
      setFilters({ tag: "", origin: "all" });
    }
  }

  useEffect(() => {
    if (inboundVisionSha) {
      consumeVisionSelection();
    }
  }, [consumeVisionSelection, inboundVisionSha]);

  const patchDialogs = (patch: Partial<typeof dialogs>) =>
    setDialogs((prev) => ({ ...prev, ...patch }));
  const patchWorkspace = (patch: Partial<typeof workspaceState>) =>
    setWorkspaceState((prev) => ({ ...prev, ...patch }));

  const reportError = useCallback(
    (err: unknown) => {
      const formatted = formatWorkbenchError(err);
      notify(formatted.message, "error", undefined, { traceId: formatted.traceId });
    },
    [notify],
  );

  const configQuery = useOpQuery("config.list", {});
  const galleryPageSize = readConfigNumber(
    configQuery.data,
    "ui.gallery.pageSize",
    DEFAULT_GALLERY_PAGE_SIZE,
  );
  const cfgTagThreshold = readConfigNumber(
    configQuery.data,
    "vision.tagging.generalThreshold",
    DEFAULT_TAG_THRESHOLD,
  );
  const cfgWmConfidence = readConfigNumber(
    configQuery.data,
    "vision.watermark.confidenceMin",
    DEFAULT_WM_CONFIDENCE,
  );
  const cfgMaxColors = readConfigNumber(
    configQuery.data,
    "vision.colors.maxColors",
    DEFAULT_MAX_COLORS,
  );
  const syncedAppearance = useMemo(
    () => (configQuery.data?.length ? extractAppearance(configQuery.data) : null),
    [configQuery.data],
  );

  const analysisOpts = useMemo<VisionAnalysisOpts>(
    () => ({
      maskThreshold: analysisOverrides.maskThreshold ?? 0.5,
      tagThreshold: analysisOverrides.tagThreshold ?? cfgTagThreshold,
      hideMeta: analysisOverrides.hideMeta ?? false,
      colorCount: analysisOverrides.colorCount ?? cfgMaxColors,
      useSubjectMask: analysisOverrides.useSubjectMask ?? true,
      wmConfidence: analysisOverrides.wmConfidence ?? cfgWmConfidence,
      preferGpu: analysisOverrides.preferGpu ?? true,
      force: analysisOverrides.force ?? false,
      targetMode: analysisOverrides.targetMode ?? "auto",
      lastProvider: analysisOverrides.lastProvider ?? "",
    }),
    [analysisOverrides, cfgMaxColors, cfgTagThreshold, cfgWmConfidence],
  );

  const listQuery = useOpQuery("assets.list", {
    limit: galleryPageSize,
    ...(filters.origin !== "all" ? { originKind: filters.origin } : {}),
    ...(filters.tag.trim() ? { tag: filters.tag.trim() } : {}),
  });
  const visionSpecsQuery = useOpQuery("models.visionSpecs", {});
  const loraProjectsQuery = useOpQuery("lora.projects.list", {}, { enabled: dialogs.loraOpen });
  const refetchVisionSpecs = visionSpecsQuery.refetch;

  useEffect(() => {
    return subscribeEvents((ev: TaggedEvent) => {
      if (ev.event.kind !== "jobUpdated") return;
      const job = ev.event.job;
      if (job.kind !== "models.download") return;
      const modelId = job.resource?.id || job.label.replace(/^models\.download:/, "");
      if (modelId) {
        setWorkspaceState((prev) => {
          if (job.status === "queued" || job.status === "running") {
            return { ...prev, downloadingModels: { ...prev.downloadingModels, [modelId]: job } };
          }
          if (!(modelId in prev.downloadingModels)) return prev;
          const next = { ...prev.downloadingModels };
          delete next[modelId];
          return { ...prev, downloadingModels: next };
        });
      }
      if (job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") {
        void refetchVisionSpecs();
      }
    });
  }, [refetchVisionSpecs]);

  const items = listQuery.data?.items ?? [];
  const activeSha = inboundVisionSha ?? selectedSha ?? items[0]?.sha256 ?? null;

  const detailQuery = useOpQuery(
    "assets.get",
    { sha256: activeSha ?? "" },
    { enabled: Boolean(activeSha) },
  );
  const tagsQuery = useOpQuery(
    "assets.tags.get",
    { sha256: activeSha ?? "" },
    { enabled: Boolean(activeSha) },
  );

  const av = { invalidateDomains: ["assets", "vision"] } as const;
  const avp = { invalidateDomains: ["assets", "vision", "proposals"] } as const;
  const uploadMut = useOpMutation("assets.upload", av);
  const importMut = useOpMutation("assets.import", av);
  const deleteMut = useOpMutation("assets.delete", av);
  const purgeMut = useOpMutation("assets.purgeOrphans", { invalidateDomains: ["assets"] });
  const analyzeMut = useOpMutation("vision.analyze", av);
  const paletteMut = useOpMutation("vision.palette.recompute", av);
  const charColorMut = useOpMutation("vision.characterColors.extract", av);
  const wmDetectMut = useOpMutation("vision.watermarks.detect", av);
  const wmUpdateMut = useOpMutation("vision.watermarks.update", avp);
  const tagsUpdateMut = useOpMutation("assets.tags.update", avp);
  const tagsBatchMut = useOpMutation("assets.tags.batch", av);
  const nsfwScanMut = useOpMutation("vision.nsfw.scan", av);
  const nsfwOverrideMut = useOpMutation("vision.nsfw.setOverride", {
    invalidateDomains: ["vision", "assets", "runs", "studio", "lora"],
  });
  const downloadModelMut = useOpMutation("models.download", {
    invalidateDomains: ["models", "vision"],
  });
  const unloadMut = useOpMutation("vision.unload");
  const screenshotMut = useOpMutation("system.screenshot");
  const addToLoraMut = useOpMutation("lora.items.batchUpsert", {
    invalidateDomains: ["lora", "proposals"],
  });

  const busy = [
    uploadMut,
    importMut,
    deleteMut,
    purgeMut,
    analyzeMut,
    paletteMut,
    charColorMut,
    wmDetectMut,
    wmUpdateMut,
    tagsUpdateMut,
    tagsBatchMut,
    nsfwScanMut,
    nsfwOverrideMut,
    unloadMut,
  ].some((m) => m.isPending);

  const guarded = async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      reportError(err);
    }
  };

  const handleUploadFiles = useCallback(
    async (fileList: FileList | readonly File[]) => {
      const files = Array.from(fileList).filter((f) => f.type.startsWith("image/"));
      if (files.length === 0) {
        notify(t("vision.toast.unsupportedFile"), "error");
        return;
      }
      try {
        let latestSha: string | null = null;
        for (const file of files) {
          const dataB64 = await blobToBase64(file);
          const created = await uploadMut.mutateAsync({
            sourceName: file.name,
            dataB64,
            originKind: "uploaded",
          });
          latestSha = created.summary.sha256;
        }
        if (latestSha) setSelectedSha(latestSha);
        notify(
          files.length === 1
            ? t("vision.toast.imported")
            : t("vision.toast.batchImported", { count: files.length }),
        );
      } catch (err) {
        reportError(err);
      }
    },
    [notify, reportError, t, uploadMut],
  );

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      const clipFiles = Array.from(event.clipboardData?.files ?? []).filter((f) =>
        f.type.startsWith("image/"),
      );
      if (clipFiles.length > 0) {
        event.preventDefault();
        void handleUploadFiles(clipFiles);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [handleUploadFiles]);

  const handlePasteButton = () =>
    guarded(async () => {
      if (!navigator.clipboard?.read) return notify(t("vision.toast.clipboardEmpty"), "error");
      for (const item of await navigator.clipboard.read()) {
        const imgType = item.types.find((tp) => tp.startsWith("image/"));
        if (imgType) {
          const blob = await item.getType(imgType);
          await handleUploadFiles([new File([blob], "clipboard.png", { type: imgType })]);
          return;
        }
      }
      notify(t("vision.toast.clipboardEmpty"), "error");
    });

  const handleCaptureScreen = () =>
    guarded(async () => {
      const shot = await screenshotMut.mutateAsync({});
      if (!shot.dataB64) return notify(t("vision.toast.captureEmpty"), "error");
      setDialogs((p) => ({
        ...p,
        cropSrc: `data:${shot.mimeType || "image/png"};base64,${shot.dataB64}`,
      }));
    });

  const handleAnalyze = () =>
    guarded(async () => {
      if (!activeSha) return;
      const out = await analyzeMut.mutateAsync({
        sha256: activeSha,
        preferGpu: analysisOpts.preferGpu,
        force: analysisOpts.force,
        targetMode: analysisOpts.targetMode,
      });
      setAnalysisOverrides((p) => ({ ...p, lastProvider: out.provider }));
      notify(
        out.skippedSteps?.length
          ? t("vision.toast.analyzePartial", { skipped: out.skippedSteps.join(", ") })
          : t("vision.toast.analyzeDone"),
      );
    });

  const handleUnload = (modelKind: VisionUnloadTarget) =>
    guarded(async () => {
      await unloadMut.mutateAsync({ modelKind });
      notify(t("vision.unloadBtn"));
    });

  const handleCopyText = (value: string, label?: string) =>
    guarded(async () => {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(value);
      notify(label ?? t("common.copied"));
    });

  const handleSendToStudio = (tags: string[]) => {
    sendDraftToStudio({
      title: t("vision.sendDraftTitle"),
      positive: tags.join(", "),
      negative: "",
      inputAssets: activeSha ? { referenceImage: activeSha } : undefined,
      source: "vision",
    });
    notify(t("vision.sendToStudio"));
  };

  const detail = detailQuery.data;
  const activeSummary = detail?.summary ?? items.find((item) => item.sha256 === activeSha);
  const revealedSet = new Set(revealedShas);
  const isOccluded = activeSummary
    ? shouldOccludeAsset(activeSummary.safety, policyMode, revealedSet.has(activeSummary.sha256))
    : false;

  const toggleRevealCurrent = () => {
    if (!activeSha) return;
    setRevealedShas((prev) =>
      prev.includes(activeSha) ? prev.filter((s) => s !== activeSha) : [...prev, activeSha],
    );
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setWorkspaceState((prev) => ({ ...prev, dragActive: false }));
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void handleUploadFiles(e.dataTransfer.files);
    }
  };

  const draftSha = activeSha ?? "";
  const activeWmDraft =
    workspaceState.wmDraft.sha === draftSha ? workspaceState.wmDraft : emptyWmDraft(draftSha);
  const confirmedWatermarks = detail?.watermarks ?? [];
  const candidateWatermarks = detail?.watermarkCandidates ?? [];
  const wmRegions = activeWmDraft.regions ?? [...confirmedWatermarks];
  const wmDirty = activeWmDraft.regions !== null;
  const visibleWmCandidates = activeWmDraft.dismissed
    ? []
    : filterUncoveredCandidates(wmRegions, candidateWatermarks, analysisOpts.wmConfidence);
  const autoTagsList = tagsQuery.data?.autoTags ?? detail?.autoTags ?? [];
  const effectiveTagsList = tagsQuery.data?.effectiveTags ?? detail?.effectiveTags ?? [];
  const tagsCount = new Set([
    ...autoTagsList.filter((item) => item.score >= analysisOpts.tagThreshold).map((i) => i.tag),
    ...effectiveTagsList,
  ]).size;
  const pendingSpecs = (visionSpecsQuery.data?.specs ?? []).filter(
    (sp) => !sp.installed || Boolean(workspaceState.downloadingModels[sp.key]),
  );

  const commitWmRegions = (next: WatermarkRect[]) =>
    setWorkspaceState((prev) => ({
      ...prev,
      wmDraft: commitWmDraft(activeWmDraft, confirmedWatermarks, next),
    }));

  const undoWmRegions = () =>
    setWorkspaceState((prev) => ({ ...prev, wmDraft: undoWmDraft(activeWmDraft) }));

  const discardWmRegions = () =>
    setWorkspaceState((prev) => ({ ...prev, wmDraft: emptyWmDraft(draftSha) }));

  const saveWmRegions = () =>
    guarded(async () => {
      if (!activeSummary) return;
      const res = await wmUpdateMut.mutateAsync({
        sha256: activeSummary.sha256,
        confirmed: wmRegions,
      });
      if (isProposalIntercept(res)) {
        notify(`#${res.proposal?.number ?? ""}`);
      } else {
        discardWmRegions();
        notify(t("vision.watermark.saved"));
      }
    });

  return {
    t,
    notify,
    policyMode,
    syncedAppearance,
    items,
    activeSha,
    detail,
    activeSummary,
    filters,
    setFilters,
    setSelectedSha,
    revealedSet,
    isOccluded,
    toggleRevealCurrent,
    analysisOpts,
    setAnalysisOverrides,
    dialogs,
    patchDialogs,
    workspaceState,
    patchWorkspace,
    busy,
    guarded,
    listQuery,
    detailQuery,
    tagsQuery,
    visionSpecsQuery,
    loraProjects: Array.isArray(loraProjectsQuery.data) ? loraProjectsQuery.data : [],
    uploadMut,
    importMut,
    deleteMut,
    purgeMut,
    analyzeMut,
    paletteMut,
    charColorMut,
    wmDetectMut,
    wmUpdateMut,
    tagsUpdateMut,
    tagsBatchMut,
    nsfwScanMut,
    nsfwOverrideMut,
    downloadModelMut,
    unloadMut,
    screenshotMut,
    addToLoraMut,
    handleUploadFiles,
    handlePasteButton,
    handleCaptureScreen,
    handleAnalyze,
    handleUnload,
    handleCopyText,
    handleSendToStudio,
    handleDrop,
    draftSha,
    activeWmDraft,
    candidateWatermarks,
    wmRegions,
    wmDirty,
    visibleWmCandidates,
    autoTagsList,
    effectiveTagsList,
    tagsCount,
    pendingSpecs,
    commitWmRegions,
    undoWmRegions,
    discardWmRegions,
    saveWmRegions,
    setSafetyOverride: (level: SafetyLevel, note?: string) =>
      guarded(async () => {
        if (!activeSummary) return;
        await nsfwOverrideMut.mutateAsync({
          sha256: activeSummary.sha256,
          level,
          ...(note ? { note } : {}),
        });
        notify(t("vision.nsfwOverrideSaved", { level: formatSafetyLabel(level, t) }));
      }),
  };
}
