import { useState } from "react";
import { ArrowDown, ArrowUp, Copy, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import type {
  LintDiagnostic,
  LintRule,
  TagEntry,
  TagSection,
  TagToken,
} from "@comfy-workbench/protocol";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  ExpandableField,
  Input,
  Switch,
  cn,
  copyToClipboard,
} from "../../../ui";
import { canonicalTagName, splitCommaTags } from "../../../infra/tagSyntax";
import { appendUniqueTagTokens } from "../model/studioDocument";
import { useStudioText } from "../model/studioText";
import {
  SceneTokenDropZone,
  type MoveSceneTokenFn,
  type SceneTokenDestination,
} from "./SceneTokenDnd";
import { TagQuickAddInput } from "./TagQuickAddInput";
import { TokenChipPopover } from "./TokenChipPopover";

export interface TagSectionCardProps {
  readonly section: TagSection;
  readonly destinations: readonly SceneTokenDestination[];
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly canDelete: boolean;
  readonly translations: ReadonlyMap<string, TagEntry>;
  readonly diagnosticsByTokenId: ReadonlyMap<string, readonly LintDiagnostic[]>;
  readonly rulesById: ReadonlyMap<string, LintRule>;
  readonly highlightedTokenId: string | null;
  readonly onChange: (nextSection: TagSection) => void;
  readonly onMoveSection: (delta: -1 | 1) => void;
  readonly onMoveToken: MoveSceneTokenFn;
  readonly onDeleteSection: () => void;
  readonly onNotify: (message: string) => void;
}

export function TagSectionCard({
  section,
  destinations,
  canMoveUp,
  canMoveDown,
  canDelete,
  translations,
  diagnosticsByTokenId,
  rulesById,
  highlightedTokenId,
  onChange,
  onMoveSection,
  onMoveToken,
  onDeleteSection,
  onNotify,
}: TagSectionCardProps): React.JSX.Element {
  const { t } = useStudioText();
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState(section.title);
  const listId = `section:${section.id}` as const;
  const activeCount = section.tokens.filter((tok) => tok.enabled).length;
  const sectionEnabled = section.tokens.length === 0 || activeCount > 0;

  const commitTitle = () => {
    const clean = titleDraft.trim();
    if (clean && clean !== section.title) onChange({ ...section, title: clean });
    setRenaming(false);
  };

  const handleToggleSection = (checked: boolean) => {
    if (section.tokens.length === 0) return;
    onChange({ ...section, tokens: section.tokens.map((tok) => ({ ...tok, enabled: checked })) });
  };

  const handleAddRaw = (raw: string, matched?: TagEntry) => {
    const tags = matched ? [raw] : splitCommaTags(raw);
    const nextTokens = appendUniqueTagTokens(section.tokens, tags);
    if (nextTokens.length !== section.tokens.length) onChange({ ...section, tokens: nextTokens });
  };

  const handleUpdateToken = (tokenId: string, patch: Partial<TagToken>) => {
    onChange({
      ...section,
      tokens: section.tokens.map((tok) => {
        if (tok.id !== tokenId) return tok;
        const nextRedacted = patch.redacted !== undefined ? patch.redacted : tok.redacted;
        const updated: TagToken = {
          id: tok.id,
          raw: patch.raw ?? tok.raw,
          enabled: patch.enabled ?? tok.enabled,
        };
        return nextRedacted ? { ...updated, redacted: true } : updated;
      }),
    });
  };

  return (
    <SceneTokenDropZone
      list={listId}
      className={cn("studio-section-card", !sectionEnabled && "studio-section-card--muted")}
    >
      <div className="studio-section-card__header">
        <div className="studio-section-card__title-wrap">
          {renaming ? (
            <Input
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={commitTitle}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitTitle();
                else if (e.key === "Escape") setRenaming(false);
              }}
              aria-label={t("studio.renameGroup")}
              className="h-7 w-44 text-xs font-semibold"
            />
          ) : (
            <button
              type="button"
              onDoubleClick={() => {
                setTitleDraft(section.title);
                setRenaming(true);
              }}
              title={t("studio.doubleClickRename")}
              className="studio-section-card__title"
            >
              {section.title}
            </button>
          )}
          <span className="studio-section-card__count">
            {activeCount}/{section.tokens.length}
          </span>
        </div>
        <div className="studio-section-card__actions">
          <Switch
            checked={sectionEnabled}
            disabled={section.tokens.length === 0}
            onCheckedChange={handleToggleSection}
            aria-label={t("studio.enableGroup", { name: section.title })}
          />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label={t("studio.groupMenu")} className="studio-icon-btn">
                <MoreHorizontal className="h-3.5 w-3.5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                onSelect={() => {
                  setTitleDraft(section.title);
                  setRenaming(true);
                }}
              >
                <Pencil className="h-3.5 w-3.5" />
                <span>{t("studio.renameGroup")}</span>
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => {
                  const text = section.tokens
                    .filter((tok) => tok.enabled)
                    .map((tok) => tok.raw)
                    .join(", ");
                  void copyToClipboard(text);
                  onNotify(t("studio.groupCopied"));
                }}
              >
                <Copy className="h-3.5 w-3.5" />
                <span>{t("studio.copyGroup")}</span>
              </DropdownMenuItem>
              {canMoveUp ? (
                <DropdownMenuItem onSelect={() => onMoveSection(-1)}>
                  <ArrowUp className="h-3.5 w-3.5" />
                  <span>{t("studio.moveGroupUp")}</span>
                </DropdownMenuItem>
              ) : null}
              {canMoveDown ? (
                <DropdownMenuItem onSelect={() => onMoveSection(1)}>
                  <ArrowDown className="h-3.5 w-3.5" />
                  <span>{t("studio.moveGroupDown")}</span>
                </DropdownMenuItem>
              ) : null}
              {canDelete ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={onDeleteSection} className="studio-menu-item--danger">
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>{t("studio.deleteGroup")}</span>
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <div className="studio-section-card__tokens">
        {section.tokens.length === 0 ? (
          <span className="studio-empty-hint">{t("studio.noTags")}</span>
        ) : (
          section.tokens.map((tok) => (
            <TokenChipPopover
              key={tok.id}
              token={tok}
              entry={translations.get(canonicalTagName(tok.raw))}
              diagnostics={diagnosticsByTokenId.get(tok.id)}
              rulesById={rulesById}
              highlighted={highlightedTokenId === tok.id}
              list={listId}
              destinations={destinations}
              onUpdate={(patch) => handleUpdateToken(tok.id, patch)}
              onMoveToken={onMoveToken}
              onDelete={() =>
                onChange({
                  ...section,
                  tokens: section.tokens.filter((item) => item.id !== tok.id),
                })
              }
            />
          ))
        )}
      </div>
      <ExpandableField label={t("studio.addTagToGroup", { name: section.title })}>
        <TagQuickAddInput onAddRaw={handleAddRaw} />
      </ExpandableField>
    </SceneTokenDropZone>
  );
}
