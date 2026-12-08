import { useState } from "react";
import { ArrowDown, ArrowUp, Copy, Eye, EyeOff, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { copyText } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { ExpandableField } from "@/components/ui/expandable-field";
import type { TagSection, TagToken } from "@/studio/contracts/document";
import type { PromptDiagnosticItem } from "@/studio/document/conflicts";
import { createToken, tokensFromRaw } from "@/studio/document/model";
import { applyWeightToRaw, parseWeightFromRaw, stripWeightFromRaw } from "@/studio/document/raw";
import type { TagCandidate } from "@/studio/integrations/keyword/keywordTypes";
import { QuickAddInput } from "./QuickAddInput";
import { TokenPopover } from "./TokenPopover";
import { SceneTokenDropZone, type MoveSceneToken, type SceneTokenDestination } from "./SceneTokenDrag";
import { useI18n } from "@/i18n";

interface TagSectionCardProps {
  section: TagSection;
  destinations: SceneTokenDestination[];
  canMoveUp: boolean;
  canMoveDown: boolean;
  canDelete: boolean;
  translations: ReadonlyMap<string, string | null>;
  diagnosticsByTokenId: ReadonlyMap<string, PromptDiagnosticItem[]>;
  highlightedTokenId?: string | null;
  onChange: (next: TagSection) => void;
  onMoveSection: (direction: -1 | 1) => void;
  onMoveToken: MoveSceneToken;
  onDeleteSection: () => void;
  onNotify: (msg: string) => void;
}

export function TagSectionCard({
  section,
  destinations,
  canMoveUp,
  canMoveDown,
  canDelete,
  translations,
  diagnosticsByTokenId,
  highlightedTokenId,
  onChange,
  onMoveSection,
  onMoveToken,
  onDeleteSection,
  onNotify,
}: TagSectionCardProps) {
  const { t } = useI18n();
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState(section.title);
  const list = `section:${section.id}` as const;

  const commitTitle = () => {
    const clean = titleDraft.trim();
    if (clean && clean !== section.title) {
      onChange({ ...section, title: clean });
    }
    setRenaming(false);
  };

  const addRaw = (raw: string, fromSearch?: TagCandidate) => {
    if (fromSearch) {
      const origin = { kind: "search" as const, provider: "keyword", query: raw };
      onChange({ ...section, tokens: [...section.tokens, createToken(raw, origin)] });
      return;
    }
    const items = tokensFromRaw(raw, { kind: "manual" });
    if (items.length > 0) {
      onChange({ ...section, tokens: [...section.tokens, ...items] });
    }
  };

  const updateToken = (tokenId: string, patch: Partial<TagToken>) => {
    onChange({
      ...section,
      tokens: section.tokens.map((tok) => {
        if (tok.id !== tokenId) {
          return tok;
        }
        const merged: TagToken = { id: tok.id, raw: patch.raw ?? tok.raw, enabled: patch.enabled ?? tok.enabled };
        const red = patch.redacted !== undefined ? patch.redacted : tok.redacted;
        if (red) {
          merged.redacted = true;
        }
        if (tok.origin) {
          merged.origin = tok.origin;
        }
        return merged;
      }),
    });
  };

  const removeToken = (tokenId: string) => {
    onChange({ ...section, tokens: section.tokens.filter((tok) => tok.id !== tokenId) });
  };

  const stepWeight = (token: TagToken, delta: number) => {
    const current = parseWeightFromRaw(token.raw).weight ?? 1.0;
    const next = Math.max(0.1, Math.min(3.0, Math.round((current + delta) * 20) / 20));
    updateToken(token.id, { raw: applyWeightToRaw(token.raw, next) });
  };

  return (
    <SceneTokenDropZone
      list={list}
      className={cn(
        "rounded-xl border bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-card)] transition-all",
        section.enabled ? "border-[var(--border-hairline)]" : "border-[var(--border-hairline)] opacity-65",
      )}
    >
      <div className="flex items-center justify-between gap-2 pb-2.5">
        <div className="flex items-center gap-2 min-w-0">
          {renaming ? (
            <Input
              ref={(el) => { el?.focus(); }}
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={commitTitle}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  commitTitle();
                } else if (e.key === "Escape") {
                  setRenaming(false);
                }
              }}
              className="h-7 w-40 text-xs font-semibold"
            />
          ) : (
            <button
              type="button"
              onDoubleClick={() => {
                setTitleDraft(section.title);
                setRenaming(true);
              }}
              className="truncate text-xs font-semibold text-[var(--fg-primary)] hover:text-[var(--geist-blue)] cursor-pointer text-left"
              title={t("studio.doubleClickRename")}
            >
              {section.title}
            </button>
          )}
          <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-[10px] tabular-mono text-[var(--fg-muted)]">
            {section.tokens.filter((tok) => tok.enabled).length}/{section.tokens.length}
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <Switch
            checked={section.enabled}
            onCheckedChange={(checked) => onChange({ ...section, enabled: checked })}
            aria-label={t("studio.enableGroup", { name: section.title })}
          />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t("studio.groupMenu")}
                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--fg-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--fg-primary)] cursor-pointer"
              >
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
                {t("studio.renameGroup")}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => {
                  const text = section.tokens.filter((tok) => tok.enabled).map((tok) => tok.raw).join(", ");
                  void copyText(text);
                  onNotify(t("studio.groupCopied"));
                }}
              >
                <Copy className="h-3.5 w-3.5" />
                {t("studio.copyGroup")}
              </DropdownMenuItem>
              {canMoveUp ? (
                <DropdownMenuItem onSelect={() => onMoveSection(-1)}>
                  <ArrowUp className="h-3.5 w-3.5" />
                  {t("studio.moveGroupUp")}
                </DropdownMenuItem>
              ) : null}
              {canMoveDown ? (
                <DropdownMenuItem onSelect={() => onMoveSection(1)}>
                  <ArrowDown className="h-3.5 w-3.5" />
                  {t("studio.moveGroupDown")}
                </DropdownMenuItem>
              ) : null}
              {canDelete ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem destructive onSelect={onDeleteSection}>
                    <Trash2 className="h-3.5 w-3.5" />
                    {t("studio.deleteGroup")}
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5 pb-2.5 min-h-[28px]">
        {section.tokens.length === 0 ? (
          <span className="text-[11px] py-1 text-[var(--fg-quaternary)]">{t("studio.noTags")}</span>
        ) : (
          section.tokens.map((token) => (
              <ContextMenu key={token.id}>
                <ContextMenuTrigger asChild>
                  <div>
                    <TokenPopover
                      token={token}
                      translation={translations.get(stripWeightFromRaw(token.raw))}
                      issues={diagnosticsByTokenId.get(token.id)}
                      highlighted={highlightedTokenId === token.id}
                      list={list}
                      destinations={destinations}
                      onUpdate={(patch) => updateToken(token.id, patch)}
                      onMoveToken={onMoveToken}
                      onDelete={() => removeToken(token.id)}
                    />
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent>
                  <ContextMenuItem onSelect={() => stepWeight(token, 0.1)}>{t("studio.weightUp")}</ContextMenuItem>
                  <ContextMenuItem onSelect={() => stepWeight(token, -0.1)}>{t("studio.weightDown")}</ContextMenuItem>
                  <ContextMenuItem onSelect={() => updateToken(token.id, { enabled: !token.enabled })}>
                    {token.enabled ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    {token.enabled ? t("studio.disableTag") : t("studio.enableTag")}
                  </ContextMenuItem>
                  <ContextMenuItem
                    onSelect={() => {
                      void copyText(token.raw);
                      onNotify(t("studio.tagCopied"));
                    }}
                  >
                    <Copy className="h-3.5 w-3.5" />
                    {t("studio.copyRaw")}
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem destructive onSelect={() => removeToken(token.id)}>
                    <Trash2 className="h-3.5 w-3.5" />
                    {t("studio.deleteTag")}
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
          ))
        )}
      </div>

      <ExpandableField label={t("studio.addTagToGroup", { name: section.title })}>
        <QuickAddInput onAddRaw={addRaw} />
      </ExpandableField>
    </SceneTokenDropZone>
  );
}
