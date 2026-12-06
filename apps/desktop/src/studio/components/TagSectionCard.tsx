import { useEffect, useState } from "react";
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
import { useI18n } from "@/i18n";

const TOKEN_DRAG_MIME = "application/x-prompt-ide-token";

interface DragTokenPayload {
  tokenId: string;
  fromSectionId: string;
}

interface TagSectionCardProps {
  section: TagSection;
  allSections: TagSection[];
  canMoveUp: boolean;
  canMoveDown: boolean;
  canDelete: boolean;
  translations: ReadonlyMap<string, string | null>;
  diagnosticsByTokenId: ReadonlyMap<string, PromptDiagnosticItem[]>;
  highlightedTokenId?: string | null;
  draggingToken?: DragTokenPayload | null;
  onDragStartToken?: (tokenId: string) => void;
  onDragEndToken?: () => void;
  onDropToken?: (fromSectionId: string, tokenId: string, beforeTokenId?: string) => void;
  onChange: (next: TagSection) => void;
  onMoveSection: (direction: -1 | 1) => void;
  onMoveTokenToSection: (tokenId: string, targetSectionId: string) => void;
  onMoveTokenToWardrobe: (tokenId: string) => void;
  onDeleteSection: () => void;
  onNotify: (msg: string) => void;
}

