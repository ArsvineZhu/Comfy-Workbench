import { useMemo } from "react";
import { AlertTriangle, Ban, CheckCircle2, Layers } from "lucide-react";
import { resolveBackendUrl } from "@/api/http";
import type { DatasetAuditReport, LoraProjectItemDto } from "@comfy-workbench/protocol";
import { LoraAuditTagStatsCard } from "@/components/LoraAuditTagStatsCard";
import { SafeImage } from "@/components/SafeImage";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useTagTranslations } from "@/hooks/useTagTranslations";
import { useI18n } from "@/i18n";
import { nsfwCheckForAsset } from "@/lib/nsfw";
import { isExplicitRating } from "@/lib/tagGroups";
import { cn } from "@/lib/utils";

interface LoraAuditDashboardProps {
  auditData: DatasetAuditReport | null;
  items: LoraProjectItemDto[];
  onToggleExclude: (sha256: string, excluded: boolean, label?: string) => void;
}

export function LoraAuditDashboard({
  auditData,
  items,
  onToggleExclude,
}: LoraAuditDashboardProps) {
  const { t } = useI18n();

  if (!auditData) {
    return (
      <Card>
        <CardContent className="py-10 text-center text-xs text-[var(--fg-muted)]">
          {t("lora.audit.empty")}
        </CardContent>
      </Card>
    );
  }

  const { summary } = auditData;
  const itemBySha = new Map(items.map((item) => [item.sha256, item]));
  const missingLightCount = Math.max(0, summary.taggedCount - summary.lightingCoveredCount);
  const folderColsClass =
    auditData.folders.length > 4
      ? "grid gap-x-6 gap-y-2.5 sm:grid-cols-2 lg:grid-cols-3"
      : "grid gap-x-6 gap-y-2.5 sm:grid-cols-2";

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="text-sm font-semibold text-[var(--fg-primary)]">
          {t("lora.audit.sectionTitle")}
        </span>
        <span className="text-xs tabular-mono text-[var(--fg-muted)]">
          {t("lora.audit.metaSummary", {
            raw: summary.totalRaw,
            excluded: summary.excludedCount,
            tagged: summary.taggedCount,
            active: summary.activeCount,
          })}
        </span>
        {summary.untaggedCount > 0 ? (
          <Badge variant="amber" className="tabular-mono">
            {t("lora.audit.untaggedBadge", { count: summary.untaggedCount })}
          </Badge>
        ) : null}
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiCard
          label={t("lora.audit.kpiActive")}
          value={summary.activeCount}
          target={t("lora.audit.kpiTarget", { target: "100-150" })}
        />
        <KpiCard
          label={t("lora.audit.kpiGold")}
          value={summary.goldResCount}
          tone={summary.goldResCount > 0 ? "green" : "default"}
        />
        <KpiCard
          label={t("lora.audit.kpiLowRes")}
          value={summary.lowResCount + summary.corruptCount}
          tone={summary.lowResCount + summary.corruptCount > 0 ? "amber" : "green"}
        />
        <KpiCard
          label={t("lora.audit.kpiDup")}
          value={summary.duplicateClusterCount}
          tone={summary.duplicateClusterCount > 0 ? "amber" : "green"}
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader className="py-3">
            <CardTitle>{t("lora.audit.resTitle")}</CardTitle>
            <Badge variant="outline">
              {t("lora.audit.resThreshold", { px: summary.minShortSideWarn })}
            </Badge>
          </CardHeader>
          <CardContent className="space-y-2.5 text-xs">
            <BarRow label={t("lora.audit.resGold")} count={summary.goldResCount} total={summary.activeCount} tone="green" />
            <BarRow label={t("lora.audit.resMid")} count={summary.mediumResCount} total={summary.activeCount} tone="blue" />
            <BarRow label={t("lora.audit.resLow")} count={summary.lowResCount} total={summary.activeCount} tone="amber" />
            <BarRow
              label={t("lora.audit.resDownscale", { px: summary.maxLongSide })}
              count={summary.downscaleCount}
              total={summary.activeCount}
              tone="default"
            />
          </CardContent>
        </Card>

        <BucketCard buckets={auditData.buckets} total={summary.activeCount} />
      </div>

      <Card>
        <CardHeader className="py-3">
          <CardTitle>{t("lora.audit.folderTitle")}</CardTitle>
          <Badge variant="outline">
            {t("lora.audit.folderLimit", { pct: summary.charQuotaWarnPct })}
          </Badge>
        </CardHeader>
        <CardContent className="text-xs">
          {auditData.folders.length === 0 ? (
            <div className="text-[var(--fg-muted)]">{t("lora.audit.folderEmpty")}</div>
          ) : (
            <div className={folderColsClass}>
              {auditData.folders.map((folder) => (
                <div key={folder.folder} className="space-y-1">
                  <div className="flex items-start justify-between gap-2 text-xs">
                    <span className="break-all font-medium text-[var(--fg-primary)]">{folder.folder}</span>
                    <span className={cn("tabular-mono shrink-0", folder.warn ? "text-[var(--geist-amber)]" : "text-[var(--fg-secondary)]")}>
                      {folder.count} ({folder.percent}%)
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                    <div
                      className={cn("h-full rounded-full", folder.warn ? "bg-[var(--geist-amber)]" : "bg-[var(--geist-blue)]")}
                      style={{ width: `${Math.min(100, folder.percent)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {auditData.duplicateClusters.length > 0 ? (
        <Card>
          <CardHeader className="py-3">
            <div className="flex items-center gap-2">
              <Layers className="h-3.5 w-3.5 text-[var(--geist-amber)]" />
              <CardTitle>{t("lora.audit.dupTitle")}</CardTitle>
            </div>
            <Badge variant="amber">dHash &lt;= {summary.dhashMaxDistance}</Badge>
          </CardHeader>
          <CardContent className="space-y-3">
            {auditData.duplicateClusters.map((cluster) => (
              <div
                key={cluster.index}
                className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-3"
              >
                <div className="mb-2 text-xs font-medium text-[var(--fg-secondary)]">
                  {t("lora.audit.dupCluster", { index: cluster.index, count: cluster.members.length })}
                </div>
                <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                  {cluster.members.map((member) => {
                    const loraItem = itemBySha.get(member.sha256);
                    const loraCheck = loraItem ? nsfwCheckForAsset(loraItem.sha256) : undefined;
                    const loraUrl = loraItem?.thumbUrl ?? loraItem?.mediaUrl;
                    const excluded = loraItem?.excluded ?? false;
                    return (
                      <div
                        key={member.sha256}
                        className="flex items-center gap-2.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2"
                      >
                        {loraUrl && loraItem ? (
                          <div className="h-12 w-12 shrink-0 overflow-hidden rounded border border-[var(--border-hairline)]">
                            <SafeImage
                              src={resolveBackendUrl(loraUrl)}
                              nsfwKey={loraCheck?.id}
                              check={loraCheck}
                              explicitHint={isExplicitRating(loraItem.rating)}
                              showBadge={false}
                              loading="lazy"
                              alt={member.relPath}
                              className="h-full w-full object-cover"
                            />
                          </div>
                        ) : null}
                        <div className="min-w-0 flex-1">
                          <div className="break-all text-xs font-medium text-[var(--fg-primary)]">{member.relPath}</div>
                          <div className="tabular-mono text-[11px] text-[var(--fg-muted)]">
                            {member.width}x{member.height} d={member.minDistance}
                          </div>
                        </div>
                        <Button
                          size="sm"
                          variant={excluded ? "secondary" : "outline"}
                          onClick={() => onToggleExclude(member.sha256, !excluded, member.relPath)}
                        >
                          {excluded ? (
                            <>
                              <CheckCircle2 className="h-3 w-3 text-[var(--geist-green)]" />
                              {t("lora.gallery.restore")}
                            </>
                          ) : (
                            <>
                              <Ban className="h-3 w-3 text-[var(--geist-amber)]" />
                              {t("lora.gallery.exclude")}
                            </>
                          )}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}

      <LoraAuditTagStatsCard auditData={auditData} items={items} />

      <TopTagsCard
        title={t("lora.audit.topChars")}
        items={auditData.characters}
        twoColumns
        badge={
          summary.charQuotaWarnPct ? (
            <Badge variant="outline">{t("lora.audit.overExposed", { pct: summary.charQuotaWarnPct })}</Badge>
          ) : null
        }
      />

      <div className={auditData.styles.length > 0 ? "grid gap-4 lg:grid-cols-2" : undefined}>
        <TopTagsCard
          title={t("lora.audit.topLighting")}
          items={auditData.lighting}
          twoColumns={auditData.styles.length === 0}
          badge={
            summary.taggedCount > 0 ? (
              <Badge variant="outline">
                {t("lora.audit.lightingCoverage", {
                  covered: summary.lightingCoveredCount,
                  total: summary.taggedCount,
                })}
              </Badge>
            ) : null
          }
        />

        {auditData.styles.length > 0 ? (
          <TopTagsCard
            title={t("lora.audit.stylesTitle")}
            items={auditData.styles}
            badge={<Badge variant="outline">{t("lora.audit.stylesNote")}</Badge>}
          />
        ) : null}
      </div>

      {missingLightCount > 0 ? (
        <Card>
          <CardHeader className="py-3">
            <CardTitle>{t("lora.audit.noLightingTitle")}</CardTitle>
            <Badge variant="outline" className="tabular-mono">
              {missingLightCount}
            </Badge>
          </CardHeader>
          <CardContent className="space-y-2.5 text-xs">
            <div className="text-[var(--fg-muted)]">
              {t("lora.audit.noLightingHint", { count: missingLightCount })}
            </div>
            {auditData.noLightingFiles.length > 0 ? (
              <div className="grid gap-x-4 gap-y-1.5 sm:grid-cols-2 lg:grid-cols-3">
                {auditData.noLightingFiles.map((relPath) => (
                  <div key={relPath} className="break-all font-mono text-[var(--fg-secondary)]">
                    {relPath}
                  </div>
                ))}
              </div>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      {auditData.tagOutliers.length > 0 ? (
        <Card>
          <CardHeader className="py-3">
            <CardTitle>{t("lora.audit.tagOutliersTitle")}</CardTitle>
            <Badge variant="amber">{t("lora.audit.tagOutliersRange")}</Badge>
          </CardHeader>
          <CardContent className="grid gap-x-6 gap-y-1.5 md:grid-cols-2 text-xs">
            {auditData.tagOutliers.map((item) => (
              <div key={item.relPath} className="flex items-start justify-between gap-2">
                <span className="break-all font-mono text-[var(--fg-primary)]">{item.relPath}</span>
                <span className="tabular-mono shrink-0 text-[var(--geist-amber)]">
                  {t("lora.audit.tagCountUnit", { count: item.count })}
                </span>
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}

      {auditData.lowResFiles.length > 0 || auditData.corruptFiles.length > 0 ? (
        <Card>
          <CardHeader className="py-3">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-3.5 w-3.5 text-[var(--geist-amber)]" />
              <CardTitle>{t("lora.audit.reviewTitle")}</CardTitle>
            </div>
          </CardHeader>
          <CardContent className="space-y-2 text-xs">
            {auditData.lowResFiles.map((f) => (
              <div key={f.sha256} className="flex items-start justify-between gap-3">
                <span className="break-all text-[var(--fg-primary)]">{f.relPath}</span>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="tabular-mono text-[var(--fg-muted)]">{f.width}x{f.height}</span>
                  <Button size="sm" variant="outline" onClick={() => onToggleExclude(f.sha256, true, f.relPath)}>
                    {t("lora.gallery.exclude")}
                  </Button>
                </div>
              </div>
            ))}
            {auditData.corruptFiles.map((f) => (
              <div key={f.relPath} className="flex items-start justify-between gap-3 text-[var(--geist-red)]">
                <span className="break-all">{f.relPath}</span>
                <span className="break-words text-right">{f.error}</span>
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

function KpiCard({
  label,
  value,
  target,
  tone = "default",
}: {
  label: string;
  value: number;
  target?: string;
  tone?: "default" | "green" | "amber";
}) {
  return (
    <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-4 py-3">
      <div className="text-xs text-[var(--fg-muted)]">{label}</div>
      <div className="mt-1 flex items-baseline justify-between gap-2">
        <span
          className={cn(
            "tabular-mono text-xl font-semibold",
            tone === "green"
              ? "text-[var(--geist-green)]"
              : tone === "amber"
                ? "text-[var(--geist-amber)]"
                : "text-[var(--fg-primary)]",
          )}
        >
          {value}
        </span>
        {target ? <span className="tabular-mono text-[11px] text-[var(--fg-muted)]">{target}</span> : null}
      </div>
    </div>
  );
}

function BarRow({
  label,
  count,
  total,
  tone,
}: {
  label: string;
  count: number;
  total: number;
  tone: "green" | "blue" | "amber" | "default";
}) {
  const pct = total > 0 ? Math.round((count / total) * 100) : 0;
  const barClass =
    tone === "green"
      ? "bg-[var(--geist-green)]"
      : tone === "blue"
        ? "bg-[var(--geist-blue)]"
        : tone === "amber"
          ? "bg-[var(--geist-amber)]"
          : "bg-[var(--fg-muted)]";
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs">
        <span className="text-[var(--fg-secondary)]">{label}</span>
        <span className="tabular-mono text-[var(--fg-primary)]">
          {count} ({pct}%)
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-elevated)]">
        <div className={cn("h-full rounded-full", barClass)} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function BucketCard({ buckets, total }: { buckets: DatasetAuditReport["buckets"]; total: number }) {
  const { t } = useI18n();
  return (
    <Card>
      <CardHeader className="py-3">
        <CardTitle>{t("lora.audit.bucketsTitle")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2.5 text-xs">
        {buckets.length === 0 ? (
          <div className="text-[var(--fg-muted)]">{t("lora.audit.noBuckets")}</div>
        ) : (
          buckets.map((b) => (
            <BarRow key={b.label} label={b.label} count={b.count} total={total} tone="blue" />
          ))
        )}
      </CardContent>
    </Card>
  );
}

function TopTagsCard({
  title,
  items,
  badge,
  twoColumns = false,
}: {
  title: string;
  items: Array<{ name: string; count: number; percent: number; warn?: boolean }>;
  badge?: React.ReactNode;
  twoColumns?: boolean;
}) {
  const { t } = useI18n();
  const tagNames = useMemo(() => items.map((entry) => entry.name), [items]);
  const getTagTranslation = useTagTranslations(tagNames);

  return (
    <Card>
      <CardHeader className="py-3">
        <CardTitle>{title}</CardTitle>
        {badge}
      </CardHeader>
      <CardContent
        className={cn(
          "text-xs",
          twoColumns && items.length > 0 ? "grid gap-x-6 gap-y-2 md:grid-cols-2" : "space-y-2",
        )}
      >
        {items.length === 0 ? (
          <div className="text-[var(--fg-muted)]">{t("lora.audit.noTagData")}</div>
        ) : (
          items.map((entry) => {
            const tr = getTagTranslation(entry.name);
            return (
              <div key={entry.name} className="flex items-start justify-between gap-3">
                <span className={cn("font-tag break-words", tr?.isNsfw ? "text-[var(--tag-nsfw)]" : "text-[var(--fg-primary)]")}>
                  {entry.name}
                  {tr?.chinese ? (
                    <span className={cn("ml-1.5", tr?.isNsfw ? "opacity-80" : "text-[var(--fg-secondary)]")}>
                      {tr.chinese}
                    </span>
                  ) : null}
                </span>
                <span className={cn("tabular-mono shrink-0", entry.warn ? "text-[var(--geist-amber)]" : "text-[var(--fg-secondary)]")}>
                  {entry.count} ({entry.percent}%)
                </span>
              </div>
            );
          })
        )}
      </CardContent>
    </Card>
  );
}
