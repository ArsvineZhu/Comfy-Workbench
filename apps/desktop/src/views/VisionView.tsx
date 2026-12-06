import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Camera, Clipboard, Eye, ImagePlus } from "lucide-react";
import { resolveBackendUrl } from "@/api/http";
import { hubKeys, hubQueries } from "@/api/hubQueries";
import { loraApi } from "@/api/lora";
import type { VisionComputeMode } from "@/api/system";
import { type AssetSummary, type ImageRegion, type VisionSource, visionApi } from "@/api/vision";
import { SafeImage } from "@/components/SafeImage";
import { ScreenCropModal } from "@/components/ScreenCropModal";
import { VisionAddToLoraDialog, VisionPreviewCard, VisionZoomDialog } from "@/components/VisionDialogs";
import { VisionInspector } from "@/components/VisionInspector";
import { VisionResultsPanel } from "@/components/VisionResultsPanel";
import { useWatermarkRegions } from "@/hooks/useWatermarkRegions";
import { useCharacterColors } from "@/hooks/useCharacterColors";
import type { SubjectPreviewMode } from "@/components/VisionSubjectCanvas";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useI18n } from "@/i18n";
import { ensurePngDataUrl, isSupportedImageFile, readFileAsDataUrl } from "@/lib/files";
import { nsfwCheckForAsset } from "@/lib/nsfw";
import { canCaptureScreen, captureScreenPng, copyText, readClipboardImagePng } from "@/lib/platform";
import { cn, errorMessage } from "@/lib/utils";
import { HubPageHeader } from "./HubPageHeader";
import { VisionGalleryPicker } from "./VisionGalleryPicker";

