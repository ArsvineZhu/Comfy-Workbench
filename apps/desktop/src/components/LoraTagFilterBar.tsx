import { useId, useMemo, useState } from "react";
import { Filter, Pencil, Plus, Save, X } from "lucide-react";
import type { TagTranslationEntry } from "@/api/vision";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ExpandableField } from "@/components/ui/expandable-field";
import { Input } from "@/components/ui/input";
import { useTagTranslations } from "@/hooks/useTagTranslations";
import { useI18n } from "@/i18n";
import { NEUTRAL_TAG_PILL_CLASS, NSFW_TAG_PILL_CLASS } from "@/lib/tagGroups";
import { mergeUniqueTags, splitTags } from "@/lib/tagNormalize";
import { cn } from "@/lib/utils";
import "@/styles/components/LoraTagSettings.css";

const QUICK_BLACKLIST_TAGS = ["censored", "uncensored", "mosaic censoring", "bar censor"];

interface FilterRules {
  generalThreshold: number;
  extraBlacklist: string[];
  keepTags: string[];
}

interface FilterDraft {
  original: FilterRules;
  extraBlacklist: string[];
  keepTags: string[];
  threshold: string;
}

interface LoraTagFilterBarProps extends FilterRules {
  busy: boolean;
  onUpdateConfig: (patch: Partial<FilterRules>) => Promise<boolean>;
}

function FilterTagList({ tags, empty, translate, keep, onRemove, disabled }: {
  tags: string[];
  empty: string;
  translate: (tag: string) => TagTranslationEntry | undefined;
  keep?: boolean;
  onRemove?: (tag: string) => void;
  disabled: boolean;
}) {
  return (
    <div className="lora-tag-settings__tags">
      {tags.length === 0 ? <span className="lora-tag-settings__hint">{empty}</span> : tags.map((tag) => {
        const translation = translate(tag);
        return (
          <span key={tag} className={cn(
            "lora-tag-settings__tag font-tag",
            keep ? "lora-tag-settings__tag--keep" : translation?.isNsfw ? NSFW_TAG_PILL_CLASS : NEUTRAL_TAG_PILL_CLASS,
          )}>
            <span>{tag}</span>
            {translation?.chinese ? <span className="lora-tag-settings__translation">{translation.chinese}</span> : null}
            {onRemove ? (
              <button type="button" disabled={disabled} aria-label={tag}
                className="lora-tag-settings__remove" onClick={() => onRemove(tag)}>
                <X aria-hidden="true" />
              </button>
            ) : null}
          </span>
        );
      })}
    </div>
  );
}
function FilterTagInput({ label, placeholder, value, disabled, onChange, onAdd }: {
  label: string;
  placeholder: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
  onAdd: () => void;
}) {
  const { t } = useI18n();
  return (
    <ExpandableField label={label} disabled={disabled}>
      <div className="lora-tag-settings__input-row">
        <Input aria-label={label} value={value} disabled={disabled} placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              onAdd();
            }
          }} />
        <Button size="sm" disabled={disabled || !value.trim()} onClick={onAdd}>
          <Plus aria-hidden="true" />{t("common.add")}
        </Button>
      </div>
    </ExpandableField>
  );
}

function tagsChanged(a: string[], b: string[]): boolean {
  return a.length !== b.length || a.some((tag, index) => tag !== b[index]);
}

