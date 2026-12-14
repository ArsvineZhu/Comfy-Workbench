import { Shirt } from "lucide-react";
import type {
  LintDiagnostic, LintRule, SceneOverride, TagEntry, TagToken, WardrobeMode,
} from "@comfy-workbench/protocol";
import { ExpandableField, SegmentedControl } from "../../../ui";
import { appendUniqueTagTokens, canonicalTagName, splitCommaTags } from "../model/studioDocument";
import { useStudioText } from "../model/studioText";
import { SceneTokenDropZone, type MoveSceneTokenFn, type SceneTokenDestination } from "./SceneTokenDnd";
import { TagQuickAddInput } from "./TagQuickAddInput";
import { TokenChipPopover } from "./TokenChipPopover";

export interface WardrobeOverrideBarProps {
  readonly override: SceneOverride;
  readonly sharedWardrobe: readonly TagToken[];
  readonly translations: ReadonlyMap<string, TagEntry>;
  readonly diagnosticsByTokenId: ReadonlyMap<string, readonly LintDiagnostic[]>;
  readonly rulesById: ReadonlyMap<string, LintRule>;
  readonly highlightedTokenId: string | null;
  readonly destinations: readonly SceneTokenDestination[];
  readonly onChange: (nextOverride: SceneOverride) => void;
  readonly onMoveToken: MoveSceneTokenFn;
}

export function WardrobeOverrideBar({
  override,
  sharedWardrobe,
  translations,
  diagnosticsByTokenId,
  rulesById,
  highlightedTokenId,
  destinations,
  onChange,
  onMoveToken,
}: WardrobeOverrideBarProps): React.JSX.Element {
  const { tr } = useStudioText();
  const modeOptions: ReadonlyArray<{ readonly value: WardrobeMode; readonly label: string }> = [
    { value: "inherit", label: tr("studio.inheritMode", "Inherit defaults") },
    { value: "patch", label: tr("studio.patchMode", "Add to wardrobe") },
    { value: "replace", label: tr("studio.replaceMode", "Replace for scene") },
  ];
  const handleAddWardrobeTags = (raw: string, matched?: TagEntry) => {
    const additions = matched ? [raw] : splitCommaTags(raw);
    const nextTokens = appendUniqueTagTokens(override.wardrobeTokens, additions);
    if (nextTokens.length !== override.wardrobeTokens.length) {
      onChange({
        ...override,
        wardrobeTokens: nextTokens,
      });
    }
  };
  const handleUpdateWardrobeToken = (tokenId: string, patch: Partial<TagToken>) => {
    onChange({
      ...override,
      wardrobeTokens: override.wardrobeTokens.map((tok) => {
        if (tok.id !== tokenId) return tok;
        const nextRedacted = patch.redacted !== undefined ? patch.redacted : tok.redacted;
        const base: TagToken = { id: tok.id, raw: patch.raw ?? tok.raw, enabled: patch.enabled ?? tok.enabled };
        return nextRedacted ? { ...base, redacted: true } : base;
      }),
    });
  };

  return (
    <SceneTokenDropZone list="wardrobe" className="studio-section-card">
      <div className="studio-section-card__header">
        <div className="studio-section-card__title-wrap">
          <Shirt className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
          <span className="studio-section-card__title-static">{tr("studio.wardrobeLayer", "Scene wardrobe")}</span>
        </div>
        <SegmentedControl
          size="sm"
          value={override.wardrobeMode}
          onValueChange={(nextMode) => onChange({ ...override, wardrobeMode: nextMode })}
          options={modeOptions}
          aria-label={tr("studio.wardrobeMode", "Scene wardrobe mode")}
        />
      </div>
      {override.wardrobeMode === "inherit" ? (
        <div className="studio-wardrobe-hint">
          <span>{tr("studio.inheritWardrobeHint", "Uses the collection's default wardrobe.")}</span>
          {sharedWardrobe.length > 0 ? (
            <span className="studio-wardrobe-inherited-preview">
              ({sharedWardrobe.filter((t) => t.enabled).map((t) => t.raw).join(", ")})
            </span>
          ) : null}
        </div>
      ) : null}
      {override.wardrobeTokens.length > 0 ? (
        <div className="studio-section-card__tokens">
          {override.wardrobeTokens.map((token) => (
            <TokenChipPopover
              key={token.id}
              token={token}
              entry={translations.get(canonicalTagName(token.raw))}
              diagnostics={diagnosticsByTokenId.get(token.id)}
              rulesById={rulesById}
              highlighted={highlightedTokenId === token.id}
              list="wardrobe"
              destinations={destinations}
              onUpdate={(patch) => handleUpdateWardrobeToken(token.id, patch)}
              onMoveToken={onMoveToken}
              onDelete={() =>
                onChange({
                  ...override,
                  wardrobeTokens: override.wardrobeTokens.filter((item) => item.id !== token.id),
                })
              }
            />
          ))}
        </div>
      ) : null}
      {override.wardrobeMode !== "inherit" ? (
        <ExpandableField label={tr("studio.addWardrobeTag", "Add wardrobe tag")}>
          <TagQuickAddInput
            placeholder={
              override.wardrobeMode === "replace"
                ? tr("studio.replaceWardrobeInput", "Enter replacement wardrobe tags…")
                : tr("studio.appendWardrobeInput", "Enter additional wardrobe tags…")
            }
            onAddRaw={handleAddWardrobeTags}
          />
        </ExpandableField>
      ) : null}
    </SceneTokenDropZone>
  );
}
