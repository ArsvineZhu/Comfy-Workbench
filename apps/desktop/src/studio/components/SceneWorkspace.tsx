import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, Redo2, Trash2, Undo2 } from "lucide-react";
import type { ControlValue } from "@/api/history";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type {
  PresetSummary,
  PromptCollection,
  PromptScene,
  TagSection,
} from "@/studio/contracts/document";
import type { LintRulesDocument } from "@/studio/contracts/intelligence";
import type { WorkflowControlField, WorkflowSummary } from "@/studio/contracts/workflow";
import type { CompiledSceneOutput } from "@/studio/document/compile";
import type { PromptDiagnosticItem } from "@/studio/document/conflicts";
import type { ResolvedTokenEntry } from "@/studio/document/inheritance";
import { createSection, createToken, moveTokenInSections, tokensFromRaw } from "@/studio/document/model";
import { stripWeightFromRaw } from "@/studio/document/raw";
import type { TagCandidate } from "@/studio/integrations/keyword/keywordTypes";
import { CollectionBaseEditor } from "./CollectionBaseEditor";
import { CompiledPreviewDrawer } from "./CompiledPreviewDrawer";
import { DiagnosticsDrawer, DiagnosticsPopoverButton } from "./DiagnosticsDrawer";
import { InheritedContextStrip } from "./InheritedContextStrip";
import { LintRulesModal } from "./LintRulesModal";
import { QuickAddInput } from "./QuickAddInput";
import { TagSectionCard } from "./TagSectionCard";
import { WardrobeOverrideBar } from "./WardrobeOverrideBar";

