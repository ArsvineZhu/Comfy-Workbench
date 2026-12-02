import { useEffect, useRef, useState } from "react";
import {
  Camera,
  Clipboard,
  FolderPlus,
  ImagePlus,
  Loader2,
  Sparkles,
  Trash2,
  ZoomIn,
} from "lucide-react";
import { api, captureScreenPng, readClipboardImagePng, resolveBackendUrl, writeClipboardText } from "@/api/client";
import type { AssetDetail, AssetSummary, LoraProject, VisionComputeMode } from "@/api/types";
import { ScreenCropModal } from "@/components/ScreenCropModal";
import { VisionResultsPanel } from "@/components/VisionResultsPanel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { InfoTip, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn, errorMessage, formatBytes } from "@/lib/utils";

interface VisionViewProps {
  defaultVisionCompute: VisionComputeMode;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

function ensurePngDataUrl(raw: string): string {
  return raw.startsWith("data:") ? raw : `data:image/png;base64,${raw}`;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error(`读取文件失败: ${file.name}`));
    reader.readAsDataURL(file);
  });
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

  const [threshold, setThreshold] = useState(0.5);
  const [tagThreshold, setTagThreshold] = useState(0.26);
  const [colorCount, setColorCount] = useState(5);
  const [useMask, setUseMask] = useState(true);
  const [visionCompute, setVisionCompute] = useState<VisionComputeMode>(defaultVisionCompute);

  const [cropSrc, setCropSrc] = useState<string | null>(null);
  const [previewZoomOpen, setPreviewZoomOpen] = useState(false);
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
            void readFileAsDataUrl(file).then((url) => importDataUrl(url, file.name || "paste.png"));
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
    const list = Array.from(files).filter((f) => f.type.startsWith("image/") || /\.(png|jpe?g|webp|bmp|gif)$/i.test(f.name));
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

  const runAnalyze = async () => {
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
      });
      setDetail(res);
      if (res.compute) {
        const label = res.compute.backend === "cloud" ? `云端 ${res.compute.session ?? "Colab"}` : "本机推理";
        onNotify(res.compute.fallbackReason ? `分析完成 (${label}, 已回退)` : `分析完成 (${label})`);
      } else {
        onNotify("分析完成");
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

  const copyText = async (text: string, hint: string) => {
    try {
      await writeClipboardText(text);
      onNotify(hint);
    } catch {
      await navigator.clipboard?.writeText(text);
      onNotify(hint);
    }
  };

  const activeAsset = detail?.asset ?? assets.find((a) => a.sha256 === selectedSha) ?? null;

  return (
    <div
      className={cn(
        "relative space-y-4 pb-16 transition-colors",
        dragActive && "rounded-lg ring-2 ring-[var(--geist-blue)]",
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

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h1 className="text-base font-semibold tracking-tight">素材与视觉</h1>
          <InfoTip text="拖入图片、截图或按 Ctrl+V 粘贴后执行分析，提取 Oklab 主体色板与 PixAI 双语标签。优先调用云端 Colab GPU，未连接时自动降级到本机推理。" />
          {detail?.compute ? (
            <Badge variant={detail.compute.backend === "cloud" ? "blue" : "default"}>
              {detail.compute.backend === "cloud" ? `云端 ${detail.compute.session ?? ""}` : "本机推理"}
            </Badge>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button size="sm" variant="secondary" disabled={importing} onClick={() => fileInputRef.current?.click()}>
                <ImagePlus className="h-3.5 w-3.5" />
                选择图片
              </Button>
            </TooltipTrigger>
            <TooltipContent>支持直接拖入多张图片到页面任意位置</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button size="sm" variant="secondary" disabled={importing} onClick={handleClipboardButton}>
                <Clipboard className="h-3.5 w-3.5" />
                剪贴板
              </Button>
            </TooltipTrigger>
            <TooltipContent>读取系统剪贴板图像，也可直接按 Ctrl+V 导入</TooltipContent>
          </Tooltip>

          <Button size="sm" variant="secondary" disabled={importing} onClick={handleCaptureScreen}>
            <Camera className="h-3.5 w-3.5" />
            屏幕截图
          </Button>
        </div>
      </div>

      {assets.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="flex flex-col items-center justify-center gap-3 py-14 text-center">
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
      ) : (
        <>
          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_310px]">
            <VisionResultsPanel
              detail={detail}
              tagThreshold={tagThreshold}
              analyzing={analyzing}
              onAnalyze={() => void runAnalyze()}
              onCopy={(text, hint) => void copyText(text, hint)}
            />

            <div className="space-y-3">
              <Card>
                <CardContent className="p-3 space-y-2.5">
                  {activeAsset ? (
                    <>
                      <button
                        type="button"
                        onClick={() => setPreviewZoomOpen(true)}
                        className="group relative flex h-44 w-full items-center justify-center overflow-hidden rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] cursor-zoom-in"
                      >
                        <img
                          src={resolveBackendUrl(activeAsset.imageUrl)}
                          alt={activeAsset.sha256}
                          className="max-h-full max-w-full object-contain"
                        />
                        <span className="absolute right-2 top-2 rounded bg-black/65 p-1 text-white opacity-0 transition-opacity group-hover:opacity-100">
                          <ZoomIn className="h-3.5 w-3.5" />
                        </span>
                      </button>
                      <div className="flex items-center justify-between text-[11px] tabular-mono text-[var(--fg-secondary)]">
                        <span>
                          {activeAsset.width}x{activeAsset.height}
                        </span>
                        <span>{formatBytes(activeAsset.sizeBytes)}</span>
                      </div>
                    </>
                  ) : null}
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="py-2.5 border-b border-[var(--border-hairline)]">
                  <CardTitle>分析参数</CardTitle>
                </CardHeader>
                <CardContent className="pt-3 space-y-3">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-[var(--fg-secondary)]">标签显示阈值</span>
                      <span className="tabular-mono">{tagThreshold.toFixed(2)}</span>
                    </div>
                    <Slider
                      value={[tagThreshold]}
                      min={0.1}
                      max={0.8}
                      step={0.02}
                      onValueChange={(vals) => vals[0] !== undefined && setTagThreshold(vals[0])}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-[var(--fg-secondary)]">色彩数量</span>
                      <span className="tabular-mono">{colorCount}</span>
                    </div>
                    <Slider
                      value={[colorCount]}
                      min={3}
                      max={8}
                      step={1}
                      onValueChange={(vals) => vals[0] !== undefined && setColorCount(vals[0])}
                    />
                  </div>

                  <div className="flex items-center justify-between py-0.5 text-[11px]">
                    <span className="text-[var(--fg-secondary)]">U2Net 主体抠图</span>
                    <Switch checked={useMask} onCheckedChange={setUseMask} />
                  </div>

                  {useMask ? (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-[var(--fg-secondary)]">主体阈值</span>
                        <span className="tabular-mono">{threshold.toFixed(2)}</span>
                      </div>
                      <Slider
                        value={[threshold]}
                        min={0.2}
                        max={0.85}
                        step={0.05}
                        onValueChange={(vals) => vals[0] !== undefined && setThreshold(vals[0])}
                      />
                    </div>
                  ) : null}

                  <div className="space-y-1">
                    <span className="text-[11px] text-[var(--fg-secondary)]">本次推理位置</span>
                    <Select value={visionCompute} onValueChange={(v) => setVisionCompute(v as VisionComputeMode)}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="auto">自动优先云端</SelectItem>
                        <SelectItem value="cloud">强制云端 Colab</SelectItem>
                        <SelectItem value="local">强制本机推理</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <Button variant="primary" className="w-full" disabled={analyzing || !selectedSha} onClick={runAnalyze}>
                    {analyzing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                    {analyzing ? "分析中..." : "分析图像"}
                  </Button>

                  <div className="grid grid-cols-2 gap-1.5">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!selectedSha || projects.length === 0}
                      onClick={() => setLoraDialogOpen(true)}
                    >
                      <FolderPlus className="h-3 w-3" />
                      加入 LoRA
                    </Button>
                    <Button size="sm" variant="destructive" disabled={!selectedSha} onClick={handleDelete}>
                      <Trash2 className="h-3 w-3" />
                      删除素材
                    </Button>
                  </div>
                </CardContent>
              </Card>
            </div>
          </div>

          <Card>
            <CardContent className="p-2.5">
              <div className="flex items-center gap-2 overflow-x-auto pb-1">
                {assets.map((asset) => {
                  const selected = asset.sha256 === selectedSha;
                  return (
                    <button
                      key={asset.sha256}
                      type="button"
                      onClick={() => setSelectedSha(asset.sha256)}
                      className={cn(
                        "relative h-14 w-14 shrink-0 overflow-hidden rounded-md border bg-[var(--bg-app)] transition-all cursor-pointer",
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
                    </button>
                  );
                })}
              </div>
            </CardContent>
          </Card>
        </>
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
        <DialogContent className="max-w-4xl p-4">
          <DialogTitle className="pr-8">素材大图预览</DialogTitle>
          {activeAsset ? (
            <div className="mt-2 flex max-h-[78vh] items-center justify-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
              <img
                src={resolveBackendUrl(activeAsset.imageUrl)}
                alt={activeAsset.sha256}
                className="max-h-[72vh] max-w-full object-contain"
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
    </div>
  );
}
