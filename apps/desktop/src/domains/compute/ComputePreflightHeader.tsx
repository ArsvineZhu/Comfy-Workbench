import { useState } from "react";
import {
  CheckCircle2,
  Cloud,
  Copy,
  Cpu,
  Laptop,
  Link2,
  Play,
  PowerOff,
  RotateCcw,
  Share2,
  Square,
} from "lucide-react";
import type {
  ComputeInstanceView,
  ComputeStatusOutput,
  PreflightReport,
} from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import {
  ActionTip,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
} from "../../ui";
import { formatVramRatio, vramPercent } from "./computeTypes";

interface ComputeInstanceCardProps {
  readonly instance: ComputeInstanceView;
  readonly isActive: boolean;
  readonly shareUrl?: string;
  readonly busy: boolean;
  readonly onSetActive: () => void;
  readonly onReconnectTunnel?: () => void;
  readonly onCreateShare?: () => void;
  readonly onReleaseSession?: () => void;
  readonly onStartLocal?: () => void;
  readonly onStopLocal?: () => void;
  readonly onCopyShareUrl?: (url: string) => void;
}

function ComputeInstanceCard({
  instance,
  isActive,
  shareUrl,
  busy,
  onSetActive,
  onReconnectTunnel,
  onCreateShare,
  onReleaseSession,
  onStartLocal,
  onStopLocal,
  onCopyShareUrl,
}: ComputeInstanceCardProps) {
  const { t } = useI18n();
  const isColab = instance.kind === "colab";
  const vramText = formatVramRatio(instance.vramUsedMib, instance.vramTotalMib);
  const pct = vramPercent(instance.vramUsedMib, instance.vramTotalMib);

  return (
    <article
      className="compute-instance-card"
      data-active={isActive ? "true" : "false"}
      data-online={instance.online ? "true" : "false"}
    >
      <div className="compute-instance-card__head">
        <div className="compute-instance-card__title-wrap">
          <span
            aria-hidden="true"
            className={`compute-instance-card__dot ${
              instance.online ? "compute-instance-card__dot--online" : ""
            }`}
          />
          {isColab ? (
            <Cloud className="h-3.5 w-3.5 shrink-0 text-[var(--geist-blue)]" />
          ) : (
            <Laptop className="h-3.5 w-3.5 shrink-0 text-[var(--fg-secondary)]" />
          )}
          <h3 className="compute-instance-card__name">
            {instance.name || (isColab ? instance.id : t("compute.localTitle"))}
          </h3>
          <Badge variant={isColab ? "blue" : "outline"}>
            {isColab ? t("compute.cloudBadge") : t("compute.localBadge")}
          </Badge>
          {isActive ? <Badge variant="green">{t("compute.activeDefaultBadge")}</Badge> : null}
        </div>
        <Badge variant={instance.online ? "green" : "outline"}>
          {instance.online ? t("compute.online") : t("compute.offline")}
        </Badge>
      </div>

      <div className="compute-instance-card__meta">
        {instance.gpuName ? (
          <span className="compute-instance-card__hw">{instance.gpuName}</span>
        ) : null}
        {vramText ? <span className="font-mono text-[var(--fg-muted)]">{vramText}</span> : null}
        {instance.baseUrl ? (
          <code className="compute-instance-card__url">{instance.baseUrl}</code>
        ) : null}
      </div>

      {instance.vramTotalMib && instance.vramTotalMib > 0 ? (
        <div className="compute-vram-bar">
          <div className="compute-vram-bar__fill" style={{ width: `${pct}%` }} />
        </div>
      ) : null}

      {shareUrl ? (
        <div className="compute-instance-card__share">
          <code className="truncate font-mono text-[var(--fg-primary)]">{shareUrl}</code>
          {onCopyShareUrl ? (
            <Button size="sm" variant="secondary" onClick={() => onCopyShareUrl(shareUrl)}>
              <Copy className="h-3 w-3" />
              <span>{t("common.copy")}</span>
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="compute-instance-card__actions">
        {!isActive ? (
          <Button size="sm" variant="secondary" disabled={busy} onClick={onSetActive}>
            <CheckCircle2 className="h-3.5 w-3.5" />
            <span>{t("compute.setAsActive")}</span>
          </Button>
        ) : null}

        {isColab ? (
          <>
            {onReconnectTunnel ? (
              <ActionTip text={t("compute.reconnectTunnelTip")}>
                <Button size="sm" variant="outline" disabled={busy} onClick={onReconnectTunnel}>
                  <Link2 className="h-3.5 w-3.5" />
                  <span>{t("compute.reconnectTunnel")}</span>
                </Button>
              </ActionTip>
            ) : null}
            {onCreateShare ? (
              <ActionTip text={t("compute.shareLinkTip")}>
                <Button size="sm" variant="outline" disabled={busy} onClick={onCreateShare}>
                  <Share2 className="h-3.5 w-3.5" />
                  <span>{t("compute.shareLink")}</span>
                </Button>
              </ActionTip>
            ) : null}
            {onReleaseSession ? (
              <Button
                size="sm"
                variant="destructive"
                className="ml-auto"
                disabled={busy}
                onClick={onReleaseSession}
              >
                <PowerOff className="h-3.5 w-3.5" />
                <span>{t("compute.releaseSession")}</span>
              </Button>
            ) : null}
          </>
        ) : (
          <>
            {!instance.online && onStartLocal ? (
              <Button size="sm" variant="primary" disabled={busy} onClick={onStartLocal}>
                <Play className="h-3.5 w-3.5" />
                <span>{t("compute.startLocal")}</span>
              </Button>
            ) : null}
            {instance.online && onStopLocal ? (
              <Button
                size="sm"
                variant="destructive"
                className="ml-auto"
                disabled={busy}
                onClick={onStopLocal}
              >
                <Square className="h-3.5 w-3.5" />
                <span>{t("compute.stopLocal")}</span>
              </Button>
            ) : null}
          </>
        )}
      </div>
    </article>
  );
}

export interface ComputePreflightHeaderProps {
  readonly status: ComputeStatusOutput | undefined;
  readonly preflight: PreflightReport | undefined;
  readonly shareUrlsBySession: Readonly<Record<string, string>>;
  readonly extDialogOpen: boolean;
  readonly busy: boolean;
  readonly onExtDialogOpenChange: (open: boolean) => void;
  readonly onSetActive: (input: {
    id: string;
    kind?: string;
    name?: string;
    baseUrl?: string;
  }) => Promise<void>;
  readonly onReconnectTunnel: (sessionName: string) => void;
  readonly onCreateShare: (sessionName: string) => void;
  readonly onReleaseSession: (sessionName: string) => void;
  readonly onStartLocal: () => void;
  readonly onStopLocal: () => void;
  readonly onCopyText: (value: string) => void;
}

export function ComputePreflightHeader({
  status,
  preflight,
  shareUrlsBySession,
  extDialogOpen,
  busy,
  onExtDialogOpenChange,
  onSetActive,
  onReconnectTunnel,
  onCreateShare,
  onReleaseSession,
  onStartLocal,
  onStopLocal,
  onCopyText,
}: ComputePreflightHeaderProps) {
  const { t } = useI18n();
  const [extForm, setExtForm] = useState({
    id: "external-lan",
    name: "LAN ComfyUI",
    url: "http://127.0.0.1:8188",
  });

  const instances = status?.instances ?? [];
  const activeId = status?.activeId ?? "";

  return (
    <div className="space-y-3">
      <div className="compute-preflight-grid text-xs">
        <div
          className="compute-preflight-cell"
          data-ready={preflight?.localGpuAvailable ? "true" : "false"}
        >
          <span className="font-semibold">{t("compute.preflightGpu")}</span>
          <span className="text-[11px] text-[var(--fg-secondary)]">
            {preflight?.localGpuAvailable
              ? preflight.driverRelease
                ? t("compute.preflightDriver", { version: preflight.driverRelease })
                : t("compute.envReady")
              : t("compute.offline")}
          </span>
        </div>

        <div
          className="compute-preflight-cell"
          data-ready={preflight?.pythonReady ? "true" : "false"}
        >
          <span className="font-semibold">{t("compute.preflightPython")}</span>
          <span className="text-[11px] text-[var(--fg-secondary)]">
            {preflight?.pythonReady ? t("compute.envReady") : t("compute.envPending")}
          </span>
        </div>

        <div
          className="compute-preflight-cell"
          data-ready={preflight?.visionModelsReady ? "true" : "false"}
        >
          <span className="font-semibold">{t("compute.preflightVision")}</span>
          <span className="text-[11px] text-[var(--fg-secondary)]">
            {preflight?.visionModelsReady ? t("compute.envReady") : t("compute.envPending")}
          </span>
        </div>

        <div className="compute-preflight-cell" data-ready={activeId ? "true" : "false"}>
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold">{t("compute.activeDefaultBadge")}</span>
            {activeId ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => void onSetActive({ id: "auto", kind: "auto" })}
              >
                <RotateCcw className="h-3 w-3" />
                <span>{t("compute.autoSelectActive")}</span>
              </Button>
            ) : null}
          </div>
          <span className="font-mono text-[11px] text-[var(--fg-secondary)]">
            {activeId || t("instance.auto")}
          </span>
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-xs font-semibold">
            <Cpu className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
            <span>{t("compute.instancesTitle")}</span>
            <Badge variant="outline">
              {t("compute.instancesCount", { count: instances.length })}
            </Badge>
          </span>
        </div>

        {instances.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-hairline)] p-6 text-center text-xs text-[var(--fg-muted)]">
            <p className="font-medium text-[var(--fg-secondary)]">{t("compute.colabEmptyTitle")}</p>
            <p className="mt-1">{t("compute.colabEmptyDesc")}</p>
          </div>
        ) : (
          <div className="compute-instance-grid">
            {instances.map((inst) => {
              const isActive = inst.active || inst.id === activeId;
              const session = (inst.name || inst.id).trim();
              return (
                <ComputeInstanceCard
                  key={inst.id}
                  instance={inst}
                  isActive={isActive}
                  shareUrl={shareUrlsBySession[session]}
                  busy={busy}
                  onSetActive={() =>
                    void onSetActive({
                      id: inst.id,
                      kind: inst.kind,
                      name: inst.name,
                      baseUrl: inst.baseUrl,
                    })
                  }
                  onReconnectTunnel={
                    inst.kind === "colab" ? () => onReconnectTunnel(session) : undefined
                  }
                  onCreateShare={inst.kind === "colab" ? () => onCreateShare(session) : undefined}
                  onReleaseSession={
                    inst.kind === "colab" ? () => onReleaseSession(session) : undefined
                  }
                  onStartLocal={inst.kind === "local" ? onStartLocal : undefined}
                  onStopLocal={inst.kind === "local" ? onStopLocal : undefined}
                  onCopyShareUrl={onCopyText}
                />
              );
            })}
          </div>
        )}
      </div>

      <Dialog open={extDialogOpen} onOpenChange={onExtDialogOpenChange}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t("compute.extConnectTitle")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-2.5 text-xs">
            <div className="space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("compute.externalId")}</span>
              <Input
                value={extForm.id}
                onChange={(e) => {
                  const id = e.currentTarget.value;
                  setExtForm((prev) => ({ ...prev, id }));
                }}
                aria-label={t("compute.externalId")}
              />
            </div>
            <div className="space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("compute.externalName")}</span>
              <Input
                value={extForm.name}
                onChange={(e) => {
                  const name = e.currentTarget.value;
                  setExtForm((prev) => ({ ...prev, name }));
                }}
                aria-label={t("compute.externalName")}
              />
            </div>
            <div className="space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("compute.baseUrl")}</span>
              <Input
                value={extForm.url}
                onChange={(e) => {
                  const url = e.currentTarget.value;
                  setExtForm((prev) => ({ ...prev, url }));
                }}
                aria-label={t("compute.baseUrl")}
                className="font-mono"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => onExtDialogOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={busy || !extForm.id.trim() || !extForm.url.trim()}
              onClick={() => {
                void onSetActive({
                  id: extForm.id.trim(),
                  kind: "external",
                  name: extForm.name.trim() || extForm.id.trim(),
                  baseUrl: extForm.url.trim(),
                }).then(() => onExtDialogOpenChange(false));
              }}
            >
              {t("compute.setAsActive")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