export function TagSectionCard({
  section,
  allSections,
  canMoveUp,
  canMoveDown,
  canDelete,
  translations,
  diagnosticsByTokenId,
  highlightedTokenId,
  draggingToken,
  onDragStartToken,
  onDragEndToken,
  onDropToken,
  onChange,
  onMoveSection,
  onMoveTokenToSection,
  onMoveTokenToWardrobe,
  onDeleteSection,
  onNotify,
}: TagSectionCardProps) {
  const { t } = useI18n();
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState(section.title);
  const [sectionDropOver, setSectionDropOver] = useState(false);
  const [dropBeforeTokenId, setDropBeforeTokenId] = useState<string | null>(null);

  useEffect(() => {
    if (!draggingToken) {
      setSectionDropOver(false);
      setDropBeforeTokenId(null);
    }
  }, [draggingToken]);

  const hasTokenPayload = (e: React.DragEvent) =>
    Boolean(draggingToken || Array.from(e.dataTransfer.types).includes(TOKEN_DRAG_MIME));

  const readTokenPayload = (e: React.DragEvent): DragTokenPayload | null => {
    const raw = e.dataTransfer.getData(TOKEN_DRAG_MIME);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { tokenId?: unknown; fromSectionId?: unknown };
        if (typeof parsed.tokenId === "string" && typeof parsed.fromSectionId === "string") {
          return { tokenId: parsed.tokenId, fromSectionId: parsed.fromSectionId };
        }
      } catch {
        // ignore invalid payload
      }
    }
    return draggingToken ?? null;
  };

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
      tokens: section.tokens.map((t) => {
        if (t.id !== tokenId) {
          return t;
        }
        const merged: TagToken = { id: t.id, raw: patch.raw ?? t.raw, enabled: patch.enabled ?? t.enabled };
        const red = patch.redacted !== undefined ? patch.redacted : t.redacted;
        if (red) {
          merged.redacted = true;
        }
        if (t.origin) {
          merged.origin = t.origin;
        }
        return merged;
      }),
    });
  };

  const removeToken = (tokenId: string) => {
    onChange({ ...section, tokens: section.tokens.filter((t) => t.id !== tokenId) });
  };

  const stepWeight = (token: TagToken, delta: number) => {
    const current = parseWeightFromRaw(token.raw).weight ?? 1.0;
    const next = Math.max(0.1, Math.min(3.0, Math.round((current + delta) * 20) / 20));
    updateToken(token.id, { raw: applyWeightToRaw(token.raw, next) });
  };

  return (
    <div
      onDragOver={(e) => {
        if (!hasTokenPayload(e)) {
          return;
        }
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setSectionDropOver(true);
        setDropBeforeTokenId(null);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setSectionDropOver(false);
          setDropBeforeTokenId(null);
        }
      }}
      onDrop={(e) => {
        const payload = readTokenPayload(e);
        if (!payload) {
          return;
        }
        e.preventDefault();
        setSectionDropOver(false);
        setDropBeforeTokenId(null);
        onDropToken?.(payload.fromSectionId, payload.tokenId);
      }}
      className={cn(
        "rounded-xl border bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-card)] transition-all",
        section.enabled ? "border-[var(--border-hairline)]" : "border-[var(--border-hairline)] opacity-65",
        sectionDropOver && "ring-1 ring-[var(--geist-blue)]/65 bg-[var(--geist-blue-soft)]/20",
      )}
    >
      <div className="flex items-center justify-between gap-2 pb-2.5">
        <div className="flex items-center gap-2 min-w-0">
          {renaming ? (
            <Input
              autoFocus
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
            {section.tokens.filter((t) => t.enabled).length}/{section.tokens.length}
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
                  const text = section.tokens.filter((t) => t.enabled).map((t) => t.raw).join(", ");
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
          <span
            className={cn(
              "text-[11px] py-1 transition-colors",
              sectionDropOver ? "text-[var(--geist-blue)]" : "text-[var(--fg-quaternary)]",
            )}
          >
            {sectionDropOver ? t("studio.dropIntoGroup") : t("studio.noTags")}
          </span>
        ) : (
          section.tokens.map((token) => {
            const stripped = stripWeightFromRaw(token.raw);
            const tr = translations.get(stripped);
            const weight = parseWeightFromRaw(token.raw).weight;
            const issues = diagnosticsByTokenId.get(token.id) ?? [];
            const hasError = issues.some((d) => d.severity === "error");
            const hasWarn = issues.some((d) => d.severity === "warning");
            const isBeingDragged = draggingToken?.tokenId === token.id;
            const isInsertBefore = dropBeforeTokenId === token.id && !isBeingDragged;

            return (
              <ContextMenu key={token.id}>
                <ContextMenuTrigger asChild>
                  <div
                    draggable={Boolean(onDragStartToken)}
                    onDragStart={(e) => {
                      e.dataTransfer.setData(
                        TOKEN_DRAG_MIME,
                        JSON.stringify({ tokenId: token.id, fromSectionId: section.id }),
                      );
                      e.dataTransfer.effectAllowed = "move";
                      onDragStartToken?.(token.id);
                    }}
                    onDragEnd={() => {
                      setSectionDropOver(false);
                      setDropBeforeTokenId(null);
                      onDragEndToken?.();
                    }}
                    onDragOver={(e) => {
                      if (!hasTokenPayload(e)) {
                        return;
                      }
                      e.preventDefault();
                      e.stopPropagation();
                      e.dataTransfer.dropEffect = "move";
                      setSectionDropOver(true);
                      setDropBeforeTokenId(token.id);
                    }}
                    onDrop={(e) => {
                      const payload = readTokenPayload(e);
                      if (!payload) {
                        return;
                      }
                      e.preventDefault();
                      e.stopPropagation();
                      setSectionDropOver(false);
                      setDropBeforeTokenId(null);
                      onDropToken?.(payload.fromSectionId, payload.tokenId, token.id);
                    }}
                    className={cn(
                      "rounded-lg transition-all",
                      isBeingDragged && "opacity-45",
                      isInsertBefore && "ring-2 ring-[var(--geist-blue)] ring-offset-1 ring-offset-[var(--bg-surface)]",
                    )}
                  >
                    <TokenPopover
                      token={token}
                      translation={tr}
                      sections={allSections}
                      currentSectionId={section.id}
                      onUpdate={(patch) => updateToken(token.id, patch)}
                      onMoveToSection={(targetId) => onMoveTokenToSection(token.id, targetId)}
                      onMoveToWardrobe={() => onMoveTokenToWardrobe(token.id)}
                      onDelete={() => removeToken(token.id)}
                    >
                      <button
                        type="button"
                        data-token-id={token.id}
                        title={issues.length > 0 ? issues.map((d) => d.message).join("；") : undefined}
                        className={cn(
                          "font-tag inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-left transition-all cursor-grab active:cursor-grabbing",
                          !token.enabled
                            ? "border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--fg-muted)] line-through opacity-60"
                            : hasError
                              ? "border-[var(--geist-red)]/50 bg-[var(--geist-red-soft)] text-[var(--fg-primary)]"
                              : hasWarn
                                ? "border-[var(--geist-amber)]/50 bg-[var(--geist-amber-soft)] text-[var(--fg-primary)]"
                                : "border-[var(--border-hairline)] bg-[var(--bg-elevated)] text-[var(--fg-primary)] hover:border-[var(--border-strong)]",
                          highlightedTokenId === token.id &&
                            "ring-2 ring-amber-400 ring-offset-2 ring-offset-[var(--bg-surface)]",
                        )}
                      >
                        <span className="font-mono text-[11px]">{token.redacted ? "•••" : stripped}</span>
                        {tr && !token.redacted ? (
                          <span className="text-[10px] text-[var(--fg-muted)]">{tr}</span>
                        ) : null}
                        {weight !== null ? (
                          <span className="rounded bg-[var(--geist-blue-soft)] px-1 text-[10px] tabular-mono text-[var(--geist-blue)]">
                            {weight}×
                          </span>
                        ) : null}
                      </button>
                    </TokenPopover>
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
            );
          })
        )}
      </div>

      <ExpandableField label={t("studio.addTagToGroup", { name: section.title })}>
        <QuickAddInput onAddRaw={addRaw} />
      </ExpandableField>
    </div>
  );
}
