import { useState } from "react";
import { CheckCircle2, Play, Server, Square } from "lucide-react";
import type { ComputeInstanceView, ComputeLocalStartInput } from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Disclosure,
  Input,
} from "../../ui";
import { splitArgsList } from "./computeTypes";

export interface ComputeLocalSupervisorPanelProps {
  readonly localInstance: ComputeInstanceView;
  readonly localGpuAvailable: boolean;
  readonly starting: boolean;
  readonly stopping: boolean;
  readonly activating: boolean;
  readonly onStartLocal: (input: ComputeLocalStartInput) => Promise<void>;
  readonly onStopLocal: () => Promise<void>;
  readonly onSetActive: () => Promise<void>;
}

export function ComputeLocalSupervisorPanel({
  localInstance,
  localGpuAvailable,
  starting,
  stopping,
  activating,
  onStartLocal,
  onStopLocal,
  onSetActive,
}: ComputeLocalSupervisorPanelProps) {
  const { t } = useI18n();
  const [launchForm, setLaunchForm] = useState({
    host: "127.0.0.1",
    port: "8188",
    workDir: "",
    pythonPath: "",
    mainPath: "",
    extraArgs: "",
    envText: "",
  });

  const busy = starting || stopping || activating;

  const handleStart = async () => {
    const parsedPort = Number.parseInt(launchForm.port, 10);
    const port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 8188;
    const env = launchForm.envText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.includes("="));
    const extraArgs = splitArgsList(launchForm.extraArgs);
    await onStartLocal({
      host: launchForm.host.trim() || "127.0.0.1",
      port,
      ...(launchForm.workDir.trim() ? { workDir: launchForm.workDir.trim() } : {}),
      ...(launchForm.pythonPath.trim() ? { pythonPath: launchForm.pythonPath.trim() } : {}),
      ...(launchForm.mainPath.trim() ? { mainPath: launchForm.mainPath.trim() } : {}),
      ...(extraArgs.length > 0 ? { extraArgs } : {}),
      ...(env.length > 0 ? { env } : {}),
    });
  };

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Server className="h-4 w-4 text-[var(--geist-blue)]" />
            <CardTitle className="text-xs">{t("compute.localTitle")}</CardTitle>
            <Badge variant={localInstance.online ? "green" : "outline"}>
              {localInstance.online ? t("compute.online") : t("compute.offline")}
            </Badge>
            {localInstance.active ? (
              <Badge variant="blue">{t("compute.activeDefaultBadge")}</Badge>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {!localInstance.active ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => void onSetActive()}
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>{t("compute.setAsActive")}</span>
              </Button>
            ) : null}
            {localInstance.online ? (
              <Button
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={() => void onStopLocal()}
              >
                <Square className="h-3.5 w-3.5" />
                <span>{t("compute.stopLocal")}</span>
              </Button>
            ) : (
              <Button
                size="sm"
                variant="primary"
                disabled={busy}
                onClick={() => void handleStart()}
              >
                <Play className="h-3.5 w-3.5" />
                <span>{t("compute.startLocal")}</span>
              </Button>
            )}
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] px-3 py-2">
          <div className="flex items-center gap-2">
            <span
              className={`compute-instance-card__dot ${
                localInstance.online ? "compute-instance-card__dot--online" : ""
              }`}
            />
            <span className="font-mono">{localInstance.baseUrl || "http://127.0.0.1:8188"}</span>
          </div>
          <span className="text-[11px] text-[var(--fg-muted)]">
            {localGpuAvailable ? t("compute.envReady") : t("compute.localUnconfiguredHint")}
          </span>
        </div>

        <Disclosure title={t("compute.localOverrides")}>
          <div className="grid grid-cols-1 gap-2.5 pt-2 sm:grid-cols-2 lg:grid-cols-3">
            <div className="space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("compute.localHost")}</span>
              <Input
                value={launchForm.host}
                onChange={(e) => {
                  const host = e.currentTarget.value;
                  setLaunchForm((prev) => ({ ...prev, host }));
                }}
                aria-label={t("compute.localHost")}
                className="font-mono"
              />
            </div>

            <div className="space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("compute.localPort")}</span>
              <Input
                type="number"
                value={launchForm.port}
                onChange={(e) => {
                  const port = e.currentTarget.value;
                  setLaunchForm((prev) => ({ ...prev, port }));
                }}
                aria-label={t("compute.localPort")}
                className="font-mono"
              />
            </div>

            <div className="space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("compute.localWorkDir")}</span>
              <Input
                value={launchForm.workDir}
                onChange={(e) => {
                  const workDir = e.currentTarget.value;
                  setLaunchForm((prev) => ({ ...prev, workDir }));
                }}
                placeholder="ComfyUI"
                aria-label={t("compute.localWorkDir")}
                className="font-mono"
              />
            </div>

            <div className="space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("compute.localPythonPath")}</span>
              <Input
                value={launchForm.pythonPath}
                onChange={(e) => {
                  const pythonPath = e.currentTarget.value;
                  setLaunchForm((prev) => ({ ...prev, pythonPath }));
                }}
                placeholder="venv/Scripts/python.exe"
                aria-label={t("compute.localPythonPath")}
                className="font-mono"
              />
            </div>

            <div className="space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("compute.localMainPath")}</span>
              <Input
                value={launchForm.mainPath}
                onChange={(e) => {
                  const mainPath = e.currentTarget.value;
                  setLaunchForm((prev) => ({ ...prev, mainPath }));
                }}
                placeholder="main.py"
                aria-label={t("compute.localMainPath")}
                className="font-mono"
              />
            </div>

            <div className="space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("compute.localExtraArgs")}</span>
              <Input
                value={launchForm.extraArgs}
                onChange={(e) => {
                  const extraArgs = e.currentTarget.value;
                  setLaunchForm((prev) => ({ ...prev, extraArgs }));
                }}
                placeholder="--highvram"
                aria-label={t("compute.localExtraArgs")}
                className="font-mono"
              />
            </div>

            <div className="space-y-1 sm:col-span-2 lg:col-span-3">
              <span className="text-[var(--fg-secondary)]">{t("compute.localEnv")}</span>
              <Input
                value={launchForm.envText}
                onChange={(e) => {
                  const envText = e.currentTarget.value;
                  setLaunchForm((prev) => ({ ...prev, envText }));
                }}
                placeholder="CUDA_VISIBLE_DEVICES=0"
                aria-label={t("compute.localEnv")}
                className="font-mono"
              />
            </div>
          </div>
        </Disclosure>
      </CardContent>
    </Card>
  );
}
