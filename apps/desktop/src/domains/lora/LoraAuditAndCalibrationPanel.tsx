import { useMemo, useState } from "react";
import { AlertTriangle, BarChart3, EyeOff, Palette, RotateCcw, Save, Tags } from "lucide-react";
import type {
  ColorCalibrationReport,
  DatasetAuditReport,
  LoraProjectItemView,
} from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import { useOpQuery } from "../../infra/query";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  SegmentedControl,
} from "../../ui";
import { itemDisplayCaption, splitCaptionTags } from "./loraTypes";

export interface LoraAuditPanelProps {
  readonly audit: DatasetAuditReport | null;
  readonly items: readonly LoraProjectItemView[];
  readonly targetSteps: number;
  readonly busy: boolean;
  readonly onRunAudit: () => Promise<void>;
  readonly onExcludeFindingSha: (sha256: string) => Promise<void>;
}

export function LoraAuditPanel({
  audit,
  items,
  targetSteps,
  busy,
  onRunAudit,
  onExcludeFindingSha,
}: LoraAuditPanelProps) {
  const { t } = useI18n();
  const [tagSearch, setTagSearch] = useState("");
  const [tagView, setTagView] = useState<"freq" | "grouped">("freq");

  const clientTagStats = useMemo(() => {
    const counts = new Map<string, number>();
    let activeTotal = 0;
    let totalTokens = 0;
    for (const item of items) {
      if (item.excluded) continue;
      activeTotal += 1;
      const tags = splitCaptionTags(itemDisplayCaption(item));
      totalTokens += tags.length;
      for (const tg of tags) counts.set(tg, (counts.get(tg) ?? 0) + 1);
    }
    if (audit) {
      for (const row of audit.topTags) {
        const approx =
          row.score > 1
            ? Math.round(row.score)
            : Math.max(1, Math.round(row.score * Math.max(1, audit.activeItems)));
        if (!counts.has(row.tag)) counts.set(row.tag, approx);
      }
    }
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    return {
      unique: sorted.length,
      avg: activeTotal > 0 ? (totalTokens / activeTotal).toFixed(1) : "0",
      rows: sorted,
    };
  }, [audit, items]);

  const dictLookup = useOpQuery(
    "dictionary.lookup",
    { tags: clientTagStats.rows.slice(0, 120).map(([tg]) => tg) },
    { enabled: clientTagStats.rows.length > 0 },
  );

  const filteredStatRows = useMemo(() => {
    const q = tagSearch.trim().toLowerCase();
    if (!q) return clientTagStats.rows.slice(0, 60);
    return clientTagStats.rows
      .filter(([tg]) => {
        const zh = dictLookup.data?.entries?.[tg]?.zh ?? "";
        return tg.toLowerCase().includes(q) || zh.toLowerCase().includes(q);
      })
      .slice(0, 60);
  }, [clientTagStats.rows, dictLookup.data?.entries, tagSearch]);

  const bucketEntries = audit ? Object.entries(audit.bucketCounts) : [];
  const maxBucket = Math.max(1, ...bucketEntries.map(([, c]) => c));

  const goldResCount = items.filter(
    (i) => !i.excluded && Math.min(i.width, i.height) >= 1024,
  ).length;
  const lowResCount = items.filter(
    (i) => !i.excluded && Math.max(i.width, i.height) > 0 && Math.min(i.width, i.height) < 768,
  ).length;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]">
          <BarChart3 className="h-4 w-4 text-[var(--geist-blue)]" />
          <span>{t("lora.audit.hint")}</span>
        </div>
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void onRunAudit()}>
          <BarChart3 className="h-3.5 w-3.5" />
          <span>{t("lora.auditRunBtn")}</span>
        </Button>
      </div>

      {audit ? (
        <>
          <div className="lora-kpi-grid">
            <div className="lora-kpi-box">
              <span className="text-[11px] text-[var(--fg-muted)]">
                {t("lora.audit.kpiActive")}
              </span>
              <strong className="font-mono text-lg">{audit.activeItems}</strong>
            </div>
            <div className="lora-kpi-box">
              <span className="text-[11px] text-[var(--fg-muted)]">
                {t("lora.audit.kpiTarget")}
              </span>
              <strong className="font-mono text-lg">{targetSteps}</strong>
            </div>
            <div className="lora-kpi-box">
              <span className="text-[11px] text-[var(--fg-muted)]">{t("lora.audit.kpiGold")}</span>
              <strong className="font-mono text-lg text-[var(--geist-green)]">
                {goldResCount}
              </strong>
            </div>
            <div className="lora-kpi-box">
              <span className="text-[11px] text-[var(--fg-muted)]">
                {t("lora.audit.kpiLowRes")}
              </span>
              <strong className="font-mono text-lg text-[var(--geist-amber)]">{lowResCount}</strong>
            </div>
            <div className="lora-kpi-box">
              <span className="text-[11px] text-[var(--fg-muted)]">
                {t("lora.gallery.masked")} / {t("lora.gallery.excluded")}
              </span>
              <strong className="font-mono text-lg">
                {audit.maskedItems} / {audit.excludedItems}
              </strong>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-xs">{t("lora.audit.bucketsTitle")}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-xs">
                {bucketEntries.length === 0 ? (
                  <p className="text-[var(--fg-muted)]">{t("lora.audit.noBuckets")}</p>
                ) : (
                  bucketEntries.map(([bucket, count]) => (
                    <div key={bucket} className="space-y-1">
                      <div className="flex justify-between font-mono text-[11px]">
                        <span>{bucket}</span>
                        <span>{count}</span>
                      </div>
                      <div className="lora-bar-track">
                        <div
                          className="lora-bar-track__fill"
                          style={{ width: `${Math.round((count / maxBucket) * 100)}%` }}
                        />
                      </div>
                    </div>
                  ))
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <CardTitle className="flex items-center gap-1.5 text-xs">
                    <Tags className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
                    <span>{t("lora.audit.tagStatsTitle")}</span>
                    <Badge variant="outline">
                      {t("lora.audit.tagStatsUnique", { count: clientTagStats.unique })}
                    </Badge>
                    <Badge variant="outline">
                      {t("lora.audit.tagStatsAvg", { avg: clientTagStats.avg })}
                    </Badge>
                  </CardTitle>
                  <SegmentedControl<"freq" | "grouped">
                    size="sm"
                    value={tagView}
                    onValueChange={setTagView}
                    aria-label={t("lora.audit.tagStatsTitle")}
                    options={[
                      { value: "freq", label: t("lora.audit.tagStatsViewFreq") },
                      { value: "grouped", label: t("lora.audit.tagStatsViewGrouped") },
                    ]}
                  />
                </div>
              </CardHeader>
              <CardContent className="space-y-2 text-xs">
                <Input
                  value={tagSearch}
                  onChange={(e) => setTagSearch(e.currentTarget.value)}
                  placeholder={t("lora.audit.tagStatsSearch")}
                  aria-label={t("lora.audit.tagStatsSearch")}
                />
                {filteredStatRows.length === 0 ? (
                  <p className="text-[var(--fg-muted)]">{t("lora.audit.noTagData")}</p>
                ) : (
                  <div className="flex max-h-48 flex-wrap gap-1.5 overflow-y-auto">
                    {filteredStatRows.map(([tg, cnt]) => {
                      const entry = dictLookup.data?.entries?.[tg];
                      return (
                        <Badge
                          key={tg}
                          variant={
                            tagView === "grouped" && entry?.category === 4 ? "blue" : "outline"
                          }
                        >
                          <span className="font-mono">
                            {tg}
                            {entry?.zh ? ` (${entry.zh})` : ""} · {cnt}
                          </span>
                        </Badge>
                      );
                    })}
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-xs">{t("lora.auditFindings")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-1.5 text-xs">
              {audit.findings.length === 0 ? (
                <p className="text-[var(--fg-muted)]">{t("lora.audit.empty")}</p>
              ) : (
                audit.findings.map((finding, idx) => (
                  <div
                    key={`${finding.code}-${finding.sha256 ?? idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2.5 py-1.5"
                  >
                    <div className="flex items-center gap-2">
                      <AlertTriangle className="h-3.5 w-3.5 text-[var(--geist-amber)]" />
                      <Badge variant={finding.severity === "error" ? "red" : "amber"}>
                        {finding.code}
                      </Badge>
                      <span className="font-mono text-[11px]">
                        {finding.sha256 ? finding.sha256.slice(0, 12) : ""}
                      </span>
                    </div>
                    {finding.sha256 ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void onExcludeFindingSha(finding.sha256!)}
                      >
                        <EyeOff className="h-3 w-3" />
                        <span>{t("lora.auditExclude")}</span>
                      </Button>
                    ) : null}
                  </div>
                ))
              )}
            </CardContent>
          </Card>
        </>
      ) : null}
    </div>
  );
}

export interface LoraCalibrationPanelProps {
  readonly calibration: ColorCalibrationReport | null;
  readonly busy: boolean;
  readonly onRunCalibrate: () => Promise<void>;
  readonly onSaveOverride: (override: Record<string, unknown>) => Promise<void>;
}

export function LoraCalibrationPanel({
  calibration,
  busy,
  onRunCalibrate,
  onSaveOverride,
}: LoraCalibrationPanelProps) {
  const { t } = useI18n();
  const [policyByRegime, setPolicyByRegime] = useState<Record<string, "keep" | "neutralize">>({});
  const [customPair, setCustomPair] = useState({ key: "targetRegime", val: "daylight" });

  const regimeEntries = calibration ? Object.entries(calibration.regimeCounts) : [];
  const totalRegime = Math.max(
    1,
    regimeEntries.reduce((acc, [, c]) => acc + c, 0),
  );

  const aPosPct = calibration ? Math.min(95, Math.max(5, 50 + (calibration.meanA / 25) * 45)) : 50;
  const bPosPct = calibration ? Math.min(95, Math.max(5, 50 + (calibration.meanB / 25) * 45)) : 50;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]">
          <Palette className="h-4 w-4 text-[var(--geist-blue)]" />
          <span>{t("lora.calibDrift")}</span>
        </div>
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void onRunCalibrate()}>
          <Palette className="h-3.5 w-3.5" />
          <span>{t("lora.calibRunBtn")}</span>
        </Button>
      </div>

      {calibration ? (
        <>
          <div className="lora-kpi-grid">
            <div className="lora-kpi-box">
              <span className="text-[11px] text-[var(--fg-muted)]">CIE L*</span>
              <strong className="font-mono text-lg">{calibration.meanL.toFixed(2)}</strong>
            </div>
            <div className="lora-kpi-box">
              <span className="text-[11px] text-[var(--fg-muted)]">CIE a* (G ↔ M)</span>
              <strong className="font-mono text-lg">{calibration.meanA.toFixed(2)}</strong>
              <div className="lora-drift-track mt-1">
                <span className="lora-drift-track__center" />
                <span className="lora-drift-track__marker" style={{ left: `${aPosPct}%` }} />
              </div>
            </div>
            <div className="lora-kpi-box">
              <span className="text-[11px] text-[var(--fg-muted)]">CIE b* (B ↔ Y)</span>
              <strong className="font-mono text-lg">{calibration.meanB.toFixed(2)}</strong>
              <div className="lora-drift-track mt-1">
                <span className="lora-drift-track__center" />
                <span className="lora-drift-track__marker" style={{ left: `${bPosPct}%` }} />
              </div>
            </div>
          </div>

          <Card>
            <CardHeader className="pb-2">
              <div className="flex items-center justify-between gap-2">
                <CardTitle className="text-xs">{t("lora.calibRegimes")}</CardTitle>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    setPolicyByRegime({});
                    void onSaveOverride({});
                  }}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>{t("lora.calibration.resetOverrides")}</span>
                </Button>
              </div>
            </CardHeader>
            <CardContent className="space-y-2.5 text-xs">
              {regimeEntries.length === 0 ? (
                <p className="text-[var(--fg-muted)]">{t("lora.calibration.empty")}</p>
              ) : (
                regimeEntries.map(([regime, count]) => {
                  const pct = Math.round((count / totalRegime) * 100);
                  const currentPolicy =
                    policyByRegime[regime] ??
                    (calibration.override?.[regime] === "neutralize" ? "neutralize" : "keep");
                  return (
                    <div
                      key={regime}
                      className="space-y-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono font-semibold">
                          {regime} · {count} ({pct}%)
                        </span>
                        <SegmentedControl<"keep" | "neutralize">
                          size="sm"
                          value={currentPolicy}
                          onValueChange={(next) => {
                            const updated = { ...policyByRegime, [regime]: next };
                            setPolicyByRegime(updated);
                            void onSaveOverride({ ...(calibration.override ?? {}), ...updated });
                          }}
                          aria-label={t("lora.calibOverrideTitle")}
                          options={[
                            { value: "keep", label: t("lora.calibKeep") },
                            { value: "neutralize", label: t("lora.calibNeutralize") },
                          ]}
                        />
                      </div>
                      <div className="lora-bar-track">
                        <div className="lora-bar-track__fill" style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  );
                })
              )}
            </CardContent>
          </Card>
        </>
      ) : null}

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-xs">{t("lora.calibOverrideTitle")}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center gap-2 text-xs">
          <Input
            value={customPair.key}
            onChange={(e) => {
              const key = e.currentTarget.value;
              setCustomPair((prev) => ({ ...prev, key }));
            }}
            placeholder="targetRegime"
            aria-label={t("lora.calibOverrideTitle")}
            className="w-44 font-mono"
          />
          <Input
            value={customPair.val}
            onChange={(e) => {
              const val = e.currentTarget.value;
              setCustomPair((prev) => ({ ...prev, val }));
            }}
            placeholder="daylight"
            aria-label={t("lora.calibApply")}
            className="w-44 font-mono"
          />
          <Button
            size="sm"
            variant="secondary"
            disabled={busy || !customPair.key.trim() || !customPair.val.trim()}
            onClick={() =>
              void onSaveOverride({
                ...(calibration?.override ?? {}),
                ...policyByRegime,
                [customPair.key.trim()]: customPair.val.trim(),
              })
            }
          >
            <Save className="h-3.5 w-3.5" />
            <span>{t("lora.calibApply")}</span>
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
