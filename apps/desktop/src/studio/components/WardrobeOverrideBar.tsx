import { Shirt } from "lucide-react";
import { ExpandableField } from "@/components/ui/expandable-field";
import { SegmentedControl, type SegmentedOption } from "@/components/ui/segmented-control";
import type { SceneOverride, WardrobeMode } from "@/studio/contracts/document";
import type { PromptDiagnosticItem } from "@/studio/document/conflicts";
import { createToken, tokensFromRaw } from "@/studio/document/model";
import { stripWeightFromRaw } from "@/studio/document/raw";
import type { TagCandidate } from "@/studio/integrations/keyword/keywordTypes";
import { QuickAddInput } from "./QuickAddInput";
import { TokenPopover } from "./TokenPopover";
import { SceneTokenDropZone, type MoveSceneToken, type SceneTokenDestination } from "./SceneTokenDrag";
import { useI18n } from "@/i18n";

interface WardrobeOverrideBarProps {
  override: SceneOverride;
  translations: ReadonlyMap<string, string | null>;
  diagnosticsByTokenId?: ReadonlyMap<string, PromptDiagnosticItem[]>;
  highlightedTokenId?: string | null;
  onChange: (next: SceneOverride) => void;
  destinations: SceneTokenDestination[];
  onMoveToken: MoveSceneToken;
}

export function WardrobeOverrideBar({
  override,
  translations,
  diagnosticsByTokenId,
  highlightedTokenId,
  onChange,
  destinations,
  onMoveToken,
}: WardrobeOverrideBarProps) {
  const { t } = useI18n();
  const modeOptions: SegmentedOption<WardrobeMode>[] = [
    { value: "inherit", label: t("studio.inheritMode") },
    { value: "patch", label: t("studio.patchMode") },
    { value: "replace", label: t("studio.replaceMode") },
  ];
  const addTokens = (raw: string, fromSearch?: TagCandidate) => {
    const additions = fromSearch
      ? [createToken(raw, { kind: "search", provider: "keyword", query: raw })]
      : tokensFromRaw(raw, { kind: "manual" });
    if (additions.length === 0) {
      return;
    }
    onChange({
      ...override,
      wardrobeTokens: [...override.wardrobeTokens, ...additions],
    });
  };

  return (
    <SceneTokenDropZone list="wardrobe"
      className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-card)] space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--fg-primary)]">
          <Shirt className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
          <span>{t("studio.wardrobeLayer")}</span>
        </div>
        <SegmentedControl
          size="sm"
          value={override.wardrobeMode}
          onValueChange={(wardrobeMode) => onChange({ ...override, wardrobeMode })}
          options={modeOptions}
          aria-label={t("studio.wardrobeMode")}
        />
      </div>

      {override.wardrobeMode === "inherit" ? (
        <div className="text-[11px] text-[var(--fg-muted)]">
          {t("studio.inheritWardrobeHint")}
        </div>
      ) : null}
      {override.wardrobeTokens.length ? (
          <div className="flex flex-wrap gap-1.5">
            {override.wardrobeTokens.map((token) => (
              <TokenPopover
                key={token.id}
                token={token}
                list="wardrobe"
                destinations={destinations}
                onMoveToken={onMoveToken}
                translation={translations.get(stripWeightFromRaw(token.raw))}
                issues={diagnosticsByTokenId?.get(token.id)}
                highlighted={highlightedTokenId === token.id}
                onUpdate={(patch) => onChange({
                  ...override,
                  wardrobeTokens: override.wardrobeTokens.map((item) => item.id === token.id ? { ...item, ...patch } : item),
                })}
                onDelete={() => onChange({
                  ...override,
                  wardrobeTokens: override.wardrobeTokens.filter((item) => item.id !== token.id),
                })}
              />
            ))}
          </div>
      ) : null}
      {override.wardrobeMode !== "inherit" ? (
          <ExpandableField label={t("studio.addWardrobeTag")}>
            <QuickAddInput
              placeholder={override.wardrobeMode === "replace" ? t("studio.replaceWardrobeInput") : t("studio.appendWardrobeInput")}
              onAddRaw={addTokens}
            />
          </ExpandableField>
      ) : null}
    </SceneTokenDropZone>
  );
}
