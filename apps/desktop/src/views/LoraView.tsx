import { useEffect, useRef, useState } from "react";
import {
  ClipboardCheck,
  FileSliders,
  FolderOpen,
  FolderSync,
  Layers,
  Loader2,
  Plus,
  Sparkles,
} from "lucide-react";
import { api, openLocalPath, writeClipboardText } from "@/api/client";
import type {
  ComfyInstance,
  GpuPreset,
  JobSnapshot,
  LoraBaseModelOption,
  LoraColabReadiness,
  LoraProject,
  LoraProjectDetail,
  VisionComputeMode,
} from "@/api/types";
import { CreateLoraProjectDialog } from "@/components/CreateLoraProjectDialog";
import { LoraAuditDashboard } from "@/components/LoraAuditDashboard";
import { LoraCaptionEditorDialog } from "@/components/LoraCaptionEditorDialog";
import { LoraColabPanel } from "@/components/LoraColabPanel";
import { LoraRawGallery } from "@/components/LoraRawGallery";
import { LoraTagFilterBar } from "@/components/LoraTagFilterBar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { InfoTip } from "@/components/ui/tooltip";
import { errorMessage } from "@/lib/utils";

interface LoraViewProps {
  instances: ComfyInstance[];
  visionCompute: VisionComputeMode;
  defaultGpu: GpuPreset;
  activeJob: JobSnapshot | null;
  onStartJob: (job: JobSnapshot) => void;
  onCancelJob: (jobId: string) => void;
  onSubmitJobInput?: (jobId: string, text?: string) => void;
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
  defaultGpu,
  activeJob,
  onStartJob,
  onCancelJob,
  onSubmitJobInput,
  onNotify,
}: LoraViewProps) {
  const filesInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const [projects, setProjects] = useState<LoraProject[]>([]);
  const [selectedName, setSelectedName] = useState<string>("");
  const [detail, setDetail] = useState<LoraProjectDetail | null>(null);
  const [baseModels, setBaseModels] = useState<LoraBaseModelOption[]>([]);
  const [readiness, setReadiness] = useState<LoraColabReadiness | null>(null);
  const [readinessLoading, setReadinessLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [importGroup, setImportGroup] = useState("default");

  const [preset, setPreset] = useState<"lora" | "locon">("locon");
  const [targetSteps, setTargetSteps] = useState<number>(1600);
  const [createOpen, setCreateOpen] = useState(false);
  const [editingSha, setEditingSha] = useState<string | null>(null);

  useEffect(() => {
    folderInputRef.current?.setAttribute("webkitdirectory", "");
    folderInputRef.current?.setAttribute("directory", "");
  }, []);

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
        setTargetSteps(loaded.project.targetSteps ?? 1600);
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

  const selectProject = async (name: string) => {
    setSelectedName(name);
    try {
      const loaded = await api.getLoraProject(name);
      setDetail(loaded);
      setPreset(loaded.project.preset);
      setTargetSteps(loaded.project.targetSteps ?? 1600);
      void loadReadiness(name);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  const handleCreateProject = async (payload: {
    name: string;
    preset: "lora" | "locon";
    triggerWord: string;
    baseModel: string;
    predictionType: "eps" | "v_prediction";
  }) => {
    try {
      const { project } = await api.createLoraProject(payload);
      await loadProjects(project.name);
      onNotify(`已创建 LoRA 项目 ${project.name}`);
    } catch (err) {
      onNotify(errorMessage(err), "error");
      throw err;
    }
  };

  const handleConfigPatch = async (patch: {
    preset?: "lora" | "locon";
    baseModel?: string;
    predictionType?: "eps" | "v_prediction";
    targetSteps?: number;
    generalThreshold?: number;
    extraBlacklist?: string[];
    keepTags?: string[];
  }) => {
    if (!selectedName) {
      return;
    }
    await runAction("config", async () => {
      await api.updateLoraConfig(selectedName, patch);
      await selectProject(selectedName);
      onNotify("项目训练配置已更新");
    });
  };

  const handleSaveCaption = async (sha256: string, captionOverride: string | null) => {
    if (!selectedName) {
      return;
    }
    setBusyAction("caption");
    try {
      await api.updateLoraCaption(selectedName, { sha256, captionOverride });
      await selectProject(selectedName);
      onNotify(captionOverride === null ? "已恢复自动清洗标签" : "已保存单图标签");
    } catch (err) {
      onNotify(errorMessage(err), "error");
      throw err;
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddToBlacklist = async (tag: string) => {
    const normalized = tag.trim().toLowerCase().replaceAll("_", " ");
    const existing = detail?.project.extraBlacklist ?? [];
    if (normalized && !existing.includes(normalized)) {
      await handleConfigPatch({ extraBlacklist: [...existing, normalized] });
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
    if (!dirPath) return;
    try {
      await openLocalPath(dirPath);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  const colabInstances = instances.filter((i) => i.kind === "colab");
  const editingItem = detail?.items.find((i) => i.sha256 === editingSha) ?? null;

  return (
    <div className="space-y-4 pb-16">
      <input
        ref={filesInputRef}
        type="file"
        multiple
        accept="image/*"
        className="hidden"
        onChange={(e) => { void handleBatchImport(e.target.files); e.target.value = ""; }}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => { void handleBatchImport(e.target.files); e.target.value = ""; }}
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
              <Badge variant="outline">{detail.project.predictionType === "v_prediction" ? "v-pred" : "eps"}</Badge>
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
                  <div className="w-44">
                    <Select
                      value={detail.project.baseModel}
                      disabled={busyAction !== null}
                      onValueChange={(v) => void handleConfigPatch({ baseModel: v })}
                    >
                      <SelectTrigger>
                        <SelectValue placeholder="选择底模" />
                      </SelectTrigger>
                      <SelectContent>
                        {(baseModels.some((m) => m.filename === detail.project.baseModel)
                          ? baseModels
                          : [
                              {
                                id: detail.project.baseModel,
                                filename: detail.project.baseModel,
                                group: "custom",
                                predictionType: detail.project.predictionType ?? "eps",
                                sizeHint: "",
                                url: "",
                              },
                              ...baseModels,
                            ]
                        ).map((m) => (
                          <SelectItem key={m.filename} value={m.filename}>
                            {m.filename}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="w-28">
                    <Select
                      value={detail.project.predictionType ?? "eps"}
                      disabled={busyAction !== null}
                      onValueChange={(v) => void handleConfigPatch({ predictionType: v as "eps" | "v_prediction" })}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="eps">EPS</SelectItem>
                        <SelectItem value="v_prediction">v-pred</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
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
                        if (detail && targetSteps !== detail.project.targetSteps) {
                          await api.updateLoraConfig(selectedName, { targetSteps });
                        }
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

          <LoraTagFilterBar
            generalThreshold={detail.project.generalThreshold ?? 0.26}
            extraBlacklist={detail.project.extraBlacklist ?? []}
            keepTags={detail.project.keepTags ?? []}
            busy={busyAction !== null}
            onUpdateConfig={handleConfigPatch}
          />

          <LoraRawGallery
            items={detail.items}
            importGroup={importGroup}
            busy={busyAction !== null}
            onChangeImportGroup={setImportGroup}
            onPickFiles={() => filesInputRef.current?.click()}
            onPickFolder={() => folderInputRef.current?.click()}
            onToggleExclude={(relPath, excluded) =>
              void runAction("exclude", async () => {
                await api.excludeLoraRelPath(selectedName, relPath, excluded);
                await selectProject(selectedName);
              })
            }
            onSelectItem={(item) => setEditingSha(item.sha256)}
          />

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
            gpu={defaultGpu}
            planSummary={detail.planSummary}
            colabInstances={colabInstances}
            readiness={readiness}
            readinessLoading={readinessLoading}
            activeJob={activeJob}
            onAutoTrain={(payload) =>
              void runAction("colab-auto-train", async () => {
                const { job } = await api.startLoraAutoTrain(selectedName, payload);
                onStartJob(job);
              })
            }
            onAttachTrain={(sess) =>
              void runAction("colab-attach", async () => {
                const { job } = await api.attachLoraTrain(selectedName, { session: sess });
                onStartJob(job);
              })
            }
            onRefreshReadiness={() => void loadReadiness(selectedName)}
            onTriggerAction={(action, payload) =>
              void runAction(`colab-${action}`, async () => {
                const { job } = await api.loraColabAction(selectedName, action, payload);
                onStartJob(job);
              })
            }
            onCancelJob={onCancelJob}
            onSubmitInput={onSubmitJobInput}
            onCopyLog={(text) => void writeClipboardText(text).then(() => onNotify("日志已复制到剪贴板"))}
          />
        </>
      )}

      <CreateLoraProjectDialog open={createOpen} onOpenChange={setCreateOpen} baseModels={baseModels} onCreate={handleCreateProject} />

      <LoraCaptionEditorDialog
        open={editingItem !== null}
        item={editingItem}
        busy={busyAction !== null}
        onOpenChange={(open) => !open && setEditingSha(null)}
        onSaveCaption={handleSaveCaption}
        onAddToBlacklist={handleAddToBlacklist}
      />
    </div>
  );
}
