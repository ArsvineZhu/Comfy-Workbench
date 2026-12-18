import { Eye, EyeOff, Shirt } from "lucide-react";
import type {
  LintDiagnostic,
  LintRule,
  SceneOverride,
  TagEntry,
  TagToken,
} from "@comfy-workbench/protocol";
import { Badge, ExpandableField, Switch, TagChip, cn, useSafetyShield } from "../../../ui";
import { canonicalTagName, splitCommaTags } from "../../../infra/tagSyntax";
import { appendUniqueTagTokens } from "../model/studioDocument";
import { formatDiagnosticDescription, useStudioText } from "../model/studioText";
import {
  SceneTokenDropZone,
  type MoveSceneTokenFn,
  type SceneTokenDestination,
} from "./SceneTokenDnd";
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
  readonly onToggleSuppress?: (tokenId: string) => void;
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
  onToggleSuppress,
}: WardrobeOverrideBarProps): React.JSX.Element {
  const { t } = useStudioText();
  const { policy } = useSafetyShield();
  const wardrobeEnabled = !override.wardrobeDisabled;
  const inheritEnabled = override.wardrobeMode !== "replace";
  const suppressedSet = new Set(override.suppressedTokenIds);
  const visibleInherited = inheritEnabled ? sharedWardrobe.filter((tok) => tok.enabled) : [];
  const totalCount = visibleInherited.length + override.wardrobeTokens.length;
  const activeCount = wardrobeEnabled
    ? visibleInherited.filter((tok) => !suppressedSet.has(tok.id)).length +
      override.wardrobeTokens.filter((tok) => tok.enabled).length
    : 0;

  const handleAddWardrobeTags = (raw: string, matched?: TagEntry) => {
    const additions = matched ? [raw] : splitCommaTags(raw);
    const nextTokens = appendUniqueTagTokens(override.wardrobeTokens, additions);
    if (nextTokens.length !== override.wardrobeTokens.length) {
      onChange({
        ...override,
        wardrobeDisabled: false,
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
        const base: TagToken = {
          id: tok.id,
          raw: patch.raw ?? tok.raw,
          enabled: patch.enabled ?? tok.enabled,
        };
        return nextRedacted ? { ...base, redacted: true } : base;
      }),
    });
  };

  return (
    <SceneTokenDropZone
      list="wardrobe"
      className={cn("studio-section-card", !wardrobeEnabled && "studio-section-card--muted")}
    >
      <div className="studio-section-card__header">
        <div className="studio-section-card__title-wrap">
          <Shirt className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
          <span className="studio-section-card__title-static">{t("studio.wardrobeLayer")}</span>
          <span className="studio-section-card__count">
            {activeCount}/{totalCount}
          </span>
        </div>
        <div className="studio-section-card__actions">
          <label className="studio-wardrobe-toggle">
            <span>{t("studio.inheritMode")}</span>
            <Switch
              checked={inheritEnabled}
              disabled={!wardrobeEnabled}
              onCheckedChange={(checked) =>
                onChange({ ...override, wardrobeMode: checked ? "inherit" : "replace" })
              }
              aria-label={t("studio.inheritMode")}
            />
          </label>
          <span className="studio-wardrobe-divider" aria-hidden="true" />
          <Switch
            checked={wardrobeEnabled}
            onCheckedChange={(checked) => onChange({ ...override, wardrobeDisabled: !checked })}
            aria-label={t("studio.enableGroup", { name: t("studio.wardrobeLayer") })}
          />
        </div>
      </div>

      {totalCount > 0 ? (
        <div className="studio-inherited-groups">
          {visibleInherited.length > 0 ? (
            <div className="studio-inherited-group">
              <div className="studio-inherited-group__head">
                <Badge variant="blue" className="studio-provenance-pill">
                  {t("studio.collectionScope")}
                </Badge>
                <span className="studio-inherited-group__label">{t("studio.defaultWardrobe")}</span>
                <span className="studio-inherited-group__rule" aria-hidden="true" />
              </div>
              <div className="studio-section-card__tokens">
                {visibleInherited.map((token) => {
                  const dictEntry = translations.get(canonicalTagName(token.raw));
                  const isNsfw = Boolean(token.redacted || dictEntry?.redacted);
                  const isRedacted = isNsfw && policy !== "show";
                  const isSuppressed = suppressedSet.has(token.id);
                  const effectiveMuted = isSuppressed || !wardrobeEnabled;
                  const issues = effectiveMuted ? [] : (diagnosticsByTokenId.get(token.id) ?? []);
                  const hasError = issues.some((d) => d.severity === "error");
                  const hasWarn = issues.some((d) => d.severity === "warning");
                  const sourceLabel = t("studio.defaultWardrobe");
                  const baseTip = isSuppressed
                    ? t("studio.restoreInheritedTag", { source: sourceLabel })
                    : t("studio.muteInheritedTag", { source: sourceLabel });
                  const fullTip =
                    issues.length > 0
                      ? `${baseTip} | ${issues
                          .map((d) => formatDiagnosticDescription(d, rulesById, t))
                          .join(" ; ")}`
                      : baseTip;
                  return (
                    <TagChip
                      key={token.id}
                      data-token-id={token.id}
                      data-token-suppressed={isSuppressed ? "true" : "false"}
                      label={token.raw}
                      zh={dictEntry?.zh}
                      nsfw={isNsfw}
                      redacted={isRedacted}
                      muted={effectiveMuted}
                      highlighted={highlightedTokenId === token.id}
                      diagnostic={
                        !effectiveMuted
                          ? hasError
                            ? "error"
                            : hasWarn
                              ? "warning"
                              : undefined
                          : undefined
                      }
                      title={fullTip}
                      onClick={onToggleSuppress ? () => onToggleSuppress(token.id) : undefined}
                      trailing={
                        onToggleSuppress ? (
                          isSuppressed ? (
                            <EyeOff className="h-3 w-3 shrink-0 opacity-65" />
                          ) : (
                            <Eye className="h-3 w-3 shrink-0 opacity-65" />
                          )
                        ) : undefined
                      }
                    />
                  );
                })}
              </div>
            </div>
          ) : null}
          {override.wardrobeTokens.length > 0 ? (
            <div className="studio-inherited-group">
              <div className="studio-inherited-group__head">
                <Badge variant="outline" className="studio-provenance-pill">
                  {t("studio.sceneScope")}
                </Badge>
                <span className="studio-inherited-group__label">{t("studio.wardrobeLayer")}</span>
                <span className="studio-inherited-group__rule" aria-hidden="true" />
              </div>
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
                        wardrobeTokens: override.wardrobeTokens.filter(
                          (item) => item.id !== token.id,
                        ),
                      })
                    }
                  />
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="studio-section-card__tokens">
          <span className="studio-empty-hint">{t("studio.noTags")}</span>
        </div>
      )}

      <ExpandableField label={t("studio.addWardrobeTag")}>
        <TagQuickAddInput
          placeholder={t("studio.appendWardrobeInput")}
          onAddRaw={handleAddWardrobeTags}
        />
      </ExpandableField>
    </SceneTokenDropZone>
  );
}
