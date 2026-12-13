import { useEffect, useMemo, useState } from "react";
import { Loader2, Palette, RotateCcw, Sparkles } from "lucide-react";
import { resolveBackendUrl } from "@/api/http";
import type {
  ColorCalibrationItem,
  ColorCalibrationProfile,
  ColorCalibrationRegime,
  ColorCalibrationWorkspace,
  LoraProjectItemDto,
} from "@comfy-workbench/protocol";
import { SafeImage } from "@/components/SafeImage";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useI18n } from "@/i18n";
import { nsfwCheckForAsset } from "@/lib/nsfw";
import { isExplicitRating } from "@/lib/tagGroups";
import { cn } from "@/lib/utils";

interface LoraColorCalibrationPanelProps {
  projectName: string;
  calibration: ColorCalibrationWorkspace | undefined;
  items: LoraProjectItemDto[];
  busy: boolean;
  calibrating: boolean;
  onRunCalibration: (payload: {
    strategy: "semantic" | "cluster";
    clusterCount: number;
    force?: boolean;
    resetOverrides?: boolean;
  }) => Promise<void>;
  onOverrideItem: (sha256: string, relPath: string, regime: string | null) => Promise<void>;
}

export function LoraColorCalibrationPanel({
  projectName,
  calibration,
  items,
  busy,
  calibrating,
  onRunCalibration,
  onOverrideItem,
}: LoraColorCalibrationPanelProps) {
  const { t } = useI18n();
  const profile: ColorCalibrationProfile | null = calibration?.profile ?? null;

  const [strategy, setStrategy] = useState<"semantic" | "cluster">(
    profile?.strategy === "cluster" ? "cluster" : "semantic",
  );
  const [clusterCount, setClusterCount] = useState<number>(profile?.strategy === "cluster" ? profile.clusterCount : 3);
  const [filter, setFilter] = useState<string>("all");

  useEffect(() => {
    setFilter("all");
  }, [projectName]);

  useEffect(() => {
    if (!profile) return;
    setStrategy(profile.strategy === "cluster" ? "cluster" : "semantic");
    if (profile.strategy === "cluster") {
      setClusterCount(Math.max(2, Math.min(4, profile.clusterCount || 3)));
    }
  }, [profile]);

  const itemBySha = useMemo(() => new Map(items.map((item) => [item.sha256, item])), [items]);
  const calItems = useMemo(() => calibration?.items ?? [], [calibration?.items]);
  const availableRegimes = useMemo(() => calibration?.availableRegimes ?? [], [calibration?.availableRegimes]);
  const labelById = useMemo(
    () => new Map(availableRegimes.map((reg) => [reg.id, reg.label])),
    [availableRegimes],
  );

  const counts = useMemo(() => {
    const byRegime = new Map<string, number>();
    let overridden = 0;
    let skipped = 0;
    for (const entry of calItems) {
      if (entry.skipped) {
        skipped += 1;
        continue;
      }
      if (entry.overridden) overridden += 1;
      if (entry.effectiveRegime) {
        byRegime.set(entry.effectiveRegime, (byRegime.get(entry.effectiveRegime) ?? 0) + 1);
      }
    }
    return { all: calItems.length, byRegime, overridden, skipped };
  }, [calItems]);

  const visibleEntries = useMemo<ColorCalibrationItem[]>(() => {
    if (filter === "all") return calItems;
    if (filter === "overridden") return calItems.filter((entry) => !entry.skipped && entry.overridden);
    if (filter === "skipped") return calItems.filter((entry) => entry.skipped);
    return calItems.filter((entry) => !entry.skipped && entry.effectiveRegime === filter);
  }, [calItems, filter]);

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="py-2.5 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-0.5">
              {(
                [
                  ["semantic", t("lora.calibration.strategySemantic")],
                  ["cluster", t("lora.calibration.strategyCluster")],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  disabled={busy}
                  onClick={() => setStrategy(mode)}
                  className={cn(
                    "rounded px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer",
                    strategy === mode
                      ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                      : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>

            {strategy === "cluster" ? (
              <div className="w-28">
                <Select value={String(clusterCount)} onValueChange={(v) => setClusterCount(Number(v))}>
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue placeholder={t("lora.calibration.clusterCount")} />
                  </SelectTrigger>
                  <SelectContent>
                    {[2, 3, 4].map((num) => (
                      <SelectItem key={num} value={String(num)}>
                        {t("lora.calibration.clustersUnit", { count: num })}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}

            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => void onRunCalibration({ strategy, clusterCount })}
            >
              {calibrating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              {t("lora.calibration.extractBtn")}
            </Button>

            {profile && profile.overrideCount > 0 ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void onRunCalibration({ strategy, clusterCount, resetOverrides: true })}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                {t("lora.calibration.resetOverrides")}
              </Button>
            ) : null}
          </div>

          {profile ? (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <Badge variant="blue">
                <Palette className="mr-1 h-3 w-3" />
                {profile.name}
              </Badge>
              <Badge variant="outline" className="tabular-mono">
                {t("lora.calibration.summary", {
                  used: profile.usedCount,
                  total: profile.sourceCount,
                  skipped: profile.skippedCount,
                })}
              </Badge>
              {profile.overrideCount > 0 ? (
                <Badge variant="amber" className="tabular-mono">
                  {t("lora.calibration.overrideBadge", { count: profile.overrideCount })}
                </Badge>
              ) : null}
            </div>
          ) : null}
        </CardContent>
      </Card>

      {!calibration || !profile ? (
        <Card>
          <CardContent className="py-12 text-center text-xs text-[var(--fg-muted)]">
            {t("lora.calibration.empty")}
          </CardContent>
        </Card>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {profile.regimes.map((reg: ColorCalibrationRegime) => {
              const selected = filter === reg.id;
              return (
                <Card
                  key={reg.id}
                  onClick={() => setFilter((prev) => (prev === reg.id ? "all" : reg.id))}
                  className={cn(
                    "cursor-pointer transition-colors hover:border-[var(--border-strong)]",
                    selected && "border-[var(--geist-blue)] ring-1 ring-[var(--geist-blue)]/40",
                  )}
                >
                  <CardHeader className="py-2.5">
                    <CardTitle className="text-xs font-semibold">{reg.label}</CardTitle>
                    <div className="flex items-center gap-1.5">
                      {reg.lowConfidence ? (
                        <Badge variant="amber">{t("lora.calibration.lowConfidence")}</Badge>
                      ) : null}
                      <Badge variant="outline" className="tabular-mono">
                        {t("lora.itemCount", { count: reg.sampleCount })}
                      </Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-2 pb-3 pt-0">
                    <div className="flex h-6 w-full overflow-hidden rounded-md border border-[var(--border-hairline)]">
                      {reg.skinAnchors.swatches.map((hex, idx) => (
                        <div
                          key={`${reg.id}-${idx}`}
                          className="h-full flex-1"
                          style={{ backgroundColor: hex }}
                          title={`L* ${reg.skinAnchors.luma[idx]?.toFixed(0) ?? ""} · C* ${
                            reg.skinAnchors.chroma[idx]?.toFixed(1) ?? ""
                          } · h ${reg.skinAnchors.hueDeg[idx]?.toFixed(0) ?? ""}° (${hex})`}
                        />
                      ))}
                    </div>
                    <div className="tabular-mono text-[11px] text-[var(--fg-muted)]">
                      {t("lora.calibration.filmicLine", {
                        black: reg.filmic.blackFloorL.toFixed(0),
                        halo: reg.filmic.sunHalation.toFixed(2),
                        skin: reg.centroid.skinL50.toFixed(0),
                      })}
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>

          <Card>
            <CardHeader className="py-2.5 flex-wrap gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setFilter("all")}
                  className={cn(
                    "rounded-md border px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer",
                    filter === "all"
                      ? "border-[var(--geist-blue)] bg-[var(--geist-blue)]/15 text-[var(--geist-blue)]"
                      : "border-[var(--border-hairline)] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                  )}
                >
                  {t("lora.calibration.filterAll")} ({counts.all})
                </button>
                {availableRegimes.map((reg) => {
                  const cnt = counts.byRegime.get(reg.id) ?? 0;
                  return (
                    <button
                      key={reg.id}
                      type="button"
                      onClick={() => setFilter(reg.id)}
                      className={cn(
                        "rounded-md border px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer",
                        filter === reg.id
                          ? "border-[var(--geist-blue)] bg-[var(--geist-blue)]/15 text-[var(--geist-blue)]"
                          : "border-[var(--border-hairline)] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                      )}
                    >
                      {reg.label} ({cnt})
                    </button>
                  );
                })}
                {counts.overridden > 0 ? (
                  <button
                    type="button"
                    onClick={() => setFilter("overridden")}
                    className={cn(
                      "rounded-md border px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer",
                      filter === "overridden"
                        ? "border-[var(--geist-amber)] bg-[var(--geist-amber)]/15 text-[var(--geist-amber)]"
                        : "border-[var(--border-hairline)] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                    )}
                  >
                    {t("lora.calibration.filterOverridden")} ({counts.overridden})
                  </button>
                ) : null}
                {counts.skipped > 0 ? (
                  <button
                    type="button"
                    onClick={() => setFilter("skipped")}
                    className={cn(
                      "rounded-md border px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer",
                      filter === "skipped"
                        ? "border-[var(--geist-amber)] bg-[var(--geist-amber)]/15 text-[var(--geist-amber)]"
                        : "border-[var(--border-hairline)] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                    )}
                  >
                    {t("lora.calibration.filterSkipped")} ({counts.skipped})
                  </button>
                ) : null}
              </div>
            </CardHeader>

            <CardContent className="pt-0">
              {visibleEntries.length === 0 ? (
                <div className="py-10 text-center text-xs text-[var(--fg-muted)]">
                  {t("lora.calibration.emptyFilter")}
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6">
                  {visibleEntries.map((entry) => {
                    const loraItem = itemBySha.get(entry.sha256);
                    const loraCheck = loraItem ? nsfwCheckForAsset(loraItem.sha256) : undefined;
                    const loraUrl = loraItem?.thumbUrl ?? loraItem?.mediaUrl;
                    const explicit = isExplicitRating(loraItem?.rating);
                    const autoLabel = entry.autoRegime ? (labelById.get(entry.autoRegime) ?? entry.autoRegime) : "";
                    const selectVal = entry.overridden && entry.effectiveRegime ? entry.effectiveRegime : "auto";
                    return (
                      <div
                        key={entry.sha256}
                        className="flex flex-col overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)]"
                      >
                        <div className="relative aspect-[3/4] w-full overflow-hidden bg-[var(--bg-surface)]">
                          {loraUrl ? (
                            <SafeImage
                              src={resolveBackendUrl(loraUrl)}
                              nsfwKey={loraCheck?.id}
                              check={loraCheck}
                              explicitHint={explicit}
                              allowReveal
                              loading="lazy"
                              alt={entry.relPath}
                              className="h-full w-full object-cover"
                            />
                          ) : null}
                        </div>

                        <div className="flex flex-1 flex-col gap-1.5 p-2">
                          <div className="flex items-center gap-1 min-w-0">
                            <span title={entry.relPath} className="truncate text-[11px] font-medium text-[var(--fg-primary)]">
                              {entry.relPath}
                            </span>
                            {entry.overridden ? (
                              <Badge variant="blue" className="ml-auto shrink-0">
                                {t("lora.gallery.manualBadge")}
                              </Badge>
                            ) : entry.skipped ? (
                              <Badge variant="amber" className="ml-auto shrink-0">
                                {t("lora.calibration.skipBadge")}
                              </Badge>
                            ) : null}
                          </div>

                          <div title={entry.reason} className="truncate text-[10px] text-[var(--fg-muted)]">
                            {entry.skipped ? t("lora.calibration.skipLowSkin") : entry.reason}
                          </div>

                          {!entry.skipped ? (
                            <div className="mt-auto pt-0.5">
                              <Select
                                disabled={busy}
                                value={selectVal}
                                onValueChange={(nextVal) =>
                                  void onOverrideItem(entry.sha256, entry.relPath, nextVal === "auto" ? null : nextVal)
                                }
                              >
                                <SelectTrigger className="h-7 px-2 text-[11px]">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="auto">
                                    {t("lora.calibration.autoOption", { label: autoLabel })}
                                  </SelectItem>
                                  {availableRegimes.map((reg) => (
                                    <SelectItem key={reg.id} value={reg.id}>
                                      {reg.label}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
