import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, EyeOff, Plus, Redo2, SlidersHorizontal, Undo2 } from "lucide-react";
import type {
  LintDiagnostic, LintRule, PreviewCompileOutput, PromptCollection, PromptScene, ResolvedTokenEntry,
  StoredCollection, TagEntry, TagToken,
} from "@comfy-workbench/protocol";
import { Button, ExpandableField, Input, Switch } from "../../../ui";
import {
  appendUniqueTagTokens, canonicalTagName, createTagSection, moveTokenAcrossSceneLists, splitCommaTags,
} from "../model/studioDocument";
import { useStudioText } from "../model/studioText";
import { CompiledPromptFooter } from "./CompiledPromptFooter";
import { DiagnosticsPopover } from "./DiagnosticsPopover";
import { InheritedTokenStrip } from "./InheritedTokenStrip";
import { ProposalDiffBanner } from "./ProposalDiffBanner";
import {
  SceneTokenDndContext, SceneTokenDropZone, type MoveSceneTokenFn, type SceneTokenDestination,
} from "./SceneTokenDnd";
import { TagQuickAddInput } from "./TagQuickAddInput";
import { TagSectionCard } from "./TagSectionCard";
import { TokenChipPopover } from "./TokenChipPopover";
import { WardrobeOverrideBar } from "./WardrobeOverrideBar";

export interface ScenePromptEditorProps {
  readonly collection: PromptCollection;
  readonly scene: PromptScene;
  readonly compiled: PreviewCompileOutput;
  readonly compiling: boolean;
  readonly compileError: string | null;
  readonly translations: ReadonlyMap<string, TagEntry>;
  readonly diagnostics: readonly LintDiagnostic[];
  readonly tokenEntriesById: ReadonlyMap<string, ResolvedTokenEntry>;
  readonly inheritedEntries: {
    readonly all: readonly ResolvedTokenEntry[];
    readonly suppressedCount: number;
  };
  readonly diagnosticsByTokenId: ReadonlyMap<string, readonly LintDiagnostic[]>;
  readonly rulesById: ReadonlyMap<string, LintRule>;
  readonly lintEnabled: boolean;
  readonly redactNsfw: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly revisionConflict: boolean;
  readonly onToggleLint: (enabled: boolean) => void;
  readonly onToggleRedactNsfw: (redact: boolean) => void;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  readonly onReloadFromServer: () => void;
  readonly onForceSaveOverwrite: () => void;
  readonly onOpenSharedDrawer: () => void;
  readonly onOpenRulesModal: () => void;
  readonly onUpdateScene: (updater: (scene: PromptScene) => PromptScene) => void;
  readonly onApplyServerCollection: (stored: StoredCollection) => void;
  readonly onWhitelistTag: (tag: string) => void;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}

