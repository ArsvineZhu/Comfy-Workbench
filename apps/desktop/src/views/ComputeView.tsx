import { useEffect, useState } from "react";
import {
  ChevronDown,
  Cloud,
  Copy,
  ExternalLink,
  FolderSync,
  Link2,
  Loader2,
  Play,
  PowerOff,
  RefreshCw,
  Server,
  Share2,
} from "lucide-react";
import { api, openExternalUrl, writeClipboardText } from "@/api/client";
import type { ComputeStatus, ComputeTarget, GpuPreset, JobSnapshot, StudioSettings } from "@/api/types";
import { JobLogPanel } from "@/components/JobLogPanel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { InfoTip } from "@/components/ui/tooltip";
import { errorMessage } from "@/lib/utils";

interface ComputeViewProps {
  status: ComputeStatus | null;
  activeJob: JobSnapshot | null;
  onRefreshStatus: () => Promise<void>;
  onUpdateSettings: (patch: Partial<StudioSettings>) => Promise<void>;
  onStartJob: (job: JobSnapshot) => void;
  onCancelJob: (jobId: string) => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

export function ComputeView({
  status,
  activeJob,
  onRefreshStatus,
  onUpdateSettings,
  onStartJob,
  onCancelJob,
  onNotify,
}: ComputeViewProps) {
  const [gpu, setGpu] = useState<GpuPreset>(status?.defaultGpu ?? "L4");
  const [profile, setProfile] = useState(status?.defaultStageProfile ?? "cunnylite");
  const [sessionName, setSessionName] = useState("");
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [localExpanded, setLocalExpanded] = useState(false);

  useEffect(() => {
    if (status) {
      setGpu(status.defaultGpu);
      setProfile(status.defaultStageProfile);
      const firstColab = status.instances.find((i) => i.kind === "colab");
      if (firstColab && !sessionName) {
        setSessionName(firstColab.name);
      }
    }
  }, [status, sessionName]);

  const effectiveSession = sessionName.trim() || `comfy-${gpu.toLowerCase()}`;
  const colabInstances = (status?.instances ?? []).filter((i) => i.kind === "colab");
  const localInstances = (status?.instances ?? []).filter((i) => i.kind === "local");
  const isJobRunning = activeJob?.status === "running";

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
      await onRefreshStatus();
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setBusy(null);
    }
  };

  const openUrl = async (url: string) => {
    try {
      await openExternalUrl(url);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  return (
    <div className="space-y-4 pb-16">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h1 className="text-base font-semibold tracking-tight">云端算力</h1>
          <InfoTip text="ComfyStudio 优先使用 Colab GPU 运行 ComfyUI 与重型推理，完整绘图工作流在 ComfyUI 网页端内打开使用；无云端时可展开下方本机回退启动。" />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={status?.defaultTarget ?? "cloud"}
            onValueChange={(v) => void onUpdateSettings({ computeTarget: v as ComputeTarget })}
          >
            <SelectTrigger className="w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="cloud">优先云端</SelectItem>
              <SelectItem value="local">优先本机</SelectItem>
            </SelectContent>
          </Select>

          <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void runAction("refresh", onRefreshStatus)}>
            <RefreshCw className={`h-3.5 w-3.5 ${busy === "refresh" ? "animate-spin" : ""}`} />
            刷新状态
          </Button>
        </div>
      </div>

      <Card>
        <CardHeader className="py-2.5 border-b border-[var(--border-hairline)] flex-wrap">
          <div className="flex items-center gap-2">
            <Cloud className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
            <CardTitle>Colab 控制面</CardTitle>
            <Badge variant={status === null ? "outline" : status.colabAvailable ? "green" : "amber"}>
              {status === null ? "检测中" : status.colabAvailable ? "配额已就绪" : "未检测到 Colab 凭据"}
            </Badge>
          </div>
          {status?.usage ? (
            <div className="flex flex-wrap items-center gap-2 tabular-mono text-xs">
              <Badge variant="outline">余额 {status.usage.balance.toFixed(1)} CU</Badge>
              <Badge variant="outline">速率 {status.usage.rateHourly.toFixed(2)} CU/h</Badge>
              {status.usage.estimatedHours !== null ? (
                <Badge variant="blue">预计 {status.usage.estimatedHours} h</Badge>
              ) : null}
              <Badge variant="outline">分配 {status.usage.activeAssignments}</Badge>
            </div>
          ) : null}
        </CardHeader>

        <CardContent className="pt-3 space-y-3">
          {status?.usageError ? (
            <div className="rounded-md border border-[var(--geist-amber)]/35 bg-[var(--geist-amber-soft)] px-3 py-2 text-xs text-[var(--geist-amber)]">
              {status.usageError}
            </div>
          ) : null}

          <div className="grid gap-3 md:grid-cols-3">
            <div className="space-y-1">
              <label className="text-[11px] text-[var(--fg-secondary)]">GPU 规格</label>
              <Select
                value={gpu}
                onValueChange={(v) => {
                  const next = v as GpuPreset;
                  setGpu(next);
                  void onUpdateSettings({ defaultGpu: next });
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="L4">NVIDIA L4</SelectItem>
                  <SelectItem value="A100">NVIDIA A100</SelectItem>
                  <SelectItem value="T4">NVIDIA T4</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-[var(--fg-secondary)]">Stage Profile</label>
              <Input
                value={profile}
                onChange={(e) => setProfile(e.target.value)}
                onBlur={() => profile.trim() && void onUpdateSettings({ defaultStageProfile: profile.trim() })}
                placeholder="cunnylite"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-[var(--fg-secondary)]">会话名</label>
              <Input value={sessionName} onChange={(e) => setSessionName(e.target.value)} placeholder={effectiveSession} />
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="primary"
              disabled={busy !== null || isJobRunning}
              onClick={() =>
                void runAction("up", async () => {
                  const { job } = await api.colabUp({ gpu, session: effectiveSession, profile: profile.trim() || undefined });
                  onStartJob(job);
                })
              }
            >
              {busy === "up" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              启动或部署云端
            </Button>

            <Button
              size="sm"
              variant="secondary"
              disabled={busy !== null}
              onClick={() =>
                void runAction("tunnel", async () => {
                  const res = await api.colabTunnel({ session: effectiveSession });
                  onNotify(res.online ? `隧道已连接 (${res.url})` : `隧道已建立 (${res.url})，等待服务响应`);
                })
              }
            >
              <Link2 className="h-3.5 w-3.5" />
              重连隧道
            </Button>

            <Button
              size="sm"
              variant="secondary"
              disabled={busy !== null || isJobRunning}
              onClick={() =>
                void runAction("sync", async () => {
                  const { job } = await api.colabSync({ session: effectiveSession });
                  onStartJob(job);
                })
              }
            >
              <FolderSync className="h-3.5 w-3.5" />
              热同步 PromptIDE
            </Button>

            <Button
              size="sm"
              variant="outline"
              disabled={busy !== null}
              onClick={() =>
                void runAction("share", async () => {
                  const res = await api.colabShare({ session: effectiveSession });
                  setShareUrl(res.url);
                  onNotify("已生成公网分享隧道");
                })
              }
            >
              <Share2 className="h-3.5 w-3.5" />
              生成分享链接
            </Button>

            <Button
              size="sm"
              variant="destructive"
              disabled={busy !== null || colabInstances.length === 0}
              onClick={() =>
                void runAction("down", async () => {
                  const res = await api.colabDown({ session: effectiveSession });
                  onNotify(res.stopped.length > 0 ? `已释放 ${res.stopped.join(", ")}` : "当前无活跃会话");
                })
              }
            >
              <PowerOff className="h-3.5 w-3.5" />
              释放会话
            </Button>
          </div>

          {shareUrl ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--geist-blue)]/35 bg-[var(--geist-blue-soft)] px-3 py-2 text-xs">
              <code className="truncate tabular-mono text-[var(--fg-primary)]">{shareUrl}</code>
              <div className="flex items-center gap-1.5 shrink-0">
                <Button size="sm" variant="secondary" onClick={() => void writeClipboardText(shareUrl).then(() => onNotify("链接已复制"))}>
                  <Copy className="h-3 w-3" />
                  复制
                </Button>
                <Button size="sm" variant="primary" onClick={() => void openUrl(shareUrl)}>
                  <ExternalLink className="h-3 w-3" />
                  打开
                </Button>
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="py-2.5 border-b border-[var(--border-hairline)]">
          <CardTitle>ComfyUI 运行实例</CardTitle>
          <Badge variant="outline">{(status?.instances ?? []).length} 个节点</Badge>
        </CardHeader>
        <CardContent className="pt-3 space-y-2">
          {(status?.instances ?? []).length === 0 ? (
            <div className="py-6 text-center text-xs text-[var(--fg-muted)]">暂未发现运行中的 ComfyUI 实例</div>
          ) : (
            [...colabInstances, ...localInstances].map((inst) => (
              <div
                key={`${inst.kind}-${inst.name}-${inst.url}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-3 py-2.5"
              >
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span
                    aria-hidden="true"
                    className={`h-2 w-2 rounded-full ${inst.online ? "bg-[var(--geist-green)]" : "bg-[var(--fg-muted)]"}`}
                  />
                  <span className="text-xs font-semibold text-[var(--fg-primary)]">{inst.name}</span>
                  <Badge variant={inst.kind === "colab" ? "blue" : "default"}>
                    {inst.kind === "colab" ? "Colab" : "本机"}
                  </Badge>
                  <Badge variant={inst.online ? "green" : "outline"}>{inst.online ? "在线" : "离线"}</Badge>
                  {inst.online ? (
                    <>
                      <Badge variant="outline">Checkpoint {inst.checkpoints.length}</Badge>
                      <Badge variant="outline">LoRA {inst.loras.length}</Badge>
                    </>
                  ) : null}
                  {inst.url ? <code className="tabular-mono text-[11px] text-[var(--fg-muted)]">{inst.url}</code> : null}
                </div>

                <Button size="sm" variant="secondary" disabled={!inst.url} onClick={() => inst.url && void openUrl(inst.url)}>
                  <ExternalLink className="h-3.5 w-3.5" />
                  打开 ComfyUI
                </Button>
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <Collapsible open={localExpanded} onOpenChange={setLocalExpanded}>
        <Card>
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex w-full items-center justify-between px-4 py-3 text-left text-xs font-semibold text-[var(--fg-primary)] hover:bg-[var(--bg-elevated)] rounded-lg cursor-pointer"
            >
              <div className="flex items-center gap-2">
                <Server className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
                <span>本机 ComfyUI 备用节点</span>
                <Badge variant={status?.localConfig?.installed ? "default" : "outline"}>
                  {status === null
                    ? "检测中"
                    : status.localConfig?.installed
                      ? `端口 ${status.localConfig.port}`
                      : "未配置"}
                </Badge>
              </div>
              <ChevronDown className={`h-4 w-4 text-[var(--fg-muted)] transition-transform ${localExpanded ? "rotate-180" : ""}`} />
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <CardContent className="pt-1 space-y-3 border-t border-[var(--border-hairline)]">
              {status?.localConfig ? (
                <div className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-3 py-2 tabular-mono text-[11px] text-[var(--fg-secondary)]">
                  {status.localConfig.comfyRoot}
                </div>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy !== null || !status?.localConfig?.installed}
                  onClick={() =>
                    void runAction("local-start", async () => {
                      const res = await api.localStart();
                      onNotify(res.alreadyRunning ? `本机实例已运行 (${res.url})` : `已启动本机实例 (${res.url})`);
                    })
                  }
                >
                  <Play className="h-3.5 w-3.5" />
                  启动本机 ComfyUI
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null || isJobRunning || !status?.localConfig?.installed}
                  onClick={() =>
                    void runAction("local-sync", async () => {
                      const { job } = await api.localSync();
                      onStartJob(job);
                    })
                  }
                >
                  <FolderSync className="h-3.5 w-3.5" />
                  同步本地 PromptIDE 与工作流
                </Button>
              </div>
            </CardContent>
          </CollapsibleContent>
        </Card>
      </Collapsible>

      {activeJob && !activeJob.kind.startsWith("lora-") ? (
        <JobLogPanel
          job={activeJob}
          onCancel={onCancelJob}
          onCopy={(text) => void writeClipboardText(text).then(() => onNotify("日志已复制到剪贴板"))}
        />
      ) : null}
    </div>
  );
}
