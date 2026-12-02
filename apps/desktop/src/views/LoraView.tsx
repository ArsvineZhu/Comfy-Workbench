import { useEffect, useRef, useState } from "react";
import {
  Ban,
  CheckCircle2,
  ClipboardCheck,
  FileSliders,
  FolderInput,
  FolderOpen,
  FolderSync,
  ImagePlus,
  Layers,
  Loader2,
  Plus,
  Sparkles,
} from "lucide-react";
import { api, openLocalPath, resolveBackendUrl, writeClipboardText } from "@/api/client";
import type { ComfyInstance, JobSnapshot, LoraProject, LoraProjectDetail, VisionComputeMode } from "@/api/types";
import { LoraAuditDashboard } from "@/components/LoraAuditDashboard";
import { LoraColabPanel } from "@/components/LoraColabPanel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { InfoTip } from "@/components/ui/tooltip";
import { cn, errorMessage } from "@/lib/utils";

interface LoraViewProps {
  instances: ComfyInstance[];
  visionCompute: VisionComputeMode;
  activeJob: JobSnapshot | null;
  onStartJob: (job: JobSnapshot) => void;
  onCancelJob: (jobId: string) => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error(`读取文件失败: ${file.name}`));
    reader.readAsDataURL(file);
  });
}

