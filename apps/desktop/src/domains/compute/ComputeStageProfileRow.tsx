import { useState } from "react";
import { Check, Plus } from "lucide-react";
import type { ModelEntry, StageProfileView, StageTier } from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import {
  Badge,
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  formatBinaryBytes,
} from "../../ui";
import { FRIENDLY_MODEL_TITLES, STAGE_TIER_ORDER, formatTierLabel } from "./computeTypes";

export const DEFAULT_COLAB_STAGE_TIERS: readonly StageTier[] = [
  "required",
  "styleLora",
  "characterLora",
];

export interface ComputeStageProfileRowProps {
  readonly profiles: readonly StageProfileView[];
  readonly models: readonly ModelEntry[];
  readonly profile: string;
  readonly stageTiers?: readonly StageTier[];
  readonly stageInclude: readonly string[];
  readonly stageDriveLoras: boolean;
  readonly onSelectProfile: (profile: string) => void;
  readonly onChangeTiers?: (tiers: StageTier[]) => void;
  readonly onChangeInclude: (include: string[]) => void;
  readonly onChangeDriveLoras: (enabled: boolean) => void;
}

export function ComputeStageProfileRow({
  profiles,
  models,
  profile,
  stageTiers = DEFAULT_COLAB_STAGE_TIERS,
  stageInclude,
  stageDriveLoras,
  onSelectProfile,
  onChangeTiers,
  onChangeInclude,
  onChangeDriveLoras,
}: ComputeStageProfileRowProps) {
  const { t } = useI18n();
  const [showRequired, setShowRequired] = useState(false);
  const [showOptionalPicker, setShowOptionalPicker] = useState(false);

  const profileOptions =
    profiles.length > 0
      ? profiles
      : [
          { name: "wai", groups: ["checkpoints"], totalBytes: 0, modelsCount: 0 },
          { name: "noobai", groups: ["checkpoints"], totalBytes: 0, modelsCount: 0 },
          { name: "all", groups: ["checkpoints"], totalBytes: 0, modelsCount: 0 },
          { name: "none", groups: [], totalBytes: 0, modelsCount: 0 },
        ];

  const activeProfile = profileOptions.find((p) => p.name === profile) ?? profileOptions[0]!;

  const requiredSpecs =
    activeProfile.models && activeProfile.models.length > 0
      ? activeProfile.models.filter((m) => m.tier === "required")
      : models
          .map((m) => m.spec)
          .filter(
            (s) =>
              s.tier === "required" &&
              (activeProfile.groups.length === 0 || activeProfile.groups.includes(s.group)),
          );

  const optionalSpecs = models.map((m) => m.spec).filter((s) => s.tier !== "required");

  const includeSet = new Set(stageInclude);
  const tierSet = new Set(stageTiers);
  const addedBytes = optionalSpecs
    .filter((s) => includeSet.has(s.id))
    .reduce((acc, s) => acc + s.bytes, 0);
  const totalBytes = activeProfile.totalBytes + addedBytes;

  const toggleOptional = (id: string) => {
    if (includeSet.has(id)) {
      onChangeInclude(stageInclude.filter((x) => x !== id));
    } else {
      onChangeInclude([...stageInclude, id]);
    }
  };

  const toggleTier = (tier: StageTier) => {
    if (!onChangeTiers) return;
    const next = new Set(tierSet);
    if (next.has(tier)) next.delete(tier);
    else next.add(tier);
    onChangeTiers(STAGE_TIER_ORDER.filter((candidate) => next.has(candidate)));
  };

  const profileTitle = (name: string): string => {
    if (name === "wai") return t("compute.stageProfile.wai.title");
    if (name === "noobai") return t("compute.stageProfile.noobai.title");
    if (name === "all") return t("compute.stageProfile.all.title");
    if (name === "none") return t("compute.stageProfile.none.title");
    return name;
  };

  const optionalTiers: readonly StageTier[] = ["styleLora", "characterLora", "optionalExtra"];

  return (
    <div className="stage-profile text-xs">
      <div className="stage-profile__top">
        <div className="space-y-0.5">
          <div className="font-semibold">{t("compute.stageProfile")}</div>
          <div className="text-[11px] text-[var(--fg-muted)]">{t("compute.stageProfileSub")}</div>
        </div>
        <div className="w-56">
          <Select value={activeProfile.name} onValueChange={onSelectProfile}>
            <SelectTrigger aria-label={t("compute.stageProfile")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {profileOptions.map((prof) => (
                <SelectItem key={prof.name} value={prof.name}>
                  {profileTitle(prof.name)} ({formatBinaryBytes(prof.totalBytes)})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="stage-profile__summary">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="stage-profile__chips">
            <Badge variant="blue">{t("compute.stageProfile.requiredBadge")}</Badge>
            <span className="stage-profile__chip">
              {activeProfile.modelsCount} · {formatBinaryBytes(activeProfile.totalBytes)}
            </span>
            {stageInclude.map((id) => (
              <button
                key={id}
                type="button"
                className="stage-profile__chip stage-profile__chip--added"
                onClick={() => toggleOptional(id)}
              >
                <span>+{FRIENDLY_MODEL_TITLES[id] ?? id}</span>
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            {requiredSpecs.length > 0 ? (
              <Button size="sm" variant="ghost" onClick={() => setShowRequired((prev) => !prev)}>
                {showRequired
                  ? t("compute.stageProfile.hideRequired")
                  : t("compute.stageProfile.showRequired")}
              </Button>
            ) : null}
            {optionalSpecs.length > 0 ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setShowOptionalPicker((prev) => !prev)}
              >
                <Plus className="h-3 w-3" />
                <span>
                  {showOptionalPicker
                    ? t("compute.stageProfile.hideMore")
                    : t("compute.stageProfile.addMore")}
                </span>
              </Button>
            ) : null}
          </div>
        </div>

        {onChangeTiers ? (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border-hairline)] pt-2">
            {STAGE_TIER_ORDER.map((tier) => {
              const active = tierSet.has(tier);
              return (
                <button
                  key={tier}
                  type="button"
                  aria-pressed={active}
                  data-active={active ? "true" : "false"}
                  className="stage-profile__chip cursor-pointer"
                  onClick={() => toggleTier(tier)}
                >
                  {active ? (
                    <Check className="mr-1 inline h-3 w-3 text-[var(--geist-green)]" />
                  ) : null}
                  <span>{formatTierLabel(tier, t)}</span>
                </button>
              );
            })}
          </div>
        ) : null}

        {showRequired && requiredSpecs.length > 0 ? (
          <div className="grid grid-cols-1 gap-1 border-t border-[var(--border-hairline)] pt-2 text-[11px] sm:grid-cols-2">
            {requiredSpecs.map((spec) => (
              <div key={spec.id} className="flex items-center justify-between gap-2">
                <span className="truncate font-mono">
                  {FRIENDLY_MODEL_TITLES[spec.id] ?? spec.saveAs}
                </span>
                <span className="font-mono text-[var(--fg-muted)]">
                  {formatBinaryBytes(spec.bytes)}
                </span>
              </div>
            ))}
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-2">
          <div>
            <div className="font-medium">{t("compute.stageProfile.driveLorasLabel")}</div>
            <div className="text-[11px] text-[var(--fg-muted)]">
              {t("compute.stageProfile.driveLorasSub")}
            </div>
          </div>
          <Switch
            checked={stageDriveLoras}
            onCheckedChange={onChangeDriveLoras}
            aria-label={t("compute.includeDriveLoras")}
          />
        </div>
      </div>

      {showOptionalPicker && optionalSpecs.length > 0 ? (
        <div className="stage-profile__picker">
          <div className="flex items-center justify-between">
            <span className="font-semibold">{t("compute.stageProfile.pickerTitle")}</span>
            {stageInclude.length > 0 ? (
              <Button size="sm" variant="ghost" onClick={() => onChangeInclude([])}>
                {t("compute.stageProfile.clearExtra")}
              </Button>
            ) : null}
          </div>
          {optionalTiers.map((tier) => {
            const tierModels = optionalSpecs.filter((s) => s.tier === tier);
            if (tierModels.length === 0) return null;
            return (
              <div key={tier} className="space-y-1.5">
                <div className="text-[11px] font-medium text-[var(--fg-muted)]">
                  {formatTierLabel(tier, t)}
                </div>
                <div className="stage-profile__grid">
                  {tierModels.map((spec) => {
                    const checked = includeSet.has(spec.id);
                    return (
                      <button
                        key={spec.id}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        className="stage-profile__pick"
                        onClick={() => toggleOptional(spec.id)}
                      >
                        <span className="flex items-center gap-1.5 truncate font-mono text-[11px]">
                          {checked ? <Check className="h-3 w-3 text-[var(--geist-green)]" /> : null}
                          <span className="truncate">
                            {FRIENDLY_MODEL_TITLES[spec.id] ?? spec.saveAs}
                          </span>
                        </span>
                        <span className="font-mono text-[11px] text-[var(--fg-muted)]">
                          {formatBinaryBytes(spec.bytes)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
          <div className="flex justify-between border-t border-[var(--border-hairline)] pt-2 text-[11px] text-[var(--fg-muted)]">
            <span>
              {t("compute.stageProfile.totalEstimate", {
                count: activeProfile.modelsCount + stageInclude.length,
                size: formatBinaryBytes(totalBytes),
              })}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
