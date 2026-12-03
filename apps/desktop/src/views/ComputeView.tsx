import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  FolderSync,
  KeyRound,
  Link2,
  Loader2,
  Play,
  PowerOff,
  RefreshCw,
  Server,
  Share2,
  ShieldCheck,
} from "lucide-react";
import { api, openExternalUrl } from "@/api/client";
import type { ComputePreflight, ComputeStatus, ComputeTarget, GpuPreset, JobSnapshot, StudioSettings } from "@/api/types";
import { GoogleAuthDialog } from "@/components/GoogleAuthDialog";
import { JobLogPanel } from "@/components/JobLogPanel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ActionTip, InfoTip } from "@/components/ui/tooltip";
import { useAsyncAction } from "@/hooks/useAsyncAction";
import { copyToClipboard } from "@/lib/clipboard";
import { cn, errorMessage } from "@/lib/utils";

interface ComputeViewProps {
  status: ComputeStatus | null;
  activeJob: JobSnapshot | null;
  onRefreshStatus: () => Promise<void>;
  onUpdateSettings: (patch: Partial<StudioSettings>) => Promise<void>;
  onStartJob: (job: JobSnapshot) => void;
  onCancelJob: (jobId: string) => void;
  onSubmitJobInput?: (jobId: string, text?: string) => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

const TARGET_OPTIONS: Array<{ value: ComputeTarget; label: string }> = [
  { value: "cloud", label: "优先云端" },
  { value: "local", label: "优先本机" },
];

export function ComputeView({
  status,
  activeJob,
  onRefreshStatus,
  onUpdateSettings,
  onStartJob,
  onCancelJob,
  onSubmitJobInput,
  onNotify,
}: ComputeViewProps) {
  const [gpu, setGpu] = useState<GpuPreset>(status?.defaultGpu ?? "L4");
  const [profile, setProfile] = useState(status?.defaultStageProfile ?? "cunnylite");
  const [sessionName, setSessionName] = useState("");
  const sessionTouchedRef = useRef(false);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [localExpanded, setLocalExpanded] = useState(false);
  const [preflight, setPreflight] = useState<ComputePreflight | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [confirmAction, setConfirmAction] = useState<"down" | "logout" | null>(null);

  const { busyKey: busy, isBusy, run } = useAsyncAction((msg) => onNotify(msg, "error"));

  const loadPreflight = () => {
    void api
      .getComputePreflight()
      .then((res) => setPreflight(res))
      .catch(() => undefined);
  };

  useEffect(() => {
    loadPreflight();
  }, []);

  useEffect(() => {
    if (!status) {
      return;
    }
    setGpu(status.defaultGpu);
    setProfile(status.defaultStageProfile);
    if (!sessionTouchedRef.current) {
      const firstColab = status.instances.find((i) => i.kind === "colab");
      if (firstColab) {
        setSessionName(firstColab.name);
      }
    }
  }, [status]);

  const effectiveSession = sessionName.trim() || `comfy-${gpu.toLowerCase()}`;
  const colabInstances = (status?.instances ?? []).filter((i) => i.kind === "colab");
  const localInstances = (status?.instances ?? []).filter((i) => i.kind === "local");
  const isJobRunning = activeJob?.status === "running";

  const runAction = (key: string, fn: () => Promise<void>) =>
    run(key, async () => {
      await fn();
      await onRefreshStatus();
      loadPreflight();
    });

  const openUrl = async (url: string) => {
    try {
      await openExternalUrl(url);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)]/80 px-4">
        <div className="flex items-center gap-2">
          <h1 className="text-sm font-semibold tracking-tight">云端算力</h1>
          <InfoTip text="ComfyStudio 优先使用 Colab GPU 运行 ComfyUI 与重型推理；无云端会话时可展开本机备用节点。" />
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex items-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-0.5">
            {TARGET_OPTIONS.map((opt) => {
              const active = (status?.defaultTarget ?? "cloud") === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => void onUpdateSettings({ computeTarget: opt.value })}
                  className={cn(
                    "rounded px-2.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
                    active
                      ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                      : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                  )}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <Button size="sm" variant="secondary" disabled={isBusy} onClick={() => void runAction("refresh", onRefreshStatus)}>
            <RefreshCw className={`h-3.5 w-3.5 ${busy === "refresh" ? "animate-spin" : ""}`} />
            刷新状态
          </Button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-4">
        <div className="mx-auto max-w-[1160px] space-y-4">
          <Card>
            <CardHeader className="py-2.5 border-b border-[var(--border-hairline)]">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
                <CardTitle>环境与配额概览</CardTitle>
              </div>
              <Badge variant={preflight?.googleAuth.authenticated && preflight.sshKey.ready ? "green" : "amber"}>
                {preflight === null
                  ? "检测中"
                  : preflight.googleAuth.authenticated && preflight.sshKey.ready
                    ? "环境已就绪"
                    : "待初始化"}
              </Badge>
            </CardHeader>
            <CardContent className="p-0">
              <div className="grid grid-cols-1 divide-y divide-[var(--border-hairline)] sm:grid-cols-2 lg:grid-cols-4 lg:divide-x lg:divide-y-0">
                <div className="flex items-center justify-between gap-2 px-4 py-3 text-xs">
                  <div className="space-y-1 min-w-0">
                    <div className="text-[11px] text-[var(--fg-secondary)]">Google 账号</div>
                    <Badge variant={preflight?.googleAuth.authenticated ? "green" : "amber"}>
                      {preflight?.googleAuth.authenticated ? "已授权" : "未登录"}
                    </Badge>
                  </div>
                  <Button
                    size="sm"
                    variant={preflight?.googleAuth.authenticated ? "ghost" : "primary"}
                    disabled={isBusy}
                    onClick={() => (preflight?.googleAuth.authenticated ? setConfirmAction("logout") : setAuthOpen(true))}
                  >
                    <KeyRound className="h-3 w-3" />
                    {preflight?.googleAuth.authenticated ? "切换" : "登录"}
                  </Button>
                </div>

                <div className="flex items-center justify-between gap-2 px-4 py-3 text-xs">
                  <div className="space-y-1 min-w-0">
                    <div className="text-[11px] text-[var(--fg-secondary)]">SSH 密钥</div>
                    <Badge variant={preflight?.sshKey.ready ? "green" : "amber"}>
                      {preflight?.sshKey.ready ? "Ed25519 已就绪" : "未生成"}
                    </Badge>
                  </div>
                  {!preflight?.sshKey.ready ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={isBusy}
                      onClick={() =>
                        void runAction("ssh-key", async () => {
                          await api.createSshKey();
                          onNotify("已生成 Ed25519 SSH 密钥");
                        })
                      }
                    >
                      生成密钥
                    </Button>
                  ) : null}
                </div>

                <div className="flex items-center justify-between gap-2 px-4 py-3 text-xs">
                  <div className="space-y-1 min-w-0">
                    <div className="text-[11px] text-[var(--fg-secondary)]">Colab 运行与配额</div>
                    <div className="flex flex-wrap items-center gap-1 tabular-mono">
                      <Badge variant={colabInstances.length > 0 ? "green" : "outline"}>
                        {colabInstances.length > 0 ? `${colabInstances.length} 在线` : "待启动"}
                      </Badge>
                      {status?.usage ? (
                        <Badge variant="outline">{status.usage.balance.toFixed(1)} CU</Badge>
                      ) : null}
                      {status?.usage?.estimatedHours !== null && status?.usage?.estimatedHours !== undefined ? (
                        <Badge variant="blue">{status.usage.estimatedHours} h</Badge>
                      ) : null}
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 px-4 py-3 text-xs">
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-1 text-[11px] text-[var(--fg-secondary)]">
                      <span>云端底模库</span>
                      <InfoTip text="创建临时免费 CPU 会话或复用现有会话，将预设 Checkpoint 下载到 Google Drive" />
                    </div>
                    <span className="block text-[11px] text-[var(--fg-muted)]">
                      {status?.usage ? `${status.usage.rateHourly.toFixed(2)} CU/h · 分配 ${status.usage.activeAssignments}` : "Drive 缓存"}
                    </span>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={isBusy || isJobRunning || !preflight?.googleAuth.authenticated}
                    onClick={() =>
                      void runAction("fetch-models", async () => {
                        const { job } = await api.colabFetchModels({});
                        onStartJob(job);
                      })
                    }
                  >
                    <Download className="h-3 w-3" />
                    拉取底模
                  </Button>
                </div>
              </div>
            </CardContent>
          </Card>

          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px] items-start">
            <div className="space-y-4 min-w-0">
              <Card>
                <CardHeader className="py-2.5 border-b border-[var(--border-hairline)]">
                  <div className="flex items-center gap-2">
                    <Cloud className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
                    <CardTitle>Colab 控制面</CardTitle>
                  </div>
                  <Badge variant={status === null ? "outline" : status.colabAvailable ? "green" : "amber"}>
                    {status === null ? "检测中" : status.colabAvailable ? "配额已就绪" : "未检测到 Colab 凭据"}
                  </Badge>
                </CardHeader>

                <CardContent className="pt-3 space-y-3">
                  {status?.usageError ? (
                    <div className="rounded-md border border-[var(--geist-amber)]/35 bg-[var(--geist-amber-soft)] px-3 py-2 text-xs text-[var(--geist-amber)]">
                      {status.usageError}
                    </div>
                  ) : null}

                  <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)]">
                    <div className="flex items-center justify-between gap-4 px-3 py-2">
                      <span className="text-xs text-[var(--fg-secondary)]">GPU 规格</span>
                      <div className="w-44">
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
                    </div>

                    <div className="flex items-center justify-between gap-4 px-3 py-2">
                      <span className="text-xs text-[var(--fg-secondary)]">Stage Profile</span>
                      <Input
                        value={profile}
                        onChange={(e) => setProfile(e.target.value)}
                        onBlur={() => profile.trim() && void onUpdateSettings({ defaultStageProfile: profile.trim() })}
                        placeholder="cunnylite"
                        className="w-44"
                      />
                    </div>

                    <div className="flex items-center justify-between gap-4 px-3 py-2">
                      <span className="text-xs text-[var(--fg-secondary)]">目标会话名</span>
                      <Input
                        value={sessionName}
                        onChange={(e) => {
                          sessionTouchedRef.current = true;
                          setSessionName(e.target.value);
                        }}
                        placeholder={`comfy-${gpu.toLowerCase()}`}
                        className="w-44"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <ActionTip text="按需申请 Colab GPU，自动部署并启动 ComfyUI、同步插件与模型并建立本地隧道">
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={isBusy || isJobRunning}
                        onClick={() =>
                          void runAction("up", async () => {
                            const { job } = await api.colabUp({
                              gpu,
                              session: effectiveSession,
                              profile: profile.trim() || undefined,
                            });
                            onStartJob(job);
                          })
                        }
                      >
                        {busy === "up" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                        启动或部署云端
                      </Button>
                    </ActionTip>

                    <ActionTip text="重新建立或修复本机到指定 Colab 会话的 SSH 端口转发隧道">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={isBusy}
                        onClick={() =>
                          void runAction("tunnel", async () => {
                            const res = await api.colabTunnel({ session: effectiveSession });
                            onNotify(res.online ? `隧道已连接 (${res.url})` : `隧道已建立 (${res.url})，等待响应`);
                          })
                        }
                      >
                        <Link2 className="h-3.5 w-3.5" />
                        重连隧道
                      </Button>
                    </ActionTip>

                    <ActionTip text="将本机修改的 PromptIDE、FineKnobs 节点与工作流增量同步到云端实例">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={isBusy || isJobRunning}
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
                    </ActionTip>

                    <ActionTip text="通过 trycloudflare 为当前云端 ComfyUI 创建临时公网访问链接">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={isBusy}
                        onClick={() =>
                          void runAction("share", async () => {
                            const res = await api.colabShare({ session: effectiveSession });
                            setShareUrl(res.url);
                            onNotify("已生成公网分享隧道");
                          })
                        }
                      >
                        <Share2 className="h-3.5 w-3.5" />
                        分享链接
                      </Button>
                    </ActionTip>

                    <Button
                      size="sm"
                      variant="destructive"
                      className="ml-auto"
                      disabled={isBusy || colabInstances.length === 0}
                      onClick={() => setConfirmAction("down")}
                    >
                      <PowerOff className="h-3.5 w-3.5" />
                      释放会话
                    </Button>
                  </div>

                  {shareUrl ? (
                    <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--geist-blue)]/35 bg-[var(--geist-blue-soft)] px-3 py-2 text-xs">
                      <code className="truncate tabular-mono text-[var(--fg-primary)]">{shareUrl}</code>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <Button size="sm" variant="secondary" onClick={() => void copyToClipboard(shareUrl).then(() => onNotify("链接已复制"))}>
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

              {activeJob && !activeJob.kind.startsWith("lora-") ? (
                <JobLogPanel
                  job={activeJob}
                  onCancel={onCancelJob}
                  onSubmitInput={onSubmitJobInput}
                  onCopy={(text) => void copyToClipboard(text).then(() => onNotify("日志已复制到剪贴板"))}
                />
              ) : null}
            </div>

            <div className="space-y-4 min-w-0">
              <Card>
                <CardHeader className="py-2.5 border-b border-[var(--border-hairline)]">
                  <CardTitle>ComfyUI 运行实例</CardTitle>
                  <Badge variant="outline">{(status?.instances ?? []).length} 节点</Badge>
                </CardHeader>
                <CardContent className="pt-3 space-y-2">
                  {(status?.instances ?? []).length === 0 ? (
                    <div className="py-6 text-center text-xs text-[var(--fg-muted)]">暂未发现运行中的 ComfyUI 实例</div>
                  ) : (
                    [...colabInstances, ...localInstances].map((inst) => (
                      <div
                        key={`${inst.kind}-${inst.name}-${inst.url}`}
                        className="space-y-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span
                              aria-hidden="true"
                              className={`h-2 w-2 shrink-0 rounded-full ${inst.online ? "bg-[var(--geist-green)]" : "bg-[var(--fg-muted)]"}`}
                            />
                            <span className="truncate text-xs font-semibold text-[var(--fg-primary)]">{inst.name}</span>
                            <Badge variant={inst.kind === "colab" ? "blue" : "default"}>
                              {inst.kind === "colab" ? "Colab" : "本机"}
                            </Badge>
                          </div>
                          <Button size="sm" variant="secondary" disabled={!inst.url} onClick={() => inst.url && void openUrl(inst.url)}>
                            <ExternalLink className="h-3 w-3" />
                            打开
                          </Button>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                          <Badge variant={inst.online ? "green" : "outline"}>{inst.online ? "在线" : "离线"}</Badge>
                          {inst.online ? (
                            <>
                              <Badge variant="outline">Checkpoint {inst.checkpoints.length}</Badge>
                              <Badge variant="outline">LoRA {inst.loras.length}</Badge>
                            </>
                          ) : null}
                          {inst.url ? <code className="truncate tabular-mono text-[10px] text-[var(--fg-muted)]">{inst.url}</code> : null}
                        </div>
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
                          {status === null ? "检测中" : status.localConfig?.installed ? `${status.localConfig.port}` : "未配置"}
                        </Badge>
                      </div>
                      <ChevronDown className={`h-4 w-4 text-[var(--fg-muted)] transition-transform ${localExpanded ? "rotate-180" : ""}`} />
                    </button>
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <CardContent className="pt-2 space-y-3 border-t border-[var(--border-hairline)]">
                      {status?.localConfig ? (
                        <div className="break-all rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2.5 py-2 tabular-mono text-[10px] text-[var(--fg-secondary)]">
                          {status.localConfig.comfyRoot}
                        </div>
                      ) : null}
                      <div className="flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={isBusy || !status?.localConfig?.installed}
                          onClick={() =>
                            void runAction("local-start", async () => {
                              const res = await api.localStart();
                              onNotify(res.alreadyRunning ? `本机实例已运行 (${res.url})` : `已启动本机实例 (${res.url})`);
                            })
                          }
                        >
                          <Play className="h-3.5 w-3.5" />
                          启动本机
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={isBusy || isJobRunning || !status?.localConfig?.installed}
                          onClick={() =>
                            void runAction("local-sync", async () => {
                              const { job } = await api.localSync();
                              onStartJob(job);
                            })
                          }
                        >
                          <FolderSync className="h-3.5 w-3.5" />
                          同步 PromptIDE
                        </Button>
                      </div>
                    </CardContent>
                  </CollapsibleContent>
                </Card>
              </Collapsible>
            </div>
          </div>
        </div>
      </div>

      <GoogleAuthDialog
        open={authOpen}
        onOpenChange={setAuthOpen}
        onAuthenticated={() => {
          loadPreflight();
          void onRefreshStatus();
        }}
        onNotify={onNotify}
      />

      <ConfirmDialog
        open={confirmAction !== null}
        onOpenChange={(open) => !open && setConfirmAction(null)}
        title={confirmAction === "down" ? "确认释放 Colab 会话？" : "确认切换 Google 账号？"}
        description={
          confirmAction === "down"
            ? `将立即销毁会话 ${effectiveSession} 的 Colab 虚拟机并停止 CU 计费。\n\n正在进行的 LoRA 训练或 ComfyUI 生成会被强制中断，尚未同步到 Google Drive 的临时文件将会丢失。`
            : "该操作会注销当前本机保存的 Google Colab 登录凭据，随后打开新的授权页面重新绑定账号。"
        }
        confirmLabel={confirmAction === "down" ? "确认释放" : "确认切换"}
        onConfirm={() => {
          if (confirmAction === "down") {
            void runAction("down", async () => {
              const res = await api.colabDown({ session: effectiveSession });
              onNotify(res.stopped.length > 0 ? `已释放 ${res.stopped.join(", ")}` : "当前无活跃会话");
            });
          } else if (confirmAction === "logout") {
            void runAction("auth-logout", async () => {
              await api.authLogout();
              setAuthOpen(true);
            });
          }
        }}
      />
    </div>
  );
}