interface SceneWorkspaceProps {
  collection: PromptCollection;
  scene: PromptScene;
  compiled: CompiledSceneOutput;
  presets: PresetSummary[];
  workflows: WorkflowSummary[];
  controls: WorkflowControlField[];
  values: Record<string, ControlValue>;
  translations: ReadonlyMap<string, string | null>;
  diagnostics: PromptDiagnosticItem[];
  lintRules: LintRulesDocument | null;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onChangeCollection: (updater: (cur: PromptCollection) => PromptCollection) => void;
  onPatchModelValues: (patch: Record<string, ControlValue>) => void;
  onUpdateScene: (updater: (scene: PromptScene) => PromptScene) => void;
  onWhitelistTag: (tag: string) => Promise<void>;
  onSaveLintRules: (doc: LintRulesDocument) => Promise<LintRulesDocument>;
  onOpenPresets: () => void;
  onOpenSwapCharacter: () => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

export function SceneWorkspace({
  collection,
  scene,
  compiled,
  presets,
  workflows,
  controls,
  values,
  translations,
  diagnostics,
  lintRules,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onChangeCollection,
  onPatchModelValues,
  onUpdateScene,
  onWhitelistTag,
  onSaveLintRules,
  onOpenPresets,
  onOpenSwapCharacter,
  onNotify,
}: SceneWorkspaceProps) {
  const [rulesOpen, setRulesOpen] = useState(false);
  const [inheritedOpen, setInheritedOpen] = useState(false);
  const [highlightedTokenId, setHighlightedTokenId] = useState<string | null>(null);
  const [draggingToken, setDraggingToken] = useState<{ tokenId: string; fromSectionId: string } | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  const tokenEntriesById = useMemo(() => {
    const map = new Map<string, ResolvedTokenEntry>();
    for (const entry of [...compiled.positiveTokens, ...compiled.negativeTokens]) {
      if (!map.has(entry.token.id)) {
        map.set(entry.token.id, entry);
      }
    }
    return map;
  }, [compiled.positiveTokens, compiled.negativeTokens]);

  const diagnosticsByTokenId = useMemo(() => {
    const map = new Map<string, PromptDiagnosticItem[]>();
    for (const item of diagnostics) {
      for (const tid of item.tokenIds) {
        const list = map.get(tid);
        if (list) {
          list.push(item);
        } else {
          map.set(tid, [item]);
        }
      }
    }
    return map;
  }, [diagnostics]);

  const toggleSuppress = (tokenId: string) => {
    onUpdateScene((cur) => {
      const exists = cur.override.suppressedTokenIds.includes(tokenId);
      return {
        ...cur,
        override: {
          ...cur.override,
          suppressedTokenIds: exists
            ? cur.override.suppressedTokenIds.filter((id) => id !== tokenId)
            : [...cur.override.suppressedTokenIds, tokenId],
        },
      };
    });
  };

  const replaceTokenRawById = (tokenId: string, nextRaw: string) => {
    onUpdateScene((cur) => ({
      ...cur,
      sections: cur.sections.map((sec) => ({
        ...sec,
        tokens: sec.tokens.map((t) => (t.id === tokenId ? { ...t, raw: nextRaw } : t)),
      })),
      override: {
        ...cur.override,
        wardrobeTokens: cur.override.wardrobeTokens.map((t) => (t.id === tokenId ? { ...t, raw: nextRaw } : t)),
      },
    }));
  };

  const moveSection = (index: number, delta: -1 | 1) => {
    onUpdateScene((cur) => {
      const target = index + delta;
      if (target < 0 || target >= cur.sections.length) {
        return cur;
      }
      const next = cur.sections.slice();
      const [moved] = next.splice(index, 1);
      if (moved) {
        next.splice(target, 0, moved);
      }
      return { ...cur, sections: next };
    });
  };

  const moveTokenBetweenSections = (
    tokenId: string,
    fromSectionId: string,
    toSectionId: string,
    beforeTokenId?: string,
  ) => {
    onUpdateScene((cur) => ({
      ...cur,
      sections: moveTokenInSections(cur.sections, tokenId, fromSectionId, toSectionId, beforeTokenId),
    }));
  };

  const addSceneNegative = (raw: string, fromSearch?: TagCandidate) => {
    const items = fromSearch
      ? [createToken(raw, { kind: "search", provider: "keyword", query: raw })]
      : tokensFromRaw(raw, { kind: "manual" });
    if (items.length > 0) {
      onUpdateScene((cur) => ({ ...cur, negative: [...cur.negative, ...items] }));
    }
  };

  const locateToken = (entry: ResolvedTokenEntry) => {
    if (entry.layer !== "scene") {
      setInheritedOpen(true);
    }
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    setHighlightedTokenId(entry.token.id);
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedTokenId(null);
      highlightTimerRef.current = null;
    }, 2200);
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const target = scrollContainerRef.current?.querySelector(
          `[data-token-id="${CSS.escape(entry.token.id)}"]`,
        );
        target?.scrollIntoView({ behavior: "smooth", block: "center" });
      });
    });
  };

  const disableToken = (entry: ResolvedTokenEntry) => {
    if (entry.layer !== "scene") {
      toggleSuppress(entry.token.id);
      onNotify("已在本场景屏蔽该继承词条");
      return;
    }
    onUpdateScene((cur) => ({
      ...cur,
      sections: cur.sections.map((sec) => ({
        ...sec,
        tokens: sec.tokens.map((t) => (t.id === entry.token.id ? { ...t, enabled: false } : t)),
      })),
      override: {
        ...cur.override,
        wardrobeTokens: cur.override.wardrobeTokens.map((t) =>
          t.id === entry.token.id ? { ...t, enabled: false } : t,
        ),
      },
      negative: cur.negative.map((t) => (t.id === entry.token.id ? { ...t, enabled: false } : t)),
    }));
    onNotify("已停用词条");
  };

  const diagnosticsPanelProps = {
    diagnostics,
    tokenEntriesById,
    translations,
    lintEnabled: collection.lintEnabled,
    onToggleLint: (enabled: boolean) => onChangeCollection((cur) => ({ ...cur, lintEnabled: enabled })),
    onLocateToken: locateToken,
    onDisableToken: disableToken,
    onWhitelistTag: (tag: string) => void onWhitelistTag(tag),
    onApplySuggestion: replaceTokenRawById,
    onOpenRulesModal: () => setRulesOpen(true),
  };

  return (
    <div className="flex h-full flex-col min-h-0">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-4 py-2.5 bg-[var(--bg-app)] shrink-0">
        <div className="flex flex-1 items-center gap-2 min-w-[140px]">
          <Input
            value={scene.title}
            onChange={(e) => onUpdateScene((cur) => ({ ...cur, title: e.target.value }))}
            aria-label="场景名称"
            className="h-7 w-full max-w-xs border-transparent bg-transparent px-1.5 text-sm font-semibold hover:border-[var(--border-hairline)] focus:border-[var(--focus-ring)] focus:bg-[var(--bg-surface)]"
          />
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <DiagnosticsPopoverButton {...diagnosticsPanelProps} />
          <span className="mx-1 h-4 w-px bg-[var(--border-hairline)]" />
          <Button size="icon-sm" variant="ghost" disabled={!canUndo} onClick={onUndo} title="撤销">
            <Undo2 className="h-3.5 w-3.5" />
          </Button>
          <Button size="icon-sm" variant="ghost" disabled={!canRedo} onClick={onRedo} title="重做">
            <Redo2 className="h-3.5 w-3.5" />
          </Button>
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              onUpdateScene((cur) => ({
                ...cur,
                sections: [...cur.sections, createSection(`分组 ${cur.sections.length + 1}`)],
              }))
            }
          >
            <Plus className="h-3.5 w-3.5" />
            添加分组
          </Button>
        </div>
      </div>

      <div ref={scrollContainerRef} className="flex-1 overflow-y-auto p-4 space-y-3">
        <CollectionBaseEditor
          collection={collection}
          presets={presets}
          workflows={workflows}
          controls={controls}
          values={values}
          translations={translations}
          onChangeCollection={onChangeCollection}
          onPatchModelValues={onPatchModelValues}
          onOpenPresets={onOpenPresets}
          onOpenSwapCharacter={onOpenSwapCharacter}
        />

        <InheritedContextStrip
          resolved={compiled.resolved}
          translations={translations}
          diagnosticsByTokenId={diagnosticsByTokenId}
          highlightedTokenId={highlightedTokenId}
          open={inheritedOpen}
          onOpenChange={setInheritedOpen}
          onToggleSuppress={toggleSuppress}
        />

        <WardrobeOverrideBar
          override={scene.override}
          translations={translations}
          diagnosticsByTokenId={diagnosticsByTokenId}
          highlightedTokenId={highlightedTokenId}
          onChange={(nextOverride) => onUpdateScene((cur) => ({ ...cur, override: nextOverride }))}
        />

        <div className="space-y-2.5">
          {scene.sections.map((section: TagSection, idx: number) => (
            <TagSectionCard
              key={section.id}
              section={section}
              allSections={scene.sections}
              canMoveUp={idx > 0}
              canMoveDown={idx < scene.sections.length - 1}
              canDelete={scene.sections.length > 1}
              translations={translations}
              diagnosticsByTokenId={diagnosticsByTokenId}
              highlightedTokenId={highlightedTokenId}
              draggingToken={draggingToken}
              onDragStartToken={(tokenId) => setDraggingToken({ tokenId, fromSectionId: section.id })}
              onDragEndToken={() => setDraggingToken(null)}
              onDropToken={(fromSectionId, tokenId, beforeTokenId) => {
                moveTokenBetweenSections(tokenId, fromSectionId, section.id, beforeTokenId);
                setDraggingToken(null);
              }}
              onChange={(nextSec) =>
                onUpdateScene((cur) => ({
                  ...cur,
                  sections: cur.sections.map((s) => (s.id === nextSec.id ? nextSec : s)),
                }))
              }
              onMoveSection={(dir) => moveSection(idx, dir)}
              onMoveTokenToSection={(tokenId, targetId) => moveTokenBetweenSections(tokenId, section.id, targetId)}
              onDeleteSection={() =>
                onUpdateScene((cur) => ({
                  ...cur,
                  sections: cur.sections.filter((s) => s.id !== section.id),
                }))
              }
              onNotify={(msg) => onNotify(msg)}
            />
          ))}
        </div>

        <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-card)] space-y-2.5">
          <div className="flex items-center justify-between text-xs font-semibold text-[var(--fg-primary)]">
            <span>场景负面提示词</span>
            <span className="text-[10px] tabular-mono text-[var(--fg-muted)]">{scene.negative.length}</span>
          </div>
          {scene.negative.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {scene.negative.map((token) => {
                const tr = translations.get(stripWeightFromRaw(token.raw));
                const issues = diagnosticsByTokenId.get(token.id) ?? [];
                const hasError = issues.some((d) => d.severity === "error");
                const hasWarn = issues.some((d) => d.severity === "warning");
                return (
                  <span
                    key={token.id}
                    data-token-id={token.id}
                    title={issues.length > 0 ? issues.map((d) => d.message).join("；") : undefined}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition-shadow",
                      !token.enabled
                        ? "border-[var(--geist-red)]/30 bg-[var(--geist-red-soft)] opacity-55 line-through"
                        : hasError
                          ? "border-[var(--geist-red)]/60 bg-[var(--geist-red-soft)]"
                          : hasWarn
                            ? "border-[var(--geist-amber)]/60 bg-[var(--geist-amber-soft)]"
                            : "border-[var(--geist-red)]/30 bg-[var(--geist-red-soft)]",
                      highlightedTokenId === token.id &&
                        "ring-2 ring-amber-400 ring-offset-2 ring-offset-[var(--bg-surface)]",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateScene((cur) => ({
                          ...cur,
                          negative: cur.negative.map((t) =>
                            t.id === token.id ? { ...t, enabled: !t.enabled } : t,
                          ),
                        }))
                      }
                      className="font-mono cursor-pointer"
                    >
                      {token.raw}
                    </button>
                    {tr ? <span className="text-[10px] text-[var(--fg-muted)]">{tr}</span> : null}
                    <button
                      type="button"
                      aria-label="删除负面词"
                      onClick={() =>
                        onUpdateScene((cur) => ({
                          ...cur,
                          negative: cur.negative.filter((t) => t.id !== token.id),
                        }))
                      }
                      className="text-[var(--fg-muted)] hover:text-[var(--geist-red)] cursor-pointer"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </span>
                );
              })}
            </div>
          ) : null}
          <QuickAddInput placeholder="添加本场景负面词…" onAddRaw={addSceneNegative} />
        </div>

        <DiagnosticsDrawer {...diagnosticsPanelProps} />

        <CompiledPreviewDrawer compiled={compiled} onNotify={(msg) => onNotify(msg)} />
      </div>

      <LintRulesModal
        open={rulesOpen}
        onOpenChange={setRulesOpen}
        rulesDoc={lintRules}
        onSave={onSaveLintRules}
        onNotify={onNotify}
      />
    </div>
  );
}
