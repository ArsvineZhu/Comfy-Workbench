import { useState } from "react";
import type {
  ComputeInstanceView,
  PreflightReport,
} from "@comfy-workbench/protocol";
import { CheckCircle2, Cloud, Cpu, Eye, Globe, Plus, Terminal, XCircle } from "lucide-react";
import { useI18n } from "../../infra/i18n";
import { Badge, Button, Card, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input } from "../../ui";
import { formatVramRatio, tx, vramPercent } from "./computeTypes";

interface ComputePreflightHeaderProps {
  readonly preflight: PreflightReport | undefined;
  readonly activeId: string;
  readonly instances: readonly ComputeInstanceView[];
  readonly busy: boolean;
  readonly onSetActive: (payload: {
    id: string;
    kind?: string;
    name?: string;
    baseUrl?: string;
  }) => Promise<void>;
}

export function ComputePreflightHeader({
  preflight,
  activeId,
  instances,
  busy,
  onSetActive,
}: ComputePreflightHeaderProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const [externalOpen, setExternalOpen] = useState(false);
  const [extId, setExtId] = useState("external-lan");
  const [extName, setExtName] = useState("External ComfyUI");
  const [extUrl, setExtUrl] = useState("http://127.0.0.1:8188");

  const handleRegisterExternal = async () => {
    if (!extId.trim() || !extUrl.trim()) {
      return;
    }
    await onSetActive({
      id: extId.trim(),
      kind: "external",
      name: extName.trim() || extId.trim(),
      baseUrl: extUrl.trim(),
    });
    setExternalOpen(false);
  };

  return (
    <div className="space-y-4">
      <section aria-label={t("compute.overviewTitle")} className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-semibold">{t("compute.overviewTitle")}</h2>
            {preflight ? (
              <Badge variant={preflight.pythonReady && preflight.visionModelsReady ? "green" : "amber"}>
                {preflight.summaryCode}
              </Badge>
            ) : null}
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => setExternalOpen(true)}
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{tx(locale, "接入外部 ComfyUI", "Connect External Target")}</span>
          </Button>
        </div>
        <div className="compute-preflight-grid">
          <div
            className="compute-preflight-cell"
            data-ready={preflight?.localGpuAvailable ?? false}
          >
            <div className="flex items-center justify-between text-xs font-medium">
              <span className="inline-flex items-center gap-1.5">
                <Cpu className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
                <span>{tx(locale, "本机 GPU 与驱动", "Local GPU & Driver")}</span>
              </span>
              {preflight?.localGpuAvailable ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-[var(--geist-green)]" />
              ) : (
                <XCircle className="h-3.5 w-3.5 text-[var(--geist-amber)]" />
              )}
            </div>
            <div className="font-mono text-xs text-[var(--fg-secondary)]">
              {preflight?.driverRelease
                ? `${tx(locale, "驱动", "Driver")} ${preflight.driverRelease}`
                : preflight?.localGpuAvailable
                  ? tx(locale, "可用", "Available")
                  : tx(locale, "未检测到 NVIDIA GPU (回退 CPU)", "No discrete GPU (CPU mode)")}
            </div>
          </div>
          <div
            className="compute-preflight-cell"
            data-ready={preflight?.pythonReady ?? false}
          >
            <div className="flex items-center justify-between text-xs font-medium">
              <span className="inline-flex items-center gap-1.5">
                <Terminal className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
                <span>{tx(locale, "Python Worker 运行时", "Python Worker Runtime")}</span>
              </span>
              {preflight?.pythonReady ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-[var(--geist-green)]" />
              ) : (
                <XCircle className="h-3.5 w-3.5 text-[var(--geist-amber)]" />
              )}
            </div>
            <div className="text-xs text-[var(--fg-secondary)]">
              {preflight?.pythonReady
                ? tx(locale, "vision / cv / colab 子进程就绪", "vision / cv / colab workers ready")
                : tx(locale, "Python 虚拟环境未就绪", "Python worker env missing")}
            </div>
          </div>
          <div
            className="compute-preflight-cell"
            data-ready={preflight?.visionModelsReady ?? false}
          >
            <div className="flex items-center justify-between text-xs font-medium">
              <span className="inline-flex items-center gap-1.5">
                <Eye className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
                <span>{tx(locale, "视觉 ONNX 模型库", "Vision ONNX Models")}</span>
              </span>
              {preflight?.visionModelsReady ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-[var(--geist-green)]" />
              ) : (
                <XCircle className="h-3.5 w-3.5 text-[var(--geist-amber)]" />
              )}
            </div>
            <div className="text-xs text-[var(--fg-secondary)]">
              {preflight?.visionModelsReady
                ? tx(locale, "PixAI / U²-Net / Watermark 已验证", "PixAI / U²-Net / Watermark ready")
                : tx(locale, "部分 ONNX 模型待下载", "ONNX models pending download")}
            </div>
          </div>
          <div
            className="compute-preflight-cell"
            data-ready={preflight?.colabAuthed ?? false}
          >
            <div className="flex items-center justify-between text-xs font-medium">
              <span className="inline-flex items-center gap-1.5">
                <Cloud className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
                <span>{t("compute.googleAccount")}</span>
              </span>
              {preflight?.colabAuthed ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-[var(--geist-green)]" />
              ) : (
                <XCircle className="h-3.5 w-3.5 text-[var(--geist-amber)]" />
              )}
            </div>
            <div className="text-xs text-[var(--fg-secondary)]">
              {preflight?.colabAuthed ? t("compute.authorized") : t("compute.notLoggedIn")}
            </div>
          </div>
        </div>
      </section>
      <section className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-semibold">{t("compute.instancesTitle")}</h2>
            <Badge variant="outline">{instances.length}</Badge>
          </div>
          {activeId ? (
            <span className="font-mono text-xs text-[var(--fg-secondary)]">
              {tx(locale, "当前默认目标", "Active Target")}: {activeId}
            </span>
          ) : null}
        </div>
        {instances.length === 0 ? (
          <Card className="border-dashed p-4 text-xs text-[var(--fg-muted)]">
            {t("compute.colabEmptyDesc")}
          </Card>
        ) : (
          <div className="compute-instance-grid">
            {instances.map((inst) => {
              const isActive = inst.active || inst.id === activeId;
              const vramText = formatVramRatio(inst.vramUsedMib, inst.vramTotalMib);
              const pct = vramPercent(inst.vramUsedMib, inst.vramTotalMib);
              return (
                <article
                  key={inst.id}
                  className="compute-instance-box"
                  data-active={isActive}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="compute-dot" data-online={inst.online} />
                      <strong className="truncate text-xs">{inst.name || inst.id}</strong>
                      <Badge variant={inst.kind === "colab" ? "blue" : "outline"}>
                        {inst.kind}
                      </Badge>
                      {isActive ? (
                        <Badge variant="green">{t("compute.activeDefaultBadge")}</Badge>
                      ) : null}
                    </div>
                    <Badge variant={inst.online ? "green" : "outline"}>
                      {inst.online ? t("compute.online") : t("compute.offline")}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--fg-secondary)]">
                    <Globe className="h-3 w-3 shrink-0" />
                    <code className="truncate font-mono">{inst.baseUrl || "—"}</code>
                    {inst.stageProfile ? (
                      <Badge variant="outline">profile: {inst.stageProfile}</Badge>
                    ) : null}
                    {inst.tunnelState ? (
                      <Badge variant="blue">tunnel: {inst.tunnelState}</Badge>
                    ) : null}
                  </div>
                  {inst.gpuName || vramText ? (
                    <div className="space-y-1 text-[11px]">
                      <div className="flex items-center justify-between text-[var(--fg-secondary)]">
                        <span>{inst.gpuName ?? "GPU"}</span>
                        <span className="font-mono">{vramText}</span>
                      </div>
                      {inst.vramTotalMib ? (
                        <div className="compute-vram-bar">
                          <div className="compute-vram-bar__fill" style={{ width: `${pct}%` }} />
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  <div className="flex items-center justify-end gap-2 pt-1">
                    {!isActive ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy}
                        onClick={() =>
                          void onSetActive({
                            id: inst.id,
                            kind: inst.kind,
                            name: inst.name,
                            baseUrl: inst.baseUrl,
                          })
                        }
                      >
                        {t("compute.setAsActive")}
                      </Button>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
      <Dialog open={externalOpen} onOpenChange={setExternalOpen}>
        <DialogContent className="max-w-md space-y-3">
          <DialogHeader>
            <DialogTitle>{tx(locale, "接入外部或局域网 ComfyUI 实例", "Register External ComfyUI Target")}</DialogTitle>
            <DialogDescription>
              {tx(
                locale,
                "绑定已独立启动的 ComfyUI HTTP 端点并将其设为活跃推理目标。",
                "Bind an externally running ComfyUI endpoint and activate it as the default target.",
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2.5 text-xs">
            <div className="block space-y-1">
              <span className="text-[var(--fg-secondary)]">ID</span>
              <Input
                value={extId}
                onChange={(e) => setExtId(e.currentTarget.value)}
                aria-label="External target ID"
              />
            </div>
            <div className="block space-y-1">
              <span className="text-[var(--fg-secondary)]">{tx(locale, "显示名称", "Display Name")}</span>
              <Input
                value={extName}
                onChange={(e) => setExtName(e.currentTarget.value)}
                aria-label="External target name"
              />
            </div>
            <div className="block space-y-1">
              <span className="text-[var(--fg-secondary)]">Base URL</span>
              <Input
                value={extUrl}
                onChange={(e) => setExtUrl(e.currentTarget.value)}
                aria-label="External target URL"
                className="font-mono"
              />
            </div>
          </div>
          <DialogFooter className="flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setExternalOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !extId.trim() || !extUrl.trim()}
              onClick={() => void handleRegisterExternal()}
            >
              {t("compute.setAsActive")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
