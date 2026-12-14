import { useState } from "react";
import type {
  ColorCalibrationReport,
  DatasetAuditReport,
} from "@comfy-workbench/protocol";
import { AlertTriangle, Ban, ClipboardCheck, Palette, Save } from "lucide-react";
import { useI18n } from "../../infra/i18n";
import { Badge, Button, Card, Input } from "../../ui";
import { tx } from "./loraTypes";

interface LoraAuditSectionProps {
  readonly audit: DatasetAuditReport | null;
  readonly busy: boolean;
  readonly onRunAudit: () => Promise<void>;
  readonly onExcludeSha: (sha256: string) => Promise<void>;
}

export function LoraAuditSection({
  audit,
  busy,
  onRunAudit,
  onExcludeSha,
}: LoraAuditSectionProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const bucketEntries = Object.entries(audit?.bucketCounts ?? {}).sort((a, b) => b[1] - a[1]);
  const maxBucket = Math.max(1, ...bucketEntries.map(([, c]) => c));

  return (
    <div className="space-y-4">
      <Card className="p-3.5 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-[var(--fg-secondary)]">{t("lora.audit.hint")}</span>
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void onRunAudit()}>
          <ClipboardCheck className="h-3.5 w-3.5" />
          <span>{t("lora.audit.generate")}</span>
        </Button>
      </Card>
      {audit ? (
        <>
          <div className="lora-kpi-grid">
            <div className="lora-kpi-box">
              <span className="text-[11px] text-[var(--fg-muted)]">
                {tx(locale, "有效训练样本", "Active Training Items")}
              </span>
              <strong className="font-mono text-lg">{audit.activeItems}</strong>
            </div>
            <div className="lora-kpi-box">
              <span className="text-[11px] text-[var(--fg-muted)]">
                {tx(locale, "RGBA 遮罩覆盖", "Masked Items")}
              </span>
              <strong className="font-mono text-lg">{audit.maskedItems}</strong>
            </div>
            <div className="lora-kpi-box">
              <span className="text-[11px] text-[var(--fg-muted)]">
                {tx(locale, "已排除样本", "Excluded Items")}
              </span>
              <strong className="font-mono text-lg">{audit.excludedItems}</strong>
            </div>
            <div className="lora-kpi-box">
              <span className="text-[11px] text-[var(--fg-muted)]">
                {tx(locale, "诊断项数量", "Audit Findings")}
              </span>
              <strong className="font-mono text-lg">{audit.findings.length}</strong>
            </div>
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            <Card className="p-3.5 space-y-2.5">
              <h3 className="text-xs font-semibold">
                {tx(locale, "SDXL 分辨率分桶分布 (Bucket Distribution)", "Resolution Bucket Distribution")}
              </h3>
              {bucketEntries.length === 0 ? (
                <p className="text-xs text-[var(--fg-muted)]">—</p>
              ) : (
                <div className="space-y-2 text-xs">
                  {bucketEntries.map(([bucket, count]) => (
                    <div key={bucket} className="space-y-1">
                      <div className="flex items-center justify-between font-mono text-[11px]">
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
                  ))}
                </div>
              )}
            </Card>
            <Card className="p-3.5 space-y-2.5">
              <h3 className="text-xs font-semibold">
                {tx(locale, "高频标注词频统计 (Top Tag Frequencies)", "Top Dataset Tag Frequencies")}
              </h3>
              <div className="flex flex-wrap gap-1.5">
                {audit.topTags.slice(0, 30).map((tag) => (
                  <span
                    key={`${tag.category}-${tag.tag}`}
                    className="inline-flex items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2 py-0.5 text-[11px]"
                  >
                    <span>{tag.tag}</span>
                    <span className="font-mono text-[10px] text-[var(--fg-muted)]">
                      {tag.score}
                    </span>
                  </span>
                ))}
              </div>
            </Card>
          </div>
          <Card className="p-3.5 space-y-2.5">
            <h3 className="text-xs font-semibold">
              {tx(locale, "数据集健康度诊断清单", "Dataset Health Findings")}
            </h3>
            {audit.findings.length === 0 ? (
              <p className="text-xs text-[var(--geist-green)]">
                {tx(locale, "未发现分辨率或标签异常。", "Zero dataset findings reported.")}
              </p>
            ) : (
              <div className="space-y-1.5 text-xs">
                {audit.findings.map((finding, idx) => (
                  <div
                    key={`${finding.code}-${finding.sha256 ?? idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2.5 py-1.5"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <AlertTriangle className="h-3.5 w-3.5 text-[var(--geist-amber)]" />
                      <Badge
                        variant={
                          finding.severity === "error"
                            ? "red"
                            : finding.severity === "warning"
                              ? "amber"
                              : "blue"
                        }
                      >
                        {finding.severity}
                      </Badge>
                      <code className="font-mono">{finding.code}</code>
                      {finding.sha256 ? (
                        <span className="font-mono text-[var(--fg-muted)]">
                          {finding.sha256.slice(0, 10)}
                        </span>
                      ) : null}
                      {finding.params ? (
                        <span className="font-mono text-[11px] text-[var(--fg-secondary)]">
                          {JSON.stringify(finding.params)}
                        </span>
                      ) : null}
                    </div>
                    {finding.sha256 ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => finding.sha256 && void onExcludeSha(finding.sha256)}
                      >
                        <Ban className="h-3 w-3" />
                        <span>{tx(locale, "一键排除", "Exclude")}</span>
                      </Button>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </Card>
        </>
      ) : null}
    </div>
  );
}
interface LoraCalibrationSectionProps {
  readonly calibration: ColorCalibrationReport | null;
  readonly persistedOverride: Record<string, unknown> | undefined;
  readonly busy: boolean;
  readonly onRunCalibrate: () => Promise<void>;
  readonly onSaveOverride: (override: Record<string, unknown>) => Promise<void>;
}
export function LoraCalibrationSection({
  calibration,
  persistedOverride,
  busy,
  onRunCalibrate,
  onSaveOverride,
}: LoraCalibrationSectionProps): React.JSX.Element {
  const { locale } = useI18n();
  const [regimeKey, setRegimeKey] = useState("targetRegime");
  const [regimeVal, setRegimeVal] = useState("daylight_neutral");
  const activeOverride = calibration?.override ?? persistedOverride;
  const regimes = Object.entries(calibration?.regimeCounts ?? {}).sort((a, b) => b[1] - a[1]);
  const maxRegime = Math.max(1, ...regimes.map(([, count]) => count));
  return (
    <div className="space-y-4">
      <Card className="p-3.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs">
          <Palette className="h-4 w-4 text-[var(--geist-blue)]" />
          <span>
            {tx(
              locale,
              "CIE Lab 色彩区间校准 (L* 明度 / a* 红绿 / b* 黄蓝分布与打光区间偏色检测)",
              "CIE Lab Color Regime Calibration (mean L*, a*, b* & lighting bias detection)",
            )}
          </span>
        </div>
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void onRunCalibrate()}>
          <Palette className="h-3.5 w-3.5" />
          <span>{tx(locale, "运行 CIE Lab 校准", "Run Lab Calibration")}</span>
        </Button>
      </Card>
      {calibration ? (
        <div className="lora-kpi-grid">
          <div className="lora-kpi-box">
            <span className="text-[11px] text-[var(--fg-muted)]">CIE Mean L* (Lightness)</span>
            <strong className="font-mono text-lg">{calibration.meanL.toFixed(2)}</strong>
          </div>
          <div className="lora-kpi-box">
            <span className="text-[11px] text-[var(--fg-muted)]">CIE Mean a* (Green–Red)</span>
            <strong className="font-mono text-lg">{calibration.meanA.toFixed(2)}</strong>
          </div>
          <div className="lora-kpi-box">
            <span className="text-[11px] text-[var(--fg-muted)]">CIE Mean b* (Blue–Yellow)</span>
            <strong className="font-mono text-lg">{calibration.meanB.toFixed(2)}</strong>
          </div>
        </div>
      ) : null}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="p-3.5 space-y-2.5">
          <h3 className="text-xs font-semibold">
            {tx(locale, "色彩光照区间统计 (Regime Counts)", "Color Lighting Regime Distribution")}
          </h3>
          {regimes.length === 0 ? (
            <p className="text-xs text-[var(--fg-muted)]">
              {tx(locale, "点击右上角执行校准以计算区间分布。", "Run calibration to compute Lab regimes.")}
            </p>
          ) : (
            <div className="space-y-2 text-xs">
              {regimes.map(([regime, count]) => (
                <div key={regime} className="space-y-1">
                  <div className="flex items-center justify-between font-mono text-[11px]">
                    <span>{regime}</span>
                    <span>{count}</span>
                  </div>
                  <div className="lora-bar-track">
                    <div
                      className="lora-bar-track__fill"
                      style={{ width: `${Math.round((count / maxRegime) * 100)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
        <Card className="p-3.5 space-y-2.5 text-xs">
          <h3 className="font-semibold">
            {tx(locale, "色彩校准覆盖参数 (lora.calibrationOverride)", "Calibration Regime Override")}
          </h3>
          <div className="flex items-center gap-2">
            <Input
              value={regimeKey}
              onChange={(e) => setRegimeKey(e.currentTarget.value)}
              placeholder="sha256 or targetRegime"
              aria-label="Calibration override key"
              className="font-mono"
            />
            <Input
              value={regimeVal}
              onChange={(e) => setRegimeVal(e.currentTarget.value)}
              placeholder="sunset / night / daylight"
              aria-label="Calibration override value"
              className="font-mono"
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || !regimeKey.trim()}
              onClick={() =>
                void onSaveOverride({
                  ...(activeOverride ?? {}),
                  [regimeKey.trim()]: regimeVal.trim(),
                })
              }
            >
              <Save className="h-3.5 w-3.5" />
              <span>{tx(locale, "应用覆盖", "Apply Override")}</span>
            </Button>
          </div>
          {activeOverride && Object.keys(activeOverride).length > 0 ? (
            <pre className="max-h-32 overflow-auto rounded bg-[var(--bg-app)] p-2 font-mono text-[10px]">
              {JSON.stringify(activeOverride, null, 2)}
            </pre>
          ) : null}
        </Card>
      </div>
    </div>
  );
}
