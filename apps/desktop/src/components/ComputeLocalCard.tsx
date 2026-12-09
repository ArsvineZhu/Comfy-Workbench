import { ExternalLink, FolderSync, Play, Server, Square } from "lucide-react";
import type { ComputeStatusSummary, InstanceDescriptor } from "@/api/compute";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Disclosure } from "@/components/ui/disclosure";
import { useI18n } from "@/i18n";
import { getCachedBackendConfigSync } from "@/lib/platform";

interface ComputeSidebarCardsProps {
  status: ComputeStatusSummary | null;
  instances: InstanceDescriptor[];
  isBusy: boolean;
  isJobRunning: boolean;
  onOpenUrl: (url: string) => void;
  onStartLocal: () => void;
  onStopLocal: () => void;
  onSyncLocal: () => void;
}

function resolveWebShortcutUrl(): string {
  if (typeof window !== "undefined" && window.location.protocol.startsWith("http")) {
    return window.location.origin;
  }
  const baseUrl = getCachedBackendConfigSync()?.baseUrl?.trim();
  return baseUrl ? `${baseUrl.replace(/\/+$/, "")}/` : "http://127.0.0.1:8199/";
}

export function ComputeSidebarCards({
  status,
  instances,
  isBusy,
  isJobRunning,
  onOpenUrl,
  onStartLocal,
  onStopLocal,
  onSyncLocal,
}: ComputeSidebarCardsProps) {
  const { t } = useI18n();
  const webUrl = resolveWebShortcutUrl();
  const localRunning = Boolean(
    status?.localManagedRunning || instances.some((inst) => inst.kind === "local" && inst.online),
  );

  return (
    <div className="space-y-4 min-w-0">
      <Card>
        <CardHeader className="py-2.5 border-b border-[var(--border-hairline)]">
          <CardTitle>{t("compute.instancesTitle")}</CardTitle>
          <Badge variant="outline">{t("compute.instancesCount", { count: instances.length })}</Badge>
        </CardHeader>
        <CardContent className="pt-3 space-y-2">
          {instances.length === 0 ? (
            <div className="py-6 text-center text-xs text-[var(--fg-muted)]">{t("compute.noInstances")}</div>
          ) : (
            instances.map((inst) => (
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
                      {inst.kind === "colab" ? t("compute.cloudBadge") : t("compute.localBadge")}
                    </Badge>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!inst.url}
                    onClick={() => inst.url && onOpenUrl(inst.url)}
                  >
                    <ExternalLink className="h-3 w-3" />
                    {t("compute.openComfy")}
                  </Button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <Badge variant={inst.online ? "green" : "outline"}>
                    {inst.online ? t("compute.online") : t("compute.offline")}
                  </Badge>
                  {inst.online && inst.checkpointCount !== undefined ? (
                    <Badge variant="outline">Checkpoint {inst.checkpointCount}</Badge>
                  ) : null}
                  {inst.online && inst.loraCount !== undefined ? (
                    <Badge variant="outline">LoRA {inst.loraCount}</Badge>
                  ) : null}
                  {inst.url ? (
                    <code className="truncate tabular-mono text-[10px] text-[var(--fg-muted)]">{inst.url}</code>
                  ) : null}
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="py-2.5 border-b border-[var(--border-hairline)]">
          <CardTitle>{t("compute.webShortcutTitle")}</CardTitle>
        </CardHeader>
        <CardContent className="pt-3 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="text-[var(--fg-secondary)]">{t("compute.webShortcutDesc")}</div>
            <code className="block truncate tabular-mono text-[11px] text-[var(--geist-blue)]">{webUrl}</code>
          </div>
          <Button size="sm" variant="secondary" onClick={() => onOpenUrl(webUrl)}>
            <ExternalLink className="h-3.5 w-3.5" />
            {t("compute.webShortcutOpen")}
          </Button>
        </CardContent>
      </Card>

      <Card className="px-4 py-1">
        <Disclosure
          defaultOpen={false}
          title={
            <span className="inline-flex items-center gap-2 font-semibold text-[var(--fg-primary)]">
              <Server className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
              <span>{t("compute.localFallbackTitle")}</span>
            </span>
          }
          badge={
            <Badge variant={status?.localConfig?.installed ? "default" : "outline"}>
              {status === null
                ? t("common.checking")
                : status.localConfig?.installed
                  ? `${status.localConfig.port}`
                  : t("compute.unconfigured")}
            </Badge>
          }
          contentClassName="space-y-3 border-t border-[var(--border-hairline)] pt-3"
        >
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
              onClick={onStartLocal}
            >
              <Play className="h-3.5 w-3.5" />
              {t("compute.startLocal")}
            </Button>
            {localRunning ? (
              <Button
                size="sm"
                variant="destructive"
                disabled={isBusy}
                onClick={onStopLocal}
              >
                <Square className="h-3.5 w-3.5" />
                {t("compute.stopLocal")}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              disabled={isBusy || isJobRunning || !status?.localConfig?.installed}
              onClick={onSyncLocal}
            >
              <FolderSync className="h-3.5 w-3.5" />
              {t("compute.syncLocal")}
            </Button>
          </div>
        </Disclosure>
      </Card>
    </div>
  );
}