interface VisionViewProps {
  isActive?: boolean;
  activeInstanceUrl?: string;
  inboundSha: string | null;
  onConsumeInboundSha: () => void;
  onSendToVision: (source: VisionSource) => Promise<boolean>;
  sendingToVision: boolean;
  defaultVisionCompute: VisionComputeMode;
  onSendToStudio?: (tags: string) => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

export function VisionView({ isActive = true, activeInstanceUrl, inboundSha, onConsumeInboundSha, onSendToVision, sendingToVision, defaultVisionCompute, onSendToStudio, onNotify }: VisionViewProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const assetsQuery = useQuery({ ...hubQueries.assets(), enabled: isActive });
  const assets = assetsQuery.data?.assets ?? [];
  const [preferredSha, setSelectedSha] = useState<string | null>(null);
  const selected = assets.find((asset) => asset.sha256 === preferredSha) ?? assets[0];
  const selectedSha = selected?.sha256 ?? null;
  const selectedShaRef = useRef(selectedSha);
  selectedShaRef.current = selectedSha;
  const detailQuery = useQuery({ ...hubQueries.asset(selectedSha ?? ""), enabled: isActive && Boolean(selectedSha) });
  const detail = detailQuery.data ?? null;
  const characterColors = useCharacterColors(selectedSha ?? "", isActive);
  const [analyzing, setAnalyzing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [dragActive, setDragActive] = useState(false);

  const [previewMode, setPreviewMode] = useState<SubjectPreviewMode>("original");
  const [threshold, setThreshold] = useState(0.5);
  const [tagThreshold, setTagThreshold] = useState(0.26);
  const [colorCount, setColorCount] = useState(5);
  const [useMask, setUseMask] = useState(true);
  const [watermarkEnabled, setWatermarkEnabled] = useState(true);
  const [watermarkConfidence, setWatermarkConfidence] = useState(0.25);
  const [regionDrafts, setRegionDrafts] = useState<Record<string, ImageRegion[]>>({});
  const [editingRegionsSha, setEditingRegionsSha] = useState<string | null>(null);
  const editingRegionsRef = useRef(editingRegionsSha);
  editingRegionsRef.current = editingRegionsSha;
  const [savingRegionShas, setSavingRegionShas] = useState<Set<string>>(() => new Set());
  const watermark = useWatermarkRegions({
    sha256: selectedSha ?? "", draft: selectedSha ? regionDrafts[selectedSha] : undefined,
    minConfidence: watermarkConfidence, enabled: isActive,
    onChange: (rects) => {
      if (!selectedSha) return;
      setRegionDrafts((current) => ({ ...current, [selectedSha]: rects }));
      setEditingRegionsSha(selectedSha);
    },
  });
  const [visionCompute, setVisionCompute] = useState<VisionComputeMode>(defaultVisionCompute);

  const [cropSrc, setCropSrc] = useState<string | null>(null);
  const [previewZoomOpen, setPreviewZoomOpen] = useState(false);
  const [loraDialogOpen, setLoraDialogOpen] = useState(false);
  const projectsQuery = useQuery({ ...hubQueries.loraProjects(), enabled: isActive && loraDialogOpen });
  const projects = projectsQuery.data?.projects ?? [];
  const [preferredProject, setTargetProject] = useState("");
  const targetProject = projects.find((project) => project.name === preferredProject)?.name ?? projects[0]?.name ?? "";
  const [targetGroup, setTargetGroup] = useState("default");

  useEffect(() => {
    setVisionCompute(defaultVisionCompute);
  }, [defaultVisionCompute]);

  useEffect(() => {
    if (isActive && inboundSha) {
      setSelectedSha(inboundSha);
      onConsumeInboundSha();
    }
  }, [inboundSha, isActive, onConsumeInboundSha]);

  const queryError = assetsQuery.error ?? detailQuery.error ?? characterColors.cached.error ?? (loraDialogOpen ? projectsQuery.error : null);
  useEffect(() => {
    if (isActive && queryError) {
      onNotify(errorMessage(queryError), "error");
    }
  }, [isActive, onNotify, queryError]);

  const addImportedAssets = async (imported: AssetSummary[]) => {
    if (imported.length === 0) return;
    const queryKey = hubQueries.assets().queryKey;
    await queryClient.cancelQueries({ queryKey });
    const bySha = new Map(imported.map((asset) => [asset.sha256, asset]));
    queryClient.setQueryData(queryKey, (prev) => ({
      assets: [...[...bySha.values()].reverse(), ...(prev?.assets ?? []).filter((item) => !bySha.has(item.sha256))],
    }));
    setSelectedSha(imported.at(-1)?.sha256 ?? null);
    void queryClient.invalidateQueries({ queryKey });
  };

  const importDataUrl = async (dataUrl: string, filename: string) => {
    setImporting(true);
    try {
      const { asset } = await visionApi.importAssetBase64(dataUrl, filename);
      await addImportedAssets([asset]);
      onNotify(t("vision.toast.imported"));
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setImporting(false);
    }
  };

  const pasteImportRef = useRef(importDataUrl);
  pasteImportRef.current = importDataUrl;

  useEffect(() => {
    if (!isActive) {
      return;
    }
    const onPaste = (event: ClipboardEvent) => {
      const items = event.clipboardData?.items;
      if (!items) {
        return;
      }
      for (const item of items) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            event.preventDefault();
            void readFileAsDataUrl(file).then((url) => pasteImportRef.current(url, file.name || "paste.png"));
            return;
          }
        }
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [isActive]);

  const handleClipboardButton = async () => {
    try {
      const raw = await readClipboardImagePng();
      if (!raw) {
        onNotify(t("vision.toast.clipboardEmpty"), "error");
        return;
      }
      await importDataUrl(ensurePngDataUrl(raw), "clipboard.png");
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  const handleCaptureScreen = async () => {
    try {
      const raw = await captureScreenPng();
      if (!raw) {
        onNotify(t("vision.toast.captureEmpty"), "error");
        return;
      }
      setCropSrc(ensurePngDataUrl(raw));
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  const handleFileChange = async (files: FileList | null) => {
    if (!files || files.length === 0) {
      return;
    }
    const list = Array.from(files).filter(isSupportedImageFile);
    if (list.length === 0) {
      onNotify(t("vision.toast.unsupportedFile"), "error");
      return;
    }
    setImporting(true);
    const imported: AssetSummary[] = [];
    try {
      for (const file of list) {
        const dataUrl = await readFileAsDataUrl(file);
        const { asset } = await visionApi.importAssetBase64(dataUrl, file.name);
        imported.push(asset);
      }
      onNotify(t("vision.toast.batchImported", { count: list.length }));
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      await addImportedAssets(imported);
      setImporting(false);
    }
  };

  const formatReceipt = (backend: "cloud" | "local" | "cached", session: string | null) => {
    if (backend === "cloud") {
      return { label: t("vision.receipt.cloud", { session: session ?? "" }).trim(), variant: "blue" as const };
    }
    if (backend === "cached") {
      return { label: t("vision.receipt.cached"), variant: "green" as const };
    }
    return { label: t("vision.receipt.local"), variant: "default" as const };
  };

  const runAnalyze = async (paletteOnly = false) => {
    if (!selectedSha) {
      return;
    }
    setAnalyzing(true);
    try {
      const imageAnalysis = visionApi.analyzeAsset(selectedSha, {
        threshold,
        colorCount,
        useSubjectMask: useMask,
        visionCompute,
        ...(paletteOnly ? { paletteOnly: true } : {}),
      }).then(async (res) => {
        const detailKey = hubQueries.asset(selectedSha).queryKey;
        const assetsKey = hubQueries.assets().queryKey;
        await Promise.all([
          queryClient.cancelQueries({ queryKey: detailKey }),
          queryClient.cancelQueries({ queryKey: assetsKey }),
        ]);
        queryClient.setQueryData(detailKey, res);
        queryClient.setQueryData(assetsKey, (prev) => prev ? {
          assets: prev.assets.map((asset) => asset.sha256 === res.asset.sha256 ? res.asset : asset),
        } : prev);
        return res;
      });
      const watermarkAnalysis = !paletteOnly && watermarkEnabled ? watermark.detect().then((candidates) => {
        if (selectedShaRef.current === selectedSha && watermark.uncovered(candidates).length) {
          setEditingRegionsSha(selectedSha);
          setPreviewMode("original");
        }
        return candidates;
      }) : Promise.resolve(null);
      const colorAnalysis = paletteOnly ? Promise.resolve(null) : characterColors.extract();
      const [imageResult, watermarkResult, colorResult] = await Promise.allSettled([imageAnalysis, watermarkAnalysis, colorAnalysis]);
      const errors: string[] = [];
      const foundWatermark = watermarkResult.status === "fulfilled" && selectedShaRef.current === selectedSha &&
        Boolean(watermarkResult.value && watermark.uncovered(watermarkResult.value).length);
      if (imageResult.status === "rejected") errors.push(errorMessage(imageResult.reason));
      if (watermarkResult.status === "rejected") {
        errors.push(t("vision.watermark.analysisError", { error: errorMessage(watermarkResult.reason) }));
      }
      if (colorResult.status === "rejected") {
        errors.push(t("vision.results.characterColorsError", { error: errorMessage(colorResult.reason) }));
      }
      if (imageResult.status === "fulfilled") {
        const res = imageResult.value;
        if (!foundWatermark && editingRegionsRef.current !== selectedSha && res.asset.maskUrl && useMask && !paletteOnly &&
          previewMode === "original" && selectedShaRef.current === selectedSha) {
          setPreviewMode("overlay");
        }
        if (!errors.length && res.compute) {
          const receipt = formatReceipt(res.compute.backend, res.compute.session);
          onNotify(
            res.compute.fallbackReason
              ? t("vision.receipt.analyzeFallback", { backend: receipt.label })
              : t("vision.receipt.analyzeOk", { backend: receipt.label }),
          );
        } else if (!errors.length) {
          onNotify(paletteOnly ? t("vision.toast.paletteUpdated") : t("vision.toast.analyzeDone"));
        }
      }
      if (errors.length) onNotify(errors.join("\n"), "error");
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setAnalyzing(false);
    }
  };

  const persistRegions = async (sha: string, rects: ImageRegion[]) => {
    const result = await visionApi.saveWatermarkRegions(sha, rects);
    const queryKey = ["vision", "watermarks", sha] as const;
    queryClient.setQueryData(queryKey, (current: typeof watermark.cached.data) =>
      current ? { ...current, maskRects: result.maskRects } : current);
    setRegionDrafts((current) => {
      const next = { ...current };
      delete next[sha];
      return next;
    });
  };

  const saveRegions = async () => {
    if (!selectedSha) return;
    const sha = selectedSha;
    const draft = regionDrafts[sha];
    if (!draft) return;
    setSavingRegionShas((current) => new Set(current).add(sha));
    try {
      await persistRegions(sha, draft);
      onNotify(t("vision.watermark.saved"));
    } catch (error) {
      onNotify(errorMessage(error), "error");
    } finally {
      setSavingRegionShas((current) => {
        const next = new Set(current);
        next.delete(sha);
        return next;
      });
    }
  };

  const handleDelete = async () => {
    if (!selectedSha) {
      return;
    }
    try {
      await visionApi.removeFromWorkspace(selectedSha);
      const queryKey = hubQueries.assets().queryKey;
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, (prev) => prev ? {
        assets: prev.assets.filter((asset) => asset.sha256 !== selectedSha),
      } : prev);
      onNotify(t("vision.toast.deleted"));
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  const handleAddToLora = async () => {
    if (!selectedSha || !targetProject) {
      return;
    }
    try {
      const draft = regionDrafts[selectedSha];
      if (draft) await persistRegions(selectedSha, draft);
      await loraApi.addItem(targetProject, {
        sha256: selectedSha,
        groupFolder: targetGroup.trim() || "default",
      });
      void queryClient.invalidateQueries({ queryKey: hubKeys.loraProject(targetProject) });
      setLoraDialogOpen(false);
      onNotify(t("vision.toast.addedToLora", { project: targetProject }));
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  const handleCopy = async (text: string, hint: string) => {
    await copyText(text);
    onNotify(hint);
  };

  const activeAsset = detail?.asset ?? assets.find((a) => a.sha256 === selectedSha) ?? null;
  const resolvedMaskUrl = activeAsset?.maskUrl ? resolveBackendUrl(activeAsset.maskUrl) : null;
  const effectivePreviewMode: SubjectPreviewMode = resolvedMaskUrl ? previewMode : "original";
  const receiptBadge = detail?.compute ? formatReceipt(detail.compute.backend, detail.compute.session) : null;

  return (
    <div
      className={cn(
        "flex flex-1 flex-col gap-4 min-h-0 overflow-hidden transition-colors",
        dragActive && "ring-2 ring-inset ring-[var(--geist-blue)]",
      )}
      onDragOver={(e) => {
        e.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={() => setDragActive(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragActive(false);
        void handleFileChange(e.dataTransfer.files);
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          void handleFileChange(e.target.files);
          e.target.value = "";
        }}
      />

      <HubPageHeader icon={Eye} title={t("vision.title")} tip={t("vision.tip")} badge={receiptBadge && <Badge variant={receiptBadge.variant}>{receiptBadge.label}</Badge>}>
        <VisionGalleryPicker activeInstanceUrl={activeInstanceUrl} onSendToVision={onSendToVision} sending={sendingToVision} />
        <Button size="sm" variant="secondary" disabled={importing} onClick={() => fileInputRef.current?.click()}>
          <ImagePlus className="h-3.5 w-3.5" />
          {t("vision.pickImages")}
        </Button>
        <Button size="sm" variant="secondary" disabled={importing} onClick={handleClipboardButton}>
          <Clipboard className="h-3.5 w-3.5" />
          {t("vision.clipboard")}
        </Button>
        {canCaptureScreen() ? (
          <Button size="sm" variant="secondary" disabled={importing} onClick={handleCaptureScreen}>
            <Camera className="h-3.5 w-3.5" />
            {t("vision.captureScreen")}
          </Button>
        ) : null}
      </HubPageHeader>

      {assets.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <Card className="w-full max-w-md border-dashed">
            <CardContent className="flex flex-col items-center justify-center gap-3 py-12 text-center">
              <ImagePlus className="h-7 w-7 text-[var(--fg-muted)]" strokeWidth={1.4} />
              <div className="text-xs font-medium text-[var(--fg-primary)]">{t("vision.emptyTitle")}</div>
              <div className="flex items-center gap-2">
                <Button size="sm" variant="primary" onClick={() => fileInputRef.current?.click()}>
                  {t("vision.emptyImport")}
                </Button>
                <Button size="sm" variant="secondary" onClick={handleClipboardButton}>
                  {t("vision.emptyClipboard")}
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      ) : (
        <div className="flex flex-1 min-h-0 overflow-hidden">
          <aside className="w-[92px] shrink-0 min-h-0 overflow-y-auto border-r border-[var(--border-hairline)] bg-[var(--bg-sidebar)]/50 p-2 space-y-2">
            {assets.map((asset) => {
              const selected = asset.sha256 === selectedSha;
              const check = nsfwCheckForAsset(asset.sha256);
              return (
                <button
                  key={asset.sha256}
                  type="button"
                  onClick={() => setSelectedSha(asset.sha256)}
                  className={cn(
                    "relative block h-[72px] w-[72px] overflow-hidden rounded-md border bg-[var(--bg-app)] transition-all cursor-pointer",
                    selected
                      ? "border-[var(--geist-blue)] ring-2 ring-[var(--geist-blue)]/40"
                      : "border-[var(--border-hairline)] hover:border-[var(--border-strong)]",
                  )}
                >
                  <SafeImage
                    src={resolveBackendUrl(asset.thumbUrl ?? `/api/assets/${encodeURIComponent(asset.sha256)}/thumb?w=160`)}
                    crossOrigin="anonymous"
                    nsfwKey={check.id}
                    check={check}
                    knownVerdict={asset.nsfw ?? null}
                    showBadge={false}
                    loading="lazy"
                    alt={asset.sha256}
                    className="h-full w-full object-cover"
                  />
                  {asset.maskUrl ? (
                    <span
                      title={t("vision.maskCachedHint")}
                      className="absolute right-1 bottom-1 h-2 w-2 rounded-full bg-[var(--geist-blue)] ring-1 ring-black/40"
                    />
                  ) : null}
                </button>
              );
            })}
          </aside>

          <section className="flex-1 min-w-0 min-h-0 overflow-y-auto p-4 space-y-4">
            {activeAsset ? (
              <VisionPreviewCard
                asset={activeAsset}
                maskUrl={resolvedMaskUrl}
                mode={effectivePreviewMode}
                threshold={threshold}
                onModeChange={setPreviewMode}
                onZoom={() => setPreviewZoomOpen(true)}
                regions={watermark}
                regionEditing={editingRegionsSha === selectedSha}
                regionDisabled={watermark.cached.isPending || watermark.cached.isError || (selectedSha !== null && savingRegionShas.has(selectedSha))}
              />
            ) : null}

            <VisionResultsPanel
              detail={detail}
              tagThreshold={tagThreshold}
              analyzing={analyzing}
              characterColors={characterColors.colors}
              extractingCharacterColors={characterColors.extracting}
              onExtractCharacterColors={() => void characterColors.extract().catch((error: unknown) =>
                onNotify(t("vision.results.characterColorsError", { error: errorMessage(error) }), "error"))}
              onAnalyze={() => void runAnalyze(false)}
              onCopy={(text, hint) => void handleCopy(text, hint)}
              onSendToStudio={onSendToStudio}
            />
          </section>

          <VisionInspector
            selectedSha={selectedSha}
            hasMask={resolvedMaskUrl !== null}
            hasProjects={projectsQuery.data === undefined || projects.length > 0}
            analyzing={analyzing}
            tagThreshold={tagThreshold}
            colorCount={colorCount}
            useMask={useMask}
            threshold={threshold}
            visionCompute={visionCompute}
            onTagThresholdChange={setTagThreshold}
            onColorCountChange={setColorCount}
            onUseMaskChange={setUseMask}
            onThresholdChange={setThreshold}
            onVisionComputeChange={setVisionCompute}
            onAnalyze={(paletteOnly) => void runAnalyze(paletteOnly)}
            onOpenLoraDialog={() => setLoraDialogOpen(true)}
            onRemove={() => void handleDelete()}
            watermark={watermark}
            watermarkEnabled={watermarkEnabled}
            onWatermarkEnabledChange={setWatermarkEnabled}
            watermarkConfidence={watermarkConfidence}
            onWatermarkConfidenceChange={setWatermarkConfidence}
            regionEditing={editingRegionsSha === selectedSha}
            onRegionEditingChange={(editing) => setEditingRegionsSha(editing ? selectedSha : null)}
            regionDirty={selectedSha !== null && regionDrafts[selectedSha] !== undefined}
            regionSaving={selectedSha !== null && savingRegionShas.has(selectedSha)}
            onSaveRegions={() => void saveRegions()}
            onDiscardRegions={() => {
              if (!selectedSha) return;
              setRegionDrafts((current) => {
                const next = { ...current };
                delete next[selectedSha];
                return next;
              });
            }}
          />
        </div>
      )}

      <ScreenCropModal
        open={cropSrc !== null}
        imageDataUrl={cropSrc}
        onCancel={() => setCropSrc(null)}
        onConfirm={(dataUrl) => {
          setCropSrc(null);
          void importDataUrl(dataUrl, "screen-capture.png");
        }}
      />

      <VisionZoomDialog
        open={previewZoomOpen}
        onOpenChange={setPreviewZoomOpen}
        asset={activeAsset}
        maskUrl={resolvedMaskUrl}
        mode={effectivePreviewMode}
        threshold={threshold}
        onModeChange={setPreviewMode}
      />


      <VisionAddToLoraDialog
        open={loraDialogOpen}
        onOpenChange={setLoraDialogOpen}
        projects={projects}
        targetProject={targetProject}
        targetGroup={targetGroup}
        onChangeProject={setTargetProject}
        onChangeGroup={setTargetGroup}
        onConfirm={() => void handleAddToLora()}
      />

    </div>
  );
}
