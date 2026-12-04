import { useMemo, useState } from "react";
import { ChevronDown, Tags } from "lucide-react";
import type { LoraQuickTagGroup } from "@/api/types";
import { LoraQuickTagEditor, resolveProjectQuickTagGroups } from "@/components/LoraQuickTagEditor";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useI18n } from "@/i18n";

interface LoraQuickTagSettingsCardProps {
  quickTagGroups: LoraQuickTagGroup[] | null;
  busy: boolean;
  onSaveQuickTagGroups: (next: LoraQuickTagGroup[] | null) => Promise<void> | void;
}

export function LoraQuickTagSettingsCard({
  quickTagGroups,
  busy,
  onSaveQuickTagGroups,
}: LoraQuickTagSettingsCardProps) {
  const { locale, t } = useI18n();
  const [open, setOpen] = useState(false);

  const effectiveGroups = useMemo(
    () => resolveProjectQuickTagGroups(quickTagGroups, locale),
    [quickTagGroups, locale],
  );
  const totalTags = useMemo(
    () => effectiveGroups.reduce((acc, group) => acc + group.tags.length, 0),
    [effectiveGroups],
  );
  const isCustom = quickTagGroups !== null && quickTagGroups !== undefined;

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <Card>
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-left hover:bg-[var(--bg-elevated)]/60 rounded-lg cursor-pointer"
          >
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <Tags className="h-3.5 w-3.5 text-[var(--fg-secondary)] shrink-0" />
              <span className="text-xs font-semibold text-[var(--fg-primary)]">{t("lora.quickTags.title")}</span>
              <Badge variant={isCustom ? "blue" : "outline"}>
                {isCustom ? t("lora.quickTags.customBadge") : t("lora.quickTags.defaultBadge")}
              </Badge>
              <Badge variant="outline" className="tabular-mono">
                {t("lora.quickTags.summaryBadge", { groups: effectiveGroups.length, tags: totalTags })}
              </Badge>
            </div>
            <ChevronDown className={`h-4 w-4 text-[var(--fg-muted)] transition-transform ${open ? "rotate-180" : ""}`} />
          </button>
        </CollapsibleTrigger>

        <CollapsibleContent>
          <CardContent className="pt-3 border-t border-[var(--border-hairline)]">
            <LoraQuickTagEditor groups={quickTagGroups} busy={busy} onSave={onSaveQuickTagGroups} />
          </CardContent>
        </CollapsibleContent>
      </Card>
    </Collapsible>
  );
}