export function LoraTagFilterBar({ generalThreshold, extraBlacklist, keepTags, busy, onUpdateConfig }: LoraTagFilterBarProps) {
  const { t } = useI18n();
  const thresholdId = useId();
  const [draft, setDraft] = useState<FilterDraft | null>(null);
  const [blacklistInput, setBlacklistInput] = useState("");
  const [keepInput, setKeepInput] = useState("");
  const [saving, setSaving] = useState(false);
  const disabled = busy || saving;
  const visibleBlacklist = draft?.extraBlacklist ?? extraBlacklist;
  const visibleKeepTags = draft?.keepTags ?? keepTags;
  const translationTags = useMemo(
    () => [...(draft ? QUICK_BLACKLIST_TAGS : []), ...visibleBlacklist, ...visibleKeepTags],
    [draft, visibleBlacklist, visibleKeepTags],
  );
  const translate = useTagTranslations(translationTags, true);

  const startEditing = () => setDraft({
    original: { generalThreshold, extraBlacklist, keepTags },
    extraBlacklist,
    keepTags,
    threshold: String(generalThreshold),
  });
  const finishEditing = () => {
    setDraft(null);
    setBlacklistInput("");
    setKeepInput("");
  };
  const updateDraft = (patch: Partial<Omit<FilterDraft, "original">>) => {
    setDraft((current) => current && { ...current, ...patch });
  };

  const patch: Partial<FilterRules> = {};
  let valid = false;
  if (draft) {
    const threshold = Number(draft.threshold);
    valid = Number.isFinite(threshold) && threshold >= 0.05 && threshold <= 0.95;
    if (valid && threshold !== draft.original.generalThreshold) patch.generalThreshold = threshold;
    const blacklist = mergeUniqueTags(draft.extraBlacklist, splitTags(blacklistInput, true));
    const keep = mergeUniqueTags(draft.keepTags, splitTags(keepInput, true));
    if (tagsChanged(blacklist, draft.original.extraBlacklist)) patch.extraBlacklist = blacklist;
    if (tagsChanged(keep, draft.original.keepTags)) patch.keepTags = keep;
  }
  const canSave = valid && Object.keys(patch).length > 0 && !disabled;
  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    try {
      if (await onUpdateConfig(patch)) finishEditing();
    } finally {
      setSaving(false);
    }
  };
  const editLabel = t("lora.filter.editRules");

  return (
    <Card aria-busy={saving}>
      <CardHeader className="lora-tag-settings__header">
        <div className="lora-tag-settings__heading">
          <Filter aria-hidden="true" />
          <CardTitle>{t("lora.filter.title")}</CardTitle>
        </div>
        <div className="lora-tag-settings__header-actions">
          <span className="lora-tag-settings__hint">{t("lora.filter.autoSkip")}</span>
          {!draft ? <Button size="icon-sm" variant="ghost" disabled={disabled}
            aria-label={editLabel} title={editLabel} onClick={startEditing}>
            <Pencil aria-hidden="true" />
          </Button> : null}
        </div>
      </CardHeader>
      <CardContent className="lora-tag-settings__content">
        <div className="lora-tag-settings__section">
          <span className="lora-tag-settings__label">{t("lora.filter.blacklistTitle")}</span>
          {draft ? (
            <>
              <div className="lora-tag-settings__tags">
                {QUICK_BLACKLIST_TAGS.map((tag) => {
                  const translation = translate(tag);
                  return (
                    <button key={tag} type="button" disabled={disabled || visibleBlacklist.includes(tag)}
                      className={cn("lora-tag-settings__tag lora-tag-settings__suggestion font-tag",
                        translation?.isNsfw ? NSFW_TAG_PILL_CLASS : NEUTRAL_TAG_PILL_CLASS)}
                      onClick={() => updateDraft({ extraBlacklist: mergeUniqueTags(visibleBlacklist, [tag]) })}>
                      <span>+ {tag}</span>
                      {translation?.chinese ? <span className="lora-tag-settings__translation">{translation.chinese}</span> : null}
                    </button>
                  );
                })}
              </div>
              <FilterTagInput label={t("lora.filter.blacklistTitle")} placeholder={t("lora.filter.blacklistPlaceholder")}
                value={blacklistInput} disabled={disabled} onChange={setBlacklistInput}
                onAdd={() => {
                  updateDraft({ extraBlacklist: mergeUniqueTags(visibleBlacklist, splitTags(blacklistInput, true)) });
                  setBlacklistInput("");
                }} />
            </>
          ) : null}
          <FilterTagList tags={visibleBlacklist} empty={t("lora.filter.blacklistEmpty")} translate={translate} disabled={disabled}
            onRemove={draft ? (tag) => updateDraft({ extraBlacklist: visibleBlacklist.filter((item) => item !== tag) }) : undefined} />
        </div>
        <div className="lora-tag-settings__section">
          <span className="lora-tag-settings__label">{t("lora.filter.keepTitle")}</span>
          {draft ? <FilterTagInput label={t("lora.filter.keepTitle")} placeholder={t("lora.filter.keepPlaceholder")}
            value={keepInput} disabled={disabled} onChange={setKeepInput}
            onAdd={() => {
              updateDraft({ keepTags: mergeUniqueTags(visibleKeepTags, splitTags(keepInput, true)) });
              setKeepInput("");
            }} /> : null}
          <FilterTagList tags={visibleKeepTags} empty={t("lora.filter.keepEmpty")} translate={translate} keep disabled={disabled}
            onRemove={draft ? (tag) => updateDraft({ keepTags: visibleKeepTags.filter((item) => item !== tag) }) : undefined} />
        </div>
        <div className="lora-tag-settings__section lora-tag-settings__threshold">
          {draft ? (
            <>
              <label className="lora-tag-settings__label" htmlFor={thresholdId}>{t("lora.filter.confidenceLabel")}</label>
              <Input id={thresholdId} className="lora-tag-settings__threshold-input tabular-mono" type="number"
                min={0.05} max={0.95} step={0.01} value={draft.threshold} disabled={disabled} aria-invalid={!valid}
                onChange={(event) => updateDraft({ threshold: event.target.value })} />
              <span className="lora-tag-settings__hint">{t("lora.filter.confidenceHint")}</span>
            </>
          ) : (
            <>
              <span className="lora-tag-settings__label">{t("lora.filter.confidenceLabel")}</span>
              <span className="tabular-mono">{generalThreshold.toFixed(2)}</span>
            </>
          )}
        </div>
        {draft ? (
          <div className="lora-tag-settings__actions">
            <Button size="sm" variant="ghost" disabled={saving} onClick={finishEditing}>{t("common.cancel")}</Button>
            <Button size="sm" variant="primary" disabled={!canSave} onClick={() => void save()}>
              <Save aria-hidden="true" />{t("lora.filter.saveRules")}
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
