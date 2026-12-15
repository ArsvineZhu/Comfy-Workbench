import { Save, X } from "lucide-react";
import { useI18n } from "../../infra/i18n";
import { Button, Input, TagChip } from "../../ui";
import { splitCaptionTags } from "./loraTypes";

export interface LoraTagPolicyPanelProps {
  readonly blacklistText: string;
  readonly keepTagsText: string;
  readonly busy: boolean;
  readonly onChangeBlacklistText: (next: string) => void;
  readonly onChangeKeepTagsText: (next: string) => void;
  readonly onSave: () => Promise<void>;
}

export function LoraTagPolicyPanel({
  blacklistText,
  keepTagsText,
  busy,
  onChangeBlacklistText,
  onChangeKeepTagsText,
  onSave,
}: LoraTagPolicyPanelProps) {
  const { t } = useI18n();
  const blacklistTags = splitCaptionTags(blacklistText);
  const keepTags = splitCaptionTags(keepTagsText);

  return (
    <div className="space-y-2.5 border-t border-[var(--border-hairline)] p-3 text-xs">
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div className="lora-tag-settings__section">
          <span className="font-medium text-[var(--fg-secondary)]">
            {t("lora.filter.blacklistTitle")}
          </span>
          <div className="flex flex-wrap gap-1">
            {blacklistTags.length === 0 ? (
              <span className="text-[11px] text-[var(--fg-muted)]">
                {t("lora.filter.blacklistEmpty")}
              </span>
            ) : (
              blacklistTags.map((tg) => (
                <TagChip
                  key={tg}
                  label={tg}
                  tone="negative"
                  onLabelClick={() =>
                    onChangeBlacklistText(blacklistTags.filter((x) => x !== tg).join(", "))
                  }
                  trailing={
                    <button
                      type="button"
                      className="ui-tag-chip__remove"
                      aria-label={t("common.delete")}
                      onClick={() =>
                        onChangeBlacklistText(blacklistTags.filter((x) => x !== tg).join(", "))
                      }
                    >
                      <X className="h-3 w-3" />
                    </button>
                  }
                />
              ))
            )}
          </div>
          <Input
            value={blacklistText}
            onChange={(e) => onChangeBlacklistText(e.currentTarget.value)}
            placeholder={t("lora.filter.blacklistPlaceholder")}
            aria-label={t("lora.filter.blacklistTitle")}
          />
        </div>

        <div className="lora-tag-settings__section">
          <span className="font-medium text-[var(--fg-secondary)]">
            {t("lora.filter.keepTitle")}
          </span>
          <div className="flex flex-wrap gap-1">
            {keepTags.length === 0 ? (
              <span className="text-[11px] text-[var(--fg-muted)]">
                {t("lora.filter.keepEmpty")}
              </span>
            ) : (
              keepTags.map((tg) => (
                <TagChip
                  key={tg}
                  label={tg}
                  tone="added"
                  onLabelClick={() =>
                    onChangeKeepTagsText(keepTags.filter((x) => x !== tg).join(", "))
                  }
                  trailing={
                    <button
                      type="button"
                      className="ui-tag-chip__remove"
                      aria-label={t("common.delete")}
                      onClick={() =>
                        onChangeKeepTagsText(keepTags.filter((x) => x !== tg).join(", "))
                      }
                    >
                      <X className="h-3 w-3" />
                    </button>
                  }
                />
              ))
            )}
          </div>
          <Input
            value={keepTagsText}
            onChange={(e) => onChangeKeepTagsText(e.currentTarget.value)}
            placeholder={t("lora.filter.keepPlaceholder")}
            aria-label={t("lora.filter.keepTitle")}
          />
        </div>
      </div>

      <div className="flex justify-end">
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void onSave()}>
          <Save className="h-3.5 w-3.5" />
          <span>{t("lora.filter.saveRules")}</span>
        </Button>
      </div>
    </div>
  );
}
