import { Cloud, Copy, ExternalLink, FolderSync, Link2, Loader2, Play, PowerOff, Share2 } from "lucide-react";
import type { ComputeStatusSummary } from "@/api/compute";
import type { GpuPreset, StudioSettings } from "@/api/system";
import { ComputeStageProfileRow } from "@/components/ComputeStageProfileRow";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ActionTip } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import { copyText } from "@/lib/platform";
import { GPU_OPTIONS } from "@/lib/settings";

interface ComputeColabCardProps {
  status: ComputeStatusSummary | null;
  gpu: GpuPreset;
  profile: string;
  stageInclude: string[];
  stageDriveLoras: boolean;
  sessionName: string;
  shareUrl: string | null;
  busyKey: string | null;
  isBusy: boolean;
  isJobRunning: boolean;
  hasColabInstances: boolean;
  onChangeGpu: (gpu: GpuPreset) => void;
  onChangeProfile: (profile: string) => void;
  onChangeInclude: (include: string[]) => void;
  onChangeDriveLoras: (enabled: boolean) => void;
  onChangeSessionName: (name: string) => void;
  onUpdateSettings: (patch: Partial<StudioSettings>) => Promise<void>;
  onStartColab: () => void;
  onReconnectTunnel: () => void;
  onHotSync: () => void;
  onCreateShare: () => void;
  onRequestRelease: () => void;
  onOpenUrl: (url: string) => void;
  onNotify: (msg: string) => void;
}

export function ComputeColabCard({
  status,
  gpu,
  profile,
  stageInclude,
  stageDriveLoras,
  sessionName,
  shareUrl,
  busyKey,
  isBusy,
  isJobRunning,
  hasColabInstances,
  onChangeGpu,
  onChangeProfile,
  onChangeInclude,
  onChangeDriveLoras,
  onChangeSessionName,
  onUpdateSettings,
  onStartColab,
  onReconnectTunnel,
  onHotSync,
  onCreateShare,
  onRequestRelease,
  onOpenUrl,
  onNotify,
}: ComputeColabCardProps) {
  const { t } = useI18n();

  return (
    <Card>
      <CardHeader className="py-2.5 border-b border-[var(--border-hairline)]">
        <div className="flex items-center gap-2">
          <Cloud className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
          <CardTitle>{t("compute.panelTitle")}</CardTitle>
        </div>
        <Badge variant={status === null ? "outline" : status.colabAuth.authenticated ? "green" : "amber"}>
          {status === null
            ? t("common.checking")
            : status.colabAuth.authenticated
              ? t("compute.quotaReady")
              : t("compute.quotaMissing")}
        </Badge>
      </CardHeader>

      <CardContent className="pt-3 space-y-3">
        {status?.colabUsageError ? (
          <div className="rounded-md border border-[var(--geist-amber)]/35 bg-[var(--geist-amber-soft)] px-3 py-2 text-xs text-[var(--geist-amber)]">
            {status.colabUsageError}
          </div>
        ) : null}

        <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)]">
          <div className="flex items-center justify-between gap-4 px-3 py-2">
            <span className="text-xs text-[var(--fg-secondary)]">{t("compute.gpuSpec")}</span>
            <div className="w-44">
              <Select
                value={gpu}
                onValueChange={(v) => {
                  const next = v as GpuPreset;
                  onChangeGpu(next);
                  void onUpdateSettings({ defaultGpu: next });
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {GPU_OPTIONS.map((option) => <SelectItem key={option} value={option}>NVIDIA {option}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>

          <ComputeStageProfileRow
            catalog={status?.stageCatalog}
            profile={profile}
            stageInclude={stageInclude}
            stageDriveLoras={stageDriveLoras}
            onSelectProfile={onChangeProfile}
            onChangeInclude={onChangeInclude}
            onChangeDriveLoras={onChangeDriveLoras}
          />

          <div className="flex items-center justify-between gap-4 px-3 py-2">
            <span className="text-xs text-[var(--fg-secondary)]">{t("compute.sessionName")}</span>
            <Input
              value={sessionName}
              onChange={(e) => onChangeSessionName(e.target.value)}
              placeholder={`comfy-${gpu.toLowerCase()}`}
              className="w-44"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <ActionTip text={t("compute.startColabTip")}>
            <Button size="sm" variant="primary" disabled={isBusy || isJobRunning} onClick={onStartColab}>
              {busyKey === "up" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              {t("compute.startColab")}
            </Button>
          </ActionTip>

          <ActionTip text={t("compute.reconnectTunnelTip")}>
            <Button size="sm" variant="secondary" disabled={isBusy} onClick={onReconnectTunnel}>
              <Link2 className="h-3.5 w-3.5" />
              {t("compute.reconnectTunnel")}
            </Button>
          </ActionTip>

          <ActionTip text={t("compute.hotSyncTip")}>
            <Button size="sm" variant="secondary" disabled={isBusy || isJobRunning} onClick={onHotSync}>
              <FolderSync className="h-3.5 w-3.5" />
              {t("compute.hotSync")}
            </Button>
          </ActionTip>

          <ActionTip text={t("compute.shareLinkTip")}>
            <Button size="sm" variant="outline" disabled={isBusy} onClick={onCreateShare}>
              <Share2 className="h-3.5 w-3.5" />
              {t("compute.shareLink")}
            </Button>
          </ActionTip>

          <Button
            size="sm"
            variant="destructive"
            className="ml-auto"
            disabled={isBusy || !hasColabInstances}
            onClick={onRequestRelease}
          >
            <PowerOff className="h-3.5 w-3.5" />
            {t("compute.releaseSession")}
          </Button>
        </div>

        {shareUrl ? (
          <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--geist-blue)]/35 bg-[var(--geist-blue-soft)] px-3 py-2 text-xs">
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
      </CardContent>
    </Card>
  );
}