export function ScenePromptEditor({
  collection,
  scene,
  compiled,
  compiling,
  compileError,
  translations,
  diagnostics,
  tokenEntriesById,
  inheritedEntries,
  diagnosticsByTokenId,
  rulesById,
  lintEnabled,
  redactNsfw,
  canUndo,
  canRedo,
  revisionConflict,
  onToggleLint,
  onToggleRedactNsfw,
  onUndo,
  onRedo,
  onReloadFromServer,
  onForceSaveOverwrite,
  onOpenSharedDrawer,
  onOpenRulesModal,
  onUpdateScene,
  onApplyServerCollection,
  onWhitelistTag,
  onNotify,
}: ScenePromptEditorProps): React.JSX.Element {
  const { tr } = useStudioText();
  const [inheritedOpen, setInheritedOpen] = useState(false);
  const [highlightedTokenId, setHighlightedTokenId] = useState<string | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
    };
  }, []);
  const destinations: readonly SceneTokenDestination[] = useMemo(
    () => [
      { list: "wardrobe", label: tr("studio.wardrobeLayer", "Scene wardrobe") },
      ...scene.sections.map((sec): SceneTokenDestination => ({ list: `section:${sec.id}`, label: sec.title, })),
      { list: "negative", label: tr("studio.sceneNegative", "Scene negative prompt") },
    ],
    [scene.sections, tr],
  );
  const handleToggleSuppressInherited = (tokenId: string) => {
    onUpdateScene((cur) => {
      const exists = cur.override.suppressedTokenIds.includes(tokenId);
      const nextSuppressed = exists
        ? cur.override.suppressedTokenIds.filter((id) => id !== tokenId)
        : [...cur.override.suppressedTokenIds, tokenId];
      return { ...cur, override: { ...cur.override, suppressedTokenIds: nextSuppressed } };
    });
  };
  const handleReplaceTokenRaw = (tokenId: string, nextRaw: string) => {
    onUpdateScene((cur) => ({
      ...cur,
      sections: cur.sections.map((sec) => ({
        ...sec,
        tokens: sec.tokens.map((tok) => (tok.id === tokenId ? { ...tok, raw: nextRaw } : tok)),
      })),
      override: {
        ...cur.override,
        wardrobeTokens: cur.override.wardrobeTokens.map((tok) =>
          tok.id === tokenId ? { ...tok, raw: nextRaw } : tok,
        ),
      },
      negative: cur.negative.map((tok) => tok.id === tokenId ? { ...tok, raw: nextRaw } : tok),
    }));
  };
  const handleSuppressOrDisableToken = (entry: ResolvedTokenEntry) => {
    if (entry.layer !== "scene") {
      handleToggleSuppressInherited(entry.token.id);
      onNotify(tr("studio.inheritMuted", "Muted the inherited tag in this scene"));
      return;
    }
    onUpdateScene((cur) => ({
      ...cur,
      sections: cur.sections.map((sec) => ({
        ...sec,
        tokens: sec.tokens.map((tok) => tok.id === entry.token.id ? { ...tok, enabled: false } : tok),
      })),
      override: {
        ...cur.override,
        wardrobeTokens: cur.override.wardrobeTokens.map((tok) =>
          tok.id === entry.token.id ? { ...tok, enabled: false } : tok,
        ),
      },
      negative: cur.negative.map((tok) => tok.id === entry.token.id ? { ...tok, enabled: false } : tok),
    }));
    onNotify(tr("studio.tagDisabled", "Disabled tag"));
  };
  const handleLocateToken = (entry: ResolvedTokenEntry) => {
    if (entry.layer !== "scene") setInheritedOpen(true);
    if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
    setHighlightedTokenId(entry.token.id);
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedTokenId(null);
      highlightTimerRef.current = null;
    }, 2200);
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        const el = scrollerRef.current?.querySelector(`[data-token-id="${entry.token.id}"]`);
        if (el && "scrollIntoView" in el && typeof el.scrollIntoView === "function") {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      });
    }
  };
  const handleMoveSection = (index: number, delta: -1 | 1) => {
    onUpdateScene((cur) => {
      const target = index + delta;
      if (target < 0 || target >= cur.sections.length) return cur;
      const next = [...cur.sections];
      const [item] = next.splice(index, 1);
      if (item) next.splice(target, 0, item);
      return { ...cur, sections: next };
    });
  };
  const handleMoveToken: MoveSceneTokenFn = (tokenId, from, to, beforeTokenId) => {
    onUpdateScene((cur) => moveTokenAcrossSceneLists(cur, tokenId, from, to, beforeTokenId));
  };
  const handleAddSceneNegative = (raw: string, matched?: TagEntry) => {
    const additions = matched ? [raw] : splitCommaTags(raw);
    const nextNeg = appendUniqueTagTokens(scene.negative, additions);
    if (nextNeg.length !== scene.negative.length) onUpdateScene((cur) => ({ ...cur, negative: nextNeg }));
  };
  const handleUpdateNegativeToken = (tokenId: string, patch: Partial<TagToken>) => {
    onUpdateScene((cur) => ({
      ...cur,
      negative: cur.negative.map((tok) => {
        if (tok.id !== tokenId) return tok;
        const nextRed = patch.redacted !== undefined ? patch.redacted : tok.redacted;
        const base: TagToken = { id: tok.id, raw: patch.raw ?? tok.raw, enabled: patch.enabled ?? tok.enabled };
        return nextRed ? { ...base, redacted: true } : base;
      }),
    }));
  };

  return (
    <div className="studio-scene-editor">
      <div className="studio-scene-editor__toolbar">
        <div className="studio-scene-editor__title-box">
          <Input
            value={scene.title}
            onChange={(e) => onUpdateScene((cur) => ({ ...cur, title: e.target.value }))}
            aria-label={tr("studio.sceneName", "Scene name")}
            className="studio-scene-editor__title-input"
          />
        </div>
        <div className="studio-scene-editor__toolbar-actions">
          <DiagnosticsPopover
            diagnostics={diagnostics}
            tokenEntriesById={tokenEntriesById}
            translations={translations}
            rulesById={rulesById}
            lintEnabled={lintEnabled}
            onToggleLint={onToggleLint}
            onLocateToken={handleLocateToken}
            onSuppressOrDisableToken={handleSuppressOrDisableToken}
            onAcceptSuggestion={handleReplaceTokenRaw}
            onWhitelistTag={onWhitelistTag}
            onOpenRulesModal={onOpenRulesModal}
          />
          <div className="studio-redact-toggle" title="Redact NSFW tags in preview">
            <EyeOff className="h-3 w-3" />
            <Switch
              checked={redactNsfw}
              onCheckedChange={onToggleRedactNsfw}
              aria-label={tr("studio.redact", "Redact sensitive tags")}
            />
          </div>
          <Button
            size="sm"
            variant="ghost"
            onClick={onOpenSharedDrawer}
            title={tr("studio.collectionSettings", "Collection shared layer")}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span className="hidden xl:inline">{tr("studio.collectionScope", "Shared Layer")}</span>
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            disabled={!canUndo}
            onClick={onUndo}
            aria-label={tr("studio.undo", "Undo")}
            title={tr("studio.undo", "Undo")}
          >
            <Undo2 className="h-3.5 w-3.5" />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            disabled={!canRedo}
            onClick={onRedo}
            aria-label={tr("studio.redo", "Redo")}
            title={tr("studio.redo", "Redo")}
          >
            <Redo2 className="h-3.5 w-3.5" />
          </Button>
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              onUpdateScene((cur) => ({
                ...cur,
                sections: [
                  ...cur.sections,
                  createTagSection(
                    tr("studio.addGroupTitle", "Group {count}", { count: cur.sections.length + 1, }),
                  ),
                ],
              }))
            }
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{tr("studio.addGroup", "Add group")}</span>
          </Button>
        </div>
      </div>
      {revisionConflict ? (
        <div role="alert" className="studio-conflict-banner">
          <span className="studio-conflict-banner__text">
            <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--geist-amber)]" />
            <span>
              {tr("studio.conflictBanner", "This collection changed on the server and conflicts with your local draft.")}
            </span>
          </span>
          <div className="studio-conflict-banner__actions">
            <Button size="sm" variant="secondary" onClick={onReloadFromServer}>
              {tr("studio.conflictReload", "Reload server copy")}
            </Button>
            <Button size="sm" variant="primary" onClick={onForceSaveOverwrite}>
              {tr("studio.conflictOverwrite", "Overwrite server")}
            </Button>
          </div>
        </div>
      ) : null}
      <ProposalDiffBanner
        collection={collection}
        onApplyServerCollection={onApplyServerCollection}
        onNotify={onNotify}
      />
      <SceneTokenDndContext scrollerRef={scrollerRef} onMoveToken={handleMoveToken}>
        <InheritedTokenStrip
          entries={inheritedEntries.all}
          suppressedCount={inheritedEntries.suppressedCount}
          translations={translations}
          diagnosticsByTokenId={diagnosticsByTokenId}
          rulesById={rulesById}
          highlightedTokenId={highlightedTokenId}
          open={inheritedOpen}
          onOpenChange={setInheritedOpen}
          onToggleSuppress={handleToggleSuppressInherited}
        />
        <WardrobeOverrideBar
          override={scene.override}
          sharedWardrobe={collection.shared.wardrobe}
          translations={translations}
          diagnosticsByTokenId={diagnosticsByTokenId}
          rulesById={rulesById}
          highlightedTokenId={highlightedTokenId}
          destinations={destinations}
          onChange={(nextOverride) => onUpdateScene((cur) => ({ ...cur, override: nextOverride })) }
          onMoveToken={handleMoveToken}
        />
        <div className="studio-sections-stack">
          {scene.sections.map((section, idx) => (
            <TagSectionCard
              key={section.id}
              section={section}
              destinations={destinations}
              canMoveUp={idx > 0}
              canMoveDown={idx < scene.sections.length - 1}
              canDelete={scene.sections.length > 1}
              translations={translations}
              diagnosticsByTokenId={diagnosticsByTokenId}
              rulesById={rulesById}
              highlightedTokenId={highlightedTokenId}
              onChange={(nextSec) =>
                onUpdateScene((cur) => ({
                  ...cur,
                  sections: cur.sections.map((s) => (s.id === nextSec.id ? nextSec : s)),
                }))
              }
              onMoveSection={(dir) => handleMoveSection(idx, dir)}
              onMoveToken={handleMoveToken}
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
        <SceneTokenDropZone list="negative" className="studio-section-card">
          <div className="studio-section-card__header">
            <span className="studio-section-card__title-static">
              {tr("studio.sceneNegative", "Scene negative prompt")}
            </span>
            <span className="studio-section-card__count">{scene.negative.length}</span>
          </div>
          {scene.negative.length > 0 ? (
            <div className="studio-section-card__tokens">
              {scene.negative.map((tok) => (
                <TokenChipPopover
                  key={tok.id}
                  token={tok}
                  negative
                  entry={translations.get(canonicalTagName(tok.raw))}
                  diagnostics={diagnosticsByTokenId.get(tok.id)}
                  rulesById={rulesById}
                  highlighted={highlightedTokenId === tok.id}
                  list="negative"
                  destinations={destinations}
                  onUpdate={(patch) => handleUpdateNegativeToken(tok.id, patch)}
                  onMoveToken={handleMoveToken}
                  onDelete={() =>
                    onUpdateScene((cur) => ({
                      ...cur,
                      negative: cur.negative.filter((item) => item.id !== tok.id),
                    }))
                  }
                />
              ))}
            </div>
          ) : null}
          <ExpandableField label={tr("studio.addSceneNegative", "Add a scene negative tag")}>
            <TagQuickAddInput
              placeholder={tr("studio.addSceneNegativePrompt", "Add a scene negative tag…")}
              onAddRaw={handleAddSceneNegative}
            />
          </ExpandableField>
        </SceneTokenDropZone>
      </SceneTokenDndContext>
      <CompiledPromptFooter
        compiled={compiled}
        compiling={compiling}
        compileError={compileError}
        onNotify={onNotify}
      />
    </div>
  );
}
