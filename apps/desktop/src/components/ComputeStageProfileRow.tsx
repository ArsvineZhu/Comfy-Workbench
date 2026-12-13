import { useMemo, useState } from "react";
import { Check, ChevronDown, ChevronUp, Lock, Plus, X } from "lucide-react";
import type { StageCatalog, StageModelOption, StageProfileOption } from "@comfy-workbench/protocol";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useI18n } from "@/i18n";
import "@/styles/components/ComputeStageProfileRow.css";

interface ComputeStageProfileRowProps {
  catalog: StageCatalog | undefined;
  profile: string;
  stageInclude: string[];
  stageDriveLoras: boolean;
  onSelectProfile: (nextProfile: string) => void;
  onChangeInclude: (nextInclude: string[]) => void;
  onChangeDriveLoras: (enabled: boolean) => void;
}

const FRIENDLY_MODEL_NAMES: Record<string, string> = {
  wai: "WAI Illustrious v1.70",
  noobai_vpred_10: "NoobAI-XL V-Pred 1.0",
  noobai_eps_11: "NoobAI-XL EPS 1.1",
  noob_tile_fp16: "Noob Tile ControlNet",
  si_illustrious: "祀 (Si Illustrious v1)",
  cunnystyle: "Cunnystyle V9.2",
  lindverne_epoch10: "Lindverne Epoch 10",
  lindverne_v2: "Lindverne v2",
  cyrene: "Cyrene Illustrious v1",
  kaltsit_esperanta: "Kal'tsit Esperanta",
  kaltsit_v25: "Kal'tsit v2.5",
  mint_arknights: "Mint Arknights",
  timeless_waiv16: "Timeless Nascence WAI",
  timeless_illu11: "Timeless Nascence Illu",
  anime_seg_isnet: "Anime Seg ISNet",
  realesrgan_x2: "RealESRGAN x2+",
  face_yolov8m: "Face YOLOv8m",
};

function formatModelBytes(bytes: number): string {
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  if (bytes >= gib) {
    return `${(bytes / gib).toFixed(1)} GiB`;
  }
  if (bytes >= mib) {
    return `${Math.max(1, Math.round(bytes / mib))} MB`;
  }
  return "< 1 MB";
}

function modelLabel(model: Pick<StageModelOption, "id" | "saveAs">): string {
  return (
    FRIENDLY_MODEL_NAMES[model.id] ??
    model.saveAs.replace(/\.(safetensors|pth|pt|bin|json|txt)$/i, "")
  );
}

function sumBytes(models: StageModelOption[]): number {
  return models.reduce((acc, m) => acc + m.bytes, 0);
}

