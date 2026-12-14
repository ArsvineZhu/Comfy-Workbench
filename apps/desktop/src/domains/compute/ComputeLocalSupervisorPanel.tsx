import { useState } from "react";
import type {
  ComputeInstanceView,
  ComputeLocalStartInput,
} from "@comfy-workbench/protocol";
import { Laptop, Loader2, Play, Square } from "lucide-react";
import { useI18n } from "../../infra/i18n";
import { Badge, Button, Card, Disclosure, Input } from "../../ui";
import { formatVramRatio, splitArgsList, tx } from "./computeTypes";

interface ComputeLocalSupervisorPanelProps {
  readonly localInstance: ComputeInstanceView;
  readonly localGpuAvailable: boolean;
  readonly busy: boolean;
  readonly onStartLocal: (input: ComputeLocalStartInput) => Promise<void>;
  readonly onStopLocal: () => Promise<void>;
  readonly onSetActive: () => Promise<void>;
}

export function ComputeLocalSupervisorPanel({
  localInstance,
  localGpuAvailable,
  busy,
  onStartLocal,
  onStopLocal,
  onSetActive,
}: ComputeLocalSupervisorPanelProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const [host, setHost] = useState("127.0.0.1");
  const [portText, setPortText] = useState("8188");
  const [workDir, setWorkDir] = useState("");
  const [pythonPath, setPythonPath] = useState("");
  const [mainPath, setMainPath] = useState("");
  const [extraArgsText, setExtraArgsText] = useState("");
  const [envLinesText, setEnvLinesText] = useState("");

  const handleStart = async () => {
    const parsedPort = Number.parseInt(portText, 10);
    const extraArgs = splitArgsList(extraArgsText);
    const env = splitArgsList(envLinesText);
    await onStartLocal({
      ...(host.trim() ? { host: host.trim() } : {}),
      ...(Number.isInteger(parsedPort) && parsedPort > 0 ? { port: parsedPort } : {}),
      ...(workDir.trim() ? { workDir: workDir.trim() } : {}),
      ...(pythonPath.trim() ? { pythonPath: pythonPath.trim() } : {}),
      ...(mainPath.trim() ? { mainPath: mainPath.trim() } : {}),
      ...(extraArgs.length > 0 ? { extraArgs } : {}),
      ...(env.length > 0 ? { env } : {}),
    });
  };

  const vramSummary = formatVramRatio(localInstance.vramUsedMib, localInstance.vramTotalMib);

  return (
    <Card className="p-4 space-y-3" aria-label={t("compute.localTitle")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="compute-dot" data-online={localInstance.online} />
          <Laptop className="h-4 w-4 text-[var(--fg-secondary)]" />
          <h3 className="text-xs font-semibold">{localInstance.name || t("compute.localTitle")}</h3>
          <Badge variant={localInstance.online ? "green" : "outline"}>
            {localInstance.online ? t("compute.online") : t("compute.offline")}
          </Badge>
          {localInstance.active ? (
            <Badge variant="green">{t("compute.activeDefaultBadge")}</Badge>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!localInstance.active ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void onSetActive()}>
              {t("compute.setAsActive")}
            </Button>
          ) : null}
          {localInstance.online ? (
            <Button
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() => void onStopLocal()}
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Square className="h-3.5 w-3.5" />}
              <span>{tx(locale, "停止本机实例", "Stop Local ComfyUI")}</span>
            </Button>
          ) : (
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => void handleStart()}
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              <span>{tx(locale, "启动本机实例", "Start Local ComfyUI")}</span>
            </Button>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--fg-secondary)]">
        <code className="font-mono">{localInstance.baseUrl || `http://${host}:${portText}`}</code>
        <span>
          {localInstance.gpuName
            ? `${localInstance.gpuName}${vramSummary ? ` · ${vramSummary}` : ""}`
            : localGpuAvailable
              ? tx(locale, "本机独显可监督运行", "Local discrete GPU ready")
              : tx(locale, "未检测到独显 — 启动前请确认 CPU 参数", "No discrete GPU detected")}
        </span>
      </div>
      <Disclosure
        defaultOpen={false}
        title={tx(locale, "本机进程监管参数覆盖 (端口 / 路径 / 环境变量)", "Local Supervisor Launch Overrides")}
      >
        <div className="grid gap-2.5 pt-1 text-xs sm:grid-cols-2">
          <div className="space-y-1">
            <span className="text-[var(--fg-secondary)]">Host</span>
            <Input
              value={host}
              onChange={(e) => setHost(e.currentTarget.value)}
              aria-label="Local ComfyUI host"
              className="font-mono"
            />
          </div>
          <div className="space-y-1">
            <span className="text-[var(--fg-secondary)]">Port</span>
            <Input
              type="number"
              value={portText}
              onChange={(e) => setPortText(e.currentTarget.value)}
              aria-label="Local ComfyUI port"
              className="font-mono"
            />
          </div>
          <div className="space-y-1">
            <span className="text-[var(--fg-secondary)]">ComfyUI WorkDir</span>
            <Input
              value={workDir}
              onChange={(e) => setWorkDir(e.currentTarget.value)}
              placeholder={tx(locale, "默认读取 local.toml comfy_root", "Defaults to local.toml comfy_root")}
              aria-label="Local ComfyUI workDir"
              className="font-mono"
            />
          </div>
          <div className="space-y-1">
            <span className="text-[var(--fg-secondary)]">Python Executable</span>
            <Input
              value={pythonPath}
              onChange={(e) => setPythonPath(e.currentTarget.value)}
              placeholder="python / venv/Scripts/python.exe"
              aria-label="Local ComfyUI pythonPath"
              className="font-mono"
            />
          </div>
          <div className="space-y-1">
            <span className="text-[var(--fg-secondary)]">main.py Path</span>
            <Input
              value={mainPath}
              onChange={(e) => setMainPath(e.currentTarget.value)}
              placeholder="main.py"
              aria-label="Local ComfyUI mainPath"
              className="font-mono"
            />
          </div>
          <div className="space-y-1">
            <span className="text-[var(--fg-secondary)]">Extra CLI Args</span>
            <Input
              value={extraArgsText}
              onChange={(e) => setExtraArgsText(e.currentTarget.value)}
              placeholder="--highvram, --preview-method=auto"
              aria-label="Local ComfyUI extraArgs"
              className="font-mono"
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <span className="text-[var(--fg-secondary)]">Environment Variables (KEY=VALUE)</span>
            <Input
              value={envLinesText}
              onChange={(e) => setEnvLinesText(e.currentTarget.value)}
              placeholder="CUDA_VISIBLE_DEVICES=0"
              aria-label="Local ComfyUI env"
              className="font-mono"
            />
          </div>
        </div>
      </Disclosure>
    </Card>
  );
}
