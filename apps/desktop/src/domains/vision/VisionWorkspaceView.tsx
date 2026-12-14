import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type {
  AssetSummary,
  MediaPolicyDecision,
  MediaPolicyMode,
  SafetyLevel,
  WatermarkRect,
} from "@comfy-workbench/protocol";
import { Cpu, Eye, Loader2, PowerOff, RefreshCw, Sparkles } from "lucide-react";
import { mediaUrl, subscribeEvents } from "../../infra/ipc";
import { useI18n } from "../../infra/i18n";
import { useOpMutation, useOpQuery } from "../../infra/query";
import { Badge, Button, Card, Disclosure, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Switch } from "../../ui";
import { VisionGalleryRail } from "./VisionGalleryRail";
import { VisionSafetyPanel } from "./VisionSafetyPanel";
import { VisionSubjectCanvas } from "./VisionSubjectCanvas";
import { VisionTagsAndPalettePanel } from "./VisionTagsAndPalettePanel";
import { WatermarkRegionEditor } from "./WatermarkRegionEditor";
import { type SubjectPreviewMode, type VisionTargetMode, type VisionToast, type VisionUnloadTarget, fileToBase64Payload, formatByteSize, formatVisionError, isProposalIntercept, shortSha, shouldOccludeAsset, summarizeAssetDimensions, tx } from "./visionTypes";
import "@/styles/domains/vision.css";

const EMPTY_ASSETS: readonly AssetSummary[] = [];

interface VisionGalleryFilterState {
  readonly syncedInitialSha: string | undefined;
  readonly preferredSha: string | null;
  readonly originFilter: string;
  readonly tagFilter: string;
}

interface VisionSafetyUiState {
  readonly policyMode: MediaPolicyMode;
  readonly revealedShas: ReadonlySet<string>;
  readonly policyDecisions: Readonly<Record<string, MediaPolicyDecision>>;
}

interface VisionSubjectViewState {
  readonly previewMode: SubjectPreviewMode;
  readonly maskThreshold: number;
  readonly maskCacheTick: number;
}

interface VisionAnalyzeConfigState {
  readonly preferGpu: boolean;
  readonly forceAnalyze: boolean;
  readonly targetMode: VisionTargetMode;
}

interface VisionWatermarkDraftState {
  readonly draftsBySha: Readonly<Record<string, WatermarkRect[] | null>>;
  readonly candidatesBySha: Readonly<Record<string, readonly WatermarkRect[]>>;
}