export function LoraView({
  instances,
  visionCompute,
  activeJob,
  onStartJob,
  onCancelJob,
  onNotify,
}: LoraViewProps) {
  const filesInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const [projects, setProjects] = useState<LoraProject[]>([]);
  const [selectedName, setSelectedName] = useState<string>("");
  const [detail, setDetail] = useState<LoraProjectDetail | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [importGroup, setImportGroup] = useState("default");

  const [preset, setPreset] = useState<"lora" | "locon">("locon");
  const [targetSteps, setTargetSteps] = useState<number>(1600);

  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newPreset, setNewPreset] = useState<"lora" | "locon">("locon");
  const [newTrigger, setNewTrigger] = useState("");

  useEffect(() => {
    folderInputRef.current?.setAttribute("webkitdirectory", "");
    folderInputRef.current?.setAttribute("directory", "");
  }, []);

  const loadProjects = async (preferName?: string) => {
    try {
      const { projects: list } = await api.listLoraProjects();
      setProjects(list);
      const next = preferName ?? (list.some((p) => p.name === selectedName) ? selectedName : list[0]?.name ?? "");
      setSelectedName(next);
      if (next) {
        const loaded = await api.getLoraProject(next);
        setDetail(loaded);
        setPreset(loaded.project.preset);
      } else {
        setDetail(null);
      }
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  useEffect(() => {
    void loadProjects();
  }, []);

  const selectProject = async (name: string) => {
    setSelectedName(name);
    try {
      const loaded = await api.getLoraProject(name);
      setDetail(loaded);
      setPreset(loaded.project.preset);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  const handleCreateProject = async () => {
    if (!newName.trim()) {
      return;
    }
    try {
      const { project } = await api.createLoraProject({
        name: newName.trim(),
        preset: newPreset,
        triggerWord: newTrigger.trim(),
      });
      setCreateOpen(false);
      setNewName("");
      setNewTrigger("");
      await loadProjects(project.name);
      onNotify(`已创建 LoRA 项目 ${project.name}`);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  const handleBatchImport = async (fileList: FileList | null) => {
    if (!selectedName || !fileList || fileList.length === 0) {
      return;
    }
    const imageFiles = Array.from(fileList).filter(
      (f) => f.type.startsWith("image/") || /\.(png|jpe?g|webp|bmp)$/i.test(f.name),
    );
    if (imageFiles.length === 0) {
      onNotify("未发现受支持的图片文件", "error");
      return;
    }
    setBusyAction("import");
    try {
      const batch: Array<{ filename: string; groupFolder: string; imageBase64: string }> = [];
      for (const file of imageFiles) {
        const rel = file.webkitRelativePath;
        const segments = rel ? rel.split("/").filter(Boolean) : [];
        const inferredGroup = segments.length >= 2 ? segments[segments.length - 2] ?? importGroup : importGroup;
        batch.push({
          filename: file.name,
          groupFolder: inferredGroup || "default",
          imageBase64: await readAsDataUrl(file),
        });
      }
      const res = await api.importLoraBatch(selectedName, batch);
      await selectProject(selectedName);
      onNotify(`已批量导入 ${res.importedCount} 张图像到 01_raw`);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyAction(key);
    try {
      await fn();
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const openDir = async (dirPath: string | undefined) => {
    if (!dirPath) {
      return;
    }
    try {
      await openLocalPath(dirPath);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  const colabInstances = instances.filter((i) => i.kind === "colab");

  return (
    <div className="space-y-4 pb-16">
      <input
        ref={filesInputRef}
        type="file"
        multiple
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          void handleBatchImport(e.target.files);
          e.target.value = "";
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          void handleBatchImport(e.target.files);
          e.target.value = "";
        }}
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-base font-semibold tracking-tight">LoRA 工坊</h1>
          <InfoTip text="磁盘 01_raw 文件夹与数据库双向同步。建议依次执行：批量打标、健康审计、准备训练集、生成训练方案并推送至 Colab。" />

          {projects.length > 0 ? (
            <div className="w-44">
              <Select value={selectedName} onValueChange={(v) => void selectProject(v)}>
                <SelectTrigger>
                  <SelectValue placeholder="选择项目" />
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
          ) : null}

          {detail ? (
            <div className="flex items-center gap-1.5">
              <Badge variant="blue">{detail.project.preset.toUpperCase()}</Badge>
              <Badge variant="outline">{detail.items.length} 张</Badge>
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {detail ? (
            <>
              <Button size="sm" variant="outline" onClick={() => void openDir(detail.paths.rawDir)}>
                <FolderOpen className="h-3.5 w-3.5" />
                01_raw
              </Button>
              <Button size="sm" variant="outline" onClick={() => void openDir(detail.paths.datasetDir)}>
                <FolderOpen className="h-3.5 w-3.5" />
                训练集
              </Button>
              <Button size="sm" variant="outline" onClick={() => void openDir(detail.paths.outputDir)}>
                <FolderOpen className="h-3.5 w-3.5" />
                输出
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={busyAction !== null}
                onClick={() =>
                  void runAction("sync", async () => {
                    const res = await api.syncLoraRaw(selectedName);
                    await selectProject(selectedName);
                    onNotify(`已扫描同步 01_raw，当前 ${res.count} 张图像`);
                  })
                }
              >
                <FolderSync className="h-3.5 w-3.5" />
                扫描磁盘
              </Button>
            </>
          ) : null}
          <Button size="sm" variant="primary" onClick={() => setCreateOpen(true)}>
            <Plus className="h-3.5 w-3.5" />
            新建项目
          </Button>
        </div>
      </div>

      {!detail ? (
        <Card className="border-dashed">
          <CardContent className="flex flex-col items-center justify-center gap-3 py-14 text-center">
            <Layers className="h-7 w-7 text-[var(--fg-muted)]" strokeWidth={1.4} />
            <div className="text-xs font-medium text-[var(--fg-primary)]">尚无 LoRA 训练项目</div>
            <Button size="sm" variant="primary" onClick={() => setCreateOpen(true)}>
              新建项目
            </Button>
          </CardContent>
        </Card>
      ) : (
        <>
          <Card>
            <CardContent className="pt-3 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction("tag", async () => {
                        const res = await api.tagLoraProject(selectedName, { visionCompute });
                        await selectProject(selectedName);
                        const backendTag = res.compute?.backend === "cloud" ? "云端" : "本机";
                        onNotify(`打标完成 (${backendTag})：新增 ${res.newlyTagged}，命中缓存 ${res.cachedHits}`);
                      })
                    }
                  >
                    {busyAction === "tag" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                    增量打标
                  </Button>

                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction("audit", async () => {
                        await api.auditLoraProject(selectedName);
                        await selectProject(selectedName);
                        onNotify("数据集审计已更新");
                      })
                    }
                  >
                    <ClipboardCheck className="h-3.5 w-3.5" />
                    生成审计
                  </Button>

                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction("prepare", async () => {
                        const res = await api.prepareLoraProject(selectedName);
                        await selectProject(selectedName);
                        onNotify(`已准备 ${res.preparedCount} 张训练图像，跳过排除 ${res.skippedExcluded} 张`);
                      })
                    }
                  >
                    <Layers className="h-3.5 w-3.5" />
                    准备训练集
                  </Button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <div className="w-24">
                    <Select value={preset} onValueChange={(v) => setPreset(v as "lora" | "locon")}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="locon">LoCon</SelectItem>
                        <SelectItem value="lora">LoRA</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <Input
                    type="number"
                    min={100}
                    step={100}
                    value={targetSteps}
                    onChange={(e) => setTargetSteps(Number(e.target.value) || 1600)}
                    className="w-24 tabular-mono"
                    aria-label="目标步数"
                  />
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction("plan", async () => {
                        const { plan } = await api.planLoraProject(selectedName, { preset, targetSteps });
                        await selectProject(selectedName);
                        onNotify(`已生成配置：共 ${plan.totalSteps} 步`);
                      })
                    }
                  >
                    <FileSliders className="h-3.5 w-3.5" />
                    生成配置
                  </Button>
                </div>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="py-2.5 border-b border-[var(--border-hairline)] flex-wrap">
              <div className="flex items-center gap-2">
                <CardTitle>原始样本库</CardTitle>
                <Badge variant="outline">{detail.items.length} 张</Badge>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Input
                  value={importGroup}
                  onChange={(e) => setImportGroup(e.target.value)}
                  placeholder="默认分组"
                  className="h-7 w-28 text-[11px]"
                />
                <Button size="sm" variant="secondary" disabled={busyAction !== null} onClick={() => filesInputRef.current?.click()}>
                  <ImagePlus className="h-3.5 w-3.5" />
                  导入图片
                </Button>
                <Button size="sm" variant="secondary" disabled={busyAction !== null} onClick={() => folderInputRef.current?.click()}>
                  <FolderInput className="h-3.5 w-3.5" />
                  导入文件夹
                </Button>
              </div>
            </CardHeader>

            <CardContent className="pt-3">
              {detail.items.length === 0 ? (
                <div className="py-8 text-center text-xs text-[var(--fg-muted)]">
                  01_raw 目录为空，可点击右上角批量导入图片或直接放入磁盘文件夹后点击“扫描磁盘”
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 max-h-[340px] overflow-y-auto pr-1">
                  {detail.items.map((item) => (
                    <div
                      key={item.sha256}
                      className={cn(
                        "group overflow-hidden rounded-md border bg-[var(--bg-app)] transition-colors",
                        item.excluded
                          ? "border-[var(--geist-amber)]/45 opacity-60"
                          : "border-[var(--border-hairline)] hover:border-[var(--border-strong)]",
                      )}
                    >
                      <div className="relative h-28 w-full bg-[var(--bg-surface)]">
                        <img
                          src={resolveBackendUrl(item.imageUrl)}
                          alt={item.relPath}
                          className="h-full w-full object-cover"
                        />
                        {item.relPath ? (
                          <button
                            type="button"
                            onClick={() =>
                              void runAction("exclude", async () => {
                                await api.excludeLoraRelPath(selectedName, item.relPath, !item.excluded);
                                await selectProject(selectedName);
                              })
                            }
                            className="absolute right-1.5 top-1.5 rounded bg-black/75 p-1 text-white opacity-0 transition-opacity group-hover:opacity-100 cursor-pointer"
                            title={item.excluded ? "恢复使用" : "排除此图"}
                          >
                            {item.excluded ? (
                              <CheckCircle2 className="h-3 w-3 text-[var(--geist-green)]" />
                            ) : (
                              <Ban className="h-3 w-3 text-[var(--geist-amber)]" />
                            )}
                          </button>
                        ) : null}
                      </div>
                      <div className="space-y-1 p-1.5">
                        <div className="truncate text-[10px] font-medium text-[var(--fg-primary)]">
                          {item.relPath || item.sha256.slice(0, 8)}
                        </div>
                        <div className="flex items-center justify-between gap-1">
                          <Badge variant="outline">{item.groupFolder}</Badge>
                          <span className="tabular-mono text-[10px] text-[var(--fg-muted)]">
                            {item.tagsPreview.length} 词
                          </span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          <LoraAuditDashboard
            auditData={detail.auditData}
            auditReport={detail.auditReport}
            items={detail.items}
            onToggleExclude={(relPath, excluded) =>
              void runAction("exclude", async () => {
                await api.excludeLoraRelPath(selectedName, relPath, excluded);
                await selectProject(selectedName);
                onNotify(excluded ? `已排除 ${relPath}` : `已恢复 ${relPath}`);
              })
            }
          />

          <LoraColabPanel
            projectName={selectedName}
            preset={preset}
            targetSteps={targetSteps}
            planSummary={detail.planSummary}
            colabInstances={colabInstances}
            activeJob={activeJob}
            onTriggerAction={(action, payload) =>
              void runAction(`colab-${action}`, async () => {
                const { job } = await api.loraColabAction(selectedName, action, payload);
                onStartJob(job);
              })
            }
            onCancelJob={onCancelJob}
            onCopyLog={(text) => void writeClipboardText(text).then(() => onNotify("日志已复制到剪贴板"))}
          />
        </>
      )}

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-sm space-y-3">
          <DialogTitle>新建 LoRA 训练项目</DialogTitle>
          <div className="space-y-2.5 text-xs">
            <div className="space-y-1">
              <label className="text-[11px] text-[var(--fg-secondary)]">项目名称</label>
              <Input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="例如 AnimeStyleV2" />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] text-[var(--fg-secondary)]">训练预设</label>
              <Select value={newPreset} onValueChange={(v) => setNewPreset(v as "lora" | "locon")}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="locon">LoCon (LyCORIS)</SelectItem>
                  <SelectItem value="lora">标准 LoRA</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <label className="text-[11px] text-[var(--fg-secondary)]">触发词</label>
              <Input value={newTrigger} onChange={(e) => setNewTrigger(e.target.value)} placeholder="可选，多词用逗号分隔" />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button variant="primary" disabled={!newName.trim()} onClick={handleCreateProject}>
              创建项目
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
