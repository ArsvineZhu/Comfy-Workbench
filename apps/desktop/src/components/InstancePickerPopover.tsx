import { useState } from "react";
import { ChevronDown, Cloud, Cpu, Laptop, RefreshCw } from "lucide-react";
import type { StudioInstancesResponse } from "@/api/compute";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

interface InstancePickerPopoverProps {
  instancesState: StudioInstancesResponse | null;
  onRefresh: () => void;
  onSelectInstance: (url: string | null) => void;
  onOpenCompute: () => void;
}

function formatHardwareHint(hardware: unknown): string {
  if (!Array.isArray(hardware) || hardware.length === 0) {
    return "";
  }
  const first = hardware[0];
  if (typeof first !== "object" || first === null) {
    return "";
  }
  const record = first as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name : "";
  const vramTotal = typeof record.vram_total === "number" ? record.vram_total : 0;
  const gb = vramTotal > 0 ? `${Math.round(vramTotal / (1024 * 1024 * 1024))} GB` : "";
  return [name, gb].filter(Boolean).join(" · ");
}

export function InstancePickerPopover({
  instancesState,
  onRefresh,
  onSelectInstance,
  onOpenCompute,
}: InstancePickerPopoverProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  const active = instancesState?.active;
  const online = Boolean(active?.online);
  const instances = instancesState?.instances ?? [];
  const label = active?.name || (online ? t("instance.connected") : t("instance.offline"));

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="instance-picker-trigger"
          className={cn(
            "inline-flex h-7 max-w-[180px] items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--fg-primary)] transition-colors hover:border-[var(--border-strong)] cursor-pointer",
          )}
        >
          <span
            className={cn(
              "h-2 w-2 shrink-0 rounded-full",
              online ? "bg-[var(--geist-green)]" : "bg-[var(--fg-quaternary)]",
            )}
          />
          <span className="truncate">{label}</span>
          <ChevronDown className="h-3 w-3 shrink-0 text-[var(--fg-muted)]" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-80 p-3.5 space-y-3" align="end">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-xs font-semibold text-[var(--fg-primary)]">{t("instance.title")}</div>
            <div className="text-[11px] text-[var(--fg-muted)]">
              {online ? active?.url : t("instance.offlineHint")}
            </div>
          </div>
          <Button size="icon-sm" variant="ghost" onClick={onRefresh} aria-label={t("common.refresh")}>
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
        </div>

        <div className="space-y-1.5">
          <button
            type="button"
            onClick={() => {
              onSelectInstance(null);
              setOpen(false);
            }}
            className="flex w-full items-center justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-2 text-left text-xs hover:border-[var(--border-strong)] cursor-pointer"
          >
            <span className="flex items-center gap-2 font-medium text-[var(--fg-primary)]">
              <Cpu className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
              {t("instance.auto")}
            </span>
            <span className="text-[10px] text-[var(--fg-muted)]">{t("instance.autoHint")}</span>
          </button>

          {instances.length === 0 ? (
            <div className="rounded-lg border border-dashed border-[var(--border-hairline)] px-3 py-3 text-center text-[11px] text-[var(--fg-muted)]">
              {t("instance.noneFound")}
            </div>
          ) : (
            instances.map((inst) => {
              const selected = Boolean(active?.url && inst.url.replace(/\/$/, "") === active.url.replace(/\/$/, ""));
              const hw = formatHardwareHint(inst.hardware);
              return (
                <button
                  key={inst.id}
                  type="button"
                  onClick={() => {
                    onSelectInstance(inst.url);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex w-full items-start justify-between gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors cursor-pointer",
                    selected
                      ? "border-[var(--geist-blue)]/50 bg-[var(--geist-blue-soft)]"
                      : "border-[var(--border-hairline)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--fg-primary)]">
                      {inst.kind === "colab" ? (
                        <Cloud className="h-3.5 w-3.5 shrink-0 text-[var(--geist-blue)]" />
                      ) : (
                        <Laptop className="h-3.5 w-3.5 shrink-0 text-[var(--fg-secondary)]" />
                      )}
                      <span className="truncate">{inst.name}</span>
                    </div>
                    <div className="mt-0.5 truncate text-[10px] tabular-mono text-[var(--fg-muted)]">{inst.url}</div>
                    {hw ? <div className="mt-0.5 truncate text-[10px] text-[var(--fg-secondary)]">{hw}</div> : null}
                  </div>
                  <span
                    className={cn(
                      "mt-1 h-2 w-2 shrink-0 rounded-full",
                      inst.online ? "bg-[var(--geist-green)]" : "bg-[var(--fg-quaternary)]",
                    )}
                  />
                </button>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-end border-t border-[var(--border-hairline)] pt-2">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setOpen(false);
              onOpenCompute();
            }}
          >
            {t("instance.manageInHub")}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
