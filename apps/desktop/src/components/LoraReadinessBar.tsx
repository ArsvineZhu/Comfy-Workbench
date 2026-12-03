import { RefreshCw, TerminalSquare } from "lucide-react";
import type { LoraColabReadiness } from "@/api/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ActionTip } from "@/components/ui/tooltip";
import { formatEta } from "@/lib/trainProgress";

interface LoraReadinessBarProps {
  readiness: LoraColabReadiness | null;
  loading: boolean;
  jobRunning: boolean;
  onRefresh: () => void;
  onAttachTrain: (session: string) => void;
}

export function LoraReadinessBar({
  readiness,
  loading,
  jobRunning,
  onRefresh,
  onAttachTrain,
}: LoraReadinessBarProps) {
  const remote = readiness?.remote;
  const authOk = readiness?.preflight.googleAuth.authenticated ?? false;
  const localPrepared = readiness?.local.preparedCount ?? 0;
  const localRaw = readiness?.local.rawCount ?? 0;

  return (
    <div className="space-y-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          {readiness === null ? (
            <Badge variant="outline">环境检测中...</Badge>
          ) : (
            <>
              <Badge variant={authOk ? "green" : "amber"}>{authOk ? "Google 已授权" : "未登录 Google"}</Badge>
              <Badge variant={localPrepared > 0 ? "green" : localRaw > 0 ? "outline" : "amber"}>
                {localPrepared > 0
                  ? `训练集 ${localPrepared} 张`
                  : localRaw > 0
                    ? `原始图 ${localRaw} 张(自动准备)`
                    : "待导入图片"}
              </Badge>
            </>
          )}
          {remote ? (
            <>
              <Badge variant={remote.driveMounted ? "green" : "amber"}>
                {remote.driveMounted ? "Drive 已挂载" : "Drive 待挂载"}
              </Badge>
              <Badge variant={remote.venvReady && remote.sdScriptsReady ? "green" : "outline"}>
                {remote.venvReady && remote.sdScriptsReady ? "训练环境就绪" : "首次自动安装环境"}
              </Badge>
              <Badge variant={remote.baseModelReady ? "green" : "outline"}>
                {remote.baseModelReady ? "底模已缓存" : "首次自动下载底模"}
              </Badge>
              {remote.gpuName ? (
                <Badge variant="outline">
                  {remote.gpuName} {(remote.vramFreeMiB / 1024).toFixed(1)}G 空闲
                </Badge>
              ) : null}
              {remote.comfyRunning ? (
                <Badge variant="outline">ComfyUI 运行中 (训练时自动让出显存)</Badge>
              ) : null}
              {remote.trainRunning ? (
                <Badge variant="blue">
                  {remote.trainProgress
                    ? `云端训练中${remote.trainProgress.currentEpoch !== null ? ` · Epoch ${remote.trainProgress.currentEpoch}${remote.trainProgress.totalEpochs ? `/${remote.trainProgress.totalEpochs}` : ""}` : ""}${remote.trainProgress.totalSteps > 0 ? ` · ${remote.trainProgress.cumulativeStep}/${remote.trainProgress.totalSteps} 步` : ""}`
                    : "云端训练运行中"}
                </Badge>
              ) : null}
              {remote.trainRunning && remote.trainProgress?.etaSeconds !== null && remote.trainProgress?.etaSeconds !== undefined ? (
                <Badge variant="outline">剩余 {formatEta(remote.trainProgress.etaSeconds)}</Badge>
              ) : null}
              {remote.trainTargetEpochs ? (
                <Badge variant="outline">
                  远端目标 {remote.trainTargetSteps ? `${remote.trainTargetSteps} 步 / ` : ""}
                  {remote.trainTargetEpochs} 轮
                </Badge>
              ) : null}
            </>
          ) : (
            <Badge variant="outline">
              {readiness?.session ? `会话 ${readiness.session}` : "启动时自动分配 GPU"}
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {remote?.trainRunning && readiness?.session ? (
            <ActionTip text="重新连接正在运行的 Colab 后台训练并续看实时进度。训练完成后请展开下方分步控制，手动点击「部署权重到 ComfyUI」。">
              <Button
                size="sm"
                variant="primary"
                disabled={jobRunning}
                onClick={() => readiness.session && onAttachTrain(readiness.session)}
              >
                <TerminalSquare className="h-3 w-3" />
                接管远端日志
              </Button>
            </ActionTip>
          ) : null}
          <ActionTip text="重新检测 Colab 会话、显存占用、Drive 挂载和远端训练进程状态">
            <Button size="sm" variant="ghost" disabled={loading} onClick={onRefresh}>
              <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
              刷新状态
            </Button>
          </ActionTip>
        </div>
      </div>

      {readiness?.probeError ? (
        <div className="text-[11px] text-[var(--fg-muted)]">{readiness.probeError}</div>
      ) : null}
    </div>
  );
}
