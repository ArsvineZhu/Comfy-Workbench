import { useEffect, useRef, useState } from "react";
import { Camera, Clipboard, ImagePlus, ZoomIn } from "lucide-react";
import { api, captureScreenPng, readClipboardImagePng, resolveBackendUrl } from "@/api/client";
import type { AssetDetail, AssetSummary, LoraProject, VisionComputeMode } from "@/api/types";
import { ScreenCropModal } from "@/components/ScreenCropModal";
import { VisionInspector } from "@/components/VisionInspector";
import { VisionResultsPanel } from "@/components/VisionResultsPanel";
import { type SubjectPreviewMode, VisionSubjectCanvas } from "@/components/VisionSubjectCanvas";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { InfoTip } from "@/components/ui/tooltip";
import { type MessageKey, useI18n } from "@/i18n";
import { copyToClipboard } from "@/lib/clipboard";
import { ensurePngDataUrl, isSupportedImageFile, readFileAsDataUrl } from "@/lib/files";
import { cn, errorMessage, formatBytes } from "@/lib/utils";

interface VisionViewProps {
  defaultVisionCompute: VisionComputeMode;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

const PREVIEW_MODES: Array<{ id: SubjectPreviewMode; labelKey: MessageKey }> = [
  { id: "original", labelKey: "vision.mode.original" },
  { id: "cutout", labelKey: "vision.mode.cutout" },
  { id: "overlay", labelKey: "vision.mode.overlay" },
];

export function VisionView({ defaultVisionCompute, onNotify }: VisionViewProps) {
  const { t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [assets, setAssets] = useState<AssetSummary[]>([]);
  const [selectedSha, setSelectedSha] = useState<string | null>(null);
  const [detail, setDetail] = useState<AssetDetail | null>(null);
  const [projects, setProjects] = useState<LoraProject[]>([]);
  const [analyzing, setAnalyzing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [dragActive, setDragActive] = useState(false);

  const [previewMode, setPreviewMode] = useState<SubjectPreviewMode>("original");
  const [threshold, setThreshold] = useState(0.5);
  const [tagThreshold, setTagThreshold] = useState(0.26);
  const [colorCount, setColorCount] = useState(5);
  const [useMask, setUseMask] = useState(true);
  const [visionCompute, setVisionCompute] = useState<VisionComputeMode>(defaultVisionCompute);

  const [cropSrc, setCropSrc] = useState<string | null>(null);
  const [previewZoomOpen, setPreviewZoomOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [loraDialogOpen, setLoraDialogOpen] = useState(false);
  const [targetProject, setTargetProject] = useState("");
  const [targetGroup, setTargetGroup] = useState("default");

  useEffect(() => {
    setVisionCompute(defaultVisionCompute);
  }, [defaultVisionCompute]);

  const loadAssets = async (preferSha?: string) => {
    try {
      const [{ assets: list }, { projects: loraList }] = await Promise.all([api.listAssets(), api.listLoraProjects()]);
      setAssets(list);
      setProjects(loraList);
      if (loraList[0] && !targetProject) {
        setTargetProject(loraList[0].name);
      }
      const nextSha = preferSha ?? (list.some((a) => a.sha256 === selectedSha) ? selectedSha : list[0]?.sha256 ?? null);
      setSelectedSha(nextSha);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  useEffect(() => {
    void loadAssets();
  }, []);

  useEffect(() => {
    if (!selectedSha) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    api
      .getAssetDetail(selectedSha)
      .then((res) => {
        if (!cancelled) {
          setDetail(res);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          onNotify(errorMessage(err), "error");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedSha]);

  const importDataUrl = async (dataUrl: string, filename: string) => {
    setImporting(true);
    try {
      const { asset } = await api.importAssetBase64(dataUrl, filename);
      await loadAssets(asset.sha256);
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
  }, []);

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
    try {
      let lastSha: string | undefined;
      for (const file of list) {
        const dataUrl = await readFileAsDataUrl(file);
        const { asset } = await api.importAssetBase64(dataUrl, file.name);
        lastSha = asset.sha256;
      }
      await loadAssets(lastSha);
      onNotify(t("vision.toast.batchImported", { count: list.length }));
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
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
      const res = await api.analyzeAsset(selectedSha, {
        threshold,
        colorCount,
        useSubjectMask: useMask,
        visionCompute,
        ...(paletteOnly ? { paletteOnly: true } : {}),
      });
      setDetail(res);
      setAssets((prev) => prev.map((a) => (a.sha256 === res.asset.sha256 ? res.asset : a)));
      if (res.asset.maskUrl && useMask && !paletteOnly && previewMode === "original") {
        setPreviewMode("overlay");
      }
      if (res.compute) {
        const receipt = formatReceipt(res.compute.backend, res.compute.session);
        onNotify(
          res.compute.fallbackReason
            ? t("vision.receipt.analyzeFallback", { backend: receipt.label })
            : t("vision.receipt.analyzeOk", { backend: receipt.label }),
        );
      } else {
        onNotify(paletteOnly ? t("vision.toast.paletteUpdated") : t("vision.toast.analyzeDone"));
      }
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setAnalyzing(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedSha) {
      return;
    }
    try {
      await api.deleteAsset(selectedSha);
      setSelectedSha(null);
      await loadAssets();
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
      await api.addLoraItem(targetProject, {
        sha256: selectedSha,
        groupFolder: targetGroup.trim() || "default",
      });
      setLoraDialogOpen(false);
      onNotify(t("vision.toast.addedToLora", { project: targetProject }));
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  const handleCopy = async (text: string, hint: string) => {
    await copyToClipboard(text);
    onNotify(hint);
  };

  const activeAsset = detail?.asset ?? assets.find((a) => a.sha256 === selectedSha) ?? null;
  const resolvedMaskUrl = activeAsset?.maskUrl ? resolveBackendUrl(activeAsset.maskUrl) : null;
  const effectivePreviewMode: SubjectPreviewMode = resolvedMaskUrl ? previewMode : "original";
  const receiptBadge = detail?.compute ? formatReceipt(detail.compute.backend, detail.compute.session) : null;

  return (
    <div
      className={cn(
        "flex h-full flex-col overflow-hidden transition-colors",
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

      <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)]/80 px-4">
        <div className="flex items-center gap-2 min-w-0">
          <h1 className="text-sm font-semibold tracking-tight">{t("vision.title")}</h1>
          <InfoTip text={t("vision.tip")} />
          {receiptBadge ? <Badge variant={receiptBadge.variant}>{receiptBadge.label}</Badge> : null}
        </div>

        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="secondary" disabled={importing} onClick={() => fileInputRef.current?.click()}>
            <ImagePlus className="h-3.5 w-3.5" />
            {t("vision.pickImages")}
          </Button>
          <Button size="sm" variant="secondary" disabled={importing} onClick={handleClipboardButton}>
            <Clipboard className="h-3.5 w-3.5" />
            {t("vision.clipboard")}
          </Button>
          <Button size="sm" variant="secondary" disabled={importing} onClick={handleCaptureScreen}>
            <Camera className="h-3.5 w-3.5" />
            {t("vision.captureScreen")}
          </Button>
        </div>
      </header>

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
          <aside className="w-[92px] shrink-0 overflow-y-auto border-r border-[var(--border-hairline)] bg-[var(--bg-sidebar)]/50 p-2 space-y-2">
            {assets.map((asset) => {
              const selected = asset.sha256 === selectedSha;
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
                  <img
                    src={resolveBackendUrl(asset.imageUrl)}
                    crossOrigin="anonymous"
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

          <section className="flex-1 min-w-0 overflow-y-auto p-4 space-y-4">
            {activeAsset ? (
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-3 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="inline-flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-0.5">
                    {PREVIEW_MODES.map((item) => {
                      const disabled = item.id !== "original" && !resolvedMaskUrl;
                      const active = effectivePreviewMode === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          disabled={disabled}
                          title={disabled ? t("vision.mode.disabledHint") : undefined}
                          onClick={() => setPreviewMode(item.id)}
                          className={cn(
                            "rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed",
                            active
                              ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                              : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                          )}
                        >
                          {t(item.labelKey)}
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex items-center gap-2 text-[11px] tabular-mono text-[var(--fg-secondary)]">
                    <span>
                      {activeAsset.width}×{activeAsset.height} · {formatBytes(activeAsset.sizeBytes)}
                    </span>
                    <Button
                      size="icon-sm"
                      variant="outline"
                      onClick={() => setPreviewZoomOpen(true)}
                      aria-label={t("vision.zoomPreview")}
                    >
                      <ZoomIn className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>

                <div className="h-[340px] w-full overflow-hidden rounded-lg border border-[var(--border-hairline)]">
                  <VisionSubjectCanvas
                    imageUrl={resolveBackendUrl(activeAsset.imageUrl)}
                    maskUrl={resolvedMaskUrl}
                    mode={effectivePreviewMode}
                    threshold={threshold}
                    alt={activeAsset.sha256}
                  />
                </div>
              </div>
            ) : null}

            <VisionResultsPanel
              detail={detail}
              tagThreshold={tagThreshold}
              analyzing={analyzing}
              onAnalyze={() => void runAnalyze(false)}
              onCopy={(text, hint) => void handleCopy(text, hint)}
            />
          </section>

          <VisionInspector
            selectedSha={selectedSha}
            hasMask={resolvedMaskUrl !== null}
            hasProjects={projects.length > 0}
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
            onRequestDelete={() => setConfirmDeleteOpen(true)}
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

      <Dialog open={previewZoomOpen} onOpenChange={setPreviewZoomOpen}>
        <DialogContent className="max-w-5xl p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 pr-8">
            <DialogTitle>{t("vision.zoomTitle")}</DialogTitle>
            {resolvedMaskUrl ? (
              <div className="inline-flex items-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-0.5">
                {PREVIEW_MODES.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setPreviewMode(item.id)}
                    className={cn(
                      "rounded px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
                      effectivePreviewMode === item.id
                        ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                        : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                    )}
                  >
                    {t(item.labelKey)}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          {activeAsset ? (
            <div className="mt-2 h-[74vh] overflow-hidden rounded-lg border border-[var(--border-hairline)]">
              <VisionSubjectCanvas
                imageUrl={resolveBackendUrl(activeAsset.imageUrl)}
                maskUrl={resolvedMaskUrl}
                mode={effectivePreviewMode}
                threshold={threshold}
                alt={activeAsset.sha256}
              />
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog open={loraDialogOpen} onOpenChange={setLoraDialogOpen}>
        <DialogContent className="max-w-sm space-y-3">
          <DialogTitle>{t("vision.loraDialog.title")}</DialogTitle>
          <div className="space-y-2 text-xs">
            <div className="space-y-1">
              <label className="text-[11px] text-[var(--fg-secondary)]">{t("vision.loraDialog.project")}</label>
              <Select value={targetProject} onValueChange={setTargetProject}>
                <SelectTrigger>
                  <SelectValue placeholder={t("vision.loraDialog.projectPlaceholder")} />
                </SelectTrigger>
                <SelectContent>
                  {projects.map((p) => (
                    <SelectItem key={p.name} value={p.name}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <label className="text-[11px] text-[var(--fg-secondary)]">{t("vision.loraDialog.group")}</label>
              <Input value={targetGroup} onChange={(e) => setTargetGroup(e.target.value)} placeholder="default" />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" onClick={() => setLoraDialogOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button variant="primary" disabled={!targetProject} onClick={handleAddToLora}>
              {t("vision.loraDialog.confirmAdd")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmDeleteOpen}
        onOpenChange={setConfirmDeleteOpen}
        title={t("vision.deleteConfirm.title")}
        description={t("vision.deleteConfirm.desc")}
        confirmLabel={t("common.delete")}
        variant="destructive"
        onConfirm={() => void handleDelete()}
      />
    </div>
  );
}