export function VisionWorkspaceView({
  initialAssetSha,
}: {
  initialAssetSha?: string;
} = {}): React.JSX.Element {
  const { locale, t } = useI18n();
  const queryClient = useQueryClient();
  const filePickerRef = useRef<HTMLInputElement | null>(null);
  const toastSeqRef = useRef(0);

  const [galleryFilter, setGalleryFilter] = useState<VisionGalleryFilterState>({
    syncedInitialSha: initialAssetSha,
    preferredSha: initialAssetSha ?? null,
    originFilter: "all",
    tagFilter: "",
  });
  if (initialAssetSha && galleryFilter.syncedInitialSha !== initialAssetSha) {
    setGalleryFilter((prev) => ({
      ...prev,
      syncedInitialSha: initialAssetSha,
      preferredSha: initialAssetSha,
    }));
  }

  const [safetyUi, setSafetyUi] = useState<VisionSafetyUiState>(() => ({
    policyMode: "blur",
    revealedShas: new Set<string>(),
    policyDecisions: {},
  }));
  const [subjectView, setSubjectView] = useState<VisionSubjectViewState>({
    previewMode: "original",
    maskThreshold: 0.5,
    maskCacheTick: 0,
  });
  const [analyzeConfig, setAnalyzeConfig] = useState<VisionAnalyzeConfigState>({
    preferGpu: true,
    forceAnalyze: false,
    targetMode: "auto",
  });
  const [watermarkState, setWatermarkState] = useState<VisionWatermarkDraftState>({
    draftsBySha: {},
    candidatesBySha: {},
  });
  const [dragActive, setDragActive] = useState(false);
  const [toast, setToast] = useState<VisionToast | null>(null);

  const { preferredSha, originFilter, tagFilter } = galleryFilter;
  const { policyMode, revealedShas, policyDecisions } = safetyUi;
  const { previewMode, maskThreshold, maskCacheTick } = subjectView;
  const { preferGpu, forceAnalyze, targetMode } = analyzeConfig;

  const setPreferredSha = useCallback((sha: string | null) => {
    setGalleryFilter((prev) => ({ ...prev, preferredSha: sha }));
  }, []);

  const pushToast = useCallback((message: string, tone: "default" | "error" = "default", traceId?: string) => {
    toastSeqRef.current += 1;
    setToast({ id: toastSeqRef.current, message, tone, traceId });
  }, []);

  const reportError = useCallback(
    (err: unknown) => {
      const formatted = formatVisionError(err);
      pushToast(formatted.message, "error", formatted.traceId);
    },
    [pushToast],
  );

  const invalidateVisionQueries = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["assets"] });
    void queryClient.invalidateQueries({ queryKey: ["vision"] });
  }, [queryClient]);

  useEffect(() => {
    return subscribeEvents((ev) => {
      if (ev.domains.includes("assets") || ev.domains.includes("vision") || ev.resource?.kind === "asset") {
        invalidateVisionQueries();
      }
    });
  }, [invalidateVisionQueries]);

  const listInput = useMemo(
    () => ({
      ...(originFilter !== "all" ? { originKind: originFilter } : {}),
      ...(tagFilter.trim() ? { tag: tagFilter.trim() } : {}),
      limit: 200,
    }),
    [originFilter, tagFilter],
  );

  const assetsListQuery = useOpQuery("assets.list", listInput);
  const assets = assetsListQuery.data?.items ?? EMPTY_ASSETS;

  const selectedSha = useMemo(() => {
    if (preferredSha && (assets.length === 0 || assets.some((a) => a.sha256 === preferredSha))) {
      return preferredSha;
    }
    return assets[0]?.sha256 ?? null;
  }, [assets, preferredSha]);

  const detailQuery = useOpQuery("assets.get", { sha256: selectedSha ?? "" }, { enabled: Boolean(selectedSha) });
  const tagsQuery = useOpQuery("assets.tags.get", { sha256: selectedSha ?? "" }, { enabled: Boolean(selectedSha) });

  const importMut = useOpMutation("assets.import");
  const uploadMut = useOpMutation("assets.upload");
  const deleteMut = useOpMutation("assets.delete");
  const purgeMut = useOpMutation("assets.purgeOrphans");
  const updateTagsMut = useOpMutation("assets.tags.update");
  const batchTagsMut = useOpMutation("assets.tags.batch");
  const analyzeMut = useOpMutation("vision.analyze");
  const paletteMut = useOpMutation("vision.palette.recompute");
  const charColorsMut = useOpMutation("vision.characterColors.extract");
  const nsfwCheckMut = useOpMutation("vision.nsfw.check");
  const nsfwScanMut = useOpMutation("vision.nsfw.scan");
  const nsfwOverrideMut = useOpMutation("vision.nsfw.setOverride");
  const wmDetectMut = useOpMutation("vision.watermarks.detect");
  const wmUpdateMut = useOpMutation("vision.watermarks.update");
  const unloadMut = useOpMutation("vision.unload");

  const anyBusy =
    importMut.isPending || uploadMut.isPending || deleteMut.isPending || purgeMut.isPending ||
    updateTagsMut.isPending || batchTagsMut.isPending || analyzeMut.isPending || paletteMut.isPending ||
    charColorsMut.isPending || nsfwCheckMut.isPending || nsfwScanMut.isPending ||
    nsfwOverrideMut.isPending || wmDetectMut.isPending || wmUpdateMut.isPending || unloadMut.isPending;

  const handleUploadFiles = useCallback(
    async (files: readonly File[]) => {
      const supported = files.filter(
        (f) => f.type.startsWith("image/") || /\.(png|jpe?g|webp|bmp|gif)$/i.test(f.name),
      );
      if (supported.length === 0) {
        pushToast(t("vision.toast.unsupportedFile"), "error");
        return;
      }
      try {
        let latestSha: string | null = null;
        for (const file of supported) {
          const dataB64 = await fileToBase64Payload(file);
          const detail = await uploadMut.mutateAsync({ dataB64, sourceName: file.name, originKind: "uploaded" });
          latestSha = detail.summary.sha256;
        }
        if (latestSha) setPreferredSha(latestSha);
        invalidateVisionQueries();
        pushToast(supported.length === 1 ? t("vision.toast.imported") : t("vision.toast.batchImported", { count: supported.length }));
      } catch (err) {
        reportError(err);
      }
    },
    [invalidateVisionQueries, pushToast, reportError, setPreferredSha, t, uploadMut],
  );

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const items = event.clipboardData?.items;
      if (!items) return;
      const files: File[] = [];
      for (const item of items) {
        if (item.type.startsWith("image/")) {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length > 0) {
        event.preventDefault();
        void handleUploadFiles(files);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [handleUploadFiles]);

  const activeDetail = detailQuery.data;
  const activeSummary = activeDetail?.summary ?? assets.find((item) => item.sha256 === selectedSha);
  const activeTags = tagsQuery.data;
  const autoTags = activeTags?.autoTags ?? activeDetail?.autoTags ?? [];
  const userTags = activeTags?.userTags ?? activeDetail?.userTags ?? [];
  const effectiveTags = activeTags?.effectiveTags ?? activeDetail?.effectiveTags ?? [];
  const palettes = activeDetail?.palettes ?? [];
  const characterColors = activeDetail?.characterColors ?? [];
  const confirmedWatermarks = activeDetail?.watermarks ?? [];
  const candidateWatermarks =
    (selectedSha ? watermarkState.candidatesBySha[selectedSha] : undefined) ??
    activeDetail?.watermarkCandidates ??
    [];
  const hasMask = Boolean(activeDetail?.hasMask);

  const handleRunAnalyze = async () => {
    if (!selectedSha) return;
    try {
      const res = await analyzeMut.mutateAsync({ sha256: selectedSha, preferGpu, force: forceAnalyze, targetMode });
      setSubjectView((prev) => ({
        ...prev,
        maskCacheTick: prev.maskCacheTick + 1,
        previewMode: res.hasMask && prev.previewMode === "original" ? "overlay" : prev.previewMode,
      }));
      invalidateVisionQueries();
      pushToast(`${t("vision.toast.analyzeDone")} (${res.provider})`);
    } catch (err) {
      reportError(err);
    }
  };

  const handleUnloadModels = async (target: VisionUnloadTarget) => {
    try {
      const out = await unloadMut.mutateAsync(target === "all" ? {} : { modelKind: target });
      const label = out.unloaded.length > 0 ? out.unloaded.join(", ") : tx(locale, "无常驻模型", "none loaded");
      pushToast(tx(locale, `已释放视觉模型内存: ${label}`, `Unloaded vision models: ${label}`));
    } catch (err) {
      reportError(err);
    }
  };

  const handleCopyText = (value: string, label: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(value).catch(() => undefined);
    }
    pushToast(`${t("common.copied")}: ${label}`);
  };

  const safety = activeSummary?.safety ?? { level: "unknown", blurred: true, score: 0, source: "none" };
  const revealed = selectedSha ? revealedShas.has(selectedSha) : false;
  const occluded = shouldOccludeAsset(safety, policyMode, revealed);

  return (
    <div
      className={`vision-workspace ${dragActive ? "vision-workspace--drag" : ""}`}
      onDragOver={(e) => { e.preventDefault(); setDragActive(true); }}
      onDragLeave={() => setDragActive(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragActive(false);
        const dropped = Array.from(e.dataTransfer.files);
        if (dropped.length > 0) void handleUploadFiles(dropped);
      }}
    >
      <input
        ref={filePickerRef}
        type="file"
        multiple
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const picked = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = "";
          if (picked.length > 0) void handleUploadFiles(picked);
        }}
      />
      <header className="vision-topbar">
        <div className="vision-topbar__title-group">
          <Eye className="h-4 w-4 text-[var(--geist-blue)]" />
          <h1 className="vision-topbar__title">{t("vision.title")}</h1>
          <Badge variant="outline">{assets.length}</Badge>
          {activeSummary ? (
            <span className="font-mono text-xs text-[var(--fg-secondary)]">
              {shortSha(activeSummary.sha256, 12)} · {summarizeAssetDimensions(activeSummary)}
            </span>
          ) : null}
        </div>
        <div className="vision-topbar__actions">
          <Button size="sm" variant="outline" disabled={anyBusy} onClick={invalidateVisionQueries}>
            <RefreshCw className="h-3.5 w-3.5" />
            <span>{t("common.refresh")}</span>
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline" disabled={unloadMut.isPending}>
                <PowerOff className="h-3.5 w-3.5" />
                <span>{tx(locale, "释放模型显存", "Unload ONNX")}</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => void handleUnloadModels("all")}>
                {tx(locale, "释放全部视觉模型", "Unload All Vision Models")}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => void handleUnloadModels("pixai")}>PixAI Tagger ONNX</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void handleUnloadModels("u2net")}>U²-Net Subject Mask ONNX</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void handleUnloadModels("watermark")}>Watermark Detector ONNX</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button size="sm" variant="primary" disabled={anyBusy || !selectedSha} onClick={() => void handleRunAnalyze()}>
            {analyzeMut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
            <span>{analyzeMut.isPending ? t("vision.inspector.analyzing") : t("vision.inspector.analyze")}</span>
          </Button>
        </div>
      </header>
      {toast ? (
        <div className="vision-toast-bar" data-tone={toast.tone} role="status">
          <span>{toast.message}{toast.traceId ? ` [trace: ${toast.traceId}]` : ""}</span>
          <Button size="sm" variant="ghost" onClick={() => setToast(null)}>{t("common.close")}</Button>
        </div>
      ) : null}
      <div className="vision-body">
        <VisionGalleryRail
          assets={assets}
          selectedSha={selectedSha}
          originFilter={originFilter}
          tagFilter={tagFilter}
          policyMode={policyMode}
          revealedShas={revealedShas}
          busy={anyBusy}
          onSelectSha={setPreferredSha}
          onOriginFilterChange={(next) => setGalleryFilter((prev) => ({ ...prev, originFilter: next }))}
          onTagFilterChange={(next) => setGalleryFilter((prev) => ({ ...prev, tagFilter: next }))}
          onTriggerFilePicker={() => filePickerRef.current?.click()}
          onImportPaths={async (paths, originKind) => {
            try {
              const out = await importMut.mutateAsync(paths.length === 1 ? { path: paths[0], originKind } : { paths, originKind });
              const last = out.items.at(-1);
              if (last) setPreferredSha(last.summary.sha256);
              invalidateVisionQueries();
              pushToast(t("vision.toast.batchImported", { count: out.items.length }));
            } catch (err) {
              reportError(err);
            }
          }}
          onBatchNsfwScan={async (sha256s, gpu, usePixai) => {
            try {
              const out = await nsfwScanMut.mutateAsync({ sha256s, preferGpu: gpu, usePixai });
              invalidateVisionQueries();
              pushToast(tx(locale, `已完成 ${Object.keys(out.results).length} 张安全扫描`, `Scanned ${Object.keys(out.results).length} assets`));
            } catch (err) {
              reportError(err);
            }
          }}
          onBatchTagsUpdate={async (sha256s, mode, tags) => {
            try {
              const out = await batchTagsMut.mutateAsync({
                sha256s,
                ...(mode === "add" ? { add: tags } : {}),
                ...(mode === "remove" ? { remove: tags } : {}),
                ...(mode === "clear" ? { clear: tags } : {}),
              });
              invalidateVisionQueries();
              pushToast(tx(locale, `已批量更新 ${out.items.length} 张素材标签`, `Updated tags across ${out.items.length} assets`));
            } catch (err) {
              reportError(err);
            }
          }}
          onPurgeOrphans={async () => {
            try {
              const out = await purgeMut.mutateAsync({});
              invalidateVisionQueries();
              pushToast(tx(locale, `清理完成: ${formatByteSize(out.reclaimedBytes)}`, `Purged ${out.removedBlobs} blobs (${formatByteSize(out.reclaimedBytes)})`));
            } catch (err) {
              reportError(err);
            }
          }}
          onDeleteAsset={async (sha256, deleteBlob) => {
            try {
              await deleteMut.mutateAsync({ sha256, deleteBlob });
              if (selectedSha === sha256) setPreferredSha(null);
              invalidateVisionQueries();
              pushToast(t("vision.toast.deleted"));
            } catch (err) {
              reportError(err);
            }
          }}
        />
        <main className="vision-main-col">
          {selectedSha ? (
            <>
              <VisionSubjectCanvas
                sha256={selectedSha}
                blobUrl={mediaUrl("blob", selectedSha)}
                maskUrl={hasMask ? mediaUrl("mask", selectedSha, maskCacheTick) : null}
                hasMask={hasMask}
                mode={previewMode}
                threshold={maskThreshold}
                safety={safety}
                policyMode={policyMode}
                revealed={revealed}
                onModeChange={(next) => setSubjectView((prev) => ({ ...prev, previewMode: next }))}
                onThresholdChange={(next) => setSubjectView((prev) => ({ ...prev, maskThreshold: next }))}
                onToggleReveal={() =>
                  setSafetyUi((prev) => {
                    const next = new Set(prev.revealedShas);
                    if (next.has(selectedSha)) next.delete(selectedSha);
                    else next.add(selectedSha);
                    return { ...prev, revealedShas: next };
                  })
                }
                onMarkSafeOverride={() => {
                  void nsfwOverrideMut
                    .mutateAsync({ sha256: selectedSha, level: "safe" })
                    .then(() => {
                      invalidateVisionQueries();
                      pushToast(tx(locale, "已设为手动安全覆盖", "Saved manual Safe override"));
                    })
                    .catch(reportError);
                }}
              />
              <WatermarkRegionEditor
                sha256={selectedSha}
                imageUrl={mediaUrl("blob", selectedSha)}
                confirmed={confirmedWatermarks}
                candidates={candidateWatermarks}
                draftRects={watermarkState.draftsBySha[selectedSha] ?? null}
                preferGpu={preferGpu}
                detecting={wmDetectMut.isPending}
                saving={wmUpdateMut.isPending}
                occluded={occluded}
                onDraftChange={(next) =>
                  setWatermarkState((prev) => ({
                    ...prev,
                    draftsBySha: { ...prev.draftsBySha, [selectedSha]: next },
                  }))
                }
                onDetect={async (gpu) => {
                  try {
                    const view = await wmDetectMut.mutateAsync({ sha256: selectedSha, preferGpu: gpu });
                    setWatermarkState((prev) => ({
                      ...prev,
                      candidatesBySha: { ...prev.candidatesBySha, [selectedSha]: view.candidates },
                    }));
                    invalidateVisionQueries();
                    pushToast(view.candidates.length > 0 ? t("vision.watermark.suggestions", { count: view.candidates.length }) : t("vision.watermark.none"));
                  } catch (err) {
                    reportError(err);
                  }
                }}
                onSave={async (confirmed) => {
                  try {
                    const res = await wmUpdateMut.mutateAsync({ sha256: selectedSha, confirmed });
                    setWatermarkState((prev) => ({
                      ...prev,
                      draftsBySha: { ...prev.draftsBySha, [selectedSha]: null },
                    }));
                    invalidateVisionQueries();
                    pushToast(isProposalIntercept(res) && res.proposal ? `Staged proposal #${res.proposal.number}` : t("vision.watermark.saved"));
                  } catch (err) {
                    reportError(err);
                  }
                }}
              />
              <VisionTagsAndPalettePanel
                sha256={selectedSha}
                autoTags={autoTags}
                userTags={userTags}
                effectiveTags={effectiveTags}
                palettes={palettes}
                characterColors={characterColors}
                hasMask={hasMask}
                maskThreshold={maskThreshold}
                busy={anyBusy}
                onAnalyze={handleRunAnalyze}
                onUpdateUserTags={async (payload) => {
                  try {
                    const res = await updateTagsMut.mutateAsync({ sha256: selectedSha, ...payload });
                    invalidateVisionQueries();
                    if (isProposalIntercept(res) && res.proposal) pushToast(`Staged tag proposal #${res.proposal.number}`);
                  } catch (err) {
                    reportError(err);
                  }
                }}
                onRecomputePalette={async (payload) => {
                  try {
                    await paletteMut.mutateAsync({ sha256: selectedSha, ...payload });
                    invalidateVisionQueries();
                    pushToast(t("vision.toast.paletteUpdated"));
                  } catch (err) {
                    reportError(err);
                  }
                }}
                onExtractCharacterColors={async () => {
                  try {
                    await charColorsMut.mutateAsync({ sha256: selectedSha });
                    invalidateVisionQueries();
                    pushToast(tx(locale, "已完成角色特征配色提取", "Extracted character color roles"));
                  } catch (err) {
                    reportError(err);
                  }
                }}
                onCopyText={handleCopyText}
              />
            </>
          ) : (
            <Card className="flex flex-1 flex-col items-center justify-center gap-3 border-dashed p-12 text-center">
              <Eye className="h-8 w-8 text-[var(--fg-muted)]" />
              <div className="text-sm font-medium">{t("vision.emptyTitle")}</div>
              <p className="max-w-md text-xs text-[var(--fg-secondary)]">{t("vision.tip")}</p>
              <Button size="sm" variant="primary" onClick={() => filePickerRef.current?.click()}>
                {t("vision.pickImages")}
              </Button>
            </Card>
          )}
        </main>
        <section className="vision-inspector-col">
          <Card className="p-3 space-y-3">
            <div className="flex items-center gap-1.5 text-xs font-semibold">
              <Cpu className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
              <span>{tx(locale, "ONNX 推理与硬件调度", "ONNX Execution Target")}</span>
            </div>
            <div className="space-y-1">
              <span className="text-[11px] text-[var(--fg-secondary)]">{t("vision.inspector.computeLocation")}</span>
              <Select
                value={targetMode}
                onValueChange={(v) => setAnalyzeConfig((prev) => ({ ...prev, targetMode: v as VisionTargetMode }))}
              >
                <SelectTrigger aria-label={t("vision.inspector.computeLocation")}><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">{t("vision.inspector.computeAuto")}</SelectItem>
                  <SelectItem value="local">{t("vision.inspector.computeLocal")}</SelectItem>
                  <SelectItem value="cloud">{t("vision.inspector.computeCloud")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex items-center justify-between text-xs">
              <span className="text-[var(--fg-secondary)]">{tx(locale, "优先 GPU 加速", "Prefer GPU Acceleration")}</span>
              <Switch
                checked={preferGpu}
                aria-label="Prefer GPU acceleration"
                onCheckedChange={(next) => setAnalyzeConfig((prev) => ({ ...prev, preferGpu: next }))}
              />
            </div>
            <div className="flex items-center justify-between text-xs">
              <span className="text-[var(--fg-secondary)]">{tx(locale, "强制重算缓存", "Force Re-Analyze Cache")}</span>
              <Switch
                checked={forceAnalyze}
                aria-label="Force re-analyze"
                onCheckedChange={(next) => setAnalyzeConfig((prev) => ({ ...prev, forceAnalyze: next }))}
              />
            </div>
          </Card>
          {selectedSha ? (
            <VisionSafetyPanel
              sha256={selectedSha}
              safety={safety}
              policyMode={policyMode}
              policyDecision={policyDecisions[selectedSha]}
              preferGpu={preferGpu}
              busy={anyBusy}
              onPolicyModeChange={(next) => setSafetyUi((prev) => ({ ...prev, policyMode: next }))}
              onRunPolicyCheck={async (mode) => {
                try {
                  const decision = await nsfwCheckMut.mutateAsync({ sha256: selectedSha, policy: mode });
                  setSafetyUi((prev) => ({
                    ...prev,
                    policyDecisions: { ...prev.policyDecisions, [selectedSha]: decision },
                  }));
                  invalidateVisionQueries();
                } catch (err) {
                  reportError(err);
                }
              }}
              onRunDeepScan={async (gpu, usePixai) => {
                try {
                  const out = await nsfwScanMut.mutateAsync({ sha256s: [selectedSha], preferGpu: gpu, usePixai });
                  invalidateVisionQueries();
                  const verdict = out.results[selectedSha];
                  pushToast(verdict ? `Safety verdict: ${verdict.level}` : "Safety scan submitted");
                } catch (err) {
                  reportError(err);
                }
              }}
              onSetManualOverride={async (level: SafetyLevel, note?: string) => {
                try {
                  await nsfwOverrideMut.mutateAsync({ sha256: selectedSha, level, ...(note ? { note } : {}) });
                  invalidateVisionQueries();
                  pushToast(`Manual safety override: ${level}`);
                } catch (err) {
                  reportError(err);
                }
              }}
            />
          ) : null}
          {activeDetail?.promptMeta && Object.keys(activeDetail.promptMeta).length > 0 ? (
            <Card className="p-3">
              <Disclosure defaultOpen={false} title={tx(locale, "PNG 生成元数据", "Embedded PNG Prompt Metadata")}>
                <pre className="max-h-48 overflow-auto rounded bg-[var(--bg-app)] p-2 font-mono text-[10px] text-[var(--fg-secondary)]">
                  {JSON.stringify(activeDetail.promptMeta, null, 2)}
                </pre>
              </Disclosure>
            </Card>
          ) : null}
        </section>
      </div>
    </div>
  );
}
