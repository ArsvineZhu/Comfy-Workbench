import {
  CheckCircle2,
  Cloud,
  Copy,
  ExternalLink,
  FolderSync,
  Laptop,
  Link2,
  Play,
  PowerOff,
  Share2,
  Square,
} from "lucide-react";
import type { InstanceDescriptor, InstanceHardware, LocalConfigSummary } from "@comfy-workbench/protocol";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ActionTip } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import { copyText } from "@/lib/platform";
import "@/styles/components/ComputeInstanceCard.css";

interface ComputeInstanceCardProps {
  instance: InstanceDescriptor;
  isActiveTarget: boolean;
  localConfig?: LocalConfigSummary;
  shareUrl?: string | null;
  isBusy: boolean;
  isJobRunning: boolean;
  onSetActive: (url: string) => void;
  onOpenUrl: (url: string) => void;
  onReconnectTunnel?: (session: string) => void;
  onHotSync?: (session: string) => void;
  onCreateShare?: (session: string) => void;
  onRequestRelease?: (session: string) => void;
  onStartLocal?: () => void;
  onStopLocal?: () => void;
  onSyncLocal?: () => void;
  onNotify: (msg: string) => void;
}

function formatHardwareLine(hardware: InstanceHardware[]): string {
  const first = hardware[0];
  if (!first) return "";
  const vramTotal = first.vramTotalBytes ?? 0;
  const gb = vramTotal > 0 ? `${Math.round(vramTotal / (1024 * 1024 * 1024))} GB` : "";
  return [first.name, gb].filter(Boolean).join(" · ");
}

export function ComputeInstanceCard({
  instance,
  isActiveTarget,
  localConfig,
  shareUrl,
  isBusy,
  isJobRunning,
  onSetActive,
  onOpenUrl,
  onReconnectTunnel,
  onHotSync,
  onCreateShare,
  onRequestRelease,
  onStartLocal,
  onStopLocal,
  onSyncLocal,
  onNotify,
}: ComputeInstanceCardProps) {
  const { t } = useI18n();
  const isColab = instance.kind === "colab";
  const session = (instance.sessionName || instance.name).trim();
  const hardwareLine = formatHardwareLine(instance.hardware);
  const localInstalled = Boolean(localConfig?.installed);

  return (
    <article
      className="compute-instance-card"
      data-active={isActiveTarget}
      data-online={instance.online}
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
            {isColab ? session : instance.name || t("compute.localTitle")}
          </h3>
          <Badge variant={isColab ? "blue" : "default"}>
            {isColab ? t("compute.cloudBadge") : t("compute.localBadge")}
          </Badge>
          {isActiveTarget ? (
            <Badge variant="green">{t("compute.activeDefaultBadge")}</Badge>
          ) : null}
        </div>

        <Badge variant={instance.online ? "green" : "outline"}>
          {instance.online ? t("compute.online") : t("compute.offline")}
        </Badge>
      </div>

      <div className="compute-instance-card__meta">
        {hardwareLine ? <span className="compute-instance-card__hw">{hardwareLine}</span> : null}
        {instance.online && instance.checkpointCount !== undefined ? (
          <Badge variant="outline">Checkpoint {instance.checkpointCount}</Badge>
        ) : null}
        {instance.online && instance.loraCount !== undefined ? (
          <Badge variant="outline">LoRA {instance.loraCount}</Badge>
        ) : null}
        {instance.url ? (
          <code className="compute-instance-card__url">{instance.url}</code>
        ) : null}
      </div>

      {!isColab && localConfig ? (
        <div className="compute-instance-card__local-path">
          {localInstalled ? localConfig.comfyRoot : t("compute.localUnconfiguredHint")}
        </div>
      ) : null}

      {shareUrl ? (
        <div className="compute-instance-card__share">
          <code className="truncate tabular-mono text-[var(--fg-primary)]">{shareUrl}</code>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void copyText(shareUrl).then(() => onNotify(t("compute.linkCopied")))}
            >
              <Copy className="h-3 w-3" />
              {t("common.copy")}
            </Button>
            <Button size="sm" variant="primary" onClick={() => onOpenUrl(shareUrl)}>
              <ExternalLink className="h-3 w-3" />
              {t("common.open")}
            </Button>
          </div>
        </div>
      ) : null}

      <div className="compute-instance-card__actions">
        {instance.online && instance.url && !isActiveTarget ? (
          <Button size="sm" variant="secondary" disabled={isBusy} onClick={() => onSetActive(instance.url)}>
            <CheckCircle2 className="h-3.5 w-3.5" />
            {t("compute.setAsActive")}
          </Button>
        ) : null}

        {instance.url && instance.online ? (
          <Button size="sm" variant="outline" onClick={() => onOpenUrl(instance.url)}>
            <ExternalLink className="h-3.5 w-3.5" />
            {t("compute.openComfy")}
          </Button>
        ) : null}

        {isColab ? (
          <>
            {onReconnectTunnel ? (
              <ActionTip text={t("compute.reconnectTunnelTip")}>
                <Button size="sm" variant="outline" disabled={isBusy} onClick={() => onReconnectTunnel(session)}>
                  <Link2 className="h-3.5 w-3.5" />
                  {t("compute.reconnectTunnel")}
                </Button>
              </ActionTip>
            ) : null}
            {onHotSync ? (
              <ActionTip text={t("compute.hotSyncTip")}>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isBusy || isJobRunning}
                  onClick={() => onHotSync(session)}
                >
                  <FolderSync className="h-3.5 w-3.5" />
                  {t("compute.hotSync")}
                </Button>
              </ActionTip>
            ) : null}
            {onCreateShare ? (
              <ActionTip text={t("compute.shareLinkTip")}>
                <Button size="sm" variant="outline" disabled={isBusy} onClick={() => onCreateShare(session)}>
                  <Share2 className="h-3.5 w-3.5" />
                  {t("compute.shareLink")}
                </Button>
              </ActionTip>
            ) : null}
            {onRequestRelease ? (
              <Button
                size="sm"
                variant="destructive"
                className="ml-auto"
                disabled={isBusy}
                onClick={() => onRequestRelease(session)}
              >
                <PowerOff className="h-3.5 w-3.5" />
                {t("compute.releaseSession")}
              </Button>
            ) : null}
          </>
        ) : (
          <>
            {!instance.online && onStartLocal ? (
              <Button
                size="sm"
                variant="primary"
                disabled={isBusy || !localInstalled}
                onClick={onStartLocal}
              >
                <Play className="h-3.5 w-3.5" />
                {t("compute.startLocal")}
              </Button>
            ) : null}
            {onSyncLocal ? (
              <Button
                size="sm"
                variant="outline"
                disabled={isBusy || isJobRunning || !localInstalled}
                onClick={onSyncLocal}
              >
                <FolderSync className="h-3.5 w-3.5" />
                {t("compute.syncLocal")}
              </Button>
            ) : null}
            {instance.online && onStopLocal ? (
              <Button
                size="sm"
                variant="destructive"
                className="ml-auto"
                disabled={isBusy}
                onClick={onStopLocal}
              >
                <Square className="h-3.5 w-3.5" />
                {t("compute.stopLocal")}
              </Button>
            ) : null}
          </>
        )}
      </div>
    </article>
  );
}
