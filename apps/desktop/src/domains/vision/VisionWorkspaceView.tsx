import { useCallback, useEffect, useState, type DragEvent } from "react";
import { Camera, ClipboardPaste, Cpu, Images, RefreshCw, ScanEye } from "lucide-react";
import type { JobView, SafetyLevel, TaggedEvent, WatermarkRect } from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import { subscribeEvents } from "../../infra/ipc";
import { useWorkspaceNavigation } from "../../infra/navigation";
import { useOpMutation, useOpQuery } from "../../infra/query";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  HubPageHeader,
  Input,
  ScreenCropModal,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  blobToBase64,
  formatWorkbenchError,
  isProposalIntercept,
  useSafetyShield,
} from "../../ui";
import "../../styles/domains/vision.css";
import { VisionGalleryRail } from "./VisionGalleryRail";
import { VisionInspectorPanel } from "./VisionInspectorPanel";
import { VisionSubjectCanvas } from "./VisionSubjectCanvas";
import { VisionTagsAndPalettePanel } from "./VisionTagsAndPalettePanel";
import { WatermarkRegionEditor } from "./WatermarkRegionEditor";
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

export interface VisionWorkspaceViewProps {
  readonly initialAssetSha?: string | null;
}

export function VisionWorkspaceView({ initialAssetSha = null }: VisionWorkspaceViewProps) {
  const { t } = useI18n();
  const { policy: policyMode } = useSafetyShield();
  const { inboundVisionSha, consumeVisionSelection, sendDraftToStudio, notify } =
    useWorkspaceNavigation();

  const [selectedSha, setSelectedSha] = useState<string | null>(initialAssetSha);
  const [filters, setFilters] = useState({ tag: "", origin: "all" });
  const [revealedShas, setRevealedShas] = useState<string[]>([]);
  const [analysisOpts, setAnalysisOpts] = useState<VisionAnalysisOpts>({
    maskThreshold: 0.5,
    tagThreshold: 0.35,
    hideMeta: false,
    colorCount: 6,
    useSubjectMask: true,
    wmConfidence: 0.35,
    preferGpu: true,
    force: false,
    targetMode: "auto",
    lastProvider: "",
  });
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
  const patchDialogs = (patch: Partial<typeof dialogs>) =>
    setDialogs((prev) => ({ ...prev, ...patch }));
  const patchWorkspace = (patch: Partial<typeof workspaceState>) =>
    setWorkspaceState((prev) => ({ ...prev, ...patch }));

  useEffect(() => {
    if (inboundVisionSha) {
      consumeVisionSelection();
    }
  }, [consumeVisionSelection, inboundVisionSha]);

  const reportError = useCallback(
    (err: unknown) => {
      const formatted = formatWorkbenchError(err);
      notify(formatted.message, "error", undefined, { traceId: formatted.traceId });
    },
    [notify],
  );

  const listQuery = useOpQuery("assets.list", {
    limit: 120,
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
  const nsfwOverrideMut = useOpMutation("vision.nsfw.setOverride", av);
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
      setAnalysisOpts((p) => ({ ...p, lastProvider: out.provider }));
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

  const guarded = async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      reportError(err);
    }
  };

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

  return (
    <div
      className={`vision-workspace ${workspaceState.dragActive ? "vision-workspace--drag" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        if (!workspaceState.dragActive) {
          setWorkspaceState((prev) => ({ ...prev, dragActive: true }));
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) {
          setWorkspaceState((prev) => ({ ...prev, dragActive: false }));
        }
      }}
      onDrop={handleDrop}
    >
      <HubPageHeader
        icon={ScanEye}
        title={t("vision.title")}
        tip={t("vision.tip")}
        badge={<Badge variant="outline">{items.length}</Badge>}
      >
        <Button size="sm" variant="secondary" onClick={() => patchDialogs({ galleryOpen: true })}>
          <Images className="h-3.5 w-3.5" />
          <span>{t("vision.pickGallery")}</span>
        </Button>
        <Button size="sm" variant="outline" onClick={() => void handlePasteButton()}>
          <ClipboardPaste className="h-3.5 w-3.5" />
          <span>{t("vision.clipboard")}</span>
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={screenshotMut.isPending}
          onClick={() => void handleCaptureScreen()}
        >
          <Camera className="h-3.5 w-3.5" />
          <span>{t("vision.captureScreen")}</span>
        </Button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline" disabled={unloadMut.isPending}>
              <Cpu className="h-3.5 w-3.5" />
              <span>{t("vision.unloadBtn")}</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => void handleUnload("all")}>
              {t("vision.unloadAll")}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void handleUnload("pixai")}>
              {t("vision.unloadPixai")}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void handleUnload("u2net")}>
              {t("vision.unloadU2net")}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void handleUnload("watermark")}>
              {t("vision.unloadWatermark")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            void listQuery.refetch();
            if (activeSha) {
              void detailQuery.refetch();
              void tagsQuery.refetch();
            }
          }}
        >
          <RefreshCw className="h-3.5 w-3.5" />
          <span>{t("common.refresh")}</span>
        </Button>
      </HubPageHeader>

      <div className="vision-body">
        <VisionGalleryRail
          items={items}
          selectedSha={activeSha}
          tagFilter={filters.tag}
          originFilter={filters.origin}
          policyMode={policyMode}
          revealedShas={revealedSet}
          galleryPickerOpen={dialogs.galleryOpen}
          importDialogOpen={dialogs.importOpen}
          busy={busy}
          onGalleryPickerOpenChange={(galleryOpen) => patchDialogs({ galleryOpen })}
          onImportDialogOpenChange={(importOpen) => patchDialogs({ importOpen })}
          onSelectSha={(sha) => setSelectedSha(sha)}
          onTagFilterChange={(tag) => setFilters((prev) => ({ ...prev, tag }))}
          onOriginFilterChange={(origin) => setFilters((prev) => ({ ...prev, origin }))}
          onUploadFiles={handleUploadFiles}
          onImportPaths={(paths, originKind) =>
            guarded(async () => {
              const out = await importMut.mutateAsync({ paths, originKind });
              if (out.items[0]) setSelectedSha(out.items[0].summary.sha256);
              notify(t("vision.toast.batchImported", { count: out.items.length }));
            })
          }
          onDeleteAsset={(sha256, deleteBlob) =>
            guarded(async () => {
              await deleteMut.mutateAsync({ sha256, deleteBlob });
              if (selectedSha === sha256) setSelectedSha(null);
              notify(t("vision.toast.deleted"));
            })
          }
          onPurgeOrphans={() =>
            guarded(async () => {
              await purgeMut.mutateAsync({});
              notify(t("vision.batchPurge"));
            })
          }
          onBatchTags={(sha256s, add, remove) =>
            guarded(async () => {
              await tagsBatchMut.mutateAsync({ sha256s, add, remove });
              notify(t("vision.toast.analyzeDone"));
            })
          }
          onBatchNsfwScan={(sha256s, usePixai) =>
            guarded(async () => {
              await nsfwScanMut.mutateAsync({
                sha256s,
                preferGpu: analysisOpts.preferGpu,
                usePixai,
              });
              notify(t("vision.batchScanNsfw"));
            })
          }
        />

        <section className="vision-main-col">
          {!activeSha || !activeSummary ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-[var(--border-hairline)] p-10 text-center">
              <ScanEye className="h-8 w-8 text-[var(--fg-muted)]" />
              <h3 className="text-sm font-semibold">{t("vision.emptyTitle")}</h3>
              <p className="max-w-md text-xs text-[var(--fg-muted)]">{t("vision.tip")}</p>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => patchDialogs({ galleryOpen: true })}
                >
                  <Images className="h-3.5 w-3.5" />
                  <span>{t("vision.pickGallery")}</span>
                </Button>
                <Button size="sm" variant="outline" onClick={() => void handlePasteButton()}>
                  <ClipboardPaste className="h-3.5 w-3.5" />
                  <span>{t("vision.emptyClipboard")}</span>
                </Button>
              </div>
            </div>
          ) : (
            <>
              <VisionSubjectCanvas
                key={`canvas-${activeSummary.sha256}`}
                summary={activeSummary}
                mode={workspaceState.canvasMode}
                hasMask={Boolean(detail?.hasMask)}
                maskThreshold={analysisOpts.maskThreshold}
                occluded={isOccluded}
                policyMode={policyMode}
                revealed={revealedSet.has(activeSummary.sha256)}
                watermarkRegions={wmRegions}
                watermarkCandidates={visibleWmCandidates}
                watermarkDirty={wmDirty}
                watermarkCanUndo={activeWmDraft.history.length > 0}
                watermarkSaving={wmUpdateMut.isPending}
                lastProvider={analysisOpts.lastProvider}
                onModeChange={(canvasMode) => patchWorkspace({ canvasMode })}
                onToggleReveal={toggleRevealCurrent}
                onQuickMarkSafe={() =>
                  void guarded(async () => {
                    await nsfwOverrideMut.mutateAsync({
                      sha256: activeSummary.sha256,
                      level: "safe",
                    });
                    notify(t("vision.nsfwOverrideSaved", { level: formatSafetyLabel("safe", t) }));
                  })
                }
                onCommitWatermarks={commitWmRegions}
                onUndoWatermarks={undoWmRegions}
                onDiscardWatermarks={discardWmRegions}
                onSaveWatermarks={saveWmRegions}
              />

              <div className="vision-results-tabs">
                <SegmentedControl<VisionResultTab>
                  size="sm"
                  value={workspaceState.activeResultTab}
                  onValueChange={(activeResultTab) => patchWorkspace({ activeResultTab })}
                  aria-label={t("vision.title")}
                  options={[
                    { value: "tags", label: `${t("vision.tab.tags")} (${tagsCount})` },
                    { value: "colors", label: t("vision.tab.colors") },
                    {
                      value: "watermarks",
                      label: `${t("vision.tab.watermarks")} (${wmRegions.length})`,
                    },
                  ]}
                />
              </div>

              {workspaceState.activeResultTab === "watermarks" ? (
                <WatermarkRegionEditor
                  regions={wmRegions}
                  visibleCandidates={visibleWmCandidates}
                  totalCandidates={candidateWatermarks.length}
                  dirty={wmDirty}
                  canUndo={activeWmDraft.history.length > 0}
                  occluded={isOccluded}
                  detecting={wmDetectMut.isPending}
                  saving={wmUpdateMut.isPending}
                  onDetect={() =>
                    guarded(async () => {
                      const out = await wmDetectMut.mutateAsync({
                        sha256: activeSummary.sha256,
                        preferGpu: analysisOpts.preferGpu,
                      });
                      setWorkspaceState((prev) => ({
                        ...prev,
                        wmDraft: { ...activeWmDraft, sha: draftSha, dismissed: false },
                      }));
                      notify(
                        out.candidates.length > 0
                          ? t("vision.watermark.suggestions", { count: out.candidates.length })
                          : t("vision.watermark.none"),
                      );
                    })
                  }
                  onMarkOnCanvas={() => patchWorkspace({ canvasMode: "watermarks" })}
                  onCommit={commitWmRegions}
                  onUndo={undoWmRegions}
                  onDiscard={discardWmRegions}
                  onDismissCandidates={() =>
                    setWorkspaceState((prev) => ({
                      ...prev,
                      wmDraft: { ...activeWmDraft, sha: draftSha, dismissed: true },
                    }))
                  }
                  onSave={saveWmRegions}
                />
              ) : (
                <VisionTagsAndPalettePanel
                  section={workspaceState.activeResultTab}
                  autoTags={autoTagsList}
                  userTags={tagsQuery.data?.userTags ?? detail?.userTags ?? []}
                  effectiveTags={effectiveTagsList}
                  palettes={detail?.palettes ?? []}
                  characterColors={detail?.characterColors ?? []}
                  hasMask={Boolean(detail?.hasMask)}
                  maskThreshold={analysisOpts.maskThreshold}
                  tagThreshold={analysisOpts.tagThreshold}
                  hideMeta={analysisOpts.hideMeta}
                  colorCount={analysisOpts.colorCount}
                  useSubjectMask={analysisOpts.useSubjectMask}
                  redactNsfwTags={policyMode !== "show"}
                  busy={busy}
                  onAnalyzeNow={handleAnalyze}
                  onSendToStudio={handleSendToStudio}
                  onRecomputePalette={(threshold, count, useSubjectMask) =>
                    guarded(async () => {
                      await paletteMut.mutateAsync({
                        sha256: activeSummary.sha256,
                        maskThreshold: threshold,
                        colorCount: count,
                        useSubjectMask,
                      });
                      notify(t("vision.toast.paletteUpdated"));
                    })
                  }
                  onExtractCharacterColors={() =>
                    guarded(async () => {
                      await charColorMut.mutateAsync({ sha256: activeSummary.sha256 });
                      notify(t("vision.results.characterColorsTitle"));
                    })
                  }
                  onUpdateTags={(add, remove, clear) =>
                    guarded(async () => {
                      const res = await tagsUpdateMut.mutateAsync({
                        sha256: activeSummary.sha256,
                        ...(add.length > 0 ? { add } : {}),
                        ...(remove.length > 0 ? { remove } : {}),
                        ...(clear.length > 0 ? { clear } : {}),
                      });
                      if (isProposalIntercept(res)) notify(`#${res.proposal?.number ?? ""}`);
                    })
                  }
                  onCopyText={handleCopyText}
                />
              )}
            </>
          )}
        </section>

        <VisionInspectorPanel
          activeSummary={activeSummary}
          hasMask={Boolean(detail?.hasMask)}
          analysisOpts={analysisOpts}
          pendingSpecs={pendingSpecs}
          specsLoading={visionSpecsQuery.isPending}
          downloadingModels={workspaceState.downloadingModels}
          downloadingPending={downloadModelMut.isPending}
          analyzing={analyzeMut.isPending}
          deleting={deleteMut.isPending}
          busy={busy}
          onChangeOpts={(patch) => setAnalysisOpts((prev) => ({ ...prev, ...patch }))}
          onAnalyze={handleAnalyze}
          onDownloadModel={(key) =>
            guarded(async () => {
              const job = await downloadModelMut.mutateAsync({ id: key });
              if (job) {
                setWorkspaceState((prev) => ({
                  ...prev,
                  downloadingModels: { ...prev.downloadingModels, [key]: job },
                }));
              }
            })
          }
          onScanSafety={(usePixai) =>
            guarded(async () => {
              if (!activeSummary) return;
              await nsfwScanMut.mutateAsync({
                sha256s: [activeSummary.sha256],
                preferGpu: analysisOpts.preferGpu,
                usePixai,
              });
            })
          }
          onSetOverride={(level: SafetyLevel, note?: string) =>
            guarded(async () => {
              if (!activeSummary) return;
              await nsfwOverrideMut.mutateAsync({
                sha256: activeSummary.sha256,
                level,
                ...(note ? { note } : {}),
              });
              notify(t("vision.nsfwOverrideSaved", { level: formatSafetyLabel(level, t) }));
            })
          }
          onClearOverride={() =>
            guarded(async () => {
              if (!activeSummary) return;
              await nsfwOverrideMut.mutateAsync({ sha256: activeSummary.sha256 });
              notify(t("vision.nsfwOverrideCleared"));
            })
          }
          onOpenLoraDialog={() => patchDialogs({ loraOpen: true })}
          onDeleteAsset={() =>
            guarded(async () => {
              if (!activeSummary) return;
              await deleteMut.mutateAsync({ sha256: activeSummary.sha256, deleteBlob: false });
              setSelectedSha(null);
              notify(t("vision.toast.deleted"));
            })
          }
        />
      </div>

      <ScreenCropModal
        open={dialogs.cropSrc !== null}
        imageDataUrl={dialogs.cropSrc}
        onCancel={() => patchDialogs({ cropSrc: null })}
        onConfirm={(croppedDataUrl) => {
          patchDialogs({ cropSrc: null });
          const commaIdx = croppedDataUrl.indexOf(",");
          const dataB64 = commaIdx >= 0 ? croppedDataUrl.slice(commaIdx + 1) : croppedDataUrl;
          void guarded(async () => {
            const created = await uploadMut.mutateAsync({
              sourceName: "screenshot.png",
              dataB64,
              originKind: "vision",
            });
            setSelectedSha(created.summary.sha256);
            notify(t("vision.toast.imported"));
          });
        }}
      />

      <Dialog open={dialogs.loraOpen} onOpenChange={(loraOpen) => patchDialogs({ loraOpen })}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("vision.loraDialog.title")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-2.5 text-xs">
            <div className="space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("vision.loraDialog.project")}</span>
              <Select
                value={dialogs.loraProject}
                onValueChange={(loraProject) => patchDialogs({ loraProject })}
              >
                <SelectTrigger aria-label={t("vision.loraDialog.project")}>
                  <SelectValue placeholder={t("vision.loraDialog.projectPlaceholder")} />
                </SelectTrigger>
                <SelectContent>
                  {(Array.isArray(loraProjectsQuery.data) ? loraProjectsQuery.data : []).map(
                    (proj) => (
                      <SelectItem key={proj.name} value={proj.name}>
                        {proj.name}
                      </SelectItem>
                    ),
                  )}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("vision.loraDialog.group")}</span>
              <Input
                value={dialogs.loraGroup}
                onChange={(e) => patchDialogs({ loraGroup: e.currentTarget.value })}
                aria-label={t("vision.loraDialog.group")}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => patchDialogs({ loraOpen: false })}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={!activeSha || !dialogs.loraProject || addToLoraMut.isPending}
              onClick={() =>
                activeSha &&
                dialogs.loraProject &&
                void guarded(async () => {
                  await addToLoraMut.mutateAsync({
                    projectName: dialogs.loraProject,
                    items: [
                      {
                        sha256: activeSha,
                        groupFolder: dialogs.loraGroup.trim() || "default",
                        excluded: false,
                      },
                    ],
                  });
                  notify(t("vision.toast.addedToLora", { project: dialogs.loraProject }));
                  setDialogs((prev) => ({ ...prev, loraOpen: false }));
                })
              }
            >
              {t("vision.loraDialog.confirmAdd")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
