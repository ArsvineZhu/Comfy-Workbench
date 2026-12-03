import { useMemo } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { AlertTriangle, Ban, CheckCircle2, FileText, Layers } from "lucide-react";
import { resolveBackendUrl } from "@/api/client";
import type { LoraAuditData, LoraItem } from "@/api/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useTagTranslations } from "@/hooks/useTagTranslations";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

interface LoraAuditDashboardProps {
  auditData: LoraAuditData | null;
  auditReport: string | null;
  items: LoraItem[];
  onToggleExclude: (relPath: string, excluded: boolean) => void;
}

export function LoraAuditDashboard({
  auditData,
  auditReport,
  items,
  onToggleExclude,
}: LoraAuditDashboardProps) {
  const { t } = useI18n();

  if (!auditData && !auditReport) {
    return (
      <Card>
        <CardContent className="py-8 text-center text-xs text-[var(--fg-muted)]">
          {t("lora.audit.empty")}
        </CardContent>
      </Card>
    );
  }

  const itemBySha = new Map(items.map((item) => [item.sha256, item]));

  return (
    <Tabs defaultValue={auditData ? "structured" : "markdown"}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-[var(--fg-primary)]">{t("lora.audit.sectionTitle")}</span>
        <TabsList>
          {auditData ? <TabsTrigger value="structured">{t("lora.audit.tabStructured")}</TabsTrigger> : null}
          {auditReport ? <TabsTrigger value="markdown">{t("lora.audit.tabMarkdown")}</TabsTrigger> : null}
        </TabsList>
      </div>

      {auditData ? (
        <TabsContent value="structured" className="space-y-3">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <KpiCard
              label={t("lora.audit.kpiActive")}
              value={auditData.summary.activeCount}
              target={t("lora.audit.kpiTarget", { target: "100-150" })}
            />
            <KpiCard
              label={t("lora.audit.kpiGold")}
              value={auditData.summary.goldResCount}
              tone={auditData.summary.goldResCount > 0 ? "green" : "default"}
            />
            <KpiCard
              label={t("lora.audit.kpiLowRes")}
              value={auditData.summary.lowResCount + auditData.summary.corruptCount}
              tone={auditData.summary.lowResCount + auditData.summary.corruptCount > 0 ? "amber" : "green"}
            />
            <KpiCard
              label={t("lora.audit.kpiDup")}
              value={auditData.summary.duplicateClusterCount}
              tone={auditData.summary.duplicateClusterCount > 0 ? "amber" : "green"}
            />
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            <Card>
              <CardHeader className="py-2.5">
                <CardTitle>{t("lora.audit.resTitle")}</CardTitle>
                <Badge variant="outline">
                  {t("lora.audit.resThreshold", { px: auditData.summary.minShortSideWarn })}
                </Badge>
              </CardHeader>
              <CardContent className="space-y-2 text-xs">
                <BarRow label={t("lora.audit.resGold")} count={auditData.summary.goldResCount} total={auditData.summary.activeCount} tone="green" />
                <BarRow label={t("lora.audit.resMid")} count={auditData.summary.mediumResCount} total={auditData.summary.activeCount} tone="blue" />
                <BarRow label={t("lora.audit.resLow")} count={auditData.summary.lowResCount} total={auditData.summary.activeCount} tone="amber" />
                <BarRow
                  label={t("lora.audit.resDownscale", { px: auditData.summary.maxLongSide })}
                  count={auditData.summary.downscaleCount}
                  total={auditData.summary.activeCount}
                  tone="default"
                />
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="py-2.5">
                <CardTitle>{t("lora.audit.folderTitle")}</CardTitle>
                <Badge variant="outline">
                  {t("lora.audit.folderLimit", { pct: auditData.summary.charQuotaWarnPct })}
                </Badge>
              </CardHeader>
              <CardContent className="space-y-2 text-xs">
                {auditData.folders.length === 0 ? (
                  <div className="text-[var(--fg-muted)]">{t("lora.audit.folderEmpty")}</div>
                ) : (
                  auditData.folders.slice(0, 6).map((folder) => (
                    <div key={folder.folder} className="space-y-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="truncate font-medium text-[var(--fg-primary)]">{folder.folder}</span>
                        <span className={cn("tabular-mono", folder.warn ? "text-[var(--geist-amber)]" : "text-[var(--fg-secondary)]")}>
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
                  ))
                )}
              </CardContent>
            </Card>
          </div>

          {auditData.duplicateClusters.length > 0 ? (
            <Card>
              <CardHeader className="py-2.5">
                <div className="flex items-center gap-2">
                  <Layers className="h-3.5 w-3.5 text-[var(--geist-amber)]" />
                  <CardTitle>{t("lora.audit.dupTitle")}</CardTitle>
                </div>
                <Badge variant="amber">dHash &lt;= {auditData.summary.dhashMaxDistance}</Badge>
              </CardHeader>
              <CardContent className="space-y-3">
                {auditData.duplicateClusters.slice(0, 8).map((cluster) => (
                  <div
                    key={cluster.index}
                    className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5"
                  >
                    <div className="mb-2 text-[11px] font-medium text-[var(--fg-secondary)]">
                      {t("lora.audit.dupCluster", { index: cluster.index, count: cluster.members.length })}
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                      {cluster.members.map((member) => {
                        const loraItem = itemBySha.get(member.sha256);
                        const excluded = loraItem?.excluded ?? false;
                        return (
                          <div
                            key={member.relPath}
                            className="flex items-center gap-2 rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-1.5"
                          >
                            {loraItem ? (
                              <img
                                src={resolveBackendUrl(loraItem.imageUrl)}
                                alt={member.relPath}
                                className="h-11 w-11 rounded object-cover shrink-0 border border-[var(--border-hairline)]"
                              />
                            ) : null}
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-[11px] font-medium text-[var(--fg-primary)]">{member.relPath}</div>
                              <div className="tabular-mono text-[10px] text-[var(--fg-muted)]">
                                {member.width}x{member.height} d={member.minDistance}
                              </div>
                            </div>
                            <Button
                              size="sm"
                              variant={excluded ? "secondary" : "outline"}
                              onClick={() => onToggleExclude(member.relPath, !excluded)}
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

          <div className="grid gap-3 md:grid-cols-3">
            <BucketCard buckets={auditData.buckets} />
            <TopTagsCard title={t("lora.audit.topChars")} items={auditData.characters} warnPct={auditData.summary.charQuotaWarnPct} />
            <TopTagsCard title={t("lora.audit.topLighting")} items={auditData.lighting} />
          </div>

          {auditData.lowResFiles.length > 0 || auditData.corruptFiles.length > 0 ? (
            <Card>
              <CardHeader className="py-2.5">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-3.5 w-3.5 text-[var(--geist-amber)]" />
                  <CardTitle>{t("lora.audit.reviewTitle")}</CardTitle>
                </div>
              </CardHeader>
              <CardContent className="space-y-1.5">
                {auditData.lowResFiles.slice(0, 10).map((f) => (
                  <div key={f.relPath} className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="truncate text-[var(--fg-primary)]">{f.relPath}</span>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="tabular-mono text-[var(--fg-muted)]">{f.width}x{f.height}</span>
                      <Button size="sm" variant="outline" onClick={() => onToggleExclude(f.relPath, true)}>
                        {t("lora.gallery.exclude")}
                      </Button>
                    </div>
                  </div>
                ))}
                {auditData.corruptFiles.slice(0, 10).map((f) => (
                  <div key={f.relPath} className="flex items-center justify-between gap-2 text-[11px] text-[var(--geist-red)]">
                    <span className="truncate">{f.relPath}</span>
                    <span className="truncate max-w-[200px]">{f.error}</span>
                  </div>
                ))}
              </CardContent>
            </Card>
          ) : null}
        </TabsContent>
      ) : null}

      {auditReport ? (
        <TabsContent value="markdown">
          <Card>
            <CardHeader className="py-2.5 border-b border-[var(--border-hairline)]">
              <div className="flex items-center gap-2">
                <FileText className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
                <CardTitle>{t("lora.audit.markdownTitle")}</CardTitle>
              </div>
            </CardHeader>
            <CardContent className="pt-3 max-h-[460px] overflow-y-auto geist-prose">
              <Markdown remarkPlugins={[remarkGfm]}>{auditReport}</Markdown>
            </CardContent>
          </Card>
        </TabsContent>
      ) : null}
    </Tabs>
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
    <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2.5">
      <div className="text-[11px] text-[var(--fg-muted)]">{label}</div>
      <div className="mt-1 flex items-baseline justify-between gap-2">
        <span
          className={cn(
            "tabular-mono text-lg font-semibold",
            tone === "green"
              ? "text-[var(--geist-green)]"
              : tone === "amber"
                ? "text-[var(--geist-amber)]"
                : "text-[var(--fg-primary)]",
          )}
        >
          {value}
        </span>
        {target ? <span className="tabular-mono text-[10px] text-[var(--fg-muted)]">{target}</span> : null}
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
      <div className="flex items-center justify-between text-[11px]">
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

function BucketCard({ buckets }: { buckets: LoraAuditData["buckets"] }) {
  const { t } = useI18n();
  return (
    <Card>
      <CardHeader className="py-2.5">
        <CardTitle>{t("lora.audit.bucketsTitle")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-1.5 text-[11px]">
        {buckets.length === 0 ? (
          <div className="text-[var(--fg-muted)]">{t("lora.audit.noBuckets")}</div>
        ) : (
          buckets.slice(0, 6).map((b) => (
            <div key={b.label} className="flex items-center justify-between">
              <span className="tabular-mono text-[var(--fg-primary)]">{b.label}</span>
              <span className="tabular-mono text-[var(--fg-secondary)]">
                {b.count} ({b.percent}%)
              </span>
            </div>
          ))
        )}
      </CardContent>
    </Card>
  );
}

function TopTagsCard({
  title,
  items,
  warnPct,
}: {
  title: string;
  items: Array<{ name: string; count: number; percent: number; warn?: boolean }>;
  warnPct?: number;
}) {
  const { t } = useI18n();
  const visibleItems = items.slice(0, 6);
  const tagNames = useMemo(() => visibleItems.map((entry) => entry.name), [items]);
  const getTagTranslation = useTagTranslations(tagNames);

  return (
    <Card>
      <CardHeader className="py-2.5">
        <CardTitle>{title}</CardTitle>
        {warnPct ? <Badge variant="outline">{t("lora.audit.overExposed", { pct: warnPct })}</Badge> : null}
      </CardHeader>
      <CardContent className="space-y-1.5 text-[11px]">
        {visibleItems.length === 0 ? (
          <div className="text-[var(--fg-muted)]">{t("lora.audit.noTagData")}</div>
        ) : (
          visibleItems.map((entry) => {
            const tr = getTagTranslation(entry.name);
            return (
              <div key={entry.name} className="flex items-center justify-between gap-2">
                <span className="font-tag truncate text-[var(--fg-primary)]">
                  {entry.name}
                  {tr?.chinese ? <span className="ml-1.5 text-[var(--fg-secondary)]">{tr.chinese}</span> : null}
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
