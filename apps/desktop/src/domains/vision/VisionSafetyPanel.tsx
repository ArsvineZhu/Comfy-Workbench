import { useState } from "react";
import type {
  MediaPolicyDecision,
  MediaPolicyMode,
  SafetyLevel,
  SafetyView,
} from "@comfy-workbench/protocol";
import { Loader2, ScanSearch, Shield, ShieldAlert, ShieldCheck } from "lucide-react";
import { useI18n } from "../../infra/i18n";
import { Badge, Button, Card, Input, SegmentedControl, Switch } from "../../ui";
import { POLICY_MODE_OPTIONS, SAFETY_LEVEL_OPTIONS, formatSafetyLabel, formatSafetySource, safetyBadgeVariant, tx } from "./visionTypes";

interface VisionSafetyPanelProps {
  readonly sha256: string;
  readonly safety: SafetyView;
  readonly policyMode: MediaPolicyMode;
  readonly policyDecision: MediaPolicyDecision | undefined;
  readonly preferGpu: boolean;
  readonly busy: boolean;
  readonly onPolicyModeChange: (mode: MediaPolicyMode) => void;
  readonly onRunPolicyCheck: (policy: MediaPolicyMode) => Promise<void>;
  readonly onRunDeepScan: (preferGpu: boolean, usePixai: boolean) => Promise<void>;
  readonly onSetManualOverride: (level: SafetyLevel, note?: string) => Promise<void>;
}

export function VisionSafetyPanel({
  sha256,
  safety,
  policyMode,
  policyDecision,
  preferGpu,
  busy,
  onPolicyModeChange,
  onRunPolicyCheck,
  onRunDeepScan,
  onSetManualOverride,
}: VisionSafetyPanelProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const [usePixai, setUsePixai] = useState(true);
  const [overrideNote, setOverrideNote] = useState("");

  const effectiveDecision = policyDecision;
  const activeSafety = effectiveDecision?.safety ?? safety;

  const policyOptions = POLICY_MODE_OPTIONS.map((mode) => ({
    value: mode,
    label:
      mode === "blur"
        ? tx(locale, "高斯模糊", "Blur")
        : mode === "hide"
          ? tx(locale, "隐藏阻断", "Hide")
          : tx(locale, "直接显示", "Show"),
  }));

  return (
    <Card className="p-3 space-y-3" aria-label={t("nsfw.safetyGroup")}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          {activeSafety.level === "safe" ? (
            <ShieldCheck className="h-4 w-4 text-[var(--geist-green)]" />
          ) : (
            <ShieldAlert className="h-4 w-4 text-[var(--geist-amber)]" />
          )}
          <span className="text-xs font-semibold">{t("nsfw.safetyGroup")}</span>
        </div>
        <Badge variant={safetyBadgeVariant(activeSafety.level)}>
          {formatSafetyLabel(activeSafety.level, locale)}
        </Badge>
      </div>
      <div className="grid grid-cols-2 gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2 text-[11px]">
        <div>
          <span className="block text-[10px] text-[var(--fg-muted)]">
            {tx(locale, "判定来源", "Verdict Source")}
          </span>
          <span className="font-medium">{formatSafetySource(activeSafety.source, locale)}</span>
        </div>
        <div>
          <span className="block text-[10px] text-[var(--fg-muted)]">
            {tx(locale, "风险分值", "Risk Score")}
          </span>
          <span className="font-mono font-medium">{activeSafety.score.toFixed(3)}</span>
        </div>
      </div>
      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-[11px] text-[var(--fg-secondary)]">
          <span>{tx(locale, "Fail-Closed 遮挡策略", "Fail-Closed Policy")}</span>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || !sha256}
            onClick={() => void onRunPolicyCheck(policyMode)}
          >
            <Shield className="h-3 w-3" />
            <span>{tx(locale, "核验策略", "Check Policy")}</span>
          </Button>
        </div>
        <SegmentedControl
          size="sm"
          value={policyMode}
          onValueChange={(next) => {
            onPolicyModeChange(next);
            void onRunPolicyCheck(next);
          }}
          options={policyOptions}
          aria-label="Fail-closed media policy mode"
        />
        {effectiveDecision ? (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[10px] text-[var(--fg-muted)]">
            <Badge variant={effectiveDecision.blocked ? "red" : "outline"}>
              {effectiveDecision.blocked
                ? tx(locale, "已阻断", "Blocked")
                : tx(locale, "允许读取", "Allowed")}
            </Badge>
            <Badge variant={effectiveDecision.blurred ? "amber" : "green"}>
              {effectiveDecision.blurred
                ? tx(locale, "默认遮挡", "Blurred")
                : tx(locale, "清晰展示", "Clear")}
            </Badge>
            {effectiveDecision.enqueued ? (
              <Badge variant="blue">{tx(locale, "已入队异步扫描", "Scan Enqueued")}</Badge>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="space-y-2 border-t border-[var(--border-hairline)] pt-2.5">
        <div className="flex items-center justify-between text-[11px]">
          <span className="text-[var(--fg-secondary)]">
            {tx(locale, "PixAI ONNX 精扫模式", "PixAI ONNX Deep Scan")}
          </span>
          <Switch
            checked={usePixai}
            aria-label="Enable PixAI NSFW scan"
            onCheckedChange={setUsePixai}
          />
        </div>
        <Button
          size="sm"
          variant="secondary"
          className="w-full"
          disabled={busy || !sha256}
          onClick={() => void onRunDeepScan(preferGpu, usePixai)}
        >
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ScanSearch className="h-3.5 w-3.5" />}
          <span>{tx(locale, "重新执行安全扫描", "Run Safety Scan")}</span>
        </Button>
      </div>
      <div className="space-y-2 border-t border-[var(--border-hairline)] pt-2.5">
        <div className="text-[11px] font-medium text-[var(--fg-secondary)]">
          {tx(locale, "手动安全覆盖 (持久化至用户表)", "Manual Safety Override")}
        </div>
        <Input
          value={overrideNote}
          onChange={(e) => setOverrideNote(e.currentTarget.value)}
          placeholder={tx(locale, "可选覆盖备注…", "Optional override note…")}
          aria-label="Safety override note"
        />
        <div className="grid grid-cols-2 gap-1.5">
          {SAFETY_LEVEL_OPTIONS.map((lvl) => {
            const isCurrentManual = activeSafety.source === "manual" && activeSafety.level === lvl;
            return (
              <Button
                key={lvl}
                size="sm"
                variant={isCurrentManual ? "primary" : "outline"}
                disabled={busy || !sha256}
                onClick={() => void onSetManualOverride(lvl, overrideNote.trim() || undefined)}
              >
                <span>{formatSafetyLabel(lvl, locale)}</span>
              </Button>
            );
          })}
        </div>
      </div>
    </Card>
  );
}
