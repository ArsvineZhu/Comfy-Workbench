import { useEffect, useRef, useState } from "react";
import { Camera, Clipboard, ImagePlus, ZoomIn } from "lucide-react";
import { api, captureScreenPng, readClipboardImagePng, resolveBackendUrl } from "@/api/client";
import type { AssetDetail, AssetSummary, ComputeReceipt, LoraProject, VisionComputeMode } from "@/api/types";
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
import { copyToClipboard } from "@/lib/clipboard";
import { ensurePngDataUrl, isSupportedImageFile, readFileAsDataUrl } from "@/lib/files";
import { cn, errorMessage, formatBytes } from "@/lib/utils";

interface VisionViewProps {
  defaultVisionCompute: VisionComputeMode;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

const PREVIEW_MODES: Array<{ id: SubjectPreviewMode; label: string }> = [
  { id: "original", label: "原图" },
  { id: "cutout", label: "主体抠图" },
  { id: "overlay", label: "蒙版叠加" },
];

function formatComputeReceipt(compute: ComputeReceipt): { label: string; variant: "blue" | "green" | "default" } {
  if (compute.backend === "cloud") {
    return { label: `云端 ${compute.session ?? ""}`.trim(), variant: "blue" };
  }
  if (compute.backend === "cached") {
    return { label: "蒙版缓存复用", variant: "green" };
  }
  return { label: "本机推理", variant: "default" };
}

export function VisionView({ defaultVisionCompute, onNotify }: VisionViewProps) {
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
      onNotify("素材已导入");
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
        onNotify("剪贴板中未检测到图片", "error");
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
        onNotify("未获取到屏幕截图", "error");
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
      onNotify("请选择受支持的图片文件", "error");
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
      onNotify(`已导入 ${list.length} 张素材`);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setImporting(false);
    }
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
        const receipt = formatComputeReceipt(res.compute);
        onNotify(res.compute.fallbackReason ? `分析完成 (${receipt.label}, 已回退)` : `分析完成 (${receipt.label})`);
      } else {
        onNotify(paletteOnly ? "已基于缓存蒙版更新色板" : "分析完成");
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
      onNotify("素材已删除");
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
      onNotify(`已加入 LoRA 项目 ${targetProject}`);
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
  const receiptBadge = detail?.compute ? formatComputeReceipt(detail.compute) : null;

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
          <h1 className="text-sm font-semibold tracking-tight">素材与视觉</h1>
          <InfoTip text="拖入图片、截图或按 Ctrl+V 粘贴后执行分析，提取 U2Net 主体蒙版、Oklab 色板与 PixAI 双语标签。" />
          {receiptBadge ? <Badge variant={receiptBadge.variant}>{receiptBadge.label}</Badge> : null}
        </div>

        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="secondary" disabled={importing} onClick={() => fileInputRef.current?.click()}>
            <ImagePlus className="h-3.5 w-3.5" />
            选择图片
          </Button>
          <Button size="sm" variant="secondary" disabled={importing} onClick={handleClipboardButton}>
            <Clipboard className="h-3.5 w-3.5" />
            剪贴板
          </Button>
          <Button size="sm" variant="secondary" disabled={importing} onClick={handleCaptureScreen}>
            <Camera className="h-3.5 w-3.5" />
            屏幕截图
          </Button>
        </div>
      </header>

      {assets.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <Card className="w-full max-w-md border-dashed">
            <CardContent className="flex flex-col items-center justify-center gap-3 py-12 text-center">
              <ImagePlus className="h-7 w-7 text-[var(--fg-muted)]" strokeWidth={1.4} />
              <div className="text-xs font-medium text-[var(--fg-primary)]">暂无视觉素材</div>
              <div className="flex items-center gap-2">
                <Button size="sm" variant="primary" onClick={() => fileInputRef.current?.click()}>
                  导入图片
                </Button>
                <Button size="sm" variant="secondary" onClick={handleClipboardButton}>
                  读取剪贴板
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
                    alt={asset.sha256}
                    className="h-full w-full object-cover"
                  />
                  {asset.maskUrl ? (
                    <span
                      title="已缓存主体蒙版"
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
                          title={disabled ? "需先执行含 U2Net 主体抠图的分析" : undefined}
                          onClick={() => setPreviewMode(item.id)}
                          className={cn(
                            "rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed",
                            active
                              ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                              : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                          )}
                        >
                          {item.label}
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
                      aria-label="放大预览"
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
            <DialogTitle>素材大图预览</DialogTitle>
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
                    {item.label}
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
          <DialogTitle>添加到 LoRA 项目</DialogTitle>
          <div className="space-y-2 text-xs">
            <div className="space-y-1">
              <label className="text-[11px] text-[var(--fg-secondary)]">目标项目</label>
              <Select value={targetProject} onValueChange={setTargetProject}>
                <SelectTrigger>
                  <SelectValue placeholder="选择 LoRA 项目" />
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
              <label className="text-[11px] text-[var(--fg-secondary)]">概念或分组目录</label>
              <Input value={targetGroup} onChange={(e) => setTargetGroup(e.target.value)} placeholder="default" />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" onClick={() => setLoraDialogOpen(false)}>
              取消
            </Button>
            <Button variant="primary" disabled={!targetProject} onClick={handleAddToLora}>
              确认添加
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmDeleteOpen}
        onOpenChange={setConfirmDeleteOpen}
        title="确认删除该视觉素材？"
        description="将从本地素材库与缓存中移除原图、主体蒙版、色板与标签记录。"
        confirmLabel="确认删除"
        variant="destructive"
        onConfirm={() => void handleDelete()}
      />
    </div>
  );
}