export function ComputeStageProfileRow({
  catalog,
  profile,
  stageInclude,
  stageDriveLoras,
  onSelectProfile,
  onChangeInclude,
  onChangeDriveLoras,
}: ComputeStageProfileRowProps) {
  const { t } = useI18n();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [requiredOpen, setRequiredOpen] = useState(false);

  const modelById = useMemo(() => {
    const map = new Map<string, StageModelOption>();
    for (const model of catalog?.models ?? []) {
      map.set(model.id, model);
    }
    return map;
  }, [catalog?.models]);

  const profileOptions = useMemo<StageProfileOption[]>(() => {
    if (catalog && catalog.profiles.length > 0) {
      return catalog.profiles;
    }
    return [
      {
        id: profile || "wai",
        modelIds: [],
        modelCount: 0,
        totalBytes: 0,
        includesAllDriveModels: profile === "all",
      },
    ];
  }, [catalog, profile]);

  const activeProfileOption = useMemo(
    () =>
      profileOptions.find((item) => item.id === profile) ??
      profileOptions.find((item) => item.id === catalog?.defaultProfile) ??
      profileOptions[0],
    [catalog?.defaultProfile, profile, profileOptions],
  );

  const selectedProfileId = activeProfileOption?.id ?? (profile || "wai");
  const baseModelIdSet = useMemo(
    () => new Set(activeProfileOption?.modelIds ?? []),
    [activeProfileOption?.modelIds],
  );

  const effectiveExtraModels = useMemo(() => {
    const out: StageModelOption[] = [];
    const seen = new Set<string>();
    for (const id of stageInclude) {
      if (seen.has(id) || baseModelIdSet.has(id)) {
        continue;
      }
      const found = modelById.get(id);
      if (found) {
        seen.add(id);
        out.push(found);
      }
    }
    return out;
  }, [baseModelIdSet, modelById, stageInclude]);

  const baseModels = useMemo(
    () =>
      (activeProfileOption?.modelIds ?? [])
        .map((id) => modelById.get(id))
        .filter((item): item is StageModelOption => item !== undefined),
    [activeProfileOption?.modelIds, modelById],
  );

  const supplementCandidates = useMemo(
    () => (catalog?.models ?? []).filter((model) => !baseModelIdSet.has(model.id)),
    [baseModelIdSet, catalog?.models],
  );

  const candidateGroups = useMemo(() => {
    const categoryOrder = { checkpoint: 0, controlnet: 1, lora: 2, utility: 3 } as const;
    const styleLoras = supplementCandidates.filter((m) => m.tier === "styleLora");
    const characterLoras = supplementCandidates.filter((m) => m.tier === "characterLora");
    const optionalExtras = supplementCandidates
      .filter((m) => m.tier !== "styleLora" && m.tier !== "characterLora")
      .sort((a, b) => categoryOrder[a.category] - categoryOrder[b.category]);
    return [
      { id: "styleLora", title: t("compute.stageProfile.groupStyleLora"), items: styleLoras },
      {
        id: "characterLora",
        title: t("compute.stageProfile.groupCharacterLora"),
        items: characterLoras,
      },
      {
        id: "optionalExtra",
        title: t("compute.stageProfile.groupOptionalExtra"),
        items: optionalExtras,
      },
    ].filter((g) => g.items.length > 0);
  }, [supplementCandidates, t]);

  const baseChips = useMemo(() => {
    if (baseModels.length === 0) {
      return [
        stageDriveLoras
          ? t("compute.stageProfile.noneWithDriveLoras")
          : t("compute.stageProfile.noneChip"),
      ];
    }

    const chips: string[] = [];
    const checkpoints = baseModels.filter((m) => m.category === "checkpoint");
    const shared = baseModels.filter(
      (m) => m.category === "controlnet" || m.category === "utility",
    );
    const loras = baseModels.filter((m) => m.category === "lora");

    if (checkpoints.length === 1 && checkpoints[0]?.id === "wai") {
      chips.push(
        t("compute.stageProfile.waiChip", { size: formatModelBytes(checkpoints[0].bytes) }),
      );
    } else if (checkpoints.length === 1 && checkpoints[0]?.id === "noobai_vpred_10") {
      chips.push(
        t("compute.stageProfile.noobChip", { size: formatModelBytes(checkpoints[0].bytes) }),
      );
    } else if (checkpoints.length > 0) {
      chips.push(
        t("compute.stageProfile.checkpointCount", {
          count: checkpoints.length,
          size: formatModelBytes(sumBytes(checkpoints)),
        }),
      );
    }

    if (shared.length > 0) {
      chips.push(
        t("compute.stageProfile.sharedChip", {
          count: shared.length,
          size: formatModelBytes(sumBytes(shared)),
        }),
      );
    }

    if (loras.length === 1 && loras[0]?.id === "si_illustrious") {
      chips.push(
        t("compute.stageProfile.siChip", { size: formatModelBytes(loras[0].bytes) }),
      );
    } else if (loras.length > 0) {
      chips.push(
        t("compute.stageProfile.loraCount", {
          count: loras.length,
          size: formatModelBytes(sumBytes(loras)),
        }),
      );
    }

    if (activeProfileOption?.includesAllDriveModels) {
      chips.push(t("compute.stageProfile.driveAllChip"));
    }
    return chips;
  }, [activeProfileOption?.includesAllDriveModels, baseModels, stageDriveLoras, t]);

  const profileMeta = (item: StageProfileOption) => {
    if (item.id === "wai") {
      return {
        title: t("compute.stageProfile.wai.title"),
        desc: t("compute.stageProfile.wai.desc"),
      };
    }
    if (item.id === "noobai") {
      return {
        title: t("compute.stageProfile.noobai.title"),
        desc: t("compute.stageProfile.noobai.desc"),
      };
    }
    if (item.id === "all") {
      return {
        title: t("compute.stageProfile.all.title"),
        desc: t("compute.stageProfile.all.desc"),
      };
    }
    if (item.id === "none") {
      return {
        title: t("compute.stageProfile.none.title"),
        desc: t("compute.stageProfile.none.desc"),
      };
    }
    return {
      title: item.id,
      desc: t("compute.stageProfile.customDesc"),
    };
  };

  const extraIdsSet = useMemo(
    () => new Set(effectiveExtraModels.map((m) => m.id)),
    [effectiveExtraModels],
  );
  const activeMeta = activeProfileOption ? profileMeta(activeProfileOption) : null;
  const totalCount = (activeProfileOption?.modelCount ?? 0) + effectiveExtraModels.length;
  const totalBytes = (activeProfileOption?.totalBytes ?? 0) + sumBytes(effectiveExtraModels);
  const extraBytes = sumBytes(effectiveExtraModels);
  const isAllProfile = activeProfileOption?.includesAllDriveModels ?? false;

  const toggleExtra = (id: string) => {
    if (extraIdsSet.has(id)) {
      onChangeInclude(effectiveExtraModels.map((m) => m.id).filter((x) => x !== id));
    } else {
      onChangeInclude([...effectiveExtraModels.map((m) => m.id), id]);
    }
  };

  const toggleGroup = (items: StageModelOption[]) => {
    const groupIds = items.map((m) => m.id);
    const allSelected = groupIds.every((id) => extraIdsSet.has(id));
    if (allSelected) {
      const drop = new Set(groupIds);
      onChangeInclude(effectiveExtraModels.map((m) => m.id).filter((id) => !drop.has(id)));
    } else {
      const next = new Set(effectiveExtraModels.map((m) => m.id));
      for (const id of groupIds) {
        next.add(id);
      }
      onChangeInclude(Array.from(next));
    }
  };

  return (
    <div className="stage-profile">
      <div className="stage-profile__top">
        <div className="stage-profile__labels">
          <span className="stage-profile__label">{t("compute.stageProfile")}</span>
          <span className="stage-profile__sub">{t("compute.stageProfileSub")}</span>
        </div>

        <div className="stage-profile__select-wrap">
          <Select value={selectedProfileId} onValueChange={onSelectProfile}>
            <SelectTrigger
              aria-label={t("compute.stageProfile")}
              className="stage-profile__select-trigger"
            >
              <span>{activeMeta?.title ?? selectedProfileId}</span>
              {activeProfileOption && activeProfileOption.modelCount > 0 ? (
                <span className="tabular-mono text-[11px] text-[var(--fg-muted)]">
                  {t("compute.stageProfile.itemsUnit", {
                    count: activeProfileOption.modelCount,
                  })}{" "}
                  / {formatModelBytes(activeProfileOption.totalBytes)}
                </span>
              ) : null}
            </SelectTrigger>
            <SelectContent align="end" className="stage-profile__select-content">
              {profileOptions.map((item) => {
                const meta = profileMeta(item);
                const sizeText =
                  item.modelCount > 0
                    ? `${t("compute.stageProfile.itemsUnit", { count: item.modelCount })} / ${formatModelBytes(item.totalBytes)}`
                    : t("compute.stageProfile.itemsUnit", { count: 0 });
                return (
                  <SelectItem
                    key={item.id}
                    value={item.id}
                    textValue={meta.title}
                    className="stage-profile__item"
                  >
                    <span className="stage-profile__opt">
                      <span className="stage-profile__opt-head">
                        <span className="stage-profile__opt-name">{meta.title}</span>
                        <span className="tabular-mono stage-profile__opt-size">{sizeText}</span>
                      </span>
                      <span className="stage-profile__opt-desc">{meta.desc}</span>
                    </span>
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="stage-profile__summary">
        <div className="stage-profile__chips-row">
          <div className="stage-profile__chips">
            {baseModels.length > 0 ? (
              <span className="stage-profile__tier-badge">
                <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                {t("compute.stageProfile.requiredTitle")}
              </span>
            ) : null}
            {baseChips.map((chip) => (
              <span key={chip} className="stage-profile__chip">
                {chip}
              </span>
            ))}
            {effectiveExtraModels.map((model) => (
              <button
                key={model.id}
                type="button"
                title={model.saveAs}
                className="stage-profile__chip stage-profile__chip--added"
                onClick={() => toggleExtra(model.id)}
              >
                <span>+ {modelLabel(model)}</span>
                <X className="h-3 w-3" />
              </button>
            ))}
          </div>

          <div className="stage-profile__summary-actions">
            {baseModels.length > 0 ? (
              <button
                type="button"
                aria-expanded={requiredOpen}
                className="stage-profile__toggle-subtle"
                onClick={() => setRequiredOpen((prev) => !prev)}
              >
                <span>
                  {requiredOpen
                    ? t("compute.stageProfile.hideRequired")
                    : t("compute.stageProfile.showRequired")}
                </span>
              </button>
            ) : null}
            {supplementCandidates.length > 0 ? (
              <button
                type="button"
                aria-expanded={pickerOpen}
                className="stage-profile__toggle-more"
                onClick={() => setPickerOpen((prev) => !prev)}
              >
                {pickerOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
                <span>
                  {pickerOpen ? t("compute.stageProfile.hideMore") : t("compute.stageProfile.addMore")}
                </span>
                {!pickerOpen ? <ChevronDown className="h-3 w-3" /> : null}
              </button>
            ) : null}
          </div>
        </div>

        {requiredOpen && baseModels.length > 0 ? (
          <div className="stage-profile__required-list">
            {baseModels.map((model) => (
              <div key={model.id} className="stage-profile__required-item" title={model.saveAs}>
                <span className="stage-profile__required-name">{modelLabel(model)}</span>
                <span className="tabular-mono stage-profile__pick-size">
                  {formatModelBytes(model.bytes)}
                </span>
              </div>
            ))}
          </div>
        ) : null}

        <div className="stage-profile__drive-row">
          <div className="stage-profile__labels">
            <span className="stage-profile__drive-title">
              {t("compute.stageProfile.driveLorasLabel")}
            </span>
            <span className="stage-profile__sub">{t("compute.stageProfile.driveLorasSub")}</span>
          </div>
          <Switch
            checked={isAllProfile || stageDriveLoras}
            disabled={isAllProfile}
            aria-label={t("compute.stageProfile.driveLorasLabel")}
            onCheckedChange={onChangeDriveLoras}
          />
        </div>
      </div>

      {pickerOpen && candidateGroups.length > 0 ? (
        <div className="stage-profile__picker">
          <div className="stage-profile__picker-head">
            <div className="stage-profile__picker-title">
              <span>{t("compute.stageProfile.pickerTitle")}</span>
              {effectiveExtraModels.length > 0 ? (
                <span className="tabular-mono stage-profile__added-count">
                  {t("compute.stageProfile.addedSummary", {
                    count: effectiveExtraModels.length,
                    size: formatModelBytes(extraBytes),
                  })}
                </span>
              ) : null}
            </div>
            {effectiveExtraModels.length > 0 ? (
              <button
                type="button"
                className="stage-profile__clear"
                onClick={() => onChangeInclude([])}
              >
                {t("compute.stageProfile.clearExtra")}
              </button>
            ) : null}
          </div>

          {candidateGroups.map((group) => {
            const allSelected = group.items.every((item) => extraIdsSet.has(item.id));
            return (
              <div key={group.id} className="stage-profile__group">
                <div className="stage-profile__group-head">
                  <span className="stage-profile__group-title">
                    {group.title} ({group.items.length})
                  </span>
                  <button
                    type="button"
                    className="stage-profile__clear"
                    onClick={() => toggleGroup(group.items)}
                  >
                    {t(allSelected ? "compute.stageProfile.clearGroup" : "compute.stageProfile.selectGroup")}
                  </button>
                </div>
                <div className="stage-profile__grid">
                  {group.items.map((model) => {
                    const checked = extraIdsSet.has(model.id);
                    return (
                      <button
                        key={model.id}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        title={model.saveAs}
                        className="stage-profile__pick"
                        onClick={() => toggleExtra(model.id)}
                      >
                        <span className="stage-profile__pick-left">
                          <span className="stage-profile__checkbox" aria-hidden="true">
                            <Check className="h-3 w-3" strokeWidth={2.5} />
                          </span>
                          <span className="stage-profile__pick-name">{modelLabel(model)}</span>
                        </span>
                        <span className="tabular-mono stage-profile__pick-size">
                          {formatModelBytes(model.bytes)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}

          <div className="stage-profile__footnote">
            <span>
              {effectiveExtraModels.length > 0
                ? t("compute.stageProfile.breakdownSummary", {
                    baseCount: activeProfileOption?.modelCount ?? 0,
                    baseSize: formatModelBytes(activeProfileOption?.totalBytes ?? 0),
                    extraCount: effectiveExtraModels.length,
                    extraSize: formatModelBytes(extraBytes),
                    totalSize: formatModelBytes(totalBytes),
                  })
                : t("compute.stageProfile.totalEstimate", {
                    count: totalCount,
                    size: totalCount > 0 ? formatModelBytes(totalBytes) : "0",
                  })}
              {isAllProfile || stageDriveLoras ? (
                <>
                  {" "}
                  <span className="stage-profile__footnote-strong">
                    {t("compute.stageProfile.plusDriveLoras")}
                  </span>
                </>
              ) : null}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
